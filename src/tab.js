'use strict';

const path = require('path');
const fs = require('fs');
const pty = require('@lydell/node-pty');
const { Terminal } = require('@xterm/headless');
const claude = require('./claude');
const { SHELLS } = require('./agents');

let nextId = 1;

/** Shells available on this machine, in order of preference. */
function availableShells() {
  const list = [];
  const pwsh = claude.findExecutable('pwsh');
  if (pwsh) list.push({ id: 'pwsh', label: 'PowerShell 7', file: pwsh, args: ['-NoLogo'] });
  const ps = claude.findExecutable('powershell');
  if (ps) list.push({ id: 'powershell', label: 'PowerShell', file: ps, args: ['-NoLogo'] });
  list.push({ id: 'cmd', label: 'CMD', file: process.env.ComSpec || 'cmd.exe', args: [] });
  const gitBash = ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe']
    .find((p) => fs.existsSync(p));
  if (gitBash) list.push({ id: 'bash', label: 'Git Bash', file: gitBash, args: ['--login', '-i'] });
  const wsl = claude.findExecutable('wsl');
  if (wsl) list.push({ id: 'wsl', label: 'WSL', file: wsl, args: [] });
  return list;
}

function childEnv() {
  const env = { ...process.env, COLORTERM: 'truecolor', TG: '1' };
  // TG may itself be started from inside an agent; don't leak that to the tabs
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  delete env.CLAUDE_CODE_SSE_PORT;
  return env;
}

