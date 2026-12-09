/**
 * Legenda SMA/RSI/Mom di luar area plot (tidak tabrakan garis),
 * kontrol zoom vertikal di kiri grafik + mode garis/candlestick
 * dari OHLC nyata, pilihan tersimpan per akun+bot.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const chart = readFileSync(join(root, "src/web/components/BotActionChart.tsx"), "utf8");
const css = readFileSync(join(root, "src/web/styles.css"), "utf8");

describe("legenda indikator + kontrol kiri + candlestick", () => {
  it("legenda SMA5/SMA20/RSI/Mom baris di bawah plot, bukan teks di dalam SVG", () => {
    assert.doesNotMatch(chart, /chart-indicator-legend/);
    assert.match(chart, /className="chart-indicator-row"/);
    assert.match(chart, /legend-sma-fast/);
    assert.match(chart, /legend-sma-slow/);
    assert.match(chart, /RSI \{indicators\.rsi/);
    // Baris legenda sesudah penutup plot, sebelum kaki grafik.
    assert.ok(chart.indexOf("chart-indicator-row") > chart.indexOf("</svg>"));
  });

  it("kontrol tetap kiri grafik, urutan vertikal, tidak bisa digeser", () => {
    assert.match(css, /\.chart-zoom-controls \{[^}]*left: 2px; top: 50%/);
    assert.match(css, /\.chart-zoom-controls \{[^}]*flex-direction: column/);
    assert.doesNotMatch(chart, /tuyul:zoom-controls/);
    assert.doesNotMatch(chart, /GripIcon|chart-zoom-grip/);
    // Urutan vertikal: zoom masuk, level, zoom keluar, reset, mode.
    const order = ["Zoom masuk", "chart-zoom-level", "Zoom keluar", "Reset zoom", "Mode grafik garis", "Mode grafik candlestick"]
      .map((t) => chart.indexOf(t));
    assert.ok(order.every((v, i) => v >= 0 && (i === 0 || v > order[i - 1])));
  });

  it("mode candlestick dari OHLC kline nyata, tersimpan per akun+bot", () => {
    assert.match(chart, /tuyul:chart-mode:\$\{accountName\}:\$\{botId\}/);
    assert.match(chart, /localStorage\.setItem\(chartModeKey, mode\)/);
    assert.match(chart, /visibleCandles\.map\(\(c\) =>/);
    assert.match(chart, /y\(c\.high\)/);
    assert.match(chart, /y\(c\.low\)/);
    assert.match(chart, /c\.close >= c\.open/);
    assert.match(chart, /saveChartMode\("candle"\)/);
    assert.match(chart, /saveChartMode\("line"\)/);
  });
});
