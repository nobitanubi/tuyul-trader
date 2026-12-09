/**
 * Regresi production: pause bot menampilkan toast error
 * "Data berubah bersamaan. Coba lagi sebentar." karena tick engine
 * menyimpan snapshot duluan dan mutasi pengguna tidak diulang.
 * Sekarang mutasi pengguna diulang otomatis dari snapshot terbaru.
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

describe('mutasi bot tahan konflik snapshot', () => {
  it('pause: simpan pertama konflik -> diulang, sukses tanpa error ke user', async () => {
    const source = new DatabaseSync(':memory:');
    initDb(source);
    const now = new Date().toISOString();
    source
      .prepare(
        `INSERT INTO bots (id, user_id, pair, strategy, capital_idr, risk, status, created_at, updated_at)
         VALUES (1, 1, 'SOL/USDT', 'scalping', 500000, 'tinggi', 'aktif', ?, ?)`,
      )
      .run(now, now);
    const tokenHash = createHash('sha256').update('token-sesi-pause').digest('hex');
    source
      .prepare(
        'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, 1, ?, ?)',
      )
      .run(tokenHash, now, new Date(Date.now() + 3_600_000).toISOString());
    const snapshot = serializeDb(source);
    source.close();

    let loads = 0;
    let saves = 0;
    const saved: { data: Record<string, Record<string, unknown>[]> | null } = { data: null };
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const href = String(url);
      if (!href.startsWith(cfg.url)) {
        // Harga testnet untuk realtimeBot.
        return new Response(JSON.stringify({ price: '61.29' }), { status: 200 });
      }
      const method = init?.method ?? 'GET';
      if (method === 'GET') {
        loads++;
        return new Response(
          JSON.stringify([
            { data: snapshot, updated_at: `2026-12-10T00:00:0${loads}.000Z` },
          ]),
          { status: 200 },
        );
      }
      saves++;
      if (saves > 1) {
        saved.data = JSON.parse(String(init?.body)).data;
      }
      // Simpan pertama kalah race dari tick engine, kedua menang.
      return new Response(JSON.stringify(saves === 1 ? [] : [{ id: 1 }]), {
        status: 200,
      });
    }) as typeof fetch;

    const req = Readable.from([Buffer.from('{}')]) as never as Record<string, unknown>;
    req.method = 'POST';
    req.url = '/api/bots/1/pause';
    req.headers = {
      'content-type': 'application/json',
      cookie: 'tuyul_session=token-sesi-pause',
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
    await handleRequest(req as never, res as never);

    assert.equal(status, 200, payload);
    assert.equal(JSON.parse(payload).bot.status, 'jeda');
    assert.equal(saves, 2, 'pause diulang sekali setelah konflik');
    assert.ok(saved.data, 'snapshot hasil retry tersimpan');
    const bot = saved.data!.bots.find((b) => Number(b.id) === 1);
    assert.equal(bot?.status, 'jeda');
    const pauses = saved.data!.audit_log.filter((r) => r.action === 'bot.pause');
    assert.equal(pauses.length, 1, 'mutasi hanya tersimpan sekali, tidak dobel');
  });
});
