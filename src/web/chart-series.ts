export interface ChartPoint { ts: string; price: number }
export interface ChartCandle { ts: string; close: number }

const MINUTE_MS = 60_000;
export const CHART_WINDOW_MS = 60 * MINUTE_MS;

const bucketOf = (ms: number) => Math.floor(ms / MINUTE_MS) * MINUTE_MS;

/**
 * Simpan maksimal satu titik live per menit (yang terbaru).
 * Polling 1 detik tidak boleh mengubah grafik 60 candle menjadi
 * ratusan titik detik yang mendistorsi bentuk/indikator dan
 * membuat candle lama tetap mendominasi jendela.
 */
export function mergeLivePoint(previous: ChartPoint[], point: ChartPoint): ChartPoint[] {
  const pointMs = new Date(point.ts).getTime();
  if (!Number.isFinite(pointMs) || !Number.isFinite(point.price) || point.price <= 0) return previous;
  const cutoff = pointMs - CHART_WINDOW_MS;
  const byBucket = new Map<number, ChartPoint>();
  for (const item of previous) {
    const ms = new Date(item.ts).getTime();
    if (Number.isFinite(ms) && ms >= cutoff) byBucket.set(bucketOf(ms), item);
  }
  byBucket.set(bucketOf(pointMs), point);
  return [...byBucket.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, item]) => item)
    .slice(-61);
}

/**
 * Bentuk seri tepat 60 menit terakhir dari waktu referensi server.
 * Candle/titik lebih tua dibuang, titik live menggantikan close
 * menit berjalan, dan data basi (>2 menit dari referensi) tidak
 * ditampilkan sebagai pola lama.
 */
export function buildChartSeries(
  candles: ChartCandle[],
  livePoints: ChartPoint[],
  referenceMs: number,
): ChartPoint[] {
  if (!Number.isFinite(referenceMs)) return [];
  const cutoff = referenceMs - CHART_WINDOW_MS;
  const byBucket = new Map<number, ChartPoint>();
  for (const candle of candles) {
    const ms = new Date(candle.ts).getTime();
    if (Number.isFinite(ms) && ms >= cutoff && Number.isFinite(candle.close) && candle.close > 0) {
      byBucket.set(bucketOf(ms), { ts: candle.ts, price: candle.close });
    }
  }
  for (const point of livePoints) {
    const ms = new Date(point.ts).getTime();
    if (Number.isFinite(ms) && ms >= cutoff && Number.isFinite(point.price) && point.price > 0) {
      byBucket.set(bucketOf(ms), point);
    }
  }
  const series = [...byBucket.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, item]) => item)
    .slice(-61);
  const latestMs = series.length ? new Date(series[series.length - 1].ts).getTime() : 0;
  return latestMs >= referenceMs - 2 * MINUTE_MS ? series : [];
}
