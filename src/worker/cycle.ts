// Satu siklus worker (sqlite lokal / snapshot Supabase).
//
// Lease anti-dobel (tahap 2):
// - Klaim lease atomik SEBELUM tick: SQLite BEGIN IMMEDIATE pada
//   baris singleton ops_worker_lease; Supabase klaim dipersist dengan
//   simpan snapshot bersyarat versi (CAS) sebelum tick, yang kalah
//   CAS memuat ulang dan mengevaluasi ulang. Read-then-act dua
//   worker start bersamaan tidak lagi sama-sama trading.
// - Hanya worker AKTIF yang dihitung hidup: heartbeat standby tidak
//   memblokir klaim dan tidak membuat health sehat (dua standby
//   tidak deadlock).
// - Standby mode Supabase TIDAK menulis snapshot sama sekali
//   (sebelumnya heartbeat standby menulis snapshot penuh dan memicu
//   konflik dengan leader/dashboard).
// - Heartbeat berkala selama tick panjang memperpanjang lease
//   (SQLite: baris lease saja; Supabase: merge lease+heartbeat ke
//   snapshot TERBARU dengan CAS retry — dokumen JSONB satu baris
//   tidak bisa di-patch sebagian lewat PostgREST, jadi payload tetap
//   snapshot penuh tetapi hanya field lease/heartbeat yang berubah
//   dan state tick/dashboard yang lebih baru tidak ditimpa).
// - Fencing token naik tiap pengambilalihan dan dicek engine tepat
//   sebelum order dikirim: worker lama yang lease-nya diambil alih
//   tidak mengirim order lagi.
//
// Mode Supabase WAJIB memasang snapshot persister yang sama dengan
// serverless (src/server/index.ts): engine menyimpan intent order
// testnet pending dan mempersist snapshot SEBELUM order dikirim ke
// Binance. Persister memperbarui versi snapshot setelah tiap persist
// intent, jadi simpan akhir bersyarat memakai versi terbaru dan
// tidak konflik dengan persist intent-nya sendiri.

import { DatabaseSync } from "node:sqlite";
import { initDb } from "../server/index.js";
import { runEngineTick, type TickSummary } from "../server/engine.js";
import {
  claimWorkerLease,
  recordHeartbeat,
  recordOpsEvent,
  renewWorkerLease,
  workerLeaseHeld,
  type WorkerLease,
} from "../server/monitoring.js";
import {
  assertSnapshotSchemaSupported,
  externalOrderState,
  loadSnapshotVersioned,
  mergeExternalOrderOutcomes,
  runWithSnapshotPersisterContext,
  saveSnapshotConditional,
  saveSnapshotConditionalVersioned,
  serializeDb,
  setSnapshotPersister,
  type SupabaseConfig,
} from "../server/store.js";

export interface WorkerLeaseInfo {
  standby: boolean;
  fencingToken: number | null;
  leaderInstanceId: string | null;
  leaseExpiresAtMs: number | null;
}

export interface WorkerCycleOptions {
  instanceId: string;
  leaseStaleMs: number;
  intervalMs: number;
  startedAtMs: number;
  mode: string;
  /** Interval heartbeat/renew lease selama tick (bawaan leaseStale/3). */
  heartbeatMs?: number;
  /** Anggaran waktu satu tick; bot belum mulai ditunda siklus berikut. */
  tickBudgetMs?: number;
  log?: (msg: string) => void;
  onStandby?: (standby: boolean) => void;
  onLease?: (info: WorkerLeaseInfo) => void;
}

export interface CycleResult {
  ok: boolean;
  standby: boolean;
  conflict: boolean;
  summary: TickSummary | null;
  error: string | null;
  fencingToken: number | null;
  leaderInstanceId: string | null;
  leaseExpiresAtMs: number | null;
}

const standbyResult = (
  leaderInstanceId: string,
  leaseExpiresAtMs: number,
): CycleResult => ({
  ok: true, standby: true, conflict: false, summary: null, error: null,
  fencingToken: null, leaderInstanceId, leaseExpiresAtMs,
});

function effectiveHeartbeatMs(opts: WorkerCycleOptions): number {
  const wanted = opts.heartbeatMs ?? Math.floor(opts.leaseStaleMs / 3);
  return Math.max(250, Math.min(wanted, Math.max(250, Math.floor(opts.leaseStaleMs / 3))));
}

interface TickHooks {
  fence: () => boolean | Promise<boolean>;
  /** Dipanggil berkala selama tick; false = lease hilang. */
  renew: () => Promise<boolean>;
}

