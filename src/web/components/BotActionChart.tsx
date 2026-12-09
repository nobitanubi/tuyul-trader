import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import type { BotActionChartData } from "../types";
import { dateTime, relativeDateTime } from "../format";

const POLL_MS = 7_000;

const MARKERS: Record<string, { symbol: string; className: string; label: string }> = {
  buy: { symbol: "▲", className: "marker-buy", label: "Beli" },
  sell: { symbol: "▼", className: "marker-sell", label: "Jual" },
  hold: { symbol: "●", className: "marker-hold", label: "Tahan/Analisa" },
  "bot.pause": { symbol: "❚❚", className: "marker-pause", label: "Pause" },
  "bot.emergency_stop": { symbol: "■", className: "marker-stop", label: "Stop Darurat" },
};

/**
 * Grafik aksi satu bot, di dalam kartu bot itu sendiri: deret harga
 * Binance Testnet nyata yang dicatat server pada tiap keputusan bot
 * ini + harga kini, dengan penanda beli/jual/tahan/pause/stop
 * darurat, dan daftar aksi terakhir bot ini saja. Polling 7 detik,
 * berhenti saat tab tersembunyi. Kosong tampil kosong.
 */
export function BotActionChart({ botId, pair }: { botId: number | string; pair: string }) {
  const [data, setData] = useState<BotActionChartData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<number | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await api.get<BotActionChartData>(`/api/bots/${botId}/activity-chart`));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Gagal memuat grafik aksi bot.");
    }
  }, [botId]);

  useEffect(() => {
    void load();
    const start = () => {
      if (timer.current !== null) return;
      timer.current = window.setInterval(() => void load(), POLL_MS);
    };
    const stop = () => {
      if (timer.current !== null) {
        window.clearInterval(timer.current);
        timer.current = null;
      }
    };
    const onVisibility = () => {
      if (document.hidden) stop();
      else {
        void load();
        start();
      }
    };
    if (!document.hidden) start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [load]);

  const points = data
    ? [
        ...data.points,
        ...(data.currentPrice !== null
          ? [{ ts: data.ts, price: data.currentPrice, action: "now", label: "Harga kini" }]
          : []),
      ]
    : [];
  const w = 340;
  const h = 130;
  const pad = 12;
  const prices = points.map((p) => p.price);
  const min = prices.length ? Math.min(...prices) : 0;
  const max = prices.length ? Math.max(...prices) : 1;
  const range = max - min || Math.max(1, max * 0.01);
  const x = (i: number) =>
    points.length === 1 ? w / 2 : pad + (i * (w - pad * 2)) / (points.length - 1);
  const y = (v: number) => h - 18 - ((v - min) / range) * (h - 38);
  const line = points.map((p, i) => `${x(i)},${y(p.price)}`).join(" ");
  const fmtPrice = (v: number) =>
    v.toLocaleString("id-ID", { maximumFractionDigits: 8 });

  return (
    <div className="bot-action-chart" aria-label={`Grafik aksi bot ${pair}`}>
      <div className="monitor-head">
        <span>Aksi Bot {pair}</span>
        <span className="monitor-live">
          <span className="online-dot" aria-hidden />
          Realtime
        </span>
      </div>
      <p className="muted small">
        {data?.currentPrice !== null && data?.currentPrice !== undefined
          ? `Harga kini ${fmtPrice(data.currentPrice)} USDT · Binance Testnet · ${dateTime(data.ts)}`
          : "Harga kini tidak tersedia dari Binance Testnet."}
      </p>
      {error && !data && <p className="notice err" role="alert">{error}</p>}
      {!data && !error && <p className="muted small">Memuat grafik aksi bot…</p>}
      {data && points.length === 0 && (
        <p className="muted small">
          Belum ada titik harga/aksi tercatat untuk bot ini. Grafik terisi
          dari keputusan engine bot ini pada tick berikutnya.
        </p>
      )}
      {data && points.length > 0 && (
        <svg viewBox={`0 0 ${w} ${h}`} role="img" className="bot-chart-svg"
          aria-label={`Grafik harga ${pair}, ${points.length} titik, terakhir ${fmtPrice(points[points.length - 1].price)} USDT`}>
          {[0.3, 0.65].map((f) => (
            <line key={f} x1={pad} x2={w - pad} y1={h * f} y2={h * f} className="chart-grid" />
          ))}
          {points.length > 1 && (
            <polyline points={line} fill="none" stroke="#4ade80" strokeWidth="2.5"
              strokeLinecap="round" strokeLinejoin="round" />
          )}
          {points.map((p, i) => {
            const marker = MARKERS[p.action];
            return (
              <g key={`${p.ts}-${i}`}>
                <circle cx={x(i)} cy={y(p.price)} r={p.action === "now" ? 4.5 : 3}
                  className={marker ? `chart-marker ${marker.className}` : "chart-dot"} />
                {marker && (
                  <text x={x(i)} y={Math.max(10, y(p.price) - 8)} textAnchor="middle"
                    className={`chart-marker-text ${marker.className}`}>
                    {marker.symbol}
                  </text>
                )}
              </g>
            );
          })}
          <text x={pad} y={h - 4} className="chart-label">{fmtPrice(min)}</text>
          <text x={w - pad} y={h - 4} textAnchor="end" className="chart-label">{fmtPrice(max)}</text>
        </svg>
      )}
      <p className="chart-legend muted small">
        <span className="marker-buy">▲ Beli</span>{" "}
        <span className="marker-sell">▼ Jual</span>{" "}
        <span className="marker-hold">● Tahan/Analisa</span>{" "}
        <span className="marker-pause">❚❚ Pause</span>{" "}
        <span className="marker-stop">■ Stop Darurat</span>
      </p>
      {data && data.events.length > 0 && (
        <ul className="monitor-feed bot-action-feed">
          {data.events.slice(0, 5).map((event) => (
            <li key={event.id}>
              <p>
                {event.label}
                {event.price !== null ? ` · ${fmtPrice(event.price)} USDT` : ""}
              </p>
              <p className="muted small">
                {relativeDateTime(event.createdAt)} · {event.detail}
              </p>
            </li>
          ))}
        </ul>
      )}
      {data && data.events.length === 0 && (
        <p className="muted small">Belum ada aksi tercatat untuk bot ini.</p>
      )}
    </div>
  );
}
