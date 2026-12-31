// Checked calls to JavaScript. A converter has in(value, where), which checks and copies what comes from JavaScript,
// and out(value, services), which makes the form JavaScript sees.
import { BsMap, BsSet } from "./collections.js";
import { Fail, None, Trap } from "./core.js";

export class BoundaryError extends Trap {
  constructor(where, expected, value) {
    const got = value === null ? "null" : Array.isArray(value) ? "an array" : typeof value === "number" ? "number " + value : typeof value;
    super("boundary", where + ": expected " + expected + ", got " + got);
    this.where = where;
    this.expected = expected;
    this.got = got;
  }
}
export function __bls_marshal_in(type, value, where) { return type.in(value, where); }

const same = (v) => v;
const prim = (expected, take) => ({
  in(v, where) {
    const x = take(v);
    if (x === undefined) throw new BoundaryError(where, expected, v);
    return x;
  },
  out: same,
  expected,
  take,
});
export const jsRaw = { in: same, out: same };
export const jsUnit = { in: () => undefined, out: same };
export const jsBool = /*#__PURE__*/ prim("bool", (v) => (typeof v === "boolean" ? v : undefined));
// Adding 0 turns -0 into 0.
export const jsI32 = /*#__PURE__*/ prim("i32", (v) => (typeof v === "number" && v === (v | 0) ? v + 0 : undefined));
export const jsU32 = /*#__PURE__*/ prim("u32", (v) => (typeof v === "number" && v === v >>> 0 ? v + 0 : undefined));
export const jsI64 = /*#__PURE__*/ prim("i64", (v) => (typeof v === "bigint" && v === BigInt.asIntN(64, v) ? v : undefined));
export const jsU64 = /*#__PURE__*/ prim("u64", (v) => (typeof v === "bigint" && v === BigInt.asUintN(64, v) ? v : undefined));
export const jsF64 = /*#__PURE__*/ prim("f64", (v) => (typeof v === "number" ? v : undefined));
export const jsStr = /*#__PURE__*/ prim("str", (v) => (typeof v === "string" ? v.toWellFormed() : undefined));
export const jsObject = /*#__PURE__*/ prim("an object", (v) => (v !== null && (typeof v === "object" || typeof v === "function") ? v : undefined));
export const jsEvent = /*#__PURE__*/ prim("Event", (v) => (v !== null && typeof v === "object" && typeof v.type === "string" ? v : undefined));
export const jsDomNode = /*#__PURE__*/ prim("DomNode", (v) => (v !== null && typeof v === "object" && typeof v.nodeType === "number" ? v : undefined));
export const jsInstance = (className) => ({
  in(v, where) {
    const Ctor = globalThis[className];
    if (typeof Ctor === "function") {
      if (v instanceof Ctor) return v;
      throw new BoundaryError(where, className, v);
    }
    return jsObject.in(v, where);
  },
  out: same,
});
export const jsRecord = (vConv) => ({
  in(v, where) {
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new BoundaryError(where, "a plain object", v);
    const out = new BsMap();
    for (const k of Object.keys(v)) {
      const key = jsStr.in(k, where + " key");
      out.entries.set(key, [key, vConv.in(v[k], where + "." + k)]);
    }
    return out;
  },
  out(m, ctx) {
    const out = {};
    for (const [k, val] of m) {
      Object.defineProperty(out, k, {
        value: vConv.out(val, ctx),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  },
});
export const jsPromise = (c) => ({
  in(v, where) {
    if (v == null || typeof v.then !== "function") throw new BoundaryError(where, "a Promise", v);
    return Promise.resolve(v).then((x) => c.in(x, where));
  },
  out: (v, ctx) => Promise.resolve(v).then((x) => c.out(x, ctx)),
});
export const jsBytes = /*#__PURE__*/ prim("Uint8Array", (v) => (v instanceof Uint8Array ? v : undefined));
export const jsF64Array = /*#__PURE__*/ prim("Float64Array", (v) => (v instanceof Float64Array ? v : undefined));

export const jsOption = (c) => ({
  in: (v, where) => (v === undefined || v === null ? None : { tag: 1, _0: c.in(v, where) }),
  out: (v, ctx) => (v.tag === 1 ? c.out(v._0, ctx) : undefined),
});
export const jsList = (c) => ({
  in(v, where) {
    if (!Array.isArray(v)) throw new BoundaryError(where, "an array", v);
    // Primitives skip per-element path strings until one fails.
    const take = c.take;
    if (!take) return Array.from(v, (x, i) => c.in(x, where + "[" + i + "]"));
    const n = v.length, out = new Array(n);
    for (let i = 0; i < n; i++) {
      const raw = v[i], x = take(raw);
      if (x === undefined) throw new BoundaryError(where + "[" + i + "]", c.expected, raw);
      out[i] = x;
    }
    return out;
  },
  out: (v, ctx) => v.map((x) => c.out(x, ctx)),
});
export const jsTuple = (cs) => ({
  in(v, where) {
    if (!Array.isArray(v) || v.length !== cs.length) throw new BoundaryError(where, "an array of " + cs.length, v);
    return cs.map((c, i) => c.in(v[i], where + "[" + i + "]"));
  },
  out: (v, ctx) => cs.map((c, i) => c.out(v[i], ctx)),
});
export const jsMap = (key, k, v) => ({
  in(m, where) {
    if (!(m instanceof Map)) throw new BoundaryError(where, "a Map", m);
    const out = new BsMap();
    for (const [a, b] of m) {
      const x = k.in(a, where + " key");
      out.entries.set(key.key(x), [x, v.in(b, where + "[" + String(a) + "]")]);
    }
    return out;
  },
  out: (m, ctx) => new Map(Array.from(m, ([a, b]) => [k.out(a, ctx), v.out(b, ctx)])),
});
export const jsSet = (key, c) => ({
  in(s, where) {
    if (!(s instanceof Set)) throw new BoundaryError(where, "a Set", s);
    const out = new BsSet();
    for (const a of s) {
      const x = c.in(a, where + " value");
      out.entries.set(key.key(x), x);
    }
    return out;
  },
  out: (s, ctx) => new Set(Array.from(s, (x) => c.out(x, ctx))),
});

// Fields are [their name, our name, () => converter]. Copying gives every value the same key order.
function fieldsIn(out, fields, v, where) {
  for (const [theirs, ours, c] of fields) out[ours] = c().in(v[theirs], where + "." + theirs);
  return out;
}
function fieldsOut(out, fields, v, ctx) {
  for (const [theirs, ours, c] of fields) out[theirs] = c().out(v[ours], ctx);
  return out;
}
export const jsStruct = (name, fields) => ({
  in(v, where) {
    if (typeof v !== "object" || v === null) throw new BoundaryError(where, name, v);
    return fieldsIn({}, fields, v, where);
  },
  out: (v, ctx) => fieldsOut({}, fields, v, ctx),
});
// A variant without fields is its name; others are { tag: name, ...fields }.
// `read` makes the fields of a variant.
export const jsEnum = (name, variants, read = fieldsIn) => {
  let index;
  return {
    in(v, where) {
      const plain = typeof v === "string";
      const key = plain ? v : typeof v === "object" && v !== null ? v.tag : undefined;
      if (typeof key !== "string") throw new BoundaryError(where, name, v);
      if (!index) {
        index = new Map();
        for (let i = 0; i < variants.length; i++) index.set(variants[i][0], i);
      }
      const tag = index.get(key);
      if (tag === undefined) throw new BoundaryError(where, name, v);
      const fields = variants[tag][1];
      if (plain !== (fields.length === 0)) throw new BoundaryError(where, name, v);
      return plain ? { tag } : read({ tag }, fields, v, where);
    },
    out(v, ctx) {
      const [n, fields] = variants[v.tag];
      return fields.length ? fieldsOut({ tag: n }, fields, v, ctx) : n;
    },
  };
};

// Turn what JavaScript threw into the declared failure, or a trap when it is something else.
function thrown(e, where, fails) {
  if (e instanceof Trap || e instanceof Fail) return e;
  const text = e instanceof Error ? e.message : String(e);
  if (fails === jsStr) return new Fail(text.toWellFormed());
  if (fails) {
    try { return new Fail(fails.in(e, where)); } catch (x) { if (!(x instanceof BoundaryError)) return x; }
  }
  const trap = new Trap("js_error", where + ": " + text);
  trap.cause = e;
  return trap;
}

function syncCall(where, run, params, ret, fails) {
  return (ctx, ...args) => {
    let r;
    try { r = run(params.map((p, i) => p.out(args[i], ctx))); } catch (e) { throw thrown(e, where, fails); }
    return __bls_marshal_in(ret, r, where);
  };
}
function asyncCall(where, run, params, ret, fails) {
  return async (ctx, ...args) => {
    let r;
    try { r = await run(params.map((p, i) => p.out(args[i], ctx))); } catch (e) { throw thrown(e, where, fails); }
    return __bls_marshal_in(ret, r, where);
  };
}
const member = (where, target, name) => (args) => {
  const object = target();
  if (typeof object?.[name] !== "function") throw new BoundaryError(where, "a function", object?.[name]);
  return object[name](...args);
};
export const importSync = (from, target, name, params, ret, fails) =>
  syncCall(from + " " + name + "()", member(from + " " + name, target, name), params, ret, fails);
export const importAsync = (from, target, name, params, ret, fails) =>
  asyncCall(from + " " + name + "()", member(from + " " + name, target, name), params, ret, fails);
const defaultFn = (where, target) => (args) => {
  const mod = target();
  const fn = typeof mod?.default === "function" ? mod.default : mod;
  if (typeof fn !== "function") throw new BoundaryError(where, "a function", fn);
  return fn(...args);
};
export const importDefaultSync = (from, target, params, ret, fails) =>
  syncCall(from + " default()", defaultFn(from + " default", target), params, ret, fails);
export const importDefaultAsync = (from, target, params, ret, fails) =>
  asyncCall(from + " default()", defaultFn(from + " default", target), params, ret, fails);
export const importNewSync = (from, target, name, params, ret, fails) =>
  syncCall(from + " new " + name + "()", (args) => {
    const mod = target();
    const Ctor = name === "default" ? (mod?.default ?? mod) : mod?.[name];
    if (typeof Ctor !== "function") throw new BoundaryError(from + " " + name, "a constructor", Ctor);
    return new Ctor(...args);
  }, params, ret, fails);
const instMethod = (where, name) => (args) => {
  const self = args[0];
  if (self == null || typeof self[name] !== "function") throw new BoundaryError(where, "a method " + name, self?.[name]);
  return self[name](...args.slice(1));
};
export const importMethodSync = (from, name, params, ret, fails) =>
  syncCall(from + "." + name + "()", instMethod(from + "." + name, name), params, ret, fails);
export const importMethodAsync = (from, name, params, ret, fails) =>
  asyncCall(from + "." + name + "()", instMethod(from + "." + name, name), params, ret, fails);
export const importProp = (from, target, name, ret, fails) =>
  syncCall(from + "." + name, (args) => {
    const obj = target ? target() : args[0];
    if (obj == null) throw new BoundaryError(from + "." + name, "an object", obj);
    return obj[name];
  }, target ? [] : [jsObject], ret, fails);

const NULL_CTX = {};
const UNDEF_CTX = {};
function functions(call, wrap) {
  return (params, ret, fails) => {
    // The same function gives the same wrapper, so that JavaScript can remove a listener it added.
    const known = new WeakMap();
    return {
      in(f, where) {
        if (typeof f !== "function") throw new BoundaryError(where, "a function", f);
        return call(where + "()", (args) => f(...args), params, ret, fails);
      },
      out(f, ctx) {
        const key = ctx === null ? NULL_CTX : ctx === undefined ? UNDEF_CTX : (typeof ctx === "object" || typeof ctx === "function") ? ctx : null;
        if (!key) return wrap(f, ctx, params, ret, fails);
        let byCtx = known.get(f);
        if (!byCtx) known.set(f, (byCtx = new WeakMap()));
        let g = byCtx.get(key);
        if (!g) byCtx.set(key, (g = wrap(f, ctx, params, ret, fails)));
        return g;
      },
    };
  };
}
const argsIn = (params, args) => params.map((p, i) => p.in(args[i], "callback argument " + (i + 1)));
const failOut = (e, fails, ctx) => (e instanceof Fail && fails ? fails.out(e.value, ctx) : e);
export const jsFn = /*#__PURE__*/ functions(syncCall, (f, ctx, params, ret, fails) => (...args) => {
  try { return ret.out(f(ctx, ...argsIn(params, args)), ctx); } catch (e) { throw failOut(e, fails, ctx); }
});
export const jsAsyncFn = /*#__PURE__*/ functions(asyncCall, (f, ctx, params, ret, fails) => async (...args) => {
  try { return ret.out(await f(ctx, ...argsIn(params, args)), ctx); } catch (e) { throw failOut(e, fails, ctx); }
});
