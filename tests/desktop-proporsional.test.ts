import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const css = readFileSync(join(root, "src/web/styles.css"), "utf8");
const ui = readFileSync(join(root, "src/web/components/ui.tsx"), "utf8");

describe("proporsional desktop + mobile", () => {
  it("grafik mini tidak menyumbang tinggi intrinsik ke baris grid", () => {
    assert.match(css, /\.bot-chart-mini \.bot-chart-svg \{[^}]*contain: size;[^}]*height: 0; min-height: 100%;/);
  });

  it("plot grafik bot penuh dibatasi setinggi kontrol di semua lebar", () => {
    assert.match(css, /\.bot-chart:not\(\.bot-chart-mini\) \.bot-chart-plot \{ height: var\(--chart-controls-h\); \}/);
    assert.doesNotMatch(css, /@media \(max-width: 640px\) \{\s*\.bot-chart:not\(\.bot-chart-mini\) \.bot-chart-plot/);
  });

  it("grafik performa/analitik dibatasi tingginya di layar lebar", () => {
    assert.match(css, /@media \(min-width: 481px\) \{\s*\.chart svg \{ height: 150px; \}/);
    assert.equal(ui.match(/preserveAspectRatio="none"/g)?.length, 2);
  });

  it("kartu mini desktop dirapatkan padding dan gap", () => {
    assert.match(css, /@media \(min-width: 641px\) \{[^}]*\.bot-card-simple \{ padding: 12px; column-gap: 10px;/);
  });
});
