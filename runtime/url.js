// URL parsing and query building for the built-in Url type.
// Pure exports only (no top-level side effects) so browser bundlers drop this file when unused.
import { None } from "./core.js";

let utf8Lossy;
function decodeBytes(bytes) {
  return (utf8Lossy ??= new TextDecoder("utf-8", { ignoreBOM: true })).decode(bytes);
}

function hex(c) {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 65 && c <= 70) return c - 55;
  if (c >= 97 && c <= 102) return c - 87;
  return -1;
}

// Percent-decodes UTF-8 bytes without turning '+' into a space.
// Malformed % sequences stay literal and invalid UTF-8 bytes become U+FFFD, so this never throws.
function decodePercent(s) {
  if (!s.includes("%")) return s;
  let out = "";
  let bytes = null;
  let plain = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) === 37 && i + 2 < s.length) {
      const hi = hex(s.charCodeAt(i + 1));
      const lo = hex(s.charCodeAt(i + 2));
      if (hi >= 0 && lo >= 0) {
        if (plain < i) out += s.slice(plain, i);
        if (bytes === null) bytes = [];
        bytes.push((hi << 4) | lo);
        i += 2;
        plain = i + 1;
        continue;
      }
    }
    if (bytes !== null) {
      out += decodeBytes(new Uint8Array(bytes));
      bytes = null;
      plain = i;
    }
  }
  if (bytes !== null) out += decodeBytes(new Uint8Array(bytes));
  if (plain < s.length) out += s.slice(plain);
  return out;
}

function parseRawParts(raw) {
  const hi = raw.indexOf("#");
  const hash = hi >= 0 ? raw.slice(hi + 1) : "";
  const beforeHash = hi >= 0 ? raw.slice(0, hi) : raw;
  const qi = beforeHash.indexOf("?");
  const pathname = qi >= 0 ? beforeHash.slice(0, qi) : beforeHash;
  const search = qi >= 0 ? beforeHash.slice(qi) : "";
  return { pathname, search, hash };
}

export function Url_parse(raw) {
  const s = String(raw);
  let pathname, searchParams, hash;
  try {
    const u = new URL(s, "http://example.invalid");
    pathname = u.pathname;
    searchParams = u.searchParams;
    hash = u.hash.length > 0 ? u.hash.slice(1) : "";
  } catch {
    const parts = parseRawParts(s);
    pathname = parts.pathname;
    searchParams = parts.search.length > 1 ? new URLSearchParams(parts.search) : null;
    hash = parts.hash;
  }
  const path = decodePercent(pathname).toWellFormed();
  const segments = [];
  for (const seg of pathname.split("/")) {
    if (seg.length > 0) segments.push(decodePercent(seg).toWellFormed());
  }
  const query = [];
  if (searchParams !== null) {
    for (const [k, v] of searchParams.entries()) {
      query.push([k.toWellFormed(), v.toWellFormed()]);
    }
  }
  return { path, segments, query, hash: hash.toWellFormed() };
}

export function Url_param(u, name) {
  for (const [k, v] of u.query) {
    if (k === name) return { tag: 1, _0: v };
  }
  return None;
}

export function Url_params(u, name) {
  const out = [];
  for (const [k, v] of u.query) {
    if (k === name) out.push(v);
  }
  return out;
}

export function Url_build(path, query = [], hash = "") {
  let out = String(path);
  if (query.length > 0) {
    const parts = [];
    for (const [k, v] of query) {
      parts.push(encodeURIComponent(String(k).toWellFormed()) + "=" + encodeURIComponent(String(v).toWellFormed()));
    }
    const qs = parts.join("&");
    const hi = out.indexOf("#");
    if (hi >= 0) {
      const before = out.slice(0, hi);
      const sep = before.includes("?") ? (before.endsWith("?") || before.endsWith("&") ? "" : "&") : "?";
      out = before + sep + qs + out.slice(hi);
    } else {
      const sep = out.includes("?") ? (out.endsWith("?") || out.endsWith("&") ? "" : "&") : "?";
      out = out + sep + qs;
    }
  }
  if (hash !== "") {
    out += "#" + String(hash);
  }
  return out;
}