/** Tick engine dengan lease yang sudah diklaim + heartbeat berkala. */
async function tickWithLease(
  db: DatabaseSync,
  opts: WorkerCycleOptions,
  lease: WorkerLease,
  hooks: TickHooks,
): Promise<CycleResult> {
  let leaseLost = false;
  let renewing = false;
  const timer = setInterval(() => {
    if (renewing || leaseLost) return;
    renewing = true;
    hooks.renew()
      .then((held) => { if (!held) leaseLost = true; })
      .catch(() => { /* renew berikutnya mencoba lagi; fence tetap menjaga order */ })
      .finally(() => { renewing = false; });
  }, effectiveHeartbeatMs(opts));
  timer.unref?.();
  try {
    const summary = await runEngineTick(db, {
      source: "worker",
      budgetMs: opts.tickBudgetMs,
      fence: async () => !leaseLost && (await hooks.fence()),
    });
    const held = !leaseLost && (await Promise.resolve(hooks.fence()).catch(() => false));
    recordHeartbeat(db, {
      source: "worker", instanceId: opts.instanceId,
      status: held ? "ok" : "standby",
      startedAtMs: opts.startedAtMs, ticked: true, tickOk: held,
      error: held ? null : "lease diambil alih worker lain (fencing)",
      detail: {
        mode: opts.mode, intervalMs: opts.intervalMs,
        fencingToken: lease.fencingToken,
        botsChecked: summary.botsChecked, orders: summary.orders,
        holds: summary.holds, rejected: summary.rejected,
      },
    });
    if (!held) {
      opts.onStandby?.(true);
      opts.log?.("lease diambil alih worker lain selama tick; instance ini standby (fencing)");
      return {
        ok: true, standby: true, conflict: false, summary,
        error: null, fencingToken: null,
        leaderInstanceId: null, leaseExpiresAtMs: null,
      };
    }
    return {
      ok: true, standby: false, conflict: false, summary, error: null,
      fencingToken: lease.fencingToken, leaderInstanceId: opts.instanceId,
      leaseExpiresAtMs: Date.now() + opts.leaseStaleMs,
    };
  } finally {
    clearInterval(timer);
  }
}

/** Satu siklus di atas db yang diberikan (sqlite persisten). */
export async function cycleOnDb(
  db: DatabaseSync,
  opts: WorkerCycleOptions,
): Promise<CycleResult> {
  const claim = claimWorkerLease(db, opts.instanceId, opts.leaseStaleMs);
  if (!claim.claimed) {
    opts.onStandby?.(true);
    opts.onLease?.({
      standby: true, fencingToken: null,
      leaderInstanceId: claim.leaderInstanceId,
      leaseExpiresAtMs: claim.leaderExpiresAtMs,
    });
    // SQLite lokal: heartbeat standby hanya baris lokal untuk
    // visibilitas ops; tidak memblokir klaim siapa pun.
    recordHeartbeat(db, {
      source: "worker", instanceId: opts.instanceId, status: "standby",
      startedAtMs: opts.startedAtMs,
      detail: { mode: opts.mode, leader: claim.leaderInstanceId },
    });
    opts.log?.(`standby: worker ${claim.leaderInstanceId} memegang lease (heartbeat ${claim.leaderLastSeenAt}), tidak trading`);
    return standbyResult(claim.leaderInstanceId, claim.leaderExpiresAtMs);
  }
  opts.onStandby?.(false);
  opts.onLease?.({
    standby: false, fencingToken: claim.lease.fencingToken,
    leaderInstanceId: opts.instanceId,
    leaseExpiresAtMs: Date.parse(claim.lease.expiresAt),
  });
  const lease = claim.lease;
  return tickWithLease(db, opts, lease, {
    fence: () => workerLeaseHeld(db, opts.instanceId, lease.fencingToken),
    renew: async () => {
      const held = renewWorkerLease(db, opts.instanceId, lease.fencingToken, opts.leaseStaleMs);
      if (held) {
        recordHeartbeat(db, {
          source: "worker", instanceId: opts.instanceId, status: "ok",
          startedAtMs: opts.startedAtMs,
          detail: { mode: opts.mode, fencingToken: lease.fencingToken },
        });
        opts.onLease?.({
          standby: false, fencingToken: lease.fencingToken,
          leaderInstanceId: opts.instanceId,
          leaseExpiresAtMs: Date.now() + opts.leaseStaleMs,
        });
      }
      return held;
    },
  });
}

