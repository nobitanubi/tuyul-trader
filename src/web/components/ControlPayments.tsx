import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../api";
import { num, rp } from "../format";
import { ConfirmDialog } from "./controls";
import { ControlPackages } from "./ControlPackages";
import type { EntitlementPackage } from "../types";
import { MoneyInput } from "./MoneyInput";
import { Toggle } from "./ui";
import { CheckIcon, CloseIcon, CrownIcon, EyeIcon, InfoIcon, WarningIcon } from "./icons";

/**
 * Panel operator (/ctrl) untuk pembayaran Premium manual: pengaturan
 * QRIS + rekening bank, paket Premium, dan verifikasi pembayaran masuk.
 * Kontrak API didefinisikan lokal di file ini (tidak menyentuh types.ts).
 * Tidak ada harga contoh/default — form paket selalu mulai kosong.
 */

type PaymentMethod = "qris" | "bank";
type PaymentStatus = "pending" | "approved" | "rejected" | "cancelled";

interface CtrlPayment {
  id: string | number;
  invoiceId: string;
  username: string;
  planName: string;
  durationDays: number;
  amountIdr: number;
  uniqueCode: number;
  totalAmountIdr: number;
  method: PaymentMethod;
  status: PaymentStatus;
  proof: { submitted: boolean; submittedAt: string | null } | null;
  createdAt: string;
  expiresAt: string | null;
  submittedAt: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
  premiumExpiresAt: string | null;
  proofDuplicate?: { invoiceId: string; status: PaymentStatus } | null;
}

interface CtrlPlan {
  id: string | number;
  packageKey?: "premium" | null;
  name: string;
  priceIdr: number;
  durationDays: number;
  active: boolean;
  sortOrder: number;
}

interface CtrlSettings {
  qrisEnabled: boolean;
  bankEnabled: boolean;
  qrisImage: {
    configured: boolean;
    mime: string | null;
    width: number | null;
    height: number | null;
    bytes: number | null;
    updatedAt: string | null;
  } | null;
  bankName: string | null;
  accountNumber: string | null;
  accountHolder: string | null;
}

interface CtrlPaymentsData {
  settings: CtrlSettings;
  packages?: EntitlementPackage[];
  plans: CtrlPlan[];
  payments: CtrlPayment[];
  totals: { pending: number; approved: number; rejected: number };
}

interface ImageData {
  imageDataUrl: string;
  mime: string;
  width: number;
  height: number;
}

export interface ControlPaymentsProps {
  /** Halaman dashboard kontrol: katalog+opsi durasi, atau metode+pembayaran masuk. */
  view?: "paket" | "pembayaran";
  onNotice: (msg: string) => void;
  onError: (msg: string) => void;
  onChanged?: () => void;
}

const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_IMAGE_DIMENSION = 1600;

const STATUS_FILTERS: { value: "all" | PaymentStatus; label: string }[] = [
  { value: "all", label: "Semua" },
  { value: "pending", label: "Menunggu" },
  { value: "approved", label: "Disetujui" },
  { value: "rejected", label: "Ditolak" },
  { value: "cancelled", label: "Dibatalkan" },
];

