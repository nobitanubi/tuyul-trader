// Satu siklus bot engine Tuyul Trader di atas DatabaseSync (skema server).
//
// Dipakai bersama oleh:
// - worker lokal (loop tiap WORKER_INTERVAL_MS), dan
// - endpoint tick serverless (cron Vercel / pemicu saat dashboard dibuka).
//
// State per bot yang dulu hanya di memori worker (riwayat harga, Profit/Loss
// terealisasi) kini persisten di tabel engine_state, jadi tick
// serverless yang prosesnya berganti-ganti tetap nyambung. Posisi
// terbuka dibaca/ditulis di tabel positions (entry_price = harga
// rata-rata IDR, quantity = qty base asset).
//
// Tick cron/worker menjalankan bot semua akun; tick dashboard hanya
// bot akun yang login (options.userId). Kill switch, settings, dan
// kredensial dibaca per pemilik bot — data antar akun tidak dicampur.
//
// Signed order hanya Binance TESTNET bila key pemilik bot terisi
// (Pengaturan diprioritaskan; fallback env hanya akun legacy nobi).
// Respons Binance direkonsiliasi (executedQty/status/fills/fee);
// order testnet gagal TIDAK diam-diam menjadi paper: posisi tidak
// berubah dan kegagalan dicatat sebagai order failed berstatus jelas.
// Satu-satunya pengecualian stop darurat (pengguna memerintahkan tutup
// sekarang): penutupan paper dilabeli paper-testnet-failed + status
// testnet_failed di transaksi/order, bukan paper biasa.
// Tanpa key: paper penuh dengan fee/spread/slippage realistis.
// Short selalu paper. Live tetap dikunci. Nilai key tidak pernah
// di-log/dikembalikan.

import type { DatabaseSync } from "node:sqlite";
import {
  BinanceOrderQueryError,
  classifyBinanceError,
  MAX_FX_FETCH_AGE_MS,
  MAX_PRICE_AGE_MS,
  deterministicClientOrderId,
  getUsdIdrRate,
  placeTestnetOrder,
  queryTestnetOrder,
  TestnetOrderUnknownError,
  type BinanceErrorInfo,
  type TestnetCredentials,
} from "../shared/binance.js";
import { getMarketPrice } from "../shared/market-data.js";
import { ensureOpsTables, recordOpsEvent } from "./monitoring.js";
import {
  markExternalOrderAttempted,
  persistSnapshotNow,
  recordExternalOrderOutcome,
} from "./store.js";
import { resolveTestnetCredentials } from "../shared/credentials.js";
import { assetProfile, computeIndicators, decide, COOLDOWN_AFTER_STOP_LOSS_MS, COOLDOWN_AFTER_TAKE_PROFIT_MS, COOLDOWN_AFTER_TRADE_MS, type Direction, type StrategyKind } from "../shared/strategy.js";
import {
  drawdownPctFromPeak, drawdownResetDue, riskPreset,
  validatePortfolioRisk, validateRisk,
} from "../shared/risk.js";
import {
  applyTickSample, contiguousSamples, EVAL_INTERVAL_LABEL, EVAL_INTERVAL_MS,
  parsePriceSamples, volatilityPerTickPct, type PriceSample,
} from "../shared/timescale.js";
import { estimateExitCostPct, MIN_ORDER_IDR, netPnlPct, paperFill, reconcileTestnetOrder, type ReconciledOrder } from "../shared/execution.js";
import { roundToDecimals } from "../shared/decimal.js";
import { createNotification, ensureNotificationTables, processPushOutbox } from "./notifications.js";
import {
  accountEntitlement,
  ensureEntitlementSchema,
  entryGateBlock,
  normalizeBotEnvironment,
  type AccountEntitlement,
  type BotEnvironment,
  type EngineSource,
  type EntryGateBlock,
} from "./entitlement.js";

export type { EngineSource } from "./entitlement.js";

