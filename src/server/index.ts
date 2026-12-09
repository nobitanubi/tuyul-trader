// Tuyul Trader — API server (node:http, tanpa framework tambahan).
// Kontrak: CONTRACT.md. Wilayah backend: src/server/**.
// Mode paper/testnet ditentukan ada-tidaknya key testnet dari halaman
// Pengaturan (tersimpan terenkripsi) atau env BINANCE_TESTNET_API_KEY/SECRET.
// Secret tidak pernah keluar lewat endpoint mana pun.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  deleteTestnetCredentials,
  ensureCredentialsTable,
  resolveTestnetCredentials,
  saveTestnetCredentials,
  testnetCredentialStatus,
  validateCredentialValue,
} from '../shared/credentials.js';
import {
  getPrice,
  getTestnetAccountBalances,
  testTestnetConnection,
} from '../shared/binance.js';
import {
  authRequired,
  changePassword,
  checkPassword,
  clearFailedLogins,
  clearedSessionCookie,
  clientIpHash,
  createSession,
  deleteSession,
  ensureAuthTables,
  initAuth,
  isDeployMode,
  loginLockSeconds,
  recordFailedLogin,
  sessionCookie,
  validSessionTokenHash,
} from './auth.js';
import {
  hydrateDb,
  loadSnapshot,
  saveSnapshot,
  serializeDb,
  supabaseConfig,
} from './store.js';
import { ensureEngineTable, runEngineTick } from './engine.js';
import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------- konfigurasi

const PORT = Number(process.env.PORT ?? 8787);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error(`PORT tidak valid: ${process.env.PORT}`);
  process.exit(1);
}
const DB_PATH = process.env.DB_PATH ?? 'data/tuyul.db';

// `db` diinisialisasi di bawah; fungsi ini hanya dipanggil setelah itu.
function isTestnetConfigured(): boolean {
  return testnetCredentialStatus(db).configured;
}
const mode = (): 'paper' | 'testnet' => (isTestnetConfigured() ? 'testnet' : 'paper');

// ------------------------------------------------------------------- database

let db: DatabaseSync;

function createSchema(): void {
  db.exec(`
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
  ${isDeployMode() || DB_PATH === ':memory:' ? '' : 'PRAGMA journal_mode = WAL;'}

  CREATE TABLE IF NOT EXISTS users (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT    NOT NULL,
    tier        TEXT    NOT NULL DEFAULT 'Premium',
    balance_idr INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT    NOT NULL
  );

  CREATE TABLE IF NOT EXISTS bots (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL REFERENCES users(id),
    pair        TEXT    NOT NULL,
    strategy    TEXT    NOT NULL CHECK (strategy IN ('scalping','dca','grid')),
    capital_idr INTEGER NOT NULL CHECK (capital_idr > 0),
    risk        TEXT    NOT NULL CHECK (risk IN ('rendah','sedang','tinggi')),
    status      TEXT    NOT NULL DEFAULT 'aktif' CHECK (status IN ('aktif','jeda')),
    pnl_idr     INTEGER NOT NULL DEFAULT 0,
    pnl_pct     REAL    NOT NULL DEFAULT 0,
    win_rate    REAL    NOT NULL DEFAULT 0,
    created_at  TEXT    NOT NULL,
    updated_at  TEXT    NOT NULL
  );

  CREATE TABLE IF NOT EXISTS positions (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    bot_id      INTEGER NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    pair        TEXT    NOT NULL,
    side        TEXT    NOT NULL DEFAULT 'LONG',
    quantity    REAL    NOT NULL DEFAULT 0,
    entry_price REAL    NOT NULL DEFAULT 0,
    status      TEXT    NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
    opened_at   TEXT    NOT NULL,
    closed_at   TEXT
  );

  CREATE TABLE IF NOT EXISTS orders (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    bot_id          INTEGER REFERENCES bots(id) ON DELETE SET NULL,
    pair            TEXT    NOT NULL,
    side            TEXT    NOT NULL CHECK (side IN ('BUY','SELL')),
    quantity        REAL    NOT NULL DEFAULT 0,
    price           REAL    NOT NULL DEFAULT 0,
    status          TEXT    NOT NULL DEFAULT 'filled',
    source          TEXT    NOT NULL DEFAULT 'paper',
    idempotency_key TEXT    NOT NULL UNIQUE,
    created_at      TEXT    NOT NULL
  );

  CREATE TABLE IF NOT EXISTS transactions (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id),
    bot_id     INTEGER REFERENCES bots(id) ON DELETE SET NULL,
    pair       TEXT    NOT NULL,
    side       TEXT    NOT NULL CHECK (side IN ('BUY','SELL','STOP_LOSS')),
    amount_idr INTEGER NOT NULL,
    price_idr  INTEGER NOT NULL DEFAULT 0,
    created_at TEXT    NOT NULL
  );

  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS audit_log (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    action     TEXT NOT NULL,
    detail     TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
`);
  // Tabel kredensial exchange (terenkripsi; kolom environment testnet/live,
  // yang dipakai saat ini hanya 'testnet') — skema di src/shared/credentials.ts.
  ensureCredentialsTable(db);
}

const nowIso = (): string => new Date().toISOString();

