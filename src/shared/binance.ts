// Binance Spot TESTNET only. Base URL dikunci ke testnet.binance.vision;
// guard menolak host live (api.binance.com dll). Tanpa API key testnet,
// tidak ada order yang dikirim — mode paper penuh.
//
// Harga pasar selalu realtime dari testnet; tidak ada fallback mock.
// Bila harga gagal diambil, getPrice mengembalikan source
// "unavailable" + price null dan engine tidak trading.

import { createHash, createHmac } from "node:crypto";
import { compareDecimal, floorToDecimals, floorToStep, multiplyDecimal } from "./decimal.js";

export const TESTNET_BASE_URL = "https://testnet.binance.vision";
const TESTNET_HOST = "testnet.binance.vision";

export type PriceSource = "binance-testnet" | "unavailable";

export interface PriceResult {
  /** Simbol persis seperti yang diminta pemanggil (mis. "BTC/USDT"). */
  symbol: string;
  /** Harga USDT realtime; null bila tidak tersedia (tanpa harga karangan). */
  price: number | null;
  source: PriceSource;
  /** ISO timestamp saat harga diambil/dihitung. */
  ts: string;
  /** Klasifikasi kegagalan bila price null (untuk alert operasional). */
  error?: BinanceErrorInfo | null;
}

/** Jenis kegagalan Binance yang dibedakan untuk monitoring/alert. */
export type BinanceErrorKind =
  | "rate_limit"
  | "geo_block"
  | "http"
  | "network"
  | "invalid";

export interface BinanceErrorInfo {
  kind: BinanceErrorKind;
  /** Status HTTP bila ada; null untuk kegagalan jaringan/payload. */
  status: number | null;
  /** Pesan ringkas aman ditampilkan (tanpa key/secret/URL bertanda tangan). */
  message: string;
}

/**
 * Klasifikasi error HTTP Binance: 429/418 = rate-limit (418 = IP
 * diban sementara karena terus menabrak limit), 451 atau pesan
 * restricted/unavailable = geo-block wilayah, selain itu HTTP umum.
 */
export function classifyBinanceHttpError(
  status: number,
  bodyText = "",
): BinanceErrorInfo {
  if (status === 429 || status === 418) {
    return {
      kind: "rate_limit",
      status,
      message: `Binance Testnet membatasi laju permintaan (HTTP ${status}). Tunggu sebentar sebelum tick berikutnya.`,
    };
  }
  if (status === 451 || /restricted|unavailable from|geo/i.test(bodyText)) {
    return {
      kind: "geo_block",
      status,
      message: `Binance Testnet tidak tersedia dari wilayah/jaringan ini (HTTP ${status}, ciri geo-block).`,
    };
  }
  return {
    kind: "http",
    status,
    message: `Binance Testnet menjawab HTTP ${status}.`,
  };
}

/** Klasifikasi error apa pun (throw fetch/order) untuk alert. */
export function classifyBinanceError(err: unknown): BinanceErrorInfo {
  const text = err instanceof Error ? err.message : String(err);
  const httpMatch = text.match(/HTTP (\d{3})/);
  if (httpMatch) return classifyBinanceHttpError(Number(httpMatch[1]), text);
  if (/restricted|unavailable from|geo-block/i.test(text)) {
    return { kind: "geo_block", status: null, message: text.slice(0, 240) };
  }
  if (/tidak valid|kosong|invalid/i.test(text)) {
    return { kind: "invalid", status: null, message: text.slice(0, 240) };
  }
  return {
    kind: "network",
    status: null,
    message:
      "Tidak bisa menjangkau Binance Testnet (jaringan/timeout/geo-block). Harga tidak dikarang.",
  };
}

class BinanceHttpError extends Error {
  constructor(public info: BinanceErrorInfo) {
    super(info.message);
  }
}

function toBinanceErrorInfo(err: unknown): BinanceErrorInfo {
  return err instanceof BinanceHttpError ? err.info : classifyBinanceError(err);
}

/** "BTC/USDT" | "btc-usdt" | "BTC" -> "BTCUSDT". */
export function normalizeSymbol(symbol: string): string {
  const cleaned = symbol.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!cleaned) throw new Error(`Simbol tidak valid: ${symbol}`);
  return cleaned.endsWith("USDT") ? cleaned : `${cleaned}USDT`;
}

/**
 * Guard base URL: hanya https://testnet.binance.vision yang diterima.
 * Host live Binance (api.binance.com, api1..4, data-api.binance.vision, dll)
 * dan host lain apa pun ditolak. Mengembalikan URL ternormalisasi tanpa
 * trailing slash.
 */
