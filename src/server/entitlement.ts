// Paket / trial / feature-lock Tuyul Trader (server-only).
//
// SATU sumber kebenaran entitlement: accountEntitlement() dipakai
// profil, dashboard, bots, ekspor, /ctrl, engine, dan gate fitur
// (backtest/analitik/ekspor/Web Push). Jangan hitung kuota/tier di
// tempat lain.
//
// Keputusan paket (nobi, 2026-12-10):
// - Gratis: 5 bot Testnet, 0 bot Live.
// - Trial Live: 1 bot Live selama 3 hari, sekali per akun, dimulai
//   saat pengguna memilih mengaktifkan (bukan saat daftar). Setelah
//   habis bot berhenti membuka transaksi baru; posisi lama tidak
//   dipaksa tutup dan tetap dikawal TP/SL/manual.
// - Premium (manual, tanpa pembayaran): 20 bot Live + 5 bot Testnet.
//   Trial tidak menambah kuota Premium.
// - Mode Live GLOBAL masih terkunci: liveGlobalEnabled() konstanta
//   false (tanpa env toggle). Eksekusi/key/host Live tetap terkunci;
//   aktivasi trial menjawab 423 tanpa membakar trial. Logika aktivasi
//   masa depan (setelah global dibuka lewat perubahan kode + keputusan
//   eksplisit) ada di activateTrialLive() di bawah gerbang konstanta.

import type { DatabaseSync } from "node:sqlite";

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
 */
export function ensureEntitlementSchema(db: DatabaseSync): void {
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
}

const quota = (max: number, used: number): EntitlementQuota => ({
  max,
  used,
  remaining: Math.max(0, max - used),
  overQuota: used > max,
});

const premiumOnly = (premium: boolean, label: string): FeatureAccess =>
  premium
    ? { allowed: true, reason: null }
    : { allowed: false, reason: `${label} hanya untuk paket Premium.` };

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
 * Entitlement akun pada waktu `now` (default sekarang). Premium lama
 * tanpa tier_granted_at adalah label semu -> Gratis (aturan lama).
 * Trial aktif hanya menambah kuota Live akun Gratis (1 bot); Premium
 * tidak ditambah dan status trial-nya not_applicable.
 */
export function accountEntitlement(
  db: DatabaseSync,
  accountId: number,
  now?: Date | number | string,
): AccountEntitlement {
  ensureEntitlementSchema(db);
  const nowMs = toMs(now);
  let row: EntitlementUserRow | undefined;
  const userCols = tableColumns(db, "users");
  if (userCols.size > 0) {
    // Kolom tier_granted_at/trial mungkin belum ada di skema tes sangat
    // lama yang tidak lewat ensureAccountColumns; pilih yang ada saja.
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

  // Bot terpakai per environment; bot lama/snapshot lama = testnet.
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

  // Batas anti-abuse operator (env) tetap membatasi kuota per
  // environment bila lebih kecil dari kuota paket.
  const cap = maxBotsPerAccount();
  const testnetMax = Math.min(ENVIRONMENT_LIMITS[key].testnet, cap);
  const liveMax = Math.min(
    premium
      ? ENVIRONMENT_LIMITS.premium.live
      : trialActive
        ? TRIAL_LIVE_BOTS
        : ENVIRONMENT_LIMITS.gratis.live,
    cap,
  );

  // Syarat aktivasi trial masa depan: Live global dibuka, trial belum
  // dipakai, key Live terverifikasi. Selama global terkunci tidak ada
  // jalur menyimpan/memverifikasi key Live, jadi syarat itu belum
  // terpenuhi secara jujur.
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
    globalEnabled && trialStatus === "available" && liveKeyVerified;
  const lockReason = premium
    ? "Paket Premium sudah termasuk kuota Live; trial tidak perlu diaktifkan dan tidak menambah kuota."
    : trialStatus === "active"
      ? "Trial Live sedang aktif."
      : trialStatus === "expired"
        ? "Trial Live sudah pernah dipakai dan habis. Hubungi pemilik platform bila perlu reset."
        : !globalEnabled
          ? LIVE_LOCKED_REASON
          : !liveKeyVerified
            ? "Simpan dan verifikasi API key Live (trading-only, withdraw mati) dulu sebelum mengaktifkan trial."
            : null;

  return {
    tier: {
      key,
      label: tierLabel(key),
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
      lockReason,
      requirements: [
        {
          key: "live_global_enabled",
          label: "Mode Live dibuka platform",
          status: globalEnabled ? "met" : "unmet",
        },
        {
          key: "trial_unused",
          label: "Trial Live belum pernah dipakai",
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
      worker24: premium
        ? { allowed: true, reason: null }
        : trialActive
          ? {
              allowed: true,
              reason:
                "Trial Live aktif: worker 24 jam hanya membuka posisi untuk bot Live; bot Testnet exit-only di worker.",
            }
          : {
              allowed: false,
              reason:
                "Worker 24 jam hanya untuk Premium (atau bot Live selama Trial Live aktif). Bot Testnet Gratis tetap jalan saat dashboard dibuka/cron, dan di worker hanya mengawal exit.",
            },
      backtestAdvanced: premiumOnly(premium, "Backtest lanjutan (walk-forward & candle lebih banyak)"),
      analyticsAdvanced: premiumOnly(premium, "Analitik lanjutan"),
      exportAdvanced: premiumOnly(premium, "Ekspor lanjutan (JSON & rentang panjang)"),
      webPush: premiumOnly(premium, "Web Push"),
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
    if (!premium && !trialActive) {
      return entitlement.trial.status === "expired"
        ? {
            code: "trial_expired",
            reason:
              "Trial Live sudah habis: bot Live tidak membuka transaksi baru. Posisi lama tetap dikawal TP/SL/manual.",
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
        "posisi lama tetap dikawal TP/SL/manual.",
    };
  }

  if (source === "worker") {
    // Entry 24 jam: Premium bot apa pun dalam kuota; Trial aktif
    // khusus bot Live. Selain itu exit-only di worker (dashboard/cron
    // Testnet dalam kuota tetap boleh entry).
    const workerEntryAllowed =
      premium || (trialActive && environment === "live");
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
 * wajib; update atomik hanya bila started masih NULL; expiry +72 jam;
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
  const startedAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + TRIAL_DURATION_MS).toISOString();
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
