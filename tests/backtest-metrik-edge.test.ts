import assert from "node:assert/strict";
import test from "node:test";
import { monteCarloBootstrap, runBacktest, runWalkForward } from "../src/shared/backtest.js";
import { evaluateEdge, liveEdgeGateBlock, type EdgeGateInput } from "../src/shared/edge-gate.js";

const candles = (closes: number[]) => closes.map((close, i) => ({
  ts: new Date(Date.UTC(2026, 0, 1) + i * 900_000).toISOString(),
  open: close, high: close, low: close, close,
}));
const cfg = { strategy: "dca" as const, risk: "sedang", capitalIdr: 10_000_000, usdIdrRate: 16_000, interval: "15m" };

test("metrik nol trade tidak NaN/Infinity", () => {
  const r = runBacktest(candles([100, 100, 100]), cfg);
  assert.equal(r.closedTrades, 0);
  assert.equal(r.expectancyIdr, null);
  for (const v of [r.sharpeRatio, r.sortinoRatio, r.monteCarlo.p5FinalEquityIdr, r.buyHoldMaxDrawdownPct]) {
    assert.ok(v === null || Number.isFinite(v));
  }
});

test("buy&hold drawdown hitung tangan + expectancy konsisten", () => {
  const r = runBacktest(candles([100, 120, 90, 110]), cfg);
  assert.equal(r.buyHoldReturnPct, 10);
  assert.equal(r.buyHoldMaxDrawdownPct, 25); // 120 -> 90
  if (r.closedTrades > 0) assert.equal(r.expectancyIdr, Math.round(r.realizedPnlIdr / r.closedTrades));
  assert.equal(r.totalFeeSlippageIdr, r.totalFeesIdr + r.totalExecutionCostIdr);
});

test("Monte Carlo deterministik seed sama, p5/p95 masuk akal", () => {
  const pnls = [100_000, -50_000, 80_000, -20_000, 60_000];
  const a = monteCarloBootstrap(pnls, 10_000_000, 7, 500);
  const b = monteCarloBootstrap(pnls, 10_000_000, 7, 500);
  assert.deepEqual(a, b);
  assert.ok(a.p5FinalEquityIdr <= 10_000_000 + pnls.reduce((x, y) => x + y, 0));
  assert.ok(a.p95MaxDrawdownPct >= 0 && a.p95MaxDrawdownPct <= 100);
  assert.equal(monteCarloBootstrap([], 10_000_000).p5FinalEquityIdr, 10_000_000);
});

test("walk-forward membawa ringkasan out-of-sample", () => {
  const closes = Array.from({ length: 400 }, (_, i) => 100 + Math.sin(i / 9) * 4 + i * 0.01);
  const wf = runWalkForward(candles(closes), cfg, 4);
  assert.equal(wf.folds.length, 4);
  assert.ok(wf.outOfSample.closedTrades >= 0);
  assert.ok(Number.isFinite(wf.outOfSample.monteCarlo.p5FinalEquityIdr));
});

const good = (): EdgeGateInput => ({
  capitalIdr: 10_000_000, totalReturnPct: 12, maxDrawdownPct: 5,
  buyHoldReturnPct: 10, buyHoldMaxDrawdownPct: 20,
  walkForward: { profitableFoldPct: 75, folds: [{}, {}, {}, {}], outOfSample: {
    closedTrades: 40, netPnlIdr: 500_000, profitFactor: 1.5, maxDrawdownPct: 8,
    monteCarlo: { p5FinalEquityIdr: 9_500_000, p95MaxDrawdownPct: 10 },
  } },
});

test("edge gate lulus dan tiap kriteria gagal terpisah", () => {
  assert.equal(evaluateEdge(good()).status, "terbukti");
  const cases: [string, (x: EdgeGateInput) => void][] = [
    ["trade kurang", (x) => { x.walkForward!.outOfSample.closedTrades = 29; }],
    ["pnl", (x) => { x.walkForward!.outOfSample.netPnlIdr = 0; }],
    ["pf", (x) => { x.walkForward!.outOfSample.profitFactor = 1.1; }],
    ["dd", (x) => { x.walkForward!.outOfSample.maxDrawdownPct = 21; }],
    ["fold", (x) => { x.walkForward!.profitableFoldPct = 50; }],
    ["mc", (x) => { x.walkForward!.outOfSample.monteCarlo.p5FinalEquityIdr = 7_000_000; }],
    ["buyhold", (x) => { x.totalReturnPct = 1; x.maxDrawdownPct = 19; }],
  ];
  for (const [name, mutate] of cases) {
    const input = good(); mutate(input);
    const out = evaluateEdge(input);
    assert.equal(out.status, name === "trade kurang" ? "belum_cukup_data" : "gagal", name);
    assert.ok(out.reasons.length >= 1, name);
  }
  assert.equal(evaluateEdge({ ...good(), walkForward: null }).status, "belum_cukup_data");
});

test("hook live menolak belum terbukti", () => {
  assert.equal(liveEdgeGateBlock("terbukti"), null);
  assert.match(liveEdgeGateBlock("gagal") ?? "", /terbukti/);
  assert.match(liveEdgeGateBlock(null) ?? "", /terbukti/);
});