function audit(action: string, detail: unknown): void {
  db.prepare('INSERT INTO audit_log (action, detail, created_at) VALUES (?, ?, ?)')
    .run(action, typeof detail === 'string' ? detail : JSON.stringify(detail), nowIso());
}

// ------------------------------------------------------------------- settings

const SETTING_DEFAULTS: Record<string, string> = {
  notifications: 'true',
  maxRiskPct: '5',
  maxDrawdownPct: '10',
  killSwitch: 'false',
};
function seedSettings(): void {
  for (const [key, value] of Object.entries(SETTING_DEFAULTS)) {
    db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').run(key, value);
  }
}

function getSetting(key: string): string {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? SETTING_DEFAULTS[key] ?? '';
}
function setSetting(key: string, value: string): void {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value);
}
const killSwitchOn = (): boolean => getSetting('killSwitch') === 'true';

interface Settings {
  notifications: boolean;
  maxRiskPct: number;
  maxDrawdownPct: number;
}
function readSettings(): Settings {
  return {
    notifications: getSetting('notifications') === 'true',
    maxRiskPct: Number(getSetting('maxRiskPct')) || 0,
    maxDrawdownPct: Number(getSetting('maxDrawdownPct')) || 0,
  };
}

// ----------------------------------------------------------------------- seed
// Seed demo/paper HANYA bila DB kosong (belum ada user).

