/**
 * Tes modul paket/trial/feature-lock Tuyul Trader.
 * Gratis 5 Testnet/0 Live, Trial Live 1 bot 3 hari sekali (aktivasi
 * 423 selama Live global terkunci, tidak terbakar), Premium manual
 * 20 Live + 5 Testnet. Gate server: engine entry per source,
 * backtest/analitik/ekspor/Web Push; keamanan + ekspor akun bebas.
 * Live tetap terkunci (tanpa env toggle).
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createECDH, generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { accountTier } from '../src/server/auth.js';
import {
  accountEntitlement,
  activateTrialLive,
  entryGateBlock,
  liveGlobalEnabled,
} from '../src/server/entitlement.js';
import { manualCloseBotPosition, runEngineTick } from '../src/server/engine.js';
import { initDb } from '../src/server/index.js';
import {
  createNotification,
  processPushOutbox,
} from '../src/server/notifications.js';
import { serializeDb } from '../src/server/store.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
import { base32Decode, totpCodeAt } from '../src/server/auth.js';
const PW = 'kata-sandi-entitlement-tes-123';
const nowIso = () => new Date().toISOString();

function insertUser(
  db: DatabaseSync,
  username: string,
  opts: { premium?: boolean; trialStartedAt?: string | null; trialExpiresAt?: string | null } = {},
): number {
  const inserted = db.prepare(
    `INSERT INTO users (name, username, tier, tier_granted_at, balance_idr,
       trial_live_started_at, trial_live_expires_at, created_at)
     VALUES (?, ?, ?, ?, 10000000, ?, ?, ?)`,
  ).run(
    username, username,
    opts.premium ? 'Premium' : 'Gratis',
    opts.premium ? nowIso() : null,
    opts.trialStartedAt ?? null,
    opts.trialExpiresAt ?? null,
    nowIso(),
  );
  return Number(inserted.lastInsertRowid);
}

function insertBot(
  db: DatabaseSync,
  userId: number,
  opts: { environment?: string; status?: string; pair?: string } = {},
): number {
  const inserted = db.prepare(
    `INSERT INTO bots (user_id, environment, pair, strategy, capital_idr, risk,
       status, take_profit_pct, stop_loss_pct, created_at, updated_at)
     VALUES (?, ?, ?, 'scalping', 1000000, 'sedang', ?, 0.6, 0.3, ?, ?)`,
  ).run(
    userId, opts.environment ?? 'testnet', opts.pair ?? 'BTC/USDT',
    opts.status ?? 'aktif', nowIso(), nowIso(),
  );
  return Number(inserted.lastInsertRowid);
}

/** Riwayat tren naik terkonfirmasi: decide() membuka long di harga 99. */
const UP_HISTORY = [100, 100, 100, 100, 100, 100, 98, 96, 95, 97];
function seedHistory(db: DatabaseSync, botId: number): void {
  db.prepare(
    `INSERT INTO engine_state (bot_id, history_json, realized_pnl_idr, tick_count, last_trade_tick, updated_at)
     VALUES (?, ?, 0, 0, -100, ?)
     ON CONFLICT(bot_id) DO UPDATE SET history_json = excluded.history_json`,
  ).run(botId, JSON.stringify(UP_HISTORY), nowIso());
}

async function withPrice<T>(price: number, fn: () => Promise<T>): Promise<T> {
  const originalFetch = globalThis.fetch;
  const originalRate = process.env.USD_IDR_RATE;
  process.env.USD_IDR_RATE = '16000';
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ price: String(price) }), { status: 200 })) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = originalFetch;
    if (originalRate === undefined) delete process.env.USD_IDR_RATE;
    else process.env.USD_IDR_RATE = originalRate;
  }
}

