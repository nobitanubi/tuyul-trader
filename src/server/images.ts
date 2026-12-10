// Gambar tersimpan terpisah dari snapshot state (QRIS, bukti
// pembayaran, foto profil). Snapshot hanya membawa path/mime/ukuran/
// sha256; data gambar hidup di tabel stored_images (SQLite lokal)
// atau tabel privat tuyul_images di Supabase (deploy, disinkronkan
// store.ts per request). Endpoint gambar tetap wajib sesi/admin
// sesuai pemanggilnya; tidak ada URL publik.
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export interface StoredImageInput {
  kind: "qris" | "proof" | "avatar";
  ownerUserId: number | null;
  dataUrl: string;
  mime: string;
  width: number | null;
  height: number | null;
  bytes: number;
  sha256: string;
}

export function ensureImageSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS stored_images (
      path TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      owner_user_id INTEGER,
      mime TEXT NOT NULL,
      width INTEGER,
      height INTEGER,
      bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      data_url TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}

export function imagePath(kind: string, sha256: string): string {
  return `${kind}/${sha256.slice(0, 32)}`;
}

export function putImage(db: DatabaseSync, input: StoredImageInput): string {
  ensureImageSchema(db);
  const path = imagePath(input.kind, input.sha256);
  db.prepare(
    `INSERT INTO stored_images (path, kind, owner_user_id, mime, width, height, bytes, sha256, data_url, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(path) DO UPDATE SET owner_user_id=excluded.owner_user_id,
       mime=excluded.mime, width=excluded.width, height=excluded.height,
       bytes=excluded.bytes, sha256=excluded.sha256, data_url=excluded.data_url,
       updated_at=excluded.updated_at`,
  ).run(path, input.kind, input.ownerUserId, input.mime, input.width, input.height,
    input.bytes, input.sha256, input.dataUrl, new Date().toISOString());
  return path;
}

export function getImageDataUrl(db: DatabaseSync, path: string | null | undefined): string | null {
  if (!path) return null;
  ensureImageSchema(db);
  const row = db.prepare("SELECT data_url FROM stored_images WHERE path = ?")
    .get(path) as { data_url: string } | undefined;
  return row?.data_url ?? null;
}

export function deleteImage(db: DatabaseSync, path: string | null | undefined): void {
  if (!path) return;
  ensureImageSchema(db);
  db.prepare("DELETE FROM stored_images WHERE path = ?").run(path);
}

function shaOfDataUrl(dataUrl: string): { sha256: string; bytes: number; mime: string } | null {
  const match = /^data:(image\/[a-z]+);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!match) return null;
  const buf = Buffer.from(match[2], "base64");
  return { mime: match[1], bytes: buf.length, sha256: createHash("sha256").update(buf).digest("hex") };
}

function cols(db: DatabaseSync, table: string): Set<string> {
  try {
    return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
  } catch { return new Set(); }
}

/**
 * Migrasi idempoten gambar lama di snapshot: QRIS/bukti/avatar yang
 * masih berupa data URL dipindah ke stored_images, kolom asal
 * dikosongkan dan diganti path. Aman dijalankan berulang.
 */
export function migrateLegacyImages(db: DatabaseSync): number {
  ensureImageSchema(db);
  let moved = 0;
  if (cols(db, "payment_settings").has("qris_image_data_url")) {
    if (!cols(db, "payment_settings").has("qris_image_path")) {
      db.exec("ALTER TABLE payment_settings ADD COLUMN qris_image_path TEXT");
    }
    const row = db.prepare(
      "SELECT qris_image_data_url, qris_image_mime, qris_image_width, qris_image_height, qris_image_bytes, qris_image_sha256 FROM payment_settings WHERE id=1",
    ).get() as Record<string, unknown> | undefined;
    if (row && typeof row.qris_image_data_url === "string" && row.qris_image_data_url) {
      const meta = shaOfDataUrl(row.qris_image_data_url);
      if (meta) {
        const path = putImage(db, {
          kind: "qris", ownerUserId: null, dataUrl: row.qris_image_data_url,
          mime: String(row.qris_image_mime ?? meta.mime),
          width: (row.qris_image_width as number) ?? null,
          height: (row.qris_image_height as number) ?? null,
          bytes: (row.qris_image_bytes as number) ?? meta.bytes,
          sha256: String(row.qris_image_sha256 ?? meta.sha256),
        });
        db.prepare("UPDATE payment_settings SET qris_image_path=?, qris_image_data_url=NULL WHERE id=1").run(path);
        moved += 1;
      }
    }
  }
  if (cols(db, "payments").has("proof_image_data_url")) {
    if (!cols(db, "payments").has("proof_image_path")) {
      db.exec("ALTER TABLE payments ADD COLUMN proof_image_path TEXT");
    }
    const rows = db.prepare(
      `SELECT id, user_id, proof_image_data_url, proof_mime, proof_width, proof_height, proof_bytes, proof_sha256
       FROM payments WHERE proof_image_data_url IS NOT NULL`,
    ).all() as Record<string, unknown>[];
    for (const row of rows) {
      const dataUrl = String(row.proof_image_data_url);
      const meta = shaOfDataUrl(dataUrl);
      if (!meta) continue;
      const path = putImage(db, {
        kind: "proof", ownerUserId: Number(row.user_id), dataUrl,
        mime: String(row.proof_mime ?? meta.mime),
        width: (row.proof_width as number) ?? null,
        height: (row.proof_height as number) ?? null,
        bytes: (row.proof_bytes as number) ?? meta.bytes,
        sha256: String(row.proof_sha256 ?? meta.sha256),
      });
      db.prepare("UPDATE payments SET proof_image_path=?, proof_image_data_url=NULL WHERE id=?")
        .run(path, Number(row.id));
      moved += 1;
    }
  }
  if (cols(db, "settings").size > 0) {
    const rows = db.prepare(
      "SELECT user_id, value FROM settings WHERE key='avatarDataUrl' AND value LIKE 'data:image/%'",
    ).all() as { user_id: number; value: string }[];
    for (const row of rows) {
      const meta = shaOfDataUrl(row.value);
      if (!meta) continue;
      const path = putImage(db, {
        kind: "avatar", ownerUserId: row.user_id, dataUrl: row.value,
        mime: meta.mime, width: null, height: null,
        bytes: meta.bytes, sha256: meta.sha256,
      });
      db.prepare("UPDATE settings SET value=? WHERE user_id=? AND key='avatarDataUrl'")
        .run(`stored:${path}`, row.user_id);
      moved += 1;
    }
  }
  return moved;
}
