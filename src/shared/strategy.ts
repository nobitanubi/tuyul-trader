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
  /** Level grid terisi (1..gridLevels); data lama dianggap 1. */
  level?: number;
  /** Partial take-profit posisi ini sudah pernah diambil. */
  partialTpDone?: boolean;
  /** Profit % tertinggi yang pernah dicapai posisi ini (untuk trailing). */
  peakPnlPct?: number;
}

export interface StrategyConfig {
  takeProfitPct?: number;
  stopLossPct?: number;
  buySizePct?: number;
  dcaEveryTicks?: number;
  /** Interval DCA berbasis waktu (ms); dipakai bila nowMs diberikan. */
  dcaIntervalMs?: number;
  gridBandPct?: number;
  /** Jumlah level grid maksimum (multi-level). */
  gridLevels?: number;
  /** Ambang momentum minimum membuka posisi (%). */
  entryThresholdPct?: number;
  /** Profit % minimum agar trailing kunci profit aktif. */
  trailingArmPct?: number;
  /** Mundur % dari puncak profit yang memicu tutup trailing. */
  trailingGivebackPct?: number;
}

export interface StrategyInput {
  strategy: StrategyKind;
  price: number;
  history: number[];
  position: Position | null;
  config?: StrategyConfig;
  /** Sisa tick cooldown setelah trade terakhir; >0 = belum boleh membuka posisi. */
  cooldownTicksRemaining?: number;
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
}

const DEFAULTS: Record<StrategyKind, Required<StrategyConfig>> = {
  // Risk/reward sehat: target profit 2x stop-loss.
  scalping: { takeProfitPct: 0.6, stopLossPct: 0.3, buySizePct: 25, dcaEveryTicks: 4, dcaIntervalMs: 300_000, gridLevels: 4, gridBandPct: 0.45, entryThresholdPct: 0.2, trailingArmPct: 0.24, trailingGivebackPct: 0.12 },
  dca: { takeProfitPct: 10, stopLossPct: 8, buySizePct: 10, dcaEveryTicks: 4, dcaIntervalMs: 300_000, gridLevels: 4, gridBandPct: 0.45, entryThresholdPct: 0.2, trailingArmPct: 4, trailingGivebackPct: 1.5 },
  grid: { takeProfitPct: 0.9, stopLossPct: 0.45, buySizePct: 20, dcaEveryTicks: 4, dcaIntervalMs: 300_000, gridLevels: 4, gridBandPct: 0.45, entryThresholdPct: 0.2, trailingArmPct: 0.36, trailingGivebackPct: 0.18 },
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
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const r4 = (v: number) => Number(v.toFixed(4));

/**
 * Profil per aset dari volatilitas TERUKUR aset itu sendiri
 * (simpangan return per tick dari riwayat harga bot), bukan label
 * nama aset. Aset tenang (mis. BTC/ETH saat pasar sepi) mendapat
 * ambang masuk + TP/SL lebih rapat sehingga target tidak kejauhan;
 * aset volatil mendapat ruang lebih lebar agar tidak kena noise.
 * Faktor diskalakan akar volatilitas terhadap acuan 0,05%/tick dan
 * dibatasi 0,6x–1,8x; TP selalu 2x SL untuk scalping/grid.
 * Tanpa riwayat cukup: profil dasar strategi (label belum terukur).
 */
export function assetProfile(
  strategy: StrategyKind,
  risk: string,
  volatilityPct?: number | null,
): AssetProfile {
  const riskScale = risk.toLowerCase() === "rendah" ? 0.8 : risk.toLowerCase() === "tinggi" ? 1.25 : 1;
  const base = DEFAULTS[strategy];
  const vol = volatilityPct !== null && volatilityPct !== undefined && Number.isFinite(volatilityPct) && volatilityPct > 0
    ? volatilityPct
    : null;
  const volFactor = vol === null ? 1 : clamp(Math.sqrt(vol / 0.05), 0.6, 1.8);
  const label: AssetProfileLabel = vol === null
    ? "belum terukur"
    : vol < 0.035 ? "tenang" : vol < 0.09 ? "normal" : vol < 0.2 ? "volatil" : "sangat volatil";
  // DCA jangka panjang: TP/SL tidak dirapatkan mengikuti tick.
  const exitFactor = strategy === "dca" ? riskScale : clamp(volFactor * riskScale, 0.5, 2.1);
  const takeProfitPct = r4(base.takeProfitPct * exitFactor);
  const stopLossPct = r4(base.stopLossPct * exitFactor);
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
  };
}

