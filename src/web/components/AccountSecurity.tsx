import { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import type { NotificationKind, NotificationsData } from "../types";
import { PasswordField } from "./controls";
import { QrCode } from "./QrCode";
import { Toggle } from "./ui";
import { featureReason, useProfileEntitlement } from "./entitlement";
import { LockIcon } from "./icons";

interface SecurityData {
  totp: { enabled: boolean; enabledAt: string | null };
  recoveryCodesRemaining: number;
  sessions: {
    id: string;
    current: boolean;
    userAgent: string | null;
    createdAt: string;
    lastSeenAt: string | null;
    expiresAt: string;
  }[];
  loginHistory: { id: number; event: string; userAgent: string | null; createdAt: string }[];
}

const EVENT_LABEL: Record<string, string> = {
  login: "Login berhasil",
  login_failed: "Login gagal",
  register: "Akun dibuat",
  password_change: "Kata sandi diganti",
  password_reset_recovery: "Reset kata sandi (kode pemulihan)",
  totp_enabled: "2FA diaktifkan",
  totp_disabled: "2FA dimatikan",
};

const fmtDate = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString("id-ID") : "—";

/** Panel keamanan akun: kode pemulihan, 2FA TOTP, sesi, riwayat, ekspor, hapus akun. */
export function AccountSecurity({
  username,
  onDeleted,
  onNotice,
}: {
  username: string;
  onDeleted: () => void;
  onNotice: (message: string) => void;
}) {
  const [data, setData] = useState<SecurityData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [password, setPassword] = useState("");
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [totpSetup, setTotpSetup] = useState<{ secret: string; otpauthUri: string } | null>(null);
  const [totpCode, setTotpCode] = useState("");
  const [showManualKey, setShowManualKey] = useState(false);
  const [confirmUsername, setConfirmUsername] = useState("");

  const load = useCallback(async () => {
    try {
      setData(await api.get<SecurityData>("/api/auth/security"));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Gagal memuat data keamanan.");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function run(action: () => Promise<string>) {
    setBusy(true);
    setError(null);
    try {
      onNotice(await action());
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Aksi gagal. Coba lagi.");
    } finally {
      setBusy(false);
    }
  }

  if (!data) return <p className="muted small">{error ?? "Memuat keamanan akun…"}</p>;

  return (
    <div className="account-security">
      {error && <p className="notice err" role="alert">{error}</p>}

      <h3>Kode pemulihan</h3>
      <p className="muted small">
        Kode pemulihan setara kunci akun: pemegangnya bisa mereset kata sandi dan mematikan 2FA, dan tidak ada pemberitahuan lewat email. Tanpa email, kode pemulihan adalah satu-satunya jalan reset kata sandi bila
        lupa. Sisa kode aktif: <strong>{data.recoveryCodesRemaining}</strong>. Membuat
        ulang menghanguskan kode lama; kode baru hanya ditampilkan sekali.
      </p>
      {recoveryCodes && (
        <div className="recovery-codes" role="status">
          <p><strong>Simpan kode ini sekarang</strong> (tidak akan ditampilkan lagi):</p>
          <ul>
            {recoveryCodes.map((code) => (
              <li key={code}><code>{code}</code></li>
            ))}
          </ul>
          <button type="button" className="btn btn-ghost" onClick={() => setRecoveryCodes(null)}>
            Sudah saya simpan
          </button>
        </div>
      )}

      <h3>2FA (TOTP)</h3>
      <p className="muted small">
        {data.totp.enabled
          ? `Aktif sejak ${fmtDate(data.totp.enabledAt)}. Login butuh kode 6 digit aplikasi authenticator (atau satu kode pemulihan).`
          : "Belum aktif. Aktifkan agar login butuh kode dari aplikasi authenticator selain kata sandi."}
      </p>
      {totpSetup && (
        <div className="recovery-codes totp-setup">
          <p className="small">
            Scan QR code ini dengan aplikasi authenticator (Google
            Authenticator/Authy), lalu masukkan kode 6 digit yang muncul:
          </p>
          <div className="totp-qr-wrap">
            <QrCode
              value={totpSetup.otpauthUri}
              label="QR code aktivasi 2FA Tuyul Trader"
            />
          </div>
          <button
            type="button"
            className="totp-manual-toggle"
            aria-expanded={showManualKey}
            onClick={() => setShowManualKey((shown) => !shown)}
          >
            {showManualKey ? "Sembunyikan kunci manual" : "Tidak bisa scan? Pakai kunci manual"}
          </button>
          {showManualKey && (
            <p className="totp-manual-key">
              <code className="totp-secret">{totpSetup.secret}</code>
            </p>
          )}
        </div>
      )}

      <label className="field">
        <span>Kata sandi (untuk aksi keamanan di bawah)</span>
        <PasswordField
          ariaLabel="Kata sandi untuk aksi keamanan"
          autoComplete="current-password"
          placeholder="Kata sandi kamu"
          value={password}
          onChange={setPassword}
        />
      </label>
      {(totpSetup || data.totp.enabled) && (
        <label className="field">
          <span>Kode 2FA / kode pemulihan</span>
          <input
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            placeholder="6 digit kode authenticator"
            value={totpCode}
            onChange={(e) => setTotpCode(e.target.value)}
          />
        </label>
      )}
      <div className="btn-row">
        <button
          type="button" className="btn btn-ghost" disabled={busy || !password}
          onClick={() => void run(async () => {
            const res = await api.post<{ recoveryCodes: string[] }>(
              "/api/auth/recovery-codes", { password },
            );
            setRecoveryCodes(res.recoveryCodes);
            setPassword("");
            return "Kode pemulihan baru dibuat. Simpan sekarang.";
          })}
        >
          Buat ulang kode pemulihan
        </button>
        {!data.totp.enabled && !totpSetup && (
          <button
            type="button" className="btn btn-ghost" disabled={busy || !password}
            onClick={() => void run(async () => {
              const res = await api.post<{ secret: string; otpauthUri: string }>(
                "/api/auth/totp/setup", { password },
              );
              setTotpSetup(res);
              setShowManualKey(false);
              setPassword("");
              return "QR 2FA dibuat. Scan dengan aplikasi authenticator, lalu masukkan kodenya.";
            })}
          >
            Aktifkan 2FA
          </button>
        )}
        {totpSetup && (
          <button
            type="button" className="btn btn-primary" disabled={busy || totpCode.length < 6}
            onClick={() => void run(async () => {
              await api.post("/api/auth/totp/confirm", { code: totpCode });
              setTotpSetup(null);
              setShowManualKey(false);
              setTotpCode("");
              return "2FA aktif.";
            })}
          >
            Konfirmasi kode 2FA
          </button>
        )}
        {data.totp.enabled && (
          <button
            type="button" className="btn btn-danger-ghost"
            disabled={busy || !password || !totpCode}
            onClick={() => void run(async () => {
              await api.post("/api/auth/totp/disable", { password, code: totpCode });
              setPassword("");
              setTotpCode("");
              return "2FA dimatikan.";
            })}
          >
            Matikan 2FA
          </button>
        )}
      </div>

      <h3>Sesi login</h3>
      <ul className="session-list">
        {data.sessions.map((session) => (
          <li key={session.id}>
            <div>
              <strong>{session.current ? "Perangkat ini" : "Sesi lain"}</strong>
              <span className="muted small block">{session.userAgent ?? "Perangkat tidak dikenal"}</span>
              <span className="muted small block">
                Masuk {fmtDate(session.createdAt)} · terakhir aktif {fmtDate(session.lastSeenAt)}
              </span>
            </div>
            {!session.current && (
              <button
                type="button" className="btn btn-danger-ghost" disabled={busy}
                onClick={() => void run(async () => {
                  await api.delete(`/api/auth/sessions/${session.id}`);
                  return "Sesi dicabut.";
                })}
              >
                Cabut
              </button>
            )}
          </li>
        ))}
      </ul>
      {data.sessions.length > 1 && (
        <button
          type="button" className="btn btn-ghost" disabled={busy}
          onClick={() => void run(async () => {
            await api.post("/api/auth/sessions/revoke-others", {});
            return "Semua sesi lain dicabut.";
          })}
        >
          Cabut semua sesi lain
        </button>
      )}

      <h3>Riwayat login &amp; keamanan</h3>
      {data.loginHistory.length === 0 ? (
        <p className="muted small">Belum ada riwayat tercatat.</p>
      ) : (
        <ul className="session-list">
          {data.loginHistory.slice(0, 15).map((item) => (
            <li key={item.id}>
              <div>
                <strong>{EVENT_LABEL[item.event] ?? item.event}</strong>
                <span className="muted small block">{fmtDate(item.createdAt)}</span>
                {item.userAgent && (
                  <span className="muted small block">{item.userAgent}</span>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}

      <h3>Data pribadi</h3>
      <div className="btn-row">
        <button
          type="button" className="btn btn-ghost" disabled={busy}
          onClick={() => void run(async () => {
            const res = await fetch("/api/account/export", { credentials: "same-origin" });
            if (!res.ok) throw new Error("Ekspor gagal. Coba lagi.");
            const blob = await res.blob();
            const url = URL.createObjectURL(blob);
            const link = document.createElement("a");
            link.href = url;
            link.download = `tuyul-trader-${username}-export.json`;
            link.click();
            URL.revokeObjectURL(url);
            return "Ekspor data diunduh (JSON, tanpa kata sandi/secret).";
          })}
        >
          Ekspor data saya (JSON)
        </button>
      </div>

      <div className="delete-account">
        <h3>Hapus akun</h3>
        <p className="muted small">
          Menghapus akun <strong>{username}</strong> beserta bot, transaksi, pengaturan,
          key testnet, dan notifikasinya secara permanen. Ditolak bila masih ada posisi
          terbuka. Isi kata sandi di atas dan ketik username untuk konfirmasi.
        </p>
        <label className="field">
          <span>Ketik username untuk konfirmasi</span>
          <input
            type="text"
            autoCapitalize="none"
            autoCorrect="off"
            placeholder={username}
            value={confirmUsername}
            onChange={(e) => setConfirmUsername(e.target.value)}
          />
        </label>
        <button
          type="button" className="btn btn-danger" aria-busy={busy}
          disabled={busy || !password || !confirmUsername}
          onClick={() => void run(async () => {
            await api.post("/api/account/delete", { password, confirmUsername });
            onDeleted();
            return "Akun dihapus.";
          })}
        >
          Hapus akun permanen
        </button>
      </div>
    </div>
  );
}

const PREF_LABELS: { key: NotificationKind | "enabled"; label: string }[] = [
  { key: "enabled", label: "Semua notifikasi" },
  { key: "take_profit", label: "Take-profit tersentuh" },
  { key: "stop_loss", label: "Stop-loss tersentuh" },
  { key: "stop", label: "Bot berhenti / stop darurat" },
  { key: "error", label: "Error bot / order gagal" },
  { key: "security", label: "Keamanan akun" },
];

function urlBase64ToUint8Array(base64: string): Uint8Array {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + padding).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

/** Panel preferensi notifikasi per jenis + Web Push perangkat ini. */
export function NotificationSettings() {
  const [data, setData] = useState<NotificationsData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pushFeatureFromData = data?.push.feature ?? data?.push.webPush
    ?? data?.push.entitlement?.features.webPush
    ?? data?.entitlement?.features.webPush;
  // Fallback entitlement profil hanya bila payload notifikasi
  // tidak membawa info fitur Web Push.
  const { entitlement: profileEntitlement, loading: entitlementLoading } =
    useProfileEntitlement(Boolean(data) && !pushFeatureFromData);
  const pushAccess = pushFeatureFromData ?? profileEntitlement?.features.webPush;
  const pushAllowed = Boolean(pushAccess?.allowed);
  const pushLockReason = entitlementLoading && !pushFeatureFromData
    ? "Memeriksa paket akun…"
    : featureReason(pushAccess, "Aktivasi Web Push khusus Premium. Notifikasi in-app dan preferensi di atas tetap bebas.");

  const load = useCallback(async () => {
    try {
      setData(await api.get<NotificationsData>("/api/notifications?limit=1"));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Gagal memuat notifikasi.");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (!data) return <p className="muted small">{error ?? "Memuat notifikasi…"}</p>;

  async function patchPref(key: NotificationKind | "enabled", value: boolean) {
    setBusy(true);
    setError(null);
    try {
      const res = await api.patch<{ preferences: NotificationsData["preferences"] }>(
        "/api/notifications/preferences", { [key]: value },
      );
      setData((prev) => (prev ? { ...prev, preferences: res.preferences } : prev));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Gagal menyimpan preferensi.");
    } finally {
      setBusy(false);
    }
  }

  async function enablePush() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      if (!pushAllowed) {
        throw new Error(pushLockReason);
      }
      if (!data?.push.configured || !data.push.publicKey) {
        throw new Error(data?.push.message ?? "Web Push belum dikonfigurasi di server.");
      }
      if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
        throw new Error("Browser ini tidak mendukung Web Push. Notifikasi in-app tetap berjalan.");
      }
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        throw new Error("Izin notifikasi ditolak browser. Aktifkan dari pengaturan situs bila ingin push.");
      }
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(data.push.publicKey) as BufferSource,
      });
      await api.post("/api/notifications/push/subscribe", subscription.toJSON());
      setNotice("Web Push aktif di perangkat ini.");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Gagal mengaktifkan Web Push.");
    } finally {
      setBusy(false);
    }
  }

  async function disablePush() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.getSubscription();
      if (subscription) {
        await api.post("/api/notifications/push/unsubscribe", {
          endpoint: subscription.endpoint,
        });
        await subscription.unsubscribe();
      }
      setNotice("Web Push dimatikan di perangkat ini.");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Gagal mematikan Web Push.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="account-security">
      {notice && <p className="notice ok" role="status">{notice}</p>}
      {error && <p className="notice err" role="alert">{error}</p>}
      <p className="muted small">
        Notifikasi in-app muncul di lonceng header. Pilih jenis event yang ingin kamu terima:
      </p>
      {PREF_LABELS.map(({ key, label }) => (
        <div key={key} className="pref-row">
          <span>{label}</span>
          <Toggle
            checked={data.preferences[key]}
            disabled={busy}
            label={label}
            onChange={(next) => void patchPref(key, next)}
          />
        </div>
      ))}
      <h3>Web Push perangkat ini</h3>
      <p className="muted small">
        {data.push.configured
          ? `Server siap mengirim push. Perangkat terdaftar: ${data.push.subscriptions}.`
          : `Server belum mengkonfigurasi Web Push. ${data.push.message}`}
      </p>
      {!pushAllowed && (
        <p id="web-push-lock-reason" className="locked-reason small">
          <LockIcon className="inline-icon" /> {pushLockReason}
        </p>
      )}
      <div className="btn-row">
        <button
          type="button" className="btn btn-ghost"
          disabled={busy || !pushAllowed || !data.push.configured}
          aria-disabled={(!pushAllowed || !data.push.configured) || undefined}
          aria-describedby={!pushAllowed ? "web-push-lock-reason" : undefined}
          onClick={() => void enablePush()}
        >
          {!pushAllowed && <LockIcon className="inline-icon" />} Aktifkan push di perangkat ini{!pushAllowed ? " · Premium" : ""}
        </button>
        <button
          type="button" className="btn btn-ghost" disabled={busy}
          onClick={() => void disablePush()}
        >
          Matikan push perangkat ini
        </button>
      </div>
      <p className="muted small">Mematikan push di perangkat ini tetap bisa kapan saja, termasuk untuk paket Gratis.</p>
    </div>
  );
}
