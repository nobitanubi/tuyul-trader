import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  BASE_EXIT_COST_PCT, ROUNDTRIP_COST_PCT, estimateExitCostPct,
  netLossAtStopPct, netPnlPct, rewardRiskNet, tpSlFloorError,
} from '../src/shared/execution.js';
import { sizedOrderPct, validatePortfolioRisk } from '../src/shared/risk.js';
import { assetProfile, decide } from '../src/shared/strategy.js';
import { runBacktest } from '../src/shared/backtest.js';
import {
  ensureEngineTable, manualCloseBotPosition, runEngineTick,
} from '../src/server/engine.js';

const flat = Array.from({ length: 20 }, () => 100);
const approx = (a: number, b: number, eps = 0.01) =>
  assert.ok(Math.abs(a - b) <= eps, `${a} !~= ${b}`);

describe('tahap3: biaya bersih & rasio reward/risk', () => {
  it('baseline biaya keluar 0,125% (fee 0,10 + spread/slippage 0,025), roundtrip 0,25%', () => {
    approx(BASE_EXIT_COST_PCT, 0.125, 1e-9);
    approx(ROUNDTRIP_COST_PCT, 0.25, 1e-9);
    approx(estimateExitCostPct(0.05, 0.25), 0.125, 1e-9);
    assert.ok(estimateExitCostPct(0.4, 0.25) > BASE_EXIT_COST_PCT, 'vol naik = biaya keluar naik');
  });

  it('audit lama: TP kotor 0,6 hanya bersih +0,474; SL 0,3 bersih -0,425', () => {
    approx(netPnlPct(0.6, 'long'), 0.474);
    approx(netPnlPct(-0.3, 'long'), -0.425);
    approx(netLossAtStopPct(0.3), 0.425);
    // Profil rapat lama 0,3/0,15: bersih +0,175/-0,275, impas 61%.
    approx(netPnlPct(0.3, 'long'), 0.175);
    approx(netLossAtStopPct(0.15), 0.275);
  });

  it('rasio bersih scalping dasar TP bersih 0,6 vs SL kotor 0,3 = 1,41, impas ~41%', () => {
    const rr = rewardRiskNet(0.6, 0.3);
    approx(rr.netRiskPct, 0.425);
    approx(rr.ratio!, 1.41, 0.02);
    approx(rr.breakevenWinRatePct!, 41.5, 0.5);
  });

  it('lantai manual berbasis roundtrip: TP 0,02/SL 0,01 ditolak', () => {
    assert.match(tpSlFloorError(0.02, 0.01)!, /lantai biaya roundtrip/);
    assert.match(tpSlFloorError(0.3, 0.2)!, /Stop Loss/);
    assert.equal(tpSlFloorError(0.6, 0.3), null);
    const p = assetProfile('scalping', 'rendah', null);
    assert.deepEqual([p.takeProfitPct, p.stopLossPct], [0.5, 0.25]);
    const calm = assetProfile('scalping', 'sedang', 0.01);
    assert.ok(calm.stopLossPct >= 0.25 && calm.takeProfitPct >= 0.5, 'profil rapat kena lantai');
  });
});

