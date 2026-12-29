'use strict';

// Minimal unit tests (no framework): node test/run.js
const assert = require('assert');
const { formatModel, modelFamily } = require('../src/claude');
const { InputParser, keyName } = require('../src/input');
const { truncate, truncateLeft, strWidth } = require('../src/util');
const Canvas = require('../src/canvas');

let passed = 0;
let failed = 0;
const pending = [];
function test(name, fn) {
  const ok = () => { passed++; console.log('  ✓ ' + name); };
  const ko = (e) => { failed++; console.log('  ✗ ' + name + '\n    ' + e.message); };
  try {
    const r = fn();
    if (r && r.then) pending.push(r.then(ok, ko)); else ok();
  } catch (e) { ko(e); }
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

console.log('waiting detection');
const { detectWaiting } = require('../src/tab');
const screen = (...lines) => lines.reverse(); // detectWaiting takes lines bottom first
test('agent approval prompts', () => {
  assert.ok(detectWaiting(screen(' Bash command', '   npm test', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '')));
  assert.ok(detectWaiting(screen('Would you like to run the following command?', '$ rm -rf dist', '› 1. Yes, proceed')));
  assert.ok(detectWaiting(screen('? Shell  npm install', 'Allow execution of: npm?', '● 1. Yes, allow once')));
  assert.ok(detectWaiting(screen('Add src/app.js to the chat? (Y)es/(N)o/(D)on\'t ask again [Yes]:')));
});
test('normal screens are not waiting', () => {
  assert.ok(!detectWaiting(screen('✻ Thinking… (esc to interrupt)', '> ')));
  assert.ok(!detectWaiting(screen('PS C:\\code> ', '')));
  // a y/n question far above the prompt is history, not a pending question
  assert.ok(!detectWaiting(screen('Overwrite? [y/n] y', 'done', 'line', 'line', 'PS C:\\> ')));
});

console.log('usage / cost');
const usage = require('../src/usage');
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
test('prices by model', () => {
  assert.strictEqual(usage.priceFor('claude-opus-5-5').in, 4);
  assert.strictEqual(usage.priceFor('claude-opus-5').in, 5);
  assert.strictEqual(usage.priceFor('claude-opus-4-1-20250805').in, 15);
  assert.strictEqual(usage.priceFor('claude-sonnet-5-5').read, 0.10);
  assert.strictEqual(usage.priceFor('claude-fable-5-2').out, 40);
  assert.strictEqual(usage.priceFor('claude-3-5-haiku-20241022').in, 0.80);
  assert.strictEqual(usage.priceFor('gpt-5'), null);
});
test('cost of a response', () => {
  // Opus 5.5: 1M input $4, 1M 1h-cache write 2x = $8, 1M read $0.20, 1M output $20
  near(usage.costOf('claude-opus-5-5', {
    input_tokens: 1e6, cache_creation_input_tokens: 1e6, cache_read_input_tokens: 1e6, output_tokens: 1e6,
    cache_creation: { ephemeral_1h_input_tokens: 1e6, ephemeral_5m_input_tokens: 0 },
  }), 4 + 8 + 0.2 + 20);
  // no TTL breakdown -> 5-minute writes (1.25x); fast mode doubles
  near(usage.costOf('claude-opus-5-5', { cache_creation_input_tokens: 1e6, speed: 'fast' }), 10);
  // Haiku 5.5 long-prompt tier
  near(usage.costOf('claude-haiku-5-5', { input_tokens: 200000, output_tokens: 0 }), 0.1);
});
test('transcript: repeated message ids are counted once, subagents included', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-usage-'));
  const file = path.join(dir, 'sess.jsonl');
  const u = { input_tokens: 1000, output_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const line = (id, extra = {}) => JSON.stringify({ type: 'assistant', message: { id, model: 'claude-opus-5-5', usage: u }, ...extra }) + '\n';
  fs.writeFileSync(file, line('a') + line('a') + JSON.stringify({ type: 'user', message: {} }) + '\n');
  let r = await usage.sessionUsage(file);
  near(r.cost, (1000 * 4 + 1000 * 20) / 1e6);
  assert.strictEqual(r.context, 1000);
  fs.appendFileSync(file, line('b'));
  fs.mkdirSync(path.join(dir, 'sess', 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'sess', 'subagents', 'agent-1.jsonl'), line('c', { isSidechain: true }));
  r = await usage.sessionUsage(file);
  near(r.cost, 3 * (1000 * 4 + 1000 * 20) / 1e6);
  assert.strictEqual(r.tokens, 6000);
});
test('token / cost formatting', () => {
  assert.strictEqual(usage.fmtTokens(950), '950');
  assert.strictEqual(usage.fmtTokens(1234), '1.2k');
  assert.strictEqual(usage.fmtTokens(45600), '46k');
  assert.strictEqual(usage.fmtTokens(4200000), '4.2M');
  assert.strictEqual(usage.fmtCost(1.234), '$1.23');
  assert.strictEqual(usage.fmtCost(123.4), '$123');
});

console.log('themes / notifications');
const T = require('../src/theme');
test('switching themes updates the shared palette', () => {
  assert.strictEqual(T.applyTheme('dracula'), 'dracula');
  assert.strictEqual(T.accent, '#ff79c6');
  assert.strictEqual(T.applyTheme('nope'), 'tg');
  assert.strictEqual(T.accent, '#d97757');
  for (const t of T.THEMES) for (const k of ['sidebarBg', 'textBright', 'inputBg', 'bannerBg']) assert.ok(/^#[0-9a-f]{6}$/i.test(t[k]), t.name + ' ' + k);
});
test('toast xml is escaped', () => {
  const { toastXml } = require('../src/notify');
  assert.ok(toastXml('a <b> & "c"', "it's").includes('a &lt;b&gt; &amp; &quot;c&quot;'));
});

console.log('logos (sixel)');
const sixel = require('../src/sixel');
const { AGENTS } = require('../src/agents');
test('every bundled logo decodes and belongs to an agent', () => {
  const fs = require('fs');
  const path = require('path');
  const ids = AGENTS.map((a) => a.id);
  for (const f of fs.readdirSync(path.join(__dirname, '..', 'assets', 'icons')).filter((f) => f.endsWith('.png'))) {
    const id = f.slice(0, -4);
    assert.ok(ids.includes(id), f + ' is not an agent id');
    const img = sixel.decodePng(fs.readFileSync(path.join(__dirname, '..', 'assets', 'icons', f)));
    assert.ok(img && img.w > 0 && img.rgba.length === img.w * img.h * 4, f);
  }
});
test('sixel encoding: size, palette, run lengths, transparency', () => {
  // 3x7 image: red top row, transparent elsewhere except the bottom-left pixel
  const rgba = Buffer.alloc(3 * 7 * 4);
  for (let x = 0; x < 3; x++) rgba.set([255, 0, 0, 255], x * 4);
  rgba.set([0, 0, 255, 255], (6 * 3) * 4);
  const s = sixel.encodeSixel({ w: 3, h: 7, rgba }, '#000000');
  assert.ok(s.startsWith('\x1bP0;1;0q"1;1;3;7'));
  assert.ok(s.endsWith('\x1b\\'));
  assert.ok(s.includes('#0;2;100;0;0#1;2;0;0;100'), s); // palette: red, blue
  assert.ok(s.endsWith('#0@@@-#1@\x1b\\'), s);         // red row; next band: 1 blue pixel, trailing blanks dropped
  const opaque = sixel.encodeSixel({ w: 3, h: 7, rgba }, '#000000', true);
  assert.ok(opaque.includes(';2;0;0;0'), 'background painted when opaque');
});
test('logos are cached and missing ones are null', () => {
  assert.strictEqual(sixel.icon('aider', 4, 2, '#000000'), null);
  const a = sixel.icon('claude', 4, 2, '#111117');
  assert.ok(a && a.includes('"1;1;40;40'));
  assert.strictEqual(sixel.icon('claude', 4, 2, '#111117'), a);
});
test('Device Attributes reply is a token, not a key', () => {
  const toks = [];
  const p = new InputParser((t) => toks.push(t));
  p.feed('\x1b[?61;4;6;7;14;21;22;23;24;28;32;42c');
  assert.strictEqual(toks.length, 1);
  assert.strictEqual(toks[0].type, 'da');
  assert.ok(toks[0].params.includes(4));
});

console.log('split / files / palette');
const splits = require('../src/split');
const AREA = { x: 10, y: 1, w: 101, h: 30 };
test('split: up to 4 panes tile the area exactly', () => {
  for (const l of Object.values(splits.LAYOUTS)) {
    const root = l.build(['a', 'b', 'c', 'd']);
    const { panes, dividers } = splits.place(root, AREA);
    assert.strictEqual(panes.length, l.panes);
    let cells = 0;
    for (const p of panes) {
      cells += p.w * (p.h + 1);
      assert.ok(p.x >= 10 && p.hy >= 1 && p.x + p.w <= 111 && p.y + p.h <= 31);
    }
    for (const d of dividers) if (d.dir === 'v') cells += d.len;
    assert.strictEqual(cells, AREA.w * AREA.h, l.label);
  }
});
test('split: insert, replace, remove', () => {
  let n = splits.insert(splits.leaf('a'), 'a', 'b', 'v');
  n = splits.insert(n, 'b', 'c', 'h');
  assert.deepStrictEqual(splits.tabsOf(n), ['a', 'b', 'c']);
  assert.deepStrictEqual(splits.tabsOf(splits.replace(n, 'a', 'x')), ['x', 'b', 'c']);
  n = splits.remove(n, 'b');
  assert.deepStrictEqual(splits.tabsOf(n), ['a', 'c']);
  assert.strictEqual(splits.remove(n, 'a').tab, 'c');
});
test('split: dragging a divider respects the minimum sizes', () => {
  const root = splits.LAYOUTS.columns.build(['a', 'b']);
  splits.drag(splits.place(root, AREA).dividers[0], 40, 5);
  assert.strictEqual(splits.place(root, AREA).dividers[0].x, 40);
  splits.drag(splits.place(root, AREA).dividers[0], 0, 5);
  assert.strictEqual(splits.place(root, AREA).panes[0].w, 20);
  assert.ok(!splits.fits(root, { x: 0, y: 0, w: 40, h: 10 }));
});
test('split: saved and restored; bad data is ignored', () => {
  const tabs = ['a', 'b', 'c', 'd'];
  const root = splits.LAYOUTS.grid.build(tabs);
  assert.deepStrictEqual(splits.deserialize(JSON.parse(JSON.stringify(splits.serialize(root, tabs))), tabs), root);
  assert.deepStrictEqual(splits.tabsOf(splits.deserialize({ a: 1, b: 0, dir: 'h' }, tabs)), ['b', 'a']); // old format
  for (const bad of [null, {}, { a: 0, b: 0 }, { a: 0, b: 9 }, 0]) assert.strictEqual(splits.deserialize(bad, tabs), null);
});
test('explorer: paths are relative and quoted for each shell', () => {
  const { pathForPrompt } = require('../src/files');
  assert.strictEqual(pathForPrompt('C:\\p\\src\\a.js', 'C:\\p', 'pwsh', false), 'src\\a.js');
  assert.strictEqual(pathForPrompt('C:\\p\\src\\a.js', 'C:\\p', 'pwsh', true), 'src/a.js');
  assert.strictEqual(pathForPrompt("C:\\p\\it's $x.js", 'C:\\p', 'pwsh', false), "'it''s $x.js'");
  assert.strictEqual(pathForPrompt('C:\\p\\a b.js', 'C:\\p', 'cmd', false), '"a b.js"');
  assert.strictEqual(pathForPrompt('C:\\p\\a.js', 'C:\\p\\src', 'bash', false), 'C:/p/a.js');
});
test('command palette filter', () => {
  const { filterItems } = require('../src/dialogs');
  const items = [{ label: 'New tab' }, { label: 'Close tab' }, { label: 'Tab color' }];
  assert.deepStrictEqual(filterItems(items, 'tab').map((i) => i.label), ['Tab color', 'New tab', 'Close tab']);
  assert.deepStrictEqual(filterItems(items, 'ta clo').map((i) => i.label), ['Close tab']);
});

Promise.all(pending).then(() => {
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
});
