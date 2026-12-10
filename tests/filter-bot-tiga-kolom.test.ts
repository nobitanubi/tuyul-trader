/**
 * Filter bot Status/Strategi/Sortir sejajar 3 kolom (termasuk mobile
 * kecil), dan fitur Pilih untuk aksi massal terhapus total dari UI,
 * endpoint, route dikenal, serta dokumentasi.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const bots = read("src/web/pages/Bots.tsx");
const css = read("src/web/styles.css");
const server = read("src/server/index.ts");
const routes = read("src/server/routes-known.ts");
const readme = read("README.md");
const contract = read("CONTRACT.md");
const tutorial = read("src/web/components/tutorial-content.ts");

describe("filter bot 3 kolom tanpa aksi massal", () => {
  it("Status, Strategi, Sortir berada dalam satu grid filter", () => {
    const start = bots.indexOf('id="bot-filter-accordion"');
    const block = bots.slice(start, bots.indexOf("</div>", start));
    assert.match(block, /<span>Status<\/span>/);
    assert.match(block, /<span>Strategi<\/span>/);
    assert.match(block, /<span>Sortir<\/span>/);
    assert.match(css, /\.bot-filter-accordion\{display:grid;grid-template-columns:repeat\(3,minmax\(0,1fr\)\);/);
    assert.match(css, /\.bot-filter-accordion \.field\{min-width:0\}/);
    assert.match(css, /\.bot-filter-accordion \.custom-select-button>span\{min-width:0;overflow-wrap:anywhere\}/);
    assert.match(css, /@media \(max-width:360px\)\{.*?\.bot-filter-accordion\{gap:6px\}/s);
  });

  it("toolbar tanpa kontainer/teks cari/jumlah, global rata kiri sejajar ikon", () => {
    assert.doesNotMatch(bots, /Cari bot|Menampilkan|Centang kartu|aria-label="Cari filter sortir bot"/);
    const toolbar = bots.indexOf('className="bot-toolbar"');
    const global = bots.indexOf('btn btn-stop-all', toolbar);
    const search = bots.indexOf('aria-label="Pencarian bot"', toolbar);
    const filter = bots.indexOf('aria-label="Filter bot"', toolbar);
    assert.ok(toolbar >= 0 && global > toolbar && search > global && filter > search);
    assert.match(css, /\.bot-toolbar-row\{display:flex;align-items:center;/);
    assert.match(css, /\.bot-toolbar-row \.btn-stop-all\{margin-right:auto;/);
    assert.match(bots, /const \[showBotSearch, setShowBotSearch\] = useState\(false\)/);
    assert.match(bots, /aria-expanded=\{showBotSearch\}/);
    assert.match(bots, /aria-controls="bot-search-accordion"/);
    assert.match(bots, /\{showBotSearch && \(/);
    assert.match(bots, /id="bot-search-accordion"/);
    assert.match(bots, /botQuery\.trim\(\) \? " has-active"/);
    assert.match(bots, /aria-expanded=\{showBotFilter\}/);
    assert.match(bots, /aria-controls="bot-filter-accordion"/);
    // Uji strategi tetap di kepala halaman, bukan di toolbar global.
    assert.ok(bots.indexOf('Uji strategi') < toolbar);
    assert.match(bots, /<h1 className="page-title-big">Bot Saya<\/h1>\s*<div className="bots-head-actions">\s*<button type="button" className="btn btn-backtest-open"/);
    assert.match(css, /\.bots-head-actions\{display:flex;align-items:center;justify-content:flex-end;[^}]*margin-left:auto\}/);
    assert.match(css, /\.btn\.btn-backtest-open\{[^}]*background:linear-gradient\(100deg,#8b5cf6 5%,#6366f1 38%,#14b8a6 78%,#22c55e 105%\);[^}]*color:#fff;/);
  });

  it("checkbox, state, tombol, dan dialog aksi massal tidak ada", () => {
    assert.doesNotMatch(bots, /Pilih untuk aksi massal|selectedBotIds|confirmBulkStop|bulkAction|Pause massal|Lanjut massal|Stop massal/);
  });

  it("endpoint dan dokumentasi aksi massal tidak ada", () => {
    assert.doesNotMatch(server, /\/api\/bots\/bulk|bot\.bulk/);
    assert.doesNotMatch(routes, /\/api\/bots\/bulk/);
    assert.doesNotMatch(readme, /pilih massal|pause\/lanjut\/stop darurat/);
    assert.doesNotMatch(contract, /\/api\/bots\/bulk/);
    assert.doesNotMatch(tutorial, /aksi massal|pilih massal/);
  });
});
