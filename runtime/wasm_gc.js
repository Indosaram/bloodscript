// The same as wasm.js for a module whose values are objects of the engine. Text passes as it is. Everything else is made
// and read by functions that the module exports, named by what the parts are: see `export_access` in wasm/layout.blood.
import { utf8Dec as decoder, utf8Enc as encoder } from "./collections.js";
import { imports, instantiate, Io as MemoryIo, map as memoryMap, set as memorySet, shared, stub, trapImport } from "./wasm.js";
export { bool, f64, i32, i64, u32, u64, unit, wrap } from "./wasm.js";

const STRICT = { fatal: true, ignoreBOM: true };

// (type (struct (field i32))) (func (param i32) (result i32) (struct.get 0 0 (struct.new 0 (local.get 0))))
const PROBE = /*#__PURE__*/ new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 10, 2, 95, 1, 127, 0, 96, 1, 127, 1, 127, 3, 2, 1, 1, 10, 13, 1, 11, 0, 32, 0, 251, 0, 0, 251, 2, 0, 0, 11]);
export function supported() { try { return WebAssembly.validate(PROBE); } catch { return false; } }

export class Io extends MemoryIo {
  // WasmGC has no linear heap to reset; failing calls clear `failing` in enter().
  constructor(sites) { super(sites); this.noHeapClear = true; }
  start(exports) { this.x = exports; this.staged = new Map(); }
  id(at) { return at; }
  clear() { this.x.failing.value = 0; }
  // Fixed 1-page staging memory for bulk copies of numbers; never grows so views stay attached.
  stage(Type) {
    let view = this.staged.get(Type);
    if (!view) this.staged.set(Type, (view = new Type(this.x.stage.buffer)));
    return view;
  }
  failure(codec) {
    if (codec.wasm !== "ref" && codec.wasm !== "text") return super.failure(codec);
    const from = this.x["failed_" + codec.wasm], value = from.value;
    from.value = null;
    return codec.take(this, value);
  }
}

export const str = { wasm: "text", plain: true, id: true, put: (io, s) => s, take: (io, s) => s };

const isId = (c) => Boolean(c.id);
const describe = (fields) => fields.map(([, , codec]) => codec.wasm).join(",");

// Resolve exports once per module instance; fast 1-slot check with WeakMap fallback if shared across instances.
const perInstance = (build) => {
  let lastX, cached, byX;
  return (x) => {
    if (x === lastX) return cached;
    let entry = byX?.get(x);
    if (!entry) {
      if (lastX) byX ??= new WeakMap([[lastX, cached]]);
      entry = build(x);
      byX?.set(x, entry);
    }
    lastX = x;
    return (cached = entry);
  };
};

// Specialized put/take closures for one struct, tuple, or enum variant on one module instance.
function bindFields(fields, key, x, asTuple, tag) {
  const mk = x["new " + key];
  const ns = fields.map(([name], i) => (asTuple && name === String(i) ? i : name));
  const ps = fields.map(([, , c], i) => { const k = ns[i]; return isId(c) ? (_, v) => v[k] : (io, v) => c.put(io, v[k]); });
  const ts = fields.map(([, , c], i) => { const g = x["get" + i + " " + key]; return isId(c) ? (_, at) => g(at) : (io, at) => c.take(io, g(at)); });
  if (tag !== undefined) ps.unshift(() => tag);
  const m = ps.length, [p0, p1, p2, p3] = ps;
  const put = m === 0 ? () => mk()
    : m === 1 ? (io, v) => mk(p0(io, v))
    : m === 2 ? (io, v) => mk(p0(io, v), p1(io, v))
    : m === 3 ? (io, v) => mk(p0(io, v), p1(io, v), p2(io, v))
    : m === 4 ? (io, v) => mk(p0(io, v), p1(io, v), p2(io, v), p3(io, v))
    : (io, v) => { const a = new Array(m); for (let i = 0; i < m; i++) a[i] = ps[i](io, v); return mk(...a); };
  return { put, ns, ts };
}

const takeObj = (ns, ts) => {
  const n = ns.length, [n0, n1, n2, n3] = ns, [t0, t1, t2, t3] = ts;
  return n === 0 ? () => ({})
    : n === 1 ? (io, at) => ({ [n0]: t0(io, at) })
    : n === 2 ? (io, at) => ({ [n0]: t0(io, at), [n1]: t1(io, at) })
    : n === 3 ? (io, at) => ({ [n0]: t0(io, at), [n1]: t1(io, at), [n2]: t2(io, at) })
    : n === 4 ? (io, at) => ({ [n0]: t0(io, at), [n1]: t1(io, at), [n2]: t2(io, at), [n3]: t3(io, at) })
    : (io, at) => { const o = {}; for (let i = 0; i < n; i++) o[ns[i]] = ts[i](io, at); return o; };
};

