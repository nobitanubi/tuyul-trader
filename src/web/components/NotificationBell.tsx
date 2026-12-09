import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import type { NotificationsData } from "../types";
import { BellIcon } from "./icons";

const KIND_LABEL: Record<string, string> = {
  take_profit: "Take-profit",
  stop_loss: "Stop-loss",
  stop: "Stop",
  error: "Error",
  security: "Keamanan",
};

/** Lonceng pusat notifikasi in-app: badge belum dibaca + panel daftar. */
export function NotificationBell() {
  const [data, setData] = useState<NotificationsData | null>(null);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    try {
      setData(await api.get<NotificationsData>("/api/notifications?limit=30"));
    } catch {
      /* badge diam saja bila server tidak terjangkau */
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => {
      if (!document.hidden) void load();
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [load]);

  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, [open]);

  const unread = data?.unread ?? 0;

  async function markAll() {
    try {
      await api.post("/api/notifications/read-all", {});
      await load();
    } catch { /* abaikan */ }
  }

  async function markOne(id: number) {
    try {
      await api.post(`/api/notifications/${id}/read`, {});
      await load();
    } catch { /* abaikan */ }
  }

  return (
    <div className="notif-bell-wrap" ref={rootRef}>
      <button
        type="button"
        className="notif-bell"
        aria-label={unread > 0 ? `Notifikasi, ${unread} belum dibaca` : "Notifikasi"}
        aria-expanded={open}
        onClick={() => {
          setOpen((v) => !v);
          void load();
        }}
      >
        <BellIcon />
        {unread > 0 && <span className="notif-badge">{unread > 99 ? "99+" : unread}</span>}
      </button>
      {open && (
        <div className="notif-panel" role="dialog" aria-label="Pusat notifikasi">
          <div className="notif-panel-head">
            <strong>Notifikasi</strong>
            {unread > 0 && (
              <button type="button" className="btn btn-ghost" onClick={() => void markAll()}>
                Tandai semua dibaca
              </button>
            )}
          </div>
          {!data || data.items.length === 0 ? (
            <p className="muted small">
              Belum ada notifikasi. Event take-profit, stop-loss, stop, error, dan
              keamanan akan muncul di sini.
            </p>
          ) : (
            <ul className="notif-list">
              {data.items.map((item) => (
                <li key={item.id} className={item.readAt ? "notif-item" : "notif-item notif-unread"}>
                  <button
                    type="button"
                    className="notif-item-btn"
                    onClick={() => void markOne(item.id)}
                  >
                    <span className="notif-kind">{KIND_LABEL[item.kind] ?? item.kind}</span>
                    <strong>{item.title}</strong>
                    {item.body && <span className="muted small">{item.body}</span>}
                    <span className="muted small">
                      {new Date(item.createdAt).toLocaleString("id-ID")}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
