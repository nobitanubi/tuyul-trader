import { useState } from "react";
import { api } from "../api";
import type { AnalyticsData, BacktestResult, OpsStatus, Period, Risk, Strategy } from "../types";
import { num, pct, pctPlain, rp, rpSigned } from "../format";
import { AdvancedSection, ErrorBox, LineChart, Loading, useLivePolling, useLoad } from "../components/ui";
import { CustomSelect } from "../components/controls";
import { MoneyInput } from "../components/MoneyInput";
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


const fmtMinutes = (m: number | null | undefined) => m == null ? "—" : m < 60 ? `${num(Math.round(m))} menit` : m < 1440 ? `${(m/60).toLocaleString("id-ID",{maximumFractionDigits:1})} jam` : `${(m/1440).toLocaleString("id-ID",{maximumFractionDigits:1})} hari`;
const signedOrDash = (v: number | null | undefined) => v == null ? "—" : rpSigned(v);

function fmtAge(ageMs: number | null): string {
  if (ageMs === null) return "belum pernah";
  if (ageMs < 60_000) return `${Math.max(1, Math.round(ageMs / 1000))} detik lalu`;
  if (ageMs < 3_600_000) return `${Math.round(ageMs / 60_000)} menit lalu`;
  return `${(ageMs / 3_600_000).toFixed(1).replace(".", ",")} jam lalu`;
}

const OPS_STATE_LABEL: Record<OpsStatus["worker"]["state"], string> = {
  alive: "hidup",
  stale: "basi/mati",
  never: "belum pernah jalan",
  stopped: "berhenti",
  standby: "standby",
};

/** Kartu monitoring operasional: heartbeat worker/cron + alert. */
function OpsCard() {
  const { data, error, reload } = useLoad<OpsStatus>(() => api.get("/api/ops/status"), []);
  useLivePolling(reload, 15_000);
  return (
    <section className="card">
      <h2 className="card-title">Status Sistem</h2>
      {error && !data ? (
        <p className="notice err" role="alert">{error}</p>
      ) : data ? (
        <>
          <p className="muted small">
            Worker 24 jam: <strong>{OPS_STATE_LABEL[data.worker.state]}</strong>
            {" "}({fmtAge(data.worker.ageMs)})
            {" • "}Cron tick: <strong>{OPS_STATE_LABEL[data.cron.state]}</strong>
            {" "}({fmtAge(data.cron.ageMs)})
          </p>
          {data.alerts.length === 0 ? (
            <p className="notice ok">Tidak ada alert operasional.</p>
          ) : (
            data.alerts.map((alert, i) => (
              <p
                key={`${alert.kind}-${alert.botId ?? i}`}
                className={`notice ${alert.severity === "info" ? "ok" : "err"}`}
                role="alert"
              >
                <strong>{alert.title}.</strong> {alert.message}
              </p>
            ))
          )}
        </>
      ) : (
        <p className="muted small">Memuat status operasional…</p>
      )}
    </section>
  );
}

