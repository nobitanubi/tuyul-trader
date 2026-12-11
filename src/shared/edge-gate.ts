// Gerbang bukti edge (murni): menilai hasil backtest/walk-forward
// apa adanya. Status "terbukti" hanya berarti kriteria statistik
// terpenuhi pada data uji — bukan klaim strategi menguntungkan.
export type EdgeStatus = "terbukti" | "belum_cukup_data" | "gagal";
export interface EdgeGateConfig {
  minOutOfSampleTrades: number;
  minProfitFactor: number;
  maxDrawdownPct: number;
  minProfitableFoldPct: number;
  /** Persentil-5 Monte Carlo boleh turun paling jauh sekian % dari modal. */
  maxMonteCarloP5LossPct: number;
}
export const DEFAULT_EDGE_GATE_CONFIG: EdgeGateConfig = {
  minOutOfSampleTrades: 30,
  minProfitFactor: 1.2,
  maxDrawdownPct: 20,
  minProfitableFoldPct: 60,
  maxMonteCarloP5LossPct: 20,
};
export function edgeGateConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): EdgeGateConfig {
  const num = (key: string, fallback: number, min: number, max: number) => {
    const v = Number(env[key]);
    return Number.isFinite(v) && v >= min && v <= max ? v : fallback;
  };
  return {
    minOutOfSampleTrades: Math.floor(num("EDGE_GATE_MIN_OOS_TRADES", 30, 1, 10000)),
    minProfitFactor: num("EDGE_GATE_MIN_PROFIT_FACTOR", 1.2, 0, 100),
    maxDrawdownPct: num("EDGE_GATE_MAX_DRAWDOWN_PCT", 20, 0.01, 100),
    minProfitableFoldPct: num("EDGE_GATE_MIN_PROFITABLE_FOLD_PCT", 60, 0, 100),
    maxMonteCarloP5LossPct: num("EDGE_GATE_MAX_MC_P5_LOSS_PCT", 20, 0, 100),
  };
}
export interface EdgeGateInput {
  capitalIdr: number;
  /** Interval candle backtest; selain 1m timescale-nya beda dari entry live. */
  interval?: string;
  totalReturnPct: number;
  maxDrawdownPct: number;
  buyHoldReturnPct: number;
  buyHoldMaxDrawdownPct: number;
  walkForward: {
    profitableFoldPct: number;
    folds: unknown[];
    outOfSample: {
      closedTrades: number; netPnlIdr: number; profitFactor: number | null;
      maxDrawdownPct: number;
      monteCarlo: { p5FinalEquityIdr: number; p95MaxDrawdownPct: number };
    };
  } | null;
}
export interface EdgeEvaluation {
  status: EdgeStatus;
  reasons: string[];
  config: EdgeGateConfig;
  metrics: {
    outOfSampleTrades: number; netPnlIdr: number | null;
    profitFactor: number | null; maxDrawdownPct: number | null;
    profitableFoldPct: number | null; monteCarloP5FinalEquityIdr: number | null;
  };
}
export function evaluateEdge(
  result: EdgeGateInput,
  config: EdgeGateConfig = DEFAULT_EDGE_GATE_CONFIG,
): EdgeEvaluation {
  const wf = result.walkForward;
  const oos = wf?.outOfSample;
  // Bukti edge untuk entry live hanya dari basis yang sama:
  // candle 1m tertutup. Interval lain tetap dilaporkan sebagai
  // hasil timescale berbeda, tidak bisa berstatus terbukti.
  if (result.interval !== undefined && result.interval !== "1m") {
    return {
      status: "belum_cukup_data", config,
      metrics: {
        outOfSampleTrades: oos?.closedTrades ?? 0,
        netPnlIdr: oos?.netPnlIdr ?? null,
        profitFactor: oos?.profitFactor ?? null,
        maxDrawdownPct: oos?.maxDrawdownPct ?? null,
        profitableFoldPct: wf?.profitableFoldPct ?? null,
        monteCarloP5FinalEquityIdr: oos?.monteCarlo.p5FinalEquityIdr ?? null,
      },
      reasons: [
        `Timescale backtest ${result.interval} berbeda dari entry live candle 1m tertutup; jalankan interval 1m untuk bukti edge yang sebanding.`,
      ],
    };
  }
  const metrics: EdgeEvaluation["metrics"] = {
    outOfSampleTrades: oos?.closedTrades ?? 0,
    netPnlIdr: oos?.netPnlIdr ?? null,
    profitFactor: oos?.profitFactor ?? null,
    maxDrawdownPct: oos?.maxDrawdownPct ?? null,
    profitableFoldPct: wf?.profitableFoldPct ?? null,
    monteCarloP5FinalEquityIdr: oos?.monteCarlo.p5FinalEquityIdr ?? null,
  };
  if (!wf || !oos || wf.folds.length < 2 || oos.closedTrades < config.minOutOfSampleTrades) {
    return { status: "belum_cukup_data", config, metrics, reasons: [
      `Belum cukup data: butuh minimal ${config.minOutOfSampleTrades} trade out-of-sample dari walk-forward (sekarang ${oos?.closedTrades ?? 0}).`,
    ] };
  }
  const reasons: string[] = [];
  if (!(oos.netPnlIdr > 0)) reasons.push("Profit/Loss bersih out-of-sample setelah fee dan slippage tidak positif.");
  if (oos.profitFactor === null || oos.profitFactor < config.minProfitFactor) {
    reasons.push(`Profit factor out-of-sample ${oos.profitFactor ?? "tidak terdefinisi"} di bawah ${config.minProfitFactor}.`);
  }
  if (oos.maxDrawdownPct > config.maxDrawdownPct) {
    reasons.push(`Max drawdown out-of-sample ${oos.maxDrawdownPct}% melewati batas ${config.maxDrawdownPct}%.`);
  }
  if (wf.profitableFoldPct < config.minProfitableFoldPct) {
    reasons.push(`Segmen walk-forward positif ${wf.profitableFoldPct}% di bawah ${config.minProfitableFoldPct}%.`);
  }
  const p5Floor = result.capitalIdr * (1 - config.maxMonteCarloP5LossPct / 100);
  if (oos.monteCarlo.p5FinalEquityIdr < p5Floor) {
    reasons.push(`Persentil ke-5 Monte Carlo di bawah lantai modal -${config.maxMonteCarloP5LossPct}%.`);
  }
  const ratio = (ret: number, dd: number) => ret / Math.max(dd, 0.01);
  const riskAdjustedOk = ratio(result.totalReturnPct, result.maxDrawdownPct)
    >= ratio(result.buyHoldReturnPct, result.buyHoldMaxDrawdownPct);
  const muchSmallerDd = result.buyHoldMaxDrawdownPct > 0
    && result.maxDrawdownPct <= result.buyHoldMaxDrawdownPct * 0.5;
  if (!riskAdjustedOk && !muchSmallerDd) {
    reasons.push("Hasil tidak lebih baik dari buy & hold secara risiko-sesuaian dan drawdown-nya tidak jauh lebih kecil.");
  }
  return reasons.length
    ? { status: "gagal", reasons, config, metrics }
    : { status: "terbukti", config, metrics, reasons: [
        "Semua kriteria bukti edge terpenuhi pada data uji ini; tetap bukan janji hasil berikutnya.",
      ] };
}

