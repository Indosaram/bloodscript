import { None } from "./core.js";
import { BsMap, BsSet } from "./collections.js";

const BAD = /*#__PURE__*/ Symbol("bad");
const hasOwn = Object.prototype.hasOwnProperty;
const MAX_JSON_DEPTH = 256;

const K_BOOL = 1;
const K_I32 = 2;
const K_U32 = 3;
const K_I64 = 4;
const K_U64 = 5;
const K_F64 = 6;
const K_STR = 7;

const I32_MIN = -2147483648;
const I32_MAX = 2147483647;
const U32_MAX = 4294967295;
const I64_MAX = 9223372036854775807n;
const U64_MAX = 18446744073709551615n;

const INT_STR_RE = /^-?\d+$/;
const UNSAFE_INT_RE = /\d{16,}/;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const utf8Decoder = /*#__PURE__*/ new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function fail(err, message) {
  err.message = message;
  err.segs = [];
  err.tail = "";
  err.absPath = null;
  return BAD;
}

function formatErrPath(err, startPath) {
  if (err.absPath !== null) return err.absPath;
  const segs = err.segs;
  if (!segs || segs.length === 0) return startPath + (err.tail || "");
  let out = startPath;
  for (let i = segs.length - 1; i >= 0; i--) out += segs[i];
  return err.tail ? out + err.tail : out;
}

function quoteStr(s) {
  const n = s.length;
  for (let i = 0; i < n; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c === 0x22 || c === 0x5c || (c >= 0xd800 && c <= 0xdfff)) {
      return JSON.stringify(s);
    }
  }
  return '"' + s + '"';
}

const wellFormed = (s) => (typeof s.toWellFormed === "function" ? s.toWellFormed() : s);

function resolveWriter(d) {
  return typeof d.write === "function" ? d.write : d.json_write;
}

function writeWith(d, v, buf) {
  if (typeof d.write === "function") {
    d.write(v, buf);
  } else {
    d.json_write(v, buf);
  }
}

function readWith(d, raw, err) {
  const depth = err.depth + 1;
  if (depth > MAX_JSON_DEPTH) {
    return fail(err, "nesting depth exceeded");
  }
  err.depth = depth;
  try {
    if (typeof d.read === "function") {
      return d.read(raw, err);
    }
    const res = d.json_read(raw, "");
    if (res && res.tag === 0) return res._0;
    const e = res && res._0;
    err.message = e?.message ?? "invalid JSON value";
    err.segs = [];
    const p = e?.path ?? "";
    if (p.startsWith("$")) {
      err.absPath = p;
      err.tail = "";
    } else {
      err.absPath = null;
      err.tail = p;
    }
    return BAD;
  } finally {
    err.depth = depth - 1;
  }
}

function codec(c, kind = 0) {
  if (kind) c._k = kind;
  c.json_write = c.write;
  c.json_read = function (raw, path) {
    const err = { segs: null, tail: "", absPath: null, message: "", depth: 0 };
    const startPath = path ?? "$";
    let val;
    try {
      val = c.read(raw, err);
    } catch (e) {
      if (e instanceof RangeError || e?.name === "InternalError") {
        return { tag: 1, _0: { path: formatErrPath(err, startPath), message: "nesting depth exceeded" } };
      }
      throw e;
    }
    if (val === BAD) return { tag: 1, _0: { path: formatErrPath(err, startPath), message: err.message } };
    return { tag: 0, _0: val };
  };
  return c;
}

function bytesToBase64(bytes) {
  if (typeof bytes.toBase64 === "function") {
    return bytes.toBase64();
  }
  const CHUNK = 0x8000;
  const parts = [];
  for (let i = 0; i < bytes.length; i += CHUNK) {
    parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK)));
  }
  return btoa(parts.join(""));
}

