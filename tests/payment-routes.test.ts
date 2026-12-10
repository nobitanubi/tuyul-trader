/**
 * Tes integrasi rute pembayaran manual: /ctrl owner-only mengatur
 * QRIS/rekening/paket, klien checkout + upload bukti, isolasi bukti,
 * approve idempoten + expiry Premium berlaku.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { deflateSync } from 'node:zlib';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
import { base32Decode, totpCodeAt } from '../src/server/auth.js';
const PW = 'kata-sandi-pembayaran-tes-123';

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function pngDataUrl(size = 400): string {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc(size * (1 + size * 3), 255);
  for (let y = 0; y < size; y++) raw[y * (1 + size * 3)] = 0;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('tEXt', Buffer.from('Comment\0metadata-rahasia')),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString('base64')}`;
}

let server: ChildProcess | undefined;
let baseUrl = '';
let tempDir = '';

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
  try { body = JSON.parse(text); } catch { /* abaikan */ }
  return { status: res.status, body, text, headers: res.headers };
}
const post = (path: string, body: unknown, cookie?: string) =>
  api(path, { method: 'POST', body: JSON.stringify(body), cookie });
const patch = (path: string, body: unknown, cookie?: string) =>
  api(path, { method: 'PATCH', body: JSON.stringify(body), cookie });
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
async function register(username: string): Promise<string> {
  const res = await post('/api/auth/register', {
    username, password: PW, confirmPassword: PW, acceptTerms: true,
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return cookieOf(res);
}

before(async () => {
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  tempDir = await mkdtemp(join(tmpdir(), 'tuyul-payment-test-'));
  const env: NodeJS.ProcessEnv = {
    ...process.env, PORT: String(port), DB_PATH: join(tempDir, 'tuyul-test.db'),
    TUYUL_MASTER_KEY_FILE: join(tempDir, 'master.key'),
    TUYUL_LOGIN_PASSWORD: PW,
    TUYUL_ADMIN_USERNAMES: 'nobi',
  };
  for (const key of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'VERCEL',
    'BINANCE_TESTNET_API_KEY', 'BINANCE_TESTNET_API_SECRET', 'TUYUL_MASTER_KEY']) delete env[key];
  server = spawn(process.execPath, ['--import', 'tsx', 'src/server/index.ts'], {
    cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try { if ((await api('/api/health')).status === 200) return; } catch { /* belum siap */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('Server tes pembayaran tidak siap');
});
after(async () => {
  server?.kill('SIGTERM');
  await rm(tempDir, { recursive: true, force: true });
});

describe('rute pembayaran manual QRIS/transfer', () => {
  let owner = '';
  let user = '';
  let other = '';
  let planId = 0;
  let paymentId = 0;

  it('checkout belum tersedia sebelum owner konfigurasi; ctrl owner-only', async () => {
    owner = await loginAdmin();
    user = await register('pembeli1');
    other = await register('pembeli2');
    const config = await api('/api/payments/config', { cookie: user });
    assert.equal(config.status, 200);
    assert.equal(config.body.available, false);
    assert.deepEqual(config.body.plans, []);
    assert.equal((await api('/api/ctrl/payments', { cookie: user })).status, 403);
    assert.equal((await api('/api/ctrl/payments')).status, 401);
    assert.equal((await api('/api/payments/config')).status, 401);
  });

  it('owner upload QRIS + rekening + paket; data mengalir ke klien tanpa gambar di config', async () => {
    const settings = await patch('/api/ctrl/payments/settings', {
      qrisImageDataUrl: pngDataUrl(),
      qrisEnabled: true,
      bankEnabled: true,
      bankName: 'Bank Contoh',
      accountNumber: '1234567890',
      accountHolder: 'Pemilik Contoh',
    }, owner);
    assert.equal(settings.status, 200, JSON.stringify(settings.body));
    assert.equal(settings.body.settings.qrisImage.configured, true);
    assert.ok(!JSON.stringify(settings.body).includes('metadata-rahasia'));
    assert.ok(!JSON.stringify(settings.body).includes('data:image'));

    const plan = await post('/api/ctrl/payments/plans', {
      name: 'Premium 30 hari', priceIdr: 99_000, durationDays: 30, active: true, sortOrder: 1,
    }, owner);
    assert.equal(plan.status, 201, JSON.stringify(plan.body));
    planId = plan.body.plan.id;

    const config = await api('/api/payments/config', { cookie: user });
    assert.equal(config.body.available, true);
    assert.equal(config.body.plans[0].priceIdr, 99_000);
    assert.equal(config.body.methods.bank.accountNumber, '1234567890');
    assert.ok(!JSON.stringify(config.body).includes('data:image'), 'config tanpa gambar QRIS');
    const qris = await api('/api/payments/qris-image', { cookie: user });
    assert.equal(qris.status, 200);
    assert.ok(qris.body.imageDataUrl.startsWith('data:image/png;base64,'));
    assert.ok(!qris.body.imageDataUrl.includes(Buffer.from('metadata-rahasia').toString('base64')));
  });

  it('checkout satu pending, bukti terisolasi, approve idempoten memperpanjang sekali', async () => {
    const created = await post('/api/payments', { planId, method: 'qris' }, user);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    paymentId = created.body.payment.id;
    assert.equal(created.body.payment.totalAmountIdr, 99_000 + created.body.payment.uniqueCode);
    const duplicate = await post('/api/payments', { planId, method: 'bank' }, user);
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.body.payment.id, paymentId);

    const proof = await post(`/api/payments/${paymentId}/proof`, { imageDataUrl: pngDataUrl(500) }, user);
    assert.equal(proof.status, 200, JSON.stringify(proof.body));
    assert.equal(proof.body.payment.proof.submitted, true);
    assert.ok(!JSON.stringify(proof.body).includes('data:image'));

    // User lain tidak bisa melihat/membatalkan pembayaran ini.
    assert.equal((await api('/api/payments', { cookie: other })).body.items.length, 0);
    assert.equal((await post(`/api/payments/${paymentId}/cancel`, {}, other)).status, 404);
    assert.equal((await api(`/api/ctrl/payments/${paymentId}/proof`, { cookie: user })).status, 403);

    const ctrlProof = await api(`/api/ctrl/payments/${paymentId}/proof`, { cookie: owner });
    assert.equal(ctrlProof.status, 200);
    assert.ok(ctrlProof.body.imageDataUrl.startsWith('data:image/png;base64,'));

    const approved = await post(`/api/ctrl/payments/${paymentId}/review`,
      { decision: 'approved', note: 'cocok' }, owner);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.payment.status, 'approved');
    assert.equal(approved.body.entitlement.tier.key, 'premium');
    const expiry1 = approved.body.entitlement.tier.expiresAt;
    assert.ok(expiry1);

    const again = await post(`/api/ctrl/payments/${paymentId}/review`,
      { decision: 'approved' }, owner);
    assert.equal(again.status, 200);
    assert.equal(again.body.entitlement.tier.expiresAt, expiry1, 'approve ulang tidak memperpanjang');
    const flip = await post(`/api/ctrl/payments/${paymentId}/review`,
      { decision: 'rejected' }, owner);
    assert.equal(flip.status, 409);

    const profile = await api('/api/profile', { cookie: user });
    assert.equal(profile.body.entitlement.tier.key, 'premium');
    assert.equal(profile.body.entitlement.tier.expiresAt, expiry1);
    const overview = await api('/api/ctrl/overview', { cookie: owner });
    assert.ok(overview.body.audit.some((a: any) => a.action === 'payment.approved'));
    assert.ok(!JSON.stringify(overview.body).includes('data:image'));
  });

  it('upload bukan gambar ditolak; reject dengan catatan', async () => {
    const created = await post('/api/payments', { planId, method: 'bank' }, other);
    assert.equal(created.status, 201);
    const id = created.body.payment.id;
    const badProof = await post(`/api/payments/${id}/proof`,
      { imageDataUrl: 'data:image/png;base64,aGVsbG8=' }, other);
    assert.equal(badProof.status, 400);
    const proof = await post(`/api/payments/${id}/proof`, { imageDataUrl: pngDataUrl() }, other);
    assert.equal(proof.status, 200);
    const rejected = await post(`/api/ctrl/payments/${id}/review`,
      { decision: 'rejected', note: 'nominal tidak cocok' }, owner);
    assert.equal(rejected.status, 200);
    assert.equal(rejected.body.payment.reviewNote, 'nominal tidak cocok');
    const mine = await api('/api/payments', { cookie: other });
    assert.equal(mine.body.items[0].status, 'rejected');
  });
});
