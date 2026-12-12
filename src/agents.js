'use strict';

/**
 * Known AI coding CLIs. A tab is "running an agent" when one of its descendant
 * processes matches. `name` is the process image name, `cmd` the command line
 * (only collected for interpreters such as node/python, where the image name
 * alone says nothing).
 *
 * Icons are plain Unicode glyphs so they render in any terminal font.
 */
const AGENTS = [
  {
    id: 'claude', label: 'Claude Code', icon: '✻', color: '#d97757',
    match: (p) => /^claude(\.exe)?$/i.test(p.name) || /@anthropic-ai[\\/]claude-code/i.test(p.cmd),
  },
  {
    id: 'codex', label: 'Codex', icon: '⬡', color: '#e6e6e6',
    match: (p) => /^codex([-.].*)?\.exe$/i.test(p.name) || /@openai[\\/]codex|[\\/]codex\.js\b/i.test(p.cmd),
  },
  {
    id: 'gemini', label: 'Gemini', icon: '✦', color: '#4796e3',
    match: (p) => /^gemini(\.exe)?$/i.test(p.name) || /@google[\\/]gemini-cli/i.test(p.cmd),
  },
  {
    id: 'copilot', label: 'Copilot', icon: '◉', color: '#a371f7',
    match: (p) => /^copilot(\.exe)?$/i.test(p.name) || /@github[\\/]copilot/i.test(p.cmd),
  },
  {
    id: 'cursor', label: 'Cursor Agent', icon: '⬢', color: '#d0d0d8',
    match: (p) => /^cursor-agent(\.exe)?$/i.test(p.name) || /cursor-agent/i.test(p.cmd),
  },
  {
    id: 'opencode', label: 'OpenCode', icon: '◧', color: '#f5a742',
    match: (p) => /^opencode(\.exe)?$/i.test(p.name) || /opencode-ai/i.test(p.cmd),
  },
  {
    id: 'qwen', label: 'Qwen Code', icon: '✧', color: '#8f6cf7',
    match: (p) => /^qwen(\.exe)?$/i.test(p.name) || /@qwen-code/i.test(p.cmd),
  },
  {
    id: 'amp', label: 'Amp', icon: 'ϟ', color: '#f34e3f',
    match: (p) => /^amp(\.exe)?$/i.test(p.name) || /@sourcegraph[\\/]amp/i.test(p.cmd),
  },
  {
    id: 'aider', label: 'Aider', icon: '◆', color: '#4ec94e',
    match: (p) => /^aider(\.exe)?$/i.test(p.name) || /[\\/ ]aider(\.exe)?["\s]|-m aider\b/i.test(p.cmd + ' '),
  },
  {
    id: 'grok', label: 'Grok', icon: '⊘', color: '#e8e8ee',
    match: (p) => /^grok(\.exe)?$/i.test(p.name) || /grok-cli|@vibe-kit[\\/]grok/i.test(p.cmd),
  },
  {
    id: 'antigravity', label: 'Antigravity', icon: 'Λ', color: '#f2784b',
    match: (p) => /^antigravity(\.exe)?$/i.test(p.name),
  },
  {
    id: 'goose', label: 'Goose', icon: '◭', color: '#c9c9d6',
    match: (p) => /^goose(\.exe)?$/i.test(p.name),
  },
];

/** Shell look in the sidebar when no agent is running. */
const SHELLS = {
  pwsh: { icon: '❯', color: '#5391fe' },
  powershell: { icon: '❯', color: '#2f7bd8' },
  cmd: { icon: '›', color: '#a0a0b0' },
  bash: { icon: '$', color: '#f0883e' },
  wsl: { icon: 'λ', color: '#e95420' },
};

function matchAgent(proc) {
  for (const a of AGENTS) if (a.match(proc)) return a;
  return null;
}

/**
 * Finds the agent running under `rootPid` (breadth-first, so the agent closest
 * to the shell wins over helper processes it spawns).
 */
function findAgent(rootPid, procs, children) {
  const queue = [[rootPid, 0]];
  const seen = new Set();
  while (queue.length) {
    const [pid, depth] = queue.shift();
    if (seen.has(pid) || depth > 12) continue;
    seen.add(pid);
    if (pid !== rootPid) {
      const p = procs.get(pid);
      const a = p && matchAgent(p);
      if (a) return { agent: a, pid, proc: p };
    }
    for (const c of children.get(pid) || []) queue.push([c, depth + 1]);
  }
  return null;
}

/** --model / -m and effort flags from a command line, when present. */
function flagsFromCmd(cmd) {
  if (!cmd) return {};
  const m = /(?:^|\s)(?:-m|--model)(?:\s+|=)"?([^\s"]+)/.exec(cmd);
  const e = /--effort(?:\s+|=)"?(\w+)/.exec(cmd) || /model_reasoning_effort="?(\w+)/.exec(cmd);
  return { model: m ? m[1] : null, effort: e ? e[1] : null };
}

// ---------------------------------------------------------------- defaults
const fs = require('fs');
const path = require('path');
const os = require('os');

const defaultsCache = new Map(); // file -> { mtime, value }
function cachedRead(file, parse) {
  try {
    const st = fs.statSync(file);
    const c = defaultsCache.get(file);
    if (c && c.mtime === st.mtimeMs) return c.value;
    const value = parse(fs.readFileSync(file, 'utf8'));
    defaultsCache.set(file, { mtime: st.mtimeMs, value });
    return value;
  } catch { return {}; }
}

/** Default model/effort from each agent's own config file (read-only). */
function agentDefaults(id) {
  if (id === 'codex') {
    const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    return cachedRead(path.join(home, 'config.toml'), (txt) => {
      // only top-level keys (before the first [table])
      const top = txt.split(/^\s*\[/m)[0];
      const m = /^\s*model\s*=\s*"([^"]+)"/m.exec(top);
      const e = /^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m.exec(top);
      return { model: m ? m[1] : null, effort: e ? e[1] : null };
    });
  }
  if (id === 'gemini') {
    return cachedRead(path.join(os.homedir(), '.gemini', 'settings.json'), (txt) => {
      const s = JSON.parse(txt);
      const model = (s.model && (typeof s.model === 'string' ? s.model : s.model.name)) || null;
      return { model, effort: null };
    });
  }
  return {};
}

module.exports = { AGENTS, SHELLS, matchAgent, findAgent, flagsFromCmd, agentDefaults };
