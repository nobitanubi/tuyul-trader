/**
 * Tes risk manager: validasi modal, max drawdown, stop-loss, kill switch.
 * Lihat tests/helpers/engine-adapter.ts untuk asumsi nama ekspor.
 * Asumsi utama: validateRisk(input) -> boolean | {ok, reason?}.
 */
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { loadSharedModule, pickFn, normalizeOk, type PickedFn } from './helpers/engine-adapter.js';

let validate: PickedFn;
let stopLossFn: PickedFn | null = null;

before(async () => {
  const mod = await loadSharedModule('risk.ts');
  validate = pickFn(
    mod,
    ['validateRisk', 'checkRisk', 'validateOrder', 'assessRisk', 'canTrade', 'riskCheck', 'validateTrade', 'checkTrade'],
    [],
    'risk validator',
  );
  try {
    stopLossFn = pickFn(
      mod,
      ['shouldStopLoss', 'checkStopLoss', 'isStopLossTriggered', 'stopLossTriggered', 'shouldExit'],
      [],
      'risk stop-loss',
    );
  } catch {
    stopLossFn = null; // stop-loss diuji lewat validator generik
  }
});

/** Input kaya: semua field yang mungkin dibaca implementasi risk. */
function input(over: Record<string, any> = {}): Record<string, any> {
  return {
    pair: 'BTC/USDT',
    symbol: 'BTCUSDT',
    side: 'BUY',
    action: 'buy',
    strategy: 'scalping',
    risk: 'sedang',
    // Modal & ukuran order
    capitalIdr: 5_000_000,
    botCapitalIdr: 5_000_000,
    balanceIdr: 25_420_000,
    availableBalanceIdr: 25_420_000,
    orderAmountIdr: 500_000,
    amountIdr: 500_000,
    positionValueIdr: 500_000,
    openPositionValueIdr: 0,
    maxRiskPct: 10,
    riskPct: 2,
    // Drawdown
    maxDrawdownPct: 10,
    currentDrawdownPct: 1,
    drawdownPct: 1,
    // Stop-loss / PnL posisi
    stopLossPct: 5,
    pnlPct: 0,
    entryPrice: 100,
    price: 100,
    currentPrice: 100,
    hasPosition: false,
    // Kill switch
    killSwitch: false,
    killSwitchEnabled: false,
    tradingEnabled: true,
    ...over,
  };
}

// Isi field kanonis RiskInput (src/shared/risk.ts) dari field skenario
// di atas, kecuali bila skenario menyebutnya eksplisit.
function canonical(over: Record<string, any>): Record<string, any> {
  const inp = input(over);
  inp.deployedIdr ??= 0;
  inp.botPnlPct ??= -(inp.currentDrawdownPct ?? inp.drawdownPct ?? 0);
  inp.positionPnlPct ??= inp.hasPosition ? inp.pnlPct : null;
  inp.config ??= {
    maxCapitalPerBotIdr: inp.capitalIdr,
    maxDrawdownPct: inp.maxDrawdownPct,
    stopLossPct: inp.stopLossPct,
  };
  return inp;
}

async function allowed(over: Record<string, any> = {}): Promise<boolean> {
  return normalizeOk(await validate.fn(canonical(over)), validate.name);
}

describe('risk: modal', () => {
  it('order wajar di dalam modal bot -> diizinkan', async () => {
    assert.equal(await allowed(), true);
  });

  it('order melebihi modal bot -> dipotong (clip) ke sisa cap, bukan ditolak utuh', async () => {
    // Tahap 4: clip ke sisa cap modal selama >= notional minimum.
    assert.equal(
      await allowed({ orderAmountIdr: 20_000_000, amountIdr: 20_000_000, positionValueIdr: 20_000_000 }),
      true,
    );
  });

  it('modal nol / negatif -> ditolak', async () => {
    assert.equal(await allowed({ capitalIdr: 0, botCapitalIdr: 0 }), false);
    assert.equal(await allowed({ capitalIdr: -1_000_000, botCapitalIdr: -1_000_000 }), false);
  });

  it('jumlah order nol / negatif -> ditolak', async () => {
    assert.equal(await allowed({ orderAmountIdr: 0, amountIdr: 0, positionValueIdr: 0 }), false);
    assert.equal(await allowed({ orderAmountIdr: -500_000, amountIdr: -500_000 }), false);
  });
});

describe('risk: max drawdown', () => {
  it('drawdown masih di bawah batas -> diizinkan', async () => {
    assert.equal(await allowed({ currentDrawdownPct: 9, drawdownPct: 9, maxDrawdownPct: 10 }), true);
  });

  it('drawdown melewati batas -> ditolak', async () => {
    assert.equal(await allowed({ currentDrawdownPct: 25, drawdownPct: 25, maxDrawdownPct: 10 }), false);
  });
});

describe('risk: stop-loss', () => {
  it('posisi rugi melewati stop-loss -> order beli baru ditolak / sinyal keluar', async () => {
    const breached = {
      hasPosition: true,
      entryPrice: 100,
      price: 92,
      currentPrice: 92,
      pnlPct: -8,
      stopLossPct: 5,
    };
    if (stopLossFn) {
      const result = await stopLossFn.fn(canonical(breached));
      const triggered =
        result === true ||
        (result && typeof result === 'object' &&
          (result.triggered === true || result.shouldStopLoss === true || result.ok === true ||
            String(result.action ?? '').toLowerCase().includes('sell') ||
            String(result.action ?? '').toLowerCase().includes('stop')));
      assert.equal(triggered, true, `${stopLossFn.name} tidak memicu stop-loss: ${JSON.stringify(result)}`);
    } else {
      assert.equal(await allowed(breached), false);
    }
  });

  it('posisi rugi kecil di dalam stop-loss -> tidak diblokir stop-loss', async () => {
    const within = {
      hasPosition: true,
      entryPrice: 100,
      price: 99,
      currentPrice: 99,
      pnlPct: -1,
      stopLossPct: 5,
    };
    if (stopLossFn) {
      const result = await stopLossFn.fn(canonical(within));
      const triggered = result === true ||
        (result && typeof result === 'object' && (result.triggered === true || result.shouldStopLoss === true));
      assert.equal(triggered, false, `${stopLossFn.name} memicu stop-loss terlalu dini: ${JSON.stringify(result)}`);
    } else {
      assert.equal(await allowed(within), true);
    }
  });
});

describe('risk: kill switch', () => {
  it('kill switch aktif -> semua order ditolak walau parameter lain aman', async () => {
    assert.equal(
      await allowed({ killSwitch: true, killSwitchEnabled: true, tradingEnabled: false }),
      false,
    );
  });

  it('kill switch mati -> order aman diizinkan', async () => {
    assert.equal(await allowed({ killSwitch: false, killSwitchEnabled: false, tradingEnabled: true }), true);
  });
});
