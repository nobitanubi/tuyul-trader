import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const ui = readFileSync(new URL('../src/web/components/ui.tsx', import.meta.url), 'utf8');
const css = readFileSync(new URL('../src/web/styles.css', import.meta.url), 'utf8');

describe('legenda Performa 1 Hari', () => {
  it('strategi di bawah nama aset, nominal sebaris pair', () => {
    const legend = ui.slice(ui.indexOf('perf24-legend'));
    assert.ok(legend.indexOf('perf24-legend-pair') < legend.indexOf('perf24-legend-strategy'));
    assert.match(legend, /perf24-legend-text/);
    assert.doesNotMatch(legend.slice(0, 900), /· \{strategyLabel/);
  });
  it('teks legenda dua baris rapi', () => {
    assert.match(css, /\.perf24-legend-text \{[^}]*flex-direction: column/);
    assert.match(css, /\.perf24-legend-strategy/);
  });
});
