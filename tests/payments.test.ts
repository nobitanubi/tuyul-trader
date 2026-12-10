/**
 * Tes modul pembayaran manual Tuyul Trader (src/server/payments.ts):
 * skema idempoten, sanitasi gambar PNG/JPEG/WebP, settings, plans,
 * config publik, pembayaran pending unik + kode unik, bukti, review
 * approve/reject idempoten, dan aturan Premium unlimited lama.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { deflateSync } from 'node:zlib';
import {
  PaymentError,
  cancelPayment,
  createPayment,
  createPaymentPlan,
  deletePaymentPlan,
  ensurePaymentSchema,
  getPaymentForUser,
  getPaymentProof,
  getPaymentSettings,
  getQrisImage,
  listPaymentPlans,
  listPaymentsForCtrl,
  listPaymentsForUser,
  publicPaymentConfig,
  reviewPayment,
  submitPaymentProof,
  updatePaymentPlan,
  updatePaymentSettings,
  validateAndSanitizeImageDataUrl,
} from '../src/server/payments.js';

// ------------------------------------------------------------ fixture gambar

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const b of buf) crc = CRC_TABLE[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function makePng(
  width: number,
  height: number,
  opts: { extraChunks?: Buffer[]; colorType?: number } = {},
): Buffer {
  const colorType = opts.colorType ?? 0;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  const raw = Buffer.alloc((width + 1) * height);
  const chunks = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    ...(opts.extraChunks ?? []),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ];
  return Buffer.concat(chunks);
}
const pngDataUrl = (buf: Buffer) => `data:image/png;base64,${buf.toString('base64')}`;

function jpegSegment(marker: number, data: Buffer): Buffer {
  const len = Buffer.alloc(2);
  len.writeUInt16BE(data.length + 2);
  return Buffer.concat([Buffer.from([0xff, marker]), len, data]);
}
function makeJpeg(width: number, height: number): Buffer {
  const sof = Buffer.alloc(15);
  sof[0] = 8;
  sof.writeUInt16BE(height, 1);
  sof.writeUInt16BE(width, 3);
  sof[5] = 3;
  sof.set([1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1], 6);
  const sos = Buffer.from([3, 1, 0, 2, 0x11, 3, 0x11, 0, 63, 0]);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    jpegSegment(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1')),
    jpegSegment(0xe1, Buffer.from('Exif\0\0RAHASIA-LOKASI', 'latin1')),
    jpegSegment(0xfe, Buffer.from('komentar rahasia', 'latin1')),
    jpegSegment(0xdb, Buffer.alloc(65)),
    jpegSegment(0xc0, sof),
    jpegSegment(0xc4, Buffer.alloc(20)),
    jpegSegment(0xda, sos),
    Buffer.from([0x11, 0x22, 0xff, 0x00, 0x33, 0xff, 0xd0, 0x44]),
    Buffer.from([0xff, 0xd9]),
  ]);
}

function webpChunk(type: string, data: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.write(type, 0, 'ascii');
  header.writeUInt32LE(data.length, 4);
  return Buffer.concat([
    header,
    data,
    ...(data.length % 2 ? [Buffer.from([0])] : []),
  ]);
}
function vp8lData(width: number, height: number): Buffer {
  const data = Buffer.alloc(5);
  data[0] = 0x2f;
  data.writeUInt32LE((width - 1) | ((height - 1) << 14), 1);
  return data;
}
function makeWebp(width: number, height: number, opts: { extended?: boolean } = {}): Buffer {
  const chunks: Buffer[] = [];
  if (opts.extended) {
    const vp8x = Buffer.alloc(10);
    vp8x[0] = 0x20 | 0x08 | 0x04; // ICC + EXIF + XMP
    vp8x[4] = (width - 1) & 0xff;
    vp8x[5] = ((width - 1) >> 8) & 0xff;
    vp8x[6] = ((width - 1) >> 16) & 0xff;
    vp8x[7] = (height - 1) & 0xff;
    vp8x[8] = ((height - 1) >> 8) & 0xff;
    vp8x[9] = ((height - 1) >> 16) & 0xff;
    chunks.push(
      webpChunk('VP8X', vp8x),
      webpChunk('ICCP', Buffer.from('profil-icc-rahasia')),
      webpChunk('EXIF', Buffer.from('exif-rahasia')),
      webpChunk('XMP ', Buffer.from('<x:xmpmeta>rahasia</x:xmpmeta>')),
    );
  }
  chunks.push(webpChunk('VP8L', vp8lData(width, height)));
  const body = Buffer.concat(chunks);
  const riff = Buffer.alloc(12);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(body.length + 4, 4);
  riff.write('WEBP', 8, 'ascii');
  return Buffer.concat([riff, body]);
}

// ------------------------------------------------------------------ fixture DB

const T0 = Date.UTC(2026, 11, 10, 5, 0, 0);
const DAY = 24 * 60 * 60 * 1000;

function freshDb(): { db: DatabaseSync; actor: number; user: number; user2: number } {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      username TEXT,
      tier TEXT NOT NULL DEFAULT 'Gratis',
      created_at TEXT NOT NULL
    );
  `);
  ensurePaymentSchema(db);
  const insert = db.prepare(
    'INSERT INTO users (name, username, created_at) VALUES (?, ?, ?)',
  );
  const actor = Number(insert.run('owner', 'owner', new Date(T0).toISOString()).lastInsertRowid);
  const user = Number(insert.run('budi', 'budi', new Date(T0).toISOString()).lastInsertRowid);
  const user2 = Number(insert.run('sari', 'sari', new Date(T0).toISOString()).lastInsertRowid);
  return { db, actor, user, user2 };
}

const qrisDataUrl = () => pngDataUrl(makePng(256, 256));
const proofDataUrl = (size = 300) =>
  pngDataUrl(
    makePng(size, 400, {
      extraChunks: [pngChunk('tEXt', Buffer.from('Comment\0bukti-rahasia'))],
    }),
  );

function setupAvailable(db: DatabaseSync, actor: number) {
  const plan = createPaymentPlan(
    db,
    { name: 'Premium 30 hari', priceIdr: 49_000, durationDays: 30, active: true, sortOrder: 1 },
    actor,
  );
  updatePaymentSettings(
    db,
    {
      qrisImageDataUrl: qrisDataUrl(),
      qrisEnabled: true,
      bankEnabled: true,
      bankName: 'BCA',
      accountNumber: '1234 5678 9012',
      accountHolder: 'Nobi Owner',
    },
    actor,
  );
  return plan;
}

function expectPaymentError(fn: () => unknown, status: number): PaymentError {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof PaymentError, `bukan PaymentError: ${err}`);
    assert.equal(err.status, status);
    return err;
  }
  assert.fail(`seharusnya throw PaymentError ${status}`);
}

const auditRows = (db: DatabaseSync) =>
  db.prepare('SELECT user_id, action, detail FROM audit_log ORDER BY id').all() as {
    user_id: number | null;
    action: string;
    detail: string;
  }[];

// ---------------------------------------------------------------------- tes

describe('skema pembayaran', () => {
  it('idempoten, singleton, kolom tier, indeks pending/invoice unik', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, tier TEXT DEFAULT 'Gratis')`);
    ensurePaymentSchema(db);
    ensurePaymentSchema(db);
    const userCols = (db.prepare('PRAGMA table_info(users)').all() as { name: string }[]).map((c) => c.name);
    assert.ok(userCols.includes('tier_expires_at'));
    assert.ok(userCols.includes('tier_granted_at'));
    const settings = db.prepare('SELECT COUNT(*) AS c FROM payment_settings').get() as { c: number };
    assert.equal(settings.c, 1);
    const insertPayment = db.prepare(
      `INSERT INTO payments (invoice_id, user_id, amount_idr, unique_code, total_amount_idr, method, created_at, expires_at)
       VALUES (?, ?, 1000, 1, 1001, 'bank', '2026-12-10T00:00:00.000Z', '2026-12-11T00:00:00.000Z')`,
    );
    insertPayment.run('TT-20261210-AAAAAA', 1);
    assert.throws(() => insertPayment.run('TT-20261210-BBBBBB', 1), /UNIQUE/);
    assert.throws(() => insertPayment.run('TT-20261210-AAAAAA', 2), /UNIQUE/);
  });

  it('aman tanpa tabel users', () => {
    const db = new DatabaseSync(':memory:');
    ensurePaymentSchema(db);
    assert.equal(getPaymentSettings(db).qrisEnabled, false);
    assert.deepEqual(listPaymentPlans(db), []);
  });
});

describe('validasi + sanitasi gambar', () => {
  it('PNG: metadata dibuang, PLTE/tRNS dipertahankan, dimensi nyata', () => {
    const dirty = makePng(320, 240, {
      extraChunks: [
        pngChunk('tEXt', Buffer.from('Comment\0RAHASIA')),
        pngChunk('eXIf', Buffer.from('exif-rahasia')),
        pngChunk('gAMA', Buffer.from([0, 0, 0, 1])),
      ],
    });
    const out = validateAndSanitizeImageDataUrl(pngDataUrl(dirty), { label: 'Bukti' });
    assert.equal(out.width, 320);
    assert.equal(out.height, 240);
    assert.equal(out.mime, 'image/png');
    const bytes = Buffer.from(out.dataUrl.split(',')[1], 'base64');
    assert.ok(!bytes.includes('RAHASIA'));
    assert.ok(!bytes.includes('eXIf'));
    assert.equal(out.bytes, bytes.length);
    assert.match(out.sha256, /^[0-9a-f]{64}$/);

    const palette = makePng(4, 4, {
      colorType: 3,
      extraChunks: [
        pngChunk('PLTE', Buffer.from([255, 0, 0, 0, 255, 0])),
        pngChunk('tRNS', Buffer.from([128, 255])),
      ],
    });
    const palOut = validateAndSanitizeImageDataUrl(pngDataUrl(palette));
    const palBytes = Buffer.from(palOut.dataUrl.split(',')[1], 'base64');
    assert.ok(palBytes.includes('PLTE'));
    assert.ok(palBytes.includes('tRNS'));
  });

  it('JPEG: APP1/COM dibuang, APP0 dipertahankan', () => {
    const jpeg = makeJpeg(640, 480);
    const out = validateAndSanitizeImageDataUrl(
      `data:image/jpeg;base64,${jpeg.toString('base64')}`,
    );
    assert.equal(out.width, 640);
    assert.equal(out.height, 480);
    const bytes = Buffer.from(out.dataUrl.split(',')[1], 'base64');
    assert.ok(!bytes.includes('RAHASIA-LOKASI'));
    assert.ok(!bytes.includes('komentar rahasia'));
    assert.ok(bytes.includes('JFIF'));
  });

  it('WebP extended: EXIF/XMP/ICCP dibuang, flag VP8X dibersihkan, RIFF valid', () => {
    const webp = makeWebp(500, 300, { extended: true });
    const out = validateAndSanitizeImageDataUrl(
      `data:image/webp;base64,${webp.toString('base64')}`,
    );
    assert.equal(out.width, 500);
    assert.equal(out.height, 300);
    const bytes = Buffer.from(out.dataUrl.split(',')[1], 'base64');
    assert.ok(!bytes.includes('rahasia'));
    assert.equal(bytes.readUInt32LE(4), bytes.length - 8);
    // VP8X data mulai setelah header RIFF(12) + header chunk(8).
    assert.equal(bytes[20] & (0x20 | 0x08 | 0x04), 0);
    // Hasil sanitasi lolos validasi ulang.
    assert.equal(validateAndSanitizeImageDataUrl(out.dataUrl).width, 500);
  });

  it('menolak SVG/GIF, mime tak cocok, animasi, rusak, oversize, dimensi', () => {
    expectPaymentError(
      () => validateAndSanitizeImageDataUrl('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='),
      400,
    );
    expectPaymentError(
      () => validateAndSanitizeImageDataUrl('data:image/gif;base64,R0lGODlhAQABAAAAADs='),
      400,
    );
    // Byte PNG dideklarasikan JPEG.
    expectPaymentError(
      () =>
        validateAndSanitizeImageDataUrl(
          `data:image/jpeg;base64,${makePng(10, 10).toString('base64')}`,
        ),
      400,
    );
    // APNG.
    const apng = makePng(10, 10, {
      extraChunks: [pngChunk('acTL', Buffer.from([0, 0, 0, 2, 0, 0, 0, 0]))],
    });
    expectPaymentError(() => validateAndSanitizeImageDataUrl(pngDataUrl(apng)), 400);
    // WebP animasi (flag VP8X).
    const anim = makeWebp(10, 10, { extended: true });
    anim[20] |= 0x02;
    expectPaymentError(
      () => validateAndSanitizeImageDataUrl(`data:image/webp;base64,${anim.toString('base64')}`),
      400,
    );
    // Terpotong + base64 tidak ketat.
    const truncated = makePng(10, 10).subarray(0, 20);
    expectPaymentError(() => validateAndSanitizeImageDataUrl(pngDataUrl(Buffer.from(truncated))), 400);
    expectPaymentError(
      () => validateAndSanitizeImageDataUrl('data:image/png;base64,AAA'),
      400,
    );
    expectPaymentError(
      () => validateAndSanitizeImageDataUrl('data:image/png;base64,AA A='),
      400,
    );
    // Batas ukuran & dimensi.
    expectPaymentError(
      () => validateAndSanitizeImageDataUrl(qrisDataUrl(), { maxBytes: 100 }),
      400,
    );
    expectPaymentError(
      () => validateAndSanitizeImageDataUrl(pngDataUrl(makePng(100, 100)), { minDimension: 200 }),
      400,
    );
    expectPaymentError(
      () => validateAndSanitizeImageDataUrl(pngDataUrl(makePng(5000, 10)), { maxDimension: 4096 }),
      400,
    );
    // Data setelah EOI JPEG.
    const jpegExtra = Buffer.concat([makeJpeg(10, 10), Buffer.from('ekor')]);
    expectPaymentError(
      () => validateAndSanitizeImageDataUrl(`data:image/jpeg;base64,${jpegExtra.toString('base64')}`),
      400,
    );
  });
});

describe('settings pembayaran', () => {
  it('default kosong; enable tanpa kelengkapan ditolak', () => {
    const { db, actor } = freshDb();
    assert.deepEqual(getPaymentSettings(db), {
      qrisEnabled: false,
      bankEnabled: false,
      qrisImage: null,
      bankName: '',
      accountNumber: '',
      accountHolder: '',
      updatedAt: null,
    });
    expectPaymentError(() => updatePaymentSettings(db, { qrisEnabled: true }, actor), 400);
    expectPaymentError(
      () => updatePaymentSettings(db, { bankEnabled: true, bankName: 'BCA' }, actor),
      400,
    );
    expectPaymentError(
      () => updatePaymentSettings(db, { accountNumber: '12ab' }, actor),
      400,
    );
    expectPaymentError(
      () => updatePaymentSettings(db, { bankName: 'x'.repeat(81) }, actor),
      400,
    );
    expectPaymentError(
      () => updatePaymentSettings(db, { bankName: '<script>' }, actor),
      400,
    );
  });

  it('patch parsial, hapus gambar, audit tanpa rekening penuh/gambar', () => {
    const { db, actor } = freshDb();
    const saved = updatePaymentSettings(
      db,
      {
        qrisImageDataUrl: qrisDataUrl(),
        qrisEnabled: true,
        bankEnabled: true,
        bankName: 'BCA',
        accountNumber: '1234 5678 9012',
        accountHolder: 'Nobi Owner',
      },
      actor,
    );
    assert.equal(saved.qrisImage?.configured, true);
    assert.equal(saved.qrisImage?.width, 256);
    const image = getQrisImage(db);
    assert.equal(image?.enabled, true);
    assert.ok(image?.imageDataUrl.startsWith('data:image/png;base64,'));
    // Hapus gambar saat QRIS aktif ditolak; matikan dulu dalam patch sama boleh.
    expectPaymentError(
      () => updatePaymentSettings(db, { qrisImageDataUrl: null }, actor),
      400,
    );
    const cleared = updatePaymentSettings(
      db,
      { qrisEnabled: false, qrisImageDataUrl: null },
      actor,
    );
    assert.equal(cleared.qrisImage, null);
    assert.equal(getQrisImage(db), null);
    assert.equal(cleared.bankName, 'BCA');
    const audits = auditRows(db).filter((a) => a.action === 'payment.settings.updated');
    assert.ok(audits.length >= 2);
    for (const row of audits) {
      assert.ok(!row.detail.includes('1234 5678 9012'));
      assert.ok(!row.detail.includes('data:image'));
    }
    assert.ok(audits[0].detail.includes('9012')); // accountLast4 saja
  });
});

describe('plans + config publik', () => {
  it('CRUD plan dengan validasi batas dan urutan', () => {
    const { db, actor } = freshDb();
    expectPaymentError(
      () => createPaymentPlan(db, { name: 'X', priceIdr: 999, durationDays: 30 }, actor),
      400,
    );
    expectPaymentError(
      () => createPaymentPlan(db, { name: 'X', priceIdr: 1000, durationDays: 3651 }, actor),
      400,
    );
    expectPaymentError(
      () => createPaymentPlan(db, { name: '', priceIdr: 1000, durationDays: 30 }, actor),
      400,
    );
    const b = createPaymentPlan(db, { name: 'B', priceIdr: 2000, durationDays: 60, sortOrder: 2 }, actor);
    const a = createPaymentPlan(db, { name: 'A', priceIdr: 1000, durationDays: 30, sortOrder: 1 }, actor);
    assert.deepEqual(listPaymentPlans(db).map((p) => p.name), ['A', 'B']);
    const updated = updatePaymentPlan(db, b.id, { active: false, priceIdr: 3000 }, actor);
    assert.equal(updated.active, false);
    assert.equal(updated.priceIdr, 3000);
    assert.deepEqual(listPaymentPlans(db, { activeOnly: true }).map((p) => p.id), [a.id]);
    expectPaymentError(() => updatePaymentPlan(db, 9999, { active: true }, actor), 404);
    assert.deepEqual(deletePaymentPlan(db, b.id, actor), { deleted: true, deactivated: false });
    assert.deepEqual(listPaymentPlans(db).map((p) => p.id), [a.id]);
  });

  it('config publik: available hanya plan aktif + metode siap', () => {
    const { db, actor } = freshDb();
    let config = publicPaymentConfig(db);
    assert.equal(config.available, false);
    assert.deepEqual(config.plans, []);
    const plan = createPaymentPlan(db, { name: 'P', priceIdr: 1000, durationDays: 30 }, actor);
    assert.equal(publicPaymentConfig(db).available, false);
    updatePaymentSettings(
      db,
      { bankName: 'BCA', accountNumber: '1234567890', accountHolder: 'Nobi' },
      actor,
    );
    config = publicPaymentConfig(db);
    assert.equal(config.available, false);
    assert.equal(config.methods.bank.accountNumber, ''); // belum aktif: tidak diekspos
    updatePaymentSettings(db, { bankEnabled: true }, actor);
    config = publicPaymentConfig(db);
    assert.equal(config.available, true);
    assert.equal(config.plans[0].id, plan.id);
    assert.equal(config.methods.bank.accountNumber, '1234567890');
    assert.equal(config.methods.qris.configured, false);
  });

  it('plan pernah dipakai hanya dinonaktifkan saat dihapus', () => {
    const { db, actor, user } = freshDb();
    const plan = setupAvailable(db, actor);
    createPayment(db, user, { planId: plan.id, method: 'bank' }, T0);
    assert.deepEqual(deletePaymentPlan(db, plan.id, actor), {
      deleted: false,
      deactivated: true,
    });
    assert.equal(listPaymentPlans(db)[0].active, false);
  });
});

describe('createPayment', () => {
  it('bentuk publik, invoice, kode unik, expiry 24 jam, provider manual', () => {
    const { db, actor, user } = freshDb();
    const plan = setupAvailable(db, actor);
    const payment = createPayment(db, user, { planId: plan.id, method: 'qris' }, T0);
    assert.match(payment.invoiceId, /^TT-20261210-[A-Z0-9]{6}$/);
    assert.equal(payment.amountIdr, 49_000);
    assert.ok(payment.uniqueCode >= 1 && payment.uniqueCode <= 999);
    assert.equal(payment.totalAmountIdr, 49_000 + payment.uniqueCode);
    assert.equal(payment.status, 'pending');
    assert.equal(payment.proof, null);
    assert.equal(payment.provider, 'manual');
    assert.equal(payment.providerReference, null);
    assert.equal(payment.username, 'budi');
    assert.equal(Date.parse(payment.expiresAt) - Date.parse(payment.createdAt), DAY);
    const created = auditRows(db).find((a) => a.action === 'payment.created');
    assert.ok(created && !created.detail.includes('data:image'));
  });

  it('satu pending per user: 409 dengan existing; total unik antar pending', () => {
    const { db, actor, user, user2 } = freshDb();
    const plan = setupAvailable(db, actor);
    const first = createPayment(db, user, { planId: plan.id, method: 'bank' }, T0);
    const err = expectPaymentError(
      () => createPayment(db, user, { planId: plan.id, method: 'bank' }, T0),
      409,
    );
    assert.equal((err.existing as { id: number }).id, first.id);
    const totals = new Set<number>([first.totalAmountIdr]);
    const insert = db.prepare(
      'INSERT INTO users (name, username, created_at) VALUES (?, ?, ?)',
    );
    for (let i = 0; i < 6; i++) {
      const uid =
        i === 0
          ? user2
          : Number(insert.run(`u${i}`, `u${i}`, new Date(T0).toISOString()).lastInsertRowid);
      const p = createPayment(db, uid, { planId: plan.id, method: 'bank' }, T0);
      assert.ok(!totals.has(p.totalAmountIdr), 'total pending harus unik');
      totals.add(p.totalAmountIdr);
    }
  });

  it('plan nonaktif / metode belum siap / user tak ada ditolak', () => {
    const { db, actor, user } = freshDb();
    const plan = createPaymentPlan(
      db,
      { name: 'P', priceIdr: 1000, durationDays: 30, active: false },
      actor,
    );
    expectPaymentError(
      () => createPayment(db, user, { planId: plan.id, method: 'bank' }, T0),
      409,
    );
    updatePaymentPlan(db, plan.id, { active: true }, actor);
    expectPaymentError(
      () => createPayment(db, user, { planId: plan.id, method: 'qris' }, T0),
      409,
    );
    expectPaymentError(
      () => createPayment(db, 9999, { planId: plan.id, method: 'bank' }, T0),
      404,
    );
    expectPaymentError(
      () => createPayment(db, user, { planId: 9999, method: 'bank' }, T0),
      404,
    );
  });

  it('pending kedaluwarsa tanpa bukti auto-cancel; berbukti tetap memblokir', () => {
    const { db, actor, user, user2 } = freshDb();
    const plan = setupAvailable(db, actor);
    const stale = createPayment(db, user, { planId: plan.id, method: 'bank' }, T0);
    const fresh = createPayment(db, user, { planId: plan.id, method: 'bank' }, T0 + 25 * 60 * 60 * 1000);
    assert.notEqual(fresh.id, stale.id);
    assert.equal(getPaymentForUser(db, user, stale.id)?.status, 'cancelled');

    const withProof = createPayment(db, user2, { planId: plan.id, method: 'bank' }, T0);
    submitPaymentProof(db, user2, withProof.id, proofDataUrl());
    const err = expectPaymentError(
      () => createPayment(db, user2, { planId: plan.id, method: 'bank' }, T0 + 48 * 60 * 60 * 1000),
      409,
    );
    assert.equal((err.existing as { id: number }).id, withProof.id);
  });
});

describe('bukti + batal', () => {
  it('unggah/ganti bukti, isolasi pemilik, audit tanpa gambar', () => {
    const { db, actor, user, user2 } = freshDb();
    const plan = setupAvailable(db, actor);
    const payment = createPayment(db, user, { planId: plan.id, method: 'bank' }, T0);
    assert.equal(getPaymentForUser(db, user2, payment.id), null);
    expectPaymentError(() => submitPaymentProof(db, user2, payment.id, proofDataUrl()), 404);
    expectPaymentError(
      () => submitPaymentProof(db, user, payment.id, pngDataUrl(makePng(100, 100))),
      400,
    );
    const submitted = submitPaymentProof(db, user, payment.id, proofDataUrl());
    assert.equal(submitted.proof?.submitted, true);
    assert.equal(submitted.proof?.width, 300);
    assert.ok(submitted.submittedAt);
    const replaced = submitPaymentProof(
      db,
      user,
      payment.id,
      `data:image/jpeg;base64,${makeJpeg(800, 600).toString('base64')}`,
    );
    assert.equal(replaced.proof?.mime, 'image/jpeg');
    const proof = getPaymentProof(db, payment.id);
    assert.ok(proof?.imageDataUrl.startsWith('data:image/jpeg;base64,'));
    assert.ok(proof && !proof.imageDataUrl.includes('RAHASIA'));
    for (const row of auditRows(db)) assert.ok(!row.detail.includes('data:image'));
    assert.equal(listPaymentsForUser(db, user).length, 1);
    assert.equal(listPaymentsForUser(db, user2).length, 0);
  });

  it('cancel hanya pending miliknya dan idempoten', () => {
    const { db, actor, user, user2 } = freshDb();
    const plan = setupAvailable(db, actor);
    const payment = createPayment(db, user, { planId: plan.id, method: 'bank' }, T0);
    expectPaymentError(() => cancelPayment(db, user2, payment.id), 404);
    assert.equal(cancelPayment(db, user, payment.id).status, 'cancelled');
    assert.equal(cancelPayment(db, user, payment.id).status, 'cancelled');
    expectPaymentError(() => submitPaymentProof(db, user, payment.id, proofDataUrl()), 409);
    expectPaymentError(
      () => reviewPayment(db, payment.id, { decision: 'rejected' }, actor, T0),
      409,
    );
  });
});

describe('review pembayaran', () => {
  it('approve wajib bukti, memberi Premium, idempoten, lawan keputusan 409', () => {
    const { db, actor, user } = freshDb();
    const plan = setupAvailable(db, actor);
    const payment = createPayment(db, user, { planId: plan.id, method: 'bank' }, T0);
    expectPaymentError(
      () => reviewPayment(db, payment.id, { decision: 'approved' }, actor, T0),
      409,
    );
    submitPaymentProof(db, user, payment.id, proofDataUrl());
    const reviewAt = T0 + 60 * 60 * 1000;
    const approved = reviewPayment(
      db,
      payment.id,
      { decision: 'approved', note: 'Sudah masuk' },
      actor,
      reviewAt,
    );
    assert.equal(approved.status, 'approved');
    assert.equal(approved.reviewNote, 'Sudah masuk');
    assert.equal(Date.parse(approved.premiumStartsAt as string), reviewAt);
    assert.equal(Date.parse(approved.premiumExpiresAt as string), reviewAt + 30 * DAY);
    const row = db
      .prepare('SELECT tier, tier_granted_at, tier_expires_at FROM users WHERE id = ?')
      .get(user) as { tier: string; tier_granted_at: string; tier_expires_at: string };
    assert.equal(row.tier, 'Premium');
    assert.equal(Date.parse(row.tier_granted_at), reviewAt);
    assert.equal(Date.parse(row.tier_expires_at), reviewAt + 30 * DAY);
    // Approve ulang: sama persis, tidak memperpanjang.
    const again = reviewPayment(db, payment.id, { decision: 'approved' }, actor, reviewAt + DAY);
    assert.equal(again.premiumExpiresAt, approved.premiumExpiresAt);
    const row2 = db.prepare('SELECT tier_expires_at FROM users WHERE id = ?').get(user) as {
      tier_expires_at: string;
    };
    assert.equal(row2.tier_expires_at, row.tier_expires_at);
    expectPaymentError(
      () => reviewPayment(db, payment.id, { decision: 'rejected' }, actor, reviewAt),
      409,
    );
    expectPaymentError(() => cancelPayment(db, user, payment.id), 409);
    assert.equal(
      auditRows(db).filter((a) => a.action === 'payment.approved').length,
      1,
    );
  });

  it('reject idempoten dan tidak mengubah tier; note dibatasi', () => {
    const { db, actor, user } = freshDb();
    const plan = setupAvailable(db, actor);
    const payment = createPayment(db, user, { planId: plan.id, method: 'qris' }, T0);
    submitPaymentProof(db, user, payment.id, proofDataUrl());
    expectPaymentError(
      () =>
        reviewPayment(
          db,
          payment.id,
          { decision: 'rejected', note: 'x'.repeat(501) },
          actor,
          T0,
        ),
      400,
    );
    const rejected = reviewPayment(
      db,
      payment.id,
      { decision: 'rejected', note: 'Nominal tidak cocok' },
      actor,
      T0,
    );
    assert.equal(rejected.status, 'rejected');
    assert.equal(
      reviewPayment(db, payment.id, { decision: 'rejected' }, actor, T0 + DAY).reviewNote,
      'Nominal tidak cocok',
    );
    expectPaymentError(
      () => reviewPayment(db, payment.id, { decision: 'approved' }, actor, T0),
      409,
    );
    const row = db.prepare('SELECT tier FROM users WHERE id = ?').get(user) as { tier: string };
    assert.equal(row.tier, 'Gratis');
  });

  it('perpanjangan dari expiry aktif; kedaluwarsa dari sekarang', () => {
    const { db, actor, user, user2 } = freshDb();
    const plan = setupAvailable(db, actor);
    const grantedAt = new Date(T0 - 20 * DAY).toISOString();
    db.prepare(
      "UPDATE users SET tier = 'Premium', tier_granted_at = ?, tier_expires_at = ? WHERE id = ?",
    ).run(grantedAt, new Date(T0 + 10 * DAY).toISOString(), user);
    const p1 = createPayment(db, user, { planId: plan.id, method: 'bank' }, T0);
    submitPaymentProof(db, user, p1.id, proofDataUrl());
    const approved = reviewPayment(db, p1.id, { decision: 'approved' }, actor, T0);
    assert.equal(Date.parse(approved.premiumStartsAt as string), T0 + 10 * DAY);
    assert.equal(Date.parse(approved.premiumExpiresAt as string), T0 + 40 * DAY);
    const row = db
      .prepare('SELECT tier_granted_at, tier_expires_at FROM users WHERE id = ?')
      .get(user) as { tier_granted_at: string; tier_expires_at: string };
    assert.equal(row.tier_granted_at, grantedAt);
    assert.equal(Date.parse(row.tier_expires_at), T0 + 40 * DAY);

    db.prepare(
      "UPDATE users SET tier = 'Premium', tier_granted_at = ?, tier_expires_at = ? WHERE id = ?",
    ).run(grantedAt, new Date(T0 - DAY).toISOString(), user2);
    const p2 = createPayment(db, user2, { planId: plan.id, method: 'bank' }, T0);
    submitPaymentProof(db, user2, p2.id, proofDataUrl(500));
    const approved2 = reviewPayment(db, p2.id, { decision: 'approved' }, actor, T0);
    assert.equal(Date.parse(approved2.premiumExpiresAt as string), T0 + 30 * DAY);
    const row2 = db
      .prepare('SELECT tier_granted_at FROM users WHERE id = ?')
      .get(user2) as { tier_granted_at: string };
    assert.equal(Date.parse(row2.tier_granted_at), T0);
  });

  it('Premium manual unlimited (granted, expiry NULL) tidak diturunkan', () => {
    const { db, actor, user } = freshDb();
    const plan = setupAvailable(db, actor);
    const grantedAt = new Date(T0 - 100 * DAY).toISOString();
    db.prepare(
      "UPDATE users SET tier = 'Premium', tier_granted_at = ?, tier_expires_at = NULL WHERE id = ?",
    ).run(grantedAt, user);
    const payment = createPayment(db, user, { planId: plan.id, method: 'bank' }, T0);
    submitPaymentProof(db, user, payment.id, proofDataUrl());
    const approved = reviewPayment(db, payment.id, { decision: 'approved' }, actor, T0);
    assert.equal(approved.premiumExpiresAt, null);
    const row = db
      .prepare('SELECT tier, tier_granted_at, tier_expires_at FROM users WHERE id = ?')
      .get(user) as { tier: string; tier_granted_at: string; tier_expires_at: string | null };
    assert.equal(row.tier, 'Premium');
    assert.equal(row.tier_granted_at, grantedAt);
    assert.equal(row.tier_expires_at, null);
  });

  it('label Premium tanpa granted bukan unlimited: expiry dipasang', () => {
    const { db, actor, user } = freshDb();
    const plan = setupAvailable(db, actor);
    db.prepare(
      "UPDATE users SET tier = 'Premium', tier_granted_at = NULL, tier_expires_at = NULL WHERE id = ?",
    ).run(user);
    const payment = createPayment(db, user, { planId: plan.id, method: 'bank' }, T0);
    submitPaymentProof(db, user, payment.id, proofDataUrl());
    const approved = reviewPayment(db, payment.id, { decision: 'approved' }, actor, T0);
    assert.equal(Date.parse(approved.premiumExpiresAt as string), T0 + 30 * DAY);
  });

  it('list ctrl dengan username + filter status', () => {
    const { db, actor, user, user2 } = freshDb();
    const plan = setupAvailable(db, actor);
    const p1 = createPayment(db, user, { planId: plan.id, method: 'bank' }, T0);
    createPayment(db, user2, { planId: plan.id, method: 'qris' }, T0 + 1000);
    submitPaymentProof(db, user, p1.id, proofDataUrl());
    reviewPayment(db, p1.id, { decision: 'approved' }, actor, T0 + 2000);
    const all = listPaymentsForCtrl(db);
    assert.equal(all.length, 2);
    assert.deepEqual(all.map((p) => p.username).sort(), ['budi', 'sari']);
    assert.equal(listPaymentsForCtrl(db, { status: 'pending' }).length, 1);
    assert.equal(listPaymentsForCtrl(db, { status: 'approved' })[0].id, p1.id);
    assert.equal(getPaymentProof(db, 9999), null);
  });
});
