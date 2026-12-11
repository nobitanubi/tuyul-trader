import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const css = readFileSync("src/web/styles.css", "utf8");
const block = css.slice(css.indexOf("Optimasi Profil iPhone SE"));
const se = block.slice(0, block.indexOf("@media (max-width: 360px)"));
const small = block.slice(block.indexOf("@media (max-width: 360px)"));

test("Profil iPhone SE 375px: kartu user, kuota, menu, logout proporsional", () => {
  assert.ok(block.length > 0, "blok optimasi Profil harus ada");
  assert.match(se, /\.profile-page \.profile-head \{ gap: 10px; padding: 12px; \}/);
  assert.match(se, /\.profile-avatar-block \.avatar \{ width: 72px; height: 72px/);
  assert.match(se, /\.profile-page \.tier-pill \{ min-height: 36px/);
  // Kuota awalnya baris label-nilai; koreksi vertikal di bawah menumpuknya.
  assert.match(css, /Profil layar kecil: urutan vertikal satu kolom/);
  assert.match(se, /\.profile-page \.menu-row \{ min-height: 56px/);
  assert.match(se, /\.profile-page \.btn-logout \{ min-height: 52px/);
});

test("Profil iPhone SE: input 16px anti auto-zoom iOS dan target sentuh cukup", () => {
  assert.match(se, /\.profile-page \.field input \{\s*min-height: 46px; font-size: 1rem/);
  assert.match(se, /\.profile-page \.btn \{ min-height: 44px; \}/);
  assert.match(se, /custom-password-field > button,\s*\.profile-page \.custom-search-field > button \{ width: 36px; height: 36px/);
  assert.match(se, /\.profile-page \.pref-row \{ min-height: 48px/);
  assert.match(se, /\.profile-page \.toggle \{ width: 56px; height: 36px; \}/);
  assert.match(se, /\.exchange-key-actions \.exchange-key-delete \{ width: 44px; height: 44px/);
});

test("Pengaturan Profil, modal paket/pembayaran, tutorial aman di 375px", () => {
  assert.match(se, /\.profile-settings-card \{ padding: 16px 12px/);
  assert.match(css, /\.profile-package-card \{\s*flex-direction: column; align-items: stretch; flex-wrap: nowrap;/);
  assert.match(se, /\.profile-page \.asset-modal \{ padding: 14px 12px; max-height: min\(92dvh/);
  assert.match(se, /\.profile-page \.asset-modal \.icon-btn \{ width: 44px; height: 44px/);
  assert.match(se, /\.payment-plan, \.payment-method \{ min-height: 52px/);
  assert.match(css, /\.payment-actions \{ flex-direction: column; \}/);
  assert.match(css, /\.payment-actions \.btn \{ flex: none; width: 100%; \}/);
  assert.match(se, /\.tutorial-topic-toggle \{ min-height: 60px/);
  assert.match(se, /\.tutorial-search \.custom-search-field input \{ min-height: 48px; font-size: 1rem; \}/);
});

test("HP terkecil 320px: foto, header, nav, modal dipadatkan tanpa overflow", () => {
  assert.match(small, /\.profile-avatar-block \.avatar \{ width: 64px; height: 64px/);
  assert.match(small, /\.profile-identity-form \.profile-settings-avatar \{\s*width: 96px; height: 96px; min-width: 96px;/);
  assert.match(small, /\.app-header \.app-title \{ font-size: \.92rem; \}/);
  assert.match(small, /\.mode-btn \{ min-height: 36px/);
  assert.match(small, /\.nav-bot-circle \{ width: 56px; height: 56px/);
  assert.match(small, /\.profile-page \.asset-modal \{ padding: 13px 11px; \}/);
});

test("optimasi Profil tidak menghapus fungsi/menu", () => {
  const src = readFileSync("src/web/pages/Profile.tsx", "utf8");
  for (const label of ["Akun Exchange", "Notifikasi", "Bahasa", "Bantuan", "Syarat, Privasi & Disclaimer", "Tentang Aplikasi", "Keluar"]) {
    assert.match(src, new RegExp(label.replace(/[&]/g, "\\&")));
  }
  assert.match(src, /Aktifkan paket trial/);
  assert.match(src, /<PaymentCheckout/);
  assert.match(src, /<TutorialPage/);
});

test("Profil layar kecil: objek utama urutan vertikal satu kolom", () => {
  const vertical = css.slice(css.indexOf("Profil layar kecil: urutan vertikal satu kolom"));
  assert.match(vertical, /@media \(max-width: 420px\)/);
  assert.match(vertical, /\.profile-page \.profile-head \{\s*flex-direction: column; align-items: stretch;/);
  assert.match(vertical, /\.profile-page \.profile-name-row \{\s*flex-direction: column; align-items: flex-start;/);
  assert.match(vertical, /\.profile-page \.quota-split,[\s\S]*?grid-template-columns: minmax\(0, 1fr\);/);
  assert.match(vertical, /\.profile-page \.exchange-key-actions \{\s*grid-template-columns: minmax\(0, 1fr\);/);
  assert.match(vertical, /grid-template-areas: "photo" "username" "name" "package" "save";/);
  assert.match(vertical, /\.profile-settings-section > \.password-change-form \{\s*grid-template-columns: minmax\(0, 1fr\);/);
  assert.match(vertical, /\.profile-page \.pref-row \{\s*flex-direction: column; align-items: stretch;/);
  assert.match(vertical, /\.profile-page \.session-list li \{ flex-direction: column; \}/);
  assert.match(vertical, /\.subscription-option-head \{ grid-template-columns: minmax\(0, 1fr\); \}/);
  assert.match(vertical, /\.payment-plan, \.payment-method \{\s*flex-direction: column; align-items: stretch;/);
  assert.match(vertical, /\.payment-breakdown-row \{ flex-direction: column;/);
  assert.match(vertical, /\.profile-page \.custom-confirm-actions \{\s*grid-template-columns: minmax\(0, 1fr\);/);
  assert.match(vertical, /\.tutorial-hero \{ flex-direction: column; align-items: stretch; \}/);
  assert.match(vertical, /\.tutorial-category-row \{\s*flex-direction: column; flex-wrap: nowrap; overflow-x: visible;/);
  assert.match(vertical, /\.tutorial-scene-three,[\s\S]*?grid-template-columns: minmax\(0, 1fr\);/);
});
