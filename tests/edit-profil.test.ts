import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
test("blok foto dan teks edit membuka halaman pengaturan profil", () => {
  const src = readFileSync("src/web/pages/Profile.tsx", "utf8");
  const css = readFileSync("src/web/styles.css", "utf8");
  assert.match(src, /profile-avatar-block/);
  assert.match(src, /<span className="profile-edit-text">edit profil<\/span>/);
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
  assert.match(src, /<AccountSecurity username=\{data\.username \?\? data\.name\} onDeleted=\{onLogout\} \/>/);
  const security = readFileSync("src/web/components/AccountSecurity.tsx", "utf8");
  for (const label of ["Kode pemulihan", "2FA (TOTP)", "Sesi login", "Riwayat login", "Data pribadi", "Hapus akun"]) {
    assert.match(security, new RegExp(label.replace(/[()]/g, "\\$&")));
  }
  assert.match(src, /profile-identity-form/);
  assert.match(src, /Simpan identitas/);
  assert.match(src, /api\.patch<\{ name: string; username: string \}>\("\/api\/profile"/);
});
