import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { paperFill, reconcileTestnetOrder } from '../src/shared/execution.js';
import { validateCapitalReservation, validatePortfolioRisk } from '../src/shared/risk.js';
import { decide } from '../src/shared/strategy.js';
import { ensureEngineTable, manualCloseBotPosition, runEngineTick } from '../src/server/engine.js';

const down = [100, 100, 100, 100, 100, 100, 102, 104, 105, 103, 101];
const up = [100, 100, 100, 100, 100, 100, 98, 96, 95, 97];

describe('eksekusi paper realistis', () => {
  it('beli lebih mahal, jual lebih murah dari referensi + fee 0,1%', () => {
    const buy = paperFill({ side: 'BUY', referencePriceIdr: 1_000_000, notionalIdr: 2_500_000, capitalIdr: 10_000_000 });
    const sell = paperFill({ side: 'SELL', referencePriceIdr: 1_000_000, notionalIdr: 2_500_000, capitalIdr: 10_000_000 });
    assert.ok(buy.executionPriceIdr > 1_000_000);
    assert.ok(sell.executionPriceIdr < 1_000_000);
    assert.equal(buy.feeIdr, 2_500);
    assert.ok(buy.executionCostIdr > 0);
  });

  it('slippage naik bersama volatilitas, dibatasi atas', () => {
    const calm = paperFill({ side: 'BUY', referencePriceIdr: 100, notionalIdr: 1000, volatilityPct: 0.01 });
    const wild = paperFill({ side: 'BUY', referencePriceIdr: 100, notionalIdr: 1000, volatilityPct: 2 });
    assert.ok(wild.adverseRate > calm.adverseRate);
    assert.ok(wild.adverseRate <= 0.005);
  });
});

describe('rekonsiliasi order testnet', () => {
  it('partial fill + fee dari fills, bukan qty diminta', () => {
    const rec = reconcileTestnetOrder({
      orderId: 42, status: 'PARTIALLY_FILLED', executedQty: '0.75',
      cummulativeQuoteQty: '74.325',
      fills: [{ price: '99.1', qty: '0.75', commission: '0.074', commissionAsset: 'USDT' }],
    }, 1.5);
    assert.equal(rec.filled, true);
    assert.equal(rec.partial, true);
    assert.equal(rec.executedQty, 0.75);
    assert.ok(Math.abs((rec.avgFillPrice ?? 0) - 99.1) < 1e-9);
    assert.equal(rec.feeByAsset.USDT, 0.074);
  });

  it('status tanpa eksekusi tidak dianggap filled', () => {
    for (const status of ['REJECTED', 'EXPIRED', 'CANCELED', 'NEW']) {
      const rec = reconcileTestnetOrder({ status, executedQty: '0', cummulativeQuoteQty: '0' }, 1);
      assert.equal(rec.filled, false, status);
    }
  });
});

