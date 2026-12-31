import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as $ from "./core.js";
import * as gc from "./wasm_gc.js";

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
  ]) assert.deepStrictEqual(code(f), want, f.toString());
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
