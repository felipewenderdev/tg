'use strict';

/**
 * Process watcher: one long-lived PowerShell that prints the process table
 * every ~1.5 s. Much cheaper than starting PowerShell for every query, and it
 * exits by itself if TG dies.
 */
const { spawn } = require('child_process');
const { EventEmitter } = require('events');

// command lines are only collected for interpreters and agent executables
const CMD_NAMES = '^(node|bun|deno|python|pythonw|py|uv|claude|codex.*|gemini|copilot|cursor-agent|opencode|qwen|amp|aider|goose)[.]exe$';

function script(parentPid, intervalMs) {
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
    'while ($true) {',
    `  if (-not (Get-Process -Id ${parentPid})) { exit }`,
    '  $sb = New-Object Text.StringBuilder',
    '  foreach ($p in (Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine)) {',
    "    $c = ''",
    `    if ($p.Name -match '${CMD_NAMES}') { $c = ($p.CommandLine -replace '[\\t\\r\\n]', ' ') }`,
    '    [void]$sb.Append("$($p.ProcessId)`t$($p.ParentProcessId)`t$($p.Name)`t$c`n")',
    '  }',
    '  [void]$sb.Append("END`n")',
    '  [Console]::Out.Write($sb.ToString())',
    '  [Console]::Out.Flush()',
    `  Start-Sleep -Milliseconds ${intervalMs}`,
    '}',
  ].join('\n');
}

class ProcWatcher extends EventEmitter {
  constructor(intervalMs = 1500) {
    super();
    this.intervalMs = intervalMs;
    this.procs = new Map();     // pid -> { pid, ppid, name, cmd }
    this.children = new Map();  // ppid -> [pid]
    this.ready = false;
  }

  start() {
    const encoded = Buffer.from(script(process.pid, this.intervalMs), 'utf16le').toString('base64');
    this.child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
    this.child.on('error', () => {});
    let buf = '';
    let rows = [];
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, i).replace(/\r$/, '');
        buf = buf.slice(i + 1);
        if (line === 'END') { this._commit(rows); rows = []; } else if (line) rows.push(line);
      }
    });
  }

  _commit(rows) {
    const procs = new Map();
    const children = new Map();
    for (const r of rows) {
      const [pid, ppid, name, cmd] = r.split('\t');
      const p = { pid: +pid, ppid: +ppid, name: name || '', cmd: cmd || '' };
      if (!p.pid) continue;
      procs.set(p.pid, p);
      if (!children.has(p.ppid)) children.set(p.ppid, []);
      children.get(p.ppid).push(p.pid);
    }
    this.procs = procs;
    this.children = children;
    this.ready = true;
    this.emit('update');
  }

  stop() {
    if (this.child) { try { this.child.kill(); } catch { /* gone */ } }
  }
}

module.exports = ProcWatcher;
