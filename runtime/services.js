// Services that work wherever fetch and timers do, and the browser's own.
import { Fail, None, trap } from "./core.js";
import { adopt, batch } from "./ui.js";

export const message = (e) => String(e?.message ?? e);
// Internal symbols so renderToStream can abort open GET/HEAD requests without changing std$Http's shape.
export const abortSignal = /*#__PURE__*/ Symbol("bls.abortSignal");
export const aborted = /*#__PURE__*/ Symbol("bls.aborted");
export const waitUntilSym = /*#__PURE__*/ Symbol("bls.waitUntil");

const Some = (x) => ({ tag: 1, _0: x });

// Browsers ignore control characters and spaces when they read a scheme.
export const checkUrl = (url) => {
  const raw = String(url);
  if (/^(?:javascript|vbscript|data):/i.test(raw.replace(/[\u0000-\u0020\u007f-\u00a0]+/g, ""))) trap("panic", "refused URL " + raw);
  return raw;
};

export const stdUnsafeJs = () => ({ eval: (c) => String((0, eval)(c)).toWellFormed() });
export const withUnsafeJs = (ctx) => Object.freeze({ ...ctx, std$UnsafeJs: stdUnsafeJs() });

const isWebHeaders = (raw) =>
  raw !== null &&
  typeof raw === "object" &&
  typeof raw.get === "function" &&
  typeof raw.has === "function" &&
  typeof raw.entries === "function";

const lookupPlainObjectHeader = (raw, name, lower) => {
  if (Object.prototype.hasOwnProperty.call(raw, lower)) return raw[lower];
  if (name !== lower && Object.prototype.hasOwnProperty.call(raw, name)) return raw[name];
  for (const key of Object.keys(raw)) {
    if (key.toLowerCase() === lower) return raw[key];
  }
  return undefined;
};

export class BsHeaders {
  constructor(raw = null) {
    if (raw instanceof BsHeaders) {
      this._raw = raw._raw;
      this._isWeb = raw._isWeb;
      if (raw._map !== null) {
        const cloned = new Map();
        for (const [k, vals] of raw._map.entries()) cloned.set(k, vals.slice());
        this._map = cloned;
      } else {
        this._map = null;
      }
      return;
    }
    this._raw = raw ?? null;
    this._isWeb = isWebHeaders(this._raw);
    this._map = null;
  }

  get isMaterialized() {
    return this._map !== null;
  }

  _materialize() {
    if (this._map !== null) return this._map;
    const map = new Map();
    const raw = this._raw;
    if (raw !== null) {
      if (this._isWeb) {
        const hasGetSetCookie = typeof raw.getSetCookie === "function";
        for (const [k, v] of raw.entries()) {
          const lower = k.toLowerCase();
          if (hasGetSetCookie && lower === "set-cookie") continue;
          const existing = map.get(lower);
          if (existing) existing.push(String(v));
          else map.set(lower, [String(v)]);
        }
        if (hasGetSetCookie) {
          const cookies = raw.getSetCookie();
          if (cookies && cookies.length > 0) map.set("set-cookie", cookies.map(String));
        }
      } else if (typeof raw === "object") {
        for (const key of Object.keys(raw)) {
          const val = raw[key];
          if (val === undefined) continue;
          const lower = key.toLowerCase();
          const existing = map.get(lower);
          if (Array.isArray(val)) {
            if (val.length === 0) continue;
            if (existing) {
              for (const item of val) existing.push(String(item));
            } else {
              map.set(lower, val.map(String));
            }
          } else {
            if (existing) existing.push(String(val));
            else map.set(lower, [String(val)]);
          }
        }
      }
    }
    this._map = map;
    this._raw = null;
    this._isWeb = false;
    return map;
  }

  clone() {
    return new BsHeaders(this);
  }

