// Risk manager murni (tanpa I/O, deterministik).
// Menegakkan: kill switch, batas modal per bot, max drawdown
// PEAK-TO-TROUGH ekuitas mark-to-market bot, stop-loss, cap
// eksposur portofolio mark-to-market (short = biaya buyback kini).
// Order buka yang melewati sisa cap DIPOTONG (clip) ke sisa cap
// selama hasil potongan masih >= notional minimum, bukan ditolak
// utuh berulang-ulang.
// Output {allowed, reason, clippedOrderAmountIdr?}.

import { BASE_EXIT_COST_PCT, MIN_ORDER_IDR, netLossAtStopPct } from "./execution.js";

export interface RiskConfig {
  /** Batas keras modal terpakai per bot (IDR). Default: capitalIdr bot. */
  maxCapitalPerBotIdr?: number;
  /** Blokir entry bila drawdown peak-to-trough ekuitas MTM bot >= ini (% dari puncak). Default 10. */
  maxDrawdownPct?: number;
  /** Posisi wajib keluar bila rugi <= -ini (%). Default 5. */
  stopLossPct?: number;
}

export interface RiskInput {
  action: "buy" | "sell" | "hold";
  killSwitch: boolean;
  /** Modal yang dialokasikan ke bot (IDR). */
  capitalIdr: number;
  /** Modal yang sudah terpakai di posisi terbuka (IDR, harga pokok). */
  deployedIdr: number;
  /** Nilai order yang diajukan (IDR). Untuk sell: nilai posisi yang dijual. */
  orderAmountIdr: number;
  /** Profit/Loss bot saat ini (% dari modal). Legacy: hanya fallback drawdown bila drawdownPct tidak diberikan. */
  botPnlPct: number;
  /** Drawdown peak-to-trough ekuitas MTM bot kini (% dari puncak, >= 0). */
  drawdownPct?: number;
  /** Notional minimum order hasil clip (IDR). Default MIN_ORDER_IDR. */
  minOrderIdr?: number;
  /** Profit/Loss posisi terbuka (%), null bila tidak ada posisi. */
  positionPnlPct: number | null;
  config?: RiskConfig;
}

export interface RiskVerdict {
  allowed: boolean;
  reason: string;
  /** True bila sell ini dipicu/dibenarkan stop-loss. */
  stopLossTriggered: boolean;
  /** Nilai order setelah clip sisa cap (IDR); = orderAmountIdr bila tidak dipotong. */
  clippedOrderAmountIdr?: number;
  /** True bila order dipotong ke sisa cap. */
  clipped?: boolean;
}

/** Drawdown peak-to-trough (%): (puncak - ekuitas kini) / puncak. */
export function drawdownPctFromPeak(peakEquityIdr: number, equityIdr: number): number {
  if (!finite(peakEquityIdr) || peakEquityIdr <= 0 || !finite(equityIdr)) return 0;
  return Math.max(0, ((peakEquityIdr - equityIdr) / peakEquityIdr) * 100);
}

/** Jeda entry setelah drawdown menyentuh batas sebelum puncak boleh di-reset (posisi flat). */
export const DRAWDOWN_RESET_AFTER_MS = 24 * 3_600_000;

/**
 * Keputusan reset puncak drawdown: hanya bila posisi FLAT dan
 * blokir sudah berjalan >= 24 jam. Tanpa ini bot flat yang pernah
 * -10% terblokir selamanya karena ekuitas flat tidak pernah pulih
 * sendiri. Reset = baseline puncak baru di ekuitas kini (riwayat
 * Profit/Loss tidak dihapus), entry boleh jalan lagi dengan ukuran
 * sizing target-rugi yang sama.
 */
