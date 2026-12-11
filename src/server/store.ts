// Lapisan penyimpanan deploy Tuyul Trader.
//
// Mode lokal: SQLite file seperti sebelumnya (tanpa snapshot).
// Mode deploy (Vercel serverless, tanpa disk persisten): seluruh state
// aplikasi disimpan sebagai SATU dokumen JSONB di tabel Supabase
// `tuyul_state` (id=1). Tiap request: muat snapshot -> hidrasi SQLite
// in-memory dengan skema yang sama -> jalankan handler API yang sama
// persis -> simpan snapshot kembali bila ada mutasi. Perilaku API tidak
// berubah; kredensial exchange tetap terenkripsi AES-256-GCM di dalam
// snapshot, kata sandi login tetap hash scrypt.
//
// Akses Supabase lewat REST PostgREST dengan service-role key
// (server-only). Tabel tuyul_state RLS aktif tanpa policy publik, jadi
// anon/authenticated tidak bisa membaca/menulis; service-role melewati
// RLS. Lihat supabase/migrations/0001_tuyul.sql.
//
// Snapshot memuat semua akun (multi-pengguna); isolasi antar akun
// ditegakkan handler API per users.id, bukan oleh snapshot ini.
//
// Konkurensi: simpan bersyarat versi (saveSnapshotConditional) —
// snapshot basi tidak menimpa yang lebih baru; mutasi pengguna
// diulang dari snapshot terbaru, tick yang konflik dilewati dan
// dicatat sebagai kejadian operasional (monitoring.ts). Worker VPS
// mode Supabase memakai jalur yang sama persis. Skala besar tetap
// perlu PostgreSQL relasional per baris.

import { AsyncLocalStorage } from "node:async_hooks";
import type { DatabaseSync } from "node:sqlite";

/** Tabel yang ikut snapshot, urutan aman untuk foreign key saat hidrasi. */
export const SNAPSHOT_TABLES = [
  "users",
  "bots",
  "positions",
  "orders",
  "transactions",
  "settings",
  "audit_log",
  "exchange_credentials",
  "auth_user",
  "sessions",
  "login_attempts",
  "register_attempts",
  "engine_state",
  "ops_heartbeats",
  "ops_worker_lease",
  "ops_events",
  "recovery_codes",
  "login_history",
  "notifications",
  "push_subscriptions",
  "push_outbox",
  "payment_settings",
  "payment_plans",
  "payments",
  "entitlement_packages",
  "edge_evaluations",
  "trial_live_key_hashes",
] as const;

export type Snapshot = Record<string, Record<string, unknown>[]>;

/**
 * Batas baris audit keputusan bot di snapshot. Engine menulis satu
 * baris bot.decision per bot per tick (2 detik) — tanpa batas,
 * snapshot membengkak MB-an dan SETIAP request (termasuk health)
 * memuat/menghidrasi/menyimpan ulang seluruhnya: aplikasi lemot dan
 * health bisa timeout. UI hanya membaca 50 aksi terakhir akun /
 * 500 per bot, jadi 1.500 baris keputusan terbaru cukup. Baris audit
 * lain (auth, topup untuk kurva ekuitas, aksi bot, keamanan) TIDAK
 * dipangkas.
 */
export const MAX_DECISION_AUDIT_ROWS = 1_500;
const PRUNED_AUDIT_ACTIONS = new Set(["bot.decision", "price_unavailable"]);
/**
 * Retensi snapshot (tahap 5). Snapshot JSONB satu baris dimuat/
 * dihidrasi/disimpan utuh tiap request, jadi tabel yang tumbuh
 * tanpa batas harus dipangkas di serializeDb — dengan batas aman:
 * - orders: order pending/unknown/partially_filled TIDAK pernah
 *   dipangkas (rekonsiliasi membutuhkannya); order terminal hanya
 *   disimpan MAX_TERMINAL_ORDERS_PER_BOT terbaru per bot.
 * - transactions: baris tertutup (SELL/STOP_LOSS/COVER*) adalah
 *   buku besar Profit/Loss terealisasi (semua total menjumlahkannya)
 *   sehingga TIDAK dipangkas; baris buka (BUY/SHORT) tertua di atas
 *   MAX_OPEN_SIDE_TX_PER_USER per akun dipangkas (tidak ikut total
 *   terealisasi). Batas jujur: ledger tertutup tetap tumbuh; skala
 *   besar wajib PostgreSQL relasional per baris (lihat README).
 * - audit_log: keputusan/harga dipangkas seperti sebelumnya; audit
 *   keamanan (auth/ctrl/trial/payment/security/recovery/totp) tidak
 *   pernah dipangkas; audit lain dibatasi MAX_OTHER_AUDIT_ROWS.
 * - notifications: maks 200 terbaru per akun (sama retensi DB).
 */
