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
import { decide, type StrategyKind } from "../shared/strategy.js";
import { riskPreset, validateRisk } from "../shared/risk.js";

export function ensureEngineTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS engine_state (
      bot_id           INTEGER PRIMARY KEY,
      history_json     TEXT NOT NULL DEFAULT '[]',
      realized_pnl_idr REAL NOT NULL DEFAULT 0,
      updated_at       TEXT NOT NULL
    );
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
  if (cols.size > 0 && !cols.has("emergency_stopped")) {
    db.exec(
      "ALTER TABLE bots ADD COLUMN emergency_stopped INTEGER NOT NULL DEFAULT 0",
    );
  }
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

function userRiskSettings(db: DatabaseSync, userId: number): { maxRiskPct: number | null; maxDrawdownPct: number | null } {
  const read = (key: string): number | null => {
    try {
      const row = db.prepare("SELECT value FROM settings WHERE user_id = ? AND key = ?").get(userId, key) as { value: string } | undefined;
      const n = Number(row?.value);
      return Number.isFinite(n) && n > 0 ? n : null;
    } catch { return null; }
  };
  return { maxRiskPct: read("maxRiskPct"), maxDrawdownPct: read("maxDrawdownPct") };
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
}

function loadState(db: DatabaseSync, bot: BotRow): BotState {
  ensureEngineTable(db);
  const row = db
    .prepare("SELECT history_json, realized_pnl_idr FROM engine_state WHERE bot_id = ?")
    .get(bot.id) as { history_json: string; realized_pnl_idr: number } | undefined;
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
      "SELECT quantity, entry_price FROM positions WHERE bot_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1",
    )
    .get(bot.id) as { quantity: number; entry_price: number } | undefined;
  return {
    history,
    realizedPnlIdr: row?.realized_pnl_idr ?? bot.pnl_idr,
    qty: position?.quantity ?? 0,
    avgPriceIdr: position?.entry_price ?? 0,
  };
}

function saveState(db: DatabaseSync, botId: number, state: BotState): void {
  db.prepare(
    `INSERT INTO engine_state (bot_id, history_json, realized_pnl_idr, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(bot_id) DO UPDATE SET
       history_json = excluded.history_json,
       realized_pnl_idr = excluded.realized_pnl_idr,
       updated_at = excluded.updated_at`,
  ).run(
    botId,
    JSON.stringify(state.history.slice(-100)),
    state.realizedPnlIdr,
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
      `UPDATE positions SET pair = ?, quantity = ?, entry_price = ?, status = ?,
         closed_at = ? WHERE id = ?`,
    ).run(
      bot.pair,
      state.qty,
      state.avgPriceIdr,
      status,
      status === "closed" ? nowIso() : null,
      existing.id,
    );
  } else if (state.qty > 0) {
    db.prepare(
      `INSERT INTO positions (bot_id, pair, side, quantity, entry_price, status, opened_at)
       VALUES (?, ?, 'LONG', ?, ?, 'open', ?)`,
    ).run(bot.id, bot.pair, state.qty, state.avgPriceIdr, nowIso());
  }
}

