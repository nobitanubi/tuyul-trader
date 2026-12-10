/**
 * Tes tahap 5 (integrasi QA perbaikan komprehensif): regresi silang
 * tahap 1-4 — migrasi snapshot/akun legacy, benchmark analitik antar
 * akun, simpan snapshot ekspor/migrasi, orphan push, label Profit/Loss.
 * Lokal saja; live tetap terkunci.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { benchmarkForAccount, benchmarkMarket } from '../src/server/analytics.js';
import {
  deleteAccountData,
  isAdminUsername,
  legacyInitialized,
  registerAccount,
} from '../src/server/auth.js';
import { initDb, requestMutatesSnapshot } from '../src/server/index.js';
import { processPushOutbox } from '../src/server/notifications.js';
import { serializeDb, SNAPSHOT_TABLES } from '../src/server/store.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PW = 'kata-sandi-tahap5-tes-123';

before(() => {
  process.env.TUYUL_LOGIN_PASSWORD = PW;
  process.env.TUYUL_MASTER_KEY = '0'.repeat(64);
});
after(() => {
  delete process.env.TUYUL_LOGIN_PASSWORD;
  delete process.env.TUYUL_MASTER_KEY;
  delete process.env.TUYUL_DEPLOY;
  delete process.env.VAPID_PUBLIC_KEY;
  delete process.env.VAPID_PRIVATE_KEY;
  delete process.env.VAPID_SUBJECT;
});

describe('integrasi QA tahap 5', () => {
  it('hapus akun nobi tidak menamai ulang pengguna lain / tidak mengambil alih admin', () => {
    const db = new DatabaseSync(':memory:');
    initDb(db);
    const reg = registerAccount(db, 'budi', PW, PW, true);
    assert.equal(reg.ok, true);
    if (!reg.ok) return;
    // Bot milik budi tidak boleh ikut dibersihkan migrasi dummy legacy.
    db.prepare(
      `INSERT INTO bots (user_id, pair, strategy, capital_idr, risk, status, created_at, updated_at)
       VALUES (?, 'BTC/USDT', 'scalping', 1000000, 'sedang', 'aktif', ?, ?)`,
    ).run(reg.account.id, new Date().toISOString(), new Date().toISOString());
    const nobi = db.prepare("SELECT id FROM users WHERE username = 'nobi'").get() as { id: number };
    deleteAccountData(db, nobi.id);
    const snapshot = serializeDb(db);
    db.close();

    // Request deploy berikutnya: hidrasi snapshot yang sama.
    const db2 = new DatabaseSync(':memory:');
    initDb(db2, snapshot);
    const users = db2.prepare('SELECT id, username, name FROM users').all() as
      { id: number; username: string; name: string }[];
    assert.deepEqual(users.map((u) => u.username), ['budi'], 'budi tetap budi, bukan nobi');
    assert.equal(isAdminUsername(users[0].username), false);
    assert.equal(
      (db2.prepare('SELECT COUNT(*) AS c FROM bots WHERE user_id = ?').get(users[0].id) as { c: number }).c,
      1,
      'bot budi tidak dibersihkan migrasi dummy',
    );
    // Username legacy/admin dicadangkan dari pendaftaran ulang.
    const reRegister = registerAccount(db2, 'nobi', PW, PW, true);
    assert.equal(reRegister.ok, false);
    if (!reRegister.ok) assert.equal(reRegister.status, 409);
    db2.close();
  });

  it('hapus satu-satunya akun tidak men-seed ulang nobi (termasuk mode deploy)', () => {
    const db = new DatabaseSync(':memory:');
    initDb(db);
    const nobi = db.prepare("SELECT id FROM users WHERE username = 'nobi'").get() as { id: number };
    deleteAccountData(db, nobi.id);
    assert.equal(legacyInitialized(db), true);
    const snapshot = serializeDb(db);
    db.close();

    process.env.TUYUL_DEPLOY = '1';
    try {
      const db2 = new DatabaseSync(':memory:');
      initDb(db2, snapshot); // tidak melempar walau env kata sandi awal terisi
      assert.equal(
        (db2.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number }).c,
        0,
        'akun terhapus tidak bangkit lagi',
      );
      const reg = registerAccount(db2, 'pendaftarbaru', PW, PW, true);
      assert.equal(reg.ok, true);
      const snap2 = serializeDb(db2);
      db2.close();
      const db3 = new DatabaseSync(':memory:');
      initDb(db3, snap2);
      assert.deepEqual(
        (db3.prepare('SELECT username FROM users').all() as { username: string }[]).map((u) => u.username),
        ['pendaftarbaru'],
      );
      db3.close();
    } finally {
      delete process.env.TUYUL_DEPLOY;
    }
  });

  it('snapshot sangat lama tetap termigrasi: username kosong menjadi nobi + penanda', () => {
    const oldSnapshot = {
      users: [{ id: 1, name: 'nobi', tier: 'Premium', balance_idr: 12_345_678, created_at: '2026-12-09T00:00:00.000Z' }],
      settings: [{ key: 'killSwitch', value: 'true' }],
      auth_user: [{ id: 1, password_hash: 'scrypt$16384$8$1$AAAA$BBBB', created_at: '2026-12-09T00:00:00.000Z', updated_at: '2026-12-09T00:00:00.000Z' }],
    } as never;
    const db = new DatabaseSync(':memory:');
    initDb(db, oldSnapshot);
    const user = db.prepare('SELECT username, tier FROM users WHERE id = 1').get() as
      { username: string; tier: string };
    assert.equal(user.username, 'nobi');
    assert.equal(user.tier, 'Gratis', 'Premium semu lama tetap dimigrasi Gratis');
    assert.equal(legacyInitialized(db), true);
    assert.equal(
      (db.prepare("SELECT value FROM settings WHERE user_id = 1 AND key = 'killSwitch'").get() as { value: string }).value,
      'true',
    );
    db.close();
  });

  it('benchmark: cache data pasar sama, angka hipotetis per akun berbeda', () => {
    const market = benchmarkMarket([
      { ts: '2026-12-01T00:00:00.000Z', close: 100 },
      { ts: '2026-12-08T00:00:00.000Z', close: 110 },
    ]);
    const a = benchmarkForAccount(market, 10_000_000);
    const b = benchmarkForAccount(market, 1_000_000);
    assert.equal(a.returnPct, 10);
    assert.equal(a.hypotheticalProfitIdr, 1_000_000);
    assert.equal(b.hypotheticalProfitIdr, 100_000, 'tidak memakai angka akun pengisi cache');
    assert.equal('hypotheticalProfitIdr' in market, false);
  });

  it('simpan snapshot: ekspor GET + migrasi snapshot lama menetap, GET biasa tidak', () => {
    const full: Record<string, Record<string, unknown>[]> = {};
    for (const table of SNAPSHOT_TABLES) full[table] = [];
    full.users = [{
      id: 1, username: 'nobi',
      trial_live_started_at: null, trial_live_expires_at: null,
      trial_live_reset_at: null, trial_live_reset_count: 0, tier_expires_at: null,
    }];
    full.settings = [{ user_id: 0, key: 'legacyInitializedV1', value: 'true' }];
    assert.equal(requestMutatesSnapshot('GET', '/api/dashboard', full), false);
    assert.equal(requestMutatesSnapshot('GET', '/api/account/export', full), true, 'audit ekspor tersimpan');
    assert.equal(requestMutatesSnapshot('GET', '/api/transactions/export', full), true);
    assert.equal(requestMutatesSnapshot('POST', '/api/backtest', full), true); // ringkasan edge
    assert.equal(requestMutatesSnapshot('POST', '/api/bots', full), true);
    assert.equal(requestMutatesSnapshot('GET', '/api/cron/tick', full), true);
    const old = { users: [{ id: 1, username: 'nobi' }], settings: [] };
    assert.equal(requestMutatesSnapshot('GET', '/api/dashboard', old), true, 'migrasi tabel baru disimpan');
    const oldColumns = { ...full, users: [{ id: 1, username: 'nobi' }] };
    assert.equal(requestMutatesSnapshot('GET', '/api/dashboard', oldColumns), true, 'migrasi kolom trial/environment disimpan');
    const noMarker = { ...full, settings: [] };
    assert.equal(requestMutatesSnapshot('GET', '/api/dashboard', noMarker), true, 'penanda legacy disimpan');
  });

  it('antrean push yatim dibersihkan saat outbox diproses', async () => {
    const vapid = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pub = vapid.publicKey.export({ format: 'jwk' }) as { x: string; y: string };
    const priv = vapid.privateKey.export({ format: 'jwk' }) as { d: string };
    process.env.VAPID_PUBLIC_KEY = Buffer.concat([
      Buffer.from([4]), Buffer.from(pub.x, 'base64url'), Buffer.from(pub.y, 'base64url'),
    ]).toString('base64url');
    process.env.VAPID_PRIVATE_KEY = priv.d;
    process.env.VAPID_SUBJECT = 'mailto:tes@example.com';
    try {
      const db = new DatabaseSync(':memory:');
      initDb(db);
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO push_outbox (notification_id, subscription_id, created_at) VALUES (999, 999, ?)`,
      ).run(now);
      const result = await processPushOutbox(db, {
        fetchFn: (async () => new Response(null, { status: 201 })) as typeof fetch,
      });
      assert.deepEqual(result, { sent: 0, failed: 0, skipped: 0 });
      assert.equal(
        (db.prepare('SELECT COUNT(*) AS c FROM push_outbox').get() as { c: number }).c,
        0,
      );
      db.close();
    } finally {
      delete process.env.VAPID_PUBLIC_KEY;
      delete process.env.VAPID_PRIVATE_KEY;
      delete process.env.VAPID_SUBJECT;
    }
  });

  it('tidak ada label lama tampil maupun di komentar src (Profit/Loss saja)', async () => {
    const files: string[] = [];
    const walk = async (dir: string) => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) await walk(path);
        else if (/\.(ts|tsx|css)$/.test(entry.name)) files.push(path);
      }
    };
    await walk(join(root, 'src'));
    const oldLabel = new RegExp(['P', '&', 'L'].join('') + '|' + ['P', 'n', 'L'].join(''));
    for (const file of files) {
      assert.doesNotMatch(await readFile(file, 'utf8'), oldLabel, file);
    }
  });
});
