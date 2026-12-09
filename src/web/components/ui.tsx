import { useCallback, useEffect, useRef, useState } from "react";
import type { Bot } from "../types";
import { pct, rp, rpCompact, riskLabel, strategyLabel } from "../format";

export function useLoad<T>(loader: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const loaderRef = useRef(loader);
  loaderRef.current = loader;

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await loaderRef.current());
    } catch (e) {
      setError(e instanceof Error ? e.message : "Terjadi kesalahan.");
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { data, setData, error, loading, reload };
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
  compact = false,
  children,
}: {
  bot: Bot;
  /** Pause/Lanjut (toggle lama disatukan ke tombol ini). */
  onToggle: (bot: Bot) => void;
  onEmergencyStop: (bot: Bot) => void;
  onReactivate: (bot: Bot) => void;
  /** Membuka satu blok gabungan pengaturan + detail bot. */
  onOpenPanel?: (bot: Bot) => void;
  panelOpen?: boolean;
  busy?: boolean;
  /** Varian ringkas Dashboard ala konsep; default detail halaman Bot. */
  compact?: boolean;
  children?: React.ReactNode;
}) {
  const stopped = Boolean(bot.emergencyStopped);
  const active = bot.status === "aktif" && !stopped;
  const strategy = strategyLabel[bot.strategy] ?? bot.strategy;
  const statusText = stopped ? "Stop Darurat" : active ? "Aktif" : "Jeda";
  // Tepat 3 tombol aksi sejajar horizontal:
  // Atur & Detail | Pause/Lanjut (atau Aktifkan lagi) | Stop Darurat.
  const actions = (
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
          onClick={() => onReactivate(bot)}
        >
          Aktifkan lagi
        </button>
      ) : (
        <button
          type="button"
          className="btn btn-outline btn-bot-action"
          disabled={busy}
          onClick={() => onToggle(bot)}
        >
          {active ? "Pause" : "Lanjut"}
        </button>
      )}
      <button
        type="button"
        className="btn btn-danger btn-bot-action"
        disabled={busy || stopped}
        onClick={() => onEmergencyStop(bot)}
      >
        Stop Darurat
      </button>
    </div>
  );
  if (compact) {
    return (
      <article className="bot-row">
        <div className="bot-row-main">
          <div className="bot-info">
            <div className="bot-title">
              <strong>{bot.pair}</strong>
              <span className="badge badge-strategy">{strategy}</span>
              {stopped && <span className="badge badge-red">Stop Darurat</span>}
            </div>
            <p className="bot-meta">
              Strategi: <strong>{strategy}</strong>
            </p>
            <p className="bot-meta">
              Modal: <strong>{rpCompact(bot.capitalIdr)}</strong>
            </p>
          </div>
          <div className="bot-side">
            <span className={stopped ? "neg bot-status" : active ? "pos bot-status" : "muted bot-status"}>
              {statusText}
            </span>
          </div>
        </div>
        {actions}
        {children}
      </article>
    );
  }
  return (
    <article className={`bot-card ${active ? "active" : ""} ${stopped ? "emergency-stopped" : ""}`}>
      <div className="bot-head">
        <div className="bot-title">
          <strong>{bot.pair}</strong>
          <span className="badge badge-strategy">{strategy}</span>
          {stopped && <span className="badge badge-red">Stop Darurat</span>}
        </div>
        <div className="bot-head-right">
          <span className={stopped ? "neg bot-status" : active ? "pos bot-status" : "muted bot-status"}>
            {statusText}
          </span>
          <strong className={`bot-pnl ${bot.pnlPct >= 0 ? "pos" : "neg"}`}>
            {pct(bot.pnlPct)} {bot.pnlPct >= 0 ? "↗" : "↘"}
          </strong>
        </div>
      </div>
      <div className="bot-cols">
        <div>
          <span className="muted small">Strategi:</span>
          <strong>{strategy}</strong>
        </div>
        <div>
          <span className="muted small">Modal:</span>
          <strong>{rpCompact(bot.capitalIdr)}</strong>
        </div>
        <div>
          <span className="muted small">Risiko:</span>
          <strong className={`risk-${bot.risk}`}>{riskLabel[bot.risk] ?? bot.risk}</strong>
        </div>
      </div>
      <div className="bot-winrate">
        <span className="muted small">ⓘ Win Rate:</span>
        <div className="bot-winrate-bar">
          <strong>{bot.winRate.toLocaleString("id-ID")}%</strong>
          <div className="bar-track">
            <div
              className="bar-fill"
              style={{ width: `${Math.min(100, Math.max(0, bot.winRate))}%` }}
            />
          </div>
        </div>
      </div>
      {actions}
      {children}
    </article>
  );
}
