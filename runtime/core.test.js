import { test } from "node:test";
import assert from "node:assert/strict";
import * as $ from "./core.js";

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