// Text shown by agent TUIs while they are working
const BUSY_RE = /esc to (interrupt|cancel)|\(esc to |press esc to stop|ctrl\+c to (interrupt|cancel)/i;

// Text shown by agent TUIs when they stop to ask you something (tool approval,
// edit confirmation...). Matched anywhere on the visible screen.
const WAIT_RE = new RegExp([
  /\bDo you want to (proceed|make this edit|make these edits|create|allow|run|overwrite|delete|fetch|use|execute|apply)\b/.source, // Claude, Copilot
  /\bWould you like to (run|make|apply|allow|proceed|execute)\b/.source, // Codex
  /\bAllow (execution|this|command|tool)\b.*\?/.source, // Gemini, Codex
  /\bApply this change\?/.source, // Gemini
  /\bYes, allow (once|always)\b/.source,
  /\bWaiting for (your )?(approval|confirmation|permission)\b/.source,
].join('|'), 'i');

// y/n questions only count on the last lines (the prompt the cursor is on)
const YN_RE = /\[y\/n\]|\(y\/n\)|\(Y\)es\/\(N\)o/i;

/** Is a screen (lines, bottom first) asking the user something? */
function detectWaiting(lines) {
  let nonEmpty = 0;
  for (const s of lines) {
    if (!s.trim()) continue;
    nonEmpty++;
    if (WAIT_RE.test(s)) return true;
    if (nonEmpty <= 3 && YN_RE.test(s)) return true;
  }
  return false;
}

class Tab {
  /** opts: { shell?, cwd, folder?, name?, cols, rows } */
  constructor(opts, events) {
    this.id = nextId++;
    this.shell = opts.shell || null;
    this.cwd = opts.cwd;
    this.folder = opts.folder || opts.cwd; // workspace this tab belongs to
    this.customName = opts.name || null;
    this.events = events; // { onOutput, onUpdate, onBell, onExit }

    this.cols = opts.cols;
    this.rows = opts.rows;
    this.title = '';
    this.exited = false;
    this.exitCode = null;
    this.scroll = 0;       // lines scrolled back from the bottom
    this.unseen = false;   // agent finished / bell while in background
    this.lastOutput = 0;
    this.error = null;

    // agent detection (filled by the app's poller)
    this.agent = null;     // entry from AGENTS
    this.agentPid = null;
    this.agentProc = null;
    this.claude = null;    // ~/.claude/sessions/<pid>.json when the agent is Claude Code
    this.model = null;     // from transcript / logs
    this.effort = null;
    this.screenModel = null;
    this.screenEffort = null;
    this.liveEffort = null;
    this.screenBusy = false;
    this.screenWaiting = false;
    this.usage = null;     // { cost, tokens, context } of the current Claude session
    this.pastCost = 0;     // cost of earlier sessions run in this tab
    this.sessionCosts = new Map(); // sessionId -> cost

    this.term = new Terminal({
      cols: this.cols, rows: this.rows, scrollback: 10000, allowProposedApi: true,
    });
    this.term.onTitleChange((t) => { this.title = t; this.events.onUpdate(this); });
    this.term.onBell(() => this.events.onBell(this));
    // replies to terminal queries (cursor position, device attributes...) go back to the app
    this.term.onData((d) => { if (this.pty && !this.exited) this.pty.write(d); });
    // cwd reporting: OSC 7 (file://host/path) and Windows Terminal's OSC 9;9;"path"
    this.term.parser.registerOscHandler(7, (data) => {
      const m = /^file:\/\/[^/]*\/(.*)$/.exec(data);
      if (m) {
        let p = decodeURIComponent(m[1]);
        p = /^[a-zA-Z]:/.test(p) ? p.replace(/\//g, '\\') : '/' + p;
        this.cwd = p;
      }
      return false;
    });
    this.term.parser.registerOscHandler(9, (data) => {
      if (data.startsWith('9;')) this.cwd = data.slice(2).replace(/^"|"$/g, '');
      return false;
    });

    this.start();
  }

  get pid() { return this.pty ? this.pty.pid : 0; }

  /** Is the agent in this tab stopped, waiting for the user to approve / answer? */
  get waiting() {
    if (!this.agent || this.exited) return false;
    if (this.claude && /wait|permission|approv|input/i.test(this.claude.status || '')) return true;
    return this.screenWaiting;
  }

  /** Is the agent in this tab working right now? */
  get busy() {
    if (!this.agent || this.exited || this.waiting) return false;
    if (this.claude && this.claude.status) return this.claude.status === 'busy';
    return this.screenBusy;
  }

  /** 'exited' | 'waiting' | 'busy' | 'idle' */
  get state() {
    if (this.exited) return 'exited';
    if (this.waiting) return 'waiting';
    if (this.busy) return 'busy';
    return 'idle';
  }

  /** Estimated cost of every agent session run in this tab. */
  totalCost() {
    let c = 0;
    for (const v of this.sessionCosts.values()) c += v;
    return c;
  }

  start() {
    this.exited = false;
    this.exitCode = null;
    this.error = null;
    const shells = availableShells();
    const sh = shells.find((s) => s.id === this.shell) || shells[0];
    this.shell = sh.id;
    this.shellLabel = sh.label;
    try {
      this.pty = pty.spawn(sh.file, sh.args, {
        name: 'xterm-256color', cols: this.cols, rows: this.rows, cwd: this.cwd, env: childEnv(),
      });
    } catch (e) {
      this.fail('Failed to start ' + sh.label + ': ' + e.message);
      return;
    }
    const p = this.pty;
    p.onData((d) => {
      if (this.disposed) return;
      this.lastOutput = Date.now();
      this.term.write(d, () => this.events.onOutput(this));
    });
    p.onExit(({ exitCode }) => {
      if (p !== this.pty) return;
      this.exited = true;
      this.exitCode = exitCode;
      this.clearAgent();
      this.events.onExit(this);
    });
  }

  fail(msg) {
    this.exited = true;
    this.exitCode = -1;
    this.error = msg;
    this.term.write('\r\n\x1b[31m' + msg + '\x1b[0m\r\n');
  }

  restart() {
    this.term.write('\r\n');
    this.start();
  }

  clearAgent() {
    this.agent = this.agentPid = this.agentProc = this.claude = null;
    this.model = this.effort = this.screenModel = this.screenEffort = this.liveEffort = null;
    this.screenBusy = this.screenWaiting = false;
    this.usage = null;
  }

  write(data) {
    if (this.pty && !this.exited) this.pty.write(data);
  }

  resize(cols, rows) {
    if (cols < 2 || rows < 1) return;
    if (cols === this.cols && rows === this.rows) return;
    this.cols = cols;
    this.rows = rows;
    this.term.resize(cols, rows);
    if (this.pty && !this.exited) {
      try { this.pty.resize(cols, rows); } catch { /* exited meanwhile */ }
    }
  }

  /**
   * Stops the shell. Resolves when ConPTY reports that it is gone: node-pty's
   * kill() on Windows finishes its cleanup asynchronously, and a process that
   * exits before that can hang (see App.quit).
   */
  kill() {
    const p = this.pty;
    if (!p || this.exited) { this.exited = true; return Promise.resolve(); }
    const gone = new Promise((resolve) => p.onExit(() => resolve()));
    this.exited = true;
    try { p.kill(); } catch { return Promise.resolve(); /* already gone */ }
    return gone;
  }

  /** Kills the shell and frees the emulator. Resolves like kill(). */
  dispose() {
    const gone = this.kill();
    this.disposed = true;
    try { this.term.dispose(); } catch { /* ignore */ }
    return gone;
  }

  /** Name: user's > Claude session name > agent > shell title > shell. */
  displayName() {
    if (this.customName) return this.customName;
    if (this.claude && this.claude.name) return this.claude.name;
    if (this.agent) return this.agent.label;
    if (this.title) {
      const t = this.title.trim();
      const base = path.basename(t).replace(/\.exe$/i, '');
      return /[\\/]/.test(t) && base ? base : t;
    }
    return this.shellLabel || 'Shell';
  }

  /** Icon + color for the sidebar: the agent's, or the shell's. */
  icon() {
    if (this.agent) return { icon: this.agent.icon, color: this.agent.color };
    return SHELLS[this.shell] || { icon: '›', color: '#a0a0b0' };
  }

  groupDir() {
    return this.folder;
  }

  // ---------------------------------------------------------------- screen scraping
  /** Lines of the visible screen, bottom first. */
  *screenLines() {
    const buf = this.term.buffer.active;
    const top = Math.max(0, buf.length - this.rows);
    for (let y = buf.length - 1; y >= top; y--) {
      const line = buf.getLine(y);
      if (line) yield line.translateToString(true);
    }
  }

  /**
   * Reads what the agent shows on screen: working indicator, model banner
   * ("Haiku 5.5 with low effort", "gpt-5-codex high", "gemini-2.5-pro"...) and
   * Claude's live effort hint ("◐ medium · /effort").
   */
  scanScreen() {
    if (!this.agent) return;
    const id = this.agent.id;
    let busy = false;
    let live = null;
    let model = null;
    let effort = null;
    const lines = [...this.screenLines()];
    const modelRe = id === 'claude'
      ? /\b(Opus|Sonnet|Haiku|Fable)\s+(\d+(?:\.\d+)?)(?:\s+with\s+(low|medium|high|xhigh|max)\s+effort)?/
      : id === 'gemini'
        ? /\b(gemini-[\w.-]+)/i
        : /\b(gpt-[\w.-]+|o[134](?:-mini|-pro)?|codex-[\w.-]+)\b(?:\s+(minimal|low|medium|high|xhigh))?/i;
    for (const s of lines) {
      if (!busy && BUSY_RE.test(s)) busy = true;
      if (!live) {
        const m = /\b(low|medium|high|xhigh|max) · \/effort\b/.exec(s);
        if (m) live = m[1];
      }
      if (!model) {
        const m = modelRe.exec(s);
        if (m) {
          if (id === 'claude') {
            model = `claude-${m[1].toLowerCase()}-${m[2].replace('.', '-')}`;
            effort = m[3] || null;
          } else {
            model = m[1];
            effort = m[2] || null;
          }
        }
      }
    }
    // Claude's banner may have scrolled into the normal buffer's history
    if (!model && id === 'claude') {
      const buf = this.term.buffer.normal;
      for (let y = buf.length - 1; y >= 0 && !model; y--) {
        const line = buf.getLine(y);
        const m = line && modelRe.exec(line.translateToString(true));
        if (m) { model = `claude-${m[1].toLowerCase()}-${m[2].replace('.', '-')}`; effort = m[3] || null; }
      }
    }
    this.screenBusy = busy;
    this.screenWaiting = detectWaiting(lines);
    this.liveEffort = live;
    if (model) { this.screenModel = model; this.screenEffort = effort; }
  }

  /** { model, effort } best known for the running agent, or null. */
  modelInfo() {
    if (!this.agent) return null;
    const flags = this.agentFlags || {};
    let d = {};
    if (this.agent.id === 'claude') d = claude.defaults();
    else if (this.agentDefaults) d = this.agentDefaults;
    return {
      model: this.model || this.screenModel || flags.model || d.model || null,
      effort: this.liveEffort || this.effort || this.screenEffort || flags.effort || d.effort || null,
    };
  }

  serialize() {
    return { shell: this.shell, cwd: this.cwd, folder: this.folder, name: this.customName };
  }
}

module.exports = { Tab, availableShells, detectWaiting };
