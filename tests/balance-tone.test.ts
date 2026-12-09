/** Warna saldo aset: plus hijau, minus merah, nol netral, di semua tempat tampil. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { balanceToneClass, balanceVsCapitalToneClass } from "../src/web/format";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => readFileSync(join(root, rel), "utf8");

describe("warna saldo aset", () => {
  it("plus hijau (pos), minus merah (neg), nol netral", () => {
    assert.equal(balanceToneClass(1), "pos");
    assert.equal(balanceToneClass(0.0001), "pos");
    assert.equal(balanceToneClass(-1), "neg");
    assert.equal(balanceToneClass(0), "balance-zero");
  });

  it("Saldo Realtime bot dibandingkan ke modal: di bawah merah, di atas hijau, sama netral", () => {
    assert.equal(balanceVsCapitalToneClass(900_000, 1_000_000), "neg");
    assert.equal(balanceVsCapitalToneClass(1_100_000, 1_000_000), "pos");
    assert.equal(balanceVsCapitalToneClass(1_000_000, 1_000_000), "balance-zero");
  });

  it("dipakai di saldo aset Dashboard, modal Pilih Aset, Bebas/Terkunci, ekuitas, Profil, Saldo Realtime bot", () => {
    const dash = read("src/web/pages/Dashboard.tsx");
    assert.match(dash, /balance-amount \$\{balanceToneClass\(b\.total\)\}/);
    assert.match(dash, /asset-picker-amount \$\{balanceToneClass\(b\.total\)\}/);
    assert.match(dash, /balanceToneClass\(b\.free\)/);
    assert.match(dash, /balanceToneClass\(b\.locked\)/);
    assert.match(dash, /hero-balance \$\{balanceToneClass\(data\.user\.balanceIdr\)\}/);
    assert.match(read("src/web/pages/Profile.tsx"), /profile-balance \$\{balanceToneClass\(data\.balanceIdr\)\}/);
    assert.match(read("src/web/components/ui.tsx"), /balanceVsCapitalToneClass\(bot\.balanceRealtimeIdr[^)]*, bot\.capitalIdr\)/);
    // Saldo Profil tidak lagi dipaksa mint (minus harus bisa merah).
    assert.doesNotMatch(read("src/web/styles.css"), /\.profile-balance \{ color: var\(--mint\)/);
  });
});
