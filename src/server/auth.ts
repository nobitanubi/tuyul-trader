// Akun multi-pengguna Tuyul Trader (server-only).
//
// Akun = baris `users` dengan username unik (case-insensitive) +
// password_hash scrypt. Data paper/bot/transaksi/settings/kredensial
// terikat ke users.id, jadi isolasi antar akun mengikuti foreign key
// yang sudah ada. Kata sandi plaintext tidak pernah disimpan.
//
// Migrasi akun lama: login kata-sandi-saja lama (hash di auth_user)
// menjadi akun username "nobi" dengan hash yang sama; auth_user
// dipertahankan sebagai cermin legacy khusus nobi supaya snapshot
// lama tetap bisa dibaca. Sesi: token acak di cookie httpOnly, DB
// hanya menyimpan hash SHA-256 token + user_id pemilik sesi.
// Percobaan login/daftar dibatasi per IP (hash IP, bukan IP mentah).

import {
  createHash,
  createHmac,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { decryptSecret, encryptSecret } from "../shared/credentials.js";
import {
  accountEntitlement,
  environmentQuotaError,
  maxBotsPerAccount,
  TIER_LIMITS,
  type BotEnvironment,
} from "./entitlement.js";

// Paket/trial/feature-lock: satu sumber di entitlement.ts; re-export
// nama lama agar pemanggil existing tidak berubah.
export {
  accountEntitlement,
  activateTrialLive,
  ensureEntitlementSchema,
  entryGateBlock,
  environmentQuotaError,
  isPremium,
  liveGlobalEnabled,
  maxBotsPerAccount,
  normalizeBotEnvironment,
  normalizeTier,
  tierLabel,
  TIER_LIMITS,
  type AccountEntitlement,
  type BotEnvironment,
  type EngineSource,
  type TierKey,
} from "./entitlement.js";

export const SESSION_COOKIE = "tuyul_session";
export const LEGACY_USERNAME = "nobi";
/** Saldo paper awal akun baru: simulasi bersih, tanpa bot/transaksi contoh. */
export const NEW_ACCOUNT_BALANCE_IDR = 10_000_000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Versi Syarat/Privasi/disclaimer yang berlaku; naikkan bila teks berubah. */
export const TERMS_VERSION = "2026-12-10-v1";
/** Kuota anti-abuse (bisa diatur operator lewat env). */
export const MAX_SESSIONS_PER_ACCOUNT = 10;
export const RECOVERY_CODE_COUNT = 8;
/** Admin hanya dari env, atau akun legacy pemilik nobi bila env kosong. */
export function adminUsernames(): string[] {
  const configured = (process.env.TUYUL_ADMIN_USERNAMES ?? '').split(',').map((v) => v.trim().toLowerCase()).filter(Boolean);
  return configured.length ? configured : [LEGACY_USERNAME];
}
export function isAdminUsername(username: string): boolean {
  return adminUsernames().includes(username.trim().toLowerCase());
}

/** Seed role admin dari env HANYA untuk akun yang sudah terdaftar. */
export function seedAdminRoles(db: DatabaseSync): void {
  ensureAccountColumns(db);
  const cols = tableColumns(db, "users");
  if (!cols.has("role") || !cols.has("username")) return;
  const update = db.prepare(
    "UPDATE users SET role='admin' WHERE lower(username)=? AND password_hash IS NOT NULL",
  );
  for (const username of adminUsernames()) update.run(username);
}

export function isAdminAccount(db: DatabaseSync, accountId: number): boolean {
  ensureAccountColumns(db);
  const row = db.prepare("SELECT role FROM users WHERE id=?").get(accountId) as
    { role: string | null } | undefined;
  return row?.role === "admin";
}

/**
 * Penanda akun legacy sudah pernah diinisialisasi/migrasi. Disimpan di
 * settings user_id=0 supaya TIDAK ikut terhapus saat akun nobi dihapus:
 * tanpa penanda ini, initDb berikutnya akan menamai ulang pengguna
 * tertua menjadi "nobi" (mengambil alih admin + fallback key env) atau
 * men-seed ulang nobi dengan kata sandi env (akun bangkit lagi).
 */
export const LEGACY_INITIALIZED_KEY = "legacyInitializedV1";
export function legacyInitialized(db: DatabaseSync): boolean {
  try {
    const row = db
      .prepare("SELECT value FROM settings WHERE user_id = 0 AND key = ?")
      .get(LEGACY_INITIALIZED_KEY) as { value: string } | undefined;
    return row?.value === "true";
  } catch {
    return false; // tabel settings belum ada (DB sangat lama)
  }
}
export function markLegacyInitialized(db: DatabaseSync): void {
  try {
    db.prepare(
      `INSERT INTO settings (user_id, key, value) VALUES (0, ?, 'true')
       ON CONFLICT(user_id, key) DO UPDATE SET value = 'true'`,
    ).run(LEGACY_INITIALIZED_KEY);
  } catch { /* tabel settings belum ada; initDb membuatkannya lebih dulu */ }
}
/**
 * Tier kompatibilitas lama (key/label/grantedAt + maxBots Gratis 5 /
 * Premium 20) diturunkan dari accountEntitlement — satu sumber yang
 * sama dengan kuota per environment, trial, dan feature-lock.
 */
export function accountTier(db: DatabaseSync, accountId: number) {
  ensureAccountColumns(db);
  const entitlement = accountEntitlement(db, accountId);
  const { key, label, grantedAt, expiresAt } = entitlement.tier;
  const used = entitlement.quotas.testnet.used + entitlement.quotas.live.used;
  const pkg = entitlement.packages.find((x) => x.key === key);
  const maxBots = Math.min(Math.max(pkg?.testnetQuota ?? TIER_LIMITS[key], pkg?.liveQuota ?? 0), maxBotsPerAccount());
  return {
    key, label, maxBots, usedBots: used,
    remainingBots: Math.max(0, maxBots - used), grantedAt, expiresAt,
    quotas: entitlement.quotas, entitlement,
  };
}
export function normalizeLegacyTiers(db: DatabaseSync): void {
  ensureAccountColumns(db);
  db.prepare("UPDATE users SET tier = 'Gratis' WHERE lower(tier) IN ('premium','paper') AND tier_granted_at IS NULL").run();
}
export function maxAccounts(): number {
  const raw = Number(process.env.TUYUL_MAX_ACCOUNTS);
  return Number.isInteger(raw) && raw >= 1 && raw <= 100_000 ? raw : 500;
}
const MAX_FAILED = 5;
const MAX_REGISTER_ATTEMPTS = 10;
const WINDOW_MS = 15 * 60 * 1000;
const LOCK_MS = 15 * 60 * 1000;

/** Mode deploy publik: Supabase terkonfigurasi atau jalan di Vercel. */
export function isDeployMode(): boolean {
  return Boolean(
    process.env.SUPABASE_URL?.trim() ||
      process.env.VERCEL ||
      process.env.TUYUL_DEPLOY === "1",
  );
}

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  return new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
      (c) => c.name,
    ),
  );
}

