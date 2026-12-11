// Data pasar Binance mainnet READ-ONLY untuk backtest/paper.
//
// Modul ini sengaja terpisah dari klien trading testnet: hanya GET
// publik tanpa tanda tangan dan tanpa header API key, host/path
// allowlist ketat, dan tidak membaca kredensial apa pun. Tidak ada
// jalur order di sini; trading Live tetap terkunci.
import { getPrice, normalizeSymbol, type Kline, type PriceResult } from "./binance.js";

export type MarketDataSource = "mainnet" | "testnet";
export const MAINNET_DATA_BASE_URL = "https://data-api.binance.vision";
const ALLOWED_PATHS = new Set(["/api/v3/klines", "/api/v3/ticker/price", "/api/v3/exchangeInfo"]);
export const MARKET_INTERVALS = ["1m", "3m", "5m", "15m", "30m", "1h", "4h", "1d"] as const;

export interface MainnetPriceResult extends Omit<PriceResult, "source"> {
  source: "binance-mainnet" | "unavailable";
  reason: string | null;
}
export interface MainnetKlinesResult {
  symbol: string; source: "binance-mainnet" | "unavailable"; ts: string;
  interval: string; candles: Kline[]; reason: string | null;
}
type FetchFn = typeof fetch;
export interface MarketDataOptions {
  fetchFn?: FetchFn; now?: number; timeoutMs?: number; cacheTtlMs?: number;
  startTimeMs?: number; endTimeMs?: number;
}

/** Tolak host/path di luar allowlist sebelum request dibuat. */
export function assertMainnetDataUrl(input: string | URL): URL {
  let url: URL;
  try { url = new URL(input); } catch { throw new Error("URL data mainnet tidak valid."); }
  if (url.protocol !== "https:" || url.hostname !== "data-api.binance.vision" || !ALLOWED_PATHS.has(url.pathname)) {
    throw new Error(`URL data mainnet ditolak allowlist: ${url.origin}${url.pathname}`);
  }
  if (url.searchParams.has("signature") || url.searchParams.has("timestamp")) {
    throw new Error("Request data mainnet tidak boleh bertanda tangan.");
  }
  return url;
}

function mainnetUrl(path: string, params: Record<string, string>): URL {
  const url = new URL(path, MAINNET_DATA_BASE_URL);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return assertMainnetDataUrl(url);
}
const cache = new Map<string, { expiresAt: number; value: unknown }>();
/** Negative cache kegagalan mainnet (harga/klines): tick banyak bot
 *  tidak mengulang fetch timeout yang sama secara sekuensial. */
