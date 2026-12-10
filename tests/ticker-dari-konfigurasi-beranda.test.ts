/** Ticker tambah bot dari konfigurasi aset beranda, bukan daftar hardcoded. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { POPULAR_ASSETS, assetConfigStorageKey, pairsFromAssetConfig } from "../src/web/asset-config";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => readFileSync(join(root, rel), "utf8");

describe("ticker tambah bot dari konfigurasi beranda", () => {
  it("aset pilihan beranda menjadi pair ASET/USDT sesuai urutan pilihan", () => {
    assert.deepEqual(pairsFromAssetConfig(["ETH", "SOL", "DOGE"]), [
      "ETH/USDT",
      "SOL/USDT",
      "DOGE/USDT",
    ]);
    // Aset di luar daftar lama pun ikut, mis. ADA/TRX/LINK dan aset lain.
    assert.deepEqual(pairsFromAssetConfig(["ADA", "PEPE"]), ["ADA/USDT", "PEPE/USDT"]);
  });

  it("USDT dilewati (kuotasi), duplikat dan nilai aneh dibersihkan", () => {
    assert.deepEqual(pairsFromAssetConfig(["USDT", "btc", "BTC", " ", "BTC/USDT"]), [
      "BTC/USDT",
    ]);
  });

  it("belum ada pilihan / kosong / hanya USDT -> default populer", () => {
    const expected = POPULAR_ASSETS.filter((a) => a !== "USDT").map((a) => `${a}/USDT`);
    assert.deepEqual(pairsFromAssetConfig(null), expected);
    assert.deepEqual(pairsFromAssetConfig([]), expected);
    assert.deepEqual(pairsFromAssetConfig(["USDT"]), expected);
  });

  it("kunci konfigurasi sama dengan modal Pilih Aset beranda, per akun", () => {
    assert.equal(assetConfigStorageKey("nobi"), "tuyul:testnet-assets:nobi");
    const dash = read("src/web/pages/Dashboard.tsx");
    assert.match(dash, /from "\.\.\/asset-config"/);
    assert.match(dash, /assetConfigStorageKey\(accountKey\)/);
    assert.match(dash, /readSelectedAssets\(accountKey\)/);
  });

  it("form tambah bot membaca konfigurasi, tanpa daftar pair hardcoded", () => {
    const bots = read("src/web/pages/Bots.tsx");
    assert.doesNotMatch(bots, /const PAIRS =/);
    assert.match(bots, /pairsFromAssetConfig\(readSelectedAssets\(accountKey\)\)/);
    assert.match(bots, /\{pairs\.map\(\(p\) => \(/);
    // Dibaca ulang tiap modal dibuka.
    assert.match(bots, /const openCreateForm = \(\) => \{\s*\n\s*const nextPairs = pairsFromAssetConfig/);
    const app = read("src/web/App.tsx");
    assert.match(app, /<Bots\s+accountKey=\{username\}/);
  });
});