  get(name) {
    const lower = String(name).toLowerCase();
    if (this._map !== null) {
      const vals = this._map.get(lower);
      if (!vals || vals.length === 0) return None;
      return Some(vals.length === 1 ? vals[0] : vals.join(", "));
    }
    if (this._raw === null) return None;
    if (this._isWeb) {
      const v = this._raw.get(name);
      return v === null ? None : Some(v);
    }
    const v = lookupPlainObjectHeader(this._raw, String(name), lower);
    if (v === undefined) return None;
    if (Array.isArray(v)) return v.length === 0 ? None : Some(v.join(", "));
    return Some(String(v));
  }

  getAll(name) {
    const lower = String(name).toLowerCase();
    if (this._map !== null) {
      const vals = this._map.get(lower);
      return vals ? vals.slice() : [];
    }
    if (this._raw === null) return [];
    if (this._isWeb) {
      if (lower === "set-cookie" && typeof this._raw.getSetCookie === "function") {
        return this._raw.getSetCookie().map(String);
      }
      const v = this._raw.get(name);
      return v === null ? [] : [v];
    }
    const v = lookupPlainObjectHeader(this._raw, String(name), lower);
    if (v === undefined) return [];
    if (Array.isArray(v)) return v.map(String);
    return [String(v)];
  }

  getSetCookie() {
    return this.getAll("set-cookie");
  }

  set(name, value) {
    const map = this._materialize();
    map.set(String(name).toLowerCase(), [String(value)]);
    return this;
  }

  append(name, value) {
    const map = this._materialize();
    const lower = String(name).toLowerCase();
    const existing = map.get(lower);
    if (existing) existing.push(String(value));
    else map.set(lower, [String(value)]);
    return this;
  }

  delete(name) {
    const map = this._materialize();
    map.delete(String(name).toLowerCase());
    return this;
  }

  has(name) {
    const lower = String(name).toLowerCase();
    if (this._map !== null) {
      const vals = this._map.get(lower);
      return vals !== undefined && vals.length > 0;
    }
    if (this._raw === null) return false;
    if (this._isWeb) return this._raw.has(name);
    const v = lookupPlainObjectHeader(this._raw, String(name), lower);
    if (v === undefined) return false;
    if (Array.isArray(v)) return v.length > 0;
    return true;
  }

  entries() {
    const out = [];
    if (this._map !== null) {
      for (const [k, vals] of this._map.entries()) {
        for (const v of vals) out.push([k, v]);
      }
      return out;
    }
    if (this._raw === null) return out;
    if (this._isWeb) {
      const hasGetSetCookie = typeof this._raw.getSetCookie === "function";
      for (const [k, v] of this._raw.entries()) {
        const lower = k.toLowerCase();
        if (hasGetSetCookie && lower === "set-cookie") continue;
        out.push([lower, String(v)]);
      }
      if (hasGetSetCookie) {
        for (const c of this._raw.getSetCookie()) out.push(["set-cookie", String(c)]);
      }
      return out;
    }
    for (const key of Object.keys(this._raw)) {
      const val = this._raw[key];
      if (val === undefined) continue;
      const lower = key.toLowerCase();
      if (Array.isArray(val)) {
        for (const item of val) out.push([lower, String(item)]);
      } else {
        out.push([lower, String(val)]);
      }
    }
    return out;
  }
}

function readHeaders(h) {
  const out = [];
  if (!h) return out;
  const sc = h.getSetCookie?.();
  if (h.entries) for (const [k, v] of h.entries()) {
    const l = k.toLowerCase();
    if (!sc || l !== "set-cookie") out.push([l, String(v).toWellFormed()]);
  }
  if (sc) for (const c of sc) out.push(["set-cookie", String(c).toWellFormed()]);
  return out;
}

export function Response_header(res, name) {
  if (!res?.headers) return None;
  if (res.headers instanceof BsHeaders) return res.headers.get(name);
  const want = String(name).toLowerCase();
  for (const [k, v] of res.headers) {
    if (k.toLowerCase() === want) return Some(v);
  }
  return None;
}

const METHOD_NAMES = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

