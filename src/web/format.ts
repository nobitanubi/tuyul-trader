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
  rendah: "Risiko rendah",
  sedang: "Risiko sedang",
  tinggi: "Risiko tinggi",
};
