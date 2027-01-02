import { Fail, None, trap } from "./core.js";

const Some = (x) => ({ tag: 1, _0: x });
const Ok = (x) => ({ tag: 0, _0: x });
const Err = (e) => ({ tag: 1, _0: e });

export const DbError = {
  Constraint: (msg) => ({ tag: 0, _0: msg }),
  Serialization: { tag: 1 },
  Timeout: { tag: 2 },
  Connection: (msg) => ({ tag: 3, _0: msg }),
  Query: (msg) => ({ tag: 4, _0: msg }),
  Decode: (msg) => ({ tag: 5, _0: msg }),
  Failed: (msg) => ({ tag: 6, _0: msg }),
};

export const DbValue = {
  Null: { tag: 0 },
  Bool: (b) => ({ tag: 1, _0: Boolean(b) }),
  Int: (n) => ({ tag: 2, _0: typeof n === "bigint" ? n : BigInt(n) }),
  Float: (f) => ({ tag: 3, _0: Number(f) }),
  Text: (s) => ({ tag: 4, _0: String(s) }),
  Bytes: (u) => ({ tag: 5, _0: u instanceof Uint8Array ? u : new Uint8Array(u) }),
};

const I32_MIN = -2147483648;
const I32_MAX = 2147483647;
const INT_STR_RE = /^-?\d+$/;

function failDecode(col, expected, value) {
  const actual =
    value === null
      ? "null"
      : value === undefined
        ? "undefined"
        : value instanceof Uint8Array
          ? "Uint8Array"
          : typeof value;
  throw new Fail(DbError.Decode(`column "${col}": expected ${expected}, got ${actual}`));
}

const hasOwn = Object.prototype.hasOwnProperty;
const ROW_RAW = Symbol.for("bls.dbRowRaw");
const nodeMod = (m) => ["node", m].join(":");

function readRaw(row, col) {
  const src =
    row !== null && typeof row === "object" && ROW_RAW in row ? row[ROW_RAW] : row;
  if (src === null || typeof src !== "object") {
    throw new Fail(DbError.Decode(`expected row object for column "${col}"`));
  }
  if (src instanceof Map) {
    return src.get(col);
  }
  if (!hasOwn.call(src, col)) {
    return undefined;
  }
  return src[col];
}

function extractFailPayload(err) {
  if (err && typeof err === "object") {
    if ("value" in err) return err.value;
    if ("payload" in err) return err.payload;
    if ("err" in err) return err.err;
    if ("_0" in err) return err._0;
  }
  return err;
}

function raw_i64(row, col) {
  const v = readRaw(row, col);
  if (typeof v === "bigint") return v;
  if (typeof v === "number") {
    if (Number.isInteger(v)) return BigInt(v);
    failDecode(col, "i64", v);
  }
  if (typeof v === "string" && INT_STR_RE.test(v)) return BigInt(v);
  failDecode(col, "i64", v);
}

function raw_opt_i64(row, col) {
  const v = readRaw(row, col);
  if (v === null || v === undefined) return None;
  if (typeof v === "bigint") return Some(v);
  if (typeof v === "number") {
    if (Number.isInteger(v)) return Some(BigInt(v));
    failDecode(col, "i64?", v);
  }
  if (typeof v === "string" && INT_STR_RE.test(v)) return Some(BigInt(v));
  failDecode(col, "i64?", v);
}

function raw_i32(row, col) {
  const v = readRaw(row, col);
  if (typeof v === "number") {
    if (Number.isInteger(v) && v >= I32_MIN && v <= I32_MAX) return v;
    failDecode(col, "i32", v);
  }
  if (typeof v === "bigint") {
    if (v >= BigInt(I32_MIN) && v <= BigInt(I32_MAX)) return Number(v);
    failDecode(col, "i32", v);
  }
  if (typeof v === "string" && INT_STR_RE.test(v)) {
    const n = Number(v);
    if (Number.isInteger(n) && n >= I32_MIN && n <= I32_MAX) return n;
  }
  failDecode(col, "i32", v);
}

function raw_opt_i32(row, col) {
  const v = readRaw(row, col);
  if (v === null || v === undefined) return None;
  if (typeof v === "number") {
    if (Number.isInteger(v) && v >= I32_MIN && v <= I32_MAX) return Some(v);
    failDecode(col, "i32?", v);
  }
  if (typeof v === "bigint") {
    if (v >= BigInt(I32_MIN) && v <= BigInt(I32_MAX)) return Some(Number(v));
    failDecode(col, "i32?", v);
  }
  if (typeof v === "string" && INT_STR_RE.test(v)) {
    const n = Number(v);
    if (Number.isInteger(n) && n >= I32_MIN && n <= I32_MAX) return Some(n);
  }
  failDecode(col, "i32?", v);
}

function raw_f64(row, col) {
  const v = readRaw(row, col);
  if (typeof v === "number") return v;
  if (typeof v === "bigint") return Number(v);
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (!Number.isNaN(n)) return n;
  }
  failDecode(col, "f64", v);
}

function raw_opt_f64(row, col) {
  const v = readRaw(row, col);
  if (v === null || v === undefined) return None;
  if (typeof v === "number") return Some(v);
  if (typeof v === "bigint") return Some(Number(v));
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (!Number.isNaN(n)) return Some(n);
  }
  failDecode(col, "f64?", v);
}

function raw_bool(row, col) {
  const v = readRaw(row, col);
  if (typeof v === "boolean") return v;
  if (v === 1 || v === 1n) return true;
  if (v === 0 || v === 0n) return false;
  failDecode(col, "bool", v);
}

function raw_opt_bool(row, col) {
  const v = readRaw(row, col);
  if (v === null || v === undefined) return None;
  if (typeof v === "boolean") return Some(v);
  if (v === 1 || v === 1n) return Some(true);
  if (v === 0 || v === 0n) return Some(false);
  failDecode(col, "bool?", v);
}

function raw_str(row, col) {
  const v = readRaw(row, col);
  if (typeof v === "string") return v;
  failDecode(col, "str", v);
}

function raw_opt_str(row, col) {
  const v = readRaw(row, col);
  if (v === null || v === undefined) return None;
  if (typeof v === "string") return Some(v);
  failDecode(col, "str?", v);
}

