import { Fail, None, trap } from "./core.js";
import { BsMap } from "./collections.js";
import { BsHeaders, aborted, message } from "./services.js";
import { Json_encode, Json_decode_bytes } from "./json.js";

export { BsHeaders };

const Some = (x) => ({ tag: 1, _0: x });
const Ok = (x) => ({ tag: 0, _0: x });
const Err = (e) => ({ tag: 1, _0: e });

// BodyError constructors
const BodyError_TooLarge = (limit) => ({ tag: 0, _0: BigInt(limit) });
const BodyError_InvalidUtf8 = Object.freeze({ tag: 1 });
const BodyError_InvalidJson = (err) => ({ tag: 2, _0: err });
const BodyError_InvalidForm = (msg) => ({ tag: 3, _0: msg });
const BodyError_AlreadyConsumed = Object.freeze({ tag: 4 });
const BodyError_Io = (msg) => ({ tag: 5, _0: msg });

// HttpError constructors (Prelude: Network(str) = 0, Timeout = 1)
const HttpError_Network = (msg) => ({ tag: 0, _0: msg });
const HttpError_Timeout = Object.freeze({ tag: 1 });

// Method singletons
const Method_Get = Object.freeze({ tag: 0 });
const Method_Post = Object.freeze({ tag: 1 });
const Method_Put = Object.freeze({ tag: 2 });
const Method_Patch = Object.freeze({ tag: 3 });
const Method_Delete = Object.freeze({ tag: 4 });
const Method_Head = Object.freeze({ tag: 5 });
const Method_Options = Object.freeze({ tag: 6 });

const Body_Empty = Object.freeze({ tag: 0 });

const textEncoder = new TextEncoder();
const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });

const consumedRequests = new WeakSet();

function unwrapOption(v) {
  if (v === undefined || v === null) return undefined;
  if (v === None) return undefined;
  if (typeof v === "object" && "tag" in v) {
    if (v.tag === 0 && !("_0" in v)) return undefined;
    if (v.tag === 1 && "_0" in v) return v._0;
  }
  return v;
}

function makeBsMap(entries) {
  const m = new BsMap();
  for (const [k, v] of entries) {
    m.entries.set(k, [k, v]);
  }
  return m;
}

// ============================================================================
// 1. Lazy Native-Backed BsHeaders (defined in services.js, re-exported above)
// ============================================================================

function asBsHeaders(h) {
  return h instanceof BsHeaders ? h : new BsHeaders(h);
}

export function Headers_new() {
  return new BsHeaders(null);
}

export function Headers_from_native(raw) {
  return raw instanceof BsHeaders ? raw : new BsHeaders(raw);
}

export function Headers_from_list(pairs) {
  const h = new BsHeaders(null);
  if (!pairs) return h;
  for (const pair of pairs) {
    const name = Array.isArray(pair) ? pair[0] : pair._0;
    const value = Array.isArray(pair) ? pair[1] : pair._1;
    h.append(name, value);
  }
  return h;
}

export function Headers_get(h, name) {
  return asBsHeaders(h).get(name);
}

export function Headers_get_all(h, name) {
  return asBsHeaders(h).getAll(name);
}

export function Headers_get_set_cookie(h) {
  return asBsHeaders(h).getSetCookie();
}

export function Headers_set(h, name, value) {
  return asBsHeaders(h).set(name, value);
}

export function Headers_append(h, name, value) {
  return asBsHeaders(h).append(name, value);
}

export function Headers_delete(h, name) {
  return asBsHeaders(h).delete(name);
}

export function Headers_has(h, name) {
  return asBsHeaders(h).has(name);
}

export function Headers_entries(h) {
  return asBsHeaders(h).entries();
}

const MIME_SHORTHANDS = Object.assign(Object.create(null), {
  html: "text/html",
  json: "application/json",
  text: "text/plain",
  txt: "text/plain",
  xml: "application/xml",
  css: "text/css",
  js: "text/javascript",
  form: "application/x-www-form-urlencoded",
});

function normalizeMime(t) {
  const trimmed = String(t).trim().toLowerCase();
  if (trimmed.includes("/")) return trimmed;
  return MIME_SHORTHANDS[trimmed] ?? trimmed;
}

