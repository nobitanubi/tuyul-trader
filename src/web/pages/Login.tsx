import { useId, useRef, useState } from "react";
import { api, ApiError } from "../api";
import { CheckIcon, RobotIcon, ShieldIcon } from "../components/icons";
import { CustomCheckbox, PasswordField } from "../components/controls";
import { LegalText } from "../components/Legal";

type Mode = "login" | "register" | "reset";
type AuthTab = "login" | "register";

const AUTH_TABS: Array<{ id: AuthTab; label: string }> = [
  { id: "login", label: "Masuk" },
  { id: "register", label: "Daftar" },
];

export default function Login({ onSuccess }: { onSuccess: () => void }) {
  const [mode, setMode] = useState<Mode>("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [acceptTerms, setAcceptTerms] = useState(false);
  const [showLegal, setShowLegal] = useState(false);
  const [totpCode, setTotpCode] = useState("");
  const [needsTotp, setNeedsTotp] = useState(false);
  const [recoveryCode, setRecoveryCode] = useState("");
  const [newRecoveryCodes, setNewRecoveryCodes] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const baseId = useId().replace(/:/g, "");
  const panelId = `${baseId}-auth-panel`;
  const usernameHintId = `${baseId}-username-hint`;
  const activeTab: AuthTab = mode === "register" ? "register" : "login";

  function switchMode(next: Mode) {
    setMode(next);
    setError(null);
    setNotice(null);
    setPassword("");
    setConfirmPassword("");
    setTotpCode("");
    setNeedsTotp(false);
    setRecoveryCode("");
  }

  function selectTab(next: AuthTab, focus = false) {
    if (busy) return;
    if (next !== activeTab || mode === "reset") switchMode(next);
    if (focus) {
      const index = AUTH_TABS.findIndex((tab) => tab.id === next);
      tabRefs.current[index]?.focus();
    }
  }

  function onTabKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    const currentIndex = AUTH_TABS.findIndex((tab) => tab.id === activeTab);
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % AUTH_TABS.length;
    else if (event.key === "ArrowLeft") {
      nextIndex = (currentIndex - 1 + AUTH_TABS.length) % AUTH_TABS.length;
    } else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = AUTH_TABS.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    selectTab(AUTH_TABS[nextIndex].id, true);
  }

  async function submit() {
    setError(null);
    setNotice(null);
    if (mode === "register" && password !== confirmPassword) {
      setError("Kata sandi dan konfirmasinya tidak sama.");
      return;
    }
    setBusy(true);
    try {
      if (mode === "reset") {
        await api.post("/api/auth/reset-password", {
          username: username.trim(),
          recoveryCode: recoveryCode.trim(),
          newPassword: password,
        });
        switchMode("login");
        setNotice(
          "Kata sandi berhasil direset. Semua sesi lama dicabut dan 2FA dimatikan. Masuk dengan kata sandi baru, lalu buat kode pemulihan baru di Profil.",
        );
        return;
      }
      const path = mode === "register" ? "/api/auth/register" : "/api/auth/login";
      const res = await api.post<{ recoveryCodes?: string[] }>(path, {
        username: username.trim(),
        password,
        ...(mode === "register" ? { confirmPassword, acceptTerms } : {}),
        ...(mode === "login" && totpCode ? { totpCode: totpCode.trim() } : {}),
      });
      setPassword("");
      setConfirmPassword("");
      setTotpCode("");
      if (mode === "register" && res.recoveryCodes?.length) {
        // Tampilkan sekali sebelum masuk aplikasi.
        setNewRecoveryCodes(res.recoveryCodes);
        return;
      }
      onSuccess();
    } catch (e) {
      if (e instanceof ApiError && e.data?.requiresTotp) {
        setNeedsTotp(true);
      }
      setError(
        e instanceof Error
          ? e.message
          : mode === "register"
            ? "Daftar gagal. Coba lagi."
            : mode === "reset"
              ? "Reset gagal. Coba lagi."
              : "Login gagal. Coba lagi.",
      );
    } finally {
      setBusy(false);
    }
  }

  const canSubmit =
    !busy &&
    username.trim().length >= 3 &&
    (mode === "login"
      ? password.length >= 1 && (!needsTotp || totpCode.trim().length >= 6)
      : password.length >= 8 &&
        (mode === "reset"
          ? recoveryCode.trim().length >= 16
          : confirmPassword.length >= 8 && acceptTerms));

  const brand = (
    <div className="login-brand">
      <span className="brand-mark login-mark" aria-hidden>
        <RobotIcon />
      </span>
      <div>
        <h1 className="login-title">Tuyul Trader</h1>
        <p className="login-tagline">Bot trading Testnet, rapi dan aman.</p>
      </div>
    </div>
  );

  if (newRecoveryCodes) {
    return (
      <div className="login-wrap">
        <div className="login-shell">
          {brand}
          <section className="card form login-card login-recovery-card" aria-labelledby={`${baseId}-recovery-title`}>
            <div className="login-panel-head">
              <span className="login-eyebrow">Satu langkah lagi</span>
              <h2 id={`${baseId}-recovery-title`} className="card-title">Simpan kode pemulihanmu</h2>
              <p className="muted small">
                Akun ini tidak memakai email. Bila lupa kata sandi, satu kode di bawah
                (sekali pakai) adalah satu-satunya jalan reset. Kode hanya ditampilkan
                sekali ini — simpan di tempat aman, jangan dibagikan.
              </p>
            </div>
            <div className="recovery-codes">
              <ul>
                {newRecoveryCodes.map((code) => (
                  <li key={code}><code>{code}</code></li>
                ))}
              </ul>
            </div>
            <button
              type="button"
              className="btn btn-primary btn-block login-submit"
              onClick={() => {
                setNewRecoveryCodes(null);
                onSuccess();
              }}
            >
              Sudah saya simpan, masuk aplikasi
            </button>
          </section>
        </div>
      </div>
    );
  }

  return (
    <div className="login-wrap">
      <div className="login-shell">
        {brand}

        <section className="card login-card">
          <div
            className="login-tabs"
            role="tablist"
            aria-label="Masuk atau daftar"
            data-active={activeTab}
            onKeyDown={onTabKeyDown}
          >
            <span className="login-tab-indicator" aria-hidden />
            {AUTH_TABS.map((tab, index) => {
              const selected = tab.id === activeTab;
              return (
                <button
                  key={tab.id}
                  ref={(node) => {
                    tabRefs.current[index] = node;
                  }}
                  id={`${baseId}-${tab.id}-tab`}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  aria-controls={panelId}
                  tabIndex={selected ? 0 : -1}
                  disabled={busy}
                  className={`login-tab${selected ? " is-selected" : ""}`}
                  onClick={() => selectTab(tab.id)}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          <form
            id={panelId}
            className="form login-form"
            role="tabpanel"
            aria-labelledby={`${baseId}-${activeTab}-tab`}
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <div className="login-panel-head">
              <h2 className="card-title">
                {mode === "login"
                  ? "Selamat datang kembali"
                  : mode === "register"
                    ? "Buat akun Tuyul"
                    : "Reset kata sandi"}
              </h2>
              <p className="muted small">
                {mode === "login"
                  ? "Masuk dengan username dan kata sandi kamu."
                  : mode === "register"
                    ? "Saldo paper bersih dan data terpisah untuk akunmu."
                    : "Pakai satu kode pemulihan sekali pakai untuk membuat kata sandi baru."}
              </p>
            </div>

            {mode === "register" && (
              <ul className="login-benefits" aria-label="Keuntungan akun Gratis">
                <li><CheckIcon /> 5 bot Testnet</li>
                <li><CheckIcon /> Saldo paper bersih</li>
                <li><CheckIcon /> Data per akun</li>
              </ul>
            )}

            <label className="field">
              <span>Username</span>
              <input
                type="text"
                autoComplete="username"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                autoFocus
                disabled={busy}
                aria-describedby={mode === "register" ? usernameHintId : undefined}
                placeholder="Username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
              />
              {mode === "register" && (
                <small id={usernameHintId} className="login-field-hint">
                  3–30 karakter: huruf kecil, angka, titik, strip, atau garis bawah.
                </small>
              )}
            </label>

            {mode === "reset" && (
              <label className="field">
                <span>Kode pemulihan</span>
                <input
                  type="text"
                  autoComplete="off"
                  autoCapitalize="characters"
                  autoCorrect="off"
                  spellCheck={false}
                  disabled={busy}
                  placeholder="XXXX-XXXX-XXXX-XXXX"
                  value={recoveryCode}
                  onChange={(e) => setRecoveryCode(e.target.value)}
                />
              </label>
            )}

            <label className="field">
              <span>{mode === "reset" ? "Kata sandi baru" : "Kata sandi"}</span>
              <PasswordField
                ariaLabel={mode === "reset" ? "Kata sandi baru" : "Kata sandi"}
                autoComplete={mode === "login" ? "current-password" : "new-password"}
                placeholder={mode === "login" ? "Kata sandi" : "Minimal 8 karakter"}
                disabled={busy}
                value={password}
                onChange={setPassword}
              />
            </label>

            {mode === "register" && (
              <label className="field">
                <span>Konfirmasi kata sandi</span>
                <PasswordField
                  ariaLabel="Konfirmasi kata sandi"
                  autoComplete="new-password"
                  placeholder="Ulangi kata sandi"
                  disabled={busy}
                  value={confirmPassword}
                  onChange={setConfirmPassword}
                />
                {confirmPassword && password !== confirmPassword && (
                  <small className="login-field-hint is-error">Konfirmasi belum sama dengan kata sandi.</small>
                )}
              </label>
            )}

            {mode === "login" && needsTotp && (
              <label className="field">
                <span>Kode 2FA / kode pemulihan</span>
                <input
                  type="text"
                  autoComplete="one-time-code"
                  autoCapitalize="characters"
                  autoCorrect="off"
                  spellCheck={false}
                  autoFocus
                  disabled={busy}
                  placeholder="6 digit kode authenticator"
                  value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value)}
                />
              </label>
            )}

            {mode === "register" && (
              <>
                <label className="consent-check">
                  <CustomCheckbox
                    ariaLabel="Setuju Syarat, Privasi, dan disclaimer risiko"
                    checked={acceptTerms}
                    disabled={busy}
                    onChange={setAcceptTerms}
                  />
                  <span>
                    Saya setuju Syarat penggunaan, Kebijakan Privasi, dan paham
                    disclaimer risiko (paper/testnet, bukan janji profit).
                  </span>
                </label>
                <button
                  type="button"
                  className="btn btn-ghost login-legal-toggle"
                  aria-expanded={showLegal}
                  disabled={busy}
                  onClick={() => setShowLegal((v) => !v)}
                >
                  {showLegal ? "Sembunyikan Syarat & Privasi" : "Baca Syarat, Privasi & Disclaimer"}
                </button>
                {showLegal && <LegalText />}
              </>
            )}

            {notice && (
              <p className="notice ok" role="status">{notice}</p>
            )}
            {error && (
              <p className="notice err" role="alert">
                {error}
              </p>
            )}

            <button
              type="submit"
              className="btn btn-primary btn-block login-submit"
              disabled={!canSubmit}
              aria-busy={busy}
            >
              {busy && <span className="login-spinner" aria-hidden />}
              {busy
                ? "Memeriksa…"
                : mode === "register"
                  ? "Daftar & Masuk"
                  : mode === "reset"
                    ? "Reset kata sandi"
                    : needsTotp
                      ? "Verifikasi & Masuk"
                      : "Masuk"}
            </button>

            {mode === "login" && (
              <button
                type="button"
                className="login-text-action"
                disabled={busy}
                onClick={() => switchMode("reset")}
              >
                Lupa kata sandi? Pakai kode pemulihan
              </button>
            )}
            {mode === "reset" && (
              <button
                type="button"
                className="login-text-action"
                disabled={busy}
                onClick={() => switchMode("login")}
              >
                Kembali ke Masuk
              </button>
            )}
          </form>
        </section>

        <p className="login-trust">
          <ShieldIcon />
          <span>Sesi aman · 2FA didukung · Live tetap terkunci</span>
        </p>
      </div>
    </div>
  );
}
