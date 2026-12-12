'use strict';

/**
 * Agent logos as Sixel images (Windows Terminal 1.22+ and other Sixel
 * terminals). PNGs in assets/icons are decoded here (no dependencies), scaled
 * to the size of a few cells and encoded as Sixel, with the cell background
 * blended into semi-transparent edges.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ICON_DIR = path.join(__dirname, '..', 'assets', 'icons');

// Sixel pixels per cell. Windows Terminal maps images onto a virtual 10x20
// cell (like the VT340), whatever the font size.
const CELL_W = 10;
const CELL_H = 20;

// ---------------------------------------------------------------- PNG
/** Decodes an 8-bit, non-interlaced PNG into { w, h, rgba }. Returns null otherwise. */
function decodePng(buf) {
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  let i = 8;
  let w = 0, h = 0, depth = 0, type = 0, interlace = 0;
  let palette = null, trns = null;
  const idat = [];
  while (i + 8 <= buf.length) {
    const len = buf.readUInt32BE(i);
    const kind = buf.toString('ascii', i + 4, i + 8);
    const data = buf.subarray(i + 8, i + 8 + len);
    if (kind === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      depth = data[8]; type = data[9]; interlace = data[12];
    } else if (kind === 'PLTE') palette = data;
    else if (kind === 'tRNS') trns = data;
    else if (kind === 'IDAT') idat.push(data);
    else if (kind === 'IEND') break;
    i += 12 + len;
  }
  if (depth !== 8 || interlace || !w || !h) return null;
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type];
  if (!channels) return null;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * channels;
  const px = Buffer.alloc(stride * h);
  // undo the per-row filters
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? px[dst + x - channels] : 0;
      const b = y ? px[dst - stride + x] : 0;
      const c = x >= channels && y ? px[dst - stride + x - channels] : 0;
      let v = raw[src + x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      px[dst + x] = v & 255;
    }
  }
  const rgba = Buffer.alloc(w * h * 4);
  for (let p = 0; p < w * h; p++) {
    let r, g, b, a = 255;
    if (type === 3) {
      const k = px[p];
      r = palette[k * 3]; g = palette[k * 3 + 1]; b = palette[k * 3 + 2];
      if (trns && k < trns.length) a = trns[k];
    } else if (type === 0 || type === 4) {
      r = g = b = px[p * channels];
      if (type === 4) a = px[p * 2 + 1];
    } else {
      r = px[p * channels]; g = px[p * channels + 1]; b = px[p * channels + 2];
      if (type === 6) a = px[p * 4 + 3];
    }
    rgba[p * 4] = r; rgba[p * 4 + 1] = g; rgba[p * 4 + 2] = b; rgba[p * 4 + 3] = a;
  }
  return { w, h, rgba };
}

/** Area-average downscale (premultiplied alpha) to tw x th. */
function resize(img, tw, th) {
  const out = Buffer.alloc(tw * th * 4);
  const sx = img.w / tw;
  const sy = img.h / th;
  for (let y = 0; y < th; y++) {
    const y0 = y * sy, y1 = y0 + sy;
    for (let x = 0; x < tw; x++) {
      const x0 = x * sx, x1 = x0 + sx;
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let yy = Math.floor(y0); yy < Math.ceil(y1); yy++) {
        const wy = Math.min(y1, yy + 1) - Math.max(y0, yy);
        for (let xx = Math.floor(x0); xx < Math.ceil(x1); xx++) {
          const wgt = wy * (Math.min(x1, xx + 1) - Math.max(x0, xx));
          const k = (Math.min(img.h - 1, yy) * img.w + Math.min(img.w - 1, xx)) * 4;
          const al = img.rgba[k + 3] * wgt;
          r += img.rgba[k] * al; g += img.rgba[k + 1] * al; b += img.rgba[k + 2] * al;
          a += al; n += wgt;
        }
      }
      const o = (y * tw + x) * 4;
      if (a > 0) { out[o] = r / a; out[o + 1] = g / a; out[o + 2] = b / a; }
      out[o + 3] = n ? a / n : 0;
    }
  }
  return { w: tw, h: th, rgba: out };
}

