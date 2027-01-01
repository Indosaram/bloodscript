import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as $ from "./core.js";
import * as gc from "./wasm_gc.js";
import { execFileSync } from "node:child_process";
import { runTests } from "./testing.js";

const code = (f) => { try { return f(); } catch (e) { return e instanceof $.Trap ? e.code : e; } };

test("integers stay in range and are never -0", () => {
  for (const [f, want] of [
    [() => $.mulI32(65536, 32768), "overflow"], [() => $.mulI32(2147483647, 2147483647), "overflow"], [() => $.mulU32(65536, 65535), 4294901760],
    [() => $.negI32(-2147483648), "overflow"], [() => $.divI32(-2147483648, -1), "overflow"], [() => $.remI32(-2147483648, -1), "overflow"],
    [() => $.remI32(-4, 2), 0], [() => $.mulI32(0, -5), 0], [() => $.divI32(-1, 2), 0], [() => $.negI32(0), 0],
    [() => $.subU32(0, 1), "overflow"], [() => $.divU32(4294967295, 2), 2147483647], [() => $.shlU32(1, 63), 2147483648],
    [() => $.divI64(-9223372036854775808n, -1n), "overflow"], [() => $.remI64(-7n, 2n), -1n], [() => $.subU64(0n, 1n), "overflow"],
    [() => $.f64_to_i32(-0.5), 0], [() => $.f64_to_u32(-0.5), 0], [() => $.f64_to_u32(-1), "convert"], [() => $.f64_to_i32(NaN), "convert"],
    [() => $.f64_to_i32(2147483647.9), 2147483647], [() => $.f64_to_i64(9223372036854775807), "convert"], [() => $.f64_to_u64(NaN), "convert"],
    [() => $.f64_to_u64(-0.5), 0n], [() => $.i64_to_i32(9007199254740993n), "overflow"], [() => $.i32_to_u64(-1), "overflow"],
    [() => $.str_parse_i32("-0"), { tag: 1, _0: 0 }], [() => $.str_parse_i32("2147483648"), $.None], [() => $.str_parse_f64("1."), $.None],
    [() => $.str_decode_url($.str_encode_url("a&b=c d/é🙂+")), { tag: 1, _0: "a&b=c d/é🙂+" }],
    [() => $.str_decode_url("a+b%2Bc"), { tag: 1, _0: "a+b+c" }],
    [() => $.str_decode_url("%EF%BB%BF"), { tag: 1, _0: "\uFEFF" }],
    [() => $.str_decode_url("%"), $.None], [() => $.str_decode_url("%2"), $.None], [() => $.str_decode_url("%GG"), $.None],
    [() => $.str_decode_url("%80"), $.None], [() => $.str_decode_url("%C0%AF"), $.None], [() => $.str_decode_url("%ED%A0%80"), $.None],
  ]) assert.deepStrictEqual(code(f), want, f.toString());
});

test("64-bit wrapping, bitwise, and masked shifts match helpers at edge values", () => {
  const iVals = [0n, 1n, -1n, 9223372036854775807n, -9223372036854775808n];
  const uVals = [0n, 1n, 9223372036854775807n, 9223372036854775808n, 18446744073709551615n];
  const iShifts = [0n, 1n, 30n, 63n, 64n, 65n, -1n, -64n, -65n];
  const uShifts = [0n, 1n, 30n, 63n, 64n, 65n, 18446744073709551615n];
  for (const a of iVals) {
    for (const b of iVals) {
      assert.equal(BigInt.asIntN(64, a + b), $.i64_wrapping_add(a, b));
      assert.equal(BigInt.asIntN(64, a - b), $.i64_wrapping_sub(a, b));
      assert.equal(BigInt.asIntN(64, a * b), $.i64_wrapping_mul(a, b));
      assert.equal(a & b, $.andI64(a, b));
      assert.equal(a | b, $.orI64(a, b));
      assert.equal(a ^ b, $.xorI64(a, b));
    }
    for (const s of iShifts) {
      assert.equal(BigInt.asIntN(64, a << (s & 63n)), $.shlI64(a, s));
      assert.equal(a >> (s & 63n), $.shrI64(a, s));
    }
  }
  for (const a of uVals) {
    for (const b of uVals) {
      assert.equal(BigInt.asUintN(64, a + b), $.u64_wrapping_add(a, b));
      assert.equal(BigInt.asUintN(64, a - b), $.u64_wrapping_sub(a, b));
      assert.equal(BigInt.asUintN(64, a * b), $.u64_wrapping_mul(a, b));
      assert.equal(a & b, $.andU64(a, b));
      assert.equal(a | b, $.orU64(a, b));
      assert.equal(a ^ b, $.xorU64(a, b));
    }
    for (const s of uShifts) {
      assert.equal(BigInt.asUintN(64, a << (s & 63n)), $.shlU64(a, s));
      assert.equal(a >> (s & 63n), $.shrU64(a, s));
    }
  }
});

