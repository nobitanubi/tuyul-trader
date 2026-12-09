/**
 * Mode swap kartu bot halaman Bot di mobile: satu kartu penuh per
 * layar, geser kiri-kanan (scroll-snap), titik indikator posisi,
 * gestur tidak tabrakan pan/zoom grafik. Desktop daftar biasa.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bots = readFileSync(join(root, "src/web/pages/Bots.tsx"), "utf8");
const css = readFileSync(join(root, "src/web/styles.css"), "utf8");

describe("mode swap kartu bot mobile", () => {
  it("trek carousel scroll-snap satu kartu penuh, desktop daftar vertikal", () => {
    assert.match(bots, /ref=\{swapRef\}/);
    assert.match(bots, /className="bot-swap"/);
    assert.match(bots, /aria-roledescription="carousel"/);
    assert.match(bots, /className="bot-swap-slide"/);
    // Desktop: kolom vertikal biasa, titik indikator disembunyikan.
    assert.match(css, /\.bot-swap \{\n  position: relative;\n  display: flex;\n  flex-direction: column;/);
    assert.match(css, /\.bot-swap-dots \{ display: none; \}/);
    // Mobile: baris horizontal scroll-snap, slide selebar penuh.
    assert.match(css, /@media \(max-width: 640px\) \{[\s\S]*?\.bot-swap \{\n    flex-direction: row;/);
    assert.match(css, /scroll-snap-type: x mandatory;/);
    assert.match(css, /\.bot-swap-slide \{\n    flex: 0 0 100%;\n    scroll-snap-align: start;\n    scroll-snap-stop: always;/);
  });

  it("titik indikator mengikuti posisi dan bisa diklik", () => {
    assert.match(bots, /const \[activeBotIndex, setActiveBotIndex\] = useState\(0\);/);
    assert.match(bots, /onScroll=\{onSwapScroll\}/);
    assert.match(bots, /className="bot-swap-dots" role="tablist" aria-label="Posisi bot"/);
    assert.match(bots, /aria-selected=\{activeBotIndex === index\}/);
    assert.match(bots, /onClick=\{\(\) => scrollToBotIndex\(index\)\}/);
    assert.match(css, /\.bot-swap-dot\.is-active span \{/);
  });

  it("gestur kartu dari luar grafik, pan/zoom grafik tidak tabrakan", () => {
    // Area grafik hanya scroll vertikal halaman; plot SVG tetap
    // touch-action none untuk pan/pinch grafik itu sendiri.
    assert.match(css, /\.bot-chart:not\(\.bot-chart-mini\) \{ touch-action: pan-y; \}/);
    assert.match(css, /\.bot-chart-plot \.bot-chart-svg \{ touch-action: none;/);
  });

  it("bot ditunjuk dari beranda dan bot baru langsung ditampilkan", () => {
    assert.match(bots, /window\.matchMedia\("\(max-width: 640px\)"\)\.matches && swapRef\.current/);
    assert.match(bots, /scrollToBotIndex\(focusIndex\);/);
    assert.match(bots, /requestAnimationFrame\(\(\) => scrollToBotIndex\(0\)\);/);
  });
});
