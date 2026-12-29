'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const T = require('./theme');
const { sty, truncate, truncateLeft, strWidth } = require('./util');
const { AGENTS } = require('./agents');

const S = {};
T.onThemeChange(() => Object.assign(S, {
  bg: sty({ bg: T.dialogBg, fg: T.dialogFg }),
  border: sty({ bg: T.dialogBg, fg: T.dialogBorder }),
  title: sty({ bg: T.dialogBg, fg: T.dialogFg }),
  label: sty({ bg: T.dialogBg, fg: T.sidebarDim }),
  labelFocus: sty({ bg: T.dialogBg, fg: T.accent, bold: true }),
  opt: sty({ bg: T.dialogBg, fg: T.sidebarDim }),
  optSel: sty({ bg: T.dialogSel, fg: T.textBright, bold: true }),
  optSelBlur: sty({ bg: T.dialogBg, fg: T.dialogFg, bold: true, underline: true }),
  input: sty({ bg: T.inputBg, fg: T.textBright }),
  inputDim: sty({ bg: T.inputBg, fg: T.sidebarDim, italic: true }),
  hint: sty({ bg: T.dialogBg, fg: T.sidebarDim }),
  key: sty({ bg: T.dialogBg, fg: T.yellow }),
  error: sty({ bg: T.dialogBg, fg: T.red }),
}));

function box(c, w, h, title, top = null) {
  const x = Math.max(0, Math.floor((c.w - w) / 2));
  const y = top === null ? Math.max(0, Math.floor((c.h - h) / 2)) : top;
  c.fill(x, y, w, h, S.bg);
  c.text(x, y, '╭' + '─'.repeat(w - 2) + '╮', S.border);
  for (let i = 1; i < h - 1; i++) {
    c.text(x, y + i, '│', S.border);
    c.text(x + w - 1, y + i, '│', S.border);
  }
  c.text(x, y + h - 1, '╰' + '─'.repeat(w - 2) + '╯', S.border);
  if (title) c.text(x + 2, y, ' ' + title + ' ', S.title);
  return { x, y };
}

/** Draws "key desc  key desc" hints. */
function hints(c, x, y, list, maxW) {
  const end = x + maxW;
  for (const [k, d] of list) {
    if (x + strWidth(k) + strWidth(d) + 1 > end) break;
    x = c.text(x, y, k, S.key);
    x = c.text(x, y, ' ' + d + '  ', S.hint);
  }
}

function isPrintable(tok) {
  return tok.type === 'key' && tok.raw.length >= 1 && tok.raw[0] !== '\x1b' && tok.raw.charCodeAt(0) >= 32 && tok.raw !== '\x7f';
}

// ------------------------------------------------------------------ text field
class TextField {
  constructor(value = '', placeholder = '') { this.value = value; this.placeholder = placeholder; }
  key(tok) {
    if (tok.type === 'paste') { this.value += tok.text.replace(/[\r\n]+/g, ' '); return true; }
    if (tok.name === 'backspace') { this.value = Array.from(this.value).slice(0, -1).join(''); return true; }
    if (tok.name === 'ctrl+backspace' || tok.name === 'alt+backspace' || tok.name === 'ctrl+w') {
      this.value = this.value.replace(/[^\s\\/]*[\s\\/]?$/, ''); return true;
    }
    if (tok.name === 'ctrl+u') { this.value = ''; return true; }
    if (isPrintable(tok)) { this.value += tok.raw; return true; }
    return false;
  }
  draw(c, x, y, w, focused) {
    c.fill(x, y, w, 1, S.input);
    if (!this.value) {
      c.text(x + 1, y, truncate(this.placeholder, w - 2), S.inputDim);
      return focused ? { x: x + 1, y } : null;
    }
    const shown = truncateLeft(this.value, w - 3);
    c.text(x + 1, y, shown, S.input);
    return focused ? { x: x + 1 + strWidth(shown), y } : null;
  }
}

function expandHome(p) {
  if (p === '~' || p.startsWith('~\\') || p.startsWith('~/')) return path.join(os.homedir(), p.slice(1));
  return p;
}

