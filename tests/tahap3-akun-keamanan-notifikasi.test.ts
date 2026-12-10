/**
 * Tes tahap 3 Tuyul Trader: akun/keamanan/notifikasi.
 * - Unit: notifikasi in-app (preferensi/dedupe), Web Push
 *   (enkripsi aes128gcm bisa didekripsi penerima, JWT VAPID valid,
 *   outbox + subscription mati), TOTP (setup/konfirmasi/replay).
 * - API server asli: persetujuan wajib, kode pemulihan reset,
 *   sesi/riwayat, ekspor, hapus akun, kuota bot, CSRF/Origin/CSP,
 *   pusat notifikasi + preferensi + subscribe push.
 * Semua nilai palsu khusus tes. Live tetap terkunci.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  createDecipheriv, createECDH, createPublicKey, generateKeyPairSync,
  hkdfSync, verify as cryptoVerify,
} from 'node:crypto';
import { createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initDb } from '../src/server/index.js';
import {
  base32Decode, confirmTotp, registerAccount, setupTotp, totpCodeAt,
  verifySecondFactor,
} from '../src/server/auth.js';
import {
  createNotification, encryptPushPayload, listNotifications,
  notificationPreferences, processPushOutbox, savePushSubscription,
  setNotificationPreferences, vapidAuthorization,
} from '../src/server/notifications.js';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PW = 'kata-sandi-tahap3-tes-123';
const PW2 = 'kata-sandi-tahap3-baru-456';

// ------------------------------------------------------------ unit

describe('unit notifikasi + web push + totp', () => {
  it('notifikasi in-app: preferensi jenis, dedupe, isolasi akun', () => {
    const db = new DatabaseSync(':memory:');
    initDb(db);
    const reg = registerAccount(db, 'unituser', PW, PW, true);
    assert.equal(reg.ok, true);
    if (!reg.ok) return;
    const uid = reg.account.id;
    assert.equal(reg.recoveryCodes.length, 8);

    const n1 = createNotification(db, {
      userId: uid, kind: 'take_profit', title: 'TP BTC', body: 'tersentuh',
      dedupeKey: 'tp:1',
    });
    assert.ok(n1);
    assert.equal(createNotification(db, {
      userId: uid, kind: 'take_profit', title: 'TP lagi', dedupeKey: 'tp:1',
    }), null, 'dedupe mencegah duplikat');
    setNotificationPreferences(db, uid, { error: false });
    assert.equal(notificationPreferences(db, uid).error, false);
    assert.equal(createNotification(db, {
      userId: uid, kind: 'error', title: 'Error dimatikan',
    }), null, 'preferensi jenis mati = tidak dibuat');
    setNotificationPreferences(db, uid, { enabled: false });
    assert.equal(createNotification(db, {
      userId: uid, kind: 'stop', title: 'Stop dimatikan master',
    }), null, 'saklar utama mati = tidak dibuat');
    const list = listNotifications(db, uid);
    assert.equal(list.items.length, 1);
    assert.equal(list.unread, 1);
    assert.equal(listNotifications(db, uid + 999).items.length, 0, 'isolasi akun');
    db.close();
  });

  it('web push: payload aes128gcm terdekripsi penerima + JWT VAPID valid + outbox', async () => {
    // Pasangan VAPID + subscription penerima, semua dibuat lokal tes.
    const vapid = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pubJwk = vapid.publicKey.export({ format: 'jwk' }) as { x: string; y: string };
    const privJwk = vapid.privateKey.export({ format: 'jwk' }) as { d: string };
    const vapidPublic = Buffer.concat([
      Buffer.from([4]), Buffer.from(pubJwk.x, 'base64url'), Buffer.from(pubJwk.y, 'base64url'),
    ]).toString('base64url');
    process.env.VAPID_PUBLIC_KEY = vapidPublic;
    process.env.VAPID_PRIVATE_KEY = privJwk.d;
    process.env.VAPID_SUBJECT = 'mailto:tes@example.com';
    try {
      // Web Push fitur Premium: beri Premium dulu (kuota testnet tetap
    // dibatasi env TUYUL_MAX_BOTS_PER_ACCOUNT=2 untuk tes kuota).
    {
      const db = new DatabaseSync(dbPath);
      db.prepare("UPDATE users SET tier = 'Premium', tier_granted_at = ? WHERE username = 'utama'")
        .run(new Date().toISOString());
      db.close();
    }
    const receiver = createECDH('prime256v1');
      const receiverPublic = receiver.generateKeys();
      const authSecret = Buffer.from('0123456789abcdef');
      const p256dh = receiverPublic.toString('base64url');
      const auth = authSecret.toString('base64url');

      // Dekripsi manual RFC 8291 sebagai penerima.
      const body = encryptPushPayload('{"title":"Halo"}', p256dh, auth);
      const salt = body.subarray(0, 16);
      const idLen = body[20];
      const senderPublic = body.subarray(21, 21 + idLen);
      const ciphertext = body.subarray(21 + idLen);
      const shared = receiver.computeSecret(senderPublic);
      const ikm = Buffer.from(hkdfSync('sha256', shared, authSecret,
        Buffer.concat([Buffer.from('WebPush: info\0'), receiverPublic, senderPublic]), 32));
      const cek = Buffer.from(hkdfSync('sha256', ikm, salt,
        Buffer.from('Content-Encoding: aes128gcm\0'), 16));
      const nonce = Buffer.from(hkdfSync('sha256', ikm, salt,
        Buffer.from('Content-Encoding: nonce\0'), 12));
      const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
      decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
      const plain = Buffer.concat([
        decipher.update(ciphertext.subarray(0, ciphertext.length - 16)),
        decipher.final(),
      ]);
      assert.equal(plain[plain.length - 1], 2, 'delimiter record terakhir');
      assert.equal(plain.subarray(0, plain.length - 1).toString(), '{"title":"Halo"}');

      // JWT VAPID terverifikasi kunci publik.
      const header = vapidAuthorization('https://fcm.googleapis.com/x', {
        publicKey: vapidPublic, privateKey: privJwk.d, subject: 'mailto:tes@example.com',
      });
      const jwt = header.match(/t=([^,]+)/)?.[1] ?? '';
      const [h, c, sig] = jwt.split('.');
      const claims = JSON.parse(Buffer.from(c, 'base64url').toString());
      assert.equal(claims.aud, 'https://fcm.googleapis.com');
      assert.ok(cryptoVerify('sha256', Buffer.from(`${h}.${c}`),
        { key: createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: pubJwk.x, y: pubJwk.y }, format: 'jwk' }), dsaEncoding: 'ieee-p1363' },
        Buffer.from(sig, 'base64url')));

      // Outbox: kirim via fetch palsu, lalu subscription mati dibersihkan.
      const db = new DatabaseSync(':memory:');
      initDb(db);
      const reg = registerAccount(db, 'pushuser', PW, PW, true);
      assert.equal(reg.ok, true);
      if (!reg.ok) return;
      // Web Push fitur Premium (selain kind security).
      db.prepare("UPDATE users SET tier = 'Premium', tier_granted_at = ? WHERE id = ?")
        .run(new Date().toISOString(), reg.account.id);
      const saved = savePushSubscription(db, reg.account.id, {
        endpoint: 'https://fcm.googleapis.com/sub/1', keys: { p256dh, auth },
      });
      assert.equal(saved.ok, true);
      createNotification(db, { userId: reg.account.id, kind: 'stop_loss', title: 'SL', body: 'kena' });
      const calls: { url: string; headers: Record<string, string> }[] = [];
      const sent = await processPushOutbox(db, {
        resolver: async () => [{ address: '142.250.1.1' }],
        fetchFn: (async (url: string, init: { headers: Record<string, string> }) => {
          calls.push({ url, headers: init.headers });
          return new Response(null, { status: 201 });
        }) as never,
      });
      assert.equal(sent.sent, 1);
      assert.equal(calls[0].headers['Content-Encoding'], 'aes128gcm');
      assert.match(calls[0].headers.Authorization, /^vapid t=/);
      createNotification(db, { userId: reg.account.id, kind: 'stop', title: 'Stop' });
      const gone = await processPushOutbox(db, {
        resolver: async () => [{ address: '142.250.1.1' }],
        fetchFn: (async () => new Response(null, { status: 410 })) as never,
      });
      assert.equal(gone.failed, 1);
      const subs = db.prepare('SELECT COUNT(*) AS c FROM push_subscriptions').get() as { c: number };
      assert.equal(subs.c, 0, 'subscription 410 dihapus');
      db.close();
    } finally {
      delete process.env.VAPID_PUBLIC_KEY;
      delete process.env.VAPID_PRIVATE_KEY;
      delete process.env.VAPID_SUBJECT;
    }
  });

  it('totp: setup, konfirmasi, replay ditolak, kode pemulihan jadi faktor kedua', () => {
    process.env.TUYUL_MASTER_KEY = 'ab'.repeat(32);
    try {
      const db = new DatabaseSync(':memory:');
      initDb(db);
      const reg = registerAccount(db, 'totpuser', PW, PW, true);
      assert.equal(reg.ok, true);
      if (!reg.ok) return;
      const setup = setupTotp(db, reg.account);
      assert.match(setup.otpauthUri, /^otpauth:\/\/totp\//);
      const secret = base32Decode(setup.secret);
      const counter = Math.floor(Date.now() / 30_000);
      assert.equal(confirmTotp(db, reg.account.id, '000000').ok, false);
      assert.equal(confirmTotp(db, reg.account.id, totpCodeAt(secret, counter)).ok, true);
      assert.equal(verifySecondFactor(db, reg.account.id, totpCodeAt(secret, counter)), false,
        'kode yang sama tidak bisa replay');
      assert.equal(verifySecondFactor(db, reg.account.id, totpCodeAt(secret, counter + 1)), true);
      assert.equal(verifySecondFactor(db, reg.account.id, reg.recoveryCodes[0]), true,
        'kode pemulihan diterima sebagai faktor kedua');
      assert.equal(verifySecondFactor(db, reg.account.id, reg.recoveryCodes[0]), false,
        'kode pemulihan sekali pakai');
      db.close();
    } finally {
      delete process.env.TUYUL_MASTER_KEY;
    }
  });
});

// ------------------------------------------------------------ API

let baseUrl = '';
let server: ChildProcess | null = null;
let tempDir = '';
let dbPath = '';

async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      resolvePort(typeof address === 'object' && address ? address.port : 0);
      probe.close();
    });
  });
}

interface ApiResponse { status: number; body: any; headers: Headers }
async function api(path: string, init: RequestInit & { cookie?: string } = {}): Promise<ApiResponse> {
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
  try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text }; }
  return { status: res.status, body, headers: res.headers };
}
const post = (path: string, data: unknown, cookie?: string, headers?: Record<string, string>) =>
  api(path, { method: 'POST', body: JSON.stringify(data), cookie, headers });
const cookieOf = (res: ApiResponse): string => {
  const setCookie = res.headers.get('set-cookie');
  assert.ok(setCookie, 'Set-Cookie wajib ada');
  return setCookie.split(';')[0];
};

before(async () => {
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  tempDir = await mkdtemp(join(tmpdir(), 'tuyul-tahap3-test-'));
  dbPath = join(tempDir, 'tuyul-test.db');
  const vapid = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pubJwk = vapid.publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  const privJwk = vapid.privateKey.export({ format: 'jwk' }) as { d: string };
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(port),
    DB_PATH: dbPath,
    TUYUL_MASTER_KEY_FILE: join(tempDir, 'master.key'),
    TUYUL_LOGIN_PASSWORD: PW,
    TUYUL_MAX_BOTS_PER_ACCOUNT: '2',
    VAPID_PUBLIC_KEY: Buffer.concat([
      Buffer.from([4]), Buffer.from(pubJwk.x, 'base64url'), Buffer.from(pubJwk.y, 'base64url'),
    ]).toString('base64url'),
    VAPID_PRIVATE_KEY: privJwk.d,
    VAPID_SUBJECT: 'mailto:tes@example.com',
  };
  for (const key of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'VERCEL',
    'BINANCE_TESTNET_API_KEY', 'BINANCE_TESTNET_API_SECRET', 'TUYUL_MASTER_KEY']) {
    delete env[key];
  }
  server = spawn(process.execPath, ['--import', 'tsx', 'src/server/index.ts'], {
    cwd: projectRoot, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const { status } = await api('/api/health');
      if (status === 200) return;
    } catch { /* belum siap */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('Server tes tahap3 tidak siap');
});

