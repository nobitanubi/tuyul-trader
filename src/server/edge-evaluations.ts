// Ringkasan evaluasi bukti edge per akun (bukan candle/trade lengkap).
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { compareForward, type EdgeEvaluation, type EdgeStatus } from "../shared/edge-gate.js";

export const EDGE_EVALUATION_TTL_DAYS = 30;
export const MAX_EDGE_EVALUATIONS_PER_USER = 20;
export interface EdgeSummary {
  pair: string; strategy: string; risk: string; interval: string; source: string;
  status: EdgeStatus; reasons: string[]; metrics: EdgeEvaluation["metrics"];
  backtest: { closedTrades: number; netPnlIdr: number; maxDrawdownPct: number; capitalIdr: number };
  evaluatedAt: string; expiresAt: string; parameterHash: string;
}
export function ensureEdgeEvaluationSchema(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS edge_evaluations (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
    pair TEXT NOT NULL, strategy TEXT NOT NULL, risk TEXT NOT NULL,
    interval TEXT NOT NULL, source TEXT NOT NULL, status TEXT NOT NULL,
    summary_json TEXT NOT NULL, parameter_hash TEXT NOT NULL,
    evaluated_at TEXT NOT NULL, expires_at TEXT NOT NULL)`);
}
export function saveEdgeEvaluation(db: DatabaseSync, userId: number, input: Omit<EdgeSummary, "evaluatedAt"|"expiresAt"|"parameterHash"> & { from: string|null; to: string|null }): EdgeSummary {
  ensureEdgeEvaluationSchema(db);
  const now = new Date();
  const summary: EdgeSummary = { ...input, evaluatedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + EDGE_EVALUATION_TTL_DAYS * 86_400_000).toISOString(),
    parameterHash: createHash("sha256").update(JSON.stringify(input)).digest("hex") };
  const { from: _f, to: _t, ...stored } = summary as EdgeSummary & { from?: unknown; to?: unknown };
  db.prepare(`INSERT INTO edge_evaluations
    (user_id,pair,strategy,risk,interval,source,status,summary_json,parameter_hash,evaluated_at,expires_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(userId, summary.pair, summary.strategy, summary.risk,
    summary.interval, summary.source, summary.status, JSON.stringify(stored), summary.parameterHash,
    summary.evaluatedAt, summary.expiresAt);
  db.prepare("DELETE FROM edge_evaluations WHERE expires_at <= ?").run(now.toISOString());
  db.prepare(`DELETE FROM edge_evaluations WHERE user_id=? AND id NOT IN
    (SELECT id FROM edge_evaluations WHERE user_id=? ORDER BY id DESC LIMIT ?)`).run(userId, userId, MAX_EDGE_EVALUATIONS_PER_USER);
  return stored;
}
export function latestEdgeEvaluations(db: DatabaseSync, userId: number): EdgeSummary[] {
  ensureEdgeEvaluationSchema(db);
  const rows = db.prepare(`SELECT summary_json FROM edge_evaluations
    WHERE user_id=? AND expires_at > ? ORDER BY id DESC LIMIT ?`)
    .all(userId, new Date().toISOString(), MAX_EDGE_EVALUATIONS_PER_USER) as { summary_json: string }[];
  const seen = new Set<string>(); const out: EdgeSummary[] = [];
  for (const row of rows) {
    try {
      const s = JSON.parse(row.summary_json) as EdgeSummary;
      const key = `${s.pair}|${s.strategy}`;
      if (!seen.has(key)) { seen.add(key); out.push(s); }
    } catch { /* ringkasan rusak diabaikan */ }
  }
  return out;
}
export function forwardTests(db: DatabaseSync, userId: number) {
  const evals = latestEdgeEvaluations(db, userId);
  const bots = db.prepare("SELECT id,pair,strategy,capital_idr FROM bots WHERE user_id=? ORDER BY id")
    .all(userId) as { id:number; pair:string; strategy:string; capital_idr:number }[];
  const deviationPct = Number(process.env.FORWARD_DEVIATION_PCT);
  return bots.map((bot) => {
    const evaluation = evals.find((e) => e.pair === bot.pair && e.strategy === bot.strategy) ?? null;
    const txs = db.prepare(`SELECT amount_idr, created_at FROM transactions
      WHERE user_id=? AND bot_id=? AND side IN ('SELL','STOP_LOSS','COVER','COVER_STOP_LOSS')
      ORDER BY created_at,id`).all(userId, bot.id) as { amount_idr:number; created_at:string }[];
    const forward = evaluation ? txs.filter((t) => t.created_at >= evaluation.evaluatedAt) : txs;
    let equity = bot.capital_idr; let peak = equity; let dd = 0; let pnl = 0;
    for (const t of forward) { pnl += t.amount_idr; equity += t.amount_idr; peak = Math.max(peak, equity);
      if (peak > 0) dd = Math.max(dd, ((peak-equity)/peak)*100); }
    const comparison = evaluation ? compareForward({
      capitalIdr: bot.capital_idr, forwardTrades: forward.length, forwardPnlIdr: pnl,
      forwardMaxDrawdownPct: Math.round(dd*100)/100,
      backtestTrades: evaluation.backtest.closedTrades, backtestPnlIdr: evaluation.backtest.netPnlIdr,
      backtestMaxDrawdownPct: evaluation.backtest.maxDrawdownPct,
      monteCarloP5FinalEquityIdr: evaluation.metrics.monteCarloP5FinalEquityIdr ?? bot.capital_idr,
      deviationPct: Number.isFinite(deviationPct) ? deviationPct : undefined,
    }) : { status: "belum_cukup_data" as const, expectedPnlIdr: null, message: "Belum ada evaluasi backtest untuk pair+strategi bot ini." };
    return { botId: bot.id, pair: bot.pair, strategy: bot.strategy,
      marketDataSource: process.env.MARKET_DATA_SOURCE === "mainnet" ? "mainnet" : "testnet",
      edgeStatus: evaluation?.status ?? null, evaluatedAt: evaluation?.evaluatedAt ?? null,
      forward: { closedTrades: forward.length, pnlIdr: pnl, maxDrawdownPct: Math.round(dd*100)/100 },
      backtest: evaluation?.backtest ?? null, comparison };
  });
}