/** Catat konflik/heartbeat/outcome ke snapshot terbaru (best-effort, sekali). */
export async function mergeIntoSnapshot(
  cfg: SupabaseConfig,
  apply: (db: DatabaseSync) => void,
): Promise<void> {
  try {
    const { data: snapshot, version } = await loadSnapshotVersioned(cfg);
    assertSnapshotSchemaSupported(snapshot);
    const memoryDb = new DatabaseSync(":memory:");
    try {
      initDb(memoryDb, snapshot);
      apply(memoryDb);
      await saveSnapshotConditional(cfg, serializeDb(memoryDb), version);
    } finally {
      memoryDb.close();
    }
  } catch {
    /* best-effort: konflik berikutnya akan dicatat lagi */
  }
}

/** Lease dari dokumen snapshot mentah (tanpa hidrasi penuh). */
function leaseFromSnapshot(
  data: Record<string, Record<string, unknown>[]> | null,
): { instanceId: string; fencingToken: number; expiresAtMs: number } | null {
  const row = data?.ops_worker_lease?.find((r) => Number(r.id) === 1);
  if (!row) return null;
  return {
    instanceId: String(row.instance_id ?? ""),
    fencingToken: Number(row.fencing_token ?? 0),
    expiresAtMs: Date.parse(String(row.expires_at ?? "")),
  };
}

