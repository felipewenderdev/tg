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
const {
  NewTabDialog, PromptDialog, ConfirmDialog, HelpDialog, ThemeDialog, SplitDialog, PaletteDialog,
} = require('./dialogs');
const splits = require('./split');
const { FileTree, pathForPrompt, gitBranch } = require('./files');
const usage = require('./usage');
const notify = require('./notify');
const sixel = require('./sixel');

function debug(...a) {
  if (!process.env.TG_DEBUG) return;
  require('fs').appendFileSync(process.env.TG_DEBUG, a.map((x) => (x && x.stack) || String(x)).join(' ') + '\n');
}

// longest wait for the shells to close when quitting
const QUIT_WAIT_MS = 3000;

// marks of the panes of a split, in reading order
const PANE_MARK = ['①', '②', '③', '④'];

const ACT_W = 4; // columns of the activity bar, left of the sidebar

// Explorer: two-letter badge and theme color by file extension
const FILE_BADGE = {
  js: ['JS', 'yellow'], cjs: ['JS', 'yellow'], mjs: ['JS', 'yellow'], jsx: ['JS', 'cyan'],
  ts: ['TS', 'blue'], tsx: ['TS', 'cyan'], json: ['{}', 'yellow'], md: ['M↓', 'blue'],
  py: ['PY', 'blue'], rs: ['RS', 'orange'], go: ['GO', 'cyan'], java: ['JV', 'red'], cs: ['C#', 'purple'],
  c: ['C ', 'blue'], h: ['H ', 'purple'], cpp: ['C+', 'blue'], php: ['PH', 'purple'], rb: ['RB', 'red'],
  html: ['<>', 'orange'], xml: ['<>', 'orange'], vue: ['V ', 'green'], css: ['# ', 'blue'], scss: ['# ', 'purple'],
  sql: ['DB', 'cyan'], ps1: ['>_', 'blue'], sh: ['$_', 'green'], bat: ['>_', 'green'], cmd: ['>_', 'green'],
  yml: ['Y ', 'purple'], yaml: ['Y ', 'purple'], toml: ['T ', 'orange'],
  png: ['▨ ', 'green'], jpg: ['▨ ', 'green'], jpeg: ['▨ ', 'green'], gif: ['▨ ', 'green'], svg: ['▨ ', 'orange'], ico: ['▨ ', 'green'],
};

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

