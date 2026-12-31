import { test } from "node:test";
import assert from "node:assert/strict";
import { Fail, None, Trap, keyPrim } from "./core.js";
import * as $ from "./ffi.js";

const make = (value, ret, fails) => $.importSync("m", () => ({ f() { return typeof value === "function" ? value() : value; } }), "f", [], ret, fails);
const point = $.jsStruct("Point", [["x", "x", () => $.jsI32], ["y", "y", () => $.jsF64]]);

test("a wrong value is a structured error", () => {
  for (const [value, type, where, expected, got] of [
    ["1", $.jsI32, "m f()", "i32", "string"], [1.5, $.jsI32, "m f()", "i32", "number 1.5"], [undefined, $.jsStr, "m f()", "str", "undefined"],
    [null, point, "m f()", "Point", "null"], [{ x: 1 }, point, "m f().y", "f64", "undefined"], [[1, , 3], $.jsList($.jsI32), "m f()[1]", "i32", "undefined"],
    [[{ x: 1, y: 2 }, { x: 4294967296, y: 1 }], $.jsList(point), "m f()[1].x", "i32", "number 4294967296"], [1, $.jsI64, "m f()", "i64", "number 1"],
    [[1], $.jsTuple([$.jsI32, $.jsI32]), "m f()", "an array of 2", "an array"], [{ then() {} }, $.jsI32, "m f()", "i32", "object"],
    ["Circle", $.jsEnum("Shape", [["Dot", []], ["Circle", [["_0", "_0", () => $.jsF64]]]]), "m f()", "Shape", "string"],
    [new Map([["a", "b"]]), $.jsMap(keyPrim, $.jsStr, $.jsI32), "m f()[a]", "i32", "string"],
  ]) {
    assert.throws(() => make(value, type)($), (e) => e instanceof $.BoundaryError && e.code === "boundary" && e.where === where && e.expected === expected && e.got === got, where + " " + expected);
  }
});

test("values are copied in the declared key order, without -0", () => {
  const theirs = { y: 0.5, x: -0 };
  const ours = make(theirs, point)($);
  assert.deepEqual(Object.keys(ours), ["x", "y"]);
  assert.ok(Object.is(ours.x, 0) && ours !== theirs);
  assert.equal(make(null, $.jsOption($.jsI32))($), None);
  assert.equal(make("a\ud800", $.jsStr)($), "a\ufffd");
});

test("only declared failures become failures", async () => {
  const boom = () => { throw new TypeError("boom"); };
  assert.throws(() => make(boom, $.jsI32)($), (e) => e instanceof Trap && e.code === "js_error" && e.cause instanceof TypeError);
  assert.throws(() => make(boom, $.jsI32, point)($), (e) => e instanceof Trap && e.code === "js_error");
  assert.throws(() => make(boom, $.jsI32, $.jsStr)($), (e) => e instanceof Fail && e.value === "boom");
  const later = $.importAsync("m", () => ({ f: async () => boom() }), "f", [], $.jsI32, $.jsStr);
  await assert.rejects(later($), (e) => e instanceof Fail && e.value === "boom");
  assert.throws(() => $.importSync("m", () => undefined, "f", [], $.jsI32)($), $.BoundaryError);
});

test("a trap inside a callback comes back as itself, and callback arguments are checked", () => {
  const call = (f, js) => $.importSync("m", () => ({ f: js }), "f", [$.jsFn([$.jsI32], $.jsUnit, $.jsStr)], $.jsUnit, $.jsStr)($, f);
  const trap = new Trap("index");
  assert.throws(() => call(() => { throw trap; }, (f) => f(1)), (e) => e === trap);
  assert.throws(() => call(() => {}, (f) => f("1")), $.BoundaryError);
  assert.throws(() => call(() => { throw new Fail("why"); }, (f) => { try { f(1); } catch (e) { throw e + "!"; } }), (e) => e instanceof Fail && e.value === "why!");
});

