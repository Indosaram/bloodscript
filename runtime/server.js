import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Fail, Trap } from "./core.js";
import { serverServices as coreServerServices } from "./server_core.js";
import { message } from "./services.js";

export { Fail, Trap };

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

export const serverServices = (options = {}) =>
  coreServerServices({
    ...options,
    fs: options.fs ?? nodeFs,
    env: options.env ?? process.env,
    args: options.args ?? process.argv.slice(2),
    cwd: options.cwd ?? process.cwd(),
  });
