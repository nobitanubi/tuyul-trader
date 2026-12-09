/** Input modal/top up: tampil pemisah ribuan titik, terkirim angka murni. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { formatThousandInput, parseThousandInput } from "../src/web/format";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => readFileSync(join(root, rel), "utf8");

describe("format pemisah ribuan input modal", () => {
  it("menampilkan titik pemisah ribuan ala Indonesia", () => {
    assert.equal(formatThousandInput(500), "500");
    assert.equal(formatThousandInput(250_000), "250.000");
    assert.equal(formatThousandInput(1_000_000), "1.000.000");
    assert.equal(formatThousandInput(12_345_678), "12.345.678");
    // Nol/kosong tampil kosong agar kolom bisa diketik ulang dari awal.
    assert.equal(formatThousandInput(0), "");
  });

  it("parse kembali ke angka murni untuk dikirim ke server", () => {
    assert.equal(parseThousandInput("1.000.000"), 1_000_000);
    assert.equal(parseThousandInput("250000"), 250_000);
    assert.equal(parseThousandInput("Rp 1.500.000"), 1_500_000);
    assert.equal(parseThousandInput(""), 0);
    assert.equal(parseThousandInput("abc"), 0);
    // Bolak-balik format <-> parse tidak mengubah nilai.
    for (const value of [1, 999, 1_000, 250_000, 1_000_000, 98_765_432]) {
      assert.equal(parseThousandInput(formatThousandInput(value)), value);
    }
  });

  it("dipakai di buat bot, modal pengaturan bot (Atur & Detail), dan top up; tidak ada input number modal tersisa", () => {
    const bots = read("src/web/pages/Bots.tsx");
    assert.match(bots, /<MoneyInput value=\{capital\} onChange=\{setCapital\}/);
    assert.match(bots, /<MoneyInput value=\{editCapital\} onChange=\{setEditCapital\}/);
    assert.doesNotMatch(bots, /type="number"/);
    // Nilai terkirim tetap angka murni dari state numerik.
    assert.match(bots, /capitalIdr: Math\.round\(capital\)/);
    assert.match(bots, /capitalIdr: Math\.round\(editCapital\)/);

    const dash = read("src/web/pages/Dashboard.tsx");
    assert.match(dash, /<MoneyInput value=\{amount\} onChange=\{setAmount\}/);
    assert.doesNotMatch(dash, /type="number"/);
    assert.match(dash, /amountIdr: Math\.round\(amount\)/);

    const input = read("src/web/components/MoneyInput.tsx");
    assert.match(input, /formatThousandInput\(value\)/);
    assert.match(input, /parseThousandInput\(raw\)/);
    assert.match(input, /inputMode="numeric"/);
  });
});
