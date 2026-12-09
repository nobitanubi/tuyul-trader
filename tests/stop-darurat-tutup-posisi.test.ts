/**
 * Stop darurat per bot: posisi terbuka ditutup otomatis pada harga
 * realtime (long paper, short paper-short), tanpa posisi tetap
 * stop+terkunci, harga tidak tersedia = gagal tanpa perubahan.
 * Modal peringatan wajib menampilkan status realtime + pilihan
 * jelas lanjut stop (tutup posisi) atau batal; Pause tidak berubah.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { emergencyStopBot, EmergencyStopError } from '../src/server/engine.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function makeDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT);
    INSERT INTO users VALUES (1, 'penguji');
    CREATE TABLE bots (
      id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, pair TEXT NOT NULL,
      strategy TEXT NOT NULL, capital_idr INTEGER NOT NULL, risk TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'aktif', emergency_stopped INTEGER NOT NULL DEFAULT 0,
      pnl_idr INTEGER NOT NULL DEFAULT 0, pnl_pct REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE positions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id INTEGER NOT NULL, pair TEXT NOT NULL,
      side TEXT NOT NULL DEFAULT 'LONG', quantity REAL NOT NULL DEFAULT 0,
      entry_price REAL NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'open',
      opened_at TEXT NOT NULL DEFAULT '', closed_at TEXT
    );
    CREATE TABLE orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id INTEGER, pair TEXT NOT NULL,
      side TEXT NOT NULL CHECK (side IN ('BUY','SELL')), quantity REAL NOT NULL DEFAULT 0,
      price REAL NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'filled',
      source TEXT NOT NULL DEFAULT 'paper', idempotency_key TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL
    );
    CREATE TABLE transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, bot_id INTEGER,
      pair TEXT NOT NULL, side TEXT NOT NULL CHECK (side IN ('BUY','SELL','STOP_LOSS','SHORT','COVER','COVER_STOP_LOSS')),
      amount_idr INTEGER NOT NULL, price_idr INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
    );
    CREATE TABLE audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER,
      action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
    );
    CREATE TABLE settings (user_id INTEGER NOT NULL DEFAULT 0, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (user_id, key));
  `);
  return db;
}

function addBot(db: DatabaseSync, id: number): void {
  db.prepare(
    "INSERT INTO bots (id, user_id, pair, strategy, capital_idr, risk) VALUES (?, 1, 'BTC/USDT', 'scalping', 10000000, 'sedang')",
  ).run(id);
}

async function withPrice<T>(price: number | null, fn: () => Promise<T>): Promise<T> {
  process.env.USD_IDR_RATE = '16000';
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    price === null
      ? new Response('{}', { status: 500 })
      : new Response(JSON.stringify({ price: String(price) }), { status: 200 })) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

describe('stop darurat menutup posisi', () => {
  it('long: ditutup harga kini, transaksi SELL terealisasi, bot terkunci', async () => {
    const db = makeDb();
    addBot(db, 1);
    // Masuk 100 USDT x 16000 = Rp1.600.000, qty 0,5. Kini 110 USDT.
    db.prepare(
      "INSERT INTO positions (bot_id, pair, side, quantity, entry_price, status, opened_at) VALUES (1, 'BTC/USDT', 'LONG', 0.5, 1600000, 'open', '2026-12-10T00:00:00Z')",
    ).run();
    const { closedPosition } = await withPrice(110, () => emergencyStopBot(db, 1, 1));
    assert.equal(closedPosition?.direction, 'long');
    // Harga eksekusi paper di bawah referensi (spread/slippage) dan
    // Profit/Loss bersih setelah fee 0,1%: di bawah kotor Rp80.000.
    assert.ok((closedPosition?.closePriceIdr ?? 0) < 1_760_000);
    assert.ok((closedPosition?.realizedPnlIdr ?? 0) < 80_000);
    assert.ok((closedPosition?.realizedPnlIdr ?? 0) > 70_000);
    assert.ok((closedPosition?.feeIdr ?? 0) > 0);
    assert.equal(closedPosition?.orderSource, 'paper');
    const bot = db.prepare('SELECT status, emergency_stopped, pnl_idr FROM bots WHERE id = 1').get() as any;
    assert.deepEqual([bot.status, bot.emergency_stopped, bot.pnl_idr],
      ['jeda', 1, closedPosition?.realizedPnlIdr]);
    const pos = db.prepare('SELECT status, quantity FROM positions WHERE bot_id = 1').get() as any;
    assert.deepEqual([pos.status, pos.quantity], ['closed', 0]);
    const tx = db.prepare('SELECT side, amount_idr, price_idr, fee_idr FROM transactions WHERE bot_id = 1').all() as any[];
    assert.deepEqual(tx.map((t) => [t.side, t.amount_idr, t.price_idr]),
      [['SELL', closedPosition?.realizedPnlIdr, closedPosition?.closePriceIdr]]);
    assert.ok(tx[0].fee_idr > 0);
    // Ulangi: tanpa posisi tidak ada transaksi dobel.
    const again = await withPrice(110, () => emergencyStopBot(db, 1, 1));
    assert.equal(again.closedPosition, null);
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM transactions').get() as any).c, 1);
    db.close();
  });

  it('short: ditutup paper-short sebagai COVER, rugi terealisasi', async () => {
    const db = makeDb();
    addBot(db, 2);
    db.prepare(
      "INSERT INTO positions (bot_id, pair, side, quantity, entry_price, status, opened_at) VALUES (2, 'BTC/USDT', 'SHORT', 0.5, 1600000, 'open', '2026-12-10T00:00:00Z')",
    ).run();
    const { closedPosition } = await withPrice(110, () => emergencyStopBot(db, 2, 1));
    assert.equal(closedPosition?.direction, 'short');
    // Rugi bersih lebih besar dari kotor Rp80.000 karena fee +
    // spread/slippage paper.
    assert.ok((closedPosition?.realizedPnlIdr ?? 0) < -80_000);
    assert.ok((closedPosition?.feeIdr ?? 0) > 0);
    assert.equal(closedPosition?.orderSource, 'paper-short');
    const tx = db.prepare('SELECT side, amount_idr FROM transactions WHERE bot_id = 2').all() as any[];
    assert.deepEqual(tx.map((t) => [t.side, t.amount_idr]), [['COVER', closedPosition?.realizedPnlIdr]]);
    db.close();
  });

  it('tanpa posisi: tetap stop + terkunci, tanpa transaksi', async () => {
    const db = makeDb();
    addBot(db, 3);
    const { closedPosition } = await emergencyStopBot(db, 3, 1);
    assert.equal(closedPosition, null);
    const bot = db.prepare('SELECT status, emergency_stopped FROM bots WHERE id = 3').get() as any;
    assert.deepEqual([bot.status, bot.emergency_stopped], ['jeda', 1]);
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM transactions').get() as any).c, 0);
    db.close();
  });

  it('harga tidak tersedia: 503 dan tidak ada perubahan apa pun', async () => {
    const db = makeDb();
    addBot(db, 4);
    db.prepare(
      "INSERT INTO positions (bot_id, pair, side, quantity, entry_price, status, opened_at) VALUES (4, 'BTC/USDT', 'LONG', 0.5, 1600000, 'open', '2026-12-10T00:00:00Z')",
    ).run();
    await assert.rejects(
      withPrice(null, () => emergencyStopBot(db, 4, 1)),
      (err: unknown) => err instanceof EmergencyStopError && err.status === 503,
    );
    const bot = db.prepare('SELECT status, emergency_stopped FROM bots WHERE id = 4').get() as any;
    assert.deepEqual([bot.status, bot.emergency_stopped], ['aktif', 0]);
    assert.equal((db.prepare("SELECT status FROM positions WHERE bot_id = 4").get() as any).status, 'open');
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM transactions').get() as any).c, 0);
    db.close();
  });

  it('modal peringatan: status realtime + pilihan lanjut/batal jelas, bukan confirm bawaan', () => {
    const bots = readFileSync(join(root, 'src/web/pages/Bots.tsx'), 'utf8');
    assert.match(bots, /Peringatan Stop Darurat/);
    assert.match(bots, /Status realtime transaksi berjalan|status realtime transaksi berjalan/);
    for (const label of ['Pair', 'Arah', 'Harga masuk', 'Harga kini', 'Saldo realtime']) {
      assert.ok(bots.includes(label), `modal harus menampilkan ${label}`);
    }
    assert.match(bots, /Profit\/Loss berjalan/);
    assert.match(bots, /Pilih: batal, tutup saat target/);
    assert.match(bots, /aria-label="Batal — tidak stop"/);
    assert.match(bots, /Tutup sekarang/);
    assert.doesNotMatch(bots, /Posisi tidak dijual otomatis/);
    const index = readFileSync(join(root, 'src/server/index.ts'), 'utf8');
    assert.match(index, /openPosition/);
    assert.match(index, /emergencyStopBot/);
  });
});

describe('kartu distop + rekomendasi Atur & Detail', () => {
  it('kartu emergency-stopped berwarna beda jelas + badge, mini beranda ikut', () => {
    const ui = readFileSync(join(root, 'src/web/components/ui.tsx'), 'utf8');
    assert.match(ui, /Stop Darurat · Ditutup/);
    assert.match(ui, /emergency-stopped/);
    const css = readFileSync(join(root, 'src/web/styles.css'), 'utf8');
    assert.match(css, /\.bot-card\.emergency-stopped \{[^}]*background: linear-gradient\(160deg, rgba\(96, 22, 38/);
  });

  it('rekomendasi cerdas sama di buat bot + Atur & Detail, Pakai mengisi form edit', () => {
    const bots = readFileSync(join(root, 'src/web/pages/Bots.tsx'), 'utf8');
    assert.equal((bots.match(/<StrategySection/g) ?? []).length, 2);
    assert.match(bots, /bukan AI\s*\n?\s*eksternal/);
    assert.match(bots, /applyEditRecommendation/);
    assert.match(bots, /setEditStrategy\(rec\.strategy\)/);
    assert.match(bots, /setEditRisk\(rec\.risk\)/);
    assert.match(bots, /setEditCapital\(rec\.capitalIdr\)/);
    assert.match(bots, /strategy-recommendation\?pair=\$\{encodeURIComponent\(openBotPair\)\}/);
  });
});
