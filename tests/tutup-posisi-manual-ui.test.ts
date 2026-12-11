/**
 * Tutup posisi manual di Atur & Detail harus terbaca sebagai aksi:
 * subkartu tersendiri, status + Profit/Loss,
 * penjelasan persentase, dan 3 tombol filled sejajar berikon —
 * bukan pill/badge transparan. Fungsi & disabled tidak berubah.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bots = readFileSync(join(root, "src/web/pages/Bots.tsx"), "utf8");
const css = readFileSync(join(root, "src/web/styles.css"), "utf8");

describe("tutup posisi manual: subkartu aksi", () => {
  it("tanpa Duplikasi, dengan judul, status, Profit/Loss, penjelasan", () => {
    assert.doesNotMatch(bots, /Duplikasi bot/);
    assert.doesNotMatch(bots, /Duplikasi dan tutup posisi bot/);
    assert.match(bots, /className="manual-close-card"/);
    assert.match(bots, /Tutup Posisi Manual/);
    assert.match(bots, /Posisi \{bot\.openPosition\.direction\} terbuka/);
    assert.match(bots, /Profit\/Loss berjalan/);
    assert.match(bots, /Pilih persentase posisi yang ingin ditutup sekarang\. Tutup manual \(sebagian maupun 100%\) tidak mengunci bot/);
  });

  it("3 tombol sejajar berikon, label lengkap, fungsi & disabled sama", () => {
    assert.match(bots, /\[25, 50, 100\]\.map\(\(pctClose\)/);
    assert.match(bots, /manual-close-btn\$\{pctClose === 100 \? " manual-close-btn-full" : ""\}/);
    assert.match(bots, /disabled=\{busy === bot\.id \|\| bot\.openPosition\?\.currentPriceIdr == null\}/);
    assert.match(bots, /onClick=\{\(\) => void closePartial\(bot, pctClose\)\}/);
    assert.match(bots, /<CloseIcon \/>\s*<span>Tutup \{pctClose\}% posisi<\/span>/);
  });

  it("affordance kuat: filled terangkat, border tegas, radius tombol, sentuh cukup", () => {
    assert.match(css, /\.manual-close-actions \{\s*display: grid; grid-template-columns: repeat\(3, minmax\(0, 1fr\)\);/);
    assert.match(css, /\.btn\.manual-close-btn \{[^}]*min-height: 64px;[^}]*border: 2px solid #c4b5fd; border-radius: 12px;[^}]*background: linear-gradient\(160deg, #7c3aed, #4c1d95\);[^}]*box-shadow: inset 0 1px 0/);
    assert.doesNotMatch(css, /\.btn\.manual-close-btn \{[^}]*border-radius: 999px/);
    assert.doesNotMatch(css, /\.btn\.manual-close-btn \{[^}]*background: transparent/);
  });

  it("100% merah tegas; hover/active/focus jelas", () => {
    assert.match(css, /\.btn\.manual-close-btn-full \{[^}]*border-color: #fda4af;[^}]*background: linear-gradient\(160deg, #dc2626, #991b1b\);/);
    assert.match(css, /\.btn\.manual-close-btn:hover:not\(:disabled\) \{[^}]*transform: translateY\(-1px\);/);
    assert.match(css, /\.btn\.manual-close-btn:active:not\(:disabled\) \{[^}]*transform: translateY\(1px\);/);
    assert.match(css, /\.btn\.manual-close-btn:focus-visible \{ outline: 3px solid var\(--mint\); outline-offset: 2px; \}/);
  });
});
