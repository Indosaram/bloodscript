// Values, arithmetic, dictionaries, and built-in methods. docs/js-abi.md is the contract.

export class Trap extends Error {
  constructor(code, detail) {
    super(detail === undefined ? code : code + ": " + detail);
    this.name = "Trap";
    this.code = code;
  }
}
export function trap(code, detail) { throw new Trap(code, detail); }

// Expected failures are ordinary results, so they carry no stack.
export class Fail { constructor(value) { this.value = value; } }
export function failValue(e) {
  if (e instanceof Fail) return e.value;
  throw e;
}

export const noCtx = /*#__PURE__*/ Object.freeze({});
export const None = /*#__PURE__*/ Object.freeze({ tag: 0 });
const some = (x) => ({ tag: 1, _0: x });

const int32 = (r) => (r === (r | 0) ? r | 0 : trap("overflow"));
const uint32 = (r) => (r === r >>> 0 ? r >>> 0 : trap("overflow"));
const int64 = (r) => (r === BigInt.asIntN(64, r) ? r : trap("overflow"));
const uint64 = (r) => (r === BigInt.asUintN(64, r) ? r : trap("overflow"));

export const addI32 = (a, b) => int32(a + b);
export const subI32 = (a, b) => int32(a - b);
export const mulI32 = (a, b) => int32(a * b);
export const divI32 = (a, b) => (b === 0 ? trap("divide_by_zero") : int32(Math.trunc(a / b)));
export const remI32 = (a, b) => (b === 0 ? trap("divide_by_zero") : b === -1 && a === -2147483648 ? trap("overflow") : a % b | 0);
export const negI32 = (a) => int32(-a);
export const shlI32 = (a, b) => a << b;
export const shrI32 = (a, b) => a >> b;
export const andI32 = (a, b) => a & b;
export const orI32 = (a, b) => a | b;
export const xorI32 = (a, b) => a ^ b;

export const addU32 = (a, b) => uint32(a + b);
export const subU32 = (a, b) => uint32(a - b);
export const mulU32 = (a, b) => uint32(a * b);
export const divU32 = (a, b) => (b === 0 ? trap("divide_by_zero") : (a / b) >>> 0);
export const remU32 = (a, b) => (b === 0 ? trap("divide_by_zero") : a % b);
export const shlU32 = (a, b) => (a << b) >>> 0;
export const shrU32 = (a, b) => a >>> b;
export const andU32 = (a, b) => (a & b) >>> 0;
export const orU32 = (a, b) => (a | b) >>> 0;
export const xorU32 = (a, b) => (a ^ b) >>> 0;

export const addI64 = (a, b) => int64(a + b);
export const subI64 = (a, b) => int64(a - b);
export const mulI64 = (a, b) => int64(a * b);
export const divI64 = (a, b) => (b === 0n ? trap("divide_by_zero") : int64(a / b));
export const remI64 = (a, b) => (b === 0n ? trap("divide_by_zero") : b === -1n && a === -9223372036854775808n ? trap("overflow") : a % b);
export const negI64 = (a) => int64(-a);
export const shlI64 = (a, b) => BigInt.asIntN(64, a << (b & 63n));
export const shrI64 = (a, b) => a >> (b & 63n);
export const andI64 = (a, b) => a & b;
export const orI64 = (a, b) => a | b;
export const xorI64 = (a, b) => a ^ b;

export const addU64 = (a, b) => uint64(a + b);
export const subU64 = (a, b) => uint64(a - b);
export const mulU64 = (a, b) => uint64(a * b);
export const divU64 = (a, b) => (b === 0n ? trap("divide_by_zero") : a / b);
export const remU64 = (a, b) => (b === 0n ? trap("divide_by_zero") : a % b);
export const shlU64 = (a, b) => BigInt.asUintN(64, a << (b & 63n));
export const shrU64 = (a, b) => a >> (b & 63n);
export const andU64 = andI64;
export const orU64 = orI64;
export const xorU64 = xorI64;

