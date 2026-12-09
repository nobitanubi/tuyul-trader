import { useState } from "react";
import { api } from "../api";
import type { AnalyticsData, Period } from "../types";
import { num, pct, pctPlain, rpSigned } from "../format";
import { ErrorBox, LineChart, Loading, useLoad } from "../components/ui";

const PERIODS: { key: Period; label: string }[] = [
  { key: "7d", label: "7 Hari" },
  { key: "1m", label: "1 Bulan" },
  { key: "3m", label: "3 Bulan" },
];

const ALLOC_COLORS = ["#8b5cf6", "#22c55e", "#38bdf8", "#f59e0b", "#f472b6", "#94a3b8"];

export default function Analytics() {
  const [period, setPeriod] = useState<Period>("7d");
  const { data, error, loading, reload } = useLoad<AnalyticsData>(
    () => api.get(`/api/analytics?period=${period}`),
    [period],
  );

  const maxPair = data
    ? Math.max(...data.profitByPair.map((p) => Math.abs(p.profitIdr)), 1)
    : 1;

  return (
    <div className="page">
      <h1 className="page-title">Analitik</h1>

      <div className="chip-row" role="tablist" aria-label="Periode analitik">
        {PERIODS.map((p) => (
          <button
            key={p.key}
            type="button"
            role="tab"
            aria-selected={period === p.key}
            className={`chip chip-grow ${period === p.key ? "chip-on" : ""}`}
            onClick={() => setPeriod(p.key)}
          >
            {p.label}
          </button>
        ))}
      </div>

      {loading && !data ? (
        <Loading label="Memuat analitik…" />
      ) : error && !data ? (
        <ErrorBox message={error} onRetry={reload} />
      ) : data ? (
        <>
          {loading && <p className="muted small center">Memperbarui data periode…</p>}
          {error && <p className="notice err" role="alert">{error}</p>}

          <section className="card">
            <div className="section-head">
              <div>
                <p className="muted small">Total profit</p>
                <p className={`big-number ${data.totalProfitIdr >= 0 ? "pos" : "neg"}`}>
                  {rpSigned(data.totalProfitIdr)}
                </p>
              </div>
              <span className={`badge ${data.totalProfitPct >= 0 ? "badge-green" : "badge-red"}`}>
                {pct(data.totalProfitPct)}
              </span>
            </div>
            <LineChart series={data.series} height={170} />
          </section>

          <section className="stat-grid" aria-label="Metrik analitik">
            <div className="card stat">
              <span className="muted small">Win rate</span>
              <strong>{pctPlain(data.winRate)}</strong>
              <span className="muted small">{num(data.totalTrades)} transaksi</span>
            </div>
            <div className="card stat">
              <span className="muted small">Max drawdown</span>
              <strong className="neg">-{pctPlain(Math.abs(data.maxDrawdownPct))}</strong>
              <span className="muted small">penurunan terdalam</span>
            </div>
            <div className="card stat">
              <span className="muted small">Profit factor</span>
              <strong>
                {data.profitFactor.toLocaleString("id-ID", {
                  minimumFractionDigits: 2,
                  maximumFractionDigits: 2,
                })}
              </strong>
              <span className="muted small">profit ÷ loss</span>
            </div>
            <div className="card stat">
              <span className="muted small">Total transaksi</span>
              <strong>{num(data.totalTrades)}</strong>
              <span className="muted small">periode ini</span>
            </div>
          </section>

          <section className="card">
            <h2>Profit per pair</h2>
            {data.profitByPair.length === 0 ? (
              <p className="muted">Belum ada data profit per pair.</p>
            ) : (
              <ul className="bar-list">
                {data.profitByPair.map((p) => (
                  <li key={p.pair}>
                    <div className="bar-head">
                      <span>{p.pair}</span>
                      <span className={p.profitIdr >= 0 ? "pos" : "neg"}>
                        {rpSigned(p.profitIdr)}
                      </span>
                    </div>
                    <div className="bar-track">
                      <div
                        className={`bar-fill ${p.profitIdr >= 0 ? "" : "bar-neg"}`}
                        style={{ width: `${Math.max(4, (Math.abs(p.profitIdr) / maxPair) * 100)}%` }}
                      />
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="card">
            <h2>Alokasi modal</h2>
            {data.allocation.length === 0 ? (
              <p className="muted">Belum ada alokasi modal.</p>
            ) : (
              <>
                <div className="alloc-bar" aria-hidden>
                  {data.allocation.map((a, i) => (
                    <span
                      key={a.pair}
                      style={{
                        width: `${a.pct}%`,
                        background: ALLOC_COLORS[i % ALLOC_COLORS.length],
                      }}
                    />
                  ))}
                </div>
                <ul className="alloc-list">
                  {data.allocation.map((a, i) => (
                    <li key={a.pair}>
                      <span
                        className="alloc-dot"
                        style={{ background: ALLOC_COLORS[i % ALLOC_COLORS.length] }}
                        aria-hidden
                      />
                      <span className="alloc-pair">{a.pair}</span>
                      <strong>{pctPlain(a.pct)}</strong>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </section>
        </>
      ) : null}
    </div>
  );
}