function raw_bytes(row, col) {
  const v = readRaw(row, col);
  if (v instanceof Uint8Array) return v;
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (Array.isArray(v) && v.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)) {
    return Uint8Array.from(v);
  }
  failDecode(col, "bytes", v);
}

function raw_opt_bytes(row, col) {
  const v = readRaw(row, col);
  if (v === null || v === undefined) return None;
  if (v instanceof Uint8Array) return Some(v);
  if (ArrayBuffer.isView(v)) return Some(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
  if (v instanceof ArrayBuffer) return Some(new Uint8Array(v));
  if (Array.isArray(v) && v.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)) {
    return Some(Uint8Array.from(v));
  }
  failDecode(col, "bytes?", v);
}

const wrapResult = (fn) => (row, col) => {
  try {
    return Ok(fn(row, col));
  } catch (err) {
    if (err instanceof Fail) return Err(extractFailPayload(err));
    throw err;
  }
};

export const DbRow_i64 = wrapResult(raw_i64);
export const DbRow_opt_i64 = wrapResult(raw_opt_i64);
export const DbRow_i32 = wrapResult(raw_i32);
export const DbRow_opt_i32 = wrapResult(raw_opt_i32);
export const DbRow_f64 = wrapResult(raw_f64);
export const DbRow_opt_f64 = wrapResult(raw_opt_f64);
export const DbRow_bool = wrapResult(raw_bool);
export const DbRow_opt_bool = wrapResult(raw_opt_bool);
export const DbRow_str = wrapResult(raw_str);
export const DbRow_opt_str = wrapResult(raw_opt_str);
export const DbRow_bytes = wrapResult(raw_bytes);
export const DbRow_opt_bytes = wrapResult(raw_opt_bytes);

const KIND_ACCESSORS = {
  i64: raw_i64,
  i32: raw_i32,
  f64: raw_f64,
  bool: raw_bool,
  str: raw_str,
  bytes: raw_bytes,
  opt_i64: raw_opt_i64,
  opt_i32: raw_opt_i32,
  opt_f64: raw_opt_f64,
  opt_bool: raw_opt_bool,
  opt_str: raw_opt_str,
  opt_bytes: raw_opt_bytes,
};

function isResult(val) {
  return (
    val !== null &&
    typeof val === "object" &&
    (val.tag === 0 || val.tag === 1) &&
    hasOwn.call(val, "_0")
  );
}

export function DbRow_decode(dFromRow, row) {
  try {
    const val = typeof dFromRow === "function" ? dFromRow(row) : dFromRow.from_row(row);
    if (isResult(val)) return val;
    return Ok(val);
  } catch (err) {
    if (err instanceof Fail) {
      return Err(extractFailPayload(err));
    }
    throw err;
  }
}

export function fromRowStruct(name, fields) {
  const n = fields.length;
  const cols = new Array(n);
  const blsFields = new Array(n);
  const readers = new Array(n);

  for (let i = 0; i < n; i++) {
    const [colName, blsField, kind] = fields[i];
    const reader = hasOwn.call(KIND_ACCESSORS, kind) ? KIND_ACCESSORS[kind] : undefined;
    if (!reader) {
      throw new Fail(DbError.Decode(`struct "${name}": unknown field kind "${kind}"`));
    }
    cols[i] = colName;
    blsFields[i] = blsField;
    readers[i] = reader;
  }

  return {
    from_row(row) {
      try {
        const out = {};
        for (let i = 0; i < n; i++) {
          out[blsFields[i]] = readers[i](row, cols[i]);
        }
        return Ok(out);
      } catch (err) {
        if (err instanceof Fail) {
          return Err(extractFailPayload(err));
        }
        throw err;
      }
    },
  };
}

export function encodeDbValue(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "object" && "tag" in v) {
    switch (v.tag) {
      case 0:
        return null;
      case 1:
        return v._0 ? 1 : 0;
      case 2:
        return typeof v._0 === "bigint" ? v._0 : BigInt(v._0);
      case 3:
        return Number(v._0);
      case 4:
        return String(v._0);
      case 5:
        return v._0 instanceof Uint8Array ? v._0 : new Uint8Array(v._0);
      default:
        throw new Fail(DbError.Query(`unknown DbValue tag: ${v.tag}`));
    }
  }
  if (typeof v === "boolean") return v ? 1 : 0;
  return v;
}

class RollbackSentinel {
  constructor(result) {
    this.result = result;
  }
}

export async function dbTransactionResult(callerCtx, body) {
  const db = callerCtx?.std$Db;
  if (!db || typeof db.transaction !== "function") {
    trap("dbTransactionResult: callerCtx.std$Db.transaction is missing");
  }
  try {
    return await db.transaction(callerCtx, async (txCtx) => {
      const res = await body(txCtx);
      if (res && typeof res === "object" && res.tag === 1) {
        throw new RollbackSentinel(res);
      }
      return res;
    });
  } catch (err) {
    if (err instanceof RollbackSentinel) {
      return err.result;
    }
    throw err;
  }
}

export function mapSqliteError(err) {
  const msg = err?.message ? String(err.message) : String(err);
  const code = typeof err?.errcode === "number" ? err.errcode & 0xff : 0;
  const strCode = typeof err?.code === "string" ? err.code : "";

  if (
    code === 19 ||
    strCode.startsWith("SQLITE_CONSTRAINT") ||
    /CONSTRAINT/i.test(msg)
  ) {
    return DbError.Constraint(msg);
  }
  if (
    code === 5 ||
    code === 6 ||
    strCode === "SQLITE_BUSY" ||
    strCode === "SQLITE_LOCKED" ||
    /database is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(msg)
  ) {
    return DbError.Timeout;
  }
  if (
    code === 14 ||
    code === 10 ||
    code === 26 ||
    strCode.startsWith("SQLITE_CANTOPEN") ||
    strCode.startsWith("SQLITE_IOERR") ||
    strCode === "SQLITE_NOTADB"
  ) {
    return DbError.Connection(msg);
  }
  return DbError.Query(msg);
}

