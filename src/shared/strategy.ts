// Strategi murni (tanpa I/O, deterministik): scalping / dca / grid.
// Input harga sekarang + riwayat harga + posisi + konfigurasi,
// output keputusan {action, reason, sizePct}.
// sizePct: untuk buy = % modal bot yang dipakai; untuk sell = % posisi dijual.
// Harga dalam satuan apa pun yang konsisten (USDT atau IDR) — yang dipakai
// hanya perubahan persennya.

export type StrategyKind = "scalping" | "dca" | "grid";
export type Action = "buy" | "sell" | "hold";

export interface Position {
  /** Kuantitas base asset yang dipegang; 0 = tidak ada posisi. */
  qty: number;
  /** Harga rata-rata masuk (satuan sama dengan price). */
  avgPrice: number;
}

export interface StrategyConfig {
  /** Ambil untung bila profit posisi >= ini (%). */
  takeProfitPct?: number;
  /** Keluar bila rugi posisi <= -ini (%). Risk manager juga menegakkan ini. */
  stopLossPct?: number;
  /** Ukuran buy dasar (% modal). */
  buySizePct?: number;
  /** DCA: beli tiap N tick riwayat. */
  dcaEveryTicks?: number;
  /** Grid: jarak band dari rata-rata riwayat (%). */
  gridBandPct?: number;
}

export interface StrategyInput {
  strategy: StrategyKind;
  price: number;
  /** Harga-harga sebelumnya, urut lama -> baru (tidak termasuk price). */
  history: number[];
  position: Position | null;
  config?: StrategyConfig;
}

export interface StrategyDecision {
  action: Action;
  reason: string;
  sizePct: number;
}

const DEFAULTS: Record<StrategyKind, Required<StrategyConfig>> = {
  scalping: { takeProfitPct: 0.3, stopLossPct: 0.5, buySizePct: 25, dcaEveryTicks: 4, gridBandPct: 0.3 },
  dca: { takeProfitPct: 1.5, stopLossPct: 8, buySizePct: 10, dcaEveryTicks: 4, gridBandPct: 0.3 },
  grid: { takeProfitPct: 0.6, stopLossPct: 5, buySizePct: 20, dcaEveryTicks: 4, gridBandPct: 0.3 },
};

function hold(reason: string): StrategyDecision {
  return { action: "hold", reason, sizePct: 0 };
}

function sma(values: number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

export function decide(input: StrategyInput): StrategyDecision {
  const { strategy, price, history, position } = input;
  const cfg = { ...DEFAULTS[strategy], ...input.config };
  const hasPosition = Boolean(position && position.qty > 0 && position.avgPrice > 0);

  if (!Number.isFinite(price) || price <= 0) return hold("harga tidak valid");

  // Aturan keluar bersama: stop-loss & take-profit posisi.
  if (hasPosition) {
    const pnlPct = ((price - position!.avgPrice) / position!.avgPrice) * 100;
    if (pnlPct <= -cfg.stopLossPct) {
      return {
        action: "sell",
        reason: `stop-loss: posisi ${pnlPct.toFixed(2)}% <= -${cfg.stopLossPct}%`,
        sizePct: 100,
      };
    }
    if (pnlPct >= cfg.takeProfitPct) {
      return {
        action: "sell",
        reason: `take-profit: posisi +${pnlPct.toFixed(2)}% >= ${cfg.takeProfitPct}%`,
        sizePct: 100,
      };
    }
  }

  const clean = history.filter((h) => Number.isFinite(h) && h > 0);

  if (strategy === "scalping") {
    if (clean.length < 3) return hold("scalping: riwayat harga belum cukup");
    const recent = clean.slice(-3);
    const momentumPct = ((price - recent[0]) / recent[0]) * 100;
    if (!hasPosition && momentumPct >= 0.03) {
      return {
        action: "buy",
        reason: `scalping: momentum naik ${momentumPct.toFixed(3)}% dalam ${recent.length} tick`,
        sizePct: cfg.buySizePct,
      };
    }
    if (hasPosition && momentumPct <= -0.05) {
      return {
        action: "sell",
        reason: `scalping: momentum berbalik turun ${momentumPct.toFixed(3)}%`,
        sizePct: 100,
      };
    }
    return hold(`scalping: momentum ${momentumPct.toFixed(3)}% belum memberi sinyal`);
  }

  if (strategy === "dca") {
    // Beli berkala ukuran tetap; lebih besar saat harga di bawah rata-rata.
    const tick = clean.length;
    if (tick % cfg.dcaEveryTicks !== 0) {
      return hold(`dca: menunggu jadwal beli berikutnya (tick ${tick})`);
    }
    const avg = clean.length ? sma(clean.slice(-20)) : price;
    const dipPct = ((avg - price) / avg) * 100;
    const sizePct = dipPct >= 0.2 ? Math.min(cfg.buySizePct * 1.5, 100) : cfg.buySizePct;
    return {
      action: "buy",
      reason:
        dipPct >= 0.2
          ? `dca: jadwal beli + harga ${dipPct.toFixed(2)}% di bawah rata-rata, ukuran dinaikkan`
          : "dca: jadwal beli berkala",
      sizePct,
    };
  }

  // grid: beli di band bawah, jual di band atas relatif rata-rata riwayat.
  if (clean.length < 5) return hold("grid: riwayat harga belum cukup untuk band");
  const mid = sma(clean.slice(-20));
  const devPct = ((price - mid) / mid) * 100;
  if (!hasPosition && devPct <= -cfg.gridBandPct) {
    return {
      action: "buy",
      reason: `grid: harga ${devPct.toFixed(2)}% di bawah mid, menyentuh band bawah`,
      sizePct: cfg.buySizePct,
    };
  }
  if (hasPosition && devPct >= cfg.gridBandPct) {
    return {
      action: "sell",
      reason: `grid: harga +${devPct.toFixed(2)}% di atas mid, menyentuh band atas`,
      sizePct: 100,
    };
  }
  return hold(`grid: harga ${devPct.toFixed(2)}% dari mid, di dalam band`);
}