const toMethodStr = (m) => {
  if (m == null) return "GET";
  if (typeof m === "string") return m.toUpperCase();
  if (typeof m === "object" && typeof m.tag === "number") {
    if (m.tag >= 0 && m.tag < 7) return METHOD_NAMES[m.tag];
    if (m.tag === 7) return String(m._0);
  }
  return trap("http", `Invalid Method tag: ${m?.tag}`);
};

const toBodyInit = (b) => {
  if (b == null) return { body: undefined, duplex: false };
  if (typeof b === "string" || b instanceof Uint8Array) return { body: b, duplex: false };
  if (typeof b === "object" && "tag" in b) {
    switch (b.tag) {
      case 0: return { body: undefined, duplex: false };
      case 1: return { body: String(b._0), duplex: false };
      case 2: return { body: b._0 instanceof Uint8Array ? b._0 : new Uint8Array(b._0), duplex: false };
      case 3: return { body: b._0, duplex: true };
      default: return trap("http", `Invalid Body tag: ${b.tag}`);
    }
  }
  return { body: b, duplex: false };
};

const unwrapOpt = (v) =>
  v != null && typeof v === "object" && "tag" in v ? (v.tag === 1 ? v._0 : undefined) : v;

const toHeaders = (h) => {
  if (!h) return undefined;
  if (h instanceof Headers) return h;
  const out = new Headers();
  if (h instanceof BsHeaders) {
    for (const [k, v] of h.entries()) out.append(k, v);
    return out;
  }
  if (h instanceof Map || Array.isArray(h)) {
    for (const pair of h) {
      const k = Array.isArray(pair) ? pair[0] : pair._0;
      const v = Array.isArray(pair) ? pair[1] : pair._1;
      out.append(String(k), String(v));
    }
    return out;
  }
  if (typeof h.entries === "function") {
    for (const [k, v] of h.entries()) out.append(String(k), String(v));
    return out;
  }
  for (const [k, v] of Object.entries(h)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) out.append(String(k), String(v[i]));
    } else {
      out.append(String(k), String(v));
    }
  }
  return out;
};

const DEFAULT_MAX_RESPONSE_BYTES = 50 * 1024 * 1024;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;

function isAllowedOutboundUrl(url) {
  const raw = String(url ?? "");
  if (CONTROL_CHAR_RE.test(raw)) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/\\")) return false;
  const m = SCHEME_RE.exec(trimmed);
  if (!m) return true;
  const proto = m[1].toLowerCase();
  if (proto !== "http" && proto !== "https") return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function checkContentLengthLimit(r, maxBytes) {
  const clRaw = typeof r?.headers?.get === "function" ? r.headers.get("content-length") : null;
  if (clRaw !== null && clRaw !== undefined) {
    const cl = Number(String(clRaw).trim());
    if (Number.isFinite(cl) && cl > maxBytes) {
      r?.body?.cancel?.().catch?.(() => {});
      throw new Fail({ tag: 0, _0: "response too large" });
    }
  }
}

async function readStreamBytesLimited(stream, maxBytes) {
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  let te = null;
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
              : (te ??= new TextEncoder()).encode(String(value));
      total += chunk.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {}
        throw new Fail({ tag: 0, _0: "response too large" });
      }
      chunks.push(chunk);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let off = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], off);
    off += chunks[i].byteLength;
  }
  return out;
}

async function readResponseBytesLimited(r, maxBytes) {
  checkContentLengthLimit(r, maxBytes);
  if (r?.body && typeof r.body.getReader === "function") {
    return await readStreamBytesLimited(r.body, maxBytes);
  }
  let bytes;
  if (typeof r.arrayBuffer === "function") {
    bytes = new Uint8Array(await r.arrayBuffer());
  } else {
    bytes = new TextEncoder().encode((await r.text()).toWellFormed());
  }
  if (bytes.byteLength > maxBytes) {
    throw new Fail({ tag: 0, _0: "response too large" });
  }
  return bytes;
}

