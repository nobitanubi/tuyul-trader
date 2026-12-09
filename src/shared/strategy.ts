// Strategi murni (tanpa I/O, deterministik): scalping / dca / grid.
// Dua arah untuk scalping & grid: sinyal naik kuat membuka LONG,
// sinyal turun kuat membuka SHORT. DCA tetap akumulasi LONG berkala.
// Keputusan memakai action buy/sell + direction + intent supaya
// membuka short (sell) tidak tertukar dengan menutup long (sell),
// dan menutup short/cover (buy) tidak tertukar dengan membuka long.
//
// Sinyal sengaja diperketat dari versi lama: ambang momentum jauh di
// atas noise tick, wajib konfirmasi arah beberapa tick + posisi harga
// terhadap SMA pendek, dan keluar posisi tidak lagi hanya karena
// noise kecil (hanya TP/SL atau pembalikan tren yang terkonfirmasi).

export type StrategyKind = "scalping" | "dca" | "grid";
export type Action = "buy" | "sell" | "hold";
export type Direction = "long" | "short";

export interface Position {
  qty: number;
  avgPrice: number;
  /** Arah posisi; data lama tanpa field ini dianggap long. */
  direction?: Direction;
}

export interface StrategyConfig {
  takeProfitPct?: number;
  stopLossPct?: number;
  buySizePct?: number;
  dcaEveryTicks?: number;
  gridBandPct?: number;
  /** Ambang momentum minimum membuka posisi (%). */
  entryThresholdPct?: number;
}

export interface StrategyInput {
  strategy: StrategyKind;
  price: number;
  history: number[];
  position: Position | null;
  config?: StrategyConfig;
  /** Sisa tick cooldown setelah trade terakhir; >0 = belum boleh membuka posisi. */
  cooldownTicksRemaining?: number;
}

export interface StrategyDecision {
  action: Action;
  reason: string;
  sizePct: number;
  /** Arah posisi yang dibuka/ditutup; null saat hold. */
  direction: Direction | null;
  intent: "open" | "close" | null;
}

const DEFAULTS: Record<StrategyKind, Required<StrategyConfig>> = {
  // Risk/reward sehat: target profit 2x stop-loss.
  scalping: { takeProfitPct: 0.9, stopLossPct: 0.45, buySizePct: 25, dcaEveryTicks: 4, gridBandPct: 0.6, entryThresholdPct: 0.25 },
  dca: { takeProfitPct: 10, stopLossPct: 8, buySizePct: 10, dcaEveryTicks: 4, gridBandPct: 0.6, entryThresholdPct: 0.25 },
  grid: { takeProfitPct: 1.2, stopLossPct: 0.6, buySizePct: 20, dcaEveryTicks: 4, gridBandPct: 0.6, entryThresholdPct: 0.25 },
};

/** Level TP/SL per strategi + level risiko; TP selalu > SL (2:1). */
export function strategyExitLevels(
  strategy: StrategyKind,
  risk: string,
): { takeProfitPct: number; stopLossPct: number } {
  const scale = risk.toLowerCase() === "rendah" ? 0.75 : risk.toLowerCase() === "tinggi" ? 1.35 : 1;
  const base = DEFAULTS[strategy];
  return {
    takeProfitPct: Number((base.takeProfitPct * scale).toFixed(4)),
    stopLossPct: Number((base.stopLossPct * scale).toFixed(4)),
  };
}