// ---------------------------------------------------------------- unit
describe('entitlement: kuota split, trial, fitur', () => {
  it('Gratis 5/0, Premium 5/20, trial aktif 1 Live, trial tidak menambah Premium', () => {
    const db = new DatabaseSync(':memory:');
    initDb(db);
    const gratis = insertUser(db, 'gratis1');
    insertBot(db, gratis);
    insertBot(db, gratis, { environment: 'live' });
    let ent = accountEntitlement(db, gratis);
    assert.deepEqual(
      [ent.quotas.testnet.max, ent.quotas.testnet.used, ent.quotas.live.max, ent.quotas.live.used, ent.quotas.live.overQuota],
      [5, 1, 0, 1, true],
    );
    assert.equal(ent.trial.status, 'available');
    assert.equal(ent.trial.canActivate, false, 'Live global terkunci');
    assert.equal(ent.live.globalEnabled, false);
    assert.equal(ent.live.globalLocked, true);
    assert.equal(ent.live.canCreateLive, false);
    assert.equal(ent.live.canExecute, false);
    assert.equal(liveGlobalEnabled(), false);
    for (const feature of Object.values(ent.features)) assert.equal(feature.allowed, false);
    // accountTier kompatibilitas lama dari sumber yang sama.
    const tier = accountTier(db, gratis);
    assert.deepEqual([tier.key, tier.label, tier.maxBots, tier.usedBots], ['gratis', 'Gratis', 5, 2]);
    assert.equal(tier.entitlement.trial.status, 'available');
    assert.equal(tier.quotas.live.max, 0);

    const premium = insertUser(db, 'premium1', {
      premium: true,
      trialStartedAt: new Date(Date.now() - 1000).toISOString(),
      trialExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    ent = accountEntitlement(db, premium);
    assert.deepEqual([ent.quotas.testnet.max, ent.quotas.live.max], [5, 20], 'trial tidak menambah Premium');
    assert.equal(ent.trial.status, 'not_applicable');
    for (const feature of Object.values(ent.features)) assert.equal(feature.allowed, true);
    assert.equal(accountTier(db, premium).maxBots, 20);

    const trial = insertUser(db, 'trial1', {
      trialStartedAt: new Date(Date.now() - 1000).toISOString(),
      trialExpiresAt: new Date(Date.now() + 72 * 3_600_000).toISOString(),
    });
    ent = accountEntitlement(db, trial);
    assert.equal(ent.trial.status, 'active');
    assert.equal(ent.quotas.live.max, 1);
    assert.equal(ent.features.worker24.allowed, true, 'worker khusus bot Live selama trial');
    assert.equal(ent.features.webPush.allowed, false, 'trial bukan Premium');
    assert.equal(ent.features.backtestAdvanced.allowed, false);

    const expired = insertUser(db, 'expired1', {
      trialStartedAt: new Date(Date.now() - 4 * 86_400_000).toISOString(),
      trialExpiresAt: new Date(Date.now() - 86_400_000).toISOString(),
    });
    ent = accountEntitlement(db, expired);
    assert.equal(ent.trial.status, 'expired');
    assert.equal(ent.quotas.live.max, 0);
    assert.equal(ent.trial.canActivate, false);
    db.close();
  });

  it('aktivasi trial terkunci 423 tanpa terbakar; seeded aktif idempoten', () => {
    const db = new DatabaseSync(':memory:');
    initDb(db);
    const user = insertUser(db, 'aktivasi1');
    const locked = activateTrialLive(db, user);
    assert.equal(locked.ok, false);
    if (!locked.ok) assert.equal(locked.status, 423);
    const row = db.prepare(
      'SELECT trial_live_started_at, trial_live_expires_at FROM users WHERE id = ?',
    ).get(user) as { trial_live_started_at: string | null; trial_live_expires_at: string | null };
    assert.deepEqual([row.trial_live_started_at, row.trial_live_expires_at], [null, null], 'trial tidak terbakar');

    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    db.prepare(
      'UPDATE users SET trial_live_started_at = ?, trial_live_expires_at = ? WHERE id = ?',
    ).run(new Date(Date.now() - 1000).toISOString(), expiresAt, user);
    const again = activateTrialLive(db, user);
    assert.equal(again.ok, true);
    if (again.ok) assert.equal(again.alreadyActive, true);
    assert.equal(again.entitlement.trial.expiresAt, expiresAt, 'tidak diperpanjang');
    db.close();
  });

  it('snapshot lama: kolom trial/environment/last_verified termigrasi + round-trip', () => {
    const source = new DatabaseSync(':memory:');
    initDb(source);
    const user = insertUser(source, 'snapshot1');
    insertBot(source, user);
    source.prepare(
      `INSERT INTO exchange_credentials
         (user_id, environment, api_key_enc, secret_enc, api_key_last4, created_at, updated_at)
       VALUES (?, 'testnet', 'enc', 'enc', 'WXYZ', ?, ?)`,
    ).run(user, nowIso(), nowIso());
    const snapshot = serializeDb(source);
    source.close();
    // Simulasikan snapshot lama sebelum modul paket.
    for (const row of snapshot.users) {
      delete row.trial_live_started_at;
      delete row.trial_live_expires_at;
      delete row.trial_live_reset_at;
      delete row.trial_live_reset_count;
    }
    for (const row of snapshot.bots) delete row.environment;
    for (const row of snapshot.exchange_credentials) delete row.last_verified_at;

    const db = new DatabaseSync(':memory:');
    initDb(db, snapshot);
    const bot = db.prepare('SELECT environment FROM bots WHERE user_id = ?').get(user) as { environment: string };
    assert.equal(bot.environment, 'testnet', 'bot lama = testnet');
    const ent = accountEntitlement(db, user);
    assert.equal(ent.trial.status, 'available');
    assert.equal(ent.quotas.testnet.used, 1);
    const roundTrip = serializeDb(db);
    assert.ok('trial_live_started_at' in roundTrip.users[0]);
    assert.ok('environment' in roundTrip.bots[0]);
    assert.ok('last_verified_at' in roundTrip.exchange_credentials[0]);
    // CHECK environment ditegakkan skema.
    assert.throws(() => insertBot(db, user, { environment: 'ngawur' }));
    db.close();
  });

  it('entryGateBlock: worker Gratis exit-only, Premium/trial, over-kuota', () => {
    const db = new DatabaseSync(':memory:');
    initDb(db);
    const gratis = accountEntitlement(db, insertUser(db, 'gategratis'));
    assert.equal(entryGateBlock({ entitlement: gratis, environment: 'testnet', source: 'dashboard', botRankInEnvironment: 1 }), null);
    assert.equal(entryGateBlock({ entitlement: gratis, environment: 'testnet', source: 'cron', botRankInEnvironment: 1 }), null);
    assert.equal(entryGateBlock({ entitlement: gratis, environment: 'testnet', source: 'worker', botRankInEnvironment: 1 })?.code, 'worker24_locked');
    assert.equal(entryGateBlock({ entitlement: gratis, environment: 'testnet', source: 'dashboard', botRankInEnvironment: 6 })?.code, 'over_quota');
    assert.equal(entryGateBlock({ entitlement: gratis, environment: 'live', source: 'dashboard', botRankInEnvironment: 1 })?.code, 'live_global_locked');

    const premium = accountEntitlement(db, insertUser(db, 'gatepremium', { premium: true }));
    assert.equal(entryGateBlock({ entitlement: premium, environment: 'testnet', source: 'worker', botRankInEnvironment: 5 }), null);
    assert.equal(entryGateBlock({ entitlement: premium, environment: 'testnet', source: 'worker', botRankInEnvironment: 6 })?.code, 'over_quota');

    const trial = accountEntitlement(db, insertUser(db, 'gatetrial', {
      trialStartedAt: new Date(Date.now() - 1000).toISOString(),
      trialExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    }));
    assert.equal(entryGateBlock({ entitlement: trial, environment: 'testnet', source: 'worker', botRankInEnvironment: 1 })?.code, 'worker24_locked', 'trial worker hanya bot Live');
    assert.equal(entryGateBlock({ entitlement: trial, environment: 'live', source: 'worker', botRankInEnvironment: 1 })?.code, 'live_global_locked', 'kunci global di atas trial');
    db.close();
  });
});

// --------------------------------------------------------------- engine
describe('engine gate paket/trial/worker', () => {
  it('trial habis: entry Live diblokir + audit dedupe, tanpa order', async () => {
    const db = new DatabaseSync(':memory:');
    initDb(db);
    const user = insertUser(db, 'engexpired', {
      trialStartedAt: new Date(Date.now() - 4 * 86_400_000).toISOString(),
      trialExpiresAt: new Date(Date.now() - 86_400_000).toISOString(),
    });
    const bot = insertBot(db, user, { environment: 'live' });
    seedHistory(db, bot);
    await withPrice(99, async () => {
      const first = await runEngineTick(db, { userId: user, source: 'dashboard' });
      assert.equal(first.source, 'dashboard');
      assert.equal(first.entryBlocked, 1);
      assert.equal(first.exitOnlyBots, 1);
      assert.equal(first.orders, 0);
      await runEngineTick(db, { userId: user, source: 'dashboard' });
    });
    const audits = db.prepare(
      "SELECT detail FROM audit_log WHERE action = 'entry_blocked'",
    ).all() as { detail: string }[];
    assert.equal(audits.length, 1, 'audit entry_blocked ter-dedupe');
    assert.equal(JSON.parse(audits[0].detail).code, 'live_global_locked');
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM orders').get() as { c: number }).c, 0);
    db.close();
  });

  it('bot jeda berposisi + entry terblokir: dipilih exit-only, TP tetap menutup', async () => {
    const db = new DatabaseSync(':memory:');
    initDb(db);
    const user = insertUser(db, 'engjeda', {
      trialStartedAt: new Date(Date.now() - 4 * 86_400_000).toISOString(),
      trialExpiresAt: new Date(Date.now() - 86_400_000).toISOString(),
    });
    const bot = insertBot(db, user, { environment: 'live', status: 'jeda' });
    seedHistory(db, bot);
    // Posisi long entry Rp1.580.000; harga 100 USDT x 16.000 = Rp1.600.000 (+1,27% > TP 0,6%).
    db.prepare(
      `INSERT INTO positions (bot_id, pair, side, quantity, entry_price, status, opened_at)
       VALUES (?, 'BTC/USDT', 'LONG', 0.001, 1580000, 'open', ?)`,
    ).run(bot, nowIso());
    const summary = await withPrice(100, () =>
      runEngineTick(db, { userId: user, source: 'worker' }));
    assert.equal(summary.botsChecked, 1, 'bot jeda berposisi tetap dipilih');
    assert.equal(summary.exitOnlyBots, 1);
    assert.equal(summary.orders, 1, 'exit TP jalan walau trial habis');
    const pos = db.prepare('SELECT status FROM positions WHERE bot_id = ?').get(bot) as { status: string };
    assert.equal(pos.status, 'closed');
    db.close();
  });

  it('worker Gratis Testnet exit-only vs dashboard entry; Premium worker entry', async () => {
    for (const [username, premium, source, expectedOrders, expectedBlocked] of [
      ['engworkergratis', false, 'worker', 0, 1],
      ['engdashgratis', false, 'dashboard', 1, 0],
      ['engcron', false, 'cron', 1, 0],
      ['engworkerpremium', true, 'worker', 1, 0],
    ] as const) {
      const db = new DatabaseSync(':memory:');
      initDb(db);
      const user = insertUser(db, username, { premium });
      const bot = insertBot(db, user);
      seedHistory(db, bot);
      const summary = await withPrice(99, () =>
        runEngineTick(db, { userId: user, source }));
      assert.equal(summary.source, source, username);
      assert.equal(summary.orders, expectedOrders, username);
      assert.equal(summary.entryBlocked, expectedBlocked, username);
      db.close();
    }
  });

  it('over-kuota: bot peringkat ke-6 exit-only, grandfather tidak dihapus', async () => {
    const db = new DatabaseSync(':memory:');
    initDb(db);
    const user = insertUser(db, 'engover');
    for (let i = 0; i < 5; i++) insertBot(db, user, { status: 'jeda' });
    const sixth = insertBot(db, user);
    seedHistory(db, sixth);
    const summary = await withPrice(99, () =>
      runEngineTick(db, { userId: user, source: 'dashboard' }));
    assert.equal(summary.entryBlocked, 1);
    assert.equal(summary.orders, 0);
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS c FROM bots WHERE user_id = ?').get(user) as { c: number }).c,
      6, 'bot over-kuota tidak dihapus paksa',
    );
    const audit = db.prepare(
      "SELECT detail FROM audit_log WHERE action = 'entry_blocked'",
    ).get() as { detail: string };
    assert.equal(JSON.parse(audit.detail).code, 'over_quota');
    db.close();
  });

  it('tutup manual tanpa gate walau trial habis + bot Live', async () => {
    const db = new DatabaseSync(':memory:');
    initDb(db);
    const user = insertUser(db, 'engmanual', {
      trialStartedAt: new Date(Date.now() - 4 * 86_400_000).toISOString(),
      trialExpiresAt: new Date(Date.now() - 86_400_000).toISOString(),
    });
    const bot = insertBot(db, user, { environment: 'live' });
    db.prepare(
      `INSERT INTO positions (bot_id, pair, side, quantity, entry_price, status, opened_at)
       VALUES (?, 'BTC/USDT', 'LONG', 0.001, 1580000, 'open', ?)`,
    ).run(bot, nowIso());
    const result = await withPrice(100, () => manualCloseBotPosition(db, bot, user, 100));
    assert.equal(result.closedPosition.direction, 'long');
    db.close();
  });
});

// ------------------------------------------------------------- web push
describe('web push gate Premium, security bebas', () => {
  it('enqueue/process: Gratis non-security tidak dikirim, security dikirim, downgrade di-skip', async () => {
    const vapid = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pub = vapid.publicKey.export({ format: 'jwk' }) as { x: string; y: string };
    const priv = vapid.privateKey.export({ format: 'jwk' }) as { d: string };
    process.env.VAPID_PUBLIC_KEY = Buffer.concat([
      Buffer.from([4]), Buffer.from(pub.x, 'base64url'), Buffer.from(pub.y, 'base64url'),
    ]).toString('base64url');
    process.env.VAPID_PRIVATE_KEY = priv.d;
    process.env.VAPID_SUBJECT = 'mailto:tes@example.com';
    const db = new DatabaseSync(':memory:');
    try {
      initDb(db);
      const gratis = insertUser(db, 'pushgratis');
      const receiver = createECDH('prime256v1');
      const p256dh = receiver.generateKeys().toString('base64url');
      const auth = Buffer.from('0123456789abcdef').toString('base64url');
      db.prepare(
        `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, created_at, last_seen_at)
         VALUES (?, 'https://fcm.googleapis.com/sub/gratis', ?, ?, ?, ?)`,
      ).run(gratis, p256dh, auth, nowIso(), nowIso());

      createNotification(db, { userId: gratis, kind: 'stop_loss', title: 'SL', body: 'kena' });
      assert.equal(
        (db.prepare('SELECT COUNT(*) AS c FROM push_outbox').get() as { c: number }).c,
        0, 'push non-security Gratis tidak diantrekan (in-app tetap ada)',
      );
      assert.equal(
        (db.prepare('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ?').get(gratis) as { c: number }).c,
        1, 'in-app bebas',
      );
      createNotification(db, { userId: gratis, kind: 'security', title: 'Keamanan', body: 'login baru' });
      assert.equal(
        (db.prepare('SELECT COUNT(*) AS c FROM push_outbox').get() as { c: number }).c,
        1, 'push security bebas',
      );
      let sent = 0;
      const processed = await processPushOutbox(db, {
        resolver: async () => [{ address: '142.250.1.1' }],
        fetchFn: (async () => { sent += 1; return new Response(null, { status: 201 }); }) as typeof fetch,
      });
      assert.equal(processed.sent, 1);
      assert.equal(sent, 1);

      // Premium antre, lalu downgrade sebelum kirim -> skipped.
      const premium = insertUser(db, 'pushpremium', { premium: true });
      db.prepare(
        `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, created_at, last_seen_at)
         VALUES (?, 'https://fcm.googleapis.com/sub/premium', ?, ?, ?, ?)`,
      ).run(premium, p256dh, auth, nowIso(), nowIso());
      createNotification(db, { userId: premium, kind: 'take_profit', title: 'TP', body: 'kena' });
      db.prepare("UPDATE users SET tier = 'Gratis', tier_granted_at = NULL WHERE id = ?").run(premium);
      const skipped = await processPushOutbox(db, {
        resolver: async () => [{ address: '142.250.1.1' }],
        fetchFn: (async () => { sent += 1; return new Response(null, { status: 201 }); }) as typeof fetch,
      });
      assert.equal(skipped.skipped, 1);
      assert.equal(skipped.sent, 0);
      assert.equal(sent, 1, 'tidak ada kiriman basi setelah downgrade');
    } finally {
      delete process.env.VAPID_PUBLIC_KEY;
      delete process.env.VAPID_PRIVATE_KEY;
      delete process.env.VAPID_SUBJECT;
      db.close();
    }
  });
});

// ------------------------------------------------------------------ API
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
async function register(username: string): Promise<string> {
  const res = await post('/api/auth/register', {
    username, password: PW, confirmPassword: PW, acceptTerms: true,
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return cookieOf(res);
}
function seedDb(fn: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(dbPath);
  try { fn(db); } finally { db.close(); }
}

before(async () => {
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  tempDir = await mkdtemp(join(tmpdir(), 'tuyul-entitlement-test-'));
  dbPath = join(tempDir, 'tuyul-test.db');
  const vapid = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pub = vapid.publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  const priv = vapid.privateKey.export({ format: 'jwk' }) as { d: string };
  const env: NodeJS.ProcessEnv = {
    ...process.env, PORT: String(port), DB_PATH: dbPath,
    TUYUL_MASTER_KEY_FILE: join(tempDir, 'master.key'),
    TUYUL_LOGIN_PASSWORD: PW,
    TUYUL_ADMIN_USERNAMES: 'nobi',
    VAPID_PUBLIC_KEY: Buffer.concat([
      Buffer.from([4]), Buffer.from(pub.x, 'base64url'), Buffer.from(pub.y, 'base64url'),
    ]).toString('base64url'),
    VAPID_PRIVATE_KEY: priv.d,
    VAPID_SUBJECT: 'mailto:tes@example.com',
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
      if ((await api('/api/health')).status === 200) return;
    } catch { /* belum siap */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('Server tes entitlement tidak siap');
});
after(async () => {
  server?.kill('SIGTERM');
  await rm(tempDir, { recursive: true, force: true });
});

describe('API paket/trial/feature-lock/ctrl', () => {
  let adminCookie = '';
  let gratisCookie = '';
  let trialCookie = '';

  it('profil/dashboard/bots membawa entitlement; trial aktivasi 423 tidak terbakar', async () => {
    adminCookie = await loginAdmin();
    gratisCookie = await register('gratisuser');
    trialCookie = await register('trialuser');

    const profile = await api('/api/profile', { cookie: gratisCookie });
    assert.equal(profile.status, 200);
    assert.equal(profile.body.entitlement.tier.key, 'gratis');
    assert.deepEqual(
      [profile.body.entitlement.quotas.testnet.max, profile.body.entitlement.quotas.live.max],
      [5, 0],
    );
    assert.equal(profile.body.entitlement.trial.status, 'available');
    assert.equal(profile.body.tierInfo.maxBots, 5);

    const dashboard = await api('/api/dashboard', { cookie: gratisCookie });
    assert.equal(dashboard.body.entitlement.trial.status, 'available');
    const bots = await api('/api/bots', { cookie: gratisCookie });
    assert.equal(bots.body.entitlement.quotas.testnet.max, 5);
    assert.equal(bots.body.summary.entitlement.quotas.live.max, 0);

    const activate = await post('/api/entitlement/trial-live/activate', {}, gratisCookie);
    assert.equal(activate.status, 423);
    assert.equal(activate.body.trial.status, 'available');
    seedDb((db) => {
      const row = db.prepare(
        "SELECT trial_live_started_at FROM users WHERE username = 'gratisuser'",
      ).get() as { trial_live_started_at: string | null };
      assert.equal(row.trial_live_started_at, null, 'trial tidak terbakar');
    });
    assert.equal((await api('/api/entitlement/trial-live/activate', { cookie: gratisCookie })).status, 405);
    assert.equal((await post('/api/entitlement/trial-live/activate', {})).status, 401);
  });

  it('bot Live ditolak, environment di respons, PATCH environment ditolak, kuota split', async () => {
    const live = await post('/api/bots', {
      pair: 'BTC/USDT', strategy: 'scalping', capitalIdr: 100_000, risk: 'sedang',
      environment: 'live',
    }, gratisCookie);
    assert.equal(live.status, 423);
    const invalid = await post('/api/bots', {
      pair: 'BTC/USDT', strategy: 'scalping', capitalIdr: 100_000, risk: 'sedang',
      environment: 'ngawur',
    }, gratisCookie);
    assert.equal(invalid.status, 400);

    const created = await post('/api/bots', {
      pair: 'BTC/USDT', strategy: 'scalping', capitalIdr: 100_000, risk: 'sedang',
    }, gratisCookie);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.bot.environment, 'testnet', 'default testnet');

    const patchEnv = await api(`/api/bots/${created.body.bot.id}`, {
      method: 'PATCH', body: JSON.stringify({ environment: 'live' }), cookie: gratisCookie,
    });
    assert.equal(patchEnv.status, 400);
    const patchSame = await api(`/api/bots/${created.body.bot.id}`, {
      method: 'PATCH', body: JSON.stringify({ environment: 'testnet' }), cookie: gratisCookie,
    });
    assert.equal(patchSame.status, 200);

    // Bot Live ter-seed (mis. dari masa depan): duplicate ditolak 423.
    let liveBotId = 0;
    seedDb((db) => {
      const uid = (db.prepare("SELECT id FROM users WHERE username = 'gratisuser'").get() as { id: number }).id;
      liveBotId = insertBot(db, uid, { environment: 'live' });
    });
    assert.equal((await post(`/api/bots/${liveBotId}/duplicate`, {}, gratisCookie)).status, 423);
    const bots = await api('/api/bots', { cookie: gratisCookie });
    assert.equal(bots.body.bots.find((b: any) => b.id === liveBotId).environment, 'live');
    assert.equal(bots.body.entitlement.quotas.live.overQuota, true, 'grandfather over-kuota tampil');

    // Kuota Testnet terpisah: 5 boleh, ke-6 ditolak.
    const quotaCookie = await register('quotauser');
    for (let i = 0; i < 5; i++) {
      const res = await post('/api/bots', {
        pair: 'BTC/USDT', strategy: 'scalping', capitalIdr: 100_000, risk: 'sedang',
      }, quotaCookie);
      assert.equal(res.status, 201, `bot ke-${i + 1}`);
    }
    const sixth = await post('/api/bots', {
      pair: 'ETH/USDT', strategy: 'scalping', capitalIdr: 100_000, risk: 'sedang',
    }, quotaCookie);
    assert.equal(sixth.status, 409);
    assert.match(sixth.body.error, /Kuota bot Testnet/);
  });

  it('gate backtest/analitik/ekspor/push Gratis; keamanan + ekspor akun bebas', async () => {
    const backtest = await post('/api/backtest', {
      pair: 'BTC/USDT', strategy: 'grid', walkForward: true,
    }, gratisCookie);
    assert.equal(backtest.status, 403);
    assert.equal(backtest.body.featureLock.feature, 'backtestAdvanced');

    const analytics7 = await api('/api/analytics?period=7d', { cookie: gratisCookie });
    assert.equal(analytics7.status, 200);
    assert.deepEqual(
      [analytics7.body.advanced, analytics7.body.benchmark, analytics7.body.equitySeries],
      [null, null, null],
    );
    assert.equal(analytics7.body.featureLock.allowed, false);
    assert.equal((await api('/api/analytics?period=1m', { cookie: gratisCookie })).status, 403);
    assert.equal((await api('/api/analytics?period=3m', { cookie: gratisCookie })).status, 403);

    const today = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
    const csv = await api(
      `/api/transactions/export?format=csv&from=${today}&to=${today}`,
      { cookie: gratisCookie },
    );
    assert.equal(csv.status, 200);
    assert.match(csv.text, /id,created_at,pair,side,amount_idr,price_idr,bot_id/);
    assert.doesNotMatch(csv.text, /quantity|fee_idr|notional/);
    assert.equal((await api('/api/transactions/export?format=json', { cookie: gratisCookie })).status, 403);
    assert.equal((await api(
      '/api/transactions/export?format=csv&from=2026-01-01&to=2026-02-15',
      { cookie: gratisCookie },
    )).status, 403, 'rentang >30 hari Premium');
    assert.equal((await api('/api/transactions/export?format=csv', { cookie: gratisCookie })).status, 403);

    const receiver = createECDH('prime256v1');
    const keys = {
      p256dh: receiver.generateKeys().toString('base64url'),
      auth: Buffer.from('0123456789abcdef').toString('base64url'),
    };
    assert.equal((await post('/api/notifications/push/subscribe',
      { endpoint: 'https://fcm.googleapis.com/sub/gratis', keys }, gratisCookie)).status, 403);
    const pushStatus = await api('/api/notifications/push', { cookie: gratisCookie });
    assert.equal(pushStatus.status, 200, 'status push bebas');
    assert.equal(pushStatus.body.feature.allowed, false);
    assert.equal((await post('/api/notifications/push/unsubscribe',
      { endpoint: 'https://fcm.googleapis.com/sub/gratis' }, gratisCookie)).status, 200, 'unsubscribe bebas');
    assert.equal((await api('/api/notifications', { cookie: gratisCookie })).status, 200, 'in-app bebas');

    // Keamanan tidak digate paket.
    assert.equal((await api('/api/auth/security', { cookie: gratisCookie })).status, 200);
    assert.equal((await api('/api/auth/sessions', { cookie: gratisCookie })).status, 200);
    const accountExport = await api('/api/account/export', { cookie: gratisCookie });
    assert.equal(accountExport.status, 200, 'ekspor akun selalu bebas');
    assert.equal(accountExport.body.entitlement.tier.key, 'gratis');
    assert.equal(accountExport.body.account.entitlement.trial.status, 'available');
  });

  it('trial seeded aktif idempoten; ctrl overview/reset/audit/403/401 tanpa sensitif', async () => {
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    seedDb((db) => {
      db.prepare(
        `UPDATE users SET trial_live_started_at = ?, trial_live_expires_at = ?
         WHERE username = 'trialuser'`,
      ).run(new Date(Date.now() - 1000).toISOString(), expiresAt);
      const uid = (db.prepare("SELECT id FROM users WHERE username = 'trialuser'").get() as { id: number }).id;
      db.prepare(
        `INSERT INTO exchange_credentials
           (user_id, environment, api_key_enc, secret_enc, api_key_last4, created_at, updated_at)
         VALUES (?, 'testnet', 'enc-rahasia', 'enc-rahasia', 'WXYZ', ?, ?)`,
      ).run(uid, nowIso(), nowIso());
    });
    const activate = await post('/api/entitlement/trial-live/activate', {}, trialCookie);
    assert.equal(activate.status, 200);
    assert.equal(activate.body.alreadyActive, true);
    assert.equal(activate.body.trial.expiresAt, expiresAt, 'tidak diperpanjang');

    assert.equal((await api('/api/ctrl/overview')).status, 401, 'belum login');
    assert.equal((await post('/api/ctrl/users/trialuser/trial/reset', {})).status, 401);
    assert.equal((await api('/api/ctrl/overview', { cookie: gratisCookie })).status, 403);
    assert.equal(
      (await post('/api/ctrl/users/tidakada/trial/reset', {}, gratisCookie)).status,
      403, '403 sebelum lookup target',
    );

    const overview = await api('/api/ctrl/overview', { cookie: adminCookie });
    assert.equal(overview.status, 200, JSON.stringify(overview.body));
    assert.equal(overview.body.system.liveGlobalEnabled, false);
    assert.equal(overview.body.system.liveLocked, true);
    assert.ok(overview.body.ops.worker && overview.body.ops.cron);
    assert.equal(overview.body.totals.trialActive, 1);
    assert.ok(overview.body.totals.botsLive >= 1);
    assert.ok(overview.body.totals.botsTestnet >= 1);
    const trialRow = overview.body.users.find((u: any) => u.username === 'trialuser');
    assert.equal(trialRow.trial.status, 'active');
    assert.equal(trialRow.quotas.live.max, 1);
    assert.equal(trialRow.testnetConnected, true);
    assert.equal(trialRow.liveConnected, false);
    assert.doesNotMatch(
      JSON.stringify(overview.body),
      /WXYZ|enc-rahasia|password|secret|hash|balance/i,
      'ctrl tanpa data sensitif',
    );

    const reset = await post('/api/ctrl/users/trialuser/trial/reset', {}, adminCookie);
    assert.equal(reset.status, 200, JSON.stringify(reset.body));
    assert.equal(reset.body.trial.status, 'available');
    assert.equal(reset.body.trial.resetCount, 1);
    assert.ok(reset.body.trial.resetAt);
    assert.equal(
      (await post('/api/ctrl/users/trialuser/trial/reset', {}, adminCookie)).status,
      409, 'tidak ada lagi yang direset',
    );
    assert.equal(
      (await post('/api/ctrl/users/tidakada/trial/reset', {}, adminCookie)).status,
      404,
    );
    const afterReset = await api('/api/ctrl/overview', { cookie: adminCookie });
    const auditEntry = afterReset.body.audit.find((a: any) => a.action === 'ctrl.trial_reset');
    assert.ok(auditEntry, 'audit ctrl.trial_reset tampil');
    assert.equal(auditEntry.actor, 'nobi');
    assert.equal(auditEntry.target, 'trialuser');
    assert.equal(auditEntry.detail.resetCount, 1);
    assert.equal(afterReset.body.totals.trialActive, 0);
  });

  it('Premium manual membuka fitur + kuota Live 20 (create Live tetap 423 global)', async () => {
    const grant = await api('/api/ctrl/users/gratisuser/tier', {
      method: 'PATCH', body: JSON.stringify({ tier: 'premium' }), cookie: adminCookie,
    });
    assert.equal(grant.status, 200);
    assert.equal(grant.body.entitlement.quotas.live.max, 20);
    assert.equal(grant.body.entitlement.quotas.testnet.max, 5);
    assert.equal(grant.body.entitlement.trial.status, 'not_applicable');

    const profile = await api('/api/profile', { cookie: gratisCookie });
    assert.equal(profile.body.entitlement.features.webPush.allowed, true);
    const analytics = await api('/api/analytics?period=1m', { cookie: gratisCookie });
    assert.equal(analytics.status, 200);
    assert.ok(analytics.body.advanced, 'analitik lanjutan Premium');
    assert.ok(Array.isArray(analytics.body.equitySeries));
    assert.equal((await api('/api/transactions/export?format=json', { cookie: gratisCookie })).status, 200);

    const receiver = createECDH('prime256v1');
    const keys = {
      p256dh: receiver.generateKeys().toString('base64url'),
      auth: Buffer.from('0123456789abcdef').toString('base64url'),
    };
    assert.equal((await post('/api/notifications/push/subscribe',
      { endpoint: 'https://fcm.googleapis.com/sub/premium', keys }, gratisCookie)).status, 200);

    const live = await post('/api/bots', {
      pair: 'ETH/USDT', strategy: 'scalping', capitalIdr: 100_000, risk: 'sedang',
      environment: 'live',
    }, gratisCookie);
    assert.equal(live.status, 423, 'Live global terkunci walau Premium');
  });
});
