// Satu siklus bot engine Tuyul Trader di atas DatabaseSync (skema server).
//
// Dipakai bersama oleh:
// - worker lokal (loop tiap WORKER_INTERVAL_MS), dan
// - endpoint tick serverless (cron Vercel / pemicu saat dashboard dibuka).
//
// State per bot yang dulu hanya di memori worker (riwayat harga, PnL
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
// (Pengaturan diprioritaskan; fallback env hanya akun legacy nobi);
// gagal testnet = log + tetap paper.
// Tanpa key: paper penuh. Nilai key tidak pernah di-log/dikembalikan.

import type { DatabaseSync } from "node:sqlite";
import {
  getPrice,
  getUsdIdrRate,
  placeTestnetOrder,
  type TestnetCredentials,
} from "../shared/binance.js";
import { resolveTestnetCredentials } from "../shared/credentials.js";
import { assetProfile, computeIndicators, decide, type Direction, type StrategyKind } from "../shared/strategy.js";
import { riskPreset, validateRisk } from "../shared/risk.js";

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
  db.exec(`
    CREATE TABLE transactions_new (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    INTEGER NOT NULL REFERENCES users(id),
      bot_id     INTEGER REFERENCES bots(id) ON DELETE SET NULL,
      pair       TEXT    NOT NULL,
      side       TEXT    NOT NULL CHECK (side IN ('BUY','SELL','STOP_LOSS','SHORT','COVER','COVER_STOP_LOSS')),
      amount_idr INTEGER NOT NULL,
      price_idr  INTEGER NOT NULL DEFAULT 0,
      created_at TEXT    NOT NULL
    );
    INSERT INTO transactions_new (id, user_id, bot_id, pair, side, amount_idr, price_idr, created_at)
      SELECT id, user_id, bot_id, pair, side, amount_idr, price_idr, created_at FROM transactions;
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
  ts: string;
}

interface BotRow {
  id: number;
  user_id: number;
  pair: string;
  strategy: string;
  capital_idr: number;
  risk: string;
  pnl_idr: number;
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
function auditDecision(
  db: DatabaseSync,
  bot: BotRow,
  action: string,
  detail: Record<string, unknown>,
): void {
  audit(db, "bot.decision", JSON.stringify({ botId: bot.id, pair: bot.pair, action, ...detail }), bot.user_id);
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
}

function loadState(db: DatabaseSync, bot: BotRow): BotState {
  ensureEngineTable(db);
  const row = db
    .prepare("SELECT history_json, realized_pnl_idr, tick_count, last_trade_tick, peak_pnl_pct FROM engine_state WHERE bot_id = ?")
    .get(bot.id) as { history_json: string; realized_pnl_idr: number; tick_count: number; last_trade_tick: number; peak_pnl_pct: number } | undefined;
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
  };
}

function saveState(db: DatabaseSync, botId: number, state: BotState): void {
  db.prepare(
    `INSERT INTO engine_state (bot_id, history_json, realized_pnl_idr, tick_count, last_trade_tick, peak_pnl_pct, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(bot_id) DO UPDATE SET
       history_json = excluded.history_json,
       realized_pnl_idr = excluded.realized_pnl_idr,
       tick_count = excluded.tick_count,
       last_trade_tick = excluded.last_trade_tick,
       peak_pnl_pct = excluded.peak_pnl_pct,
       updated_at = excluded.updated_at`,
  ).run(
    botId,
    JSON.stringify(state.history.slice(-100)),
    state.realizedPnlIdr,
    state.tickCount,
    state.lastTradeTick,
    state.peakPnlPct,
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
    Number(pnlPct.toFixed(4)),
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

async function processBot(
  db: DatabaseSync,
  bot: BotRow,
  testnet: { credentials: TestnetCredentials; source: "settings" | "env" } | null,
  bucketMs: number,
  summary: TickSummary,
): Promise<void> {
  const state = loadState(db, bot);
  const { price, source } = await getPrice(bot.pair);
  if (price === null) {
    // Tanpa harga realtime testnet: jangan trading memakai harga karangan.
    summary.holds += 1;
    audit(db, "price_unavailable", `harga ${bot.pair} tidak tersedia dari Binance Testnet, tick dilewati`, bot.user_id);
    auditDecision(db, bot, "price_unavailable", {
      price: null,
      reason: "Harga realtime Binance Testnet tidak tersedia, tick dilewati",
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
  const strategy = (["scalping", "dca", "grid"].includes(bot.strategy)
    ? bot.strategy
    : "scalping") as StrategyKind;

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
        ? { qty: state.qty, avgPrice: state.avgPriceIdr / rate, direction: state.direction, peakPnlPct: state.peakPnlPct }
        : null,
    config: {
      ...exitLevels,
      entryThresholdPct: profile.entryThresholdPct,
      trailingArmPct: Number((exitLevels.takeProfitPct * 0.4).toFixed(4)),
      trailingGivebackPct: Number(Math.max(0.05, exitLevels.takeProfitPct * 0.2).toFixed(4)),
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

  const bucket = Math.floor(Date.now() / bucketMs);
  const idempotencyKey = `${bot.id}:${bucket}:${side}:${direction}:${decision.intent}`;
  const dup = db.prepare("SELECT id FROM orders WHERE idempotency_key = ?").get(idempotencyKey) as { id: number } | undefined;
  if (dup) {
    summary.holds += 1;
    saveState(db, bot.id, state);
    return;
  }

  const qty = isOpen ? orderAmountIdr / priceIdr : state.qty * (decision.sizePct / 100);

  // Spot testnet tidak bisa short: order nyata hanya untuk long.
  // Short (buka/tutup) selalu paper dan dilabeli paper-short.
  let orderSource = direction === "short" ? "paper-short" : "paper";
  if (testnet && direction === "long") {
    try {
      await placeTestnetOrder({ symbol: bot.pair, side, quantity: qty }, testnet.credentials);
      orderSource = "testnet";
    } catch (err) {
      audit(db, "testnet_order_failed", `${side} ${bot.pair}: ${err instanceof Error ? err.message : "gagal"} — lanjut paper`, bot.user_id);
    }
  }

  const inserted = db.prepare(
    `INSERT OR IGNORE INTO orders
       (bot_id, pair, side, quantity, price, status, source, idempotency_key, created_at)
     VALUES (?, ?, ?, ?, ?, 'filled', ?, ?, ?)`,
  ).run(bot.id, bot.pair, side, qty, price, orderSource, idempotencyKey, nowIso());
  if (Number(inserted.changes) === 0) {
    summary.holds += 1;
    saveState(db, bot.id, state);
    return;
  }

  let realizedDelta = 0;
  if (isOpen) {
    const newQty = state.qty + qty;
    state.avgPriceIdr = newQty > 0 ? (state.avgPriceIdr * state.qty + priceIdr * qty) / newQty : priceIdr;
    state.qty = newQty;
    state.direction = direction;
    if (state.qty > 0 && deployedIdr === 0) state.peakPnlPct = 0;
  } else {
    realizedDelta = (direction === "long" ? priceIdr - state.avgPriceIdr : state.avgPriceIdr - priceIdr) * qty;
    state.realizedPnlIdr += realizedDelta;
    const remaining = state.qty - qty;
    state.qty = remaining > 1e-12 ? remaining : 0;
    if (state.qty === 0) { state.avgPriceIdr = 0; state.peakPnlPct = 0; }
  }
  state.lastTradeTick = state.tickCount;

  ensureTransactionSides(db);
  const txSide = isOpen
    ? direction === "long" ? "BUY" : "SHORT"
    : direction === "long"
      ? verdict.stopLossTriggered ? "STOP_LOSS" : "SELL"
      : verdict.stopLossTriggered ? "COVER_STOP_LOSS" : "COVER";
  db.prepare(
    `INSERT INTO transactions (user_id, bot_id, pair, side, amount_idr, price_idr, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    bot.user_id,
    bot.id,
    bot.pair,
    txSide,
    Math.round(isOpen ? -orderAmountIdr : realizedDelta),
    Math.round(priceIdr),
    nowIso(),
  );

  persistPosition(db, bot, state);
  saveState(db, bot.id, state);
  persistBotPnl(db, bot, state, priceIdr);
  audit(
    db,
    side.toLowerCase(),
    `${txSide} ${bot.pair} qty ${qty} @ Rp${Math.round(priceIdr).toLocaleString("id-ID")} ` +
      `(${orderSource}, harga ${source}) — ${decision.reason}`,
    bot.user_id,
  );
  auditDecision(db, bot, decision.action, {
    side: txSide,
    direction,
    intent: decision.intent,
    qty,
    price,
    priceIdr: Math.round(priceIdr),
    orderSource,
    usdIdrRate: rate,
    reason: decision.reason,
    indicators,
  });
  if (closeOnTarget && !isOpen && state.qty === 0) {
    db.prepare(
      "UPDATE bots SET emergency_stopped = 1, close_on_target = 0, status = 'jeda', updated_at = ? WHERE id = ? AND user_id = ?",
    ).run(nowIso(), bot.id, bot.user_id);
    audit(db, "bot.emergency_stop", JSON.stringify({ id: bot.id, pair: bot.pair, mode: "target", closedPosition: { direction, realizedPnlIdr: Math.round(realizedDelta) } }), bot.user_id);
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
  orderSource: "paper" | "paper-short" | "testnet";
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
  ensureEngineTable(db);
  ensureBotEmergencyStopColumn(db);
  ensureBotTpSlColumns(db);
  ensureTransactionSides(db);
  const bot = db.prepare(
    "SELECT id, user_id, pair, strategy, capital_idr, risk, pnl_idr, take_profit_pct, stop_loss_pct FROM bots WHERE id = ? AND user_id = ?",
  ).get(botId, userId) as BotRow | undefined;
  if (!bot) throw new EmergencyStopError(404, "Bot tidak ditemukan");
  const position = db.prepare(
    "SELECT id, quantity, entry_price, side, opened_at FROM positions WHERE bot_id = ? AND status = 'open' AND quantity > 0 ORDER BY id DESC LIMIT 1",
  ).get(bot.id) as { id: number; quantity: number; entry_price: number; side: string; opened_at: string } | undefined;

  if (!position) {
    db.prepare("UPDATE bots SET emergency_stopped = 1, close_on_target = 0, status = 'jeda', updated_at = ? WHERE id = ? AND user_id = ?")
      .run(nowIso(), bot.id, userId);
    audit(db, "bot.emergency_stop", JSON.stringify({ id: bot.id, pair: bot.pair, closedPosition: null, mode }), userId);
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

  const direction: Direction = position.side === "SHORT" ? "short" : "long";
  const { price } = await getPrice(bot.pair);
  const fx = price !== null ? await getUsdIdrRate() : null;
  if (price === null || !fx) {
    throw new EmergencyStopError(
      503,
      `Harga realtime ${bot.pair} belum tersedia, jadi posisi belum ditutup dan bot belum di-stop darurat. Coba lagi sebentar, atau batalkan.`,
    );
  }
  const priceIdr = price * fx.rate;
  const realizedDelta = (direction === "long" ? priceIdr - position.entry_price : position.entry_price - priceIdr) * position.quantity;

  // Jalur order sama seperti engine: long + key testnet = order
  // testnet SELL; gagal testnet dicatat lalu penutupan paper lanjut.
  // Short tidak bisa di Spot testnet: selalu paper-short.
  let orderSource: EmergencyClose["orderSource"] = direction === "short" ? "paper-short" : "paper";
  let testnetFailure: string | null = null;
  if (direction === "long") {
    const testnet = resolveCredentials(db, userId);
    if (testnet) {
      try {
        await placeTestnetOrder({ symbol: bot.pair, side: "SELL", quantity: position.quantity }, testnet.credentials);
        orderSource = "testnet";
      } catch (err) {
        testnetFailure = err instanceof Error ? err.message : "gagal";
      }
    }
  }

  const closedPosition: EmergencyClose = {
    direction,
    quantity: position.quantity,
    entryPriceIdr: Math.round(position.entry_price),
    closePriceIdr: Math.round(priceIdr),
    realizedPnlIdr: Math.round(realizedDelta),
    orderSource,
  };
  const txSide = direction === "long" ? "SELL" : "COVER";
  const orderSide = direction === "long" ? "SELL" : "BUY";

  db.exec("BEGIN");
  try {
    // Posisi bisa berubah selama menunggu harga/order: pastikan yang
    // ditutup persis posisi yang statusnya ditampilkan ke pengguna.
    const current = db.prepare(
      "SELECT quantity, entry_price, side FROM positions WHERE id = ? AND bot_id = ? AND status = 'open'",
    ).get(position.id, bot.id) as { quantity: number; entry_price: number; side: string } | undefined;
    if (!current || current.quantity !== position.quantity || current.entry_price !== position.entry_price || current.side !== position.side) {
      throw new EmergencyStopError(409, `Status transaksi ${bot.pair} baru saja berubah. Periksa status terakhirnya, lalu pilih lagi lanjut stop atau batal.`);
    }
    const insertedOrder = db.prepare(
      `INSERT OR IGNORE INTO orders (bot_id, pair, side, quantity, price, status, source, idempotency_key, created_at)
       VALUES (?, ?, ?, ?, ?, 'filled', ?, ?, ?)`,
    ).run(bot.id, bot.pair, orderSide, position.quantity, price, orderSource,
      `emergency-close:${position.id}:${position.opened_at}`, nowIso());
    if (Number(insertedOrder.changes) === 0) {
      throw new EmergencyStopError(409, `Penutupan posisi ${bot.pair} sudah pernah dicatat. Periksa status terakhirnya.`);
    }
    db.prepare(
      `INSERT INTO transactions (user_id, bot_id, pair, side, amount_idr, price_idr, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(userId, bot.id, bot.pair, txSide, closedPosition.realizedPnlIdr, closedPosition.closePriceIdr, nowIso());
    db.prepare(
      "UPDATE positions SET quantity = 0, entry_price = 0, status = 'closed', closed_at = ? WHERE id = ?",
    ).run(nowIso(), position.id);

    const realizedTotal = (db.prepare(
      `SELECT COALESCE(SUM(amount_idr), 0) AS total FROM transactions
       WHERE bot_id = ? AND side IN ('SELL','STOP_LOSS','COVER','COVER_STOP_LOSS')`,
    ).get(bot.id) as { total: number }).total;
    const stateRow = db.prepare("SELECT realized_pnl_idr FROM engine_state WHERE bot_id = ?").get(bot.id) as
      { realized_pnl_idr: number } | undefined;
    if (stateRow) {
      db.prepare("UPDATE engine_state SET realized_pnl_idr = ?, peak_pnl_pct = 0, updated_at = ? WHERE bot_id = ?")
        .run(stateRow.realized_pnl_idr + realizedDelta, nowIso(), bot.id);
    } else {
      db.prepare(
        `INSERT INTO engine_state (bot_id, history_json, realized_pnl_idr, tick_count, last_trade_tick, peak_pnl_pct, updated_at)
         VALUES (?, '[]', ?, 0, -100, 0, ?)`,
      ).run(bot.id, realizedTotal, nowIso());
    }
    const pnlPct = bot.capital_idr > 0 ? (realizedTotal / bot.capital_idr) * 100 : 0;
    db.prepare(
      "UPDATE bots SET emergency_stopped = 1, close_on_target = 0, status = 'jeda', pnl_idr = ?, pnl_pct = ?, updated_at = ? WHERE id = ? AND user_id = ?",
    ).run(Math.round(realizedTotal), Number(pnlPct.toFixed(4)), nowIso(), bot.id, userId);
    if (testnetFailure) {
      audit(db, "testnet_order_failed", `SELL ${bot.pair}: ${testnetFailure} — penutupan stop darurat lanjut paper`, userId);
    }
    audit(db, orderSide.toLowerCase(),
      `${txSide} ${bot.pair} qty ${position.quantity} @ Rp${closedPosition.closePriceIdr.toLocaleString("id-ID")} (${orderSource}) — stop darurat, posisi ditutup`,
      userId);
    auditDecision(db, bot, direction === "long" ? "sell" : "buy", {
      side: txSide, direction, intent: "close", qty: position.quantity,
      price, priceIdr: closedPosition.closePriceIdr, orderSource,
      reason: "Stop darurat: posisi ditutup otomatis",
    });
    audit(db, "bot.emergency_stop", JSON.stringify({ id: bot.id, pair: bot.pair, closedPosition }), userId);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return { closedPosition, closeOnTarget: null };
}

/**
 * Jalankan satu siklus engine. Tanpa userId: bot semua akun
 * (cron/worker), kill switch & kredensial per pemilik bot.
 * Dengan userId: hanya bot akun itu (pemicu dashboard).
 */
export async function runEngineTick(
  db: DatabaseSync,
  options: { bucketMs?: number; userId?: number } = {},
): Promise<TickSummary> {
  ensureEngineTable(db);
  ensureBotEmergencyStopColumn(db);
  ensureBotTpSlColumns(db);
  ensureTransactionSides(db);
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
    ts: nowIso(),
  };
  if (scopedKill) {
    audit(db, "kill_switch", "kill switch aktif, tick dilewati", options.userId);
    return summary;
  }
  const bots = (
    options.userId !== undefined
      ? db
          .prepare(
            `SELECT id, user_id, pair, strategy, capital_idr, risk, pnl_idr, close_on_target, close_target_tp_pct, close_target_sl_pct, take_profit_pct, stop_loss_pct
             FROM bots WHERE ((status = 'aktif' AND COALESCE(emergency_stopped, 0) = 0) OR COALESCE(close_on_target, 0) = 1) AND user_id = ? ORDER BY id`,
          )
          .all(options.userId)
      : db
          .prepare(
            `SELECT id, user_id, pair, strategy, capital_idr, risk, pnl_idr, close_on_target, close_target_tp_pct, close_target_sl_pct, take_profit_pct, stop_loss_pct
             FROM bots WHERE (status = 'aktif' AND COALESCE(emergency_stopped, 0) = 0) OR COALESCE(close_on_target, 0) = 1 ORDER BY id`,
          )
          .all()
  ) as unknown as BotRow[];
  const bucketMs = Math.max(250, options.bucketMs ?? 2_000);
  // Kredensial per pemilik bot, dibaca sekali per akun per tick.
  const credentialsByUser = new Map<
    number,
    { credentials: TestnetCredentials; source: "settings" | "env" } | null
  >();
  for (const bot of bots) {
    if (killSwitchOn(db, bot.user_id)) continue; // akun ini stop darurat
    summary.botsChecked += 1;
    if (!credentialsByUser.has(bot.user_id)) {
      credentialsByUser.set(bot.user_id, resolveCredentials(db, bot.user_id));
    }
    const testnet = credentialsByUser.get(bot.user_id) ?? null;
    if (testnet) summary.mode = "testnet";
    try {
      await processBot(db, bot, testnet, bucketMs, summary);
    } catch (err) {
      audit(
        db,
        "engine_error",
        `bot ${bot.id}: ${err instanceof Error ? err.message : "error"}`,
        bot.user_id,
      );
    }
  }
  // Mode tick ter-scope mengikuti kredensial akun itu walau tak ada bot aktif.
  if (options.userId !== undefined && summary.mode === "paper") {
    if (resolveCredentials(db, options.userId)) summary.mode = "testnet";
  }
  return summary;
}