export function drawdownResetDue(input: {
  drawdownPct: number;
  maxDrawdownPct: number;
  hasOpenPosition: boolean;
  blockedSinceMs: number | null;
  nowMs: number;
}): boolean {
  return !input.hasOpenPosition
    && input.drawdownPct >= input.maxDrawdownPct
    && input.blockedSinceMs !== null
    && input.nowMs - input.blockedSinceMs >= DRAWDOWN_RESET_AFTER_MS;
}

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

export function validateRisk(input: RiskInput): RiskVerdict {
  const maxCapital = input.config?.maxCapitalPerBotIdr ?? input.capitalIdr;
  const maxDrawdownPct = input.config?.maxDrawdownPct ?? 10;
  const stopLossPct = input.config?.stopLossPct ?? 5;
  const positionPnl = finite(input.positionPnlPct) ? input.positionPnlPct : null;
  const stopLossTriggered =
    positionPnl !== null && finite(stopLossPct) && positionPnl <= -stopLossPct;

  if (input.action === "hold") {
    return { allowed: true, reason: "hold: tidak ada order", stopLossTriggered };
  }

  // Kill switch: berhenti trading sepenuhnya (kontrak worker).
  if (input.killSwitch) {
    return {
      allowed: false,
      reason: "kill switch aktif: semua trading dihentikan",
      stopLossTriggered,
    };
  }

  if (!Number.isFinite(input.orderAmountIdr) || input.orderAmountIdr <= 0) {
    return { allowed: false, reason: "nilai order tidak valid (<= 0)", stopLossTriggered };
  }
  if (!Number.isFinite(input.capitalIdr) || input.capitalIdr <= 0) {
    return { allowed: false, reason: "modal bot tidak valid (<= 0)", stopLossTriggered };
  }

  if (input.action === "sell") {
    // Menjual mengurangi risiko: selalu diizinkan (di luar kill switch).
    return {
      allowed: true,
      reason: stopLossTriggered
        ? `stop-loss terpicu: posisi ${positionPnl!.toFixed(2)}% <= -${stopLossPct}%`
        : "sell diizinkan: mengurangi eksposur",
      stopLossTriggered,
    };
  }

  // --- buy ---
  if (!finite(input.deployedIdr) || input.deployedIdr < 0 ||
      !finite(input.botPnlPct) || !finite(maxCapital) || maxCapital <= 0 ||
      !finite(maxDrawdownPct) || maxDrawdownPct < 0 ||
      !finite(stopLossPct) || stopLossPct < 0) {
    return { allowed: false, reason: "buy ditolak: data risiko tidak valid (bukan angka berhingga)", stopLossTriggered };
  }
  if (stopLossTriggered) {
    return {
      allowed: false,
      reason: `buy ditolak: posisi sedang kena stop-loss (${positionPnl!.toFixed(2)}%), keluar dulu`,
      stopLossTriggered,
    };
  }
  const drawdownPct = finite(input.drawdownPct)
    ? Math.max(0, input.drawdownPct)
    : Math.max(0, -input.botPnlPct);
  if (drawdownPct >= maxDrawdownPct && maxDrawdownPct > 0) {
    return {
      allowed: false,
      reason:
        `entry ditolak: drawdown peak-to-trough ekuitas bot ${drawdownPct.toFixed(2)}% ` +
        `mencapai batas ${maxDrawdownPct}% (exit tetap boleh; puncak di-reset setelah 24 jam terblokir dalam keadaan flat)`,
      stopLossTriggered,
    };
  }
  const room = Math.max(0, maxCapital - input.deployedIdr);
  const minOrder = finite(input.minOrderIdr) && input.minOrderIdr! > 0 ? input.minOrderIdr! : MIN_ORDER_IDR;
  if (room < minOrder) {
    return {
      allowed: false,
      reason:
        `entry ditolak: sisa cap modal bot Rp${Math.round(room).toLocaleString("id-ID")} ` +
        `di bawah notional minimum Rp${Math.round(minOrder).toLocaleString("id-ID")} (batas per bot Rp${Math.round(maxCapital).toLocaleString("id-ID")})`,
      stopLossTriggered,
      clippedOrderAmountIdr: 0,
    };
  }
  const clippedAmount = Math.min(input.orderAmountIdr, room);
  const clipped = clippedAmount < input.orderAmountIdr;
  return {
    allowed: true,
    reason: clipped
      ? `entry diizinkan dipotong (clip) ke sisa cap modal bot Rp${Math.round(clippedAmount).toLocaleString("id-ID")} dari Rp${Math.round(input.orderAmountIdr).toLocaleString("id-ID")}`
      : "buy diizinkan: dalam batas modal & drawdown",
    stopLossTriggered,
    clippedOrderAmountIdr: clippedAmount,
    clipped,
  };
}

