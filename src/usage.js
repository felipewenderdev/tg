'use strict';

/**
 * Token usage and estimated cost of a Claude Code session, read from its
 * transcript (~/.claude/projects/<cwd>/<session>.jsonl) and its subagents'
 * transcripts (<session>/subagents/*.jsonl). Read-only and incremental: each
 * poll only reads the bytes appended since the last one.
 *
 * Cost is an estimate at Anthropic API list prices. On a Pro/Max subscription
 * you don't pay per token, so read it as "what this would cost on the API".
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

// USD per million tokens. read = cache read. Cache writes are 1.25x input
// (5-minute TTL) or 2x input (1-hour TTL). First match wins.
const PRICES = [
  [/fable-5-2|mythos-5-2/, { in: 8, out: 40, read: 0.20 }],
  [/fable-5-1|mythos-5-1/, { in: 10, out: 50, read: 0.25 }],
  [/fable-5|mythos-5/, { in: 10, out: 50, read: 1 }],
  [/opus-5-5/, { in: 4, out: 20, read: 0.20 }],
  [/opus-5|opus-4-[5-9]/, { in: 5, out: 25, read: 0.50 }],
  [/opus-4|opus-3|3-opus/, { in: 15, out: 75, read: 1.50 }],
  [/sonnet-5-5/, { in: 2, out: 10, read: 0.10 }],
  [/sonnet-5/, { in: 2, out: 10, read: 0.20 }],
  [/sonnet-4|sonnet-3|3-[57]-sonnet/, { in: 3, out: 15, read: 0.30 }],
  // Haiku 5.5: $0.10/$0.50 up to 100K prompt tokens, $0.50/$2.50 above
  [/haiku-5-5/, { in: 0.10, out: 0.50, read: 0.01, longIn: 0.50, longOut: 2.50, longRead: 0.05, longAbove: 100000 }],
  [/haiku-4/, { in: 1, out: 5, read: 0.10 }],
  [/3-5-haiku|haiku-3-5/, { in: 0.80, out: 4, read: 0.08 }],
  [/3-haiku|haiku-3/, { in: 0.25, out: 1.25, read: 0.03 }],
];

function priceFor(model) {
  if (!model) return null;
  const id = String(model).toLowerCase();
  for (const [re, p] of PRICES) if (re.test(id)) return p;
  return null;
}

/** Estimated USD for one API response's `usage`, or null when the model's price is unknown. */
function costOf(model, u) {
  const p = priceFor(model);
  if (!p || !u) return null;
  const input = u.input_tokens || 0;
  const read = u.cache_read_input_tokens || 0;
  const write = u.cache_creation_input_tokens || 0;
  const out = u.output_tokens || 0;
  const cc = u.cache_creation || {};
  let w1h = cc.ephemeral_1h_input_tokens || 0;
  let w5m = cc.ephemeral_5m_input_tokens || 0;
  if (w1h + w5m !== write) { w5m = write; w1h = 0; } // no breakdown: assume 5-minute
  const long = p.longAbove && input + read + write > p.longAbove;
  const pin = long ? p.longIn : p.in;
  const pout = long ? p.longOut : p.out;
  const pread = long ? p.longRead : p.read;
  let usd = (input * pin + w5m * pin * 1.25 + w1h * pin * 2 + read * pread + out * pout) / 1e6;
  if (u.speed === 'fast') usd *= 2; // fast mode is billed at 2x
  return usd;
}

function tokensOf(u) {
  return (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) +
    (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0);
}

// ---------------------------------------------------------------- transcript reading
const files = new Map(); // path -> { offset, partial, msgs: Map(id -> { model, usage, side }), last, result }

function parseLine(st, line) {
  if (!line.includes('"usage"') || !line.includes('"assistant"')) return;
  let o;
  try { o = JSON.parse(line); } catch { return; }
  if (o.type !== 'assistant' || !o.message || !o.message.usage) return;
  const m = o.message;
  if (!m.model || m.model === '<synthetic>') return;
  // one API response is written as several lines (one per content block) that
  // repeat the same id and usage: count it once, keeping the latest
  const id = m.id || o.uuid || ('l' + st.msgs.size);
  st.msgs.set(id, { model: m.model, usage: m.usage });
  if (!o.isSidechain) st.last = m.usage;
  st.result = null;
}

/** Reads what was appended to `file` since the last call. */
async function update(file) {
  let stat;
  try { stat = await fsp.stat(file); } catch { return files.get(file) || null; }
  let st = files.get(file);
  if (!st || stat.size < st.offset) {
    st = { offset: 0, partial: '', msgs: new Map(), last: null, result: null };
    files.set(file, st);
  }
  if (stat.size === st.offset) return st;
  let fh;
  try {
    fh = await fsp.open(file, 'r');
    const len = stat.size - st.offset;
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, st.offset);
    st.offset = stat.size;
    const lines = (st.partial + buf.toString('utf8')).split('\n');
    st.partial = lines.pop(); // incomplete last line, finished on the next read
    for (const l of lines) parseLine(st, l);
  } catch { /* unreadable right now */ } finally {
    if (fh) await fh.close().catch(() => {});
  }
  return st;
}

function totals(st) {
  if (st.result) return st.result;
  let cost = 0;
  let tokens = 0;
  let unpriced = false;
  for (const { model, usage } of st.msgs.values()) {
    const c = costOf(model, usage);
    if (c === null) unpriced = true; else cost += c;
    tokens += tokensOf(usage);
  }
  st.result = { cost, tokens, unpriced };
  return st.result;
}

/**
 * { cost, tokens, context, unpriced } for a Claude Code session.
 *   cost     estimated USD (main conversation + subagents)
 *   tokens   every token processed (input, cache reads/writes, output)
 *   context  size of the latest main-conversation prompt (what fills the window)
 */
async function sessionUsage(transcript) {
  if (!transcript) return null;
  const main = await update(transcript);
  if (!main) return null;
  const out = { ...totals(main), context: main.last ? tokensOf(main.last) - (main.last.output_tokens || 0) : 0 };
  const subDir = path.join(path.dirname(transcript), path.basename(transcript, '.jsonl'), 'subagents');
  let subs = [];
  try { subs = (await fsp.readdir(subDir)).filter((f) => f.endsWith('.jsonl')); } catch { /* none */ }
  for (const f of subs) {
    const st = await update(path.join(subDir, f));
    if (!st) continue;
    const t = totals(st);
    out.cost += t.cost;
    out.tokens += t.tokens;
    out.unpriced = out.unpriced || t.unpriced;
  }
  return out;
}

// ---------------------------------------------------------------- formatting
/** 950 -> "950", 12345 -> "12.3k", 4200000 -> "4.2M" */
function fmtTokens(n) {
  if (n < 1000) return String(n);
  if (n < 1e6) return (n < 1e4 ? (n / 1e3).toFixed(1) : Math.round(n / 1e3)) + 'k';
  return (n < 1e7 ? (n / 1e6).toFixed(1) : Math.round(n / 1e6)) + 'M';
}

/** 0.004 -> "$0.00", 1.234 -> "$1.23", 123.4 -> "$123" */
function fmtCost(usd) {
  if (usd >= 100) return '$' + Math.round(usd);
  return '$' + usd.toFixed(2);
}

module.exports = { priceFor, costOf, sessionUsage, fmtTokens, fmtCost, _update: update, _totals: totals };
