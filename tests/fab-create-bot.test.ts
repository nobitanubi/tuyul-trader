/**
 * Tambah Bot hanya FAB 64x64: selalu tersedia di halaman Bot kecuali
 * modal terbuka. Header Bot Saya berisi Uji strategi + tombol global Stop/Jalankan Semua Bot
 * (kill switch global pindahan dari Profil).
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

describe("FAB Tambah Bot + tombol global semua bot", () => {
  it("header tanpa Tambah Bot; tombol global di kanan Uji strategi", () => {
    assert.doesNotMatch(bots, /> Tambah Bot<\/button>/);
    assert.match(bots, /btn-backtest-open[\s\S]*?Uji strategi[\s\S]*?btn-stop-all/);
    assert.match(bots, /killSwitch \? "Jalankan Semua Bot" : "Stop Semua Bot"/);
    assert.match(bots, /btn-stop-all\$\{killSwitch \? " is-stopped" : " is-running"\}/);
    assert.match(bots, /killSwitch \? <PlayIcon[\s\S]*?: <StopIcon/);
    assert.match(bots, /aria-label=\{[\s\S]*?"Jalankan Semua Bot, stop global aktif"[\s\S]*?"Stop Semua Bot, stop global tidak aktif"/);
    assert.match(bots, /aria-pressed=\{killSwitch \?\? undefined\}/);
    // Stop wajib konfirmasi; saat berhenti ketuk langsung menjalankan lagi.
    assert.match(bots, /heading="Stop Semua Bot\?"/);
    assert.match(bots, /Mulai tick berikutnya, engine tidak mengambil keputusan trading baru untuk akun ini/);
    assert.match(bots, /Tombol ini tidak menutup posisi yang sudah terbuka\./);
    assert.match(bots, /tidak menjalankan exit otomatis \(TP\/SL, trailing, tutup sebagian, pembalikan tren, atau Tutup saat target\)/);
    assert.match(bots, /order Testnet yang sudah terkirim sebelum stop dan masih pending\/unknown tetap dicek saat tick berjalan bila harga, kurs, dan kredensial tersedia/);
    assert.match(bots, /Fill yang terbukti diterapkan sekali, jadi posisi masih bisa berubah; rekonsiliasi tidak mengirim order baru\./);
    assert.match(bots, /Tutup manual lewat Atur &amp; Detail tetap tersedia dan tidak mengunci bot\./);
    assert.match(bots, /Mengaktifkan stop ini hanya mengubah pengaturan global, bukan status aktif\/jeda\/terkunci tiap bot\./);
    assert.match(bots, /confirmLabel="Stop Semua Bot"/);
    assert.doesNotMatch(bots, /Aktifkan Stop Semua|mematikannya lagi/);
    assert.doesNotMatch(app, /Aktifkan Stop Semua|mematikannya lagi/);
    assert.match(bots, /if \(killSwitch\) void performKillSwitch\(false\);\s*\n\s*else setConfirmKillSwitch\(true\);/);
    assert.match(bots, /api\.post<\{ killSwitch: boolean \}>\("\/api\/kill-switch", \{ enabled: next \}\)/);
    assert.match(css, /\.btn-stop-all\.is-running\{background:linear-gradient\(100deg,#e11d48,#ef4444\)\}/);
    assert.match(css, /\.btn-stop-all\.is-stopped\{background:linear-gradient\(100deg,#8b5cf6 5%,#6366f1 38%,#14b8a6 78%,#22c55e 105%\)\}/);
  });

  it("stop global tidak dobel di Profil, banner menunjuk halaman Bot", () => {
    const profile = readFileSync(join(root, "src/web/pages/Profile.tsx"), "utf8");
    assert.doesNotMatch(profile, /killSwitch|Stop Darurat|onKillSwitchChange/);
    assert.match(app, /killSwitch=\{health \? health\.killSwitch : null\}/);
    assert.match(app, /Stop global aktif: tick otomatis beku \(entry dan exit otomatis tidak jalan\)\./);
    assert.match(app, /Tekan Jalankan Semua Bot untuk mengizinkan tick berikutnya\./);
    assert.match(app, /Buka halaman Bot lalu tekan Jalankan Semua Bot untuk mengizinkan tick berikutnya\./);
    assert.match(app, /kill-banner is-running" role="status"[\s\S]*?Stop global tidak aktif; bot mengikuti status dan aturan masing-masing\./);
    assert.doesNotMatch(app, /Matikan lewat tombol Stop Semua/);
    assert.doesNotMatch(app, /Matikan di halaman Profil/);
  });

  it("FAB selalu tersedia kecuali modal terbuka", () => {
    assert.doesNotMatch(bots, /IntersectionObserver|topCreateButtonRef|showCreateFab/);
    assert.match(bots, /\{!showForm && !emergencyBotId && !pendingDeleteBot && !confirmKillSwitch && \(/);
    assert.match(bots, /className="btn btn-create-bot fab-create-bot"/);
    assert.doesNotMatch(bots, /className="btn btn-create-bot"/);
  });

  it("klik FAB membuka modal buat bot", () => {
    assert.match(bots, /const openCreateForm = \(\) => \{[\s\S]*?setShowForm\(true\);\s*\n\s*\};/);
    const clicks = bots.match(/onClick=\{openCreateForm\}/g) ?? [];
    assert.equal(clicks.length, 1);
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
    assert.match(bots, /aria-label="Tambah Bot"/);
    // Tidak ada teks terlihat di dalam FAB.
    assert.doesNotMatch(bots, /fab-create-bot"[\s\S]*?>\s*Tambah Bot\s*<\/button>/);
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

describe("Stop Semua global pada kartu bot", () => {
  it("banner jelas di halaman Bot dan halaman lain", () => {
    assert.match(app, /tab === "bot"[\s\S]*?Tekan Jalankan Semua Bot untuk mengizinkan tick berikutnya/);
    assert.match(app, /Buka halaman Bot lalu tekan Jalankan Semua Bot untuk mengizinkan tick berikutnya/);
    assert.match(app, /health && tab === "bot"[\s\S]*?Stop global tidak aktif/);
    assert.match(bots, /Stop global aktif: tick otomatis beku \(entry dan exit otomatis tidak jalan\)/);
    assert.match(bots, /Stop global dimatikan\. Tick berikutnya kembali mengikuti status dan aturan tiap bot/);
  });

  it("Stop Darurat per bot tetap aktif, badge berhenti global, Atur & Detail tetap tersedia", () => {
    const ui = readFileSync(join(root, "src/web/components/ui.tsx"), "utf8");
    const chart = readFileSync(join(root, "src/web/components/BotActionChart.tsx"), "utf8");
    assert.match(ui, /globalStopped && !stopped[\s\S]*?Stop global aktif/);
    assert.doesNotMatch(ui, /aria-label="Stop global aktif" disabled/);
    // Tahap 2: Stop Darurat per bot tetap bisa saat stop global aktif.
    assert.match(ui, /disabled=\{busy \|\| stopped\}/);
    assert.doesNotMatch(ui, /Stop Darurat tidak tersedia saat Stop Semua aktif/);
    assert.match(ui, /aria-label="Atur & Detail"[^>]*disabled=\{busy \|\| !onOpenPanel\}/);
    assert.match(chart, /globalStopped[\s\S]*?Stop global aktif/);
    assert.match(bots, /globalStopped=\{killSwitch === true\}/);
    // Tahap 5: KPI Aktif konsisten dengan Dashboard (kill switch tidak menolkan hitungan, hanya label stop global).
    assert.match(bots, /num\(data\.summary\.active\)/);
    assert.doesNotMatch(bots, /killSwitch \? 0/);
  });
});