export function ensureAuthTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS auth_user (
      id            INTEGER PRIMARY KEY CHECK (id = 1),
      password_hash TEXT NOT NULL,
      created_at    TEXT NOT NULL,
      updated_at    TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id    INTEGER,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS login_attempts (
      ip_hash      TEXT PRIMARY KEY,
      failed_count INTEGER NOT NULL DEFAULT 0,
      window_start TEXT NOT NULL,
      locked_until TEXT
    );
    CREATE TABLE IF NOT EXISTS register_attempts (
      ip_hash      TEXT PRIMARY KEY,
      failed_count INTEGER NOT NULL DEFAULT 0,
      window_start TEXT NOT NULL,
      locked_until TEXT
    );
    CREATE TABLE IF NOT EXISTS recovery_codes (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    INTEGER NOT NULL,
      code_hash  TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      used_at    TEXT
    );
    CREATE TABLE IF NOT EXISTS login_history (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    INTEGER NOT NULL,
      event      TEXT NOT NULL,
      ip_hash    TEXT,
      user_agent TEXT,
      created_at TEXT NOT NULL
    );
  `);
  // DB lokal lama: sessions belum punya user_id/metadata perangkat.
  const sessionCols = tableColumns(db, "sessions");
  if (!sessionCols.has("user_id")) {
    db.exec("ALTER TABLE sessions ADD COLUMN user_id INTEGER");
  }
  if (!sessionCols.has("user_agent")) {
    db.exec("ALTER TABLE sessions ADD COLUMN user_agent TEXT");
  }
  if (!sessionCols.has("ip_hash")) {
    db.exec("ALTER TABLE sessions ADD COLUMN ip_hash TEXT");
  }
  if (!sessionCols.has("last_seen_at")) {
    db.exec("ALTER TABLE sessions ADD COLUMN last_seen_at TEXT");
  }
}

/** Tambah kolom akun ke users bila DB lama belum punya (idempoten). */
export function ensureAccountColumns(db: DatabaseSync): void {
  const cols = tableColumns(db, "users");
  if (cols.size === 0) return; // users dibuat createSchema di server
  if (!cols.has("username")) db.exec("ALTER TABLE users ADD COLUMN username TEXT");
  if (!cols.has("role")) db.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user'");
  if (!cols.has("password_hash")) {
    db.exec("ALTER TABLE users ADD COLUMN password_hash TEXT");
  }
  // Persetujuan Syarat/Privasi + TOTP (secret terenkripsi master key).
  if (!cols.has("terms_version")) db.exec("ALTER TABLE users ADD COLUMN terms_version TEXT");
  if (!cols.has("terms_accepted_at")) {
    db.exec("ALTER TABLE users ADD COLUMN terms_accepted_at TEXT");
  }
  if (!cols.has("totp_secret_enc")) {
    db.exec("ALTER TABLE users ADD COLUMN totp_secret_enc TEXT");
  }
  if (!cols.has("totp_pending_enc")) {
    db.exec("ALTER TABLE users ADD COLUMN totp_pending_enc TEXT");
  }
  if (!cols.has("totp_enabled_at")) {
    db.exec("ALTER TABLE users ADD COLUMN totp_enabled_at TEXT");
  }
  if (!cols.has("tier_granted_at")) db.exec("ALTER TABLE users ADD COLUMN tier_granted_at TEXT");
  if (!cols.has("totp_last_counter")) {
    db.exec("ALTER TABLE users ADD COLUMN totp_last_counter INTEGER NOT NULL DEFAULT 0");
  }
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_lower
       ON users (lower(username)) WHERE username IS NOT NULL`,
  );
}

// ------------------------------------------------------------------ akun

export interface Account {
  id: number;
  username: string;
  name: string;
}

interface AccountRow {
  id: number;
  username: string | null;
  name: string;
  password_hash: string | null;
}

const toAccount = (row: AccountRow): Account => ({
  id: row.id,
  username: row.username ?? row.name,
  name: row.name,
});