function base64ToBytes(str) {
  if (typeof Uint8Array.fromBase64 === "function") {
    return Uint8Array.fromBase64(str);
  }
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function parseJson(text) {
  if (UNSAFE_INT_RE.test(text)) {
    return JSON.parse(text, (_key, value, ctx) => {
      if (
        typeof value === "number" &&
        !Number.isSafeInteger(value) &&
        ctx &&
        typeof ctx.source === "string" &&
        INT_STR_RE.test(ctx.source)
      ) {
        return BigInt(ctx.source);
      }
      return value;
    });
  }
  return JSON.parse(text);
}

// ---------------------------------------------------------------------------
// Primitive Json dictionaries
// ---------------------------------------------------------------------------

export const jsonBool = /*#__PURE__*/ codec({
  write(v, buf) {
    buf.s += v ? "true" : "false";
  },
  read(raw, err) {
    if (typeof raw !== "boolean") {
      return fail(err, "expected boolean");
    }
    return raw;
  },
}, K_BOOL);

export const jsonI32 = /*#__PURE__*/ codec({
  write(v, buf) {
    buf.s += v | 0;
  },
  read(raw, err) {
    if (typeof raw !== "number" || (raw | 0) !== raw) {
      return fail(err, "expected i32");
    }
    return raw | 0;
  },
}, K_I32);

export const jsonU32 = /*#__PURE__*/ codec({
  write(v, buf) {
    buf.s += v >>> 0;
  },
  read(raw, err) {
    if (typeof raw !== "number" || (raw >>> 0) !== raw) {
      return fail(err, "expected u32");
    }
    return raw >>> 0;
  },
}, K_U32);

export const jsonI64 = /*#__PURE__*/ codec({
  write(v, buf) {
    buf.s += v;
  },
  read(raw, err) {
    if (typeof raw === "bigint") {
      if (raw < -9223372036854775808n || raw > I64_MAX) {
        return fail(err, "i64 out of range");
      }
      return raw;
    }
    if (typeof raw === "number") {
      if (!Number.isSafeInteger(raw)) {
        return fail(err, "expected safe integer or i64 string");
      }
      return BigInt(raw);
    }
    if (typeof raw === "string") {
      if (!INT_STR_RE.test(raw)) {
        return fail(err, "expected valid i64 string");
      }
      const n = BigInt(raw);
      if (n < -9223372036854775808n || n > I64_MAX) {
        return fail(err, "i64 out of range");
      }
      return n;
    }
    return fail(err, "expected i64");
  },
}, K_I64);

export const jsonU64 = /*#__PURE__*/ codec({
  write(v, buf) {
    buf.s += v;
  },
  read(raw, err) {
    if (typeof raw === "bigint") {
      if (raw < 0n || raw > U64_MAX) {
        return fail(err, "u64 out of range");
      }
      return raw;
    }
    if (typeof raw === "number") {
      if (!Number.isSafeInteger(raw) || raw < 0) {
        return fail(err, "expected non-negative safe integer or u64 string");
      }
      return BigInt(raw);
    }
    if (typeof raw === "string") {
      if (!INT_STR_RE.test(raw)) {
        return fail(err, "expected valid u64 string");
      }
      const n = BigInt(raw);
      if (n < 0n || n > U64_MAX) {
        return fail(err, "u64 out of range");
      }
      return n;
    }
    return fail(err, "expected u64");
  },
}, K_U64);

export const jsonF64 = /*#__PURE__*/ codec({
  write(v, buf) {
    buf.s += Number.isFinite(v) ? v : "null";
  },
  read(raw, err) {
    if (typeof raw === "number") {
      if (!Number.isFinite(raw)) {
        return fail(err, "expected finite number");
      }
      return raw;
    }
    if (typeof raw === "bigint") {
      const n = Number(raw);
      if (!Number.isFinite(n)) {
        return fail(err, "expected finite number");
      }
      return n;
    }
    return fail(err, "expected finite number");
  },
}, K_F64);

export const jsonStr = /*#__PURE__*/ codec({
  write(v, buf) {
    buf.s += quoteStr(v);
  },
  read(raw, err) {
    if (typeof raw !== "string") {
      return fail(err, "expected string");
    }
    return wellFormed(raw);
  },
}, K_STR);

export const jsonUnit = /*#__PURE__*/ codec({
  write(_v, buf) {
    buf.s += "null";
  },
  read(raw, err) {
    if (raw !== null) {
      return fail(err, "expected null");
    }
    return undefined;
  },
});

export const jsonBytes = /*#__PURE__*/ codec({
  write(v, buf) {
    buf.s += '"' + bytesToBase64(v) + '"';
  },
  read(raw, err) {
    if (typeof raw !== "string") {
      return fail(err, "expected base64 string");
    }
    if (!BASE64_RE.test(raw)) {
      return fail(err, "invalid base64");
    }
    return base64ToBytes(raw);
  },
});

// ---------------------------------------------------------------------------
// Container Json dictionaries
// ---------------------------------------------------------------------------

export function jsonOption(d) {
  const writeElem = resolveWriter(d);
  return codec({
    write(v, buf) {
      if (v.tag === 0) {
        buf.s += "null";
      } else {
        writeElem(v._0, buf);
      }
    },
    read(raw, err) {
      if (raw === null || raw === undefined) {
        return None;
      }
      const val = readWith(d, raw, err);
      if (val === BAD) return BAD;
      return { tag: 1, _0: val };
    },
  });
}

export function jsonList(d) {
  const kind = d._k || 0;
  const writeElem = resolveWriter(d);
  return codec({
    write(v, buf) {
      const n = v.length;
      if (n === 0) {
        buf.s += "[]";
        return;
      }
      if (kind === K_STR) {
        let s = buf.s + "[" + quoteStr(v[0]);
        for (let i = 1; i < n; i++) s += "," + quoteStr(v[i]);
        buf.s = s + "]";
        return;
      }
      if (kind === K_I32) {
        let s = buf.s + "[" + (v[0] | 0);
        for (let i = 1; i < n; i++) s += "," + (v[i] | 0);
        buf.s = s + "]";
        return;
      }
      if (kind === K_F64) {
        let s = buf.s + "[" + (Number.isFinite(v[0]) ? v[0] : "null");
        for (let i = 1; i < n; i++) s += "," + (Number.isFinite(v[i]) ? v[i] : "null");
        buf.s = s + "]";
        return;
      }
      if (kind === K_BOOL) {
        let s = buf.s + "[" + (v[0] ? "true" : "false");
        for (let i = 1; i < n; i++) s += "," + (v[i] ? "true" : "false");
        buf.s = s + "]";
        return;
      }
      buf.s += "[";
      writeElem(v[0], buf);
      for (let i = 1; i < n; i++) {
        buf.s += ",";
        writeElem(v[i], buf);
      }
      buf.s += "]";
    },
    read(raw, err) {
      if (!Array.isArray(raw)) {
        return fail(err, "expected array");
      }
      const n = raw.length;
      if (n === 0) return [];
      const out = new Array(n);
      if (kind === K_STR) {
        if (err.depth >= MAX_JSON_DEPTH) {
          fail(err, "nesting depth exceeded");
          err.segs.push("[0]");
          return BAD;
        }
        for (let i = 0; i < n; i++) {
          const item = raw[i];
          if (typeof item !== "string") {
            fail(err, "expected string");
            err.segs.push("[" + i + "]");
            return BAD;
          }
          out[i] = wellFormed(item);
        }
        return out;
      }
      if (kind === K_I32) {
        if (err.depth >= MAX_JSON_DEPTH) {
          fail(err, "nesting depth exceeded");
          err.segs.push("[0]");
          return BAD;
        }
        for (let i = 0; i < n; i++) {
          const item = raw[i];
          if (typeof item !== "number" || (item | 0) !== item) {
            fail(err, "expected i32");
            err.segs.push("[" + i + "]");
            return BAD;
          }
          out[i] = item | 0;
        }
        return out;
      }
      for (let i = 0; i < n; i++) {
        const val = readWith(d, raw[i], err);
        if (val === BAD) {
          err.segs.push("[" + i + "]");
          return BAD;
        }
        out[i] = val;
      }
      return out;
    },
  });
}

export function jsonTuple(ds) {
  const len = ds.length;
  const writers = new Array(len);
  for (let i = 0; i < len; i++) writers[i] = resolveWriter(ds[i]);
  return codec({
    write(v, buf) {
      buf.s += "[";
      for (let i = 0; i < len; i++) {
        if (i > 0) buf.s += ",";
        writers[i](v[i], buf);
      }
      buf.s += "]";
    },
    read(raw, err) {
      if (!Array.isArray(raw) || raw.length !== len) {
        return fail(err, "expected tuple of length " + len);
      }
      const out = new Array(len);
      for (let i = 0; i < len; i++) {
        const val = readWith(ds[i], raw[i], err);
        if (val === BAD) {
          err.segs.push("[" + i + "]");
          return BAD;
        }
        out[i] = val;
      }
      return out;
    },
  });
}

export function jsonMapStr(dv) {
  const writeVal = resolveWriter(dv);
  return codec({
    write(v, buf) {
      buf.s += "{";
      let first = true;
      for (const [k, val] of v) {
        if (!first) buf.s += ",";
        first = false;
        buf.s += quoteStr(k) + ":";
        writeVal(val, buf);
      }
      buf.s += "}";
    },
    read(raw, err) {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        return fail(err, "expected object");
      }
      const m = new BsMap();
      const keys = Object.keys(raw);
      for (let i = 0; i < keys.length; i++) {
        const rawK = keys[i];
        const k = wellFormed(rawK);
        const val = readWith(dv, raw[rawK], err);
        if (val === BAD) {
          err.segs.push("." + k);
          return BAD;
        }
        m.entries.set(k, [k, val]);
      }
      return m;
    },
  });
}

