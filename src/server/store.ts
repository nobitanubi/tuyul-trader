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
  "ops_events",
  "recovery_codes",
  "login_history",
  "notifications",
  "push_subscriptions",
  "push_outbox",
  "payment_settings",
  "payment_plans",
  "payments",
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

export function pruneSnapshotAudit(snapshot: Snapshot): Snapshot {
  const rows = snapshot.audit_log;
  if (!Array.isArray(rows) || rows.length <= MAX_DECISION_AUDIT_ROWS) return snapshot;
  let keptDecisions = 0;
  const keptReversed: Record<string, unknown>[] = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (PRUNED_AUDIT_ACTIONS.has(String(row.action))) {
      keptDecisions += 1;
      if (keptDecisions > MAX_DECISION_AUDIT_ROWS) continue;
    }
    keptReversed.push(row);
  }
  if (keptReversed.length === rows.length) return snapshot;
  return { ...snapshot, audit_log: keptReversed.reverse() };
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
  return pruneSnapshotAudit(snapshot);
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
    return saveSnapshot(cfg, snapshot);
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
