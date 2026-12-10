import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { deflateSync } from 'node:zlib';
import { migrateLegacyImages } from '../src/server/images.js';
import { initDb } from '../src/server/index.js';
import { getOpsStatus } from '../src/server/monitoring.js';
import {
  createPayment, createPaymentPlan, getPaymentProof, getQrisImage,
  submitPaymentProof, updatePaymentSettings,
} from '../src/server/payments.js';
import { serializeDb } from '../src/server/store.js';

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
  const buf = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('tEXt', Buffer.from('Comment\0rahasia')),
    chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${buf.toString('base64')}`;
}

describe('fase2 gambar keluar snapshot', () => {
  it('QRIS + bukti tersimpan sebagai path, snapshot tanpa data gambar', () => {
    const db = new DatabaseSync(':memory:'); initDb(db);
    const owner = db.prepare("SELECT id FROM users WHERE username='nobi'").get() as { id: number };
    updatePaymentSettings(db, { qrisEnabled: true, qrisImageDataUrl: png() }, owner.id);
    assert.ok(getQrisImage(db)?.imageDataUrl.startsWith('data:image/png'));
    const plan = createPaymentPlan(db, { name: 'Premium 30 hari', priceIdr: 99000, durationDays: 30 }, owner.id);
    const payment = createPayment(db, owner.id, { planId: plan.id, method: 'qris' });
    submitPaymentProof(db, owner.id, payment.id, png());
    assert.ok(getPaymentProof(db, payment.id)?.imageDataUrl.startsWith('data:image/png'));
    const snap = JSON.stringify(serializeDb(db));
    assert.ok(!snap.includes('data:image'), 'snapshot tidak membawa data gambar');
    assert.match(snap, /qris\/[a-f0-9]{32}/);
    assert.match(snap, /proof\/[a-f0-9]{32}/);
    const images = db.prepare('SELECT COUNT(*) AS c FROM stored_images').get() as { c: number };
    assert.equal(images.c, 2);
  });

  it('migrasi gambar lama idempoten', () => {
    const db = new DatabaseSync(':memory:'); initDb(db);
    db.prepare('UPDATE payment_settings SET qris_image_data_url=?, qris_image_mime=? WHERE id=1')
      .run(png(), 'image/png');
    assert.equal(migrateLegacyImages(db), 1);
    assert.equal(migrateLegacyImages(db), 0);
    const row = db.prepare('SELECT qris_image_data_url, qris_image_path FROM payment_settings WHERE id=1')
      .get() as { qris_image_data_url: string | null; qris_image_path: string };
    assert.equal(row.qris_image_data_url, null);
    assert.match(row.qris_image_path, /^qris\//);
    assert.ok(getQrisImage(db));
  });

  it('ops status melaporkan ukuran snapshot + alert ambang env', () => {
    const db = new DatabaseSync(':memory:'); initDb(db);
    const old = process.env.TUYUL_SNAPSHOT_ALERT_BYTES;
    process.env.TUYUL_SNAPSHOT_ALERT_BYTES = '10';
    try {
      const status = getOpsStatus(db, 1);
      assert.ok(status.snapshot.bytes > 10);
      assert.equal(status.snapshot.overThreshold, true);
      assert.ok(status.alerts.some((a) => a.kind === 'snapshot_large'));
    } finally {
      if (old === undefined) delete process.env.TUYUL_SNAPSHOT_ALERT_BYTES;
      else process.env.TUYUL_SNAPSHOT_ALERT_BYTES = old;
    }
  });
});
