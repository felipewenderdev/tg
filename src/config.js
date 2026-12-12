'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const DIR = process.env.TG_HOME || path.join(os.homedir(), '.tg');
const CONFIG = path.join(DIR, 'config.json');
const STATE = path.join(DIR, 'state.json');

const DEFAULTS = {
  sidebarWidth: 36, // columns
  shell: null,      // 'pwsh' | 'powershell' | 'cmd' | 'bash' | 'wsl' (default: first found)
  bell: false,      // beep when a background agent finishes
  theme: 'tg',      // tg, catppuccin, dracula, tokyonight, nord, gruvbox, rosepine
  notifications: true,   // Windows toast when an agent finishes or needs you (TG not in view)
  taskbarProgress: true, // Windows Terminal taskbar progress while agents work / wait
  showCost: true,   // estimated API cost and tokens of Claude Code sessions
  icons: 'auto',    // agent logos: 'auto' (images when the terminal supports Sixel), 'images', 'text'
};

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function load() {
  return { ...DEFAULTS, ...(readJson(CONFIG) || {}) };
}

function loadState() {
  return readJson(STATE) || {};
}

function saveState(state) {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(STATE, JSON.stringify(state, null, 2));
  } catch { /* not fatal */ }
}

/** Merges `patch` into ~/.tg/config.json, keeping the user's other keys. */
function saveConfig(patch) {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(CONFIG, JSON.stringify({ ...(readJson(CONFIG) || {}), ...patch }, null, 2));
  } catch { /* not fatal */ }
}

module.exports = { DIR, CONFIG, DEFAULTS, load, loadState, saveState, saveConfig };
