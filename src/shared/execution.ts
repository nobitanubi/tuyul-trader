// Model eksekusi realistis (murni, deterministik, tanpa I/O).
//
// Paper tidak lagi mengisi order tepat di harga tengah tanpa biaya:
// - fee taker 0,10% dari notional (tarif spot Binance tanpa diskon BNB),
// - spread: harga eksekusi bergeser merugikan sebesar setengah spread
//   (beli lebih mahal, jual lebih murah dari harga referensi),
// - slippage: geseran tambahan yang naik bersama volatilitas terukur
//   dan ukuran order relatif terhadap modal bot, dibatasi atas.
//
// Testnet: respons Binance direkonsiliasi apa adanya (status,
// executedQty, cummulativeQuoteQty, fills + commission). Fill parsial
// hanya menerapkan qty yang benar-benar tereksekusi; status tanpa
// eksekusi tidak pernah dianggap filled.

export const PAPER_FEE_RATE = 0.001; // 0,10% taker
/** Setengah spread dasar (fraksi harga): spread penuh ~0,02%. */
const HALF_SPREAD_RATE = 0.0001;
/** Slippage dasar (fraksi harga) sebelum faktor volatilitas/ukuran. */
const BASE_SLIPPAGE_RATE = 0.0002;
/** Batas atas total geseran spread+slippage (0,50%). */
const MAX_ADVERSE_RATE = 0.005;

export interface PaperFillInput {
  side: "BUY" | "SELL";
  /** Harga referensi (tengah) IDR per unit aset. */
  referencePriceIdr: number;
  /** Notional kasar order (IDR) untuk menghitung fee & dampak ukuran. */
  notionalIdr: number;
  /** Volatilitas terukur aset (% per tick); null bila belum terukur. */
  volatilityPct?: number | null;
  /** Modal bot (IDR) untuk dampak ukuran; opsional. */
  capitalIdr?: number;
}

export interface PaperFill {
  executionPriceIdr: number;
  feeIdr: number;
  feeRate: number;
  /** Biaya spread+slippage vs harga referensi (IDR, selalu >= 0). */
  executionCostIdr: number;
  adverseRate: number;
}

/** Geseran merugikan (setengah spread + slippage) sebagai fraksi harga. */
export function adverseRateFor(volatilityPct?: number | null, sizeRatio = 0.25): number {
  const vol = volatilityPct !== null && volatilityPct !== undefined
    && Number.isFinite(volatilityPct) && volatilityPct > 0
    ? volatilityPct
    : 0.05;
  // Volatilitas 0,05%/tick = acuan; aset 4x lebih volatil -> slippage
  // ~2x (akar), dibatasi supaya tidak meledak di tick ekstrem.
  const volFactor = Math.min(3, Math.max(0.5, Math.sqrt(vol / 0.05)));
  const ratio = Number.isFinite(sizeRatio) ? Math.min(1, Math.max(0, sizeRatio)) : 0.25;
  const slippageRate = BASE_SLIPPAGE_RATE * volFactor * (0.5 + ratio);
  return Math.min(MAX_ADVERSE_RATE, HALF_SPREAD_RATE + slippageRate);
}

/**
 * Estimasi biaya satu arah keluar/masuk (% notional): fee taker
 * 0,10% + spread/slippage. Asumsi sama untuk paper dan testnet
 * (fee spot taker Binance 0,10% tanpa diskon; fill testnet nyata
 * direkonsiliasi apa adanya dan bisa berbeda dari estimasi ini).
 * Baseline (vol 0,05%/tick, ukuran 25% modal): 0,125%.
 */
export function estimateOneWayCostPct(volatilityPct?: number | null, sizeRatio = 0.25): number {
  return (PAPER_FEE_RATE + adverseRateFor(volatilityPct, sizeRatio)) * 100;
}

/** Biaya keluar estimasi (% notional keluar). */
export const estimateExitCostPct = estimateOneWayCostPct;

/** Baseline biaya keluar untuk label/validasi (vol acuan, ukuran 25% modal). */
export const BASE_EXIT_COST_PCT = estimateOneWayCostPct(null, 0.25); // 0,125
/** Estimasi biaya roundtrip masuk+keluar baseline (%). */
export const ROUNDTRIP_COST_PCT = BASE_EXIT_COST_PCT * 2; // 0,25
/**
 * Lantai TP/SL manual berbasis biaya roundtrip baseline:
 * TP adalah target BERSIH (setelah biaya keluar) dan SL jarak harga
 * KOTOR dari harga pokok rata-rata (biaya masuk sudah di harga pokok).
 * Keduanya minimal sebesar estimasi roundtrip 0,25% agar target/stop
 * tidak lebih kecil dari gesekan transaksi itu sendiri. Bot lama yang
 * sudah tersimpan di bawah lantai tetap jalan (grandfather); lantai
 * hanya menolak edit manual/buat baru.
 */
