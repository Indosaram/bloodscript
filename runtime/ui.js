// Signals and DOM output. A view's value is a block: (parent, before) => first node. Blocks always start and end with
// a node that stays, so whoever mounts one can remove or move it.
import { onTaskError, trap } from "./core.js";

// Node states: 0 = clean, 1 = check, 2 = dirty, 3 = gone.
// `waiting` is the boundary whose content is being made, which nodes made in it remember for when they run again.
export let waiting = null;
let watcher = null, owner = null, depth = 0, count = 0, queue = [], later = [], errHandler;
const errOwners = /*#__PURE__*/ new WeakMap();

// A signal has no fn. An effect has a rank: rendering in creation order, so parents go before what is inside them,
// then the effects written in views.
class Node {
  constructor(v, fn, rank) {
    this.v = v;
    this.fn = fn;
    this.rank = rank;
    this.state = fn ? 2 : 0;
    this.waiting = waiting;
    this.from = this.fromAt = this.to = this.toAt = this.kids = null;
    if (fn) adopt(this);
    if (errHandler) errOwners.set(this, errHandler);
  }
  get() {
    if (this.state) refresh(this);
    if (watcher && this.state !== 3) link(this, watcher);
    return this.v;
  }
  set(v) {
    if (Object.is(v, this.v)) return;
    this.v = v;
    mark(this, 2);
    if (!depth) flush();
  }
}
export const adopt = (kid) => { if (owner) owner.kids ? owner.kids.push(kid) : (owner.kids = [kid]); };

function link(source, node) {
  const { from, fromAt } = node, { to, toAt } = source;
  const at = to ? to.length : 0, i = from ? from.length : 0;
  if (i && from[i - 1] === source) return;
  // [x] takes room for one; pushing to [] takes room for 17, and most lists here stay at one.
  if (from) { from.push(source); fromAt.push(at); } else { node.from = [source]; node.fromAt = [at]; }
  if (to) { to.push(node); toAt.push(i); } else { source.to = [node]; source.toAt = [i]; }
}
function clear(node) {
  let failed;
  if (node.kids) {
    const kids = node.kids;
    node.kids = null;
    inside(null, null, () => {
      for (const kid of kids) try { typeof kid === "function" ? kid() : dispose(kid); } catch (e) { failed ??= [e]; }
    });
  }
  while (node.from?.length) {
    const { to, toAt } = node.from.pop(), at = node.fromAt.pop(), last = to.pop(), lastAt = toAt.pop();
    if (at < to.length) {
      to[at] = last;
      toAt[at] = lastAt;
      last.fromAt[lastAt] = at;
    }
  }
  if (failed) throw failed[0];
}
export function dispose(node) {
  node.state = 3;
  clear(node);
}
function mark(node, state) {
  if (node.to) for (const o of node.to) {
    const was = o.state;
    if (was < state && ((o.state = state), !was)) o.rank ? queue.push(o) : mark(o, 1);
  }
}
function refresh(node) {
  if (node.state === 1) {
    for (const s of node.from) {
      if (s.state) refresh(s);
      if (node.state === 2) break;
    }
  }
  if (node.state === 2) run(node); else if (node.state === 1) node.state = 0;
}
function run(node) {
  clear(node);
  node.state = 0;
  let v;
  try { v = inside(node, node, node.fn, node.waiting ?? waiting, errOwners.get(node) ?? errHandler); } catch (e) {
    if (!node.rank && node.state !== 3) node.state = 2;
    throw e;
  }
  if (!node.rank && !Object.is(v, node.v)) {
    node.v = v;
    if (node.to) for (const o of node.to) if (o.state === 1) o.state = 2;
  }
}
function inside(newOwner, newWatcher, f, newWaiting = waiting, newErr = errHandler) {
  const o = owner, w = watcher, b = waiting, e = errHandler;
  owner = newOwner;
  watcher = newWatcher;
  waiting = newWaiting;
  errHandler = newErr;
  try { return f(); } finally { owner = o; watcher = w; waiting = b; errHandler = e; }
}
export const withWaiting = (w, f) => inside(owner, watcher, f, w);
export const withError = (h, f) => inside(owner, watcher, f, waiting, h);
const onErr = (n, e) => { const h = errOwners.get(n); if (h) return h(e), 1; };
function flush() {
  let failed, n = 0;
  const runs = new Map();
  depth++;
  try {
    while (queue.length || (queue = later.reverse(), later = [], n = 0, queue.length)) {
      if (queue.length > n) queue.sort((a, b) => b.rank - a.rank);
      n = queue.length - 1;
      const node = queue.pop(), times = (runs.get(node) ?? 0) + 1;
      if (times > 100) {
        for (const q of (queue.push(node, ...later), queue)) if (q.state < 3) q.state = 0;
        queue = []; later = []; trap("reactive_cycle");
      }
      runs.set(node, times);
      try { if (node.state !== 3) refresh(node); } catch (e) { if (!onErr(node, e)) failed ??= [e]; }
    }
  } finally { depth--; }
  if (failed) throw failed[0];
}

