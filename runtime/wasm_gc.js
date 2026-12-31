// The same as wasm.js for a module whose values are objects of the engine. Text passes as it is. Everything else is made
// and read by functions that the module exports, named by what the parts are: see `export_access` in wasm/layout.blood.
import { f64, i32, i64, imports, instantiate, Io as MemoryIo, shared } from "./wasm.js";
export { bool, f64, i32, i64, map, set, u32, u64, unit, wrap } from "./wasm.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// (type (struct (field i32))) (func (param i32) (result i32) (struct.get 0 0 (struct.new 0 (local.get 0))))
const PROBE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 10, 2, 95, 1, 127, 0, 96, 1, 127, 1, 127, 3, 2, 1, 1, 10, 13, 1, 11, 0, 32, 0, 251, 0, 0, 251, 2, 0, 0, 11]);
export function supported() { try { return WebAssembly.validate(PROBE); } catch { return false; } }

export class Io extends MemoryIo {
  // WasmGC has no linear heap to reset; failing calls clear `failing` in enter().
  constructor(sites) { super(sites); this.noHeapClear = true; }
  start(exports) { this.x = exports; this.u8 = this.f64 = null; }
  id(at) { return at; }
  clear() { this.x.failing.value = 0; }
  // Fixed 1-page staging memory for bulk Bytes / F64Array copies; never grows so views stay attached.
  stage(Type) {
    return Type === Uint8Array
      ? (this.u8 ??= new Uint8Array(this.x.stage.buffer))
      : (this.f64 ??= new Float64Array(this.x.stage.buffer));
  }
  failure(codec) {
    if (codec.wasm !== "ref" && codec.wasm !== "text") return super.failure(codec);
    const from = this.x["failed_" + codec.wasm], value = from.value;
    from.value = null;
    return codec.take(this, value);
  }
}

export const str = { wasm: "text", plain: true, id: true, put: (io, s) => s, take: (io, s) => s };

const isId = (c) => c === i32 || c === i64 || c === f64 || c === str;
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
function bindStruct(fields, key, x, asTuple, tag) {
  const n = fields.length, mk = x["new " + key], tagged = tag !== undefined;
  const ns = fields.map(([name], i) => (asTuple && name === String(i) ? i : name));
  const ps = fields.map(([, , c], i) => { const k = ns[i]; return isId(c) ? (_, v) => v[k] : (io, v) => c.put(io, v[k]); });
  const ts = fields.map(([, , c], i) => { const g = x["get" + i + " " + key]; return isId(c) ? (_, at) => g(at) : (io, at) => c.take(io, g(at)); });
  const [n0, n1, n2, n3] = ns, [t0, t1, t2, t3] = ts;
  if (tagged) ps.unshift(() => tag);
  const m = ps.length, [p0, p1, p2, p3] = ps;
  const put = m === 0 ? () => mk()
    : m === 1 ? (io, v) => mk(p0(io, v))
    : m === 2 ? (io, v) => mk(p0(io, v), p1(io, v))
    : m === 3 ? (io, v) => mk(p0(io, v), p1(io, v), p2(io, v))
    : m === 4 ? (io, v) => mk(p0(io, v), p1(io, v), p2(io, v), p3(io, v))
    : (io, v) => { const a = new Array(m); for (let i = 0; i < m; i++) a[i] = ps[i](io, v); return mk(...a); };
  const take = asTuple
    ? n === 0 ? () => []
    : n === 1 ? (io, at) => [t0(io, at)]
    : n === 2 ? (io, at) => [t0(io, at), t1(io, at)]
    : n === 3 ? (io, at) => [t0(io, at), t1(io, at), t2(io, at)]
    : n === 4 ? (io, at) => [t0(io, at), t1(io, at), t2(io, at), t3(io, at)]
    : (io, at) => { const a = new Array(n); for (let i = 0; i < n; i++) a[i] = ts[i](io, at); return a; }
    : tagged
    ? n === 0 ? () => ({ tag })
    : n === 1 ? (io, at) => ({ tag, [n0]: t0(io, at) })
    : n === 2 ? (io, at) => ({ tag, [n0]: t0(io, at), [n1]: t1(io, at) })
    : n === 3 ? (io, at) => ({ tag, [n0]: t0(io, at), [n1]: t1(io, at), [n2]: t2(io, at) })
    : (io, at) => { const o = { tag }; for (let i = 0; i < n; i++) o[ns[i]] = ts[i](io, at); return o; }
    : n === 0 ? () => ({})
    : n === 1 ? (io, at) => ({ [n0]: t0(io, at) })
    : n === 2 ? (io, at) => ({ [n0]: t0(io, at), [n1]: t1(io, at) })
    : n === 3 ? (io, at) => ({ [n0]: t0(io, at), [n1]: t1(io, at), [n2]: t2(io, at) })
    : n === 4 ? (io, at) => ({ [n0]: t0(io, at), [n1]: t1(io, at), [n2]: t2(io, at), [n3]: t3(io, at) })
    : (io, at) => { const o = {}; for (let i = 0; i < n; i++) o[ns[i]] = ts[i](io, at); return o; };
  return { put, take };
}

