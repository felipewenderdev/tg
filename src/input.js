'use strict';

/**
 * Splits raw stdin data into tokens:
 *   { type: 'key',   raw, name }
 *   { type: 'paste', text }
 *   { type: 'mouse', raw, b, x, y, release }      (SGR 1006 mouse, 0-based x/y)
 *   { type: 'focus', focused }
 *   { type: 'da', params }                         (reply to a Device Attributes query)
 *
 * Windows Terminal + Node (raw VT input mode) deliver plain VT sequences, so a
 * small tokenizer is enough.
 */

const NAMED = {
  '\x1b[A': 'up', '\x1b[B': 'down', '\x1b[C': 'right', '\x1b[D': 'left',
  '\x1bOA': 'up', '\x1bOB': 'down', '\x1bOC': 'right', '\x1bOD': 'left',
  '\x1b[H': 'home', '\x1b[F': 'end', '\x1bOH': 'home', '\x1bOF': 'end',
  '\x1b[1~': 'home', '\x1b[4~': 'end',
  '\x1b[2~': 'insert', '\x1b[3~': 'delete',
  '\x1b[5~': 'pageup', '\x1b[6~': 'pagedown',
  '\x1b[5;5~': 'ctrl+pageup', '\x1b[6;5~': 'ctrl+pagedown',
  '\x1b[5;2~': 'shift+pageup', '\x1b[6;2~': 'shift+pagedown',
  '\x1b[1;3A': 'alt+up', '\x1b[1;3B': 'alt+down', '\x1b[1;3C': 'alt+right', '\x1b[1;3D': 'alt+left',
  '\x1b[1;4A': 'alt+shift+up', '\x1b[1;4B': 'alt+shift+down',
  '\x1b[1;5A': 'ctrl+up', '\x1b[1;5B': 'ctrl+down', '\x1b[1;5C': 'ctrl+right', '\x1b[1;5D': 'ctrl+left',
  '\x1b[1;2A': 'shift+up', '\x1b[1;2B': 'shift+down',
  '\x1bOP': 'f1', '\x1b[11~': 'f1', '\x1bOQ': 'f2', '\x1b[12~': 'f2',
  '\x1b[Z': 'shift+tab',
  '\r': 'enter', '\n': 'enter', '\t': 'tab', '\x7f': 'backspace', '\b': 'ctrl+backspace',
  '\x1b': 'escape', '\x1b\x7f': 'alt+backspace',
};

function keyName(raw) {
  if (NAMED[raw]) return NAMED[raw];
  if (raw.length === 1) {
    const c = raw.charCodeAt(0);
    if (c >= 1 && c <= 26) return 'ctrl+' + String.fromCharCode(c + 96);
    return raw; // printable
  }
  if (raw[0] === '\x1b' && raw.length >= 2 && raw[1] !== '[' && raw[1] !== 'O') {
    const rest = raw.slice(1);
    if (Array.from(rest).length === 1) return 'alt+' + rest;
  }
  return raw;
}

class InputParser {
  constructor(onToken) {
    this.onToken = onToken;
    this.buf = '';
    this.pasting = null; // accumulated paste text when inside bracketed paste
    this.timer = null;
  }

  feed(data) {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.buf += data;
    this._drain(false);
  }

  _emitKey(raw) { this.onToken({ type: 'key', raw, name: keyName(raw) }); }

  _drain(flush) {
    let b = this.buf;
    while (b.length) {
      // ---- inside a bracketed paste ----
      if (this.pasting !== null) {
        const end = b.indexOf('\x1b[201~');
        if (end === -1) {
          // keep a tail in case the end marker is split across chunks
          const keep = Math.min(b.length, 5);
          this.pasting += b.slice(0, b.length - keep);
          b = b.slice(b.length - keep);
          if (flush) { this.pasting += b; b = ''; }
          break;
        }
        this.pasting += b.slice(0, end);
        this.onToken({ type: 'paste', text: this.pasting });
        this.pasting = null;
        b = b.slice(end + 6);
        continue;
      }

      const ch = b[0];
      if (ch !== '\x1b') {
        const cp = b.codePointAt(0);
        const len = cp > 0xffff ? 2 : 1;
        this._emitKey(b.slice(0, len));
        b = b.slice(len);
        continue;
      }

      // ---- escape sequences ----
      if (b.length === 1) {
        if (flush) { this._emitKey('\x1b'); b = ''; }
        break;
      }
      const next = b[1];
      if (next === '[') {
        let i = 2;
        while (i < b.length) {
          const c = b.charCodeAt(i);
          if (c >= 0x40 && c <= 0x7e) break;
          i++;
        }
        if (i >= b.length) {
          if (flush || b.length > 64) { this._emitKey(b); b = ''; }
          break;
        }
        const seq = b.slice(0, i + 1);
        b = b.slice(i + 1);
        if (seq === '\x1b[200~') { this.pasting = ''; continue; }
        if (seq === '\x1b[I') { this.onToken({ type: 'focus', focused: true }); continue; }
        if (seq === '\x1b[O') { this.onToken({ type: 'focus', focused: false }); continue; }
        const da = /^\x1b\[\?([\d;]*)c$/.exec(seq);
        if (da) { this.onToken({ type: 'da', params: da[1].split(';').map(Number) }); continue; }
        const m = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/.exec(seq);
        if (m) {
          this.onToken({
            type: 'mouse', raw: seq, b: +m[1], x: +m[2] - 1, y: +m[3] - 1, release: m[4] === 'm',
          });
          continue;
        }
        this._emitKey(seq);
        continue;
      }
      if (next === 'O') {
        if (b.length < 3) {
          if (flush) { this._emitKey(b); b = ''; }
          break;
        }
        this._emitKey(b.slice(0, 3));
        b = b.slice(3);
        continue;
      }
      if (next === ']') {
        // OSC (unexpected on input) - swallow up to BEL / ST
        const bel = b.indexOf('\x07');
        const st = b.indexOf('\x1b\\', 2);
        let end = -1;
        if (bel !== -1 && (st === -1 || bel < st)) end = bel + 1;
        else if (st !== -1) end = st + 2;
        if (end === -1) { if (flush) b = ''; break; }
        b = b.slice(end);
        continue;
      }
      if (next === '\x1b') {
        // lone ESC followed by another sequence
        this._emitKey('\x1b');
        b = b.slice(1);
        continue;
      }
      // Alt + character
      const cp = b.codePointAt(1);
      const len = cp > 0xffff ? 2 : 1;
      this._emitKey(b.slice(0, 1 + len));
      b = b.slice(1 + len);
    }
    this.buf = b;
    if (b.length && !flush) {
      this.timer = setTimeout(() => { this.timer = null; this._drain(true); }, 25);
    }
  }
}

module.exports = { InputParser, keyName };
