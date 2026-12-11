import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { computeIndicators, decide, strategyExitLevels } from '../src/shared/strategy.js';
import { ensureTransactionSides, runEngineTick } from '../src/server/engine.js';

const down = [100, 100, 100, 100, 100, 100, 102, 104, 105, 103, 101];
const up = [100, 100, 100, 100, 100, 100, 98, 96, 95, 97, 99];

describe('bot dua arah + indikator', () => {
  it('tren turun terkonfirmasi membuka short, tren naik membuka long', () => {
    const short = decide({ strategy: 'scalping', price: 99, history: down, position: null });
    assert.equal(short.action, 'sell');
    assert.equal(short.direction, 'short');
    assert.equal(short.intent, 'open');
    const long = decide({ strategy: 'scalping', price: 99, history: up.slice(0, -1), position: null });
    assert.equal(long.action, 'buy');
    assert.equal(long.direction, 'long');
    assert.equal(long.intent, 'open');
  });

  it('noise kecil tidak membuka posisi dan tidak menutup posisi', () => {
    const flat = [100, 100, 100, 100, 100, 100, 100, 100, 100, 100];
    assert.equal(decide({ strategy: 'scalping', price: 100.03, history: flat, position: null }).action, 'hold');
    const pos = decide({
      strategy: 'scalping', price: 99.95, history: flat,
      position: { qty: 1, avgPrice: 100, direction: 'long' },
    });
    assert.equal(pos.action, 'hold');
  });

  it('TP/SL short: profit saat harga turun, stop saat harga naik', () => {
    const tp = decide({
      strategy: 'scalping', price: 98.4, history: down, // gross 1,6% -> bersih > TP bersih profil volatil
      position: { qty: 1, avgPrice: 100, direction: 'short' },
    });
    assert.deepEqual([tp.action, tp.direction, tp.intent], ['buy', 'short', 'close']);
    assert.match(tp.reason, /take-profit short/);
    const sl = decide({
      strategy: 'scalping', price: 100.6, history: down,
      position: { qty: 1, avgPrice: 100, direction: 'short' },
    });
    assert.deepEqual([sl.action, sl.direction, sl.intent], ['buy', 'short', 'close']);
    assert.match(sl.reason, /stop-loss short/);
  });

  it('TP selalu lebih besar dari SL scalping/grid semua level risiko', () => {
    for (const strategy of ['scalping', 'grid'] as const) {
      for (const risk of ['rendah', 'sedang', 'tinggi']) {
        const lv = strategyExitLevels(strategy, risk);
        assert.ok(lv.takeProfitPct > lv.stopLossPct, `${strategy}/${risk}`);
      }
    }
  });

  it('cooldown menahan pembukaan posisi baru', () => {
    const d = decide({
      strategy: 'scalping', price: 99, history: down, position: null,
      cooldownTicksRemaining: 2,
    });
    assert.equal(d.action, 'hold');
    assert.match(d.reason, /cooldown/);
  });

  it('grid band atas membuka short', () => {
    const d = decide({
      strategy: 'grid', price: 110, history: [100, 103, 106, 109, 110], position: null,
    });
    assert.deepEqual([d.action, d.direction, d.intent], ['sell', 'short', 'open']);
  });

  it('indikator SMA/RSI/momentum/volatilitas/tren dari riwayat nyata', () => {
    const ind = computeIndicators([...up, 101, 103]);
    assert.ok(ind);
    assert.ok(ind.smaFast > 0 && ind.smaSlow > 0);
    assert.ok(ind.rsi >= 0 && ind.rsi <= 100);
    assert.ok(ind.momentumPct > 0);
    assert.ok(ind.volatilityPct > 0);
    assert.equal(ind.trend, 'naik');
    const downInd = computeIndicators([...down, 97, 95]);
    assert.equal(downInd?.trend, 'turun');
    assert.equal(computeIndicators([100, 101]), null);
  });

  it('migrasi side transaksi lama mempertahankan baris + menerima SHORT/COVER', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY);
      CREATE TABLE bots (id INTEGER PRIMARY KEY);
      INSERT INTO users VALUES (1);
      CREATE TABLE transactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id),
        bot_id INTEGER REFERENCES bots(id), pair TEXT NOT NULL,
        side TEXT NOT NULL CHECK (side IN ('BUY','SELL','STOP_LOSS')),
        amount_idr INTEGER NOT NULL, price_idr INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
      );
      INSERT INTO transactions (user_id, pair, side, amount_idr, created_at) VALUES (1, 'BTC/USDT', 'SELL', 1000, '2026-12-10T00:00:00Z');
    `);
    ensureTransactionSides(db);
    ensureTransactionSides(db); // idempoten
    db.prepare("INSERT INTO transactions (user_id, pair, side, amount_idr, created_at) VALUES (1, 'BTC/USDT', 'SHORT', -5000, '2026-12-10T00:01:00Z')").run();
    db.prepare("INSERT INTO transactions (user_id, pair, side, amount_idr, created_at) VALUES (1, 'BTC/USDT', 'COVER', 700, '2026-12-10T00:02:00Z')").run();
    const rows = db.prepare('SELECT side, amount_idr FROM transactions ORDER BY id').all() as { side: string; amount_idr: number }[];
    assert.deepEqual(rows.map((r) => r.side), ['SELL', 'SHORT', 'COVER']);
    db.close();
  });

  it('engine: short hanya paper, tutup TP menghasilkan profit terealisasi', async () => {
    process.env.USD_IDR_RATE = '16000';
    let price = 99;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({ price: String(price) }), { status: 200 })) as typeof fetch;
    const db = new DatabaseSync(':memory:');
    try {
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
        INSERT INTO bots (id, user_id, pair, strategy, capital_idr, risk) VALUES (1, 1, 'BTC/USDT', 'scalping', 10000000, 'sedang');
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
          pair TEXT NOT NULL, side TEXT NOT NULL CHECK (side IN ('BUY','SELL','STOP_LOSS')),
          amount_idr INTEGER NOT NULL, price_idr INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
        );
        CREATE TABLE settings (user_id INTEGER NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (user_id, key));
        CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
      `);
      const { ensureEngineTable } = await import('../src/server/engine.js');
      ensureEngineTable(db);
      db.prepare(
        'INSERT INTO engine_state (bot_id, history_json, realized_pnl_idr, updated_at) VALUES (1, ?, 0, ?)',
      ).run(JSON.stringify(down), new Date().toISOString());

      const first = await runEngineTick(db, { bucketMs: 1000 });
      assert.equal(first.orders, 1);
      const pos = db.prepare("SELECT side, status FROM positions WHERE bot_id = 1").get() as { side: string; status: string };
      assert.deepEqual([pos.side, pos.status], ['SHORT', 'open']);
      const order = db.prepare('SELECT side, source FROM orders').get() as { side: string; source: string };
      assert.deepEqual([order.side, order.source], ['SELL', 'paper-short']);

      price = 97.5; // turun > TP 0,9% dari entry 99
      const second = await runEngineTick(db, { bucketMs: 1000 });
      assert.equal(second.orders, 1);
      const txs = db.prepare('SELECT side, amount_idr FROM transactions ORDER BY id').all() as { side: string; amount_idr: number }[];
      assert.deepEqual(txs.map((t) => t.side), ['SHORT', 'COVER']);
      assert.ok(txs[1].amount_idr > 0, 'cover short profit saat harga turun');
      const closed = db.prepare("SELECT status FROM positions WHERE bot_id = 1").get() as { status: string };
      assert.equal(closed.status, 'closed');
    } finally {
      globalThis.fetch = originalFetch;
      db.close();
    }
  });
});
