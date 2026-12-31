// Services for Node and Bun.
import { readFile, writeFile } from "node:fs/promises";
import { BsMap } from "./collections.js";
import { Fail } from "./core.js";
import { createServerService } from "./http_server.js";
import { message, sharedServices } from "./services.js";
export { Fail, Trap } from "./core.js";

const fsFail = (e) => { throw new Fail(e?.code === "ENOENT" ? { tag: 0 } : { tag: 1, _0: message(e) }); };
const text = (v) => (v === null || v === undefined ? "" : String(v).toWellFormed());

function toMap(row) {
  const m = new BsMap();
  for (const [k, v] of Object.entries(row)) m.entries.set(k, [k, text(v)]);
  return m;
}

// "db" is { query(sql, args): Promise<object[]>, execute(sql, args): Promise<number> }.
export function serverServices(options = {}) {
  const useDb = async (run) => {
    if (!options.db) throw new Fail({ tag: 0, _0: "no database is configured" });
    try { return await run(options.db); } catch (e) { throw new Fail({ tag: 0, _0: message(e) }); }
  };
  return Object.freeze({
    ...sharedServices(options),
    std$Fs: {
      read_text: (path) => readFile(path).then((b) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b)).catch(fsFail),
      write_text: (path, body) => writeFile(path, body).catch(fsFail),
    },
    std$Db: {
      query: (sql, args) => useDb(async (db) => (await db.query(sql, args)).map(toMap)),
      execute: (sql, args) => useDb((db) => db.execute(sql, args)),
    },
    std$Server: createServerService(options),
  });
}