// --- Risiko portofolio (level akun, di atas risiko per bot) -----------------
// Menutup posisi selalu diizinkan; yang dibatasi hanya membuka/menambah
// eksposur. Batas harian memakai hari Asia/Jakarta (dihitung pemanggil).

export interface PortfolioRiskConfig {
  /** Rugi terealisasi hari ini maksimum (% ekuitas akun). Default 3. */
  maxDailyLossPct?: number;
  /** Eksposur total posisi terbuka maksimum (% ekuitas akun). Default 80. */
  maxExposurePct?: number;
  /** Eksposur satu pair + satu arah maksimum (% ekuitas). Default 40. */
  maxPairDirectionExposurePct?: number;
  /** Eksposur satu arah (semua pair, korelasi arah) maksimum (% ekuitas). Default 60. */
  maxDirectionExposurePct?: number;
  /** Jumlah transaksi (buka+tutup) maksimum per hari. Default 50. */
  maxTradesPerDay?: number;
  /** Rugi beruntun yang memicu circuit breaker. Default 5. */
  maxConsecutiveLosses?: number;
}

export const PORTFOLIO_RISK_DEFAULTS: Required<PortfolioRiskConfig> = {
  maxDailyLossPct: 3,
  maxExposurePct: 80,
  maxPairDirectionExposurePct: 40,
  maxDirectionExposurePct: 60,
  maxTradesPerDay: 50,
  maxConsecutiveLosses: 5,
};

export interface PortfolioRiskInput {
  /** True bila order membuka/menambah eksposur; tutup selalu lolos. */
  isOpen: boolean;
  /** Ekuitas akun MARK-TO-MARKET (saldo disetor + terealisasi + belum terealisasi harga kini), IDR. */
  accountEquityIdr: number;
  /** Total eksposur MTM posisi terbuka (long nilai kini; short biaya buyback kini), IDR. */
  totalExposureIdr: number;
  orderAmountIdr: number;
  /** Profit/Loss terealisasi hari ini (IDR, negatif = rugi). */
  dailyRealizedPnlIdr: number;
  /**
   * Basis rugi harian MTM: terealisasi hari ini + unrealized loss
   * kini (unrealized profit tidak mengoffset). Bila tidak diberikan,
   * memakai dailyRealizedPnlIdr (pemanggil lama).
   */
  dailyPnlIdr?: number;
  /** Notional minimum order hasil clip (IDR). Default MIN_ORDER_IDR. */
  minOrderIdr?: number;
  /** Harga MTM salah satu posisi terbuka tidak tersedia/basi: entry diblokir jujur. */
  markPriceUnavailable?: boolean;
  tradesToday: number;
  consecutiveLosses: number;
  /** Circuit breaker aktif sampai epoch ms ini; null/lewat = tidak aktif. */
  circuitBreakerUntilMs?: number | null;
  nowMs?: number;
  config?: PortfolioRiskConfig;
  /** Eksposur terbuka pair+arah order ini (IDR); opsional untuk pemanggil lama. */
  pairDirectionExposureIdr?: number;
  /** Eksposur terbuka arah order ini semua pair (IDR). */
  directionExposureIdr?: number;
  /** Label pair+arah untuk pesan penolakan, mis. "BTC/USDT long". */
  pairDirectionLabel?: string;
}

