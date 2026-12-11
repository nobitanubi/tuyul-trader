/**
 * Regresi tahap 2 engine Tuyul Trader:
 * 1. Lease worker: hanya worker aktif dihitung hidup (dua standby
 *    tidak deadlock), klaim atomik/CAS, standby Supabase tidak
 *    menulis snapshot, heartbeat berkala selama tick panjang,
 *    fencing token menghentikan worker lama setelah takeover.
 * 2. Idempotency berbasis identitas keputusan/state (versi state
 *    posisi), bukan bucket wall-clock: tick bersamaan lintas sumber
 *    tidak dobel, keputusan sah berikutnya tidak tertekan, attempt
 *    naik setelah failed terminal.
 * 3. Pause konsisten: jeda entry, exit dikawal di semua jalur.
 * 4. Stop Darurat per bot + tutup manual tetap bisa saat stop
 *    global aktif; tutup manual tidak mengunci bot.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  claimEngineTickThrottle,
  emergencyStopBot,
  manualCloseBotPosition,
  runEngineTick,
} from '../src/server/engine.js';
import { initDb } from '../src/server/index.js';
import {
  claimWorkerLease,
  liveWorkerInstance,
  recordHeartbeat,
  renewWorkerLease,
  workerLeaseHeld,
} from '../src/server/monitoring.js';
import { serializeDb, type Snapshot } from '../src/server/store.js';
import { cycleOnDb, cycleSupabase } from '../src/worker/cycle.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const UP = [100, 100, 100, 100, 100, 100, 98, 96, 95, 97];

interface Mock {
  price: number;
  orderPosts: number;
  onPrice?: () => void | Promise<void>;
  onOrderPost?: (qty: number) => Response;
}

function filled(qty: number, price: number): Response {
  return new Response(JSON.stringify({
    orderId: 7001, status: 'FILLED', executedQty: String(qty),
    cummulativeQuoteQty: String(qty * price),
    fills: [{ price: String(price), qty: String(qty), commission: '0', commissionAsset: 'USDT' }],
  }), { status: 200 });
}

async function withMock<T>(
  mock: Mock,
  fn: () => Promise<T>,
  extra?: (url: string, init?: RequestInit) => Response | null,
  testnetKey = false,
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
    if (url.includes('/exchangeInfo')) {
      return new Response(JSON.stringify({ symbols: [{ filters: [
        { filterType: 'LOT_SIZE', minQty: '0.00001', maxQty: '100000', stepSize: '0.00001' },
        { filterType: 'NOTIONAL', minNotional: '5' },
      ] }] }), { status: 200 });
    }
    if (url.includes('/ticker/price')) {
      await mock.onPrice?.();
      return new Response(JSON.stringify({ price: String(mock.price) }), { status: 200 });
    }
    if (url.includes('/api/v3/order') && init?.method === 'POST') {
      mock.orderPosts += 1;
      const qty = Number(new URLSearchParams(String(init.body ?? '')).get('quantity'));
      return mock.onOrderPost ? mock.onOrderPost(qty) : filled(qty, mock.price);
    }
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

function makeDb(opts: {
  pair?: string; status?: string; strategy?: string; history?: number[];
  premium?: boolean;
} = {}) {
  const db = new DatabaseSync(':memory:');
  initDb(db);
  const user = db.prepare("SELECT id FROM users WHERE username = 'nobi'").get() as { id: number };
  if (opts.premium) {
    db.prepare("UPDATE users SET tier = 'Premium', tier_granted_at = ?, tier_expires_at = NULL WHERE id = ?")
      .run(new Date().toISOString(), user.id);
  }
  const now = new Date().toISOString();
  const bot = db.prepare(
    `INSERT INTO bots (user_id, environment, pair, strategy, capital_idr, risk, status,
       take_profit_pct, stop_loss_pct, created_at, updated_at)
     VALUES (?, 'testnet', ?, ?, 10000000, 'sedang', ?, 0.6, 0.3, ?, ?)`,
  ).run(user.id, opts.pair ?? 'ETH/USDT', opts.strategy ?? 'scalping', opts.status ?? 'aktif', now, now);
  const botId = Number(bot.lastInsertRowid);
  db.prepare(
    `INSERT INTO engine_state (bot_id, history_json, realized_pnl_idr, tick_count, last_trade_tick, updated_at)
     VALUES (?, ?, 0, 0, -100, ?)`,
  ).run(botId, JSON.stringify(opts.history ?? UP), now);
  return { db, userId: user.id, botId };
}

function addPosition(db: DatabaseSync, botId: number, pair: string, qty: number, entryUsdt = 100) {
  const inserted = db.prepare(
    `INSERT INTO positions (bot_id, pair, side, quantity, entry_price, status, opened_at)
     VALUES (?, ?, 'LONG', ?, ?, 'open', ?)`,
  ).run(botId, pair, qty, entryUsdt * 16000, new Date().toISOString());
  return Number(inserted.lastInsertRowid);
}

function supabaseMock(initial: Snapshot) {
  const state = {
    current: { data: initial, version: '2026-12-11T02:00:00.000Z' },
    patches: 0,
  };
  const handler = (url: string, init?: RequestInit): Response | null => {
    if (!url.startsWith('https://contoh.supabase.co')) return null;
    const method = init?.method ?? 'GET';
    if (url.includes('tuyul_images')) return new Response('[]', { status: 200 });
    if (method === 'GET') {
      return new Response(JSON.stringify([{ data: state.current.data, updated_at: state.current.version }]), { status: 200 });
    }
    if (method === 'PATCH') {
      state.patches += 1;
      const expected = decodeURIComponent(new URL(url).searchParams.get('updated_at')?.replace(/^eq\./, '') ?? '');
      const body = JSON.parse(String(init?.body)) as { data: Snapshot; updated_at: string };
      if (expected !== state.current.version) return new Response('[]', { status: 200 });
      state.current = { data: body.data, version: body.updated_at };
      return new Response(JSON.stringify([{ updated_at: body.updated_at }]), { status: 200 });
    }
    return new Response('[]', { status: 200 });
  };
  return { state, handler, cfg: { url: 'https://contoh.supabase.co', serviceRoleKey: 'kunci-palsu' } };
}

const cycleOpts = (instanceId: string, extra: Record<string, unknown> = {}) => ({
  instanceId, leaseStaleMs: 60_000, intervalMs: 2000,
  startedAtMs: Date.now(), mode: 'supabase', ...extra,
});

// ---------------------------------------------------------------- lease
describe('tahap2 lease worker', () => {
  it('dua standby tidak deadlock: heartbeat standby tidak dihitung hidup, klaim pertama menang', () => {
    const db = new DatabaseSync(':memory:');
    initDb(db);
    const now = Date.now();
    recordHeartbeat(db, { source: 'worker', instanceId: 'standby-a', status: 'standby', nowMs: now - 1000 });
    recordHeartbeat(db, { source: 'worker', instanceId: 'standby-b', status: 'standby', nowMs: now - 500 });
    assert.equal(liveWorkerInstance(db, 'standby-a', 60_000, now), null, 'standby lain bukan leader');
    assert.equal(liveWorkerInstance(db, 'standby-b', 60_000, now), null);

    const first = claimWorkerLease(db, 'standby-a', 60_000, now);
    assert.equal(first.claimed, true);
    const second = claimWorkerLease(db, 'standby-b', 60_000, now + 1000);
    assert.equal(second.claimed, false, 'worker kedua standby');
    if (!second.claimed) assert.equal(second.leaderInstanceId, 'standby-a');

    // Renew token salah ditolak; takeover setelah kedaluwarsa menaikkan token.
    if (first.claimed) {
      assert.equal(renewWorkerLease(db, 'standby-a', first.lease.fencingToken + 99, 60_000, now), false);
      const takeover = claimWorkerLease(db, 'standby-b', 60_000, now + 61_000);
      // Heartbeat aktif standby-a belum ada (baru klaim), lease kedaluwarsa.
      assert.equal(takeover.claimed, true);
      if (takeover.claimed) {
        assert.ok(takeover.lease.fencingToken > first.lease.fencingToken, 'fencing token naik');
        assert.equal(workerLeaseHeld(db, 'standby-a', first.lease.fencingToken, now + 61_000), false,
          'worker lama ter-fence');
        assert.equal(renewWorkerLease(db, 'standby-a', first.lease.fencingToken, 60_000, now + 61_000), false);
      }
    }
    db.close();
  });

  it('cycleOnDb: worker kedua standby tanpa tick, takeover setelah lease+heartbeat basi', async () => {
    const { db } = makeDb();
    const mock: Mock = { price: 99, orderPosts: 0 };
    await withMock(mock, async () => {
      const a = await cycleOnDb(db, cycleOpts('worker-a', { mode: 'sqlite' }));
      assert.equal(a.standby, false);
      assert.ok(a.fencingToken !== null && a.fencingToken >= 1);
      const b = await cycleOnDb(db, cycleOpts('worker-b', { mode: 'sqlite' }));
      assert.equal(b.standby, true, 'worker kedua standby');
      assert.equal(b.summary, null, 'standby tidak tick');
      assert.equal(b.leaderInstanceId, 'worker-a');
      assert.ok((b.leaseExpiresAtMs ?? 0) > Date.now(), 'health standby tahu leader segar');

      // Leader mati: lease kedaluwarsa + heartbeat basi.
      const past = new Date(Date.now() - 120_000).toISOString();
      db.prepare('UPDATE ops_worker_lease SET expires_at = ?, heartbeat_at = ?').run(past, past);
      db.prepare("UPDATE ops_heartbeats SET last_seen_at = ? WHERE instance_id = 'worker-a'").run(past);
      const takeover = await cycleOnDb(db, cycleOpts('worker-b', { mode: 'sqlite' }));
      assert.equal(takeover.standby, false, 'standby mengambil alih');
      assert.ok((takeover.fencingToken ?? 0) > (a.fencingToken ?? 0));
    });
    db.close();
  });

  it('standby Supabase tidak menulis snapshot sama sekali', async () => {
    const { db } = makeDb();
    const claim = claimWorkerLease(db, 'leader', 60_000);
    assert.equal(claim.claimed, true);
    recordHeartbeat(db, { source: 'worker', instanceId: 'leader', status: 'ok' });
    const snapshot = serializeDb(db);
    db.close();
    const sb = supabaseMock(snapshot);
    const mock: Mock = { price: 99, orderPosts: 0 };
    const result = await withMock(mock, () => cycleSupabase(sb.cfg, cycleOpts('cadangan')), sb.handler);
    assert.equal(result.standby, true);
    assert.equal(result.leaderInstanceId, 'leader');
    assert.equal(sb.state.patches, 0, 'standby nol tulis snapshot (tanpa konflik heartbeat)');
  });

  it('dua worker Supabase start bersamaan: satu klaim CAS menang, satu standby, satu order', async () => {
    const { db } = makeDb({ premium: true });
    const snapshot = serializeDb(db);
    db.close();
    const sb = supabaseMock(snapshot);
    const mock: Mock = { price: 99, orderPosts: 0 };
    const results = await withMock(mock, () => Promise.all([
      cycleSupabase(sb.cfg, cycleOpts('worker-1')),
      cycleSupabase(sb.cfg, cycleOpts('worker-2')),
    ]), sb.handler);
    assert.equal(results.filter((r) => r.standby).length, 1, 'tepat satu standby');
    assert.equal(results.filter((r) => !r.standby && r.ok).length, 1, 'tepat satu leader tick');
    const orders = sb.state.current.data.orders ?? [];
    assert.equal(orders.length, 1, 'satu order paper, tidak dobel');
    assert.equal(orders[0].status, 'filled');
  });

  it('heartbeat berkala memperpanjang lease selama tick Supabase panjang', async () => {
    const { db } = makeDb({ premium: true });
    const snapshot = serializeDb(db);
    db.close();
    const sb = supabaseMock(snapshot);
    const started = Date.now();
    const mock: Mock = {
      price: 99, orderPosts: 0,
      onPrice: () => new Promise((r) => setTimeout(r, 450)),
    };
    const result = await withMock(
      mock,
      () => cycleSupabase(sb.cfg, cycleOpts('worker-lama', { leaseStaleMs: 900, heartbeatMs: 100 })),
      sb.handler,
    );
    assert.equal(result.ok, true, result.error ?? '');
    assert.equal(result.standby, false);
    assert.ok(sb.state.patches >= 3, `klaim + heartbeat merge + simpan akhir, dapat ${sb.state.patches}`);
    const lease = (sb.state.current.data.ops_worker_lease ?? [])[0];
    assert.ok(lease, 'lease tersimpan');
    assert.ok(Date.parse(String(lease.expires_at)) > started + 900,
      'expiry diperpanjang heartbeat berkala, bukan hanya akhir siklus');
  });

  it('fencing: lease diambil alih tengah tick -> worker lama tidak order', async () => {
    const { db, botId } = makeDb({ premium: true });
    let hijacked = false;
    const mock: Mock = {
      price: 99, orderPosts: 0,
      onPrice: () => {
        if (hijacked) return;
        hijacked = true;
        // Lease worker-a kedaluwarsa & diambil alih worker-b saat
        // tick worker-a masih berjalan (harga sedang diambil).
        const past = new Date(Date.now() - 120_000).toISOString();
        db.prepare('UPDATE ops_worker_lease SET expires_at = ?, heartbeat_at = ?').run(past, past);
        const claim = claimWorkerLease(db, 'worker-b', 60_000);
        assert.equal(claim.claimed, true);
      },
    };
    const result = await withMock(mock, () =>
      cycleOnDb(db, cycleOpts('worker-a', { mode: 'sqlite' })));
    assert.equal(result.standby, true, 'worker lama menyadari takeover');
    const orders = db.prepare('SELECT COUNT(*) AS c FROM orders WHERE bot_id = ?').get(botId) as { c: number };
    assert.equal(orders.c, 0, 'tidak ada order setelah lease diambil alih');
    db.close();
  });
});

// ----------------------------------------------------------- idempotency
describe('tahap2 idempotency berbasis state', () => {
  it('tick bersamaan dashboard+worker (bucket beda) hanya satu order', async () => {
    const { db, userId, botId } = makeDb({ premium: true });
    const mock: Mock = { price: 99, orderPosts: 0 };
    await withMock(mock, async () => {
      const [a, b] = await Promise.all([
        runEngineTick(db, { userId, source: 'dashboard', bucketMs: 1000 }),
        runEngineTick(db, { source: 'worker', bucketMs: 60_000 }),
      ]);
      assert.equal(a.orders + b.orders, 1, 'tepat satu tick order');
    });
    const orders = db.prepare('SELECT idempotency_key, status FROM orders WHERE bot_id = ?').all(botId) as any[];
    assert.equal(orders.length, 1);
    assert.match(orders[0].idempotency_key, /^engine:\d+:v0:p0:open:a1$/);
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM transactions WHERE bot_id = ?').get(botId) as any).c, 1);
    db.close();
  });

  it('keputusan sah berikutnya di detik yang sama tidak tertekan (open lalu TP close)', async () => {
    const { db, userId, botId } = makeDb({ premium: true });
    const mock: Mock = { price: 99, orderPosts: 0 };
    const sameNow = Date.now();
    await withMock(mock, async () => {
      const open = await runEngineTick(db, { userId, source: 'dashboard', nowMs: sameNow });
      assert.equal(open.orders, 1);
      mock.price = 100; // +1% dari entry ~99, melewati TP 0,6%
      const close = await runEngineTick(db, { userId, source: 'worker', nowMs: sameNow });
      assert.equal(close.orders, 1, 'TP close sah tidak tertekan bucket/identitas lama');
    });
    const keys = (db.prepare('SELECT idempotency_key FROM orders WHERE bot_id = ? ORDER BY id').all(botId) as any[])
      .map((r) => r.idempotency_key);
    assert.equal(keys.length, 2);
    assert.match(keys[0], /:v0:p0:open:a1$/);
    assert.match(keys[1], /:v1:p\d+:close:a1$/, 'versi state naik setelah fill open');
    db.close();
  });

  it('partial TP lalu tutup sisa: versi naik, keputusan kedua sah', async () => {
    const { db, userId, botId } = makeDb({ strategy: 'dca', history: [100, 100, 100, 100, 100, 100] });
    addPosition(db, botId, 'ETH/USDT', 2);
    const mock: Mock = { price: 101, orderPosts: 0 }; // +1% > TP
    await withMock(mock, async () => {
      const first = await runEngineTick(db, { userId, source: 'dashboard' });
      assert.equal(first.orders, 1, 'partial TP 50%');
      let pos = db.prepare("SELECT quantity, status FROM positions WHERE bot_id = ? AND status = 'open'").get(botId) as any;
      assert.ok(pos && Math.abs(pos.quantity - 1) < 1e-9, 'sisa 50%');
      const second = await runEngineTick(db, { userId, source: 'dashboard' });
      assert.equal(second.orders, 1, 'tutup sisa tidak tertekan');
      pos = db.prepare('SELECT quantity, status FROM positions WHERE bot_id = ? ORDER BY id DESC LIMIT 1').get(botId) as any;
      assert.deepEqual([pos.quantity, pos.status], [0, 'closed']);
    });
    db.close();
  });

  it('attempt naik setelah failed terminal; retry sah berikutnya order dengan key baru', async () => {
    const { db, userId, botId } = makeDb({ premium: true });
    let posts = 0;
    const mock: Mock = {
      price: 99, orderPosts: 0,
      onOrderPost: (qty) => {
        posts += 1;
        if (posts === 1) {
          return new Response(JSON.stringify({ code: -2010, msg: 'insufficient balance' }), { status: 400 });
        }
        return filled(qty, 99);
      },
    };
    await withMock(mock, async () => {
      const first = await runEngineTick(db, { userId, source: 'dashboard' });
      assert.equal(first.orders, 0);
      assert.equal(first.rejected, 1, 'order testnet gagal pasti');
      // Tick berikutnya sinyal entry muncul lagi (riwayat/cooldown
      // segar seperti waktu berjalan): retry keputusan yang sama
      // pada versi state yang sama harus attempt baru.
      db.prepare('UPDATE engine_state SET history_json = ?, last_trade_tick = -100 WHERE bot_id = ?')
        .run(JSON.stringify(UP), botId);
      const retry = await runEngineTick(db, { userId, source: 'dashboard' });
      assert.equal(retry.orders, 1, 'retry setelah failed terminal jalan');
    }, undefined, true);
    const orders = db.prepare(
      'SELECT idempotency_key, status FROM orders WHERE bot_id = ? ORDER BY id',
    ).all(botId) as any[];
    assert.equal(orders.length, 2, JSON.stringify(orders));
    assert.match(orders[0].idempotency_key, /:open:a1$/);
    assert.equal(orders[0].status, 'failed');
    assert.match(orders[1].idempotency_key, /:open:a2$/, 'attempt baru, bukan bucket baru');
    assert.ok(['filled', 'partially_filled'].includes(orders[1].status), orders[1].status);
    db.close();
  });

  it('throttle tick dashboard: klaim atomik, pemenang kedua ditolak sampai interval lewat', () => {
    const { db, userId } = makeDb();
    const now = Date.now();
    assert.equal(claimEngineTickThrottle(db, userId, now, 2000), true);
    assert.equal(claimEngineTickThrottle(db, userId, now, 2000), false, 'bersamaan tidak lolos dua-duanya');
    assert.equal(claimEngineTickThrottle(db, userId, now + 1000, 2000), false);
    assert.equal(claimEngineTickThrottle(db, userId, now + 2000, 2000), true);
    db.close();
  });
});

// ----------------------------------------------------------------- pause
describe('tahap2 Pause konsisten', () => {
  it('jeda normal tanpa gate: TP tetap menutup di dashboard/worker/cron', async () => {
    for (const source of ['dashboard', 'worker', 'cron'] as const) {
      const { db, userId, botId } = makeDb({ status: 'jeda', premium: true });
      addPosition(db, botId, 'ETH/USDT', 1); // entry 100
      const mock: Mock = { price: 101, orderPosts: 0 }; // +1% > TP
      const summary = await withMock(mock, () =>
        runEngineTick(db, { userId, source }));
      assert.equal(summary.botsChecked, 1, source);
      assert.equal(summary.exitOnlyBots, 1, source);
      assert.equal(summary.orders, 1, `${source}: exit TP jalan saat jeda`);
      const pos = db.prepare('SELECT status FROM positions WHERE bot_id = ?').get(botId) as any;
      assert.equal(pos.status, 'closed', source);
      const bot = db.prepare('SELECT status, emergency_stopped FROM bots WHERE id = ?').get(botId) as any;
      assert.deepEqual([bot.status, bot.emergency_stopped], ['jeda', 0], 'Pause tidak mengunci');
      db.close();
    }
  });

  it('jeda: SL tetap menutup, entry/add tidak jalan, jeda flat tidak tick', async () => {
    // SL
    {
      const { db, userId, botId } = makeDb({ status: 'jeda', premium: true });
      addPosition(db, botId, 'ETH/USDT', 1);
      const mock: Mock = { price: 99.5, orderPosts: 0 }; // -0,5% <= -SL 0,3%
      const summary = await withMock(mock, () => runEngineTick(db, { userId, source: 'dashboard' }));
      assert.equal(summary.orders, 1, 'SL jalan saat jeda');
      db.close();
    }
    // DCA add saat jeda diblokir (entry), posisi tetap.
    {
      const { db, userId, botId } = makeDb({
        status: 'jeda', strategy: 'dca', history: [100, 100, 100, 100, 100, 100],
      });
      addPosition(db, botId, 'ETH/USDT', 1);
      db.prepare('UPDATE engine_state SET last_dca_at = ? WHERE bot_id = ?')
        .run(new Date(Date.now() - 3_600_000).toISOString(), botId);
      const mock: Mock = { price: 100.1, orderPosts: 0 };
      const summary = await withMock(mock, () => runEngineTick(db, { userId, source: 'dashboard' }));
      assert.equal(summary.orders, 0, 'tidak menambah posisi saat jeda');
      const audit = db.prepare(
        "SELECT detail FROM audit_log WHERE action = 'bot.decision' ORDER BY id DESC LIMIT 1",
      ).get() as any;
      assert.match(JSON.parse(audit.detail).reason, /jeda — exit dikawal/);
      db.close();
    }
    // Jeda flat: tidak dipilih, tidak entry walau sinyal ada.
    {
      const { db, userId } = makeDb({ status: 'jeda', premium: true });
      const mock: Mock = { price: 99, orderPosts: 0 };
      const summary = await withMock(mock, () => runEngineTick(db, { userId, source: 'dashboard' }));
      assert.equal(summary.botsChecked, 0);
      assert.equal(summary.orders, 0);
      db.close();
    }
  });

  it('label UI Pause + tutorial selaras semantik jeda-entry exit-dikawal', () => {
    const ui = readFileSync(join(root, 'src/web/components/ui.tsx'), 'utf8');
    assert.match(ui, /Jeda — exit dikawal/);
    assert.match(ui, /Jeda — entry berhenti/);
    assert.match(ui, /Pause — jeda entry, exit dikawal/);
    const chart = readFileSync(join(root, 'src/web/components/BotActionChart.tsx'), 'utf8');
    assert.match(chart, /Jeda — exit dikawal/);
    const tutorial = readFileSync(join(root, 'src/web/components/tutorial-content.ts'), 'utf8');
    assert.match(tutorial, /Pause = jeda entry/);
    assert.match(tutorial, /dashboard, worker, dan cron/);
  });
});

// ------------------------------------------------------- stop global
describe('tahap2 Stop Darurat per bot saat stop global', () => {
  it('server: emergency-stop + tutup manual jalan saat kill switch, manual tidak mengunci', async () => {
    const { db, userId, botId } = makeDb({ pair: 'ETH/USDT' });
    addPosition(db, botId, 'ETH/USDT', 1);
    const second = db.prepare(
      `INSERT INTO bots (user_id, environment, pair, strategy, capital_idr, risk, status,
         take_profit_pct, stop_loss_pct, created_at, updated_at)
       VALUES (?, 'testnet', 'SOL/USDT', 'scalping', 10000000, 'sedang', 'aktif', 0.6, 0.3, ?, ?)`,
    ).run(userId, new Date().toISOString(), new Date().toISOString());
    const secondId = Number(second.lastInsertRowid);
    addPosition(db, secondId, 'SOL/USDT', 2);
    db.prepare(
      "INSERT INTO settings (user_id, key, value) VALUES (?, 'killSwitch', 'true') ON CONFLICT(user_id, key) DO UPDATE SET value = 'true'",
    ).run(userId);

    const mock: Mock = { price: 100, orderPosts: 0 };
    await withMock(mock, async () => {
      // Tick otomatis beku, tetapi aksi per bot tetap jalan.
      const summary = await runEngineTick(db, { userId, source: 'dashboard' });
      assert.equal(summary.orders, 0, 'tick otomatis beku stop global');

      const manual = await manualCloseBotPosition(db, secondId, userId, 100);
      assert.equal(manual.closedPosition.remainingQuantity, 0);
      let bot = db.prepare('SELECT status, emergency_stopped FROM bots WHERE id = ?').get(secondId) as any;
      assert.deepEqual([bot.status, bot.emergency_stopped], ['aktif', 0],
        'tutup manual 100% tidak mengunci bot');

      const emergency = await emergencyStopBot(db, botId, userId, 'now');
      assert.equal(emergency.closedPosition?.remainingQuantity, 0);
      bot = db.prepare('SELECT status, emergency_stopped FROM bots WHERE id = ?').get(botId) as any;
      assert.deepEqual([bot.status, bot.emergency_stopped], ['jeda', 1], 'Stop Darurat mengunci bot itu saja');
    });
    const kill = db.prepare(
      "SELECT value FROM settings WHERE user_id = ? AND key = 'killSwitch'",
    ).get(userId) as any;
    assert.equal(kill.value, 'true', 'stop global tetap aktif, tidak perlu dijalankan semua');
    db.close();
  });

  it('UI: tombol Stop Darurat aktif saat stop global, banner/modal akurat', () => {
    const ui = readFileSync(join(root, 'src/web/components/ui.tsx'), 'utf8');
    assert.match(ui, /disabled=\{busy \|\| stopped\}/);
    assert.doesNotMatch(ui, /Stop Darurat tidak tersedia saat Stop Semua aktif/);
    assert.match(ui, /tetap bisa saat Stop global aktif/);
    const app = readFileSync(join(root, 'src/web/App.tsx'), 'utf8');
    assert.match(app, /Stop Darurat dan tutup manual per bot tetap bisa tanpa menjalankan semua bot/);
    assert.match(app, /tutup manual tidak mengunci bot/);
    const bots = readFileSync(join(root, 'src/web/pages/Bots.tsx'), 'utf8');
    assert.match(bots, /tanpa menekan Jalankan Semua Bot/);
    assert.match(bots, /Tutup manual \(sebagian maupun 100%\) tidak mengunci bot/);
    assert.match(bots, /exit otomatis setelah Stop global dimatikan/);
  });
});