export function Headers_accepts(h, types) {
  if (!types || types.length === 0) return None;
  const acceptOpt = Headers_get(h, "accept");
  if (acceptOpt.tag === 0 || !acceptOpt._0.trim()) {
    return Some(types[0]);
  }

  const ranges = [];
  for (const rawPart of acceptOpt._0.split(",")) {
    const part = rawPart.trim();
    if (!part) continue;
    const segments = part.split(";");
    const mediaRange = segments[0].trim().toLowerCase();
    const slashIdx = mediaRange.indexOf("/");
    if (slashIdx <= 0) continue;
    const type = mediaRange.slice(0, slashIdx).trim();
    const subtype = mediaRange.slice(slashIdx + 1).trim();
    let q = 1.0;
    for (let i = 1; i < segments.length; i++) {
      const param = segments[i].trim();
      const eq = param.indexOf("=");
      if (eq > 0 && param.slice(0, eq).trim().toLowerCase() === "q") {
        const parsed = Number.parseFloat(param.slice(eq + 1).trim());
        if (!Number.isNaN(parsed)) {
          q = Math.max(0, Math.min(1, parsed));
        }
        break;
      }
    }
    ranges.push({ type, subtype, q });
  }

  if (ranges.length === 0) return Some(types[0]);

  let best = null;
  for (let i = 0; i < types.length; i++) {
    const original = types[i];
    const norm = normalizeMime(original);
    const slashIdx = norm.indexOf("/");
    if (slashIdx <= 0) continue;
    const cType = norm.slice(0, slashIdx);
    const cSub = norm.slice(slashIdx + 1);

    let matchedSpec = 0;
    let matchedQ = -1;
    for (const r of ranges) {
      let spec = 0;
      if (r.type === cType && r.subtype === cSub) {
        spec = 3;
      } else if (r.type === cType && r.subtype === "*") {
        spec = 2;
      } else if (r.type === "*" && r.subtype === "*") {
        spec = 1;
      }
      if (spec > matchedSpec || (spec === matchedSpec && spec > 0 && r.q > matchedQ)) {
        matchedSpec = spec;
        matchedQ = r.q;
      }
    }

    if (matchedSpec > 0 && matchedQ > 0) {
      if (
        best === null ||
        matchedQ > best.q ||
        (matchedQ === best.q && matchedSpec > best.spec)
      ) {
        best = { value: original, q: matchedQ, spec: matchedSpec };
      }
    }
  }

  return best === null ? None : Some(best.value);
}

export function headersToWeb(h) {
  const out = new Headers();
  if (!h) return out;
  for (const [k, v] of asBsHeaders(h).entries()) {
    out.append(k, v);
  }
  return out;
}

export function headersToNode(h) {
  const out = Object.create(null);
  if (!h) return out;
  const bh = asBsHeaders(h);
  const grouped = new Map();
  for (const [k, v] of bh.entries()) {
    const existing = grouped.get(k);
    if (existing) existing.push(v);
    else grouped.set(k, [v]);
  }
  for (const [k, vals] of grouped.entries()) {
    if (k === "set-cookie") {
      out[k] = vals;
    } else if (vals.length === 1) {
      out[k] = vals[0];
    } else {
      out[k] = vals;
    }
  }
  return out;
}

// ============================================================================
// 2. Method Conversions
// ============================================================================

export function Method_to_str(m) {
  if (typeof m === "string") return m.toUpperCase();
  switch (m?.tag) {
    case 0: return "GET";
    case 1: return "POST";
    case 2: return "PUT";
    case 3: return "PATCH";
    case 4: return "DELETE";
    case 5: return "HEAD";
    case 6: return "OPTIONS";
    case 7: return String(m._0);
    default: return trap(`Invalid Method tag: ${m?.tag}`);
  }
}

export function Method_from_str(s) {
  const upper = String(s).toUpperCase();
  switch (upper) {
    case "GET": return Method_Get;
    case "POST": return Method_Post;
    case "PUT": return Method_Put;
    case "PATCH": return Method_Patch;
    case "DELETE": return Method_Delete;
    case "HEAD": return Method_Head;
    case "OPTIONS": return Method_Options;
    default: return { tag: 7, _0: upper };
  }
}

// ============================================================================
// 3. Request Body Readers & Immutable Copy
// ============================================================================

async function readStreamWithLimit(stream, maxBytes) {
  if (!stream || typeof stream.getReader !== "function") {
    return Err(BodyError_Io("Invalid ReadableStream"));
  }
  if (stream.locked) {
    return Err(BodyError_AlreadyConsumed);
  }
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined || value === null) continue;
      const chunk =
        value instanceof Uint8Array
          ? value
          : value instanceof ArrayBuffer
            ? new Uint8Array(value)
            : ArrayBuffer.isView(value)
              ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
              : textEncoder.encode(String(value));
      total += chunk.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // ignore cancel errors
        }
        return Err(BodyError_TooLarge(maxBytes));
      }
      chunks.push(chunk);
    }
  } catch (err) {
    if (err && (err.name === "PayloadTooLargeError" || err.status === 413)) {
      return Err(BodyError_TooLarge(err.maxBodyBytes ?? maxBytes));
    }
    return Err(BodyError_Io(message(err)));
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore if already released
    }
  }

  if (chunks.length === 0) return Ok(new Uint8Array(0));
  if (chunks.length === 1) return Ok(chunks[0]);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return Ok(out);
}

const unwrapBody = (res) => { if (res.tag === 1) throw new Fail(res._0); return res._0; };

