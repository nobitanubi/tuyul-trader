import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const login = readFileSync(join(root, "src/web/pages/Login.tsx"), "utf8");
const styles = readFileSync(join(root, "src/web/styles.css"), "utf8");

describe("halaman login/daftar dua tab", () => {
  it("tab Masuk/Daftar aksesibel dan bisa keyboard", () => {
    assert.match(login, /role="tablist"[\s\S]*?aria-label="Masuk atau daftar"/);
    assert.match(login, /role="tab"[\s\S]*?aria-selected=\{selected\}/);
    assert.match(login, /aria-controls=\{panelId\}/);
    assert.match(login, /tabIndex=\{selected \? 0 : -1\}/);
    assert.match(login, /role="tabpanel"[\s\S]*?aria-labelledby=/);
    for (const key of ["ArrowRight", "ArrowLeft", "Home", "End"]) {
      assert.match(login, new RegExp(`event\\.key === "${key}"`));
    }
    assert.match(login, /label: "Masuk"/);
    assert.match(login, /label: "Daftar"/);
    assert.doesNotMatch(login, /Belum punya akun\? Daftar|Sudah punya akun\? Masuk/);
  });

  it("alur auth lama tetap utuh", () => {
    for (const path of ["/api/auth/login", "/api/auth/register", "/api/auth/reset-password"]) {
      assert.match(login, new RegExp(path.replaceAll("/", "\\/")));
    }
    assert.match(login, /requiresTotp/);
    assert.match(login, /Kode 2FA \/ kode pemulihan/);
    assert.match(login, /acceptTerms/);
    assert.match(login, /<LegalText \/>/);
    assert.match(login, /newRecoveryCodes/);
    assert.match(login, /PasswordField/);
    assert.match(login, /aria-busy=\{busy\}/);
    assert.match(login, /role="alert"/);
  });

  it("visual tab responsif dan reduced-motion", () => {
    assert.match(styles, /\.login-tabs\{/);
    assert.match(styles, /\.login-tabs\[data-active="register"\] \.login-tab-indicator/);
    assert.match(styles, /@media \(max-width:420px\)[\s\S]*?\.login-card/);
    assert.match(styles, /@media \(prefers-reduced-motion:reduce\)[\s\S]*?\.login-tab-indicator/);
  });
});
