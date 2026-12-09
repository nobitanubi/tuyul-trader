/** Konversi saldo aset beranda + modal Pilih Aset: Rp/$ dari harga pair/USDT testnet x kurs USD/IDR. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { enrichBalancesWithConversion } from "../src/shared/binance";
import { convertedBalanceText, usd } from "../src/web/format";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => readFileSync(join(root, rel), "utf8");

describe("konversi saldo aset", () => {
  it("harga pair/USDT x total, Rp memakai kurs USD/IDR", () => {
    const prices = new Map([["BTCUSDT", 100_000], ["ETHUSDT", 3_000]]);
    const [btc, eth, usdt] = enrichBalancesWithConversion(
      [
        { asset: "BTC", free: 1, locked: 0, total: 1 },
        { asset: "ETH", free: 2, locked: 0, total: 2 },
        { asset: "USDT", free: 500, locked: 0, total: 500 },
      ],
      prices,
      16_000,
    );
    assert.equal(btc.priceUsdt, 100_000);
    assert.equal(btc.valueUsd, 100_000);
    assert.equal(btc.valueIdr, 1_600_000_000);
    assert.equal(eth.valueUsd, 6_000);
    assert.equal(eth.valueIdr, 96_000_000);
    // USDT adalah mata uang kuotasi: nilainya sendiri.
    assert.equal(usdt.priceUsdt, 1);
    assert.equal(usdt.valueIdr, 8_000_000);
  });

  it("harga tidak tersedia = null jujur, kurs tidak tersedia = Rp null tapi $ ada", () => {
    const prices = new Map([["BTCUSDT", 100_000]]);
    const [tanpaHarga, tanpaKurs] = enrichBalancesWithConversion(
      [
        { asset: "XYZ", free: 10, locked: 0, total: 10 },
        { asset: "BTC", free: 1, locked: 0, total: 1 },
      ],
      prices,
      null,
    );
    assert.equal(tanpaHarga.priceUsdt, null);
    assert.equal(tanpaHarga.valueUsd, null);
    assert.equal(tanpaHarga.valueIdr, null);
    assert.equal(tanpaKurs.valueUsd, 100_000);
    assert.equal(tanpaKurs.valueIdr, null);
    assert.equal(convertedBalanceText(tanpaHarga, "usd"), "—");
    assert.equal(convertedBalanceText(tanpaKurs, "idr"), "—");
  });

  it("format $ pemisah ribuan Indonesia, Rp dari helper yang sama", () => {
    assert.equal(usd(50_729.12), "$50.729,12");
    assert.equal(usd(0.1234), "$0,1234");
    assert.equal(convertedBalanceText({ valueUsd: 1_500, valueIdr: 24_000_000 }, "usd"), "$1.500,00");
    assert.match(convertedBalanceText({ valueUsd: 1_500, valueIdr: 24_000_000 }, "idr"), /24\.000\.000/);
  });

  it("server mengambil harga semua pair sekali + kurs yang sudah ada", () => {
    const binance = read("src/shared/binance.ts");
    assert.match(binance, /ticker\/price`/);
    assert.match(binance, /getAllTestnetPrices/);
    const server = read("src/server/index.ts");
    assert.match(server, /getAllTestnetPrices\(\), getUsdIdrRate\(\)/);
    assert.match(server, /enrichBalancesWithConversion\(result\.balances, prices, usdIdrRate\)/);
  });

  it("beranda: saldo di bawah nama, konversi kanan, toggle Rp/$ di atas tabel", () => {
    const dash = read("src/web/pages/Dashboard.tsx");
    const css = read("src/web/styles.css");
    assert.match(dash, /conversionCurrency/);
    assert.match(dash, /Filter konversi saldo aset/);
    assert.match(dash, />\s*Rp\s*</);
    assert.match(dash, />\s*\$\s*</);
    // Toggle dirender di daftar beranda dan modal Pilih Aset.
    assert.equal(dash.match(/\{renderConversionToggle\(\)\}/g)?.length, 2);
    // Nama aset lalu jumlah saldo di bawahnya dalam satu kolom info.
    assert.match(
      dash,
      /balance-asset-info">\s*<span className="balance-asset">\{b\.asset\}<\/span>\s*<span className=\{`balance-amount/,
    );
    assert.match(dash, /balance-converted/);
    assert.match(
      dash,
      /asset-picker-info">\s*<span className="balance-asset">\{b\.asset\}<\/span>\s*<span className=\{`small asset-picker-amount/,
    );
    assert.match(dash, /asset-picker-converted/);
    assert.match(css, /\.balance-converted \{[^}]*text-align: right/s);
    assert.match(css, /\.asset-picker-converted \{[^}]*text-align: right/s);
    assert.match(css, /\.balance-asset-info \{[^}]*flex-direction: column/s);
    // Catatan jujur bila harga/kurs tidak tersedia.
    assert.match(dash, /harga pair\/USDT testnet aset itu tidak tersedia/);
  });
});
