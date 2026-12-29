'use strict';

/**
 * Split view layout: a binary tree of panes, like an IDE's editor groups.
 *   leaf: { tab }
 *   node: { dir: 'v' (side by side) | 'h' (stacked), ratio, a, b }
 * Pure functions (no drawing): app.js draws what place() returns.
 */

const MAX_PANES = 4;
const MIN_W = 20;
const MIN_H = 4; // header row + 3 terminal rows

const leaf = (tab) => ({ tab });
const node = (dir, a, b, ratio = 0.5) => ({ dir, ratio, a, b });

/** Tabs of the tree, in reading order. */
function tabsOf(n) {
  return n.tab ? [n.tab] : [...tabsOf(n.a), ...tabsOf(n.b)];
}

/** Puts `other` next to `tab`, dividing its pane in two. */
function insert(n, tab, other, dir) {
  if (n.tab) return n.tab === tab ? node(dir, n, leaf(other)) : n;
  return { ...n, a: insert(n.a, tab, other, dir), b: insert(n.b, tab, other, dir) };
}

/** Shows `other` in the pane where `tab` was. */
function replace(n, tab, other) {
  if (n.tab) return n.tab === tab ? leaf(other) : n;
  return { ...n, a: replace(n.a, tab, other), b: replace(n.b, tab, other) };
}

/** Removes the pane of `tab`; its neighbour takes the room. Null when nothing is left. */
function remove(n, tab) {
  if (n.tab) return n.tab === tab ? null : n;
  const a = remove(n.a, tab);
  const b = remove(n.b, tab);
  return a && b ? { ...n, a, b } : a || b;
}

function minSize(n) {
  if (n.tab) return { w: MIN_W, h: MIN_H };
  const a = minSize(n.a);
  const b = minSize(n.b);
  return n.dir === 'v'
    ? { w: a.w + b.w + 1, h: Math.max(a.h, b.h) }
    : { w: Math.max(a.w, b.w), h: a.h + b.h };
}

function fits(n, r) {
  const m = minSize(n);
  return m.w <= r.w && m.h <= r.h;
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/**
 * Lays the tree out in rect { x, y, w, h } (which it must fit). Each pane is
 * { tab, hy, x, y, w, h }: header row `hy`, terminal below it. Side by side
 * panes have a 1-column divider; stacked ones use the lower pane's header.
 */
function place(n, r, out = { panes: [], dividers: [] }) {
  if (n.tab) {
    out.panes.push({ tab: n.tab, hy: r.y, x: r.x, y: r.y + 1, w: r.w, h: r.h - 1 });
    return out;
  }
  const ma = minSize(n.a);
  const mb = minSize(n.b);
  if (n.dir === 'v') {
    const wa = clamp(Math.round((r.w - 1) * n.ratio), ma.w, r.w - 1 - mb.w);
    out.dividers.push({ node: n, dir: 'v', x: r.x + wa, y: r.y, len: r.h, rect: r });
    place(n.a, { ...r, w: wa }, out);
    place(n.b, { ...r, x: r.x + wa + 1, w: r.w - wa - 1 }, out);
  } else {
    const ha = clamp(Math.round(r.h * n.ratio), ma.h, r.h - mb.h);
    out.dividers.push({ node: n, dir: 'h', x: r.x, y: r.y + ha, len: r.w, rect: r });
    place(n.a, { ...r, h: ha }, out);
    place(n.b, { ...r, y: r.y + ha, h: r.h - ha }, out);
  }
  return out;
}

/** Moves a divider (from place()) to the mouse position. */
function drag(divider, mx, my) {
  const { node: n, dir, rect: r } = divider;
  n.ratio = clamp(dir === 'v' ? (mx - r.x) / Math.max(1, r.w - 1) : (my - r.y) / r.h, 0.05, 0.95);
}

/** Ready-made layouts. */
const LAYOUTS = {
  columns: { label: '2 columns', panes: 2, build: ([a, b]) => node('v', leaf(a), leaf(b)) },
  rows: { label: '2 rows', panes: 2, build: ([a, b]) => node('h', leaf(a), leaf(b)) },
  main: { label: '1 large + 2 stacked', panes: 3, build: ([a, b, c]) => node('v', leaf(a), node('h', leaf(b), leaf(c)), 0.6) },
  grid: { label: '2×2 grid', panes: 4, build: ([a, b, c, d]) => node('h', node('v', leaf(a), leaf(b)), node('v', leaf(c), leaf(d))) },
};

/** Tree with tab indexes, for the saved session. */
function serialize(n, tabs) {
  if (n.tab) return tabs.indexOf(n.tab);
  return { dir: n.dir, ratio: n.ratio, a: serialize(n.a, tabs), b: serialize(n.b, tabs) };
}

/** Reverse of serialize(). Null when the saved data is not a valid split of these tabs. */
function deserialize(o, tabs) {
  const read = (s) => {
    if (typeof s === 'number') { if (!tabs[s]) throw new Error('no such tab'); return leaf(tabs[s]); }
    return node(s.dir === 'h' ? 'h' : 'v', read(s.a), read(s.b), clamp(+s.ratio || 0.5, 0.05, 0.95));
  };
  try {
    const n = read(o);
    const list = tabsOf(n);
    return list.length >= 2 && list.length <= MAX_PANES && new Set(list).size === list.length ? n : null;
  } catch { return null; }
}

module.exports = { MAX_PANES, LAYOUTS, leaf, tabsOf, insert, replace, remove, fits, place, drag, serialize, deserialize };
