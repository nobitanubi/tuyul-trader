import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import type { BotActionChartData } from "../types";
import { relativeDateTime } from "../format";
import { ChartMarkerIcon, ChartMarkerShape, TrendDownIcon, TrendUpIcon, type ChartAction } from "./icons";
import { useTradeMode } from "./trade-mode";
import { computeIndicators } from "../../shared/strategy";

const POLL_MS = 1_000;

const MARKERS: Record<string, { action: ChartAction; className: string; label: string }> = {
  buy: { action: "buy", className: "marker-buy", label: "Beli" },
  sell: { action: "sell", className: "marker-sell", label: "Jual" },
  hold: { action: "hold", className: "marker-hold", label: "Tahan" },
  "bot.pause": { action: "pause", className: "marker-pause", label: "Pause" },
  "bot.emergency_stop": { action: "stop", className: "marker-stop", label: "Stop" },
};

interface LivePoint { ts: string; price: number }

const fmtPrice = (v: number) =>
  v.toLocaleString("id-ID", { maximumFractionDigits: v >= 100 ? 2 : 6 });
const fmtTime = (iso: string) =>
  new Date(iso).toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" });
const fmtClock = (iso: string) =>
  new Date(iso).toLocaleTimeString("id-ID", {
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });

/**
 * Grafik pergerakan satu bot, di dalam kartu bot itu sendiri.
 * Riwayat awal: klines 1m Binance Testnet (60 candle) dari server.
 * Live: polling harga kini tiap 1 detik (?live=1, guard tumpang-tindih)
 * dan interpolasi tampilan requestAnimationFrame (~16ms/frame)
 * di antara fetch — animasi halus tanpa spam jaringan. Titiknya
 * disambungkan ke garis, jadi garis benar-benar bergerak. Polling
 * hanya saat tab terlihat DAN kartu masuk viewport. Penanda aksi
 * bot ini (beli/jual/tahan/pause/stop) di titik waktunya. Harga
 * gagal diambil = status tidak tersedia, tanpa garis karangan.
 */