export const signal = (v) => new Node(v);
export const derived = (fn) => new Node(undefined, fn);
export function batch(f) {
  depth++;
  try { return f(); } finally { if (!--depth) flush(); }
}
export const untrack = (f) => inside(owner, null, f);
export function render(fn) { const n = new Node(undefined, fn, ++count); try { run(n); } catch (e) { if (!onErr(n, e)) throw e; } }
// Runs once the page is up to date. Rank 1e15 is before every effect written in a view.
export function effect(fn, rank = ++count + 1e15) {
  later.push(new Node(undefined, fn, rank));
  if (!depth) flush();
}
export function scope(f, free) {
  const node = new Node();
  if (!free) adopt(node);
  inside(node, null, () => f(node));
  return node;
}
// While hydrating, cursor is the next existing node to take over; otherwise it is undefined.
let cursor, lastNode;
export const template = (html, single, outer) => ({ html, single, outer, node: null });
function parse(t) {
  const el = document.createElement("template"), { content } = el;
  el.innerHTML = (t.outer ? "<" + t.outer + ">" : "") + t.html;
  if (t.outer) content.firstChild.replaceWith(...content.firstChild.childNodes);
  return (t.node = t.single ? content.firstChild : content);
}
export function open(t) {
  if (cursor !== undefined) {
    const tag = /^<([\w-]+)/.exec(t.html);
    if (!cursor || (tag && tag[1] !== cursor.localName)) trap("hydration", "expected " + t.html);
    return cursor;
  }
  const node = (t.node ?? parse(t)).cloneNode(true);
  return t.single ? node : node.firstChild;
}
export function close(first, last, parent, before) {
  if (cursor !== undefined) cursor = last.nextSibling; else parent.insertBefore(first.parentNode ?? first, before);
  lastNode = last;
  return first;
}
// The comment that ends the changing part started by the given one.
export function end(start) {
  let node = start.nextSibling;
  if (cursor !== undefined) for (let open = 0; open || node.data !== "]" || node.nodeType !== 8; node = node.nextSibling) {
    if (node.nodeType === 8) open += (node.data === "[") - (node.data === "]");
  }
  return node;
}
// A changing part is all of el, or what lies between start and its end.
export function place(el, start) {
  const before = start && end(start);
  if (cursor !== undefined) cursor = start ? start.nextSibling : el.firstChild;
  return {
    before,
    get parent() { return before?.parentNode ?? el; },
    empty() {
      if (!start) el.textContent = ""; else while (start.nextSibling !== before) start.nextSibling.remove();
    },
  };
}
export function put(v, at) {
  if (typeof v === "function") v(at.parent, at.before);
  else if (Array.isArray(v)) for (const x of v) put(x, at);
  else if (v?.tag === 1) put(v._0, at);
}
// A branch that uses values it was chosen with. Each call gives it new ones and returns the same block.
export function arm(make) {
  let block, from;
  return (...values) => {
    if (block) batch(() => values.map((v, i) => from[i].set(v)));
    return (block ??= make(...(from = values.map(signal))));
  };
}
export function mount(el, start, v) { put(v, place(el, start)); }
export function insert(el, start, f) {
  const at = place(el, start);
  // Chosen apart from the drawing, so that the same branch again leaves its nodes alone: they follow what they read.
  const choice = derived(f);
  let inner;
  render(() => {
    const v = choice.get();
    if (inner) dispose(inner), at.empty();
    inner = scope(() => put(v, at));
  });
}
export function show(el, start, when, yes, no) {
  const on = derived(when);
  insert(el, start, () => (on.get() ? yes : no?.()));
}

