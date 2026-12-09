// Tuyul Trader — worker engine lokal (proses terpisah: `npm run worker`).
//
// Loop tiap WORKER_INTERVAL_MS menjalankan satu siklus engine yang sama
// dengan endpoint tick serverless (src/server/engine.ts): cek kill
// switch, strategi scalping/DCA/grid, risk manager, order paper
// idempotent, signed order hanya Binance TESTNET bila key terisi
// (Pengaturan diprioritaskan, fallback env). State per bot persisten di
// tabel engine_state, jadi worker lokal dan tick deploy nyambung.
//
// Di deploy Vercel worker 24 jam tidak jalan; gantinya endpoint
// /api/cron/tick (cron) + /api/engine/tick (dashboard dibuka, throttle).

import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { initDb } from "../server/index.js";
import { runEngineTick } from "../server/engine.js";

const DB_PATH = process.env.DB_PATH || "data/tuyul.db";
const INTERVAL_MS = Math.max(1_000, Number(process.env.WORKER_INTERVAL_MS) || 15_000);

let db: DatabaseSync;
let timer: NodeJS.Timeout | null = null;
let ticking = false;
let stopping = false;

function log(msg: string): void {
  console.log(`[${new Date().toISOString()}] [worker] ${msg}`);
}

async function tick(): Promise<void> {
  if (ticking || stopping) return;
  ticking = true;
  try {
    const summary = await runEngineTick(db, { bucketMs: INTERVAL_MS });
    log(
      summary.killSwitch
        ? "kill switch AKTIF — trading dihentikan tick ini"
        : `tick ${summary.mode}: bot=${summary.botsChecked} order=${summary.orders} ` +
            `hold=${summary.holds} ditolak=${summary.rejected}`,
    );
  } catch (err) {
    log(`tick error (loop lanjut): ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    ticking = false;
  }
}

function shutdown(signal: string): void {
  if (stopping) return;
  stopping = true;
  log(`${signal} diterima — worker berhenti rapi`);
  if (timer) clearInterval(timer);
  try {
    db?.close();
  } catch {
    /* abaikan */
  }
  process.exit(0);
}

function main(): void {
  const dbFile = resolve(DB_PATH);
  mkdirSync(dirname(dbFile), { recursive: true });
  db = new DatabaseSync(dbFile);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  initDb(db);
  log(`Tuyul Trader worker mulai — DB ${dbFile}, interval ${INTERVAL_MS}ms`);
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  void tick();
  timer = setInterval(() => void tick(), INTERVAL_MS);
}

main();
