import { useMemo } from "react";
import { encodeQR } from "qr";

/**
 * QR dibuat sepenuhnya di browser dari nilai yang diberikan.
 * Nilai (termasuk secret 2FA) tidak dikirim ke layanan eksternal.
 */
export function QrCode({ value, label }: { value: string; label: string }) {
  const modules = useMemo(
    () => encodeQR(value, "raw", { ecc: "medium", border: 2 }),
    [value],
  );
  const size = modules.length;
  const path = useMemo(
    () =>
      modules
        .flatMap((row, y) =>
          row.flatMap((filled, x) => (filled ? [`M${x} ${y}h1v1h-1z`] : [])),
        )
        .join(""),
    [modules],
  );

  return (
    <svg
      className="qr-code"
      viewBox={`0 0 ${size} ${size}`}
      role="img"
      aria-label={label}
      shapeRendering="crispEdges"
    >
      <rect width={size} height={size} fill="#fff" />
      <path d={path} fill="#111827" />
    </svg>
  );
}