/** Level TP/SL per strategi + risiko + volatilitas aset; TP > SL. */
export function strategyExitLevels(
  strategy: StrategyKind,
  risk: string,
  volatilityPct?: number | null,
): { takeProfitPct: number; stopLossPct: number } {
  const profile = assetProfile(strategy, risk, volatilityPct);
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
  const profile = assetProfile(strategy, "sedang", measuredVol);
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
  const cooldown = Math.max(0, Math.floor(input.cooldownTicksRemaining ?? 0));
  const cooled = cooldown === 0;
  const level = Math.max(1, Math.floor(position?.level ?? 1));

  if (hasPosition) {
    const rawPct = ((price - position!.avgPrice) / position!.avgPrice) * 100;
    const pnlPct = direction === "long" ? rawPct : -rawPct;
    if (pnlPct <= -cfg.stopLossPct) {
      return close(direction, `stop-loss ${direction}: posisi ${pnlPct.toFixed(2)}% <= -${cfg.stopLossPct}%`);
    }
    if (pnlPct >= cfg.takeProfitPct) {
      if (strategy === "dca" && !position!.partialTpDone) {
        return close(direction, `partial take-profit dca: tutup 50% posisi +${pnlPct.toFixed(2)}% >= ${cfg.takeProfitPct}%, sisanya lanjut`, 50);
      }
      if (strategy === "grid" && level > 1) {
        const pct = Math.round((100 / level) * 100) / 100;
        return close(direction, `grid: take-profit level ${level}, tutup ${pct}% posisi +${pnlPct.toFixed(2)}%`, pct);
      }
      return close(direction, `take-profit ${direction}: posisi +${pnlPct.toFixed(2)}% >= ${cfg.takeProfitPct}%`);
    }
    // Trailing kunci profit: pernah untung >= ambang aktif, lalu
    // mundur sejauh giveback dari puncak -> tutup, kunci sisanya.
    const peakPnlPct = Math.max(position!.peakPnlPct ?? pnlPct, pnlPct);
    if (
      peakPnlPct >= cfg.trailingArmPct &&
      pnlPct > 0 &&
      pnlPct <= peakPnlPct - cfg.trailingGivebackPct
    ) {
      return close(
        direction,
        `trailing ${direction}: kunci profit +${pnlPct.toFixed(2)}% (puncak +${peakPnlPct.toFixed(2)}%, mundur >= ${cfg.trailingGivebackPct}%)`,
      );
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
      const exitPct = Math.round((100 / level) * 100) / 100;
      if (direction === "long" && devPct >= cfg.gridBandPct) {
        return close(direction, `grid: harga +${devPct.toFixed(2)}% di atas mid, tutup ${exitPct}% long (level ${level}) di band atas`, exitPct);
      }
      if (direction === "short" && devPct <= -cfg.gridBandPct) {
        return close(direction, `grid: harga ${devPct.toFixed(2)}% di bawah mid, tutup ${exitPct}% short (level ${level}) di band bawah`, exitPct);
      }
      // Multi-level: harga menembus band lebih dalam (level berikutnya
      // = kelipatan band) dan mulai berhenti -> tambah satu level,
      // maks gridLevels. Tanpa konfirmasi berhenti tidak menambah.
      const maxLevels = Math.max(1, Math.floor(cfg.gridLevels));
      const lastPrice = clean[clean.length - 1];
      if (level < maxLevels && cooled) {
        const nextBand = cfg.gridBandPct * level;
        if (direction === "long" && devPct <= -nextBand && price >= lastPrice) {
          return open("long", `grid: level ${level + 1}/${maxLevels}, harga ${devPct.toFixed(2)}% di bawah mid dan berhenti turun, tambah long`, cfg.buySizePct);
        }
        if (direction === "short" && devPct >= nextBand && price <= lastPrice) {
          return open("short", `grid: level ${level + 1}/${maxLevels}, harga +${devPct.toFixed(2)}% di atas mid dan berhenti naik, tambah short`, cfg.buySizePct);
        }
      }
    }
    // DCA boleh menambah long sesuai jadwal di bawah; strategi lain
    // menahan posisi sampai TP/SL/pembalikan terkonfirmasi.
    if (strategy !== "dca") {
      const peak = Math.max(position!.peakPnlPct ?? pnlPct, pnlPct);
      const trailNote = peak >= cfg.trailingArmPct
        ? `, trailing aktif kunci >= +${Math.max(0, peak - cfg.trailingGivebackPct).toFixed(2)}%`
        : "";
      return hold(`${strategy}: posisi ${direction} ${pnlPct.toFixed(2)}%, menunggu TP ${cfg.takeProfitPct}% / SL -${cfg.stopLossPct}%${trailNote}`);
    }
  }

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
