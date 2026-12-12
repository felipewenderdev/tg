'use strict';

const path = require('path');
const os = require('os');
const Canvas = require('./canvas');
const { InputParser } = require('./input');
const { Tab, availableShells } = require('./tab');
const ProcWatcher = require('./procs');
const claude = require('./claude');
const agents = require('./agents');
const config = require('./config');
const T = require('./theme');
const { sty, truncate, truncateLeft, strWidth, mix } = require('./util');
const { NewTabDialog, PromptDialog, ConfirmDialog, HelpDialog, ThemeDialog, SplitDialog } = require('./dialogs');
const usage = require('./usage');
const notify = require('./notify');
const sixel = require('./sixel');

function debug(...a) {
  if (!process.env.TG_DEBUG) return;
  require('fs').appendFileSync(process.env.TG_DEBUG, a.map((x) => (x && x.stack) || String(x)).join(' ') + '\n');
}

// longest wait for the shells to close when quitting
const QUIT_WAIT_MS = 3000;

// sidebar marks of the two panes of a split: side by side / stacked
const SPLIT_MARK = { v: ['◧', '◨'], h: ['⬒', '⬓'] };

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

// ---- chrome styles
const S = {};
T.onThemeChange(() => Object.assign(S, {
  sb: sty({ bg: T.sidebarBg, fg: T.sidebarFg }),
  sbDim: sty({ bg: T.sidebarBg, fg: T.sidebarDim }),
  sbBrand: sty({ bg: T.sidebarBg, fg: T.accent, bold: true }),
  sbGroup: sty({ bg: T.sidebarBg, fg: T.sidebarFg }),
  sbGroupActive: sty({ bg: T.sidebarBg, fg: T.textBright, bold: true }),
  strip: sty({ bg: T.stripBg, fg: T.sidebarDim }),
  stripActive: sty({ fg: T.textBright }),
  stripPlus: sty({ bg: T.stripBg, fg: T.accent }),
  badge: sty({ bg: T.accent, fg: T.badgeFg, bold: true }),
  badgeDim: sty({ bg: T.dialogBorder, fg: T.sidebarFg }),
  divider: sty({ fg: T.dialogBorder }),
  sbName: sty({ bg: T.sidebarBg, fg: T.sidebarFg }),
  act: sty({ bg: T.activeBg, fg: T.textBright }),
  actName: sty({ bg: T.activeBg, fg: T.textBright }),
  actDim: sty({ bg: T.activeBg, fg: T.sidebarDim }),
  actBar: sty({ bg: T.activeBg, fg: T.accent, bold: true }),
  newTab: sty({ bg: T.sidebarBg, fg: T.accent }),
  banner: sty({ bg: T.bannerBg, fg: T.textBright }),
  bannerKey: sty({ bg: T.bannerBg, fg: T.yellow, bold: true }),
}));

function fg(color, bg, extra = {}) { return sty({ fg: color, bg, ...extra }); }

function homeShort(p) {
  const h = os.homedir();
  if (p && p.toLowerCase().startsWith(h.toLowerCase())) return '~' + p.slice(h.length);
  return p || '';
}

/** "claude-opus-5-5" -> "Opus 5.5"; other agents' model ids are shown as-is. */
function modelLabel(agentId, model) {
  if (!model) return null;
  return agentId === 'claude' ? claude.formatModel(model) : model;
}

function modelColor(agent, model) {
  if (agent.id === 'claude') return T.model[claude.modelFamily(model)] || agent.color;
  return agent.color;
}

class App {
  constructor(opts) {
    this.opts = opts;
    this.cfg = config.load();
    this.state = config.loadState();
    this.themeName = T.applyTheme(opts.theme || this.cfg.theme);
    this.focused = true;   // is the TG window focused (focus events)
    this.split = null;     // { tabs: [a, b], dir: 'v' | 'h', last } two tabs shown together
    this.lastPanes = [];
    this.taskbar = null;   // last taskbar progress state written
    this.out = process.stdout;
    this.tabs = [];
    this.active = null;
    this.dialog = null;
    this.sidebarOpen = true;
    this.collapsed = new Set();
    this.prevRows = [];
    this.rowActions = [];
    this.rowHits = {};     // sidebar buttons inside a row: y -> [{ x0, x1, action }]
    // agent logos as Sixel images: forced on/off by config, or detected (Device Attributes)
    this.images = this.cfg.icons === 'images';
    this.frameIcons = [];  // logos to draw this frame: { id, x, y, cols, rows, bg }
    this.prevIcons = new Map(); // key -> icon drawn last frame
    this.renderTimer = null;
    this.frame = 0;
    this.syncWait = 0;
    this.quitting = false;
    this.parser = new InputParser((tok) => this.onToken(tok));
    this.procs = new ProcWatcher();
  }

  // ------------------------------------------------------------------ lifecycle
  start() {
    const o = this.out;
    o.write(
      '\x1b]0;TG\x07' +            // window title
      '\x1b[?1049h' +              // alternate screen
      '\x1b[?25l' +                // hide cursor
      '\x1b[?7l' +                 // no autowrap
      '\x1b[?1000h\x1b[?1002h\x1b[?1006h' + // mouse (buttons + drag, SGR)
      '\x1b[?2004h' +              // bracketed paste
      '\x1b[?1004h' +              // focus events
      '\x1b[2J' +
      (this.cfg.icons === 'auto' ? '\x1b[c' : ''), // Device Attributes: does it do Sixel?
    );
    process.stdin.setRawMode(true);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => this.parser.feed(d));
    process.stdin.resume();
    o.on('resize', () => this.onResize());

    const restore = () => this.restoreTerminal();
    process.on('exit', restore);
    // Ctrl+C arrives as a key (raw mode) and goes to the active tab. Console
    // CTRL_C/BREAK events (e.g. raised when a child console closes) must not kill TG.
    process.on('SIGINT', () => {});
    process.on('SIGBREAK', () => {});
    process.on('SIGHUP', () => this.quit());
    process.on('uncaughtException', (e) => {
      restore();
      this.procs.stop();
      console.error('\nTG crashed:', e && e.stack ? e.stack : e);
      process.exit(1);
    });

    // initial tabs
    const saved = this.opts.restore ? (this.state.lastTabs || []) : [];
    if (saved.length) {
      for (const t of saved) this.createTab({ shell: t.shell, cwd: t.cwd, folder: t.folder, name: t.name }, false);
      this.activate(this.tabs[0]);
      const sp = this.state.lastSplit;
      if (sp && this.tabs[sp.a] && this.tabs[sp.b] && sp.a !== sp.b) {
        this.split = { tabs: [this.tabs[sp.a], this.tabs[sp.b]], dir: sp.dir === 'h' ? 'h' : 'v' };
        this.activate(this.tabs[sp.a]);
      }
    } else {
      this.createTab({
        shell: typeof this.opts.shell === 'string' ? this.opts.shell : this.cfg.shell,
        cwd: this.opts.cwd || process.cwd(),
        name: this.opts.name || null,
      });
    }