export function BotActionChart({
  botId,
  pair,
  mini = false,
}: {
  botId: number | string;
  pair: string;
  /**
   * Varian mini khusus beranda: grafik lebih pendek, tanpa sumbu
   * harga/waktu, legenda, dan detail aksi panjang. Polling live
   * 1 detik dan penanda aksi tetap sama.
   */
  mini?: boolean;
}) {
  const [data, setData] = useState<BotActionChartData | null>(null);
  const [livePoints, setLivePoints] = useState<LivePoint[]>([]);
  const [error, setError] = useState<string | null>(null);
  const { isLive, label } = useTradeMode();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const visibleRef = useRef(true);
  const inFlightRef = useRef(false);
  const [displayPrice, setDisplayPrice] = useState<number | null>(null);
  const displayRef = useRef<number | null>(null);

  const load = useCallback(async (liveOnly: boolean) => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    try {
      const next = await api.get<BotActionChartData>(
        `/api/bots/${botId}/activity-chart${liveOnly ? "?live=1" : ""}`,
      );
      setData((prev) =>
        liveOnly && prev
          ? { ...next, candles: prev.candles, candlesSource: prev.candlesSource }
          : next,
      );
      if (next.currentPrice !== null) {
        setLivePoints((prev) => {
          const point = { ts: next.ts, price: next.currentPrice as number };
          const last = prev[prev.length - 1];
          if (last && last.ts === point.ts) return prev;
          // Jendela geser 60 menit mengikuti klines.
          const cutoff = Date.now() - 60 * 60_000;
          return [...prev.filter((p) => new Date(p.ts).getTime() >= cutoff), point].slice(-240);
        });
      }
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Gagal memuat grafik bot.");
    } finally {
      inFlightRef.current = false;
    }
  }, [botId]);

  useEffect(() => {
    void load(false);
    const tick = () => {
      if (!document.hidden && visibleRef.current) void load(true);
    };
    const timer = window.setInterval(tick, POLL_MS);
    const onVisibility = () => {
      if (!document.hidden && visibleRef.current) void load(true);
    };
    document.addEventListener("visibilitychange", onVisibility);
    let observer: IntersectionObserver | null = null;
    if (rootRef.current && "IntersectionObserver" in window) {
      observer = new IntersectionObserver(
        (entries) => {
          visibleRef.current = entries.some((e) => e.isIntersecting);
          if (visibleRef.current && !document.hidden) void load(true);
        },
        { threshold: 0.05 },
      );
      observer.observe(rootRef.current);
    }
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      observer?.disconnect();
    };
  }, [load]);

  // Interpolasi lokal antar-fetch: requestAnimationFrame mengikuti
  // refresh layar (~16,7ms pada 60Hz). Ini hanya menghaluskan
  // tampilan menuju harga terakhir yang benar-benar ter-fetch,
  // bukan data harga baru.
  useEffect(() => {
    const target = data?.currentPrice ?? null;
    if (target === null) {
      displayRef.current = null;
      setDisplayPrice(null);
      return;
    }
    const from = displayRef.current ?? target;
    if (from === target) {
      displayRef.current = target;
      setDisplayPrice(target);
      return;
    }
    let raf = 0;
    const start = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / 240);
      const eased = 1 - (1 - t) ** 3;
      const value = from + (target - from) * eased;
      displayRef.current = value;
      setDisplayPrice(value);
      if (t < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [data?.currentPrice]);

  const candles = data?.candles ?? [];
  const series: LivePoint[] = [
    ...candles.map((c) => ({ ts: c.ts, price: c.close })),
    ...livePoints.filter(
      (p) => candles.length === 0 || new Date(p.ts).getTime() > new Date(candles[candles.length - 1].ts).getTime(),
    ),
  ];
  const currentPrice = data?.currentPrice ?? null;
  const firstPrice = series[0]?.price ?? null;
  const lastPrice = currentPrice ?? series[series.length - 1]?.price ?? null;
  const changePct =
    firstPrice !== null && lastPrice !== null && firstPrice > 0
      ? ((lastPrice - firstPrice) / firstPrice) * 100
      : data?.changePct ?? null;
  const up = (changePct ?? 0) >= 0;

  // Mini beranda hidup di kolom kanan kartu, membentang setinggi
  // total blok teks kiri (nama, P&L, harga, aksi terakhir) lewat
  // CSS grid; viewBox-nya lebih pendek supaya proporsional dengan
  // tinggi kolom kiri itu dan kartu keseluruhan lebih pendek.
  const w = mini ? 220 : 340;
  const h = mini ? 80 : 118;
  const padL = 6;
  const padR = mini ? 10 : 46;
  const padT = mini ? 16 : 10;
  const padB = mini ? 8 : 18;
  const times = series.map((p) => new Date(p.ts).getTime());
  const prices = series.map((p) => p.price);
  const tMin = times.length ? Math.min(...times) : 0;
  const tMax = times.length ? Math.max(...times) : 1;
  const pMin = prices.length ? Math.min(...prices) : 0;
  const pMax = prices.length ? Math.max(...prices) : 1;
  const pRange = pMax - pMin || Math.max(pMax * 0.002, 1e-9);
  const x = (t: number) =>
    tMax === tMin ? (padL + w - padR) / 2 : padL + ((t - tMin) / (tMax - tMin)) * (w - padL - padR);
  const y = (v: number) => padT + (1 - (v - pMin) / pRange) * (h - padT - padB);
  const line = series.map((p) => `${x(new Date(p.ts).getTime())},${y(p.price)}`).join(" ");
  const area = series.length
    ? `${x(times[0])},${h - padB} ${line} ${x(times[times.length - 1])},${h - padB}`
    : "";
  const smaLine = (period: number) =>
    series
      .map((pt, i) => {
        if (i + 1 < Math.min(period, 3)) return null;
        const slice = prices.slice(Math.max(0, i + 1 - period), i + 1);
        const avg = slice.reduce((a, b) => a + b, 0) / slice.length;
        return `${x(times[i])},${y(avg)}`;
      })
      .filter(Boolean)
      .join(" ");
  const indicators = computeIndicators(prices);
  const priceAt = (t: number): number | null => {
    if (!series.length) return null;
    let best = series[0];
    for (const p of series) {
      if (Math.abs(new Date(p.ts).getTime() - t) < Math.abs(new Date(best.ts).getTime() - t)) best = p;
    }
    return best.price;
  };
  const markers = (data?.events ?? [])
    .filter((e) => MARKERS[e.action])
    .map((e) => {
      const t = new Date(e.createdAt).getTime();
      const price = e.price ?? priceAt(t);
      return price === null || t < tMin || t > Math.max(tMax, Date.now())
        ? null
        : { event: e, t, price };
    })
    .filter((m): m is NonNullable<typeof m> => m !== null)
    .slice(0, 24);
  const lastEvent = data?.events[0] ?? null;
  const unavailable = data !== null && series.length === 0 && currentPrice === null;

  return (
    <div className={`bot-chart ${mini ? "bot-chart-mini" : ""}`} ref={rootRef} aria-label={`Grafik pergerakan bot ${pair}`}>
      <div className="bot-chart-head">
        <div className="bot-chart-price">
          {!mini && <span className="kv-label">Harga {pair} · 1m</span>}
          <span className="bot-chart-now">
            {(displayPrice ?? currentPrice) !== null ? `${fmtPrice(displayPrice ?? currentPrice as number)} USDT` : "Tidak tersedia"}
            {changePct !== null && (
              <span className={up ? "pos" : "neg"}>
                {" "}{up ? <TrendUpIcon className="inline-icon" /> : <TrendDownIcon className="inline-icon" />} {changePct >= 0 ? "+" : ""}
                {changePct.toLocaleString("id-ID", { maximumFractionDigits: 2 })}%
                {!mini && <span className="muted"> /60 mnt</span>}
              </span>
            )}
          </span>
        </div>
        <span className="monitor-live">
          <span className={`online-dot ${currentPrice === null ? "dot-off" : ""}`} aria-hidden />
          {currentPrice === null ? "Offline" : mini ? "Live" : "Live 1 dtk"}
        </span>
      </div>

      {error && !data && <p className="notice err" role="alert">{error}</p>}
      {!data && !error && <p className="muted small">Memuat grafik pergerakan…</p>}
      {unavailable && (
        <p className="notice err" role="alert">
          Harga {label.exchange} tidak tersedia saat ini{isLive ? " (eksekusi Live terkunci)" : ""}, grafik tidak
          ditampilkan daripada mengarang garis.
        </p>
      )}
      {data && series.length > 0 && (
        <svg
          viewBox={`0 0 ${w} ${h}`}
          role="img"
          className="bot-chart-svg"
          aria-label={`Grafik harga ${pair} 60 menit, terakhir ${lastPrice !== null ? fmtPrice(lastPrice) : "-"} USDT`}
        >
          <defs>
            <linearGradient id={`botFill-${botId}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={up ? "#2ee6a8" : "#fb7185"} stopOpacity="0.32" />
              <stop offset="100%" stopColor="#8b5cf6" stopOpacity="0.03" />
            </linearGradient>
          </defs>
          {(mini ? [(pMax + pMin) / 2] : [pMax, (pMax + pMin) / 2, pMin]).map((v, i) => (
            <g key={i}>
              <line x1={padL} x2={w - padR} y1={y(v)} y2={y(v)} className="chart-grid" />
              {!mini && (
                <text x={w - padR + 5} y={y(v) + 3.5} className="chart-label">{fmtPrice(v)}</text>
              )}
            </g>
          ))}
          {series.length > 1 && <polygon points={area} fill={`url(#botFill-${botId})`} />}
          {series.length > 1 && (
            <polyline
              points={line} fill="none"
              stroke={up ? "#4ade80" : "#fb7185"} strokeWidth="1.4" vectorEffect="non-scaling-stroke"
              strokeLinecap="round" strokeLinejoin="round"
            />
          )}
          {series.length > 2 && (
            <>
              <polyline points={smaLine(20)} fill="none" className="chart-sma-slow" strokeWidth="1.4" vectorEffect="non-scaling-stroke" strokeLinecap="round" strokeLinejoin="round" opacity="0.85" />
              <polyline points={smaLine(5)} fill="none" className="chart-sma-fast" strokeWidth="1.4" vectorEffect="non-scaling-stroke" strokeLinecap="round" strokeLinejoin="round" opacity="0.95" />
            </>
          )}
          {indicators && (
            <text x={padL + 2} y={padT + 2} className="chart-indicator-legend">
              SMA5 · SMA20 · RSI {indicators.rsi.toLocaleString("id-ID", { maximumFractionDigits: 0 })} · Mom {indicators.momentumPct >= 0 ? "+" : ""}{indicators.momentumPct.toLocaleString("id-ID", { maximumFractionDigits: 2 })}%
            </text>
          )}
          {markers.map(({ event, t, price }) => {
            const marker = MARKERS[event.action];
            return (
              <ChartMarkerShape key={event.id} action={marker.action} x={x(t)} y={y(price)} className={marker.className} />
            );
          })}
          {lastPrice !== null && series.length > 0 && (
            <circle
              cx={x(times[times.length - 1])} cy={y(displayPrice ?? lastPrice)} r="4"
              className={`chart-live-dot ${up ? "marker-buy" : "marker-sell"}`}
            />
          )}
          {!mini && (
            <>
              <text x={padL} y={h - 4} className="chart-label">{fmtTime(series[0].ts)}</text>
              <text x={w - padR} y={h - 4} textAnchor="end" className="chart-label">
                {fmtTime(series[series.length - 1].ts)}
              </text>
            </>
          )}
        </svg>
      )}

      {!mini && (
        <div className="bot-chart-foot">
          <span className="chart-legend">
            <span className="marker-buy"><ChartMarkerIcon action="buy" /> Beli</span>
            <span className="marker-sell"><ChartMarkerIcon action="sell" /> Jual</span>
            <span className="marker-hold"><ChartMarkerIcon action="hold" /> Tahan</span>
            <span className="marker-pause"><ChartMarkerIcon action="pause" /> Pause</span>
            <span className="marker-stop"><ChartMarkerIcon action="stop" /> Stop</span>
          </span>
          <span className="muted">
            {label.exchange}{isLive ? " terkunci" : ""}{data ? ` · ${fmtClock(data.ts)}` : ""}
          </span>
        </div>
      )}
      <p className="bot-last-action">
        {!mini && <span className="kv-label">Aksi terakhir</span>}
        {lastEvent ? (
          <span>
            {lastEvent.label}
            {lastEvent.price !== null ? ` · ${fmtPrice(lastEvent.price)} USDT` : ""}
            <span className="muted">
              {" "}· {relativeDateTime(lastEvent.createdAt)}
              {!mini && ` · ${lastEvent.detail}`}
            </span>
          </span>
        ) : (
          <span className="muted">Belum ada aksi tercatat{mini ? "" : " untuk bot ini"}.</span>
        )}
      </p>
    </div>
  );
}
