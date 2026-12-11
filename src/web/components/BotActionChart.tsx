import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import type { BotActionChartData } from "../types";
import { relativeDateTime } from "../format";
import { ChartMarkerIcon, ChevronLeftIcon, ChevronRightIcon, CandleChartIcon, LineChartIcon, MinusIcon, PlusIcon, RefreshIcon, TrendDownIcon, TrendUpIcon, type ChartAction } from "./icons";
import { useTradeMode } from "./trade-mode";
import { CustomSelect } from "./controls";
import { computeIndicators } from "../../shared/strategy";
import { buildChartSeries, mergeLivePoint } from "../chart-series";

const POLL_MS = 1_000;
const FULL_REFRESH_MS = 60_000;

const MARKERS: Record<string, { action: ChartAction; className: string; label: string }> = {
  buy: { action: "buy", className: "marker-buy", label: "Beli" },
  sell: { action: "sell", className: "marker-sell", label: "Jual" },
  hold: { action: "hold", className: "marker-hold", label: "Tahan" },
  "bot.pause": { action: "pause", className: "marker-pause", label: "Pause" },
  "bot.emergency_stop": { action: "stop", className: "marker-stop", label: "Stop" },
};

interface LivePoint { ts: string; price: number }

/** Warna daftar aksi sesuai konteks: Beli hijau, Jual merah,
 *  Tahan/Analisa amber, Pause oranye, Stop merah tua. */
function actionToneClass(action: string, label: string): string {
  const text = `${action} ${label}`.toLowerCase();
  if (text.includes("emergency") || text.includes("stop")) return "action-stop";
  if (text.includes("pause") || text.includes("jeda")) return "action-pause";
  if (text.includes("hold") || text.includes("tahan") || text.includes("analisa")) return "action-hold";
  if (text.includes("sell") || text.includes("jual")) return "action-sell";
  if (text.includes("buy") || text.includes("beli")) return "action-buy";
  return "";
}