const takeTuple = (ns, ts) => {
  const n = ns.length, [t0, t1, t2, t3] = ts;
  return n === 0 ? () => []
    : n === 1 ? (io, at) => [t0(io, at)]
    : n === 2 ? (io, at) => [t0(io, at), t1(io, at)]
    : n === 3 ? (io, at) => [t0(io, at), t1(io, at), t2(io, at)]
    : n === 4 ? (io, at) => [t0(io, at), t1(io, at), t2(io, at), t3(io, at)]
    : (io, at) => { const a = new Array(n); for (let i = 0; i < n; i++) a[i] = ts[i](io, at); return a; };
};

const takeTagged = (tag, ns, ts) => {
  const n = ns.length, [n0, n1, n2] = ns, [t0, t1, t2] = ts;
  return n === 0 ? () => ({ tag })
    : n === 1 ? (io, at) => ({ tag, [n0]: t0(io, at) })
    : n === 2 ? (io, at) => ({ tag, [n0]: t0(io, at), [n1]: t1(io, at) })
    : n === 3 ? (io, at) => ({ tag, [n0]: t0(io, at), [n1]: t1(io, at), [n2]: t2(io, at) })
    : (io, at) => { const o = { tag }; for (let i = 0; i < n; i++) o[ns[i]] = ts[i](io, at); return o; };
};

const bound = (bind) => ({
  wasm: "ref",
  _bind: bind,
  put(io, x) { return bind(io.x).put(io, x); },
  take(io, at) { return bind(io.x).take(io, at); },
});
const structCodec = (parts, asTuple, makeTake) => {
  let fields, key;
  const bind = perInstance((x) => {
    if (!fields) { fields = parts(); key = describe(fields); }
    const { put, ns, ts } = bindFields(fields, key, x, asTuple);
    return { put, take: makeTake(ns, ts) };
  });
  return bound(bind);
};
export const record = (parts) => structCodec(parts, false, takeObj);
export const tuple = (parts) => structCodec(parts, true, takeTuple);
export function choice(parts) {
  let specs;
  const bind = perInstance((x) => {
    specs ??= parts().map(([fields], tag) => ({ tag, fields, key: "#" + describe(fields) }));
    const tag = x.tag, vs = specs.map((s) => {
      const { put, ns, ts } = bindFields(s.fields, s.key, x, false, s.tag);
      return { put, take: takeTagged(s.tag, ns, ts) };
    });
    return { put: (io, v) => vs[v.tag].put(io, v), take: (io, at) => vs[tag(at)].take(io, at) };
  });
  return bound(bind);
}

// Numbers go through the staging memory, 64 KiB at a time. Anything else is an object, which only a call can pass.
const NUMBERS = { i32: Int32Array, i64: BigInt64Array, f64: Float64Array };
export const list = (element, changes) => {
  let codec, id, Type;
  const bind = perInstance((x) => {
    if (!codec) { codec = element(); id = isId(codec); Type = NUMBERS[codec.wasm]; }
    const of = codec.wasm;
    const [put, get] = Type ? ["putn ", "getn "] : ["put ", "at "];
    return { mk: x["list " + of], put: x[put + of], len: x["len " + of], get: x[get + of] };
  });
  return {
    ...shared(changes, {
      make: () => [],
      fill(io, xs, me) {
        const { mk, put } = bind(io.x), n = xs.length, at = mk(n);
        return io.fill(xs, at, me, () => {
          if (Type) {
            const view = io.stage(Type), chunk = view.length;
            for (let off = 0; off < n; off += chunk) {
              const size = Math.min(n - off, chunk);
              if (id) for (let i = 0; i < size; i++) view[i] = xs[off + i];
              else for (let i = 0; i < size; i++) view[i] = codec.put(io, xs[off + i]);
              put(at, off, size);
            }
          } else if (id) for (let i = 0; i < n; i++) put(at, i, xs[i]);
          else { const fn = codec._bind ? codec._bind(io.x).put : codec.put; for (let i = 0; i < n; i++) put(at, i, fn(io, xs[i])); }
        });
      },
      update(io, xs, at) {
        const { len, get } = bind(io.x), n = len(at);
        if (xs.length !== n) xs.length = n;
        if (Type) {
          const view = io.stage(Type), chunk = view.length;
          for (let off = 0; off < n; off += chunk) {
            const size = Math.min(n - off, chunk);
            get(at, off, size);
            if (id) for (let i = 0; i < size; i++) xs[off + i] = view[i];
            else for (let i = 0; i < size; i++) xs[off + i] = codec.take(io, view[i]);
          }
        } else if (id) for (let i = 0; i < n; i++) xs[i] = get(at, i);
        else { const fn = codec._bind ? codec._bind(io.x).take : codec.take; for (let i = 0; i < n; i++) xs[i] = fn(io, get(at, i)); }
      },
    }),
    wasm: "ref",
  };
};