export const MAX_TERMINAL_ORDERS_PER_BOT = 500;
export const MAX_OPEN_SIDE_TX_PER_USER = 5_000;
export const MAX_OTHER_AUDIT_ROWS = 5_000;
export const MAX_NOTIFICATIONS_PER_USER_SNAPSHOT = 200;
const SECURITY_AUDIT_PREFIXES = [
  "auth.", "ctrl.", "trial.", "payment.", "security", "recovery", "totp",
  "account.delete", "kill_switch", "testnet_order_unknown",
  "pending_order_alert", "pending_order_manual_resolution",
];
const isSecurityAudit = (action: string): boolean =>
  SECURITY_AUDIT_PREFIXES.some((prefix) => action.startsWith(prefix));
const CLOSED_TX_SIDES = new Set(["SELL", "STOP_LOSS", "COVER", "COVER_STOP_LOSS"]);
const UNRESOLVED_ORDER_STATUSES = new Set(["pending", "unknown", "partially_filled"]);

export function pruneSnapshotAudit(snapshot: Snapshot): Snapshot {
  let out = snapshot;
  const rows = out.audit_log;
  if (Array.isArray(rows) && rows.length > MAX_DECISION_AUDIT_ROWS) {
    let keptDecisions = 0;
    let keptOther = 0;
    const keptReversed: Record<string, unknown>[] = [];
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      const action = String(row.action);
      if (PRUNED_AUDIT_ACTIONS.has(action)) {
        keptDecisions += 1;
        if (keptDecisions > MAX_DECISION_AUDIT_ROWS) continue;
      } else if (!isSecurityAudit(action)) {
        keptOther += 1;
        if (keptOther > MAX_OTHER_AUDIT_ROWS) continue;
      }
      keptReversed.push(row);
    }
    if (keptReversed.length !== rows.length) {
      out = { ...out, audit_log: keptReversed.reverse() };
    }
  }
  const orders = out.orders;
  if (Array.isArray(orders) && orders.length > MAX_TERMINAL_ORDERS_PER_BOT) {
    const terminalByBot = new Map<string, number>();
    const keptReversed: Record<string, unknown>[] = [];
    for (let i = orders.length - 1; i >= 0; i--) {
      const row = orders[i];
      if (!UNRESOLVED_ORDER_STATUSES.has(String(row.status))) {
        const botKey = String(row.bot_id ?? "null");
        const kept = (terminalByBot.get(botKey) ?? 0) + 1;
        terminalByBot.set(botKey, kept);
        if (kept > MAX_TERMINAL_ORDERS_PER_BOT) continue;
      }
      keptReversed.push(row);
    }
    if (keptReversed.length !== orders.length) {
      out = { ...out, orders: keptReversed.reverse() };
    }
  }
  const txs = out.transactions;
  if (Array.isArray(txs) && txs.length > MAX_OPEN_SIDE_TX_PER_USER) {
    const openByUser = new Map<string, number>();
    const keptReversed: Record<string, unknown>[] = [];
    for (let i = txs.length - 1; i >= 0; i--) {
      const row = txs[i];
      if (!CLOSED_TX_SIDES.has(String(row.side))) {
        const userKey = String(row.user_id ?? "null");
        const kept = (openByUser.get(userKey) ?? 0) + 1;
        openByUser.set(userKey, kept);
        if (kept > MAX_OPEN_SIDE_TX_PER_USER) continue;
      }
      keptReversed.push(row);
    }
    if (keptReversed.length !== txs.length) {
      out = { ...out, transactions: keptReversed.reverse() };
    }
  }
  const notifs = out.notifications;
  if (Array.isArray(notifs) && notifs.length > MAX_NOTIFICATIONS_PER_USER_SNAPSHOT) {
    const byUser = new Map<string, number>();
    const keptReversed: Record<string, unknown>[] = [];
    for (let i = notifs.length - 1; i >= 0; i--) {
      const row = notifs[i];
      const userKey = String(row.user_id ?? "null");
      const kept = (byUser.get(userKey) ?? 0) + 1;
      byUser.set(userKey, kept);
      if (kept > MAX_NOTIFICATIONS_PER_USER_SNAPSHOT) continue;
      keptReversed.push(row);
    }
    if (keptReversed.length !== notifs.length) {
      out = { ...out, notifications: keptReversed.reverse() };
    }
  }
  return out;
}