test("floats print the same everywhere", () => {
  const text = [1, -0, 1e21, 1e20, 0.1, NaN, -Infinity].map($.showF64.show).join(" ");
  assert.equal(text, "1.0 -0.0 1e+21 100000000000000000000.0 0.1 NaN -Infinity");
});

test("a failed task is reported once and a caught trap is thrown again", async () => {
  const seen = [];
  $.setTaskErrorHandler((e) => seen.push(e.code));
  $.spawn(Promise.reject(new $.Trap("index")));
  await null; await null;
  assert.deepEqual(seen, ["index"]);
  assert.throws(() => $.failValue(new $.Trap("index")), $.Trap);
});

// Minimal module importing bls.index_of: (externref, externref, i32) -> i32 and re-exporting it as "find".
const FIND_MOD = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0,
  1, 8, 1, 96, 3, 111, 111, 127, 1, 127,
  2, 16, 1, 3, 98, 108, 115, 8, 105, 110, 100, 101, 120, 95, 111, 102, 0, 0,
  7, 8, 1, 4, 102, 105, 110, 100, 0, 0,
]);

test("wasm_gc index_of import matches String.indexOf with and without js-string builtins", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bls-gc-find-"));
  const url = pathToFileURL(join(dir, "find.wasm"));
  writeFileSync(url, FIND_MOD);
  const orig = WebAssembly.instantiate;
  try {
    for (const stripBuiltins of [false, true]) {
      WebAssembly.instantiate = stripBuiltins ? (src, imp) => orig(src, imp) : orig;
      const io = await gc.load(url, [], {});
      const find = io.x.find;
      for (const [s, p, from] of [
        ["", "", 0], ["", "", 5], ["abc", "", 0], ["abc", "", 3], ["abc", "", 10], ["abc", "", -4],
        ["abc", "a", 0], ["abc", "a", 1], ["abc", "a", 3], ["abc", "a", 10], ["abc", "a", -4],
        ["a🚀b🚀c", "🚀", 0], ["a🚀b🚀c", "🚀", 1], ["a🚀b🚀c", "🚀", 2], ["a🚀b🚀c", "🚀", 4], ["a🚀b🚀c", "🚀", 5],
        ["aaaa", "aa", 0], ["aaaa", "aa", 1], ["aaaa", "aa", 2], ["aaaa", "aa", 3],
      ]) assert.equal(find(s, p, from), s.indexOf(p, from), `${JSON.stringify(s)} ${JSON.stringify(p)} @${from}`);
      let seed = 0x51a7c3d9;
      const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
      const ab = (n) => { let r = ""; for (let i = 0; i < n; i++) r += next() & 1 ? "b" : "a"; return r; };
      for (let i = 0; i < 200; i++) {
        const s = ab(next() % 40), p = ab(next() % 10), from = (next() % 50) - 5;
        assert.equal(find(s, p, from), s.indexOf(p, from));
      }
    }
  } finally {
    WebAssembly.instantiate = orig;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("structured keys stay prefix-free across edge cases and recursive types", () => {
  const d2 = $.keyStruct([["a", $.keyPrim], ["b", $.keyPrim]]);
  // Strings with separators, quotes, colons, digits, and encoding markers.
  assert.notEqual(d2.key({ a: "1,2", b: "3" }), d2.key({ a: "1", b: "2,3" }));
  assert.notEqual(d2.key({ a: 'a"b', b: "c" }), d2.key({ a: "a", b: 'b"c' }));
  assert.notEqual(d2.key({ a: "s1:a", b: "" }), d2.key({ a: "s1:a", b: "x" }));
  assert.notEqual(d2.key({ a: "a:1", b: "2" }), d2.key({ a: "a", b: "1:2" }));
  assert.notEqual(d2.key({ a: true, b: "T" }), d2.key({ a: "T", b: "T" }));
  assert.notEqual(d2.key({ a: false, b: "F" }), d2.key({ a: "F", b: "F" }));
  assert.notEqual(d2.key({ a: 1, b: "2" }), d2.key({ a: "1", b: 2 }));
  assert.notEqual(d2.key({ a: 1, b: "n1," }), d2.key({ a: "n1,", b: 1 }));
  assert.notEqual(d2.key({ a: 1n, b: 2 }), d2.key({ a: 1, b: 2 }));
  assert.notEqual(d2.key({ a: 0n, b: 0 }), d2.key({ a: 0, b: 0 }));
  assert.notEqual(d2.key({ a: 1n, b: "b1," }), d2.key({ a: "b1,", b: 1 }));
  assert.notEqual(d2.key({ a: "", b: "" }), d2.key({ a: "s0:", b: "" }));
  assert.notEqual(d2.key({ a: "😀", b: "" }), d2.key({ a: "😀x", b: "" }));
  assert.notEqual(d2.key({ a: "\\", b: "" }), d2.key({ a: "\\\\", b: "" }));

  // -0 equals 0; NaN equals NaN and stays distinct from Infinity, -Infinity, null, undefined.
  assert.equal(d2.key({ a: -0, b: "x" }), d2.key({ a: 0, b: "x" }));
  assert.equal(d2.key({ a: NaN, b: "x" }), d2.key({ a: NaN, b: "x" }));
  assert.notEqual(d2.key({ a: NaN, b: "x" }), d2.key({ a: Infinity, b: "x" }));
  assert.notEqual(d2.key({ a: Infinity, b: "x" }), d2.key({ a: -Infinity, b: "x" }));
  assert.notEqual(d2.key({ a: NaN, b: "x" }), d2.key({ a: null, b: "x" }));
  assert.notEqual(d2.key({ a: Infinity, b: "x" }), d2.key({ a: null, b: "x" }));

  // Empty struct does not collide with undefined field; unit uses keyUnit.
  const d0 = $.keyStruct([]);
  const d1 = $.keyStruct([["a", $.keyPrim]]);
  assert.notEqual(d0.key({}), d1.key({ a: undefined }));
  const dUnit = $.keyStruct([["a", $.keyUnit]]);
  assert.equal(dUnit.key({ a: undefined }), dUnit.key({ a: undefined }));

  // Tuples, enums, and recursive structs/enums.
  const t2 = $.keyTuple([$.keyPrim, $.keyPrim]);
  assert.equal(t2.key([1, "a:b"]), t2.key([1, "a:b"]));
  assert.notEqual(t2.key([1, "a:b"]), t2.key([1, "a:c"]));
  const t3 = $.keyTuple([$.keyPrim, t2, $.keyPrim]);
  assert.notEqual(t3.key(["a", [1, "b"], "c"]), t3.key(["a", [1, "bc"], ""]));

  const eDict = $.keyEnum([[], [["_0", $.keyPrim]], [["a", $.keyPrim]]]);
  assert.notEqual(eDict.key({ tag: 0 }), eDict.key({ tag: 1, _0: 0 }));
  assert.notEqual(eDict.key({ tag: 1, _0: 1 }), eDict.key({ tag: 2, a: 1 }));

  // Deep recursive struct stays linear in length (fails on old JSON-escaping code: 1,048,646 chars).
  let recNode;
  recNode = $.keyStruct([["s", $.keyPrim], ["next", $.keyEnum([[], [["_0", () => recNode]]])]]);
  let node = { s: 'q"0', next: { tag: 0 } };
  for (let i = 1; i <= 18; i++) node = { s: `q"${i}`, next: { tag: 1, _0: node } };
  const deepKey = recNode.key(node);
  assert.ok(deepKey.length < 400, `expected linear key length, got ${deepKey.length}`);

  // Trait key (Key$dyn) wrapping primitives, nested structs, and nested Key$dyn.
  const dynStruct = $.keyStruct([["k", $.Key$dyn], ["tag", $.keyPrim]]);
  const inner = $.keyStruct([["x", $.keyPrim], ["y", $.keyPrim]]);
  assert.equal(
    dynStruct.key({ k: { dict: inner, value: { x: 1, y: "a" } }, tag: "t" }),
    dynStruct.key({ k: { dict: inner, value: { x: 1, y: "a" } }, tag: "t" }),
  );
  assert.notEqual(
    dynStruct.key({ k: { dict: $.keyPrim, value: "[n1,]" }, tag: "t" }),
    dynStruct.key({ k: { dict: $.keyStruct([["a", $.keyPrim]]), value: { a: 1 } }, tag: "t" }),
  );
  assert.equal(
    dynStruct.key({ k: { dict: $.Key$dyn, value: { dict: inner, value: { x: 2, y: "b" } } }, tag: "t" }),
    dynStruct.key({ k: { dict: inner, value: { x: 2, y: "b" } }, tag: "t" }),
  );

  // Custom key dict without $w nested inside keyStruct.
  const custom = { key: (x) => `c:${x}` };
  const withCustom = $.keyStruct([["a", custom], ["b", $.keyPrim]]);
  assert.notEqual(withCustom.key({ a: "1,2", b: "3" }), withCustom.key({ a: "1", b: "2,3" }));
});

test("randomised key equality matches the old JSON-based encoding for valid Key types", () => {
  const now = (d) => (typeof d === "function" ? d() : d);
  const oldKeyText = (k) => (typeof k === "bigint" ? k + "n" : JSON.stringify(k));
  const oldKeyAll = (fields, a) => "[" + fields.map(([n, d]) => oldKeyText(now(d).key(a[n]))).join() + "]";
  const oldKeyStruct = (fields) => ({ key: (a) => oldKeyAll(fields, a) });
  const oldKeyTuple = (ds) => oldKeyStruct(ds.map((d, i) => [i, d]));
  const oldKeyEnum = (variants) => ({ key: (a) => a.tag + oldKeyAll(variants[a.tag], a) });

  let seed = 0x12345678;
  const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 0x100000000);
  const pick = (xs) => xs[Math.floor(rand() * xs.length)];
  const strs = ["", "a", "1", "1,2", 'q"w', "a:b", "s1:a", "T", "F", "n0,", "b1,", "u", "\\", "[]", "e0[]", "😀"];
  const nums = [0, -0, 1, -1, 42, 2147483647, -2147483648];
  const bigs = [0n, 1n, -1n, 9007199254740993n];
  const bools = [true, false];
  const prim = () => pick([...strs, ...nums, ...bigs, ...bools]);

  let oldTree, newTree;
  const oldPair = oldKeyStruct([["a", $.keyPrim], ["b", $.keyPrim]]);
  const newPair = $.keyStruct([["a", $.keyPrim], ["b", $.keyPrim]]);
  const oldTup = oldKeyTuple([$.keyPrim, $.keyPrim]);
  const newTup = $.keyTuple([$.keyPrim, $.keyPrim]);
  oldTree = oldKeyEnum([
    [["v", $.keyPrim]],
    [["p", oldPair], ["t", oldTup]],
    [["l", () => oldTree], ["r", () => oldTree]],
  ]);
  newTree = $.keyEnum([
    [["v", $.keyPrim]],
    [["p", newPair], ["t", newTup]],
    [["l", () => newTree], ["r", () => newTree]],
  ]);

  const genTree = (depth) => {
    const kind = depth <= 0 ? 0 : Math.floor(rand() * 3);
    if (kind === 0) return { tag: 0, v: prim() };
    if (kind === 1) return { tag: 1, p: { a: prim(), b: prim() }, t: [prim(), prim()] };
    return { tag: 2, l: genTree(depth - 1), r: genTree(depth - 1) };
  };

  const samples = Array.from({ length: 120 }, () => genTree(3));
  for (let i = 0; i < samples.length; i++) {
    for (let j = i; j < samples.length; j++) {
      const a = samples[i], b = samples[j];
      assert.equal(newTree.key(a) === newTree.key(b), oldTree.key(a) === oldTree.key(b));
    }
  }
});

async function runQuiet(tests, opts) {
  const dir = mkdtempSync(join(tmpdir(), "bls-test-"));
  const file = join(dir, "results");
  const log = console.log;
  console.log = () => {};
  try {
    await runTests(tests, {}, { file, ...opts });
    return readFileSync(file, "utf8");
  } finally {
    console.log = log;
    rmSync(dir, { recursive: true, force: true });
  }
}

test("runTests isolates spawned failures, JS rejections, flushes per test, and cleans up listeners", async () => {
  const listenersBefore = process.listenerCount("unhandledRejection");
  let seenDuringSecond = "";
  const dir = mkdtempSync(join(tmpdir(), "bls-test-"));
  const file = join(dir, "results");
  const log = console.log;
  console.log = () => {};
  try {
    await runTests([
      { index: 0, name: "spawn fail", run: async () => { $.spawn(Promise.reject(new $.Trap("index"))); } },
      { index: 1, name: "after spawn", run: async () => { seenDuringSecond = readFileSync(file, "utf8"); } },
    ], {}, { file });
    assert.equal(seenDuringSecond, "0 failed 0\n");
    assert.equal(readFileSync(file, "utf8"), "0 failed 0\n1 ok\n");
  } finally {
    console.log = log;
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(process.listenerCount("unhandledRejection"), listenersBefore);

  // Run unhandledRejection checks in a fresh process so the outer test runner listener does not interfere.
  const testingUrl = new URL("./testing.js", import.meta.url).href;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { mkdtempSync, readFileSync, rmSync } from "node:fs";
    import { tmpdir } from "node:os";
    import { join } from "node:path";
    import { runTests } from ${JSON.stringify(testingUrl)};
    const dir = mkdtempSync(join(tmpdir(), "bls-ur-"));
    const origLog = console.log; console.log = () => {};
    const f1 = join(dir, "r1"), f2 = join(dir, "r2");
    await runTests([
      { index: 0, name: "js reject unit", run: async () => { Promise.reject(new Error("js-unit")); } },
      { index: 1, name: "ok unit", run: async () => {} },
    ], {}, { file: f1 });
    let propCase = 0;
    await runTests([
      { index: 0, name: "js reject prop", types: ["i32"], names: ["x"], seed: 7, run: async () => { if (++propCase === 4) Promise.reject(new Error("js-prop")); } },
      { index: 1, name: "ok after prop", run: async () => {} },
    ], {}, { file: f2, seed: 7, cases: 10 });
    console.log = origLog;
    const res = { unit: readFileSync(f1, "utf8"), prop: readFileSync(f2, "utf8") };
    rmSync(dir, { recursive: true, force: true });
    process.stdout.write(JSON.stringify(res));
  `], { encoding: "utf8" });
  const got = JSON.parse(out);
  assert.equal(got.unit, "0 failed 0\n1 ok\n");
  assert.equal(got.prop, "0 failed 7\n1 ok\n");
});

test("runTests copies list arguments before running property cases and shrinks", async () => {
  const res = await runQuiet([
    {
      index: 0, name: "mutate list", types: [["List", "i32"]], names: ["xs"], seed: 12345,
      run: async (_s, xs) => {
        const len = xs.length;
        xs.push(999);
        if (len >= 2) throw new Error("too long");
      },
    },
  ], { seed: 12345, cases: 100 });
  assert.equal(res, "0 failed 12345\n");
});
