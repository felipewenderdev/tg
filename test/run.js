'use strict';

// Minimal unit tests (no framework): node test/run.js
const assert = require('assert');
const { formatModel, modelFamily } = require('../src/claude');
const { InputParser, keyName } = require('../src/input');
const { truncate, truncateLeft, strWidth } = require('../src/util');
const Canvas = require('../src/canvas');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); } catch (e) { failed++; console.log('  ✗ ' + name + '\n    ' + e.message); }
}

console.log('claude');
test('formatModel: current ids', () => {
  assert.strictEqual(formatModel('claude-opus-5-5'), 'Opus 5.5');
  assert.strictEqual(formatModel('claude-sonnet-5-5'), 'Sonnet 5.5');
  assert.strictEqual(formatModel('claude-fable-5-2'), 'Fable 5.2');
  assert.strictEqual(formatModel('claude-haiku-5-5'), 'Haiku 5.5');
});
test('formatModel: dated, 1M and legacy ids', () => {
  assert.strictEqual(formatModel('claude-sonnet-4-5-20250929'), 'Sonnet 4.5');
  assert.strictEqual(formatModel('claude-opus-5-5[1m]'), 'Opus 5.5 1M');
  assert.strictEqual(formatModel('claude-3-5-haiku-20241022'), 'Haiku 3.5');
  assert.strictEqual(formatModel('claude-opus-4'), 'Opus 4');
});
test('formatModel: aliases', () => {
  assert.strictEqual(formatModel('opus'), 'Opus');
  assert.strictEqual(formatModel('opusplan'), 'Opus Plan');
  assert.strictEqual(formatModel(null), null);
});
test('modelFamily', () => {
  assert.strictEqual(modelFamily('claude-opus-5-5'), 'opus');
  assert.strictEqual(modelFamily('us.anthropic.claude-sonnet-5-5'), 'sonnet');
  assert.strictEqual(modelFamily('gpt-x'), 'other');
});

console.log('agents');
const { matchAgent, findAgent, flagsFromCmd } = require('../src/agents');
const id = (name, cmd = '') => (matchAgent({ name, cmd }) || {}).id;
test('match native executables', () => {
  assert.strictEqual(id('claude.exe'), 'claude');
  assert.strictEqual(id('codex.exe'), 'codex');
  assert.strictEqual(id('codex-x86_64-pc-windows-msvc.exe'), 'codex');
  assert.strictEqual(id('gemini.exe'), 'gemini');
  assert.strictEqual(id('pwsh.exe'), undefined);
});
test('match node-based CLIs by command line', () => {
  assert.strictEqual(id('node.exe', '"node" C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js'), 'codex');
  assert.strictEqual(id('node.exe', 'node C:\\npm\\node_modules\\@google\\gemini-cli\\dist\\index.js'), 'gemini');
  assert.strictEqual(id('node.exe', 'node C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js'), 'claude');
  assert.strictEqual(id('node.exe', 'node C:\\projects\\codex-site\\server.js'), undefined);
});
test('findAgent picks the agent closest to the shell', () => {
  const procs = new Map([
    [10, { pid: 10, ppid: 1, name: 'pwsh.exe', cmd: '' }],
    [11, { pid: 11, ppid: 10, name: 'claude.exe', cmd: '' }],
    [12, { pid: 12, ppid: 11, name: 'codex.exe', cmd: '' }],
  ]);
  const children = new Map([[1, [10]], [10, [11]], [11, [12]]]);
  const f = findAgent(10, procs, children);
  assert.strictEqual(f.agent.id, 'claude');
  assert.strictEqual(f.pid, 11);
  assert.strictEqual(findAgent(12, procs, children), null);
});
test('flags from command line', () => {
  assert.deepStrictEqual(flagsFromCmd('claude --model opus --effort low'), { model: 'opus', effort: 'low' });
  assert.deepStrictEqual(flagsFromCmd('codex -m gpt-5-codex -c model_reasoning_effort="high"'), { model: 'gpt-5-codex', effort: 'high' });
  assert.deepStrictEqual(flagsFromCmd('gemini'), { model: null, effort: null });
});

console.log('input');
function parse(...chunks) {
  const toks = [];
  const p = new InputParser((t) => toks.push(t));
  for (const c of chunks) p.feed(c);
  p._drain(true);
  return toks;
}
test('keys and alt combos', () => {
  const t = parse('a\x1bn\x1b[1;3A\x1b[5;5~\r');
  assert.deepStrictEqual(t.map((x) => x.name), ['a', 'alt+n', 'alt+up', 'ctrl+pageup', 'enter']);
});
test('sequence split across chunks', () => {
  const t = parse('\x1b[1;', '3B');
  assert.deepStrictEqual(t.map((x) => x.name), ['alt+down']);
});
test('bracketed paste', () => {
  const t = parse('\x1b[200~hello\r\nworld\x1b[20', '1~x');
  assert.strictEqual(t[0].type, 'paste');
  assert.strictEqual(t[0].text, 'hello\r\nworld');
  assert.strictEqual(t[1].name, 'x');
});
test('SGR mouse', () => {
  const [m] = parse('\x1b[<0;10;5M');
  assert.strictEqual(m.type, 'mouse');
  assert.deepStrictEqual([m.b, m.x, m.y, m.release], [0, 9, 4, false]);
});
test('focus events', () => {
  const t = parse('\x1b[I\x1b[O');
  assert.deepStrictEqual(t.map((x) => x.focused), [true, false]);
});
test('ctrl keys', () => {
  assert.strictEqual(keyName('\x03'), 'ctrl+c');
  assert.strictEqual(keyName('\x1bOP'), 'f1');
});

console.log('util / canvas');
test('truncate', () => {
  assert.strictEqual(truncate('abcdef', 4), 'abc…');
  assert.strictEqual(truncate('abc', 4), 'abc');
  assert.strictEqual(truncateLeft('C:\\a\\b\\c', 5), '…\\b\\c');
});
test('wide chars', () => {
  assert.strictEqual(strWidth('日本'), 4);
  const c = new Canvas(6, 1);
  c.text(0, 0, '日本x');
  assert.strictEqual(c.row(0).replace(/\x1b\[[0-9;]*m/g, ''), '日本x ');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