function nodes(row, f) {
  for (let n = row.first; n; ) {
    const next = n === row.last ? null : n.nextSibling;
    f(n);
    n = next;
  }
}
function remove(row) {
  dispose(row.scope);
  nodes(row, (n) => n.remove());
}
// With live set, body takes the item as a signal and rows survive a new item with the same key.
export function each(el, start, list, key, body, live, fb) {
  const at = place(el, start);
  let rows = [], fbScope, added;
  adopt(() => { for (const row of rows) dispose(row.scope); if (fbScope) dispose(fbScope); });
  const create = (k, item, before) => {
    const row = { k, item: live ? signal(item) : item, first: null, last: null, scope: null };
    try {
      scope((s) => { row.scope = s; row.first = body(row.item)(at.parent, before); row.last = lastNode; }, true);
    } catch (e) {
      if (row.scope) dispose(row.scope);
      throw e;
    }
    added.push(row);
    return row;
  };
  render(() => {
    const items = list();
    untrack(() => {
      added = [];
      try {
        const old = rows, n = items.length;
        if (!n) {
          rows = [];
          if (old.length) { for (const row of old) dispose(row.scope); at.empty(); }
          if (fb) fbScope ??= scope(() => insert(el, start, fb), true);
          return;
        }
        const seen = new Map();
        const add = (x) => {
          const k = key(x);
          if (seen.has(k)) trap("duplicate_key", String(k));
          seen.set(k, -1);
          return k;
        };
        if (!old.length) {
          rows = items.map(add).map((k, i) => (fbScope && (fbScope = dispose(fbScope), at.empty()), create(k, items[i], at.before)));
          return;
        }
        const next = new Array(n);
        let head = 0, hi = n, oh = old.length;
        // Rows at both ends that kept their place need no work.
        while (head < hi && head < oh && old[head].k === key(items[head])) next[head] = old[head++];
        while (head < hi && head < oh && old[oh - 1].k === key(items[hi - 1])) next[--hi] = old[--oh];
        const keys = items.slice(head, hi).map(add);
        if (seen.size) for (let i = 0; i < old.length; i++) {
          const k = old[i].k;
          if (seen.has(k)) i < head || i >= oh ? trap("duplicate_key", String(k)) : seen.set(k, i);
        }
        for (let i = head; i < oh; i++) if (!seen.has(old[i].k)) remove(old[i]);
        let before = next[hi]?.first ?? at.before;
        const olds = keys.map((k) => seen.get(k));
        let [keep, prev] = longest(olds);
        for (let i = hi - 1; i >= head; i--) {
          const o = olds[i - head];
          const row = (next[i] = o < 0 ? create(keys[i - head], items[i], before) : old[o]);
          if (i - head === keep) keep = prev[keep];
          else if (o >= 0) nodes(row, (m) => at.parent.insertBefore(m, before));
          before = row.first;
        }
        rows = next;
        for (let i = 0; i < n; i++) {
          const row = next[i];
          if (live) row.item.set(items[i]);
          else if (row.item !== items[i]) {
            const after = row.last.nextSibling;
            remove(row);
            next[i] = create(row.k, items[i], after);
          }
        }
      } catch (e) {
        for (const row of added) remove(row);
        rows = rows.filter((r) => r.scope.state !== 3);
        throw e;
      }
    });
  });
}
// Positions of a longest rising run, ignoring -1. Those rows need not move.
function longest(xs) {
  const ends = [], prev = [];
  for (let i = 0; i < xs.length; i++) {
    if (xs[i] < 0) continue;
    let lo = 0, hi = ends.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      xs[ends[mid]] < xs[i] ? (lo = mid + 1) : (hi = mid);
    }
    prev[i] = ends[lo - 1];
    ends[lo] = i;
  }
  return [ends.at(-1), prev];
}

// The text inside an element whose only child is text. An empty one has no node after parsing; while hydrating it stays
// out of the page until there is something to show.
export const textIn = (el) => el.firstChild ?? emptyText(el, null);
export function textAt(start) {
  const next = start.nextSibling;
  return next.nodeType === 3 ? next : emptyText(start.parentNode, next);
}
function emptyText(parent, before) {
  const node = document.createTextNode("");
  if (cursor === undefined) parent.insertBefore(node, before); else node.put = () => parent.insertBefore(node, before);
  return node;
}
export function text(node, v) {
  v += "";
  if (node.data === v) return;
  node.data = v;
  if (node.put) { node.put(); node.put = null; }
}
export function attr(el, name, v) {
  if (v === null) el.removeAttribute(name);
  else if (el.getAttribute(name) !== v) el.setAttribute(name, v);
}
export function prop(el, name, v) { if (el[name] !== v) el[name] = v; }

export function on(el, name, f, ctx) {
  const call = (e) => batch(() => {
    const r = f(ctx, e);
    if (r instanceof Promise) r.catch(onTaskError);
  });
  if (name === "click") {
    // Tables have thousands of these, so the document listens once for all.
    if (!clicks) document.addEventListener("click", click), clicks = 1;
    const s = (el.$c ??= new Set()).add(call);
    return adopt(() => s.delete(call));
  }
  el.addEventListener(name, call);
  adopt(() => el.removeEventListener(name, call));
}
let clicks;
function click(e) {
  for (const el of e.composedPath()) {
    if (!el.disabled && el.$c) for (const f of el.$c) try { f(e); } catch (error) { reportError(error); }
    if (e.cancelBubble) return;
  }
}
export const nextNode = () => cursor;
// Run f taking over nodes from the given one, or making new ones when it is undefined.
export function withCursor(node, f) {
  if (!f) return (cursor = node);
  const c = cursor;
  cursor = node;
  try { return f(); } finally { cursor = c; }
}
