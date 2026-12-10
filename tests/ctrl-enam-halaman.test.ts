import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8');

describe('dashboard kontrol enam halaman', () => {
  it('navigasi hash enam halaman terpisah', () => {
    const control = read('src/web/pages/Control.tsx');
    for (const [key, label] of [
      ['ringkasan', 'Ringkasan'], ['pengguna', 'Pengguna'], ['paket', 'Paket'],
      ['pembayaran', 'Pembayaran'], ['sistem', 'Sistem'], ['audit', 'Audit & Keamanan'],
    ]) {
      assert.match(control, new RegExp(`key: "${key}", label: "${label.replace('&', '&')}"`), key);
      assert.match(control, new RegExp(`page === "${key}"`), key);
    }
    assert.match(control, /ctrl-nav/);
    assert.match(control, /aria-current=\{page === key \? "page" : undefined\}/);
    assert.match(control, /href=\{`#\/\$\{key\}`\}/);
    assert.match(control, /hashchange/);
  });

  it('modul lama pindah halaman tanpa hilang', () => {
    const control = read('src/web/pages/Control.tsx');
    for (const text of ['Ringkasan Platform', 'Status Sistem', 'Snapshot data',
      'Berikan Premium', 'Reset Trial', 'Keamanan Owner', '2FA dashboard kontrol', 'Audit']) {
      assert.match(control, new RegExp(text), text);
    }
    assert.match(control, /view="paket"/);
    assert.match(control, /view="pembayaran"/);
    const payments = read('src/web/components/ControlPayments.tsx');
    assert.match(payments, /view === "paket" && \(/);
    assert.match(payments, /view === "pembayaran" && \(/);
    for (const text of ['Katalog Paket', 'Opsi Durasi Premium', 'Pengaturan metode pembayaran', 'Pembayaran masuk']) {
      assert.match(payments, new RegExp(text), text);
    }
    const css = read('src/web/styles.css');
    assert.match(css, /\.ctrl-nav\{display:grid;grid-template-columns:repeat\(6/);
    assert.match(css, /@media \(max-width:760px\)\{\s*\.ctrl-nav\{grid-template-columns:repeat\(3/);
  });
});
