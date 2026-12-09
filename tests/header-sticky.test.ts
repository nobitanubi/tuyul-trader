import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const app = readFileSync(new URL("../src/web/App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/web/styles.css", import.meta.url), "utf8");

describe("header sticky semua halaman", () => {
  it("satu AppHeader di layout utama sebelum main, di luar kondisi tab", () => {
    assert.equal((app.match(/<AppHeader \/>/g) ?? []).length, 1);
    assert.ok(app.indexOf("<AppHeader />") < app.indexOf('<main\n        className="main"'));
    for (const tab of ["dashboard", "transaksi", "bot", "analitik", "profil"]) {
      assert.match(app, new RegExp(`tab === "${tab}"`));
    }
  });
  it("CSS sticky top 0, tidak menyusut, di bawah modal", () => {
    assert.match(css, /\.app-header \{[^}]*position: sticky; top: 0; z-index: 40; flex: 0 0 auto;/s);
    assert.match(css, /\.asset-modal-backdrop \{[^}]*position: fixed; inset: 0; z-index: 60;/s);
  });
  it("scroll/fokus tidak tertutup header dan ancestor tidak memutus sticky", () => {
    assert.match(css, /html \{ scroll-padding-top: calc\(140px \+ env\(safe-area-inset-top\)\); \}/);
    assert.doesNotMatch(css, /(?:html, body|\.app|\.main) \{[^}]*overflow(?:-x|-y)?: (?:hidden|auto|scroll)/s);
  });
});
