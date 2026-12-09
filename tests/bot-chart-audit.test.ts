/**
 * Tes grafik aksi per bot + sinkron modal + audit angka realtime:
 * endpoint activity-chart hanya aksi bot itu & ter-scope akun,
 * modal hasil PATCH sama persis di daftar bot/dashboard, profit
 * factor tanpa loss = null, totalTrades = transaksi tertutup,
 * alokasi modal total tepat 100,0.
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

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let baseUrl = '';
let server: ChildProcess | null = null;
let tempDir = '';
let dbPath = '';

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
  const { cookie, ...rest } = init;
  const res = await fetch(`${baseUrl}${path}`, {
    ...rest,
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
  });
  const text = await res.text();
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text }; }
  return { status: res.status, body, setCookie: res.headers.get('set-cookie') };
}
const post = (p: string, d: unknown, c?: string) => api(p, { method: 'POST', body: JSON.stringify(d), cookie: c });
const patch = (p: string, d: unknown, c?: string) => api(p, { method: 'PATCH', body: JSON.stringify(d), cookie: c });
const cookieOf = (r: { setCookie: string | null }) => {
  assert.ok(r.setCookie);
  return r.setCookie.split(';')[0];
};

let alice = '';
let bob = '';
let botA = 0;
let botB = 0;

before(async () => {
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  tempDir = await mkdtemp(join(tmpdir(), 'tuyul-chart-test-'));
  dbPath = join(tempDir, 'tuyul-test.db');
  const env: NodeJS.ProcessEnv = {
    ...process.env, PORT: String(port), DB_PATH: dbPath,
    TUYUL_MASTER_KEY_FILE: join(tempDir, 'master.key'),
    TUYUL_LOGIN_PASSWORD: 'kata-sandi-legacy-tes-123',
    USD_IDR_RATE: '16000',
  };
  delete env.BINANCE_TESTNET_API_KEY; delete env.BINANCE_TESTNET_API_SECRET;
  delete env.SUPABASE_URL; delete env.SUPABASE_SERVICE_ROLE_KEY;
  delete env.VERCEL; delete env.CRON_SECRET; delete env.TUYUL_MASTER_KEY;
  server = spawn(process.execPath, ['--import', 'tsx', 'src/server/index.ts'], {
    cwd: projectRoot, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const r = await api('/api/health');
      if (r.status === 200 && r.body?.ok) return;
    } catch { /* belum siap */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('server tidak siap');
});
after(async () => {
  if (server && server.exitCode === null) {
    server.kill('SIGTERM');
    await Promise.race([
      new Promise((r) => server!.once('exit', r)),
      new Promise((r) => setTimeout(r, 5_000)),
    ]);
    if (server.exitCode === null) server.kill('SIGKILL');
  }
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
});

