// Binance Spot TESTNET only. Base URL dikunci ke testnet.binance.vision;
// guard menolak host live (api.binance.com dll). Tanpa API key testnet,
// tidak ada order yang dikirim — mode paper penuh.
//
// Catatan lingkungan: dari VM ini testnet.binance.vision ter-geo-block,
// jadi getPrice() akan jatuh ke fallback mock deterministik berlabel
// source:"mock". Itu perilaku yang memang dirancang, bukan error diam-diam.

import { createHmac } from "node:crypto";

export const TESTNET_BASE_URL = "https://testnet.binance.vision";
const TESTNET_HOST = "testnet.binance.vision";

export type PriceSource = "binance-testnet" | "mock";

export interface PriceResult {
  /** Simbol persis seperti yang diminta pemanggil (mis. "BTC/USDT"). */
  symbol: string;
  /** Harga dalam USDT (quote asset), bukan IDR. */
  price: number;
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

// --- Fallback mock deterministik -------------------------------------------
// Harga dasar kasar per aset + gelombang sinus halus dari bucket waktu 5 detik.
// Fungsi murni dari (simbol, bucket): input sama -> harga sama, dan harga
// bergerak mulus antar-bucket supaya strategi punya tren untuk dibaca.
// Selalu berlabel source:"mock" — tidak pernah menyamar sebagai harga asli.

const MOCK_BASE_USDT: Record<string, number> = {
  BTCUSDT: 97_000,
  ETHUSDT: 3_400,
  SOLUSDT: 210,
  BNBUSDT: 690,
  XRPUSDT: 2.4,
  ADAUSDT: 0.95,
  DOGEUSDT: 0.32,
};

function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function mockPrice(symbol: string, now: number = Date.now()): number {
  const ticker = normalizeSymbol(symbol);
  const base = MOCK_BASE_USDT[ticker] ?? 100;
  const bucket = Math.floor(now / 5_000);
  const phase = (hashString(ticker) % 628) / 100; // 0..6.28
  const wave =
    0.004 * Math.sin(bucket / 6 + phase) +
    0.002 * Math.sin(bucket / 17 + phase * 2) +
    0.001 * Math.sin(bucket / 2.3 + phase * 3);
  return base * (1 + wave);
}

// --- Harga publik testnet ----------------------------------------------------

/**
 * Ambil harga dari public REST Binance Spot testnet
 * (GET /api/v3/ticker/price). Timeout singkat; bila gagal karena jaringan,
 * geo-block, status non-200, atau payload tidak valid -> fallback mock
 * deterministik berlabel source:"mock". Tidak pernah throw karena jaringan.
 */
export async function getPrice(
  symbol: string,
  now: number = Date.now(),
): Promise<PriceResult> {
  const ticker = normalizeSymbol(symbol);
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
    return { symbol, price: mockPrice(symbol, now), source: "mock", ts: new Date(now).toISOString() };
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
