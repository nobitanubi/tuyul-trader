export type PaginationItem = number | "ellipsis";

/** Nomor halaman ringkas: beberapa nomor di sekitar halaman aktif + halaman terakhir. */
export function paginationItems(current: number, total: number): PaginationItem[] {
  const last = Math.max(1, total);
  const active = Math.min(Math.max(1, current), last);
  if (last <= 7) return Array.from({ length: last }, (_, i) => i + 1);
  if (active <= 4) return [1, 2, 3, 4, 5, "ellipsis", last];
  if (active >= last - 3) return [1, "ellipsis", last - 4, last - 3, last - 2, last - 1, last];
  return [1, "ellipsis", active - 1, active, active + 1, "ellipsis", last];
}
