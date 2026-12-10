import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const profile = readFileSync(new URL("../src/web/pages/Profile.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/web/styles.css", import.meta.url), "utf8");

test("kartu API key: narasi ringkas dan peringatan keamanan tetap ada", () => {
  assert.match(profile, /Terhubung ke Binance Testnet • saldo testnet tampil di Dashboard/);
  assert.match(profile, /Gunakan hanya key testnet dari testnet\.binance\.vision — jangan key Live/);
  assert.match(profile, /Key tersimpan terenkripsi di server, bukan di browser/);
  assert.match(profile, /Secret tidak ditampilkan lagi/);
});

test("kartu API key: hapus ikon 1:1 di kiri, tes dan simpan sama besar sebaris", () => {
  const actions = profile.match(/<div className="exchange-key-actions">([\s\S]*?)<\/div>\s*<\/form>/)?.[1] ?? "";
  assert.ok(actions.indexOf('aria-label="Hapus key"') < actions.indexOf("Tes koneksi"));
  assert.ok(actions.indexOf("Tes koneksi") < actions.indexOf("Simpan key"));
  assert.match(actions, /<TrashIcon \/>/);
  assert.doesNotMatch(actions, />\s*Hapus key\s*</);
  assert.match(css, /\.exchange-key-actions\{display:grid;grid-template-columns:44px minmax\(0,1fr\) minmax\(0,1fr\)/);
  assert.match(css, /\.exchange-key-delete\{width:44px;height:44px;min-height:44px;aspect-ratio:1\/1/);
});
