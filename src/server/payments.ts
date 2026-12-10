// Pembayaran manual Tuyul Trader (QRIS / transfer bank, verifikasi
// operator di /ctrl). Server-only, tanpa provider eksternal: kolom
// provider='manual', provider_reference NULL disiapkan untuk provider
// masa depan tanpa mengubah bentuk publik.
//
// Aturan inti:
// - Satu pembayaran pending per pengguna (indeks unik parsial).
// - Pending kedaluwarsa (>24 jam) TANPA bukti otomatis cancelled saat
//   pembayaran baru dibuat; pending yang sudah ada buktinya tetap
//   menunggu review dan memblokir pembayaran baru (409 + existing).
// - totalAmountIdr unik di antara pending lewat uniqueCode 1..999,
//   supaya operator bisa mencocokkan nominal transfer persis.
// - Gambar QRIS & bukti transfer divalidasi dari header/magic bytes
//   nyata dan metadata-nya dibuang (EXIF/XMP/ICC/komentar) sebelum
//   disimpan. Gambar tidak pernah masuk audit/log.
// - Approve idempoten dan transaksional. Premium manual lama yang
//   granted tanpa tier_expires_at = tanpa kedaluwarsa: approve TIDAK
//   menurunkannya menjadi terbatas (expiry tetap NULL).

import { createHash, randomBytes, randomInt } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { entitlementPackage } from "./entitlement.js";
import { deleteImage, getImageDataUrl, putImage } from "./images.js";

// ------------------------------------------------------------------- error

export class PaymentError extends Error {
  status: number;
  existing?: unknown;
  constructor(status: number, message: string, existing?: unknown) {
    super(message);
    this.name = "PaymentError";
    this.status = status;
    if (existing !== undefined) this.existing = existing;
  }
}

const bad = (message: string): PaymentError => new PaymentError(400, message);
const notFound = (message: string): PaymentError => new PaymentError(404, message);
const conflict = (message: string, existing?: unknown): PaymentError =>
  new PaymentError(409, message, existing);

// -------------------------------------------------------------------- tipe

export type PaymentMethod = "qris" | "bank";
export type PaymentStatus = "pending" | "approved" | "rejected" | "cancelled";
export type ImageMime = "image/png" | "image/jpeg" | "image/webp";

export interface SanitizedImage {
  dataUrl: string;
  mime: ImageMime;
  width: number;
  height: number;
  bytes: number;
  sha256: string;
}

export interface PaymentSettings {
  qrisEnabled: boolean;
  bankEnabled: boolean;
  qrisImage: {
    configured: true;
    mime: ImageMime;
    width: number;
    height: number;
    bytes: number;
    updatedAt: string | null;
  } | null;
  bankName: string;
  accountNumber: string;
  accountHolder: string;
  updatedAt: string | null;
}

export interface PaymentPlan {
  id: number;
  packageKey: "premium" | null;
  name: string;
  priceIdr: number;
  durationDays: number;
  active: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface PublicPayment {
  id: number;
  invoiceId: string;
  userId: number;
  username?: string | null;
  planId: number | null;
  planName: string;
  durationDays: number;
  amountIdr: number;
  uniqueCode: number;
  totalAmountIdr: number;
  method: PaymentMethod;
  status: PaymentStatus;
  proof: {
    submitted: true;
    mime: ImageMime;
    width: number;
    height: number;
    bytes: number;
    submittedAt: string | null;
  } | null;
  createdAt: string;
  expiresAt: string;
  submittedAt: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
  premiumStartsAt: string | null;
  premiumExpiresAt: string | null;
  provider: string;
  providerReference: string | null;
  /** Bukti sama pernah dipakai invoice lain (peringatan operator). */
  proofDuplicate: { invoiceId: string; status: PaymentStatus } | null;
}

export interface PublicPaymentConfig {
  available: boolean;
  plans: PaymentPlan[];
  methods: {
    qris: { enabled: boolean; configured: boolean };
    bank: {
      enabled: boolean;
      bankName: string;
      accountNumber: string;
      accountHolder: string;
    };
  };
  note: string;
}

type NowInput = Date | number | string | undefined;

const PAYMENT_TTL_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
export const PROOF_MAX_BYTES = 512 * 1024;

function toMs(now: NowInput): number {
  if (now === undefined) return Date.now();
  const ms =
    now instanceof Date ? now.getTime() : typeof now === "number" ? now : Date.parse(now);
  if (!Number.isFinite(ms)) throw bad("Waktu tidak valid");
  return ms;
}
const iso = (ms: number): string => new Date(ms).toISOString();

// ------------------------------------------------------------------- skema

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

function ensureColumns(
  db: DatabaseSync,
  table: string,
  columns: Record<string, string>,
): void {
  const existing = tableColumns(db, table);
  if (existing.size === 0) return;
  for (const [name, definition] of Object.entries(columns)) {
    if (!existing.has(name)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    }
  }
}

/**
 * Skema pembayaran (idempoten, aman snapshot lama): tabel dibuat bila
 * belum ada, kolom yang kurang ditambahkan, users.tier_expires_at
 * (dan tier_granted_at bila belum ada) ditambahkan bila users ada.
 * Baris singleton payment_settings id=1 selalu ada setelah ini.
 * WAJIB dipanggil sebelum hidrasi snapshot supaya kolom pembayaran
 * ada saat baris snapshot dimasukkan.
 */
export function ensurePaymentSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS payment_settings (
      id                    INTEGER PRIMARY KEY CHECK (id = 1),
      qris_enabled          INTEGER NOT NULL DEFAULT 0,
      bank_enabled          INTEGER NOT NULL DEFAULT 0,
      qris_image_data_url   TEXT,
      qris_image_path       TEXT,
      qris_image_mime       TEXT,
      qris_image_width      INTEGER,
      qris_image_height     INTEGER,
      qris_image_bytes      INTEGER,
      qris_image_sha256     TEXT,
      qris_image_updated_at TEXT,
      bank_name             TEXT NOT NULL DEFAULT '',
      account_number        TEXT NOT NULL DEFAULT '',
      account_holder        TEXT NOT NULL DEFAULT '',
      updated_at            TEXT
    );
    CREATE TABLE IF NOT EXISTS payment_plans (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      name          TEXT    NOT NULL,
      price_idr     INTEGER NOT NULL CHECK (price_idr > 0),
      duration_days INTEGER NOT NULL CHECK (duration_days > 0),
      active        INTEGER NOT NULL DEFAULT 1,
      sort_order    INTEGER NOT NULL DEFAULT 0,
      package_key   TEXT,
      created_at    TEXT    NOT NULL,
      updated_at    TEXT    NOT NULL
    );
    CREATE TABLE IF NOT EXISTS payments (
      id                    INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_id            TEXT    NOT NULL UNIQUE,
      user_id               INTEGER NOT NULL,
      plan_id               INTEGER,
      plan_name             TEXT    NOT NULL DEFAULT '',
      duration_days         INTEGER NOT NULL DEFAULT 0,
      amount_idr            INTEGER NOT NULL,
      unique_code           INTEGER NOT NULL,
      total_amount_idr      INTEGER NOT NULL,
      method                TEXT    NOT NULL CHECK (method IN ('qris','bank')),
      status                TEXT    NOT NULL DEFAULT 'pending'
                            CHECK (status IN ('pending','approved','rejected','cancelled')),
      proof_image_data_url  TEXT,
      proof_image_path      TEXT,
      proof_mime            TEXT,
      proof_width           INTEGER,
      proof_height          INTEGER,
      proof_bytes           INTEGER,
      proof_sha256          TEXT,
      proof_submitted_at    TEXT,
      created_at            TEXT    NOT NULL,
      expires_at            TEXT    NOT NULL,
      reviewed_at           TEXT,
      reviewed_by           INTEGER,
      review_note           TEXT,
      premium_starts_at     TEXT,
      premium_expires_at    TEXT,
      provider              TEXT    NOT NULL DEFAULT 'manual',
      provider_reference    TEXT,
      updated_at            TEXT
    );
    CREATE TABLE IF NOT EXISTS audit_log (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    INTEGER,
      action     TEXT NOT NULL,
      detail     TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
  `);
  // Tabel dari snapshot/skema parsial lama: lengkapi kolom yang kurang.
  ensureColumns(db, "payment_settings", {
    qris_enabled: "INTEGER NOT NULL DEFAULT 0",
    bank_enabled: "INTEGER NOT NULL DEFAULT 0",
    qris_image_data_url: "TEXT",
    qris_image_path: "TEXT",
    qris_image_mime: "TEXT",
    qris_image_width: "INTEGER",
    qris_image_height: "INTEGER",
    qris_image_bytes: "INTEGER",
    qris_image_sha256: "TEXT",
    qris_image_updated_at: "TEXT",
    bank_name: "TEXT NOT NULL DEFAULT ''",
    account_number: "TEXT NOT NULL DEFAULT ''",
    account_holder: "TEXT NOT NULL DEFAULT ''",
    updated_at: "TEXT",
  });
  ensureColumns(db, "payment_plans", {
    name: "TEXT NOT NULL DEFAULT ''",
    price_idr: "INTEGER NOT NULL DEFAULT 0",
    duration_days: "INTEGER NOT NULL DEFAULT 0",
    active: "INTEGER NOT NULL DEFAULT 1",
    sort_order: "INTEGER NOT NULL DEFAULT 0",
    package_key: "TEXT",
    created_at: "TEXT NOT NULL DEFAULT ''",
    updated_at: "TEXT NOT NULL DEFAULT ''",
  });
  ensureColumns(db, "payments", {
    plan_id: "INTEGER",
    plan_name: "TEXT NOT NULL DEFAULT ''",
    duration_days: "INTEGER NOT NULL DEFAULT 0",
    proof_image_data_url: "TEXT",
    proof_image_path: "TEXT",
    proof_mime: "TEXT",
    proof_width: "INTEGER",
    proof_height: "INTEGER",
    proof_bytes: "INTEGER",
    proof_sha256: "TEXT",
    proof_submitted_at: "TEXT",
    reviewed_at: "TEXT",
    reviewed_by: "INTEGER",
    review_note: "TEXT",
    premium_starts_at: "TEXT",
    premium_expires_at: "TEXT",
    provider: "TEXT NOT NULL DEFAULT 'manual'",
    provider_reference: "TEXT",
    updated_at: "TEXT",
  });
  if (tableColumns(db, "users").size > 0) {
    ensureColumns(db, "users", {
      tier_granted_at: "TEXT",
      tier_expires_at: "TEXT",
    });
  }
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_invoice
      ON payments (invoice_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_one_pending_per_user
      ON payments (user_id) WHERE status = 'pending';
    CREATE INDEX IF NOT EXISTS idx_payments_user_created
      ON payments (user_id, created_at, id);
    CREATE INDEX IF NOT EXISTS idx_payments_status_created
      ON payments (status, created_at, id);
    INSERT OR IGNORE INTO payment_settings (id) VALUES (1);
  `);
}

