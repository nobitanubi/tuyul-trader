import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Bot } from "../types";
import { balanceToneClass, balanceVsCapitalToneClass, pct, rp, rpSigned, riskLabel, strategyLabel } from "../format";
import { CheckIcon, ChevronRightIcon, CloseIcon, LockIcon, PauseIcon, PlayIcon, RobotIcon, ShieldIcon, SlidersIcon, StopIcon, SwapIcon, TargetIcon, TrendDownIcon, TrendUpIcon, WarningIcon } from "./icons";
import { useTradeMode } from "./trade-mode";
import { CustomCheckbox } from "./controls";
import { NotificationBell } from "./NotificationBell";
import { rewardRiskNet } from "../../shared/execution";

export { RobotIcon };

export function useLoad<T>(loader: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const loaderRef = useRef(loader);
  loaderRef.current = loader;
  const requestSeq = useRef(0);

  const reload = useCallback(async (options?: { silent?: boolean }) => {
    // Polling realtime memakai silent: angka berubah di tempatnya
    // tanpa flicker loading/layout bergeser.
    const seq = ++requestSeq.current;
    if (!options?.silent) setLoading(true);
    setError(null);
    try {
      const next = await loaderRef.current();
      // Respons lama yang datang belakangan tidak boleh menimpa
      // data yang lebih baru (race polling vs mutasi/polling lain).
      // Payload identik (polling saat tidak ada perubahan) tidak
      // memicu render ulang seluruh halaman.
      if (seq === requestSeq.current) {
        setData((prev) =>
          prev !== null && JSON.stringify(prev) === JSON.stringify(next) ? prev : next,
        );
      }
    } catch (e) {
      if (seq === requestSeq.current)
        setError(e instanceof Error ? e.message : "Terjadi kesalahan.");
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { data, setData, error, loading, reload };
}

/**
 * Polling data berkala supaya angka mengikuti pergerakan bot
 * realtime tanpa refresh manual. Berhenti saat tab tersembunyi,
 * langsung muat ulang saat tab terlihat lagi. Endpoint yang
 * di-poll semuanya GET baca-saja (tidak memutasi snapshot).
 */
export function useLivePolling(
  reload: (options?: { silent?: boolean }) => Promise<void>,
  intervalMs: number,
) {
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  useEffect(() => {
    let inFlight = false;
    const tick = () => {
      if (document.hidden || inFlight) return;
      inFlight = true;
      void reloadRef.current({ silent: true }).finally(() => {
        inFlight = false;
      });
    };
    const timer = window.setInterval(tick, intervalMs);
    const onVisibility = () => {
      if (!document.hidden) void reloadRef.current({ silent: true });
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [intervalMs]);
}

export function Loading({ label = "Memuat data…" }: { label?: string }) {
  return (
    <div className="state-box" role="status">
      <div className="spinner" aria-hidden />
      <p>{label}</p>
    </div>
  );
}

export function ErrorBox({
  message,
  onRetry,
}: {
  message: string;
  onRetry: () => void;
}) {
  return (
    <div className="state-box error" role="alert">
      <p className="state-title">Gagal memuat</p>
      <p>{message}</p>
      <button type="button" className="btn btn-primary" onClick={onRetry}>
        Coba lagi
      </button>
    </div>
  );
}

export interface ToastMessage {
  id: number;
  text: string;
}

let toastSeq = 0;

/**
 * State toast dengan id unik per kemunculan. Tanpa id, pesan yang sama
 * persis (mis. "Pengaturan disimpan." dua kali) dianggap state tidak
 * berubah oleh React sehingga timer hilang-otomatis tidak jalan lagi
 * dan toast bisa nyangkut / tidak muncul ulang.
 */
export function useToast(): [
  ToastMessage | null,
  (text: string | null) => void,
] {
  const [message, setMessage] = useState<ToastMessage | null>(null);
  const set = useCallback((text: string | null) => {
    setMessage(text ? { id: ++toastSeq, text } : null);
  }, []);
  return [message, set];
}

/**
 * Notifikasi aksi (sukses/error) sebagai overlay melayang di dalam
 * .toast-stack (fixed di atas navigasi bawah, tidak menggeser layout,
 * sukses + error bertumpuk rapi tidak saling menimpa).
 * Hilang otomatis: sukses 3 detik, error 5 detik (+ animasi 0,3 detik),
 * atau ditutup manual lewat tombol X.
 */
export function Toast({
  message,
  tone,
  onDismiss,
}: {
  message: ToastMessage | null;
  tone: "ok" | "err";
  onDismiss: () => void;
}) {
  const [leaving, setLeaving] = useState(false);
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;
  const messageId = message?.id ?? null;

  useEffect(() => {
    if (messageId === null) return;
    setLeaving(false);
    const visibleMs = tone === "err" ? 5_000 : 3_000;
    const hide = window.setTimeout(() => setLeaving(true), visibleMs);
    const done = window.setTimeout(
      () => dismissRef.current(),
      visibleMs + 300,
    );
    return () => {
      window.clearTimeout(hide);
      window.clearTimeout(done);
    };
  }, [messageId, tone]);

  if (!message) return null;
  return (
    <div
      className={`toast toast-${tone}${leaving ? " toast-leaving" : ""}`}
      role={tone === "err" ? "alert" : "status"}
      aria-live={tone === "err" ? "assertive" : "polite"}
    >
      {tone === "ok" ? (
        <CheckIcon className="toast-icon" />
      ) : (
        <WarningIcon className="toast-icon" />
      )}
      <span className="toast-text">{message.text}</span>
      <button
        type="button"
        className="toast-close"
        aria-label="Tutup notifikasi"
        onClick={onDismiss}
      >
        <CloseIcon />
      </button>
    </div>
  );
}

/** Menu lanjutan: tertutup default. */
export function AdvancedSection({ heading, description, children }: { heading: string; description: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <section className="advanced-section">
      <button type="button" className={`advanced-toggle ${open ? "is-open" : ""}`} aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span><strong>{heading}</strong><small>{description}</small></span>
        <ChevronRightIcon className="advanced-chevron" />
      </button>
      {open && <div className="advanced-content">{children}</div>}
    </section>
  );
}

export function Toggle({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={`toggle ${checked ? "on" : ""}`}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span className="toggle-knob" />
    </button>
  );
}

export function LineChart({
  series,
  height = 150,
}: {
  series: { label: string; valueIdr: number }[];
  height?: number;
}) {
  if (series.length === 0)
    return <p className="muted center">Belum ada data grafik.</p>;
  const w = 340;
  const h = height;
  const pad = 10;
  const values = series.map((s) => s.valueIdr);
  const min = Math.min(...values, 0);
  const max = Math.max(...values, 0);
  const range = max - min || 1;
  const x = (i: number) =>
    series.length === 1 ? w / 2 : pad + (i * (w - pad * 2)) / (series.length - 1);
  const y = (v: number) => h - 14 - ((v - min) / range) * (h - 34);
  const points = series.map((s, i) => `${x(i)},${y(s.valueIdr)}`).join(" ");
  const area = `${pad},${h - 8} ${points} ${w - pad},${h - 8}`;
  const last = series[series.length - 1];
  const positive = last.valueIdr >= 0;
  // Label sumbu X dibuat jarang (maksimal 5) agar periode 1–3 bulan
  // tidak saling tabrakan di layar kecil; titik grafik tetap semua.
  const labelStep = Math.max(1, Math.ceil((series.length - 1) / 4));
  const showLabel = (i: number) => i === 0 || i === series.length - 1 || i % labelStep === 0;
  return (
    <figure className="chart" aria-label={`Grafik performa, titik terakhir ${rp(last.valueIdr)}`}>
      <div className="chart-plot">
      <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" role="img">
        <defs>
          <linearGradient id="chartFill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#2ee6a8" stopOpacity="0.35" />
            <stop offset="100%" stopColor="#8b5cf6" stopOpacity="0.03" />
          </linearGradient>
          <linearGradient id="chartLine" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stopColor="#4ade80" />
            <stop offset="100%" stopColor="#a78bfa" />
          </linearGradient>
        </defs>
        {[0.25, 0.55, 0.85].map((f) => (
          <line key={f} x1={pad} x2={w - pad} y1={h * f} y2={h * f} className="chart-grid" />
        ))}
        {series.map((s, i) => (
          <line key={`v-${i}`} x1={x(i)} x2={x(i)} y1={8} y2={h - 8} className="chart-grid" />
        ))}
        <polygon points={area} fill="url(#chartFill)" />
        <polyline points={points} fill="none" stroke="url(#chartLine)" strokeWidth="1.4" vectorEffect="non-scaling-stroke" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      {/* Titik = overlay HTML 1:1 (bukan circle SVG) agar tidak
          gepeng oleh skala SVG non-uniform;
          posisi persen mengikuti koordinat data persis. */}
      <div className="chart-marker-layer" aria-hidden="true">
        {series.map((s, i) => (
          <span
            key={`${s.label}-${i}`}
            className={`chart-html-dot${positive ? "" : " neg"}${i === series.length - 1 ? " is-endpoint" : ""}`}
            style={{ left: `${(x(i) / w) * 100}%`, top: `${(y(s.valueIdr) / h) * 100}%` }}
          />
        ))}
      </div>
      </div>
      <div className="chart-axis-labels" aria-hidden="true">
        {series.map((s, i) => showLabel(i) ? <span key={`${s.label}-${i}`}>{s.label}</span> : null)}
      </div>
    </figure>
  );
}

/**
 * Grafik Performa 1 Hari (24 jam) beranda: satu garis per bot
 * (warna berbeda per bot, legenda pair + total 24 jam bertanda +/−),
 * profit terealisasi per jam 24 jam terakhir dari transaksi tertutup
 * bot itu; bot tanpa transaksi garisnya di nol.
 * Skala sumbu Y dua arah simetris terhadap garis nol tegas berlabel
 * 0: plus naik di atas nol, minus turun di bawahnya — bukan
 * normalisasi min-ke-bawah. Total akun 24 jam + persen di kepala
 * kartu (basis modal disetor, dari API). Label jam tiap 3 jam
 * (selaras jam dinding 00.00/03.00/…) teks kecil. Garis tipis
 * seragam 1.4px, tanpa glow.
 */
const BOT_LINE_COLORS = [
  "#2ee6a8", "#a78bfa", "#38bdf8", "#fbbf24",
  "#fb7185", "#f472b6", "#34d399", "#818cf8",
  "#facc15", "#22d3ee", "#e879f9", "#a3e635",
];

export function Performance24Chart({
  series,
  summary,
  height = 138,
}: {
  series: { label: string; valueIdr: number }[];
  summary: {
    totalIdr: number;
    totalPct: number;
    best: { label: string; valueIdr: number };
    worst: { label: string; valueIdr: number };
    currentHourLabel: string;
    bots: {
      botId: number | null;
      pair: string;
      strategy: string | null;
      totalIdr: number;
      valuesIdr: number[];
    }[];
  };
  height?: number;
}) {
  if (series.length === 0)
    return <p className="muted center">Belum ada data grafik.</p>;
  const w = 340;
  const h = height;
  const padL = 24;
  const padR = 10;
  const top = 12;
  const bottom = h - 12;
  // Garis yang digambar = per bot; tanpa bot, garis total (nol).
  const lines = summary.bots.length
    ? summary.bots.map((b, i) => ({
        key: b.botId === null ? "lainnya" : `bot-${b.botId}`,
        pair: b.pair,
        strategy: b.strategy,
        totalIdr: b.totalIdr,
        values: b.valuesIdr,
        color: b.botId === null ? "#a7aed6" : BOT_LINE_COLORS[i % BOT_LINE_COLORS.length],
      }))
    : [{
        key: "total",
        pair: "Semua bot",
        strategy: null,
        totalIdr: summary.totalIdr,
        values: series.map((pt) => pt.valueIdr),
        color: BOT_LINE_COLORS[0],
      }];
  const allValues = lines.flatMap((l) => l.values);
  const rawMin = Math.min(...allValues, 0);
  const rawMax = Math.max(...allValues, 0);
  // Domain simetris [-batas, +batas]: 0 selalu di tengah, minus
  // benar-benar di bawah garis nol, plus di atasnya.
  const bound = Math.max(Math.abs(rawMin), Math.abs(rawMax)) * 1.18 || 1;
  const min = -bound;
  const range = bound * 2;
  const x = (i: number) =>
    series.length === 1 ? w / 2 : padL + (i * (w - padL - padR)) / (series.length - 1);
  const y = (v: number) => bottom - ((v - min) / range) * (bottom - top);
  const zeroY = y(0);
  const lastIdx = series.length - 1;
  const totalTone =
    summary.totalIdr > 0 ? "pos" : summary.totalIdr < 0 ? "neg" : "balance-zero";
  const hourOf = (label: string) => Number.parseInt(label, 10);
  // Label sumbu X sebagai teks HTML (bukan teks SVG yang menyusut
  // mengikuti viewBox): ukuran tetap terbaca di 320px maupun desktop.
  // Maksimal 5 label (awal, tiap 6 jam, terakhir) agar tidak rapat.
  const axisIdx = [...new Set([0, ...series.map((pt, i) => hourOf(pt.label) % 6 === 0 ? i : -1).filter((i) => i >= 0), lastIdx])].sort((a, b) => a - b);
  return (
    <div className="perf24">
      <div className="perf24-head">
        <div>
          <p className="perf24-total-label">Total 24 jam</p>
          <p className={`perf24-total ${totalTone}`}>
            {rpSigned(summary.totalIdr)}
            <span className="perf24-pct">{pct(summary.totalPct)}</span>
          </p>
        </div>
        <p className="perf24-now-label">
          Jam ini
          <span>{summary.currentHourLabel}</span>
        </p>
      </div>
      <figure
        className="chart"
        aria-label={`Grafik performa 24 jam per bot, total ${rpSigned(summary.totalIdr)}. ${lines.map((l) => `${l.pair} ${rpSigned(l.totalIdr)}`).join(", ")}`}
      >
        <div className="chart-plot">
        <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" role="img">
          {[0.25, 0.75].map((f) => (
            <line key={f} x1={padL} x2={w - padR} y1={top + (bottom - top) * f} y2={top + (bottom - top) * f} className="chart-grid" />
          ))}
          {series.map((pt, i) =>
            hourOf(pt.label) % 3 === 0 ? (
              <line key={`v-${i}`} x1={x(i)} x2={x(i)} y1={top} y2={bottom} className="chart-grid" />
            ) : null,
          )}
          {/* Penanda jam sekarang (bucket terakhir). */}
          <line x1={x(lastIdx)} x2={x(lastIdx)} y1={top} y2={bottom} className="chart-now-line" />
          {lines.map((line) => (
            <g key={line.key}>
              <polyline
                points={line.values.map((v, i) => `${x(i)},${y(v)}`).join(" ")}
                fill="none"
                stroke={line.color}
                strokeWidth="1.4"
                vectorEffect="non-scaling-stroke"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </g>
          ))}
          {/* Garis nol tegas: plus di atas, minus di bawah. Label 0
              berupa overlay HTML di bawah agar tidak ikut teregang
              non-uniform oleh skala SVG responsif (gepeng). */}
          <line x1={padL} x2={w - padR} y1={zeroY} y2={zeroY} className="chart-zero" />
        </svg>
        <span
          className="chart-zero-label"
          style={{ top: `${(zeroY / h) * 100}%` }}
          aria-hidden="true"
        >0</span>
        {/* Titik per bot = overlay HTML 1:1 anti-gepeng, posisi
            persen dari koordinat data yang sama dengan garisnya. */}
        <div className="chart-marker-layer" aria-hidden="true">
          {lines.flatMap((line) =>
            line.values.map((v, i) =>
              v !== 0 || i === lastIdx ? (
                <span
                  key={`${line.key}-d-${i}`}
                  className={`chart-html-dot${i === lastIdx ? " is-endpoint" : ""}`}
                  style={{
                    left: `${(x(i) / w) * 100}%`,
                    top: `${(y(v) / h) * 100}%`,
                    background: line.color,
                  }}
                />
              ) : null,
            ),
          )}
        </div>
        </div>
        <div className="chart-axis-labels perf24-axis" aria-hidden="true">
          {axisIdx.map((i) => (
            <span key={`axis-${i}`} className={i === lastIdx ? "chart-axis-now" : undefined}>
              {series[i].label}
              {i === lastIdx && <small>Sekarang</small>}
            </span>
          ))}
        </div>
      </figure>
      <ul className="perf24-legend" aria-label="Legenda bot">
        {lines.map((line) => (
          <li key={line.key}>
            <span className="perf24-swatch" style={{ background: line.color }} aria-hidden />
            <span className="perf24-legend-text">
              <span className="perf24-legend-pair">{line.pair}</span>
              <span className="perf24-legend-detail">
                {line.strategy ? (
                  <span className="perf24-legend-strategy muted">{strategyLabel[line.strategy] ?? line.strategy}</span>
                ) : <span />}
                <strong className={line.totalIdr > 0 ? "pos" : line.totalIdr < 0 ? "neg" : "balance-zero"}>
                  {rpSigned(line.totalIdr)}
                </strong>
              </span>
            </span>
          </li>
        ))}
      </ul>
      <div className="perf24-indicators">
        <span>
          Jam tertinggi <strong className={summary.best.valueIdr > 0 ? "pos" : "balance-zero"}>{rpSigned(summary.best.valueIdr)}</strong>
          <span className="muted"> · {summary.best.label}</span>
        </span>
        <span>
          Jam terendah <strong className={summary.worst.valueIdr < 0 ? "neg" : "balance-zero"}>{rpSigned(summary.worst.valueIdr)}</strong>
          <span className="muted"> · {summary.worst.label}</span>
        </span>
      </div>
    </div>
  );
}

export function coinOf(pair: string): string {
  return pair.split("/")[0]?.slice(0, 4) ?? "?";
}

/**
 * Header branding + switch Testnet/Live, sticky di semua halaman.
 * Mode hanya status UI tersimpan per akun; eksekusi order uang asli
 * tetap terkunci (tidak ada host/key live yang diaktifkan di sini).
 */
export function AppHeader() {
  const { mode: tradeMode, isLive, setMode: applyTradeMode, label } = useTradeMode();
  const [liveModalOpen, setLiveModalOpen] = useState(false);
  const [liveAgree, setLiveAgree] = useState(false);
  const [liveConfirmText, setLiveConfirmText] = useState("");
  const headerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const header = headerRef.current;
    if (!header) return;
    const updateHeight = () => {
      document.documentElement.style.setProperty(
        "--app-header-height",
        `${header.getBoundingClientRect().height}px`,
      );
    };
    updateHeight();
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(updateHeight);
      observer.observe(header);
      return () => observer.disconnect();
    }
    window.addEventListener("resize", updateHeight);
    return () => window.removeEventListener("resize", updateHeight);
  }, [isLive]);

  return (
    <header ref={headerRef} className={`app-header ${isLive ? "app-header-live" : "app-header-testnet"}`}>
      <div className="page-head">
        <div className="brand">
          <span className="brand-mark" aria-hidden><RobotIcon /></span>
          <span className="app-title brand-text">Tuyul Trader</span>
        </div>
        <NotificationBell />
        <div className="mode-switch" role="group" aria-label="Mode trading">
          <button type="button" className={`mode-btn ${tradeMode === "testnet" ? "mode-btn-on-testnet" : ""}`} aria-pressed={tradeMode === "testnet"} onClick={() => applyTradeMode("testnet")}>
            <span className="online-dot" aria-hidden />Testnet
          </button>
          <button type="button" className={`mode-btn ${tradeMode === "live" ? "mode-btn-on-live" : ""}`} aria-pressed={tradeMode === "live"} aria-label="Live, eksekusi terkunci" onClick={() => { if (tradeMode !== "live") { setLiveAgree(false); setLiveConfirmText(""); setLiveModalOpen(true); } }}>
            <LockIcon className="mode-lock-icon" /> Live
            <span className="mode-locked-badge">Terkunci</span>
          </button>
        </div>
      </div>
      <p className={`mode-strip header-mode-strip ${isLive ? "mode-strip-live" : "mode-strip-testnet"}`} role="status">
        {isLive && <><WarningIcon className="inline-icon" /> <LockIcon className="inline-icon" /></>} {label.strip}
        {isLive ? " Order uang asli belum berjalan." : ""}
      </p>
      {/* Portal ke body: header sticky memakai backdrop-filter yang
          mengurung posisi fixed keturunannya, jadi tanpa portal modal
          terpusat di area header, bukan di tengah layar. */}
      {liveModalOpen && createPortal(
        <div className="asset-modal-backdrop live-modal-backdrop" role="presentation" onClick={() => setLiveModalOpen(false)}>
          <div className="asset-modal live-modal" role="dialog" aria-modal="true" aria-labelledby="live-modal-title" onClick={(e) => e.stopPropagation()}>
            <h2 id="live-modal-title" className="card-title">Peringatan Mode Live</h2>
            <p>Mode Live memakai uang asli. Trading bisa rugi, termasuk kehilangan modal.</p>
            <ul className="live-warning-list">
              <li>Pastikan API key live hanya izin trade, tanpa withdrawal.</li>
              <li>Periksa batas risiko tiap bot sebelum aktivasi.</li>
              <li>Stop darurat per bot dan global tetap harus siap dipakai.</li>
              <li>Trading live masih terkunci sampai key live diisi di Profil dan aktivasi final dilakukan.</li>
            </ul>
            <label className="live-agree">
              <CustomCheckbox ariaLabel="Saya paham risiko mode Live" checked={liveAgree} onChange={setLiveAgree} />
              <span>Saya paham risikonya dan bertanggung jawab atas keputusan trading saya.</span>
            </label>
            <label className="field">
              <span>Ketik LIVE untuk konfirmasi</span>
              <input type="text" autoComplete="off" value={liveConfirmText} onChange={(e) => setLiveConfirmText(e.target.value)} placeholder="LIVE" />
            </label>
            <div className="live-modal-actions">
              <button type="button" className="btn btn-ghost" onClick={() => setLiveModalOpen(false)}>Batal</button>
              <button type="button" className="btn btn-danger" disabled={!liveAgree || liveConfirmText !== "LIVE"} onClick={() => { applyTradeMode("live"); setLiveModalOpen(false); }}>
                Saya paham, pilih Live
              </button>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </header>
  );
}

export function BotCard({
  bot,
  onToggle,
  onEmergencyStop,
  onReactivate,
  onOpenPanel,
  panelOpen = false,
  busy,
  simple = false,
  onSelect,
  highlighted = false,
  globalStopped = false,
  children,
  panel,
}: {
  bot: Bot;
  /** Pause/Lanjut; hanya kartu lengkap halaman Bot. */
  onToggle?: (bot: Bot) => void;
  onEmergencyStop?: (bot: Bot) => void;
  onReactivate?: (bot: Bot) => void;
  /**
   * Klik seluruh kartu simpel beranda: menuju halaman Bot dan
   * menyorot bot ini. Kartu beranda tanpa tombol aksi sama sekali.
   */
  onSelect?: (bot: Bot) => void;
  /** Penanda visual sesaat saat ditunjuk dari beranda. */
  highlighted?: boolean;
  /** Stop Semua global aktif: tick otomatis beku, status individual
   *  tidak diubah; Stop Darurat/tutup manual per bot tetap bisa. */
  globalStopped?: boolean;
  /** Membuka satu blok gabungan pengaturan + detail bot. */
  onOpenPanel?: (bot: Bot) => void;
  panelOpen?: boolean;
  busy?: boolean;
  /**
   * Varian simpel khusus beranda: pair + status + Profit/Loss saja,
   * tanpa badge strategi dan grid Modal/Win Rate/Risiko.
   * Kartu lengkap tetap dipakai di halaman Bot.
   */
  simple?: boolean;
  /** Grafik pergerakan realtime bot ini. */
  children?: React.ReactNode;
  /** Isi modal Atur & Detail (dirender pemanggil sebagai modal). */
  panel?: React.ReactNode;
}) {
  const stopped = Boolean(bot.emergencyStopped);
  const exitOnly = Boolean(bot.emergencyExitOnly) && !stopped;
  const remainingQty = bot.openPosition?.quantity ?? null;
  const closeOnTarget = Boolean(bot.closeOnTarget);
  const active = bot.status === "aktif" && !stopped && !globalStopped;
  const paused = bot.status === "jeda" && !stopped && !exitOnly && !closeOnTarget;
  const hasOpenPosition = Boolean(bot.openPosition) || Boolean(bot.positionDirection);
  const strategy = strategyLabel[bot.strategy] ?? bot.strategy;
  const stale = bot.pnlRealtime === false;
  // Urutan baca kartu lengkap: identitas -> status -> angka kunci ->
  // grafik -> aksi terakhir -> tepat 3 tombol sejajar.
  // Varian simpel (beranda): Profit/Loss saja, tanpa tombol aksi; seluruh
  // kartu diklik untuk menuju bot ini di halaman Bot.
  const clickable = simple && Boolean(onSelect);
  const [showTechnical, setShowTechnical] = useState(false);
  const pendingCount = bot.pendingOrders?.length ?? 0;
  const hasStatusBadge = globalStopped || stopped || exitOnly || closeOnTarget || paused || pendingCount > 0 || Boolean(bot.exitOnlyReason) || Boolean(bot.positionDirection);
  const statusBadges = (
    <>
      {globalStopped && !stopped && <span className="badge badge-amber badge-stopped">Stop global aktif</span>}
      {stopped && <span className="badge badge-amber badge-stopped">Stop Darurat · Ditutup</span>}
      {exitOnly && (
        <span className="badge badge-amber badge-stopped">
          Stop Darurat · Sisa{remainingQty !== null ? ` ${remainingQty.toLocaleString("id-ID", { maximumFractionDigits: 8 })} ${bot.pair.split("/")[0]}` : ""} exit-only
        </span>
      )}
      {closeOnTarget && !stopped && !exitOnly && <span className="badge badge-amber badge-stopped">Tutup saat target</span>}
      {pendingCount > 0 && (
        <span className="badge badge-amber badge-stopped">
          Order pending ({pendingCount}) — rekonsiliasi
        </span>
      )}
      {bot.exitOnlyReason && !stopped && !exitOnly && !closeOnTarget && (
        <span className="badge badge-amber badge-stopped">{bot.exitOnlyReason}</span>
      )}
      {paused && (
        <span className="badge badge-amber badge-stopped">
          {globalStopped
            ? "Jeda — exit beku stop global"
            : hasOpenPosition
              ? "Jeda — exit dikawal"
              : "Jeda — entry berhenti"}
        </span>
      )}
      {bot.positionDirection && (
        <span className={`badge ${bot.positionDirection === "long" ? "badge-green" : "badge-red"}`}>
          {bot.positionDirection === "long" ? <TrendUpIcon className="inline-icon" /> : <TrendDownIcon className="inline-icon" />}
          {bot.positionDirection === "long" ? " Long" : " Short paper"}
        </span>
      )}
    </>
  );
  return (
    <article
      id={`bot-card-${bot.id}`}
      className={`bot-card ${simple ? "bot-card-simple" : ""} ${clickable ? "bot-card-clickable" : ""} ${highlighted ? "bot-card-highlight" : ""} ${active ? "active" : ""} ${stopped ? "emergency-stopped" : ""} ${exitOnly ? "emergency-exit-only" : ""} ${globalStopped ? "global-stopped" : ""}`}
      role={clickable ? "button" : undefined}
      tabIndex={clickable ? 0 : undefined}
      aria-label={clickable ? `Lihat bot ${bot.pair} di halaman Bot` : undefined}
      onClick={clickable ? () => onSelect?.(bot) : undefined}
      onKeyDown={
        clickable
          ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onSelect?.(bot);
              }
            }
          : undefined
      }
    >
      <div className="bot-head">
        <div className="bot-title">
          <span className="bot-pair">{bot.pair}</span>
          {bot.environment && (
            <span className={`badge ${bot.environment === "live" ? "badge-live-env" : "badge-muted"}`}>
              {bot.environment === "live" && <LockIcon className="inline-icon" />}
              {bot.environment === "live" ? "Live" : "Testnet"}
            </span>
          )}
          {!simple && <span className="badge badge-strategy">{strategy}</span>}
          {!simple && statusBadges}
        </div>
        {!simple && (
          <div className="bot-head-actions" role="group" aria-label={`Aksi bot ${bot.pair}`}>
            <button type="button" className="bot-icon-btn" aria-label="Atur & Detail" aria-haspopup="dialog" aria-expanded={panelOpen} disabled={busy || !onOpenPanel} onClick={() => onOpenPanel?.(bot)}>
              <SlidersIcon />
            </button>
            {stopped || closeOnTarget ? (
              <button type="button" className="bot-icon-btn bot-icon-btn-primary" aria-label={stopped ? "Aktifkan lagi" : "Batalkan tutup saat target"} disabled={busy} onClick={() => onReactivate?.(bot)}>
                <PlayIcon />
              </button>
            ) : (
              <button type="button" className="bot-icon-btn bot-icon-btn-primary" aria-label={bot.status === "aktif" ? "Pause — jeda entry, exit dikawal" : "Lanjut"} disabled={busy} onClick={() => onToggle?.(bot)}>
                {bot.status === "aktif" ? <PauseIcon /> : <PlayIcon />}
              </button>
            )}
            <button type="button" className="bot-icon-btn bot-icon-btn-danger" aria-label={globalStopped ? "Stop Darurat (tetap bisa saat Stop global aktif)" : "Stop Darurat"} disabled={busy || stopped} onClick={() => onEmergencyStop?.(bot)}>
              <StopIcon />
            </button>
          </div>
        )}
      </div>
      {simple ? (
        <p className="bot-simple-pnl">
          <span className="kv-label">Profit/Loss{stale ? " (basi)" : ""}</span>
          <span className={balanceToneClass(bot.pnlIdr)}>
            {rpSigned(bot.pnlIdr)} ({pct(bot.pnlPct)})
          </span>
        </p>
      ) : (
        <dl className="kv-grid kv-grid-4">
          <div className="kv">
            <dt>Saldo Realtime{stale ? " (basi)" : ""}</dt>
            <dd className={balanceVsCapitalToneClass(bot.balanceRealtimeIdr ?? bot.capitalIdr + bot.pnlIdr, bot.capitalIdr)}>
              {rp(bot.balanceRealtimeIdr ?? bot.capitalIdr + bot.pnlIdr)}
              <span className="kv-sub kv-sub-muted">Modal {rp(bot.capitalIdr)}</span>
            </dd>
          </div>
          <div className="kv">
            <dt>Profit/Loss{stale ? " (basi)" : ""}</dt>
            <dd className={balanceToneClass(bot.pnlIdr)}>
              {rpSigned(bot.pnlIdr)}
              <span className="kv-sub">{pct(bot.pnlPct)}</span>
            </dd>
          </div>
          <div className="kv">
            <dt>Transaksi Untung</dt>
            <dd>{bot.winRate.toLocaleString("id-ID")}%</dd>
          </div>
          <div className="kv">
            <dt>Risiko</dt>
            <dd className={`risk-${bot.risk}`}>{riskLabel[bot.risk] ?? bot.risk}</dd>
          </div>
        </dl>
      )}
      {!simple && (
        <button type="button" className="link-btn bot-technical-toggle" aria-expanded={showTechnical} onClick={() => setShowTechnical((v) => !v)}>
          {showTechnical ? "Sembunyikan detail teknis" : "Lihat detail teknis"}
        </button>
      )}
      {(simple || showTechnical) && bot.marketIndicators && (
        <p className="bot-indicators" aria-label="Indikator pergerakan harga pasar">
          <span className={bot.marketIndicators.trend === "naik" ? "pos" : bot.marketIndicators.trend === "turun" ? "neg" : "muted"}>
            {bot.marketIndicators.trend === "naik" ? <TrendUpIcon className="inline-icon" /> : bot.marketIndicators.trend === "turun" ? <TrendDownIcon className="inline-icon" /> : <SwapIcon className="inline-icon" />}
            {" "}{bot.marketIndicators.trend}
          </span>
          <span>RSI {bot.marketIndicators.rsi.toLocaleString("id-ID", { maximumFractionDigits: 0 })}</span>
          <span>Momentum {bot.marketIndicators.momentumPct >= 0 ? "+" : ""}{bot.marketIndicators.momentumPct.toLocaleString("id-ID", { maximumFractionDigits: 2 })}%</span>
          <span>Vol {bot.marketIndicators.volatilityPct.toLocaleString("id-ID", { maximumFractionDigits: 2 })}%/1m</span>
          {!simple && <span className="muted">indikator {bot.marketIndicators.timescaleLabel ?? "candle 1 menit tertutup"}{bot.marketIndicators.sampleCount != null ? ` · ${bot.marketIndicators.sampleCount} close` : ""}; exit dikawal tiap tick</span>}
          {!simple && <span>SMA5/20 {bot.marketIndicators.smaFast.toLocaleString("id-ID", { maximumFractionDigits: 2 })}/{bot.marketIndicators.smaSlow.toLocaleString("id-ID", { maximumFractionDigits: 2 })}</span>}
        </p>
      )}
      {showTechnical && !simple && bot.assetProfile && (
        <p className="bot-indicators bot-profile" aria-label="Profil aset dan target bot">
          <span><TargetIcon className="inline-icon" /> Aset {bot.assetProfile.label}</span>
          <span>TP bersih +{bot.assetProfile.takeProfitPct.toLocaleString("id-ID", { maximumFractionDigits: 2 })}%</span>
          <span>SL kotor -{bot.assetProfile.stopLossPct.toLocaleString("id-ID", { maximumFractionDigits: 2 })}%</span>
          <span>Rasio bersih {(rewardRiskNet(bot.assetProfile.takeProfitPct, bot.assetProfile.stopLossPct).ratio ?? 0).toLocaleString("id-ID", { maximumFractionDigits: 2 })}:1</span>
          {bot.riskState && (
            <span className={bot.riskState.drawdownPct >= bot.riskState.maxDrawdownPct ? "neg" : "muted"}>
              Drawdown puncak-ke-lembah {bot.riskState.drawdownPct.toLocaleString("id-ID", { maximumFractionDigits: 2 })}% / batas {bot.riskState.maxDrawdownPct}%
              {bot.riskState.exposureIdr != null ? ` · eksposur MTM ${rp(bot.riskState.exposureIdr)}` : bot.openPosition ? " · eksposur MTM — (harga basi)" : ""}
            </span>
          )}
          {bot.trailing?.active ? (
            <span className="pos"><ShieldIcon className="inline-icon" /> Trailing kunci bersih ≥ +{(bot.trailing.lockPct ?? 0).toLocaleString("id-ID", { maximumFractionDigits: 2 })}%</span>
          ) : (
            <span className="muted"><ShieldIcon className="inline-icon" /> Trailing aktif bersih ≥ +{bot.assetProfile.trailingArmPct.toLocaleString("id-ID", { maximumFractionDigits: 2 })}%</span>
          )}
        </p>
      )}
      {children}
      {simple && hasStatusBadge && (
        <div className="bot-simple-status-badges" aria-label="Status bot">
          {statusBadges}
        </div>
      )}
      {panel}
    </article>
  );
}
