import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Trap, None, eqPrim, showInt, showStr, keyPrim } from "./core.js";
import {
  BsMap,
  BsSet,
  Map_new,
  Map_len,
  Map_get,
  Map_has,
  Map_set,
  Map_delete,
  Map_clear,
  Map_keys,
  Map_values,
  Map_entries,
  Set_new,
  Set_len,
  Set_has,
  Set_add,
  Set_delete,
  Set_clear,
  Set_values,
  Bytes_new,
  Bytes_from_text,
  Bytes_len,
  Bytes_to_text,
  F64Array_new,
  F64Array_from_list,
  F64Array_len,
  F64Array_to_list,
  index,
  setIndex,
  eqMap,
  showMap,
  eqSet,
  showSet,
  eqBytes,
  showBytes,
  eqF64Array,
  showF64Array,
  eqRange,
  showRange,
} from "./collections.js";

const keyPair = { key: (p) => `${p[0]}:${p[1]}` };

describe("BsMap and Map_*", () => {
  it("preserves insertion order and keeps place when updating existing key", () => {
    const m = Map_new(keyPrim);
    assert.ok(m instanceof BsMap);
    Map_set(keyPrim, m, "a", 1);
    Map_set(keyPrim, m, "b", 2);
    Map_set(keyPrim, m, "c", 3);
    Map_set(keyPrim, m, "b", 20);

    assert.equal(Map_len(keyPrim, m), 3);
    assert.deepEqual(Map_keys(keyPrim, m), ["a", "b", "c"]);
    assert.deepEqual(Map_values(keyPrim, m), [1, 20, 3]);
    assert.deepEqual(Map_entries(keyPrim, m), [
      ["a", 1],
      ["b", 20],
      ["c", 3],
    ]);
    assert.deepEqual(Map_get(keyPrim, m, "b"), { tag: 1, _0: 20 });
    assert.equal(Map_get(keyPrim, m, "z"), None);
    assert.equal(Map_has(keyPrim, m, "a"), true);
    assert.equal(Map_has(keyPrim, m, "z"), false);
  });

  it("keeps original structured key alongside dictionary key", () => {
    const m = Map_new(keyPair);
    Map_set(keyPair, m, [1, 2], "x");
    assert.equal(Map_has(keyPair, m, [1, 2]), true);
    assert.deepEqual(Map_keys(keyPair, m), [[1, 2]]);
    assert.equal(Map_delete(keyPair, m, [1, 2]), true);
    assert.equal(Map_delete(keyPair, m, [1, 2]), false);
    Map_set(keyPair, m, [3, 4], "y");
    Map_clear(keyPair, m);
    assert.equal(Map_len(keyPair, m), 0);
  });

  it("matches JS Map mutation semantics while iterating", () => {
    const m = Map_new(keyPrim);
    Map_set(keyPrim, m, "a", 1);
    Map_set(keyPrim, m, "b", 2);
    const seen = [];
    for (const [k, v] of m) {
      seen.push([k, v]);
      if (k === "a") {
        Map_delete(keyPrim, m, "b");
        Map_set(keyPrim, m, "c", 3);
      }
    }
    assert.deepEqual(seen, [
      ["a", 1],
      ["c", 3],
    ]);
  });

  it("compares maps by content regardless of insertion order and formats with showMap", () => {
    const m1 = Map_new(keyPrim);
    Map_set(keyPrim, m1, "a", 1);
    Map_set(keyPrim, m1, "b", 2);

    const m2 = Map_new(keyPrim);
    Map_set(keyPrim, m2, "b", 2);
    Map_set(keyPrim, m2, "a", 1);

    const eq = eqMap(() => eqPrim);
    assert.equal(eq.eq(m1, m2), true);
    Map_set(keyPrim, m2, "b", 3);
    assert.equal(eq.eq(m1, m2), false);

    const sh = showMap(showStr, showInt);
    assert.equal(sh.show(m1), '{"a": 1, "b": 2}');
    assert.equal(sh.nested(m1), '{"a": 1, "b": 2}');
  });

  it("returns ordered independent copies for Map_keys and Map_values, including empty maps", () => {
    const m = Map_new(keyPrim);
    assert.deepEqual(Map_keys(keyPrim, m), []);
    assert.deepEqual(Map_values(keyPrim, m), []);

    Map_set(keyPrim, m, "a", 1);
    Map_set(keyPrim, m, "b", 2);
    Map_set(keyPrim, m, "c", 3);
    Map_delete(keyPrim, m, "b");
    Map_set(keyPrim, m, "b", 20);

    const keys = Map_keys(keyPrim, m);
    const values = Map_values(keyPrim, m);
    assert.deepEqual(keys, ["a", "c", "b"]);
    assert.deepEqual(values, [1, 3, 20]);

    keys[0] = "z";
    keys.push("extra");
    values[0] = 999;
    values.pop();
    assert.deepEqual(Map_keys(keyPrim, m), ["a", "c", "b"]);
    assert.deepEqual(Map_values(keyPrim, m), [1, 3, 20]);
  });
});

