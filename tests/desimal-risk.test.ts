import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { floorToDecimals, floorToStep, multiplyDecimal, roundToDecimals } from '../src/shared/decimal.js';
import { normalizeOrderQuantity } from '../src/shared/binance.js';
import { validateCapitalReservation, validatePortfolioRisk, validateRisk } from '../src/shared/risk.js';

describe('fase3 desimal aman', () => {
  it('floor ke stepSize kecil persis, selalu ke bawah', () => {
    assert.equal(floorToStep('0.00523456', '0.00010000'), '0.0052');
    assert.equal(floorToStep('1.99999999', '0.00000001'), '1.99999999');
    assert.equal(floorToStep('0.00009999', '0.0001'), '0');
    assert.equal(normalizeOrderQuantity(0.00523456, { stepSize: 0.0001, minQty: 0, maxQty: Infinity, minNotional: 0 }), 0.0052);
  });
  it('nilai besar tidak kehilangan presisi', () => {
    assert.equal(floorToStep('123456789.123456789', '0.00000001'), '123456789.12345678');
    assert.equal(multiplyDecimal('123456789.12345678', '2'), '246913578.24691356');
    assert.equal(floorToDecimals('9999999999.999', 2), '9999999999.99');
    assert.equal(floorToDecimals(10.999, 2), '10.99');
  });
  it('round desimal untuk persen', () => {
    assert.equal(roundToDecimals(1.23456, 4), 1.2346);
    assert.equal(roundToDecimals(-1.23454, 4), -1.2345);
  });
});

describe('fase3 risk NaN finite guard', () => {
  const base = {
    action: 'buy' as const, killSwitch: false, capitalIdr: 1_000_000,
    deployedIdr: 0, orderAmountIdr: 100_000, botPnlPct: 0, positionPnlPct: null,
  };
  it('buy dengan NaN/Infinity ditolak', () => {
    for (const patch of [
      { botPnlPct: Number.NaN }, { deployedIdr: Number.NaN },
      { orderAmountIdr: Infinity }, { capitalIdr: Number.NaN },
      { config: { maxDrawdownPct: Number.NaN } },
    ]) {
      assert.equal(validateRisk({ ...base, ...patch }).allowed, false, JSON.stringify(patch));
    }
  });
  it('sell tetap boleh walau positionPnl NaN (mengurangi eksposur)', () => {
    const v = validateRisk({ ...base, action: 'sell', positionPnlPct: Number.NaN });
    assert.equal(v.allowed, true);
    assert.equal(v.stopLossTriggered, false);
  });
  it('portofolio dan reservasi NaN ditolak membuka', () => {
    assert.equal(validatePortfolioRisk({
      isOpen: true, accountEquityIdr: 10_000_000, totalExposureIdr: Number.NaN,
      orderAmountIdr: 100_000, dailyRealizedPnlIdr: 0, tradesToday: 0, consecutiveLosses: 0,
    }).allowed, false);
    assert.equal(validateCapitalReservation({
      accountEquityIdr: 10_000_000, reservedByOtherBotsIdr: Number.NaN, requestedCapitalIdr: 100_000,
    }).allowed, false);
  });
});
