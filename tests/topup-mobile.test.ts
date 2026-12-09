/** Top Up + Tampilkan aset sebaris di bawah saldo pada mobile kecil. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const css = readFileSync(join(root, "src/web/styles.css"), "utf8");
const dash = readFileSync(join(root, "src/web/pages/Dashboard.tsx"), "utf8");

describe("layout Top Up mobile", () => {
  it("kedua tombol dalam satu wadah aksi di bawah saldo", () => {
    assert.match(dash, /className="hero-actions"[\s\S]*?btn btn-topup[\s\S]*?testnet-toggle-text/);
  });
  it("mobile: baris penuh berdampingan, bukan kolom rata kanan", () => {
    assert.match(css, /@media \(max-width: 640px\) \{[\s\S]*?\.hero-actions \{\n    flex: 1 1 100%;\n    margin-left: 0;\n    flex-direction: row;/);
    assert.match(css, /justify-content: flex-start;/);
    assert.match(css, /\.hero-actions \.btn-topup \{[\s\S]*?white-space: nowrap;/);
    assert.match(css, /\.hero-actions \.testnet-toggle-text \{[\s\S]*?min-width: 0;/);
  });
  it("layar 320-375px dipadatkan agar tidak overflow", () => {
    assert.match(css, /@media \(max-width: 375px\) \{[\s\S]*?\.hero-balance \{ font-size: 1\.24rem; \}/);
    assert.match(css, /\.hero-actions \{ gap: 9px; \}/);
  });
});
