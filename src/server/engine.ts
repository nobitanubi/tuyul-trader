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
// Signed order hanya Binance TESTNET bila key terisi (Pengaturan
// diprioritaskan, fallback env); gagal testnet = log + tetap paper.
// Tanpa key: paper penuh. Nilai key tidak pernah di-log/dikembalikan.

import type { DatabaseSync } from "node:sqlite";
import {
  getPrice,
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
const usdIdrRate = (): number => Number(process.env.USD_IDR_RATE) || 16_000;

function audit(db: DatabaseSync, action: string, detail: string): void {
  try {
    db.prepare("INSERT INTO audit_log (action, detail, created_at) VALUES (?, ?, ?)").run(
      action,
      detail,
      nowIso(),
    );
  } catch {
    /* audit tidak boleh menjatuhkan tick */
  }
}

function killSwitchOn(db: DatabaseSync): boolean {
  const row = db
    .prepare("SELECT value FROM settings WHERE key = 'killSwitch'")
    .get() as { value: string } | undefined;
  return row?.value === "true";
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
): { credentials: TestnetCredentials; source: "settings" | "env" } | null {
  try {
    return resolveTestnetCredentials(db);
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
  const rate = usdIdrRate();
  const state = loadState(db, bot);
  const { price, source } = await getPrice(bot.pair);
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
    saveState(db, bot.id, state);
    persistBotPnl(db, bot, state, priceIdr);
    return;
  }

  const side = decision.action === "buy" ? "BUY" : "SELL";
  const deployedIdr = state.qty * state.avgPriceIdr;
  const orderAmountIdr =
    decision.action === "buy"
      ? Math.min(
          (bot.capital_idr * decision.sizePct) / 100,
          Math.max(0, bot.capital_idr - deployedIdr),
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
    config: { maxCapitalPerBotIdr: bot.capital_idr, ...riskPreset(bot.risk) },
  });

  if (!verdict.allowed) {
    summary.rejected += 1;
    audit(db, "risk_rejected", `${side} ${bot.pair}: ${verdict.reason}`);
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
  );
  summary.orders += 1;
}

/** Jalankan satu siklus engine untuk semua bot aktif. */
export async function runEngineTick(
  db: DatabaseSync,
  options: { bucketMs?: number } = {},
): Promise<TickSummary> {
  ensureEngineTable(db);
  const testnet = resolveCredentials(db);
  const summary: TickSummary = {
    ok: true,
    killSwitch: killSwitchOn(db),
    mode: testnet ? "testnet" : "paper",
    botsChecked: 0,
    orders: 0,
    holds: 0,
    rejected: 0,
    ts: nowIso(),
  };
  if (summary.killSwitch) {
    audit(db, "kill_switch", "kill switch aktif, tick dilewati");
    return summary;
  }
  const bots = db
    .prepare(
      `SELECT id, user_id, pair, strategy, capital_idr, risk, pnl_idr
       FROM bots WHERE status = 'aktif' ORDER BY id`,
    )
    .all() as unknown as BotRow[];
  summary.botsChecked = bots.length;
  const bucketMs = Math.max(1_000, options.bucketMs ?? 60_000);
  for (const bot of bots) {
    try {
      await processBot(db, bot, testnet, bucketMs, summary);
    } catch (err) {
      audit(
        db,
        "engine_error",
        `bot ${bot.id}: ${err instanceof Error ? err.message : "error"}`,
      );
    }
  }
  return summary;
}
