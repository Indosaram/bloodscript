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
