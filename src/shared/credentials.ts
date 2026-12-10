// Penyimpanan kredensial exchange Tuyul Trader (server/worker ONLY).
//
// Kredensial yang diinput dari halaman Pengaturan disimpan TERENKRIPSI
// at-rest di SQLite (AES-256-GCM). Master key diambil dari env
// TUYUL_MASTER_KEY (hex 64 char / base64 32 byte); bila env kosong,
// master key digenerate sekali dan disimpan di file lokal server-only
// berizin 600 (default: di samping file DB, `data/.tuyul-master-key`,
// sudah masuk .gitignore; bisa diarahkan lewat TUYUL_MASTER_KEY_FILE).
//
// Kredensial terikat per akun (user_id): key akun A tidak pernah
// terlihat/terpakai akun B. Key dari env server hanya fallback untuk
// akun legacy nobi (pemilik server), bukan untuk akun terdaftar lain.
//
// Tabel punya kolom `environment` ('testnet' | 'live') supaya siap
// diperluas, TAPI saat ini hanya baris 'testnet' yang pernah ditulis
// dan dibaca — live belum diaktifkan (butuh keputusan eksplisit nobi
// + pengaman tambahan, lihat README).
//
// Plaintext key/secret tidak pernah dikembalikan ke frontend, tidak
// dicatat di log/audit, dan hanya didekripsi di server/worker saat
// benar-benar dipakai untuk request testnet.

import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";

export type CredentialEnvironment = "testnet" | "live";

export interface ExchangeCredentials {
  apiKey: string;
  apiSecret: string;
}

export interface CredentialStatus {
  configured: boolean;
  /** 'settings' = dari halaman Pengaturan, 'env' = dari .env server. */
  source: "settings" | "env" | null;
  environment: "testnet";
  /** 4 karakter terakhir API key (bukan secret), untuk identifikasi. */
  apiKeyLast4: string | null;
}

const TABLE = "exchange_credentials";

// ------------------------------------------------------------- master key

function parseMasterKey(raw: string): Buffer | null {
  const value = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(value)) return Buffer.from(value, "hex");
  try {
    const buf = Buffer.from(value, "base64");
    if (buf.length === 32) return buf;
  } catch {
    /* abaikan */
  }
  return null;
}

function masterKeyFilePath(): string {
  const fromEnv = process.env.TUYUL_MASTER_KEY_FILE?.trim();
  if (fromEnv) return resolve(fromEnv);
  const dbPath = process.env.DB_PATH?.trim();
  const dir =
    dbPath && dbPath !== ":memory:" ? dirname(resolve(dbPath)) : resolve("data");
  return join(dir, ".tuyul-master-key");
}

/**
 * Ambil master key 32 byte. Urutan: env TUYUL_MASTER_KEY -> file lokal
 * (dibuat berizin 600 bila belum ada). Throw dengan pesan generik bila
 * env terisi tapi formatnya salah (nilai tidak pernah diecho).
 */
