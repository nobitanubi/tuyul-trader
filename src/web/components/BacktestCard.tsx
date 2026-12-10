import { useEffect, useState } from "react";
import { api } from "../api";
import type { BacktestResult, Risk, Strategy } from "../types";
import { num, pct, pctPlain, rpSigned } from "../format";
import { CustomSelect } from "./controls";
import { MoneyInput } from "./MoneyInput";

const BACKTEST_STATE_KEY = "tuyul:backtest-state-v1";
type BacktestState = { pair: string; strategy: Strategy; risk: Risk; interval: string; limit: number; capitalIdr: number; result: BacktestResult | null };
function loadBacktestState(): Partial<BacktestState> {
  try { const raw = sessionStorage.getItem(BACKTEST_STATE_KEY); return raw ? JSON.parse(raw) as Partial<BacktestState> : {}; } catch { return {}; }
}

/** Kartu backtest + walk-forward candle historis Binance Testnet. */
export function BacktestCard() {
  const [saved] = useState(loadBacktestState);
  const [pair, setPair] = useState(saved.pair ?? "BTC/USDT");
  const [strategy, setStrategy] = useState<Strategy>(saved.strategy ?? "scalping");
  const [risk, setRisk] = useState<Risk>(saved.risk ?? "sedang");
  const [interval, setIntervalValue] = useState(saved.interval ?? "15m");
  const [limit, setLimit] = useState(saved.limit ?? 500);
  const [capitalIdr, setCapitalIdr] = useState(saved.capitalIdr ?? 10_000_000);
  const [result, setResult] = useState<BacktestResult | null>(saved.result ?? null);
  useEffect(() => {
    try { sessionStorage.setItem(BACKTEST_STATE_KEY, JSON.stringify({ pair, strategy, risk, interval, limit, capitalIdr, result } satisfies BacktestState)); } catch { /* penyimpanan penuh/nonaktif: hasil tetap di state halaman */ }
  }, [pair, strategy, risk, interval, limit, capitalIdr, result]);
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
    <section className="backtest-panel">
      <p className="muted small">
        Simulasi strategi memakai data harga lama, termasuk biaya transaksi
        yang sama seperti engine. Bukan janji hasil berikutnya.
      </p>
      <div className="form backtest-form">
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
        <section className="backtest-result" aria-label="Hasil backtest">
          <div className="backtest-result-head"><strong>Hasil Backtest</strong><span className={result.totalReturnPct >= 0 ? "pos" : "neg"}>{pct(result.totalReturnPct)}</span></div>
          <p className="muted small backtest-result-meta">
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
          <div className="backtest-assumptions">{result.assumptions.map((note) => (
            <p key={note} className="muted small">{note}</p>
          ))}</div>
        </section>
      )}
    </section>
  );
}