/** Hook syarat keras Live masa depan; Live global tetap terkunci di entitlement. */
export function liveEdgeGateBlock(status: EdgeStatus | null | undefined): string | null {
  return status === "terbukti"
    ? null
    : "Bot Live masa depan wajib berstatus bukti edge 'terbukti' dulu.";
}

export interface ForwardComparisonInput {
  capitalIdr: number;
  forwardTrades: number; forwardPnlIdr: number; forwardMaxDrawdownPct: number;
  backtestTrades: number; backtestPnlIdr: number; backtestMaxDrawdownPct: number;
  monteCarloP5FinalEquityIdr: number;
  /** Boleh menyimpang sekian % di bawah harapan per-trade (default 50). */
  deviationPct?: number; minForwardTrades?: number;
}
export interface ForwardComparison {
  status: "sesuai" | "menyimpang" | "belum_cukup_data";
  expectedPnlIdr: number | null; message: string;
}
/** Bandingkan forward paper vs backtest; hanya pelaporan, tidak menghentikan bot. */
export function compareForward(input: ForwardComparisonInput): ForwardComparison {
  const minTrades = input.minForwardTrades ?? 10;
  if (input.forwardTrades < minTrades || input.backtestTrades <= 0) {
    return { status: "belum_cukup_data", expectedPnlIdr: null,
      message: `Belum cukup data forward (butuh ${minTrades} trade tertutup).` };
  }
  const expected = (input.backtestPnlIdr / input.backtestTrades) * input.forwardTrades;
  const deviation = Math.min(100, Math.max(0, input.deviationPct ?? 50));
  const floor = expected > 0 ? expected * (1 - deviation / 100) : expected - Math.abs(expected) * deviation / 100;
  const mcFloorPnl = input.monteCarloP5FinalEquityIdr - input.capitalIdr;
  const pnlDeviating = input.forwardPnlIdr < Math.min(floor, mcFloorPnl * (input.forwardTrades / Math.max(1, input.backtestTrades)));
  const ddDeviating = input.forwardMaxDrawdownPct > input.backtestMaxDrawdownPct * 1.5 + 5;
  return pnlDeviating || ddDeviating
    ? { status: "menyimpang", expectedPnlIdr: Math.round(expected),
        message: "Hasil forward jauh di bawah rentang backtest/Monte Carlo; periksa strategi, bot tidak dihentikan otomatis." }
    : { status: "sesuai", expectedPnlIdr: Math.round(expected),
        message: "Hasil forward masih dalam rentang yang diharapkan dari backtest." };
}