describe("BsSet and Set_*", () => {
  it("supports insertion order, add/delete/clear, eqSet, and showSet", () => {
    const s = Set_new(keyPrim);
    assert.ok(s instanceof BsSet);
    assert.equal(Set_add(keyPrim, s, 2), true);
    assert.equal(Set_add(keyPrim, s, 1), true);
    assert.equal(Set_add(keyPrim, s, 2), false);
    assert.equal(Set_len(keyPrim, s), 2);
    assert.equal(Set_has(keyPrim, s, 1), true);
    assert.deepEqual(Set_values(keyPrim, s), [2, 1]);
    assert.deepEqual([...s], [2, 1]);

    const s2 = Set_new(keyPrim);
    Set_add(keyPrim, s2, 1);
    Set_add(keyPrim, s2, 2);
    assert.equal(eqSet().eq(s, s2), true);
    assert.equal(showSet(showInt).show(s), "{2, 1}");

    assert.equal(Set_delete(keyPrim, s, 2), true);
    assert.equal(eqSet().eq(s, s2), false);
    Set_clear(keyPrim, s);
    assert.equal(Set_len(keyPrim, s), 0);
  });
});

describe("Bytes_* and F64Array_*", () => {
  it("encodes/decodes UTF-8 and traps on negative length", () => {
    const b = Bytes_from_text("hello");
    assert.equal(Bytes_len(b), 5);
    assert.deepEqual(Bytes_to_text(b), { tag: 1, _0: "hello" });

    const invalid = new Uint8Array([0xff, 0xfe]);
    assert.equal(Bytes_to_text(invalid), None);

    const z = Bytes_new(3);
    assert.equal(Bytes_len(z), 3);
    assert.throws(
      () => Bytes_new(-1),
      (err) => err instanceof Trap && err.code === "length",
    );

    assert.equal(eqBytes.eq(Bytes_from_text("ab"), new Uint8Array([97, 98])), true);
    assert.equal(showBytes.show(new Uint8Array([1, 2])), "[1, 2]");
  });

  it("handles F64Array operations, NaN inequality, and negative length trap", () => {
    const a = F64Array_from_list([1, 2.5]);
    assert.equal(F64Array_len(a), 2);
    assert.deepEqual(F64Array_to_list(a), [1, 2.5]);
    assert.equal(eqF64Array.eq(a, F64Array_from_list([1, 2.5])), true);
    assert.equal(showF64Array.show(a), "[1.0, 2.5]");

    const nanArr = F64Array_from_list([NaN]);
    assert.equal(eqF64Array.eq(nanArr, nanArr), false);

    assert.equal(F64Array_len(F64Array_new(0)), 0);
    assert.throws(
      () => F64Array_new(-1),
      (err) => err instanceof Trap && err.code === "length",
    );
  });

  it("compares Bytes across lengths 0..16, word/tail boundaries, and odd offsets", () => {
    for (let n = 0; n <= 16; n++) {
      const a = new Uint8Array(n);
      const b = new Uint8Array(n);
      for (let i = 0; i < n; i++) a[i] = b[i] = (i * 17 + 3) & 255;
      assert.equal(eqBytes.eq(a, b), true);
      assert.equal(eqBytes.eq(a, a), true);
      if (n > 0) {
        b[0] ^= 1;
        assert.equal(eqBytes.eq(a, b), false);
        b[0] = a[0];
        b[n - 1] ^= 1;
        assert.equal(eqBytes.eq(a, b), false);
      }
      assert.equal(eqBytes.eq(a, new Uint8Array(n + 1)), false);
    }

    for (const n of [64, 65, 71, 72, 1000]) {
      const a = new Uint8Array(n).fill(7);
      const b = new Uint8Array(n).fill(7);
      assert.equal(eqBytes.eq(a, b), true);
      b[0] = 8;
      assert.equal(eqBytes.eq(a, b), false);
      b[0] = 7;
      b[n >> 1] = 9;
      assert.equal(eqBytes.eq(a, b), false);
      b[n >> 1] = 7;
      b[n - 1] = 10;
      assert.equal(eqBytes.eq(a, b), false);
    }

    const backA = new Uint8Array(103).fill(11);
    const backB = new Uint8Array(105).fill(11);
    const oddA = backA.subarray(1, 100);
    const oddB = backB.subarray(3, 102);
    assert.equal(oddA.byteOffset & 7, 1);
    assert.equal(oddB.byteOffset & 7, 3);
    assert.equal(oddA.length, 99);
    assert.equal(eqBytes.eq(oddA, oddB), true);
    oddB[98] = 12;
    assert.equal(eqBytes.eq(oddA, oddB), false);
  });

  it("compares F64Array preserving NaN != NaN, 0 == -0, lengths 0..16, and views", () => {
    for (let n = 0; n <= 16; n++) {
      const a = new Float64Array(n);
      const b = new Float64Array(n);
      for (let i = 0; i < n; i++) a[i] = b[i] = i + 0.25;
      assert.equal(eqF64Array.eq(a, b), true);
      assert.equal(eqF64Array.eq(a, a), true);
      if (n > 0) {
        b[0] = -1;
        assert.equal(eqF64Array.eq(a, b), false);
        b[0] = a[0];
        b[n - 1] = NaN;
        assert.equal(eqF64Array.eq(b, b), false);
      }
      assert.equal(eqF64Array.eq(a, new Float64Array(n + 1)), false);
    }

    const posZero = new Float64Array([0, 1.5, -0]);
    const negZero = new Float64Array([-0, 1.5, 0]);
    assert.equal(eqF64Array.eq(posZero, negZero), true);

    const backingA = new Float64Array([9, 1, 2, 3, 9]);
    const backingB = new Float64Array([8, 8, 1, 2, 3]);
    assert.equal(eqF64Array.eq(backingA.subarray(1, 4), backingB.subarray(2, 5)), true);
  });

  it("F64Array_to_list preserves NaN, -0, infinities, subarrays, density, and independence", () => {
    const empty = F64Array_to_list(F64Array_new(0));
    assert.ok(Array.isArray(empty));
    assert.equal(empty.length, 0);

    const special = F64Array_from_list([-0, 0, NaN, Infinity, -Infinity, Number.MIN_VALUE, -Number.MAX_VALUE]);
    const list = F64Array_to_list(special);
    assert.ok(Array.isArray(list));
    assert.equal(list.length, 7);
    assert.ok(Object.is(list[0], -0));
    assert.ok(Object.is(list[1], 0));
    assert.ok(Number.isNaN(list[2]));
    assert.equal(list[3], Infinity);
    assert.equal(list[4], -Infinity);
    assert.equal(list[5], Number.MIN_VALUE);
    assert.equal(list[6], -Number.MAX_VALUE);
    for (let i = 0; i < list.length; i++) assert.ok(i in list);

    // Mutating either side does not affect the other.
    list[0] = 42;
    assert.ok(Object.is(special[0], -0));
    special[1] = 99;
    assert.ok(Object.is(list[1], 0));

    // Subarray views copy only the view slice.
    const view = new Float64Array([10, -0, NaN, 40]).subarray(1, 3);
    const viewList = F64Array_to_list(view);
    assert.equal(viewList.length, 2);
    assert.ok(Object.is(viewList[0], -0));
    assert.ok(Number.isNaN(viewList[1]));

    // Dense copy at larger sizes with no holes.
    for (const n of [5, 100, 10000]) {
      const a = new Float64Array(n);
      for (let i = 0; i < n; i++) a[i] = i % 7 === 0 ? -0 : i % 13 === 0 ? NaN : i * 0.25;
      const out = F64Array_to_list(a);
      assert.equal(out.length, n);
      for (let i = 0; i < n; i++) {
        assert.ok(i in out);
        assert.ok(Object.is(out[i], a[i]));
      }
    }
  });
});