// ---- chrome styles
const S = {};
T.onThemeChange(() => Object.assign(S, {
  sb: sty({ bg: T.sidebarBg, fg: T.sidebarFg }),
  sbDim: sty({ bg: T.sidebarBg, fg: T.sidebarDim }),
  sbTitle: sty({ bg: T.sidebarBg, fg: T.sidebarFg, bold: true }),
  sbGroup: sty({ bg: T.sidebarBg, fg: T.sidebarFg }),
  sbGroupActive: sty({ bg: T.sidebarBg, fg: T.textBright, bold: true }),
  strip: sty({ bg: T.stripBg, fg: T.sidebarDim }),
  stripActive: sty({ fg: T.textBright }),
  stripPlus: sty({ bg: T.stripBg, fg: T.accent }),
  badge: sty({ bg: T.accent, fg: T.badgeFg, bold: true }),
  status: sty({ bg: T.activeBg, fg: T.sidebarFg }),
  statusDim: sty({ bg: T.activeBg, fg: mix(T.sidebarDim, T.sidebarFg, 0.4) }),
  divider: sty({ fg: T.dialogBorder }),
  dividerFocus: sty({ fg: T.accent }),
  divSb: sty({ bg: T.sidebarBg, fg: mix(T.sidebarBg, T.dialogBorder, 0.7) }),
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
    this.split = null;     // { root, last, zoom } up to 4 tabs shown together (see split.js)
    this.lastPanes = [];
    this.lastDividers = [];
    this.drag = null;      // divider being dragged with the mouse
    this.headerActions = []; // pane header buttons: { y, x0, x1, action }
    this.statusActions = []; // status bar buttons: { x0, x1, action }
    this.activityActions = {}; // activity bar buttons: y -> action
    this.view = 'agents';  // sidebar view: 'agents' | 'files'
    this.files = new FileTree();
    this.filesScroll = 0;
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
      // { a, b, dir } without a tree: saved by versions with two-pane splits
      const root = sp && splits.deserialize(sp.root || sp, this.tabs);
      if (root) {
        const list = splits.tabsOf(root);
        const last = list.includes(this.tabs[sp.active]) ? this.tabs[sp.active] : list[0];
        this.split = { root, last, zoom: false };
        this.activate(last);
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
        ? { root: splits.serialize(this.split.root, this.tabs), active: this.tabs.indexOf(this.split.last) }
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
    // activity bar + panel
    if (this.sidebarOpen) sbW = ACT_W + Math.max(18, Math.min(this.cfg.sidebarWidth || 32, Math.floor(W * 0.45) - ACT_W));
    if (W - sbW < 20) sbW = 0;
    // one blank column between the sidebar and the terminal
    const termX = sbW ? sbW + 1 : 0;
    // rows: tab strip, pane header, terminal..., status bar
    return { W, H, sbW, termX, termY: 2, termW: W - termX, termH: H - 3 };
  }

  onResize() {
    const L = this.layout();
    // panes of the split get their size from render()
    for (const t of this.tabs) if (!this.inSplit(t)) t.resize(L.termW, L.termH);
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
    if (this.inSplit(tab)) this.split.last = tab;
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
    this.tabs = this.tabs.filter((t) => t !== tab);
    if (!this.tabs.length) { this.quit(); return; }
    const wasSplit = this.inSplit(tab);
    const wasShown = wasSplit && !!this.viewSplit();
    if (wasSplit) this.dropPane(tab);
    if (this.active === tab) {
      this.active = null;
      const rest = list.filter((t) => t !== tab);
      // closing a pane keeps the focus in the split
      this.activate((wasShown && this.split && this.split.last) || rest[Math.min(idx, rest.length - 1)]);
    }
    if (wasSplit) this.onResize();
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
  inSplit(t) {
    return !!this.split && splits.tabsOf(this.split.root).includes(t);
  }

  /** The split, when the active tab is one of its panes (otherwise it stays in the background). */
  viewSplit() {
    return this.inSplit(this.active) ? this.split : null;
  }

  isVisible(t) {
    if (t === this.active) return true;
    const sp = this.viewSplit();
    return !!sp && !sp.zoom && this.inSplit(t);
  }

  /** Mark (① … ④) of a tab's pane, or null when it isn't in the split. */
  paneMark(t) {
    return this.split ? PANE_MARK[splits.tabsOf(this.split.root).indexOf(t)] || null : null;
  }

  /** Visible panes and the dividers between them (see split.js place()). */
  panes(L) {
    if (!this.active) return { panes: [], dividers: [] };
    const area = { x: L.termX, y: 1, w: L.termW, h: L.termH + 1 };
    const sp = this.viewSplit();
    // window too small for every pane: show the focused one only
    const all = sp && !sp.zoom && splits.fits(sp.root, area);
    return splits.place(all ? sp.root : splits.leaf(this.active), area);
  }

  /** Alt+S: choose a new shell or an open tab to show next to the current one. */
  openSplit() {
    const cur = this.active;
    if (!cur) return;
    const sp = this.viewSplit();
    const n = sp ? splits.tabsOf(sp.root).length : 1;
    const full = n >= splits.MAX_PANES;
    const items = [];
    const ws = cur.groupDir();
    for (const sh of availableShells()) {
      items.push({ label: 'New ' + sh.label, detail: path.basename(ws || '') || ws, icon: '+', color: T.green, value: { shell: sh.id } });
    }
    for (const t of this.flatOrder()) {
      if (t === cur || (sp && this.inSplit(t))) continue;
      const ic = t.icon();
      items.push({ label: t.displayName(), detail: path.basename(t.groupDir() || ''), icon: ic.icon, color: ic.color, value: { tab: t } });
    }
    for (const [id, l] of Object.entries(splits.LAYOUTS)) {
      items.push({ label: 'Layout: ' + l.label, detail: `${l.panes} panes`, icon: '▦', color: T.blue, value: { layout: id } });
    }
    if (sp) items.push({ label: 'Unsplit (keep all tabs open)', icon: '▣', color: T.accent, value: { unsplit: true } });
    // divide the pane along its longer side (a cell is about twice as tall as wide)
    const pane = this.lastPanes.find((p) => p.tab === cur);
    this.dialog = new SplitDialog({
      title: full ? `Split (${n} panes, the maximum)` : `Split (${n} of ${splits.MAX_PANES} panes)`,
      target: (full ? 'Replace ' : 'Open next to ') + '"' + truncate(cur.displayName(), 30) + '":',
      items,
      dir: pane && pane.w < pane.h * 2 ? 'h' : 'v',
      onSubmit: (it, dir) => {
        this.dialog = null;
        const v = it.value;
        if (v.unsplit) { this.unsplit(); return; }
        if (v.layout) { this.applyLayout(v.layout); return; }
        const other = v.tab || this.createTab({ shell: v.shell, cwd: ws, folder: ws }, false);
        this.splitWith(other, dir);
      },
      onCancel: () => { this.dialog = null; this.scheduleRender(); },
    });
    this.scheduleRender();
  }

  /** Shows `other` next to the active tab (in its place when there are 4 panes) and focuses it. */
  splitWith(other, dir = 'v') {
    const cur = this.active;
    if (!cur || !other || other === cur) return;
    const sp = this.viewSplit();
    let root = sp ? sp.root : splits.leaf(cur);
    if (splits.tabsOf(root).includes(other)) root = splits.remove(root, other);
    root = splits.tabsOf(root).length < splits.MAX_PANES
      ? splits.insert(root, cur, other, dir)
      : splits.replace(root, cur, other);
    this.setSplit(root, other);
  }

  setSplit(root, focus) {
    this.split = { root, last: focus, zoom: false };
    this.activate(focus);
    this.onResize();
  }

  /**
   * Arranges the tabs in a ready-made layout: the panes already shown first,
   * then other tabs of the workspace, then new shells for the empty panes.
   */
  applyLayout(id) {
    const cur = this.active;
    const layout = splits.LAYOUTS[id];
    if (!cur || !layout) return;
    const sp = this.viewSplit();
    const tabs = sp ? splits.tabsOf(sp.root) : [cur];
    // fewer panes than now: make sure the active one stays
    if (tabs.indexOf(cur) >= layout.panes) tabs.splice(layout.panes - 1, 0, ...tabs.splice(tabs.indexOf(cur), 1));
    const dir = cur.groupDir();
    const group = this.ordered().find((g) => g.tabs.includes(cur));
    for (const t of group.tabs) if (!tabs.includes(t) && !t.exited) tabs.push(t);
    while (tabs.length < layout.panes) tabs.push(this.createTab({ shell: this.defaultShell(), cwd: dir, folder: dir }, false));
    this.setSplit(layout.build(tabs.slice(0, layout.panes)), cur);
  }

  unsplit() {
    if (!this.split) return;
    this.split = null;
    this.onResize();
  }

  /** Takes a tab out of the split, which ends when a single pane is left. */
  dropPane(tab) {
    const sp = this.split;
    const list = splits.tabsOf(sp.root);
    const root = splits.remove(sp.root, tab);
    if (!root || root.tab) { this.split = null; return; }
    sp.root = root;
    if (sp.last === tab) {
      const rest = splits.tabsOf(root);
      sp.last = rest[Math.min(list.indexOf(tab), rest.length - 1)];
    }
  }

  /** Removes a pane from the split; its tab stays open in the background. */
  hidePane(tab) {
    if (!this.viewSplit() || !this.inSplit(tab)) return;
    const next = splits.tabsOf(this.split.root).find((t) => t !== tab);
    this.dropPane(tab);
    if (tab === this.active) this.activate(this.split ? this.split.last : next);
    this.onResize();
  }

  /** Alt+Z: the focused pane takes the whole area, and back. */
  toggleZoom() {
    const sp = this.viewSplit();
    if (!sp) return;
    sp.zoom = !sp.zoom;
    this.prevRows = [];
    this.scheduleRender();
  }

  focusOtherPane() {
    const sp = this.viewSplit();
    if (!sp) return;
    const list = splits.tabsOf(sp.root);
    this.activate(list[(list.indexOf(this.active) + 1) % list.length]);
  }

  // ------------------------------------------------------------------ sidebar views / palette
  showView(view) {
    this.view = view;
    if (!this.sidebarOpen) { this.sidebarOpen = true; this.onResize(); }
    this.scheduleRender();
  }

  toggleSidebar() {
    this.sidebarOpen = !this.sidebarOpen;
    this.onResize();
  }

  /** Explorer: types a file's path at the prompt of the active tab (without Enter). */
  insertPath(file) {
    const t = this.active;
    // while an agent asks for approval, typed characters would answer it
    if (!t || t.exited || t.waiting || /[\x00-\x1f\x7f]/.test(file)) return;
    const cwd = /^([a-z]:|\\\\)/i.test(t.cwd || '') ? t.cwd : t.groupDir();
    const text = pathForPrompt(file, cwd, t.shell, !!t.agent) + ' ';
    t.scroll = 0;
    t.write(t.term.modes.bracketedPasteMode ? '\x1b[200~' + text + '\x1b[201~' : text);
  }

  /** Alt+Shift+P: every command and open tab, searchable. */
  openPalette() {
    const cmd = (label, key, run) => ({ label, detail: key, icon: '›', color: T.accent, run });
    const sp = this.viewSplit();
    const items = [
      cmd('New tab', 'Alt+N', () => this.newTabHere()),
      cmd('New workspace…', 'Alt+Shift+N', () => this.openNewWorkspace()),
      cmd('Split…', 'Alt+S', () => this.openSplit()),
      ...Object.entries(splits.LAYOUTS).map(([id, l]) => cmd('Split layout: ' + l.label, id === 'grid' ? 'Alt+G' : '', () => this.applyLayout(id))),
      ...(sp ? [
        cmd('Next pane', 'Alt+O', () => this.focusOtherPane()),
        cmd(sp.zoom ? 'Show all panes' : 'Maximize pane', 'Alt+Z', () => this.toggleZoom()),
        cmd('Remove pane from split (keep tab)', '', () => this.hidePane(this.active)),
        cmd('Unsplit', '', () => this.unsplit()),
      ] : []),
      cmd('Show explorer (files)', 'Alt+E', () => this.showView('files')),
      cmd('Show workspaces (agents)', 'Alt+E', () => this.showView('agents')),
      cmd('Toggle sidebar', 'Alt+B', () => this.toggleSidebar()),
      cmd('Rename tab…', 'Alt+R', () => this.renameTab()),
      cmd('Close tab', 'Alt+W', () => this.closeTab(this.active)),
      cmd('Color theme…', 'Alt+Shift+T', () => this.openThemePicker()),
      cmd('Keyboard shortcuts', 'F1', () => this.showHelp()),
      cmd('Quit TG', 'Alt+Q', () => this.askQuit()),
      ...this.flatOrder().map((t) => ({
        label: 'Go to: ' + t.displayName(),
        detail: path.basename(t.groupDir() || ''),
        icon: t.icon().icon,
        color: t.icon().color,
        run: () => { if (this.tabs.includes(t)) this.activate(t); },
      })),
    ];
    this.dialog = new PaletteDialog({
      items,
      onSubmit: (it) => { this.dialog = null; it.run(); this.scheduleRender(); },
      onCancel: () => { this.dialog = null; this.scheduleRender(); },
    });
    this.scheduleRender();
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
      case 'alt+b': this.toggleSidebar(); return;
      case 'alt+e': this.showView(this.view === 'files' && this.sidebarOpen ? 'agents' : 'files'); return;
      case 'alt+P': this.openPalette(); return;
      case 'alt+g': this.applyLayout('grid'); return;
      case 'alt+z': this.toggleZoom(); return;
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
    if (this.dialog) { this.drag = null; return; }

    // ---- dragging a divider: panes are resized for real on release
    if (this.drag) {
      if (motion && !wheel) {
        this.drag.moved = true;
        splits.drag(this.drag, m.x, m.y);
      } else {
        this.drag = null;
      }
      this.scheduleRender();
      if (motion || m.release) return;
    }
    const click = !m.release && !motion && !wheel && button === 0;
    const within = (r) => m.x >= r.x0 && m.x < r.x1;

    // ---- status bar
    if (m.y === L.H - 1) {
      const hit = click && this.statusActions.find(within);
      if (hit) hit.action();
      return;
    }

    // ---- activity bar and sidebar
    if (L.sbW && m.x < L.sbW) {
      if (wheel) {
        if (this.view === 'files') { this.filesScroll += m.b & 1 ? 3 : -3; this.scheduleRender(); }
        else this.cycle(m.b & 1 ? 1 : -1);
        return;
      }
      if (!click) return;
      const px = m.x - ACT_W;
      const hit = px >= 0 && (this.rowHits[m.y] || []).find((r) => px >= r.x0 && px < r.x1);
      const action = hit ? hit.action : px < 0 ? this.activityActions[m.y] : this.rowActions[m.y];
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
      if (!click) return;
      const btn = this.headerActions.find((r) => r.y === m.y && within(r));
      if (btn) { btn.action(); return; }
      // press on a divider starts resizing; a stacked pane's header is one too
      const div = this.lastDividers.find((d) => (d.dir === 'v'
        ? m.x === d.x && m.y >= d.y && m.y < d.y + d.len
        : m.y === d.y && m.x >= d.x && m.x < d.x + d.len));
      if (div) this.drag = { ...div };
      const hdr = this.lastPanes.find((p) => m.y === p.hy && m.x >= p.x && m.x < p.x + p.w);
      if (hdr && hdr.tab !== this.active) this.activate(hdr.tab);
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

  /** Far left column: sidebar views on top, tools at the bottom. */
  drawActivityBar(c, L) {
    const h = L.H - 1;
    const bg = mix(T.sidebarBg, '#000000', 0.3);
    c.fill(0, 0, ACT_W, h, sty({ bg }));
    this.activityActions = {};
    const button = (y, icon, on, action) => {
      if (on) c.text(0, y, '▎', fg(T.accent, bg));
      c.text(1, y, icon, fg(on ? T.textBright : T.sidebarFg, bg, { bold: on }));
      this.activityActions[y] = action;
    };
    button(1, '≡', this.view === 'agents', () => this.showView('agents'));
    button(3, '▤', this.view === 'files', () => this.showView('files'));
    if (h >= 15) {
      button(h - 8, '⌕', false, () => this.openPalette());
      button(h - 6, '▦', false, () => this.openSplit());
      button(h - 4, '◐', false, () => this.openThemePicker());
      button(h - 2, '?', false, () => this.showHelp());
    }
  }

  drawSidebar(screen, L) {
    this.drawActivityBar(screen, L);
    const w = L.sbW - ACT_W;
    const h = L.H - 1;
    const c = screen.view(ACT_W, w); // x is relative to the panel from here on
    c.fill(0, 0, w, h, S.sb);
    this.rowActions = [];
    this.rowHits = {};
    if (this.view === 'files') { this.drawFiles(c, w, h); return; }

    c.text(2, 1, 'WORKSPACES', S.sbTitle);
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
      // ▦ Split  ✻ Claude │ $ bash   (click: show the split; icons only with 3-4 panes)
      const list = splits.tabsOf(sp.root);
      lines.push({
        action: () => this.activate(sp.last || list[0]),
        draw: (y) => {
          c.text(1, y, '▦', fg(shown ? T.accent : T.sidebarDim, T.sidebarBg, { bold: true }));
          let x = c.text(3, y, 'Split', shown ? S.sbGroupActive : S.sbGroup) + 2;
          const half = Math.max(4, Math.floor((w - x - 5) / 2));
          list.forEach((t, i) => {
            if (i) x = c.text(x, y, ' │ ', S.sbDim);
            const ic = t.icon();
            x = c.text(x, y, ic.icon, fg(ic.color, T.sidebarBg, { bold: true }));
            if (list.length === 2) x = c.text(x + 1, y, truncate(t.displayName(), half - 2), t === this.active ? S.sbGroupActive : S.sbName, w - 2 - x);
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
              if (logo) this.frameIcons.push({ id: t.agent.id, x: ACT_W + x0 + 2, y, cols: 2, rows: 1, bg, opaque: true });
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
              const mark = this.paneMark(t);
              if (mark) c.text(x0 + 2, y, mark, fg(shown ? T.accent : T.sidebarDim, bg));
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
    const avail = h - top - 3; // bottom: "+ New workspace"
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

    const by = h - 2;
    c.text(2, by, '+ New workspace', S.newTab);
    if (w >= 32) c.text(w - 2 - 11, by, 'alt+shift+n', S.sbDim);
    this.rowActions[by] = () => this.openNewWorkspace();
  }

  /** Explorer view: files of the current workspace. Click a folder to open it, a file to insert its path. */
  drawFiles(c, w, h) {
    const root = this.active && this.active.groupDir();
    c.text(2, 1, 'EXPLORER', S.sbTitle);
    const name = truncate(path.basename(root || '') || root || '', w - 14);
    c.text(w - 2 - strWidth(name), 1, name, S.sbDim);
    const top = 3;
    const avail = Math.max(0, h - top - 3);
    const rows = this.files.rows(root);
    this.filesScroll = Math.max(0, Math.min(this.filesScroll, rows.length - avail));
    rows.slice(this.filesScroll, this.filesScroll + avail).forEach((r, i) => {
      const y = top + i;
      let x = 2;
      for (let d = 0; d < r.depth && x < w - 8; d++) { c.text(x, y, '│', S.divSb); x += 2; }
      if (r.dir) {
        c.text(x, y, r.open ? '▾' : '▸', S.sbDim);
        c.text(x + 2, y, truncate(r.name, w - x - 4), r.open ? S.sbGroupActive : S.sbGroup);
        this.rowActions[y] = () => { this.files.toggle(r.path); this.scheduleRender(); };
        return;
      }
      const badge = r.path && FILE_BADGE[path.extname(r.name).slice(1).toLowerCase()];
      if (badge) c.text(x, y, badge[0], fg(T[badge[1]], T.sidebarBg));
      c.text(x + 3, y, truncate(r.name, w - x - 5), r.path ? S.sb : S.sbDim);
      if (r.path) this.rowActions[y] = () => this.insertPath(r.path);
    });
    if (!rows.length && avail) c.text(2, top, 'Empty folder', S.sbDim);
    if (this.filesScroll > 0) c.text(w - 1, top, '↑', S.sbDim);
    if (rows.length - this.filesScroll > avail) c.text(w - 1, top + avail - 1, '↓', S.sbDim);
    c.text(2, h - 2, truncate('Click a file to insert its path', w - 3), S.sbDim);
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
    const items = tabs.map((t, i) => {
      const bg = t === t0 ? T.activeBg : T.stripBg;
      const mark = this.paneMark(t);
      const text = t === t0 ? fg(T.textBright, bg, { bold: true }) : fg(T.sidebarFg, bg);
      const dim = fg(T.sidebarDim, bg);
      const ic = t.icon();
      const parts = [
        [t === t0 ? '▎' : ' ', fg(T.accent, bg)],
        [ic.icon + ' ', fg(ic.color, bg, { bold: true })],
        ...(mark ? [[mark + ' ', fg(this.isVisible(t) ? T.accent : T.sidebarDim, bg)]] : []),
        [`${i + 1} `, dim],
        [truncate(t.displayName(), 18) + ' ', text],
        this.statusIcon(t, bg) || [' ', dim],
        [' × ', dim],
      ];
      return { t, parts, w: parts.reduce((a, p) => a + strWidth(p[0]), 0) };
    });
    // too many tabs: skip the first ones until the active one fits
    const end = L.W - 4;
    const ai = tabs.indexOf(t0);
    let first = 0;
    let used = items.slice(0, ai + 1).reduce((a, it) => a + it.w + 1, 0);
    while (first < ai && L.termX + used + 2 > end) used -= items[first++].w + 1;
    let x = L.termX;
    if (first) {
      c.text(x, y, '‹ ', S.stripPlus);
      this.stripActions.push({ x0: x, x1: x + 2, action: () => this.activate(tabs[first - 1]) });
      x += 2;
    }
    for (const it of items.slice(first)) {
      if (x + it.w > end && it.t !== t0) {
        c.text(end - 1, y, '›', S.stripPlus);
        this.stripActions.push({ x0: end - 1, x1: end, action: () => this.activate(it.t) });
        x = end;
        break;
      }
      const x0 = x;
      for (const [s, st] of it.parts) x = c.text(x, y, s, st, end - x);
      if (x - x0 === it.w) this.stripActions.push({ x0: x - 3, x1: x, action: () => this.closeTab(it.t) });
      this.stripActions.push({ x0, x1: x, action: () => this.activate(it.t) });
      x += 1;
    }
    const px = Math.min(x, L.W - 3);
    c.text(px, y, ' + ', S.stripPlus);
    this.stripActions.push({ x0: px, x1: px + 3, action: () => this.newTabHere() });
  }

  /** Header row of a pane: ① agent  status  model · effort  cost ...... folder  buttons */
  drawPaneHeader(c, p, focused, L) {
    const y = p.hy;
    const t = p.tab;
    const bg = focused ? T.activeBg : T.stripBg;
    const dim = fg(focused ? mix(T.sidebarDim, T.sidebarFg, 0.4) : T.sidebarDim, bg);
    const left = p.x === L.termX && L.sbW ? p.x - 1 : p.x; // cover the gap next to the sidebar
    c.fill(left, y, p.x + p.w - left, 1, sty({ bg }));

    // buttons: split, maximize, remove from the split
    const sp = this.viewSplit();
    const run = (fn) => () => { this.activate(t); fn(); };
    const buttons = [['◫', run(() => this.openSplit())]];
    if (sp) {
      buttons.push([sp.zoom ? '▣' : '□', run(() => this.toggleZoom())]);
      buttons.push(['−', () => this.hidePane(t)]);
    }
    let bx = p.x + p.w - buttons.length * 3;
    const end = bx - 1;
    for (const [icon, action] of buttons) {
      c.text(bx, y, ' ' + icon + ' ', dim);
      this.headerActions.push({ y, x0: bx, x1: bx + 3, action });
      bx += 3;
    }

    const wide = p.w >= 70;
    let x = p.x + 1;
    const mark = sp && this.paneMark(t);
    if (mark) x = c.text(x, y, mark + ' ', fg(focused ? T.accent : T.sidebarDim, bg, { bold: true }));
    const ic = t.icon();
    if (this.images && t.agent && sixel.hasIcon(t.agent.id)) {
      this.frameIcons.push({ id: t.agent.id, x, y, cols: 2, rows: 1, bg });
      x += 3;
    } else {
      x = c.text(x, y, ic.icon + ' ', fg(ic.color, bg, { bold: true }));
    }
    const title = t.customName || (t.agent ? t.agent.label : t.shellLabel || 'Shell');
    x = c.text(x, y, truncate(title, end - x), fg(focused ? T.textBright : T.sidebarFg, bg, { bold: focused }));

    // narrow panes only have room for the status glyph
    let st = null;
    if (!wide) st = this.statusIcon(t, bg);
    else if (t.exited) st = ['✕ Exited', fg(T.red, bg)];
    else if (t.waiting) st = ['? Needs your approval', fg(T.yellow, bg, { bold: true })];
    else if (t.busy) st = [SPINNER[this.frame % SPINNER.length] + ' Working', fg(T.accent, bg)];
    else if (t.unseen) st = ['● Done', fg(T.green, bg)];
    else if (t.agent) st = ['Idle', dim];
    if (st && x + 2 < end) x = c.text(x + 2, y, st[0], st[1], end - x - 2);
    if (t.agent && x + 8 < end) x = this.drawModel(c, x + 2, y, t, bg, end - x - 2);

    // ~$0.42 · 45k ctx · 1.2M tok (Claude Code sessions)
    const u = this.cfg.showCost && t.usage;
    if (u && (u.cost > 0 || u.tokens > 0)) {
      const parts = [];
      if (!u.unpriced || u.cost > 0) parts.push('~' + usage.fmtCost(u.cost));
      if (u.context) parts.push(usage.fmtTokens(u.context) + ' ctx');
      parts.push(usage.fmtTokens(u.tokens) + ' tok');
      // drop parts from the right until it fits, leaving some room for the folder
      while (parts.length && x + 2 + strWidth(parts.join(' · ')) > end - (wide ? 12 : 0)) parts.pop();
      if (parts.length) x = c.text(x + 2, y, parts.join(' · '), dim, end - x - 2);
    }
    const room = end - x - 3;
    if (t.scroll) {
      const r = `↑ ${t.scroll} lines`;
      c.text(Math.max(p.x + 1, end - strWidth(r)), y, r, fg(T.yellow, bg));
    } else if (room > 8) {
      const r = truncateLeft(homeShort(t.cwd || t.groupDir()), room);
      c.text(end - strWidth(r), y, r, dim);
    }
  }

  /** Last row: git branch, agents, cost on the left; panes, shell, theme, commands on the right. */
  drawStatusBar(c, L) {
    const y = L.H - 1;
    const bg = T.activeBg;
    c.fill(0, y, L.W, 1, S.status);
    this.statusActions = [];
    const t = this.active;
    const add = (x, [text, st, action]) => {
      const x1 = c.text(x, y, text, st);
      if (action) this.statusActions.push({ x0: x, x1, action });
      return x1;
    };
    const nAgents = this.tabs.filter((q) => q.agent).length;
    const working = this.tabs.filter((q) => q.busy).length;
    const waiting = this.tabs.filter((q) => q.waiting);
    const total = this.cfg.showCost ? this.tabs.reduce((a, q) => a + q.totalCost(), 0) : 0;
    const branch = t && gitBranch(/^([a-z]:|\\\\)/i.test(t.cwd || '') ? t.cwd : t.groupDir());

    const lefts = [[' TG ', S.badge, () => this.openPalette()]];
    if (waiting.length) lefts.push([` ? ${waiting.length} waiting `, sty({ bg: T.yellow, fg: T.badgeFg, bold: true }), () => this.activate(waiting[0])]);
    if (branch) lefts.push([` ⎇ ${truncate(branch, 28)} `, S.status, () => this.showView('files')]);
    lefts.push([` ${nAgents} agent${nAgents === 1 ? '' : 's'} `, S.statusDim, () => this.showView('agents')]);
    if (working) lefts.push([` ${SPINNER[this.frame % SPINNER.length]} ${working} working `, fg(T.accent, bg)]);
    if (total > 0) lefts.push([` ~${usage.fmtCost(total)} `, S.statusDim]);
    let x = 0;
    for (const it of lefts) {
      if (x + strWidth(it[0]) > L.W) break;
      x = add(x, it);
    }

    // most important last: dropped from the left when they don't fit
    let rights = [];
    if (t) rights.push([` ${t.shellLabel || t.shell || ''} `, S.statusDim]);
    rights.push([` ◐ ${T.label.replace(' (default)', '')} `, S.statusDim, () => this.openThemePicker()]);
    rights.push([' F1 help ', S.statusDim, () => this.showHelp()]);
    rights.push([' ⌕ Alt+Shift+P ', S.status, () => this.openPalette()]);
    const sp = this.viewSplit();
    if (sp) {
      const list = splits.tabsOf(sp.root);
      const note = sp.zoom ? ' maximized' : this.lastPanes.length < list.length ? ' (window too small)' : '';
      rights.push([` ▦ ${list.indexOf(t) + 1}/${list.length}${note} `, fg(T.accent, bg), sp.zoom ? () => this.toggleZoom() : () => this.openSplit()]);
    }
    const width = () => rights.reduce((a, r) => a + strWidth(r[0]), 0);
    while (rights.length && x + 1 + width() > L.W) rights = rights.slice(1);
    let rx = L.W - width();
    for (const it of rights) rx = add(rx, it);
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
    const { panes, dividers } = this.panes(L);
    this.lastPanes = panes;
    this.lastDividers = dividers;
    this.headerActions = [];
    // while a divider moves, don't make every app redraw at each step
    if (!(this.drag && this.drag.moved)) {
      for (const p of panes) if (p.tab.cols !== p.w || p.tab.rows !== p.h) p.tab.resize(p.w, p.h);
    }
    const c = new Canvas(L.W, L.H);
    this.frameIcons = [];
    if (L.sbW) this.drawSidebar(c, L); else { this.rowActions = []; this.rowHits = {}; }
    this.drawTabStrip(c, L);
    let cursor = null;
    for (const p of panes) {
      const focused = p.tab === t;
      this.drawPaneHeader(c, p, focused, L);
      const cur = this.drawTerm(c, p);
      if (focused) cursor = cur;
    }
    // vertical lines between panes, highlighted along the focused one
    const fp = panes.find((p) => p.tab === t);
    for (const d of dividers) {
      if (d.dir !== 'v') continue;
      for (let y = d.y; y < d.y + d.len; y++) {
        const near = fp && y >= fp.hy && y < fp.y + fp.h && (d.x === fp.x - 1 || d.x === fp.x + fp.w);
        c.text(d.x, y, '│', near ? S.dividerFocus : S.divider);
      }
    }
    this.drawStatusBar(c, L);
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
