/**
 * Regresi: tick engine berjalan bersamaan dengan polling GET di
 * instance serverless yang sama. Keduanya tidak boleh berbagi DB
 * in-memory global: fill tick (posisi + transaksi + audit) harus
 * tersimpan ke snapshot dan terbaca polling berikutnya.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { handleRequest, initDb } from '../src/server/index.js';
import { serializeDb } from '../src/server/store.js';

const cfg = { url: 'https://contoh.supabase.co', serviceRoleKey: 'kunci-palsu' };
const realFetch = globalThis.fetch;
const oldRate = process.env.USD_IDR_RATE;

before(() => {
  process.env.TUYUL_LOGIN_PASSWORD = 'kata-sandi-awal-123';
  process.env.SUPABASE_URL = cfg.url;
  process.env.SUPABASE_SERVICE_ROLE_KEY = cfg.serviceRoleKey;
  process.env.USD_IDR_RATE = '16000';
  delete process.env.BINANCE_TESTNET_API_KEY;
  delete process.env.BINANCE_TESTNET_API_SECRET;
});
after(() => {
  globalThis.fetch = realFetch;
  delete process.env.TUYUL_LOGIN_PASSWORD;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (oldRate === undefined) delete process.env.USD_IDR_RATE;
  else process.env.USD_IDR_RATE = oldRate;
});

function request(method: string, url: string, body?: string) {
  const req = Readable.from(body ? [Buffer.from(body)] : []) as never as Record<string, unknown>;
  req.method = method;
  req.url = url;
  req.headers = {
    'content-type': 'application/json',
    cookie: 'tuyul_session=token-sesi-konkurensi',
  };
  let status = 0;
  let payload = '';
  const res = {
    headersSent: false,
    setHeader() {},
    writeHead(code: number) {
      status = code;
      this.headersSent = true;
    },
    end(chunk?: string) {
      if (chunk) payload += chunk;
    },
  };
  return handleRequest(req as never, res as never).then(() => ({
    status,
    body: payload ? JSON.parse(payload) : null,
  }));
}

describe('tick bersamaan polling tidak menghilangkan transaksi', () => {
  it('posisi hasil tick punya baris riwayat dan muncul di polling berikutnya', async () => {
    const source = new DatabaseSync(':memory:');
    initDb(source);
    const now = new Date().toISOString();
    source.prepare(
      `INSERT INTO bots (id, user_id, environment, pair, strategy, capital_idr, risk, status,
         take_profit_pct, stop_loss_pct, created_at, updated_at)
       VALUES (1, 1, 'testnet', 'ETH/USDT', 'dca', 500000, 'sedang', 'aktif', 10, 8, ?, ?)`,
    ).run(now, now);
    source.prepare(
      `INSERT INTO engine_state (bot_id, history_json, realized_pnl_idr, tick_count,
         last_trade_tick, peak_pnl_pct, position_level, partial_tp_done, last_dca_at, updated_at)
       VALUES (1, ?, 0, 10, -100, 0, 0, 0, NULL, ?)`,
    ).run(JSON.stringify(Array(20).fill(100)), now);
    const tokenHash = createHash('sha256').update('token-sesi-konkurensi').digest('hex');
    source.prepare(
      'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, 1, ?, ?)',
    ).run(tokenHash, now, new Date(Date.now() + 3_600_000).toISOString());
    const row: { data: any; updated_at: string } = {
      data: serializeDb(source),
      updated_at: '2026-12-10T09:00:00.000Z',
    };
    source.close();

    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const href = String(url);
      if (!href.startsWith(cfg.url)) {
        // Harga testnet tick dibuat lambat agar polling GET benar-benar
        // menyela di tengah tick (seperti dashboard + riwayat bersamaan).
        await new Promise((r) => setTimeout(r, 80));
        return new Response(JSON.stringify({ price: '100' }), { status: 200 });
      }
      if (href.includes('/tuyul_images')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      const method = init?.method ?? 'GET';
      if (method === 'GET') {
        const versionOnly = href.includes('select=updated_at') && !href.includes('select=data');
        return new Response(
          JSON.stringify([versionOnly ? { updated_at: row.updated_at } : row]),
          { status: 200 },
        );
      }
      if (method === 'PATCH') {
        const expected = new URL(href).searchParams.get('updated_at')?.replace(/^eq\./, '');
        if (expected !== row.updated_at) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        const body = JSON.parse(String(init?.body));
        row.data = body.data;
        row.updated_at = body.updated_at;
        return new Response(JSON.stringify([{ updated_at: row.updated_at }]), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    }) as typeof fetch;

    const tickPromise = request('POST', '/api/engine/tick', '{}');
    await new Promise((r) => setTimeout(r, 20));
    const during = await request('GET', '/api/transactions?filter=all');
    const tick = await tickPromise;

    assert.equal(during.status, 200, JSON.stringify(during.body));
    assert.equal(tick.status, 200, JSON.stringify(tick.body));
    assert.equal(tick.body.orders, 1, JSON.stringify(tick.body));

    const savedTx = (row.data.transactions ?? []).filter((t: any) => t.bot_id === 1);
    const savedPosition = (row.data.positions ?? []).find(
      (p: any) => p.bot_id === 1 && p.status === 'open' && p.quantity > 0,
    );
    assert.ok(savedPosition, 'posisi terbuka tersimpan di snapshot');
    assert.equal(savedTx.length, 1, 'transaksi pembuka posisi tersimpan di snapshot');
    assert.equal(savedTx[0].side, 'BUY');
    assert.equal(savedTx[0].pair, 'ETH/USDT');

    const afterPoll = await request('GET', '/api/transactions?filter=all');
    assert.equal(afterPoll.status, 200, JSON.stringify(afterPoll.body));
    assert.equal(afterPoll.body.summary.count, 1);
    assert.equal(afterPoll.body.items[0].side, 'BUY');
    assert.equal(afterPoll.body.items[0].pair, 'ETH/USDT');
  });
});
