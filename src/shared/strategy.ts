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

import {
  estimateExitCostPct,
  MIN_STOP_LOSS_PCT,
  MIN_TAKE_PROFIT_NET_PCT,
  netPnlPct,
} from "./execution.js";
import { sizedOrderPct } from "./risk.js";
import { EVAL_INTERVAL_MS, volatilityPerMinutePct } from "./timescale.js";

export type StrategyKind = "scalping" | "dca" | "grid";
export type Action = "buy" | "sell" | "hold";
export type Direction = "long" | "short";

/** Satu tranche nyata posisi (grid per level / DCA per beli). */
export interface PositionTranche {
  qty: number;
  /** Harga pokok rata-rata tranche ini (sudah memuat biaya masuk). */
  avgPrice: number;
}

export interface Position {
  qty: number;
  avgPrice: number;
  /** Arah posisi; data lama tanpa field ini dianggap long. */
  direction?: Direction;
  /**
   * Level grid terisi (1..gridLevels); data lama dianggap 1.
   * Bila tranches ada, level = jumlah tranche (sumber kebenaran),
   * field ini hanya fallback data lama.
   */
  level?: number;
  /** Tranche nyata per level/beli; qty+harga masing-masing. */
  tranches?: PositionTranche[];
  /** Partial take-profit posisi ini sudah pernah diambil. */
  partialTpDone?: boolean;
  /**
   * Profit KOTOR % tertinggi vs harga pokok rata-rata episode ini
   * (untuk trailing; dibandingkan dalam bentuk bersih). Di-rebase
   * ke Profit/Loss kini setiap averaging/partial agar puncak episode lama
   * tidak memicu trailing sisa posisi.
   */
  peakPnlPct?: number;
}

export interface StrategyConfig {
  /**
   * Target profit BERSIH (%): tutup bila Profit/Loss bersih estimasi
   * (setelah fee + spread/slippage keluar) mencapai nilai ini.
   */
  takeProfitPct?: number;
  /**
   * Stop-loss KOTOR (%): jarak harga dari harga pokok rata-rata
   * (biaya masuk sudah di harga pokok). Trigger protektif tidak
   * menunggu bersih; kerugian bersih estimasi = SL + biaya keluar.
   */
  stopLossPct?: number;
  /** Cap ukuran order eksplisit (% modal); sizing target-rugi tetap berlaku. */
  buySizePct?: number;
  dcaEveryTicks?: number;
  /** Interval DCA berbasis waktu (ms); dipakai bila nowMs diberikan. */
  dcaIntervalMs?: number;
  /** Maks tranche beli per episode DCA (beli pertama + averaging). */
  dcaMaxTranches?: number;
  gridBandPct?: number;
  /** Jumlah level grid maksimum (multi-level). */
  gridLevels?: number;
  /** Profit/Loss bersih minimum tranche agar exit band grid dieksekusi (%). */
  gridExitMinNetPct?: number;
  /** Ambang momentum minimum membuka posisi (%). */
  entryThresholdPct?: number;
  /** Profit BERSIH % minimum agar trailing kunci profit aktif. */
  trailingArmPct?: number;
  /** Mundur % bersih dari puncak profit yang memicu tutup trailing. */
  trailingGivebackPct?: number;
  /** Level risiko bot untuk sizing target kerugian. */
  risk?: string;
  /** Modal bot (Rp) untuk batas notional minimum sizing. */
  capitalIdr?: number;
  /** Modal sudah terpakai posisi ini (% modal bot). */
  deployedPctOfCapital?: number;
  /** Estimasi biaya keluar (%); default dari volatilitas terukur. */
  exitCostPct?: number;
  /** Interval sampel history (ms); default candle 1m tertutup. */
  sampleIntervalMs?: number;
}

export interface StrategyInput {
  strategy: StrategyKind;
  price: number;
  history: number[];
  position: Position | null;
  config?: StrategyConfig;
  /** Sisa tick cooldown (legacy); >0 = belum boleh membuka/menambah posisi. */
  cooldownTicksRemaining?: number;
  /** Sisa cooldown berbasis waktu (ms); >0 = belum boleh membuka/menambah. Exit tidak pernah diblokir cooldown. */
  cooldownRemainingMs?: number;
  /** Waktu kini (epoch ms) untuk jadwal DCA berbasis waktu. */
  nowMs?: number;
  /** Waktu beli DCA terakhir (epoch ms); null = belum pernah. */
  lastDcaAtMs?: number | null;
}

