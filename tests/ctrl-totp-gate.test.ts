/**
 * Gate 2FA dashboard platform: owner/admin setup langsung lewat
 * /api/ctrl/totp/* di /ctrl, tanpa diarahkan ke Profil klien.
 * Endpoint data kontrol tetap tertutup sampai 2FA aktif.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { base32Decode, totpCodeAt } from '../src/server/auth.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PW = 'kata-sandi-ctrl-totp-tes-123';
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
    headers: {
      'content-type': 'application/json',
      ...(cookie ? { cookie } : {}),
      ...(headers ?? {}),
    },
  });
  const text = await res.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch { /* respons non-JSON */ }
  return { status: res.status, body, text, headers: res.headers };
}
const post = (path: string, body: unknown, cookie?: string) =>
  api(path, { method: 'POST', body: JSON.stringify(body), cookie });
const cookieOf = (res: { headers: Headers }) =>
  (res.headers.get('set-cookie') ?? '').split(';')[0];

function validCodes(secretText: string): Set<string> {
  const secret = base32Decode(secretText);
  const counter = Math.floor(Date.now() / 30_000);
  return new Set([-1, 0, 1].map((offset) => totpCodeAt(secret, counter + offset)));
}
function wrongCode(secretText: string): string {
  const valid = validCodes(secretText);
  for (let i = 0; i < 1_000_000; i++) {
    const candidate = String(i).padStart(6, '0');
    if (!valid.has(candidate)) return candidate;
  }
  throw new Error('tidak menemukan kode salah');
}
function currentCode(secretText: string): string {
  return totpCodeAt(base32Decode(secretText), Math.floor(Date.now() / 30_000));
}

