import { Fail, None } from "./core.js";
import { DbError } from "./db_sqlite.js";

const DOLLAR_TAG_RE = /^\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/;

export function convertPlaceholders(sql) {
  let out = "";
  let idx = 0;
  const len = sql.length;

  for (let i = 0; i < len; i++) {
    const ch = sql[i];

    // Escape string literal (E'...' / e'...' with \' / \\ / '' escapes)
    if (
      (ch === "E" || ch === "e") &&
      sql[i + 1] === "'" &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(sql[i - 1]))
    ) {
      out += ch + "'";
      i += 2;
      while (i < len) {
        const c = sql[i];
        if (c === "\\" && i + 1 < len) {
          out += c + sql[i + 1];
          i += 2;
          continue;
        }
        out += c;
        if (c === "'") {
          if (sql[i + 1] === "'") {
            out += "'";
            i += 2;
            continue;
          }
          break;
        }
        i++;
      }
      continue;
    }

    // Single-quoted string literal ('...' with '' escape)
    if (ch === "'") {
      out += ch;
      i++;
      while (i < len) {
        const c = sql[i];
        out += c;
        if (c === "'") {
          if (sql[i + 1] === "'") {
            out += "'";
            i++;
          } else {
            break;
          }
        }
        i++;
      }
      continue;
    }

    // Double-quoted identifier ("..." with "" escape)
    if (ch === '"') {
      out += ch;
      i++;
      while (i < len) {
        const c = sql[i];
        out += c;
        if (c === '"') {
          if (sql[i + 1] === '"') {
            out += '"';
            i++;
          } else {
            break;
          }
        }
        i++;
      }
      continue;
    }

    // Line comment (-- ...)
    if (ch === "-" && sql[i + 1] === "-") {
      out += "--";
      i += 2;
      while (i < len && sql[i] !== "\n") {
        out += sql[i++];
      }
      if (i < len) out += sql[i];
      continue;
    }

    // Block comment (/* ... */ with PostgreSQL nesting support)
    if (ch === "/" && sql[i + 1] === "*") {
      out += "/*";
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          out += "/*";
          i += 2;
          depth++;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          out += "*/";
          i += 2;
          depth--;
        } else {
          out += sql[i++];
        }
      }
      i--;
      continue;
    }

    // Dollar-quoted string ($tag$...$tag$, tag cannot start with an ASCII digit)
    if (ch === "$" && (i === 0 || !/[A-Za-z0-9_\u0080-\uffff]/.test(sql[i - 1]))) {
      const m = sql.slice(i).match(DOLLAR_TAG_RE);
      if (m) {
        const tag = m[0];
        const end = sql.indexOf(tag, i + tag.length);
        if (end !== -1) {
          out += sql.slice(i, end + tag.length);
          i = end + tag.length - 1;
          continue;
        }
      }
    }

    if (ch === "?") {
      const next = sql[i + 1];
      if (next === "?") {
        // Escaped literal '?' (e.g. JSONB key-exists operator)
        out += "?";
        i++;
      } else if (next === "|" || next === "&") {
        // JSONB ?| and ?& operators
        out += ch + next;
        i++;
      } else {
        out += `$${++idx}`;
      }
    } else {
      out += ch;
    }
  }

  return out;
}