    this.procs.on('update', () => this.detectAgents());
    this.procs.start();
    setInterval(() => this.tick(), 100);
    setInterval(() => this.poll(), 1000);
    this.render();
  }

  restoreTerminal() {
    if (this.restored) return;
    this.restored = true;
    try {
      this.out.write(
        notify.taskbarSequence('none') +
        '\x1b[?1004l\x1b[?2004l\x1b[?1006l\x1b[?1002l\x1b[?1000l\x1b[?7h\x1b[0m\x1b[?25h\x1b[?1049l',
      );
      process.stdin.setRawMode(false);
    } catch { /* ignore */ }
  }

  quit() {
    if (this.quitting) return;
    this.quitting = true;
    try {
      this.state.lastTabs = this.tabs.map((t) => t.serialize());
      this.state.lastSplit = this.split
        ? { a: this.tabs.indexOf(this.split.tabs[0]), b: this.tabs.indexOf(this.split.tabs[1]), dir: this.split.dir }
        : null;
      config.saveState(this.state);
    } catch { /* ignore */ }
    // restore first: killing a pty can raise a console CTRL_C event
    this.restoreTerminal();
    process.stdin.pause();
    this.procs.stop();
    // Wait for every ConPTY to close before exiting. Calling process.exit()
    // right after node-pty's kill() (which cleans up asynchronously on Windows)
    // left TG hanging after quit most of the time, until it was killed
    // (exit code 1). The cap keeps a stuck shell from holding TG open.
    const gone = this.tabs.map((t) => t.dispose());
    Promise.race([Promise.all(gone), new Promise((r) => setTimeout(r, QUIT_WAIT_MS))])
      .then(() => process.exit(0));
  }

  // ------------------------------------------------------------------ layout
  layout() {
    const W = Math.max(20, this.out.columns || 80);
    const H = Math.max(6, this.out.rows || 24);
    let sbW = 0;
    if (this.sidebarOpen) sbW = Math.max(18, Math.min(this.cfg.sidebarWidth || 32, Math.floor(W * 0.45)));
    if (W - sbW < 20) sbW = 0;
    // one blank column between the sidebar and the terminal
    const termX = sbW ? sbW + 1 : 0;
    return { W, H, sbW, termX, termY: 2, termW: W - termX, termH: H - 2 };
  }

  onResize() {
    const L = this.layout();
    // panes of the split get their size from render()
    for (const t of this.tabs) if (!(this.split && this.split.tabs.includes(t))) t.resize(L.termW, L.termH);
    this.prevRows = [];
    this.out.write('\x1b[2J');
    this.render();
  }

  // ------------------------------------------------------------------ tabs
  createTab(opts, activate = true) {
    const L = this.layout();
    const tab = new Tab({ ...opts, cols: L.termW, rows: L.termH }, {
      onOutput: (t) => { if (this.isVisible(t)) this.scheduleRender(); },
      onUpdate: () => this.scheduleRender(),
      onBell: (t) => { if (t !== this.active) { t.unseen = true; this.scheduleRender(); } },
      onExit: () => this.scheduleRender(),
    });
    this.tabs.push(tab);
    if (activate) this.activate(tab);
    return tab;
  }

  activate(tab) {
    if (!tab || tab === this.active) { this.scheduleRender(); return; }
    const prev = this.active;
    if (prev && prev.term.modes.sendFocusMode) prev.write('\x1b[O');
    this.active = tab;
    tab.unseen = false;
    if (this.split && this.split.tabs.includes(tab)) this.split.last = tab;
    if (tab.term.modes.sendFocusMode) tab.write('\x1b[I');
    this.prevRows = [];
    this.scheduleRender();
  }

  /** Tabs grouped by project folder, in sidebar order. */
  ordered() {
    const groups = new Map();
    for (const t of this.tabs) {
      const key = (t.groupDir() || '').toLowerCase();
      if (!groups.has(key)) groups.set(key, { key, dir: t.groupDir(), tabs: [] });
      groups.get(key).tabs.push(t);
    }
    return [...groups.values()];
  }

  flatOrder() {
    return this.ordered().flatMap((g) => g.tabs);
  }

  cycle(dir) {
    const list = this.flatOrder();
    if (!list.length) return;
    const i = list.indexOf(this.active);
    this.activate(list[(i + dir + list.length) % list.length]);
  }

  moveTab(dir) {
    const tab = this.active;
    const group = this.ordered().find((g) => g.tabs.includes(tab));
    if (!group) return;
    const other = group.tabs[group.tabs.indexOf(tab) + dir];
    if (!other) return;
    const a = this.tabs.indexOf(tab);
    const b = this.tabs.indexOf(other);
    [this.tabs[a], this.tabs[b]] = [this.tabs[b], this.tabs[a]];
    this.scheduleRender();
  }

  closeTab(tab, force = false) {
    if (!tab) return;
    if (!force && !tab.exited) {
      const what = tab.agent ? `${tab.agent.label} will be stopped` : 'The shell will be closed';
      this.dialog = new ConfirmDialog({
        title: 'Close tab',
        message: `Close "${truncate(tab.displayName(), 30)}"? ${what}.`,
        onYes: () => { this.dialog = null; this.closeTab(tab, true); },
        onNo: () => { this.dialog = null; this.scheduleRender(); },
      });
      this.scheduleRender();
      return;
    }
    const list = this.flatOrder();
    const idx = list.indexOf(tab);
    tab.dispose();
    if (this.split && this.split.tabs.includes(tab)) { this.split = null; this.onResize(); }
    this.tabs = this.tabs.filter((t) => t !== tab);
    if (!this.tabs.length) { this.quit(); return; }
    if (this.active === tab) {
      this.active = null;
      const rest = list.filter((t) => t !== tab);
      this.activate(rest[Math.min(idx, rest.length - 1)]);
    }
    this.scheduleRender();
  }

  defaultShell() {
    return this.state.lastShell || this.cfg.shell || (this.active && this.active.shell) || null;
  }

  /** New tab in the current workspace, right away (no dialog). */
  newTabHere(folder) {
    const dir = folder || (this.active && this.active.groupDir()) || process.cwd();
    this.createTab({ shell: this.defaultShell(), cwd: dir, folder: dir });
  }

  /** New workspace: pick a folder (and shell / name) for its first tab. */
  openNewWorkspace() {
    this.dialog = new NewTabDialog({
      title: 'New workspace',
      focus: 'cwd',
      shells: availableShells(),
      init: { shell: this.defaultShell(), cwd: (this.active && this.active.groupDir()) || process.cwd() },
      onSubmit: (o) => {
        this.dialog = null;
        this.state.lastShell = o.shell;
        config.saveState(this.state);
        this.createTab({ ...o, folder: o.cwd });
      },
      onCancel: () => { this.dialog = null; this.scheduleRender(); },
    });
    this.scheduleRender();
  }

  showHelp() {
    this.dialog = new HelpDialog({ onClose: () => { this.dialog = null; this.scheduleRender(); } });
    this.scheduleRender();
  }

  renameTab() {
    const tab = this.active;
    if (!tab) return;
    this.dialog = new PromptDialog({
      title: 'Rename tab',
      label: 'Tab name:',
      value: tab.customName || '',
      placeholder: tab.displayName(),
      onSubmit: (v) => { tab.customName = v || null; this.dialog = null; this.scheduleRender(); },
      onCancel: () => { this.dialog = null; this.scheduleRender(); },
    });
    this.scheduleRender();
  }

  // ------------------------------------------------------------------ split view
  /** The split, when the active tab is one of its panes (otherwise it stays in the background). */
  viewSplit() {
    const sp = this.split;
    return sp && sp.tabs.includes(this.active) ? sp : null;
  }

  isVisible(t) {
    if (t === this.active) return true;
    const sp = this.viewSplit();
    return !!(sp && sp.tabs.includes(t));
  }

  /**
   * Rectangles of the visible panes: { tab, x, y, w, h } for the terminal and
   * { hx, hy, hw } for its header row.
   */
  panes(L) {
    const t = this.active;
    if (!t) return [];
    const sp = this.viewSplit();
    const full = { tab: t, x: L.termX, y: L.termY, w: L.termW, h: L.termH, hx: L.termX + 1, hy: 1, hw: L.W - 2 - L.termX };
    if (!sp) return [full];
    const [a, b] = sp.tabs;
    if (sp.dir === 'v' && L.termW >= 24) {
      const wa = Math.floor((L.termW - 1) / 2);
      const xb = L.termX + wa + 1;
      return [
        { tab: a, x: L.termX, y: L.termY, w: wa, h: L.termH, hx: L.termX + 1, hy: 1, hw: wa - 2 },
        { tab: b, x: xb, y: L.termY, w: L.termW - wa - 1, h: L.termH, hx: xb + 1, hy: 1, hw: L.W - 2 - xb },
      ];
    }
    if (L.termH >= 7) {
      const ha = Math.floor((L.termH - 1) / 2);
      return [
        { tab: a, x: L.termX, y: L.termY, w: L.termW, h: ha, hx: full.hx, hy: 1, hw: full.hw },
        { tab: b, x: L.termX, y: L.termY + ha + 1, w: L.termW, h: L.termH - ha - 1, hx: full.hx, hy: L.termY + ha, hw: full.hw },
      ];
    }
    return [full]; // window too small to split: show the focused pane only
  }

  /** Alt+S: choose a new shell or an open tab to show next to the current one. */
  openSplit() {
    const cur = this.active;
    if (!cur) return;
    const sp = this.viewSplit();
    const items = [];
    if (sp) items.push({ label: 'Unsplit (keep both tabs open)', icon: '▣', color: T.accent, value: { unsplit: true } });
    const ws = cur.groupDir();
    for (const sh of availableShells()) {
      items.push({ label: 'New ' + sh.label, detail: path.basename(ws || '') || ws, icon: '+', color: T.green, value: { shell: sh.id } });
    }
    for (const t of this.flatOrder()) {
      if (t === cur || (sp && sp.tabs.includes(t))) continue;
      const ic = t.icon();
      items.push({ label: t.displayName(), detail: path.basename(t.groupDir() || ''), icon: ic.icon, color: ic.color, value: { tab: t } });
    }
    this.dialog = new SplitDialog({
      title: sp ? 'Split (replace the other pane)' : 'Split',
      target: '"' + truncate(cur.displayName(), 30) + '"',
      items,
      dir: sp ? sp.dir : 'v',
      onSubmit: (it, dir) => {
        this.dialog = null;
        const v = it.value;
        if (v.unsplit) { this.unsplit(); return; }
        const other = v.tab || this.createTab({ shell: v.shell, cwd: ws, folder: ws }, false);
        this.splitWith(other, dir);
      },
      onCancel: () => { this.dialog = null; this.scheduleRender(); },
    });
    this.scheduleRender();
  }

  /** Shows `other` next to the active tab and focuses it. */
  splitWith(other, dir = 'v') {
    const a = this.active;
    if (!a || !other || other === a) return;
    this.split = { tabs: [a, other], dir, last: other };
    this.prevRows = [];
    this.onResize();
    this.activate(other);
  }

  unsplit() {
    if (!this.split) return;
    this.split = null;
    this.onResize();
  }

  focusOtherPane() {
    const sp = this.viewSplit();
    if (!sp) return;
    this.activate(sp.tabs[0] === this.active ? sp.tabs[1] : sp.tabs[0]);
  }

  openThemePicker() {
    const preview = (name) => { this.themeName = T.applyTheme(name); this.prevRows = []; this.scheduleRender(); };
    this.dialog = new ThemeDialog({
      current: this.themeName,
      onPreview: preview,
      onSubmit: (name) => {
        preview(name);
        this.cfg.theme = name;
        config.saveConfig({ theme: name });
        this.dialog = null;
      },
      onCancel: () => { this.dialog = null; this.scheduleRender(); },
    });
    this.scheduleRender();
  }

  askQuit() {
    const working = this.tabs.filter((t) => t.busy).length;
    const n = this.tabs.length;
    this.dialog = new ConfirmDialog({
      title: 'Quit TG',
      message: working
        ? `${working} agent(s) still working. Close ${n} tab(s) and quit?`
        : `Close ${n} tab(s) and quit? (tg -r restores them)`,
      onYes: () => this.quit(),
      onNo: () => { this.dialog = null; this.scheduleRender(); },
    });
    this.scheduleRender();
  }

  // ------------------------------------------------------------------ input
  onToken(tok) {
    if (tok.type === 'da') {
      // attribute 4 = Sixel graphics
      if (this.cfg.icons === 'auto' && tok.params.includes(4) !== this.images) {
        this.images = !this.images;
        this.prevRows = [];
        this.scheduleRender();
      }
      return;
    }
    if (tok.type === 'focus') {
      this.focused = tok.focused;
      const t = this.active;
      if (t && t.term.modes.sendFocusMode) t.write(tok.focused ? '\x1b[I' : '\x1b[O');
      return;
    }
    if (tok.type === 'mouse') { this.onMouse(tok); return; }

    if (this.dialog) {
      if (tok.type === 'key' || tok.type === 'paste') this.dialog.key(tok);
      this.scheduleRender();
      return;
    }

    const t = this.active;
    if (tok.type === 'paste') {
      if (!t) return;
      t.scroll = 0;
      t.write(t.term.modes.bracketedPasteMode ? '\x1b[200~' + tok.text + '\x1b[201~' : tok.text);
      return;
    }

    const n = tok.name;
    switch (n) {
      case 'alt+n': this.newTabHere(); return;
      case 'alt+N': this.openNewWorkspace(); return;
      case 'alt+w': this.closeTab(t); return;
      case 'alt+q': this.askQuit(); return;
      case 'alt+r': this.renameTab(); return;
      case 'alt+b': this.sidebarOpen = !this.sidebarOpen; this.onResize(); return;
      case 'alt+T': this.openThemePicker(); return;
      case 'alt+s': this.openSplit(); return;
      case 'alt+o': this.focusOtherPane(); return;
      case 'f1': this.showHelp(); return;
      case 'alt+up': case 'ctrl+pageup': this.cycle(-1); return;
      case 'alt+down': case 'ctrl+pagedown': this.cycle(1); return;
      case 'alt+shift+up': this.moveTab(-1); return;
      case 'alt+shift+down': this.moveTab(1); return;
      case 'shift+pageup': this.scrollBy(t, Math.max(1, t ? t.rows - 2 : 10)); return;
      case 'shift+pagedown': this.scrollBy(t, -Math.max(1, t ? t.rows - 2 : 10)); return;
      default: break;
    }
    if (/^alt\+[1-9]$/.test(n)) {
      const target = this.flatOrder()[+n.slice(4) - 1];
      if (target) this.activate(target);
      return;
    }
    if (!t) return;
    if (t.exited) {
      if (n === 'enter') { t.restart(); this.scheduleRender(); }
      return;
    }
    if (t.scroll) { t.scroll = 0; this.scheduleRender(); }
    t.write(tok.raw);
  }

  scrollBy(tab, n) {
    if (!tab) return;
    const max = tab.term.buffer.active.baseY;
    tab.scroll = Math.max(0, Math.min(max, tab.scroll + n));
    this.scheduleRender();
  }

  onMouse(m) {
    const L = this.layout();
    const wheel = (m.b & 64) !== 0;
    const motion = (m.b & 32) !== 0;
    const button = m.b & 3;
    if (this.dialog) return;

    // ---- sidebar
    if (L.sbW && m.x < L.sbW) {
      if (wheel) { this.cycle(m.b & 1 ? 1 : -1); return; }
      if (m.release || motion || button !== 0) return;
      const hit = (this.rowHits[m.y] || []).find((r) => m.x >= r.x0 && m.x < r.x1);
      if (hit) { hit.action(); return; }
      const action = this.rowActions[m.y];
      if (action) action();
      return;
    }
    if (m.y === 0 && m.x >= L.termX) {
      if (wheel) { this.cycle(m.b & 1 ? 1 : -1); return; }
      if (m.release || motion || button !== 0) return;
      const hit = (this.stripActions || []).find((s2) => m.x >= s2.x0 && m.x < s2.x1);
      if (hit) hit.action();
      return;
    }
    // ---- terminal area: which pane?
    const press = !m.release && !motion && !wheel;
    const pane = this.lastPanes.find((p) => m.x >= p.x && m.x < p.x + p.w && m.y >= p.y && m.y < p.y + p.h);
    if (!pane) {
      // a click on a pane's header focuses it
      const hdr = this.lastPanes.find((p) => m.y === p.hy && m.x >= p.x && m.x < p.x + p.w);
      if (hdr && press && hdr.tab !== this.active) this.activate(hdr.tab);
      return;
    }
    const t = pane.tab;
    if (press && t !== this.active) this.activate(t);
    const modes = t.term.modes;
    const lx = m.x - pane.x + 1;
    const ly = m.y - pane.y + 1;
    if (modes.mouseTrackingMode && modes.mouseTrackingMode !== 'none' && !t.exited) {
      if (motion && modes.mouseTrackingMode === 'vt200') return;
      if (m.release && modes.mouseTrackingMode === 'x10') return;
      t.write(`\x1b[<${m.b};${lx};${ly}${m.release ? 'm' : 'M'}`);
      return;
    }
    if (wheel) {
      const up = !(m.b & 1);
      if (t.term.buffer.active.type === 'alternate') {
        // like most terminals: wheel in full-screen apps = arrow keys
        const app = modes.applicationCursorKeysMode;
        const k = up ? (app ? '\x1bOA' : '\x1b[A') : (app ? '\x1bOB' : '\x1b[B');
        t.write(k.repeat(3));
      } else {
        this.scrollBy(t, up ? 3 : -3);
      }
    }
  }

  // ------------------------------------------------------------------ agent detection
  /** Called whenever the process watcher has a fresh process table. */
  detectAgents() {
    const { procs, children } = this.procs;
    for (const t of this.tabs) {
      if (t.exited || !t.pid) continue;
      const found = agents.findAgent(t.pid, procs, children);
      if (!found) {
        if (t.agent) { t.clearAgent(); this.scheduleRender(); }
        continue;
      }
      if (!t.agent || t.agentPid !== found.pid) {
        t.clearAgent();
        t.agent = found.agent;
        t.agentPid = found.pid;
        t.agentProc = found.proc;
        t.agentFlags = agents.flagsFromCmd(found.proc.cmd);
        this.scheduleRender();
      }
    }
    this.poll();
  }

  async poll() {
    if (this.polling) return;
    this.polling = true;
    try {
      const needClaude = this.tabs.some((t) => t.agent && t.agent.id === 'claude');
      const sessions = needClaude ? await claude.readSessions() : new Map();
      for (const t of this.tabs) {
        if (!t.agent) continue;
        const before = t.state;
        if (t.agent.id === 'claude') {
          // npm installs run claude under node; the session file is keyed by that pid
          t.claude = sessions.get(t.agentPid) || null;
          if (t.claude) {
            const file = await claude.transcriptPath(t.claude.sessionId, t.claude.cwd);
            const lm = file ? await claude.lastModel(file) : null;
            if (lm) { t.model = lm.model; t.effort = lm.effort; }
            if (this.cfg.showCost && file) {
              const u = await usage.sessionUsage(file);
              if (u) { t.usage = u; t.sessionCosts.set(t.claude.sessionId, u.cost); }
            }
          }
        } else {
          t.agentDefaults = agents.agentDefaults(t.agent.id);
        }
        t.scanScreen();
        this.trackState(t, before, t.state);
      }
      this.updateTaskbar();
    } catch (e) { debug('poll', e); }
    this.polling = false;
    this.scheduleRender();
  }

  /** Is this tab what the user is looking at right now? */
  inView(t) {
    return t === this.active && this.focused && !this.dialog;
  }

  /**
   * State changes -> "done" marks and notifications. Both are debounced so a
   * flickering working indicator doesn't fire them: "finished" must hold for
   * ~2.5 s, "waiting" must be seen on two polls in a row.
   */
  trackState(t, before, now) {
    const ts = Date.now();
    if (before === 'busy' && now === 'idle') t.doneAt = ts;
    if (now === 'busy' || now === 'waiting' || now === 'exited') t.doneAt = 0;
    if (t.doneAt && ts - t.doneAt >= 2500) {
      t.doneAt = 0;
      if (t !== this.active) t.unseen = true;
      if (!this.inView(t)) this.alert(t, 'finished');
    }
    if (now === 'waiting') {
      t.waitPolls = (t.waitPolls || 0) + 1;
      if (t.waitPolls === 2 && !this.inView(t)) this.alert(t, 'waiting');
    } else {
      t.waitPolls = 0;
    }
  }

  alert(t, kind) {
    if (this.cfg.bell) this.out.write('\x07');
    if (!this.cfg.notifications) return;
    const label = t.agent ? t.agent.label : 'Shell';
    const ws = path.basename(t.groupDir() || '') || t.groupDir() || '';
    const name = t.displayName();
    const where = name === label ? ws : `${name} · ${ws}`;
    if (kind === 'waiting') {
      notify.toast(`${label} needs your approval`, where);
    } else {
      const cost = this.cfg.showCost && t.usage && t.usage.cost > 0 ? ` · ~${usage.fmtCost(t.usage.cost)}` : '';
      notify.toast(`${label} finished`, where + cost);
    }
  }

  /** Windows Terminal taskbar: yellow when an agent waits for you, spinning while any works. */
  updateTaskbar() {
    if (!this.cfg.taskbarProgress) return;
    const st = this.tabs.some((t) => t.waiting) ? 'waiting' : this.tabs.some((t) => t.busy) ? 'busy' : 'none';
    if (st === this.taskbar) return;
    this.taskbar = st;
    this.out.write(notify.taskbarSequence(st));
  }

  tick() {
    this.frame++;
    const now = Date.now();
    if (this.tabs.some((t) => t.busy || (!t.agent && !t.exited && now - t.lastOutput < 700))) this.scheduleRender();
  }

  // ------------------------------------------------------------------ rendering
  scheduleRender() {
    if (this.renderTimer) return;
    this.renderTimer = setTimeout(() => { this.renderTimer = null; this.render(); }, 12);
  }

  /** Status glyph, shown only when there is something to say. */
  statusIcon(t, bg) {
    const spin = SPINNER[this.frame % SPINNER.length];
    if (t.exited) return ['✕', fg(T.red, bg)];
    if (t.waiting) return ['?', fg(T.yellow, bg, { bold: true })];
    if (t.busy) return [spin, fg(T.accent, bg)];
    if (t.unseen) return ['●', fg(T.green, bg)];
    if (!t.agent && Date.now() - t.lastOutput < 700) return [spin, fg(T.sidebarDim, bg)];
    return null;
  }

  /** "Opus 5.5 · low" / "gpt-5-codex · high" (agents only). Returns new x. */
  drawModel(c, x, y, t, bg, maxW) {
    const end = x + maxW;
    const mi = t.modelInfo() || {};
    const label = modelLabel(t.agent.id, mi.model) || t.agent.label;
    x = c.text(x, y, truncate(label, end - x), fg(mi.model ? modelColor(t.agent, mi.model) : T.sidebarDim, bg));
    if (mi.effort && x + 3 < end) {
      x = c.text(x, y, ' · ', fg(T.sidebarDim, bg));
      x = c.text(x, y, truncate(mi.effort, end - x), fg(T.sidebarDim, bg));
    }
    return x;
  }

  /**
   * Where the tab is, from its workspace: "Terminal Gerencier" at the root,
   * "Terminal Gerencier/src/api" in a subfolder (the subfolder stands out),
   * "~/elsewhere" outside it. Keeps the end when it does not fit.
   */
  drawLocation(c, x, y, t, bg, maxW) {
    const ws = t.groupDir() || '';
    const cwd = t.cwd || ws;
    const wsName = path.basename(ws) || ws;
    const rel = ws ? path.relative(ws, cwd) : '';
    const dim = fg(T.sidebarDim, bg);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      c.text(x, y, truncateLeft(homeShort(cwd), maxW), fg(T.sidebarFg, bg));
      return;
    }
    if (!rel) { c.text(x, y, truncate(wsName, maxW), dim); return; }
    const sub = rel.split(path.sep).join('/');
    const head = wsName + '/';
    if (strWidth(head) + strWidth(sub) > maxW) {
      // drop the workspace part first, then the start of the subfolder
      c.text(x, y, truncateLeft(sub, maxW), fg(T.sidebarFg, bg));
      return;
    }
    x = c.text(x, y, head, dim);
    c.text(x, y, sub, fg(T.sidebarFg, bg));
  }

  drawSidebar(c, L) {
    const w = L.sbW;
    const h = L.H;
    c.fill(0, 0, w, h, S.sb);
    this.rowActions = [];
    this.rowHits = {};

    // brand
    c.text(2, 1, 'tg', S.sbBrand);
    c.text(5, 1, 'workspaces', S.sbDim);
    if (this.cfg.showCost) {
      const total = this.tabs.reduce((a, t) => a + t.totalCost(), 0);
      if (total > 0) {
        const s = '~' + usage.fmtCost(total);
        if (16 + s.length < w) c.text(w - 2 - s.length, 1, s, S.sbDim);
      }
    }

    const lines = []; // { draw(y), action, tab }
    const sp = this.split;
    const shown = this.viewSplit();
    if (sp) {
      // ◫ Split  ✻ Claude │ $ bash   (click: show the split)
      lines.push({
        action: () => this.activate(sp.last && sp.tabs.includes(sp.last) ? sp.last : sp.tabs[0]),
        draw: (y) => {
          const st = shown ? S.sbGroupActive : S.sbGroup;
          c.text(1, y, sp.dir === 'v' ? '◫' : '⊟', fg(shown ? T.accent : T.sidebarDim, T.sidebarBg, { bold: true }));
          let x = c.text(3, y, 'Split', st) + 2;
          const half = Math.max(4, Math.floor((w - x - 5) / 2));
          sp.tabs.forEach((t, i) => {
            if (i) x = c.text(x, y, sp.dir === 'v' ? ' │ ' : ' ─ ', S.sbDim);
            const ic = t.icon();
            x = c.text(x, y, ic.icon + ' ', fg(ic.color, T.sidebarBg, { bold: true }));
            x = c.text(x, y, truncate(t.displayName(), half - 2), t === this.active ? S.sbGroupActive : S.sbName, w - 1 - x);
          });
        },
      });
      lines.push({ draw: () => {} });
    }
    for (const g of this.ordered()) {
      const collapsed = this.collapsed.has(g.key);
      const label = path.basename(g.dir || '') || g.dir || '?';
      const hasActive = g.tabs.includes(this.active);
      const busy = g.tabs.filter((t) => t.busy).length;
      const waiting = g.tabs.filter((t) => t.waiting).length;
      // workspace header: ▾ 📁 name ............ 3
      lines.push({
        action: () => {
          if (collapsed) this.collapsed.delete(g.key); else this.collapsed.add(g.key);
          this.scheduleRender();
        },
        draw: (y) => {
          c.text(1, y, collapsed ? '▸' : '▾', S.sbDim);
          c.text(3, y, '📁', S.sb, 2);
          const right = waiting ? `? ${g.tabs.length}`
            : busy ? `${SPINNER[this.frame % SPINNER.length]} ${g.tabs.length}` : String(g.tabs.length);
          c.text(6, y, truncate(label, w - 9 - strWidth(right)), hasActive ? S.sbGroupActive : S.sbGroup);
          const rightSt = waiting ? fg(T.yellow, T.sidebarBg, { bold: true }) : busy ? fg(T.accent, T.sidebarBg) : S.sbDim;
          c.text(w - 2 - strWidth(right), y, right, rightSt);
        },
      });
      if (!collapsed) {
        for (const t of g.tabs) {
          // a rounded card per tab (the active one stands out, the rest stay quiet):
          //   ╭──────────────────────────────╮
          //   │ 🦀 Claude Code  Opus 5.5      ⠋ × │
          //   │    Terminal Gerencier/src/api   high · $0.42 │
          //   ╰──────────────────────────────╯
          const isActive = t === this.active;
          const bg = isActive ? T.activeBg : T.sidebarBg;
          const border = fg(t.waiting ? T.yellow : isActive ? T.accent : mix(T.sidebarBg, T.dialogBorder, 0.55), T.sidebarBg);
          const activate = () => this.activate(t);
          const logo = this.images && t.agent && sixel.hasIcon(t.agent.id); // Sixel logo: 2 columns x 1 row
          const x0 = 1;
          const x1 = w - 2; // right border column
          const tx = x0 + 5; // text column
          const inner = (y) => {
            c.text(x0, y, '│', border);
            c.fill(x0 + 1, y, x1 - x0 - 1, 1, sty({ bg, fg: T.sidebarFg }));
            c.text(x1, y, '│', border);
          };
          const edge = (y, l, r) => c.text(x0, y, l + '─'.repeat(Math.max(0, x1 - x0 - 1)) + r, border);
          lines.push({ tab: t, action: activate, draw: (y) => edge(y, '╭', '╮') });
          // icon  name  model · effort ........ status ×
          lines.push({
            tab: t,
            action: activate,
            draw: (y) => {
              inner(y);
              const ic = t.icon();
              if (logo) this.frameIcons.push({ id: t.agent.id, x: x0 + 2, y, cols: 2, rows: 1, bg, opaque: true });
              else c.text(x0 + 2, y, ic.icon, fg(ic.color, bg, { bold: true }));
              const closeX = x1 - 2;
              const status = this.statusIcon(t, bg);
              const end = closeX - (status ? 3 : 1);
              const titleSt = isActive || t.unseen || t.waiting ? fg(T.textBright, bg, { bold: isActive }) : fg(T.sidebarFg, bg);
              const title = t.customName || (t.claude && t.claude.name) || (t.agent ? t.agent.label : t.shellLabel || 'Shell');
              let x = c.text(tx, y, truncate(title, end - tx), titleSt);
              const mi = t.agent ? t.modelInfo() || {} : {};
              const ml = mi.model && modelLabel(t.agent.id, mi.model);
              if (ml && x + 6 < end) c.text(x + 2, y, truncate(ml, end - x - 2), fg(modelColor(t.agent, mi.model), bg));
              if (status) c.text(closeX - 2, y, status[0], status[1]);
              c.text(closeX, y, '×', fg(isActive ? T.sidebarFg : mix(bg, T.sidebarDim, 0.6), bg));
              (this.rowHits[y] = this.rowHits[y] || []).push({ x0: closeX - 1, x1: closeX + 2, action: () => this.closeTab(t) });
            },
          });
          // split mark  workspace/subfolder ........ effort · cost
          lines.push({
            tab: t,
            action: activate,
            draw: (y) => {
              inner(y);
              const pi = sp ? sp.tabs.indexOf(t) : -1;
              if (pi >= 0) c.text(x0 + 2, y, SPLIT_MARK[sp.dir][pi], fg(shown ? T.accent : T.sidebarDim, bg));
              const cost = this.cfg.showCost && t.totalCost() > 0 ? usage.fmtCost(t.totalCost()) : '';
              const effort = t.agent ? (t.modelInfo() || {}).effort : null;
              // right side: effort · cost, dropped (effort first) when the folder needs the room
              let right = [effort, cost].filter(Boolean);
              const rw = () => strWidth(right.join(' · '));
              while (right.length && x1 - 2 - tx - rw() < 12) right = right.slice(1);
              const end = x1 - 1 - (right.length ? rw() + 1 : 0);
              this.drawLocation(c, tx, y, t, bg, end - tx);
              let rx = x1 - 1 - rw();
              right.forEach((part, i) => {
                if (i) rx = c.text(rx, y, ' · ', fg(T.sidebarDim, bg));
                rx = c.text(rx, y, part, fg(part === effort ? T.effort[effort] || T.sidebarDim : T.sidebarDim, bg));
              });
            },
          });
          lines.push({ tab: t, action: activate, draw: (y) => edge(y, '╰', '╯') });
        }
      }
      lines.push({ draw: () => {} });
    }

    // list area, keeping the active tab visible
    const top = 3;
    const avail = h - top - 4; // bottom: "+ New workspace" and the status line
    let offset = 0;
    let ai = -1;
    lines.forEach((l, i) => { if (l.tab === this.active) ai = i; });
    if (ai >= 0 && ai + 1 > avail) offset = ai + 1 - avail;
    for (let i = 0; i < avail; i++) {
      const line = lines[i + offset];
      if (!line) break;
      line.draw(top + i);
      if (line.action) this.rowActions[top + i] = line.action;
    }
    if (offset > 0) c.text(w - 2, top, '↑', S.sbDim);
    if (lines.length - offset > avail) c.text(w - 2, top + avail - 1, '↓', S.sbDim);

    // bottom: new workspace + agents summary
    const by = h - 3;
    c.text(2, by, '+ New workspace', S.newTab);
    if (w >= 32) c.text(w - 2 - 11, by, 'alt+shift+n', S.sbDim);
    this.rowActions[by] = () => this.openNewWorkspace();

    const sy = h - 2;
    const nAgents = this.tabs.filter((t) => t.agent).length;
    const working = this.tabs.filter((t) => t.busy).length;
    const nWaiting = this.tabs.filter((t) => t.waiting).length;
    const end = w - 5;
    let x = c.text(2, sy, `${nAgents} agent${nAgents === 1 ? '' : 's'}`, S.sbDim, end - 2);
    if (working || !nWaiting) {
      x = c.text(x, sy, ' · ', S.sbDim, end - x);
      x = c.text(x, sy, `${working} working`, working ? fg(T.accent, T.sidebarBg) : S.sbDim, end - x);
    }
    if (nWaiting) {
      x = c.text(x, sy, ' · ', S.sbDim, end - x);
      c.text(x, sy, `${nWaiting} waiting`, fg(T.yellow, T.sidebarBg, { bold: true }), end - x);
    }
    c.text(w - 4, sy, 'F1', S.sbDim);
    this.rowActions[sy] = () => this.showHelp();
  }

  /** Row 0 of the right pane: the tabs of the current workspace, numbered. */
  drawTabStrip(c, L) {
    const y = 0;
    c.fill(L.termX - (L.sbW ? 1 : 0), y, L.termW + (L.sbW ? 1 : 0), 1, S.strip);
    this.stripActions = [];
    const t0 = this.active;
    if (!t0) return;
    const group = this.ordered().find((g) => g.tabs.includes(t0));
    const tabs = group ? group.tabs : [t0];
    const end = L.W - 4;
    let x = L.termX;
    tabs.forEach((t, i) => {
      if (x >= end) return;
      const isActive = t === t0;
      const bg = isActive ? null : T.stripBg;
      const ic = t.icon();
      const name = truncate(t.displayName(), 18);
      const status = this.statusIcon(t, bg);
      const x0 = x;
      x = c.text(x, y, ' ', isActive ? S.stripActive : S.strip);
      x = c.text(x, y, ic.icon + ' ', fg(ic.color, bg, { bold: true }));
      const pi = this.split ? this.split.tabs.indexOf(t) : -1;
      if (pi >= 0) x = c.text(x, y, SPLIT_MARK[this.split.dir][pi] + ' ', fg(this.isVisible(t) ? T.accent : T.sidebarDim, bg));
      x = c.text(x, y, `${i + 1} `, isActive ? fg(T.sidebarDim) : S.strip);
      x = c.text(x, y, name, isActive ? S.stripActive : S.strip, end - x);
      if (status) x = c.text(x, y, ' ' + status[0], status[1], end - x);
      x = c.text(x, y, ' ', isActive ? S.stripActive : S.strip, end - x);
      this.stripActions.push({ x0, x1: x, action: () => this.activate(t) });
      x += 1;
    });
    const px = Math.min(x, L.W - 3);
    c.text(px, y, ' + ', S.stripPlus);
    this.stripActions.push({ x0: px, x1: px + 3, action: () => this.newTabHere() });
  }

  /** Header row of a pane: [workspace] agent  model · effort  status ...... cwd */
  drawPaneHeader(c, p, focused) {
    const y = p.hy;
    const t = p.tab;
    const end = p.hx + p.hw;
    let x = p.hx;
    const ws = path.basename(t.groupDir() || '') || t.groupDir() || '';
    x = c.text(x, y, ' ' + truncate(ws, Math.min(24, Math.max(4, p.hw - 6))) + ' ', focused ? S.badge : S.badgeDim, end - x);
    x += 2;
    const ic = t.icon();
    if (this.images && t.agent && sixel.hasIcon(t.agent.id) && x + 3 < end) {
      this.frameIcons.push({ id: t.agent.id, x, y, cols: 2, rows: 1, bg: null });
      x += 3;
    } else {
      x = c.text(x, y, ' ' + ic.icon + ' ', sty({ fg: ic.color, bg: mix(T.sidebarBg, ic.color, 0.22), bold: true }), end - x);
      x += 1;
    }
    if (t.agent) {
      x = c.text(x, y, t.agent.label, fg(t.agent.color, null, { bold: true }));
      x += 2;
      x = this.drawModel(c, x, y, t, null, Math.max(0, end - x));
    } else {
      x = c.text(x, y, t.shellLabel || 'shell', fg(T.sidebarDim), Math.max(0, end - x));
    }
    let st = null;
    if (t.exited) st = ['✕ Exited', T.red];
    else if (t.waiting) st = ['? Needs your approval', T.yellow];
    else if (t.busy) st = [SPINNER[this.frame % SPINNER.length] + ' Working', T.accent];
    else if (t.unseen) st = ['● Done', T.green];
    else if (t.agent) st = ['Idle', T.sidebarDim];
    if (st && x + 6 < end) { x += 2; x = c.text(x, y, st[0], fg(st[1], null, { bold: t.waiting }), end - x); }
    // ~$0.42 · 45k ctx · 1.2M tok (Claude Code sessions)
    const u = this.cfg.showCost && t.usage;
    if (u && (u.cost > 0 || u.tokens > 0)) {
      const parts = [];
      if (!u.unpriced || u.cost > 0) parts.push('~' + usage.fmtCost(u.cost));
      if (u.context) parts.push(usage.fmtTokens(u.context) + ' ctx');
      parts.push(usage.fmtTokens(u.tokens) + ' tok');
      // keep the cwd visible: drop parts from the right until it fits
      const cwdRoom = 12;
      while (parts.length && x + 2 + strWidth(parts.join(' · ')) > end - cwdRoom) parts.pop();
      if (parts.length) { x += 2; x = c.text(x, y, parts.join(' · '), fg(T.sidebarDim), end - x); }
    }
    const right = t.scroll ? `↑ ${t.scroll} lines` : homeShort(t.groupDir());
    const room = end - x - 3;
    if (room > 8) {
      const r = t.scroll ? right : truncateLeft(right, room);
      c.text(end - strWidth(r), y, r, t.scroll ? fg(T.yellow) : fg(T.sidebarDim));
    }
  }

  drawTerm(c, p) {
    const t = p.tab;
    if (!t) return null;
    const term = t.term;
    const buf = term.buffer.active;
    if (t.scroll > buf.baseY) t.scroll = buf.baseY;
    const top = buf.baseY - t.scroll;
    const cell = buf.getNullCell();
    const cols = Math.min(p.w, term.cols);
    const rows = Math.min(p.h, term.rows);
    const cache = this.cellStyleCache || (this.cellStyleCache = new Map());
    for (let y = 0; y < rows; y++) {
      const line = buf.getLine(top + y);
      if (!line) continue;
      for (let x = 0; x < cols; x++) {
        if (!line.getCell(x, cell)) break;
        const w = cell.getWidth();
        if (w === 0) continue;
        const ch = cell.getChars() || ' ';
        const key = cell.getFgColorMode() + ':' + cell.getFgColor() + ':' + cell.getBgColorMode() + ':' + cell.getBgColor() + ':' +
          (cell.isBold() ? 1 : 0) + (cell.isDim() ? 2 : 0) + (cell.isItalic() ? 4 : 0) + (cell.isUnderline() ? 8 : 0) +
          (cell.isInverse() ? 16 : 0) + (cell.isInvisible() ? 32 : 0) + (cell.isStrikethrough() ? 64 : 0) + (cell.isBlink() ? 128 : 0);
        let st = cache.get(key);
        if (st === undefined) {
          st = cellStyle(cell);
          if (cache.size > 4096) cache.clear();
          cache.set(key, st);
        }
        c.put(p.x + x, p.y + y, ch, st, w);
      }
    }

    if (t.exited) {
      const y = p.y + p.h - 1;
      c.fill(p.x, y, p.w, 1, S.banner);
      let x = c.text(p.x + 1, y, t.error ? 'Failed to start' : `Process exited (code ${t.exitCode})`, S.banner);
      x = c.text(x, y, '   ', S.banner);
      x = c.text(x, y, 'Enter', S.bannerKey);
      x = c.text(x, y, ' restart   ', S.banner);
      x = c.text(x, y, 'Alt+W', S.bannerKey);
      c.text(x, y, ' close tab', S.banner);
      return null;
    }

    const core = term._core;
    const hidden = core && core.coreService && core.coreService.isCursorHidden;
    if (hidden || t.scroll) return null;
    const cx = Math.min(buf.cursorX, cols - 1);
    const cy = buf.cursorY;
    if (cy < 0 || cy >= rows) return null;
    return { x: p.x + cx, y: p.y + cy };
  }

  render() {
    if (this.quitting) return;
    const t = this.active;
    // let full-screen apps finish a synchronized frame before painting it
    if (t && t.term.modes.synchronizedOutputMode && this.syncWait < 8) {
      this.syncWait++;
      this.scheduleRender();
      return;
    }
    this.syncWait = 0;

    const L = this.layout();
    const panes = this.panes(L);
    this.lastPanes = panes;
    for (const p of panes) if (p.tab.cols !== p.w || p.tab.rows !== p.h) p.tab.resize(p.w, p.h);
    const c = new Canvas(L.W, L.H);
    this.frameIcons = [];
    if (L.sbW) this.drawSidebar(c, L); else { this.rowActions = []; this.rowHits = {}; }
    this.drawTabStrip(c, L);
    let cursor = null;
    const split = panes.length > 1;
    if (split) {
      const [a, b] = panes;
      if (b.x > a.x) {
        // side by side: a vertical line between the panes
        for (let y = 1; y < L.H; y++) c.text(b.x - 1, y, '│', S.divider);
      } else {
        c.fill(L.termX, b.hy, L.termW, 1, S.strip); // stacked: the lower pane's header is the divider
      }
    }
    for (const p of panes) {
      const focused = p.tab === t;
      this.drawPaneHeader(c, p, focused || !split);
      const cur = this.drawTerm(c, p);
      if (focused) cursor = cur;
    }
    // a logo is only drawn where nothing (a dialog) was painted over its cells
    const iconSig = (ic) => {
      let s = '';
      for (let y = ic.y; y < ic.y + ic.rows; y++) {
        for (let x = ic.x; x < ic.x + ic.cols; x++) s += c.chars[y * c.w + x] + c.styles[y * c.w + x] + '|';
      }
      return s;
    };
    const sigs = this.frameIcons.map(iconSig);
    if (this.dialog) cursor = this.dialog.draw(c) || null;
    const icons = new Map();
    this.frameIcons.forEach((ic, i) => {
      if (iconSig(ic) !== sigs[i]) return;
      if (ic.bg === null) ic.bg = cellBg(c.styles[ic.y * c.w + ic.x]);
      icons.set([ic.id, ic.x, ic.y, ic.cols, ic.rows, ic.bg, !!ic.opaque].join(':'), ic);
    });
    // text written over a logo erases it, but a logo that is gone leaves its
    // pixels behind: repaint the rows it covered
    for (const [k, ic] of this.prevIcons) {
      if (!icons.has(k)) for (let y = ic.y; y < ic.y + ic.rows; y++) this.prevRows[y] = null;
    }

    let out = '\x1b[?2026h\x1b[?25l';
    const written = new Set();
    for (let y = 0; y < L.H; y++) {
      const row = c.row(y);
      if (this.prevRows[y] !== row) {
        out += `\x1b[${y + 1};1H` + row;
        this.prevRows[y] = row;
        written.add(y);
      }
    }
    this.prevRows.length = L.H;
    for (const [k, ic] of icons) {
      let dirty = !this.prevIcons.has(k);
      for (let y = ic.y; y < ic.y + ic.rows && !dirty; y++) dirty = written.has(y);
      const img = dirty && sixel.icon(ic.id, ic.cols, ic.rows, ic.bg, ic.opaque);
      if (img) out += `\x1b[${ic.y + 1};${ic.x + 1}H` + img;
    }
    this.prevIcons = icons;
    if (cursor) out += `\x1b[${cursor.y + 1};${cursor.x + 1}H\x1b[?25h`;
    out += '\x1b[?2026l';
    this.out.write(out);
  }
}

