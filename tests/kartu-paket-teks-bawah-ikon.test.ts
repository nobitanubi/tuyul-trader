/**
 * Kartu paket modal langganan: nama + deskripsi berada di bawah ikon
 * dan memakai lebar penuh kartu; badge status tetap di kanan atas.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const profile = readFileSync(join(root, "src/web/pages/Profile.tsx"), "utf8");
const css = readFileSync(join(root, "src/web/styles.css"), "utf8");

describe("kartu paket: teks di bawah ikon", () => {
  it("tiga kartu memakai struktur ikon, nama/deskripsi, lalu badge", () => {
    assert.equal(profile.match(/className="subscription-option-head"/g)?.length, 3);
    assert.equal(profile.match(/className="subscription-option-icon"/g)?.length, 3);
    assert.match(profile, /<RobotIcon \/><\/span>\s*<div>\s*<h3>\{gratisPkg\?\.name/);
    assert.match(profile, /<LockIcon \/><\/span>\s*<div>\s*<h3>\{trialPkg\?\.name/);
    assert.match(profile, /<CrownIcon \/><\/span>\s*<div>\s*<h3>\{premiumPkg\?\.name/);
  });

  it("ikon dan badge sebaris di atas, teks memenuhi baris bawah", () => {
    assert.match(css, /\.subscription-option-head\{display:grid;grid-template-columns:minmax\(0,1fr\) auto;/);
    assert.match(css, /\.subscription-option-head>div\{grid-column:1\/-1;grid-row:2;width:100%;min-width:0\}/);
    assert.match(css, /\.subscription-option-icon\{grid-column:1;grid-row:1;justify-self:start;/);
    assert.match(css, /\.subscription-active-badge\{grid-column:2;grid-row:1;justify-self:end;align-self:start;/);
  });

  it("nama dan deskripsi tidak dipaksa pecah per kata sempit", () => {
    assert.match(css, /\.subscription-option-head h3\{[^}]*overflow-wrap:break-word\}/);
    assert.match(css, /\.subscription-option-head p\{[^}]*overflow-wrap:break-word\}/);
    assert.doesNotMatch(css, /\.subscription-option-head>div\{flex:1;/);
  });
});
