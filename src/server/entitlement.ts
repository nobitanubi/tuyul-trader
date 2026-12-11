// Paket / trial / feature-lock Tuyul Trader (server-only).
//
// SATU sumber kebenaran entitlement: accountEntitlement() dipakai
// profil, dashboard, bots, ekspor, /ctrl, engine, dan gate fitur
// (backtest/analitik/ekspor/Web Push). Jangan hitung kuota/tier di
// tempat lain.
//
// Katalog paket data-driven (entitlement_packages, diedit owner di
// /ctrl) di-seed idempoten dari keputusan nobi 2026-12-10:
// - Gratis: 5 bot Testnet, 0 bot Live.
// - Trial Live: 1 bot Live selama 3 hari, sekali per akun, dimulai
//   saat pengguna memilih mengaktifkan (bukan saat daftar). Setelah
//   habis bot berhenti membuka transaksi baru; posisi lama tidak
//   dipaksa tutup dan tetap dikawal TP/SL/manual.
// - Premium: 20 bot Live + 5 bot Testnet. Trial tidak menambah
//   kuota Premium. Harga/durasi Premium awal kosong (tidak dikarang);
//   owner mengisinya di katalog /ctrl dan checkout mengikutinya.
// - Mode Live GLOBAL masih terkunci: liveGlobalEnabled() konstanta
//   false (tanpa env toggle). Eksekusi/key/host Live tetap terkunci;
//   aktivasi trial menjawab 423 tanpa membakar trial. Logika aktivasi
//   masa depan (setelah global dibuka lewat perubahan kode + keputusan
//   eksplisit) ada di activateTrialLive() di bawah gerbang konstanta.

import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";

export type TierKey = "gratis" | "premium";
export type BotEnvironment = "testnet" | "live";
export type TrialStatus = "available" | "active" | "expired" | "not_applicable";
export type EngineSource = "dashboard" | "cron" | "worker";

/** Kuota bot lama per tier (accountTier.maxBots, kompatibilitas). */
export const TIER_LIMITS = { gratis: 5, premium: 20 } as const;
/** Kuota terpisah per environment. */
export const ENVIRONMENT_LIMITS = {
  gratis: { testnet: 5, live: 0 },
  premium: { testnet: 5, live: 20 },
} as const;
export const TRIAL_LIVE_BOTS = 1;
export const TRIAL_DURATION_MS = 72 * 60 * 60 * 1000;

export type PackageKey = "gratis" | "trial" | "premium";
export type PackageFeatureKey =
  | "worker24" | "backtestAdvanced" | "analyticsAdvanced"
  | "exportAdvanced" | "webPush";
export type PackageFeatures = Record<PackageFeatureKey, boolean>;
export interface EntitlementPackage {
  key: PackageKey;
  name: string;
  description: string;
  testnetQuota: number;
  liveQuota: number;
  durationDays: number | null;
  priceIdr: number | null;
  active: boolean;
  features: PackageFeatures;
  sortOrder: number;
  updatedAt: string | null;
}
export const PACKAGE_FEATURE_KEYS: PackageFeatureKey[] = [
  "worker24", "backtestAdvanced", "analyticsAdvanced", "exportAdvanced", "webPush",
];
const noFeatures = (): PackageFeatures => ({
  worker24: false, backtestAdvanced: false, analyticsAdvanced: false,
  exportAdvanced: false, webPush: false,
});
export const DEFAULT_ENTITLEMENT_PACKAGES: EntitlementPackage[] = [
  {
    key: "gratis", name: "Gratis",
    description: "Untuk mulai menjalankan bot Testnet.",
    testnetQuota: 5, liveQuota: 0, durationDays: null, priceIdr: 0,
    active: true, features: noFeatures(), sortOrder: 0, updatedAt: null,
  },
  {
    key: "trial", name: "Trial Live",
    description: "1 bot Live selama 3 hari, sekali per akun.",
    testnetQuota: 5, liveQuota: 1, durationDays: 3, priceIdr: 0,
    active: true,
    features: { ...noFeatures(), worker24: true },
    sortOrder: 1, updatedAt: null,
  },
  {
    key: "premium", name: "Premium",
    description: "Bayar manual QRIS/transfer bank, aktif setelah diverifikasi.",
    testnetQuota: 5, liveQuota: 20, durationDays: null, priceIdr: null,
    active: true,
    features: {
      worker24: true, backtestAdvanced: true, analyticsAdvanced: true,
      exportAdvanced: true, webPush: true,
    },
    sortOrder: 2, updatedAt: null,
  },
];

export class EntitlementPackageError extends Error {
  status = 400;
}

export const LIVE_LOCKED_REASON =
  "Mode Live masih terkunci di platform. Bot Testnet/paper tetap berjalan; trial tidak terbakar selama Live terkunci.";

/**
 * Gerbang global Live. KONSTANTA false — sengaja tanpa env toggle:
 * membuka Live butuh keputusan eksplisit + pengaman tambahan
 * (konfirmasi mode live, key trading-only tanpa withdraw, batas
 * risiko, stop darurat) dan perubahan kode yang ditinjau.
 */
export function liveGlobalEnabled(): boolean {
  return false;
}