test("primitive lists copy elements, read each once, and report the first failing index", () => {
  const empty = [];
  const emptyOut = make(empty, $.jsList($.jsI32))($);
  assert.deepEqual(emptyOut, []);
  assert.notEqual(emptyOut, empty);

  const nums = [-0, 1, -2];
  const numsOut = make(nums, $.jsList($.jsI32))($);
  assert.deepEqual(numsOut, [0, 1, -2]);
  assert.ok(Object.is(numsOut[0], 0) && numsOut !== nums);
  assert.deepEqual(make(["ok", "a\ud800"], $.jsList($.jsStr))($), ["ok", "a\ufffd"]);
  const floats = make([-0, NaN, 1.5], $.jsList($.jsF64))($);
  assert.ok(Object.is(floats[0], -0) && Number.isNaN(floats[1]) && floats[2] === 1.5);

  const nested = [[1, -0], [3]];
  const nestedOut = make(nested, $.jsList($.jsList($.jsI32)))($);
  assert.deepEqual(nestedOut, [[1, 0], [3]]);
  assert.ok(Object.is(nestedOut[0][1], 0) && nestedOut !== nested && nestedOut[0] !== nested[0]);

  for (const [value, type, where, expected, got] of [
    [[1, "a", 2.5], $.jsList($.jsI32), "m f()[1]", "i32", "string"],
    [new Array(2), $.jsList($.jsI32), "m f()[0]", "i32", "undefined"],
    [[{}, null], $.jsList($.jsObject), "m f()[1]", "an object", "null"],
    [[[1, 2], [3, "x"]], $.jsList($.jsList($.jsI32)), "m f()[1][1]", "i32", "string"],
  ]) {
    assert.throws(
      () => make(value, type)($),
      (e) => e instanceof $.BoundaryError && e.where === where && e.expected === expected && e.got === got && e.message === "boundary: " + where + ": expected " + expected + ", got " + got,
      where,
    );
  }

  let reads = 0;
  const getterList = [10, 0, 30];
  Object.defineProperty(getterList, 1, {
    enumerable: true,
    get() {
      reads++;
      return reads === 1 ? "bad" : 20;
    },
  });
  assert.throws(
    () => make(getterList, $.jsList($.jsI32))($),
    (e) => e instanceof $.BoundaryError && e.where === "m f()[1]" && e.expected === "i32" && e.got === "string",
  );
  assert.equal(reads, 1);
});

test("enum lookup checks variant kind, rejects bad and prototype names, and reads tag at most once", () => {
  const shape = $.jsEnum("Shape", [
    ["Dot", []],
    ["Line", [["_0", "_0", () => $.jsI32]]],
    ["Rect", [["w", "w", () => $.jsF64], ["h", "h", () => $.jsF64]]],
    ["Circle", [["_0", "_0", () => $.jsF64]]],
  ]);
  assert.deepEqual(shape.in("Dot", "m f()"), { tag: 0 });
  assert.deepEqual(shape.in({ tag: "Rect", h: 4, w: 3 }, "m f()"), { tag: 2, w: 3, h: 4 });
  assert.deepEqual(Object.keys(shape.in({ tag: "Rect", h: 4, w: 3 }, "m f()")), ["tag", "w", "h"]);
  assert.deepEqual(shape.in({ tag: "Circle", _0: 2.5 }, "m f()"), { tag: 3, _0: 2.5 });

  for (const [value, got] of [
    ["Circle", "string"],
    [{ tag: "Dot" }, "object"],
    ["Unknown", "string"],
    [{ tag: "Unknown" }, "object"],
    ["constructor", "string"],
    ["__proto__", "string"],
    ["toString", "string"],
    [{ tag: "constructor" }, "object"],
    [null, "null"],
    [undefined, "undefined"],
    [0, "number 0"],
    [42, "number 42"],
    [[], "an array"],
    [{ tag: 1 }, "object"],
  ]) {
    assert.throws(
      () => shape.in(value, "m f()"),
      (e) => e instanceof $.BoundaryError && e.code === "boundary" && e.where === "m f()" && e.expected === "Shape" && e.got === got,
      String(value),
    );
  }

  let reads = 0;
  const counted = { get tag() { reads++; return "Circle"; }, _0: 5 };
  assert.deepEqual(shape.in(counted, "m f()"), { tag: 3, _0: 5 });
  assert.equal(reads, 1);

  reads = 0;
  const missing = { get tag() { reads++; return "Missing"; } };
  assert.throws(() => shape.in(missing, "m f()"), $.BoundaryError);
  assert.equal(reads, 1);
});
