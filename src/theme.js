'use strict';

// Dark "IDE-like" palette. The terminal area itself keeps your terminal's own
// default background/foreground; only the sidebar and dialogs are painted.
const theme = {
  sidebarBg: '#111117',
  sidebarFg: '#a9a9bc',
  sidebarDim: '#55556a',
  groupFg: '#5f5f78',
  activeBg: '#1d1d2a',
  stripBg: '#111117',
  accent: '#d97757', // Claude-ish coral
  green: '#7fd88f',
  yellow: '#e5c07b',
  red: '#e06c75',
  blue: '#61afef',
  purple: '#c678dd',
  cyan: '#56b6c2',
  dialogBg: '#16161f',
  dialogFg: '#c9c9d6',
  dialogBorder: '#33334a',
  dialogSel: '#2c2c44',

  model: {
    opus: '#d97757',
    sonnet: '#61afef',
    haiku: '#7fd88f',
    fable: '#c678dd',
    other: '#56b6c2',
  },
  effort: {
    low: '#7f8c98',
    medium: '#c9c9d6',
    high: '#e5c07b',
    xhigh: '#f0a35e',
    max: '#e06c75',
  },
};

module.exports = theme;
