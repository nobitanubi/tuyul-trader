import { useState } from "react";
import { api } from "../api";
import type { AnalyticsData, Period } from "../types";
import { num, pct, pctPlain, rpSigned } from "../format";
import { ErrorBox, LineChart, Loading, useLivePolling, useLoad } from "../components/ui";
import { ModeStrip } from "../components/trade-mode";
import { DrawdownIcon, ListIcon, ScaleIcon, TargetIcon, TrendDownIcon, TrendUpIcon } from "../components/icons";

const PERIODS: { key: Period; label: string }[] = [
  { key: "7d", label: "7 Hari" },
  { key: "1m", label: "1 Bulan" },
  { key: "3m", label: "3 Bulan" },
];

const ALLOC_COLORS = ["#4ade80", "#8b5cf6", "#2dd4bf", "#fb923c", "#f472b6", "#94a3b8"];

function Donut({ allocation }: { allocation: { pair: string; pct: number }[] }) {
  const r = 52;
  const circumference = 2 * Math.PI * r;
  let offset = 0;
  return (
    <svg viewBox="0 0 140 140" className="donut" role="img" aria-label="Grafik donat alokasi modal">
      {allocation.map((a, i) => {
        const length = (Math.max(0, a.pct) / 100) * circumference;
        const segment = (
          <circle
            key={a.pair}
            cx="70"
            cy="70"
            r={r}
            fill="none"
            stroke={ALLOC_COLORS[i % ALLOC_COLORS.length]}
            strokeWidth="24"
            strokeDasharray={`${Math.max(0, length - 3)} ${circumference}`}
            strokeDashoffset={-offset}
            transform="rotate(-90 70 70)"
          />
        );
        offset += length;
        return segment;
      })}
    </svg>
  );
}

export default function Analytics() {
  const [period, setPeriod] = useState<Period>("7d");
  const { data, error, loading, reload } = useLoad<AnalyticsData>(
    () => api.get(`/api/analytics?period=${period}`),
    [period],
  );

  useLivePolling(reload, 10_000);
  const maxPair = data
    ? Math.max(...data.profitByPair.map((p) => Math.abs(p.profitIdr)), 1)
    : 1;

  return (
    <div className="page">
      <h1 className="page-title-big">Analitik</h1>
      <ModeStrip />

      <div className="chip-row" role="tablist" aria-label="Periode analitik">
        {PERIODS.map((p) => (
          <button
            key={p.key}
            type="button"
            role="tab"
            aria-selected={period === p.key}
            className={`chip chip-grow chip-lg ${period === p.key ? "chip-on" : "chip-dark"}`}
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
              <h2 className="card-title">Performa Portfolio</h2>
              <span className={`pct-pill ${data.totalProfitPct >= 0 ? "" : "pct-pill-neg"}`}>
                {pct(data.totalProfitPct)} {data.totalProfitPct >= 0 ? <TrendUpIcon className="inline-icon" /> : <TrendDownIcon className="inline-icon" />}
              </span>
            </div>
            <p className="muted">Total Profit</p>
            <p className={`profit-big kpi-value ${data.totalProfitIdr >= 0 ? "pos" : "neg"}`}>
              {rpSigned(data.totalProfitIdr)}
            </p>
            <LineChart series={data.series} height={170} />
          </section>

          <section className="card">
            <h2 className="card-title">Ringkasan Performa</h2>
            <div className="metric-grid">
              <div className="metric-card">
                <span className="metric-icon icon-target" aria-hidden><TargetIcon /></span>
                <div>
                  <span className="muted small">Win Rate</span>
                  <strong className="kpi-value">{pctPlain(data.winRate, 0)}</strong>
                </div>
              </div>
              <div className="metric-card">
                <span className="metric-icon pos" aria-hidden><ListIcon /></span>
                <div>
                  <span className="muted small">Total Trade</span>
                  <strong className="kpi-value">{num(data.totalTrades)}</strong>
                </div>
              </div>
              <div className="metric-card">
                <span className="metric-icon neg" aria-hidden><DrawdownIcon /></span>
                <div>
                  <span className="muted small">Drawdown Maks</span>
                  <strong className="kpi-value neg">-{pctPlain(Math.abs(data.maxDrawdownPct))}</strong>
                </div>
              </div>
              <div className="metric-card">
                <span className="metric-icon icon-scale" aria-hidden><ScaleIcon /></span>
                <div>
                  <span className="muted small">Profit Factor</span>
                  <strong className="kpi-value">
                    {data.profitFactor === null
                      ? "—"
                      : data.profitFactor.toLocaleString("id-ID", {
                          minimumFractionDigits: 2,
                          maximumFractionDigits: 2,
                        })}
                  </strong>
                </div>
              </div>
            </div>
          </section>

          <section className="card">
            <h2 className="card-title">Profit per Pair</h2>
            {data.profitByPair.length === 0 ? (
              <p className="muted">Belum ada data profit per pair.</p>
            ) : (
              <ul className="pair-bars">
                {data.profitByPair.map((p) => (
                  <li key={p.pair}>
                    <span className="pair-name">{p.pair.split("/")[0]}</span>
                    <div className="bar-track pair-track">
                      <div
                        className={`bar-fill ${p.profitIdr >= 0 ? "" : "bar-neg"}`}
                        style={{ width: `${Math.max(4, (Math.abs(p.profitIdr) / maxPair) * 100)}%` }}
                      />
                    </div>
                    <strong className={p.profitIdr >= 0 ? "pos" : "neg"}>
                      {rpSigned(p.profitIdr)}
                    </strong>
                  </li>
                ))}
              </ul>
            )}

            <h2 className="card-title alloc-title">Alokasi Modal</h2>
            {data.allocation.length === 0 ? (
              <p className="muted">Belum ada alokasi modal.</p>
            ) : (
              <div className="alloc-wrap">
                <Donut allocation={data.allocation} />
                <ul className="alloc-legend">
                  {data.allocation.map((a, i) => (
                    <li key={a.pair}>
                      <span
                        className="alloc-dot"
                        style={{ background: ALLOC_COLORS[i % ALLOC_COLORS.length] }}
                        aria-hidden
                      />
                      {a.pair.split("/")[0]} {pctPlain(a.pct, 1)}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>
        </>
      ) : null}
    </div>
  );
}
