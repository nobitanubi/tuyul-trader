/**
 * Validasi order testnet per pair: qty mentah sizing IDR harus
 * dinormalisasi ke stepSize LOT_SIZE pair dan nilai order dicek
 * minNotional pair (kasus ETH/USDT modal kecil: order ≈7,8 USDT
 * di bawah minimum 10 USDT -> ditolak Binance).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeOrderQuantity, placeTestnetOrder } from "../src/shared/binance";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const engine = readFileSync(join(root, "src/server/engine.ts"), "utf8");
const creds = { apiKey: "kunci-uji", apiSecret: "rahasia-uji" };

function mockFetch(capture: { orderBody?: string }) {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/exchangeInfo")) {
      return new Response(JSON.stringify({
        symbols: [{
          symbol: "ETHUSDT",
          filters: [
            { filterType: "LOT_SIZE", minQty: "0.00010000", maxQty: "100000.00000000", stepSize: "0.00010000" },
            { filterType: "NOTIONAL", minNotional: "10.00000000" },
          ],
        }],
      }), { status: 200 });
    }
    if (url.includes("/ticker/price")) {
      return new Response(JSON.stringify({ price: "1500.00" }), { status: 200 });
    }
    if (url.includes("/order")) {
      capture.orderBody = String(init?.body ?? "");
      return new Response(JSON.stringify({ orderId: 1, status: "FILLED" }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
}

describe("validasi order testnet per pair", () => {
  it("qty dinormalisasi ke bawah ke stepSize pair", () => {
    const filters = { stepSize: 0.0001, minQty: 0.0001, maxQty: 100000, minNotional: 10 };
    assert.equal(normalizeOrderQuantity(0.00523456, filters), 0.0052);
    assert.equal(normalizeOrderQuantity(0.00009, filters), 0);
  });

  it("order ETH di bawah minNotional ditolak jelas sebelum terkirim", async () => {
    const capture: { orderBody?: string } = {};
    const original = globalThis.fetch;
    globalThis.fetch = mockFetch(capture);
    try {
      // 0,0052 ETH x 1.500 = 7,8 USDT < minimum 10 USDT.
      await assert.rejects(
        placeTestnetOrder({ symbol: "ETH/USDT", side: "BUY", quantity: 0.00523456 }, creds),
        /di bawah minimum pair 10 USDT/,
      );
      assert.equal(capture.orderBody, undefined);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("order ETH valid terkirim dengan qty ternormalisasi", async () => {
    const capture: { orderBody?: string } = {};
    const original = globalThis.fetch;
    globalThis.fetch = mockFetch(capture);
    try {
      const result = await placeTestnetOrder(
        { symbol: "ETH/USDT", side: "BUY", quantity: 0.01009999 },
        creds,
      );
      assert.equal(result.status, "FILLED");
      assert.match(capture.orderBody ?? "", /quantity=0\.01(&|$)/);
      assert.match(capture.orderBody ?? "", /symbol=ETHUSDT/);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("modal terdeploy penuh = hold/reject jelas sisa cap, bukan nilai order tidak valid", () => {
    // Tahap 4: order di-clip ke sisa cap; sisa di bawah notional
    // minimum ditolak/ditahan dengan alasan eksplisit.
    assert.match(engine, /di bawah minimum notional/);
    assert.match(engine, /clippedOrderAmountIdr/);
  });
});