function seedIfEmpty(): void {
  const row = db.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number };
  if (row.c > 0) return;

  const now = new Date();
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const elapsed = now.getTime() - startOfDay.getTime();
  // Hari ini: pecahan dari waktu yang sudah lewat hari ini (selalu lampau, selalu hari ini).
  const todayAt = (frac: number): string =>
    new Date(startOfDay.getTime() + Math.max(60_000, elapsed * frac)).toISOString();
  // Kemarin: jam tetap waktu lokal.
  const yesterdayAt = (hour: number, minute = 0): string =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, hour, minute).toISOString();

  db.exec('BEGIN');
  try {
    const user = db
      .prepare('INSERT INTO users (name, tier, balance_idr, created_at) VALUES (?, ?, ?, ?)')
      .run('nobi', 'Premium', 25_420_000, nowIso());
    const userId = Number(user.lastInsertRowid);

    const insertBot = db.prepare(
      `INSERT INTO bots (user_id, pair, strategy, capital_idr, risk, status, pnl_idr, pnl_pct, win_rate, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const btcBot = Number(
      insertBot.run(userId, 'BTC/USDT', 'scalping', 5_000_000, 'rendah', 'aktif', 412_500, 8.25, 68, nowIso(), nowIso())
        .lastInsertRowid,
    );
    const ethBot = Number(
      insertBot.run(userId, 'ETH/USDT', 'dca', 3_000_000, 'sedang', 'aktif', 186_000, 6.2, 61, nowIso(), nowIso())
        .lastInsertRowid,
    );
    const solBot = Number(
      insertBot.run(userId, 'SOL/USDT', 'grid', 2_000_000, 'tinggi', 'jeda', -74_000, -3.7, 47, nowIso(), nowIso())
        .lastInsertRowid,
    );

    // amount_idr: SELL/STOP_LOSS = P&L terealisasi (+ untung / - rugi);
    // BUY = dana keluar (negatif). Filter profit/loss mengecualikan BUY.
    const insertTx = db.prepare(
      `INSERT INTO transactions (user_id, bot_id, pair, side, amount_idr, price_idr, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    insertTx.run(userId, ethBot, 'ETH/USDT', 'SELL', 340_000, 55_120_000, todayAt(0.75));
    insertTx.run(userId, btcBot, 'BTC/USDT', 'BUY', -1_250_000, 1_548_000_000, todayAt(0.5));
    insertTx.run(userId, solBot, 'SOL/USDT', 'SELL', 215_000, 3_425_000, todayAt(0.25));
    insertTx.run(userId, ethBot, 'ETH/USDT', 'BUY', -900_000, 53_800_000, yesterdayAt(16, 40));
    insertTx.run(userId, null, 'XRP/USDT', 'STOP_LOSS', -120_000, 37_600, yesterdayAt(13, 15));
    insertTx.run(userId, null, 'BNB/USDT', 'SELL', 98_000, 11_120_000, yesterdayAt(9, 30));

    audit('seed', { note: 'Seed demo/paper: user nobi, 3 bot, 6 transaksi contoh' });
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
/** Buat skema + seed + auth di database yang diberikan (file lokal / in-memory deploy). */
export function initDb(
  target: DatabaseSync,
  snapshot?: Record<string, Record<string, unknown>[]> | null,
): void {
  db = target;
  createSchema();
  ensureEngineTable(db);
  ensureAuthTables(db);
  if (snapshot) hydrateDb(db, snapshot);
  seedSettings();
  seedIfEmpty();
  initAuth(db);
}

// -------------------------------------------------------------------- helpers

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
const bad = (msg: string): HttpError => new HttpError(400, msg);

const round2 = (n: number): number => Math.round(n * 100) / 100;
const round1 = (n: number): number => Math.round(n * 10) / 10;

interface UserRow {
  id: number;
  name: string;
  tier: string;
  balance_idr: number;
}
function getUser(): UserRow {
  const user = db.prepare('SELECT id, name, tier, balance_idr FROM users ORDER BY id LIMIT 1').get() as
    | UserRow
    | undefined;
  if (!user) throw new HttpError(500, 'User belum ter-seed');
  return user;
}

interface BotRow {
  id: number;
  pair: string;
  strategy: string;
  capital_idr: number;
  risk: string;
  status: string;
  pnl_idr: number;
  pnl_pct: number;
  win_rate: number;
}
interface Bot {
  id: number;
  pair: string;
  strategy: string;
  capitalIdr: number;
  risk: string;
  status: string;
  pnlPct: number;
  pnlIdr: number;
  winRate: number;
}
const toBot = (r: BotRow): Bot => ({
  id: r.id,
  pair: r.pair,
  strategy: r.strategy,
  capitalIdr: r.capital_idr,
  risk: r.risk,
  status: r.status,
  pnlPct: round2(r.pnl_pct),
  pnlIdr: r.pnl_idr,
  winRate: round1(r.win_rate),
});
const BOT_COLS = 'id, pair, strategy, capital_idr, risk, status, pnl_idr, pnl_pct, win_rate';
function listBots(): Bot[] {
  return (db.prepare(`SELECT ${BOT_COLS} FROM bots ORDER BY id`).all() as unknown as BotRow[]).map(toBot);
}
function getBotRow(id: number): BotRow {
  const row = db.prepare(`SELECT ${BOT_COLS} FROM bots WHERE id = ?`).get(id) as BotRow | undefined;
  if (!row) throw new HttpError(404, 'Bot tidak ditemukan');
  return row;
}

interface TxRow {
  id: number;
  pair: string;
  side: string;
  amount_idr: number;
  price_idr: number;
  created_at: string;
  bot_id: number | null;
}
const toTx = (r: TxRow) => ({
  id: r.id,
  pair: r.pair,
  side: r.side,
  amountIdr: r.amount_idr,
  priceIdr: r.price_idr,
  createdAt: r.created_at,
});

// P&L terealisasi = SELL + STOP_LOSS (BUY bukan profit/rugi).
const isClosed = (side: string): boolean => side === 'SELL' || side === 'STOP_LOSS';

function allTransactions(): TxRow[] {
  return db
    .prepare(
      'SELECT id, pair, side, amount_idr, price_idr, created_at, bot_id FROM transactions ORDER BY created_at DESC, id DESC',
    )
    .all() as unknown as TxRow[];
}

const localDateKey = (d: Date): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

function profitOn(txs: TxRow[], dateKey: string): number {
  return txs
    .filter((t) => isClosed(t.side) && localDateKey(new Date(t.created_at)) === dateKey)
    .reduce((sum, t) => sum + t.amount_idr, 0);
}

const DAY_LABELS = ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'];
const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];

/** Deret profit per bucket mundur dari hari ini (bucket terakhir = hari ini). */
function profitSeries(
  txs: TxRow[],
  buckets: number,
  bucketDays: number,
  label: (bucketStart: Date, index: number) => string,
): { label: string; valueIdr: number }[] {
  const today = new Date();
  const startToday = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const series: { label: string; valueIdr: number }[] = [];
  for (let i = buckets - 1; i >= 0; i--) {
    const start = new Date(startToday.getTime() - i * bucketDays * 86_400_000);
    const end = new Date(start.getTime() + bucketDays * 86_400_000);
    const valueIdr = txs
      .filter((t) => {
        if (!isClosed(t.side)) return false;
        const at = new Date(t.created_at).getTime();
        return at >= start.getTime() && at < end.getTime();
      })
      .reduce((sum, t) => sum + t.amount_idr, 0);
    series.push({ label: label(start, buckets - 1 - i), valueIdr });
  }
  return series;
}

function stats(txs: TxRow[], balanceIdr: number) {
  const closed = txs.filter((t) => isClosed(t.side));
  const wins = closed.filter((t) => t.amount_idr > 0);
  const losses = closed.filter((t) => t.amount_idr < 0);
  const totalProfitIdr = closed.reduce((s, t) => s + t.amount_idr, 0);
  const grossProfit = wins.reduce((s, t) => s + t.amount_idr, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.amount_idr, 0));

  // Max drawdown dari kurva profit kumulatif (urutan kronologis).
  let cumulative = 0;
  let peak = 0;
  let maxDd = 0;
  for (const t of [...closed].reverse()) {
    cumulative += t.amount_idr;
    peak = Math.max(peak, cumulative);
    maxDd = Math.max(maxDd, peak - cumulative);
  }

  return {
    totalProfitIdr,
    totalProfitPct: balanceIdr > 0 ? round2((totalProfitIdr / balanceIdr) * 100) : 0,
    winRate: closed.length ? round1((wins.length / closed.length) * 100) : 0,
    totalTrades: txs.length,
    profitCount: wins.length,
    lossCount: losses.length,
    maxDrawdownPct: balanceIdr > 0 ? round2((maxDd / balanceIdr) * 100) : 0,
    profitFactor: grossLoss > 0 ? round2(grossProfit / grossLoss) : grossProfit > 0 ? grossProfit : 0,
  };
}

// ------------------------------------------------------------------ validasi

const STRATEGIES = ['scalping', 'dca', 'grid'] as const;
const RISKS = ['rendah', 'sedang', 'tinggi'] as const;
const MAX_IDR = 1_000_000_000_000;

function validPair(value: unknown): string {
  if (typeof value !== 'string') throw bad('pair wajib berupa string, contoh "BTC/USDT"');
  const pair = value.trim().toUpperCase();
  if (!/^[A-Z0-9]{2,15}\/[A-Z0-9]{2,15}$/.test(pair)) {
    throw bad('pair tidak valid, contoh "BTC/USDT"');
  }
  return pair;
}
function validEnum<T extends readonly string[]>(value: unknown, allowed: T, field: string): T[number] {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw bad(`${field} harus salah satu dari: ${allowed.join(', ')}`);
  }
  return value as T[number];
}
function validAmountIdr(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0 || value > MAX_IDR) {
    throw bad(`${field} harus bilangan bulat positif (maks Rp${MAX_IDR.toLocaleString('id-ID')})`);
  }
  return value;
}
function validPct(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) {
    throw bad(`${field} harus angka 0–100`);
  }
  return value;
}

