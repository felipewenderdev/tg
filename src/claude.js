'use strict';

/**
 * Claude Code integration: everything here is read-only, from files Claude Code
 * already writes. Nothing in the user's Claude config is changed.
 *
 *   ~/.claude/sessions/<pid>.json         -> sessionId, cwd, name, status (busy/idle)
 *   ~/.claude/projects/<cwd>/<id>.jsonl   -> transcript; assistant entries carry model + effort
 *   ~/.claude/settings.json               -> default model / effort
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');

const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const SESSIONS_DIR = path.join(CLAUDE_DIR, 'sessions');
const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');

// ---------------------------------------------------------------- executables
function findExecutable(name) {
  const exts = (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean);
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const hasExt = path.extname(name) !== '';
  for (const dir of dirs) {
    const candidates = hasExt ? [name] : exts.map((e) => name + e.toLowerCase());
    for (const c of candidates) {
      const full = path.join(dir, c);
      try {
        if (fs.statSync(full).isFile()) return full;
      } catch { /* not here */ }
    }
  }
  return null;
}

// ---------------------------------------------------------------- model names
function modelFamily(id) {
  if (!id) return 'other';
  const m = /(opus|sonnet|haiku|fable)/i.exec(id);
  return m ? m[1].toLowerCase() : 'other';
}

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/** claude-opus-5-5 -> "Opus 5.5", "sonnet" -> "Sonnet", claude-3-5-haiku-2024... -> "Haiku 3.5" */
function formatModel(id) {
  if (!id) return null;
  let s = String(id).trim();
  const ctx = /\[1m\]$/i.test(s) ? ' 1M' : '';
  s = s.replace(/\[.*?\]$/, '');
  let m = /^(?:[a-z]+\.)?(?:anthropic\.)?claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(?:-v\d.*)?$/i.exec(s);
  if (m) return cap(m[1].toLowerCase()) + ' ' + m[2] + (m[3] ? '.' + m[3] : '') + ctx;
  m = /claude-(\d+)(?:-(\d+))?-([a-z]+)/i.exec(s);
  if (m) return cap(m[3].toLowerCase()) + ' ' + m[1] + (m[2] ? '.' + m[2] : '') + ctx;
  if (/^(opus|sonnet|haiku|fable)$/i.test(s)) return cap(s.toLowerCase()) + ctx;
  if (/^opusplan$/i.test(s)) return 'Opus Plan';
  return s + ctx;
}

// ---------------------------------------------------------------- settings
let settingsCache = { mtime: 0, value: {} };
function readSettings() {
  const file = path.join(CLAUDE_DIR, 'settings.json');
  try {
    const st = fs.statSync(file);
    if (st.mtimeMs !== settingsCache.mtime) {
      settingsCache = { mtime: st.mtimeMs, value: JSON.parse(fs.readFileSync(file, 'utf8')) };
    }
  } catch { /* no settings */ }
  return settingsCache.value;
}

/** Default model/effort Claude Code would use when no flag is passed. */
function defaults() {
  const s = readSettings();
  const model = process.env.ANTHROPIC_MODEL || s.model || null;
  let effort = s.effortLevel || null;
  if (s.modelSettings && typeof s.modelSettings === 'object') {
    // look for an exact id, otherwise any entry of the same family
    const fam = modelFamily(model);
    for (const [id, cfg] of Object.entries(s.modelSettings)) {
      if (!cfg || !cfg.effortLevel) continue;
      if (id === model) { effort = cfg.effortLevel; break; }
      if (!effort && fam !== 'other' && modelFamily(id) === fam) effort = cfg.effortLevel;
    }
  }
  return { model, effort };
}

// ---------------------------------------------------------------- sessions
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** Map<pid, sessionInfo> of live Claude Code sessions on this machine. */
async function readSessions() {
  const out = new Map();
  let files;
  try { files = await fsp.readdir(SESSIONS_DIR); } catch { return out; }
  await Promise.all(files.filter((f) => /^\d+\.json$/.test(f)).map(async (f) => {
    try {
      const info = JSON.parse(await fsp.readFile(path.join(SESSIONS_DIR, f), 'utf8'));
      const pid = info.pid || parseInt(f, 10);
      if (pidAlive(pid)) out.set(pid, info);
    } catch { /* being written / invalid */ }
  }));
  return out;
}

// ---------------------------------------------------------------- transcripts
const pathCache = new Map(); // sessionId -> transcript path

async function exists(p) {
  try { await fsp.access(p); return true; } catch { return false; }
}

async function transcriptPath(sessionId, cwd) {
  if (!sessionId) return null;
  const cached = pathCache.get(sessionId);
  if (cached && await exists(cached)) return cached;
  const file = sessionId + '.jsonl';
  if (cwd) {
    const p = path.join(PROJECTS_DIR, cwd.replace(/[^a-zA-Z0-9]/g, '-'), file);
    if (await exists(p)) { pathCache.set(sessionId, p); return p; }
  }
  let dirs;
  try { dirs = await fsp.readdir(PROJECTS_DIR); } catch { return null; }
  for (const d of dirs) {
    const p = path.join(PROJECTS_DIR, d, file);
    if (await exists(p)) { pathCache.set(sessionId, p); return p; }
  }
  return null;
}

const modelCache = new Map(); // path -> { size, mtime, result }

/** Latest { model, effort } used by the main (non-subagent) conversation. */
async function lastModel(file) {
  let st;
  try { st = await fsp.stat(file); } catch { return null; }
  const c = modelCache.get(file);
  if (c && c.size === st.size && c.mtime === st.mtimeMs) return c.result;

  let result = null;
  let fh;
  try {
    fh = await fsp.open(file, 'r');
    for (let chunk = 256 * 1024; ; chunk *= 4) {
      const start = Math.max(0, st.size - chunk);
      const len = st.size - start;
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, start);
      const lines = buf.toString('utf8').split('\n');
      if (start > 0) lines.shift(); // partial first line
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line.includes('"type":"assistant"') || !line.includes('"model"')) continue;
        let o;
        try { o = JSON.parse(line); } catch { continue; }
        if (o.type !== 'assistant' || o.isSidechain) continue;
        const model = o.message && o.message.model;
        if (!model || model === '<synthetic>') continue;
        result = { model, effort: o.effort || o.perTurnEffort || null };
        break;
      }
      if (result || start === 0 || chunk >= 16 * 1024 * 1024) break;
    }
  } catch { /* unreadable */ } finally {
    if (fh) await fh.close().catch(() => {});
  }
  modelCache.set(file, { size: st.size, mtime: st.mtimeMs, result });
  return result;
}

module.exports = {
  CLAUDE_DIR, findExecutable, formatModel, modelFamily, defaults,
  readSessions, transcriptPath, lastModel, pidAlive,
};
