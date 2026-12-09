/** Aset dipakai transaksi (bot aktif/posisi terbuka) tidak bisa disembunyikan. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  clearCategorySelection,
  lockedAssetReasons,
  withLockedAssets,
} from "../src/web/asset-config";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => readFileSync(join(root, rel), "utf8");

describe("aset terkunci transaksi", () => {
  it("bot aktif dan posisi terbuka mengunci aset dasar pair-nya", () => {
    const reasons = lockedAssetReasons([
      { pair: "BTC/USDT", status: "aktif", emergencyStopped: false, positionDirection: null },
      { pair: "ETH/USDT", status: "jeda", emergencyStopped: false, positionDirection: "long" },
      { pair: "SOL/USDT", status: "jeda", emergencyStopped: false, positionDirection: "short" },
    ]);
    assert.equal(reasons.BTC, "Dipakai transaksi · bot aktif");
    assert.equal(reasons.ETH, "Dipakai transaksi · posisi terbuka");
    assert.equal(reasons.SOL, "Dipakai transaksi · posisi terbuka");
    assert.equal(reasons.USDT, undefined);
  });

  it("bot jeda/stop darurat tanpa posisi tidak mengunci", () => {
    const reasons = lockedAssetReasons([
      { pair: "BTC/USDT", status: "jeda", emergencyStopped: false, positionDirection: null },
      { pair: "ETH/USDT", status: "aktif", emergencyStopped: true, positionDirection: null },
    ]);
    assert.deepEqual(reasons, {});
  });

  it("posisi terbuka menang atas alasan bot aktif untuk aset sama", () => {
    const reasons = lockedAssetReasons([
      { pair: "BTC/USDT", status: "aktif", positionDirection: "long" },
      { pair: "BTC/USDT", status: "aktif", positionDirection: null },
    ]);
    assert.equal(reasons.BTC, "Dipakai transaksi · posisi terbuka");
  });

  it("pilihan tersimpan yang mengecualikan aset terkunci tetap menampilkannya", () => {
    assert.deepEqual(withLockedAssets(["ETH"], ["BTC"]), ["ETH", "BTC"]);
    assert.deepEqual(withLockedAssets(["BTC", "ETH"], ["BTC"]), ["BTC", "ETH"]);
  });

  it("Batal semua kategori tidak menyembunyikan aset terkunci", () => {
    // Kategori Populer dibatalkan semua: BTC terkunci tetap, ETH lepas,
    // pilihan kategori lain (AAVE) tetap.
    assert.deepEqual(
      clearCategorySelection(["BTC", "ETH", "AAVE"], ["BTC", "ETH", "BNB"], ["BTC"]),
      ["BTC", "AAVE"],
    );
  });

  it("modal: hanya centang abu-abu tanpa label, diklik toast status, tetap terkunci", () => {
    const dash = read("src/web/pages/Dashboard.tsx");
    assert.match(dash, /lockedAssetReasons\(bots\)/);
    assert.match(dash, /bots=\{data\.bots\}/);
    // Ikon centang abu-abu saja, bukan checkbox dan tanpa label keterangan.
    assert.match(dash, /asset-picker-locked-check/);
    assert.match(dash, /<CheckIcon \/>/);
    assert.doesNotMatch(dash, /asset-picker-locked-reason/);
    assert.doesNotMatch(dash, /disabled=\{Boolean\(lockedReason\)\}/);
    // Klik centang -> toast status dipakai transaksi, tidak bisa disembunyikan.
    assert.match(dash, /setLockedToast\(/);
    assert.match(dash, /tidak bisa disembunyikan/);
    assert.match(dash, /<Toast message=\{lockedToast\}/);
    assert.match(dash, /if \(lockedSet\.has\(asset\)\) return;/);
    assert.match(dash, /clearCategorySelection\(checkedAssets, assets, lockedAssets\)/);
    const css = read("src/web/styles.css");
    assert.match(css, /\.asset-picker-locked-check \{/);
    assert.match(css, /color: #9ca3af/);
    assert.doesNotMatch(css, /asset-picker-locked-reason/);
  });

  it("daftar beranda tetap menampilkan aset terkunci", () => {
    const dash = read("src/web/pages/Dashboard.tsx");
    assert.match(dash, /selectedAssets\.includes\(b\.asset\) \|\| lockedSet\.has\(b\.asset\)/);
    // Didahulukan agar tidak terpotong batas 8 baris.
    assert.match(dash, /prioritizedBalances/);
    assert.match(dash, /Math\.max\(8, lockedAssets\.length\)/);
    const css = read("src/web/styles.css");
    assert.match(css, /\.asset-picker-row-locked \{/);
  });
});