export function jsonSet(dKey, d) {
  const writeElem = resolveWriter(d);
  return codec({
    write(v, buf) {
      buf.s += "[";
      let first = true;
      for (const x of v) {
        if (!first) buf.s += ",";
        first = false;
        writeElem(x, buf);
      }
      buf.s += "]";
    },
    read(raw, err) {
      if (!Array.isArray(raw)) {
        return fail(err, "expected array");
      }
      const s = new BsSet();
      for (let i = 0; i < raw.length; i++) {
        const val = readWith(d, raw[i], err);
        if (val === BAD) {
          err.segs.push("[" + i + "]");
          return BAD;
        }
        const keyStr =
          typeof dKey?.key === "function"
            ? dKey.key(val)
            : typeof dKey === "function"
              ? dKey(val)
              : String(val);
        s.entries.set(keyStr, val);
      }
      return s;
    },
  });
}

// ---------------------------------------------------------------------------
// Struct & Enum Json dictionaries
// ---------------------------------------------------------------------------

function readPrimitiveField(kind, rawVal, err) {
  if (err.depth >= MAX_JSON_DEPTH) return fail(err, "nesting depth exceeded");
  if (kind === K_STR) {
    if (typeof rawVal !== "string") return fail(err, "expected string");
    return wellFormed(rawVal);
  }
  if (kind === K_I32) {
    if (typeof rawVal !== "number" || (rawVal | 0) !== rawVal) return fail(err, "expected i32");
    return rawVal | 0;
  }
  if (kind === K_F64) {
    if (typeof rawVal === "number") {
      if (!Number.isFinite(rawVal)) return fail(err, "expected finite number");
      return rawVal;
    }
    if (typeof rawVal === "bigint") {
      const n = Number(rawVal);
      if (!Number.isFinite(n)) return fail(err, "expected finite number");
      return n;
    }
    return fail(err, "expected finite number");
  }
  if (kind === K_BOOL) {
    if (typeof rawVal !== "boolean") return fail(err, "expected boolean");
    return rawVal;
  }
  if (kind === K_U32) {
    if (typeof rawVal !== "number" || (rawVal >>> 0) !== rawVal) return fail(err, "expected u32");
    return rawVal >>> 0;
  }
  return BAD;
}

