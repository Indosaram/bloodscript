import { test } from "node:test";
import assert from "node:assert/strict";
import * as $ from "./ui.js";
import { keyPrim, keyStruct } from "./core.js";

test("a click handler stops with its view", () => {
  let click, clicked = 0;
  globalThis.document = { addEventListener: (name, f) => { click = f; } };
  const el = { textContent: "" }, button = {};
  const stop = $.renderTo(el, () => () => $.on(button, "click", () => { clicked++; }, {}), {});
  const event = { cancelBubble: false, composedPath: () => [button, el] };
  click(event);
  button.disabled = true;
  click(event);
  button.disabled = false;
  stop();
  click(event);
  assert.equal(clicked, 1);
});

test("a diamond recomputes once, and only when something changed", () => {
  const a = $.signal(1);
  let bRuns = 0, dRuns = 0, shown = [];
  const b = $.derived(() => { bRuns++; return a.get() % 10; });
  const c = $.derived(() => a.get() * 2);
  const d = $.derived(() => { dRuns++; return b.get() + c.get(); });
  const same = $.derived(() => b.get() > 0);
  let sameRuns = 0;
  $.render(() => { shown.push(d.get()); });
  $.render(() => { same.get(); sameRuns++; });
  a.set(2);
  a.set(2);
  assert.deepEqual([shown, bRuns, dRuns, sameRuns], [[3, 6], 2, 2, 1]);
  $.batch(() => { a.set(3); a.set(4); });
  assert.deepEqual(shown, [3, 6, 12]);
});

test("a parent goes first, so a removed child never sees what it no longer applies to", () => {
  const xs = $.signal([1]);
  const seen = [];
  const has = $.derived(() => xs.get().length > 0);
  $.render(() => { if (has.get()) $.render(() => { seen.push(xs.get()[0]); }); });
  xs.set([]);
  xs.set([5]);
  assert.deepEqual(seen, [1, 5]);
});

test("effects run after rendering, in order, and a trap stops only its own", () => {
  const a = $.signal(0);
  const seen = [];
  $.batch(() => {
    $.effect(() => { seen.push("effect " + a.get()); });
    $.render(() => { const v = a.get(); if (v === 2) throw new Error("bad"); seen.push("render " + v); });
  });
  a.set(1);
  assert.throws(() => a.set(2), /bad/);
  a.set(3);
  assert.deepEqual(seen, ["render 0", "effect 0", "render 1", "effect 1", "effect 2", "render 3", "effect 3"]);
});

test("a derived value that trapped is computed again", () => {
  const a = $.signal(0);
  const d = $.derived(() => { if (a.get() === 0) throw new Error("zero"); return a.get(); });
  assert.throws(() => d.get(), /zero/);
  assert.throws(() => d.get(), /zero/);
  a.set(2);
  assert.equal(d.get(), 2);
});

test("an effect that keeps changing what it reads is stopped", () => {
  const a = $.signal(0);
  assert.throws(() => $.effect(() => { a.set(a.get() + 1); }), (e) => e.code === "reactive_cycle");
  const b = $.signal(0);
  let runs = 0;
  $.effect(() => { b.get(); runs++; });
  b.set(1);
  assert.equal(runs, 2);
});

test("first error is thrown only after every queued effect has run", () => {
  const a = $.signal(0);
  const seen = [];
  $.batch(() => {
    $.render(() => { if (a.get()) { seen.push("r1"); throw new Error("first"); } });
    $.render(() => { if (a.get()) { seen.push("r2"); throw new Error("second"); } });
    $.render(() => { if (a.get()) seen.push("r3"); });
    $.effect(() => { if (a.get()) seen.push("e1"); });
  });
  assert.throws(() => a.set(1), /^Error: first$/);
  assert.deepEqual(seen, ["r1", "r2", "r3", "e1"]);
  // Queue and depth are clean after a throwing flush.
  seen.length = 0;
  assert.throws(() => a.set(2), /^Error: first$/);
  assert.deepEqual(seen, ["r1", "r2", "r3", "e1"]);
});

