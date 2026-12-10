import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  deterministicClientOrderId, isValidClientOrderId, placeTestnetOrder,
  queryTestnetOrder, TestnetOrderUnknownError,
} from '../src/shared/binance.js';
import { runEngineTick } from '../src/server/engine.js';
import { initDb } from '../src/server/index.js';
import { setSnapshotPersister } from '../src/server/store.js';

const creds = { apiKey: 'kunci-uji', apiSecret: 'rahasia-uji' };
function mockBinance(handler: (url: string, init?: RequestInit) => Response) {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/exchangeInfo')) {
      return new Response(JSON.stringify({ symbols: [{ filters: [
        { filterType: 'LOT_SIZE', minQty: '0.00001', maxQty: '1000', stepSize: '0.00001' },
        { filterType: 'NOTIONAL', minNotional: '5' },
      ] }] }), { status: 200 });
    }
    if (url.includes('/ticker/price')) {
      return new Response(JSON.stringify({ price: '100' }), { status: 200 });
    }
    return handler(url, init);
  }) as typeof fetch;
  return () => { globalThis.fetch = original; };
}

describe('fase1 order hilang/ganda', () => {
  it('clientOrderId deterministik <=36 dan terkirim sebagai newClientOrderId', async () => {
    const id = deterministicClientOrderId('1:123:BUY:long:open');
    assert.equal(id, deterministicClientOrderId('1:123:BUY:long:open'));
    assert.ok(id.length <= 36 && isValidClientOrderId(id));
    let body = '';
    const restore = mockBinance((_url, init) => {
      body = String(init?.body ?? '');
      return new Response(JSON.stringify({ orderId: 9, status: 'FILLED', executedQty: '0.1', cummulativeQuoteQty: '10' }), { status: 200 });
    });
    try {
      await placeTestnetOrder({ symbol: 'BTC/USDT', side: 'BUY', quantity: 0.1, clientOrderId: id }, creds);
      assert.match(body, new RegExp(`newClientOrderId=${id}`));
    } finally { restore(); }
  });

  it('timeout/network = unknown, bukan failed', async () => {
    const restore = mockBinance(() => { throw new Error('timeout'); });
    try {
      await assert.rejects(
        placeTestnetOrder({ symbol: 'BTC/USDT', side: 'BUY', quantity: 0.1, clientOrderId: 'tt-uji-1' }, creds),
        (err: unknown) => err instanceof TestnetOrderUnknownError,
      );
    } finally { restore(); }
  });

  it('query origClientOrderId menangani -2013', async () => {
    let seen = '';
    const restore = mockBinance((url) => {
      seen = url;
      return new Response(JSON.stringify({ code: -2013, msg: 'Order does not exist.' }), { status: 400 });
    });
    try {
      await assert.rejects(queryTestnetOrder('BTC/USDT', 'tt-uji-2', creds),
        (err: unknown) => (err as { code?: number }).code === -2013);
      assert.match(seen, /origClientOrderId=tt-uji-2/);
    } finally { restore(); }
  });

  it('rekonsiliasi tick berikut menerapkan fill tepat sekali tanpa order kedua', async () => {
    const db = new DatabaseSync(':memory:'); initDb(db);
    const nobi = db.prepare("SELECT id FROM users WHERE username='nobi'").get() as { id: number };
    const bot = db.prepare(
      `INSERT INTO bots (user_id, environment, pair, strategy, capital_idr, risk, status, take_profit_pct, stop_loss_pct, created_at, updated_at)
       VALUES (?, 'testnet', 'BTC/USDT', 'scalping', 1000000, 'sedang', 'aktif', 0.6, 0.3, ?, ?)`,
    ).run(nobi.id, new Date().toISOString(), new Date().toISOString());
    const botId = Number(bot.lastInsertRowid);
    const intent = {
      side: 'BUY', direction: 'long', isOpen: true, requestedQty: 0.1,
      orderAmountIdr: 160000, referencePriceIdr: 1600000, referencePriceUsdt: 100,
      rate: 16000, txSide: 'BUY', strategy: 'scalping', closeOnTarget: false,
      stopLossTriggered: false,
    };
    db.prepare(
      `INSERT INTO orders (bot_id, pair, side, quantity, price, status, source, idempotency_key, created_at, requested_quantity, client_order_id, intent_json)
       VALUES (?, 'BTC/USDT', 'BUY', 0, 100, 'unknown', 'testnet', 'uji-unknown-1', ?, 0.1, 'tt-uji-3', ?)`,
    ).run(botId, new Date().toISOString(), JSON.stringify(intent));
    let orderPosts = 0; let queries = 0;
    const restore = mockBinance((_url, init) => {
      if (init?.method === 'POST') orderPosts += 1;
      else queries += 1;
      return new Response(JSON.stringify({
        orderId: 42, status: 'FILLED', executedQty: '0.1', cummulativeQuoteQty: '10',
      }), { status: 200 });
    });
    const oldKey = process.env.BINANCE_TESTNET_API_KEY;
    const oldSecret = process.env.BINANCE_TESTNET_API_SECRET;
    const oldRate = process.env.USD_IDR_RATE;
    process.env.BINANCE_TESTNET_API_KEY = 'kunci-uji';
    process.env.BINANCE_TESTNET_API_SECRET = 'rahasia-uji';
    process.env.USD_IDR_RATE = '16000';
    try {
      await runEngineTick(db, { userId: nobi.id, source: 'dashboard' });
      await runEngineTick(db, { userId: nobi.id, source: 'dashboard' });
    } finally {
      restore();
      if (oldKey === undefined) delete process.env.BINANCE_TESTNET_API_KEY; else process.env.BINANCE_TESTNET_API_KEY = oldKey;
      if (oldSecret === undefined) delete process.env.BINANCE_TESTNET_API_SECRET; else process.env.BINANCE_TESTNET_API_SECRET = oldSecret;
      if (oldRate === undefined) delete process.env.USD_IDR_RATE; else process.env.USD_IDR_RATE = oldRate;
    }
    assert.equal(orderPosts, 0, 'tidak ada order POST baru');
    assert.equal(queries, 1, 'query hanya sekali, lalu applied');
    const tx = db.prepare("SELECT COUNT(*) AS c FROM transactions WHERE bot_id=?").get(botId) as { c: number };
    assert.equal(tx.c, 1);
    const pos = db.prepare("SELECT quantity FROM positions WHERE bot_id=? AND status='open'").get(botId) as { quantity: number };
    assert.equal(pos.quantity, 0.1);
    const order = db.prepare("SELECT status, applied_at FROM orders WHERE idempotency_key='uji-unknown-1'").get() as { status: string; applied_at: string | null };
    assert.equal(order.status, 'filled');
    assert.ok(order.applied_at);
  });

  it('bot jeda dengan order pending tetap direkonsiliasi tanpa trading baru', async () => {
    const db = new DatabaseSync(':memory:'); initDb(db);
    const nobi = db.prepare("SELECT id FROM users WHERE username='nobi'").get() as { id: number };
    const bot = db.prepare(
      `INSERT INTO bots (user_id, environment, pair, strategy, capital_idr, risk, status, take_profit_pct, stop_loss_pct, created_at, updated_at)
       VALUES (?, 'testnet', 'BTC/USDT', 'scalping', 1000000, 'sedang', 'jeda', 0.6, 0.3, ?, ?)`,
    ).run(nobi.id, new Date().toISOString(), new Date().toISOString());
    const botId = Number(bot.lastInsertRowid);
    const intent = {
      side: 'BUY', direction: 'long', isOpen: true, requestedQty: 0.1,
      orderAmountIdr: 160000, referencePriceIdr: 1600000, referencePriceUsdt: 100,
      rate: 16000, txSide: 'BUY', strategy: 'scalping', closeOnTarget: false,
      stopLossTriggered: false,
    };
    db.prepare(
      `INSERT INTO orders (bot_id, pair, side, quantity, price, status, source, idempotency_key, created_at, requested_quantity, client_order_id, intent_json)
       VALUES (?, 'BTC/USDT', 'BUY', 0, 100, 'pending', 'testnet', 'uji-jeda-pending', ?, 0.1, 'tt-uji-jeda', ?)`,
    ).run(botId, new Date().toISOString(), JSON.stringify(intent));
    let orderPosts = 0;
    const restore = mockBinance((_url, init) => {
      if (init?.method === 'POST') orderPosts += 1;
      return new Response(JSON.stringify({
        orderId: 43, status: 'FILLED', executedQty: '0.1', cummulativeQuoteQty: '10',
      }), { status: 200 });
    });
    const old = [process.env.BINANCE_TESTNET_API_KEY, process.env.BINANCE_TESTNET_API_SECRET, process.env.USD_IDR_RATE];
    process.env.BINANCE_TESTNET_API_KEY = 'kunci-uji';
    process.env.BINANCE_TESTNET_API_SECRET = 'rahasia-uji';
    process.env.USD_IDR_RATE = '16000';
    try {
      await runEngineTick(db, { userId: nobi.id, source: 'dashboard' });
    } finally {
      restore();
      if (old[0] === undefined) delete process.env.BINANCE_TESTNET_API_KEY; else process.env.BINANCE_TESTNET_API_KEY = old[0];
      if (old[1] === undefined) delete process.env.BINANCE_TESTNET_API_SECRET; else process.env.BINANCE_TESTNET_API_SECRET = old[1];
      if (old[2] === undefined) delete process.env.USD_IDR_RATE; else process.env.USD_IDR_RATE = old[2];
    }
    assert.equal(orderPosts, 0);
    const tx = db.prepare("SELECT COUNT(*) AS c FROM transactions WHERE bot_id=? AND side='BUY'").get(botId) as { c: number };
    assert.equal(tx.c, 1, 'buy pembuka masuk riwayat walau bot jeda');
    const pos = db.prepare("SELECT quantity FROM positions WHERE bot_id=? AND status='open'").get(botId) as { quantity: number };
    assert.equal(pos.quantity, 0.1);
    const status = db.prepare("SELECT status FROM bots WHERE id=?").get(botId) as { status: string };
    assert.equal(status.status, 'jeda');
  });

  it('-2013 untuk pending yang baru dibuat tidak langsung failed', async () => {
    const db = new DatabaseSync(':memory:'); initDb(db);
    const nobi = db.prepare("SELECT id FROM users WHERE username='nobi'").get() as { id: number };
    const bot = db.prepare(
      `INSERT INTO bots (user_id, environment, pair, strategy, capital_idr, risk, status, take_profit_pct, stop_loss_pct, created_at, updated_at)
       VALUES (?, 'testnet', 'BTC/USDT', 'scalping', 1000000, 'sedang', 'aktif', 0.6, 0.3, ?, ?)`,
    ).run(nobi.id, new Date().toISOString(), new Date().toISOString());
    const botId = Number(bot.lastInsertRowid);
    const intent = {
      side: 'BUY', direction: 'long', isOpen: true, requestedQty: 0.1,
      orderAmountIdr: 160000, referencePriceIdr: 1600000, referencePriceUsdt: 100,
      rate: 16000, txSide: 'BUY', strategy: 'scalping', closeOnTarget: false,
      stopLossTriggered: false,
    };
    db.prepare(
      `INSERT INTO orders (bot_id, pair, side, quantity, price, status, source, idempotency_key, created_at, requested_quantity, client_order_id, intent_json)
       VALUES (?, 'BTC/USDT', 'BUY', 0, 100, 'pending', 'testnet', 'uji-2013-baru', ?, 0.1, 'tt-uji-2013', ?)`,
    ).run(botId, new Date().toISOString(), JSON.stringify(intent));
    const restore = mockBinance(() => new Response(
      JSON.stringify({ code: -2013, msg: 'Order does not exist.' }), { status: 400 },
    ));
    const old = [process.env.BINANCE_TESTNET_API_KEY, process.env.BINANCE_TESTNET_API_SECRET, process.env.USD_IDR_RATE];
    process.env.BINANCE_TESTNET_API_KEY = 'kunci-uji';
    process.env.BINANCE_TESTNET_API_SECRET = 'rahasia-uji';
    process.env.USD_IDR_RATE = '16000';
    try {
      await runEngineTick(db, { userId: nobi.id, source: 'dashboard' });
      let order = db.prepare("SELECT status FROM orders WHERE idempotency_key='uji-2013-baru'").get() as { status: string };
      assert.equal(order.status, 'pending', 'order asli mungkin masih dikirim tick lain');
      db.prepare("UPDATE orders SET created_at=? WHERE idempotency_key='uji-2013-baru'")
        .run(new Date(Date.now() - 121_000).toISOString());
      await runEngineTick(db, { userId: nobi.id, source: 'dashboard' });
      order = db.prepare("SELECT status FROM orders WHERE idempotency_key='uji-2013-baru'").get() as { status: string };
      assert.equal(order.status, 'failed');
    } finally {
      restore();
      if (old[0] === undefined) delete process.env.BINANCE_TESTNET_API_KEY; else process.env.BINANCE_TESTNET_API_KEY = old[0];
      if (old[1] === undefined) delete process.env.BINANCE_TESTNET_API_SECRET; else process.env.BINANCE_TESTNET_API_SECRET = old[1];
      if (old[2] === undefined) delete process.env.USD_IDR_RATE; else process.env.USD_IDR_RATE = old[2];
    }
  });

  it('konflik snapshot sebelum Binance membatalkan order (persister false)', async () => {
    // Kontrak persister: engine memeriksa hasil persistSnapshotNow
    // sebelum executeOrder; false = tidak ada panggilan Binance.
    const { persistSnapshotNow } = await import('../src/server/store.js');
    const db = new DatabaseSync(':memory:');
    setSnapshotPersister(async () => false);
    try { assert.equal(await persistSnapshotNow(db), false); }
    finally { setSnapshotPersister(null); }
    assert.equal(await persistSnapshotNow(db), true);
  });
});