const structCodec = (parts, asTuple) => {
  let fields, key;
  const bind = perInstance((x) => {
    if (!fields) { fields = parts(); key = describe(fields); }
    return bindStruct(fields, key, x, asTuple);
  });
  return {
    wasm: "ref",
    _bind: bind,
    put(io, x) { return bind(io.x).put(io, x); },
    take(io, at) { return bind(io.x).take(io, at); },
  };
};
export const record = (parts) => structCodec(parts, false);
export const tuple = (parts) => structCodec(parts, true);
export function choice(parts) {
  let specs;
  const bind = perInstance((x) => {
    specs ??= parts().map(([fields], tag) => ({ tag, fields, key: "#" + describe(fields) }));
    const tag = x.tag, vs = specs.map((s) => bindStruct(s.fields, s.key, x, false, s.tag));
    return { put: (io, v) => vs[v.tag].put(io, v), take: (io, at) => vs[tag(at)].take(io, at) };
  });
  return {
    wasm: "ref",
    _bind: bind,
    put(io, x) { return bind(io.x).put(io, x); },
    take(io, at) { return bind(io.x).take(io, at); },
  };
}

export const list = (element, changes) => {
  let codec, id;
  const bind = perInstance((x) => {
    if (!codec) { codec = element(); id = isId(codec); }
    const of = codec.wasm;
    return { mk: x["list " + of], put: x["put " + of], len: x["len " + of], get: x["at " + of] };
  });
  return {
    ...shared(changes, {
      make: () => [],
      fill(io, xs, me) {
        const { mk, put } = bind(io.x), n = xs.length, at = mk(n);
        io.share(xs, at, me);
        if (id) for (let i = 0; i < n; i++) put(at, i, xs[i]);
        else { const fn = codec._bind ? codec._bind(io.x).put : codec.put; for (let i = 0; i < n; i++) put(at, i, fn(io, xs[i])); }
        return at;
      },
      update(io, xs, at) {
        const { len, get } = bind(io.x), n = len(at);
        if (xs.length !== n) xs.length = n;
        if (id) for (let i = 0; i < n; i++) xs[i] = get(at, i);
        else { const fn = codec._bind ? codec._bind(io.x).take : codec.take; for (let i = 0; i < n; i++) xs[i] = fn(io, get(at, i)); }
      },
    }),
    wasm: "ref",
  };
};

// Bulk copy Bytes / F64Array in 64 KiB chunks via staging memory.
const bulkArray = (Type, of) => (changes) => ({
  ...shared(changes, {
    make: (io, at) => new Type(io.x["len " + of](at)),
    fill(io, xs, me) {
      const n = xs.length, at = io.x["list " + of](n), putn = io.x["putn " + of];
      io.share(xs, at, me);
      const view = io.stage(Type), chunk = view.length;
      for (let off = 0; off < n; off += chunk) {
        const len = n - off < chunk ? n - off : chunk;
        view.set(len === n ? xs : xs.subarray(off, off + len));
        putn(at, off, len);
      }
      return at;
    },
    update(io, xs, at) {
      const n = io.x["len " + of](at), getn = io.x["getn " + of];
      const view = io.stage(Type), chunk = view.length;
      for (let off = 0; off < n; off += chunk) {
        const len = n - off < chunk ? n - off : chunk;
        getn(at, off, len);
        xs.set(len === chunk ? view : view.subarray(0, len), off);
      }
    },
  }),
  wasm: "ref",
});

export const bytes = bulkArray(Uint8Array, "Bytes");
export const floats = bulkArray(Float64Array, "F64Array");

export const gcImports = (io) => ({
  ...imports(io, str),
  i64_text: (n) => String(n),
  u64_text: (n) => String(BigInt.asUintN(64, n)),
  // Encode via the shared 64 KiB staging memory; fast single pass when worst-case UTF-8 fits.
  from_text(s) {
    const n = s.length, list = io.x["list Bytes"];
    if (n === 0) return list(0);
    const view = io.stage(Uint8Array), chunk = view.length, putn = io.x["putn Bytes"];
    if (n * 3 <= chunk) {
      const { written } = encoder.encodeInto(s, view);
      const at = list(written);
      putn(at, 0, written);
      return at;
    }
    const b = encoder.encode(s), len = b.length, at = list(len);
    for (let off = 0; off < len; off += chunk) {
      const step = len - off < chunk ? len - off : chunk;
      view.set(step === len ? b : b.subarray(off, off + step));
      putn(at, off, step);
    }
    return at;
  },
  // Decode via staging memory; fresh streaming decoder handles multi-byte chars across 64 KiB chunks.
  to_text(at) {
    const n = io.x["len Bytes"](at);
    if (n === 0) return "";
    const view = io.stage(Uint8Array), chunk = view.length, getn = io.x["getn Bytes"];
    if (n <= chunk) {
      getn(at, 0, n);
      try { return decoder.decode(n === chunk ? view : view.subarray(0, n)); } catch { return null; }
    }
    const sd = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let out = "";
    try {
      for (let off = 0; off < n; off += chunk) {
        const step = n - off < chunk ? n - off : chunk;
        getn(at, off, step);
        out += sd.decode(step === chunk ? view : view.subarray(0, step), { stream: off + step < n });
      }
      return out;
    } catch { return null; }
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
