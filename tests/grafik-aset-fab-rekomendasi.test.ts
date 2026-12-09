/**
 * Bukti grafik tiap aset memakai data pair-nya sendiri (bukan
 * cache/simbol tertukar), rekomendasi menyebut konteks aset itu,
 * FAB plus saja, dan tinggi plot simetris dengan kolom kontrol.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getKlines, getPrice } from "../src/shared/binance";
import { computeIndicators, recommendStrategy } from "../src/shared/strategy";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const chart = readFileSync(join(root, "src/web/components/BotActionChart.tsx"), "utf8");
const bots = readFileSync(join(root, "src/web/pages/Bots.tsx"), "utf8");
const css = readFileSync(join(root, "src/web/styles.css"), "utf8");
const server = readFileSync(join(root, "src/server/index.ts"), "utf8");

describe("grafik per aset tidak tertukar", () => {
  it("klines + harga dua pair berbeda dari fetch per simbol, cache terpisah", async () => {
    const requested: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      requested.push(url);
      const symbol = new URL(url).searchParams.get("symbol");
      const base = symbol === "BTCUSDT" ? 100_000 : 3_000;
      if (url.includes("/klines")) {
        const rows = Array.from({ length: 60 }, (_, i) => {
          const close = base * (1 + (symbol === "BTCUSDT" ? i : -i) * 0.0001);
          return [1_700_000_000_000 + i * 60_000, String(close), String(close), String(close), String(close)];
        });
        return new Response(JSON.stringify(rows), { status: 200 });
      }
      return new Response(JSON.stringify({ price: String(base) }), { status: 200 });
    }) as typeof fetch;
    try {
      const [btc, eth, btcPrice, ethPrice] = await Promise.all([
        getKlines("BTC/USDT", "1m", 60),
        getKlines("ETH/USDT", "1m", 60),
        getPrice("BTC/USDT"),
        getPrice("ETH/USDT"),
      ]);
      assert.equal(btc.candles.length, 60);
      assert.equal(eth.candles.length, 60);
      assert.ok(btc.candles[0].close > 90_000);
      assert.ok(eth.candles[0].close < 4_000);
      assert.notDeepEqual(
        btc.candles.map((c) => c.close),
        eth.candles.map((c) => c.close),
      );
      assert.equal(btcPrice.price, 100_000);
      assert.equal(ethPrice.price, 3_000);
      assert.ok(requested.some((u) => u.includes("symbol=BTCUSDT")));
      assert.ok(requested.some((u) => u.includes("symbol=ETHUSDT")));
      // Panggilan kedua BTC dari cache simbolnya sendiri, bukan ETH.
      const again = await getKlines("BTC/USDT", "1m", 60);
      assert.ok(again.candles[0].close > 90_000);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("endpoint grafik memakai pair bot itu dan komponen di-key per pair", () => {
    assert.match(server, /getPrice\(bot\.pair\)/);
    assert.match(server, /getKlines\(bot\.pair, '1m', 60\)/);
    assert.match(bots, /key=\{`\$\{bot\.id\}-\$\{bot\.pair\}`\}/);
    // Domain Y minimum 0,25% harga: gerakan kecil tidak diregangkan
    // sepenuh tinggi sehingga semua grafik terlihat sama.
    assert.match(chart, /Math\.abs\(pMid\) \* 0\.0025/);
  });
});

describe("rekomendasi sesuai konteks aset realtime", () => {
  it("dua aset kondisi berbeda -> alasan menyebut pair/harga masing-masing", () => {
    const rising = Array.from({ length: 60 }, (_, i) => 100_000 * (1 + i * 0.0004));
    const fallingWild = Array.from({ length: 60 }, (_, i) => 3_000 * (1 + (i % 2 ? 0.004 : -0.004) - i * 0.0002));
    const indBtc = computeIndicators(rising)!;
    const indEth = computeIndicators(fallingWild)!;
    const recBtc = recommendStrategy(indBtc, 10_000_000, {
      pair: "BTC/USDT", price: rising[59], changePct: 2.36, candleCount: 60,
    });
    const recEth = recommendStrategy(indEth, 10_000_000, {
      pair: "ETH/USDT", price: fallingWild[59], changePct: -1.2, candleCount: 60,
    });
    assert.match(recBtc.reasons[0], /BTC\/USDT kini 102\.360/);
    assert.match(recEth.reasons[0], /ETH\/USDT kini 2\.9/);
    assert.match(recBtc.reasons[1], /SMA5/);
    assert.notDeepEqual(recBtc.reasons, recEth.reasons);
  });

  it("server menghitung perubahan + konteks dari candle pair terpilih", () => {
    assert.match(server, /getKlines\(pair, '1m', 60\)/);
    assert.match(server, /candleCount: closes\.length/);
    assert.match(server, /changePct,/);
  });
});

describe("FAB plus saja + tinggi grafik simetris", () => {
  it("FAB hanya ikon plus bulat 1:1", () => {
    assert.match(bots, /<PlusIcon className="fab-plus-icon" \/>/);
    assert.doesNotMatch(bots, /fab-robot-icon|fab-plus-badge/);
    assert.match(css, /\.fab-create-bot \{[^}]*width: 64px;[^}]*height: 64px;[^}]*aspect-ratio: 1 \/ 1;[^}]*border-radius: 50%;/);
  });

  it("mobile: tinggi plot = tinggi kolom kontrol zoom/mode", () => {
    assert.match(css, /--chart-controls-h: 163px;/);
    assert.match(css, /@media \(max-width: 640px\) \{[^}]*\.bot-chart:not\(\.bot-chart-mini\) \.bot-chart-plot \{ height: var\(--chart-controls-h\); \}/);
    assert.match(css, /\.bot-chart:not\(\.bot-chart-mini\) \.chart-zoom-controls \{ top: 0; transform: none; height: var\(--chart-controls-h\);/);
    assert.match(chart, /preserveAspectRatio=\{mini \? undefined : "none"\}/);
  });
});