export function jsonStruct(name, fields, _fastPlain = false) {
  const len = fields.length;
  const prefixes = new Array(len);
  const jsonKeys = new Array(len);
  const blsKeys = new Array(len);
  const defaults = new Array(len);
  for (let i = 0; i < len; i++) {
    const field = fields[i];
    jsonKeys[i] = field[0];
    blsKeys[i] = field[1];
    prefixes[i] = (i === 0 ? "{" : ",") + JSON.stringify(field[0]) + ":";
    defaults[i] = typeof field[3] === "function" ? field[3] : null;
  }

  let resolved = null;
  let writers = null;
  let kinds = null;
  function resolveFields() {
    const codecs = new Array(len);
    const wFns = new Array(len);
    const kArr = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      const d = fields[i][2]();
      codecs[i] = d;
      wFns[i] = resolveWriter(d);
      kArr[i] = d._k || 0;
    }
    resolved = codecs;
    writers = wFns;
    kinds = kArr;
  }

  return codec({
    write(v, buf) {
      if (len === 0) {
        buf.s += "{}";
        return;
      }
      if (!resolved) resolveFields();
      let s = buf.s;
      for (let i = 0; i < len; i++) {
        s += prefixes[i];
        const val = v[blsKeys[i]];
        const k = kinds[i];
        if (k === K_STR) s += quoteStr(val);
        else if (k === K_I32) s += val | 0;
        else if (k === K_F64) s += Number.isFinite(val) ? val : "null";
        else if (k === K_BOOL) s += val ? "true" : "false";
        else if (k === K_U32) s += val >>> 0;
        else if (k === K_I64 || k === K_U64) s += val;
        else {
          buf.s = s;
          writers[i](val, buf);
          s = buf.s;
        }
      }
      buf.s = s + "}";
    },
    read(raw, err) {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        return fail(err, "expected object for " + name);
      }
      if (!resolved) resolveFields();
      const out = {};
      for (let i = 0; i < len; i++) {
        const jsonKey = jsonKeys[i];
        const blsKey = blsKeys[i];
        let rawVal;
        if (!hasOwn.call(raw, jsonKey)) {
          const def = defaults[i];
          if (def !== null) {
            out[blsKey] = def();
            continue;
          }
          rawVal = undefined;
        } else {
          rawVal = raw[jsonKey];
        }
        const k = kinds[i];
        const val = (k === K_STR || k === K_I32 || k === K_F64 || k === K_BOOL || k === K_U32)
          ? readPrimitiveField(k, rawVal, err)
          : readWith(resolved[i], rawVal, err);
        if (val === BAD) {
          err.segs.push("." + jsonKey);
          return BAD;
        }
        out[blsKey] = val;
      }
      return out;
    },
  });
}

