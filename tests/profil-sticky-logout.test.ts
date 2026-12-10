import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("Profil tanpa judul halaman, kartu user tidak sticky, Keluar di bawah", () => {
  const profile = readFileSync("src/web/pages/Profile.tsx", "utf8");
  const css = readFileSync("src/web/styles.css", "utf8");

  assert.doesNotMatch(profile, /<h1 className="page-title-big center">Profil<\/h1>/);
  assert.equal((profile.match(/className="btn btn-logout/g) ?? []).length, 1);
  assert.match(profile, /className="btn btn-logout btn-block profile-logout"/);
  assert.ok(profile.indexOf("profile-logout") > profile.indexOf("settings-label"));
  assert.ok(profile.indexOf("profile-logout") > profile.indexOf("Tentang Aplikasi"));
  assert.match(css, /\.profile-page \.profile-head\{position:static\}/);
  assert.doesNotMatch(css, /\.profile-page \.profile-head\{position:sticky/);
});