// ------------------------------------------------------------------- audit

function audit(
  db: DatabaseSync,
  action: string,
  detail: Record<string, unknown>,
  userId: number | null,
  atMs: number = Date.now(),
): void {
  // Detail TIDAK PERNAH memuat gambar atau nomor rekening penuh.
  const cols = tableColumns(db, "audit_log");
  if (cols.size === 0) return;
  if (cols.has("user_id")) {
    db.prepare(
      "INSERT INTO audit_log (user_id, action, detail, created_at) VALUES (?, ?, ?, ?)",
    ).run(userId, action, JSON.stringify(detail), iso(atMs));
  } else {
    db.prepare(
      "INSERT INTO audit_log (action, detail, created_at) VALUES (?, ?, ?)",
    ).run(action, JSON.stringify(detail), iso(atMs));
  }
}

function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* transaksi sudah tertutup */
    }
    throw err;
  }
}

// ------------------------------------------------------------- validasi umum

function requireId(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw bad(`${label} tidak valid`);
  }
  return value;
}

function optionalActor(actorId: unknown): number | null {
  return typeof actorId === "number" && Number.isInteger(actorId) && actorId > 0
    ? actorId
    : null;
}

function cleanText(
  value: unknown,
  label: string,
  maxLength: number,
  opts: { allowEmpty?: boolean; multiline?: boolean } = {},
): string {
  if (typeof value !== "string") throw bad(`${label} harus berupa teks`);
  const text = value.trim();
  if (!opts.allowEmpty && text.length === 0) throw bad(`${label} wajib diisi`);
  if (text.length > maxLength) {
    throw bad(`${label} maksimal ${maxLength} karakter`);
  }
  const control = opts.multiline
    ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/
    : /[\u0000-\u001f\u007f]/;
  if (control.test(text) || /[<>]/.test(text)) {
    throw bad(`${label} mengandung karakter tidak aman`);
  }
  return text;
}

function cleanAccountNumber(value: unknown): string {
  if (typeof value !== "string") throw bad("Nomor rekening harus berupa teks");
  const text = value.trim();
  if (text === "") return "";
  if (
    !/^[0-9][0-9 -]*[0-9]$/.test(text) ||
    text.length < 5 ||
    text.length > 30 ||
    text.replace(/[^0-9]/g, "").length < 5 ||
    /[ -]{2,}/.test(text)
  ) {
    throw bad("Nomor rekening harus 5-30 karakter digit, spasi, atau strip");
  }
  return text;
}

// ---------------------------------------------------------- validasi gambar

export interface ImageValidationOptions {
  maxBytes?: number;
  minDimension?: number;
  maxDimension?: number;
  label?: string;
}

interface ParsedImage {
  width: number;
  height: number;
  sanitized: Buffer;
}

// CRC32 (PNG) — tabel dibuat sekali.
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf: Buffer, start: number, end: number): number {
  let crc = 0xffffffff;
  for (let i = start; i < end; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_KEEP = new Set(["IHDR", "PLTE", "tRNS", "IDAT", "IEND"]);
const PNG_ANIMATED = new Set(["acTL", "fcTL", "fdAT"]);

function parsePng(buf: Buffer, label: string): ParsedImage {
  const fail = (msg: string): never => {
    throw bad(`${label} bukan PNG yang valid: ${msg}`);
  };
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    fail("tanda tangan berkas tidak cocok");
  }
  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = -1;
  let seenIhdr = false;
  let seenPlte = false;
  let seenIdat = false;
  let idatBytes = 0;
  let seenIend = false;
  const kept: Buffer[] = [PNG_SIGNATURE];
  while (pos < buf.length) {
    if (pos + 8 > buf.length) fail("chunk terpotong");
    const length = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    if (!/^[A-Za-z]{4}$/.test(type)) fail("tipe chunk tidak valid");
    const dataStart = pos + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) fail("chunk melewati akhir berkas");
    if (crc32(buf, pos + 4, dataEnd) !== buf.readUInt32BE(dataEnd)) {
      fail(`CRC chunk ${type} tidak cocok`);
    }
    if (PNG_ANIMATED.has(type)) fail("PNG animasi (APNG) tidak diterima");
    if (!seenIhdr && type !== "IHDR") fail("chunk pertama harus IHDR");
    switch (type) {
      case "IHDR": {
        if (seenIhdr || length !== 13) fail("IHDR ganda atau rusak");
        seenIhdr = true;
        width = buf.readUInt32BE(dataStart);
        height = buf.readUInt32BE(dataStart + 4);
        const bitDepth = buf[dataStart + 8];
        colorType = buf[dataStart + 9];
        const compression = buf[dataStart + 10];
        const filter = buf[dataStart + 11];
        const interlace = buf[dataStart + 12];
        const depths: Record<number, number[]> = {
          0: [1, 2, 4, 8, 16],
          2: [8, 16],
          3: [1, 2, 4, 8],
          4: [8, 16],
          6: [8, 16],
        };
        if (
          width === 0 || height === 0 ||
          !(colorType in depths) || !depths[colorType].includes(bitDepth) ||
          compression !== 0 || filter !== 0 || interlace > 1
        ) {
          fail("header IHDR tidak valid");
        }
        break;
      }
      case "PLTE":
        if (seenPlte || seenIdat || length === 0 || length % 3 !== 0 || length > 768) {
          fail("PLTE tidak valid");
        }
        seenPlte = true;
        break;
      case "tRNS":
        if (seenIdat) fail("tRNS harus sebelum IDAT");
        break;
      case "IDAT":
        seenIdat = true;
        idatBytes += length;
        break;
      case "IEND":
        if (length !== 0) fail("IEND tidak valid");
        seenIend = true;
        if (dataEnd + 4 !== buf.length) fail("ada data setelah IEND");
        break;
      default:
        // Chunk kritis tak dikenal wajib ditolak; ancillary dibuang.
        if (type[0] >= "A" && type[0] <= "Z") fail(`chunk kritis ${type} tidak dikenal`);
        break;
    }
    if (PNG_KEEP.has(type)) kept.push(buf.subarray(pos, dataEnd + 4));
    pos = dataEnd + 4;
    if (seenIend) break;
  }
  if (!seenIhdr || !seenIdat || idatBytes === 0 || !seenIend) {
    fail("struktur PNG tidak lengkap");
  }
  if (colorType === 3 && !seenPlte) fail("PNG palet tanpa PLTE");
  return { width, height, sanitized: Buffer.concat(kept) };
}

