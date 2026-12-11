// Tuyul Trader — worker engine persisten 24 jam (proses terpisah).
//
//   npm run worker            loop terus (systemd/PM2 di VPS)
//   npm run worker:once       satu siklus lalu keluar (cron VPS)
//   npm run worker:check      validasi konfigurasi + koneksi state
//
// Mode state (TUYUL_WORKER_MODE=auto|sqlite|supabase, lihat
// src/worker/config.ts & docs/WORKER-VPS.md):
// - supabase: state yang sama dengan deploy Vercel. Tiap siklus
//   muat snapshot -> tick -> simpan bersyarat versi; persister
//   snapshot dipasang seperti serverless agar intent order testnet
//   terpersist SEBELUM Binance (versi snapshot diperbarui setelah
//   persist intent). Konflik simpan akhir tidak menimpa state baru
//   dan tick tidak diulang (anti order dobel); intent pending yang
//   sudah terpersist direkonsiliasi siklus berikut.
// - sqlite: file DB lokal yang sama dengan API lokal.
//
// Keamanan konkurensi: lease singleton + fencing token — klaim
// atomik/CAS sebelum tick, heartbeat berkala memperpanjang lease
// selama tick panjang, standby tidak trading dan tidak menulis
// snapshot, worker lama yang diambil alih gagal fencing sebelum
// order. Kegagalan beruntun -> backoff eksponensial+jitter.
// Shutdown SIGINT/SIGTERM menunggu tick berjalan selesai (batas
// TUYUL_WORKER_SHUTDOWN_TIMEOUT_MS) lalu mencatat status stopped.
//
// Health: TUYUL_WORKER_HEALTH_PORT>0 membuka GET /healthz di
// TUYUL_WORKER_HEALTH_HOST (bawaan 127.0.0.1) — 200 bila tick
// terakhir ok & segar, 503 bila basi/error. Tanpa secret di output.
//
// Live tetap dikunci: guard testnet divalidasi saat startup;
// signed order hanya Binance TESTNET (engine), selain itu paper.

import { createServer, type Server } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { initDb } from "../server/index.js";
import type { TickSummary } from "../server/engine.js";
import {
  recordHeartbeat,
  recordOpsEvent,
  releaseWorkerLease,
  renewWorkerLease,
} from "../server/monitoring.js";
import {
  loadSnapshotVersioned,
  SNAPSHOT_SCHEMA_VERSION,
  supabaseConfig,
  type SupabaseConfig,
} from "../server/store.js";
import { nextDelayMs, parseWorkerConfig, type WorkerConfig } from "./config.js";
import {
  cycleOnDb as cycleOnDbShared,
  cycleSupabase as cycleSupabaseShared,
  mergeIntoSnapshot,
  type CycleResult,
  type WorkerCycleOptions,
} from "./cycle.js";

const args = new Set(process.argv.slice(2));
const CHECK_ONLY = args.has("--check");
const ONCE = args.has("--once");