function completeDir(value) {
  const v = expandHome(value);
  const endsSep = /[\\/]$/.test(v);
  const dir = endsSep ? v : path.dirname(v);
  const prefix = endsSep ? '' : path.basename(v);
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.toLowerCase().startsWith(prefix.toLowerCase()))
      .map((e) => e.name);
  } catch { return value; }
  if (!entries.length) return value;
  if (entries.length === 1) return path.join(dir, entries[0]) + path.sep;
  let common = entries[0];
  for (const e of entries) {
    let i = 0;
    while (i < common.length && i < e.length && common[i].toLowerCase() === e[i].toLowerCase()) i++;
    common = common.slice(0, i);
  }
  return common.length > prefix.length ? path.join(dir, common) : value;
}

// ------------------------------------------------------------------ new tab
class NewTabDialog {
  /** shells: [{ id, label }] ; init: { shell, cwd } ; focus: 'shell' | 'cwd' */
  constructor({ shells, init, onSubmit, onCancel, title = 'New tab', focus = 'shell' }) {
    this.shells = shells;
    this.title = title;
    this.onSubmit = onSubmit;
    this.onCancel = onCancel;
    this.shell = Math.max(0, shells.findIndex((s) => s.id === init.shell));
    this.cwd = new TextField(init.cwd || process.cwd());
    this.name = new TextField('', '(automatic)');
    this.focus = focus === 'cwd' ? 1 : 0;
    this.error = null;
  }

  key(tok) {
    const fields = ['shell', 'cwd', 'name'];
    const field = fields[this.focus];
    const n = tok.name;
    this.error = null;
    if (n === 'escape') { this.onCancel(); return; }
    if (n === 'enter') { this.submit(); return; }
    if (n === 'up' || n === 'shift+tab') { this.focus = (this.focus + fields.length - 1) % fields.length; return; }
    if (n === 'down' || (n === 'tab' && field !== 'cwd')) { this.focus = (this.focus + 1) % fields.length; return; }
    if (field === 'shell') {
      const dir = n === 'left' ? -1 : n === 'right' || n === ' ' ? 1 : 0;
      if (dir) this.shell = (this.shell + dir + this.shells.length) % this.shells.length;
      return;
    }
    if (field === 'cwd') {
      if (n === 'tab') { this.cwd.value = completeDir(this.cwd.value); return; }
      this.cwd.key(tok);
      return;
    }
    this.name.key(tok);
  }

  submit() {
    const cwd = path.resolve(expandHome(this.cwd.value.trim() || process.cwd()));
    try {
      if (!fs.statSync(cwd).isDirectory()) throw new Error();
    } catch {
      this.error = 'Folder not found: ' + cwd;
      this.focus = 1;
      return;
    }
    this.onSubmit({ shell: this.shells[this.shell].id, cwd, name: this.name.value.trim() || null });
  }

  draw(c) {
    const w = Math.min(76, c.w - 2);
    const h = 13 + (this.error ? 1 : 0);
    const { x, y } = box(c, w, h, this.title);
    const lx = x + 3;
    const vx = x + 12;
    const vw = w - 15;
    let cursor = null;
    const labels = ['Shell', 'Folder', 'Name'];
    labels.forEach((label, i) => {
      const yy = y + 2 + i * 2;
      const focused = i === this.focus;
      c.text(lx - 2, yy, focused ? '▸' : ' ', S.labelFocus);
      c.text(lx, yy, label, focused ? S.labelFocus : S.label);
      if (i === 0) {
        let xx = vx;
        this.shells.forEach((s, j) => {
          const text = ' ' + s.label + ' ';
          if (xx + strWidth(text) > vx + vw) return;
          xx = c.text(xx, yy, text, j === this.shell ? (focused ? S.optSel : S.optSelBlur) : S.opt) + 1;
        });
      } else {
        const cur = (i === 1 ? this.cwd : this.name).draw(c, vx, yy, vw, focused);
        if (cur) cursor = cur;
      }
    });
    // which agents TG recognizes
    const ay = y + 8;
    let ax = c.text(lx, ay, 'Then run any AI CLI inside: ', S.hint);
    for (const a of AGENTS.slice(0, 6)) {
      if (ax + strWidth(a.label) + 4 > x + w - 3) break;
      ax = c.text(ax, ay, a.icon + ' ', sty({ bg: T.dialogBg, fg: a.color }));
      ax = c.text(ax, ay, a.label.split(' ')[0].toLowerCase() + '  ', S.bg);
    }
    const hy = y + h - 2;
    if (this.error) c.text(lx, hy - 1, truncate(this.error, w - 6), S.error);
    hints(c, lx, hy, [['↑↓', 'field'], ['←→', 'shell'], ['Tab', 'complete path'], ['Enter', 'create'], ['Esc', 'cancel']], w - 6);
    return cursor;
  }
}

