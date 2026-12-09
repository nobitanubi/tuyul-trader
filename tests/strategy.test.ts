/**
 * Tes fungsi keputusan murni strategi: scalping / dca / grid.
 * Lihat tests/helpers/engine-adapter.ts untuk asumsi nama ekspor.
 *
 * Skenario dibuat tidak ambigu untuk implementasi yang wajar
 * (momentum maupun mean-reversion): sinyal beli = harga baru saja
 * turun dari titik acuan lalu berbalik naik; sinyal jual = posisi
 * terbuka sudah untung jelas + indikator jenuh beli; hold = harga datar.
 */
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { loadSharedModule, pickFn, callStrategy, type PickedFn } from './helpers/engine-adapter.js';

let scalping: PickedFn;
let dca: PickedFn;
let grid: PickedFn;

before(async () => {
  const mod = await loadSharedModule('strategy.ts');
  const generic = ['decideStrategy', 'evaluateStrategy', 'decide', 'getSignal', 'strategyDecision'];
  scalping = pickFn(mod, ['decideScalping', 'scalpingDecision', 'scalpingSignal', 'evaluateScalping'], generic, 'strategy scalping');
  dca = pickFn(mod, ['decideDca', 'decideDCA', 'dcaDecision', 'dcaSignal', 'evaluateDca', 'evaluateDCA'], generic, 'strategy dca');
  grid = pickFn(mod, ['decideGrid', 'gridDecision', 'gridSignal', 'evaluateGrid'], generic, 'strategy grid');
});

/** Input kaya: menyediakan semua field yang mungkin dibaca implementasi. */
function input(over: Record<string, any>): Record<string, any> {
  const prices: number[] = over.prices ?? over.closes ?? [100, 100, 100, 100, 100];
  const price = over.price ?? prices[prices.length - 1];
  return {
    pair: 'BTC/USDT',
    symbol: 'BTCUSDT',
    price,
    currentPrice: price,
    previousPrice: prices[prices.length - 2] ?? price,
    prices,
    closes: prices,
    // history = harga sebelumnya, TIDAK termasuk price saat ini
    // (sesuai StrategyInput di src/shared/strategy.ts).
    history: prices.length > 1 && prices[prices.length - 1] === price ? prices.slice(0, -1) : prices,
    priceHistory: prices,
    candles: prices.map((close, i) => ({ ts: i, open: close, high: close, low: close, close })),
    rsi: 50,
    emaFast: price,
    emaSlow: price,
    smaFast: price,
    smaSlow: price,
    hasPosition: false,
    position: null,
    entryPrice: null,
    capitalIdr: 5_000_000,
    risk: 'sedang',
    now: Date.now(),
    ...over,
  };
}

describe('strategi scalping (keputusan murni)', () => {
  it('beli saat harga turun dari acuan lalu berbalik naik (belum punya posisi)', async () => {
    const prices = [100, 100, 100, 100, 100, 100, 98, 96, 95, 97, 99];
    const action = await callStrategy(scalping, 'scalping', input({
      prices, price: 99, rsi: 38, emaFast: 98.6, emaSlow: 98.2, smaFast: 98.6, smaSlow: 98.2,
    }));
    assert.equal(action, 'buy');
  });

  it('jual saat posisi terbuka untung jelas dan indikator jenuh beli', async () => {
    const prices = [100, 101, 102, 103, 104, 105, 104, 103];
    const action = await callStrategy(scalping, 'scalping', input({
      prices, price: 103, rsi: 78, emaFast: 103.4, emaSlow: 102.6,
      hasPosition: true, position: { qty: 1, avgPrice: 100, entryPrice: 100, amountIdr: 1_000_000 }, entryPrice: 100,
    }));
    assert.equal(action, 'sell');
  });

  it('hold saat harga datar dan tidak ada posisi', async () => {
    const prices = [100, 100, 100, 100, 100, 100, 100, 100];
    const action = await callStrategy(scalping, 'scalping', input({ prices, price: 100, rsi: 50 }));
    assert.equal(action, 'hold');
  });

  it('murni/deterministik: input sama -> keputusan sama, input tidak diubah', async () => {
    const inp = input({ prices: [100, 100, 98, 96, 95, 97, 99], price: 99, rsi: 38, emaFast: 98.6, emaSlow: 98.2 });
    const snapshot = JSON.stringify(inp);
    const a = await callStrategy(scalping, 'scalping', inp);
    const b = await callStrategy(scalping, 'scalping', inp);
    assert.equal(a, b);
    assert.equal(JSON.stringify(inp), snapshot, 'fungsi strategi mengubah objek input');
  });
});

