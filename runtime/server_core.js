import { Fail, Trap } from "./core.js";
import { BsMap } from "./collections.js";
import { message, sharedServices } from "./services.js";
import { createCryptoService } from "./stdlib.js";

export { Fail, Trap };

const NONE = Object.freeze({ tag: 0 });
const some = (v) => ({ tag: 1, _0: v });

const fsUnavailable = () => {
  throw new Fail({ tag: 5, _0: "Fs is not available in this runtime" });
};

const dbUnavailable = () => {
  throw new Fail({ tag: 3, _0: "no database is configured" });
};

const readCol = (raw, col) => {
  if (raw == null) return undefined;
  if (raw instanceof Map) return raw.get(col);
  return Object.prototype.hasOwnProperty.call(raw, col) ? raw[col] : undefined;
};

const toBytes = (v) => {
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  throw new Fail({ tag: 5, _0: `expected bytes column, got ${typeof v}` });
};

const ROW_RAW = Symbol.for("bls.dbRowRaw");

export const createRow = (raw) => {
  const requireVal = (col) => {
    const v = readCol(raw, col);
    if (v === undefined || v === null) {
      throw new Fail({ tag: 5, _0: `missing or null column "${col}"` });
    }
    return v;
  };

  return Object.freeze({
    [ROW_RAW]: raw,
    raw,
    i64: (col) => BigInt(requireVal(col)),
    i32: (col) => {
      const n = Number(requireVal(col));
      if (!Number.isInteger(n) || n < -2147483648 || n > 2147483647) {
        throw new Fail({ tag: 5, _0: `invalid i32 in column "${col}"` });
      }
      return n | 0;
    },
    f64: (col) => Number(requireVal(col)),
    bool: (col) => Boolean(requireVal(col)),
    str: (col) => String(requireVal(col)),
    bytes: (col) => toBytes(requireVal(col)),
    opt_i64: (col) => {
      const v = readCol(raw, col);
      return v === undefined || v === null ? NONE : some(BigInt(v));
    },
    opt_i32: (col) => {
      const v = readCol(raw, col);
      if (v === undefined || v === null) return NONE;
      const n = Number(v);
      if (!Number.isInteger(n) || n < -2147483648 || n > 2147483647) {
        throw new Fail({ tag: 5, _0: `invalid i32 in column "${col}"` });
      }
      return some(n | 0);
    },
    opt_f64: (col) => {
      const v = readCol(raw, col);
      return v === undefined || v === null ? NONE : some(Number(v));
    },
    opt_bool: (col) => {
      const v = readCol(raw, col);
      return v === undefined || v === null ? NONE : some(Boolean(v));
    },
    opt_str: (col) => {
      const v = readCol(raw, col);
      return v === undefined || v === null ? NONE : some(String(v));
    },
    opt_bytes: (col) => {
      const v = readCol(raw, col);
      return v === undefined || v === null ? NONE : some(toBytes(v));
    },
  });
};

const makeEnv = (source, args, cwd) => {
  const isMap = source instanceof Map;
  const read = (k) => (isMap ? source.get(k) : Object.prototype.hasOwnProperty.call(source ?? {}, k) ? source[k] : undefined);

  return Object.freeze({
    get: (k) => {
      const v = read(k);
      return v === undefined ? NONE : some(String(v));
    },
    require: (k) => {
      const v = read(k);
      if (v === undefined) throw new Fail({ tag: 0, _0: String(k) });
      return String(v);
    },
    all: () => {
      const out = new BsMap();
      if (isMap) {
        for (const [k, v] of source) {
          if (v !== undefined) {
            const sk = String(k);
            out.entries.set(sk, [sk, String(v)]);
          }
        }
      } else if (source && typeof source === "object") {
        for (const k of Object.keys(source)) {
          const v = source[k];
          if (v !== undefined) out.entries.set(k, [k, String(v)]);
        }
      }
      return out;
    },
    args: () => (Array.isArray(args) ? [...args] : []),
    cwd: () => (cwd == null ? "/" : String(cwd)),
  });
};

const makeFallbackFs = () =>
  Object.freeze({
    read_text: async () => fsUnavailable(),
    write_text: async () => fsUnavailable(),
    read_bytes: async () => fsUnavailable(),
    write_bytes: async () => fsUnavailable(),
    list_dir: async () => fsUnavailable(),
    stat: async () => fsUnavailable(),
    exists: async () => fsUnavailable(),
    mkdir_all: async () => fsUnavailable(),
    remove: async () => fsUnavailable(),
    rename: async () => fsUnavailable(),
    temp_dir: () => fsUnavailable(),
  });

const wrapDbError = (e) => {
  if (e instanceof Fail || e instanceof Trap) return e;
  return new Fail({ tag: 4, _0: message(e) });
};

const makeDb = (db) => {
  if (!db) {
    return Object.freeze({
      query: async () => dbUnavailable(),
      execute: async () => dbUnavailable(),
      transaction: async () => dbUnavailable(),
    });
  }

  if (db.isBloodScriptDb === true || db.typed === true) return db;

  const wrapRows = (rows) => (Array.isArray(rows) ? rows.map((r) => (r?.raw !== undefined ? r : createRow(r))) : []);

  return Object.freeze({
    query: async (sql, args = []) => {
      try {
        const res = await db.query(sql, args);
        return wrapRows(res?.rows ?? res);
      } catch (e) {
        throw wrapDbError(e);
      }
    },
    execute: async (sql, args = []) => {
      try {
        const res = await db.execute(sql, args);
        if (res && typeof res === "object" && "rows_affected" in res) {
          return {
            rows_affected: BigInt(res.rows_affected),
            last_insert_id: res.last_insert_id ?? NONE,
          };
        }
        const affected =
          typeof res === "bigint"
            ? res
            : typeof res === "number"
              ? BigInt(res)
              : BigInt(res?.rowsAffected ?? res?.changes ?? res?.rowCount ?? 0);
        const rawLastId = res?.lastInsertRowid ?? res?.last_insert_id ?? res?.lastInsertId;
        const last_insert_id =
          rawLastId === undefined || rawLastId === null
            ? NONE
            : typeof rawLastId === "object" && "tag" in rawLastId
              ? rawLastId
              : some(BigInt(rawLastId));
        return { rows_affected: affected, last_insert_id };
      } catch (e) {
        throw wrapDbError(e);
      }
    },
    transaction: async (ctx, body) => {
      try {
        if (typeof db.transaction === "function") {
          return await db.transaction(async (tx) => {
            const txCtx = Object.freeze({ ...ctx, std$Db: makeDb(tx) });
            return body(txCtx);
          });
        }
        await db.execute("BEGIN");
        try {
          const out = await body(ctx);
          await db.execute("COMMIT");
          return out;
        } catch (inner) {
          try {
            await db.execute("ROLLBACK");
          } catch {}
          throw inner;
        }
      } catch (e) {
        throw wrapDbError(e);
      }
    },
  });
};

export const serverServices = ({
  db,
  env = {},
  fs,
  fetch,
  httpTimeoutMs,
  waitUntil,
  unsafeJs = false,
  log,
  crypto = createCryptoService(),
  args = [],
  cwd = "/",
} = {}) =>
  Object.freeze({
    ...sharedServices({ httpTimeoutMs, fetch, unsafeJs, log, crypto, waitUntil }),
    std$Env: makeEnv(env, args, cwd),
    std$Fs: fs ?? makeFallbackFs(),
    std$Db: makeDb(db),
  });
