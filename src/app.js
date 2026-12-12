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
const { sty, truncate, truncateLeft, strWidth } = require('./util');
const { NewTabDialog, PromptDialog, ConfirmDialog, HelpDialog } = require('./dialogs');

function debug(...a) {
  if (!process.env.TG_DEBUG) return;
  require('fs').appendFileSync(process.env.TG_DEBUG, a.map((x) => (x && x.stack) || String(x)).join(' ') + '\n');
}

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

// ---- chrome styles
const S = {
  sb: sty({ bg: T.sidebarBg, fg: T.sidebarFg }),
  sbDim: sty({ bg: T.sidebarBg, fg: T.sidebarDim }),
  sbBrand: sty({ bg: T.sidebarBg, fg: T.accent, bold: true }),
  sbGroup: sty({ bg: T.sidebarBg, fg: T.sidebarFg }),
  sbGroupActive: sty({ bg: T.sidebarBg, fg: '#ffffff', bold: true }),
  strip: sty({ bg: T.stripBg, fg: T.sidebarDim }),
  stripActive: sty({ fg: '#ffffff' }),
  stripPlus: sty({ bg: T.stripBg, fg: T.accent }),
  badge: sty({ bg: T.accent, fg: '#1a1110', bold: true }),
  sbName: sty({ bg: T.sidebarBg, fg: T.sidebarFg }),
  act: sty({ bg: T.activeBg, fg: '#ffffff' }),
  actName: sty({ bg: T.activeBg, fg: '#ffffff' }),
  actDim: sty({ bg: T.activeBg, fg: T.sidebarDim }),
  actBar: sty({ bg: T.activeBg, fg: T.accent, bold: true }),
  newTab: sty({ bg: T.sidebarBg, fg: T.accent }),
  banner: sty({ bg: '#5c2b30', fg: '#ffffff' }),
  bannerKey: sty({ bg: '#5c2b30', fg: T.yellow, bold: true }),
};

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
    this.out = process.stdout;
    this.tabs = [];
    this.active = null;
    this.dialog = null;
    this.sidebarOpen = true;
    this.collapsed = new Set();
    this.prevRows = [];
    this.rowActions = [];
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
      '\x1b[2J',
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
      config.saveState(this.state);
    } catch { /* ignore */ }
    // restore first: killing a pty can raise a console CTRL_C event
    this.restoreTerminal();
    this.procs.stop();
    for (const t of this.tabs) t.dispose();
    process.exit(0);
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
    for (const t of this.tabs) t.resize(L.termW, L.termH);
    this.prevRows = [];
    this.out.write('\x1b[2J');
    this.render();
  }

  // ------------------------------------------------------------------ tabs
  createTab(opts, activate = true) {
    const L = this.layout();
    const tab = new Tab({ ...opts, cols: L.termW, rows: L.termH }, {
      onOutput: (t) => { if (t === this.active) this.scheduleRender(); },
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
    if (tok.type === 'focus') {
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
    if (m.y < L.termY || m.y >= L.termY + L.termH || m.x < L.termX) return;

    // ---- terminal area
    const t = this.active;
    if (!t) return;
    const modes = t.term.modes;
    const lx = m.x - L.termX + 1;
    const ly = m.y - L.termY + 1;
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
        const wasBusy = t.busy;
        if (t.agent.id === 'claude') {
          // npm installs run claude under node; the session file is keyed by that pid
          t.claude = sessions.get(t.agentPid) || null;
          if (t.claude) {
            const file = await claude.transcriptPath(t.claude.sessionId, t.claude.cwd);
            const lm = file ? await claude.lastModel(file) : null;
            if (lm) { t.model = lm.model; t.effort = lm.effort; }
          }
        } else {
          t.agentDefaults = agents.agentDefaults(t.agent.id);
        }
        t.scanScreen();
        // finished while in background -> mark as unseen
        if (wasBusy && !t.busy && t !== this.active) {
          t.unseen = true;
          if (this.cfg.bell) this.out.write('\x07');
        }
      }
    } catch (e) { debug('poll', e); }
    this.polling = false;
    this.scheduleRender();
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
    if (t.busy) return [spin, fg(T.accent, bg)];
    if (t.unseen) return ['●', fg(T.yellow, bg)];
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

  drawSidebar(c, L) {
    const w = L.sbW;
    const h = L.H;
    c.fill(0, 0, w, h, S.sb);
    this.rowActions = [];

    // brand
    c.text(2, 1, 'tg', S.sbBrand);
    c.text(5, 1, 'workspaces', S.sbDim);

    const lines = []; // { draw(y), action, tab }
    for (const g of this.ordered()) {
      const collapsed = this.collapsed.has(g.key);
      const label = path.basename(g.dir || '') || g.dir || '?';
      const hasActive = g.tabs.includes(this.active);
      const busy = g.tabs.filter((t) => t.busy).length;
      // workspace header: ▾ 📁 name ............ 3
      lines.push({
        action: () => {
          if (collapsed) this.collapsed.delete(g.key); else this.collapsed.add(g.key);
          this.scheduleRender();
        },
        draw: (y) => {
          c.text(1, y, collapsed ? '▸' : '▾', S.sbDim);
          c.text(3, y, '📁', S.sb, 2);
          const right = busy ? `${SPINNER[this.frame % SPINNER.length]} ${g.tabs.length}` : String(g.tabs.length);
          c.text(6, y, truncate(label, w - 9 - strWidth(right)), hasActive ? S.sbGroupActive : S.sbGroup);
          c.text(w - 2 - strWidth(right), y, right, busy ? fg(T.accent, T.sidebarBg) : S.sbDim);
        },
      });
      if (!collapsed) {
        for (const t of g.tabs) {
          const isActive = t === this.active;
          const bg = isActive ? T.activeBg : T.sidebarBg;
          const activate = () => this.activate(t);
          const rowBase = (y) => {
            c.fill(0, y, w, 1, isActive ? S.act : S.sb);
            if (isActive) c.text(0, y, '▎', S.actBar);
          };
          // agent / shell icon + name ............ status
          lines.push({
            tab: t,
            action: activate,
            draw: (y) => {
              rowBase(y);
              const ic = t.icon();
              c.text(4, y, ic.icon, fg(ic.color, bg, { bold: true }));
              const nameSt = isActive ? S.actName : t.unseen ? fg('#ffffff', bg) : S.sbName;
              c.text(6, y, truncate(t.displayName(), w - 10), nameSt);
              const status = this.statusIcon(t, bg);
              if (status) c.text(w - 3, y, status[0], status[1]);
            },
          });
          // model · effort (agents only)
          if (t.agent) {
            lines.push({
              tab: t,
              action: activate,
              draw: (y) => { rowBase(y); this.drawModel(c, 6, y, t, bg, w - 8); },
            });
          }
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
    let x = c.text(2, sy, `${nAgents} agent${nAgents === 1 ? '' : 's'}`, S.sbDim);
    x = c.text(x, sy, ' · ', S.sbDim);
    c.text(x, sy, `${working} working`, working ? fg(T.accent, T.sidebarBg) : S.sbDim);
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

  /** Row 1 of the right pane: [workspace] agent  model · effort  status ...... cwd */
  drawPaneHeader(c, L) {
    const y = 1;
    const t = this.active;
    if (!t) return;
    const end = L.W - 1;
    let x = L.termX + 1;
    const ws = path.basename(t.groupDir() || '') || t.groupDir() || '';
    x = c.text(x, y, ' ' + truncate(ws, 24) + ' ', S.badge);
    x += 2;
    if (t.agent) {
      x = c.text(x, y, t.agent.label.split(' ')[0].toLowerCase(), fg(t.agent.color, null, { bold: true }));
      x += 2;
      x = this.drawModel(c, x, y, t, null, Math.max(0, end - x));
    } else {
      x = c.text(x, y, t.shellLabel || 'shell', fg(T.sidebarDim));
    }
    let st = null;
    if (t.exited) st = ['✕ Exited', T.red];
    else if (t.busy) st = [SPINNER[this.frame % SPINNER.length] + ' Working', T.accent];
    else if (t.unseen) st = ['● Done', T.yellow];
    else if (t.agent) st = ['Idle', T.sidebarDim];
    if (st && x + 4 < end) { x += 2; x = c.text(x, y, st[0], fg(st[1]), end - x); }
    const right = t.scroll ? `↑ ${t.scroll} lines` : homeShort(t.groupDir());
    const room = end - x - 3;
    if (room > 8) {
      const r = t.scroll ? right : truncateLeft(right, room);
      c.text(end - strWidth(r), y, r, t.scroll ? fg(T.yellow) : fg(T.sidebarDim));
    }
  }

  drawTerm(c, L, t) {
    if (!t) return null;
    const term = t.term;
    const buf = term.buffer.active;
    if (t.scroll > buf.baseY) t.scroll = buf.baseY;
    const top = buf.baseY - t.scroll;
    const cell = buf.getNullCell();
    const cols = Math.min(L.termW, term.cols);
    const rows = Math.min(L.termH, term.rows);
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
        c.put(L.termX + x, L.termY + y, ch, st, w);
      }
    }

    if (t.exited) {
      const y = L.termY + L.termH - 1;
      c.fill(L.termX, y, L.termW, 1, S.banner);
      let x = c.text(L.termX + 1, y, t.error ? 'Failed to start' : `Process exited (code ${t.exitCode})`, S.banner);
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
    return { x: L.termX + cx, y: L.termY + cy };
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
    if (t && (t.cols !== L.termW || t.rows !== L.termH)) t.resize(L.termW, L.termH);
    const c = new Canvas(L.W, L.H);
    if (L.sbW) this.drawSidebar(c, L); else this.rowActions = [];
    this.drawTabStrip(c, L);
    this.drawPaneHeader(c, L);
    let cursor = this.drawTerm(c, L, t);
    if (this.dialog) cursor = this.dialog.draw(c) || null;

    let out = '\x1b[?2026h\x1b[?25l';
    for (let y = 0; y < L.H; y++) {
      const row = c.row(y);
      if (this.prevRows[y] !== row) {
        out += `\x1b[${y + 1};1H` + row;
        this.prevRows[y] = row;
      }
    }
    this.prevRows.length = L.H;
    if (cursor) out += `\x1b[${cursor.y + 1};${cursor.x + 1}H\x1b[?25h`;
    out += '\x1b[?2026l';
    this.out.write(out);
  }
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