function parseMigrationVersion(m) {
  let raw = m?.version;
  if (raw === undefined || raw === null || raw === "") {
    if (typeof m?.name === "string") {
      const match = m.name.trim().match(/^(\d+)/);
      if (match) {
        raw = match[1];
      }
    }
  }
  const version = typeof raw === "bigint" ? Number(raw) : Number(raw);
  if (!Number.isSafeInteger(version)) {
    throw new Fail(
      DbError.Query(
        `migration "${m?.name ?? "(unnamed)"}" has invalid version: ${String(m?.version)}`
      )
    );
  }
  return version;
}

const DOLLAR_TAG_RE = /^\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/;

function splitSqlStatements(sql) {
  const statements = [];
  const len = sql.length;
  let start = 0;
  let hasCode = false;

  for (let i = 0; i < len; i++) {
    const ch = sql[i];

    // Whitespace
    if (/\s/.test(ch)) continue;

    // Line comment (-- ...)
    if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < len && sql[i] !== "\n") i++;
      continue;
    }

    // Block comment (/* ... */ with nesting)
    if (ch === "/" && sql[i + 1] === "*") {
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          i += 2;
          depth++;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          i += 2;
          depth--;
        } else {
          i++;
        }
      }
      i--;
      continue;
    }

    // Statement terminator
    if (ch === ";") {
      if (hasCode) {
        const stmt = sql.slice(start, i).trim();
        if (stmt.length > 0) statements.push(stmt);
      }
      start = i + 1;
      hasCode = false;
      continue;
    }

    hasCode = true;

    // Escape string literal (E'...' / e'...')
    if (
      (ch === "E" || ch === "e") &&
      sql[i + 1] === "'" &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(sql[i - 1]))
    ) {
      i += 2;
      while (i < len) {
        const c = sql[i];
        if (c === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (c === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          break;
        }
        i++;
      }
      continue;
    }

    // Standard single-quoted string literal ('...')
    if (ch === "'") {
      i++;
      while (i < len) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          break;
        }
        i++;
      }
      continue;
    }

    // Double-quoted identifier ("...")
    if (ch === '"') {
      i++;
      while (i < len) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            i += 2;
            continue;
          }
          break;
        }
        i++;
      }
      continue;
    }

    // Dollar-quoted string ($tag$...$tag$)
    if (ch === "$" && (i === 0 || !/[A-Za-z0-9_\u0080-\uffff]/.test(sql[i - 1]))) {
      const m = sql.slice(i).match(DOLLAR_TAG_RE);
      if (m) {
        const tag = m[0];
        const end = sql.indexOf(tag, i + tag.length);
        if (end !== -1) {
          i = end + tag.length - 1;
          continue;
        }
      }
    }
  }

  if (hasCode) {
    const tail = sql.slice(start).trim();
    if (tail.length > 0) statements.push(tail);
  }

  return statements;
}

export async function migrateDb(db, migrations) {
  const target = db?.std$Db ?? db;
  try {
    await target.execute(
      `CREATE TABLE IF NOT EXISTS _bls_migrations (
        version BIGINT PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      )`,
      []
    );
  } catch (err) {
    // PostgreSQL can raise 23505 on pg_type_typname_nsp_index if two callers race CREATE TABLE IF NOT EXISTS.
    if (!(err instanceof Fail && err.value?.tag === 0)) {
      throw err;
    }
  }

  const existingRows = await target.query(
    "SELECT version FROM _bls_migrations",
    []
  );
  const appliedSet = new Set();
  for (let i = 0; i < existingRows.length; i++) {
    appliedSet.add(Number(existingRows[i].version));
  }

  const ordered = [...migrations].map((m) => {
    const version = parseMigrationVersion(m);
    return {
      version,
      name: m?.name ?? `migration_${version}`,
      sql: m?.sql ?? "",
    };
  });
  ordered.sort((a, b) => a.version - b.version);

  const newlyApplied = [];
  const callerCtx = { std$Db: target };

  for (const m of ordered) {
    if (appliedSet.has(m.version)) continue;
    let didApply = false;
    await target.transaction(callerCtx, async (txCtx) => {
      const txDb = txCtx?.std$Db ?? target;
      if (target?.dialect === "postgres" || txDb?.dialect === "postgres") {
        await txDb.query("SELECT pg_advisory_xact_lock(7283910421849301)", []);
      }
      const existing = await txDb.query(
        "SELECT 1 FROM _bls_migrations WHERE version = ?",
        [DbValue.Int(BigInt(m.version))]
      );
      if (Array.isArray(existing) && existing.length > 0) {
        return;
      }
      if (typeof txDb.exec === "function") {
        await txDb.exec(m.sql);
      } else {
        const stmts = splitSqlStatements(m.sql);
        for (let i = 0; i < stmts.length; i++) {
          await txDb.execute(stmts[i], []);
        }
      }
      await txDb.execute(
        "INSERT INTO _bls_migrations (version, name, applied_at) VALUES (?, ?, ?)",
        [
          DbValue.Int(BigInt(m.version)),
          DbValue.Text(m.name),
          DbValue.Text(new Date().toISOString()),
        ]
      );
      didApply = true;
    });
    appliedSet.add(m.version);
    if (didApply) {
      newlyApplied.push(m.version);
    }
  }

  return { applied: newlyApplied.length, versions: newlyApplied };
}

function stripLeadingSqlComments(sql) {
  let i = 0;
  const len = sql.length;
  while (i < len) {
    while (i < len && /\s/.test(sql[i])) i++;
    if (sql[i] === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < len && sql[i] !== "\n") i++;
      continue;
    }
    if (sql[i] === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i < len && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      if (i < len) i += 2;
      continue;
    }
    break;
  }
  return sql.slice(i);
}

function isInsertOrReplace(sql) {
  return /^(?:INSERT|REPLACE)\b/i.test(stripLeadingSqlComments(sql));
}

