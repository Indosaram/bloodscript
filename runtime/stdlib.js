import { Fail, None, trap } from "./core.js";
import {
  BsMap,
  Bytes_from_base64 as col_Bytes_from_base64,
  Bytes_from_base64url as col_Bytes_from_base64url,
} from "./collections.js";

const Some = (v) => ({ tag: 1, _0: v });
const Ok = (v) => ({ tag: 0, _0: v });
const Err = (e) => ({ tag: 1, _0: e });
const cryptoFail = (msg) => new Fail({ tag: 0, _0: String(msg) });
const errMsg = (e) => String(e?.message ?? e);

const TE = new TextEncoder();
const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;
const U64_MAX = (1n << 64n) - 1n;

// ============================================================================
// 1. Path (pure POSIX)
// ============================================================================

export function Path_normalize(p) {
  if (!p) return ".";
  const abs = p.charCodeAt(0) === 47;
  const stack = [];
  for (const seg of p.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") stack.pop();
      else if (!abs) stack.push("..");
    } else {
      stack.push(seg);
    }
  }
  const joined = stack.join("/");
  return abs ? "/" + joined : joined || ".";
}

export function Path_join(parts) {
  const nonEmpty = [];
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].length > 0) nonEmpty.push(parts[i]);
  }
  return Path_normalize(nonEmpty.join("/"));
}

export function Path_basename(p) {
  let end = p.length;
  while (end > 0 && p.charCodeAt(end - 1) === 47) end--;
  if (end === 0) return "";
  const idx = p.lastIndexOf("/", end - 1);
  return p.slice(idx + 1, end);
}

export function Path_dirname(p) {
  let end = p.length;
  while (end > 1 && p.charCodeAt(end - 1) === 47) end--;
  if (end === 0) return ".";
  if (end === 1 && p.charCodeAt(0) === 47) return "/";
  const idx = p.lastIndexOf("/", end - 1);
  if (idx === -1) return ".";
  if (idx === 0) return "/";
  let dEnd = idx;
  while (dEnd > 1 && p.charCodeAt(dEnd - 1) === 47) dEnd--;
  return p.slice(0, dEnd);
}

export function Path_ext(p) {
  const base = Path_basename(p);
  if (base === "." || base === "..") return "";
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot);
}

export function Path_resolve_within(root, rel) {
  if (typeof root !== "string" || typeof rel !== "string") return None;
  if (root.includes("\0") || rel.includes("\0")) return None;
  if (rel.includes("\\")) return None;
  if (rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) return None;
  const normRoot = Path_normalize(root);
  const normRel = Path_normalize(rel);
  if (normRel === ".." || normRel.startsWith("../")) return None;
  const resolved = normRel === "." ? normRoot : Path_join([normRoot, normRel]);
  if (normRoot === "/") {
    if (!resolved.startsWith("/")) return None;
  } else if (normRoot === ".") {
    if (resolved === ".." || resolved.startsWith("../")) return None;
  } else if (resolved !== normRoot && !resolved.startsWith(normRoot + "/")) {
    return None;
  }
  return Some(resolved);
}

// ============================================================================
// 2. Url & Query (std/url)
// ============================================================================

export function Url_encode_component(s) {
  return encodeURIComponent(s);
}

export function Url_decode_component(s) {
  try {
    return Ok(decodeURIComponent(s));
  } catch {
    return Err("invalid percent-encoding");
  }
}

function decodeQueryPart(s) {
  try {
    return decodeURIComponent(s.replace(/\+/g, " "));
  } catch {
    return s;
  }
}

export function Query_parse(s) {
  const m = new BsMap();
  const raw = s.startsWith("?") ? s.slice(1) : s;
  if (!raw) return m;
  for (const part of raw.split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    const k = decodeQueryPart(eq === -1 ? part : part.slice(0, eq));
    const v = decodeQueryPart(eq === -1 ? "" : part.slice(eq + 1));
    m.entries.set(k, [k, v]);
  }
  return m;
}

export function Query_format(m) {
  const out = [];
  for (const [k, v] of m.entries.values()) {
    out.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  }
  return out.join("&");
}

export { Url_parse, Url_build, Url_segments, Url_param, Url_params } from "./url.js";

