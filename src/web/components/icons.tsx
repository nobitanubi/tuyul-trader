import type { ReactNode } from "react";

/**
 * Set ikon custom Tuyul Trader: satu gaya visual konsep awal
 * (navy/ungu/mint, rounded, glow halus lewat CSS, stroke seragam).
 * Semua ikon UI memakai komponen di sini, bukan emoji/simbol teks.
 */
export type IconProps = { className?: string };

function Base({ className, children, viewBox = "0 0 24 24" }: IconProps & { children: ReactNode; viewBox?: string }) {
  return (
    <svg
      viewBox={viewBox}
      className={`custom-icon${className ? ` ${className}` : ""}`}
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {children}
    </svg>
  );
}

/** Identitas utama: wajah robot tuyul, antena + mata mint menyala. */
export function RobotIcon({ className }: IconProps) {
  return (
    <svg viewBox="0 0 48 48" className={`custom-icon${className ? ` ${className}` : ""}`} aria-hidden="true" focusable="false">
      <path d="M24 6v6M16 8l3 5M32 8l-3 5" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
      <circle cx="24" cy="6" r="2.6" fill="currentColor" />
      <rect x="8" y="14" width="32" height="24" rx="11" fill="currentColor" />
      <circle cx="18" cy="26" r="3.4" fill="#123524" />
      <circle cx="30" cy="26" r="3.4" fill="#123524" />
      <circle cx="18" cy="26" r="1.5" fill="#2ee6a8" />
      <circle cx="30" cy="26" r="1.5" fill="#2ee6a8" />
      <path d="M19 33c1.6 1.4 8.4 1.4 10 0" fill="none" stroke="#123524" strokeWidth="2.4" strokeLinecap="round" />
    </svg>
  );
}

