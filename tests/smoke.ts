/**
 * Smoke test mandiri Tuyul Trader: `npm run smoke`
 * (node --import tsx tests/smoke.ts)
 *
 * Menyalakan API asli (src/server/index.ts) di port bebas dengan DB
 * SQLite sementara, memukul endpoint utama satu per satu, mencetak
 * PASS/FAIL per endpoint, lalu mematikan server dan menghapus DB
 * sementara. Exit code 0 hanya bila semua PASS.
 * Kredensial Binance testnet dikosongkan -> mode paper.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

let baseUrl = '';
let server: ChildProcess | null = null;
let serverOutput = '';
let tempDir = '';
let createdBotId: string | number | null = null;
let originalSettings: Record<string, any> | null = null;
let passed = 0;
let failed = 0;
// Kata sandi login tes PALSU; server di-spawn dengan auth aktif.
const TEST_PASSWORD = 'kata-sandi-tes-palsu-123';
let sessionCookie = '';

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

async function api(path: string, init: RequestInit = {}): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(sessionCookie ? { cookie: sessionCookie } : {}),
      ...(init.headers ?? {}),
    },
  });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) sessionCookie = setCookie.split(';')[0];
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body };
}

const post = (path: string, data: unknown) =>
  api(path, { method: 'POST', body: JSON.stringify(data) });
const patch = (path: string, data: unknown) =>
  api(path, { method: 'PATCH', body: JSON.stringify(data) });

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function check(label: string, run: () => Promise<string | void>): Promise<void> {
  try {
    const detail = await run();
    passed += 1;
    console.log(`PASS ${label}${detail ? ` — ${detail}` : ''}`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL ${label} — ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function startServer(): Promise<void> {
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  tempDir = await mkdtemp(join(tmpdir(), 'tuyul-trader-smoke-'));

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(port),
    DB_PATH: join(tempDir, 'tuyul-smoke.db'),
    TUYUL_MASTER_KEY_FILE: join(tempDir, 'master.key'),
    WORKER_INTERVAL_MS: '60000',
    TUYUL_LOGIN_PASSWORD: TEST_PASSWORD,
  };
  delete env.BINANCE_TESTNET_API_KEY;
  delete env.BINANCE_TESTNET_API_SECRET;
  delete env.BINANCE_TESTNET_BASE_URL;
  delete env.TUYUL_MASTER_KEY;
  // Mode lokal: bukan deploy Supabase/Vercel.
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
  let lastError = '';
  while (Date.now() < deadline) {
    if (server.exitCode !== null) {
      throw new Error(`server berhenti sebelum siap (exit ${server.exitCode}). Output:\n${serverOutput}`);
    }
    try {
      const { status, body } = await api('/api/health');
      if (status === 200 && body?.ok === true) {
        // Auth aktif: login dulu, cookie sesi dipakai semua request berikut.
        const login = await post('/api/auth/login', { username: 'nobi', password: TEST_PASSWORD });
        if (login.status !== 200 || !sessionCookie) {
          throw new Error(
            `login tes gagal (${login.status} ${JSON.stringify(login.body)}). Output:\n${serverOutput}`,
          );
        }
        return;
      }
      lastError = `health -> ${status} ${JSON.stringify(body)}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`server tidak siap dalam 20 detik (${lastError}). Output:\n${serverOutput}`);
}

async function cleanup(): Promise<void> {
  try {
    if (server && server.exitCode === null) {
      await post('/api/kill-switch', { enabled: false }).catch(() => undefined);
      if (originalSettings) {
        await patch('/api/settings', originalSettings).catch(() => undefined);
      }
      if (createdBotId !== null) {
        await api(`/api/bots/${createdBotId}`, { method: 'DELETE' }).catch(() => undefined);
      }
    }
  } finally {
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
  }
}

async function main(): Promise<void> {
  console.log('Smoke test Tuyul Trader (API lokal, DB sementara, mode paper)');
  try {
    await startServer();
  } catch (err) {
    failed += 1;
    console.log(`FAIL startup server — ${err instanceof Error ? err.message : String(err)}`);
    await cleanup();
    console.log(`\nHasil: ${passed} PASS, ${failed} FAIL`);
    process.exitCode = 1;
    return;
  }
  console.log(`Server siap di ${baseUrl}\n`);

  try {
    await check('GET /api/health', async () => {
      const { status, body } = await api('/api/health');
      expect(status === 200 && body.ok === true, `status ${status} ${JSON.stringify(body)}`);
      expect(body.app === 'Tuyul Trader', `app=${body.app}`);
      expect(body.mode === 'paper', `mode=${body.mode} (tanpa kredensial harus paper)`);
      return `mode=${body.mode} killSwitch=${body.killSwitch}`;
    });

    await check('POST /api/auth/login + GET /api/auth/me', async () => {
      const login = await post('/api/auth/login', { username: 'nobi', password: TEST_PASSWORD });
      expect(login.status === 200 && login.body.ok === true, `login ${login.status} ${JSON.stringify(login.body)}`);
      expect(sessionCookie.length > 0, 'cookie sesi tidak tersimpan');
      const me = await api('/api/auth/me');
      expect(me.status === 200 && me.body.authenticated === true, `me ${me.status} ${JSON.stringify(me.body)}`);
      expect(me.body.authRequired === true, `authRequired=${me.body.authRequired}`);
      return 'login + sesi terbaca';
    });

    await check('POST /api/auth/register akun baru bersih + login kembali nobi', async () => {
      const reg = await post('/api/auth/register', {
        username: 'smoke_user',
        password: 'kata-sandi-smoke-tes-123',
        confirmPassword: 'kata-sandi-smoke-tes-123',
      acceptTerms: true,
      });
      expect(reg.status === 201 && reg.body.username === 'smoke_user', `daftar ${reg.status} ${JSON.stringify(reg.body)}`);
      const dash = await api('/api/dashboard');
      expect(dash.body.user?.balanceIdr === 10_000_000 && dash.body.bots?.length === 0, 'akun baru harus bersih');
      const back = await post('/api/auth/login', { username: 'nobi', password: TEST_PASSWORD });
      expect(back.status === 200 && back.body.username === 'nobi', `login kembali ${back.status}`);
      return 'akun baru terpisah, sesi kembali ke nobi';
    });

    await check('POST /api/engine/tick', async () => {
      const { status, body } = await post('/api/engine/tick', {});
      expect(status === 200 && body.ok === true, `status ${status} ${JSON.stringify(body)}`);
      return body.skipped ? 'skipped (throttle)' : 'satu siklus jalan';
    });

    await check('GET /api/dashboard', async () => {
      const { status, body } = await api('/api/dashboard');
      expect(status === 200, `status ${status}`);
      expect(typeof body.user?.balanceIdr === 'number', 'user.balanceIdr bukan number');
      expect(Array.isArray(body.bots) && Array.isArray(body.activity), 'bots/activity bukan array');
      return `saldo=${body.user.balanceIdr} bot=${body.bots.length} aktif=${body.activeBots}`;
    });

    await check('GET /api/transactions?filter=all', async () => {
      const { status, body } = await api('/api/transactions?filter=all');
      expect(status === 200 && Array.isArray(body.items), `status ${status}`);
      return `${body.items.length} transaksi`;
    });

    await check('GET /api/bots', async () => {
      const { status, body } = await api('/api/bots');
      expect(status === 200 && Array.isArray(body.bots), `status ${status}`);
      return `total=${body.summary?.total} aktif=${body.summary?.active}`;
    });

    await check('POST /api/bots (buat bot smoke)', async () => {
      const { status, body } = await post('/api/bots', {
        pair: 'DOGE/USDT', strategy: 'grid', capitalIdr: 1_000_000, risk: 'rendah',
      });
      expect(status === 201 && body.bot?.id !== undefined, `status ${status} ${JSON.stringify(body)}`);
      createdBotId = body.bot.id;
      return `id=${createdBotId} status=${body.bot.status}`;
    });

    await check('POST /api/bots/:id/toggle', async () => {
      expect(createdBotId !== null, 'bot smoke belum tercipta');
      const { status, body } = await post(`/api/bots/${createdBotId}/toggle`, {});
      expect(status === 200 && ['aktif', 'jeda'].includes(body.bot?.status), `status ${status}`);
      return `status=${body.bot.status}`;
    });

    await check('POST /api/bots/:id/pause+emergency-stop+reactivate', async () => {
      expect(createdBotId !== null, 'bot smoke belum tercipta');
      const paused = await post(`/api/bots/${createdBotId}/pause`, {});
      expect(paused.body.bot?.status === 'jeda', `pause ${paused.status}`);
      const stopped = await post(`/api/bots/${createdBotId}/emergency-stop`, {});
      expect(stopped.body.bot?.emergencyStopped === true, `stop ${stopped.status}`);
      const rejected = await post(`/api/bots/${createdBotId}/toggle`, {});
      expect(rejected.status === 409, `toggle terkunci harus 409, dapat ${rejected.status}`);
      const back = await post(`/api/bots/${createdBotId}/reactivate`, {});
      expect(back.body.bot?.emergencyStopped === false && back.body.bot?.status === 'aktif', `reactivate ${back.status}`);
      return 'pause/stop terkunci/aktifkan lagi jalan';
    });

    await check('GET /api/bots/:id/activity-chart (grafik per bot)', async () => {
      expect(createdBotId !== null, 'bot smoke belum tercipta');
      const { status, body } = await api(`/api/bots/${createdBotId}/activity-chart`);
      expect(status === 200 && Array.isArray(body.points) && Array.isArray(body.events) && Array.isArray(body.candles), `status ${status}`);
      expect(body.events.every((e: any) => e.botId === createdBotId), 'event harus milik bot ini saja');
      return `candle=${body.candles.length} titik=${body.points.length} event=${body.events.length}`;
    });

    await check('DELETE /api/bots/:id', async () => {
      expect(createdBotId !== null, 'bot smoke belum tercipta');
      const { status, body } = await api(`/api/bots/${createdBotId}`, { method: 'DELETE' });
      expect(status === 200 && body.ok === true, `status ${status} ${JSON.stringify(body)}`);
      createdBotId = null;
    });

    await check('GET /api/analytics?period=7d', async () => {
      const { status, body } = await api('/api/analytics?period=7d');
      expect(status === 200 && Array.isArray(body.series), `status ${status}`);
      return `totalProfitIdr=${body.totalProfitIdr} winRate=${body.winRate}`;
    });

    await check('GET /api/bot-activity (pantau realtime)', async () => {
      const { status, body } = await api('/api/bot-activity');
      expect(status === 200 && Array.isArray(body.bots) && Array.isArray(body.events), `status ${status}`);
      return `bot=${body.bots.length} event=${body.events.length}`;
    });

    await check('GET /api/profile', async () => {
      const { status, body } = await api('/api/profile');
      expect(status === 200 && typeof body.balanceIdr === 'number', `status ${status}`);
      originalSettings = body.settings ? { ...body.settings } : null;
      return `${body.name} saldo=${body.balanceIdr} mode=${body.mode}`;
    });

    await check('PATCH /api/settings', async () => {
      expect(originalSettings !== null, 'settings awal belum terbaca');
      const next = { notifications: !originalSettings!.notifications };
      const { status, body } = await patch('/api/settings', next);
      expect(status === 200 && body.settings?.notifications === next.notifications, `status ${status}`);
      await patch('/api/settings', originalSettings);
      return 'diubah lalu dipulihkan';
    });

    await check('POST /api/topup', async () => {
      const beforeTopup = await api('/api/profile');
      const { status, body } = await post('/api/topup', { amountIdr: 50_000 });
      expect(status === 200, `status ${status} ${JSON.stringify(body)}`);
      expect(
        body.balanceIdr === beforeTopup.body.balanceIdr + 50_000,
        `saldo ${beforeTopup.body.balanceIdr} -> ${body.balanceIdr}, diharapkan +50000`,
      );
      return `saldo=${body.balanceIdr}`;
    });

    await check('POST /api/kill-switch (nyala lalu mati)', async () => {
      const on = await post('/api/kill-switch', { enabled: true });
      expect(on.status === 200 && on.body.killSwitch === true, `nyala: ${on.status}`);
      const off = await post('/api/kill-switch', { enabled: false });
      expect(off.status === 200 && off.body.killSwitch === false, `mati: ${off.status}`);
    });

    await check('GET /api/market/BTCUSDT', async () => {
      const { status, body } = await api('/api/market/BTCUSDT');
      expect(status === 200, `status ${status} ${JSON.stringify(body)}`);
      expect(['binance-testnet', 'unavailable'].includes(body.source), `source=${body.source}`);
      expect(body.source === 'unavailable' ? body.price === null : body.price > 0, 'harga realtime atau null');
      return `harga=${body.price} sumber=${body.source}`;
    });

    await check('Key testnet Pengaturan: simpan masked lalu hapus (key palsu)', async () => {
      const fakeKey = 'FAKEsmokeKEY0123456789abcdefghijklmnopqrstuvwxyzABCDWXYZ';
      const fakeSecret = 'FAKEsmokeSECRET9876543210zyxwvutsrqponmlkjihgfedcbaZYXW';
      const initial = await api('/api/exchange-credentials');
      expect(initial.status === 200 && initial.body.configured === false, `awal ${initial.status}`);
      const saved = await post('/api/exchange-credentials', { apiKey: fakeKey, secretKey: fakeSecret });
      expect(saved.status === 200 && saved.body.configured === true, `simpan ${saved.status}`);
      expect(saved.body.apiKeyLast4 === fakeKey.slice(-4), 'last4 tidak cocok');
      expect(!JSON.stringify(saved.body).includes(fakeSecret), 'secret bocor di respons simpan');
      expect(!JSON.stringify(saved.body).includes(fakeKey), 'key penuh bocor di respons simpan');
      const deleted = await api('/api/exchange-credentials', { method: 'DELETE' });
      expect(deleted.status === 200 && deleted.body.configured === false, `hapus ${deleted.status}`);
      expect(deleted.body.mode === 'paper', 'mode harus kembali paper');
      return 'masked, tanpa bocor, kembali paper';
    });

    await check('Validasi: POST /api/topup amountIdr negatif -> 400', async () => {
      const { status, body } = await post('/api/topup', { amountIdr: -1 });
      expect(status === 400 && typeof body.error === 'string', `status ${status} ${JSON.stringify(body)}`);
    });
  } finally {
    await cleanup();
  }

  console.log(`\nHasil: ${passed} PASS, ${failed} FAIL`);
  process.exitCode = failed === 0 ? 0 : 1;
}

await main();