export function maxBotsPerAccount(): number {
  const raw = Number(process.env.TUYUL_MAX_BOTS_PER_ACCOUNT);
  return Number.isInteger(raw) && raw >= 1 && raw <= 1000 ? raw : 20;
}

export function normalizeTier(value: unknown): TierKey {
  return typeof value === "string" && value.trim().toLowerCase() === "premium"
    ? "premium"
    : "gratis";
}

/** Label kanonis untuk kolom users.tier (bukan nama tampil katalog). */
export function tierLabel(key: TierKey): string {
  return key === "premium" ? "Premium" : "Gratis";
}

export function normalizeBotEnvironment(value: unknown): BotEnvironment {
  return value === "live" ? "live" : "testnet";
}

// ------------------------------------------------------------------ skema

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  try {
    return new Set(
      (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
        (c) => c.name,
      ),
    );
  } catch {
    return new Set();
  }
}

/**
 * Skema paket/trial (idempoten). WAJIB dipanggil sebelum hidrasi
 * snapshot lama supaya kolomnya ada saat baris lama dimasukkan:
 * baris snapshot lama tanpa kolom baru mendapat default aman
 * (trial belum dipakai, bot lama = testnet). Snapshot baru ikut
 * membawa kolom ini (serializeDb SELECT *), round-trip aman.
 * Katalog entitlement_packages di-seed INSERT OR IGNORE: edit owner
 * yang sudah tersimpan tidak pernah ditimpa seed.
 */