export function assertTestnetBaseUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`BINANCE_TESTNET_BASE_URL tidak valid: ${url}`);
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== TESTNET_HOST) {
    throw new Error(
      `Base URL ditolak: hanya https://${TESTNET_HOST} yang diizinkan (diterima: ${url}). ` +
        `Host live tidak pernah dipakai.`,
    );
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

function testnetBaseUrl(): string {
  return assertTestnetBaseUrl(process.env.BINANCE_TESTNET_BASE_URL || TESTNET_BASE_URL);
}

/** True hanya bila kedua env key testnet terisi (server-only, jangan ke frontend). */
export function isTestnetConfigured(): boolean {
  return Boolean(
    process.env.BINANCE_TESTNET_API_KEY?.trim() &&
      process.env.BINANCE_TESTNET_API_SECRET?.trim(),
  );
}

export interface TestnetCredentials {
  apiKey: string;
  apiSecret: string;
}

/** Kredensial efektif: argumen eksplisit (dari pengaturan) menang atas env. */
function resolveCredentials(
  explicit?: TestnetCredentials | null,
): TestnetCredentials | null {
  if (explicit?.apiKey?.trim() && explicit?.apiSecret?.trim()) {
    return { apiKey: explicit.apiKey.trim(), apiSecret: explicit.apiSecret.trim() };
  }
  const apiKey = process.env.BINANCE_TESTNET_API_KEY?.trim();
  const apiSecret = process.env.BINANCE_TESTNET_API_SECRET?.trim();
  return apiKey && apiSecret ? { apiKey, apiSecret } : null;
}

/** Buang kemunculan key/secret dari teks error sebelum dicatat/dikirim. */
function sanitize(text: string, credentials: TestnetCredentials): string {
  return text
    .split(credentials.apiKey).join("[key]")
    .split(credentials.apiSecret).join("[secret]");
}

function sign(params: URLSearchParams, apiSecret: string): void {
  const signature = createHmac("sha256", apiSecret)
    .update(params.toString())
    .digest("hex");
  params.set("signature", signature);
}

// --- Harga publik testnet ----------------------------------------------------

/**
 * Ambil harga realtime dari public REST Binance Spot testnet
 * (GET /api/v3/ticker/price). Timeout singkat; bila gagal karena
 * jaringan/geo-block/status non-200/payload tidak valid ->
 * {price:null, source:"unavailable"}. Tidak ada harga mock.
 */
const priceInFlight = new Map<string, Promise<PriceResult>>();
/** Umur maksimum harga untuk keputusan/order engine. */
export const MAX_PRICE_AGE_MS = 15_000;
/** Negative cache kegagalan harga: tick banyak bot tidak menabrak
 *  endpoint yang sedang gagal beruntun (timeout sekuensial). */
export const PRICE_NEGATIVE_CACHE_MS = 3_000;
const priceFailureCache = new Map<string, { expiresAt: number; value: PriceResult }>();
export function clearPriceCachesForTest(): void {
  priceFailureCache.clear(); fxCache = null; fxFailureUntil = 0;
}

export function getPrice(
  symbol: string,
  now: number = Date.now(),
): Promise<PriceResult> {
  const ticker = normalizeSymbol(symbol);
  // Dedupe panggilan bersamaan simbol sama (dashboard+bots+grafik
  // polling berbarengan): satu fetch dibagi, tanpa cache basi —
  // panggilan berikutnya tetap mengambil harga baru.
  const pending = priceInFlight.get(ticker);
  if (pending) return pending;
  const failure = priceFailureCache.get(ticker);
  if (failure && failure.expiresAt > now) return Promise.resolve(failure.value);
  const request = fetchPrice(symbol, ticker, now).finally(() => {
    if (priceInFlight.get(ticker) === request) priceInFlight.delete(ticker);
  });
  priceInFlight.set(ticker, request);
  return request;
}

async function fetchPrice(
  symbol: string,
  ticker: string,
  now: number,
): Promise<PriceResult> {
  try {
    const url = `${testnetBaseUrl()}/api/v3/ticker/price?symbol=${ticker}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(3_000) });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new BinanceHttpError(classifyBinanceHttpError(res.status, body));
    }
    const data = (await res.json()) as { price?: string };
    const price = Number(data.price);
    if (!Number.isFinite(price) || price <= 0) {
      throw new Error(`Harga tidak valid: ${String(data.price)}`);
    }
    // ts = saat respons selesai diterima, bukan saat fetch mulai:
    // umur harga yang dihitung pemanggil tidak mengecilkan latensi.
    return { symbol, price, source: "binance-testnet", ts: new Date().toISOString(), error: null };
  } catch (err) {
    const value: PriceResult = {
      symbol, price: null, source: "unavailable",
      ts: new Date().toISOString(), error: toBinanceErrorInfo(err),
    };
    priceFailureCache.set(ticker, { value, expiresAt: Date.now() + PRICE_NEGATIVE_CACHE_MS });
    return value;
  }
}

// --- Klines testnet (riwayat awal grafik pergerakan bot) --------------------
export interface Kline { ts: string; open: number; high: number; low: number; close: number }
export interface KlinesResult {
  symbol: string;
  source: PriceSource;
  ts: string;
  interval: string;
  candles: Kline[];
  /** Klasifikasi kegagalan bila candles kosong. */
  error?: BinanceErrorInfo | null;
}
const klinesCache = new Map<string, { value: KlinesResult; expiresAt: number }>();

export const KLINE_INTERVALS = ["1m", "3m", "5m", "15m", "30m", "1h", "4h", "1d"] as const;

export interface KlinesOptions {
  /** Batas waktu candle (epoch ms) untuk paginasi historis/backtest. */
  startTimeMs?: number;
  endTimeMs?: number;
  /** Panggilan historis/backtest: jangan tolak candle lama. */
  historical?: boolean;
}

/**
 * Riwayat candle Binance Spot Testnet (GET /api/v3/klines) untuk
 * mengisi grafik pergerakan bot sejak awal, lalu titik harga live
 * menyambung. Cache server 15 detik per simbol+interval supaya
 * polling grafik tidak membanjiri Binance (permintaan historis
 * ber-start/endTime tidak di-cache). Gagal = candles kosong +
 * source "unavailable" + error terklasifikasi (tanpa garis karangan).
 */
export async function getKlines(
  symbol: string,
  interval: string = "1m",
  limit: number = 60,
  now: number = Date.now(),
  options: KlinesOptions = {},
): Promise<KlinesResult> {
  const ticker = normalizeSymbol(symbol);
  const safeInterval = (KLINE_INTERVALS as readonly string[]).includes(interval) ? interval : "1m";
  const safeLimit = Math.min(1000, Math.max(1, Math.floor(limit) || 60));
  const historical = options.historical === true || options.startTimeMs !== undefined || options.endTimeMs !== undefined;
  const key = `${ticker}:${safeInterval}:${safeLimit}`;
  const cached = historical ? undefined : klinesCache.get(key);
  if (cached && cached.expiresAt > now) return cached.value;
  try {
    const params = new URLSearchParams({
      symbol: ticker, interval: safeInterval, limit: String(safeLimit),
    });
    if (options.startTimeMs !== undefined) params.set("startTime", String(Math.floor(options.startTimeMs)));
    if (options.endTimeMs !== undefined) params.set("endTime", String(Math.floor(options.endTimeMs)));
    const url = `${testnetBaseUrl()}/api/v3/klines?${params.toString()}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new BinanceHttpError(classifyBinanceHttpError(res.status, body));
    }
    const raw = (await res.json()) as unknown;
    if (!Array.isArray(raw)) throw new Error("klines tidak valid");
    const candles: Kline[] = [];
    for (const row of raw) {
      if (!Array.isArray(row)) continue;
      const openTime = Number(row[0]);
      const open = Number(row[1]); const high = Number(row[2]);
      const low = Number(row[3]); const close = Number(row[4]);
      if (![openTime, open, high, low, close].every((v) => Number.isFinite(v) && v > 0)) continue;
      candles.push({ ts: new Date(openTime).toISOString(), open, high, low, close });
    }
    if (candles.length === 0) throw new Error("klines kosong");
    candles.sort((a, b) => a.ts.localeCompare(b.ts));
    if (!historical) {
      const intervalMs = { "1m": 60_000, "3m": 180_000, "5m": 300_000, "15m": 900_000, "30m": 1_800_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000 }[safeInterval] ?? 60_000;
      const latestMs = new Date(candles[candles.length - 1].ts).getTime();
      if (latestMs < now - Math.max(3 * intervalMs, 180_000)) {
        throw new Error("klines basi: candle terakhir terlalu tua");
      }
    }
    const value: KlinesResult = {
      symbol, source: "binance-testnet", ts: new Date(now).toISOString(),
      interval: safeInterval, candles, error: null,
    };
    if (!historical) klinesCache.set(key, { value, expiresAt: now + 15_000 });
    return value;
  } catch (err) {
    return {
      symbol, source: "unavailable", ts: new Date(now).toISOString(),
      interval: safeInterval, candles: [], error: toBinanceErrorInfo(err),
    };
  }
}

