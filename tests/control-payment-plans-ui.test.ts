import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (path: string) => readFileSync(join(process.cwd(), path), 'utf8');

describe('daftar paket langganan /ctrl', () => {
  it('tampil paling atas Pembayaran Premium sebelum metode pembayaran', () => {
    const source = read('src/web/components/ControlPayments.tsx');
    assert.ok(source.indexOf('Katalog Paket') < source.indexOf('Pengaturan metode pembayaran'));
    assert.ok(source.indexOf('Opsi Durasi Premium') < source.indexOf('Pengaturan metode pembayaran'));
    assert.match(source, /href="#daftar-paket-langganan"/);
    assert.match(source, /id="daftar-paket-langganan"/);
    assert.match(source, /Tambah opsi durasi pertama/);
    assert.match(source, /\+ Tambah opsi durasi/);
  });

  it('daftar mendukung edit, aktif/nonaktif, hapus, dan form nama harga durasi aktif', () => {
    const source = read('src/web/components/ControlPayments.tsx');
    for (const label of ['Edit', 'Nonaktifkan', 'Aktifkan', 'Hapus', 'Nama paket', 'Harga (Rp)', 'Durasi (hari)', 'Paket aktif']) {
      assert.match(source, new RegExp(label.replace(/[()]/g, '\\$&')), label);
    }
    assert.match(source, /\/api\/ctrl\/payments\/plans/);
  });

  it('paket aktif mengalir ke checkout klien dari endpoint pembayaran', () => {
    const checkout = read('src/web/components/PaymentCheckout.tsx');
    const server = read('src/server/payments.ts');
    assert.match(checkout, /plan\.name/);
    assert.match(checkout, /plan\.priceIdr/);
    assert.match(server, /FROM payment_plans WHERE active = 1/);
  });
});