function isReadOnlyQuery(sql) {
  const s = stripLeadingSqlComments(String(sql));
  if (/^(?:SELECT|VALUES)\b/i.test(s)) return true;
  if (!/^WITH\b/i.test(s)) return false;

  // Walk tokens after WITH at parenthesis depth 0 to find the main statement verb.
  let depth = 0;
  const len = s.length;
  let i = 4; // skip "WITH"
  while (i < len) {
    const ch = s[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "-" && s[i + 1] === "-") {
      i += 2;
      while (i < len && s[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && s[i + 1] === "*") {
      i += 2;
      while (i < len && !(s[i] === "*" && s[i + 1] === "/")) i++;
      if (i < len) i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i++;
      while (i < len) {
        if (s[i] === quote) {
          if (s[i + 1] === quote) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "[") {
      i++;
      while (i < len && s[i] !== "]") i++;
      if (i < len) i++;
      continue;
    }
    if (ch === "(") {
      depth++;
      i++;
      continue;
    }
    if (ch === ")") {
      if (depth > 0) depth--;
      i++;
      continue;
    }
    if (depth === 0 && /[A-Za-z_]/.test(ch)) {
      const start = i;
      i++;
      while (i < len && /[A-Za-z0-9_$]/.test(s[i])) i++;
      const word = s.slice(start, i).toUpperCase();
      if (word === "SELECT" || word === "VALUES") return true;
      if (
        word === "INSERT" ||
        word === "UPDATE" ||
        word === "DELETE" ||
        word === "REPLACE"
      ) {
        return false;
      }
      continue;
    }
    i++;
  }
  return false;
}

function resolveBeginSql(txMode) {
  const mode = typeof txMode === "string" ? txMode.toLowerCase() : "";
  if (mode === "immediate") return "BEGIN IMMEDIATE";
  if (mode === "deferred") return "BEGIN DEFERRED";
  if (mode === "exclusive") return "BEGIN EXCLUSIVE";
  throw new Fail(
    DbError.Query(
      `invalid sqlite txMode "${String(txMode)}" (expected "immediate", "deferred", or "exclusive")`
    )
  );
}

function encodeArgs(args) {
  if (!args || args.length === 0) return [];
  const out = new Array(args.length);
  for (let i = 0; i < args.length; i++) {
    out[i] = encodeDbValue(args[i]);
  }
  return out;
}

const SQLITE_WORKER_CODE = `"use strict";
(async () => {
  const nodeMod = (m) => ["node", m].join(":");
  const { parentPort, workerData } = await import(nodeMod("worker_threads"));
  function loadSqlite() {
    if (typeof process === "undefined" || typeof process.getBuiltinModule !== "function") return null;
    const emit = process.emitWarning;
    process.emitWarning = (warning, ...rest) => {
      if (!String(warning?.message ?? warning).startsWith("SQLite is an experimental feature")) {
        emit.call(process, warning, ...rest);
      }
    };
    try { return process.getBuiltinModule(nodeMod("sqlite")); } finally { process.emitWarning = emit; }
  }
  const { DatabaseSync } = loadSqlite() ?? await import(nodeMod("sqlite"));

  function serializeError(err) {
    return {
      message: err && err.message !== undefined ? String(err.message) : String(err),
      errcode: typeof err?.errcode === "number" ? err.errcode : undefined,
      code: typeof err?.code === "string" ? err.code : undefined,
      errstr: typeof err?.errstr === "string" ? err.errstr : undefined,
    };
  }

  const cacheSize = workerData.cacheSize;
  const stmtCache = new Map();
  let hits = 0;
  let misses = 0;
  let raw;

  try {
    raw = new DatabaseSync(workerData.path);
    raw.exec("PRAGMA busy_timeout = " + workerData.busyTimeoutMs + ";");
    if (workerData.readOnly) {
      raw.exec("PRAGMA query_only = ON;");
    } else {
      raw.exec("PRAGMA foreign_keys = ON;");
      if (workerData.wal && workerData.path !== ":memory:") {
        raw.exec("PRAGMA journal_mode = WAL;");
      }
    }
  } catch (err) {
    try {
      if (raw) raw.close();
    } catch {}
    parentPort.postMessage({ type: "init_error", error: serializeError(err) });
    return;
  }

  function getStmt(sql) {
    const cached = stmtCache.get(sql);
    if (cached !== undefined) {
      hits++;
      stmtCache.delete(sql);
      stmtCache.set(sql, cached);
      return cached;
    }
    misses++;
    const stmt = raw.prepare(sql);
    if (typeof stmt.setReadBigInts === "function") {
      stmt.setReadBigInts(true);
    }
    if (cacheSize > 0) {
      if (stmtCache.size >= cacheSize) {
        const oldestKey = stmtCache.keys().next().value;
        stmtCache.delete(oldestKey);
      }
      stmtCache.set(sql, stmt);
    }
    return stmt;
  }

  function currentStats() {
    return { hits, misses, size: stmtCache.size };
  }

  parentPort.on("message", (msg) => {
    const { id, op } = msg;
    try {
      if (op === "query") {
        const stmt = getStmt(msg.sql);
        const rows = stmt.all(...msg.args);
        parentPort.postMessage({ id, ok: true, rows, stats: currentStats() });
      } else if (op === "execute") {
        const stmt = getStmt(msg.sql);
        const info = stmt.run(...msg.args);
        const changes = BigInt(info?.changes ?? 0);
        const rowid = info?.lastInsertRowid;
        const lastInsertRowid =
          rowid !== undefined && rowid !== null ? BigInt(rowid) : 0n;
        parentPort.postMessage({
          id,
          ok: true,
          changes,
          lastInsertRowid,
          stats: currentStats(),
        });
      } else if (op === "exec") {
        raw.exec(msg.sql);
        parentPort.postMessage({ id, ok: true });
      } else if (op === "close") {
        stmtCache.clear();
        raw.close();
        parentPort.postMessage({ id, ok: true });
      } else {
        parentPort.postMessage({
          id,
          ok: false,
          error: { message: "unknown sqlite worker op: " + String(op) },
        });
      }
    } catch (err) {
      parentPort.postMessage({
        id,
        ok: false,
        error: serializeError(err),
        stats: currentStats(),
      });
    }
  });

  parentPort.postMessage({ type: "ready" });
})();
`;

function createWorkerClient(WorkerCtor, config) {
  return new Promise((resolve, reject) => {
    let worker;
    try {
      worker = new WorkerCtor(SQLITE_WORKER_CODE, {
        eval: true,
        workerData: config,
      });
    } catch (err) {
      reject(new Fail(mapSqliteError(err)));
      return;
    }

    let settledInit = false;
    let closed = false;
    let closing = false;
    let nextId = 1;
    let inFlight = 0;
    let closePromise = null;
    const pending = new Map();
    const stats = { hits: 0, misses: 0, size: 0 };

    function failAllPending(err) {
      for (const entry of pending.values()) {
        entry.reject(err);
      }
      pending.clear();
      inFlight = 0;
    }

    function decInFlight() {
      if (inFlight > 0) inFlight--;
      if (
        inFlight === 0 &&
        !closed &&
        !closing &&
        typeof worker.unref === "function"
      ) {
        worker.unref();
      }
    }

    worker.on("message", (msg) => {
      if (!settledInit) {
        settledInit = true;
        if (msg && msg.type === "ready") {
          if (typeof worker.unref === "function") {
            worker.unref();
          }
          resolve(client);
          return;
        }
        closed = true;
        const err =
          msg && msg.type === "init_error"
            ? new Fail(mapSqliteError(msg.error))
            : new Fail(DbError.Connection("sqlite worker failed to initialize"));
        Promise.resolve(worker.terminate()).catch(() => {});
        reject(err);
        return;
      }

      if (msg && msg.stats) {
        stats.hits = msg.stats.hits;
        stats.misses = msg.stats.misses;
        stats.size = msg.stats.size;
      }

      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      decInFlight();
      if (msg.ok) {
        entry.resolve(msg);
      } else {
        entry.reject(new Fail(mapSqliteError(msg.error)));
      }
    });

    worker.on("error", (err) => {
      const failErr = new Fail(mapSqliteError(err));
      if (!settledInit) {
        settledInit = true;
        closed = true;
        Promise.resolve(worker.terminate()).catch(() => {});
        reject(failErr);
        return;
      }
      closed = true;
      failAllPending(failErr);
    });

    worker.on("exit", (code) => {
      if (!settledInit) {
        settledInit = true;
        closed = true;
        reject(
          new Fail(
            DbError.Connection(
              `sqlite worker exited during startup (code ${code})`
            )
          )
        );
        return;
      }
      closed = true;
      if (pending.size > 0) {
        failAllPending(
          new Fail(DbError.Connection(`sqlite worker exited (code ${code})`))
        );
      }
    });

    function request(op, payload = {}) {
      if (closed || closing) {
        return Promise.reject(new Fail(DbError.Connection("database is closed")));
      }
      return new Promise((res, rej) => {
        const id = nextId++;
        pending.set(id, { resolve: res, reject: rej });
        if (inFlight === 0 && typeof worker.ref === "function") {
          worker.ref();
        }
        inFlight++;
        try {
          worker.postMessage({ id, op, ...payload });
        } catch (err) {
          pending.delete(id);
          decInFlight();
          rej(new Fail(mapSqliteError(err)));
        }
      });
    }

    function close() {
      if (closePromise) return closePromise;
      if (closed) return Promise.resolve();
      closing = true;
      closePromise = (async () => {
        try {
          await new Promise((res, rej) => {
            const id = nextId++;
            pending.set(id, { resolve: res, reject: rej });
            if (inFlight === 0 && typeof worker.ref === "function") {
              worker.ref();
            }
            inFlight++;
            try {
              worker.postMessage({ id, op: "close" });
            } catch (err) {
              pending.delete(id);
              decInFlight();
              rej(err);
            }
          });
        } catch {
          // Ignore errors if worker already exited
        } finally {
          closed = true;
          failAllPending(new Fail(DbError.Connection("database is closed")));
          try {
            await worker.terminate();
          } catch {
            // Ignore terminate errors if already exited
          }
        }
      })();
      return closePromise;
    }

    const client = {
      request,
      close,
      get inFlight() {
        return inFlight;
      },
      get isClosed() {
        return closed || closing;
      },
      get stats() {
        return stats;
      },
    };
  });
}

function resolveReaderPoolSize(wal, path, readerPoolSize, osMod) {
  if (!wal || path === ":memory:" || path === "") return 0;
  if (readerPoolSize === undefined) {
    const parallelism =
      typeof osMod?.availableParallelism === "function"
        ? osMod.availableParallelism()
        : (osMod?.cpus?.()?.length ?? 2);
    return Math.min(4, Math.max(2, Math.floor(parallelism / 2)));
  }
  const n = Number(readerPoolSize);
  if (!Number.isFinite(n)) {
    throw new Fail(
      DbError.Query(
        `openSqlite: readerPoolSize must be a finite integer between 0 and 16 (got ${String(readerPoolSize)})`
      )
    );
  }
  return Math.min(16, Math.max(0, Math.trunc(n)));
}

async function openSqliteWorker(
  path,
  { wal, busyTimeoutMs, cacheSize, beginSql, readerPoolSize, eagerReaders = false }
) {
  const [{ Worker }, osMod] = await Promise.all([
    import(nodeMod("worker_threads")),
    import(nodeMod("os")),
  ]);
  const timeout = Number.isFinite(busyTimeoutMs)
    ? Math.max(0, Math.trunc(busyTimeoutMs))
    : 5000;
  const capacity = Number.isFinite(cacheSize)
    ? Math.max(0, Math.trunc(cacheSize))
    : 256;
  const targetReaderPoolSize = resolveReaderPoolSize(
    wal,
    path,
    readerPoolSize,
    osMod
  );

  const writer = await createWorkerClient(Worker, {
    path,
    wal: Boolean(wal),
    busyTimeoutMs: timeout,
    cacheSize: capacity,
    readOnly: false,
  });

  const readerConfig = {
    path,
    wal: true,
    busyTimeoutMs: timeout,
    cacheSize: capacity,
    readOnly: true,
  };

  const readers = [];
  const spawningReaders = new Set();
  let rrCursor = 0;
  let closing = false;

  function pruneClosedReaders() {
    for (let i = readers.length - 1; i >= 0; i--) {
      if (readers[i].isClosed) readers.splice(i, 1);
    }
  }

  function selectBestReader() {
    const n = readers.length;
    const startIdx = rrCursor % n;
    let bestIdx = startIdx;
    let bestLoad = readers[startIdx].inFlight;
    for (let offset = 1; offset < n; offset++) {
      const idx = (startIdx + offset) % n;
      const load = readers[idx].inFlight;
      if (load < bestLoad) {
        bestLoad = load;
        bestIdx = idx;
      }
    }
    rrCursor = (rrCursor + 1) >>> 0;
    return { best: readers[bestIdx], bestLoad };
  }

  function spawnReaderWorker() {
    const spawnPromise = (async () => {
      let client;
      try {
        client = await createWorkerClient(Worker, readerConfig);
      } catch (err) {
        if (closing) return null;
        throw err;
      }
      if (closing) {
        await client.close().catch(() => {});
        return null;
      }
      readers.push(client);
      return client;
    })();
    spawningReaders.add(spawnPromise);
    spawnPromise.catch(() => {});
    spawnPromise.finally(() => {
      spawningReaders.delete(spawnPromise);
    });
    return spawnPromise;
  }

  function pickOrSpawnReader() {
    if (closing) return Promise.reject(new Fail(DbError.Connection("database is closed")));
    pruneClosedReaders();

    if (readers.length > 0) {
      const { best, bestLoad } = selectBestReader();
      if (bestLoad === 0) {
        return best;
      }
      if (readers.length + spawningReaders.size < targetReaderPoolSize && !closing) {
        const p = spawnReaderWorker();
        return (async () => {
          try {
            const newReader = await p;
            if (closing) throw new Fail(DbError.Connection("database is closed"));
            if (newReader && !newReader.isClosed) return newReader;
          } catch {
            if (closing) throw new Fail(DbError.Connection("database is closed"));
          }
          pruneClosedReaders();
          if (readers.length > 0) return selectBestReader().best;
          throw new Fail(DbError.Connection("no healthy reader workers available"));
        })();
      }
      return best;
    }

    return (async () => {
      if (spawningReaders.size < targetReaderPoolSize) {
        const newReader = await spawnReaderWorker();
        if (closing) throw new Fail(DbError.Connection("database is closed"));
        if (newReader && !newReader.isClosed) return newReader;
      } else if (spawningReaders.size > 0) {
        await Promise.allSettled([...spawningReaders]);
      }
      if (closing) throw new Fail(DbError.Connection("database is closed"));
      pruneClosedReaders();
      if (readers.length > 0) return selectBestReader().best;
      throw new Fail(DbError.Connection("no healthy reader workers available"));
    })();
  }

  if (targetReaderPoolSize > 0) {
    const initialCount = eagerReaders ? targetReaderPoolSize : 1;
    try {
      await Promise.all(
        Array.from({ length: initialCount }, () => spawnReaderWorker())
      );
    } catch (err) {
      closing = true;
      await Promise.allSettled([...spawningReaders]);
      await Promise.allSettled(readers.map((r) => r.close()));
      await writer.close().catch(() => {});
      throw err;
    }
  }

  let txDepth = 0;
  let savepointSeq = 0;
  let txLocked = false;
  const txQueue = [];
  let activeTxToken = null;

  function acquireTxLock() {
    if (!txLocked) {
      txLocked = true;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      txQueue.push(resolve);
    });
  }

  function releaseTxLock() {
    if (txQueue.length > 0) {
      const next = txQueue.shift();
      next();
    } else {
      txLocked = false;
    }
  }

  async function runWorkerQuery(client, sql, encodedArgs) {
    const res = await client.request("query", { sql, args: encodedArgs });
    return res.rows;
  }

  async function runWorkerExecute(client, sql, encodedArgs) {
    const res = await client.request("execute", { sql, args: encodedArgs });
    const changes = res.changes;
    const rowid = res.lastInsertRowid;
    const last_insert_id =
      isInsertOrReplace(sql) && changes > 0n && rowid !== 0n
        ? Some(rowid)
        : None;
    return { rows_affected: changes, last_insert_id };
  }

  function makeTxDb(token, isScopeOpen) {
    function assertActive() {
      if (activeTxToken !== token || !isScopeOpen()) {
        throw new Fail(DbError.Failed("transaction is no longer active"));
      }
    }

    const txDb = {
      typed: true,
      isBloodScriptDb: true,

      async query(sql, args = []) {
        assertActive();
        const encoded = encodeArgs(args);
        return await runWorkerQuery(writer, sql, encoded);
      },

      async execute(sql, args = []) {
        assertActive();
        const encoded = encodeArgs(args);
        return await runWorkerExecute(writer, sql, encoded);
      },

      async transaction(callerCtx, body) {
        assertActive();
        const spName = `sp_${++savepointSeq}`;
        await writer.request("exec", { sql: `SAVEPOINT ${spName}` });
        txDepth++;
        let nestedOpen = true;
        const nestedTxDb = makeTxDb(token, () => nestedOpen && isScopeOpen());
        const nestedTxCtx =
          callerCtx && typeof callerCtx === "object"
            ? { ...callerCtx, std$Db: nestedTxDb }
            : { std$Db: nestedTxDb };
        try {
          let result;
          try {
            result = await body(nestedTxCtx);
          } catch (err) {
            nestedOpen = false;
            try {
              await writer.request("exec", {
                sql: `ROLLBACK TO SAVEPOINT ${spName}`,
              });
              await writer.request("exec", {
                sql: `RELEASE SAVEPOINT ${spName}`,
              });
            } catch {
              // Preserve original error if rollback also fails
            }
            throw err;
          }
          nestedOpen = false;
          try {
            await writer.request("exec", { sql: `RELEASE SAVEPOINT ${spName}` });
          } catch (err) {
            try {
              await writer.request("exec", {
                sql: `ROLLBACK TO SAVEPOINT ${spName}`,
              });
              await writer.request("exec", {
                sql: `RELEASE SAVEPOINT ${spName}`,
              });
            } catch {
              // Preserve release error
            }
            throw err;
          }
          return result;
        } finally {
          nestedOpen = false;
          txDepth--;
        }
      },

      close() {
        return db.close();
      },

      async exec(sql) {
        assertActive();
        await writer.request("exec", { sql });
      },

      stats() {
        return db.stats();
      },
    };

    return txDb;
  }

  let dbClosePromise = null;

  const db = {
    typed: true,
    isBloodScriptDb: true,

    query(sql, args = []) {
      let encoded;
      try {
        encoded = encodeArgs(args);
      } catch (err) {
        return Promise.reject(err);
      }
      if (targetReaderPoolSize > 0 && isReadOnlyQuery(sql)) {
        const picked = pickOrSpawnReader();
        if (picked && typeof picked.request === "function") {
          // Dispatch synchronously so inFlight increments before sibling Promise.all calls inspect load.
          return runWorkerQuery(picked, sql, encoded);
        }
        return picked.then((reader) => runWorkerQuery(reader, sql, encoded));
      }
      if (!txLocked) {
        return runWorkerQuery(writer, sql, encoded);
      }
      return (async () => {
        await acquireTxLock();
        try {
          return await runWorkerQuery(writer, sql, encoded);
        } finally {
          releaseTxLock();
        }
      })();
    },

    async execute(sql, args = []) {
      const encoded = encodeArgs(args);
      if (!txLocked) {
        return await runWorkerExecute(writer, sql, encoded);
      }
      await acquireTxLock();
      try {
        return await runWorkerExecute(writer, sql, encoded);
      } finally {
        releaseTxLock();
      }
    },

    async transaction(callerCtx, body) {
      await acquireTxLock();
      const token = Symbol("sqlite-tx");
      let begun = false;
      let scopeOpen = false;
      try {
        await writer.request("exec", { sql: beginSql });
        begun = true;
        activeTxToken = token;
        txDepth = 1;
        scopeOpen = true;
        const txDb = makeTxDb(token, () => scopeOpen);
        const txCtx =
          callerCtx && typeof callerCtx === "object"
            ? { ...callerCtx, std$Db: txDb }
            : { std$Db: txDb };
        let result;
        try {
          result = await body(txCtx);
        } catch (err) {
          scopeOpen = false;
          try {
            await writer.request("exec", { sql: "ROLLBACK" });
          } catch {
            // Preserve original error if rollback also fails
          }
          throw err;
        }
        scopeOpen = false;
        try {
          await writer.request("exec", { sql: "COMMIT" });
        } catch (err) {
          try {
            await writer.request("exec", { sql: "ROLLBACK" });
          } catch {
            // Preserve commit error
          }
          throw err;
        }
        return result;
      } finally {
        scopeOpen = false;
        if (begun) {
          txDepth = 0;
          activeTxToken = null;
        }
        releaseTxLock();
      }
    },

    close() {
      if (dbClosePromise) return dbClosePromise;
      closing = true;
      dbClosePromise = (async () => {
        // Wait for any in-flight lazy reader spawns (each closes itself when closing === true).
        await Promise.allSettled([...spawningReaders]);
        // Close all readers first so writer can cleanly checkpoint WAL on last close.
        await Promise.allSettled(readers.map((r) => r.close()));
        readers.length = 0;
        await writer.close();
      })();
      return dbClosePromise;
    },

    async exec(sql) {
      if (!txLocked) {
        await writer.request("exec", { sql });
        return;
      }
      await acquireTxLock();
      try {
        await writer.request("exec", { sql });
      } finally {
        releaseTxLock();
      }
    },

    stats() {
      pruneClosedReaders();
      const ws = writer.stats;
      let hits = ws.hits;
      let misses = ws.misses;
      let size = ws.size;
      let readerInFlight = 0;
      for (let i = 0; i < readers.length; i++) {
        const rs = readers[i].stats;
        hits += rs.hits;
        misses += rs.misses;
        size += rs.size;
        readerInFlight += readers[i].inFlight;
      }
      return {
        hits,
        misses,
        size,
        capacity,
        txDepth,
        readers: readers.length,
        readerPoolSize: targetReaderPoolSize,
        writerInFlight: writer.inFlight,
        readerInFlight,
      };
    },
  };

  return db;
}

// Node 22 warns once that SQLite is experimental, which no user of a program can do anything about.
function loadSqlite() {
  if (typeof process === "undefined" || typeof process.getBuiltinModule !== "function") return null;
  const emit = process.emitWarning;
  process.emitWarning = (warning, ...rest) => {
    if (!String(warning?.message ?? warning).startsWith("SQLite is an experimental feature")) {
      emit.call(process, warning, ...rest);
    }
  };
  try {
    return process.getBuiltinModule(nodeMod("sqlite"));
  } finally {
    process.emitWarning = emit;
  }
}

export async function openSqlite(
  path = ":memory:",
  {
    wal = true,
    busyTimeoutMs = 5000,
    cacheSize = 256,
    txMode = "immediate",
    worker = path !== ":memory:",
    readerPoolSize = undefined,
    eagerReaders = false,
  } = {}
) {
  const beginSql = resolveBeginSql(txMode);
  if (worker) {
    return openSqliteWorker(path, {
      wal,
      busyTimeoutMs,
      cacheSize,
      beginSql,
      readerPoolSize,
      eagerReaders,
    });
  }

  const { DatabaseSync } = loadSqlite() ?? await import(nodeMod("sqlite"));
  const timeout = Number.isFinite(busyTimeoutMs)
    ? Math.max(0, Math.trunc(busyTimeoutMs))
    : 5000;
  let raw;
  try {
    raw = new DatabaseSync(path);
    raw.exec(`PRAGMA busy_timeout = ${timeout};`);
    raw.exec("PRAGMA foreign_keys = ON;");
    if (wal && path !== ":memory:") {
      raw.exec("PRAGMA journal_mode = WAL;");
    }
  } catch (err) {
    if (raw) {
      try {
        raw.close();
      } catch {
        // Ignore close error on failed init
      }
    }
    throw new Fail(mapSqliteError(err));
  }

  const stmtCache = new Map();
  let closed = false;
  let hits = 0;
  let misses = 0;
  let txDepth = 0;
  let savepointSeq = 0;
  let txLocked = false;
  const txQueue = [];
  let activeTxToken = null;

  function acquireTxLock() {
    if (!txLocked) {
      txLocked = true;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      txQueue.push(resolve);
    });
  }

  function releaseTxLock() {
    if (txQueue.length > 0) {
      const next = txQueue.shift();
      next();
    } else {
      txLocked = false;
    }
  }

  function getStmt(sql) {
    const cached = stmtCache.get(sql);
    if (cached !== undefined) {
      hits++;
      stmtCache.delete(sql);
      stmtCache.set(sql, cached);
      return cached;
    }
    misses++;
    const stmt = raw.prepare(sql);
    if (typeof stmt.setReadBigInts === "function") {
      stmt.setReadBigInts(true);
    }
    if (cacheSize > 0) {
      if (stmtCache.size >= cacheSize) {
        const oldestKey = stmtCache.keys().next().value;
        stmtCache.delete(oldestKey);
      }
      stmtCache.set(sql, stmt);
    }
    return stmt;
  }

  function runQuery(sql, args) {
    try {
      const stmt = getStmt(sql);
      return stmt.all(...encodeArgs(args));
    } catch (err) {
      if (err instanceof Fail) throw err;
      throw new Fail(mapSqliteError(err));
    }
  }

  function runExecute(sql, args) {
    try {
      const stmt = getStmt(sql);
      const info = stmt.run(...encodeArgs(args));
      const changes = BigInt(info?.changes ?? 0);
      const rowid = info?.lastInsertRowid;
      const last_insert_id =
        isInsertOrReplace(sql) &&
        changes > 0n &&
        rowid !== undefined &&
        rowid !== null &&
        BigInt(rowid) !== 0n
          ? Some(BigInt(rowid))
          : None;
      return { rows_affected: changes, last_insert_id };
    } catch (err) {
      if (err instanceof Fail) throw err;
      throw new Fail(mapSqliteError(err));
    }
  }

  function runExec(sql) {
    try {
      raw.exec(sql);
    } catch (err) {
      if (err instanceof Fail) throw err;
      throw new Fail(mapSqliteError(err));
    }
  }

  function makeTxDb(token, isScopeOpen) {
    function assertActive() {
      if (activeTxToken !== token || !isScopeOpen()) {
        throw new Fail(DbError.Failed("transaction is no longer active"));
      }
    }

    const txDb = {
      typed: true,
      isBloodScriptDb: true,

      query(sql, args = []) {
        assertActive();
        return runQuery(sql, args);
      },

      execute(sql, args = []) {
        assertActive();
        return runExecute(sql, args);
      },

      async transaction(callerCtx, body) {
        assertActive();
        const spName = `sp_${++savepointSeq}`;
        try {
          raw.exec(`SAVEPOINT ${spName}`);
        } catch (err) {
          throw new Fail(mapSqliteError(err));
        }
        txDepth++;
        let nestedOpen = true;
        const nestedTxDb = makeTxDb(token, () => nestedOpen && isScopeOpen());
        const nestedTxCtx =
          callerCtx && typeof callerCtx === "object"
            ? { ...callerCtx, std$Db: nestedTxDb }
            : { std$Db: nestedTxDb };
        try {
          let result;
          try {
            result = await body(nestedTxCtx);
          } catch (err) {
            nestedOpen = false;
            try {
              raw.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
              raw.exec(`RELEASE SAVEPOINT ${spName}`);
            } catch {
              // Preserve original error if rollback also fails
            }
            throw err;
          }
          nestedOpen = false;
          try {
            raw.exec(`RELEASE SAVEPOINT ${spName}`);
          } catch (err) {
            try {
              raw.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
              raw.exec(`RELEASE SAVEPOINT ${spName}`);
            } catch {
              // Preserve release error
            }
            throw new Fail(mapSqliteError(err));
          }
          return result;
        } finally {
          nestedOpen = false;
          txDepth--;
        }
      },

      close() {
        db.close();
      },

      exec(sql) {
        assertActive();
        runExec(sql);
      },

      stats() {
        return db.stats();
      },
    };

    return txDb;
  }

  const db = {
    typed: true,
    isBloodScriptDb: true,

    query(sql, args = []) {
      if (!txLocked) {
        return runQuery(sql, args);
      }
      return acquireTxLock().then(() => {
        try {
          return runQuery(sql, args);
        } finally {
          releaseTxLock();
        }
      });
    },

    execute(sql, args = []) {
      if (!txLocked) {
        return runExecute(sql, args);
      }
      return acquireTxLock().then(() => {
        try {
          return runExecute(sql, args);
        } finally {
          releaseTxLock();
        }
      });
    },

    async transaction(callerCtx, body) {
      await acquireTxLock();
      const token = Symbol("sqlite-tx");
      let begun = false;
      let scopeOpen = false;
      try {
        try {
          raw.exec(beginSql);
          begun = true;
        } catch (err) {
          throw new Fail(mapSqliteError(err));
        }
        activeTxToken = token;
        txDepth = 1;
        scopeOpen = true;
        const txDb = makeTxDb(token, () => scopeOpen);
        const txCtx =
          callerCtx && typeof callerCtx === "object"
            ? { ...callerCtx, std$Db: txDb }
            : { std$Db: txDb };
        let result;
        try {
          result = await body(txCtx);
        } catch (err) {
          scopeOpen = false;
          try {
            raw.exec("ROLLBACK");
          } catch {
            // Preserve original error if rollback also fails
          }
          throw err;
        }
        scopeOpen = false;
        try {
          raw.exec("COMMIT");
        } catch (err) {
          try {
            raw.exec("ROLLBACK");
          } catch {
            // Preserve commit error
          }
          throw new Fail(mapSqliteError(err));
        }
        return result;
      } finally {
        scopeOpen = false;
        if (begun) {
          txDepth = 0;
          activeTxToken = null;
        }
        releaseTxLock();
      }
    },

    close() {
      if (closed) return;
      closed = true;
      stmtCache.clear();
      raw.close();
    },

    exec(sql) {
      if (!txLocked) {
        return runExec(sql);
      }
      return acquireTxLock().then(() => {
        try {
          return runExec(sql);
        } finally {
          releaseTxLock();
        }
      });
    },

    stats() {
      return {
        hits,
        misses,
        size: stmtCache.size,
        capacity: cacheSize,
        txDepth,
      };
    },
  };

  return db;
}

export async function createMemoryDb(initSql) {
  const db = await openSqlite(":memory:", { wal: false });
  if (initSql) db.exec(initSql);
  return db;
}

export * from "./db_tx.js";
