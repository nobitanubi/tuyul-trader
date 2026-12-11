// Basis waktu evaluasi strategi (tahap 4): satu definisi bersama
// untuk engine live-paper/testnet, backtest, edge, dan UI.
//
// - Entry/add live HANYA dievaluasi saat candle 1 menit tertutup
//   (bucket [menit, menit+60dtk) selesai). Tick ~2 detik tetap
//   mengawal exit protektif (TP bersih/SL kotor/trailing/manual/
//   Stop Darurat) agar perlindungan tidak menunggu semenit.
// - Backtest interval 1m = basis yang sama (close candle tertutup).
//   Interval lain (5m..1d) adalah timescale BERBEDA: jendela
//   indikator momentum8/SMA5/20/RSI14/vol14 berarti durasi lain,
//   profil entry/grid diskalakan akar waktu, dan hasilnya dilabeli
//   tidak langsung sebanding dengan entry live 1m.
// - Riwayat live menyimpan timestamp bucket tiap sampel. Sampel
//   basi/gap (bot mati berjam-jam) TIDAK disambung seolah berurutan:
//   hanya rentetan bucket berurutan terakhir yang dipakai, sisanya
//   dibuang dan indikator mulai ulang (reset) dari rentetan itu.

export const EVAL_INTERVAL_MS = 60_000;
export const EVAL_INTERVAL_LABEL = "candle 1 menit tertutup";
/** Tick engine dashboard/worker (±2 detik) untuk exit protektif. */
export const TICK_INTERVAL_MS = 2_000;
export const HISTORY_MAX_SAMPLES = 100;

export interface PriceSample {
  price: number;
  /** Awal bucket candle (epoch ms, kelipatan interval). */
  tsMs: number;
}

export const bucketStartMs = (nowMs: number, intervalMs = EVAL_INTERVAL_MS): number =>
  Math.floor(nowMs / intervalMs) * intervalMs;

const validSample = (s: unknown): s is PriceSample =>
  Boolean(s) && typeof s === "object"
  && Number.isFinite((s as PriceSample).price) && (s as PriceSample).price > 0
  && Number.isFinite((s as PriceSample).tsMs) && (s as PriceSample).tsMs > 0;

/**
 * Baca riwayat tersimpan. Format baru: [{price, tsMs}].
 * Format lama number[] tanpa timestamp tidak bisa dipercaya
 * urutan waktunya: bila `legacyAnchorMs` (updated_at baris) ada,
 * sampel lama dianggap bucket 1m berurutan yang berakhir tepat
 * sebelum anchor — lalu aturan gap/basi di bawah tetap berlaku,
 * jadi riwayat lama dari berjam-jam lalu tetap terbuang. Tanpa
 * anchor, riwayat lama dibuang (reset indikator, bukan momentum
 * semu).
 */