export function ensureEntitlementSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS entitlement_packages (
      key TEXT PRIMARY KEY CHECK (key IN ('gratis','trial','premium')),
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      testnet_quota INTEGER NOT NULL DEFAULT 0,
      live_quota INTEGER NOT NULL DEFAULT 0,
      duration_days INTEGER,
      price_idr INTEGER,
      active INTEGER NOT NULL DEFAULT 1,
      features_json TEXT NOT NULL DEFAULT '{}',
      sort_order INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS trial_live_key_hashes (
      api_key_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      action TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
  `);
  const seed = db.prepare(
    `INSERT OR IGNORE INTO entitlement_packages
       (key,name,description,testnet_quota,live_quota,duration_days,price_idr,active,features_json,sort_order,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,NULL)`,
  );
  for (const pkg of DEFAULT_ENTITLEMENT_PACKAGES) {
    seed.run(pkg.key, pkg.name, pkg.description, pkg.testnetQuota, pkg.liveQuota,
      pkg.durationDays, pkg.priceIdr, pkg.active ? 1 : 0,
      JSON.stringify(pkg.features), pkg.sortOrder);
  }
  const userCols = tableColumns(db, "users");
  if (userCols.size > 0) {
    if (!userCols.has("trial_live_started_at")) {
      db.exec("ALTER TABLE users ADD COLUMN trial_live_started_at TEXT");
    }
    if (!userCols.has("trial_live_expires_at")) {
      db.exec("ALTER TABLE users ADD COLUMN trial_live_expires_at TEXT");
    }
    if (!userCols.has("trial_live_reset_at")) {
      db.exec("ALTER TABLE users ADD COLUMN trial_live_reset_at TEXT");
    }
    if (!userCols.has("trial_live_reset_count")) {
      db.exec(
        "ALTER TABLE users ADD COLUMN trial_live_reset_count INTEGER NOT NULL DEFAULT 0",
      );
    }
    if (!userCols.has("tier_expires_at")) {
      db.exec("ALTER TABLE users ADD COLUMN tier_expires_at TEXT");
    }
  }
  const botCols = tableColumns(db, "bots");
  if (botCols.size > 0 && !botCols.has("environment")) {
    db.exec(
      "ALTER TABLE bots ADD COLUMN environment TEXT NOT NULL DEFAULT 'testnet' " +
        "CHECK (environment IN ('testnet','live'))",
    );
  }
  const credCols = tableColumns(db, "exchange_credentials");
  if (credCols.size > 0 && !credCols.has("last_verified_at")) {
    db.exec("ALTER TABLE exchange_credentials ADD COLUMN last_verified_at TEXT");
  }
}

// ------------------------------------------------------- katalog paket

interface PackageRow {
  key: string; name: string; description: string;
  testnet_quota: number; live_quota: number;
  duration_days: number | null; price_idr: number | null;
  active: number; features_json: string; sort_order: number;
  updated_at: string | null;
}

function sanitizeFeatures(value: unknown, fallback: PackageFeatures): PackageFeatures {
  const out = { ...fallback };
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const key of PACKAGE_FEATURE_KEYS) {
    const v = (value as Record<string, unknown>)[key];
    if (typeof v === "boolean") out[key] = v;
  }
  return out;
}

function rowToPackage(row: PackageRow): EntitlementPackage {
  const fallback = DEFAULT_ENTITLEMENT_PACKAGES.find((p) => p.key === row.key)
    ?? DEFAULT_ENTITLEMENT_PACKAGES[0];
  let parsed: unknown = null;
  try { parsed = JSON.parse(row.features_json || "{}"); } catch { /* fallback */ }
  const clampQuota = (v: unknown, fb: number) =>
    Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 100 ? (v as number) : fb;
  return {
    key: fallback.key,
    name: typeof row.name === "string" && row.name.trim() ? row.name : fallback.name,
    description: typeof row.description === "string" ? row.description : fallback.description,
    testnetQuota: clampQuota(row.testnet_quota, fallback.testnetQuota),
    liveQuota: clampQuota(row.live_quota, fallback.liveQuota),
    durationDays: Number.isInteger(row.duration_days) && (row.duration_days as number) > 0
      ? row.duration_days : fallback.durationDays,
    priceIdr: Number.isInteger(row.price_idr) && (row.price_idr as number) >= 0
      ? row.price_idr : fallback.priceIdr,
    // Gratis adalah paket dasar: tidak pernah nonaktif (user existing aman).
    active: fallback.key === "gratis" ? true : row.active === 1,
    features: sanitizeFeatures(parsed, fallback.features),
    sortOrder: Number.isInteger(row.sort_order) ? row.sort_order : fallback.sortOrder,
    updatedAt: row.updated_at ?? null,
  };
}

/** Katalog tiga paket dari server; seed idempoten bila tabel kosong. */
export function listEntitlementPackages(db: DatabaseSync): EntitlementPackage[] {
  ensureEntitlementSchema(db);
  const rows = db.prepare(
    "SELECT * FROM entitlement_packages ORDER BY sort_order, key",
  ).all() as unknown as PackageRow[];
  const byKey = new Map(rows.map((r) => [r.key, rowToPackage(r)]));
  return DEFAULT_ENTITLEMENT_PACKAGES
    .map((d) => byKey.get(d.key) ?? { ...d, features: { ...d.features } })
    .sort((a, b) => a.sortOrder - b.sortOrder);
}

export function entitlementPackage(
  db: DatabaseSync, key: PackageKey,
): EntitlementPackage {
  return listEntitlementPackages(db).find((p) => p.key === key)
    ?? { ...DEFAULT_ENTITLEMENT_PACKAGES.find((p) => p.key === key)! };
}

export interface EntitlementPackagePatch {
  name?: string;
  description?: string;
  testnetQuota?: number;
  liveQuota?: number;
  durationDays?: number | null;
  priceIdr?: number | null;
  active?: boolean;
  features?: Partial<PackageFeatures>;
  sortOrder?: number;
}

const pkgBad = (msg: string): EntitlementPackageError =>
  new EntitlementPackageError(msg);

function cleanPkgText(value: unknown, label: string, max: number, allowEmpty = false): string {
  if (typeof value !== "string") throw pkgBad(`${label} harus berupa teks`);
  const text = value.trim();
  if (!allowEmpty && !text) throw pkgBad(`${label} wajib diisi`);
  if (text.length > max) throw pkgBad(`${label} maksimal ${max} karakter`);
  if (/[\u0000-\u001f\u007f<>]/.test(text)) throw pkgBad(`${label} mengandung karakter tidak aman`);
  return text;
}

/**
 * Edit katalog paket oleh owner. Invariant: Gratis tidak bisa
 * dinonaktifkan; fitur pengaman (2FA/recovery/Stop Darurat/TP-SL/
 * tutup manual) bukan bagian katalog sehingga tidak bisa dikunci;
 * Live global tetap konstanta terkunci di luar katalog.
 */
export function updateEntitlementPackage(
  db: DatabaseSync,
  key: string,
  patch: EntitlementPackagePatch,
  actorId: number | null,
): EntitlementPackage {
  if (key !== "gratis" && key !== "trial" && key !== "premium") {
    throw pkgBad("Paket tidak dikenal");
  }
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw pkgBad("Data paket tidak valid");
  }
  const current = entitlementPackage(db, key);
  const next: EntitlementPackage = { ...current, features: { ...current.features } };
  if ("name" in patch) next.name = cleanPkgText(patch.name, "Nama paket", 60);
  if ("description" in patch) {
    next.description = cleanPkgText(patch.description, "Deskripsi paket", 240, true);
  }
  for (const field of ["testnetQuota", "liveQuota"] as const) {
    if (field in patch) {
      const v = patch[field];
      if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > 100) {
        throw pkgBad(`Kuota ${field === "testnetQuota" ? "Testnet" : "Live"} harus bilangan bulat 0-100`);
      }
      next[field] = v as number;
    }
  }
  if ("durationDays" in patch) {
    const v = patch.durationDays;
    if (key === "gratis") {
      if (v !== null && v !== undefined) throw pkgBad("Paket Gratis tidak punya durasi");
      next.durationDays = null;
    } else if (key === "trial") {
      if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > 365) {
        throw pkgBad("Durasi Trial harus bilangan bulat 1-365 hari");
      }
      next.durationDays = v as number;
    } else if (v === null) {
      next.durationDays = null;
    } else if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > 3650) {
      throw pkgBad("Durasi Premium harus bilangan bulat 1-3650 hari atau kosong");
    } else next.durationDays = v as number;
  }
  if ("priceIdr" in patch) {
    const v = patch.priceIdr;
    if (key !== "premium") {
      if (v !== null && v !== 0) throw pkgBad(`Paket ${current.name} tidak berbayar`);
      next.priceIdr = 0;
    } else if (v === null) {
      next.priceIdr = null;
    } else if (!Number.isInteger(v) || (v as number) < 1000 || (v as number) > 100_000_000) {
      throw pkgBad("Harga Premium harus bilangan bulat Rp1.000-Rp100.000.000 atau kosong");
    } else next.priceIdr = v as number;
  }
  if ("active" in patch) {
    if (typeof patch.active !== "boolean") throw pkgBad("active harus boolean");
    if (key === "gratis" && !patch.active) {
      throw pkgBad("Paket Gratis adalah paket dasar dan tidak bisa dinonaktifkan");
    }
    next.active = patch.active;
  }
  if ("sortOrder" in patch) {
    if (!Number.isInteger(patch.sortOrder) || Math.abs(patch.sortOrder as number) > 1000) {
      throw pkgBad("Urutan tampil harus bilangan bulat");
    }
    next.sortOrder = patch.sortOrder as number;
  }
  if ("features" in patch) {
    const f = patch.features;
    if (!f || typeof f !== "object" || Array.isArray(f)) throw pkgBad("Fitur paket tidak valid");
    for (const k of Object.keys(f)) {
      if (!(PACKAGE_FEATURE_KEYS as string[]).includes(k)) {
        throw pkgBad(`Fitur ${k} tidak bisa diatur lewat katalog (fitur pengaman selalu tersedia)`);
      }
      if (typeof (f as Record<string, unknown>)[k] !== "boolean") {
        throw pkgBad(`Fitur ${k} harus boolean`);
      }
    }
    next.features = sanitizeFeatures(f, current.features);
  }
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE entitlement_packages SET name=?, description=?, testnet_quota=?,
       live_quota=?, duration_days=?, price_idr=?, active=?, features_json=?,
       sort_order=?, updated_at=? WHERE key=?`,
  ).run(next.name, next.description, next.testnetQuota, next.liveQuota,
    next.durationDays, next.priceIdr, next.active ? 1 : 0,
    JSON.stringify(next.features), next.sortOrder, now, key);
  try {
    db.prepare(
      "INSERT INTO audit_log (user_id, action, detail, created_at) VALUES (?, 'ctrl.package_updated', ?, ?)",
    ).run(actorId, JSON.stringify({
      packageKey: key, name: next.name,
      testnetQuota: next.testnetQuota, liveQuota: next.liveQuota,
      durationDays: next.durationDays, priceIdr: next.priceIdr,
      active: next.active, features: next.features,
    }), now);
  } catch { /* audit tidak menggagalkan edit katalog */ }
  return entitlementPackage(db, key);
}

