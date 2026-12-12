#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const pkg = require('../package.json');

const HELP = `
TG ${pkg.version} - a terminal manager for AI coding agents on Windows

Usage:
  tg [folder]              open TG with a shell tab (current folder by default)
  tg -s cmd                pick the shell of the first tab
  tg -r                    restore the tabs from last time

Options:
  -s, --shell <shell>      pwsh, powershell, cmd, bash (Git Bash) or wsl
  -n, --name <name>        name of the first tab
  -r, --restore            restore the previous session
  -t, --theme <name>       color theme: tg, catppuccin, dracula, tokyonight,
                           nord, gruvbox, rosepine (Alt+Shift+T inside TG)
  -h, --help               show this help
  -v, --version            show the version

Inside TG, run any AI CLI (claude, codex, gemini, copilot...) and TG shows
which agent, model and status each tab has. Press F1 for shortcuts.
`;

function fail(msg) {
  console.error('tg: ' + msg);
  process.exit(2);
}

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('-')) fail(`${a} needs a value`);
      i++;
      return v;
    };
    switch (a) {
      case '-s': case '--shell': o.shell = value(); break;
      case '-n': case '--name': o.name = value(); break;
      case '-r': case '--restore': o.restore = true; break;
      case '-t': case '--theme': o.theme = value(); break;
      case '-h': case '--help': console.log(HELP); process.exit(0); break;
      case '-v': case '--version': console.log(pkg.version); process.exit(0); break;
      default: {
        if (a.startsWith('-')) fail(`unknown option "${a}". See tg --help`);
        const dir = path.resolve(a);
        if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) fail(`folder not found: ${dir}`);
        o.cwd = dir;
      }
    }
  }
  if (o.shell && !['pwsh', 'powershell', 'cmd', 'bash', 'wsl'].includes(o.shell)) {
    fail('shell must be pwsh, powershell, cmd, bash or wsl');
  }
  if (o.theme) {
    const names = require('../src/theme').THEMES.map((t) => t.name);
    if (!names.includes(o.theme.toLowerCase())) fail('theme must be one of: ' + names.join(', '));
  }
  return o;
}

const opts = parseArgs(process.argv.slice(2));

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error('tg needs an interactive terminal (Windows Terminal, cmd, PowerShell...).');
  process.exit(1);
}

const App = require('../src/app');
new App(opts).start();
