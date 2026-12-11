import { useCallback, useEffect, useState } from "react";
import { api, ApiError } from "../api";
import type { AuthMe, ControlOverview, OpsStatus } from "../types";
import { num } from "../format";
import { ErrorBox, Loading, Toast, useLivePolling, useLoad, useToast } from "../components/ui";
import { ChartIcon, ChevronRightIcon, CrownIcon, ListIcon, ProfileIcon, RobotIcon, ShieldIcon, StatusDotIcon } from "../components/icons";
import { ConfirmDialog, PasswordField } from "../components/controls";
import { QrCode } from "../components/QrCode";
import { quotaText, trialStatusLabel } from "../components/entitlement";
import Login from "./Login";
import ControlPayments from "../components/ControlPayments";

function fmtAge(ageMs: number | null): string {
  if (ageMs === null) return "belum pernah";
  if (ageMs < 60_000) return `${Math.max(1, Math.round(ageMs / 1000))} detik lalu`;
  if (ageMs < 3_600_000) return `${Math.round(ageMs / 60_000)} menit lalu`;
  return `${(ageMs / 3_600_000).toFixed(1).replace(".", ",")} jam lalu`;
}

const OPS_STATE_LABEL: Record<OpsStatus["worker"]["state"], string> = {
  alive: "hidup",
  stale: "basi/mati",
  never: "belum pernah jalan",
  stopped: "berhenti",
  standby: "standby",
};

function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString("id-ID", {
    day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit",
  });
}

function auditDetailText(detail: string | Record<string, unknown> | null | undefined): string | null {
  if (!detail) return null;
  if (typeof detail === "string") return detail;
  const parts = Object.entries(detail)
    .filter(([, v]) => ["string", "number", "boolean"].includes(typeof v))
    .map(([k, v]) => `${k}: ${String(v)}`);
  return parts.length ? parts.join(" · ") : null;
}

type CtrlAction = { username: string; kind: "tier" | "resetTrial" | "activateTrial" };

type CtrlPage = "ringkasan" | "pengguna" | "paket" | "pembayaran" | "sistem" | "audit";

const CTRL_PAGES: { key: CtrlPage; label: string; Icon: typeof ChartIcon }[] = [
  { key: "ringkasan", label: "Ringkasan", Icon: ChartIcon },
  { key: "pengguna", label: "Pengguna", Icon: ProfileIcon },
  { key: "paket", label: "Paket", Icon: CrownIcon },
  { key: "pembayaran", label: "Pembayaran", Icon: ListIcon },
  { key: "sistem", label: "Sistem", Icon: StatusDotIcon },
  { key: "audit", label: "Audit & Keamanan", Icon: ShieldIcon },
];

