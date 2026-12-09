import { useEffect, useState } from "react";
import { CloseIcon, PlusIcon } from "./icons";

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

const SNOOZE_KEY = "tuyul:pwa-install-snoozed-until";
const SESSION_CLOSE_KEY = "tuyul:pwa-install-closed-session";
const SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;

function isStandalone(): boolean {
  const nav = navigator as Navigator & { standalone?: boolean };
  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    window.matchMedia("(display-mode: fullscreen)").matches ||
    nav.standalone === true
  );
}

function isIos(): boolean {
  const nav = navigator as Navigator & { standalone?: boolean };
  return (
    /iphone|ipad|ipod/i.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1 && "standalone" in nav)
  );
}

function isSnoozed(): boolean {
  try {
    if (sessionStorage.getItem(SESSION_CLOSE_KEY) === "1") return true;
    const until = Number(localStorage.getItem(SNOOZE_KEY));
    return Number.isFinite(until) && until > Date.now();
  } catch {
    return false;
  }
}

/**
 * Peringatan/notifikasi install PWA custom. Browser yang mendukung
 * beforeinstallprompt mendapat tombol Install; iOS mendapat panduan
 * manual. Tidak tampil bila sudah standalone/terinstall, bisa
 * ditutup untuk sesi ini atau ditunda 7 hari.
 */
export function PwaInstallPrompt() {
  const [deferred, setDeferred] = useState<BeforeInstallPromptEvent | null>(null);
  const [visible, setVisible] = useState(false);
  const [iosGuide, setIosGuide] = useState(false);
  const [installing, setInstalling] = useState(false);

  useEffect(() => {
    if (isStandalone() || isSnoozed()) return;
    let showTimer: number | null = null;
    const scheduleShow = () => {
      if (showTimer !== null) window.clearTimeout(showTimer);
      showTimer = window.setTimeout(() => {
        if (!isStandalone() && !isSnoozed()) setVisible(true);
      }, 1_200);
    };
    const onBeforeInstall = (event: Event) => {
      event.preventDefault();
      setDeferred(event as BeforeInstallPromptEvent);
      setIosGuide(false);
      scheduleShow();
    };
    const onInstalled = () => {
      setDeferred(null);
      setVisible(false);
      try { localStorage.removeItem(SNOOZE_KEY); } catch { /* abaikan */ }
    };
    window.addEventListener("beforeinstallprompt", onBeforeInstall);
    window.addEventListener("appinstalled", onInstalled);
    if (isIos()) {
      setIosGuide(true);
      scheduleShow();
    }
    return () => {
      if (showTimer !== null) window.clearTimeout(showTimer);
      window.removeEventListener("beforeinstallprompt", onBeforeInstall);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);

  if (!visible || (!deferred && !iosGuide)) return null;

  const closeForSession = () => {
    try { sessionStorage.setItem(SESSION_CLOSE_KEY, "1"); } catch { /* abaikan */ }
    setVisible(false);
  };
  const snooze = () => {
    try { localStorage.setItem(SNOOZE_KEY, String(Date.now() + SNOOZE_MS)); } catch { /* abaikan */ }
    setVisible(false);
  };
  const install = async () => {
    if (!deferred) return;
    setInstalling(true);
    try {
      await deferred.prompt();
      const choice = await deferred.userChoice;
      setDeferred(null);
      setVisible(false);
      if (choice.outcome === "dismissed") snooze();
    } catch {
      snooze();
    } finally {
      setInstalling(false);
    }
  };

  return (
    <section className="pwa-install-prompt" role="dialog" aria-label="Install aplikasi Tuyul Trader">
      <img src="/icon-192.png" alt="" className="pwa-install-icon" />
      <div className="pwa-install-copy">
        <h2>Install Tuyul Trader</h2>
        {iosGuide ? (
          <p>
            Ketuk tombol <strong>Bagikan</strong> di browser, pilih{" "}
            <strong>Tambahkan ke Layar Utama</strong>, lalu ketuk <strong>Tambah</strong>.
          </p>
        ) : (
          <p>Pasang di perangkat supaya Tuyul Trader bisa dibuka seperti aplikasi dari layar utama.</p>
        )}
        <div className="pwa-install-actions">
          {!iosGuide && (
            <button type="button" className="btn btn-topup" disabled={installing} onClick={() => void install()}>
              <span className="plus-circle" aria-hidden><PlusIcon /></span>
              {installing ? "Memasang…" : "Install"}
            </button>
          )}
          <button type="button" className="btn btn-ghost" onClick={snooze}>Nanti</button>
        </div>
      </div>
      <button type="button" className="icon-btn pwa-install-close" aria-label="Tutup pemberitahuan install" onClick={closeForSession}>
        <CloseIcon />
      </button>
    </section>
  );
}
