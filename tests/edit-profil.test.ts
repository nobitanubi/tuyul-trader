import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
test("blok foto dan teks edit membuka halaman pengaturan profil", () => {
  const src = readFileSync("src/web/pages/Profile.tsx", "utf8");
  const css = readFileSync("src/web/styles.css", "utf8");
  assert.match(src, /profile-avatar-block/);
  assert.match(src, /<span className="profile-edit-text">edit<\/span>/);
  assert.doesNotMatch(src, /avatar-edit/);
  assert.match(src, /showProfileSettings/);
  assert.match(src, /Pengaturan Profil/);
  assert.match(src, /Identitas user/);
  assert.match(css, /\.profile-avatar-block \.avatar\{[^}]*width:76px;height:76px/);
  assert.match(css, /\.profile-edit-text\{[^}]*background:none/);
});
test("keamanan akun pindah dari menu Pengaturan ke halaman profil user", () => {
  const src = readFileSync("src/web/pages/Profile.tsx", "utf8");
  assert.doesNotMatch(src, /"security",\s*<ShieldIcon \/>,\s*"Keamanan akun"/);
  assert.match(src, /profile-security-title">Keamanan akun/);
  assert.match(src, /\{securityPanel\}/);
  assert.match(src, /Ganti kata sandi/);
  assert.doesNotMatch(src, /Keamanan lanjutan/);
  assert.doesNotMatch(src, /<AccountSecurity/);
  assert.match(src, /profile-identity-form/);
  assert.match(src, /Simpan identitas/);
  assert.match(src, /api\.patch<\{ name: string; username: string \}>\("\/api\/profile"/);
});
