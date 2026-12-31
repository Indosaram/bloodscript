import { test } from "node:test";
import assert from "node:assert/strict";
import { Fail, Trap } from "./core.js";
import * as lin from "./wasm.js";
import * as gc from "./wasm_gc.js";

function makeIo(kind, exports = {}, sites = ["src/a.bls:12:5"]) {
  const io = kind === "gc" ? new gc.Io(sites) : new lin.Io(sites);
  io.start({
    heap: { value: 64 },
    failing: { value: 0 },
    failed: { value: 0n },
    failed_text: { value: null },
    reset() {},
    ...exports,
  });
  return io;
}

test("WasmGC identity codecs bypass the wrapper and return the export directly", () => {
  const id1 = (x) => x;
  const add2 = (a, b) => a + b;
  const idStr = (s) => s;
  const multi = (a, b, c, s) => s + ":" + a + ":" + b + ":" + c;
  const io = makeIo("gc", { id1, add2, idStr, multi });
  assert.equal(gc.wrap(io, "id1", [gc.i32], gc.i32), id1);
  assert.equal(gc.wrap(io, "add2", [gc.i32, gc.i32], gc.i32), add2);
  assert.equal(gc.wrap(io, "id1", [gc.i64], gc.i64), id1);
  assert.equal(gc.wrap(io, "id1", [gc.f64], gc.f64), id1);
  assert.equal(gc.wrap(io, "idStr", [gc.str], gc.str), idStr);
  assert.equal(gc.wrap(io, "multi", [gc.i32, gc.i64, gc.f64, gc.str], gc.str), multi);
});

test("u32, u64, bool, and unit still convert on WasmGC and linear Io", () => {
  const seen = [];
  const raw = (x) => { seen.push(x); return x; };
  const retNeg = () => -1;
  const retNeg64 = () => -1n;
  const ret2 = () => 2;
  const retUnit = () => 99;
  for (const kind of ["gc", "linear"]) {
    const io = makeIo(kind, { raw, retNeg, retNeg64, ret2, retUnit });
    assert.notEqual(lin.wrap(io, "raw", [lin.u32], lin.u32), raw);
    assert.equal(lin.wrap(io, "raw", [lin.u32], lin.u32)(0xffffffff), 0xffffffff);
    assert.equal(seen.pop(), -1);
    assert.equal(lin.wrap(io, "retNeg", [], lin.u32)(), 4294967295);

    assert.equal(lin.wrap(io, "raw", [lin.u64], lin.u64)(18446744073709551615n), 18446744073709551615n);
    assert.equal(seen.pop(), -1n);
    assert.equal(lin.wrap(io, "retNeg64", [], lin.u64)(), 18446744073709551615n);

    assert.equal(lin.wrap(io, "raw", [lin.bool], lin.bool)("yes"), true);
    assert.equal(seen.pop(), 1);
    assert.equal(lin.wrap(io, "raw", [lin.bool], lin.bool)(false), false);
    assert.equal(seen.pop(), 0);
    assert.equal(lin.wrap(io, "ret2", [], lin.bool)(), true);

    assert.equal(lin.wrap(io, "retUnit", [lin.unit], lin.unit)(undefined), undefined);
  }
});

test("traps on direct WasmGC calls keep message and site and leave module usable", () => {
  const io = makeIo("gc", {}, ["src/calc.bls:7:3"]);
  const imp = lin.imports(io, gc.str);
  io.x.boom = (n) => {
    if (n === 0) imp.trap(1, "div zero", 0);
    return 100 / n;
  };
  const boom = gc.wrap(io, "boom", [gc.i32], gc.i32);
  assert.equal(boom, io.x.boom);
  assert.throws(
    () => boom(0),
    (e) => e instanceof Trap && e.code === "divide_by_zero" && e.message === "divide_by_zero: div zero" && e.site === "src/calc.bls:7:3" && e.stack.includes("src/calc.bls:7:3")
  );
  assert.equal(boom(4), 25);
});

test("failing.value is cleared for the next failing call after a direct WasmGC call", () => {
  const io = makeIo("gc", {});
  const failing = io.x.failing;
  const failedText = io.x.failed_text;
  io.x.mayFail = (shouldFail) => {
    if (shouldFail) { failedText.value = "nope"; failing.value = 1; return 0; }
    return 42;
  };
  io.x.fast = (x) => x + 1;
  const mayFail = gc.wrap(io, "mayFail", [gc.i32], gc.i32, gc.str);
  const fast = gc.wrap(io, "fast", [gc.i32], gc.i32);

  assert.throws(() => mayFail(1), (e) => e instanceof Fail && e.value === "nope");
  assert.equal(failing.value, 1);
  assert.equal(fast(9), 10);
  assert.equal(mayFail(0), 42);
  assert.equal(failing.value, 0);
});

test("linear memory is cleared between top-level calls but not on nested calls", () => {
  let clears = 0;
  let inner;
  const io = makeIo("linear", {
    reset(base) { assert.equal(base, 64); clears++; },
    add2: (a, b) => a + b,
    outer: (x) => inner(x, 10),
  });
  inner = lin.wrap(io, "add2", [lin.i32, lin.i32], lin.i32);
  const outer = lin.wrap(io, "outer", [lin.i32], lin.i32, lin.i32);

  assert.equal(inner(3, 4), 7);
  assert.equal(clears, 1);
  assert.equal(inner(5, 6), 11);
  assert.equal(clears, 2);

  // Nested call inside outer (depth === 1) must not clear linear memory.
  assert.equal(outer(7), 17);
  assert.equal(clears, 3);
});