export function ensureEngineTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS engine_state (
      bot_id           INTEGER PRIMARY KEY,
      history_json     TEXT NOT NULL DEFAULT '[]',
      realized_pnl_idr REAL NOT NULL DEFAULT 0,
      tick_count       INTEGER NOT NULL DEFAULT 0,
      last_trade_tick  INTEGER NOT NULL DEFAULT -100,
      updated_at       TEXT NOT NULL
    );
  `);
  const cols = new Set(
    (db.prepare("PRAGMA table_info(engine_state)").all() as { name: string }[]).map((c) => c.name),
  );
  if (!cols.has("tick_count")) db.exec("ALTER TABLE engine_state ADD COLUMN tick_count INTEGER NOT NULL DEFAULT 0");
  if (!cols.has("last_trade_tick")) db.exec("ALTER TABLE engine_state ADD COLUMN last_trade_tick INTEGER NOT NULL DEFAULT -100");
  if (!cols.has("peak_pnl_pct")) db.exec("ALTER TABLE engine_state ADD COLUMN peak_pnl_pct REAL NOT NULL DEFAULT 0");
  if (!cols.has("position_level")) db.exec("ALTER TABLE engine_state ADD COLUMN position_level INTEGER NOT NULL DEFAULT 0");
  if (!cols.has("partial_tp_done")) db.exec("ALTER TABLE engine_state ADD COLUMN partial_tp_done INTEGER NOT NULL DEFAULT 0");
  if (!cols.has("last_dca_at")) db.exec("ALTER TABLE engine_state ADD COLUMN last_dca_at TEXT");
  // Versi state perdagangan: naik HANYA saat fill diterapkan
  // (engine/rekonsiliasi/manual/emergency), bukan tiap tick.
  // Inilah identitas keputusan idempotency, menggantikan bucket
  // wall-clock: retry keputusan yang sama pada versi yang sama
  // tertekan, keputusan sah berikutnya (versi naik setelah fill)
  // tidak pernah tertekan walau masih dalam detik yang sama.
  if (!cols.has("state_version")) db.exec("ALTER TABLE engine_state ADD COLUMN state_version INTEGER NOT NULL DEFAULT 0");
  // Tranche nyata per level/beli + cooldown berbasis waktu (tahap 3).
  if (!cols.has("tranches_json")) db.exec("ALTER TABLE engine_state ADD COLUMN tranches_json TEXT");
  if (!cols.has("cooldown_until_at")) db.exec("ALTER TABLE engine_state ADD COLUMN cooldown_until_at TEXT");
  if (!cols.has("last_trade_at")) db.exec("ALTER TABLE engine_state ADD COLUMN last_trade_at TEXT");
  // Tahap 4: puncak ekuitas MTM bot (drawdown peak-to-trough),
  // awal blokir drawdown (reset setelah 24 jam flat), dan profil
  // entry/grid yang dibekukan selama episode posisi terbuka.
  if (!cols.has("equity_peak_idr")) db.exec("ALTER TABLE engine_state ADD COLUMN equity_peak_idr REAL");
  if (!cols.has("drawdown_blocked_since")) db.exec("ALTER TABLE engine_state ADD COLUMN drawdown_blocked_since TEXT");
  if (!cols.has("frozen_entry_threshold_pct")) db.exec("ALTER TABLE engine_state ADD COLUMN frozen_entry_threshold_pct REAL");
  if (!cols.has("frozen_grid_band_pct")) db.exec("ALTER TABLE engine_state ADD COLUMN frozen_grid_band_pct REAL");
  // Versi baris untuk saveState bersyarat (tahap 5): naik tiap simpan,
  // saveState basi tidak menimpa realized/level/peak yang lebih baru.
  if (!cols.has("row_version")) db.exec("ALTER TABLE engine_state ADD COLUMN row_version INTEGER NOT NULL DEFAULT 0");
  // Kunci tick per bot lintas proses SQLite (dashboard + worker file
  // yang sama). Tidak ikut snapshot (mode deploy dijaga CAS versi);
  // kedaluwarsa agar proses mati tidak mengunci bot selamanya.
  db.exec(`CREATE TABLE IF NOT EXISTS bot_tick_locks (
    bot_id INTEGER PRIMARY KEY,
    owner TEXT NOT NULL,
    expires_at_ms INTEGER NOT NULL
  )`);
}

/** Klaim kunci tick per bot atomik; false bila proses lain memegangnya. */
export function acquireBotTickLock(
  db: DatabaseSync, botId: number, owner: string, ttlMs = 45_000,
): boolean {
  ensureEngineTable(db);
  const now = Date.now();
  const result = db.prepare(
    `INSERT INTO bot_tick_locks (bot_id, owner, expires_at_ms) VALUES (?, ?, ?)
     ON CONFLICT(bot_id) DO UPDATE SET owner = excluded.owner,
       expires_at_ms = excluded.expires_at_ms
     WHERE bot_tick_locks.expires_at_ms <= ? OR bot_tick_locks.owner = excluded.owner`,
  ).run(botId, owner, now + ttlMs, now);
  return Number(result.changes) > 0;
}
export function releaseBotTickLock(db: DatabaseSync, botId: number, owner: string): void {
  try {
    db.prepare("DELETE FROM bot_tick_locks WHERE bot_id = ? AND owner = ?").run(botId, owner);
  } catch { /* tabel belum ada */ }
}

function tableCols(db: DatabaseSync, table: string): Set<string> {
  return new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name),
  );
}

/**
 * Kolom eksekusi realistis + rekonsiliasi (migrasi idempoten, toleran
 * tabel belum ada di DB/skema tes lama): fee, qty, harga referensi,
 * biaya spread/slippage, sumber & status order di transaksi; rincian
 * order Binance (executed qty, quote, fee, status, alasan gagal) di
 * orders. Baris lama mendapat NULL (tidak dikarang).
 */
export function ensureExecutionColumns(db: DatabaseSync): void {
  const txCols: Record<string, string> = {
    quantity: "REAL", fee_idr: "INTEGER", notional_idr: "INTEGER",
    reference_price_idr: "INTEGER", execution_cost_idr: "INTEGER",
    source: "TEXT", order_status: "TEXT",
  };
  const existingTx = tableCols(db, "transactions");
  if (existingTx.size > 0) {
    for (const [name, type] of Object.entries(txCols)) {
      if (!existingTx.has(name)) db.exec(`ALTER TABLE transactions ADD COLUMN ${name} ${type}`);
    }
  }
  const orderCols: Record<string, string> = {
    requested_quantity: "REAL", executed_quantity: "REAL", quote_amount: "REAL",
    fee_amount: "REAL", fee_asset: "TEXT", fee_idr: "INTEGER",
    exchange_order_id: "TEXT", exchange_status: "TEXT", failure_reason: "TEXT",
    client_order_id: "TEXT", intent_json: "TEXT", applied_at: "TEXT",
    // Rekonsiliasi delta kumulatif (tahap 5): qty/quote/fee yang
    // SUDAH diterapkan ke posisi, agar partial berikutnya hanya
    // menerapkan selisihnya tepat sekali. reconcile_open=1 selama
    // order masih bisa bertambah fill (NEW/PARTIALLY_FILLED).
    applied_executed_quantity: "REAL", applied_quote_amount: "REAL",
    applied_fee_json: "TEXT", applied_quantity: "REAL",
    reconcile_open: "INTEGER NOT NULL DEFAULT 0",
  };
  const existingOrders = tableCols(db, "orders");
  if (existingOrders.size > 0) {
    for (const [name, type] of Object.entries(orderCols)) {
      if (!existingOrders.has(name)) db.exec(`ALTER TABLE orders ADD COLUMN ${name} ${type}`);
    }
  }
}

/**
 * Perluas CHECK side transactions untuk short paper:
 * SHORT = buka short, COVER = tutup short, COVER_STOP_LOSS = tutup
 * short kena stop-loss. Migrasi tabel lama mempertahankan semua baris.
 */
export function ensureTransactionSides(db: DatabaseSync): void {
  const row = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'transactions'",
  ).get() as { sql: string } | undefined;
  if (!row || row.sql.includes("'SHORT'")) return;
  ensureExecutionColumns(db);
  db.exec(`
    CREATE TABLE transactions_new (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    INTEGER NOT NULL REFERENCES users(id),
      bot_id     INTEGER REFERENCES bots(id) ON DELETE SET NULL,
      pair       TEXT    NOT NULL,
      side       TEXT    NOT NULL CHECK (side IN ('BUY','SELL','STOP_LOSS','SHORT','COVER','COVER_STOP_LOSS')),
      amount_idr INTEGER NOT NULL,
      price_idr  INTEGER NOT NULL DEFAULT 0,
      created_at TEXT    NOT NULL,
      quantity REAL, fee_idr INTEGER, notional_idr INTEGER,
      reference_price_idr INTEGER, execution_cost_idr INTEGER,
      source TEXT, order_status TEXT
    );
    INSERT INTO transactions_new (id, user_id, bot_id, pair, side, amount_idr, price_idr, created_at,
      quantity, fee_idr, notional_idr, reference_price_idr, execution_cost_idr, source, order_status)
      SELECT id, user_id, bot_id, pair, side, amount_idr, price_idr, created_at,
      quantity, fee_idr, notional_idr, reference_price_idr, execution_cost_idr, source, order_status FROM transactions;
    DROP TABLE transactions;
    ALTER TABLE transactions_new RENAME TO transactions;
  `);
}

/**
 * Kolom kunci stop darurat per bot (migrasi idempoten): DB/snapshot
 * lama yang belum punya kolom ini ditambah dengan default 0 (tidak
 * terkunci), data lama tidak diubah/direset.
 */
export function ensureBotEmergencyStopColumn(db: DatabaseSync): void {
  const cols = new Set(
    (db.prepare("PRAGMA table_info(bots)").all() as { name: string }[]).map(
      (c) => c.name,
    ),
  );
  if (cols.size === 0) return;
  if (!cols.has("emergency_stopped")) {
    db.exec("ALTER TABLE bots ADD COLUMN emergency_stopped INTEGER NOT NULL DEFAULT 0");
  }
  // Mode "tutup saat target": bot tidak membuka posisi baru, engine
  // hanya memantau TP/SL yang dibekukan saat mode dipilih.
  if (!cols.has("close_on_target")) {
    db.exec("ALTER TABLE bots ADD COLUMN close_on_target INTEGER NOT NULL DEFAULT 0");
  }
  if (!cols.has("close_target_tp_pct")) {
    db.exec("ALTER TABLE bots ADD COLUMN close_target_tp_pct REAL");
  }
  if (!cols.has("close_target_sl_pct")) {
    db.exec("ALTER TABLE bots ADD COLUMN close_target_sl_pct REAL");
  }
  // Sisa posisi setelah Stop Darurat partial-fill: bot TIDAK terkunci
  // penuh, melainkan exit-only (close_on_target=1) sampai flat, baru
  // emergency_stopped=1. Flag ini membedakannya dari "tutup saat
  // target" pilihan pengguna untuk badge/notifikasi yang jujur.
  if (!cols.has("emergency_exit_only")) {
    db.exec("ALTER TABLE bots ADD COLUMN emergency_exit_only INTEGER NOT NULL DEFAULT 0");
  }
}

/**
 * TP/SL per bot (migrasi idempoten): kolom baru di bots, bot lama
 * di-backfill dari nilai efektif yang sebelumnya dipakai engine
 * (profil strategi + risiko + volatilitas terukur riwayat bot itu).
 * Nilai manual yang sudah tersimpan tidak pernah ditimpa migrasi.
 */
export function ensureBotTpSlColumns(db: DatabaseSync): void {
  const cols = new Set(
    (db.prepare("PRAGMA table_info(bots)").all() as { name: string }[]).map((c) => c.name),
  );
  if (cols.size === 0) return;
  if (!cols.has("take_profit_pct")) db.exec("ALTER TABLE bots ADD COLUMN take_profit_pct REAL");
  if (!cols.has("stop_loss_pct")) db.exec("ALTER TABLE bots ADD COLUMN stop_loss_pct REAL");
  const rows = db.prepare(
    `SELECT id, strategy, risk, take_profit_pct, stop_loss_pct FROM bots
     WHERE take_profit_pct IS NULL OR stop_loss_pct IS NULL
        OR take_profit_pct <= 0 OR stop_loss_pct <= 0`,
  ).all() as { id: number; strategy: string; risk: string; take_profit_pct: number | null; stop_loss_pct: number | null }[];
  for (const row of rows) {
    let volatilityPct: number | null = null;
    try {
      const state = db.prepare("SELECT history_json, updated_at FROM engine_state WHERE bot_id = ?").get(row.id) as { history_json: string; updated_at: string } | undefined;
      const samples = state
        ? parsePriceSamples(JSON.parse(state.history_json) as unknown, Date.parse(state.updated_at))
        : [];
      volatilityPct = computeIndicators(samples.map((x) => x.price))?.volatilityPct ?? null;
    } catch { /* tanpa riwayat: profil dasar strategi+risiko */ }
    const strategy = (["scalping", "dca", "grid"].includes(row.strategy) ? row.strategy : "scalping") as StrategyKind;
    const profile = assetProfile(strategy, row.risk, volatilityPct, EVAL_INTERVAL_MS);
    db.prepare("UPDATE bots SET take_profit_pct = ?, stop_loss_pct = ? WHERE id = ?").run(
      row.take_profit_pct !== null && row.take_profit_pct > 0 ? row.take_profit_pct : profile.takeProfitPct,
      row.stop_loss_pct !== null && row.stop_loss_pct > 0 ? row.stop_loss_pct : profile.stopLossPct,
      row.id,
    );
  }
}

/** TP/SL efektif bot: nilai per bot tersimpan, fallback profil aset. */
export function botTpSl(bot: BotRow, profile: { takeProfitPct: number; stopLossPct: number }): { takeProfitPct: number; stopLossPct: number } {
  return {
    takeProfitPct: bot.take_profit_pct !== null && bot.take_profit_pct !== undefined && bot.take_profit_pct > 0 ? bot.take_profit_pct : profile.takeProfitPct,
    stopLossPct: bot.stop_loss_pct !== null && bot.stop_loss_pct !== undefined && bot.stop_loss_pct > 0 ? bot.stop_loss_pct : profile.stopLossPct,
  };
}

export interface TickSummary {
  ok: true;
  killSwitch: boolean;
  mode: "paper" | "testnet";
  botsChecked: number;
  orders: number;
  holds: number;
  rejected: number;
  /** Sumber tick: dashboard (ter-scope akun), cron, atau worker 24 jam. */
  source: EngineSource;
  /** Intent membuka posisi yang diblokir gate paket/trial/worker. */
  entryBlocked: number;
  /** Bot terpilih yang tick ini exit-only (entry terblokir). */
  exitOnlyBots: number;
  /** Bot ditunda karena anggaran waktu tick habis (tick berikut). */
  deferredBots: number;
  ts: string;
}

interface BotRow {
  id: number;
  user_id: number;
  environment?: string | null;
  status?: string;
  pair: string;
  strategy: string;
  capital_idr: number;
  risk: string;
  pnl_idr: number;
  emergency_stopped?: number;
  emergency_exit_only?: number;
  has_pending_order?: number;
  close_on_target?: number;
  close_target_tp_pct?: number | null;
  close_target_sl_pct?: number | null;
  take_profit_pct?: number | null;
  stop_loss_pct?: number | null;
}

const nowIso = (): string => new Date().toISOString();

function audit(
  db: DatabaseSync,
  action: string,
  detail: string,
  userId: number | null = null,
): void {
  try {
    const cols = new Set(
      (db.prepare("PRAGMA table_info(audit_log)").all() as { name: string }[]).map(
        (c) => c.name,
      ),
    );
    if (cols.has("user_id")) {
      db.prepare(
        "INSERT INTO audit_log (user_id, action, detail, created_at) VALUES (?, ?, ?, ?)",
      ).run(userId, action, detail, nowIso());
    } else {
      db.prepare("INSERT INTO audit_log (action, detail, created_at) VALUES (?, ?, ?)").run(
        action,
        detail,
        nowIso(),
      );
    }
  } catch {
    /* audit tidak boleh menjatuhkan tick */
  }
}

/** Log keputusan/aksi bot terstruktur untuk panel pantau realtime. */
/** Dedupe notifikasi error per bot per jam agar tick 2 detik tidak membanjiri. */
const hourBucket = (): string => new Date().toISOString().slice(0, 13);

function auditDecision(
  db: DatabaseSync,
  bot: BotRow,
  action: string,
  detail: Record<string, unknown>,
): void {
  audit(db, "bot.decision", JSON.stringify({ botId: bot.id, pair: bot.pair, action, ...detail }), bot.user_id);
}

/** Catat kegagalan Binance sebagai kejadian operasional terklasifikasi. */
function recordBinanceEvent(
  db: DatabaseSync,
  userId: number,
  pair: string,
  error: BinanceErrorInfo,
  context: string,
): void {
  const kind =
    error.kind === "rate_limit" ? "binance_rate_limit"
    : error.kind === "geo_block" ? "binance_geo_block"
    : context === "order" ? "binance_order_failed"
    : "binance_unavailable";
  recordOpsEvent(db, {
    kind,
    severity: error.kind === "rate_limit" || error.kind === "geo_block" ? "critical" : "warning",
    source: pair,
    userId,
    message: `${context === "order" ? "Order" : "Harga"} ${pair}: ${error.message}`,
    dedupeKey: `${kind}:${pair}:${userId}`,
  });
}

function killSwitchOn(db: DatabaseSync, userId: number): boolean {
  const cols = new Set(
    (db.prepare("PRAGMA table_info(settings)").all() as { name: string }[]).map(
      (c) => c.name,
    ),
  );
  if (!cols.has("user_id")) return false; // skema lama belum termigrasi
  const row = db
    .prepare("SELECT value FROM settings WHERE user_id = ? AND key = 'killSwitch'")
    .get(userId) as { value: string } | undefined;
  return row?.value === "true";
}

function isLegacyOwner(db: DatabaseSync, userId: number): boolean {
  const cols = new Set(
    (db.prepare("PRAGMA table_info(users)").all() as { name: string }[]).map(
      (c) => c.name,
    ),
  );
  if (!cols.has("username")) return false;
  const row = db
    .prepare("SELECT username FROM users WHERE id = ?")
    .get(userId) as { username: string | null } | undefined;
  return row?.username?.toLowerCase() === "nobi";
}

interface BotState {
  /** Close candle 1m tertutup rentetan berurutan terakhir. */
  history: number[];
  /** Sampel ber-timestamp (closed + bucket parsial berjalan). */
  samples: PriceSample[];
  /** Puncak ekuitas MTM bot (modal + realized + unrealized). */
  equityPeakIdr: number | null;
  drawdownBlockedSinceMs: number | null;
  frozenEntryThresholdPct: number | null;
  frozenGridBandPct: number | null;
  realizedPnlIdr: number;
  qty: number;
  avgPriceIdr: number;
  direction: Direction;
  tickCount: number;
  lastTradeTick: number;
  peakPnlPct: number;
  /** Level grid terisi posisi kini (0 = tanpa posisi) = jumlah tranche. */
  level: number;
  /** Tranche nyata (qty + harga pokok IDR per tranche). */
  tranches: { qty: number; avgPriceIdr: number }[];
  partialTpDone: boolean;
  lastDcaAtMs: number | null;
  /** Cooldown entry/add berbasis waktu sampai epoch ms ini. */
  cooldownUntilMs: number | null;
  /** Versi state perdagangan (naik tiap fill diterapkan). */
  stateVersion: number;
  /** Siklus posisi kini/terakhir untuk identitas keputusan. */
  positionId: number | null;
  positionOpenedAt: string | null;
  /** Versi baris engine_state saat dimuat (saveState bersyarat). */
  rowVersion: number;
}

export function loadState(db: DatabaseSync, bot: BotRow): BotState {
  ensureEngineTable(db);
  const row = db
    .prepare("SELECT history_json, realized_pnl_idr, tick_count, last_trade_tick, peak_pnl_pct, position_level, partial_tp_done, last_dca_at, state_version, tranches_json, cooldown_until_at, updated_at, equity_peak_idr, drawdown_blocked_since, frozen_entry_threshold_pct, frozen_grid_band_pct, COALESCE(row_version, 0) AS row_version FROM engine_state WHERE bot_id = ?")
    .get(bot.id) as { history_json: string; realized_pnl_idr: number; tick_count: number; last_trade_tick: number; peak_pnl_pct: number; position_level: number; partial_tp_done: number; last_dca_at: string | null; state_version: number; tranches_json: string | null; cooldown_until_at: string | null; updated_at: string; equity_peak_idr: number | null; drawdown_blocked_since: string | null; frozen_entry_threshold_pct: number | null; frozen_grid_band_pct: number | null; row_version: number } | undefined;
  let samples: PriceSample[] = [];
  if (row) {
    try {
      samples = parsePriceSamples(
        JSON.parse(row.history_json) as unknown,
        Date.parse(row.updated_at),
      );
    } catch {
      samples = [];
    }
  }
  const history = samples.map((x) => x.price);
  const position = db
    .prepare(
      "SELECT id, quantity, entry_price, side, opened_at FROM positions WHERE bot_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1",
    )
    .get(bot.id) as { id: number; quantity: number; entry_price: number; side: string; opened_at: string } | undefined;
  const cycle = position ?? db
    .prepare(
      "SELECT id, opened_at FROM positions WHERE bot_id = ? ORDER BY id DESC LIMIT 1",
    )
    .get(bot.id) as { id: number; opened_at: string } | undefined;
  // Tranche nyata persisten; posisi lama tanpa tranche disintesis
  // dari qty/harga pokok + level (grid) atau jumlah beli episode
  // (DCA, dari transaksi BUY sejak posisi dibuka) dibagi rata —
  // level/jumlah tranche tetap benar, harga per tranche lama
  // memang tidak tercatat dan memakai harga pokok rata-rata.
  let tranches: { qty: number; avgPriceIdr: number }[] = [];
  if (position && position.quantity > 0) {
    try {
      const parsed = row?.tranches_json ? JSON.parse(row.tranches_json) as unknown : null;
      if (Array.isArray(parsed)) {
        tranches = parsed.filter(
          (t): t is { qty: number; avgPriceIdr: number } =>
            Boolean(t) && typeof t === "object"
            && Number.isFinite((t as { qty: unknown }).qty) && (t as { qty: number }).qty > 0
            && Number.isFinite((t as { avgPriceIdr: unknown }).avgPriceIdr)
            && (t as { avgPriceIdr: number }).avgPriceIdr > 0,
        );
      }
    } catch { tranches = []; }
    const trancheQty = tranches.reduce((a, t) => a + t.qty, 0);
    if (tranches.length === 0 || Math.abs(trancheQty - position.quantity) > position.quantity * 0.01) {
      let count = Math.max(1, Math.floor(row?.position_level ?? 1));
      if (bot.strategy === "dca") {
        try {
          const buys = db.prepare(
            "SELECT COUNT(*) AS n FROM transactions WHERE bot_id = ? AND side = 'BUY' AND created_at >= ?",
          ).get(bot.id, position.opened_at) as { n: number };
          count = Math.max(1, Math.min(5, buys.n || 1));
        } catch { count = 1; }
      }
      tranches = Array.from({ length: count }, () => ({
        qty: position.quantity / count,
        avgPriceIdr: position.entry_price,
      }));
    }
  }
  return {
    history,
    samples,
    equityPeakIdr: row?.equity_peak_idr ?? null,
    drawdownBlockedSinceMs: row?.drawdown_blocked_since
      ? Date.parse(row.drawdown_blocked_since) || null : null,
    frozenEntryThresholdPct: row?.frozen_entry_threshold_pct ?? null,
    frozenGridBandPct: row?.frozen_grid_band_pct ?? null,
    realizedPnlIdr: row?.realized_pnl_idr ?? bot.pnl_idr,
    qty: position?.quantity ?? 0,
    avgPriceIdr: position?.entry_price ?? 0,
    direction: position?.side === "SHORT" ? "short" : "long",
    tickCount: row?.tick_count ?? 0,
    lastTradeTick: row?.last_trade_tick ?? -100,
    peakPnlPct: row?.peak_pnl_pct ?? 0,
    level: position && position.quantity > 0 ? Math.max(1, tranches.length) : 0,
    tranches,
    partialTpDone: Boolean(row?.partial_tp_done),
    lastDcaAtMs: row?.last_dca_at ? Date.parse(row.last_dca_at) || null : null,
    cooldownUntilMs: row?.cooldown_until_at ? Date.parse(row.cooldown_until_at) || null : null,
    stateVersion: row?.state_version ?? 0,
    positionId: cycle?.id ?? null,
    positionOpenedAt: cycle?.opened_at ?? null,
    rowVersion: row?.row_version ?? 0,
  };
}

export function saveState(db: DatabaseSync, botId: number, state: BotState): void {
  ensureEngineTable(db);
  const params = [
    JSON.stringify(state.samples.slice(-100)),
    state.realizedPnlIdr,
    state.tickCount,
    state.lastTradeTick,
    state.peakPnlPct,
    state.tranches.length > 0 ? state.tranches.length : state.level,
    state.partialTpDone ? 1 : 0,
    state.lastDcaAtMs !== null ? new Date(state.lastDcaAtMs).toISOString() : null,
    state.stateVersion,
    JSON.stringify(state.tranches),
    state.cooldownUntilMs !== null ? new Date(state.cooldownUntilMs).toISOString() : null,
    nowIso(),
    state.equityPeakIdr,
    state.drawdownBlockedSinceMs !== null ? new Date(state.drawdownBlockedSinceMs).toISOString() : null,
    state.frozenEntryThresholdPct,
    state.frozenGridBandPct,
  ] as const;
  const existing = db.prepare(
    "SELECT COALESCE(row_version, 0) AS row_version, state_version, realized_pnl_idr, tick_count, peak_pnl_pct, position_level, tranches_json, history_json, updated_at FROM engine_state WHERE bot_id = ?",
  ).get(botId) as {
    row_version: number; state_version: number; realized_pnl_idr: number;
    tick_count: number; peak_pnl_pct: number; position_level: number;
    tranches_json: string | null; history_json: string; updated_at: string;
  } | undefined;
  if (!existing) {
    db.prepare(
      `INSERT INTO engine_state (bot_id, history_json, realized_pnl_idr, tick_count, last_trade_tick, peak_pnl_pct, position_level, partial_tp_done, last_dca_at, state_version, tranches_json, cooldown_until_at, updated_at, equity_peak_idr, drawdown_blocked_since, frozen_entry_threshold_pct, frozen_grid_band_pct, row_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
       ON CONFLICT(bot_id) DO NOTHING`,
    ).run(botId, ...params);
    state.rowVersion = 1;
    return;
  }
  // SaveState parsial/bersyarat versi: hanya field tick yang selalu
  // ditulis; field perdagangan (realized/level/tranche/state_version)
  // hanya bila versi state kita tidak lebih tua dari DB. Proses lain
  // (dashboard/worker SQLite) yang sudah menerapkan fill tidak
  // ter-rollback oleh saveState lama yang baru selesai.
  const tradeFresh = state.stateVersion >= existing.state_version;
  const result = db.prepare(
    `UPDATE engine_state SET
       history_json = CASE WHEN ? THEN ? ELSE history_json END,
       realized_pnl_idr = CASE WHEN ? THEN ? ELSE realized_pnl_idr END,
       tick_count = MAX(tick_count, ?),
       last_trade_tick = MAX(last_trade_tick, ?),
       peak_pnl_pct = CASE WHEN ? THEN ? ELSE MAX(peak_pnl_pct, ?) END,
       position_level = CASE WHEN ? THEN ? ELSE position_level END,
       partial_tp_done = CASE WHEN ? THEN ? ELSE partial_tp_done END,
       last_dca_at = COALESCE(?, last_dca_at),
       state_version = MAX(state_version, ?),
       tranches_json = CASE WHEN ? THEN ? ELSE tranches_json END,
       cooldown_until_at = CASE WHEN ? THEN ? ELSE cooldown_until_at END,
       equity_peak_idr = CASE
         WHEN ? THEN ?
         WHEN equity_peak_idr IS NULL THEN ?
         WHEN ? IS NULL THEN equity_peak_idr
         ELSE MAX(equity_peak_idr, ?) END,
       drawdown_blocked_since = CASE WHEN ? THEN ? ELSE drawdown_blocked_since END,
       frozen_entry_threshold_pct = CASE WHEN ? THEN ? ELSE frozen_entry_threshold_pct END,
       frozen_grid_band_pct = CASE WHEN ? THEN ? ELSE frozen_grid_band_pct END,
       updated_at = ?,
       row_version = row_version + 1
     WHERE bot_id = ? AND COALESCE(row_version, 0) = ?`,
  ).run(
    // history: hanya bila sampel kita tidak lebih tua dari DB
    (state.samples.length === 0
      || state.samples[state.samples.length - 1].tsMs >= Date.parse(existing.updated_at) - 120_000) ? 1 : 0,
    params[0],
    tradeFresh ? 1 : 0, params[1],
    params[2], params[3],
    tradeFresh ? 1 : 0, params[4], params[4],
    tradeFresh ? 1 : 0, params[5],
    tradeFresh ? 1 : 0, params[6],
    params[7],
    params[8],
    tradeFresh ? 1 : 0, params[9],
    tradeFresh ? 1 : 0, params[10],
    tradeFresh ? 1 : 0, params[12], params[12], params[12], params[12],
    tradeFresh ? 1 : 0, params[13],
    tradeFresh ? 1 : 0, params[14],
    tradeFresh ? 1 : 0, params[15],
    params[11],
    botId, existing.row_version,
  );
  if (Number(result.changes) === 0) {
    // Versi baris bergerak di antara baca dan tulis (proses lain):
    // jangan timpa; segarkan penanda versi lokal dari DB.
    const fresh = db.prepare(
      "SELECT COALESCE(row_version, 0) AS row_version, state_version FROM engine_state WHERE bot_id = ?",
    ).get(botId) as { row_version: number; state_version: number } | undefined;
    if (fresh) {
      state.rowVersion = fresh.row_version;
      state.stateVersion = Math.max(state.stateVersion, fresh.state_version);
    }
    return;
  }
  state.rowVersion = existing.row_version + 1;
}

function persistPosition(db: DatabaseSync, bot: BotRow, state: BotState): void {
  // Baris BARU tiap siklus posisi: baris closed siklus sebelumnya
  // tidak pernah dipakai ulang. Memakai ulang baris closed tanpa
  // opened_at baru membuat closeKey manual/emergency
  // (position.id:opened_at) sama dengan siklus lalu, sehingga order
  // penutupan terkirim lalu insert-nya duplikat 409 dan posisi lokal
  // tetap terbuka. Identitas siklus = id baris baru + opened_at baru.
  const open = db
    .prepare(
      "SELECT id FROM positions WHERE bot_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1",
    )
    .get(bot.id) as { id: number } | undefined;
  if (state.qty > 0) {
    if (open) {
      db.prepare(
        `UPDATE positions SET pair = ?, side = ?, quantity = ?, entry_price = ?,
           status = 'open', closed_at = NULL WHERE id = ?`,
      ).run(bot.pair, state.direction.toUpperCase(), state.qty, state.avgPriceIdr, open.id);
    } else {
      db.prepare(
        `INSERT INTO positions (bot_id, pair, side, quantity, entry_price, status, opened_at)
         VALUES (?, ?, ?, ?, ?, 'open', ?)`,
      ).run(bot.id, bot.pair, state.direction.toUpperCase(), state.qty, state.avgPriceIdr, nowIso());
    }
  } else if (open) {
    db.prepare(
      `UPDATE positions SET pair = ?, side = ?, quantity = 0, entry_price = ?,
         status = 'closed', closed_at = ? WHERE id = ?`,
    ).run(bot.pair, state.direction.toUpperCase(), state.avgPriceIdr, nowIso(), open.id);
  }
  // Flat tanpa baris open: tidak menyentuh baris closed lama.
}

function persistBotPnl(
  db: DatabaseSync,
  bot: BotRow,
  state: BotState,
  priceIdr: number,
): void {
  const unrealized =
    state.qty > 0
      ? (state.direction === "long" ? priceIdr - state.avgPriceIdr : state.avgPriceIdr - priceIdr) * state.qty
      : 0;
  const pnlIdr = state.realizedPnlIdr + unrealized;
  const pnlPct = bot.capital_idr > 0 ? (pnlIdr / bot.capital_idr) * 100 : 0;
  db.prepare("UPDATE bots SET pnl_idr = ?, pnl_pct = ?, updated_at = ? WHERE id = ?").run(
    Math.round(pnlIdr),
    roundToDecimals(pnlPct, 4),
    nowIso(),
    bot.id,
  );
}

export type CredentialProblem = "missing" | "decrypt_failed" | null;
interface ResolvedCredentials {
  testnet: { credentials: TestnetCredentials; source: "settings" | "env" } | null;
  problem: CredentialProblem;
}
function resolveCredentialsDetailed(db: DatabaseSync, userId: number): ResolvedCredentials {
  try {
    const testnet = resolveTestnetCredentials(db, userId, isLegacyOwner(db, userId));
    return { testnet, problem: testnet ? null : "missing" };
  } catch {
    // Kredensial tersimpan tidak bisa didekripsi (master key berubah/
    // hilang). Beda dari "belum ada key": bot TIDAK diam-diam paper,
    // order pending mengunci bot + alert + jalur resolusi manual.
    return { testnet: null, problem: "decrypt_failed" };
  }
}
function resolveCredentials(
  db: DatabaseSync,
  userId: number,
): { credentials: TestnetCredentials; source: "settings" | "env" } | null {
  return resolveCredentialsDetailed(db, userId).testnet;
}


// --- Risiko portofolio akun -------------------------------------------------
// Ekuitas & eksposur MARK-TO-MARKET semua posisi terbuka akun;
// hari = Asia/Jakarta. Skema lama tanpa
// kolom balance_idr (tes) -> null, pemeriksaan portofolio dilewati.
interface PortfolioSnapshot {
  /** Ekuitas mark-to-market: disetor + realized + unrealized harga kini. */
  equityIdr: number;
  unrealizedIdr: number;
  /** Eksposur MTM: long nilai kini, short biaya buyback kini. */
  exposureIdr: number;
  exposureByPairDirection: Map<string, number>;
  exposureByDirection: Map<string, number>;
  dailyRealizedPnlIdr: number;
  /** Terealisasi hari ini + unrealized loss kini (profit tak mengoffset). */
  dailyPnlIdr: number;
  tradesToday: number;
  consecutiveLosses: number;
  circuitBreakerUntilMs: number | null;
  /** Ada posisi terbuka yang harga MTM-nya tidak tersedia/basi. */
  markPriceUnavailable: boolean;
}

const JAKARTA_OFFSET_MS = 7 * 3_600_000;
function jakartaMidnightUtcMs(nowMs: number): number {
  const shifted = new Date(nowMs + JAKARTA_OFFSET_MS);
  return Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) - JAKARTA_OFFSET_MS;
}

/**
 * Snapshot risiko portofolio MARK-TO-MARKET. Unrealized loss
 * mengurangi ekuitas untuk cap eksposur & batas rugi harian;
 * eksposur short adalah biaya buyback pada harga kini, bukan
 * harga pokok. Harga pair posisi lain diambil realtime; bila ada
 * yang tidak tersedia, markPriceUnavailable=true dan entry
 * diblokir (exit tetap boleh) — angka basi tidak dipakai diam-diam.
 */
async function portfolioSnapshot(
  db: DatabaseSync,
  userId: number,
  nowMs: number,
  known: { pair: string; priceIdr: number; rate: number },
): Promise<PortfolioSnapshot | null> {
  if (!tableCols(db, "users").has("balance_idr")) return null;
  const user = db.prepare("SELECT balance_idr FROM users WHERE id = ?").get(userId) as
    { balance_idr: number } | undefined;
  if (!user) return null;
  const closedSides = "'SELL','STOP_LOSS','COVER','COVER_STOP_LOSS'";
  const realized = (db.prepare(
    `SELECT COALESCE(SUM(amount_idr), 0) AS total FROM transactions WHERE user_id = ? AND side IN (${closedSides})`,
  ).get(userId) as { total: number }).total;
  const dayStartIso = new Date(jakartaMidnightUtcMs(nowMs)).toISOString();
  const today = db.prepare(
    `SELECT COUNT(*) AS trades,
       COALESCE(SUM(CASE WHEN side IN (${closedSides}) THEN amount_idr ELSE 0 END), 0) AS pnl
     FROM transactions WHERE user_id = ? AND created_at >= ?`,
  ).get(userId, dayStartIso) as { trades: number; pnl: number };
  const positionRows = db.prepare(
    `SELECT b.pair AS pair, p.side AS side, p.quantity AS quantity,
            p.entry_price AS entry_price
     FROM positions p JOIN bots b ON b.id = p.bot_id
     WHERE b.user_id = ? AND p.status = 'open' AND p.quantity > 0`,
  ).all(userId) as { pair: string; side: string; quantity: number; entry_price: number }[];
  const pairs = [...new Set(positionRows.map((r) => r.pair))];
  const priceIdrByPair = new Map<string, number | null>([[known.pair, known.priceIdr]]);
  await Promise.all(pairs.filter((pair) => pair !== known.pair).map(async (pair) => {
    const result = await getMarketPrice(pair, {});
    priceIdrByPair.set(
      pair,
      result.price !== null && result.price > 0 ? result.price * known.rate : null,
    );
  }));
  const exposureByPairDirection = new Map<string, number>();
  const exposureByDirection = new Map<string, number>();
  let exposure = 0;
  let unrealized = 0;
  let markPriceUnavailable = false;
  for (const r of positionRows) {
    const side = r.side === "SHORT" ? "SHORT" : "LONG";
    const markIdr = priceIdrByPair.get(r.pair) ?? null;
    if (markIdr === null) {
      markPriceUnavailable = true;
      // Untuk pelaporan saja dipakai harga pokok; entry tetap
      // diblokir oleh markPriceUnavailable di validatePortfolioRisk.
      const cost = r.quantity * r.entry_price;
      exposure += cost;
      exposureByPairDirection.set(`${r.pair}|${side}`, (exposureByPairDirection.get(`${r.pair}|${side}`) ?? 0) + cost);
      exposureByDirection.set(side, (exposureByDirection.get(side) ?? 0) + cost);
      continue;
    }
    const mtmExposure = r.quantity * markIdr;
    exposure += mtmExposure;
    exposureByPairDirection.set(`${r.pair}|${side}`, (exposureByPairDirection.get(`${r.pair}|${side}`) ?? 0) + mtmExposure);
    exposureByDirection.set(side, (exposureByDirection.get(side) ?? 0) + mtmExposure);
    unrealized += (side === "LONG" ? markIdr - r.entry_price : r.entry_price - markIdr) * r.quantity;
  }
  const recentClosed = db.prepare(
    `SELECT amount_idr, created_at FROM transactions
     WHERE user_id = ? AND side IN (${closedSides}) ORDER BY created_at DESC, id DESC LIMIT 20`,
  ).all(userId) as { amount_idr: number; created_at: string }[];
  let consecutiveLosses = 0;
  for (const tx of recentClosed) {
    if (tx.amount_idr < 0) consecutiveLosses += 1;
    else break;
  }
  const lastLossMs = consecutiveLosses > 0 ? Date.parse(recentClosed[0].created_at) : NaN;
  return {
    equityIdr: user.balance_idr + realized + unrealized,
    unrealizedIdr: unrealized,
    exposureIdr: exposure,
    exposureByPairDirection,
    exposureByDirection,
    dailyRealizedPnlIdr: today.pnl,
    dailyPnlIdr: today.pnl + Math.min(0, unrealized),
    tradesToday: today.trades,
    consecutiveLosses,
    circuitBreakerUntilMs: Number.isFinite(lastLossMs) ? lastLossMs + 60 * 60_000 : null,
    markPriceUnavailable,
  };
}

// --- Eksekusi order terpadu (paper realistis / testnet terekonsiliasi) -----
interface Fill {
  qty: number;
  execPriceIdr: number;
  /** Fee IDR; null bila fee Binance dalam aset lain (mis. BNB) tanpa kurs. */
  feeIdr: number | null;
  feeAmount: number | null;
  feeAsset: string | null;
  executionCostIdr: number;
  notionalIdr: number;
  /** Dasar biaya posisi baru (long: total dibayar; short: kredit bersih). */
  openCostBasisIdr: number;
  /** Hasil bersih penutupan bertanda (long +, short -). */
  closeNetProceedsIdr: number;
  source: "paper" | "paper-short" | "testnet" | "paper-testnet-failed";
  orderStatus: "filled" | "partially_filled" | "testnet_failed";
  exchangeOrderId: string | null;
  exchangeStatus: string | null;
  quoteAmount: number | null;
  failureReason: string | null;
  /** Kumulatif Binance untuk rekonsiliasi delta (testnet saja). */
  exchangeExecutedQty?: number;
  exchangeQuoteQty?: number;
  feeByAsset?: Record<string, number>;
  /** Order masih bisa bertambah fill: sisa wajib direkonsiliasi. */
  reconcileOpen?: boolean;
}

interface ExecuteInput {
  bot: BotRow;
  side: "BUY" | "SELL";
  direction: Direction;
  isOpen: boolean;
  requestedQty: number;
  /** Alokasi kasar IDR untuk membuka posisi. */
  orderAmountIdr: number;
  referencePriceIdr: number;
  rate: number;
  volatilityPct: number | null;
  testnet: { credentials: TestnetCredentials; source: "settings" | "env" } | null;
  /** Hanya stop darurat: tutup paper berlabel jelas bila testnet gagal. */
  allowPaperFallbackOnTestnetFailure?: boolean;
  clientOrderId?: string;
}

function paperExecution(input: ExecuteInput, failureReason: string | null): Fill {
  const notional = input.isOpen
    ? input.orderAmountIdr
    : input.requestedQty * input.referencePriceIdr;
  const fill = paperFill({
    side: input.side,
    referencePriceIdr: input.referencePriceIdr,
    notionalIdr: notional,
    volatilityPct: input.volatilityPct,
    capitalIdr: input.bot.capital_idr,
  });
  // Buka: fee dipotong dari alokasi kasar sebelum qty dihitung, jadi
  // qty yang diterima lebih kecil (seperti fee spot sungguhan).
  const qty = input.isOpen
    ? Math.max(0, (input.orderAmountIdr - fill.feeIdr) / fill.executionPriceIdr)
    : input.requestedQty;
  const gross = qty * fill.executionPriceIdr;
  return {
    qty,
    execPriceIdr: fill.executionPriceIdr,
    feeIdr: fill.feeIdr,
    feeAmount: null,
    feeAsset: null,
    executionCostIdr: fill.executionCostIdr,
    notionalIdr: input.isOpen ? input.orderAmountIdr : gross,
    openCostBasisIdr: input.direction === "long" ? input.orderAmountIdr : gross - fill.feeIdr,
    closeNetProceedsIdr: input.direction === "long" ? gross - fill.feeIdr : -(gross + fill.feeIdr),
    source: failureReason
      ? "paper-testnet-failed"
      : input.direction === "short" ? "paper-short" : "paper",
    orderStatus: failureReason ? "testnet_failed" : "filled",
    exchangeOrderId: null,
    exchangeStatus: null,
    quoteAmount: null,
    failureReason,
  };
}

/**
 * Jalankan order. Long + key testnet = order Binance testnet dan fill
 * direkonsiliasi dari responsnya (partial hanya qty tereksekusi).
 * Gagal/tidak tereksekusi = {failure} dan pemanggil TIDAK mengubah
 * posisi (kecuali fallback stop darurat berlabel jelas). Short dan
 * tanpa key = paper realistis.
 */
type ExecuteResult =
  | { fill: Fill }
  | { failure: string; exchangeStatus: string | null }
  | { unknown: string; exchangeStatus: string | null };

function fillFromReconciled(input: ExecuteInput, rec: ReconciledOrder): ExecuteResult {
    if (!rec.filled) {
      if (rec.open) {
        // NEW/PENDING_NEW tanpa fill: BUKAN failed. Order masih hidup
        // di Binance; rekonsiliasi tick berikut yang menyelesaikan.
        return {
          unknown: `Order testnet ${input.side} ${input.bot.pair} berstatus ${rec.exchangeStatus} di Binance, belum tereksekusi; menunggu rekonsiliasi.`,
          exchangeStatus: rec.exchangeStatus,
        };
      }
      const failure = `Order testnet ${input.side} ${input.bot.pair} tidak tereksekusi (status Binance ${rec.exchangeStatus}, executedQty ${rec.executedQty})`;
      if (input.allowPaperFallbackOnTestnetFailure) return { fill: paperExecution(input, failure) };
      return { failure, exchangeStatus: rec.exchangeStatus };
    }
    const baseAsset = input.bot.pair.split("/")[0]?.toUpperCase() ?? "";
    const execPriceIdr = (rec.avgFillPrice ?? input.referencePriceIdr / input.rate) * input.rate;
    const quoteIdr = rec.quoteQty * input.rate;
    const feeUsdt = rec.feeByAsset["USDT"] ?? 0;
    const feeBase = rec.feeByAsset[baseAsset] ?? 0;
    const otherFees = Object.entries(rec.feeByAsset)
      .filter(([asset]) => asset !== "USDT" && asset !== baseAsset);
    const knownFeeIdr = feeUsdt * input.rate + feeBase * execPriceIdr;
    const feeEntries = Object.entries(rec.feeByAsset);
    // BUY: fee dalam base asset mengurangi qty yang diterima.
    const qty = input.side === "BUY" ? Math.max(0, rec.executedQty - feeBase) : rec.executedQty;
    if (!(qty > 0)) {
      const failure = `Order testnet ${input.side} ${input.bot.pair} tereksekusi tetapi qty bersih nol setelah fee`;
      if (input.allowPaperFallbackOnTestnetFailure) return { fill: paperExecution(input, failure) };
      return { failure, exchangeStatus: rec.exchangeStatus };
    }
    const adversePerUnit = input.side === "BUY"
      ? execPriceIdr - input.referencePriceIdr
      : input.referencePriceIdr - execPriceIdr;
    return {
      fill: {
        qty,
        execPriceIdr,
        feeIdr: feeEntries.length === 0 ? 0 : otherFees.length > 0 && knownFeeIdr === 0 ? null : knownFeeIdr,
        feeAmount: feeEntries.length ? feeEntries.reduce((a, [, v]) => a + v, 0) : null,
        feeAsset: feeEntries.length ? feeEntries.map(([asset]) => asset).join("+") : null,
        executionCostIdr: Math.max(0, adversePerUnit * rec.executedQty),
        notionalIdr: quoteIdr,
        // Fee USDT dibayar di atas quote; fee base sudah mengurangi qty.
        openCostBasisIdr: quoteIdr + feeUsdt * input.rate,
        closeNetProceedsIdr: quoteIdr - knownFeeIdr,
        source: "testnet",
        orderStatus: rec.partial ? "partially_filled" : "filled",
        exchangeOrderId: rec.orderId,
        exchangeStatus: rec.exchangeStatus,
        quoteAmount: rec.quoteQty,
        failureReason: null,
        exchangeExecutedQty: rec.executedQty,
        exchangeQuoteQty: rec.quoteQty,
        feeByAsset: rec.feeByAsset,
        reconcileOpen: rec.open,
      },
    };
}

function fillFromTestnetResult(
  input: ExecuteInput,
  result: Awaited<ReturnType<typeof placeTestnetOrder>>,
): ExecuteResult {
  return fillFromReconciled(input, reconcileTestnetOrder(result, input.requestedQty));
}

async function executeOrder(input: ExecuteInput): Promise<ExecuteResult> {
  if (!input.testnet || input.direction === "short") {
    return { fill: paperExecution(input, null) };
  }
  try {
    const result = await placeTestnetOrder(
      {
        symbol: input.bot.pair, side: input.side, quantity: input.requestedQty,
        clientOrderId: input.clientOrderId,
      },
      input.testnet.credentials,
    );
    return fillFromTestnetResult(input, result);
  } catch (err) {
    const failure = err instanceof Error ? err.message : "order testnet gagal";
    if (err instanceof TestnetOrderUnknownError) {
      // Timeout/network/5xx: order mungkin sudah masuk Binance.
      // JANGAN paper, JANGAN anggap gagal — rekonsiliasi tick berikut.
      return { unknown: failure, exchangeStatus: null };
    }
    if (input.allowPaperFallbackOnTestnetFailure) return { fill: paperExecution(input, failure) };
    return { failure, exchangeStatus: null };
  }
}

function insertOrderRow(
  db: DatabaseSync,
  bot: BotRow,
  side: "BUY" | "SELL",
  requestedQty: number,
  referencePriceUsdt: number,
  status: string,
  source: string,
  idempotencyKey: string,
  fill: Fill | null,
  failureReason: string | null,
  exchangeStatus: string | null,
): number {
  ensureExecutionColumns(db);
  const inserted = db.prepare(
    `INSERT OR IGNORE INTO orders
       (bot_id, pair, side, quantity, price, status, source, idempotency_key, created_at,
        requested_quantity, executed_quantity, quote_amount, fee_amount, fee_asset, fee_idr,
        exchange_order_id, exchange_status, failure_reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    bot.id, bot.pair, side, fill?.qty ?? 0, referencePriceUsdt, status, source,
    idempotencyKey, nowIso(), requestedQty, fill?.qty ?? 0, fill?.quoteAmount ?? null,
    fill?.feeAmount ?? null, fill?.feeAsset ?? null,
    fill?.feeIdr === null || fill?.feeIdr === undefined ? null : Math.round(fill.feeIdr),
    fill?.exchangeOrderId ?? null, fill?.exchangeStatus ?? exchangeStatus,
    failureReason ?? fill?.failureReason ?? null,
  );
  return Number(inserted.changes);
}

