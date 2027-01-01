import { None } from "./core.js";
import { BsMap, BsSet } from "./collections.js";

const BAD = /*#__PURE__*/ Symbol("bad");
const hasOwn = Object.prototype.hasOwnProperty;
const MAX_JSON_DEPTH = 256;

const I32_MIN = -2147483648;
const I32_MAX = 2147483647;
const U32_MAX = 4294967295;
const I64_MAX = 9223372036854775807n;
const U64_MAX = 18446744073709551615n;

const INT_STR_RE = /^-?\d+$/;
const UNSAFE_INT_RE = /\d{16,}/;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const utf8Decoder = /*#__PURE__*/ new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function fail(err, path, message) {
  err.path = path;
  err.message = message;
  return BAD;
}

const wellFormed = (s) => (typeof s.toWellFormed === "function" ? s.toWellFormed() : s);

function writeWith(d, v, buf) {
  if (typeof d.write === "function") {
    d.write(v, buf);
  } else {
    d.json_write(v, buf);
  }
}

function readWith(d, raw, path, err) {
  const depth = (err.depth ?? 0) + 1;
  if (depth > MAX_JSON_DEPTH) {
    return fail(err, path, "nesting depth exceeded");
  }
  err.depth = depth;
  try {
    if (typeof d.read === "function") {
      return d.read(raw, path, err);
    }
    const res = d.json_read(raw, path);
    if (res && res.tag === 0) return res._0;
    const e = res && res._0;
    return fail(err, e?.path ?? path, e?.message ?? "invalid JSON value");
  } finally {
    err.depth = depth - 1;
  }
}

function codec(c) {
  c.json_write = c.write;
  c.json_read = function (raw, path) {
    const err = { path: "", message: "", depth: 0 };
    const startPath = path ?? "$";
    let val;
    try {
      val = c.read(raw, startPath, err);
    } catch (e) {
      if (e instanceof RangeError || e?.name === "InternalError") {
        return { tag: 1, _0: { path: err.path || startPath, message: "nesting depth exceeded" } };
      }
      throw e;
    }
    if (val === BAD) return { tag: 1, _0: { path: err.path, message: err.message } };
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
  read(raw, path, err) {
    if (typeof raw !== "boolean") {
      return fail(err, path, "expected boolean");
    }
    return raw;
  },
});

export const jsonI32 = /*#__PURE__*/ codec({
  write(v, buf) {
    buf.s += String(v | 0);
  },
  read(raw, path, err) {
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < I32_MIN || raw > I32_MAX) {
      return fail(err, path, "expected i32");
    }
    return raw === 0 ? 0 : raw;
  },
});

export const jsonU32 = /*#__PURE__*/ codec({
  write(v, buf) {
    buf.s += String(v >>> 0);
  },
  read(raw, path, err) {
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > U32_MAX) {
      return fail(err, path, "expected u32");
    }
    return raw === 0 ? 0 : raw;
  },
});

export const jsonI64 = /*#__PURE__*/ codec({
  write(v, buf) {
    buf.s += String(v);
  },
  read(raw, path, err) {
    if (typeof raw === "bigint") {
      if (raw < -9223372036854775808n || raw > I64_MAX) {
        return fail(err, path, "i64 out of range");
      }
      return raw;
    }
    if (typeof raw === "number") {
      if (!Number.isSafeInteger(raw)) {
        return fail(err, path, "expected safe integer or i64 string");
      }
      return BigInt(raw);
    }
    if (typeof raw === "string") {
      if (!INT_STR_RE.test(raw)) {
        return fail(err, path, "expected valid i64 string");
      }
      const n = BigInt(raw);
      if (n < -9223372036854775808n || n > I64_MAX) {
        return fail(err, path, "i64 out of range");
      }
      return n;
    }
    return fail(err, path, "expected i64");
  },
});

