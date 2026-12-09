import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assetProfile, decide, strategyExitLevels } from '../src/shared/strategy.js';

describe('profil per aset dari volatilitas terukur', () => {
  it('aset tenang: TP scalping lebih rapat dari 0,9% lama, TP tetap 2x SL', () => {
    const p = assetProfile('scalping', 'sedang', 0.03);
    assert.equal(p.label, 'tenang');
    assert.ok(p.takeProfitPct < 0.9, `TP ${p.takeProfitPct}`);
    assert.ok(Math.abs(p.takeProfitPct - p.stopLossPct * 2) < 0.01);
    assert.ok(p.entryThresholdPct < 0.25);
  });
  it('aset volatil: ambang masuk dan TP/SL lebih lebar dari aset tenang, dibatasi aman', () => {
    const calm = assetProfile('scalping', 'sedang', 0.03);
    const wild = assetProfile('scalping', 'sedang', 0.3);
    assert.equal(wild.label, 'sangat volatil');
    assert.ok(wild.takeProfitPct > calm.takeProfitPct);
    assert.ok(wild.entryThresholdPct > calm.entryThresholdPct);
    assert.ok(wild.takeProfitPct <= 0.6 * 1.8 + 0.01, 'TP dibatasi faktor maks');
    assert.ok(wild.entryThresholdPct <= 0.45);
  });
  it('tanpa riwayat: label belum terukur, profil dasar', () => {
    const p = assetProfile('scalping', 'sedang', null);
    assert.equal(p.label, 'belum terukur');
    assert.equal(p.volatilityPct, null);
    assert.equal(strategyExitLevels('scalping', 'sedang').takeProfitPct, p.takeProfitPct);
  });
  it('risiko rendah lebih rapat dari risiko tinggi pada volatilitas sama', () => {
    assert.ok(assetProfile('scalping', 'rendah', 0.05).takeProfitPct < assetProfile('scalping', 'tinggi', 0.05).takeProfitPct);
  });
});

describe('trailing kunci profit', () => {
  const flat = Array.from({ length: 20 }, () => 100);
  const cfg = { takeProfitPct: 0.6, stopLossPct: 0.3, trailingArmPct: 0.24, trailingGivebackPct: 0.12 };
  it('long pernah +0,5% lalu mundur ke +0,3%: tutup trailing kunci profit', () => {
    const d = decide({
      strategy: 'scalping', config: cfg, price: 100.3, history: flat,
      position: { qty: 1, avgPrice: 100, direction: 'long', peakPnlPct: 0.5 },
    });
    assert.equal(d.intent, 'close');
    assert.match(d.reason, /trailing/);
  });
  it('long masih di puncak: tidak ditutup trailing', () => {
    const d = decide({
      strategy: 'scalping', config: cfg, price: 100.5, history: flat,
      position: { qty: 1, avgPrice: 100, direction: 'long', peakPnlPct: 0.5 },
    });
    assert.equal(d.action, 'hold');
    assert.match(d.reason, /trailing aktif/);
  });
  it('profit kecil belum mencapai ambang trailing: mundur kecil tidak menutup', () => {
    const d = decide({
      strategy: 'scalping', config: cfg, price: 100.05, history: flat,
      position: { qty: 1, avgPrice: 100, direction: 'long', peakPnlPct: 0.15 },
    });
    assert.equal(d.action, 'hold');
  });
  it('short trailing simetris: harga turun lalu memantul, kunci profit', () => {
    const d = decide({
      strategy: 'scalping', config: cfg, price: 99.7, history: flat,
      position: { qty: 1, avgPrice: 100, direction: 'short', peakPnlPct: 0.5 },
    });
    assert.equal(d.intent, 'close');
    assert.equal(d.action, 'buy'); // cover
    assert.match(d.reason, /trailing/);
  });
  it('TP tercapai tetap tutup take-profit', () => {
    const d = decide({
      strategy: 'scalping', config: cfg, price: 101, history: flat,
      position: { qty: 1, avgPrice: 100, direction: 'long', peakPnlPct: 0.5 },
    });
    assert.equal(d.intent, 'close');
    assert.match(d.reason, /take-profit/);
  });
});
