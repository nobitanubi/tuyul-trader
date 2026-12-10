import { useCallback, useEffect, useState } from "react";
import { api, ApiError } from "../api";
import type { AuthMe, ControlOverview, OpsStatus } from "../types";
import { num } from "../format";
import { ErrorBox, Loading, Toast, useLivePolling, useLoad, useToast } from "../components/ui";
import { RobotIcon } from "../components/icons";
import Login from "./Login";

function fmtAge(ageMs: number | null): string {
  if (ageMs === null) return "belum pernah";
  if (ageMs < 60_000) return `${Math.max(1, Math.round(ageMs / 1000))} detik lalu`;
  if (ageMs < 3_600_000) return `${Math.round(ageMs / 60_000)} menit lalu`;
  return `${(ageMs / 3_600_000).toFixed(1).replace(".", ",")} jam lalu`;
}

const OPS_STATE_LABEL: Record<OpsStatus["worker"]["state"], string> = {
  alive: "hidup",
  stale: "basi/mati",
  never: "belum pernah jalan",
  stopped: "berhenti",
  standby: "standby",
};

function ControlDashboard({ username }: { username: string | null }) {
  const { data, error, loading, reload } = useLoad<ControlOverview>(
    () => api.get("/api/ctrl/overview"),
    [],
  );
  useLivePolling(reload, 15_000);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useToast();
  const [actionError, setActionError] = useToast();

  if (loading && !data) return <Loading label="Memuat dashboard platform…" />;
  if (error && !data) {
    const denied = error.includes("hanya untuk pemilik") || error.includes("hanya untuk admin");
    return (
      <div className="page">
        <section className="card" role="alert">
          <h1 className="card-title">{denied ? "Akses ditolak" : "Dashboard platform gagal dimuat"}</h1>
          <p className="muted small">
            {denied
              ? "Dashboard platform hanya untuk akun pemilik/admin. Akun ini tidak punya akses kontrol."
              : error}
          </p>
          <div className="btn-row">
            <a className="btn btn-primary" href="/">Kembali ke aplikasi</a>
            {!denied && (
              <button type="button" className="btn btn-ghost" onClick={() => void reload()}>
                Coba lagi
              </button>
            )}
          </div>
        </section>
      </div>
    );
  }
  if (!data) return null;

  const changeTier = (target: ControlOverview["users"][number]) => {
    setBusy(true);
    setActionError(null);
    setNotice(null);
    api
      .patch(`/api/ctrl/users/${encodeURIComponent(target.username)}/tier`, {
        tier: target.tierKey === "premium" ? "gratis" : "premium",
      })
      .then(() => reload({ silent: true }))
      .then(() => setNotice(`Paket ${target.username} diubah manual.`))
      .catch((e) => setActionError(e instanceof Error ? e.message : "Ubah paket gagal."))
      .finally(() => setBusy(false));
  };

  return (
    <div className="page">
      <header className="ctrl-head">
        <div>
          <p className="muted small">Tuyul Trader · khusus pemilik platform</p>
          <h1 className="page-title-big">Dashboard Platform</h1>
          <p className="muted small">
            Masuk sebagai {username ?? "pemilik"} · mode {data.system.mode}
            {data.system.liveLocked ? " · eksekusi Live terkunci" : ""}
          </p>
        </div>
        <a className="btn btn-ghost" href="/">Aplikasi pengguna</a>
      </header>

      <div className="toast-stack">
        <Toast message={notice} tone="ok" onDismiss={() => setNotice(null)} />
        <Toast message={actionError} tone="err" onDismiss={() => setActionError(null)} />
      </div>

      <section className="card" aria-label="Ringkasan platform">
        <h2 className="card-title">Ringkasan Platform</h2>
        <div className="metric-grid">
          <div className="metric-card"><div><span className="muted small">Pengguna</span><strong className="kpi-value">{num(data.totals.users)}</strong></div></div>
          <div className="metric-card"><div><span className="muted small">Premium</span><strong className="kpi-value">{num(data.totals.premium)}</strong></div></div>
          <div className="metric-card"><div><span className="muted small">Total Bot</span><strong className="kpi-value">{num(data.totals.bots)}</strong></div></div>
          <div className="metric-card"><div><span className="muted small">Bot Aktif</span><strong className="kpi-value">{num(data.totals.activeBots)}</strong></div></div>
        </div>
        <p className="muted small">{data.note}</p>
      </section>

      <section className="card" aria-label="Status sistem">
        <h2 className="card-title">Status Sistem</h2>
        <p className="muted small">
          Worker 24 jam: <strong>{OPS_STATE_LABEL[data.ops.worker.state]}</strong>
          {" "}({fmtAge(data.ops.worker.ageMs)})
          {" • "}Cron tick: <strong>{OPS_STATE_LABEL[data.ops.cron.state]}</strong>
          {" "}({fmtAge(data.ops.cron.ageMs)})
        </p>
        {data.ops.alerts.length === 0 ? (
          <p className="notice ok">Tidak ada alert operasional.</p>
        ) : (
          data.ops.alerts.map((alert, i) => (
            <p
              key={`${alert.kind}-${alert.botId ?? i}`}
              className={`notice ${alert.severity === "info" ? "ok" : "err"}`}
              role="alert"
            >
              <strong>{alert.title}.</strong> {alert.message}
            </p>
          ))
        )}
      </section>

      <section className="card" aria-label="Pengguna dan paket">
        <h2 className="card-title">Pengguna &amp; Paket</h2>
        <ul className="pair-bars pair-bars-wide">
          {data.users.map((u) => (
            <li key={u.username}>
              <span className="pair-name">{u.username}{u.isAdmin ? " · pemilik/admin" : ""}</span>
              <span className="muted small">{u.tier} · {num(u.botCount)}/{num(u.maxBots)} bot</span>
              <button
                type="button"
                className="btn btn-ghost"
                disabled={busy}
                onClick={() => changeTier(u)}
              >
                {u.tierKey === "premium" ? "Jadikan Gratis" : "Berikan Premium"}
              </button>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

export default function Control() {
  const [state, setState] = useState<"checking" | "login" | "consent" | "in" | "error">("checking");
  const [username, setUsername] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const checkAuth = useCallback(async () => {
    setState("checking");
    setError(null);
    try {
      const me = await api.get<AuthMe>("/api/auth/me");
      setUsername(me.username);
      if (me.authenticated && me.consent?.needsConsent) setState("consent");
      else if (!me.authRequired || me.authenticated) setState("in");
      else setState("login");
    } catch (e) {
      setError(e instanceof ApiError || e instanceof Error ? e.message : "Tidak bisa memeriksa sesi login.");
      setState("error");
    }
  }, []);

  useEffect(() => {
    void checkAuth();
  }, [checkAuth]);

  if (state === "checking") {
    return (
      <div className="app">
        <div className="state-box login-state" role="status">
          <div className="spinner" aria-hidden />
          <p>Memeriksa sesi pemilik…</p>
        </div>
      </div>
    );
  }
  if (state === "error") {
    return (
      <div className="app">
        <main className="main">
          <ErrorBox message={error ?? "Gagal terhubung."} onRetry={() => void checkAuth()} />
        </main>
      </div>
    );
  }
  if (state === "login") {
    return (
      <div className="app">
        <Login onSuccess={() => void checkAuth()} />
      </div>
    );
  }
  if (state === "consent") {
    return (
      <div className="app">
        <main className="main">
          <section className="card" role="alert">
            <h1 className="card-title">Persetujuan diperlukan</h1>
            <p className="muted small">Selesaikan persetujuan Syarat &amp; Privasi di aplikasi pengguna dulu, lalu buka lagi /ctrl.</p>
            <a className="btn btn-primary" href="/">Buka aplikasi pengguna</a>
          </section>
        </main>
      </div>
    );
  }

  return (
    <div className="app ctrl-app">
      <div className="ctrl-brand" aria-hidden>
        <span className="brand-mark"><RobotIcon /></span>
        <strong>Tuyul Trader Control</strong>
      </div>
      <main className="main ctrl-main">
        <ControlDashboard username={username} />
      </main>
    </div>
  );
}
