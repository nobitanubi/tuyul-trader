import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import type { ExchangeCredentialStatus, Health, ProfileData } from "../types";
import { balanceToneClass, rp } from "../format";
import { ErrorBox, Loading, Toast, Toggle, useLivePolling, useToast, useLoad } from "../components/ui";
import { useTradeMode } from "../components/trade-mode";
import { ConfirmDialog, PasswordField } from "../components/controls";
import { AccountSecurity, NotificationSettings } from "../components/AccountSecurity";
import { LegalText } from "../components/Legal";
import { BellIcon, ChevronLeftIcon, ChevronRightIcon, CrownIcon, ExchangeIcon, GlobeIcon, HelpIcon, InfoIcon, LogoutIcon, ProfileIcon, ShieldIcon, StatusDotIcon, WarningIcon } from "../components/icons";

export default function Profile({
  onKillSwitchChange,
  authRequired,
  onLogout,
}: {
  onKillSwitchChange: (enabled: boolean) => void;
  authRequired: boolean;
  onLogout: () => void;
}) {
  const { data, setData, error, loading, reload } = useLoad<ProfileData>(() =>
    api.get("/api/profile"),
  );
  // Ekuitas profil mengikuti pergerakan realtime.
  useLivePolling(reload, 5_000);
  const health = useLoad<Health>(() => api.get("/api/health"));
  const { isLive, label } = useTradeMode();
  const [killSwitch, setKillSwitch] = useState<boolean | null>(null);
  const [notice, setNotice] = useToast();
  const [actionError, setActionError] = useToast();
  const [busy, setBusy] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [authBusy, setAuthBusy] = useState(false);
  const [credStatus, setCredStatus] = useState<ExchangeCredentialStatus | null>(null);
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [secretInput, setSecretInput] = useState("");
  const [credBusy, setCredBusy] = useState(false);
  const [openPanels, setOpenPanels] = useState<ReadonlySet<string>>(() => new Set());
  const [showTier, setShowTier] = useState(false);
  const [showProfileSettings, setShowProfileSettings] = useState(false);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [identityName, setIdentityName] = useState<string | null>(null);
  const [identityBusy, setIdentityBusy] = useState(false);
  const avatarInputRef = useRef<HTMLInputElement | null>(null);
  const [confirmAction, setConfirmAction] = useState<"kill" | "deleteKey" | "logout" | null>(null);
  const togglePanel = (key: string) =>
    setOpenPanels((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  useEffect(() => {
    if (health.data) setKillSwitch(health.data.killSwitch);
  }, [health.data]);


  useEffect(() => {
    if (data) {
      if (data.exchangeCredentials) setCredStatus(data.exchangeCredentials);
    }
  }, [data]);

  async function patchSettings(body: Partial<ProfileData["settings"]>) {
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      const { settings } = await api.patch<{ settings: ProfileData["settings"] }>(
        "/api/settings",
        body,
      );
      setData((prev) => (prev ? { ...prev, settings } : prev));
      setNotice("Pengaturan disimpan.");
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Gagal menyimpan pengaturan.");
    } finally {
      setBusy(false);
    }
  }

  function toggleKillSwitch(next: boolean) {
    if (next) {
      setConfirmAction("kill");
      return;
    }
    void performKillSwitch(false);
  }

  async function performKillSwitch(next: boolean) {
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      const res = await api.post<{ killSwitch: boolean }>("/api/kill-switch", {
        enabled: next,
      });
      setKillSwitch(res.killSwitch);
      onKillSwitchChange(res.killSwitch);
      setNotice(
        res.killSwitch
          ? "Stop darurat AKTIF — bot berhenti trading."
          : "Stop darurat dimatikan — bot bisa trading lagi.",
      );
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Gagal mengubah stop darurat.");
    } finally {
      setBusy(false);
    }
  }

  async function refreshAfterCredentialChange(status: ExchangeCredentialStatus) {
    setCredStatus(status);
    // Mode badge + status exchange ikut berubah; muat ulang profil & health.
    reload();
    health.reload();
  }

  async function saveCredentials() {
    setCredBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      const status = await api.post<ExchangeCredentialStatus>(
        "/api/exchange-credentials",
        { apiKey: apiKeyInput.trim(), secretKey: secretInput.trim() },
      );
      // Jangan simpan key di state/browser lebih lama dari perlu.
      setApiKeyInput("");
      setSecretInput("");
      await refreshAfterCredentialChange(status);
      setNotice(
        "Key testnet tersimpan terenkripsi di server. Worker akan memakainya untuk order testnet.",
      );
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Gagal menyimpan key testnet.");
    } finally {
      setCredBusy(false);
    }
  }

  function deleteCredentials() {
    setConfirmAction("deleteKey");
  }

  async function performDeleteCredentials() {
    setCredBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      const status = await api.delete<ExchangeCredentialStatus>(
        "/api/exchange-credentials",
      );
      setApiKeyInput("");
      setSecretInput("");
      await refreshAfterCredentialChange(status);
      setNotice("Key testnet dari pengaturan sudah dihapus.");
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Gagal menghapus key testnet.");
    } finally {
      setCredBusy(false);
    }
  }

  async function testCredentials() {
    setCredBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      const result = await api.post<{ ok: boolean; message: string }>(
        "/api/exchange-credentials/test",
        {},
      );
      if (result.ok) setNotice(result.message);
      else setActionError(result.message);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Tes koneksi testnet gagal.");
    } finally {
      setCredBusy(false);
    }
  }

  async function changePassword() {
    if (newPassword !== confirmPassword) {
      setActionError("Kata sandi baru dan konfirmasinya tidak sama.");
      return;
    }
    setAuthBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      await api.post<{ ok: boolean }>("/api/auth/change-password", {
        currentPassword,
        newPassword,
      });
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setNotice("Kata sandi berhasil diganti.");
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Gagal mengganti kata sandi.");
    } finally {
      setAuthBusy(false);
    }
  }


  async function saveIdentity() {
    const name = (identityName ?? data?.name ?? "").trim();
    if (!name) { setActionError("Nama wajib diisi."); return; }
    setIdentityBusy(true); setActionError(null); setNotice(null);
    try {
      const result = await api.patch<{ name: string; username: string }>("/api/profile", { name });
      setIdentityName(result.name);
      setData((prev) => (prev ? { ...prev, name: result.name, username: result.username } : prev));
      setNotice("Identitas user disimpan.");
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Gagal menyimpan identitas user.");
    } finally { setIdentityBusy(false); }
  }

  async function changeAvatar(file: File | undefined) {
    if (!file) return;
    if (!file.type.startsWith("image/")) { setActionError("File foto profil harus berupa gambar."); return; }
    setAvatarBusy(true); setActionError(null);
    try {
      const bitmap = await createImageBitmap(file);
      const size = 192;
      const canvas = document.createElement("canvas"); canvas.width = size; canvas.height = size;
      const ctx = canvas.getContext("2d"); if (!ctx) throw new Error("Canvas tidak tersedia.");
      const side = Math.min(bitmap.width, bitmap.height);
      ctx.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, size, size);
      bitmap.close();
      const avatarDataUrl = canvas.toDataURL("image/jpeg", 0.72);
      const { settings } = await api.patch<{ settings: ProfileData["settings"] }>("/api/settings", { avatarDataUrl });
      setData((prev) => (prev ? { ...prev, settings } : prev));
      setNotice("Foto profil diganti.");
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Gagal mengganti foto profil.");
    } finally { setAvatarBusy(false); if (avatarInputRef.current) avatarInputRef.current.value = ""; }
  }

  function logout() {
    setConfirmAction("logout");
  }

  async function performLogout() {
    setAuthBusy(true);
    setActionError(null);
    try {
      await api.post<{ ok: boolean }>("/api/auth/logout", {});
      onLogout();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Gagal keluar. Coba lagi.");
    } finally {
      setAuthBusy(false);
    }
  }

  if (loading && !data) return <Loading label="Memuat profil…" />;
  if (error && !data) return <ErrorBox message={error} onRetry={reload} />;
  if (!data) return null;

  const mode = health.data?.mode ?? data.mode;

  const menuRow = (
    key: string,
    icon: React.ReactNode,
    label: string,
    panel: React.ReactNode,
  ) => (
    <div key={key}>
      <button
        type="button"
        className="menu-row"
        aria-expanded={openPanels.has(key)}
        onClick={() => togglePanel(key)}
      >
        <span className="menu-icon" aria-hidden>{icon}</span>
        <span className="menu-label">{label}</span>
        <span className="menu-chevron" aria-hidden><ChevronRightIcon /></span>
      </button>
      {openPanels.has(key) && <div className="menu-panel card">{panel}</div>}
    </div>
  );

  const securityPanel = (
authRequired ? (
  <>
    <h2 className="card-title">Ganti kata sandi</h2>
    <form
      className="form"
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault();
        void changePassword();
      }}
    >
      <label className="field">
        <span>Kata sandi sekarang</span>
        <PasswordField
          ariaLabel="Kata sandi sekarang"
          autoComplete="current-password"
          placeholder="Kata sandi sekarang"
          value={currentPassword}
          onChange={setCurrentPassword}
        />
      </label>
      <label className="field">
        <span>Kata sandi baru</span>
        <PasswordField
          ariaLabel="Kata sandi baru"
          autoComplete="new-password"
          placeholder="Kata sandi baru"
          value={newPassword}
          onChange={setNewPassword}
        />
      </label>
      <label className="field">
        <span>Konfirmasi kata sandi baru</span>
        <PasswordField
          ariaLabel="Konfirmasi kata sandi baru"
          autoComplete="new-password"
          placeholder="Ulangi kata sandi baru"
          value={confirmPassword}
          onChange={setConfirmPassword}
        />
      </label>
      <button
        type="submit"
        className="btn btn-primary btn-block"
        disabled={
          authBusy || !currentPassword || !newPassword || !confirmPassword
        }
      >
        Ganti kata sandi
      </button>
    </form>
  </>
) : (
  <p className="muted small">
    Mode demo lokal tanpa kata sandi. Daftar akun untuk mengaktifkan login.
  </p>
)
  );

  const avatarFileInput = (
    <input ref={avatarInputRef} className="sr-only" type="file" accept="image/*" aria-label="Pilih foto profil" onChange={(e) => void changeAvatar(e.target.files?.[0])} />
  );

  if (showProfileSettings) {
    return (
      <div className="page profile-page profile-settings-page">
        <div className="page-head backtest-page-head">
          <button type="button" className="btn btn-ghost btn-backtest-back" onClick={() => { setShowProfileSettings(false); setIdentityName(null); window.scrollTo({ top: 0, left: 0, behavior: "auto" }); }}>
            <ChevronLeftIcon /> Kembali ke Profil
          </button>
        </div>
        <section className="card profile-settings-card" aria-label="Pengaturan profil user">
          <div className="profile-settings-heading">
            <h1 className="page-title-big profile-settings-title">Pengaturan Profil</h1>
            <p className="muted small">Foto, identitas, dan keamanan akun.</p>
          </div>
          <div className="profile-settings-photo">
            <button type="button" className="avatar avatar-button profile-settings-avatar" aria-label="Ganti foto profil" disabled={avatarBusy} onClick={() => avatarInputRef.current?.click()}>
              {data.settings.avatarDataUrl ? <img className="avatar-img" src={data.settings.avatarDataUrl} alt="Foto profil" /> : <ProfileIcon />}
            </button>
            <button type="button" className="profile-edit-text" disabled={avatarBusy} onClick={() => avatarInputRef.current?.click()}>{avatarBusy ? "…" : "edit"}</button>
            {avatarFileInput}
          </div>
          <section className="profile-settings-section" aria-labelledby="profile-identity-title">
            <h2 id="profile-identity-title" className="card-title">Identitas user</h2>
            <form className="form profile-identity-form" onSubmit={(e) => { e.preventDefault(); void saveIdentity(); }}>
              <label className="field">
                <span>Username</span>
                <input value={data.username ?? data.name} readOnly aria-readonly="true" autoComplete="username" />
                <small>Username adalah identitas login dan tidak diubah di sini.</small>
              </label>
              <label className="field">
                <span>Nama</span>
                <input value={identityName ?? data.name} maxLength={60} autoComplete="name" onChange={(e) => setIdentityName(e.target.value)} />
              </label>
              <div className="profile-identity-info">
                <div><span>Paket</span><strong>{data.tier}</strong></div>
                <div><span>Status exchange</span><strong>{data.exchangeConnected ? "API Exchange Terhubung" : "API Exchange Belum Terhubung"} · Mode {label.modeName}{isLive ? " (terkunci)" : ""}</strong></div>
              </div>
              <button type="submit" className="btn btn-primary btn-block" disabled={identityBusy || !(identityName ?? data.name).trim() || (identityName ?? data.name).trim() === data.name}>
                {identityBusy ? "Menyimpan…" : "Simpan identitas"}
              </button>
            </form>
          </section>
          <section className="profile-settings-section" aria-labelledby="profile-security-title">
            <h2 id="profile-security-title" className="card-title profile-security-title">Keamanan akun</h2>
            {securityPanel}
            {authRequired && (
              <AccountSecurity username={data.username ?? data.name} onDeleted={onLogout} />
            )}
          </section>
        </section>
        <div className="toast-stack">
          <Toast message={notice} tone="ok" onDismiss={() => setNotice(null)} />
          <Toast message={actionError} tone="err" onDismiss={() => setActionError(null)} />
        </div>
      </div>
    );
  }

  return (
    <div className="page profile-page">
      <section className="card profile-head">
        <button type="button" className="profile-avatar-block" aria-label="Buka pengaturan profil" onClick={() => { setShowProfileSettings(true); window.scrollTo({ top: 0, left: 0, behavior: "auto" }); }}>
          <span className="avatar avatar-button">
            {data.settings.avatarDataUrl ? <img className="avatar-img" src={data.settings.avatarDataUrl} alt="Foto profil" /> : <ProfileIcon />}
          </span>
          <span className="profile-edit-text">edit profil</span>
        </button>
        <div className="profile-info">
          <div className="profile-name-row">
            <strong className="profile-name">{data.name || data.username}</strong>
            <button type="button" className="tier-pill tier-pill-button" aria-haspopup="dialog" onClick={() => setShowTier(true)}><CrownIcon className="inline-icon" /> {data.tier}</button>
          </div>
          <p className="profile-balance-label">{label.equity}</p>
          <p className={`profile-balance ${balanceToneClass(data.balanceIdr)}`}>{rp(data.balanceIdr)}</p>
          <p className={`profile-exchange-status ${data.exchangeConnected ? "pos small" : "muted small"}`}>
            <StatusDotIcon className="inline-icon status-dot-icon" /> {data.exchangeConnected ? "API Exchange Terhubung" : "API Exchange Belum Terhubung"}
            {" · "}Mode {label.modeName}{isLive ? " (terkunci)" : ""}
          </p>
        </div>
      </section>


      {showTier && (
        <div className="asset-modal-backdrop" role="presentation" onClick={() => setShowTier(false)}>
          <div className="asset-modal tier-modal" role="dialog" aria-modal="true" aria-label="Detail paket" onClick={(e) => e.stopPropagation()}>
            <div className="section-head">
              <h2 className="card-title">Paket {data.tier}</h2>
              <button type="button" className="icon-btn" aria-label="Tutup" onClick={() => setShowTier(false)}><span aria-hidden>×</span></button>
            </div>
            <p className="muted small">
              {data.tierInfo
                ? `Kuota bot ${data.tierInfo.usedBots}/${data.tierInfo.maxBots} terpakai, sisa ${data.tierInfo.remainingBots}. Gratis maks 5 bot, Premium maks 20 bot.`
                : "Kuota bot mengikuti tier akun."}
              {" "}Belum ada pembayaran/upgrade berbayar; Premium hanya diberikan manual oleh pemilik platform.
            </p>
          </div>
        </div>
      )}
      <div className="toast-stack">


        <Toast message={notice} tone="ok" onDismiss={() => setNotice(null)} />


        <Toast message={actionError} tone="err" onDismiss={() => setActionError(null)} />


      </div>

      <p className="settings-label">Pengaturan</p>
      <div className="menu-stack">
        {menuRow(
          "exchange",
          <ExchangeIcon />,
          "Akun Exchange",
          <>
            <p className="muted small">
              {isLive
                ? "Binance Live belum terhubung. Eksekusi uang asli masih terkunci."
                : data.exchangeConnected
                  ? "Terhubung ke Binance Testnet."
                  : "Belum terhubung — trading paper/simulasi."}
            </p>
            <p className="muted small">
              Mode saat ini: <strong>{label.modeName}</strong>.{" "}
              {isLive ? "Saldo Live tampil setelah aktivasi final." : "Saldo testnet asli tampil di kartu saldo Dashboard."}
            </p>
            <div className="exchange-apikey">
            <h2 className="card-title">{label.apiKey}</h2>
            <p className="muted small">
              {isLive
                ? "Belum ada API key Live yang aktif. Eksekusi uang asli terkunci."
                : credStatus?.configured
                ? `Tersimpan (${credStatus.source === "settings" ? "dari pengaturan" : "dari env server"})${
                    credStatus.apiKeyLast4 ? ` • key berakhiran …${credStatus.apiKeyLast4}` : ""
                  }. Secret tidak pernah ditampilkan lagi.`
                : "Belum ada key testnet — bot jalan mode paper."}
            </p>
            <p className="muted small">
              {isLive
                ? "Pengisian API key Live masih terkunci. Nanti hanya key trade-only tanpa withdrawal yang boleh dipakai."
                : "Hanya key testnet (testnet.binance.vision), jangan key akun live. Key dikirim ke server dan disimpan terenkripsi; tidak disimpan di browser."}
            </p>
            <form
              className="form"
              autoComplete="off"
              onSubmit={(e) => {
                e.preventDefault();
                void saveCredentials();
              }}
            >
              <label className="field">
                <span>API Key ({label.modeName})</span>
                <PasswordField
                  ariaLabel={`API Key ${label.modeName}`}
                  placeholder={`Tempel API Key ${label.modeName}`}
                  disabled={isLive}
                  value={apiKeyInput}
                  onChange={setApiKeyInput}
                />
              </label>
              <label className="field">
                <span>Secret Key ({label.modeName})</span>
                <PasswordField
                  ariaLabel={`Secret Key ${label.modeName}`}
                  placeholder={`Tempel Secret Key ${label.modeName}`}
                  disabled={isLive}
                  value={secretInput}
                  onChange={setSecretInput}
                />
              </label>
              <button
                type="submit"
                className="btn btn-primary btn-block"
                disabled={isLive || credBusy || !apiKeyInput.trim() || !secretInput.trim()}
              >
                {isLive ? "Key Live terkunci" : "Simpan key testnet"}
              </button>
            </form>
            <div className="btn-row">
              <button
                type="button"
                className="btn btn-ghost"
                disabled={credBusy || !credStatus?.configured}
                onClick={() => void testCredentials()}
              >
                Tes koneksi
              </button>
              <button
                type="button"
                className="btn btn-danger-ghost"
                disabled={credBusy || credStatus?.source !== "settings"}
                onClick={deleteCredentials}
              >
                Hapus key
              </button>
            </div>
            </div>
          </>,
        )}
        {menuRow(
          "notifications",
          <BellIcon />,
          "Notifikasi",
          <NotificationSettings />,
        )}
        {menuRow(
          "risk",
          <WarningIcon />,
          "Stop Darurat",
          <>
            <div className={`kill-box ${killSwitch ? "kill-on" : ""}`}>
              <div>
                <strong>Stop darurat</strong>
                <p className="muted small">
                  {killSwitch === null
                    ? "Memeriksa status…"
                    : killSwitch
                      ? "AKTIF — semua bot kamu berhenti trading."
                      : "Mati — bot trading normal."}
                </p>
              </div>
              <Toggle
                checked={killSwitch ?? false}
                disabled={busy || killSwitch === null}
                label="Stop darurat (kill switch)"
                onChange={(next) => void toggleKillSwitch(next)}
              />
            </div>
            {health.error && (
              <p className="notice err" role="alert">
                Status stop darurat tidak terbaca: {health.error}
              </p>
            )}
          </>,
        )}
        {menuRow(
          "language",
          <GlobeIcon />,
          "Bahasa",
          <p className="muted small">
            Bahasa aplikasi saat ini: <strong>Indonesia</strong>. Pilihan bahasa
            lain belum tersedia.
          </p>,
        )}
        {menuRow(
          "help",
          <HelpIcon />,
          "Bantuan",
          <ul className="help-text help-list muted small">
            {isLive ? <li>Mode Live memakai uang asli dan berisiko rugi. Eksekusi trading Live masih terkunci.</li> : <li>Modal &amp; profit dashboard adalah simulasi/paper (bukan uang asli), terpisah dari saldo Binance Testnet asli.</li>}
            {isLive ? <li>API key Live belum bisa diisi sampai aktivasi final. Nanti wajib trade-only tanpa withdrawal.</li> : <li>Isi API key testnet di kartu Akun Exchange, lalu Tes koneksi untuk melihat saldo testnet asli.</li>}
            <li>Tiap kartu bot punya Pause/Lanjut dan Stop Darurat per bot. Pause hanya menjeda; Stop Darurat menampilkan peringatan status transaksi berjalan dengan pilihan batal, tutup saat target TP/SL (bot tidak membuka posisi baru), atau tutup sekarang; setelah posisi tertutup bot terkunci sampai tombol Aktifkan lagi ditekan.</li>
            <li>Stop darurat global di menu Stop Darurat menghentikan semua bot akun kamu.</li>
            {isLive ? <li>Mode Live dipilih, tetapi order uang asli belum berjalan.</li> : <li>Mode Testnet aktif: dana uji, bukan uang asli.</li>}
          </ul>,
        )}
        {menuRow(
          "legal",
          <ShieldIcon />,
          "Syarat, Privasi & Disclaimer",
          <LegalText />,
        )}
        {menuRow(
          "about",
          <InfoIcon />,
          "Tentang Aplikasi",
          <div className="help-text muted small">
            <p><strong>Tuyul Trader</strong> — dashboard bot trading {isLive ? "Live (uang asli, eksekusi terkunci)" : "paper/testnet"}.</p>
            <p>Mode: {label.exchange}{isLive ? " terkunci" : ""} · Akun: {data.username ?? data.name}</p>
            <p>{isLive ? "Trading Live masih terkunci dan tidak ada fitur withdrawal." : "Tidak ada trading live dan tidak ada fitur withdrawal."}</p>
          </div>,
        )}
      </div>

      {authRequired && (
        <button
          type="button"
          className="btn btn-logout btn-block profile-logout"
          disabled={authBusy}
          onClick={logout}
        >
          <LogoutIcon className="inline-icon" /> Keluar
        </button>
      )}

      <ConfirmDialog
        open={confirmAction !== null}
        heading={
          confirmAction === "kill"
            ? "Aktifkan stop darurat?"
            : confirmAction === "deleteKey"
              ? "Hapus key testnet?"
              : "Keluar dari Tuyul Trader?"
        }
        message={
          confirmAction === "kill"
            ? "Semua bot berhenti trading sampai kamu mematikannya lagi."
            : confirmAction === "deleteKey"
              ? "Bot kembali paper, kecuali ada key di env server."
              : "Kamu akan keluar dari akun ini di perangkat ini."
        }
        confirmLabel={
          confirmAction === "kill"
            ? "Aktifkan stop darurat"
            : confirmAction === "deleteKey"
              ? "Hapus key"
              : "Keluar"
        }
        danger={confirmAction !== "logout"}
        busy={busy || credBusy || authBusy}
        onCancel={() => setConfirmAction(null)}
        onConfirm={() => {
          const action = confirmAction;
          setConfirmAction(null);
          if (action === "kill") void performKillSwitch(true);
          else if (action === "deleteKey") void performDeleteCredentials();
          else if (action === "logout") void performLogout();
        }}
      />
    </div>
  );
}