export function HomeIcon(p: IconProps) {
  return <Base {...p}><path d="M4.5 11.2 12 4l7.5 7.2" /><path d="M6.5 9.8V19a1.5 1.5 0 0 0 1.5 1.5h2.6v-5h2.8v5H16A1.5 1.5 0 0 0 17.5 19V9.8" /><circle cx="12" cy="8.2" r="1" fill="#2ee6a8" stroke="none" /></Base>;
}
export function SwapIcon(p: IconProps) {
  return <Base {...p}><path d="M4 7.5h12.5M13.8 4.7 16.6 7.5l-2.8 2.8" /><path d="M20 16.5H7.5M10.2 13.7l-2.8 2.8 2.8 2.8" /></Base>;
}
export function ChartIcon(p: IconProps) {
  return <Base {...p}><path d="M4 4v15.5h16" /><rect x="7" y="13" width="3" height="5" rx="1" fill="currentColor" stroke="none" opacity=".65" /><rect x="12" y="9.5" width="3" height="8.5" rx="1" fill="currentColor" stroke="none" opacity=".85" /><rect x="17" y="6" width="3" height="12" rx="1" fill="#2ee6a8" stroke="none" /></Base>;
}
export function ProfileIcon(p: IconProps) {
  return <Base {...p}><circle cx="12" cy="8" r="3.8" /><path d="M5 20c1.2-3.7 3.8-5.5 7-5.5s5.8 1.8 7 5.5" /><circle cx="12" cy="8" r="1.1" fill="#2ee6a8" stroke="none" /></Base>;
}
export function EyeIcon(p: IconProps) {
  return <Base {...p}><path d="M2.8 12S6.2 5.8 12 5.8 21.2 12 21.2 12 17.8 18.2 12 18.2 2.8 12 2.8 12Z" /><circle cx="12" cy="12" r="3" /><circle cx="12" cy="12" r="1" fill="#2ee6a8" stroke="none" /></Base>;
}
export function RefreshIcon(p: IconProps) {
  return <Base {...p}><path d="M19.6 12a7.6 7.6 0 1 1-2.2-5.4" /><path d="M19.8 3.8v4.6h-4.6" /></Base>;
}
export function CloseIcon(p: IconProps) {
  return <Base {...p}><path d="m6 6 12 12M18 6 6 18" /></Base>;
}
export function TrendUpIcon(p: IconProps) {
  return <Base {...p}><path d="M4 17.5 9.5 12l3.5 3L19.5 8" /><path d="M14.8 7.8h4.9v4.9" /><circle cx="19.5" cy="8" r="1" fill="#2ee6a8" stroke="none" /></Base>;
}
export function TrendDownIcon(p: IconProps) {
  return <Base {...p}><path d="M4 6.5 9.5 12l3.5-3 6.5 7" /><path d="M14.8 16.2h4.9v-4.9" /></Base>;
}
export function PieIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M12 3.5a8.5 8.5 0 1 0 8.5 8.5H12Z" fill="currentColor" stroke="none" opacity=".9" />
      <path d="M15 3.8A8.5 8.5 0 0 1 20.2 9H15Z" fill="#2ee6a8" stroke="none" />
    </Base>
  );
}
export function SearchIcon(p: IconProps) {
  return <Base {...p}><circle cx="10.8" cy="10.8" r="6.3" /><path d="m15.5 15.5 4.8 4.8" /><circle cx="10.8" cy="10.8" r="1.1" fill="#2ee6a8" stroke="none" /></Base>;
}
export function SlidersIcon(p: IconProps) {
  return <Base {...p}><path d="M4 7h9M17.5 7H20M4 12h3M11.5 12H20M4 17h11M19.5 17H20" /><circle cx="15.2" cy="7" r="2.2" /><circle cx="9.2" cy="12" r="2.2" /><circle cx="17.2" cy="17" r="2.2" /></Base>;
}
export function SortAmountIcon(p: IconProps) {
  return <Base {...p}><path d="M4 6h11M4 11h8M4 16h5" /><path d="M18.5 4.5v13M15.3 14.3l3.2 3.2 3.2-3.2" stroke="#2ee6a8" /></Base>;
}
export function TargetIcon(p: IconProps) {
  return <Base {...p}><circle cx="12" cy="12" r="8.2" /><circle cx="12" cy="12" r="4.6" opacity=".75" /><circle cx="12" cy="12" r="1.4" fill="#2ee6a8" stroke="none" /></Base>;
}
export function ListIcon(p: IconProps) {
  return <Base {...p}><path d="M9 6.5h11M9 12h11M9 17.5h11" /><circle cx="4.8" cy="6.5" r="1.2" fill="currentColor" stroke="none" /><circle cx="4.8" cy="12" r="1.2" fill="#2ee6a8" stroke="none" /><circle cx="4.8" cy="17.5" r="1.2" fill="currentColor" stroke="none" /></Base>;
}
export function DrawdownIcon(p: IconProps) {
  return <Base {...p}><path d="M4 5.5 9 10l3.2-2.6L18 14" /><path d="M18 9.5v4.7h-4.7" /><path d="M4 20h16" opacity=".55" /></Base>;
}
export function ScaleIcon(p: IconProps) {
  return <Base {...p}><path d="M12 4v13M7 20h10M12 6.5H5.5M12 6.5h6.5" /><path d="m5.5 6.5-2.7 5a3.4 3.4 0 0 0 5.4 0Z" /><path d="m18.5 6.5-2.7 5a3.4 3.4 0 0 0 5.4 0Z" /><circle cx="12" cy="4" r="1.1" fill="#2ee6a8" stroke="none" /></Base>;
}
export function ExchangeIcon(p: IconProps) {
  return <Base {...p}><circle cx="12" cy="12" r="8.5" opacity=".7" /><path d="M7.5 9.5h8M13.2 7.2l2.3 2.3-2.3 2.3M16.5 14.5h-8M10.8 12.2l-2.3 2.3 2.3 2.3" /></Base>;
}
export function KeyIcon(p: IconProps) {
  return <Base {...p}><circle cx="8" cy="15.5" r="4.5" /><path d="m11.2 12.3 8-8M16.5 7l3 3M13.8 9.7l2.4 2.4" /><circle cx="8" cy="15.5" r="1.1" fill="#2ee6a8" stroke="none" /></Base>;
}
export function ShieldIcon(p: IconProps) {
  return <Base {...p}><path d="M12 3.5 19 6v5.5c0 4.4-2.9 7.6-7 9-4.1-1.4-7-4.6-7-9V6Z" /><path d="m9 11.8 2.1 2.1L15.4 9.6" stroke="#2ee6a8" /></Base>;
}
export function BellIcon(p: IconProps) {
  return <Base {...p}><path d="M6 16.5v-5a6 6 0 0 1 12 0v5l1.4 2.6H4.6Z" /><path d="M10 21a2.2 2.2 0 0 0 4 0" /><circle cx="17.8" cy="5.2" r="1.4" fill="#2ee6a8" stroke="none" /></Base>;
}
export function WarningIcon(p: IconProps) {
  return <Base {...p}><path d="M12 4 21 19.5H3Z" /><path d="M12 10v4.2" /><circle cx="12" cy="17" r="1" fill="currentColor" stroke="none" /></Base>;
}
export function GlobeIcon(p: IconProps) {
  return <Base {...p}><circle cx="12" cy="12" r="8.5" /><path d="M3.5 12h17M12 3.5c2.4 2.3 3.6 5.2 3.6 8.5s-1.2 6.2-3.6 8.5c-2.4-2.3-3.6-5.2-3.6-8.5S9.6 5.8 12 3.5Z" /></Base>;
}
export function HelpIcon(p: IconProps) {
  return <Base {...p}><circle cx="12" cy="12" r="8.5" /><path d="M9.8 9.4A2.4 2.4 0 1 1 12 12.2v1" /><circle cx="12" cy="16.8" r="1" fill="#2ee6a8" stroke="none" /></Base>;
}
export function InfoIcon(p: IconProps) {
  return <Base {...p}><circle cx="12" cy="12" r="8.5" /><path d="M12 11v5.2" /><circle cx="12" cy="7.8" r="1.1" fill="#2ee6a8" stroke="none" /></Base>;
}
export function LogoutIcon(p: IconProps) {
  return <Base {...p}><path d="M14 4.5H7A2.5 2.5 0 0 0 4.5 7v10A2.5 2.5 0 0 0 7 19.5h7" /><path d="M10.5 12h9M16.8 8.8 20 12l-3.2 3.2" /></Base>;
}
export function ChevronRightIcon(p: IconProps) {
  return <Base {...p}><path d="m9 5 7 7-7 7" /></Base>;
}
export function ChevronLeftIcon(p: IconProps) {
  return <Base {...p}><path d="m15 5-7 7 7 7" /></Base>;
}
export function CrownIcon(p: IconProps) {
  return <Base {...p}><path d="m4 17-1.2-8.2L8 12l4-6.5L16 12l5.2-3.2L20 17Z" /><path d="M5 20h14" /><circle cx="12" cy="4.2" r="1" fill="#2ee6a8" stroke="none" /></Base>;
}
export function PlusIcon(p: IconProps) {
  return <Base {...p}><path d="M12 5v14M5 12h14" /></Base>;
}
export function MinusIcon(p: IconProps) {
  return <Base {...p}><path d="M5 12h14" /></Base>;
}
/** Mode grafik garis biasa. */
export function LineChartIcon(p: IconProps) {
  return <Base {...p}><path d="M4 4v15.5h16" opacity=".55" /><path d="m5 15.5 4.5-4.5 3.5 3L18.5 8" stroke="#2ee6a8" /><circle cx="18.5" cy="8" r="1.2" fill="#2ee6a8" stroke="none" /></Base>;
}
/** Mode grafik candlestick. */
export function CandleChartIcon(p: IconProps) {
  return (
    <Base {...p}>
      <path d="M7.5 4v3M7.5 16v4M16.5 3v4M16.5 15v5" />
      <rect x="5" y="7" width="5" height="9" rx="1" fill="#fb7185" stroke="none" />
      <rect x="14" y="7" width="5" height="8" rx="1" fill="#2ee6a8" stroke="none" />
    </Base>
  );
}
export function CheckIcon(p: IconProps) {
  return <Base {...p}><path d="m4.5 12.5 5 5L19.5 7" /></Base>;
}
export function PauseIcon(p: IconProps) {
  return <Base {...p}><rect x="6" y="5" width="4" height="14" rx="1.4" fill="currentColor" stroke="none" /><rect x="14" y="5" width="4" height="14" rx="1.4" fill="currentColor" stroke="none" /></Base>;
}
export function PlayIcon(p: IconProps) {
  return <Base {...p}><path d="M8 5.5v13l11-6.5Z" fill="currentColor" stroke="none" /></Base>;
}
export function StopIcon(p: IconProps) {
  return <Base {...p}><circle cx="12" cy="12" r="8.5" /><path d="M6.2 6.2 17.8 17.8" /></Base>;
}
export function StatusDotIcon(p: IconProps) {
  return (
    <svg viewBox="0 0 24 24" className={`custom-icon${p.className ? ` ${p.className}` : ""}`} aria-hidden="true" focusable="false">
      <circle cx="12" cy="12" r="5" fill="currentColor" />
      <circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" strokeWidth="1.6" opacity=".45" />
    </svg>
  );
}