let config: WorkerConfig;
try {
  config = parseWorkerConfig();
} catch (err) {
  console.error(`[worker] konfigurasi tidak valid: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(2);
}

const startedAtMs = Date.now();
const state = {
  ticking: false,
  stopping: false,
  standby: false,
  fencingToken: null as number | null,
  leaderInstanceId: null as string | null,
  leaseExpiresAtMs: null as number | null,
  tickCount: 0,
  consecutiveFailures: 0,
  lastTickStartedAtMs: null as number | null,
  lastTickFinishedAtMs: null as number | null,
  lastTickOkAtMs: null as number | null,
  lastError: null as string | null,
  lastSummary: null as TickSummary | null,
};

function log(msg: string): void {
  console.log(`[${new Date().toISOString()}] [worker:${config.instanceId}] ${msg}`);
}

let sqliteDb: DatabaseSync | null = null;
function openSqlite(): DatabaseSync {
  if (sqliteDb) return sqliteDb;
  const dbFile = resolve(config.dbPath);
  mkdirSync(dirname(dbFile), { recursive: true });
  sqliteDb = new DatabaseSync(dbFile);
  sqliteDb.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  initDb(sqliteDb);
  const marker = sqliteDb.prepare(
    "SELECT value FROM settings WHERE user_id = 0 AND key = 'tuyulSchemaVersion'",
  ).get() as { value: string } | undefined;
  if (marker && Number(marker.value) > SNAPSHOT_SCHEMA_VERSION) {
    throw new Error(
      `Skema DB versi ${marker.value} lebih baru dari yang didukung worker ini (maks ${SNAPSHOT_SCHEMA_VERSION}); perbarui worker dulu.`,
    );
  }
  return sqliteDb;
}

function cycleOptions(): WorkerCycleOptions {
  return {
    instanceId: config.instanceId,
    leaseStaleMs: config.leaseStaleMs,
    intervalMs: config.intervalMs,
    startedAtMs,
    mode: config.mode,
    heartbeatMs: config.heartbeatMs,
    tickBudgetMs: config.tickTimeoutMs,
    log,
    onStandby: (standby) => { state.standby = standby; },
    onLease: (info) => {
      state.standby = info.standby;
      state.fencingToken = info.fencingToken;
      state.leaderInstanceId = info.leaderInstanceId;
      state.leaseExpiresAtMs = info.leaseExpiresAtMs;
    },
  };
}

async function runCycle(): Promise<CycleResult> {
  state.ticking = true;
  state.lastTickStartedAtMs = Date.now();
  try {
    const result =
      config.mode === "supabase"
        ? await cycleSupabaseShared(supabaseConfig() as SupabaseConfig, cycleOptions())
        : await cycleOnDbShared(openSqlite(), cycleOptions());
    state.lastTickFinishedAtMs = Date.now();
    if (result.ok) {
      state.consecutiveFailures = 0;
      state.lastError = null;
      if (!result.standby) {
        state.tickCount += 1;
        state.lastTickOkAtMs = state.lastTickFinishedAtMs;
        state.lastSummary = result.summary;
      }
      const s = result.summary;
      if (s) {
        log(
          s.killSwitch
            ? "kill switch AKTIF — trading dihentikan tick ini"
            : `tick ${s.mode}: bot=${s.botsChecked} order=${s.orders} hold=${s.holds} ditolak=${s.rejected}`,
        );
      }
    } else {
      state.consecutiveFailures += 1;
      state.lastError = result.error;
    }
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    state.lastTickFinishedAtMs = Date.now();
    state.consecutiveFailures += 1;
    state.lastError = message;
    log(`tick error (loop lanjut dengan backoff): ${message}`);
    if (config.mode === "sqlite") {
      try {
        recordHeartbeat(openSqlite(), {
          source: "worker", instanceId: config.instanceId, status: "error",
          startedAtMs, ticked: true, tickOk: false, error: message,
          detail: { mode: config.mode },
        });
        recordOpsEvent(openSqlite(), {
          kind: "engine_error", severity: "warning", source: "worker",
          message: `Worker tick error: ${message.slice(0, 240)}`,
          dedupeKey: "engine_error:worker",
        });
      } catch { /* abaikan */ }
    }
    return { ok: false, standby: false, conflict: false, summary: null, error: message, fencingToken: state.fencingToken, leaderInstanceId: state.leaderInstanceId, leaseExpiresAtMs: state.leaseExpiresAtMs };
  } finally {
    state.ticking = false;
  }
}

// ------------------------------------------------------------- health HTTP

function healthPayload(): { status: number; body: Record<string, unknown> } {
  const now = Date.now();
  const staleMs = Math.max(config.leaseStaleMs, config.intervalMs * 3);
  const tickAgeMs = state.lastTickOkAtMs === null ? null : now - state.lastTickOkAtMs;
  const tickRunningMs =
    state.ticking && state.lastTickStartedAtMs !== null
      ? now - state.lastTickStartedAtMs
      : null;
  // Standby hanya sehat bila leader pemegang lease terbukti segar;
  // standby berdenyut sendiri (atau dua standby) bukan health sehat.
  const standbyHealthy =
    state.standby &&
    state.leaseExpiresAtMs !== null &&
    state.leaseExpiresAtMs > now;
  const healthy =
    !state.stopping &&
    (standbyHealthy ||
      (!state.standby && tickAgeMs !== null && tickAgeMs <= staleMs)) &&
    (tickRunningMs === null || tickRunningMs <= config.tickTimeoutMs);
  return {
    status: healthy ? 200 : 503,
    body: {
      ok: healthy,
      app: "Tuyul Trader worker",
      mode: config.mode,
      instanceId: config.instanceId,
      standby: state.standby,
      leaderInstanceId: state.leaderInstanceId,
      leaseExpiresAt: state.leaseExpiresAtMs ? new Date(state.leaseExpiresAtMs).toISOString() : null,
      uptimeSec: Math.round((now - startedAtMs) / 1000),
      intervalMs: config.intervalMs,
      tickCount: state.tickCount,
      consecutiveFailures: state.consecutiveFailures,
      lastTickOkAt: state.lastTickOkAtMs ? new Date(state.lastTickOkAtMs).toISOString() : null,
      lastError: state.lastError,
    },
  };
}

let healthServer: Server | null = null;
function startHealthServer(): void {
  if (config.healthPort <= 0) return;
  healthServer = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (path !== "/healthz" && path !== "/readyz") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "tidak ditemukan" }));
      return;
    }
    const { status, body } = healthPayload();
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  });
  healthServer.listen(config.healthPort, config.healthHost, () => {
    log(`health endpoint http://${config.healthHost}:${config.healthPort}/healthz`);
  });
  healthServer.on("error", (err) => log(`health endpoint error: ${err.message}`));
}

