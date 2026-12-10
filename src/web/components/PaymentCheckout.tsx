import { useCallback, useEffect, useId, useRef, useState } from "react";
import { api, ApiError } from "../api";
import { num, rp } from "../format";
import { ConfirmDialog } from "./controls";
import { CheckIcon, CrownIcon, InfoIcon, WarningIcon } from "./icons";

/**
 * Checkout Premium manual: pilih paket + metode (QRIS / transfer bank),
 * buat invoice, bayar persis nominal total (harga + kode unik), lalu
 * unggah bukti pembayaran untuk diverifikasi operator.
 * Kontrak API didefinisikan lokal di file ini (tidak menyentuh types.ts).
 */

type PaymentMethod = "qris" | "bank";
type PaymentStatus = "pending" | "approved" | "rejected" | "cancelled";

interface Payment {
  id: string | number;
  invoiceId: string;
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
}

interface PaymentPlan {
  id: string | number;
  name: string;
  priceIdr: number;
  durationDays: number;
}

interface PaymentConfig {
  available: boolean;
  note: string | null;
  plans: PaymentPlan[];
  methods: {
    qris: { enabled: boolean; configured: boolean };
    bank: {
      enabled: boolean;
      bankName: string | null;
      accountNumber: string | null;
      accountHolder: string | null;
    };
  };
  pending: Payment | null;
  entitlement?: {
    tier?: { key: string; label: string; expiresAt?: string | null };
  } | null;
}

interface QrisImage {
  imageDataUrl: string;
  mime: string;
  width: number;
  height: number;
}

export interface PaymentCheckoutProps {
  onNotice: (msg: string) => void;
  onError: (msg: string) => void;
  onChanged?: () => void;
}

const MAX_PROOF_BYTES = 15 * 1024 * 1024;
const MAX_PROOF_DIMENSION = 1600;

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

