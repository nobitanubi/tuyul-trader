/**
 * Tes regresi audit aliran data:
 * - PATCH settings tidak menyimpan parsial saat validasi gagal;
 * - hapus bot berposisi terbuka ditolak 409, realized bot terhapus
 *   tetap masuk ekuitas;
 * - "profit hari ini" mengikuti Asia/Jakarta, bukan zona server;
 * - topup mengembalikan contributedIdr untuk sinkron UI;
 * - grafik bot tidak tergeser audit bot lain yang ramai;
 * - getPrice bersamaan simbol sama = satu fetch (tanpa cache basi).
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPrice } from '../src/shared/binance.js';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let baseUrl = '';
let server: ChildProcess | null = null;
let tempDir = '';
let dbPath = '';
let cookie = '';
let userId = 0;
let botId = 0;

async function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const probe = createServer();
    probe.once('error', rej);
    probe.listen(0, '127.0.0.1', () => {
      const a = probe.address();
      const port = typeof a === 'object' && a ? a.port : 0;
      probe.close(() => res(port));
    });
  });
}
async function api(path: string, init: RequestInit & { cookie?: string } = {}) {
  const { cookie: c, ...rest } = init;
  const res = await fetch(`${baseUrl}${path}`, {
    ...rest,
    headers: { 'content-type': 'application/json', ...(c ? { cookie: c } : {}) },
  });
  const text = await res.text();
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text }; }
  return { status: res.status, body, setCookie: res.headers.get('set-cookie') };
}
const post = (p: string, d: unknown) => api(p, { method: 'POST', body: JSON.stringify(d), cookie });
const patch = (p: string, d: unknown) => api(p, { method: 'PATCH', body: JSON.stringify(d), cookie });
const get = (p: string) => api(p, { cookie });

function dbExec(fn: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(dbPath);
  try { fn(db); } finally { db.close(); }
}

before(async () => {
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  tempDir = await mkdtemp(join(tmpdir(), 'tuyul-audit-test-'));
  dbPath = join(tempDir, 'tuyul-test.db');
  const env: NodeJS.ProcessEnv = {
    ...process.env, PORT: String(port), DB_PATH: dbPath,
    TUYUL_MASTER_KEY_FILE: join(tempDir, 'master.key'),
    USD_IDR_RATE: '16000',
    TZ: 'UTC', // zona server UTC: batas hari harus tetap Jakarta
  };
  delete env.BINANCE_TESTNET_API_KEY; delete env.BINANCE_TESTNET_API_SECRET;
  delete env.SUPABASE_URL; delete env.SUPABASE_SERVICE_ROLE_KEY;
  delete env.VERCEL; delete env.CRON_SECRET; delete env.TUYUL_MASTER_KEY;
  delete env.TUYUL_LOGIN_PASSWORD;
  server = spawn(process.execPath, ['--import', 'tsx', 'src/server/index.ts'], {
    cwd: projectRoot, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const r = await api('/api/health');
      if (r.status === 200 && r.body?.ok) break;
    } catch { /* belum siap */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  const reg = await api('/api/auth/register', {
    method: 'POST',
    body: JSON.stringify({ username: 'audituser', password: 'kata-sandi-audit-123', confirmPassword: 'kata-sandi-audit-123', acceptTerms: true }),
  });
  assert.equal(reg.status, 201);
  cookie = (reg.setCookie ?? '').split(';')[0];
  assert.ok(cookie);
  dbExec((db) => {
    const row = db.prepare("SELECT id FROM users WHERE username = 'audituser'").get() as { id: number };
    userId = row.id;
  });
  const bot = await post('/api/bots', { pair: 'BTC/USDT', strategy: 'scalping', capitalIdr: 1_000_000, risk: 'rendah' });
  assert.equal(bot.status, 201);
  botId = bot.body.bot.id;
});

after(async () => {
  server?.kill();
  await rm(tempDir, { recursive: true, force: true });
});

