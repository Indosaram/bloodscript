// Runs tests for "bls test". A property is tried with random values; the same seed always makes the same values.
import { closeSync, openSync, writeSync } from "node:fs";
import { Fail, None, setTaskErrorHandler, spawnCount } from "./core.js";

function random(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
}
const RANGE = { i32: [-(2n ** 31n), 2n ** 31n - 1n], u32: [0n, 2n ** 32n - 1n], i64: [-(2n ** 63n), 2n ** 63n - 1n], u64: [0n, 2n ** 64n - 1n] };
const CHARS = ["a", "b", "Z", "0", " ", "\n", '"', "\\", "$", "é", "한", "😀"];
const FLOATS = [0, -0, 1, -1, 0.1, 1e-9, 1e300, NaN, Infinity, -Infinity];

// size grows from 0, so small values come first.
function make(type, next, size) {
  const pick = (n) => next() % n;
  if (Array.isArray(type)) {
    const [kind, inner] = type;
    if (kind === "Tuple") return inner.map((t) => make(t, next, size));
    if (kind === "Option") return pick(4) === 0 ? None : { tag: 1, _0: make(inner, next, size) };
    return Array.from({ length: pick(size + 1) }, () => make(inner, next, size));
  }
  switch (type) {
    case "bool": return pick(2) === 1;
    case "unit": return undefined;
    case "str": return Array.from({ length: pick(size + 1) }, () => CHARS[pick(CHARS.length)]).join("");
    case "f64": return pick(4) === 0 ? FLOATS[pick(FLOATS.length)] : (pick(2 * size + 1) - size) / (1 + pick(8));
  }
  const [low, high] = RANGE[type], way = pick(8);
  let n = way === 0 ? low : way === 1 ? high : way === 2 ? low + ((BigInt(next()) << 32n) | BigInt(next())) % (high - low + 1n) : BigInt(pick(2 * size + 1) - size);
  if (n < low) n = -n;
  return low === RANGE.i32[0] || type === "u32" ? Number(n) : n;
}

// Simpler values, the simplest first.
function* simpler(type, v) {
  if (Array.isArray(type)) {
    const [kind, inner] = type;
    if (kind === "Option") {
      if (v.tag === 0) return;
      yield None;
      for (const x of simpler(inner, v._0)) yield { tag: 1, _0: x };
      return;
    }
    if (kind === "List") for (let n = v.length; n > 0; n = n >> 1) for (let i = 0; i < v.length; i += n) yield v.toSpliced(i, n);
    for (let i = 0; i < v.length; i++) for (const x of simpler(kind === "Tuple" ? inner[i] : inner, v[i])) yield v.with(i, x);
    return;
  }
  if (type === "bool") { if (v) yield false; return; }
  if (type === "unit") return;
  if (type === "str") {
    const chars = Array.from(v);
    for (let n = chars.length; n > 0; n = n >> 1) for (let i = 0; i < chars.length; i += n) yield chars.toSpliced(i, n).join("");
    for (let i = 0; i < chars.length; i++) if (chars[i] !== "a") yield chars.with(i, "a").join("");
    return;
  }
  if (type === "f64") {
    if (Object.is(v, 0)) return;
    yield 0;
    if (!Number.isFinite(v)) return;
    if (v < 0) yield -v;
    if (!Number.isInteger(v)) yield Math.trunc(v);
    else for (let d = Math.trunc(v / 2); d !== 0 && v - d !== v; d = Math.trunc(d / 2)) yield v - d;
    return;
  }
  const zero = typeof v === "bigint" ? 0n : 0;
  if (v === zero) return;
  yield zero;
  if (v < zero && -v <= Number(RANGE[type][1])) yield -v;
  for (let d = BigInt(v) / 2n; d !== 0n; d /= 2n) yield typeof v === "bigint" ? v - d : Number(BigInt(v) - d);
}
const copy = (v) => (Array.isArray(v) ? v.map(copy) : v?.tag === 1 ? { tag: 1, _0: copy(v._0) } : v);
const hasList = (type) => Array.isArray(type) && (type[0] === "List" || (type[0] === "Tuple" ? type[1].some(hasList) : hasList(type[1])));

