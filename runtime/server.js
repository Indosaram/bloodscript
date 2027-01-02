// Services for Node and Bun.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Fail, Trap, trap } from "./core.js";
import { openSqlite } from "./db_sqlite.js";
import { createServerService } from "./http_server.js";
import { serverServices as coreServerServices } from "./server_core.js";
import { message } from "./services.js";
import { createCryptoService } from "./stdlib.js";

export { Fail, Trap };
export { createRow } from "./server_core.js";
export * from "./db_sqlite.js";
export * from "./db_postgres.js";
export * from "./db_d1.js";
export * from "./db_tx.js";
export * from "./http.js";
export * from "./realtime.js";
export * from "./server_http.js";
export * from "./stdlib.js";

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

const mapFsError = (e) => {
  if (e instanceof Fail || e instanceof Trap) return e;
  switch (e?.code) {
    case "ENOENT":
      return new Fail({ tag: 0 });
    case "EACCES":
    case "EPERM":
      return new Fail({ tag: 1 });
    case "EEXIST":
      return new Fail({ tag: 2 });
    case "EISDIR":
      return new Fail({ tag: 3 });
    case "ERR_ENCODING_INVALID_ENCODED_DATA":
      return new Fail({ tag: 4 });
    default:
      return new Fail({ tag: 5, _0: message(e) });
  }
};

const runFs = async (fn) => {
  try {
    return await fn();
  } catch (e) {
    throw mapFsError(e);
  }
};

const nodeFs = Object.freeze({
  read_text: (filePath) =>
    runFs(async () => {
      const buf = await fs.readFile(filePath);
      try {
        return utf8Decoder.decode(buf);
      } catch {
        throw new Fail({ tag: 4 });
      }
    }),
  write_text: (filePath, text) =>
    runFs(async () => {
      await fs.writeFile(filePath, String(text), "utf8");
    }),
  read_bytes: (filePath) =>
    runFs(async () => {
      const buf = await fs.readFile(filePath);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }),
  write_bytes: (filePath, bytes) =>
    runFs(async () => {
      await fs.writeFile(filePath, bytes);
    }),
  list_dir: (dirPath) =>
    runFs(async () => {
      const entries = await fs.readdir(dirPath);
      entries.sort();
      return entries;
    }),
  stat: (filePath) =>
    runFs(async () => {
      const st = await fs.stat(filePath);
      return {
        is_file: st.isFile(),
        is_dir: st.isDirectory(),
        size: BigInt(st.size),
        mtime_ms: st.mtimeMs,
      };
    }),
  exists: async (filePath) => {
    try {
      await fs.access(filePath);
      return true;
    } catch {
      return false;
    }
  },
  mkdir_all: (dirPath) =>
    runFs(async () => {
      await fs.mkdir(dirPath, { recursive: true });
    }),
  remove: (targetPath) =>
    runFs(async () => {
      await fs.rm(targetPath, { recursive: true, force: false });
    }),
  rename: (fromPath, toPath) =>
    runFs(async () => {
      await fs.rename(fromPath, toPath);
    }),
  temp_dir: () => path.resolve(os.tmpdir()),
});

const nodeCrypto = Object.freeze({
  ...createCryptoService(),
  random_token(bytes) {
    if (!Number.isInteger(bytes) || bytes < 1) trap("panic", "random_token expects bytes >= 1");
    return randomBytes(bytes).toString("hex");
  },
  sha256_hex(text) {
    return createHash("sha256").update(String(text), "utf8").digest("hex");
  },
});

const wrapDbErr = (e, defaultTag = 4) => {
  if (e instanceof Fail || e instanceof Trap) return e;
  return new Fail({ tag: defaultTag, _0: message(e) });
};

// Resolve a path against the per-test isolated directory when one is set.
const inTestDir = (testDir, p) =>
  testDir && typeof p === "string" && !path.isAbsolute(p) ? path.join(testDir, p) : p;