describe("index, setIndex, and Range dictionaries", () => {
  it("indexes and mutates lists, bytes, and float arrays with bounds and byte checks", () => {
    const list = [10, 20];
    assert.equal(index(list, 1), 20);
    setIndex(list, 1, 99);
    assert.equal(list[1], 99);
    assert.throws(
      () => index(list, 2),
      (err) => err instanceof Trap && err.code === "index",
    );
    assert.throws(
      () => setIndex(list, -1, 0),
      (err) => err instanceof Trap && err.code === "index",
    );

    const bytes = Bytes_new(2);
    setIndex(bytes, 0, 255);
    assert.equal(index(bytes, 0), 255);
    assert.throws(
      () => setIndex(bytes, 0, 256),
      (err) => err instanceof Trap && err.code === "convert",
    );

    const floats = F64Array_new(1);
    setIndex(floats, 0, 3.5);
    assert.equal(index(floats, 0), 3.5);

    assert.throws(
      () => setIndex(list, Number.NaN, 1),
      (err) => err instanceof Trap && err.code === "index",
    );
    for (const badByte of [-1, 256, Number.NaN, 1.5, Infinity, -Infinity]) {
      assert.throws(
        () => setIndex(bytes, 0, badByte),
        (err) => err instanceof Trap && err.code === "convert",
        `expected convert trap for ${badByte}`,
      );
    }
  });

  it("handles u32 and BigInt i64/u64 indexes and keeps convert traps scoped to Bytes", () => {
    const list = [10, 20, 30];
    assert.equal(index(list, 1n), 20);
    assert.equal(index(list, 2n), 30);
    setIndex(list, 1n, 999);
    assert.equal(index(list, 1), 999);
    assert.throws(
      () => index(list, -1n),
      (err) => err instanceof Trap && err.code === "index",
    );
    assert.throws(
      () => index(list, 3n),
      (err) => err instanceof Trap && err.code === "index",
    );
    assert.throws(
      () => setIndex(list, 3n, 0),
      (err) => err instanceof Trap && err.code === "index",
    );

    const bytes = Bytes_new(2);
    setIndex(bytes, 0n, 255);
    assert.equal(index(bytes, 0n), 255);
    assert.throws(
      () => setIndex(bytes, 1n, 256),
      (err) => err instanceof Trap && err.code === "convert",
    );
    assert.throws(
      () => setIndex(bytes, 1n, 0xffffffff),
      (err) => err instanceof Trap && err.code === "convert",
    );

    const floats = F64Array_new(2);
    setIndex(floats, 1n, 300.5);
    assert.equal(index(floats, 1n), 300.5);
    assert.throws(
      () => setIndex(floats, 2n, 1.0),
      (err) => err instanceof Trap && err.code === "index",
    );
  });

  it("compares and formats ranges", () => {
    const r1 = { start: 1, end: 3, inclusive: false };
    const r2 = { start: 1, end: 3, inclusive: true };
    assert.equal(eqRange.eq(r1, { start: 1, end: 3, inclusive: false }), true);
    assert.equal(eqRange.eq(r1, r2), false);
    assert.equal(showRange(showInt).show(r1), "1..3");
    assert.equal(showRange(showInt).show(r2), "1..=3");
  });
});
