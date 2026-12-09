// Risk manager murni (tanpa I/O, deterministik).
// Menegakkan: kill switch, batas modal per bot, max drawdown, stop-loss.
// Output {allowed, reason} (+ stopLossTriggered sebagai info tambahan).

export interface RiskConfig {
  /** Batas keras modal terpakai per bot (IDR). Default: capitalIdr bot. */
  maxCapitalPerBotIdr?: number;
  /** Blokir buy baru bila PnL bot <= -ini (% dari modal). Default 10. */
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
  /** PnL bot saat ini (% dari modal, negatif = rugi). */
  botPnlPct: number;
  /** PnL posisi terbuka (%), null bila tidak ada posisi. */
  positionPnlPct: number | null;
  config?: RiskConfig;
}

export interface RiskVerdict {
  allowed: boolean;
  reason: string;
  /** True bila sell ini dipicu/dibenarkan stop-loss. */
  stopLossTriggered: boolean;
}

export function validateRisk(input: RiskInput): RiskVerdict {
  const maxCapital = input.config?.maxCapitalPerBotIdr ?? input.capitalIdr;
  const maxDrawdownPct = input.config?.maxDrawdownPct ?? 10;
  const stopLossPct = input.config?.stopLossPct ?? 5;
  const stopLossTriggered =
    input.positionPnlPct !== null && input.positionPnlPct <= -stopLossPct;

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
        ? `stop-loss terpicu: posisi ${input.positionPnlPct!.toFixed(2)}% <= -${stopLossPct}%`
        : "sell diizinkan: mengurangi eksposur",
      stopLossTriggered,
    };
  }

  // --- buy ---
  if (stopLossTriggered) {
    return {
      allowed: false,
      reason: `buy ditolak: posisi sedang kena stop-loss (${input.positionPnlPct!.toFixed(2)}%), keluar dulu`,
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