async function _Request_bytes(req, maxBytes = 10485760) {
  if (!req) return Err(BodyError_Io("Missing request"));
  if (consumedRequests.has(req)) {
    return Err(BodyError_AlreadyConsumed);
  }
  consumedRequests.add(req);

  const limit = Number(maxBytes);

  // Fast-fail on declared Content-Length exceeding limit
  if (req.headers) {
    const clOpt = Headers_get(req.headers, "content-length");
    if (clOpt.tag === 1) {
      const declared = Number(clOpt._0.trim());
      if (Number.isFinite(declared) && declared > limit) {
        if (req.body && req.body.tag === 3 && req.body._0 && typeof req.body._0.cancel === "function") {
          try {
            await req.body._0.cancel();
          } catch {
            // ignore
          }
        }
        return Err(BodyError_TooLarge(maxBytes));
      }
    }
  }

  const body = req.body ?? Body_Empty;
  const payload = body._0 !== undefined ? body._0 : body.value;
  switch (body.tag) {
    case 0:
    case "Empty": // Empty
      return Ok(new Uint8Array(0));
    case 1:
    case "Text": { // Text
      const str = String(payload);
      if (str.length > limit) {
        return Err(BodyError_TooLarge(maxBytes));
      }
      const encoded = textEncoder.encode(str);
      if (encoded.byteLength > limit) {
        return Err(BodyError_TooLarge(maxBytes));
      }
      return Ok(encoded);
    }
    case 2:
    case "Bytes": { // Bytes (zero-copy)
      const bytes =
        payload instanceof Uint8Array
          ? payload
          : new Uint8Array(payload);
      if (bytes.byteLength > limit) {
        return Err(BodyError_TooLarge(maxBytes));
      }
      return Ok(bytes);
    }
    case 3:
    case "Stream": // Stream
      return readStreamWithLimit(payload, limit);
    default:
      return Err(BodyError_Io(`Invalid Body tag: ${body?.tag}`));
  }
}

export async function Request_bytes(req, maxBytes = 10485760) {
  return unwrapBody(await _Request_bytes(req, maxBytes));
}

async function _Request_text(req, maxBytes = 1048576) {
  const bytesRes = await _Request_bytes(req, maxBytes);
  if (bytesRes.tag === 1) return bytesRes;
  try {
    return Ok(utf8FatalDecoder.decode(bytesRes._0));
  } catch {
    return Err(BodyError_InvalidUtf8);
  }
}

export async function Request_text(req, maxBytes = 1048576) {
  return unwrapBody(await _Request_text(req, maxBytes));
}

export async function Request_json(dJson, req, maxBytes = 1048576) {
  const bytes = await Request_bytes(req, maxBytes);
  const decoded = Json_decode_bytes(dJson, bytes);
  if (decoded.tag === 1) {
    throw new Fail(BodyError_InvalidJson(decoded._0));
  }
  return decoded._0;
}

export async function Request_form(req, maxBytes = 1048576) {
  const text = await Request_text(req, maxBytes);
  try {
    const params = new URLSearchParams(text);
    const entries = [];
    for (const [k, v] of params.entries()) {
      entries.push([k, v]);
    }
    return makeBsMap(entries);
  } catch (err) {
    throw new Fail(BodyError_InvalidForm(message(err)));
  }
}

// Linear-time O(N + M) KMP byte search (pure Uint8Array, zero Buffer, zero string conversion)
function buildKmpTable(needle) {
  const m = needle.byteLength;
  const lps = new Int32Array(m);
  let len = 0;
  for (let i = 1; i < m; i++) {
    while (len > 0 && needle[i] !== needle[len]) len = lps[len - 1];
    if (needle[i] === needle[len]) len++;
    lps[i] = len;
  }
  return lps;
}

function kmpSearch(haystack, needle, lps, fromIndex = 0) {
  const n = haystack.byteLength;
  const m = needle.byteLength;
  if (m === 0) return fromIndex;
  if (fromIndex + m > n) return -1;
  let j = 0;
  for (let i = fromIndex; i < n; i++) {
    while (j > 0 && haystack[i] !== needle[j]) j = lps[j - 1];
    if (haystack[i] === needle[j]) {
      j++;
      if (j === m) return i - m + 1;
    }
  }
  return -1;
}

function findHeaderEnd(part, maxHeaderBytes) {
  const limit = Math.min(part.byteLength, maxHeaderBytes + 4);
  for (let i = 0; i < limit; i++) {
    if (
      i + 3 < limit &&
      part[i] === 13 &&
      part[i + 1] === 10 &&
      part[i + 2] === 13 &&
      part[i + 3] === 10
    ) {
      return { headerEnd: i, bodyOffset: 4 };
    }
    if (i + 1 < limit && part[i] === 10 && part[i + 1] === 10) {
      return { headerEnd: i, bodyOffset: 2 };
    }
  }
  return null;
}

const MAX_MULTIPART_PARTS = 1000;
const MAX_MULTIPART_HEADER_BYTES = 16384;

function extractBoundary(contentType) {
  if (!contentType) return null;
  if (!contentType.toLowerCase().includes("multipart/form-data")) return null;
  const match = contentType.match(/;\s*boundary=(?:"([^"]+)"|([^\s;]+))/i);
  if (!match) return null;
  const boundary = (match[1] ?? match[2] ?? "").trim();
  return boundary.length > 0 ? boundary : null;
}

