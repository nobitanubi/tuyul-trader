/**
 * Kontrol grafik (zoom/mode) posisinya tetap di kiri vertikal:
 * tidak ada drag, pegangan geser, atau posisi tersimpan yang
 * menggesernya. Klik tombol tetap zoom/mode, pinch/pan grafik
 * tetap jalan.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const chart = readFileSync(join(root, "src/web/components/BotActionChart.tsx"), "utf8");
const css = readFileSync(join(root, "src/web/styles.css"), "utf8");
const icons = readFileSync(join(root, "src/web/components/icons.tsx"), "utf8");

describe("kontrol grafik posisi tetap", () => {
  it("selalu di kiri vertikal lewat CSS", () => {
    assert.match(css, /\.chart-zoom-controls \{[^}]*position: absolute; left: 2px; top: 50%; transform: translateY\(-50%\)/);
    assert.match(css, /\.chart-zoom-controls \{[^}]*flex-direction: column/);
  });

  it("tidak ada drag/pegangan/posisi tersimpan penggeser kontrol", () => {
    assert.doesNotMatch(chart, /tuyul:zoom-controls/);
    assert.doesNotMatch(chart, /zoomPos|zoomDrag|suppressZoomClick/);
    assert.doesNotMatch(chart, /GripIcon|chart-zoom-grip|is-dragging/);
    assert.doesNotMatch(css, /chart-zoom-grip|chart-zoom-controls\.is-dragging/);
    assert.doesNotMatch(css, /\.chart-zoom-controls \{[^}]*cursor: grab/);
    assert.doesNotMatch(icons, /GripIcon/);
    // Kontrol tidak menerima style posisi dinamis.
    assert.doesNotMatch(chart, /className="chart-zoom-controls"[^>]*style=/);
  });

  it("klik tombol tetap zoom/mode, pinch/pan grafik tetap ada", () => {
    assert.match(chart, /onClick=\{\(\) => applyZoom\(zoom \* 1\.6\)\}/);
    assert.match(chart, /onClick=\{\(\) => applyZoom\(zoom \/ 1\.6\)\}/);
    assert.match(chart, /saveChartMode\("candle"\)/);
    assert.match(chart, /saveChartMode\("line"\)/);
    assert.match(chart, /pinchRef\.current = \{ dist:/);
    assert.match(chart, /dragRef\.current && zoom > 1/);
  });
});
