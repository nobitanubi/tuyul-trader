import { useCallback, useEffect, useRef, useState, type ReactElement, type TouchEvent as ReactTouchEvent } from "react";
import { api, AUTH_EXPIRED_EVENT } from "./api";
import type { AuthMe, Health } from "./types";
import Login from "./pages/Login";
import { AppHeader } from "./components/ui";
import { PwaInstallPrompt } from "./components/PwaInstallPrompt";
import { ChartIcon, CloseIcon, HomeIcon, PlayIcon, ProfileIcon, RobotIcon, StopIcon, SwapIcon } from "./components/icons";
import { TradeModeProvider } from "./components/trade-mode";
import Dashboard from "./pages/Dashboard";
import Transactions from "./pages/Transactions";
import Bots from "./pages/Bots";
import Analytics from "./pages/Analytics";
import Profile from "./pages/Profile";
import { isPageSwipeExcludedTarget, tabForPageSwipe } from "./page-swipe";
import { LegalText } from "./components/Legal";
import { CustomCheckbox } from "./components/controls";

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

type AuthState = "checking" | "login" | "consent" | "in" | "error";

function tabFromHash(): { tab: Tab; botId: string | null } {
  try {
    const params = new URLSearchParams(window.location.hash.replace(/^#/, ""));
    const raw = params.get("tab");
    const tab = (["dashboard", "transaksi", "bot", "analitik", "profil"] as Tab[]).includes(raw as Tab) ? raw as Tab : "dashboard";
    return { tab, botId: params.get("bot") };
  } catch { return { tab: "dashboard", botId: null }; }
}

export default function App() {
  const [tab, setTab] = useState<Tab>(() => tabFromHash().tab);
  // Bot yang ditunjuk dari kartu beranda untuk disorot di halaman Bot.
  const [focusBotId, setFocusBotId] = useState<string | number | null>(() => tabFromHash().botId);
  const [health, setHealth] = useState<Health | null>(null);
  const [authState, setAuthState] = useState<AuthState>("checking");
  const [authRequired, setAuthRequired] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);
  const [username, setUsername] = useState<string>("akun");
  const [consentChecked, setConsentChecked] = useState(false);
  const [consentBusy, setConsentBusy] = useState(false);
  const [consentError, setConsentError] = useState<string | null>(null);
  // Penutupan banner hanya state sesi halaman ini: reload memunculkannya
  // lagi, dan perubahan status stop global di bawah mereset penutupan.
  const [killBannerDismissed, setKillBannerDismissed] = useState(false);
  const previousKillSwitchRef = useRef<boolean | null>(null);
  const tickedRef = useRef(false);
  // Klik kartu bot beranda menuju kartu terpilih: lewati scroll-to-top sekali.
  const skipScrollTopRef = useRef(false);
  const tickIntervalRef = useRef<number | null>(null);
  const pageSwipeRef = useRef<{
    id: number;
    x: number;
    y: number;
    startedAt: number;
  } | null>(null);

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
    previousKillSwitchRef.current = null;
    setKillBannerDismissed(false);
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
      if (me.authenticated && me.consent?.needsConsent) setAuthState("consent");
      else if (!me.authRequired || me.authenticated) enterApp();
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

  // Deep-link tab/bot: #tab=bot&bot=123, #tab=analitik, dst.
  useEffect(() => {
    const onHash = () => {
      const next = tabFromHash();
      setTab(next.tab);
      if (next.botId) setFocusBotId(next.botId);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  useEffect(() => {
    if (authState !== "in") return;
    const hash = `#tab=${tab}${tab === "bot" && focusBotId != null ? `&bot=${encodeURIComponent(String(focusBotId))}` : ""}`;
    if (window.location.hash !== hash) window.history.replaceState(null, "", hash);
  }, [tab, focusBotId, authState]);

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
    // Sekali per sesi masuk saja: perubahan Stop Semua dari halaman Bot
    // sudah memperbarui state lewat onKillSwitchChange. Fetch health
    // tiap ganti tab hanya menambah beban snapshot server.
  }, [authState]);

  // Banner yang ditutup hanya disembunyikan untuk status saat ini.
  // Begitu stop global berubah (termasuk diaktifkan ulang), banner
  // status baru tampil lagi; menutupnya tidak pernah mengubah server.
  useEffect(() => {
    if (!health) return;
    if (
      previousKillSwitchRef.current !== null &&
      previousKillSwitchRef.current !== health.killSwitch
    ) {
      setKillBannerDismissed(false);
    }
    previousKillSwitchRef.current = health.killSwitch;
  }, [health?.killSwitch]);

  // Swipe halaman hanya dari konten utama. Gestur milik swap kartu bot,
  // grafik, modal, input/slider, dan area horizontal lain dikecualikan
  // di titik sentuh awal; sentuhan kedua atau gerakan vertikal yang
  // dominan membatalkan swipe agar scroll biasa tidak tabrakan.
  const onPageTouchStart = (event: ReactTouchEvent<HTMLElement>) => {
    pageSwipeRef.current = null;
    if (event.touches.length !== 1) return;
    if (document.querySelector('[aria-modal="true"]')) return;
    if (isPageSwipeExcludedTarget(event.target)) return;
    const touch = event.touches[0];
    pageSwipeRef.current = {
      id: touch.identifier,
      x: touch.clientX,
      y: touch.clientY,
      startedAt: performance.now(),
    };
  };

  const onPageTouchMove = (event: ReactTouchEvent<HTMLElement>) => {
    const start = pageSwipeRef.current;
    if (!start) return;
    if (event.touches.length !== 1) {
      pageSwipeRef.current = null;
      return;
    }
    const touch = event.touches[0];
    if (touch.identifier !== start.id) {
      pageSwipeRef.current = null;
      return;
    }
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    if (Math.abs(dy) > 24 && Math.abs(dy) > Math.abs(dx)) {
      pageSwipeRef.current = null;
    }
  };

  const onPageTouchEnd = (event: ReactTouchEvent<HTMLElement>) => {
    const start = pageSwipeRef.current;
    pageSwipeRef.current = null;
    if (!start || event.touches.length > 0) return;
    if (document.querySelector('[aria-modal="true"]')) return;
    const touch = Array.from(event.changedTouches).find(
      (changed) => changed.identifier === start.id,
    );
    if (!touch) return;
    const nextTab = tabForPageSwipe(
      TABS.map((item) => item.key),
      tab,
      touch.clientX - start.x,
      touch.clientY - start.y,
      performance.now() - start.startedAt,
    );
    if (nextTab) setTab(nextTab);
  };

  const onPageTouchCancel = () => {
    pageSwipeRef.current = null;
  };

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

  if (authState === "consent") {
    return (
      <div className="app">
        <div className="login-wrap">
          <div className="card form login-card">
            <h1 className="card-title">Syarat, Privasi &amp; Disclaimer</h1>
            <p className="muted small">
              Versi terbaru perlu persetujuanmu sebelum lanjut memakai Tuyul Trader.
            </p>
            <LegalText />
            <label className="consent-check">
              <CustomCheckbox
                ariaLabel="Setuju Syarat, Privasi, dan disclaimer risiko"
                checked={consentChecked}
                onChange={setConsentChecked}
              />
              <span>Saya setuju dan paham disclaimer risiko di atas.</span>
            </label>
            {consentError && <p className="notice err" role="alert">{consentError}</p>}
            <button
              type="button"
              className="btn btn-primary btn-block"
              disabled={!consentChecked || consentBusy}
              onClick={() => {
                setConsentBusy(true);
                setConsentError(null);
                api.post("/api/auth/consent", { acceptTerms: true })
                  .then(() => enterApp())
                  .catch((e) => setConsentError(
                    e instanceof Error ? e.message : "Gagal menyimpan persetujuan.",
                  ))
                  .finally(() => setConsentBusy(false));
              }}
            >
              {consentBusy ? "Menyimpan…" : "Setuju & lanjut"}
            </button>
            <button
              type="button" className="btn btn-block"
              onClick={() => void api.post("/api/auth/logout", {}).catch(() => undefined).finally(goLogin)}
            >
              Keluar
            </button>
          </div>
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
      {!killBannerDismissed && health?.killSwitch ? (
        <div className="kill-banner is-stopped" role="alert">
          <p className="kill-banner-text">
            <StopIcon className="inline-icon" /> Stop global aktif: tick otomatis beku (entry dan exit otomatis tidak jalan). Stop Darurat dan tutup manual per bot tetap bisa tanpa menjalankan semua bot; tutup manual tidak mengunci bot. {tab === "bot"
              ? "Tekan Jalankan Semua Bot untuk mengizinkan tick berikutnya."
              : "Buka halaman Bot lalu tekan Jalankan Semua Bot untuk mengizinkan tick berikutnya."}
          </p>
          <button
            type="button"
            className="kill-banner-close"
            aria-label="Tutup banner Stop global"
            onClick={() => setKillBannerDismissed(true)}
          >
            <CloseIcon />
          </button>
        </div>
      ) : !killBannerDismissed && health && tab === "bot" ? (
        <div className="kill-banner is-running" role="status">
          <p className="kill-banner-text">
            <PlayIcon className="inline-icon" /> Stop global tidak aktif; bot mengikuti status dan aturan masing-masing. Tekan Stop Semua Bot untuk menghentikan keputusan trading baru.
          </p>
          <button
            type="button"
            className="kill-banner-close"
            aria-label="Tutup banner Stop global"
            onClick={() => setKillBannerDismissed(true)}
          >
            <CloseIcon />
          </button>
        </div>
      ) : null}

      <PwaInstallPrompt />
      <main
        className="main"
        onTouchStart={onPageTouchStart}
        onTouchMove={onPageTouchMove}
        onTouchEnd={onPageTouchEnd}
        onTouchCancel={onPageTouchCancel}
      >
        {tab === "dashboard" && (
          <Dashboard
            globalStopped={health?.killSwitch === true}
            goBots={(botId) => {
              if (botId != null) skipScrollTopRef.current = true;
              setFocusBotId(botId ?? null);
              setTab("bot");
            }}
          />
        )}
        {tab === "transaksi" && <Transactions />}
        {tab === "bot" && (
          <Bots
            accountKey={username}
            focusBotId={focusBotId}
            onFocusConsumed={() => setFocusBotId(null)}
            killSwitch={health ? health.killSwitch : null}
            onKillSwitchChange={(enabled) =>
              setHealth((h) => (h ? { ...h, killSwitch: enabled } : h))
            }
          />
        )}
        {tab === "analitik" && <Analytics />}
        {tab === "profil" && (
          <Profile
            authRequired={authRequired}
            onLogout={goLogin}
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