const JPEG_SOF = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7,
  0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

function parseJpeg(buf: Buffer, label: string): ParsedImage {
  const fail = (msg: string): never => {
    throw bad(`${label} bukan JPEG yang valid: ${msg}`);
  };
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    fail("tanda tangan berkas tidak cocok");
  }
  let width = 0;
  let height = 0;
  let seenSof = false;
  let seenSos = false;
  let seenEoi = false;
  const kept: Buffer[] = [buf.subarray(0, 2)];
  let pos = 2;
  while (pos < buf.length) {
    if (buf[pos] !== 0xff) fail("penanda segmen tidak ditemukan");
    // Lewati byte pengisi 0xFF berurutan sebelum penanda.
    let markerPos = pos;
    while (markerPos < buf.length && buf[markerPos] === 0xff) markerPos++;
    if (markerPos >= buf.length) fail("berkas terpotong");
    const marker = buf[markerPos];
    if (marker === 0x00) fail("penanda segmen tidak valid");
    const segmentStart = markerPos - 1;
    if (marker === 0xd9) {
      // EOI: harus tepat di akhir berkas.
      if (markerPos + 1 !== buf.length) fail("ada data setelah akhir JPEG");
      kept.push(buf.subarray(segmentStart, markerPos + 1));
      seenEoi = true;
      pos = buf.length;
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      kept.push(buf.subarray(segmentStart, markerPos + 1));
      pos = markerPos + 1;
      continue;
    }
    if (marker === 0xd8) fail("SOI ganda");
    if (markerPos + 3 > buf.length) fail("segmen terpotong");
    const length = buf.readUInt16BE(markerPos + 1);
    if (length < 2) fail("panjang segmen tidak valid");
    const segmentEnd = markerPos + 1 + length;
    if (segmentEnd > buf.length) fail("segmen melewati akhir berkas");
    const dataStart = markerPos + 3;
    if (JPEG_SOF.has(marker)) {
      if (seenSof) fail("SOF ganda");
      if (length < 8) fail("SOF rusak");
      const components = buf[dataStart + 5];
      if (components < 1 || components > 4 || length !== 8 + 3 * components) {
        fail("SOF rusak");
      }
      height = buf.readUInt16BE(dataStart + 1);
      width = buf.readUInt16BE(dataStart + 3);
      if (width === 0 || height === 0) fail("dimensi SOF tidak valid");
      seenSof = true;
    }
    const strip =
      (marker >= 0xe1 && marker <= 0xef) || marker === 0xfe; // APP1-APP15, COM
    if (!strip) kept.push(buf.subarray(segmentStart, segmentEnd));
    pos = segmentEnd;
    if (marker === 0xda) {
      // SOS: data entropy sampai penanda berikutnya (FF00 = byte 0xFF
      // literal, FFD0-FFD7 restart, penanda lain mengakhiri scan).
      seenSos = true;
      let i = pos;
      while (i < buf.length) {
        if (buf[i] !== 0xff) {
          i++;
          continue;
        }
        if (i + 1 >= buf.length) fail("data scan terpotong");
        const next = buf[i + 1];
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
          i += 2;
        } else if (next === 0xff) {
          i += 1; // byte pengisi
        } else {
          break;
        }
      }
      if (i === pos) fail("data scan kosong");
      kept.push(buf.subarray(pos, i));
      pos = i;
    }
  }
  if (!seenSof || !seenSos || !seenEoi) fail("struktur JPEG tidak lengkap");
  return { width, height, sanitized: Buffer.concat(kept) };
}

const WEBP_STRIP = new Set(["EXIF", "XMP ", "ICCP"]);

function parseWebp(buf: Buffer, label: string): ParsedImage {
  const fail = (msg: string): never => {
    throw bad(`${label} bukan WebP yang valid: ${msg}`);
  };
  if (
    buf.length < 20 ||
    buf.toString("ascii", 0, 4) !== "RIFF" ||
    buf.toString("ascii", 8, 12) !== "WEBP" ||
    buf.readUInt32LE(4) !== buf.length - 8
  ) {
    fail("header RIFF/WEBP tidak cocok");
  }
  interface Chunk { type: string; data: Buffer }
  const chunks: Chunk[] = [];
  let pos = 12;
  while (pos < buf.length) {
    if (pos + 8 > buf.length) fail("chunk terpotong");
    const type = buf.toString("ascii", pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    const dataStart = pos + 8;
    const dataEnd = dataStart + size;
    if (dataEnd > buf.length) fail("chunk melewati akhir berkas");
    chunks.push({ type, data: buf.subarray(dataStart, dataEnd) });
    pos = dataEnd + (size % 2);
    if (pos > buf.length) fail("chunk melewati akhir berkas");
  }
  if (pos !== buf.length || chunks.length === 0) fail("struktur chunk tidak valid");
  if (chunks.some((c) => c.type === "ANIM" || c.type === "ANMF")) {
    fail("WebP animasi tidak diterima");
  }
  const vp8xIndex = chunks.findIndex((c) => c.type === "VP8X");
  if (vp8xIndex > 0) fail("VP8X harus chunk pertama");
  let canvasWidth = 0;
  let canvasHeight = 0;
  if (vp8xIndex === 0) {
    const data = chunks[0].data;
    if (data.length !== 10) fail("VP8X rusak");
    if (data[0] & 0x02) fail("WebP animasi tidak diterima");
    canvasWidth = 1 + (data[4] | (data[5] << 8) | (data[6] << 16));
    canvasHeight = 1 + (data[7] | (data[8] << 8) | (data[9] << 16));
  }
  const imageChunks = chunks.filter((c) => c.type === "VP8 " || c.type === "VP8L");
  if (imageChunks.length !== 1) fail("chunk gambar VP8/VP8L harus tepat satu");
  const image = imageChunks[0];
  let width = 0;
  let height = 0;
  if (image.type === "VP8 ") {
    const d = image.data;
    if (
      d.length < 10 || (d[0] & 0x01) !== 0 ||
      d[3] !== 0x9d || d[4] !== 0x01 || d[5] !== 0x2a
    ) {
      fail("frame VP8 tidak valid");
    }
    width = d.readUInt16LE(6) & 0x3fff;
    height = d.readUInt16LE(8) & 0x3fff;
  } else {
    const d = image.data;
    if (d.length < 5 || d[0] !== 0x2f) fail("frame VP8L tidak valid");
    const bits = d.readUInt32LE(1);
    width = (bits & 0x3fff) + 1;
    height = ((bits >>> 14) & 0x3fff) + 1;
    if ((bits >>> 29) !== 0) fail("versi VP8L tidak dikenal");
  }
  if (width === 0 || height === 0) fail("dimensi gambar tidak valid");
  if (canvasWidth > 0 && (canvasWidth !== width || canvasHeight !== height)) {
    fail("dimensi kanvas VP8X tidak cocok dengan frame");
  }
  const kept: Buffer[] = [];
  for (const chunk of chunks) {
    if (WEBP_STRIP.has(chunk.type)) continue;
    let data = chunk.data;
    if (chunk.type === "VP8X") {
      data = Buffer.from(data);
      // Bersihkan flag ICC (0x20), EXIF (0x08), XMP (0x04): chunk-nya
      // sudah dibuang di atas.
      data[0] &= ~(0x20 | 0x08 | 0x04);
    }
    const header = Buffer.alloc(8);
    header.write(chunk.type, 0, "ascii");
    header.writeUInt32LE(data.length, 4);
    kept.push(header, data);
    if (data.length % 2 === 1) kept.push(Buffer.from([0]));
  }
  const body = Buffer.concat(kept);
  const riff = Buffer.alloc(12);
  riff.write("RIFF", 0, "ascii");
  riff.writeUInt32LE(body.length + 4, 4);
  riff.write("WEBP", 8, "ascii");
  return { width, height, sanitized: Buffer.concat([riff, body]) };
}

/**
 * Validasi + sanitasi data URL gambar. Hanya PNG/JPEG/WebP base64
 * ketat; magic bytes harus cocok dengan mime, dimensi dibaca dari
 * header nyata, metadata dibuang. SVG/GIF/animasi ditolak. Gambar
 * tidak pernah di-log. Mengembalikan data URL hasil sanitasi.
 */
export function validateAndSanitizeImageDataUrl(
  value: unknown,
  opts: ImageValidationOptions = {},
): SanitizedImage {
  const label = opts.label ?? "Gambar";
  const maxBytes = opts.maxBytes ?? PROOF_MAX_BYTES;
  const minDimension = opts.minDimension ?? 1;
  const maxDimension = opts.maxDimension ?? 4096;
  if (typeof value !== "string" || value.length === 0) {
    throw bad(`${label} wajib berupa data URL gambar`);
  }
  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match) {
    throw bad(`${label} harus PNG, JPEG, atau WebP (data URL base64)`);
  }
  const mime = `image/${match[1]}` as ImageMime;
  const base64 = match[2];
  if (base64.length % 4 !== 0) throw bad(`${label} base64 tidak valid`);
  // Tolak sebelum decode bila pasti melewati batas ukuran.
  if (Math.floor((base64.length * 3) / 4) > maxBytes + 3) {
    throw bad(`${label} maksimal ${Math.floor(maxBytes / 1024)} KB`);
  }
  const buf = Buffer.from(base64, "base64");
  if (buf.length === 0 || buf.toString("base64") !== base64) {
    throw bad(`${label} base64 tidak valid`);
  }
  if (buf.length > maxBytes) {
    throw bad(`${label} maksimal ${Math.floor(maxBytes / 1024)} KB`);
  }
  const parsed =
    mime === "image/png"
      ? parsePng(buf, label)
      : mime === "image/jpeg"
        ? parseJpeg(buf, label)
        : parseWebp(buf, label);
  if (
    parsed.width < minDimension || parsed.height < minDimension ||
    parsed.width > maxDimension || parsed.height > maxDimension
  ) {
    throw bad(
      `${label} dimensi harus ${minDimension}-${maxDimension} piksel per sisi ` +
        `(terbaca ${parsed.width}x${parsed.height})`,
    );
  }
  const sanitized = parsed.sanitized;
  return {
    dataUrl: `data:${mime};base64,${sanitized.toString("base64")}`,
    mime,
    width: parsed.width,
    height: parsed.height,
    bytes: sanitized.length,
    sha256: createHash("sha256").update(sanitized).digest("hex"),
  };
}