describe('risiko portofolio + reservasi modal', () => {
  const base = {
    isOpen: true, accountEquityIdr: 10_000_000, totalExposureIdr: 0,
    orderAmountIdr: 1_000_000, dailyRealizedPnlIdr: 0, tradesToday: 0,
    consecutiveLosses: 0, circuitBreakerUntilMs: null, nowMs: 1_000_000,
  };
  it('batas rugi harian, eksposur, maks trade, circuit breaker', () => {
    assert.equal(validatePortfolioRisk(base).allowed, true);
    assert.equal(validatePortfolioRisk({ ...base, dailyRealizedPnlIdr: -300_000 }).allowed, false);
    // Tahap 4: eksposur 7,5jt + order 1jt melewati cap 80% (8jt)
    // -> dipotong ke sisa cap 500rb, bukan ditolak utuh.
    const clipped = validatePortfolioRisk({ ...base, totalExposureIdr: 7_500_000 });
    assert.equal(clipped.allowed, true);
    assert.equal(clipped.clippedOrderAmountIdr, 500_000);
    // Sisa cap di bawah notional minimum -> ditolak.
    assert.equal(validatePortfolioRisk({ ...base, totalExposureIdr: 7_995_000 }).allowed, false);
    assert.equal(validatePortfolioRisk({ ...base, tradesToday: 50 }).allowed, false);
    assert.equal(validatePortfolioRisk({
      ...base, consecutiveLosses: 5, circuitBreakerUntilMs: 2_000_000,
    }).allowed, false);
    // Breaker lewat / menutup posisi selalu boleh.
    assert.equal(validatePortfolioRisk({
      ...base, consecutiveLosses: 5, circuitBreakerUntilMs: 500_000,
    }).allowed, true);
    assert.equal(validatePortfolioRisk({ ...base, isOpen: false, dailyRealizedPnlIdr: -9_000_000 }).allowed, true);
  });

  it('reservasi modal bot tidak melewati saldo akun', () => {
    assert.equal(validateCapitalReservation({
      accountEquityIdr: 10_000_000, reservedByOtherBotsIdr: 8_000_000, requestedCapitalIdr: 2_000_000,
    }).allowed, true);
    assert.equal(validateCapitalReservation({
      accountEquityIdr: 10_000_000, reservedByOtherBotsIdr: 8_000_000, requestedCapitalIdr: 2_000_001,
    }).allowed, false);
  });
});

describe('strategi tahap 1', () => {
  it('grid multi-level: tambah level lebih dalam, keluar per level', () => {
    const add = decide({
      strategy: 'grid', price: 98.7,
      history: [...Array(18).fill(100), 98.6], // deviasi > 2 band (level 2)
      position: { qty: 1, avgPrice: 100, direction: 'long', level: 1 },
      config: { gridBandPct: 0.45, takeProfitPct: 10, stopLossPct: 5 },
    });
    assert.deepEqual([add.action, add.intent], ['buy', 'open']);
    assert.match(add.reason, /level 2\/4/);

    const exit = decide({
      strategy: 'grid', price: 101,
      history: [...Array(18).fill(100), 100.5],
      position: { qty: 2, avgPrice: 100, direction: 'long', level: 2 },
      config: { gridBandPct: 0.45, takeProfitPct: 10, stopLossPct: 5 },
    });
    assert.deepEqual([exit.action, exit.intent, exit.sizePct, exit.partial], ['sell', 'close', 50, true]);
  });

  it('DCA berbasis waktu + partial take-profit 50% sekali', () => {
    const now = 10_000_000;
    const waiting = decide({
      strategy: 'dca', price: 100, history: [100, 100, 100, 100], position: null,
      nowMs: now, lastDcaAtMs: now - 60_000, config: { dcaIntervalMs: 300_000 },
    });
    assert.equal(waiting.action, 'hold');
    const due = decide({
      strategy: 'dca', price: 100, history: [100, 100, 100, 100], position: null,
      nowMs: now, lastDcaAtMs: now - 360_000, config: { dcaIntervalMs: 300_000 },
    });
    assert.deepEqual([due.action, due.intent], ['buy', 'open']);

    const partial = decide({
      strategy: 'dca', price: 111, history: [100, 105, 110],
      position: { qty: 1, avgPrice: 100, direction: 'long', partialTpDone: false },
      config: { takeProfitPct: 10, stopLossPct: 8 },
    });
    assert.deepEqual([partial.sizePct, partial.partial], [50, true]);
    const rest = decide({
      strategy: 'dca', price: 111, history: [100, 105, 110],
      position: { qty: 0.5, avgPrice: 100, direction: 'long', partialTpDone: true },
      config: { takeProfitPct: 10, stopLossPct: 8 },
    });
    assert.equal(rest.sizePct, 100);
  });
});

// --- Integrasi engine -------------------------------------------------------

function makeDb(history: number[]): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, balance_idr INTEGER NOT NULL DEFAULT 10000000);
    INSERT INTO users VALUES (1, 'nobi', 10000000);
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
  ensureEngineTable(db);
  db.prepare('INSERT INTO engine_state (bot_id, history_json, realized_pnl_idr, updated_at) VALUES (1, ?, 0, ?)')
    .run(JSON.stringify(history), new Date().toISOString());
  return db;
}

