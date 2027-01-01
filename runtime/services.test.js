import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:http";
import { Trap, Fail, None, keyPrim, setTaskErrorHandler } from "./core.js";
import { BsMap, Map_get } from "./collections.js";
import {
  BsHeaders,
  Response_header,
  abortSignal,
  aborted,
  browserCoreServices,
  browserServices,
  stdClock,
  stdDom,
  stdHttp,
  stdRandom,
  stdUnsafeJs,
  withUnsafeJs,
} from "./services.js";
import { Response_header as indexResponseHeader } from "./index.js";
import { createRow } from "./server_core.js";
import { DbRow_i64, DbRow_opt_str, DbRow_str, DbValue, openSqlite, serverServices } from "./server.js";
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
  it("provides frozen context with Clock (monotonic_ms & now_unix_ms), Random, Log.debug, Crypto, and opt-in UnsafeJs", async () => {
    const ctx = browserServices();
    assert.equal(Object.isFrozen(ctx), true);
    assert.equal(typeof ctx.std$Clock.now_ms(), "number");
    assert.equal(typeof ctx.std$Clock.monotonic_ms(), "number");
    assert.equal(typeof ctx.std$Clock.now_unix_ms(), "bigint");
    assert.equal(typeof ctx.std$Log.debug, "function");
    assert.equal(typeof ctx.std$Crypto?.sha256, "function");
    assert.equal(ctx.std$UnsafeJs, undefined);

    const core = browserCoreServices();
    assert.equal(typeof core.std$Clock.monotonic_ms(), "number");
    assert.equal(typeof core.std$Clock.now_unix_ms(), "bigint");

    // Verify browserServices std$Crypto works end-to-end
    const key = ctx.std$Crypto.random_bytes(32);
    const enc = new TextEncoder().encode("browser-secret");
    const ct = await ctx.std$Crypto.aes_gcm_encrypt(key, enc);
    const pt = await ctx.std$Crypto.aes_gcm_decrypt(key, ct);
    assert.equal(new TextDecoder().decode(pt), "browser-secret");
    const phc = await ctx.std$Crypto.hash_password("pw", { iterations: 1000 });
    assert.equal(await ctx.std$Crypto.verify_password("pw", phc), true);
    assert.equal(await ctx.std$Crypto.verify_password("nope", phc), false);

    // Browser Crypto.random_token & synchronous pure-JS sha256_hex
    const bTok1 = ctx.std$Crypto.random_token(32);
    const bTok2 = ctx.std$Crypto.random_token(32);
    assert.match(bTok1, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(bTok1, bTok2);
    assert.throws(() => ctx.std$Crypto.random_token(0), (e) => e instanceof Trap && e.code === "panic");
    assert.throws(() => ctx.std$Crypto.random_token(-1), (e) => e instanceof Trap && e.code === "panic");
    for (const s of ["", "abc", "a".repeat(55), "a".repeat(56), "a".repeat(64), "a".repeat(130), "한국어 🚀 café"]) {
      assert.equal(ctx.std$Crypto.sha256_hex(s), createHash("sha256").update(s, "utf8").digest("hex"));
    }

    const r = ctx.std$Random.next_f64();
    assert.ok(r >= 0 && r < 1);
    assert.equal(withUnsafeJs(ctx).std$UnsafeJs.eval("2 + 3"), "5");
    assert.equal(browserServices({ unsafeJs: true }).std$UnsafeJs.eval("2 + 3"), "5");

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
        fetch: async (url, init) => {
          if (url.endsWith("/send")) {
            assert.equal(init.method, "PUT");
            assert.equal(init.headers.get("x-token"), "abc");
            assert.equal(init.headers.get("_raw"), null);
            assert.equal(init.headers.get("_isWeb"), null);
            assert.equal(init.headers.get("_map"), null);
            assert.equal(init.body, "payload");
            return new Response("created", { status: 201, headers: { "x-reply": "ok" } });
          }
          return {
            status: init.method === "POST" ? 404 : 200,
            text: async () => `${init.method ?? "GET"}:${url}:${init.body ?? ""}`,
          };
        },
      },
      async () => {
        const g = await ctx.std$Http.get("https://example.test/a");
        assert.deepEqual(g, { status: 200, body: "GET:https://example.test/a:", headers: [], status_text: "" });

        const p = await ctx.std$Http.post("https://example.test/b", "hi");
        assert.deepEqual(p, { status: 404, body: "POST:https://example.test/b:hi", headers: [], status_text: "" });

        // Http.send with Prelude Method enum, BsHeaders, Body.Text, Option<i32> timeout
        const reqHeaders = new BsHeaders({ "X-Token": "abc" });
        const s = await ctx.std$Http.send({
          method: { tag: 2 }, // PUT
          url: "https://example.test/send",
          headers: reqHeaders,
          body: { tag: 1, _0: "payload" },
          timeout_ms: { tag: 1, _0: 500 },
        });
        assert.equal(s.status, 201);
        assert.equal(s.headers instanceof BsHeaders, true);
        assert.deepEqual(s.headers.get("x-reply"), { tag: 1, _0: "ok" });
        assert.equal(s.body.tag, 2);
        assert.equal(new TextDecoder().decode(s.body._0), "created");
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

    // Body read network error & timeout in both get() and send()
    await withGlobals(
      {
        fetch: async () => ({
          status: 200,
          headers: new Headers(),
          text: async () => {
            throw new Error("stream reset");
          },
          arrayBuffer: async () => {
            throw new Error("body truncated");
          },
        }),
      },
      async () => {
        await assert.rejects(
          () => ctx.std$Http.get("https://example.test/bad-body"),
          (err) => err instanceof Fail && err.value.tag === 0 && err.value._0 === "stream reset",
        );
        await assert.rejects(
          () => ctx.std$Http.send({ method: { tag: 0 }, url: "https://example.test/bad-body" }),
          (err) => err instanceof Fail && err.value.tag === 0 && err.value._0 === "body truncated",
        );
      },
    );

    await withGlobals(
      {
        fetch: async () => ({
          status: 200,
          headers: new Headers(),
          arrayBuffer: () => new Promise(() => {}),
          text: () => new Promise(() => {}),
        }),
      },
      async () => {
        await assert.rejects(
          () =>
            ctx.std$Http.send({
              method: { tag: 0 },
              url: "https://example.test/hang-body",
              timeout_ms: { tag: 1, _0: 25 },
            }),
          (err) => err instanceof Fail && err.value.tag === 1,
        );
      },
    );

    // Outer signal abort during body read sets err[aborted] = true
    const outerAc = new AbortController();
    const scopedHttp = ctx.std$Http[abortSignal](outerAc.signal);
    await withGlobals(
      {
        fetch: async () => ({
          status: 200,
          headers: new Headers(),
          arrayBuffer: () =>
            new Promise((_res, _rej) => {
              queueMicrotask(() => outerAc.abort(new Error("client gone")));
            }),
        }),
      },
      async () => {
        await assert.rejects(
          () =>
            scopedHttp.send({
              method: { tag: 0 },
              url: "https://example.test/outer-abort-body",
              timeout_ms: { tag: 1, _0: 5000 },
            }),
          (err) => err instanceof Fail && err.value.tag === 0 && err[aborted] === true,
        );
      },
    );
  });

  it("enforces outbound URL scheme allowlist, response size cap, and forwards signal/redirect/credentials", async () => {
    let fetchCalls = 0;
    let lastInit = null;
    const ctx = browserServices({
      fetch: async (url, init) => {
        fetchCalls++;
        lastInit = init;
        if (url === "/rel-ok" || url === "./api/note") {
          return new Response("ok-rel", { status: 200 });
        }
        if (url === "https://example.test/declared-big") {
          return new Response("small", {
            status: 200,
            headers: { "content-length": String(60 * 1024 * 1024) },
          });
        }
        if (url === "https://example.test/stream-big") {
          const rs = new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(10));
              controller.enqueue(new Uint8Array(10));
              controller.close();
            },
          });
          return new Response(rs, { status: 200 });
        }
        if (url === "https://example.test/opts") {
          return new Response("opts-ok", { status: 200 });
        }
        if (url === "https://example.test/abortable") {
          return new Promise((_res, rej) => {
            init.signal.addEventListener("abort", () => rej(new Error("aborted")));
          });
        }
        return new Response("ok", { status: 200 });
      },
    });

    // Reject disallowed URL schemes, protocol-relative URLs, and control characters before calling fetch
    for (const bad of [
      "file:///etc/passwd",
      "data:text/html,<script>1</script>",
      "blob:https://example.test/123",
      "ftp://example.test/a",
      "javascript:alert(1)",
      "//evil.example/path",
      "https://example.test/\r\nX-Inject: 1",
    ]) {
      await assert.rejects(
        () => ctx.std$Http.get(bad),
        (err) => err instanceof Fail && err.value.tag === 0 && err.value._0 === "unsupported url protocol",
      );
      await assert.rejects(
        () => ctx.std$Http.send({ method: { tag: 0 }, url: bad }),
        (err) => err instanceof Fail && err.value.tag === 0 && err.value._0 === "unsupported url protocol",
      );
    }
    assert.equal(fetchCalls, 0);

    // Allow relative URLs without scheme
    const r1 = await ctx.std$Http.get("/rel-ok");
    assert.equal(r1.body, "ok-rel");
    const r2 = await ctx.std$Http.send({ method: { tag: 0 }, url: "./api/note" });
    assert.equal(new TextDecoder().decode(r2.body._0), "ok-rel");

    // Default 50 MiB Content-Length cap in both get() and send()
    await assert.rejects(
      () => ctx.std$Http.get("https://example.test/declared-big"),
      (err) => err instanceof Fail && err.value.tag === 0 && err.value._0 === "response too large",
    );
    await assert.rejects(
      () => ctx.std$Http.send({ method: { tag: 0 }, url: "https://example.test/declared-big" }),
      (err) => err instanceof Fail && err.value.tag === 0 && err.value._0 === "response too large",
    );

    // Streamed body cap via req.max_bytes and stdHttp({ maxResponseBytes })
    await assert.rejects(
      () => ctx.std$Http.send({ method: { tag: 0 }, url: "https://example.test/stream-big", max_bytes: 15 }),
      (err) => err instanceof Fail && err.value.tag === 0 && err.value._0 === "response too large",
    );
    const cappedHttp = stdHttp({
      maxResponseBytes: 15,
      fetch: async () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode("0123456789"));
              c.enqueue(new TextEncoder().encode("0123456789"));
              c.close();
            },
          }),
          { status: 200 },
        ),
    });
    await assert.rejects(
      () => cappedHttp.get("https://example.test/stream-big"),
      (err) => err instanceof Fail && err.value.tag === 0 && err.value._0 === "response too large",
    );

    // Forward redirect, credentials, and req.signal in makeHttp.send
    await ctx.std$Http.send({
      method: { tag: 0 },
      url: "https://example.test/opts",
      redirect: { tag: 1, _0: "manual" },
      credentials: "include",
    });
    assert.equal(lastInit.redirect, "manual");
    assert.equal(lastInit.credentials, "include");

    const reqAc = new AbortController();
    const p = ctx.std$Http.send({
      method: { tag: 0 },
      url: "https://example.test/abortable",
      signal: reqAc.signal,
      timeout_ms: 5000,
    });
    queueMicrotask(() => reqAc.abort(new Error("user cancel")));
    await assert.rejects(
      () => p,
      (err) => err instanceof Fail && err.value.tag === 0 && err[aborted] === true,
    );
  });

  it("handles Dom methods including push_url/replace_url/on_url and blocks javascript: and data: URLs", () => {
    const ctx = browserServices();
    let focused = false;
    let navigatedTo = null;
    const pushed = [];
    const replaced = [];
    const listeners = new Map();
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
      pathname: "/home",
      search: "",
      hash: "",
      assign(url) {
        navigatedTo = url;
      },
    };
    const hist = {
      pushState(_s, _t, url) {
        pushed.push(url);
        const u = new URL(url, loc.href);
        loc.href = u.href;
        loc.pathname = u.pathname;
        loc.search = u.search;
        loc.hash = u.hash;
      },
      replaceState(_s, _t, url) {
        replaced.push(url);
        const u = new URL(url, loc.href);
        loc.href = u.href;
        loc.pathname = u.pathname;
        loc.search = u.search;
        loc.hash = u.hash;
      },
    };

    withGlobals(
      {
        document: doc,
        location: loc,
        history: hist,
        addEventListener(ev, fn) {
          listeners.set(ev, fn);
        },
        removeEventListener(ev, fn) {
          if (listeners.get(ev) === fn) listeners.delete(ev);
        },
      },
      () => {
        ctx.std$Dom.set_title("Hello");
        assert.equal(doc.title, "Hello");

        ctx.std$Dom.focus("missing");
        assert.equal(focused, false);
        ctx.std$Dom.focus("btn");
        assert.equal(focused, true);

        assert.equal(ctx.std$Dom.location(), "https://example.test/home");

        ctx.std$Dom.navigate("https://example.test/next");
        assert.equal(navigatedTo, "https://example.test/next");

        // push_url avoids duplicate history entries for the current URL
        ctx.std$Dom.push_url("/home");
        assert.deepEqual(pushed, []);
        ctx.std$Dom.push_url("/tasks?tab=1#top");
        assert.deepEqual(pushed, ["/tasks?tab=1#top"]);
        ctx.std$Dom.replace_url("/tasks?tab=2");
        assert.deepEqual(replaced, ["/tasks?tab=2"]);

        // on_url fires on popstate with pathname + search + hash
        const seenUrls = [];
        ctx.std$Dom.on_url((_c, u) => seenUrls.push(u));
        listeners.get("popstate")?.();
        assert.deepEqual(seenUrls, ["/tasks?tab=2"]);

        for (const method of ["navigate", "push_url", "replace_url"]) {
          assert.throws(
            () => ctx.std$Dom[method](" \t\x00JaVa\nScRiPt:alert(1)"),
            (err) => err instanceof Trap && err.code === "panic",
          );
          assert.throws(
            () => ctx.std$Dom[method](" \x1fdata:text/html,hi"),
            (err) => err instanceof Trap && err.code === "panic",
          );
        }
      },
    );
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
      const st = await ctx.std$Fs.stat(file);
      assert.equal(st.is_file, true);
      assert.equal(st.is_dir, false);
      assert.equal(st.size, 5n);
      assert.equal(typeof st.mtime_ms, "number");
      assert.equal("modified_ms" in st, false);

      await assert.rejects(
        () => ctx.std$Fs.read_text(join(dir, "missing.txt")),
        (err) => err instanceof Fail && err.value.tag === 0,
      );

      const bad = join(dir, "bad.bin");
      await writeFile(bad, new Uint8Array([0xff, 0xfe]));
      await assert.rejects(
        () => ctx.std$Fs.read_text(bad),
        (err) => err instanceof Fail && err.value.tag === 4,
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
        err.value.tag === 3 &&
        err.value._0 === "no database is configured",
    );
    await assert.rejects(
      () => noDb.std$Db.execute("delete from t", []),
      (err) =>
        err instanceof Fail &&
        err.value.tag === 3 &&
        err.value._0 === "no database is configured",
    );

    const ctx = serverServices({
      db: {
        async query(sql, args) {
          assert.equal(sql, "select * from t where id = ? and note is ?");
          assert.deepEqual(args, [{ tag: 4, _0: "1" }, { tag: 0 }]);
          return [{ id: 1, name: "alice", empty: "", note: null }];
        },
        async execute() {
          return { rows_affected: 2n, last_insert_id: { tag: 0 } };
        },
      },
    });

    const rows = await ctx.std$Db.query("select * from t where id = ? and note is ?", [
      { tag: 4, _0: "1" },
      { tag: 0 },
    ]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].i64("id"), 1n);
    assert.equal(rows[0].str("name"), "alice");
    assert.deepEqual(rows[0].opt_str("note"), { tag: 0 });
    assert.deepEqual(await ctx.std$Db.execute("update t set a = 1", []), { rows_affected: 2n, last_insert_id: { tag: 0 } });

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
      (err) => err instanceof Fail && err.value.tag === 4 && err.value._0 === "boom",
    );
    await assert.rejects(
      () => failing.std$Db.execute("x", []),
      (err) => err instanceof Fail && err.value.tag === 4 && err.value._0 === "boom2",
    );

    // typed: true official drivers pass through unchanged
    const typedDriver = {
      typed: true,
      query: async () => ["passthrough"],
      execute: async () => ({ rows_affected: 1n, last_insert_id: { tag: 0 } }),
      transaction: async (_ctx, body) => body(_ctx),
    };
    assert.equal(serverServices({ db: typedDriver }).std$Db, typedDriver);

    // makeDb.execute always returns ExecResult (never raw BigInt)
    const rawCountDb = serverServices({
      db: {
        query: async () => [],
        execute: async () => 5n,
      },
    });
    assert.deepEqual(await rawCountDb.std$Db.execute("delete from t", []), {
      rows_affected: 5n,
      last_insert_id: { tag: 0 },
    });

    // createRow decode errors use tag 5 (DbError.Decode), not tag 2 (Timeout)
    const r = createRow({ id: 1 });
    assert.throws(
      () => r.str("missing"),
      (err) => err instanceof Fail && err.value.tag === 5,
    );
    assert.throws(
      () => r.str("toString"),
      (err) => err instanceof Fail && err.value.tag === 5,
    );

    // Env.require throws EnvError.Missing ({ tag: 0, _0: key }) and Env.all returns BsMap
    const envCtx = serverServices({ env: { PORT: "8080" } });
    assert.equal(envCtx.std$Env.require("PORT"), "8080");
    assert.throws(
      () => envCtx.std$Env.require("ABSENT_VAR"),
      (err) => err instanceof Fail && err.value.tag === 0 && err.value._0 === "ABSENT_VAR",
    );
    const allEnv = envCtx.std$Env.all();
    assert.equal(allEnv instanceof BsMap, true);
    assert.deepEqual(Map_get(keyPrim, allEnv, "PORT"), { tag: 1, _0: "8080" });
  });

  it("hashes and verifies passwords with Crypto without blocking the event loop, plus random_token and sha256_hex", async () => {
    const ctx = serverServices();
    const c = ctx.std$Crypto;

    let ticked = false;
    const h1p = c.hash_password("correct horse battery staple");
    await new Promise((r) => setImmediate(() => { ticked = true; r(); }));
    const h1 = await h1p;
    assert.equal(ticked, true);

    assert.ok(h1.startsWith("$scrypt$"));
    const parts = h1.split("$");
    assert.equal(parts.length, 5);
    assert.equal(parts[1], "scrypt");

    const h2 = await c.hash_password("correct horse battery staple");
    assert.notEqual(h1, h2);

    assert.equal(await c.verify_password("correct horse battery staple", h1), true);
    assert.equal(await c.verify_password("wrong password", h1), false);
    assert.equal(await c.verify_password("correct horse battery staple", h1.slice(0, -1) + (h1.endsWith("A") ? "B" : "A")), false);
    assert.equal(await c.verify_password("x", "not-a-hash"), false);
    assert.equal(await c.verify_password("x", "$scrypt$ln=100,r=8,p=1$aa$bb"), false);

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

  it("supports Sqlite in memory and on disk with typed DbValue/DbRow/ExecResult and SQL NULL distinct from empty string", async () => {
    const unconfigured = serverServices();
    await assert.rejects(
      () => unconfigured.std$Sqlite.query("select 1", []),
      (err) => err instanceof Fail && err.value.tag === 3 && err.value._0 === "no database is configured",
    );

    const ctx = serverServices({ sqlite: ":memory:" });
    try {
      await ctx.std$Sqlite.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, note TEXT);");
      const ins = await ctx.std$Sqlite.execute("INSERT INTO items (name, note) VALUES (?, ?), (?, ?)", [
        DbValue.Text("a"),
        DbValue.Null,
        DbValue.Text("b"),
        DbValue.Text(""),
      ]);
      assert.equal(ins.rows_affected, 2n);

      const rows = await ctx.std$Sqlite.query("SELECT id, name, note FROM items ORDER BY id", []);
      assert.equal(rows.length, 2);
      assert.deepEqual(DbRow_str(rows[0], "name"), { tag: 0, _0: "a" });
      assert.deepEqual(DbRow_opt_str(rows[0], "note"), { tag: 0, _0: None });
      assert.deepEqual(DbRow_opt_str(rows[1], "note"), { tag: 0, _0: { tag: 1, _0: "" } });

      const nulls = await ctx.std$Sqlite.query("SELECT name FROM items WHERE note IS NULL", []);
      assert.equal(nulls.length, 1);

      // Same sqlite option also serves std$Db (including transactions) with SQL NULL distinct from empty string.
      const dbRows = await ctx.std$Db.query("SELECT id, name, note FROM items ORDER BY id", []);
      assert.equal(dbRows.length, 2);
      assert.deepEqual(DbRow_i64(dbRows[0], "id"), { tag: 0, _0: 1n });
      assert.deepEqual(DbRow_str(dbRows[0], "name"), { tag: 0, _0: "a" });
      assert.deepEqual(DbRow_opt_str(dbRows[0], "note"), { tag: 0, _0: None });
      assert.deepEqual(DbRow_opt_str(dbRows[1], "note"), { tag: 0, _0: { tag: 1, _0: "" } });

      const dbIns = await ctx.std$Db.execute("INSERT INTO items (name, note) VALUES (?, ?)", [
        DbValue.Text("c"),
        DbValue.Null,
      ]);
      assert.equal(dbIns.rows_affected, 1n);
      assert.deepEqual(dbIns.last_insert_id, { tag: 1, _0: 3n });

      const dbNulls = await ctx.std$Db.query("SELECT name FROM items WHERE note IS NULL ORDER BY id", []);
      assert.equal(dbNulls.length, 2);
      assert.deepEqual(DbRow_str(dbNulls[1], "name"), { tag: 0, _0: "c" });

      // File persistence via Sqlite.open (worker_threads) and openSqlite.
      const dir = await mkdtemp(join(tmpdir(), "bls-sqlite-"));
      try {
        const file = join(dir, "test.db");
        await ctx.std$Sqlite.open(file);
        await ctx.std$Sqlite.exec("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT);");
        await ctx.std$Sqlite.execute("INSERT INTO kv (k, v) VALUES (?, ?)", [DbValue.Text("x"), DbValue.Text("1")]);
        // Db.transaction works on the newly opened file SQLite
        await ctx.std$Db.transaction(ctx, async (txCtx) => {
          await txCtx.std$Db.execute("INSERT INTO kv (k, v) VALUES (?, ?)", [DbValue.Text("y"), DbValue.Text("2")]);
        });
        await ctx.std$Sqlite.close();

        const direct = await openSqlite(file);
        try {
          const persisted = await direct.query("SELECT k, v FROM kv ORDER BY k", []);
          assert.equal(persisted.length, 2);
          assert.equal(persisted[0].v, "1");
          assert.equal(persisted[1].v, "2");
        } finally {
          await direct.close();
        }

        // Concurrent Sqlite.open() calls serialize cleanly without leaking worker pools
        const fileA = join(dir, "concurrent_a.db");
        const fileB = join(dir, "concurrent_b.db");
        await Promise.all([ctx.std$Sqlite.open(fileA), ctx.std$Sqlite.open(fileB)]);
        await ctx.std$Sqlite.exec("CREATE TABLE win (v TEXT);");
        await ctx.std$Sqlite.execute("INSERT INTO win VALUES (?)", [DbValue.Text("b")]);
        await ctx.std$Sqlite.close();

        const checkB = await openSqlite(fileB);
        try {
          const rowsB = await checkB.query("SELECT v FROM win", []);
          assert.equal(rowsB.length, 1);
          assert.equal(rowsB[0].v, "b");
        } finally {
          await checkB.close();
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    } finally {
      await ctx.std$Sqlite.close();
    }
  });

  it("hides only the node:sqlite ExperimentalWarning in openSqlite while keeping other warnings and user listeners", () => {
    const serverUrl = new URL("./server.js", import.meta.url).href;
    const script = `
      import assert from "node:assert/strict";
      import { openSqlite } from ${JSON.stringify(serverUrl)};
      const seen = [];
      process.on("warning", (w) => seen.push(w.name + ":" + w.message));
      const before = process.emitWarning;
      const db = await openSqlite(":memory:");
      assert.equal(process.emitWarning, before);
      await db.exec("CREATE TABLE t (x TEXT);");
      await db.execute("INSERT INTO t VALUES (?)", [null]);
      const rows = await db.query("SELECT x FROM t", []);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].x, null);
      db.close();
      process.emitWarning("other experimental", "ExperimentalWarning");
      process.emitWarning("custom deprecation", "DeprecationWarning");
      await new Promise((r) => setImmediate(r));
      console.log(JSON.stringify(seen));
    `;
    const isBun = typeof globalThis.Bun !== "undefined";
    const args = isBun ? ["-e", script] : ["--input-type=module", "-e", script];
    const res = spawnSync(process.execPath, args, { encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    assert.ok(!res.stderr.includes("SQLite is an experimental feature"), `unexpected sqlite warning in stderr: ${res.stderr}`);
    const seen = JSON.parse(res.stdout.trim());
    assert.ok(!seen.some((s) => s.includes("SQLite is an experimental feature")), `unexpected sqlite warning in listener: ${seen}`);
    if (!isBun) {
      assert.ok(seen.includes("ExperimentalWarning:other experimental"), `missing other ExperimentalWarning: ${seen}`);
      assert.ok(seen.includes("DeprecationWarning:custom deprecation"), `missing DeprecationWarning: ${seen}`);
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

    assert.deepEqual(Object.keys(ctx.std$Http), ["get", "post", "request", "send"]);
    assert.deepEqual(Object.getOwnPropertyNames(ctx.std$Http), ["get", "post", "request", "send"]);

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

describe("Http.request, Response headers, and per-service factories", () => {
  it("exports individual per-service factories and Response_header from runtime/index.js", () => {
    assert.equal(indexResponseHeader, Response_header);
    assert.equal(typeof stdClock().now_ms(), "number");
    const n = stdRandom().next_f64();
    assert.ok(n >= 0 && n < 1);
    assert.equal(stdUnsafeJs().eval("6 * 7"), "42");
    assert.equal(typeof stdDom().navigate, "function");
    assert.deepEqual(Object.keys(stdHttp()), ["get", "post", "request"]);
  });

  it("reads headers case-insensitively with Response_header and keeps first match", () => {
    const res = {
      status: 200,
      body: "",
      headers: [
        ["content-type", "application/json"],
        ["set-cookie", "a=1; Path=/"],
        ["set-cookie", "b=2; Path=/"],
      ],
      status_text: "OK",
    };
    assert.deepEqual(Response_header(res, "Content-Type"), { tag: 1, _0: "application/json" });
    assert.deepEqual(Response_header(res, "SET-COOKIE"), { tag: 1, _0: "a=1; Path=/" });
    assert.equal(Response_header(res, "x-missing"), None);
    assert.equal(Response_header({}, "x-missing"), None);
  });

  it("wraps invalid request header errors in Fail(HttpError.Network)", async () => {
    const http = stdHttp({
      fetch: async () => {
        throw new Error("should not reach fetch");
      },
    });
    await assert.rejects(
      () => http.request("GET", "https://example.test/", [["bad\nname", "val"]], ""),
      (err) => err instanceof Fail && err.value.tag === 0 && typeof err.value._0 === "string",
    );
  });

  it("omits empty body on GET/HEAD and aborts only GET/HEAD via abortSignal", async () => {
    const seen = [];
    const http = stdHttp({
      fetch: async (url, init) => {
        seen.push({ url, method: init.method, hasBody: "body" in init, body: init.body, aborted: init.signal.aborted });
        if (init.signal.aborted) throw new Error("aborted");
        return {
          status: 200,
          statusText: "OK",
          headers: new Headers([["X-Reply", "yes"]]),
          text: async () => "ok",
        };
      },
    });

    const ac = new AbortController();
    ac.abort();
    const scoped = http[abortSignal](ac.signal);

    await assert.rejects(
      () => scoped.request("get", "https://example.test/g", [], ""),
      (err) => err instanceof Fail && err.value.tag === 0 && err[aborted] === true,
    );
    await assert.rejects(
      () => scoped.request("HEAD", "https://example.test/h", [], ""),
      (err) => err instanceof Fail && err.value.tag === 0 && err[aborted] === true,
    );

    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const r = await scoped.request(method, `https://example.test/${method}`, [["x-test", "1"]], "payload");
      assert.equal(r.status, 200);
      assert.equal(r.status_text, "OK");
      assert.deepEqual(Response_header(r, "x-reply"), { tag: 1, _0: "yes" });
    }

    assert.equal(seen[0].method, "GET");
    assert.equal(seen[0].hasBody, false);
    assert.equal(seen[1].method, "HEAD");
    assert.equal(seen[1].hasBody, false);
    assert.equal(seen[2].method, "POST");
    assert.equal(seen[2].body, "payload");
    assert.equal(seen[2].aborted, false);
  });

  it("works against a real HTTP server with multiple Set-Cookie headers, HEAD, PUT, DELETE, and 204", async (t) => {
    const server = createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        if (req.url === "/cookies") {
          res.writeHead(200, "Fine", {
            "content-type": "text/plain",
            "x-seen-method": req.method,
            "x-seen-custom": req.headers["x-custom"] ?? "",
            "set-cookie": ["sid=abc; HttpOnly; Path=/", "pref=dark; Path=/"],
          });
          res.end(req.method === "HEAD" ? "" : `echo:${body}`);
          return;
        }
        if (req.url === "/empty") {
          res.writeHead(204, "No Content", { "x-done": "1" });
          res.end();
          return;
        }
        res.writeHead(404);
        res.end("missing");
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;
    const http = stdHttp();

    const r1 = await http.request("PUT", `${base}/cookies`, [["X-Custom", "one"], ["X-Custom", "two"]], "hello");
    assert.equal(r1.status, 200);
    assert.equal(r1.status_text, "Fine");
    assert.equal(r1.body, "echo:hello");
    assert.deepEqual(Response_header(r1, "x-seen-method"), { tag: 1, _0: "PUT" });
    assert.deepEqual(Response_header(r1, "x-seen-custom"), { tag: 1, _0: "one, two" });
    const cookies = r1.headers.filter(([k]) => k === "set-cookie").map(([, v]) => v);
    assert.deepEqual(cookies, ["sid=abc; HttpOnly; Path=/", "pref=dark; Path=/"]);

    const r2 = await http.request("HEAD", `${base}/cookies`, [], "");
    assert.equal(r2.status, 200);
    assert.equal(r2.body, "");
    assert.deepEqual(Response_header(r2, "x-seen-method"), { tag: 1, _0: "HEAD" });

    const r3 = await http.request("DELETE", `${base}/empty`, [], "");
    assert.equal(r3.status, 204);
    assert.equal(r3.body, "");
    assert.deepEqual(Response_header(r3, "X-Done"), { tag: 1, _0: "1" });
  });
});

describe("browser bundle tree-shaking", () => {
  it("drops stdHttp completely from a minified browser bundle that does not need Http", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bls-shake-"));
    try {
      const idx = resolve("runtime/index.js");
      await writeFile(
        join(dir, "no_http.js"),
        `import { stdClock } from ${JSON.stringify(idx)};\nglobalThis.__t = Object.freeze({ std$Clock: stdClock() }).std$Clock.now_ms();\n`,
      );
      await writeFile(
        join(dir, "with_http.js"),
        `import { stdHttp } from ${JSON.stringify(idx)};\nglobalThis.__h = Object.freeze({ std$Http: stdHttp() });\n`,
      );
      execFileSync("bun", ["build", join(dir, "no_http.js"), "--outdir", join(dir, "out"), "--minify", "--target=browser"], { stdio: "pipe" });
      execFileSync("bun", ["build", join(dir, "with_http.js"), "--outdir", join(dir, "out"), "--minify", "--target=browser"], { stdio: "pipe" });
      const noHttp = await readFile(join(dir, "out/no_http.js"), "utf8");
      const withHttp = await readFile(join(dir, "out/with_http.js"), "utf8");
      assert.equal(noHttp.includes("getSetCookie"), false);
      assert.equal(noHttp.includes("AbortSignal"), false);
      assert.equal(withHttp.includes("getSetCookie"), true);
      assert.equal(withHttp.includes("AbortSignal"), true);
      assert.ok(noHttp.length < withHttp.length);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("drops unused runtime initializers and unused wasm codecs from minified browser bundles", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bls-shake-rt-"));
    try {
      const idx = resolve("runtime/index.js");
      const wasmMod = resolve("runtime/wasm.js");
      const wasmGcMod = resolve("runtime/wasm_gc.js");
      await writeFile(
        join(dir, "min_view.js"),
        `import { template, mount } from ${JSON.stringify(idx)};\nconst t = template("<p>hi</p>");\nglobalThis.__m = mount(document.body, () => t());\n`,
      );
      await writeFile(
        join(dir, "min_wasm.js"),
        `import { i32, load, wrap } from ${JSON.stringify(wasmMod)};\nimport { supported, load as gcLoad } from ${JSON.stringify(wasmGcMod)};\nglobalThis.__w = async (u) => { const io = supported() ? await gcLoad(u) : await load(u); return wrap(io, "add", [i32, i32], i32); };\n`,
      );
      execFileSync("bun", ["build", join(dir, "min_view.js"), "--outdir", join(dir, "out"), "--minify", "--target=browser"], { stdio: "pipe" });
      execFileSync("bun", ["build", join(dir, "min_wasm.js"), "--outdir", join(dir, "out"), "--minify", "--target=browser"], { stdio: "pipe" });
      const minView = await readFile(join(dir, "out/min_view.js"), "utf8");
      const minWasm = await readFile(join(dir, "out/min_wasm.js"), "utf8");
      assert.equal(minView.includes("bls.abortSignal"), false);
      assert.equal(minView.includes("bls.aborted"), false);
      assert.equal(minView.includes("Buffer"), false);
      assert.equal(minView.includes("TextEncoder"), false);
      assert.equal(minWasm.includes("BigInt.asIntN"), false);
      assert.equal(minWasm.includes("F64Array"), false);
      assert.equal(minWasm.includes("BsMap"), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
