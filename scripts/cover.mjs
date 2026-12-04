// -----------------------------------------------------------------------------
// Generates cover.png (800×534, the store size): a sky-to-green gradient, a
// lawn, a sprinkler head throwing arcs of water drops, and the controller box
// on a wall with its zone lights. Plain Node (zlib), no dependency.
// Run: npm run cover
// -----------------------------------------------------------------------------

import { writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const WIDTH = 800;
const HEIGHT = 534;

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return c >>> 0;
});

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) {
    c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));
const smooth = (edge, distance) => Math.min(1, Math.max(0, edge - distance + 0.5));

const SKY = [12, 34, 58];
const DUSK = [40, 140, 150];
const GRASS = [40, 130, 70];
const DEEP = [20, 80, 45];
const WATER = [150, 215, 255];
const WHITE = [255, 255, 255];
const GREY = [70, 80, 90];
const LED = [90, 200, 250];

/** Distance to the border of a rounded rectangle (negative inside). */
function roundedBox(x, y, cx, cy, halfW, halfH, radius) {
  const qx = Math.abs(x - cx) - halfW + radius;
  const qy = Math.abs(y - cy) - halfH + radius;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - radius;
}

const HEAD = [430, 400];

function pixel(x, y) {
  let color = mix(SKY, DUSK, y / 380);
  // The lawn, a gentle hill.
  const horizon = 380 - 30 * Math.sin((x / WIDTH) * Math.PI);
  if (y > horizon) {
    color = mix(GRASS, DEEP, Math.min(1, (y - horizon) / 160));
    if ((x * 7 + y * 13) % 23 === 0) {
      color = mix(color, DEEP, 0.6);
    }
  }
  // The arcs of water: parabolas from the head, drawn as drops.
  for (const [reach, height] of [
    [-260, 190],
    [-170, 230],
    [170, 230],
    [260, 190],
  ]) {
    const t = (x - HEAD[0]) / reach;
    if (t > 0.04 && t < 1) {
      const arcY = HEAD[1] - 4 * height * t * (1 - t);
      const drop = Math.floor(t * 18) % 2 === 0;
      if (drop) {
        color = mix(color, WATER, smooth(3, Math.abs(y - arcY)) * 0.95);
      }
    }
  }
  // The sprinkler head.
  color = mix(color, GREY, smooth(1, roundedBox(x, y, HEAD[0], HEAD[1] + 14, 14, 18, 5)));
  color = mix(color, WHITE, smooth(1, roundedBox(x, y, HEAD[0], HEAD[1] - 6, 7, 6, 3)) * 0.9);
  // The controller on its wall, with eight zone lights.
  color = mix(color, WHITE, smooth(1, roundedBox(x, y, 130, 170, 70, 95, 14)) * 0.95);
  color = mix(color, SKY, smooth(1, roundedBox(x, y, 130, 135, 48, 30, 8)));
  for (let i = 0; i < 8; i += 1) {
    const cx = 92 + (i % 4) * 25;
    const cy = 200 + Math.floor(i / 4) * 28;
    const d = Math.hypot(x - cx, y - cy);
    color = mix(color, i === 1 ? LED : GREY, smooth(8, d));
  }
  return color;
}

const raw = Buffer.alloc((WIDTH * 3 + 1) * HEIGHT);
for (let y = 0; y < HEIGHT; y += 1) {
  const row = y * (WIDTH * 3 + 1);
  raw[row] = 0;
  for (let x = 0; x < WIDTH; x += 1) {
    const [r, g, b] = pixel(x, y);
    raw.set([r, g, b], row + 1 + x * 3);
  }
}

const header = Buffer.alloc(13);
header.writeUInt32BE(WIDTH, 0);
header.writeUInt32BE(HEIGHT, 4);
header[8] = 8; // bit depth
header[9] = 2; // RGB
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', header),
  chunk('IDAT', deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]);
writeFileSync(new URL('../cover.png', import.meta.url), png);
console.log(`cover.png: ${WIDTH}×${HEIGHT}, ${png.length} bytes`);
