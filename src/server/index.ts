// Tuyul Trader — API server (node:http, tanpa framework tambahan).
// Kontrak: CONTRACT.md. Wilayah backend: src/server/**.
// Mode paper/testnet ditentukan ada-tidaknya key testnet dari halaman
// Pengaturan (tersimpan terenkripsi) atau env BINANCE_TESTNET_API_KEY/SECRET.
// Secret tidak pernah keluar lewat endpoint mana pun.

import { isKnownApiPath } from './routes-known.js';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  deleteTestnetCredentials,
  ensureCredentialsTable,
  markCredentialsVerified,
  migrateCredentialsTable,
  resolveTestnetCredentials,
  saveTestnetCredentials,
  testnetCredentialStatus,
  validateCredentialValue,
} from '../shared/credentials.js';
import {
  enrichBalancesWithConversion,
  getAllTestnetPrices,
  getHistoricalKlines,
  getKlines,
  getPrice,
  getTestnetAccountBalances,
  getUsdIdrRate,
  testTestnetConnection,
} from '../shared/binance.js';
import {
  acceptTerms,
  accountConsent,
  authRequired,
  accountTier,
  botQuotaError,
  isAdminAccount,
  seedAdminRoles,
  normalizeLegacyTiers,
  normalizeTier,
  tierLabel,
  changePassword,
  confirmTotp,
  deleteAccountData,
  disableTotp,
  findAccountByUsername,
  generateRecoveryCodes,
  listLoginHistory,
  listSessions,
  recordLoginEvent,
  recoveryCodesRemaining,
  resetPasswordWithRecovery,
  revokeOtherSessions,
  revokeSession,
  setupTotp,
  totpEnabled,
  totpStatus,
  userAgentLabel,
  verifyAccountPassword,
  verifySecondFactor,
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
  legacyInitialized,
  LEGACY_INITIALIZED_KEY,
  loginLockSeconds,
  recordFailedLogin,
  recordRegisterAttempt,
  registerAccount,
  registerLockSeconds,
  sessionAccount,
  sessionCookie,
  sessionTokenFromCookie,
  verifyLogin,
  type Account,
} from './auth.js';
import {
  hydrateDb,
  SNAPSHOT_TABLES,
  loadSnapshotVersion,
  loadSnapshotVersioned,
  loadStoredImages,
  pruneStoredImages,
  referencedImagePaths,
  SCHEMA_VERSION_KEY,
  uploadStoredImages,
  saveSnapshotConditional,
  saveSnapshotConditionalVersioned,
  runWithSnapshotPersisterContext,
  externalOrderState,
  mergeExternalOrderOutcomes,
  serializeDb,
  setSnapshotPersister,
  supabaseConfig,
  type Snapshot,
} from './store.js';
import {
  accountEntitlement,
  activateTrialLive,
  requestTrialActivationByCtrl,
  EntitlementPackageError,
  listEntitlementPackages,
  updateEntitlementPackage,
  ensureEntitlementSchema,
  isPremium,
  liveGlobalEnabled,
  LIVE_LOCKED_REASON,
  type AccountEntitlement,
  type BotEnvironment,
} from './entitlement.js';
import { deleteImage, getImageDataUrl, migrateLegacyImages, putImage } from './images.js';
import { createHash } from 'node:crypto';
import { EmergencyStopError, emergencyStopBot, ensureBotEmergencyStopColumn, ensureBotTpSlColumns, ensureEngineTable, ensureExecutionColumns, ensureTransactionSides, manualCloseBotPosition, pendingOrdersForBot, resolvePendingOrderManually, runEngineTick, claimEngineTickThrottle, type PendingOrderInfo } from './engine.js';
import { drawdownPctFromPeak, riskPreset, validateCapitalReservation } from '../shared/risk.js';
import { contiguousSamples, EVAL_INTERVAL_LABEL, EVAL_INTERVAL_MS, parsePriceSamples, timescaleInfo, volatilityPerTickPct } from '../shared/timescale.js';
import {
  createNotification,
  deletePushSubscription,
  ensureNotificationTables,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  NOTIFICATION_KINDS,
  notificationPreferences,
  pushStatus,
  pushSubscriptionError,
  savePushSubscription,
  setNotificationPreferences,
  vapidConfig,
  type NotificationKind,
} from './notifications.js';
import { runBacktest, runWalkForward } from '../shared/backtest.js';
import { getMainnetHistoricalKlines, type MarketDataSource } from '../shared/market-data.js';
import { edgeGateConfigFromEnv, evaluateEdge } from '../shared/edge-gate.js';
import { ensureEdgeEvaluationSchema, forwardTests, latestEdgeEvaluations, saveEdgeEvaluation } from './edge-evaluations.js';
import { advancedAnalytics, benchmarkForAccount, benchmarkMarket, csvEscape, equityCurve, type BenchmarkMarket } from './analytics.js';
import { ensureOpsTables, getOpsStatus, recordHeartbeat, recordOpsEvent } from './monitoring.js';
import { assetProfile, computeIndicators, recommendStrategy, strategyExitLevels, type AssetProfile, type MarketIndicators, type StrategyKind } from '../shared/strategy.js';
import { estimateExitCostPct, netPnlPct, tpSlFloorError } from '../shared/execution.js';
import {
  PaymentError,
  cancelPayment,
  createPayment,
  createPaymentPlan,
  deletePaymentPlan,
  ensurePaymentSchema,
  getPaymentForUser,
  getPaymentProof,
  getPaymentSettings,
  getQrisImage,
  listPaymentPlans,
  listPaymentsForCtrl,
  listPaymentsForUser,
  syncPremiumCatalogPlan,
  publicPaymentConfig,
  reviewPayment,
  submitPaymentProof,
  updatePaymentPlan,
  updatePaymentSettings,
  validateAndSanitizeImageDataUrl,
} from './payments.js';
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

/**
 * DB aktif wajib per-request. Di mode deploy tiap request menghidrasi
 * SQLite in-memory sendiri; variabel global lama membuat tick yang
 * sedang menunggu Binance bisa tiba-tiba memakai DB polling GET lain
 * (yang lalu ditutup request itu: "database is not open"), sehingga
 * handler tick error dan snapshot berisi posisi/transaksi dibuang.
 * Proxy ini selalu menyelesaikan ke DB konteks async request berjalan;
 * fallback hanya untuk mode lokal/worker/tes di luar request.
 */
const dbContext = new AsyncLocalStorage<{ current: DatabaseSync | null }>();
let fallbackDb: DatabaseSync | undefined;
const activeDb = (): DatabaseSync => {
  const current = dbContext.getStore()?.current ?? fallbackDb;
  if (!current) throw new Error('Database belum diinisialisasi');
  return current;
};
const db = new Proxy({} as DatabaseSync, {
  get(_target, prop) {
    const real = activeDb();
    const value = Reflect.get(real, prop, real) as unknown;
    return typeof value === 'function'
      ? (value as (...args: unknown[]) => unknown).bind(real)
      : value;
  },
  set(_target, prop, value) {
    return Reflect.set(activeDb(), prop, value);
  },
});

/** Jalankan callback sinkron dengan DB tertentu, lalu pulihkan DB request luar. */
function withDbContext<T>(target: DatabaseSync, callback: () => T): T {
  const store = dbContext.getStore();
  if (!store) return callback();
  const previous = store.current;
  store.current = target;
  try {
    return callback();
  } finally {
    store.current = previous;
  }
}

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
    tier          TEXT    NOT NULL DEFAULT 'Gratis',
    balance_idr   INTEGER NOT NULL DEFAULT 0,
    trial_live_started_at TEXT,
    trial_live_expires_at TEXT,
    trial_live_reset_at   TEXT,
    trial_live_reset_count INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT    NOT NULL
  );

  CREATE TABLE IF NOT EXISTS bots (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL REFERENCES users(id),
    environment TEXT    NOT NULL DEFAULT 'testnet' CHECK (environment IN ('testnet','live')),
    pair        TEXT    NOT NULL,
    strategy    TEXT    NOT NULL CHECK (strategy IN ('scalping','dca','grid')),
    capital_idr INTEGER NOT NULL CHECK (capital_idr > 0),
    risk        TEXT    NOT NULL CHECK (risk IN ('rendah','sedang','tinggi')),
    status      TEXT    NOT NULL DEFAULT 'aktif' CHECK (status IN ('aktif','jeda')),
    emergency_stopped INTEGER NOT NULL DEFAULT 0,
    emergency_exit_only INTEGER NOT NULL DEFAULT 0,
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
    created_at      TEXT    NOT NULL,
    requested_quantity REAL, executed_quantity REAL, quote_amount REAL,
    fee_amount REAL, fee_asset TEXT, fee_idr INTEGER,
    exchange_order_id TEXT, exchange_status TEXT, failure_reason TEXT
  );

  CREATE TABLE IF NOT EXISTS transactions (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id),
    bot_id     INTEGER REFERENCES bots(id) ON DELETE SET NULL,
    pair       TEXT    NOT NULL,
    side       TEXT    NOT NULL CHECK (side IN ('BUY','SELL','STOP_LOSS','SHORT','COVER','COVER_STOP_LOSS')),
    amount_idr INTEGER NOT NULL,
    price_idr  INTEGER NOT NULL DEFAULT 0,
    created_at TEXT    NOT NULL,
    quantity REAL, fee_idr INTEGER, notional_idr INTEGER,
    reference_price_idr INTEGER, execution_cost_idr INTEGER,
    source TEXT, order_status TEXT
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
  avatarDataUrl: string | null;
}
function readSettings(userId: number): Settings {
  // Pengaturan risiko/TP-SL global di Profil sudah dihapus: TP/SL
  // kini per bot (bots.take_profit_pct/stop_loss_pct). Baris settings
  // lama maxRiskPct/maxDrawdownPct di snapshot tidak dibaca lagi.
  const avatar = getSetting(userId, 'avatarDataUrl');
  return {
    notifications: getSetting(userId, 'notifications') === 'true',
    avatarDataUrl: avatar.startsWith('stored:')
      ? getImageDataUrl(db, avatar.slice('stored:'.length))
      : avatar || null,
  };
}

// ----------------------------------------------------------------------- seed
// Seed demo/paper HANYA bila DB kosong (belum ada user).