export function Url_format(u) {
  const proto = u.protocol
    ? (u.protocol.endsWith(":") ? u.protocol : `${u.protocol}:`)
    : "";
  const authority = u.host || (u.hostname ? (u.port ? `${u.hostname}:${u.port}` : u.hostname) : "");
  const hasAuth =
    authority.length > 0 ||
    proto === "http:" ||
    proto === "https:" ||
    proto === "ws:" ||
    proto === "wss:" ||
    proto === "file:";
  let out = hasAuth ? `${proto}//${authority}` : proto;
  out += u.pathname || "";
  const q = u.query && u.query.entries && u.query.entries.size > 0 ? Query_format(u.query) : "";
  if (q) {
    out += `?${q}`;
  } else if (u.search) {
    out += u.search.startsWith("?") ? u.search : `?${u.search}`;
  }
  if (u.hash) {
    out += u.hash.startsWith("#") ? u.hash : `#${u.hash}`;
  }
  return out;
}

// ============================================================================
// 3. Crypto (std/crypto — Web Crypto + pure constant-time + portable PHC)
// ============================================================================

export function timing_safe_eq(a, b) {
  let diff = a.length ^ b.length;
  const bLen = b.length;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ (bLen ? b[i % bLen] : 0);
  }
  return diff === 0;
}

export function Crypto_random_bytes(n) {
  const len = Number(n);
  if (!Number.isInteger(len) || len < 0) trap("range");
  const out = new Uint8Array(len);
  for (let off = 0; off < len; off += 65536) {
    globalThis.crypto.getRandomValues(out.subarray(off, Math.min(off + 65536, len)));
  }
  return out;
}

export function Crypto_uuid_v4() {
  return globalThis.crypto.randomUUID();
}

export async function Crypto_sha256(bytes) {
  return new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
}

export async function Crypto_sha512(bytes) {
  return new Uint8Array(await globalThis.crypto.subtle.digest("SHA-512", bytes));
}

export async function Crypto_hmac_sha256(key, data) {
  const k = await globalThis.crypto.subtle.importKey(
    "raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  return new Uint8Array(await globalThis.crypto.subtle.sign("HMAC", k, data));
}

export async function Crypto_aes_gcm_encrypt(key, plaintext, aadOpt) {
  try {
    const iv = Crypto_random_bytes(12);
    const k = await globalThis.crypto.subtle.importKey("raw", key, { name: "AES-GCM" }, false, ["encrypt"]);
    const params =
      aadOpt && aadOpt.tag === 1
        ? { name: "AES-GCM", iv, additionalData: aadOpt._0 }
        : { name: "AES-GCM", iv };
    const ct = new Uint8Array(await globalThis.crypto.subtle.encrypt(params, k, plaintext));
    const out = new Uint8Array(12 + ct.length);
    out.set(iv, 0);
    out.set(ct, 12);
    return out;
  } catch (e) {
    if (e instanceof Fail) throw e;
    throw cryptoFail(errMsg(e));
  }
}

export async function Crypto_aes_gcm_decrypt(key, ciphertext, aadOpt) {
  if (!ciphertext || ciphertext.length < 28) {
    throw cryptoFail("ciphertext too short");
  }
  try {
    const iv = ciphertext.subarray(0, 12);
    const data = ciphertext.subarray(12);
    const k = await globalThis.crypto.subtle.importKey("raw", key, { name: "AES-GCM" }, false, ["decrypt"]);
    const params =
      aadOpt && aadOpt.tag === 1
        ? { name: "AES-GCM", iv, additionalData: aadOpt._0 }
        : { name: "AES-GCM", iv };
    return new Uint8Array(await globalThis.crypto.subtle.decrypt(params, k, data));
  } catch (e) {
    if (e instanceof Fail) throw e;
    throw cryptoFail(e?.message ? `decryption failed: ${e.message}` : "decryption failed");
  }
}

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

export function Crypto_random_token(bytes) {
  if (!Number.isInteger(bytes) || bytes < 1) trap("panic", "random_token expects bytes >= 1");
  return Bytes_to_base64url(Crypto_random_bytes(bytes));
}

export function Crypto_sha256_hex(text) {
  const msg = TE.encode(String(text));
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
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, "0")).join("");
}

const hasNodeRuntime = () => typeof process !== "undefined" && Boolean(process?.versions?.node);
const isCloudflareWorkers = () =>
  !hasNodeRuntime() &&
  (typeof globalThis.WebSocketPair !== "undefined" ||
    globalThis.navigator?.userAgent === "Cloudflare-Workers");