export function parsePriceSamples(
  parsed: unknown,
  legacyAnchorMs?: number | null,
  intervalMs = EVAL_INTERVAL_MS,
): PriceSample[] {
  if (!Array.isArray(parsed)) return [];
  if (parsed.length > 0 && parsed.every(validSample)) {
    return [...parsed]
      .map((s) => ({ price: s.price, tsMs: bucketStartMs(s.tsMs, intervalMs) }))
      .sort((a, b) => a.tsMs - b.tsMs)
      .filter((s, i, arr) => i === 0 || s.tsMs !== arr[i - 1].tsMs)
      .slice(-HISTORY_MAX_SAMPLES);
  }
  const legacy = parsed.filter(
    (v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0,
  );
  if (legacy.length === 0 || !legacyAnchorMs || !Number.isFinite(legacyAnchorMs)) return [];
  const lastBucket = bucketStartMs(legacyAnchorMs, intervalMs) - intervalMs;
  return legacy.slice(-HISTORY_MAX_SAMPLES).map((price, i, arr) => ({
    price,
    tsMs: lastBucket - (arr.length - 1 - i) * intervalMs,
  }));
}

/**
 * Hanya rentetan bucket BERURUTAN terakhir yang berakhir di bucket
 * tertutup terbaru (bucket kini - 1 interval) atau bucket kini
 * (parsial). Gap > 1 interval memutus rentetan: sampel sebelum gap
 * dibuang. Sampel lebih tua dari rentetan itu = basi, dibuang.
 */
export function contiguousSamples(
  samples: PriceSample[],
  nowMs: number,
  intervalMs = EVAL_INTERVAL_MS,
): PriceSample[] {
  const currentBucket = bucketStartMs(nowMs, intervalMs);
  const usable = samples
    .filter((s) => validSample(s) && s.tsMs <= currentBucket)
    .sort((a, b) => a.tsMs - b.tsMs);
  if (usable.length === 0) return [];
  const last = usable[usable.length - 1];
  // Sampel terakhir sudah lebih dari 1 bucket tertutup di belakang:
  // seluruh riwayat basi (bot mati), reset.
  if (last.tsMs < currentBucket - intervalMs) return [];
  let start = usable.length - 1;
  while (start > 0 && usable[start].tsMs - usable[start - 1].tsMs === intervalMs) {
    start -= 1;
  }
  return usable.slice(start).slice(-HISTORY_MAX_SAMPLES);
}

export interface TickSampleResult {
  /** Semua sampel rentetan kini (termasuk bucket parsial berjalan). */
  samples: PriceSample[];
  /** Close bucket tertutup (tanpa bucket parsial berjalan). */
  closed: PriceSample[];
  /** True bila tick ini baru saja menutup bucket sebelumnya. */
  justClosed: boolean;
  /** True bila riwayat lama dibuang karena gap/basi pada tick ini. */
  gapReset: boolean;
  currentBucketMs: number;
}

/**
 * Terapkan satu tick harga ke riwayat ber-timestamp: harga tick
 * memperbarui bucket parsial berjalan; bucket sebelumnya menjadi
 * close saat bucket berganti. Gap/basi memutus rentetan lama.
 */
export function applyTickSample(
  previous: PriceSample[],
  price: number,
  nowMs: number,
  intervalMs = EVAL_INTERVAL_MS,
): TickSampleResult {
  const currentBucketMs = bucketStartMs(nowMs, intervalMs);
  const before = contiguousSamples(previous, nowMs, intervalMs);
  const gapReset = previous.length > 0 && before.length < previous.length;
  const samples = [...before];
  const last = samples[samples.length - 1];
  let justClosed = false;
  if (last && last.tsMs === currentBucketMs) {
    samples[samples.length - 1] = { price, tsMs: currentBucketMs };
  } else {
    justClosed = Boolean(last && last.tsMs === currentBucketMs - intervalMs);
    samples.push({ price, tsMs: currentBucketMs });
  }
  const trimmed = samples.slice(-HISTORY_MAX_SAMPLES);
  return {
    samples: trimmed,
    closed: trimmed.filter((s) => s.tsMs < currentBucketMs),
    justClosed,
    gapReset,
    currentBucketMs,
  };
}

/** Volatilitas per interval -> per menit (akar waktu). */
export function volatilityPerMinutePct(
  volatilityPct: number | null | undefined,
  intervalMs: number,
): number | null {
  if (volatilityPct === null || volatilityPct === undefined
    || !Number.isFinite(volatilityPct) || volatilityPct <= 0 || !(intervalMs > 0)) {
    return null;
  }
  return volatilityPct / Math.sqrt(intervalMs / EVAL_INTERVAL_MS);
}

/**
 * Volatilitas per interval evaluasi -> aproksimasi per tick exit
 * (±2 detik) untuk estimasi spread/slippage. Ini yang memisahkan
 * vol candle (indikator/profil) dari vol tick (biaya eksekusi):
 * keduanya tidak lagi dicampur dalam satu angka.
 */
export function volatilityPerTickPct(
  volatilityPct: number | null | undefined,
  intervalMs: number,
  tickMs = TICK_INTERVAL_MS,
): number | null {
  if (volatilityPct === null || volatilityPct === undefined
    || !Number.isFinite(volatilityPct) || volatilityPct <= 0 || !(intervalMs > 0)) {
    return null;
  }
  return volatilityPct * Math.sqrt(tickMs / intervalMs);
}

export const CANDLE_INTERVAL_MS: Record<string, number> = {
  "1m": 60_000, "3m": 180_000, "5m": 300_000, "15m": 900_000,
  "30m": 1_800_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000,
};

export interface TimescaleInfo {
  interval: string;
  intervalMs: number;
  /** True hanya interval 1m: basis sama dengan entry live. */
  comparableToLive: boolean;
  label: string;
}

export function timescaleInfo(interval: string | undefined): TimescaleInfo {
  const key = interval && CANDLE_INTERVAL_MS[interval] ? interval : "1m";
  const intervalMs = CANDLE_INTERVAL_MS[key];
  const comparableToLive = intervalMs === EVAL_INTERVAL_MS;
  return {
    interval: key,
    intervalMs,
    comparableToLive,
    label: comparableToLive
      ? "candle 1m tertutup — basis sama dengan entry live (exit live tetap tiap tick ±2 detik)"
      : `candle ${key} tertutup — timescale berbeda dari entry live 1m; jendela indikator berarti durasi lain dan hasil tidak langsung sebanding dengan live`,
  };
}
