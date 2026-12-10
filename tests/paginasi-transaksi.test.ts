import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { paginationItems } from '../src/web/pagination.js';

const transactions = readFileSync(new URL('../src/web/pages/Transactions.tsx', import.meta.url), 'utf8');
const styles = readFileSync(new URL('../src/web/styles.css', import.meta.url), 'utf8');

test('nomor halaman ringkas selalu menyertakan halaman terakhir', () => {
  assert.deepEqual(paginationItems(1, 11), [1, 2, 3, 4, 5, 'ellipsis', 11]);
  assert.deepEqual(paginationItems(6, 11), [1, 'ellipsis', 5, 6, 7, 'ellipsis', 11]);
  assert.deepEqual(paginationItems(11, 11), [1, 'ellipsis', 7, 8, 9, 10, 11]);
  assert.deepEqual(paginationItems(2, 3), [1, 2, 3]);
});

test('paginasi transaksi hanya panah dan nomor, tanpa teks info', () => {
  assert.doesNotMatch(transactions, /tx-page-info/);
  assert.doesNotMatch(transactions, />\s*Sebelumnya|Berikutnya\s*</);
  assert.match(transactions, /aria-label="Halaman sebelumnya"/);
  assert.match(transactions, /aria-label="Halaman berikutnya"/);
  assert.match(transactions, /aria-current=\{item === safePage \? "page" : undefined\}/);
  assert.match(transactions, /onClick=\{\(\) => setPage\(item\)\}/);
  assert.match(transactions, /Per halaman/);
  assert.match(styles, /\.tx-page-number-on/);
  assert.doesNotMatch(styles, /\.tx-page-info/);
});

test('tombol Filter Cari bot ikon saja dengan indikator aktif', () => {
  const bots = readFileSync(new URL('../src/web/pages/Bots.tsx', import.meta.url), 'utf8');
  assert.match(bots, /aria-label="Filter bot"/);
  assert.match(bots, /icon-btn bot-toolbar-btn bot-filter-btn/);
  assert.match(bots, /has-active/);
  assert.doesNotMatch(bots, /<SlidersIcon \/> Filter/);
  assert.match(bots, /id="bot-filter-accordion"/);
});
