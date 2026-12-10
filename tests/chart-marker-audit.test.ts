import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";

const ui = readFileSync("src/web/components/ui.tsx", "utf8");
const botChart = readFileSync("src/web/components/BotActionChart.tsx", "utf8");
const icons = readFileSync("src/web/components/icons.tsx", "utf8");
const analytics = readFileSync("src/web/pages/Analytics.tsx", "utf8");
const tutorial = readFileSync("src/web/components/tutorial-visuals.tsx", "utf8");
const css = readFileSync("src/web/styles.css", "utf8");

test("grafik preserveAspectRatio none tidak punya circle/ellipse SVG", () => {
  // ui.tsx (LineChart analitik + Performa 24 jam) dan BotActionChart
  // (bot penuh/mini) diregangkan non-uniform: circle SVG di dalamnya
  // pasti jadi oval gepeng, jadi marker wajib overlay HTML.
  for (const [name, src] of [["ui.tsx", ui], ["BotActionChart.tsx", botChart]] as const) {
    assert.match(src, /preserveAspectRatio="none"/, name);
    assert.doesNotMatch(src, /<(circle|ellipse)[\s>]/, `${name} masih punya marker SVG gepeng`);
  }
  // Bentuk penanda SVG lama dihapus total, tidak bisa dipakai lagi.
  assert.doesNotMatch(icons, /ChartMarkerShape/);
  for (const dir of ["src/web/components", "src/web/pages"]) {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".tsx")) continue;
      assert.doesNotMatch(readFileSync(`${dir}/${name}`, "utf8"), /ChartMarkerShape/, name);
    }
  }
});

test("titik analitik & 24 jam overlay HTML persen dari koordinat data", () => {
  assert.match(ui, /className="chart-marker-layer"/);
  assert.match(ui, /chart-html-dot\$\{positive \? "" : " neg"\}/);
  assert.match(ui, /left: `\$\{\(x\(i\) \/ w\) \* 100\}%`, top: `\$\{\(y\(s\.valueIdr\) \/ h\) \* 100\}%`/);
  assert.match(ui, /left: `\$\{\(x\(i\) \/ w\) \* 100\}%`,\s+top: `\$\{\(y\(v\) \/ h\) \* 100\}%`,\s+background: line\.color/);
  assert.match(ui, /is-endpoint/);
});

test("penanda aksi & titik live bot overlay HTML, akurat zoom/pan", () => {
  // Posisi dari x(t)/y(price) yang sama dengan garis: zoom/pan
  // mengubah tMin/tMax sehingga persen marker ikut bergeser persis.
  assert.match(botChart, /className=\{`chart-html-marker \$\{marker\.className\}`\}/);
  assert.match(botChart, /left: `\$\{\(x\(t\) \/ w\) \* 100\}%`, top: `\$\{\(y\(price\) \/ h\) \* 100\}%`/);
  assert.match(botChart, /<ChartMarkerIcon action=\{marker\.action\} \/>/);
  assert.match(botChart, /chart-html-live-dot/);
  assert.match(botChart, /y\(displayPrice \?\? lastPrice\) \/ h/);
  // Sudut candlestick tidak dibulatkan: rx di SVG non-uniform jadi
  // elips gepeng; badan candle persegi mengikuti slot datanya.
  assert.match(botChart, /rx="0"/);
  assert.doesNotMatch(botChart, /rx="0\.6"/);
});

test("CSS marker 1:1 px tetap, mini sejajar sel grid SVG", () => {
  assert.match(css, /\.chart-marker-layer\{position:absolute;inset:0;pointer-events:none/);
  assert.match(css, /\.chart-html-dot\{[^}]*width:5px;height:5px;aspect-ratio:1;border-radius:50%/);
  assert.match(css, /\.chart-html-dot\.is-endpoint\{width:7px;height:7px\}/);
  assert.match(css, /\.chart-html-marker\{[^}]*width:11px;height:11px;aspect-ratio:1/);
  assert.match(css, /\.chart-html-marker svg\{width:100%;height:100%/);
  assert.match(css, /\.chart-html-live-dot\{[^}]*width:8px;height:8px;aspect-ratio:1;border-radius:50%/);
  assert.match(css, /\.bot-chart-mini \.chart-marker-layer\{[^}]*grid-column:2;grid-row:1\/5/);
  assert.doesNotMatch(css, /\.chart-dot\s*\{/);
  assert.doesNotMatch(css, /\.chart-live-dot\s*\{/);
});

test("donat & tutorial skala uniform, circle tetap bulat", () => {
  // Donat: viewBox persegi dan CSS width=height di semua breakpoint.
  assert.match(analytics, /viewBox="0 0 140 140" className="donut"/);
  assert.doesNotMatch(analytics, /preserveAspectRatio="none"/);
  for (const size of ["172px", "118px", "104px"]) {
    assert.match(css, new RegExp(`\\.donut \\{[^}]*width: ${size}; height: ${size}`));
  }
  // Tutorial: tanpa preserveAspectRatio="none", height:auto menjaga
  // rasio viewBox 256x92 sehingga circle tidak teregang.
  assert.doesNotMatch(tutorial, /preserveAspectRatio="none"/);
  assert.match(css, /\.tutorial-svg\{width:100%;height:auto/);
});

test("backtest & /ctrl tidak punya grafik SVG non-uniform", () => {
  for (const path of [
    "src/web/components/BacktestCard.tsx",
    "src/web/pages/Backtest.tsx",
    "src/web/pages/Control.tsx",
  ]) {
    const src = readFileSync(path, "utf8");
    assert.doesNotMatch(src, /preserveAspectRatio="none"/, path);
    assert.doesNotMatch(src, /<(circle|ellipse)[\s>]/, path);
  }
});
