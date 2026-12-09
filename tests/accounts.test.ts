/**
 * Tes modul daftar akun multi-pengguna Tuyul Trader.
 *
 * Server asli di-spawn dengan DB sementara + TUYUL_LOGIN_PASSWORD
 * (nilai tes PALSU) sehingga akun legacy nobi ada. Dibuktikan:
 * registrasi + validasi, username duplikat (case-insensitive)
 * ditolak, login username, isolasi data dua akun (bot/settings/
 * kill switch/kredensial/saldo), ganti kata sandi mencabut sesi
 * lain akun yang sama, dan migrasi snapshot lama menjadi akun nobi.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initDb } from '../src/server/index.js';
import { serializeDb } from '../src/server/store.js';
import { authRequired, sessionAccount, verifyLogin } from '../src/server/auth.js';
import { testnetCredentialStatus } from '../src/shared/credentials.js';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Semua nilai di bawah PALSU, hanya untuk tes.
const LEGACY_PASSWORD = 'kata-sandi-legacy-tes-123';
const ALICE_PASSWORD = 'kata-sandi-alice-tes-123';
const ALICE_NEW_PASSWORD = 'kata-sandi-alice-baru-456';
const BOB_PASSWORD = 'kata-sandi-bob-tes-123';
const FAKE_API_KEY = 'FAKEtestnetKEY0123456789abcdefghijklmnopqrstuvwxyzABCDWXYZ';
const FAKE_SECRET = 'FAKEtestnetSECRET9876543210zyxwvutsrqponmlkjihgfedcbaZYXW';

let baseUrl = '';
let server: ChildProcess | null = null;
let serverOutput = '';
let tempDir = '';

async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolvePort(port));
    });
  });
}

interface ApiResponse {
  status: number;
  body: any;
  setCookie: string | null;
}

async function api(
  path: string,
  init: RequestInit & { cookie?: string } = {},
): Promise<ApiResponse> {
  const { cookie, ...rest } = init;
  const res = await fetch(`${baseUrl}${path}`, {
    ...rest,
    headers: {
      'content-type': 'application/json',
      ...(cookie ? { cookie } : {}),
      ...(rest.headers ?? {}),
    },
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body, setCookie: res.headers.get('set-cookie') };
}

const post = (path: string, data: unknown, cookie?: string) =>
  api(path, { method: 'POST', body: JSON.stringify(data), cookie });
const patch = (path: string, data: unknown, cookie?: string) =>
  api(path, { method: 'PATCH', body: JSON.stringify(data), cookie });

function cookiePair(setCookie: string | null): string {
  assert.ok(setCookie, 'respons harus membawa Set-Cookie');
  return setCookie.split(';')[0];
}

let aliceCookie = '';
let bobCookie = '';
let aliceBotId = 0;

before(async () => {
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  tempDir = await mkdtemp(join(tmpdir(), 'tuyul-trader-accounts-test-'));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(port),
    DB_PATH: join(tempDir, 'tuyul-test.db'),
    TUYUL_MASTER_KEY_FILE: join(tempDir, 'master.key'),
    TUYUL_LOGIN_PASSWORD: LEGACY_PASSWORD,
  };
  delete env.BINANCE_TESTNET_API_KEY;
  delete env.BINANCE_TESTNET_API_SECRET;
  delete env.BINANCE_TESTNET_BASE_URL;
  delete env.TUYUL_MASTER_KEY;
  delete env.SUPABASE_URL;
  delete env.SUPABASE_SERVICE_ROLE_KEY;
  delete env.VERCEL;
  delete env.CRON_SECRET;

  server = spawn(process.execPath, ['--import', 'tsx', 'src/server/index.ts'], {
    cwd: projectRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout?.on('data', (chunk) => { serverOutput += chunk; });
  server.stderr?.on('data', (chunk) => { serverOutput += chunk; });

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) {
      throw new Error(`Server berhenti sebelum siap (exit ${server.exitCode}). Output:\n${serverOutput}`);
    }
    try {
      const { status, body } = await api('/api/health');
      if (status === 200 && body?.ok === true) return;
    } catch {
      /* belum siap */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Server tidak siap dalam 20 detik. Output:\n${serverOutput}`);
});

after(async () => {
  if (server && server.exitCode === null) {
    server.kill('SIGTERM');
    const exited = await Promise.race([
      new Promise<boolean>((r) => server!.once('exit', () => r(true))),
      new Promise<boolean>((r) => setTimeout(() => r(false), 5_000)),
    ]);
    if (!exited) server.kill('SIGKILL');
  }
  server = null;
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
});

describe('daftar akun multi-pengguna', () => {
  it('registrasi alice -> 201 + sesi, data paper bersih', async () => {
    const reg = await post('/api/auth/register', {
      username: 'Alice_1',
      password: ALICE_PASSWORD,
      confirmPassword: ALICE_PASSWORD,
      acceptTerms: true,
    });
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    assert.equal(reg.body.username, 'alice_1');
    aliceCookie = cookiePair(reg.setCookie);

    const me = await api('/api/auth/me', { cookie: aliceCookie });
    assert.equal(me.body.authenticated, true);
    assert.equal(me.body.username, 'alice_1');

    const dashboard = await api('/api/dashboard', { cookie: aliceCookie });
    assert.equal(dashboard.status, 200, JSON.stringify(dashboard.body));
    assert.equal(dashboard.body.user.balanceIdr, 10_000_000);
    assert.deepEqual(dashboard.body.bots, []);
    assert.deepEqual(dashboard.body.activity, []);
    assert.equal(dashboard.body.totalTrades, 0);
  });

  it('registrasi bob -> akun kedua terpisah', async () => {
    const reg = await post('/api/auth/register', {
      username: 'bob',
      password: BOB_PASSWORD,
      confirmPassword: BOB_PASSWORD,
      acceptTerms: true,
    });
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    bobCookie = cookiePair(reg.setCookie);
    const dashboard = await api('/api/dashboard', { cookie: bobCookie });
    assert.equal(dashboard.body.user.balanceIdr, 10_000_000);
    assert.deepEqual(dashboard.body.bots, []);
  });

  it('username duplikat case-insensitive + validasi ditolak jelas', async () => {
    const dup = await post('/api/auth/register', {
      username: 'ALICE_1',
      password: ALICE_PASSWORD,
      confirmPassword: ALICE_PASSWORD,
      acceptTerms: true,
    });
    assert.equal(dup.status, 409, JSON.stringify(dup.body));
    assert.match(dup.body.error, /sudah dipakai/);

    const dupLegacy = await post('/api/auth/register', {
      username: 'Nobi',
      password: ALICE_PASSWORD,
      confirmPassword: ALICE_PASSWORD,
      acceptTerms: true,
    });
    assert.equal(dupLegacy.status, 409, JSON.stringify(dupLegacy.body));

    const badName = await post('/api/auth/register', {
      username: 'a!',
      password: ALICE_PASSWORD,
      confirmPassword: ALICE_PASSWORD,
      acceptTerms: true,
    });
    assert.equal(badName.status, 400, JSON.stringify(badName.body));

    const shortPw = await post('/api/auth/register', {
      username: 'carol',
      password: 'pendek',
      confirmPassword: 'pendek',
      acceptTerms: true,
    });
    assert.equal(shortPw.status, 400, JSON.stringify(shortPw.body));
    assert.match(shortPw.body.error, /minimal 8/);

    const mismatch = await post('/api/auth/register', {
      username: 'carol',
      password: ALICE_PASSWORD,
      confirmPassword: BOB_PASSWORD,
      acceptTerms: true,
    });
    assert.equal(mismatch.status, 400, JSON.stringify(mismatch.body));
    assert.match(mismatch.body.error, /tidak sama/);
  });

  it('isolasi bot/settings/kill switch/saldo antar akun', async () => {
    const created = await post(
      '/api/bots',
      { pair: 'BTC/USDT', strategy: 'scalping', capitalIdr: 1_000_000, risk: 'rendah' },
      aliceCookie,
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    aliceBotId = created.body.bot.id;

    const bobBots = await api('/api/bots', { cookie: bobCookie });
    assert.deepEqual(bobBots.body.bots, []);
    for (const attempt of [
      () => post(`/api/bots/${aliceBotId}/toggle`, {}, bobCookie),
      () => post(`/api/bots/${aliceBotId}/pause`, {}, bobCookie),
      () => post(`/api/bots/${aliceBotId}/resume`, {}, bobCookie),
      () => post(`/api/bots/${aliceBotId}/emergency-stop`, {}, bobCookie),
      () => post(`/api/bots/${aliceBotId}/reactivate`, {}, bobCookie),
      () => patch(`/api/bots/${aliceBotId}`, { capitalIdr: 2_000_000 }, bobCookie),
      () => api(`/api/bots/${aliceBotId}`, { method: 'DELETE', cookie: bobCookie }),
    ]) {
      const res = await attempt();
      assert.equal(res.status, 404, JSON.stringify(res.body));
    }

    const aliceBefore = await api('/api/profile', { cookie: aliceCookie });
    const patched = await patch('/api/settings', { notifications: !aliceBefore.body.settings.notifications }, aliceCookie);
    assert.equal(patched.body.settings.notifications, !aliceBefore.body.settings.notifications);
    const bobProfile = await api('/api/profile', { cookie: bobCookie });
    assert.equal(bobProfile.body.username, 'bob');
    assert.equal(bobProfile.body.settings.notifications, true, 'settings Alice tidak bocor ke Bob');
    assert.equal('maxRiskPct' in bobProfile.body.settings, false);

    const kill = await post('/api/kill-switch', { enabled: true }, aliceCookie);
    assert.equal(kill.body.killSwitch, true);
    const bobHealth = await api('/api/health', { cookie: bobCookie });
    assert.equal(bobHealth.body.killSwitch, false);
    const aliceHealth = await api('/api/health', { cookie: aliceCookie });
    assert.equal(aliceHealth.body.killSwitch, true);
    await post('/api/kill-switch', { enabled: false }, aliceCookie);

    const topup = await post('/api/topup', { amountIdr: 500_000 }, aliceCookie);
    assert.equal(topup.body.balanceIdr, 10_500_000);
    const bobDashboard = await api('/api/dashboard', { cookie: bobCookie });
    assert.equal(bobDashboard.body.user.balanceIdr, 10_000_000);
  });

  it('isolasi kredensial testnet antar akun', async () => {
    const saved = await post(
      '/api/exchange-credentials',
      { apiKey: FAKE_API_KEY, secretKey: FAKE_SECRET },
      aliceCookie,
    );
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.apiKeyLast4, FAKE_API_KEY.slice(-4));

    const bobStatus = await api('/api/exchange-credentials', { cookie: bobCookie });
    assert.equal(bobStatus.body.configured, false);
    assert.equal(bobStatus.body.apiKeyLast4, null);
    assert.equal(bobStatus.body.mode, 'paper');

    const bobBalance = await api('/api/testnet-balance', { cookie: bobCookie });
    assert.equal(bobBalance.body.configured, false);
    assert.deepEqual(bobBalance.body.balances, []);

    const bobDelete = await api('/api/exchange-credentials', {
      method: 'DELETE',
      cookie: bobCookie,
    });
    assert.equal(bobDelete.body.deleted, false);
    const aliceStatus = await api('/api/exchange-credentials', { cookie: aliceCookie });
    assert.equal(aliceStatus.body.configured, true);
  });

  it('akun legacy nobi login username + bersih tanpa dummy', async () => {
    const login = await post('/api/auth/login', {
      username: 'NOBI',
      password: LEGACY_PASSWORD,
    });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    assert.equal(login.body.username, 'nobi');
    const nobiCookie = cookiePair(login.setCookie);
    const dashboard = await api('/api/dashboard', { cookie: nobiCookie });
    assert.equal(dashboard.body.user.balanceIdr, 10_000_000);
    assert.equal(dashboard.body.bots.length, 0);
    assert.equal(dashboard.body.totalProfitIdr, 0);
    assert.equal(dashboard.body.winRate, 0);
    assert.ok(!dashboard.body.bots.some((b: any) => b.id === aliceBotId));
    const txs = await api('/api/transactions?filter=all', { cookie: nobiCookie });
    assert.equal(txs.body.items.length, 0);
    const aliceTxs = await api('/api/transactions?filter=all', { cookie: aliceCookie });
    assert.deepEqual(aliceTxs.body.items, []);
  });

  it('pantau aksi bot realtime: endpoint + isolasi akun', async () => {
    // Aksi nyata alice tercatat di audit log (bot dibuat + dijeda).
    const paused = await post(`/api/bots/${aliceBotId}/pause`, {}, aliceCookie);
    assert.equal(paused.status, 200, JSON.stringify(paused.body));

    const alice = await api('/api/bot-activity', { cookie: aliceCookie });
    assert.equal(alice.status, 200, JSON.stringify(alice.body));
    assert.equal(alice.body.bots.length, 1);
    assert.equal(alice.body.bots[0].id, aliceBotId);
    assert.equal(alice.body.bots[0].pair, 'BTC/USDT');
    assert.equal(alice.body.bots[0].status, 'jeda');
    assert.ok(
      alice.body.bots[0].price === null || typeof alice.body.bots[0].price === 'number',
      'harga realtime angka atau null bila tidak tersedia',
    );
    assert.ok(['binance-testnet', 'unavailable'].includes(alice.body.bots[0].priceSource));
    assert.ok(Array.isArray(alice.body.events) && alice.body.events.length > 0);
    assert.ok(
      alice.body.events.some((e: any) => e.botId === aliceBotId && e.action === 'bot.pause'),
      'event pause alice harus tampil di umpan pantau',
    );

    // Bob tidak melihat bot maupun aksi alice sama sekali.
    const bob = await api('/api/bot-activity', { cookie: bobCookie });
    assert.equal(bob.status, 200, JSON.stringify(bob.body));
    assert.deepEqual(bob.body.bots, []);
    assert.ok(!bob.body.events.some((e: any) => e.botId === aliceBotId));

    const anon = await api('/api/bot-activity');
    assert.equal(anon.status, 401);
  });

  it('ganti kata sandi mencabut sesi lain akun yang sama saja', async () => {
    const second = await post('/api/auth/login', {
      username: 'alice_1',
      password: ALICE_PASSWORD,
    });
    assert.equal(second.status, 200, JSON.stringify(second.body));
    const secondCookie = cookiePair(second.setCookie);

    const changed = await post(
      '/api/auth/change-password',
      { currentPassword: ALICE_PASSWORD, newPassword: ALICE_NEW_PASSWORD },
      aliceCookie,
    );
    assert.equal(changed.status, 200, JSON.stringify(changed.body));

    const revoked = await api('/api/dashboard', { cookie: secondCookie });
    assert.equal(revoked.status, 401);
    const kept = await api('/api/dashboard', { cookie: aliceCookie });
    assert.equal(kept.status, 200);
    const bobKept = await api('/api/dashboard', { cookie: bobCookie });
    assert.equal(bobKept.status, 200);

    const oldLogin = await post('/api/auth/login', {
      username: 'alice_1',
      password: ALICE_PASSWORD,
    });
    assert.equal(oldLogin.status, 401);
    const newLogin = await post('/api/auth/login', {
      username: 'alice_1',
      password: ALICE_NEW_PASSWORD,
    });
    assert.equal(newLogin.status, 200, JSON.stringify(newLogin.body));
  });
});

describe('migrasi state lama -> akun nobi', () => {
  it('snapshot lama: hash, data, settings, kredensial, sesi jadi milik nobi (idempoten)', () => {
    process.env.TUYUL_LOGIN_PASSWORD = LEGACY_PASSWORD;
    try {
      const source = new DatabaseSync(':memory:');
      initDb(source);
      const snapshot = serializeDb(source) as Record<string, Record<string, unknown>[]>;
      source.close();

      // Bentuk snapshot LAMA: tanpa username/password_hash/user_id.
      for (const row of snapshot.users) {
        row.id = 7;
        delete row.username;
        delete row.password_hash;
      }
      for (const row of snapshot.bots) row.user_id = 7;
      for (const row of snapshot.transactions) row.user_id = 7;
      snapshot.settings = [
        { key: 'killSwitch', value: 'true' },
        { key: 'maxRiskPct', value: '7' },
      ];
      snapshot.exchange_credentials = [
        {
          environment: 'testnet',
          api_key_enc: 'terenkripsi-palsu',
          secret_enc: 'terenkripsi-palsu',
          api_key_last4: 'WXYZ',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      ];
      const tokenHash = createHash('sha256').update('token-sesi-lama-tes').digest('hex');
      snapshot.sessions = [
        {
          token_hash: tokenHash,
          created_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        },
      ];
      delete snapshot.register_attempts;

      const target = new DatabaseSync(':memory:');
      initDb(target, snapshot);
      initDb(target); // idempoten: migrasi kedua tidak mengubah apa pun

      const account = verifyLogin(target, 'NOBI', LEGACY_PASSWORD);
      assert.equal(account?.id, 7);
      assert.equal(account?.username, 'nobi');

      const session = sessionAccount(target, 'tuyul_session=token-sesi-lama-tes');
      assert.equal(session?.account.id, 7);

      const bots = target
        .prepare('SELECT COUNT(*) AS c FROM bots WHERE user_id = 7')
        .get() as { c: number };
      assert.equal(bots.c, 0, 'dummy lama dibersihkan');
      const kill = target
        .prepare("SELECT value FROM settings WHERE user_id = 7 AND key = 'killSwitch'")
        .get() as { value: string };
      assert.equal(kill.value, 'true');
      assert.equal(testnetCredentialStatus(target, 7).apiKeyLast4, 'WXYZ');
      assert.equal(testnetCredentialStatus(target, 999).configured, false);
      target.close();
    } finally {
      delete process.env.TUYUL_LOGIN_PASSWORD;
    }
  });

  it('mode lokal tanpa env: auth tidak wajib, akun demo legacy tersedia', () => {
    delete process.env.TUYUL_LOGIN_PASSWORD;
    const db = new DatabaseSync(':memory:');
    initDb(db);
    assert.equal(authRequired(db), false);
    const user = db
      .prepare('SELECT username, balance_idr FROM users ORDER BY id LIMIT 1')
      .get() as { username: string; balance_idr: number };
    assert.equal(user.username, 'nobi');
    assert.equal(user.balance_idr, 10_000_000);
    db.close();
  });
});