/** Detail aksi dengan persen posisi berwarna: plus hijau, minus merah. */
function renderDetail(detail: string) {
  return detail.split(/([+-]?\d+(?:[.,]\d+)?%)/g).map((part, i) => {
    if (!/^[+-]?\d+(?:[.,]\d+)?%$/.test(part)) return part;
    const value = Number(part.replace("%", "").replace(",", "."));
    return (
      <span key={i} className={value > 0 ? "pos" : value < 0 ? "neg" : "balance-zero"}>
        {part}
      </span>
    );
  });
}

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
  botStatus,
  emergencyStopped,
  emergencyExitOnly,
  globalStopped = false,
}: {
  botId: number | string;
  pair: string;
  botStatus?: string;
  emergencyStopped?: boolean;
  emergencyExitOnly?: boolean;
  globalStopped?: boolean;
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
  const { isLive, label, accountName } = useTradeMode();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const visibleRef = useRef(true);
  const inFlightRef = useRef(false);
  const lastFullLoadRef = useRef(0);
  const [displayPrice, setDisplayPrice] = useState<number | null>(null);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [actionsPage, setActionsPage] = useState(1);
  const [actionsPerPage, setActionsPerPage] = useState(5);
  const [actionsData, setActionsData] = useState<Pick<BotActionChartData, "actions" | "actionsTotal" | "actionsPage" | "actionsPerPage" | "actionsTotalPages"> | null>(null);
  const displayRef = useRef<number | null>(null);
  // Zoom grafik (halaman Bot saja): zoom 1 = 60 menit penuh,
  // maks 12x. pan = geser jendela ke masa lalu (fraksi rentang).
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState(0);
  const pointersRef = useRef(new Map<number, { x: number; y: number }>());
  const pinchRef = useRef<{ dist: number; zoom: number } | null>(null);
  const dragRef = useRef<{ x: number; pan: number } | null>(null);
  const applyZoom = useCallback((next: number) => {
    const z = Math.min(12, Math.max(1, next));
    setZoom(z);
    if (z <= 1) setPan(0);
    else setPan((prev) => Math.min(prev, 1 - 1 / z));
  }, []);

  // Posisi kontrol grafik tetap di kiri, urutan vertikal (CSS),
  // tidak bisa digeser-geser.

  // Mode grafik: garis biasa atau candlestick (OHLC kline nyata),
  // pilihan tersimpan per akun+bot.
  const chartModeKey = `tuyul:chart-mode:${accountName}:${botId}`;
  const [chartMode, setChartMode] = useState<"line" | "candle">("line");
  useEffect(() => {
    try {
      setChartMode(window.localStorage.getItem(chartModeKey) === "candle" ? "candle" : "line");
    } catch { setChartMode("line"); }
  }, [chartModeKey]);
  const saveChartMode = useCallback((mode: "line" | "candle") => {
    setChartMode(mode);
    try { window.localStorage.setItem(chartModeKey, mode); } catch { /* abaikan */ }
  }, [chartModeKey]);

  const load = useCallback(async (liveOnly: boolean) => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    try {
      const next = await api.get<BotActionChartData>(
        `/api/bots/${botId}/activity-chart${liveOnly ? "?live=1" : ""}`,
      );
      if (!liveOnly) lastFullLoadRef.current = Date.now();
      setData((prev) =>
        liveOnly && prev
          ? { ...next, candles: prev.candles, candlesSource: prev.candlesSource }
          : next,
      );
      if (next.currentPrice !== null) {
        setLivePoints((prev) =>
          mergeLivePoint(prev, { ts: next.ts, price: next.currentPrice as number }),
        );
      }
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Gagal memuat grafik bot.");
    } finally {
      inFlightRef.current = false;
    }
  }, [botId]);

  const loadActions = useCallback(async (page: number, perPage: number) => {
    try {
      const next = await api.get<BotActionChartData>(
        `/api/bots/${botId}/activity-chart?live=1&actionsPage=${page}&actionsPerPage=${perPage}`,
      );
      setActionsData({
        actions: next.actions ?? [], actionsTotal: next.actionsTotal ?? 0,
        actionsPage: next.actionsPage ?? page, actionsPerPage: next.actionsPerPage ?? perPage,
        actionsTotalPages: next.actionsTotalPages ?? 1,
      });
      setActionsPage(next.actionsPage ?? page);
    } catch { /* aksi terakhir tetap tampil dari polling */ }
  }, [botId]);

  useEffect(() => {
    void load(false);
    const tick = () => {
      if (document.hidden || !visibleRef.current) return;
      // Klines awal tidak boleh membeku selama komponen/PWA hidup:
      // muat ulang penuh tiap menit agar jendela 60 menit bergeser.
      void load(Date.now() - lastFullLoadRef.current < FULL_REFRESH_MS);
    };
    const timer = window.setInterval(tick, POLL_MS);
    const onVisibility = () => {
      if (!document.hidden && visibleRef.current) {
        void load(Date.now() - lastFullLoadRef.current < FULL_REFRESH_MS);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    let observer: IntersectionObserver | null = null;
    if (rootRef.current && "IntersectionObserver" in window) {
      observer = new IntersectionObserver(
        (entries) => {
          visibleRef.current = entries.some((e) => e.isIntersecting);
          if (visibleRef.current && !document.hidden) {
            void load(Date.now() - lastFullLoadRef.current < FULL_REFRESH_MS);
          }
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
  const referenceMs = data ? new Date(data.ts).getTime() : Date.now();
  const series: LivePoint[] = buildChartSeries(candles, livePoints, referenceMs);
  const currentPrice = data?.currentPrice ?? null;
  const firstPrice = series[0]?.price ?? null;
  const lastPrice = currentPrice ?? series[series.length - 1]?.price ?? null;
  const changePct =
    firstPrice !== null && lastPrice !== null && firstPrice > 0
      ? ((lastPrice - firstPrice) / firstPrice) * 100
      : data?.changePct ?? null;
  const up = (changePct ?? 0) >= 0;

  // Mini beranda hidup di kolom kanan kartu, membentang setinggi
  // total blok teks kiri (nama, Profit/Loss, harga, aksi terakhir) lewat
  // CSS grid. viewBox mini dibuat setinggi blok kiri itu (bukan
  // pendek 80) dan preserveAspectRatio="none" di bawah, supaya
  // gambar grafik benar-benar mengisi tinggi grid sejajar
  // atas-bawah dengan objek kiri, tidak ter-letterbox di tengah
  // sehingga terlihat pendek/jomplang.
  const w = mini ? 220 : 340;
  const h = mini ? 168 : 178;
  const padL = mini ? 6 : 36; // ruang kontrol vertikal di kiri grafik
  const padR = mini ? 10 : 46;
  const padT = mini ? 10 : 10;
  const padB = 10;
  const times = series.map((p) => new Date(p.ts).getTime());
  const prices = series.map((p) => p.price);
  const tFullMin = times.length ? Math.min(...times) : 0;
  const tFullMax = times.length ? Math.max(...times) : 1;
  const tSpan = Math.max(1, tFullMax - tFullMin);
  const effZoom = mini ? 1 : zoom;
  const viewSpan = tSpan / effZoom;
  const tMax = tFullMax - (mini ? 0 : pan) * tSpan;
  const tMin = tMax - viewSpan;
  const visibleIdx = series.map((_, i) => i).filter((i) => times[i] >= tMin - viewSpan * 0.02 && times[i] <= tMax + viewSpan * 0.02);
  // Candlestick dari OHLC kline nyata; candle berjalan diperbarui
  // dari harga live teramati (close/high/low), menit baru sesudah
  // kline terakhir diagregasi dari titik live menit itu.
  const displayCandles = (() => {
    const out = candles.map((c) => ({ ...c }));
    for (const point of livePoints) {
      const t = new Date(point.ts).getTime();
      const last = out[out.length - 1];
      if (!last) break;
      const lastT = new Date(last.ts).getTime();
      if (t < lastT) continue;
      if (t < lastT + 60_000) {
        last.close = point.price;
        last.high = Math.max(last.high, point.price);
        last.low = Math.min(last.low, point.price);
      } else {
        const bucket = Math.floor(t / 60_000) * 60_000;
        out.push({
          ts: new Date(bucket).toISOString(),
          open: point.price, high: point.price, low: point.price, close: point.price,
        });
      }
    }
    return out;
  })();
  const visibleCandles = displayCandles.filter((c) => {
    const t = new Date(c.ts).getTime() + 30_000;
    return t >= tMin - viewSpan * 0.02 && t <= tMax + viewSpan * 0.02;
  });
  const candleMode = !mini && chartMode === "candle" && visibleCandles.length > 0;
  const visPrices = visibleIdx.map((i) => prices[i]);
  const scalePrices = candleMode
    ? visibleCandles.flatMap((c) => [c.high, c.low])
    : visPrices;
  const rawMin = scalePrices.length ? Math.min(...scalePrices) : 0;
  const rawMax = scalePrices.length ? Math.max(...scalePrices) : 1;
  // Domain Y tidak diregangkan sepenuh tinggi untuk gerakan kecil:
  // rentang minimum 0,25% dari harga, jadi aset tenang terlihat
  // landai dan aset volatil terlihat besar gerakannya. Tanpa ini
  // semua grafik aset terlihat sama (min-max dinormalisasi penuh).
  const pMid = (rawMax + rawMin) / 2;
  const pRange = Math.max((rawMax - rawMin) * 1.16, Math.abs(pMid) * 0.0025, 1e-9);
  const pMin = pMid - pRange / 2;
  const pMax = pMid + pRange / 2;
  const x = (t: number) =>
    tMax === tMin ? (padL + w - padR) / 2 : padL + ((t - tMin) / (tMax - tMin)) * (w - padL - padR);
  const y = (v: number) => padT + (1 - (v - pMin) / pRange) * (h - padT - padB);
  const line = visibleIdx.map((i) => `${x(times[i])},${y(prices[i])}`).join(" ");
  const area = visibleIdx.length
    ? `${x(times[visibleIdx[0]])},${h - padB} ${line} ${x(times[visibleIdx[visibleIdx.length - 1]])},${h - padB}`
    : "";
  const smaLine = (period: number) =>
    visibleIdx
      .map((i) => {
        if (i + 1 < Math.min(period, 3)) return null;
        const slice = prices.slice(Math.max(0, i + 1 - period), i + 1);
        const avg = slice.reduce((a, b) => a + b, 0) / slice.length;
        return `${x(times[i])},${y(avg)}`;
      })
      .filter(Boolean)
      .join(" ");
  const candleWidth = visibleCandles.length
    ? Math.min(10, Math.max(1.6, ((w - padL - padR) / Math.max(visibleCandles.length, 1)) * 0.62))
    : 3;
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
      return price === null || t < tMin || t > tMax
        ? null
        : { event: e, t, price };
    })
    .filter((m): m is NonNullable<typeof m> => m !== null)
    .slice(0, 24);
  const lastEvent = data?.events[0] ?? null;
  const unavailable = data !== null && series.length === 0;
  const loadFailed = Boolean(error && !data);

  return (
    <div className={`bot-chart ${mini ? "bot-chart-mini" : ""}`} ref={rootRef} aria-label={`Grafik pergerakan bot ${pair}`}>
      <div className="bot-chart-head">
        <div className="bot-chart-price">
          {!mini && <span className="kv-label">Harga {pair} · 1m</span>}
          <span className="bot-chart-now">
            {(displayPrice ?? currentPrice) !== null ? `${fmtPrice(displayPrice ?? currentPrice as number)} USDT` : loadFailed ? "Grafik belum termuat" : !data ? "Memuat harga…" : "Tidak tersedia"}
            {changePct !== null && (
              <span className={up ? "pos" : "neg"}>
                {" "}{up ? <TrendUpIcon className="inline-icon" /> : <TrendDownIcon className="inline-icon" />} {changePct >= 0 ? "+" : ""}
                {changePct.toLocaleString("id-ID", { maximumFractionDigits: 2 })}%
                {!mini && <span className="muted"> /60 mnt</span>}
              </span>
            )}
          </span>
        </div>
        {!mini && (() => {
          const stopped = emergencyStopped ?? data?.bot.emergencyStopped;
          const exitOnly = (emergencyExitOnly ?? data?.bot.emergencyExitOnly) && !stopped;
          const remainingQty = data?.bot.openPosition?.quantity ?? null;
          const status = botStatus ?? data?.bot.status;
          const badge = stopped
            ? { cls: "status-stop", text: "Stop Darurat" }
            : exitOnly
              ? { cls: "status-stop", text: `Sisa${remainingQty !== null ? ` ${remainingQty.toLocaleString("id-ID", { maximumFractionDigits: 8 })} ${pair.split("/")[0]}` : ""} exit-only` }
            : globalStopped
              ? { cls: "status-stop", text: "Stop global aktif" }
            : status === "aktif"
              ? currentPrice === null
                ? { cls: "status-pause", text: "Aktif · Offline" }
                : { cls: "status-on", text: "Aktif · Live 1 dtk" }
              : status === "jeda"
                ? {
                    cls: "status-pause",
                    text: data?.bot.openPosition
                      ? "Jeda — exit dikawal"
                      : "Jeda — entry berhenti",
                  }
                : { cls: "status-off", text: "Nonaktif" };
          return (
            <span className={`status-pill ${badge.cls}`} role="status" aria-label={`Status bot: ${badge.text}`}>
              <span className="status-dot" aria-hidden />
              {badge.text}
            </span>
          );
        })()}
      </div>

      {loadFailed && (
        <p className="notice err bot-chart-error" role="alert">
          Grafik bot gagal dimuat. Data bot tetap tampil; harga dan aksi terakhir belum termuat.
          <button type="button" className="text-btn bot-chart-retry" onClick={() => void load(false)}>Coba lagi</button>
        </p>
      )}
      {error && data && <p className="muted small bot-chart-stale" role="status">Pembaruan grafik gagal; menampilkan data terakhir yang termuat.</p>}
      {!data && !error && <p className="muted small">Memuat grafik pergerakan…</p>}
      {unavailable && (
        <p className="notice err" role="alert">
          Harga {label.exchange} tidak tersedia saat ini{isLive ? " (eksekusi Live terkunci)" : ""}, grafik tidak
          ditampilkan daripada mengarang garis.
        </p>
      )}
      {data && series.length > 0 && (
        <div className="bot-chart-plot">
        {!mini && (
          <div
            className="chart-zoom-controls"
            role="group" aria-label="Kontrol grafik: zoom dan mode garis/candlestick"
            onPointerDown={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            <button type="button" className="chart-zoom-btn" aria-label="Zoom masuk" disabled={zoom >= 12} onClick={() => applyZoom(zoom * 1.6)}><PlusIcon /></button>
            <span className="chart-zoom-level" aria-live="polite">{zoom.toLocaleString("id-ID", { maximumFractionDigits: 1 })}x</span>
            <button type="button" className="chart-zoom-btn" aria-label="Zoom keluar" disabled={zoom <= 1} onClick={() => applyZoom(zoom / 1.6)}><MinusIcon /></button>
            <button type="button" className="chart-zoom-btn" aria-label="Reset zoom" disabled={zoom <= 1 && pan === 0} onClick={() => { setZoom(1); setPan(0); }}><RefreshIcon /></button>
            <span className="chart-controls-divider" aria-hidden />
            <button
              type="button" className={`chart-zoom-btn chart-mode-btn${chartMode === "line" ? " is-active" : ""}`}
              aria-label="Mode grafik garis" aria-pressed={chartMode === "line"}
              onClick={() => saveChartMode("line")}
            ><LineChartIcon /></button>
            <button
              type="button" className={`chart-zoom-btn chart-mode-btn${chartMode === "candle" ? " is-active" : ""}`}
              aria-label="Mode grafik candlestick" aria-pressed={chartMode === "candle"}
              onClick={() => saveChartMode("candle")}
            ><CandleChartIcon /></button>
          </div>
        )}
        <svg
          viewBox={`0 0 ${w} ${h}`}
          preserveAspectRatio="none"
          role="img"
          className="bot-chart-svg"
          aria-label={`Grafik harga ${pair} 60 menit, terakhir ${lastPrice !== null ? fmtPrice(lastPrice) : "-"} USDT`}
          onWheel={mini ? undefined : (e) => { e.preventDefault(); applyZoom(zoom * (e.deltaY < 0 ? 1.2 : 1 / 1.2)); }}
          onPointerDown={mini ? undefined : (e) => {
            (e.target as Element).setPointerCapture?.(e.pointerId);
            pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
            if (pointersRef.current.size === 2) {
              const [a, b] = [...pointersRef.current.values()];
              pinchRef.current = { dist: Math.hypot(a.x - b.x, a.y - b.y), zoom };
              dragRef.current = null;
            } else dragRef.current = { x: e.clientX, pan };
          }}
          onPointerMove={mini ? undefined : (e) => {
            if (!pointersRef.current.has(e.pointerId)) return;
            pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
            if (pointersRef.current.size === 2 && pinchRef.current) {
              const [a, b] = [...pointersRef.current.values()];
              const dist = Math.hypot(a.x - b.x, a.y - b.y);
              if (pinchRef.current.dist > 0) applyZoom(pinchRef.current.zoom * (dist / pinchRef.current.dist));
            } else if (dragRef.current && zoom > 1) {
              const rect = (e.currentTarget as SVGSVGElement).getBoundingClientRect();
              const dxFrac = rect.width ? (e.clientX - dragRef.current.x) / rect.width : 0;
              setPan(Math.min(1 - 1 / zoom, Math.max(0, dragRef.current.pan + dxFrac / zoom)));
            }
          }}
          onPointerUp={mini ? undefined : (e) => { pointersRef.current.delete(e.pointerId); if (pointersRef.current.size < 2) pinchRef.current = null; if (pointersRef.current.size === 0) dragRef.current = null; }}
          onPointerCancel={mini ? undefined : (e) => { pointersRef.current.delete(e.pointerId); pinchRef.current = null; dragRef.current = null; }}
          onDoubleClick={mini ? undefined : () => { if (zoom > 1) { setZoom(1); setPan(0); } else applyZoom(3); }}
        >
          <defs>
            <linearGradient id={`botFill-${botId}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={up ? "#2ee6a8" : "#fb7185"} stopOpacity="0.32" />
              <stop offset="100%" stopColor="#8b5cf6" stopOpacity="0.03" />
            </linearGradient>
            <clipPath id={`botClip-${botId}`}><rect x={padL} y={0} width={w - padL - padR} height={h} /></clipPath>
          </defs>
          {(mini ? [(pMax + pMin) / 2] : [pMax, (pMax + pMin) / 2, pMin]).map((v, i) => (
            <g key={i}>
              <line x1={padL} x2={w - padR} y1={y(v)} y2={y(v)} className="chart-grid" />
            </g>
          ))}
          <g clipPath={`url(#botClip-${botId})`}>
          {!candleMode && series.length > 1 && <polygon points={area} fill={`url(#botFill-${botId})`} />}
          {!candleMode && series.length > 1 && (
            <polyline
              points={line} fill="none"
              stroke={up ? "#4ade80" : "#fb7185"} strokeWidth="1.4" vectorEffect="non-scaling-stroke"
              strokeLinecap="round" strokeLinejoin="round"
            />
          )}
          {candleMode && visibleCandles.map((c) => {
            const cx = x(new Date(c.ts).getTime() + 30_000);
            const rising = c.close >= c.open;
            const color = rising ? "#4ade80" : "#fb7185";
            const bodyTop = y(Math.max(c.open, c.close));
            const bodyHeight = Math.max(1.2, Math.abs(y(c.open) - y(c.close)));
            return (
              <g key={c.ts} className={rising ? "chart-candle-up" : "chart-candle-down"}>
                <line x1={cx} x2={cx} y1={y(c.high)} y2={y(c.low)} stroke={color} strokeWidth="1.2" vectorEffect="non-scaling-stroke" />
                <rect x={cx - candleWidth / 2} y={bodyTop} width={candleWidth} height={bodyHeight} rx="0" fill={color} />
              </g>
            );
          })}
          {series.length > 2 && (
            <>
              <polyline points={smaLine(20)} fill="none" className="chart-sma-slow" strokeWidth="1.4" vectorEffect="non-scaling-stroke" strokeLinecap="round" strokeLinejoin="round" opacity="0.85" />
              <polyline points={smaLine(5)} fill="none" className="chart-sma-fast" strokeWidth="1.4" vectorEffect="non-scaling-stroke" strokeLinecap="round" strokeLinejoin="round" opacity="0.95" />
            </>
          )}
          </g>
        </svg>
        {/* Penanda aksi + titik live = overlay HTML 1:1 (bukan bentuk
            SVG) agar tidak gepeng oleh skala non-uniform; posisi
            persen dari x(t)/y(price) yang sama, jadi tetap akurat
            mengikuti data, zoom, dan pan. */}
        <div className="chart-marker-layer" aria-hidden="true">
          {markers.map(({ event, t, price }) => {
            const marker = MARKERS[event.action];
            return (
              <span
                key={event.id}
                className={`chart-html-marker ${marker.className}`}
                style={{ left: `${(x(t) / w) * 100}%`, top: `${(y(price) / h) * 100}%` }}
              >
                <ChartMarkerIcon action={marker.action} />
              </span>
            );
          })}
          {lastPrice !== null && series.length > 0 && pan === 0 && (
            <span
              className={`chart-html-live-dot ${up ? "marker-buy" : "marker-sell"}`}
              style={{
                left: `${(x(times[times.length - 1]) / w) * 100}%`,
                top: `${(y(displayPrice ?? lastPrice) / h) * 100}%`,
              }}
            />
          )}
        </div>
        {!mini && (
          <>
            <div className="bot-chart-y-labels" aria-hidden="true">
              <span>{fmtPrice(pMax)}</span><span>{fmtPrice((pMax + pMin) / 2)}</span><span>{fmtPrice(pMin)}</span>
            </div>
            <div className="chart-axis-labels bot-chart-time-labels" aria-hidden="true">
              <span>{fmtTime(new Date(tMin).toISOString())}</span>
              <span>{fmtTime(new Date((tMin + tMax) / 2).toISOString())}</span>
              <span>{fmtTime(new Date(tMax).toISOString())}</span>
            </div>
          </>
        )}
        </div>
      )}

      {!mini && indicators && (
        <div className="chart-indicator-row" aria-label="Indikator grafik">
          <span><i className="legend-line legend-sma-fast" aria-hidden />SMA5</span>
          <span><i className="legend-line legend-sma-slow" aria-hidden />SMA20</span>
          <span>RSI {indicators.rsi.toLocaleString("id-ID", { maximumFractionDigits: 0 })}</span>
          <span>Mom {indicators.momentumPct >= 0 ? "+" : ""}{indicators.momentumPct.toLocaleString("id-ID", { maximumFractionDigits: 2 })}%</span>
        </div>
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
      <div className="bot-last-action">
        <div className="bot-last-action-head">
          {!mini && <span className="kv-label">Aksi terakhir</span>}
          {!mini && (
            <button
              type="button" className="text-btn" aria-expanded={actionsOpen}
              onClick={() => {
                const next = !actionsOpen;
                setActionsOpen(next);
                if (next) void loadActions(actionsPage, actionsPerPage);
              }}
            >
              {actionsOpen ? "Sembunyikan" : "Lihat semua"}
            </button>
          )}
        </div>
        {lastEvent ? (
          <span>
            <span className={actionToneClass(lastEvent.action, lastEvent.label)}>{lastEvent.label}</span>
            {lastEvent.price !== null ? ` · ${fmtPrice(lastEvent.price)} USDT` : ""}
            <span className="muted">
              {" "}· {relativeDateTime(lastEvent.createdAt)}
              {!mini && <> · {renderDetail(lastEvent.detail)}</>}
            </span>
          </span>
        ) : (
          <span className="muted">{loadFailed ? "Aksi terakhir belum termuat." : !data ? "Memuat aksi terakhir…" : `Belum ada aksi tercatat${mini ? "" : " untuk bot ini"}.`}</span>
        )}
        {!mini && actionsOpen && (
          <div className="bot-actions-accordion">
            {(actionsData?.actions ?? data?.actions ?? []).length === 0 ? (
              <p className="muted small">Belum ada aksi tercatat untuk bot ini.</p>
            ) : (
              <ul className="bot-actions-list">
                {(actionsData?.actions ?? data?.actions ?? []).map((e) => (
                  <li key={e.id}>
                    <span><span className={actionToneClass(e.action, e.label)}>{e.label}</span>{e.price !== null ? ` · ${fmtPrice(e.price)} USDT` : ""}</span>
                    <span className="muted">{relativeDateTime(e.createdAt)} · {renderDetail(e.detail)}</span>
                  </li>
                ))}
              </ul>
            )}
            <div className="bot-actions-pager">
              <label className="muted small">
                Per halaman{" "}
                <CustomSelect
                  compact
                  ariaLabel="Jumlah aksi per halaman"
                  value={actionsPerPage}
                  options={[5, 10, 20].map((n) => ({ value: n, label: String(n) }))}
                  onChange={(v) => { setActionsPerPage(v); void loadActions(1, v); }}
                />
              </label>
              <span className="muted small">
                Halaman {actionsData?.actionsPage ?? data?.actionsPage ?? 1} dari {actionsData?.actionsTotalPages ?? data?.actionsTotalPages ?? 1}
                {" · "}{actionsData?.actionsTotal ?? data?.actionsTotal ?? 0} aksi
              </span>
              <span className="bot-actions-pager-btns">
                <button type="button" className="icon-btn" aria-label="Sebelumnya"
                  disabled={(actionsData?.actionsPage ?? 1) <= 1}
                  onClick={() => void loadActions((actionsData?.actionsPage ?? 1) - 1, actionsPerPage)}>
                  <ChevronLeftIcon />
                </button>
                <button type="button" className="icon-btn" aria-label="Berikutnya"
                  disabled={(actionsData?.actionsPage ?? 1) >= (actionsData?.actionsTotalPages ?? 1)}
                  onClick={() => void loadActions((actionsData?.actionsPage ?? 1) + 1, actionsPerPage)}>
                  <ChevronRightIcon />
                </button>
              </span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