// ------------------------------------------------------------------- loop

let loopTimer: NodeJS.Timeout | null = null;
let heartbeatTimer: NodeJS.Timeout | null = null;
let inFlight: Promise<CycleResult> | null = null;

function scheduleNext(elapsedMs = 0): void {
  if (state.stopping) return;
  const delay = nextDelayMs(config, state.consecutiveFailures, Math.random, elapsedMs);
  loopTimer = setTimeout(() => void loop(), delay);
}

async function loop(): Promise<void> {
  if (state.stopping) return;
  const startedAt = Date.now();
  inFlight = runCycle();
  await inFlight;
  inFlight = null;
  scheduleNext(Date.now() - startedAt);
}

function startHeartbeatTimer(): void {
  // Mode sqlite: heartbeat terpisah agar lease/status segar walau
  // interval tick panjang. Bila tick menggantung melewati timeout,
  // heartbeat dihentikan supaya lease kedaluwarsa dan worker
  // standby lain bisa mengambil alih (watchdog).
  if (config.mode !== "sqlite") return;
  heartbeatTimer = setInterval(() => {
    if (state.stopping) return;
    const tickRunningMs =
      state.ticking && state.lastTickStartedAtMs !== null
        ? Date.now() - state.lastTickStartedAtMs
        : 0;
    if (tickRunningMs > config.tickTimeoutMs) {
      log(`watchdog: tick berjalan ${Math.round(tickRunningMs / 1000)} detik melewati timeout, heartbeat dihentikan`);
      return;
    }
    try {
      if (!state.standby && state.fencingToken !== null) {
        const held = renewWorkerLease(
          openSqlite(), config.instanceId, state.fencingToken, config.leaseStaleMs,
        );
        if (!held) {
          state.standby = true;
          state.fencingToken = null;
          log("lease diambil alih worker lain; instance ini standby (fencing)");
          return;
        }
        state.leaseExpiresAtMs = Date.now() + config.leaseStaleMs;
      }
      recordHeartbeat(openSqlite(), {
        source: "worker", instanceId: config.instanceId,
        status: state.standby ? "standby" : state.lastError ? "degraded" : "ok",
        startedAtMs, error: state.lastError,
        detail: { mode: config.mode, intervalMs: config.intervalMs, fencingToken: state.fencingToken },
      });
    } catch { /* abaikan */ }
  }, Math.max(250, Math.min(config.heartbeatMs, Math.floor(config.leaseStaleMs / 3))));
}