function parseContentDisposition(headerVal) {
  let name = null;
  let filename = null;
  const paramRe = /;\s*([a-zA-Z0-9_-]+)=(?:"((?:\\.|[^"\\])*)"|([^\s;]*))/g;
  let m;
  while ((m = paramRe.exec(headerVal)) !== null) {
    const key = m[1].toLowerCase();
    const val = m[2] !== undefined ? m[2].replace(/\\(.)/g, "$1") : m[3];
    if (key === "name") name = val;
    else if (key === "filename") filename = val;
  }
  return { name, filename };
}

async function _Request_multipart(req, maxBytes = 10485760) {
  if (!req || !req.headers) {
    return Err(BodyError_InvalidForm("Missing Content-Type header"));
  }
  const ctOpt = Headers_get(req.headers, "content-type");
  if (ctOpt.tag === 0) {
    return Err(BodyError_InvalidForm("Missing Content-Type header"));
  }
  const boundary = extractBoundary(ctOpt._0);
  if (!boundary) {
    return Err(BodyError_InvalidForm("Missing or invalid multipart/form-data boundary"));
  }

  const bytesRes = await _Request_bytes(req, maxBytes);
  if (bytesRes.tag === 1) return bytesRes;
  const bytes = bytesRes._0;

  const delim = textEncoder.encode(`--${boundary}`);
  const delimLen = delim.byteLength;
  const delimLps = buildKmpTable(delim);
  let pos = kmpSearch(bytes, delim, delimLps, 0);
  if (pos === -1) {
    return Err(BodyError_InvalidForm("Multipart boundary not found in body"));
  }

  const parts = [];

  while (pos !== -1) {
    let cursor = pos + delimLen;
    // Check closing boundary "--"
    if (
      cursor + 1 < bytes.byteLength &&
      bytes[cursor] === 45 &&
      bytes[cursor + 1] === 45
    ) {
      break;
    }

    if (parts.length >= MAX_MULTIPART_PARTS) {
      return Err(BodyError_InvalidForm(`Multipart body exceeds maximum of ${MAX_MULTIPART_PARTS} parts`));
    }

    // Consume boundary line ending (\r\n or \n)
    if (
      cursor + 1 < bytes.byteLength &&
      bytes[cursor] === 13 &&
      bytes[cursor + 1] === 10
    ) {
      cursor += 2;
    } else if (cursor < bytes.byteLength && bytes[cursor] === 10) {
      cursor += 1;
    } else {
      return Err(BodyError_InvalidForm("Malformed multipart boundary delimiter"));
    }

    // Find next boundary in O(N + M)
    const nextPos = kmpSearch(bytes, delim, delimLps, cursor);
    if (nextPos === -1) {
      return Err(BodyError_InvalidForm("Unterminated multipart part"));
    }

    // Strip preceding line ending (\r\n or \n) before next boundary
    let partEnd = nextPos;
    if (partEnd >= cursor + 2 && bytes[partEnd - 2] === 13 && bytes[partEnd - 1] === 10) {
      partEnd -= 2;
    } else if (partEnd >= cursor + 1 && bytes[partEnd - 1] === 10) {
      partEnd -= 1;
    }

    const part = bytes.subarray(cursor, partEnd);
    const headerInfo = findHeaderEnd(part, MAX_MULTIPART_HEADER_BYTES);
    if (!headerInfo) {
      return Err(
        BodyError_InvalidForm(
          part.byteLength > MAX_MULTIPART_HEADER_BYTES
            ? "Multipart part headers exceed maximum allowed size"
            : "Malformed multipart part headers",
        ),
      );
    }
    const { headerEnd, bodyOffset } = headerInfo;
    if (headerEnd > MAX_MULTIPART_HEADER_BYTES) {
      return Err(BodyError_InvalidForm("Multipart part headers exceed maximum allowed size"));
    }

    let headerText;
    try {
      headerText = utf8FatalDecoder.decode(part.subarray(0, headerEnd));
    } catch {
      return Err(BodyError_InvalidUtf8);
    }

    let disposition = "";
    let partContentType = null;
    for (const line of headerText.split(/\r?\n/)) {
      const colon = line.indexOf(":");
      if (colon <= 0) continue;
      const hName = line.slice(0, colon).trim().toLowerCase();
      const hVal = line.slice(colon + 1).trim();
      if (hName === "content-disposition") disposition = hVal;
      else if (hName === "content-type") partContentType = hVal;
    }

    const { name, filename } = parseContentDisposition(disposition);
    if (!name) {
      return Err(BodyError_InvalidForm("Multipart part missing Content-Disposition name"));
    }

    // Zero-copy subarray of binary payload matching Prelude MultipartPart
    const partBody = part.subarray(headerEnd + bodyOffset);
    parts.push({
      name,
      filename: filename !== null ? Some(filename) : None,
      content_type: partContentType !== null ? Some(partContentType) : None,
      data: partBody,
    });

    pos = nextPos;
  }

  return Ok(parts);
}

export async function Request_multipart(req, maxBytes = 10485760) {
  return unwrapBody(await _Request_multipart(req, maxBytes));
}

export function Request_with_body(req, body) {
  return { ...req, body };
}

export function Request_origin(req) {
  return extractRequestOrigin(req?.url) ?? "";
}

export function Request_is_secure(req) {
  const origin = extractRequestOrigin(req?.url);
  return Boolean(origin && origin.startsWith("https://"));
}