async function readResponseTextLimited(r, maxBytes) {
  checkContentLengthLimit(r, maxBytes);
  if (r?.body && typeof r.body.getReader === "function") {
    const bytes = await readStreamBytesLimited(r.body, maxBytes);
    return new TextDecoder().decode(bytes).toWellFormed();
  }
  const text = (await r.text()).toWellFormed();
  if (text.length > maxBytes || (text.length * 3 > maxBytes && new TextEncoder().encode(text).byteLength > maxBytes)) {
    throw new Fail({ tag: 0, _0: "response too large" });
  }
  return text;
}

const makeHttpBase = (fetchImpl, ms, outer, maxBytes = DEFAULT_MAX_RESPONSE_BYTES) => {
  const run = async (url, init, timeoutMs = ms, read, sig) => {
    if (!isAllowedOutboundUrl(url)) {
      throw new Fail({ tag: 0, _0: "unsupported url protocol" });
    }
    const to = timeoutMs > 0 && Number.isFinite(timeoutMs) ? AbortSignal.timeout(timeoutMs) : undefined;
    const signal = sig && to ? AbortSignal.any([sig, to]) : (sig ?? to);
    let res, off;
    try {
      const w = Promise.resolve(fetchImpl(url, signal ? { ...init, signal } : (init ?? {}))).then((r) => (res = r, read ? read(r) : r));
      if (!signal) return await w;
      w.catch(() => {});
      if (signal.aborted) throw signal.reason;
      return await Promise.race([w, new Promise((_, rej) => { off = () => rej(signal.reason); signal.addEventListener("abort", off, { once: true }); })]);
    } catch (e) {
      if (signal?.aborted) res?.body?.cancel?.().catch?.(() => {});
      if (e instanceof Fail) throw e;
      const err = new Fail(to?.aborted ? { tag: 1 } : { tag: 0, _0: message(e) });
      if (sig?.aborted && !to?.aborted) err[aborted] = true;
      throw err;
    } finally {
      if (off) signal.removeEventListener("abort", off);
    }
  };
  const readResp = async (r) => ({ status: r.status, body: await readResponseTextLimited(r, maxBytes), headers: readHeaders(r.headers), status_text: String(r.statusText ?? "").toWellFormed() });
  const req = (m, url, headers, body, sig) => {
    m = String(m || "GET").toUpperCase();
    const init = { method: m };
    if (body) init.body = body;
    if (headers?.length) try { const h = new Headers(); for (const [k, v] of headers) h.append(k, v); init.headers = h; } catch (e) { return Promise.reject(new Fail({ tag: 0, _0: message(e) })); }
    return run(url, init, ms, readResp, m === "GET" || m === "HEAD" ? sig : null);
  };
  const mk = (sig) => ({ get: (u) => req("GET", u, 0, 0, sig), post: (u, b) => req("POST", u, 0, b), request: (m, u, h, b) => req(m, u, h, b, sig) });
  return { run, svc: { [abortSignal]: mk, ...mk(outer) } };
};

