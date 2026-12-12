'use strict';

// ---------- character width (small wcwidth) ----------
function charWidth(cp) {
  if (cp === 0) return 0;
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if ((cp >= 0x300 && cp <= 0x36f) || (cp >= 0x200b && cp <= 0x200f) || cp === 0xfe0f || cp === 0x20e3) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f680 && cp <= 0x1f6ff) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) return 2;
  return 1;
}

function strWidth(str) {
  let w = 0;
  for (const ch of str) w += charWidth(ch.codePointAt(0));
  return w;
}

/** Truncate `str` to at most `max` columns, adding an ellipsis when cut. */
function truncate(str, max) {
  if (max <= 0) return '';
  if (strWidth(str) <= max) return str;
  let out = '';
  let w = 0;
  for (const ch of str) {
    const cw = charWidth(ch.codePointAt(0));
    if (w + cw > max - 1) break;
    out += ch;
    w += cw;
  }
  return out + '…';
}

/** Truncate keeping the END of the string (useful for paths). */
function truncateLeft(str, max) {
  if (max <= 0) return '';
  if (strWidth(str) <= max) return str;
  const chars = Array.from(str);
  let out = '';
  let w = 0;
  for (let i = chars.length - 1; i >= 0; i--) {
    const cw = charWidth(chars[i].codePointAt(0));
    if (w + cw > max - 1) break;
    out = chars[i] + out;
    w += cw;
  }
  return '…' + out;
}

// ---------- styles (SGR parameter strings) ----------
function hexToRgb(hex) {
  const h = hex.replace('#', '');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

/** Blend two #rrggbb colors: t=0 gives `a`, t=1 gives `b`. */
function mix(a, b, t) {
  const x = hexToRgb(a);
  const y = hexToRgb(b);
  return '#' + x.map((v, i) => Math.round(v + (y[i] - v) * t).toString(16).padStart(2, '0')).join('');
}

const styleCache = new Map();
/**
 * Build an SGR parameter string from a style description.
 * { fg: '#rrggbb', bg: '#rrggbb', bold, dim, italic, underline, inverse }
 */
function sty(s) {
  if (!s) return '';
  const key = JSON.stringify(s);
  let v = styleCache.get(key);
  if (v !== undefined) return v;
  const p = [];
  if (s.bold) p.push('1');
  if (s.dim) p.push('2');
  if (s.italic) p.push('3');
  if (s.underline) p.push('4');
  if (s.inverse) p.push('7');
  if (s.fg) p.push('38;2;' + hexToRgb(s.fg).join(';'));
  if (s.bg) p.push('48;2;' + hexToRgb(s.bg).join(';'));
  v = p.join(';');
  styleCache.set(key, v);
  return v;
}

module.exports = { charWidth, strWidth, truncate, truncateLeft, sty, mix };
