import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { compareForward } from "../src/shared/edge-gate.js";
import { forwardTests, latestEdgeEvaluations, saveEdgeEvaluation } from "../src/server/edge-evaluations.js";

const summary = {
  pair: "BTC/USDT", strategy: "grid", risk: "sedang", interval: "15m", source: "mainnet",
  status: "gagal" as const, reasons: ["uji"],
  metrics: { outOfSampleTrades: 40, netPnlIdr: 400_000, profitFactor: 1.1, maxDrawdownPct: 5, profitableFoldPct: 50, monteCarloP5FinalEquityIdr: 9_800_000 },
  backtest: { closedTrades: 40, netPnlIdr: 400_000, maxDrawdownPct: 5, capitalIdr: 1_000_000 },
  from: "2026-01-01T00:00:00.000Z", to: "2026-02-01T00:00:00.000Z",
};

test("ringkasan edge tersimpan tanpa candle/trade lengkap, TTL+batas", () => {
  const db = new DatabaseSync(":memory:");
  for (let i = 0; i < 25; i++) saveEdgeEvaluation(db, 1, summary);
  const count = (db.prepare("SELECT COUNT(*) c FROM edge_evaluations").get() as { c: number }).c;
  assert.equal(count, 20);
  const latest = latestEdgeEvaluations(db, 1);
  assert.equal(latest.length, 1);
  assert.match(latest[0].parameterHash, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(latest), /candles|closedPnlIdr/);
  db.close();
});

test("forward sesuai vs menyimpang vs data kurang", () => {
  const base = { capitalIdr: 1_000_000, backtestTrades: 40, backtestPnlIdr: 400_000,
    backtestMaxDrawdownPct: 5, monteCarloP5FinalEquityIdr: 980_000 };
  assert.equal(compareForward({ ...base, forwardTrades: 10, forwardPnlIdr: 90_000, forwardMaxDrawdownPct: 4 }).status, "sesuai");
  assert.equal(compareForward({ ...base, forwardTrades: 10, forwardPnlIdr: -100_000, forwardMaxDrawdownPct: 4 }).status, "menyimpang");
  assert.equal(compareForward({ ...base, forwardTrades: 3, forwardPnlIdr: -100_000, forwardMaxDrawdownPct: 40 }).status, "belum_cukup_data");
});

test("forwardTests per bot dari transaksi setelah evaluasi", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE bots(id INTEGER PRIMARY KEY,user_id INTEGER,pair TEXT,strategy TEXT,capital_idr INTEGER);
    CREATE TABLE transactions(id INTEGER PRIMARY KEY,user_id INTEGER,bot_id INTEGER,side TEXT,amount_idr INTEGER,created_at TEXT);
    INSERT INTO bots VALUES(1,1,'BTC/USDT','grid',1000000);`);
  const saved = saveEdgeEvaluation(db, 1, summary);
  for (let i = 0; i < 10; i++) {
    db.prepare("INSERT INTO transactions(user_id,bot_id,side,amount_idr,created_at) VALUES(1,1,'SELL',-20000,?)")
      .run(new Date(Date.parse(saved.evaluatedAt) + (i + 1) * 1000).toISOString());
  }
  const out = forwardTests(db, 1);
  assert.equal(out[0].forward.closedTrades, 10);
  assert.equal(out[0].comparison.status, "menyimpang");
  db.close();
});

test("label fallback testnet jelas di server/UI", () => {
  const server = readFileSync(new URL("../src/server/index.ts", import.meta.url), "utf8");
  const card = readFileSync(new URL("../src/web/components/BacktestCard.tsx", import.meta.url), "utf8");
  assert.match(server, /Data testnet, bukan pasar asli/);
  assert.match(server, /fallbackReason/);
  assert.match(card, /Mainnet \(pasar asli, read-only\)/);
  assert.match(card, /Belum cukup data/);
});