function mockFetch(price: () => number, orderHandler?: () => Response): typeof fetch {
  return (async (url: string) => {
    const u = String(url);
    if (u.includes('/ticker/price')) return new Response(JSON.stringify({ price: String(price()) }), { status: 200 });
    if (u.includes('/exchangeInfo')) {
      return new Response(JSON.stringify({ symbols: [{ filters: [
        { filterType: 'LOT_SIZE', stepSize: '0.00001', minQty: '0.00001', maxQty: '1000' },
        { filterType: 'NOTIONAL', minNotional: '5' },
      ] }] }), { status: 200 });
    }
    if (u.includes('/api/v3/order')) {
      return orderHandler ? orderHandler() : new Response('{}', { status: 500 });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
}

describe('engine tahap 1', () => {
  it('paper short kena fee/spread/slippage dan tercatat di transaksi', async () => {
    process.env.USD_IDR_RATE = '16000';
    delete process.env.BINANCE_TESTNET_API_KEY;
    delete process.env.BINANCE_TESTNET_API_SECRET;
    let price = 99;
    const original = globalThis.fetch;
    globalThis.fetch = mockFetch(() => price);
    const db = makeDb(down);
    try {
      assert.equal((await runEngineTick(db, { bucketMs: 1000 })).orders, 1);
      price = 97.5;
      assert.equal((await runEngineTick(db, { bucketMs: 1000 })).orders, 1);
      const txs = db.prepare(
        'SELECT side, amount_idr, fee_idr, execution_cost_idr, source, order_status FROM transactions ORDER BY id',
      ).all() as any[];
      assert.deepEqual(txs.map((t) => t.side), ['SHORT', 'COVER']);
      for (const tx of txs) {
        assert.ok(tx.fee_idr > 0, 'fee tercatat');
        assert.ok(tx.execution_cost_idr > 0, 'spread/slippage tercatat');
        assert.equal(tx.source, 'paper-short');
        assert.equal(tx.order_status, 'filled');
      }
      assert.ok(txs[1].amount_idr > 0);
    } finally { globalThis.fetch = original; db.close(); }
  });

  it('order testnet gagal tidak menjadi paper dan posisi tidak berubah', async () => {
    process.env.USD_IDR_RATE = '16000';
    process.env.BINANCE_TESTNET_API_KEY = 'kunci-tes';
    process.env.BINANCE_TESTNET_API_SECRET = 'rahasia-tes';
    const original = globalThis.fetch;
    globalThis.fetch = mockFetch(() => 99, () =>
      new Response(JSON.stringify({ code: -2010, msg: 'insufficient balance' }), { status: 400 }));
    const db = makeDb(up);
    try {
      const summary = await runEngineTick(db, { bucketMs: 1000 });
      assert.equal(summary.orders, 0);
      assert.equal(summary.rejected, 1);
      assert.equal((db.prepare('SELECT COUNT(*) AS c FROM positions').get() as any).c, 0);
      assert.equal((db.prepare('SELECT COUNT(*) AS c FROM transactions').get() as any).c, 0);
      const order = db.prepare('SELECT status, source, failure_reason FROM orders').get() as any;
      assert.equal(order.status, 'failed');
      assert.equal(order.source, 'testnet');
      assert.match(order.failure_reason, /insufficient balance/);
    } finally {
      globalThis.fetch = original; db.close();
      delete process.env.BINANCE_TESTNET_API_KEY;
      delete process.env.BINANCE_TESTNET_API_SECRET;
    }
  });

  it('fill testnet parsial direkonsiliasi: qty/fee/status dari Binance', async () => {
    process.env.USD_IDR_RATE = '16000';
    process.env.BINANCE_TESTNET_API_KEY = 'kunci-tes';
    process.env.BINANCE_TESTNET_API_SECRET = 'rahasia-tes';
    const original = globalThis.fetch;
    globalThis.fetch = mockFetch(() => 99, () => new Response(JSON.stringify({
      orderId: 777, status: 'PARTIALLY_FILLED', executedQty: '0.75',
      cummulativeQuoteQty: '74.325',
      fills: [{ price: '99.1', qty: '0.75', commission: '0.074', commissionAsset: 'USDT' }],
    }), { status: 200 }));
    const db = makeDb(up);
    try {
      assert.equal((await runEngineTick(db, { bucketMs: 1000 })).orders, 1);
      const pos = db.prepare("SELECT quantity, side FROM positions WHERE status = 'open'").get() as any;
      assert.equal(pos.quantity, 0.75);
      assert.equal(pos.side, 'LONG');
      const tx = db.prepare('SELECT fee_idr, source, order_status, quantity FROM transactions').get() as any;
      assert.equal(tx.source, 'testnet');
      assert.equal(tx.order_status, 'partially_filled');
      assert.equal(tx.quantity, 0.75);
      assert.equal(tx.fee_idr, Math.round(0.074 * 16000));
      const order = db.prepare('SELECT status, exchange_status, exchange_order_id FROM orders').get() as any;
      assert.deepEqual([order.status, order.exchange_status, order.exchange_order_id],
        ['partially_filled', 'PARTIALLY_FILLED', '777']);
    } finally {
      globalThis.fetch = original; db.close();
      delete process.env.BINANCE_TESTNET_API_KEY;
      delete process.env.BINANCE_TESTNET_API_SECRET;
    }
  });

  it('batas rugi harian portofolio memblokir buka posisi baru', async () => {
    process.env.USD_IDR_RATE = '16000';
    delete process.env.BINANCE_TESTNET_API_KEY;
    delete process.env.BINANCE_TESTNET_API_SECRET;
    const original = globalThis.fetch;
    globalThis.fetch = mockFetch(() => 99);
    const db = makeDb(up);
    try {
      const { ensureTransactionSides } = await import('../src/server/engine.js');
      ensureTransactionSides(db);
      db.prepare(
        "INSERT INTO transactions (user_id, bot_id, pair, side, amount_idr, price_idr, created_at) VALUES (1, 1, 'BTC/USDT', 'SELL', -400000, 1, ?)",
      ).run(new Date().toISOString());
      const summary = await runEngineTick(db, { bucketMs: 1000 });
      assert.equal(summary.orders, 0);
      assert.equal(summary.rejected, 1);
      assert.equal((db.prepare('SELECT COUNT(*) AS c FROM positions').get() as any).c, 0);
    } finally { globalThis.fetch = original; db.close(); }
  });

  it('tutup manual 50% menyisakan posisi dan tidak mengunci bot', async () => {
    process.env.USD_IDR_RATE = '16000';
    delete process.env.BINANCE_TESTNET_API_KEY;
    delete process.env.BINANCE_TESTNET_API_SECRET;
    const original = globalThis.fetch;
    globalThis.fetch = mockFetch(() => 110);
    const db = makeDb([100, 101, 102]);
    try {
      db.prepare(
        "INSERT INTO positions (bot_id, pair, side, quantity, entry_price, status, opened_at) VALUES (1, 'BTC/USDT', 'LONG', 2, ?, 'open', ?)",
      ).run(100 * 16000, new Date().toISOString());
      const { closedPosition } = await manualCloseBotPosition(db, 1, 1, 50);
      assert.equal(closedPosition.quantity, 1);
      assert.equal(closedPosition.remainingQuantity, 1);
      assert.ok((closedPosition.feeIdr ?? 0) > 0);
      assert.ok(closedPosition.realizedPnlIdr > 0);
      const pos = db.prepare("SELECT quantity, status FROM positions").get() as any;
      assert.deepEqual([pos.quantity, pos.status], [1, 'open']);
      const bot = db.prepare('SELECT emergency_stopped FROM bots WHERE id = 1').get() as any;
      assert.equal(bot.emergency_stopped, 0);
    } finally { globalThis.fetch = original; db.close(); }
  });
});