/**
 * Versi skema snapshot. Worker biner lama yang tidak mengenal skema
 * lebih baru WAJIB menolak tick (bukan menghidrasi lalu menimpa dan
 * membuang kolom/tabel yang tidak dikenalnya). Penanda hidup di
 * settings user_id=0 agar ikut snapshot tanpa tabel baru. Biner
 * sebelum penanda ini ada tidak bisa mendeteksi dirinya lama —
 * operator wajib memperbarui worker bersamaan deploy (README).
 */
export const SNAPSHOT_SCHEMA_VERSION = 5;
export const SCHEMA_VERSION_KEY = "tuyulSchemaVersion";
export function snapshotSchemaVersion(snapshot: Snapshot | null): number {
  const settings = snapshot?.settings;
  if (!Array.isArray(settings)) return 0;
  const row = settings.find(
    (r) => Number(r.user_id) === 0 && r.key === SCHEMA_VERSION_KEY,
  );
  const version = Number(row?.value);
  return Number.isFinite(version) && version > 0 ? Math.floor(version) : 0;
}
export function assertSnapshotSchemaSupported(snapshot: Snapshot | null): void {
  const version = snapshotSchemaVersion(snapshot);
  if (version > SNAPSHOT_SCHEMA_VERSION) {
    throw new Error(
      `Skema snapshot versi ${version} lebih baru dari yang didukung biner ini ` +
      `(maks ${SNAPSHOT_SCHEMA_VERSION}). Perbarui worker/server dulu; tick ditolak ` +
      `agar state tidak ditimpa biner lama.`,
    );
  }
}

export function serializeDb(db: DatabaseSync): Snapshot {
  const snapshot: Snapshot = {};
  for (const table of SNAPSHOT_TABLES) {
    try {
      snapshot[table] = db
        .prepare(`SELECT * FROM ${table}`)
        .all() as unknown as Record<string, unknown>[];
    } catch {
      snapshot[table] = []; // tabel belum ada di DB lama
    }
  }
  const pruned = pruneSnapshotAudit(snapshot);
  if (Array.isArray(pruned.settings)) {
    const settings = pruned.settings.filter(
      (r) => !(Number(r.user_id) === 0 && r.key === SCHEMA_VERSION_KEY),
    );
    settings.push({
      user_id: 0, key: SCHEMA_VERSION_KEY,
      value: String(SNAPSHOT_SCHEMA_VERSION),
    });
    return { ...pruned, settings };
  }
  return pruned;
}

const SAFE_IDENT = /^[a-z_][a-z0-9_]*$/;

