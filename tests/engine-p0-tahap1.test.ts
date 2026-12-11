/**
 * Regresi P0 tahap 1 engine Tuyul Trader:
 * 1. Worker Supabase memasang snapshot persister (intent terpersist
 *    sebelum Binance, versi diperbarui); konflik simpan akhir tidak
 *    mengirim POST kedua, pending direkonsiliasi siklus berikut.
 * 2. Tutup manual/Stop Darurat memakai jalur intent pending yang
 *    sama; unknown tidak diulang, endpoint tidak retry handler
 *    setelah order eksternal, catatan unknown/audit persist.
 * 3. Baris posisi baru tiap siklus (opened_at/id unik) sehingga
 *    closeKey siklus berikut tidak menabrak duplikat.
 * 4. Stop Darurat partial-fill: sisa exit-only sampai flat, belum
 *    terkunci penuh, sisa qty tampil di notifikasi/UI.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  emergencyStopBot,
  EmergencyStopError,
  manualCloseBotPosition,
  runEngineTick,
} from '../src/server/engine.js';
import { handleRequest, initDb } from '../src/server/index.js';
import { serializeDb, type Snapshot } from '../src/server/store.js';
import { cycleSupabase } from '../src/worker/cycle.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const UP = [100, 100, 100, 100, 100, 100, 98, 96, 95, 97];

interface MockState {
  price: number;
  orderPosts: number;
  orderQueries: number;
  events: string[];
  postQuantity: number | null;
  onOrderPost: (quantity: number) => Response;
  onOrderQuery: () => Response;
}

function binanceResponse(state: MockState, url: string, init?: RequestInit): Response | null {
  if (url.includes('/exchangeInfo')) {
    return new Response(JSON.stringify({ symbols: [{ filters: [
      { filterType: 'LOT_SIZE', minQty: '0.00001', maxQty: '100000', stepSize: '0.00001' },
      { filterType: 'NOTIONAL', minNotional: '5' },
    ] }] }), { status: 200 });
  }
  if (url.includes('/ticker/price')) {
    return new Response(JSON.stringify({ price: String(state.price) }), { status: 200 });
  }
  if (url.includes('/api/v3/order')) {
    if (init?.method === 'POST') {
      state.orderPosts += 1;
      state.events.push('binance-post');
      const body = new URLSearchParams(String(init.body ?? ''));
      const qty = Number(body.get('quantity'));
      state.postQuantity = qty;
      return state.onOrderPost(qty);
    }
    state.orderQueries += 1;
    state.events.push('binance-query');
    return state.onOrderQuery();
  }
  return null;
}

function filled(qty: number, price: number, status = 'FILLED'): Response {
  return new Response(JSON.stringify({
    orderId: 9001, status,
    executedQty: String(qty),
    cummulativeQuoteQty: String(qty * price),
    fills: [{ price: String(price), qty: String(qty), commission: '0', commissionAsset: 'USDT' }],
  }), { status: 200 });
}

async function withMock<T>(
  state: MockState,
  fn: () => Promise<T>,
  extra?: (url: string, init?: RequestInit) => Response | null,
  testnetKey = true,
): Promise<T> {
  const original = globalThis.fetch;
  const old = {
    key: process.env.BINANCE_TESTNET_API_KEY,
    secret: process.env.BINANCE_TESTNET_API_SECRET,
    rate: process.env.USD_IDR_RATE,
  };
  if (testnetKey) {
    process.env.BINANCE_TESTNET_API_KEY = 'kunci-uji';
    process.env.BINANCE_TESTNET_API_SECRET = 'rahasia-uji';
  } else {
    delete process.env.BINANCE_TESTNET_API_KEY;
    delete process.env.BINANCE_TESTNET_API_SECRET;
  }
  process.env.USD_IDR_RATE = '16000';
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const fromExtra = extra?.(url, init);
    if (fromExtra) return fromExtra;
    const fromBinance = binanceResponse(state, url, init);
    if (fromBinance) return fromBinance;
    throw new Error(`fetch tidak dimock: ${url}`);
  }) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
    if (old.key === undefined) delete process.env.BINANCE_TESTNET_API_KEY;
    else process.env.BINANCE_TESTNET_API_KEY = old.key;
    if (old.secret === undefined) delete process.env.BINANCE_TESTNET_API_SECRET;
    else process.env.BINANCE_TESTNET_API_SECRET = old.secret;
    if (old.rate === undefined) delete process.env.USD_IDR_RATE;
    else process.env.USD_IDR_RATE = old.rate;
  }
}

function makeState(price: number): MockState {
  return {
    price, orderPosts: 0, orderQueries: 0, events: [], postQuantity: null,
    onOrderPost: (qty) => filled(qty, price),
    onOrderQuery: () => filled(0, price),
  };
}

function makeDb(pair: string, opts: { premium?: boolean; history?: number[] } = {}) {
  const db = new DatabaseSync(':memory:');
  initDb(db);
  const user = db.prepare("SELECT id FROM users WHERE username = 'nobi'").get() as { id: number };
  if (opts.premium) {
    db.prepare("UPDATE users SET tier = 'Premium', tier_granted_at = ?, tier_expires_at = NULL WHERE id = ?").run(new Date().toISOString(), user.id);
  }
  const now = new Date().toISOString();
  const bot = db.prepare(
    `INSERT INTO bots (user_id, environment, pair, strategy, capital_idr, risk, status,
       take_profit_pct, stop_loss_pct, created_at, updated_at)
     VALUES (?, 'testnet', ?, 'scalping', 10000000, 'sedang', 'aktif', 0.6, 0.3, ?, ?)`,
  ).run(user.id, pair, now, now);
  const botId = Number(bot.lastInsertRowid);
  if (opts.history) {
    db.prepare(
      `INSERT INTO engine_state (bot_id, history_json, realized_pnl_idr, tick_count, last_trade_tick, updated_at)
       VALUES (?, ?, 0, 0, -100, ?)`,
    ).run(botId, JSON.stringify(opts.history), now);
  }
  return { db, userId: user.id, botId };
}

function addPosition(db: DatabaseSync, botId: number, pair: string, qty: number, entryUsdt = 100) {
  const inserted = db.prepare(
    `INSERT INTO positions (bot_id, pair, side, quantity, entry_price, status, opened_at)
     VALUES (?, ?, 'LONG', ?, ?, 'open', ?)`,
  ).run(botId, pair, qty, entryUsdt * 16000, new Date().toISOString());
  return Number(inserted.lastInsertRowid);
}

describe('P0-1 worker Supabase persister intent', () => {
  it('intent terpersist sebelum Binance, konflik simpan akhir tanpa POST kedua, pending direkonsiliasi', async () => {
    const { db, botId } = makeDb('ETH/USDT', { premium: true, history: UP });
    const snapshot = serializeDb(db);
    db.close();

    // Snapshot Supabase stateful dengan versi bersyarat.
    let current: { data: Snapshot; version: string } = {
      data: snapshot, version: '2026-12-11T00:00:00.000Z',
    };
    let patches = 0;
    let conflictFinalOnce = true;
    const patchExpectedVersions: string[] = [];
    const state = makeState(99);
    let requestedQty = 0;
    state.onOrderPost = (qty) => { requestedQty = qty; return filled(qty, 99); };
    state.onOrderQuery = () => filled(requestedQty, 99);

    const supabase = (url: string, init?: RequestInit): Response | null => {
      if (!url.startsWith('https://contoh.supabase.co')) return null;
      const method = init?.method ?? 'GET';
      if (url.includes('tuyul_images')) {
        return new Response('[]', { status: 200 });
      }
      if (method === 'GET') {
        return new Response(JSON.stringify([{ data: current.data, updated_at: current.version }]), { status: 200 });
      }
      if (method === 'PATCH') {
        patches += 1;
        const expected = decodeURIComponent(new URL(url).searchParams.get('updated_at')?.replace(/^eq\./, '') ?? '');
        patchExpectedVersions.push(expected);
        const body = JSON.parse(String(init?.body)) as { data: Snapshot; updated_at: string };
        if (expected !== current.version) {
          return new Response('[]', { status: 200 });
        }
        // Simpan akhir siklus pertama konflik (penulis bersamaan
        // menang): snapshot intent yang sudah terpersist tetap ada.
        const hasPending = (body.data.orders ?? []).some((o) => o.status === 'pending');
        const hasApplied = (body.data.orders ?? []).some((o) => o.applied_at);
        if (conflictFinalOnce && hasApplied && !hasPending) {
          conflictFinalOnce = false;
          state.events.push('supabase-final-conflict');
          // Versi bergerak oleh penulis bersamaan, isi tetap snapshot intent.
          current = { data: current.data, version: '2026-12-11T00:00:09.000Z' };
          return new Response('[]', { status: 200 });
        }
        current = { data: body.data, version: body.updated_at };
        state.events.push(hasPending ? 'supabase-intent-persist' : 'supabase-save');
        return new Response(JSON.stringify([{ updated_at: body.updated_at }]), { status: 200 });
      }
      return new Response('[]', { status: 200 });
    };

    const cfg = { url: 'https://contoh.supabase.co', serviceRoleKey: 'kunci-palsu' };
    const opts = {
      instanceId: 'worker-uji', leaseStaleMs: 60_000, intervalMs: 2000,
      startedAtMs: Date.now(), mode: 'supabase',
    };
    await withMock(state, async () => {
      const first = await cycleSupabase(cfg, opts);
      assert.equal(first.conflict, true, 'simpan akhir konflik');
      assert.equal(state.orderPosts, 1, 'satu POST Binance');
      const intentAt = state.events.indexOf('supabase-intent-persist');
      const postAt = state.events.indexOf('binance-post');
      assert.ok(intentAt >= 0 && postAt > intentAt,
        `intent harus terpersist sebelum Binance: ${state.events.join(',')}`);
      // Versi simpan akhir = versi hasil persist intent, bukan versi awal.
      assert.notEqual(patchExpectedVersions[1], '2026-12-11T00:00:00.000Z');
      const pending = (current.data.orders ?? []).find((o) => o.status === 'pending');
      assert.ok(pending, 'intent pending ada di snapshot yang menang');
      assert.ok(pending.client_order_id && pending.intent_json);

      const second = await cycleSupabase(cfg, opts);
      assert.equal(second.ok, true);
      assert.equal(state.orderPosts, 1, 'tidak ada POST kedua saat rekonsiliasi');
      assert.ok(state.orderQueries >= 1, 'rekonsiliasi via origClientOrderId');
    }, supabase);

    const order = (current.data.orders ?? []).find((o) => Number(o.bot_id) === botId);
    assert.ok(order?.status === 'filled' || order?.status === 'partially_filled');
    assert.ok(order?.applied_at, 'fill rekonsiliasi applied tepat sekali');
    const txs = (current.data.transactions ?? []).filter((t) => Number(t.bot_id) === botId);
    assert.equal(txs.length, 1);
    const pos = (current.data.positions ?? []).find(
      (p) => Number(p.bot_id) === botId && p.status === 'open',
    );
    assert.ok(pos && Math.abs(Number(pos.quantity) - requestedQty) < 1e-9);
    assert.ok(patches >= 3);
  });
});

describe('P0-2 tutup manual/emergency jalur intent', () => {
  it('manual unknown: intent+audit persist, percobaan kedua diblokir pending, tick merekonsiliasi', async () => {
    const { db, userId, botId } = makeDb('SOL/USDT');
    addPosition(db, botId, 'SOL/USDT', 2);
    const state = makeState(100);
    state.onOrderPost = () => { throw new Error('timeout jaringan'); };
    state.onOrderQuery = () => filled(2, 100);
    await withMock(state, async () => {
      await assert.rejects(
        manualCloseBotPosition(db, botId, userId, 100),
        (err: unknown) => err instanceof EmergencyStopError && err.status === 503,
      );
      assert.equal(state.orderPosts, 1);
      const order = db.prepare(
        'SELECT status, client_order_id, intent_json, applied_at FROM orders WHERE bot_id = ?',
      ).get(botId) as any;
      assert.equal(order.status, 'unknown');
      assert.ok(order.client_order_id, 'client_order_id tersimpan');
      const intent = JSON.parse(order.intent_json);
      assert.equal(intent.origin, 'manual');
      assert.equal(intent.emergency, false);
      assert.equal(order.applied_at, null);
      const audit = db.prepare(
        "SELECT COUNT(*) AS c FROM audit_log WHERE action = 'testnet_order_unknown'",
      ).get() as any;
      assert.equal(audit.c, 1);
      const pos = db.prepare("SELECT quantity, status FROM positions WHERE bot_id = ?").get(botId) as any;
      assert.deepEqual([pos.quantity, pos.status], [2, 'open'], 'posisi belum dianggap tertutup');

      // Percobaan kedua tidak mengirim order lagi.
      await assert.rejects(
        manualCloseBotPosition(db, botId, userId, 100),
        (err: unknown) => err instanceof EmergencyStopError && err.status === 409,
      );
      assert.equal(state.orderPosts, 1, 'tidak ada POST kedua');

      await runEngineTick(db, { userId, source: 'dashboard' });
      assert.equal(state.orderPosts, 1);
      assert.ok(state.orderQueries >= 1);
    });
    const pos = db.prepare("SELECT quantity, status FROM positions WHERE bot_id = ?").get(botId) as any;
    assert.deepEqual([pos.quantity, pos.status], [0, 'closed']);
    const order = db.prepare('SELECT status, applied_at FROM orders WHERE bot_id = ?').get(botId) as any;
    assert.equal(order.status, 'filled');
    assert.ok(order.applied_at);
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS c FROM transactions WHERE bot_id = ? AND side = 'SELL'").get(botId) as any).c,
      1,
    );
    db.close();
  });

  it('endpoint close-position: konflik simpan akhir setelah order eksternal tidak mengulang handler', async () => {
    const { db, userId, botId } = makeDb('LINK/USDT');
    addPosition(db, botId, 'LINK/USDT', 2);
    const tokenHash = createHash('sha256').update('token-sesi-close').digest('hex');
    const now = new Date().toISOString();
    db.prepare(
      'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
    ).run(tokenHash, userId, now, new Date(Date.now() + 3_600_000).toISOString());
    let current: { data: Snapshot; version: string } = {
      data: serializeDb(db), version: '2026-12-11T01:00:00.000Z',
    };
    db.close();

    let statePatches = 0;
    const state = makeState(100);
    state.onOrderPost = () => { throw new Error('timeout jaringan'); };
    const supabase = (url: string, init?: RequestInit): Response | null => {
      if (!url.startsWith('https://contoh.supabase.co')) return null;
      const method = init?.method ?? 'GET';
      if (url.includes('tuyul_images')) return new Response('[]', { status: 200 });
      if (method === 'GET') {
        if (url.includes('select=updated_at') && !url.includes('data')) {
          return new Response(JSON.stringify([{ updated_at: current.version }]), { status: 200 });
        }
        return new Response(JSON.stringify([{ data: current.data, updated_at: current.version }]), { status: 200 });
      }
      if (method === 'PATCH') {
        statePatches += 1;
        const expected = decodeURIComponent(new URL(url).searchParams.get('updated_at')?.replace(/^eq\./, '') ?? '');
        const body = JSON.parse(String(init?.body)) as { data: Snapshot; updated_at: string };
        // Patch ke-3 = simpan akhir handler: konflik sekali.
        if (statePatches === 3) {
          current = { data: current.data, version: '2026-12-11T01:00:09.000Z' };
          return new Response('[]', { status: 200 });
        }
        if (expected !== current.version) return new Response('[]', { status: 200 });
        current = { data: body.data, version: body.updated_at };
        return new Response(JSON.stringify([{ updated_at: body.updated_at }]), { status: 200 });
      }
      return new Response('[]', { status: 200 });
    };

    const oldEnv = {
      url: process.env.SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY,
    };
    process.env.TUYUL_LOGIN_PASSWORD = 'kata-sandi-awal-123';
    process.env.SUPABASE_URL = 'https://contoh.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'kunci-palsu';
    try {
      await withMock(state, async () => {
        const req = Readable.from([Buffer.from(JSON.stringify({ pct: 100 }))]) as never as Record<string, unknown>;
        req.method = 'POST';
        req.url = `/api/bots/${botId}/close-position`;
        req.headers = {
          'content-type': 'application/json',
          cookie: 'tuyul_session=token-sesi-close',
        };
        let status = 0;
        let payload = '';
        const res = {
          headersSent: false,
          setHeader() {},
          writeHead(code: number) { status = code; this.headersSent = true; },
          end(chunk?: string) { if (chunk) payload += chunk; },
        };
        await handleRequest(req as never, res as never);
        assert.equal(status, 503, payload);
        assert.match(payload, /belum diketahui/);
      }, supabase);
    } finally {
      if (oldEnv.url === undefined) delete process.env.SUPABASE_URL;
      else process.env.SUPABASE_URL = oldEnv.url;
      if (oldEnv.key === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      else process.env.SUPABASE_SERVICE_ROLE_KEY = oldEnv.key;
    }
    assert.equal(state.orderPosts, 1, 'handler tidak diulang, tidak ada POST kedua');
    const order = (current.data.orders ?? []).find((o) => Number(o.bot_id) === botId);
    assert.equal(order?.status, 'unknown', 'catatan unknown persist di snapshot akhir');
    assert.ok(order?.client_order_id && order?.intent_json);
    const audits = (current.data.audit_log ?? []).filter((a) => a.action === 'testnet_order_unknown');
    assert.ok(audits.length >= 1, 'audit unknown persist');
  });
});

describe('P0-3 baris posisi baru tiap siklus', () => {
  it('open-close-open-close: id/opened_at baru, closeKey tidak duplikat', async () => {
    const { db, userId, botId } = makeDb('LTC/USDT', { history: UP });
    // Siklus lama yang sudah closed.
    db.prepare(
      `INSERT INTO positions (bot_id, pair, side, quantity, entry_price, status, opened_at, closed_at)
       VALUES (?, 'LTC/USDT', 'LONG', 0, 0, 'closed', '2026-12-01T00:00:00.000Z', '2026-12-01T01:00:00.000Z')`,
    ).run(botId);
    const state = makeState(99);
    await withMock(state, async () => {
      await runEngineTick(db, { userId, source: 'dashboard' });
      let rows = db.prepare(
        'SELECT id, status, quantity, opened_at FROM positions WHERE bot_id = ? ORDER BY id',
      ).all(botId) as any[];
      assert.equal(rows.length, 2, 'baris baru, baris closed lama tidak dipakai ulang');
      assert.equal(rows[0].status, 'closed');
      assert.equal(rows[1].status, 'open');
      assert.ok(rows[1].quantity > 0);
      assert.notEqual(rows[1].opened_at, rows[0].opened_at);

      const firstClose = await manualCloseBotPosition(db, botId, userId, 100);
      assert.equal(firstClose.closedPosition.remainingQuantity, 0);

      // Siklus berikut: buka lagi lalu Stop Darurat, tanpa 409 duplikat.
      const tickMs = Date.now() + 6 * 60_000;
      db.prepare(
        "UPDATE engine_state SET history_json = ?, last_trade_tick = -100, updated_at = ? WHERE bot_id = ?",
      ).run(JSON.stringify(UP), new Date(tickMs).toISOString(), botId);
      await runEngineTick(db, { userId, source: 'dashboard', nowMs: tickMs }); // cooldown tutup manual 5 mnt lewat
      rows = db.prepare(
        'SELECT id, status, quantity, opened_at FROM positions WHERE bot_id = ? ORDER BY id',
      ).all(botId) as any[];
      assert.equal(rows.length, 3);
      assert.equal(rows[2].status, 'open');
      const emergency = await emergencyStopBot(db, botId, userId, 'now');
      assert.equal(emergency.closedPosition?.remainingQuantity, 0);
      const bot = db.prepare(
        'SELECT emergency_stopped, emergency_exit_only FROM bots WHERE id = ?',
      ).get(botId) as any;
      assert.deepEqual([bot.emergency_stopped, bot.emergency_exit_only], [1, 0]);
    }, undefined, false);
    db.close();
  });
});

describe('P0-4 Stop Darurat partial-fill exit-only', () => {
  it('sisa tidak terkunci penuh, tick exit-only tanpa entry, flat manual baru terkunci', async () => {
    const { db, userId, botId } = makeDb('XRP/USDT');
    addPosition(db, botId, 'XRP/USDT', 2);
    const state = makeState(100);
    let posts = 0;
    state.onOrderPost = (qty) => {
      posts += 1;
      // Pertama partial 1 dari 2, berikutnya filled penuh.
      return posts === 1 ? filled(1, 100, 'PARTIALLY_FILLED') : filled(qty, 100);
    };
    await withMock(state, async () => {
      const result = await emergencyStopBot(db, botId, userId, 'now');
      assert.equal(result.closedPosition?.remainingQuantity, 1);
      assert.equal(result.closedPosition?.exitOnly, true);
      assert.equal(result.closedPosition?.emergencyStopped, false);
      let bot = db.prepare(
        `SELECT status, emergency_stopped, emergency_exit_only, close_on_target,
                close_target_tp_pct, close_target_sl_pct FROM bots WHERE id = ?`,
      ).get(botId) as any;
      assert.deepEqual(
        [bot.status, bot.emergency_stopped, bot.emergency_exit_only, bot.close_on_target],
        ['jeda', 0, 1, 1],
        'sisa exit-only, belum terkunci penuh',
      );
      assert.ok(bot.close_target_tp_pct > 0 && bot.close_target_sl_pct > 0, 'TP/SL beku untuk sisa');
      const notif = db.prepare(
        "SELECT title, body FROM notifications WHERE bot_id = ? ORDER BY id DESC LIMIT 1",
      ).get(botId) as any;
      assert.match(notif.title, /sebagian/);
      assert.match(notif.body, /sisa 1 XRP/);
      assert.match(notif.body, /exit-only/);
      assert.match(notif.body, /belum terkunci penuh/);

      // Tick memilih bot exit-only, tidak membuka posisi baru.
      const summary = await runEngineTick(db, { userId, source: 'dashboard' });
      assert.ok(summary.botsChecked >= 1);
      assert.ok(summary.exitOnlyBots >= 1);
      assert.equal(state.orderPosts, 1, 'tick tanpa sinyal exit tidak order');
      const pos = db.prepare(
        "SELECT quantity, status FROM positions WHERE bot_id = ? AND status = 'open'",
      ).get(botId) as any;
      assert.equal(pos.quantity, 1);

      // Tutup sisa manual -> flat -> baru terkunci penuh.
      const manual = await manualCloseBotPosition(db, botId, userId, 100);
      assert.equal(manual.closedPosition.remainingQuantity, 0);
      bot = db.prepare(
        'SELECT status, emergency_stopped, emergency_exit_only, close_on_target FROM bots WHERE id = ?',
      ).get(botId) as any;
      assert.deepEqual(
        [bot.status, bot.emergency_stopped, bot.emergency_exit_only, bot.close_on_target],
        ['jeda', 1, 0, 0],
      );
    });
    db.close();
  });

  it('trailing mengawal sisa exit-only sampai flat lalu terkunci', async () => {
    const { db, userId, botId } = makeDb('DOGE/USDT', {
      history: [100, 100.2, 100.4, 100.5, 100.45, 100.4],
    });
    addPosition(db, botId, 'DOGE/USDT', 10);
    db.prepare(
      `UPDATE bots SET status = 'jeda', emergency_stopped = 0, emergency_exit_only = 1,
         close_on_target = 1, close_target_tp_pct = 0.6, close_target_sl_pct = 0.3
       WHERE id = ?`,
    ).run(botId);
    db.prepare(
      'UPDATE engine_state SET peak_pnl_pct = 0.5 WHERE bot_id = ?',
    ).run(botId);
    const state = makeState(100.3); // +0,3%: di bawah TP, trailing mundur dari puncak 0,5%
    await withMock(state, async () => {
      await runEngineTick(db, { userId, source: 'dashboard' });
    });
    assert.equal(state.orderPosts, 1, 'trailing menutup sisa');
    const pos = db.prepare(
      'SELECT quantity, status FROM positions WHERE bot_id = ? ORDER BY id DESC LIMIT 1',
    ).get(botId) as any;
    assert.deepEqual([pos.quantity, pos.status], [0, 'closed']);
    const bot = db.prepare(
      'SELECT emergency_stopped, emergency_exit_only, close_on_target FROM bots WHERE id = ?',
    ).get(botId) as any;
    assert.deepEqual([bot.emergency_stopped, bot.emergency_exit_only, bot.close_on_target], [1, 0, 0]);
    db.close();
  });

  it('UI badge/toast menampilkan sisa qty exit-only, bukan Ditutup', () => {
    const ui = readFileSync(join(root, 'src/web/components/ui.tsx'), 'utf8');
    assert.match(ui, /Stop Darurat · Sisa/);
    assert.match(ui, /exit-only/);
    assert.match(ui, /emergencyExitOnly/);
    const bots = readFileSync(join(root, 'src/web/pages/Bots.tsx'), 'utf8');
    assert.match(bots, /stop darurat sebagian: sisa posisi/);
    assert.match(bots, /belum terkunci penuh/);
    assert.match(bots, /remainingQuantity/);
    const chart = readFileSync(join(root, 'src/web/components/BotActionChart.tsx'), 'utf8');
    assert.match(chart, /exit-only/);
  });
});
