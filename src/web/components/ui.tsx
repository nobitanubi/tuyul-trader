import { useCallback, useEffect, useRef, useState } from "react";
import type { Bot } from "../types";
import { pct, rp, rpSigned, riskLabel, strategyLabel } from "../format";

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
      if (seq === requestSeq.current) setData(next);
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
  const y = (v: number) => h - 26 - ((v - min) / range) * (h - 48);
  const points = series.map((s, i) => `${x(i)},${y(s.valueIdr)}`).join(" ");
  const area = `${pad},${h - 22} ${points} ${w - pad},${h - 22}`;
  const last = series[series.length - 1];
  const positive = last.valueIdr >= 0;
  return (
    <figure className="chart" aria-label={`Grafik performa, titik terakhir ${rp(last.valueIdr)}`}>
      <svg viewBox={`0 0 ${w} ${h}`} role="img">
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
          <line key={`v-${i}`} x1={x(i)} x2={x(i)} y1={8} y2={h - 22} className="chart-grid" />
        ))}
        <polygon points={area} fill="url(#chartFill)" />
        <polyline points={points} fill="none" stroke="url(#chartLine)" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
        {series.map((s, i) => (
          <g key={`${s.label}-${i}`}>
            <circle cx={x(i)} cy={y(s.valueIdr)} r={i === series.length - 1 ? 5 : 3} className={positive ? "chart-dot" : "chart-dot neg"} />
            <text x={x(i)} y={h - 6} textAnchor="middle" className="chart-label">
              {s.label}
            </text>
          </g>
        ))}
      </svg>
    </figure>
  );
}

export function coinOf(pair: string): string {
  return pair.split("/")[0]?.slice(0, 4) ?? "?";
}

/** Ikon wajah robot ala konsep (antena + mata menyala). */
export function RobotIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 48 48" className={className} aria-hidden>
      <path d="M24 6v6M16 8l3 5M32 8l-3 5" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
      <circle cx="24" cy="6" r="2.6" fill="currentColor" />
      <rect x="8" y="14" width="32" height="24" rx="11" fill="currentColor" />
      <circle cx="18" cy="26" r="3.4" fill="#123524" />
      <circle cx="30" cy="26" r="3.4" fill="#123524" />
      <circle cx="18" cy="26" r="1.5" fill="#2ee6a8" />
      <circle cx="30" cy="26" r="1.5" fill="#2ee6a8" />
      <path d="M19 33c1.6 1.4 8.4 1.4 10 0" fill="none" stroke="#123524" strokeWidth="2.4" strokeLinecap="round" />
    </svg>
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
  /** Membuka satu blok gabungan pengaturan + detail bot. */
  onOpenPanel?: (bot: Bot) => void;
  panelOpen?: boolean;
  busy?: boolean;
  /**
   * Varian simpel khusus beranda: pair + status + P&L saja,
   * tanpa badge strategi dan grid Modal/Win Rate/Risiko.
   * Kartu lengkap tetap dipakai di halaman Bot.
   */
  simple?: boolean;
  /** Grafik pergerakan realtime bot ini. */
  children?: React.ReactNode;
  /** Satu blok Atur & Detail, tampil di bawah tombol aksi. */
  panel?: React.ReactNode;
}) {
  const stopped = Boolean(bot.emergencyStopped);
  const active = bot.status === "aktif" && !stopped;
  const strategy = strategyLabel[bot.strategy] ?? bot.strategy;
  const statusText = stopped ? "Stop Darurat" : active ? "Aktif" : "Jeda";
  const stale = bot.pnlRealtime === false;
  // Urutan baca kartu lengkap: identitas -> status -> angka kunci ->
  // grafik -> aksi terakhir -> tepat 3 tombol sejajar.
  // Varian simpel (beranda): P&L saja, tanpa tombol aksi; seluruh
  // kartu diklik untuk menuju bot ini di halaman Bot.
  const clickable = simple && Boolean(onSelect);
  return (
    <article
      id={`bot-card-${bot.id}`}
      className={`bot-card ${simple ? "bot-card-simple" : ""} ${clickable ? "bot-card-clickable" : ""} ${highlighted ? "bot-card-highlight" : ""} ${active ? "active" : ""} ${stopped ? "emergency-stopped" : ""}`}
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
          {!simple && <span className="badge badge-strategy">{strategy}</span>}
          {simple && (
            <span className={`status-pill ${stopped ? "status-stop" : active ? "status-on" : "status-pause"}`}>
              <span className="status-dot" aria-hidden />
              {statusText}
            </span>
          )}
        </div>
        {!simple && (
          <span className={`status-pill ${stopped ? "status-stop" : active ? "status-on" : "status-pause"}`}>
            <span className="status-dot" aria-hidden />
            {statusText}
          </span>
        )}
      </div>
      {simple ? (
        <p className="bot-simple-pnl">
          <span className="kv-label">P&amp;L{stale ? " (basi)" : ""}</span>
          <span className={bot.pnlIdr >= 0 ? "pos" : "neg"}>
            {rpSigned(bot.pnlIdr)} ({pct(bot.pnlPct)})
          </span>
        </p>
      ) : (
        <dl className="kv-grid kv-grid-4">
          <div className="kv">
            <dt>Modal</dt>
            <dd>{rp(bot.capitalIdr)}</dd>
          </div>
          <div className="kv">
            <dt>P&amp;L{stale ? " (basi)" : ""}</dt>
            <dd className={bot.pnlIdr >= 0 ? "pos" : "neg"}>
              {rpSigned(bot.pnlIdr)}
              <span className="kv-sub">{pct(bot.pnlPct)}</span>
            </dd>
          </div>
          <div className="kv">
            <dt>Win Rate</dt>
            <dd>{bot.winRate.toLocaleString("id-ID")}%</dd>
          </div>
          <div className="kv">
            <dt>Risiko</dt>
            <dd className={`risk-${bot.risk}`}>{riskLabel[bot.risk] ?? bot.risk}</dd>
          </div>
        </dl>
      )}
      {children}
      {!simple && (
      <div className="bot-card-actions">
        <button
          type="button"
          className="btn btn-detail btn-bot-action"
          aria-expanded={panelOpen}
          disabled={busy || !onOpenPanel}
          onClick={() => onOpenPanel?.(bot)}
        >
          Atur &amp; Detail
        </button>
        {stopped ? (
          <button
            type="button"
            className="btn btn-primary btn-bot-action"
            disabled={busy}
            onClick={() => onReactivate?.(bot)}
          >
            Aktifkan lagi
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-outline btn-bot-action"
            disabled={busy}
            onClick={() => onToggle?.(bot)}
          >
            {active ? "Pause" : "Lanjut"}
          </button>
        )}
        <button
          type="button"
          className="btn btn-danger btn-bot-action"
          disabled={busy || stopped}
          onClick={() => onEmergencyStop?.(bot)}
        >
          Stop Darurat
        </button>
      </div>
      )}
      {panel}
    </article>
  );
}
