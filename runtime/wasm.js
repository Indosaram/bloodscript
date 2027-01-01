// What JavaScript and a WebAssembly module made from `@wasm` functions exchange. Every call copies its arguments into the
// module's memory and its result out; the next call from JavaScript starts with that memory empty again.
import { BsMap, BsSet, Bytes_from_text, Bytes_to_text } from "./collections.js";
import { Fail, showF64, str_parse_f64, Trap } from "./core.js";

// The numbers are those of `trap_number` in wasm/ops.blood.
const TRAPS = "overflow divide_by_zero convert index surrogate length assert panic memory".split(" ");
const VIEWS = { i32: Int32Array, u32: Uint32Array, i64: BigInt64Array, u64: BigUint64Array, f64: Float64Array };
const utf16 = /*#__PURE__*/ new TextDecoder("utf-16le", { ignoreBOM: true });

export class Io {
  constructor(sites) {
    this.sites = sites;
    this.depth = 0;
    // Shared collections by address and by object, so that each stays one thing on both sides.
    this.known = new Map();
    this.sent = new Map();
  }
  start(exports) { this.x = exports; this.base = exports.heap.value; }
  // The whole memory as 32-bit integers. Growing it replaces its buffer, which leaves the old arrays without any length.
  get ints() {
    if (!this.all?.length) {
      const b = this.x.memory.buffer;
      this.all = new Int32Array(b); this.units = new Uint16Array(b); this.floats = new Float64Array(b); this.bigs = new BigInt64Array(b);
    }
    return this.all;
  }
  array(kind, at, length) { return new VIEWS[kind](this.x.memory.buffer, at, length); }
  int(at) { return this.ints[at >>> 2]; }
  setInt(at, x) { this.ints[at >>> 2] = x; }
  alloc(size) { return this.x.alloc(size) >>> 0; }
  read(codec, at) {
    const ints = this.ints;
    return codec.take(this, codec.wasm === "i32" ? ints[at >>> 2] : codec.wasm === "i64" ? this.bigs[at >>> 3] : this.floats[at >>> 3]);
  }
  write(codec, at, x) {
    const raw = codec.put(this, x), ints = this.ints;
    if (codec.wasm === "i32") ints[at >>> 2] = raw; else if (codec.wasm === "i64") this.bigs[at >>> 3] = raw; else this.floats[at >>> 3] = raw;
  }
  // The key by which a value of the module is known here.
  id(at) { return at >>> 0; }
  clear() { this.x.reset(this.base); }
  // The expected failure that the last call ended with.
  failure(codec) {
    const bits = new DataView(new ArrayBuffer(8));
    bits.setBigInt64(0, this.x.failed.value);
    return codec.take(this, codec.wasm === "i32" ? bits.getInt32(4) : codec.wasm === "i64" ? bits.getBigInt64(0) : bits.getFloat64(0));
  }
  enter() { if (this.depth++ === 0) this.clear(); }
  // Shows the caller what the module changed.
  leave(commit = true) {
    if (--this.depth > 0) return;
    try { if (commit) for (const [value, [at, codec]] of this.sent) if (codec.changes) codec.update(this, value, at); }
    finally { this.sent.clear(); this.known.clear(); }
  }
  share(value, at, codec) { this.known.set(at, value); this.sent.set(value, [at, codec]); }
  fill(value, at, codec, f) {
    this.share(value, at, codec);
    try { f(); return at; } catch (e) { this.known.delete(at); this.sent.delete(value); throw e; }
  }
}

// `id` marks codecs whose JavaScript and Wasm values are already the same; `kind` names the TypedArray view for bulk copies.
const plain = (wasm, put, take, id = false, kind) => ({ wasm, put, take, plain: true, id, kind });
export const bool = /*#__PURE__*/ plain("i32", (io, x) => (x ? 1 : 0), (io, r) => r !== 0);
export const i32 = /*#__PURE__*/ plain("i32", (io, x) => x, (io, r) => r, true, "i32");
export const u32 = /*#__PURE__*/ plain("i32", (io, x) => x | 0, (io, r) => r >>> 0, false, "u32");
export const i64 = /*#__PURE__*/ plain("i64", (io, x) => x, (io, r) => r, true, "i64");
export const u64 = /*#__PURE__*/ plain("i64", (io, x) => BigInt.asIntN(64, x), (io, r) => BigInt.asUintN(64, r), false, "u64");
export const f64 = /*#__PURE__*/ plain("f64", (io, x) => x, (io, r) => r, true, "f64");
export const unit = /*#__PURE__*/ plain("i32", () => 0, () => undefined);

export const str = {
  wasm: "i32",
  put(io, s) {
    const n = s.length, at = io.alloc(16 + 2 * n), ints = io.ints, units = io.units, to = (at + 16) >>> 1;
    for (let i = 0; i < n; i++) units[to + i] = s.charCodeAt(i);
    ints[at >>> 2] = n;
    ints[(at >>> 2) + 1] = at + 16;
    ints[(at >>> 2) + 2] = 0;
    return at;
  },
  take(io, at) {
    at >>>= 0;
    const units = new Uint16Array(io.x.memory.buffer, io.int(at + 4) >>> 0, io.int(at));
    return units.length < 64 ? String.fromCharCode.apply(null, units) : utf16.decode(units);
  },
};