export const MIN_TAKE_PROFIT_NET_PCT = ROUNDTRIP_COST_PCT;
export const MIN_STOP_LOSS_PCT = ROUNDTRIP_COST_PCT;
/** Order paper minimum (Rp); testnet memakai min notional ~5 USDT di engine. */
export const MIN_ORDER_IDR = 10_000;

/**
 * Profit/Loss bersih estimasi (%) dari Profit/Loss kotor vs harga pokok rata-rata.
 * Harga pokok sudah memuat biaya masuk (fee mengurangi qty / kredit
 * bersih short), jadi yang dikurangkan tinggal biaya keluar:
 * fee + spread/slippage atas notional keluar. Notional keluar
 * relatif harga pokok = 1+gross/100 (long) atau 1-gross/100 (short).
 */
export function netPnlPct(
  grossPnlPct: number,
  direction: "long" | "short",
  exitCostPct: number = BASE_EXIT_COST_PCT,
): number {
  const notionalRatio = direction === "long"
    ? 1 + grossPnlPct / 100
    : 1 - grossPnlPct / 100;
  return grossPnlPct - exitCostPct * Math.max(0, notionalRatio);
}

/** Kerugian bersih estimasi (%) bila SL kotor tersentuh: SL + biaya keluar. */
export function netLossAtStopPct(
  stopLossPct: number,
  exitCostPct: number = BASE_EXIT_COST_PCT,
): number {
  return stopLossPct + exitCostPct * Math.max(0, 1 - stopLossPct / 100);
}

export interface RewardRiskNet {
  /** Target profit bersih = TP itu sendiri (%). */
  netRewardPct: number;
  /** Kerugian bersih estimasi saat SL tersentuh (%). */
  netRiskPct: number;
  /** Rasio reward/risk bersih; null bila risiko <= 0. */
  ratio: number | null;
  /** Win-rate minimum agar impas pada rasio ini (%). */
  breakevenWinRatePct: number | null;
  exitCostPct: number;
}

/** Rasio reward/risk BERSIH: TP bersih vs (SL kotor + biaya keluar). */
export function rewardRiskNet(
  takeProfitNetPct: number,
  stopLossPct: number,
  exitCostPct: number = BASE_EXIT_COST_PCT,
): RewardRiskNet {
  const netRiskPct = netLossAtStopPct(stopLossPct, exitCostPct);
  const valid = takeProfitNetPct > 0 && netRiskPct > 0;
  return {
    netRewardPct: takeProfitNetPct,
    netRiskPct,
    ratio: valid ? takeProfitNetPct / netRiskPct : null,
    breakevenWinRatePct: valid
      ? (netRiskPct / (takeProfitNetPct + netRiskPct)) * 100
      : null,
    exitCostPct,
  };
}

/** Pesan error lantai TP/SL manual; null bila lolos. */
export function tpSlFloorError(takeProfitPct: number, stopLossPct: number): string | null {
  if (!(takeProfitPct >= MIN_TAKE_PROFIT_NET_PCT)) {
    return `Take Profit (TP) bersih minimal ${MIN_TAKE_PROFIT_NET_PCT.toLocaleString("id-ID")}% (lantai biaya roundtrip estimasi ${ROUNDTRIP_COST_PCT.toLocaleString("id-ID")}%: fee + spread/slippage masuk-keluar). TP di bawah itu habis oleh biaya.`;
  }
  if (!(stopLossPct >= MIN_STOP_LOSS_PCT)) {
    return `Stop Loss (SL) minimal ${MIN_STOP_LOSS_PCT.toLocaleString("id-ID")}% (lantai biaya roundtrip estimasi ${ROUNDTRIP_COST_PCT.toLocaleString("id-ID")}%). SL lebih rapat dari gesekan transaksi akan tersentuh noise/biaya.`;
  }
  return null;
}

/** Harga + biaya eksekusi paper yang merugikan secara realistis. */
export function paperFill(input: PaperFillInput): PaperFill {
  const ref = input.referencePriceIdr;
  const notional = Math.max(0, input.notionalIdr);
  const sizeRatio = input.capitalIdr && input.capitalIdr > 0
    ? Math.min(1, notional / input.capitalIdr)
    : 0.25;
  const adverseRate = adverseRateFor(input.volatilityPct, sizeRatio);
  const executionPriceIdr = input.side === "BUY"
    ? ref * (1 + adverseRate)
    : ref * (1 - adverseRate);
  return {
    executionPriceIdr,
    feeIdr: notional * PAPER_FEE_RATE,
    feeRate: PAPER_FEE_RATE,
    executionCostIdr: notional * adverseRate,
    adverseRate,
  };
}

