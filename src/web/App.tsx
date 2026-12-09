import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { api, AUTH_EXPIRED_EVENT } from "./api";
import type { AuthMe, Health } from "./types";
import Login from "./pages/Login";
import { AppHeader } from "./components/ui";
import { PwaInstallPrompt } from "./components/PwaInstallPrompt";
import { ChartIcon, HomeIcon, ProfileIcon, RobotIcon, StopIcon, SwapIcon } from "./components/icons";
import { TradeModeProvider } from "./components/trade-mode";
import Dashboard from "./pages/Dashboard";
import Transactions from "./pages/Transactions";
import Bots from "./pages/Bots";
import Analytics from "./pages/Analytics";
import Profile from "./pages/Profile";

type Tab = "dashboard" | "transaksi" | "bot" | "analitik" | "profil";

const icons: Record<Tab, ReactElement> = {
  dashboard: <HomeIcon />,
  transaksi: <SwapIcon />,
  bot: <RobotIcon />,
  analitik: <ChartIcon />,
  profil: <ProfileIcon />,
};

// Urutan nav bawah: Analitik dan Transaksi ditukar posisinya,
// Bot tetap di tengah menonjol.
const TABS: { key: Tab; label: string }[] = [
  { key: "dashboard", label: "Dashboard" },
  { key: "analitik", label: "Analitik" },
  { key: "bot", label: "Bot" },
  { key: "transaksi", label: "Transaksi" },
  { key: "profil", label: "Profil" },
];

type AuthState = "checking" | "login" | "in" | "error";

export default function App() {
  const [tab, setTab] = useState<Tab>("dashboard");
  // Bot yang ditunjuk dari kartu beranda untuk disorot di halaman Bot.
  const [focusBotId, setFocusBotId] = useState<string | number | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  const [authState, setAuthState] = useState<AuthState>("checking");
  const [authRequired, setAuthRequired] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);
  const [username, setUsername] = useState<string>("akun");
  const tickedRef = useRef(false);
  // Klik kartu bot beranda menuju kartu terpilih: lewati scroll-to-top sekali.
  const skipScrollTopRef = useRef(false);
  const tickIntervalRef = useRef<number | null>(null);

  // Picu satu siklus bot saat dashboard dibuka; server yang men-throttle,
  // error (termasuk throttle) sengaja diabaikan.
  const enterApp = useCallback(() => {
    setAuthState("in");
    if (!tickedRef.current) {
      tickedRef.current = true;
      let inFlight = false;
      const tick = () => {
        if (document.hidden || inFlight) return;
        inFlight = true;
        api.post("/api/engine/tick", {}).catch(() => undefined).finally(() => { inFlight = false; });
      };
      tick();
      // Tick engine 2 detik (server juga men-throttle 2 detik,
      // guard inFlight anti tumpang-tindih). Lebih rapat dari ini
      // mulai spam Binance/Vercel/Supabase tanpa data baru berarti.
      tickIntervalRef.current = window.setInterval(tick, 2_000);
    }
  }, []);

  const goLogin = useCallback(() => {
    // Hentikan tick engine saat keluar: interval lama yang terus
    // menembak /api/engine/tick tanpa sesi ikut memicu race snapshot
    // dan bisa menimpa sesi login berikutnya.
    if (tickIntervalRef.current !== null) {
      window.clearInterval(tickIntervalRef.current);
      tickIntervalRef.current = null;
    }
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
      if (me.username) setUsername(me.username);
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

  // Pindah halaman selalu mulai dari atas.
  useEffect(() => {
    if (skipScrollTopRef.current) {
      skipScrollTopRef.current = false;
      return;
    }
    window.scrollTo({ top: 0, left: 0, behavior: "auto" });
  }, [tab]);

  useEffect(
    () => () => {
      if (tickIntervalRef.current !== null) {
        window.clearInterval(tickIntervalRef.current);
      }
    },
    [],
  );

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
    <TradeModeProvider accountName={username}>
    <div className="app">
      <AppHeader />
      {health?.killSwitch && (
        <p className="kill-banner" role="alert">
          <StopIcon className="inline-icon" /> Stop darurat aktif — semua bot berhenti trading. Matikan di halaman Profil.
        </p>
      )}

      <PwaInstallPrompt />
      <main className="main">
        {tab === "dashboard" && (
          <Dashboard
            goBots={(botId) => {
              if (botId != null) skipScrollTopRef.current = true;
              setFocusBotId(botId ?? null);
              setTab("bot");
            }}
          />
        )}
        {tab === "transaksi" && <Transactions />}
        {tab === "bot" && (
          <Bots accountKey={username} focusBotId={focusBotId} onFocusConsumed={() => setFocusBotId(null)} />
        )}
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
    </TradeModeProvider>
  );
}
