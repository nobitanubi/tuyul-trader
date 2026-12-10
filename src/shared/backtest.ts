// Backtest + walk-forward Tuyul Trader (murni, deterministik, tanpa I/O).
//
// Memakai persis mesin yang sama dengan engine live-paper:
// - decide() strategi scalping/DCA/grid dua arah (strategy.ts),
// - profil per aset dari volatilitas terukur + TP/SL per bot,
// - validateRisk() risk manager per bot (risk.ts),
// - paperFill() fee taker 0,10% + spread + slippage (execution.ts),
// - cooldown 3 tick setelah trade, level grid, partial TP DCA,
//   trailing, jadwal DCA berbasis waktu candle.
//
// Batasan jujur (juga dikembalikan API ke UI):
// - Hanya harga close candle yang dievaluasi (seperti tick engine);
//   sentuhan TP/SL intrabar high/low tidak disimulasikan.
// - Kurs USD/IDR dianggap konstan selama periode (persentase hasil
//   tidak terpengaruh kurs konstan; nilai Rp mengikuti kurs kini).
// - Risiko portofolio multi-bot & reservasi modal tidak ikut
//   (backtest satu bot); order testnet nyata tidak disimulasikan
//   (fill paper realistis, bukan fill Binance).
// - Walk-forward = segmen berurutan konfigurasi TETAP: tiap segmen
//   mulai flat dengan riwayat candle sebelumnya sebagai pemanasan,
//   tanpa optimasi parameter di segmen latih (tidak ada fitting
//   yang bisa overfit). Konsistensi antar-segmen yang dinilai.

import { paperFill } from "./execution.js";
import { riskPreset, validateRisk } from "./risk.js";
import {
  assetProfile,
  computeIndicators,
  decide,
  type Direction,
  type StrategyKind,
} from "./strategy.js";