// --- Rekonsiliasi respons order Binance Spot (testnet) ----------------------

export interface BinanceFill {
  price?: string;
  qty?: string;
  commission?: string;
  commissionAsset?: string;
}

export interface BinanceOrderResponse {
  orderId?: number;
  symbol?: string;
  status?: string;
  executedQty?: string;
  cummulativeQuoteQty?: string;
  fills?: BinanceFill[];
  [key: string]: unknown;
}

export interface ReconciledOrder {
  /** Status Binance apa adanya (FILLED/PARTIALLY_FILLED/REJECTED/...). */
  exchangeStatus: string;
  orderId: string | null;
  /** Qty base yang benar-benar tereksekusi menurut Binance. */
  executedQty: number;
  /** Nilai quote (USDT) yang benar-benar berpindah menurut Binance. */
  quoteQty: number;
  /** Harga rata-rata fill (USDT); null bila tidak ada eksekusi. */
  avgFillPrice: number | null;
  /** Fee per aset komisi dari fills (mis. {USDT: 0.01} / {BNB: ...}). */
  feeByAsset: Record<string, number>;
  /** True bila ada eksekusi nyata (executedQty > 0, status apa pun). */
  filled: boolean;
  partial: boolean;
  /** Status terminal Binance: tidak akan ada fill tambahan. */
  terminal: boolean;
  /** Masih bisa bertambah fill (NEW/PENDING_NEW/PARTIALLY_FILLED). */
  open: boolean;
}

/** Status terminal Binance Spot: order selesai, sisa tidak terisi. */
export const TERMINAL_ORDER_STATUSES = new Set([
  "FILLED", "CANCELED", "REJECTED", "EXPIRED", "EXPIRED_IN_MATCH",
]);
export const OPEN_ORDER_STATUSES = new Set([
  "NEW", "PENDING_NEW", "PARTIALLY_FILLED",
]);

/**
 * Rekonsiliasi respons order: percaya executedQty/cummulativeQuoteQty/
 * fills Binance, bukan qty yang diminta. Tanpa fills (respons ACK),
 * avg price dihitung dari quote/executed bila keduanya ada.
 */
export function reconcileTestnetOrder(
  result: BinanceOrderResponse,
  requestedQty?: number,
): ReconciledOrder {
  const exchangeStatus = typeof result.status === "string" && result.status
    ? result.status.toUpperCase()
    : "UNKNOWN";
  let executedQty = Number(result.executedQty);
  let quoteQty = Number(result.cummulativeQuoteQty);
  const feeByAsset: Record<string, number> = {};
  let fillQty = 0;
  let fillQuote = 0;
  for (const fill of result.fills ?? []) {
    const qty = Number(fill.qty);
    const price = Number(fill.price);
    if (Number.isFinite(qty) && qty > 0) {
      fillQty += qty;
      if (Number.isFinite(price) && price > 0) fillQuote += qty * price;
    }
    const commission = Number(fill.commission);
    if (Number.isFinite(commission) && commission > 0 && fill.commissionAsset) {
      const asset = fill.commissionAsset.toUpperCase();
      feeByAsset[asset] = (feeByAsset[asset] ?? 0) + commission;
    }
  }
  if (!(executedQty > 0) && fillQty > 0) executedQty = fillQty;
  if (!(quoteQty > 0) && fillQuote > 0) quoteQty = fillQuote;
  if (!Number.isFinite(executedQty) || executedQty < 0) executedQty = 0;
  if (!Number.isFinite(quoteQty) || quoteQty < 0) quoteQty = 0;
  // executedQty > 0 adalah bukti fill apa pun status akhirnya:
  // partial lalu CANCELED/EXPIRED tetap fill parsial terminal,
  // bukan kegagalan. NEW/PENDING_NEW dengan executedQty > 0 adalah
  // fill parsial yang masih terbuka (sisa bisa bertambah).
  const filled = executedQty > 0;
  const terminal = TERMINAL_ORDER_STATUSES.has(exchangeStatus);
  const open = OPEN_ORDER_STATUSES.has(exchangeStatus);
  const partial = filled && (
    exchangeStatus !== "FILLED"
    || (requestedQty !== undefined && requestedQty > 0 && executedQty < requestedQty * 0.999999)
  );
  return {
    exchangeStatus,
    orderId: result.orderId !== undefined && result.orderId !== null ? String(result.orderId) : null,
    executedQty,
    quoteQty,
    avgFillPrice: executedQty > 0 && quoteQty > 0 ? quoteQty / executedQty : null,
    feeByAsset,
    filled,
    partial,
    terminal,
    open,
  };
}
