/**
 * Rekomendasi cerdas berbasis indikator: aturan deterministik dari
 * tren/volatilitas/RSI/momentum, bukan model AI eksternal, bukan
 * janji profit. Risiko tidak pernah "tinggi".
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { recommendStrategy, type MarketIndicators } from "../src/shared/strategy";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bots = readFileSync(join(root, "src/web/pages/Bots.tsx"), "utf8");
const server = readFileSync(join(root, "src/server/index.ts"), "utf8");

const ind = (patch: Partial<MarketIndicators>): MarketIndicators => ({
  smaFast: 100,
  smaSlow: 100,
  rsi: 50,
  momentumPct: 0,
  volatilityPct: 0.05,
  trend: "sideways",
  ...patch,
});

describe("rekomendasi strategi berbasis indikator", () => {
  it("tren kuat + RSI sehat -> scalping, modal porsi saldo", () => {
    const rec = recommendStrategy(
      ind({ trend: "naik", momentumPct: 0.45, rsi: 58, volatilityPct: 0.05 }),
      10_000_000,
    );
    assert.equal(rec.strategy, "scalping");
    assert.equal(rec.risk, "sedang");
    assert.equal(rec.capitalIdr, 1_000_000);
    assert.ok(rec.reasons.length >= 2);
  });

  it("sideways -> grid; sangat volatil / RSI jenuh -> DCA rendah", () => {
    assert.equal(recommendStrategy(ind({}), 10_000_000).strategy, "grid");
    const wild = recommendStrategy(ind({ volatilityPct: 0.3, trend: "naik", momentumPct: 1 }), 10_000_000);
    assert.equal(wild.strategy, "dca");
    assert.equal(wild.risk, "rendah");
    assert.equal(wild.capitalIdr, 300_000);
    assert.equal(recommendStrategy(ind({ rsi: 80, trend: "naik", momentumPct: 0.5 }), 10_000_000).strategy, "dca");
    assert.equal(recommendStrategy(ind({ rsi: 20, trend: "turun", momentumPct: -0.5 }), 10_000_000).strategy, "dca");
  });

  it("endpoint memakai klines testnet nyata + indikator", () => {
    assert.match(server, /path === '\/api\/strategy-recommendation'/);
    assert.match(server, /getKlines\(pair, '1m', 60\)/);
    assert.match(server, /computeIndicators\(closes\)/); // close candle 1m tertutup saja
    assert.match(server, /recommendStrategy\(indicators, \(await paperEquity\(account\.id\)\)\.balanceIdr, \{/); // basis ekuitas MTM
  });

  it("modal menampilkan rekomendasi jujur + tombol pakai", () => {
    assert.match(bots, /Rekomendasi cerdas berbasis indikator/);
    assert.match(bots, /bukan janji profit/);
    assert.doesNotMatch(bots, /Rekomendasi AI|AI merekomendasikan/);
    assert.match(bots, /Pakai rekomendasi/);
    assert.match(bots, /setStrategy\(rec\.strategy\)/);
    assert.match(bots, /setRisk\(rec\.risk\)/);
    assert.match(bots, /setCapital\(rec\.capitalIdr\)/);
    assert.match(bots, /strategy-recommendation\?pair=/);
  });
});
