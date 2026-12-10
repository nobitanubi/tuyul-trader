import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import type { ExchangeCredentialStatus, Health, ProfileData } from "../types";
import { balanceToneClass, rp } from "../format";
import { ErrorBox, Loading, Toast, useLivePolling, useToast, useLoad } from "../components/ui";
import { useTradeMode } from "../components/trade-mode";
import { ConfirmDialog, PasswordField } from "../components/controls";
import { AccountSecurity, NotificationSettings } from "../components/AccountSecurity";
import { LegalText } from "../components/Legal";
import { BellIcon, CheckIcon, ChevronLeftIcon, ChevronRightIcon, CrownIcon, ExchangeIcon, GlobeIcon, HelpIcon, InfoIcon, LockIcon, LogoutIcon, ProfileIcon, RobotIcon, ShieldIcon, StatusDotIcon, TrashIcon } from "../components/icons";
import { QuotaSplit, RequirementIcon, quotaText, trialStatusLabel } from "../components/entitlement";
import PaymentCheckout from "../components/PaymentCheckout";
import TutorialPage from "../components/Tutorial";

const fmtEntitlementDate = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleString("id-ID", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : null;

export default function Profile({
  authRequired,
  onLogout,
}: {
  authRequired: boolean;
  onLogout: () => void;
}) {
  const { data, setData, error, loading, reload } = useLoad<ProfileData>(() =>
    api.get("/api/profile"),
  );
  // Ekuitas profil mengikuti pergerakan realtime.
  useLivePolling(reload, 5_000);
  const health = useLoad<Health>(() => api.get("/api/health"));
  const { accountName, isLive, label } = useTradeMode();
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
  const [trialBusy, setTrialBusy] = useState(false);
  const [showProfileSettings, setShowProfileSettings] = useState(false);
  const [showTutorial, setShowTutorial] = useState(false);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [identityName, setIdentityName] = useState<string | null>(null);
  const [identityBusy, setIdentityBusy] = useState(false);
  const avatarInputRef = useRef<HTMLInputElement | null>(null);
  const [confirmAction, setConfirmAction] = useState<"deleteKey" | "logout" | null>(null);
  const togglePanel = (key: string) =>
    setOpenPanels((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });


  useEffect(() => {
    if (data) {
      if (data.exchangeCredentials) setCredStatus(data.exchangeCredentials);
    }
  }, [data]);

  async function activateTrial() {
    setTrialBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      await api.post("/api/entitlement/trial-live/activate", {});
      await reload({ silent: true });
      setNotice("Paket trial aktif.");
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Paket trial belum bisa diaktifkan.");
      await reload({ silent: true });
    } finally {
      setTrialBusy(false);
    }
  }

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
  const entitlement = data.entitlement ?? null;
  const tierKey = entitlement?.tier.key ?? data.tierInfo?.key ?? (data.tier === "Premium" ? "premium" : "gratis");
  const tierLabel = entitlement?.tier.label ?? data.tier;
  const testnetQuota = entitlement?.quotas.testnet;
  const tierUsagePct = testnetQuota && testnetQuota.max > 0
    ? Math.min(100, Math.round((testnetQuota.used / testnetQuota.max) * 100))
    : data.tierInfo && data.tierInfo.maxBots > 0
      ? Math.min(100, Math.round((data.tierInfo.usedBots / data.tierInfo.maxBots) * 100))
      : 0;
  const trial = entitlement?.trial;
  const trialReasonId = "trial-activation-reason";
  const trialLockReason = trial?.lockReason?.trim()
    || (entitlement?.live.globalLocked
      ? entitlement.live.reason?.trim() || "Live global masih terkunci, jadi Trial Live belum bisa diaktifkan."
      : "Aktivasi Trial Live belum dibuka.");
  const liveLockedReason = entitlement?.live.reason?.trim()
    || "Eksekusi Live global masih terkunci untuk semua paket, termasuk Premium.";
  const catalog = entitlement?.packages ?? [];
  const pkgOf = (key: string) => catalog.find((x) => x.key === key);
  const gratisPkg = pkgOf("gratis");
  const trialPkg = pkgOf("trial");
  const premiumPkg = pkgOf("premium");
  const featureLines = (pkg: typeof gratisPkg) => pkg ? [
    pkg.features.worker24 && "Worker 24 jam",
    pkg.features.backtestAdvanced && "Backtest lanjutan dan walk-forward",
    pkg.features.analyticsAdvanced && "Analitik lanjutan",
    pkg.features.exportAdvanced && "Ekspor JSON / rentang panjang",
    pkg.features.webPush && "Web Push",
  ].filter(Boolean) as string[] : [];
  const tierModal = showTier ? (
    <div className="asset-modal-backdrop" role="presentation" onClick={() => setShowTier(false)}>
      <div className="asset-modal tier-modal subscription-modal" role="dialog" aria-modal="true" aria-label="Detail paket" onClick={(e) => e.stopPropagation()}>
        <div className="section-head">
          <div>
            <h2 className="card-title">Paket langganan</h2>
            <p className="muted small subscription-modal-sub">Kuota Testnet dan Live terpisah. {premiumPkg?.name ?? "Premium"} dibayar manual via QRIS/transfer bank, diverifikasi pemilik platform.</p>
          </div>
          <button type="button" className="icon-btn" aria-label="Tutup" onClick={() => setShowTier(false)}><span aria-hidden>×</span></button>
        </div>
        {entitlement && <QuotaSplit entitlement={entitlement} />}
        <div className="subscription-options">
          <section className={`subscription-option${tierKey === "gratis" ? " is-active" : ""}`} aria-label={`Paket ${gratisPkg?.name ?? "Gratis"}`}>
            <div className="subscription-option-head">
              <span className="subscription-option-icon" aria-hidden><RobotIcon /></span>
              <div>
                <h3>{gratisPkg?.name ?? "Gratis"}</h3>
                <p>{gratisPkg?.description ?? "Untuk mulai menjalankan bot Testnet."}</p>
              </div>
              {tierKey === "gratis" && <span className="subscription-active-badge"><CheckIcon /> Aktif</span>}
            </div>
            <ul className="subscription-features">
              <li><CheckIcon /> Maksimal {gratisPkg?.testnetQuota ?? 5} bot Testnet{gratisPkg && gratisPkg.liveQuota > 0 ? ` + ${gratisPkg.liveQuota} bot Live` : ""}{testnetQuota && tierKey === "gratis" ? ` (${quotaText(testnetQuota)})` : ""}</li>
              <li><CheckIcon /> Fitur dasar: backtest sampai 500 candle</li>
              <li><CheckIcon /> Analitik dasar 7 hari</li>
              <li><CheckIcon /> Ekspor transaksi CSV</li>
              <li><CheckIcon /> Notifikasi in-app</li>
              {featureLines(gratisPkg).map((line) => <li key={line}><CheckIcon /> {line}</li>)}
            </ul>
          </section>
          <section className="subscription-option subscription-option-trial" aria-label={trialPkg?.name ?? "Trial Live"}>
            <div className="subscription-option-head">
              <span className="subscription-option-icon" aria-hidden><LockIcon /></span>
              <div>
                <h3>{trialPkg?.name ?? "Trial Live"}</h3>
                <p>{trialPkg?.description ?? "1 bot Live selama 3 hari, sekali per akun."}</p>
              </div>
              {trial && <span className="subscription-active-badge">{trialStatusLabel(trial)}</span>}
            </div>
            <ul className="subscription-features">
              <li><CheckIcon /> Kuota {trialPkg?.liveQuota ?? trial?.liveQuota ?? 1} bot Live selama {trialPkg?.durationDays ?? trial?.durationDays ?? 3} hari masa trial</li>
              {featureLines(trialPkg).map((line) => <li key={line}><CheckIcon /> {line}</li>)}
              <li><CheckIcon /> Setelah habis, bot berhenti membuka transaksi baru; posisi lama tidak dipaksa tutup dan tetap dikawal TP/SL atau ditutup manual</li>
            </ul>
            {trial ? (
              <div className="trial-detail">
                {(trial.startedAt || trial.expiresAt) && (
                  <p className="muted small">
                    {trial.startedAt && <>Mulai {fmtEntitlementDate(trial.startedAt)}. </>}
                    {trial.expiresAt && <>Berakhir {fmtEntitlementDate(trial.expiresAt)}.</>}
                  </p>
                )}
                {(trial.resetAt || trial.resetCount > 0) && (
                  <p className="muted small">
                    Reset trial: {trial.resetCount}×{trial.resetAt ? ` · terakhir ${fmtEntitlementDate(trial.resetAt)}` : ""}
                  </p>
                )}
                {trial.requirements.length > 0 && (
                  <>
                    <p className="trial-requirements-title">Syarat aktivasi</p>
                    <ul className="trial-requirements">
                      {trial.requirements.map((req) => (
                        <li key={req.key}>
                          <RequirementIcon status={req.status} />
                          <span>{req.label}</span>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </div>
            ) : (
              <p className="muted small trial-detail">Status trial belum terbaca dari server.</p>
            )}
            <p id={trialReasonId} className="locked-reason small">
              <LockIcon className="inline-icon" /> {trialLockReason}
            </p>
            <button
              type="button"
              className="btn btn-ghost btn-block"
              disabled={trialBusy || !(trial?.buttonAvailable ?? (trialPkg?.active && trial?.status === "available"))}
              aria-busy={trialBusy}
              aria-describedby={trialReasonId}
              onClick={() => void activateTrial()}
            >
              {trialBusy ? "Memeriksa…" : <>Aktifkan paket trial</>}
            </button>
          </section>
          <section className={`subscription-option subscription-option-premium${tierKey === "premium" ? " is-active" : ""}`} aria-label={`Paket ${premiumPkg?.name ?? "Premium"}`}>
            <div className="subscription-option-head">
              <span className="subscription-option-icon" aria-hidden><CrownIcon /></span>
              <div>
                <h3>{premiumPkg?.name ?? "Premium"}</h3>
                <p>{premiumPkg?.description ?? "Bayar manual QRIS/transfer bank, aktif setelah diverifikasi."}</p>
              </div>
              {tierKey === "premium" && <span className="subscription-active-badge"><CheckIcon /> Aktif</span>}
            </div>
            <ul className="subscription-features">
              <li><CheckIcon /> Maksimal {premiumPkg?.liveQuota ?? 20} bot Live + {premiumPkg?.testnetQuota ?? 5} bot Testnet</li>
              {entitlement && tierKey === "premium" && (
                <li><CheckIcon /> Testnet {quotaText(entitlement.quotas.testnet)} · Live {quotaText(entitlement.quotas.live)}</li>
              )}
              {premiumPkg
                ? featureLines(premiumPkg).map((line) => <li key={line}><CheckIcon /> {line}</li>)
                : <>
                    <li><CheckIcon /> Worker 24 jam</li>
                    <li><CheckIcon /> Backtest lanjutan dan walk-forward</li>
                    <li><CheckIcon /> Analitik lanjutan</li>
                    <li><CheckIcon /> Ekspor JSON dan Web Push</li>
                  </>}
            </ul>
            <p className="locked-reason small">
              <LockIcon className="inline-icon" /> Live global tetap terkunci walau {premiumPkg?.name ?? "Premium"}. {liveLockedReason}
            </p>
          </section>
        </div>
        <PaymentCheckout
          onNotice={setNotice}
          onError={setActionError}
          onChanged={() => void reload({ silent: true })}
        />
        <button type="button" className="btn btn-primary btn-block" onClick={() => setShowTier(false)}>Mengerti</button>
      </div>
    </div>
  ) : null;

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
      className="form password-change-form"
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault();
        void changePassword();
      }}
    >
      <label className="field password-current-field">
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

  if (showTutorial) {
    return (
      <TutorialPage
        accountKey={accountName}
        persistProgress={authRequired && accountName !== "akun"}
        onBack={() => {
          setShowTutorial(false);
          window.requestAnimationFrame(() => document.getElementById("profile-help-row")?.focus());
        }}
      />
    );
  }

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
          <section className="profile-settings-section profile-identity-section" aria-labelledby="profile-identity-title">
            <h2 id="profile-identity-title" className="card-title">Identitas user</h2>
            <form className="form profile-identity-form" onSubmit={(e) => { e.preventDefault(); void saveIdentity(); }}>
              <div className="profile-settings-photo">
                <button type="button" className="avatar avatar-button profile-settings-avatar" aria-label="Ganti foto profil" disabled={avatarBusy} onClick={() => avatarInputRef.current?.click()}>
                  {data.settings.avatarDataUrl ? <img className="avatar-img" src={data.settings.avatarDataUrl} alt="Foto profil" /> : <ProfileIcon />}
                </button>
                <button type="button" className="profile-edit-text" disabled={avatarBusy} onClick={() => avatarInputRef.current?.click()}>{avatarBusy ? "…" : "edit"}</button>
                {avatarFileInput}
              </div>
              <label className="field profile-username-field">
                <span>Username</span>
                <input value={data.username ?? data.name} disabled aria-disabled="true" autoComplete="username" />
                <small>Identitas login, tidak diubah di sini.</small>
              </label>
              <label className="field profile-name-field">
                <span>Nama</span>
                <input value={identityName ?? data.name} maxLength={60} autoComplete="name" onChange={(e) => setIdentityName(e.target.value)} />
              </label>
              <button
                type="button"
                className={`profile-package-card${tierKey === "premium" ? " is-premium" : ""}`}
                aria-haspopup="dialog"
                aria-label={`Paket langganan ${tierLabel}. Lihat opsi langganan`}
                onClick={() => setShowTier(true)}
              >
                <span className="profile-package-icon" aria-hidden>{tierKey === "premium" ? <CrownIcon /> : <RobotIcon />}</span>
                <span className="profile-package-main">
                  <span className="profile-package-label">Paket langganan</span>
                  <strong className="profile-package-name">{tierLabel}</strong>
                  <span className="profile-package-detail">
                    {entitlement
                      ? `Testnet ${quotaText(entitlement.quotas.testnet)} · Live ${quotaText(entitlement.quotas.live)}`
                      : data.tierInfo
                        ? `${data.tierInfo.usedBots}/${data.tierInfo.maxBots} bot terpakai · sisa ${data.tierInfo.remainingBots}`
                        : "Lihat kapasitas bot paketmu"}
                  </span>
                  {entitlement && (
                    <span className="profile-package-detail">
                      {trialStatusLabel(entitlement.trial)}
                      {entitlement.tier.expiresAt ? ` · Premium s.d. ${fmtEntitlementDate(entitlement.tier.expiresAt)}` : ""}
                      {entitlement.live.globalLocked ? " · Live global terkunci" : ""}
                    </span>
                  )}
                  {(entitlement || data.tierInfo) && (
                    <span className="profile-package-progress" aria-hidden>
                      <span style={{ width: `${tierUsagePct}%` }} />
                    </span>
                  )}
                </span>
                <span className="profile-package-action">Lihat opsi <ChevronRightIcon /></span>
              </button>
              <button type="submit" className="btn btn-primary btn-block" disabled={identityBusy || !(identityName ?? data.name).trim() || (identityName ?? data.name).trim() === data.name}>
                {identityBusy ? "Menyimpan…" : "Simpan identitas"}
              </button>
            </form>
          </section>
          <section className="profile-settings-section" aria-label="Keamanan akun">
            {securityPanel}
            {authRequired && (
              <AccountSecurity username={data.username ?? data.name} onDeleted={onLogout} onNotice={setNotice} />
            )}
          </section>
        </section>
        {tierModal}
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
            <button type="button" className="tier-pill tier-pill-button" aria-haspopup="dialog" onClick={() => setShowTier(true)}><CrownIcon className="inline-icon" /> {tierLabel}</button>
          </div>
          <p className="profile-balance-label">{label.equity}</p>
          <p className={`profile-balance ${balanceToneClass(data.balanceIdr)}`}>{rp(data.balanceIdr)}</p>
          <p className={`profile-exchange-status ${data.exchangeConnected ? "pos small" : "muted small"}`}>
            <StatusDotIcon className="inline-icon status-dot-icon" /> {data.exchangeConnected ? "API Exchange Terhubung" : "API Exchange Belum Terhubung"}
            {" · "}Mode {label.modeName}{isLive ? " (terkunci)" : ""}
          </p>
          {entitlement && <QuotaSplit entitlement={entitlement} compact />}
        </div>
      </section>


      {tierModal}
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
                ? "Binance Live belum terhubung • eksekusi uang asli terkunci."
                : data.exchangeConnected
                  ? "Terhubung ke Binance Testnet • saldo testnet tampil di Dashboard."
                  : "Belum terhubung • bot berjalan paper/simulasi."}
            </p>
            <div className="exchange-apikey">
            <h2 className="card-title">{label.apiKey}</h2>
            <p className="muted small">
              {isLive
                ? "Belum ada API key Live yang aktif. Eksekusi uang asli terkunci."
                : credStatus?.configured
                ? `Key tersimpan ${credStatus.source === "settings" ? "dari pengaturan" : "dari env server"}${
                    credStatus.apiKeyLast4 ? ` • berakhiran …${credStatus.apiKeyLast4}` : ""
                  }. Secret tidak ditampilkan lagi.`
                : "Belum ada key testnet — bot berjalan paper."}
            </p>
            <p className="muted small">
              {isLive
                ? "Isi key Live masih terkunci. Nanti hanya key trade-only tanpa withdrawal."
                : "Gunakan hanya key testnet dari testnet.binance.vision — jangan key Live. Key tersimpan terenkripsi di server, bukan di browser."}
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
              <div className="exchange-key-actions">
                <button
                  type="button"
                  className="btn btn-danger-ghost exchange-key-delete"
                  aria-label="Hapus key"
                  disabled={credBusy || credStatus?.source !== "settings"}
                  onClick={deleteCredentials}
                >
                  <TrashIcon />
                </button>
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={credBusy || !credStatus?.configured}
                  onClick={() => void testCredentials()}
                >
                  Tes koneksi
                </button>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={isLive || credBusy || !apiKeyInput.trim() || !secretInput.trim()}
                >
                  {isLive ? "Key terkunci" : "Simpan key"}
                </button>
              </div>
            </form>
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
          "language",
          <GlobeIcon />,
          "Bahasa",
          <p className="muted small">
            Bahasa aplikasi saat ini: <strong>Indonesia</strong>. Pilihan bahasa
            lain belum tersedia.
          </p>,
        )}
        <button
          id="profile-help-row"
          type="button"
          className="menu-row"
          onClick={() => {
            setShowProfileSettings(false);
            setShowTutorial(true);
            window.scrollTo({ top: 0, left: 0, behavior: "auto" });
          }}
        >
          <span className="menu-icon" aria-hidden><HelpIcon /></span>
          <span className="menu-label">Bantuan</span>
          <span className="menu-chevron" aria-hidden><ChevronRightIcon /></span>
        </button>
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
          confirmAction === "deleteKey"
            ? "Hapus key testnet?"
            : "Keluar dari Tuyul Trader?"
        }
        message={
          confirmAction === "deleteKey"
            ? "Bot kembali paper, kecuali ada key di env server."
            : "Kamu akan keluar dari akun ini di perangkat ini."
        }
        confirmLabel={confirmAction === "deleteKey" ? "Hapus key" : "Keluar"}
        danger={confirmAction !== "logout"}
        busy={busy || credBusy || authBusy}
        onCancel={() => setConfirmAction(null)}
        onConfirm={() => {
          const action = confirmAction;
          setConfirmAction(null);
          if (action === "deleteKey") void performDeleteCredentials();
          else if (action === "logout") void performLogout();
        }}
      />
    </div>
  );
}