// ------------------------------------------------------------------ prompt
class PromptDialog {
  constructor({ title, label, value, placeholder, onSubmit, onCancel }) {
    this.title = title;
    this.label = label;
    this.field = new TextField(value || '', placeholder || '');
    this.onSubmit = onSubmit;
    this.onCancel = onCancel;
  }
  key(tok) {
    if (tok.name === 'escape') return this.onCancel();
    if (tok.name === 'enter') return this.onSubmit(this.field.value.trim());
    this.field.key(tok);
  }
  draw(c) {
    const w = Math.min(60, c.w - 2);
    const { x, y } = box(c, w, 7, this.title);
    c.text(x + 3, y + 2, this.label, S.label);
    const cur = this.field.draw(c, x + 3, y + 3, w - 6, true);
    hints(c, x + 3, y + 5, [['Enter', 'confirm'], ['Esc', 'cancel'], ['empty', '= automatic']], w - 6);
    return cur;
  }
}

// ------------------------------------------------------------------ confirm
class ConfirmDialog {
  constructor({ title, message, onYes, onNo }) {
    this.title = title;
    this.message = message;
    this.onYes = onYes;
    this.onNo = onNo;
  }
  key(tok) {
    const n = (tok.name || '').toLowerCase();
    if (n === 'y' || n === 'enter') return this.onYes();
    if (n === 'n' || n === 'escape') return this.onNo();
  }
  draw(c) {
    const w = Math.min(Math.max(44, strWidth(this.message) + 8), c.w - 2);
    const { x, y } = box(c, w, 6, this.title);
    c.text(x + 3, y + 2, truncate(this.message, w - 6), S.bg);
    hints(c, x + 3, y + 4, [['Enter/Y', 'yes'], ['Esc/N', 'no']], w - 6);
    return null;
  }
}

// ------------------------------------------------------------------ help
const HELP = [
  ['Alt+N', 'New tab in this workspace'],
  ['Alt+Shift+N', 'New workspace (pick a folder)'],
  ['Alt+Shift+P', 'Command palette: every command and tab'],
  ['Alt+↑ / Alt+↓', 'Previous / next tab (or Ctrl+PgUp / PgDn)'],
  ['Alt+1 … Alt+9', 'Jump to tab N'],
  ['Alt+Shift+↑ / ↓', 'Move tab up / down'],
  ['Alt+R', 'Rename tab'],
  ['Alt+W', 'Close tab'],
  ['Alt+B / Alt+E', 'Show / hide sidebar / file explorer'],
  ['Alt+S', 'Split: add a pane (up to 4)'],
  ['Alt+G', 'Split in a 2×2 grid'],
  ['Alt+O / Alt+Z', 'Next pane / maximize pane'],
  ['Drag a divider', 'Resize the panes'],
  ['Alt+Shift+T', 'Pick a color theme'],
  ['Shift+PgUp / PgDn', 'Scroll tab history'],
  ['Mouse wheel', 'Scroll history (or pass to the app)'],
  ['Shift+drag', 'Select text (native selection)'],
  ['F1', 'This help'],
  ['Alt+Q', 'Quit TG'],
];

class HelpDialog {
  constructor({ onClose }) { this.onClose = onClose; }
  key() { this.onClose(); }
  draw(c) {
    const w = Math.min(66, c.w - 2);
    const h = HELP.length + 7;
    const { x, y } = box(c, w, h, 'TG shortcuts');
    HELP.forEach(([k, d], i) => {
      c.text(x + 3, y + 2 + i, k, S.key);
      c.text(x + 24, y + 2 + i, truncate(d, w - 27), S.bg);
    });
    let yy = y + h - 4;
    let xx = c.text(x + 3, yy, 'Agents: ', S.hint);
    for (const a of AGENTS) {
      const label = a.label.split(' ')[0];
      if (xx + strWidth(label) + 4 > x + w - 2) break;
      xx = c.text(xx, yy, a.icon + ' ', sty({ bg: T.dialogBg, fg: a.color }));
      xx = c.text(xx, yy, label + '  ', S.bg);
    }
    yy += 1;
    xx = c.text(x + 3, yy, 'Status: ', S.hint);
    xx = c.text(xx, yy, '⠹ working  ', sty({ bg: T.dialogBg, fg: T.accent }));
    xx = c.text(xx, yy, '? needs you  ', sty({ bg: T.dialogBg, fg: T.yellow, bold: true }));
    xx = c.text(xx, yy, '● done  ', sty({ bg: T.dialogBg, fg: T.green }));
    c.text(xx, yy, '✕ exited', sty({ bg: T.dialogBg, fg: T.red }));
    return null;
  }
}

