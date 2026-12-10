import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  assertMainnetDataUrl, clearMarketDataCacheForTest, getMainnetHistoricalKlines,
  getMainnetPrice, marketDataSource,
} from "../src/shared/market-data.js";

const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("mainnet GET publik tanpa API key/signature", async () => {
  clearMarketDataCacheForTest();
  let seenUrl = ""; let seenInit: RequestInit | undefined;
  const out = await getMainnetPrice("btc/usdt", { fetchFn: async (url, init) => {
    seenUrl = String(url); seenInit = init; return jsonRes({ symbol: "BTCUSDT", price: "100.5" });
  }});
  assert.equal(out.price, 100.5); assert.equal(out.source, "binance-mainnet");
  assert.match(seenUrl, /^https:\/\/data-api\.binance\.vision\/api\/v3\/ticker\/price\?symbol=BTCUSDT$/);
  assert.equal(seenInit?.method, "GET");
  assert.doesNotMatch(JSON.stringify(seenInit?.headers), /X-MBX-APIKEY|signature/i);
  assert.doesNotMatch(seenUrl, /signature|timestamp/);
  const src = readFileSync(new URL("../src/shared/market-data.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /credentials|apiSecret|BINANCE_TESTNET_API|placeTestnetOrder/);
});

test("allowlist host/path mainnet ketat", () => {
  assert.ok(assertMainnetDataUrl("https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT"));
  for (const bad of [
    "https://api.binance.com/api/v3/klines", "https://data-api.binance.vision/api/v3/order",
    "https://data-api.binance.vision/api/v3/account", "http://data-api.binance.vision/api/v3/klines",
    "https://data-api.binance.vision/api/v3/klines?signature=x",
  ]) assert.throws(() => assertMainnetDataUrl(bad), /ditolak|bertanda tangan/);
});

test("mainnet gagal = unavailable jujur tanpa angka palsu", async () => {
  const out = await getMainnetPrice("ETH/USDT", { fetchFn: async () => jsonRes({ msg: "restricted" }, 451) });
  assert.equal(out.price, null); assert.equal(out.source, "unavailable"); assert.match(out.reason ?? "", /geo-block/);
});

test("paginasi historis berhenti saat batch tak menambah candle", async () => {
  const row = [1700000000000, "100", "101", "99", "100.5"];
  let calls = 0;
  const out = await getMainnetHistoricalKlines("BTC/USDT", "15m", 2000, {
    fetchFn: async () => { calls += 1; return jsonRes(Array.from({ length: 1000 }, () => row)); },
  });
  assert.equal(calls, 2); assert.equal(out.candles.length, 1);
});

test("default MARKET_DATA_SOURCE testnet", () => {
  assert.equal(marketDataSource({}), "testnet");
  assert.equal(marketDataSource({ MARKET_DATA_SOURCE: "mainnet" }), "mainnet");
  assert.equal(marketDataSource({ MARKET_DATA_SOURCE: "aneh" }), "testnet");
});