/**
 * Candle historis testnet sampai `totalLimit` (paginasi mundur
 * memakai endTime, maks 1000/panggilan sesuai batas Binance).
 * Berhenti jujur bila Binance mengembalikan lebih sedikit/kosong;
 * kegagalan di tengah paginasi mengembalikan candle yang sudah
 * terkumpul + error, bukan mengarang sisanya.
 */
export async function getHistoricalKlines(
  symbol: string,
  interval: string,
  totalLimit: number,
  now: number = Date.now(),
): Promise<KlinesResult> {
  const wanted = Math.min(5000, Math.max(1, Math.floor(totalLimit) || 1));
  const byTs = new Map<string, Kline>();
  let endTimeMs: number | undefined;
  let lastError: BinanceErrorInfo | null = null;
  let safeInterval = interval;
  while (byTs.size < wanted) {
    const batchLimit = Math.min(1000, wanted - byTs.size);
    const batch = await getKlines(symbol, interval, batchLimit, now, { endTimeMs, historical: true });
    safeInterval = batch.interval;
    if (batch.candles.length === 0) {
      lastError = batch.error ?? null;
      break;
    }
    const sizeBefore = byTs.size;
    for (const candle of batch.candles) byTs.set(candle.ts, candle);
    if (byTs.size === sizeBefore) break; // batch tidak menambah candle baru: berhenti, jangan loop
    if (batch.candles.length < batchLimit) break; // riwayat testnet habis
    const oldestMs = Date.parse(batch.candles[0].ts);
    if (!Number.isFinite(oldestMs)) break;
    endTimeMs = oldestMs - 1;
  }
  const candles = [...byTs.values()]
    .sort((a, b) => a.ts.localeCompare(b.ts))
    .slice(-wanted);
  return {
    symbol,
    source: candles.length > 0 ? "binance-testnet" : "unavailable",
    ts: new Date(now).toISOString(),
    interval: safeInterval,
    candles,
    error: candles.length > 0 ? null : lastError,
  };
}

