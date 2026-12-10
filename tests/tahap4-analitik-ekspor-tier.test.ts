/**
 * Tes tahap 4: label Profit/Loss, analitik lanjutan/ekspor/tanggal,
 * UX bot (bulk), tier nyata + admin terbatas tanpa pembayaran.
 * Live tetap terkunci.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { advancedAnalytics, csvEscape, equityCurve } from '../src/server/analytics.js';
import { accountTier, isAdminUsername, normalizeLegacyTiers } from '../src/server/auth.js';
import { initDb } from '../src/server/index.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
import { base32Decode, totpCodeAt } from '../src/server/auth.js';
const PW = 'kata-sandi-tahap4-tes-123';

describe('unit analitik tahap 4', () => {
  it('expectancy/rata win-loss/holding FIFO/per strategi-bot/distribusi', () => {
    const txs = [
      { id: 1, bot_id: 1, pair: 'BTC/USDT', side: 'BUY', amount_idr: -1_000_000, created_at: '2026-12-01T00:00:00.000Z', quantity: 2 },
      { id: 2, bot_id: 1, pair: 'BTC/USDT', side: 'SELL', amount_idr: 120_000, created_at: '2026-12-01T02:00:00.000Z', quantity: 1 },
      { id: 3, bot_id: 1, pair: 'BTC/USDT', side: 'STOP_LOSS', amount_idr: -20_000, created_at: '2026-12-01T03:00:00.000Z', quantity: 1 },
      { id: 4, bot_id: 2, pair: 'ETH/USDT', side: 'COVER', amount_idr: 10_000, created_at: '2026-12-01T04:00:00.000Z', quantity: 1 },
    ];
    const out = advancedAnalytics(txs, txs, [
      { id: 1, pair: 'BTC/USDT', strategy: 'scalping' },
      { id: 2, pair: 'ETH/USDT', strategy: 'grid' },
    ]);
    assert.equal(out.expectancyIdr, Math.round(110_000 / 3));
    assert.equal(out.averageWinIdr, 65_000);
    assert.equal(out.averageLossIdr, -20_000);
    assert.equal(out.holding.matchedCloses, 2);
    assert.equal(out.holding.unmatchedCloses, 1);
    assert.equal(out.holding.averageMinutes, 150);
    assert.equal(out.byStrategy.find((r) => r.key === 'scalping')?.profitIdr, 100_000);
    assert.equal(out.byBot.length, 2);
    assert.equal(out.distribution.reduce((s, r) => s + r.count, 0), 3);
  });

  it('kurva ekuitas memisahkan topup dan unrealized hanya titik akhir', () => {
    const curve = equityCurve({
      allTxs: [{ id: 1, bot_id: 1, pair: 'BTC/USDT', side: 'SELL', amount_idr: 50_000, created_at: '2026-12-02T00:00:00.000Z' }],
      contributedIdr: 10_500_000,
      topups: [{ amountIdr: 500_000, createdAt: '2026-12-03T00:00:00.000Z' }],
      unrealizedIdr: -10_000,
      buckets: [
        { label: 'a', startMs: Date.parse('2026-12-01T00:00:00Z'), endMs: Date.parse('2026-12-02T12:00:00Z') },
        { label: 'b', startMs: Date.parse('2026-12-02T12:00:00Z'), endMs: Date.parse('2026-12-04T00:00:00Z') },
      ],
    });
    assert.equal(curve[0].equityIdr, 10_050_000);
    assert.equal(curve[0].topupIdr, 0);
    assert.equal(curve[1].topupIdr, 500_000);
    assert.equal(curve[1].equityIdr, 10_540_000);
  });

  it('csv escape + tier Premium semu dimigrasi Gratis, admin env', () => {
    assert.equal(csvEscape('a,"b"'), '"a,""b"""');
    const db = new DatabaseSync(':memory:');
    initDb(db);
    const nobi = db.prepare("SELECT id, tier FROM users WHERE username = 'nobi'").get() as { id: number; tier: string };
    assert.equal(nobi.tier, 'Gratis');
    db.prepare("UPDATE users SET tier = 'Premium', tier_granted_at = NULL WHERE id = ?").run(nobi.id);
    normalizeLegacyTiers(db);
    assert.equal(accountTier(db, nobi.id).key, 'gratis');
    assert.equal(accountTier(db, nobi.id).maxBots, 5);
    db.prepare("UPDATE users SET tier = 'Premium', tier_granted_at = ? WHERE id = ?").run(new Date().toISOString(), nobi.id);
    assert.equal(accountTier(db, nobi.id).maxBots, 20);
    const prev = process.env.TUYUL_ADMIN_USERNAMES;
    process.env.TUYUL_ADMIN_USERNAMES = 'bos';
    try {
      assert.equal(isAdminUsername('bos'), true);
      assert.equal(isAdminUsername('nobi'), false);
    } finally {
      if (prev === undefined) delete process.env.TUYUL_ADMIN_USERNAMES;
      else process.env.TUYUL_ADMIN_USERNAMES = prev;
    }
    db.close();
  });

  it('tidak ada label lama tampil di src/docs', async () => {
    const files: string[] = [];
    const walk = async (dir: string) => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) await walk(path);
        else if (/\.(ts|tsx|css|md)$/.test(entry.name)) files.push(path);
      }
    };
    await walk(join(root, 'src'));
    files.push(join(root, 'README.md'), join(root, 'CONTRACT.md'));
    for (const file of files) {
      const text = await readFile(file, 'utf8');
      assert.doesNotMatch(text, new RegExp(['P','&','L'].join('') + '|' + ['P','&amp;','L'].join('') + '|Profil\\/Loss'), file);
    }
    const bots = await readFile(join(root, 'src/web/pages/Bots.tsx'), 'utf8');
    assert.match(bots, /Total Profit\/Loss/);
    assert.doesNotMatch(bots, /diubah di Profil/);
    assert.match(bots, /Cari bot/);
    assert.doesNotMatch(bots, /Duplikasi bot/);
    assert.match(bots, /Tutup \{pctClose\}% posisi/);
    const app = await readFile(join(root, 'src/web/App.tsx'), 'utf8');
    assert.match(app, /tabFromHash/);
  });
});

// ------------------------------------------------------------ API
let server: ChildProcess | undefined;
let baseUrl = '';
let tempDir = '';
let dbPath = '';

async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}
async function api(path: string, init: RequestInit & { cookie?: string } = {}) {
  const { cookie, headers, ...rest } = init;
  const res = await fetch(`${baseUrl}${path}`, {
    ...rest,
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...(headers ?? {}) },
  });
  const text = await res.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch { /* csv */ }
  return { status: res.status, body, text, headers: res.headers };
}
const post = (path: string, body: unknown, cookie?: string) =>
  api(path, { method: 'POST', body: JSON.stringify(body), cookie });