export function normalizeUsername(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/** Validasi username; mengembalikan pesan error Bahasa Indonesia atau null. */
export function usernameError(username: string): string | null {
  if (!username) return "Username wajib diisi.";
  if (username.length < 3 || username.length > 30) {
    return "Username harus 3–30 karakter.";
  }
  if (!/^[a-z0-9][a-z0-9_.-]*$/.test(username)) {
    return "Username hanya boleh huruf kecil, angka, titik, strip, dan garis bawah, diawali huruf/angka.";
  }
  return null;
}

export function passwordError(password: unknown): string | null {
  if (typeof password !== "string" || password.length < 8) {
    return "Kata sandi minimal 8 karakter.";
  }
  if (password.length > 200) return "Kata sandi terlalu panjang.";
  return null;
}

function accountRowByUsername(
  db: DatabaseSync,
  username: string,
): AccountRow | undefined {
  return db
    .prepare(
      "SELECT id, username, name, password_hash FROM users WHERE lower(username) = ?",
    )
    .get(username) as AccountRow | undefined;
}

export function findAccountByUsername(
  db: DatabaseSync,
  username: string,
): Account | null {
  const row = accountRowByUsername(db, normalizeUsername(username));
  return row ? toAccount(row) : null;
}

export function getAccountById(db: DatabaseSync, id: number): Account | null {
  const row = db
    .prepare("SELECT id, username, name, password_hash FROM users WHERE id = ?")
    .get(id) as AccountRow | undefined;
  return row ? toAccount(row) : null;
}

/** Akun legacy/demo: username nobi, atau user paling awal bila belum ada. */
export function legacyAccount(db: DatabaseSync): Account | null {
  const row =
    accountRowByUsername(db, LEGACY_USERNAME) ??
    (db
      .prepare(
        "SELECT id, username, name, password_hash FROM users ORDER BY id LIMIT 1",
      )
      .get() as AccountRow | undefined);
  return row ? toAccount(row) : null;
}

// ------------------------------------------------------------- kata sandi

function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  try {
    const salt = Buffer.from(parts[4], "base64url");
    const expected = Buffer.from(parts[5], "base64url");
    const actual = scryptSync(password, salt, expected.length, {
      N: Number(parts[1]) || 16384,
      r: Number(parts[2]) || 8,
      p: Number(parts[3]) || 1,
    });
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

// Hash dummy agar login username tak dikenal tetap membayar biaya
// scrypt yang sama (mengurangi enumerasi username lewat timing).
const DUMMY_HASH = hashPassword(randomBytes(16).toString("hex"));

function legacyPasswordHash(db: DatabaseSync): string | null {
  const row = db
    .prepare("SELECT password_hash FROM auth_user WHERE id = 1")
    .get() as { password_hash: string } | undefined;
  return row?.password_hash ?? null;
}

function anyAccountPassword(db: DatabaseSync): boolean {
  const row = db
    .prepare(
      "SELECT COUNT(*) AS c FROM users WHERE password_hash IS NOT NULL AND password_hash <> ''",
    )
    .get() as { c: number };
  return row.c > 0;
}

/**
 * Migrasi + seed auth (idempoten, aman dipanggil tiap request deploy):
 * - user lama paling awal menjadi akun "nobi" bila username kosong;
 * - hash kata sandi lama dari auth_user disalin ke akun nobi;
 * - kata sandi awal env hanya dipakai bila akun nobi belum punya hash;
 * - mode deploy tanpa hash akun & tanpa env = gagal tertutup.
 */
export function initAuth(db: DatabaseSync): void {
  ensureAuthTables(db);
  ensureAccountColumns(db);

  let legacy = legacyAccount(db);
  // Username di DB bisa masih NULL pada state lama (nama user 'nobi'
  // bukan username) — tulis eksplisit agar login username bekerja.
  // HANYA baris ber-username kosong yang boleh dinamai "nobi": pengguna
  // terdaftar ber-username sendiri tidak pernah dinamai ulang, walau
  // akun nobi sudah dihapus (itu pengambilalihan akun/admin).
  const legacyRow = legacy
    ? (db.prepare("SELECT username FROM users WHERE id = ?").get(legacy.id) as
        | { username: string | null }
        | undefined)
    : undefined;
  if (legacy && !normalizeUsername(legacyRow?.username ?? "")) {
    const taken = accountRowByUsername(db, LEGACY_USERNAME);
    if (!taken) {
      db.prepare("UPDATE users SET username = ? WHERE id = ?").run(
        LEGACY_USERNAME,
        legacy.id,
      );
      legacy = { ...legacy, username: LEGACY_USERNAME };
    }
  }
  // Akun legacy kini akun nobi yang sebenarnya, atau tidak ada sama
  // sekali (sudah dihapus / belum ter-seed). Pengguna tertua lain
  // bukan legacy dan tidak menerima hash/kata sandi awal nobi.
  const legacyOwner =
    legacy && normalizeUsername(legacy.username) === LEGACY_USERNAME
      ? legacy
      : null;
  if (legacyOwner) markLegacyInitialized(db);

  const legacyHash = legacyPasswordHash(db);
  if (legacyOwner && legacyHash) {
    db.prepare(
      "UPDATE users SET password_hash = ? WHERE id = ? AND (password_hash IS NULL OR password_hash = '')",
    ).run(legacyHash, legacyOwner.id);
  }

  if (anyAccountPassword(db)) return;
  // Akun nobi pernah ada lalu dihapus: jangan bangkitkan lagi dari env.
  if (!legacyOwner && legacyInitialized(db)) return;

  const initial = process.env.TUYUL_LOGIN_PASSWORD;
  if (initial) {
    if (initial.length < 8) {
      throw new Error("TUYUL_LOGIN_PASSWORD minimal 8 karakter.");
    }
    if (!legacyOwner) {
      throw new Error("Akun awal belum ter-seed.");
    }
    legacy = legacyOwner;
    const now = new Date().toISOString();
    const hash = hashPassword(initial);
    db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(
      hash,
      legacy.id,
    );
    db.prepare(
      `INSERT INTO auth_user (id, password_hash, created_at, updated_at)
       VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET password_hash = excluded.password_hash,
         updated_at = excluded.updated_at`,
    ).run(hash, now, now);
    return;
  }
  if (isDeployMode()) {
    throw new Error(
      "TUYUL_LOGIN_PASSWORD wajib diisi di mode deploy (kata sandi awal akun nobi).",
    );
  }
}

/** Auth wajib bila mode deploy, env kata sandi terisi, atau ada akun berkata sandi. */
export function authRequired(db: DatabaseSync): boolean {
  ensureAccountColumns(db);
  return Boolean(
    isDeployMode() ||
      process.env.TUYUL_LOGIN_PASSWORD ||
      anyAccountPassword(db) ||
      legacyPasswordHash(db),
  );
}

export type RegisterResult =
  | { ok: true; account: Account; recoveryCodes: string[] }
  | { ok: false; status: number; error: string };

/**
 * Buat akun baru: saldo paper bersih, tanpa bot/transaksi contoh.
 * Wajib persetujuan Syarat/Privasi versi berlaku. Kode pemulihan
 * dibuat sekaligus dan dikembalikan SATU KALI ini saja (server hanya
 * menyimpan hash-nya) — tanpa email, kode inilah jalan reset kata
 * sandi bila lupa.
 */
export function registerAccount(
  db: DatabaseSync,
  usernameRaw: unknown,
  password: unknown,
  confirmPassword: unknown,
  acceptTerms?: unknown,
): RegisterResult {
  if (acceptTerms !== true) {
    return {
      ok: false,
      status: 400,
      error: "Centang persetujuan Syarat, Privasi, dan disclaimer risiko dulu.",
    };
  }
  const username = normalizeUsername(usernameRaw);
  const uErr = usernameError(username);
  if (uErr) return { ok: false, status: 400, error: uErr };
  const pErr = passwordError(password);
  if (pErr) return { ok: false, status: 400, error: pErr };
  if (confirmPassword !== undefined && confirmPassword !== password) {
    return {
      ok: false,
      status: 400,
      error: "Kata sandi dan konfirmasinya tidak sama.",
    };
  }
  // Username legacy + username admin env dicadangkan: mendaftar
  // sebagai nama itu tidak boleh memberi panel admin ke pendaftar
  // baru. Role admin di-seed dari env hanya untuk akun yang SUDAH
  // terdaftar sebelum env dipasang.
  if (username === LEGACY_USERNAME || isAdminUsername(username) || accountRowByUsername(db, username)) {
    return {
      ok: false,
      status: 409,
      error: "Username sudah dipakai. Pilih username lain.",
    };
  }
  const accountCount = (
    db.prepare("SELECT COUNT(*) AS c FROM users WHERE password_hash IS NOT NULL").get() as {
      c: number;
    }
  ).c;
  if (accountCount >= maxAccounts()) {
    return {
      ok: false,
      status: 503,
      error: "Pendaftaran sedang ditutup (kuota akun server tercapai). Coba lagi nanti.",
    };
  }
  try {
    const now = new Date().toISOString();
    const inserted = db
      .prepare(
        `INSERT INTO users (name, username, password_hash, tier, balance_idr, created_at, terms_version, terms_accepted_at)
         VALUES (?, ?, ?, 'Gratis', ?, ?, ?, ?)`,
      )
      .run(
        username,
        username,
        hashPassword(password as string),
        NEW_ACCOUNT_BALANCE_IDR,
        now,
        TERMS_VERSION,
        now,
      );
    const accountId = Number(inserted.lastInsertRowid);
    return {
      ok: true,
      account: { id: accountId, username, name: username },
      recoveryCodes: generateRecoveryCodes(db, accountId),
    };
  } catch {
    // Indeks unik lower(username) menang balapan daftar bersamaan.
    return {
      ok: false,
      status: 409,
      error: "Username sudah dipakai. Pilih username lain.",
    };
  }
}

/** Verifikasi login username + kata sandi; null bila salah/tak dikenal. */
export function verifyLogin(
  db: DatabaseSync,
  usernameRaw: unknown,
  password: unknown,
): Account | null {
  if (typeof password !== "string" || !password) return null;
  const row = accountRowByUsername(db, normalizeUsername(usernameRaw));
  if (!row?.password_hash) {
    verifyPassword(password, DUMMY_HASH);
    return null;
  }
  return verifyPassword(password, row.password_hash) ? toAccount(row) : null;
}

export function changePassword(
  db: DatabaseSync,
  accountId: number,
  currentPassword: unknown,
  newPassword: unknown,
  keepTokenHash: string | null,
): { ok: true } | { ok: false; status: number; error: string } {
  const row = db
    .prepare("SELECT id, username, name, password_hash FROM users WHERE id = ?")
    .get(accountId) as AccountRow | undefined;
  if (!row?.password_hash) {
    return {
      ok: false,
      status: 400,
      error: "Akun ini tidak punya kata sandi (mode demo lokal).",
    };
  }
  if (
    typeof currentPassword !== "string" ||
    !verifyPassword(currentPassword, row.password_hash)
  ) {
    return { ok: false, status: 401, error: "Kata sandi sekarang salah." };
  }
  const pErr = passwordError(newPassword);
  if (pErr) {
    return {
      ok: false,
      status: 400,
      error: pErr.replace("Kata sandi", "Kata sandi baru"),
    };
  }
  const hash = hashPassword(newPassword as string);
  db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(hash, accountId);
  // Cermin legacy hanya untuk nobi (snapshot lama tetap terbaca).
  if (normalizeUsername(row.username ?? "") === LEGACY_USERNAME) {
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO auth_user (id, password_hash, created_at, updated_at)
       VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET password_hash = excluded.password_hash,
         updated_at = excluded.updated_at`,
    ).run(hash, now, now);
  }
  // Cabut sesi lain akun ini; sesi yang sedang dipakai tetap hidup.
  if (keepTokenHash) {
    db.prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?").run(
      accountId,
      keepTokenHash,
    );
  } else {
    db.prepare("DELETE FROM sessions WHERE user_id = ?").run(accountId);
  }
  return { ok: true };
}

// ------------------------------------------------------------------ sesi

const sha256 = (value: string): string =>
  createHash("sha256").update(value).digest("hex");

export interface SessionMeta {
  ipHash?: string | null;
  userAgent?: string | null;
}

/** Label perangkat dari User-Agent, dibersihkan + dipotong (bukan fingerprint). */
export function userAgentLabel(raw: string | string[] | undefined): string | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value) return null;
  const clean = value.replace(/[^\x20-\x7e]/g, "").trim().slice(0, 160);
  return clean || null;
}

export function createSession(
  db: DatabaseSync,
  accountId: number,
  meta: SessionMeta = {},
): string {
  ensureAuthTables(db);
  const token = randomBytes(32).toString("base64url");
  const now = Date.now();
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, created_at, expires_at, user_agent, ip_hash, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    sha256(token),
    accountId,
    new Date(now).toISOString(),
    new Date(now + SESSION_TTL_MS).toISOString(),
    meta.userAgent ?? null,
    meta.ipHash ?? null,
    new Date(now).toISOString(),
  );
  // Kuota sesi per akun: sesi tertua dicabut bila melewati batas.
  db.prepare(
    `DELETE FROM sessions WHERE user_id = ? AND token_hash NOT IN
       (SELECT token_hash FROM sessions WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?)`,
  ).run(accountId, accountId, MAX_SESSIONS_PER_ACCOUNT);
  return token;
}

export interface SessionListItem {
  /** ID pendek turunan hash token (token/hash penuh tidak pernah keluar). */
  id: string;
  current: boolean;
  userAgent: string | null;
  createdAt: string;
  lastSeenAt: string | null;
  expiresAt: string;
}

export function listSessions(
  db: DatabaseSync,
  accountId: number,
  currentTokenHash: string | null,
): SessionListItem[] {
  ensureAuthTables(db);
  const rows = db
    .prepare(
      `SELECT token_hash, user_agent, created_at, last_seen_at, expires_at
       FROM sessions WHERE user_id = ? AND expires_at > ?
       ORDER BY created_at DESC`,
    )
    .all(accountId, new Date().toISOString()) as unknown as {
    token_hash: string;
    user_agent: string | null;
    created_at: string;
    last_seen_at: string | null;
    expires_at: string;
  }[];
  return rows.map((row) => ({
    id: row.token_hash.slice(0, 16),
    current: row.token_hash === currentTokenHash,
    userAgent: row.user_agent,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    expiresAt: row.expires_at,
  }));
}

/** Cabut satu sesi lain milik akun ini. Sesi yang sedang dipakai tidak bisa (pakai Keluar). */
export function revokeSession(
  db: DatabaseSync,
  accountId: number,
  sessionId: unknown,
  currentTokenHash: string | null,
): { ok: true } | { ok: false; status: number; error: string } {
  ensureAuthTables(db);
  if (typeof sessionId !== "string" || !/^[0-9a-f]{16}$/.test(sessionId)) {
    return { ok: false, status: 400, error: "ID sesi tidak valid." };
  }
  if (currentTokenHash?.startsWith(sessionId)) {
    return {
      ok: false,
      status: 400,
      error: "Ini sesi yang sedang dipakai. Gunakan tombol Keluar untuk mengakhirinya.",
    };
  }
  const result = db
    .prepare(
      "DELETE FROM sessions WHERE user_id = ? AND substr(token_hash, 1, 16) = ?",
    )
    .run(accountId, sessionId);
  if (Number(result.changes) === 0) {
    return { ok: false, status: 404, error: "Sesi tidak ditemukan." };
  }
  return { ok: true };
}

export function revokeOtherSessions(
  db: DatabaseSync,
  accountId: number,
  currentTokenHash: string | null,
): number {
  ensureAuthTables(db);
  const result = currentTokenHash
    ? db
        .prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?")
        .run(accountId, currentTokenHash)
    : db.prepare("DELETE FROM sessions WHERE user_id = ?").run(accountId);
  return Number(result.changes);
}

export function sessionTokenFromCookie(cookieHeader: string | undefined): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === SESSION_COOKIE && rest.length) {
      return decodeURIComponent(rest.join("="));
    }
  }
  return null;
}

export interface SessionInfo {
  tokenHash: string;
  account: Account;
}

/** Sesi valid + akun pemiliknya, atau null. Sesi kedaluwarsa dibersihkan. */
export function sessionAccount(
  db: DatabaseSync,
  cookieHeader: string | undefined,
): SessionInfo | null {
  const token = sessionTokenFromCookie(cookieHeader);
  if (!token) return null;
  const tokenHash = sha256(token);
  const row = db
    .prepare("SELECT user_id, expires_at, last_seen_at FROM sessions WHERE token_hash = ?")
    .get(tokenHash) as
    | { user_id: number | null; expires_at: string; last_seen_at: string | null }
    | undefined;
  if (!row) return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
    return null;
  }
  // Sesi lama tanpa user_id sudah dimigrasikan ke nobi di initDb;
  // bila masih kosong, perlakukan sebagai tidak valid (fail closed).
  if (!row.user_id) return null;
  const account = getAccountById(db, row.user_id);
  if (!account) return null;
  // last_seen diperbarui paling sering sejam sekali (hemat tulis snapshot).
  const lastSeen = row.last_seen_at ? new Date(row.last_seen_at).getTime() : 0;
  if (Date.now() - lastSeen > 60 * 60 * 1000) {
    try {
      db.prepare("UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?").run(
        new Date().toISOString(),
        tokenHash,
      );
    } catch { /* kolom lama */ }
  }
  return { tokenHash, account };
}

/** Hash token sesi yang valid, atau null. */
export function validSessionTokenHash(
  db: DatabaseSync,
  cookieHeader: string | undefined,
): string | null {
  return sessionAccount(db, cookieHeader)?.tokenHash ?? null;
}

export function deleteSession(db: DatabaseSync, cookieHeader: string | undefined): void {
  const token = sessionTokenFromCookie(cookieHeader);
  if (token) db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(sha256(token));
}

export function sessionCookie(token: string): string {
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

export function clearedSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

// ------------------------------------------------------------ rate limit

export function clientIpHash(
  headers: Record<string, string | string[] | undefined>,
  socketIp?: string | null,
): string {
  // X-Forwarded-For hanya dipercaya di Vercel / proxy eksplisit;
  // selain itu penyerang bisa memalsukannya untuk lolos rate limit.
  const trustProxy = Boolean(process.env.VERCEL) || process.env.TUYUL_TRUST_PROXY === "1";
  const forwarded = trustProxy ? headers["x-forwarded-for"] : undefined;
  const raw =
    (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim() ||
    socketIp?.trim() ||
    "local";
  return sha256(raw);
}

/** Kunci lama username+IP (kompatibilitas ekspor/tes). */
export function attemptKey(ipHash: string, username?: unknown): string {
  const name = typeof username === "string" ? username.trim().toLowerCase() : "";
  return name ? sha256(`${name}|${ipHash}`) : ipHash;
}
const usernameAttemptKey = (username?: unknown): string | null => {
  const name = typeof username === "string" ? username.trim().toLowerCase() : "";
  return name ? `user:${sha256(name)}` : null;
};
const ipAttemptKey = (ipHash: string): string => `ip:${ipHash}`;

type AttemptTable = "login_attempts" | "register_attempts";

function lockSeconds(db: DatabaseSync, table: AttemptTable, ipHash: string): number {
  const row = db
    .prepare(`SELECT locked_until FROM ${table} WHERE ip_hash = ?`)
    .get(ipHash) as { locked_until: string | null } | undefined;
  if (!row?.locked_until) return 0;
  const remaining = new Date(row.locked_until).getTime() - Date.now();
  return remaining > 0 ? Math.ceil(remaining / 1000) : 0;
}

function recordAttempt(
  db: DatabaseSync,
  table: AttemptTable,
  ipHash: string,
  max: number,
): void {
  const now = Date.now();
  const row = db
    .prepare(`SELECT failed_count, window_start FROM ${table} WHERE ip_hash = ?`)
    .get(ipHash) as { failed_count: number; window_start: string } | undefined;
  // Login: hitungan bertahan 24 jam agar backoff bertahap nyata
  // (15 menit -> 1 jam -> 24 jam); daftar tetap jendela 15 menit.
  const windowMs = table === "login_attempts" ? 24 * 60 * 60 * 1000 : WINDOW_MS;
  const inWindow =
    row && now - new Date(row.window_start).getTime() < windowMs;
  const failed = inWindow ? row.failed_count + 1 : 1;
  const windowStart = inWindow ? row.window_start : new Date(now).toISOString();
  const lockMs = table === "login_attempts" && failed >= max
    ? [LOCK_MS, 60 * 60 * 1000, 24 * 60 * 60 * 1000][Math.min(2, Math.floor((failed - max) / max))]
    : LOCK_MS;
  const lockedUntil =
    failed >= max ? new Date(now + lockMs).toISOString() : null;
  db.prepare(
    `INSERT INTO ${table} (ip_hash, failed_count, window_start, locked_until)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(ip_hash) DO UPDATE SET
       failed_count = excluded.failed_count,
       window_start = excluded.window_start,
       locked_until = excluded.locked_until`,
  ).run(ipHash, failed, windowStart, lockedUntil);
}

/** Detik tersisa terkunci login, 0 bila boleh mencoba. */
export function loginLockSeconds(db: DatabaseSync, ipHash: string, username?: unknown): number {
  const userKey = usernameAttemptKey(username);
  return Math.max(
    userKey ? lockSeconds(db, "login_attempts", userKey) : 0,
    lockSeconds(db, "login_attempts", ipAttemptKey(ipHash)),
  );
}

export function recordFailedLogin(db: DatabaseSync, ipHash: string, username?: unknown): void {
  // Dua penghitung terpisah: username (5) dan IP (20, lebih longgar
  // agar pengguna sah se-IP tidak ikut terkunci kegagalan orang lain).
  const userKey = usernameAttemptKey(username);
  if (userKey) recordAttempt(db, "login_attempts", userKey, MAX_FAILED);
  recordAttempt(db, "login_attempts", ipAttemptKey(ipHash), 20);
}

export function clearFailedLogins(db: DatabaseSync, _ipHash: string, username?: unknown): void {
  // Hanya penghitung username yang berhasil login yang dibersihkan;
  // penghitung IP dan username korban lain tetap utuh.
  const userKey = usernameAttemptKey(username);
  if (userKey) db.prepare("DELETE FROM login_attempts WHERE ip_hash = ?").run(userKey);
}

/** Detik tersisa terkunci daftar, 0 bila boleh mencoba. */
export function registerLockSeconds(db: DatabaseSync, ipHash: string, username?: unknown): number {
  return lockSeconds(db, "register_attempts", attemptKey(ipHash, username));
}

/** Catat satu percobaan daftar (sukses/gagal) untuk rate limit per IP. */
export function recordRegisterAttempt(db: DatabaseSync, ipHash: string, username?: unknown): void {
  recordAttempt(db, "register_attempts", attemptKey(ipHash, username), MAX_REGISTER_ATTEMPTS);
}

// -------------------------------------------------- persetujuan & riwayat

export function accountConsent(
  db: DatabaseSync,
  accountId: number,
): { termsVersion: string; acceptedVersion: string | null; acceptedAt: string | null; needsConsent: boolean } {
  ensureAccountColumns(db);
  const row = db
    .prepare("SELECT terms_version, terms_accepted_at FROM users WHERE id = ?")
    .get(accountId) as
    | { terms_version: string | null; terms_accepted_at: string | null }
    | undefined;
  return {
    termsVersion: TERMS_VERSION,
    acceptedVersion: row?.terms_version ?? null,
    acceptedAt: row?.terms_accepted_at ?? null,
    needsConsent: row?.terms_version !== TERMS_VERSION,
  };
}

export function acceptTerms(db: DatabaseSync, accountId: number): void {
  ensureAccountColumns(db);
  db.prepare("UPDATE users SET terms_version = ?, terms_accepted_at = ? WHERE id = ?").run(
    TERMS_VERSION,
    new Date().toISOString(),
    accountId,
  );
}

export type LoginEvent =
  | "login"
  | "login_failed"
  | "register"
  | "password_change"
  | "password_reset_recovery"
  | "totp_enabled"
  | "totp_disabled";

/** Riwayat keamanan akun (IP hanya hash, UA dipotong). Maks 100 baris/akun. */
export function recordLoginEvent(
  db: DatabaseSync,
  input: { userId: number; event: LoginEvent; ipHash?: string | null; userAgent?: string | null },
): void {
  try {
    ensureAuthTables(db);
    db.prepare(
      "INSERT INTO login_history (user_id, event, ip_hash, user_agent, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run(
      input.userId,
      input.event,
      input.ipHash ?? null,
      input.userAgent ?? null,
      new Date().toISOString(),
    );
    db.prepare(
      `DELETE FROM login_history WHERE user_id = ? AND id NOT IN
         (SELECT id FROM login_history WHERE user_id = ? ORDER BY id DESC LIMIT 100)`,
    ).run(input.userId, input.userId);
  } catch { /* riwayat tidak boleh menjatuhkan login */ }
}

export function listLoginHistory(
  db: DatabaseSync,
  accountId: number,
  limit = 30,
): { id: number; event: string; userAgent: string | null; createdAt: string }[] {
  ensureAuthTables(db);
  const rows = db
    .prepare(
      "SELECT id, event, user_agent, created_at FROM login_history WHERE user_id = ? ORDER BY id DESC LIMIT ?",
    )
    .all(accountId, Math.min(100, Math.max(1, limit))) as unknown as {
    id: number;
    event: string;
    user_agent: string | null;
    created_at: string;
  }[];
  return rows.map((row) => ({
    id: row.id,
    event: row.event,
    userAgent: row.user_agent,
    createdAt: row.created_at,
  }));
}

// ------------------------------------------------------- kode pemulihan
// Tanpa email eksternal, reset kata sandi memakai kode pemulihan
// sekali pakai yang ditampilkan sekali saat daftar / dibuat ulang di
// Pengaturan. Server hanya menyimpan hash SHA-256 kode (entropi
// 80 bit per kode), percobaan reset dibatasi rate limit login.

const RECOVERY_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

function newRecoveryCode(): string {
  const bytes = randomBytes(16);
  const chars = [...bytes].map((b) => RECOVERY_ALPHABET[b % RECOVERY_ALPHABET.length]);
  return [0, 4, 8, 12].map((i) => chars.slice(i, i + 4).join("")).join("-");
}

const normalizeRecoveryCode = (code: unknown): string =>
  typeof code === "string" ? code.toUpperCase().replace(/[^A-Z0-9]/g, "") : "";

const recoveryCodeHash = (normalized: string): string => sha256(`recovery:${normalized}`);

/** Buat ulang set kode pemulihan; kode lama yang belum dipakai hangus. */
export function generateRecoveryCodes(db: DatabaseSync, accountId: number): string[] {
  ensureAuthTables(db);
  db.prepare("DELETE FROM recovery_codes WHERE user_id = ? AND used_at IS NULL").run(accountId);
  const codes: string[] = [];
  const now = new Date().toISOString();
  while (codes.length < RECOVERY_CODE_COUNT) {
    const code = newRecoveryCode();
    const inserted = db
      .prepare(
        "INSERT OR IGNORE INTO recovery_codes (user_id, code_hash, created_at) VALUES (?, ?, ?)",
      )
      .run(accountId, recoveryCodeHash(normalizeRecoveryCode(code)), now);
    if (Number(inserted.changes) > 0) codes.push(code);
  }
  return codes;
}

export function recoveryCodesRemaining(db: DatabaseSync, accountId: number): number {
  ensureAuthTables(db);
  return (
    db
      .prepare(
        "SELECT COUNT(*) AS c FROM recovery_codes WHERE user_id = ? AND used_at IS NULL",
      )
      .get(accountId) as { c: number }
  ).c;
}

/** Pakai satu kode pemulihan (sekali pakai). True bila valid & baru terpakai. */
export function consumeRecoveryCode(
  db: DatabaseSync,
  accountId: number,
  code: unknown,
): boolean {
  ensureAuthTables(db);
  const normalized = normalizeRecoveryCode(code);
  if (normalized.length !== 16) return false;
  const result = db
    .prepare(
      `UPDATE recovery_codes SET used_at = ?
       WHERE user_id = ? AND code_hash = ? AND used_at IS NULL`,
    )
    .run(new Date().toISOString(), accountId, recoveryCodeHash(normalized));
  return Number(result.changes) > 0;
}

function writePasswordHash(db: DatabaseSync, row: AccountRow, hash: string): void {
  db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(hash, row.id);
  if (normalizeUsername(row.username ?? "") === LEGACY_USERNAME) {
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO auth_user (id, password_hash, created_at, updated_at)
       VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET password_hash = excluded.password_hash,
         updated_at = excluded.updated_at`,
    ).run(hash, now, now);
  }
}

/** Verifikasi kata sandi akun yang sedang login (aksi sensitif). */
export function verifyAccountPassword(
  db: DatabaseSync,
  accountId: number,
  password: unknown,
): boolean {
  const row = db
    .prepare("SELECT password_hash FROM users WHERE id = ?")
    .get(accountId) as { password_hash: string | null } | undefined;
  if (!row?.password_hash || typeof password !== "string" || !password) return false;
  return verifyPassword(password, row.password_hash);
}

/**
 * Reset kata sandi dengan kode pemulihan: kode terpakai sekali,
 * semua sesi dicabut, TOTP dimatikan (kode pemulihan adalah jalan
 * terakhir; setelah masuk lagi pengguna bisa mengaktifkan ulang).
 * Pesan gagal generik agar tidak membocorkan username ada/tidak.
 */
export function resetPasswordWithRecovery(
  db: DatabaseSync,
  usernameRaw: unknown,
  code: unknown,
  newPassword: unknown,
): { ok: true; account: Account } | { ok: false; status: number; error: string } {
  const pErr = passwordError(newPassword);
  if (pErr) return { ok: false, status: 400, error: pErr.replace("Kata sandi", "Kata sandi baru") };
  const row = accountRowByUsername(db, normalizeUsername(usernameRaw));
  if (!row || !consumeRecoveryCode(db, row.id, code)) {
    return { ok: false, status: 401, error: "Username atau kode pemulihan salah." };
  }
  writePasswordHash(db, row, hashPassword(newPassword as string));
  ensureAccountColumns(db);
  db.prepare(
    "UPDATE users SET totp_secret_enc = NULL, totp_pending_enc = NULL, totp_enabled_at = NULL, totp_last_counter = 0 WHERE id = ?",
  ).run(row.id);
  db.prepare("DELETE FROM sessions WHERE user_id = ?").run(row.id);
  return { ok: true, account: toAccount(row) };
}

// ------------------------------------------------------------------ TOTP
// 2FA TOTP (RFC 6238, SHA-1, 6 digit, periode 30 dtk) — kompatibel
// Google Authenticator/Authy/dll. Secret disimpan terenkripsi
// AES-256-GCM master key server (seperti kredensial exchange), hanya
// ditampilkan sekali saat setup. Kode yang sudah dipakai tidak bisa
// dipakai ulang (counter terakhir dicatat). Passkey/WebAuthn belum
// diimplementasikan (butuh verifikasi attestation CBOR + RP domain
// final) — lihat laporan tahap 3.

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Buffer {
  const clean = text.toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of clean) {
    value = (value << 5) | BASE32_ALPHABET.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function totpCodeAt(secret: Buffer, counter: number): string {
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", secret).update(counterBuf).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    (digest[offset + 1] << 16) |
    (digest[offset + 2] << 8) |
    digest[offset + 3];
  return String(binary % 1_000_000).padStart(6, "0");
}

function matchingTotpCounter(
  secret: Buffer,
  code: unknown,
  lastCounter: number,
  nowMs = Date.now(),
): number | null {
  if (typeof code !== "string" || !/^\d{6}$/.test(code.trim())) return null;
  const current = Math.floor(nowMs / 30_000);
  for (const counter of [current - 1, current, current + 1]) {
    if (counter <= lastCounter) continue;
    const expected = totpCodeAt(secret, counter);
    if (timingSafeEqual(Buffer.from(expected), Buffer.from(code.trim()))) {
      return counter;
    }
  }
  return null;
}

interface TotpRow {
  totp_secret_enc: string | null;
  totp_pending_enc: string | null;
  totp_enabled_at: string | null;
  totp_last_counter: number;
}

function totpRow(db: DatabaseSync, accountId: number): TotpRow {
  ensureAccountColumns(db);
  return db
    .prepare(
      "SELECT totp_secret_enc, totp_pending_enc, totp_enabled_at, totp_last_counter FROM users WHERE id = ?",
    )
    .get(accountId) as unknown as TotpRow;
}

export function totpEnabled(db: DatabaseSync, accountId: number): boolean {
  return Boolean(totpRow(db, accountId)?.totp_secret_enc);
}

export function totpStatus(
  db: DatabaseSync,
  accountId: number,
): { enabled: boolean; enabledAt: string | null } {
  const row = totpRow(db, accountId);
  return {
    enabled: Boolean(row?.totp_secret_enc),
    enabledAt: row?.totp_enabled_at ?? null,
  };
}

/** Mulai setup TOTP: secret pending baru, ditampilkan sekali ke pengguna. */
export function setupTotp(
  db: DatabaseSync,
  account: Account,
): { secret: string; otpauthUri: string } {
  ensureAccountColumns(db);
  const secretBytes = randomBytes(20);
  const secret = base32Encode(secretBytes);
  db.prepare("UPDATE users SET totp_pending_enc = ? WHERE id = ?").run(
    encryptSecret(secret),
    account.id,
  );
  const label = encodeURIComponent(`Tuyul Trader:${account.username}`);
  return {
    secret,
    otpauthUri: `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent("Tuyul Trader")}&digits=6&period=30`,
  };
}

/** Aktifkan TOTP setelah kode dari aplikasi authenticator terbukti cocok. */
export function confirmTotp(
  db: DatabaseSync,
  accountId: number,
  code: unknown,
): { ok: true } | { ok: false; status: number; error: string } {
  const row = totpRow(db, accountId);
  if (!row?.totp_pending_enc) {
    return { ok: false, status: 400, error: "Setup 2FA belum dimulai. Buat secret dulu." };
  }
  let secret: Buffer;
  try {
    secret = base32Decode(decryptSecret(row.totp_pending_enc));
  } catch {
    return { ok: false, status: 500, error: "Secret 2FA tersimpan tidak bisa dibaca. Ulangi setup." };
  }
  const counter = matchingTotpCounter(secret, code, 0);
  if (counter === null) {
    return { ok: false, status: 401, error: "Kode 2FA salah atau kedaluwarsa. Coba kode terbaru." };
  }
  db.prepare(
    `UPDATE users SET totp_secret_enc = totp_pending_enc, totp_pending_enc = NULL,
       totp_enabled_at = ?, totp_last_counter = ? WHERE id = ?`,
  ).run(new Date().toISOString(), counter, accountId);
  return { ok: true };
}

export function disableTotp(db: DatabaseSync, accountId: number): void {
  ensureAccountColumns(db);
  db.prepare(
    "UPDATE users SET totp_secret_enc = NULL, totp_pending_enc = NULL, totp_enabled_at = NULL, totp_last_counter = 0 WHERE id = ?",
  ).run(accountId);
}

/**
 * Faktor kedua saat login: kode TOTP 6 digit ATAU satu kode
 * pemulihan (sekali pakai) bila authenticator hilang.
 */
export function verifySecondFactor(
  db: DatabaseSync,
  accountId: number,
  code: unknown,
): boolean {
  const row = totpRow(db, accountId);
  if (!row?.totp_secret_enc) return true;
  if (typeof code === "string" && /^\d{6}$/.test(code.trim())) {
    try {
      const secret = base32Decode(decryptSecret(row.totp_secret_enc));
      const counter = matchingTotpCounter(secret, code, row.totp_last_counter ?? 0);
      if (counter === null) return false;
      db.prepare("UPDATE users SET totp_last_counter = ? WHERE id = ?").run(counter, accountId);
      return true;
    } catch {
      return false;
    }
  }
  return consumeRecoveryCode(db, accountId, code);
}

// ------------------------------------------------------------ kuota bot

/**
 * Pesan error bila kuota bot environment itu tercapai (Testnet/Live
 * terpisah), atau null bila boleh buat. Default testnet (jalur lama).
 */
export function botQuotaError(
  db: DatabaseSync,
  accountId: number,
  environment: BotEnvironment = "testnet",
): string | null {
  ensureAccountColumns(db);
  return environmentQuotaError(accountEntitlement(db, accountId), environment);
}

// ------------------------------------------------------------ hapus akun

/**
 * Hapus seluruh data akun ini (bot/posisi/order/transaksi/settings/
 * kredensial/sesi/kode pemulihan/notifikasi/push/riwayat/audit milik
 * akun). Pemanggil wajib memverifikasi kata sandi + konfirmasi dulu
 * dan menolak bila masih ada posisi terbuka.
 */
export function deleteAccountData(db: DatabaseSync, accountId: number): void {
  const hasTable = (table: string): boolean =>
    Boolean(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(table),
    );
  const account = getAccountById(db, accountId);
  db.exec("BEGIN");
  try {
    const botIds = (
      db.prepare("SELECT id FROM bots WHERE user_id = ?").all(accountId) as { id: number }[]
    ).map((b) => b.id);
    for (const botId of botIds) {
      db.prepare("DELETE FROM positions WHERE bot_id = ?").run(botId);
      db.prepare("DELETE FROM orders WHERE bot_id = ?").run(botId);
      if (hasTable("engine_state")) {
        db.prepare("DELETE FROM engine_state WHERE bot_id = ?").run(botId);
      }
    }
    db.prepare("DELETE FROM transactions WHERE user_id = ?").run(accountId);
    db.prepare("DELETE FROM bots WHERE user_id = ?").run(accountId);
    for (const table of [
      "settings",
      "exchange_credentials",
      "sessions",
      "recovery_codes",
      "login_history",
      "notifications",
      "push_subscriptions",
      "audit_log",
      "ops_events",
      "payments",
    ]) {
      if (!hasTable(table)) continue;
      const column = table === "sessions" ? "user_id" : "user_id";
      try {
        db.prepare(`DELETE FROM ${table} WHERE ${column} = ?`).run(accountId);
      } catch { /* tabel lama tanpa user_id */ }
    }
    if (hasTable("push_outbox") && hasTable("notifications")) {
      // Outbox milik notifikasi akun ini sudah ikut terhapus bersama
      // notifikasinya tidak otomatis; bersihkan yatimnya.
      db.prepare(
        "DELETE FROM push_outbox WHERE notification_id NOT IN (SELECT id FROM notifications)",
      ).run();
    }
    if (account && normalizeUsername(account.username) === LEGACY_USERNAME) {
      db.prepare("DELETE FROM auth_user WHERE id = 1").run();
      // Penanda user_id=0 bertahan: akun legacy tidak di-seed ulang dan
      // pengguna lain tidak dinamai ulang menjadi nobi sesudah ini.
      markLegacyInitialized(db);
    }
    db.prepare("DELETE FROM users WHERE id = ?").run(accountId);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