// ------------------------------------------------------------- entitlement

export interface EntitlementQuota {
  max: number;
  used: number;
  remaining: number;
  overQuota: boolean;
}

export interface FeatureAccess {
  allowed: boolean;
  reason: string | null;
}

export interface AccountEntitlement {
  tier: { key: TierKey; label: string; grantedAt: string | null; expiresAt: string | null; expired: boolean };
  quotas: { testnet: EntitlementQuota; live: EntitlementQuota };
  trial: {
    status: TrialStatus;
    startedAt: string | null;
    expiresAt: string | null;
    resetAt: string | null;
    resetCount: number;
    canActivate: boolean;
    /** Status katalog Paket Trial (halaman Paket /ctrl), sumber tombol aktivasi. */
    packageActive: boolean;
    packageName: string;
    /** Tombol tersedia bila katalog Trial aktif dan trial akun masih tersedia. */
    buttonAvailable: boolean;
    durationDays: number;
    liveQuota: number;
    lockReason: string | null;
    requirements: { key: string; label: string; status: string }[];
  };
  live: {
    globalEnabled: false;
    globalLocked: true;
    canCreateLive: false;
    canExecute: false;
    reason: string;
  };
  features: {
    worker24: FeatureAccess;
    backtestAdvanced: FeatureAccess;
    analyticsAdvanced: FeatureAccess;
    exportAdvanced: FeatureAccess;
    webPush: FeatureAccess;
  };
  packages: EntitlementPackage[];
}

const quota = (max: number, used: number): EntitlementQuota => ({
  max,
  used,
  remaining: Math.max(0, max - used),
  overQuota: used > max,
});

const featureAccess = (
  allowed: boolean, label: string, packageName: string,
): FeatureAccess => allowed
  ? { allowed: true, reason: null }
  : { allowed: false, reason: `${label} tidak termasuk paket aktif. Tersedia pada paket ${packageName} bila diaktifkan pemilik.` };

function toMs(now: Date | number | string | undefined): number {
  if (now === undefined) return Date.now();
  const ms = now instanceof Date ? now.getTime() : typeof now === "number" ? now : Date.parse(now);
  return Number.isFinite(ms) ? ms : Date.now();
}

interface EntitlementUserRow {
  tier: string | null;
  tier_granted_at: string | null;
  tier_expires_at: string | null;
  trial_live_started_at: string | null;
  trial_live_expires_at: string | null;
  trial_live_reset_at: string | null;
  trial_live_reset_count: number | null;
}