// ------------------------------------------------------------------ themes
/** List of themes; moving the selection previews it live. */
class ThemeDialog {
  constructor({ current, onPreview, onSubmit, onCancel }) {
    this.themes = T.THEMES;
    this.original = current;
    this.sel = Math.max(0, this.themes.findIndex((t) => t.name === current));
    this.onPreview = onPreview;
    this.onSubmit = onSubmit;
    this.onCancel = onCancel;
  }
  key(tok) {
    const n = tok.name;
    if (n === 'escape') { this.onPreview(this.original); this.onCancel(); return; }
    if (n === 'enter') { this.onSubmit(this.themes[this.sel].name); return; }
    const dir = n === 'up' || n === 'shift+tab' ? -1 : n === 'down' || n === 'tab' ? 1 : 0;
    if (dir) {
      this.sel = (this.sel + dir + this.themes.length) % this.themes.length;
      this.onPreview(this.themes[this.sel].name);
    }
  }
  draw(c) {
    const w = Math.min(46, c.w - 2);
    const h = this.themes.length + 5;
    const { x, y } = box(c, w, h, 'Theme');
    this.themes.forEach((t, i) => {
      const yy = y + 2 + i;
      const on = i === this.sel;
      if (on) c.fill(x + 2, yy, w - 4, 1, S.optSel);
      c.text(x + 3, yy, (on ? '▸ ' : '  ') + t.label, on ? S.optSel : S.bg);
      // swatches: accent, green, yellow, red, blue, purple
      let sx = x + w - 3 - 12;
      for (const col of [t.accent, t.green, t.yellow, t.red, t.blue, t.purple]) {
        sx = c.text(sx, yy, '██', sty({ bg: on ? T.dialogSel : T.dialogBg, fg: col }));
      }
    });
    hints(c, x + 3, y + h - 2, [['↑↓', 'preview'], ['Enter', 'save'], ['Esc', 'cancel']], w - 6);
    return null;
  }
}

// ------------------------------------------------------------------ split
/**
 * Pick what goes next to the current tab: a new shell or an existing tab.
 * items: [{ label, detail?, icon?, color?, value }] ; dir: 'v' (side by side) | 'h' (stacked)
 */
class SplitDialog {
  constructor({ title = 'Split', target, items, dir = 'v', onSubmit, onCancel }) {
    this.title = title;
    this.target = target;
    this.items = items;
    this.dir = dir;
    this.sel = 0;
    this.offset = 0;
    this.onSubmit = onSubmit;
    this.onCancel = onCancel;
  }
  key(tok) {
    const n = tok.name;
    if (n === 'escape') { this.onCancel(); return; }
    if (n === 'enter') { this.onSubmit(this.items[this.sel], this.dir); return; }
    if (n === 'left' || n === 'right' || n === 'tab' || n === 'shift+tab' || n === ' ') {
      this.dir = this.dir === 'v' ? 'h' : 'v';
      return;
    }
    if (n === 'up') this.sel = (this.sel + this.items.length - 1) % this.items.length;
    if (n === 'down') this.sel = (this.sel + 1) % this.items.length;
    if (n === 'v') this.dir = 'v';
    if (n === 'h') this.dir = 'h';
  }
  draw(c) {
    const w = Math.min(66, c.w - 2);
    const maxRows = Math.max(3, c.h - 12);
    const rows = Math.min(this.items.length, maxRows);
    const h = rows + 9;
    const { x, y } = box(c, w, h, this.title);
    const lx = x + 3;
    // layout choice
    let xx = c.text(lx, y + 2, 'Layout  ', S.label);
    const opts = [['v', '◧ Side by side'], ['h', '⬒ Stacked']];
    for (const [d, label] of opts) {
      xx = c.text(xx, y + 2, ' ' + label + ' ', d === this.dir ? S.optSel : S.opt) + 1;
    }
    c.text(lx, y + 4, truncate(this.target, w - 6), S.label);
    // list (scrolls to keep the selection visible)
    if (this.sel < this.offset) this.offset = this.sel;
    if (this.sel >= this.offset + rows) this.offset = this.sel - rows + 1;
    for (let i = 0; i < rows; i++) {
      const it = this.items[i + this.offset];
      if (!it) break;
      const yy = y + 5 + i;
      const on = i + this.offset === this.sel;
      const base = on ? S.optSel : S.bg;
      if (on) c.fill(x + 2, yy, w - 4, 1, S.optSel);
      let ix = c.text(lx, yy, on ? '▸ ' : '  ', base);
      if (it.icon) ix = c.text(ix, yy, it.icon + ' ', sty({ bg: on ? T.dialogSel : T.dialogBg, fg: it.color || T.dialogFg, bold: true }));
      ix = c.text(ix, yy, truncate(it.label, x + w - 4 - ix), base);
      if (it.detail && ix + 4 < x + w - 4) {
        const d = truncate(it.detail, x + w - 4 - ix - 2);
        c.text(x + w - 3 - strWidth(d), yy, d, on ? S.optSel : S.hint);
      }
    }
    hints(c, lx, y + h - 2, [['↑↓', 'choose'], ['←→', 'layout'], ['Enter', 'split'], ['Esc', 'cancel']], w - 6);
    return null;
  }
}