const MAX_SCRYPT_MEM_BYTES = 64 * 1024 * 1024;
const MAX_PBKDF2_ITERS = 2_000_000;
const DEFAULT_PBKDF2_ITERS = 600_000;
const CF_WORKERS_MAX_PBKDF2_ITERS = 100_000;

function b64NoPad(bytes) {
  return Bytes_to_base64(bytes).replace(/=+$/, "");
}

function b64NoPadDecode(s) {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s)) return null;
  const raw = s.replace(/=+$/, "");
  if (raw.length % 4 === 1) return null;
  const res = Bytes_from_base64(raw + "=".repeat((4 - (raw.length % 4)) % 4));
  return res.tag === 0 ? res._0 : null;
}

async function deriveScryptNode(password, salt, dkLen, ln, r, p) {
  const nc = await import("node:" + "crypto");
  const N = 1 << ln;
  const maxmem = Math.max(128 * N * r * 2, 128 * r * (N + p + 2));
  return new Promise((resolve, reject) => {
    nc.scrypt(password, salt, dkLen, { N, r, p, maxmem }, (err, buf) => {
      if (err) reject(err);
      else resolve(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
    });
  });
}

async function derivePbkdf2(password, salt, iterations, dkLen) {
  const key = await globalThis.crypto.subtle.importKey(
    "raw", TE.encode(password), "PBKDF2", false, ["deriveBits"]
  );
  const bits = await globalThis.crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, dkLen * 8
  );
  return new Uint8Array(bits);
}

export async function Crypto_hash_password(password, options = {}) {
  try {
    if (typeof password !== "string") throw cryptoFail("password must be a string");
    const salt = Crypto_random_bytes(16);
    const dkLen = options?.dkLen ?? 32;
    if (options?.algo !== "pbkdf2" && hasNodeRuntime()) {
      const ln = options?.ln ?? 14;
      const r = options?.r ?? 8;
      const p = options?.p ?? 1;
      const dk = await deriveScryptNode(password, salt, dkLen, ln, r, p);
      return `$scrypt$ln=${ln},r=${r},p=${p}$${b64NoPad(salt)}$${b64NoPad(dk)}`;
    }
    const defaultIters = isCloudflareWorkers() ? CF_WORKERS_MAX_PBKDF2_ITERS : DEFAULT_PBKDF2_ITERS;
    const iters = options?.iterations ?? defaultIters;
    const dk = await derivePbkdf2(password, salt, iters, dkLen);
    return `$pbkdf2-sha256$i=${iters}$${b64NoPad(salt)}$${b64NoPad(dk)}`;
  } catch (e) {
    if (e instanceof Fail) throw e;
    throw cryptoFail(errMsg(e));
  }
}

export async function Crypto_verify_password(password, phc) {
  if (typeof password !== "string") throw cryptoFail("password must be a string");
  if (typeof phc !== "string" || !phc.startsWith("$")) return false;
  const parts = phc.split("$");
  if (parts.length !== 5 || parts[0] !== "") return false;
  const [, algo, paramStr, saltB64, hashB64] = parts;
  const salt = b64NoPadDecode(saltB64);
  const expected = b64NoPadDecode(hashB64);
  if (!salt || !expected || salt.length === 0 || salt.length > 64 || expected.length === 0 || expected.length > 64) {
    return false;
  }
  const params = Object.create(null);
  for (const kv of paramStr.split(",")) {
    const eq = kv.indexOf("=");
    if (eq <= 0) return false;
    params[kv.slice(0, eq)] = kv.slice(eq + 1);
  }
  if (algo === "scrypt") {
    if (!hasNodeRuntime()) throw cryptoFail("scrypt is not available in this runtime");
    const ln = Number(params.ln);
    const r = Number(params.r);
    const p = Number(params.p);
    if (
      !Number.isInteger(ln) || ln < 1 || ln > 18 ||
      !Number.isInteger(r) || r < 1 || r > 16 ||
      !Number.isInteger(p) || p < 1 || p > 8
    ) {
      return false;
    }
    if (128 * (1 << ln) * r * p > MAX_SCRYPT_MEM_BYTES) {
      return false;
    }
    try {
      const derived = await deriveScryptNode(password, salt, expected.length, ln, r, p);
      return timing_safe_eq(derived, expected);
    } catch (e) {
      if (e instanceof Fail) throw e;
      throw cryptoFail(errMsg(e));
    }
  }
  if (algo === "pbkdf2-sha256") {
    const iters = Number(params.i);
    if (!Number.isInteger(iters) || iters < 1 || iters > MAX_PBKDF2_ITERS) {
      return false;
    }
    try {
      const derived = await derivePbkdf2(password, salt, iters, expected.length);
      return timing_safe_eq(derived, expected);
    } catch (e) {
      if (e instanceof Fail) throw e;
      throw cryptoFail(errMsg(e));
    }
  }
  return false;
}

