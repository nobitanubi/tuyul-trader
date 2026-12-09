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
// Batasan jujur: tulis-menang-terakhir. Request bersamaan (mis. cron
// tick + simpan pengaturan di detik yang sama) bisa saling menimpa
// snapshot; untuk skala MVP ini diterima dan didokumentasikan di
// README. Skala besar perlu PostgreSQL relasional per baris.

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
] as const;

export type Snapshot = Record<string, Record<string, unknown>[]>;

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
  return snapshot;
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
      for (const row of rows) {
        const names = Object.keys(row).filter(
          (name) => cols.has(name) && SAFE_IDENT.test(name),
        );
        if (names.length === 0) continue;
        const sql = `INSERT OR REPLACE INTO ${table} (${names.join(", ")}) VALUES (${names
          .map(() => "?")
          .join(", ")})`;
        db.prepare(sql).run(
          ...(names.map((name) => row[name] ?? null) as never[]),
        );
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

/** Simpan snapshot state (upsert baris id=1). */
export async function saveSnapshot(
  cfg: SupabaseConfig,
  snapshot: Snapshot,
): Promise<void> {
  const res = await fetch(`${cfg.url}/rest/v1/tuyul_state`, {
    method: "POST",
    headers: {
      ...supabaseHeaders(cfg),
      Prefer: "resolution=merge-duplicates,return=minimal",
    },
    body: JSON.stringify({
      id: 1,
      data: snapshot,
      updated_at: new Date().toISOString(),
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`Gagal menyimpan state Supabase (HTTP ${res.status}).`);
  }
}
