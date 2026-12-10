// Tuyul Trader — worker engine persisten 24 jam (proses terpisah).
//
//   npm run worker            loop terus (systemd/PM2 di VPS)
//   npm run worker:once       satu siklus lalu keluar (cron VPS)
//   npm run worker:check      validasi konfigurasi + koneksi state
//
// Mode state (TUYUL_WORKER_MODE=auto|sqlite|supabase, lihat
// src/worker/config.ts & docs/WORKER-VPS.md):
// - supabase: state yang sama dengan deploy Vercel. Tiap siklus
//   muat snapshot -> tick -> simpan bersyarat versi; konflik tidak
//   menimpa state baru dan tick tidak diulang (anti order dobel),
//   kejadian konflik dicatat best-effort ke snapshot terbaru.
// - sqlite: file DB lokal yang sama dengan API lokal.
//
// Keamanan konkurensi: lease heartbeat — instance worker kedua
// yang melihat worker lain masih hidup masuk standby dan tidak
// trading. Kegagalan beruntun -> backoff eksponensial+jitter.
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
import { runEngineTick, type TickSummary } from "../server/engine.js";
import {
  liveWorkerInstance,
  recordHeartbeat,
  recordOpsEvent,
} from "../server/monitoring.js";
import {
  loadSnapshotVersioned,
  saveSnapshotConditional,
  serializeDb,
  supabaseConfig,
  type SupabaseConfig,
} from "../server/store.js";
import { nextDelayMs, parseWorkerConfig, type WorkerConfig } from "./config.js";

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
  return sqliteDb;
}

interface CycleResult {
  ok: boolean;
  standby: boolean;
  conflict: boolean;
  summary: TickSummary | null;
  error: string | null;
}

/** Satu siklus di atas db yang diberikan (sqlite persisten / snapshot in-memory). */
async function cycleOnDb(db: DatabaseSync): Promise<CycleResult> {
  const leader = liveWorkerInstance(db, config.instanceId, config.leaseStaleMs);
  if (leader) {
    state.standby = true;
    recordHeartbeat(db, {
      source: "worker", instanceId: config.instanceId, status: "standby",
      startedAtMs, detail: { mode: config.mode, leader: leader.instanceId },
    });
    log(`standby: worker ${leader.instanceId} masih hidup (heartbeat ${leader.lastSeenAt}), tidak trading`);
    return { ok: true, standby: true, conflict: false, summary: null, error: null };
  }
  state.standby = false;
  const summary = await runEngineTick(db, { bucketMs: config.intervalMs, source: "worker" });
  recordHeartbeat(db, {
    source: "worker", instanceId: config.instanceId, status: "ok",
    startedAtMs, ticked: true, tickOk: true,
    detail: {
      mode: config.mode, intervalMs: config.intervalMs,
      botsChecked: summary.botsChecked, orders: summary.orders,
      holds: summary.holds, rejected: summary.rejected,
    },
  });
  return { ok: true, standby: false, conflict: false, summary, error: null };
}

/** Catat konflik/heartbeat ke snapshot terbaru (best-effort, sekali). */
async function mergeIntoSnapshot(
  cfg: SupabaseConfig,
  apply: (db: DatabaseSync) => void,
): Promise<void> {
  try {
    const { data: snapshot, version } = await loadSnapshotVersioned(cfg);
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

async function cycleSupabase(cfg: SupabaseConfig): Promise<CycleResult> {
  const { data: snapshot, version } = await loadSnapshotVersioned(cfg);
  const memoryDb = new DatabaseSync(":memory:");
  let result: CycleResult;
  try {
    initDb(memoryDb, snapshot);
    result = await cycleOnDb(memoryDb);
    const saved = await saveSnapshotConditional(cfg, serializeDb(memoryDb), version);
    if (!saved) {
      // State berubah bersamaan (dashboard/cron/user). Snapshot hasil
      // tick dibuang, tick TIDAK diulang (order eksternal bisa dobel);
      // siklus berikutnya membaca state terbaru.
      log("konflik snapshot: hasil tick dibuang, tidak menimpa state baru");
      await mergeIntoSnapshot(cfg, (db) => {
        recordOpsEvent(db, {
          kind: "snapshot_conflict", severity: "warning", source: "worker",
          message: "Worker: simpan snapshot konflik dengan perubahan bersamaan; tick dilewati tanpa menimpa state baru.",
          dedupeKey: "snapshot_conflict:worker",
        });
        recordHeartbeat(db, {
          source: "worker", instanceId: config.instanceId, status: "degraded",
          startedAtMs, ticked: true, tickOk: false,
          error: "konflik snapshot, tick dilewati",
          detail: { mode: config.mode },
        });
      });
      return { ok: false, standby: result.standby, conflict: true, summary: null, error: "konflik snapshot" };
    }
    return result;
  } finally {
    memoryDb.close();
  }
}

async function runCycle(): Promise<CycleResult> {
  state.ticking = true;
  state.lastTickStartedAtMs = Date.now();
  try {
    const result =
      config.mode === "supabase"
        ? await cycleSupabase(supabaseConfig() as SupabaseConfig)
        : await cycleOnDb(openSqlite());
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
    return { ok: false, standby: false, conflict: false, summary: null, error: message };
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
  const healthy =
    !state.stopping &&
    (state.standby ||
      (tickAgeMs !== null && tickAgeMs <= staleMs)) &&
    (tickRunningMs === null || tickRunningMs <= config.tickTimeoutMs);
  return {
    status: healthy ? 200 : 503,
    body: {
      ok: healthy,
      app: "Tuyul Trader worker",
      mode: config.mode,
      instanceId: config.instanceId,
      standby: state.standby,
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

function scheduleNext(): void {
  if (state.stopping) return;
  const delay = nextDelayMs(config, state.consecutiveFailures);
  loopTimer = setTimeout(() => void loop(), delay);
}

async function loop(): Promise<void> {
  if (state.stopping) return;
  inFlight = runCycle();
  await inFlight;
  inFlight = null;
  scheduleNext();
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
      recordHeartbeat(openSqlite(), {
        source: "worker", instanceId: config.instanceId,
        status: state.standby ? "standby" : state.lastError ? "degraded" : "ok",
        startedAtMs, error: state.lastError,
        detail: { mode: config.mode, intervalMs: config.intervalMs },
      });
    } catch { /* abaikan */ }
  }, config.heartbeatMs);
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
    await Promise.race([
      inFlight.catch(() => undefined),
      new Promise((r) => setTimeout(r, config.shutdownTimeoutMs)),
    ]);
  }
  try {
    if (config.mode === "sqlite") {
      recordHeartbeat(openSqlite(), {
        source: "worker", instanceId: config.instanceId, status: "stopped",
        startedAtMs, detail: { mode: config.mode },
      });
    } else {
      const cfg = supabaseConfig();
      if (cfg) {
        await Promise.race([
          mergeIntoSnapshot(cfg, (db) =>
            recordHeartbeat(db, {
              source: "worker", instanceId: config.instanceId, status: "stopped",
              startedAtMs, detail: { mode: config.mode },
            }),
          ),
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