describe('tahap3: trigger TP bersih / SL kotor / trailing bersih', () => {
  const cfg = { takeProfitPct: 0.6, stopLossPct: 0.3, trailingArmPct: 0.24, trailingGivebackPct: 0.12, exitCostPct: 0.125 };
  it('long kotor +0,6% belum TP (bersih +0,47); kotor +0,73% TP bersih tercapai', () => {
    const hold = decide({
      strategy: 'scalping', config: cfg, price: 100.6, history: flat,
      position: { qty: 1, avgPrice: 100, direction: 'long', peakPnlPct: 0.6 },
    });
    assert.equal(hold.action, 'hold');
    approx(hold.netPnlPct!, 0.474);
    const tp = decide({
      strategy: 'scalping', config: cfg, price: 100.73, history: flat,
      position: { qty: 1, avgPrice: 100, direction: 'long' },
    });
    assert.equal(tp.intent, 'close');
    assert.match(tp.reason, /take-profit long: bersih estimasi/);
    assert.ok(tp.netPnlPct! >= 0.6);
  });

  it('short simetris: TP bersih saat harga turun cukup jauh', () => {
    const hold = decide({
      strategy: 'scalping', config: cfg, price: 99.4, history: flat,
      position: { qty: 1, avgPrice: 100, direction: 'short', peakPnlPct: 0.6 },
    });
    assert.equal(hold.action, 'hold');
    const tp = decide({
      strategy: 'scalping', config: cfg, price: 99.27, history: flat,
      position: { qty: 1, avgPrice: 100, direction: 'short' },
    });
    assert.deepEqual([tp.action, tp.intent], ['buy', 'close']);
    assert.match(tp.reason, /take-profit short/);
  });

  it('SL kotor protektif: -0,2% kotor (bersih -0,33) belum SL; -0,3% kotor SL', () => {
    const hold = decide({
      strategy: 'scalping', config: cfg, price: 99.8, history: flat,
      position: { qty: 1, avgPrice: 100, direction: 'long' },
    });
    assert.equal(hold.action, 'hold', 'SL tidak digeser ke bersih (jarak harga tidak menyempit)');
    const sl = decide({
      strategy: 'scalping', config: cfg, price: 99.69, history: flat,
      position: { qty: 1, avgPrice: 100, direction: 'long' },
    });
    assert.equal(sl.intent, 'close');
    assert.match(sl.reason, /stop-loss long: posisi kotor/);
    approx(sl.netPnlPct!, -0.425);
  });

  it('trailing mengunci bersih positif, bukan -0,005 seperti audit lama', () => {
    // Puncak kotor 0,38 = bersih ~0,255 (di atas arm 0,24); mundur ke kotor 0,25.
    const d = decide({
      strategy: 'scalping', config: cfg, price: 100.25, history: flat,
      position: { qty: 1, avgPrice: 100, direction: 'long', peakPnlPct: 0.38 },
    });
    assert.equal(d.intent, 'close');
    assert.match(d.reason, /kunci profit bersih \+0,12%/);
    assert.ok(d.netPnlPct! > 0.1);
  });
});

describe('tahap3: sizing target kerugian', () => {
  it('scalping sedang SL 0,3 cap 25% modal (bot lama sama), risiko maks 0,106% modal', () => {
    const s = sizedOrderPct({ strategy: 'scalping', risk: 'sedang', stopLossPct: 0.3, capitalIdr: 10_000_000 });
    assert.equal(s.sizePct, 25);
    assert.equal(s.cappedBy, 'max-size');
    approx(s.maxLossPctOfCapital, 0.106, 0.002);
    approx(s.maxLossIdr!, 10_625, 200);
  });
  it('SL melebar mengecilkan ukuran; risiko rendah lebih kecil lagi', () => {
    const wide = sizedOrderPct({ strategy: 'scalping', risk: 'sedang', stopLossPct: 0.6, capitalIdr: 10_000_000 });
    approx(wide.sizePct, 16.55, 0.05);
    approx(wide.maxLossPctOfCapital, 0.12, 0.002);
    const low = sizedOrderPct({ strategy: 'scalping', risk: 'rendah', stopLossPct: 0.25, capitalIdr: 10_000_000 });
    approx(low.sizePct, 19.2, 0.05);
  });
  it('DCA SL 8% ukuran ~4,92% modal (bukan tetap 10-15%), target rugi 0,40% modal', () => {
    const s = sizedOrderPct({ strategy: 'dca', risk: 'sedang', stopLossPct: 8, capitalIdr: 10_000_000 });
    approx(s.sizePct, 4.92, 0.02);
    approx(s.maxLossPctOfCapital, 0.4, 0.002);
    const dip = sizedOrderPct({ strategy: 'dca', risk: 'sedang', stopLossPct: 8, capitalIdr: 10_000_000, targetMultiplier: 1.5 });
    approx(dip.sizePct, 7.39, 0.02);
  });
  it('cap modal episode + notional minimum menahan, tidak membesarkan', () => {
    const room = sizedOrderPct({
      strategy: 'grid', risk: 'sedang', stopLossPct: 0.45,
      capitalIdr: 10_000_000, deployedPctOfCapital: 55,
    });
    assert.equal(room.sizePct, 5);
    assert.equal(room.cappedBy, 'max-deployed');
    const tiny = sizedOrderPct({ strategy: 'dca', risk: 'sedang', stopLossPct: 8, capitalIdr: 100_000 });
    assert.equal(tiny.sizePct, 0);
    assert.equal(tiny.cappedBy, 'min-notional');
  });
  it('cap korelasi pair+arah 40% dan satu arah 60% di bawah cap akun 80%', () => {
    const base = {
      isOpen: true, accountEquityIdr: 10_000_000, totalExposureIdr: 3_500_000,
      orderAmountIdr: 1_000_000, dailyRealizedPnlIdr: 0, tradesToday: 0,
      consecutiveLosses: 0, circuitBreakerUntilMs: null, nowMs: 1_000_000,
    };
    const pair = validatePortfolioRisk({
      ...base, pairDirectionExposureIdr: 3_500_000, directionExposureIdr: 3_500_000,
      pairDirectionLabel: 'BTC/USDT long',
    });
    // Tahap 4: dipotong ke sisa cap pair+arah (4jt-3,5jt), bukan ditolak utuh.
    assert.equal(pair.allowed, true);
    assert.equal(pair.clippedOrderAmountIdr, 500_000);
    assert.match(pair.reason, /cap korelasi pair\+arah/);
    const dir = validatePortfolioRisk({
      ...base, totalExposureIdr: 5_500_000,
      pairDirectionExposureIdr: 1_000_000, directionExposureIdr: 5_500_000,
    });
    assert.equal(dir.allowed, true);
    assert.equal(dir.clippedOrderAmountIdr, 500_000);
    assert.match(dir.reason, /cap korelasi arah/);
  });
});