function ctrlPageFromHash(): CtrlPage {
  const match = window.location.hash.match(/^#\/([a-z]+)$/);
  const key = match?.[1] as CtrlPage | undefined;
  return CTRL_PAGES.some((page) => page.key === key) ? (key as CtrlPage) : "ringkasan";
}

function ControlDashboard({ username }: { username: string | null }) {
  const { data, error, loading, reload } = useLoad<ControlOverview>(
    () => api.get("/api/ctrl/overview"),
    [],
  );
  useLivePolling(reload, 15_000);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<CtrlAction | null>(null);
  const [notice, setNotice] = useToast();
  const [actionError, setActionError] = useToast();
  const [page, setPage] = useState<CtrlPage>(() => ctrlPageFromHash());
  const [expandedUsers, setExpandedUsers] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    const onHashChange = () => {
      // Hanya hash rute halaman (#/paket dst) yang mengganti halaman;
      // anchor bagian dalam halaman tidak ikut campur.
      if (/^#\/[a-z]+$/.test(window.location.hash)) setPage(ctrlPageFromHash());
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  if (loading && !data) return <Loading label="Memuat dashboard platform…" />;
  if (error && !data) {
    const denied = error.includes("hanya untuk pemilik") || error.includes("hanya untuk admin");
    return (
      <div className="page">
        <section className="card" role="alert">
          <h1 className="card-title">{denied ? "Akses ditolak" : "Dashboard platform gagal dimuat"}</h1>
          <p className="muted small">
            {denied
              ? "Dashboard platform hanya untuk akun pemilik/admin. Akun ini tidak punya akses kontrol."
              : error}
          </p>
          <div className="btn-row">
            <a className="btn btn-primary" href="/">Kembali ke aplikasi</a>
            {!denied && (
              <button type="button" className="btn btn-ghost" onClick={() => void reload()}>
                Coba lagi
              </button>
            )}
          </div>
        </section>
      </div>
    );
  }
  if (!data) return null;

  const totals = data.totals;
  const gratisCount = totals.gratis ?? data.users.filter((u) => u.tierKey !== "premium").length;
  const trialCount = (status: string) =>
    data.users.filter((u) => u.trial?.status === status).length;
  const botsTestnet = totals.botsTestnet
    ?? data.users.reduce((sum, u) => sum + (u.quotas?.testnet.used ?? 0), 0);
  const botsLive = totals.botsLive
    ?? data.users.reduce((sum, u) => sum + (u.quotas?.live.used ?? 0), 0);
  const liveGlobalEnabled = data.system.liveGlobalEnabled ?? !data.system.liveLocked;

  const runAction = async (action: CtrlAction) => {
    const target = data.users.find((u) => u.username === action.username);
    if (!target) return;
    const key = `${action.username}:${action.kind}`;
    setBusyKey(key);
    setActionError(null);
    setNotice(null);
    try {
      if (action.kind === "tier") {
        const nextTier = target.tierKey === "premium" ? "gratis" : "premium";
        await api.patch(`/api/ctrl/users/${encodeURIComponent(target.username)}/tier`, {
          tier: nextTier,
        });
        setNotice(nextTier === "premium"
          ? `Premium diberikan manual ke ${target.username}.`
          : `Paket ${target.username} diubah manual ke Gratis.`);
      } else if (action.kind === "activateTrial") {
        await api.post(`/api/ctrl/users/${encodeURIComponent(target.username)}/trial/activate`, {});
        setNotice(`Trial ${target.username} sudah aktif.`);
      } else {
        await api.post(`/api/ctrl/users/${encodeURIComponent(target.username)}/trial/reset`, {});
        setNotice(`Trial Live ${target.username} direset.`);
      }
      await reload({ silent: true });
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Aksi dashboard platform gagal.");
    } finally {
      setBusyKey(null);
      setPendingAction(null);
    }
  };

  const pendingUser = pendingAction
    ? data.users.find((u) => u.username === pendingAction.username)
    : undefined;

  const summaryCards: { label: string; value: number }[] = [
    { label: "Pengguna", value: totals.users },
    { label: "Gratis", value: gratisCount },
    { label: "Premium", value: totals.premium },
    { label: "Trial tersedia", value: totals.trialAvailable ?? trialCount("available") },
    { label: "Trial aktif", value: totals.trialActive ?? trialCount("active") },
    { label: "Trial kedaluwarsa", value: totals.trialExpired ?? trialCount("expired") },
    { label: "Bot Testnet", value: botsTestnet },
    { label: "Bot Live", value: botsLive },
    { label: "Bot Aktif", value: totals.activeBots },
  ];

  return (
    <div className="page">
      <header className="ctrl-head">
        <div>
          <p className="muted small">Tuyul Trader · khusus pemilik platform</p>
          <h1 className="page-title-big">Dashboard Platform</h1>
          <p className="muted small">
            Masuk sebagai {username ?? "pemilik"}
            {data.system.mode ? ` · mode ${data.system.mode}` : ""}
            {" · "}Live global {liveGlobalEnabled ? "aktif" : "nonaktif"}
            {data.system.liveLocked ? " · eksekusi Live terkunci" : ""}
          </p>
        </div>
      </header>

      <nav className="ctrl-nav" aria-label="Halaman dashboard kontrol">
        {CTRL_PAGES.map(({ key, label, Icon }) => (
          <a
            key={key}
            href={`#/${key}`}
            className={`ctrl-nav-item${page === key ? " is-active" : ""}`}
            aria-current={page === key ? "page" : undefined}
            onClick={() => setPage(key)}
          >
            <Icon />
            <span>{label}</span>
          </a>
        ))}
      </nav>

      <div className="toast-stack">
        <Toast message={notice} tone="ok" onDismiss={() => setNotice(null)} />
        <Toast message={actionError} tone="err" onDismiss={() => setActionError(null)} />
      </div>

      {page === "ringkasan" && (
      <section className="card" aria-label="Ringkasan platform">
        <h2 className="card-title">Ringkasan Platform</h2>
        <div className="metric-grid ctrl-summary-grid">
          {summaryCards.map((card) => (
            <div key={card.label} className="metric-card"><div>
              <span className="muted small">{card.label}</span>
              <strong className="kpi-value">{num(card.value)}</strong>
            </div></div>
          ))}
        </div>
        <p className="muted small">{data.note}</p>
        <dl className="ctrl-system-grid">
          <div>
            <dt>Live global</dt>
            <dd>{liveGlobalEnabled ? "Aktif" : "Nonaktif"}{data.system.liveLocked ? " · terkunci" : ""}</dd>
          </div>
          <div>
            <dt>Worker 24 jam</dt>
            <dd>{OPS_STATE_LABEL[data.ops.worker.state]} ({fmtAge(data.ops.worker.ageMs)})</dd>
          </div>
          <div>
            <dt>Cron harian</dt>
            <dd>{OPS_STATE_LABEL[data.ops.cron.state]} · terakhir {fmtAge(data.ops.cron.ageMs)}</dd>
          </div>
          <div>
            <dt>Alert operasional</dt>
            <dd>{data.ops.alerts.length === 0 ? "Tidak ada" : `${num(data.ops.alerts.length)} alert — lihat halaman Sistem`}</dd>
          </div>
        </dl>
      </section>
      )}

      {page === "sistem" && (
      <section className="card" aria-label="Status sistem">
        <h2 className="card-title">Status Sistem</h2>
        <dl className="ctrl-system-grid">
          <div>
            <dt>Live global</dt>
            <dd>{liveGlobalEnabled ? "Aktif" : "Nonaktif"}{data.system.liveLocked ? " · terkunci" : ""}</dd>
          </div>
          <div>
            <dt>Worker 24 jam</dt>
            <dd>{OPS_STATE_LABEL[data.ops.worker.state]} ({fmtAge(data.ops.worker.ageMs)})</dd>
          </div>
          <div>
            <dt>Cron harian</dt>
            <dd>{OPS_STATE_LABEL[data.ops.cron.state]} · terakhir {fmtAge(data.ops.cron.ageMs)}</dd>
          </div>
          {data.ops.snapshot && (
            <div>
              <dt>Snapshot data</dt>
              <dd>
                {(data.ops.snapshot.bytes / 1024).toLocaleString("id-ID", { maximumFractionDigits: 0 })} KB
                {" · ambang "}{(data.ops.snapshot.thresholdBytes / 1024).toLocaleString("id-ID", { maximumFractionDigits: 0 })} KB
                {data.ops.snapshot.overThreshold ? " · melewati ambang" : ""}
              </dd>
            </div>
          )}
          <div>
            <dt>Diperiksa</dt>
            <dd>{fmtDateTime(data.system.checkedAt)}</dd>
          </div>
        </dl>
        {data.ops.worker.state !== "alive" && (
          <p className="notice err" role="alert">
            <strong>Worker 24 jam tidak berdenyut terbaru.</strong> Bot hanya
            bergerak saat dashboard dibuka atau cron harian jalan — posisi
            terbuka dan stop-loss (SL) tidak dijaga 24 jam sampai worker
            dipasang/dijalankan lagi.
          </p>
        )}
        {data.ops.alerts.length === 0 ? (
          <p className="notice ok">Tidak ada alert operasional.</p>
        ) : (
          data.ops.alerts.map((alert, i) => (
            <p
              key={`${alert.kind}-${alert.botId ?? i}`}
              className={`notice ${alert.severity === "info" ? "ok" : "err"}`}
              role="alert"
            >
              <strong>{alert.title}.</strong> {alert.message}
            </p>
          ))
        )}
      </section>
      )}

      {page === "paket" && (
        <ControlPayments
          view="paket"
          onNotice={setNotice}
          onError={setActionError}
          onChanged={() => void reload({ silent: true })}
        />
      )}

      {page === "pembayaran" && (
        <ControlPayments
          view="pembayaran"
          onNotice={setNotice}
          onError={setActionError}
          onChanged={() => void reload({ silent: true })}
        />
      )}

      {page === "pengguna" && (
      <section className="card" aria-label="Pengguna">
        <h2 className="card-title">Pengguna</h2>
        <ul className="ctrl-user-list">
          {data.users.map((u) => {
            const tierBusy = busyKey === `${u.username}:tier`;
            const resetBusy = busyKey === `${u.username}:resetTrial`;
            const activateBusy = busyKey === `${u.username}:activateTrial`;
            const anyBusy = tierBusy || resetBusy || activateBusy;
            const expanded = expandedUsers.has(u.username);
            const detailId = `ctrl-user-detail-${u.username.replace(/[^a-z0-9_-]/gi, "-")}`;
            // Satu sumber katalog: overview.packages dari halaman Paket.
            // Fallback entitlement user hanya untuk respons lama.
            const trialPackage = data.packages?.find((pkg) => pkg.key === "trial")
              ?? u.entitlement?.packages?.find((pkg) => pkg.key === "trial");
            const trialPackageActive = trialPackage?.active ?? u.trial?.packageActive ?? false;
            const trialPackageName = trialPackage?.name ?? u.trial?.packageName ?? "Trial Live";
            const trialButtonAvailable = trialPackageActive && u.trial?.status === "available";
            const trialButtonReason = !trialPackageActive
              ? `Paket ${trialPackageName} nonaktif di katalog Paket.`
              : u.trial?.lockReason ?? null;
            return (
              <li key={u.username} className={`ctrl-user-card${expanded ? " is-expanded" : ""}`}>
                <button
                  type="button"
                  className="ctrl-user-toggle"
                  aria-expanded={expanded}
                  aria-controls={detailId}
                  onClick={() => setExpandedUsers((prev) => {
                    const next = new Set(prev);
                    if (next.has(u.username)) next.delete(u.username);
                    else next.add(u.username);
                    return next;
                  })}
                >
                  <span className="ctrl-user-summary">
                    <span className="ctrl-user-head">
                      <span className="pair-name">{u.username}{u.isAdmin ? " · pemilik/admin" : ""}</span>
                      <span className={`badge ${u.tierKey === "premium" ? "badge-purple" : "badge-muted"}`}>
                        {u.tier} ({u.tierKey})
                      </span>
                    </span>
                    <span className="muted small">Terdaftar {fmtDateTime(u.createdAt)}</span>
                  </span>
                  <ChevronRightIcon className="ctrl-user-chevron" />
                </button>
                {expanded && (
                  <div id={detailId} className="ctrl-user-detail">
                    <dl className="ctrl-user-grid">
                      <div>
                        <dt>{trialPackageName}</dt>
                        <dd>
                          {u.trial ? trialStatusLabel(u.trial) : "—"}
                          {` · katalog ${trialPackageActive ? "aktif" : "nonaktif"}`}
                          {u.trial?.expiresAt ? ` · berakhir ${fmtDateTime(u.trial.expiresAt)}` : ""}
                          {u.trial && u.trial.resetCount > 0 ? ` · reset ${num(u.trial.resetCount)}×` : ""}
                        </dd>
                      </div>
                      <div>
                        <dt>Kuota Testnet</dt>
                        <dd>{u.quotas ? quotaText(u.quotas.testnet) : u.botCount !== undefined && u.maxBots !== undefined ? `${num(u.botCount)}/${num(u.maxBots)} bot` : "—"}</dd>
                      </div>
                      <div>
                        <dt>Kuota Live</dt>
                        <dd>{u.quotas ? quotaText(u.quotas.live) : "—"}</dd>
                      </div>
                      <div>
                        <dt>Koneksi exchange</dt>
                        <dd>
                          Testnet {u.testnetConnected ? "terhubung" : "belum"} · Live {u.liveConnected ? "terhubung" : "belum"}
                        </dd>
                      </div>
                    </dl>
                    {trialButtonReason && (
                      <p className="muted small ctrl-trial-reason">{trialButtonReason}</p>
                    )}
                    <div className="btn-row ctrl-user-actions">
                      <button
                        type="button"
                        className="btn btn-ghost"
                        disabled={anyBusy}
                        aria-busy={tierBusy}
                        onClick={() => setPendingAction({ username: u.username, kind: "tier" })}
                      >
                        {tierBusy ? "Mengubah…" : u.tierKey === "premium" ? "Jadikan Gratis" : "Berikan Premium"}
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost"
                        disabled={anyBusy || !trialButtonAvailable}
                        aria-busy={activateBusy}
                        onClick={() => setPendingAction({ username: u.username, kind: "activateTrial" })}
                      >
                        {activateBusy ? "Memeriksa…" : "Periksa kesiapan trial"}
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost"
                        disabled={anyBusy}
                        aria-busy={resetBusy}
                        onClick={() => setPendingAction({ username: u.username, kind: "resetTrial" })}
                      >
                        {resetBusy ? "Mereset…" : "Reset Trial"}
                      </button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </section>
      )}

      {page === "audit" && (
      <>
      <section className="card" aria-label="Keamanan owner">
        <h2 className="card-title">Keamanan Owner</h2>
        <dl className="ctrl-system-grid">
          <div>
            <dt>Akun owner/admin</dt>
            <dd>{username ?? "pemilik"}</dd>
          </div>
          <div>
            <dt>2FA dashboard kontrol</dt>
            <dd>Aktif — data kontrol hanya dimuat setelah 2FA terverifikasi di halaman kontrol ini.</dd>
          </div>
        </dl>
      </section>

      <section className="card" aria-label="Audit dashboard platform">
        <h2 className="card-title">Audit</h2>
        {!data.audit?.length ? (
          <p className="muted small">Belum ada catatan audit.</p>
        ) : (
          <ul className="ctrl-audit-list">
            {data.audit.map((entry) => {
              const detail = auditDetailText(entry.detail);
              return (
                <li key={entry.id}>
                  <div className="ctrl-audit-main">
                    <strong>{entry.action}</strong>
                    <span className="muted small">
                      {entry.actor} → {entry.target} · {fmtDateTime(entry.createdAt)}
                    </span>
                    {detail && <span className="muted small">{detail}</span>}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>
      </>
      )}

      <ConfirmDialog
        open={pendingAction !== null && Boolean(pendingUser)}
        heading={
          pendingAction?.kind === "activateTrial"
            ? "Periksa kesiapan trial?"
            : pendingAction?.kind === "resetTrial"
              ? "Reset Trial Live?"
              : pendingUser?.tierKey === "premium"
              ? "Jadikan Gratis?"
              : "Berikan Premium?"
        }
        message={
          pendingAction?.kind === "activateTrial"
            ? `Kesiapan trial ${pendingAction.username} diperiksa dari katalog Paket. Hitungan hanya dimulai setelah Live global dibuka, API key Live pengguna terverifikasi, dan pengguna menekan aktivasi final sendiri; pemeriksaan ini tidak membakar trial.`
            : pendingAction?.kind === "resetTrial"
              ? `Trial Live ${pendingAction.username} direset manual oleh pemilik platform. Pengguna bisa memakai trial lagi sesuai syarat aktivasi.`
              : pendingUser?.tierKey === "premium"
              ? `Paket ${pendingUser.username} diubah manual dari Premium ke Gratis. Kuota dan fitur lanjutan mengikuti paket Gratis.`
              : `Premium diberikan manual ke ${pendingAction?.username ?? ""} (20 bot Live + 5 bot Testnet dan fitur lanjutan). Eksekusi Live global tetap mengikuti status kunci platform.`
        }
        confirmLabel={
          pendingAction?.kind === "activateTrial"
            ? "Aktifkan paket trial"
            : pendingAction?.kind === "resetTrial"
              ? "Reset Trial"
              : pendingUser?.tierKey === "premium"
              ? "Jadikan Gratis"
              : "Berikan Premium"
        }
        danger={pendingAction?.kind === "resetTrial" || pendingUser?.tierKey === "premium"}
        busy={busyKey !== null}
        onCancel={() => { if (!busyKey) setPendingAction(null); }}
        onConfirm={() => { if (pendingAction) void runAction(pendingAction); }}
      />
    </div>
  );
}

/**
 * Gate 2FA khusus dashboard platform. Owner/admin yang belum aktif
 * 2FA menyelesaikan setup di halaman kontrol ini; data dashboard
 * baru dimuat setelah server mengonfirmasi aktivasi.
 */
function ControlTotpGate({
  username,
  onActivated,
}: {
  username: string | null;
  onActivated: () => void;
}) {
  const [password, setPassword] = useState("");
  const [setup, setSetup] = useState<{ secret: string; otpauthUri: string } | null>(null);
  const [code, setCode] = useState("");
  const [showManualKey, setShowManualKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const startSetup = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.post<{ secret: string; otpauthUri: string }>(
        "/api/ctrl/totp/setup",
        { password },
      );
      setSetup(res);
      setPassword("");
      setCode("");
      setShowManualKey(false);
      setNotice("QR 2FA dibuat. Scan dengan aplikasi authenticator, lalu masukkan kodenya.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "QR 2FA gagal dibuat. Coba lagi.");
    } finally {
      setBusy(false);
    }
  };

  const confirmSetup = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.post("/api/ctrl/totp/confirm", { code: code.trim() });
      setSetup(null);
      setPassword("");
      setCode("");
      setShowManualKey(false);
      onActivated();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Kode 2FA gagal diverifikasi. Coba lagi.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="page">
      <section className="card ctrl-totp-gate" aria-labelledby="ctrl-totp-title">
        <p className="muted small">Tuyul Trader · khusus pemilik platform</p>
        <h1 className="card-title" id="ctrl-totp-title">Aktifkan 2FA Dashboard Kontrol</h1>
        <p className="muted small">
          Masuk sebagai {username ?? "pemilik"}. Dashboard kontrol wajib
          dilindungi 2FA, jadi aktivasi diselesaikan langsung di halaman
          kontrol ini sebelum data platform dimuat.
        </p>

        {error && <p className="notice err" role="alert">{error}</p>}
        {notice && <p className="notice ok" role="status">{notice}</p>}

        {!setup ? (
          <form
            className="ctrl-totp-form"
            onSubmit={(event) => {
              event.preventDefault();
              if (!busy && password) void startSetup();
            }}
          >
            <label className="field">
              <span>Kata sandi pemilik/admin</span>
              <PasswordField
                ariaLabel="Kata sandi pemilik/admin"
                autoComplete="current-password"
                placeholder="Kata sandi kamu"
                value={password}
                onChange={setPassword}
                disabled={busy}
              />
            </label>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={busy || !password}
              aria-busy={busy}
            >
              {busy ? "Membuat QR…" : "Buat QR 2FA"}
            </button>
          </form>
        ) : (
          <form
            className="ctrl-totp-form"
            onSubmit={(event) => {
              event.preventDefault();
              if (!busy && code.trim().length >= 6) void confirmSetup();
            }}
          >
            <div className="recovery-codes totp-setup ctrl-totp-setup">
              <p className="small">
                Scan QR code ini dengan Google Authenticator/Authy, lalu
                masukkan kode 6 digit yang muncul:
              </p>
              <div className="totp-qr-wrap ctrl-totp-qr-wrap">
                <QrCode
                  value={setup.otpauthUri}
                  label="QR code aktivasi 2FA dashboard kontrol Tuyul Trader"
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
                  <code className="totp-secret">{setup.secret}</code>
                </p>
              )}
            </div>
            <label className="field">
              <span>Kode verifikasi 2FA</span>
              <input
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                placeholder="6 digit kode authenticator"
                value={code}
                onChange={(event) => setCode(event.target.value)}
                disabled={busy}
              />
            </label>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={busy || code.trim().length < 6}
              aria-busy={busy}
            >
              {busy ? "Mengaktifkan…" : "Aktifkan 2FA"}
            </button>
          </form>
        )}
      </section>
    </div>
  );
}

function ControlGate({ username }: { username: string | null }) {
  const [state, setState] = useState<"checking" | "setup" | "dashboard" | "denied" | "error">("checking");
  const [error, setError] = useState<string | null>(null);

  const checkTotp = useCallback(async () => {
    setState("checking");
    setError(null);
    try {
      const res = await api.get<{ totp: { enabled: boolean } }>("/api/ctrl/totp/status");
      setState(res.totp.enabled ? "dashboard" : "setup");
    } catch (e) {
      if (e instanceof ApiError && e.status === 403) {
        setState("denied");
      } else {
        setError(e instanceof Error ? e.message : "Status 2FA dashboard kontrol gagal diperiksa.");
        setState("error");
      }
    }
  }, []);

  useEffect(() => {
    void checkTotp();
  }, [checkTotp]);

  if (state === "checking") return <Loading label="Memeriksa 2FA dashboard kontrol…" />;
  if (state === "denied") {
    return (
      <div className="page">
        <section className="card" role="alert">
          <h1 className="card-title">Akses ditolak</h1>
          <p className="muted small">
            Dashboard platform hanya untuk akun pemilik/admin. Akun ini tidak punya akses kontrol.
          </p>
          <a className="btn btn-primary" href="/">Kembali ke aplikasi</a>
        </section>
      </div>
    );
  }
  if (state === "error") {
    return (
      <div className="page">
        <section className="card" role="alert">
          <h1 className="card-title">Dashboard platform gagal dimuat</h1>
          <p className="muted small">{error}</p>
          <div className="btn-row">
            <a className="btn btn-primary" href="/">Kembali ke aplikasi</a>
            <button type="button" className="btn btn-ghost" onClick={() => void checkTotp()}>
              Coba lagi
            </button>
          </div>
        </section>
      </div>
    );
  }
  if (state === "setup") {
    return (
      <ControlTotpGate
        username={username}
        onActivated={() => setState("dashboard")}
      />
    );
  }
  return <ControlDashboard username={username} />;
}

export default function Control() {
  const [state, setState] = useState<"checking" | "login" | "consent" | "in" | "error">("checking");
  const [username, setUsername] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const checkAuth = useCallback(async () => {
    setState("checking");
    setError(null);
    try {
      const me = await api.get<AuthMe>("/api/auth/me");
      setUsername(me.username);
      if (me.authenticated && me.consent?.needsConsent) setState("consent");
      else if (!me.authRequired || me.authenticated) setState("in");
      else setState("login");
    } catch (e) {
      setError(e instanceof ApiError || e instanceof Error ? e.message : "Tidak bisa memeriksa sesi login.");
      setState("error");
    }
  }, []);

  useEffect(() => {
    void checkAuth();
  }, [checkAuth]);

  if (state === "checking") {
    return (
      <div className="app">
        <div className="state-box login-state" role="status">
          <div className="spinner" aria-hidden />
          <p>Memeriksa sesi pemilik…</p>
        </div>
      </div>
    );
  }
  if (state === "error") {
    return (
      <div className="app">
        <main className="main">
          <ErrorBox message={error ?? "Gagal terhubung."} onRetry={() => void checkAuth()} />
        </main>
      </div>
    );
  }
  if (state === "login") {
    return (
      <div className="app">
        <Login onSuccess={() => void checkAuth()} />
      </div>
    );
  }
  if (state === "consent") {
    return (
      <div className="app">
        <main className="main">
          <section className="card" role="alert">
            <h1 className="card-title">Persetujuan diperlukan</h1>
            <p className="muted small">Selesaikan persetujuan Syarat &amp; Privasi di aplikasi pengguna dulu, lalu buka lagi /ctrl.</p>
            <a className="btn btn-primary" href="/">Buka aplikasi pengguna</a>
          </section>
        </main>
      </div>
    );
  }

  return (
    <div className="app ctrl-app">
      <div className="ctrl-brand" aria-hidden>
        <span className="brand-mark"><RobotIcon /></span>
        <strong>Tuyul Trader Control</strong>
      </div>
      <main className="main ctrl-main">
        <ControlGate username={username} />
      </main>
    </div>
  );
}
