import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bots = readFileSync(join(root, "src/web/pages/Bots.tsx"), "utf8");
const css = readFileSync(join(root, "src/web/styles.css"), "utf8");

describe("judul Strategi + akordeon Rekomendasi/Pelajari", () => {
  it("dipakai di modal buat bot dan Atur & Detail", () => {
    assert.equal((bots.match(/<StrategySection/g) ?? []).length, 2);
    assert.match(bots, /<h3 className="strategy-guide-title">Strategi<\/h3>/);
    assert.match(bots, /> Rekomendasi/);
    assert.match(bots, /> Pelajari/);
    assert.match(bots, /aria-expanded=\{open === "rekomendasi"\}/);
    assert.match(bots, /aria-expanded=\{open === "pelajari"\}/);
  });

  it("kedua akordeon default tertutup saat modal dibuka", () => {
    assert.match(
      bots,
      /useState<"rekomendasi" \| "pelajari" \| null>\(null\)/,
    );
    assert.doesNotMatch(
      bots,
      /useState<"rekomendasi" \| "pelajari" \| null>\("(?:rekomendasi|pelajari)"\)/,
    );
  });

  it("rekomendasi mempertahankan konten narasi yang ada", () => {
    assert.match(bots, /<RecommendationBox pair=\{pair\} loading=\{loading\} data=\{data\} onApply=\{onApply\} \/>/);
    assert.match(bots, /Rekomendasi cerdas berbasis indikator/);
    assert.match(bots, /Pakai rekomendasi/);
  });

  it("pelajari menjelaskan scalping, grid, DCA, dan risiko", () => {
    for (const text of [
      "Scalping",
      "Grid",
      "DCA",
      "Jenis risiko",
      "Rendah:",
      "Sedang:",
      "Tinggi:",
      "target dasar profit",
      "bukan janji profit",
    ]) {
      assert.ok(bots.includes(text), text);
    }
  });

  it("akordeon dua tombol sejajar dan panel penuh", () => {
    assert.match(css, /\.strategy-guide \{ grid-column: 1 \/ -1;/);
    assert.match(css, /\.strategy-accordion \{ display: grid; grid-template-columns: 1fr 1fr;/);
    assert.match(css, /\.strategy-accordion-btn\.is-open/);
    assert.match(css, /@media \(max-width: 420px\)/);
  });
});