export function jsonEnum(name, variants, tagKey = "tag") {
  const tagKeyPrefix = "{" + JSON.stringify(tagKey) + ":";
  const byName = new Map();
  const meta = new Array(variants.length);

  for (let i = 0; i < variants.length; i++) {
    const [variantName, fields] = variants[i];
    const encodedName = JSON.stringify(variantName);
    const flen = fields.length;
    const fieldPrefixes = new Array(flen);
    const jsonKeys = new Array(flen);
    const blsKeys = new Array(flen);
    const defaults = new Array(flen);
    for (let j = 0; j < flen; j++) {
      const f = fields[j];
      jsonKeys[j] = f[0];
      blsKeys[j] = f[1];
      fieldPrefixes[j] = "," + JSON.stringify(f[0]) + ":";
      defaults[j] = typeof f[3] === "function" ? f[3] : null;
    }
    const entry = {
      tag: i,
      name: variantName,
      encodedName,
      fields,
      fieldPrefixes,
      jsonKeys,
      blsKeys,
      defaults,
      resolved: null,
      writers: null,
      kinds: null,
    };
    meta[i] = entry;
    byName.set(variantName, entry);
  }

  function resolveVariant(entry) {
    const flen = entry.fields.length;
    const codecs = new Array(flen);
    const wFns = new Array(flen);
    const kArr = new Uint8Array(flen);
    for (let i = 0; i < flen; i++) {
      const d = entry.fields[i][2]();
      codecs[i] = d;
      wFns[i] = resolveWriter(d);
      kArr[i] = d._k || 0;
    }
    entry.resolved = codecs;
    entry.writers = wFns;
    entry.kinds = kArr;
  }

  return codec({
    write(v, buf) {
      const entry = meta[v.tag];
      if (!entry) {
        buf.s += "null";
        return;
      }
      const flen = entry.fields.length;
      if (flen === 0) {
        buf.s += entry.encodedName;
        return;
      }
      if (!entry.resolved) resolveVariant(entry);
      let s = buf.s + tagKeyPrefix + entry.encodedName;
      for (let i = 0; i < flen; i++) {
        s += entry.fieldPrefixes[i];
        const val = v[entry.blsKeys[i]];
        const k = entry.kinds[i];
        if (k === K_STR) s += quoteStr(val);
        else if (k === K_I32) s += val | 0;
        else if (k === K_F64) s += Number.isFinite(val) ? val : "null";
        else if (k === K_BOOL) s += val ? "true" : "false";
        else if (k === K_U32) s += val >>> 0;
        else if (k === K_I64 || k === K_U64) s += val;
        else {
          buf.s = s;
          entry.writers[i](val, buf);
          s = buf.s;
        }
      }
      buf.s = s + "}";
    },
    read(raw, err) {
      if (typeof raw === "string") {
        const entry = byName.get(raw);
        if (!entry || entry.fields.length !== 0) {
          return fail(err, "unknown unit variant " + raw + " for " + name);
        }
        return { tag: entry.tag };
      }
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        return fail(err, "expected variant for " + name);
      }
      if (!hasOwn.call(raw, tagKey) || typeof raw[tagKey] !== "string") {
        return fail(err, "missing or invalid tag key '" + tagKey + "' for " + name);
      }
      const tagName = raw[tagKey];
      const entry = byName.get(tagName);
      if (!entry) {
        return fail(err, "unknown variant " + tagName + " for " + name);
      }
      const flen = entry.fields.length;
      if (flen > 0 && !entry.resolved) resolveVariant(entry);
      const out = { tag: entry.tag };
      for (let i = 0; i < flen; i++) {
        const jsonKey = entry.jsonKeys[i];
        const blsKey = entry.blsKeys[i];
        let rawVal;
        if (!hasOwn.call(raw, jsonKey)) {
          const def = entry.defaults[i];
          if (def !== null) {
            out[blsKey] = def();
            continue;
          }
          rawVal = undefined;
        } else {
          rawVal = raw[jsonKey];
        }
        const k = entry.kinds[i];
        const val = (k === K_STR || k === K_I32 || k === K_F64 || k === K_BOOL || k === K_U32)
          ? readPrimitiveField(k, rawVal, err)
          : readWith(entry.resolved[i], rawVal, err);
        if (val === BAD) {
          err.segs.push("." + jsonKey);
          return BAD;
        }
        out[blsKey] = val;
      }
      return out;
    },
  });
}

