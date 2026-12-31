import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as $ from "./core.js";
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