export const MARKET_NEGATIVE_CACHE_MS = 3_000;
const failureCache = new Map<string, number>();
async function fetchJson(url: URL, options: MarketDataOptions): Promise<unknown> {
  assertMainnetDataUrl(url);
  const fetchFn = options.fetchFn ?? fetch;
  const res = await fetchFn(url, {
    method: "GET",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(options.timeoutMs ?? 5_000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    const geo = res.status === 451 || /restricted|unavailable from|geo/i.test(body);
    throw new Error(geo
      ? `Data mainnet tidak tersedia dari wilayah/jaringan ini (HTTP ${res.status}, ciri geo-block).`
      : `Data mainnet menjawab HTTP ${res.status}.`);
  }
  return res.json();
}
const reasonOf = (err: unknown): string =>
  err instanceof Error ? err.message : "Data mainnet tidak tersedia.";

export async function getMainnetPrice(symbol: string, options: MarketDataOptions = {}): Promise<MainnetPriceResult> {
  const now = options.now ?? Date.now();
  const ticker = normalizeSymbol(symbol);
  const key = `price:${ticker}`;
  const hit = cache.get(key);
  if (!options.fetchFn && hit && hit.expiresAt > now) return hit.value as MainnetPriceResult;
  if (!options.fetchFn && (failureCache.get(key) ?? 0) > now) {
    return { symbol, price: null, source: "unavailable", ts: new Date(now).toISOString(), error: null, reason: "Data mainnet baru saja gagal diambil (negative cache singkat)." };
  }
  try {
    const data = await fetchJson(mainnetUrl("/api/v3/ticker/price", { symbol: ticker }), options) as { price?: string };
    const price = Number(data.price);
    if (!Number.isFinite(price) || price <= 0) throw new Error("Harga mainnet tidak valid.");
    const fetchedAt = options.now ?? Date.now();
    const value: MainnetPriceResult = { symbol, price, source: "binance-mainnet", ts: new Date(fetchedAt).toISOString(), error: null, reason: null };
    cache.set(key, { value, expiresAt: fetchedAt + (options.cacheTtlMs ?? 2_000) });
    return value;
  } catch (err) {
    if (!options.fetchFn) failureCache.set(key, Date.now() + MARKET_NEGATIVE_CACHE_MS);
    return { symbol, price: null, source: "unavailable", ts: new Date().toISOString(), error: null, reason: reasonOf(err) };
  }
}

export async function getMainnetKlines(
  symbol: string, interval = "15m", limit = 500, options: MarketDataOptions = {},
): Promise<MainnetKlinesResult> {
  const now = options.now ?? Date.now();
  const ticker = normalizeSymbol(symbol);
  const safeInterval = (MARKET_INTERVALS as readonly string[]).includes(interval) ? interval : "15m";
  const safeLimit = Math.min(1000, Math.max(1, Math.floor(limit) || 500));
  const historical = options.startTimeMs !== undefined || options.endTimeMs !== undefined;
  const key = `klines:${ticker}:${safeInterval}:${safeLimit}`;
  const hit = cache.get(key);
  if (!options.fetchFn && !historical && hit && hit.expiresAt > now) return hit.value as MainnetKlinesResult;
  try {
    const params: Record<string, string> = { symbol: ticker, interval: safeInterval, limit: String(safeLimit) };
    if (options.startTimeMs !== undefined) params.startTime = String(Math.floor(options.startTimeMs));
    if (options.endTimeMs !== undefined) params.endTime = String(Math.floor(options.endTimeMs));
    const raw = await fetchJson(mainnetUrl("/api/v3/klines", params), options);
    if (!Array.isArray(raw)) throw new Error("Candle mainnet tidak valid.");
    const candles: Kline[] = [];
    for (const row of raw) {
      if (!Array.isArray(row)) continue;
      const [openTime, open, high, low, close] = [Number(row[0]), Number(row[1]), Number(row[2]), Number(row[3]), Number(row[4])];
      if (![openTime, open, high, low, close].every((v) => Number.isFinite(v) && v > 0)) continue;
      candles.push({ ts: new Date(openTime).toISOString(), open, high, low, close });
    }
    if (!candles.length) throw new Error("Candle mainnet kosong.");
    candles.sort((a, b) => a.ts.localeCompare(b.ts));
    const value: MainnetKlinesResult = { symbol, source: "binance-mainnet", ts: new Date(now).toISOString(), interval: safeInterval, candles, reason: null };
    if (!historical) cache.set(key, { value, expiresAt: now + (options.cacheTtlMs ?? 15_000) });
    return value;
  } catch (err) {
    return { symbol, source: "unavailable", ts: new Date(now).toISOString(), interval: safeInterval, candles: [], reason: reasonOf(err) };
  }
}

export async function getMainnetHistoricalKlines(
  symbol: string, interval: string, totalCandles: number, options: MarketDataOptions = {},
): Promise<MainnetKlinesResult> {
  const now = options.now ?? Date.now();
  const wanted = Math.min(5000, Math.max(1, Math.floor(totalCandles) || 1));
  const byTs = new Map<string, Kline>();
  let endTimeMs = options.endTimeMs;
  let reason: string | null = null;
  let safeInterval = interval;
  while (byTs.size < wanted) {
    const batchLimit = Math.min(1000, wanted - byTs.size);
    const batch = await getMainnetKlines(symbol, interval, batchLimit, { ...options, now, endTimeMs });
    safeInterval = batch.interval;
    if (!batch.candles.length) { reason = batch.reason; break; }
    const before = byTs.size;
    for (const c of batch.candles) byTs.set(c.ts, c);
    if (byTs.size === before) break;
    if (batch.candles.length < batchLimit) break;
    const oldest = Date.parse(batch.candles[0].ts);
    if (!Number.isFinite(oldest)) break;
    endTimeMs = oldest - 1;
  }
  const candles = [...byTs.values()].sort((a, b) => a.ts.localeCompare(b.ts)).slice(-wanted);
  return {
    symbol, source: candles.length ? "binance-mainnet" : "unavailable",
    ts: new Date(now).toISOString(), interval: safeInterval, candles,
    reason: candles.length ? null : reason,
  };
}

export async function getMainnetExchangeInfo(symbol: string, options: MarketDataOptions = {}): Promise<unknown | null> {
  try {
    return await fetchJson(mainnetUrl("/api/v3/exchangeInfo", { symbol: normalizeSymbol(symbol) }), options);
  } catch { return null; }
}

/** Sumber harga paper/worker; default testnet = perilaku lama persis. */
export function marketDataSource(env: Record<string, string | undefined> = process.env): MarketDataSource {
  return env.MARKET_DATA_SOURCE?.trim().toLowerCase() === "mainnet" ? "mainnet" : "testnet";
}

/**
 * Pemilih harga engine. Bot ber-key testnet selalu harga testnet agar
 * konsisten dengan validasi/order testnet; hanya bot paper tanpa key
 * yang mengikuti MARKET_DATA_SOURCE.
 */
export async function getMarketPrice(
  symbol: string,
  input: { hasTestnetKey?: boolean; source?: MarketDataSource; fetchFn?: FetchFn } = {},
): Promise<PriceResult & { marketSource: MarketDataSource; reason?: string | null }> {
  const source = input.hasTestnetKey ? "testnet" : (input.source ?? marketDataSource());
  if (source === "testnet") return { ...(await getPrice(symbol)), marketSource: "testnet" };
  const mainnet = await getMainnetPrice(symbol, { fetchFn: input.fetchFn });
  return {
    symbol: mainnet.symbol, price: mainnet.price,
    source: mainnet.price === null ? "unavailable" : "binance-testnet",
    ts: mainnet.ts, error: mainnet.error, marketSource: "mainnet", reason: mainnet.reason,
  };
}
export function clearMarketDataCacheForTest(): void { cache.clear(); failureCache.clear(); }
