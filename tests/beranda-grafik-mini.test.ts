import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const chart = readFileSync(join(root, "src/web/components/BotActionChart.tsx"), "utf8");
const css = readFileSync(join(root, "src/web/styles.css"), "utf8");

describe("kartu bot beranda fokus grafik", () => {
  it("mini tanpa badge Aktif Live dan tanpa legenda SMA/RSI/Mom", () => {
    assert.match(chart, /\{!mini && \(\(\) => \{/);
    assert.match(chart, /\{!mini && indicators && \(/);
    assert.doesNotMatch(chart, /mini \? "Aktif · Live"/);
  });

  it("info sideways selebar penuh area konten kartu", () => {
    assert.match(css, /\.bot-card-simple \.bot-indicators \{[^}]*grid-column: 1 \/ -1; grid-row: 5; width: 100%;/);
  });
});

describe("KPI Total Profit/Loss beranda", () => {
  const dash = readFileSync(join(root, "src/web/pages/Dashboard.tsx"), "utf8");
  it("label Total Profit/Loss, ikon sesuai konteks", () => {
    assert.match(dash, /<p className="kpi-label">Total Profit\/Loss<\/p>/);
    assert.match(dash, /totalProfitIdr > 0[\s\S]*TrendUpIcon className="kpi-icon kpi-icon-profit"/);
    assert.match(dash, /totalProfitIdr < 0[\s\S]*TrendDownIcon className="kpi-icon kpi-icon-loss"/);
    assert.match(dash, /SwapIcon className="kpi-icon kpi-icon-neutral"/);
    assert.match(css, /\.kpi-icon-loss \{ color: #fb7185; \}/);
    assert.match(css, /\.kpi-icon-neutral \{ color: var\(--muted\); \}/);
  });
});
