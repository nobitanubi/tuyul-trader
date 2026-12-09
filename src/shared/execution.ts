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

/** Harga + biaya eksekusi paper yang merugikan secara realistis. */
export function paperFill(input: PaperFillInput): PaperFill {
  const ref = input.referencePriceIdr;
  const notional = Math.max(0, input.notionalIdr);
  const vol = input.volatilityPct !== null && input.volatilityPct !== undefined
    && Number.isFinite(input.volatilityPct) && input.volatilityPct > 0
    ? input.volatilityPct
    : 0.05;
  // Volatilitas 0,05%/tick = acuan; aset 4x lebih volatil -> slippage
  // ~2x (akar), dibatasi supaya tidak meledak di tick ekstrem.
  const volFactor = Math.min(3, Math.max(0.5, Math.sqrt(vol / 0.05)));
  const sizeRatio = input.capitalIdr && input.capitalIdr > 0
    ? Math.min(1, notional / input.capitalIdr)
    : 0.25;
  const slippageRate = BASE_SLIPPAGE_RATE * volFactor * (0.5 + sizeRatio);
  const adverseRate = Math.min(MAX_ADVERSE_RATE, HALF_SPREAD_RATE + slippageRate);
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
  /** True hanya bila ada eksekusi nyata (FILLED/PARTIALLY_FILLED, qty > 0). */
  filled: boolean;
  partial: boolean;
}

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
  const filled = executedQty > 0
    && (exchangeStatus === "FILLED" || exchangeStatus === "PARTIALLY_FILLED");
  const partial = filled && (
    exchangeStatus === "PARTIALLY_FILLED"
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
  };
}
