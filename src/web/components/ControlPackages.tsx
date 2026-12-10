import { useEffect, useState } from "react";
import { api } from "../api";
import { num, rp } from "../format";
import { MoneyInput } from "./MoneyInput";
import { Toggle } from "./ui";
import { CrownIcon, InfoIcon, LockIcon, RobotIcon } from "./icons";
import type { EntitlementPackage, PackageFeatureKey } from "../types";

const FEATURE_LABELS: { key: PackageFeatureKey; label: string }[] = [
  { key: "worker24", label: "Worker 24 jam" },
  { key: "backtestAdvanced", label: "Backtest lanjutan & walk-forward" },
  { key: "analyticsAdvanced", label: "Analitik lanjutan" },
  { key: "exportAdvanced", label: "Ekspor JSON / rentang panjang" },
  { key: "webPush", label: "Web Push" },
];

type Draft = {
  name: string;
  description: string;
  testnetQuota: string;
  liveQuota: string;
  durationDays: string;
  priceIdr: number;
  active: boolean;
  features: Record<PackageFeatureKey, boolean>;
};

const toDraft = (pkg: EntitlementPackage): Draft => ({
  name: pkg.name,
  description: pkg.description,
  testnetQuota: String(pkg.testnetQuota),
  liveQuota: String(pkg.liveQuota),
  durationDays: pkg.durationDays === null ? "" : String(pkg.durationDays),
  priceIdr: pkg.priceIdr ?? 0,
  active: pkg.active,
  features: { ...pkg.features },
});