// ============================================================================
// 4. Response Constructors & Immutable Modifiers
// ============================================================================

export function Response_text(status, body) {
  const headers = Headers_new();
  headers.set("content-type", "text/plain; charset=utf-8");
  return { status, headers, body: { tag: 1, _0: String(body) } };
}

export function Response_html(status, body) {
  const headers = Headers_new();
  headers.set("content-type", "text/html; charset=utf-8");
  return { status, headers, body: { tag: 1, _0: String(body) } };
}

export function Response_json(dJson, status, value) {
  const headers = Headers_new();
  headers.set("content-type", "application/json; charset=utf-8");
  const encoded = Json_encode(dJson, value);
  return { status, headers, body: { tag: 1, _0: encoded } };
}

export function Response_bytes(status, contentType, bytes) {
  const headers = Headers_new();
  headers.set("content-type", String(contentType));
  const payload = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return { status, headers, body: { tag: 2, _0: payload } };
}

export function Response_stream(status, contentType, stream) {
  const headers = Headers_new();
  headers.set("content-type", String(contentType));
  return { status, headers, body: { tag: 3, _0: stream } };
}

export function Response_redirect(status, location) {
  const headers = Headers_new();
  headers.set("location", String(location));
  return { status, headers, body: Body_Empty };
}

export function Response_empty(status) {
  return { status, headers: Headers_new(), body: Body_Empty };
}

export function Response_with_header(res, name, value) {
  const headers = asBsHeaders(res.headers).clone();
  headers.set(name, value);
  return { ...res, headers };
}

export function Response_append_header(res, name, value) {
  const headers = asBsHeaders(res.headers).clone();
  headers.append(name, value);
  return { ...res, headers };
}

export function Response_with_cookie(res, cookie) {
  const formatted = typeof cookie === "string" ? cookie : SetCookie_format(cookie);
  return Response_append_header(res, "set-cookie", formatted);
}

// ============================================================================
// 5. Cookies, CSRF, CORS, CSP
// ============================================================================

export function Cookie_parse_header(header) {
  if (!header || typeof header !== "string") {
    return makeBsMap([]);
  }
  const seen = new Set();
  const entries = [];
  for (const rawPair of header.split(";")) {
    const eq = rawPair.indexOf("=");
    if (eq <= 0) continue;
    const name = rawPair.slice(0, eq).trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    let val = rawPair.slice(eq + 1).trim();
    if (val.length >= 2 && val[0] === '"' && val[val.length - 1] === '"') {
      val = val.slice(1, -1);
    }
    if (val.includes("%")) {
      try {
        val = decodeURIComponent(val);
      } catch {
        // Keep raw value on malformed percent-encoding
      }
    }
    entries.push([name, val]);
  }
  return makeBsMap(entries);
}

const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const COOKIE_ATTR_BAD_RE = /[\x00-\x1f\x7f;]/;
const COOKIE_DOMAIN_BAD_RE = /[\x00-\x1f\x7f;\s]/;

function formatSameSite(raw) {
  if (raw === undefined || raw === null || raw === None) return null;
  let ss = raw;
  // Unwrap Option<SameSite> = Some({ tag: 0|1|2 })
  if (
    typeof ss === "object" &&
    ss.tag === 1 &&
    typeof ss._0 === "object" &&
    ss._0 !== null &&
    "tag" in ss._0
  ) {
    ss = ss._0;
  }
  if (typeof ss === "string") {
    const lower = ss.toLowerCase();
    if (lower === "strict") return "Strict";
    if (lower === "lax") return "Lax";
    if (lower === "none") return "None";
    return null;
  }
  // Prelude: enum SameSite { Strict = 0, Lax = 1, None = 2 }
  switch (ss.tag) {
    case 0: return "Strict";
    case 1: return "Lax";
    case 2: return "None";
    default: return null;
  }
}

export function SetCookie_for_request(req, name, value, maxAge = None) {
  return {
    name: String(name ?? ""),
    value: String(value ?? ""),
    http_only: true,
    secure: Request_is_secure(req),
    same_site: { tag: 1 }, // SameSite.Lax
    path: "/",
    max_age: maxAge === undefined || maxAge === null ? None : maxAge,
  };
}

