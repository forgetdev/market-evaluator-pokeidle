// Gera os icones da extensao (PNG) sem dependencias: fundo --vao, barras --ouro, ponto --verde.
// Uso: node make-icons.js  ->  src/icons/icon16.png, icon32.png, icon48.png, icon128.png
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const C = {
  fundo: [0x33, 0x20, 0x2b],
  borda: [0x5c, 0x39, 0x48],
  ouro: [0xe2, 0xa9, 0x3f],
  ouroLuz: [0xff, 0xe9, 0xa3],
  verde: [0x6f, 0xd0, 0x8a],
};

// Desenho em coordenadas 0..1; devolve [r,g,b,a] do ponto
function sample(x, y) {
  const r = 0.2; // raio do canto
  const inset = 0.03;
  const inRound = (px, py, x0, y0, x1, y1, rr) => {
    if (px < x0 || px > x1 || py < y0 || py > y1) return false;
    const cx = Math.min(Math.max(px, x0 + rr), x1 - rr);
    const cy = Math.min(Math.max(py, y0 + rr), y1 - rr);
    return (px - cx) ** 2 + (py - cy) ** 2 <= rr * rr;
  };
  if (!inRound(x, y, inset, inset, 1 - inset, 1 - inset, r)) return [0, 0, 0, 0];
  let col = C.fundo;
  if (!inRound(x, y, inset + 0.045, inset + 0.045, 1 - inset - 0.045, 1 - inset - 0.045, r - 0.04)) col = C.borda;
  // tres barras subindo
  const bars = [
    [0.2, 0.62],
    [0.42, 0.45],
    [0.64, 0.26],
  ];
  const w = 0.17;
  const base = 0.8;
  for (const [bx, top] of bars) {
    if (inRound(x, y, bx, top, bx + w, base, 0.03)) col = y < top + 0.06 ? C.ouroLuz : C.ouro;
  }
  // ponto verde (preco justo) acima da barra mais alta
  if ((x - 0.725) ** 2 + (y - 0.15) ** 2 <= 0.075 ** 2) col = C.verde;
  return [...col, 255];
}

function render(size) {
  const ss = 4; // supersampling para borda suave
  const px = Buffer.alloc(size * size * 4);
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      const acc = [0, 0, 0, 0];
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const c = sample((i + (sx + 0.5) / ss) / size, (j + (sy + 0.5) / ss) / size);
          const a = c[3] / 255;
          acc[0] += c[0] * a;
          acc[1] += c[1] * a;
          acc[2] += c[2] * a;
          acc[3] += a;
        }
      }
      const o = (j * size + i) * 4;
      const n = ss * ss;
      const a = acc[3] / n;
      px[o] = a ? Math.round(acc[0] / acc[3]) : 0;
      px[o + 1] = a ? Math.round(acc[1] / acc[3]) : 0;
      px[o + 2] = a ? Math.round(acc[2] / acc[3]) : 0;
      px[o + 3] = Math.round(a * 255);
    }
  }
  return png(size, size, px);
}

function crc32(buf) {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(w, h, rgba) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0; // filtro "none"
    rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bits
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const out = path.join(__dirname, 'src', 'icons');
fs.mkdirSync(out, { recursive: true });
for (const s of [16, 32, 48, 128]) {
  fs.writeFileSync(path.join(out, 'icon' + s + '.png'), render(s));
}
console.log('icones gerados em src/icons');
