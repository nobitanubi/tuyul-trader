/**
 * Tes: stop darurat per bot dihormati engine, migrasi bersih dummy
 * akun nobi (akun/kredensial/settings/sesi dipertahankan, idempoten),
 * dan harga pasar realtime tanpa mock.
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { initDb } from '../src/server/index.js';
import { runEngineTick } from '../src/server/engine.js';
import { serializeDb } from '../src/server/store.js';
import { sessionAccount, verifyLogin } from '../src/server/auth.js';
import { testnetCredentialStatus } from '../src/shared/credentials.js';
import { clearPriceCachesForTest, getKlines, getPrice } from '../src/shared/binance.js';

const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
  delete process.env.TUYUL_LOGIN_PASSWORD;
});

function insertBot(db: DatabaseSync, userId: number, emergencyStopped: number): number {
  const r = db
    .prepare(
      `INSERT INTO bots (user_id, pair, strategy, capital_idr, risk, status, emergency_stopped, created_at, updated_at)
       VALUES (?, 'BTC/USDT', 'scalping', 1000000, 'rendah', 'aktif', ?, ?, ?)`,
    )
    .run(userId, emergencyStopped, new Date().toISOString(), new Date().toISOString());
  return Number(r.lastInsertRowid);
}

describe('engine + harga realtime', () => {
  it('fetch harga gagal -> unavailable/null, engine tidak trading', async () => {
    globalThis.fetch = (async () => {
      throw new Error('jaringan putus (tes)');
    }) as typeof fetch;
    const price = await getPrice('BTC/USDT');
    assert.equal(price.source, 'unavailable');
    assert.equal(price.price, null);

    delete process.env.TUYUL_LOGIN_PASSWORD;
    const db = new DatabaseSync(':memory:');
    initDb(db);
    const botId = insertBot(db, 1, 0);
    const summary = await runEngineTick(db, { userId: 1 });
    assert.equal(summary.botsChecked, 1);
    assert.equal(summary.orders, 0);
    const orders = db.prepare('SELECT COUNT(*) AS c FROM orders WHERE bot_id = ?').get(botId) as { c: number };
    assert.equal(orders.c, 0, 'tanpa harga realtime tidak boleh ada order');
    const auditRow = db
      .prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'price_unavailable'")
      .get() as { c: number };
    assert.equal(auditRow.c, 1);
    db.close();
  });

  it('klines testnet terparse; fetch gagal -> candles kosong unavailable', async () => {
    globalThis.fetch = (async (url: string) => {
      assert.match(String(url), /\/api\/v3\/klines\?symbol=BTCUSDT&interval=1m&limit=60/);
      return new Response(JSON.stringify([
        [1700000000000, '100', '110', '90', '105', '1'],
        [1700000060000, '105', '115', '95', '112', '1'],
        ['rusak'],
      ]), { status: 200 });
    }) as typeof fetch;
    const ok = await getKlines('BTC/USDT', '1m', 60, 1700000120000);
    assert.equal(ok.source, 'binance-testnet');
    assert.equal(ok.candles.length, 2);
    assert.equal(ok.candles[1].close, 112);
    assert.equal(ok.candles[0].ts, new Date(1700000000000).toISOString());

    globalThis.fetch = (async () => { throw new Error('putus'); }) as typeof fetch;
    const gagal = await getKlines('ETH/USDT', '1m', 60, 1700000120000);
    assert.equal(gagal.source, 'unavailable');
    assert.deepEqual(gagal.candles, []);
  });

  it('engine melewati bot stop darurat walau status aktif di DB', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ price: '100000' }), { status: 200 })) as typeof fetch;
    clearPriceCachesForTest(); // negative cache kegagalan harga tahap 5
    const ok = await getPrice('BTC/USDT');
    assert.equal(ok.source, 'binance-testnet');
    assert.equal(ok.price, 100000);

    delete process.env.TUYUL_LOGIN_PASSWORD;
    const db = new DatabaseSync(':memory:');
    initDb(db);
    const stoppedId = insertBot(db, 1, 1);
    const normalId = insertBot(db, 1, 0);
    const summary = await runEngineTick(db, { userId: 1 });
    assert.equal(summary.botsChecked, 1, 'hanya bot normal yang dicek');
    const stoppedOrders = db
      .prepare('SELECT COUNT(*) AS c FROM orders WHERE bot_id = ?')
      .get(stoppedId) as { c: number };
    assert.equal(stoppedOrders.c, 0);
    assert.ok(normalId !== stoppedId);
    db.close();
  });
});

describe('migrasi bersih dummy akun nobi', () => {
  it('hapus dummy, pertahankan akun/hash/sesi/settings/kredensial; idempoten', () => {
    process.env.TUYUL_LOGIN_PASSWORD = 'kata-sandi-tes-bersih-123';
    const source = new DatabaseSync(':memory:');
    initDb(source);
    const now = new Date().toISOString();
    // Keadaan lama ber-dummy.
    source.prepare('UPDATE users SET balance_idr = 25420000 WHERE id = 1').run();
    const botId = insertBot(source, 1, 0);
    source
      .prepare('UPDATE bots SET pnl_idr = 412500, pnl_pct = 8.25, win_rate = 68 WHERE id = ?')
      .run(botId);
    source
      .prepare(
        "INSERT INTO transactions (user_id, bot_id, pair, side, amount_idr, price_idr, created_at) VALUES (1, ?, 'BTC/USDT', 'SELL', 340000, 1000, ?)",
      )
      .run(botId, now);
    source
      .prepare(
        "INSERT INTO positions (bot_id, pair, side, quantity, entry_price, status, opened_at) VALUES (?, 'BTC/USDT', 'LONG', 0.1, 1000, 'open', ?)",
      )
      .run(botId, now);
    source
      .prepare(
        "INSERT INTO orders (bot_id, pair, side, quantity, price, status, source, idempotency_key, created_at) VALUES (?, 'BTC/USDT', 'BUY', 0.1, 1000, 'filled', 'paper', 'dummy-1', ?)",
      )
      .run(botId, now);
    source
      .prepare("UPDATE settings SET value = 'true' WHERE user_id = 1 AND key = 'killSwitch'")
      .run();
    source
      .prepare("UPDATE settings SET value = 'false' WHERE user_id = 1 AND key = 'notifications'")
      .run();
    source
      .prepare(
        `INSERT INTO exchange_credentials (user_id, environment, api_key_enc, secret_enc, api_key_last4, created_at, updated_at)
         VALUES (1, 'testnet', 'terenkripsi-palsu', 'terenkripsi-palsu', 'WXYZ', ?, ?)`,
      )
      .run(now, now);
    const tokenHash = createHash('sha256').update('token-sesi-tes-bersih').digest('hex');
    source
      .prepare(
        'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, 1, ?, ?)',
      )
      .run(tokenHash, now, new Date(Date.now() + 3_600_000).toISOString());

    const snapshot = serializeDb(source) as Record<string, Record<string, unknown>[]>;
    source.close();
    // Snapshot lama: belum ada penanda bersih dummy.
    snapshot.settings = snapshot.settings.filter((r) => r.key !== 'dummyCleanedV1');

    const target = new DatabaseSync(':memory:');
    initDb(target, snapshot);

    const user = target
      .prepare('SELECT username, balance_idr FROM users WHERE id = 1')
      .get() as { username: string; balance_idr: number };
    assert.equal(user.username, 'nobi');
    assert.equal(user.balance_idr, 10_000_000, 'modal simulasi direset');
    for (const table of ['bots', 'transactions', 'positions', 'orders']) {
      const row = target.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number };
      assert.equal(row.c, 0, `${table} dummy harus bersih`);
    }
    // Yang dipertahankan:
    assert.equal(verifyLogin(target, 'nobi', 'kata-sandi-tes-bersih-123')?.id, 1);
    assert.equal(sessionAccount(target, 'tuyul_session=token-sesi-tes-bersih')?.account.id, 1);
    assert.equal(testnetCredentialStatus(target, 1).apiKeyLast4, 'WXYZ');
    const kill = target
      .prepare("SELECT value FROM settings WHERE user_id = 1 AND key = 'killSwitch'")
      .get() as { value: string };
    assert.equal(kill.value, 'true', 'kill switch global dipertahankan');
    const notif = target
      .prepare("SELECT value FROM settings WHERE user_id = 1 AND key = 'notifications'")
      .get() as { value: string };
    assert.equal(notif.value, 'false');

    // Idempoten: data nyata setelah bersih tidak dihapus migrasi lagi.
    const realBotId = insertBot(target, 1, 0);
    initDb(target);
    const bots = target.prepare('SELECT COUNT(*) AS c FROM bots').get() as { c: number };
    assert.equal(bots.c, 1);
    assert.ok(realBotId > 0);
    target.close();
  });
});