export function validatePortfolioRisk(input: PortfolioRiskInput): RiskVerdict {
  if (!input.isOpen) {
    return { allowed: true, reason: "tutup posisi diizinkan: mengurangi eksposur portofolio", stopLossTriggered: false };
  }
  const cfg = { ...PORTFOLIO_RISK_DEFAULTS, ...input.config };
  const reject = (reason: string): RiskVerdict => ({ allowed: false, reason, stopLossTriggered: false });
  if (!finite(input.accountEquityIdr) || input.accountEquityIdr <= 0 ||
      !finite(input.totalExposureIdr) || input.totalExposureIdr < 0 ||
      !finite(input.orderAmountIdr) || input.orderAmountIdr <= 0 ||
      !finite(input.dailyRealizedPnlIdr) || !finite(input.tradesToday) ||
      !finite(input.consecutiveLosses) ||
      !Object.values(cfg).every((v) => finite(v) && v >= 0)) {
    return reject("buka posisi ditolak: data risiko portofolio tidak valid (bukan angka berhingga)");
  }
  if (input.markPriceUnavailable) {
    return reject(
      "buka posisi ditolak: harga mark-to-market posisi terbuka tidak tersedia/basi, ekuitas & eksposur tidak bisa dinilai jujur (exit tetap boleh)",
    );
  }
  const dailyPnlIdr = finite(input.dailyPnlIdr) ? input.dailyPnlIdr! : input.dailyRealizedPnlIdr;
  const dailyLossLimitIdr = (input.accountEquityIdr * cfg.maxDailyLossPct) / 100;
  if (dailyPnlIdr <= -dailyLossLimitIdr) {
    return reject(
      `buka posisi ditolak: rugi hari ini (terealisasi + unrealized loss mark-to-market) Rp${Math.round(-dailyPnlIdr).toLocaleString("id-ID")} ` +
      `mencapai batas rugi harian ${cfg.maxDailyLossPct}% ekuitas mark-to-market`,
    );
  }
  if (input.tradesToday >= cfg.maxTradesPerDay) {
    return reject(`buka posisi ditolak: sudah ${input.tradesToday} transaksi hari ini (maks ${cfg.maxTradesPerDay}/hari)`);
  }
  const now = input.nowMs ?? Date.now();
  if (
    input.consecutiveLosses >= cfg.maxConsecutiveLosses
    && input.circuitBreakerUntilMs !== null && input.circuitBreakerUntilMs !== undefined
    && now < input.circuitBreakerUntilMs
  ) {
    const mins = Math.max(1, Math.ceil((input.circuitBreakerUntilMs - now) / 60_000));
    return reject(
      `buka posisi ditolak: circuit breaker ${input.consecutiveLosses} rugi beruntun, jeda ±${mins} menit lagi`,
    );
  }
  // Clip ke sisa cap terkecil (total 80% / pair+arah 40% / arah
  // 60% ekuitas MTM), bukan tolak utuh: DCA/grid yang ordernya
  // sedikit melewati cap tetap jalan sebesar sisa cap selama
  // >= notional minimum.
  const caps: { label: string; room: number }[] = [
    {
      label: `eksposur total ${cfg.maxExposurePct}% ekuitas mark-to-market`,
      room: (input.accountEquityIdr * cfg.maxExposurePct) / 100 - input.totalExposureIdr,
    },
  ];
  if (finite(input.pairDirectionExposureIdr) && input.pairDirectionExposureIdr >= 0) {
    caps.push({
      label: `eksposur ${input.pairDirectionLabel ?? "pair+arah ini"} ${cfg.maxPairDirectionExposurePct}% ekuitas (cap korelasi pair+arah)`,
      room: (input.accountEquityIdr * cfg.maxPairDirectionExposurePct) / 100 - input.pairDirectionExposureIdr,
    });
  }
  if (finite(input.directionExposureIdr) && input.directionExposureIdr >= 0) {
    caps.push({
      label: `eksposur satu arah ${cfg.maxDirectionExposurePct}% ekuitas (cap korelasi arah)`,
      room: (input.accountEquityIdr * cfg.maxDirectionExposurePct) / 100 - input.directionExposureIdr,
    });
  }
  const tightest = caps.reduce((a, b) => (b.room < a.room ? b : a));
  const minOrder = finite(input.minOrderIdr) && input.minOrderIdr! > 0 ? input.minOrderIdr! : MIN_ORDER_IDR;
  if (tightest.room < minOrder) {
    return {
      allowed: false,
      reason:
        `buka posisi ditolak: sisa ${tightest.label} hanya Rp${Math.round(Math.max(0, tightest.room)).toLocaleString("id-ID")}, ` +
        `di bawah notional minimum Rp${Math.round(minOrder).toLocaleString("id-ID")}`,
      stopLossTriggered: false,
      clippedOrderAmountIdr: 0,
    };
  }
  const clippedAmount = Math.min(input.orderAmountIdr, tightest.room);
  if (clippedAmount < input.orderAmountIdr) {
    return {
      allowed: true,
      reason:
        `buka posisi diizinkan dipotong (clip) ke Rp${Math.round(clippedAmount).toLocaleString("id-ID")} ` +
        `dari Rp${Math.round(input.orderAmountIdr).toLocaleString("id-ID")} mengikuti sisa ${tightest.label}`,
      stopLossTriggered: false,
      clippedOrderAmountIdr: clippedAmount,
      clipped: true,
    };
  }
  return {
    allowed: true, reason: "dalam batas risiko portofolio mark-to-market",
    stopLossTriggered: false, clippedOrderAmountIdr: input.orderAmountIdr, clipped: false,
  };
}