function seedIfEmpty(): void {
  const row = db.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number };
  if (row.c > 0) return;
  // Akun legacy pernah ada lalu dihapus: jangan seed ulang (bangkit lagi).
  if (legacyInitialized(db)) return;
  // Akun awal nobi saja: modal simulasi (paper) Rp10.000.000, TANPA
  // bot/transaksi/angka contoh. Statistik mulai 0 dari trade nyata.
  db.prepare(
    'INSERT INTO users (name, username, tier, balance_idr, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run('nobi', 'nobi', 'Gratis', 10_000_000, nowIso());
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
  // Hanya akun nobi sebenarnya; pengguna tertua lain bukan legacy dan
  // datanya tidak boleh dibersihkan migrasi dummy ini.
  const legacyRow = db
    .prepare(
      `SELECT id, username, name FROM users
       WHERE lower(username) = 'nobi' OR username IS NULL OR username = ''
       ORDER BY CASE WHEN lower(username) = 'nobi' THEN 0 ELSE 1 END, id LIMIT 1`,
    )
    .get() as { id: number; username: string | null; name: string } | undefined;
  const legacy = legacyRow ? { id: legacyRow.id, username: legacyRow.username ?? 'nobi', name: legacyRow.name } : null;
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
  // Target migrasi state lama: akun nobi sebenarnya, atau baris lama
  // ber-username kosong (pra multi-akun, akan dinamai nobi di initAuth).
  // Pengguna terdaftar lain tidak menerima settings/sesi/kredensial lama.
  const legacyRow = db.prepare(
    `SELECT id FROM users
     WHERE lower(username) = 'nobi' OR username IS NULL OR username = ''
     ORDER BY CASE WHEN lower(username) = 'nobi' THEN 0 ELSE 1 END, id LIMIT 1`,
  ).get() as { id: number } | undefined;
  if (!legacyRow) {
    const users = db.prepare('SELECT id FROM users').all() as { id: number }[];
    for (const user of users) seedSettingsForUser(user.id);
    return;
  }
  const legacyId = legacyRow.id;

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
  // Penanda sistem user_id=0 (legacy-init + versi skema) tidak
  // dipindah ke akun legacy.
  db.prepare('DELETE FROM settings WHERE user_id = ? AND key = ?')
    .run(legacyId, SCHEMA_VERSION_KEY);
  db.prepare('UPDATE settings SET user_id = ? WHERE (user_id IS NULL OR user_id = 0) AND key NOT IN (?, ?)')
    .run(legacyId, LEGACY_INITIALIZED_KEY, SCHEMA_VERSION_KEY);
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
  const store = dbContext.getStore();
  if (store) store.current = target;
  else fallbackDb = target;
  createSchema();
  // Kolom paket/trial/environment SEBELUM hidrasi snapshot lama:
  // baris lama tanpa kolom baru mendapat default aman (bot=testnet).
  ensureEntitlementSchema(db);
  ensurePaymentSchema(db);
  ensureExecutionColumns(db);
  ensureTransactionSides(db);
  ensureBotEmergencyStopColumn(db);
  ensureEngineTable(db);
  ensureOpsTables(db);
  ensureAuthTables(db);
  ensureAccountColumns(db);
  ensureNotificationTables(db);
  ensureEdgeEvaluationSchema(db);
  if (snapshot) hydrateDb(db, snapshot);
  migrateLegacyImages(db);
  // Indeks query panas dibuat SETELAH hidrasi (insert massal tanpa
  // indeks lebih cepat); tanpa ini tiap polling memindai audit_log/
  // transactions penuh.
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_audit_user_action_id ON audit_log (user_id, action, id);
    CREATE INDEX IF NOT EXISTS idx_transactions_user_created ON transactions (user_id, created_at, id);
    CREATE INDEX IF NOT EXISTS idx_transactions_bot_side ON transactions (bot_id, side);
    CREATE INDEX IF NOT EXISTS idx_bots_user ON bots (user_id, id);
    CREATE INDEX IF NOT EXISTS idx_positions_bot_status ON positions (bot_id, status);
  `);
  seedIfEmpty();
  migrateLegacyState();
  ensureBotTpSlColumns(db);
  cleanLegacyDummy();
  normalizeLegacyTiers(db);
  initAuth(db);
  seedAdminRoles(db);
}

// -------------------------------------------------------------------- helpers

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public code?: string,
  ) {
    super(message);
  }
}
const bad = (msg: string): HttpError => new HttpError(400, msg);

/** Guard role dashboard platform, tanpa syarat 2FA (khusus gate setup). */
function requireCtrlAdminRole(accountId: number): void {
  if (!isAdminAccount(db, accountId)) {
    throw new HttpError(
      403,
      'Dashboard platform hanya untuk pemilik/admin.',
      'CTRL_FORBIDDEN',
    );
  }
}

/** Guard data /ctrl + ops: role admin DB + wajib 2FA aktif. */
function requireCtrlAdmin(accountId: number): void {
  requireCtrlAdminRole(accountId);
  if (!totpEnabled(db, accountId)) {
    throw new HttpError(
      403,
      'Dashboard kontrol wajib 2FA. Aktifkan 2FA di halaman kontrol ini untuk melanjutkan.',
      'CTRL_2FA_REQUIRED',
    );
  }
}

/** Respons 403 feature-lock seragam: error + entitlement + info fitur. */
function sendFeatureLocked(
  res: ServerResponse,
  entitlement: AccountEntitlement,
  feature: keyof AccountEntitlement['features'],
): void {
  const access = entitlement.features[feature];
  sendJson(res, 403, {
    error: access.reason ?? 'Fitur ini hanya untuk paket Premium.',
    entitlement,
    featureLock: { feature, allowed: false, reason: access.reason },
  });
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
/** Umur kurs untuk UI: tanggal referensi ECB + umur fetch apa adanya. */
async function marketDataInfo(): Promise<{
  usdIdrRate: number | null; fxSource: string | null; fxDate: string | null;
  fxTs: string | null; fxAgeMs: number | null; fxReferenceAgeMs: number | null;
}> {
  const fx = await getUsdIdrRate();
  if (!fx) {
    return { usdIdrRate: null, fxSource: null, fxDate: null, fxTs: null, fxAgeMs: null, fxReferenceAgeMs: null };
  }
  return {
    usdIdrRate: fx.rate, fxSource: fx.source, fxDate: fx.date, fxTs: fx.ts,
    fxAgeMs: Math.max(0, Date.now() - Date.parse(fx.ts)),
    fxReferenceAgeMs: fx.referenceAgeMs,
  };
}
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
  environment?: string | null;
  pair: string;
  strategy: string;
  capital_idr: number;
  risk: string;
  status: string;
  emergency_stopped: number;
  emergency_exit_only?: number;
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
  environment: BotEnvironment;
  pair: string;
  strategy: string;
  capitalIdr: number;
  risk: string;
  status: string;
  emergencyStopped: boolean;
  /** Sisa posisi Stop Darurat partial-fill dikawal exit-only. */
  emergencyExitOnly: boolean;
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
  marketIndicators: (MarketIndicators & {
    intervalMs: number; timescaleLabel: string; sampleCount: number;
    lastClosedAt: string | null;
  }) | null;
  assetProfile: AssetProfile | null;
  /** Angka risiko selaras engine: ekuitas/puncak/DD peak-to-trough MTM. */
  riskState: {
    equityIdr: number;
    peakEquityIdr: number;
    drawdownPct: number;
    maxDrawdownPct: number;
    drawdownBlockedSince: string | null;
    exposureIdr: number | null;
    deployedCostIdr: number;
    priceStale: boolean;
  } | null;
  trailing: { active: boolean; peakPnlPct: number; lockPct: number | null } | null;
  /** Order testnet belum tuntas: bot ditahan dari order baru/hapus. */
  pendingOrders: PendingOrderInfo[];
  /** Alasan entry terblokir (over-kuota/trial/worker Gratis), bila ada. */
  exitOnlyReason: string | null;
  edge: { status: string; reasons: string[]; evaluatedAt: string } | null;
}
const toBot = (r: BotRow): Bot => ({
  id: r.id,
  environment: r.environment === 'live' ? 'live' : 'testnet',
  pair: r.pair,
  strategy: r.strategy,
  capitalIdr: r.capital_idr,
  risk: r.risk,
  status: r.status,
  emergencyStopped: Boolean(r.emergency_stopped),
  emergencyExitOnly: Boolean(r.emergency_exit_only),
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
  riskState: null,
  edge: null,
  assetProfile: null,
  trailing: null,
  pendingOrders: [],
  exitOnlyReason: null,
});
const BOT_COLS =
  'id, environment, pair, strategy, capital_idr, risk, status, emergency_stopped, emergency_exit_only, close_on_target, close_target_tp_pct, close_target_sl_pct, take_profit_pct, stop_loss_pct, pnl_idr, pnl_pct, ' +
  "(SELECT CASE WHEN COUNT(*) = 0 THEN 0 ELSE 100.0 * SUM(amount_idr > 0) / COUNT(*) END " +
  "FROM transactions WHERE bot_id = bots.id AND side IN ('SELL', 'STOP_LOSS', 'COVER', 'COVER_STOP_LOSS')) AS win_rate";
/**
 * Reservasi modal akun terhadap ekuitas MARK-TO-MARKET (disetor +
 * terealisasi + belum terealisasi harga kini): unrealized loss
 * posisi terbuka mengurangi ruang modal bot baru/kenaikan modal.
 * Harga posisi terbuka tidak tersedia = pnlRealtime false dan
 * pembuatan/kenaikan modal ditolak jujur (bukan memakai angka basi).
 */
async function capitalReservation(userId: number, excludeBotId?: number): Promise<{
  equityIdr: number; reservedIdr: number; availableIdr: number;
  unrealizedIdr: number; pnlRealtime: boolean;
}> {
  const equity = await paperEquity(userId);
  const reserved = (db.prepare(
    'SELECT COALESCE(SUM(capital_idr), 0) AS total FROM bots WHERE user_id = ? AND id != ?',
  ).get(userId, excludeBotId ?? -1) as { total: number }).total;
  return {
    equityIdr: equity.balanceIdr,
    reservedIdr: reserved,
    availableIdr: equity.balanceIdr - reserved,
    unrealizedIdr: equity.unrealizedIdr,
    pnlRealtime: equity.pnlRealtime,
  };
}
async function assertCapitalReservation(userId: number, requestedCapitalIdr: number, excludeBotId?: number): Promise<void> {
  const r = await capitalReservation(userId, excludeBotId);
  if (!r.pnlRealtime) {
    throw new HttpError(409, 'Harga mark-to-market posisi terbuka tidak tersedia/basi, jadi ekuitas akun belum bisa dinilai. Coba lagi saat harga realtime tersedia; bot yang ada tetap dikawal exit-nya.');
  }
  const verdict = validateCapitalReservation({
    accountEquityIdr: r.equityIdr,
    reservedByOtherBotsIdr: r.reservedIdr,
    requestedCapitalIdr,
  });
  if (!verdict.allowed) throw new HttpError(400, verdict.reason);
}

function listBots(userId: number): Bot[] {
  const evaluations = latestEdgeEvaluations(db, userId);
  const entitlement = accountEntitlement(db, userId);
  const rankByEnv = new Map<string, number>();
  return (
    db
      .prepare(`SELECT ${BOT_COLS} FROM bots WHERE user_id = ? ORDER BY id`)
      .all(userId) as unknown as BotRow[]
  ).map((row) => {
    const bot = toBot(row);
    const rank = (rankByEnv.get(bot.environment) ?? 0) + 1;
    rankByEnv.set(bot.environment, rank);
    const quota = entitlement.quotas[bot.environment];
    let exitOnlyReason: string | null = null;
    if (bot.environment === 'live' && entitlement.trial.status === 'expired' && quota.max <= 0) {
      exitOnlyReason = 'Exit-only — trial habis';
    } else if (rank > quota.max) {
      exitOnlyReason = `Exit-only — di luar kuota (${quota.used}/${quota.max})`;
    } else if (
      bot.environment === 'testnet'
      && entitlement.tier.key === 'gratis'
      && !entitlement.features.worker24.allowed
    ) {
      exitOnlyReason = 'Worker exit-only — paket Gratis';
    }
    const evaluation = evaluations.find((e) => e.pair === bot.pair && e.strategy === bot.strategy);
    let pendingOrders: PendingOrderInfo[] = [];
    try { pendingOrders = pendingOrdersForBot(db, bot.id); } catch { /* orders lama */ }
    return { ...bot, pendingOrders, exitOnlyReason, edge: evaluation
      ? { status: evaluation.status, reasons: evaluation.reasons, evaluatedAt: evaluation.evaluatedAt }
      : null };
  });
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
 * Bot dengan Profit/Loss realtime: terealisasi dari transaksi tertutup bot itu
 * + belum terealisasi posisi terbuka pada harga Binance Testnet saat
 * ini (x kurs USD/IDR terkini). Bila harga/kurs tidak tersedia dan ada
 * posisi terbuka, pnlRealtime=false dan Profit/Loss hanya yang terealisasi —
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
  const histories = new Map<number, { price: number; tsMs: number }[]>();
  const peaks = new Map<number, number>();
  const equityPeaks = new Map<number, number | null>();
  const ddBlockedSince = new Map<number, string | null>();
  try {
    ensureEngineTable(db);
    for (const row of db.prepare(
      `SELECT e.bot_id, e.history_json, e.updated_at, COALESCE(e.peak_pnl_pct, 0) AS peak_pnl_pct,
              e.equity_peak_idr, e.drawdown_blocked_since
       FROM engine_state e JOIN bots b ON b.id = e.bot_id WHERE b.user_id = ?`,
    ).all(userId) as { bot_id: number; history_json: string; updated_at: string; peak_pnl_pct: number; equity_peak_idr: number | null; drawdown_blocked_since: string | null }[]) {
      try {
        const samples = contiguousSamples(
          parsePriceSamples(JSON.parse(row.history_json) as unknown, Date.parse(row.updated_at)),
          Date.now(),
        );
        // Indikator hanya dari close tertutup (bucket berjalan dibuang).
        const currentBucket = Math.floor(Date.now() / EVAL_INTERVAL_MS) * EVAL_INTERVAL_MS;
        histories.set(row.bot_id, samples.filter((x) => x.tsMs < currentBucket));
        peaks.set(row.bot_id, row.peak_pnl_pct ?? 0);
        equityPeaks.set(row.bot_id, row.equity_peak_idr ?? null);
        ddBlockedSince.set(row.bot_id, row.drawdown_blocked_since ?? null);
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
    const closedSamples = histories.get(bot.id) ?? [];
    const indicatorsBase = computeIndicators(closedSamples.map((x) => x.price));
    const indicators = indicatorsBase ? {
      ...indicatorsBase,
      intervalMs: EVAL_INTERVAL_MS,
      timescaleLabel: EVAL_INTERVAL_LABEL,
      sampleCount: closedSamples.length,
      lastClosedAt: closedSamples.length
        ? new Date(closedSamples[closedSamples.length - 1].tsMs + EVAL_INTERVAL_MS).toISOString()
        : null,
    } : null;
    const strategyKind = (['scalping', 'dca', 'grid'].includes(bot.strategy) ? bot.strategy : 'scalping') as StrategyKind;
    const marketProfile = assetProfile(strategyKind, bot.risk, indicators?.volatilityPct ?? null, EVAL_INTERVAL_MS);
    // TP/SL yang ditampilkan = nilai per bot yang dipakai engine.
    const profile = {
      ...marketProfile,
      takeProfitPct: bot.takeProfitPct,
      stopLossPct: bot.stopLossPct,
      trailingArmPct: Number((bot.takeProfitPct * 0.4).toFixed(4)),
      trailingGivebackPct: Number(Math.max(0.05, bot.takeProfitPct * 0.2).toFixed(4)),
    };
    const peakPnlPct = pos ? Math.max(peaks.get(bot.id) ?? 0, 0) : 0;
    // Puncak tersimpan kotor; trailing aktif/kunci dalam bersih.
    const peakNetPct = pos
      ? netPnlPct(peakPnlPct, pos.side === 'SHORT' ? 'short' : 'long',
          estimateExitCostPct(volatilityPerTickPct(indicators?.volatilityPct ?? null, EVAL_INTERVAL_MS), 0.25))
      : 0;
    const trailingActive = Boolean(pos) && peakNetPct >= profile.trailingArmPct;
    return {
      ...bot,
      pnlIdr: rounded,
      // Saldo realtime bot = modal + Profit/Loss berjalan (terealisasi +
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
      riskState: (() => {
        const equityIdr = bot.capitalIdr + rounded;
        const peakEquityIdr = Math.max(equityPeaks.get(bot.id) ?? equityIdr, equityIdr);
        return {
          equityIdr,
          peakEquityIdr: Math.round(peakEquityIdr),
          drawdownPct: round2(drawdownPctFromPeak(peakEquityIdr, equityIdr)),
          maxDrawdownPct: riskPreset(bot.risk).maxDrawdownPct,
          drawdownBlockedSince: ddBlockedSince.get(bot.id) ?? null,
          exposureIdr: pos && openCurrentIdr !== null
            ? Math.round(pos.quantity * openCurrentIdr) : null,
          deployedCostIdr: Math.round(openNotional),
          priceStale: Boolean(pos) && !pnlRealtime,
        };
      })(),
      trailing: pos
        ? {
            active: trailingActive,
            peakPnlPct: round2(peakPnlPct),
            lockPct: trailingActive ? round2(Math.max(0, peakNetPct - profile.trailingGivebackPct)) : null,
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
  // Unrealized dihitung dari Profit/Loss bot dikurangi realized BOT YANG MASIH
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
  quantity?: number | null;
  fee_idr?: number | null;
  notional_idr?: number | null;
  reference_price_idr?: number | null;
  execution_cost_idr?: number | null;
  source?: string | null;
  order_status?: string | null;
  bot_strategy?: string | null;
}
const toTx = (r: TxRow) => ({
  id: r.id,
  pair: r.pair,
  side: r.side,
  amountIdr: r.amount_idr,
  priceIdr: r.price_idr,
  createdAt: r.created_at,
  quantity: r.quantity ?? null,
  feeIdr: r.fee_idr ?? null,
  notionalIdr: r.notional_idr ?? null,
  referencePriceIdr: r.reference_price_idr ?? null,
  executionCostIdr: r.execution_cost_idr ?? null,
  source: r.source ?? null,
  orderStatus: r.order_status ?? null,
  botId: r.bot_id,
  strategy: r.bot_strategy ?? null,
});

// Profit/Loss terealisasi = penutupan long/short (BUY/SHORT membuka posisi).
const isClosed = (side: string): boolean => ['SELL', 'STOP_LOSS', 'COVER', 'COVER_STOP_LOSS'].includes(side);

function allTransactions(userId: number): TxRow[] {
  return db
    .prepare(
      `SELECT t.id, t.pair, t.side, t.amount_idr, t.price_idr, t.created_at, t.bot_id,
              t.quantity, t.fee_idr, t.notional_idr, t.reference_price_idr,
              t.execution_cost_idr, t.source, t.order_status, b.strategy AS bot_strategy
       FROM transactions t
       LEFT JOIN bots b ON b.id = t.bot_id AND b.user_id = t.user_id
       WHERE t.user_id = ? ORDER BY t.created_at DESC, t.id DESC`,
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
    throw bad(`${field} harus angka 0,25–100 (%) — lantai biaya roundtrip estimasi 0,25%`);
  }
  return Number(value.toFixed(4));
}
function validTpSlPair(takeProfitPct: number, stopLossPct: number): void {
  if (!(takeProfitPct > stopLossPct)) {
    throw bad('Take Profit (TP) bersih harus lebih besar dari Stop Loss (SL) kotor.');
  }
  // Lantai biaya roundtrip untuk edit manual/buat baru. Bot lama
  // tersimpan di bawah lantai tetap jalan; validasi ini hanya
  // berjalan saat TP/SL dikirim/dibuat, bukan pada edit field lain.
  const floorError = tpSlFloorError(takeProfitPct, stopLossPct);
  if (floorError) throw bad(floorError);
}
/** Volatilitas terukur bot dari riwayat engine (untuk auto-isi TP/SL saat risiko diganti). */
function botVolatilityPct(botId: number): number | null {
  try {
    const row = db.prepare('SELECT history_json, updated_at FROM engine_state WHERE bot_id = ?').get(botId) as { history_json: string; updated_at: string } | undefined;
    if (!row) return null;
    const samples = contiguousSamples(
      parsePriceSamples(JSON.parse(row.history_json) as unknown, Date.parse(row.updated_at)),
      Date.now(),
    );
    return computeIndicators(samples.map((x) => x.price))?.volatilityPct ?? null;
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
  entry_blocked: 'Entry diblokir paket/trial',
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
  'bot.emergency_stop', 'bot.emergency_stop_target', 'bot.reactivate', 'bot.action_rejected_locked',
  'entry_blocked'`;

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
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    ...extraHeaders,
  });
  res.end(payload);
}

function sendText(res: ServerResponse, status: number, body: string, contentType: string, filename: string): void {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(body),
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
  });
  res.end(body);
}

