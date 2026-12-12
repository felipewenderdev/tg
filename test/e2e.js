'use strict';

/**
 * End-to-end smoke test: runs `tg` inside a pseudo-terminal, sends keys and
 * prints snapshots of the screen.
 *
 *   node test/e2e.js [tg args...]
 *
 * Steps are read from the TG_STEPS env var as JSON: [[delayMs, "keys" | null(snapshot)], ...]
 */
const path = require('path');
const pty = require('@lydell/node-pty');
const { Terminal } = require('@xterm/headless');

const COLS = +(process.env.COLS || 110);
const ROWS = +(process.env.ROWS || 30);
const args = process.argv.slice(2);

const term = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true });
const T0 = { t: 0 };
const p = pty.spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'tg.js'), ...args], {
  name: 'xterm-256color', cols: COLS, rows: ROWS, cwd: process.cwd(), env: process.env,
});
p.onData((d) => term.write(d));
p.onExit(({ exitCode }) => { console.log('[tg exited', exitCode + ']', T0.t ? (Date.now() - T0.t) + 'ms after the last key' : ''); });

function snapshot(label) {
  const b = term.buffer.active;
  const lines = [];
  for (let y = 0; y < ROWS; y++) lines.push(b.getLine(b.viewportY + y).translateToString(true));
  console.log(`----- ${label} (cursor ${b.cursorX},${b.cursorY}) -----`);
  console.log(lines.join('\n'));
}

const steps = JSON.parse(process.env.TG_STEPS || '[[3000,null],[200,"\\u001bq"],[300,"\\r"],[1500,null]]');
let n = 0;
(async () => {
  for (const [delay, keys] of steps) {
    await new Promise((r) => setTimeout(r, delay));
    if (keys === null) snapshot('snapshot ' + ++n);
    else { p.write(keys); T0.t = Date.now(); }
  }
  try { p.kill(); } catch { /* ignore */ }
  setTimeout(() => process.exit(0), 300);
})();
