import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
function tsxFiles(dir: string): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return tsxFiles(path);
    return entry.name.endsWith(".tsx") ? [path] : [];
  });
}

describe("komponen custom pengganti bawaan browser", () => {
  it("tidak ada select/checkbox/search/number/confirm/alert/prompt native di UI", () => {
    const all = tsxFiles("src/web").map(read).join("\n");
    assert.doesNotMatch(all, /<select[\s>]/);
    assert.doesNotMatch(all, /type="(?:checkbox|radio|search|number|date|time|range|color)"/);
    assert.doesNotMatch(all, /window\.(?:confirm|alert|prompt)\s*\(/);
    assert.doesNotMatch(all, /\stitle=/);
    assert.equal((all.match(/type="file"/g) ?? []).length, 3, "picker foto profil + QRIS owner + bukti pembayaran");
  });

  it("dropdown, checkbox, dialog, angka, pencarian, kata sandi custom aksesibel", () => {
    const controls = read("src/web/components/controls.tsx");
    for (const text of [
      "CustomSelect",
      'role="listbox"',
      'role="option"',
      "aria-activedescendant",
      "CustomCheckbox",
      'role="checkbox"',
      "ConfirmDialog",
      'role="alertdialog"',
      "NumberField",
      "SearchField",
      "PasswordField",
    ]) assert.ok(controls.includes(text), text);
    const css = read("src/web/styles.css");
    assert.match(css, /::-webkit-search-cancel-button/);
    assert.match(css, /::-webkit-inner-spin-button/);
    assert.match(css, /scrollbar-width: thin/);
  });
});

describe("install PWA custom", () => {
  it("prompt browser, panduan iOS, tutup/tunda, sembunyi standalone", () => {
    const prompt = read("src/web/components/PwaInstallPrompt.tsx");
    for (const text of [
      "beforeinstallprompt",
      "appinstalled",
      "display-mode: standalone",
      "navigator as Navigator & { standalone?: boolean }",
      "Tambahkan ke Layar Utama",
      "SESSION_CLOSE_KEY",
      "SNOOZE_MS",
      ">Nanti</button>",
      "Install Tuyul Trader",
    ]) assert.ok(prompt.includes(text), text);
    assert.match(read("src/web/App.tsx"), /<PwaInstallPrompt \/>/);
  });

  it("manifest dan ikon install tersedia", () => {
    const manifest = JSON.parse(read("public/manifest.webmanifest"));
    assert.equal(manifest.display, "standalone");
    assert.ok(manifest.icons.some((icon: any) => icon.sizes === "192x192"));
    assert.ok(manifest.icons.some((icon: any) => icon.sizes === "512x512"));
    for (const icon of ["public/icon-192.png", "public/icon-512.png", "public/apple-touch-icon.png"]) {
      assert.ok(existsSync(join(root, icon)), icon);
    }
    assert.match(read("index.html"), /apple-touch-icon/);
  });
});
