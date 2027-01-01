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

export const utf8Enc = /*#__PURE__*/ new TextEncoder();
export const utf8Dec = /*#__PURE__*/ new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const make = (Type, n) => (n < 0 ? trap("length") : new Type(n));
export const Bytes_new = (n) => make(Uint8Array, n);
export const Bytes_from_text = (text) => utf8Enc.encode(text);
export const Bytes_len = (b) => b.length;
export function Bytes_to_text(b) {
  try { return some(utf8Dec.decode(b)); } catch { return None; }
}
export const Bytes_slice = (b, start, end) => {
  if (start < 0 || end < start || end > b.length) trap("index");
  return b.slice(start, end);
};
export const Bytes_copy = (b) => b.slice();
export const Bytes_concat = (parts) => {
  let total = 0;
  for (let i = 0; i < parts.length; i++) total += parts[i].length;
  const out = new Uint8Array(total);
  let off = 0;
  for (let i = 0; i < parts.length; i++) { out.set(parts[i], off); off += parts[i].length; }
  return out;
};
export const Bytes_from_list = (xs) => {
  const out = new Uint8Array(xs.length);
  for (let i = 0; i < xs.length; i++) {
    const x = xs[i];
    if (!Number.isInteger(x) || x < 0 || x > 255) trap("convert");
    out[i] = x;
  }
  return out;
};
const B64_STD = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const makeB64Dec = (a) => { const t = new Int8Array(128).fill(-1); for (let i = 0; i < 64; i++) t[a.charCodeAt(i)] = i; return t; };
const B64_STD_DEC = /*#__PURE__*/ makeB64Dec(B64_STD), B64_URL_DEC = /*#__PURE__*/ makeB64Dec(B64_URL);
const encodeB64 = (b, a, pad) => {
  let out = "", i = 0;
  for (; i + 2 < b.length; i += 3) {
    const n = (b[i] << 16) | (b[i + 1] << 8) | b[i + 2];
    out += a[(n >>> 18) & 63] + a[(n >>> 12) & 63] + a[(n >>> 6) & 63] + a[n & 63];
  }
  const rem = b.length - i;
  if (rem === 1) { const n = b[i] << 16; out += a[(n >>> 18) & 63] + a[(n >>> 12) & 63] + (pad ? "==" : ""); }
  else if (rem === 2) { const n = (b[i] << 16) | (b[i + 1] << 8); out += a[(n >>> 18) & 63] + a[(n >>> 12) & 63] + a[(n >>> 6) & 63] + (pad ? "=" : ""); }
  return out;
};
const decodeB64 = (s, t) => {
  let end = s.length, pad = 0;
  if (end > 0 && s.charCodeAt(end - 1) === 61) { pad++; end--; if (end > 0 && s.charCodeAt(end - 1) === 61) { pad++; end--; } }
  if ((pad > 0 && (end + pad) % 4 !== 0) || end % 4 === 1) return { tag: 1, _0: "invalid base64" };
  const out = new Uint8Array((end * 3) >>> 2);
  let o = 0, i = 0;
  const full = end & ~3;
  for (; i < full; i += 4) {
    const c0 = s.charCodeAt(i), c1 = s.charCodeAt(i + 1), c2 = s.charCodeAt(i + 2), c3 = s.charCodeAt(i + 3);
    if ((c0 | c1 | c2 | c3) > 127) return { tag: 1, _0: "invalid base64" };
    const v0 = t[c0], v1 = t[c1], v2 = t[c2], v3 = t[c3];
    if ((v0 | v1 | v2 | v3) < 0) return { tag: 1, _0: "invalid base64" };
    const n = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[o++] = (n >>> 16) & 255; out[o++] = (n >>> 8) & 255; out[o++] = n & 255;
  }
  const rem = end - i;
  if (rem === 2) {
    const c0 = s.charCodeAt(i), c1 = s.charCodeAt(i + 1);
    if ((c0 | c1) > 127 || t[c0] < 0 || t[c1] < 0 || (t[c1] & 15) !== 0) return { tag: 1, _0: "invalid base64" };
    out[o] = (t[c0] << 2) | (t[c1] >>> 4);
  } else if (rem === 3) {
    const c0 = s.charCodeAt(i), c1 = s.charCodeAt(i + 1), c2 = s.charCodeAt(i + 2);
    if ((c0 | c1 | c2) > 127 || t[c0] < 0 || t[c1] < 0 || t[c2] < 0 || (t[c2] & 3) !== 0) return { tag: 1, _0: "invalid base64" };
    const n = (t[c0] << 12) | (t[c1] << 6) | t[c2];
    out[o++] = (n >>> 10) & 255; out[o] = (n >>> 2) & 255;
  }
  return { tag: 0, _0: out };
};
export const Bytes_to_base64 = (b) => encodeB64(b, B64_STD, true);
export const Bytes_to_base64url = (b) => encodeB64(b, B64_URL, false);
export const Bytes_from_base64 = (s) => decodeB64(s, B64_STD_DEC);
export const Bytes_from_base64url = (s) => decodeB64(s, B64_URL_DEC);
const HEX = "0123456789abcdef";
const HEX_DEC = /*#__PURE__*/ (() => { const t = new Int8Array(128).fill(-1); for (let i = 0; i < 10; i++) t[48 + i] = i; for (let i = 0; i < 6; i++) t[65 + i] = t[97 + i] = 10 + i; return t; })();
export const Bytes_to_hex = (b) => { let out = ""; for (let i = 0; i < b.length; i++) out += HEX[b[i] >>> 4] + HEX[b[i] & 15]; return out; };
export const Bytes_from_hex = (s) => {
  if ((s.length & 1) !== 0) return { tag: 1, _0: "invalid hex" };
  const out = new Uint8Array(s.length >>> 1);
  for (let i = 0, o = 0; i < s.length; i += 2, o++) {
    const c0 = s.charCodeAt(i), c1 = s.charCodeAt(i + 1);
    if ((c0 | c1) > 127 || HEX_DEC[c0] < 0 || HEX_DEC[c1] < 0) return { tag: 1, _0: "invalid hex" };
    out[o] = (HEX_DEC[c0] << 4) | HEX_DEC[c1];
  }
  return { tag: 0, _0: out };
};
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
  if (!(i >= 0 && i < xs.length)) trap("index");
  if (xs instanceof Uint8Array && !(v >= 0 && v <= 255 && Number.isInteger(v))) trap("convert");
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