describe('strategi dca (keputusan murni)', () => {
  it('beli saat harga turun jauh di bawah pembelian terakhir dan jadwal jatuh tempo', async () => {
    const now = Date.now();
    const action = await callStrategy(dca, 'dca', input({
      prices: [100, 99, 98, 97, 96, 94, 92, 91, 90], price: 90, rsi: 35,
      hasPosition: true, position: { qty: 1, avgPrice: 96, entryPrice: 96, amountIdr: 1_000_000 }, entryPrice: 96,
      lastBuyPrice: 100, averageEntryPrice: 100, avgEntryPrice: 100,
      lastBuyAt: now - 7 * 24 * 3600_000, intervalMs: 24 * 3600_000, now,
      dropPct: 10, dipPct: 10,
    }));
    assert.equal(action, 'buy');
  });

  it('beli pertama saat belum punya posisi dan jadwal jatuh tempo', async () => {
    const now = Date.now();
    const action = await callStrategy(dca, 'dca', input({
      prices: [100, 100, 100, 100, 100], price: 100,
      lastBuyPrice: null, lastBuyAt: null, intervalMs: 24 * 3600_000, now,
    }));
    assert.equal(action, 'buy');
  });

  it('hold saat harga di atas pembelian terakhir dan jadwal belum jatuh tempo', async () => {
    const now = Date.now();
    const action = await callStrategy(dca, 'dca', input({
      prices: [100, 100.4, 100.8, 101], price: 101, rsi: 65,
      hasPosition: true, position: { qty: 1, avgPrice: 100, entryPrice: 100, amountIdr: 1_000_000 }, entryPrice: 100,
      lastBuyPrice: 100, averageEntryPrice: 100, avgEntryPrice: 100,
      lastBuyAt: now, intervalMs: 7 * 24 * 3600_000, now,
    }));
    assert.equal(action, 'hold');
  });
});

describe('strategi grid (keputusan murni)', () => {
  const gridFields = {
    gridLower: 90, gridUpper: 110, lowerPrice: 90, upperPrice: 110,
    lowerBound: 90, upperBound: 110, gridLevels: [90, 95, 100, 105, 110],
    levels: [90, 95, 100, 105, 110], gridCount: 5, levelSpacingPct: 5,
  };

  it('beli saat harga menyentuh level bawah grid', async () => {
    const action = await callStrategy(grid, 'grid', input({
      ...gridFields, prices: [100, 97, 94, 91, 90, 90], price: 90, rsi: 32,
    }));
    assert.equal(action, 'buy');
  });

  it('jual saat harga menyentuh level atas grid dan punya posisi', async () => {
    const action = await callStrategy(grid, 'grid', input({
      ...gridFields, prices: [100, 103, 106, 109, 110, 110], price: 110, rsi: 72,
      hasPosition: true, position: { qty: 1, avgPrice: 95, entryPrice: 95, amountIdr: 1_000_000 }, entryPrice: 95,
    }));
    assert.equal(action, 'sell');
  });

  it('hold saat harga di tengah grid tanpa sinyal level', async () => {
    const action = await callStrategy(grid, 'grid', input({
      ...gridFields, prices: [100, 100, 100, 100, 100, 100], price: 100, rsi: 50,
    }));
    assert.equal(action, 'hold');
  });
});