const putFields = (io, at, fields, x) => { for (const [name, offset, codec] of fields) io.write(codec, at + offset, x[name]); };

// `parts` returns [[field, offset, codec], ...]; it is a function because types may contain themselves.
export function record(parts, size) {
  let fields;
  return {
    wasm: "i32",
    put(io, x) { const at = io.alloc(size); putFields(io, at, fields ??= parts(), x); return at; },
    take(io, at) { at >>>= 0; const x = {}; for (const [name, offset, codec] of fields ??= parts()) x[name] = io.read(codec, at + offset); return x; },
  };
}
export function tuple(parts, size) {
  const inner = record(parts, size);
  let fields;
  return {
    ...inner,
    take(io, at) {
      at >>>= 0;
      const fs = (fields ??= parts()), n = fs.length, out = new Array(n);
      for (let i = 0; i < n; i++) { const f = fs[i]; out[i] = io.read(f[2], at + f[1]); }
      return out;
    },
  };
}
// `parts` returns [fields, size] for each variant.
export function choice(parts) {
  let variants;
  return {
    wasm: "i32",
    put(io, x) {
      const [fields, size] = (variants ??= parts())[x.tag], at = io.alloc(size);
      io.setInt(at, x.tag);
      putFields(io, at, fields, x);
      return at;
    },
    take(io, at) {
      at >>>= 0;
      const x = { tag: io.int(at) };
      for (const [name, offset, codec] of (variants ??= parts())[x.tag][0]) x[name] = io.read(codec, at + offset);
      return x;
    },
  };
}

// A collection keeps its identity: the same one sent twice is one in the module, and one that comes back is the caller's.
export const shared = (changes, { make, fill, update }) => {
  const codec = {
    wasm: "i32",
    changes,
    put(io, x) {
      const sent = io.sent.get(x);
      return sent ? sent[0] : fill(io, x, codec);
    },
    take(io, at) {
      at = io.id(at);
      if (io.known.has(at)) return io.known.get(at);
      const x = make(io, at);
      io.known.set(at, x);
      update(io, x, at);
      return x;
    },
    update,
  };
  return codec;
};

export const list = (element, changes) => {
  let codec;
  const size = () => (codec.wasm === "i32" ? 4 : 8);
  return shared(changes, {
    make: () => [],
    fill(io, xs, me) {
      codec ??= element();
      const n = xs.length, at = io.alloc(16 + n * size()), kind = codec.kind;
      io.setInt(at, n);
      io.setInt(at + 4, n);
      io.setInt(at + 8, at + 16);
      return io.fill(xs, at, me, () => {
        if (kind) io.array(kind, at + 16, n).set(xs);
        else for (let i = 0; i < n; i++) io.write(codec, at + 16 + i * size(), xs[i]);
      });
    },
    update(io, xs, at) {
      codec ??= element();
      const n = io.int(at), from = io.int(at + 8) >>> 0, kind = codec.kind;
      xs.length = n;
      if (kind) { const a = io.array(kind, from, n); for (let i = 0; i < n; i++) xs[i] = a[i]; }
      else for (let i = 0; i < n; i++) xs[i] = io.read(codec, from + i * size());
    },
  });
};

const buffer = (Type) => (changes) => {
  const inside = (io, at) => new Type(io.x.memory.buffer, at + 8, io.int(at));
  return shared(changes, {
    make: (io, at) => new Type(io.int(at)),
    fill(io, xs, me) {
      const at = io.alloc(8 + xs.byteLength);
      io.setInt(at, xs.length);
      inside(io, at).set(xs);
      io.share(xs, at, me);
      return at;
    },
    update: (io, xs, at) => xs.set(inside(io, at)),
  });
};
export const bytes = /*#__PURE__*/ buffer(Uint8Array);
export const floats = /*#__PURE__*/ buffer(Float64Array);

// `into` and `from` name the module's functions between a list of entries and a map or set. `key` returns the dictionary
// of the keys.
const keyed = (Type, entryKey) => (entries, key, into, from, changes) => shared(changes, {
  make: () => new Type(),
  fill(io, m, me) { const at = io.id(io.x[into](entries.put(io, Array.from(m)))); io.share(m, at, me); return at; },
  update(io, m, at) {
    const all = entries.take(io, io.x[from](at)), d = key();
    m.entries.clear();
    for (const e of all) m.entries.set(d.key(entryKey(e)), e);
  },
});
export const map = /*#__PURE__*/ keyed(BsMap, (e) => e[0]);
export const set = /*#__PURE__*/ keyed(BsSet, (e) => e);

// Whether `run` came to its end. After anything thrown, the caller does the same work in JavaScript from the start, which
// throws again at the right place: `run` changes nothing before it has all results.
export function tried(run) { try { run(); return true; } catch { return false; } }

