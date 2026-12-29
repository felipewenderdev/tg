'use strict';

const fs = require('fs');
const path = require('path');

// The Explorer view (read-only file tree) and the git branch for the status bar.

const TTL = 2000;        // ms a folder listing / branch is reused
const MAX_ENTRIES = 500; // per folder
const HIDDEN = new Set(['.git', '.DS_Store', 'Thumbs.db', 'desktop.ini']);

class FileTree {
  constructor() {
    this.expanded = new Set(); // absolute folder paths
    this.cache = new Map();    // folder -> { at, entries }
  }

  list(dir) {
    const hit = this.cache.get(dir);
    if (hit && Date.now() - hit.at < TTL) return hit.entries;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
        .filter((e) => !HIDDEN.has(e.name))
        .map((e) => ({ name: e.name, path: path.join(dir, e.name), dir: e.isDirectory() }))
        .sort((a, b) => b.dir - a.dir || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
    } catch { /* unreadable: shown empty */ }
    if (entries.length > MAX_ENTRIES) {
      const more = entries.length - MAX_ENTRIES;
      entries = [...entries.slice(0, MAX_ENTRIES), { name: `… ${more} more`, path: null, dir: false }];
    }
    this.cache.set(dir, { at: Date.now(), entries });
    return entries;
  }

  toggle(dir) {
    if (!this.expanded.delete(dir)) this.expanded.add(dir);
  }

  /** Visible rows under `root`: { name, path, dir, depth, open } */
  rows(root) {
    const out = [];
    const walk = (dir, depth) => {
      for (const e of this.list(dir)) {
        const open = e.dir && this.expanded.has(e.path);
        out.push({ ...e, depth, open });
        if (open) walk(e.path, depth + 1);
      }
    };
    if (root) walk(root, 0);
    return out;
  }
}

/**
 * How to write a file's path at the prompt of a shell or agent: relative to
 * its folder when inside it, quoted only when needed.
 */
function pathForPrompt(file, cwd, shell, isAgent) {
  const rel = path.relative(cwd, file);
  let p = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : file;
  if (isAgent || shell === 'bash' || shell === 'wsl') p = p.replace(/\\/g, '/');
  if (/^[\p{L}\p{N}_.:/\\-]+$/u.test(p)) return p;
  if (isAgent || shell === 'cmd') return `"${p}"`;
  if (shell === 'bash' || shell === 'wsl') return `'${p.replace(/'/g, "'\\''")}'`;
  return `'${p.replace(/'/g, "''")}'`; // PowerShell
}

const branches = new Map(); // folder -> { at, branch }

/** Current git branch (or short commit) of a folder, read straight from .git; null outside a repo. */
function gitBranch(dir) {
  if (!dir) return null;
  const hit = branches.get(dir);
  if (hit && Date.now() - hit.at < TTL) return hit.branch;
  let branch = null;
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    try {
      let git = path.join(d, '.git');
      // worktrees and submodules: .git is a file that points to the real folder
      if (fs.statSync(git).isFile()) git = path.resolve(d, fs.readFileSync(git, 'utf8').replace(/^gitdir:\s*/, '').trim());
      const head = fs.readFileSync(path.join(git, 'HEAD'), 'utf8').trim();
      const m = /^ref: refs\/heads\/(.+)$/.exec(head);
      branch = m ? m[1] : head.slice(0, 7);
      break;
    } catch { /* not here: look in the parent */ }
    if (path.dirname(d) === d) break;
  }
  branches.set(dir, { at: Date.now(), branch });
  return branch;
}

module.exports = { FileTree, pathForPrompt, gitBranch };