// ---------------------------------------------------------------------------
// Opt-in dynamic JsonValue enum
// Null(0), Bool(1), Num(2), Str(3), Arr(4), Obj(5)
// ---------------------------------------------------------------------------

export const jsonValue = /*#__PURE__*/ codec({
  write(v, buf) {
    switch (v.tag) {
      case 0:
        buf.s += "null";
        return;
      case 1:
        buf.s += v._0 ? "true" : "false";
        return;
      case 2:
        buf.s += Number.isFinite(v._0) ? v._0 : "null";
        return;
      case 3:
        buf.s += quoteStr(v._0);
        return;
      case 4: {
        const arr = v._0;
        buf.s += "[";
        for (let i = 0; i < arr.length; i++) {
          if (i > 0) buf.s += ",";
          jsonValue.write(arr[i], buf);
        }
        buf.s += "]";
        return;
      }
      case 5: {
        buf.s += "{";
        let first = true;
        for (const [k, val] of v._0) {
          if (!first) buf.s += ",";
          first = false;
          buf.s += quoteStr(k) + ":";
          jsonValue.write(val, buf);
        }
        buf.s += "}";
        return;
      }
      default:
        buf.s += "null";
    }
  },
  read(raw, err) {
    if (raw === null) {
      return { tag: 0 };
    }
    const t = typeof raw;
    if (t === "boolean") {
      return { tag: 1, _0: raw };
    }
    if (t === "number") {
      if (!Number.isFinite(raw)) {
        return fail(err, "expected finite number");
      }
      return { tag: 2, _0: raw };
    }
    if (t === "bigint") {
      const n = Number(raw);
      if (!Number.isFinite(n)) {
        return fail(err, "expected finite number");
      }
      return { tag: 2, _0: n };
    }
    if (t === "string") {
      return { tag: 3, _0: wellFormed(raw) };
    }
    if (Array.isArray(raw)) {
      const nextDepth = err.depth + 1;
      if (nextDepth > MAX_JSON_DEPTH) {
        return fail(err, "nesting depth exceeded");
      }
      err.depth = nextDepth;
      try {
        const out = new Array(raw.length);
        for (let i = 0; i < raw.length; i++) {
          const val = jsonValue.read(raw[i], err);
          if (val === BAD) {
            err.segs.push("[" + i + "]");
            return BAD;
          }
          out[i] = val;
        }
        return { tag: 4, _0: out };
      } finally {
        err.depth = nextDepth - 1;
      }
    }
    if (t === "object") {
      const nextDepth = err.depth + 1;
      if (nextDepth > MAX_JSON_DEPTH) {
        return fail(err, "nesting depth exceeded");
      }
      err.depth = nextDepth;
      try {
        const m = new BsMap();
        const keys = Object.keys(raw);
        for (let i = 0; i < keys.length; i++) {
          const rawK = keys[i];
          const k = wellFormed(rawK);
          const val = jsonValue.read(raw[rawK], err);
          if (val === BAD) {
            err.segs.push("." + k);
            return BAD;
          }
          m.entries.set(k, [k, val]);
        }
        return { tag: 5, _0: m };
      } finally {
        err.depth = nextDepth - 1;
      }
    }
    return fail(err, "unsupported JSON value");
  },
});

