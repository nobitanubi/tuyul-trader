/**
 * Tombol "Buat Bot Baru" menjadi FAB: hanya muncul saat tombol atas
 * (Tambah Bot) tidak terlihat di layar, dipantau IntersectionObserver.
 * Klik FAB membuka form buat bot baru sama seperti tombol atas.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bots = readFileSync(join(root, "src/web/pages/Bots.tsx"), "utf8");
const css = readFileSync(join(root, "src/web/styles.css"), "utf8");
const app = readFileSync(join(root, "src/web/App.tsx"), "utf8");

describe("FAB Buat Bot Baru", () => {
  it("IntersectionObserver memantau tombol atas, FAB sembunyi saat terlihat", () => {
    assert.match(bots, /topCreateButtonRef = useRef<HTMLButtonElement \| null>\(null\)/);
    assert.match(bots, /ref=\{topCreateButtonRef\}/);
    assert.match(bots, /new IntersectionObserver\(/);
    assert.match(bots, /setShowCreateFab\(!entry\.isIntersecting\)/);
    assert.match(bots, /observer\.observe\(target\)/);
    assert.match(bots, /observer\.disconnect\(\)/);
    // Awalnya sembunyi; observer yang menentukan dari posisi scroll.
    assert.match(bots, /useState\(false\)/);
  });

  it("FAB hanya dirender saat tombol atas tidak terlihat", () => {
    assert.match(bots, /\{showCreateFab && !showForm && \(/);
    assert.match(bots, /className="btn btn-create-bot fab-create-bot"/);
    // Tidak ada lagi tombol Buat Bot Baru inline di bawah daftar bot.
    assert.doesNotMatch(bots, /className="btn btn-create-bot"/);
  });

  it("klik FAB dan tombol atas sama-sama membuka modal buat bot", () => {
    assert.match(bots, /const openCreateForm = \(\) => \{[\s\S]*?setShowForm\(true\);\s*\n\s*\};/);
    const clicks = bots.match(/onClick=\{openCreateForm\}/g) ?? [];
    assert.equal(clicks.length, 2);
  });

  it("form buat bot baru berupa modal grid 2 kolom, tutup backdrop/X", () => {
    assert.match(bots, /className="asset-modal-backdrop"[^>]*onClick=\{\(\) => setShowForm\(false\)\}/);
    assert.match(bots, /className="asset-modal create-bot-modal" role="dialog" aria-modal="true" aria-label="Buat bot baru"/);
    assert.match(bots, /aria-label="Tutup" onClick=\{\(\) => setShowForm\(false\)\}/);
    assert.match(bots, /className="form create-bot-form"/);
    assert.match(css, /\.create-bot-form \{ display: grid; grid-template-columns: 1fr 1fr;/);
    // Sukses membuat bot: modal tertutup + toast pemberitahuan.
    assert.match(bots, /setShowForm\(false\);\s*\n\s*setNotice\(`Bot \$\{bot\.pair\} berhasil dibuat\.`\);/);
  });

  it("FAB melayang di atas nav bawah dengan gradien yang sama", () => {
    assert.match(css, /\.btn\.btn-create-bot\.fab-create-bot \{[^}]*position: fixed;/);
    assert.match(css, /\.btn\.btn-create-bot\.fab-create-bot \{[^}]*bottom: calc\(96px \+ env\(safe-area-inset-bottom\)\)/);
    assert.match(css, /\.btn\.btn-create-bot\.fab-create-bot \{[^}]*z-index: 40;/);
    assert.match(
      css,
      /\.btn-create-bot \{[^}]*background: linear-gradient\(100deg, #8b5cf6 5%, #6366f1 38%, #14b8a6 78%, #22c55e 105%\)/,
    );
  });

  it("FAB ikon plus saja, bulat simetris rasio 1:1 tanpa teks", () => {
    assert.match(bots, /<PlusIcon className="fab-plus-icon" \/>/);
    assert.doesNotMatch(bots, /fab-robot-icon|fab-plus-badge|fab-icon-wrap/);
    assert.match(css, /\.fab-plus-icon \{[^}]*width: 32px;[^}]*height: 32px;/);
    assert.match(bots, /aria-label="Buat Bot Baru"/);
    // Tidak ada teks terlihat di dalam FAB.
    assert.doesNotMatch(bots, /fab-create-bot"[\s\S]*?>\s*Buat Bot Baru\s*<\/button>/);
    assert.match(css, /\.btn\.btn-create-bot\.fab-create-bot \{[^}]*width: 64px;[^}]*height: 64px;[^}]*aspect-ratio: 1 \/ 1;[^}]*padding: 0;[^}]*border-radius: 50%;/);
    // Geometri dikunci agar padding/width tombol buat bot tidak menimpa.
    assert.match(css, /\.btn\.btn-create-bot\.fab-create-bot \{[^}]*box-sizing: border-box;[^}]*flex: 0 0 64px;[^}]*min-width: 64px;[^}]*min-height: 64px;[^}]*max-width: 64px;[^}]*max-height: 64px;/);
    assert.match(css, /\.btn\.btn-create-bot\.fab-create-bot \{[^}]*display: grid;[^}]*place-items: center;/);
    assert.match(css, /\.fab-plus-icon \{[^}]*flex: none;[^}]*margin: 0;/);
  });

  it("nav bawah: Analitik dan Transaksi bertukar posisi, Bot tetap tengah", () => {
    assert.match(
      app,
      /\{ key: "dashboard", label: "Dashboard" \},\s*\n\s*\{ key: "analitik", label: "Analitik" \},\s*\n\s*\{ key: "bot", label: "Bot" \},\s*\n\s*\{ key: "transaksi", label: "Transaksi" \},\s*\n\s*\{ key: "profil", label: "Profil" \},/,
    );
  });
});
