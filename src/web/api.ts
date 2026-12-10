/** Dipancarkan saat server menjawab 401 (sesi habis/belum login). App mendengarnya dan kembali ke layar login. */
export const AUTH_EXPIRED_EVENT = "tuyul:auth-expired";

// Endpoint auth yang 401-nya bukan berarti sesi habis: login salah,
// cek sesi, dan kata sandi sekarang yang salah saat ganti kata sandi.
const AUTH_PATHS_WITHOUT_REDIRECT = [
  "/api/auth/login",
  "/api/auth/register",
  "/api/auth/me",
  "/api/auth/change-password",
  "/api/auth/reset-password",
  // Salah kata sandi/kode saat aktivasi 2FA di /ctrl bukan sesi habis.
  "/api/ctrl/totp/setup",
  "/api/ctrl/totp/confirm",
];

/** Error API dengan status + payload server (mis. requiresTotp). */
export class ApiError extends Error {
  status: number;
  data: Record<string, unknown> | null;
  constructor(message: string, status: number, data: Record<string, unknown> | null) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      ...init,
      // Timeout wajib: request polling yang menggantung tanpa batas
      // membuat inFlight polling tidak pernah lepas, sehingga daftar
      // (mis. Riwayat Transaksi) berhenti terupdate sampai refresh.
      signal: init?.signal ?? AbortSignal.timeout(15_000),
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
    });
  } catch (e) {
    throw new Error(
      e instanceof DOMException && e.name === "TimeoutError"
        ? "Server terlalu lama menjawab. Data akan dicoba dimuat ulang otomatis."
        : "Tidak bisa terhubung ke server Tuyul Trader. Periksa koneksi internet, lalu coba lagi.",
    );
  }
  const data = (await res.json().catch(() => null)) as
    | (T & { error?: string })
    | null;
  if (!res.ok) {
    if (
      res.status === 401 &&
      !AUTH_PATHS_WITHOUT_REDIRECT.some((p) => path.startsWith(p))
    ) {
      window.dispatchEvent(new CustomEvent(AUTH_EXPIRED_EVENT));
    }
    throw new ApiError(
      data?.error ?? `Server menjawab ${res.status}. Coba lagi sebentar.`,
      res.status,
      data as Record<string, unknown> | null,
    );
  }
  if (data === null) throw new Error("Respons server kosong / tidak valid.");
  return data;
}

export const api = {
  get: <T>(path: string) => request<T>(path),
  post: <T>(path: string, body?: unknown) =>
    request<T>(path, {
      method: "POST",
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  patch: <T>(path: string, body: unknown) =>
    request<T>(path, { method: "PATCH", body: JSON.stringify(body) }),
  delete: <T>(path: string) => request<T>(path, { method: "DELETE" }),
};
