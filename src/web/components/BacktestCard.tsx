import { useEffect, useState } from "react";
import { api } from "../api";
import type { BacktestResult, Risk, Strategy } from "../types";
import { num, pct, pctPlain, rp, rpSigned } from "../format";
import { CustomSelect } from "./controls";
import { MoneyInput } from "./MoneyInput";
import { LockedPanel, featureReason, useProfileEntitlement } from "./entitlement";
import { LockIcon } from "./icons";

const BACKTEST_STATE_KEY = "tuyul:backtest-state-v1";
type BacktestState = { pair: string; strategy: Strategy; risk: Risk; interval: string; limit: number; capitalIdr: number; source?: string; result: BacktestResult | null };
function loadBacktestState(): Partial<BacktestState> {
  try { const raw = sessionStorage.getItem(BACKTEST_STATE_KEY); return raw ? JSON.parse(raw) as Partial<BacktestState> : {}; } catch { return {}; }
}

/**
 * Catatan asumsi dari server ditampilkan sebagai poin berjudul dengan
 * bahasa lebih sederhana, tanpa menghilangkan makna/peringatan.
 * Catatan tak dikenal tampil apa adanya.
 */
const ASSUMPTION_PRESENTATION: { match: string; title: string; text: string }[] = [
  {
    match: "Candle historis Binance",
    title: "Sumber data",
    text: "Sumber candle mengikuti label hasil (mainnet read-only = pasar asli tanpa order Live; testnet = bukan pasar asli). Hasil masa lalu bukan janji hasil berikutnya.",
  },
  {
    match: "fee taker 0,10%",
    title: "Biaya transaksi",
    text: "Strategi, fee taker 0,10%, spread, dan slippage sama seperti engine paper.",
  },
  {
    match: "Timescale:",
    title: "Timescale",
    text: "Interval 1m adalah basis yang sama dengan entry live (candle tertutup). Interval lain berarti jendela indikator berdurasi lain dan hasilnya tidak langsung sebanding dengan live; bukti edge hanya dari 1m.",
  },
  {
    match: "TP/SL beku",
    title: "TP/SL beku",
    text: "TP/SL, ambang entry, dan grid band dibekukan selama backtest (parameter yang diisi, atau profil dasar strategi+risiko) dan tidak berubah mengikuti volatilitas candle.",
  },
  {
    match: "harga close candle",
    title: "Harga yang dinilai",
    text: "Hanya harga penutupan (close) tiap candle yang dinilai. Sentuhan TP/SL di tengah candle (high/low) tidak disimulasikan.",
  },
  {
    match: "Kurs USD/IDR dianggap konstan",
    title: "Kurs & cakupan",
    text: "Kurs USD/IDR dianggap tetap selama periode. Risiko gabungan banyak bot tidak ikut dihitung (satu bot saja).",
  },
  {
    match: "Walk-forward segmen berurutan",
    title: "Walk-forward",
    text: "Diuji per segmen berurutan dengan pengaturan tetap, tanpa optimasi parameter di segmen latih. Tiap segmen mulai tanpa posisi, dengan pemanasan dari riwayat sebelumnya.",
  },
];

function presentAssumption(note: string): { title: string; text: string } {
  const found = ASSUMPTION_PRESENTATION.find((a) => note.includes(a.match));
  return found ? { title: found.title, text: found.text } : { title: "Catatan", text: note };
}