/**
 * Reservasi modal: total modal bot akun tidak boleh melewati
 * ekuitas MARK-TO-MARKET (termasuk unrealized loss posisi terbuka).
 * `reservedByOtherBotsIdr` = jumlah capital bot lain akun itu.
 */
export function validateCapitalReservation(input: {
  accountEquityIdr: number;
  reservedByOtherBotsIdr: number;
  requestedCapitalIdr: number;
}): RiskVerdict {
  const after = input.reservedByOtherBotsIdr + input.requestedCapitalIdr;
  if (!finite(input.accountEquityIdr) || !finite(input.reservedByOtherBotsIdr) ||
      !finite(input.requestedCapitalIdr) || input.requestedCapitalIdr <= 0 ||
      after > input.accountEquityIdr) {
    return {
      allowed: false,
      reason:
        `Modal bot melewati saldo akun: total reservasi Rp${Math.round(after).toLocaleString("id-ID")} ` +
        `> ekuitas mark-to-market tersedia Rp${Math.round(Math.max(0, input.accountEquityIdr)).toLocaleString("id-ID")}. ` +
        `Kurangi modal bot atau top up saldo.`,
      stopLossTriggered: false,
    };
  }
  return { allowed: true, reason: "reservasi modal dalam saldo akun", stopLossTriggered: false };
}

/** Preset risk per level risiko bot (dipakai worker; server boleh memakai juga). */
export function riskPreset(
  risk: string,
): Pick<Required<RiskConfig>, "maxDrawdownPct" | "stopLossPct"> {
  switch (risk.toLowerCase()) {
    case "rendah":
      return { maxDrawdownPct: 5, stopLossPct: 2 };
    case "tinggi":
      return { maxDrawdownPct: 20, stopLossPct: 8 };
    case "sedang":
    default:
      return { maxDrawdownPct: 10, stopLossPct: 4 };
  }
}

