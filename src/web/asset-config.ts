/**
 * Konfigurasi aset beranda: satu sumber kebenaran untuk modal Pilih Aset
 * di beranda dan daftar ticker/pair saat tambah bot.
 *
 * Pilihan aset tersimpan per akun di localStorage. Halaman Bot membaca
 * konfigurasi yang sama, jadi pair yang ditawarkan saat buat bot adalah
 * aset yang dipilih/ditampilkan pengguna di beranda — bukan daftar
 * hardcoded terpisah.
 */

// 10 aset populer ditampilkan paling atas di modal Pilih Aset (yang ada di saldo).
export const POPULAR_ASSETS = ["BTC", "ETH", "BNB", "SOL", "XRP", "ADA", "DOGE", "TRX", "LINK", "USDT"];

/** Kunci localStorage konfigurasi aset beranda per akun. */
export function assetConfigStorageKey(accountKey: string): string {
  return `tuyul:testnet-assets:${accountKey}`;
}

/**
 * Baca pilihan aset beranda akun ini.
 * null = belum pernah memilih (perilaku default beranda).
 */
export function readSelectedAssets(accountKey: string): string[] | null {
  try {
    const raw = window.localStorage.getItem(assetConfigStorageKey(accountKey));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((a): a is string => typeof a === "string")
      : null;
  } catch {
    return null;
  }
}

/** Bentuk bot minimal untuk menentukan aset yang sedang dipakai transaksi. */
export interface AssetUsageBot {
  pair: string;
  status: string;
  emergencyStopped?: boolean;
  positionDirection?: "long" | "short" | null;
}

/**
 * Aset yang sedang digunakan transaksi: aset dasar pair bot aktif
 * (bukan stop darurat) atau bot yang posisinya masih terbuka.
 * Aset ini tidak boleh disembunyikan dari beranda. Nilai berupa alasan
 * yang ditampilkan di modal Pilih Aset.
 */
export function lockedAssetReasons(
  bots: readonly AssetUsageBot[],
): Record<string, string> {
  const reasons: Record<string, string> = {};
  for (const bot of bots) {
    const active = bot.status === "aktif" && !bot.emergencyStopped;
    const openPosition = Boolean(bot.positionDirection);
    if (!active && !openPosition) continue;
    const asset = bot.pair.split("/")[0]?.trim().toUpperCase();
    if (!asset) continue;
    const reason = openPosition
      ? "Dipakai transaksi · posisi terbuka"
      : "Dipakai transaksi · bot aktif";
    // Alasan posisi terbuka lebih spesifik, jangan ditimpa bot aktif lain.
    if (!reasons[asset] || openPosition) reasons[asset] = reason;
  }
  return reasons;
}

/** Gabungkan pilihan tersimpan dengan aset terkunci (selalu tercentang). */
export function withLockedAssets(
  selected: readonly string[],
  locked: readonly string[],
): string[] {
  return [...new Set([...selected, ...locked])];
}

/**
 * Batal semua satu kategori: aset kategori itu dilepas, kecuali aset
 * terkunci yang sedang dipakai transaksi tetap tercentang.
 */
export function clearCategorySelection(
  checked: readonly string[],
  category: readonly string[],
  locked: readonly string[],
): string[] {
  const lockedSet = new Set(locked);
  return withLockedAssets(
    checked.filter((a) => !category.includes(a) || lockedSet.has(a)),
    locked,
  );
}

/**
 * Daftar pair untuk form tambah bot dari konfigurasi aset beranda.
 * Aset terpilih menjadi pair `ASET/USDT` (USDT sendiri dilewati karena
 * dia mata uang kuotasi). Belum ada pilihan / pilihan kosong / hanya
 * USDT: pakai default aset populer.
 */
export function pairsFromAssetConfig(selected: string[] | null): string[] {
  const toPairs = (assets: string[]): string[] => [
    ...new Set(
      assets
        .map((a) => a.trim().toUpperCase())
        .filter((a) => /^[A-Z0-9]{2,15}$/.test(a) && a !== "USDT")
        .map((a) => `${a}/USDT`),
    ),
  ];
  const fromConfig = selected ? toPairs(selected) : [];
  return fromConfig.length > 0 ? fromConfig : toPairs(POPULAR_ASSETS);
}
