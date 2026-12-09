import { useState } from "react";
import { api } from "../api";

type Mode = "login" | "register";

export default function Login({ onSuccess }: { onSuccess: () => void }) {
  const [mode, setMode] = useState<Mode>("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function switchMode(next: Mode) {
    setMode(next);
    setError(null);
    setPassword("");
    setConfirmPassword("");
  }

  async function submit() {
    setError(null);
    if (mode === "register" && password !== confirmPassword) {
      setError("Kata sandi dan konfirmasinya tidak sama.");
      return;
    }
    setBusy(true);
    try {
      const path = mode === "register" ? "/api/auth/register" : "/api/auth/login";
      await api.post<{ ok: boolean; authenticated: boolean }>(path, {
        username: username.trim(),
        password,
        ...(mode === "register" ? { confirmPassword } : {}),
      });
      setPassword("");
      setConfirmPassword("");
      onSuccess();
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : mode === "register"
            ? "Daftar gagal. Coba lagi."
            : "Login gagal. Coba lagi.",
      );
    } finally {
      setBusy(false);
    }
  }

  const canSubmit =
    !busy &&
    username.trim().length >= 3 &&
    password.length >= (mode === "register" ? 8 : 1) &&
    (mode === "login" || confirmPassword.length >= 8);

  return (
    <div className="login-wrap">
      <div className="login-brand">
        <span className="brand-mark login-mark" aria-hidden>
          <svg viewBox="0 0 64 64"><path d="M14 44 L26 30 L34 37 L50 18" fill="none" stroke="currentColor" strokeWidth="7" strokeLinecap="round" strokeLinejoin="round" /><circle cx="50" cy="18" r="6" fill="#2ee6a8" /></svg>
        </span>
        <h1 className="login-title">Tuyul Trader</h1>
        <p className="muted small">
          {mode === "login"
            ? "Masuk dengan username dan kata sandi kamu."
            : "Buat akun baru — saldo paper bersih, data terpisah per akun."}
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
        <label className="field">
          <span>Kata sandi</span>
          <input
            type="password"
            autoComplete={mode === "register" ? "new-password" : "current-password"}
            placeholder={mode === "register" ? "Minimal 8 karakter" : "Kata sandi"}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        {mode === "register" && (
          <label className="field">
            <span>Konfirmasi kata sandi</span>
            <input
              type="password"
              autoComplete="new-password"
              placeholder="Ulangi kata sandi"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
            />
          </label>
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
              : "Masuk"}
        </button>
        <button
          type="button"
          className="btn btn-block"
          onClick={() => switchMode(mode === "login" ? "register" : "login")}
        >
          {mode === "login" ? "Belum punya akun? Daftar" : "Sudah punya akun? Masuk"}
        </button>
      </form>
    </div>
  );
}