/**
 * Entitlement akun pada waktu `now` (default sekarang), dari katalog
 * entitlement_packages. Premium lama tanpa tier_granted_at adalah
 * label semu -> Gratis (aturan lama). Trial aktif memakai kuota
 * paket Trial; Premium tidak ditambah trial. Menonaktifkan paket
 * Premium/Trial tidak mencabut entitlement user existing (hanya
 * menghentikan penjualan/aktivasi baru).
 */
export function accountEntitlement(
  db: DatabaseSync,
  accountId: number,
  now?: Date | number | string,
): AccountEntitlement {
  ensureEntitlementSchema(db);
  const packages = listEntitlementPackages(db);
  const pkg = (k: PackageKey) => packages.find((x) => x.key === k)!;
  const nowMs = toMs(now);
  let row: EntitlementUserRow | undefined;
  const userCols = tableColumns(db, "users");
  if (userCols.size > 0) {
    const pick = (col: string) => (userCols.has(col) ? col : `NULL AS ${col}`);
    row = db
      .prepare(
        `SELECT ${pick("tier")}, ${pick("tier_granted_at")}, ${pick("tier_expires_at")},
                trial_live_started_at, trial_live_expires_at,
                trial_live_reset_at, trial_live_reset_count
         FROM users WHERE id = ?`,
      )
      .get(accountId) as EntitlementUserRow | undefined;
  }
  const tierExpiresMs = row?.tier_expires_at ? Date.parse(row.tier_expires_at) : NaN;
  const tierExpired = Boolean(
    row && normalizeTier(row.tier) === "premium" && row.tier_granted_at &&
    Number.isFinite(tierExpiresMs) && tierExpiresMs <= nowMs,
  );
  const key: TierKey =
    row && normalizeTier(row.tier) === "premium" && row.tier_granted_at && !tierExpired
      ? "premium"
      : "gratis";
  const premium = key === "premium";

  const startedAt = row?.trial_live_started_at ?? null;
  const expiresAt = row?.trial_live_expires_at ?? null;
  const expiresMs = expiresAt ? Date.parse(expiresAt) : NaN;
  let trialStatus: TrialStatus;
  if (premium) trialStatus = "not_applicable";
  else if (!startedAt) trialStatus = "available";
  else if (Number.isFinite(expiresMs) && expiresMs > nowMs) trialStatus = "active";
  else trialStatus = "expired";
  const trialActive = trialStatus === "active";

  let usedTestnet = 0;
  let usedLive = 0;
  if (tableColumns(db, "bots").size > 0) {
    const counts = db
      .prepare(
        `SELECT environment, COUNT(*) AS c FROM bots
         WHERE user_id = ? GROUP BY environment`,
      )
      .all(accountId) as { environment: string | null; c: number }[];
    for (const c of counts) {
      if (c.environment === "live") usedLive += c.c;
      else usedTestnet += c.c;
    }
  }

  const cap = maxBotsPerAccount();
  const effectivePkg = premium ? pkg("premium") : trialActive ? pkg("trial") : pkg("gratis");
  const testnetMax = Math.min(effectivePkg.testnetQuota, cap);
  const liveMax = Math.min(effectivePkg.liveQuota, cap);

  let liveKeyVerified = false;
  if (tableColumns(db, "exchange_credentials").has("last_verified_at")) {
    const cred = db
      .prepare(
        `SELECT last_verified_at FROM exchange_credentials
         WHERE user_id = ? AND environment = 'live'`,
      )
      .get(accountId) as { last_verified_at: string | null } | undefined;
    liveKeyVerified = Boolean(cred?.last_verified_at);
  }
  const globalEnabled = liveGlobalEnabled();
  const canActivate =
    globalEnabled && pkg("trial").active && trialStatus === "available" && liveKeyVerified;
  const lockReason = premium
    ? `Paket ${pkg("premium").name} sudah termasuk kuota Live; trial tidak perlu diaktifkan dan tidak menambah kuota.`
    : trialStatus === "active"
      ? `${pkg("trial").name} sedang aktif.`
      : trialStatus === "expired"
        ? `${pkg("trial").name} sudah pernah dipakai dan habis. Hubungi pemilik platform bila perlu reset.`
        : !pkg("trial").active
          ? `${pkg("trial").name} sedang dinonaktifkan pemilik platform.`
          : !globalEnabled
            ? LIVE_LOCKED_REASON
            : !liveKeyVerified
              ? "Simpan dan verifikasi API key Live (trading-only, withdraw mati) dulu sebelum mengaktifkan trial."
              : null;

  const featureAllowed = (f: PackageFeatureKey): boolean =>
    premium
      ? pkg("premium").features[f]
      : pkg("gratis").features[f] || (trialActive && pkg("trial").features[f]);
  const featurePkgName = (f: PackageFeatureKey): string =>
    pkg("premium").features[f] ? pkg("premium").name
      : pkg("trial").features[f] ? pkg("trial").name : pkg("gratis").name;

  return {
    packages,
    tier: {
      key,
      label: pkg(key).name,
      grantedAt: premium ? row?.tier_granted_at ?? null : null,
      expiresAt: premium ? row?.tier_expires_at ?? null : null,
      expired: tierExpired,
    },
    quotas: {
      testnet: quota(testnetMax, usedTestnet),
      live: quota(liveMax, usedLive),
    },
    trial: {
      status: trialStatus,
      startedAt,
      expiresAt,
      resetAt: row?.trial_live_reset_at ?? null,
      resetCount: row?.trial_live_reset_count ?? 0,
      canActivate,
      packageActive: pkg("trial").active,
      packageName: pkg("trial").name,
      buttonAvailable: pkg("trial").active && trialStatus === "available",
      durationDays: pkg("trial").durationDays ?? 3,
      liveQuota: pkg("trial").liveQuota,
      lockReason,
      requirements: [
        {
          key: "trial_package_active",
          label: `Paket ${pkg("trial").name} aktif di katalog platform`,
          status: pkg("trial").active ? "met" : "unmet",
        },
        {
          key: "live_global_enabled",
          label: "Mode Live dibuka platform",
          status: globalEnabled ? "met" : "unmet",
        },
        {
          key: "trial_unused",
          label: `${pkg("trial").name} belum pernah dipakai`,
          status:
            trialStatus === "available" || trialStatus === "active"
              ? "met"
              : "unmet",
        },
        {
          key: "live_key_verified",
          label: "API key Live terverifikasi (trading-only, withdraw mati)",
          status: liveKeyVerified ? "met" : "unmet",
        },
      ],
    },
    live: {
      globalEnabled: false,
      globalLocked: true,
      canCreateLive: false,
      canExecute: false,
      reason: LIVE_LOCKED_REASON,
    },
    features: {
      worker24: featureAllowed("worker24")
        ? trialActive && !premium && !pkg("gratis").features.worker24
          ? { allowed: true, reason: `${pkg("trial").name} aktif: worker 24 jam hanya membuka posisi untuk bot Live; bot Testnet exit-only di worker.` }
          : { allowed: true, reason: null }
        : { allowed: false, reason: "Worker 24 jam tidak termasuk paket aktif. Bot tetap jalan saat dashboard dibuka/cron, dan di worker hanya mengawal exit." },
      backtestAdvanced: featureAccess(featureAllowed("backtestAdvanced"), "Backtest lanjutan (walk-forward & candle lebih banyak)", featurePkgName("backtestAdvanced")),
      analyticsAdvanced: featureAccess(featureAllowed("analyticsAdvanced"), "Analitik lanjutan", featurePkgName("analyticsAdvanced")),
      exportAdvanced: featureAccess(featureAllowed("exportAdvanced"), "Ekspor lanjutan (JSON & rentang panjang)", featurePkgName("exportAdvanced")),
      webPush: featureAccess(featureAllowed("webPush"), "Web Push", featurePkgName("webPush")),
    },
  };
}