describe('audit aliran data', () => {
  it('PATCH settings invalid tidak menyimpan perubahan parsial', async () => {
    const beforeProfile = await get('/api/profile');
    const notifBefore = beforeProfile.body.settings.notifications;
    const res = await patch('/api/settings', { notifications: !notifBefore, maxRiskPct: 999 });
    assert.equal(res.status, 400);
    const afterProfile = await get('/api/profile');
    assert.equal(afterProfile.body.settings.notifications, notifBefore,
      'notifications tidak boleh berubah bila field lain invalid');
  });

  it('profit hari ini mengikuti Asia/Jakarta walau server UTC', async () => {
    const nowJakarta = new Date(Date.now() + 7 * 3_600_000);
    const jakartaMidnightUtc = Date.UTC(
      nowJakarta.getUTCFullYear(), nowJakarta.getUTCMonth(), nowJakarta.getUTCDate(),
    ) - 7 * 3_600_000;
    const today0030Wib = new Date(jakartaMidnightUtc + 30 * 60_000).toISOString();
    const yesterday2330Wib = new Date(jakartaMidnightUtc - 30 * 60_000).toISOString();
    dbExec((db) => {
      const ins = db.prepare(
        `INSERT INTO transactions (user_id, bot_id, pair, side, amount_idr, price_idr, created_at)
         VALUES (?, ?, 'BTC/USDT', 'SELL', ?, 1000, ?)`,
      );
      ins.run(userId, botId, 111_000, today0030Wib);
      ins.run(userId, botId, 222_000, yesterday2330Wib);
    });
    const dash = await get('/api/dashboard');
    assert.equal(dash.body.profitTodayIdr, 111_000);
  });

  it('topup mengembalikan contributedIdr sinkron', async () => {
    const res = await post('/api/topup', { amountIdr: 500_000 });
    assert.equal(res.status, 200);
    assert.equal(res.body.contributedIdr, 10_500_000);
    // Ekuitas = modal disetor + realized (111rb + 222rb), tanpa posisi.
    assert.equal(res.body.balanceIdr, 10_500_000 + 333_000);
  });

  it('hapus bot berposisi terbuka 409; realized bot terhapus tetap di ekuitas', async () => {
    dbExec((db) => {
      db.prepare(
        `INSERT INTO positions (bot_id, pair, side, quantity, entry_price, status, opened_at)
         VALUES (?, 'BTC/USDT', 'LONG', 0.01, 1000, 'open', ?)`,
      ).run(botId, new Date().toISOString());
    });
    const blocked = await api(`/api/bots/${botId}`, { method: 'DELETE', cookie });
    assert.equal(blocked.status, 409);
    dbExec((db) => {
      db.prepare("UPDATE positions SET status = 'closed', quantity = 0 WHERE bot_id = ?").run(botId);
    });
    const dashBefore = await get('/api/dashboard');
    const deleted = await api(`/api/bots/${botId}`, { method: 'DELETE', cookie });
    assert.equal(deleted.status, 200);
    const dashAfter = await get('/api/dashboard');
    assert.equal(dashAfter.body.user.balanceIdr, dashBefore.body.user.balanceIdr,
      'realized bot yang dihapus tidak boleh hilang dari ekuitas');
    assert.equal(dashAfter.body.totalProfitIdr, 333_000);
  });

  it('grafik bot tidak tergeser 600 audit bot lain', async () => {
    const bot = await post('/api/bots', { pair: 'ETH/USDT', strategy: 'dca', capitalIdr: 1_000_000, risk: 'sedang' });
    const chartBotId = bot.body.bot.id as number;
    const now = new Date().toISOString();
    dbExec((db) => {
      const ins = db.prepare(
        'INSERT INTO audit_log (user_id, action, detail, created_at) VALUES (?, ?, ?, ?)',
      );
      ins.run(userId, 'bot.decision', JSON.stringify({
        botId: chartBotId, pair: 'ETH/USDT', action: 'hold', price: 3000, reason: 'tes audit',
      }), now);
      for (let i = 0; i < 600; i++) {
        ins.run(userId, 'bot.decision', JSON.stringify({
          botId: 999_999, pair: 'BTC/USDT', action: 'hold', price: 1, reason: 'ramai',
        }), now);
      }
      // Detail non-JSON tidak boleh membuat query grafik gagal.
      ins.run(userId, 'buy', 'BUY ETH/USDT teks biasa', now);
    });
    const chart = await get(`/api/bots/${chartBotId}/activity-chart?live=1`);
    assert.equal(chart.status, 200);
    assert.ok(chart.body.events.some((e: any) => e.botId === chartBotId && e.detail === 'tes audit'));
    assert.ok(chart.body.events.every((e: any) => e.botId === chartBotId));
  });

  it('getPrice bersamaan simbol sama satu fetch; berikutnya fetch baru', async () => {
    const realFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return new Response(JSON.stringify({ price: '123.45' }), { status: 200 });
    }) as typeof fetch;
    try {
      const [a, b, c] = await Promise.all([
        getPrice('SOL/USDT'), getPrice('SOLUSDT'), getPrice('SOL/USDT'),
      ]);
      assert.equal(calls, 1);
      assert.equal(a.price, 123.45);
      assert.equal(b.price, 123.45);
      assert.equal(c.price, 123.45);
      await getPrice('SOL/USDT');
      assert.equal(calls, 2, 'tanpa cache basi: panggilan berikutnya fetch lagi');
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
