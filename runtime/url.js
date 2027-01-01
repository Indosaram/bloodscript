// URL parsing and query building for the unified Url type.
// Pure exports only (no top-level side effects) so browser bundlers drop this file when unused.
import { BsMap } from "./collections.js";
import { None, str_decode_url } from "./core.js";

export { str_decode_url };

const Some = (v) => ({ tag: 1, _0: v });
const Ok = (v) => ({ tag: 0, _0: v });
const Err = (e) => ({ tag: 1, _0: e });

let utf8;
// Percent-decodes UTF-8 without turning "+" into a space. A wrong "%" stays, and bytes that are not UTF-8 become U+FFFD.
const decodePercent = (s) => s.replace(/(?:%[0-9a-f]{2})+/gi, (run) =>
  (utf8 ??= new TextDecoder("utf-8", { ignoreBOM: true })).decode(Uint8Array.from(run.slice(1).split("%"), (h) => parseInt(h, 16))));

function buildQueryMap(searchParams) {
  const m = new BsMap();
  if (searchParams !== null) {
    for (const [k, v] of searchParams.entries()) {
      const wk = k.toWellFormed();
      if (!m.entries.has(wk)) {
        m.entries.set(wk, [wk, v.toWellFormed()]);
      }
    }
  }
  return m;
}

export function Url_parse(raw) {
  if (typeof raw !== "string" || raw.length === 0) {
    return Err("invalid url");
  }
  const isRelative =
    (raw.startsWith("/") && !raw.startsWith("//")) ||
    raw.startsWith("?") ||
    raw.startsWith("#");
  if (isRelative && (/[\x00-\x1f\x7f]/.test(raw) || raw.startsWith("/\\"))) {
    return Err("invalid url");
  }
  let u;
  try {
    u = isRelative ? new URL(raw, "http://example.invalid") : new URL(raw);
  } catch {
    return Err("invalid url");
  }
  if (isRelative && u.origin !== "http://example.invalid") {
    return Err("invalid url");
  }
  return Ok({
    protocol: isRelative ? "" : u.protocol,
    host: isRelative ? "" : u.host,
    hostname: isRelative ? "" : u.hostname,
    port: isRelative ? "" : u.port,
    pathname: u.pathname.toWellFormed(),
    search: u.search.toWellFormed(),
    hash: u.hash.toWellFormed(),
    query: buildQueryMap(u.searchParams),
  });
}

export function Url_segments(u) {
  const pathname = String(u?.pathname ?? "");
  const out = [];
  for (const seg of pathname.split("/")) {
    if (seg.length > 0) out.push(decodePercent(seg).toWellFormed());
  }
  return out;
}

export function Url_param(u, name) {
  const q = u?.query;
  if (!q) return None;
  if (q.entries instanceof Map) {
    const entry = q.entries.get(name);
    return entry !== undefined ? Some(entry[1]) : None;
  }
  if (Array.isArray(q)) {
    for (const [k, v] of q) {
      if (k === name) return Some(v);
    }
  }
  return None;
}

export function Url_params(u, name) {
  if (u?.search) {
    const out = [];
    for (const [k, v] of new URLSearchParams(u.search).entries()) {
      if (k.toWellFormed() === name) out.push(v.toWellFormed());
    }
    return out;
  }
  const q = u?.query;
  if (!q) return [];
  if (q.entries instanceof Map) {
    const entry = q.entries.get(name);
    return entry !== undefined ? [entry[1]] : [];
  }
  if (Array.isArray(q)) {
    const out = [];
    for (const [k, v] of q) {
      if (k === name) out.push(v);
    }
    return out;
  }
  return [];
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