export function isPremium(entitlement: AccountEntitlement): boolean {
  return entitlement.tier.key === "premium";
}

/** Pesan kuota per environment, atau null bila masih boleh buat bot. */
export function environmentQuotaError(
  entitlement: AccountEntitlement,
  environment: BotEnvironment,
): string | null {
  const q = entitlement.quotas[environment];
  if (q.used < q.max) return null;
  const envLabel = environment === "live" ? "Live" : "Testnet";
  return (
    `Kuota bot ${envLabel} paket ${entitlement.tier.label} tercapai ` +
    `(maksimal ${q.max} bot ${envLabel}, terpakai ${q.used}). Hapus bot ${envLabel} lama dulu.`
  );
}

// ------------------------------------------------------- gate entry engine

export interface EntryGateBlock {
  code:
    | "live_global_locked"
    | "live_no_entitlement"
    | "trial_expired"
    | "over_quota"
    | "worker24_locked";
  reason: string;
}

/**
 * Bolehkan bot ini MEMBUKA posisi (entry) pada tick dari `source`?
 * Mengembalikan null bila boleh, atau alasan blokir. Penutupan
 * (TP/SL/trailing/partial/reversal/manual/darurat) TIDAK pernah
 * melewati gate ini.
 *
 * `botRankInEnvironment` = peringkat bot (1-based, urut id) di antara
 * bot environment yang sama milik akun: bot di luar kuota (mis.
 * setelah downgrade/trial habis) exit-only, bot dalam kuota tetap
 * jalan — grandfather tanpa menghapus/menutup paksa.
 */