const makeHttp = (fetchImpl, ms, outer, defaultMaxBytes = DEFAULT_MAX_RESPONSE_BYTES) => {
  const { run, svc } = makeHttpBase(fetchImpl, ms, outer, defaultMaxBytes);
  const send = async (req) => {
    const m = toMethodStr(req?.method);
    const init = { method: m };
    if (req?.headers) {
      try {
        init.headers = toHeaders(req.headers);
      } catch (e) {
        throw new Fail({ tag: 0, _0: message(e) });
      }
    }
    if (m !== "GET" && m !== "HEAD") {
      const { body, duplex } = toBodyInit(req?.body);
      if (body !== undefined) {
        init.body = body;
        if (duplex) init.duplex = "half";
      }
    }
    const reqRedirect = unwrapOpt(req?.redirect);
    if (reqRedirect !== undefined && reqRedirect !== null) init.redirect = String(reqRedirect);
    const reqCredentials = unwrapOpt(req?.credentials);
    if (reqCredentials !== undefined && reqCredentials !== null) init.credentials = String(reqCredentials);
    const reqSignal = unwrapOpt(req?.signal);
    const combinedSig = reqSignal && outer ? AbortSignal.any([outer, reqSignal]) : (reqSignal ?? outer);
    const reqTimeout = unwrapOpt(req?.timeout_ms);
    const timeoutMs = typeof reqTimeout === "number" ? reqTimeout : ms;
    const rawMax = unwrapOpt(req?.max_bytes ?? req?.max_response_bytes);
    const parsedMax = typeof rawMax === "bigint" ? Number(rawMax) : rawMax;
    const limit = typeof parsedMax === "number" && Number.isFinite(parsedMax) && parsedMax >= 0 ? parsedMax : defaultMaxBytes;
    return await run(String(req?.url ?? ""), init, timeoutMs, async (r) => {
      const bytes = await readResponseBytesLimited(r, limit);
      return {
        status: r.status,
        headers: new BsHeaders(r.headers ?? null),
        body: { tag: 2, _0: bytes },
      };
    }, combinedSig);
  };
  return {
    [abortSignal]: (next) => {
      const s = makeHttp(fetchImpl, ms, next, defaultMaxBytes);
      return { get: s.get, post: svc.post, request: s.request, send: s.send };
    },
    get: svc.get,
    post: svc.post,
    request: svc.request,
    send,
  };
};

// A server gives its own "fetch" to answer requests to itself, which have no host, without the network.
export const stdHttp = ({ httpTimeoutMs = 30000, maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES, fetch = (...a) => globalThis.fetch(...a) } = {}) =>
  makeHttpBase(fetch, httpTimeoutMs, undefined, maxResponseBytes).svc;