export function SetCookie_format(c) {
  if (!c || typeof c.name !== "string" || !COOKIE_NAME_RE.test(c.name)) {
    trap("cookie", "invalid cookie name");
  }
  const value = String(c.value ?? "");
  if (COOKIE_ATTR_BAD_RE.test(value)) {
    trap("cookie", "invalid cookie value");
  }
  const parts = [`${c.name}=${value}`];
  const path = unwrapOption(c.path);
  if (path !== undefined) {
    const pathStr = String(path);
    if (COOKIE_ATTR_BAD_RE.test(pathStr)) trap("cookie", "invalid cookie path");
    parts.push(`Path=${pathStr}`);
  }
  const domain = unwrapOption(c.domain);
  if (domain !== undefined) {
    const domainStr = String(domain);
    if (!domainStr || COOKIE_DOMAIN_BAD_RE.test(domainStr)) trap("cookie", "invalid cookie domain");
    parts.push(`Domain=${domainStr}`);
  }
  const maxAge = unwrapOption(c.max_age);
  if (maxAge !== undefined) {
    const n = Number(maxAge);
    if (!Number.isFinite(n)) trap("cookie", "invalid cookie max_age");
    parts.push(`Max-Age=${Math.trunc(n)}`);
  }
  const expires = unwrapOption(c.expires);
  if (expires !== undefined) {
    const expStr = expires instanceof Date ? expires.toUTCString() : String(expires);
    if (COOKIE_ATTR_BAD_RE.test(expStr)) trap("cookie", "invalid cookie expires");
    parts.push(`Expires=${expStr}`);
  }
  if (unwrapOption(c.http_only)) parts.push("HttpOnly");
  if (unwrapOption(c.secure)) parts.push("Secure");
  const sameSite = formatSameSite(c.same_site);
  if (sameSite !== null) parts.push(`SameSite=${sameSite}`);
  if (unwrapOption(c.partitioned)) parts.push("Partitioned");
  return parts.join("; ");
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function normalizeOrigin(urlStr) {
  try {
    const u = new URL(urlStr);
    if (u.origin === "null") return null;
    return u.origin.toLowerCase();
  } catch {
    return null;
  }
}

function extractRequestOrigin(reqUrl) {
  if (!reqUrl) return null;
  if (typeof reqUrl === "string") return normalizeOrigin(reqUrl);
  if (typeof reqUrl === "object") {
    if (typeof reqUrl.href === "string") return normalizeOrigin(reqUrl.href);
    const protoRaw = reqUrl.protocol ?? reqUrl.scheme;
    const hostRaw =
      reqUrl.host ||
      (reqUrl.hostname
        ? (reqUrl.port ? `${reqUrl.hostname}:${reqUrl.port}` : reqUrl.hostname)
        : "");
    if (typeof protoRaw === "string" && protoRaw && typeof hostRaw === "string" && hostRaw) {
      const proto = protoRaw.endsWith(":") ? protoRaw : `${protoRaw}:`;
      return normalizeOrigin(`${proto}//${hostRaw}`);
    }
  }
  return null;
}

export function Csrf_check(req, expectedOrigin) {
  if (!req) return false;
  const method = Method_to_str(req.method ?? Method_Get);
  if (SAFE_METHODS.has(method)) return true;

  const headers = asBsHeaders(req.headers);
  const expected = unwrapOption(expectedOrigin);
  const expectedNorm = expected !== undefined ? normalizeOrigin(expected) : null;
  if (expected !== undefined && expectedNorm === null) return false;

  // Layer 1: Sec-Fetch-Site (modern browser defense)
  const sfsOpt = headers.get("sec-fetch-site");
  let sfsTrusted = false;
  if (sfsOpt.tag === 1) {
    const sfs = sfsOpt._0.trim().toLowerCase();
    if (sfs === "same-origin" || sfs === "none") {
      sfsTrusted = true;
    } else {
      // Reject "cross-site", "same-site", or unknown values
      return false;
    }
  }

  // Always compare full origin (protocol + host + port), never host-only downgrade
  const reqOrigin = extractRequestOrigin(req.url);

  const matchesTarget = (candidateUrl) => {
    const candOrigin = normalizeOrigin(candidateUrl);
    if (candOrigin === null) return false;
    if (expectedNorm !== null) return candOrigin === expectedNorm;
    if (reqOrigin !== null) return candOrigin === reqOrigin;
    return false;
  };

  // Layer 2: Origin header check
  const originOpt = headers.get("origin");
  if (originOpt.tag === 1) {
    const originVal = originOpt._0.trim();
    if (!originVal || originVal.toLowerCase() === "null") return false;
    return matchesTarget(originVal);
  }

  // Fallback: Referer header check
  const refererOpt = headers.get("referer");
  if (refererOpt.tag === 1) {
    const refVal = refererOpt._0.trim();
    if (!refVal) return false;
    return matchesTarget(refVal);
  }

  // Neither Origin nor Referer present: allow only if Sec-Fetch-Site explicitly attested same-origin/none
  return sfsTrusted;
}

export function Csrf_check_same_origin(req) {
  return Csrf_check(req);
}

export function Cors_headers(req, config = {}) {
  const out = Headers_new();
  if (!req || !req.headers) return out;
  const originOpt = Headers_get(req.headers, "origin");
  if (originOpt.tag === 0 || !originOpt._0.trim()) return out;
  const origin = originOpt._0.trim();
  if (/[\x00-\x1f\x7f]/.test(origin)) return out;

  const allowOrigins = config.allow_origins ?? config.origins ?? ["*"];
  const allowMethods = config.allow_methods ?? config.methods ?? [
    "GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS",
  ];
  const allowHeaders = config.allow_headers ?? config.headers ?? [
    "Content-Type", "Authorization",
  ];
  const exposeHeaders = config.expose_headers ?? [];
  const allowCredentials = Boolean(config.allow_credentials ?? config.credentials ?? false);
  const maxAge = unwrapOption(config.max_age);

  const hasWildcard = allowOrigins.includes("*");
  const isNullOrigin = origin.toLowerCase() === "null";
  const exactMatch =
    origin !== "*" &&
    (isNullOrigin ? allowOrigins.includes("null") : allowOrigins.includes(origin));

  // Block "null" origin unless explicitly listed; never match "null" via "*"
  if (isNullOrigin && !exactMatch) return out;

  // Never reflect arbitrary origin when allow_credentials is true and origin is not an exact match
  if (allowCredentials) {
    if (!exactMatch) return out;
    out.set("access-control-allow-origin", origin);
    out.append("vary", "Origin");
    out.set("access-control-allow-credentials", "true");
  } else if (exactMatch) {
    out.set("access-control-allow-origin", origin);
    out.append("vary", "Origin");
  } else if (hasWildcard) {
    out.set("access-control-allow-origin", "*");
  } else {
    return out;
  }

  if (exposeHeaders.length > 0) {
    out.set("access-control-expose-headers", exposeHeaders.join(", "));
  }

  const method = Method_to_str(req.method ?? Method_Get);
  const isPreflight =
    method === "OPTIONS" || Headers_has(req.headers, "access-control-request-method");

  if (isPreflight) {
    if (allowMethods.length > 0) {
      out.set("access-control-allow-methods", allowMethods.join(", "));
    }
    if (allowHeaders.includes("*")) {
      const reqHeadersOpt = Headers_get(req.headers, "access-control-request-headers");
      if (reqHeadersOpt.tag === 1 && reqHeadersOpt._0.trim() && !/[\x00-\x1f\x7f]/.test(reqHeadersOpt._0)) {
        out.set("access-control-allow-headers", reqHeadersOpt._0);
        out.append("vary", "Access-Control-Request-Headers");
      } else {
        out.set("access-control-allow-headers", "*");
      }
    } else if (allowHeaders.length > 0) {
      out.set("access-control-allow-headers", allowHeaders.join(", "));
    }
    if (maxAge !== undefined) {
      out.set("access-control-max-age", String(Math.trunc(Number(maxAge))));
    }
  }

  return out;
}

const CSP_DIRECTIVE_NAME_RE = /^[A-Za-z0-9-]+$/;
const CSP_NONCE_RE = /^[A-Za-z0-9+/=_-]+$/;
const CSP_VALUE_BAD_RE = /[\x00-\x08\x0a-\x1f\x7f;,]/;

export function Csp_build(directives, nonce) {
  if (!directives) return "";
  const nonceVal = unwrapOption(nonce);
  let nonceToken = null;
  if (nonceVal !== undefined && nonceVal !== "") {
    if (typeof nonceVal !== "string" || !CSP_NONCE_RE.test(nonceVal)) {
      trap("csp", "invalid CSP nonce");
    }
    nonceToken = `'nonce-${nonceVal}'`;
  }

  let entries;
  if (Array.isArray(directives)) {
    entries = directives.map((p) => (Array.isArray(p) ? [p[0], p[1]] : [p._0, p._1]));
  } else if (directives instanceof BsMap) {
    entries = Array.from(directives.entries.values());
  } else if (typeof directives.entries === "function") {
    entries = Array.from(directives.entries());
  } else {
    entries = Object.entries(directives);
  }

  const parts = [];
  for (const [rawName, rawVals] of entries) {
    const name = String(rawName).trim();
    if (!name || !CSP_DIRECTIVE_NAME_RE.test(name)) {
      trap("csp", `invalid CSP directive name: ${String(rawName)}`);
    }
    const lowerName = name.toLowerCase();

    const tokens = [];
    const pushValue = (val) => {
      const str = String(val);
      if (CSP_VALUE_BAD_RE.test(str)) {
        trap("csp", `invalid CSP directive value for ${name}`);
      }
      const trimmed = str.trim();
      if (!trimmed) return;
      for (const tok of trimmed.split(/[ \t]+/)) {
        if (tok) tokens.push(tok);
      }
    };

    if (Array.isArray(rawVals)) {
      for (let i = 0; i < rawVals.length; i++) pushValue(rawVals[i]);
    } else if (rawVals !== undefined && rawVals !== null) {
      pushValue(rawVals);
    }

    let hasNone = false;
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].toLowerCase() === "'none'") {
        hasNone = true;
        break;
      }
    }

    const resolved = [];
    let hasNonce = false;
    for (const item of tokens) {
      if (nonceToken && !hasNone && (item === "'nonce'" || item === "{nonce}")) {
        resolved.push(nonceToken);
        hasNonce = true;
      } else {
        if (item.toLowerCase().startsWith("'nonce-")) hasNonce = true;
        resolved.push(item);
      }
    }

    if (
      nonceToken &&
      !hasNonce &&
      !hasNone &&
      (lowerName === "script-src" || lowerName === "style-src")
    ) {
      resolved.push(nonceToken);
    }

    parts.push(resolved.length > 0 ? `${name} ${resolved.join(" ")}` : name);
  }

  return parts.join("; ");
}