export interface StrategyDecision {
  action: Action;
  reason: string;
  sizePct: number;
  /** Arah posisi yang dibuka/ditutup; null saat hold. */
  direction: Direction | null;
  intent: "open" | "close" | null;
  /** True bila close hanya sebagian posisi (partial TP / exit per level). */
  partial?: boolean;
  /** Indeks tranche yang ditutup (exit grid per tranche nyata). */
  trancheIndex?: number;
  /** Profit/Loss kotor vs harga pokok (%) saat keputusan dibuat, bila berposisi. */
  grossPnlPct?: number;
  /** Profit/Loss bersih estimasi setelah biaya keluar (%) saat keputusan. */
  netPnlPct?: number;
  /** Estimasi biaya keluar yang dipakai keputusan (%). */
  exitCostPct?: number;
  /** Kerugian bersih maks estimasi order buka ini (% modal bot). */
  maxLossPctOfCapital?: number;
}

/** Cooldown berbasis waktu setelah fill (ms). Exit tidak diblokir. */
export const COOLDOWN_AFTER_TRADE_MS = 60_000;
export const COOLDOWN_AFTER_TAKE_PROFIT_MS = 5 * 60_000;
export const COOLDOWN_AFTER_STOP_LOSS_MS = 15 * 60_000;

type StrategyDefaults = Required<Pick<StrategyConfig,
  "takeProfitPct" | "stopLossPct" | "dcaEveryTicks" | "dcaIntervalMs"
  | "dcaMaxTranches" | "gridLevels" | "gridBandPct" | "gridExitMinNetPct"
  | "entryThresholdPct" | "trailingArmPct" | "trailingGivebackPct">>;
const DEFAULTS: Record<StrategyKind, StrategyDefaults> = {
  // TP = target BERSIH, SL = jarak kotor. Scalping dasar: TP bersih
  // 0,6 vs rugi bersih saat SL ~0,425 (0,3+biaya keluar 0,125)
  // -> rasio bersih ~1,41, impas ~41% win-rate.
  scalping: { takeProfitPct: 0.6, stopLossPct: 0.3, dcaEveryTicks: 4, dcaIntervalMs: 300_000, dcaMaxTranches: 5, gridLevels: 4, gridBandPct: 0.45, gridExitMinNetPct: 0.05, entryThresholdPct: 0.2, trailingArmPct: 0.24, trailingGivebackPct: 0.12 },
  dca: { takeProfitPct: 10, stopLossPct: 8, dcaEveryTicks: 4, dcaIntervalMs: 300_000, dcaMaxTranches: 5, gridLevels: 4, gridBandPct: 0.45, gridExitMinNetPct: 0.05, entryThresholdPct: 0.2, trailingArmPct: 4, trailingGivebackPct: 1.5 },
  grid: { takeProfitPct: 0.9, stopLossPct: 0.45, dcaEveryTicks: 4, dcaIntervalMs: 300_000, dcaMaxTranches: 5, gridLevels: 4, gridBandPct: 0.45, gridExitMinNetPct: 0.05, entryThresholdPct: 0.2, trailingArmPct: 0.36, trailingGivebackPct: 0.18 },
};

export type AssetProfileLabel = "belum terukur" | "tenang" | "normal" | "volatil" | "sangat volatil";

