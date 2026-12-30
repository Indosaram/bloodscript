// Times the programs that final.mjs built: node time.mjs DIR SAMPLES, or the same with bun. Prints JSON, in milliseconds.
import { pathToFileURL } from "node:url";
const [dir, samples] = [process.argv[2], Number(process.argv[3])];
const load = (name) => import(pathToFileURL(dir + "/" + name));
const range = (n, f) => Array.from({ length: n }, (_, i) => f(i));
let seed = 1;
const random = (n) => (seed = (seed * 48271) % 2147483647) % n;

const orders = range(5000, (i) => ({ id: i, customer: random(400), price: random(100000) / 100, amount: 1 + random(9) }));
const text = range(20000, () => "word" + random(700)).join(" "), letters = (n) => range(n, () => "abcd"[random(4)]).join("");
const numbers = range(10000, (i) => i / 3), system = Float64Array.from(range(400 * 5, (i) => (i % 5 === 4 ? 1 + random(9) : i % 5 > 1 ? 0 : random(1000) / 10)));
const long = [letters(1500), letters(1500)], ints = range(50000, () => random(1000000));
const kernels = {
  records: () => [orders], sieve: () => [1000000], words: () => [text], bodies: () => [system.slice(), 5], distance: () => long, search: () => [ints],
};
// Name, arguments, and calls in one sample.
const border = { none: [() => [1], 100000], pass_numbers: [() => [numbers], 20], pass_array: [() => [Float64Array.from(numbers)], 200], pass_orders: [() => [orders], 10], pass_text: [() => [text], 50] };
const plain = (x) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? v + "n" : v));

const median = (xs) => xs.sort((a, b) => a - b)[(xs.length - 1) >> 1];
// Each round measures every version once, starting with another one, so that all of them see the same machine.
function compare(versions, args, calls) {
  const names = Object.keys(versions), times = Object.fromEntries(names.map((n) => [n, []])), results = {};
  for (let round = -Math.min(8, samples); round < samples; round++) for (let k = 0; k < names.length; k++) {
    const name = names[(k + round + 9) % names.length], f = versions[name], given = range(calls, args);
    let result;
    const start = performance.now();
    for (let i = 0; i < calls; i++) result = f(...given[i]);
    const took = performance.now() - start;
    if (round >= 0) times[name].push(took / calls);
    results[name] = plain(result);
  }
  if (new Set(Object.values(results)).size !== 1) throw new Error("the versions disagree: " + plain(results).slice(0, 300));
  return Object.fromEntries(names.map((n) => [n, median(times[n])]));
}
const [js, gc, linear, loops] = [await load("js.js"), await load("gc.js"), await load("linear.js"), await load("loops.js")];
const versions = (name) => ({ js: js[name], gc: gc[name], linear: linear[name] });
const out = { engine: process.versions.bun ? "bun " + process.versions.bun : "node " + process.versions.node, kernels: {}, border: {}, loops: {} };
for (const [name, args] of Object.entries(kernels)) out.kernels[name] = compare(versions(name), args, 1);
for (const [name, [args, calls]] of Object.entries(border)) out.border[name] = compare(versions(name), args, calls);
for (const n of [64, 1000, 10000]) for (const name of ["numbers", "sum"]) {
  out.loops[name + " " + n] = compare({ moved: loops[name + "_moved"], left: loops[name + "_left"] }, () => [numbers.slice(0, n)], Math.ceil(20000 / n));
}
console.log(JSON.stringify(out));
