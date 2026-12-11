/**
 * Regresi tahap 5 engine Tuyul Trader (Live tetap terkunci):
 * rekonsiliasi sebelum gate harga/kurs, partial terminal/open delta
 * tepat sekali, NEW=unknown, alert+resolusi manual pending tanpa
 * kredensial, snapshot insert-if-absent/retensi/skema, saveState
 * bersyarat + kunci per bot + anggaran tick, umur/sanity harga-kurs,
 * persist klaim paper, dan keselarasan UI/tutorial.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  acquireBotTickLock,
  loadState,
  pendingOrdersForBot,
  releaseBotTickLock,
  resolvePendingOrderManually,
  runEngineTick,
  saveState,
} from '../src/server/engine.js';
import { initDb } from '../src/server/index.js';
import {
  assertSnapshotSchemaSupported,
  pruneSnapshotAudit,
  runWithSnapshotPersisterContext,
  saveSnapshotConditionalVersioned,
  serializeDb,
  setSnapshotPersister,
  type Snapshot,
} from '../src/server/store.js';
import { reconcileTestnetOrder } from '../src/shared/execution.js';
import { clearPriceCachesForTest, getPrice, getUsdIdrRate } from '../src/shared/binance.js';
import { nextDelayMs } from '../src/worker/config.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const UP = [100, 100, 100, 100, 100, 100, 98, 96, 95, 97];

interface MockState {
  price: number | null;
  orderQueries: number;
  onOrderQuery: () => Response;
}
function filled(qty: number, price: number, status = 'FILLED'): Response {
  return new Response(JSON.stringify({
    orderId: 9101, status, executedQty: String(qty),
    cummulativeQuoteQty: String(qty * price),
    fills: qty > 0
      ? [{ price: String(price), qty: String(qty), commission: '0', commissionAsset: 'USDT' }]
      : [],
  }), { status: 200 });
}
async function withMock<T>(
  state: MockState, fn: () => Promise<T>, testnetKey = true,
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
  clearPriceCachesForTest();
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/exchangeInfo')) {
      return new Response(JSON.stringify({ symbols: [{ filters: [
        { filterType: 'LOT_SIZE', minQty: '0.00001', maxQty: '100000', stepSize: '0.00001' },
        { filterType: 'NOTIONAL', minNotional: '5' },
      ] }] }), { status: 200 });
    }
    if (url.includes('/ticker/price')) {
      if (state.price === null) return new Response('gagal', { status: 500 });
      return new Response(JSON.stringify({ price: String(state.price) }), { status: 200 });
    }
    if (url.includes('/api/v3/order')) {
      state.orderQueries += 1;
      return state.onOrderQuery();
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
    clearPriceCachesForTest();
  }
}
function makeDb(pair = 'ETH/USDT', history?: number[]) {
  const db = new DatabaseSync(':memory:');
  initDb(db);
  const user = db.prepare("SELECT id FROM users WHERE username = 'nobi'").get() as { id: number };
  const now = new Date().toISOString();
  const bot = db.prepare(
    `INSERT INTO bots (user_id, environment, pair, strategy, capital_idr, risk, status,
       take_profit_pct, stop_loss_pct, created_at, updated_at)
     VALUES (?, 'testnet', ?, 'scalping', 10000000, 'sedang', 'aktif', 0.6, 0.3, ?, ?)`,
  ).run(user.id, pair, now, now);
  const botId = Number(bot.lastInsertRowid);
  if (history) {
    db.prepare(
      `INSERT INTO engine_state (bot_id, history_json, realized_pnl_idr, tick_count, last_trade_tick, updated_at)
       VALUES (?, ?, 0, 0, -100, ?)`,
    ).run(botId, JSON.stringify(history), now);
  }
  return { db, userId: user.id, botId };
}
function insertPending(
  db: DatabaseSync, botId: number, pair: string,
  opts: { appliedExecuted?: number; appliedQuantity?: number; status?: string } = {},
): number {
  const intent = {
    side: 'BUY', direction: 'long', isOpen: true, requestedQty: 1,
    orderAmountIdr: 1_600_000, referencePriceIdr: 1_600_000,
    referencePriceUsdt: 100, rate: 16000, txSide: 'BUY',
    strategy: 'scalping', closeOnTarget: false, stopLossTriggered: false,
    origin: 'engine', createdAtMs: Date.now(),
  };
  const applied = opts.appliedExecuted ?? 0;
  const inserted = db.prepare(
    `INSERT INTO orders (bot_id, pair, side, quantity, price, status, source,
       idempotency_key, created_at, requested_quantity, executed_quantity,
       client_order_id, intent_json, applied_at, applied_executed_quantity,
       applied_quote_amount, applied_fee_json, applied_quantity, reconcile_open)
     VALUES (?, ?, 'BUY', ?, 100, ?, 'testnet', ?, ?, 1, ?, ?, ?, ?, ?, ?, '{}', ?, ?)`,
  ).run(
    botId, pair, opts.appliedQuantity ?? applied,
    opts.status ?? 'pending',
    `tahap5:${botId}:${Math.random()}`,
    new Date(Date.now() - 60_000).toISOString(),
    applied, `cid-${botId}-${Math.random().toString(36).slice(2, 8)}`,
    JSON.stringify(intent),
    applied > 0 ? new Date().toISOString() : null,
    applied, applied * 100, opts.appliedQuantity ?? applied,
    opts.status === 'partially_filled' ? 1 : 0,
  );
  return Number(inserted.lastInsertRowid);
}
const positionQty = (db: DatabaseSync, botId: number): number =>
  (db.prepare(
    "SELECT COALESCE(SUM(quantity), 0) AS q FROM positions WHERE bot_id = ? AND status = 'open'",
  ).get(botId) as { q: number }).q;

describe('tahap5 rekonsiliasi pending', () => {
  it('rekonsiliasi jalan sebelum gate harga: harga gagal, fill tetap diterapkan', async () => {
    const { db, botId } = makeDb();
    insertPending(db, botId, 'ETH/USDT');
    const state: MockState = {
      price: null, orderQueries: 0,
      onOrderQuery: () => filled(1, 100),
    };
    await withMock(state, async () => {
      const summary = await runEngineTick(db, { source: 'cron' });
      assert.equal(summary.orders, 1);
    });
    assert.equal(positionQty(db, botId), 1);
    assert.equal(pendingOrdersForBot(db, botId).length, 0);
    db.close();
  });

  it('partial lalu CANCELED: delta terminal diterapkan tepat sekali', async () => {
    const { db, botId } = makeDb();
    db.prepare(
      `INSERT INTO positions (bot_id, pair, side, quantity, entry_price, status, opened_at)
       VALUES (?, 'ETH/USDT', 'LONG', 0.4, 1600000, 'open', ?)`,
    ).run(botId, new Date().toISOString());
    insertPending(db, botId, 'ETH/USDT', {
      appliedExecuted: 0.4, appliedQuantity: 0.4, status: 'partially_filled',
    });
    const state: MockState = {
      price: 100, orderQueries: 0,
      onOrderQuery: () => filled(0.6, 100, 'CANCELED'),
    };
    await withMock(state, async () => {
      await runEngineTick(db, { source: 'cron' });
      await runEngineTick(db, { source: 'cron' });
    });
    assert.ok(Math.abs(positionQty(db, botId) - 0.6) < 1e-9, 'hanya delta 0,2 ditambah');
    const order = db.prepare('SELECT status, reconcile_open FROM orders WHERE bot_id = ?')
      .get(botId) as { status: string; reconcile_open: number };
    assert.equal(order.status, 'partially_filled');
    assert.equal(order.reconcile_open, 0);
    const tx = db.prepare("SELECT COUNT(*) AS c FROM transactions WHERE bot_id = ? AND side = 'BUY'")
      .get(botId) as { c: number };
    assert.equal(tx.c, 1, 'satu transaksi delta');
    db.close();
  });

  it('NEW tanpa fill = unknown (bukan failed), fill berikutnya diterapkan', async () => {
    const { db, botId } = makeDb();
    insertPending(db, botId, 'ETH/USDT');
    let phase = 0;
    const state: MockState = {
      price: 100, orderQueries: 0,
      onOrderQuery: () => (phase === 0 ? filled(0, 100, 'NEW') : filled(1, 100)),
    };
    await withMock(state, async () => {
      await runEngineTick(db, { source: 'cron' });
      const order = db.prepare('SELECT status FROM orders WHERE bot_id = ?')
        .get(botId) as { status: string };
      assert.notEqual(order.status, 'failed');
      assert.equal(positionQty(db, botId), 0);
      phase = 1;
      await runEngineTick(db, { source: 'cron' });
    });
    assert.equal(positionQty(db, botId), 1);
    db.close();
  });

  it('partial terbuka lanjut direkonsiliasi sisa sampai terminal', async () => {
    const { db, botId } = makeDb();
    insertPending(db, botId, 'ETH/USDT');
    let phase = 0;
    const state: MockState = {
      price: 100, orderQueries: 0,
      onOrderQuery: () => (phase === 0
        ? filled(0.3, 100, 'PARTIALLY_FILLED')
        : filled(0.5, 100, 'EXPIRED')),
    };
    await withMock(state, async () => {
      await runEngineTick(db, { source: 'cron' });
      assert.ok(Math.abs(positionQty(db, botId) - 0.3) < 1e-9);
      assert.equal(pendingOrdersForBot(db, botId).length, 1, 'sisa masih ditanya');
      phase = 1;
      await runEngineTick(db, { source: 'cron' });
    });
    assert.ok(Math.abs(positionQty(db, botId) - 0.5) < 1e-9);
    assert.equal(pendingOrdersForBot(db, botId).length, 0);
    db.close();
  });

  it('tanpa kredensial: alert + resolusi manual aman (konfirmasi, tanpa fabrikasi)', async () => {
    const { db, userId, botId } = makeDb();
    const orderId = insertPending(db, botId, 'ETH/USDT');
    const state: MockState = {
      price: 100, orderQueries: 0, onOrderQuery: () => filled(1, 100),
    };
    await withMock(state, async () => {
      const summary = await runEngineTick(db, { source: 'cron' });
      assert.equal(summary.holds, 1);
      assert.equal(state.orderQueries, 0, 'tanpa kredensial tidak query');
    }, false);
    const notif = db.prepare(
      "SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND dedupe_key LIKE 'pending_no_credentials:%'",
    ).get(userId) as { c: number };
    assert.ok(notif.c >= 1, 'alert pending tanpa kredensial');
    await assert.rejects(
      resolvePendingOrderManually(db, botId, userId, orderId, 'mark-not-executed', false),
      /Konfirmasi wajib/,
    );
    const result = await resolvePendingOrderManually(
      db, botId, userId, orderId, 'mark-not-executed', true,
    );
    assert.equal(result.resolved, true);
    assert.equal(positionQty(db, botId), 0, 'fill tidak dikarang');
    db.close();
  });

  it('partial yang sudah diterapkan tidak bisa ditandai tidak masuk', async () => {
    const { db, userId, botId } = makeDb();
    const orderId = insertPending(db, botId, 'ETH/USDT', {
      appliedExecuted: 0.4, appliedQuantity: 0.4, status: 'partially_filled',
    });
    await assert.rejects(
      resolvePendingOrderManually(db, botId, userId, orderId, 'mark-not-executed', true),
      /sudah terisi sebagian/,
    );
    db.close();
  });

  it('execution: executedQty>0 status terminal = fill parsial', () => {
    for (const status of ['CANCELED', 'EXPIRED', 'EXPIRED_IN_MATCH']) {
      const rec = reconcileTestnetOrder(
        { status, executedQty: '0.5', cummulativeQuoteQty: '50' }, 1,
      );
      assert.equal(rec.filled, true, status);
      assert.equal(rec.partial, true, status);
      assert.equal(rec.terminal, true, status);
    }
    const open = reconcileTestnetOrder(
      { status: 'PENDING_NEW', executedQty: '0', cummulativeQuoteQty: '0' }, 1,
    );
    assert.equal(open.filled, false);
    assert.equal(open.open, true);
  });
});

describe('tahap5 snapshot', () => {
  it('snapshot pertama insert-if-absent: baris sudah ada = konflik, bukan timpa', async () => {
    const original = globalThis.fetch;
    let seenPrefer = '';
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      seenPrefer = String((init?.headers as Record<string, string>)?.Prefer ?? '');
      return new Response(JSON.stringify([]), { status: 201 });
    }) as typeof fetch;
    try {
      const saved = await saveSnapshotConditionalVersioned(
        { url: 'https://contoh.supabase.co', serviceRoleKey: 'uji' },
        { users: [] }, null,
      );
      assert.equal(saved, null);
      assert.match(seenPrefer, /ignore-duplicates/);
    } finally {
      globalThis.fetch = original;
    }
  });

  it('retensi: pending + audit keamanan + ledger tertutup tidak dipangkas', () => {
    const snapshot: Snapshot = {
      orders: [
        { bot_id: 1, status: 'pending' },
        ...Array.from({ length: 600 }, () => ({ bot_id: 1, status: 'filled' })),
      ],
      audit_log: [
        { action: 'ctrl.tier' },
        ...Array.from({ length: 6000 }, () => ({ action: 'buy' })),
      ],
      transactions: [
        ...Array.from({ length: 6000 }, () => ({ user_id: 1, side: 'SELL' })),
        ...Array.from({ length: 6000 }, () => ({ user_id: 1, side: 'BUY' })),
      ],
      notifications: Array.from({ length: 300 }, () => ({ user_id: 1 })),
      settings: [],
    };
    const pruned = pruneSnapshotAudit(snapshot);
    assert.equal(pruned.orders.filter((o) => o.status === 'pending').length, 1);
    assert.ok(pruned.orders.length <= 501);
    assert.equal(pruned.audit_log.filter((a) => a.action === 'ctrl.tier').length, 1);
    assert.equal(
      pruned.transactions.filter((t) => t.side === 'SELL').length, 6000,
      'ledger tertutup utuh',
    );
    assert.ok(pruned.transactions.filter((t) => t.side === 'BUY').length <= 5000);
    assert.ok(pruned.notifications.length <= 200);
  });

  it('serialize menstempel versi skema; skema lebih baru ditolak', () => {
    const { db } = makeDb();
    const snapshot = serializeDb(db);
    const marker = snapshot.settings.find((r) => r.key === 'tuyulSchemaVersion');
    assert.ok(marker);
    assert.doesNotThrow(() => assertSnapshotSchemaSupported(snapshot));
    assert.throws(
      () => assertSnapshotSchemaSupported({
        settings: [{ user_id: 0, key: 'tuyulSchemaVersion', value: '99' }],
      }),
      /lebih baru/,
    );
    db.close();
  });
});

describe('tahap5 konkurensi + anggaran tick', () => {
  it('saveState basi tidak me-rollback realized/level/peak versi baru', () => {
    const { db, botId } = makeDb();
    const bot = db.prepare('SELECT * FROM bots WHERE id = ?').get(botId) as never;
    const stale = loadState(db, bot);
    const fresh = loadState(db, bot);
    fresh.realizedPnlIdr = 500_000;
    fresh.stateVersion = 3;
    fresh.peakPnlPct = 2;
    fresh.level = 2;
    fresh.tranches = [{ qty: 0.5, avgPriceIdr: 100 }, { qty: 0.5, avgPriceIdr: 100 }];
    saveState(db, botId, fresh);
    stale.realizedPnlIdr = 0;
    stale.tickCount = 99;
    saveState(db, botId, stale);
    const row = db.prepare(
      'SELECT realized_pnl_idr, state_version, peak_pnl_pct, position_level, tick_count FROM engine_state WHERE bot_id = ?',
    ).get(botId) as Record<string, number>;
    assert.equal(row.realized_pnl_idr, 500_000);
    assert.equal(row.state_version, 3);
    assert.equal(row.position_level, 2);
    assert.equal(row.tick_count, 99, 'field tick tetap maju');
    db.close();
  });

  it('kunci per bot: pemilik lain ditolak sampai dilepas/kedaluwarsa', () => {
    const { db, botId } = makeDb();
    assert.equal(acquireBotTickLock(db, botId, 'proses-a'), true);
    assert.equal(acquireBotTickLock(db, botId, 'proses-b'), false);
    releaseBotTickLock(db, botId, 'proses-a');
    assert.equal(acquireBotTickLock(db, botId, 'proses-b'), true);
    db.close();
  });

  it('anggaran tick habis: bot ditunda utuh, bukan dimulai', async () => {
    const { db } = makeDb('ETH/USDT', UP);
    const state: MockState = {
      price: 97, orderQueries: 0, onOrderQuery: () => filled(0, 97),
    };
    await withMock(state, async () => {
      const summary = await runEngineTick(db, { source: 'cron', budgetMs: 0 });
      assert.equal(summary.deferredBots, 1);
      assert.equal(summary.orders, 0);
    }, false);
    db.close();
  });

  it('interval worker dihitung dari awal siklus', () => {
    const config = { intervalMs: 15_000, maxBackoffMs: 300_000 };
    assert.equal(nextDelayMs(config, 0, Math.random, 10_000), 5_000);
    assert.equal(nextDelayMs(config, 0, Math.random, 20_000), 0);
  });

  it('klaim paper dipersist sebelum fill; konflik = batal tanpa posisi', async () => {
    const down = [100, 100, 100, 100, 100, 100, 102, 104, 105, 103, 101];
    const { db, botId } = makeDb('ETH/USDT', down);
    const state: MockState = {
      price: 99, orderQueries: 0, onOrderQuery: () => filled(0, 99),
    };
    await withMock(state, async () => {
      await runWithSnapshotPersisterContext(async () => {
        setSnapshotPersister(async () => false);
        try {
          const summary = await runEngineTick(db, { source: 'dashboard' });
          assert.equal(summary.orders, 0);
        } finally {
          setSnapshotPersister(null);
        }
      });
    }, false);
    assert.equal(positionQty(db, botId), 0);
    const order = db.prepare('SELECT status, source FROM orders WHERE bot_id = ?')
      .get(botId) as { status: string; source: string } | undefined;
    assert.equal(order?.source, 'paper');
    assert.equal(order?.status, 'failed');
    db.close();
  });
});

describe('tahap5 harga/kurs', () => {
  it('override kurs tidak waras / basi ditolak', async () => {
    const oldRate = process.env.USD_IDR_RATE;
    const oldSetAt = process.env.USD_IDR_RATE_SET_AT;
    try {
      process.env.USD_IDR_RATE = '100';
      delete process.env.USD_IDR_RATE_SET_AT;
      assert.equal(await getUsdIdrRate(), null);
      process.env.USD_IDR_RATE = '16000';
      process.env.USD_IDR_RATE_SET_AT = new Date(Date.now() - 8 * 24 * 3_600_000).toISOString();
      assert.equal(await getUsdIdrRate(), null);
      process.env.USD_IDR_RATE_SET_AT = new Date().toISOString();
      const fx = await getUsdIdrRate();
      assert.equal(fx?.rate, 16000);
      assert.ok((fx?.referenceAgeMs ?? Infinity) < 60_000);
    } finally {
      if (oldRate === undefined) delete process.env.USD_IDR_RATE;
      else process.env.USD_IDR_RATE = oldRate;
      if (oldSetAt === undefined) delete process.env.USD_IDR_RATE_SET_AT;
      else process.env.USD_IDR_RATE_SET_AT = oldSetAt;
    }
  });

  it('kurs ECB tanggal terlalu tua ditolak + negative cache harga', async () => {
    const original = globalThis.fetch;
    const oldRate = process.env.USD_IDR_RATE;
    delete process.env.USD_IDR_RATE;
    clearPriceCachesForTest();
    let priceFetches = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('frankfurter')) {
        const old = new Date(Date.now() - 10 * 24 * 3_600_000).toISOString().slice(0, 10);
        return new Response(JSON.stringify({ date: old, rates: { IDR: 16000 } }), { status: 200 });
      }
      priceFetches += 1;
      return new Response('gagal', { status: 500 });
    }) as typeof fetch;
    try {
      assert.equal(await getUsdIdrRate(), null);
      const a = await getPrice('ZZZ/USDT');
      const b = await getPrice('ZZZ/USDT');
      assert.equal(a.price, null);
      assert.equal(b.price, null);
      assert.equal(priceFetches, 1, 'kegagalan harga di-negative-cache singkat');
    } finally {
      globalThis.fetch = original;
      if (oldRate !== undefined) process.env.USD_IDR_RATE = oldRate;
      clearPriceCachesForTest();
    }
  });
});

describe('tahap5 keselarasan UI/tutorial/dokumen', () => {
  const read = (path: string) => readFileSync(join(root, path), 'utf8');
  it('tombol trial nonaktif saat canActivate false; ctrl = periksa kesiapan', () => {
    assert.match(read('src/web/pages/Profile.tsx'), /trial\?\.canActivate/);
    assert.match(read('src/web/pages/Control.tsx'), /Periksa kesiapan trial/);
  });
  it('tutorial trial mengikuti katalog, syarat exit jujur', () => {
    const tutorial = read('src/web/components/tutorial-content.ts');
    assert.doesNotMatch(tutorial, /Trial Live 1 bot selama 3 hari/);
    assert.match(tutorial, /mengikuti katalog/);
    assert.match(tutorial, /Stop global tidak aktif/);
    assert.doesNotMatch(read('src/web/components/tutorial-visuals.tsx'), /1 bot · 3 hari/);
  });
  it('KPI Bot Aktif konsisten + badge pending/exit-only + umur kurs', () => {
    assert.doesNotMatch(read('src/web/pages/Bots.tsx'), /killSwitch \? 0/);
    assert.match(read('src/web/pages/Bots.tsx'), /Order pending — rekonsiliasi/);
    assert.match(read('src/web/pages/Bots.tsx'), /Umur data kurs/);
    assert.match(read('src/web/components/ui.tsx'), /exitOnlyReason/);
    assert.match(read('src/web/components/ui.tsx'), /Batalkan tutup saat target/);
  });
  it('README/CONTRACT tidak lagi menjanjikan paper fallback / expiry statis', () => {
    assert.doesNotMatch(read('README.md'), /tetap\s+mencatat order paper/);
    assert.doesNotMatch(read('CONTRACT.md'), /expiry \+72 jam/);
    assert.match(read('CONTRACT.md'), /pending-orders/);
  });
});