/** Background color (#rrggbb) of a canvas style string; the terminal's own background when it has none. */
function cellBg(style) {
  const m = /48;2;(\d+);(\d+);(\d+)/.exec(style || '');
  if (!m) return T.termBg || '#0c0c0c';
  return '#' + [m[1], m[2], m[3]].map((v) => (+v).toString(16).padStart(2, '0')).join('');
}

// xterm cell -> SGR parameter string
function color(mode, value, isFg) {
  if (mode === 0) return '';
  if (mode === 0x1000000 || mode === 0x2000000) {
    if (value < 8) return String((isFg ? 30 : 40) + value);
    if (value < 16) return String((isFg ? 90 : 100) + value - 8);
    return (isFg ? '38;5;' : '48;5;') + value;
  }
  return (isFg ? '38;2;' : '48;2;') + ((value >> 16) & 255) + ';' + ((value >> 8) & 255) + ';' + (value & 255);
}

function cellStyle(cell) {
  const p = [];
  if (cell.isBold()) p.push('1');
  if (cell.isDim()) p.push('2');
  if (cell.isItalic()) p.push('3');
  if (cell.isUnderline()) p.push('4');
  if (cell.isBlink()) p.push('5');
  if (cell.isInverse()) p.push('7');
  if (cell.isInvisible()) p.push('8');
  if (cell.isStrikethrough()) p.push('9');
  const f = color(cell.getFgColorMode(), cell.getFgColor(), true);
  if (f) p.push(f);
  const b = color(cell.getBgColorMode(), cell.getBgColor(), false);
  if (b) p.push(b);
  return p.join(';');
}

module.exports = App;
