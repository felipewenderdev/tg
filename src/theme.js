'use strict';

// Color themes for TG's own chrome (sidebar, tab strip, header, dialogs). The
// terminal area keeps your terminal's own background/foreground.
//
// `theme` is a single mutable object: applyTheme() swaps its values in place,
// so every module that did `const T = require('./theme')` sees the change.
// Modules that precompute styles register a refresher with onThemeChange().

function make(p) {
  return {
    name: p.name,
    label: p.label,
    sidebarBg: p.bg,
    sidebarFg: p.fg,
    sidebarDim: p.dim,
    groupFg: p.dim,
    activeBg: p.activeBg,
    stripBg: p.bg,
    textBright: p.bright,
    accent: p.accent,
    badgeFg: p.badgeFg || p.bg,
    green: p.green,
    yellow: p.yellow,
    red: p.red,
    blue: p.blue,
    purple: p.purple,
    cyan: p.cyan,
    orange: p.orange,
    bannerBg: p.bannerBg,
    dialogBg: p.dialogBg,
    dialogFg: p.fg,
    dialogBorder: p.border,
    dialogSel: p.sel,
    inputBg: p.inputBg,
    model: {
      opus: p.accent,
      sonnet: p.blue,
      haiku: p.green,
      fable: p.purple,
      other: p.cyan,
    },
    effort: {
      low: p.dim,
      medium: p.fg,
      high: p.yellow,
      xhigh: p.orange,
      max: p.red,
    },
  };
}

const THEMES = [
  make({
    name: 'tg', label: 'TG (default)',
    bg: '#111117', activeBg: '#1d1d2a', fg: '#a9a9bc', dim: '#55556a', bright: '#ffffff',
    accent: '#d97757', badgeFg: '#1a1110',
    green: '#7fd88f', yellow: '#e5c07b', red: '#e06c75', blue: '#61afef', purple: '#c678dd', cyan: '#56b6c2', orange: '#f0a35e',
    bannerBg: '#5c2b30', dialogBg: '#16161f', border: '#33334a', sel: '#2c2c44', inputBg: '#262636',
  }),
  make({
    name: 'catppuccin', label: 'Catppuccin Mocha',
    bg: '#181825', activeBg: '#313244', fg: '#bac2de', dim: '#6c7086', bright: '#cdd6f4',
    accent: '#fab387', badgeFg: '#11111b',
    green: '#a6e3a1', yellow: '#f9e2af', red: '#f38ba8', blue: '#89b4fa', purple: '#cba6f7', cyan: '#94e2d5', orange: '#fab387',
    bannerBg: '#5a2d3c', dialogBg: '#1e1e2e', border: '#45475a', sel: '#313244', inputBg: '#313244',
  }),
  make({
    name: 'dracula', label: 'Dracula',
    bg: '#21222c', activeBg: '#44475a', fg: '#c9c9d1', dim: '#6272a4', bright: '#f8f8f2',
    accent: '#ff79c6', badgeFg: '#21222c',
    green: '#50fa7b', yellow: '#f1fa8c', red: '#ff5555', blue: '#8be9fd', purple: '#bd93f9', cyan: '#8be9fd', orange: '#ffb86c',
    bannerBg: '#5c2530', dialogBg: '#282a36', border: '#44475a', sel: '#44475a', inputBg: '#343746',
  }),
  make({
    name: 'tokyonight', label: 'Tokyo Night',
    bg: '#16161e', activeBg: '#292e42', fg: '#a9b1d6', dim: '#565f89', bright: '#c0caf5',
    accent: '#7aa2f7', badgeFg: '#16161e',
    green: '#9ece6a', yellow: '#e0af68', red: '#f7768e', blue: '#7aa2f7', purple: '#bb9af7', cyan: '#7dcfff', orange: '#ff9e64',
    bannerBg: '#4a2533', dialogBg: '#1a1b26', border: '#414868', sel: '#292e42', inputBg: '#24283b',
  }),
  make({
    name: 'nord', label: 'Nord',
    bg: '#2e3440', activeBg: '#3b4252', fg: '#d8dee9', dim: '#616e88', bright: '#eceff4',
    accent: '#88c0d0', badgeFg: '#2e3440',
    green: '#a3be8c', yellow: '#ebcb8b', red: '#bf616a', blue: '#81a1c1', purple: '#b48ead', cyan: '#8fbcbb', orange: '#d08770',
    bannerBg: '#5b3a42', dialogBg: '#3b4252', border: '#4c566a', sel: '#434c5e', inputBg: '#434c5e',
  }),
  make({
    name: 'gruvbox', label: 'Gruvbox Dark',
    bg: '#1d2021', activeBg: '#3c3836', fg: '#d5c4a1', dim: '#7c6f64', bright: '#fbf1c7',
    accent: '#fe8019', badgeFg: '#1d2021',
    green: '#b8bb26', yellow: '#fabd2f', red: '#fb4934', blue: '#83a598', purple: '#d3869b', cyan: '#8ec07c', orange: '#fe8019',
    bannerBg: '#5a2a24', dialogBg: '#282828', border: '#504945', sel: '#3c3836', inputBg: '#3c3836',
  }),
  make({
    name: 'rosepine', label: 'Rosé Pine',
    bg: '#191724', activeBg: '#26233a', fg: '#c5c2dc', dim: '#6e6a86', bright: '#e0def4',
    accent: '#ebbcba', badgeFg: '#191724',
    green: '#9ccfd8', yellow: '#f6c177', red: '#eb6f92', blue: '#31748f', purple: '#c4a7e7', cyan: '#9ccfd8', orange: '#f6c177',
    bannerBg: '#4f2537', dialogBg: '#1f1d2e', border: '#403d52', sel: '#26233a', inputBg: '#26233a',
  }),
];

const theme = {};
const listeners = [];

/** Switch to the theme called `name` (unknown names fall back to the default). Returns its name. */
function applyTheme(name) {
  const t = THEMES.find((x) => x.name === String(name || '').toLowerCase()) || THEMES[0];
  for (const k of Object.keys(theme)) delete theme[k];
  Object.assign(theme, JSON.parse(JSON.stringify(t)));
  for (const fn of listeners) fn();
  return t.name;
}

/** Run `fn` now and after every theme change (to rebuild precomputed styles). */
function onThemeChange(fn) {
  listeners.push(fn);
  fn();
}

applyTheme('tg');

Object.defineProperties(theme, {
  THEMES: { value: THEMES, enumerable: false },
  applyTheme: { value: applyTheme, enumerable: false },
  onThemeChange: { value: onThemeChange, enumerable: false },
});

module.exports = theme;
