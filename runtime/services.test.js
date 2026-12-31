import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Trap, Fail, keyPrim, setTaskErrorHandler } from "./core.js";
import { BsMap, Map_get } from "./collections.js";
import { browserServices } from "./services.js";
import { serverServices } from "./server.js";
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