function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("id-ID", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function statusLabel(payment: CtrlPayment): string {
  switch (payment.status) {
    case "pending":
      return payment.proof?.submitted || payment.submittedAt
        ? "Menunggu verifikasi"
        : "Menunggu pembayaran";
    case "approved":
      return "Disetujui";
    case "rejected":
      return "Ditolak";
    case "cancelled":
      return "Dibatalkan";
  }
}

function methodLabel(method: PaymentMethod): string {
  return method === "qris" ? "QRIS" : "Transfer bank";
}

/**
 * Kompres gambar QRIS di sisi klien: resize maks 1600px, gambar ulang ke
 * canvas (metadata ikut terbuang). PNG dipertahankan bila hasilnya lebih
 * kecil dari JPEG (QR tajam biasanya menang di PNG), selain itu JPEG.
 */
async function compressQrisImage(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file).catch(() => null);
  const source: CanvasImageSource & { width: number; height: number } =
    bitmap ??
    (await new Promise<HTMLImageElement>((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error("Gambar tidak bisa dibaca. Coba gambar lain."));
      };
      img.src = url;
    }));
  const srcW = "naturalWidth" in source && source.naturalWidth ? source.naturalWidth : source.width;
  const srcH = "naturalHeight" in source && source.naturalHeight ? source.naturalHeight : source.height;
  if (!srcW || !srcH) throw new Error("Gambar tidak bisa dibaca. Coba gambar lain.");
  const scale = Math.min(1, MAX_IMAGE_DIMENSION / Math.max(srcW, srcH));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(srcW * scale));
  canvas.height = Math.max(1, Math.round(srcH * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Browser tidak mendukung pemrosesan gambar.");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  bitmap?.close();
  const png = canvas.toDataURL("image/png");
  const jpeg = canvas.toDataURL("image/jpeg", 0.9);
  return png.length <= jpeg.length ? png : jpeg;
}

interface ConfirmState {
  heading: string;
  message: string;
  confirmLabel: string;
  danger: boolean;
  action: () => Promise<void>;
}

export function ControlPayments({ view = "pembayaran", onNotice, onError, onChanged }: ControlPaymentsProps) {
  const uid = useId().replace(/:/g, "");
  const [data, setData] = useState<CtrlPaymentsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  // Form pengaturan (disinkronkan dari server saat muat / setelah simpan).
  const [qrisEnabled, setQrisEnabled] = useState(false);
  const [bankEnabled, setBankEnabled] = useState(false);
  const [bankName, setBankName] = useState("");
  const [accountNumber, setAccountNumber] = useState("");
  const [accountHolder, setAccountHolder] = useState("");
  // undefined = gambar QRIS tidak diubah; string = gambar baru; null = hapus.
  const [qrisImageChange, setQrisImageChange] = useState<string | null | undefined>(undefined);
  const [qrisPreview, setQrisPreview] = useState<string | null>(null);
  const [qrisPreviewError, setQrisPreviewError] = useState<string | null>(null);
  const qrisInputRef = useRef<HTMLInputElement | null>(null);

  // Form paket: selalu kosong untuk tambah; terisi hanya saat edit.
  const [editingPlanId, setEditingPlanId] = useState<string | number | null>(null);
  const [planName, setPlanName] = useState("");
  const [planPrice, setPlanPrice] = useState(0);
  const [planDuration, setPlanDuration] = useState("");
  const [planSortOrder, setPlanSortOrder] = useState("");
  const [planActive, setPlanActive] = useState(true);
  const planNameRef = useRef<HTMLInputElement | null>(null);
  const planFormRef = useRef<HTMLFormElement | null>(null);

  const [statusFilter, setStatusFilter] = useState<"all" | PaymentStatus>("all");
  const [reviewNotes, setReviewNotes] = useState<Record<string, string>>({});
  const [proofView, setProofView] = useState<{
    payment: CtrlPayment;
    image: ImageData | null;
    error: string | null;
    loading: boolean;
  } | null>(null);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);

  const syncSettingsForm = useCallback((settings: CtrlSettings) => {
    setQrisEnabled(settings.qrisEnabled);
    setBankEnabled(settings.bankEnabled);
    setBankName(settings.bankName ?? "");
    setAccountNumber(settings.accountNumber ?? "");
    setAccountHolder(settings.accountHolder ?? "");
    setQrisImageChange(undefined);
  }, []);

  const load = useCallback(
    async (syncSettings = false) => {
      setLoading(true);
      setLoadError(null);
      try {
        const next = await api.get<CtrlPaymentsData>("/api/ctrl/payments");
        setData(next);
        if (syncSettings) syncSettingsForm(next.settings);
        return next;
      } catch (e) {
        setLoadError(e instanceof Error ? e.message : "Gagal memuat pembayaran.");
        return null;
      } finally {
        setLoading(false);
      }
    },
    [syncSettingsForm],
  );

  useEffect(() => {
    void load(true);
  }, [load]);

  // Pratinjau gambar QRIS tersimpan (bila sudah dikonfigurasi).
  const qrisConfigured = Boolean(data?.settings.qrisImage?.configured);
  const qrisUpdatedAt = data?.settings.qrisImage?.updatedAt ?? null;
  useEffect(() => {
    if (!qrisConfigured) {
      setQrisPreview(null);
      setQrisPreviewError(null);
      return;
    }
    let cancelled = false;
    api
      .get<ImageData>("/api/ctrl/payments/qris-image")
      .then((img) => {
        if (!cancelled) {
          setQrisPreview(img.imageDataUrl);
          setQrisPreviewError(null);
        }
      })
      .catch((e: unknown) => {
        if (!cancelled) {
          setQrisPreview(null);
          setQrisPreviewError(
            e instanceof Error ? e.message : "Pratinjau QRIS gagal dimuat.",
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [qrisConfigured, qrisUpdatedAt]);

  // Tutup modal bukti dengan Escape.
  useEffect(() => {
    if (!proofView) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setProofView(null);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [proofView]);

  const runConfirm = async () => {
    if (!confirm || busy) return;
    setBusy("confirm");
    try {
      await confirm.action();
      setConfirm(null);
    } catch (e) {
      onError(e instanceof Error ? e.message : "Aksi gagal. Coba lagi.");
    } finally {
      setBusy(null);
    }
  };

  const pickQrisImage = async (file: File | undefined) => {
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      onError("Gambar QRIS harus berupa gambar.");
      return;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      onError("Gambar terlalu besar (maksimal 15 MB). Coba gambar yang lebih kecil.");
      return;
    }
    setBusy("qris-prepare");
    try {
      setQrisImageChange(await compressQrisImage(file));
      onNotice("Gambar QRIS baru siap. Tekan Simpan pengaturan untuk menerapkannya.");
    } catch (e) {
      onError(e instanceof Error ? e.message : "Gambar tidak bisa diproses.");
    } finally {
      setBusy(null);
      if (qrisInputRef.current) qrisInputRef.current.value = "";
    }
  };

  const saveSettings = async () => {
    if (busy) return;
    if (bankEnabled && (!bankName.trim() || !accountNumber.trim() || !accountHolder.trim())) {
      onError("Transfer bank aktif: nama bank, nomor rekening, dan atas nama wajib diisi.");
      return;
    }
    setBusy("settings");
    try {
      const body: Record<string, unknown> = {
        qrisEnabled,
        bankEnabled,
        bankName: bankName.trim(),
        accountNumber: accountNumber.trim(),
        accountHolder: accountHolder.trim(),
      };
      if (qrisImageChange !== undefined) body.qrisImageDataUrl = qrisImageChange;
      await api.patch<{ settings: CtrlSettings }>("/api/ctrl/payments/settings", body);
      onNotice("Pengaturan pembayaran disimpan.");
      await load(true);
      onChanged?.();
    } catch (e) {
      onError(e instanceof Error ? e.message : "Gagal menyimpan pengaturan.");
    } finally {
      setBusy(null);
    }
  };

  const resetPlanForm = () => {
    setEditingPlanId(null);
    setPlanName("");
    setPlanPrice(0);
    setPlanDuration("");
    setPlanSortOrder("");
    setPlanActive(true);
  };

  const focusPlanForm = () => {
    planFormRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    window.setTimeout(() => planNameRef.current?.focus(), 250);
  };

  const startAddPlan = () => {
    resetPlanForm();
    focusPlanForm();
  };

  const startEditPlan = (plan: CtrlPlan) => {
    setEditingPlanId(plan.id);
    setPlanName(plan.name);
    setPlanPrice(plan.priceIdr);
    setPlanDuration(String(plan.durationDays));
    setPlanSortOrder(String(plan.sortOrder));
    setPlanActive(plan.active);
    focusPlanForm();
  };

  const savePlan = async () => {
    if (busy) return;
    const durationDays = Number(planDuration);
    const sortOrder = planSortOrder.trim() === "" ? 0 : Number(planSortOrder);
    if (!planName.trim()) {
      onError("Nama paket wajib diisi.");
      return;
    }
    if (!Number.isFinite(planPrice) || planPrice <= 0) {
      onError("Harga paket wajib diisi lebih dari Rp0.");
      return;
    }
    if (!Number.isInteger(durationDays) || durationDays <= 0) {
      onError("Durasi paket wajib bilangan hari lebih dari 0.");
      return;
    }
    if (!Number.isInteger(sortOrder)) {
      onError("Urutan tampil harus bilangan bulat.");
      return;
    }
    const payload = {
      name: planName.trim(),
      priceIdr: planPrice,
      durationDays,
      active: planActive,
      sortOrder,
    };
    setBusy("plan-save");
    try {
      if (editingPlanId === null) {
        await api.post("/api/ctrl/payments/plans", payload);
        onNotice(`Paket ${payload.name} ditambahkan.`);
      } else {
        await api.patch(
          `/api/ctrl/payments/plans/${encodeURIComponent(String(editingPlanId))}`,
          payload,
        );
        onNotice(`Paket ${payload.name} diperbarui.`);
      }
      resetPlanForm();
      await load();
      onChanged?.();
    } catch (e) {
      onError(e instanceof Error ? e.message : "Gagal menyimpan paket.");
    } finally {
      setBusy(null);
    }
  };

  const togglePlanActive = async (plan: CtrlPlan) => {
    if (busy) return;
    setBusy(`plan-toggle-${String(plan.id)}`);
    try {
      await api.patch(`/api/ctrl/payments/plans/${encodeURIComponent(String(plan.id))}`, {
        active: !plan.active,
      });
      onNotice(
        plan.active
          ? `Paket ${plan.name} dinonaktifkan.`
          : `Paket ${plan.name} diaktifkan.`,
      );
      await load();
      onChanged?.();
    } catch (e) {
      onError(e instanceof Error ? e.message : "Gagal mengubah status paket.");
    } finally {
      setBusy(null);
    }
  };

  const askDeletePlan = (plan: CtrlPlan) => {
    setConfirm({
      heading: "Hapus paket?",
      message: `Paket ${plan.name} (${rp(plan.priceIdr)} / ${num(plan.durationDays)} hari) akan dihapus permanen. Invoice lama tidak berubah.`,
      confirmLabel: "Ya, hapus paket",
      danger: true,
      action: async () => {
        await api.delete(
          `/api/ctrl/payments/plans/${encodeURIComponent(String(plan.id))}`,
        );
        if (String(editingPlanId) === String(plan.id)) resetPlanForm();
        onNotice(`Paket ${plan.name} dihapus.`);
        await load();
        onChanged?.();
      },
    });
  };

  const viewProof = async (payment: CtrlPayment) => {
    setProofView({ payment, image: null, error: null, loading: true });
    try {
      const image = await api.get<ImageData>(
        `/api/ctrl/payments/${encodeURIComponent(String(payment.id))}/proof`,
      );
      setProofView((prev) =>
        prev && String(prev.payment.id) === String(payment.id)
          ? { payment, image, error: null, loading: false }
          : prev,
      );
    } catch (e) {
      setProofView((prev) =>
        prev && String(prev.payment.id) === String(payment.id)
          ? {
              payment,
              image: null,
              error: e instanceof Error ? e.message : "Bukti gagal dimuat.",
              loading: false,
            }
          : prev,
      );
    }
  };

  const askReview = (payment: CtrlPayment, decision: "approved" | "rejected") => {
    const note = (reviewNotes[String(payment.id)] ?? "").trim();
    if (decision === "rejected" && !note) {
      onError("Isi catatan alasan penolakan dulu supaya pengguna tahu sebabnya.");
      return;
    }
    const proofSubmitted = Boolean(payment.proof?.submitted || payment.submittedAt);
    setConfirm({
      heading: decision === "approved" ? "Setujui pembayaran?" : "Tolak pembayaran?",
      message:
        `${payment.username} · ${payment.invoiceId} · ${payment.planName} · ` +
        `${rp(payment.totalAmountIdr)} via ${methodLabel(payment.method)}.` +
        (decision === "approved"
          ? ` Premium ${num(payment.durationDays)} hari akan diaktifkan.`
          : " Pembayaran ditandai ditolak.") +
        (!proofSubmitted && decision === "approved"
          ? " Perhatian: pengguna belum mengunggah bukti."
          : "") +
        (note ? ` Catatan: ${note}` : ""),
      confirmLabel: decision === "approved" ? "Ya, setujui" : "Ya, tolak",
      danger: decision === "rejected",
      action: async () => {
        await api.post(
          `/api/ctrl/payments/${encodeURIComponent(String(payment.id))}/review`,
          { decision, note },
        );
        onNotice(
          decision === "approved"
            ? `Pembayaran ${payment.invoiceId} disetujui.`
            : `Pembayaran ${payment.invoiceId} ditolak.`,
        );
        await load();
        onChanged?.();
      },
    });
  };

  if (loading && !data) {
    return (
      <section className="ctrl-payment" aria-label={view === "paket" ? "Paket" : "Pembayaran Premium"}>
        <p className="ctrl-payment-state" role="status">{view === "paket" ? "Memuat paket…" : "Memuat pembayaran…"}</p>
      </section>
    );
  }

  if (loadError && !data) {
    return (
      <section className="ctrl-payment" aria-label={view === "paket" ? "Paket" : "Pembayaran Premium"}>
        <div className="ctrl-payment-state ctrl-payment-state-error" role="alert">
          <p><WarningIcon className="inline-icon" /> {loadError}</p>
          <button type="button" className="btn btn-primary" onClick={() => void load(true)}>
            Coba lagi
          </button>
        </div>
      </section>
    );
  }

  if (!data) return null;

  const qrisMeta = data.settings.qrisImage;
  const shownQrisPreview =
    qrisImageChange === null
      ? null
      : typeof qrisImageChange === "string"
        ? qrisImageChange
        : qrisPreview;
  const filteredPayments =
    statusFilter === "all"
      ? data.payments
      : data.payments.filter((p) => p.status === statusFilter);
  const sortedPlans = [...data.plans].sort((a, b) => a.sortOrder - b.sortOrder);

  return (
    <section className="ctrl-payment" aria-label={view === "paket" ? "Paket" : "Pembayaran Premium"}>
      <h3 className="ctrl-payment-title">
        <CrownIcon className="inline-icon" /> {view === "paket" ? "Paket" : "Pembayaran Premium"}
      </h3>
      {view === "pembayaran" && (
        <p className="ctrl-payment-totals" role="status">
          Menunggu {num(data.totals.pending)} · Disetujui {num(data.totals.approved)} ·
          Ditolak {num(data.totals.rejected)}
        </p>
      )}
      <nav className="ctrl-payment-jump" aria-label={view === "paket" ? "Bagian paket" : "Bagian pembayaran Premium"}>
        {view === "paket" ? (
          <>
            <a href="#katalog-paket" onClick={(e) => { e.preventDefault(); document.getElementById("katalog-paket")?.scrollIntoView({ behavior: "smooth", block: "start" }); }}>Katalog Paket</a>
            <a href="#daftar-paket-langganan" onClick={(e) => { e.preventDefault(); document.getElementById("daftar-paket-langganan")?.scrollIntoView({ behavior: "smooth", block: "start" }); }}>Opsi Durasi Premium</a>
          </>
        ) : (
          <>
            <a href="#metode-pembayaran" onClick={(e) => { e.preventDefault(); document.getElementById("metode-pembayaran")?.scrollIntoView({ behavior: "smooth", block: "start" }); }}>Metode pembayaran</a>
            <a href="#pembayaran-masuk" onClick={(e) => { e.preventDefault(); document.getElementById("pembayaran-masuk")?.scrollIntoView({ behavior: "smooth", block: "start" }); }}>Pembayaran masuk</a>
          </>
        )}
      </nav>

      {view === "paket" && (
        <>

      <ControlPackages
        packages={data.packages ?? []}
        busy={busy}
        setBusy={setBusy}
        onNotice={onNotice}
        onError={onError}
        onChanged={async () => { await load(); onChanged?.(); }}
      />

      {/* ---------- Opsi durasi Premium tambahan ---------- */}
      <div className="ctrl-payment-block ctrl-payment-plans-block" id="daftar-paket-langganan">
        <div className="ctrl-payment-block-head">
          <div>
            <h4 className="ctrl-payment-subtitle">Opsi Durasi Premium</h4>
            <p className="ctrl-payment-hint">
              Opsi harga/durasi tambahan untuk paket Premium di atas.
              {sortedPlans.length === 0
                ? " Belum ada opsi durasi."
                : ` ${num(sortedPlans.length)} opsi · ${num(sortedPlans.filter((plan) => plan.active).length)} aktif tampil di checkout pengguna.`}
            </p>
          </div>
          <button
            type="button"
            className="btn btn-primary ctrl-payment-add-plan"
            disabled={busy !== null}
            onClick={startAddPlan}
          >
            + Tambah opsi durasi
          </button>
        </div>
        {sortedPlans.length === 0 ? (
          <div className="ctrl-payment-empty" role="status">
            <p>
              <InfoIcon className="inline-icon" /> Belum ada opsi durasi Premium.
              Isi harga + durasi di Katalog Paket Premium, atau tambah opsi durasi
              tambahan di sini.
            </p>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy !== null}
              onClick={startAddPlan}
            >
              Tambah opsi durasi pertama
            </button>
          </div>
        ) : (
          <ul className="ctrl-payment-plan-list">
            {sortedPlans.map((plan) => (
              <li key={String(plan.id)} className="ctrl-payment-plan">
                <div className="ctrl-payment-plan-main">
                  <span className="ctrl-payment-plan-name-row">
                    <span className="ctrl-payment-plan-name">{plan.name}</span>
                    <span className={`ctrl-payment-plan-status${plan.active ? " is-active" : ""}`}>
                      {plan.active ? "Aktif" : "Nonaktif"}
                    </span>
                  </span>
                  <span className="ctrl-payment-plan-meta">
                    {rp(plan.priceIdr)} · {num(plan.durationDays)} hari · urutan tampil{" "}
                    {num(plan.sortOrder)}
                  </span>
                </div>
                {plan.packageKey === "premium" ? (
                  <span className="ctrl-payment-plan-meta">Mengikuti Katalog Paket Premium — edit di atas.</span>
                ) : (
                <div className="ctrl-payment-actions">
                  <button
                    type="button"
                    className="btn btn-ghost"
                    disabled={busy !== null}
                    onClick={() => startEditPlan(plan)}
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    disabled={busy !== null}
                    aria-busy={busy === `plan-toggle-${String(plan.id)}`}
                    onClick={() => void togglePlanActive(plan)}
                  >
                    {plan.active ? "Nonaktifkan" : "Aktifkan"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger-ghost"
                    disabled={busy !== null}
                    onClick={() => askDeletePlan(plan)}
                  >
                    Hapus
                  </button>
                </div>
                )}
              </li>
            ))}
          </ul>
        )}

        <form
          ref={planFormRef}
          className="ctrl-payment-plan-form"
          aria-label={editingPlanId === null ? "Tambah opsi durasi Premium" : "Edit opsi durasi Premium"}
          onSubmit={(e) => {
            e.preventDefault();
            void savePlan();
          }}
        >
          <h5 className="ctrl-payment-form-title">
            {editingPlanId === null ? "Tambah opsi durasi Premium" : `Edit opsi durasi: ${planName || "opsi terpilih"}`}
          </h5>
          <label className="field" htmlFor={`${uid}-plan-name`}>
            <span>Nama paket</span>
            <input
              ref={planNameRef}
              id={`${uid}-plan-name`}
              type="text"
              autoComplete="off"
              value={planName}
              disabled={busy !== null}
              onChange={(e) => setPlanName(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Harga (Rp)</span>
            <MoneyInput value={planPrice} onChange={setPlanPrice} />
          </label>
          <label className="field" htmlFor={`${uid}-plan-duration`}>
            <span>Durasi (hari)</span>
            <input
              id={`${uid}-plan-duration`}
              type="text"
              inputMode="numeric"
              autoComplete="off"
              value={planDuration}
              disabled={busy !== null}
              onChange={(e) => setPlanDuration(e.target.value.replace(/\D/g, ""))}
            />
          </label>
          <label className="field" htmlFor={`${uid}-plan-sort`}>
            <span>Urutan tampil</span>
            <input
              id={`${uid}-plan-sort`}
              type="text"
              inputMode="numeric"
              autoComplete="off"
              value={planSortOrder}
              disabled={busy !== null}
              onChange={(e) =>
                setPlanSortOrder(e.target.value.replace(/[^0-9-]/g, ""))
              }
            />
          </label>
          <div className="ctrl-payment-toggle-row">
            <span className="ctrl-payment-toggle-label">Paket aktif</span>
            <Toggle
              checked={planActive}
              onChange={setPlanActive}
              label="Paket aktif"
              disabled={busy !== null}
            />
          </div>
          <div className="ctrl-payment-actions">
            <button
              type="submit"
              className="btn btn-primary"
              disabled={busy !== null}
              aria-busy={busy === "plan-save"}
            >
              {busy === "plan-save"
                ? "Menyimpan…"
                : editingPlanId === null
                  ? "Tambah paket"
                  : "Simpan paket"}
            </button>
            {editingPlanId !== null && (
              <button
                type="button"
                className="btn btn-ghost"
                disabled={busy !== null}
                onClick={resetPlanForm}
              >
                Batal edit
              </button>
            )}
          </div>
        </form>
      </div>

        </>
      )}

      {view === "pembayaran" && (
        <>
      {/* ---------- Pengaturan metode pembayaran ---------- */}
      <div className="ctrl-payment-block" id="metode-pembayaran">
        <h4 className="ctrl-payment-subtitle">Pengaturan metode pembayaran</h4>

        <div className="ctrl-payment-toggle-row">
          <span className="ctrl-payment-toggle-label" id={`${uid}-qris-toggle-label`}>
            QRIS aktif
            {!qrisConfigured && qrisImageChange === undefined && (
              <small className="ctrl-payment-hint"> Gambar QRIS belum diunggah.</small>
            )}
          </span>
          <Toggle
            checked={qrisEnabled}
            onChange={setQrisEnabled}
            label="QRIS aktif"
            disabled={busy !== null}
          />
        </div>

        <div className="ctrl-payment-qris">
          {shownQrisPreview ? (
            <img
              className="ctrl-payment-qris-image"
              src={shownQrisPreview}
              alt="Pratinjau gambar QRIS"
            />
          ) : (
            <p className="ctrl-payment-note" role="status">
              <InfoIcon className="inline-icon" />{" "}
              {qrisImageChange === null
                ? "Gambar QRIS akan dihapus setelah pengaturan disimpan."
                : "Belum ada gambar QRIS. Unggah gambar QRIS supaya pengguna bisa membayar lewat QRIS."}
            </p>
          )}
          {qrisPreviewError && qrisImageChange === undefined && (
            <p className="ctrl-payment-note ctrl-payment-note-error" role="alert">
              <WarningIcon className="inline-icon" /> {qrisPreviewError}
            </p>
          )}
          {qrisMeta?.configured && qrisImageChange === undefined && (
            <p className="ctrl-payment-hint">
              Tersimpan
              {qrisMeta.width && qrisMeta.height
                ? ` · ${num(qrisMeta.width)}×${num(qrisMeta.height)} px`
                : ""}
              {qrisMeta.bytes ? ` · ${num(Math.round(qrisMeta.bytes / 1024))} KB` : ""}
              {qrisMeta.updatedAt ? ` · ${fmtDateTime(qrisMeta.updatedAt)}` : ""}
            </p>
          )}
          {typeof qrisImageChange === "string" && (
            <p className="ctrl-payment-hint" role="status">
              Gambar baru belum disimpan — tekan Simpan pengaturan.
            </p>
          )}
          <label className="field ctrl-payment-file-field" htmlFor={`${uid}-qris-file`}>
            <span>{qrisConfigured ? "Ganti gambar QRIS" : "Unggah gambar QRIS"}</span>
            <input
              ref={qrisInputRef}
              id={`${uid}-qris-file`}
              type="file"
              accept="image/*"
              disabled={busy !== null}
              onChange={(e) => void pickQrisImage(e.target.files?.[0])}
            />
          </label>
          <div className="ctrl-payment-actions">
            {(qrisConfigured || typeof qrisImageChange === "string") &&
              qrisImageChange !== null && (
                <button
                  type="button"
                  className="btn btn-danger-ghost"
                  disabled={busy !== null}
                  onClick={() => setQrisImageChange(null)}
                >
                  Hapus gambar QRIS
                </button>
              )}
            {qrisImageChange !== undefined && (
              <button
                type="button"
                className="btn btn-ghost"
                disabled={busy !== null}
                onClick={() => setQrisImageChange(undefined)}
              >
                Batalkan perubahan gambar
              </button>
            )}
          </div>
        </div>

        <div className="ctrl-payment-toggle-row">
          <span className="ctrl-payment-toggle-label">Transfer bank aktif</span>
          <Toggle
            checked={bankEnabled}
            onChange={setBankEnabled}
            label="Transfer bank aktif"
            disabled={busy !== null}
          />
        </div>

        <div className="ctrl-payment-bank-form">
          <label className="field" htmlFor={`${uid}-bank-name`}>
            <span>Nama bank</span>
            <input
              id={`${uid}-bank-name`}
              type="text"
              autoComplete="off"
              value={bankName}
              disabled={busy !== null}
              onChange={(e) => setBankName(e.target.value)}
            />
          </label>
          <label className="field" htmlFor={`${uid}-account-number`}>
            <span>Nomor rekening</span>
            <input
              id={`${uid}-account-number`}
              type="text"
              inputMode="numeric"
              autoComplete="off"
              value={accountNumber}
              disabled={busy !== null}
              onChange={(e) => setAccountNumber(e.target.value)}
            />
          </label>
          <label className="field" htmlFor={`${uid}-account-holder`}>
            <span>Atas nama</span>
            <input
              id={`${uid}-account-holder`}
              type="text"
              autoComplete="off"
              value={accountHolder}
              disabled={busy !== null}
              onChange={(e) => setAccountHolder(e.target.value)}
            />
          </label>
        </div>

        <button
          type="button"
          className="btn btn-primary ctrl-payment-save-settings"
          disabled={busy !== null}
          aria-busy={busy === "settings"}
          onClick={() => void saveSettings()}
        >
          {busy === "settings" ? "Menyimpan…" : "Simpan pengaturan"}
        </button>
      </div>

      {/* ---------- Pembayaran masuk ---------- */}
      <div className="ctrl-payment-block" id="pembayaran-masuk">
        <h4 className="ctrl-payment-subtitle">Pembayaran masuk</h4>
        <div
          className="ctrl-payment-filters"
          role="group"
          aria-label="Filter status pembayaran"
        >
          {STATUS_FILTERS.map((filter) => (
            <button
              key={filter.value}
              type="button"
              className={`ctrl-payment-filter${
                statusFilter === filter.value ? " ctrl-payment-filter-selected" : ""
              }`}
              aria-pressed={statusFilter === filter.value}
              onClick={() => setStatusFilter(filter.value)}
            >
              {filter.label}
            </button>
          ))}
        </div>

        {filteredPayments.length === 0 ? (
          <p className="ctrl-payment-note" role="status">
            Tidak ada pembayaran pada filter ini.
          </p>
        ) : (
          <ul className="ctrl-payment-list">
            {filteredPayments.map((payment) => {
              const proofSubmitted = Boolean(
                payment.proof?.submitted || payment.submittedAt,
              );
              const noteId = `${uid}-note-${String(payment.id)}`;
              return (
                <li key={String(payment.id)} className="ctrl-payment-item">
                  <div className="ctrl-payment-item-head">
                    <span className="ctrl-payment-item-user">{payment.username}</span>
                    <span
                      className={`ctrl-payment-status ctrl-payment-status-${payment.status}`}
                    >
                      {statusLabel(payment)}
                    </span>
                  </div>
                  <p className="ctrl-payment-item-meta">
                    {payment.invoiceId} · {payment.planName} ·{" "}
                    {num(payment.durationDays)} hari · {methodLabel(payment.method)}
                  </p>
                  <p className="ctrl-payment-item-amount">
                    {rp(payment.totalAmountIdr)}
                    <span className="ctrl-payment-item-breakdown">
                      {" "}
                      ({rp(payment.amountIdr)} + kode unik {rp(payment.uniqueCode)})
                      {payment.proofDuplicate && (
                        <span className="ctrl-payment-plan-status" role="alert">
                          Bukti sama dengan invoice {payment.proofDuplicate.invoiceId} ({payment.proofDuplicate.status}) — periksa sebelum menyetujui.
                        </span>
                      )}
                    </span>
                  </p>
                  <p className="ctrl-payment-item-meta">
                    Dibuat {fmtDateTime(payment.createdAt)}
                    {payment.expiresAt
                      ? ` · batas bayar ${fmtDateTime(payment.expiresAt)}`
                      : ""}
                  </p>
                  <p className="ctrl-payment-item-meta">
                    {proofSubmitted
                      ? `Bukti terkirim ${fmtDateTime(
                          payment.proof?.submittedAt ?? payment.submittedAt,
                        )}`
                      : "Bukti belum diunggah"}
                    {payment.reviewedAt
                      ? ` · direview ${fmtDateTime(payment.reviewedAt)}`
                      : ""}
                  </p>
                  {payment.status === "approved" && payment.premiumExpiresAt && (
                    <p className="ctrl-payment-item-meta">
                      <CheckIcon className="inline-icon" /> Premium sampai{" "}
                      {fmtDateTime(payment.premiumExpiresAt)}
                    </p>
                  )}
                  {payment.reviewNote?.trim() && (
                    <p className="ctrl-payment-item-meta">
                      Catatan review: {payment.reviewNote}
                    </p>
                  )}

                  <div className="ctrl-payment-actions">
                    {proofSubmitted && (
                      <button
                        type="button"
                        className="btn btn-ghost"
                        disabled={busy !== null}
                        onClick={() => void viewProof(payment)}
                      >
                        <EyeIcon className="inline-icon" /> Lihat bukti
                      </button>
                    )}
                  </div>

                  {payment.status === "pending" && (
                    <div className="ctrl-payment-review">
                      <label className="field" htmlFor={noteId}>
                        <span>Catatan review (wajib bila menolak)</span>
                        <input
                          id={noteId}
                          type="text"
                          autoComplete="off"
                          value={reviewNotes[String(payment.id)] ?? ""}
                          disabled={busy !== null}
                          onChange={(e) =>
                            setReviewNotes((prev) => ({
                              ...prev,
                              [String(payment.id)]: e.target.value,
                            }))
                          }
                        />
                      </label>
                      <div className="ctrl-payment-actions">
                        <button
                          type="button"
                          className="btn btn-primary"
                          disabled={busy !== null || !proofSubmitted}
                          onClick={() => askReview(payment, "approved")}
                        >
                          Setujui
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger-ghost"
                          disabled={busy !== null}
                          onClick={() => askReview(payment, "rejected")}
                        >
                          Tolak
                        </button>
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {proofView &&
        createPortal(
          <div
            className="asset-modal-backdrop ctrl-payment-proof-backdrop"
            role="presentation"
            onClick={() => setProofView(null)}
          >
            <div
              className="asset-modal ctrl-payment-proof-modal"
              role="dialog"
              aria-modal="true"
              aria-label={`Bukti pembayaran ${proofView.payment.invoiceId}`}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="ctrl-payment-proof-head">
                <h4 className="ctrl-payment-subtitle">
                  Bukti {proofView.payment.invoiceId} · {proofView.payment.username}
                </h4>
                <button
                  type="button"
                  className="icon-btn ctrl-payment-proof-close"
                  aria-label="Tutup bukti pembayaran"
                  onClick={() => setProofView(null)}
                >
                  <CloseIcon />
                </button>
              </div>
              <p className="ctrl-payment-item-meta">
                {proofView.payment.planName} · {rp(proofView.payment.totalAmountIdr)}{" "}
                via {methodLabel(proofView.payment.method)}
              </p>
              {proofView.loading && (
                <p className="ctrl-payment-state" role="status">Memuat bukti…</p>
              )}
              {proofView.error && (
                <p className="ctrl-payment-note ctrl-payment-note-error" role="alert">
                  <WarningIcon className="inline-icon" /> {proofView.error}
                </p>
              )}
              {proofView.image && (
                <img
                  className="ctrl-payment-proof-image"
                  src={proofView.image.imageDataUrl}
                  alt={`Bukti pembayaran ${proofView.payment.invoiceId} dari ${proofView.payment.username}`}
                  width={proofView.image.width || undefined}
                  height={proofView.image.height || undefined}
                />
              )}
            </div>
          </div>,
          document.body,
        )}

        </>
      )}

      <ConfirmDialog
        open={confirm !== null}
        heading={confirm?.heading ?? ""}
        message={confirm?.message ?? ""}
        confirmLabel={busy === "confirm" ? "Memproses…" : (confirm?.confirmLabel ?? "")}
        danger={confirm?.danger ?? false}
        busy={busy === "confirm"}
        onCancel={() => setConfirm(null)}
        onConfirm={() => void runConfirm()}
      />
    </section>
  );
}

export default ControlPayments;
