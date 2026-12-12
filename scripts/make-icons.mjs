// Draws the ZAVIO app icons (PNG) from the same geometry as web/icons/icon.svg.
// Node built-ins only. Run: node scripts/make-icons.mjs
import fs from 'node:fs';
import zlib from 'node:zlib';

const BG = [0x11, 0x13, 0x12];
const FG = [0x2d, 0xd4, 0xbf];
// "Z" outline on a 512 grid (matches the SVG path).
const Z = [[152, 148], [360, 148], [360, 192], [218, 320], [360, 320], [360, 364], [152, 364], [152, 320], [294, 192], [152, 192]];

const inPoly = (x, y, pts) => {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i], [xj, yj] = pts[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
};
const inRoundRect = (x, y, r) => {
  const cx = Math.min(Math.max(x, r), 512 - r), cy = Math.min(Math.max(y, r), 512 - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
};

function draw(size, { maskable }) {
  const ss = 4, s = 512 / size;
  const glyph = maskable ? Z.map(([x, y]) => [256 + (x - 256) * 0.78, 256 + (y - 256) * 0.78]) : Z;
  const px = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) for (let pxi = 0; pxi < size; pxi++) {
    let bg = 0, fg = 0;
    for (let a = 0; a < ss; a++) for (let b = 0; b < ss; b++) {
      const x = (pxi + (a + 0.5) / ss) * s, y = (py + (b + 0.5) / ss) * s;
      if (!maskable && !inRoundRect(x, y, 112)) continue;
      if (inPoly(x, y, glyph)) fg++; else bg++;
    }
    const n = ss * ss, cov = (bg + fg) / n, o = (py * size + pxi) * 4;
    for (let c = 0; c < 3; c++) px[o + c] = cov ? Math.round((BG[c] * bg + FG[c] * fg) / (bg + fg)) : 0;
    px[o + 3] = Math.round(cov * 255);
  }
  return png(size, px);
}

function png(size, rgba) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

const out = new URL('../web/icons/', import.meta.url);
fs.writeFileSync(new URL('icon-192.png', out), draw(192, { maskable: false }));
fs.writeFileSync(new URL('icon-512.png', out), draw(512, { maskable: false }));
fs.writeFileSync(new URL('icon-maskable-512.png', out), draw(512, { maskable: true }));
console.log('icons written to web/icons/');