export function wrap(io, name, params, ret, fail) {
  const f = io.x[name];
  if (!fail && ret.plain && params.every((p) => p.plain)) {
    const allId = ret.id && params.every((p) => p.id);
    if (io.noHeapClear) {
      if (allId) return f;
      const [p0, p1, p2] = params;
      if (params.length === 0) return () => ret.take(io, f());
      if (params.length === 1) return (a) => ret.take(io, f(p0.put(io, a)));
      if (params.length === 2) return (a, b) => ret.take(io, f(p0.put(io, a), p1.put(io, b)));
      if (params.length === 3) return (a, b, c) => ret.take(io, f(p0.put(io, a), p1.put(io, b), p2.put(io, c)));
      return (...args) => {
        for (let i = 0; i < args.length; i++) args[i] = params[i].put(io, args[i]);
        return ret.take(io, f(...args));
      };
    }
    if (allId) {
      switch (params.length) {
        case 0: return () => { if (io.depth === 0) io.clear(); return f(); };
        case 1: return (a) => { if (io.depth === 0) io.clear(); return f(a); };
        case 2: return (a, b) => { if (io.depth === 0) io.clear(); return f(a, b); };
        case 3: return (a, b, c) => { if (io.depth === 0) io.clear(); return f(a, b, c); };
      }
    }
    return (...args) => {
      if (io.depth === 0) io.clear();
      for (let i = 0; i < args.length; i++) args[i] = params[i].put(io, args[i]);
      return ret.take(io, f(...args));
    };
  }
  return (...args) => {
    io.enter();
    let ran = false;
    try {
      for (let i = 0; i < args.length; i++) args[i] = params[i].put(io, args[i]);
      ran = true;
      const r = f(...args);
      if (!fail || io.x.failing.value === 0) return ret.take(io, r);
      throw new Fail(io.failure(fail));
    } finally { io.leave(ran); }
  };
}

export const trapImport = (io, take) => ({
  trap(code, message, site) {
    const e = new Trap(TRAPS[code], message ? take(io, message) : undefined), where = io.sites[site], s = String(e.stack);
    e.site = where;
    if (where) e.stack = e.name + ": " + e.message + "\n    at " + where + s.slice(s.indexOf("\n"));
    throw e;
  },
});
export const stub = (t) => new Proxy(t, { get: (o, k) => o[k] ?? (() => 0) });

// `str` is how the module holds text.
export const imports = (io, str) => ({
  ...trapImport(io, str.take),
  print: (text) => { console.log(str.take(io, text)); },
  rem: (a, b) => a % b,
  f64_text: (x) => str.put(io, showF64.show(x)),
  f64_pow: Math.pow,
  f64_exp: Math.exp,
  f64_ln: Math.log,
  f64_round: Math.round,
  quote: (s) => str.put(io, JSON.stringify(str.take(io, s))),
  lower: (s) => str.put(io, str.take(io, s).toLowerCase()),
  upper: (s) => str.put(io, str.take(io, s).toUpperCase()),
  encode_url: (s) => str.put(io, encodeURIComponent(str.take(io, s))),
  parse_f64: (s) => { const x = str_parse_f64(str.take(io, s)); return x.tag === 1 ? x._0 : NaN; },
});

const memoryImports = (io) => ({
  ...imports(io, str),
  from_text(s) {
    const b = Bytes_from_text(str.take(io, s)), at = io.alloc(8 + b.length);
    io.setInt(at, b.length);
    new Uint8Array(io.x.memory.buffer, at + 8, b.length).set(b);
    return at;
  },
  to_text(at) { const x = Bytes_to_text(new Uint8Array(io.x.memory.buffer, (at >>> 0) + 8, io.int(at >>> 0)).slice()); return x.tag === 1 ? str.put(io, x._0) : 0; },
});

// `given` is what the module imports, `options` what the engine provides.
export async function instantiate(source, given, options) {
  let raw = source;
  if (!globalThis.__BLS_BROWSER__ && source?.protocol === "file:") {
    // Named in a variable so that bundlers for the browser leave it alone.
    const files = "node:fs/promises";
    raw = await (await import(files)).readFile(source);
  } else if (source?.protocol) {
    const res = await fetch(source);
    if (!res.ok) throw new Error(source + " answered " + res.status);
    // Streaming works only when the server names the type.
    if (res.headers.get("content-type")?.startsWith("application/wasm")) {
      return (await WebAssembly.instantiateStreaming(res, given, options)).instance.exports;
    }
    raw = await res.arrayBuffer();
  }
  const made = await WebAssembly.instantiate(raw, given, options);
  return made.instance ? made.instance.exports : made.exports;
}

// `sites` are the source positions that the module's traps name by number.
export async function load(url, sites) {
  const io = new Io(sites);
  io.start(await instantiate(url, { bls: memoryImports(io) }));
  return io;
}
export async function loadMin(url, sites) {
  const io = new Io(sites);
  io.start(await instantiate(url, { bls: stub(trapImport(io, str.take)) }));
  return io;
}
