/**
 * Modal stop darurat 3 tombol sejajar: batal ikon saja, Tutup saat
 * target (exit TP/SL saja, tanpa posisi baru, lalu terkunci), dan
 * Tutup sekarang. Panah swap lebih besar + kontras tanpa glow.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { emergencyStopBot, runEngineTick } from '../src/server/engine.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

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

describe('stop darurat tutup saat target', () => {
  it('memilih target: jeda posisi baru, TP/SL dibekukan, belum terkunci', async () => {
    const db = makeDb();
    db.prepare("INSERT INTO bots (id,user_id,pair,strategy,capital_idr,risk) VALUES (1,1,'BTC/USDT','scalping',10000000,'sedang')").run();
    db.prepare("INSERT INTO positions (bot_id,pair,side,quantity,entry_price,status,opened_at) VALUES (1,'BTC/USDT','LONG',0.5,1600000,'open','2026-12-10T00:00:00Z')").run();
    const result = await emergencyStopBot(db, 1, 1, 'target');
    assert.deepEqual(result.closeOnTarget, { takeProfitPct: 0.6, stopLossPct: 0.3 });
    assert.equal(result.closedPosition, null);
    const bot = db.prepare('SELECT status,emergency_stopped,close_on_target,close_target_tp_pct,close_target_sl_pct FROM bots WHERE id=1').get() as any;
    assert.deepEqual([bot.status,bot.emergency_stopped,bot.close_on_target,bot.close_target_tp_pct,bot.close_target_sl_pct], ['jeda',0,1,0.6,0.3]);
    db.close();
  });

  it('engine exit saja: di bawah TP tahan tanpa order, sentuh TP tutup lalu terkunci', async () => {
    const db = makeDb();
    db.prepare("INSERT INTO bots (id,user_id,pair,strategy,capital_idr,risk) VALUES (1,1,'BTC/USDT','dca',10000000,'sedang')").run();
    db.prepare("INSERT INTO positions (bot_id,pair,side,quantity,entry_price,status,opened_at) VALUES (1,'BTC/USDT','LONG',0.5,1600000,'open','2026-12-10T00:00:00Z')").run();
    await emergencyStopBot(db, 1, 1, 'target'); // DCA TP 10% SL 8%
    // +1%: belum target; DCA tidak boleh menambah posisi.
    await withPrice(101, () => runEngineTick(db, { userId: 1 }));
    assert.equal((db.prepare('SELECT quantity FROM positions WHERE bot_id=1').get() as any).quantity, 0.5);
    assert.equal((db.prepare('SELECT COUNT(*) c FROM transactions').get() as any).c, 0);
    let bot = db.prepare('SELECT emergency_stopped,close_on_target FROM bots WHERE id=1').get() as any;
    assert.deepEqual([bot.emergency_stopped,bot.close_on_target],[0,1]);
    // +11%: melewati TP yang ditentukan -> tutup + terkunci.
    await withPrice(111, () => runEngineTick(db, { userId: 1 }));
    const pos = db.prepare('SELECT status,quantity FROM positions WHERE bot_id=1').get() as any;
    assert.deepEqual([pos.status,pos.quantity],['closed',0]);
    bot = db.prepare('SELECT status,emergency_stopped,close_on_target FROM bots WHERE id=1').get() as any;
    assert.deepEqual([bot.status,bot.emergency_stopped,bot.close_on_target],['jeda',1,0]);
    const tx = db.prepare('SELECT side FROM transactions WHERE bot_id=1').all() as any[];
    assert.deepEqual(tx.map((t)=>t.side),['SELL']);
    db.close();
  });

  it('sentuh SL short: cover lalu terkunci', async () => {
    const db = makeDb();
    db.prepare("INSERT INTO bots (id,user_id,pair,strategy,capital_idr,risk) VALUES (2,1,'BTC/USDT','scalping',10000000,'sedang')").run();
    db.prepare("INSERT INTO positions (bot_id,pair,side,quantity,entry_price,status,opened_at) VALUES (2,'BTC/USDT','SHORT',0.5,1600000,'open','2026-12-10T00:00:00Z')").run();
    await emergencyStopBot(db, 2, 1, 'target'); // SL -0,3%
    await withPrice(100.5, () => runEngineTick(db, { userId: 1 })); // short -0,5%
    const bot = db.prepare('SELECT emergency_stopped,close_on_target FROM bots WHERE id=2').get() as any;
    assert.deepEqual([bot.emergency_stopped,bot.close_on_target],[1,0]);
    const tx = db.prepare('SELECT side FROM transactions WHERE bot_id=2').all() as any[];
    assert.equal(tx.length,1);
    assert.ok(['COVER','COVER_STOP_LOSS'].includes(tx[0].side));
    db.close();
  });

  it('modal 3 tombol sejajar horizontal, batal ikon saja, target nonaktif tanpa posisi', () => {
    const bots = readFileSync(join(root,'src/web/pages/Bots.tsx'),'utf8');
    const cancel = bots.indexOf('aria-label="Batal — tidak stop"');
    const target = bots.indexOf('Tutup saat target', cancel);
    const now = bots.indexOf('"Tutup sekarang"', target);
    assert.ok(cancel > 0 && target > cancel && now > target, 'urutan batal -> target -> sekarang');
    assert.match(bots, /className="btn btn-ghost emergency-cancel"[\s\S]{0,420}<CloseIcon \/>/);
    assert.doesNotMatch(bots, />\s*Batal — tidak stop\s*</);
    assert.match(bots, /disabled=\{busy === emergencyBot\.id \|\| !emergencyBot\.openPosition\}/);
    assert.match(bots, /confirmEmergencyStop\(emergencyBot, "target"\)/);
    assert.match(bots, /confirmEmergencyStop\(emergencyBot, "now"\)/);
    const css = readFileSync(join(root,'src/web/styles.css'),'utf8');
    assert.match(css, /\.emergency-actions \{ flex-direction: row; flex-wrap: nowrap;/);
    assert.match(css, /\.emergency-actions \.emergency-cancel \{ flex: 0 0 46px;/);
  });

  it('panah swap lebih besar + kontras mencolok tanpa glow', () => {
    const css = readFileSync(join(root,'src/web/styles.css'),'utf8');
    const arrow = css.match(/\.bot-swap-arrow \{\n    position: absolute;[\s\S]*?\n  \}/)?.[0] ?? '';
    assert.match(arrow, /width: 42px;\n    height: 42px;/);
    assert.match(arrow, /border: 2px solid #fff;/);
    assert.match(arrow, /background: linear-gradient\(135deg, #7c3aed, #00d99a\);/);
    assert.match(arrow, /color: #071126;/);
    assert.doesNotMatch(arrow, /box-shadow: 0 0/); // bayangan datar saja, bukan glow
    assert.match(css, /\.bot-swap-arrow svg \{ width: 26px; height: 26px; stroke-width: 3; \}/);
  });
});
