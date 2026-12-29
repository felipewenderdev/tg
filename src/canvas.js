'use strict';

const { charWidth, sty } = require('./util');

/**
 * A grid of cells (char + SGR style). Everything is drawn into a Canvas each
 * frame, then only the rows that changed since the last frame are written to
 * the real terminal.
 */
class Canvas {
  constructor(w, h) {
    this.w = w;
    this.h = h;
    this.chars = new Array(w * h).fill(' ');
    this.styles = new Array(w * h).fill('');
  }

  /** Put a single (possibly wide) character. `style` is an SGR param string. */
  put(x, y, ch, style, width = 1) {
    if (x < 0 || y < 0 || x >= this.w || y >= this.h) return;
    const i = y * this.w + x;
    // overwriting the right half of a wide char: blank its left half
    if (this.chars[i] === '' && x > 0) this.chars[i - 1] = ' ';
    // overwriting the left half of a wide char: blank its right half
    if (x + 1 < this.w && this.chars[i + 1] === '' && width < 2) this.chars[i + 1] = ' ';
    if (width === 2) {
      if (x + 1 >= this.w) { this.chars[i] = ' '; this.styles[i] = style; return; }
      this.chars[i] = ch;
      this.styles[i] = style;
      this.chars[i + 1] = '';
      this.styles[i + 1] = style;
    } else {
      this.chars[i] = ch;
      this.styles[i] = style;
    }
  }

  /** Draw text. `style` may be an SGR string or a style object. Returns the x after the text. */
  text(x, y, str, style = '', maxW = Infinity) {
    const s = typeof style === 'string' ? style : sty(style);
    const limit = Math.min(this.w, x + maxW);
    for (const ch of str) {
      const cw = charWidth(ch.codePointAt(0));
      if (cw === 0) continue;
      if (x + cw > limit) break;
      this.put(x, y, ch, s, cw);
      x += cw;
    }
    return x;
  }

  fill(x, y, w, h, style = '', ch = ' ') {
    const s = typeof style === 'string' ? style : sty(style);
    for (let yy = y; yy < y + h; yy++) {
      for (let xx = x; xx < x + w; xx++) this.put(xx, yy, ch, s);
    }
  }

  /** Drawing functions with x relative to column `ox`, cut at `w` columns. */
  view(ox, w) {
    return {
      text: (x, y, str, style, maxW = Infinity) => this.text(ox + x, y, str, style, Math.min(maxW, w - x)) - ox,
      fill: (x, y, fw, h, style, ch) => this.fill(ox + x, y, Math.min(fw, w - x), h, style, ch),
    };
  }

  /** Serialize one row into a string with SGR sequences. */
  row(y) {
    let out = '';
    let cur = null;
    const base = y * this.w;
    for (let x = 0; x < this.w; x++) {
      const ch = this.chars[base + x];
      if (ch === '') continue;
      const st = this.styles[base + x];
      if (st !== cur) {
        out += st ? '\x1b[0;' + st + 'm' : '\x1b[0m';
        cur = st;
      }
      out += ch;
    }
    return out + '\x1b[0m';
  }
}

module.exports = Canvas;
