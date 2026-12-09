/**
 * Tes input API key Binance TESTNET dari Pengaturan.
 *
 * Server asli di-spawn dengan DB + file master key sementara.
 * Key yang dipakai PALSU (bukan kredensial sungguhan). Yang dibuktikan:
 * simpan -> status masked tanpa secret bocor, plaintext tidak ada di
 * file DB (terenkripsi at-rest), master key file berizin 600,
 * validasi input buruk + environment live ditolak, tes koneksi jujur
 * gagal untuk key palsu, hapus -> status kosong & mode kembali paper.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Key uji PALSU, format mirip Binance (64 char alfanumerik).
const FAKE_API_KEY = 'FAKEtestnetKEY0123456789abcdefghijklmnopqrstuvwxyzABCDWXYZ';
const FAKE_SECRET = 'FAKEtestnetSECRET9876543210zyxwvutsrqponmlkjihgfedcbaZYXW';

let baseUrl = '';
let server: ChildProcess | null = null;
let serverOutput = '';
let tempDir = '';
let dbPath = '';
let masterKeyFile = '';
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

async function api(
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: any; text: string }> {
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
  return { status: res.status, body, text };
}

const post = (path: string, data: unknown) =>
  api(path, { method: 'POST', body: JSON.stringify(data) });

function assertNoSecretLeak(text: string, label: string): void {
  assert.ok(!text.includes(FAKE_API_KEY), `${label}: API key penuh bocor di respons`);
  assert.ok(!text.includes(FAKE_SECRET), `${label}: secret bocor di respons`);
}

before(async () => {
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  tempDir = await mkdtemp(join(tmpdir(), 'tuyul-trader-cred-test-'));
  dbPath = join(tempDir, 'tuyul-test.db');
  masterKeyFile = join(tempDir, 'master.key');

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(port),
    DB_PATH: dbPath,
    TUYUL_MASTER_KEY_FILE: masterKeyFile,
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
      if (status === 200 && body?.ok === true) {
        // Auth aktif: login dulu, cookie sesi dipakai semua request berikut.
        const login = await post('/api/auth/login', { username: 'nobi', password: TEST_PASSWORD });
        if (login.status !== 200 || !sessionCookie) {
          throw new Error(
            `Login tes gagal (${login.status} ${login.text}). Output:\n${serverOutput}`,
          );
        }
        return;
      }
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

describe('API key testnet dari Pengaturan', () => {
  it('status awal: belum terkonfigurasi, mode paper', async () => {
    const { status, body } = await api('/api/exchange-credentials');
    assert.equal(status, 200);
    assert.equal(body.configured, false);
    assert.equal(body.source, null);
    assert.equal(body.environment, 'testnet');
    assert.equal(body.apiKeyLast4, null);
    assert.equal(body.mode, 'paper');

    const health = await api('/api/health');
    assert.equal(health.body.mode, 'paper');
  });

  it('saldo testnet tanpa key: configured false, balances kosong, tanpa angka palsu', async () => {
    const { status, body, text } = await api('/api/testnet-balance');
    assert.equal(status, 200, text);
    assert.equal(body.configured, false);
    assert.equal(body.ok, false);
    assert.equal(body.source, null);
    assert.deepEqual(body.balances, []);
    assert.equal(typeof body.message, 'string');
    assert.ok(body.message.length > 0);
    assert.equal(typeof body.ts, 'string');
  });

  it('validasi input buruk ditolak 400 tanpa echo nilai', async () => {
    const cases: Array<[string, unknown]> = [
      ['body kosong', {}],
      ['key terlalu pendek', { apiKey: 'abc', secretKey: FAKE_SECRET }],
      ['secret kosong', { apiKey: FAKE_API_KEY, secretKey: '' }],
      ['key ada spasi', { apiKey: `${FAKE_API_KEY.slice(0, 20)} ${FAKE_API_KEY.slice(20)}`, secretKey: FAKE_SECRET }],
      ['key bukan string', { apiKey: 12345, secretKey: FAKE_SECRET }],
      ['environment live ditolak', { apiKey: FAKE_API_KEY, secretKey: FAKE_SECRET, environment: 'live' }],
    ];
    for (const [label, data] of cases) {
      const { status, body, text } = await post('/api/exchange-credentials', data);
      assert.equal(status, 400, `${label}: diharapkan 400, dapat ${status} ${text}`);
      assert.equal(typeof body?.error, 'string', label);
      assertNoSecretLeak(text, label);
    }
    const statusAfter = await api('/api/exchange-credentials');
    assert.equal(statusAfter.body.configured, false, 'input buruk tidak boleh tersimpan');
  });

  it('simpan -> status masked (last4), mode testnet, secret tidak bocor', async () => {
    const saved = await post('/api/exchange-credentials', {
      apiKey: FAKE_API_KEY,
      secretKey: FAKE_SECRET,
    });
    assert.equal(saved.status, 200, saved.text);
    assert.equal(saved.body.configured, true);
    assert.equal(saved.body.source, 'settings');
    assert.equal(saved.body.environment, 'testnet');
    assert.equal(saved.body.apiKeyLast4, FAKE_API_KEY.slice(-4));
    assert.equal(saved.body.mode, 'testnet');
    assertNoSecretLeak(saved.text, 'respons simpan');

    const statusRes = await api('/api/exchange-credentials');
    assert.equal(statusRes.body.configured, true);
    assert.equal(statusRes.body.apiKeyLast4, FAKE_API_KEY.slice(-4));
    assertNoSecretLeak(statusRes.text, 'respons status');

    const profile = await api('/api/profile');
    assert.equal(profile.body.exchangeConnected, true);
    assert.equal(profile.body.mode, 'testnet');
    assert.equal(profile.body.exchangeCredentials?.apiKeyLast4, FAKE_API_KEY.slice(-4));
    assertNoSecretLeak(profile.text, 'respons profile');

    const health = await api('/api/health');
    assert.equal(health.body.mode, 'testnet');
  });

  it('plaintext key/secret tidak ada di file DB; master key file izin 600', async () => {
    const chunks: Buffer[] = [await readFile(dbPath)];
    for (const suffix of ['-wal', '-shm', '-journal']) {
      if (existsSync(dbPath + suffix)) chunks.push(await readFile(dbPath + suffix));
    }
    const dbBytes = Buffer.concat(chunks);
    assert.ok(!dbBytes.includes(Buffer.from(FAKE_API_KEY)), 'API key plaintext ditemukan di DB');
    assert.ok(!dbBytes.includes(Buffer.from(FAKE_SECRET)), 'secret plaintext ditemukan di DB');

    const mode = (await stat(masterKeyFile)).mode & 0o777;
    assert.equal(mode, 0o600, `izin master key file harus 600, dapat ${mode.toString(8)}`);
  });

  it('tes koneksi dengan key palsu jujur gagal (geo-block/key ditolak), tanpa bocor', async () => {
    const { status, body, text } = await post('/api/exchange-credentials/test', {});
    assert.equal(status, 200, text);
    assert.equal(body.ok, false, 'key palsu tidak boleh diklaim berhasil');
    assert.equal(typeof body.message, 'string');
    assert.ok(body.message.length > 0);
    assert.equal(body.environment, 'testnet');
    assertNoSecretLeak(text, 'respons tes koneksi');
  });

  it('saldo testnet dengan key palsu: ok false, balances kosong, tanpa angka palsu/bocor', async () => {
    const { status, body, text } = await api('/api/testnet-balance');
    assert.equal(status, 200, text);
    assert.equal(body.configured, true);
    assert.equal(body.source, 'settings');
    assert.equal(body.ok, false, 'key palsu tidak boleh diklaim berhasil');
    assert.deepEqual(body.balances, [], 'gagal tidak boleh membawa angka saldo');
    assert.equal(typeof body.message, 'string');
    assert.ok(body.message.length > 0);
    assert.equal(typeof body.ts, 'string');
    assertNoSecretLeak(text, 'respons saldo testnet');
  });

  it('hapus -> status kosong, mode kembali paper, tes tanpa key 400', async () => {
    const deleted = await api('/api/exchange-credentials', { method: 'DELETE' });
    assert.equal(deleted.status, 200, deleted.text);
    assert.equal(deleted.body.configured, false);
    assert.equal(deleted.body.source, null);
    assert.equal(deleted.body.apiKeyLast4, null);
    assert.equal(deleted.body.mode, 'paper');
    assertNoSecretLeak(deleted.text, 'respons hapus');

    const health = await api('/api/health');
    assert.equal(health.body.mode, 'paper');

    const test = await post('/api/exchange-credentials/test', {});
    assert.equal(test.status, 400);
    assert.equal(typeof test.body?.error, 'string');
  });
});
