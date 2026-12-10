import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  TUTORIAL_CATEGORIES,
  TUTORIAL_TOPICS,
  filterTutorialTopics,
} from "../src/web/components/tutorial-content";
import { parseTutorialProgress, tutorialProgressKey } from "../src/web/components/tutorial-progress";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

describe("tutorial lengkap di Bantuan Profil", () => {
  it("mencakup topik wajib dan label fitur belum aktif secara jujur", () => {
    assert.ok(TUTORIAL_CATEGORIES.length >= 7);
    assert.ok(TUTORIAL_TOPICS.length >= 30);
    const ids = new Set(TUTORIAL_TOPICS.map((topic) => topic.id));
    for (const id of [
      "daftar", "masuk-reset", "navigasi", "dashboard-saldo", "pilih-aset",
      "testnet-live", "api-key-testnet", "buat-bot", "strategi-scalping",
      "strategi-grid", "strategi-dca", "risiko-modal-tpsl", "rekomendasi",
      "kartu-grafik-indikator", "pause-stop-darurat", "transaksi", "analitik",
      "backtest", "notifikasi", "pwa-install", "profil-foto", "2fa-qr",
      "paket-gratis-premium", "trial-live", "pembayaran",
      "deposit-withdraw-binance", "troubleshooting", "faq", "glosarium",
      "peringatan-risiko",
    ]) assert.ok(ids.has(id), `topik hilang: ${id}`);

    const all = TUTORIAL_TOPICS.flatMap((topic) => [topic.title, topic.summary, ...topic.steps, ...(topic.tips ?? []), topic.warning ?? ""]).join(" ");
    assert.match(all, /Live global tetap terkunci/);
    assert.match(all, /Trial tidak terbakar/);
    assert.match(all, /Tuyul tidak menampung saldo trading/);
    assert.match(all, /trade-only dengan withdrawal mati/);
    assert.match(all, /bukan AI eksternal dan bukan janji profit/);
    assert.doesNotMatch(all, /verifikasi email|passkey tersedia|order Live berjalan untuk Premium/i);
    for (const topic of TUTORIAL_TOPICS) {
      assert.ok(topic.steps.length >= 4, topic.id);
      assert.ok(TUTORIAL_CATEGORIES.some((cat) => cat.id === topic.category), topic.id);
    }
  });

  it("pencarian multi-kata dan filter kategori bekerja", () => {
    assert.ok(filterTutorialTopics("qris bukti", "semua").some((topic) => topic.id === "pembayaran"));
    assert.ok(filterTutorialTopics("scan qr", "akun").some((topic) => topic.id === "2fa-qr"));
    assert.equal(filterTutorialTopics("qris", "bot").length, 0);
    assert.equal(filterTutorialTopics("", "paket").every((topic) => topic.category === "paket"), true);
  });

  it("progres localStorage tervalidasi per akun", () => {
    assert.equal(tutorialProgressKey("nobi"), "tuyul:tutorial-progress:v1:nobi");
    assert.deepEqual(parseTutorialProgress('{"v":1,"done":["daftar","daftar","tidak-ada",3]}'), ["daftar"]);
    assert.deepEqual(parseTutorialProgress("bukan json"), []);
    assert.deepEqual(parseTutorialProgress(null), []);
  });

  it("Bantuan membuka sub-halaman tutorial, akordeon tertutup default, visual tanpa gambar eksternal", () => {
    const profile = read("src/web/pages/Profile.tsx");
    assert.match(profile, /showTutorial, setShowTutorial\] = useState\(false\)/);
    assert.match(profile, /id="profile-help-row"[\s\S]*?setShowTutorial\(true\)/);
    assert.match(profile, /<TutorialPage[\s\S]*?accountKey=\{accountName\}/);
    assert.doesNotMatch(profile, /menuRow\(\s*"help"/);

    const tutorial = read("src/web/components/Tutorial.tsx");
    assert.match(tutorial, /openTopicId, setOpenTopicId\] = useState<string \| null>\(null\)/);
    assert.match(tutorial, /SearchField/);
    assert.match(tutorial, /chip-row scroll-x tutorial-category-row/);
    assert.match(tutorial, /role="progressbar"/);
    assert.match(tutorial, /CustomCheckbox/);

    const visuals = read("src/web/components/tutorial-visuals.tsx");
    assert.doesNotMatch(visuals, /<img|https?:\/\//);
    assert.match(visuals, /tutorial-fake-qr/);
    assert.match(read("src/web/page-swipe.ts"), /"\.tutorial-page"/);
    assert.match(read("src/web/styles.css"), /\.tutorial-topic-toggle\{/);
  });
});
