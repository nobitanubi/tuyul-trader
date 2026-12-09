// Tuyul Trader — API server (node:http, tanpa framework tambahan).
// Kontrak: CONTRACT.md. Wilayah backend: src/server/**.
// Mode paper/testnet ditentukan ada-tidaknya key testnet dari halaman
// Pengaturan (tersimpan terenkripsi) atau env BINANCE_TESTNET_API_KEY/SECRET.
// Secret tidak pernah keluar lewat endpoint mana pun.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  deleteTestnetCredentials,
  ensureCredentialsTable,
  migrateCredentialsTable,
  resolveTestnetCredentials,
  saveTestnetCredentials,
  testnetCredentialStatus,
  validateCredentialValue,
} from '../shared/credentials.js';
import {
  enrichBalancesWithConversion,
  getAllTestnetPrices,
  getKlines,
  getPrice,
  getTestnetAccountBalances,
  getUsdIdrRate,
  testTestnetConnection,
} from '../shared/binance.js';
import {
  authRequired,
  changePassword,
  clearFailedLogins,
  clearedSessionCookie,
  clientIpHash,
  createSession,
  deleteSession,
  ensureAccountColumns,
  ensureAuthTables,
  initAuth,
  isDeployMode,
  legacyAccount,
  loginLockSeconds,
  recordFailedLogin,
  recordRegisterAttempt,
  registerAccount,
  registerLockSeconds,
  sessionAccount,
  sessionCookie,
  verifyLogin,
  type Account,
} from './auth.js';
import {
  hydrateDb,
  loadSnapshotVersioned,
  saveSnapshotConditional,
  serializeDb,
  supabaseConfig,
} from './store.js';
import { EmergencyStopError, emergencyStopBot, ensureBotEmergencyStopColumn, ensureBotTpSlColumns, ensureEngineTable, ensureTransactionSides, runEngineTick } from './engine.js';
import { assetProfile, computeIndicators, recommendStrategy, strategyExitLevels, type AssetProfile, type MarketIndicators, type StrategyKind } from '../shared/strategy.js';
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
// Mode & kredensial selalu per akun: key env server hanya fallback
// akun legacy nobi, akun terdaftar lain wajib key sendiri.
const allowEnvCredentials = (account: Account): boolean =>
  account.username.toLowerCase() === 'nobi';
const mode = (account: Account): 'paper' | 'testnet' =>
  testnetCredentialStatus(db, account.id, allowEnvCredentials(account)).configured
    ? 'testnet'
    : 'paper';

// ------------------------------------------------------------------- database

let db: DatabaseSync;