export const i32_to_u32 = uint32, i32_to_i64 = BigInt, i32_to_u64 = (x) => uint64(BigInt(x)), i32_to_f64 = (x) => x;
export const u32_to_i32 = int32, u32_to_i64 = BigInt, u32_to_u64 = BigInt, u32_to_f64 = (x) => x;
export const i64_to_i32 = (x) => int32(Number(x)), i64_to_u32 = (x) => uint32(Number(x)), i64_to_u64 = uint64, i64_to_f64 = Number;
export const u64_to_i32 = i64_to_i32, u64_to_u32 = i64_to_u32, u64_to_i64 = int64, u64_to_f64 = Number;
export const i32_wrapping_add = (a, b) => (a + b) | 0, i32_wrapping_sub = (a, b) => (a - b) | 0, i32_wrapping_mul = Math.imul;
export const u32_wrapping_add = (a, b) => (a + b) >>> 0, u32_wrapping_sub = (a, b) => (a - b) >>> 0, u32_wrapping_mul = (a, b) => Math.imul(a, b) >>> 0;
export const i64_wrapping_add = (a, b) => BigInt.asIntN(64, a + b), i64_wrapping_sub = (a, b) => BigInt.asIntN(64, a - b), i64_wrapping_mul = (a, b) => BigInt.asIntN(64, a * b);
export const u64_wrapping_add = (a, b) => BigInt.asUintN(64, a + b), u64_wrapping_sub = (a, b) => BigInt.asUintN(64, a - b), u64_wrapping_mul = (a, b) => BigInt.asUintN(64, a * b);

// Adding 0 turns -0 into 0. NaN fails both comparisons.
const f64Whole = (x, min, max) => ((x = Math.trunc(x) + 0) >= min && x <= max ? x : trap("convert"));
export const f64_to_i32 = (x) => f64Whole(x, -2147483648, 2147483647);
export const f64_to_u32 = (x) => f64Whole(x, 0, 4294967295);
export const f64_to_i64 = (x) => (x >= -9223372036854775808 && x < 9223372036854775808 ? BigInt(Math.trunc(x)) : trap("convert"));
export const f64_to_u64 = (x) => (x > -1 && x < 18446744073709551616 ? BigInt(Math.trunc(x)) : trap("convert"));
export const f64_abs = Math.abs, f64_sqrt = Math.sqrt, f64_floor = Math.floor, f64_ceil = Math.ceil, f64_is_nan = Number.isNaN;
export const f64_trunc = Math.trunc, f64_min = Math.min, f64_max = Math.max, f64_is_finite = Number.isFinite;
export const f64_pow = Math.pow, f64_exp = Math.exp, f64_ln = Math.log, f64_round = Math.round;