export function createCryptoService() {
  return {
    random_bytes: Crypto_random_bytes,
    random_token: Crypto_random_token,
    uuid_v4: Crypto_uuid_v4,
    sha256: Crypto_sha256,
    sha256_hex: Crypto_sha256_hex,
    sha512: Crypto_sha512,
    hmac_sha256: Crypto_hmac_sha256,
    aes_gcm_encrypt: Crypto_aes_gcm_encrypt,
    aes_gcm_decrypt: Crypto_aes_gcm_decrypt,
    hash_password: Crypto_hash_password,
    verify_password: Crypto_verify_password,
  };
}

// ============================================================================
// 4. DateTime (std/time)
// ============================================================================

const ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|([+-])(\d{2}):(\d{2})))?$/;
const HTTP_DATE_RE =
  /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT|(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2} \d{2}:\d{2}:\d{2} GMT|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [ \d]\d \d{2}:\d{2}:\d{2} \d{4})$/;

export function DateTime_from_unix_ms(ms) {
  return { unix_ms: BigInt(ms) };
}

export function DateTime_parse_iso(s) {
  const m = ISO_RE.exec(s);
  if (!m) return Err("invalid ISO-8601 datetime");
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) {
    return Err("invalid calendar date");
  }
  if (m[4] === undefined) {
    return Ok({ unix_ms: BigInt(check.getTime()) });
  }
  const hh = Number(m[4]), mm = Number(m[5]), ss = m[6] ? Number(m[6]) : 0;
  if (hh > 23 || mm > 59 || ss > 59) return Err("invalid time component");
  let offsetMs = 0;
  if (m[8] !== "Z") {
    const oh = Number(m[10]), om = Number(m[11]);
    if (oh > 23 || om > 59) return Err("invalid timezone offset");
    offsetMs = (oh * 60 + om) * 60000 * (m[9] === "+" ? 1 : -1);
  }
  const fracMs = m[7] ? Number(m[7].slice(0, 3).padEnd(3, "0")) : 0;
  const ms = Date.UTC(y, mo - 1, d, hh, mm, ss, fracMs) - offsetMs;
  return Number.isFinite(ms) ? Ok({ unix_ms: BigInt(ms) }) : Err("invalid ISO-8601 datetime");
}

export function DateTime_to_iso(dt) {
  return new Date(Number(dt.unix_ms)).toISOString();
}

export function DateTime_parse_http(s) {
  if (!HTTP_DATE_RE.test(s)) return Err("invalid HTTP date");
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? Ok({ unix_ms: BigInt(ms) }) : Err("invalid HTTP date");
}

export function DateTime_to_http(dt) {
  return new Date(Number(dt.unix_ms)).toUTCString();
}

export function DateTime_format_tz(dt, tz, localeOpt) {
  const locale = localeOpt && localeOpt.tag === 1 ? localeOpt._0 : "en-US";
  try {
    const fmt = new Intl.DateTimeFormat(locale, {
      timeZone: tz,
      dateStyle: "medium",
      timeStyle: "medium",
    });
    return fmt.format(new Date(Number(dt.unix_ms)));
  } catch (e) {
    trap("datetime", errMsg(e));
  }
}

// ============================================================================
// 5. Regex (std/regex)
// ============================================================================

export function Regex_compile(pattern, flags = "") {
  try {
    return Ok(new RegExp(pattern, flags));
  } catch (e) {
    return Err(String(e?.message ?? e));
  }
}

export function Regex_is_match(re, text) {
  return new RegExp(re.source, re.flags).test(text);
}