// ---------------------------------------------------------------------------
// Top-level entrypoints
// ---------------------------------------------------------------------------

export function Json_encode(dJson, value) {
  const buf = { s: "" };
  writeWith(dJson, value, buf);
  return buf.s;
}

const SAFE_SCRIPT_MAP = {
  "<": "\\u003c",
  ">": "\\u003e",
  "&": "\\u0026",
  "\u2028": "\\u2028",
  "\u2029": "\\u2029",
};

export function Json_encode_safe_script(dJson, value) {
  return Json_encode(dJson, value).replace(/[<>&\u2028\u2029]/g, (ch) => SAFE_SCRIPT_MAP[ch]);
}

export function Json_decode(dJson, text) {
  let raw;
  try {
    raw = parseJson(text);
  } catch (e) {
    if (e instanceof RangeError || e?.name === "InternalError") {
      return {
        tag: 1,
        _0: { path: "$", message: "nesting depth exceeded" },
      };
    }
    return {
      tag: 1,
      _0: { path: "$", message: e && e.message ? e.message : "invalid JSON syntax" },
    };
  }
  const err = { segs: null, tail: "", absPath: null, message: "", depth: 0 };
  let val;
  try {
    val = readWith(dJson, raw, err);
  } catch (e) {
    if (e instanceof RangeError || e?.name === "InternalError") {
      return {
        tag: 1,
        _0: { path: formatErrPath(err, "$"), message: "nesting depth exceeded" },
      };
    }
    throw e;
  }
  if (val === BAD) {
    return { tag: 1, _0: { path: formatErrPath(err, "$"), message: err.message } };
  }
  return { tag: 0, _0: val };
}