function statusLabel(payment: Payment): string {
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
 * Kompres gambar bukti di sisi klien: resize maks 1600px, gambar ulang
 * ke canvas (metadata EXIF dsb. ikut terbuang), keluaran JPEG ~0,78.
 */
async function compressProofImage(file: File): Promise<string> {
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
  const scale = Math.min(1, MAX_PROOF_DIMENSION / Math.max(srcW, srcH));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(srcW * scale));
  canvas.height = Math.max(1, Math.round(srcH * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Browser tidak mendukung pemrosesan gambar.");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  bitmap?.close();
  return canvas.toDataURL("image/jpeg", 0.78);
}

export function PaymentCheckout({ onNotice, onError, onChanged }: PaymentCheckoutProps) {
  const uid = useId().replace(/:/g, "");
  const [config, setConfig] = useState<PaymentConfig | null>(null);
  const [history, setHistory] = useState<Payment[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedPlanId, setSelectedPlanId] = useState<string | number | null>(null);
  const [method, setMethod] = useState<PaymentMethod | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [qrisImage, setQrisImage] = useState<QrisImage | null>(null);
  const [qrisError, setQrisError] = useState<string | null>(null);
  const [qrisLoading, setQrisLoading] = useState(false);
  const [proofPreview, setProofPreview] = useState<string | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const proofInputRef = useRef<HTMLInputElement | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [cfg, list] = await Promise.all([
        api.get<PaymentConfig>("/api/payments/config"),
        api.get<{ items: Payment[] }>("/api/payments"),
      ]);
      setConfig(cfg);
      setHistory(list.items ?? []);
      setSelectedPlanId((prev) =>
        prev !== null && cfg.plans.some((p) => String(p.id) === String(prev))
          ? prev
          : (cfg.plans[0]?.id ?? null),
      );
      setMethod((prev) => {
        if (prev === "qris" && cfg.methods.qris.enabled) return prev;
        if (prev === "bank" && cfg.methods.bank.enabled) return prev;
        if (cfg.methods.qris.enabled) return "qris";
        if (cfg.methods.bank.enabled) return "bank";
        return null;
      });
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "Gagal memuat pembayaran.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const pending =
    config?.pending ?? history.find((p) => p.status === "pending") ?? null;

  // Gambar QRIS hanya dimuat saat ada invoice pending bermetode QRIS.
  const pendingId = pending?.id ?? null;
  const pendingMethod = pending?.method ?? null;
  useEffect(() => {
    if (pendingId === null || pendingMethod !== "qris") {
      setQrisImage(null);
      setQrisError(null);
      return;
    }
    let cancelled = false;
    setQrisLoading(true);
    setQrisError(null);
    api
      .get<QrisImage>("/api/payments/qris-image")
      .then((img) => {
        if (!cancelled) setQrisImage(img);
      })
      .catch((e: unknown) => {
        if (!cancelled) {
          setQrisImage(null);
          setQrisError(
            e instanceof Error ? e.message : "Gambar QRIS gagal dimuat.",
          );
        }
      })
      .finally(() => {
        if (!cancelled) setQrisLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [pendingId, pendingMethod]);

  const createInvoice = async () => {
    if (selectedPlanId === null || method === null || busy) return;
    setBusy("create");
    try {
      await api.post<{ payment: Payment }>("/api/payments", {
        planId: selectedPlanId,
        method,
      });
      onNotice("Invoice dibuat. Bayar persis nominal totalnya, lalu unggah bukti pembayaran.");
      await load();
      onChanged?.();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        // Sudah ada invoice pending: tampilkan yang itu, jangan buat baru.
        const existing = (e.data?.payment ?? null) as Payment | null;
        if (existing) {
          setConfig((prev) => (prev ? { ...prev, pending: existing } : prev));
          setHistory((prev) =>
            prev.some((p) => String(p.id) === String(existing.id))
              ? prev
              : [existing, ...prev],
          );
        }
        onNotice("Kamu sudah punya invoice yang menunggu. Selesaikan atau batalkan invoice itu dulu.");
        await load();
      } else {
        onError(e instanceof Error ? e.message : "Gagal membuat invoice.");
      }
    } finally {
      setBusy(null);
    }
  };

  const cancelPending = async () => {
    if (!pending || busy) return;
    setBusy("cancel");
    try {
      await api.post<{ payment: Payment }>(
        `/api/payments/${encodeURIComponent(String(pending.id))}/cancel`,
        {},
      );
      setConfirmCancel(false);
      setProofPreview(null);
      onNotice("Invoice dibatalkan.");
      await load();
      onChanged?.();
    } catch (e) {
      onError(e instanceof Error ? e.message : "Gagal membatalkan invoice.");
    } finally {
      setBusy(null);
    }
  };

  const copyText = async (text: string, label: string) => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand("copy");
        document.body.removeChild(ta);
        if (!ok) throw new Error("copy gagal");
      }
      onNotice(`${label} disalin.`);
    } catch {
      onError(`Tidak bisa menyalin otomatis. Salin manual: ${text}`);
    }
  };

  const pickProof = async (file: File | undefined) => {
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      onError("Bukti harus berupa gambar (mis. tangkapan layar bukti transfer).");
      return;
    }
    if (file.size > MAX_PROOF_BYTES) {
      onError("Gambar terlalu besar (maksimal 15 MB). Coba gambar yang lebih kecil.");
      return;
    }
    setBusy("proof-prepare");
    try {
      setProofPreview(await compressProofImage(file));
    } catch (e) {
      onError(e instanceof Error ? e.message : "Gambar tidak bisa diproses.");
    } finally {
      setBusy(null);
      if (proofInputRef.current) proofInputRef.current.value = "";
    }
  };

  const sendProof = async () => {
    if (!pending || !proofPreview || busy) return;
    setBusy("proof-send");
    try {
      await api.post<{ payment: Payment }>(
        `/api/payments/${encodeURIComponent(String(pending.id))}/proof`,
        { imageDataUrl: proofPreview },
      );
      setProofPreview(null);
      onNotice("Bukti pembayaran terkirim. Menunggu verifikasi operator.");
      await load();
      onChanged?.();
    } catch (e) {
      onError(e instanceof Error ? e.message : "Gagal mengirim bukti pembayaran.");
    } finally {
      setBusy(null);
    }
  };

  if (loading && !config) {
    return (
      <section className="payment-checkout" aria-label="Pembayaran Premium">
        <p className="payment-state" role="status">Memuat pembayaran…</p>
      </section>
    );
  }

  if (loadError && !config) {
    return (
      <section className="payment-checkout" aria-label="Pembayaran Premium">
        <div className="payment-state payment-state-error" role="alert">
          <p><WarningIcon className="inline-icon" /> {loadError}</p>
          <button type="button" className="btn btn-primary" onClick={() => void load()}>
            Coba lagi
          </button>
        </div>
      </section>
    );
  }

  if (!config) return null;

  const premiumTier =
    config.entitlement?.tier?.key === "premium" ? config.entitlement.tier : null;
  const proofSubmitted = Boolean(pending?.proof?.submitted || pending?.submittedAt);
  const qrisExt = qrisImage?.mime === "image/png" ? "png" : "jpg";

  return (
    <section className="payment-checkout" aria-label="Pembayaran Premium">
      <div className="payment-head">
        <h3 className="payment-title">
          <CrownIcon className="inline-icon" /> Premium
        </h3>
        {premiumTier && (
          <p className="payment-premium-active" role="status">
            <CheckIcon className="inline-icon" /> Premium aktif
            {premiumTier.expiresAt
              ? ` sampai ${fmtDateTime(premiumTier.expiresAt)}`
              : ""}
            .
          </p>
        )}
      </div>

      {pending ? (
        <div className="payment-invoice" aria-label={`Invoice ${pending.invoiceId}`}>
          <p className="payment-invoice-status" role="status">
            {proofSubmitted
              ? "Bukti sudah terkirim — menunggu verifikasi operator."
              : "Invoice menunggu pembayaran."}
          </p>
          <p className="payment-invoice-plan">
            {pending.planName} · {num(pending.durationDays)} hari · {methodLabel(pending.method)}
          </p>
          <p className="payment-total-label">Total yang harus dibayar persis</p>
          <p className="payment-total">{rp(pending.totalAmountIdr)}</p>
          <dl className="payment-breakdown">
            <div className="payment-breakdown-row">
              <dt>Harga paket</dt>
              <dd>{rp(pending.amountIdr)}</dd>
            </div>
            <div className="payment-breakdown-row">
              <dt>Kode unik</dt>
              <dd>{rp(pending.uniqueCode)}</dd>
            </div>
            <div className="payment-breakdown-row">
              <dt>Invoice</dt>
              <dd>{pending.invoiceId}</dd>
            </div>
            <div className="payment-breakdown-row">
              <dt>Batas waktu bayar</dt>
              <dd>{fmtDateTime(pending.expiresAt)}</dd>
            </div>
          </dl>

          {pending.method === "qris" ? (
            <div className="payment-qris">
              {qrisLoading && (
                <p className="payment-state" role="status">Memuat gambar QRIS…</p>
              )}
              {qrisError && !qrisLoading && (
                <p className="payment-note payment-note-error" role="alert">
                  <WarningIcon className="inline-icon" /> Gambar QRIS belum bisa
                  dimuat: {qrisError}
                </p>
              )}
              {qrisImage && (
                <>
                  <img
                    className="payment-qris-image"
                    src={qrisImage.imageDataUrl}
                    alt="Kode QRIS untuk pembayaran Premium"
                    width={qrisImage.width || undefined}
                    height={qrisImage.height || undefined}
                  />
                  <a
                    className="btn btn-ghost payment-download"
                    href={qrisImage.imageDataUrl}
                    download={`qris-${pending.invoiceId}.${qrisExt}`}
                  >
                    Unduh gambar QRIS
                  </a>
                </>
              )}
              <p className="payment-hint">
                Pindai QRIS di atas, lalu bayar persis {rp(pending.totalAmountIdr)}{" "}
                (termasuk kode unik) supaya pembayaranmu mudah dikenali.
              </p>
            </div>
          ) : (
            <div className="payment-bank">
              <dl className="payment-breakdown">
                <div className="payment-breakdown-row">
                  <dt>Bank</dt>
                  <dd>{config.methods.bank.bankName ?? "—"}</dd>
                </div>
                <div className="payment-breakdown-row">
                  <dt>Nomor rekening</dt>
                  <dd>{config.methods.bank.accountNumber ?? "—"}</dd>
                </div>
                <div className="payment-breakdown-row">
                  <dt>Atas nama</dt>
                  <dd>{config.methods.bank.accountHolder ?? "—"}</dd>
                </div>
              </dl>
              <div className="payment-actions">
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={!config.methods.bank.accountNumber}
                  onClick={() =>
                    void copyText(config.methods.bank.accountNumber ?? "", "Nomor rekening")
                  }
                >
                  Salin nomor rekening
                </button>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() =>
                    void copyText(String(pending.totalAmountIdr), "Nominal")
                  }
                >
                  Salin nominal
                </button>
              </div>
              <p className="payment-hint">
                Transfer persis {rp(pending.totalAmountIdr)} (termasuk kode unik)
                supaya pembayaranmu mudah dikenali.
              </p>
            </div>
          )}

          <div className="payment-proof">
            <h4 className="payment-subtitle">Bukti pembayaran</h4>
            {proofSubmitted && !proofPreview && (
              <p className="payment-hint" role="status">
                Bukti terkirim
                {pending.proof?.submittedAt || pending.submittedAt
                  ? ` pada ${fmtDateTime(pending.proof?.submittedAt ?? pending.submittedAt)}`
                  : ""}
                . Kamu masih bisa menggantinya selama invoice menunggu.
              </p>
            )}
            <label className="field payment-proof-field" htmlFor={`${uid}-proof`}>
              <span>{proofSubmitted ? "Ganti bukti (gambar)" : "Unggah bukti (gambar)"}</span>
              <input
                ref={proofInputRef}
                id={`${uid}-proof`}
                type="file"
                accept="image/*"
                disabled={busy !== null}
                onChange={(e) => void pickProof(e.target.files?.[0])}
              />
            </label>
            {busy === "proof-prepare" && (
              <p className="payment-state" role="status">Memproses gambar…</p>
            )}
            {proofPreview && (
              <figure className="payment-proof-preview">
                <img src={proofPreview} alt="Pratinjau bukti pembayaran yang akan dikirim" />
                <figcaption>Periksa dulu gambarnya sebelum dikirim.</figcaption>
              </figure>
            )}
            <div className="payment-actions">
              <button
                type="button"
                className="btn btn-primary"
                disabled={!proofPreview || busy !== null}
                aria-busy={busy === "proof-send"}
                onClick={() => void sendProof()}
              >
                {busy === "proof-send" ? "Mengirim…" : "Kirim bukti"}
              </button>
              <button
                type="button"
                className="btn btn-danger-ghost"
                disabled={busy !== null}
                onClick={() => setConfirmCancel(true)}
              >
                Batalkan invoice
              </button>
            </div>
          </div>
        </div>
      ) : !config.available ? (
        <p className="payment-note" role="status">
          <InfoIcon className="inline-icon" />{" "}
          {config.note?.trim() ||
            "Pembayaran Premium belum tersedia saat ini. Coba lagi nanti."}
        </p>
      ) : (
        <form
          className="payment-form"
          onSubmit={(e) => {
            e.preventDefault();
            void createInvoice();
          }}
        >
          {config.note?.trim() && <p className="payment-note">{config.note}</p>}

          <fieldset className="payment-fieldset">
            <legend className="payment-legend">Pilih paket</legend>
            {config.plans.length === 0 ? (
              <p className="payment-note" role="status">
                Belum ada paket Premium yang bisa dibeli saat ini.
              </p>
            ) : (
              <div className="payment-plan-list" role="radiogroup" aria-label="Pilih paket">
                {config.plans.map((plan) => {
                  const selected = String(selectedPlanId) === String(plan.id);
                  return (
                    <button
                      key={String(plan.id)}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`payment-plan${selected ? " payment-plan-selected" : ""}`}
                      onClick={() => setSelectedPlanId(plan.id)}
                    >
                      <span className="payment-radio-dot" aria-hidden="true" />
                      <span className="payment-plan-main">
                        <span className="payment-plan-name">{plan.name}</span>
                        <span className="payment-plan-duration">
                          {num(plan.durationDays)} hari
                        </span>
                      </span>
                      <span className="payment-plan-price">{rp(plan.priceIdr)}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </fieldset>

          <fieldset className="payment-fieldset">
            <legend className="payment-legend">Metode pembayaran</legend>
            {!config.methods.qris.enabled && !config.methods.bank.enabled ? (
              <p className="payment-note" role="status">
                Belum ada metode pembayaran yang aktif saat ini.
              </p>
            ) : (
              <div className="payment-method-list" role="radiogroup" aria-label="Metode pembayaran">
                {config.methods.qris.enabled && (
                  <button
                    type="button"
                    role="radio"
                    aria-checked={method === "qris"}
                    className={`payment-method${method === "qris" ? " payment-method-selected" : ""}`}
                    onClick={() => setMethod("qris")}
                  >
                    <span className="payment-radio-dot" aria-hidden="true" />
                    <span>QRIS</span>
                  </button>
                )}
                {config.methods.bank.enabled && (
                  <button
                    type="button"
                    role="radio"
                    aria-checked={method === "bank"}
                    className={`payment-method${method === "bank" ? " payment-method-selected" : ""}`}
                    onClick={() => setMethod("bank")}
                  >
                    <span className="payment-radio-dot" aria-hidden="true" />
                    <span>
                      Transfer bank
                      {config.methods.bank.bankName
                        ? ` (${config.methods.bank.bankName})`
                        : ""}
                    </span>
                  </button>
                )}
              </div>
            )}
          </fieldset>

          <button
            type="submit"
            className="btn btn-primary btn-block payment-create"
            disabled={selectedPlanId === null || method === null || busy !== null}
            aria-busy={busy === "create"}
          >
            {busy === "create" ? "Membuat invoice…" : "Buat invoice"}
          </button>
          <p className="payment-hint">
            Nominal akhir ditambah kode unik kecil supaya pembayaranmu mudah
            dikenali saat diverifikasi.
          </p>
        </form>
      )}

      {history.length > 0 && (
        <div className="payment-history">
          <h4 className="payment-subtitle">Riwayat pembayaran</h4>
          <ul className="payment-history-list">
            {history.map((item) => (
              <li key={String(item.id)} className="payment-history-item">
                <div className="payment-history-main">
                  <span className="payment-history-plan">
                    {item.planName} · {num(item.durationDays)} hari
                  </span>
                  <span className="payment-history-meta">
                    {item.invoiceId} · {methodLabel(item.method)} ·{" "}
                    {fmtDateTime(item.createdAt)}
                  </span>
                  {item.status === "approved" && item.premiumExpiresAt && (
                    <span className="payment-history-meta">
                      Premium sampai {fmtDateTime(item.premiumExpiresAt)}
                    </span>
                  )}
                  {item.status === "rejected" && item.reviewNote?.trim() && (
                    <span className="payment-history-meta">
                      Catatan: {item.reviewNote}
                    </span>
                  )}
                </div>
                <div className="payment-history-side">
                  <span className="payment-history-amount">
                    {rp(item.totalAmountIdr)}
                  </span>
                  <span
                    className={`payment-status payment-status-${item.status}`}
                  >
                    {statusLabel(item)}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      <ConfirmDialog
        open={confirmCancel}
        heading="Batalkan invoice?"
        message={
          pending
            ? `Invoice ${pending.invoiceId} sebesar ${rp(pending.totalAmountIdr)} akan dibatalkan. Kalau sudah terlanjur bayar, jangan batalkan — unggah buktinya saja.`
            : ""
        }
        confirmLabel={busy === "cancel" ? "Membatalkan…" : "Ya, batalkan"}
        danger
        busy={busy === "cancel"}
        onCancel={() => setConfirmCancel(false)}
        onConfirm={() => void cancelPending()}
      />
    </section>
  );
}

export default PaymentCheckout;
