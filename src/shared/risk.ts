// Risk manager murni (tanpa I/O, deterministik).
// Menegakkan: kill switch, batas modal per bot, max drawdown, stop-loss.
// Output {allowed, reason} (+ stopLossTriggered sebagai info tambahan).

export interface RiskConfig {
  /** Batas keras modal terpakai per bot (IDR). Default: capitalIdr bot. */
  maxCapitalPerBotIdr?: number;
  /** Blokir buy baru bila Profit/Loss bot <= -ini (% dari modal). Default 10. */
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
  /** Profit/Loss bot saat ini (% dari modal, negatif = rugi). */
  botPnlPct: number;
  /** Profit/Loss posisi terbuka (%), null bila tidak ada posisi. */
  positionPnlPct: number | null;
  config?: RiskConfig;
}

export interface RiskVerdict {
  allowed: boolean;
  reason: string;
  /** True bila sell ini dipicu/dibenarkan stop-loss. */
  stopLossTriggered: boolean;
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
  if (input.botPnlPct <= -maxDrawdownPct) {
    return {
      allowed: false,
      reason: `buy ditolak: drawdown bot ${input.botPnlPct.toFixed(2)}% melewati batas -${maxDrawdownPct}%`,
      stopLossTriggered,
    };
  }
  const after = input.deployedIdr + input.orderAmountIdr;
  if (after > maxCapital) {
    return {
      allowed: false,
      reason:
        `buy ditolak: modal terpakai Rp${Math.round(after).toLocaleString("id-ID")} ` +
        `melewati batas per bot Rp${Math.round(maxCapital).toLocaleString("id-ID")}`,
      stopLossTriggered,
    };
  }
  return { allowed: true, reason: "buy diizinkan: dalam batas modal & drawdown", stopLossTriggered };
}

// --- Risiko portofolio (level akun, di atas risiko per bot) -----------------
// Menutup posisi selalu diizinkan; yang dibatasi hanya membuka/menambah
// eksposur. Batas harian memakai hari Asia/Jakarta (dihitung pemanggil).

export interface PortfolioRiskConfig {
  /** Rugi terealisasi hari ini maksimum (% ekuitas akun). Default 3. */
  maxDailyLossPct?: number;
  /** Eksposur total posisi terbuka maksimum (% ekuitas akun). Default 80. */
  maxExposurePct?: number;
  /** Jumlah transaksi (buka+tutup) maksimum per hari. Default 50. */
  maxTradesPerDay?: number;
  /** Rugi beruntun yang memicu circuit breaker. Default 5. */
  maxConsecutiveLosses?: number;
}

export const PORTFOLIO_RISK_DEFAULTS: Required<PortfolioRiskConfig> = {
  maxDailyLossPct: 3,
  maxExposurePct: 80,
  maxTradesPerDay: 50,
  maxConsecutiveLosses: 5,
};

export interface PortfolioRiskInput {
  /** True bila order membuka/menambah eksposur; tutup selalu lolos. */
  isOpen: boolean;
  /** Ekuitas akun (saldo disetor + Profit/Loss terealisasi), IDR. */
  accountEquityIdr: number;
  /** Total nilai pokok posisi terbuka semua bot akun (IDR). */
  totalExposureIdr: number;
  orderAmountIdr: number;
  /** Profit/Loss terealisasi hari ini (IDR, negatif = rugi). */
  dailyRealizedPnlIdr: number;
  tradesToday: number;
  consecutiveLosses: number;
  /** Circuit breaker aktif sampai epoch ms ini; null/lewat = tidak aktif. */
  circuitBreakerUntilMs?: number | null;
  nowMs?: number;
  config?: PortfolioRiskConfig;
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
  const dailyLossLimitIdr = (input.accountEquityIdr * cfg.maxDailyLossPct) / 100;
  if (input.dailyRealizedPnlIdr <= -dailyLossLimitIdr) {
    return reject(
      `buka posisi ditolak: rugi hari ini Rp${Math.round(-input.dailyRealizedPnlIdr).toLocaleString("id-ID")} ` +
      `mencapai batas rugi harian ${cfg.maxDailyLossPct}% ekuitas`,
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
  const exposureLimitIdr = (input.accountEquityIdr * cfg.maxExposurePct) / 100;
  const after = input.totalExposureIdr + input.orderAmountIdr;
  if (after > exposureLimitIdr) {
    return reject(
      `buka posisi ditolak: eksposur total Rp${Math.round(after).toLocaleString("id-ID")} ` +
      `melewati batas ${cfg.maxExposurePct}% ekuitas akun`,
    );
  }
  return { allowed: true, reason: "dalam batas risiko portofolio", stopLossTriggered: false };
}

/**
 * Reservasi modal: total modal bot akun tidak boleh melewati ekuitas
 * tersedia. `reservedByOtherBotsIdr` = jumlah capital bot lain akun itu.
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
        `> saldo tersedia Rp${Math.round(Math.max(0, input.accountEquityIdr)).toLocaleString("id-ID")}. ` +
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
