import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { manualCloseBotPosition, runEngineTick } from '../src/server/engine.js';
import { initDb } from '../src/server/index.js';

const ENV_KEYS = ['BINANCE_TESTNET_API_KEY', 'BINANCE_TESTNET_API_SECRET', 'USD_IDR_RATE'] as const;

function setup(pair: string, status = 'aktif') {
  const db = new DatabaseSync(':memory:');
  initDb(db);
  const user = db.prepare("SELECT id FROM users WHERE username='nobi'").get() as { id: number };
  db.prepare(
    `INSERT INTO settings (user_id, key, value) VALUES (?, 'killSwitch', 'true')
     ON CONFLICT(user_id, key) DO UPDATE SET value='true'`,
  ).run(user.id);
  const now = new Date().toISOString();
  const bot = db.prepare(
    `INSERT INTO bots (user_id, environment, pair, strategy, capital_idr, risk, status, take_profit_pct, stop_loss_pct, created_at, updated_at)
     VALUES (?, 'testnet', ?, 'scalping', 1000000, 'sedang', ?, 0.6, 0.3, ?, ?)`,
  ).run(user.id, pair, status, now, now);
  return { db, userId: user.id, botId: Number(bot.lastInsertRowid) };
}

async function withEnv(fetchImpl: typeof fetch, credentials: boolean, run: () => Promise<void>) {
  const oldFetch = globalThis.fetch;
  const oldEnv = ENV_KEYS.map((key) => process.env[key]);
  globalThis.fetch = fetchImpl;
  process.env.USD_IDR_RATE = '16000';
  if (credentials) {
    process.env.BINANCE_TESTNET_API_KEY = 'kunci-uji';
    process.env.BINANCE_TESTNET_API_SECRET = 'rahasia-uji';
  } else {
    delete process.env.BINANCE_TESTNET_API_KEY;
    delete process.env.BINANCE_TESTNET_API_SECRET;
  }
  try {
    await run();
  } finally {
    globalThis.fetch = oldFetch;
    ENV_KEYS.forEach((key, index) => {
      const value = oldEnv[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  }
}

describe('kill switch global: klaim modal sesuai perilaku engine', () => {
  it('tanpa pending: tick tidak membuka posisi, tidak menjalankan exit TP, posisi/status tetap', async () => {
    const { db, userId, botId } = setup('ETH/USDT');
    const now = new Date().toISOString();
    // Entry Rp1,6 jt; harga mock 110 USDT = Rp1,76 jt (+10%), jauh di atas TP 0,6%.
    db.prepare(
      `INSERT INTO positions (bot_id, pair, side, quantity, entry_price, status, opened_at)
       VALUES (?, 'ETH/USDT', 'LONG', 0.1, 1600000, 'open', ?)`,
    ).run(botId, now);
    let fetches = 0;
    await withEnv((async () => {
      fetches += 1;
      return new Response(JSON.stringify({ price: '110' }), { status: 200 });
    }) as typeof fetch, false, async () => {
      const summary = await runEngineTick(db, { userId, source: 'dashboard' });
      assert.equal(summary.killSwitch, true);
      assert.equal(summary.botsChecked, 0);
      assert.equal(summary.orders, 0);
    });
    assert.equal(fetches, 0, 'bot tanpa pending bahkan tidak dipilih tick');
    assert.deepEqual(
      { ...db.prepare('SELECT quantity, status FROM positions WHERE bot_id=?').get(botId) as object },
      { quantity: 0.1, status: 'open' },
    );
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM orders WHERE bot_id=?').get(botId) as { c: number }).c, 0);
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM transactions WHERE bot_id=?').get(botId) as { c: number }).c, 0);
    assert.deepEqual(
      { ...db.prepare('SELECT status, emergency_stopped FROM bots WHERE id=?').get(botId) as object },
      { status: 'aktif', emergency_stopped: 0 },
    );
    db.close();
  });

  it('pending/unknown yang sudah terkirim tetap direkonsiliasi dan fill dapat membuka posisi, tanpa POST baru', async () => {
    const { db, userId, botId } = setup('SOL/USDT');
    const intent = {
      side: 'BUY', direction: 'long', isOpen: true, requestedQty: 0.1,
      orderAmountIdr: 160000, referencePriceIdr: 1600000, referencePriceUsdt: 100,
      rate: 16000, txSide: 'BUY', strategy: 'scalping', closeOnTarget: false,
      stopLossTriggered: false,
    };
    db.prepare(
      `INSERT INTO orders (bot_id, pair, side, quantity, price, status, source, idempotency_key, created_at, requested_quantity, client_order_id, intent_json)
       VALUES (?, 'SOL/USDT', 'BUY', 0, 100, 'unknown', 'testnet', 'kill-pending-1', ?, 0.1, 'tt-kill-pending', ?)`,
    ).run(botId, new Date().toISOString(), JSON.stringify(intent));
    let posts = 0;
    let queries = 0;
    await withEnv((async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/ticker/price')) {
        return new Response(JSON.stringify({ price: '100' }), { status: 200 });
      }
      if (init?.method === 'POST') posts += 1;
      else queries += 1;
      return new Response(JSON.stringify({
        orderId: 99, status: 'FILLED', executedQty: '0.1', cummulativeQuoteQty: '10',
      }), { status: 200 });
    }) as typeof fetch, true, async () => {
      const summary = await runEngineTick(db, { userId, source: 'worker' });
      assert.equal(summary.orders, 1);
    });
    assert.equal(posts, 0);
    assert.equal(queries, 1);
    assert.deepEqual(
      { ...db.prepare("SELECT quantity, status FROM positions WHERE bot_id=?").get(botId) as object },
      { quantity: 0.1, status: 'open' },
    );
    assert.equal((db.prepare("SELECT status FROM bots WHERE id=?").get(botId) as { status: string }).status, 'aktif');
    db.close();
  });

  it('tahap5: rekonsiliasi jalan sebelum gate harga; query jaringan gagal = tetap unknown', async () => {
    const { db, userId, botId } = setup('XRP/USDT');
    const intent = {
      side: 'BUY', direction: 'long', isOpen: true, requestedQty: 10,
      orderAmountIdr: 160000, referencePriceIdr: 16000, referencePriceUsdt: 1,
      rate: 16000, txSide: 'BUY', strategy: 'scalping', closeOnTarget: false,
      stopLossTriggered: false,
    };
    db.prepare(
      `INSERT INTO orders (bot_id, pair, side, quantity, price, status, source, idempotency_key, created_at, requested_quantity, client_order_id, intent_json)
       VALUES (?, 'XRP/USDT', 'BUY', 0, 1, 'unknown', 'testnet', 'kill-pending-no-price', ?, 10, 'tt-kill-no-price', ?)`,
    ).run(botId, new Date().toISOString(), JSON.stringify(intent));
    let queries = 0;
    await withEnv((async (input: string | URL | Request) => {
      if (String(input).includes('origClientOrderId')) queries += 1;
      throw new Error('jaringan putus');
    }) as typeof fetch, true, async () => {
      const summary = await runEngineTick(db, { userId, source: 'cron' });
      assert.equal(summary.orders, 0);
    });
    assert.equal(queries, 1, 'query rekonsiliasi tidak butuh harga/kurs');
    assert.equal(
      (db.prepare("SELECT status FROM orders WHERE idempotency_key='kill-pending-no-price'").get() as { status: string }).status,
      'unknown',
    );
    db.close();
  });

  it('tutup manual tetap tersedia saat stop global aktif', async () => {
    const { db, userId, botId } = setup('ADA/USDT');
    db.prepare(
      `INSERT INTO positions (bot_id, pair, side, quantity, entry_price, status, opened_at)
       VALUES (?, 'ADA/USDT', 'LONG', 2, 1600000, 'open', ?)`,
    ).run(botId, new Date().toISOString());
    await withEnv((async () =>
      new Response(JSON.stringify({ price: '110' }), { status: 200 })) as typeof fetch,
    false, async () => {
      const { closedPosition } = await manualCloseBotPosition(db, botId, userId, 50);
      assert.equal(closedPosition.quantity, 1);
      assert.equal(closedPosition.remainingQuantity, 1);
    });
    assert.deepEqual(
      { ...db.prepare('SELECT quantity, status FROM positions WHERE bot_id=?').get(botId) as object },
      { quantity: 1, status: 'open' },
    );
    assert.equal(
      (db.prepare("SELECT value FROM settings WHERE user_id=? AND key='killSwitch'").get(userId) as { value: string }).value,
      'true',
    );
    db.close();
  });
});
