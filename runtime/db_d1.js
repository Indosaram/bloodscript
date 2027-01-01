import { Fail, None } from "./core.js";

const Some = (x) => ({ tag: 1, _0: x });

const DbError = {
  Constraint: (msg) => ({ tag: 0, _0: msg }),
  Serialization: { tag: 1 },
  Timeout: { tag: 2 },
  Connection: (msg) => ({ tag: 3, _0: msg }),
  Query: (msg) => ({ tag: 4, _0: msg }),
  Decode: (msg) => ({ tag: 5, _0: msg }),
  Failed: (msg) => ({ tag: 6, _0: msg }),
};

const MIN_SAFE_BIGINT = -9007199254740991n;
const MAX_SAFE_BIGINT = 9007199254740991n;

function safeBigIntToNumber(v) {
  const b = typeof v === "bigint" ? v : BigInt(v);
  if (b < MIN_SAFE_BIGINT || b > MAX_SAFE_BIGINT) {
    throw new Fail(DbError.Query("D1 integer exceeds JS safe integer range"));
  }
  return Number(b);
}

function encodeD1Value(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "object" && "tag" in v) {
    switch (v.tag) {
      case 0:
        return null;
      case 1:
        return v._0 ? 1 : 0;
      case 2:
        return safeBigIntToNumber(v._0);
      case 3:
        return Number(v._0);
      case 4:
        return String(v._0);
      case 5: {
        const u8 = v._0 instanceof Uint8Array ? v._0 : new Uint8Array(v._0);
        return u8.byteOffset !== 0 || u8.byteLength !== u8.buffer.byteLength
          ? u8.slice()
          : u8;
      }
      default:
        throw new Fail(DbError.Query(`unknown DbValue tag: ${v.tag}`));
    }
  }
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "bigint") return safeBigIntToNumber(v);
  return v;
}

function encodeArgs(args) {
  if (!args || args.length === 0) return [];
  const out = new Array(args.length);
  for (let i = 0; i < args.length; i++) {
    out[i] = encodeD1Value(args[i]);
  }
  return out;
}

function mapD1Error(err) {
  const msg = [err?.message, err?.cause?.message]
    .filter((s) => s !== undefined && s !== null && String(s).length > 0)
    .join(" ") || String(err);
  if (/SQLITE_CONSTRAINT|UNIQUE constraint|FOREIGN KEY constraint|CHECK constraint|NOT NULL constraint|constraint failed/i.test(msg)) {
    return DbError.Constraint(msg);
  }
  if (/SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(msg)) {
    return DbError.Timeout;
  }
  if (/D1_ERROR.*(?:network|connection)/i.test(msg)) {
    return DbError.Connection(msg);
  }
  return DbError.Query(msg);
}

export function d1Adapter(d1Database, { allowNonAtomicTransaction = false } = {}) {
  const db = {
    typed: true,
    isBloodScriptDb: true,

    async query(sql, args = []) {
      try {
        const stmt = d1Database.prepare(sql);
        const bound = args && args.length > 0 ? stmt.bind(...encodeArgs(args)) : stmt;
        const res = await bound.all();
        return res?.results ?? [];
      } catch (err) {
        if (err instanceof Fail) throw err;
        throw new Fail(mapD1Error(err));
      }
    },

    async execute(sql, args = []) {
      try {
        const stmt = d1Database.prepare(sql);
        const bound = args && args.length > 0 ? stmt.bind(...encodeArgs(args)) : stmt;
        const res = await bound.run();
        const changes = BigInt(res?.meta?.changes ?? 0);
        const lastRowId = res?.meta?.last_row_id;
        const last_insert_id =
          lastRowId !== undefined && lastRowId !== null && BigInt(lastRowId) !== 0n
            ? Some(BigInt(lastRowId))
            : None;
        return { rows_affected: changes, last_insert_id };
      } catch (err) {
        if (err instanceof Fail) throw err;
        throw new Fail(mapD1Error(err));
      }
    },

    async transaction(callerCtx, body) {
      if (!allowNonAtomicTransaction) {
        throw new Fail(DbError.Failed("D1 does not support interactive transactions"));
      }
      const txCtx =
        callerCtx && typeof callerCtx === "object"
          ? { ...callerCtx, std$Db: db }
          : { std$Db: db };
      return await body(txCtx);
    },
  };

  return db;
}
