import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const transactions = readFileSync(new URL('../src/web/pages/Transactions.tsx', import.meta.url), 'utf8');
const server = readFileSync(new URL('../src/server/index.ts', import.meta.url), 'utf8');
const apiClient = readFileSync(new URL('../src/web/api.ts', import.meta.url), 'utf8');

test('Riwayat Transaksi memakai konsep Aktivitas Terbaru Dashboard', () => {
  assert.match(transactions, /className="card tx-activity-card"/);
  assert.match(transactions, /className="activity-list"/);
  assert.match(transactions, /activity-icon \$\{tx\.amountIdr >= 0 \? "icon-green" : "icon-red"\}/);
  assert.match(transactions, /BUY: "Beli \(Long\)"/);
  assert.match(transactions, /SELL: "Jual \(Tutup Long\)"/);
  assert.match(transactions, /relativeDateTime\(tx\.createdAt\)\} · Bot \{tx\.pair\}/);
  assert.match(transactions, /tx\.strategy \? ` • \$\{tx\.strategy\}`/);
  assert.match(transactions, /className=\{`activity-amount/);
  assert.doesNotMatch(transactions, /className="tx-cards"/);
  // Filter dan paginasi lama tetap ada.
  assert.match(transactions, /id="tx-filter-accordion"/);
  assert.match(transactions, /className="tx-pagination"/);
});

test('API transaksi menyertakan strategi bot untuk subinfo aktivitas', () => {
  assert.match(server, /LEFT JOIN bots b ON b\.id = t\.bot_id AND b\.user_id = t\.user_id/);
  assert.match(server, /strategy: r\.bot_strategy \?\? null/);
});

test('transaksi baru tidak tertahan halaman/filter/sortir lama', () => {
  // Polling 2 detik tetap jalan; ringkasan+daftar dari payload yang sama.
  assert.match(transactions, /useLivePolling\(reload, 2_000\)/);
  assert.match(transactions, /data\.summary\.count/);
  // Di halaman >1 / sortir nominal / filter aktif, transaksi baru
  // ditandai dan bisa dilompat ke tampilan terbaru tanpa refresh.
  assert.match(transactions, /unseenCount/);
  assert.match(transactions, /transaksi baru masuk/);
  assert.match(transactions, /Lihat yang terbaru/);
  assert.match(transactions, /Filter\/urutan aktif/);
  // Request menggantung tidak boleh membekukan polling selamanya.
  assert.match(apiClient, /AbortSignal\.timeout\(15_000\)/);
});
