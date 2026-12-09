import { useState } from "react";
import { api, ApiError } from "../api";
import { RobotIcon } from "../components/icons";
import { CustomCheckbox, PasswordField } from "../components/controls";
import { LegalText } from "../components/Legal";

type Mode = "login" | "register" | "reset";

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

  if (newRecoveryCodes) {
    return (
      <div className="login-wrap">
        <div className="card form login-card">
          <h1 className="card-title">Simpan kode pemulihanmu</h1>
          <p className="muted small">
            Akun ini tidak memakai email. Bila lupa kata sandi, satu kode di bawah
            (sekali pakai) adalah satu-satunya jalan reset. Kode hanya ditampilkan
            sekali ini — simpan di tempat aman, jangan dibagikan.
          </p>
          <div className="recovery-codes">
            <ul>
              {newRecoveryCodes.map((code) => (
                <li key={code}><code>{code}</code></li>
              ))}
            </ul>
          </div>
          <button
            type="button"
            className="btn btn-primary btn-block"
            onClick={() => {
              setNewRecoveryCodes(null);
              onSuccess();
            }}
          >
            Sudah saya simpan, masuk aplikasi
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="login-wrap">
      <div className="login-brand">
        <span className="brand-mark login-mark" aria-hidden>
          <RobotIcon />
        </span>
        <h1 className="login-title">Tuyul Trader</h1>
        <p className="muted small">
          {mode === "login"
            ? "Masuk dengan username dan kata sandi kamu."
            : mode === "register"
              ? "Buat akun baru — saldo paper bersih, data terpisah per akun."
              : "Reset kata sandi dengan satu kode pemulihan (sekali pakai)."}
        </p>
      </div>

      <form
        className="card form login-card"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <label className="field">
          <span>Username</span>
          <input
            type="text"
            autoComplete="username"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            autoFocus
            placeholder="Username"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
          />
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
              value={confirmPassword}
              onChange={setConfirmPassword}
            />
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
                onChange={setAcceptTerms}
              />
              <span>
                Saya setuju Syarat penggunaan, Kebijakan Privasi, dan paham
                disclaimer risiko (paper/testnet, bukan janji profit).
              </span>
            </label>
            <button
              type="button"
              className="btn btn-ghost"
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
          className="btn btn-primary btn-block"
          disabled={!canSubmit}
        >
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
          <>
            <button
              type="button"
              className="btn btn-block"
              onClick={() => switchMode("register")}
            >
              Belum punya akun? Daftar
            </button>
            <button
              type="button"
              className="btn btn-block"
              onClick={() => switchMode("reset")}
            >
              Lupa kata sandi? Pakai kode pemulihan
            </button>
          </>
        )}
        {mode !== "login" && (
          <button
            type="button"
            className="btn btn-block"
            onClick={() => switchMode("login")}
          >
            Sudah punya akun? Masuk
          </button>
        )}
      </form>
    </div>
  );
}