// A cut at i would leave half of a pair on each side.
const cutsPair = (s, i) => i > 0 && i < s.length && (s.charCodeAt(i) & 0xfc00) === 0xdc00 && (s.charCodeAt(i - 1) & 0xfc00) === 0xd800;
export const str_len = (s) => s.length;
export function str_slice(s, start, end) {
  if (start < 0 || end < start || end > s.length) trap("index");
  if (cutsPair(s, start) || cutsPair(s, end)) trap("surrogate");
  return s.slice(start, end);
}
export const str_code_unit = (s, i) => (i >= 0 && i < s.length ? s.charCodeAt(i) : trap("index"));
export const str_contains = (s, p) => s.includes(p);
export const str_starts_with = (s, p) => s.startsWith(p);
export const str_ends_with = (s, p) => s.endsWith(p);
export function str_index_of(s, p) { const i = s.indexOf(p); return i < 0 ? None : some(i); }
export const str_split = (s, p) => (p === "" ? Array.from(s) : s.split(p));
export const str_trim = (s) => s.trim();
export const str_join = (s, parts) => parts.join(s);
export const str_to_lower = (s) => s.toLowerCase();
export const str_to_upper = (s) => s.toUpperCase();
export const str_encode_url = (s) => encodeURIComponent(s);
export function str_decode_url(s) {
  try { return some(decodeURIComponent(s)); } catch { return None; }
}
// An empty `from` matches around every character, and never inside a surrogate pair.
export const str_replace = (s, from, to) => (from === "" ? to + Array.from(s, (c) => c + to).join("") : s.replaceAll(from, () => to));
export function str_parse_i32(s) {
  if (!/^-?[0-9]+$/.test(s)) return None;
  const n = Number(s) + 0;
  return n === (n | 0) ? some(n) : None;
}
export const str_parse_f64 = (s) => (/^-?[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?$/.test(s) ? some(Number(s)) : None);
export const str_is_empty = (s) => s.length === 0;
export const str_trim_start = (s) => s.trimStart();
export const str_trim_end = (s) => s.trimEnd();
export const str_last_index_of = (s, p) => { const i = s.lastIndexOf(p); return i < 0 ? None : some(i); };
export const str_split_once = (s, p) => { const i = s.indexOf(p); return i < 0 ? None : some([s.slice(0, i), s.slice(i + p.length)]); };
const UINT_RE = /^[0-9]+$/, INT_RE = /^-?[0-9]+$/;
export const str_parse_u32 = (s) => { if (!UINT_RE.test(s)) return None; const n = Number(s); return n <= 4294967295 ? some(n) : None; };
export const str_parse_i64 = (s) => { if (!INT_RE.test(s)) return None; const n = BigInt(s); return n >= -9223372036854775808n && n <= 9223372036854775807n ? some(n) : None; };
export const str_parse_u64 = (s) => { if (!UINT_RE.test(s)) return None; const n = BigInt(s); return n <= 18446744073709551615n ? some(n) : None; };

// Dictionaries. A field's dictionary may be a function returning it, because recursive types refer to themselves.
const now = (d) => (typeof d === "function" ? d() : d);
export const eqPrim = { eq: (a, b) => a === b };
export const eqUnit = { eq: () => true };
export const ordNum = { cmp: (a, b) => (a < b ? -1 : a > b ? 1 : 0) };
export const ordStr = ordNum;
export const keyPrim = { key: (a) => a };
export const keyUnit = { key: () => 0 };

const shower = (show, nested = show) => ({ show, nested });
export const showWith = (d) => ({ ...d, nested: d.show });
// A value of trait type carries its own dictionary.
export const Show$dyn = { show: (x) => x.dict.show(x.value), nested: (x) => x.dict.nested(x.value) };
export const Key$dyn = {
  $w: (out, x) => writeKey(out, x.dict, x.value),
  key: (x) => x.dict.key(x.value),
};
export const showInt = /*#__PURE__*/ shower(String);
export const showBool = /*#__PURE__*/ shower(String);
export const showUnit = /*#__PURE__*/ shower(() => "()");
export const showF64 = /*#__PURE__*/ shower((x) => {
  if (Object.is(x, -0)) return "-0.0";
  const s = String(x);
  return Number.isInteger(x) && !s.includes("e") ? s + ".0" : s;
});
export const showStr = /*#__PURE__*/ shower((s) => s, (s) => JSON.stringify(s));

const eqAll = (fields, a, b) => {
  for (const [name, d] of fields) if (!now(d).eq(a[name], b[name])) return false;
  return true;
};
// A trailing $ only avoids a clash in JavaScript; it is not part of the name.
const label = (name) => (name.endsWith("$") ? name.slice(0, -1) : name);
const showFields = (fields, a) => fields.map(([name, d]) => label(name) + ": " + now(d).nested(a[name])).join(", ");
const showRecord = (name, fields, a) => (fields.length ? name + " { " + showFields(fields, a) + " }" : name + " {}");
// Length-prefix strings and tag primitives so nested keys never re-escape and stay prefix-free.
const keyPart = (k) => {
  const t = typeof k;
  if (t === "string") return "s" + k.length + ":" + k;
  if (t === "number") return "n" + (k === 0 ? 0 : k) + ",";
  if (t === "boolean") return k ? "T" : "F";
  if (t === "bigint") return "b" + k + ",";
  return "u";
};
const writeKey = (out, d, v) => {
  const dd = now(d);
  if (dd.$w) dd.$w(out, v);
  else out.push(keyPart(dd.key(v)));
};
const keyWriter = (fields) => (out, a) => {
  out.push("[");
  for (let i = 0; i < fields.length; i++) writeKey(out, fields[i][1], a[fields[i][0]]);
  out.push("]");
};
const keyFromWriter = (w) => ({ $w: w, key: (a) => { const out = []; w(out, a); return out.join(""); } });
const indexed = (ds) => ds.map((d, i) => [i, d]);

export const eqStruct = (fields) => ({ eq: (a, b) => a === b && fields.length === 0 || eqAll(fields, a, b) });
export const showStruct = (name, fields) => shower((a) => showRecord(name, fields, a));
export const keyStruct = (fields) => {
  if (fields.length === 1 && fields[0][1] === keyPrim) {
    const f0 = fields[0][0];
    const key = (a) => "[" + keyPart(a[f0]) + "]";
    return { $w: (out, a) => { out.push(key(a)); }, key };
  }
  if (fields.length === 2 && fields[0][1] === keyPrim && fields[1][1] === keyPrim) {
    const f0 = fields[0][0], f1 = fields[1][0];
    const key = (a) => "[" + keyPart(a[f0]) + keyPart(a[f1]) + "]";
    return { $w: (out, a) => { out.push(key(a)); }, key };
  }
  return keyFromWriter(keyWriter(fields));
};
export const eqTuple = (ds) => eqStruct(indexed(ds));
export const showTuple = (ds) => shower((a) => "(" + ds.map((d, i) => now(d).nested(a[i])).join(", ") + ")");
export const keyTuple = (ds) => keyStruct(indexed(ds));
export const eqEnum = (variants) => ({ eq: (a, b) => a.tag === b.tag && eqAll(variants[a.tag], a, b) });
export const showEnum = (variants) => shower((a) => {
  const [name, isTuple, fields] = variants[a.tag];
  if (!fields.length) return name;
  return isTuple ? name + "(" + fields.map(([f, d]) => now(d).nested(a[f])).join(", ") + ")" : showRecord(name, fields, a);
});
export const keyEnum = (variants) => {
  const writers = variants.map(keyWriter);
  return keyFromWriter((out, a) => { out.push("e" + a.tag); writers[a.tag](out, a); });
};
export const eqList = (d) => ({
  eq(a, b) {
    if (a.length !== b.length) return false;
    const e = now(d);
    for (let i = 0; i < a.length; i++) if (!e.eq(a[i], b[i])) return false;
    return true;
  },
});
export const showList = (d) => shower((a) => "[" + a.map((x) => now(d).nested(x)).join(", ") + "]");

export const Option_is_some = (o) => o.tag === 1;
export const Option_is_none = (o) => o.tag === 0;
export const Option_map = (c, o, f) => (o.tag === 1 ? some(f(c, o._0)) : None);
export const Option_and_then = (c, o, f) => (o.tag === 1 ? f(c, o._0) : None);
export const Option_ok_or = (o, e) => (o.tag === 1 ? { tag: 0, _0: o._0 } : { tag: 1, _0: e });
export const Result_is_ok = (r) => r.tag === 0;
export const Result_is_err = (r) => r.tag === 1;
export const Result_ok = (r) => (r.tag === 0 ? some(r._0) : None);
export const Result_err = (r) => (r.tag === 1 ? some(r._0) : None);
export const Result_map = (c, r, f) => (r.tag === 0 ? { tag: 0, _0: f(c, r._0) } : r);
export const Result_and_then = (c, r, f) => (r.tag === 0 ? f(c, r._0) : r);
export const Result_map_err = (c, r, f) => (r.tag === 1 ? { tag: 1, _0: f(c, r._0) } : r);

const at = (xs, i) => (i >= 0 && i < xs.length ? i : trap("index"));
export const List_new = () => [];
export const List_len = (xs) => xs.length;
export const List_is_empty = (xs) => xs.length === 0;
export const List_get = (xs, i) => (i >= 0 && i < xs.length ? some(xs[i]) : None);
export const List_push = (xs, x) => { xs.push(x); };
export const List_pop = (xs) => (xs.length ? some(xs.pop()) : None);
export const List_insert = (xs, i, x) => { if (i !== xs.length) at(xs, i); xs.splice(i, 0, x); };
export const List_remove = (xs, i) => xs.splice(at(xs, i), 1)[0];
export const List_clear = (xs) => { xs.length = 0; };
export const List_copy = (xs) => xs.slice();
export const List_slice = (xs, start, end) => (start < 0 || end < start || end > xs.length ? trap("index") : xs.slice(start, end));
export const List_concat = (xs, ys) => xs.concat(ys);
export const List_reverse = (xs) => xs.slice().reverse();
export const List_map = (c, xs, f) => xs.map((x) => f(c, x));
export const List_filter = (c, xs, f) => xs.filter((x) => f(c, x));
export const List_find = (c, xs, f) => { for (const x of xs) if (f(c, x)) return some(x); return None; };
export const List_any = (c, xs, f) => xs.some((x) => f(c, x));
export const List_all = (c, xs, f) => xs.every((x) => f(c, x));
export const List_fold = (c, xs, start, f) => { for (const x of xs) start = f(c, start, x); return start; };
export const List_sort_by = (c, xs, f) => xs.slice().sort((a, b) => f(c, a, b));
export const List_flat_map = (c, xs, f) => {
  const out = [];
  for (let i = 0; i < xs.length; i++) {
    const ys = f(c, xs[i]);
    for (let j = 0; j < ys.length; j++) out.push(ys[j]);
  }
  return out;
};
export const List_contains = (dEq, xs, v) => {
  for (let i = 0; i < xs.length; i++) if (dEq.eq(xs[i], v)) return true;
  return false;
};
export const List_index_of = (dEq, xs, v) => {
  for (let i = 0; i < xs.length; i++) if (dEq.eq(xs[i], v)) return some(i);
  return None;
};

export const print = (text) => { console.log(text); };
export const panic = (message) => trap("panic", message);
export const assert = (condition) => { if (!condition) trap("assert"); };
export function assert_eq(dEq, dShow, actual, expected) {
  if (!dEq.eq(actual, expected)) trap("assert", dShow.nested(actual) + " is not " + dShow.nested(expected));
}

export let onTaskError = (error) => { console.error("a spawned task failed:", error instanceof Fail ? error.value : error); };
export const setTaskErrorHandler = (f) => { onTaskError = f; };
export let spawnCount = 0;
export const spawn = (promise, ctx) => {
  spawnCount++;
  const tracked = promise.catch((error) => onTaskError(error));
  ctx?.waitUntil?.(tracked);
};
