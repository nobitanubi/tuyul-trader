// Monitoring & alert operasional Tuyul Trader (in-app/API).
//
// Dua tabel persisten (ikut snapshot Supabase, lihat store.ts):
// - ops_heartbeats: denyut terakhir worker/cron/dashboard per
//   instance — dasar alert "worker mati" & "cron tidak jalan".
// - ops_events: kejadian operasional terklasifikasi (Binance
//   error/rate-limit/geo-block, konflik snapshot, cron gagal,
//   engine error) dengan dedupe supaya tick 2 detik tidak
//   membanjiri tabel; retensi 30 hari / maks 500 baris.
//
// Alert lain diturunkan saat dibaca (getOpsStatus): worker belum
// pernah/mati, cron basi, bot aktif lama tidak tick berhasil.
// Semua fungsi tulis best-effort: monitoring tidak boleh
// menjatuhkan tick/trading. Tidak ada secret yang dicatat.

import type { DatabaseSync } from "node:sqlite";
import { serializeDb } from "./store.js";

export type OpsSource = "worker" | "cron" | "dashboard";
export type OpsSeverity = "info" | "warning" | "critical";

export function ensureOpsTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ops_heartbeats (
      source        TEXT NOT NULL,
      instance_id   TEXT NOT NULL,
      status        TEXT NOT NULL DEFAULT 'ok',
      started_at    TEXT,
      last_seen_at  TEXT NOT NULL,
      last_tick_at  TEXT,
      last_tick_ok_at TEXT,
      last_error    TEXT,
      tick_count    INTEGER NOT NULL DEFAULT 0,
      detail_json   TEXT NOT NULL DEFAULT '{}',
      PRIMARY KEY (source, instance_id)
    );
    CREATE TABLE IF NOT EXISTS ops_events (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id     INTEGER,
      kind        TEXT NOT NULL,
      severity    TEXT NOT NULL DEFAULT 'warning',
      source      TEXT NOT NULL DEFAULT '',
      message     TEXT NOT NULL,
      dedupe_key  TEXT NOT NULL DEFAULT '',
      created_at  TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ops_events_created ON ops_events (created_at);
    CREATE TABLE IF NOT EXISTS ops_worker_lease (
      id            INTEGER PRIMARY KEY CHECK (id = 1),
      instance_id   TEXT NOT NULL,
      fencing_token INTEGER NOT NULL,
      acquired_at   TEXT NOT NULL,
      heartbeat_at  TEXT NOT NULL,
      expires_at    TEXT NOT NULL
    );
  `);
}

const iso = (ms: number): string => new Date(ms).toISOString();

export interface HeartbeatInput {
  source: OpsSource;
  instanceId: string;
  status?: "ok" | "degraded" | "error" | "standby" | "stopped";
  startedAtMs?: number;
  /** Tick engine baru saja dijalankan pada heartbeat ini. */
  ticked?: boolean;
  tickOk?: boolean;
  error?: string | null;
  detail?: Record<string, unknown>;
  nowMs?: number;
}

/** Catat/perbarui heartbeat satu instance (best-effort). */
export function recordHeartbeat(db: DatabaseSync, input: HeartbeatInput): void {
  try {
    ensureOpsTables(db);
    const now = input.nowMs ?? Date.now();
    const existing = db
      .prepare("SELECT tick_count, started_at, last_tick_at, last_tick_ok_at FROM ops_heartbeats WHERE source = ? AND instance_id = ?")
      .get(input.source, input.instanceId) as
      | { tick_count: number; started_at: string | null; last_tick_at: string | null; last_tick_ok_at: string | null }
      | undefined;
    db.prepare(
      `INSERT INTO ops_heartbeats
         (source, instance_id, status, started_at, last_seen_at, last_tick_at, last_tick_ok_at, last_error, tick_count, detail_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source, instance_id) DO UPDATE SET
         status = excluded.status,
         started_at = COALESCE(excluded.started_at, ops_heartbeats.started_at),
         last_seen_at = excluded.last_seen_at,
         last_tick_at = COALESCE(excluded.last_tick_at, ops_heartbeats.last_tick_at),
         last_tick_ok_at = COALESCE(excluded.last_tick_ok_at, ops_heartbeats.last_tick_ok_at),
         last_error = excluded.last_error,
         tick_count = excluded.tick_count,
         detail_json = excluded.detail_json`,
    ).run(
      input.source,
      input.instanceId,
      input.status ?? "ok",
      input.startedAtMs !== undefined ? iso(input.startedAtMs) : existing?.started_at ?? null,
      iso(now),
      input.ticked ? iso(now) : existing?.last_tick_at ?? null,
      input.ticked && input.tickOk ? iso(now) : existing?.last_tick_ok_at ?? null,
      input.error ? input.error.slice(0, 300) : null,
      (existing?.tick_count ?? 0) + (input.ticked ? 1 : 0),
      JSON.stringify(input.detail ?? {}).slice(0, 1000),
    );
    // Heartbeat instance lama yang sudah lama mati dibersihkan.
    db.prepare("DELETE FROM ops_heartbeats WHERE last_seen_at < ?").run(iso(now - 7 * 86_400_000));
  } catch {
    /* monitoring tidak boleh menjatuhkan pemanggil */
  }
}

export interface OpsEventInput {
  kind: string;
  severity?: OpsSeverity;
  source?: string;
  message: string;
  userId?: number | null;
  /** Kunci dedupe; kejadian sama dalam jendela tidak dicatat ulang. */
  dedupeKey?: string;
  dedupeWindowMs?: number;
  nowMs?: number;
}

/** Catat kejadian operasional (best-effort, ter-dedupe). */
export function recordOpsEvent(db: DatabaseSync, input: OpsEventInput): boolean {
  try {
    ensureOpsTables(db);
    const now = input.nowMs ?? Date.now();
    const dedupeKey = input.dedupeKey ?? `${input.kind}:${input.source ?? ""}:${input.userId ?? "global"}`;
    const windowMs = input.dedupeWindowMs ?? 5 * 60_000;
    const recent = db
      .prepare("SELECT id FROM ops_events WHERE dedupe_key = ? AND created_at >= ? LIMIT 1")
      .get(dedupeKey, iso(now - windowMs)) as { id: number } | undefined;
    if (recent) return false;
    db.prepare(
      "INSERT INTO ops_events (user_id, kind, severity, source, message, dedupe_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(
      input.userId ?? null,
      input.kind,
      input.severity ?? "warning",
      input.source ?? "",
      input.message.slice(0, 500),
      dedupeKey,
      iso(now),
    );
    db.prepare("DELETE FROM ops_events WHERE created_at < ?").run(iso(now - 30 * 86_400_000));
    db.exec(
      "DELETE FROM ops_events WHERE id NOT IN (SELECT id FROM ops_events ORDER BY id DESC LIMIT 500)",
    );
    return true;
  } catch {
    return false;
  }
}

export interface OpsThresholds {
  workerStaleMs: number;
  cronStaleMs: number;
  botStaleMs: number;
}

export function opsThresholds(env: NodeJS.ProcessEnv = process.env): OpsThresholds {
  const num = (v: string | undefined, fallback: number, min: number): number => {
    const parsed = Number(v);
    return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
  };
  return {
    workerStaleMs: num(env.TUYUL_WORKER_STALE_MS, 120_000, 10_000),
    cronStaleMs: num(env.TUYUL_CRON_STALE_MS, 26 * 3_600_000, 60_000),
    botStaleMs: num(env.TUYUL_BOT_STALE_MS, 15 * 60_000, 60_000),
  };
}

interface HeartbeatRow {
  source: string;
  instance_id: string;
  status: string;
  started_at: string | null;
  last_seen_at: string;
  last_tick_at: string | null;
  last_tick_ok_at: string | null;
  last_error: string | null;
  tick_count: number;
}

export interface SourceStatus {
  state: "alive" | "stale" | "never" | "stopped" | "standby";
  instanceId: string | null;
  status: string | null;
  lastSeenAt: string | null;
  ageMs: number | null;
  lastTickAt: string | null;
  lastTickOkAt: string | null;
  lastError: string | null;
  tickCount: number;
}

function sourceStatus(
  db: DatabaseSync,
  source: OpsSource,
  now: number,
  staleMs: number,
): SourceStatus {
  let row: HeartbeatRow | undefined;
  try {
    // Instance aktif (bukan standby) diprioritaskan: heartbeat standby
    // yang lebih baru tidak boleh menutupi leader yang sehat.
    row = db
      .prepare(
        `SELECT * FROM ops_heartbeats WHERE source = ?
         ORDER BY (status = 'standby') ASC, last_seen_at DESC LIMIT 1`,
      )
      .get(source) as HeartbeatRow | undefined;
  } catch {
    row = undefined;
  }
  if (!row) {
    return {
      state: "never", instanceId: null, status: null, lastSeenAt: null,
      ageMs: null, lastTickAt: null, lastTickOkAt: null, lastError: null, tickCount: 0,
    };
  }
  const ageMs = Math.max(0, now - Date.parse(row.last_seen_at));
  const state: SourceStatus["state"] =
    row.status === "stopped" ? "stopped"
    : row.status === "standby" && ageMs <= staleMs ? "standby"
    : ageMs <= staleMs ? "alive"
    : "stale";
  return {
    state,
    instanceId: row.instance_id,
    status: row.status,
    lastSeenAt: row.last_seen_at,
    ageMs,
    lastTickAt: row.last_tick_at,
    lastTickOkAt: row.last_tick_ok_at,
    lastError: row.last_error,
    tickCount: row.tick_count,
  };
}

/**
 * Instance worker AKTIF lain yang masih hidup (untuk lease anti
 * dobel): worker kedua harus standby, bukan ikut trading.
 * Heartbeat standby TIDAK dihitung hidup — dua standby yang saling
 * melihat heartbeat standby tidak boleh deadlock seolah ada leader
 * (dan health tidak boleh sehat hanya karena standby berdenyut).
 */
export function liveWorkerInstance(
  db: DatabaseSync,
  excludeInstanceId: string,
  staleMs: number,
  nowMs: number = Date.now(),
): { instanceId: string; lastSeenAt: string } | null {
  try {
    ensureOpsTables(db);
    const row = db
      .prepare(
        `SELECT instance_id, last_seen_at FROM ops_heartbeats
         WHERE source = 'worker' AND instance_id != ?
           AND status NOT IN ('stopped', 'standby')
           AND last_seen_at >= ?
         ORDER BY last_seen_at DESC LIMIT 1`,
      )
      .get(excludeInstanceId, iso(nowMs - staleMs)) as
      | { instance_id: string; last_seen_at: string }
      | undefined;
    return row ? { instanceId: row.instance_id, lastSeenAt: row.last_seen_at } : null;
  } catch {
    return null;
  }
}

// ------------------------------------------------------- lease worker
// Satu baris singleton ops_worker_lease = pemilik hak trading worker.
// Klaim di SQLite memakai BEGIN IMMEDIATE (penulis lain menunggu
// busy_timeout, lalu membaca lease terbaru) sehingga read-then-act
// dua worker yang start bersamaan tidak sama-sama merasa leader.
// Di mode snapshot Supabase klaim yang sama dipersist dengan simpan
// bersyarat versi (CAS) SEBELUM tick; yang kalah CAS memuat ulang
// dan mengevaluasi ulang, standby tidak menulis snapshot sama sekali.
// fencing_token naik tiap pengambilalihan: worker lama yang lease-nya
// diambil alih gagal cek fencing sebelum order berikutnya.

export interface WorkerLease {
  instanceId: string;
  fencingToken: number;
  acquiredAt: string;
  heartbeatAt: string;
  expiresAt: string;
}

export type WorkerLeaseClaim =
  | { claimed: true; lease: WorkerLease; renewed: boolean }
  | {
      claimed: false;
      leaderInstanceId: string;
      leaderLastSeenAt: string;
      leaderExpiresAtMs: number;
    };

interface LeaseRow {
  instance_id: string;
  fencing_token: number;
  acquired_at: string;
  heartbeat_at: string;
  expires_at: string;
}

function readLeaseRow(db: DatabaseSync): LeaseRow | undefined {
  return db
    .prepare(
      "SELECT instance_id, fencing_token, acquired_at, heartbeat_at, expires_at FROM ops_worker_lease WHERE id = 1",
    )
    .get() as LeaseRow | undefined;
}

export function currentWorkerLease(db: DatabaseSync): WorkerLease | null {
  try {
    ensureOpsTables(db);
    const row = readLeaseRow(db);
    return row
      ? {
          instanceId: row.instance_id,
          fencingToken: row.fencing_token,
          acquiredAt: row.acquired_at,
          heartbeatAt: row.heartbeat_at,
          expiresAt: row.expires_at,
        }
      : null;
  } catch {
    return null;
  }
}

/**
 * Klaim/perpanjang lease worker secara atomik (BEGIN IMMEDIATE).
 * - Lease segar milik instance lain -> standby (tidak menulis apa pun
 *   selain transaksi baca; pemanggil standby tidak persist snapshot).
 * - Lease milik sendiri -> perpanjang, token tetap.
 * - Lease kedaluwarsa/belum ada -> ambil alih, token naik.
 * - Belum ada baris lease tetapi heartbeat worker AKTIF lain segar
 *   (worker versi lama sebelum lease ada): hormati sebagai leader
 *   sampai heartbeat-nya basi, jangan rebut dari worker lama.
 * Heartbeat standby tidak pernah memblokir klaim.
 */
export function claimWorkerLease(
  db: DatabaseSync,
  instanceId: string,
  staleMs: number,
  nowMs: number = Date.now(),
): WorkerLeaseClaim {
  ensureOpsTables(db);
  const expiresAt = iso(nowMs + staleMs);
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = readLeaseRow(db);
    const rowFresh = row !== undefined && Date.parse(row.expires_at) > nowMs;
    if (row && rowFresh && row.instance_id !== instanceId) {
      db.exec("COMMIT");
      return {
        claimed: false,
        leaderInstanceId: row.instance_id,
        leaderLastSeenAt: row.heartbeat_at,
        leaderExpiresAtMs: Date.parse(row.expires_at),
      };
    }
    const renewedOwn = Boolean(row && rowFresh && row.instance_id === instanceId);
    if (!renewedOwn) {
      // Heartbeat AKTIF segar instance lain (termasuk worker versi
      // lama tanpa baris lease) memblokir pengambilalihan: leader
      // terbukti masih tick walau baris lease-nya kedaluwarsa.
      const legacy = liveWorkerInstance(db, instanceId, staleMs, nowMs);
      if (legacy) {
        db.exec("COMMIT");
        return {
          claimed: false,
          leaderInstanceId: legacy.instanceId,
          leaderLastSeenAt: legacy.lastSeenAt,
          leaderExpiresAtMs: Date.parse(legacy.lastSeenAt) + staleMs,
        };
      }
    }
    const renewed = Boolean(row && rowFresh && row.instance_id === instanceId);
    const token = renewed ? row!.fencing_token : (row?.fencing_token ?? 0) + 1;
    const acquiredAt = renewed ? row!.acquired_at : iso(nowMs);
    db.prepare(
      `INSERT INTO ops_worker_lease (id, instance_id, fencing_token, acquired_at, heartbeat_at, expires_at)
       VALUES (1, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         instance_id = excluded.instance_id,
         fencing_token = excluded.fencing_token,
         acquired_at = excluded.acquired_at,
         heartbeat_at = excluded.heartbeat_at,
         expires_at = excluded.expires_at`,
    ).run(instanceId, token, acquiredAt, iso(nowMs), expiresAt);
    db.exec("COMMIT");
    return {
      claimed: true,
      renewed,
      lease: {
        instanceId,
        fencingToken: token,
        acquiredAt,
        heartbeatAt: iso(nowMs),
        expiresAt,
      },
    };
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch { /* transaksi sudah selesai */ }
    throw err;
  }
}

/**
 * Perpanjang lease hanya bila instance+token masih pemilik (CAS).
 * Mengembalikan false bila lease sudah diambil alih worker lain —
 * pemanggil wajib berhenti trading (fencing).
 */
export function renewWorkerLease(
  db: DatabaseSync,
  instanceId: string,
  fencingToken: number,
  staleMs: number,
  nowMs: number = Date.now(),
): boolean {
  try {
    ensureOpsTables(db);
    const result = db
      .prepare(
        `UPDATE ops_worker_lease SET heartbeat_at = ?, expires_at = ?
         WHERE id = 1 AND instance_id = ? AND fencing_token = ?`,
      )
      .run(iso(nowMs), iso(nowMs + staleMs), instanceId, fencingToken);
    return Number(result.changes) > 0;
  } catch {
    return false;
  }
}

/** Cek fencing: lease masih milik instance+token ini dan belum kedaluwarsa. */
export function workerLeaseHeld(
  db: DatabaseSync,
  instanceId: string,
  fencingToken: number,
  nowMs: number = Date.now(),
): boolean {
  const lease = currentWorkerLease(db);
  return Boolean(
    lease &&
      lease.instanceId === instanceId &&
      lease.fencingToken === fencingToken &&
      Date.parse(lease.expiresAt) > nowMs,
  );
}

/** Lepas lease saat shutdown rapi (hanya pemilik token yang bisa). */
export function releaseWorkerLease(
  db: DatabaseSync,
  instanceId: string,
  fencingToken: number,
): boolean {
  try {
    ensureOpsTables(db);
    const result = db
      .prepare(
        "DELETE FROM ops_worker_lease WHERE id = 1 AND instance_id = ? AND fencing_token = ?",
      )
      .run(instanceId, fencingToken);
    return Number(result.changes) > 0;
  } catch {
    return false;
  }
}

export interface OpsAlert {
  kind: string;
  severity: OpsSeverity;
  title: string;
  message: string;
  at: string | null;
  botId?: number;
}

export interface OpsStatus {
  ok: boolean;
  checkedAt: string;
  worker: SourceStatus;
  cron: SourceStatus;
  dashboard: SourceStatus;
  alerts: OpsAlert[];
  recentEvents: {
    kind: string; severity: string; source: string;
    message: string; createdAt: string;
  }[];
  thresholds: OpsThresholds;
  snapshot: { bytes: number; thresholdBytes: number; overThreshold: boolean };
}

const fmtAge = (ms: number): string => {
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} detik`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} menit`;
  return `${(ms / 3_600_000).toFixed(1).replace(".", ",")} jam`;
};

/**
 * Status operasional untuk satu akun: heartbeat global worker/cron
 * + alert turunan + kejadian terbaru milik akun itu/global.
 * Baca-saja (tidak memutasi snapshot).
 */
export function getOpsStatus(
  db: DatabaseSync,
  userId: number,
  options: { nowMs?: number; thresholds?: OpsThresholds } = {},
): OpsStatus {
  const now = options.nowMs ?? Date.now();
  const thresholds = options.thresholds ?? opsThresholds();
  try {
    ensureOpsTables(db);
  } catch {
    /* tabel belum ada di skema tes lama: status never */
  }
  const worker = sourceStatus(db, "worker", now, thresholds.workerStaleMs);
  const cron = sourceStatus(db, "cron", now, thresholds.cronStaleMs);
  const dashboard = sourceStatus(db, "dashboard", now, thresholds.botStaleMs);
  const alerts: OpsAlert[] = [];

  let activeBots: { id: number; pair: string; created_at: string; last_tick_at: string | null }[] = [];
  try {
    activeBots = db
      .prepare(
        `SELECT b.id, b.pair, b.created_at, e.updated_at AS last_tick_at
         FROM bots b LEFT JOIN engine_state e ON e.bot_id = b.id
         WHERE b.user_id = ? AND b.status = 'aktif'
           AND COALESCE(b.emergency_stopped, 0) = 0
         ORDER BY b.id`,
      )
      .all(userId) as typeof activeBots;
  } catch {
    activeBots = [];
  }

  if (activeBots.length > 0 && worker.state === "never") {
    alerts.push({
      kind: "worker_never", severity: "warning",
      title: "Worker 24 jam belum dipasang",
      message:
        "Ini bukan error aplikasi: worker VPS memang belum pernah jalan, jadi bot hanya bergerak saat dashboard dibuka atau cron harian jalan. Pasang worker di VPS bila ingin bot jalan 24 jam (lihat docs/WORKER-VPS.md).",
      at: null,
    });
  }
  if (worker.state === "stale" || worker.state === "stopped") {
    alerts.push({
      kind: "worker_down", severity: "critical",
      title: "Worker tidak berdenyut",
      message:
        `Heartbeat worker terakhir ${worker.ageMs !== null ? fmtAge(worker.ageMs) : "?"} lalu` +
        `${worker.lastError ? `; error terakhir: ${worker.lastError}` : ""}. ` +
        "Bot tidak tick dari worker sampai prosesnya jalan lagi.",
      at: worker.lastSeenAt,
    });
  }
  if (worker.state === "standby") {
    alerts.push({
      kind: "worker_standby", severity: "info",
      title: "Worker standby (anti dobel)",
      message: "Ada instance worker lain yang masih hidup, instance ini menunggu agar trading tidak dobel.",
      at: worker.lastSeenAt,
    });
  }
  // Cron hanya jalur cadangan: alert basi hanya bila worker juga
  // tidak hidup, supaya tidak bising saat worker sehat.
  if (worker.state !== "alive" && cron.state === "stale") {
    alerts.push({
      kind: "cron_stale", severity: "warning",
      title: "Cron tick basi",
      message: `Cron tick terakhir ${cron.ageMs !== null ? fmtAge(cron.ageMs) : "?"} lalu dan worker tidak hidup. Periksa jadwal/secret cron.`,
      at: cron.lastSeenAt,
    });
  }

  // Kejadian terbaru: Binance, konflik snapshot, cron gagal, engine.
  let events: { kind: string; severity: string; source: string; message: string; created_at: string }[] = [];
  try {
    events = db
      .prepare(
        `SELECT kind, severity, source, message, created_at FROM ops_events
         WHERE (user_id IS NULL OR user_id = ?) AND created_at >= ?
         ORDER BY created_at DESC, id DESC LIMIT 50`,
      )
      .all(userId, iso(now - 24 * 3_600_000)) as typeof events;
  } catch {
    events = [];
  }
  const seenKinds = new Set<string>();
  for (const event of events) {
    const ageMs = now - Date.parse(event.created_at);
    // Konflik snapshot sesekali adalah pengaman konkurensi yang
    // bekerja: tick dilewati tanpa menimpa state baru dan siklus
    // berikutnya membaca state terbaru. Itu dicatat di recentEvents,
    // bukan alert. Alert hanya bila beruntun (>=10 dalam 1 jam),
    // yang menandakan kontensi nyata dan tick sering terlewat.
    const conflictBurst =
      event.kind === "snapshot_conflict" &&
      events.filter(
        (e) => e.kind === "snapshot_conflict" && now - Date.parse(e.created_at) <= 3_600_000,
      ).length >= 10;
    const relevant =
      (event.kind.startsWith("binance_") && ageMs <= 3_600_000) ||
      (((event.kind === "cron_failed" || event.kind === "engine_error") &&
        ageMs <= 24 * 3_600_000) ||
        conflictBurst);
    if (!relevant || seenKinds.has(event.kind)) continue;
    seenKinds.add(event.kind);
    const count =
      event.kind === "snapshot_conflict"
        ? events.filter(
            (e) => e.kind === event.kind && now - Date.parse(e.created_at) <= 3_600_000,
          ).length
        : events.filter((e) => e.kind === event.kind).length;
    const titles: Record<string, string> = {
      binance_rate_limit: "Binance rate-limit",
      binance_geo_block: "Binance geo-block",
      binance_unavailable: "Binance Testnet tidak terjangkau",
      binance_order_failed: "Order testnet gagal",
      snapshot_conflict: "Konflik snapshot state",
      cron_failed: "Cron tick gagal",
      engine_error: "Engine error",
    };
    alerts.push({
      kind: event.kind,
      severity: event.severity === "critical" ? "critical" : "warning",
      title: titles[event.kind] ?? "Kejadian operasional",
      message:
        count > 1
          ? `${event.message} (${count}x dalam ${event.kind === "snapshot_conflict" ? "1 jam" : "24 jam"} terakhir)`
          : event.message,
      at: event.created_at,
    });
  }

  for (const bot of activeBots) {
    const lastTickMs = bot.last_tick_at ? Date.parse(bot.last_tick_at) : NaN;
    const createdMs = Date.parse(bot.created_at);
    const referenceMs = Number.isFinite(lastTickMs) ? lastTickMs : createdMs;
    if (Number.isFinite(referenceMs) && now - referenceMs > thresholds.botStaleMs) {
      alerts.push({
        kind: "bot_stale", severity: "warning",
        title: `Bot ${bot.pair} lama tidak tick`,
        message: Number.isFinite(lastTickMs)
          ? `Tick berhasil terakhir ${fmtAge(now - lastTickMs)} lalu. Periksa worker/cron dan koneksi Binance Testnet.`
          : `Bot aktif sejak ${fmtAge(now - createdMs)} lalu tetapi belum pernah tick berhasil. Periksa worker/cron dan koneksi Binance Testnet.`,
        at: bot.last_tick_at,
        botId: bot.id,
      });
    }
  }

  const snapshotBytes = (() => {
    try { return Buffer.byteLength(JSON.stringify(serializeDb(db)), "utf8"); }
    catch { return 0; }
  })();
  const snapshotThreshold = (() => {
    const raw = Number(process.env.TUYUL_SNAPSHOT_ALERT_BYTES);
    return Number.isInteger(raw) && raw > 0 ? raw : 2_000_000;
  })();
  if (snapshotBytes > snapshotThreshold) {
    alerts.push({
      kind: "snapshot_large", severity: "warning",
      title: "Snapshot state besar",
      message: `Ukuran snapshot ${snapshotBytes} byte melewati ambang ${snapshotThreshold} byte (TUYUL_SNAPSHOT_ALERT_BYTES). Request bisa melambat; pertimbangkan memangkas data lama.`,
      at: null,
    });
  }
  const severityRank: Record<OpsSeverity, number> = { critical: 0, warning: 1, info: 2 };
  alerts.sort((a, b) => severityRank[a.severity] - severityRank[b.severity]);
  return {
    ok: !alerts.some((a) => a.severity === "critical"),
    checkedAt: iso(now),
    worker,
    cron,
    dashboard,
    alerts,
    recentEvents: events.slice(0, 20).map((e) => ({
      kind: e.kind, severity: e.severity, source: e.source,
      message: e.message, createdAt: e.created_at,
    })),
    thresholds,
    snapshot: {
      bytes: snapshotBytes,
      thresholdBytes: snapshotThreshold,
      overThreshold: snapshotBytes > snapshotThreshold,
    },
  };
}