// --- Kurs USD/IDR -----------------------------------------------------------
// Angka IDR aplikasi berasal dari harga USDT testnet x kurs USD/IDR.
// Kurs diambil dari Frankfurter (data referensi ECB, diperbarui harian)
// dan di-cache 15 menit; env USD_IDR_RATE hanya override eksplisit
// operator/tes. Gagal ambil kurs = null (tanpa kurs karangan), engine
// melewati tick dan angka unrealized ditandai tidak realtime.
export interface UsdIdrRate {
  rate: number; source: "frankfurter" | "env"; date: string | null;
  /** Saat kurs diambil (fetch selesai) / override ditetapkan. */
  ts: string;
  /** Umur tanggal referensi ECB (ms); null untuk override tanpa tanggal. */
  referenceAgeMs: number | null;
}
/** Sanity kurs USD/IDR: di luar rentang ini = data rusak/override salah. */
export const USD_IDR_SANE_MIN = 5_000;
export const USD_IDR_SANE_MAX = 50_000;
/** ECB harian: akhir pekan/libur membuat tanggal referensi menua;
 *  lebih dari 5 hari = basi, tick dilewati daripada memakai kurs tua. */
export const MAX_FX_REFERENCE_AGE_MS = 5 * 24 * 3_600_000;
/** Umur maksimum hasil fetch kurs untuk keputusan engine. */
export const MAX_FX_FETCH_AGE_MS = 20 * 60_000;
export const FX_NEGATIVE_CACHE_MS = 30_000;
let fxCache: { value: UsdIdrRate; expiresAt: number } | null = null;
let fxFailureUntil = 0;
let fxInFlight: Promise<UsdIdrRate | null> | null = null;
const saneRate = (rate: number): boolean =>
  Number.isFinite(rate) && rate >= USD_IDR_SANE_MIN && rate <= USD_IDR_SANE_MAX;