async function readJsonBody(req: IncomingMessage, maxBytes = 65_536): Promise<Record<string, unknown>> {
  const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
  const hasBody = Number(req.headers['content-length'] ?? 0) > 0 ||
    req.headers['transfer-encoding'] !== undefined;
  if (hasBody && !contentType.startsWith('application/json')) {
    throw new HttpError(415, 'Content-Type harus application/json.');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw bad('Body terlalu besar');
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

const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

/**
 * CSRF eksplisit untuk request mutasi: Origin (atau Referer bila
 * Origin absen) harus sama host dengan tujuan, kecuali dev lokal
 * (Vite localhost). Sec-Fetch-Site: cross-site selalu ditolak.
 * Request tanpa Origin/Referer (curl/cron secret) diteruskan —
 * cookie sesi SameSite=Lax + Content-Type JSON tetap jadi lapisan lain.
 */
function assertSameOrigin(req: IncomingMessage): void {
  const method = req.method ?? 'GET';
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return;
  if (req.headers['sec-fetch-site'] === 'cross-site') {
    throw new HttpError(403, 'Request lintas situs ditolak.');
  }
  const host = String(req.headers.host ?? '').toLowerCase();
  const check = (raw: string | string[] | undefined, label: string) => {
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (!value) return;
    if (LOCAL_ORIGIN.test(value)) return;
    let originHost = '';
    try { originHost = new URL(value).host.toLowerCase(); } catch { /* invalid */ }
    if (!originHost || originHost !== host) {
      throw new HttpError(403, `${label} tidak cocok dengan host tujuan.`);
    }
  };
  if (req.headers.origin) check(req.headers.origin, 'Origin');
  else check(req.headers.referer, 'Referer');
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

function dateRange(url: URL): { from: string | null; to: string | null; fromMs: number | null; toMsExclusive: number | null } {
  const parse = (raw: string | null, field: string): number | null => {
    if (!raw) return null;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
    if (!m) throw bad(`${field} harus tanggal YYYY-MM-DD`);
    const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    const d = new Date(ms);
    if (d.getUTCFullYear() !== Number(m[1]) || d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) throw bad(`${field} bukan tanggal valid`);
    return ms - JAKARTA_OFFSET_MS; // tengah malam Asia/Jakarta
  };
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');
  const fromMs = parse(from, 'from');
  const toStart = parse(to, 'to');
  const toMsExclusive = toStart === null ? null : toStart + 86_400_000;
  if (fromMs !== null && toMsExclusive !== null && fromMs >= toMsExclusive) throw bad('from tidak boleh sesudah to');
  return { from, to, fromMs, toMsExclusive };
}
function filterTransactions(txs: TxRow[], filter: string, asset: string, range: ReturnType<typeof dateRange>): TxRow[] {
  return txs.filter((t) => {
    const at = Date.parse(t.created_at);
    if (range.fromMs !== null && at < range.fromMs) return false;
    if (range.toMsExclusive !== null && at >= range.toMsExclusive) return false;
    if (asset && asset !== 'ALL' && t.pair.toUpperCase() !== asset) return false;
    switch (filter) {
      case 'buy': return t.side === 'BUY' || t.side === 'COVER' || t.side === 'COVER_STOP_LOSS';
      case 'sell': return t.side === 'SELL' || t.side === 'SHORT';
      case 'stop_loss': return t.side === 'STOP_LOSS' || t.side === 'COVER_STOP_LOSS';
      case 'profit': return isClosed(t.side) && t.amount_idr > 0;
      case 'loss': return isClosed(t.side) && t.amount_idr < 0;
      default: return true;
    }
  });
}
// Cache benchmark hanya data pasar; angka hipotetis per akun dihitung ulang tiap request.
const benchmarkCache = new Map<string, { at: number; value: BenchmarkMarket }>();

// -------------------------------------------------------------------- routes

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  assertSameOrigin(req);
  applyCors(req, res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = req.method ?? 'GET';
  const botMatch = path.match(/^\/api\/bots\/(\d+)(\/(toggle|pause|resume|emergency-stop|reactivate|close-position))?$/);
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
    if (!account) return sendJson(res, 200, { ok: true });
    return sendJson(res, 200, {
      ok: true,
      app: 'Tuyul Trader',
      mode: mode(account),
      killSwitch: killSwitchOn(account.id),
    });
  }

  // GET /api/auth/me — publik, untuk frontend memutuskan layar login.
  if (method === 'GET' && path === '/api/auth/me') {
    return sendJson(res, 200, {
      authenticated,
      authRequired: required,
      username: account?.username ?? null,
      consent: account ? accountConsent(db, account.id) : null,
    });
  }

  // POST /api/auth/register {username, password, confirmPassword}
  // Daftar terbuka: akun baru saldo paper bersih, langsung login.
  if (method === 'POST' && path === '/api/auth/register') {
    const body = await readJsonBody(req);
    const ipHash = clientIpHash(req.headers, req.socket?.remoteAddress);
    const locked = registerLockSeconds(db, ipHash, body.username);
    if (locked > 0) {
      return sendJson(
        res,
        429,
        { error: `Terlalu banyak percobaan daftar. Coba lagi dalam ${locked} detik.` },
        { 'Retry-After': String(locked) },
      );
    }
    recordRegisterAttempt(db, ipHash, body.username);
    const result = registerAccount(
      db, body.username, body.password, body.confirmPassword, body.acceptTerms,
    );
    if (!result.ok) throw new HttpError(result.status, result.error);
    seedSettingsForUser(result.account.id);
    const userAgent = userAgentLabel(req.headers['user-agent']);
    const token = createSession(db, result.account.id, { ipHash, userAgent });
    recordLoginEvent(db, { userId: result.account.id, event: 'register', ipHash, userAgent });
    audit('auth.register', { username: result.account.username }, result.account.id);
    return sendJson(
      res,
      201,
      {
        ok: true,
        authenticated: true,
        authRequired: true,
        username: result.account.username,
        // Ditampilkan SEKALI ke pengguna; server hanya menyimpan hash.
        recoveryCodes: result.recoveryCodes,
      },
      { 'Set-Cookie': sessionCookie(token) },
    );
  }

  // POST /api/auth/login {username, password}
  if (method === 'POST' && path === '/api/auth/login') {
    const body = await readJsonBody(req);
    const ipHash = clientIpHash(req.headers, req.socket?.remoteAddress);
    const locked = loginLockSeconds(db, ipHash, body.username);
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
    const userAgent = userAgentLabel(req.headers['user-agent']);
    const loggedIn = verifyLogin(db, body.username, body.password);
    if (!loggedIn) {
      recordFailedLogin(db, ipHash, body.username);
      const known = typeof body.username === 'string'
        ? findAccountByUsername(db, body.username) : null;
      if (known) {
        recordLoginEvent(db, { userId: known.id, event: 'login_failed', ipHash, userAgent });
      }
      audit('auth.login_failed', {});
      throw new HttpError(401, 'Username atau kata sandi salah.');
    }
    if (totpEnabled(db, loggedIn.id) && !verifySecondFactor(db, loggedIn.id, body.totpCode)) {
      recordFailedLogin(db, ipHash, body.username);
      recordLoginEvent(db, { userId: loggedIn.id, event: 'login_failed', ipHash, userAgent });
      return sendJson(res, 401, {
        error: 'Masukkan kode 2FA 6 digit dari aplikasi authenticator, atau satu kode pemulihan.',
        requiresTotp: true,
      });
    }
    clearFailedLogins(db, ipHash, body.username);
    const token = createSession(db, loggedIn.id, { ipHash, userAgent });
    recordLoginEvent(db, { userId: loggedIn.id, event: 'login', ipHash, userAgent });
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

  // POST /api/auth/reset-password {username, recoveryCode, newPassword}
  // Tanpa email: kode pemulihan sekali pakai. Rate limit sama login.
  if (method === 'POST' && path === '/api/auth/reset-password') {
    const body = await readJsonBody(req);
    const ipHash = clientIpHash(req.headers, req.socket?.remoteAddress);
    const locked = loginLockSeconds(db, ipHash, body.username);
    if (locked > 0) {
      return sendJson(
        res, 429,
        { error: `Terlalu banyak percobaan. Coba lagi dalam ${locked} detik.` },
        { 'Retry-After': String(locked) },
      );
    }
    const result = resetPasswordWithRecovery(
      db, body.username, body.recoveryCode, body.newPassword,
    );
    if (!result.ok) {
      if (result.status === 401) recordFailedLogin(db, ipHash, body.username);
      throw new HttpError(result.status, result.error);
    }
    clearFailedLogins(db, ipHash, body.username);
    recordLoginEvent(db, {
      userId: result.account.id, event: 'password_reset_recovery', ipHash,
      userAgent: userAgentLabel(req.headers['user-agent']),
    });
    audit('auth.password_reset_recovery', {}, result.account.id);
    createNotification(db, {
      userId: result.account.id, kind: 'security',
      title: 'Kata sandi direset dengan kode pemulihan',
      body: 'Semua sesi lama dicabut dan 2FA dimatikan. Masuk dengan kata sandi baru, lalu buat kode pemulihan baru di Pengaturan.',
    });
    return sendJson(res, 200, { ok: true });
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
    const summary = await runEngineTick(db, { source: 'cron' });
    recordHeartbeat(db, {
      source: 'cron', instanceId: 'vercel-cron', ticked: true, tickOk: true,
      detail: { botsChecked: summary.botsChecked, orders: summary.orders, rejected: summary.rejected },
    });
    audit('engine.tick', { ...summary });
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
    recordLoginEvent(db, {
      userId: account.id, event: 'password_change',
      ipHash: clientIpHash(req.headers, req.socket?.remoteAddress),
      userAgent: userAgentLabel(req.headers['user-agent']),
    });
    audit('auth.change_password', {}, account.id);
    createNotification(db, {
      userId: account.id, kind: 'security',
      title: 'Kata sandi diganti',
      body: 'Sesi lain akun ini dicabut. Bila bukan kamu, reset kata sandi dengan kode pemulihan.',
    });
    return sendJson(res, 200, { ok: true });
  }

  // ------------------------------------------------ akun & keamanan
  const sessionMeta = () => ({
    ipHash: clientIpHash(req.headers, req.socket?.remoteAddress),
    userAgent: userAgentLabel(req.headers['user-agent']),
  });
  const requirePassword = (body: Record<string, unknown>) => {
    if (!verifyAccountPassword(db, account.id, body.password)) {
      throw new HttpError(401, 'Kata sandi salah.');
    }
  };

  // POST /api/auth/consent — persetujuan Syarat/Privasi versi berlaku
  // (akun lama sebelum versi ini, atau setelah teks berubah).
  if (method === 'POST' && path === '/api/auth/consent') {
    const body = await readJsonBody(req);
    if (body.acceptTerms !== true) {
      throw bad('Centang persetujuan Syarat, Privasi, dan disclaimer risiko dulu.');
    }
    acceptTerms(db, account.id);
    audit('auth.consent', accountConsent(db, account.id), account.id);
    return sendJson(res, 200, { ok: true, consent: accountConsent(db, account.id) });
  }

  // POST /api/auth/recovery-codes {password} — buat ulang set kode
  // pemulihan (kode lama hangus), ditampilkan sekali.
  if (method === 'POST' && path === '/api/auth/recovery-codes') {
    const body = await readJsonBody(req);
    requirePassword(body);
    const recoveryCodes = generateRecoveryCodes(db, account.id);
    audit('auth.recovery_codes_regenerated', {}, account.id);
    createNotification(db, {
      userId: account.id, kind: 'security',
      title: 'Kode pemulihan dibuat ulang',
      body: 'Kode pemulihan lama tidak berlaku lagi.',
    });
    return sendJson(res, 200, { ok: true, recoveryCodes });
  }

  // GET /api/auth/security — ringkasan keamanan akun.
  if (method === 'GET' && path === '/api/auth/security') {
    return sendJson(res, 200, {
      consent: accountConsent(db, account.id),
      totp: totpStatus(db, account.id),
      recoveryCodesRemaining: recoveryCodesRemaining(db, account.id),
      sessions: listSessions(db, account.id, sessionHash),
      loginHistory: listLoginHistory(db, account.id),
    });
  }

  // POST /api/auth/totp/setup {password} — secret ditampilkan sekali.
  if (method === 'POST' && path === '/api/auth/totp/setup') {
    const body = await readJsonBody(req);
    requirePassword(body);
    if (totpEnabled(db, account.id)) {
      throw new HttpError(409, '2FA sudah aktif. Matikan dulu sebelum setup ulang.');
    }
    let setup: ReturnType<typeof setupTotp>;
    try {
      setup = setupTotp(db, account);
    } catch {
      throw new HttpError(
        503,
        '2FA belum bisa diaktifkan: TUYUL_MASTER_KEY belum dikonfigurasi di server.',
      );
    }
    audit('auth.totp_setup_started', {}, account.id);
    return sendJson(res, 200, { ok: true, ...setup });
  }

  // POST /api/auth/totp/confirm {code}
  if (method === 'POST' && path === '/api/auth/totp/confirm') {
    const body = await readJsonBody(req);
    const result = confirmTotp(db, account.id, body.code);
    if (!result.ok) throw new HttpError(result.status, result.error);
    recordLoginEvent(db, { userId: account.id, event: 'totp_enabled', ...sessionMeta() });
    audit('auth.totp_enabled', {}, account.id);
    createNotification(db, {
      userId: account.id, kind: 'security',
      title: '2FA (TOTP) diaktifkan',
      body: 'Login berikutnya butuh kode 6 digit dari aplikasi authenticator.',
    });
    return sendJson(res, 200, { ok: true, totp: totpStatus(db, account.id) });
  }

  // POST /api/auth/totp/disable {password, code}
  if (method === 'POST' && path === '/api/auth/totp/disable') {
    const body = await readJsonBody(req);
    requirePassword(body);
    if (!verifySecondFactor(db, account.id, body.code)) {
      throw new HttpError(401, 'Kode 2FA/kode pemulihan salah.');
    }
    disableTotp(db, account.id);
    recordLoginEvent(db, { userId: account.id, event: 'totp_disabled', ...sessionMeta() });
    audit('auth.totp_disabled', {}, account.id);
    createNotification(db, {
      userId: account.id, kind: 'security',
      title: '2FA (TOTP) dimatikan',
      body: 'Login kini hanya kata sandi. Aktifkan lagi di Pengaturan bila perlu.',
    });
    return sendJson(res, 200, { ok: true, totp: totpStatus(db, account.id) });
  }

  // Gate 2FA dashboard platform: setup dilakukan langsung di /ctrl,
  // bukan lewat Profil aplikasi klien. Hanya tiga endpoint ini yang
  // boleh diakses owner/admin sebelum 2FA aktif; semua endpoint data
  // /api/ctrl/* lain + /api/ops/status tetap requireCtrlAdmin().
  // Kegagalan kata sandi/kode memakai penghitung rate limit login
  // yang sama dan diaudit. Respons error dikembalikan (bukan throw)
  // agar catatan rate limit/audit ikut tersimpan di snapshot deploy.
  if (
    path === '/api/ctrl/totp/status' ||
    path === '/api/ctrl/totp/setup' ||
    path === '/api/ctrl/totp/confirm'
  ) {
    const action = path.endsWith('/setup')
      ? 'setup'
      : path.endsWith('/confirm')
        ? 'confirm'
        : 'status';
    if (!isAdminAccount(db, account.id)) {
      if (action !== 'status') {
        audit('ctrl.totp_access_denied', { action }, account.id);
      }
      return sendJson(res, 403, {
        error: 'Dashboard platform hanya untuk pemilik/admin.',
        code: 'CTRL_FORBIDDEN',
      });
    }
    if (method === 'GET' && path === '/api/ctrl/totp/status') {
      return sendJson(res, 200, { ok: true, totp: totpStatus(db, account.id) });
    }
    if (method !== 'POST' || action === 'status') {
      throw new HttpError(405, `Method ${method} tidak diizinkan untuk ${path}`);
    }

    const body = await readJsonBody(req);
    const ipHash = clientIpHash(req.headers, req.socket?.remoteAddress);
    const locked = loginLockSeconds(db, ipHash, account.username);
    if (locked > 0) {
      audit('ctrl.totp_rate_limited', { action }, account.id);
      return sendJson(
        res,
        429,
        {
          error: `Terlalu banyak percobaan aktivasi 2FA. Coba lagi dalam ${locked} detik.`,
          code: 'CTRL_2FA_RATE_LIMITED',
        },
        { 'Retry-After': String(locked) },
      );
    }
    if (totpEnabled(db, account.id)) {
      return sendJson(res, 409, {
        error: '2FA sudah aktif.',
        code: 'CTRL_2FA_ALREADY_ENABLED',
        totp: totpStatus(db, account.id),
      });
    }

    if (action === 'setup') {
      if (!verifyAccountPassword(db, account.id, body.password)) {
        recordFailedLogin(db, ipHash, account.username);
        audit('ctrl.totp_setup_failed', { reason: 'password' }, account.id);
        return sendJson(res, 401, {
          error: 'Kata sandi salah.',
          code: 'CTRL_2FA_PASSWORD_INVALID',
        });
      }
      let setup: ReturnType<typeof setupTotp>;
      try {
        setup = setupTotp(db, account);
      } catch {
        audit('ctrl.totp_setup_failed', { reason: 'master_key' }, account.id);
        return sendJson(res, 503, {
          error: '2FA belum bisa diaktifkan: TUYUL_MASTER_KEY belum dikonfigurasi di server.',
          code: 'CTRL_2FA_UNAVAILABLE',
        });
      }
      audit('ctrl.totp_setup_started', {}, account.id);
      return sendJson(res, 200, { ok: true, ...setup });
    }

    const result = confirmTotp(db, account.id, body.code);
    if (!result.ok) {
      if (result.status === 401) recordFailedLogin(db, ipHash, account.username);
      audit('ctrl.totp_confirm_failed', {
        reason: result.status === 401 ? 'code' : 'setup',
      }, account.id);
      return sendJson(res, result.status, {
        error: result.error,
        code: result.status === 401
          ? 'CTRL_2FA_CODE_INVALID'
          : 'CTRL_2FA_SETUP_REQUIRED',
      });
    }
    clearFailedLogins(db, ipHash, account.username);
    recordLoginEvent(db, { userId: account.id, event: 'totp_enabled', ...sessionMeta() });
    audit('ctrl.totp_enabled', {}, account.id);
    createNotification(db, {
      userId: account.id, kind: 'security',
      title: '2FA (TOTP) diaktifkan',
      body: 'Login berikutnya butuh kode 6 digit dari aplikasi authenticator.',
    });
    return sendJson(res, 200, { ok: true, totp: totpStatus(db, account.id) });
  }

  // GET /api/auth/sessions · DELETE /api/auth/sessions/:id ·
  // POST /api/auth/sessions/revoke-others
  if (method === 'GET' && path === '/api/auth/sessions') {
    return sendJson(res, 200, { sessions: listSessions(db, account.id, sessionHash) });
  }
  const sessionMatch = path.match(/^\/api\/auth\/sessions\/([0-9a-f]{16})$/);
  if (method === 'DELETE' && sessionMatch) {
    const result = revokeSession(db, account.id, sessionMatch[1], sessionHash);
    if (!result.ok) throw new HttpError(result.status, result.error);
    audit('auth.session_revoked', {}, account.id);
    return sendJson(res, 200, { ok: true, sessions: listSessions(db, account.id, sessionHash) });
  }
  if (method === 'POST' && path === '/api/auth/sessions/revoke-others') {
    await readJsonBody(req);
    const revoked = revokeOtherSessions(db, account.id, sessionHash);
    audit('auth.sessions_revoked_others', { revoked }, account.id);
    return sendJson(res, 200, {
      ok: true, revoked, sessions: listSessions(db, account.id, sessionHash),
    });
  }

  // GET /api/auth/login-history
  if (method === 'GET' && path === '/api/auth/login-history') {
    return sendJson(res, 200, { items: listLoginHistory(db, account.id, 50) });
  }

  // GET /api/account/export — ekspor data pribadi akun ini (JSON).
  // Tanpa hash kata sandi, tanpa secret/key exchange (hanya status
  // mask), tanpa token/hash sesi penuh.
  if (method === 'GET' && path === '/api/account/export') {
    const user = getUser(account.id);
    const botIds = (db.prepare('SELECT id FROM bots WHERE user_id = ?').all(account.id) as { id: number }[]).map((b) => b.id);
    const inBots = botIds.length ? botIds.map(() => '?').join(',') : 'NULL';
    const entitlement = accountEntitlement(db, account.id);
    const exportData = {
      exportedAt: nowIso(),
      app: 'Tuyul Trader',
      entitlement,
      account: {
        username: user.username ?? account.username,
        name: user.name,
        tier: accountTier(db, account.id).label,
        tierInfo: accountTier(db, account.id),
        entitlement,
        balanceIdr: user.balance_idr,
        consent: accountConsent(db, account.id),
        totp: totpStatus(db, account.id),
        recoveryCodesRemaining: recoveryCodesRemaining(db, account.id),
      },
      settings: readSettings(account.id),
      notificationPreferences: notificationPreferences(db, account.id),
      exchangeCredentials: testnetCredentialStatus(db, account.id, allowEnvCredentials(account)),
      bots: db.prepare('SELECT * FROM bots WHERE user_id = ? ORDER BY id').all(account.id),
      positions: db.prepare(`SELECT * FROM positions WHERE bot_id IN (${inBots}) ORDER BY id`).all(...botIds),
      orders: db.prepare(`SELECT * FROM orders WHERE bot_id IN (${inBots}) ORDER BY id`).all(...botIds),
      transactions: db.prepare('SELECT * FROM transactions WHERE user_id = ? ORDER BY id').all(account.id),
      payments: listPaymentsForUser(db, account.id),
      notifications: listNotifications(db, account.id, 100).items,
      sessions: listSessions(db, account.id, sessionHash),
      loginHistory: listLoginHistory(db, account.id, 100),
      auditLog: db.prepare(
        'SELECT id, action, detail, created_at FROM audit_log WHERE user_id = ? ORDER BY id DESC LIMIT 500',
      ).all(account.id),
    };
    audit('account.export', {}, account.id);
    return sendJson(res, 200, exportData, {
      'Content-Disposition': `attachment; filename="tuyul-trader-${account.username}-export.json"`,
    });
  }

  // POST /api/account/delete {password, confirmUsername} — hapus akun
  // + seluruh datanya. Ditolak bila masih ada posisi terbuka.
  if (method === 'POST' && path === '/api/account/delete') {
    const body = await readJsonBody(req);
    requirePassword(body);
    if (typeof body.confirmUsername !== 'string' ||
        body.confirmUsername.trim().toLowerCase() !== account.username.toLowerCase()) {
      throw bad(`Ketik username "${account.username}" untuk konfirmasi hapus akun.`);
    }
    const open = db.prepare(
      `SELECT COUNT(*) AS c FROM positions p JOIN bots b ON b.id = p.bot_id
       WHERE b.user_id = ? AND p.status = 'open' AND p.quantity > 0`,
    ).get(account.id) as { c: number };
    if (open.c > 0) {
      throw new HttpError(
        409,
        'Masih ada posisi terbuka. Tutup/stop semua bot dulu sebelum menghapus akun, supaya posisi tidak hilang diam-diam.',
      );
    }
    deleteAccountData(db, account.id);
    return sendJson(
      res, 200, { ok: true, deleted: true },
      { 'Set-Cookie': clearedSessionCookie() },
    );
  }

  // ------------------------------------------------------- notifikasi
  if (method === 'GET' && path === '/api/notifications') {
    const limit = Number(url.searchParams.get('limit')) || 50;
    return sendJson(res, 200, {
      ...listNotifications(db, account.id, limit),
      preferences: notificationPreferences(db, account.id),
      push: pushStatus(db, account.id),
      entitlement: accountEntitlement(db, account.id),
    });
  }
  if (method === 'POST' && path === '/api/notifications/read-all') {
    await readJsonBody(req);
    const marked = markAllNotificationsRead(db, account.id);
    return sendJson(res, 200, { ok: true, marked, unread: 0 });
  }
  const notifMatch = path.match(/^\/api\/notifications\/(\d+)\/read$/);
  if (method === 'POST' && notifMatch) {
    await readJsonBody(req);
    if (!markNotificationRead(db, account.id, Number(notifMatch[1]))) {
      throw new HttpError(404, 'Notifikasi tidak ditemukan.');
    }
    return sendJson(res, 200, {
      ok: true, unread: listNotifications(db, account.id, 1).unread,
    });
  }
  if (method === 'GET' && path === '/api/notifications/preferences') {
    return sendJson(res, 200, {
      preferences: notificationPreferences(db, account.id),
      push: pushStatus(db, account.id),
    });
  }
  if (method === 'PATCH' && path === '/api/notifications/preferences') {
    const body = await readJsonBody(req);
    const patch: Partial<Record<NotificationKind | 'enabled', boolean>> = {};
    for (const [key, value] of Object.entries(body)) {
      if (key !== 'enabled' && !NOTIFICATION_KINDS.includes(key as NotificationKind)) {
        throw bad(`Jenis notifikasi tidak dikenal: ${key}`);
      }
      if (typeof value !== 'boolean') throw bad(`${key} harus boolean`);
      patch[key as NotificationKind | 'enabled'] = value;
    }
    if (Object.keys(patch).length === 0) throw bad('Tidak ada preferensi untuk diubah.');
    const preferences = setNotificationPreferences(db, account.id, patch);
    audit('notifications.preferences', preferences, account.id);
    return sendJson(res, 200, { preferences });
  }
  if (method === 'GET' && path === '/api/notifications/push') {
    return sendJson(res, 200, pushStatus(db, account.id));
  }
  if (method === 'POST' && path === '/api/notifications/push/subscribe') {
    const body = await readJsonBody(req);
    const entitlement = accountEntitlement(db, account.id);
    if (!entitlement.features.webPush.allowed) {
      return sendFeatureLocked(res, entitlement, 'webPush');
    }
    if (!vapidConfig()) {
      throw new HttpError(
        503,
        'Web Push belum dikonfigurasi di server (VAPID env kosong). Notifikasi in-app tetap berjalan.',
      );
    }
    const subError = pushSubscriptionError(body as never);
    if (subError) throw bad(subError);
    const result = savePushSubscription(db, account.id, body as never);
    if (!result.ok) throw new HttpError(result.status, result.error);
    audit('notifications.push_subscribe', {}, account.id);
    return sendJson(res, 200, { ok: true, push: pushStatus(db, account.id) });
  }
  if (method === 'POST' && path === '/api/notifications/push/unsubscribe') {
    const body = await readJsonBody(req);
    const deleted = deletePushSubscription(db, account.id, body.endpoint);
    audit('notifications.push_unsubscribe', { deleted }, account.id);
    return sendJson(res, 200, { ok: true, deleted, push: pushStatus(db, account.id) });
  }

  // POST /api/engine/tick — pemicu tick saat dashboard dibuka,
  // di-throttle server agar tidak spam (default min 2 detik).
  if (method === 'POST' && path === '/api/engine/tick') {
    await readJsonBody(req);
    const minIntervalMs = Math.max(
      1_000,
      Number(process.env.TUYUL_TICK_MIN_INTERVAL_MS) || 2_000,
    );
    const now = Date.now();
    // Klaim throttle atomik: dua request bersamaan tidak sama-sama
    // lolos read-then-write. Identitas keputusan berbasis state di
    // engine tetap pengaman order dobel lintas dashboard/worker/cron.
    if (!claimEngineTickThrottle(db, account.id, now, minIntervalMs)) {
      const last = Number(getSetting(account.id, 'lastEngineTickAt')) || now;
      return sendJson(res, 200, {
        ok: true,
        skipped: true,
        reason: 'throttle',
        nextInMs: Math.max(0, minIntervalMs - (now - last)),
      });
    }
    const summary = await runEngineTick(db, { userId: account.id, source: 'dashboard' });
    recordHeartbeat(db, {
      source: 'dashboard', instanceId: `user-${account.id}`, ticked: true, tickOk: true,
      detail: { botsChecked: summary.botsChecked, orders: summary.orders },
    });
    audit('engine.tick', { ...summary }, account.id);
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
      entitlement: accountEntitlement(db, account.id),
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
      killSwitch: killSwitchOn(account.id),
      marketData: await marketDataInfo(),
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


  // GET /api/transactions/export?format=csv|json&from=YYYY-MM-DD&to=YYYY-MM-DD&filter=&asset=
  // Gratis: CSV saja, rentang eksplisit maks 30 hari, kolom dasar.
  // JSON / rentang >30 hari / tanpa rentang = ekspor lanjutan Premium.
  // Ekspor data akun (/api/account/export) selalu bebas untuk semua.
  if (method === 'GET' && path === '/api/transactions/export') {
    const format = url.searchParams.get('format') ?? 'csv';
    if (!['csv', 'json'].includes(format)) throw bad('format ekspor harus csv atau json');
    const filter = url.searchParams.get('filter') ?? 'all';
    if (!['all', 'buy', 'sell', 'stop_loss', 'profit', 'loss'].includes(filter)) throw bad('filter tidak valid');
    const asset = (url.searchParams.get('asset') ?? '').trim().toUpperCase();
    const range = dateRange(url);
    const entitlement = accountEntitlement(db, account.id);
    const premium = isPremium(entitlement);
    if (!premium) {
      const rangeDays = range.fromMs !== null && range.toMsExclusive !== null
        ? Math.round((range.toMsExclusive - range.fromMs) / 86_400_000)
        : null;
      if (format === 'json' || rangeDays === null || rangeDays > 30) {
        return sendFeatureLocked(res, entitlement, 'exportAdvanced');
      }
    }
    const items = filterTransactions(allTransactions(account.id), filter, asset, range)
      .slice().sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id - b.id);
    audit('transactions.export', { format, from: range.from, to: range.to, filter, asset, count: items.length }, account.id);
    const stamp = `${range.from ?? 'awal'}_${range.to ?? 'sekarang'}`;
    if (format === 'json') {
      return sendJson(res, 200, {
        exportedAt: nowIso(), from: range.from, to: range.to, filter, asset: asset || 'all',
        count: items.length,
        items: items.map((t) => ({ ...toTx(t), botId: t.bot_id })),
      }, { 'Content-Disposition': `attachment; filename="tuyul-transaksi-${stamp}.json"` });
    }
    const header = premium
      ? ['id','created_at','pair','side','amount_idr','price_idr','quantity','fee_idr','notional_idr','reference_price_idr','execution_cost_idr','source','order_status','bot_id']
      : ['id','created_at','pair','side','amount_idr','price_idr','bot_id'];
    const lines = [header.join(','), ...items.map((t) => (premium
      ? [t.id, t.created_at, t.pair, t.side, t.amount_idr, t.price_idr, t.quantity ?? '', t.fee_idr ?? '',
        t.notional_idr ?? '', t.reference_price_idr ?? '', t.execution_cost_idr ?? '', t.source ?? '', t.order_status ?? '', t.bot_id ?? '']
      : [t.id, t.created_at, t.pair, t.side, t.amount_idr, t.price_idr, t.bot_id ?? '']
    ).map(csvEscape).join(','))];
    return sendText(res, 200, `\uFEFF${lines.join('\r\n')}\r\n`, 'text/csv; charset=utf-8', `tuyul-transaksi-${stamp}.csv`);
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
    const range = dateRange(url);
    const assets = [...new Set(txs.map((t) => t.pair))].sort((a, b) => a.localeCompare(b));
    const items = filterTransactions(txs, filter, asset, range);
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
      range: { from: range.from, to: range.to },
      items: items.map(toTx),
    });
  }

  // GET /api/bots
  if (method === 'GET' && path === '/api/bots') {
    const bots = await realtimeBots(account.id);
    const entitlement = accountEntitlement(db, account.id);
    return sendJson(res, 200, {
      bots,
      entitlement,
      marketData: await marketDataInfo(),
      summary: {
        entitlement,
        total: bots.length,
        active: bots.filter((b) => b.status === 'aktif' && !b.emergencyStopped && !b.closeOnTarget).length,
        totalPnlIdr: bots.reduce((sum, b) => sum + b.pnlIdr, 0),
        tier: accountTier(db, account.id),
        // Reservasi modal terhadap ekuitas mark-to-market akun.
        ...(await (async () => {
          const r = await capitalReservation(account.id);
          const exposureIdr = bots.reduce(
            (sum, b) => sum + (b.riskState?.exposureIdr ?? 0), 0,
          );
          return {
            reservedCapitalIdr: r.reservedIdr,
            availableCapitalIdr: r.availableIdr,
            accountEquityIdr: r.equityIdr,
            unrealizedPnlIdr: r.unrealizedIdr,
            equityPnlRealtime: r.pnlRealtime,
            exposureIdr,
            exposurePctOfEquity: r.equityIdr > 0
              ? round2((exposureIdr / r.equityIdr) * 100) : null,
            maxExposurePct: 80,
          };
        })()),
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
    // Indikator rekomendasi dari close candle 1m tertutup saja
    // (candle berjalan terakhir dibuang), basis sama entry live.
    const closes = (klines?.candles ?? []).slice(0, -1).map((c) => c.close);
    const indicators = computeIndicators(closes);
    if (!indicators) {
      return sendJson(res, 200, {
        available: false,
        pair,
        message: 'Data pasar testnet belum cukup untuk rekomendasi.',
        ts: nowIso(),
      });
    }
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
      timescale: timescaleInfo('1m'),
      recommendation: recommendStrategy(indicators, (await paperEquity(account.id)).balanceIdr, {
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
    const environment: BotEnvironment = body.environment === undefined
      ? 'testnet'
      : validEnum(body.environment, ['testnet', 'live'] as const, 'environment');
    if (environment === 'live' && !liveGlobalEnabled()) {
      throw new HttpError(423, LIVE_LOCKED_REASON);
    }
    const strategy = validEnum(body.strategy, STRATEGIES, 'strategy');
    const capitalIdr = validAmountIdr(body.capitalIdr, 'capitalIdr');
    const risk = validEnum(body.risk, RISKS, 'risk');
    const defaults = strategyExitLevels(strategy, risk);
    const takeProfitPct = 'takeProfitPct' in body ? validTpSlPct(body.takeProfitPct, 'takeProfitPct') : defaults.takeProfitPct;
    const stopLossPct = 'stopLossPct' in body ? validTpSlPct(body.stopLossPct, 'stopLossPct') : defaults.stopLossPct;
    validTpSlPair(takeProfitPct, stopLossPct);
    const quotaError = botQuotaError(db, account.id, environment);
    if (quotaError) throw new HttpError(409, quotaError);
    await assertCapitalReservation(account.id, capitalIdr);
    const user = getUser(account.id);
    const inserted = db
      .prepare(
        `INSERT INTO bots (user_id, environment, pair, strategy, capital_idr, risk, status, take_profit_pct, stop_loss_pct, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'aktif', ?, ?, ?, ?)`,
      )
      .run(user.id, environment, pair, strategy, capitalIdr, risk, takeProfitPct, stopLossPct, nowIso(), nowIso());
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
  // posisi bot tetap stop+terkunci. Pause = jeda entry, exit posisi
  // terbuka tetap dikawal TP/SL/trailing (tidak menutup posisi).
  // Stop Darurat/tutup manual per bot tetap diizinkan saat stop
  // global aktif; tutup manual tidak mengunci bot.
  // Kill switch global akun di Pengaturan tidak berubah.
  const pendingResolveMatch = path.match(/^\/api\/bots\/(\d+)\/pending-orders\/(\d+)\/resolve$/);
  if (method === 'POST' && pendingResolveMatch) {
    const body = await readJsonBody(req);
    const action = body.action;
    if (action !== 'retry' && action !== 'mark-not-executed') {
      throw bad('action harus "retry" atau "mark-not-executed"');
    }
    try {
      const result = await resolvePendingOrderManually(
        db, Number(pendingResolveMatch[1]), account.id,
        Number(pendingResolveMatch[2]), action,
        body.confirmNotExecuted === true,
      );
      return sendJson(res, 200, result);
    } catch (err) {
      if (err instanceof EmergencyStopError) throw new HttpError(err.status, err.message);
      throw err;
    }
  }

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
      let manualClose: unknown = undefined;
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
      } else if (action === 'close-position') {
        // Tutup manual sebagian/penuh (pct 1-100, default 100) tanpa
        // mengunci bot; kegagalan testnet = error, posisi tidak berubah.
        const pct = actionBody.pct === undefined ? 100 : actionBody.pct;
        if (typeof pct !== 'number' || !Number.isFinite(pct) || pct <= 0 || pct > 100) {
          throw bad('pct tutup manual harus angka 1-100');
        }
        try {
          manualClose = (await manualCloseBotPosition(db, id, account.id, pct)).closedPosition;
        } catch (err) {
          if (err instanceof EmergencyStopError) throw new HttpError(err.status, err.message);
          throw err;
        }
      } else if (action === 'reactivate') {
        if (row.close_on_target && !row.emergency_stopped
          && actionBody.confirmCancelCloseOnTarget !== true) {
          throw new HttpError(409,
            `Bot ${row.pair} sedang "Tutup saat target". Mengaktifkan lagi membatalkan mode itu dan bot bisa membuka posisi baru; konfirmasi pembatalannya dulu.`);
        }
        db.prepare(
          'UPDATE bots SET emergency_stopped = 0, emergency_exit_only = 0, close_on_target = 0, status = ?, updated_at = ? WHERE id = ? AND user_id = ?',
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
      return sendJson(res, 200, manualClose !== undefined
        ? { bot, closedPosition: manualClose }
        : emergencyClose === undefined ? { bot } : { bot, emergencyClose, closeOnTarget });
    }

    if (method === 'PATCH' && !isToggle) {
      const body = await readJsonBody(req);
      const existing = getBotRow(id, account.id); // 404 bila tidak ada
      if ('environment' in body) {
        const nextEnvironment = validEnum(
          body.environment, ['testnet', 'live'] as const, 'environment',
        );
        if (nextEnvironment !== toBot(existing).environment) {
          throw bad('Environment bot (Testnet/Live) tidak bisa diubah. Buat bot baru di environment tujuan bila tersedia.');
        }
      }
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
      if (nextRisk !== undefined && nextRisk !== existingBot.risk && nextTakeProfit === undefined && nextStopLoss === undefined) {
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
      // Guard posisi terbuka (tahap 4): strategi/risiko/TP-SL tidak
      // boleh berubah seketika di tengah episode — exit protektif,
      // tutup manual, dan exit-only tetap jalan dengan nilai beku
      // episode. Nilai yang sama persis = no-op, tetap boleh.
      const openPos = db.prepare(
        `SELECT quantity, entry_price, side FROM positions
         WHERE bot_id = ? AND status = 'open' AND quantity > 0 ORDER BY id DESC LIMIT 1`,
      ).get(id) as { quantity: number; entry_price: number; side: string } | undefined;
      if (openPos) {
        const changed: string[] = [];
        if (nextStrategy !== undefined && nextStrategy !== existingBot.strategy) changed.push('strategi');
        if (nextRisk !== undefined && nextRisk !== existingBot.risk) changed.push('risiko');
        if (nextTakeProfit !== undefined && nextTakeProfit !== existingBot.takeProfitPct) changed.push('TP');
        if (nextStopLoss !== undefined && nextStopLoss !== existingBot.stopLossPct) changed.push('SL');
        if (changed.length > 0) {
          throw new HttpError(409,
            `Bot ${existing.pair} masih punya posisi terbuka: ${changed.join('/')} tidak bisa diubah di tengah episode. ` +
            'Posisi tetap dikawal TP/SL/trailing beku episode dan tutup manual tetap bisa; ubah pengaturan setelah posisi flat.');
        }
        if (nextCapital !== undefined && nextCapital < existing.capital_idr) {
          const deployedCost = openPos.quantity * openPos.entry_price;
          const realtime = await realtimeBot(account.id, id);
          const deployedFloor = Math.max(
            deployedCost, realtime.riskState?.exposureIdr ?? 0,
          );
          if (nextCapital < deployedFloor) {
            throw new HttpError(409,
              `Modal tidak bisa diturunkan ke Rp${nextCapital.toLocaleString('id-ID')}: posisi terbuka memakai ` +
              `Rp${Math.round(deployedFloor).toLocaleString('id-ID')} (harga pokok/eksposur mark-to-market terbesar). ` +
              'Turunkan modal setelah posisi flat, atau tutup posisi dulu.');
          }
        }
      }
      if (nextCapital !== undefined) {
        // Hanya kenaikan modal yang dicek reservasi MTM: bot lama
        // yang sudah di atas ekuitas tetap bisa diturunkan/diedit.
        if (nextCapital > existing.capital_idr) await assertCapitalReservation(account.id, nextCapital, id);
        updates.push('capital_idr = ?'); values.push(nextCapital);
      }
      if (nextRisk !== undefined) { updates.push('risk = ?'); values.push(nextRisk); }
      if (nextStrategy !== undefined) { updates.push('strategy = ?'); values.push(nextStrategy); }
      if (nextTakeProfit !== undefined) { updates.push('take_profit_pct = ?'); values.push(nextTakeProfit); }
      if (nextStopLoss !== undefined) { updates.push('stop_loss_pct = ?'); values.push(nextStopLoss); }
      if (updates.length === 0) {
        // PATCH environment yang sama = no-op sah, kembalikan bot.
        if ('environment' in body && Object.keys(body).length === 1) {
          return sendJson(res, 200, { bot: await realtimeBot(account.id, id) });
        }
        throw bad('Tidak ada field valid untuk diubah (capitalIdr, risk, strategy, takeProfitPct, stopLossPct)');
      }
      updates.push('updated_at = ?');
      values.push(nowIso(), id, account.id);
      db.prepare(`UPDATE bots SET ${updates.join(', ')} WHERE id = ? AND user_id = ?`).run(...values);
      if (nextCapital !== undefined && nextCapital !== existing.capital_idr && !openPos) {
        // Modal berubah saat flat: puncak ekuitas digeser sebesar
        // delta modal agar drawdown peak-to-trough tidak berubah
        // hanya karena definisi modal diganti.
        try {
          ensureEngineTable(db);
          db.prepare(
            'UPDATE engine_state SET equity_peak_idr = equity_peak_idr + ? WHERE bot_id = ? AND equity_peak_idr IS NOT NULL',
          ).run(nextCapital - existing.capital_idr, id);
        } catch { /* engine_state belum ada */ }
      }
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
      const pending = pendingOrdersForBot(db, id);
      if (pending.length > 0) {
        throw new HttpError(
          409,
          `Bot ${row.pair} masih punya ${pending.length} order testnet pending/unknown yang belum tuntas direkonsiliasi. Bot tidak bisa dihapus (fill-nya akan yatim); pulihkan kredensial dan selesaikan rekonsiliasi, atau selesaikan manual di halaman Bot.`,
        );
      }
      // engine_state/notifikasi tidak punya FK cascade: bersihkan agar
      // tidak yatim (posisi cascade, order set-null oleh skema).
      try { db.prepare('DELETE FROM engine_state WHERE bot_id = ?').run(id); } catch { /* tabel belum ada */ }
      try {
        db.prepare('DELETE FROM push_outbox WHERE notification_id IN (SELECT id FROM notifications WHERE bot_id = ?)').run(id);
        db.prepare('DELETE FROM notifications WHERE bot_id = ? AND user_id = ?').run(id, account.id);
      } catch { /* tabel notifikasi belum ada */ }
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
          environment: bot.environment,
          pair: bot.pair,
          strategy: bot.strategy,
          status: bot.status,
          emergencyStopped: bot.emergencyStopped,
          emergencyExitOnly: bot.emergencyExitOnly,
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
    const entitlement = accountEntitlement(db, account.id);
    const premium = isPremium(entitlement);
    // Gratis: hanya 7d dasar. Periode 1m/3m = analitik lanjutan Premium.
    if (!premium && period !== '7d') {
      return sendFeatureLocked(res, entitlement, 'analyticsAdvanced');
    }
    const user = getUser(account.id);
    const days = period === '7d' ? 7 : period === '1m' ? 30 : 90;
    const since = Date.now() - days * 86_400_000;
    const allTxs = allTransactions(account.id);
    const txs = allTxs.filter((t) => new Date(t.created_at).getTime() >= since);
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

    const realtime = await realtimeBots(account.id);
    const equity = await paperEquity(account.id, realtime);
    const topups = (db.prepare(
      "SELECT detail, created_at FROM audit_log WHERE user_id = ? AND action = 'topup' ORDER BY created_at, id",
    ).all(account.id) as { detail: string; created_at: string }[]).flatMap((row) => {
      try {
        const detail = JSON.parse(row.detail) as { amountIdr?: unknown };
        return typeof detail.amountIdr === 'number' && detail.amountIdr > 0
          ? [{ amountIdr: detail.amountIdr, createdAt: row.created_at }] : [];
      } catch { return []; }
    });
    const bucketCount = period === '7d' ? 7 : period === '1m' ? 5 : 13;
    const bucketDays = period === '7d' ? 1 : 7;
    const startTodayMs = jakartaMidnightUtc(new Date());
    const buckets = Array.from({ length: bucketCount }, (_, i) => {
      const startMs = startTodayMs - (bucketCount - 1 - i) * bucketDays * 86_400_000;
      return { label: series[i]?.label ?? '', startMs, endMs: startMs + bucketDays * 86_400_000 };
    });
    // Benchmark BTC buy-and-hold dari candle harian Binance Testnet,
    // cache 5 menit agar polling analitik tidak spam. Gagal = null jujur.
    let market = premium ? benchmarkCache.get(period)?.value ?? null : null;
    if (premium && (!market || Date.now() - benchmarkCache.get(period)!.at > 300_000)) {
      const klines = await getHistoricalKlines('BTC/USDT', '1d', days + 2).catch(() => null);
      const candles = (klines?.candles ?? []).filter((c) => Date.parse(c.ts) >= since - 86_400_000);
      market = benchmarkMarket(candles);
      benchmarkCache.set(period, { at: Date.now(), value: market });
    }
    const contributedAtStart = equity.contributedIdr - topups
      .filter((t) => Date.parse(t.createdAt) >= since).reduce((sum, t) => sum + t.amountIdr, 0);
    const benchmark = premium && market
      ? benchmarkForAccount(market, contributedAtStart)
      : null;
    const openPositions = realtime.filter((b) => b.openPosition).map((b) => ({
      botId: b.id, pair: b.pair, strategy: b.strategy,
      direction: b.openPosition!.direction,
      entryPriceIdr: b.openPosition!.entryPriceIdr,
      currentPriceIdr: b.openPosition!.currentPriceIdr,
      unrealizedProfitLossIdr: b.openPosition!.unrealizedPnlIdr,
      unrealizedProfitLossPct: b.openPosition!.unrealizedPnlPct,
    }));
    return sendJson(res, 200, {
      period,
      entitlement,
      featureLock: premium ? null : {
        feature: 'analyticsAdvanced',
        allowed: false,
        reason: entitlement.features.analyticsAdvanced.reason,
        locked: ['advanced', 'benchmark', 'equitySeries'],
      },
      totalProfitIdr: s.totalProfitIdr,
      totalProfitPct: s.totalProfitPct,
      series,
      equitySeries: premium ? equityCurve({
        allTxs, contributedIdr: equity.contributedIdr, topups,
        unrealizedIdr: equity.unrealizedIdr, buckets,
      }) : null,
      equity: {
        contributedIdr: equity.contributedIdr,
        realizedIdr: equity.realizedIdr,
        unrealizedIdr: equity.unrealizedIdr,
        balanceIdr: equity.balanceIdr,
        realtime: equity.pnlRealtime,
        topupCount: topups.length,
        note: topups.length
          ? 'Kurva ekuitas memisahkan topup dari profit; unrealized hanya di titik terakhir (harga kini).'
          : 'Belum ada catatan topup; kurva memakai modal disetor kini sebagai basis. Unrealized hanya di titik terakhir.',
      },
      benchmark,
      advanced: premium ? advancedAnalytics(allTxs, txs, bots) : null,
      openPositions,
      winRate: s.winRate,
      totalTrades: s.totalTrades,
      maxDrawdownPct: s.maxDrawdownPct,
      profitFactor: s.profitFactor,
      profitByPair,
      allocation,
      forwardTests: forwardTests(db, account.id),
    });
  }


  // Dashboard platform /ctrl: hanya username pemilik/admin (env
  // TUYUL_ADMIN_USERNAMES, default akun legacy nobi). Otorisasi di
  // server untuk semua endpoint kontrol SEBELUM lookup target;
  // pengguna biasa 403 walau tahu path-nya, belum login 401 (di atas).
  // Tanpa saldo/hash/key/last4; pemberian tier + reset trial manual
  // tercatat audit.
  if (
    path === '/api/ctrl/overview' ||
    /^\/api\/ctrl\/users\/[^/]+\/(tier|trial\/(reset|activate))$/.test(path) || /^\/api\/ctrl\/packages\/(gratis|trial|premium)$/.test(path) ||
    /^\/api\/ctrl\/packages\/(gratis|trial|premium)$/.test(path)
  ) {
    requireCtrlAdmin(account.id);
    if (method === 'GET' && path === '/api/ctrl/overview') {
      const rows = db.prepare(
        `SELECT u.id, u.username, u.name, u.created_at,
                COUNT(b.id) AS bot_count
         FROM users u LEFT JOIN bots b ON b.user_id = u.id
         GROUP BY u.id ORDER BY u.id`,
      ).all() as { id: number; username: string | null; name: string; created_at: string; bot_count: number }[];
      const users = rows.map((u) => {
        const username = u.username ?? u.name;
        const entitlement = accountEntitlement(db, u.id);
        const tier = accountTier(db, u.id);
        const liveConnected = Boolean(db.prepare(
          "SELECT 1 AS x FROM exchange_credentials WHERE user_id = ? AND environment = 'live'",
        ).get(u.id));
        return {
          username,
          isAdmin: isAdminAccount(db, u.id),
          createdAt: u.created_at,
          tier: tier.label,
          tierKey: tier.key,
          maxBots: tier.maxBots,
          botCount: u.bot_count,
          trial: entitlement.trial,
          quotas: entitlement.quotas,
          features: entitlement.features,
          entitlement,
          testnetConnected: testnetCredentialStatus(
            db, u.id, username.toLowerCase() === 'nobi',
          ).configured,
          liveConnected,
        };
      });
      const ops = getOpsStatus(db, account.id);
      // Audit kontrol/trial 50 terakhir, whitelist aktor/target/aksi/
      // waktu/detail aman (tanpa saldo/hash/key/last4).
      const auditRows = db.prepare(
        `SELECT a.id, a.action, a.detail, a.created_at, u.username AS actor
         FROM audit_log a LEFT JOIN users u ON u.id = a.user_id
         WHERE a.action LIKE 'ctrl.%' OR a.action LIKE 'trial.%' OR a.action LIKE 'payment.%'
         ORDER BY a.id DESC LIMIT 50`,
      ).all() as { id: number; action: string; detail: string; created_at: string; actor: string | null }[];
      const auditTrail = auditRows.map((row) => {
        let parsed: Record<string, unknown> = {};
        try {
          const value = JSON.parse(row.detail) as unknown;
          if (value && typeof value === 'object' && !Array.isArray(value)) {
            parsed = value as Record<string, unknown>;
          }
        } catch { /* detail non-JSON tidak diteruskan */ }
        const detail: Record<string, unknown> = {};
        for (const key of ['username', 'tier', 'resetCount', 'startedAt', 'expiresAt', 'invoiceId', 'method', 'totalAmountIdr', 'planName', 'decision', 'packageKey', 'name', 'testnetQuota', 'liveQuota', 'durationDays', 'priceIdr', 'active', 'code', 'packageActive']) {
          if (typeof parsed[key] === 'string' || typeof parsed[key] === 'number' || typeof parsed[key] === 'boolean') {
            detail[key] = parsed[key];
          }
        }
        const actor = row.actor ?? 'system';
        return {
          id: row.id,
          action: row.action,
          actor,
          target: typeof parsed.username === 'string' ? parsed.username : actor,
          createdAt: row.created_at,
          detail,
        };
      });
      return sendJson(res, 200, {
        totals: {
          users: users.length,
          gratis: users.filter((u) => u.tierKey === 'gratis').length,
          premium: users.filter((u) => u.tierKey === 'premium').length,
          trialAvailable: users.filter((u) => u.trial.status === 'available').length,
          trialActive: users.filter((u) => u.trial.status === 'active').length,
          trialExpired: users.filter((u) => u.trial.status === 'expired').length,
          bots: users.reduce((sum, u) => sum + u.botCount, 0),
          botsTestnet: users.reduce((sum, u) => sum + u.quotas.testnet.used, 0),
          botsLive: users.reduce((sum, u) => sum + u.quotas.live.used, 0),
          activeBots: (db.prepare(
            "SELECT COUNT(*) AS c FROM bots WHERE status = 'aktif' AND emergency_stopped = 0 AND close_on_target = 0",
          ).get() as { c: number }).c,
          paymentsPending: listPaymentsForCtrl(db, { status: 'pending' }).length,
        },
        users,
        packages: listEntitlementPackages(db),
        ops: { worker: ops.worker, cron: ops.cron, dashboard: ops.dashboard, alerts: ops.alerts, recentEvents: ops.recentEvents, thresholds: ops.thresholds, ok: ops.ok, checkedAt: ops.checkedAt },
        system: {
          mode: mode(account),
          liveGlobalEnabled: liveGlobalEnabled(),
          liveLocked: !liveGlobalEnabled(),
          checkedAt: nowIso(),
        },
        audit: auditTrail,
        note: 'Pembayaran langganan manual QRIS/transfer bank diverifikasi pemilik platform di modul pembayaran; tier/reset trial tercatat audit. Mode Live global masih terkunci.',
      });
    }
    const packageMatch = path.match(/^\/api\/ctrl\/packages\/(gratis|trial|premium)$/);
    if (method === 'PATCH' && packageMatch) {
      const body = await readJsonBody(req);
      try {
        const pkg = updateEntitlementPackage(db, packageMatch[1], body as never, account.id);
        syncPremiumCatalogPlan(db);
        return sendJson(res, 200, { package: pkg, packages: listEntitlementPackages(db) });
      } catch (err) {
        if (err instanceof EntitlementPackageError) throw new HttpError(err.status, err.message);
        throw err;
      }
    }
    const tierMatch = path.match(/^\/api\/ctrl\/users\/([^/]+)\/tier$/);
    if (method === 'PATCH' && tierMatch) {
      const body = await readJsonBody(req);
      if (body.tier !== 'gratis' && body.tier !== 'premium') throw bad('tier harus gratis atau premium');
      const username = decodeURIComponent(tierMatch[1]).trim().toLowerCase();
      const target = db.prepare('SELECT id, username FROM users WHERE lower(username) = ?').get(username) as { id: number; username: string } | undefined;
      if (!target) throw new HttpError(404, 'Pengguna tidak ditemukan');
      const key = normalizeTier(body.tier);
      db.prepare('UPDATE users SET tier = ?, tier_granted_at = ?, tier_expires_at = NULL WHERE id = ?')
        .run(tierLabel(key), key === 'premium' ? nowIso() : null, target.id);
      audit('ctrl.tier', { username: target.username, tier: key }, account.id);
      return sendJson(res, 200, {
        username: target.username,
        tier: tierLabel(key),
        tierInfo: accountTier(db, target.id),
        entitlement: accountEntitlement(db, target.id),
      });
    }
    const activateMatch = path.match(/^\/api\/ctrl\/users\/([^/]+)\/trial\/activate$/);
    if (method === 'POST' && activateMatch) {
      await readJsonBody(req);
      const username = decodeURIComponent(activateMatch[1]).trim().toLowerCase();
      const target = db.prepare(
        'SELECT id, username FROM users WHERE lower(username) = ?',
      ).get(username) as { id: number; username: string } | undefined;
      if (!target) throw new HttpError(404, 'Pengguna tidak ditemukan');
      const result = requestTrialActivationByCtrl(db, account.id, target.id, target.username);
      if (!result.ok) {
        return sendJson(res, result.status, {
          error: result.error,
          username: target.username,
          trial: result.entitlement.trial,
          entitlement: result.entitlement,
        });
      }
      return sendJson(res, 200, {
        ok: true,
        alreadyActive: result.alreadyActive,
        username: target.username,
        trial: result.entitlement.trial,
        entitlement: result.entitlement,
      });
    }
    const resetMatch = path.match(/^\/api\/ctrl\/users\/([^/]+)\/trial\/reset$/);
    if (method === 'POST' && resetMatch) {
      await readJsonBody(req);
      const username = decodeURIComponent(resetMatch[1]).trim().toLowerCase();
      const target = db.prepare(
        `SELECT id, username, trial_live_started_at, trial_live_expires_at,
                trial_live_reset_count
         FROM users WHERE lower(username) = ?`,
      ).get(username) as {
        id: number; username: string;
        trial_live_started_at: string | null;
        trial_live_expires_at: string | null;
        trial_live_reset_count: number | null;
      } | undefined;
      if (!target) throw new HttpError(404, 'Pengguna tidak ditemukan');
      if (!target.trial_live_started_at && !target.trial_live_expires_at) {
        throw new HttpError(409, 'Trial pengguna ini belum pernah dipakai, tidak ada yang direset.');
      }
      const resetAt = nowIso();
      const resetCount = (target.trial_live_reset_count ?? 0) + 1;
      db.prepare(
        `UPDATE users SET trial_live_started_at = NULL,
           trial_live_expires_at = NULL, trial_live_reset_at = ?,
           trial_live_reset_count = ?
         WHERE id = ?`,
      ).run(resetAt, resetCount, target.id);
      audit('ctrl.trial_reset', { username: target.username, resetCount }, account.id);
      const entitlement = accountEntitlement(db, target.id);
      return sendJson(res, 200, {
        ok: true,
        username: target.username,
        trial: entitlement.trial,
        entitlement,
      });
    }
    throw new HttpError(405, `Method ${method} tidak diizinkan untuk ${path}`);
  }


  // ------------------------------------------------ pembayaran langganan manual
  // QRIS merchant + transfer bank, bukti diupload user, diverifikasi
  // owner di /ctrl. Satu sumber data: payments.ts (settings/plans/
  // payments) dipakai klien dan kontrol. Gambar bukti/QRIS tidak
  // pernah masuk audit/log; endpoint daftar tidak membawa gambar.
  const paymentFail = (err: unknown): never => {
    if (err instanceof PaymentError) {
      const httpErr = new HttpError(err.status, err.message) as HttpError & { payment?: unknown };
      if (err.existing !== undefined) httpErr.payment = err.existing;
      throw httpErr;
    }
    throw err;
  };
  if (path === '/api/payments/config' || path === '/api/payments' || path === '/api/payments/qris-image' || /^\/api\/payments\/\d+\/(proof|cancel)$/.test(path)) {
    try {
      if (method === 'GET' && path === '/api/payments/config') {
        const items = listPaymentsForUser(db, account.id);
        return sendJson(res, 200, {
          ...publicPaymentConfig(db),
          pending: items.find((item) => item.status === 'pending') ?? null,
          entitlement: accountEntitlement(db, account.id),
        });
      }
      if (method === 'GET' && path === '/api/payments') {
        return sendJson(res, 200, { items: listPaymentsForUser(db, account.id) });
      }
      if (method === 'GET' && path === '/api/payments/qris-image') {
        const config = publicPaymentConfig(db);
        const image = getQrisImage(db);
        if (!config.methods.qris.enabled || !image) {
          throw new HttpError(404, 'QRIS belum tersedia.');
        }
        return sendJson(res, 200, image);
      }
      if (method === 'POST' && path === '/api/payments') {
        const body = await readJsonBody(req);
        const payment = createPayment(db, account.id, {
          planId: body.planId, method: body.method,
        } as never);
        return sendJson(res, 201, { payment });
      }
      const proofMatch = path.match(/^\/api\/payments\/(\d+)\/proof$/);
      if (method === 'POST' && proofMatch) {
        const body = await readJsonBody(req, 1_200_000);
        const before = getPaymentForUser(db, account.id, Number(proofMatch[1]));
        if (!before) throw new HttpError(404, 'Pembayaran tidak ditemukan.');
        const payment = submitPaymentProof(db, account.id, Number(proofMatch[1]), body.imageDataUrl as never);
        if (!before.proof?.submitted) {
          // Beri tahu owner/admin ada bukti masuk (tanpa gambar di notifikasi).
          const admins = db.prepare("SELECT id, username FROM users WHERE role='admin'").all() as { id: number; username: string | null }[];
          for (const admin of admins) {
            if (admin.username) {
              createNotification(db, {
                userId: admin.id, kind: 'security',
                title: 'Bukti pembayaran masuk',
                body: `Invoice ${payment.invoiceId} menunggu verifikasi di dashboard kontrol.`,
              });
            }
          }
        }
        return sendJson(res, 200, { payment });
      }
      const cancelMatch = path.match(/^\/api\/payments\/(\d+)\/cancel$/);
      if (method === 'POST' && cancelMatch) {
        await readJsonBody(req);
        const payment = cancelPayment(db, account.id, Number(cancelMatch[1]));
        return sendJson(res, 200, { payment });
      }
      throw new HttpError(405, `Method ${method} tidak diizinkan untuk ${path}`);
    } catch (err) {
      if (err instanceof PaymentError && err.existing !== undefined) {
        return sendJson(res, err.status, { error: err.message, payment: err.existing });
      }
      paymentFail(err);
    }
  }

  if (
    path === '/api/ctrl/payments' || path === '/api/ctrl/payments/settings' ||
    path === '/api/ctrl/payments/plans' || path === '/api/ctrl/payments/qris-image' ||
    /^\/api\/ctrl\/payments\/(plans\/\d+|\d+\/(proof|review))$/.test(path)
  ) {
    requireCtrlAdmin(account.id);
    try {
      if (method === 'GET' && path === '/api/ctrl/payments') {
        const status = url.searchParams.get('status') ?? undefined;
        const all = listPaymentsForCtrl(db);
        return sendJson(res, 200, {
          settings: getPaymentSettings(db),
          packages: listEntitlementPackages(db),
          plans: listPaymentPlans(db, { activeOnly: false }),
          payments: status ? listPaymentsForCtrl(db, { status } as never) : all,
          totals: {
            pending: all.filter((item) => item.status === 'pending').length,
            approved: all.filter((item) => item.status === 'approved').length,
            rejected: all.filter((item) => item.status === 'rejected').length,
          },
        });
      }
      if (method === 'GET' && path === '/api/ctrl/payments/qris-image') {
        const image = getQrisImage(db);
        if (!image) throw new HttpError(404, 'Gambar QRIS belum diupload.');
        return sendJson(res, 200, image);
      }
      if (method === 'PATCH' && path === '/api/ctrl/payments/settings') {
        const body = await readJsonBody(req, 1_200_000);
        const settings = updatePaymentSettings(db, body as never, account.id);
        return sendJson(res, 200, { settings });
      }
      if (method === 'POST' && path === '/api/ctrl/payments/plans') {
        const body = await readJsonBody(req);
        const plan = createPaymentPlan(db, body as never, account.id);
        return sendJson(res, 201, { plan });
      }
      const planMatch = path.match(/^\/api\/ctrl\/payments\/plans\/(\d+)$/);
      if (planMatch && method === 'PATCH') {
        const body = await readJsonBody(req);
        const plan = updatePaymentPlan(db, Number(planMatch[1]), body as never, account.id);
        return sendJson(res, 200, { plan });
      }
      if (planMatch && method === 'DELETE') {
        const result = deletePaymentPlan(db, Number(planMatch[1]), account.id);
        return sendJson(res, 200, { ok: true, ...result });
      }
      const ctrlProofMatch = path.match(/^\/api\/ctrl\/payments\/(\d+)\/proof$/);
      if (method === 'GET' && ctrlProofMatch) {
        const proof = getPaymentProof(db, Number(ctrlProofMatch[1]));
        if (!proof) throw new HttpError(404, 'Bukti pembayaran tidak ditemukan.');
        return sendJson(res, 200, proof);
      }
      const reviewMatch = path.match(/^\/api\/ctrl\/payments\/(\d+)\/review$/);
      if (method === 'POST' && reviewMatch) {
        const body = await readJsonBody(req);
        const before = listPaymentsForCtrl(db).find((item) => item.id === Number(reviewMatch[1]));
        const payment = reviewPayment(db, Number(reviewMatch[1]), {
          decision: body.decision, note: body.note,
        } as never, account.id);
        if (before?.status === 'pending' && payment.status !== 'pending') {
          createNotification(db, {
            userId: payment.userId, kind: 'security',
            title: payment.status === 'approved' ? 'Pembayaran disetujui' : 'Pembayaran ditolak',
            body: payment.status === 'approved'
              ? `Premium aktif untuk invoice ${payment.invoiceId}.`
              : `Invoice ${payment.invoiceId} ditolak.${payment.reviewNote ? ` Catatan: ${payment.reviewNote}` : ''}`,
          });
        }
        return sendJson(res, 200, {
          payment,
          entitlement: accountEntitlement(db, payment.userId),
        });
      }
      throw new HttpError(405, `Method ${method} tidak diizinkan untuk ${path}`);
    } catch (err) {
      paymentFail(err);
    }
  }

  // POST /api/entitlement/trial-live/activate — selama Live global
  // terkunci: 423 tanpa menulis/membakar trial. Trial yang sudah
  // aktif (ter-seed) dijawab idempoten tanpa memperpanjang.
  if (method === 'POST' && path === '/api/entitlement/trial-live/activate') {
    await readJsonBody(req);
    const result = activateTrialLive(db, account.id);
    if (!result.ok) {
      return sendJson(res, result.status, {
        error: result.error,
        entitlement: result.entitlement,
        trial: result.entitlement.trial,
      });
    }
    return sendJson(res, 200, {
      ok: true,
      alreadyActive: result.alreadyActive,
      entitlement: result.entitlement,
      trial: result.entitlement.trial,
    });
  }

  // PATCH /api/profile {name} — nama tampil saja; username login dan
  // paket tidak diubah lewat endpoint ini.
  if (method === 'PATCH' && path === '/api/profile') {
    const body = await readJsonBody(req);
    const keys = Object.keys(body);
    if (keys.length !== 1 || keys[0] !== 'name' || typeof body.name !== 'string') {
      throw bad('Hanya nama tampil yang bisa diubah.');
    }
    const name = body.name.trim().replace(/\s+/g, ' ');
    if (!name || name.length > 60 || /[\u0000-\u001f\u007f]/.test(name)) {
      throw bad('Nama wajib diisi, maksimal 60 karakter.');
    }
    db.prepare('UPDATE users SET name = ? WHERE id = ?').run(name, account.id);
    audit('profile.update', { name }, account.id);
    const user = getUser(account.id);
    return sendJson(res, 200, { name: user.name, username: user.username ?? account.username });
  }

  // GET /api/profile
  if (method === 'GET' && path === '/api/profile') {
    const user = getUser(account.id);
    const equity = await paperEquity(account.id);
    const credentials = testnetCredentialStatus(db, account.id, allowEnvCredentials(account));
    return sendJson(res, 200, {
      name: user.name,
      username: user.username ?? account.username,
      tier: accountTier(db, account.id).label,
      tierInfo: accountTier(db, account.id),
      entitlement: accountEntitlement(db, account.id),
      balanceIdr: equity.balanceIdr,
      contributedIdr: equity.contributedIdr,
      balanceTs: equity.ts,
      exchangeConnected: credentials.configured,
      exchangeCredentials: credentials,
      mode: mode(account),
      settings: readSettings(account.id),
      security: {
        consent: accountConsent(db, account.id),
        totp: totpStatus(db, account.id),
        recoveryCodesRemaining: recoveryCodesRemaining(db, account.id),
      },
      notifications: {
        unread: listNotifications(db, account.id, 1).unread,
        preferences: notificationPreferences(db, account.id),
        push: pushStatus(db, account.id),
      },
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
    if (result.ok && resolved.source === 'settings') {
      markCredentialsVerified(db, account.id, 'testnet');
    }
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
      if (key !== 'notifications' && key !== 'avatarDataUrl') throw bad(`Field settings tidak dikenal: ${key}`);
    }
    if ('notifications' in body) {
      if (typeof body.notifications !== 'boolean') throw bad('notifications harus boolean');
      updates.push(['notifications', String(body.notifications)]);
    }
    if ('avatarDataUrl' in body) {
      const v = body.avatarDataUrl;
      if (v === null) {
        const old = getSetting(account.id, 'avatarDataUrl');
        if (old.startsWith('stored:')) deleteImage(db, old.slice('stored:'.length));
        updates.push(['avatarDataUrl', '']);
      } else {
        let image;
        try {
          image = validateAndSanitizeImageDataUrl(v, {
            label: 'Foto profil', maxBytes: 512 * 1024, minDimension: 32, maxDimension: 1024,
          });
        } catch (err) {
          throw bad(err instanceof Error ? err.message : 'Foto profil tidak valid');
        }
        const old = getSetting(account.id, 'avatarDataUrl');
        const path = putImage(db, {
          kind: 'avatar', ownerUserId: account.id, dataUrl: image.dataUrl,
          mime: image.mime, width: image.width, height: image.height,
          bytes: image.bytes, sha256: image.sha256,
        });
        if (old.startsWith('stored:') && old !== `stored:${path}`) {
          deleteImage(db, old.slice('stored:'.length));
        }
        updates.push(['avatarDataUrl', `stored:${path}`]);
      }
    }
    if (updates.length === 0) throw bad('Tidak ada field valid untuk diubah');
    for (const [key, value] of updates) setSetting(account.id, key, value);
    const settings = readSettings(account.id);
    audit('settings.update', { notifications: settings.notifications, avatarChanged: 'avatarDataUrl' in body }, account.id);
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
    if (body.enabled) {
      createNotification(db, {
        userId: account.id, kind: 'stop',
        title: 'Stop global aktif',
        body: 'Tick otomatis beku untuk akun ini: entry dan exit otomatis (TP/SL/trailing) tidak jalan. Tombol ini tidak menutup posisi terbuka; order Testnet yang sudah terkirim tetap dapat direkonsiliasi. Stop Darurat dan tutup manual per bot tetap bisa tanpa menjalankan semua bot, dan tutup manual tidak mengunci bot. Tekan Jalankan Semua Bot di halaman Bot untuk mengizinkan tick berikutnya.',
      });
    }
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

  // GET /api/ops/status — status sistem khusus dashboard platform
  // /ctrl: heartbeat worker/cron + alert operasional. Pengguna biasa
  // ditolak di server, bukan hanya disembunyikan di UI.
  if (method === 'GET' && path === '/api/ops/status') {
    requireCtrlAdmin(account.id);
    return sendJson(res, 200, getOpsStatus(db, account.id));
  }

  // POST /api/backtest — backtest + walk-forward dari candle
  // historis mainnet read-only/testnet (publik, tanpa key) memakai strategi/
  // fee/spread/slippage yang sama dengan engine. Hanya ringkasan
  // evaluasi edge yang disimpan, live tetap dikunci.
  if (method === 'POST' && path === '/api/backtest') {
    const body = await readJsonBody(req);
    const pair = typeof body.pair === 'string' ? body.pair.trim().toUpperCase() : '';
    if (!/^[A-Z0-9]{2,15}\/USDT$/.test(pair)) {
      throw bad('pair harus format ASET/USDT, mis. BTC/USDT');
    }
    const strategy = body.strategy as string;
    if (!['scalping', 'dca', 'grid'].includes(strategy)) {
      throw bad('strategy harus scalping, dca, atau grid');
    }
    const risk = (body.risk ?? 'sedang') as string;
    if (!['rendah', 'sedang', 'tinggi'].includes(risk)) {
      throw bad('risk harus rendah, sedang, atau tinggi');
    }
    const interval = (body.interval ?? '1m') as string; // default basis entry live
    if (!['1m', '5m', '15m', '1h', '4h', '1d'].includes(interval)) {
      throw bad('interval harus 1m, 5m, 15m, 1h, 4h, atau 1d');
    }
    const capitalIdr = Number(body.capitalIdr ?? 10_000_000);
    if (!Number.isFinite(capitalIdr) || capitalIdr < 100_000 || capitalIdr > 1_000_000_000_000) {
      throw bad('capitalIdr harus antara Rp100.000 dan Rp1 triliun');
    }
    if ('walkForward' in body && typeof body.walkForward !== 'boolean') {
      throw bad('walkForward harus boolean');
    }
    const requestedSource = (body.source ?? 'mainnet') as string;
    if (!['mainnet', 'testnet'].includes(requestedSource)) throw bad('source harus mainnet atau testnet');
    const entitlement = accountEntitlement(db, account.id);
    const premium = isPremium(entitlement);
    // Gratis: backtest dasar limit <=500, walk-forward Premium.
    // Minta walkForward:true sebagai Gratis = 403; tanpa flag hasil
    // dasar + walkForward null + walkForwardLocked true.
    if (!premium && body.walkForward === true) {
      return sendFeatureLocked(res, entitlement, 'backtestAdvanced');
    }
    const limit = Math.min(
      premium ? 2000 : 500,
      Math.max(100, Math.floor(Number(body.limit) || 500)),
    );
    const folds = Math.min(8, Math.max(2, Math.floor(Number(body.folds) || 4)));
    const takeProfitPct = body.takeProfitPct === undefined ? undefined : Number(body.takeProfitPct);
    const stopLossPct = body.stopLossPct === undefined ? undefined : Number(body.stopLossPct);
    if (
      (takeProfitPct !== undefined && !(takeProfitPct > 0 && takeProfitPct <= 100)) ||
      (stopLossPct !== undefined && !(stopLossPct > 0 && stopLossPct <= 100))
    ) {
      throw bad('takeProfitPct/stopLossPct harus > 0 dan <= 100');
    }
    if (takeProfitPct !== undefined || stopLossPct !== undefined) {
      const defaults = strategyExitLevels(strategy as StrategyKind, risk);
      validTpSlPair(takeProfitPct ?? defaults.takeProfitPct, stopLossPct ?? defaults.stopLossPct);
    }
    const fetchCandles = async (source: MarketDataSource) => source === 'mainnet'
      ? getMainnetHistoricalKlines(pair, interval, limit)
      : getHistoricalKlines(pair, interval, limit);
    let dataSource: MarketDataSource = requestedSource as MarketDataSource;
    let fallbackReason: string | null = null;
    const [firstKlines, fx] = await Promise.all([fetchCandles(dataSource), getUsdIdrRate()]);
    let klines = firstKlines;
    if (dataSource === 'mainnet' && klines.candles.length < 50) {
      fallbackReason = ('reason' in klines ? klines.reason : null) ?? 'Data mainnet belum cukup.';
      dataSource = 'testnet';
      klines = await fetchCandles('testnet');
    }
    if (klines.candles.length < 50) {
      throw new HttpError(
        502,
        ('error' in klines && klines.error)
          ? `Candle historis ${pair} tidak bisa diambil: ${klines.error.message}`
          : `Candle historis ${pair} di Binance ${dataSource === 'mainnet' ? 'Mainnet' : 'Testnet'} hanya ${klines.candles.length}, belum cukup untuk backtest (min 50).`,
      );
    }
    if (!fx) {
      throw new HttpError(502, 'Kurs USD/IDR tidak tersedia, backtest ditunda (tanpa kurs karangan).');
    }
    const config = {
      strategy: strategy as StrategyKind, risk, capitalIdr,
      usdIdrRate: fx.rate, takeProfitPct, stopLossPct, interval,
    };
    const result = runBacktest(klines.candles, config);
    const walkForward = premium && body.walkForward !== false
      ? runWalkForward(klines.candles, config, folds)
      : null;
    const edge = evaluateEdge({ ...result, walkForward, interval }, edgeGateConfigFromEnv());
    const edgeSummary = saveEdgeEvaluation(db, account.id, {
      pair, strategy, risk, interval, source: dataSource,
      status: edge.status, reasons: edge.reasons, metrics: edge.metrics,
      backtest: {
        closedTrades: walkForward?.outOfSample.closedTrades ?? result.closedTrades,
        netPnlIdr: walkForward?.outOfSample.netPnlIdr ?? result.realizedPnlIdr,
        maxDrawdownPct: walkForward?.outOfSample.maxDrawdownPct ?? result.maxDrawdownPct,
        capitalIdr,
      },
      from: result.from, to: result.to,
    });
    const { closedPnlIdr: _closedPnlIdr, ...publicResult } = result;
    return sendJson(res, 200, {
      pair, strategy, risk, interval,
      source: dataSource === 'mainnet' ? 'binance-mainnet' : 'binance-testnet',
      requestedSource, dataSource, fallbackReason,
      sourceLabel: dataSource === 'mainnet'
        ? 'Data pasar asli Binance mainnet (read-only)'
        : 'Data testnet, bukan pasar asli',
      range: { from: result.from, to: result.to },
      edge, edgeSummary,
      usdIdrRate: fx.rate,
      ...publicResult,
      walkForward,
      walkForwardLocked: !premium,
      entitlement,
      featureLock: premium ? null : {
        feature: 'backtestAdvanced',
        allowed: false,
        reason: entitlement.features.backtestAdvanced.reason,
        locked: ['walkForward'],
      },
      assumptions: [
        dataSource === 'mainnet'
          ? 'Candle historis Binance mainnet read-only (pasar asli, tanpa order Live); hasil masa lalu bukan janji hasil berikutnya.'
          : 'Candle historis Binance Spot Testnet (data testnet, bukan pasar asli); hasil masa lalu bukan janji hasil berikutnya.',
        'Strategi, fee taker 0,10%, spread, dan slippage sama dengan engine paper: TP target bersih setelah biaya keluar, SL jarak kotor protektif, sizing target kerugian, cooldown waktu (60 dtk/5 mnt/15 mnt setelah SL), tranche grid/DCA nyata.',
        `Timescale: ${result.timescale.label}. Indikator momentum8/SMA5/20/RSI14/vol14 dihitung per candle ${interval}; volatilitas candle dipisah dari aproksimasi volatilitas tick ±2 detik untuk biaya eksekusi.`,
        `TP/SL beku seluruh run: TP bersih ${result.takeProfitPct}% / SL kotor ${result.stopLossPct}% (${result.tpSlSource === 'parameter' ? 'parameter eksplisit, persis nilai bot bila diisi dari bot' : 'profil dasar strategi+risiko'}); entry threshold ${result.entryThresholdPct}% dan grid band ${result.gridBandPct}% juga beku, tidak berubah mengikuti volatilitas candle.`,
        'Hanya harga close candle yang dievaluasi; sentuhan TP/SL intrabar high/low tidak disimulasikan. Exit live dikawal tiap tick ±2 detik, jadi hasil backtest bisa berbeda dari live di dalam candle. Gap candle >1 interval me-reset riwayat indikator.',
        'Kurs USD/IDR dianggap konstan selama periode; risiko portofolio multi-bot tidak ikut (satu bot).',
        ...(walkForward ? [walkForward.note] : []),
      ],
    });
  }

  if (isKnownApiPath(path) || botMatch || marketMatch) {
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
  const localDb = new DatabaseSync(DB_PATH);
  fallbackDb = localDb;
  initDb(localDb);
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

/**
 * Catat kejadian operasional ke snapshot TERBARU (best-effort,
 * dibatasi waktu): dipakai saat snapshot hasil handler tidak bisa
 * disimpan (konflik final / cron gagal) supaya alert tetap muncul
 * tanpa menimpa state yang lebih baru.
 */
async function recordOpsEventInSnapshot(
  cfg: ReturnType<typeof supabaseConfig>,
  event: Parameters<typeof recordOpsEvent>[1],
): Promise<void> {
  if (!cfg) return;
  const work = (async () => {
    const { data: snapshot, version } = await loadSnapshotVersioned(cfg);
    const memoryDb = new DatabaseSync(':memory:');
    try {
      withDbContext(memoryDb, () => initDb(memoryDb, snapshot));
      recordOpsEvent(memoryDb, event);
      await saveSnapshotConditional(cfg, serializeDb(memoryDb), version);
    } finally {
      memoryDb.close();
    }
  })();
  await Promise.race([
    work.catch(() => undefined),
    new Promise((r) => setTimeout(r, 2_000)),
  ]);
}

/**
 * Gabungkan catatan unknown/failed order eksternal ke snapshot
 * TERBARU bila simpan akhir handler konflik: intent pending sudah
 * terpersist sebelum Binance, jadi status+audit-nya tidak boleh
 * ikut terbuang bersama snapshot handler. Retry terbatas bersyarat
 * versi, tanpa menimpa perubahan lain dan tanpa order ulang.
 */
async function mergeExternalOutcomesIntoLatestSnapshot(
  cfg: NonNullable<ReturnType<typeof supabaseConfig>>,
): Promise<void> {
  const outcomes = externalOrderState().outcomes;
  if (outcomes.length === 0) return;
  for (let i = 0; i < 3; i++) {
    try {
      const latest = await loadSnapshotVersioned(cfg);
      const freshDb = new DatabaseSync(':memory:');
      try {
        withDbContext(freshDb, () => initDb(freshDb, latest.data));
        mergeExternalOrderOutcomes(freshDb, outcomes);
        const serialized = serializeDb(freshDb);
        const saved = await saveSnapshotConditionalVersioned(cfg, serialized, latest.version);
        if (saved) {
          snapshotCache = { version: saved, data: serialized };
          return;
        }
      } finally {
        freshDb.close();
      }
    } catch {
      return; /* best-effort: intent pending tetap direkonsiliasi */
    }
  }
}

/**
 * Apakah request ini harus menyimpan snapshot hasil handler?
 * Selain mutasi non-GET: cron tick (GET Vercel), snapshot pertama,
 * ekspor GET (menulis audit log — tanpa simpan, audit ekspor hilang
 * di deploy), dan snapshot lama yang baru dimigrasi initDb (tabel/
 * penanda tahap baru belum ada di snapshot tersimpan; tanpa simpan,
 * migrasi berulang tiap GET dan tidak pernah menetap).
 */
export function requestMutatesSnapshot(
  method: string,
  pathname: string,
  snapshot: Record<string, Record<string, unknown>[]> | null,
): boolean {
  if (snapshot === null) return true;
  if (pathname === '/api/cron/tick') return true;
  if (method !== 'GET') return true;
  if (pathname === '/api/account/export' || pathname === '/api/transactions/export') return true;
  if (SNAPSHOT_TABLES.some((table) => !(table in snapshot))) return true;
  // Snapshot lama sebelum kolom paket/trial/environment: GET pertama
  // menyimpan hasil migrasi initDb agar kolom baru menetap.
  const rowsMissing = (table: string, cols: string[]): boolean =>
    (Array.isArray(snapshot[table]) ? snapshot[table] : []).some(
      (row) => cols.some((col) => !(col in row)),
    );
  if (
    rowsMissing('users', [
      'trial_live_started_at', 'trial_live_expires_at',
      'trial_live_reset_at', 'trial_live_reset_count', 'tier_expires_at',
    ]) ||
    rowsMissing('bots', ['environment']) ||
    rowsMissing('exchange_credentials', ['last_verified_at'])
  ) return true;
  const settings = Array.isArray(snapshot.settings) ? snapshot.settings : [];
  const hasMarker = settings.some(
    (row) => Number(row.user_id) === 0 && row.key === LEGACY_INITIALIZED_KEY,
  );
  const hasNobi = (Array.isArray(snapshot.users) ? snapshot.users : []).some(
    (row) => typeof row.username === 'string' && row.username.toLowerCase() === 'nobi',
  );
  return hasNobi && !hasMarker;
}

/**
 * Cache snapshot instance hangat: polling 1 detik tidak mengunduh
 * ulang snapshot MB-an dari Supabase bila versinya belum berubah —
 * cukup cek updated_at (payload kecil). Cache hanya dipakai bila
 * versi cocok persis, jadi tidak pernah menyajikan state basi;
 * simpan sukses memperbarui cache, konflik mengosongkannya.
 */
let snapshotCache: { version: string; data: Snapshot } | null = null;

async function loadSnapshotCached(
  cfg: NonNullable<ReturnType<typeof supabaseConfig>>,
): Promise<{ data: Snapshot | null; version: string | null }> {
  if (snapshotCache) {
    const version = await loadSnapshotVersion(cfg);
    if (version !== null && version === snapshotCache.version) {
      return { data: snapshotCache.data, version };
    }
    snapshotCache = null;
  }
  const loaded = await loadSnapshotVersioned(cfg);
  if (loaded.data && loaded.version) {
    snapshotCache = { version: loaded.version, data: loaded.data };
  }
  return loaded;
}

export async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  // Satu konteks DB + persister per request: tick dan polling yang
  // berjalan bersamaan di instance yang sama tidak saling menimpa.
  return dbContext.run({ current: null }, () =>
    runWithSnapshotPersisterContext(() => handleRequestInternal(req, res)),
  );
}

async function handleRequestInternal(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  try {
    const cfg = supabaseConfig();
    if (cfg) {
      const method = req.method ?? 'GET';
      const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
      // Jalur cepat publik tanpa sesi: health/auth-me tidak butuh
      // snapshot sama sekali (mode deploy = auth wajib, belum login).
      // Tanpa ini health memuat+menghidrasi snapshot penuh dan bisa
      // 2–10 detik / 500 timeout padahal hanya cek hidup.
      if (
        method === 'GET' &&
        (pathname === '/api/health' || pathname === '/api/auth/me') &&
        !sessionTokenFromCookie(req.headers.cookie)
      ) {
        if (pathname === '/api/health') {
          return sendJson(res, 200, { ok: true });
        }
        return sendJson(res, 200, {
          authenticated: false, authRequired: true, username: null, consent: null,
        });
      }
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
      // Endpoint penutupan manual/Stop Darurat juga bisa mengirim
      // order eksternal: begitu order dicoba (intent pending sudah
      // terpersist sebelum Binance), handler TIDAK diulang saat
      // simpan akhir konflik — hasil order direkonsiliasi lewat
      // origClientOrderId, bukan POST kedua. Pengulangan hanya aman
      // sebelum order eksternal dicoba.
      const maxAttempts = isTickPath ? 1 : 8;

      for (let attempt = 1; ; attempt++) {
        const loaded = await loadSnapshotCached(cfg);
        const snapshot = loaded.data;
        let version = loaded.version;
        const memoryDb = new DatabaseSync(':memory:');
        try {
          initDb(memoryDb, snapshot);
          await loadStoredImages(cfg, memoryDb);
          const imageRefsBefore = referencedImagePaths(memoryDb).sort().join('|');
          // Backtest POST menyimpan ringkasan evaluasi edge saja.
          const mutates = requestMutatesSnapshot(method, pathname, snapshot);
          const replay = Readable.from(
            rawBody.length ? [rawBody] : [],
          ) as unknown as IncomingMessage;
          replay.method = req.method;
          replay.url = req.url;
          replay.headers = req.headers;
          const { res: capturedRes, captured } = captureResponse();
          let handlerError: unknown = null;
          // Engine menyimpan niat order pending sebelum Binance;
          // konflik di titik itu membatalkan order sebelum terkirim.
          setSnapshotPersister(async (db) => {
            await uploadStoredImages(cfg, db);
            const serialized = serializeDb(db);
            const newVersion = await saveSnapshotConditionalVersioned(cfg, serialized, version);
            if (!newVersion) { snapshotCache = null; return false; }
            version = newVersion;
            snapshotCache = { version: newVersion, data: serialized };
            return true;
          });
          try {
            await handle(replay, capturedRes);
          } catch (err) {
            handlerError = err;
          } finally {
            setSnapshotPersister(null);
          }
          // Simpan mutasi sukses, percobaan login/daftar gagal
          // (attempt/audit), dan handler yang sudah mencoba order
          // eksternal walau berakhir error (unknown/failed): catatan
          // unknown/audit + intent-nya wajib persist, bukan terbuang.
          // Error lain (mis. tick 401 setelah logout) tidak boleh
          // menyimpan snapshot basi menimpa sesi baru.
          const externalAttempted = externalOrderState().attempted;
          const shouldSave =
            mutates &&
            (handlerError === null ||
              externalAttempted ||
              pathname === '/api/auth/login' ||
              pathname === '/api/auth/register' ||
              pathname === '/api/auth/reset-password');
          if (shouldSave) {
            // Gambar: unggah aditif (content-addressed, tanpa hapus/
            // timpa) sebelum snapshot; pangkas yatim hanya setelah
            // snapshot sukses + grace, agar gambar snapshot pemenang
            // tidak terhapus penulis yang konflik.
            await uploadStoredImages(cfg, memoryDb);
            const serialized = serializeDb(memoryDb);
            const newVersion = await saveSnapshotConditionalVersioned(
              cfg,
              serialized,
              version,
            );
            if (newVersion) {
              snapshotCache = { version: newVersion, data: serialized };
              // Pangkas yatim hanya bila referensi gambar berubah di
              // request ini (bukan tiap mutasi: hemat unduhan daftar).
              if (referencedImagePaths(memoryDb).sort().join('|') !== imageRefsBefore) {
                await pruneStoredImages(cfg, memoryDb).catch(() => undefined);
              }
            } else {
              snapshotCache = null;
            }
            if (!newVersion) {
              if (externalAttempted) {
                // Order eksternal sudah dicoba: JANGAN ulang handler
                // (bisa POST kedua). Intent pending terpersist
                // sebelum Binance; gabungkan catatan unknown/audit
                // ke snapshot terbaru, lalu laporkan jujur bahwa
                // hasilnya direkonsiliasi, bukan dianggap gagal total.
                await mergeExternalOutcomesIntoLatestSnapshot(cfg);
                await recordOpsEventInSnapshot(cfg, {
                  kind: 'snapshot_conflict', severity: 'warning', source: pathname,
                  message: `Simpan akhir ${pathname} konflik setelah order eksternal dicoba; handler tidak diulang, intent pending direkonsiliasi.`,
                  dedupeKey: `snapshot_conflict:${pathname}`,
                });
                if (isTickPath) {
                  flushResponse(res, {
                    status: 200,
                    headers: { 'Content-Type': 'application/json; charset=utf-8' },
                    body: JSON.stringify({ ok: true, skipped: true, reason: 'conflict' }),
                  });
                  return;
                }
                if (handlerError) throw handlerError;
                throw new HttpError(
                  409,
                  'Order penutupan sudah dikirim ke Binance Testnet tetapi penyimpanan akhir berubah bersamaan. Order tidak diulang; statusnya direkonsiliasi otomatis. Periksa status terakhir sebentar lagi sebelum mencoba lagi.',
                );
              }
              if (attempt < maxAttempts) {
                await new Promise((r) =>
                  setTimeout(r, 40 * attempt + Math.random() * 60),
                );
                continue;
              }
              if (pathname === '/api/auth/login' || pathname === '/api/auth/register' || pathname === '/api/auth/reset-password') {
                // Login/daftar gagal wajib tetap tercatat walau
                // snapshot handler konflik final: tulis attempt ke
                // snapshot terbaru (retry terbatas), tanpa menimpa.
                try {
                  const parsed = JSON.parse(rawBody.toString('utf8')) as { username?: unknown };
                  const ipHash = clientIpHash(req.headers, req.socket?.remoteAddress);
                  for (let i = 0; i < 3; i++) {
                    const latest = await loadSnapshotVersioned(cfg);
                    const freshDb = new DatabaseSync(':memory:');
                    try {
                      withDbContext(freshDb, () => initDb(freshDb, latest.data));
                      if (pathname === '/api/auth/register') recordRegisterAttempt(freshDb, ipHash, parsed.username);
                      else recordFailedLogin(freshDb, ipHash, parsed.username);
                      const saved = await saveSnapshotConditionalVersioned(cfg, serializeDb(freshDb), latest.version);
                      if (saved) break;
                    } finally { freshDb.close(); }
                  }
                } catch { /* best-effort, respons konflik tetap dikirim */ }
              }
              await recordOpsEventInSnapshot(cfg, {
                kind: 'snapshot_conflict', severity: 'warning', source: pathname,
                message: `Simpan snapshot ${pathname} konflik dengan perubahan bersamaan; state baru tidak ditimpa.`,
                dedupeKey: `snapshot_conflict:${pathname}`,
              });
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
          if (handlerError) {
            // Cron gagal (secret salah/engine error): catat alert ke
            // snapshot terbaru, snapshot handler yang gagal dibuang.
            if (pathname === '/api/cron/tick') {
              await recordOpsEventInSnapshot(cfg, {
                kind: 'cron_failed', severity: 'critical', source: 'cron',
                message: `Cron tick gagal: ${handlerError instanceof Error ? handlerError.message.slice(0, 200) : 'error'}`,
                dedupeKey: 'cron_failed',
              });
            }
            throw handlerError;
          }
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
      if (!res.headersSent) {
        sendJson(res, err.status, {
          error: err.message,
          ...(err.code ? { code: err.code } : {}),
        });
      }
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
