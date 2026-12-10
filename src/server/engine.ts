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
import { persistSnapshotNow } from "./store.js";
import { resolveTestnetCredentials } from "../shared/credentials.js";
import { assetProfile, computeIndicators, decide, type Direction, type StrategyKind } from "../shared/strategy.js";
import { riskPreset, validatePortfolioRisk, validateRisk } from "../shared/risk.js";
import { paperFill, reconcileTestnetOrder } from "../shared/execution.js";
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
      const state = db.prepare("SELECT history_json FROM engine_state WHERE bot_id = ?").get(row.id) as { history_json: string } | undefined;
      const history = state ? JSON.parse(state.history_json) as unknown : null;
      if (Array.isArray(history)) {
        volatilityPct = computeIndicators(history.filter((v): v is number => typeof v === "number" && v > 0))?.volatilityPct ?? null;
      }
    } catch { /* tanpa riwayat: profil dasar strategi+risiko */ }
    const strategy = (["scalping", "dca", "grid"].includes(row.strategy) ? row.strategy : "scalping") as StrategyKind;
    const profile = assetProfile(strategy, row.risk, volatilityPct);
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
  history: number[];
  realizedPnlIdr: number;
  qty: number;
  avgPriceIdr: number;
  direction: Direction;
  tickCount: number;
  lastTradeTick: number;
  peakPnlPct: number;
  /** Level grid terisi posisi kini (0 = tanpa posisi). */
  level: number;
  partialTpDone: boolean;
  lastDcaAtMs: number | null;
}

function loadState(db: DatabaseSync, bot: BotRow): BotState {
  ensureEngineTable(db);
  const row = db
    .prepare("SELECT history_json, realized_pnl_idr, tick_count, last_trade_tick, peak_pnl_pct, position_level, partial_tp_done, last_dca_at FROM engine_state WHERE bot_id = ?")
    .get(bot.id) as { history_json: string; realized_pnl_idr: number; tick_count: number; last_trade_tick: number; peak_pnl_pct: number; position_level: number; partial_tp_done: number; last_dca_at: string | null } | undefined;
  let history: number[] = [];
  if (row) {
    try {
      const parsed = JSON.parse(row.history_json) as unknown;
      if (Array.isArray(parsed)) {
        history = parsed.filter(
          (h): h is number => typeof h === "number" && Number.isFinite(h) && h > 0,
        );
      }
    } catch {
      history = [];
    }
  }
  const position = db
    .prepare(
      "SELECT quantity, entry_price, side FROM positions WHERE bot_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1",
    )
    .get(bot.id) as { quantity: number; entry_price: number; side: string } | undefined;
  return {
    history,
    realizedPnlIdr: row?.realized_pnl_idr ?? bot.pnl_idr,
    qty: position?.quantity ?? 0,
    avgPriceIdr: position?.entry_price ?? 0,
    direction: position?.side === "SHORT" ? "short" : "long",
    tickCount: row?.tick_count ?? 0,
    lastTradeTick: row?.last_trade_tick ?? -100,
    peakPnlPct: row?.peak_pnl_pct ?? 0,
    level: position && position.quantity > 0 ? Math.max(1, row?.position_level ?? 1) : 0,
    partialTpDone: Boolean(row?.partial_tp_done),
    lastDcaAtMs: row?.last_dca_at ? Date.parse(row.last_dca_at) || null : null,
  };
}

function saveState(db: DatabaseSync, botId: number, state: BotState): void {
  db.prepare(
    `INSERT INTO engine_state (bot_id, history_json, realized_pnl_idr, tick_count, last_trade_tick, peak_pnl_pct, position_level, partial_tp_done, last_dca_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(bot_id) DO UPDATE SET
       history_json = excluded.history_json,
       realized_pnl_idr = excluded.realized_pnl_idr,
       tick_count = excluded.tick_count,
       last_trade_tick = excluded.last_trade_tick,
       peak_pnl_pct = excluded.peak_pnl_pct,
       position_level = excluded.position_level,
       partial_tp_done = excluded.partial_tp_done,
       last_dca_at = excluded.last_dca_at,
       updated_at = excluded.updated_at`,
  ).run(
    botId,
    JSON.stringify(state.history.slice(-100)),
    state.realizedPnlIdr,
    state.tickCount,
    state.lastTradeTick,
    state.peakPnlPct,
    state.level,
    state.partialTpDone ? 1 : 0,
    state.lastDcaAtMs !== null ? new Date(state.lastDcaAtMs).toISOString() : null,
    nowIso(),
  );
}

