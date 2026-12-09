import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import type { BotActivityData } from "../types";
import { dateTime, relativeDateTime, strategyLabel } from "../format";

const POLL_MS = 7_000;

/**
 * Panel pantau aksi bot realtime: polling endpoint bot-activity
 * tiap 7 detik (berhenti saat tab tidak terlihat), menampilkan
 * status + harga pasar realtime tiap bot dan umpan keputusan/aksi
 * engine terakhir dari log server. Tanpa data karangan.
 */
export function BotMonitor() {
  const [data, setData] = useState<BotActivityData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const timer = useRef<number | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await api.get<BotActivityData>("/api/bot-activity");
      setData(next);
      setUpdatedAt(next.ts);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Gagal memuat aktivitas bot.");
    }
  }, []);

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

  return (
    <section className="card" aria-label="Pantau aksi bot realtime">
      <div className="monitor-head">
        <h2 className="card-title">Pantau Aksi Bot</h2>
        <span className="monitor-live">
          <span className="online-dot" aria-hidden />
          Realtime
        </span>
      </div>
      <p className="muted small">
        Diperbarui otomatis tiap 7 detik
        {updatedAt ? ` · terakhir ${dateTime(updatedAt)}` : ""}. Harga dari
        Binance Testnet, aksi dari log keputusan engine.
      </p>
      {error && !data && (
        <p className="notice err" role="alert">{error}</p>
      )}
      {!data && !error && <p className="muted small">Memuat aktivitas bot…</p>}
      {data && data.bots.length === 0 && (
        <p className="muted small">
          Belum ada bot. Buat bot dulu, lalu aksi dan keputusannya tampil di
          sini secara realtime.
        </p>
      )}
      {data && data.bots.length > 0 && (
        <div className="monitor-bots">
          {data.bots.map((bot) => (
            <div className="monitor-bot" key={bot.id}>
              <span>
                {bot.pair} · {strategyLabel[bot.strategy] ?? bot.strategy} ·{" "}
                {bot.emergencyStopped
                  ? "Stop Darurat"
                  : bot.status === "aktif"
                    ? "Aktif"
                    : "Jeda"}
              </span>
              <span className={bot.price === null ? "muted" : "pos"}>
                {bot.price === null
                  ? "Harga tidak tersedia"
                  : `${bot.price.toLocaleString("id-ID", { maximumFractionDigits: 8 })} USDT`}
              </span>
            </div>
          ))}
        </div>
      )}
      {data && data.events.length === 0 && data.bots.length > 0 && (
        <p className="muted small">
          Belum ada aksi bot tercatat. Keputusan engine berikutnya (beli,
          jual, atau tahan) akan muncul di sini.
        </p>
      )}
      {data && data.events.length > 0 && (
        <ul className="monitor-feed">
          {data.events.map((event) => (
            <li key={event.id}>
              <p>
                {event.label}
                {event.pair ? ` · ${event.pair}` : ""}
                {event.price !== null
                  ? ` · ${event.price.toLocaleString("id-ID", { maximumFractionDigits: 8 })} USDT`
                  : ""}
              </p>
              <p className="muted small">
                {relativeDateTime(event.createdAt)} · {event.detail}
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