export function ControlPackages({
  packages,
  busy,
  setBusy,
  onNotice,
  onError,
  onChanged,
}: {
  packages: EntitlementPackage[];
  busy: string | null;
  setBusy: (v: string | null) => void;
  onNotice: (msg: string) => void;
  onError: (msg: string) => void;
  onChanged: () => Promise<void> | void;
}) {
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  useEffect(() => {
    setDrafts(Object.fromEntries(packages.map((pkg) => [pkg.key, toDraft(pkg)])));
  }, [packages]);

  const patchDraft = (key: string, patch: Partial<Draft>) =>
    setDrafts((prev) => ({ ...prev, [key]: { ...prev[key], ...patch } }));

  const save = async (pkg: EntitlementPackage) => {
    const draft = drafts[pkg.key];
    if (!draft || busy) return;
    const testnetQuota = Number(draft.testnetQuota);
    const liveQuota = Number(draft.liveQuota);
    if (!draft.name.trim()) return onError("Nama paket wajib diisi.");
    if (!Number.isInteger(testnetQuota) || testnetQuota < 0 || testnetQuota > 100) {
      return onError("Kuota Testnet harus bilangan bulat 0–100.");
    }
    if (!Number.isInteger(liveQuota) || liveQuota < 0 || liveQuota > 100) {
      return onError("Kuota Live harus bilangan bulat 0–100.");
    }
    const durationDays = draft.durationDays.trim() === "" ? null : Number(draft.durationDays);
    if (pkg.key === "trial" && (!Number.isInteger(durationDays) || (durationDays ?? 0) < 1)) {
      return onError("Durasi Trial wajib bilangan hari lebih dari 0.");
    }
    if (pkg.key === "premium" && durationDays !== null &&
      (!Number.isInteger(durationDays) || durationDays < 1 || durationDays > 3650)) {
      return onError("Durasi Premium harus 1–3650 hari atau dikosongkan.");
    }
    setBusy(`package-${pkg.key}`);
    try {
      await api.patch(`/api/ctrl/packages/${pkg.key}`, {
        name: draft.name.trim(),
        description: draft.description.trim(),
        testnetQuota,
        liveQuota,
        ...(pkg.key !== "gratis" ? { durationDays } : {}),
        ...(pkg.key === "premium"
          ? { priceIdr: draft.priceIdr > 0 ? draft.priceIdr : null }
          : {}),
        active: draft.active,
        features: draft.features,
      });
      onNotice(`Paket ${draft.name.trim()} disimpan dan langsung berlaku untuk pengguna.`);
      await onChanged();
    } catch (e) {
      onError(e instanceof Error ? e.message : "Gagal menyimpan paket.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="ctrl-payment-block ctrl-packages-block" id="katalog-paket">
      <div className="ctrl-payment-block-head">
        <div>
          <h4 className="ctrl-payment-subtitle">Katalog Paket</h4>
          <p className="ctrl-payment-hint">
            Tiga paket yang sudah berjalan di aplikasi. Edit di sini langsung
            mengubah kuota, fitur, dan checkout pengguna. Fitur pengaman
            (2FA, pemulihan, Stop Darurat, TP/SL, tutup manual) selalu tersedia
            dan tidak bisa dikunci. Live global tetap terkunci.
          </p>
        </div>
      </div>
      <div className="ctrl-packages-list">
        {packages.map((pkg) => {
          const draft = drafts[pkg.key] ?? toDraft(pkg);
          const icon = pkg.key === "premium" ? <CrownIcon /> : pkg.key === "trial" ? <LockIcon /> : <RobotIcon />;
          return (
            <form
              key={pkg.key}
              className="ctrl-package-card"
              aria-label={`Edit paket ${pkg.name}`}
              onSubmit={(e) => { e.preventDefault(); void save(pkg); }}
            >
              <div className="ctrl-package-head">
                <span className="subscription-option-icon" aria-hidden>{icon}</span>
                <div>
                  <h5 className="ctrl-payment-form-title">{pkg.name}</h5>
                  <p className="ctrl-payment-hint">
                    {num(pkg.testnetQuota)} Testnet · {num(pkg.liveQuota)} Live
                    {pkg.key === "trial" && pkg.durationDays ? ` · ${num(pkg.durationDays)} hari, sekali per akun` : ""}
                    {pkg.key === "premium" && pkg.priceIdr && pkg.durationDays
                      ? ` · ${rp(pkg.priceIdr)} / ${num(pkg.durationDays)} hari`
                      : pkg.key === "premium" ? " · harga checkout belum diisi" : ""}
                  </p>
                </div>
                <span className={`ctrl-payment-plan-status${pkg.active ? " is-active" : ""}`}>
                  {pkg.active ? "Aktif" : "Nonaktif"}
                </span>
              </div>
              <label className="field">
                <span>Nama paket</span>
                <input type="text" autoComplete="off" value={draft.name}
                  disabled={busy !== null}
                  onChange={(e) => patchDraft(pkg.key, { name: e.target.value })} />
              </label>
              <label className="field">
                <span>Deskripsi</span>
                <input type="text" autoComplete="off" value={draft.description}
                  disabled={busy !== null}
                  onChange={(e) => patchDraft(pkg.key, { description: e.target.value })} />
              </label>
              <div className="ctrl-package-grid">
                <label className="field">
                  <span>Kuota bot Testnet</span>
                  <input type="text" inputMode="numeric" value={draft.testnetQuota}
                    disabled={busy !== null}
                    onChange={(e) => patchDraft(pkg.key, { testnetQuota: e.target.value.replace(/\D/g, "") })} />
                </label>
                <label className="field">
                  <span>Kuota bot Live</span>
                  <input type="text" inputMode="numeric" value={draft.liveQuota}
                    disabled={busy !== null}
                    onChange={(e) => patchDraft(pkg.key, { liveQuota: e.target.value.replace(/\D/g, "") })} />
                </label>
                {pkg.key !== "gratis" && (
                  <label className="field">
                    <span>{pkg.key === "trial" ? "Durasi trial (hari)" : "Durasi Premium (hari)"}</span>
                    <input type="text" inputMode="numeric" value={draft.durationDays}
                      disabled={busy !== null}
                      onChange={(e) => patchDraft(pkg.key, { durationDays: e.target.value.replace(/\D/g, "") })} />
                  </label>
                )}
                {pkg.key === "premium" && (
                  <label className="field">
                    <span>Harga Premium (Rp)</span>
                    <MoneyInput value={draft.priceIdr}
                      onChange={(v) => patchDraft(pkg.key, { priceIdr: v })} />
                  </label>
                )}
              </div>
              {pkg.key === "premium" && (
                <p className="ctrl-payment-hint">
                  <InfoIcon className="inline-icon" /> Harga + durasi di sini menjadi
                  opsi checkout utama pengguna. Kosongkan salah satu untuk
                  menyembunyikan opsi katalog dari checkout.
                </p>
              )}
              <div className="ctrl-package-features">
                {FEATURE_LABELS.map(({ key, label }) => (
                  <div className="ctrl-payment-toggle-row" key={key}>
                    <span className="ctrl-payment-toggle-label">{label}</span>
                    <Toggle
                      checked={draft.features[key]}
                      label={`${label} paket ${pkg.name}`}
                      disabled={busy !== null}
                      onChange={(v) => patchDraft(pkg.key, {
                        features: { ...draft.features, [key]: v },
                      })}
                    />
                  </div>
                ))}
              </div>
              <div className="ctrl-payment-toggle-row">
                <span className="ctrl-payment-toggle-label">
                  Paket aktif{pkg.key === "gratis" ? " (paket dasar, tidak bisa dinonaktifkan)" : ""}
                </span>
                <Toggle
                  checked={draft.active}
                  label={`Paket ${pkg.name} aktif`}
                  disabled={busy !== null || pkg.key === "gratis"}
                  onChange={(v) => patchDraft(pkg.key, { active: v })}
                />
              </div>
              <button type="submit" className="btn btn-primary btn-block"
                disabled={busy !== null}
                aria-busy={busy === `package-${pkg.key}`}>
                Simpan paket {pkg.name}
              </button>
            </form>
          );
        })}
      </div>
    </div>
  );
}
