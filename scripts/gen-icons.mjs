// Generates the app's favicon/PWA icon set — pure JS rasterizer (pngjs only, no
// native image libs) so it runs anywhere without a build toolchain. Draws the זימנא
// brand mark as it stands in the lockup: a white clock-arc with its five time-dots,
// all filled, on the brand-teal rounded square — and favicon.svg, the same mark in
// teal. Mirrors the inline SVG in the Logo component (src/web/src/ui.jsx).
// Run: node scripts/gen-icons.mjs   (writes into src/web/public/)
import { PNG } from 'pngjs';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const OUT_DIR = new URL('../src/web/public/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
mkdirSync(OUT_DIR, { recursive: true });

const TEAL = [0x2e, 0x4d, 0x56];  // brand teal, matches --color-accent
const WHITE = [0xff, 0xff, 0xff];
const SS = 4; // supersample factor for anti-aliasing

function roundedRectMask(x, y, w, h, r) {
  const cx = Math.min(Math.max(x, r), w - r);
  const cy = Math.min(Math.max(y, r), h - r);
  const dx = x - cx, dy = y - cy;
  return (dx * dx + dy * dy) <= r * r || (x >= r && x <= w - r) || (y >= r && y <= h - r);
}

// The mark, measured in the designer's lockup (brand/lockup.png, 3226x1226): a
// clock arc of radius R around C, drawn from -144.6deg clockwise over the top to
// 34.65deg, flat ends, and five time-dots inside it. Units: 64-box, same numbers as
// the Logo component (src/web/src/ui.jsx). The artwork's line is hair-thin (27 of
// 1050 wide), so the icon keeps the geometry but carries a heavier line and dots —
// otherwise nothing survives at 16 px.
export const MARK = (() => {
  const C = [29.4, 38], R = 28, STROKE = 4, DOT_R = 2.7, A0 = -144.6, A1 = 34.65;
  const at = (ratio, deg) => [C[0] + R * ratio * Math.cos(deg * Math.PI / 180), C[1] + R * ratio * Math.sin(deg * Math.PI / 180)];
  const dots = [[0.5622, -124.5], [0.5203, -88.6], [0.5082, -50.4], [0.5318, -12.8], [0.5801, 22.0]].map(([q, d]) => at(q, d));
  return { C, R, STROKE, DOT_R, A0, A1, start: at(1, A0), end: at(1, A1), dots };
})();
const f2 = (n) => Number(n.toFixed(2));
export const markSvg = (color) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <path d="M${f2(MARK.start[0])} ${f2(MARK.start[1])} A${MARK.R} ${MARK.R} 0 0 1 ${f2(MARK.end[0])} ${f2(MARK.end[1])}" fill="none" stroke="${color}" stroke-width="${MARK.STROKE}"/>
  <g fill="${color}">
${MARK.dots.map(([x, y]) => `    <circle cx="${f2(x)}" cy="${f2(y)}" r="${MARK.DOT_R}"/>`).join('\n')}
  </g>
</svg>
`;

// Pixel → 64-box coordinates; `scale` shrinks the glyph toward the icon centre
// (maskable safe zone).
const toBox = (px, py, size, scale) => [32 + (px / size * 64 - 32) / scale, 32 + (py / size * 64 - 32) / scale];
function markMask(px, py, size, scale) {
  const [x, y] = toBox(px, py, size, scale);
  const dx = x - MARK.C[0], dy = y - MARK.C[1];
  const d = Math.sqrt(dx * dx + dy * dy);
  if (Math.abs(d - MARK.R) <= MARK.STROKE / 2) {
    const ang = (Math.atan2(dy, dx) * 180) / Math.PI;
    if (ang >= MARK.A0 && ang <= MARK.A1) return true;
  }
  for (const [cx, cy] of MARK.dots) if ((x - cx) ** 2 + (y - cy) ** 2 <= MARK.DOT_R ** 2) return true;
  return false;
}

function renderIcon(size, { maskable = false } = {}) {
  const png = new PNG({ width: size, height: size });
  const radiusFrac = maskable ? 0 : 0.22; // maskable: full-bleed bg, safe-zone glyph
  const r = radiusFrac * size;
  const glyphScale = maskable ? 0.82 : 1;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let bgHits = 0, markHits = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const px = x + (sx + 0.5) / SS;
          const py = y + (sy + 0.5) / SS;
          if (roundedRectMask(px, py, size, size, r)) bgHits++;
          if (markMask(px, py, size, glyphScale)) markHits++;
        }
      }
      const total = SS * SS;
      // teal bg → white mark.
      let c = [...TEAL];
      const a = markHits / total;
      c = c.map((v, i) => v * (1 - a) + WHITE[i] * a);
      const idx = (size * y + x) << 2;
      png.data[idx] = c[0];
      png.data[idx + 1] = c[1];
      png.data[idx + 2] = c[2];
      png.data[idx + 3] = Math.round((bgHits / total) * 255);
    }
  }
  return png;
}

const sizes = [
  { name: 'favicon-16.png', size: 16 },
  { name: 'favicon-32.png', size: 32 },
  { name: 'apple-touch-icon.png', size: 180 },
  { name: 'icon-192.png', size: 192 },
  { name: 'icon-512.png', size: 512 },
  { name: 'icon-192-maskable.png', size: 192, maskable: true },
  { name: 'icon-512-maskable.png', size: 512, maskable: true },
];

for (const { name, size, maskable } of sizes) {
  writeFileSync(path.join(OUT_DIR, name), PNG.sync.write(renderIcon(size, { maskable })));
  console.log(`wrote ${name} (${size}x${size}${maskable ? ', maskable' : ''})`);
}
writeFileSync(path.join(OUT_DIR, 'favicon.svg'), markSvg('#2E4D56'));
console.log('wrote favicon.svg');
console.log(`\nIcons written to ${OUT_DIR}`);
