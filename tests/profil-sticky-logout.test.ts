import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("Profil tanpa judul halaman dan Keluar di kanan kartu user sticky", () => {
  const profile = readFileSync("src/web/pages/Profile.tsx", "utf8");
  const css = readFileSync("src/web/styles.css", "utf8");
  const ui = readFileSync("src/web/components/ui.tsx", "utf8");

  assert.doesNotMatch(profile, /<h1 className="page-title-big center">Profil<\/h1>/);
  assert.equal((profile.match(/className="btn btn-logout/g) ?? []).length, 1);
  assert.match(profile, /className="btn btn-logout profile-logout"/);
  assert.ok(profile.indexOf("profile-logout") < profile.indexOf("settings-label"));
  assert.match(css, /\.profile-page \.profile-head\{position:sticky;top:calc\(var\(--app-header-height,104px\) \+ 8px\);z-index:35\}/);
  assert.match(ui, /--app-header-height/);
  assert.match(ui, /new ResizeObserver\(updateHeight\)/);
});
