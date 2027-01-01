// Runs tests for "bls test". A property is tried with random values; the same seed always makes the same values.
import { closeSync, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Fail, None, setTaskErrorHandler, spawnCount } from "./core.js";
import { BsMap, BsSet } from "./collections.js";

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
  const pick = (n) => (n <= 1 ? 0 : next() % n);
  if (Array.isArray(type)) {
    const [kind, a, b, c] = type;
    if (kind === "Tuple") return a.map((t) => make(t, next, size));
    if (kind === "Option") return pick(4) === 0 ? None : { tag: 1, _0: make(a, next, size) };
    if (kind === "Result") return pick(2) === 0 ? { tag: 0, _0: make(a, next, size) } : { tag: 1, _0: make(b, next, size) };
    if (kind === "Struct") {
      // ["Struct", name, [[fieldName, fieldType], ...]]
      const fields = Array.isArray(b) ? b : a;
      const obj = {};
      const sub = Math.max(0, size >> 1);
      for (const [k, ft] of fields) obj[k] = make(ft, next, sub);
      return obj;
    }
    if (kind === "Enum") {
      // ["Enum", name, [[vName, tagIdx, [[fieldName, fieldType], ...]], ...]]
      const variants = Array.isArray(b) ? b : a;
      let chosen = variants[0];
      if (size === 0) {
        const unit = variants.find((v) => !v[2] || v[2].length === 0);
        if (unit) chosen = unit;
      } else {
        chosen = variants[pick(variants.length)];
      }
      const [, tag, fields] = chosen;
      const obj = { tag };
      const sub = Math.max(0, size >> 1);
      for (const [k, ft] of (fields ?? [])) obj[k] = make(ft, next, sub);
      return obj;
    }
    if (kind === "Map") {
      // ["Map", keyType, valType, keyDict]
      const m = new BsMap();
      const len = pick(Math.min(size, 6) + 1);
      const sub = Math.max(0, size >> 1);
      for (let i = 0; i < len; i++) {
        const k = make(a, next, sub);
        const v = make(b, next, sub);
        const ks = c && typeof c.key === "function" ? c.key(k) : String(k);
        m.entries.set(ks, [k, v]);
      }
      return m;
    }
    if (kind === "Set") {
      // ["Set", elemType, keyDict]
      const s = new BsSet();
      const len = pick(Math.min(size, 6) + 1);
      const sub = Math.max(0, size >> 1);
      for (let i = 0; i < len; i++) {
        const x = make(a, next, sub);
        const ks = b && typeof b.key === "function" ? b.key(x) : String(x);
        s.entries.set(ks, x);
      }
      return s;
    }
    return Array.from({ length: pick(size + 1) }, () => make(a, next, size));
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
    const [kind, a, b, c] = type;
    if (kind === "Option") {
      if (v.tag === 0) return;
      yield None;
      for (const x of simpler(a, v._0)) yield { tag: 1, _0: x };
      return;
    }
    if (kind === "Result") {
      const inner = v.tag === 0 ? a : b;
      for (const x of simpler(inner, v._0)) yield { tag: v.tag, _0: x };
      return;
    }
    if (kind === "Struct") {
      const fields = Array.isArray(b) ? b : a;
      for (const [k, ft] of fields) {
        for (const x of simpler(ft, v[k])) yield { ...v, [k]: x };
      }
      return;
    }
    if (kind === "Enum") {
      const variants = Array.isArray(b) ? b : a;
      const cur = variants.find((vt) => vt[1] === v.tag);
      for (const vt of variants) {
        if (vt[1] !== v.tag && (!vt[2] || vt[2].length === 0)) yield { tag: vt[1] };
      }
      if (cur && cur[2]) {
        for (const [k, ft] of cur[2]) {
          for (const x of simpler(ft, v[k])) yield { ...v, [k]: x };
        }
      }
      return;
    }
    if (kind === "Map") {
      const pairs = [...v.entries.entries()];
      for (let i = 0; i < pairs.length; i++) {
        const m = new BsMap();
        for (let j = 0; j < pairs.length; j++) if (j !== i) m.entries.set(pairs[j][0], pairs[j][1]);
        yield m;
      }
      for (let i = 0; i < pairs.length; i++) {
        const [ks, [origK, origV]] = pairs[i];
        for (const sv of simpler(b, origV)) {
          const m = new BsMap();
          for (let j = 0; j < pairs.length; j++) m.entries.set(pairs[j][0], j === i ? [origK, sv] : pairs[j][1]);
          yield m;
        }
        for (const sk of simpler(a, origK)) {
          const nks = c && typeof c.key === "function" ? c.key(sk) : String(sk);
          if (nks === ks) continue;
          const m = new BsMap();
          for (let j = 0; j < pairs.length; j++) if (j !== i) m.entries.set(pairs[j][0], pairs[j][1]);
          m.entries.set(nks, [sk, origV]);
          yield m;
        }
      }
      return;
    }
    if (kind === "Set") {
      const items = [...v.entries.entries()];
      for (let i = 0; i < items.length; i++) {
        const s = new BsSet();
        for (let j = 0; j < items.length; j++) if (j !== i) s.entries.set(items[j][0], items[j][1]);
        yield s;
      }
      for (let i = 0; i < items.length; i++) {
        const [ks, origX] = items[i];
        for (const sx of simpler(a, origX)) {
          const nks = b && typeof b.key === "function" ? b.key(sx) : String(sx);
          if (nks === ks) continue;
          const s = new BsSet();
          for (let j = 0; j < items.length; j++) if (j !== i) s.entries.set(items[j][0], items[j][1]);
          s.entries.set(nks, sx);
          yield s;
        }
      }
      return;
    }
    if (kind === "List") for (let n = v.length; n > 0; n = n >> 1) for (let i = 0; i < v.length; i += n) yield v.toSpliced(i, n);
    for (let i = 0; i < v.length; i++) for (const x of simpler(kind === "Tuple" ? a[i] : a, v[i])) yield v.with(i, x);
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
  const isBig = typeof v === "bigint";
  const bv = BigInt(v);
  if (bv === 0n) return;
  yield isBig ? 0n : 0;
  if (bv < 0n && -bv <= RANGE[type][1]) yield isBig ? -bv : Number(-bv);
  for (let d = bv / 2n; d !== 0n; d /= 2n) yield isBig ? bv - d : Number(bv - d);
}

