import { useState } from "react";
import { api } from "../api";

export default function Login({ onSuccess }: { onSuccess: () => void }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      await api.post<{ ok: boolean; authenticated: boolean }>("/api/auth/login", {
        password,
      });
      setPassword("");
      onSuccess();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Login gagal. Coba lagi.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login-wrap">
      <div className="login-brand">
        <span className="brand-mark login-mark" aria-hidden>
          <svg viewBox="0 0 64 64"><path d="M14 44 L26 30 L34 37 L50 18" fill="none" stroke="currentColor" strokeWidth="7" strokeLinecap="round" strokeLinejoin="round" /><circle cx="50" cy="18" r="6" fill="#2ee6a8" /></svg>
        </span>
        <h1 className="login-title">Tuyul Trader</h1>
        <p className="muted small">Masukkan kata sandi untuk masuk.</p>
      </div>

      <form
        className="card form login-card"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <label className="field">
          <span>Kata sandi</span>
          <input
            type="password"
            autoComplete="current-password"
            autoFocus
            placeholder="Kata sandi"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        {error && (
          <p className="notice err" role="alert">
            {error}
          </p>
        )}
        <button
          type="submit"
          className="btn btn-primary btn-block"
          disabled={busy || !password}
        >
          {busy ? "Memeriksa…" : "Masuk"}
        </button>
      </form>
    </div>
  );
}