describe('tahap3: grid tranche/spacing/exit bersih', () => {
  const cfg = { gridBandPct: 0.45, takeProfitPct: 10, stopLossPct: 5 };
  it('level 2 hanya pada 2 band: deviasi ~1,3 band tidak menambah', () => {
    const noAdd = decide({
      strategy: 'grid', price: 99.4,
      history: [...Array(18).fill(100), 99.3],
      position: { qty: 1, avgPrice: 99.55, direction: 'long', level: 1, tranches: [{ qty: 1, avgPrice: 99.55 }] },
      config: cfg,
    });
    assert.equal(noAdd.action, 'hold');
    const add = decide({
      strategy: 'grid', price: 98.7,
      history: [...Array(18).fill(100), 98.6],
      position: { qty: 1, avgPrice: 99.55, direction: 'long', level: 1, tranches: [{ qty: 1, avgPrice: 99.55 }] },
      config: cfg,
    });
    assert.deepEqual([add.action, add.intent], ['buy', 'open']);
    assert.match(add.reason, /level 2\/4.*2 band/);
  });

  it('exit band menutup tranche nyata terbaik; bersih kurang = tahan berlabel', () => {
    const exit = decide({
      strategy: 'grid', price: 101,
      history: [...Array(18).fill(100), 100.5],
      position: {
        qty: 3, avgPrice: 99, direction: 'long', level: 2,
        tranches: [{ qty: 2, avgPrice: 100 }, { qty: 1, avgPrice: 97 }],
      },
      config: cfg,
    });
    assert.equal(exit.intent, 'close');
    assert.equal(exit.trancheIndex, 1);
    approx(exit.sizePct, 33.33, 0.01);

    const blocked = decide({
      strategy: 'grid', price: 101,
      history: [...Array(18).fill(100), 100.5],
      position: {
        qty: 1, avgPrice: 102, direction: 'long', level: 1,
        tranches: [{ qty: 1, avgPrice: 102 }],
      },
      config: cfg,
    });
    assert.equal(blocked.action, 'hold');
    assert.match(blocked.reason, /band keluar tercapai tetapi bersih tranche .* exit band ditahan/);
  });
});

