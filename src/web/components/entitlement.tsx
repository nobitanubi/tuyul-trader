import { useEffect, useState } from "react";
import { api } from "../api";
import type {
  Entitlement,
  EntitlementFeatures,
  EntitlementQuota,
  FeatureAccess,
  ProfileData,
  TrialEntitlement,
} from "../types";
import { num } from "../format";
import { CheckIcon, LockIcon, WarningIcon } from "./icons";

export const FEATURE_LABELS: { key: keyof EntitlementFeatures; label: string }[] = [
  { key: "worker24", label: "Worker 24 jam" },
  { key: "backtestAdvanced", label: "Backtest lanjutan" },
  { key: "analyticsAdvanced", label: "Analitik lanjutan" },
  { key: "exportAdvanced", label: "Ekspor JSON" },
  { key: "webPush", label: "Web Push" },
];

export function quotaText(quota: EntitlementQuota | undefined): string {
  if (!quota) return "—";
  return `${num(quota.used)}/${num(quota.max)} terpakai · sisa ${num(quota.remaining)}${quota.overQuota ? " · melebihi kuota" : ""}`;
}

export function trialStatusLabel(trial: TrialEntitlement | undefined): string {
  switch (trial?.status) {
    case "available": return "Trial tersedia";
    case "active": return "Trial aktif";
    case "expired": return "Trial sudah habis";
    case "not_applicable": return "Trial tidak berlaku";
    default: return "Status trial belum diketahui";
  }
}

export function featureReason(
  access: FeatureAccess | undefined,
  fallback: string,
): string {
  return access?.reason?.trim() || fallback;
}

/**
 * Ambil entitlement dari profil. Selama belum termuat / gagal,
 * entitlement null: pemanggil mengunci fitur Premium (fail-closed)
 * alih-alih sempat membuka kunci.
 */
export function useProfileEntitlement(enabled = true): {
  entitlement: Entitlement | null;
  loading: boolean;
} {
  const [entitlement, setEntitlement] = useState<Entitlement | null>(null);
  const [loading, setLoading] = useState(enabled);
  useEffect(() => {
    if (!enabled) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    api
      .get<ProfileData>("/api/profile")
      .then((profile) => {
        if (!cancelled) setEntitlement(profile.entitlement ?? null);
      })
      .catch(() => {
        if (!cancelled) setEntitlement(null);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [enabled]);
  return { entitlement, loading };
}

/** Panel terkunci Premium/Live yang seragam di semua halaman. */
export function LockedPanel({
  heading,
  reason,
  id,
}: {
  heading: string;
  reason: string;
  id?: string;
}) {
  return (
    <section className="locked-panel" aria-label={heading}>
      <span className="locked-panel-icon" aria-hidden><LockIcon /></span>
      <div className="locked-panel-main">
        <strong>{heading}</strong>
        <p id={id} className="muted small">{reason}</p>
      </div>
    </section>
  );
}

/** Ringkasan kuota terpisah Testnet vs Live + status trial. */
export function QuotaSplit({
  entitlement,
  compact = false,
}: {
  entitlement: Entitlement;
  compact?: boolean;
}) {
  return (
    <div className={`quota-split${compact ? " quota-split-compact" : ""}`} aria-label="Kuota bot Testnet dan Live">
      <span className="quota-split-item">
        <span className="quota-split-label">Testnet</span>
        <strong>{quotaText(entitlement.quotas.testnet)}</strong>
      </span>
      <span className="quota-split-item">
        <span className="quota-split-label">
          Live {entitlement.live.globalLocked && <LockIcon className="inline-icon quota-lock-icon" />}
        </span>
        <strong>{quotaText(entitlement.quotas.live)}</strong>
      </span>
      <span className="quota-split-item">
        <span className="quota-split-label">Trial Live</span>
        <strong>{trialStatusLabel(entitlement.trial)}</strong>
      </span>
    </div>
  );
}

export function requirementMet(status: string | boolean): boolean {
  if (typeof status === "boolean") return status;
  return ["met", "ok", "done", "satisfied", "fulfilled", "true", "lolos", "terpenuhi"].includes(
    status.trim().toLowerCase(),
  );
}

export function RequirementIcon({ status }: { status: string | boolean }) {
  return requirementMet(status) ? (
    <CheckIcon className="requirement-icon is-met" />
  ) : (
    <WarningIcon className="requirement-icon is-unmet" />
  );
}
