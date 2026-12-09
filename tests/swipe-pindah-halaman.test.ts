import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PAGE_SWIPE_EXCLUDED_SELECTOR,
  tabForPageSwipe,
} from "../src/web/page-swipe";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const app = readFileSync(join(root, "src/web/App.tsx"), "utf8");
const tabs = ["dashboard", "analitik", "bot", "transaksi", "profil"] as const;

describe("swipe pindah halaman mengikuti nav bawah", () => {
  it("swipe kiri ke halaman berikutnya, kanan ke sebelumnya", () => {
    assert.equal(tabForPageSwipe(tabs, "dashboard", -90, 8, 220), "analitik");
    assert.equal(tabForPageSwipe(tabs, "analitik", -90, -8, 220), "bot");
    assert.equal(tabForPageSwipe(tabs, "bot", -90, 0, 220), "transaksi");
    assert.equal(tabForPageSwipe(tabs, "transaksi", -90, 0, 220), "profil");
    assert.equal(tabForPageSwipe(tabs, "profil", 90, 0, 220), "transaksi");
    assert.equal(tabForPageSwipe(tabs, "bot", 90, 0, 220), "analitik");
  });

  it("ujung urutan tidak memutar balik", () => {
    assert.equal(tabForPageSwipe(tabs, "dashboard", 90, 0, 220), null);
    assert.equal(tabForPageSwipe(tabs, "profil", -90, 0, 220), null);
  });

  it("gerakan pendek, lambat, atau dominan vertikal tidak pindah", () => {
    assert.equal(tabForPageSwipe(tabs, "bot", -40, 0, 220), null);
    assert.equal(tabForPageSwipe(tabs, "bot", -90, 0, 900), null);
    assert.equal(tabForPageSwipe(tabs, "bot", -90, 80, 220), null);
    assert.equal(tabForPageSwipe(tabs, "bot", -20, -120, 220), null);
  });

  it("gestur komponen lain dikecualikan dari swipe halaman", () => {
    for (const selector of [
      ".bot-swap-wrap",
      ".bot-chart",
      ".chart-card",
      ".asset-modal-backdrop",
      '[aria-modal="true"]',
      "input",
      '[role="slider"]',
      ".custom-select",
      ".chip-row.scroll-x",
    ]) {
      assert.ok(PAGE_SWIPE_EXCLUDED_SELECTOR.includes(selector), selector);
    }
    assert.match(app, /isPageSwipeExcludedTarget\(event\.target\)/);
    assert.match(app, /document\.querySelector\('\[aria-modal="true"\]'\)/);
    assert.match(app, /event\.touches\.length !== 1/);
    assert.match(app, /Math\.abs\(dy\) > 24 && Math\.abs\(dy\) > Math\.abs\(dx\)/);
    assert.match(app, /onTouchCancel=\{onPageTouchCancel\}/);
  });

  it("urutan swipe sama persis dengan urutan nav bawah", () => {
    assert.match(
      app,
      /const TABS[\s\S]*?"dashboard"[\s\S]*?"analitik"[\s\S]*?"bot"[\s\S]*?"transaksi"[\s\S]*?"profil"/,
    );
    assert.match(app, /tabForPageSwipe\(\s*TABS\.map\(\(item\) => item\.key\)/);
  });
});