describe('tahap3: DCA filter/episode/cooldown', () => {
  const now = 100_000_000;
  it('ukuran beli dasar sizing (~4,92% modal), bukan 10%', () => {
    const d = decide({
      strategy: 'dca', price: 100, history: flat, position: null,
      nowMs: now, lastDcaAtMs: null,
      config: { capitalIdr: 10_000_000, risk: 'sedang' },
    });
    assert.equal(d.intent, 'open');
    approx(d.sizePct, 4.92, 0.02);
  });
  it('batas 5 tranche episode + partial TP + cooldown berposisi menahan averaging', () => {
    const pos = {
      qty: 5, avgPrice: 100, direction: 'long' as const,
      tranches: Array.from({ length: 5 }, () => ({ qty: 1, avgPrice: 100 })),
    };
    const capped = decide({
      strategy: 'dca', price: 99, history: flat, position: pos,
      nowMs: now, lastDcaAtMs: now - 600_000, config: { capitalIdr: 10_000_000 },
    });
    assert.equal(capped.action, 'hold');
    assert.match(capped.reason, /batas averaging episode/);

    const partial = decide({
      strategy: 'dca', price: 99, history: flat,
      position: { qty: 1, avgPrice: 100, direction: 'long', partialTpDone: true },
      nowMs: now, lastDcaAtMs: now - 600_000, config: { capitalIdr: 10_000_000 },
    });
    assert.match(partial.reason, /partial take-profit episode ini sudah diambil, tidak beli lagi/);

    const cooled = decide({
      strategy: 'dca', price: 99, history: flat,
      position: { qty: 1, avgPrice: 100, direction: 'long' },
      nowMs: now, lastDcaAtMs: now - 600_000, cooldownRemainingMs: 240_000,
      config: { capitalIdr: 10_000_000 },
    });
    assert.match(cooled.reason, /cooldown ±240 detik lagi, tidak menambah/);
  });
  it('downtrend terkonfirmasi menunda averaging', () => {
    const falling = Array.from({ length: 25 }, (_, i) => 100 - i * 0.4);
    const d = decide({
      strategy: 'dca', price: falling[falling.length - 1] - 0.4,
      history: falling,
      position: { qty: 1, avgPrice: 92, direction: 'long', tranches: [{ qty: 1, avgPrice: 92 }] },
      nowMs: now, lastDcaAtMs: now - 600_000, config: { capitalIdr: 10_000_000 },
    });
    assert.equal(d.action, 'hold');
    assert.match(d.reason, /downtrend terkonfirmasi/);
  });
});

describe('tahap3: backtest konsisten', () => {
  it('DCA datar: maks 5 tranche episode, ukuran sizing, deterministik', () => {
    const candles = Array.from({ length: 60 }, (_, i) => ({
      ts: new Date(Date.UTC(2026, 0, 1) + i * 300_000).toISOString(),
      open: 100, high: 100, low: 100, close: 100,
    }));
    const cfg = {
      strategy: 'dca' as const, risk: 'sedang',
      capitalIdr: 10_000_000, usdIdrRate: 16_000, interval: '5m',
    };
    const a = runBacktest(candles, cfg);
    const b = runBacktest(candles, cfg);
    assert.equal(a.trades.filter((t) => t.intent === 'open').length, 5);
    assert.equal(a.finalEquityIdr, b.finalEquityIdr);
    assert.ok(a.openPosition);
    // 5 tranche x ~4,92% modal terpakai, jauh di bawah penuh 7-10 buy lama.
    assert.ok(a.openPosition!.qty * a.openPosition!.avgPriceIdr < 3_000_000);
  });
});

// --- Integrasi engine -------------------------------------------------------

function makeDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, balance_idr INTEGER NOT NULL DEFAULT 10000000);
    INSERT INTO users VALUES (1, 'penguji', 10000000);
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
      pair TEXT NOT NULL, side TEXT NOT NULL CHECK (side IN ('BUY','SELL','STOP_LOSS')),
      amount_idr INTEGER NOT NULL, price_idr INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
    );
    CREATE TABLE settings (user_id INTEGER NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (user_id, key));
    CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
  `);
  ensureEngineTable(db);
  return db;
}

async function withPrice<T>(getPrice: () => number, fn: () => Promise<T>): Promise<T> {
  process.env.USD_IDR_RATE = '16000';
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ price: String(getPrice()) }), { status: 200 })) as typeof fetch;
  try { return await fn(); } finally { globalThis.fetch = original; }
}

describe('tahap3: engine tranche/cooldown/peak', () => {
  it('SL menutup lalu cooldown waktu 15 menit menahan reentry sinyal sama', async () => {
    const db = makeDb();
    try {
      db.prepare("INSERT INTO bots (id,user_id,pair,strategy,capital_idr,risk) VALUES (1,1,'BTC/USDT','scalping',10000000,'sedang')").run();
      const down = [100, 100, 100, 100, 100, 100, 102, 104, 105, 103, 101];
      db.prepare('INSERT INTO engine_state (bot_id, history_json, realized_pnl_idr, updated_at) VALUES (1, ?, 0, ?)')
        .run(JSON.stringify(down), new Date().toISOString());
      let price = 99;
      await withPrice(() => price, async () => {
        const open = await runEngineTick(db, { userId: 1 });
        assert.equal(open.orders, 1, 'short terbuka');
        let state = db.prepare('SELECT tranches_json, cooldown_until_at FROM engine_state WHERE bot_id=1').get() as any;
        assert.equal(JSON.parse(state.tranches_json).length, 1, 'tranche nyata persisten');
        assert.ok(Date.parse(state.cooldown_until_at) > Date.now(), 'cooldown setelah buka');

        price = 101; // short kena SL kotor
        const close = await runEngineTick(db, { userId: 1 });
        assert.equal(close.orders, 1, 'SL menutup');
        state = db.prepare('SELECT tranches_json, cooldown_until_at, position_level FROM engine_state WHERE bot_id=1').get() as any;
        assert.deepEqual(JSON.parse(state.tranches_json), []);
        assert.equal(state.position_level, 0);
        const cooldownMs = Date.parse(state.cooldown_until_at) - Date.now();
        assert.ok(cooldownMs > 14 * 60_000 && cooldownMs <= 15 * 60_000, `cooldown SL ~15 mnt: ${cooldownMs}`);

        // Sinyal short muncul lagi segera: cooldown waktu menahan.
        db.prepare('UPDATE engine_state SET history_json = ? WHERE bot_id = 1')
          .run(JSON.stringify(down));
        price = 99;
        const reentry = await runEngineTick(db, { userId: 1 });
        assert.equal(reentry.orders, 0, 'reentry setelah SL ditahan cooldown 15 menit');
      });
    } finally { db.close(); }
  });

  it('grid TP bersih menutup satu tranche nyata, sisa tranche+level sinkron; manual partial proporsional', async () => {
    const db = makeDb();
    try {
      db.prepare("INSERT INTO bots (id,user_id,pair,strategy,capital_idr,risk) VALUES (1,1,'BTC/USDT','grid',10000000,'sedang')").run();
      // Posisi 2 tranche: 1@100 + 1@97 (USDT), avg 98,5.
      db.prepare("INSERT INTO positions (bot_id,pair,side,quantity,entry_price,status,opened_at) VALUES (1,'BTC/USDT','LONG',2,1576000,'open','2026-12-10T00:00:00Z')").run();
      db.prepare(`INSERT INTO engine_state (bot_id, history_json, realized_pnl_idr, peak_pnl_pct, position_level, tranches_json, updated_at)
                  VALUES (1, ?, 0, 5, 2, ?, ?)`)
        .run(JSON.stringify(flat), JSON.stringify([
          { qty: 1, avgPriceIdr: 1_600_000 },
          { qty: 1, avgPriceIdr: 1_552_000 },
        ]), new Date().toISOString());
      let price = 101;
      await withPrice(() => price, async () => {
        const tick = await runEngineTick(db, { userId: 1 });
        assert.equal(tick.orders, 1);
        const pos = db.prepare('SELECT quantity, status FROM positions WHERE bot_id=1').get() as any;
        approx(pos.quantity, 1, 1e-9);
        assert.equal(pos.status, 'open');
        let state = db.prepare('SELECT tranches_json, position_level, peak_pnl_pct FROM engine_state WHERE bot_id=1').get() as any;
        const tranches = JSON.parse(state.tranches_json);
        assert.equal(tranches.length, 1, 'tranche terbaik tertutup, satu tersisa');
        approx(tranches[0].avgPriceIdr, 1_600_000, 1);
        assert.equal(state.position_level, 1);
        // Peak lama 5% di-rebase ke PnL kini sisa (101 vs 98,5 avg = 2,54%),
        // bukan tetap 5% yang akan memicu trailing sisa seketika.
        approx(state.peak_pnl_pct, 2.54, 0.05);

        // Tutup manual 50% sisa: tranche tetap 1, qty separuh (anti-desync).
        const manual = await manualCloseBotPosition(db, 1, 1, 50);
        approx(manual.closedPosition.remainingQuantity!, 0.5, 1e-9);
        state = db.prepare('SELECT tranches_json, position_level FROM engine_state WHERE bot_id=1').get() as any;
        const after = JSON.parse(state.tranches_json);
        assert.equal(after.length, 1);
        approx(after[0].qty, 0.5, 1e-9);
        assert.equal(state.position_level, 1);
      });
    } finally { db.close(); }
  });
});
