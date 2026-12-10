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
  // Kuota jadi baris label-nilai, bukan kotak bertumpuk di kolom sempit.
  assert.match(se, /\.profile-head \.quota-split-item \{\s*flex-direction: row/);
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
  assert.match(se, /\.profile-package-card \{ flex-wrap: wrap/);
  assert.match(se, /\.profile-page \.asset-modal \{ padding: 14px 12px; max-height: min\(92dvh/);
  assert.match(se, /\.profile-page \.asset-modal \.icon-btn \{ width: 44px; height: 44px/);
  assert.match(se, /\.payment-plan, \.payment-method \{ min-height: 52px/);
  assert.match(se, /\.payment-actions \.btn \{ flex: 1 1 130px; min-height: 46px; \}/);
  assert.match(se, /\.tutorial-topic-toggle \{ min-height: 60px/);
  assert.match(se, /\.tutorial-search \.custom-search-field input \{ min-height: 48px; font-size: 1rem; \}/);
});

test("HP terkecil 320px: foto, header, nav, modal dipadatkan tanpa overflow", () => {
  assert.match(small, /\.profile-avatar-block \.avatar \{ width: 64px; height: 64px/);
  assert.match(small, /--identity-photo-size: clamp\(128px, 40vw, 146px\)/);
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