test("randomized flush order matches the slice-and-sort reference for fixed seeds", () => {
  // Exact copy of the previous flush scheduling logic, driven by the same event log.
  const runReference = (plan) => {
    const sigs = Array.from({ length: plan.nSigs }, () => ({ v: 0, to: [] }));
    const nodes = plan.nodes.map((spec, idx) => ({
      id: idx,
      rank: spec.kind === "effect" ? (idx + 1) + 1e15 : idx + 1,
      reads: spec.reads,
      writes: spec.writes,
      state: 0,
      kind: spec.kind,
    }));
    for (const n of nodes) for (const s of n.reads) sigs[s].to.push(n);
    let queue = [], sorted = true;
    const mark = (sig) => {
      for (const o of sig.to) {
        if (o.state >= 2) continue;
        const was = o.state;
        o.state = 2;
        if (!was) { queue.push(o); sorted = false; }
      }
    };
    const log = [];
    const runs = new Map();
    let failed = false, error;
    for (const s of plan.initial) { sigs[s].v++; mark(sigs[s]); }
    for (let i = 0; i < queue.length; i++) {
      if (!sorted) {
        queue = queue.slice(i).sort((a, b) => a.rank - b.rank);
        i = 0;
        sorted = true;
      }
      const node = queue[i], times = (runs.get(node) ?? 0) + 1;
      if (times > 100) return { log, error: "reactive_cycle" };
      runs.set(node, times);
      if (node.state === 3) continue;
      node.state = 0;
      log.push(node.id);
      try {
        if (plan.throwsAt === node.id) throw new Error("boom-" + node.id);
        for (const w of node.writes) {
          const target = sigs[w.sig];
          if (w.val > target.v) { target.v = w.val; mark(target); }
        }
      } catch (e) { if (!failed) { failed = true; error = e.message; } }
    }
    return { log, error };
  };

  const runActual = (plan) => {
    const sigs = Array.from({ length: plan.nSigs }, () => $.signal(0));
    const log = [];
    let error;
    $.scope(() => {
      const register = (spec, idx) => {
        const fn = () => {
          for (const s of spec.reads) sigs[s].get();
          if (spec.primed) {
            log.push(idx);
            if (plan.throwsAt === idx) throw new Error("boom-" + idx);
            for (const w of spec.writes) {
              if (w.val > $.untrack(() => sigs[w.sig].get())) sigs[w.sig].set(w.val);
            }
          }
        };
        if (spec.kind === "effect") $.effect(fn); else $.render(fn);
      };
      // Register without triggering the initial flush log.
      const specs = plan.nodes.map((s) => ({ ...s, primed: false }));
      $.batch(() => { specs.forEach(register); });
      for (const s of specs) s.primed = true;
      try {
        $.batch(() => {
          for (const s of plan.initial) sigs[s].set(sigs[s].get() + 1);
        });
      } catch (e) { error = e.code ?? e.message; }
    }, true);
    return { log, error };
  };

  const rng = (seed) => {
    let x = seed >>> 0;
    return () => ((x = (x * 1664525 + 1013904223) >>> 0) / 0x100000000);
  };

  for (let seed = 1; seed <= 25; seed++) {
    const next = rng(seed);
    const nSigs = 6 + Math.floor(next() * 10);
    const nNodes = 12 + Math.floor(next() * 20);
    const nodes = Array.from({ length: nNodes }, () => {
      const reads = [Math.floor(next() * nSigs)];
      if (next() < 0.5) reads.push(Math.floor(next() * nSigs));
      const writes = [];
      if (next() < 0.65) {
        const sig = Math.floor(next() * nSigs);
        if (!reads.includes(sig)) writes.push({ sig, val: 1 + Math.floor(next() * 3) });
      }
      return { kind: next() < 0.25 ? "effect" : "render", reads: [...new Set(reads)], writes };
    });
    const initial = [...new Set(Array.from({ length: 1 + Math.floor(next() * 4) }, () => Math.floor(next() * nSigs)))];
    const throwsAt = next() < 0.4 ? Math.floor(next() * nNodes) : -1;
    const plan = { nSigs, nodes, initial, throwsAt };
    const want = runReference(plan);
    const got = runActual(plan);
    assert.deepEqual(got, want, "seed " + seed);
  }
});

