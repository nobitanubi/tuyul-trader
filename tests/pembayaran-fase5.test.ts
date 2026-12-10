import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { deflateSync } from 'node:zlib';
import { initDb } from '../src/server/index.js';
import {
  createPayment, createPaymentPlan, listPaymentsForCtrl,
  submitPaymentProof, updatePaymentSettings,
} from '../src/server/payments.js';

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function png(size = 400): string {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc(size * (1 + size * 3), 255);
  for (let y = 0; y < size; y++) raw[y * (1 + size * 3)] = 0;
  return `data:image/png;base64,${Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64')}`;
}

function setup() {
  const db = new DatabaseSync(':memory:'); initDb(db);
  const owner = db.prepare("SELECT id FROM users WHERE username='nobi'").get() as { id: number };
  const mkUser = (name: string) => Number(db.prepare(
    `INSERT INTO users (name, username, tier, balance_idr, created_at) VALUES (?, ?, 'Gratis', 10000000, ?)`,
  ).run(name, name, new Date().toISOString()).lastInsertRowid);
  updatePaymentSettings(db, { qrisEnabled: true, qrisImageDataUrl: png() }, owner.id);
  const plan = createPaymentPlan(db, { name: 'Premium 30 hari', priceIdr: 99000, durationDays: 30 }, owner.id);
  return { db, owner: owner.id, mkUser, plan };
}

describe('fase5 pembayaran', () => {
  it('bukti sama untuk invoice lain diblokir + ditandai di daftar ctrl', () => {
    const { db, mkUser, plan } = setup();
    const a = mkUser('pembeli-a'); const b = mkUser('pembeli-b');
    const payA = createPayment(db, a, { planId: plan.id, method: 'qris' });
    submitPaymentProof(db, a, payA.id, png(500));
    const payB = createPayment(db, b, { planId: plan.id, method: 'qris' });
    assert.throws(() => submitPaymentProof(db, b, payB.id, png(500)), /sudah dipakai untuk invoice/);
    // Data lama duplikat (sebelum aturan) tetap ditandai untuk operator.
    const sha = (db.prepare('SELECT proof_sha256 FROM payments WHERE id=?').get(payA.id) as { proof_sha256: string }).proof_sha256;
    db.prepare('UPDATE payments SET proof_sha256=? WHERE id=?').run(sha, payB.id);
    const listed = listPaymentsForCtrl(db).find((p) => p.id === payB.id);
    assert.equal(listed?.proofDuplicate?.invoiceId, payA.invoiceId);
  });

  it('uniqueCode 1..999 penuh: error jelas', () => {
    const { db, mkUser, plan } = setup();
    const now = new Date().toISOString();
    const insert = db.prepare(
      `INSERT INTO payments (invoice_id, user_id, plan_id, plan_name, duration_days, amount_idr,
         unique_code, total_amount_idr, method, status, created_at, expires_at, provider)
       VALUES (?, ?, ?, 'Premium 30 hari', 30, 99000, ?, ?, 'qris', 'pending', ?, ?, 'manual')`,
    );
    for (let code = 1; code <= 999; code++) {
      insert.run(`TT-PENUH-${code}`, mkUser(`penuh${code}`), plan.id, code, 99000 + code,
        now, new Date(Date.now() + 86400000).toISOString());
    }
    const late = mkUser('terlambat');
    assert.throws(
      () => createPayment(db, late, { planId: plan.id, method: 'qris' }),
      /Kode unik pembayaran 1–999.*penuh/,
    );
  });
});
