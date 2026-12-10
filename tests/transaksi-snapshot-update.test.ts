/**
 * Audit Riwayat Transaksi tidak terupdate (mode deploy/snapshot):
 * GET pertama mengisi cache instance hangat, lalu transaksi baru
 * tersimpan di snapshot (versi updated_at berubah, mis. hasil tick
 * engine di instance lain). GET polling berikutnya wajib membaca
 * snapshot baru — bukan menyajikan cache lama.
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

before(() => {
  process.env.TUYUL_LOGIN_PASSWORD = 'kata-sandi-awal-123';
  process.env.SUPABASE_URL = cfg.url;
  process.env.SUPABASE_SERVICE_ROLE_KEY = cfg.serviceRoleKey;
});
after(() => {
  globalThis.fetch = realFetch;
  delete process.env.TUYUL_LOGIN_PASSWORD;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
});

async function getTransactions(): Promise<{ status: number; body: any }> {
  const req = Readable.from([]) as never as Record<string, unknown>;
  req.method = 'GET';
  req.url = '/api/transactions?filter=all';
  req.headers = { cookie: 'tuyul_session=token-sesi-tx' };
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
  await handleRequest(req as never, res as never);
  return { status, body: JSON.parse(payload) };
}

describe('snapshot: transaksi baru terbaca polling berikutnya', () => {
  it('cache instance tidak menahan data lama setelah versi berubah', async () => {
    const source = new DatabaseSync(':memory:');
    initDb(source);
    const now = new Date().toISOString();
    const tokenHash = createHash('sha256').update('token-sesi-tx').digest('hex');
    source
      .prepare(
        'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, 1, ?, ?)',
      )
      .run(tokenHash, now, new Date(Date.now() + 3_600_000).toISOString());
    const row: { data: any; updated_at: string } = {
      data: serializeDb(source),
      updated_at: '2026-12-10T00:00:01.000Z',
    };
    source.close();

    globalThis.fetch = (async (url: string) => {
      const href = String(url);
      assert.ok(href.startsWith(cfg.url), href);
      // select=updated_at saja = cek versi cache; selain itu snapshot penuh.
      const versionOnly = href.includes('select=updated_at');
      return new Response(
        JSON.stringify([
          versionOnly ? { updated_at: row.updated_at } : row,
        ]),
        { status: 200 },
      );
    }) as typeof fetch;

    const first = await getTransactions();
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.summary.count, 0);
    assert.deepEqual(first.body.items, []);

    // Tick di instance lain menyimpan transaksi baru + versi baru.
    row.data = {
      ...row.data,
      transactions: [
        ...(row.data.transactions ?? []),
        {
          id: 99, user_id: 1, bot_id: null, pair: 'ETH/USDT', side: 'SELL',
          amount_idr: 7777, price_idr: 50000000, created_at: now,
          quantity: null, fee_idr: null, notional_idr: null,
          reference_price_idr: null, execution_cost_idr: null,
          source: 'paper', order_status: null,
        },
      ],
    };
    row.updated_at = '2026-12-10T00:00:02.000Z';

    const second = await getTransactions();
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.equal(second.body.summary.count, 1, 'ringkasan ikut naik');
    assert.equal(second.body.items[0].id, 99);
    assert.equal(second.body.items[0].amountIdr, 7777);
  });
});