export function show(type, v) {
  if (Array.isArray(type)) {
    const [kind, inner] = type;
    if (kind === "Option") return v.tag === 0 ? "None" : "Some(" + show(inner, v._0) + ")";
    const items = v.map((x, i) => show(kind === "Tuple" ? inner[i] : inner, x)).join(", ");
    return kind === "Tuple" ? "(" + items + ")" : "[" + items + "]";
  }
  if (type === "str") return JSON.stringify(v).replaceAll("$", "\\$");
  if (type === "unit") return "()";
  return Object.is(v, -0) ? "-0.0" : String(v);
}

function explain(e) {
  if (e instanceof Fail) return "failed with " + JSON.stringify(e.value, (k, v) => (typeof v === "bigint" ? String(v) : v));
  const at = /[^\s()]*\.blsx?:\d+:\d+/.exec(e?.stack ?? "")?.[0].replace(/^.*\/modules\//, "");
  return (e?.message ?? String(e)) + (at ? "\n    at " + at : "");
}

const flush = () => new Promise((ok) => setImmediate(ok));

// tests: { index, name, types, run, seed }. seed is the one to try first. Results go to the file, one per line.
export async function runTests(tests, services, { file, seed, cases = 100 }) {
  let lost;
  const onReject = (e) => { lost ??= { e }; };
  // What a resource fails with is for the view to show, and the test reads it there.
  setTaskErrorHandler((e, ofResource) => { if (!(ofResource && e instanceof Fail)) onReject(e); });
  process.on("unhandledRejection", onReject);
  const fd = openSync(file, "w");
  // Undefined when the test passes.
  const attempt = async (t, args, needCopy, yieldAfter) => {
    const before = spawnCount;
    try {
      const r = needCopy ? t.run(services, ...args.map(copy)) : t.run(services, ...args);
      if (r && typeof r.then === "function") await r;
    } catch (e) { return { e }; }
    // Let spawned work, or rejections from imported JS at the end of a test, fail now.
    if (yieldAfter || spawnCount !== before) await flush();
    return lost;
  };
  try {
    for (const t of tests) {
      lost = undefined;
      let bad, note = "", used = 0;
      if (!t.types) bad = await attempt(t, [], false, true);
      else {
        const type = ["Tuple", t.types], needCopy = hasList(type);
        const seeds = seed !== undefined ? [seed] : [...(t.seed === undefined ? [] : [t.seed]), crypto.getRandomValues(new Uint32Array(1))[0]];
        search: for (const s of seeds) {
          const next = random(s);
          for (let i = 0; i < cases; i++) {
            let args = make(type, next, i), tried = 0;
            bad = await attempt(t, args, needCopy, false);
            if (!bad) continue;
            used = s;
            for (let found = true; found && tried < 2000; ) {
              found = false;
              for (const x of simpler(type, args)) {
                if (++tried > 2000) break;
                lost = undefined;
                const b = await attempt(t, x, needCopy, false);
                if (b) { args = x; bad = b; found = true; break; }
              }
            }
            note = "\n    with " + t.names.map((n, k) => n + " = " + show(t.types[k], args[k])).join(", ") + "\n    again: bls test --seed " + s;
            break search;
          }
          // Catch rejections from imported JS that ran without spawn before moving on.
          await flush();
          if (lost) {
            bad = lost;
            used = s;
            note = "\n    again: bls test --seed " + s;
            break;
          }
        }
        if (bad && used) await flush();
      }
      console.log((bad ? "FAIL " : "ok   ") + t.name + (bad ? "\n    " + explain(bad.e) + note : ""));
      writeSync(fd, t.index + (bad ? " failed " + used : " ok") + "\n");
    }
  } finally {
    closeSync(fd);
    process.off("unhandledRejection", onReject);
  }
}
