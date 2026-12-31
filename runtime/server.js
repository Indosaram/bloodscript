// Services for Node and Bun.
import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { BsMap } from "./collections.js";
import { Fail, None, trap } from "./core.js";
import { createServerService } from "./http_server.js";
import { message, sharedServices } from "./services.js";
export { Fail, Trap } from "./core.js";

const fsFail = (e) => { throw new Fail(e?.code === "ENOENT" ? { tag: 0 } : { tag: 1, _0: message(e) }); };
const optText = (v) => (v === null || v === undefined ? None : { tag: 1, _0: String(v).toWellFormed() });
const bindArg = (v) => (v.tag === 0 ? null : v._0);

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 5;
const SCRYPT_LEN = 64;
const HEX_RE = /^[0-9a-f]+$/i;

function scryptAsync(password, salt, len, options) {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, len, options, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

function parseScryptHash(stored) {
  if (typeof stored !== "string") return null;
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return null;
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isSafeInteger(n) || n < 2 || (n & (n - 1)) !== 0) return null;
  if (!Number.isSafeInteger(r) || r < 1 || !Number.isSafeInteger(p) || p < 1) return null;
  const saltHex = parts[4];
  const hashHex = parts[5];
  if (!saltHex || !hashHex || saltHex.length % 2 !== 0 || hashHex.length % 2 !== 0) return null;
  if (!HEX_RE.test(saltHex) || !HEX_RE.test(hashHex)) return null;
  return { n, r, p, salt: Buffer.from(saltHex, "hex"), expected: Buffer.from(hashHex, "hex") };
}

function toOptMap(row) {
  const m = new BsMap();
  for (const [k, v] of Object.entries(row)) m.entries.set(k, [k, optText(v)]);
  return m;
}

let sqliteModule = null;

function isSqliteExperimentalWarning(warning, typeOrOpts) {
  const msg = typeof warning === "string" ? warning : warning?.message;
  const type = typeof typeOrOpts === "string" ? typeOrOpts : (typeOrOpts?.type ?? warning?.name);
  return type === "ExperimentalWarning" && typeof msg === "string" && msg.startsWith("SQLite is an experimental feature");
}

function loadSqlite() {
  if (sqliteModule) return sqliteModule;
  sqliteModule = (async () => {
    const hasEmit = typeof process !== "undefined" && typeof process.emitWarning === "function";
    const orig = hasEmit ? process.emitWarning : null;
    const wrapped = hasEmit ? function emitWarning(warning, typeOrOpts, ...rest) {
      if (isSqliteExperimentalWarning(warning, typeOrOpts)) return;
      return orig.call(this, warning, typeOrOpts, ...rest);
    } : null;
    if (hasEmit) process.emitWarning = wrapped;
    try {
      return await import("node:sqlite");
    } catch (e) {
      sqliteModule = null;
      throw e;
    } finally {
      if (hasEmit && process.emitWarning === wrapped) process.emitWarning = orig;
    }
  })();
  return sqliteModule;
}

// Opens a node:sqlite database (works on Node and Bun) with WAL for files and a prepared statement cache.
export async function openSqlite(path = ":memory:") {
  const { DatabaseSync } = await loadSqlite();
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    if (path !== ":memory:") {
      db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    }
  } catch (e) {
    db.close();
    throw e;
  }
  const stmts = new Map();
  const prepare = (sql) => {
    let s = stmts.get(sql);
    if (!s) {
      s = db.prepare(sql);
      // SQL put together from parts can have any number of texts.
      if (stmts.size >= 500) stmts.delete(stmts.keys().next().value);
      stmts.set(sql, s);
    }
    return s;
  };
  return {
    async exec(sql) { db.exec(sql); },
    async query(sql, args) { return prepare(sql).all(...args); },
    async execute(sql, args) { return Number(prepare(sql).run(...args).changes); },
    close() { stmts.clear(); db.close(); },
  };
}

// "db" is { query(sql, args): Promise<object[]>, execute(sql, args): Promise<number> },
// where args is (string | null)[] and null/undefined column values become None.
// "sqlite" is a path (or ":memory:") opened lazily via node:sqlite for both Db and Sqlite.
export function serverServices(options = {}) {
  let sqlite = options.sqlite ? openSqlite(options.sqlite) : null;
  sqlite?.catch(() => {}); // Reported by the first query.
  const dbFail = (e) => { throw new Fail({ tag: 0, _0: message(e) }); };
  const useDb = async (run) => {
    const db = options.db ?? (sqlite ? await sqlite.catch(dbFail) : null);
    if (!db) throw new Fail({ tag: 0, _0: "no database is configured" });
    try { return await run(db); } catch (e) { dbFail(e); }
  };
  const useSqlite = async (run) => {
    if (!sqlite) throw new Fail({ tag: 0, _0: "no database is configured" });
    const db = await sqlite.catch(dbFail);
    try { return await run(db); } catch (e) { dbFail(e); }
  };
  return Object.freeze({
    ...sharedServices(options),
    std$Crypto: {
      async hash_password(password) {
        const salt = randomBytes(16);
        const maxmem = Math.max(32 * 1024 * 1024, 256 * SCRYPT_N * SCRYPT_R);
        const key = await scryptAsync(password, salt, SCRYPT_LEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem });
        return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("hex")}$${key.toString("hex")}`;
      },
      async verify_password(password, stored) {
        const parsed = parseScryptHash(stored);
        if (!parsed) return false;
        const { n: N, r, p, salt, expected } = parsed;
        const maxmem = Math.max(32 * 1024 * 1024, 256 * N * r);
        return timingSafeEqual(await scryptAsync(password, salt, expected.length, { N, r, p, maxmem }), expected);
      },
      random_token(bytes) {
        if (!Number.isInteger(bytes) || bytes < 1) trap("panic", "random_token expects bytes >= 1");
        return randomBytes(bytes).toString("hex");
      },
      sha256_hex(input) {
        return createHash("sha256").update(input, "utf8").digest("hex");
      },
    },
    std$Env: {
      get: (name) => {
        const v = process.env[name];
        return v === undefined ? None : { tag: 1, _0: v };
      },
    },
    std$Fs: {
      read_text: (path) => readFile(path).then((b) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b)).catch(fsFail),
      write_text: (path, body) => writeFile(path, body).catch(fsFail),
    },
    std$Db: {
      query: (sql, args) => useDb(async (db) => (await db.query(sql, args.map(bindArg))).map(toOptMap)),
      execute: (sql, args) => useDb((db) => db.execute(sql, args.map(bindArg))),
    },
    std$Sqlite: {
      async open(path) {
        const prev = sqlite;
        const next = await openSqlite(path).catch(dbFail);
        sqlite = Promise.resolve(next);
        if (prev) {
          try { (await prev).close(); } catch {}
        }
      },
      exec: (sql) => useSqlite((db) => db.exec(sql)),
      query: (sql, args) => useSqlite(async (db) => (await db.query(sql, args.map(bindArg))).map(toOptMap)),
      execute: (sql, args) => useSqlite((db) => db.execute(sql, args.map(bindArg))),
    },
    std$Server: createServerService(options),
  });
}
