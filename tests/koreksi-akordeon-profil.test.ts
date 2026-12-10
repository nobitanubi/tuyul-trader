import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
describe("koreksi akordeon dan profil", () => {
  it("header yang disilang hilang, isi tetap", () => {
    assert.doesNotMatch(read("src/web/pages/Analytics.tsx"), /Detail hasil/);
    assert.match(read("src/web/pages/Analytics.tsx"), /Saldo dari Waktu ke Waktu/);
    const bots = read("src/web/pages/Bots.tsx");
    assert.doesNotMatch(bots, /Mode Pemula|Detail modal & pencarian|heading="Uji strategi"/);
    assert.match(bots, /btn-backtest-open[\s\S]*?Uji strategi[\s\S]*?Stop Semua/);
    assert.doesNotMatch(bots, /backtest-modal|aria-haspopup="dialog" onClick=\{\(\) => setShowBacktest/);
    assert.match(bots, /showBacktestPage[\s\S]*?<Backtest onBack=/);
    const backtestPage = read("src/web/pages/Backtest.tsx");
    assert.match(backtestPage, /Kembali ke Bot/);
    assert.match(backtestPage, /aria-label="Uji Strategi dari Data Lama \(Backtest\)"/);
    assert.equal((backtestPage.match(/<BacktestCard \/>/g) ?? []).length, 1);
    assert.match(read("src/web/components/BacktestCard.tsx"), /backtest-form/);
    assert.match(read("src/web/styles.css"), /\.backtest-form\{display:grid;grid-template-columns:repeat\(2/);
    assert.match(bots, /capital-card/); assert.match(bots, /open-position-list/);
  });
  it("semua akordeon tertutup default", () => {
    assert.match(read("src/web/components/ui.tsx"), /AdvancedSection[\s\S]*?useState\(false\)/);
    assert.match(read("src/web/components/ui.tsx"), /showTechnical, setShowTechnical\] = useState\(false\)/);
    assert.match(read("src/web/components/BotActionChart.tsx"), /actionsOpen, setActionsOpen\] = useState\(false\)/);
    assert.match(read("src/web/pages/Dashboard.tsx"), /testnetOpen, setTestnetOpen\] = useState\(false\)/);
    const tx = read("src/web/pages/Transactions.tsx");
    assert.match(tx, /showSearch, setShowSearch\] = useState\(false\)/);
    assert.match(tx, /showFilter, setShowFilter\] = useState\(false\)/);
    assert.match(read("src/web/pages/Bots.tsx"), /new Set\(\)/);
    assert.match(read("src/web/pages/Profile.tsx"), /openPanels, setOpenPanels\] = useState<ReadonlySet<string>>\(\(\) => new Set\(\)\)/);
  });
  it("profil: api key gabung, badge modal, foto", () => {
    const p = read("src/web/pages/Profile.tsx");
    assert.doesNotMatch(p, /Paket saya|"apikey"|"API Key",/);
    assert.match(p, /"Akun Exchange"[\s\S]*?exchange-apikey[\s\S]*?API key Binance|exchange-apikey/);
    assert.match(p, /profile-name-row[\s\S]*?tier-pill-button/);
    assert.match(p, /aria-label="Detail paket"/);
    assert.match(p, /Ganti foto profil/); assert.match(p, /accept="image\/\*"/);
    assert.match(read("src/server/index.ts"), /avatarDataUrl/);
    assert.match(p, /password-change-form[\s\S]*?password-current-field[\s\S]*?Kata sandi baru[\s\S]*?Konfirmasi kata sandi baru/);
    assert.match(read("src/web/styles.css"), /\.password-current-field\{grid-column:1\/-1\}/);
    assert.match(p, /profile-package-card[\s\S]*?Lihat opsi/);
    assert.match(p, /Maksimal \{gratisPkg\?\.testnetQuota[\s\S]*?Maksimal \{premiumPkg\?\.liveQuota[\s\S]*?<PaymentCheckout/);
  });
});
