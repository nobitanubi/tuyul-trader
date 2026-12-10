import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const analytics = readFileSync(join(root, "src/web/pages/Analytics.tsx"), "utf8");
const css = readFileSync(join(root, "src/web/styles.css"), "utf8");

describe("kartu Forward Test vs Backtest", () => {
  it("tiap bot sub-kartu: pair+strategi kiri, Profit/Loss kanan sejajar", () => {
    assert.match(analytics, /className="forward-test-list"/);
    assert.match(analytics, /<li key=\{f\.botId\} className="forward-test-item">\s*<div className="forward-test-head">\s*<span className="pair-name">\{f\.pair\} · \{f\.strategy\}<\/span>\s*<strong/);
    assert.match(css, /\.forward-test-head\{display:flex;align-items:baseline;justify-content:space-between;/);
    assert.match(css, /\.forward-test-item\{[^}]*border:1px solid[^}]*border-radius:14px;/);
  });

  it("detail forward dan status evaluasi di bawahnya selebar penuh", () => {
    assert.match(analytics, /className="forward-test-detail muted small"/);
    assert.match(analytics, /Forward \{f\.forward\.closedTrades\} trade · DD -\{pctPlain\(f\.forward\.maxDrawdownPct\)\} · sumber \{f\.marketDataSource\}/);
    assert.match(analytics, /className="forward-test-status small"/);
    assert.match(css, /\.forward-test-detail,\.forward-test-status\{width:100%;/);
  });
});

describe("kartu Posisi Terbuka", () => {
  it("tiap posisi sub-baris: pair+arah kiri, Profit/Loss kanan sejajar", () => {
    assert.match(analytics, /className="open-position-list"/);
    assert.match(analytics, /<li key=\{String\(pos\.botId\)\} className="open-position-item">\s*<div className="open-position-head">\s*<span className="pair-name">\{pos\.pair\} · \{pos\.direction\}<\/span>\s*<strong/);
    assert.match(css, /\.open-position-item\{[^}]*border-top:1px solid/);
    assert.match(css, /\.open-position-head\{display:flex;align-items:baseline;justify-content:space-between;/);
  });

  it("harga Masuk dan Kini dua kolom berlabel, angka tidak pecah", () => {
    assert.match(analytics, /<dl className="open-position-prices">[\s\S]*<dt>Masuk<\/dt>[\s\S]*<dt>Kini<\/dt>/);
    assert.match(css, /\.open-position-prices\{display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\);/);
    assert.match(css, /\.open-position-prices dd\{[^}]*white-space:nowrap;/);
  });
});
