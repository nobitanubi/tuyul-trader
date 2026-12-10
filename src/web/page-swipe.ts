/**
 * Swipe kiri/kanan untuk pindah halaman mengikuti urutan nav bawah.
 * Swipe kiri (dx negatif) menuju halaman berikutnya, swipe kanan
 * (dx positif) menuju halaman sebelumnya. Di ujung urutan tidak
 * memutar balik ke ujung lain.
 */
export const PAGE_SWIPE_MIN_DISTANCE_PX = 64;
export const PAGE_SWIPE_MAX_DURATION_MS = 700;
export const PAGE_SWIPE_HORIZONTAL_RATIO = 1.8;

/**
 * Area yang gesturnya milik komponen itu sendiri, bukan swipe halaman:
 * swap kartu bot, pan/zoom grafik, modal/dialog, input/slider/dropdown,
 * deret chip yang bisa digeser horizontal, FAB, prompt install, dan toast.
 */
export const PAGE_SWIPE_EXCLUDED_SELECTOR = [
  ".tutorial-page",
  ".bot-swap-wrap",
  ".bot-swap",
  ".bot-swap-dots",
  ".bot-chart",
  ".bot-chart-svg",
  ".chart-card",
  ".chart",
  ".asset-modal-backdrop",
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[aria-modal="true"]',
  "input",
  "textarea",
  "select",
  '[contenteditable="true"]',
  '[role="slider"]',
  '[role="checkbox"]',
  ".custom-select",
  ".custom-number-field",
  ".custom-checkbox",
  ".chip-row.scroll-x",
  ".fab-create-bot",
  ".pwa-install-prompt",
  ".toast-stack",
].join(", ");

export function isPageSwipeExcludedTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest(PAGE_SWIPE_EXCLUDED_SELECTOR) !== null
  );
}

export function tabForPageSwipe<T extends string>(
  tabs: readonly T[],
  current: T,
  dx: number,
  dy: number,
  durationMs: number,
): T | null {
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(durationMs)) {
    return null;
  }
  if (durationMs < 0 || durationMs > PAGE_SWIPE_MAX_DURATION_MS) return null;
  if (Math.abs(dx) < PAGE_SWIPE_MIN_DISTANCE_PX) return null;
  // Gerakan harus jelas horizontal agar scroll vertikal tidak ikut
  // memindahkan halaman.
  if (Math.abs(dx) < Math.abs(dy) * PAGE_SWIPE_HORIZONTAL_RATIO) return null;

  const index = tabs.indexOf(current);
  if (index < 0) return null;
  const nextIndex = dx < 0 ? index + 1 : index - 1;
  return tabs[nextIndex] ?? null;
}