function hold(reason: string): StrategyDecision {
  return { action: "hold", reason, sizePct: 0, direction: null, intent: null };
}
function open(direction: Direction, reason: string, sizePct: number): StrategyDecision {
  return { action: direction === "long" ? "buy" : "sell", reason, sizePct, direction, intent: "open" };
}
function close(direction: Direction, reason: string): StrategyDecision {
  return { action: direction === "long" ? "sell" : "buy", reason, sizePct: 100, direction, intent: "close" };
}
function sma(values: number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

export interface MarketIndicators {
  smaFast: number;
  smaSlow: number;
  rsi: number;
  momentumPct: number;
  volatilityPct: number;
  trend: "naik" | "turun" | "sideways";
}

/** Indikator nyata dari riwayat harga: SMA 5/20, RSI 14, momentum 5 tick, volatilitas return 14 tick. */
export function computeIndicators(seriesInput: number[]): MarketIndicators | null {
  const series = seriesInput.filter((v) => Number.isFinite(v) && v > 0);
  if (series.length < 6) return null;
  const price = series[series.length - 1];
  const smaFast = sma(series.slice(-5));
  const smaSlow = sma(series.slice(-20));
  const returns: number[] = [];
  for (let i = Math.max(1, series.length - 14); i < series.length; i++) {
    returns.push(((series[i] - series[i - 1]) / series[i - 1]) * 100);
  }
  const gains = returns.reduce((a, r) => a + Math.max(r, 0), 0);
  const losses = returns.reduce((a, r) => a + Math.max(-r, 0), 0);
  const rsi = losses === 0 ? (gains === 0 ? 50 : 100) : 100 - 100 / (1 + gains / losses);
  const anchor = series[Math.max(0, series.length - 6)];
  const momentumPct = ((price - anchor) / anchor) * 100;
  const mean = returns.length ? sma(returns) : 0;
  const volatilityPct = returns.length
    ? Math.sqrt(returns.reduce((a, r) => a + (r - mean) ** 2, 0) / returns.length)
    : 0;
  const trend = price > smaFast && momentumPct > 0.1 ? "naik" : price < smaFast && momentumPct < -0.1 ? "turun" : "sideways";
  return {
    smaFast,
    smaSlow,
    rsi: Number(rsi.toFixed(2)),
    momentumPct: Number(momentumPct.toFixed(4)),
    volatilityPct: Number(volatilityPct.toFixed(4)),
    trend,
  };
}

/**
 * Konfirmasi tren: momentum jendela pendek melewati ambang, mayoritas
 * gerakan terakhir searah, dan harga berada di sisi SMA pendek yang
 * sesuai. Mengembalikan kekuatan momentum bertanda (%).
 */
function trendSignal(series: number[], thresholdPct: number): { direction: Direction; momentumPct: number } | null {
  if (series.length < 9) return null;
  const price = series[series.length - 1];
  const window = series.slice(-9, -1);
  const trough = Math.min(...window);
  const peak = Math.max(...window);
  const risePct = ((price - trough) / trough) * 100;
  const fallPct = ((peak - price) / peak) * 100;
  const direction: Direction = risePct >= fallPct ? "long" : "short";
  const momentumPct = direction === "long" ? risePct : -fallPct;
  if (Math.abs(momentumPct) < thresholdPct) return null;
  // Harga harus masih di ujung gerakan (dekat puncak untuk long,
  // dekat lembah untuk short), bukan sudah berbalik jauh.
  const retracePct = direction === "long" ? ((peak - price) / peak) * 100 : ((price - trough) / trough) * 100;
  if (retracePct > Math.max(0.15, Math.abs(momentumPct) * 0.35)) return null;
  let aligned = 0;
  for (let i = series.length - 3; i < series.length; i++) {
    const move = series[i] - series[i - 1];
    if ((direction === "long" && move > 0) || (direction === "short" && move < 0)) aligned += 1;
  }
  if (aligned < 2) return null;
  const fast = sma(series.slice(-5));
  if (direction === "long" && price <= fast) return null;
  if (direction === "short" && price >= fast) return null;
  const ind = computeIndicators(series);
  if (ind) {
    // Jangan mengejar harga yang sudah jenuh beli/jual menurut RSI,
    // dan arah indikator tidak boleh melawan sinyal.
    if (direction === "long" && (ind.rsi > 78 || ind.trend === "turun")) return null;
    if (direction === "short" && (ind.rsi < 22 || ind.trend === "naik")) return null;
  }
  return { direction, momentumPct };
}

export function decide(input: StrategyInput): StrategyDecision {
  const { strategy, price, history, position } = input;
  const cfg = { ...DEFAULTS[strategy], ...input.config };
  const hasPosition = Boolean(position && position.qty > 0 && position.avgPrice > 0);
  const direction: Direction = position?.direction === "short" ? "short" : "long";
  if (!Number.isFinite(price) || price <= 0) return hold("harga tidak valid");

  const clean = history.filter((h) => Number.isFinite(h) && h > 0);
  const series = [...clean, price];

  if (hasPosition) {
    const rawPct = ((price - position!.avgPrice) / position!.avgPrice) * 100;
    const pnlPct = direction === "long" ? rawPct : -rawPct;
    if (pnlPct <= -cfg.stopLossPct) {
      return close(direction, `stop-loss ${direction}: posisi ${pnlPct.toFixed(2)}% <= -${cfg.stopLossPct}%`);
    }
    if (pnlPct >= cfg.takeProfitPct) {
      return close(direction, `take-profit ${direction}: posisi +${pnlPct.toFixed(2)}% >= ${cfg.takeProfitPct}%`);
    }
    // Pembalikan tren harus lebih kuat dari ambang masuk (hysteresis),
    // bukan noise turun/naik kecil seperti aturan lama.
    if (strategy === "scalping") {
      const ind = computeIndicators(series);
      const reversalThreshold = Math.max(cfg.entryThresholdPct * 1.4, Math.min(0.8, (ind?.volatilityPct ?? 0) * 0.45));
      const reversal = trendSignal(series, reversalThreshold);
      if (reversal && reversal.direction !== direction) {
        return close(direction, `scalping: tren berbalik terkonfirmasi ${reversal.momentumPct.toFixed(3)}%, tutup ${direction}`);
      }
    }
    if (strategy === "grid" && clean.length >= 5) {
      const mid = sma(series.slice(-20));
      const devPct = ((price - mid) / mid) * 100;
      if (direction === "long" && devPct >= cfg.gridBandPct) {
        return close(direction, `grid: harga +${devPct.toFixed(2)}% di atas mid, tutup long di band atas`);
      }
      if (direction === "short" && devPct <= -cfg.gridBandPct) {
        return close(direction, `grid: harga ${devPct.toFixed(2)}% di bawah mid, tutup short di band bawah`);
      }
    }
    // DCA boleh menambah long sesuai jadwal di bawah; strategi lain
    // menahan posisi sampai TP/SL/pembalikan terkonfirmasi.
    if (strategy !== "dca") {
      return hold(`${strategy}: posisi ${direction} ${pnlPct.toFixed(2)}%, menunggu TP ${cfg.takeProfitPct}% / SL -${cfg.stopLossPct}%`);
    }
  }

  const cooldown = Math.max(0, Math.floor(input.cooldownTicksRemaining ?? 0));
  const cooled = cooldown === 0;

  if (strategy === "scalping") {
    if (clean.length < 8) return hold("scalping: riwayat harga belum cukup untuk konfirmasi tren");
    const ind = computeIndicators(series);
    const effectiveThreshold = Math.max(cfg.entryThresholdPct, Math.min(0.6, (ind?.volatilityPct ?? 0) * 0.35));
    const signal = trendSignal(series, effectiveThreshold);
    if (!signal) return hold("scalping: tren belum terkonfirmasi (momentum/SMA/arah tick), tahan");
    if (!cooled) return hold(`scalping: sinyal ${signal.direction} ada, cooldown ${cooldown} tick lagi`);
    return open(
      signal.direction,
      `scalping: tren ${signal.direction === "long" ? "naik" : "turun"} terkonfirmasi ${signal.momentumPct.toFixed(3)}%, buka ${signal.direction}`,
      cfg.buySizePct,
    );
  }

  if (strategy === "dca") {
    if (direction === "short" && hasPosition) return hold("dca: posisi short terbuka, tidak menambah");
    const tick = clean.length;
    if (tick % cfg.dcaEveryTicks !== 0) {
      return hold(`dca: menunggu jadwal beli berikutnya (tick ${tick})`);
    }
    if (!cooled && !hasPosition) return hold(`dca: cooldown ${cooldown} tick lagi`);
    const avg = clean.length ? sma(clean.slice(-20)) : price;
    const dipPct = ((avg - price) / avg) * 100;
    const sizePct = dipPct >= 0.2 ? Math.min(cfg.buySizePct * 1.5, 100) : cfg.buySizePct;
    return open(
      "long",
      dipPct >= 0.2
        ? `dca: jadwal beli + harga ${dipPct.toFixed(2)}% di bawah rata-rata, ukuran dinaikkan`
        : "dca: jadwal beli berkala",
      sizePct,
    );
  }

  // Grid dua arah (mean-reversion): band bawah membuka long bila
  // penurunan mulai berhenti, band atas membuka short bila kenaikan
  // mulai berhenti. Tanpa konfirmasi berhenti, tidak melawan tren.
  if (clean.length < 5) return hold("grid: riwayat harga belum cukup untuk band");
  const mid = sma(series.slice(-20));
  const devPct = ((price - mid) / mid) * 100;
  const last = clean[clean.length - 1];
  const gridInd = computeIndicators(series);
  if (devPct <= -cfg.gridBandPct) {
    if (gridInd && gridInd.rsi > 68) return hold("grid: band bawah tapi RSI masih tinggi, menunggu");
    if (price < last) return hold("grid: di band bawah tapi masih turun, menunggu berhenti");
    if (!cooled) return hold(`grid: cooldown ${cooldown} tick lagi`);
    return open("long", `grid: harga ${devPct.toFixed(2)}% di bawah mid dan berhenti turun, buka long`, cfg.buySizePct);
  }
  if (devPct >= cfg.gridBandPct) {
    if (gridInd && gridInd.rsi < 32) return hold("grid: band atas tapi RSI masih rendah, menunggu");
    if (price > last) return hold("grid: di band atas tapi masih naik, menunggu berhenti");
    if (!cooled) return hold(`grid: cooldown ${cooldown} tick lagi`);
    return open("short", `grid: harga +${devPct.toFixed(2)}% di atas mid dan berhenti naik, buka short`, cfg.buySizePct);
  }
  return hold(`grid: harga ${devPct.toFixed(2)}% dari mid, di dalam band`);
}