export function entryGateBlock(input: {
  entitlement: AccountEntitlement;
  environment: BotEnvironment;
  source: EngineSource;
  botRankInEnvironment: number;
}): EntryGateBlock | null {
  const { entitlement, environment, source, botRankInEnvironment } = input;
  const premium = isPremium(entitlement);
  const trialActive = entitlement.trial.status === "active";

  if (environment === "live") {
    // Urutan: kunci global dulu (keadaan sekarang), lalu entitlement.
    if (!liveGlobalEnabled()) {
      return { code: "live_global_locked", reason: LIVE_LOCKED_REASON };
    }
    if (entitlement.quotas.live.max <= 0) {
      return entitlement.trial.status === "expired"
        ? {
            code: "trial_expired",
            reason:
              "Trial Live sudah habis: bot Live tidak membuka transaksi baru. Posisi lama tidak dipaksa tutup; exit otomatis berjalan saat tick berjalan, harga+kurs segar, dan Stop global tidak aktif (Pause tidak menghentikan exit), tutup manual tetap bisa.",
          }
        : {
            code: "live_no_entitlement",
            reason:
              "Paket ini tidak punya kuota bot Live. Aktifkan Trial Live atau upgrade Premium untuk membuka posisi Live.",
          };
    }
  }

  const q = entitlement.quotas[environment];
  if (botRankInEnvironment > q.max) {
    return {
      code: "over_quota",
      reason:
        `Bot ${environment === "live" ? "Live" : "Testnet"} ini di luar kuota paket ` +
        `${entitlement.tier.label} (${q.used}/${q.max} terpakai): tidak membuka transaksi baru, ` +
        "posisi lama tidak dipaksa tutup; exit otomatis berjalan saat tick berjalan, harga+kurs segar, dan Stop global tidak aktif, tutup manual tetap bisa.",
    };
  }

  if (source === "worker") {
    // Entry 24 jam: Premium bot apa pun dalam kuota; Trial aktif
    // khusus bot Live. Selain itu exit-only di worker (dashboard/cron
    // Testnet dalam kuota tetap boleh entry).
    const gratisWorker = entitlement.packages
      ?.find((p) => p.key === "gratis")?.features.worker24;
    const workerEntryAllowed = entitlement.features.worker24.allowed &&
      (premium || gratisWorker || (trialActive && environment === "live"));
    if (!workerEntryAllowed) {
      return {
        code: "worker24_locked",
        reason:
          "Worker 24 jam tidak membuka posisi untuk bot ini (fitur Premium, atau bot Live selama Trial aktif). " +
          "Di worker bot ini exit-only; entry Testnet tetap jalan saat dashboard dibuka/cron.",
      };
    }
  }
  return null;
}

// ------------------------------------------------------------ aktivasi trial

export type TrialActivationResult =
  | { ok: true; alreadyActive: boolean; entitlement: AccountEntitlement }
  | { ok: false; status: number; error: string; entitlement: AccountEntitlement };

/**
 * Aktivasi Trial Live.
 *
 * Keadaan sekarang (Live global terkunci): TIDAK menulis apa pun dan
 * trial tidak terbakar — pemanggil menjawab 423. Bila trial sudah
 * ter-seed aktif, jawab idempoten tanpa memperpanjang.
 *
 * Logika masa depan setelah global dibuka (perubahan kode): Premium
 * tidak mengonsumsi trial; trial habis -> 409; key Live terverifikasi
 * wajib; update atomik hanya bila started masih NULL; expiry = aktivasi + durationDays katalog Trial;
 * audit trial.activated. Cabang itu tidak terjangkau selama
 * liveGlobalEnabled() konstanta false.
 */
export function activateTrialLive(
  db: DatabaseSync,
  accountId: number,
  now?: Date | number | string,
): TrialActivationResult {
  const nowMs = toMs(now);
  const entitlement = accountEntitlement(db, accountId, nowMs);
  if (entitlement.trial.status === "active") {
    return { ok: true, alreadyActive: true, entitlement };
  }
  const trialPkg = entitlementPackage(db, "trial");
  if (!trialPkg.active) {
    return { ok: false, status: 409, error: `${trialPkg.name} sedang dinonaktifkan pemilik platform.`, entitlement };
  }
  if (!liveGlobalEnabled()) {
    return { ok: false, status: 423, error: LIVE_LOCKED_REASON, entitlement };
  }
  // --- tidak terjangkau selama Live global terkunci ---
  if (isPremium(entitlement)) {
    return { ok: true, alreadyActive: false, entitlement };
  }
  if (entitlement.trial.status === "expired") {
    return {
      ok: false,
      status: 409,
      error: "Trial Live sudah pernah dipakai dan habis.",
      entitlement,
    };
  }
  const cred = db
    .prepare(
      `SELECT last_verified_at FROM exchange_credentials
       WHERE user_id = ? AND environment = 'live'`,
    )
    .get(accountId) as { last_verified_at: string | null } | undefined;
  if (!cred?.last_verified_at) {
    return {
      ok: false,
      status: 409,
      error:
        "Simpan dan verifikasi API key Live (trading-only, withdraw mati) dulu sebelum mengaktifkan trial.",
      entitlement,
    };
  }
  const keyHashRow = (() => { try {
    return db.prepare("SELECT api_key_hash FROM exchange_credentials WHERE user_id=? AND environment='live'")
      .get(accountId) as { api_key_hash: string | null } | undefined;
  } catch { return undefined; } })();
  if (keyHashRow?.api_key_hash) {
    ensureEntitlementSchema(db);
    const claimed = db.prepare("SELECT user_id FROM trial_live_key_hashes WHERE api_key_hash=?")
      .get(keyHashRow.api_key_hash) as { user_id: number } | undefined;
    if (claimed && claimed.user_id !== accountId) {
      return { ok: false, status: 409, error: "API key ini sudah pernah dipakai memulai Trial Live di akun lain.", entitlement };
    }
    db.prepare("INSERT OR IGNORE INTO trial_live_key_hashes(api_key_hash,user_id,created_at) VALUES(?,?,?)")
      .run(keyHashRow.api_key_hash, accountId, new Date(nowMs).toISOString());
  }
  const startedAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + (trialPkg.durationDays ?? 3) * 24 * 60 * 60 * 1000).toISOString();
  const updated = db
    .prepare(
      `UPDATE users SET trial_live_started_at = ?, trial_live_expires_at = ?
       WHERE id = ? AND trial_live_started_at IS NULL`,
    )
    .run(startedAt, expiresAt, accountId);
  if (Number(updated.changes) === 0) {
    // Balapan aktivasi bersamaan: yang menang yang tercatat.
    const fresh = accountEntitlement(db, accountId, nowMs);
    return fresh.trial.status === "active"
      ? { ok: true, alreadyActive: true, entitlement: fresh }
      : {
          ok: false,
          status: 409,
          error: "Trial Live sudah pernah dipakai dan habis.",
          entitlement: fresh,
        };
  }
  try {
    db.prepare(
      "INSERT INTO audit_log (user_id, action, detail, created_at) VALUES (?, 'trial.activated', ?, ?)",
    ).run(accountId, JSON.stringify({ startedAt, expiresAt }), startedAt);
  } catch { /* audit tidak boleh menggagalkan aktivasi */ }
  return {
    ok: true,
    alreadyActive: false,
    entitlement: accountEntitlement(db, accountId, nowMs),
  };
}