function createSchema(): void {
  db.exec(`
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
  ${isDeployMode() || DB_PATH === ':memory:' ? '' : 'PRAGMA journal_mode = WAL;'}

  CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    name          TEXT    NOT NULL,
    username      TEXT,
    password_hash TEXT,
    tier          TEXT    NOT NULL DEFAULT 'Premium',
    balance_idr   INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT    NOT NULL
  );

  CREATE TABLE IF NOT EXISTS bots (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL REFERENCES users(id),
    pair        TEXT    NOT NULL,
    strategy    TEXT    NOT NULL CHECK (strategy IN ('scalping','dca','grid')),
    capital_idr INTEGER NOT NULL CHECK (capital_idr > 0),
    risk        TEXT    NOT NULL CHECK (risk IN ('rendah','sedang','tinggi')),
    status      TEXT    NOT NULL DEFAULT 'aktif' CHECK (status IN ('aktif','jeda')),
    emergency_stopped INTEGER NOT NULL DEFAULT 0,
    close_on_target INTEGER NOT NULL DEFAULT 0,
    close_target_tp_pct REAL,
    close_target_sl_pct REAL,
    take_profit_pct REAL,
    stop_loss_pct REAL,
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
    side       TEXT    NOT NULL CHECK (side IN ('BUY','SELL','STOP_LOSS','SHORT','COVER','COVER_STOP_LOSS')),
    amount_idr INTEGER NOT NULL,
    price_idr  INTEGER NOT NULL DEFAULT 0,
    created_at TEXT    NOT NULL
  );

  CREATE TABLE IF NOT EXISTS settings (
    user_id INTEGER NOT NULL DEFAULT 0,
    key     TEXT NOT NULL,
    value   TEXT NOT NULL,
    PRIMARY KEY (user_id, key)
  );

  CREATE TABLE IF NOT EXISTS audit_log (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER,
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

function audit(action: string, detail: unknown, userId: number | null = null): void {
  const cols = tableColumns('audit_log');
  if (cols.has('user_id')) {
    db.prepare('INSERT INTO audit_log (user_id, action, detail, created_at) VALUES (?, ?, ?, ?)')
      .run(userId, action, typeof detail === 'string' ? detail : JSON.stringify(detail), nowIso());
  } else {
    db.prepare('INSERT INTO audit_log (action, detail, created_at) VALUES (?, ?, ?)')
      .run(action, typeof detail === 'string' ? detail : JSON.stringify(detail), nowIso());
  }
}

function tableColumns(table: string): Set<string> {
  return new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name),
  );
}

// ------------------------------------------------------------------- settings

const SETTING_DEFAULTS: Record<string, string> = {
  notifications: 'true',
  killSwitch: 'false',
};
function seedSettingsForUser(userId: number): void {
  for (const [key, value] of Object.entries(SETTING_DEFAULTS)) {
    db.prepare('INSERT OR IGNORE INTO settings (user_id, key, value) VALUES (?, ?, ?)').run(
      userId,
      key,
      value,
    );
  }
}

function getSetting(userId: number, key: string): string {
  const row = db
    .prepare('SELECT value FROM settings WHERE user_id = ? AND key = ?')
    .get(userId, key) as { value: string } | undefined;
  return row?.value ?? SETTING_DEFAULTS[key] ?? '';
}
function setSetting(userId: number, key: string, value: string): void {
  db.prepare(
    `INSERT INTO settings (user_id, key, value) VALUES (?, ?, ?)
     ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value`,
  ).run(userId, key, value);
}
const killSwitchOn = (userId: number): boolean =>
  getSetting(userId, 'killSwitch') === 'true';

interface Settings {
  notifications: boolean;
}
function readSettings(userId: number): Settings {
  // Pengaturan risiko/TP-SL global di Profil sudah dihapus: TP/SL
  // kini per bot (bots.take_profit_pct/stop_loss_pct). Baris settings
  // lama maxRiskPct/maxDrawdownPct di snapshot tidak dibaca lagi.
  return { notifications: getSetting(userId, 'notifications') === 'true' };
}

// ----------------------------------------------------------------------- seed
// Seed demo/paper HANYA bila DB kosong (belum ada user).

function seedIfEmpty(): void {
  const row = db.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number };
  if (row.c > 0) return;
  // Akun awal nobi saja: modal simulasi (paper) Rp10.000.000, TANPA
  // bot/transaksi/angka contoh. Statistik mulai 0 dari trade nyata.
  db.prepare(
    'INSERT INTO users (name, username, tier, balance_idr, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run('nobi', 'nobi', 'Premium', 10_000_000, nowIso());
}

/**
 * Bersihkan dummy lama akun nobi SATU KALI (idempoten via penanda
 * settings dummyCleanedV1): hapus bot/transaksi/posisi/order/engine
 * state milik nobi dan reset modal simulasi ke Rp10.000.000.
 * Akun, username, hash kata sandi, sesi, settings lain, kill switch,
 * dan kredensial testnet terenkripsi TIDAK disentuh. Setelah penanda
 * terpasang, data nyata nobi tidak pernah dihapus migrasi ini lagi.
 */
function cleanLegacyDummy(): void {
  const legacy = legacyAccount(db);
  if (!legacy) return;
  const marker = db
    .prepare("SELECT value FROM settings WHERE user_id = ? AND key = 'dummyCleanedV1'")
    .get(legacy.id) as { value: string } | undefined;
  if (marker?.value === 'true') return;
  db.exec('BEGIN');
  try {
    const botIds = (
      db.prepare('SELECT id FROM bots WHERE user_id = ?').all(legacy.id) as { id: number }[]
    ).map((b) => b.id);
    for (const botId of botIds) {
      db.prepare('DELETE FROM positions WHERE bot_id = ?').run(botId);
      db.prepare('DELETE FROM orders WHERE bot_id = ?').run(botId);
      try {
        db.prepare('DELETE FROM engine_state WHERE bot_id = ?').run(botId);
      } catch { /* tabel engine belum ada di DB sangat lama */ }
    }
    db.prepare('DELETE FROM transactions WHERE user_id = ?').run(legacy.id);
    db.prepare('DELETE FROM bots WHERE user_id = ?').run(legacy.id);
    db.prepare('UPDATE users SET balance_idr = ? WHERE id = ?').run(10_000_000, legacy.id);
    db.prepare(
      `INSERT INTO settings (user_id, key, value) VALUES (?, 'dummyCleanedV1', 'true')
       ON CONFLICT(user_id, key) DO UPDATE SET value = 'true'`,
    ).run(legacy.id);
    audit('dummy_cleanup', { note: 'Data contoh lama dibersihkan; modal simulasi direset Rp10.000.000' }, legacy.id);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
/**
 * Migrasi state lama satu-pengguna ke multi-akun (idempoten):
 * settings/kredensial/sesi/audit lama menjadi milik akun legacy
 * (user paling awal = nobi), tanpa menghapus data apa pun. Aman
 * untuk snapshot Supabase lama maupun file SQLite lokal lama.
 */
function migrateLegacyState(): void {
  ensureAccountColumns(db);
  if (!tableColumns('audit_log').has('user_id')) {
    db.exec('ALTER TABLE audit_log ADD COLUMN user_id INTEGER');
  }
  if (!tableColumns('sessions').has('user_id')) {
    db.exec('ALTER TABLE sessions ADD COLUMN user_id INTEGER');
  }
  const legacy = legacyAccount(db);
  if (!legacy) return;
  const legacyId = legacy.id;

  // settings lama: PK key saja -> PK (user_id, key).
  if (!tableColumns('settings').has('user_id')) {
    db.exec(`
      CREATE TABLE settings_new (
        user_id INTEGER NOT NULL DEFAULT 0,
        key     TEXT NOT NULL,
        value   TEXT NOT NULL,
        PRIMARY KEY (user_id, key)
      );
      INSERT INTO settings_new (user_id, key, value)
        SELECT ${Number(legacyId)}, key, value FROM settings;
      DROP TABLE settings;
      ALTER TABLE settings_new RENAME TO settings;
    `);
  }
  // Baris hasil hidrasi snapshot lama (user_id default 0) -> legacy.
  db.prepare('UPDATE settings SET user_id = ? WHERE user_id IS NULL OR user_id = 0').run(legacyId);
  migrateCredentialsTable(db, legacyId);
  db.prepare('UPDATE sessions SET user_id = ? WHERE user_id IS NULL OR user_id = 0').run(legacyId);
  db.prepare('UPDATE audit_log SET user_id = ? WHERE user_id IS NULL').run(legacyId);

  // Setiap akun punya settings default sendiri.
  const users = db.prepare('SELECT id FROM users').all() as { id: number }[];
  for (const user of users) seedSettingsForUser(user.id);
}

/** Buat skema + seed + migrasi + auth di database yang diberikan (file lokal / in-memory deploy). */
export function initDb(
  target: DatabaseSync,
  snapshot?: Record<string, Record<string, unknown>[]> | null,
): void {
  db = target;
  createSchema();
  ensureTransactionSides(db);
  ensureBotEmergencyStopColumn(db);
  ensureEngineTable(db);
  ensureAuthTables(db);
  ensureAccountColumns(db);
  if (snapshot) hydrateDb(db, snapshot);
  seedIfEmpty();
  migrateLegacyState();
  ensureBotTpSlColumns(db);
  cleanLegacyDummy();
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
  username: string | null;
  tier: string;
  balance_idr: number;
}
function getUser(accountId: number): UserRow {
  const user = db
    .prepare('SELECT id, name, username, tier, balance_idr FROM users WHERE id = ?')
    .get(accountId) as UserRow | undefined;
  if (!user) throw new HttpError(500, 'Akun tidak ditemukan');
  return user;
}

interface BotRow {
  id: number;
  pair: string;
  strategy: string;
  capital_idr: number;
  risk: string;
  status: string;
  emergency_stopped: number;
  close_on_target?: number;
  close_target_tp_pct?: number | null;
  close_target_sl_pct?: number | null;
  take_profit_pct?: number | null;
  stop_loss_pct?: number | null;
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
  emergencyStopped: boolean;
  takeProfitPct: number;
  stopLossPct: number;
  closeOnTarget: { takeProfitPct: number; stopLossPct: number } | null;
  pnlPct: number;
  pnlIdr: number;
  winRate: number;
  positionDirection: 'long' | 'short' | null;
  /** Status realtime transaksi berjalan untuk modal stop darurat. */
  openPosition: {
    direction: 'long' | 'short';
    quantity: number;
    entryPriceIdr: number;
    currentPriceIdr: number | null;
    unrealizedPnlIdr: number | null;
    unrealizedPnlPct: number | null;
  } | null;
  marketIndicators: MarketIndicators | null;
  assetProfile: AssetProfile | null;
  trailing: { active: boolean; peakPnlPct: number; lockPct: number | null } | null;
}
const toBot = (r: BotRow): Bot => ({
  id: r.id,
  pair: r.pair,
  strategy: r.strategy,
  capitalIdr: r.capital_idr,
  risk: r.risk,
  status: r.status,
  emergencyStopped: Boolean(r.emergency_stopped),
  takeProfitPct: r.take_profit_pct !== null && r.take_profit_pct !== undefined && r.take_profit_pct > 0
    ? r.take_profit_pct
    : strategyExitLevels((['scalping', 'dca', 'grid'].includes(r.strategy) ? r.strategy : 'scalping') as StrategyKind, r.risk).takeProfitPct,
  stopLossPct: r.stop_loss_pct !== null && r.stop_loss_pct !== undefined && r.stop_loss_pct > 0
    ? r.stop_loss_pct
    : strategyExitLevels((['scalping', 'dca', 'grid'].includes(r.strategy) ? r.strategy : 'scalping') as StrategyKind, r.risk).stopLossPct,
  closeOnTarget: r.close_on_target
    ? { takeProfitPct: r.close_target_tp_pct ?? 0, stopLossPct: r.close_target_sl_pct ?? 0 }
    : null,
  pnlPct: r.capital_idr > 0 ? round2((r.pnl_idr / r.capital_idr) * 100) : 0,
  pnlIdr: r.pnl_idr,
  winRate: round1(r.win_rate),
  positionDirection: null,
  openPosition: null,
  marketIndicators: null,
  assetProfile: null,
  trailing: null,
});
const BOT_COLS =
  'id, pair, strategy, capital_idr, risk, status, emergency_stopped, close_on_target, close_target_tp_pct, close_target_sl_pct, take_profit_pct, stop_loss_pct, pnl_idr, pnl_pct, ' +
  "(SELECT CASE WHEN COUNT(*) = 0 THEN 0 ELSE 100.0 * SUM(amount_idr > 0) / COUNT(*) END " +
  "FROM transactions WHERE bot_id = bots.id AND side IN ('SELL', 'STOP_LOSS', 'COVER', 'COVER_STOP_LOSS')) AS win_rate";
function listBots(userId: number): Bot[] {
  return (
    db
      .prepare(`SELECT ${BOT_COLS} FROM bots WHERE user_id = ? ORDER BY id`)
      .all(userId) as unknown as BotRow[]
  ).map(toBot);
}
function getBotRow(id: number, userId: number): BotRow {
  // Bot akun lain dijawab 404 yang sama seperti tidak ada (isolasi).
  const row = db
    .prepare(`SELECT ${BOT_COLS} FROM bots WHERE id = ? AND user_id = ?`)
    .get(id, userId) as BotRow | undefined;
  if (!row) throw new HttpError(404, 'Bot tidak ditemukan');
  return row;
}

/**
 * Bot dengan P&L realtime: terealisasi dari transaksi tertutup bot itu
 * + belum terealisasi posisi terbuka pada harga Binance Testnet saat
 * ini (x kurs USD/IDR terkini). Bila harga/kurs tidak tersedia dan ada
 * posisi terbuka, pnlRealtime=false dan P&L hanya yang terealisasi —
 * tidak memakai angka basi tanpa label.
 */
async function realtimeBots(userId: number): Promise<(Bot & { pnlRealtime: boolean })[]> {
  const bots = listBots(userId);
  if (bots.length === 0) return bots.map((b) => ({ ...b, pnlRealtime: true }));
  const realized = new Map<number, number>(
    (db.prepare(
      `SELECT bot_id, COALESCE(SUM(amount_idr),0) AS total FROM transactions
       WHERE user_id = ? AND bot_id IS NOT NULL AND side IN ('SELL','STOP_LOSS','COVER','COVER_STOP_LOSS') GROUP BY bot_id`,
    ).all(userId) as { bot_id: number; total: number }[]).map((r) => [r.bot_id, r.total]),
  );
  const positions = db.prepare(
    `SELECT p.bot_id, p.quantity, p.entry_price, p.side FROM positions p
     JOIN bots b ON b.id = p.bot_id
     WHERE b.user_id = ? AND p.status = 'open' AND p.quantity > 0`,
  ).all(userId) as { bot_id: number; quantity: number; entry_price: number; side: string }[];
  const posByBot = new Map(positions.map((r) => [r.bot_id, r]));
  const pairs = [...new Set(bots.map((b) => b.pair))];
  const prices = new Map(await Promise.all(pairs.map(async (pair) => [pair, await getPrice(pair)] as const)));
  const fx = positions.length ? await getUsdIdrRate() : null;
  const histories = new Map<number, number[]>();
  const peaks = new Map<number, number>();
  try {
    for (const row of db.prepare(
      `SELECT e.bot_id, e.history_json, COALESCE(e.peak_pnl_pct, 0) AS peak_pnl_pct FROM engine_state e JOIN bots b ON b.id = e.bot_id WHERE b.user_id = ?`,
    ).all(userId) as { bot_id: number; history_json: string; peak_pnl_pct: number }[]) {
      try {
        const parsed = JSON.parse(row.history_json) as unknown;
        if (Array.isArray(parsed)) histories.set(row.bot_id, parsed.filter((v): v is number => typeof v === 'number' && v > 0));
        peaks.set(row.bot_id, row.peak_pnl_pct ?? 0);
      } catch { /* riwayat rusak = indikator null */ }
    }
  } catch { /* engine_state belum ada */ }
  return bots.map((bot) => {
    const realizedIdr = realized.get(bot.id) ?? 0;
    const pos = posByBot.get(bot.id);
    let pnlIdr = realizedIdr;
    let pnlRealtime = true;
    if (pos) {
      const price = prices.get(bot.pair)?.price ?? null;
      if (price !== null && fx) {
        const currentIdr = price * fx.rate;
        pnlIdr = realizedIdr + (pos.side === 'SHORT' ? pos.entry_price - currentIdr : currentIdr - pos.entry_price) * pos.quantity;
      } else {
        pnlRealtime = false;
      }
    }
    const rounded = Math.round(pnlIdr);
    const openCurrentIdr = pos && prices.get(bot.pair)?.price != null && fx
      ? (prices.get(bot.pair)!.price as number) * fx.rate : null;
    const openUnrealized = pos && openCurrentIdr !== null
      ? (pos.side === 'SHORT' ? pos.entry_price - openCurrentIdr : openCurrentIdr - pos.entry_price) * pos.quantity
      : null;
    const openNotional = pos ? pos.entry_price * pos.quantity : 0;
    const currentPrice = prices.get(bot.pair)?.price ?? null;
    const history = histories.get(bot.id) ?? [];
    const indicators = currentPrice !== null ? computeIndicators([...history, currentPrice]) : computeIndicators(history);
    const strategyKind = (['scalping', 'dca', 'grid'].includes(bot.strategy) ? bot.strategy : 'scalping') as StrategyKind;
    const marketProfile = assetProfile(strategyKind, bot.risk, indicators?.volatilityPct ?? null);
    // TP/SL yang ditampilkan = nilai per bot yang dipakai engine.
    const profile = {
      ...marketProfile,
      takeProfitPct: bot.takeProfitPct,
      stopLossPct: bot.stopLossPct,
      trailingArmPct: Number((bot.takeProfitPct * 0.4).toFixed(4)),
      trailingGivebackPct: Number(Math.max(0.05, bot.takeProfitPct * 0.2).toFixed(4)),
    };
    const peakPnlPct = pos ? Math.max(peaks.get(bot.id) ?? 0, 0) : 0;
    const trailingActive = Boolean(pos) && peakPnlPct >= profile.trailingArmPct;
    return {
      ...bot,
      pnlIdr: rounded,
      // Saldo realtime bot = modal + P&L berjalan (terealisasi +
      // belum terealisasi posisi terbuka pada harga kini).
      balanceRealtimeIdr: bot.capitalIdr + rounded,
      pnlPct: bot.capitalIdr > 0 ? round2((rounded / bot.capitalIdr) * 100) : 0,
      pnlRealtime,
      positionDirection: pos ? (pos.side === 'SHORT' ? 'short' as const : 'long' as const) : null,
      openPosition: pos ? {
        direction: pos.side === 'SHORT' ? 'short' as const : 'long' as const,
        quantity: pos.quantity,
        entryPriceIdr: Math.round(pos.entry_price),
        currentPriceIdr: openCurrentIdr !== null ? Math.round(openCurrentIdr) : null,
        unrealizedPnlIdr: openUnrealized !== null ? Math.round(openUnrealized) : null,
        unrealizedPnlPct: openUnrealized !== null && openNotional > 0 ? round2((openUnrealized / openNotional) * 100) : null,
      } : null,
      marketIndicators: indicators,
      assetProfile: profile,
      trailing: pos
        ? {
            active: trailingActive,
            peakPnlPct: round2(peakPnlPct),
            lockPct: trailingActive ? round2(Math.max(0, peakPnlPct - profile.trailingGivebackPct)) : null,
          }
        : null,
    };
  });
}

async function realtimeBot(userId: number, botId: number) {
  const bots = await realtimeBots(userId);
  const bot = bots.find((b) => b.id === botId);
  if (!bot) throw new HttpError(404, 'Bot tidak ditemukan');
  return bot;
}

/**
 * Ekuitas paper realtime = modal disetor (balance_idr: awal + top up)
 * + profit terealisasi semua transaksi tertutup + belum terealisasi
 * posisi terbuka pada harga testnet kini. ts = waktu hitung.
 */
async function paperEquity(
  userId: number,
  knownBots?: (Bot & { pnlRealtime: boolean })[],
): Promise<{
  balanceIdr: number; contributedIdr: number; realizedIdr: number;
  unrealizedIdr: number; pnlRealtime: boolean; ts: string;
}> {
  const user = getUser(userId);
  const bots = knownBots ?? (await realtimeBots(userId));
  const txs = allTransactions(userId);
  const realizedIdr = txs.filter((t) => isClosed(t.side)).reduce((sum, t) => sum + t.amount_idr, 0);
  // Unrealized dihitung dari P&L bot dikurangi realized BOT YANG MASIH
  // ADA saja. Realized transaksi bot yang sudah dihapus (bot_id NULL)
  // tetap milik akun dan tidak boleh menggerus unrealized/ekuitas.
  const liveBotIds = new Set(bots.map((b) => b.id));
  const realizedLiveBots = txs
    .filter((t) => isClosed(t.side) && t.bot_id !== null && liveBotIds.has(t.bot_id))
    .reduce((sum, t) => sum + t.amount_idr, 0);
  const botPnl = bots.reduce((sum, b) => sum + b.pnlIdr, 0);
  const unrealizedIdr = botPnl - realizedLiveBots;
  return {
    balanceIdr: user.balance_idr + realizedIdr + unrealizedIdr,
    contributedIdr: user.balance_idr,
    realizedIdr,
    unrealizedIdr,
    pnlRealtime: bots.every((b) => b.pnlRealtime),
    ts: nowIso(),
  };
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

// P&L terealisasi = penutupan long/short (BUY/SHORT membuka posisi).
const isClosed = (side: string): boolean => ['SELL', 'STOP_LOSS', 'COVER', 'COVER_STOP_LOSS'].includes(side);

function allTransactions(userId: number): TxRow[] {
  return db
    .prepare(
      `SELECT id, pair, side, amount_idr, price_idr, created_at, bot_id
       FROM transactions WHERE user_id = ? ORDER BY created_at DESC, id DESC`,
    )
    .all(userId) as unknown as TxRow[];
}

// "Hari ini" mengikuti Asia/Jakarta (WIB = UTC+7, tanpa DST), bukan
// zona server (Vercel UTC) — batas hari tidak bergeser ke 07.00 WIB.
const JAKARTA_OFFSET_MS = 7 * 3_600_000;
const jakartaParts = (d: Date) => {
  const shifted = new Date(d.getTime() + JAKARTA_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth(),
    date: shifted.getUTCDate(),
    day: shifted.getUTCDay(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
  };
};
const localDateKey = (d: Date): string => {
  const p = jakartaParts(d);
  return `${p.year}-${String(p.month + 1).padStart(2, '0')}-${String(p.date).padStart(2, '0')}`;
};
/** Instan UTC tengah malam Asia/Jakarta pada tanggal Jakarta dari `d`. */
const jakartaMidnightUtc = (d: Date): number => {
  const p = jakartaParts(d);
  return Date.UTC(p.year, p.month, p.date) - JAKARTA_OFFSET_MS;
};

function profitOn(txs: TxRow[], dateKey: string): number {
  return txs
    .filter((t) => isClosed(t.side) && localDateKey(new Date(t.created_at)) === dateKey)
    .reduce((sum, t) => sum + t.amount_idr, 0);
}

const DAY_LABELS = ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'];

/**
 * Deret profit terealisasi per jam untuk 24 jam terakhir (bergulir,
 * Asia/Jakarta): 24 bucket, bucket terakhir = jam berjalan saat ini
 * (parsial sampai sekarang), bucket pertama mulai 23 jam sebelumnya.
 * Hanya transaksi tertutup (SELL/STOP_LOSS); BUY bukan profit/rugi.
 * Label jam awal bucket format "HH.00" waktu Jakarta.
 */
export function performance24hSeries(
  txs: Pick<TxRow, 'side' | 'amount_idr' | 'created_at'>[],
  now: Date = new Date(),
): { label: string; valueIdr: number; startAt: string }[] {
  const HOUR_MS = 3_600_000;
  // Awal jam berjalan menurut Jakarta: geser +7 jam, floor ke jam,
  // lalu geser balik ke instan UTC.
  const currentHourStartMs =
    Math.floor((now.getTime() + JAKARTA_OFFSET_MS) / HOUR_MS) * HOUR_MS -
    JAKARTA_OFFSET_MS;
  const firstStartMs = currentHourStartMs - 23 * HOUR_MS;
  const series = Array.from({ length: 24 }, (_, i) => {
    const start = new Date(firstStartMs + i * HOUR_MS);
    return {
      label: `${String(jakartaParts(start).hour).padStart(2, '0')}.00`,
      valueIdr: 0,
      startAt: start.toISOString(),
    };
  });
  for (const t of txs) {
    if (!isClosed(t.side)) continue;
    const at = new Date(t.created_at).getTime();
    if (!Number.isFinite(at) || at < firstStartMs || at > now.getTime()) continue;
    const idx = Math.min(23, Math.floor((at - firstStartMs) / HOUR_MS));
    series[idx].valueIdr += t.amount_idr;
  }
  return series;
}
/**
 * Deret 24 jam per bot (satu garis per bot di beranda): nilai per jam
 * sejajar bucket `performance24hSeries`, dari transaksi tertutup bot
 * itu sendiri. Bot tanpa transaksi dalam jendela = garis nol.
 * Transaksi tertutup milik bot yang sudah dihapus (bot_id NULL / bot
 * tak ada lagi) dikumpulkan sebagai "Lainnya" hanya bila ada, supaya
 * jumlah semua garis tetap sama dengan total akun.
 */
export function performance24hByBot(
  txs: Pick<TxRow, 'side' | 'amount_idr' | 'created_at' | 'bot_id'>[],
  bots: { id: number; pair: string; strategy: string }[],
  now: Date = new Date(),
): {
  botId: number | null;
  pair: string;
  strategy: string | null;
  totalIdr: number;
  valuesIdr: number[];
}[] {
  const known = new Set(bots.map((b) => b.id));
  const entries = bots.map((b) => ({
    botId: b.id as number | null,
    pair: b.pair,
    strategy: b.strategy as string | null,
    txs: txs.filter((t) => t.bot_id === b.id),
  }));
  const orphanTxs = txs.filter((t) => t.bot_id === null || !known.has(t.bot_id));
  // "Lainnya" hanya tampil bila benar-benar ada profit/rugi terealisasi
  // dalam jendela 24 jam, bukan garis nol tambahan yang membingungkan.
  if (performance24hSeries(orphanTxs, now).some((pt) => pt.valueIdr !== 0)) {
    entries.push({ botId: null, pair: 'Lainnya', strategy: null, txs: orphanTxs });
  }
  return entries.map((e) => {
    const valuesIdr = performance24hSeries(e.txs, now).map((pt) => pt.valueIdr);
    return {
      botId: e.botId,
      pair: e.pair,
      strategy: e.strategy,
      totalIdr: valuesIdr.reduce((sum, v) => sum + v, 0),
      valuesIdr,
    };
  });
}
const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];

/** Deret profit per bucket mundur dari hari ini (bucket terakhir = hari ini). */
function profitSeries(
  txs: TxRow[],
  buckets: number,
  bucketDays: number,
  label: (bucketStart: Date, index: number) => string,
): { label: string; valueIdr: number }[] {
  const startTodayMs = jakartaMidnightUtc(new Date());
  const series: { label: string; valueIdr: number }[] = [];
  for (let i = buckets - 1; i >= 0; i--) {
    const start = new Date(startTodayMs - i * bucketDays * 86_400_000);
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
  let maxDdBasis = balanceIdr;
  for (const t of [...closed].reverse()) {
    cumulative += t.amount_idr;
    peak = Math.max(peak, cumulative);
    if (peak - cumulative > maxDd) {
      maxDd = peak - cumulative;
      // Basis persen = ekuitas pada puncak sebelum drawdown
      // (modal disetor + profit kumulatif puncak), bukan saldo kini.
      maxDdBasis = balanceIdr + peak;
    }
  }

  return {
    totalProfitIdr,
    totalProfitPct: balanceIdr > 0 ? round2((totalProfitIdr / balanceIdr) * 100) : 0,
    winRate: closed.length ? round1((wins.length / closed.length) * 100) : 0,
    totalTrades: closed.length,
    profitCount: wins.length,
    lossCount: losses.length,
    maxDrawdownPct: maxDdBasis > 0 ? round2((maxDd / maxDdBasis) * 100) : 0,
    // Tanpa loss, profit factor tak terdefinisi (bukan angka karangan).
    profitFactor: grossLoss > 0 ? round2(grossProfit / grossLoss) : null,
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
function validTpSlPct(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0.01 || value > 100) {
    throw bad(`${field} harus angka 0,01–100 (%)`);
  }
  return Number(value.toFixed(4));
}
function validTpSlPair(takeProfitPct: number, stopLossPct: number): void {
  if (!(takeProfitPct > stopLossPct)) {
    throw bad('Take Profit (TP) harus lebih besar dari Stop Loss (SL).');
  }
}
/** Volatilitas terukur bot dari riwayat engine (untuk auto-isi TP/SL saat risiko diganti). */
function botVolatilityPct(botId: number): number | null {
  try {
    const row = db.prepare('SELECT history_json FROM engine_state WHERE bot_id = ?').get(botId) as { history_json: string } | undefined;
    const history = row ? JSON.parse(row.history_json) as unknown : null;
    if (!Array.isArray(history)) return null;
    return computeIndicators(history.filter((v): v is number => typeof v === 'number' && v > 0))?.volatilityPct ?? null;
  } catch { return null; }
}

// --------------------------------------------------------------------- market
// Harga publik Binance testnet via src/shared/binance.ts. Tanpa
// fallback mock: gagal ambil = source "unavailable", price null.

async function getMarketPrice(rawSymbol: string) {
  const symbol = rawSymbol.trim().toUpperCase().replace(/[-_/]/g, '');
  if (!/^[A-Z0-9]{2,20}$/.test(symbol)) throw bad('symbol tidak valid, contoh "BTCUSDT"');
  return getPrice(symbol);
}

const ACTIVITY_LABELS: Record<string, string> = {
  hold: 'Tahan/Analisa', buy: 'Beli', sell: 'Jual',
  price_unavailable: 'Harga tidak tersedia', risk_rejected: 'Ditolak risk manager',
  'engine.tick': 'Tick engine', kill_switch: 'Stop darurat global',
  'bot.create': 'Bot dibuat', 'bot.update': 'Pengaturan bot diubah',
  'bot.delete': 'Bot dihapus', 'bot.toggle': 'Status bot diubah',
  'bot.pause': 'Bot dijeda (Pause)', 'bot.resume': 'Bot dilanjutkan',
  'bot.emergency_stop': 'Stop darurat bot', 'bot.emergency_stop_target': 'Stop darurat: tutup saat target', 'bot.reactivate': 'Bot diaktifkan lagi',
  'bot.action_rejected_locked': 'Aksi ditolak (bot terkunci)',
  testnet_order_failed: 'Order testnet gagal', engine_error: 'Error engine',
};
interface AuditRow { id: number; action: string; detail: string; created_at: string }
function parseAuditEvent(row: AuditRow, botById: Map<number, Bot>) {
  let parsed: Record<string, unknown> | null = null;
  try {
    const value = JSON.parse(row.detail) as unknown;
    if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value as Record<string, unknown>;
  } catch { parsed = null; }
  const action = row.action === 'bot.decision' && typeof parsed?.action === 'string' ? parsed.action : row.action;
  const botId = typeof parsed?.botId === 'number' ? parsed.botId : typeof parsed?.id === 'number' ? parsed.id : null;
  const pair = typeof parsed?.pair === 'string' ? parsed.pair : botId !== null ? (botById.get(botId)?.pair ?? null) : null;
  let detail = row.detail;
  if (parsed) {
    if (typeof parsed.reason === 'string') detail = parsed.reason;
    else if (row.action === 'engine.tick') detail = `Bot dicek ${Number(parsed.botsChecked ?? 0)}, order ${Number(parsed.orders ?? 0)}, tahan ${Number(parsed.holds ?? 0)}, ditolak ${Number(parsed.rejected ?? 0)}`;
    else if (typeof parsed.status === 'string') detail = `Status: ${parsed.status}`;
    else if (pair) detail = pair;
  }
  const directionLabel =
    parsed?.direction === 'short' && parsed?.intent === 'open' ? 'Sell · Short paper'
    : parsed?.direction === 'short' && parsed?.intent === 'close' ? 'Buy · Tutup Short'
    : parsed?.direction === 'long' && parsed?.intent === 'open' ? 'Buy · Long'
    : parsed?.direction === 'long' && parsed?.intent === 'close' ? 'Sell · Tutup Long'
    : null;
  return {
    id: row.id, botId, pair, action,
    label: directionLabel ?? ACTIVITY_LABELS[action] ?? action,
    detail,
    price: typeof parsed?.price === 'number' ? parsed.price : null,
    createdAt: row.created_at,
  };
}
const ACTIVITY_ACTIONS = `'bot.decision', 'buy', 'sell', 'price_unavailable',
  'risk_rejected', 'testnet_order_failed', 'engine_error',
  'engine.tick', 'kill_switch', 'bot.create', 'bot.update',
  'bot.delete', 'bot.toggle', 'bot.pause', 'bot.resume',
  'bot.emergency_stop', 'bot.emergency_stop_target', 'bot.reactivate', 'bot.action_rejected_locked'`;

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
  const botMatch = path.match(/^\/api\/bots\/(\d+)(\/(toggle|pause|resume|emergency-stop|reactivate))?$/);
  const marketMatch = path.match(/^\/api\/market\/([^/]+)$/);

  // ------------------------------------------------------------- auth
  const cookieHeader = req.headers.cookie;
  const session = sessionAccount(db, cookieHeader);
  const sessionHash = session?.tokenHash ?? null;
  const required = authRequired(db);
  // Mode lokal tanpa kata sandi awal & belum ada akun terdaftar:
  // auto-login akun demo legacy (nobi). Selain itu wajib sesi akun.
  const account: Account | null = session?.account ?? (required ? null : legacyAccount(db));
  const authenticated = account !== null;

  // GET /api/health — publik; mode/killSwitch milik akun yang login
  // (atau demo lokal), tanpa sesi tidak membocorkan keadaan akun mana pun.
  if (method === 'GET' && path === '/api/health') {
    return sendJson(res, 200, {
      ok: true,
      app: 'Tuyul Trader',
      mode: account ? mode(account) : 'paper',
      killSwitch: account ? killSwitchOn(account.id) : false,
    });
  }

  // GET /api/auth/me — publik, untuk frontend memutuskan layar login.
  if (method === 'GET' && path === '/api/auth/me') {
    return sendJson(res, 200, {
      authenticated,
      authRequired: required,
      username: account?.username ?? null,
    });
  }

  // POST /api/auth/register {username, password, confirmPassword}
  // Daftar terbuka: akun baru saldo paper bersih, langsung login.
  if (method === 'POST' && path === '/api/auth/register') {
    const body = await readJsonBody(req);
    const ipHash = clientIpHash(req.headers);
    const locked = registerLockSeconds(db, ipHash);
    if (locked > 0) {
      return sendJson(
        res,
        429,
        { error: `Terlalu banyak percobaan daftar. Coba lagi dalam ${locked} detik.` },
        { 'Retry-After': String(locked) },
      );
    }
    recordRegisterAttempt(db, ipHash);
    const result = registerAccount(db, body.username, body.password, body.confirmPassword);
    if (!result.ok) throw new HttpError(result.status, result.error);
    seedSettingsForUser(result.account.id);
    const token = createSession(db, result.account.id);
    audit('auth.register', { username: result.account.username }, result.account.id);
    return sendJson(
      res,
      201,
      {
        ok: true,
        authenticated: true,
        authRequired: true,
        username: result.account.username,
      },
      { 'Set-Cookie': sessionCookie(token) },
    );
  }

  // POST /api/auth/login {username, password}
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
    if (!required) {
      return sendJson(res, 200, {
        ok: true,
        authenticated: true,
        authRequired: false,
        username: account?.username ?? null,
      });
    }
    const loggedIn = verifyLogin(db, body.username, body.password);
    if (!loggedIn) {
      recordFailedLogin(db, ipHash);
      audit('auth.login_failed', {});
      throw new HttpError(401, 'Username atau kata sandi salah.');
    }
    clearFailedLogins(db, ipHash);
    const token = createSession(db, loggedIn.id);
    audit('auth.login', { username: loggedIn.username }, loggedIn.id);
    return sendJson(
      res,
      200,
      { ok: true, authenticated: true, authRequired: true, username: loggedIn.username },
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
    const summary = await runEngineTick(db, { bucketMs: 2_000 });
    audit('engine.tick', { source: 'cron', ...summary });
    return sendJson(res, 200, summary);
  }

  // Semua endpoint di bawah ini wajib sesi akun (bila auth aktif);
  // mode lokal tanpa auth memakai akun demo legacy sebagai `account`.
  if (!account) {
    throw new HttpError(401, 'Silakan login dulu.');
  }

  // POST /api/auth/change-password {currentPassword, newPassword}
  if (method === 'POST' && path === '/api/auth/change-password') {
    const body = await readJsonBody(req);
    const result = changePassword(
      db,
      account.id,
      body.currentPassword,
      body.newPassword,
      sessionHash,
    );
    if (!result.ok) throw new HttpError(result.status, result.error);
    audit('auth.change_password', {}, account.id);
    return sendJson(res, 200, { ok: true });
  }

  // POST /api/engine/tick — pemicu tick saat dashboard dibuka,
  // di-throttle server agar tidak spam (default min 2 detik).
  if (method === 'POST' && path === '/api/engine/tick') {
    await readJsonBody(req);
    const minIntervalMs = Math.max(
      1_000,
      Number(process.env.TUYUL_TICK_MIN_INTERVAL_MS) || 2_000,
    );
    const last = Number(getSetting(account.id, 'lastEngineTickAt')) || 0;
    const now = Date.now();
    if (now - last < minIntervalMs) {
      return sendJson(res, 200, {
        ok: true,
        skipped: true,
        reason: 'throttle',
        nextInMs: minIntervalMs - (now - last),
      });
    }
    setSetting(account.id, 'lastEngineTickAt', String(now));
    const summary = await runEngineTick(db, { bucketMs: minIntervalMs, userId: account.id });
    audit('engine.tick', { source: 'dashboard', ...summary }, account.id);
    return sendJson(res, 200, { ...summary, skipped: false });
  }

  // GET /api/dashboard
  if (method === 'GET' && path === '/api/dashboard') {
    const user = getUser(account.id);
    const txs = allTransactions(account.id);
    const s = stats(txs, user.balance_idr);
    const profitTodayIdr = profitOn(txs, localDateKey(new Date()));
    const bots = await realtimeBots(account.id);
    const equity = await paperEquity(account.id, bots);
    const botStrategy = new Map(
      (
        db
          .prepare('SELECT id, strategy FROM bots WHERE user_id = ?')
          .all(account.id) as { id: number; strategy: string }[]
      ).map(
        (b) => [b.id, b.strategy],
      ),
    );
    const activity = txs.slice(0, 8).map((t) => ({
      id: t.id,
      text:
        t.side === 'BUY'
          ? `Beli (Long) ${t.pair}`
          : t.side === 'SHORT'
            ? `Sell (Short paper) ${t.pair}`
            : t.side === 'COVER'
              ? `Tutup Short ${t.pair}`
              : t.side === 'SELL'
                ? `Jual (Tutup Long) ${t.pair}`
                : `Stop loss ${t.pair}`,
      detail:
        t.bot_id && botStrategy.has(t.bot_id)
          ? `Bot ${t.pair} • ${botStrategy.get(t.bot_id)}`
          : mode(account) === 'testnet'
            ? 'Binance testnet'
            : 'Paper trading',
      amountIdr: t.amount_idr,
      createdAt: t.created_at,
    }));
    return sendJson(res, 200, {
      user: { name: user.name, username: user.username ?? account.username, balanceIdr: equity.balanceIdr },
      contributedIdr: equity.contributedIdr,
      unrealizedIdr: equity.unrealizedIdr,
      pnlRealtime: equity.pnlRealtime,
      balanceTs: equity.ts,
      profitTodayIdr,
      // Basis persen = modal disetor (awal + top up), bukan ekuitas kini.
      profitTodayPct: equity.contributedIdr > 0 ? round2((profitTodayIdr / equity.contributedIdr) * 100) : 0,
      // Total profit = ekuitas kini - modal disetor (terealisasi +
      // belum terealisasi posisi terbuka pada harga testnet kini).
      totalProfitIdr: equity.balanceIdr - equity.contributedIdr,
      totalProfitPct: equity.contributedIdr > 0 ? round2(((equity.balanceIdr - equity.contributedIdr) / equity.contributedIdr) * 100) : 0,
      winRate: s.winRate,
      totalTrades: s.totalTrades,
      activeBots: bots.filter((b) => b.status === 'aktif' && !b.emergencyStopped && !b.closeOnTarget).length,
      // Beranda: performa 1 hari = profit terealisasi per jam,
      // 24 jam terakhir bergulir (Asia/Jakarta) + ringkasannya.
      ...(() => {
        const perfNow = new Date();
        const performance = performance24hSeries(txs, perfNow);
        const totalIdr = performance.reduce((sum, pt) => sum + pt.valueIdr, 0);
        const best = performance.reduce((a, b) => (b.valueIdr > a.valueIdr ? b : a));
        const worst = performance.reduce((a, b) => (b.valueIdr < a.valueIdr ? b : a));
        return {
          performance,
          performance24h: {
            totalIdr,
            // Basis persen sama dengan profit hari ini: modal disetor.
            totalPct:
              equity.contributedIdr > 0
                ? round2((totalIdr / equity.contributedIdr) * 100)
                : 0,
            best: { label: best.label, valueIdr: best.valueIdr },
            worst: { label: worst.label, valueIdr: worst.valueIdr },
            currentHourLabel: performance[performance.length - 1].label,
            bots: performance24hByBot(txs, bots, perfNow),
          },
        };
      })(),
      bots,
      activity,
    });
  }

  // GET /api/transactions?filter=all|buy|sell|stop_loss|profit|loss&asset=BTC/USDT
  if (method === 'GET' && path === '/api/transactions') {
    const filter = url.searchParams.get('filter') ?? 'all';
    if (!['all', 'buy', 'sell', 'stop_loss', 'profit', 'loss'].includes(filter)) {
      throw bad('filter harus salah satu dari: all, buy, sell, stop_loss, profit, loss');
    }
    const user = getUser(account.id);
    const txs = allTransactions(account.id);
    const s = stats(txs, user.balance_idr);
    const asset = (url.searchParams.get('asset') ?? '').trim().toUpperCase();
    const assets = [...new Set(txs.map((t) => t.pair))].sort((a, b) => a.localeCompare(b));
    const items = txs.filter((t) => !asset || asset === 'ALL' || t.pair.toUpperCase() === asset).filter((t) => {
      switch (filter) {
        case 'buy': return t.side === 'BUY' || t.side === 'COVER' || t.side === 'COVER_STOP_LOSS';
        case 'sell': return t.side === 'SELL' || t.side === 'SHORT';
        case 'stop_loss': return t.side === 'STOP_LOSS' || t.side === 'COVER_STOP_LOSS';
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
        buyCount: txs.filter((t) => t.side === 'BUY' || t.side === 'COVER' || t.side === 'COVER_STOP_LOSS').length,
        sellCount: txs.filter((t) => t.side === 'SELL' || t.side === 'SHORT').length,
        stopLossCount: txs.filter((t) => t.side === 'STOP_LOSS' || t.side === 'COVER_STOP_LOSS').length,
        openCount: (db.prepare(
          `SELECT COUNT(*) AS c FROM positions p JOIN bots b ON b.id = p.bot_id
           WHERE b.user_id = ? AND p.status = 'open' AND p.quantity > 0`,
        ).get(account.id) as { c: number }).c,
      },
      assets,
      items: items.map(toTx),
    });
  }

  // GET /api/bots
  if (method === 'GET' && path === '/api/bots') {
    const bots = await realtimeBots(account.id);
    return sendJson(res, 200, {
      bots,
      summary: {
        total: bots.length,
        active: bots.filter((b) => b.status === 'aktif' && !b.emergencyStopped && !b.closeOnTarget).length,
        totalPnlIdr: bots.reduce((sum, b) => sum + b.pnlIdr, 0),
      },
    });
  }

  // GET /api/strategy-recommendation?pair=BTC/USDT — rekomendasi
  // cerdas berbasis indikator (aturan dari tren/volatilitas/RSI/
  // momentum candle 1m 60 terakhir Binance Testnet), bukan model AI
  // eksternal dan bukan janji profit.
  if (method === 'GET' && path === '/api/strategy-recommendation') {
    const pair = validPair(url.searchParams.get('pair'));
    const [current, klines] = await Promise.all([
      getPrice(pair),
      getKlines(pair, '1m', 60),
    ]);
    const closes = (klines?.candles ?? []).map((c) => c.close);
    const series = current.price !== null ? [...closes, current.price] : closes;
    const indicators = computeIndicators(series);
    if (!indicators) {
      return sendJson(res, 200, {
        available: false,
        pair,
        message: 'Data pasar testnet belum cukup untuk rekomendasi.',
        ts: nowIso(),
      });
    }
    const user = getUser(account.id);
    const firstClose = closes[0] ?? null;
    const lastPrice = current.price ?? closes[closes.length - 1] ?? null;
    const changePct = firstClose !== null && lastPrice !== null && firstClose > 0
      ? ((lastPrice - firstClose) / firstClose) * 100
      : null;
    return sendJson(res, 200, {
      available: true,
      pair,
      price: current.price,
      priceSource: current.source,
      changePct,
      candleCount: closes.length,
      indicators,
      recommendation: recommendStrategy(indicators, user.balance_idr, {
        pair,
        price: current.price,
        changePct,
        candleCount: closes.length,
      }),
      ts: nowIso(),
    });
  }

  // POST /api/bots
  if (method === 'POST' && path === '/api/bots') {
    const body = await readJsonBody(req);
    const pair = validPair(body.pair);
    const strategy = validEnum(body.strategy, STRATEGIES, 'strategy');
    const capitalIdr = validAmountIdr(body.capitalIdr, 'capitalIdr');
    const risk = validEnum(body.risk, RISKS, 'risk');
    const defaults = strategyExitLevels(strategy, risk);
    const takeProfitPct = 'takeProfitPct' in body ? validTpSlPct(body.takeProfitPct, 'takeProfitPct') : defaults.takeProfitPct;
    const stopLossPct = 'stopLossPct' in body ? validTpSlPct(body.stopLossPct, 'stopLossPct') : defaults.stopLossPct;
    validTpSlPair(takeProfitPct, stopLossPct);
    const user = getUser(account.id);
    const inserted = db
      .prepare(
        `INSERT INTO bots (user_id, pair, strategy, capital_idr, risk, status, take_profit_pct, stop_loss_pct, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'aktif', ?, ?, ?, ?)`,
      )
      .run(user.id, pair, strategy, capitalIdr, risk, takeProfitPct, stopLossPct, nowIso(), nowIso());
    const bot = await realtimeBot(account.id, Number(inserted.lastInsertRowid));
    audit('bot.create', bot, account.id);
    return sendJson(res, 201, { bot });
  }

  // PATCH /api/bots/:id · POST /api/bots/:id/{toggle,pause,resume,
  // emergency-stop,reactivate} · DELETE /api/bots/:id
  // Stop darurat per bot menutup posisi terbuka pada harga realtime
  // (frontend wajib menampilkan modal peringatan status terakhir +
  // pilihan lanjut/batal dulu), lalu mengunci bot: toggle/pause/
  // resume ditolak 409, hanya reactivate yang membuka kunci. Tanpa
  // posisi bot tetap stop+terkunci. Pause tidak menutup posisi.
  // Kill switch global akun di Pengaturan tidak berubah.
  if (botMatch) {
    const id = Number(botMatch[1]);
    const action = botMatch[3] ?? null;
    const isToggle = action !== null;

    if (method === 'POST' && action) {
      const actionBody = await readJsonBody(req); // body opsional, tetap divalidasi bila ada
      const row = getBotRow(id, account.id); // bot akun lain = 404
      const stopped = Boolean(row.emergency_stopped);
      const lockedError = () =>
        new HttpError(
          409,
          `Bot ${row.pair} dalam stop darurat dan terkunci. Tekan "Aktifkan lagi" di kartu bot untuk membukanya.`,
        );
      let emergencyClose: unknown = undefined;
      let closeOnTarget: unknown = undefined;
      if (action === 'emergency-stop') {
        const mode = actionBody.mode === undefined ? 'now' : actionBody.mode;
        if (mode !== 'now' && mode !== 'target') throw bad('mode stop darurat harus "now" atau "target"');
        try {
          const result = await emergencyStopBot(db, id, account.id, mode);
          emergencyClose = result.closedPosition;
          closeOnTarget = result.closeOnTarget;
        } catch (err) {
          if (err instanceof EmergencyStopError) throw new HttpError(err.status, err.message);
          throw err;
        }
      } else if (action === 'reactivate') {
        db.prepare(
          'UPDATE bots SET emergency_stopped = 0, close_on_target = 0, status = ?, updated_at = ? WHERE id = ? AND user_id = ?',
        ).run('aktif', nowIso(), id, account.id);
        audit('bot.reactivate', { id, pair: row.pair }, account.id);
      } else if (action === 'pause' || action === 'resume' || action === 'toggle') {
        if (stopped || row.close_on_target) {
          audit('bot.action_rejected_locked', { id, pair: row.pair, action }, account.id);
          throw lockedError();
        }
        const status =
          action === 'pause' ? 'jeda' : action === 'resume' ? 'aktif' : row.status === 'aktif' ? 'jeda' : 'aktif';
        db.prepare('UPDATE bots SET status = ?, updated_at = ? WHERE id = ? AND user_id = ?').run(status, nowIso(), id, account.id);
        audit(action === 'toggle' ? 'bot.toggle' : `bot.${action}`, { id, pair: row.pair, status }, account.id);
      }
      const bot = await realtimeBot(account.id, id);
      return sendJson(res, 200, emergencyClose === undefined ? { bot } : { bot, emergencyClose, closeOnTarget });
    }

    if (method === 'PATCH' && !isToggle) {
      const body = await readJsonBody(req);
      const existing = getBotRow(id, account.id); // 404 bila tidak ada
      const updates: string[] = [];
      const values: (string | number)[] = [];
      // Validasi semua field dulu sebelum menulis apa pun.
      const nextCapital = 'capitalIdr' in body ? validAmountIdr(body.capitalIdr, 'capitalIdr') : undefined;
      const nextRisk = 'risk' in body ? validEnum(body.risk, RISKS, 'risk') : undefined;
      const nextStrategy = 'strategy' in body ? validEnum(body.strategy, STRATEGIES, 'strategy') : undefined;
      const existingBot = toBot(existing);
      let nextTakeProfit = 'takeProfitPct' in body ? validTpSlPct(body.takeProfitPct, 'takeProfitPct') : undefined;
      let nextStopLoss = 'stopLossPct' in body ? validTpSlPct(body.stopLossPct, 'stopLossPct') : undefined;
      // Risiko diganti tanpa TP/SL eksplisit: auto-isi TP/SL dari
      // strategi (baru bila ikut diganti) + risiko baru + volatilitas
      // bot ini. Edit manual TP/SL yang dikirim bersamaan menang dan
      // tidak ditimpa sampai risiko diganti lagi tanpa TP/SL manual.
      if (nextRisk !== undefined && nextTakeProfit === undefined && nextStopLoss === undefined) {
        const auto = strategyExitLevels(
          (nextStrategy ?? existingBot.strategy) as StrategyKind,
          nextRisk,
          botVolatilityPct(id),
        );
        nextTakeProfit = auto.takeProfitPct;
        nextStopLoss = auto.stopLossPct;
      }
      if (nextTakeProfit !== undefined || nextStopLoss !== undefined) {
        validTpSlPair(nextTakeProfit ?? existingBot.takeProfitPct, nextStopLoss ?? existingBot.stopLossPct);
      }
      if (nextCapital !== undefined) { updates.push('capital_idr = ?'); values.push(nextCapital); }
      if (nextRisk !== undefined) { updates.push('risk = ?'); values.push(nextRisk); }
      if (nextStrategy !== undefined) { updates.push('strategy = ?'); values.push(nextStrategy); }
      if (nextTakeProfit !== undefined) { updates.push('take_profit_pct = ?'); values.push(nextTakeProfit); }
      if (nextStopLoss !== undefined) { updates.push('stop_loss_pct = ?'); values.push(nextStopLoss); }
      if (updates.length === 0) {
        throw bad('Tidak ada field valid untuk diubah (capitalIdr, risk, strategy, takeProfitPct, stopLossPct)');
      }
      updates.push('updated_at = ?');
      values.push(nowIso(), id, account.id);
      db.prepare(`UPDATE bots SET ${updates.join(', ')} WHERE id = ? AND user_id = ?`).run(...values);
      const bot = await realtimeBot(account.id, id);
      audit('bot.update', bot, account.id);
      return sendJson(res, 200, { bot });
    }

    if (method === 'DELETE' && !isToggle) {
      const row = getBotRow(id, account.id); // 404 bila tidak ada
      const open = db
        .prepare("SELECT COUNT(*) AS c FROM positions WHERE bot_id = ? AND status = 'open' AND quantity > 0")
        .get(id) as { c: number };
      if (open.c > 0) {
        throw new HttpError(
          409,
          `Bot ${row.pair} masih punya posisi terbuka. Jeda/stop bot dan tunggu posisi tertutup sebelum menghapus, supaya posisi tidak hilang diam-diam.`,
        );
      }
      db.prepare('DELETE FROM bots WHERE id = ? AND user_id = ?').run(id, account.id);
      audit('bot.delete', { id, pair: row.pair }, account.id);
      return sendJson(res, 200, { ok: true });
    }
  }

  // GET /api/bot-activity — pantau aksi bot realtime akun yang login:
  // status + harga pasar realtime tiap bot dan umpan keputusan/aksi
  // engine terakhir dari audit/decision log nyata (tanpa data karangan).
  if (method === 'GET' && path === '/api/bot-activity') {
    const bots = listBots(account.id);
    const pairs = [...new Set(bots.map((b) => b.pair))];
    const prices = new Map(
      await Promise.all(
        pairs.map(async (pair) => [pair, await getPrice(pair)] as const),
      ),
    );
    const rows = db
      .prepare(
        `SELECT id, action, detail, created_at FROM audit_log
         WHERE user_id = ? AND action IN (${ACTIVITY_ACTIONS})
         ORDER BY created_at DESC, id DESC LIMIT 50`,
      )
      .all(account.id) as unknown as {
      id: number;
      action: string;
      detail: string;
      created_at: string;
    }[];
    const botById = new Map(bots.map((b) => [Number(b.id), b]));
    const events = rows.map((row) => parseAuditEvent(row, botById));
    return sendJson(res, 200, {
      ts: nowIso(),
      bots: bots.map((bot) => {
        const price = prices.get(bot.pair);
        const last = events.find((e) => e.botId === Number(bot.id));
        return {
          id: bot.id,
          pair: bot.pair,
          strategy: bot.strategy,
          status: bot.status,
          emergencyStopped: bot.emergencyStopped,
          price: price?.price ?? null,
          priceSource: price?.source ?? 'unavailable',
          lastAction: last?.label ?? null,
          lastActionAt: last?.createdAt ?? null,
        };
      }),
      events,
    });
  }

  // GET /api/bots/:id/activity-chart — grafik pergerakan bot ini saja:
  // riwayat klines 1m Binance Testnet (60 candle) + harga kini yang
  // dipolling frontend tiap 4 detik (?live=1 ringan), penanda
  // beli/jual/tahan/pause/stop darurat dari audit bot itu, dan aksi
  // terakhir bot itu. Bot akun lain = 404.
  const chartMatch = path.match(/^\/api\/bots\/(\d+)\/activity-chart$/);
  if (method === 'GET' && chartMatch) {
    const botId = Number(chartMatch[1]);
    const bot = await realtimeBot(account.id, botId); // 404 isolasi akun
    // Saring per bot di SQL (botId di detail keputusan / id di detail
    // aksi bot): bot lain yang ramai tidak boleh menggeser riwayat
    // bot ini keluar jendela. Baris detail non-JSON tidak cocok.
    const rows = db.prepare(
      `SELECT id, action, detail, created_at FROM audit_log
       WHERE user_id = ? AND action IN (${ACTIVITY_ACTIONS})
         AND json_valid(detail)
         AND (json_extract(detail, '$.botId') = ?
              OR json_extract(detail, '$.id') = ?)
       ORDER BY created_at DESC, id DESC LIMIT 500`,
    ).all(account.id, botId, botId) as unknown as AuditRow[];
    const botById = new Map([[bot.id, bot as Bot]]);
    const events = rows.map((row) => parseAuditEvent(row, botById))
      .filter((e) => e.botId === botId);
    const points = events
      .filter((e) => e.price !== null)
      .slice(0, 100)
      .reverse()
      .map((e) => ({ ts: e.createdAt, price: e.price as number, action: e.action, label: e.label }));
    // ?live=1 = polling ringan tiap beberapa detik: harga kini +
    // aksi terakhir saja, tanpa memuat ulang klines.
    const liveOnly = url.searchParams.get('live') === '1';
    const actionsPerPage = [5, 10, 20].includes(Number(url.searchParams.get('actionsPerPage')))
      ? Number(url.searchParams.get('actionsPerPage')) : 5;
    const actionsTotal = events.length;
    const actionsTotalPages = Math.max(1, Math.ceil(actionsTotal / actionsPerPage));
    const actionsPage = Math.min(actionsTotalPages, Math.max(1, Number(url.searchParams.get('actionsPage')) || 1));
    const actions = events.slice((actionsPage - 1) * actionsPerPage, actionsPage * actionsPerPage);
    const [current, klines] = await Promise.all([
      getPrice(bot.pair),
      liveOnly ? Promise.resolve(null) : getKlines(bot.pair, '1m', 60),
    ]);
    const candles = klines?.candles ?? [];
    const firstClose = candles[0]?.close ?? null;
    const lastPrice = current.price ?? candles[candles.length - 1]?.close ?? null;
    const changePct =
      firstClose !== null && lastPrice !== null && firstClose > 0
        ? ((lastPrice - firstClose) / firstClose) * 100
        : null;
    return sendJson(res, 200, {
      ts: nowIso(),
      bot,
      currentPrice: current.price,
      priceSource: current.source,
      candles,
      candlesSource: klines?.source ?? null,
      interval: '1m',
      windowMinutes: 60,
      changePct,
      points,
      events: events.slice(0, 20),
      actions,
      actionsTotal,
      actionsPage,
      actionsPerPage,
      actionsTotalPages,
    });
  }

  // GET /api/analytics?period=7d|1m|3m
  if (method === 'GET' && path === '/api/analytics') {
    const period = url.searchParams.get('period') ?? '7d';
    if (!['7d', '1m', '3m'].includes(period)) {
      throw bad('period harus salah satu dari: 7d, 1m, 3m');
    }
    const user = getUser(account.id);
    const days = period === '7d' ? 7 : period === '1m' ? 30 : 90;
    const since = Date.now() - days * 86_400_000;
    const txs = allTransactions(account.id).filter((t) => new Date(t.created_at).getTime() >= since);
    const s = stats(txs, user.balance_idr);

    const series =
      period === '7d'
        ? profitSeries(txs, 7, 1, (start) => DAY_LABELS[jakartaParts(start).day])
        : period === '1m'
          ? profitSeries(txs, 5, 7, (start) => `${jakartaParts(start).date} ${MONTH_LABELS[jakartaParts(start).month]}`)
          : profitSeries(txs, 13, 7, (start) => `${jakartaParts(start).date} ${MONTH_LABELS[jakartaParts(start).month]}`);

    const byPair = new Map<string, number>();
    for (const t of txs) {
      if (isClosed(t.side)) byPair.set(t.pair, (byPair.get(t.pair) ?? 0) + t.amount_idr);
    }
    const profitByPair = [...byPair.entries()]
      .map(([pair, profitIdr]) => ({ pair, profitIdr }))
      .sort((a, b) => b.profitIdr - a.profitIdr);

    const bots = listBots(account.id);
    const totalCapital = bots.reduce((sum, b) => sum + b.capitalIdr, 0);
    const capitalByPair = new Map<string, number>();
    for (const b of bots) capitalByPair.set(b.pair, (capitalByPair.get(b.pair) ?? 0) + b.capitalIdr);
    // Persen alokasi 1 desimal dengan sisa terbesar: total tepat 100,0.
    const allocation = (() => {
      if (totalCapital <= 0) return [];
      const raw = [...capitalByPair.entries()].map(([pair, capital]) => ({
        pair, exact: (capital / totalCapital) * 1000, // per-mille
      }));
      const floored = raw.map((r) => ({ pair: r.pair, tenths: Math.floor(r.exact), rem: r.exact - Math.floor(r.exact) }));
      let left = 1000 - floored.reduce((sum, r) => sum + r.tenths, 0);
      for (const r of [...floored].sort((a, b) => b.rem - a.rem)) {
        if (left <= 0) break;
        r.tenths += 1; left -= 1;
      }
      return floored.map((r) => ({ pair: r.pair, pct: r.tenths / 10 })).sort((a, b) => b.pct - a.pct);
    })();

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
    const user = getUser(account.id);
    const equity = await paperEquity(account.id);
    const credentials = testnetCredentialStatus(db, account.id, allowEnvCredentials(account));
    return sendJson(res, 200, {
      name: user.name,
      username: user.username ?? account.username,
      tier: user.tier,
      balanceIdr: equity.balanceIdr,
      contributedIdr: equity.contributedIdr,
      balanceTs: equity.ts,
      exchangeConnected: credentials.configured,
      exchangeCredentials: credentials,
      mode: mode(account),
      settings: readSettings(account.id),
    });
  }

  // GET /api/exchange-credentials — status saja (boolean + mask 4 char
  // terakhir API key); secret/key penuh TIDAK PERNAH dikembalikan.
  if (method === 'GET' && path === '/api/exchange-credentials') {
    return sendJson(res, 200, {
      ...testnetCredentialStatus(db, account.id, allowEnvCredentials(account)),
      mode: mode(account),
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
    saveTestnetCredentials(db, account.id, { apiKey, apiSecret });
    audit('exchange_credentials.save', { environment: 'testnet' }, account.id);
    return sendJson(res, 200, {
      ...testnetCredentialStatus(db, account.id, allowEnvCredentials(account)),
      mode: mode(account),
    });
  }

  // DELETE /api/exchange-credentials — hapus key dari Pengaturan
  // (key dari env server, bila ada, tetap berlaku sebagai fallback).
  if (method === 'DELETE' && path === '/api/exchange-credentials') {
    const deleted = deleteTestnetCredentials(db, account.id);
    audit('exchange_credentials.delete', { environment: 'testnet', deleted }, account.id);
    return sendJson(res, 200, {
      ok: true,
      deleted,
      ...testnetCredentialStatus(db, account.id, allowEnvCredentials(account)),
      mode: mode(account),
    });
  }

  // POST /api/exchange-credentials/test — tes koneksi signed GET account
  // testnet, TANPA order. Kegagalan (geo-block/key salah) dilaporkan
  // jujur sebagai ok:false, bukan error HTTP.
  if (method === 'POST' && path === '/api/exchange-credentials/test') {
    await readJsonBody(req); // body opsional, tetap divalidasi bila ada
    let resolved: ReturnType<typeof resolveTestnetCredentials>;
    try {
      resolved = resolveTestnetCredentials(db, account.id, allowEnvCredentials(account));
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Kredensial tersimpan tidak bisa dibaca.';
      audit('exchange_credentials.test', { environment: 'testnet', ok: false }, account.id);
      return sendJson(res, 200, { ok: false, message, environment: 'testnet', source: null });
    }
    if (!resolved) {
      throw bad('Key testnet belum terisi. Simpan dulu API Key + Secret Key testnet di Pengaturan.');
    }
    const result = await testTestnetConnection(resolved.credentials);
    audit(
      'exchange_credentials.test',
      { environment: 'testnet', source: resolved.source, ok: result.ok },
      account.id,
    );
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
    // Validasi SEMUA field sebelum menulis apa pun: request 400 tidak
    // boleh meninggalkan perubahan parsial yang ikut tersimpan snapshot.
    const updates: [string, string][] = [];
    for (const key of Object.keys(body)) {
      if (key !== 'notifications') throw bad(`Field settings tidak dikenal: ${key}`);
    }
    if ('notifications' in body) {
      if (typeof body.notifications !== 'boolean') throw bad('notifications harus boolean');
      updates.push(['notifications', String(body.notifications)]);
    }
    if (updates.length === 0) throw bad('Tidak ada field valid untuk diubah (notifications)');
    for (const [key, value] of updates) setSetting(account.id, key, value);
    const settings = readSettings(account.id);
    audit('settings.update', settings, account.id);
    return sendJson(res, 200, { settings });
  }

  // POST /api/topup
  if (method === 'POST' && path === '/api/topup') {
    const body = await readJsonBody(req);
    const amountIdr = validAmountIdr(body.amountIdr, 'amountIdr');
    const user = getUser(account.id);
    db.prepare('UPDATE users SET balance_idr = balance_idr + ? WHERE id = ?').run(amountIdr, user.id);
    const equity = await paperEquity(account.id);
    audit('topup', { amountIdr, balanceIdr: equity.balanceIdr }, account.id);
    return sendJson(res, 200, {
      balanceIdr: equity.balanceIdr,
      contributedIdr: equity.contributedIdr,
    });
  }

  // POST /api/kill-switch
  if (method === 'POST' && path === '/api/kill-switch') {
    const body = await readJsonBody(req);
    if (typeof body.enabled !== 'boolean') throw bad('enabled harus boolean');
    setSetting(account.id, 'killSwitch', String(body.enabled));
    audit('kill_switch', { enabled: body.enabled }, account.id);
    return sendJson(res, 200, { killSwitch: body.enabled });
  }

  // GET /api/testnet-balance — saldo akun Binance Testnet ASLI (signed
  // GET account), terpisah dari saldo paper. Gagal = ok:false +
  // balances kosong, tidak ada angka palsu.
  if (method === 'GET' && path === '/api/testnet-balance') {
    let resolved: ReturnType<typeof resolveTestnetCredentials> = null;
    try {
      resolved = resolveTestnetCredentials(db, account.id, allowEnvCredentials(account));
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
    // Konversi saldo aset ke $/Rp: harga ASET/USDT testnet (satu
    // panggilan semua pair, cache 15 dtk) x kurs USD/IDR yang sudah
    // ada. Harga/kurs gagal = nilai null (tampil "—"), tanpa karangan.
    let balances = enrichBalancesWithConversion(result.balances, new Map(), null);
    let usdIdrRate: number | null = null;
    if (result.ok && result.balances.length > 0) {
      const [prices, fx] = await Promise.all([getAllTestnetPrices(), getUsdIdrRate()]);
      usdIdrRate = fx?.rate ?? null;
      balances = enrichBalancesWithConversion(result.balances, prices, usdIdrRate);
    }
    return sendJson(res, 200, {
      configured: true,
      ok: result.ok,
      source: resolved.source,
      balances,
      usdIdrRate,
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
    '/api/auth/me', '/api/auth/login', '/api/auth/register', '/api/auth/logout',
    '/api/auth/change-password', '/api/cron/tick', '/api/engine/tick',
    '/api/testnet-balance', '/api/bot-activity', '/api/bots/:id/activity-chart',
    '/api/strategy-recommendation',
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
interface CapturedResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** Tangkap respons handler agar snapshot tersimpan SEBELUM respons
 *  dikirim ke klien. Tanpa ini klien bisa request berikutnya (cek sesi)
 *  sebelum sesi login tersimpan -> terlihat seperti gagal login. */
function captureResponse(): { res: ServerResponse; captured: CapturedResponse } {
  const captured: CapturedResponse = { status: 200, headers: {}, body: '' };
  const fake = {
    headersSent: false,
    statusCode: 200,
    setHeader(name: string, value: string) {
      captured.headers[name] = value;
    },
    writeHead(status: number, headers?: Record<string, string>) {
      captured.status = status;
      fake.statusCode = status;
      fake.headersSent = true;
      if (headers) Object.assign(captured.headers, headers);
      return fake;
    },
    end(chunk?: string) {
      if (chunk) captured.body += chunk;
      fake.headersSent = true;
    },
  };
  return { res: fake as unknown as ServerResponse, captured };
}

function flushResponse(res: ServerResponse, captured: CapturedResponse): void {
  if (res.headersSent) return;
  res.writeHead(captured.status, captured.headers);
  res.end(captured.body || undefined);
}

export async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  try {
    const cfg = supabaseConfig();
    if (cfg) {
      const method = req.method ?? 'GET';
      const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
      // Baca body sekali agar handler bisa diulang saat konflik versi
      // snapshot (request bersamaan menyimpan duluan).
      const rawBody =
        method === 'GET' || method === 'OPTIONS'
          ? Buffer.alloc(0)
          : await (async () => {
              const chunks: Buffer[] = [];
              for await (const chunk of req) chunks.push(chunk as Buffer);
              return Buffer.concat(chunks);
            })();
      const isTickPath =
        pathname === '/api/engine/tick' || pathname === '/api/cron/tick';
      // Ulang auth DAN semua mutasi pengguna (pause/resume/stop/atur/
      // hapus/buat bot, top up, settings, kill switch, kredensial):
      // saat simpan konflik, snapshot hasil handler dibuang dan handler
      // dijalankan ulang dari snapshot terbaru, jadi mutasi hanya
      // tersimpan sekali dan user tidak melihat error "data berubah
      // bersamaan" hanya karena tick engine menyimpan duluan.
      // Tick tidak diulang & tidak menimpa: siklus berikutnya 2 detik
      // lagi, dan mengulang tick bisa menggandakan order eksternal.
      const maxAttempts = isTickPath ? 1 : 8;

      for (let attempt = 1; ; attempt++) {
        const { data: snapshot, version } = await loadSnapshotVersioned(cfg);
        const memoryDb = new DatabaseSync(':memory:');
        try {
          initDb(memoryDb, snapshot);
          const mutates =
            method !== 'GET' || pathname === '/api/cron/tick' || snapshot === null;
          const replay = Readable.from(
            rawBody.length ? [rawBody] : [],
          ) as unknown as IncomingMessage;
          replay.method = req.method;
          replay.url = req.url;
          replay.headers = req.headers;
          const { res: capturedRes, captured } = captureResponse();
          let handlerError: unknown = null;
          try {
            await handle(replay, capturedRes);
          } catch (err) {
            handlerError = err;
          }
          // Simpan hanya mutasi sukses, plus percobaan login/daftar
          // gagal (attempt/audit). Error lain (mis. tick 401 setelah
          // logout) tidak boleh menyimpan snapshot basi menimpa sesi baru.
          const shouldSave =
            mutates &&
            (handlerError === null ||
              pathname === '/api/auth/login' ||
              pathname === '/api/auth/register');
          if (shouldSave) {
            const saved = await saveSnapshotConditional(
              cfg,
              serializeDb(memoryDb),
              version,
            );
            if (!saved) {
              if (attempt < maxAttempts) {
                await new Promise((r) =>
                  setTimeout(r, 40 * attempt + Math.random() * 60),
                );
                continue;
              }
              if (isTickPath) {
                // Konflik tick: lewati siklus ini, jangan timpa state baru.
                flushResponse(res, {
                  status: 200,
                  headers: { 'Content-Type': 'application/json; charset=utf-8' },
                  body: JSON.stringify({ ok: true, skipped: true, reason: 'conflict' }),
                });
                return;
              }
              throw new HttpError(
                409,
                'Data berubah bersamaan. Coba lagi sebentar.',
              );
            }
          }
          if (handlerError) throw handlerError;
          flushResponse(res, captured);
          return;
        } finally {
          memoryDb.close();
        }
      }
    } else {
      if (isDeployMode()) {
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
      `Tuyul Trader API jalan di http://localhost:${PORT} (db=${DB_PATH})`,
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
