import { deflateSync } from "node:zlib";
import { writeFileSync } from "node:fs";

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const name = Buffer.from(type);
  const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([name, data])));
  return Buffer.concat([length, name, data, crc]);
}
function png(size, pixels) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    pixels.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0)),
  ]);
}
const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));
function roundedRect(x, y, left, top, right, bottom, radius) {
  const cx = Math.max(left + radius, Math.min(x, right - radius));
  const cy = Math.max(top + radius, Math.min(y, bottom - radius));
  return (x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2 && x >= left && x <= right && y >= top && y <= bottom;
}
function ellipse(x, y, cx, cy, rx, ry) {
  return ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1;
}
function segment(x, y, x1, y1, x2, y2, width) {
  const dx = x2 - x1, dy = y2 - y1;
  const t = Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(x - (x1 + t * dx), y - (y1 + t * dy)) <= width / 2;
}
function icon(size) {
  const pixels = Buffer.alloc(size * size * 4);
  const u = size / 64;
  for (let py = 0; py < size; py++) for (let px = 0; px < size; px++) {
    const x = (px + 0.5) / u, y = (py + 0.5) / u;
    let color = [7, 11, 30];
    if (roundedRect(x, y, 7, 7, 57, 57, 14)) color = mix([124, 58, 237], [46, 230, 168], (x + y) / 128);
    if (segment(x, y, 32, 15, 32, 21, 3) || segment(x, y, 23, 17, 26.5, 22, 3) || segment(x, y, 41, 17, 37.5, 22, 3) || ellipse(x, y, 32, 14.5, 2.8, 2.8)) color = [255, 255, 255];
    if (roundedRect(x, y, 17, 23, 47, 46, 10)) color = [255, 255, 255];
    if (ellipse(x, y, 26.5, 34, 3.2, 3.2) || ellipse(x, y, 37.5, 34, 3.2, 3.2)) color = [18, 53, 36];
    if (ellipse(x, y, 26.5, 34, 1.4, 1.4) || ellipse(x, y, 37.5, 34, 1.4, 1.4)) color = [46, 230, 168];
    if (segment(x, y, 27.5, 41, 32, 42.4, 2.3) || segment(x, y, 32, 42.4, 36.5, 41, 2.3)) color = [18, 53, 36];
    const offset = (py * size + px) * 4;
    pixels.set([...color, 255], offset);
  }
  return png(size, pixels);
}
writeFileSync(new URL("../public/icon-192.png", import.meta.url), icon(192));
writeFileSync(new URL("../public/icon-512.png", import.meta.url), icon(512));
writeFileSync(new URL("../public/apple-touch-icon.png", import.meta.url), icon(180));
