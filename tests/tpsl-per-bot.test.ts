/**
 * TP/SL per bot di modal Atur & Detail:
 * - terisi otomatis saat risiko dipilih, edit manual tidak ditimpa
 *   kecuali risiko diganti lagi;
 * - nilai tersimpan benar-benar dipakai engine bot itu;
 * - bot lama di-backfill dari nilai efektif sebelumnya;
 * - pengaturan risiko/TP-SL global di Profil dihapus.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { emergencyStopBot, ensureBotTpSlColumns, ensureEngineTable, runEngineTick } from '../src/server/engine.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let baseUrl = '';
let server: ChildProcess | null = null;
let tempDir = '';
let cookie = '';

async function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const probe = createServer();
    probe.once('error', rej);
    probe.listen(0, '127.0.0.1', () => {
      const a = probe.address();
      const port = typeof a === 'object' && a ? a.port : 0;
      probe.close(() => res(port));
    });
  });
}
async function api(path: string, init: RequestInit = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
  });
  const text = await res.text();
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text }; }
  return { status: res.status, body, setCookie: res.headers.get('set-cookie') };
}
const post = (p: string, d: unknown) => api(p, { method: 'POST', body: JSON.stringify(d) });
const patch = (p: string, d: unknown) => api(p, { method: 'PATCH', body: JSON.stringify(d) });

before(async () => {
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  tempDir = await mkdtemp(join(tmpdir(), 'tuyul-tpsl-test-'));
  const env: NodeJS.ProcessEnv = {
    ...process.env, PORT: String(port), DB_PATH: join(tempDir, 'tuyul-test.db'),
    TUYUL_MASTER_KEY_FILE: join(tempDir, 'master.key'), USD_IDR_RATE: '16000',
  };
  delete env.BINANCE_TESTNET_API_KEY; delete env.BINANCE_TESTNET_API_SECRET;
  delete env.SUPABASE_URL; delete env.SUPABASE_SERVICE_ROLE_KEY;
  delete env.VERCEL; delete env.CRON_SECRET; delete env.TUYUL_MASTER_KEY;
  delete env.TUYUL_LOGIN_PASSWORD;
  server = spawn(process.execPath, ['--import', 'tsx', 'src/server/index.ts'], {
    cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const r = await api('/api/health');
      if (r.status === 200 && r.body?.ok) break;
    } catch { /* belum siap */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  const reg = await api('/api/auth/register', {
    method: 'POST',
    body: JSON.stringify({ username: 'tpsluser', password: 'kata-sandi-tpsl-123', confirmPassword: 'kata-sandi-tpsl-123', acceptTerms: true }),
  });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  cookie = (reg.setCookie ?? '').split(';')[0];
  assert.ok(cookie);
});
after(async () => {
  server?.kill();
  await rm(tempDir, { recursive: true, force: true });
});

function makeDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT);
    INSERT INTO users VALUES (1, 'penguji');
    CREATE TABLE bots (
      id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, pair TEXT NOT NULL,
      strategy TEXT NOT NULL, capital_idr INTEGER NOT NULL, risk TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'aktif', emergency_stopped INTEGER NOT NULL DEFAULT 0,
      pnl_idr INTEGER NOT NULL DEFAULT 0, pnl_pct REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE positions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id INTEGER NOT NULL, pair TEXT NOT NULL,
      side TEXT NOT NULL DEFAULT 'LONG', quantity REAL NOT NULL DEFAULT 0,
      entry_price REAL NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'open',
      opened_at TEXT NOT NULL DEFAULT '', closed_at TEXT
    );
    CREATE TABLE orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id INTEGER, pair TEXT NOT NULL,
      side TEXT NOT NULL CHECK (side IN ('BUY','SELL')), quantity REAL NOT NULL DEFAULT 0,
      price REAL NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'filled',
      source TEXT NOT NULL DEFAULT 'paper', idempotency_key TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL
    );
    CREATE TABLE transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, bot_id INTEGER,
      pair TEXT NOT NULL, side TEXT NOT NULL CHECK (side IN ('BUY','SELL','STOP_LOSS','SHORT','COVER','COVER_STOP_LOSS')),
      amount_idr INTEGER NOT NULL, price_idr INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
    );
    CREATE TABLE audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER,
      action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
    );
    CREATE TABLE settings (user_id INTEGER NOT NULL DEFAULT 0, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (user_id, key));
  `);
  return db;
}
async function withPrice<T>(price: number, fn: () => Promise<T>): Promise<T> {
  process.env.USD_IDR_RATE = '16000';
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ price: String(price) }), { status: 200 })) as typeof fetch;
  try { return await fn(); } finally { globalThis.fetch = original; }
}

describe('TP/SL per bot', () => {
  it('bot baru default dari strategi+risiko; risiko diganti auto-isi; edit manual dipertahankan', async () => {
    const created = await post('/api/bots', { pair: 'BTC/USDT', strategy: 'scalping', capitalIdr: 1_000_000, risk: 'rendah' });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const bot = created.body.bot;
    assert.equal(bot.takeProfitPct, 0.5); // lantai roundtrip: SL min 0,25, TP bersih min 2x lantai
    assert.equal(bot.stopLossPct, 0.25);

    // Risiko diganti tanpa TP/SL eksplisit -> auto-isi ulang.
    const riskChanged = await patch(`/api/bots/${bot.id}`, { risk: 'tinggi' });
    assert.equal(riskChanged.status, 200, JSON.stringify(riskChanged.body));
    assert.equal(riskChanged.body.bot.takeProfitPct, 0.75); // 0,6 x 1,25
    assert.equal(riskChanged.body.bot.stopLossPct, 0.375);

    // Edit manual tersimpan...
    const manual = await patch(`/api/bots/${bot.id}`, { takeProfitPct: 2, stopLossPct: 1 });
    assert.equal(manual.status, 200, JSON.stringify(manual.body));
    assert.equal(manual.body.bot.takeProfitPct, 2);
    assert.equal(manual.body.bot.stopLossPct, 1);

    // ...dan tidak ditimpa perubahan lain (modal/strategi).
    const other = await patch(`/api/bots/${bot.id}`, { capitalIdr: 2_000_000, strategy: 'grid' });
    assert.equal(other.status, 200, JSON.stringify(other.body));
    assert.equal(other.body.bot.takeProfitPct, 2, 'edit manual tidak ditimpa strategi/modal');
    assert.equal(other.body.bot.stopLossPct, 1);

    // Risiko diganti lagi -> auto-isi menimpa manual (grid+sedang).
    const riskAgain = await patch(`/api/bots/${bot.id}`, { risk: 'sedang' });
    assert.equal(riskAgain.body.bot.takeProfitPct, 0.9);
    assert.equal(riskAgain.body.bot.stopLossPct, 0.45);

    // Validasi masuk akal.
    for (const badBody of [
      { takeProfitPct: 0, stopLossPct: 0.5 },
      { takeProfitPct: 101, stopLossPct: 0.5 },
      { takeProfitPct: 0.5, stopLossPct: 0.5 },
      { takeProfitPct: 0.4, stopLossPct: 0.5 },
      { stopLossPct: -1 },
      { takeProfitPct: 0.02, stopLossPct: 0.01 }, // di bawah lantai roundtrip 0,25%
      { takeProfitPct: 0.3, stopLossPct: 0.2 },
    ]) {
      const res = await patch(`/api/bots/${bot.id}`, badBody);
      assert.equal(res.status, 400, JSON.stringify(badBody));
    }
    const afterBad = await api('/api/bots');
    const saved = afterBad.body.bots.find((b: any) => b.id === bot.id);
    assert.equal(saved.takeProfitPct, 0.9, 'validasi gagal tidak mengubah TP tersimpan');
  });

  it('profil tidak lagi membawa pengaturan risiko global', async () => {
    const profile = await api('/api/profile');
    assert.equal(profile.status, 200);
    assert.deepEqual(Object.keys(profile.body.settings), ['notifications', 'avatarDataUrl']);
    const rejected = await patch('/api/settings', { maxRiskPct: 9 });
    assert.equal(rejected.status, 400);
  });

  it('migrasi bot lama backfill nilai efektif, manual tidak ditimpa', () => {
    const db = makeDb();
    ensureEngineTable(db);
    db.prepare("INSERT INTO bots (id,user_id,pair,strategy,capital_idr,risk) VALUES (1,1,'BTC/USDT','scalping',10000000,'sedang')").run();
    db.prepare("INSERT INTO bots (id,user_id,pair,strategy,capital_idr,risk) VALUES (2,1,'ETH/USDT','dca',10000000,'rendah')").run();
    ensureBotTpSlColumns(db);
    let rows = db.prepare('SELECT id,take_profit_pct,stop_loss_pct FROM bots ORDER BY id').all() as any[];
    assert.deepEqual(rows.map((r) => [r.take_profit_pct, r.stop_loss_pct]), [[0.6, 0.3], [8, 6.4]]);
    db.prepare('UPDATE bots SET take_profit_pct = 3, stop_loss_pct = 1.5 WHERE id = 1').run();
    ensureBotTpSlColumns(db); // idempoten
    rows = db.prepare('SELECT id,take_profit_pct,stop_loss_pct FROM bots ORDER BY id').all() as any[];
    assert.deepEqual([rows[0].take_profit_pct, rows[0].stop_loss_pct], [3, 1.5], 'manual tidak ditimpa migrasi');
    db.close();
  });

  it('engine memakai TP manual bot itu, bukan default strategi', async () => {
    const db = makeDb();
    ensureEngineTable(db);
    ensureBotTpSlColumns(db);
    // DCA default TP 10%; manual TP 2% / SL 1%.
    db.prepare("INSERT INTO bots (id,user_id,pair,strategy,capital_idr,risk,take_profit_pct,stop_loss_pct) VALUES (1,1,'BTC/USDT','dca',10000000,'sedang',2,1)").run();
    db.prepare("INSERT INTO positions (bot_id,pair,side,quantity,entry_price,status,opened_at) VALUES (1,'BTC/USDT','LONG',0.5,1600000,'open','2026-12-10T00:00:00Z')").run();
    db.prepare("INSERT INTO engine_state (bot_id,history_json,realized_pnl_idr,updated_at) VALUES (1,'[100]',0,'2026-12-10T00:00:00Z')").run();
    await withPrice(101, () => runEngineTick(db, { userId: 1 })); // +1% < TP manual 2%
    assert.equal((db.prepare('SELECT status FROM positions WHERE bot_id=1').get() as any).status, 'open');
    await withPrice(102.5, () => runEngineTick(db, { userId: 1 })); // +2,5% >= TP manual
    // DCA partial take-profit: tutup 50% dulu, sisanya lanjut.
    const partial = db.prepare('SELECT status, quantity FROM positions WHERE bot_id=1').get() as any;
    assert.deepEqual([partial.status, partial.quantity], ['open', 0.25]);
    await new Promise((r) => setTimeout(r, 2100)); // lewati bucket idempotency
    await withPrice(102.5, () => runEngineTick(db, { userId: 1 })); // TP lagi: tutup sisa
    assert.equal((db.prepare('SELECT status FROM positions WHERE bot_id=1').get() as any).status, 'closed');
    const tx = db.prepare('SELECT side FROM transactions WHERE bot_id=1').all() as any[];
    assert.deepEqual(tx.map((t) => t.side), ['SELL', 'SELL']);
    db.close();
  });

  it('tutup saat target membekukan TP/SL manual bot', async () => {
    const db = makeDb();
    ensureEngineTable(db);
    ensureBotTpSlColumns(db);
    db.prepare("INSERT INTO bots (id,user_id,pair,strategy,capital_idr,risk,take_profit_pct,stop_loss_pct) VALUES (1,1,'BTC/USDT','scalping',10000000,'sedang',2,1)").run();
    db.prepare("INSERT INTO positions (bot_id,pair,side,quantity,entry_price,status,opened_at) VALUES (1,'BTC/USDT','LONG',0.5,1600000,'open','2026-12-10T00:00:00Z')").run();
    const result = await emergencyStopBot(db, 1, 1, 'target');
    assert.deepEqual(result.closeOnTarget, { takeProfitPct: 2, stopLossPct: 1 });
    db.close();
  });

  it('form detail: TP/SL auto saat risiko dipilih, manual bebas; Profil tanpa batas risiko', async () => {
    const bots = readFileSync(join(root, 'src/web/pages/Bots.tsx'), 'utf8');
    assert.match(bots, /Take Profit \/ TP bersih \(%\)/);
    assert.match(bots, /Stop Loss \/ SL kotor \(%\)/);
    assert.match(bots, /strategyExitLevels\(editStrategy, nextRisk/);
    assert.match(bots, /edit manual tidak ditimpa kecuali risiko diganti lagi/);
    assert.match(bots, /takeProfitPct,\s*\n\s*stopLossPct,/);
    const profile = readFileSync(join(root, 'src/web/pages/Profile.tsx'), 'utf8');
    assert.doesNotMatch(profile, /Batas risiko|Batas drawdown|maxRiskPct|maxDrawdownPct|Simpan batas risiko/);
    // Stop global pindah ke header Bot sebagai Stop Semua, bukan Profil.
    assert.doesNotMatch(profile, /"Stop Darurat"|killSwitch/);
    assert.match(bots, /Stop Semua/);
  });
});