after(async () => {
  server?.kill('SIGTERM');
  await rm(tempDir, { recursive: true, force: true });
});

describe('API akun/keamanan/notifikasi tahap 3', () => {
  let cookie = '';
  let recoveryCodes: string[] = [];

  it('daftar tanpa persetujuan ditolak; dengan persetujuan dapat kode pemulihan sekali tampil', async () => {
    const noConsent = await post('/api/auth/register', {
      username: 'utama', password: PW, confirmPassword: PW,
    });
    assert.equal(noConsent.status, 400);
    const reg = await post('/api/auth/register', {
      username: 'utama', password: PW, confirmPassword: PW, acceptTerms: true,
    });
    assert.equal(reg.status, 201);
    assert.equal(reg.body.recoveryCodes.length, 8);
    recoveryCodes = reg.body.recoveryCodes;
    cookie = cookieOf(reg);
    const me = await api('/api/auth/me', { cookie });
    assert.equal(me.body.consent.needsConsent, false);
    assert.ok(me.headers.get('content-security-policy')?.includes("default-src 'none'"));
  });

  it('CSRF/Origin eksplisit: origin asing & sec-fetch cross-site & content-type salah ditolak', async () => {
    const cross = await post('/api/kill-switch', { enabled: false }, cookie,
      { origin: 'https://jahat.example.com' });
    assert.equal(cross.status, 403);
    const fetchSite = await post('/api/kill-switch', { enabled: false }, cookie,
      { 'sec-fetch-site': 'cross-site' });
    assert.equal(fetchSite.status, 403);
    const wrongType = await fetch(`${baseUrl}/api/kill-switch`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain', cookie },
      body: 'enabled=true',
    });
    assert.equal(wrongType.status, 415);
    const sameOrigin = await post('/api/kill-switch', { enabled: false }, cookie,
      { origin: baseUrl });
    assert.equal(sameOrigin.status, 200);
  });

  it('pusat notifikasi: event stop, preferensi, tandai dibaca, push subscribe', async () => {
    const kill = await post('/api/kill-switch', { enabled: true }, cookie);
    assert.equal(kill.status, 200);
    await post('/api/kill-switch', { enabled: false }, cookie);
    const list = await api('/api/notifications', { cookie });
    assert.equal(list.status, 200);
    assert.ok(list.body.items.some((n: any) => n.kind === 'stop'));
    assert.ok(list.body.unread >= 1);
    assert.equal(list.body.push.configured, true);
    assert.ok(list.body.push.publicKey);
    const badPref = await api('/api/notifications/preferences', {
      method: 'PATCH', body: JSON.stringify({ ngawur: true }), cookie,
    });
    assert.equal(badPref.status, 400);
    const pref = await api('/api/notifications/preferences', {
      method: 'PATCH', body: JSON.stringify({ error: false }), cookie,
    });
    assert.equal(pref.body.preferences.error, false);
    const readAll = await post('/api/notifications/read-all', {}, cookie);
    assert.equal(readAll.body.unread, 0);

    // Web Push fitur Premium: beri Premium dulu (kuota testnet tetap
    // dibatasi env TUYUL_MAX_BOTS_PER_ACCOUNT=2 untuk tes kuota).
    {
      const db = new DatabaseSync(dbPath);
      db.prepare("UPDATE users SET tier = 'Premium', tier_granted_at = ? WHERE username = 'utama'")
        .run(new Date().toISOString());
      db.close();
    }
    const receiver = createECDH('prime256v1');
    const keys = {
      p256dh: receiver.generateKeys().toString('base64url'),
      auth: Buffer.from('0123456789abcdef').toString('base64url'),
    };
    const privateEndpoint = await post('/api/notifications/push/subscribe',
      { endpoint: 'https://127.0.0.1/push', keys }, cookie);
    assert.equal(privateEndpoint.status, 400, 'endpoint privat ditolak (SSRF)');
    const sub = await post('/api/notifications/push/subscribe',
      { endpoint: 'https://fcm.googleapis.com/sub/utama', keys }, cookie);
    assert.equal(sub.status, 200);
    assert.equal(sub.body.push.subscriptions, 1);
    const unsub = await post('/api/notifications/push/unsubscribe',
      { endpoint: 'https://fcm.googleapis.com/sub/utama' }, cookie);
    assert.equal(unsub.body.deleted, true);
  });

  it('kuota bot per akun ditegakkan', async () => {
    for (const pair of ['BTC/USDT', 'ETH/USDT']) {
      const created = await post('/api/bots',
        { pair, strategy: 'scalping', capitalIdr: 1_000_000, risk: 'sedang' }, cookie);
      assert.equal(created.status, 201, JSON.stringify(created.body));
    }
    const third = await post('/api/bots',
      { pair: 'SOL/USDT', strategy: 'scalping', capitalIdr: 1_000_000, risk: 'sedang' }, cookie);
    assert.equal(third.status, 409);
    assert.match(third.body.error, /Kuota bot/);
  });

  it('sesi: daftar, cabut sesi lain, riwayat login', async () => {
    const second = await post('/api/auth/login', { username: 'utama', password: PW });
    assert.equal(second.status, 200);
    const secondCookie = cookieOf(second);
    const sessions = await api('/api/auth/sessions', { cookie });
    assert.ok(sessions.body.sessions.length >= 2);
    assert.ok(sessions.body.sessions.some((s: any) => s.current));
    assert.ok(sessions.body.sessions.every((s: any) => s.id.length === 16),
      'hanya ID pendek sesi yang keluar');
    const revoke = await post('/api/auth/sessions/revoke-others', {}, cookie);
    assert.ok(revoke.body.revoked >= 1);
    const meSecond = await api('/api/auth/me', { cookie: secondCookie });
    assert.equal(meSecond.body.authenticated, false, 'sesi lain benar-benar dicabut');
    const history = await api('/api/auth/login-history', { cookie });
    const events = history.body.items.map((i: any) => i.event);
    assert.ok(events.includes('register') && events.includes('login'));
  });

  it('ekspor data pribadi tanpa hash kata sandi/secret', async () => {
    const res = await api('/api/account/export', { cookie });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-disposition') ?? '', /attachment/);
    assert.equal(res.body.account.username, 'utama');
    assert.equal(res.body.bots.length, 2);
    const raw = JSON.stringify(res.body);
    assert.ok(!raw.includes('password_hash') && !raw.includes('scrypt$'));
    assert.ok(!raw.includes(recoveryCodes[0]), 'kode pemulihan tidak ikut ekspor');
  });

  it('2FA API: login butuh kode setelah aktif', async () => {
    const setup = await post('/api/auth/totp/setup', { password: PW }, cookie);
    assert.equal(setup.status, 200, JSON.stringify(setup.body));
    const secret = base32Decode(setup.body.secret);
    const counter = Math.floor(Date.now() / 30_000);
    const confirm = await post('/api/auth/totp/confirm',
      { code: totpCodeAt(secret, counter) }, cookie);
    assert.equal(confirm.status, 200);
    const noCode = await post('/api/auth/login', { username: 'utama', password: PW });
    assert.equal(noCode.status, 401);
    assert.equal(noCode.body.requiresTotp, true);
    const withCode = await post('/api/auth/login', {
      username: 'utama', password: PW, totpCode: totpCodeAt(secret, counter + 1),
    });
    assert.equal(withCode.status, 200, JSON.stringify(withCode.body));
    cookie = cookieOf(withCode);
  });

  it('reset kata sandi kode pemulihan: sekali pakai, sesi dicabut, 2FA mati', async () => {
    const wrong = await post('/api/auth/reset-password', {
      username: 'utama', recoveryCode: 'AAAA-AAAA-AAAA-AAAA', newPassword: PW2,
    });
    assert.equal(wrong.status, 401);
    const reset = await post('/api/auth/reset-password', {
      username: 'utama', recoveryCode: recoveryCodes[0], newPassword: PW2,
    });
    assert.equal(reset.status, 200, JSON.stringify(reset.body));
    const reuse = await post('/api/auth/reset-password', {
      username: 'utama', recoveryCode: recoveryCodes[0], newPassword: PW,
    });
    assert.equal(reuse.status, 401, 'kode tidak bisa dipakai dua kali');
    const meOld = await api('/api/auth/me', { cookie });
    assert.equal(meOld.body.authenticated, false, 'semua sesi lama dicabut');
    const loginNew = await post('/api/auth/login', { username: 'utama', password: PW2 });
    assert.equal(loginNew.status, 200, 'login kata sandi baru tanpa 2FA (dimatikan reset)');
    cookie = cookieOf(loginNew);
    const security = await api('/api/auth/security', { cookie });
    assert.equal(security.body.totp.enabled, false);
    assert.equal(security.body.recoveryCodesRemaining, 7);
  });

  it('hapus akun: posisi terbuka menghalangi, lalu terhapus permanen', async () => {
    const reg = await post('/api/auth/register', {
      username: 'hapususer', password: PW, confirmPassword: PW, acceptTerms: true,
    });
    assert.equal(reg.status, 201);
    const delCookie = cookieOf(reg);
    const bot = await post('/api/bots',
      { pair: 'BTC/USDT', strategy: 'scalping', capitalIdr: 1_000_000, risk: 'sedang' },
      delCookie);
    assert.equal(bot.status, 201);
    const db = new DatabaseSync(dbPath);
    db.prepare(
      `INSERT INTO positions (bot_id, pair, side, quantity, entry_price, status, opened_at)
       VALUES (?, 'BTC/USDT', 'LONG', 0.01, 100000000, 'open', ?)`,
    ).run(bot.body.bot.id, new Date().toISOString());
    db.close();
    const blocked = await post('/api/account/delete',
      { password: PW, confirmUsername: 'hapususer' }, delCookie);
    assert.equal(blocked.status, 409);
    const db2 = new DatabaseSync(dbPath);
    db2.prepare("DELETE FROM positions WHERE bot_id = ?").run(bot.body.bot.id);
    db2.close();
    const wrongConfirm = await post('/api/account/delete',
      { password: PW, confirmUsername: 'bukan' }, delCookie);
    assert.equal(wrongConfirm.status, 400);
    const deleted = await post('/api/account/delete',
      { password: PW, confirmUsername: 'hapususer' }, delCookie);
    assert.equal(deleted.status, 200);
    const login = await post('/api/auth/login', { username: 'hapususer', password: PW });
    assert.equal(login.status, 401, 'akun terhapus tidak bisa login');
    const me = await api('/api/auth/me', { cookie: delCookie });
    assert.equal(me.body.authenticated, false);
  });
});