function persistPosition(db: DatabaseSync, bot: BotRow, state: BotState): void {
  const existing = db
    .prepare("SELECT id FROM positions WHERE bot_id = ? ORDER BY id DESC LIMIT 1")
    .get(bot.id) as { id: number } | undefined;
  const status = state.qty > 0 ? "open" : "closed";
  if (existing) {
    db.prepare(
      `UPDATE positions SET pair = ?, side = ?, quantity = ?, entry_price = ?, status = ?,
         closed_at = ? WHERE id = ?`,
    ).run(
      bot.pair,
      state.direction.toUpperCase(),
      state.qty,
      state.avgPriceIdr,
      status,
      status === "closed" ? nowIso() : null,
      existing.id,
    );
  } else if (state.qty > 0) {
    db.prepare(
      `INSERT INTO positions (bot_id, pair, side, quantity, entry_price, status, opened_at)
       VALUES (?, ?, ?, ?, ?, 'open', ?)`,
    ).run(bot.id, bot.pair, state.direction.toUpperCase(), state.qty, state.avgPriceIdr, nowIso());
  }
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

function resolveCredentials(
  db: DatabaseSync,
  userId: number,
): { credentials: TestnetCredentials; source: "settings" | "env" } | null {
  try {
    return resolveTestnetCredentials(db, userId, isLegacyOwner(db, userId));
  } catch {
    // Kredensial tersimpan tidak bisa didekripsi: fallback paper,
    // jangan bocorkan detail. Pengguna bisa hapus+simpan ulang key.
    return null;
  }
}


// --- Risiko portofolio akun -------------------------------------------------
// Ekuitas = saldo disetor + Profit/Loss terealisasi; eksposur = nilai pokok
// semua posisi terbuka akun; hari = Asia/Jakarta. Skema lama tanpa
// kolom balance_idr (tes) -> null, pemeriksaan portofolio dilewati.
interface PortfolioSnapshot {
  equityIdr: number;
  exposureIdr: number;
  dailyRealizedPnlIdr: number;
  tradesToday: number;
  consecutiveLosses: number;
  circuitBreakerUntilMs: number | null;
}

const JAKARTA_OFFSET_MS = 7 * 3_600_000;
function jakartaMidnightUtcMs(nowMs: number): number {
  const shifted = new Date(nowMs + JAKARTA_OFFSET_MS);
  return Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) - JAKARTA_OFFSET_MS;
}