/** Penanda aksi grafik: bentuk SVG custom, bukan karakter teks. */
export type ChartAction = "buy" | "sell" | "hold" | "pause" | "stop";
export function ChartMarkerIcon({ action, className }: { action: ChartAction; className?: string }) {
  const cls = `custom-icon chart-marker-icon${className ? ` ${className}` : ""}`;
  if (action === "buy") return <svg viewBox="0 0 24 24" className={cls} aria-hidden="true"><path d="M12 4.5 20 19H4Z" fill="currentColor" /></svg>;
  if (action === "sell") return <svg viewBox="0 0 24 24" className={cls} aria-hidden="true"><path d="M12 19.5 4 5h16Z" fill="currentColor" /></svg>;
  if (action === "hold") return <svg viewBox="0 0 24 24" className={cls} aria-hidden="true"><circle cx="12" cy="12" r="6.5" fill="currentColor" /></svg>;
  if (action === "pause") return <svg viewBox="0 0 24 24" className={cls} aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1.4" fill="currentColor" /><rect x="14" y="5" width="4" height="14" rx="1.4" fill="currentColor" /></svg>;
  return <svg viewBox="0 0 24 24" className={cls} aria-hidden="true"><rect x="5.5" y="5.5" width="13" height="13" rx="2.5" fill="currentColor" /></svg>;
}

/** Bentuk penanda di dalam SVG grafik (koordinat pusat x,y). */
export function ChartMarkerShape({ action, x, y, className }: { action: ChartAction; x: number; y: number; className?: string }) {
  const cls = `chart-marker${className ? ` ${className}` : ""}`;
  if (action === "buy") return <path d={`M${x} ${y - 5} L${x + 4.6} ${y + 3.6} H${x - 4.6} Z`} className={cls} />;
  if (action === "sell") return <path d={`M${x} ${y + 5} L${x - 4.6} ${y - 3.6} H${x + 4.6} Z`} className={cls} />;
  if (action === "hold") return <circle cx={x} cy={y} r="3.4" className={cls} />;
  if (action === "pause") return (<g className={cls}><rect x={x - 4.2} y={y - 4.6} width="3" height="9.2" rx="1.2" /><rect x={x + 1.2} y={y - 4.6} width="3" height="9.2" rx="1.2" /></g>);
  return <rect x={x - 4} y={y - 4} width="8" height="8" rx="1.8" className={cls} />;
}