export function Regex_find(re, text) {
  const m = new RegExp(re.source, re.flags).exec(text);
  return m ? Some({ text: m[0], start: m.index, end: m.index + m[0].length }) : None;
}

export function Regex_find_all(re, text) {
  const flags = re.flags.includes("g") ? re.flags : re.flags + "g";
  const r = new RegExp(re.source, flags);
  const out = [];
  let m;
  while ((m = r.exec(text)) !== null) {
    out.push({ text: m[0], start: m.index, end: m.index + m[0].length });
    if (m[0].length === 0) {
      if (r.lastIndex >= text.length) break;
      r.lastIndex++;
    }
  }
  return out;
}

export function Regex_captures(re, text) {
  const m = new RegExp(re.source, re.flags).exec(text);
  if (!m) return None;
  const caps = new Array(m.length);
  for (let i = 0; i < m.length; i++) caps[i] = m[i] === undefined ? None : Some(m[i]);
  return Some(caps);
}

export function Regex_replace(re, text, rep) {
  return text.replace(new RegExp(re.source, re.flags), rep);
}

// ============================================================================
// 6. Log (std/shared)
// ============================================================================

const LOG_LEVELS = Object.assign(Object.create(null), { debug: 0, info: 1, warn: 2, error: 3 });

function sanitizeTextLog(v) {
  return String(v).replace(/[\r\n]/g, (ch) => (ch === "\r" ? "\\r" : "\\n"));
}

export function createLogService({ sink, json = true, minLevel = "debug" } = {}) {
  const threshold = Object.prototype.hasOwnProperty.call(LOG_LEVELS, minLevel) ? LOG_LEVELS[minLevel] : 0;
  const emit =
    sink ??
    ((line, level) => {
      if (level === "error") console.error(line);
      else if (level === "warn") console.warn(line);
      else console.log(line);
    });
  const log = (level, msg, fields = []) => {
    const lvl = Object.prototype.hasOwnProperty.call(LOG_LEVELS, level) ? LOG_LEVELS[level] : 0;
    if (lvl < threshold) return;
    const time = new Date().toISOString();
    if (json) {
      const rec = Object.create(null);
      rec.time = time;
      rec.level = level;
      rec.msg = msg;
      for (let i = 0; i < fields.length; i++) {
        const f = fields[i];
        const k = Array.isArray(f) ? f[0] : f._0;
        const v = Array.isArray(f) ? f[1] : f._1;
        rec[String(k)] = v;
      }
      emit(JSON.stringify(rec), level);
    } else {
      let line = `${time} [${level.toUpperCase()}] ${sanitizeTextLog(msg)}`;
      for (let i = 0; i < fields.length; i++) {
        const f = fields[i];
        const k = Array.isArray(f) ? f[0] : f._0;
        const v = Array.isArray(f) ? f[1] : f._1;
        line += ` ${sanitizeTextLog(k)}=${sanitizeTextLog(v)}`;
      }
      emit(line, level);
    }
  };
  return {
    debug: (msg, fields = []) => log("debug", msg, fields),
    info: (msg, fields = []) => log("info", msg, fields),
    warn: (msg, fields = []) => log("warn", msg, fields),
    error: (msg, fields = []) => log("error", msg, fields),
  };
}

// ============================================================================
// 7. Task (std/shared)
// ============================================================================

export function Task_all_2(ctx, f1, f2) {
  return Promise.all([f1(ctx), f2(ctx)]);
}

export function Task_all_3(ctx, f1, f2, f3) {
  return Promise.all([f1(ctx), f2(ctx), f3(ctx)]);
}

export function Task_all_4(ctx, f1, f2, f3, f4) {
  return Promise.all([f1(ctx), f2(ctx), f3(ctx), f4(ctx)]);
}

export function Task_all(ctx, thunks) {
  return Promise.all(thunks.map((f) => f(ctx)));
}

export function Task_map(ctx, items, fn) {
  return Promise.all(items.map((x) => fn(ctx, x)));
}

// ============================================================================
// 8. Bytes / Base64 / Hex / str / f64 / Option / Result / List helpers
// ============================================================================

export function Bytes_slice(b, start, end) {
  if (start < 0 || end < start || end > b.length) trap("index");
  return b.slice(start, end);
}

