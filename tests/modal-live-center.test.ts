/** Modal peringatan Testnet -> Live center vertikal + horizontal. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const css = readFileSync(join(root, "src/web/styles.css"), "utf8");
const ui = readFileSync(join(root, "src/web/components/ui.tsx"), "utf8");

describe("modal Live center layar", () => {
  it("di-portal ke body agar tidak terkurung header sticky ber-blur", () => {
    assert.match(ui, /import \{ createPortal \} from "react-dom";/);
    assert.match(ui, /liveModalOpen && createPortal\(/);
    assert.match(ui, /document\.body,\s*\n\s*\)\}/);
    // Header memang memakai backdrop-filter (pengurung fixed).
    assert.match(css, /\.app-header \{[\s\S]*?backdrop-filter: blur\(14px\);/);
  });
  it("backdrop khusus Live center dua sumbu, bukan rata bawah", () => {
    assert.match(ui, /className="asset-modal-backdrop live-modal-backdrop"/);
    assert.match(css, /\.live-modal-backdrop \{ align-items: center; justify-content: center; \}/);
    assert.match(css, /\.live-modal \{ align-self: center; margin: auto; \}/);
  });
  it("backdrop dasar tetap fixed sepenuh layar", () => {
    assert.match(css, /\.asset-modal-backdrop \{\n  position: fixed; inset: 0;/);
  });
});
