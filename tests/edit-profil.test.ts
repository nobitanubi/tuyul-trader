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
  assert.doesNotMatch(src, /profile-security-title">Keamanan akun/);
  assert.match(src, /\{securityPanel\}/);
  assert.match(src, /Ganti kata sandi/);
  assert.doesNotMatch(src, /Keamanan lanjutan/);
  assert.match(src, /<AccountSecurity username=\{data\.username \?\? data\.name\} onDeleted=\{onLogout\} onNotice=\{setNotice\} \/>/);
  const security = readFileSync("src/web/components/AccountSecurity.tsx", "utf8");
  assert.match(security, /onNotice\(await action\(\)\)/);
  assert.doesNotMatch(security.split("export function NotificationSettings")[0], /notice ok/);
  assert.match(security, /className="delete-account"/);
  const css = readFileSync("src/web/styles.css", "utf8");
  assert.match(css, /\.btn:disabled \{ opacity: \.55; cursor: not-allowed; \}/);
  assert.match(css, /\.btn\[aria-busy="true"\]:disabled \{ cursor: wait; \}/);
  assert.match(css, /\.delete-account p\{margin-bottom:24px\}/);
  assert.match(css, /\.delete-account \.field\{gap:10px;margin-top:0\}/);
  assert.match(css, /\.delete-account \.btn\{[^}]*margin-top:20px/);
  for (const label of ["Kode pemulihan", "2FA (TOTP)", "Sesi login", "Riwayat login", "Data pribadi", "Hapus akun"]) {
    assert.match(security, new RegExp(label.replace(/[()]/g, "\\$&")));
  }
  assert.match(src, /profile-identity-form/);
  assert.match(css, /\.profile-identity-form\{--identity-photo-size:168px;grid-template-columns:var\(--identity-photo-size\) minmax\(0,1fr\)/);
  assert.match(css, /\.profile-identity-form \.profile-settings-photo\{[^}]*width:var\(--identity-photo-size\);height:var\(--identity-photo-size\)/);
  assert.match(css, /--identity-photo-size:clamp\(146px,43vw,164px\)/);
  assert.match(css, /\.profile-settings-photo \.profile-edit-text\{position:absolute;top:calc\(var\(--identity-photo-size\) \+ 5px\)/);
  assert.match(src, /Simpan identitas/);
  assert.match(src, /api\.patch<\{ name: string; username: string \}>\("\/api\/profile"/);
});
