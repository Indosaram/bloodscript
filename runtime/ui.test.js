import { test } from "node:test";
import assert from "node:assert/strict";
import * as $ from "./ui.js";
import { renderTo } from "./hydrate.js";
import { keyPrim, None } from "./core.js";
import { keyStruct } from "./core.js";
import { Signal_new_eq } from "./reactivity.js";
import { bind, bindFiles, bindGroup, bindOpen, bindValues, readOptF64 } from "./forms.js";
import { File_bytes, File_text } from "./dom_ext.js";

test("a click handler stops with its view", () => {
  let click, clicked = 0;
  globalThis.document = { addEventListener: (name, f) => { click = f; } };
  const el = { textContent: "" }, button = {};
  const stop = renderTo(el, () => () => $.on(button, "click", () => { clicked++; }, {}), {});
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
  const stop = renderTo(ul, () => () => $.each(ul, null, () => items.get(), (x) => x.id, (item) => (p, b) => {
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
  const stop = renderTo(ul, () => () => $.each(ul, null, () => items.get(), (x) => dk.key(x.k), (item) => (p, b) => {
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
  const stop = renderTo(ul, () => () => $.each(ul, null, () => items.get(), (x) => x.id, (item) => (p, before) => {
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

test("flush() try/finally keeps reactivity alive when onErr throws", () => {
  const a = $.signal(0), b = $.signal(0);
  const seen = [];
  const s = $.scope(() => {
    $.withError(() => { throw new Error("err-handler-boom"); }, () => {
      $.render(() => { if (a.get() === 1) throw new Error("inner"); });
    });
    $.render(() => { seen.push(b.get()); });
  }, true);
  assert.throws(() => a.set(1), /err-handler-boom/);
  b.set(7);
  assert.deepEqual(seen, [0, 7]);
  $.dispose(s);
});

test("clear() isolates cleanups from caller watcher/owner, runs remaining cleanups, and unlinks deps on throw", () => {
  const sig = $.signal(0), extra = $.signal(0);
  let ranSecond = false, outerRuns = 0;
  const s = $.scope(() => {
    $.render(() => {
      outerRuns++;
      sig.get();
      $.adopt(() => {
        extra.get(); // must NOT subscribe outer render
        $.adopt(() => {}); // must NOT attach to caller
        throw new Error("first-cleanup");
      });
      $.adopt(() => { ranSecond = true; });
    });
  }, true);
  assert.throws(() => $.dispose(s), /first-cleanup/);
  assert.equal(ranSecond, true);
  assert.equal(sig.to.length, 0);
  assert.equal(extra.to?.length ?? 0, 0);
  extra.set(1);
  assert.equal(outerRuns, 1);
});

test("each() supports 7th arg fallback across empty <-> non-empty, hydration, and disposal", () => {
  const El = mockDom(), ul = new El("ul");
  const items = $.signal([]);
  let fbMounted = 0, fbDisposed = 0;
  const fb = () => (p, b) => {
    fbMounted++;
    $.adopt(() => { fbDisposed++; });
    const li = new El("li");
    li.text = "EMPTY";
    return $.close(li, li, p, b);
  };
  const stop = renderTo(ul, () => () => $.each(ul, null, () => items.get(), (x) => x.id, (item) => (p, b) => {
    const li = new El("li");
    li.text = "item:" + item.get().id;
    return $.close(li, li, p, b);
  }, true, fb), {});
  assert.equal(ul.childNodes.length, 1);
  assert.equal(ul.childNodes[0].text, "EMPTY");
  assert.equal(fbMounted, 1);

  // Empty -> empty must preserve fallback scope without recreating it.
  items.set([]);
  assert.equal(fbMounted, 1);
  assert.equal(fbDisposed, 0);

  // Empty -> non-empty disposes fallback and mounts rows.
  items.set([{ id: 1 }, { id: 2 }]);
  assert.equal(fbDisposed, 1);
  assert.deepEqual(ul.childNodes.map((n) => n.text), ["item:1", "item:2"]);

  // Non-empty -> empty removes rows and mounts fallback again.
  items.set([]);
  assert.equal(fbMounted, 2);
  assert.deepEqual(ul.childNodes.map((n) => n.text), ["EMPTY"]);

  stop();
  assert.equal(fbDisposed, 2);

  // SSR hydration of empty list with fallback adopts existing SSR node without clearing it.
  const ssrUl = new El("ul");
  const ssrFb = new El("li");
  ssrFb.localName = "li";
  ssrFb.text = "SSR-EMPTY";
  ssrUl.insertBefore(ssrFb, null);
  const ssrItems = $.signal([]);
  let adoptedNode = null;
  const hydrateScope = $.scope(() => {
    $.withCursor(ssrUl.firstChild, () => {
      $.each(
        ssrUl,
        null,
        () => ssrItems.get(),
        (x) => x.id,
        (item) => (p, b) => {
          const li = new El("li");
          li.text = "row:" + item.get().id;
          return $.close(li, li, p, b);
        },
        true,
        () => (p, b) => {
          adoptedNode = $.nextNode();
          return $.close(adoptedNode, adoptedNode, p, b);
        },
      );
    });
  }, true);
  assert.equal(adoptedNode, ssrFb);
  assert.equal(ssrUl.childNodes[0], ssrFb);
  ssrItems.set([{ id: 9 }]);
  assert.deepEqual(ssrUl.childNodes.map((n) => n.text), ["row:9"]);
  $.dispose(hydrateScope);
});

test("setCursor updates nextNode() and on:click supports multiple handlers with cleanup", () => {
  const sentinel = { id: "cursor-node" };
  $.withCursor(null, () => {
    assert.equal($.nextNode(), null);
    $.withCursor(sentinel);
    assert.equal($.nextNode(), sentinel);
  });
  assert.equal($.nextNode(), undefined);

  let clickListener;
  const prevDoc = globalThis.document;
  globalThis.document = { addEventListener: (name, f) => { if (name === "click") clickListener = f; } };
  try {
    const el = { textContent: "" }, button = {};
    const log = [];
    let stop1, stop2;
    const root = $.scope(() => {
      stop1 = $.scope(() => { $.on(button, "click", () => log.push("h1"), {}); }, true);
      stop2 = $.scope(() => { $.on(button, "click", () => log.push("h2"), {}); }, true);
    }, true);
    const event = { cancelBubble: false, composedPath: () => [button, el] };
    // Even if clicks listener was already registered earlier in this file, invoke via button.$c or captured clickListener.
    if (clickListener) clickListener(event);
    else for (const fn of button.$c) fn(event);
    assert.deepEqual(log, ["h1", "h2"]);

    $.dispose(stop1);
    log.length = 0;
    if (clickListener) clickListener(event);
    else for (const fn of button.$c) fn(event);
    assert.deepEqual(log, ["h2"]);

    $.dispose(stop2);
    assert.equal(button.$c.size, 0);
    $.dispose(root);
  } finally {
    globalThis.document = prevDoc;
  }
});

test("forms: bindGroup default isCheckbox, sameOpt Object.is, Signal_new_eq, bindValues, bindFiles, bindOpen", async () => {
  const makeTarget = (props = {}) => {
    const listeners = new Map();
    const attrs = new Map();
    return {
      ...props,
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
      dispatch(type) { for (const fn of listeners.get(type) ?? []) fn({ target: this }); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      hasAttribute(k) { return attrs.has(k); },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      removeAttribute(k) { attrs.delete(k); },
    };
  };

  // bindGroup without 3rd arg infers checkbox from el.type === "checkbox"
  const picked = $.signal(["a"]);
  const cbA = makeTarget({ type: "checkbox", value: "a", checked: false });
  const cbB = makeTarget({ type: "checkbox", value: "b", checked: false });
  const radioX = makeTarget({ type: "radio", value: "x", checked: false });
  const radioSig = $.signal("y");
  const root = $.scope(() => {
    bindGroup(cbA, picked);
    bindGroup(cbB, picked);
    bindGroup(radioX, radioSig);
  }, true);
  assert.equal(cbA.checked, true);
  assert.equal(cbB.checked, false);
  cbB.checked = true;
  cbB.dispatch("change");
  assert.deepEqual(picked.get(), ["a", "b"]);
  cbA.checked = false;
  cbA.dispatch("change");
  assert.deepEqual(picked.get(), ["b"]);
  radioX.checked = true;
  radioX.dispatch("change");
  assert.equal(radioSig.get(), "x");

  // bind with readOptF64 uses Object.is (-0 vs 0, NaN)
  const numSig = $.signal({ tag: 1, _0: -0 });
  const numInput = makeTarget({ nodeName: "INPUT", value: "-0" });
  const sNum = $.scope(() => bind(numInput, "value", numSig, readOptF64), true);
  numSig.set({ tag: 1, _0: 0 });
  assert.equal(numInput.value, 0);

  // Signal_new_eq guard honored via forms bind
  let eqSets = 0;
  const eqSig = Signal_new_eq({ eq: (a, b) => a.toLowerCase() === b.toLowerCase() }, "Hello");
  const txtInput = makeTarget({ nodeName: "INPUT", value: "Hello" });
  const sEq = $.scope(() => {
    bind(txtInput, "value", eqSig, (el) => ({ tag: 1, _0: el.value }));
    $.effect(() => { eqSig.get(); eqSets++; });
  }, true);
  assert.equal(eqSets, 1);
  txtInput.value = "HELLO";
  txtInput.dispatch("input");
  assert.equal(eqSets, 1);
  txtInput.value = "World";
  txtInput.dispatch("input");
  assert.equal(eqSets, 2);

  // bindValues works without selectedOptions (headless DOM fallback)
  const optA = { value: "a", selected: false };
  const optB = { value: "b", selected: false };
  const selEl = makeTarget({ nodeName: "SELECT", options: [optA, optB] });
  const valsSig = $.signal(["b"]);
  const sVals = $.scope(() => bindValues(selEl, valsSig), true);
  assert.equal(optA.selected, false);
  assert.equal(optB.selected, true);
  optA.selected = true;
  selEl.dispatch("change");
  assert.deepEqual(valsSig.get(), ["a", "b"]);

  // bindFiles wraps raw File objects matching Event_files / File_bytes / File_text
  const rawFile = {
    name: "doc.txt",
    size: 4,
    type: "text/plain",
    async arrayBuffer() { return new TextEncoder().encode("test").buffer; },
    async text() { return "test"; },
  };
  const fileEl = makeTarget({ nodeName: "INPUT", type: "file", files: [rawFile] });
  const filesSig = $.signal([]);
  const sFiles = $.scope(() => bindFiles(fileEl, filesSig), true);
  fileEl.dispatch("change");
  const gotFiles = filesSig.get();
  assert.equal(gotFiles.length, 1);
  assert.equal(gotFiles[0].name, "doc.txt");
  assert.equal(gotFiles[0].size, 4n);
  assert.equal(gotFiles[0].mime, "text/plain");
  assert.equal(gotFiles[0].raw, rawFile);
  assert.equal(await File_text(gotFiles[0]), "test");
  assert.deepEqual(Array.from(await File_bytes(gotFiles[0])), Array.from(new TextEncoder().encode("test")));

  // bindOpen for <details> and <dialog> (both showModal/close and headless fallback)
  const detailsOpen = $.signal(false);
  const detailsEl = makeTarget({ localName: "details", open: false });
  const sDet = $.scope(() => bindOpen(detailsEl, detailsOpen), true);
  detailsOpen.set(true);
  assert.equal(detailsEl.open, true);
  assert.equal(detailsEl.hasAttribute("open"), true);
  detailsEl.open = false;
  detailsEl.dispatch("toggle");
  assert.equal(detailsOpen.get(), false);

  const modalCalls = [];
  const dialogOpen = $.signal(false);
  const dialogEl = makeTarget({
    localName: "dialog",
    isConnected: true,
    open: false,
    showModal() { modalCalls.push("showModal"); this.open = true; },
    close() { modalCalls.push("close"); this.open = false; this.dispatch("close"); },
  });
  const sDlg = $.scope(() => bindOpen(dialogEl, dialogOpen), true);
  dialogOpen.set(true);
  assert.equal(dialogEl.open, true);
  dialogEl.close();
  assert.equal(dialogOpen.get(), false);
  assert.deepEqual(modalCalls, ["showModal", "close"]);

  // Headless <dialog> without showModal/close
  const headlessOpen = $.signal(true);
  const headlessDlg = makeTarget({ localName: "dialog", open: false });
  const sHeadless = $.scope(() => bindOpen(headlessDlg, headlessOpen), true);
  assert.equal(headlessDlg.open, true);
  assert.equal(headlessDlg.hasAttribute("open"), true);
  headlessOpen.set(false);
  assert.equal(headlessDlg.open, false);
  assert.equal(headlessDlg.hasAttribute("open"), false);

  $.dispose(root);
  $.dispose(sNum);
  $.dispose(sEq);
  $.dispose(sVals);
  $.dispose(sFiles);
  $.dispose(sDet);
  $.dispose(sDlg);
  $.dispose(sHeadless);
});

test("flush sorts drained later effects so rank 1e15 runs before regular view effects", () => {
  const order = [];
  const s = $.scope(() => {
    $.batch(() => {
      $.effect(() => { order.push("view-1"); });
      $.effect(() => { order.push("view-2"); });
      $.effect(() => { order.push("settle-1"); }, 1e15);
      $.effect(() => { order.push("settle-2"); }, 1e15);
    });
  }, true);
  assert.deepEqual(order, ["settle-1", "settle-2", "view-1", "view-2"]);
  $.dispose(s);
});

test("flush resets queued and later node states on reactive_cycle so unrelated effects stay live", () => {
  const cycleSig = $.signal(0);
  const otherSig = $.signal(0);
  const otherSeen = [];
  const laterSeen = [];
  const s = $.scope(() => {
    $.render(() => {
      const v = cycleSig.get();
      if (v > 0) cycleSig.set(v + 1);
    });
    $.render(() => { otherSeen.push(otherSig.get()); });
    $.effect(() => { laterSeen.push(otherSig.get()); });
  }, true);

  assert.deepEqual(otherSeen, [0]);
  assert.deepEqual(laterSeen, [0]);

  assert.throws(() => {
    $.batch(() => {
      cycleSig.set(1);
      otherSig.set(1);
    });
  }, (e) => e.code === "reactive_cycle");

  // Unrelated render and effect must NOT be stuck in dirty state after reactive_cycle
  otherSig.set(2);
  assert.equal(otherSeen.at(-1), 2);
  assert.equal(laterSeen.at(-1), 2);
  $.dispose(s);
});

test("each disposes partial and already-created row scopes when body throws during initial mount or diff", () => {
  const El = mockDom();

  // 1. Initial mount throws on row 2 -> rows 0, 1, and partial row 2 must all be disposed
  const ul1 = new El("ul");
  const disposed1 = [];
  assert.throws(() => {
    const s = $.scope(() => {
      $.each(
        ul1,
        null,
        () => [{ id: 1 }, { id: 2 }, { id: 3 }],
        (x) => x.id,
        (item) => (p, b) => {
          const id = item.get().id;
          $.adopt(() => disposed1.push(id));
          if (id === 3) throw new Error("row-3-boom");
          const li = new El("li");
          li.text = String(id);
          return $.close(li, li, p, b);
        },
        true,
      );
    }, true);
    $.dispose(s);
  }, /row-3-boom/);
  assert.deepEqual(disposed1.sort((a, b) => a - b), [1, 2, 3]);
  assert.equal(ul1.childNodes.length, 0);

  // 2. Diff pass throws while creating new rows -> newly created rows and partial failing row are disposed
  const ul2 = new El("ul");
  const items2 = $.signal([{ id: 1 }]);
  const disposed2 = [];
  const root2 = $.scope(() => {
    $.each(
      ul2,
      null,
      () => items2.get(),
      (x) => x.id,
      (item) => (p, b) => {
        const id = item.get().id;
        $.adopt(() => disposed2.push(id));
        if (id === 2) throw new Error("diff-row-2-boom");
        const li = new El("li");
        li.text = String(id);
        return $.close(li, li, p, b);
      },
      true,
    );
  }, true);
  // Diff iterates hi-1 down to head: id=3 is created first, then id=2 throws -> both 3 and 2 must be disposed!
  assert.throws(() => {
    items2.set([{ id: 1 }, { id: 2 }, { id: 3 }]);
  }, /diff-row-2-boom/);
  assert.deepEqual(disposed2.sort((a, b) => a - b), [2, 3]);
  $.dispose(root2);
  assert.deepEqual(disposed2.sort((a, b) => a - b), [1, 2, 3]);
});