function copy(v) {
  if (Array.isArray(v)) return v.map(copy);
  if (v instanceof BsMap) {
    const m = new BsMap();
    for (const [k, [origK, origV]] of v.entries) m.entries.set(k, [copy(origK), copy(origV)]);
    return m;
  }
  if (v instanceof BsSet) {
    const s = new BsSet();
    for (const [k, origX] of v.entries) s.entries.set(k, copy(origX));
    return s;
  }
  if (v && typeof v === "object") {
    const out = {};
    for (const k of Object.keys(v)) out[k] = copy(v[k]);
    return out;
  }
  return v;
}

const hasMutable = (type) => {
  if (!Array.isArray(type)) return false;
  const [kind, a, b] = type;
  if (kind === "List" || kind === "Map" || kind === "Set") return true;
  if (kind === "Tuple") return a.some(hasMutable);
  if (kind === "Option") return hasMutable(a);
  if (kind === "Result") return hasMutable(a) || hasMutable(b);
  if (kind === "Struct") return (Array.isArray(b) ? b : a).some(([, ft]) => hasMutable(ft));
  if (kind === "Enum") return (Array.isArray(b) ? b : a).some((v) => (v[2] ?? []).some(([, ft]) => hasMutable(ft)));
  return false;
};

export function show(type, v) {
  if (Array.isArray(type)) {
    const [kind, a, b] = type;
    if (kind === "Option") return v.tag === 0 ? "None" : "Some(" + show(a, v._0) + ")";
    if (kind === "Result") return (v.tag === 0 ? "Ok(" + show(a, v._0) : "Err(" + show(b, v._0)) + ")";
    if (kind === "Struct") {
      const name = Array.isArray(b) ? a : "";
      const fields = Array.isArray(b) ? b : a;
      const body = fields.map(([k, ft]) => k + ": " + show(ft, v[k])).join(", ");
      return (name ? name + " " : "") + "{ " + body + " }";
    }
    if (kind === "Enum") {
      const variants = Array.isArray(b) ? b : a;
      const cur = variants.find((vt) => vt[1] === v.tag);
      if (!cur) return "Enum#" + v.tag;
      const [vn, , fields] = cur;
      if (!fields || fields.length === 0) return vn;
      if (fields.every(([k]) => k.startsWith("_"))) return vn + "(" + fields.map(([k, ft]) => show(ft, v[k])).join(", ") + ")";
      return vn + " { " + fields.map(([k, ft]) => k + ": " + show(ft, v[k])).join(", ") + " }";
    }
    if (kind === "Map") {
      const items = [...v.entries.values()].map(([k, val]) => show(a, k) + " => " + show(b, val)).join(", ");
      return "Map { " + items + " }";
    }
    if (kind === "Set") {
      const items = [...v.entries.values()].map((x) => show(a, x)).join(", ");
      return "Set { " + items + " }";
    }
    const items = v.map((x, i) => show(kind === "Tuple" ? a[i] : a, x)).join(", ");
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

// Each test gets an isolated working directory; `bls test` removes it when the test ends.
// Relative Fs paths, relative Sqlite.open paths, Env.cwd, and Fs.temp_dir live under it,
// so tests cannot leave files in the project or share state through /tmp.
const TEST_DIR_BASE = () => mkdtempSync(join(tmpdir(), "bls-test-"));

// tests: { index, name, types, run, seed }. seed is the one to try first. Results go to the file, one per line.
export async function runTests(tests, services, { file, seed, cases = 100, filter, timeoutMs = 0, format = "text" } = {}) {
  let lost;
  const onReject = (e) => { lost ??= { e }; };
  // What a resource fails with is for the view to show, and the test reads it there.
  setTaskErrorHandler((e, ofResource) => { if (!(ofResource && e instanceof Fail)) onReject(e); });
  process.on("unhandledRejection", onReject);
  const fd = file ? openSync(file, "w") : null;
  const report = [];
  // The services given to one test run: an isolated copy when the host can make one.
  const isolate = typeof services?.__forTest === "function" ? services.__forTest : null;
  const attempt = async (t, args, needCopy, yieldAfter) => {
    const before = spawnCount;
    let timer;
    let testDir = null;
    let svc = services;
    if (isolate) {
      testDir = TEST_DIR_BASE();
      svc = isolate(testDir);
    }
    try {
      const r = needCopy ? t.run(svc, ...args.map(copy)) : t.run(svc, ...args);
      if (r && typeof r.then === "function") {
        if (timeoutMs > 0) {
          await Promise.race([
            r,
            new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`test timed out after ${timeoutMs}ms`)), timeoutMs); }),
          ]);
        } else {
          await r;
        }
      }
    } catch (e) { return { e }; } finally {
      if (timer) clearTimeout(timer);
      if (testDir) {
        // Close any Sqlite the test opened so its worker process exits before we remove the directory.
        if (typeof svc?.std$Sqlite?.close === "function") {
          try { await svc.std$Sqlite.close(); } catch {}
        }
        try { rmSync(testDir, { recursive: true, force: true }); } catch {}
      }
    }
    // Let spawned work, or rejections from imported JS at the end of a test, fail now.
    if (yieldAfter || spawnCount !== before) await flush();
    return lost;
  };
  try {
    for (const t of tests) {
      if (filter && !t.name.includes(filter)) continue;
      lost = undefined;
      const started = performance.now();
      let bad, note = "", used = 0;
      if (!t.types) bad = await attempt(t, [], false, true);
      else {
        const type = ["Tuple", t.types], needCopy = hasMutable(type);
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
      const durationMs = Math.round((performance.now() - started) * 100) / 100;
      report.push({ index: t.index, name: t.name, ok: !bad, durationMs, error: bad ? explain(bad.e) + note : null, seed: used });
      if (format === "text") {
        console.log((bad ? "FAIL " : "ok   ") + t.name + (bad ? "\n    " + explain(bad.e) + note : ""));
      }
      if (fd !== null) writeSync(fd, t.index + (bad ? " failed " + used : " ok") + "\n");
    }
    if (format === "json") {
      console.log(JSON.stringify({ passed: report.filter((r) => r.ok).length, failed: report.filter((r) => !r.ok).length, tests: report }));
    } else if (format === "junit") {
      const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
      const fails = report.filter((r) => !r.ok).length;
      const body = report.map((r) => r.ok
        ? `  <testcase name="${esc(r.name)}" time="${(r.durationMs / 1000).toFixed(4)}"/>`
        : `  <testcase name="${esc(r.name)}" time="${(r.durationMs / 1000).toFixed(4)}"><failure message="${esc(r.error ?? "failed")}"/></testcase>`
      ).join("\n");
      console.log(`<?xml version="1.0" encoding="UTF-8"?>\n<testsuite tests="${report.length}" failures="${fails}">\n${body}\n</testsuite>`);
    }
  } finally {
    if (fd !== null) closeSync(fd);
    process.off("unhandledRejection", onReject);
  }
}
