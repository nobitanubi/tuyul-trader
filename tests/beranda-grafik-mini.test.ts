import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const chart = readFileSync(join(root, "src/web/components/BotActionChart.tsx"), "utf8");
const css = readFileSync(join(root, "src/web/styles.css"), "utf8");
const ui = readFileSync(join(root, "src/web/components/ui.tsx"), "utf8");

describe("kartu bot beranda fokus grafik", () => {
  it("mini tanpa badge Aktif Live dan tanpa legenda SMA/RSI/Mom", () => {
    assert.match(chart, /\{!mini && \(\(\) => \{/);
    assert.match(chart, /\{!mini && indicators && \(/);
    assert.doesNotMatch(chart, /mini \? "Aktif · Live"/);
  });

  it("tinggi grafik mini simetris setinggi blok objek kiri", () => {
    // SVG membentang baris 1-4 (pair/Profit/Loss/harga/aksi terakhir)
    assert.match(css, /\.bot-chart-mini \.bot-chart-svg \{\s*grid-column: 2; grid-row: 1 \/ 5; align-self: stretch;\s*width: 100%; height: 100%; max-height: 100%;/);
    // Tanpa letterbox: gambar mengisi penuh tinggi grid, dan
    // viewBox mini setinggi blok kiri, bukan pendek 80.
    assert.match(chart, /preserveAspectRatio="none"/);
    assert.doesNotMatch(chart, /preserveAspectRatio=\{mini \? undefined/);
    assert.match(chart, /const h = mini \? 168 : 178;/);
  });

  it("info sideways selebar penuh area konten kartu", () => {
    assert.match(css, /\.bot-card-simple \.bot-indicators \{[^}]*grid-column: 1 \/ -1; grid-row: 6; width: 100%;/);
  });

  it("badge status/posisi di bawah grafik mini rata kanan, Testnet tetap di kepala", () => {
    assert.match(ui, /\{!simple && statusBadges\}/);
    assert.match(ui, /\{children\}\s*\{simple && hasStatusBadge && \(\s*<div className="bot-simple-status-badges"/);
    assert.match(ui, /bot\.environment === "live" \? "Live" : "Testnet"/);
    assert.match(css, /\.bot-simple-status-badges \{\s*grid-column: 2; grid-row: 5;[^}]*justify-content: flex-end;/);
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

describe("warna aksi + format nominal uang", () => {
  const chart2 = readFileSync(join(root, "src/web/components/BotActionChart.tsx"), "utf8");
  const fmt = readFileSync(join(root, "src/web/format.ts"), "utf8");
  it("warna aksi sesuai konteks, persen posisi plus/minus", () => {
    for (const cls of ["action-buy", "action-sell", "action-hold", "action-pause", "action-stop"])
      assert.match(css, new RegExp(`\\.${cls} \\{ color:`));
    assert.match(chart2, /actionToneClass\(lastEvent\.action, lastEvent\.label\)/);
    assert.match(chart2, /value > 0 \? "pos" : value < 0 \? "neg"/);
  });
  it("nominal uang format Indonesia titik ribuan koma desimal", () => {
    assert.match(fmt, /Intl\.NumberFormat\("id-ID"/);
    assert.match(chart2, /toLocaleString\("id-ID"/);
    assert.equal((50729.12).toLocaleString("id-ID", { maximumFractionDigits: 2 }), "50.729,12");
  });
});

describe("audit layout iPhone SE 375", () => {
  it("elemen padat tidak overflow di 420px ke bawah", () => {
    assert.match(css, /@media \(max-width: 420px\) \{[\s\S]*\.bot-chart-head \{ flex-wrap: wrap; \}/);
    assert.match(css, /\.bot-card-simple \.bot-pair \{ font-size: 1rem; \}/);
    assert.match(css, /\.tx-amount \{ font-size: 1rem; \}/);
  });
});
