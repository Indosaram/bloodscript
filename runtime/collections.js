// Maps, sets, buffers, and ranges.
import { None, showF64, trap } from "./core.js";
const some = (x) => ({ tag: 1, _0: x });
const now = (d) => (typeof d === "function" ? d() : d);

// Entries are [key, value] arrays under the key's dictionary key, so keys compare by content.
export class BsMap {
  constructor() { this.entries = new Map(); }
  [Symbol.iterator]() { return this.entries.values(); }
}
export class BsSet {
  constructor() { this.entries = new Map(); }
  [Symbol.iterator]() { return this.entries.values(); }
}

export const Map_new = () => new BsMap();
export const Map_len = (d, m) => m.entries.size;
export const Map_get = (d, m, k) => { const e = m.entries.get(d.key(k)); return e ? some(e[1]) : None; };
export const Map_has = (d, m, k) => m.entries.has(d.key(k));
// Entries are replaced, never changed, so one that was handed out stays as it was.
export const Map_set = (d, m, k, v) => { m.entries.set(d.key(k), [k, v]); };
export const Map_delete = (d, m, k) => m.entries.delete(d.key(k));
export const Map_clear = (d, m) => { m.entries.clear(); };
// Pre-allocate and fill directly; Array.from(iter, f) takes a slow path in V8.
export function Map_keys(d, m) {
  const out = new Array(m.entries.size);
  let i = 0;
  for (const e of m.entries.values()) out[i++] = e[0];
  return out;
}
export function Map_values(d, m) {
  const out = new Array(m.entries.size);
  let i = 0;
  for (const e of m.entries.values()) out[i++] = e[1];
  return out;
}
export const Map_entries = (d, m) => Array.from(m.entries.values());

export const Set_new = () => new BsSet();
export const Set_len = (d, s) => s.entries.size;
export const Set_has = (d, s, v) => s.entries.has(d.key(v));
export const Set_add = (d, s, v) => { const k = d.key(v); if (s.entries.has(k)) return false; s.entries.set(k, v); return true; };
export const Set_delete = (d, s, v) => s.entries.delete(d.key(v));
export const Set_clear = (d, s) => { s.entries.clear(); };
export const Set_values = (d, s) => Array.from(s.entries.values());

const make = (Type, n) => (n < 0 ? trap("length") : new Type(n));
export const Bytes_new = (n) => make(Uint8Array, n);
export const Bytes_from_text = (text) => new TextEncoder().encode(text);
export const Bytes_len = (b) => b.length;
export function Bytes_to_text(b) {
  try { return some(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b)); } catch { return None; }
}
export const F64Array_new = (n) => make(Float64Array, n);
export const F64Array_from_list = (xs) => Float64Array.from(xs);
export const F64Array_len = (a) => a.length;
// Indexed copy avoids Array.from's generic iterator path on Float64Array.
export function F64Array_to_list(a) {
  const n = a.length, out = new Array(n);
  for (let i = 0; i < n; i++) out[i] = a[i];
  return out;
}

export const index = (xs, i) => (i >= 0 && i < xs.length ? xs[i] : trap("index"));
export function setIndex(xs, i, v) {
  if (i < 0 || i >= xs.length) trap("index");
  if (xs instanceof Uint8Array && v > 255) trap("convert");
  xs[i] = v;
}

const eqItems = (a, b) => {
  const n = a.length;
  if (n !== b.length) return false;
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return false;
  return true;
};
let bufCompare = null;
const eqByteArrays = (a, b) => {
  if (a === b) return true;
  const n = a.length;
  if (n !== b.length) return false;
  if (n >= 64) {
    if (a[0] !== b[0]) return false;
    if (bufCompare === null) bufCompare = globalThis.Buffer?.compare;
    if (bufCompare) return bufCompare(a, b) === 0;
    if (((a.byteOffset | b.byteOffset) & 7) === 0) {
      const n64 = n >>> 3;
      const a64 = new BigUint64Array(a.buffer, a.byteOffset, n64);
      const b64 = new BigUint64Array(b.buffer, b.byteOffset, n64);
      for (let i = 0; i < n64; i++) if (a64[i] !== b64[i]) return false;
      for (let i = n64 << 3; i < n; i++) if (a[i] !== b[i]) return false;
      return true;
    }
  }
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return false;
  return true;
};
const shower = (show) => ({ show, nested: show });
export const eqMap = (dv) => ({
  eq(a, b) {
    if (a.entries.size !== b.entries.size) return false;
    for (const [k, e] of a.entries) {
      const other = b.entries.get(k);
      if (!other || !now(dv).eq(e[1], other[1])) return false;
    }
    return true;
  },
});
export const showMap = (dk, dv) => shower((m) => "{" + Array.from(m, ([k, v]) => now(dk).nested(k) + ": " + now(dv).nested(v)).join(", ") + "}");
export const eqSet = () => ({
  eq(a, b) {
    if (a.entries.size !== b.entries.size) return false;
    for (const k of a.entries.keys()) if (!b.entries.has(k)) return false;
    return true;
  },
});
export const showSet = (d) => shower((s) => "{" + Array.from(s, (v) => now(d).nested(v)).join(", ") + "}");
export const eqBytes = { eq: eqByteArrays };
export const showBytes = /*#__PURE__*/ shower((b) => "[" + b.join(", ") + "]");
export const eqF64Array = { eq: eqItems };
export const showF64Array = /*#__PURE__*/ shower((a) => "[" + Array.from(a, (x) => showF64.show(x)).join(", ") + "]");
export const eqRange = { eq: (a, b) => a.start === b.start && a.end === b.end && a.inclusive === b.inclusive };
export const showRange = (d) => shower((r) => now(d).nested(r.start) + (r.inclusive ? "..=" : "..") + now(d).nested(r.end));