function masterKey(): Buffer {
  const fromEnv = process.env.TUYUL_MASTER_KEY?.trim();
  if (fromEnv) {
    const parsed = parseMasterKey(fromEnv);
    if (!parsed) {
      throw new Error(
        "TUYUL_MASTER_KEY tidak valid: isi hex 64 karakter atau base64 32 byte.",
      );
    }
    return parsed;
  }

  // Mode deploy serverless: tidak ada disk persisten, master key WAJIB
  // dari env. Jangan generate file yang akan hilang antar-instance
  // (key tersimpan jadi tidak bisa didekripsi).
  if (
    process.env.SUPABASE_URL?.trim() ||
    process.env.VERCEL ||
    process.env.TUYUL_DEPLOY === "1"
  ) {
    throw new Error(
      "TUYUL_MASTER_KEY wajib diisi di mode deploy (hex 64 karakter / base64 32 byte).",
    );
  }

  const file = masterKeyFilePath();
  try {
    const existing = parseMasterKey(readFileSync(file, "utf8"));
    if (existing) {
      try {
        chmodSync(file, 0o600);
      } catch {
        /* best effort */
      }
      return existing;
    }
    throw new Error("File master key lokal rusak formatnya.");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }

  const generated = randomBytes(32);
  mkdirSync(dirname(file), { recursive: true });
  try {
    // flag 'wx': jangan timpa file yang mungkin baru dibuat proses lain.
    writeFileSync(file, `${generated.toString("hex")}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    return generated;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      const existing = parseMasterKey(readFileSync(file, "utf8"));
      if (existing) return existing;
    }
    throw new Error("Gagal membuat file master key lokal di server.");
  }
}

// ------------------------------------------------------------ enkripsi

/** Format: v1:<iv b64url>:<authTag b64url>:<ciphertext b64url> */
export function encryptSecret(plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", masterKey(), iv);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return [
    "v1",
    iv.toString("base64url"),
    tag.toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(":");
}

export function decryptSecret(payload: string): string {
  const parts = payload.split(":");
  if (parts.length !== 4 || parts[0] !== "v1") {
    throw new Error("Data kredensial tersimpan tidak dikenali formatnya.");
  }
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      masterKey(),
      Buffer.from(parts[1], "base64url"),
    );
    decipher.setAuthTag(Buffer.from(parts[2], "base64url"));
    return Buffer.concat([
      decipher.update(Buffer.from(parts[3], "base64url")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    // Pesan generik: jangan bocorkan detail/nilai apa pun.
    throw new Error(
      "Kredensial tersimpan tidak bisa didekripsi (master key berubah?). Hapus lalu simpan ulang key testnet.",
    );
  }
}

// ----------------------------------------------------------------- tabel

export function ensureCredentialsTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${TABLE} (
      user_id       INTEGER NOT NULL DEFAULT 0,
      environment   TEXT NOT NULL CHECK (environment IN ('testnet','live')),
      api_key_enc   TEXT NOT NULL,
      secret_enc    TEXT NOT NULL,
      api_key_last4 TEXT NOT NULL,
      last_verified_at TEXT,
      created_at    TEXT NOT NULL,
      updated_at    TEXT NOT NULL,
      PRIMARY KEY (user_id, environment)
    );
  `);
  // Tabel lama: kolom verifikasi key (syarat trial Live masa depan).
  const cols = new Set(
    (db.prepare(`PRAGMA table_info(${TABLE})`).all() as { name: string }[]).map(
      (c) => c.name,
    ),
  );
  if (!cols.has("last_verified_at")) {
    db.exec(`ALTER TABLE ${TABLE} ADD COLUMN last_verified_at TEXT`);
  }
}

/**
 * Migrasi tabel kredensial lama (PK environment saja, satu pengguna)
 * ke per-akun: baris lama menjadi milik akun legacy. Idempoten;
 * baris hasil hidrasi snapshot lama (user_id default 0) juga diarahkan
 * ke akun legacy.
 */
export function migrateCredentialsTable(
  db: DatabaseSync,
  legacyUserId: number,
): void {
  if (!tableExists(db)) {
    ensureCredentialsTable(db);
    return;
  }
  const cols = new Set(
    (db.prepare(`PRAGMA table_info(${TABLE})`).all() as { name: string }[]).map(
      (c) => c.name,
    ),
  );
  if (!cols.has("user_id")) {
    db.exec(`
      CREATE TABLE ${TABLE}_new (
        user_id       INTEGER NOT NULL DEFAULT 0,
        environment   TEXT NOT NULL CHECK (environment IN ('testnet','live')),
        api_key_enc   TEXT NOT NULL,
        secret_enc    TEXT NOT NULL,
        api_key_last4 TEXT NOT NULL,
        last_verified_at TEXT,
        created_at    TEXT NOT NULL,
        updated_at    TEXT NOT NULL,
        PRIMARY KEY (user_id, environment)
      );
      INSERT INTO ${TABLE}_new
        (user_id, environment, api_key_enc, secret_enc, api_key_last4, last_verified_at, created_at, updated_at)
      SELECT ${Number(legacyUserId)}, environment, api_key_enc, secret_enc,
             api_key_last4, ${cols.has("last_verified_at") ? "last_verified_at" : "NULL"}, created_at, updated_at FROM ${TABLE};
      DROP TABLE ${TABLE};
      ALTER TABLE ${TABLE}_new RENAME TO ${TABLE};
    `);
    return;
  }
  db.prepare(
    `UPDATE ${TABLE} SET user_id = ? WHERE user_id IS NULL OR user_id = 0`,
  ).run(legacyUserId);
}

function tableExists(db: DatabaseSync): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(TABLE) as { name: string } | undefined;
  return Boolean(row);
}

interface CredentialRow {
  api_key_enc: string;
  secret_enc: string;
  api_key_last4: string;
}

function readRow(
  db: DatabaseSync,
  userId: number,
  environment: CredentialEnvironment,
): CredentialRow | null {
  if (!tableExists(db)) return null;
  const cols = new Set(
    (db.prepare(`PRAGMA table_info(${TABLE})`).all() as { name: string }[]).map(
      (c) => c.name,
    ),
  );
  // Tabel lama belum termigrasi (sebelum initDb): jangan tebak pemilik.
  if (!cols.has("user_id")) return null;
  const row = db
    .prepare(
      `SELECT api_key_enc, secret_enc, api_key_last4 FROM ${TABLE}
       WHERE user_id = ? AND environment = ?`,
    )
    .get(userId, environment) as CredentialRow | undefined;
  return row ?? null;
}

