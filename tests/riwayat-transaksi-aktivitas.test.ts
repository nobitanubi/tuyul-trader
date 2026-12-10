import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const transactions = readFileSync(new URL('../src/web/pages/Transactions.tsx', import.meta.url), 'utf8');
const server = readFileSync(new URL('../src/server/index.ts', import.meta.url), 'utf8');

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