before(async () => {
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  tempDir = await mkdtemp(join(tmpdir(), 'tuyul-ctrl-totp-test-'));
  dbPath = join(tempDir, 'tuyul-test.db');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(port),
    DB_PATH: dbPath,
    TUYUL_MASTER_KEY_FILE: join(tempDir, 'master.key'),
    TUYUL_LOGIN_PASSWORD: PW,
    TUYUL_ADMIN_USERNAMES: 'nobi',
  };
  for (const key of [
    'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'VERCEL',
    'BINANCE_TESTNET_API_KEY', 'BINANCE_TESTNET_API_SECRET', 'TUYUL_MASTER_KEY',
  ]) delete env[key];
  server = spawn(process.execPath, ['--import', 'tsx', 'src/server/index.ts'], {
    cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      if ((await api('/api/health')).status === 200) return;
    } catch { /* server belum siap */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('Server tes gate 2FA /ctrl tidak siap');
});

after(async () => {
  server?.kill('SIGTERM');
  await rm(tempDir, { recursive: true, force: true });
});

describe('gate setup 2FA dashboard kontrol', () => {
  it('UI /ctrl menampilkan setup langsung, bukan arahan ke Profil', async () => {
    const control = await readFile(join(root, 'src/web/pages/Control.tsx'), 'utf8');
    assert.match(control, /Aktifkan 2FA Dashboard Kontrol/);
    assert.match(control, /\/api\/ctrl\/totp\/status/);
    assert.match(control, /\/api\/ctrl\/totp\/setup/);
    assert.match(control, /\/api\/ctrl\/totp\/confirm/);
    assert.match(control, /ctrl-totp-qr-wrap/);
    assert.match(control, /Tidak bisa scan\? Pakai kunci manual/);
    assert.match(control, /Kode verifikasi 2FA/);
    assert.doesNotMatch(control, /Profil → Keamanan|Profil aplikasi klien dulu/);
  });

  it('owner setup di /ctrl; data tetap terkunci sampai aktif; user biasa ditolak', async () => {
    assert.equal((await api('/api/ctrl/totp/status')).status, 401);
    assert.equal((await post('/api/ctrl/totp/setup', { password: PW })).status, 401);
    assert.equal((await post('/api/ctrl/totp/confirm', { code: '000000' })).status, 401);
    assert.equal((await api('/api/ctrl/overview')).status, 401);

    const register = await post('/api/auth/register', {
      username: 'penggunabiasa',
      password: PW,
      confirmPassword: PW,
      acceptTerms: true,
    });
    assert.equal(register.status, 201, JSON.stringify(register.body));
    const userCookie = cookieOf(register);
    for (const path of ['/api/ctrl/totp/status', '/api/ctrl/overview', '/api/ctrl/payments', '/api/ops/status']) {
      const denied = await api(path, { cookie: userCookie });
      assert.equal(denied.status, 403, path);
      assert.equal(denied.body.code, 'CTRL_FORBIDDEN', path);
    }
    assert.equal(
      (await post('/api/ctrl/totp/setup', { password: PW }, userCookie)).status,
      403,
    );
    assert.equal(
      (await post('/api/ctrl/totp/confirm', { code: '000000' }, userCookie)).status,
      403,
    );

    const login = await post('/api/auth/login', { username: 'nobi', password: PW });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    const adminCookie = cookieOf(login);

    const status = await api('/api/ctrl/totp/status', { cookie: adminCookie });
    assert.equal(status.status, 200, JSON.stringify(status.body));
    assert.equal(status.body.totp.enabled, false);

    for (const path of ['/api/ctrl/overview', '/api/ctrl/payments', '/api/ops/status']) {
      const locked = await api(path, { cookie: adminCookie });
      assert.equal(locked.status, 403, path);
      assert.equal(locked.body.code, 'CTRL_2FA_REQUIRED', path);
      assert.doesNotMatch(locked.body.error, /Profil/);
    }

    const wrongPassword = await post(
      '/api/ctrl/totp/setup',
      { password: 'kata-sandi-salah' },
      adminCookie,
    );
    assert.equal(wrongPassword.status, 401);
    assert.equal(wrongPassword.body.code, 'CTRL_2FA_PASSWORD_INVALID');

    const setup = await post('/api/ctrl/totp/setup', { password: PW }, adminCookie);
    assert.equal(setup.status, 200, JSON.stringify(setup.body));
    assert.match(setup.body.secret, /^[A-Z2-7]+$/);
    assert.match(setup.body.otpauthUri, /^otpauth:\/\/totp\//);

    // 1 kegagalan kata sandi + 4 kode salah = batas username 5.
    for (let i = 0; i < 4; i++) {
      const wrong = await post(
        '/api/ctrl/totp/confirm',
        { code: wrongCode(setup.body.secret) },
        adminCookie,
      );
      assert.equal(wrong.status, 401);
      assert.equal(wrong.body.code, 'CTRL_2FA_CODE_INVALID');
    }
    const limited = await post(
      '/api/ctrl/totp/confirm',
      { code: currentCode(setup.body.secret) },
      adminCookie,
    );
    assert.equal(limited.status, 429, JSON.stringify(limited.body));
    assert.equal(limited.body.code, 'CTRL_2FA_RATE_LIMITED');
    assert.ok(Number(limited.headers.get('retry-after')) > 0);

    // Buka kunci hanya untuk melanjutkan skenario aktivasi tes.
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare('DELETE FROM login_attempts').run();
    } finally {
      db.close();
    }

    const confirm = await post(
      '/api/ctrl/totp/confirm',
      { code: currentCode(setup.body.secret) },
      adminCookie,
    );
    assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
    assert.equal(confirm.body.totp.enabled, true);

    const enabledStatus = await api('/api/ctrl/totp/status', { cookie: adminCookie });
    assert.equal(enabledStatus.body.totp.enabled, true);
    assert.equal(
      (await post('/api/ctrl/totp/setup', { password: PW }, adminCookie)).status,
      409,
    );

    const overview = await api('/api/ctrl/overview', { cookie: adminCookie });
    assert.equal(overview.status, 200, JSON.stringify(overview.body));
    const actions = overview.body.audit.map((entry: any) => entry.action);
    for (const action of [
      'ctrl.totp_access_denied',
      'ctrl.totp_setup_failed',
      'ctrl.totp_setup_started',
      'ctrl.totp_confirm_failed',
      'ctrl.totp_rate_limited',
      'ctrl.totp_enabled',
    ]) {
      assert.ok(actions.includes(action), `audit ${action}`);
    }
    assert.doesNotMatch(JSON.stringify(overview.body), new RegExp(setup.body.secret));
  });
});