// --- Sizing berbasis target kerugian per trade ------------------------------
// Ukuran order TIDAK lagi persentase modal tetap. Targetnya kerugian
// bersih maksimum per trade/tranche (% modal bot) bila SL tersentuh:
//   sizePct = targetLossPct / (SL + biaya keluar) * 100
// SL melebar (volatilitas/risiko/manual) -> ukuran mengecil otomatis;
// SL menyempit -> ukuran naik tetapi dibatasi cap per strategi+risiko
// (cap sedang = ukuran lama scalping 25 / grid 20 / DCA 10, jadi bot
// lama pada profil dasar tidak berubah; DCA mengecil karena target
// 0,40% modal pada SL 8% hanya membenarkan ~4,9% modal per beli).

export type SizingStrategy = "scalping" | "dca" | "grid";

const TARGET_LOSS_PCT: Record<SizingStrategy, number> = {
  scalping: 0.12,
  grid: 0.12,
  dca: 0.4,
};
const MAX_SIZE_PCT: Record<SizingStrategy, Record<string, number>> = {
  scalping: { rendah: 20, sedang: 25, tinggi: 35 },
  grid: { rendah: 16, sedang: 20, tinggi: 28 },
  dca: { rendah: 8, sedang: 10, tinggi: 15 },
};
/** Total modal terpakai maksimum per episode posisi (% modal bot). */
const MAX_DEPLOYED_PCT: Record<SizingStrategy, Record<string, number>> = {
  scalping: { rendah: 20, sedang: 25, tinggi: 35 },
  grid: { rendah: 45, sedang: 60, tinggi: 75 },
  dca: { rendah: 30, sedang: 40, tinggi: 50 },
};
const riskKey = (risk: string): string =>
  ["rendah", "tinggi"].includes(risk.toLowerCase()) ? risk.toLowerCase() : "sedang";
const RISK_TARGET_MULT: Record<string, number> = { rendah: 0.6, sedang: 1, tinggi: 1.6 };

/** Target kerugian bersih per trade/tranche (% modal bot). */
export function targetLossPctOfCapital(strategy: SizingStrategy, risk: string): number {
  return TARGET_LOSS_PCT[strategy] * RISK_TARGET_MULT[riskKey(risk)];
}
export function maxSizePctOfCapital(strategy: SizingStrategy, risk: string): number {
  return MAX_SIZE_PCT[strategy][riskKey(risk)];
}
export function maxDeployedPctOfCapital(strategy: SizingStrategy, risk: string): number {
  return MAX_DEPLOYED_PCT[strategy][riskKey(risk)];
}

export interface SizingInput {
  strategy: SizingStrategy;
  risk: string;
  /** Jarak SL kotor (%); kerugian bersih = SL + biaya keluar. */
  stopLossPct: number;
  exitCostPct?: number;
  capitalIdr?: number;
  /** Modal sudah terpakai posisi ini (% modal bot). */
  deployedPctOfCapital?: number;
  /** Cap ukuran eksplisit pemanggil (% modal); yang terkecil menang. */
  maxSizePctOverride?: number;
  /** Pengali target (mis. DCA dip 1,5x); tetap kena cap ukuran/deployed. */
  targetMultiplier?: number;
}

export interface SizingResult {
  /** Ukuran order (% modal bot), 0 bila tidak layak. */
  sizePct: number;
  orderAmountIdr: number | null;
  /** Target kerugian bersih per trade (% modal bot). */
  targetLossPct: number;
  /** Kerugian bersih estimasi saat SL (% notional order). */
  lossAtSlPct: number;
  /** Kerugian bersih maksimum estimasi (% modal bot) pada ukuran ini. */
  maxLossPctOfCapital: number;
  maxLossIdr: number | null;
  maxSizePct: number;
  maxDeployedPct: number;
  cappedBy: "target" | "max-size" | "max-deployed" | "min-notional" | "invalid";
  reason: string;
}

