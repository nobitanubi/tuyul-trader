/**
 * Banner Stop global adalah overlay melayang yang bisa ditutup.
 * Menutup hanya menyembunyikan banner status saat ini di sesi halaman;
 * status server tidak berubah dan banner tampil lagi saat status berubah.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const app = readFileSync(join(root, "src/web/App.tsx"), "utf8");
const css = readFileSync(join(root, "src/web/styles.css"), "utf8");

describe("banner Stop global overlay", () => {
  it("kedua status punya tombol X yang hanya menyembunyikan banner", () => {
    assert.equal(app.match(/aria-label="Tutup banner Stop global"/g)?.length, 2);
    assert.equal(
      app.match(/onClick=\{\(\) => setKillBannerDismissed\(true\)\}/g)?.length,
      2,
    );
    assert.match(app, /!killBannerDismissed && health\?\.killSwitch/);
    assert.match(app, /!killBannerDismissed && health && tab === "bot"/);
    // Handler tutup tidak memanggil endpoint kill-switch.
    assert.doesNotMatch(
      app,
      /kill-banner-close[\s\S]{0,300}api\.post\("\/api\/kill-switch"/,
    );
  });

  it("penutupan direset saat status berubah atau sesi keluar", () => {
    assert.match(
      app,
      /previousKillSwitchRef\.current !== health\.killSwitch[\s\S]*?setKillBannerDismissed\(false\)/,
    );
    assert.match(
      app,
      /previousKillSwitchRef\.current = null;\s*\n\s*setKillBannerDismissed\(false\);/,
    );
    // Tidak disimpan persisten: reload memunculkan banner lagi.
    assert.doesNotMatch(app, /killBannerDismissed[\s\S]{0,120}(localStorage|sessionStorage)/);
  });

  it("overlay fixed di bawah header tanpa menggeser layout", () => {
    const banner = css.match(/\.kill-banner \{([\s\S]*?)\n\}/)?.[1] ?? "";
    assert.match(banner, /position: fixed;/);
    assert.match(banner, /top: calc\(var\(--app-header-height, 118px\) \+ 10px\);/);
    assert.match(banner, /left: 50%;/);
    assert.match(banner, /transform: translateX\(-50%\);/);
    assert.match(banner, /width: min\(528px, calc\(100vw - 32px\)\);/);
    assert.match(banner, /margin: 0;/);
    // Di bawah header/FAB 40, PWA 55, modal 60, toast 70.
    assert.match(banner, /z-index: 35;/);
    assert.doesNotMatch(css, /\.kill-banner \{ margin-top:/);
    assert.doesNotMatch(css, /\.kill-banner \{ margin-left:/);
  });

  it("mobile aman dan tombol tutup punya target sentuh jelas", () => {
    assert.match(
      css,
      /@media \(max-width: 420px\) \{[\s\S]*?\.kill-banner \{\s*\n\s*top: calc\(var\(--app-header-height, 118px\) \+ 8px\);\s*\n\s*width: calc\(100vw - 20px\);/,
    );
    const close = css.match(/\.kill-banner-close \{([\s\S]*?)\n\}/)?.[1] ?? "";
    assert.match(close, /width: 36px;/);
    assert.match(close, /height: 36px;/);
    assert.match(css, /\.kill-banner-close:focus-visible/);
    assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\n\s*\.kill-banner \{ animation: none; \}/);
  });
});
