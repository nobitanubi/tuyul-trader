import { useState } from "react";
import { api } from "../api";
import type { BacktestResult, Risk, Strategy } from "../types";
import { num, pct, pctPlain, rpSigned } from "../format";
import { CustomSelect } from "./controls";
import { MoneyInput } from "./MoneyInput";

/** Kartu backtest + walk-forward candle historis Binance Testnet. */
export function BacktestCard() {
  const [pair, setPair] = useState("BTC/USDT");
  const [strategy, setStrategy] = useState<Strategy>("scalping");
  const [risk, setRisk] = useState<Risk>("sedang");
  const [interval, setIntervalValue] = useState("15m");
  const [limit, setLimit] = useState(500);
  const [capitalIdr, setCapitalIdr] = useState(10_000_000);
  const [result, setResult] = useState<BacktestResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);

  const run = async () => {
    setRunning(true);
    setError(null);
    try {
      const next = await api.post<BacktestResult>("/api/backtest", {
        pair: pair.trim().toUpperCase(), strategy, risk, interval, limit,
        capitalIdr, folds: 4,
      });
      setResult(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Backtest gagal.");
    } finally {
      setRunning(false);
    }
  };

  return (
    <section className="card">
      <h2 className="card-title">Uji Strategi dari Data Lama (Backtest)</h2>
      <p className="muted small">
        Simulasi strategi memakai data harga lama, termasuk biaya transaksi
        yang sama seperti engine. Bukan janji hasil berikutnya.
      </p>
      <div className="form">
        <label className="field">
          Pair
          <input value={pair} onChange={(e) => setPair(e.target.value)} placeholder="BTC/USDT" />
        </label>
        <label className="field">
          Strategi
          <CustomSelect
            value={strategy}
            ariaLabel="Strategi backtest"
            onChange={setStrategy}
            options={[
              { value: "scalping", label: "Scalping" },
              { value: "dca", label: "DCA" },
              { value: "grid", label: "Grid" },
            ]}
          />
        </label>
        <label className="field">
          Risiko
          <CustomSelect
            value={risk}
            ariaLabel="Risiko backtest"
            onChange={setRisk}
            options={[
              { value: "rendah", label: "Rendah" },
              { value: "sedang", label: "Sedang" },
              { value: "tinggi", label: "Tinggi" },
            ]}
          />
        </label>
        <label className="field">
          Interval candle
          <CustomSelect
            value={interval}
            ariaLabel="Interval candle backtest"
            onChange={setIntervalValue}
            options={["1m", "5m", "15m", "1h", "4h", "1d"].map((v) => ({ value: v, label: v }))}
          />
        </label>
        <label className="field">
          Jumlah candle
          <CustomSelect
            value={limit}
            ariaLabel="Jumlah candle backtest"
            onChange={setLimit}
            options={[200, 500, 1000, 2000].map((v) => ({ value: v, label: String(v) }))}
          />
        </label>
        <label className="field">
          Modal simulasi (Rp)
          <MoneyInput value={capitalIdr} onChange={setCapitalIdr} placeholder="10.000.000" />
        </label>
        <button type="button" className="btn btn-primary btn-block" disabled={running} onClick={() => void run()}>
          {running ? "Menjalankan backtest…" : "Jalankan Backtest"}
        </button>
      </div>
      {error && <p className="notice err" role="alert">{error}</p>}
      {result && (
        <>
          <p className="muted small">
            {result.pair} • {result.candleCount} candle {result.interval} •{" "}
            {result.from?.slice(0, 10)} s.d. {result.to?.slice(0, 10)}
          </p>
          <div className="metric-grid">
            <div className="metric-card"><div>
              <span className="muted small">Return</span>
              <strong className={`kpi-value ${result.totalReturnPct >= 0 ? "pos" : "neg"}`}>{pct(result.totalReturnPct)}</strong>
            </div></div>
            <div className="metric-card"><div>
              <span className="muted small">Buy &amp; Hold</span>
              <strong className="kpi-value">{pct(result.buyHoldReturnPct)}</strong>
            </div></div>
            <div className="metric-card"><div>
              <span className="muted small">Trade Tertutup</span>
              <strong className="kpi-value">{num(result.closedTrades)}</strong>
            </div></div>
            <div className="metric-card"><div>
              <span className="muted small">Transaksi Untung</span>
              <strong className="kpi-value">{pctPlain(result.winRatePct, 0)}</strong>
            </div></div>
            <div className="metric-card"><div>
              <span className="muted small">Penurunan Terbesar</span>
              <strong className="kpi-value neg">-{pctPlain(result.maxDrawdownPct)}</strong>
            </div></div>
            <div className="metric-card"><div>
              <span className="muted small">Fee + Biaya Eksekusi</span>
              <strong className="kpi-value">{rpSigned(-(result.totalFeesIdr + result.totalExecutionCostIdr))}</strong>
            </div></div>
          </div>
          <h3 className="card-title alloc-title">Uji Bertahap (4 bagian)</h3>
          <p className="muted small">
            Segmen untung {pctPlain(result.walkForward.profitableFoldPct, 0)}
            {result.walkForward.worstFoldReturnPct !== null &&
              ` • terburuk ${pct(result.walkForward.worstFoldReturnPct)}`}
            {result.walkForward.meanFoldReturnPct !== null &&
              ` • rata-rata ${pct(result.walkForward.meanFoldReturnPct)}`}
          </p>
          <ul className="pair-bars pair-bars-wide">
            {result.walkForward.folds.map((fold) => (
              <li key={fold.fold}>
                <span className="pair-name">Segmen {fold.fold}</span>
                <span className="muted small">{fold.closedTrades} trade • DD -{pctPlain(fold.maxDrawdownPct)}</span>
                <strong className={fold.totalReturnPct >= 0 ? "pos" : "neg"}>{pct(fold.totalReturnPct)}</strong>
              </li>
            ))}
          </ul>
          {result.assumptions.map((note) => (
            <p key={note} className="muted small">{note}</p>
          ))}
        </>
      )}
    </section>
  );
}
