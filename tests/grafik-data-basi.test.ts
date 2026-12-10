import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildChartSeries, mergeLivePoint } from "../src/web/chart-series";
import { getKlines } from "../src/shared/binance";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const chart = readFileSync(join(root, "src/web/components/BotActionChart.tsx"), "utf8");
const minute = 60_000;
const now = Date.UTC(2026, 11, 10, 0, 50, 30);

describe("grafik bot tidak membeku pada klines awal", () => {
  it("frontend memuat ulang klines penuh tiap 60 detik dan saat kembali terlihat", () => {
    assert.match(chart, /const FULL_REFRESH_MS = 60_000;/);
    assert.match(chart, /lastFullLoadRef/);
    assert.match(chart, /void load\(Date\.now\(\) - lastFullLoadRef\.current < FULL_REFRESH_MS\)/);
  });

  it("seri hanya 60 menit terakhir dan titik live satu per menit", () => {
    const candles = Array.from({ length: 90 }, (_, i) => ({
      ts: new Date(now - (89 - i) * minute).toISOString(),
      close: 100 + i,
    }));
    let live = mergeLivePoint([], { ts: new Date(now - 10_000).toISOString(), price: 200 });
    live = mergeLivePoint(live, { ts: new Date(now).toISOString(), price: 201 });
    assert.equal(live.length, 1);
    assert.equal(live[0].price, 201);
    const series = buildChartSeries(candles, live, now);
    assert.ok(series.length <= 61);
    assert.ok(new Date(series[0].ts).getTime() >= now - 60 * minute);
    assert.equal(series[series.length - 1].price, 201);
  });

  it("pola kemarin dibuang, bukan ditampilkan lagi", () => {
    const yesterday = Array.from({ length: 60 }, (_, i) => ({
      ts: new Date(now - 86_400_000 + i * minute).toISOString(),
      close: 100 - i,
    }));
    assert.deepEqual(buildChartSeries(yesterday, [], now), []);
  });

  it("server menolak klines non-historis yang candle terakhirnya basi", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify([
      [now - 86_400_000, "100", "101", "99", "100"],
    ]), { status: 200 })) as typeof fetch;
    try {
      const result = await getKlines("DOGE/USDT", "1m", 60, now);
      assert.equal(result.source, "unavailable");
      assert.deepEqual(result.candles, []);
      assert.match(result.error?.message ?? "", /jaringan|timeout|geo-block|basi/i);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