async function shutdown(signal: string): Promise<void> {
  if (state.stopping) {
    log(`${signal} kedua — keluar paksa`);
    process.exit(130);
  }
  state.stopping = true;
  log(`${signal} diterima — berhenti rapi, menunggu tick berjalan`);
  if (loopTimer) clearTimeout(loopTimer);
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  if (inFlight) {
    const settled = await Promise.race([
      inFlight.catch(() => undefined).then(() => true),
      new Promise<false>((r) => setTimeout(() => r(false), config.shutdownTimeoutMs)),
    ]);
    if (!settled) {
      // Tick masih berjalan (mungkin order sedang terbang): JANGAN
      // melepas lease/menutup DB di bawahnya dan jangan keluar
      // seolah rapi. Intent order sudah terpersist sebelum Binance,
      // jadi siklus berikut merekonsiliasi; lease dibiarkan
      // kedaluwarsa agar standby mengambil alih. Keluar nonzero
      // agar supervisor me-restart.
      log("shutdown timeout: tick belum selesai, keluar tanpa melepas lease; intent pending direkonsiliasi siklus berikut");
      process.exit(1);
    }
  }
  try {
    if (config.mode === "sqlite") {
      if (state.fencingToken !== null) {
        releaseWorkerLease(openSqlite(), config.instanceId, state.fencingToken);
      }
      recordHeartbeat(openSqlite(), {
        source: "worker", instanceId: config.instanceId, status: "stopped",
        startedAtMs, detail: { mode: config.mode },
      });
    } else if (state.fencingToken !== null) {
      // Standby tidak menulis snapshot, termasuk saat shutdown.
      const cfg = supabaseConfig();
      const token = state.fencingToken;
      if (cfg) {
        await Promise.race([
          mergeIntoSnapshot(cfg, (db) => {
            releaseWorkerLease(db, config.instanceId, token);
            recordHeartbeat(db, {
              source: "worker", instanceId: config.instanceId, status: "stopped",
              startedAtMs, detail: { mode: config.mode },
            });
          }),
          new Promise((r) => setTimeout(r, 5_000)),
        ]);
      }
    }
  } catch { /* abaikan */ }
  healthServer?.close();
  try { sqliteDb?.close(); } catch { /* abaikan */ }
  log("worker berhenti");
  process.exit(0);
}

async function checkOnly(): Promise<void> {
  const report: Record<string, unknown> = {
    ok: true,
    mode: config.mode,
    instanceId: config.instanceId,
    intervalMs: config.intervalMs,
    healthPort: config.healthPort,
    liveTrading: "locked (testnet/paper only)",
  };
  if (config.mode === "sqlite") {
    const db = openSqlite();
    const bots = db.prepare("SELECT COUNT(*) AS c FROM bots").get() as { c: number };
    report.dbPath = resolve(config.dbPath);
    report.bots = bots.c;
    db.close();
  } else {
    const cfg = supabaseConfig() as SupabaseConfig;
    const { data: snapshot, version } = await loadSnapshotVersioned(cfg);
    report.snapshotExists = snapshot !== null;
    report.snapshotVersion = version;
    const memoryDb = new DatabaseSync(":memory:");
    try {
      initDb(memoryDb, snapshot);
      const bots = memoryDb.prepare("SELECT COUNT(*) AS c FROM bots").get() as { c: number };
      report.bots = bots.c;
    } finally {
      memoryDb.close();
    }
  }
  console.log(JSON.stringify(report, null, 2));
}

async function main(): Promise<void> {
  if (args.has("--help") || args.has("-h")) {
    console.log("Pemakaian: npm run worker [-- --once | --check]\nLihat docs/WORKER-VPS.md untuk konfigurasi env.");
    return;
  }
  if (CHECK_ONLY) {
    await checkOnly();
    return;
  }
  log(
    `mulai mode=${config.mode} interval=${config.intervalMs}ms ` +
      (config.mode === "sqlite" ? `db=${resolve(config.dbPath)}` : "state=snapshot Supabase"),
  );
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("unhandledRejection", (err) => {
    log(`unhandledRejection: ${err instanceof Error ? err.message : String(err)}`);
  });
  process.on("uncaughtException", (err) => {
    log(`uncaughtException, keluar agar supervisor me-restart: ${err.message}`);
    process.exit(1);
  });
  startHealthServer();
  startHeartbeatTimer();
  if (ONCE) {
    const result = await runCycle();
    healthServer?.close();
    try { sqliteDb?.close(); } catch { /* abaikan */ }
    process.exit(result.ok ? 0 : 1);
  }
  await loop();
}

main().catch((err) => {
  console.error(`[worker] gagal mulai: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
