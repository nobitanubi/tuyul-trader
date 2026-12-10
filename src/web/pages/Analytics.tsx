import { useEffect, useState } from "react";
import { api } from "../api";
import type { AnalyticsData, Period } from "../types";
import { num, pct, pctPlain, rp, rpSigned } from "../format";
import { ErrorBox, LineChart, Loading, useLivePolling, useLoad } from "../components/ui";
import { DrawdownIcon, ListIcon, LockIcon, ScaleIcon, TargetIcon, TrendDownIcon, TrendUpIcon } from "../components/icons";
import { LockedPanel, featureReason, useProfileEntitlement } from "../components/entitlement";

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


const fmtMinutes = (m: number | null | undefined) => m == null ? "—" : m < 60 ? `${num(Math.round(m))} menit` : m < 1440 ? `${(m/60).toLocaleString("id-ID",{maximumFractionDigits:1})} jam` : `${(m/1440).toLocaleString("id-ID",{maximumFractionDigits:1})} hari`;
const signedOrDash = (v: number | null | undefined) => v == null ? "—" : rpSigned(v);


export default function Analytics() {
  const [period, setPeriod] = useState<Period>("7d");
  const { data, error, loading, reload } = useLoad<AnalyticsData>(
    () => api.get(`/api/analytics?period=${period}`),
    [period],
  );

  useLivePolling(reload, 2_000);
  const { entitlement, loading: entitlementLoading } = useProfileEntitlement();
  const analyticsAccess = data?.entitlement?.features.analyticsAdvanced
    ?? entitlement?.features.analyticsAdvanced;
  const advancedAllowed = Boolean(analyticsAccess?.allowed);
  const advancedReason = entitlementLoading && !data?.entitlement
    ? "Memeriksa paket akun…"
    : featureReason(analyticsAccess, "Analitik lanjutan dan periode 1–3 bulan khusus Premium.");
  useEffect(() => {
    if (!entitlementLoading && !advancedAllowed && period !== "7d") setPeriod("7d");
  }, [entitlementLoading, advancedAllowed, period]);
  const maxPair = data
    ? Math.max(...data.profitByPair.map((p) => Math.abs(p.profitIdr)), 1)
    : 1;

  return (
    <div className="page">
      <h1 className="page-title-big">Analitik</h1>

      <div className="chip-row" role="tablist" aria-label="Periode analitik">
        {PERIODS.map((p) => {
          const locked = p.key !== "7d" && !advancedAllowed;
          return (
          <button
            key={p.key}
            type="button"
            role="tab"
            aria-selected={period === p.key}
            aria-disabled={locked || undefined}
            aria-describedby={locked ? "analytics-period-lock-reason" : undefined}
            disabled={locked}
            className={`chip chip-grow chip-lg ${period === p.key ? "chip-on" : "chip-dark"}${locked ? " chip-locked" : ""}`}
            onClick={() => setPeriod(p.key)}
          >
            {locked && <LockIcon className="inline-icon" />} {p.label}{locked ? " · Premium" : ""}
          </button>
          );
        })}
      </div>
      {!advancedAllowed && (
        <p id="analytics-period-lock-reason" className="locked-reason small">
          <LockIcon className="inline-icon" /> {advancedReason} Periode 7 hari dan analitik dasar tetap bebas.
        </p>
      )}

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
              <h2 className="card-title">Hasil Bot</h2>
              <span className={`pct-pill ${data.totalProfitPct >= 0 ? "" : "pct-pill-neg"}`}>
                {pct(data.totalProfitPct)} {data.totalProfitPct >= 0 ? <TrendUpIcon className="inline-icon" /> : <TrendDownIcon className="inline-icon" />}
              </span>
            </div>
            <p className="muted">Total Profit/Loss</p>
            <p className={`profit-big kpi-value ${data.totalProfitIdr >= 0 ? "pos" : "neg"}`}>
              {rpSigned(data.totalProfitIdr)}
            </p>
            <LineChart series={data.series} height={170} />
          </section>

          <section className="card">
            <h2 className="card-title">Ringkasan</h2>
            <div className="metric-grid">
              <div className="metric-card">
                <span className="metric-icon icon-target" aria-hidden><TargetIcon /></span>
                <div>
                  <span className="muted small">Transaksi Untung</span>
                  <strong className="kpi-value">{pctPlain(data.winRate, 0)}</strong>
                </div>
              </div>
              <div className="metric-card">
                <span className="metric-icon pos" aria-hidden><ListIcon /></span>
                <div>
                  <span className="muted small">Total Transaksi</span>
                  <strong className="kpi-value">{num(data.totalTrades)}</strong>
                </div>
              </div>
              <div className="metric-card">
                <span className="metric-icon neg" aria-hidden><DrawdownIcon /></span>
                <div>
                  <span className="muted small">Penurunan Terbesar</span>
                  <strong className="kpi-value neg">-{pctPlain(Math.abs(data.maxDrawdownPct))}</strong>
                </div>
              </div>
              <div className="metric-card">
                <span className="metric-icon icon-scale" aria-hidden><ScaleIcon /></span>
                <div>
                  <span className="muted small">Perbandingan Untung/Rugi</span>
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


          {data.equitySeries && data.equity && (() => {
            const firstEquity = data.equitySeries[0]?.equityIdr ?? data.equity.balanceIdr;
            const lastEquity = data.equitySeries[data.equitySeries.length - 1]?.equityIdr ?? data.equity.balanceIdr;
            const changeIdr = lastEquity - firstEquity;
            const periodLabel = PERIODS.find((p) => p.key === period)?.label ?? period;
            return (
            <section className="card equity-card">
              <div className="equity-head">
                <h2 className="card-title">Saldo dari Waktu ke Waktu</h2>
                <span className="equity-period">{periodLabel}</span>
              </div>

              <div className="equity-summary">
                <div className="equity-main">
                  <span className="muted small">Saldo kini</span>
                  <strong className="equity-balance">{rp(data.equity.balanceIdr)}</strong>
                  {!data.equity.realtime && <span className="equity-stale">Harga basi / tidak tersedia</span>}
                </div>
                <div className="equity-change">
                  <span className="muted small">Perubahan periode</span>
                  <strong className={changeIdr >= 0 ? "pos" : "neg"}>{rpSigned(changeIdr)}</strong>
                </div>
              </div>

              <div className="equity-chart" aria-label={`Grafik perubahan saldo selama ${periodLabel}`}>
                <LineChart series={data.equitySeries.map((pt) => ({ label: pt.label, valueIdr: pt.equityIdr - firstEquity }))} height={150} />
                <div className="equity-legend">
                  <span><i className="equity-legend-line" aria-hidden /> Perubahan saldo dari awal periode</span>
                  <span>Topup tidak dihitung sebagai Profit/Loss</span>
                </div>
              </div>

              <dl className="equity-stats">
                <div><dt>Modal disetor</dt><dd>{rp(data.equity.contributedIdr)}</dd></div>
                <div><dt>Sudah terealisasi</dt><dd className={data.equity.realizedIdr >= 0 ? "pos" : "neg"}>{rpSigned(data.equity.realizedIdr)}</dd></div>
                <div><dt>Belum terealisasi</dt><dd className={data.equity.unrealizedIdr >= 0 ? "pos" : "neg"}>{rpSigned(data.equity.unrealizedIdr)}</dd></div>
                <div><dt>Topup tercatat</dt><dd>{num(data.equity.topupCount)}×</dd></div>
              </dl>

              <p className="muted small equity-note">{data.equity.note}</p>
              {data.benchmark && (
                <div className="equity-benchmark">
                  <div className="equity-benchmark-head">
                    <span>Benchmark BTC buy-and-hold</span>
                    <strong className={data.benchmark.available && (data.benchmark.returnPct ?? 0) >= 0 ? "pos" : data.benchmark.available ? "neg" : ""}>
                      {data.benchmark.available ? pct(data.benchmark.returnPct ?? 0) : "Tidak tersedia"}
                    </strong>
                  </div>
                  {data.benchmark.available && (
                    <p className="muted small">
                      {rpSigned(data.benchmark.hypotheticalProfitIdr ?? 0)} hipotetis · {data.benchmark.from?.slice(0,10)} s.d. {data.benchmark.to?.slice(0,10)} · Binance Testnet
                    </p>
                  )}
                  <p className="muted small">{data.benchmark.note}</p>
                </div>
              )}
              {data.benchmark === null && (
                <p className="locked-reason small"><LockIcon className="inline-icon" /> Benchmark terkunci. {advancedReason}</p>
              )}
            </section>
            );
          })()}

          {(!advancedAllowed || data.advanced === null) && (
            <section className="card advanced-locked-card" aria-label="Analitik lanjutan terkunci">
              <LockedPanel
                heading="Analitik lanjutan terkunci · Premium"
                reason={`${advancedReason} Rincian tambahan, saldo dari waktu ke waktu, dan benchmark hanya untuk Premium; hasil dasar di atas tetap tampil.`}
              />
            </section>
          )}

          {data.advanced && (
            <section className="card advanced-detail-card">
              <h2 className="card-title">Rincian Tambahan</h2>
              <div className="metric-grid advanced-metric-grid">
                <div className="metric-card advanced-metric"><div><span className="muted small">Expectancy / trade</span><strong className="kpi-value">{signedOrDash(data.advanced.expectancyIdr)}</strong></div></div>
                <div className="metric-card advanced-metric"><div><span className="muted small">Rata-rata Win</span><strong className="kpi-value pos">{signedOrDash(data.advanced.averageWinIdr)}</strong></div></div>
                <div className="metric-card advanced-metric"><div><span className="muted small">Rata-rata Loss</span><strong className="kpi-value neg">{signedOrDash(data.advanced.averageLossIdr)}</strong></div></div>
                <div className="metric-card advanced-metric"><div><span className="muted small">Median trade tertutup</span><strong className="kpi-value">{signedOrDash(data.advanced.medianClosedIdr)}</strong></div></div>
                <div className="metric-card advanced-metric"><div><span className="muted small">Holding rata-rata</span><strong className="kpi-value">{fmtMinutes(data.advanced.holding.averageMinutes)}</strong></div></div>
                <div className="metric-card advanced-metric"><div><span className="muted small">Holding median / maks</span><strong className="kpi-value">{fmtMinutes(data.advanced.holding.medianMinutes)} / {fmtMinutes(data.advanced.holding.maxMinutes)}</strong></div></div>
              </div>
              <p className="muted small advanced-note">Holding dari {num(data.advanced.holding.matchedCloses)} penutupan yang cocok FIFO dengan pembukanya{data.advanced.holding.unmatchedCloses ? `; ${num(data.advanced.holding.unmatchedCloses)} tanpa pembuka tercatat tidak dihitung` : ""}. Terbaik {signedOrDash(data.advanced.bestClosedIdr)}, terburuk {signedOrDash(data.advanced.worstClosedIdr)}.</p>
              <h3 className="card-title alloc-title advanced-subtitle">Per Strategi</h3>
              {data.advanced.byStrategy.length === 0 ? <p className="muted advanced-empty">Belum ada trade tertutup.</p> : (
                <ul className="pair-bars pair-bars-wide advanced-bars">{data.advanced.byStrategy.map((r) => (
                  <li key={r.key}><span className="pair-name">{r.label}</span><span className="muted small">{num(r.closedTrades)} trade · win {pctPlain(r.winRate,0)} · expectancy {rpSigned(r.expectancyIdr)}</span><strong className={r.profitIdr >= 0 ? "pos" : "neg"}>{rpSigned(r.profitIdr)}</strong></li>
                ))}</ul>
              )}
              <h3 className="card-title alloc-title advanced-subtitle">Per Bot</h3>
              {data.advanced.byBot.length === 0 ? <p className="muted advanced-empty">Belum ada trade tertutup.</p> : (
                <ul className="pair-bars pair-bars-wide advanced-bars">{data.advanced.byBot.map((r) => (
                  <li key={r.key}><span className="pair-name">{r.label}</span><span className="muted small">{num(r.closedTrades)} trade · win {pctPlain(r.winRate,0)}</span><strong className={r.profitIdr >= 0 ? "pos" : "neg"}>{rpSigned(r.profitIdr)}</strong></li>
                ))}</ul>
              )}
              <h3 className="card-title alloc-title advanced-subtitle">Distribusi Profit/Loss Trade Tertutup</h3>
              <ul className="pair-bars pair-bars-wide advanced-bars">{data.advanced.distribution.map((r) => (
                <li key={r.label}><span className="pair-name">{r.label}</span><span className="muted small">{data.totalTrades ? pctPlain((r.count / data.totalTrades) * 100, 0) : "0%"}</span><strong>{num(r.count)}</strong></li>
              ))}</ul>
            </section>
          )}

          <section className="card forward-test-card">
            <h2 className="card-title">Forward Test vs Backtest</h2>
            {!data.forwardTests?.length ? <p className="muted">Belum ada bot untuk dibandingkan.</p> : (
              <ul className="forward-test-list">{data.forwardTests.map((f) => (
                <li key={f.botId} className="forward-test-item">
                  <div className="forward-test-head">
                    <span className="pair-name">{f.pair} · {f.strategy}</span>
                    <strong className={f.comparison.status === "menyimpang" ? "neg" : f.forward.pnlIdr >= 0 ? "pos" : "neg"}>{rpSigned(f.forward.pnlIdr)}</strong>
                  </div>
                  <p className="forward-test-detail muted small">
                    Forward {f.forward.closedTrades} trade · DD -{pctPlain(f.forward.maxDrawdownPct)} · sumber {f.marketDataSource}
                    {f.backtest ? ` · backtest ${f.backtest.closedTrades} trade` : ""}
                  </p>
                  <p className="forward-test-status small">
                    {f.comparison.status === "menyimpang" && <span className="badge badge-red">Menyimpang</span>}
                    <span>{f.edgeStatus ? `Evaluasi ${f.edgeStatus} · ` : ""}{f.comparison.message}</span>
                  </p>
                </li>
              ))}</ul>
            )}
          </section>

          <section className="card open-positions-card">
            <h2 className="card-title">Posisi Terbuka</h2>
            {!data.openPositions?.length ? <p className="muted">Tidak ada posisi terbuka.</p> : (
              <ul className="open-position-list">{data.openPositions.map((pos) => (
                <li key={String(pos.botId)} className="open-position-item">
                  <div className="open-position-head">
                    <span className="pair-name">{pos.pair} · {pos.direction}</span>
                    <strong className={(pos.unrealizedProfitLossIdr ?? 0) >= 0 ? "pos" : "neg"}>{pos.unrealizedProfitLossIdr == null ? "—" : `${rpSigned(pos.unrealizedProfitLossIdr)} (${pct(pos.unrealizedProfitLossPct ?? 0)})`}</strong>
                  </div>
                  <dl className="open-position-prices">
                    <div>
                      <dt>Masuk</dt>
                      <dd>{rp(pos.entryPriceIdr)}</dd>
                    </div>
                    <div>
                      <dt>Kini</dt>
                      <dd>{pos.currentPriceIdr == null ? "—" : rp(pos.currentPriceIdr)}</dd>
                    </div>
                  </dl>
                </li>
              ))}</ul>
            )}
          </section>

          <section className="card">
            <h2 className="card-title">Profit/Loss per Pair</h2>
            {data.profitByPair.length === 0 ? (
              <p className="muted">Belum ada data Profit/Loss per pair.</p>
            ) : (
              <ul className="pair-bars pair-bars-wide">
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