export function hydrateDb(db: DatabaseSync, snapshot: Snapshot): void {
  db.exec("PRAGMA foreign_keys = OFF;");
  try {
    db.exec("BEGIN");
    for (const table of SNAPSHOT_TABLES) {
      const rows = snapshot[table];
      if (!Array.isArray(rows) || rows.length === 0) continue;
      // Kolom valid menurut skema aktual; abaikan kolom asing dari snapshot.
      const cols = new Set(
        (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
          (c) => c.name,
        ),
      );
      // Prepared statement di-cache per bentuk kolom: menyiapkan ulang
      // per baris membuat hidrasi snapshot besar ratusan ms.
      const statements = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
      for (const rawRow of rows) {
        // Snapshot lama/parsial: kolom paket baru yang null/kosong
        // dinormalkan ke default aman (bot testnet, reset trial 0)
        // agar hidrasi tidak gagal NOT NULL/CHECK.
        const row = { ...rawRow };
        if (table === "bots" && row.environment !== "testnet" && row.environment !== "live") {
          row.environment = "testnet";
        }
        if (table === "users" && (row.trial_live_reset_count === null || row.trial_live_reset_count === undefined)) {
          row.trial_live_reset_count = 0;
        }
        const names = Object.keys(row).filter(
          (name) => cols.has(name) && SAFE_IDENT.test(name),
        );
        if (names.length === 0) continue;
        const key = names.join(",");
        let stmt = statements.get(key);
        if (!stmt) {
          stmt = db.prepare(
            `INSERT OR REPLACE INTO ${table} (${names.join(", ")}) VALUES (${names
              .map(() => "?")
              .join(", ")})`,
          );
          statements.set(key, stmt);
        }
        stmt.run(...(names.map((name) => row[name] ?? null) as never[]));
      }
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  } finally {
    db.exec("PRAGMA foreign_keys = ON;");
  }
}

// ------------------------------------------------------------ Supabase REST

export interface SupabaseConfig {
  url: string;
  serviceRoleKey: string;
}

export function supabaseConfig(): SupabaseConfig | null {
  const url = process.env.SUPABASE_URL?.trim().replace(/\/+$/, "");
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url && !serviceRoleKey) return null;
  if (!url || !serviceRoleKey) {
    throw new Error(
      "SUPABASE_URL dan SUPABASE_SERVICE_ROLE_KEY harus diisi berpasangan (server-only).",
    );
  }
  return { url, serviceRoleKey };
}

function supabaseHeaders(cfg: SupabaseConfig): Record<string, string> {
  return {
    apikey: cfg.serviceRoleKey,
    Authorization: `Bearer ${cfg.serviceRoleKey}`,
    "Content-Type": "application/json",
  };
}

/** Muat snapshot state; null bila baris id=1 belum ada (deploy pertama). */
export async function loadSnapshot(cfg: SupabaseConfig): Promise<Snapshot | null> {
  const res = await fetch(
    `${cfg.url}/rest/v1/tuyul_state?id=eq.1&select=data`,
    { headers: supabaseHeaders(cfg), signal: AbortSignal.timeout(10_000) },
  );
  if (!res.ok) {
    throw new Error(
      `Gagal membaca state Supabase (HTTP ${res.status}). Pastikan migrasi supabase/migrations/0001_tuyul.sql sudah dijalankan.`,
    );
  }
  const rows = (await res.json()) as { data?: Snapshot }[];
  const data = rows[0]?.data;
  if (!data || typeof data !== "object" || Object.keys(data).length === 0) {
    return null;
  }
  return data;
}

export interface VersionedSnapshot {
  data: Snapshot | null;
  /** Nilai updated_at baris saat dimuat; null bila baris belum ada. */
  version: string | null;
}

/** Muat snapshot + versi (updated_at) untuk simpan bersyarat. */
export async function loadSnapshotVersioned(
  cfg: SupabaseConfig,
): Promise<VersionedSnapshot> {
  const res = await fetch(
    `${cfg.url}/rest/v1/tuyul_state?id=eq.1&select=data,updated_at`,
    { headers: supabaseHeaders(cfg), signal: AbortSignal.timeout(10_000) },
  );
  if (!res.ok) {
    throw new Error(
      `Gagal membaca state Supabase (HTTP ${res.status}). Pastikan migrasi supabase/migrations/0001_tuyul.sql sudah dijalankan.`,
    );
  }
  const rows = (await res.json()) as {
    data?: Snapshot;
    updated_at?: string;
  }[];
  const row = rows[0];
  const data = row?.data;
  if (!row || !data || typeof data !== "object" || Object.keys(data).length === 0) {
    return { data: null, version: row?.updated_at ?? null };
  }
  return { data, version: row.updated_at ?? null };
}