/**
 * Tombol "Aktifkan paket trial" di /ctrl Pengguna. Owner hanya
 * memeriksa kesiapan aktivasi target; hitungan TIDAK dimulai dari
 * sini karena aktivasi final wajib ditekan pengguna sendiri setelah
 * Live global dibuka dan API key Live-nya terverifikasi. Semua
 * penolakan tidak membakar trial dan tercatat audit.
 */
export function requestTrialActivationByCtrl(
  db: DatabaseSync,
  actorId: number,
  targetId: number,
  targetUsername: string,
  now?: Date | number | string,
): TrialActivationResult {
  const nowMs = toMs(now);
  const entitlement = accountEntitlement(db, targetId, nowMs);
  const trial = entitlement.trial;
  const blocked = (status: number, code: string, error: string): TrialActivationResult => {
    try {
      db.prepare(
        "INSERT INTO audit_log (user_id, action, detail, created_at) VALUES (?, 'ctrl.trial_activate_blocked', ?, ?)",
      ).run(actorId, JSON.stringify({
        username: targetUsername, code, packageActive: trial.packageActive,
      }), new Date(nowMs).toISOString());
    } catch { /* audit tidak boleh mengubah hasil kesiapan */ }
    return { ok: false, status, error, entitlement };
  };
  if (trial.status === "active") return { ok: true, alreadyActive: true, entitlement };
  if (!trial.packageActive) {
    return blocked(409, "trial_package_inactive",
      `Paket ${trial.packageName} sedang dinonaktifkan di katalog Paket, jadi tombol aktivasi tidak tersedia.`);
  }
  if (trial.status === "not_applicable") {
    return blocked(409, "trial_not_applicable",
      trial.lockReason ?? "Paket aktif pengguna sudah termasuk kuota Live; trial tidak perlu diaktifkan.");
  }
  if (trial.status === "expired") {
    return blocked(409, "trial_expired",
      trial.lockReason ?? "Trial sudah pernah dipakai dan habis.");
  }
  if (!liveGlobalEnabled()) {
    return blocked(423, "live_global_locked",
      `Paket ${trial.packageName} aktif di katalog, tetapi Live global masih terkunci. Trial belum dimulai dan tidak terbakar.`);
  }
  if (!trial.canActivate) {
    return blocked(409, "trial_requirements_unmet",
      trial.lockReason ?? "Syarat aktivasi trial belum terpenuhi.");
  }
  return blocked(409, "final_activation_required",
    "Semua syarat terpenuhi. Hitungan trial baru dimulai saat pengguna sendiri menekan aktivasi final di aplikasinya.");
}

/**
 * Hook persiapan Live: satu API key exchange hanya boleh memulai
 * trial sekali di seluruh platform. Hanya hash SHA-256 yang disimpan
 * (indeks unik = PRIMARY KEY). Live tetap terkunci; fungsi ini hanya
 * dipanggil cabang aktivasi masa depan / mode tes.
 */
export function claimTrialLiveApiKey(
  db: DatabaseSync, userId: number, apiKey: string,
): { ok: true; apiKeyHash: string } | { ok: false; status: 409; error: string } {
  ensureEntitlementSchema(db);
  const apiKeyHash = createHash("sha256").update(apiKey.trim()).digest("hex");
  const existing = db.prepare("SELECT user_id FROM trial_live_key_hashes WHERE api_key_hash=?")
    .get(apiKeyHash) as { user_id: number } | undefined;
  if (existing && existing.user_id !== userId) {
    return { ok: false, status: 409, error: "API key ini sudah pernah dipakai memulai Trial Live di akun lain." };
  }
  db.prepare("INSERT OR IGNORE INTO trial_live_key_hashes(api_key_hash,user_id,created_at) VALUES(?,?,?)")
    .run(apiKeyHash, userId, new Date().toISOString());
  return { ok: true, apiKeyHash };
}
