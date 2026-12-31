import test from "node:test";
import assert from "node:assert/strict";
import {
  Derived_get,
  Derived_new,
  Derived_new_eq,
  Derived_peek,
  Dom_store,
  Signal_get,
  Signal_new,
  Signal_new_eq,
  Signal_peek,
  Signal_set,
  Signal_update,
  batchRun,
  on_cleanup,
  resetDomStores,
  untrackRun,
} from "./reactivity.js";
import { dispose, effect, scope } from "./ui.js";

test("on_cleanup runs on effect re-run and scope disposal with ctx", () => {
  const s = Signal_new(0);
  const events = [];
  const ctx = { tag: "fx" };

  const root = scope(() => {
    effect(() => {
      const v = Signal_get(s);
      events.push(`run:${v}`);
      on_cleanup(ctx, (c) => events.push(`clean:${c.tag}:${v}`));
    });
  });

  assert.deepEqual(events, ["run:0"]);

  Signal_set(s, 1);
  assert.deepEqual(events, ["run:0", "clean:fx:0", "run:1"]);

  dispose(root);
  assert.deepEqual(events, ["run:0", "clean:fx:0", "run:1", "clean:fx:1"]);
});

test("batchRun coalesces multiple Signal_set writes into one effect run", () => {
  const a = Signal_new(1);
  const b = Signal_new(10);
  const seen = [];
  const ctx = { da: 2, db: 20 };

  const root = scope(() => {
    effect(() => seen.push(Signal_get(a) + Signal_get(b)));
  });

  assert.deepEqual(seen, [11]);

  const ret = batchRun(ctx, (c) => {
    Signal_set(a, c.da);
    Signal_set(b, c.db);
    return "done";
  });

  assert.equal(ret, "done");
  assert.deepEqual(seen, [11, 22]);

  dispose(root);
});

test("untrackRun, Signal_peek, and Derived_peek read without subscribing", () => {
  const a = Signal_new(1);
  const b = Signal_new(10);
  const d = Derived_new({ mult: 2 }, (c) => Signal_get(b) * c.mult);
  const seen = [];

  const root = scope(() => {
    effect(() => {
      const tracked = Signal_get(a);
      const peekedSig = Signal_peek(b);
      const peekedDer = Derived_peek(d);
      const untracked = untrackRun({ offset: 5 }, (c) => Signal_get(b) + c.offset);
      seen.push([tracked, peekedSig, peekedDer, untracked]);
    });
  });

  assert.deepEqual(seen, [[1, 10, 20, 15]]);

  Signal_set(b, 20);
  assert.equal(seen.length, 1);

  Signal_set(a, 2);
  assert.deepEqual(seen, [
    [1, 10, 20, 15],
    [2, 20, 40, 25],
  ]);

  dispose(root);
});

test("Signal_new_eq skips equal updates via Signal_set, direct .set(), and Signal_update", () => {
  const eqById = { eq: (x, y) => x.id === y.id };
  const s = Signal_new_eq(eqById, { id: 1, label: "a" });
  const seen = [];

  const root = scope(() => {
    effect(() => seen.push(Signal_get(s)));
  });

  assert.equal(seen.length, 1);

  Signal_set(s, { id: 1, label: "same-id" });
  assert.equal(seen.length, 1);
  assert.equal(Signal_peek(s).label, "a");

  // Direct .set() (e.g. from forms.js) must also honor the Eq guard.
  s.set({ id: 1, label: "direct-same-id" });
  assert.equal(seen.length, 1);
  assert.equal(Signal_peek(s).label, "a");

  s.set({ id: 2, label: "new-id" });
  assert.equal(seen.length, 2);
  assert.equal(seen[1].id, 2);

  const calls = [];
  const ctx = { bump: 1 };
  Signal_update(ctx, s, (c, cur) => {
    calls.push([c, cur.id]);
    return { id: cur.id, label: "still-2" };
  });
  assert.deepEqual(calls, [[ctx, 2]]);
  assert.equal(seen.length, 2);

  Signal_update(ctx, s, (c, cur) => ({ id: cur.id + c.bump, label: "three" }));
  assert.equal(seen.length, 3);
  assert.deepEqual(seen[2], { id: 3, label: "three" });

  dispose(root);
});

test("Derived_new_eq accepts (ctx, dEq, fn), preserves reference when equal, and updates when unequal", () => {
  const count = Signal_new(0);
  const eqPair = { eq: (a, b) => a.parity === b.parity };
  const parity = Derived_new_eq({ base: 2 }, eqPair, (c) => ({
    parity: Signal_get(count) % c.base,
  }));
  const refs = [];

  const root = scope(() => {
    effect(() => refs.push(Derived_get(parity)));
  });

  const firstRef = Derived_peek(parity);
  assert.equal(refs.length, 1);
  assert.equal(refs[0], firstRef);

  Signal_set(count, 2);
  assert.equal(Derived_peek(parity), firstRef);
  assert.equal(refs.length, 1);

  Signal_set(count, 3);
  const secondRef = Derived_peek(parity);
  assert.notEqual(secondRef, firstRef);
  assert.deepEqual(secondRef, { parity: 1 });
  assert.equal(refs.length, 2);
  assert.equal(refs[1], secondRef);

  dispose(root);
});

test("Dom_store initializes once per key per ctx, isolates concurrent SSR contexts, and resetDomStores clears it", () => {
  resetDomStores();
  let inits = 0;
  const ctxA = { start: 5 };
  const ctxB = { start: 999 };

  const s1 = Dom_store("counter", ctxA, (c) => {
    inits += 1;
    return c.start;
  });
  const s2 = Dom_store("counter", ctxA, (c) => {
    inits += 1;
    return c.start;
  });

  assert.equal(inits, 1);
  assert.equal(s1, s2);
  assert.equal(Signal_peek(s1), 5);
  Signal_set(s2, 42);
  assert.equal(Signal_peek(s1), 42);

  // Distinct ctx (e.g. concurrent SSR request) gets its own isolated store.
  const sB = Dom_store("counter", ctxB, (c) => {
    inits += 1;
    return c.start;
  });
  assert.equal(inits, 2);
  assert.notEqual(sB, s1);
  assert.equal(Signal_peek(sB), 999);
  assert.equal(Signal_peek(s1), 42);

  // Also supports (ctx, key, init) argument order and null fallback.
  const sSameB = Dom_store(ctxB, "counter", () => -1);
  assert.equal(sSameB, sB);
  const sNull1 = Dom_store("k", null, () => 11);
  const sNull2 = Dom_store("k", null, () => 22);
  assert.equal(sNull1, sNull2);
  assert.equal(Signal_peek(sNull1), 11);

  resetDomStores();
  const s3 = Dom_store("counter", ctxA, (c) => {
    inits += 1;
    return c.start + 2;
  });
  assert.equal(inits, 3);
  assert.notEqual(s3, s1);
  assert.equal(Signal_peek(s3), 7);
});