const makeBrowserCrypto = () => {
  const cryptoFail = (msg) => new Fail({ tag: 0, _0: String(msg) });
  const random_bytes = (n) => {
    const len = Number(n);
    if (!Number.isInteger(len) || len < 0) trap("range");
    const out = new Uint8Array(len);
    for (let off = 0; off < len; off += 65536) {
      globalThis.crypto.getRandomValues(out.subarray(off, Math.min(off + 65536, len)));
    }
    return out;
  };
  const b64NoPad = (bytes) => {
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(bin).replace(/=+$/, "");
  };
  const b64DecodeStrict = (s) => {
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s)) return null;
    const raw = s.replace(/=+$/, "");
    const rem = raw.length % 4;
    if (rem === 1) return null;
    const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    if (rem === 2 && (alpha.indexOf(raw[raw.length - 1]) & 15) !== 0) return null;
    if (rem === 3 && (alpha.indexOf(raw[raw.length - 1]) & 3) !== 0) return null;
    try {
      const bin = atob(raw + "=".repeat((4 - rem) % 4));
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    } catch {
      return null;
    }
  };
  const tsEq = (a, b) => {
    let diff = a.length ^ b.length;
    const bLen = b.length;
    for (let i = 0; i < a.length; i++) diff |= a[i] ^ (bLen ? b[i % bLen] : 0);
    return diff === 0;
  };
  const derivePbkdf2 = async (password, salt, iterations, dkLen) => {
    const key = await globalThis.crypto.subtle.importKey(
      "raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]
    );
    const bits = await globalThis.crypto.subtle.deriveBits(
      { name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, dkLen * 8
    );
    return new Uint8Array(bits);
  };
  const random_token = (bytes) => {
    if (!Number.isInteger(bytes) || bytes < 1) trap("panic", "random_token expects bytes >= 1");
    return b64NoPad(random_bytes(bytes)).replace(/\+/g, "-").replace(/\//g, "_");
  };
  const sha256_hex = (text) => {
    const K = [
      0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
      0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
      0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
      0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
      0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
      0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
      0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
      0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];
    const msg = new TextEncoder().encode(String(text));
    const len = msg.length;
    const paddedLen = (len + 9 + 63) & ~63;
    const buf = new Uint8Array(paddedLen);
    buf.set(msg);
    buf[len] = 0x80;
    const dv = new DataView(buf.buffer);
    dv.setUint32(paddedLen - 8, Math.floor(len / 0x20000000), false);
    dv.setUint32(paddedLen - 4, (len << 3) >>> 0, false);
    let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
    let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    const w = new Uint32Array(64);
    for (let off = 0; off < paddedLen; off += 64) {
      for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
      for (let i = 16; i < 64; i++) {
        const x = w[i - 15], y = w[i - 2];
        const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
        const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
      for (let i = 0; i < 64; i++) {
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const ch = (e & f) ^ (~e & g);
        const t1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
      h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
    }
    return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, "0")).join("");
  };
  return Object.freeze({
    random_bytes,
    random_token,
    uuid_v4: () => globalThis.crypto.randomUUID(),
    sha256: async (b) => new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", b)),
    sha256_hex,
    sha512: async (b) => new Uint8Array(await globalThis.crypto.subtle.digest("SHA-512", b)),
    hmac_sha256: async (key, data) => {
      const k = await globalThis.crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      return new Uint8Array(await globalThis.crypto.subtle.sign("HMAC", k, data));
    },
    aes_gcm_encrypt: async (key, plaintext, aadOpt) => {
      try {
        const iv = random_bytes(12);
        const k = await globalThis.crypto.subtle.importKey("raw", key, { name: "AES-GCM" }, false, ["encrypt"]);
        const params = aadOpt && aadOpt.tag === 1 ? { name: "AES-GCM", iv, additionalData: aadOpt._0 } : { name: "AES-GCM", iv };
        const ct = new Uint8Array(await globalThis.crypto.subtle.encrypt(params, k, plaintext));
        const out = new Uint8Array(12 + ct.length);
        out.set(iv, 0);
        out.set(ct, 12);
        return out;
      } catch (e) {
        if (e instanceof Fail) throw e;
        throw cryptoFail(message(e));
      }
    },
    aes_gcm_decrypt: async (key, ciphertext, aadOpt) => {
      if (!ciphertext || ciphertext.length < 28) throw cryptoFail("ciphertext too short");
      try {
        const iv = ciphertext.subarray(0, 12);
        const data = ciphertext.subarray(12);
        const k = await globalThis.crypto.subtle.importKey("raw", key, { name: "AES-GCM" }, false, ["decrypt"]);
        const params = aadOpt && aadOpt.tag === 1 ? { name: "AES-GCM", iv, additionalData: aadOpt._0 } : { name: "AES-GCM", iv };
        return new Uint8Array(await globalThis.crypto.subtle.decrypt(params, k, data));
      } catch (e) {
        if (e instanceof Fail) throw e;
        throw cryptoFail(e?.message ? `decryption failed: ${e.message}` : "decryption failed");
      }
    },
    hash_password: async (password, options = {}) => {
      try {
        if (typeof password !== "string") throw cryptoFail("password must be a string");
        const salt = random_bytes(16);
        const dkLen = options?.dkLen ?? 32;
        const iters = options?.iterations ?? 600_000;
        const dk = await derivePbkdf2(password, salt, iters, dkLen);
        return `$pbkdf2-sha256$i=${iters}$${b64NoPad(salt)}$${b64NoPad(dk)}`;
      } catch (e) {
        if (e instanceof Fail) throw e;
        throw cryptoFail(message(e));
      }
    },
    verify_password: async (password, phc) => {
      if (typeof password !== "string") throw cryptoFail("password must be a string");
      if (typeof phc !== "string" || !phc.startsWith("$")) return false;
      const parts = phc.split("$");
      if (parts.length !== 5 || parts[0] !== "") return false;
      const [, algo, paramStr, saltB64, hashB64] = parts;
      const salt = b64DecodeStrict(saltB64);
      const expected = b64DecodeStrict(hashB64);
      if (!salt || !expected || salt.length === 0 || salt.length > 64 || expected.length === 0 || expected.length > 64) return false;
      const params = Object.create(null);
      for (const kv of paramStr.split(",")) {
        const eq = kv.indexOf("=");
        if (eq <= 0) return false;
        params[kv.slice(0, eq)] = kv.slice(eq + 1);
      }
      if (algo === "pbkdf2-sha256") {
        const iters = Number(params.i);
        if (!Number.isInteger(iters) || iters < 1 || iters > 2_000_000) return false;
        try {
          const derived = await derivePbkdf2(password, salt, iters, expected.length);
          return tsEq(derived, expected);
        } catch (e) {
          if (e instanceof Fail) throw e;
          throw cryptoFail(message(e));
        }
      }
      if (algo === "scrypt") throw cryptoFail("scrypt is not available in browser runtime");
      return false;
    },
  });
};

export const stdClock = () => ({
  now_ms: () => Date.now(),
  monotonic_ms: () => performance.now(),
  now_unix_ms: () => BigInt(Date.now()),
  sleep_ms: (ms) => new Promise((d) => setTimeout(d, ms)),
});

export const stdRandom = () => ({ next_f64: () => Math.random() });

export const stdDom = () => {
  const g = globalThis;
  return {
    set_title: (t) => { if (g.document) document.title = String(t); },
    focus: (id) => { const d = g.document; (d?.getElementById?.(String(id)) ?? d?.querySelector?.(String(id)))?.focus?.(); },
    location: () => String(g.location?.href ?? ""),
    navigate: (u) => { const s = checkUrl(u); if (g.location) location.assign(s); },
    push_url: (u) => { const s = checkUrl(u); if (g.history && (!g.location?.href || new URL(s, location.href).href !== location.href)) history.pushState(null, "", s); },
    replace_url: (u) => { const s = checkUrl(u); if (g.history) history.replaceState(null, "", s); },
    on_url: (f) => { const go = () => batch(() => f(undefined, g.location ? location.pathname + location.search + location.hash : "")); addEventListener("popstate", go); adopt(() => removeEventListener("popstate", go)); },
  };
};

const logFn = (m, l) => (msg, fields = []) => {
  const rec = Object.create(null);
  rec.level = l;
  rec.msg = String(msg);
  if (fields && fields.length) {
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i];
      const k = Array.isArray(f) ? f[0] : f._0;
      const v = Array.isArray(f) ? f[1] : f._1;
      rec[String(k)] = String(v);
    }
  }
  console[m](JSON.stringify(rec));
};
const defaultLog = /*#__PURE__*/ Object.freeze({
  debug: /*#__PURE__*/ logFn("debug", "debug"),
  info: /*#__PURE__*/ logFn("log", "info"),
  warn: /*#__PURE__*/ logFn("warn", "warn"),
  error: /*#__PURE__*/ logFn("error", "error"),
});

