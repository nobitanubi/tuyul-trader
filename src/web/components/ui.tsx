import { useCallback, useEffect, useRef, useState } from "react";
import type { Bot } from "../types";
import { pct, rp, rpSigned, riskLabel, strategyLabel } from "../format";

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
            <stop offset="0%" stopColor="#8b5cf6" stopOpacity="0.45" />
            <stop offset="100%" stopColor="#22c55e" stopOpacity="0.04" />
          </linearGradient>
          <linearGradient id="chartLine" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stopColor="#a78bfa" />
            <stop offset="100%" stopColor="#2ee6a8" />
          </linearGradient>
        </defs>
        {[0.25, 0.55, 0.85].map((f) => (
          <line key={f} x1={pad} x2={w - pad} y1={h * f} y2={h * f} className="chart-grid" />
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

export function BotCard({
  bot,
  onToggle,
  busy,
  children,
}: {
  bot: Bot;
  onToggle: (bot: Bot) => void;
  busy?: boolean;
  children?: React.ReactNode;
}) {
  const active = bot.status === "aktif";
  return (
    <article className={`bot-card ${active ? "active" : ""}`}>
      <div className="bot-main">
        <div className="coin" aria-hidden>{coinOf(bot.pair)}</div>
        <div className="bot-info">
          <div className="bot-title">
            <strong>{bot.pair}</strong>
            <span className={`badge ${active ? "badge-green" : "badge-muted"}`}>
              {active ? "● Aktif" : "Jeda"}
            </span>
          </div>
          <p className="muted small">
            {strategyLabel[bot.strategy] ?? bot.strategy} · {riskLabel[bot.risk] ?? bot.risk} · Modal {rp(bot.capitalIdr)}
          </p>
          <p className="small">
            <span className={bot.pnlIdr >= 0 ? "pos" : "neg"}>
              {rpSigned(bot.pnlIdr)} ({pct(bot.pnlPct)})
            </span>
            <span className="muted"> · Win rate {bot.winRate.toLocaleString("id-ID")}%</span>
          </p>
        </div>
        <Toggle
          checked={active}
          disabled={busy}
          label={`${active ? "Jeda" : "Aktifkan"} bot ${bot.pair}`}
          onChange={() => onToggle(bot)}
        />
      </div>
      {children}
    </article>
  );
}
