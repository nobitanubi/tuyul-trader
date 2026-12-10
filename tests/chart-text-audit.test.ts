import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";

const ui = readFileSync("src/web/components/ui.tsx", "utf8");
const botChart = readFileSync("src/web/components/BotActionChart.tsx", "utf8");
const css = readFileSync("src/web/styles.css", "utf8");

test("label grafik 24 jam HTML terbaca, maks 5, Sekarang tidak kepotong", () => {
  assert.match(ui, /chart-axis-labels perf24-axis/);
  assert.match(ui, /hourOf\(pt\.label\) % 6 === 0/);
  assert.match(ui, /<small>Sekarang<\/small>/);
  assert.doesNotMatch(ui, /chart-now-label|chart-label-hour/);
  assert.match(css, /\.chart-axis-labels\{[^}]*font-size:\.8rem/);
});

test("grafik analitik dan bot memakai label HTML, bukan teks SVG kecil", () => {
  assert.match(ui, /className="chart-axis-labels"/);
  assert.match(botChart, /bot-chart-y-labels/);
  assert.match(botChart, /bot-chart-time-labels/);
  assert.doesNotMatch(botChart, /<text[^>]*className="chart-label"/);
  assert.doesNotMatch(css, /font-size:\s*[78](?:\.5)?px/);
});

test("tidak ada teks SVG di grafik mana pun (anti gepeng skala non-uniform)", () => {
  // Audit semua komponen/halaman: 24 jam, bot penuh/mini, analitik,
  // donat, backtest, tutorial, /ctrl. SVG hanya geometri; semua teks
  // grafik harus HTML agar proporsi font normal di semua lebar.
  const dirs = ["src/web/components", "src/web/pages"];
  for (const dir of dirs) {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".tsx")) continue;
      const src = readFileSync(`${dir}/${name}`, "utf8");
      assert.doesNotMatch(src, /<text[\s>]/, `${dir}/${name} masih punya teks SVG`);
      assert.doesNotMatch(src, /<tspan[\s>]/, `${dir}/${name} masih punya tspan SVG`);
    }
  }
  // Label 0 grafik 24 jam = overlay HTML, bukan teks SVG.
  assert.match(ui, /className="chart-plot"/);
  assert.match(ui, /className="chart-zero-label"[\s\S]*?>0<\/span>/);
  assert.match(css, /\.chart-zero-label\{position:absolute;[^}]*font-size:\.8rem/);
  assert.doesNotMatch(css, /\.chart-zero-label\{[^}]*fill:/);
  assert.doesNotMatch(css, /\.chart-label\s*\{/);
});

test("catatan backtest berjudul per poin, bahasa sederhana, makna utuh", () => {
  const card = readFileSync("src/web/components/BacktestCard.tsx", "utf8");
  assert.match(card, /Catatan &amp; Asumsi/);
  assert.match(card, /backtest-assumptions-list/);
  for (const title of ["Sumber data", "Biaya transaksi", "Harga yang dinilai", "Kurs & cakupan", "Walk-forward"]) {
    assert.match(card, new RegExp(`title: "${title.replace("&", "&")}"`));
  }
  assert.match(card, /bukan janji hasil berikutnya/);
  assert.match(card, /fee taker 0,10%, spread, dan slippage/);
  assert.match(card, /tidak disimulasikan/);
  assert.match(css, /\.backtest-assumptions-list\{[^}]*display:grid/);
});

test("kartu modal terpakai dipoles tanpa ubah angka/logika", () => {
  const bots = readFileSync("src/web/pages/Bots.tsx", "utf8");
  assert.match(bots, /capital-head-icon/);
  assert.match(bots, /role="progressbar" aria-label="Persentase modal terpakai"/);
  assert.match(bots, /reservedCapitalIdr \/ data\.summary\.accountEquityIdr/);
  assert.match(bots, /open-position-row \$\{bot\.openPosition\?\.direction === "long" \? "is-long" : "is-short"\}/);
  assert.match(bots, /"Long" : "Short"/);
  assert.match(css, /\.capital-progress span\{[^}]*linear-gradient\(90deg,#8b5cf6,#2ee6a8\)/);
  assert.match(css, /\.open-position-row\.is-short\{border-left-color:#fb7185\}/);
});

test("toolbar bot: ikon cari/filter akordeon default tertutup", () => {
  const bots = readFileSync("src/web/pages/Bots.tsx", "utf8");
  assert.match(bots, /const \[showBotFilter, setShowBotFilter\] = useState\(false\)/);
  assert.match(bots, /bot-toolbar-row/);
  assert.match(bots, /aria-controls="bot-search-accordion"/);
  assert.match(bots, /aria-expanded=\{showBotFilter\}/);
  assert.match(bots, /aria-controls="bot-filter-accordion"/);
  assert.match(bots, /\{showBotFilter && \(/);
  assert.doesNotMatch(bots, /Menampilkan|Cari bot/);
  assert.match(css, /\.bot-toolbar-row \.btn-stop-all\{margin-right:auto;/);
});

test("filter Transaksi: Urutan di atas Tanggal/Ekspor", () => {
  const tx = readFileSync("src/web/pages/Transactions.tsx", "utf8");
  const urutan = tx.indexOf('tx-filter-label">Urutan');
  const tanggal = tx.indexOf('tx-filter-label">Tanggal');
  const ekspor = tx.indexOf('tx-filter-label">Ekspor');
  assert.ok(urutan > 0 && urutan < tanggal && tanggal < ekspor);
});

test("badge Stop Darurat kuning-oranye tema dan konsisten kartu", () => {
  assert.match(ui, /badge badge-amber badge-stopped">Stop Darurat · Ditutup/);
  assert.match(css, /\.badge-stopped\{background:rgba\(251,146,60/);
});

test("error grafik awal tidak menampilkan tiga status membingungkan", () => {
  assert.match(botChart, /Grafik bot gagal dimuat\. Data bot tetap tampil/);
  assert.match(botChart, /Aksi terakhir belum termuat/);
  assert.match(botChart, /Grafik belum termuat/);
  assert.doesNotMatch(botChart, /role="alert">\{error\}/);
});