// ---------------------------------------------------------------- Sixel
function hexToRgb(hex) {
  const h = hex.replace('#', '');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

/**
 * Encodes an RGBA image as a Sixel string, blended over `bg` (#rrggbb).
 * Pixels below ~10% alpha stay transparent, unless `opaque`: then they are
 * painted `bg` (Windows Terminal shows transparent pixels with the default
 * background, not the cell's).
 */
function encodeSixel(img, bg, opaque = false) {
  const [br, bgg, bb] = hexToRgb(bg || '#000000');
  const { w, h, rgba } = img;
  const idx = new Int16Array(w * h).fill(-1);
  const colors = new Map(); // quantized key -> register
  const regs = [];
  for (const shift of [3, 4, 5]) { // fewer levels until the palette fits 255 registers
    colors.clear(); regs.length = 0;
    let ok = true;
    for (let p = 0; p < w * h && ok; p++) {
      let a = rgba[p * 4 + 3] / 255;
      if (a < 0.1) {
        if (!opaque) { idx[p] = -1; continue; }
        a = 0;
      }
      const r = Math.round(rgba[p * 4] * a + br * (1 - a));
      const g = Math.round(rgba[p * 4 + 1] * a + bgg * (1 - a));
      const b = Math.round(rgba[p * 4 + 2] * a + bb * (1 - a));
      const key = ((r >> shift) << 16) | ((g >> shift) << 8) | (b >> shift);
      let k = colors.get(key);
      if (k === undefined) {
        if (regs.length >= 255) { ok = false; break; }
        k = regs.length;
        colors.set(key, k);
        regs.push([r, g, b]);
      }
      idx[p] = k;
    }
    if (ok) break;
  }
  let out = '\x1bP0;1;0q"1;1;' + w + ';' + h;
  regs.forEach(([r, g, b], k) => {
    out += '#' + k + ';2;' + Math.round(r / 2.55) + ';' + Math.round(g / 2.55) + ';' + Math.round(b / 2.55);
  });
  for (let y0 = 0; y0 < h; y0 += 6) {
    const used = new Set();
    for (let y = y0; y < Math.min(h, y0 + 6); y++) for (let x = 0; x < w; x++) if (idx[y * w + x] >= 0) used.add(idx[y * w + x]);
    let band = '';
    for (const k of used) {
      let row = '';
      let prev = '', run = 0;
      const flush = () => {
        if (!run) return;
        row += run > 3 ? '!' + run + prev : prev.repeat(run);
      };
      for (let x = 0; x < w; x++) {
        let bits = 0;
        for (let j = 0; j < 6 && y0 + j < h; j++) if (idx[(y0 + j) * w + x] === k) bits |= 1 << j;
        const ch = String.fromCharCode(63 + bits);
        if (ch === prev) run++;
        else { flush(); prev = ch; run = 1; }
      }
      if (prev !== '?') flush(); // trailing blanks need not be sent
      band += (band ? '$' : '') + '#' + k + row;
    }
    out += band + (y0 + 6 < h ? '-' : '');
  }
  return out + '\x1b\\';
}

// ---------------------------------------------------------------- icons
const sources = new Map(); // id -> decoded image | null
const encoded = new Map(); // id:cols:rows:bg -> sixel string | null

/** True when assets/icons has a logo for `id`. */
function hasIcon(id) {
  return !!source(id);
}

function source(id) {
  if (!sources.has(id)) {
    let img = null;
    try { img = decodePng(fs.readFileSync(path.join(ICON_DIR, id + '.png'))); } catch { /* no logo */ }
    sources.set(id, img);
  }
  return sources.get(id);
}

/**
 * Sixel image of the logo `id`, covering cols x rows cells over `bg`; with
 * `opaque`, the whole area is painted (see encodeSixel). Null when there is no logo.
 */
function icon(id, cols, rows, bg, opaque = false) {
  const key = id + ':' + cols + ':' + rows + ':' + bg + ':' + opaque;
  if (encoded.has(key)) return encoded.get(key);
  const src = source(id);
  let s = null;
  if (src) {
    // fit inside the cells, centered, with a small margin
    const W = cols * CELL_W, H = rows * CELL_H;
    const side = Math.round(Math.min(W, H) * 0.9);
    const scaled = resize(src, side, side);
    const canvas = { w: W, h: H, rgba: Buffer.alloc(W * H * 4) };
    const ox = Math.floor((W - side) / 2), oy = Math.floor((H - side) / 2);
    for (let y = 0; y < side; y++) {
      scaled.rgba.copy(canvas.rgba, ((oy + y) * W + ox) * 4, y * side * 4, (y + 1) * side * 4);
    }
    s = encodeSixel(canvas, bg, opaque);
  }
  encoded.set(key, s);
  return s;
}

module.exports = { decodePng, resize, encodeSixel, icon, hasIcon };