test("chained writes run interleaved in rank order, with effects last", () => {
  const n = 200;
  const s = $.signal(0);
  const outs = Array.from({ length: n }, () => $.signal(0));
  const seen = [];
  $.scope(() => {
    for (let i = 0; i < n; i++) {
      $.render(() => { const v = s.get(); if (v) seen.push("r" + i); outs[i].set(v); });
      $.render(() => { if (outs[i].get()) seen.push("w" + i); });
    }
    $.effect(() => { if (s.get()) seen.push("effect"); });
  }, true);
  s.set(1);
  const expected = [];
  for (let i = 0; i < n; i++) expected.push("r" + i, "w" + i);
  expected.push("effect");
  assert.deepEqual(seen, expected);
});

test("a derived prop memo stays lazy, caches handler reads, and disposes with its scope", () => {
  const a = $.signal(1);
  let runs = 0;
  let memo;
  const s = $.scope(() => {
    memo = $.derived(() => { runs++; return a.get() * 10; });
  }, true);
  // Lazy: unread derived never runs.
  assert.equal(runs, 0);
  // Handler-style reads (outside render/effect) compute once per change.
  assert.equal(memo.get(), 10);
  assert.equal(memo.get(), 10);
  assert.equal(runs, 1);
  a.set(2);
  assert.equal(memo.get(), 20);
  assert.equal(memo.get(), 20);
  assert.equal(runs, 2);
  // Disposing the owning scope unlinks the derived from upstream signals.
  assert.equal(a.to.length, 1);
  $.dispose(s);
  assert.equal(a.to.length, 0);
});

test("textIn keeps empty text detached during hydration until it becomes non-empty", () => {
  let inserts = 0;
  globalThis.document = { createTextNode: (data) => ({ data }) };
  const el = {
    firstChild: null,
    insertBefore(node) { inserts++; this.firstChild = node; },
  };
  let node;
  $.withCursor(el, () => {
    node = $.textIn(el);
    $.text(node, "");
  });
  assert.equal(inserts, 0);
  assert.equal(el.firstChild, null);
  $.text(node, "hi");
  assert.equal(inserts, 1);
  assert.equal(el.firstChild, node);
  assert.equal(node.data, "hi");
  $.text(node, "");
  assert.equal(inserts, 1);
  assert.equal(node.data, "");
});

function mockDom() {
  class El {
    constructor(tag) { this.tag = tag; this.parentNode = null; this.childNodes = []; this.text = ""; this.moves = 0; }
    get firstChild() { return this.childNodes[0] ?? null; }
    get nextSibling() {
      const a = this.parentNode?.childNodes, i = a ? a.indexOf(this) : -1;
      return i >= 0 && i + 1 < a.length ? a[i + 1] : null;
    }
    remove() {
      const a = this.parentNode?.childNodes, i = a ? a.indexOf(this) : -1;
      if (i >= 0) a.splice(i, 1);
      this.parentNode = null;
    }
    insertBefore(node, ref) {
      const moved = node.parentNode === this;
      if (node.parentNode) node.remove();
      node.parentNode = this;
      const i = ref ? this.childNodes.indexOf(ref) : -1;
      if (i < 0) this.childNodes.push(node); else this.childNodes.splice(i, 0, node);
      if (moved) this.moves++;
      return node;
    }
    set textContent(v) { if (v === "") { for (const c of this.childNodes) c.parentNode = null; this.childNodes = []; } }
  }
  return El;
}

