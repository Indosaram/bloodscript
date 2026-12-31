import { test } from "node:test";
import assert from "node:assert/strict";
import * as $ from "./ui.js";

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
