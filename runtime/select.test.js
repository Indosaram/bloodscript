import { test } from "node:test";
import assert from "node:assert/strict";
import * as $ from "./ui.js";
import { select } from "./select.js";

test("select updates only the old and new matching rows", () => {
  const chosen = $.signal(2);
  let runs = 0;
  const states = new Array(200);
  const root = $.scope(() => {
    const isSelected = select(() => chosen.get());
    for (let i = 0; i < 200; i++) {
      $.render(() => {
        runs++;
        states[i] = isSelected(i);
      });
    }
  }, true);
  assert.equal(runs, 200);
  assert.equal(states[2], true);
  assert.equal(states[150], false);
  runs = 0;
  chosen.set(150);
  assert.equal(runs, 2);
  assert.equal(states[2], false);
  assert.equal(states[150], true);
  $.dispose(root);
});

test("select updates rows in creation order before effects in the same flush", () => {
  const chosen = $.signal(1);
  const log = [];
  const root = $.scope(() => {
    const isSelected = select(() => chosen.get());
    $.effect(() => { log.push("effect:" + chosen.get()); });
    for (const id of [0, 1, 2]) {
      $.render(() => { log.push(`row${id}:${isSelected(id)}`); });
    }
  }, true);
  log.length = 0;
  chosen.set(0);
  // row0 was created before row1, and effects run after rendering.
  assert.deepEqual(log, ["row0:true", "row1:false", "effect:0"]);
  $.dispose(root);
});

test("select handles simultaneous list removal and selection change", () => {
  const chosen = $.signal(1);
  const items = $.signal([1, 2, 3]);
  const seen = [];
  const root = $.scope(() => {
    const isSelected = select(() => chosen.get());
    const rows = new Map();
    $.render(() => {
      const next = items.get();
      $.untrack(() => {
        for (const [k, s] of rows) {
          if (!next.includes(k)) { $.dispose(s); rows.delete(k); }
        }
        for (const k of next) {
          if (!rows.has(k)) {
            rows.set(k, $.scope(() => {
              $.render(() => { seen.push(`${k}:${isSelected(k)}`); });
            }, true));
          }
        }
      });
    });
  }, true);
  seen.length = 0;
  $.batch(() => {
    chosen.set(2);
    items.set([2, 3]);
  });
  assert.deepEqual(seen, ["2:true"]);
  $.dispose(root);
});

test("select handles row key change in the same flush as selection change", () => {
  const chosen = $.signal(1);
  const rowKey = $.signal(1);
  const seen = [];
  const root = $.scope(() => {
    const isSelected = select(() => chosen.get());
    $.render(() => {
      const k = rowKey.get();
      seen.push(`${k}:${isSelected(k)}`);
    });
  }, true);
  assert.deepEqual(seen, ["1:true"]);
  seen.length = 0;
  $.batch(() => {
    chosen.set(5);
    rowKey.set(5);
  });
  assert.deepEqual(seen, ["5:true"]);
  $.dispose(root);
});

test("select supports shared keys, multiple reads, and non-number keys", () => {
  const chosen = $.signal("a");
  let a1, a2, b1;
  const root = $.scope(() => {
    const isSelected = select(() => chosen.get());
    $.render(() => { a1 = isSelected("a"); a2 = isSelected("a"); });
    $.render(() => { b1 = isSelected("b"); });
  }, true);
  assert.deepEqual([a1, a2, b1], [true, true, false]);
  chosen.set("b");
  assert.deepEqual([a1, a2, b1], [false, false, true]);
  $.dispose(root);

  const big = $.signal(1n);
  let r1 = false, r2 = false;
  const root2 = $.scope(() => {
    const isBig = select(() => big.get());
    $.render(() => { r1 = isBig(1n); });
    $.render(() => { r2 = isBig(2n); });
  }, true);
  assert.deepEqual([r1, r2], [true, false]);
  big.set(2n);
  assert.deepEqual([r1, r2], [false, true]);
  $.dispose(root2);
});

test("disposing the outer scope stops the selector watcher", () => {
  const chosen = $.signal(0);
  let reads = 0;
  const root = $.scope(() => {
    const isSelected = select(() => { reads++; return chosen.get(); });
    $.render(() => { isSelected(0); });
  }, true);
  assert.equal(reads, 1);
  chosen.set(1);
  assert.equal(reads, 2);
  $.dispose(root);
  chosen.set(2);
  assert.equal(reads, 2);
});

test("select skips updates when source evaluates to the same key", () => {
  const n = $.signal(0);
  let runs = 0;
  const root = $.scope(() => {
    const isSelected = select(() => n.get() % 2);
    $.render(() => { runs++; isSelected(0); });
  }, true);
  assert.equal(runs, 1);
  n.set(2);
  assert.equal(runs, 1);
  n.set(1);
  assert.equal(runs, 2);
  $.dispose(root);
});