test("each traps on duplicate_key between skipped ends and middle before changing the DOM", () => {
  const El = mockDom(), ul = new El("ul"), items = $.signal([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }]);
  const disposed = [], created = [];
  const stop = $.renderTo(ul, () => () => $.each(ul, null, () => items.get(), (x) => x.id, (item) => (p, b) => {
    const id = item.get().id;
    created.push(id);
    $.adopt(() => disposed.push(id));
    const li = new El("li");
    li.text = String(id);
    return $.close(li, li, p, b);
  }, true), {});
  const before = ul.childNodes.slice();
  disposed.length = created.length = 0;
  // Duplicate with skipped head (id: 1) inserted in the middle.
  assert.throws(() => items.set([{ id: 1 }, { id: 2 }, { id: 1 }, { id: 4 }]), (e) => e.code === "duplicate_key");
  // Duplicate with skipped tail (id: 4) appended/inserted in the middle.
  assert.throws(() => items.set([{ id: 1 }, { id: 4 }, { id: 3 }, { id: 4 }]), (e) => e.code === "duplicate_key");
  // Duplicate appended at the end matching a skipped head row.
  assert.throws(() => items.set([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 1 }]), (e) => e.code === "duplicate_key");
  assert.deepEqual(ul.childNodes, before);
  assert.deepEqual([disposed, created], [[], []]);
  stop();
});

test("each preserves nodes on edits, updates same-key values, and supports struct keys", () => {
  const El = mockDom(), ul = new El("ul");
  const dk = keyStruct([["a", keyPrim], ["b", keyPrim]]);
  const row = (a, b, v) => ({ k: { a, b }, v });
  const items = $.signal([row(1, "x", "a"), row(2, "y", "b"), row(3, "z", "c"), row(4, "w", "d")]);
  const disposed = [];
  const stop = $.renderTo(ul, () => () => $.each(ul, null, () => items.get(), (x) => dk.key(x.k), (item) => (p, b) => {
    const li = new El("li");
    $.adopt(() => disposed.push(item.get().k.a));
    $.render(() => { const x = item.get(); li.text = x.k.a + ":" + x.v; });
    return $.close(li, li, p, b);
  }, true), {});
  const [n1, n2, n3, n4] = ul.childNodes;
  // Remove middle: zero moves, only row 2 disposed.
  ul.moves = 0;
  items.set([row(1, "x", "a2"), row(3, "z", "c"), row(4, "w", "d")]);
  assert.deepEqual([ul.childNodes, ul.moves, disposed, n1.text], [[n1, n3, n4], 0, [2], "1:a2"]);
  // Swap outer pair (1 and 4): 2 moves, middle node n3 stays put.
  ul.moves = 0;
  items.set([row(4, "w", "d"), row(3, "z", "c"), row(1, "x", "a2")]);
  assert.deepEqual([ul.childNodes, ul.moves], [[n4, n3, n1], 2]);
  // Append and prepend reuse all existing nodes with zero moves.
  ul.moves = 0;
  items.set([row(0, "p", "pre"), row(4, "w", "d"), row(3, "z", "c"), row(1, "x", "a2"), row(5, "q", "app")]);
  assert.equal(ul.moves, 0);
  assert.deepEqual(ul.childNodes.slice(1, 4), [n4, n3, n1]);
  stop();
});

test("each with live=false recreates only changed items and keeps unchanged ones", () => {
  const El = mockDom(), ul = new El("ul");
  const a = { id: 1, v: "a" }, b = { id: 2, v: "b" }, c = { id: 3, v: "c" };
  const items = $.signal([a, b, c]);
  const stop = $.renderTo(ul, () => () => $.each(ul, null, () => items.get(), (x) => x.id, (item) => (p, before) => {
    const li = new El("li");
    li.text = item.id + ":" + item.v;
    return $.close(li, li, p, before);
  }, false), {});
  const [n1, n2, n3] = ul.childNodes;
  items.set([a, { id: 2, v: "B" }, c]);
  assert.equal(ul.childNodes[0], n1);
  assert.notEqual(ul.childNodes[1], n2);
  assert.equal(ul.childNodes[1].text, "2:B");
  assert.equal(ul.childNodes[2], n3);
  stop();
});