export function Json_decode_bytes(dJson, bytes) {
  let text;
  try {
    text = utf8Decoder.decode(bytes);
  } catch {
    return { tag: 1, _0: { path: "$", message: "invalid UTF-8" } };
  }
  return Json_decode(dJson, text);
}

// Transitional 0.1.0 Json.parse / Json.text compatibility
import { BoundaryError, jsEnum as _jsEnum, jsStr as _jsStr } from "./ffi.js";
import { Fail, trap } from "./core.js";

function _legacyFieldsIn(out, fields, v, where) {
  for (const [theirs, ours, c, other] of fields) {
    if (Object.hasOwn(v, theirs)) out[ours] = c().in(v[theirs], where + "." + theirs);
    else if (other) out[ours] = other();
    else throw new BoundaryError(where, "a field " + theirs, v);
  }
  return out;
}
const _isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
export const legacyJsonF64 = {
  in(v, where) { if (!Number.isFinite(v)) throw new BoundaryError(where, "f64", v); return v; },
  out: (v) => (Number.isFinite(v) ? v : trap("json", v + " cannot be written")),
  expected: "f64",
  take: (v) => (Number.isFinite(v) ? v : undefined),
};
export const legacyJsonOption = (c) => ({
  in: (v, where) => (v === null ? None : { tag: 1, _0: c.in(v, where) }),
  out: (v, ctx) => (v.tag === 1 ? c.out(v._0, ctx) : null),
});
export const legacyJsonMap = (c) => ({
  in(v, where) {
    if (!_isObj(v)) throw new BoundaryError(where, "an object", v);
    const out = new BsMap();
    for (const k of Object.keys(v)) {
      const key = _jsStr.in(k, where);
      out.entries.set(key, [key, c.in(v[k], where + "." + k)]);
    }
    return out;
  },
  out: (m, ctx) => Object.fromEntries(Array.from(m, ([k, v]) => [k, c.out(v, ctx)])),
});
export const legacyJsonStruct = (name, fields) => ({
  in(v, where) {
    if (!_isObj(v)) throw new BoundaryError(where, name, v);
    return _legacyFieldsIn({}, fields, v, where);
  },
  out: (v, ctx) => Object.fromEntries(fields.map(([theirs, ours, c]) => [theirs, c().out(v[ours], ctx)])),
});
export const legacyJsonEnum = (name, variants) => _jsEnum(name, variants, _legacyFieldsIn);
export const jsonMap = legacyJsonMap;

export function Json_parse(text, type) {
  if (type && typeof type.in === "function") {
    try { return type.in(JSON.parse(text), "JSON"); }
    catch (e) {
      if (e instanceof BoundaryError) throw new Fail(e.where + ": expected " + e.expected + ", got " + e.got);
      if (e instanceof SyntaxError) throw new Fail("not JSON");
      if (e instanceof RangeError || e.name === "InternalError") throw new Fail("nested too deeply");
      throw e;
    }
  }
  const r = Json_decode(type, text);
  if (r.tag === 0) return r._0;
  throw new Fail(r._0.path + ": " + r._0.message);
}
export const Json_text = (value, type) =>
  type && typeof type.out === "function" ? JSON.stringify(type.out(value)) : Json_encode(type, value);