function persistBotPnl(
  db: DatabaseSync,
  bot: BotRow,
  state: BotState,
  priceIdr: number,
): void {
  const unrealized =
    state.qty > 0 ? (priceIdr - state.avgPriceIdr) * state.qty : 0;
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

  const decision = decide({
    strategy,
    price,
    history: state.history,
    position:
      state.qty > 0
        ? { qty: state.qty, avgPrice: state.avgPriceIdr / rate }
        : null,
    config: { stopLossPct: riskPreset(bot.risk).stopLossPct },
  });
  state.history.push(price);
  if (state.history.length > 100) state.history.shift();

  if (decision.action === "hold") {
    summary.holds += 1;
    auditDecision(db, bot, "hold", { price, priceIdr: Math.round(priceIdr), reason: decision.reason });
    saveState(db, bot.id, state);
    persistBotPnl(db, bot, state, priceIdr);
    return;
  }

  const side = decision.action === "buy" ? "BUY" : "SELL";
  const deployedIdr = state.qty * state.avgPriceIdr;
  const riskSettings = userRiskSettings(db, bot.user_id);
  const orderAmountIdr =
    decision.action === "buy"
      ? Math.min(
          (bot.capital_idr * decision.sizePct) / 100,
          Math.max(0, bot.capital_idr - deployedIdr),
          riskSettings.maxRiskPct !== null
            ? (bot.capital_idr * riskSettings.maxRiskPct) / 100
            : Number.POSITIVE_INFINITY,
        )
      : state.qty * priceIdr * (decision.sizePct / 100);
  const positionPnlPct =
    state.qty > 0
      ? ((priceIdr - state.avgPriceIdr) / state.avgPriceIdr) * 100
      : null;
  const unrealized =
    state.qty > 0 ? (priceIdr - state.avgPriceIdr) * state.qty : 0;

  const verdict = validateRisk({
    action: decision.action,
    killSwitch: false, // kill switch sudah dicek di runEngineTick
    capitalIdr: bot.capital_idr,
    deployedIdr,
    orderAmountIdr,
    botPnlPct:
      bot.capital_idr > 0
        ? ((state.realizedPnlIdr + unrealized) / bot.capital_idr) * 100
        : 0,
    positionPnlPct,
    config: {
      maxCapitalPerBotIdr: bot.capital_idr,
      ...riskPreset(bot.risk),
      ...(riskSettings.maxDrawdownPct !== null
        ? { maxDrawdownPct: riskSettings.maxDrawdownPct }
        : {}),
    },
  });

  if (!verdict.allowed) {
    summary.rejected += 1;
    audit(db, "risk_rejected", `${side} ${bot.pair}: ${verdict.reason}`, bot.user_id);
    auditDecision(db, bot, "risk_rejected", {
      side,
      price,
      priceIdr: Math.round(priceIdr),
      reason: verdict.reason,
    });
    saveState(db, bot.id, state);
    persistBotPnl(db, bot, state, priceIdr);
    return;
  }

  // Idempotency: satu order per bot + bucket waktu + side.
  const bucket = Math.floor(Date.now() / bucketMs);
  const idempotencyKey = `${bot.id}:${bucket}:${side}`;
  const dup = db
    .prepare("SELECT id FROM orders WHERE idempotency_key = ?")
    .get(idempotencyKey) as { id: number } | undefined;
  if (dup) {
    summary.holds += 1;
    saveState(db, bot.id, state);
    return;
  }

  const qty =
    decision.action === "buy"
      ? orderAmountIdr / priceIdr
      : state.qty * (decision.sizePct / 100);

  let orderSource = "paper";
  if (testnet) {
    try {
      await placeTestnetOrder(
        { symbol: bot.pair, side, quantity: qty },
        testnet.credentials,
      );
      orderSource = "testnet";
    } catch (err) {
      audit(
        db,
        "testnet_order_failed",
        `${side} ${bot.pair}: ${err instanceof Error ? err.message : "gagal"} — lanjut paper`,
        bot.user_id,
      );
    }
  }

  const inserted = db
    .prepare(
      `INSERT OR IGNORE INTO orders
         (bot_id, pair, side, quantity, price, status, source, idempotency_key, created_at)
       VALUES (?, ?, ?, ?, ?, 'filled', ?, ?, ?)`,
    )
    .run(bot.id, bot.pair, side, qty, price, orderSource, idempotencyKey, nowIso());
  if (Number(inserted.changes) === 0) {
    summary.holds += 1;
    saveState(db, bot.id, state);
    return;
  }

  let realizedDelta = 0;
  if (decision.action === "buy") {
    const newQty = state.qty + qty;
    state.avgPriceIdr =
      newQty > 0
        ? (state.avgPriceIdr * state.qty + priceIdr * qty) / newQty
        : priceIdr;
    state.qty = newQty;
  } else {
    realizedDelta = (priceIdr - state.avgPriceIdr) * qty;
    state.realizedPnlIdr += realizedDelta;
    const remaining = state.qty - qty;
    state.qty = remaining > 1e-12 ? remaining : 0;
    if (state.qty === 0) state.avgPriceIdr = 0;
  }

  const txSide = side === "SELL" && verdict.stopLossTriggered ? "STOP_LOSS" : side;
  db.prepare(
    `INSERT INTO transactions (user_id, bot_id, pair, side, amount_idr, price_idr, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    bot.user_id,
    bot.id,
    bot.pair,
    txSide,
    Math.round(side === "BUY" ? -orderAmountIdr : realizedDelta),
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
    qty,
    price,
    priceIdr: Math.round(priceIdr),
    orderSource,
    usdIdrRate: rate,
    reason: decision.reason,
  });
  summary.orders += 1;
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
            `SELECT id, user_id, pair, strategy, capital_idr, risk, pnl_idr
             FROM bots WHERE status = 'aktif' AND COALESCE(emergency_stopped, 0) = 0 AND user_id = ? ORDER BY id`,
          )
          .all(options.userId)
      : db
          .prepare(
            `SELECT id, user_id, pair, strategy, capital_idr, risk, pnl_idr
             FROM bots WHERE status = 'aktif' AND COALESCE(emergency_stopped, 0) = 0 ORDER BY id`,
          )
          .all()
  ) as unknown as BotRow[];
  const bucketMs = Math.max(1_000, options.bucketMs ?? 60_000);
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
