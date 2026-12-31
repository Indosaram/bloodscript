// Compare each pair in ../../fixtures/js/wasm_loops.bls, and count how often JavaScript enters the module.
import * as m from "./wasm_loops.js";
import * as made from "./wasm_loops.wasm.js";
import { Trap } from "../../runtime/index.js";

let entered = 0;
for (const io of new Set([made.auto.io, made.linear.io])) { const clear = io.clear; io.clear = function () { entered++; return clear.call(this); }; }
const count = (f) => { entered = 0; const result = f(); return { result, entered }; };
const bits = (x) => JSON.stringify(x, (_, v) => (typeof v === "number" ? (Object.is(v, -0) ? "-0" : String(v)) : v));
const range = (n) => Array.from({ length: n }, (_, i) => i);
const special = [NaN, -0, 0, Infinity, -Infinity, 1e308, 5e-324];
const real = (i) => (i % 9 < 7 ? special[i % 9] : i / 7);

const cases = {
  push: (n) => [range(n).map((i) => ({ id: i, price: real(i) })), 1.5],
  vars: (n) => [n],
  each: (n) => [range(n).map(real), 1],
  named: (n) => [range(n)],
  plain: (n) => [range(n)],
  linear: (n) => [range(n)],
  caught: (n) => [BigInt(n)],
};
for (const [name, input] of Object.entries(cases)) for (const n of [0, 1, 63, 64, 10000]) {
  const fast = count(() => m["fast_" + name](...input(n))), slow = count(() => m["slow_" + name](...input(n)));
  console.log(name, n, bits(fast.result) === bits(slow.result) ? "same" : "DIFFERENT", fast.entered, slow.entered);
}

const trap = (f, out, xs, by) => { try { f(xs, by, out); return "ended"; } catch (e) { if (!(e instanceof Trap)) throw e; return e.code + " after " + out.length + " " + out.slice(-2); } };
for (const n of [1, 63, 64, 10000]) {
  const by = range(n).map((i) => (i === n >> 1 ? 9 : i % 3));
  const [a, b] = [m.fast_trap, m.slow_trap].map((f) => trap(f, [7], [10, 20, 30], by));
  console.log("trap", n, a === b ? "same" : "DIFFERENT " + b, a);
}
// A list that is read and pushed to at once grows while the loop runs, so it stays in JavaScript until the trap.
const xs = range(100).map((i) => (i === 99 ? 1000 : i));
console.log("shared", trap(m.fast_trap, xs, xs, xs));
console.log("inner", bits(count(() => m.inner(1000))));
