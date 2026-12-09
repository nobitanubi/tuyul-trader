const idr = new Intl.NumberFormat("id-ID", {
  style: "currency",
  currency: "IDR",
  maximumFractionDigits: 0,
});

export function rp(value: number): string {
  return idr.format(Math.round(value));
}

export function rpSigned(value: number): string {
  if (value > 0) return `+${rp(value)}`;
  if (value < 0) return `-${rp(Math.abs(value))}`;
  return rp(0);
}

/** Mata uang hasil konversi saldo aset yang dipilih pengguna. */
export type ConversionCurrency = "idr" | "usd";

/** Nominal dolar: pemisah ribuan titik + desimal koma ala Indonesia. */
export function usd(value: number): string {
  const abs = Math.abs(value);
  if (abs > 0 && abs < 0.0001) return value < 0 ? "-< $0,0001" : "< $0,0001";
  const digits = abs >= 1 || abs === 0 ? 2 : 4;
  const text = abs.toLocaleString("id-ID", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  return `${value < 0 ? "-" : ""}$${text}`;
}

/**
 * Teks saldo hasil konversi. Nilai null berarti harga pair/USDT
 * testnet (atau kurs USD/IDR untuk Rp) tidak tersedia — tampil "—",
 * tidak pernah mengarang angka.
 */
export function convertedBalanceText(
  balance: { valueUsd?: number | null; valueIdr?: number | null },
  currency: ConversionCurrency,
): string {
  const value = currency === "idr" ? balance.valueIdr : balance.valueUsd;
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return currency === "idr" ? rp(value) : usd(value);
}

export function pct(value: number, digits = 1): string {
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toLocaleString("id-ID", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}%`;
}

export function pctPlain(value: number, digits = 1): string {
  return `${value.toLocaleString("id-ID", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}%`;
}

export function num(value: number): string {
  return value.toLocaleString("id-ID");
}

/**
 * Tampilan kolom input nominal Rupiah: pemisah ribuan titik ala
 * Indonesia (mis. 1.000.000) tanpa awalan "Rp". Nol/kosong tampil
 * kosong supaya kolom bisa dikosongkan lalu diketik ulang.
 */
export function formatThousandInput(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "";
  return Math.trunc(value).toLocaleString("id-ID");
}

/**
 * Kebalikan formatThousandInput: ambil digitnya saja sehingga nilai
 * yang terkirim ke server tetap angka murni (mis. "1.000.000" -> 1000000).
 * Teks tempelan berawalan Rp/spasi/koma ikut dibersihkan.
 */
export function parseThousandInput(text: string): number {
  const digits = text.replace(/\D/g, "").slice(0, 15);
  return digits ? Number(digits) : 0;
}

/** Warna angka saldo: hijau bila plus, merah bila minus, netral bila nol. */
export function balanceToneClass(value: number): string {
  return value > 0 ? "pos" : value < 0 ? "neg" : "balance-zero";
}

/** Warna Saldo Realtime bot terhadap modalnya: di atas modal hijau, di bawah modal merah, sama netral. */
export function balanceVsCapitalToneClass(balance: number, capital: number): string {
  return balanceToneClass(balance - capital);
}

/** Jumlah aset kripto (bukan Rupiah): sampai 8 angka desimal. */
export function assetAmount(value: number): string {
  return value.toLocaleString("id-ID", { maximumFractionDigits: 8 });
}

export function dateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("id-ID", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export const strategyLabel: Record<string, string> = {
  scalping: "Scalping",
  dca: "DCA",
  grid: "Grid",
};

export const riskLabel: Record<string, string> = {
  rendah: "Rendah",
  sedang: "Sedang",
  tinggi: "Tinggi",
};

/** Format ringkas ala konsep: Rp12,8jt / Rp520rb / Rp98rb. */
export function rpCompact(value: number): string {
  const abs = Math.abs(value);
  const fmt = (n: number) =>
    n.toLocaleString("id-ID", { maximumFractionDigits: 1 });
  if (abs >= 1_000_000) return `Rp ${fmt(value / 1_000_000)}jt`;
  if (abs >= 1_000) return `Rp ${fmt(value / 1_000)}rb`;
  return rp(value);
}

export function rpCompactSigned(value: number): string {
  if (value > 0) return `+${rpCompact(value)}`;
  if (value < 0) return `-${rpCompact(Math.abs(value))}`;
  return rpCompact(0);
}

/** "Hari ini, 14:32" / "Kemarin, 22:47" / tanggal singkat. */
export function relativeDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const time = d.toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" });
  const today = new Date();
  const startToday = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const startDay = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const diffDays = Math.round((startToday.getTime() - startDay.getTime()) / 86_400_000);
  if (diffDays === 0) return `Hari ini, ${time}`;
  if (diffDays === 1) return `Kemarin, ${time}`;
  return `${d.toLocaleDateString("id-ID", { day: "numeric", month: "short" })}, ${time}`;
}