// An Fs service whose relative paths live under the test's isolated directory.
const scopedFs = (base, testDir) =>
  Object.freeze({
    ...base,
    read_text: (p) => base.read_text(inTestDir(testDir, p)),
    write_text: (p, t) => base.write_text(inTestDir(testDir, p), t),
    read_bytes: (p) => base.read_bytes(inTestDir(testDir, p)),
    write_bytes: (p, b) => base.write_bytes(inTestDir(testDir, p), b),
    list_dir: (p) => base.list_dir(inTestDir(testDir, p)),
    stat: (p) => base.stat(inTestDir(testDir, p)),
    exists: (p) => base.exists(inTestDir(testDir, p)),
    mkdir_all: (p) => base.mkdir_all(inTestDir(testDir, p)),
    remove: (p) => base.remove(inTestDir(testDir, p)),
    rename: (a, b) => base.rename(inTestDir(testDir, a), inTestDir(testDir, b)),
    temp_dir: () => testDir,
  });

export const serverServices = (options = {}) => {
  const testDir = options.testDir;
  let sqlite = options.sqlite ? openSqlite(options.sqlite) : null;
  sqlite?.catch(() => {}); // Reported by the first query.
  let sqliteLifecycle = Promise.resolve();
  const serializeSqliteLifecycle = (fn) => {
    const run = sqliteLifecycle.then(fn, fn);
    sqliteLifecycle = run.catch(() => {});
    return run;
  };

  const useSqlite = async (run) => {
    if (!sqlite) throw new Fail({ tag: 3, _0: "no database is configured" });
    const db = await sqlite.catch((e) => { throw wrapDbErr(e, 3); });
    try {
      return await run(db);
    } catch (e) {
      throw wrapDbErr(e, 4);
    }
  };

  const core = coreServerServices({
    ...options,
    fs: options.fs ?? (testDir ? scopedFs(nodeFs, testDir) : nodeFs),
    crypto: options.crypto ?? nodeCrypto,
    env: options.env ?? process.env,
    args: options.args ?? process.argv.slice(2),
    cwd: options.cwd ?? testDir ?? process.cwd(),
  });

  const sqliteFallbackDb = Object.freeze({
    typed: true,
    isBloodScriptDb: true,
    query: (sql, args = []) => useSqlite((db) => db.query(sql, args)),
    execute: (sql, args = []) => useSqlite((db) => db.execute(sql, args)),
    transaction: (callerCtx, body) => useSqlite((db) => db.transaction(callerCtx, body)),
  });

  const stdSqlite = Object.freeze({
    open(dbPath) {
      return serializeSqliteLifecycle(async () => {
        const prev = sqlite;
        const next = await openSqlite(inTestDir(testDir, dbPath)).catch((e) => { throw wrapDbErr(e, 3); });
        sqlite = Promise.resolve(next);
        if (prev) {
          try {
            await (await prev).close();
          } catch {}
        }
      });
    },
    exec: (sql) => useSqlite((db) => db.exec(sql)),
    query: (sql, args = []) => useSqlite((db) => db.query(sql, args)),
    execute: (sql, args = []) => useSqlite((db) => db.execute(sql, args)),
    close() {
      return serializeSqliteLifecycle(async () => {
        const prev = sqlite;
        sqlite = null;
        if (prev) {
          try {
            await (await prev).close();
          } catch {}
        }
      });
    },
  });

  // `bls test` gives each test its own directory; relative Fs and Sqlite paths live under it.
  const isolated = (dir) => {
    const { testDir: _drop, fs: baseFs, ...rest } = options;
    return serverServices({ ...rest, testDir: dir, fs: baseFs ? scopedFs(baseFs, dir) : undefined });
  };

  return Object.freeze({
    ...core,
    std$Db: options.db ? core.std$Db : sqliteFallbackDb,
    std$Sqlite: stdSqlite,
    std$Server: createServerService(options),
    __forTest: isolated,
  });
};