export const sharedServices = ({ httpTimeoutMs = 30000, maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES, fetch = (...a) => globalThis.fetch(...a), unsafeJs = false, log, crypto, waitUntil } = {}) => {
  const ctx = {
    std$Clock: stdClock(),
    std$Random: stdRandom(),
    std$Http: makeHttp(fetch, httpTimeoutMs, undefined, maxResponseBytes),
    std$Log: log ?? defaultLog,
  };
  if (crypto !== undefined) ctx.std$Crypto = crypto;
  if (waitUntil !== undefined) ctx[waitUntilSym] = ctx.waitUntil = waitUntil;
  return unsafeJs === true ? withUnsafeJs(ctx) : Object.freeze(ctx);
};

export const browserServices = (options = {}) =>
  Object.freeze({
    ...sharedServices({ ...options, crypto: options.crypto ?? makeBrowserCrypto() }),
    std$Dom: stdDom(),
  });

export const browserCoreServices = ({ httpTimeoutMs = 30000, maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES, fetch = (...a) => globalThis.fetch(...a) } = {}) => Object.freeze({
  std$Clock: stdClock(),
  std$Random: stdRandom(),
  std$Http: makeHttpBase(fetch, httpTimeoutMs, undefined, maxResponseBytes).svc,
  std$Dom: stdDom(),
});
