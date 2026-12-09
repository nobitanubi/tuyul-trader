import { useLayoutEffect, useRef } from "react";
import { formatThousandInput, parseThousandInput } from "../format";

/**
 * Kolom input nominal Rupiah (modal/top up): tampil dengan pemisah
 * ribuan titik ala Indonesia saat mengetik (mis. 1.000.000), tetapi
 * nilai yang diteruskan ke pemanggil tetap angka murni.
 * Posisi kursor dipertahankan berdasarkan jumlah digit di kirinya,
 * supaya menyisip/menghapus di tengah angka tidak melompat ke akhir.
 */
export function MoneyInput({
  value,
  onChange,
  placeholder,
}: {
  value: number;
  onChange: (value: number) => void;
  placeholder?: string;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const caretDigitsRef = useRef<number | null>(null);
  const display = formatThousandInput(value);

  useLayoutEffect(() => {
    const input = inputRef.current;
    const caretDigits = caretDigitsRef.current;
    if (!input || caretDigits === null || document.activeElement !== input) return;
    caretDigitsRef.current = null;
    const pos = caretPosition(display, caretDigits);
    input.setSelectionRange(pos, pos);
  }, [display]);

  return (
    <input
      ref={inputRef}
      type="text"
      inputMode="numeric"
      autoComplete="off"
      pattern="[0-9.]*"
      placeholder={placeholder}
      value={display}
      onChange={(e) => {
        const raw = e.target.value;
        const caret = e.target.selectionStart ?? raw.length;
        const caretDigits = raw.slice(0, caret).replace(/\D/g, "").length;
        caretDigitsRef.current = caretDigits;
        const parsed = parseThousandInput(raw);
        // Rapikan tampilan seketika (juga saat nilai tidak berubah,
        // mis. mengetik huruf/titik, agar karakter itu tidak tertinggal).
        const formatted = formatThousandInput(parsed);
        if (e.target.value !== formatted) e.target.value = formatted;
        const pos = caretPosition(formatted, caretDigits);
        e.target.setSelectionRange(pos, pos);
        onChange(parsed);
      }}
    />
  );
}

/** Posisi kursor sesudah `caretDigits` digit pertama pada teks terformat. */
function caretPosition(formatted: string, caretDigits: number): number {
  let seen = 0;
  for (let i = 0; i < formatted.length; i += 1) {
    if (seen === caretDigits) return i;
    if (/\d/.test(formatted[i])) seen += 1;
  }
  return formatted.length;
}
