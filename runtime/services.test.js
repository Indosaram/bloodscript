import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Trap, Fail, keyPrim, setTaskErrorHandler } from "./core.js";
import { BsMap, Map_get } from "./collections.js";
import { browserServices } from "./services.js";
import { serverServices, openSqlite } from "./server.js";
import { renderToStream, resourceOut } from "./html.js";

function withGlobals(overrides, fn) {
  const saved = new Map();
  for (const key of Object.keys(overrides)) {
    saved.set(key, {
      existed: Object.prototype.hasOwnProperty.call(globalThis, key),
      desc: Object.getOwnPropertyDescriptor(globalThis, key),
    });
    Object.defineProperty(globalThis, key, {
      value: overrides[key],
      configurable: true,
      writable: true,
    });
  }
  const restore = () => {
    for (const [key, info] of saved) {
      if (info.existed) Object.defineProperty(globalThis, key, info.desc);
      else delete globalThis[key];
    }
  };
  try {
    const res = fn();
    if (res && typeof res.then === "function") {
      return res.finally(restore);
    }
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

describe("browserServices", () => {
  it("provides frozen context with Clock, Random, and UnsafeJs", async () => {
    const ctx = browserServices();
    assert.equal(Object.isFrozen(ctx), true);
    assert.equal(typeof ctx.std$Clock.now_ms(), "number");

    const r = ctx.std$Random.next_f64();
    assert.ok(r >= 0 && r < 1);
    assert.equal(ctx.std$UnsafeJs.eval("2 + 3"), "5");

    let capturedDelay = null;
    await withGlobals(
      {
        setTimeout: (cb, ms) => {
          capturedDelay = ms;
          cb();
          return 1;
        },
      },
      async () => {
        await ctx.std$Clock.sleep_ms(25);
      },
    );
    assert.equal(capturedDelay, 25);
  });

  it("handles Http success, non-2xx, network error, and timeout", async (t) => {
    const ctx = browserServices({ httpTimeoutMs: 50 });
    // Node may exit while only the timer of AbortSignal.timeout is left.
    const alive = setInterval(() => {}, 1000);
    t.after(() => clearInterval(alive));

    await withGlobals(
      {
        fetch: async (url, init) => ({
          status: init.method === "POST" ? 404 : 200,
          text: async () => `${init.method ?? "GET"}:${url}:${init.body ?? ""}`,
        }),
      },
      async () => {
        const g = await ctx.std$Http.get("https://example.test/a");
        assert.deepEqual(g, { status: 200, body: "GET:https://example.test/a:" });

        const p = await ctx.std$Http.post("https://example.test/b", "hi");
        assert.deepEqual(p, { status: 404, body: "POST:https://example.test/b:hi" });
      },
    );

    await withGlobals(
      {
        fetch: async () => {
          throw new Error("offline");
        },
      },
      async () => {
        await assert.rejects(
          () => ctx.std$Http.get("https://example.test"),
          (err) => err instanceof Fail && err.value.tag === 0 && err.value._0 === "offline",
        );
      },
    );

    await withGlobals(
      {
        fetch: (_url, init) =>
          new Promise((_resolve, reject) => {
            // An open connection keeps the process alive; the timer of AbortSignal.timeout does not.
            const connection = setInterval(() => {}, 1000);
            init.signal.addEventListener("abort", () => {
              clearInterval(connection);
              reject(new Error("aborted"));
            });
          }),
      },
      async () => {
        await assert.rejects(
          () => ctx.std$Http.get("https://example.test/slow"),
          (err) => err instanceof Fail && err.value.tag === 1,
        );
      },
    );
  });

  it("handles Dom methods and blocks javascript: and data: navigate URLs", () => {
    const ctx = browserServices();
    let focused = false;
    let navigatedTo = null;
    const doc = {
      title: "",
      getElementById(id) {
        return id === "btn"
          ? {
              focus() {
                focused = true;
              },
            }
          : null;
      },
    };
    const loc = {
      href: "https://example.test/home",
      assign(url) {
        navigatedTo = url;
      },
    };

    withGlobals({ document: doc, location: loc }, () => {
      ctx.std$Dom.set_title("Hello");
      assert.equal(doc.title, "Hello");

      ctx.std$Dom.focus("missing");
      assert.equal(focused, false);
      ctx.std$Dom.focus("btn");
      assert.equal(focused, true);

      assert.equal(ctx.std$Dom.location(), "https://example.test/home");

      ctx.std$Dom.navigate("https://example.test/next");
      assert.equal(navigatedTo, "https://example.test/next");

      assert.throws(
        () => ctx.std$Dom.navigate(" \t\x00JaVa\nScRiPt:alert(1)"),
        (err) => err instanceof Trap && err.code === "panic",
      );
      assert.throws(
        () => ctx.std$Dom.navigate(" \x1fdata:text/html,hi"),
        (err) => err instanceof Trap && err.code === "panic",
      );
    });
  });
});

describe("serverServices", () => {
  it("reads and writes files with Fs and maps ENOENT and invalid UTF-8", async () => {
    const ctx = serverServices();
    assert.equal(Object.isFrozen(ctx), true);
    const dir = await mkdtemp(join(tmpdir(), "bls-fs-"));
    try {
      const file = join(dir, "hello.txt");
      await ctx.std$Fs.write_text(file, "world");
      assert.equal(await ctx.std$Fs.read_text(file), "world");

      await assert.rejects(
        () => ctx.std$Fs.read_text(join(dir, "missing.txt")),
        (err) => err instanceof Fail && err.value.tag === 0,
      );

      const bad = join(dir, "bad.bin");
      await writeFile(bad, new Uint8Array([0xff, 0xfe]));
      await assert.rejects(
        () => ctx.std$Fs.read_text(bad),
        (err) => err instanceof Fail && err.value.tag === 1,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("handles Db configured, unconfigured, and failing", async () => {
    const noDb = serverServices();
    await assert.rejects(
      () => noDb.std$Db.query("select 1", []),
      (err) =>
        err instanceof Fail &&
        err.value.tag === 0 &&
        err.value._0 === "no database is configured",
    );
    await assert.rejects(
      () => noDb.std$Db.execute("delete from t", []),
      (err) =>
        err instanceof Fail &&
        err.value.tag === 0 &&
        err.value._0 === "no database is configured",
    );

    const ctx = serverServices({
      db: {
        async query(sql, args) {
          assert.equal(sql, "select * from t where id = ?");
          assert.deepEqual(args, ["1"]);
          return [{ id: 1, name: "alice", note: null }];
        },
        async execute() {
          return 2;
        },
      },
    });

    const rows = await ctx.std$Db.query("select * from t where id = ?", ["1"]);
    assert.equal(rows.length, 1);
    assert.ok(rows[0] instanceof BsMap);
    assert.deepEqual(Map_get(keyPrim, rows[0], "id"), { tag: 1, _0: "1" });
    assert.deepEqual(Map_get(keyPrim, rows[0], "name"), { tag: 1, _0: "alice" });
    assert.deepEqual(Map_get(keyPrim, rows[0], "note"), { tag: 1, _0: "" });
    assert.equal(await ctx.std$Db.execute("update t set a = 1", []), 2);

    const failing = serverServices({
      db: {
        async query() {
          throw new Error("boom");
        },
        async execute() {
          throw new Error("boom2");
        },
      },
    });
    await assert.rejects(
      () => failing.std$Db.query("x", []),
      (err) => err instanceof Fail && err.value.tag === 0 && err.value._0 === "boom",
    );
    await assert.rejects(
      () => failing.std$Db.execute("x", []),
      (err) => err instanceof Fail && err.value.tag === 0 && err.value._0 === "boom2",
    );
  });

  it("hashes and verifies passwords with Crypto without blocking the event loop", async () => {
    const ctx = serverServices();
    const c = ctx.std$Crypto;

    let ticked = false;
    const h1p = c.hash_password("correct horse battery staple");
    await new Promise((r) => setImmediate(() => { ticked = true; r(); }));
    const h1 = await h1p;
    assert.equal(ticked, true);

    const parts = h1.split("$");
    assert.equal(parts.length, 6);
    assert.equal(parts[0], "scrypt");
    assert.equal(parts[1], "16384");
    assert.equal(parts[2], "8");
    assert.equal(parts[3], "5");
    assert.equal(parts[4].length, 32);
    assert.equal(parts[5].length, 128);

    const h2 = await c.hash_password("correct horse battery staple");
    assert.notEqual(h1, h2);

    assert.equal(await c.verify_password("correct horse battery staple", h1), true);
    assert.equal(await c.verify_password("wrong password", h1), false);
    assert.equal(await c.verify_password("correct horse battery staple", h1.slice(0, -1) + (h1.endsWith("0") ? "1" : "0")), false);
    assert.equal(await c.verify_password("x", "not-a-hash"), false);
    assert.equal(await c.verify_password("x", "scrypt$100$8$1$aa$bb"), false);

    const t1 = c.random_token(32);
    const t2 = c.random_token(32);
    assert.equal(t1.length, 64);
    assert.match(t1, /^[0-9a-f]+$/);
    assert.notEqual(t1, t2);
    assert.equal(c.random_token(16).length, 32);
    assert.throws(() => c.random_token(0), (err) => err instanceof Trap && err.code === "panic");

    assert.equal(c.sha256_hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    assert.equal(c.sha256_hex("hello"), "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
  });

  it("reads environment variables with Env and returns None when missing", () => {
    const ctx = serverServices();
    const key = "BLS_TEST_ENV_VAR_STDSERVER";
    const prev = process.env[key];
    try {
      delete process.env[key];
      assert.deepEqual(ctx.std$Env.get(key), { tag: 0 });
      process.env[key] = "hello";
      assert.deepEqual(ctx.std$Env.get(key), { tag: 1, _0: "hello" });
      process.env[key] = "";
      assert.deepEqual(ctx.std$Env.get(key), { tag: 1, _0: "" });
    } finally {
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
  });

  it("supports Sqlite in memory and on disk with SQL NULL distinct from empty string", async () => {
    const unconfigured = serverServices();
    await assert.rejects(
      () => unconfigured.std$Sqlite.query("select 1", []),
      (err) => err instanceof Fail && err.value.tag === 0 && err.value._0 === "no database is configured",
    );

    const ctx = serverServices({ sqlite: ":memory:" });
    await ctx.std$Sqlite.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, note TEXT);");
    assert.equal(
      await ctx.std$Sqlite.execute("INSERT INTO items (name, note) VALUES (?, ?), (?, ?)", [
        { tag: 1, _0: "a" },
        { tag: 0 },
        { tag: 1, _0: "b" },
        { tag: 1, _0: "" },
      ]),
      2,
    );

    const rows = await ctx.std$Sqlite.query("SELECT id, name, note FROM items ORDER BY id", []);
    assert.equal(rows.length, 2);
    assert.deepEqual(Map_get(keyPrim, rows[0], "name"), { tag: 1, _0: { tag: 1, _0: "a" } });
    assert.deepEqual(Map_get(keyPrim, rows[0], "note"), { tag: 1, _0: { tag: 0 } });
    assert.deepEqual(Map_get(keyPrim, rows[1], "note"), { tag: 1, _0: { tag: 1, _0: "" } });

    const nulls = await ctx.std$Sqlite.query("SELECT name FROM items WHERE note IS NULL", []);
    assert.equal(nulls.length, 1);

    // Same sqlite option also serves std$Db.
    const dbRows = await ctx.std$Db.query("SELECT name, note FROM items WHERE id = ?", ["1"]);
    assert.equal(dbRows.length, 1);
    assert.deepEqual(Map_get(keyPrim, dbRows[0], "name"), { tag: 1, _0: "a" });
    assert.deepEqual(Map_get(keyPrim, dbRows[0], "note"), { tag: 1, _0: "" });

    // File persistence via Sqlite.open and openSqlite.
    const dir = await mkdtemp(join(tmpdir(), "bls-sqlite-"));
    try {
      const file = join(dir, "test.db");
      await ctx.std$Sqlite.open(file);
      await ctx.std$Sqlite.exec("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT);");
      await ctx.std$Sqlite.execute("INSERT INTO kv (k, v) VALUES (?, ?)", [{ tag: 1, _0: "x" }, { tag: 1, _0: "1" }]);

      const direct = await openSqlite(file);
      try {
        const persisted = await direct.query("SELECT v FROM kv WHERE k = ?", ["x"]);
        assert.equal(persisted.length, 1);
        assert.equal(persisted[0].v, "1");
      } finally {
        direct.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("renderToStream disconnect abort", () => {
  it("aborts open GET requests without reporting errors, lets POST finish, and keeps public Http shape", async () => {
    let getStarted, getAborted, postStarted, postFinished, resolvePost;
    const getStartedP = new Promise((r) => { getStarted = r; });
    const getAbortedP = new Promise((r) => { getAborted = r; });
    const postStartedP = new Promise((r) => { postStarted = r; });
    const postFinishedP = new Promise((r) => { postFinished = r; });
    const postGate = new Promise((r) => { resolvePost = r; });

    const ctx = serverServices({
      fetch: (url, init = {}) => {
        if (init.method === "POST") {
          postStarted(init.signal);
          return postGate.then(() => {
            postFinished(init.signal.aborted);
            return { status: 200, text: async () => "saved" };
          });
        }
        return new Promise((_resolve, reject) => {
          getStarted(url);
          init.signal.addEventListener("abort", () => {
            getAborted();
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          });
        });
      },
    });

    assert.deepEqual(Object.keys(ctx.std$Http), ["get", "post"]);
    assert.deepEqual(Object.getOwnPropertyNames(ctx.std$Http), ["get", "post"]);

    const reported = [];
    setTaskErrorHandler((e) => reported.push(e));
    try {
      const view = (c) => (out) => {
        resourceOut(() => c.std$Http.get("https://example.test/data"));
        resourceOut(() => c.std$Http.post("https://example.test/save", "body"));
        out.push("shell");
      };
      const stream = renderToStream(view, ctx);
      const reader = stream.getReader();
      await reader.read();

      await Promise.all([getStartedP, postStartedP]);
      await reader.cancel();

      await getAbortedP;
      resolvePost();
      const postWasAborted = await postFinishedP;
      assert.equal(postWasAborted, false);

      // Flush microtasks so resourceOut catch handlers run.
      await new Promise((r) => setImmediate(r));
      assert.deepEqual(reported, []);
    } finally {
      setTaskErrorHandler((e) => console.error(e));
    }
  });

  it("leaves a host-supplied std$Http service unchanged", async () => {
    let seenUrl = null;
    const hostCtx = Object.freeze({
      std$Clock: { now_ms: () => 0 },
      std$Http: Object.freeze({
        get: async (url) => { seenUrl = url; return { status: 200, body: "ok" }; },
        post: async () => ({ status: 200, body: "ok" }),
      }),
    });
    const view = (c) => (out) => {
      assert.equal(c.std$Http, hostCtx.std$Http);
      resourceOut(() => c.std$Http.get("https://host.test/item"));
      out.push("shell");
    };
    const stream = renderToStream(view, hostCtx);
    const reader = stream.getReader();
    await reader.read();
    await reader.cancel();
    await new Promise((r) => setImmediate(r));
    assert.equal(seenUrl, "https://host.test/item");
  });
});