export async function cycleSupabase(
  cfg: SupabaseConfig,
  opts: WorkerCycleOptions,
): Promise<CycleResult> {
  // Klaim lease + persist CAS sebelum tick. Kalah CAS = ada penulis
  // bersamaan (worker lain klaim / dashboard simpan): muat ulang dan
  // evaluasi ulang dari state terbaru, maks 3 kali.
  let memoryDb: DatabaseSync | null = null;
  let version: string | null = null;
  let lease: WorkerLease | null = null;
  for (let attempt = 0; attempt < 3 && !lease; attempt++) {
    const loaded = await loadSnapshotVersioned(cfg);
    // Biner worker lama menolak skema snapshot lebih baru daripada
    // menghidrasi + menimpa dan membuang kolom yang tak dikenalnya.
    assertSnapshotSchemaSupported(loaded.data);
    const db = new DatabaseSync(":memory:");
    initDb(db, loaded.data);
    const claim = claimWorkerLease(db, opts.instanceId, opts.leaseStaleMs);
    if (!claim.claimed) {
      db.close();
      opts.onStandby?.(true);
      opts.onLease?.({
        standby: true, fencingToken: null,
        leaderInstanceId: claim.leaderInstanceId,
        leaseExpiresAtMs: claim.leaderExpiresAtMs,
      });
      opts.log?.(`standby: worker ${claim.leaderInstanceId} memegang lease (heartbeat ${claim.leaderLastSeenAt}), tidak trading, snapshot tidak ditulis`);
      // Standby tidak menulis snapshot sama sekali.
      return standbyResult(claim.leaderInstanceId, claim.leaderExpiresAtMs);
    }
    const saved = await saveSnapshotConditionalVersioned(cfg, serializeDb(db), loaded.version);
    if (!saved) {
      db.close();
      continue;
    }
    memoryDb = db;
    version = saved;
    lease = claim.lease;
  }
  if (!memoryDb || !lease) {
    return {
      ok: false, standby: false, conflict: true, summary: null,
      error: "klaim lease konflik snapshot beruntun, tick dilewati",
      fencingToken: null, leaderInstanceId: null, leaseExpiresAtMs: null,
    };
  }
  opts.onStandby?.(false);
  opts.onLease?.({
    standby: false, fencingToken: lease.fencingToken,
    leaderInstanceId: opts.instanceId,
    leaseExpiresAtMs: Date.parse(lease.expiresAt),
  });
  const db = memoryDb;
  const claimedLease = lease;
  try {
    const { result, outcomes } = await runWithSnapshotPersisterContext(async () => {
      setSnapshotPersister(async (persistDb) => {
        const serialized = serializeDb(persistDb);
        const newVersion = await saveSnapshotConditionalVersioned(cfg, serialized, version);
        if (!newVersion) return false;
        version = newVersion;
        return true;
      });
      try {
        const cycleResult = await tickWithLease(db, opts, claimedLease, {
          // Fencing dari snapshot TERBARU, bukan salinan siklus ini:
          // takeover oleh worker lain terlihat sebelum order berikut.
          fence: async () => {
            try {
              const latest = await loadSnapshotVersioned(cfg);
              const current = leaseFromSnapshot(latest.data);
              return Boolean(
                current &&
                  current.instanceId === opts.instanceId &&
                  current.fencingToken === claimedLease.fencingToken &&
                  current.expiresAtMs > Date.now(),
              );
            } catch {
              return false; // gagal cek = jangan order (fail-closed)
            }
          },
          // Heartbeat berkala: merge renew lease+heartbeat ke snapshot
          // terbaru dengan CAS retry. Bila basisnya versi siklus ini,
          // versi baru diadopsi agar simpan akhir tidak konflik dengan
          // heartbeat sendiri; bila dashboard/worker lain sudah
          // menulis, lease tetap diperpanjang di state terbaru dan
          // simpan akhir tick tetap konflik seperti biasa (aman).
          renew: async () => {
            for (let i = 0; i < 3; i++) {
              const latest = await loadSnapshotVersioned(cfg);
              const mergeDb = new DatabaseSync(":memory:");
              try {
                initDb(mergeDb, latest.data);
                const held = renewWorkerLease(
                  mergeDb, opts.instanceId, claimedLease.fencingToken, opts.leaseStaleMs,
                );
                if (!held) return false;
                recordHeartbeat(mergeDb, {
                  source: "worker", instanceId: opts.instanceId, status: "ok",
                  startedAtMs: opts.startedAtMs,
                  detail: { mode: opts.mode, fencingToken: claimedLease.fencingToken },
                });
                const saved = await saveSnapshotConditionalVersioned(
                  cfg, serializeDb(mergeDb), latest.version,
                );
                if (!saved) continue;
                if (latest.version === version) {
                  version = saved;
                  // Samakan lease salinan siklus agar simpan akhir
                  // tidak mengembalikan heartbeat/expiry lama.
                  renewWorkerLease(db, opts.instanceId, claimedLease.fencingToken, opts.leaseStaleMs);
                }
                opts.onLease?.({
                  standby: false, fencingToken: claimedLease.fencingToken,
                  leaderInstanceId: opts.instanceId,
                  leaseExpiresAtMs: Date.now() + opts.leaseStaleMs,
                });
                return true;
              } finally {
                mergeDb.close();
              }
            }
            return true; // konflik beruntun: fence sebelum order yang menjaga
          },
        });
        return { result: cycleResult, outcomes: externalOrderState().outcomes };
      } catch (err) {
        const outcomes = externalOrderState().outcomes;
        if (outcomes.length > 0) {
          await mergeIntoSnapshot(cfg, (mergeDb) => mergeExternalOrderOutcomes(mergeDb, outcomes));
        }
        throw err;
      } finally {
        setSnapshotPersister(null);
      }
    });
    const savedVersion = await saveSnapshotConditionalVersioned(
      cfg, serializeDb(db), version,
    );
    if (!savedVersion) {
      opts.log?.("konflik snapshot: hasil tick dibuang, tidak menimpa state baru");
      await mergeIntoSnapshot(cfg, (mergeDb) => {
        mergeExternalOrderOutcomes(mergeDb, outcomes);
        recordOpsEvent(mergeDb, {
          kind: "snapshot_conflict", severity: "warning", source: "worker",
          message: "Worker: simpan snapshot konflik dengan perubahan bersamaan; tick dilewati tanpa menimpa state baru.",
          dedupeKey: "snapshot_conflict:worker",
        });
        // Heartbeat degraded hanya bila lease masih milik instance
        // ini; worker yang sudah diambil alih tidak menulis heartbeat
        // aktif yang bisa memblokir klaim berikutnya.
        if (workerLeaseHeld(mergeDb, opts.instanceId, claimedLease.fencingToken)) {
          recordHeartbeat(mergeDb, {
            source: "worker", instanceId: opts.instanceId, status: "degraded",
            startedAtMs: opts.startedAtMs, ticked: true, tickOk: false,
            error: "konflik snapshot, tick dilewati",
            detail: { mode: opts.mode, fencingToken: claimedLease.fencingToken },
          });
        }
      });
      return {
        ok: false, standby: result.standby, conflict: true, summary: null,
        error: "konflik snapshot",
        fencingToken: result.fencingToken,
        leaderInstanceId: result.leaderInstanceId,
        leaseExpiresAtMs: result.leaseExpiresAtMs,
      };
    }
    return result;
  } finally {
    db.close();
  }
}
