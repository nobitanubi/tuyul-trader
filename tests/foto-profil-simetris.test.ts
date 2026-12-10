import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
test("foto profil membesar setinggi blok teks kanan", () => {
  const css = readFileSync("src/web/styles.css", "utf8");
  assert.match(css, /\.profile-page \.profile-head\{align-items:stretch\}/);
  assert.match(css, /\.profile-page \.avatar\{align-self:stretch;width:auto;height:auto;min-width:96px;aspect-ratio:1\/1/);
});
test("tombol Kembali ke Bot kompak ikon dan teks sejajar", () => {
  const css = readFileSync("src/web/styles.css", "utf8");
  assert.match(css, /\.btn-backtest-back\{[^}]*display:inline-flex;align-items:center/);
  assert.match(css, /\.btn-backtest-back\{min-height:40px;padding:8px 13px 8px 10px;gap:5px;line-height:1\}/);
  assert.match(css, /\.btn-backtest-back \.custom-icon\{width:18px;height:18px;flex:0 0 18px\}/);
});
test("hasil backtest persisten dan kartu hasil rapi", () => {
  const src = readFileSync("src/web/components/BacktestCard.tsx", "utf8");
  const css = readFileSync("src/web/styles.css", "utf8");
  assert.match(src, /sessionStorage\.getItem\(BACKTEST_STATE_KEY\)/);
  assert.match(src, /sessionStorage\.setItem\(BACKTEST_STATE_KEY/);
  assert.match(src, /className="backtest-result"/);
  assert.match(css, /\.backtest-result \.metric-grid\{display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/);
});