describe('grafik aksi per bot + sinkron modal + audit angka', () => {
  it('dua bot, pause satu: grafik hanya aksi bot itu, akun lain 404', async () => {
    alice = cookieOf(await post('/api/auth/register', {
      username: 'alice', password: 'kata-sandi-alice-123', confirmPassword: 'kata-sandi-alice-123',
      acceptTerms: true,
    }));
    bob = cookieOf(await post('/api/auth/register', {
      username: 'bob', password: 'kata-sandi-bob-123', confirmPassword: 'kata-sandi-bob-123',
      acceptTerms: true,
    }));
    botA = (await post('/api/bots', { pair: 'BTC/USDT', strategy: 'scalping', capitalIdr: 1_000_000, risk: 'sedang' }, alice)).body.bot.id;
    botB = (await post('/api/bots', { pair: 'ETH/USDT', strategy: 'grid', capitalIdr: 2_000_000, risk: 'rendah' }, alice)).body.bot.id;
    await post(`/api/bots/${botA}/pause`, {}, alice);
    await post(`/api/bots/${botB}/emergency-stop`, {}, alice);

    const chartA = await api(`/api/bots/${botA}/activity-chart`, { cookie: alice });
    assert.equal(chartA.status, 200, JSON.stringify(chartA.body));
    assert.equal(chartA.body.bot.id, botA);
    assert.ok(Array.isArray(chartA.body.points));
    assert.ok(Array.isArray(chartA.body.candles), 'riwayat klines untuk grafik');
    assert.ok('changePct' in chartA.body && 'windowMinutes' in chartA.body);
    const liveA = await api(`/api/bots/${botA}/activity-chart?live=1`, { cookie: alice });
    assert.equal(liveA.status, 200);
    assert.deepEqual(liveA.body.candles, [], 'polling live ringan tanpa klines ulang');
    assert.ok(liveA.body.events.every((e: any) => e.botId === botA));
    assert.ok(chartA.body.events.length > 0);
    assert.ok(chartA.body.events.every((e: any) => e.botId === botA), 'grafik A hanya aksi bot A');
    assert.ok(chartA.body.events.some((e: any) => e.action === 'bot.pause'));

    const chartB = await api(`/api/bots/${botB}/activity-chart`, { cookie: alice });
    assert.ok(chartB.body.events.every((e: any) => e.botId === botB));
    assert.ok(chartB.body.events.some((e: any) => e.action === 'bot.emergency_stop'));
    assert.ok(!chartB.body.events.some((e: any) => e.action === 'bot.pause'));

    // Paginasi akordeon aksi: halaman/per halaman/total konsisten.
    const page1 = await api(`/api/bots/${botA}/activity-chart?live=1&actionsPage=1&actionsPerPage=5`, { cookie: alice });
    assert.equal(page1.status, 200);
    assert.equal(page1.body.actionsPerPage, 5);
    assert.equal(page1.body.actionsPage, 1);
    assert.ok(page1.body.actionsTotal >= page1.body.actions.length);
    assert.equal(page1.body.actionsTotalPages, Math.max(1, Math.ceil(page1.body.actionsTotal / 5)));
    assert.ok(page1.body.actions.every((e: any) => e.botId === botA));
    const pageFar = await api(`/api/bots/${botA}/activity-chart?live=1&actionsPage=999&actionsPerPage=10`, { cookie: alice });
    assert.equal(pageFar.body.actionsPage, pageFar.body.actionsTotalPages, 'halaman di-clamp');

    const foreign = await api(`/api/bots/${botA}/activity-chart`, { cookie: bob });
    assert.equal(foreign.status, 404);
    const anon = await api(`/api/bots/${botA}/activity-chart`);
    assert.equal(anon.status, 401);
  });

  it('modal PATCH sinkron persis di respons, daftar bot, dashboard', async () => {
    const patched = await patch(`/api/bots/${botA}`, { capitalIdr: 1_234_567 }, alice);
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    assert.equal(patched.body.bot.capitalIdr, 1_234_567);
    const bots = await api('/api/bots', { cookie: alice });
    assert.equal(bots.body.bots.find((b: any) => b.id === botA).capitalIdr, 1_234_567);
    const dash = await api('/api/dashboard', { cookie: alice });
    assert.equal(dash.body.bots.find((b: any) => b.id === botA).capitalIdr, 1_234_567);
    // Alokasi dari modal tersimpan: total tepat 100,0
    const analytics = await api('/api/analytics?period=7d', { cookie: alice });
    const totalAlloc = analytics.body.allocation.reduce((s: number, a: any) => s + a.pct, 0);
    assert.equal(Math.round(totalAlloc * 10) / 10, 100);
  });

  it('audit angka: profitFactor null tanpa loss, totalTrades tertutup saja', async () => {
    const db = new DatabaseSync(dbPath);
    const user = db.prepare("SELECT id FROM users WHERE username = 'alice'").get() as { id: number };
    const now = new Date().toISOString();
    const ins = db.prepare(
      'INSERT INTO transactions (user_id, bot_id, pair, side, amount_idr, price_idr, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    ins.run(user.id, botA, 'BTC/USDT', 'BUY', -500_000, 1_600_000_000, now);
    ins.run(user.id, botA, 'BTC/USDT', 'SELL', 50_000, 1_700_000_000, now);
    db.close();

    const analytics = await api('/api/analytics?period=7d', { cookie: alice });
    assert.equal(analytics.body.totalProfitIdr, 50_000);
    assert.equal(analytics.body.totalTrades, 1, 'BUY bukan trade tertutup');
    assert.equal(analytics.body.winRate, 100);
    assert.equal(analytics.body.profitFactor, null, 'tanpa loss tidak boleh angka karangan');
    // Basis persen = modal disetor Rp10.000.000
    assert.equal(analytics.body.totalProfitPct, 0.5);

    const dash = await api('/api/dashboard', { cookie: alice });
    assert.equal(dash.body.user.balanceIdr, 10_050_000, 'ekuitas = modal + profit terealisasi');
    assert.equal(dash.body.totalProfitIdr, 50_000);
    assert.equal(dash.body.activeBots, 0, 'bot jeda + stop darurat bukan aktif');
  });
});