function portfolioSnapshot(db: DatabaseSync, userId: number, nowMs: number): PortfolioSnapshot | null {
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
  const exposure = (db.prepare(
    `SELECT COALESCE(SUM(p.quantity * p.entry_price), 0) AS total
     FROM positions p JOIN bots b ON b.id = p.bot_id
     WHERE b.user_id = ? AND p.status = 'open' AND p.quantity > 0`,
  ).get(userId) as { total: number }).total;
  const recentClosed = db.prepare(
    `SELECT amount_idr, created_at FROM transactions
     WHERE user_id = ? AND side IN (${closedSides}) ORDER BY created_at DESC, id DESC LIMIT 20`,
  ).all(userId) as { amount_idr: number; created_at: string }[];
  let consecutiveLosses = 0;
  for (const tx of recentClosed) {
    if (tx.amount_idr < 0) consecutiveLosses += 1;
    else break;
  }
  // Circuit breaker: jeda 60 menit sejak rugi beruntun terakhir.
  const lastLossMs = consecutiveLosses > 0 ? Date.parse(recentClosed[0].created_at) : NaN;
  return {
    equityIdr: user.balance_idr + realized,
    exposureIdr: exposure,
    dailyRealizedPnlIdr: today.pnl,
    tradesToday: today.trades,
    consecutiveLosses,
    circuitBreakerUntilMs: Number.isFinite(lastLossMs) ? lastLossMs + 60 * 60_000 : null,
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
  | { unknown: string; exchangeStatus: null };

function fillFromTestnetResult(
  input: ExecuteInput,
  result: Awaited<ReturnType<typeof placeTestnetOrder>>,
): ExecuteResult {
    const rec = reconcileTestnetOrder(result, input.requestedQty);
    if (!rec.filled) {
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
      },
    };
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
}

function insertPendingOrder(
  db: DatabaseSync, bot: BotRow, idempotencyKey: string,
  clientOrderId: string, intent: OrderIntent,
): boolean {
  ensureExecutionColumns(db);
  const inserted = db.prepare(
    `INSERT OR IGNORE INTO orders
       (bot_id, pair, side, quantity, price, status, source, idempotency_key, created_at,
        requested_quantity, executed_quantity, client_order_id, intent_json)
     VALUES (?, ?, ?, 0, ?, 'pending', 'testnet', ?, ?, ?, 0, ?, ?)`,
  ).run(bot.id, bot.pair, intent.side, intent.referencePriceUsdt, idempotencyKey,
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
       applied_at = CASE WHEN ? THEN ? ELSE applied_at END
     WHERE idempotency_key = ?`,
  ).run(status, fill?.qty ?? 0, fill?.qty ?? 0, fill?.quoteAmount ?? null,
    fill?.feeAmount ?? null, fill?.feeAsset ?? null,
    fill?.feeIdr === null || fill?.feeIdr === undefined ? null : Math.round(fill.feeIdr),
    fill?.exchangeOrderId ?? null, fill?.exchangeStatus ?? exchangeStatus,
    failureReason ?? fill?.failureReason ?? null,
    applied ? 1 : 0, nowIso(), idempotencyKey);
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
  if (intent.isOpen) {
    const wasFlat = state.qty <= 0;
    const newQty = state.qty + fill.qty;
    state.avgPriceIdr = newQty > 0
      ? (state.avgPriceIdr * state.qty + fill.openCostBasisIdr) / newQty
      : fill.execPriceIdr;
    state.qty = newQty;
    state.direction = intent.direction;
    if (wasFlat) { state.peakPnlPct = 0; state.level = 1; state.partialTpDone = false; }
    else if (intent.strategy === "grid") state.level = Math.min(4, state.level + 1);
    if (intent.strategy === "dca") state.lastDcaAtMs = Date.now();
  } else {
    realizedDelta = intent.direction === "long"
      ? fill.closeNetProceedsIdr - state.avgPriceIdr * fill.qty
      : state.avgPriceIdr * fill.qty + fill.closeNetProceedsIdr;
    state.realizedPnlIdr += realizedDelta;
    const remaining = state.qty - fill.qty;
    state.qty = remaining > 1e-12 ? remaining : 0;
    if (state.qty === 0) {
      state.avgPriceIdr = 0; state.peakPnlPct = 0; state.level = 0; state.partialTpDone = false;
    } else {
      if (intent.partial && intent.strategy === "dca") state.partialTpDone = true;
      if (intent.strategy === "grid") state.level = Math.max(1, state.level - 1);
    }
  }
  state.lastTradeTick = state.tickCount;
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
  if (intent.closeOnTarget && !intent.isOpen && state.qty === 0) {
    db.prepare(
      "UPDATE bots SET emergency_stopped = 1, close_on_target = 0, status = 'jeda', updated_at = ? WHERE id = ? AND user_id = ?",
    ).run(nowIso(), bot.id, bot.user_id);
  }
  return realizedDelta;
}

/**
 * Rekonsiliasi order testnet pending/unknown tick sebelumnya lewat
 * signed GET origClientOrderId — TANPA mengirim order baru.
 * -2013 (order tidak ada) / -2010 (ditolak, mis. saldo kurang):
 * tandai failed. Terisi: terapkan fill tepat sekali (applied_at).
 * Query gagal jaringan: biarkan unknown untuk tick berikut.
 * Mengembalikan true bila masih ada order belum tuntas (bot jangan
 * membuka order baru tick ini).
 */
async function reconcilePendingOrders(
  db: DatabaseSync, bot: BotRow,
  testnet: { credentials: TestnetCredentials; source: "settings" | "env" } | null,
  state: BotState, priceIdr: number, summary: TickSummary,
): Promise<boolean> {
  ensureExecutionColumns(db);
  const rows = db.prepare(
    `SELECT idempotency_key, client_order_id, intent_json, created_at FROM orders
     WHERE bot_id = ? AND source = 'testnet' AND status IN ('pending','unknown')
       AND applied_at IS NULL AND client_order_id IS NOT NULL AND intent_json IS NOT NULL
     ORDER BY id`,
  ).all(bot.id) as { idempotency_key: string; client_order_id: string; intent_json: string; created_at: string }[];
  if (rows.length === 0) return false;
  if (!testnet) return true;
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
        // Niat pending disimpan SEBELUM order dikirim. Tick lain bisa
        // merekonsiliasi saat POST order asli masih berjalan dan
        // menerima -2013; menandai failed saat itu menghilangkan fill
        // yang sebenarnya masuk. Beri masa tenggang sebelum failed.
        const ageMs = Date.now() - Date.parse(row.created_at);
        if (!Number.isFinite(ageMs) || ageMs < 120_000) {
          unresolved = true;
          continue;
        }
      }
      if (err instanceof BinanceOrderQueryError && (err.code === -2013 || err.code === -2010)) {
        updateOrderOutcome(db, row.idempotency_key, "failed", null,
          err.code === -2013
            ? "Order tidak ditemukan di Binance Testnet (-2013); dianggap tidak pernah masuk."
            : "Order ditolak Binance Testnet (-2010).",
          null, false);
        audit(db, "testnet_order_reconciled",
          `${intent.side} ${bot.pair}: rekonsiliasi ${err.code}, order ditandai failed tanpa order ulang`, bot.user_id);
        continue;
      }
      unresolved = true;
      continue;
    }
    const executed = fillFromTestnetResult({
      bot, side: intent.side, direction: intent.direction, isOpen: intent.isOpen,
      requestedQty: intent.requestedQty, orderAmountIdr: intent.orderAmountIdr,
      referencePriceIdr: intent.referencePriceIdr, rate: intent.rate,
      volatilityPct: null, testnet,
    }, result);
    if ("fill" in executed) {
      const fill = executed.fill;
      inDbTransaction(db, () => {
        applyFillToState(db, bot, state, fill, intent);
        updateOrderOutcome(db, row.idempotency_key,
          fill.orderStatus === "partially_filled" ? "partially_filled" : "filled",
          fill, null, null, true);
        persistBotPnl(db, bot, state, priceIdr);
      });
      summary.orders += 1;
      audit(db, "testnet_order_reconciled",
        `${intent.side} ${bot.pair}: fill hasil rekonsiliasi diterapkan tepat sekali (qty ${fill.qty})`, bot.user_id);
    } else if ("failure" in executed) {
      const status = (executed.exchangeStatus ?? "").toUpperCase();
      if (status === "NEW" || status === "PENDING_NEW") {
        unresolved = true;
      } else {
        updateOrderOutcome(db, row.idempotency_key, "failed", null,
          executed.failure, executed.exchangeStatus, false);
      }
    } else {
      unresolved = true;
    }
  }
  return unresolved;
}

interface ProcessBotContext {
  source: EngineSource;
  nowMs: number;
  entitlement: AccountEntitlement;
  botRankInEnvironment: number;
}

async function processBot(
  db: DatabaseSync,
  bot: BotRow,
  testnet: { credentials: TestnetCredentials; source: "settings" | "env" } | null,
  bucketMs: number,
  summary: TickSummary,
  ctx: ProcessBotContext,
): Promise<void> {
  const environment: BotEnvironment = normalizeBotEnvironment(bot.environment);
  const state = loadState(db, bot);
  const { price, error: priceError, marketSource } = await getMarketPrice(bot.pair, { hasTestnetKey: Boolean(testnet) });
  if (price === null) {
    // Tanpa harga realtime testnet: jangan trading memakai harga karangan.
    summary.holds += 1;
    if (priceError) recordBinanceEvent(db, bot.user_id, bot.pair, priceError, "price");
    audit(db, "price_unavailable", `harga ${bot.pair} tidak tersedia dari Binance ${marketSource === "mainnet" ? "Mainnet (read-only)" : "Testnet"}, tick dilewati`, bot.user_id);
    auditDecision(db, bot, "price_unavailable", {
      price: null,
      reason: `Harga realtime Binance ${marketSource === "mainnet" ? "Mainnet (read-only)" : "Testnet"} tidak tersedia, tick dilewati`,
    });
    return;
  }
  const fx = await getUsdIdrRate();
  if (!fx) {
    summary.holds += 1;
    auditDecision(db, bot, "price_unavailable", {
      price,
      reason: "Kurs USD/IDR realtime tidak tersedia, tick dilewati (tanpa kurs karangan)",
    });
    return;
  }
  const rate = fx.rate;
  const priceIdr = price * rate;
  // Rekonsiliasi order pending/unknown dulu; bila belum tuntas bot
  // tidak membuat order baru tick ini (anti order ganda).
  if (await reconcilePendingOrders(db, bot, testnet, state, priceIdr, summary)) {
    summary.holds += 1;
    saveState(db, bot.id, state);
    persistBotPnl(db, bot, state, priceIdr);
    return;
  }
  // Bot jeda/stop darurat dipilih tick hanya untuk menyelesaikan
  // rekonsiliasi di atas (atau exit-only berposisi saat gate aktif);
  // setelah pending tuntas jangan lanjut mengambil keputusan baru.
  const entryGate = entryGateBlock({
    entitlement: ctx.entitlement,
    environment,
    source: ctx.source,
    botRankInEnvironment: ctx.botRankInEnvironment,
  });
  if (
    killSwitchOn(db, bot.user_id) ||
    bot.emergency_stopped ||
    (bot.status === "jeda" && !bot.close_on_target && !entryGate)
  ) {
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
  const cooldownTicksRemaining = Math.max(0, 3 - (state.tickCount - state.lastTradeTick));
  const indicators = computeIndicators([...state.history, price]);
  // Profil per aset dari volatilitas terukur aset bot ini sendiri.
  const profile = assetProfile(strategy, bot.risk, indicators?.volatilityPct ?? null);
  // TP/SL per bot dari form Atur & Detail yang benar-benar dipakai
  // engine bot ini (fallback profil aset untuk data sangat lama).
  const exitLevels = botTpSl(bot, profile);
  if (state.qty > 0 && state.avgPriceIdr > 0) {
    const rawPct = ((priceIdr - state.avgPriceIdr) / state.avgPriceIdr) * 100;
    const pnlPctNow = state.direction === "long" ? rawPct : -rawPct;
    state.peakPnlPct = Math.max(state.peakPnlPct, pnlPctNow);
  } else {
    state.peakPnlPct = 0;
  }
  let decision = decide({
    strategy,
    price,
    history: state.history,
    position:
      state.qty > 0
        ? { qty: state.qty, avgPrice: state.avgPriceIdr / rate, direction: state.direction, peakPnlPct: state.peakPnlPct, level: state.level, partialTpDone: state.partialTpDone }
        : null,
    nowMs: ctx.nowMs,
    lastDcaAtMs: state.lastDcaAtMs,
    config: {
      ...exitLevels,
      entryThresholdPct: profile.entryThresholdPct,
      trailingArmPct: roundToDecimals(exitLevels.takeProfitPct * 0.4, 4),
      trailingGivebackPct: roundToDecimals(Math.max(0.05, exitLevels.takeProfitPct * 0.2), 4),
      gridBandPct: profile.gridBandPct,
    },
    cooldownTicksRemaining,
  });
  state.history.push(price);
  if (state.history.length > 100) state.history.shift();

  const closeOnTarget = Boolean(bot.close_on_target);
  if (closeOnTarget) {
    // Exit saja pada TP/SL yang sudah ditentukan saat mode dipilih:
    // abaikan sinyal buka posisi, trailing, pembalikan tren, band
    // grid, dan penambahan DCA. Tanpa posisi, finalkan stop terkunci.
    if (state.qty <= 0 || state.avgPriceIdr <= 0) {
      db.prepare(
        "UPDATE bots SET emergency_stopped = 1, close_on_target = 0, status = 'jeda', updated_at = ? WHERE id = ? AND user_id = ?",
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
    if (pnlPctNow >= tpPct || pnlPctNow <= -slPct) {
      decision = {
        action: state.direction === "long" ? "sell" : "buy",
        direction: state.direction,
        intent: "close",
        sizePct: 100,
        reason: pnlPctNow >= tpPct
          ? `tutup saat target: take-profit ${state.direction} +${pnlPctNow.toFixed(2)}% >= ${tpPct}%`
          : `tutup saat target: stop-loss ${state.direction} ${pnlPctNow.toFixed(2)}% <= -${slPct}%`,
      };
    } else {
      summary.holds += 1;
      auditDecision(db, bot, "hold", {
        price, priceIdr: Math.round(priceIdr),
        reason: `tutup saat target: posisi ${state.direction} ${pnlPctNow.toFixed(2)}%, menunggu TP +${tpPct}% / SL -${slPct}% (tidak membuka posisi baru)`,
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
  // (TP/SL/trailing/partial/reversal) selalu jalan, termasuk bot
  // Live/trial habis/over-kuota/worker Gratis. Dicek saat intent
  // open muncul dan dicek ulang tepat sebelum executeOrder.
  const checkEntryGate = (fresh: boolean): EntryGateBlock | null =>
    entryGateBlock({
      entitlement: fresh
        ? accountEntitlement(db, bot.user_id, ctx.nowMs)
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
    if (bot.status === "jeda" && !closeOnTarget) {
      // Bot jeda normal tidak dipilih tick; pengaman bila keadaan
      // berubah di tengah tick: jeda tidak membuka posisi.
      summary.holds += 1;
      auditDecision(db, bot, "hold", {
        price, priceIdr: Math.round(priceIdr),
        reason: "bot jeda: tidak membuka posisi baru", indicators,
      });
      saveState(db, bot.id, state);
      persistBotPnl(db, bot, state, priceIdr);
      return;
    }
  }
  const deployedIdr = state.qty * state.avgPriceIdr;
  const orderAmountIdr = isOpen
    ? Math.min(
        (bot.capital_idr * decision.sizePct) / 100,
        Math.max(0, bot.capital_idr - deployedIdr),
      )
    : state.qty * priceIdr * (decision.sizePct / 100);
  if (isOpen && !(orderAmountIdr > 0)) {
    // Modal bot sudah terpakai penuh di posisi (mis. DCA sudah
    // mengakumulasi 100% modal): ini hold, bukan order tidak valid.
    summary.holds += 1;
    auditDecision(db, bot, "hold", {
      price, priceIdr: Math.round(priceIdr),
      reason: `${strategy}: modal bot sudah terpakai penuh di posisi terbuka, tidak menambah order`,
      indicators,
    });
    saveState(db, bot.id, state);
    persistBotPnl(db, bot, state, priceIdr);
    return;
  }
  const rawPnlPct = state.qty > 0 ? ((priceIdr - state.avgPriceIdr) / state.avgPriceIdr) * 100 : null;
  const positionPnlPct = rawPnlPct === null ? null : state.direction === "long" ? rawPnlPct : -rawPnlPct;
  const unrealized =
    state.qty > 0
      ? (state.direction === "long" ? priceIdr - state.avgPriceIdr : state.avgPriceIdr - priceIdr) * state.qty
      : 0;

  // Risk manager: membuka posisi (long/short) diperlakukan sebagai
  // buy (tambah eksposur), menutup sebagai sell (kurangi eksposur).
  const verdict = validateRisk({
    action: isOpen ? "buy" : "sell",
    killSwitch: false,
    capitalIdr: bot.capital_idr,
    deployedIdr,
    orderAmountIdr,
    botPnlPct: bot.capital_idr > 0 ? ((state.realizedPnlIdr + unrealized) / bot.capital_idr) * 100 : 0,
    positionPnlPct,
    config: {
      maxCapitalPerBotIdr: bot.capital_idr,
      maxDrawdownPct: riskPreset(bot.risk).maxDrawdownPct,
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

  // Risiko portofolio akun: batas rugi harian, eksposur total, maks
  // transaksi/hari, circuit breaker rugi beruntun. Hanya membuka
  // posisi yang dibatasi; menutup selalu boleh.
  if (isOpen) {
    const portfolio = portfolioSnapshot(db, bot.user_id, ctx.nowMs);
    if (portfolio) {
      const portfolioVerdict = validatePortfolioRisk({
        isOpen: true,
        accountEquityIdr: portfolio.equityIdr,
        totalExposureIdr: portfolio.exposureIdr,
        orderAmountIdr,
        dailyRealizedPnlIdr: portfolio.dailyRealizedPnlIdr,
        tradesToday: portfolio.tradesToday,
        consecutiveLosses: portfolio.consecutiveLosses,
        circuitBreakerUntilMs: portfolio.circuitBreakerUntilMs,
      });
      if (!portfolioVerdict.allowed) {
        summary.rejected += 1;
        audit(db, "risk_rejected", `${side} ${direction} ${bot.pair}: ${portfolioVerdict.reason}`, bot.user_id);
        auditDecision(db, bot, "risk_rejected", { side, direction, intent: decision.intent, price, priceIdr: Math.round(priceIdr), reason: portfolioVerdict.reason, indicators });
        saveState(db, bot.id, state);
        persistBotPnl(db, bot, state, priceIdr);
        return;
      }
    }
  }

  const bucket = Math.floor(ctx.nowMs / bucketMs);
  const idempotencyKey = `${bot.id}:${bucket}:${side}:${direction}:${decision.intent}`;
  const dup = db.prepare("SELECT id FROM orders WHERE idempotency_key = ?").get(idempotencyKey) as { id: number } | undefined;
  if (dup) {
    summary.holds += 1;
    saveState(db, bot.id, state);
    return;
  }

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
  };
  const isTestnetOrder = Boolean(testnet) && direction === "long";
  const clientOrderId = deterministicClientOrderId(idempotencyKey);
  if (isTestnetOrder) {
    // Simpan niat pending SEBELUM Binance (dan persist snapshot di
    // mode deploy). Konflik snapshot di titik ini = batal sebelum
    // order terkirim, aman diulang tick berikut.
    if (!insertPendingOrder(db, bot, idempotencyKey, clientOrderId, intent)) {
      summary.holds += 1; saveState(db, bot.id, state); return;
    }
    if (!(await persistSnapshotNow(db))) {
      updateOrderOutcome(db, idempotencyKey, "failed", null,
        "Konflik snapshot sebelum order dikirim; order dibatalkan sebelum Binance.", null, false);
      summary.holds += 1; saveState(db, bot.id, state); return;
    }
  }
  const executed = await executeOrder({
    bot, side, direction, isOpen,
    requestedQty: qty,
    orderAmountIdr,
    referencePriceIdr: priceIdr,
    rate,
    volatilityPct: indicators?.volatilityPct ?? null,
    testnet,
    clientOrderId: isTestnetOrder ? clientOrderId : undefined,
  });
  if ("unknown" in executed) {
    updateOrderOutcome(db, idempotencyKey, "unknown", null, executed.unknown, null, false);
    summary.holds += 1;
    audit(db, "testnet_order_unknown",
      `${side} ${bot.pair}: ${executed.unknown} Posisi tidak berubah dan tidak dialihkan ke paper.`,
      bot.user_id);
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
    if (isTestnetOrder) {
      updateOrderOutcome(db, idempotencyKey, "failed", null, executed.failure, executed.exchangeStatus, false);
    } else {
      insertOrderRow(db, bot, side, qty, price, "failed", "testnet", idempotencyKey, null, executed.failure, executed.exchangeStatus);
    }
    recordBinanceEvent(db, bot.user_id, bot.pair, classifyBinanceError(new Error(executed.failure)), "order");
    summary.rejected += 1;
    state.lastTradeTick = state.tickCount;
    audit(db, "testnet_order_failed", `${side} ${bot.pair}: ${executed.failure} — posisi tidak berubah, tidak dialihkan ke paper`, bot.user_id);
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
  const realizedDelta = inDbTransaction(db, (): number | null => {
    if (!isTestnetOrder) {
      const changes = insertOrderRow(
        db, bot, side, qty, price,
        fill.orderStatus === "partially_filled" ? "partially_filled" : "filled",
        orderSource, idempotencyKey, fill, null, null,
      );
      if (changes === 0) return null;
    }
    const delta = applyFillToState(db, bot, state, fill, intent);
    if (isTestnetOrder) {
      updateOrderOutcome(db, idempotencyKey,
        fill.orderStatus === "partially_filled" ? "partially_filled" : "filled",
        fill, null, null, true);
    }
    persistBotPnl(db, bot, state, priceIdr);
    return delta;
  });
  if (realizedDelta === null) {
    summary.holds += 1;
    saveState(db, bot.id, state);
    return;
  }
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
    db.prepare(
      "UPDATE bots SET emergency_stopped = 1, close_on_target = 0, status = 'jeda', updated_at = ? WHERE id = ? AND user_id = ?",
    ).run(nowIso(), bot.id, bot.user_id);
    audit(db, "bot.emergency_stop", JSON.stringify({ id: bot.id, pair: bot.pair, mode: "target", closedPosition: { direction, realizedPnlIdr: Math.round(realizedDelta) } }), bot.user_id);
    createNotification(db, {
      userId: bot.user_id, kind: "stop", botId: bot.id, pair: bot.pair,
      title: `Bot ${bot.pair} berhenti (target tercapai)`,
      body: "Posisi tertutup pada target TP/SL, bot terkunci sampai diaktifkan lagi.",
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
    "SELECT id, user_id, environment, status, pair, strategy, capital_idr, risk, pnl_idr, take_profit_pct, stop_loss_pct FROM bots WHERE id = ? AND user_id = ?",
  ).get(botId, userId) as BotRow | undefined;
  if (!bot) throw new EmergencyStopError(404, "Bot tidak ditemukan");
  const position = db.prepare(
    "SELECT id, quantity, entry_price, side, opened_at FROM positions WHERE bot_id = ? AND status = 'open' AND quantity > 0 ORDER BY id DESC LIMIT 1",
  ).get(bot.id) as { id: number; quantity: number; entry_price: number; side: string; opened_at: string } | undefined;

  if (!position) {
    db.prepare("UPDATE bots SET emergency_stopped = 1, close_on_target = 0, status = 'jeda', updated_at = ? WHERE id = ? AND user_id = ?")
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
    const profile = assetProfile(strategy, bot.risk, volatilityPct);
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
 * - emergency=true: order testnet gagal -> tutup paper berlabel
 *   paper-testnet-failed/testnet_failed (status jelas), bot dikunci.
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
  const direction: Direction = position.side === "SHORT" ? "short" : "long";
  const { price } = await getMarketPrice(bot.pair, { hasTestnetKey: direction === "long" && Boolean(resolveCredentials(db, userId)) });
  const fx = price !== null ? await getUsdIdrRate() : null;
  if (price === null || !fx) {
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
  const closeKey = emergency
    ? `emergency-close:${position.id}:${position.opened_at}`
    : `manual-close:${position.id}:${position.opened_at}:${pct}:${requestedQty}`;
  const executed = await executeOrder({
    bot, side: orderSide, direction, isOpen: false,
    clientOrderId: deterministicClientOrderId(closeKey),
    requestedQty,
    orderAmountIdr: requestedQty * priceIdr,
    referencePriceIdr: priceIdr,
    rate: fx.rate,
    volatilityPct,
    testnet: direction === "long" ? resolveCredentials(db, userId) : null,
    allowPaperFallbackOnTestnetFailure: emergency,
  });
  if ("unknown" in executed) {
    insertOrderRow(
      db, bot, orderSide, requestedQty, price, "unknown", "testnet",
      closeKey, null, executed.unknown, null,
    );
    audit(db, "testnet_order_unknown", `${orderSide} ${bot.pair}: ${executed.unknown} Posisi tidak dialihkan ke paper.`, userId);
    throw new EmergencyStopError(
      503,
      "Status order penutupan di Binance Testnet belum diketahui (timeout/jaringan). Posisi tidak dialihkan ke paper dan order tidak diulang otomatis; periksa status terakhir sebelum mencoba lagi.",
    );
  }
  if ("failure" in executed) {
    insertOrderRow(
      db, bot, orderSide, requestedQty, price, "failed", "testnet",
      `${closeKey}:failed:${Date.now()}`, null,
      executed.failure, executed.exchangeStatus,
    );
    audit(db, "testnet_order_failed", `${orderSide} ${bot.pair}: ${executed.failure} — tutup manual dibatalkan, posisi tidak berubah`, userId);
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
  const closedPosition: EmergencyClose = {
    direction,
    quantity: fill.qty,
    entryPriceIdr: Math.round(position.entry_price),
    closePriceIdr: Math.round(fill.execPriceIdr),
    realizedPnlIdr: Math.round(realizedDelta),
    orderSource: fill.source,
    feeIdr: fill.feeIdr === null ? null : Math.round(fill.feeIdr),
    orderStatus: fill.orderStatus,
    remainingQuantity: remainingQty > 1e-12 ? remainingQty : 0,
    testnetFailure: fill.failureReason,
  };
  const txSide = direction === "long" ? "SELL" : "COVER";
  const reason = emergency
    ? "Stop darurat: posisi ditutup otomatis"
    : `Tutup manual ${pct}% posisi`;

  db.exec("BEGIN");
  try {
    const current = db.prepare(
      "SELECT quantity, entry_price, side FROM positions WHERE id = ? AND bot_id = ? AND status = 'open'",
    ).get(position.id, bot.id) as { quantity: number; entry_price: number; side: string } | undefined;
    if (!current || current.quantity !== position.quantity || current.entry_price !== position.entry_price || current.side !== position.side) {
      throw new EmergencyStopError(409, `Status transaksi ${bot.pair} baru saja berubah. Periksa status terakhirnya, lalu pilih lagi lanjut atau batal.`);
    }
    const changes = insertOrderRow(
      db, bot, orderSide, requestedQty, price,
      fill.orderStatus === "partially_filled" ? "partially_filled" : "filled",
      fill.source,
      closeKey,
      fill, null, null,
    );
    if (changes === 0) {
      throw new EmergencyStopError(409, `Penutupan posisi ${bot.pair} sudah pernah dicatat. Periksa status terakhirnya.`);
    }
    insertTransactionRow(db, bot, txSide, realizedDelta, fill, priceIdr);
    if (remainingQty > 1e-12) {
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
    const flat = remainingQty <= 1e-12;
    if (stateRow) {
      db.prepare(
        `UPDATE engine_state SET realized_pnl_idr = ?,
           peak_pnl_pct = CASE WHEN ? THEN 0 ELSE peak_pnl_pct END,
           position_level = CASE WHEN ? THEN 0 ELSE MAX(1, position_level - 1) END,
           partial_tp_done = CASE WHEN ? THEN 0 ELSE partial_tp_done END,
           updated_at = ? WHERE bot_id = ?`,
      ).run(stateRow.realized_pnl_idr + realizedDelta, flat ? 1 : 0, flat ? 1 : 0, flat ? 1 : 0, nowIso(), bot.id);
    } else {
      db.prepare(
        `INSERT INTO engine_state (bot_id, history_json, realized_pnl_idr, tick_count, last_trade_tick, peak_pnl_pct, updated_at)
         VALUES (?, '[]', ?, 0, -100, 0, ?)`,
      ).run(bot.id, realizedTotal, nowIso());
    }
    const unrealizedRemaining = flat
      ? 0
      : (direction === "long" ? priceIdr - position.entry_price : position.entry_price - priceIdr) * remainingQty;
    const pnlTotal = realizedTotal + unrealizedRemaining;
    const pnlPct = bot.capital_idr > 0 ? (pnlTotal / bot.capital_idr) * 100 : 0;
    if (emergency) {
      db.prepare(
        "UPDATE bots SET emergency_stopped = 1, close_on_target = 0, status = 'jeda', pnl_idr = ?, pnl_pct = ?, updated_at = ? WHERE id = ? AND user_id = ?",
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
      reason,
    });
    if (emergency) {
      audit(db, "bot.emergency_stop", JSON.stringify({ id: bot.id, pair: bot.pair, closedPosition }), userId);
    createNotification(db, {
      userId, kind: "stop", botId: bot.id, pair: bot.pair,
      title: `Bot ${bot.pair} stop darurat`,
      body: `Posisi ditutup sekarang, hasil terealisasi Rp${Math.round(closedPosition.realizedPnlIdr).toLocaleString("id-ID")}. Bot terkunci sampai diaktifkan lagi.`,
    });
    } else {
      audit(db, "bot.manual_close", JSON.stringify({ id: bot.id, pair: bot.pair, pct, closedPosition }), userId);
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
    "SELECT id, user_id, environment, status, pair, strategy, capital_idr, risk, pnl_idr, take_profit_pct, stop_loss_pct FROM bots WHERE id = ? AND user_id = ?",
  ).get(botId, userId) as BotRow | undefined;
  if (!bot) throw new EmergencyStopError(404, "Bot tidak ditemukan");
  const position = db.prepare(
    "SELECT id, quantity, entry_price, side, opened_at FROM positions WHERE bot_id = ? AND status = 'open' AND quantity > 0 ORDER BY id DESC LIMIT 1",
  ).get(bot.id) as OpenPositionRow | undefined;
  if (!position) throw new EmergencyStopError(409, `Bot ${bot.pair} tidak punya posisi terbuka untuk ditutup.`);
  return { closedPosition: await closePositionInternal(db, bot, position, userId, pct, false) };
}

/**
 * Jalankan satu siklus engine. Tanpa userId: bot semua akun
 * (cron/worker), kill switch & kredensial per pemilik bot.
 * Dengan userId: hanya bot akun itu (pemicu dashboard).
 *
 * `source` menentukan gate worker 24 jam (default dashboard agar
 * pemanggil lama tidak berubah); `nowMs` untuk tes trial/entitlement.
 * Bot jeda dengan posisi terbuka hanya dipilih bila entry-nya
 * terblokir gate (exit-only: TP/SL/trailing/partial/reversal tetap
 * dikawal); bot jeda normal tetap tidak di-tick.
 */
export async function runEngineTick(
  db: DatabaseSync,
  options: {
    bucketMs?: number;
    userId?: number;
    source?: EngineSource;
    nowMs?: number;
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
      OR (status = 'jeda' AND COALESCE(emergency_stopped, 0) = 0
          AND EXISTS (SELECT 1 FROM positions p
                      WHERE p.bot_id = bots.id AND p.status = 'open'
                        AND p.quantity > 0))
      OR EXISTS (SELECT 1 FROM orders o
                 WHERE o.bot_id = bots.id AND o.source = 'testnet'
                   AND o.status IN ('pending','unknown')
                   AND o.applied_at IS NULL
                   AND o.client_order_id IS NOT NULL
                   AND o.intent_json IS NOT NULL)
    )`;
  const bots = (
    options.userId !== undefined
      ? db
          .prepare(
            `SELECT id, user_id, environment, status, pair, strategy, capital_idr, risk, pnl_idr, emergency_stopped, close_on_target, close_target_tp_pct, close_target_sl_pct, take_profit_pct, stop_loss_pct,
             EXISTS (SELECT 1 FROM orders o WHERE o.bot_id = bots.id AND o.source = 'testnet'
                     AND o.status IN ('pending','unknown') AND o.applied_at IS NULL
                     AND o.client_order_id IS NOT NULL AND o.intent_json IS NOT NULL) AS has_pending_order
             FROM bots WHERE ${candidateWhere} AND user_id = ? ORDER BY id`,
          )
          .all(options.userId)
      : db
          .prepare(
            `SELECT id, user_id, environment, status, pair, strategy, capital_idr, risk, pnl_idr, emergency_stopped, close_on_target, close_target_tp_pct, close_target_sl_pct, take_profit_pct, stop_loss_pct,
             EXISTS (SELECT 1 FROM orders o WHERE o.bot_id = bots.id AND o.source = 'testnet'
                     AND o.status IN ('pending','unknown') AND o.applied_at IS NULL
                     AND o.client_order_id IS NOT NULL AND o.intent_json IS NOT NULL) AS has_pending_order
             FROM bots WHERE ${candidateWhere} ORDER BY id`,
          )
          .all()
  ) as unknown as BotRow[];
  const bucketMs = Math.max(250, options.bucketMs ?? 2_000);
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
  const credentialsByUser = new Map<
    number,
    { credentials: TestnetCredentials; source: "settings" | "env" } | null
  >();
  for (const bot of bots) {
    if (killSwitchOn(db, bot.user_id) && !bot.has_pending_order) continue; // akun ini stop darurat
    const entitlement = entitlementFor(bot.user_id);
    const gate = entryGateBlock({
      entitlement,
      environment: normalizeBotEnvironment(bot.environment),
      source,
      botRankInEnvironment: rankByBot.get(bot.id) ?? 1,
    });
    // Bot jeda normal (entry tidak terblokir) tidak di-tick; bot jeda
    // berposisi yang entry-nya terblokir tetap dipilih exit-only.
    if (bot.status === "jeda" && !bot.close_on_target && !gate && !bot.has_pending_order) continue;
    summary.botsChecked += 1;
    if (gate) summary.exitOnlyBots += 1;
    if (!credentialsByUser.has(bot.user_id)) {
      credentialsByUser.set(bot.user_id, resolveCredentials(db, bot.user_id));
    }
    const testnet = credentialsByUser.get(bot.user_id) ?? null;
    if (testnet) summary.mode = "testnet";
    try {
      await processBot(db, bot, testnet, bucketMs, summary, {
        source,
        nowMs,
        entitlement,
        botRankInEnvironment: rankByBot.get(bot.id) ?? 1,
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
    }
  }
  // Mode tick ter-scope mengikuti kredensial akun itu walau tak ada bot aktif.
  if (options.userId !== undefined && summary.mode === "paper") {
    if (resolveCredentials(db, options.userId)) summary.mode = "testnet";
  }
  await processPushOutbox(db).catch(() => undefined);
  return summary;
}