export interface BacktestCandle {
  ts: string;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface BacktestConfig {
  strategy: StrategyKind;
  risk: string;
  capitalIdr: number;
  /** Kurs USD/IDR konstan untuk konversi nilai Rp. */
  usdIdrRate: number;
  takeProfitPct?: number;
  stopLossPct?: number;
  interval?: string;
  monteCarloSeed?: number;
  monteCarloIterations?: number;
}

export interface BacktestTrade {
  ts: string;
  side: "BUY" | "SELL";
  direction: Direction;
  intent: "open" | "close";
  priceUsdt: number;
  qty: number;
  feeIdr: number;
  executionCostIdr: number;
  realizedPnlIdr: number | null;
  reason: string;
}

export interface BacktestMetrics {
  candleCount: number;
  from: string | null;
  to: string | null;
  capitalIdr: number;
  finalEquityIdr: number;
  totalReturnPct: number;
  realizedPnlIdr: number;
  unrealizedPnlIdr: number;
  openPosition: { direction: Direction; qty: number; avgPriceIdr: number } | null;
  closedTrades: number;
  wins: number;
  winRatePct: number;
  profitFactor: number | null;
  maxDrawdownPct: number;
  totalFeesIdr: number;
  totalExecutionCostIdr: number;
  bestTradeIdr: number | null;
  worstTradeIdr: number | null;
  exposurePct: number;
  buyHoldReturnPct: number;
  expectancyIdr: number | null;
  expectancyPct: number | null;
  sharpeRatio: number | null;
  sortinoRatio: number | null;
  totalFeeSlippageIdr: number;
  buyHoldMaxDrawdownPct: number;
  monteCarlo: MonteCarloResult;
}
export interface MonteCarloResult {
  iterations: number; seed: number;
  p5FinalEquityIdr: number; p95MaxDrawdownPct: number;
  note: string;
}

export interface BacktestResult extends BacktestMetrics {
  equityCurve: { ts: string; equityIdr: number }[];
  trades: BacktestTrade[];
  /** Profit/Loss tiap trade tertutup (untuk walk-forward/edge gate; API boleh menyembunyikan). */
  closedPnlIdr: number[];
}

const r2 = (v: number): number => Math.round(v * 100) / 100;

const INTERVAL_MS: Record<string, number> = {
  "1m": 60_000, "3m": 180_000, "5m": 300_000, "15m": 900_000,
  "30m": 1_800_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000,
};
function annualizedRatios(equity: number[], interval?: string): { sharpe: number | null; sortino: number | null } {
  const returns: number[] = [];
  for (let i = 1; i < equity.length; i++) {
    if (equity[i - 1] > 0 && Number.isFinite(equity[i])) returns.push(equity[i] / equity[i - 1] - 1);
  }
  if (returns.length < 2) return { sharpe: null, sortino: null };
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance = returns.reduce((a, b) => a + (b - mean) ** 2, 0) / (returns.length - 1);
  const downside = returns.filter((r) => r < 0);
  const downsideVar = downside.length
    ? downside.reduce((a, b) => a + b ** 2, 0) / returns.length : 0;
  const periodsPerYear = (365.25 * 86_400_000) / (INTERVAL_MS[interval ?? "15m"] ?? 900_000);
  const ann = Math.sqrt(periodsPerYear);
  const safe = (v: number) => Number.isFinite(v) ? r2(v) : null;
  return {
    sharpe: variance > 0 ? safe((mean / Math.sqrt(variance)) * ann) : null,
    sortino: downsideVar > 0 ? safe((mean / Math.sqrt(downsideVar)) * ann) : null,
  };
}
/** Bootstrap urutan Profit/Loss trade tertutup, PRNG ber-seed (deterministik). */
export function monteCarloBootstrap(
  closedPnlIdr: number[], capitalIdr: number, seedInput = 42, iterationsInput = 1000,
): MonteCarloResult {
  const seed = (Math.floor(seedInput) || 42) >>> 0;
  const iterations = Math.min(5000, Math.max(10, Math.floor(iterationsInput) || 1000));
  const pnls = closedPnlIdr.filter(Number.isFinite);
  if (!pnls.length || !(capitalIdr > 0)) {
    return { iterations, seed, p5FinalEquityIdr: Math.round(capitalIdr || 0),
      p95MaxDrawdownPct: 0, note: "Belum ada trade tertutup; Monte Carlo belum bermakna." };
  }
  let state = seed || 1;
  const rand = () => { // mulberry32
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const finals: number[] = []; const drawdowns: number[] = [];
  for (let i = 0; i < iterations; i++) {
    let equity = capitalIdr; let peak = capitalIdr; let dd = 0;
    for (let j = 0; j < pnls.length; j++) {
      equity += pnls[Math.floor(rand() * pnls.length)];
      peak = Math.max(peak, equity);
      if (peak > 0) dd = Math.max(dd, ((peak - equity) / peak) * 100);
    }
    finals.push(equity); drawdowns.push(dd);
  }
  const pctile = (xs: number[], q: number) => {
    const sorted = [...xs].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
  };
  return { iterations, seed, p5FinalEquityIdr: Math.round(pctile(finals, 0.05)),
    p95MaxDrawdownPct: r2(pctile(drawdowns, 0.95)),
    note: "Bootstrap urutan Profit/Loss trade tertutup; bukan ramalan dan bukan bukti keuntungan." };
}

/**
 * Simulasi satu rentang candle. `warmupCloses` = close sebelum
 * rentang (pemanasan indikator, tidak ditradingkan) — dipakai
 * walk-forward agar segmen tidak mulai buta.
 */
export function runBacktest(
  candlesInput: BacktestCandle[],
  config: BacktestConfig,
  warmupCloses: number[] = [],
): BacktestResult {
  const candles = candlesInput.filter(
    (c) => Number.isFinite(c.close) && c.close > 0 && Number.isFinite(Date.parse(c.ts)),
  );
  const rate = config.usdIdrRate;
  const capital = config.capitalIdr;
  const history: number[] = warmupCloses.filter((v) => Number.isFinite(v) && v > 0).slice(-100);

  let qty = 0;
  let avgPriceIdr = 0;
  let direction: Direction = "long";
  let level = 0;
  let partialTpDone = false;
  let peakPnlPct = 0;
  let realizedPnlIdr = 0;
  let lastDcaAtMs: number | null = null;
  let tickCount = 0;
  let lastTradeTick = -100;
  let totalFeesIdr = 0;
  let totalExecutionCostIdr = 0;
  let exposureCandles = 0;
  const closedPnls: number[] = [];
  const trades: BacktestTrade[] = [];
  const equityPoints: { ts: string; equityIdr: number }[] = [];

  const unrealizedAt = (priceIdr: number): number =>
    qty > 0
      ? (direction === "long" ? priceIdr - avgPriceIdr : avgPriceIdr - priceIdr) * qty
      : 0;

  for (const candle of candles) {
    const price = candle.close;
    const priceIdr = price * rate;
    const nowMs = Date.parse(candle.ts);
    tickCount += 1;
    const cooldownTicksRemaining = Math.max(0, 3 - (tickCount - lastTradeTick));
    const indicators = computeIndicators([...history, price]);
    const profile = assetProfile(config.strategy, config.risk, indicators?.volatilityPct ?? null);
    const takeProfitPct =
      config.takeProfitPct !== undefined && config.takeProfitPct > 0
        ? config.takeProfitPct
        : profile.takeProfitPct;
    const stopLossPct =
      config.stopLossPct !== undefined && config.stopLossPct > 0
        ? config.stopLossPct
        : profile.stopLossPct;
    if (qty > 0 && avgPriceIdr > 0) {
      const rawPct = ((priceIdr - avgPriceIdr) / avgPriceIdr) * 100;
      peakPnlPct = Math.max(peakPnlPct, direction === "long" ? rawPct : -rawPct);
    } else {
      peakPnlPct = 0;
    }
    const decision = decide({
      strategy: config.strategy,
      price,
      history,
      position:
        qty > 0
          ? { qty, avgPrice: avgPriceIdr / rate, direction, peakPnlPct, level, partialTpDone }
          : null,
      nowMs,
      lastDcaAtMs,
      config: {
        takeProfitPct,
        stopLossPct,
        entryThresholdPct: profile.entryThresholdPct,
        trailingArmPct: Number((takeProfitPct * 0.4).toFixed(4)),
        trailingGivebackPct: Number(Math.max(0.05, takeProfitPct * 0.2).toFixed(4)),
        gridBandPct: profile.gridBandPct,
      },
      cooldownTicksRemaining,
    });
    history.push(price);
    if (history.length > 100) history.shift();

    if (decision.action !== "hold" && decision.direction && decision.intent) {
      const isOpen = decision.intent === "open";
      const deployedIdr = qty * avgPriceIdr;
      const orderAmountIdr = isOpen
        ? Math.min((capital * decision.sizePct) / 100, Math.max(0, capital - deployedIdr))
        : qty * priceIdr * (decision.sizePct / 100);
      const rawPnlPct = qty > 0 ? ((priceIdr - avgPriceIdr) / avgPriceIdr) * 100 : null;
      const verdict = validateRisk({
        action: isOpen ? "buy" : "sell",
        killSwitch: false,
        capitalIdr: capital,
        deployedIdr,
        orderAmountIdr,
        botPnlPct: capital > 0 ? ((realizedPnlIdr + unrealizedAt(priceIdr)) / capital) * 100 : 0,
        positionPnlPct: rawPnlPct === null ? null : direction === "long" ? rawPnlPct : -rawPnlPct,
        config: {
          maxCapitalPerBotIdr: capital,
          maxDrawdownPct: riskPreset(config.risk).maxDrawdownPct,
          stopLossPct,
        },
      });
      if (verdict.allowed && orderAmountIdr > 0) {
        const side = decision.action === "buy" ? "BUY" : "SELL";
        const fill = paperFill({
          side,
          referencePriceIdr: priceIdr,
          notionalIdr: orderAmountIdr,
          volatilityPct: indicators?.volatilityPct ?? null,
          capitalIdr: capital,
        });
        totalFeesIdr += fill.feeIdr;
        totalExecutionCostIdr += fill.executionCostIdr;
        let realizedDelta: number | null = null;
        let fillQty: number;
        if (isOpen) {
          fillQty = Math.max(0, (orderAmountIdr - fill.feeIdr) / fill.executionPriceIdr);
          const gross = fillQty * fill.executionPriceIdr;
          const openCostBasisIdr =
            decision.direction === "long" ? orderAmountIdr : gross - fill.feeIdr;
          const wasFlat = qty <= 0;
          const newQty = qty + fillQty;
          avgPriceIdr = newQty > 0
            ? (avgPriceIdr * qty + openCostBasisIdr) / newQty
            : fill.executionPriceIdr;
          qty = newQty;
          direction = decision.direction;
          if (wasFlat) { peakPnlPct = 0; level = 1; partialTpDone = false; }
          else if (config.strategy === "grid") level = Math.min(4, level + 1);
          if (config.strategy === "dca") lastDcaAtMs = nowMs;
        } else {
          fillQty = qty * (decision.sizePct / 100);
          const gross = fillQty * fill.executionPriceIdr;
          const closeNetProceedsIdr =
            decision.direction === "long" ? gross - fill.feeIdr : -(gross + fill.feeIdr);
          realizedDelta =
            decision.direction === "long"
              ? closeNetProceedsIdr - avgPriceIdr * fillQty
              : avgPriceIdr * fillQty + closeNetProceedsIdr;
          realizedPnlIdr += realizedDelta;
          closedPnls.push(realizedDelta);
          const remaining = qty - fillQty;
          qty = remaining > 1e-12 ? remaining : 0;
          if (qty === 0) {
            avgPriceIdr = 0; peakPnlPct = 0; level = 0; partialTpDone = false;
          } else {
            if (decision.partial && config.strategy === "dca") partialTpDone = true;
            if (config.strategy === "grid") level = Math.max(1, level - 1);
          }
        }
        lastTradeTick = tickCount;
        trades.push({
          ts: candle.ts,
          side,
          direction: decision.direction,
          intent: decision.intent,
          priceUsdt: price,
          qty: fillQty,
          feeIdr: Math.round(fill.feeIdr),
          executionCostIdr: Math.round(fill.executionCostIdr),
          realizedPnlIdr: realizedDelta === null ? null : Math.round(realizedDelta),
          reason: decision.reason,
        });
      }
    }
    if (qty > 0) exposureCandles += 1;
    equityPoints.push({
      ts: candle.ts,
      equityIdr: capital + realizedPnlIdr + unrealizedAt(priceIdr),
    });
  }

  const lastPriceIdr = candles.length ? candles[candles.length - 1].close * rate : 0;
  const unrealizedPnlIdr = unrealizedAt(lastPriceIdr);
  const finalEquityIdr = capital + realizedPnlIdr + unrealizedPnlIdr;
  let peak = capital;
  let maxDrawdownPct = 0;
  for (const point of equityPoints) {
    peak = Math.max(peak, point.equityIdr);
    if (peak > 0) {
      maxDrawdownPct = Math.max(maxDrawdownPct, ((peak - point.equityIdr) / peak) * 100);
    }
  }
  const wins = closedPnls.filter((p) => p > 0).length;
  const grossProfit = closedPnls.filter((p) => p > 0).reduce((a, b) => a + b, 0);
  const grossLoss = Math.abs(closedPnls.filter((p) => p < 0).reduce((a, b) => a + b, 0));
  const step = Math.max(1, Math.ceil(equityPoints.length / 120));
  const equityCurve = equityPoints
    .filter((_, i) => i % step === 0 || i === equityPoints.length - 1)
    .map((p) => ({ ts: p.ts, equityIdr: Math.round(p.equityIdr) }));

  const ratios = annualizedRatios([capital, ...equityPoints.map((p) => p.equityIdr)], config.interval);
  let bhPeak = candles[0]?.close ?? 0; let buyHoldMaxDrawdownPct = 0;
  for (const c of candles) {
    bhPeak = Math.max(bhPeak, c.close);
    if (bhPeak > 0) buyHoldMaxDrawdownPct = Math.max(buyHoldMaxDrawdownPct, ((bhPeak - c.close) / bhPeak) * 100);
  }
  const expectancyIdr = closedPnls.length ? realizedPnlIdr / closedPnls.length : null;
  return {
    candleCount: candles.length,
    from: candles[0]?.ts ?? null,
    to: candles[candles.length - 1]?.ts ?? null,
    capitalIdr: capital,
    finalEquityIdr: Math.round(finalEquityIdr),
    totalReturnPct: capital > 0 ? r2(((finalEquityIdr - capital) / capital) * 100) : 0,
    realizedPnlIdr: Math.round(realizedPnlIdr),
    unrealizedPnlIdr: Math.round(unrealizedPnlIdr),
    openPosition:
      qty > 0 ? { direction, qty, avgPriceIdr: Math.round(avgPriceIdr) } : null,
    closedTrades: closedPnls.length,
    wins,
    winRatePct: closedPnls.length ? r2((wins / closedPnls.length) * 100) : 0,
    profitFactor: grossLoss > 0 ? r2(grossProfit / grossLoss) : null,
    maxDrawdownPct: r2(maxDrawdownPct),
    totalFeesIdr: Math.round(totalFeesIdr),
    totalExecutionCostIdr: Math.round(totalExecutionCostIdr),
    bestTradeIdr: closedPnls.length ? Math.round(Math.max(...closedPnls)) : null,
    worstTradeIdr: closedPnls.length ? Math.round(Math.min(...closedPnls)) : null,
    exposurePct: candles.length ? r2((exposureCandles / candles.length) * 100) : 0,
    buyHoldReturnPct:
      candles.length > 1
        ? r2(((candles[candles.length - 1].close - candles[0].close) / candles[0].close) * 100)
        : 0,
    expectancyIdr: expectancyIdr === null ? null : Math.round(expectancyIdr),
    expectancyPct: expectancyIdr === null || capital <= 0 ? null : r2((expectancyIdr / capital) * 100),
    sharpeRatio: ratios.sharpe,
    sortinoRatio: ratios.sortino,
    totalFeeSlippageIdr: Math.round(totalFeesIdr + totalExecutionCostIdr),
    buyHoldMaxDrawdownPct: r2(buyHoldMaxDrawdownPct),
    monteCarlo: monteCarloBootstrap(closedPnls, capital, config.monteCarloSeed, config.monteCarloIterations),
    equityCurve,
    trades: trades.slice(-50),
    closedPnlIdr: closedPnls.map((v) => Math.round(v)),
  };
}

export interface WalkForwardFold extends BacktestMetrics {
  fold: number;
}

export interface WalkForwardResult {
  folds: WalkForwardFold[];
  outOfSample: {
    closedTrades: number; netPnlIdr: number; profitFactor: number | null;
    maxDrawdownPct: number; monteCarlo: MonteCarloResult;
  };
  /** Persentase segmen dengan return positif. */
  profitableFoldPct: number;
  worstFoldReturnPct: number | null;
  meanFoldReturnPct: number | null;
  note: string;
}

/**
 * Walk-forward segmen berurutan konfigurasi tetap: candle dibagi
 * `foldCount` segmen sama besar; tiap segmen mulai flat, modal
 * reset, riwayat segmen sebelumnya jadi pemanasan indikator.
 */
export function runWalkForward(
  candlesInput: BacktestCandle[],
  config: BacktestConfig,
  foldCount: number = 4,
): WalkForwardResult {
  const candles = candlesInput.filter(
    (c) => Number.isFinite(c.close) && c.close > 0 && Number.isFinite(Date.parse(c.ts)),
  );
  const foldsWanted = Math.min(8, Math.max(2, Math.floor(foldCount) || 4));
  const foldSize = Math.floor(candles.length / foldsWanted);
  const folds: WalkForwardFold[] = [];
  const oosPnls: number[] = [];
  if (foldSize >= 10) {
    for (let i = 0; i < foldsWanted; i++) {
      const start = i * foldSize;
      const end = i === foldsWanted - 1 ? candles.length : start + foldSize;
      const segment = candles.slice(start, end);
      const warmup = candles.slice(0, start).map((c) => c.close);
      const { equityCurve: _curve, trades: _trades, closedPnlIdr, ...metrics } = runBacktest(
        segment, config, warmup,
      );
      folds.push({ fold: i + 1, ...metrics });
      oosPnls.push(...closedPnlIdr);
    }
  }
  const returns = folds.map((f) => f.totalReturnPct);
  const oosGrossProfit = oosPnls.filter((v) => v > 0).reduce((a, b) => a + b, 0);
  const oosGrossLoss = Math.abs(oosPnls.filter((v) => v < 0).reduce((a, b) => a + b, 0));
  return {
    folds,
    outOfSample: {
      closedTrades: oosPnls.length,
      netPnlIdr: Math.round(oosPnls.reduce((a, b) => a + b, 0)),
      profitFactor: oosGrossLoss > 0 ? r2(oosGrossProfit / oosGrossLoss) : null,
      maxDrawdownPct: folds.length ? Math.max(...folds.map((f) => f.maxDrawdownPct)) : 0,
      monteCarlo: monteCarloBootstrap(oosPnls, config.capitalIdr, config.monteCarloSeed, config.monteCarloIterations),
    },
    profitableFoldPct: folds.length
      ? r2((folds.filter((f) => f.totalReturnPct > 0).length / folds.length) * 100)
      : 0,
    worstFoldReturnPct: returns.length ? Math.min(...returns) : null,
    meanFoldReturnPct: returns.length
      ? r2(returns.reduce((a, b) => a + b, 0) / returns.length)
      : null,
    note:
      "Walk-forward segmen berurutan dengan konfigurasi tetap (tanpa optimasi parameter di segmen latih); tiap segmen mulai flat dengan pemanasan riwayat sebelumnya.",
  };
}