export async function getUsdIdrRate(now: number = Date.now()): Promise<UsdIdrRate | null> {
  const override = Number(process.env.USD_IDR_RATE);
  if (process.env.USD_IDR_RATE?.trim()) {
    if (!saneRate(override)) return null;
    // Override tidak lagi ber-ts "baru" selamanya: ts = waktu operator
    // menetapkannya (USD_IDR_RATE_SET_AT, ISO/epoch ms). Tanpa itu
    // umur tidak diketahui (referenceAgeMs null, ditampilkan apa
    // adanya); dengan itu, override >7 hari ditolak sebagai basi.
    const setAtRaw = process.env.USD_IDR_RATE_SET_AT?.trim();
    const setAtMs = setAtRaw
      ? (/^\d+$/.test(setAtRaw) ? Number(setAtRaw) : Date.parse(setAtRaw))
      : NaN;
    if (setAtRaw && (!Number.isFinite(setAtMs) || now - setAtMs > 7 * 24 * 3_600_000 || setAtMs - now > 3_600_000)) {
      return null;
    }
    return {
      rate: override, source: "env",
      date: Number.isFinite(setAtMs) ? new Date(setAtMs).toISOString().slice(0, 10) : null,
      ts: Number.isFinite(setAtMs) ? new Date(setAtMs).toISOString() : new Date(now).toISOString(),
      referenceAgeMs: Number.isFinite(setAtMs) ? Math.max(0, now - setAtMs) : null,
    };
  }
  if (fxCache && fxCache.expiresAt > now) {
    return { ...fxCache.value, referenceAgeMs: fxCache.value.date
      ? Math.max(0, now - Date.parse(`${fxCache.value.date}T00:00:00Z`)) : null };
  }
  if (fxFailureUntil > now) return null;
  if (fxInFlight) return fxInFlight;
  fxInFlight = (async (): Promise<UsdIdrRate | null> => {
    try {
      const res = await fetch("https://api.frankfurter.dev/v1/latest?base=USD&symbols=IDR", {
        signal: AbortSignal.timeout(3_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { date?: string; rates?: { IDR?: number } };
      const rate = Number(data.rates?.IDR);
      if (!saneRate(rate)) throw new Error("kurs tidak valid");
      const date = typeof data.date === "string" ? data.date : null;
      const refMs = date ? Date.parse(`${date}T00:00:00Z`) : NaN;
      if (!Number.isFinite(refMs)) throw new Error("tanggal kurs tidak valid");
      const referenceAgeMs = now - refMs;
      if (referenceAgeMs > MAX_FX_REFERENCE_AGE_MS || referenceAgeMs < -24 * 3_600_000) {
        throw new Error("kurs basi: tanggal referensi ECB terlalu tua");
      }
      const fetchedAt = Date.now();
      const value: UsdIdrRate = {
        rate, source: "frankfurter", date,
        ts: new Date(fetchedAt).toISOString(),
        referenceAgeMs: Math.max(0, fetchedAt - refMs),
      };
      fxCache = { value, expiresAt: fetchedAt + 15 * 60_000 };
      return value;
    } catch {
      fxFailureUntil = Date.now() + FX_NEGATIVE_CACHE_MS;
      return null;
    } finally {
      fxInFlight = null;
    }
  })();
  return fxInFlight;
}

// --- Konversi saldo aset (harga semua pair + kurs) ---------------------------
// Daftar saldo bisa ratusan aset; harga diambil sekali lewat
// GET /api/v3/ticker/price tanpa symbol (semua pair), di-cache 15
// detik, bukan satu panggilan per aset. Gagal = map kosong sehingga
// konversi tampil tidak tersedia, tanpa harga karangan.
let allPricesCache: { value: Map<string, number>; expiresAt: number } | null = null;
let allPricesInFlight: Promise<Map<string, number>> | null = null;

export function getAllTestnetPrices(
  now: number = Date.now(),
): Promise<Map<string, number>> {
  if (allPricesCache && allPricesCache.expiresAt > now) {
    return Promise.resolve(allPricesCache.value);
  }
  if (allPricesInFlight) return allPricesInFlight;
  const request = fetchAllTestnetPrices(now).finally(() => {
    if (allPricesInFlight === request) allPricesInFlight = null;
  });
  allPricesInFlight = request;
  return request;
}

async function fetchAllTestnetPrices(
  now: number,
): Promise<Map<string, number>> {
  try {
    const url = `${testnetBaseUrl()}/api/v3/ticker/price`;
    const res = await fetch(url, { signal: AbortSignal.timeout(3_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const raw = (await res.json()) as unknown;
    if (!Array.isArray(raw)) throw new Error("harga tidak valid");
    const prices = new Map<string, number>();
    for (const row of raw as { symbol?: string; price?: string }[]) {
      const price = Number(row.price);
      if (row.symbol && Number.isFinite(price) && price > 0) {
        prices.set(row.symbol.toUpperCase(), price);
      }
    }
    if (prices.size === 0) throw new Error("harga kosong");
    allPricesCache = { value: prices, expiresAt: now + 15_000 };
    return prices;
  } catch {
    return new Map<string, number>();
  }
}

export interface ConvertedTestnetBalance extends TestnetBalance {
  /** Harga ASET/USDT testnet; USDT sendiri 1; null bila tidak tersedia. */
  priceUsdt: number | null;
  /** total x priceUsdt; null bila harga tidak tersedia. */
  valueUsd: number | null;
  /** valueUsd x kurs USD/IDR; null bila harga/kurs tidak tersedia. */
  valueIdr: number | null;
}

/**
 * Tambahkan hasil konversi $ dan Rp ke tiap saldo aset. Aset tanpa
 * pair USDT di testnet (atau harga gagal diambil) mendapat null —
 * jujur tidak tersedia, bukan nol/karangan.
 */
export function enrichBalancesWithConversion(
  balances: TestnetBalance[],
  prices: ReadonlyMap<string, number>,
  usdIdrRate: number | null,
): ConvertedTestnetBalance[] {
  return balances.map((b) => {
    const asset = b.asset.toUpperCase().replace(/[^A-Z0-9]/g, "");
    const priceUsdt =
      asset === "USDT" ? 1 : (prices.get(`${asset}USDT`) ?? null);
    const validPrice =
      priceUsdt !== null && Number.isFinite(priceUsdt) && priceUsdt > 0
        ? priceUsdt
        : null;
    const valueUsd = validPrice === null ? null : b.total * validPrice;
    const valueIdr =
      valueUsd === null || usdIdrRate === null || !(usdIdrRate > 0)
        ? null
        : valueUsd * usdIdrRate;
    return { ...b, priceUsdt: validPrice, valueUsd, valueIdr };
  });
}

// --- Signed order testnet ----------------------------------------------------

export interface TestnetOrderInput {
  symbol: string;
  clientOrderId?: string;
  side: "BUY" | "SELL";
  /** Kuantitas base asset (mis. BTC). Salah satu dari quantity/quoteOrderQty wajib. */
  quantity?: number;
  /** Nilai order dalam quote asset (USDT), khusus MARKET. */
  quoteOrderQty?: number;
}

export interface TestnetOrderResult {
  orderId?: number;
  symbol?: string;
  status?: string;
  executedQty?: string;
  cummulativeQuoteQty?: string;
  /** Rincian fill (newOrderRespType=FULL): harga/qty/komisi per fill. */
  fills?: { price?: string; qty?: string; commission?: string; commissionAsset?: string }[];
  [key: string]: unknown;
}

// --- Filter order per pair (exchangeInfo) -----------------------------------
// Tiap pair punya LOT_SIZE (stepSize/minQty) dan NOTIONAL
// (minNotional) sendiri. Qty mentah dari sizing IDR (mis. ETH
// 0,00523456) ditolak Binance "Filter failure: LOT_SIZE", dan
// order kecil (modal Rp500rb x 25% ≈ 7,8 USDT) ditolak
// "Filter failure: NOTIONAL" bila minimum pair 10 USDT. Karena
// itu qty dinormalisasi ke stepSize pair dan nilai order dicek
// terhadap minNotional pair sebelum order ditandatangani.
export interface SymbolFilters {
  stepSize: number;
  minQty: number;
  maxQty: number;
  minNotional: number;
}
const symbolFiltersCache = new Map<string, { value: SymbolFilters; expiresAt: number }>();

export async function getSymbolFilters(
  symbol: string,
  now: number = Date.now(),
): Promise<SymbolFilters> {
  const ticker = normalizeSymbol(symbol);
  const cached = symbolFiltersCache.get(ticker);
  if (cached && cached.expiresAt > now) return cached.value;
  const url = `${testnetBaseUrl()}/api/v3/exchangeInfo?symbol=${ticker}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(3_000) });
  if (!res.ok) throw new Error(`Filter pair ${symbol} tidak bisa dibaca (HTTP ${res.status}).`);
  const data = (await res.json()) as {
    symbols?: { filters?: { filterType?: string; stepSize?: string; minQty?: string; maxQty?: string; minNotional?: string }[] }[];
  };
  const list = data.symbols?.[0]?.filters ?? [];
  const lot = list.find((f) => f.filterType === "LOT_SIZE");
  const notional = list.find((f) => f.filterType === "NOTIONAL" || f.filterType === "MIN_NOTIONAL");
  const value: SymbolFilters = {
    stepSize: Number(lot?.stepSize) || 0,
    minQty: Number(lot?.minQty) || 0,
    maxQty: Number(lot?.maxQty) || Number.POSITIVE_INFINITY,
    minNotional: Number(notional?.minNotional) || 0,
  };
  symbolFiltersCache.set(ticker, { value, expiresAt: now + 60 * 60_000 });
  return value;
}

/** Bulatkan qty ke bawah ke kelipatan stepSize pair (presisi aman). */
export function normalizeOrderQuantity(quantity: number, filters: SymbolFilters): number {
  if (!Number.isFinite(quantity) || quantity <= 0) return 0;
  if (!(filters.stepSize > 0) || !Number.isFinite(filters.stepSize)) return quantity;
  return Number(floorToStep(quantity, filters.stepSize));
}

/** ID order klien deterministik <=36 char [A-Za-z0-9_-]. */
export function deterministicClientOrderId(seed: string): string {
  return `tt${createHash("sha256").update(seed).digest("hex").slice(0, 34)}`;
}
export function isValidClientOrderId(value: string): boolean {
  return /^[A-Za-z0-9_-]{1,36}$/.test(value);
}
/** Hasil order tidak diketahui (timeout/network/5xx): jangan anggap gagal. */
export class TestnetOrderUnknownError extends Error {
  unknown = true;
  constructor(message: string, public clientOrderId: string | null = null) {
    super(message);
  }
}
export class BinanceOrderQueryError extends Error {
  constructor(message: string, public code: number | null, public status: number | null) {
    super(message);
  }
}

/**
 * Kirim signed MARKET order ke Binance Spot testnet (HMAC-SHA256).
 * Kredensial: argumen eksplisit (dari halaman Pengaturan, terdekripsi di
 * server/worker) diprioritaskan, fallback env BINANCE_TESTNET_API_KEY/
 * SECRET. Tanpa keduanya throw sebelum request apa pun dibuat. Base URL
 * selalu melewati assertTestnetBaseUrl, jadi host live tidak bisa
 * tercapai. Secret hanya dipakai menandatangani request di server/worker.
 */
export async function placeTestnetOrder(
  input: TestnetOrderInput,
  explicitCredentials?: TestnetCredentials | null,
): Promise<TestnetOrderResult> {
  const credentials = resolveCredentials(explicitCredentials);
  if (!credentials) {
    throw new Error(
      "Order testnet ditolak: key testnet belum terisi (pengaturan/env). Mode paper saja.",
    );
  }
  if (input.side !== "BUY" && input.side !== "SELL") {
    throw new Error(`Side tidak valid: ${String(input.side)}`);
  }
  const hasQty = typeof input.quantity === "number" && input.quantity > 0;
  const hasQuote =
    typeof input.quoteOrderQty === "number" && input.quoteOrderQty > 0;
  if (input.clientOrderId !== undefined && !isValidClientOrderId(input.clientOrderId)) {
    throw new Error("clientOrderId harus 1-36 karakter [A-Za-z0-9_-].");
  }
  if (hasQty === hasQuote) {
    throw new Error("Isi tepat satu dari quantity / quoteOrderQty (> 0).");
  }

  // Validasi per pair: normalisasi qty ke stepSize LOT_SIZE dan
  // cek minQty + minNotional pair ini sebelum order dikirim.
  const filters = await getSymbolFilters(input.symbol);
  let quantityText: string | null = null;
  let quoteText: string | null = null;
  if (hasQty) {
    const qtyText = floorToStep(input.quantity as number, filters.stepSize);
    const qty = Number(qtyText);
    if (qty <= 0 || compareDecimal(qtyText, filters.minQty) < 0) {
      throw new Error(
        `Order ${input.symbol} di bawah qty minimum pair (${filters.minQty}); qty ternormalisasi ${qty}. Naikkan modal bot.`,
      );
    }
    if (Number.isFinite(filters.maxQty) && compareDecimal(qtyText, filters.maxQty) > 0) {
      throw new Error(`Order ${input.symbol} melewati qty maksimum pair (${filters.maxQty}).`);
    }
    if (filters.minNotional > 0) {
      const { price } = await getPrice(input.symbol);
      if (price === null) {
        throw new Error(`Nilai order ${input.symbol} tidak bisa divalidasi: harga testnet tidak tersedia.`);
      }
      const notional = multiplyDecimal(qtyText, price);
      if (compareDecimal(notional, filters.minNotional) < 0) {
        throw new Error(
          `Nilai order ${input.symbol} ${floorToDecimals(notional, 2)} USDT di bawah minimum pair ${filters.minNotional} USDT. Naikkan modal bot.`,
        );
      }
    }
    quantityText = qtyText;
  } else {
    quoteText = floorToDecimals(input.quoteOrderQty as number, 2);
    if (compareDecimal(quoteText, 0) <= 0 || compareDecimal(quoteText, filters.minNotional) < 0) {
      throw new Error(
        `Nilai order ${input.symbol} ${quoteText} USDT di bawah minimum pair ${filters.minNotional} USDT. Naikkan modal bot.`,
      );
    }
  }

  const params = new URLSearchParams({
    symbol: normalizeSymbol(input.symbol),
    side: input.side,
    type: "MARKET",
    // FULL: respons membawa fills + commission untuk rekonsiliasi
    // executedQty/status/fee apa adanya, bukan asumsi qty diminta.
    newOrderRespType: "FULL",
    timestamp: String(Date.now()),
    recvWindow: "5000",
  });
  if (input.clientOrderId) params.set("newClientOrderId", input.clientOrderId);
  if (quantityText !== null) params.set("quantity", quantityText);
  if (quoteText !== null) params.set("quoteOrderQty", quoteText);

  sign(params, credentials.apiSecret);

  let res: Response;
  try {
    res = await fetch(`${testnetBaseUrl()}/api/v3/order`, {
      method: "POST",
      headers: {
        "X-MBX-APIKEY": credentials.apiKey,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: params.toString(),
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    throw new TestnetOrderUnknownError(
      "Hasil order testnet tidak diketahui (timeout/jaringan). Order tidak diulang; statusnya direkonsiliasi tick berikut.",
      input.clientOrderId ?? null,
    );
  }
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    if (res.status >= 500) {
      throw new TestnetOrderUnknownError(
        `Hasil order testnet tidak diketahui (HTTP ${res.status}). Order tidak diulang; statusnya direkonsiliasi tick berikut.`,
        input.clientOrderId ?? null,
      );
    }
    throw new Error(
      `Order testnet gagal HTTP ${res.status}: ${sanitize(text.slice(0, 300), credentials)}`,
    );
  }
  try {
    return JSON.parse(text) as TestnetOrderResult;
  } catch {
    throw new TestnetOrderUnknownError(
      "Respons order testnet tidak bisa dibaca; hasil tidak diketahui dan direkonsiliasi tick berikut.",
      input.clientOrderId ?? null,
    );
  }
}

/** Signed GET /api/v3/order?origClientOrderId=... untuk rekonsiliasi. */
export async function queryTestnetOrder(
  symbol: string,
  origClientOrderId: string,
  explicitCredentials?: TestnetCredentials | null,
): Promise<TestnetOrderResult> {
  const credentials = resolveCredentials(explicitCredentials);
  if (!credentials) throw new BinanceOrderQueryError("Key testnet belum terisi.", null, null);
  if (!isValidClientOrderId(origClientOrderId)) {
    throw new BinanceOrderQueryError("origClientOrderId tidak valid.", null, null);
  }
  const params = new URLSearchParams({
    symbol: normalizeSymbol(symbol),
    origClientOrderId,
    timestamp: String(Date.now()),
    recvWindow: "5000",
  });
  sign(params, credentials.apiSecret);
  let res: Response;
  try {
    res = await fetch(`${testnetBaseUrl()}/api/v3/order?${params.toString()}`, {
      headers: { "X-MBX-APIKEY": credentials.apiKey },
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    throw new BinanceOrderQueryError("Query order testnet gagal jaringan/timeout.", null, null);
  }
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    let code: number | null = null; let msg = text.slice(0, 200);
    try {
      const parsed = JSON.parse(text) as { code?: number; msg?: string };
      if (typeof parsed.code === "number") code = parsed.code;
      if (parsed.msg) msg = parsed.msg;
    } catch { /* teks mentah */ }
    throw new BinanceOrderQueryError(
      `Query order testnet HTTP ${res.status}: ${sanitize(msg, credentials)}`, code, res.status,
    );
  }
  return JSON.parse(text) as TestnetOrderResult;
}

export interface TestnetConnectionResult {
  ok: boolean;
  /** Pesan jujur untuk user; tidak pernah mengandung key/secret. */
  message: string;
}

/**
 * Tes koneksi testnet TANPA order: signed GET /api/v3/account.
 * Kegagalan jaringan/geo-block/key salah dilaporkan apa adanya
 * (ok:false + alasan), tidak pernah diklaim berhasil.
 */
export async function testTestnetConnection(
  explicitCredentials?: TestnetCredentials | null,
): Promise<TestnetConnectionResult> {
  const credentials = resolveCredentials(explicitCredentials);
  if (!credentials) {
    return {
      ok: false,
      message: "Key testnet belum terisi (pengaturan/env), jadi tidak ada yang bisa dites.",
    };
  }

  const params = new URLSearchParams({
    timestamp: String(Date.now()),
    recvWindow: "5000",
  });
  sign(params, credentials.apiSecret);

  let res: Response;
  try {
    res = await fetch(`${testnetBaseUrl()}/api/v3/account?${params.toString()}`, {
      method: "GET",
      headers: { "X-MBX-APIKEY": credentials.apiKey },
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    return {
      ok: false,
      message:
        "Tidak bisa menjangkau Binance testnet dari jaringan ini (mungkin geo-block/timeout). Key belum terverifikasi.",
    };
  }

  const text = await res.text().catch(() => "");
  if (res.ok) {
    return {
      ok: true,
      message: "Koneksi testnet berhasil: key diterima Binance Spot Testnet.",
    };
  }

  let detail = "";
  try {
    const parsed = JSON.parse(text) as { msg?: string };
    if (typeof parsed.msg === "string") detail = parsed.msg;
  } catch {
    detail = text.slice(0, 200);
  }
  detail = sanitize(detail, credentials).trim();
  const geoHint =
    res.status === 451 || /restricted|unavailable from/i.test(detail)
      ? " Ini ciri geo-block wilayah, bukan berarti key-nya salah."
      : "";
  return {
    ok: false,
    message:
      `Binance testnet menjawab HTTP ${res.status}` +
      (detail ? `: ${detail}` : "") +
      `.${geoHint}`,
  };
}
export interface TestnetBalance {
  asset: string;
  free: number;
  locked: number;
  total: number;
}

export interface TestnetAccountResult {
  ok: boolean;
  /** Pesan jujur untuk user; tidak pernah mengandung key/secret. */
  message: string;
  /** Saldo aset > 0 dari akun testnet; kosong bila gagal/belum ada key. */
  balances: TestnetBalance[];
}

/**
 * Saldo akun Binance Spot Testnet asli (signed GET /api/v3/account).
 * Terpisah total dari saldo paper/portofolio simulasi aplikasi.
 * Gagal jaringan/geo-block/key salah -> ok:false + balances kosong,
 * tidak pernah mengarang angka.
 */
export async function getTestnetAccountBalances(
  explicitCredentials?: TestnetCredentials | null,
): Promise<TestnetAccountResult> {
  const credentials = resolveCredentials(explicitCredentials);
  if (!credentials) {
    return {
      ok: false,
      message: "Key testnet belum terisi, saldo testnet belum bisa dibaca.",
      balances: [],
    };
  }

  const params = new URLSearchParams({
    timestamp: String(Date.now()),
    recvWindow: "5000",
  });
  sign(params, credentials.apiSecret);

  let res: Response;
  try {
    res = await fetch(`${testnetBaseUrl()}/api/v3/account?${params.toString()}`, {
      method: "GET",
      headers: { "X-MBX-APIKEY": credentials.apiKey },
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    return {
      ok: false,
      message:
        "Tidak bisa menjangkau Binance testnet dari jaringan ini (mungkin geo-block/timeout). Saldo testnet belum terverifikasi.",
      balances: [],
    };
  }

  const text = await res.text().catch(() => "");
  if (!res.ok) {
    let detail = "";
    try {
      const parsed = JSON.parse(text) as { msg?: string };
      if (typeof parsed.msg === "string") detail = parsed.msg;
    } catch {
      detail = text.slice(0, 200);
    }
    detail = sanitize(detail, credentials).trim();
    const geoHint =
      res.status === 451 || /restricted|unavailable from/i.test(detail)
        ? " Ini ciri geo-block wilayah, bukan berarti key-nya salah."
        : "";
    return {
      ok: false,
      message:
        `Binance testnet menjawab HTTP ${res.status}` +
        (detail ? `: ${detail}` : "") +
        `.${geoHint}`,
      balances: [],
    };
  }

  try {
    const parsed = JSON.parse(text) as {
      balances?: { asset?: string; free?: string; locked?: string }[];
    };
    const balances = (parsed.balances ?? [])
      .map((b) => {
        const free = Number(b.free) || 0;
        const locked = Number(b.locked) || 0;
        return {
          asset: String(b.asset ?? ""),
          free,
          locked,
          total: free + locked,
        };
      })
      .filter((b) => b.asset && b.total > 0)
      .sort((a, b) => b.total - a.total);
    return {
      ok: true,
      message: "Saldo dibaca langsung dari akun Binance Spot Testnet.",
      balances,
    };
  } catch {
    return {
      ok: false,
      message: "Respons akun testnet tidak bisa dibaca.",
      balances: [],
    };
  }
}