export const jsonU64 = /*#__PURE__*/ codec({
  write(v, buf) {
    buf.s += String(v);
  },
  read(raw, path, err) {
    if (typeof raw === "bigint") {
      if (raw < 0n || raw > U64_MAX) {
        return fail(err, path, "u64 out of range");
      }
      return raw;
    }
    if (typeof raw === "number") {
      if (!Number.isSafeInteger(raw) || raw < 0) {
        return fail(err, path, "expected non-negative safe integer or u64 string");
      }
      return BigInt(raw);
    }
    if (typeof raw === "string") {
      if (!INT_STR_RE.test(raw)) {
        return fail(err, path, "expected valid u64 string");
      }
      const n = BigInt(raw);
      if (n < 0n || n > U64_MAX) {
        return fail(err, path, "u64 out of range");
      }
      return n;
    }
    return fail(err, path, "expected u64");
  },
});

export const jsonF64 = /*#__PURE__*/ codec({
  write(v, buf) {
    buf.s += Number.isFinite(v) ? String(v) : "null";
  },
  read(raw, path, err) {
    if (typeof raw === "bigint") {
      const n = Number(raw);
      if (!Number.isFinite(n)) {
        return fail(err, path, "expected finite number");
      }
      return n;
    }
    if (typeof raw !== "number" || !Number.isFinite(raw)) {
      return fail(err, path, "expected finite number");
    }
    return raw;
  },
});

export const jsonStr = /*#__PURE__*/ codec({
  write(v, buf) {
    buf.s += JSON.stringify(v);
  },
  read(raw, path, err) {
    if (typeof raw !== "string") {
      return fail(err, path, "expected string");
    }
    return wellFormed(raw);
  },
});

export const jsonUnit = /*#__PURE__*/ codec({
  write(_v, buf) {
    buf.s += "null";
  },
  read(raw, path, err) {
    if (raw !== null) {
      return fail(err, path, "expected null");
    }
    return undefined;
  },
});

export const jsonBytes = /*#__PURE__*/ codec({
  write(v, buf) {
    buf.s += '"';
    buf.s += bytesToBase64(v);
    buf.s += '"';
  },
  read(raw, path, err) {
    if (typeof raw !== "string") {
      return fail(err, path, "expected base64 string");
    }
    if (!BASE64_RE.test(raw)) {
      return fail(err, path, "invalid base64");
    }
    return base64ToBytes(raw);
  },
});

// ---------------------------------------------------------------------------
// Container Json dictionaries
// ---------------------------------------------------------------------------

export function jsonOption(d) {
  return codec({
    write(v, buf) {
      if (v.tag === 0) {
        buf.s += "null";
      } else {
        writeWith(d, v._0, buf);
      }
    },
    read(raw, path, err) {
      if (raw === null || raw === undefined) {
        return None;
      }
      const val = readWith(d, raw, path, err);
      if (val === BAD) return BAD;
      return { tag: 1, _0: val };
    },
  });
}

export function jsonList(d) {
  return codec({
    write(v, buf) {
      buf.s += "[";
      for (let i = 0; i < v.length; i++) {
        if (i > 0) buf.s += ",";
        writeWith(d, v[i], buf);
      }
      buf.s += "]";
    },
    read(raw, path, err) {
      if (!Array.isArray(raw)) {
        return fail(err, path, "expected array");
      }
      const out = new Array(raw.length);
      for (let i = 0; i < raw.length; i++) {
        const val = readWith(d, raw[i], path + "[" + i + "]", err);
        if (val === BAD) return BAD;
        out[i] = val;
      }
      return out;
    },
  });
}

export function jsonTuple(ds) {
  const len = ds.length;
  return codec({
    write(v, buf) {
      buf.s += "[";
      for (let i = 0; i < len; i++) {
        if (i > 0) buf.s += ",";
        writeWith(ds[i], v[i], buf);
      }
      buf.s += "]";
    },
    read(raw, path, err) {
      if (!Array.isArray(raw) || raw.length !== len) {
        return fail(err, path, "expected tuple of length " + len);
      }
      const out = new Array(len);
      for (let i = 0; i < len; i++) {
        const val = readWith(ds[i], raw[i], path + "[" + i + "]", err);
        if (val === BAD) return BAD;
        out[i] = val;
      }
      return out;
    },
  });
}

