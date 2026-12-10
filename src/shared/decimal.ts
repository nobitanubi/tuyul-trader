// Aritmetika desimal aman berbasis BigInt (tanpa float untuk qty/
// nominal order): parse string/number ke unit integer berskala,
// floor ke stepSize/desimal, dan format string desimal persis.

export interface Decimal {
  units: bigint;
  scale: number;
}

export function parseDecimal(value: string | number): Decimal | null {
  const text = typeof value === "number"
    ? (Number.isFinite(value) ? expandExponential(String(value)) : null)
    : value.trim();
  if (text === null || !/^-?\d+(\.\d+)?$/.test(text)) return null;
  const negative = text.startsWith("-");
  const [whole, frac = ""] = text.replace("-", "").split(".");
  const units = BigInt(whole + frac) * (negative ? -1n : 1n);
  return { units, scale: frac.length };
}

function expandExponential(text: string): string | null {
  const match = /^(-?\d+(?:\.\d+)?)[eE]([+-]?\d+)$/.exec(text);
  if (!match) return text;
  const exp = Number(match[2]);
  if (!Number.isInteger(exp) || Math.abs(exp) > 100) return null;
  const negative = match[1].startsWith("-");
  const digits = match[1].replace("-", "").replace(".", "");
  const fracLen = (match[1].split(".")[1] ?? "").length;
  const point = digits.length - fracLen + exp;
  let out: string;
  if (point <= 0) out = `0.${"0".repeat(-point)}${digits}`;
  else if (point >= digits.length) out = digits + "0".repeat(point - digits.length);
  else out = `${digits.slice(0, point)}.${digits.slice(point)}`;
  return (negative ? "-" : "") + out;
}

export function formatDecimal(dec: Decimal): string {
  const negative = dec.units < 0n;
  const digits = (negative ? -dec.units : dec.units).toString().padStart(dec.scale + 1, "0");
  const whole = dec.scale ? digits.slice(0, -dec.scale) : digits;
  const frac = dec.scale ? digits.slice(-dec.scale).replace(/0+$/, "") : "";
  return `${negative ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

function rescale(dec: Decimal, scale: number): bigint {
  if (scale >= dec.scale) return dec.units * 10n ** BigInt(scale - dec.scale);
  const divisor = 10n ** BigInt(dec.scale - scale);
  // Floor (ke bawah), bukan trunc, untuk nilai negatif.
  const q = dec.units / divisor;
  return dec.units % divisor !== 0n && dec.units < 0n ? q - 1n : q;
}

/** Floor qty ke kelipatan stepSize, hasil string desimal persis. */
export function floorToStep(quantity: string | number, stepSize: string | number): string {
  const qty = parseDecimal(quantity);
  const step = parseDecimal(stepSize);
  if (!qty || !step || step.units <= 0n || qty.units <= 0n) return "0";
  const scale = Math.max(qty.scale, step.scale);
  const qtyUnits = rescale(qty, scale);
  const stepUnits = rescale(step, scale);
  const steps = qtyUnits / stepUnits;
  return formatDecimal({ units: steps * stepUnits, scale });
}

/** Floor ke N desimal, hasil string (mis. quoteOrderQty 2 desimal). */
export function floorToDecimals(value: string | number, decimals: number): string {
  const dec = parseDecimal(value);
  if (!dec) return "0";
  return formatDecimal({ units: rescale(dec, decimals), scale: decimals });
}

/** Bulatkan ke N desimal (half away from zero) sebagai number. */
export function roundToDecimals(value: number, decimals: number): number {
  if (!Number.isFinite(value)) return value;
  const dec = parseDecimal(value);
  if (!dec) return value;
  if (dec.scale <= decimals) return value;
  const divisor = 10n ** BigInt(dec.scale - decimals);
  const negative = dec.units < 0n;
  const abs = negative ? -dec.units : dec.units;
  const rounded = (abs + divisor / 2n) / divisor;
  return Number(formatDecimal({ units: negative ? -rounded : rounded, scale: decimals }));
}

export function compareDecimal(a: string | number, b: string | number): number {
  const da = parseDecimal(a); const db = parseDecimal(b);
  if (!da || !db) return Number.NaN;
  const scale = Math.max(da.scale, db.scale);
  const ua = rescale(da, scale); const ub = rescale(db, scale);
  return ua < ub ? -1 : ua > ub ? 1 : 0;
}

/** Hasil kali desimal persis sebagai string. */
export function multiplyDecimal(a: string | number, b: string | number): string {
  const da = parseDecimal(a); const db = parseDecimal(b);
  if (!da || !db) return "0";
  return formatDecimal({ units: da.units * db.units, scale: da.scale + db.scale });
}
