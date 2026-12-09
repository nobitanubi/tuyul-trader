// Analitik lanjutan murni dari transaksi nyata (tanpa angka karangan).
export interface AnalyticsTx {
  id: number; bot_id: number | null; pair: string; side: string;
  amount_idr: number; created_at: string; quantity?: number | null;
}
export interface AnalyticsBot { id: number; pair: string; strategy: string }
const CLOSED = new Set(['SELL', 'STOP_LOSS', 'COVER', 'COVER_STOP_LOSS']);
const OPEN = new Set(['BUY', 'SHORT']);
const round2 = (n: number) => Math.round(n * 100) / 100;
const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

export function advancedAnalytics(
  allTxs: AnalyticsTx[], periodTxs: AnalyticsTx[], bots: AnalyticsBot[],
) {
  const closed = periodTxs.filter((t) => CLOSED.has(t.side));
  const wins = closed.filter((t) => t.amount_idr > 0);
  const losses = closed.filter((t) => t.amount_idr < 0);
  const avg = (xs: AnalyticsTx[]) => xs.length ? Math.round(xs.reduce((s, t) => s + t.amount_idr, 0) / xs.length) : null;

  // Holding time FIFO per bot+pair dari seluruh riwayat (pembuka bisa
  // sebelum periode), hanya penutupan di dalam periode yang dihitung.
  const periodIds = new Set(closed.map((t) => t.id));
  const queues = new Map<string, { at: number; qty: number }[]>();
  const holdingMinutes: number[] = [];
  let unmatchedCloses = 0;
  for (const t of [...allTxs].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id - b.id)) {
    const key = `${t.bot_id ?? 'none'}:${t.pair}`;
    if (OPEN.has(t.side)) {
      const q = queues.get(key) ?? [];
      q.push({ at: Date.parse(t.created_at), qty: Math.abs(t.quantity ?? 0) || Number.POSITIVE_INFINITY });
      queues.set(key, q);
    } else if (CLOSED.has(t.side)) {
      const q = queues.get(key) ?? [];
      let need = Math.abs(t.quantity ?? 0) || Number.POSITIVE_INFINITY;
      let matchedAt: number | null = null;
      while (q.length && need > 0) {
        const head = q[0];
        matchedAt ??= head.at;
        const take = Math.min(head.qty, need);
        head.qty -= take; need -= take;
        if (head.qty <= 1e-12) q.shift();
        if (!Number.isFinite(need)) { q.length = 0; break; }
      }
      if (periodIds.has(t.id)) {
        if (matchedAt !== null && Number.isFinite(matchedAt)) {
          holdingMinutes.push(Math.max(0, (Date.parse(t.created_at) - matchedAt) / 60_000));
        } else unmatchedCloses += 1;
      }
    }
  }

  const botById = new Map(bots.map((b) => [b.id, b]));
  const group = (keyOf: (t: AnalyticsTx) => string, labelOf: (t: AnalyticsTx) => string) => {
    const map = new Map<string, { key: string; label: string; closedTrades: number; profitIdr: number; wins: number }>();
    for (const t of closed) {
      const key = keyOf(t);
      const row = map.get(key) ?? { key, label: labelOf(t), closedTrades: 0, profitIdr: 0, wins: 0 };
      row.closedTrades += 1; row.profitIdr += t.amount_idr; if (t.amount_idr > 0) row.wins += 1;
      map.set(key, row);
    }
    return [...map.values()].map((r) => ({
      ...r,
      winRate: r.closedTrades ? round2((r.wins / r.closedTrades) * 100) : 0,
      expectancyIdr: r.closedTrades ? Math.round(r.profitIdr / r.closedTrades) : 0,
    })).sort((a, b) => b.profitIdr - a.profitIdr);
  };

  const buckets = [
    { label: '≤ -Rp100rb', test: (v: number) => v <= -100_000 },
    { label: '-Rp100rb s.d. -Rp10rb', test: (v: number) => v > -100_000 && v <= -10_000 },
    { label: '-Rp10rb s.d. <Rp0', test: (v: number) => v > -10_000 && v < 0 },
    { label: 'Rp0', test: (v: number) => v === 0 },
    { label: '>Rp0 s.d. Rp10rb', test: (v: number) => v > 0 && v <= 10_000 },
    { label: '>Rp10rb s.d. Rp100rb', test: (v: number) => v > 10_000 && v <= 100_000 },
    { label: '> Rp100rb', test: (v: number) => v > 100_000 },
  ].map((b) => ({ label: b.label, count: closed.filter((t) => b.test(t.amount_idr)).length }));

  return {
    expectancyIdr: closed.length ? Math.round(closed.reduce((s, t) => s + t.amount_idr, 0) / closed.length) : null,
    averageWinIdr: avg(wins),
    averageLossIdr: avg(losses),
    medianClosedIdr: median(closed.map((t) => t.amount_idr)),
    bestClosedIdr: closed.length ? Math.max(...closed.map((t) => t.amount_idr)) : null,
    worstClosedIdr: closed.length ? Math.min(...closed.map((t) => t.amount_idr)) : null,
    holding: {
      matchedCloses: holdingMinutes.length,
      unmatchedCloses,
      averageMinutes: holdingMinutes.length ? round2(holdingMinutes.reduce((s, v) => s + v, 0) / holdingMinutes.length) : null,
      medianMinutes: median(holdingMinutes) === null ? null : round2(median(holdingMinutes)!),
      maxMinutes: holdingMinutes.length ? round2(Math.max(...holdingMinutes)) : null,
    },
    byStrategy: group(
      (t) => (t.bot_id !== null && botById.get(t.bot_id)?.strategy) || 'tidak-diketahui',
      (t) => (t.bot_id !== null && botById.get(t.bot_id)?.strategy) || 'Bot terhapus/tidak diketahui',
    ),
    byBot: group(
      (t) => String(t.bot_id ?? 'none'),
      (t) => {
        const b = t.bot_id !== null ? botById.get(t.bot_id) : undefined;
        return b ? `${b.pair} · ${b.strategy}` : 'Bot terhapus/tidak diketahui';
      },
    ),
    distribution: buckets,
  };
}

