// The same as wasm.js for a module whose values are objects of the engine. Text passes as it is. Everything else is made
// and read by functions that the module exports, named by what the parts are: see `export_access` in wasm/layout.blood.
import { Bytes_to_text } from "./collections.js";
import { imports, instantiate, Io as MemoryIo, shared } from "./wasm.js";
export { bool, f64, i32, i64, map, set, u32, u64, unit, wrap } from "./wasm.js";

// (type (struct (field i32))) (func (param i32) (result i32) (struct.get 0 0 (struct.new 0 (local.get 0))))
const PROBE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 10, 2, 95, 1, 127, 0, 96, 1, 127, 1, 127, 3, 2, 1, 1, 10, 13, 1, 11, 0, 32, 0, 251, 0, 0, 251, 2, 0, 0, 11]);
export function supported() { try { return WebAssembly.validate(PROBE); } catch { return false; } }

class Io extends MemoryIo {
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

export const str = { wasm: "text", plain: true, put: (io, s) => s, take: (io, s) => s };

const describe = (fields) => fields.map(([, , codec]) => codec.wasm).join(",");
const readers = (fields, key) => fields.map((_, i) => "get" + i + " " + key);

export function record(parts) {
  let fields, make, read;
  const ready = () => { fields = parts(); const key = describe(fields); make = "new " + key; read = readers(fields, key); };
  return {
    wasm: "ref",
    put(io, x) { fields ?? ready(); return io.x[make](...fields.map(([name, , codec]) => codec.put(io, x[name]))); },
    take(io, at) { fields ?? ready(); const x = {}; fields.forEach(([name, , codec], i) => { x[name] = codec.take(io, io.x[read[i]](at)); }); return x; },
  };
}
export function tuple(parts) {
  const inner = record(parts);
  return { ...inner, take: (io, at) => Object.values(inner.take(io, at)) };
}
export function choice(parts) {
  let variants;
  const ready = () => { variants = parts().map(([fields]) => { const key = "#" + describe(fields); return { fields, make: "new " + key, read: readers(fields, key) }; }); };
  return {
    wasm: "ref",
    put(io, x) {
      variants ?? ready();
      const { fields, make } = variants[x.tag];
      return io.x[make](x.tag, ...fields.map(([name, , codec]) => codec.put(io, x[name])));
    },
    take(io, at) {
      variants ?? ready();
      const x = { tag: io.x.tag(at) }, { fields, read } = variants[x.tag];
      fields.forEach(([name, , codec], i) => { x[name] = codec.take(io, io.x[read[i]](at)); });
      return x;
    },
  };
}

const inArray = (changes, make, name, element) => ({
  ...shared(changes, {
    make,
    fill(io, xs, me) {
      const codec = element(), of = name(codec), n = xs.length, at = io.x["list " + of](n), put = io.x["put " + of];
      io.share(xs, at, me);
      for (let i = 0; i < n; i++) put(at, i, codec.put(io, xs[i]));
      return at;
    },
    update(io, xs, at) {
      const codec = element(), of = name(codec), n = io.x["len " + of](at), get = io.x["at " + of];
      if (xs.length !== n) xs.length = n;
      for (let i = 0; i < n; i++) xs[i] = codec.take(io, get(at, i));
    },
  }),
  wasm: "ref",
});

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

export const list = (element, changes) => { let codec; return inArray(changes, () => [], (c) => c.wasm, () => (codec ??= element())); };
export const bytes = bulkArray(Uint8Array, "Bytes");
export const floats = bulkArray(Float64Array, "F64Array");

const gcImports = (io) => {
  let utf8, bytes = [];
  return {
    ...imports(io, str),
    i64_text: (n) => String(n),
    u64_text: (n) => String(BigInt.asUintN(64, n)),
    utf8: (s) => (utf8 = new TextEncoder().encode(s)).length,
    utf8_at: (i) => utf8[i],
    byte: (b) => { bytes.push(b); },
    bytes_text() { const x = Bytes_to_text(Uint8Array.from(bytes)); bytes = []; return x.tag === 1 ? x._0 : null; },
  };
};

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
