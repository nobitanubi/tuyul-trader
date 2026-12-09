import { useEffect, useState } from "react";
import { api } from "../api";
import type { ExchangeCredentialStatus, Health, ProfileData } from "../types";
import { rp } from "../format";
import { ErrorBox, Loading, Toggle, useLoad } from "../components/ui";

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
  const health = useLoad<Health>(() => api.get("/api/health"));
  const [killSwitch, setKillSwitch] = useState<boolean | null>(null);
  const [maxRisk, setMaxRisk] = useState("");
  const [maxDrawdown, setMaxDrawdown] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [authBusy, setAuthBusy] = useState(false);
  const [credStatus, setCredStatus] = useState<ExchangeCredentialStatus | null>(null);
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [secretInput, setSecretInput] = useState("");
  const [credBusy, setCredBusy] = useState(false);

  useEffect(() => {
    if (health.data) setKillSwitch(health.data.killSwitch);
  }, [health.data]);

  useEffect(() => {
    if (data) {
      setMaxRisk(String(data.settings.maxRiskPct));
      setMaxDrawdown(String(data.settings.maxDrawdownPct));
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

  async function toggleKillSwitch(next: boolean) {
    if (
      next &&
      !window.confirm(
        "Aktifkan stop darurat? Semua bot berhenti trading sampai kamu mematikannya lagi.",
      )
    )
      return;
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

  async function deleteCredentials() {
    if (
      !window.confirm(
        "Hapus key testnet dari pengaturan? Bot kembali paper (kecuali ada key di env server).",
      )
    )
      return;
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

  async function logout() {
    if (!window.confirm("Keluar dari Tuyul Trader?")) return;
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

  return (
    <div className="page">
      <h1 className="page-title">Profil</h1>

      <section className="card profile-head">
        <div className="avatar" aria-hidden>
          {data.name.slice(0, 1).toUpperCase()}
        </div>
        <div>
          <strong className="profile-name">{data.name}</strong>
          <p>
            <span className="badge badge-purple">{data.tier}</span>{" "}
            <span className="badge badge-green">
              Mode {mode === "paper" ? "Paper" : "Testnet"}
            </span>
          </p>
          <p className="muted small">
            {data.exchangeConnected
              ? "Exchange terhubung (testnet)"
              : "Exchange belum terhubung — trading paper"}
          </p>
        </div>
      </section>

      <section className="card stat">
        <span className="muted small">Saldo</span>
        <strong className="big-number">{rp(data.balanceIdr)}</strong>
        <span className="muted small">
          {mode === "paper"
            ? "Mode paper: uang simulasi, bukan uang asli."
            : "Mode testnet: dana uji Binance Testnet, bukan uang asli."}
        </span>
      </section>

      {notice && <p className="notice ok" role="status">{notice}</p>}
      {actionError && <p className="notice err" role="alert">{actionError}</p>}

      <section className="card">
        <h2>Pengaturan</h2>
        <ul className="menu-list">
          <li>
            <div>
              <strong>Notifikasi</strong>
              <p className="muted small">Kabar transaksi &amp; status bot</p>
            </div>
            <Toggle
              checked={data.settings.notifications}
              disabled={busy}
              label="Notifikasi"
              onChange={(next) => void patchSettings({ notifications: next })}
            />
          </li>
          <li>
            <div>
              <strong>Mode trading</strong>
              <p className="muted small">Diatur server (paper/testnet)</p>
            </div>
            <span className="badge badge-green">{mode}</span>
          </li>
          <li>
            <div>
              <strong>Koneksi exchange</strong>
              <p className="muted small">
                {data.exchangeConnected ? "Terhubung ke testnet" : "Belum terhubung"}
              </p>
            </div>
            <span className={`badge ${data.exchangeConnected ? "badge-green" : "badge-muted"}`}>
              {data.exchangeConnected ? "Terhubung" : "Paper"}
            </span>
          </li>
        </ul>

        <form
          className="form risk-form"
          onSubmit={(e) => {
            e.preventDefault();
            const r = Number(maxRisk);
            const d = Number(maxDrawdown);
            if (!Number.isFinite(r) || r <= 0 || r > 100) {
              setActionError("Batas risiko harus antara 0–100%.");
              return;
            }
            if (!Number.isFinite(d) || d <= 0 || d > 100) {
              setActionError("Batas drawdown harus antara 0–100%.");
              return;
            }
            void patchSettings({ maxRiskPct: r, maxDrawdownPct: d });
          }}
        >
          <label className="field">
            <span>Batas risiko per transaksi (%)</span>
            <input
              type="number"
              inputMode="decimal"
              min={0}
              max={100}
              step="0.1"
              value={maxRisk}
              onChange={(e) => setMaxRisk(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Batas drawdown maksimum (%)</span>
            <input
              type="number"
              inputMode="decimal"
              min={0}
              max={100}
              step="0.1"
              value={maxDrawdown}
              onChange={(e) => setMaxDrawdown(e.target.value)}
            />
          </label>
          <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
            Simpan batas risiko
          </button>
        </form>
      </section>

      <section className="card">
        <h2>API key Binance Testnet</h2>
        <p className="muted small">
          {credStatus?.configured
            ? `Tersimpan (${credStatus.source === "settings" ? "dari pengaturan" : "dari env server"})${
                credStatus.apiKeyLast4 ? ` • key berakhiran …${credStatus.apiKeyLast4}` : ""
              }. Secret tidak pernah ditampilkan lagi.`
            : "Belum ada key testnet — bot jalan mode paper."}
        </p>
        <p className="muted small">
          Hanya key <strong>testnet</strong> (testnet.binance.vision), jangan key
          akun live. Key dikirim ke server dan disimpan terenkripsi;
          tidak disimpan di browser.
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
            <span>API Key (testnet)</span>
            <input
              type="password"
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              placeholder="Tempel API Key testnet"
              value={apiKeyInput}
              onChange={(e) => setApiKeyInput(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Secret Key (testnet)</span>
            <input
              type="password"
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              placeholder="Tempel Secret Key testnet"
              value={secretInput}
              onChange={(e) => setSecretInput(e.target.value)}
            />
          </label>
          <button
            type="submit"
            className="btn btn-primary btn-block"
            disabled={credBusy || !apiKeyInput.trim() || !secretInput.trim()}
          >
            Simpan key testnet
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
            onClick={() => void deleteCredentials()}
          >
            Hapus key
          </button>
        </div>
      </section>

      <section className={`card kill-card ${killSwitch ? "kill-on" : ""}`}>
        <div className="section-head">
          <div>
            <h2>Stop darurat</h2>
            <p className="muted small">
              {killSwitch === null
                ? "Memeriksa status…"
                : killSwitch
                  ? "AKTIF — semua bot berhenti trading."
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
      </section>

      {authRequired && (
        <>
          <section className="card">
            <h2>Ganti kata sandi</h2>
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
                <input
                  type="password"
                  autoComplete="current-password"
                  placeholder="Kata sandi sekarang"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                />
              </label>
              <label className="field">
                <span>Kata sandi baru</span>
                <input
                  type="password"
                  autoComplete="new-password"
                  placeholder="Kata sandi baru"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                />
              </label>
              <label className="field">
                <span>Konfirmasi kata sandi baru</span>
                <input
                  type="password"
                  autoComplete="new-password"
                  placeholder="Ulangi kata sandi baru"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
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
          </section>

          <button
            type="button"
            className="btn btn-danger btn-block"
            disabled={authBusy}
            onClick={() => void logout()}
          >
            Keluar
          </button>
        </>
      )}
    </div>
  );
}