export function sizedOrderPct(input: SizingInput): SizingResult {
  const exitCostPct = input.exitCostPct ?? BASE_EXIT_COST_PCT;
  const targetLossPct = targetLossPctOfCapital(input.strategy, input.risk)
    * (finite(input.targetMultiplier) && input.targetMultiplier! > 0 ? input.targetMultiplier! : 1);
  const maxSizePct = Math.min(
    maxSizePctOfCapital(input.strategy, input.risk),
    finite(input.maxSizePctOverride) && input.maxSizePctOverride! > 0
      ? input.maxSizePctOverride!
      : Number.POSITIVE_INFINITY,
  );
  const maxDeployedPct = maxDeployedPctOfCapital(input.strategy, input.risk);
  const lossAtSlPct = netLossAtStopPct(input.stopLossPct, exitCostPct);
  const base = {
    targetLossPct, lossAtSlPct, maxSizePct, maxDeployedPct,
  };
  if (!finite(input.stopLossPct) || input.stopLossPct <= 0 || !(lossAtSlPct > 0)) {
    return {
      ...base, sizePct: 0, orderAmountIdr: null, maxLossPctOfCapital: 0,
      maxLossIdr: null, cappedBy: "invalid",
      reason: "ukuran 0: jarak SL tidak valid",
    };
  }
  const byTarget = (targetLossPct / lossAtSlPct) * 100;
  const deployed = finite(input.deployedPctOfCapital)
    ? Math.max(0, input.deployedPctOfCapital!)
    : 0;
  const room = Math.max(0, maxDeployedPct - deployed);
  let sizePct = byTarget;
  let cappedBy: SizingResult["cappedBy"] = "target";
  if (sizePct > maxSizePct) { sizePct = maxSizePct; cappedBy = "max-size"; }
  if (sizePct > room) { sizePct = room; cappedBy = "max-deployed"; }
  sizePct = Math.round(sizePct * 10_000) / 10_000;
  const capital = finite(input.capitalIdr) && input.capitalIdr! > 0 ? input.capitalIdr! : null;
  const orderAmountIdr = capital !== null ? (capital * sizePct) / 100 : null;
  if (sizePct <= 0 || (orderAmountIdr !== null && orderAmountIdr < MIN_ORDER_IDR)) {
    return {
      ...base, sizePct: 0, orderAmountIdr: orderAmountIdr === null ? null : 0,
      maxLossPctOfCapital: 0, maxLossIdr: capital !== null ? 0 : null,
      cappedBy: sizePct <= 0 ? "max-deployed" : "min-notional",
      reason: sizePct <= 0
        ? `ukuran 0: modal terpakai episode sudah mencapai cap ${maxDeployedPct}% modal bot`
        : `ukuran 0: nilai order di bawah minimum Rp${MIN_ORDER_IDR.toLocaleString("id-ID")} pada modal ini; ukuran tidak dibesarkan melewati target risiko`,
    };
  }
  const maxLossPctOfCapital = (sizePct / 100) * lossAtSlPct;
  return {
    ...base,
    sizePct,
    orderAmountIdr,
    maxLossPctOfCapital,
    maxLossIdr: capital !== null ? (capital * maxLossPctOfCapital) / 100 : null,
    cappedBy,
    reason:
      `ukuran ${sizePct.toLocaleString("id-ID", { maximumFractionDigits: 2 })}% modal: ` +
      `target rugi bersih maks ${targetLossPct.toLocaleString("id-ID", { maximumFractionDigits: 3 })}% modal ` +
      `pada SL ${input.stopLossPct}% + biaya keluar ${exitCostPct.toLocaleString("id-ID", { maximumFractionDigits: 3 })}%` +
      (cappedBy === "max-size" ? `, dibatasi cap ukuran ${maxSizePct}% modal` : "") +
      (cappedBy === "max-deployed" ? `, dibatasi cap modal terpakai episode ${maxDeployedPct}%` : ""),
  };
}