/** Kartu backtest + walk-forward candle historis Binance Testnet. */
function BacktestCard() {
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

export default function Analytics() {
  const [period, setPeriod] = useState<Period>("7d");
  const { data, error, loading, reload } = useLoad<AnalyticsData>(
    () => api.get(`/api/analytics?period=${period}`),
    [period],
  );

  useLivePolling(reload, 2_000);
  const maxPair = data
    ? Math.max(...data.profitByPair.map((p) => Math.abs(p.profitIdr)), 1)
    : 1;

  return (
    <div className="page">
      <h1 className="page-title-big">Analitik</h1>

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


          <AdvancedSection heading="Detail hasil" description="Saldo dari waktu ke waktu, rincian bot, dan pembagian modal">
          {data.equitySeries && data.equity && (
            <section className="card">
              <h2 className="card-title">Saldo dari Waktu ke Waktu</h2>
              <p className="muted small">Saldo kini {rp(data.equity.balanceIdr)} · modal disetor {rp(data.equity.contributedIdr)} · terealisasi {rpSigned(data.equity.realizedIdr)} · belum terealisasi {rpSigned(data.equity.unrealizedIdr)}{data.equity.realtime ? "" : " (harga basi/tidak tersedia)"}. Grafik = perubahan saldo dari awal periode; topup dipisahkan dari Profit/Loss.</p>
              <LineChart series={data.equitySeries.map((pt) => ({ label: pt.label, valueIdr: pt.equityIdr - (data.equitySeries?.[0]?.equityIdr ?? 0) }))} height={150} />
              <p className="muted small">{data.equity.note} Topup tercatat: {num(data.equity.topupCount)}.</p>
              {data.benchmark && (
                <p className="muted small">
                  Benchmark BTC buy-and-hold: {data.benchmark.available
                    ? <><strong className={(data.benchmark.returnPct ?? 0) >= 0 ? "pos" : "neg"}>{pct(data.benchmark.returnPct ?? 0)}</strong> ({rpSigned(data.benchmark.hypotheticalProfitIdr ?? 0)} hipotetis, {data.benchmark.from?.slice(0,10)} s.d. {data.benchmark.to?.slice(0,10)}, Binance Testnet)</>
                    : "tidak tersedia"}
                  . {data.benchmark.note}
                </p>
              )}
            </section>
          )}

          {data.advanced && (
            <section className="card">
              <h2 className="card-title">Rincian Tambahan</h2>
              <div className="metric-grid">
                <div className="metric-card"><div><span className="muted small">Expectancy / trade</span><strong className="kpi-value">{signedOrDash(data.advanced.expectancyIdr)}</strong></div></div>
                <div className="metric-card"><div><span className="muted small">Rata-rata Win</span><strong className="kpi-value pos">{signedOrDash(data.advanced.averageWinIdr)}</strong></div></div>
                <div className="metric-card"><div><span className="muted small">Rata-rata Loss</span><strong className="kpi-value neg">{signedOrDash(data.advanced.averageLossIdr)}</strong></div></div>
                <div className="metric-card"><div><span className="muted small">Median trade tertutup</span><strong className="kpi-value">{signedOrDash(data.advanced.medianClosedIdr)}</strong></div></div>
                <div className="metric-card"><div><span className="muted small">Holding rata-rata</span><strong className="kpi-value">{fmtMinutes(data.advanced.holding.averageMinutes)}</strong></div></div>
                <div className="metric-card"><div><span className="muted small">Holding median / maks</span><strong className="kpi-value">{fmtMinutes(data.advanced.holding.medianMinutes)} / {fmtMinutes(data.advanced.holding.maxMinutes)}</strong></div></div>
              </div>
              <p className="muted small">Holding dari {num(data.advanced.holding.matchedCloses)} penutupan yang cocok FIFO dengan pembukanya{data.advanced.holding.unmatchedCloses ? `; ${num(data.advanced.holding.unmatchedCloses)} tanpa pembuka tercatat tidak dihitung` : ""}. Terbaik {signedOrDash(data.advanced.bestClosedIdr)}, terburuk {signedOrDash(data.advanced.worstClosedIdr)}.</p>
              <h3 className="card-title alloc-title">Per Strategi</h3>
              {data.advanced.byStrategy.length === 0 ? <p className="muted">Belum ada trade tertutup.</p> : (
                <ul className="pair-bars pair-bars-wide">{data.advanced.byStrategy.map((r) => (
                  <li key={r.key}><span className="pair-name">{r.label}</span><span className="muted small">{num(r.closedTrades)} trade · win {pctPlain(r.winRate,0)} · expectancy {rpSigned(r.expectancyIdr)}</span><strong className={r.profitIdr >= 0 ? "pos" : "neg"}>{rpSigned(r.profitIdr)}</strong></li>
                ))}</ul>
              )}
              <h3 className="card-title alloc-title">Per Bot</h3>
              {data.advanced.byBot.length === 0 ? <p className="muted">Belum ada trade tertutup.</p> : (
                <ul className="pair-bars pair-bars-wide">{data.advanced.byBot.map((r) => (
                  <li key={r.key}><span className="pair-name">{r.label}</span><span className="muted small">{num(r.closedTrades)} trade · win {pctPlain(r.winRate,0)}</span><strong className={r.profitIdr >= 0 ? "pos" : "neg"}>{rpSigned(r.profitIdr)}</strong></li>
                ))}</ul>
              )}
              <h3 className="card-title alloc-title">Distribusi Profit/Loss Trade Tertutup</h3>
              <ul className="pair-bars pair-bars-wide">{data.advanced.distribution.map((r) => (
                <li key={r.label}><span className="pair-name">{r.label}</span><span className="muted small">{data.totalTrades ? pctPlain((r.count / data.totalTrades) * 100, 0) : "0%"}</span><strong>{num(r.count)}</strong></li>
              ))}</ul>
            </section>
          )}

          <section className="card">
            <h2 className="card-title">Posisi Terbuka</h2>
            {!data.openPositions?.length ? <p className="muted">Tidak ada posisi terbuka.</p> : (
              <ul className="pair-bars pair-bars-wide">{data.openPositions.map((pos) => (
                <li key={String(pos.botId)}><span className="pair-name">{pos.pair} · {pos.direction}</span><span className="muted small">masuk {rp(pos.entryPriceIdr)} · kini {pos.currentPriceIdr == null ? "—" : rp(pos.currentPriceIdr)}</span><strong className={(pos.unrealizedProfitLossIdr ?? 0) >= 0 ? "pos" : "neg"}>{pos.unrealizedProfitLossIdr == null ? "—" : `${rpSigned(pos.unrealizedProfitLossIdr)} (${pct(pos.unrealizedProfitLossPct ?? 0)})`}</strong></li>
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
          </AdvancedSection>
        </>
      ) : null}
      <AdvancedSection heading="Uji strategi & status sistem" description="Backtest memakai data lama; status sistem untuk pemeriksaan teknis">
        <OpsCard />
        <BacktestCard />
      </AdvancedSection>
    </div>
  );
}
