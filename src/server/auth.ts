// Login satu pengguna Tuyul Trader (server-only).
//
// Kata sandi awal dari env TUYUL_LOGIN_PASSWORD di-hash scrypt saat
// pertama kali server jalan dan disimpan di tabel auth_user; plaintext
// tidak pernah disimpan. Setelah itu env diabaikan (ganti kata sandi
// lewat Pengaturan). Sesi: token acak di cookie httpOnly, yang disimpan
// di DB hanya hash SHA-256 token. Percobaan login gagal dibatasi per IP
// (hash IP, bukan IP mentah).

import {
  createHash,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export const SESSION_COOKIE = "tuyul_session";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_FAILED = 5;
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
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS login_attempts (
      ip_hash      TEXT PRIMARY KEY,
      failed_count INTEGER NOT NULL DEFAULT 0,
      window_start TEXT NOT NULL,
      locked_until TEXT
    );
  `);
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

function storedPasswordHash(db: DatabaseSync): string | null {
  const row = db
    .prepare("SELECT password_hash FROM auth_user WHERE id = 1")
    .get() as { password_hash: string } | undefined;
  return row?.password_hash ?? null;
}

/**
 * Seed kata sandi awal dari env bila belum ada. Di mode deploy kata
 * sandi WAJIB ada (env atau baris tersimpan) — gagal tertutup, bukan
 * membuka dashboard publik tanpa login.
 */
export function initAuth(db: DatabaseSync): void {
  ensureAuthTables(db);
  if (storedPasswordHash(db)) return;
  const initial = process.env.TUYUL_LOGIN_PASSWORD;
  if (initial) {
    if (initial.length < 8) {
      throw new Error("TUYUL_LOGIN_PASSWORD minimal 8 karakter.");
    }
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO auth_user (id, password_hash, created_at, updated_at) VALUES (1, ?, ?, ?)",
    ).run(hashPassword(initial), now, now);
    return;
  }
  if (isDeployMode()) {
    throw new Error(
      "TUYUL_LOGIN_PASSWORD wajib diisi di mode deploy (kata sandi awal login).",
    );
  }
}

/** Auth wajib bila mode deploy, env kata sandi terisi, atau sudah pernah di-seed. */
export function authRequired(db: DatabaseSync): boolean {
  return Boolean(
    isDeployMode() ||
      process.env.TUYUL_LOGIN_PASSWORD ||
      storedPasswordHash(db),
  );
}

export function checkPassword(db: DatabaseSync, password: unknown): boolean {
  if (typeof password !== "string" || !password) return false;
  const stored = storedPasswordHash(db);
  if (!stored) return false;
  return verifyPassword(password, stored);
}

export function changePassword(
  db: DatabaseSync,
  currentPassword: unknown,
  newPassword: unknown,
  keepTokenHash: string | null,
): { ok: true } | { ok: false; status: number; error: string } {
  if (!checkPassword(db, currentPassword)) {
    return { ok: false, status: 401, error: "Kata sandi sekarang salah." };
  }
  if (typeof newPassword !== "string" || newPassword.length < 8) {
    return { ok: false, status: 400, error: "Kata sandi baru minimal 8 karakter." };
  }
  if (newPassword.length > 200) {
    return { ok: false, status: 400, error: "Kata sandi baru terlalu panjang." };
  }
  db.prepare("UPDATE auth_user SET password_hash = ?, updated_at = ? WHERE id = 1").run(
    hashPassword(newPassword),
    new Date().toISOString(),
  );
  // Cabut sesi lain; sesi yang sedang dipakai tetap hidup.
  if (keepTokenHash) {
    db.prepare("DELETE FROM sessions WHERE token_hash <> ?").run(keepTokenHash);
  } else {
    db.exec("DELETE FROM sessions");
  }
  return { ok: true };
}

// ------------------------------------------------------------------ sesi

const sha256 = (value: string): string =>
  createHash("sha256").update(value).digest("hex");

export function createSession(db: DatabaseSync): string {
  const token = randomBytes(32).toString("base64url");
  const now = Date.now();
  db.prepare(
    "INSERT INTO sessions (token_hash, created_at, expires_at) VALUES (?, ?, ?)",
  ).run(
    sha256(token),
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

/** Hash token sesi yang valid, atau null. Sesi kedaluwarsa dibersihkan. */
export function validSessionTokenHash(
  db: DatabaseSync,
  cookieHeader: string | undefined,
): string | null {
  const token = sessionTokenFromCookie(cookieHeader);
  if (!token) return null;
  const tokenHash = sha256(token);
  const row = db
    .prepare("SELECT expires_at FROM sessions WHERE token_hash = ?")
    .get(tokenHash) as { expires_at: string } | undefined;
  if (!row) return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
    return null;
  }
  return tokenHash;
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

/** Detik tersisa terkunci, 0 bila boleh mencoba. */
export function loginLockSeconds(db: DatabaseSync, ipHash: string): number {
  const row = db
    .prepare("SELECT locked_until FROM login_attempts WHERE ip_hash = ?")
    .get(ipHash) as { locked_until: string | null } | undefined;
  if (!row?.locked_until) return 0;
  const remaining = new Date(row.locked_until).getTime() - Date.now();
  return remaining > 0 ? Math.ceil(remaining / 1000) : 0;
}

export function recordFailedLogin(db: DatabaseSync, ipHash: string): void {
  const now = Date.now();
  const row = db
    .prepare("SELECT failed_count, window_start FROM login_attempts WHERE ip_hash = ?")
    .get(ipHash) as { failed_count: number; window_start: string } | undefined;
  const inWindow =
    row && now - new Date(row.window_start).getTime() < WINDOW_MS;
  const failed = inWindow ? row.failed_count + 1 : 1;
  const windowStart = inWindow ? row.window_start : new Date(now).toISOString();
  const lockedUntil =
    failed >= MAX_FAILED ? new Date(now + LOCK_MS).toISOString() : null;
  db.prepare(
    `INSERT INTO login_attempts (ip_hash, failed_count, window_start, locked_until)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(ip_hash) DO UPDATE SET
       failed_count = excluded.failed_count,
       window_start = excluded.window_start,
       locked_until = excluded.locked_until`,
  ).run(ipHash, failed, windowStart, lockedUntil);
}

export function clearFailedLogins(db: DatabaseSync, ipHash: string): void {
  db.prepare("DELETE FROM login_attempts WHERE ip_hash = ?").run(ipHash);
}