export interface AssetProfile {
  label: AssetProfileLabel;
  /** Volatilitas terukur aset itu sendiri (% per tick); null bila riwayat belum cukup. */
  volatilityPct: number | null;
  entryThresholdPct: number;
  takeProfitPct: number;
  stopLossPct: number;
  trailingArmPct: number;
  trailingGivebackPct: number;
  gridBandPct: number;
  /** Interval sampel volatilitas profil ini (ms); 60.000 = candle 1m live. */
  intervalMs: number;
  /** Volatilitas ternormalisasi per menit (%) untuk label/banding antar-timescale. */
  volatilityPerMinutePct: number | null;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const r4 = (v: number) => Number(v.toFixed(4));

/**
 * Profil per aset dari volatilitas TERUKUR aset itu sendiri
 * (simpangan return per tick dari riwayat harga bot), bukan label
 * nama aset. Aset tenang (mis. BTC/ETH saat pasar sepi) mendapat
 * ambang masuk + TP/SL lebih rapat sehingga target tidak kejauhan;
 * aset volatil mendapat ruang lebih lebar agar tidak kena noise.
 * Faktor diskalakan akar volatilitas terhadap acuan 0,05%/menit dan
 * dibatasi 0,6x–1,8x; TP selalu 2x SL untuk scalping/grid.
 * Tanpa riwayat cukup: profil dasar strategi (label belum terukur).
 */
export function assetProfile(
  strategy: StrategyKind,
  risk: string,
  volatilityPct?: number | null,
  intervalMs: number = EVAL_INTERVAL_MS,
): AssetProfile {
  const riskScale = risk.toLowerCase() === "rendah" ? 0.8 : risk.toLowerCase() === "tinggi" ? 1.25 : 1;
  const base = DEFAULTS[strategy];
  const safeIntervalMs = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : EVAL_INTERVAL_MS;
  const vol = volatilityPct !== null && volatilityPct !== undefined && Number.isFinite(volatilityPct) && volatilityPct > 0
    ? volatilityPct
    : null;
  // Label & faktor profil dari volatilitas PER MENIT agar candle
  // 15m/1d tidak otomatis "sangat volatil" hanya karena intervalnya
  // panjang. Ambang gerak (entry/grid) tetap dalam % yang sama
  // karena TP/SL beku juga % yang sama; yang berubah antar-
  // timescale adalah durasi jendela & frekuensi sinyal, dan itu
  // dilabeli eksplisit (intervalMs), bukan disembunyikan.
  const volPerMinute = volatilityPerMinutePct(vol, safeIntervalMs);
  const volFactor = volPerMinute === null ? 1 : clamp(Math.sqrt(volPerMinute / 0.05), 0.6, 1.8);
  const label: AssetProfileLabel = volPerMinute === null
    ? "belum terukur"
    : volPerMinute < 0.035 ? "tenang" : volPerMinute < 0.09 ? "normal" : volPerMinute < 0.2 ? "volatil" : "sangat volatil";
  // DCA jangka panjang: TP/SL tidak dirapatkan mengikuti tick.
  const exitFactor = strategy === "dca" ? riskScale : clamp(volFactor * riskScale, 0.5, 2.1);
  // Lantai biaya roundtrip: profil rapat tidak boleh mengusulkan
  // TP bersih/SL di bawah gesekan transaksi (TP minimal 2x lantai
  // SL agar rasio bersih tetap sehat pada profil paling rapat).
  const stopLossPct = r4(Math.max(MIN_STOP_LOSS_PCT, base.stopLossPct * exitFactor));
  const takeProfitPct = r4(Math.max(
    MIN_TAKE_PROFIT_NET_PCT,
    strategy === "dca" ? 0 : stopLossPct * 2,
    base.takeProfitPct * exitFactor,
  ));
  return {
    label,
    volatilityPct: vol === null ? null : r4(vol),
    entryThresholdPct: r4(clamp(base.entryThresholdPct * volFactor, 0.1, 0.45)),
    takeProfitPct,
    stopLossPct,
    // Trailing aktif setelah ~40% target tercapai, mundur ~20% target
    // dari puncak = kunci profit (bukan menunggu TP penuh).
    trailingArmPct: r4(takeProfitPct * 0.4),
    trailingGivebackPct: r4(Math.max(0.05, takeProfitPct * 0.2)),
    gridBandPct: r4(clamp(base.gridBandPct * volFactor, 0.25, 0.9)),
    intervalMs: safeIntervalMs,
    volatilityPerMinutePct: volPerMinute === null ? null : r4(volPerMinute),
  };
}

/** Level TP/SL per strategi + risiko + volatilitas aset; TP > SL. */
export function strategyExitLevels(
  strategy: StrategyKind,
  risk: string,
  volatilityPct?: number | null,
  intervalMs: number = EVAL_INTERVAL_MS,
): { takeProfitPct: number; stopLossPct: number } {
  const profile = assetProfile(strategy, risk, volatilityPct, intervalMs);
  return { takeProfitPct: profile.takeProfitPct, stopLossPct: profile.stopLossPct };
}

function hold(reason: string): StrategyDecision {
  return { action: "hold", reason, sizePct: 0, direction: null, intent: null };
}
function open(direction: Direction, reason: string, sizePct: number): StrategyDecision {
  return { action: direction === "long" ? "buy" : "sell", reason, sizePct, direction, intent: "open" };
}
function close(direction: Direction, reason: string, sizePct = 100): StrategyDecision {
  return {
    action: direction === "long" ? "sell" : "buy", reason,
    sizePct, direction, intent: "close", partial: sizePct < 100,
  };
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

/** Indikator nyata dari riwayat harga: SMA5/20, RSI14, momentum 5 sampel, volatilitas return 14 sampel. Sampel live = close candle 1m tertutup; backtest = close candle intervalnya. */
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

export interface StrategyRecommendation {
  strategy: StrategyKind;
  risk: "rendah" | "sedang";
  /** Modal saran (Rp), porsi kecil dari saldo paper akun. */
  capitalIdr: number;
  capitalPct: number;
  profileLabel: AssetProfileLabel;
  reasons: string[];
}

/**
 * Rekomendasi cerdas berbasis indikator (aturan deterministik dari
 * tren/volatilitas/RSI/momentum data pasar nyata) — BUKAN model AI
 * eksternal dan bukan janji profit. Indikator dihitung dari candle
 * 1 menit 60 terakhir, jadi ambang volatilitasnya per menit.
 * Risiko tidak pernah direkomendasikan "tinggi".
 */
export interface RecommendationContext {
  /** Pair aset yang dianalisis, mis. "ETH/USDT". */
  pair: string;
  /** Harga kini aset itu (USDT) dari testnet. */
  price: number | null;
  /** Perubahan harga aset itu selama jendela candle (%). */
  changePct: number | null;
  /** Jumlah candle 1m yang benar-benar dipakai. */
  candleCount: number;
}

export function recommendStrategy(
  ind: MarketIndicators,
  balanceIdr: number,
  context?: RecommendationContext,
): StrategyRecommendation {
  const vol = ind.volatilityPct;
  const profileLabel: AssetProfileLabel =
    vol < 0.03 ? "tenang" : vol < 0.08 ? "normal" : vol < 0.18 ? "volatil" : "sangat volatil";
  const fmt = (v: number, d = 2) => v.toFixed(d).replace(".", ",");
  const smaGapPct = ind.smaSlow > 0 ? ((ind.smaFast - ind.smaSlow) / ind.smaSlow) * 100 : 0;
  const base: string[] = [];
  if (context) {
    const priceText = context.price !== null && context.price > 0
      ? `${context.price.toLocaleString("id-ID", { maximumFractionDigits: context.price >= 100 ? 2 : 6 })} USDT`
      : "harga kini tidak tersedia";
    const changeText = context.changePct !== null
      ? `berubah ${context.changePct >= 0 ? "+" : ""}${fmt(context.changePct)}% dalam ${context.candleCount} candle 1 menit terakhir`
      : `dari ${context.candleCount} candle 1 menit terakhir`;
    base.push(`${context.pair} kini ${priceText}, ${changeText}.`);
  }
  base.push(
    `Tren ${ind.trend}, SMA5 ${smaGapPct >= 0 ? "di atas" : "di bawah"} SMA20 (${smaGapPct >= 0 ? "+" : ""}${fmt(smaGapPct)}%), momentum ${ind.momentumPct >= 0 ? "+" : ""}${fmt(ind.momentumPct)}%, RSI ${fmt(ind.rsi, 0)}, volatilitas ${profileLabel} (${fmt(vol, 3)}%/menit).`,
  );
  let strategy: StrategyKind;
  let risk: "rendah" | "sedang";
  let capitalPct: number;
  if (vol >= 0.18) {
    strategy = "dca"; risk = "rendah"; capitalPct = 3;
    base.push("Pasar sangat volatil: akumulasi bertahap (DCA) risiko rendah lebih aman daripada mengejar gerakan.");
  } else if (ind.rsi >= 72) {
    strategy = "dca"; risk = "rendah"; capitalPct = 5;
    base.push("RSI jenuh beli: jangan mengejar harga dengan scalping, DCA bertahap lebih masuk akal.");
  } else if (ind.rsi <= 28) {
    strategy = "dca"; risk = "rendah"; capitalPct = 5;
    base.push("RSI jenuh jual: akumulasi bertahap (DCA) sambil menunggu tren berbalik terkonfirmasi.");
  } else if (ind.trend !== "sideways" && Math.abs(ind.momentumPct) >= 0.2) {
    strategy = "scalping";
    risk = vol >= 0.08 ? "rendah" : "sedang";
    capitalPct = risk === "sedang" ? 10 : 5;
    base.push(`Tren ${ind.trend} terkonfirmasi momentum: scalping dua arah bisa mengikuti arah tren.`);
  } else if (ind.trend === "sideways") {
    strategy = "grid";
    risk = vol >= 0.08 ? "rendah" : "sedang";
    capitalPct = risk === "sedang" ? 10 : 5;
    base.push("Harga bergerak menyamping (sideways): grid memanfaatkan ayunan dalam rentang.");
  } else {
    strategy = "grid"; risk = "rendah"; capitalPct = 5;
    base.push("Sinyal tren belum kuat: grid risiko rendah sambil menunggu konfirmasi arah.");
  }
  const balance = Number.isFinite(balanceIdr) && balanceIdr > 0 ? balanceIdr : 10_000_000;
  const rounded = Math.round((balance * capitalPct) / 100 / 50_000) * 50_000;
  const capitalIdr = Math.min(balance, Math.max(100_000, rounded));
  base.push(`Modal saran ${capitalPct}% dari saldo paper akun, dibulatkan.`);
  return { strategy, risk, capitalIdr, capitalPct, profileLabel, reasons: base };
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
  const measuredVol = computeIndicators([...history.filter((h) => Number.isFinite(h) && h > 0), price])?.volatilityPct ?? null;
  const profile = assetProfile(strategy, input.config?.risk ?? "sedang", measuredVol, input.config?.sampleIntervalMs ?? EVAL_INTERVAL_MS);
  const cfg = {
    ...DEFAULTS[strategy],
    entryThresholdPct: profile.entryThresholdPct,
    takeProfitPct: profile.takeProfitPct,
    stopLossPct: profile.stopLossPct,
    trailingArmPct: profile.trailingArmPct,
    trailingGivebackPct: profile.trailingGivebackPct,
    gridBandPct: profile.gridBandPct,
    ...input.config,
  };
  const hasPosition = Boolean(position && position.qty > 0 && position.avgPrice > 0);
  const direction: Direction = position?.direction === "short" ? "short" : "long";
  if (!Number.isFinite(price) || price <= 0) return hold("harga tidak valid");

  const clean = history.filter((h) => Number.isFinite(h) && h > 0);
  const series = [...clean, price];
  const cooldownTicks = Math.max(0, Math.floor(input.cooldownTicksRemaining ?? 0));
  const cooldownMs = Math.max(0, Math.floor(input.cooldownRemainingMs ?? 0));
  const cooled = cooldownTicks === 0 && cooldownMs === 0;
  const cooldownText = cooldownMs > 0
    ? `cooldown ±${Math.max(1, Math.ceil(cooldownMs / 1000))} detik lagi`
    : `cooldown ${cooldownTicks} tick lagi`;
  // Tranche nyata adalah sumber kebenaran level/jumlah beli episode;
  // counter level lama hanya fallback bila tranche belum tercatat.
  const tranches = (position?.tranches ?? []).filter(
    (t) => Number.isFinite(t.qty) && t.qty > 0 && Number.isFinite(t.avgPrice) && t.avgPrice > 0,
  );
  const level = tranches.length > 0
    ? tranches.length
    : Math.max(1, Math.floor(position?.level ?? 1));
  const deployedRatio = cfg.deployedPctOfCapital !== undefined
    ? Math.min(1, Math.max(0.05, cfg.deployedPctOfCapital / 100))
    : 0.25;
  const exitCostPct = cfg.exitCostPct !== undefined && Number.isFinite(cfg.exitCostPct) && cfg.exitCostPct >= 0
    ? cfg.exitCostPct
    : estimateExitCostPct(measuredVol, deployedRatio);
  const fmt = (v: number) => v.toFixed(2).replace(".", ",");

  // Sizing target kerugian: SL melebar -> ukuran mengecil.
  const sizing = (targetMultiplier = 1) => sizedOrderPct({
    strategy,
    risk: cfg.risk ?? "sedang",
    stopLossPct: cfg.stopLossPct,
    exitCostPct,
    capitalIdr: cfg.capitalIdr,
    deployedPctOfCapital: cfg.deployedPctOfCapital,
    maxSizePctOverride: cfg.buySizePct,
    targetMultiplier,
  });
  const openSized = (
    dir: Direction, reason: string, targetMultiplier = 1,
  ): StrategyDecision => {
    const sized = sizing(targetMultiplier);
    if (!(sized.sizePct > 0)) return hold(`${strategy}: sinyal ${dir} ada tetapi ${sized.reason}`);
    return {
      ...open(dir, `${reason}; ${sized.reason}`, sized.sizePct),
      exitCostPct,
      maxLossPctOfCapital: sized.maxLossPctOfCapital,
    };
  };

  if (hasPosition) {
    const rawPct = ((price - position!.avgPrice) / position!.avgPrice) * 100;
    const grossPct = direction === "long" ? rawPct : -rawPct;
    const netPct = netPnlPct(grossPct, direction, exitCostPct);
    const withPnl = (d: StrategyDecision): StrategyDecision => ({
      ...d, grossPnlPct: grossPct, netPnlPct: netPct, exitCostPct,
    });
    // SL protektif KOTOR: trigger tepat pada jarak SL dari harga
    // pokok, tidak digeser biaya keluar (menggesernya ke bersih
    // membuat jarak harga menyempit sebesar biaya dan tersentuh
    // noise sejak entry). Kerugian bersihnya SL + biaya keluar.
    if (grossPct <= -cfg.stopLossPct) {
      return withPnl(close(
        direction,
        `stop-loss ${direction}: posisi kotor ${fmt(grossPct)}% <= -${cfg.stopLossPct}% (bersih estimasi ${fmt(netPct)}% setelah biaya keluar ${fmt(exitCostPct)}%)`,
      ));
    }
    // TP BERSIH: hanya tutup bila hasil setelah biaya keluar
    // mencapai target, bukan sekadar harga referensi menyentuhnya.
    if (netPct >= cfg.takeProfitPct) {
      if (strategy === "dca" && !position!.partialTpDone) {
        return withPnl(close(direction, `partial take-profit dca: tutup 50% posisi, bersih estimasi +${fmt(netPct)}% >= TP bersih ${cfg.takeProfitPct}% (kotor +${fmt(grossPct)}%), sisanya lanjut tanpa beli lagi episode ini`, 50));
      }
      if (strategy === "grid" && level > 1) {
        const tranche = bestTranche(tranches, position!.qty, price, direction, exitCostPct);
        const pct = tranche
          ? Math.round((tranche.qty / position!.qty) * 10_000) / 100
          : Math.round((100 / level) * 100) / 100;
        return withPnl({
          ...close(direction, `grid: take-profit bersih +${fmt(netPct)}% >= ${cfg.takeProfitPct}%, tutup satu tranche nyata ${fmt(pct)}% posisi (level ${level})`, pct),
          trancheIndex: tranche?.index,
        });
      }
      return withPnl(close(direction, `take-profit ${direction}: bersih estimasi +${fmt(netPct)}% >= TP bersih ${cfg.takeProfitPct}% (kotor +${fmt(grossPct)}%, biaya keluar ${fmt(exitCostPct)}%)`));
    }
    // Trailing kunci profit BERSIH: puncak bersih pernah mencapai
    // ambang aktif, lalu mundur sejauh giveback -> tutup. Kunci
    // minimum = arm - giveback > 0 pada profil bawaan, jadi
    // trailing tidak lagi mengunci hasil bersih negatif; bila harga
    // gap melewati kunci sampai negatif, tetap tutup membatasi
    // rugi dan labelnya jujur (bukan "kunci profit").
    const peakGrossPct = Math.max(position!.peakPnlPct ?? grossPct, grossPct);
    const peakNetPct = netPnlPct(peakGrossPct, direction, exitCostPct);
    if (
      peakNetPct >= cfg.trailingArmPct &&
      netPct <= peakNetPct - cfg.trailingGivebackPct
    ) {
      return withPnl(close(
        direction,
        netPct > 0
          ? `trailing ${direction}: kunci profit bersih +${fmt(netPct)}% (puncak bersih +${fmt(peakNetPct)}%, mundur >= ${cfg.trailingGivebackPct}%)`
          : `trailing ${direction}: puncak bersih +${fmt(peakNetPct)}% hilang, tutup batasi rugi bersih ${fmt(netPct)}% (bukan kunci profit)`,
      ));
    }
    // Pembalikan tren harus lebih kuat dari ambang masuk (hysteresis),
    // bukan noise turun/naik kecil seperti aturan lama.
    if (strategy === "scalping") {
      const ind = computeIndicators(series);
      const reversalThreshold = Math.max(cfg.entryThresholdPct * 1.4, Math.min(0.8, (ind?.volatilityPct ?? 0) * 0.45));
      const reversal = trendSignal(series, reversalThreshold);
      if (reversal && reversal.direction !== direction) {
        return withPnl(close(direction, `scalping: tren berbalik terkonfirmasi ${reversal.momentumPct.toFixed(3)}%, tutup ${direction} (bersih estimasi ${fmt(netPct)}%)`));
      }
    }
    let gridNote = "";
    if (strategy === "grid" && clean.length >= 5) {
      const mid = sma(series.slice(-20));
      const devPct = ((price - mid) / mid) * 100;
      const atExitBand = direction === "long"
        ? devPct >= cfg.gridBandPct
        : devPct <= -cfg.gridBandPct;
      if (atExitBand) {
        // Exit band hanya bila tranche yang ditutup benar-benar
        // untung bersih minimum; band tercapai tetapi bersih masih
        // negatif/kecil = tahan berlabel jujur, SL/TP tetap mengawal.
        const tranche = bestTranche(tranches, position!.qty, price, direction, exitCostPct);
        const trancheNetPct = tranche ? tranche.netPct : netPct;
        if (trancheNetPct >= cfg.gridExitMinNetPct) {
          const pct = tranche
            ? Math.round((tranche.qty / position!.qty) * 10_000) / 100
            : Math.round((100 / level) * 100) / 100;
          return withPnl({
            ...close(
              direction,
              `grid: harga ${devPct >= 0 ? "+" : ""}${fmt(devPct)}% dari mid di band keluar, tutup satu tranche nyata ${fmt(pct)}% ${direction} (level ${level}, bersih tranche +${fmt(trancheNetPct)}% >= minimum ${cfg.gridExitMinNetPct}%)`,
              pct,
            ),
            trancheIndex: tranche?.index,
          });
        }
        gridNote = `; band keluar tercapai tetapi bersih tranche ${fmt(trancheNetPct)}% < minimum ${cfg.gridExitMinNetPct}%, exit band ditahan (risiko: posisi tetap terbuka dikawal TP bersih/SL)`;
      }
      // Multi-level: level berikutnya hanya pada kelipatan band
      // berikutnya dari mid (level 2 = 2 band, level 3 = 3 band)
      // DAN harga sudah bergerak minimal satu band dari harga pokok
      // tranche terakhir. Tanpa konfirmasi berhenti tidak menambah.
      const maxLevels = Math.max(1, Math.floor(cfg.gridLevels));
      const lastPrice = clean[clean.length - 1];
      if (!atExitBand && level < maxLevels) {
        const nextBand = cfg.gridBandPct * (level + 1);
        const lastTranche = tranches[tranches.length - 1];
        const spacedFromLast = !lastTranche || (direction === "long"
          ? price <= lastTranche.avgPrice * (1 - cfg.gridBandPct / 100)
          : price >= lastTranche.avgPrice * (1 + cfg.gridBandPct / 100));
        const deepEnough = direction === "long" ? devPct <= -nextBand : devPct >= nextBand;
        const stopped = direction === "long" ? price >= lastPrice : price <= lastPrice;
        if (deepEnough && spacedFromLast && stopped) {
          if (!cooled) {
            return withPnl(hold(`grid: level ${level + 1}/${maxLevels} terpicu tetapi ${cooldownText}`));
          }
          return withPnl(openSized(
            direction,
            `grid: level ${level + 1}/${maxLevels}, harga ${fmt(devPct)}% dari mid (target ${fmt(nextBand)}% = ${level + 1} band) dan berhenti ${direction === "long" ? "turun" : "naik"}, tambah ${direction}`,
          ));
        }
      }
    }
    // DCA boleh menambah long sesuai jadwal di bawah; strategi lain
    // menahan posisi sampai TP bersih/SL/pembalikan terkonfirmasi.
    if (strategy !== "dca") {
      const trailNote = peakNetPct >= cfg.trailingArmPct
        ? `, trailing aktif kunci bersih >= +${fmt(Math.max(0, peakNetPct - cfg.trailingGivebackPct))}%`
        : "";
      return withPnl(hold(
        `${strategy}: posisi ${direction} kotor ${fmt(grossPct)}% / bersih estimasi ${fmt(netPct)}%, menunggu TP bersih ${cfg.takeProfitPct}% / SL kotor -${cfg.stopLossPct}%${trailNote}${gridNote}`,
      ));
    }
  }

  if (strategy === "scalping") {
    if (clean.length < 8) return hold("scalping: riwayat harga belum cukup untuk konfirmasi tren");
    const ind = computeIndicators(series);
    const effectiveThreshold = Math.max(cfg.entryThresholdPct, Math.min(0.6, (ind?.volatilityPct ?? 0) * 0.35));
    const signal = trendSignal(series, effectiveThreshold);
    if (!signal) return hold("scalping: tren belum terkonfirmasi (momentum/SMA/arah tick), tahan");
    if (!cooled) return hold(`scalping: sinyal ${signal.direction} ada, ${cooldownText}`);
    return openSized(
      signal.direction,
      `scalping: tren ${signal.direction === "long" ? "naik" : "turun"} terkonfirmasi ${signal.momentumPct.toFixed(3)}%, buka ${signal.direction}`,
    );
  }

  if (strategy === "dca") {
    if (direction === "short" && hasPosition) return hold("dca: posisi short terbuka, tidak menambah");
    // Cooldown berlaku juga berposisi (averaging) dan setelah
    // partial TP; exit di atas tidak pernah diblokir cooldown.
    if (!cooled) return hold(`dca: ${cooldownText}, tidak ${hasPosition ? "menambah" : "membuka"} posisi`);
    if (hasPosition && position!.partialTpDone) {
      return hold("dca: partial take-profit episode ini sudah diambil, tidak beli lagi sampai posisi flat (sisa dikawal TP bersih/trailing/SL)");
    }
    const episodeTranches = hasPosition ? Math.max(1, tranches.length || 1) : 0;
    const maxTranches = Math.max(1, Math.floor(cfg.dcaMaxTranches));
    if (hasPosition && episodeTranches >= maxTranches) {
      return hold(`dca: batas averaging episode tercapai (${episodeTranches}/${maxTranches} tranche), tidak menambah sampai posisi flat`);
    }
    if (input.nowMs !== undefined) {
      const intervalMs = Math.max(1_000, cfg.dcaIntervalMs);
      const lastAt = input.lastDcaAtMs ?? null;
      if (lastAt !== null && input.nowMs - lastAt < intervalMs) {
        const waitMin = Math.max(1, Math.ceil((intervalMs - (input.nowMs - lastAt)) / 60_000));
        return hold(`dca: jadwal waktu berikutnya ±${waitMin} menit lagi (interval ${Math.round(intervalMs / 60_000)} menit)`);
      }
    } else {
      const tick = clean.length;
      if (tick % cfg.dcaEveryTicks !== 0) {
        return hold(`dca: menunggu jadwal beli berikutnya (tick ${tick})`);
      }
    }
    // Filter tren/RSI (hanya bila riwayat cukup untuk SMA20):
    // averaging dilarang saat downtrend terkonfirmasi (SMA5<SMA20,
    // momentum <= -0,3%, RSI < 35) agar tidak menghabiskan episode
    // menangkap pisau jatuh; beli pertama dilarang saat jenuh beli.
    const ind = clean.length >= 20 ? computeIndicators(series) : null;
    if (ind && !hasPosition && ind.rsi >= 75) {
      return hold(`dca: RSI ${fmt(ind.rsi)} jenuh beli, beli pertama ditunda`);
    }
    if (ind && hasPosition && ind.smaFast < ind.smaSlow && ind.momentumPct <= -0.3 && ind.rsi < 35) {
      return hold(
        `dca: downtrend terkonfirmasi (SMA5 di bawah SMA20, momentum ${fmt(ind.momentumPct)}%, RSI ${fmt(ind.rsi)}), averaging ditunda episode ${episodeTranches}/${maxTranches} tranche`,
      );
    }
    if (hasPosition) {
      const grossPct = ((price - position!.avgPrice) / position!.avgPrice) * 100;
      if (grossPct >= cfg.takeProfitPct / 2) {
        return hold(`dca: posisi sudah +${fmt(grossPct)}% kotor (≥ separuh TP), tidak menambah mendekati target`);
      }
    }
    const avg = clean.length ? sma(clean.slice(-20)) : price;
    const dipPct = ((avg - price) / avg) * 100;
    const dipBoost = dipPct >= 0.2 && !(ind && ind.trend === "turun");
    return openSized(
      "long",
      dipBoost
        ? `dca: jadwal beli tranche ${episodeTranches + 1}/${maxTranches} + harga ${fmt(dipPct)}% di bawah rata-rata, target risiko dinaikkan 1,5x dalam cap`
        : `dca: jadwal beli berkala tranche ${episodeTranches + 1}/${maxTranches}`,
      dipBoost ? 1.5 : 1,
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
    if (!cooled) return hold(`grid: ${cooldownText}`);
    return openSized("long", `grid: harga ${fmt(devPct)}% di bawah mid dan berhenti turun, buka long level 1`);
  }
  if (devPct >= cfg.gridBandPct) {
    if (gridInd && gridInd.rsi < 32) return hold("grid: band atas tapi RSI masih rendah, menunggu");
    if (price > last) return hold("grid: di band atas tapi masih naik, menunggu berhenti");
    if (!cooled) return hold(`grid: ${cooldownText}`);
    return openSized("short", `grid: harga +${fmt(devPct)}% di atas mid dan berhenti naik, buka short level 1`);
  }
  return hold(`grid: harga ${fmt(devPct)}% dari mid, di dalam band`);
}

/** Tranche dengan Profit/Loss bersih terbaik (yang layak keluar duluan). */
function bestTranche(
  tranches: PositionTranche[],
  totalQty: number,
  price: number,
  direction: Direction,
  exitCostPct: number,
): { index: number; qty: number; netPct: number } | null {
  if (tranches.length === 0 || !(totalQty > 0)) return null;
  let best: { index: number; qty: number; netPct: number } | null = null;
  tranches.forEach((t, index) => {
    const raw = ((price - t.avgPrice) / t.avgPrice) * 100;
    const gross = direction === "long" ? raw : -raw;
    const net = netPnlPct(gross, direction, exitCostPct);
    if (!best || net > best.netPct) best = { index, qty: Math.min(t.qty, totalQty), netPct: net };
  });
  return best;
}