export function jsonMapStr(dv) {
  return codec({
    write(v, buf) {
      buf.s += "{";
      let first = true;
      for (const [k, val] of v) {
        if (!first) buf.s += ",";
        first = false;
        buf.s += JSON.stringify(k);
        buf.s += ":";
        writeWith(dv, val, buf);
      }
      buf.s += "}";
    },
    read(raw, path, err) {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        return fail(err, path, "expected object");
      }
      const m = new BsMap();
      const keys = Object.keys(raw);
      for (let i = 0; i < keys.length; i++) {
        const rawK = keys[i];
        const k = wellFormed(rawK);
        const val = readWith(dv, raw[rawK], path + "." + k, err);
        if (val === BAD) return BAD;
        m.entries.set(k, [k, val]);
      }
      return m;
    },
  });
}

export function jsonSet(dKey, d) {
  return codec({
    write(v, buf) {
      buf.s += "[";
      let first = true;
      for (const x of v) {
        if (!first) buf.s += ",";
        first = false;
        writeWith(d, x, buf);
      }
      buf.s += "]";
    },
    read(raw, path, err) {
      if (!Array.isArray(raw)) {
        return fail(err, path, "expected array");
      }
      const s = new BsSet();
      for (let i = 0; i < raw.length; i++) {
        const val = readWith(d, raw[i], path + "[" + i + "]", err);
        if (val === BAD) return BAD;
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

export function jsonStruct(name, fields, fastPlain = false) {
  const len = fields.length;
  const prefixes = new Array(len);
  for (let i = 0; i < len; i++) {
    prefixes[i] = (i === 0 ? "{" : ",") + JSON.stringify(fields[i][0]) + ":";
  }

  return codec({
    write: fastPlain
      ? function writeFast(v, buf) {
          if (len === 0) {
            buf.s += "{}";
            return;
          }
          let s = buf.s;
          for (let i = 0; i < len; i++) {
            s += prefixes[i];
            const tmp = { s: "" };
            writeWith(fields[i][2](), v[fields[i][1]], tmp);
            s += tmp.s;
          }
          buf.s = s + "}";
        }
      : function writeStruct(v, buf) {
          if (len === 0) {
            buf.s += "{}";
            return;
          }
          for (let i = 0; i < len; i++) {
            buf.s += prefixes[i];
            writeWith(fields[i][2](), v[fields[i][1]], buf);
          }
          buf.s += "}";
        },
    read(raw, path, err) {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        return fail(err, path, "expected object for " + name);
      }
      const out = {};
      for (let i = 0; i < len; i++) {
        const field = fields[i];
        const jsonKey = field[0];
        const blsKey = field[1];
        if (!hasOwn.call(raw, jsonKey)) {
          if (typeof field[3] === "function") {
            out[blsKey] = field[3]();
            continue;
          }
          const val = readWith(field[2](), undefined, path + "." + jsonKey, err);
          if (val === BAD) return BAD;
          out[blsKey] = val;
          continue;
        }
        const val = readWith(field[2](), raw[jsonKey], path + "." + jsonKey, err);
        if (val === BAD) return BAD;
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
    const fieldPrefixes = new Array(fields.length);
    for (let j = 0; j < fields.length; j++) {
      fieldPrefixes[j] = "," + JSON.stringify(fields[j][0]) + ":";
    }
    const entry = {
      tag: i,
      name: variantName,
      encodedName,
      fields,
      fieldPrefixes,
    };
    meta[i] = entry;
    byName.set(variantName, entry);
  }

  return codec({
    write(v, buf) {
      const entry = meta[v.tag];
      if (!entry) {
        buf.s += "null";
        return;
      }
      if (entry.fields.length === 0) {
        buf.s += entry.encodedName;
        return;
      }
      buf.s += tagKeyPrefix;
      buf.s += entry.encodedName;
      for (let i = 0; i < entry.fields.length; i++) {
        buf.s += entry.fieldPrefixes[i];
        writeWith(entry.fields[i][2](), v[entry.fields[i][1]], buf);
      }
      buf.s += "}";
    },
    read(raw, path, err) {
      if (typeof raw === "string") {
        const entry = byName.get(raw);
        if (!entry || entry.fields.length !== 0) {
          return fail(err, path, "unknown unit variant " + raw + " for " + name);
        }
        return { tag: entry.tag };
      }
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        return fail(err, path, "expected variant for " + name);
      }
      if (!hasOwn.call(raw, tagKey) || typeof raw[tagKey] !== "string") {
        return fail(err, path, "missing or invalid tag key '" + tagKey + "' for " + name);
      }
      const tagName = raw[tagKey];
      const entry = byName.get(tagName);
      if (!entry) {
        return fail(err, path, "unknown variant " + tagName + " for " + name);
      }
      const out = { tag: entry.tag };
      for (let i = 0; i < entry.fields.length; i++) {
        const field = entry.fields[i];
        const jsonKey = field[0];
        const blsKey = field[1];
        if (!hasOwn.call(raw, jsonKey)) {
          if (typeof field[3] === "function") {
            out[blsKey] = field[3]();
            continue;
          }
          const val = readWith(field[2](), undefined, path + "." + jsonKey, err);
          if (val === BAD) return BAD;
          out[blsKey] = val;
          continue;
        }
        const val = readWith(field[2](), raw[jsonKey], path + "." + jsonKey, err);
        if (val === BAD) return BAD;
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
        buf.s += Number.isFinite(v._0) ? String(v._0) : "null";
        return;
      case 3:
        buf.s += JSON.stringify(v._0);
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
          buf.s += JSON.stringify(k);
          buf.s += ":";
          jsonValue.write(val, buf);
        }
        buf.s += "}";
        return;
      }
      default:
        buf.s += "null";
    }
  },
  read(raw, path, err) {
    if (raw === null) {
      return { tag: 0 };
    }
    const t = typeof raw;
    if (t === "boolean") {
      return { tag: 1, _0: raw };
    }
    if (t === "number") {
      if (!Number.isFinite(raw)) {
        return fail(err, path, "expected finite number");
      }
      return { tag: 2, _0: raw };
    }
    if (t === "bigint") {
      const n = Number(raw);
      if (!Number.isFinite(n)) {
        return fail(err, path, "expected finite number");
      }
      return { tag: 2, _0: n };
    }
    if (t === "string") {
      return { tag: 3, _0: wellFormed(raw) };
    }
    if (Array.isArray(raw)) {
      const nextDepth = (err.depth ?? 0) + 1;
      if (nextDepth > MAX_JSON_DEPTH) {
        return fail(err, path, "nesting depth exceeded");
      }
      err.depth = nextDepth;
      try {
        const out = new Array(raw.length);
        for (let i = 0; i < raw.length; i++) {
          const val = jsonValue.read(raw[i], path + "[" + i + "]", err);
          if (val === BAD) return BAD;
          out[i] = val;
        }
        return { tag: 4, _0: out };
      } finally {
        err.depth = nextDepth - 1;
      }
    }
    if (t === "object") {
      const nextDepth = (err.depth ?? 0) + 1;
      if (nextDepth > MAX_JSON_DEPTH) {
        return fail(err, path, "nesting depth exceeded");
      }
      err.depth = nextDepth;
      try {
        const m = new BsMap();
        const keys = Object.keys(raw);
        for (let i = 0; i < keys.length; i++) {
          const rawK = keys[i];
          const k = wellFormed(rawK);
          const val = jsonValue.read(raw[rawK], path + "." + k, err);
          if (val === BAD) return BAD;
          m.entries.set(k, [k, val]);
        }
        return { tag: 5, _0: m };
      } finally {
        err.depth = nextDepth - 1;
      }
    }
    return fail(err, path, "unsupported JSON value");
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
  const err = { path: "", message: "", depth: 0 };
  let val;
  try {
    val = readWith(dJson, raw, "$", err);
  } catch (e) {
    if (e instanceof RangeError || e?.name === "InternalError") {
      return {
        tag: 1,
        _0: { path: err.path || "$", message: "nesting depth exceeded" },
      };
    }
    throw e;
  }
  if (val === BAD) {
    return { tag: 1, _0: { path: err.path, message: err.message } };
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
