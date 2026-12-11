/**
 * Regresi tahap 4 engine Tuyul Trader: timescale & risk.
 * - Entry live hanya saat candle 1m tertutup; riwayat ber-timestamp,
 *   gap/basi me-reset indikator (bukan momentum semu).
 * - Backtest TP/SL + profil beku, interval selain 1m dilabeli
 *   timescale berbeda, gap candle me-reset riwayat.
 * - Risk mark-to-market: unrealized mengurangi ekuitas, eksposur
 *   short = buyback kini, order di-clip ke sisa cap, drawdown
 *   peak-to-trough dengan reset setelah 24 jam flat terblokir.
 * - Guard edit modal/strategi/risiko/TP-SL saat posisi terbuka.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyTickSample, contiguousSamples, parsePriceSamples,
  timescaleInfo, volatilityPerMinutePct, volatilityPerTickPct,
} from '../src/shared/timescale.js';
import { runBacktest, type BacktestCandle } from '../src/shared/backtest.js';
import { evaluateEdge } from '../src/shared/edge-gate.js';
import {
  drawdownPctFromPeak, drawdownResetDue, validatePortfolioRisk, validateRisk,
} from '../src/shared/risk.js';
import { runEngineTick } from '../src/server/engine.js';
import { initDb } from '../src/server/index.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const UP = [100, 100, 100, 100, 100, 100, 98, 96, 95, 97];
const approx = (a: number, b: number, eps = 0.01) =>
  assert.ok(Math.abs(a - b) <= eps, `${a} !~= ${b}`);

describe('tahap4 timescale: sampel ber-timestamp & gap', () => {
  const t0 = Date.UTC(2026, 0, 1, 0, 0, 0);
  it('legacy tanpa timestamp + anchor lama = basi, dibuang', () => {
    const samples = parsePriceSamples(UP, t0);
    assert.equal(samples.length, UP.length);
    // Tick 3 jam sesudah anchor: seluruh rentetan basi.
    assert.deepEqual(contiguousSamples(samples, t0 + 3 * 3_600_000), []);
    // Tanpa anchor: tidak dipercaya sama sekali.
    assert.deepEqual(parsePriceSamples(UP, null), []);
  });

  it('gap di tengah memutus rentetan; hanya sesudah gap yang dipakai', () => {
    const samples = [
      { price: 100, tsMs: t0 }, { price: 101, tsMs: t0 + 60_000 },
      { price: 130, tsMs: t0 + 10 * 60_000 }, { price: 131, tsMs: t0 + 11 * 60_000 },
    ];
    const kept = contiguousSamples(samples, t0 + 12 * 60_000);
    assert.deepEqual(kept.map((s) => s.price), [130, 131]);
  });

  it('justClosed hanya pada tick pertama bucket baru', () => {
    const first = applyTickSample([], 100, t0 + 5_000);
    assert.equal(first.justClosed, false);
    assert.equal(first.closed.length, 0);
    const sameBucket = applyTickSample(first.samples, 101, t0 + 30_000);
    assert.equal(sameBucket.justClosed, false);
    assert.equal(sameBucket.samples.length, 1, 'bucket parsial diperbarui, bukan sampel baru');
    const nextBucket = applyTickSample(sameBucket.samples, 102, t0 + 61_000);
    assert.equal(nextBucket.justClosed, true);
    assert.deepEqual(nextBucket.closed.map((s) => s.price), [101]);
    const afterGap = applyTickSample(nextBucket.samples, 200, t0 + 3_600_000);
    assert.equal(afterGap.gapReset, true);
    assert.equal(afterGap.closed.length, 0, 'riwayat sebelum gap tidak disambung');
  });

  it('vol candle dipisah dari vol tick & per menit', () => {
    // Vol 0,2% per candle 15m = 0,052%/menit, tick 2dtk jauh lebih kecil.
    approx(volatilityPerMinutePct(0.2, 900_000)!, 0.0516, 0.001);
    approx(volatilityPerTickPct(0.2, 900_000)!, 0.00943, 0.001);
    assert.equal(timescaleInfo('1m').comparableToLive, true);
    assert.equal(timescaleInfo('15m').comparableToLive, false);
    assert.match(timescaleInfo('15m').label, /timescale berbeda/);
  });
});

function candles(closes: number[], stepMs = 60_000, startMs = Date.UTC(2026, 0, 1)): BacktestCandle[] {
  return closes.map((close, i) => ({
    ts: new Date(startMs + i * stepMs).toISOString(),
    open: close, high: close * 1.001, low: close * 0.999, close,
  }));
}

describe('tahap4 backtest: TP/SL beku & timescale', () => {
  const swing = Array.from({ length: 200 }, (_, i) => 100 + Math.sin(i / 5) * 3);
  it('TP/SL parameter eksplisit beku persis, tidak mengikuti vol candle', () => {
    const r = runBacktest(candles(swing, 900_000), {
      strategy: 'scalping', risk: 'sedang', capitalIdr: 10_000_000,
      usdIdrRate: 16_000, interval: '15m', takeProfitPct: 2, stopLossPct: 1,
    });
    assert.equal(r.takeProfitPct, 2);
    assert.equal(r.stopLossPct, 1);
    assert.equal(r.tpSlSource, 'parameter');
    assert.equal(r.timescale.comparableToLive, false);
    for (const t of r.trades.filter((x) => /take-profit/.test(x.reason))) {
      assert.match(t.reason, /TP bersih 2%/);
    }
  });

  it('tanpa parameter: profil dasar strategi+risiko beku (scalping sedang 0,6/0,3)', () => {
    const r = runBacktest(candles(swing), {
      strategy: 'scalping', risk: 'sedang', capitalIdr: 10_000_000,
      usdIdrRate: 16_000, interval: '1m',
    });
    assert.deepEqual([r.takeProfitPct, r.stopLossPct], [0.6, 0.3]);
    assert.equal(r.tpSlSource, 'profil-dasar-strategi-risiko');
    assert.equal(r.entryThresholdPct, 0.2);
    assert.equal(r.timescale.comparableToLive, true);
  });

  it('gap candle me-reset riwayat: lonjakan sesudah gap tidak jadi sinyal', () => {
    const rising = Array.from({ length: 20 }, (_, i) => 100 + i * 0.2);
    const before = candles(rising);
    const gapStart = Date.UTC(2026, 0, 1) + 20 * 60_000 + 2 * 3_600_000;
    const afterGap = candles([110, 110.1, 110.2], 60_000, gapStart);
    const r = runBacktest([...before, ...afterGap], {
      strategy: 'scalping', risk: 'sedang', capitalIdr: 10_000_000,
      usdIdrRate: 16_000, interval: '1m',
    });
    const gapTrades = r.trades.filter((t) => Date.parse(t.ts) >= gapStart);
    assert.equal(gapTrades.length, 0, 'tidak ada entry dari momentum semu lintas gap');
  });

  it('edge interval selain 1m tidak bisa terbukti', () => {
    const edge = evaluateEdge({
      capitalIdr: 10_000_000, totalReturnPct: 10, maxDrawdownPct: 5,
      buyHoldReturnPct: 0, buyHoldMaxDrawdownPct: 10, interval: '15m',
      walkForward: {
        profitableFoldPct: 100, folds: [{}, {}],
        outOfSample: {
          closedTrades: 50, netPnlIdr: 500_000, profitFactor: 2,
          maxDrawdownPct: 5,
          monteCarlo: { p5FinalEquityIdr: 9_500_000, p95MaxDrawdownPct: 8 },
        },
      },
    });
    assert.equal(edge.status, 'belum_cukup_data');
    assert.match(edge.reasons[0], /Timescale backtest 15m berbeda/);
  });
});

describe('tahap4 risk: MTM, clip, drawdown peak-to-trough', () => {
  it('drawdown dari puncak, bukan PnL total/modal', () => {
    // Modal 10jt, puncak 12jt, kini 10,8jt: PnL total +8% tetapi DD 10%.
    approx(drawdownPctFromPeak(12_000_000, 10_800_000), 10);
    const v = validateRisk({
      action: 'buy', killSwitch: false, capitalIdr: 10_000_000,
      deployedIdr: 0, orderAmountIdr: 500_000, botPnlPct: 8,
      drawdownPct: 10, positionPnlPct: null,
      config: { maxCapitalPerBotIdr: 10_000_000, maxDrawdownPct: 10, stopLossPct: 4 },
    });
    assert.equal(v.allowed, false);
    assert.match(v.reason, /peak-to-trough/);
  });

  it('reset puncak hanya flat + 24 jam terblokir', () => {
    const base = { drawdownPct: 12, maxDrawdownPct: 10, blockedSinceMs: 0 };
    assert.equal(drawdownResetDue({ ...base, hasOpenPosition: false, nowMs: 23 * 3_600_000 }), false);
    assert.equal(drawdownResetDue({ ...base, hasOpenPosition: false, nowMs: 25 * 3_600_000 }), true);
    assert.equal(drawdownResetDue({ ...base, hasOpenPosition: true, nowMs: 25 * 3_600_000 }), false);
  });

  it('clip sisa cap 80% + lantai notional minimum', () => {
    const base = {
      isOpen: true, accountEquityIdr: 10_000_000, orderAmountIdr: 2_500_000,
      dailyRealizedPnlIdr: 0, tradesToday: 0, consecutiveLosses: 0,
      circuitBreakerUntilMs: null, nowMs: 1_000_000,
    };
    const clipped = validatePortfolioRisk({ ...base, totalExposureIdr: 7_000_000 });
    assert.equal(clipped.allowed, true);
    assert.equal(clipped.clippedOrderAmountIdr, 1_000_000);
    const tooSmall = validatePortfolioRisk({ ...base, totalExposureIdr: 7_995_000 });
    assert.equal(tooSmall.allowed, false);
    assert.match(tooSmall.reason, /notional minimum/);
  });

  it('rugi harian MTM: unrealized loss ikut, harga basi memblokir entry', () => {
    const base = {
      isOpen: true, accountEquityIdr: 10_000_000, totalExposureIdr: 0,
      orderAmountIdr: 500_000, dailyRealizedPnlIdr: 0, tradesToday: 0,
      consecutiveLosses: 0, circuitBreakerUntilMs: null, nowMs: 1_000_000,
    };
    // Terealisasi hari ini 0, unrealized -350rb > batas 3% ekuitas.
    assert.equal(validatePortfolioRisk({ ...base, dailyPnlIdr: -350_000 }).allowed, false);
    const stale = validatePortfolioRisk({ ...base, markPriceUnavailable: true });
    assert.equal(stale.allowed, false);
    assert.match(stale.reason, /mark-to-market.*tidak tersedia\/basi/);
    // Menutup posisi selalu boleh walau harga basi/rugi harian penuh.
    assert.equal(validatePortfolioRisk({
      ...base, isOpen: false, dailyPnlIdr: -9_000_000, markPriceUnavailable: true,
    }).allowed, true);
  });
});

// --- Integrasi engine -------------------------------------------------------

async function withPrice<T>(price: number, fn: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  const oldRate = process.env.USD_IDR_RATE;
  process.env.USD_IDR_RATE = '16000';
  delete process.env.BINANCE_TESTNET_API_KEY;
  delete process.env.BINANCE_TESTNET_API_SECRET;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ price: String(price) }), { status: 200 })) as typeof fetch;
  try { return await fn(); } finally {
    globalThis.fetch = original;
    if (oldRate === undefined) delete process.env.USD_IDR_RATE;
    else process.env.USD_IDR_RATE = oldRate;
  }
}

function makeEngineDb(historyUpdatedAt: string) {
  const db = new DatabaseSync(':memory:');
  initDb(db);
  const user = db.prepare("SELECT id FROM users WHERE username = 'nobi'").get() as { id: number };
  const now = new Date().toISOString();
  const bot = db.prepare(
    `INSERT INTO bots (user_id, environment, pair, strategy, capital_idr, risk, status,
       take_profit_pct, stop_loss_pct, created_at, updated_at)
     VALUES (?, 'testnet', 'ETH/USDT', 'scalping', 10000000, 'sedang', 'aktif', 0.6, 0.3, ?, ?)`,
  ).run(user.id, now, now);
  const botId = Number(bot.lastInsertRowid);
  db.prepare(
    `INSERT INTO engine_state (bot_id, history_json, realized_pnl_idr, tick_count, last_trade_tick, updated_at)
     VALUES (?, ?, 0, 0, -100, ?)`,
  ).run(botId, JSON.stringify(UP), historyUpdatedAt);
  return { db, userId: user.id, botId };
}
const txCount = (db: DatabaseSync, botId: number) =>
  (db.prepare('SELECT COUNT(*) AS n FROM transactions WHERE bot_id = ?').get(botId) as { n: number }).n;

describe('tahap4 engine: gap, gerbang candle, drawdown, clip MTM', () => {
  it('riwayat 3 jam lalu tidak membuka posisi (gap reset)', async () => {
    const { db, userId, botId } = makeEngineDb(new Date(Date.now() - 3 * 3_600_000).toISOString());
    await withPrice(99, async () => {
      await runEngineTick(db, { userId, source: 'dashboard' });
    });
    assert.equal(txCount(db, botId), 0);
    db.close();
  });

  it('entry hanya tick pertama sesudah candle tertutup', async () => {
    const { db, userId, botId } = makeEngineDb(new Date().toISOString());
    const bucket = Math.floor(Date.now() / 60_000) * 60_000;
    // Sampel berakhir di bucket berjalan (parsial): tick bucket sama
    // tidak boleh entry; tick bucket berikut (candle tertutup) boleh.
    const samples = UP.map((price, i) => ({
      price, tsMs: bucket - (UP.length - 1 - i) * 60_000,
    }));
    db.prepare('UPDATE engine_state SET history_json = ?, updated_at = ? WHERE bot_id = ?')
      .run(JSON.stringify(samples), new Date(bucket + 5_000).toISOString(), botId);
    await withPrice(99, async () => {
      await runEngineTick(db, { userId, source: 'dashboard', nowMs: bucket + 10_000 });
      assert.equal(txCount(db, botId), 0, 'bucket belum tertutup: entry ditahan');
    });
    await withPrice(100, async () => {
      await runEngineTick(db, { userId, source: 'dashboard', nowMs: bucket + 61_000 });
      assert.equal(txCount(db, botId), 1, 'candle tertutup: entry jalan');
    });
    db.close();
  });

  it('drawdown flat terblokir >24 jam: puncak reset, entry jalan lagi', async () => {
    const { db, userId, botId } = makeEngineDb(new Date().toISOString());
    db.prepare(
      `UPDATE engine_state SET realized_pnl_idr = -1000000, equity_peak_idr = 10000000,
         drawdown_blocked_since = ? WHERE bot_id = ?`,
    ).run(new Date(Date.now() - 25 * 3_600_000).toISOString(), botId);
    await withPrice(99, async () => {
      await runEngineTick(db, { userId, source: 'dashboard' });
    });
    assert.equal(txCount(db, botId), 1, 'entry jalan sesudah reset puncak');
    const state = db.prepare(
      'SELECT equity_peak_idr, drawdown_blocked_since FROM engine_state WHERE bot_id = ?',
    ).get(botId) as { equity_peak_idr: number; drawdown_blocked_since: string | null };
    assert.ok(state.equity_peak_idr <= 9_100_000, 'puncak di-rebase ke ekuitas kini');
    assert.equal(state.drawdown_blocked_since, null);
    db.close();
  });

  it('drawdown flat baru terblokir 1 jam: entry tetap ditolak', async () => {
    const { db, userId, botId } = makeEngineDb(new Date().toISOString());
    db.prepare(
      `UPDATE engine_state SET realized_pnl_idr = -1000000, equity_peak_idr = 10000000,
         drawdown_blocked_since = ? WHERE bot_id = ?`,
    ).run(new Date(Date.now() - 3_600_000).toISOString(), botId);
    await withPrice(99, async () => {
      await runEngineTick(db, { userId, source: 'dashboard' });
    });
    assert.equal(txCount(db, botId), 0);
    db.close();
  });

  it('eksposur short buyback MTM meng-clip order bot lain ke sisa cap 80%', async () => {
    const { db, userId, botId } = makeEngineDb(new Date().toISOString());
    const now = new Date().toISOString();
    const other = db.prepare(
      `INSERT INTO bots (user_id, environment, pair, strategy, capital_idr, risk, status,
         take_profit_pct, stop_loss_pct, created_at, updated_at)
       VALUES (?, 'testnet', 'ETH/USDT', 'scalping', 10000000, 'sedang', 'jeda', 0.6, 0.3, ?, ?)`,
    ).run(userId, now, now);
    // Short 3,5 unit @97 USDT: pokok Rp5,432jt, buyback @99 = Rp5,544jt,
    // unrealized -Rp112rb, ekuitas MTM Rp9,888jt, cap 80% Rp7,910jt,
    // sisa cap ±Rp2,37jt < order scalping 25% modal Rp2,5jt -> clip.
    // (Eksposur harga pokok saja akan menyisakan cap lebih besar.)
    db.prepare(
      `INSERT INTO positions (bot_id, pair, side, quantity, entry_price, status, opened_at)
       VALUES (?, 'ETH/USDT', 'SHORT', 3.5, ?, 'open', ?)`,
    ).run(Number(other.lastInsertRowid), 97 * 16_000, now);
    await withPrice(99, async () => {
      await runEngineTick(db, { userId, source: 'dashboard' });
    });
    const tx = db.prepare(
      'SELECT amount_idr FROM transactions WHERE bot_id = ? ORDER BY id DESC LIMIT 1',
    ).get(botId) as { amount_idr: number } | undefined;
    assert.ok(tx, 'order tetap jalan sebesar clip, bukan ditolak utuh');
    const orderIdr = Math.abs(tx.amount_idr);
    assert.ok(orderIdr > 2_200_000 && orderIdr < 2_450_000,
      `order ter-clip ke sisa cap MTM ±Rp2,37jt, dapat Rp${orderIdr}`);
    db.close();
  });
});

// --- Guard edit via API -----------------------------------------------------

let baseUrl = '';
let server: ChildProcess | null = null;
let tempDir = '';
let cookie = '';
let dbPath = '';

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

before(async () => {
  const port = await new Promise<number>((res, rej) => {
    const probe = createServer();
    probe.once('error', rej);
    probe.listen(0, '127.0.0.1', () => {
      const a = probe.address();
      const p = typeof a === 'object' && a ? a.port : 0;
      probe.close(() => res(p));
    });
  });
  baseUrl = `http://127.0.0.1:${port}`;
  tempDir = await mkdtemp(join(tmpdir(), 'tuyul-tahap4-test-'));
  dbPath = join(tempDir, 'tuyul-test.db');
  const env: NodeJS.ProcessEnv = {
    ...process.env, PORT: String(port), DB_PATH: dbPath,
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
    body: JSON.stringify({
      username: 'tahap4user', password: 'kata-sandi-tahap4-123',
      confirmPassword: 'kata-sandi-tahap4-123', acceptTerms: true,
    }),
  });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  cookie = (reg.setCookie ?? '').split(';')[0];
  assert.ok(cookie);
});
after(async () => {
  server?.kill();
  await rm(tempDir, { recursive: true, force: true });
});

describe('tahap4 guard edit posisi terbuka (API)', () => {
  it('strategi/risiko/TP-SL terkunci, modal tak boleh di bawah deployed, nilai sama boleh', async () => {
    const created = await api('/api/bots', {
      method: 'POST',
      body: JSON.stringify({ pair: 'BTC/USDT', strategy: 'scalping', capitalIdr: 2_000_000, risk: 'sedang' }),
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const bot = created.body.bot;
    const db = new DatabaseSync(dbPath);
    db.prepare(
      `INSERT INTO positions (bot_id, pair, side, quantity, entry_price, status, opened_at)
       VALUES (?, 'BTC/USDT', 'LONG', 0.001, 1500000000, 'open', ?)`,
    ).run(bot.id, new Date().toISOString()); // deployed Rp1,5jt dari modal Rp2jt
    db.close();

    const patch = (d: unknown) => api(`/api/bots/${bot.id}`, { method: 'PATCH', body: JSON.stringify(d) });
    assert.equal((await patch({ strategy: 'grid' })).status, 409);
    assert.equal((await patch({ risk: 'tinggi' })).status, 409);
    assert.equal((await patch({ takeProfitPct: 2, stopLossPct: 1 })).status, 409);
    const capitalDown = await patch({ capitalIdr: 1_000_000 });
    assert.equal(capitalDown.status, 409);
    assert.match(capitalDown.body.error ?? capitalDown.body.message ?? '', /tidak bisa diturunkan/);
    // Nilai sama persis = no-op sah; modal naik dalam reservasi MTM boleh.
    assert.equal((await patch({
      strategy: bot.strategy, risk: bot.risk,
      takeProfitPct: bot.takeProfitPct, stopLossPct: bot.stopLossPct,
    })).status, 200);
    // Modal naik saat posisi terbuka hanya bila harga MTM tersedia;
    // harga basi = 409 jujur. Sesudah flat, kenaikan modal boleh.
    const raise = await patch({ capitalIdr: 2_500_000 });
    assert.ok(raise.status === 200 || raise.status === 409, JSON.stringify(raise.body));
    const db2 = new DatabaseSync(dbPath);
    db2.prepare("DELETE FROM positions WHERE bot_id = ?").run(bot.id);
    db2.close();
    assert.equal((await patch({ capitalIdr: 2_500_000 })).status, 200);
  });
});