// ------------------------------------------------------------------ command palette
/** Items whose label or detail contains every word of the query; label prefix matches first. */
function filterItems(items, query) {
  const q = query.trim().toLowerCase();
  if (!q) return items;
  const words = q.split(/\s+/);
  const found = items.filter((it) => {
    const s = (it.label + ' ' + (it.detail || '')).toLowerCase();
    return words.every((w) => s.includes(w));
  });
  const starts = (it) => it.label.toLowerCase().startsWith(q);
  return [...found.filter(starts), ...found.filter((it) => !starts(it))];
}

/** Searchable list at the top of the window. items: [{ label, detail?, icon, color, ... }] */
class PaletteDialog {
  constructor({ items, onSubmit, onCancel }) {
    this.items = items;
    this.field = new TextField('', 'Type a command or tab name');
    this.sel = 0;
    this.offset = 0;
    this.onSubmit = onSubmit;
    this.onCancel = onCancel;
  }
  key(tok) {
    const n = tok.name;
    const list = filterItems(this.items, this.field.value);
    if (n === 'escape') { this.onCancel(); return; }
    if (n === 'enter') { if (list[this.sel]) this.onSubmit(list[this.sel]); return; }
    const dir = n === 'up' || n === 'shift+tab' ? -1 : n === 'down' || n === 'tab' ? 1 : 0;
    if (dir) { if (list.length) this.sel = (this.sel + dir + list.length) % list.length; return; }
    if (this.field.key(tok)) this.sel = 0;
  }
  draw(c) {
    const list = filterItems(this.items, this.field.value);
    const w = Math.min(72, c.w - 2);
    // the height doesn't depend on the matches, so the box stays still while typing
    const rows = Math.max(1, Math.min(this.items.length, 14, c.h - 8));
    const { x, y } = box(c, w, rows + 5, 'Command palette', 1);
    const cur = this.field.draw(c, x + 2, y + 1, w - 4, true);
    if (this.sel < this.offset) this.offset = this.sel;
    if (this.sel >= this.offset + rows) this.offset = this.sel - rows + 1;
    if (!list.length) c.text(x + 3, y + 3, 'No matches', S.hint);
    list.slice(this.offset, this.offset + rows).forEach((it, i) => {
      const yy = y + 3 + i;
      const on = i + this.offset === this.sel;
      if (on) c.fill(x + 1, yy, w - 2, 1, S.optSel);
      let ix = c.text(x + 3, yy, it.icon + ' ', sty({ bg: on ? T.dialogSel : T.dialogBg, fg: it.color, bold: true }));
      const detail = truncate(it.detail || '', 20);
      const dx = x + w - 3 - strWidth(detail);
      ix = c.text(ix, yy, truncate(it.label, dx - ix - 1), on ? S.optSel : S.bg);
      c.text(dx, yy, detail, on ? S.optSel : S.hint);
    });
    c.text(x + 2, y + rows + 4, ` ${list.length ? this.sel + 1 : 0}/${list.length} `, S.hint);
    return cur;
  }
}

module.exports = {
  NewTabDialog, PromptDialog, ConfirmDialog, HelpDialog, ThemeDialog, SplitDialog, PaletteDialog, filterItems,
};
