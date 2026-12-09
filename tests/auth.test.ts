/**
 * Tes auth kata sandi Tuyul Trader (mode deploy-ready).
 *
 * Server asli di-spawn dengan DB sementara + TUYUL_LOGIN_PASSWORD
 * (nilai tes PALSU) sehingga auth aktif; env Supabase/Vercel/CRON
 * dibersihkan agar tetap mode lokal. Urutan tes penting: rate-limit
 * login ditaruh paling akhir supaya tidak mengunci tes lain
 * (semua request dari IP yang sama, 127.0.0.1).
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Kata sandi tes PALSU, bukan kredensial sungguhan.
const TEST_PASSWORD = 'kata-sandi-tes-palsu-123';
const NEW_PASSWORD = 'kata-sandi-baru-tes-palsu-456';
const WRONG_PASSWORD = 'kata-sandi-salah-tes';

let baseUrl = '';
let server: ChildProcess | null = null;
let serverOutput = '';
let tempDir = '';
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

interface ApiResponse {
  status: number;
  body: any;
  setCookie: string | null;
}

/** cookie: undefined = tanpa cookie; string = kirim cookie itu persis. */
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

function cookiePair(setCookie: string | null): string {
  assert.ok(setCookie, 'respons harus membawa Set-Cookie');
  return setCookie.split(';')[0];
}

before(async () => {
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  tempDir = await mkdtemp(join(tmpdir(), 'tuyul-trader-auth-test-'));

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(port),
    DB_PATH: join(tempDir, 'tuyul-test.db'),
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

describe('Auth kata sandi Tuyul Trader', () => {
  it('GET /api/health publik tanpa sesi -> 200', async () => {
    const { status, body } = await api('/api/health');
    assert.equal(status, 200);
    assert.equal(body.ok, true);
  });

  it('tanpa sesi: /api/auth/me belum login, dashboard -> 401', async () => {
    const me = await api('/api/auth/me');
    assert.equal(me.status, 200, JSON.stringify(me.body));
    assert.equal(me.body.authenticated, false);
    assert.equal(me.body.authRequired, true);

    const dashboard = await api('/api/dashboard');
    assert.equal(dashboard.status, 401, JSON.stringify(dashboard.body));
    assert.equal(typeof dashboard.body?.error, 'string');
  });

  it('login kata sandi salah -> 401 {error}', async () => {
    const { status, body } = await post('/api/auth/login', { username: 'nobi', password: WRONG_PASSWORD });
    assert.equal(status, 401, JSON.stringify(body));
    assert.equal(typeof body?.error, 'string');
  });

  it('login benar -> 200 + Set-Cookie HttpOnly, SameSite, Secure', async () => {
    const { status, body, setCookie } = await post('/api/auth/login', {
      username: 'nobi',
      password: TEST_PASSWORD,
    });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.ok, true);
    assert.equal(body.authenticated, true);
    assert.ok(setCookie, 'login harus mengeset cookie sesi');
    assert.match(setCookie, /httponly/i, `cookie harus HttpOnly: ${setCookie}`);
    assert.match(setCookie, /samesite/i, `cookie harus SameSite: ${setCookie}`);
    assert.match(setCookie, /secure/i, `cookie harus Secure: ${setCookie}`);
    sessionCookie = cookiePair(setCookie);
  });

  it('dengan cookie: /api/auth/me authenticated, dashboard 200, tick 200', async () => {
    const me = await api('/api/auth/me', { cookie: sessionCookie });
    assert.equal(me.status, 200, JSON.stringify(me.body));
    assert.equal(me.body.authenticated, true);
    assert.equal(me.body.authRequired, true);

    const dashboard = await api('/api/dashboard', { cookie: sessionCookie });
    assert.equal(dashboard.status, 200, JSON.stringify(dashboard.body));

    const tick = await post('/api/engine/tick', {}, sessionCookie);
    assert.equal(tick.status, 200, JSON.stringify(tick.body));
    assert.equal(tick.body.ok, true);
  });

  it('ganti kata sandi: current salah ditolak, benar diterima', async () => {
    const wrong = await post(
      '/api/auth/change-password',
      { currentPassword: WRONG_PASSWORD, newPassword: NEW_PASSWORD },
      sessionCookie,
    );
    assert.ok(
      wrong.status >= 400 && wrong.status < 500,
      `current salah harus ditolak 4xx, dapat ${wrong.status} ${JSON.stringify(wrong.body)}`,
    );
    assert.equal(typeof wrong.body?.error, 'string');

    const changed = await post(
      '/api/auth/change-password',
      { currentPassword: TEST_PASSWORD, newPassword: NEW_PASSWORD },
      sessionCookie,
    );
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.equal(changed.body.ok, true);
  });

  it('logout -> cookie dihapus, dashboard dengan cookie lama 401 lagi', async () => {
    const logout = await post('/api/auth/logout', {}, sessionCookie);
    assert.equal(logout.status, 200, JSON.stringify(logout.body));
    assert.equal(logout.body.ok, true);
    assert.ok(logout.setCookie, 'logout harus menghapus cookie via Set-Cookie');

    const dashboard = await api('/api/dashboard', { cookie: sessionCookie });
    assert.equal(dashboard.status, 401, JSON.stringify(dashboard.body));
  });

  it('login dengan kata sandi baru berhasil', async () => {
    const { status, body, setCookie } = await post('/api/auth/login', {
      username: 'nobi',
      password: NEW_PASSWORD,
    });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.authenticated, true);
    sessionCookie = cookiePair(setCookie);

    const dashboard = await api('/api/dashboard', { cookie: sessionCookie });
    assert.equal(dashboard.status, 200, JSON.stringify(dashboard.body));
  });

  // Paling akhir: mengunci IP ini, tidak boleh mendahului tes lain.
  it('rate-limit: 5x login salah berurutan, percobaan berikutnya 429', async () => {
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const { status, body } = await post('/api/auth/login', {
        username: 'nobi',
        password: WRONG_PASSWORD,
      });
      assert.equal(
        status,
        401,
        `percobaan salah ke-${attempt}: diharapkan 401, dapat ${status} ${JSON.stringify(body)}`,
      );
    }
    const blocked = await post('/api/auth/login', { username: 'nobi', password: WRONG_PASSWORD });
    assert.equal(
      blocked.status,
      429,
      `percobaan ke-6 harus 429, dapat ${blocked.status} ${JSON.stringify(blocked.body)}`,
    );
    assert.equal(typeof blocked.body?.error, 'string');
  });
});
