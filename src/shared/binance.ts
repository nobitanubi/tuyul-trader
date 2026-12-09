// Binance Spot TESTNET only. Base URL dikunci ke testnet.binance.vision;
// guard menolak host live (api.binance.com dll). Tanpa API key testnet,
// tidak ada order yang dikirim — mode paper penuh.
//
// Harga pasar selalu realtime dari testnet; tidak ada fallback mock.
// Bila harga gagal diambil, getPrice mengembalikan source
// "unavailable" + price null dan engine tidak trading.

import { createHmac } from "node:crypto";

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
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { price?: string };
    const price = Number(data.price);
    if (!Number.isFinite(price) || price <= 0) {
      throw new Error(`Harga tidak valid: ${String(data.price)}`);
    }
    return { symbol, price, source: "binance-testnet", ts: new Date(now).toISOString() };
  } catch {
    return { symbol, price: null, source: "unavailable", ts: new Date(now).toISOString() };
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
}
const klinesCache = new Map<string, { value: KlinesResult; expiresAt: number }>();

/**
 * Riwayat candle Binance Spot Testnet (GET /api/v3/klines) untuk
 * mengisi grafik pergerakan bot sejak awal, lalu titik harga live
 * menyambung. Cache server 15 detik per simbol+interval supaya
 * polling grafik tidak membanjiri Binance. Gagal = candles kosong +
 * source "unavailable" (tanpa garis karangan).
 */
export async function getKlines(
  symbol: string,
  interval: string = "1m",
  limit: number = 60,
  now: number = Date.now(),
): Promise<KlinesResult> {
  const ticker = normalizeSymbol(symbol);
  const safeInterval = ["1m", "3m", "5m", "15m"].includes(interval) ? interval : "1m";
  const safeLimit = Math.min(200, Math.max(1, Math.floor(limit) || 60));
  const key = `${ticker}:${safeInterval}:${safeLimit}`;
  const cached = klinesCache.get(key);
  if (cached && cached.expiresAt > now) return cached.value;
  try {
    const url = `${testnetBaseUrl()}/api/v3/klines?symbol=${ticker}&interval=${safeInterval}&limit=${safeLimit}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(3_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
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
    const value: KlinesResult = {
      symbol, source: "binance-testnet", ts: new Date(now).toISOString(),
      interval: safeInterval, candles,
    };
    klinesCache.set(key, { value, expiresAt: now + 15_000 });
    return value;
  } catch {
    return {
      symbol, source: "unavailable", ts: new Date(now).toISOString(),
      interval: safeInterval, candles: [],
    };
  }
}

// --- Kurs USD/IDR -----------------------------------------------------------
// Angka IDR aplikasi berasal dari harga USDT testnet x kurs USD/IDR.
// Kurs diambil dari Frankfurter (data referensi ECB, diperbarui harian)
// dan di-cache 15 menit; env USD_IDR_RATE hanya override eksplisit
// operator/tes. Gagal ambil kurs = null (tanpa kurs karangan), engine
// melewati tick dan angka unrealized ditandai tidak realtime.
export interface UsdIdrRate { rate: number; source: "frankfurter" | "env"; date: string | null; ts: string }
let fxCache: { value: UsdIdrRate; expiresAt: number } | null = null;
export async function getUsdIdrRate(now: number = Date.now()): Promise<UsdIdrRate | null> {
  const override = Number(process.env.USD_IDR_RATE);
  if (Number.isFinite(override) && override > 0) {
    return { rate: override, source: "env", date: null, ts: new Date(now).toISOString() };
  }
  if (fxCache && fxCache.expiresAt > now) return fxCache.value;
  try {
    const res = await fetch("https://api.frankfurter.dev/v1/latest?base=USD&symbols=IDR", {
      signal: AbortSignal.timeout(3_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { date?: string; rates?: { IDR?: number } };
    const rate = Number(data.rates?.IDR);
    if (!Number.isFinite(rate) || rate <= 0) throw new Error("kurs tidak valid");
    const value: UsdIdrRate = { rate, source: "frankfurter", date: data.date ?? null, ts: new Date(now).toISOString() };
    fxCache = { value, expiresAt: now + 15 * 60_000 };
    return value;
  } catch {
    return null;
  }
}

// --- Signed order testnet ----------------------------------------------------

export interface TestnetOrderInput {
  symbol: string;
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
  [key: string]: unknown;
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
  if (hasQty === hasQuote) {
    throw new Error("Isi tepat satu dari quantity / quoteOrderQty (> 0).");
  }

  const params = new URLSearchParams({
    symbol: normalizeSymbol(input.symbol),
    side: input.side,
    type: "MARKET",
    timestamp: String(Date.now()),
    recvWindow: "5000",
  });
  if (hasQty) params.set("quantity", String(input.quantity));
  if (hasQuote) params.set("quoteOrderQty", String(input.quoteOrderQty));

  sign(params, credentials.apiSecret);

  const res = await fetch(`${testnetBaseUrl()}/api/v3/order`, {
    method: "POST",
    headers: {
      "X-MBX-APIKEY": credentials.apiKey,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: params.toString(),
    signal: AbortSignal.timeout(5_000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(
      `Order testnet gagal HTTP ${res.status}: ${sanitize(text.slice(0, 300), credentials)}`,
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