export function encodePgValue(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "object" && "tag" in v) {
    switch (v.tag) {
      case 0:
        return null;
      case 1:
        return Boolean(v._0);
      case 2:
        return typeof v._0 === "bigint" ? v._0.toString() : BigInt(v._0).toString();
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
  if (typeof v === "bigint") return v.toString();
  return v;
}

function encodeArgs(args) {
  if (!args || args.length === 0) return [];
  const out = new Array(args.length);
  for (let i = 0; i < args.length; i++) {
    out[i] = encodePgValue(args[i]);
  }
  return out;
}

export function mapPgError(err) {
  const code = typeof err?.code === "string" ? err.code : "";
  const msg = err?.message ? String(err.message) : String(err);

  if (code.startsWith("23")) return DbError.Constraint(msg);
  if (code === "40001" || code === "40P01") return DbError.Serialization;
  if (code === "57014") return DbError.Timeout;
  if (code.startsWith("08")) return DbError.Connection(msg);
  return DbError.Query(msg);
}

function makeScopedDb(client, rootPool, state, isScopeOpen = () => state.active) {
  function assertActive() {
    if (!state.active || !isScopeOpen()) {
      throw new Fail(DbError.Failed("transaction is no longer active"));
    }
  }

  const db = {
    typed: true,
    isBloodScriptDb: true,
    dialect: "postgres",

    async query(sql, args = []) {
      assertActive();
      try {
        const res = await client.query(convertPlaceholders(sql), encodeArgs(args));
        return res.rows ?? [];
      } catch (err) {
        if (err instanceof Fail) throw err;
        throw new Fail(mapPgError(err));
      }
    },

    async execute(sql, args = []) {
      assertActive();
      try {
        const res = await client.query(convertPlaceholders(sql), encodeArgs(args));
        return {
          rows_affected: BigInt(res.rowCount ?? 0),
          last_insert_id: None,
        };
      } catch (err) {
        if (err instanceof Fail) throw err;
        throw new Fail(mapPgError(err));
      }
    },

    async transaction(callerCtx, body) {
      assertActive();
      const spName = `sp_${++state.savepointSeq}`;
      try {
        await client.query(`SAVEPOINT ${spName}`);
      } catch (err) {
        if (err instanceof Fail) throw err;
        throw new Fail(mapPgError(err));
      }
      let open = true;
      const nestedDb = makeScopedDb(client, rootPool, state, () => open && isScopeOpen());
      const txCtx =
        callerCtx && typeof callerCtx === "object"
          ? { ...callerCtx, std$Db: nestedDb }
          : { std$Db: nestedDb };
      let result;
      try {
        try {
          result = await body(txCtx);
        } catch (err) {
          open = false;
          try {
            await client.query(`ROLLBACK TO SAVEPOINT ${spName}`);
            await client.query(`RELEASE SAVEPOINT ${spName}`);
          } catch {
            state.poisoned = true;
          }
          throw err;
        }
        open = false;
        try {
          await client.query(`RELEASE SAVEPOINT ${spName}`);
        } catch (err) {
          try {
            await client.query(`ROLLBACK TO SAVEPOINT ${spName}`);
            await client.query(`RELEASE SAVEPOINT ${spName}`);
          } catch {
            state.poisoned = true;
          }
          if (err instanceof Fail) throw err;
          throw new Fail(mapPgError(err));
        }
        return result;
      } finally {
        open = false;
      }
    },

    async close() {
      if (typeof rootPool.end === "function") {
        await rootPool.end();
      }
    },
  };

  return db;
}

export function wrapPostgresPool(pool) {
  const db = {
    typed: true,
    isBloodScriptDb: true,
    dialect: "postgres",

    async query(sql, args = []) {
      try {
        const res = await pool.query(convertPlaceholders(sql), encodeArgs(args));
        return res.rows ?? [];
      } catch (err) {
        if (err instanceof Fail) throw err;
        throw new Fail(mapPgError(err));
      }
    },

    async execute(sql, args = []) {
      try {
        const res = await pool.query(convertPlaceholders(sql), encodeArgs(args));
        return {
          rows_affected: BigInt(res.rowCount ?? 0),
          last_insert_id: None,
        };
      } catch (err) {
        if (err instanceof Fail) throw err;
        throw new Fail(mapPgError(err));
      }
    },

    async transaction(callerCtx, body) {
      let client;
      try {
        client = await pool.connect();
      } catch (err) {
        if (err instanceof Fail) throw err;
        throw new Fail(mapPgError(err));
      }
      const state = { savepointSeq: 0, poisoned: false, active: true };
      const scopedDb = makeScopedDb(client, pool, state, () => state.active);
      const txCtx =
        callerCtx && typeof callerCtx === "object"
          ? { ...callerCtx, std$Db: scopedDb }
          : { std$Db: scopedDb };

      try {
        try {
          await client.query("BEGIN");
        } catch (err) {
          state.poisoned = true;
          if (err instanceof Fail) throw err;
          throw new Fail(mapPgError(err));
        }
        let result;
        try {
          result = await body(txCtx);
        } catch (err) {
          state.active = false;
          try {
            await client.query("ROLLBACK");
          } catch {
            state.poisoned = true;
          }
          throw err;
        }
        state.active = false;
        try {
          await client.query("COMMIT");
        } catch (err) {
          try {
            await client.query("ROLLBACK");
          } catch {
            state.poisoned = true;
          }
          if (err instanceof Fail) throw err;
          throw new Fail(mapPgError(err));
        }
        return result;
      } finally {
        state.active = false;
        if (state.poisoned) {
          client.release(true);
        } else {
          client.release();
        }
      }
    },

    async close() {
      if (typeof pool.end === "function") {
        await pool.end();
      }
    },
  };

  return db;
}

function attachPoolErrorListener(pool, onError) {
  if (typeof pool?.on !== "function") return;
  if (typeof onError === "function") {
    pool.on("error", onError);
    return;
  }
  const existing = typeof pool.listenerCount === "function" ? pool.listenerCount("error") : 0;
  if (existing === 0) {
    pool.on("error", () => {});
  }
}

export async function connectPostgres(poolOrUrl, opts = {}) {
  const { onError, ...poolOpts } = opts ?? {};
  if (
    poolOrUrl !== null &&
    typeof poolOrUrl === "object" &&
    typeof poolOrUrl.query === "function"
  ) {
    attachPoolErrorListener(poolOrUrl, onError);
    return wrapPostgresPool(poolOrUrl);
  }
  let pg;
  try {
    pg = await import("pg");
  } catch (err) {
    try {
      const [{ createRequire }, { join }] = await Promise.all([
        import(["node", "module"].join(":")),
        import(["node", "path"].join(":")),
      ]);
      try {
        pg = createRequire(join(process.cwd(), "package.json"))("pg");
      } catch {
        pg = createRequire(import.meta.url)("pg");
      }
    } catch {
      throw new Fail(
        DbError.Connection(
          `pg driver could not be loaded: ${err?.message ?? String(err)}`
        )
      );
    }
  }
  const Pool = pg.Pool ?? pg.default?.Pool;
  if (!Pool) {
    throw new Fail(DbError.Connection("pg module did not export Pool"));
  }
  const pool = new Pool({ connectionString: poolOrUrl, ...poolOpts });
  attachPoolErrorListener(pool, onError);
  return wrapPostgresPool(pool);
}