export const map = (...parts) => ({ ...memoryMap(...parts), wasm: "ref" });
export const set = (...parts) => ({ ...memorySet(...parts), wasm: "ref" });

// Bulk copies go through the staging memory, 64 KiB at a time.
const putAll = (io, of, view, xs, at) => {
  const n = xs.length, chunk = view.length, putn = io.x["putn " + of];
  for (let off = 0; off < n; off += chunk) {
    const len = Math.min(n - off, chunk);
    view.set(len === n ? xs : xs.subarray(off, off + len));
    putn(at, off, len);
  }
  return at;
};
const getAll = (io, of, view, n, at, f) => {
  const chunk = view.length, getn = io.x["getn " + of];
  for (let off = 0; off < n; off += chunk) {
    const len = Math.min(n - off, chunk);
    getn(at, off, len);
    f(len === chunk ? view : view.subarray(0, len), off, off + len < n);
  }
};
const bulkArray = (Type, of) => (changes) => ({
  ...shared(changes, {
    make: (io, at) => new Type(io.x["len " + of](at)),
    fill(io, xs, me) {
      const at = putAll(io, of, io.stage(Type), xs, io.x["list " + of](xs.length));
      io.share(xs, at, me);
      return at;
    },
    update(io, xs, at) { getAll(io, of, io.stage(Type), io.x["len " + of](at), at, (part, off) => xs.set(part, off)); },
  }),
  wasm: "ref",
});

export const bytes = /*#__PURE__*/ bulkArray(Uint8Array, "Bytes");
export const floats = /*#__PURE__*/ bulkArray(Float64Array, "F64Array");

export const gcImports = (io) => ({
  ...imports(io, str),
  i64_text: (n) => String(n),
  u64_text: (n) => String(BigInt.asUintN(64, n)),
  // Encode via the shared 64 KiB staging memory; fast single pass when worst-case UTF-8 fits.
  from_text(s) {
    const list = io.x["list Bytes"];
    if (!s) return list(0);
    const view = io.stage(Uint8Array);
    if (s.length * 3 <= view.length) {
      const { written } = encoder.encodeInto(s, view), at = list(written);
      io.x["putn Bytes"](at, 0, written);
      return at;
    }
    const b = encoder.encode(s);
    return putAll(io, "Bytes", view, b, list(b.length));
  },
  // A character can lie across two chunks, so longer text needs a decoder of its own that keeps the rest.
  to_text(at) {
    const n = io.x["len Bytes"](at);
    if (!n) return "";
    const view = io.stage(Uint8Array), d = n > view.length ? new TextDecoder("utf-8", STRICT) : decoder;
    let out = "";
    try { getAll(io, "Bytes", view, n, at, (part, _, stream) => { out += d.decode(part, { stream }); }); } catch { return null; }
    return out;
  },
  index_of: (s, part, from) => s.indexOf(part, from),
});

// For engines that have the objects but not these functions, which replace them when they are there.
const strings = {
  length: (s) => s.length, charCodeAt: (s, i) => s.charCodeAt(i), concat: (a, b) => a + b, substring: (s, a, b) => s.substring(a, b),
  equals: (a, b) => (a === b ? 1 : 0), compare: (a, b) => (a < b ? -1 : a === b ? 0 : 1),
};

export async function load(url, sites, texts) {
  const io = new Io(sites);
  io.start(await instantiate(url, { bls: gcImports(io), "wasm:js-string": strings, text: { ...texts } }, { builtins: ["js-string"] }));
  return io;
}
export async function loadMin(url, sites) {
  const io = new Io(sites);
  io.start(await instantiate(url, { bls: stub(trapImport(io, (_, s) => s)), "wasm:js-string": stub({}) }, { builtins: ["js-string"] }));
  return io;
}