function insertTransactionRow(
  db: DatabaseSync,
  bot: BotRow,
  txSide: string,
  amountIdr: number,
  fill: Fill,
  referencePriceIdr: number,
): void {
  ensureExecutionColumns(db);
  db.prepare(
    `INSERT INTO transactions (user_id, bot_id, pair, side, amount_idr, price_idr, created_at,
       quantity, fee_idr, notional_idr, reference_price_idr, execution_cost_idr, source, order_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    bot.user_id, bot.id, bot.pair, txSide, Math.round(amountIdr),
    Math.round(fill.execPriceIdr), nowIso(), fill.qty,
    fill.feeIdr === null ? null : Math.round(fill.feeIdr),
    Math.round(fill.notionalIdr), Math.round(referencePriceIdr),
    Math.round(fill.executionCostIdr), fill.source, fill.orderStatus,
  );
}


// ------------------------------------------------- niat order & rekonsiliasi

interface OrderIntent {
  side: "BUY" | "SELL";
  direction: Direction;
  isOpen: boolean;
  requestedQty: number;
  orderAmountIdr: number;
  referencePriceIdr: number;
  referencePriceUsdt: number;
  rate: number;
  txSide: string;
  strategy: string;
  closeOnTarget: boolean;
  stopLossTriggered: boolean;
  partial?: boolean;
  /** Asal intent: tick engine, tutup manual, atau Stop Darurat. */
  origin?: "engine" | "manual" | "emergency";
  /** Siklus posisi yang ditutup (id baris + opened_at) untuk audit. */
  positionId?: number;
  positionOpenedAt?: string;
  /** Stop Darurat: partial -> exit-only, flat -> terkunci. */
  emergency?: boolean;
  /** Bot sedang exit-only sisa Stop Darurat saat intent dibuat. */
  emergencyExitOnly?: boolean;
  /** TP/SL dibekukan untuk exit-only sisa Stop Darurat. */
  exitTpPct?: number;
  exitSlPct?: number;
  manualPct?: number;
  /** Tranche grid yang ditutup intent ini (indeks saat keputusan). */
  trancheIndex?: number;
  /** Jenis exit untuk durasi cooldown berbasis waktu. */
  exitKind?: "stop-loss" | "take-profit" | "other";
  /** Waktu intent dibuat (epoch ms) untuk cooldown/jadwal DCA. */
  createdAtMs?: number;
  /** Profil entry/grid beku episode (diisi saat membuka posisi). */
  frozenEntryThresholdPct?: number;
  frozenGridBandPct?: number;
}

function insertPendingOrder(
  db: DatabaseSync, bot: BotRow, idempotencyKey: string,
  clientOrderId: string, intent: OrderIntent,
  source: "testnet" | "paper" = "testnet",
): boolean {
  ensureExecutionColumns(db);
  const inserted = db.prepare(
    `INSERT OR IGNORE INTO orders
       (bot_id, pair, side, quantity, price, status, source, idempotency_key, created_at,
        requested_quantity, executed_quantity, client_order_id, intent_json)
     VALUES (?, ?, ?, 0, ?, 'pending', ?, ?, ?, ?, 0, ?, ?)`,
  ).run(bot.id, bot.pair, intent.side, intent.referencePriceUsdt, source, idempotencyKey,
    nowIso(), intent.requestedQty, clientOrderId, JSON.stringify(intent));
  return Number(inserted.changes) > 0;
}

function updateOrderOutcome(
  db: DatabaseSync, idempotencyKey: string, status: string,
  fill: Fill | null, failureReason: string | null, exchangeStatus: string | null,
  applied: boolean,
): void {
  ensureExecutionColumns(db);
  db.prepare(
    `UPDATE orders SET status = ?, quantity = ?, executed_quantity = ?,
       quote_amount = ?, fee_amount = ?, fee_asset = ?, fee_idr = ?,
       exchange_order_id = ?, exchange_status = ?, failure_reason = ?,
       source = CASE WHEN ? IS NOT NULL THEN ? ELSE source END,
       applied_at = CASE WHEN ? THEN COALESCE(applied_at, ?) ELSE applied_at END,
       applied_executed_quantity = CASE WHEN ? THEN ? ELSE applied_executed_quantity END,
       applied_quote_amount = CASE WHEN ? THEN ? ELSE applied_quote_amount END,
       applied_fee_json = CASE WHEN ? THEN ? ELSE applied_fee_json END,
       applied_quantity = CASE WHEN ? THEN ? ELSE applied_quantity END,
       reconcile_open = ?
     WHERE idempotency_key = ?`,
  ).run(status, fill?.qty ?? 0, fill?.exchangeExecutedQty ?? fill?.qty ?? 0,
    fill?.quoteAmount ?? null,
    fill?.feeAmount ?? null, fill?.feeAsset ?? null,
    fill?.feeIdr === null || fill?.feeIdr === undefined ? null : Math.round(fill.feeIdr),
    fill?.exchangeOrderId ?? null, fill?.exchangeStatus ?? exchangeStatus,
    failureReason ?? fill?.failureReason ?? null,
    fill?.source ?? null, fill?.source ?? null,
    applied ? 1 : 0, nowIso(),
    applied && fill?.exchangeExecutedQty !== undefined ? 1 : 0,
    fill?.exchangeExecutedQty ?? null,
    applied && fill?.exchangeQuoteQty !== undefined ? 1 : 0,
    fill?.exchangeQuoteQty ?? null,
    applied && fill?.feeByAsset !== undefined ? 1 : 0,
    fill?.feeByAsset ? JSON.stringify(fill.feeByAsset) : null,
    applied ? 1 : 0, fill?.qty ?? null,
    fill?.reconcileOpen ? 1 : 0,
    idempotencyKey);
}

/** Transaksi DB sinkron: order applied, baris riwayat, posisi, dan
 *  state harus tersimpan bersama atau tidak sama sekali. Tanpa ini
 *  error di tengah bisa meninggalkan order applied tanpa transaksi. */
function inDbTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** Terapkan fill ke state/posisi/transaksi tepat sekali (pemanggil
 *  memastikan order belum applied). Mengembalikan realizedDelta. */
function applyFillToState(
  db: DatabaseSync, bot: BotRow, state: BotState, fill: Fill, intent: OrderIntent,
): number {
  let realizedDelta = 0;
  const fillAtMs = intent.createdAtMs ?? Date.now();
  // Profit/Loss kotor kini vs harga pokok (untuk rebase puncak trailing).
  const grossNowPct = (): number => {
    if (!(state.qty > 0) || !(state.avgPriceIdr > 0)) return 0;
    const raw = ((intent.referencePriceIdr - state.avgPriceIdr) / state.avgPriceIdr) * 100;
    return state.direction === "long" ? raw : -raw;
  };
  if (intent.isOpen) {
    const wasFlat = state.qty <= 0;
    const newQty = state.qty + fill.qty;
    state.avgPriceIdr = newQty > 0
      ? (state.avgPriceIdr * state.qty + fill.openCostBasisIdr) / newQty
      : fill.execPriceIdr;
    state.qty = newQty;
    state.direction = intent.direction;
    // Tranche nyata fill ini (qty tereksekusi + harga pokoknya).
    const tranche = {
      qty: fill.qty,
      avgPriceIdr: fill.qty > 0 ? fill.openCostBasisIdr / fill.qty : fill.execPriceIdr,
    };
    state.tranches = wasFlat ? [tranche] : [...state.tranches, tranche];
    state.level = state.tranches.length;
    if (wasFlat) {
      state.partialTpDone = false;
      // Bekukan profil entry/grid episode ini: vol candle berikutnya
      // tidak menggeser band/threshold posisi yang sudah terbuka.
      if (intent.frozenEntryThresholdPct !== undefined) {
        state.frozenEntryThresholdPct = intent.frozenEntryThresholdPct;
      }
      if (intent.frozenGridBandPct !== undefined) {
        state.frozenGridBandPct = intent.frozenGridBandPct;
      }
    }
    // Averaging mengubah harga pokok: puncak lama tidak sebanding,
    // rebase ke Profit/Loss kini episode baru ini.
    state.peakPnlPct = grossNowPct();
    if (intent.strategy === "dca") state.lastDcaAtMs = fillAtMs;
    state.cooldownUntilMs = fillAtMs + COOLDOWN_AFTER_TRADE_MS;
  } else {
    realizedDelta = intent.direction === "long"
      ? fill.closeNetProceedsIdr - state.avgPriceIdr * fill.qty
      : state.avgPriceIdr * fill.qty + fill.closeNetProceedsIdr;
    state.realizedPnlIdr += realizedDelta;
    const qtyBefore = state.qty;
    const remaining = state.qty - fill.qty;
    state.qty = remaining > 1e-12 ? remaining : 0;
    if (state.qty === 0) {
      state.avgPriceIdr = 0; state.peakPnlPct = 0; state.level = 0;
      state.tranches = []; state.partialTpDone = false;
      state.frozenEntryThresholdPct = null;
      state.frozenGridBandPct = null;
    } else {
      if (intent.partial && intent.strategy === "dca") state.partialTpDone = true;
      // Exit grid per tranche: kurangi tranche itu saja (partial
      // fill menyisakan sisanya). Tutup lain (manual/partial TP/
      // emergency): kurangi semua tranche proporsional agar jumlah
      // level tidak desync dari qty nyata.
      if (
        intent.trancheIndex !== undefined
        && state.tranches[intent.trancheIndex]
      ) {
        const idx = intent.trancheIndex;
        state.tranches = state.tranches
          .map((t, i) => (i === idx ? { ...t, qty: t.qty - fill.qty } : t))
          .filter((t) => t.qty > 1e-12);
      } else if (qtyBefore > 0 && state.tranches.length > 0) {
        const keepRatio = state.qty / qtyBefore;
        state.tranches = state.tranches
          .map((t) => ({ ...t, qty: t.qty * keepRatio }))
          .filter((t) => t.qty > 1e-12);
      }
      state.level = Math.max(1, state.tranches.length);
      // Partial: sisa posisi episode baru untuk trailing.
      state.peakPnlPct = grossNowPct();
    }
    const isStopLoss = intent.exitKind === "stop-loss" || intent.stopLossTriggered;
    state.cooldownUntilMs = fillAtMs + (isStopLoss
      ? COOLDOWN_AFTER_STOP_LOSS_MS
      : COOLDOWN_AFTER_TAKE_PROFIT_MS);
  }
  state.lastTradeTick = state.tickCount;
  // Fill mengubah state perdagangan: versi naik, keputusan sah
  // berikutnya mendapat identitas baru (tidak tertekan idempotency).
  state.stateVersion += 1;
  ensureTransactionSides(db);
  insertTransactionRow(
    db, bot, intent.txSide,
    intent.isOpen
      ? -(intent.direction === "long" ? fill.openCostBasisIdr : intent.orderAmountIdr)
      : realizedDelta,
    fill, intent.referencePriceIdr,
  );
  persistPosition(db, bot, state);
  saveState(db, bot.id, state);
  if (!intent.isOpen && (intent.emergency || intent.emergencyExitOnly)) {
    ensureBotEmergencyStopColumn(db);
    if (state.qty === 0) {
      // Flat: baru sekarang bot terkunci penuh Stop Darurat.
      db.prepare(
        "UPDATE bots SET emergency_stopped = 1, emergency_exit_only = 0, close_on_target = 0, status = 'jeda', updated_at = ? WHERE id = ? AND user_id = ?",
      ).run(nowIso(), bot.id, bot.user_id);
    } else if (intent.emergency) {
      // Partial-fill Stop Darurat: sisa posisi exit-only sampai flat
      // (TP/SL dibekukan + trailing/sinyal tutup engine), TIDAK
      // dikunci penuh seolah sudah tertutup.
      db.prepare(
        `UPDATE bots SET emergency_stopped = 0, emergency_exit_only = 1,
           close_on_target = 1, close_target_tp_pct = ?, close_target_sl_pct = ?,
           status = 'jeda', updated_at = ? WHERE id = ? AND user_id = ?`,
      ).run(intent.exitTpPct ?? null, intent.exitSlPct ?? null, nowIso(), bot.id, bot.user_id);
    }
  } else if (intent.closeOnTarget && !intent.isOpen && state.qty === 0) {
    ensureBotEmergencyStopColumn(db);
    db.prepare(
      "UPDATE bots SET emergency_stopped = 1, emergency_exit_only = 0, close_on_target = 0, status = 'jeda', updated_at = ? WHERE id = ? AND user_id = ?",
    ).run(nowIso(), bot.id, bot.user_id);
  }
  return realizedDelta;
}

export interface PendingOrderInfo {
  id: number;
  botId: number;
  pair: string;
  side: string;
  status: string;
  clientOrderId: string | null;
  requestedQuantity: number | null;
  appliedExecutedQuantity: number;
  createdAt: string;
  ageMs: number;
  failureReason: string | null;
}

/** Order testnet bot yang belum tuntas (pending/unknown/partial terbuka). */
export function pendingOrdersForBot(db: DatabaseSync, botId: number): PendingOrderInfo[] {
  ensureExecutionColumns(db);
  const rows = db.prepare(
    `SELECT id, bot_id, pair, side, status, client_order_id, requested_quantity,
            COALESCE(applied_executed_quantity, 0) AS applied_executed_quantity,
            created_at, failure_reason
     FROM orders
     WHERE bot_id = ? AND source = 'testnet'
       AND (status IN ('pending','unknown') OR COALESCE(reconcile_open, 0) = 1)
       AND client_order_id IS NOT NULL AND intent_json IS NOT NULL
     ORDER BY id`,
  ).all(botId) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: Number(r.id), botId: Number(r.bot_id), pair: String(r.pair),
    side: String(r.side), status: String(r.status),
    clientOrderId: (r.client_order_id as string | null) ?? null,
    requestedQuantity: r.requested_quantity === null ? null : Number(r.requested_quantity),
    appliedExecutedQuantity: Number(r.applied_executed_quantity ?? 0),
    createdAt: String(r.created_at),
    ageMs: Math.max(0, Date.now() - Date.parse(String(r.created_at))),
    failureReason: (r.failure_reason as string | null) ?? null,
  }));
}

export function hasPendingOrder(db: DatabaseSync, botId: number): boolean {
  return pendingOrdersForBot(db, botId).length > 0;
}

/** Alert pending tanpa kredensial (dedupe per bot per hari). */
function alertPendingWithoutCredentials(
  db: DatabaseSync, bot: BotRow, problem: CredentialProblem, count: number,
): void {
  const day = new Date().toISOString().slice(0, 10);
  const reason = problem === "decrypt_failed"
    ? "kredensial testnet tersimpan tidak bisa didekripsi (master key berubah/hilang)"
    : "kredensial testnet tidak tersedia (key dihapus/belum disimpan)";
  audit(db, "pending_order_alert", JSON.stringify({
    botId: bot.id, pair: bot.pair, pendingCount: count, problem,
    reason: `Order pending tidak bisa direkonsiliasi: ${reason}. Bot dikunci dari order baru sampai kredensial dipulihkan atau order diselesaikan manual.`,
  }), bot.user_id);
  recordOpsEvent(db, {
    kind: "pending_order_no_credentials", severity: "critical",
    source: bot.pair, userId: bot.user_id,
    message: `Bot ${bot.pair} punya ${count} order testnet pending tetapi ${reason}; rekonsiliasi tertahan.`,
    dedupeKey: `pending_no_credentials:${bot.id}`,
  });
  createNotification(db, {
    userId: bot.user_id, kind: "error", botId: bot.id, pair: bot.pair,
    title: `Order pending ${bot.pair} tertahan`,
    body: `Order testnet belum tuntas tetapi ${reason}. Bot tidak membuka order baru. Pulihkan API key testnet di Profil lalu tekan "Coba rekonsiliasi lagi" di halaman Bot, atau selesaikan manual bila yakin order tidak pernah masuk Binance.`,
    dedupeKey: `pending_no_credentials:${bot.id}:${day}`,
  });
}

/**
 * Rekonsiliasi order testnet pending/unknown/partial-terbuka lewat
 * signed GET origClientOrderId — TANPA order baru, TANPA butuh
 * harga/kurs (query tidak membutuhkannya), tetap butuh kredensial.
 * - Fill kumulatif Binance diterapkan sebagai DELTA dari yang sudah
 *   diterapkan (applied_*), tepat sekali per delta.
 * - Partial lalu CANCELED/EXPIRED (executedQty > 0) = fill parsial
 *   terminal. NEW/PENDING_NEW = unknown, bukan failed.
 * - Partial terbuka lanjut ditanya tiap tick sampai terminal;
 *   melewati grace 10 menit dieskalasi alert (tetap tidak dikarang).
 * - -2013 setelah grace 2 menit / -2010 = failed (belum ada fill).
 * Mengembalikan true bila masih ada order belum tuntas.
 */
export const RECONCILE_GRACE_MS = 10 * 60_000;
async function reconcilePendingOrders(
  db: DatabaseSync, bot: BotRow,
  testnet: { credentials: TestnetCredentials; source: "settings" | "env" } | null,
  credentialProblem: CredentialProblem,
  state: BotState, priceIdr: number | null, summary: TickSummary,
): Promise<boolean> {
  ensureExecutionColumns(db);
  const rows = db.prepare(
    `SELECT idempotency_key, client_order_id, intent_json, created_at, status,
            COALESCE(applied_executed_quantity, 0) AS applied_executed_quantity,
            COALESCE(applied_quote_amount, 0) AS applied_quote_amount,
            applied_fee_json, COALESCE(applied_quantity, 0) AS applied_quantity
     FROM orders
     WHERE bot_id = ? AND source = 'testnet'
       AND (status IN ('pending','unknown') OR COALESCE(reconcile_open, 0) = 1)
       AND client_order_id IS NOT NULL AND intent_json IS NOT NULL
     ORDER BY id`,
  ).all(bot.id) as {
    idempotency_key: string; client_order_id: string; intent_json: string;
    created_at: string; status: string; applied_executed_quantity: number;
    applied_quote_amount: number; applied_fee_json: string | null;
    applied_quantity: number;
  }[];
  if (rows.length === 0) return false;
  if (!testnet) {
    alertPendingWithoutCredentials(db, bot, credentialProblem, rows.length);
    return true;
  }
  let unresolved = false;
  for (const row of rows) {
    let intent: OrderIntent;
    try { intent = JSON.parse(row.intent_json) as OrderIntent; }
    catch { unresolved = true; continue; }
    let result;
    try {
      result = await queryTestnetOrder(bot.pair, row.client_order_id, testnet.credentials);
    } catch (err) {
      if (err instanceof BinanceOrderQueryError && err.code === -2013) {
        const ageMs = Date.now() - Date.parse(row.created_at);
        if (!Number.isFinite(ageMs) || ageMs < 120_000) {
          unresolved = true;
          continue;
        }
      }
      if (err instanceof BinanceOrderQueryError && (err.code === -2013 || err.code === -2010)) {
        if (row.applied_executed_quantity > 0) {
          // Sudah ada fill diterapkan: jangan tandai failed (fill
          // yatim). Order tidak ditemukan lagi = eskalasi manual.
          unresolved = true;
          alertPendingWithoutCredentials(db, bot, null, 1);
          continue;
        }
        updateOrderOutcome(db, row.idempotency_key, "failed", null,
          err.code === -2013
            ? "Order tidak ditemukan di Binance Testnet (-2013); dianggap tidak pernah masuk."
            : "Order ditolak Binance Testnet (-2010).",
          null, false);
        audit(db, "testnet_order_reconciled",
          `${intent.side} ${bot.pair}: rekonsiliasi ${err.code}, order ditandai failed tanpa order ulang`, bot.user_id);
        if (intent.emergency || intent.origin === "manual") {
          createNotification(db, {
            userId: bot.user_id, kind: "error", botId: bot.id, pair: bot.pair,
            title: `Penutupan ${bot.pair} tidak masuk Binance`,
            body: "Order penutupan dipastikan tidak tereksekusi, posisi masih terbuka dan bot belum terkunci. Periksa status terakhir sebelum mencoba lagi.",
          });
        }
        continue;
      }
      unresolved = true;
      continue;
    }
    const rec = reconcileTestnetOrder(result, intent.requestedQty);
    const appliedFees: Record<string, number> = (() => {
      try {
        const parsed = row.applied_fee_json ? JSON.parse(row.applied_fee_json) as unknown : {};
        return parsed && typeof parsed === "object" ? parsed as Record<string, number> : {};
      } catch { return {}; }
    })();
    const deltaExecuted = rec.executedQty - row.applied_executed_quantity;
    const deltaQuote = rec.quoteQty - row.applied_quote_amount;
    const deltaFees: Record<string, number> = {};
    for (const [asset, amount] of Object.entries(rec.feeByAsset)) {
      const delta = amount - (appliedFees[asset] ?? 0);
      if (delta > 0) deltaFees[asset] = delta;
    }
    if (deltaExecuted > 1e-12) {
      const deltaRec: ReconciledOrder = {
        ...rec,
        executedQty: deltaExecuted,
        quoteQty: Math.max(0, deltaQuote),
        avgFillPrice: deltaExecuted > 0 && deltaQuote > 0 ? deltaQuote / deltaExecuted : rec.avgFillPrice,
        feeByAsset: deltaFees,
        filled: true,
        partial: rec.open || rec.partial,
      };
      const executed = fillFromReconciled({
        bot, side: intent.side, direction: intent.direction, isOpen: intent.isOpen,
        requestedQty: intent.requestedQty, orderAmountIdr: intent.orderAmountIdr,
        referencePriceIdr: intent.referencePriceIdr, rate: intent.rate,
        volatilityPct: null, testnet,
      }, deltaRec);
      if (!("fill" in executed)) { unresolved = true; continue; }
      const fill = executed.fill;
      // Kumulatif untuk updateOrderOutcome (applied_* = total Binance).
      fill.exchangeExecutedQty = rec.executedQty;
      fill.exchangeQuoteQty = rec.quoteQty;
      fill.feeByAsset = rec.feeByAsset;
      fill.quoteAmount = rec.quoteQty;
      fill.reconcileOpen = rec.open;
      const cumulativeNetQty = row.applied_quantity + fill.qty;
      const realizedDelta = inDbTransaction(db, () => {
        const delta = applyFillToState(db, bot, state, fill, intent);
        updateOrderOutcome(db, row.idempotency_key,
          rec.open || rec.partial ? "partially_filled" : "filled",
          { ...fill, qty: cumulativeNetQty }, null, null, true);
        if (priceIdr !== null) persistBotPnl(db, bot, state, priceIdr);
        return delta;
      });
      summary.orders += 1;
      audit(db, "testnet_order_reconciled",
        `${intent.side} ${bot.pair}: delta fill rekonsiliasi diterapkan tepat sekali (delta qty ${fill.qty}, kumulatif ${rec.executedQty}, status ${rec.exchangeStatus})`, bot.user_id);
      if (intent.emergency || intent.origin === "manual") {
        const remaining = state.qty > 1e-12 ? state.qty : 0;
        audit(db, intent.emergency ? "bot.emergency_stop" : "bot.manual_close",
          JSON.stringify({
            id: bot.id, pair: bot.pair, reconciled: true,
            closedQuantity: fill.qty, remainingQuantity: remaining,
            exitOnly: Boolean(intent.emergency && remaining > 0),
            realizedPnlIdr: Math.round(realizedDelta),
          }), bot.user_id);
        createNotification(db, {
          userId: bot.user_id, kind: "stop", botId: bot.id, pair: bot.pair,
          title: intent.emergency
            ? remaining > 0
              ? `Bot ${bot.pair} stop darurat sebagian`
              : `Bot ${bot.pair} stop darurat`
            : `Posisi ${bot.pair} ditutup (rekonsiliasi)`,
          body: remaining > 0
            ? `Order penutupan terisi sebagian, sisa posisi ${remaining} ${bot.pair.split("/")[0]} masih terbuka dan dikawal exit-only (TP/SL/trailing) sampai flat. Bot belum terkunci penuh.`
            : `Posisi tertutup hasil rekonsiliasi, hasil terealisasi Rp${Math.round(realizedDelta).toLocaleString("id-ID")}.${intent.emergency || intent.emergencyExitOnly ? " Bot terkunci sampai diaktifkan lagi." : ""}`,
        });
      }
      if (rec.open) unresolved = true;
      continue;
    }
    // Tidak ada delta fill baru.
    if (rec.open) {
      // NEW/PENDING_NEW/PARTIALLY_FILLED tanpa fill baru: unknown,
      // bukan failed. Lewati grace -> eskalasi, tetap ditanya.
      unresolved = true;
      const ageMs = Date.now() - Date.parse(row.created_at);
      if (Number.isFinite(ageMs) && ageMs > RECONCILE_GRACE_MS) {
        recordOpsEvent(db, {
          kind: "pending_order_stale", severity: "critical",
          source: bot.pair, userId: bot.user_id,
          message: `Order testnet ${bot.pair} berstatus ${rec.exchangeStatus} lebih dari ${Math.round(RECONCILE_GRACE_MS / 60000)} menit; rekonsiliasi lanjut, order baru bot ditahan.`,
          dedupeKey: `pending_stale:${bot.id}`,
        });
        createNotification(db, {
          userId: bot.user_id, kind: "error", botId: bot.id, pair: bot.pair,
          title: `Order pending ${bot.pair} belum tuntas`,
          body: `Status Binance masih ${rec.exchangeStatus} melewati masa tenggang. Rekonsiliasi otomatis lanjut tiap tick dan bot ditahan dari order baru; periksa halaman Bot untuk opsi penyelesaian manual.`,
          dedupeKey: `pending_stale:${bot.id}:${new Date().toISOString().slice(0, 10)}`,
        });
      }
      continue;
    }
    if (rec.terminal) {
      // Terminal tanpa delta: finalkan status apa adanya. Fill yang
      // sudah diterapkan tetap; tanpa fill = failed jujur.
      if (row.applied_executed_quantity > 0 || rec.executedQty > 0) {
        db.prepare(
          `UPDATE orders SET status = ?, exchange_status = ?, reconcile_open = 0,
             applied_at = COALESCE(applied_at, ?) WHERE idempotency_key = ?`,
        ).run(rec.partial ? "partially_filled" : "filled", rec.exchangeStatus,
          nowIso(), row.idempotency_key);
      } else {
        updateOrderOutcome(db, row.idempotency_key, "failed", null,
          `Order testnet ${intent.side} ${bot.pair} berakhir ${rec.exchangeStatus} tanpa eksekusi.`,
          rec.exchangeStatus, false);
      }
      continue;
    }
    unresolved = true;
  }
  return unresolved;
}

/**
 * Penyelesaian manual order pending (owner akun bot saja, dicek
 * pemanggil): retry rekonsiliasi sekarang, atau tandai tidak masuk
 * HANYA bila belum ada fill diterapkan dan pengguna mengonfirmasi
 * order tidak pernah masuk Binance. Fill tidak pernah dikarang;
 * partial yang sudah diterapkan tidak bisa ditandai failed.
 */
export async function resolvePendingOrderManually(
  db: DatabaseSync, botId: number, userId: number, orderId: number,
  action: "retry" | "mark-not-executed",
  confirmNotExecuted = false,
): Promise<{ resolved: boolean; pending: PendingOrderInfo[]; message: string }> {
  ensureEngineTable(db);
  ensureExecutionColumns(db);
  ensureNotificationTables(db);
  const bot = db.prepare(
    "SELECT id, user_id, environment, status, pair, strategy, capital_idr, risk, pnl_idr, emergency_stopped, emergency_exit_only, close_on_target, close_target_tp_pct, close_target_sl_pct, take_profit_pct, stop_loss_pct FROM bots WHERE id = ? AND user_id = ?",
  ).get(botId, userId) as BotRow | undefined;
  if (!bot) throw new EmergencyStopError(404, "Bot tidak ditemukan");
  const order = db.prepare(
    "SELECT id, idempotency_key, status, COALESCE(applied_executed_quantity, 0) AS applied FROM orders WHERE id = ? AND bot_id = ?",
  ).get(orderId, botId) as { id: number; idempotency_key: string; status: string; applied: number } | undefined;
  if (!order) throw new EmergencyStopError(404, "Order pending tidak ditemukan");
  const pendingBefore = pendingOrdersForBot(db, botId);
  if (!pendingBefore.some((o) => o.id === orderId)) {
    return { resolved: true, pending: pendingBefore, message: "Order sudah tuntas, tidak ada yang perlu diselesaikan." };
  }
  if (action === "mark-not-executed") {
    if (order.applied > 0) {
      throw new EmergencyStopError(409,
        "Order ini sudah terisi sebagian dan fill-nya diterapkan ke posisi, jadi tidak bisa ditandai tidak masuk. Pulihkan kredensial lalu coba rekonsiliasi lagi sampai status terminal.");
    }
    if (!confirmNotExecuted) {
      throw new EmergencyStopError(400,
        "Konfirmasi wajib: pastikan di Binance Testnet order ini memang tidak pernah masuk sebelum menandainya gagal.");
    }
    updateOrderOutcome(db, order.idempotency_key, "failed", null,
      "Ditandai manual oleh pemilik akun: order dipastikan tidak pernah masuk Binance Testnet (tanpa fill dikarang).",
      null, false);
    audit(db, "pending_order_manual_resolution", JSON.stringify({
      botId, pair: bot.pair, orderId, action,
    }), userId);
    createNotification(db, {
      userId, kind: "error", botId, pair: bot.pair,
      title: `Order pending ${bot.pair} diselesaikan manual`,
      body: "Order ditandai tidak pernah masuk Binance sesuai konfirmasimu. Bot tidak lagi ditahan order pending ini.",
    });
    return {
      resolved: true, pending: pendingOrdersForBot(db, botId),
      message: "Order ditandai tidak masuk Binance. Bot bebas dari tahan pending ini.",
    };
  }
  const { testnet, problem } = resolveCredentialsDetailed(db, userId);
  const state = loadState(db, bot);
  const summary: TickSummary = {
    ok: true, killSwitch: false, mode: testnet ? "testnet" : "paper",
    botsChecked: 1, orders: 0, holds: 0, rejected: 0, source: "dashboard",
    entryBlocked: 0, exitOnlyBots: 0, deferredBots: 0, ts: nowIso(),
  };
  const unresolved = await reconcilePendingOrders(
    db, bot, testnet, problem, state, null, summary,
  );
  audit(db, "pending_order_manual_resolution", JSON.stringify({
    botId, pair: bot.pair, orderId, action, unresolved,
  }), userId);
  return {
    resolved: !unresolved,
    pending: pendingOrdersForBot(db, botId),
    message: unresolved
      ? testnet
        ? "Rekonsiliasi sudah dicoba; order masih belum tuntas di Binance dan bot tetap ditahan dari order baru."
        : "Kredensial testnet belum tersedia, jadi rekonsiliasi belum bisa jalan. Pulihkan API key di Profil dulu."
      : "Rekonsiliasi tuntas. Bot tidak lagi ditahan order pending.",
  };
}

interface ProcessBotContext {
  source: EngineSource;
  nowMs: number;
  /** nowMs disuntik tes: cek ulang entitlement memakai waktu yang sama. */
  nowMsInjected: boolean;
  entitlement: AccountEntitlement;
  botRankInEnvironment: number;
  /**
   * Fencing worker: dicek tepat sebelum order apa pun dikirim.
   * False = lease sudah diambil alih worker lain, bot ini tidak
   * boleh order (worker lama tidak trading setelah takeover).
   */
  fence?: () => boolean | Promise<boolean>;
  credentialProblem?: CredentialProblem;
}

async function processBot(
  db: DatabaseSync,
  bot: BotRow,
  testnet: { credentials: TestnetCredentials; source: "settings" | "env" } | null,
  summary: TickSummary,
  ctx: ProcessBotContext,
): Promise<void> {
  const environment: BotEnvironment = normalizeBotEnvironment(bot.environment);
  const state = loadState(db, bot);
  // Rekonsiliasi pending SEBELUM gate harga/kurs: query order tidak
  // butuh harga/kurs, jadi harga basi/gagal tidak lagi menahan
  // penyelesaian order yang sudah terkirim. Tetap butuh kredensial;
  // tanpa kredensial bot dikunci + alert (lihat reconcile).
  if (await reconcilePendingOrders(
    db, bot, testnet, ctx.credentialProblem ?? (testnet ? null : "missing"),
    state, null, summary,
  )) {
    summary.holds += 1;
    saveState(db, bot.id, state);
    return;
  }
  if (ctx.credentialProblem === "decrypt_failed") {
    // Key tersimpan rusak: jangan diam-diam beralih paper seolah
    // tidak ada key. Tahan bot + alert sampai key disimpan ulang.
    summary.holds += 1;
    audit(db, "credentials_decrypt_failed", JSON.stringify({
      botId: bot.id, pair: bot.pair,
      reason: "Kredensial testnet tidak bisa didekripsi; bot ditahan, tidak beralih paper diam-diam.",
    }), bot.user_id);
    createNotification(db, {
      userId: bot.user_id, kind: "error", botId: bot.id, pair: bot.pair,
      title: `API key testnet ${bot.pair} tidak bisa dibaca`,
      body: "Kredensial tersimpan tidak bisa didekripsi (master key berubah/hilang). Bot ditahan dan tidak beralih paper diam-diam. Hapus lalu simpan ulang API key testnet di Profil.",
      dedupeKey: `credentials_decrypt_failed:${bot.user_id}:${new Date().toISOString().slice(0, 10)}`,
    });
    saveState(db, bot.id, state);
    return;
  }
  const priceResult = await getMarketPrice(bot.pair, { hasTestnetKey: Boolean(testnet) });
  const { price, error: priceError, marketSource } = priceResult;
  const priceAgeMs = Date.now() - Date.parse(priceResult.ts);
  if (price === null || !Number.isFinite(priceAgeMs) || priceAgeMs > MAX_PRICE_AGE_MS || priceAgeMs < -5_000) {
    summary.holds += 1;
    if (priceError) recordBinanceEvent(db, bot.user_id, bot.pair, priceError, "price");
    const stale = price !== null;
    audit(db, "price_unavailable", stale
      ? `harga ${bot.pair} basi (umur ${Math.round(priceAgeMs / 1000)} detik > ${MAX_PRICE_AGE_MS / 1000} detik), tick dilewati`
      : `harga ${bot.pair} tidak tersedia dari Binance ${marketSource === "mainnet" ? "Mainnet (read-only)" : "Testnet"}, tick dilewati`, bot.user_id);
    auditDecision(db, bot, "price_unavailable", {
      price,
      priceAgeMs: Number.isFinite(priceAgeMs) ? priceAgeMs : null,
      reason: stale
        ? `Harga ${bot.pair} basi (umur ${Math.round(priceAgeMs / 1000)} detik), tick dilewati tanpa memakai harga lama`
        : `Harga realtime Binance ${marketSource === "mainnet" ? "Mainnet (read-only)" : "Testnet"} tidak tersedia, tick dilewati`,
    });
    return;
  }
  // Sanity terhadap riwayat bot: lompatan >25% dari sampel terakhir
  // dalam rentetan berurutan = data rusak/feed salah, bukan sinyal.
  // Exit protektif tetap dinilai tick berikut saat harga waras;
  // order MARKET di harga rusak jauh lebih berbahaya.
  const lastSample = state.samples[state.samples.length - 1];
  if (lastSample && lastSample.price > 0
    && Date.now() - lastSample.tsMs < 5 * 60_000
    && Math.abs(price / lastSample.price - 1) > 0.25) {
    summary.holds += 1;
    auditDecision(db, bot, "price_unavailable", {
      price,
      reason: `Harga ${bot.pair} melompat ${(Math.abs(price / lastSample.price - 1) * 100).toFixed(1)}% dari sampel terakhir; dianggap data tidak waras, tick dilewati`,
    });
    return;
  }
  const fx = await getUsdIdrRate();
  const fxFetchAgeMs = fx ? Date.now() - Date.parse(fx.ts) : null;
  if (!fx || (fx.source === "frankfurter"
    && (fxFetchAgeMs === null || !Number.isFinite(fxFetchAgeMs) || fxFetchAgeMs > MAX_FX_FETCH_AGE_MS))) {
    summary.holds += 1;
    auditDecision(db, bot, "price_unavailable", {
      price,
      reason: !fx
        ? "Kurs USD/IDR tidak tersedia/basi/tidak waras, tick dilewati (tanpa kurs karangan)"
        : `Kurs USD/IDR basi (umur fetch ${Math.round((fxFetchAgeMs ?? 0) / 60000)} menit), tick dilewati`,
    });
    return;
  }
  const rate = fx.rate;
  const priceIdr = price * rate;
  // Rekonsiliasi bisa mengubah flag bot (mis. Stop Darurat flat ->
  // terkunci, partial -> exit-only): segarkan dari DB agar tick ini
  // tidak lanjut trading memakai flag basi.
  try {
    const fresh = db.prepare(
      "SELECT status, emergency_stopped, emergency_exit_only, close_on_target, close_target_tp_pct, close_target_sl_pct FROM bots WHERE id = ?",
    ).get(bot.id) as Partial<BotRow> | undefined;
    if (fresh) Object.assign(bot, fresh);
  } catch { /* skema tes lama tanpa kolom baru */ }
  // Semantik Pause konsisten (semua jalur dashboard/worker/cron dan
  // semua gate): Pause = jeda ENTRY, exit posisi terbuka tetap
  // dikawal (TP/SL/trailing/partial/pembalikan/manual) persis seperti
  // bot exit-only karena gate paket. Hanya stop global (kill switch,
  // beku eksplisit) dan Stop Darurat terkunci yang menghentikan exit
  // otomatis. Bot jeda tanpa posisi tidak dipilih tick sama sekali.
  if (killSwitchOn(db, bot.user_id) || bot.emergency_stopped) {
    summary.holds += 1;
    saveState(db, bot.id, state);
    persistBotPnl(db, bot, state, priceIdr);
    return;
  }
  const strategy = (["scalping", "dca", "grid"].includes(bot.strategy)
    ? bot.strategy
    : "scalping") as StrategyKind;
  // Posisi DCA lama sebelum jadwal waktu ada (last_dca_at kosong):
  // interval pertama mulai sekarang, bukan langsung menambah beli.
  if (strategy === "dca" && state.qty > 0 && state.lastDcaAtMs === null) {
    state.lastDcaAtMs = ctx.nowMs;
  }

  state.tickCount += 1;
  // Cooldown murni berbasis waktu (cooldown_until_at): hitungan tick
  // bergantung frekuensi sumber (dashboard 2 detik vs cron harian
  // 3 tick = 3 hari), jadi tidak lagi dipakai engine.
  const cooldownTicksRemaining = 0;
  const cooldownRemainingMs = state.cooldownUntilMs !== null
    ? Math.max(0, state.cooldownUntilMs - ctx.nowMs)
    : 0;
  // Timescale: sampel = close candle 1m tertutup ber-timestamp.
  // Tick ini memperbarui bucket parsial; entry/add hanya dievaluasi
  // saat bucket baru saja tertutup. Gap/basi memutus rentetan lama
  // (indikator reset, bukan momentum semu harga lama-baru).
  const tickSample = applyTickSample(state.samples, price, ctx.nowMs);
  state.samples = tickSample.samples;
  const closedPrices = tickSample.closed.map((x) => x.price);
  state.history = closedPrices;
  const indicators = computeIndicators(closedPrices);
  // Profil per aset dari volatilitas candle 1m terukur bot ini.
  const profile = assetProfile(strategy, bot.risk, indicators?.volatilityPct ?? null, EVAL_INTERVAL_MS);
  const exitLevels = botTpSl(bot, profile);
  // Episode terbuka: entry threshold/grid band BEKU sejak membuka
  // (legacy tanpa nilai beku: bekukan dari profil tick ini).
  if (state.qty > 0) {
    state.frozenEntryThresholdPct ??= profile.entryThresholdPct;
    state.frozenGridBandPct ??= profile.gridBandPct;
  }
  const entryThresholdPct = state.qty > 0
    ? state.frozenEntryThresholdPct! : profile.entryThresholdPct;
  const gridBandPct = state.qty > 0
    ? state.frozenGridBandPct! : profile.gridBandPct;
  if (state.qty > 0 && state.avgPriceIdr > 0) {
    const rawPct = ((priceIdr - state.avgPriceIdr) / state.avgPriceIdr) * 100;
    const pnlPctNow = state.direction === "long" ? rawPct : -rawPct;
    state.peakPnlPct = Math.max(state.peakPnlPct, pnlPctNow);
  } else {
    state.peakPnlPct = 0;
  }
  // Ekuitas MTM bot + puncak drawdown peak-to-trough persisten.
  const unrealizedNow = state.qty > 0
    ? (state.direction === "long" ? priceIdr - state.avgPriceIdr : state.avgPriceIdr - priceIdr) * state.qty
    : 0;
  const botEquityIdr = bot.capital_idr + state.realizedPnlIdr + unrealizedNow;
  const maxDrawdownPct = riskPreset(bot.risk).maxDrawdownPct;
  state.equityPeakIdr = Math.max(state.equityPeakIdr ?? botEquityIdr, botEquityIdr);
  let drawdownPct = drawdownPctFromPeak(state.equityPeakIdr, botEquityIdr);
  if (drawdownPct >= maxDrawdownPct) {
    state.drawdownBlockedSinceMs ??= ctx.nowMs;
    if (drawdownResetDue({
      drawdownPct, maxDrawdownPct, hasOpenPosition: state.qty > 0,
      blockedSinceMs: state.drawdownBlockedSinceMs, nowMs: ctx.nowMs,
    })) {
      // Pulih: baseline puncak baru di ekuitas kini setelah 24 jam
      // terblokir flat. Profit/Loss historis tidak dihapus.
      state.equityPeakIdr = botEquityIdr;
      state.drawdownBlockedSinceMs = null;
      drawdownPct = 0;
      audit(db, "bot.drawdown_reset", JSON.stringify({
        id: bot.id, pair: bot.pair, equityIdr: Math.round(botEquityIdr),
        reason: "puncak drawdown di-reset setelah 24 jam terblokir dalam keadaan flat",
      }), bot.user_id);
    }
  } else {
    state.drawdownBlockedSinceMs = null;
  }
  // decide() menerima history close tertutup SEBELUM close terakhir
  // + harga tick kini sebagai titik berjalan: exit protektif
  // (TP/SL/trailing) dinilai tiap tick, sinyal tren dari candle 1m.
  let decision = decide({
    strategy,
    price,
    history: closedPrices,
    position:
      state.qty > 0
        ? {
            qty: state.qty, avgPrice: state.avgPriceIdr / rate, direction: state.direction,
            peakPnlPct: state.peakPnlPct, level: state.level, partialTpDone: state.partialTpDone,
            tranches: state.tranches.map((t) => ({ qty: t.qty, avgPrice: t.avgPriceIdr / rate })),
          }
        : null,
    nowMs: ctx.nowMs,
    lastDcaAtMs: state.lastDcaAtMs,
    config: {
      ...exitLevels,
      entryThresholdPct,
      trailingArmPct: roundToDecimals(exitLevels.takeProfitPct * 0.4, 4),
      trailingGivebackPct: roundToDecimals(Math.max(0.05, exitLevels.takeProfitPct * 0.2), 4),
      gridBandPct,
      risk: bot.risk,
      capitalIdr: bot.capital_idr,
      deployedPctOfCapital: bot.capital_idr > 0
        ? ((state.qty * state.avgPriceIdr) / bot.capital_idr) * 100
        : 0,
      sampleIntervalMs: EVAL_INTERVAL_MS,
      // Vol candle 1m -> aproksimasi vol tick untuk biaya keluar.
      exitCostPct: estimateExitCostPct(
        volatilityPerTickPct(indicators?.volatilityPct ?? null, EVAL_INTERVAL_MS),
        bot.capital_idr > 0
          ? Math.min(1, Math.max(0.05, (state.qty * state.avgPriceIdr) / bot.capital_idr))
          : 0.25,
      ),
    },
    cooldownTicksRemaining,
    cooldownRemainingMs,
  });
  // Gerbang timescale entry/add: hanya pada tick pertama setelah
  // candle 1m tertutup, sinyal dari close tertutup berurutan +
  // harga kini. Exit (close) tidak digerbang: TP/SL/trailing di
  // atas memakai harga tick kini tiap ±2 detik.
  if (decision.intent === "open" && !tickSample.justClosed) {
    decision = {
      action: "hold", direction: null, intent: null, sizePct: 0,
      reason: `${strategy}: sinyal entry/add menunggu ${EVAL_INTERVAL_LABEL} berikutnya (indikator ${closedPrices.length} close 1m berurutan${tickSample.gapReset ? "; riwayat lama dibuang karena gap/basi, indikator reset" : ""}); exit protektif tetap dikawal tiap tick`,
    };
  }

  const emergencyExitOnly = Boolean(bot.emergency_exit_only);
  const closeOnTarget = Boolean(bot.close_on_target) || emergencyExitOnly;
  if (closeOnTarget) {
    // Exit saja pada TP/SL yang sudah ditentukan saat mode dipilih:
    // abaikan sinyal buka posisi dan penambahan DCA/grid. Mode target
    // pilihan pengguna hanya TP/SL beku; sisa Stop Darurat
    // (emergency_exit_only) juga menghormati trailing/sinyal tutup
    // strategi agar sisa posisi tidak tanpa perlindungan.
    // Tanpa posisi, finalkan stop terkunci.
    if (state.qty <= 0 || state.avgPriceIdr <= 0) {
      ensureBotEmergencyStopColumn(db);
      db.prepare(
        "UPDATE bots SET emergency_stopped = 1, emergency_exit_only = 0, close_on_target = 0, status = 'jeda', updated_at = ? WHERE id = ? AND user_id = ?",
      ).run(nowIso(), bot.id, bot.user_id);
      audit(db, "bot.emergency_stop", JSON.stringify({ id: bot.id, pair: bot.pair, closedPosition: null, mode: "target" }), bot.user_id);
      summary.holds += 1;
      saveState(db, bot.id, state);
      persistBotPnl(db, bot, state, priceIdr);
      return;
    }
    const tpPct = bot.close_target_tp_pct ?? exitLevels.takeProfitPct;
    const slPct = bot.close_target_sl_pct ?? exitLevels.stopLossPct;
    const rawPct = ((priceIdr - state.avgPriceIdr) / state.avgPriceIdr) * 100;
    const pnlPctNow = state.direction === "long" ? rawPct : -rawPct;
    // TP target = bersih estimasi; SL target = jarak kotor protektif.
    const netPctNow = netPnlPct(
      pnlPctNow, state.direction,
      estimateExitCostPct(volatilityPerTickPct(indicators?.volatilityPct ?? null, EVAL_INTERVAL_MS), 0.25),
    );
    if (netPctNow >= tpPct || pnlPctNow <= -slPct) {
      decision = {
        action: state.direction === "long" ? "sell" : "buy",
        direction: state.direction,
        intent: "close",
        sizePct: 100,
        reason: netPctNow >= tpPct
          ? `tutup saat target: take-profit ${state.direction} bersih estimasi +${netPctNow.toFixed(2)}% >= TP bersih ${tpPct}%`
          : `tutup saat target: stop-loss ${state.direction} kotor ${pnlPctNow.toFixed(2)}% <= -${slPct}% (bersih estimasi ${netPctNow.toFixed(2)}%)`,
      };
    } else if (
      emergencyExitOnly &&
      decision.intent === "close" &&
      decision.direction === state.direction
    ) {
      // Trailing/partial-TP/pembalikan tren strategi: tutup (sebagian
      // sesuai keputusan), sisa tetap exit-only sampai flat.
      decision = {
        ...decision,
        reason: `sisa stop darurat exit-only: ${decision.reason}`,
      };
    } else {
      summary.holds += 1;
      auditDecision(db, bot, "hold", {
        price, priceIdr: Math.round(priceIdr),
        reason: emergencyExitOnly
          ? `sisa stop darurat exit-only: sisa posisi ${state.qty} ${bot.pair.split("/")[0]} ${state.direction} kotor ${pnlPctNow.toFixed(2)}% / bersih estimasi ${netPctNow.toFixed(2)}%, menunggu TP bersih +${tpPct}% / SL kotor -${slPct}% / trailing (tidak membuka posisi baru, belum terkunci penuh)`
          : `tutup saat target: posisi ${state.direction} kotor ${pnlPctNow.toFixed(2)}% / bersih estimasi ${netPctNow.toFixed(2)}%, menunggu TP bersih +${tpPct}% / SL kotor -${slPct}% (tidak membuka posisi baru)`,
        indicators,
      });
      saveState(db, bot.id, state);
      persistBotPnl(db, bot, state, priceIdr);
      return;
    }
  }

  if (decision.action === "hold" || !decision.direction || !decision.intent) {
    summary.holds += 1;
    auditDecision(db, bot, "hold", { price, priceIdr: Math.round(priceIdr), reason: decision.reason, indicators });
    saveState(db, bot.id, state);
    persistBotPnl(db, bot, state, priceIdr);
    return;
  }

  const side = decision.action === "buy" ? "BUY" : "SELL";
  const isOpen = decision.intent === "open";
  const direction = decision.direction;

  // Gate paket/trial/worker HANYA untuk membuka posisi. Menutup
  // (TP/SL/trailing/partial/reversal) tidak digate paket, termasuk bot
  // Live/trial habis/over-kuota/worker Gratis. Dicek saat intent
  // open muncul dan dicek ulang tepat sebelum executeOrder.
  const checkEntryGate = (fresh: boolean): EntryGateBlock | null =>
    entryGateBlock({
      entitlement: fresh
        ? accountEntitlement(db, bot.user_id, ctx.nowMsInjected ? ctx.nowMs : Date.now())
        : ctx.entitlement,
      environment,
      source: ctx.source,
      botRankInEnvironment: ctx.botRankInEnvironment,
    });
  const handleEntryBlocked = (block: EntryGateBlock): void => {
    summary.entryBlocked += 1;
    // Audit entry_blocked dengan dedupe 1 jam per bot+alasan agar
    // tick 2 detik tidak membanjiri audit/snapshot.
    let duplicate = false;
    try {
      duplicate = Boolean(
        db.prepare(
          `SELECT id FROM audit_log
           WHERE user_id = ? AND action = 'entry_blocked' AND json_valid(detail)
             AND json_extract(detail, '$.botId') = ?
             AND json_extract(detail, '$.code') = ?
             AND created_at >= ?
           ORDER BY id DESC LIMIT 1`,
        ).get(
          bot.user_id, bot.id, block.code,
          new Date(Date.now() - 3_600_000).toISOString(),
        ),
      );
    } catch { /* tabel audit lama: tetap catat */ }
    if (!duplicate) {
      audit(db, "entry_blocked", JSON.stringify({
        botId: bot.id, pair: bot.pair, environment, source: ctx.source,
        code: block.code, intent: "open", direction, reason: block.reason,
      }), bot.user_id);
    }
    saveState(db, bot.id, state);
    persistBotPnl(db, bot, state, priceIdr);
  };
  if (isOpen) {
    const block = checkEntryGate(false);
    if (block) {
      handleEntryBlocked(block);
      return;
    }
    if (bot.status === "jeda") {
      // Pause = jeda entry di semua jalur: tidak membuka/menambah
      // posisi (termasuk DCA/grid) selama jeda; exit tetap dikawal.
      summary.holds += 1;
      auditDecision(db, bot, "hold", {
        price, priceIdr: Math.round(priceIdr),
        reason: "jeda — exit dikawal: entry berhenti selama Pause, posisi terbuka tetap dikawal TP/SL/trailing", indicators,
      });
      saveState(db, bot.id, state);
      persistBotPnl(db, bot, state, priceIdr);
      return;
    }
  }
  const deployedCostIdr = state.qty * state.avgPriceIdr;
  // Eksposur risiko posisi kini: yang terbesar dari harga pokok
  // dan nilai MTM/buyback kini (short rugi = buyback membesar).
  const deployedIdr = state.qty > 0
    ? Math.max(deployedCostIdr, state.qty * priceIdr)
    : 0;
  let orderAmountIdr = isOpen
    ? (bot.capital_idr * decision.sizePct) / 100
    : state.qty * priceIdr * (decision.sizePct / 100);
  const minNotionalIdr = testnet && direction === "long" ? 5 * rate : MIN_ORDER_IDR;
  const rawPnlPct = state.qty > 0 ? ((priceIdr - state.avgPriceIdr) / state.avgPriceIdr) * 100 : null;
  const positionPnlPct = rawPnlPct === null ? null : state.direction === "long" ? rawPnlPct : -rawPnlPct;
  const unrealized = unrealizedNow;

  // Risk manager per bot: drawdown peak-to-trough MTM + clip sisa
  // cap modal bot. Membuka = buy (tambah eksposur), menutup = sell.
  const verdict = validateRisk({
    action: isOpen ? "buy" : "sell",
    killSwitch: false,
    capitalIdr: bot.capital_idr,
    deployedIdr,
    orderAmountIdr,
    botPnlPct: bot.capital_idr > 0 ? ((state.realizedPnlIdr + unrealized) / bot.capital_idr) * 100 : 0,
    drawdownPct,
    minOrderIdr: minNotionalIdr,
    positionPnlPct,
    config: {
      maxCapitalPerBotIdr: bot.capital_idr,
      maxDrawdownPct,
      stopLossPct: exitLevels.stopLossPct,
    },
  });

  if (!verdict.allowed) {
    summary.rejected += 1;
    audit(db, "risk_rejected", `${side} ${direction} ${bot.pair}: ${verdict.reason}`, bot.user_id);
    auditDecision(db, bot, "risk_rejected", { side, direction, intent: decision.intent, price, priceIdr: Math.round(priceIdr), reason: verdict.reason, indicators });
    saveState(db, bot.id, state);
    persistBotPnl(db, bot, state, priceIdr);
    return;
  }
  if (isOpen && verdict.clippedOrderAmountIdr !== undefined) {
    orderAmountIdr = verdict.clippedOrderAmountIdr;
  }

  // Risiko portofolio MTM: ekuitas termasuk unrealized, eksposur
  // short = buyback kini, rugi harian termasuk unrealized loss,
  // order di-clip ke sisa cap 80/40/60% selama >= notional minimum.
  if (isOpen) {
    const portfolio = await portfolioSnapshot(db, bot.user_id, ctx.nowMs, {
      pair: bot.pair, priceIdr, rate,
    });
    if (portfolio) {
      const portfolioVerdict = validatePortfolioRisk({
        isOpen: true,
        accountEquityIdr: portfolio.equityIdr,
        totalExposureIdr: portfolio.exposureIdr,
        orderAmountIdr,
        dailyRealizedPnlIdr: portfolio.dailyRealizedPnlIdr,
        dailyPnlIdr: portfolio.dailyPnlIdr,
        minOrderIdr: minNotionalIdr,
        markPriceUnavailable: portfolio.markPriceUnavailable,
        tradesToday: portfolio.tradesToday,
        consecutiveLosses: portfolio.consecutiveLosses,
        circuitBreakerUntilMs: portfolio.circuitBreakerUntilMs,
        pairDirectionExposureIdr:
          portfolio.exposureByPairDirection.get(`${bot.pair}|${direction.toUpperCase()}`) ?? 0,
        directionExposureIdr:
          portfolio.exposureByDirection.get(direction.toUpperCase()) ?? 0,
        pairDirectionLabel: `${bot.pair} ${direction}`,
      });
      if (!portfolioVerdict.allowed) {
        summary.rejected += 1;
        audit(db, "risk_rejected", `${side} ${direction} ${bot.pair}: ${portfolioVerdict.reason}`, bot.user_id);
        auditDecision(db, bot, "risk_rejected", { side, direction, intent: decision.intent, price, priceIdr: Math.round(priceIdr), reason: portfolioVerdict.reason, indicators });
        saveState(db, bot.id, state);
        persistBotPnl(db, bot, state, priceIdr);
        return;
      }
      if (portfolioVerdict.clippedOrderAmountIdr !== undefined) {
        orderAmountIdr = portfolioVerdict.clippedOrderAmountIdr;
      }
      if (portfolioVerdict.clipped || verdict.clipped) {
        decision = {
          ...decision,
          reason: `${decision.reason}; ${portfolioVerdict.clipped ? portfolioVerdict.reason : verdict.reason}`,
        };
      }
    }
  }
  if (isOpen && orderAmountIdr < minNotionalIdr) {
    summary.holds += 1;
    auditDecision(db, bot, "hold", {
      price, priceIdr: Math.round(priceIdr),
      reason: `${strategy}: nilai order Rp${Math.round(orderAmountIdr).toLocaleString("id-ID")} di bawah minimum notional Rp${Math.round(minNotionalIdr).toLocaleString("id-ID")} setelah clip cap; tidak membuka posisi (ukuran tidak dibesarkan melewati target risiko)`,
      indicators,
    });
    saveState(db, bot.id, state);
    persistBotPnl(db, bot, state, priceIdr);
    return;
  }

  // Identitas keputusan dari STATE, bukan wall-clock: bot + versi
  // state perdagangan + siklus posisi + intent. Bucket waktu lama
  // rapuh (nowMs beku awal tick, bucket dashboard/worker beda, tick
  // bersamaan lintas bucket menghasilkan key beda, keputusan sah
  // dalam bucket sama tertekan). Di sini:
  // - retry tick yang sama (versi belum berubah) = key sama, klaim
  //   INSERT OR IGNORE atomik, hanya satu yang order;
  // - fill menaikkan state_version, keputusan sah berikutnya
  //   (DCA/grid tambah, partial lalu sisa, buka lagi setelah tutup)
  //   mendapat key baru walau di detik yang sama;
  // - attempt naik hanya setelah percobaan sebelumnya FAILED
  //   terminal (mis. TP gagal lalu SL/retry sah berikutnya), bukan
  //   karena waktu bergeser. Pending/unknown/filled pada identitas
  //   yang sama menekan duplikat.
  const decisionPrefix =
    `engine:${bot.id}:v${state.stateVersion}:p${state.positionId ?? 0}:${decision.intent}:a`;
  const priorAttempts = db.prepare(
    `SELECT idempotency_key, status, source, created_at FROM orders
     WHERE bot_id = ? AND idempotency_key LIKE ? ORDER BY id`,
  ).all(bot.id, `${decisionPrefix}%`) as
    { idempotency_key: string; status: string; source: string; created_at: string }[];
  // Klaim paper pending yang ditinggal crash sebelum fill: paper
  // tidak punya order eksternal untuk direkonsiliasi, jadi klaim basi
  // (>2 menit) ditandai failed agar attempt berikutnya bisa jalan.
  // Klaim testnet pending/unknown tetap urusan rekonsiliasi.
  for (const prior of priorAttempts) {
    if (
      prior.status === "pending" && prior.source === "paper" &&
      Date.now() - Date.parse(prior.created_at) > 120_000
    ) {
      updateOrderOutcome(db, prior.idempotency_key, "failed", null,
        "Klaim order paper basi (proses berhenti sebelum fill); attempt berikutnya diizinkan.", null, false);
      prior.status = "failed";
    }
  }
  if (priorAttempts.some((r) => r.status !== "failed")) {
    summary.holds += 1;
    auditDecision(db, bot, "hold", {
      price, priceIdr: Math.round(priceIdr),
      reason: `keputusan ${decision.intent} pada versi state ${state.stateVersion} sudah diklaim/dijalankan; duplikat ditekan tanpa order ulang`,
      indicators,
    });
    saveState(db, bot.id, state);
    persistBotPnl(db, bot, state, priceIdr);
    return;
  }
  const attempt = priorAttempts.length + 1;
  const idempotencyKey = `${decisionPrefix}${attempt}`;

  const qty = isOpen ? orderAmountIdr / priceIdr : state.qty * (decision.sizePct / 100);

  // Spot testnet tidak bisa short: order nyata hanya untuk long.
  // Short selalu paper-short. Paper memakai fee/spread/slippage;
  // testnet direkonsiliasi dari respons Binance. Order testnet yang
  // gagal/tidak tereksekusi TIDAK menjadi paper: dicatat failed,
  // posisi tidak berubah.
  if (isOpen) {
    // Cek ulang entitlement tepat sebelum order (trial bisa habis /
    // tier berubah sejak intent dibuat).
    const block = checkEntryGate(true);
    if (block) {
      handleEntryBlocked(block);
      return;
    }
  }
  const txSide = isOpen
    ? direction === "long" ? "BUY" : "SHORT"
    : direction === "long"
      ? verdict.stopLossTriggered ? "STOP_LOSS" : "SELL"
      : verdict.stopLossTriggered ? "COVER_STOP_LOSS" : "COVER";
  const intent: OrderIntent = {
    side, direction, isOpen, requestedQty: qty, orderAmountIdr,
    referencePriceIdr: priceIdr, referencePriceUsdt: price, rate,
    txSide, strategy, closeOnTarget,
    stopLossTriggered: Boolean(verdict.stopLossTriggered),
    partial: Boolean(decision.partial),
    origin: "engine",
    emergencyExitOnly: emergencyExitOnly && !isOpen,
    exitTpPct: bot.close_target_tp_pct ?? exitLevels.takeProfitPct,
    exitSlPct: bot.close_target_sl_pct ?? exitLevels.stopLossPct,
    trancheIndex: decision.trancheIndex,
    frozenEntryThresholdPct: entryThresholdPct,
    frozenGridBandPct: gridBandPct,
    exitKind: isOpen
      ? undefined
      : verdict.stopLossTriggered || /stop-loss/i.test(decision.reason)
        ? "stop-loss"
        : /take-profit|trailing|grid:/i.test(decision.reason)
          ? "take-profit"
          : "other",
    createdAtMs: ctx.nowMs,
  };
  const isTestnetOrder = Boolean(testnet) && direction === "long";
  // Keputusan menua selama persist/filter/fetch portofolio: bila harga
  // keputusan sudah >5 detik, cek harga segar sebelum order MARKET
  // dan batalkan bila deviasi melewati batas slippage (entry 1%,
  // exit protektif 3% agar SL tidak tertahan noise kecil).
  if (Date.now() - Date.parse(priceResult.ts) > 5_000) {
    const fresh = await getMarketPrice(bot.pair, { hasTestnetKey: Boolean(testnet) });
    const freshAgeMs = Date.now() - Date.parse(fresh.ts);
    const deviationPct = fresh.price !== null && price > 0
      ? Math.abs(fresh.price / price - 1) * 100 : null;
    const maxDeviationPct = isOpen ? 1 : 3;
    if (fresh.price === null || !Number.isFinite(freshAgeMs)
      || freshAgeMs > MAX_PRICE_AGE_MS
      || deviationPct === null || deviationPct > maxDeviationPct) {
      summary.holds += 1;
      auditDecision(db, bot, "hold", {
        price, priceIdr: Math.round(priceIdr),
        reason: fresh.price === null || freshAgeMs > MAX_PRICE_AGE_MS
          ? "harga segar sebelum order tidak tersedia/basi; order MARKET dibatalkan, keputusan dinilai ulang tick berikut"
          : `harga bergerak ${deviationPct?.toFixed(2)}% sejak keputusan (> batas deviasi ${maxDeviationPct}%); order MARKET dibatalkan, keputusan dinilai ulang tick berikut`,
        indicators,
      });
      saveState(db, bot.id, state);
      persistBotPnl(db, bot, state, priceIdr);
      return;
    }
  }
  const clientOrderId = deterministicClientOrderId(idempotencyKey);
  // Fencing worker tepat sebelum klaim/order: lease yang sudah
  // diambil alih = worker lama berhenti di sini, tidak order.
  if (ctx.fence && !(await ctx.fence())) {
    summary.holds += 1;
    auditDecision(db, bot, "hold", {
      price, priceIdr: Math.round(priceIdr),
      reason: "lease worker sudah diambil alih instance lain (fencing); order dibatalkan sebelum dikirim",
      indicators,
    });
    saveState(db, bot.id, state);
    persistBotPnl(db, bot, state, priceIdr);
    return;
  }
  // Klaim keputusan atomik untuk SEMUA order (paper juga): INSERT OR
  // IGNORE pada idempotency_key unik. Tick bersamaan dashboard/
  // worker/cron pada state yang sama hanya satu yang menang klaim;
  // yang kalah hold tanpa order. Testnet: niat pending ini juga
  // dipersist snapshot SEBELUM Binance. Konflik snapshot = batal
  // sebelum order terkirim, aman diulang tick berikut (attempt naik
  // karena klaim ditandai failed).
  if (!insertPendingOrder(db, bot, idempotencyKey, clientOrderId, intent, isTestnetOrder ? "testnet" : "paper")) {
    summary.holds += 1; saveState(db, bot.id, state); return;
  }
  // Paper juga dipersist sebelum fill: konflik snapshot akhir tidak
  // menghilangkan klaimnya, dan klaim pending menekan duplikat
  // sampai kedaluwarsa basi (fill paper tidak dikarang ulang).
  if (!(await persistSnapshotNow(db))) {
    updateOrderOutcome(db, idempotencyKey, "failed", null,
      isTestnetOrder
        ? "Konflik snapshot sebelum order dikirim; order dibatalkan sebelum Binance."
        : "Konflik snapshot sebelum fill paper; klaim dibatalkan, keputusan dinilai ulang tick berikut.", null, false);
    summary.holds += 1; saveState(db, bot.id, state); return;
  }
  if (isTestnetOrder) {
    // Cek fencing sekali lagi setelah persist, tepat sebelum Binance.
    if (ctx.fence && !(await ctx.fence())) {
      updateOrderOutcome(db, idempotencyKey, "failed", null,
        "Lease worker diambil alih sebelum order dikirim (fencing); order dibatalkan sebelum Binance.", null, false);
      summary.holds += 1; saveState(db, bot.id, state); return;
    }
    markExternalOrderAttempted(idempotencyKey);
  }
  const executed = await executeOrder({
    bot, side, direction, isOpen,
    requestedQty: qty,
    orderAmountIdr,
    referencePriceIdr: priceIdr,
    rate,
    volatilityPct: volatilityPerTickPct(indicators?.volatilityPct ?? null, EVAL_INTERVAL_MS),
    testnet,
    clientOrderId: isTestnetOrder ? clientOrderId : undefined,
  });
  if ("unknown" in executed) {
    updateOrderOutcome(db, idempotencyKey, "unknown", null, executed.unknown, null, false);
    summary.holds += 1;
    const unknownDetail = `${side} ${bot.pair}: ${executed.unknown} Posisi tidak berubah dan tidak dialihkan ke paper.`;
    audit(db, "testnet_order_unknown", unknownDetail, bot.user_id);
    recordExternalOrderOutcome({
      idempotencyKey, status: "unknown", failureReason: executed.unknown,
      auditAction: "testnet_order_unknown", auditDetail: unknownDetail,
      userId: bot.user_id,
    });
    createNotification(db, {
      userId: bot.user_id, kind: "error", botId: bot.id, pair: bot.pair,
      title: `Status order testnet ${bot.pair} belum diketahui`,
      body: "Order tidak diulang. Statusnya direkonsiliasi otomatis tick berikut.",
      dedupeKey: `order_unknown:${bot.id}:${hourBucket()}`,
    });
    saveState(db, bot.id, state);
    persistBotPnl(db, bot, state, priceIdr);
    return;
  }
  if ("failure" in executed) {
    updateOrderOutcome(db, idempotencyKey, "failed", null, executed.failure, executed.exchangeStatus, false);
    recordBinanceEvent(db, bot.user_id, bot.pair, classifyBinanceError(new Error(executed.failure)), "order");
    summary.rejected += 1;
    state.lastTradeTick = state.tickCount;
    const failedDetail = `${side} ${bot.pair}: ${executed.failure} — posisi tidak berubah, tidak dialihkan ke paper`;
    audit(db, "testnet_order_failed", failedDetail, bot.user_id);
    if (isTestnetOrder) {
      recordExternalOrderOutcome({
        idempotencyKey, status: "failed", failureReason: executed.failure,
        auditAction: "testnet_order_failed", auditDetail: failedDetail,
        userId: bot.user_id,
      });
    }
    createNotification(db, {
      userId: bot.user_id, kind: "error", botId: bot.id, pair: bot.pair,
      title: `Order testnet ${bot.pair} gagal`,
      body: `${side} gagal: ${executed.failure}. Posisi tidak berubah.`,
      dedupeKey: `order_failed:${bot.id}:${hourBucket()}`,
    });
    auditDecision(db, bot, "testnet_failed", {
      side, direction, intent: decision.intent, price, priceIdr: Math.round(priceIdr),
      orderSource: "testnet", orderStatus: "failed", exchangeStatus: executed.exchangeStatus,
      reason: `Order testnet gagal, posisi tidak berubah: ${executed.failure}`, indicators,
    });
    saveState(db, bot.id, state);
    persistBotPnl(db, bot, state, priceIdr);
    return;
  }
  const fill = executed.fill;
  const orderSource = fill.source;
  const realizedDelta = inDbTransaction(db, (): number => {
    const delta = applyFillToState(db, bot, state, fill, intent);
    updateOrderOutcome(db, idempotencyKey,
      fill.orderStatus === "partially_filled" ? "partially_filled" : "filled",
      fill, null, null, true);
    persistBotPnl(db, bot, state, priceIdr);
    return delta;
  });
  audit(
    db,
    side.toLowerCase(),
    `${txSide} ${bot.pair} qty ${fill.qty} @ Rp${Math.round(fill.execPriceIdr).toLocaleString("id-ID")} ` +
      `(${orderSource}/${fill.orderStatus}, fee ${fill.feeIdr === null ? "aset lain" : `Rp${Math.round(fill.feeIdr).toLocaleString("id-ID")}`}, harga binance-${marketSource}) — ${decision.reason}`,
    bot.user_id,
  );
  auditDecision(db, bot, decision.action, {
    side: txSide,
    direction,
    intent: decision.intent,
    qty: fill.qty,
    price,
    priceIdr: Math.round(fill.execPriceIdr),
    referencePriceIdr: Math.round(priceIdr),
    feeIdr: fill.feeIdr === null ? null : Math.round(fill.feeIdr),
    executionCostIdr: Math.round(fill.executionCostIdr),
    orderSource,
    orderStatus: fill.orderStatus,
    exchangeStatus: fill.exchangeStatus,
    partial: Boolean(decision.partial),
    usdIdrRate: rate,
    reason: decision.reason,
    indicators,
  });
  if (!isOpen) {
    const isStopLoss = verdict.stopLossTriggered || /stop-loss/i.test(decision.reason);
    const isTakeProfit = /take-profit|trailing/i.test(decision.reason);
    if (isStopLoss || isTakeProfit) {
      createNotification(db, {
        userId: bot.user_id,
        kind: isStopLoss ? "stop_loss" : "take_profit",
        botId: bot.id, pair: bot.pair,
        title: isStopLoss ? `Stop-loss ${bot.pair} tersentuh` : `Take-profit ${bot.pair} tersentuh`,
        body: `Posisi ${direction} ditutup, hasil terealisasi Rp${Math.round(realizedDelta).toLocaleString("id-ID")}. ${decision.reason}`,
      });
    }
  }
  if (closeOnTarget && !isOpen && state.qty === 0) {
    ensureBotEmergencyStopColumn(db);
    db.prepare(
      "UPDATE bots SET emergency_stopped = 1, emergency_exit_only = 0, close_on_target = 0, status = 'jeda', updated_at = ? WHERE id = ? AND user_id = ?",
    ).run(nowIso(), bot.id, bot.user_id);
    audit(db, "bot.emergency_stop", JSON.stringify({ id: bot.id, pair: bot.pair, mode: emergencyExitOnly ? "exit-only-flat" : "target", closedPosition: { direction, realizedPnlIdr: Math.round(realizedDelta) } }), bot.user_id);
    createNotification(db, {
      userId: bot.user_id, kind: "stop", botId: bot.id, pair: bot.pair,
      title: emergencyExitOnly
        ? `Bot ${bot.pair} stop darurat (sisa tertutup)`
        : `Bot ${bot.pair} berhenti (target tercapai)`,
      body: emergencyExitOnly
        ? "Sisa posisi Stop Darurat sudah flat, bot kini terkunci sampai diaktifkan lagi."
        : "Posisi tertutup pada target TP/SL, bot terkunci sampai diaktifkan lagi.",
    });
  } else if (emergencyExitOnly && !isOpen && state.qty > 0) {
    createNotification(db, {
      userId: bot.user_id, kind: "stop", botId: bot.id, pair: bot.pair,
      title: `Bot ${bot.pair} stop darurat sebagian`,
      body: `Sebagian sisa posisi tertutup, masih ada sisa ${state.qty} ${bot.pair.split("/")[0]} yang dikawal exit-only (TP/SL/trailing) sampai flat. Bot belum terkunci penuh.`,
      dedupeKey: `emergency_exit_only:${bot.id}:${hourBucket()}`,
    });
  }
  summary.orders += 1;
}


export class EmergencyStopError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export interface EmergencyClose {
  direction: "long" | "short";
  quantity: number;
  entryPriceIdr: number;
  closePriceIdr: number;
  realizedPnlIdr: number;
  orderSource: "paper" | "paper-short" | "testnet" | "paper-testnet-failed";
  feeIdr?: number | null;
  orderStatus?: "filled" | "partially_filled" | "testnet_failed";
  remainingQuantity?: number;
  testnetFailure?: string | null;
  /** Sisa posisi Stop Darurat dikawal exit-only, belum terkunci. */
  exitOnly?: boolean;
  /** Bot terkunci penuh Stop Darurat setelah penutupan ini. */
  emergencyStopped?: boolean;
}

/**
 * Stop darurat per bot: tutup posisi terbuka pada harga realtime
 * terakhir (long lewat jalur paper/testnet seperti engine, short
 * selalu paper-short), catat transaksi terealisasi, lalu kunci bot.
 * Tanpa posisi: bot tetap di-stop + terkunci.
 * Harga/kurs tidak tersedia = EmergencyStopError 503 dan TIDAK ada
 * perubahan (posisi tidak ditutup memakai harga karangan/basi).
 */
export type EmergencyStopMode = "now" | "target";
export interface CloseOnTarget { takeProfitPct: number; stopLossPct: number }

export async function emergencyStopBot(
  db: DatabaseSync,
  botId: number,
  userId: number,
  mode: EmergencyStopMode = "now",
): Promise<{ closedPosition: EmergencyClose | null; closeOnTarget: CloseOnTarget | null }> {
  ensureEntitlementSchema(db);
  ensureEngineTable(db);
  ensureBotEmergencyStopColumn(db);
  ensureBotTpSlColumns(db);
  ensureTransactionSides(db);
  const bot = db.prepare(
    "SELECT id, user_id, environment, status, pair, strategy, capital_idr, risk, pnl_idr, emergency_stopped, emergency_exit_only, close_on_target, close_target_tp_pct, close_target_sl_pct, take_profit_pct, stop_loss_pct FROM bots WHERE id = ? AND user_id = ?",
  ).get(botId, userId) as BotRow | undefined;
  if (!bot) throw new EmergencyStopError(404, "Bot tidak ditemukan");
  const position = db.prepare(
    "SELECT id, quantity, entry_price, side, opened_at FROM positions WHERE bot_id = ? AND status = 'open' AND quantity > 0 ORDER BY id DESC LIMIT 1",
  ).get(bot.id) as { id: number; quantity: number; entry_price: number; side: string; opened_at: string } | undefined;

  if (!position) {
    db.prepare("UPDATE bots SET emergency_stopped = 1, emergency_exit_only = 0, close_on_target = 0, status = 'jeda', updated_at = ? WHERE id = ? AND user_id = ?")
      .run(nowIso(), bot.id, userId);
    audit(db, "bot.emergency_stop", JSON.stringify({ id: bot.id, pair: bot.pair, closedPosition: null, mode }), userId);
    createNotification(db, {
      userId, kind: "stop", botId: bot.id, pair: bot.pair,
      title: `Bot ${bot.pair} stop darurat`,
      body: "Tidak ada posisi terbuka; bot dikunci sampai diaktifkan lagi.",
    });
    return { closedPosition: null, closeOnTarget: null };
  }

  if (mode === "target") {
    // Bekukan TP/SL yang berlaku sekarang (profil aset dari
    // volatilitas terukur bot ini). Bot jeda untuk posisi baru,
    // engine tetap memantau exit saja sampai target tersentuh,
    // lalu bot stop terkunci + kartu berwarna stop.
    const state = loadState(db, bot);
    const volatilityPct = computeIndicators(state.history)?.volatilityPct ?? null;
    const strategy = (["scalping", "dca", "grid"].includes(bot.strategy) ? bot.strategy : "scalping") as StrategyKind;
    const profile = assetProfile(strategy, bot.risk, volatilityPct, EVAL_INTERVAL_MS);
    const closeOnTarget = botTpSl(bot, profile);
    db.prepare(
      `UPDATE bots SET emergency_stopped = 0, close_on_target = 1,
         close_target_tp_pct = ?, close_target_sl_pct = ?, status = 'jeda', updated_at = ?
       WHERE id = ? AND user_id = ?`,
    ).run(closeOnTarget.takeProfitPct, closeOnTarget.stopLossPct, nowIso(), bot.id, userId);
    audit(db, "bot.emergency_stop_target", JSON.stringify({ id: bot.id, pair: bot.pair, mode, closeOnTarget }), userId);
    return { closedPosition: null, closeOnTarget };
  }

  return {
    closedPosition: await closePositionInternal(db, bot, position, userId, 100, true),
    closeOnTarget: null,
  };
}

type OpenPositionRow = {
  id: number; quantity: number; entry_price: number; side: string; opened_at: string;
};

/**
 * Tutup posisi (sebagian/penuh) pada harga realtime dengan fee/
 * spread/slippage paper atau rekonsiliasi testnet.
 * Jalur testnet SAMA dengan engine: cek pending/duplikat dulu,
 * simpan intent pending (client_order_id + intent_json), persist
 * snapshot, BARU kirim ke Binance. Unknown tidak diulang dan
 * direkonsiliasi tick berikut lewat origClientOrderId; catatan
 * unknown/audit dipersist (atau digabung server/worker ke snapshot
 * terbaru bila simpan akhir konflik).
 * - emergency=true: order testnet gagal pasti -> tutup paper
 *   berlabel paper-testnet-failed/testnet_failed (status jelas).
 *   Partial-fill sisa > 0: bot exit-only sampai flat, belum
 *   terkunci penuh. Flat: bot terkunci.
 * - emergency=false (manual): order testnet gagal -> error 502,
 *   posisi TIDAK berubah dan tidak dialihkan ke paper diam-diam.
 * Fill testnet parsial hanya menutup qty tereksekusi; sisa posisi
 * tetap terbuka (remainingQuantity > 0).
 */
async function closePositionInternal(
  db: DatabaseSync,
  bot: BotRow,
  position: OpenPositionRow,
  userId: number,
  pct: number,
  emergency: boolean,
): Promise<EmergencyClose> {
  ensureExecutionColumns(db);
  ensureBotEmergencyStopColumn(db);
  const direction: Direction = position.side === "SHORT" ? "short" : "long";
  const testnet = direction === "long" ? resolveCredentials(db, userId) : null;
  const isTestnetOrder = Boolean(testnet);
  const priceResult = await getMarketPrice(bot.pair, { hasTestnetKey: isTestnetOrder });
  const { price } = priceResult;
  const priceAgeMs = Date.now() - Date.parse(priceResult.ts);
  const fx = price !== null ? await getUsdIdrRate() : null;
  if (price === null || !fx || !Number.isFinite(priceAgeMs) || priceAgeMs > MAX_PRICE_AGE_MS) {
    throw new EmergencyStopError(
      503,
      `Harga realtime ${bot.pair} belum tersedia, jadi posisi belum ditutup${emergency ? " dan bot belum di-stop darurat" : ""}. Coba lagi sebentar, atau batalkan.`,
    );
  }
  const priceIdr = price * fx.rate;
  const requestedQty = position.quantity * (pct / 100);
  const orderSide = direction === "long" ? "SELL" : "BUY";
  const stateBefore = loadState(db, bot);
  const volatilityPct = computeIndicators(stateBefore.history)?.volatilityPct ?? null;
  const strategy = (["scalping", "dca", "grid"].includes(bot.strategy)
    ? bot.strategy
    : "scalping") as StrategyKind;
  const exitLevels = botTpSl(bot, assetProfile(strategy, bot.risk, volatilityPct, EVAL_INTERVAL_MS));
  const wasExitOnly = Boolean(bot.emergency_exit_only);

  // Cek duplikat/pending SEBELUM order apa pun: intent penutupan
  // siklus posisi ini yang masih pending/unknown (mis. endpoint
  // diulang setelah konflik snapshot, atau hasil Binance belum
  // diketahui) memblokir pengiriman kedua; rekonsiliasi yang
  // menyelesaikan, bukan order ulang.
  const cyclePrefix = `${emergency ? "emergency" : "manual"}-close:${position.id}:${position.opened_at}:`;
  const anyClosePrefix = ["emergency-close:", "manual-close:"].map(
    (p) => `${p}${position.id}:${position.opened_at}:`,
  );
  const priorCloses = db.prepare(
    `SELECT idempotency_key, status, applied_at, source, created_at,
            COALESCE(reconcile_open, 0) AS reconcile_open FROM orders
     WHERE bot_id = ? AND (idempotency_key LIKE ? OR idempotency_key LIKE ?)
     ORDER BY id`,
  ).all(bot.id, `${anyClosePrefix[0]}%`, `${anyClosePrefix[1]}%`) as
    { idempotency_key: string; status: string; applied_at: string | null; source: string; created_at: string; reconcile_open: number }[];
  // Klaim paper basi (proses berhenti sebelum fill) kedaluwarsa:
  // paper tidak punya order eksternal untuk direkonsiliasi.
  for (const prior of priorCloses) {
    if (prior.status === "pending" && prior.source === "paper"
      && Date.now() - Date.parse(prior.created_at) > 120_000) {
      updateOrderOutcome(db, prior.idempotency_key, "failed", null,
        "Klaim penutupan paper basi (proses berhenti sebelum fill); percobaan berikutnya diizinkan.", null, false);
      prior.status = "failed";
    }
  }
  const pendingClose = priorCloses.find(
    (r) => ((r.status === "pending" || r.status === "unknown") && !r.applied_at)
      || r.reconcile_open === 1,
  );
  if (pendingClose) {
    throw new EmergencyStopError(
      409,
      `Order penutupan ${bot.pair} sebelumnya masih ${pendingClose.status} dan sedang direkonsiliasi ke Binance Testnet. Order tidak dikirim ulang; periksa status terakhir sebentar lagi.`,
    );
  }
  // Juga blokir bila ada intent testnet lain bot ini yang belum
  // tuntas (mis. order engine) agar qty posisi tidak berubah di
  // tengah penutupan.
  const otherPending = db.prepare(
    `SELECT idempotency_key FROM orders
     WHERE bot_id = ? AND source = 'testnet'
       AND (status IN ('pending','unknown') OR COALESCE(reconcile_open, 0) = 1)
       AND client_order_id IS NOT NULL AND intent_json IS NOT NULL
     ORDER BY id LIMIT 1`,
  ).get(bot.id) as { idempotency_key: string } | undefined;
  if (otherPending) {
    throw new EmergencyStopError(
      409,
      `Masih ada order testnet ${bot.pair} yang belum tuntas direkonsiliasi. Penutupan tidak dikirim ulang; periksa status terakhir sebentar lagi.`,
    );
  }
  // Identitas unik per percobaan dalam siklus posisi ini: percobaan
  // setelah failed/partial-fill mendapat kunci + clientOrderId baru,
  // bukan menabrak baris lama setelah order terkirim.
  const attemptSeq = priorCloses.filter((r) =>
    r.idempotency_key.startsWith(cyclePrefix),
  ).length + 1;
  const closeKey = `${cyclePrefix}${pct}:${requestedQty}:${attemptSeq}`;
  const clientOrderId = deterministicClientOrderId(closeKey);
  const txSide = direction === "long" ? "SELL" : "COVER";
  const intent: OrderIntent = {
    side: orderSide, direction, isOpen: false, requestedQty,
    orderAmountIdr: requestedQty * priceIdr,
    referencePriceIdr: priceIdr, referencePriceUsdt: price, rate: fx.rate,
    txSide, strategy, closeOnTarget: wasExitOnly,
    stopLossTriggered: false,
    partial: pct < 100,
    origin: emergency ? "emergency" : "manual",
    positionId: position.id,
    positionOpenedAt: position.opened_at,
    emergency,
    emergencyExitOnly: wasExitOnly,
    exitTpPct: bot.close_target_tp_pct ?? exitLevels.takeProfitPct,
    exitSlPct: bot.close_target_sl_pct ?? exitLevels.stopLossPct,
    manualPct: pct,
    exitKind: "other",
    createdAtMs: Date.now(),
  };
  // Klaim intent atomik untuk paper juga + persist snapshot sebelum
  // fill/order: konflik akhir tidak menghilangkan klaim dan tidak
  // menggandakan penutupan.
  if (!insertPendingOrder(db, bot, closeKey, clientOrderId, intent, isTestnetOrder ? "testnet" : "paper")) {
    throw new EmergencyStopError(
      409,
      `Penutupan posisi ${bot.pair} sudah pernah dicatat. Order tidak dikirim ulang; periksa status terakhirnya.`,
    );
  }
  if (!(await persistSnapshotNow(db))) {
    updateOrderOutcome(db, closeKey, "failed", null,
      isTestnetOrder
        ? "Konflik snapshot sebelum order penutupan dikirim; order dibatalkan sebelum Binance."
        : "Konflik snapshot sebelum fill penutupan paper; penutupan dibatalkan.", null, false);
    throw new EmergencyStopError(
      409,
      "Data berubah bersamaan sebelum order penutupan dikirim, jadi order dibatalkan sebelum Binance. Coba lagi sebentar.",
    );
  }
  if (isTestnetOrder) markExternalOrderAttempted(closeKey);
  const executed = await executeOrder({
    bot, side: orderSide, direction, isOpen: false,
    clientOrderId: isTestnetOrder ? clientOrderId : undefined,
    requestedQty,
    orderAmountIdr: requestedQty * priceIdr,
    referencePriceIdr: priceIdr,
    rate: fx.rate,
    volatilityPct: volatilityPerTickPct(volatilityPct, EVAL_INTERVAL_MS),
    testnet,
    allowPaperFallbackOnTestnetFailure: emergency,
  });
  if ("unknown" in executed) {
    updateOrderOutcome(db, closeKey, "unknown", null, executed.unknown, null, false);
    const detail = `${orderSide} ${bot.pair}: ${executed.unknown} Posisi tidak dialihkan ke paper dan order tidak diulang; direkonsiliasi lewat origClientOrderId.`;
    audit(db, "testnet_order_unknown", detail, userId);
    recordExternalOrderOutcome({
      idempotencyKey: closeKey, status: "unknown",
      failureReason: executed.unknown,
      auditAction: "testnet_order_unknown", auditDetail: detail, userId,
    });
    createNotification(db, {
      userId, kind: "error", botId: bot.id, pair: bot.pair,
      title: `Status penutupan ${bot.pair} belum diketahui`,
      body: "Order penutupan tidak diulang. Statusnya direkonsiliasi otomatis tick berikut; posisi belum dianggap tertutup.",
    });
    // Persist catatan unknown/audit sekarang; bila konflik, server/
    // worker menggabungkannya ke snapshot terbaru (outcome di atas)
    // dan intent pending yang sudah terpersist tetap direkonsiliasi.
    await persistSnapshotNow(db).catch(() => false);
    throw new EmergencyStopError(
      503,
      "Status order penutupan di Binance Testnet belum diketahui (timeout/jaringan). Posisi tidak dialihkan ke paper dan order tidak diulang otomatis; statusnya direkonsiliasi otomatis, periksa status terakhir sebelum mencoba lagi.",
    );
  }
  if ("failure" in executed) {
    updateOrderOutcome(db, closeKey, "failed", null,
      executed.failure, executed.exchangeStatus, false);
    const detail = `${orderSide} ${bot.pair}: ${executed.failure} — tutup ${emergency ? "darurat" : "manual"} dibatalkan, posisi tidak berubah`;
    audit(db, "testnet_order_failed", detail, userId);
    recordExternalOrderOutcome({
      idempotencyKey: closeKey, status: "failed",
      failureReason: executed.failure,
      auditAction: "testnet_order_failed", auditDetail: detail, userId,
    });
    await persistSnapshotNow(db).catch(() => false);
    throw new EmergencyStopError(
      502,
      `Order testnet gagal (${executed.failure}). Posisi tidak ditutup dan tidak dialihkan ke paper.`,
    );
  }
  const fill = executed.fill;
  const realizedDelta = direction === "long"
    ? fill.closeNetProceedsIdr - position.entry_price * fill.qty
    : position.entry_price * fill.qty + fill.closeNetProceedsIdr;
  const remainingQty = Math.max(0, position.quantity - fill.qty);
  const flat = remainingQty <= 1e-12;
  const closedPosition: EmergencyClose = {
    direction,
    quantity: fill.qty,
    entryPriceIdr: Math.round(position.entry_price),
    closePriceIdr: Math.round(fill.execPriceIdr),
    realizedPnlIdr: Math.round(realizedDelta),
    orderSource: fill.source,
    feeIdr: fill.feeIdr === null ? null : Math.round(fill.feeIdr),
    orderStatus: fill.orderStatus,
    remainingQuantity: flat ? 0 : remainingQty,
    testnetFailure: fill.failureReason,
    exitOnly: Boolean(emergency && !flat),
    emergencyStopped: Boolean((emergency || wasExitOnly) && flat),
  };
  const reason = emergency
    ? flat
      ? "Stop darurat: posisi ditutup otomatis"
      : "Stop darurat: posisi terisi sebagian, sisa exit-only sampai flat"
    : `Tutup manual ${pct}% posisi`;

  db.exec("BEGIN");
  try {
    const current = db.prepare(
      "SELECT quantity, entry_price, side FROM positions WHERE id = ? AND bot_id = ? AND status = 'open'",
    ).get(position.id, bot.id) as { quantity: number; entry_price: number; side: string } | undefined;
    if (!current || current.quantity !== position.quantity || current.entry_price !== position.entry_price || current.side !== position.side) {
      throw new EmergencyStopError(409, `Status transaksi ${bot.pair} baru saja berubah. Periksa status terakhirnya, lalu pilih lagi lanjut atau batal.`);
    }
    updateOrderOutcome(
      db, closeKey,
      fill.orderStatus === "partially_filled" ? "partially_filled" : "filled",
      fill, null, null, true,
    );
    insertTransactionRow(db, bot, txSide, realizedDelta, fill, priceIdr);
    if (!flat) {
      db.prepare("UPDATE positions SET quantity = ? WHERE id = ?").run(remainingQty, position.id);
    } else {
      db.prepare(
        "UPDATE positions SET quantity = 0, entry_price = 0, status = 'closed', closed_at = ? WHERE id = ?",
      ).run(nowIso(), position.id);
    }

    const realizedTotal = (db.prepare(
      `SELECT COALESCE(SUM(amount_idr), 0) AS total FROM transactions
       WHERE bot_id = ? AND side IN ('SELL','STOP_LOSS','COVER','COVER_STOP_LOSS')`,
    ).get(bot.id) as { total: number }).total;
    const stateRow = db.prepare("SELECT realized_pnl_idr FROM engine_state WHERE bot_id = ?").get(bot.id) as
      { realized_pnl_idr: number } | undefined;
    // Tranche sisa: kurangi proporsional (tutup manual/emergency
    // bukan exit per tranche) agar level = jumlah tranche nyata;
    // puncak trailing di-rebase ke Profit/Loss kini sisa posisi; cooldown
    // waktu mencegah entry/add langsung setelah tutup manual.
    const keepRatio = flat || position.quantity <= 0 ? 0 : remainingQty / position.quantity;
    const remainingTranches = flat
      ? []
      : stateBefore.tranches
          .map((t) => ({ ...t, qty: t.qty * keepRatio }))
          .filter((t) => t.qty > 1e-12);
    const rawNowPct = position.entry_price > 0
      ? ((priceIdr - position.entry_price) / position.entry_price) * 100
      : 0;
    const peakRebasePct = flat ? 0 : direction === "long" ? rawNowPct : -rawNowPct;
    const cooldownUntilIso = new Date(
      Date.now() + COOLDOWN_AFTER_TAKE_PROFIT_MS,
    ).toISOString();
    if (stateRow) {
      db.prepare(
        `UPDATE engine_state SET realized_pnl_idr = ?,
           state_version = state_version + 1,
           peak_pnl_pct = ?,
           position_level = ?,
           tranches_json = ?,
           cooldown_until_at = ?,
           partial_tp_done = CASE WHEN ? THEN 0 ELSE partial_tp_done END,
           updated_at = ? WHERE bot_id = ?`,
      ).run(
        stateRow.realized_pnl_idr + realizedDelta,
        peakRebasePct,
        flat ? 0 : Math.max(1, remainingTranches.length),
        JSON.stringify(remainingTranches),
        cooldownUntilIso,
        flat ? 1 : 0, nowIso(), bot.id,
      );
    } else {
      db.prepare(
        `INSERT INTO engine_state (bot_id, history_json, realized_pnl_idr, tick_count, last_trade_tick, peak_pnl_pct, state_version, updated_at)
         VALUES (?, '[]', ?, 0, -100, 0, 1, ?)`,
      ).run(bot.id, realizedTotal, nowIso());
    }
    const unrealizedRemaining = flat
      ? 0
      : (direction === "long" ? priceIdr - position.entry_price : position.entry_price - priceIdr) * remainingQty;
    const pnlTotal = realizedTotal + unrealizedRemaining;
    const pnlPct = bot.capital_idr > 0 ? (pnlTotal / bot.capital_idr) * 100 : 0;
    if (emergency && !flat) {
      // Partial-fill: JANGAN kunci penuh. Sisa exit-only (TP/SL beku
      // + trailing/sinyal tutup engine) sampai flat.
      db.prepare(
        `UPDATE bots SET emergency_stopped = 0, emergency_exit_only = 1,
           close_on_target = 1, close_target_tp_pct = ?, close_target_sl_pct = ?,
           status = 'jeda', pnl_idr = ?, pnl_pct = ?, updated_at = ?
         WHERE id = ? AND user_id = ?`,
      ).run(intent.exitTpPct ?? null, intent.exitSlPct ?? null,
        Math.round(pnlTotal), roundToDecimals(pnlPct, 4), nowIso(), bot.id, userId);
    } else if ((emergency || wasExitOnly) && flat) {
      db.prepare(
        "UPDATE bots SET emergency_stopped = 1, emergency_exit_only = 0, close_on_target = 0, status = 'jeda', pnl_idr = ?, pnl_pct = ?, updated_at = ? WHERE id = ? AND user_id = ?",
      ).run(Math.round(pnlTotal), roundToDecimals(pnlPct, 4), nowIso(), bot.id, userId);
    } else {
      db.prepare(
        "UPDATE bots SET pnl_idr = ?, pnl_pct = ?, updated_at = ? WHERE id = ? AND user_id = ?",
      ).run(Math.round(pnlTotal), roundToDecimals(pnlPct, 4), nowIso(), bot.id, userId);
    }
    if (fill.failureReason) {
      audit(db, "testnet_order_failed", `${orderSide} ${bot.pair}: ${fill.failureReason} — penutupan stop darurat paper berlabel paper-testnet-failed`, userId);
    }
    audit(db, orderSide.toLowerCase(),
      `${txSide} ${bot.pair} qty ${fill.qty} @ Rp${closedPosition.closePriceIdr.toLocaleString("id-ID")} (${fill.source}/${fill.orderStatus}) — ${reason}`,
      userId);
    auditDecision(db, bot, direction === "long" ? "sell" : "buy", {
      side: txSide, direction, intent: "close", qty: fill.qty,
      price, priceIdr: closedPosition.closePriceIdr,
      referencePriceIdr: Math.round(priceIdr),
      feeIdr: closedPosition.feeIdr,
      executionCostIdr: Math.round(fill.executionCostIdr),
      orderSource: fill.source, orderStatus: fill.orderStatus,
      exchangeStatus: fill.exchangeStatus,
      partial: pct < 100 || fill.orderStatus === "partially_filled",
      remainingQuantity: closedPosition.remainingQuantity,
      exitOnly: closedPosition.exitOnly,
      reason,
    });
    if (emergency) {
      audit(db, "bot.emergency_stop", JSON.stringify({ id: bot.id, pair: bot.pair, closedPosition }), userId);
      createNotification(db, {
        userId, kind: "stop", botId: bot.id, pair: bot.pair,
        title: flat ? `Bot ${bot.pair} stop darurat` : `Bot ${bot.pair} stop darurat sebagian`,
        body: flat
          ? `Posisi ditutup sekarang, hasil terealisasi Rp${Math.round(closedPosition.realizedPnlIdr).toLocaleString("id-ID")}. Bot terkunci sampai diaktifkan lagi.`
          : `Posisi terisi sebagian (hasil terealisasi Rp${Math.round(closedPosition.realizedPnlIdr).toLocaleString("id-ID")}), sisa ${remainingQty} ${bot.pair.split("/")[0]} masih terbuka dan dikawal exit-only (TP/SL/trailing) sampai flat. Bot belum terkunci penuh.`,
      });
    } else {
      audit(db, "bot.manual_close", JSON.stringify({ id: bot.id, pair: bot.pair, pct, closedPosition }), userId);
      if (wasExitOnly && flat) {
        audit(db, "bot.emergency_stop", JSON.stringify({ id: bot.id, pair: bot.pair, mode: "exit-only-flat-manual", closedPosition }), userId);
        createNotification(db, {
          userId, kind: "stop", botId: bot.id, pair: bot.pair,
          title: `Bot ${bot.pair} stop darurat (sisa tertutup)`,
          body: "Sisa posisi Stop Darurat sudah flat, bot kini terkunci sampai diaktifkan lagi.",
        });
      }
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return closedPosition;
}

/**
 * Tutup manual sebagian/penuh posisi bot (pct 1-100) tanpa mengunci
 * bot. Short paper, long paper/testnet terekonsiliasi; kegagalan
 * testnet membatalkan penutupan (502), bukan diam-diam paper.
 */
export async function manualCloseBotPosition(
  db: DatabaseSync,
  botId: number,
  userId: number,
  pct: number,
): Promise<{ closedPosition: EmergencyClose }> {
  ensureEntitlementSchema(db);
  ensureEngineTable(db);
  ensureBotEmergencyStopColumn(db);
  ensureBotTpSlColumns(db);
  ensureTransactionSides(db);
  ensureExecutionColumns(db);
  if (!Number.isFinite(pct) || pct <= 0 || pct > 100) {
    throw new EmergencyStopError(400, "pct tutup manual harus angka 1-100");
  }
  const bot = db.prepare(
    "SELECT id, user_id, environment, status, pair, strategy, capital_idr, risk, pnl_idr, emergency_stopped, emergency_exit_only, close_on_target, close_target_tp_pct, close_target_sl_pct, take_profit_pct, stop_loss_pct FROM bots WHERE id = ? AND user_id = ?",
  ).get(botId, userId) as BotRow | undefined;
  if (!bot) throw new EmergencyStopError(404, "Bot tidak ditemukan");
  const position = db.prepare(
    "SELECT id, quantity, entry_price, side, opened_at FROM positions WHERE bot_id = ? AND status = 'open' AND quantity > 0 ORDER BY id DESC LIMIT 1",
  ).get(bot.id) as OpenPositionRow | undefined;
  if (!position) throw new EmergencyStopError(409, `Bot ${bot.pair} tidak punya posisi terbuka untuk ditutup.`);
  return { closedPosition: await closePositionInternal(db, bot, position, userId, pct, false) };
}

/**
 * Klaim throttle tick dashboard secara atomik (satu statement
 * upsert bersyarat): dua request bersamaan tidak sama-sama lolos
 * read-then-write. Mengembalikan true hanya untuk pemenang klaim.
 * Di mode snapshot, CAS versi snapshot tetap pengaman antar-instance;
 * identitas keputusan berbasis state membuat tick yang lolos
 * bersamaan pun tidak order dobel.
 */
export function claimEngineTickThrottle(
  db: DatabaseSync,
  userId: number,
  nowMs: number,
  minIntervalMs: number,
): boolean {
  const result = db.prepare(
    `INSERT INTO settings (user_id, key, value) VALUES (?, 'lastEngineTickAt', ?)
     ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value
     WHERE CAST(settings.value AS INTEGER) <= ?`,
  ).run(userId, String(nowMs), nowMs - minIntervalMs);
  return Number(result.changes) > 0;
}

/**
 * Jalankan satu siklus engine. Tanpa userId: bot semua akun
 * (cron/worker), kill switch & kredensial per pemilik bot.
 * Dengan userId: hanya bot akun itu (pemicu dashboard).
 *
 * `source` menentukan gate worker 24 jam (default dashboard agar
 * pemanggil lama tidak berubah); `nowMs` untuk tes trial/entitlement.
 * Pause konsisten di semua sumber: bot jeda berposisi selalu dipilih
 * exit-only (entry berhenti, TP/SL/trailing/partial/reversal tetap
 * dikawal), sama seperti bot yang entry-nya terblokir gate. Hanya
 * stop global / Stop Darurat terkunci yang membekukan exit otomatis.
 * `bucketMs` lama diterima demi kompatibilitas pemanggil tetapi tidak
 * lagi dipakai: identitas keputusan berbasis versi state.
 * `fence` (worker) dicek tepat sebelum order dikirim.
 */
export async function runEngineTick(
  db: DatabaseSync,
  options: {
    /** @deprecated identitas keputusan kini berbasis versi state. */
    bucketMs?: number;
    userId?: number;
    source?: EngineSource;
    nowMs?: number;
    fence?: () => boolean | Promise<boolean>;
    /** Anggaran waktu tick (ms); bot belum mulai ditunda tick berikut. */
    budgetMs?: number;
    /** Paralel antar-akun (bot satu akun tetap sekuensial). */
    concurrency?: number;
  } = {},
): Promise<TickSummary> {
  ensureEntitlementSchema(db);
  ensureEngineTable(db);
  ensureOpsTables(db);
  ensureBotEmergencyStopColumn(db);
  ensureBotTpSlColumns(db);
  ensureTransactionSides(db);
  ensureExecutionColumns(db);
  ensureNotificationTables(db);
  const source: EngineSource =
    options.source === "worker" || options.source === "cron"
      ? options.source
      : "dashboard";
  const nowMs =
    typeof options.nowMs === "number" && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();
  const scopedKill =
    options.userId !== undefined ? killSwitchOn(db, options.userId) : false;
  const summary: TickSummary = {
    ok: true,
    killSwitch: scopedKill,
    mode: "paper",
    botsChecked: 0,
    orders: 0,
    holds: 0,
    rejected: 0,
    source,
    entryBlocked: 0,
    exitOnlyBots: 0,
    deferredBots: 0,
    ts: nowIso(),
  };
  if (scopedKill) {
    // Trading tetap berhenti (guard di processBot setelah
    // rekonsiliasi), tetapi order pending/unknown yang sudah terlanjur
    // terkirim tetap direkonsiliasi agar posisi+riwayat tidak yatim.
    audit(db, "kill_switch", "kill switch aktif, trading dilewati; rekonsiliasi pending tetap jalan", options.userId);
  }
  const candidateWhere = `(
      (status = 'aktif' AND COALESCE(emergency_stopped, 0) = 0)
      OR COALESCE(close_on_target, 0) = 1
      OR COALESCE(emergency_exit_only, 0) = 1
      OR (status = 'jeda' AND COALESCE(emergency_stopped, 0) = 0
          AND EXISTS (SELECT 1 FROM positions p
                      WHERE p.bot_id = bots.id AND p.status = 'open'
                        AND p.quantity > 0))
      OR EXISTS (SELECT 1 FROM orders o
                 WHERE o.bot_id = bots.id AND o.source = 'testnet'
                   AND (o.status IN ('pending','unknown') OR COALESCE(o.reconcile_open, 0) = 1)
                   AND o.client_order_id IS NOT NULL
                   AND o.intent_json IS NOT NULL)
    )`;
  const bots = (
    options.userId !== undefined
      ? db
          .prepare(
            `SELECT id, user_id, environment, status, pair, strategy, capital_idr, risk, pnl_idr, emergency_stopped, emergency_exit_only, close_on_target, close_target_tp_pct, close_target_sl_pct, take_profit_pct, stop_loss_pct,
             EXISTS (SELECT 1 FROM orders o WHERE o.bot_id = bots.id AND o.source = 'testnet'
                     AND (o.status IN ('pending','unknown') OR COALESCE(o.reconcile_open, 0) = 1)
                     AND o.client_order_id IS NOT NULL AND o.intent_json IS NOT NULL) AS has_pending_order
             FROM bots WHERE ${candidateWhere} AND user_id = ? ORDER BY id`,
          )
          .all(options.userId)
      : db
          .prepare(
            `SELECT id, user_id, environment, status, pair, strategy, capital_idr, risk, pnl_idr, emergency_stopped, emergency_exit_only, close_on_target, close_target_tp_pct, close_target_sl_pct, take_profit_pct, stop_loss_pct,
             EXISTS (SELECT 1 FROM orders o WHERE o.bot_id = bots.id AND o.source = 'testnet'
                     AND (o.status IN ('pending','unknown') OR COALESCE(o.reconcile_open, 0) = 1)
                     AND o.client_order_id IS NOT NULL AND o.intent_json IS NOT NULL) AS has_pending_order
             FROM bots WHERE ${candidateWhere} ORDER BY id`,
          )
          .all()
  ) as unknown as BotRow[];
  // Entitlement + peringkat bot per environment, sekali per akun/tick.
  const entitlementByUser = new Map<number, AccountEntitlement>();
  const entitlementFor = (userId: number): AccountEntitlement => {
    let ent = entitlementByUser.get(userId);
    if (!ent) {
      ent = accountEntitlement(db, userId, nowMs);
      entitlementByUser.set(userId, ent);
    }
    return ent;
  };
  const rankByBot = new Map<number, number>();
  {
    const counters = new Map<string, number>();
    const all = db
      .prepare("SELECT id, user_id, environment FROM bots ORDER BY id")
      .all() as { id: number; user_id: number; environment: string | null }[];
    for (const row of all) {
      const env = normalizeBotEnvironment(row.environment);
      const key = `${row.user_id}:${env}`;
      const rank = (counters.get(key) ?? 0) + 1;
      counters.set(key, rank);
      rankByBot.set(row.id, rank);
    }
  }
  // Kredensial per pemilik bot, dibaca sekali per akun per tick.
  const credentialsByUser = new Map<number, ResolvedCredentials>();
  const budgetMs = options.budgetMs
    ?? (source === "cron" ? 20_000 : Number.POSITIVE_INFINITY);
  const deadlineMs = Date.now() + budgetMs;
  const lockOwner = `tick:${process.pid}:${Math.random().toString(36).slice(2, 10)}`;
  const processOne = async (bot: BotRow): Promise<void> => {
    if (killSwitchOn(db, bot.user_id) && !bot.has_pending_order) return;
    if (Date.now() >= deadlineMs) {
      // Anggaran habis sebelum bot ini mulai: tunda utuh ke tick
      // berikut, jangan mulai order yang tidak sempat tuntas.
      summary.deferredBots += 1;
      return;
    }
    const entitlement = entitlementFor(bot.user_id);
    const gate = entryGateBlock({
      entitlement,
      environment: normalizeBotEnvironment(bot.environment),
      source,
      botRankInEnvironment: rankByBot.get(bot.id) ?? 1,
    });
    summary.botsChecked += 1;
    if (gate || bot.emergency_exit_only || bot.status === "jeda") summary.exitOnlyBots += 1;
    if (!credentialsByUser.has(bot.user_id)) {
      credentialsByUser.set(bot.user_id, resolveCredentialsDetailed(db, bot.user_id));
    }
    const resolved = credentialsByUser.get(bot.user_id)!;
    const testnet = resolved.testnet;
    if (testnet) summary.mode = "testnet";
    if (!acquireBotTickLock(db, bot.id, lockOwner)) {
      summary.holds += 1;
      auditDecision(db, bot, "hold", {
        price: null,
        reason: "bot sedang di-tick proses lain (kunci per bot); tick ini dilewati tanpa order",
      });
      return;
    }
    try {
      await processBot(db, bot, testnet, summary, {
        source,
        nowMs,
        nowMsInjected: typeof options.nowMs === "number" && Number.isFinite(options.nowMs),
        entitlement,
        botRankInEnvironment: rankByBot.get(bot.id) ?? 1,
        fence: options.fence,
        credentialProblem: resolved.problem,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "error";
      audit(db, "engine_error", `bot ${bot.id}: ${message}`, bot.user_id);
      recordOpsEvent(db, {
        kind: "engine_error", severity: "warning", source: bot.pair,
        userId: bot.user_id,
        message: `Engine bot ${bot.pair} error: ${message.slice(0, 240)}`,
        dedupeKey: `engine_error:${bot.id}`,
      });
      createNotification(db, {
        userId: bot.user_id, kind: "error", botId: bot.id, pair: bot.pair,
        title: `Bot ${bot.pair} error`,
        body: message.slice(0, 240),
        dedupeKey: `engine_error:${bot.id}:${hourBucket()}`,
      });
    } finally {
      releaseBotTickLock(db, bot.id, lockOwner);
    }
  };
  // Paralel terbatas antar-akun; bot satu akun sekuensial agar cap
  // portofolio/eksposur tidak dilombakan entry bersamaan. Klaim
  // idempotency + kunci per bot menjaga order dobel.
  const botsByUser = new Map<number, BotRow[]>();
  for (const bot of bots) {
    const group = botsByUser.get(bot.user_id) ?? [];
    group.push(bot);
    botsByUser.set(bot.user_id, group);
  }
  const groups = [...botsByUser.values()];
  const concurrency = Math.max(1, Math.min(8, Math.floor(options.concurrency ?? 4) || 4));
  let nextGroup = 0;
  await Promise.all(Array.from(
    { length: Math.min(concurrency, groups.length) },
    async () => {
      while (nextGroup < groups.length) {
        const group = groups[nextGroup++];
        for (const bot of group) await processOne(bot);
      }
    },
  ));
  // Mode tick ter-scope mengikuti kredensial akun itu walau tak ada bot aktif.
  if (options.userId !== undefined && summary.mode === "paper") {
    if (resolveCredentials(db, options.userId)) summary.mode = "testnet";
  }
  await processPushOutbox(db).catch(() => undefined);
  return summary;
}
