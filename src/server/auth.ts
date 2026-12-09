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
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export const SESSION_COOKIE = "tuyul_session";
export const LEGACY_USERNAME = "nobi";
/** Saldo paper awal akun baru: simulasi bersih, tanpa bot/transaksi contoh. */
export const NEW_ACCOUNT_BALANCE_IDR = 10_000_000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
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
  `);
  // DB lokal lama: sessions belum punya user_id.
  if (!tableColumns(db, "sessions").has("user_id")) {
    db.exec("ALTER TABLE sessions ADD COLUMN user_id INTEGER");
  }
}

/** Tambah kolom akun ke users bila DB lama belum punya (idempoten). */
export function ensureAccountColumns(db: DatabaseSync): void {
  const cols = tableColumns(db, "users");
  if (cols.size === 0) return; // users dibuat createSchema di server
  if (!cols.has("username")) db.exec("ALTER TABLE users ADD COLUMN username TEXT");
  if (!cols.has("password_hash")) {
    db.exec("ALTER TABLE users ADD COLUMN password_hash TEXT");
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
  const legacyRow = legacy
    ? (db.prepare("SELECT username FROM users WHERE id = ?").get(legacy.id) as
        | { username: string | null }
        | undefined)
    : undefined;
  if (legacy && normalizeUsername(legacyRow?.username ?? "") !== LEGACY_USERNAME) {
    const taken = accountRowByUsername(db, LEGACY_USERNAME);
    if (!taken) {
      db.prepare("UPDATE users SET username = ? WHERE id = ?").run(
        LEGACY_USERNAME,
        legacy.id,
      );
      legacy = { ...legacy, username: LEGACY_USERNAME };
    }
  }

  const legacyHash = legacyPasswordHash(db);
  if (legacy && legacyHash) {
    db.prepare(
      "UPDATE users SET password_hash = ? WHERE id = ? AND (password_hash IS NULL OR password_hash = '')",
    ).run(legacyHash, legacy.id);
  }

  if (anyAccountPassword(db)) return;

  const initial = process.env.TUYUL_LOGIN_PASSWORD;
  if (initial) {
    if (initial.length < 8) {
      throw new Error("TUYUL_LOGIN_PASSWORD minimal 8 karakter.");
    }
    if (!legacy) {
      throw new Error("Akun awal belum ter-seed.");
    }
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
  | { ok: true; account: Account }
  | { ok: false; status: number; error: string };

/** Buat akun baru: saldo paper bersih, tanpa bot/transaksi contoh. */
export function registerAccount(
  db: DatabaseSync,
  usernameRaw: unknown,
  password: unknown,
  confirmPassword: unknown,
): RegisterResult {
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
  if (accountRowByUsername(db, username)) {
    return {
      ok: false,
      status: 409,
      error: "Username sudah dipakai. Pilih username lain.",
    };
  }
  try {
    const inserted = db
      .prepare(
        `INSERT INTO users (name, username, password_hash, tier, balance_idr, created_at)
         VALUES (?, ?, ?, 'Paper', ?, ?)`,
      )
      .run(
        username,
        username,
        hashPassword(password as string),
        NEW_ACCOUNT_BALANCE_IDR,
        new Date().toISOString(),
      );
    return {
      ok: true,
      account: { id: Number(inserted.lastInsertRowid), username, name: username },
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

export function createSession(db: DatabaseSync, accountId: number): string {
  const token = randomBytes(32).toString("base64url");
  const now = Date.now();
  db.prepare(
    "INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
  ).run(
    sha256(token),
    accountId,
    new Date(now).toISOString(),
    new Date(now + SESSION_TTL_MS).toISOString(),
  );
  return token;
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
    .prepare("SELECT user_id, expires_at FROM sessions WHERE token_hash = ?")
    .get(tokenHash) as { user_id: number | null; expires_at: string } | undefined;
  if (!row) return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
    return null;
  }
  // Sesi lama tanpa user_id sudah dimigrasikan ke nobi di initDb;
  // bila masih kosong, perlakukan sebagai tidak valid (fail closed).
  if (!row.user_id) return null;
  const account = getAccountById(db, row.user_id);
  return account ? { tokenHash, account } : null;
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

export function clientIpHash(headers: Record<string, string | string[] | undefined>): string {
  const forwarded = headers["x-forwarded-for"];
  const raw =
    (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim() ||
    "local";
  return sha256(raw);
}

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
  const inWindow =
    row && now - new Date(row.window_start).getTime() < WINDOW_MS;
  const failed = inWindow ? row.failed_count + 1 : 1;
  const windowStart = inWindow ? row.window_start : new Date(now).toISOString();
  const lockedUntil =
    failed >= max ? new Date(now + LOCK_MS).toISOString() : null;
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
export function loginLockSeconds(db: DatabaseSync, ipHash: string): number {
  return lockSeconds(db, "login_attempts", ipHash);
}

export function recordFailedLogin(db: DatabaseSync, ipHash: string): void {
  recordAttempt(db, "login_attempts", ipHash, MAX_FAILED);
}

export function clearFailedLogins(db: DatabaseSync, ipHash: string): void {
  db.prepare("DELETE FROM login_attempts WHERE ip_hash = ?").run(ipHash);
}

/** Detik tersisa terkunci daftar, 0 bila boleh mencoba. */
export function registerLockSeconds(db: DatabaseSync, ipHash: string): number {
  return lockSeconds(db, "register_attempts", ipHash);
}

/** Catat satu percobaan daftar (sukses/gagal) untuk rate limit per IP. */
export function recordRegisterAttempt(db: DatabaseSync, ipHash: string): void {
  recordAttempt(db, "register_attempts", ipHash, MAX_REGISTER_ATTEMPTS);
}