/** Kartu backtest + walk-forward candle historis mainnet read-only/testnet. */
export function BacktestCard() {
  const [saved] = useState(loadBacktestState);
  const [pair, setPair] = useState(saved.pair ?? "BTC/USDT");
  const [strategy, setStrategy] = useState<Strategy>(saved.strategy ?? "scalping");
  const [risk, setRisk] = useState<Risk>(saved.risk ?? "sedang");
  const [interval, setIntervalValue] = useState(saved.interval ?? "1m");
  const [limit, setLimit] = useState(saved.limit ?? 500);
  const [capitalIdr, setCapitalIdr] = useState(saved.capitalIdr ?? 10_000_000);
  const [source, setSource] = useState(saved.source ?? "mainnet");
  const [takeProfitPct, setTakeProfitPct] = useState("");
  const [stopLossPct, setStopLossPct] = useState("");
  const [result, setResult] = useState<BacktestResult | null>(saved.result ?? null);
  useEffect(() => {
    try { sessionStorage.setItem(BACKTEST_STATE_KEY, JSON.stringify({ pair, strategy, risk, interval, limit, capitalIdr, source, result } satisfies BacktestState)); } catch { /* penyimpanan penuh/nonaktif: hasil tetap di state halaman */ }
  }, [pair, strategy, risk, interval, limit, capitalIdr, source, result]);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const { entitlement, loading: entitlementLoading } = useProfileEntitlement();
  const backtestAccess = entitlement?.features.backtestAdvanced;
  const advancedAllowed = Boolean(backtestAccess?.allowed);
  const advancedReason = entitlementLoading
    ? "Memeriksa paket akun…"
    : featureReason(backtestAccess, "Backtest lanjutan (candle di atas 500 dan walk-forward) khusus Premium.");
  // Hasil tersimpan dari sesi Premium tidak boleh mengunci akun Gratis
  // di pilihan candle yang tidak bisa dipilih lagi.
  useEffect(() => {
    if (!entitlementLoading && !advancedAllowed && limit > 500) setLimit(500);
  }, [entitlementLoading, advancedAllowed, limit]);

  const run = async () => {
    setRunning(true);
    setError(null);
    try {
      const next = await api.post<BacktestResult>("/api/backtest", {
        pair: pair.trim().toUpperCase(), strategy, risk, interval, source,
        limit: advancedAllowed ? limit : Math.min(limit, 500),
        capitalIdr,
        ...(takeProfitPct.trim() ? { takeProfitPct: Number(takeProfitPct.replace(",", ".")) } : {}),
        ...(stopLossPct.trim() ? { stopLossPct: Number(stopLossPct.replace(",", ".")) } : {}),
        walkForward: advancedAllowed,
        ...(advancedAllowed ? { folds: 4 } : {}),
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
          Sumber data
          <CustomSelect value={source} ariaLabel="Sumber data backtest" onChange={setSource}
            options={[{ value: "mainnet", label: "Mainnet (pasar asli, read-only)" }, { value: "testnet", label: "Testnet (bukan pasar asli)" }]} />
        </label>
        <label className="field">
          Interval candle
          <CustomSelect
            value={interval}
            ariaLabel="Interval candle backtest"
            onChange={setIntervalValue}
            options={["1m", "5m", "15m", "1h", "4h", "1d"].map((v) => ({ value: v, label: v === "1m" ? "1m · sama dengan entry live" : `${v} · timescale berbeda` }))}
          />
        </label>
        <label className="field">
          Jumlah candle{!advancedAllowed && <> <LockIcon className="inline-icon" /> <span className="muted small">di atas 500 khusus Premium</span></>}
          <CustomSelect
            value={limit}
            ariaLabel="Jumlah candle backtest"
            onChange={setLimit}
            options={[200, 500, 1000, 2000].map((v) => ({
              value: v,
              label: v > 500 && !advancedAllowed ? `${v} · Premium terkunci` : String(v),
              disabled: v > 500 && !advancedAllowed,
              disabledReason: advancedReason,
            }))}
          />
        </label>
        <label className="field">
          TP bersih bot (%) · opsional
          <input value={takeProfitPct} onChange={(e) => setTakeProfitPct(e.target.value)} placeholder="kosong = profil dasar" inputMode="decimal" />
        </label>
        <label className="field">
          SL kotor bot (%) · opsional
          <input value={stopLossPct} onChange={(e) => setStopLossPct(e.target.value)} placeholder="kosong = profil dasar" inputMode="decimal" />
        </label>
        <label className="field">
          Modal simulasi (Rp)
          <MoneyInput value={capitalIdr} onChange={setCapitalIdr} placeholder="10.000.000" />
        </label>
        <button type="button" className="btn btn-primary btn-block" disabled={running} onClick={() => void run()}>
          {running ? "Menjalankan backtest…" : "Jalankan Backtest"}
        </button>
      </div>
      {!advancedAllowed && (
        <LockedPanel
          heading="Walk-forward terkunci · Premium"
          reason={`${advancedReason} Paket Gratis tetap bisa backtest dasar sampai 500 candle.`}
        />
      )}
      {error && <p className="notice err" role="alert">{error}</p>}
      {result && (
        <section className="backtest-result" aria-label="Hasil backtest">
          <div className="backtest-result-head"><strong>Hasil Backtest</strong><span className={result.totalReturnPct >= 0 ? "pos" : "neg"}>{pct(result.totalReturnPct)}</span></div>
          <p className="muted small backtest-result-meta">
            {result.pair} • {result.candleCount} candle {result.interval} •{" "}
            {result.from?.slice(0, 10)} s.d. {result.to?.slice(0, 10)} • {result.sourceLabel ?? result.source}
            {result.fallbackReason ? ` • fallback: ${result.fallbackReason}` : ""}
            {result.timescale ? <> • {result.timescale.label}</> : null}
            {result.takeProfitPct != null && result.stopLossPct != null
              ? <> • TP/SL beku {result.takeProfitPct}% / {result.stopLossPct}% ({result.tpSlSource === "parameter" ? "parameter" : "profil dasar"})</>
              : null}
          </p>
          {result.edge && <p className="notice" role="status">Bukti edge: <strong>{result.edge.status.replaceAll("_", " ")}</strong> — {result.edge.reasons.join(" ")}</p>}
          {result.closedTrades < 30 && <p className="notice err" role="status">Belum cukup data: trade tertutup kurang dari 30, angka di bawah belum layak dijadikan bukti.</p>}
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
              <strong className="kpi-value">{rpSigned(-(result.totalFeeSlippageIdr ?? result.totalFeesIdr + result.totalExecutionCostIdr))}</strong>
            </div></div>
            <div className="metric-card"><div><span className="muted small">Rata-rata / Trade</span><strong className="kpi-value">{result.expectancyIdr == null ? "—" : rpSigned(result.expectancyIdr)}</strong></div></div>
            <div className="metric-card"><div><span className="muted small">Profit Factor</span><strong className="kpi-value">{result.profitFactor ?? "—"}</strong></div></div>
            <div className="metric-card"><div><span className="muted small">Sharpe / Sortino</span><strong className="kpi-value">{result.sharpeRatio ?? "—"} / {result.sortinoRatio ?? "—"}</strong></div></div>
            <div className="metric-card"><div><span className="muted small">Waktu Memegang Posisi</span><strong className="kpi-value">{pctPlain(result.exposurePct, 0)}</strong></div></div>
            <div className="metric-card"><div><span className="muted small">Buy &amp; Hold DD</span><strong className="kpi-value neg">-{pctPlain(result.buyHoldMaxDrawdownPct ?? 0)}</strong></div></div>
            {result.monteCarlo && <div className="metric-card"><div><span className="muted small">Monte Carlo p5 Ekuitas</span><strong className="kpi-value">{rp(result.monteCarlo.p5FinalEquityIdr)}</strong><span className="muted small">DD p95 -{pctPlain(result.monteCarlo.p95MaxDrawdownPct)}</span></div></div>}
          </div>
          <h3 className="card-title alloc-title">Uji Bertahap / Walk-Forward (4 bagian)</h3>
          {result.walkForward === null ? (
            <LockedPanel
              heading="Walk-forward terkunci · Premium"
              reason={typeof result.walkForwardLocked === "object" && result.walkForwardLocked?.reason
                ? result.walkForwardLocked.reason
                : advancedReason}
            />
          ) : (<>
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
          </>)}
          <div className="backtest-assumptions">
            <h3 className="card-title backtest-assumptions-title">Catatan &amp; Asumsi</h3>
            <ul className="backtest-assumptions-list">
              {result.assumptions.map((note) => {
                const item = presentAssumption(note);
                return (
                  <li key={note}>
                    <span className="backtest-assumption-dot" aria-hidden />
                    <p><strong>{item.title}.</strong> {item.text}</p>
                  </li>
                );
              })}
            </ul>
          </div>
        </section>
      )}
    </section>
  );
}