// --------------------------------------------------------------------- market
// Harga publik Binance testnet via src/shared/binance.ts; fallback mock
// deterministik berlabel source:"mock" bila jaringan/geo-block gagal.

async function getMarketPrice(rawSymbol: string) {
  const symbol = rawSymbol.trim().toUpperCase().replace(/[-_/]/g, '');
  if (!/^[A-Z0-9]{2,20}$/.test(symbol)) throw bad('symbol tidak valid, contoh "BTCUSDT"');
  return getPrice(symbol);
}

// ---------------------------------------------------------------------- http

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    ...extraHeaders,
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 65_536) throw bad('Body terlalu besar');
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw bad('Body harus JSON valid');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw bad('Body harus berupa objek JSON');
  }
  return parsed as Record<string, unknown>;
}

function applyCors(req: IncomingMessage, res: ServerResponse): void {
  const origin = req.headers.origin;
  // CORS hanya untuk dev lokal (Vite di localhost/127.0.0.1, port berapa pun).
  if (origin && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }
}

// -------------------------------------------------------------------- routes

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  applyCors(req, res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = req.method ?? 'GET';
  const botMatch = path.match(/^\/api\/bots\/(\d+)(\/toggle)?$/);
  const marketMatch = path.match(/^\/api\/market\/([^/]+)$/);

  // GET /api/health
  if (method === 'GET' && path === '/api/health') {
    return sendJson(res, 200, { ok: true, app: 'Tuyul Trader', mode: mode(), killSwitch: killSwitchOn() });
  }

  // ------------------------------------------------------------- auth
  const cookieHeader = req.headers.cookie;
  const sessionHash = validSessionTokenHash(db, cookieHeader);
  const authenticated = !authRequired(db) || sessionHash !== null;

  // GET /api/auth/me — publik, untuk frontend memutuskan layar login.
  if (method === 'GET' && path === '/api/auth/me') {
    return sendJson(res, 200, {
      authenticated,
      authRequired: authRequired(db),
    });
  }

  // POST /api/auth/login {password}
  if (method === 'POST' && path === '/api/auth/login') {
    const body = await readJsonBody(req);
    const ipHash = clientIpHash(req.headers);
    const locked = loginLockSeconds(db, ipHash);
    if (locked > 0) {
      return sendJson(
        res,
        429,
        { error: `Terlalu banyak percobaan login. Coba lagi dalam ${locked} detik.` },
        { 'Retry-After': String(locked) },
      );
    }
    if (!authRequired(db)) {
      return sendJson(res, 200, { ok: true, authenticated: true, authRequired: false });
    }
    if (!checkPassword(db, body.password)) {
      recordFailedLogin(db, ipHash);
      audit('auth.login_failed', {});
      throw new HttpError(401, 'Kata sandi salah.');
    }
    clearFailedLogins(db, ipHash);
    const token = createSession(db);
    audit('auth.login', {});
    return sendJson(
      res,
      200,
      { ok: true, authenticated: true, authRequired: true },
      { 'Set-Cookie': sessionCookie(token) },
    );
  }

  // POST /api/auth/logout
  if (method === 'POST' && path === '/api/auth/logout') {
    await readJsonBody(req);
    deleteSession(db, cookieHeader);
    return sendJson(
      res,
      200,
      { ok: true, authenticated: false },
      { 'Set-Cookie': clearedSessionCookie() },
    );
  }

  // Tick cron: terlindungi secret, tanpa sesi. Vercel Cron mengirim
  // GET + Authorization: Bearer <CRON_SECRET>; TUYUL_CRON_SECRET juga
  // diterima (header Authorization Bearer atau x-cron-secret).
  if ((method === 'GET' || method === 'POST') && path === '/api/cron/tick') {
    if (method === 'POST') await readJsonBody(req);
    const expected = [
      process.env.TUYUL_CRON_SECRET?.trim(),
      process.env.CRON_SECRET?.trim(),
    ].filter((v): v is string => Boolean(v));
    const authHeader = req.headers.authorization ?? '';
    const provided =
      (authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '') ||
      (typeof req.headers['x-cron-secret'] === 'string'
        ? req.headers['x-cron-secret']
        : '');
    const secretOk =
      expected.length > 0 &&
      provided.length > 0 &&
      expected.some((candidate) => {
        const a = Buffer.from(candidate);
        const b = Buffer.from(provided);
        return a.length === b.length && timingSafeEqual(a, b);
      });
    if (!secretOk) throw new HttpError(401, 'Secret cron tidak valid.');
    const summary = await runEngineTick(db, { bucketMs: 60_000 });
    audit('engine.tick', { source: 'cron', ...summary });
    return sendJson(res, 200, summary);
  }

  // Semua endpoint di bawah ini wajib sesi (bila auth aktif).
  if (!authenticated) {
    throw new HttpError(401, 'Silakan login dulu.');
  }

  // POST /api/auth/change-password {currentPassword, newPassword}
  if (method === 'POST' && path === '/api/auth/change-password') {
    const body = await readJsonBody(req);
    const result = changePassword(
      db,
      body.currentPassword,
      body.newPassword,
      sessionHash,
    );
    if (!result.ok) throw new HttpError(result.status, result.error);
    audit('auth.change_password', {});
    return sendJson(res, 200, { ok: true });
  }

  // POST /api/engine/tick — pemicu tick saat dashboard dibuka,
  // di-throttle server agar tidak spam (default min 60 detik).
  if (method === 'POST' && path === '/api/engine/tick') {
    await readJsonBody(req);
    const minIntervalMs = Math.max(
      5_000,
      Number(process.env.TUYUL_TICK_MIN_INTERVAL_MS) || 60_000,
    );
    const last = Number(getSetting('lastEngineTickAt')) || 0;
    const now = Date.now();
    if (now - last < minIntervalMs) {
      return sendJson(res, 200, {
        ok: true,
        skipped: true,
        reason: 'throttle',
        nextInMs: minIntervalMs - (now - last),
      });
    }
    setSetting('lastEngineTickAt', String(now));
    const summary = await runEngineTick(db, { bucketMs: minIntervalMs });
    audit('engine.tick', { source: 'dashboard', ...summary });
    return sendJson(res, 200, { ...summary, skipped: false });
  }

  // GET /api/dashboard
  if (method === 'GET' && path === '/api/dashboard') {
    const user = getUser();
    const txs = allTransactions();
    const s = stats(txs, user.balance_idr);
    const profitTodayIdr = profitOn(txs, localDateKey(new Date()));
    const bots = listBots();
    const botStrategy = new Map(
      (db.prepare('SELECT id, strategy FROM bots').all() as { id: number; strategy: string }[]).map(
        (b) => [b.id, b.strategy],
      ),
    );
    const activity = txs.slice(0, 8).map((t) => ({
      id: t.id,
      text:
        t.side === 'BUY'
          ? `Beli ${t.pair}`
          : t.side === 'SELL'
            ? `Jual ${t.pair}`
            : `Stop loss ${t.pair}`,
      detail:
        t.bot_id && botStrategy.has(t.bot_id)
          ? `Bot ${t.pair} • ${botStrategy.get(t.bot_id)}`
          : mode() === 'testnet'
            ? 'Binance testnet'
            : 'Paper trading',
      amountIdr: t.amount_idr,
      createdAt: t.created_at,
    }));
    return sendJson(res, 200, {
      user: { name: user.name, balanceIdr: user.balance_idr },
      profitTodayIdr,
      profitTodayPct: user.balance_idr > 0 ? round2((profitTodayIdr / user.balance_idr) * 100) : 0,
      totalProfitIdr: s.totalProfitIdr,
      totalProfitPct: s.totalProfitPct,
      winRate: s.winRate,
      totalTrades: s.totalTrades,
      activeBots: bots.filter((b) => b.status === 'aktif').length,
      performance: profitSeries(txs, 7, 1, (start) => DAY_LABELS[start.getDay()]),
      bots,
      activity,
    });
  }

  // GET /api/transactions?filter=all|buy|sell|profit|loss
  if (method === 'GET' && path === '/api/transactions') {
    const filter = url.searchParams.get('filter') ?? 'all';
    if (!['all', 'buy', 'sell', 'profit', 'loss'].includes(filter)) {
      throw bad('filter harus salah satu dari: all, buy, sell, profit, loss');
    }
    const user = getUser();
    const txs = allTransactions();
    const s = stats(txs, user.balance_idr);
    const items = txs.filter((t) => {
      switch (filter) {
        case 'buy': return t.side === 'BUY';
        case 'sell': return t.side === 'SELL';
        case 'profit': return isClosed(t.side) && t.amount_idr > 0;
        case 'loss': return isClosed(t.side) && t.amount_idr < 0;
        default: return true;
      }
    });
    return sendJson(res, 200, {
      summary: {
        profitTodayIdr: profitOn(txs, localDateKey(new Date())),
        count: txs.length,
        profitCount: s.profitCount,
        lossCount: s.lossCount,
      },
      items: items.map(toTx),
    });
  }

  // GET /api/bots
  if (method === 'GET' && path === '/api/bots') {
    const bots = listBots();
    return sendJson(res, 200, {
      bots,
      summary: {
        total: bots.length,
        active: bots.filter((b) => b.status === 'aktif').length,
        totalPnlIdr: bots.reduce((sum, b) => sum + b.pnlIdr, 0),
      },
    });
  }

  // POST /api/bots
  if (method === 'POST' && path === '/api/bots') {
    const body = await readJsonBody(req);
    const pair = validPair(body.pair);
    const strategy = validEnum(body.strategy, STRATEGIES, 'strategy');
    const capitalIdr = validAmountIdr(body.capitalIdr, 'capitalIdr');
    const risk = validEnum(body.risk, RISKS, 'risk');
    const user = getUser();
    const inserted = db
      .prepare(
        `INSERT INTO bots (user_id, pair, strategy, capital_idr, risk, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'aktif', ?, ?)`,
      )
      .run(user.id, pair, strategy, capitalIdr, risk, nowIso(), nowIso());
    const bot = toBot(getBotRow(Number(inserted.lastInsertRowid)));
    audit('bot.create', bot);
    return sendJson(res, 201, { bot });
  }

  // PATCH /api/bots/:id · POST /api/bots/:id/toggle · DELETE /api/bots/:id
  if (botMatch) {
    const id = Number(botMatch[1]);
    const isToggle = Boolean(botMatch[2]);

    if (method === 'POST' && isToggle) {
      await readJsonBody(req); // body opsional, tetap divalidasi bila ada
      const row = getBotRow(id);
      const status = row.status === 'aktif' ? 'jeda' : 'aktif';
      db.prepare('UPDATE bots SET status = ?, updated_at = ? WHERE id = ?').run(status, nowIso(), id);
      const bot = toBot(getBotRow(id));
      audit('bot.toggle', { id, status });
      return sendJson(res, 200, { bot });
    }

    if (method === 'PATCH' && !isToggle) {
      const body = await readJsonBody(req);
      getBotRow(id); // 404 bila tidak ada
      const updates: string[] = [];
      const values: (string | number)[] = [];
      if ('capitalIdr' in body) {
        updates.push('capital_idr = ?');
        values.push(validAmountIdr(body.capitalIdr, 'capitalIdr'));
      }
      if ('risk' in body) {
        updates.push('risk = ?');
        values.push(validEnum(body.risk, RISKS, 'risk'));
      }
      if ('strategy' in body) {
        updates.push('strategy = ?');
        values.push(validEnum(body.strategy, STRATEGIES, 'strategy'));
      }
      if (updates.length === 0) {
        throw bad('Tidak ada field valid untuk diubah (capitalIdr, risk, strategy)');
      }
      updates.push('updated_at = ?');
      values.push(nowIso(), id);
      db.prepare(`UPDATE bots SET ${updates.join(', ')} WHERE id = ?`).run(...values);
      const bot = toBot(getBotRow(id));
      audit('bot.update', bot);
      return sendJson(res, 200, { bot });
    }

    if (method === 'DELETE' && !isToggle) {
      const row = getBotRow(id); // 404 bila tidak ada
      db.prepare('DELETE FROM bots WHERE id = ?').run(id);
      audit('bot.delete', { id, pair: row.pair });
      return sendJson(res, 200, { ok: true });
    }
  }

  // GET /api/analytics?period=7d|1m|3m
  if (method === 'GET' && path === '/api/analytics') {
    const period = url.searchParams.get('period') ?? '7d';
    if (!['7d', '1m', '3m'].includes(period)) {
      throw bad('period harus salah satu dari: 7d, 1m, 3m');
    }
    const user = getUser();
    const days = period === '7d' ? 7 : period === '1m' ? 30 : 90;
    const since = Date.now() - days * 86_400_000;
    const txs = allTransactions().filter((t) => new Date(t.created_at).getTime() >= since);
    const s = stats(txs, user.balance_idr);

    const series =
      period === '7d'
        ? profitSeries(txs, 7, 1, (start) => DAY_LABELS[start.getDay()])
        : period === '1m'
          ? profitSeries(txs, 5, 7, (start) => `${start.getDate()} ${MONTH_LABELS[start.getMonth()]}`)
          : profitSeries(txs, 13, 7, (start) => `${start.getDate()} ${MONTH_LABELS[start.getMonth()]}`);

    const byPair = new Map<string, number>();
    for (const t of txs) {
      if (isClosed(t.side)) byPair.set(t.pair, (byPair.get(t.pair) ?? 0) + t.amount_idr);
    }
    const profitByPair = [...byPair.entries()]
      .map(([pair, profitIdr]) => ({ pair, profitIdr }))
      .sort((a, b) => b.profitIdr - a.profitIdr);

    const bots = listBots();
    const totalCapital = bots.reduce((sum, b) => sum + b.capitalIdr, 0);
    const capitalByPair = new Map<string, number>();
    for (const b of bots) capitalByPair.set(b.pair, (capitalByPair.get(b.pair) ?? 0) + b.capitalIdr);
    const allocation =
      totalCapital > 0
        ? [...capitalByPair.entries()]
            .map(([pair, capital]) => ({ pair, pct: round1((capital / totalCapital) * 100) }))
            .sort((a, b) => b.pct - a.pct)
        : [];

    return sendJson(res, 200, {
      period,
      totalProfitIdr: s.totalProfitIdr,
      totalProfitPct: s.totalProfitPct,
      series,
      winRate: s.winRate,
      totalTrades: s.totalTrades,
      maxDrawdownPct: s.maxDrawdownPct,
      profitFactor: s.profitFactor,
      profitByPair,
      allocation,
    });
  }

  // GET /api/profile
  if (method === 'GET' && path === '/api/profile') {
    const user = getUser();
    const credentials = testnetCredentialStatus(db);
    return sendJson(res, 200, {
      name: user.name,
      tier: user.tier,
      balanceIdr: user.balance_idr,
      exchangeConnected: credentials.configured,
      exchangeCredentials: credentials,
      mode: mode(),
      settings: readSettings(),
    });
  }

  // GET /api/exchange-credentials — status saja (boolean + mask 4 char
  // terakhir API key); secret/key penuh TIDAK PERNAH dikembalikan.
  if (method === 'GET' && path === '/api/exchange-credentials') {
    return sendJson(res, 200, {
      ...testnetCredentialStatus(db),
      mode: mode(),
    });
  }

  // POST /api/exchange-credentials — simpan key TESTNET dari Pengaturan,
  // terenkripsi at-rest di server. Environment live tidak diterima.
  if (method === 'POST' && path === '/api/exchange-credentials') {
    const body = await readJsonBody(req);
    if ('environment' in body && body.environment !== 'testnet') {
      throw bad('Hanya key Binance TESTNET yang diterima saat ini; mode live belum diaktifkan.');
    }
    let apiKey: string;
    let apiSecret: string;
    try {
      apiKey = validateCredentialValue(body.apiKey, 'API Key');
      apiSecret = validateCredentialValue(body.secretKey, 'Secret Key');
    } catch (err) {
      throw bad(err instanceof Error ? err.message : 'Key testnet tidak valid.');
    }
    saveTestnetCredentials(db, { apiKey, apiSecret });
    audit('exchange_credentials.save', { environment: 'testnet' });
    return sendJson(res, 200, {
      ...testnetCredentialStatus(db),
      mode: mode(),
    });
  }

  // DELETE /api/exchange-credentials — hapus key dari Pengaturan
  // (key dari env server, bila ada, tetap berlaku sebagai fallback).
  if (method === 'DELETE' && path === '/api/exchange-credentials') {
    const deleted = deleteTestnetCredentials(db);
    audit('exchange_credentials.delete', { environment: 'testnet', deleted });
    return sendJson(res, 200, {
      ok: true,
      deleted,
      ...testnetCredentialStatus(db),
      mode: mode(),
    });
  }

  // POST /api/exchange-credentials/test — tes koneksi signed GET account
  // testnet, TANPA order. Kegagalan (geo-block/key salah) dilaporkan
  // jujur sebagai ok:false, bukan error HTTP.
  if (method === 'POST' && path === '/api/exchange-credentials/test') {
    await readJsonBody(req); // body opsional, tetap divalidasi bila ada
    let resolved: ReturnType<typeof resolveTestnetCredentials>;
    try {
      resolved = resolveTestnetCredentials(db);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Kredensial tersimpan tidak bisa dibaca.';
      audit('exchange_credentials.test', { environment: 'testnet', ok: false });
      return sendJson(res, 200, { ok: false, message, environment: 'testnet', source: null });
    }
    if (!resolved) {
      throw bad('Key testnet belum terisi. Simpan dulu API Key + Secret Key testnet di Pengaturan.');
    }
    const result = await testTestnetConnection(resolved.credentials);
    audit('exchange_credentials.test', {
      environment: 'testnet',
      source: resolved.source,
      ok: result.ok,
    });
    return sendJson(res, 200, {
      ok: result.ok,
      message: result.message,
      environment: 'testnet',
      source: resolved.source,
    });
  }

  // PATCH /api/settings
  if (method === 'PATCH' && path === '/api/settings') {
    const body = await readJsonBody(req);
    let changed = false;
    if ('notifications' in body) {
      if (typeof body.notifications !== 'boolean') throw bad('notifications harus boolean');
      setSetting('notifications', String(body.notifications));
      changed = true;
    }
    if ('maxRiskPct' in body) {
      setSetting('maxRiskPct', String(validPct(body.maxRiskPct, 'maxRiskPct')));
      changed = true;
    }
    if ('maxDrawdownPct' in body) {
      setSetting('maxDrawdownPct', String(validPct(body.maxDrawdownPct, 'maxDrawdownPct')));
      changed = true;
    }
    if (!changed) throw bad('Tidak ada field valid untuk diubah (notifications, maxRiskPct, maxDrawdownPct)');
    const settings = readSettings();
    audit('settings.update', settings);
    return sendJson(res, 200, { settings });
  }

  // POST /api/topup
  if (method === 'POST' && path === '/api/topup') {
    const body = await readJsonBody(req);
    const amountIdr = validAmountIdr(body.amountIdr, 'amountIdr');
    const user = getUser();
    db.prepare('UPDATE users SET balance_idr = balance_idr + ? WHERE id = ?').run(amountIdr, user.id);
    const balanceIdr = getUser().balance_idr;
    audit('topup', { amountIdr, balanceIdr });
    return sendJson(res, 200, { balanceIdr });
  }

  // POST /api/kill-switch
  if (method === 'POST' && path === '/api/kill-switch') {
    const body = await readJsonBody(req);
    if (typeof body.enabled !== 'boolean') throw bad('enabled harus boolean');
    setSetting('killSwitch', String(body.enabled));
    audit('kill_switch', { enabled: body.enabled });
    return sendJson(res, 200, { killSwitch: body.enabled });
  }

  // GET /api/testnet-balance — saldo akun Binance Testnet ASLI (signed
  // GET account), terpisah dari saldo paper. Gagal = ok:false +
  // balances kosong, tidak ada angka palsu.
  if (method === 'GET' && path === '/api/testnet-balance') {
    let resolved: ReturnType<typeof resolveTestnetCredentials> = null;
    try {
      resolved = resolveTestnetCredentials(db);
    } catch {
      return sendJson(res, 200, {
        configured: true,
        ok: false,
        source: 'settings',
        balances: [],
        message:
          'Kredensial tersimpan tidak bisa dibaca. Hapus lalu simpan ulang key testnet.',
        ts: nowIso(),
      });
    }
    if (!resolved) {
      return sendJson(res, 200, {
        configured: false,
        ok: false,
        source: null,
        balances: [],
        message: 'Key testnet belum terisi — saldo yang tampil di aplikasi masih paper/simulasi.',
        ts: nowIso(),
      });
    }
    const result = await getTestnetAccountBalances(resolved.credentials);
    return sendJson(res, 200, {
      configured: true,
      ok: result.ok,
      source: resolved.source,
      balances: result.balances,
      message: result.message,
      ts: nowIso(),
    });
  }

  // GET /api/market/:symbol
  if (method === 'GET' && marketMatch) {
    const price = await getMarketPrice(decodeURIComponent(marketMatch[1]));
    return sendJson(res, 200, price);
  }

  const knownPaths = [
    '/api/health', '/api/dashboard', '/api/transactions', '/api/bots',
    '/api/analytics', '/api/profile', '/api/settings', '/api/topup', '/api/kill-switch',
    '/api/exchange-credentials', '/api/exchange-credentials/test',
    '/api/auth/me', '/api/auth/login', '/api/auth/logout',
    '/api/auth/change-password', '/api/cron/tick', '/api/engine/tick',
    '/api/testnet-balance',
  ];
  if (knownPaths.includes(path) || botMatch || marketMatch) {
    throw new HttpError(405, `Method ${method} tidak diizinkan untuk ${path}`);
  }
  throw new HttpError(404, 'Endpoint tidak ditemukan');
}