/**
 * Versi snapshot saja (payload kecil) untuk cache instance hangat:
 * bila versi sama dengan cache, snapshot MB-an tidak perlu diunduh
 * dan di-parse ulang tiap polling 1 detik.
 */
export async function loadSnapshotVersion(
  cfg: SupabaseConfig,
): Promise<string | null> {
  const res = await fetch(
    `${cfg.url}/rest/v1/tuyul_state?id=eq.1&select=updated_at`,
    { headers: supabaseHeaders(cfg), signal: AbortSignal.timeout(10_000) },
  );
  if (!res.ok) {
    throw new Error(
      `Gagal membaca state Supabase (HTTP ${res.status}). Pastikan migrasi supabase/migrations/0001_tuyul.sql sudah dijalankan.`,
    );
  }
  const rows = (await res.json()) as { updated_at?: string }[];
  return rows[0]?.updated_at ?? null;
}

/**
 * Simpan snapshot hanya bila versi baris masih sama seperti saat dimuat
 * (optimistic concurrency). Mengembalikan false bila request lain sudah
 * menyimpan duluan — snapshot basi TIDAK menimpa yang lebih baru
 * (penyebab sesi login baru hilang tertimpa tick bersamaan).
 */
export async function saveSnapshotConditional(
  cfg: SupabaseConfig,
  snapshot: Snapshot,
  expectedVersion: string | null,
): Promise<boolean> {
  return (await saveSnapshotConditionalVersioned(cfg, snapshot, expectedVersion)) !== null;
}