export function Bytes_concat(parts) {
  let total = 0;
  for (let i = 0; i < parts.length; i++) total += parts[i].length;
  const out = new Uint8Array(total);
  let off = 0;
  for (let i = 0; i < parts.length; i++) {
    out.set(parts[i], off);
    off += parts[i].length;
  }
  return out;
}

export function Bytes_copy(b) {
  return new Uint8Array(b);
}

export function Bytes_from_list(xs) {
  const out = new Uint8Array(xs.length);
  for (let i = 0; i < xs.length; i++) {
    const v = xs[i];
    if (!Number.isInteger(v) || v < 0 || v > 255) trap("convert");
    out[i] = v;
  }
  return out;
}

export function Bytes_to_base64(b) {
  let bin = "";
  for (let i = 0; i < b.length; i += 0x8000) {
    bin += String.fromCharCode(...b.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

export function Bytes_to_base64url(b) {
  return Bytes_to_base64(b).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function Bytes_from_base64(s) {
  if (s.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(s)) return Err("invalid base64");
  return col_Bytes_from_base64(s);
}

export function Bytes_from_base64url(s) {
  if (!/^[A-Za-z0-9_-]*={0,2}$/.test(s)) return Err("invalid base64url");
  const res = col_Bytes_from_base64url(s);
  return res.tag === 0 ? res : Err("invalid base64url");
}

export function Bytes_to_hex(b) {
  let out = "";
  for (let i = 0; i < b.length; i++) out += b[i].toString(16).padStart(2, "0");
  return out;
}

export function Bytes_from_hex(s) {
  if (s.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(s)) return Err("invalid hex");
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return Ok(out);
}

export const str_is_empty = (s) => s.length === 0;
export const str_trim_start = (s) => s.trimStart();
export const str_trim_end = (s) => s.trimEnd();
export const str_last_index_of = (s, p) => {
  const i = s.lastIndexOf(p);
  return i < 0 ? None : Some(i);
};
export const str_split_once = (s, p) => {
  const idx = s.indexOf(p);
  return idx === -1 ? None : Some([s.slice(0, idx), s.slice(idx + p.length)]);
};

export function str_parse_u32(s) {
  if (!/^\d+$/.test(s)) return None;
  const n = Number(s);
  return n <= 0xffffffff ? Some(n) : None;
}

export function str_parse_i64(s) {
  if (!/^-?\d+$/.test(s)) return None;
  const n = BigInt(s);
  return n >= I64_MIN && n <= I64_MAX ? Some(n) : None;
}

export function str_parse_u64(s) {
  if (!/^\d+$/.test(s)) return None;
  const n = BigInt(s);
  return n <= U64_MAX ? Some(n) : None;
}

export const f64_trunc = (x) => Math.trunc(x);
export const f64_min = (a, b) => Math.min(a, b);
export const f64_max = (a, b) => Math.max(a, b);
export const f64_is_finite = (x) => Number.isFinite(x);
export const f64_pow = (a, b) => Math.pow(a, b);
export const f64_exp = (x) => Math.exp(x);
export const f64_ln = (x) => Math.log(x);
export const f64_round = (x) => Math.round(x);

export const Option_and_then = (ctx, opt, f) => (opt.tag === 1 ? f(ctx, opt._0) : None);
export const Option_ok_or = (opt, err) => (opt.tag === 1 ? Ok(opt._0) : Err(err));
export const Result_ok = (r) => (r.tag === 0 ? Some(r._0) : None);
export const Result_err = (r) => (r.tag === 1 ? Some(r._0) : None);
export const Result_and_then = (ctx, r, f) => (r.tag === 0 ? f(ctx, r._0) : r);

export function List_flat_map(ctx, xs, f) {
  const out = [];
  for (let i = 0; i < xs.length; i++) {
    const chunk = f(ctx, xs[i]);
    for (let j = 0; j < chunk.length; j++) out.push(chunk[j]);
  }
  return out;
}

export function List_contains(eq, xs, v) {
  const cmp = typeof eq === "function" ? eq : eq.eq;
  for (let i = 0; i < xs.length; i++) {
    if (cmp(xs[i], v)) return true;
  }
  return false;
}

export function List_index_of(eq, xs, v) {
  const cmp = typeof eq === "function" ? eq : eq.eq;
  for (let i = 0; i < xs.length; i++) {
    if (cmp(xs[i], v)) return Some(i);
  }
  return None;
}
