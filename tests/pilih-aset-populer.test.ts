/** Modal Pilih Aset: kategori Populer 10 aset di atas, Lainnya di bawah garis pemisah. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => readFileSync(join(root, rel), "utf8");

describe("modal Pilih Aset kategori Populer/Lainnya", () => {
  const dash = read("src/web/pages/Dashboard.tsx");
  const assetConfig = read("src/web/asset-config.ts");
  const css = read("src/web/styles.css");

  it("10 aset populer urutan tetap, hanya yang ada di saldo", () => {
    assert.match(
      assetConfig,
      /POPULAR_ASSETS = \["BTC", "ETH", "BNB", "SOL", "XRP", "ADA", "DOGE", "TRX", "LINK", "USDT"\]/,
    );
    assert.match(dash, /import \{ POPULAR_ASSETS,/);
    assert.match(dash, /POPULAR_ASSETS\s*\n?\s*\.map\(\(asset\) => balances\.find/);
    assert.match(dash, /!POPULAR_ASSETS\.includes\(b\.asset\)/);
  });

  it("Populer di atas, garis pemisah, lalu Lainnya", () => {
    const populer = dash.indexOf('renderCategoryHead("Populer", popularBalances)');
    const divider = dash.indexOf('className="asset-picker-divider"');
    const lainnya = dash.indexOf('renderCategoryHead("Lainnya", otherBalances)');
    assert.ok(populer > -1 && divider > populer && lainnya > divider);
    assert.match(css, /\.asset-picker-divider \{[^}]*border-top:/s);
    assert.match(css, /\.asset-picker-category \{/);
  });

  it('opsi "Pilih semua"/"Batal semua" di samping tiap kategori, bukan global', () => {
    assert.match(dash, /Pilih semua/);
    assert.match(dash, /Batal semua/);
    assert.doesNotMatch(dash, /Tampilkan semua|Sembunyikan semua/);
    assert.doesNotMatch(dash, />\s*Default\s*</);
    // Tidak ada lagi aksi global di luar kategori.
    assert.doesNotMatch(dash, /asset-modal-actions/);
    assert.doesNotMatch(dash, /setSelectedAssets\(balances\.map\(\(b\) => b\.asset\)\)/);
    assert.doesNotMatch(dash, /setSelectedAssets\(\[\]\)/);
    // Tombol berada di header kategori, per kategori sendiri.
    assert.match(dash, /asset-picker-category-head/);
    assert.match(dash, /selectCategory\(categoryBalances\.map\(\(b\) => b\.asset\)\)/);
    assert.match(dash, /clearCategory\(categoryBalances\.map\(\(b\) => b\.asset\)\)/);
    assert.match(dash, /function selectCategory/);
    assert.match(dash, /function clearCategory/);
    assert.match(css, /\.asset-picker-category-head \{/);
  });

  it("cari, centang, dan simpan per akun tetap", () => {
    assert.match(dash, /assetSearch/);
    assert.match(dash, /<CustomCheckbox/);
    assert.match(assetConfig, /tuyul:testnet-assets:\$\{accountKey\}/);
    assert.match(dash, /assetConfigStorageKey\(accountKey\)/);
    assert.match(dash, /window\.localStorage\.setItem\(storageKey/);
  });
});