/** Validasi format key/secret Binance: alfanumerik (+ _ -), 16–128 char. */
export function validateCredentialValue(
  value: unknown,
  field: string,
): string {
  if (typeof value !== "string") {
    throw new Error(`${field} wajib diisi.`);
  }
  const trimmed = value.trim();
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(trimmed)) {
    throw new Error(
      `${field} tidak valid: harus 16–128 karakter huruf/angka tanpa spasi. Pastikan yang ditempel key TESTNET, bukan key live.`,
    );
  }
  return trimmed;
}

/**
 * Simpan kredensial TESTNET terenkripsi (menimpa yang lama).
 * Hanya environment 'testnet' yang diterima saat ini.
 */
export function saveTestnetCredentials(
  db: DatabaseSync,
  userId: number,
  credentials: ExchangeCredentials,
): void {
  ensureCredentialsTable(db);
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO ${TABLE} (user_id, environment, api_key_enc, secret_enc, api_key_last4, created_at, updated_at)
     VALUES (?, 'testnet', ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, environment) DO UPDATE SET
       api_key_enc = excluded.api_key_enc,
       secret_enc = excluded.secret_enc,
       api_key_last4 = excluded.api_key_last4,
       last_verified_at = NULL,
       updated_at = excluded.updated_at`,
  ).run(
    userId,
    encryptSecret(credentials.apiKey),
    encryptSecret(credentials.apiSecret),
    credentials.apiKey.slice(-4),
    now,
    now,
  );
}

/**
 * Catat key environment itu berhasil diverifikasi (tes koneksi signed
 * sukses). Key baru yang disimpan mereset catatan ini (belum
 * terverifikasi). Syarat aktivasi Trial Live masa depan membaca
 * last_verified_at baris 'live'; saat ini hanya testnet yang bisa
 * disimpan/diverifikasi karena Live global terkunci.
 */
export function markCredentialsVerified(
  db: DatabaseSync,
  userId: number,
  environment: CredentialEnvironment,
): void {
  ensureCredentialsTable(db);
  db.prepare(
    `UPDATE ${TABLE} SET last_verified_at = ? WHERE user_id = ? AND environment = ?`,
  ).run(new Date().toISOString(), userId, environment);
}

/** Hapus kredensial testnet dari pengaturan. True bila ada yang terhapus. */
export function deleteTestnetCredentials(
  db: DatabaseSync,
  userId: number,
): boolean {
  if (!tableExists(db)) return false;
  const result = db
    .prepare(`DELETE FROM ${TABLE} WHERE user_id = ? AND environment = 'testnet'`)
    .run(userId);
  return Number(result.changes) > 0;
}

/** Kredensial testnet dari pengaturan (terdekripsi, server/worker saja). */
export function getStoredTestnetCredentials(
  db: DatabaseSync,
  userId: number,
): ExchangeCredentials | null {
  const row = readRow(db, userId, "testnet");
  if (!row) return null;
  return {
    apiKey: decryptSecret(row.api_key_enc),
    apiSecret: decryptSecret(row.secret_enc),
  };
}

function envCredentials(): ExchangeCredentials | null {
  const apiKey = process.env.BINANCE_TESTNET_API_KEY?.trim();
  const apiSecret = process.env.BINANCE_TESTNET_API_SECRET?.trim();
  return apiKey && apiSecret ? { apiKey, apiSecret } : null;
}

/**
 * Kredensial testnet efektif: prioritas dari pengaturan, fallback env.
 * Throw (pesan generik) bila baris tersimpan ada tapi tidak bisa
 * didekripsi — pemanggil memutuskan fallback paper/env.
 */
export function resolveTestnetCredentials(
  db: DatabaseSync,
  userId: number,
  allowEnvFallback = false,
): { credentials: ExchangeCredentials; source: "settings" | "env" } | null {
  const stored = getStoredTestnetCredentials(db, userId);
  if (stored) return { credentials: stored, source: "settings" };
  // Env server milik operator: hanya akun legacy nobi yang boleh
  // memakainya, akun terdaftar lain wajib key sendiri dari Pengaturan.
  const fromEnv = allowEnvFallback ? envCredentials() : null;
  return fromEnv ? { credentials: fromEnv, source: "env" } : null;
}

/** Status aman untuk frontend: boolean + sumber + 4 char terakhir key. */
export function testnetCredentialStatus(
  db: DatabaseSync,
  userId: number,
  allowEnvFallback = false,
): CredentialStatus {
  const row = readRow(db, userId, "testnet");
  if (row) {
    return {
      configured: true,
      source: "settings",
      environment: "testnet",
      apiKeyLast4: row.api_key_last4,
    };
  }
  const fromEnv = allowEnvFallback ? envCredentials() : null;
  if (fromEnv) {
    return {
      configured: true,
      source: "env",
      environment: "testnet",
      apiKeyLast4: fromEnv.apiKey.slice(-4),
    };
  }
  return {
    configured: false,
    source: null,
    environment: "testnet",
    apiKeyLast4: null,
  };
}