// ----------------------------------------------------------------- settings

interface SettingsRow {
  qris_enabled: number;
  bank_enabled: number;
  qris_image_data_url: string | null;
  qris_image_path?: string | null;
  qris_image_mime: string | null;
  qris_image_width: number | null;
  qris_image_height: number | null;
  qris_image_bytes: number | null;
  qris_image_updated_at: string | null;
  bank_name: string;
  account_number: string;
  account_holder: string;
  updated_at: string | null;
}

function settingsRow(db: DatabaseSync): SettingsRow {
  ensurePaymentSchema(db);
  return db
    .prepare("SELECT * FROM payment_settings WHERE id = 1")
    .get() as unknown as SettingsRow;
}

export function getPaymentSettings(db: DatabaseSync): PaymentSettings {
  const row = settingsRow(db);
  const configured = Boolean(row.qris_image_path || row.qris_image_data_url);
  return {
    qrisEnabled: row.qris_enabled === 1,
    bankEnabled: row.bank_enabled === 1,
    qrisImage: configured
      ? {
          configured: true,
          mime: (row.qris_image_mime ?? "image/png") as ImageMime,
          width: row.qris_image_width ?? 0,
          height: row.qris_image_height ?? 0,
          bytes: row.qris_image_bytes ?? 0,
          updatedAt: row.qris_image_updated_at,
        }
      : null,
    bankName: row.bank_name ?? "",
    accountNumber: row.account_number ?? "",
    accountHolder: row.account_holder ?? "",
    updatedAt: row.updated_at,
  };
}

/** Gambar QRIS tersimpan (sudah tersanitasi), atau null bila belum diatur. */
export function getQrisImage(
  db: DatabaseSync,
): {
  imageDataUrl: string;
  mime: ImageMime;
  width: number;
  height: number;
  bytes: number;
  enabled: boolean;
  updatedAt: string | null;
} | null {
  const row = settingsRow(db);
  const dataUrl = getImageDataUrl(db, row.qris_image_path) ?? row.qris_image_data_url;
  if (!dataUrl) return null;
  return {
    imageDataUrl: dataUrl,
    mime: (row.qris_image_mime ?? "image/png") as ImageMime,
    width: row.qris_image_width ?? 0,
    height: row.qris_image_height ?? 0,
    bytes: row.qris_image_bytes ?? 0,
    enabled: row.qris_enabled === 1,
    updatedAt: row.qris_image_updated_at,
  };
}

export interface PaymentSettingsPatch {
  qrisEnabled?: boolean;
  bankEnabled?: boolean;
  qrisImageDataUrl?: string | null;
  bankName?: string;
  accountNumber?: string;
  accountHolder?: string;
}

export function updatePaymentSettings(
  db: DatabaseSync,
  input: PaymentSettingsPatch,
  actorId: number | null,
): PaymentSettings {
  if (!input || typeof input !== "object") throw bad("Pengaturan pembayaran tidak valid");
  return withTransaction(db, () => {
    const row = settingsRow(db);
    const next = {
      qrisEnabled: row.qris_enabled === 1,
      bankEnabled: row.bank_enabled === 1,
      bankName: row.bank_name ?? "",
      accountNumber: row.account_number ?? "",
      accountHolder: row.account_holder ?? "",
    };
    let image: SanitizedImage | null | undefined; // undefined = tidak diubah
    const changed: string[] = [];
    if ("qrisEnabled" in input) {
      if (typeof input.qrisEnabled !== "boolean") throw bad("qrisEnabled harus boolean");
      next.qrisEnabled = input.qrisEnabled;
      changed.push("qrisEnabled");
    }
    if ("bankEnabled" in input) {
      if (typeof input.bankEnabled !== "boolean") throw bad("bankEnabled harus boolean");
      next.bankEnabled = input.bankEnabled;
      changed.push("bankEnabled");
    }
    if ("qrisImageDataUrl" in input) {
      image =
        input.qrisImageDataUrl === null
          ? null
          : validateAndSanitizeImageDataUrl(input.qrisImageDataUrl, {
              maxBytes: PROOF_MAX_BYTES,
              minDimension: 1,
              maxDimension: 4096,
              label: "Gambar QRIS",
            });
      changed.push("qrisImage");
    }
    if ("bankName" in input) {
      next.bankName = cleanText(input.bankName, "Nama bank", 80, { allowEmpty: true });
      changed.push("bankName");
    }
    if ("accountNumber" in input) {
      next.accountNumber = cleanAccountNumber(input.accountNumber);
      changed.push("accountNumber");
    }
    if ("accountHolder" in input) {
      next.accountHolder = cleanText(input.accountHolder, "Nama pemilik rekening", 80, {
        allowEmpty: true,
      });
      changed.push("accountHolder");
    }
    const hasImage = image === undefined ? Boolean(row.qris_image_path || row.qris_image_data_url) : image !== null;
    if (next.qrisEnabled && !hasImage) {
      throw bad("QRIS hanya bisa diaktifkan bila gambar QRIS sudah diunggah");
    }
    if (
      next.bankEnabled &&
      (!next.bankName || !next.accountNumber || !next.accountHolder)
    ) {
      throw bad(
        "Transfer bank hanya bisa diaktifkan bila nama bank, nomor rekening, dan nama pemilik terisi",
      );
    }
    const now = iso(Date.now());
    if (image === undefined) {
      db.prepare(
        `UPDATE payment_settings SET qris_enabled = ?, bank_enabled = ?,
           bank_name = ?, account_number = ?, account_holder = ?, updated_at = ?
         WHERE id = 1`,
      ).run(
        next.qrisEnabled ? 1 : 0,
        next.bankEnabled ? 1 : 0,
        next.bankName,
        next.accountNumber,
        next.accountHolder,
        now,
      );
    } else if (image === null) {
      deleteImage(db, row.qris_image_path);
      db.prepare(
        `UPDATE payment_settings SET qris_enabled = ?, bank_enabled = ?,
           qris_image_data_url = NULL, qris_image_path = NULL, qris_image_mime = NULL,
           qris_image_width = NULL, qris_image_height = NULL,
           qris_image_bytes = NULL, qris_image_sha256 = NULL,
           qris_image_updated_at = NULL,
           bank_name = ?, account_number = ?, account_holder = ?, updated_at = ?
         WHERE id = 1`,
      ).run(
        next.qrisEnabled ? 1 : 0,
        next.bankEnabled ? 1 : 0,
        next.bankName,
        next.accountNumber,
        next.accountHolder,
        now,
      );
    } else {
      const path = putImage(db, {
        kind: "qris", ownerUserId: optionalActor(actorId), dataUrl: image.dataUrl,
        mime: image.mime, width: image.width, height: image.height,
        bytes: image.bytes, sha256: image.sha256,
      });
      if (row.qris_image_path && row.qris_image_path !== path) deleteImage(db, row.qris_image_path);
      db.prepare(
        `UPDATE payment_settings SET qris_enabled = ?, bank_enabled = ?,
           qris_image_data_url = NULL, qris_image_path = ?, qris_image_mime = ?, qris_image_width = ?,
           qris_image_height = ?, qris_image_bytes = ?, qris_image_sha256 = ?,
           qris_image_updated_at = ?,
           bank_name = ?, account_number = ?, account_holder = ?, updated_at = ?
         WHERE id = 1`,
      ).run(
        next.qrisEnabled ? 1 : 0,
        next.bankEnabled ? 1 : 0,
        path,
        image.mime,
        image.width,
        image.height,
        image.bytes,
        image.sha256,
        now,
        next.bankName,
        next.accountNumber,
        next.accountHolder,
        now,
      );
    }
    const digits = next.accountNumber.replace(/[^0-9]/g, "");
    audit(
      db,
      "payment.settings.updated",
      {
        actorId: optionalActor(actorId),
        changed,
        qrisEnabled: next.qrisEnabled,
        bankEnabled: next.bankEnabled,
        qrisImageConfigured: hasImage,
        bankName: next.bankName,
        accountLast4: digits ? digits.slice(-4) : null,
      },
      optionalActor(actorId),
    );
    return getPaymentSettings(db);
  });
}

