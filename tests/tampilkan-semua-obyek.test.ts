import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

describe("obyek klien tampil, akordeon tertutup default", () => {
  it("menu lanjutan dan detail teknis tertutup", () => {
    const ui = read("src/web/components/ui.tsx");
    assert.match(ui, /AdvancedSection[\s\S]*?useState\(false\)/);
    assert.match(ui, /showTechnical, setShowTechnical\] = useState\(false\)/);
    assert.match(read("src/web/components/BotActionChart.tsx"), /actionsOpen, setActionsOpen\] = useState\(false\)/);
    // perbaikan grafik lokal tetap ada
    assert.match(read("src/web/components/BotActionChart.tsx"), /FULL_REFRESH_MS = 60_000/);
  });
  it("dashboard, transaksi, bot, profil tertutup", () => {
    assert.match(read("src/web/pages/Dashboard.tsx"), /testnetOpen, setTestnetOpen\] = useState\(false\)/);
    const tx = read("src/web/pages/Transactions.tsx");
    assert.match(tx, /showSearch, setShowSearch\] = useState\(false\)/);
    assert.match(tx, /showFilter, setShowFilter\] = useState\(false\)/);
    assert.doesNotMatch(read("src/web/pages/Bots.tsx"), /Mode Pemula/);
    assert.match(read("src/web/pages/Profile.tsx"), /new Set\(\)/);
  });
  it("modul kontrol tidak kembali ke klien", () => {
    for (const p of ["src/web/pages/Dashboard.tsx","src/web/pages/Bots.tsx","src/web/pages/Analytics.tsx","src/web/pages/Transactions.tsx","src/web/pages/Profile.tsx"]) {
      assert.doesNotMatch(read(p), /\/api\/ctrl|Pengguna & Paket|Status Sistem/, p);
    }
  });
});