/** Sama seperti saveSnapshotConditional, mengembalikan versi baru (untuk cache). */
export async function saveSnapshotConditionalVersioned(
  cfg: SupabaseConfig,
  snapshot: Snapshot,
  expectedVersion: string | null,
): Promise<string | null> {
  if (!expectedVersion) {
    // Snapshot pertama: insert-if-absent, BUKAN upsert tanpa syarat.
    // Dua deploy/request pertama bersamaan tidak saling menimpa;
    // yang kalah konflik dan mengulang dari snapshot pemenang.
    const updatedAt = new Date().toISOString();
    const res = await fetch(`${cfg.url}/rest/v1/tuyul_state?select=updated_at`, {
      method: "POST",
      headers: {
        ...supabaseHeaders(cfg),
        Prefer: "resolution=ignore-duplicates,return=representation",
      },
      body: JSON.stringify({ id: 1, data: snapshot, updated_at: updatedAt }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      throw new Error(`Gagal menyimpan state Supabase (HTTP ${res.status}).`);
    }
    const rows = (await res.json().catch(() => [])) as { updated_at?: string }[];
    if (!Array.isArray(rows) || rows.length === 0) return null;
    return rows[0]?.updated_at ?? updatedAt;
  }
  let next = Date.now();
  const prev = new Date(expectedVersion).getTime();
  if (Number.isFinite(prev) && next <= prev) next = prev + 1;
  const nextVersion = new Date(next).toISOString();
  const res = await fetch(
    // select=updated_at: tanpa ini return=representation mengunduh
    // BALIK seluruh snapshot MB-an pada setiap simpan (tick 2 detik).
    `${cfg.url}/rest/v1/tuyul_state?id=eq.1&updated_at=eq.${encodeURIComponent(expectedVersion)}&select=updated_at`,
    {
      method: "PATCH",
      headers: {
        ...supabaseHeaders(cfg),
        Prefer: "return=representation",
      },
      body: JSON.stringify({
        data: snapshot,
        updated_at: nextVersion,
      }),
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!res.ok) {
    throw new Error(`Gagal menyimpan state Supabase (HTTP ${res.status}).`);
  }
  const rows = (await res.json().catch(() => [])) as { updated_at?: string }[];
  if (!Array.isArray(rows) || rows.length === 0) return null;
  return rows[0]?.updated_at ?? nextVersion;
}

/** Simpan snapshot state (upsert baris id=1); kembalikan versi barunya. */
export async function saveSnapshot(
  cfg: SupabaseConfig,
  snapshot: Snapshot,
): Promise<string> {
  const updatedAt = new Date().toISOString();
  const res = await fetch(`${cfg.url}/rest/v1/tuyul_state`, {
    method: "POST",
    headers: {
      ...supabaseHeaders(cfg),
      Prefer: "resolution=merge-duplicates,return=minimal",
    },
    body: JSON.stringify({
      id: 1,
      data: snapshot,
      updated_at: updatedAt,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`Gagal menyimpan state Supabase (HTTP ${res.status}).`);
  }
  return updatedAt;
}

/**
 * Persister snapshot tengah-request (mode deploy): engine memanggil
 * ini SEBELUM order Binance agar niat pending tersimpan dulu, jadi
 * konflik snapshot setelah order tidak menghilangkan jejaknya —
 * tick berikut merekonsiliasi lewat origClientOrderId tanpa order
 * ulang. Null di mode lokal/worker file (SQLite sudah persisten).
 * Mengembalikan false bila konflik versi (pemanggil wajib batal
 * sebelum memanggil Binance).
 */
export type SnapshotPersister = (db: DatabaseSync) => Promise<boolean>;
/**
 * Persister wajib per-request, bukan global: tick dan polling GET
 * bisa berjalan bersamaan di instance serverless yang sama. Global
 * lama membuat tick memakai closure versi request lain (atau null
 * setelah request lain selesai), sehingga niat order/fill bisa
 * gagal tersimpan atau snapshot request lain yang tersimpan.
 */
export interface ExternalOrderOutcome {
  idempotencyKey: string;
  status: "unknown" | "failed";
  failureReason: string;
  auditAction: string;
  auditDetail: string;
  userId: number;
}

interface PersisterContextState {
  fn: SnapshotPersister | null;
  /** Order eksternal (Binance testnet) sudah dicoba di request/siklus ini. */
  externalOrderAttempted: boolean;
  externalOrderKeys: Set<string>;
  outcomes: Map<string, ExternalOrderOutcome>;
}

const persisterContext = new AsyncLocalStorage<PersisterContextState>();
let fallbackPersister: SnapshotPersister | null = null;
let fallbackExternal: PersisterContextState | null = null;
function newPersisterState(): PersisterContextState {
  return {
    fn: null,
    externalOrderAttempted: false,
    externalOrderKeys: new Set(),
    outcomes: new Map(),
  };
}
export function runWithSnapshotPersisterContext<T>(callback: () => T): T {
  return persisterContext.run(newPersisterState(), callback);
}
export function setSnapshotPersister(fn: SnapshotPersister | null): void {
  const store = persisterContext.getStore();
  if (store) store.fn = fn;
  else fallbackPersister = fn;
}
export async function persistSnapshotNow(db: DatabaseSync): Promise<boolean> {
  const fn = persisterContext.getStore()?.fn ?? fallbackPersister;
  if (!fn) return true;
  return fn(db);
}

/**
 * Tandai SEBELUM order eksternal dikirim. Pemanggil snapshot
 * (server/worker) memakai ini untuk TIDAK mengulang handler/tick
 * saat simpan akhir konflik — pengulangan bisa mengirim order kedua.
 * Intent pending sudah dipersist sebelum titik ini, jadi hasil order
 * direkonsiliasi lewat origClientOrderId, bukan order ulang.
 */
export function markExternalOrderAttempted(idempotencyKey: string): void {
  let store = persisterContext.getStore();
  if (!store) {
    fallbackExternal ??= newPersisterState();
    store = fallbackExternal;
  }
  store.externalOrderAttempted = true;
  store.externalOrderKeys.add(idempotencyKey);
}

/** Catat hasil unknown/failed agar bisa digabung ke snapshot terbaru
 *  bila simpan akhir konflik (catatan tidak ikut terbuang). */
export function recordExternalOrderOutcome(outcome: ExternalOrderOutcome): void {
  let store = persisterContext.getStore();
  if (!store) {
    fallbackExternal ??= newPersisterState();
    store = fallbackExternal;
  }
  store.outcomes.set(outcome.idempotencyKey, outcome);
}

export function externalOrderState(): {
  attempted: boolean;
  keys: string[];
  outcomes: ExternalOrderOutcome[];
} {
  const store = persisterContext.getStore() ?? fallbackExternal;
  if (!store) return { attempted: false, keys: [], outcomes: [] };
  return {
    attempted: store.externalOrderAttempted,
    keys: [...store.externalOrderKeys],
    outcomes: [...store.outcomes.values()],
  };
}

/** Untuk tes lokal tanpa konteks request: bersihkan penanda fallback. */
export function resetExternalOrderState(): void {
  fallbackExternal = null;
  const store = persisterContext.getStore();
  if (store) {
    store.externalOrderAttempted = false;
    store.externalOrderKeys.clear();
    store.outcomes.clear();
  }
}

/**
 * Gabungkan catatan unknown/failed ke DB snapshot TERBARU (yang
 * menang konflik): status order pending -> unknown/failed + baris
 * audit, tanpa menimpa perubahan lain di snapshot itu. Order yang
 * sudah applied/filled tidak disentuh.
 */
export function mergeExternalOrderOutcomes(
  db: DatabaseSync,
  outcomes: ExternalOrderOutcome[],
): void {
  if (outcomes.length === 0) return;
  const auditCols = new Set(
    (db.prepare("PRAGMA table_info(audit_log)").all() as { name: string }[]).map((c) => c.name),
  );
  for (const outcome of outcomes) {
    try {
      db.prepare(
        `UPDATE orders SET status = ?, failure_reason = ?
         WHERE idempotency_key = ? AND status IN ('pending', 'unknown')
           AND applied_at IS NULL`,
      ).run(outcome.status, outcome.failureReason, outcome.idempotencyKey);
    } catch { /* kolom applied_at belum ada di skema sangat lama */ }
    try {
      const exists = db.prepare(
        "SELECT id FROM audit_log WHERE action = ? AND detail = ? LIMIT 1",
      ).get(outcome.auditAction, outcome.auditDetail);
      if (!exists) {
        if (auditCols.has("user_id")) {
          db.prepare(
            "INSERT INTO audit_log (user_id, action, detail, created_at) VALUES (?, ?, ?, ?)",
          ).run(outcome.userId, outcome.auditAction, outcome.auditDetail, new Date().toISOString());
        } else {
          db.prepare(
            "INSERT INTO audit_log (action, detail, created_at) VALUES (?, ?, ?)",
          ).run(outcome.auditAction, outcome.auditDetail, new Date().toISOString());
        }
      }
    } catch { /* audit best-effort, status order yang utama */ }
  }
}

// ------------------------------------------------- gambar terpisah (deploy)
// Data gambar tidak ikut snapshot: di deploy hidup di tabel privat
// tuyul_images (migrasi 0002), dimuat ke stored_images in-memory per
// request hanya untuk path yang dirujuk snapshot, dan perubahan
// disinkronkan kembali sebelum snapshot disimpan.

import { ensureImageSchema } from "./images.js";

export function referencedImagePaths(db: DatabaseSync): string[] {
  const paths = new Set<string>();
  const collect = (sql: string) => {
    try {
      for (const row of db.prepare(sql).all() as Record<string, unknown>[]) {
        const v = Object.values(row)[0];
        if (typeof v === "string" && v) paths.add(v.replace(/^stored:/, ""));
      }
    } catch { /* tabel/kolom belum ada */ }
  };
  collect("SELECT qris_image_path FROM payment_settings WHERE qris_image_path IS NOT NULL");
  collect("SELECT proof_image_path FROM payments WHERE proof_image_path IS NOT NULL");
  collect("SELECT value FROM settings WHERE key='avatarDataUrl' AND value LIKE 'stored:%'");
  return [...paths];
}

export async function loadStoredImages(cfg: SupabaseConfig, db: DatabaseSync): Promise<void> {
  ensureImageSchema(db);
  const paths = referencedImagePaths(db);
  if (paths.length === 0) return;
  const filter = paths.map((p) => `"${p.replace(/"/g, "")}"`).join(",");
  const res = await fetch(
    `${cfg.url}/rest/v1/tuyul_images?path=in.(${encodeURIComponent(filter)})&select=*`,
    { headers: supabaseHeaders(cfg), signal: AbortSignal.timeout(10_000) },
  );
  if (!res.ok) {
    throw new Error(
      `Gagal membaca gambar Supabase (HTTP ${res.status}). Pastikan migrasi supabase/migrations/0002_tuyul_images.sql sudah dijalankan.`,
    );
  }
  const rows = (await res.json()) as Record<string, unknown>[];
  const insert = db.prepare(
    `INSERT OR REPLACE INTO stored_images
       (path, kind, owner_user_id, mime, width, height, bytes, sha256, data_url, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const row of rows) {
    insert.run(...([row.path, row.kind, row.owner_user_id ?? null, row.mime,
      row.width ?? null, row.height ?? null, row.bytes, row.sha256,
      row.data_url, row.updated_at ?? new Date().toISOString()] as never[]));
  }
}

/**
 * Unggah gambar aditif SEBELUM snapshot disimpan: path content-
 * addressed (sha256) + ignore-duplicates, jadi tidak pernah menimpa
 * gambar snapshot pemenang dan tidak menghapus apa pun. Snapshot
 * yang menang selalu menemukan gambarnya sudah ada.
 */
export async function uploadStoredImages(cfg: SupabaseConfig, db: DatabaseSync): Promise<void> {
  ensureImageSchema(db);
  const rows = db.prepare("SELECT * FROM stored_images").all() as Record<string, unknown>[];
  if (rows.length === 0) return;
  const res = await fetch(`${cfg.url}/rest/v1/tuyul_images`, {
    method: "POST",
    headers: { ...supabaseHeaders(cfg), Prefer: "resolution=ignore-duplicates,return=minimal" },
    body: JSON.stringify(rows),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(
      `Gagal menyimpan gambar Supabase (HTTP ${res.status}). Pastikan migrasi supabase/migrations/0002_tuyul_images.sql sudah dijalankan.`,
    );
  }
}

/**
 * Pangkas gambar yatim HANYA setelah snapshot sukses tersimpan dan
 * hanya yang cukup tua (grace): gambar yang baru diunggah request
 * lain yang snapshot-nya belum tersimpan tidak ikut terhapus.
 */
export const IMAGE_ORPHAN_GRACE_MS = 60 * 60_000;
export async function pruneStoredImages(
  cfg: SupabaseConfig, db: DatabaseSync, nowMs: number = Date.now(),
): Promise<void> {
  ensureImageSchema(db);
  const keep = new Set(referencedImagePaths(db));
  const listRes = await fetch(`${cfg.url}/rest/v1/tuyul_images?select=path,updated_at`, {
    headers: supabaseHeaders(cfg), signal: AbortSignal.timeout(10_000),
  });
  if (!listRes.ok) return;
  const existing = (await listRes.json()) as { path: string; updated_at?: string }[];
  for (const row of existing) {
    if (keep.has(row.path)) continue;
    const updatedMs = Date.parse(row.updated_at ?? "");
    if (!Number.isFinite(updatedMs) || nowMs - updatedMs < IMAGE_ORPHAN_GRACE_MS) continue;
    await fetch(`${cfg.url}/rest/v1/tuyul_images?path=eq.${encodeURIComponent(row.path)}`, {
      method: "DELETE", headers: supabaseHeaders(cfg), signal: AbortSignal.timeout(10_000),
    }).catch(() => undefined);
  }
}

export async function syncStoredImages(cfg: SupabaseConfig, db: DatabaseSync): Promise<void> {
  await uploadStoredImages(cfg, db);
  await pruneStoredImages(cfg, db);
}