/** Kurva ekuitas per akhir bucket: modal disetor saat itu + realized
 *  kumulatif; bucket terakhir ditambah unrealized posisi terbuka kini.
 *  Topup sesudah waktu bucket dikeluarkan dari modal saat itu. */
export function equityCurve(input: {
  allTxs: AnalyticsTx[];
  contributedIdr: number;
  topups: { amountIdr: number; createdAt: string }[];
  unrealizedIdr: number;
  buckets: { label: string; startMs: number; endMs: number }[];
}) {
  return input.buckets.map((bucket, i) => {
    const contributedAtEnd = input.contributedIdr - input.topups
      .filter((t) => Date.parse(t.createdAt) >= bucket.endMs)
      .reduce((s, t) => s + t.amountIdr, 0);
    const realizedCumulativeIdr = input.allTxs
      .filter((t) => CLOSED.has(t.side) && Date.parse(t.created_at) < bucket.endMs)
      .reduce((s, t) => s + t.amount_idr, 0);
    const topupIdr = input.topups
      .filter((t) => { const at = Date.parse(t.createdAt); return at >= bucket.startMs && at < bucket.endMs; })
      .reduce((s, t) => s + t.amountIdr, 0);
    const unrealizedIdr = i === input.buckets.length - 1 ? input.unrealizedIdr : 0;
    return {
      label: bucket.label,
      equityIdr: contributedAtEnd + realizedCumulativeIdr + unrealizedIdr,
      contributedIdr: contributedAtEnd,
      realizedCumulativeIdr,
      topupIdr,
      unrealizedIdr,
    };
  });
}

export function csvEscape(value: unknown): string {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Bagian benchmark yang murni data pasar (aman di-cache global). */
export interface BenchmarkMarket {
  available: boolean;
  pair: string;
  source: string;
  from?: string;
  to?: string;
  returnPct?: number;
  note: string;
}

export function benchmarkMarket(
  candles: { ts: string; close: number }[],
): BenchmarkMarket {
  if (candles.length >= 2 && candles[0].close > 0) {
    const first = candles[0];
    const last = candles[candles.length - 1];
    return {
      available: true, pair: 'BTC/USDT', source: 'binance-testnet',
      from: first.ts, to: last.ts,
      returnPct: round2(((last.close - first.close) / first.close) * 100),
      note: 'Buy-and-hold hipotetis bila modal disetor di awal periode seluruhnya di BTC testnet; topup di tengah periode tidak ikut.',
    };
  }
  return {
    available: false, pair: 'BTC/USDT', source: 'unavailable',
    note: 'Candle BTC testnet belum cukup/tidak tersedia; benchmark tidak dikarang.',
  };
}

/**
 * Gabungkan data pasar benchmark (boleh dari cache bersama) dengan
 * modal akun ini. hypotheticalProfitIdr TIDAK boleh ikut di-cache:
 * angka itu milik akun pertama yang mengisi cache dan akan salah/
 * bocor ke akun lain yang polling dalam jendela cache yang sama.
 */
export function benchmarkForAccount(
  market: BenchmarkMarket,
  contributedAtStartIdr: number,
): BenchmarkMarket & { hypotheticalProfitIdr?: number } {
  return market.available && typeof market.returnPct === 'number'
    ? {
        ...market,
        hypotheticalProfitIdr: Math.round(
          contributedAtStartIdr * market.returnPct / 100,
        ),
      }
    : { ...market };
}