// ============================================================================
// 6. WinterCG HTTP Client
// ============================================================================

function normalizeClientBody(body) {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return body;
  if (typeof body === "object" && "tag" in body) {
    switch (body.tag) {
      case 0: return undefined; // Empty
      case 1: return String(body._0); // Text
      case 2: return body._0 instanceof Uint8Array ? body._0 : new Uint8Array(body._0); // Bytes
      case 3: return body._0; // Stream
      default: return trap(`Invalid Body tag: ${body.tag}`);
    }
  }
  return body;
}

export function createHttpClient({ fetch: fetchImpl = globalThis.fetch, httpTimeoutMs = 30000 } = {}) {
  async function send(req) {
    if (!req || typeof req.url !== "string") {
      throw new Fail(HttpError_Network(`Invalid URL: ${String(req?.url ?? "")}`));
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(req.url);
    } catch {
      throw new Fail(HttpError_Network(`Invalid URL: ${req.url}`));
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new Fail(HttpError_Network(`Unsupported URL protocol: ${req.url}`));
    }

    if (typeof fetchImpl !== "function") {
      throw new Fail(HttpError_Network("No fetch implementation available"));
    }

    const reqSignal = unwrapOption(req.signal);
    if (reqSignal?.aborted) {
      const err = new Fail(HttpError_Network("Request aborted"));
      err[aborted] = true;
      throw err;
    }

    const method = Method_to_str(req.method ?? Method_Get);
    const init = { method };

    if (req.headers) {
      init.headers = headersToWeb(req.headers);
    }

    if (method !== "GET" && method !== "HEAD") {
      const normalized = normalizeClientBody(req.body);
      if (normalized !== undefined) {
        init.body = normalized;
        if (req.body && typeof req.body === "object" && req.body.tag === 3) {
          init.duplex = "half";
        }
      }
    }

    const credentials = unwrapOption(req.credentials);
    if (credentials !== undefined) init.credentials = credentials;

    const redirect = unwrapOption(req.redirect);
    if (redirect !== undefined) init.redirect = redirect;

    const timeoutMs = unwrapOption(req.timeout_ms) ?? httpTimeoutMs;
    const maxBytes = unwrapOption(req.max_bytes ?? req.max_response_bytes);

    const controller = new AbortController();
    init.signal = controller.signal;

    let timedOut = false;
    let timer = null;
    const onExternalAbort = () => controller.abort();

    if (reqSignal) {
      reqSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
    if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
    }

    try {
      const rawRes = await fetchImpl(parsedUrl.toString(), init);
      const lazyHeaders = Headers_from_native(rawRes.headers);

      let bytes;
      if (maxBytes !== undefined) {
        const limit = Number(maxBytes);
        const clOpt = lazyHeaders.get("content-length");
        if (clOpt.tag === 1) {
          const declared = Number(clOpt._0.trim());
          if (Number.isFinite(declared) && declared > limit) {
            try {
              await rawRes.body?.cancel();
            } catch {
              // ignore
            }
            throw new Fail(HttpError_Network(`Response body exceeds limit of ${limit} bytes`));
          }
        }
        if (rawRes.body && typeof rawRes.body.getReader === "function") {
          const streamRes = await readStreamWithLimit(rawRes.body, limit);
          if (streamRes.tag === 1) {
            if (streamRes._0.tag === 0) {
              throw new Fail(HttpError_Network(`Response body exceeds limit of ${limit} bytes`));
            }
            throw new Fail(HttpError_Network(streamRes._0._0 ?? "Failed reading response body"));
          }
          bytes = streamRes._0;
        } else {
          const ab = await rawRes.arrayBuffer();
          bytes = new Uint8Array(ab);
          if (bytes.byteLength > limit) {
            throw new Fail(HttpError_Network(`Response body exceeds limit of ${limit} bytes`));
          }
        }
      } else {
        const ab = await rawRes.arrayBuffer();
        bytes = new Uint8Array(ab);
      }

      return {
        status: rawRes.status,
        headers: lazyHeaders,
        body: { tag: 2, _0: bytes },
      };
    } catch (err) {
      if (err instanceof Fail) throw err;
      if (timedOut) throw new Fail(HttpError_Timeout);
      if (reqSignal?.aborted || err?.name === "AbortError") {
        const fail = new Fail(HttpError_Network("Request aborted"));
        fail[aborted] = true;
        throw fail;
      }
      throw new Fail(HttpError_Network(message(err)));
    } finally {
      if (timer !== null) clearTimeout(timer);
      if (reqSignal) reqSignal.removeEventListener("abort", onExternalAbort);
    }
  }

  function get(url) {
    return send({
      method: Method_Get,
      url,
      headers: Headers_new(),
      body: Body_Empty,
    });
  }

  function post(url, body) {
    let normalizedBody = Body_Empty;
    if (body !== undefined && body !== null) {
      if (typeof body === "string") normalizedBody = { tag: 1, _0: body };
      else if (body instanceof Uint8Array) normalizedBody = { tag: 2, _0: body };
      else if (typeof body === "object" && "tag" in body) normalizedBody = body;
      else normalizedBody = { tag: 1, _0: String(body) };
    }
    return send({
      method: Method_Post,
      url,
      headers: Headers_new(),
      body: normalizedBody,
    });
  }

  return { send, get, post };
}
