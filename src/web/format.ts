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

/** Warna angka saldo: hijau bila plus, merah bila minus, netral bila nol. */
export function balanceToneClass(value: number): string {
  return value > 0 ? "pos" : value < 0 ? "neg" : "balance-zero";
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