// -------------------------------------------------------------------- plans

interface PlanRow {
  id: number;
  package_key?: string | null;
  name: string;
  price_idr: number;
  duration_days: number;
  active: number;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

const toPlan = (row: PlanRow): PaymentPlan => ({
  id: row.id,
  packageKey: row.package_key === "premium" ? "premium" : null,
  name: row.name,
  priceIdr: row.price_idr,
  durationDays: row.duration_days,
  active: row.active === 1,
  sortOrder: row.sort_order,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

/**
 * Satukan katalog Premium dengan checkout: harga+durasi katalog
 * menjadi satu opsi pembayaran package_key='premium'. Opsi manual
 * lain tetap opsi durasi Premium tambahan. Premium nonaktif atau
 * harga/durasi kosong -> opsi katalog nonaktif.
 */
export function syncPremiumCatalogPlan(db: DatabaseSync): void {
  ensurePaymentSchema(db);
  const pkg = entitlementPackage(db, "premium");
  const row = db.prepare(
    "SELECT * FROM payment_plans WHERE package_key = 'premium' ORDER BY id LIMIT 1",
  ).get() as PlanRow | undefined;
  const now = iso(Date.now());
  if (pkg.active && pkg.priceIdr !== null && pkg.durationDays !== null) {
    const name = `${pkg.name} ${pkg.durationDays} hari`;
    if (!row) {
      db.prepare(
        `INSERT INTO payment_plans (name, price_idr, duration_days, active, sort_order, package_key, created_at, updated_at)
         VALUES (?, ?, ?, 1, -1000, 'premium', ?, ?)`,
      ).run(name, pkg.priceIdr, pkg.durationDays, now, now);
    } else if (row.name !== name || row.price_idr !== pkg.priceIdr ||
      row.duration_days !== pkg.durationDays || row.active !== 1) {
      db.prepare(
        `UPDATE payment_plans SET name=?, price_idr=?, duration_days=?, active=1, sort_order=-1000, updated_at=? WHERE id=?`,
      ).run(name, pkg.priceIdr, pkg.durationDays, now, row.id);
    }
  } else if (row && row.active === 1) {
    db.prepare("UPDATE payment_plans SET active=0, updated_at=? WHERE id=?").run(now, row.id);
  }
}

export function listPaymentPlans(
  db: DatabaseSync,
  opts: { activeOnly?: boolean } = {},
): PaymentPlan[] {
  ensurePaymentSchema(db);
  syncPremiumCatalogPlan(db);
  const premiumActive = entitlementPackage(db, "premium").active;
  const rows = (
    opts.activeOnly && !premiumActive
      ? []
      : opts.activeOnly
      ? db
          .prepare(
            "SELECT * FROM payment_plans WHERE active = 1 ORDER BY sort_order, id",
          )
          .all()
      : db.prepare("SELECT * FROM payment_plans ORDER BY sort_order, id").all()
  ) as unknown as PlanRow[];
  return rows.map(toPlan);
}

export interface PaymentPlanInput {
  name?: string;
  priceIdr?: number;
  durationDays?: number;
  active?: boolean;
  sortOrder?: number;
}

function validatePlanFields(
  input: PaymentPlanInput,
  base: { name: string; priceIdr: number; durationDays: number; active: boolean; sortOrder: number },
): typeof base {
  const next = { ...base };
  if ("name" in input) next.name = cleanText(input.name, "Nama paket", 60);
  if ("priceIdr" in input) {
    if (
      typeof input.priceIdr !== "number" ||
      !Number.isInteger(input.priceIdr) ||
      input.priceIdr < 1000 ||
      input.priceIdr > 100_000_000
    ) {
      throw bad("Harga paket harus bilangan bulat Rp1.000-Rp100.000.000");
    }
    next.priceIdr = input.priceIdr;
  }
  if ("durationDays" in input) {
    if (
      typeof input.durationDays !== "number" ||
      !Number.isInteger(input.durationDays) ||
      input.durationDays < 1 ||
      input.durationDays > 3650
    ) {
      throw bad("Durasi paket harus bilangan bulat 1-3650 hari");
    }
    next.durationDays = input.durationDays;
  }
  if ("active" in input) {
    if (typeof input.active !== "boolean") throw bad("active harus boolean");
    next.active = input.active;
  }
  if ("sortOrder" in input) {
    if (
      typeof input.sortOrder !== "number" ||
      !Number.isInteger(input.sortOrder) ||
      Math.abs(input.sortOrder) > 1_000_000
    ) {
      throw bad("sortOrder harus bilangan bulat");
    }
    next.sortOrder = input.sortOrder;
  }
  return next;
}

function planRow(db: DatabaseSync, id: number): PlanRow {
  ensurePaymentSchema(db);
  const row = db.prepare("SELECT * FROM payment_plans WHERE id = ?").get(id) as
    | PlanRow
    | undefined;
  if (!row) throw notFound("Paket pembayaran tidak ditemukan");
  return row;
}

export function createPaymentPlan(
  db: DatabaseSync,
  input: PaymentPlanInput,
  actorId: number | null,
): PaymentPlan {
  if (!input || typeof input !== "object") throw bad("Data paket tidak valid");
  ensurePaymentSchema(db);
  const fields = validatePlanFields(input, {
    name: "",
    priceIdr: 0,
    durationDays: 0,
    active: true,
    sortOrder: 0,
  });
  if (!fields.name) throw bad("Nama paket wajib diisi");
  if (!("priceIdr" in input)) throw bad("Harga paket wajib diisi");
  if (!("durationDays" in input)) throw bad("Durasi paket wajib diisi");
  const now = iso(Date.now());
  const inserted = db
    .prepare(
      `INSERT INTO payment_plans (name, price_idr, duration_days, active, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      fields.name,
      fields.priceIdr,
      fields.durationDays,
      fields.active ? 1 : 0,
      fields.sortOrder,
      now,
      now,
    );
  const plan = toPlan(planRow(db, Number(inserted.lastInsertRowid)));
  audit(
    db,
    "payment.plan.created",
    { actorId: optionalActor(actorId), planId: plan.id, name: plan.name, priceIdr: plan.priceIdr, durationDays: plan.durationDays, active: plan.active },
    optionalActor(actorId),
  );
  return plan;
}

export function updatePaymentPlan(
  db: DatabaseSync,
  id: number,
  input: PaymentPlanInput,
  actorId: number | null,
): PaymentPlan {
  requireId(id, "Paket");
  if (!input || typeof input !== "object") throw bad("Data paket tidak valid");
  const row = planRow(db, id);
  if (row.package_key === "premium") {
    throw bad("Opsi ini mengikuti katalog paket Premium. Edit nama, harga, durasi, atau status aktifnya di Katalog Paket.");
  }
  const fields = validatePlanFields(input, {
    name: row.name,
    priceIdr: row.price_idr,
    durationDays: row.duration_days,
    active: row.active === 1,
    sortOrder: row.sort_order,
  });
  db.prepare(
    `UPDATE payment_plans SET name = ?, price_idr = ?, duration_days = ?,
       active = ?, sort_order = ?, updated_at = ? WHERE id = ?`,
  ).run(
    fields.name,
    fields.priceIdr,
    fields.durationDays,
    fields.active ? 1 : 0,
    fields.sortOrder,
    iso(Date.now()),
    id,
  );
  const plan = toPlan(planRow(db, id));
  audit(
    db,
    "payment.plan.updated",
    { actorId: optionalActor(actorId), planId: plan.id, name: plan.name, priceIdr: plan.priceIdr, durationDays: plan.durationDays, active: plan.active },
    optionalActor(actorId),
  );
  return plan;
}

export function deletePaymentPlan(
  db: DatabaseSync,
  id: number,
  actorId: number | null,
): { deleted: boolean; deactivated: boolean } {
  requireId(id, "Paket");
  const row = planRow(db, id);
  if (row.package_key === "premium") {
    throw bad("Opsi ini mengikuti katalog paket Premium. Nonaktifkan atau ubah harganya di Katalog Paket.");
  }
  const used = db
    .prepare("SELECT COUNT(*) AS c FROM payments WHERE plan_id = ?")
    .get(id) as { c: number };
  if (used.c > 0) {
    // Pernah dipakai pembayaran: riwayat harus tetap utuh, cukup nonaktifkan.
    db.prepare("UPDATE payment_plans SET active = 0, updated_at = ? WHERE id = ?").run(
      iso(Date.now()),
      id,
    );
    audit(
      db,
      "payment.plan.deactivated",
      { actorId: optionalActor(actorId), planId: id, name: row.name, payments: used.c },
      optionalActor(actorId),
    );
    return { deleted: false, deactivated: true };
  }
  db.prepare("DELETE FROM payment_plans WHERE id = ?").run(id);
  audit(
    db,
    "payment.plan.deleted",
    { actorId: optionalActor(actorId), planId: id, name: row.name },
    optionalActor(actorId),
  );
  return { deleted: true, deactivated: false };
}

// ------------------------------------------------------------- config publik

export function publicPaymentConfig(db: DatabaseSync): PublicPaymentConfig {
  const settings = getPaymentSettings(db);
  const plans = listPaymentPlans(db, { activeOnly: true });
  const qrisReady = settings.qrisEnabled && settings.qrisImage !== null;
  const bankReady =
    settings.bankEnabled &&
    Boolean(settings.bankName && settings.accountNumber && settings.accountHolder);
  const available = plans.length > 0 && (qrisReady || bankReady);
  return {
    available,
    plans,
    methods: {
      qris: { enabled: settings.qrisEnabled, configured: settings.qrisImage !== null },
      bank: {
        enabled: settings.bankEnabled,
        // Rekening hanya diekspos saat metode bank aktif.
        bankName: settings.bankEnabled ? settings.bankName : "",
        accountNumber: settings.bankEnabled ? settings.accountNumber : "",
        accountHolder: settings.bankEnabled ? settings.accountHolder : "",
      },
    },
    note: available
      ? "Pembayaran manual: transfer sesuai nominal persis (termasuk kode unik), lalu unggah bukti pembayaran untuk diverifikasi operator."
      : "Pembayaran Premium belum tersedia saat ini.",
  };
}

// ----------------------------------------------------------------- payments

interface PaymentRow {
  id: number;
  invoice_id: string;
  user_id: number;
  username?: string | null;
  plan_id: number | null;
  plan_name: string;
  duration_days: number;
  amount_idr: number;
  unique_code: number;
  total_amount_idr: number;
  method: PaymentMethod;
  status: PaymentStatus;
  proof_image_data_url: string | null;
  proof_image_path?: string | null;
  proof_mime: string | null;
  proof_width: number | null;
  proof_height: number | null;
  proof_bytes: number | null;
  proof_sha256: string | null;
  proof_submitted_at: string | null;
  created_at: string;
  expires_at: string;
  reviewed_at: string | null;
  reviewed_by: number | null;
  review_note: string | null;
  premium_starts_at: string | null;
  premium_expires_at: string | null;
  provider: string;
  provider_reference: string | null;
}

function paymentSelect(db: DatabaseSync): string {
  const userCols = tableColumns(db, "users");
  const username =
    userCols.size > 0 && userCols.has("username")
      ? "(SELECT username FROM users WHERE users.id = payments.user_id) AS username"
      : "NULL AS username";
  return `SELECT payments.*, ${username} FROM payments`;
}

function proofDuplicateOf(db: DatabaseSync | undefined, row: PaymentRow) {
  if (!db || !row.proof_sha256) return null;
  try {
    const other = db.prepare(
      `SELECT invoice_id, status FROM payments
       WHERE proof_sha256 = ? AND id != ? AND status IN ('pending','approved')
       ORDER BY id LIMIT 1`,
    ).get(row.proof_sha256, row.id) as { invoice_id: string; status: PaymentStatus } | undefined;
    return other ? { invoiceId: other.invoice_id, status: other.status } : null;
  } catch { return null; }
}

function toPublicPayment(row: PaymentRow, db?: DatabaseSync): PublicPayment {
  const hasProof = Boolean(row.proof_image_path || row.proof_image_data_url);
  return {
    id: row.id,
    invoiceId: row.invoice_id,
    userId: row.user_id,
    username: row.username ?? null,
    planId: row.plan_id,
    planName: row.plan_name,
    durationDays: row.duration_days,
    amountIdr: row.amount_idr,
    uniqueCode: row.unique_code,
    totalAmountIdr: row.total_amount_idr,
    method: row.method,
    status: row.status,
    proof: hasProof
      ? {
          submitted: true,
          mime: (row.proof_mime ?? "image/png") as ImageMime,
          width: row.proof_width ?? 0,
          height: row.proof_height ?? 0,
          bytes: row.proof_bytes ?? 0,
          submittedAt: row.proof_submitted_at,
        }
      : null,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    submittedAt: row.proof_submitted_at,
    reviewedAt: row.reviewed_at,
    reviewNote: row.review_note,
    premiumStartsAt: row.premium_starts_at,
    premiumExpiresAt: row.premium_expires_at,
    provider: row.provider ?? "manual",
    providerReference: row.provider_reference,
    proofDuplicate: proofDuplicateOf(db, row),
  };
}

function paymentRowById(db: DatabaseSync, id: number): PaymentRow | undefined {
  ensurePaymentSchema(db);
  return db.prepare(`${paymentSelect(db)} WHERE payments.id = ?`).get(id) as
    | PaymentRow
    | undefined;
}

/**
 * Batalkan pending kedaluwarsa tanpa bukti (semua pengguna, supaya
 * nominal uniknya bebas lagi). Pending berbukti tidak disentuh.
 */
function expireStalePending(db: DatabaseSync, nowMs: number): void {
  const stale = db
    .prepare(
      `SELECT id, invoice_id, user_id FROM payments
       WHERE status = 'pending' AND proof_image_data_url IS NULL AND proof_image_path IS NULL AND expires_at <= ?`,
    )
    .all(iso(nowMs)) as { id: number; invoice_id: string; user_id: number }[];
  for (const row of stale) {
    db.prepare(
      "UPDATE payments SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'pending'",
    ).run(iso(nowMs), row.id);
    audit(
      db,
      "payment.expired",
      { paymentId: row.id, invoiceId: row.invoice_id, userId: row.user_id },
      row.user_id,
      nowMs,
    );
  }
}

const INVOICE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function newInvoiceId(db: DatabaseSync, nowMs: number): string {
  const d = new Date(nowMs);
  const date =
    `${d.getUTCFullYear()}` +
    `${String(d.getUTCMonth() + 1).padStart(2, "0")}` +
    `${String(d.getUTCDate()).padStart(2, "0")}`;
  for (let attempt = 0; attempt < 20; attempt++) {
    const bytes = randomBytes(6);
    let suffix = "";
    for (const b of bytes) suffix += INVOICE_ALPHABET[b % INVOICE_ALPHABET.length];
    const invoiceId = `TT-${date}-${suffix}`;
    const exists = db
      .prepare("SELECT id FROM payments WHERE invoice_id = ?")
      .get(invoiceId);
    if (!exists) return invoiceId;
  }
  throw conflict("Gagal membuat nomor invoice unik, coba lagi");
}

export function createPayment(
  db: DatabaseSync,
  userId: number,
  input: { planId: number; method: PaymentMethod },
  now?: NowInput,
): PublicPayment {
  requireId(userId, "Pengguna");
  if (!input || typeof input !== "object") throw bad("Data pembayaran tidak valid");
  requireId(input.planId, "Paket");
  if (input.method !== "qris" && input.method !== "bank") {
    throw bad("Metode pembayaran harus qris atau bank");
  }
  const nowMs = toMs(now);
  return withTransaction(db, () => {
    ensurePaymentSchema(db);
    syncPremiumCatalogPlan(db);
    if (!entitlementPackage(db, "premium").active) {
      throw conflict("Paket Premium sedang dinonaktifkan pemilik platform");
    }
    if (tableColumns(db, "users").size > 0) {
      const user = db.prepare("SELECT id FROM users WHERE id = ?").get(userId);
      if (!user) throw notFound("Pengguna tidak ditemukan");
    }
    const plan = db
      .prepare("SELECT * FROM payment_plans WHERE id = ?")
      .get(input.planId) as PlanRow | undefined;
    if (!plan) throw notFound("Paket pembayaran tidak ditemukan");
    if (plan.active !== 1) throw conflict("Paket pembayaran tidak aktif");
    const settings = getPaymentSettings(db);
    if (input.method === "qris" && !(settings.qrisEnabled && settings.qrisImage)) {
      throw conflict("Pembayaran QRIS belum tersedia");
    }
    if (
      input.method === "bank" &&
      !(
        settings.bankEnabled &&
        settings.bankName &&
        settings.accountNumber &&
        settings.accountHolder
      )
    ) {
      throw conflict("Pembayaran transfer bank belum tersedia");
    }
    expireStalePending(db, nowMs);
    const existing = db
      .prepare(`${paymentSelect(db)} WHERE payments.user_id = ? AND payments.status = 'pending'`)
      .get(userId) as PaymentRow | undefined;
    if (existing) {
      throw conflict(
        "Masih ada pembayaran pending. Selesaikan atau batalkan dulu sebelum membuat yang baru.",
        toPublicPayment(existing, db),
      );
    }
    const pendingTotals = new Set(
      (
        db
          .prepare("SELECT total_amount_idr FROM payments WHERE status = 'pending'")
          .all() as { total_amount_idr: number }[]
      ).map((r) => r.total_amount_idr),
    );
    let uniqueCode = 0;
    const start = randomInt(1, 1000);
    for (let i = 0; i < 999; i++) {
      const code = ((start - 1 + i) % 999) + 1;
      if (!pendingTotals.has(plan.price_idr + code)) {
        uniqueCode = code;
        break;
      }
    }
    if (uniqueCode === 0) {
      throw conflict("Kode unik pembayaran 1–999 untuk nominal ini sedang penuh dipakai pembayaran pending lain. Coba lagi nanti setelah ada yang selesai/kedaluwarsa.");
    }
    const invoiceId = newInvoiceId(db, nowMs);
    const createdAt = iso(nowMs);
    const expiresAt = iso(nowMs + PAYMENT_TTL_MS);
    const inserted = db
      .prepare(
        `INSERT INTO payments (
           invoice_id, user_id, plan_id, plan_name, duration_days, amount_idr,
           unique_code, total_amount_idr, method, status, created_at, expires_at,
           provider, provider_reference, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, 'manual', NULL, ?)`,
      )
      .run(
        invoiceId,
        userId,
        plan.id,
        plan.name,
        plan.duration_days,
        plan.price_idr,
        uniqueCode,
        plan.price_idr + uniqueCode,
        input.method,
        createdAt,
        expiresAt,
        createdAt,
      );
    const payment = toPublicPayment(
      paymentRowById(db, Number(inserted.lastInsertRowid)) as PaymentRow, db,
    );
    audit(
      db,
      "payment.created",
      {
        paymentId: payment.id,
        invoiceId: payment.invoiceId,
        userId,
        planId: plan.id,
        planName: plan.name,
        method: input.method,
        amountIdr: payment.amountIdr,
        uniqueCode: payment.uniqueCode,
        totalAmountIdr: payment.totalAmountIdr,
        expiresAt,
      },
      userId,
      nowMs,
    );
    return payment;
  });
}

export function listPaymentsForUser(db: DatabaseSync, userId: number): PublicPayment[] {
  requireId(userId, "Pengguna");
  ensurePaymentSchema(db);
  const rows = db
    .prepare(
      `${paymentSelect(db)} WHERE payments.user_id = ? ORDER BY payments.created_at DESC, payments.id DESC`,
    )
    .all(userId) as unknown as PaymentRow[];
  return rows.map((row) => toPublicPayment(row, db));
}

export function getPaymentForUser(
  db: DatabaseSync,
  userId: number,
  paymentId: number,
): PublicPayment | null {
  requireId(userId, "Pengguna");
  requireId(paymentId, "Pembayaran");
  const row = paymentRowById(db, paymentId);
  if (!row || row.user_id !== userId) return null;
  return toPublicPayment(row, db);
}

export function cancelPayment(
  db: DatabaseSync,
  userId: number,
  paymentId: number,
): PublicPayment {
  requireId(userId, "Pengguna");
  requireId(paymentId, "Pembayaran");
  return withTransaction(db, () => {
    const row = paymentRowById(db, paymentId);
    if (!row || row.user_id !== userId) throw notFound("Pembayaran tidak ditemukan");
    if (row.status === "cancelled") return toPublicPayment(row, db);
    if (row.status !== "pending") {
      throw conflict("Hanya pembayaran pending yang bisa dibatalkan");
    }
    db.prepare(
      "UPDATE payments SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'pending'",
    ).run(iso(Date.now()), paymentId);
    audit(
      db,
      "payment.cancelled",
      { paymentId, invoiceId: row.invoice_id, userId },
      userId,
    );
    return toPublicPayment(paymentRowById(db, paymentId) as PaymentRow, db);
  });
}

export function submitPaymentProof(
  db: DatabaseSync,
  userId: number,
  paymentId: number,
  imageDataUrl: unknown,
): PublicPayment {
  requireId(userId, "Pengguna");
  requireId(paymentId, "Pembayaran");
  return withTransaction(db, () => {
    const row = paymentRowById(db, paymentId);
    if (!row || row.user_id !== userId) throw notFound("Pembayaran tidak ditemukan");
    if (row.status !== "pending") {
      throw conflict("Bukti hanya bisa diunggah untuk pembayaran pending");
    }
    const image = validateAndSanitizeImageDataUrl(imageDataUrl, {
      maxBytes: PROOF_MAX_BYTES,
      minDimension: 200,
      maxDimension: 4096,
      label: "Bukti pembayaran",
    });
    const duplicate = db.prepare(
      `SELECT invoice_id FROM payments
       WHERE proof_sha256 = ? AND id != ? AND status IN ('pending','approved')
       ORDER BY id LIMIT 1`,
    ).get(image.sha256, paymentId) as { invoice_id: string } | undefined;
    if (duplicate) {
      throw conflict(
        `Bukti pembayaran ini sudah dipakai untuk invoice ${duplicate.invoice_id}. Unggah bukti transfer yang berbeda untuk invoice ini.`,
      );
    }
    const submittedAt = iso(Date.now());
    const path = putImage(db, {
      kind: "proof", ownerUserId: userId, dataUrl: image.dataUrl,
      mime: image.mime, width: image.width, height: image.height,
      bytes: image.bytes, sha256: image.sha256,
    });
    if (row.proof_image_path && row.proof_image_path !== path) deleteImage(db, row.proof_image_path);
    db.prepare(
      `UPDATE payments SET proof_image_data_url = NULL, proof_image_path = ?, proof_mime = ?,
         proof_width = ?, proof_height = ?, proof_bytes = ?, proof_sha256 = ?,
         proof_submitted_at = ?, updated_at = ?
       WHERE id = ? AND status = 'pending'`,
    ).run(
      path,
      image.mime,
      image.width,
      image.height,
      image.bytes,
      image.sha256,
      submittedAt,
      submittedAt,
      paymentId,
    );
    audit(
      db,
      "payment.proof_submitted",
      {
        paymentId,
        invoiceId: row.invoice_id,
        userId,
        mime: image.mime,
        width: image.width,
        height: image.height,
        bytes: image.bytes,
        sha256: image.sha256,
        replaced: Boolean(row.proof_image_path || row.proof_image_data_url),
      },
      userId,
    );
    return toPublicPayment(paymentRowById(db, paymentId) as PaymentRow, db);
  });
}

export function listPaymentsForCtrl(
  db: DatabaseSync,
  opts: { status?: PaymentStatus } = {},
): PublicPayment[] {
  ensurePaymentSchema(db);
  if (
    opts.status !== undefined &&
    !["pending", "approved", "rejected", "cancelled"].includes(opts.status)
  ) {
    throw bad("Status pembayaran tidak valid");
  }
  const rows = (
    opts.status
      ? db
          .prepare(
            `${paymentSelect(db)} WHERE payments.status = ? ORDER BY payments.created_at DESC, payments.id DESC`,
          )
          .all(opts.status)
      : db
          .prepare(
            `${paymentSelect(db)} ORDER BY payments.created_at DESC, payments.id DESC`,
          )
          .all()
  ) as unknown as PaymentRow[];
  return rows.map((row) => toPublicPayment(row, db));
}

/** Bukti tersimpan untuk review operator; otorisasi dicek pemanggil. */
export function getPaymentProof(
  db: DatabaseSync,
  paymentId: number,
): {
  imageDataUrl: string;
  mime: ImageMime;
  width: number;
  height: number;
  bytes: number;
  sha256: string | null;
  submittedAt: string | null;
} | null {
  requireId(paymentId, "Pembayaran");
  const row = paymentRowById(db, paymentId);
  const dataUrl = row ? getImageDataUrl(db, row.proof_image_path) ?? row.proof_image_data_url : null;
  if (!row || !dataUrl) return null;
  return {
    imageDataUrl: dataUrl,
    mime: (row.proof_mime ?? "image/png") as ImageMime,
    width: row.proof_width ?? 0,
    height: row.proof_height ?? 0,
    bytes: row.proof_bytes ?? 0,
    sha256: row.proof_sha256,
    submittedAt: row.proof_submitted_at,
  };
}

// ------------------------------------------------------------------- review

export function reviewPayment(
  db: DatabaseSync,
  paymentId: number,
  input: { decision: "approved" | "rejected"; note?: string },
  actorId: number | null,
  now?: NowInput,
): PublicPayment {
  requireId(paymentId, "Pembayaran");
  if (!input || (input.decision !== "approved" && input.decision !== "rejected")) {
    throw bad("Keputusan review harus approved atau rejected");
  }
  const note =
    input.note === undefined
      ? null
      : cleanText(input.note, "Catatan review", 500, {
          allowEmpty: true,
          multiline: true,
        }) || null;
  const nowMs = toMs(now);
  const reviewedAt = iso(nowMs);
  return withTransaction(db, () => {
    const row = paymentRowById(db, paymentId);
    if (!row) throw notFound("Pembayaran tidak ditemukan");
    // Idempoten: keputusan sama atas pembayaran final dikembalikan apa
    // adanya (tanpa memperpanjang Premium lagi, tanpa audit baru).
    if (row.status === input.decision) return toPublicPayment(row, db);
    if (row.status !== "pending") {
      throw conflict(
        `Pembayaran sudah ${row.status} dan tidak bisa diubah keputusannya`,
      );
    }
    if (input.decision === "rejected") {
      db.prepare(
        `UPDATE payments SET status = 'rejected', reviewed_at = ?,
           reviewed_by = ?, review_note = ?, updated_at = ?
         WHERE id = ? AND status = 'pending'`,
      ).run(reviewedAt, optionalActor(actorId), note, reviewedAt, paymentId);
      audit(
        db,
        "payment.rejected",
        {
          paymentId,
          invoiceId: row.invoice_id,
          userId: row.user_id,
          actorId: optionalActor(actorId),
          note,
        },
        optionalActor(actorId),
        nowMs,
      );
      return toPublicPayment(paymentRowById(db, paymentId) as PaymentRow, db);
    }
    // approved
    const duplicateApproved = row.proof_sha256
      ? db.prepare(
          `SELECT invoice_id FROM payments
           WHERE proof_sha256 = ? AND id != ? AND status = 'approved' ORDER BY id LIMIT 1`,
        ).get(row.proof_sha256, paymentId) as { invoice_id: string } | undefined
      : undefined;
    if (duplicateApproved) {
      throw conflict(
        `Bukti ini sudah dipakai untuk invoice ${duplicateApproved.invoice_id} yang disetujui. Pembayaran ini tidak bisa disetujui dengan bukti yang sama.`,
      );
    }
    if (!row.proof_image_path && !row.proof_image_data_url) {
      throw conflict("Pembayaran tanpa bukti tidak bisa disetujui");
    }
    const userCols = tableColumns(db, "users");
    if (userCols.size === 0) throw notFound("Pengguna tidak ditemukan");
    const pick = (col: string) => (userCols.has(col) ? col : `NULL AS ${col}`);
    const user = db
      .prepare(
        `SELECT id, ${pick("tier")}, ${pick("tier_granted_at")}, ${pick("tier_expires_at")}
         FROM users WHERE id = ?`,
      )
      .get(row.user_id) as
      | {
          id: number;
          tier: string | null;
          tier_granted_at: string | null;
          tier_expires_at: string | null;
        }
      | undefined;
    if (!user) throw notFound("Pengguna tidak ditemukan");
    const granted = Boolean(user.tier_granted_at);
    const isPremiumTier =
      typeof user.tier === "string" && user.tier.trim().toLowerCase() === "premium";
    const expiryMs = user.tier_expires_at ? Date.parse(user.tier_expires_at) : NaN;
    const unlimited = isPremiumTier && granted && !user.tier_expires_at;
    const premiumActive =
      isPremiumTier &&
      granted &&
      (unlimited || (Number.isFinite(expiryMs) && expiryMs > nowMs));
    let premiumStartsAt: string;
    let premiumExpiresAt: string | null;
    let newTierExpiresAt: string | null;
    if (unlimited) {
      // Premium manual tak terbatas TIDAK diturunkan jadi terbatas.
      premiumStartsAt = reviewedAt;
      premiumExpiresAt = null;
      newTierExpiresAt = null;
    } else {
      const baseMs = premiumActive ? expiryMs : nowMs;
      premiumStartsAt = iso(baseMs);
      premiumExpiresAt = iso(baseMs + row.duration_days * DAY_MS);
      newTierExpiresAt = premiumExpiresAt;
    }
    const sets: string[] = [];
    const params: (string | null | number)[] = [];
    if (userCols.has("tier")) {
      sets.push("tier = ?");
      params.push("Premium");
    }
    if (userCols.has("tier_granted_at")) {
      sets.push("tier_granted_at = ?");
      params.push(premiumActive ? user.tier_granted_at : reviewedAt);
    }
    if (userCols.has("tier_expires_at")) {
      sets.push("tier_expires_at = ?");
      params.push(newTierExpiresAt);
    }
    if (sets.length > 0) {
      db.prepare(`UPDATE users SET ${sets.join(", ")} WHERE id = ?`).run(
        ...params,
        row.user_id,
      );
    }
    db.prepare(
      `UPDATE payments SET status = 'approved', reviewed_at = ?,
         reviewed_by = ?, review_note = ?, premium_starts_at = ?,
         premium_expires_at = ?, updated_at = ?
       WHERE id = ? AND status = 'pending'`,
    ).run(
      reviewedAt,
      optionalActor(actorId),
      note,
      premiumStartsAt,
      premiumExpiresAt,
      reviewedAt,
      paymentId,
    );
    audit(
      db,
      "payment.approved",
      {
        paymentId,
        invoiceId: row.invoice_id,
        userId: row.user_id,
        actorId: optionalActor(actorId),
        planId: row.plan_id,
        durationDays: row.duration_days,
        premiumStartsAt,
        premiumExpiresAt,
        unlimitedPreserved: unlimited,
        note,
      },
      optionalActor(actorId),
      nowMs,
    );
    return toPublicPayment(paymentRowById(db, paymentId) as PaymentRow, db);
  });
}