const cookieOf = (res: { headers: Headers }) => (res.headers.get('set-cookie') ?? '').split(';')[0];

async function loginAdmin(): Promise<string> {
  const login = await post('/api/auth/login', { username: 'nobi', password: PW });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const cookie = cookieOf(login);
  const setup = await post('/api/auth/totp/setup', { password: PW }, cookie);
  assert.equal(setup.status, 200, JSON.stringify(setup.body));
  const secret = base32Decode(setup.body.secret);
  const confirm = await post('/api/auth/totp/confirm',
    { code: totpCodeAt(secret, Math.floor(Date.now() / 30_000)) }, cookie);
  assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
  return cookie;
}

before(async () => {
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  tempDir = await mkdtemp(join(tmpdir(), 'tuyul-tahap4-test-'));
  dbPath = join(tempDir, 'tuyul-test.db');
  const env: NodeJS.ProcessEnv = {
    ...process.env, PORT: String(port), DB_PATH: dbPath,
    TUYUL_MASTER_KEY_FILE: join(tempDir, 'master.key'),
    TUYUL_LOGIN_PASSWORD: PW,
    TUYUL_ADMIN_USERNAMES: 'nobi',
  };
  for (const key of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'VERCEL',
    'BINANCE_TESTNET_API_KEY', 'BINANCE_TESTNET_API_SECRET', 'TUYUL_MASTER_KEY',
    'TUYUL_MAX_BOTS_PER_ACCOUNT']) delete env[key];
  server = spawn(process.execPath, ['--import', 'tsx', 'src/server/index.ts'], {
    cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const { status } = await api('/api/health');
      if (status === 200) return;
    } catch { /* belum siap */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('Server tes tahap4 tidak siap');
});
after(async () => {
  server?.kill('SIGTERM');
  await rm(tempDir, { recursive: true, force: true });
});

describe('API tahap 4', () => {
  let adminCookie = '';
  let userCookie = '';
  let botId = 0;

  it('tier Gratis nyata, admin terbatas, pemberian Premium manual', async () => {
    adminCookie = await loginAdmin();
    const user = await post('/api/auth/register', {
      username: 'pengguna4', password: PW, confirmPassword: PW, acceptTerms: true,
    });
    assert.equal(user.status, 201);
    userCookie = cookieOf(user);

    const profile = await api('/api/profile', { cookie: userCookie });
    assert.equal(profile.body.tier, 'Gratis');
    assert.equal(profile.body.tierInfo.maxBots, 5);
    assert.equal('isAdmin' in profile.body, false);
    assert.equal((await api('/api/ctrl/overview', { cookie: userCookie })).status, 403);
    assert.equal((await api('/api/ops/status', { cookie: userCookie })).status, 403);

    const overview = await api('/api/ctrl/overview', { cookie: adminCookie });
    assert.equal(overview.status, 200);
    assert.ok(overview.body.users.some((u: any) => u.username === 'pengguna4' && u.tier === 'Gratis'));
    assert.doesNotMatch(JSON.stringify(overview.body), /password|secret|hash/i);
    assert.ok(overview.body.ops?.worker);
    assert.equal(overview.body.system.liveLocked, true);

    const grant = await api('/api/ctrl/users/pengguna4/tier', {
      method: 'PATCH', body: JSON.stringify({ tier: 'premium' }), cookie: adminCookie,
    });
    assert.equal(grant.status, 200);
    assert.equal(grant.body.tierInfo.maxBots, 20);
    const afterGrant = await api('/api/profile', { cookie: userCookie });
    assert.equal(afterGrant.body.tier, 'Premium');
  });

  it('bot: buat, bulk pause/resume, reservasi tampil', async () => {
    const created = await post('/api/bots', {
      pair: 'BTC/USDT', strategy: 'scalping', capitalIdr: 1_000_000, risk: 'sedang',
    }, userCookie);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    botId = created.body.bot.id;
    const second = await post('/api/bots', {
      pair: 'BTC/USDT', strategy: 'scalping', capitalIdr: 1_000_000, risk: 'sedang',
    }, userCookie);
    assert.equal(second.status, 201, JSON.stringify(second.body));
    assert.equal(second.body.bot.openPosition, null);
    // Endpoint duplikasi sudah dihapus.
    assert.equal((await post(`/api/bots/${botId}/duplicate`, {}, userCookie)).status, 404);

    const bulk = await post('/api/bots/bulk', { action: 'pause', ids: [botId, second.body.bot.id, 999999] }, userCookie);
    assert.equal(bulk.status, 200);
    assert.equal(bulk.body.results.filter((r: any) => r.ok).length, 2);
    assert.equal(bulk.body.results.find((r: any) => r.id === 999999).ok, false);
    const resume = await post('/api/bots/bulk', { action: 'resume', ids: [botId] }, userCookie);
    assert.equal(resume.body.bots.find((b: any) => b.id === botId).status, 'aktif');

    const bots = await api('/api/bots', { cookie: userCookie });
    assert.equal(bots.body.summary.reservedCapitalIdr, 2_000_000);
    assert.equal(bots.body.summary.availableCapitalIdr, 8_000_000);
    assert.equal(bots.body.summary.tier.label, 'Premium');
  });

  it('analitik lanjutan + ekspor CSV/JSON filter tanggal', async () => {
    await post('/api/topup', { amountIdr: 500_000 }, userCookie);
    const db = new DatabaseSync(dbPath);
    const uid = (db.prepare("SELECT id FROM users WHERE username = 'pengguna4'").get() as { id: number }).id;
    const now = new Date();
    const insert = db.prepare(
      `INSERT INTO transactions (user_id, bot_id, pair, side, amount_idr, price_idr, created_at, quantity, fee_idr, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'paper')`,
    );
    insert.run(uid, botId, 'BTC/USDT', 'BUY', -1_000_000, 1_000_000_000, new Date(now.getTime() - 3_600_000).toISOString(), 0.001, 1000);
    insert.run(uid, botId, 'BTC/USDT', 'SELL', 120_000, 1_100_000_000, now.toISOString(), 0.001, 1000);
    insert.run(uid, botId, 'BTC/USDT', 'STOP_LOSS', -20_000, 900_000_000, '2020-01-01T00:00:00.000Z', 0.001, 1000);
    db.close();

    const analytics = await api('/api/analytics?period=7d', { cookie: userCookie });
    assert.equal(analytics.status, 200);
    assert.equal(analytics.body.advanced.expectancyIdr, 120_000);
    assert.equal(analytics.body.advanced.holding.matchedCloses, 1);
    assert.ok(Array.isArray(analytics.body.equitySeries));
    assert.equal(analytics.body.equity.topupCount, 1);
    assert.equal(typeof analytics.body.benchmark.available, 'boolean');
    assert.ok(Array.isArray(analytics.body.openPositions));

    const todayJakarta = new Date(now.getTime() + 7 * 3_600_000).toISOString().slice(0, 10);
    const ranged = await api(`/api/transactions?from=${todayJakarta}&to=${todayJakarta}`, { cookie: userCookie });
    assert.equal(ranged.status, 200);
    assert.ok(ranged.body.items.every((t: any) => t.createdAt >= '2020-01-02'));
    assert.ok(!ranged.body.items.some((t: any) => t.side === 'STOP_LOSS'));

    const csv = await api(`/api/transactions/export?format=csv&from=${todayJakarta}&to=${todayJakarta}`, { cookie: userCookie });
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get('content-type') ?? '', /text\/csv/);
    assert.match(csv.headers.get('content-disposition') ?? '', /attachment/);
    assert.match(csv.text, /id,created_at,pair,side,amount_idr/);
    assert.match(csv.text, /SELL/);
    assert.doesNotMatch(csv.text, /STOP_LOSS/);

    const json = await api('/api/transactions/export?format=json&filter=profit', { cookie: userCookie });
    assert.equal(json.status, 200);
    assert.equal(json.body.count, 1);
    assert.equal(json.body.items[0].amountIdr, 120_000);

    assert.equal((await api('/api/transactions?from=2026-02-30', { cookie: userCookie })).status, 400);
    assert.equal((await api('/api/transactions/export?format=xlsx', { cookie: userCookie })).status, 400);
  });
});
