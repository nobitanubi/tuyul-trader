import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { api, AUTH_EXPIRED_EVENT } from "./api";
import type { AuthMe, Health } from "./types";
import Login from "./pages/Login";
import Dashboard from "./pages/Dashboard";
import Transactions from "./pages/Transactions";
import Bots from "./pages/Bots";
import Analytics from "./pages/Analytics";
import Profile from "./pages/Profile";

type Tab = "dashboard" | "transaksi" | "bot" | "analitik" | "profil";

const icons: Record<Tab, ReactElement> = {
  dashboard: (
    <svg viewBox="0 0 24 24" aria-hidden><path d="M4 11 12 4l8 7v9a1 1 0 0 1-1 1h-5v-6h-4v6H5a1 1 0 0 1-1-1z" /></svg>
  ),
  transaksi: (
    <svg viewBox="0 0 24 24" aria-hidden><path d="M7 4h13l-3-3M17 20H4l3 3" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" /></svg>
  ),
  bot: (
    <svg viewBox="0 0 24 24" aria-hidden><rect x="5" y="9" width="14" height="10" rx="3" fill="none" stroke="currentColor" strokeWidth="2" /><path d="M12 9V5M12 5h.01" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" /><circle cx="9.5" cy="14" r="1.4" /><circle cx="14.5" cy="14" r="1.4" /></svg>
  ),
  analitik: (
    <svg viewBox="0 0 24 24" aria-hidden><path d="M5 20V10M12 20V4M19 20v-7" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" /></svg>
  ),
  profil: (
    <svg viewBox="0 0 24 24" aria-hidden><circle cx="12" cy="8" r="4" /><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6z" /></svg>
  ),
};

const TABS: { key: Tab; label: string }[] = [
  { key: "dashboard", label: "Dashboard" },
  { key: "transaksi", label: "Transaksi" },
  { key: "bot", label: "Bot" },
  { key: "analitik", label: "Analitik" },
  { key: "profil", label: "Profil" },
];

type AuthState = "checking" | "login" | "in" | "error";

export default function App() {
  const [tab, setTab] = useState<Tab>("dashboard");
  const [health, setHealth] = useState<Health | null>(null);
  const [authState, setAuthState] = useState<AuthState>("checking");
  const [authRequired, setAuthRequired] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);
  const tickedRef = useRef(false);

  // Picu satu siklus bot saat dashboard dibuka; server yang men-throttle,
  // error (termasuk throttle) sengaja diabaikan.
  const enterApp = useCallback(() => {
    setAuthState("in");
    if (!tickedRef.current) {
      tickedRef.current = true;
      api.post("/api/engine/tick", {}).catch(() => undefined);
    }
  }, []);

  const goLogin = useCallback(() => {
    tickedRef.current = false;
    setHealth(null);
    setTab("dashboard");
    setAuthState("login");
  }, []);

  const checkAuth = useCallback(async () => {
    setAuthState("checking");
    setAuthError(null);
    try {
      const me = await api.get<AuthMe>("/api/auth/me");
      setAuthRequired(me.authRequired);
      if (!me.authRequired || me.authenticated) enterApp();
      else setAuthState("login");
    } catch (e) {
      setAuthError(
        e instanceof Error ? e.message : "Tidak bisa memeriksa sesi login.",
      );
      setAuthState("error");
    }
  }, [enterApp]);

  useEffect(() => {
    void checkAuth();
  }, [checkAuth]);

  // Sesi habis di tengah jalan (401 dari api.ts) -> kembali ke layar login.
  useEffect(() => {
    const onExpired = () => goLogin();
    window.addEventListener(AUTH_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(AUTH_EXPIRED_EVENT, onExpired);
  }, [goLogin]);

  useEffect(() => {
    if (authState !== "in") return;
    let alive = true;
    api
      .get<Health>("/api/health")
      .then((h) => alive && setHealth(h))
      .catch(() => alive && setHealth(null));
    return () => {
      alive = false;
    };
  }, [tab, authState]);

  if (authState === "checking") {
    return (
      <div className="app">
        <div className="state-box login-state" role="status">
          <div className="spinner" aria-hidden />
          <p>Memeriksa sesi…</p>
        </div>
      </div>
    );
  }

  if (authState === "error") {
    return (
      <div className="app">
        <div className="state-box login-state" role="alert">
          <p className="state-title">Gagal terhubung</p>
          <p>{authError}</p>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void checkAuth()}
          >
            Coba lagi
          </button>
        </div>
      </div>
    );
  }

  if (authState === "login") {
    return (
      <div className="app">
        <Login onSuccess={enterApp} />
      </div>
    );
  }

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden>
            <svg viewBox="0 0 64 64"><path d="M14 44 L26 30 L34 37 L50 18" fill="none" stroke="currentColor" strokeWidth="7" strokeLinecap="round" strokeLinejoin="round" /><circle cx="50" cy="18" r="6" fill="#2ee6a8" /></svg>
          </span>
          <span className="brand-name">Tuyul Trader</span>
        </div>
        {health && (
          <span className="badge badge-green">
            {health.mode === "paper" ? "Paper" : "Testnet"}
          </span>
        )}
      </header>

      {health?.killSwitch && (
        <p className="kill-banner" role="alert">
          ⛔ Stop darurat aktif — semua bot berhenti trading. Matikan di halaman Profil.
        </p>
      )}

      <main className="main">
        {tab === "dashboard" && <Dashboard goBots={() => setTab("bot")} />}
        {tab === "transaksi" && <Transactions />}
        {tab === "bot" && <Bots />}
        {tab === "analitik" && <Analytics />}
        {tab === "profil" && (
          <Profile
            authRequired={authRequired}
            onLogout={goLogin}
            onKillSwitchChange={(enabled) =>
              setHealth((h) => (h ? { ...h, killSwitch: enabled } : h))
            }
          />
        )}
      </main>

      <nav className="bottom-nav" aria-label="Navigasi utama">
        {TABS.map((t) =>
          t.key === "bot" ? (
            <button
              key={t.key}
              type="button"
              className={`nav-item nav-bot ${tab === t.key ? "nav-on" : ""}`}
              aria-current={tab === t.key ? "page" : undefined}
              onClick={() => setTab(t.key)}
            >
              <span className="nav-bot-circle">{icons.bot}</span>
              <span className="nav-label">{t.label}</span>
            </button>
          ) : (
            <button
              key={t.key}
              type="button"
              className={`nav-item ${tab === t.key ? "nav-on" : ""}`}
              aria-current={tab === t.key ? "page" : undefined}
              onClick={() => setTab(t.key)}
            >
              <span className="nav-icon">{icons[t.key]}</span>
              <span className="nav-label">{t.label}</span>
            </button>
          ),
        )}
      </nav>
    </div>
  );
}
