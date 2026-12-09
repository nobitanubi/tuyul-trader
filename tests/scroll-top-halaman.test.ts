import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const app = readFileSync(new URL('../src/web/App.tsx', import.meta.url), 'utf8');
describe('auto scroll to top pindah halaman', () => {
  it('tab berubah scroll ke atas', () => {
    assert.match(app, /window\.scrollTo\(\{ top: 0, left: 0/);
    assert.match(app, /\}, \[tab\]\);/);
  });
  it('klik kartu bot beranda dikecualikan', () => {
    assert.match(app, /if \(botId != null\) skipScrollTopRef\.current = true;/);
    assert.match(app, /if \(skipScrollTopRef\.current\)/);
  });
});