// ------------------------------------------------- entry lokal & serverless

let localDbReady = false;

function ensureLocalDb(): void {
  if (localDbReady) return;
  if (DB_PATH !== ':memory:') {
    mkdirSync(dirname(resolve(DB_PATH)), { recursive: true });
  }
  initDb(new DatabaseSync(DB_PATH));
  localDbReady = true;
}

/**
 * Handler HTTP untuk lokal maupun Vercel serverless (api/[...path].js).
 * Mode deploy (SUPABASE_URL+SUPABASE_SERVICE_ROLE_KEY terisi): muat
 * snapshot state dari Supabase, hidrasi SQLite in-memory, jalankan
 * handler yang sama, lalu simpan snapshot kembali untuk request yang
 * memutasi state (bukan GET, kecuali login/logout/cron yang memang
 * menulis sesi/audit). Mode lokal: SQLite file persisten seperti biasa.
 */
export async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  try {
    const cfg = supabaseConfig();
    if (cfg) {
      const snapshot = await loadSnapshot(cfg);
      const memoryDb = new DatabaseSync(':memory:');
      try {
        initDb(memoryDb, snapshot);
        const method = req.method ?? 'GET';
        const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
        // Cron tick via GET tetap memutasi state; login gagal menulis
        // attempt/audit sebelum throw — keduanya harus ikut tersimpan.
        const mutates =
          method !== 'GET' || pathname === '/api/cron/tick' || snapshot === null;
        try {
          await handle(req, res);
        } catch (err) {
          if (mutates) await saveSnapshot(cfg, serializeDb(memoryDb));
          throw err;
        }
        if (mutates) await saveSnapshot(cfg, serializeDb(memoryDb));
      } finally {
        memoryDb.close();
      }
    } else {
      if (isDeployMode()) {
        // Di Vercel tanpa Supabase tidak ada penyimpanan persisten:
        // gagal tertutup dengan pesan jelas, bukan diam-diam kehilangan data.
        throw new Error(
          'SUPABASE_URL dan SUPABASE_SERVICE_ROLE_KEY wajib diisi di mode deploy.',
        );
      }
      ensureLocalDb();
      await handle(req, res);
    }
  } catch (err) {
    if (err instanceof HttpError) {
      if (!res.headersSent) sendJson(res, err.status, { error: err.message });
      else res.end();
    } else {
      console.error('Error tak terduga:', err instanceof Error ? err.message : err);
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'Kesalahan internal server' });
      } else res.end();
    }
  }
}

export default handleRequest;

// Server lokal hanya jalan bila file ini dieksekusi langsung
// (`npm run api`), bukan saat diimpor fungsi serverless/tes.
const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  ensureLocalDb();
  const server = createServer((req, res) => {
    void handleRequest(req, res);
  });
  server.listen(PORT, () => {
    console.log(
      `Tuyul Trader API jalan di http://localhost:${PORT} (mode=${mode()}, db=${DB_PATH})`,
    );
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      server.close(() => {
        db.close();
        process.exit(0);
      });
    });
  }
}
