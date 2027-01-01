import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { promisify } from "node:util";

import { Fail, None } from "./core.js";
import { Headers_from_native, Request_bytes, Response_text } from "./http.js";
import { abortSignal } from "./services.js";
import { Url_format } from "./stdlib.js";
import { createFetchHandler, serveNode, serveStatic } from "./server_http.js";
import { Sse_stream, formatSseEvent } from "./realtime.js";

const gzip = promisify(zlib.gzip);

function makeJsonResponse(status, data, extraHeaders = []) {
  const h = new Headers([["content-type", "application/json; charset=utf-8"], ...extraHeaders]);
  const bsHeaders = Headers_from_native(h);
  let res = Response_text(status, JSON.stringify(data), bsHeaders);
  if (!res || typeof res.status !== "number") {
    res = Response_text(JSON.stringify(data), status, bsHeaders);
  }
  res.headers = bsHeaders;
  return res;
}

describe("runtime/server_http + runtime/realtime", () => {
  it("runs setup lazily once, serves fetch requests, and runs shutdown(state) on close()", async () => {
    let setupCalls = 0;
    let shutdownState = null;

    const srv = await serveNode({
      port: 0,
      hostname: "127.0.0.1",
      signals: false,
      async setup() {
        setupCalls += 1;
        return { counter: 42, db: "connected" };
      },
      async fetch(req, ctx) {
        return makeJsonResponse(200, {
          url: Url_format(req.url),
          pathname: req.url.pathname,
          counter: ctx.state.counter,
          db: ctx.state.db,
        });
      },
      async shutdown(state) {
        shutdownState = state;
      },
    });

    try {
      assert.equal(setupCalls, 0, "setup should be lazy before first request");

      const r1 = await fetch(`http://127.0.0.1:${srv.port}/first`);
      assert.equal(r1.status, 200);
      const b1 = await r1.json();
      assert.equal(b1.counter, 42);
      assert.equal(b1.db, "connected");

      const r2 = await fetch(`http://127.0.0.1:${srv.port}/second`);
      assert.equal(r2.status, 200);
      assert.equal(setupCalls, 1, "setup should execute only once across requests");
    } finally {
      await srv.close();
    }

    assert.deepEqual(shutdownState, { counter: 42, db: "connected" });
  });

  it("enforces trustProxy ('none' vs 'loopback') and rightmost X-Forwarded-For with Option<str> client_ip", async () => {
    const srvNone = await serveNode({
      port: 0,
      hostname: "127.0.0.1",
      signals: false,
      trustProxy: "none",
      async fetch(req) {
        return makeJsonResponse(200, {
          url: Url_format(req.url),
          client_ip: req.client_ip,
        });
      },
    });

    const srvLoopback = await serveNode({
      port: 0,
      hostname: "127.0.0.1",
      signals: false,
      trustProxy: "loopback",
      async fetch(req) {
        return makeJsonResponse(200, {
          url: Url_format(req.url),
          client_ip: req.client_ip,
        });
      },
    });

    const srvTwoHops = await serveNode({
      port: 0,
      hostname: "127.0.0.1",
      signals: false,
      trustProxy: "loopback",
      trustedHops: 2,
      async fetch(req) {
        return makeJsonResponse(200, {
          client_ip: req.client_ip,
        });
      },
    });

    try {
      const proxyHeaders = {
        "x-forwarded-proto": "https",
        "x-forwarded-host": "api.bloodscript.dev",
        "x-forwarded-for": "198.51.100.99, 203.0.113.42, 10.0.0.1",
      };

      const resNone = await fetch(`http://127.0.0.1:${srvNone.port}/whoami?a=1`, {
        headers: proxyHeaders,
      });
      const bodyNone = await resNone.json();
      assert.ok(bodyNone.url.startsWith(`http://127.0.0.1:${srvNone.port}/whoami?a=1`));
      assert.equal(bodyNone.client_ip.tag, 1);
      assert.notEqual(bodyNone.client_ip._0, "198.51.100.99");
      assert.notEqual(bodyNone.client_ip._0, "203.0.113.42");

      // Default trustedHops=1 picks rightmost hop ("10.0.0.1"), ignoring spoofed left hops
      const resLoop = await fetch(`http://127.0.0.1:${srvLoopback.port}/whoami?a=1`, {
        headers: proxyHeaders,
      });
      const bodyLoop = await resLoop.json();
      assert.equal(bodyLoop.url, "https://api.bloodscript.dev/whoami?a=1");
      assert.deepEqual(bodyLoop.client_ip, { tag: 1, _0: "10.0.0.1" });

      // trustedHops=2 picks 2nd hop from right ("203.0.113.42")
      const resTwo = await fetch(`http://127.0.0.1:${srvTwoHops.port}/whoami`, {
        headers: proxyHeaders,
      });
      const bodyTwo = await resTwo.json();
      assert.deepEqual(bodyTwo.client_ip, { tag: 1, _0: "203.0.113.42" });
    } finally {
      await Promise.all([srvNone.close(), srvLoopback.close(), srvTwoHops.close()]);
    }
  });

  it("rejects malformed Host headers with 400 Bad Request in serveNode", async () => {
    const srv = await serveNode({
      port: 0,
      hostname: "127.0.0.1",
      signals: false,
      async fetch() {
        return makeJsonResponse(200, { ok: true });
      },
    });

    try {
      const rawResponse = await new Promise((resolve, reject) => {
        const sock = net.connect(srv.port, "127.0.0.1", () => {
          sock.write("GET /secret HTTP/1.1\r\nHost: example.com/admin?\r\nConnection: close\r\n\r\n");
        });
        let data = "";
        sock.on("data", (chunk) => { data += chunk.toString("utf8"); });
        sock.on("end", () => resolve(data));
        sock.on("error", reject);
      });
      assert.ok(rawResponse.startsWith("HTTP/1.1 400 "), `expected 400, got: ${rawResponse.slice(0, 60)}`);
    } finally {
      await srv.close();
    }
  });

  it("preserves multiple Set-Cookie headers in both createFetchHandler and serveNode", async () => {
    const cookies = [
      "bs_session=tok123; Path=/; HttpOnly; SameSite=Lax",
      "bs_theme=dark; Path=/",
    ];

    const handlerFn = async () =>
      makeJsonResponse(
        200,
        { ok: true },
        cookies.map((c) => ["set-cookie", c])
      );

    // 1. Universal WinterCG createFetchHandler
    const fetchHandler = createFetchHandler({ fetch: handlerFn });
    const webRes = await fetchHandler(new Request("http://example.test/login"));
    assert.deepEqual(webRes.headers.getSetCookie(), cookies);

    // 2. Node HTTP adapter
    const srv = await serveNode({
      port: 0,
      hostname: "127.0.0.1",
      signals: false,
      fetch: handlerFn,
    });
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/login`);
      assert.equal(res.status, 200);
      assert.deepEqual(res.headers.getSetCookie(), cookies);
    } finally {
      await srv.close();
    }
  });

  it("enforces maxBodyBytes and BodyError.TooLarge with 413 Payload Too Large", async () => {
    const srv = await serveNode({
      port: 0,
      hostname: "127.0.0.1",
      signals: false,
      maxBodyBytes: 64,
      async fetch(req) {
        assert.equal(req.body.tag, 3);
        // Handler enforcing a tighter 10-byte limit via Request_bytes
        await Request_bytes(req, 10);
        return makeJsonResponse(200, { ok: true });
      },
    });

    try {
      // Exceeds server maxBodyBytes (64)
      const res1 = await fetch(`http://127.0.0.1:${srv.port}/upload`, {
        method: "POST",
        body: "x".repeat(80),
      });
      assert.equal(res1.status, 413);

      // Exceeds handler Request_bytes(req, 10) -> Fail(BodyError.TooLarge(10n)) -> 413
      const res2 = await fetch(`http://127.0.0.1:${srv.port}/upload`, {
        method: "POST",
        body: "0123456789abcdef",
      });
      assert.equal(res2.status, 413);

      // Also verify createFetchHandler maps BodyError.TooLarge to 413
      const fh = createFetchHandler({
        fetch: async (req) => {
          await Request_bytes(req, 10);
          return makeJsonResponse(200, { ok: true });
        },
      });
      const webRes = await fh(new Request("http://example.test/upload", { method: "POST", body: "0123456789abcdef" }));
      assert.equal(webRes.status, 413);
    } finally {
      await srv.close();
    }
  });

  it("delivers Sse_stream events and triggers AbortSignal cleanly on client disconnect", async () => {
    let abortedResolve;
    const serverAborted = new Promise((resolve) => {
      abortedResolve = resolve;
    });

    const srv = await serveNode({
      port: 0,
      hostname: "127.0.0.1",
      signals: false,
      async fetch(_req, ctx) {
        return Sse_stream(
          ctx,
          async ({ send, signal }) => {
            signal.addEventListener("abort", () => abortedResolve(true), { once: true });
            send({ id: "1", event: "greeting", data: { msg: "hello" }, retry: 2000 });
            send({ id: "2", event: "update", data: "line1\nline2" });
            // Stay open until client disconnects
            await new Promise((resolve) => {
              if (signal.aborted) return resolve();
              signal.addEventListener("abort", resolve, { once: true });
            });
          },
          { heartbeatMs: 60_000 }
        );
      },
    });

    try {
      const ac = new AbortController();
      const res = await fetch(`http://127.0.0.1:${srv.port}/events`, { signal: ac.signal });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), "text/event-stream; charset=utf-8");
      assert.equal(res.headers.get("cache-control"), "no-cache");
      assert.equal(res.headers.get("x-accel-buffering"), "no");

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let received = "";

      while (!received.includes("data: line2")) {
        const { value, done } = await reader.read();
        if (done) break;
        received += decoder.decode(value, { stream: true });
      }

      assert.ok(received.includes("id: 1\n"));
      assert.ok(received.includes("event: greeting\n"));
      assert.ok(received.includes('data: {"msg":"hello"}\n'));
      assert.ok(received.includes("retry: 2000\n"));
      assert.ok(received.includes("data: line1\ndata: line2\n"));

      // Disconnect client and verify server-side AbortSignal fires
      ac.abort();
      await reader.cancel().catch(() => {});

      const wasAborted = await Promise.race([
        serverAborted,
        new Promise((resolve) => setTimeout(() => resolve(false), 2000)),
      ]);
      assert.equal(wasAborted, true, "server SSE signal should abort on client disconnect");
    } finally {
      await srv.close();
    }

    // Also verify formatSseEvent strips NUL/CR/LF from id: and Sse_stream honors ctx[abortSignal]
    assert.equal(formatSseEvent({ id: "a\0b\r\nc", data: "ok" }), "id: abc\ndata: ok\n\n");
    const symAc = new AbortController();
    let symHandlerAborted = false;
    const sseRes2 = Sse_stream({ [abortSignal]: symAc.signal }, async ({ signal }) => {
      await new Promise((resolve) => {
        if (signal.aborted) { symHandlerAborted = true; return resolve(); }
        signal.addEventListener("abort", () => { symHandlerAborted = true; resolve(); }, { once: true });
      });
    }, { heartbeatMs: 60_000 });
    const r2 = sseRes2.body._0.getReader();
    symAc.abort();
    await r2.read();
    assert.equal(symHandlerAborted, true);
  });

  it("serves static files with ETag 304, Range 206, immutable cache, gzip/q=0, index.html MIME, and blocks traversal/symlinks", async () => {
    const tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), "bs-static-"));
    const rootDir = path.join(tmpBase, "public");
    await fsp.mkdir(path.join(rootDir, "sub"), { recursive: true });
    await fsp.writeFile(path.join(tmpBase, "secret.txt"), "TOP_SECRET");
    await fsp.writeFile(path.join(rootDir, "hello.txt"), "Hello, BloodScript!");
    await fsp.writeFile(path.join(rootDir, "sub", "index.html"), "<h1>Sub Index</h1>");
    await fsp.writeFile(path.join(rootDir, "app.deadbeef01.js"), "console.log('fast');");
    await fsp.writeFile(path.join(rootDir, "app.deadbeef01.js.gz"), await gzip("console.log('fast');"));
    await fsp.writeFile(path.join(rootDir, "page.12345678.html"), "<h1>not immutable</h1>");
    await fsp.writeFile(path.join(rootDir, "app.decaffed.js"), "console.log('word');");
    await fsp.writeFile(path.join(rootDir, ".env"), "SECRET=1");
    await fsp.mkdir(path.join(rootDir, ".git"), { recursive: true });
    await fsp.writeFile(path.join(rootDir, ".git", "config"), "[core]");
    await fsp.symlink(path.join(tmpBase, "secret.txt"), path.join(rootDir, "escape-link.txt"));
    await fsp.writeFile(path.join(rootDir, "precomp.txt"), "plain");
    await fsp.symlink(path.join(tmpBase, "secret.txt"), path.join(rootDir, "precomp.txt.gz"));

    after(async () => {
      await fsp.rm(tmpBase, { recursive: true, force: true });
    });

    const srv = await serveNode({
      port: 0,
      hostname: "127.0.0.1",
      signals: false,
      async fetch(req) {
        return serveStatic(req, { rootDir });
      },
    });

    try {
      // 1. Standard GET + ETag + Vary: Accept-Encoding (even when uncompressed and precompressed=true)
      const res1 = await fetch(`http://127.0.0.1:${srv.port}/hello.txt`);
      assert.equal(res1.status, 200);
      assert.equal(res1.headers.get("content-type"), "text/plain; charset=utf-8");
      assert.equal(res1.headers.get("accept-ranges"), "bytes");
      assert.equal(res1.headers.get("vary"), "Accept-Encoding");
      const etag = res1.headers.get("etag");
      assert.ok(etag, "ETag header should be present");
      assert.equal(await res1.text(), "Hello, BloodScript!");

      // 2. If-None-Match -> 304 Not Modified
      const res304 = await fetch(`http://127.0.0.1:${srv.port}/hello.txt`, {
        headers: { "if-none-match": etag },
      });
      assert.equal(res304.status, 304);
      assert.equal(await res304.text(), "");

      // 3. Range -> 206 Partial Content
      const res206 = await fetch(`http://127.0.0.1:${srv.port}/hello.txt`, {
        headers: { range: "bytes=0-4" },
      });
      assert.equal(res206.status, 206);
      assert.equal(res206.headers.get("content-range"), "bytes 0-4/19");
      assert.equal(await res206.text(), "Hello");

      // 4. Fingerprinted immutable cache + precompressed gzip
      const resImm = await fetch(`http://127.0.0.1:${srv.port}/app.deadbeef01.js`, {
        headers: { "accept-encoding": "gzip" },
      });
      assert.equal(resImm.status, 200);
      assert.equal(resImm.headers.get("cache-control"), "public, max-age=31536000, immutable");
      assert.equal(await resImm.text(), "console.log('fast');");

      // 4a. .html files and letter-only words are NOT marked immutable
      const resHtmlHash = await fetch(`http://127.0.0.1:${srv.port}/page.12345678.html`);
      assert.equal(resHtmlHash.status, 200);
      assert.equal(resHtmlHash.headers.get("cache-control"), "public, max-age=0, must-revalidate");
      const resWordHash = await fetch(`http://127.0.0.1:${srv.port}/app.decaffed.js`);
      assert.equal(resWordHash.status, 200);
      assert.equal(resWordHash.headers.get("cache-control"), "public, max-age=0, must-revalidate");

      // 4b. Accept-Encoding: gzip;q=0 must NOT serve precompressed .gz, still emits Vary: Accept-Encoding
      const resQ0 = await serveStatic(
        {
          method: "GET",
          url: "http://127.0.0.1/app.deadbeef01.js",
          headers: Headers_from_native(new Headers({ "accept-encoding": "gzip;q=0, br;q=0" })),
        },
        { rootDir },
      );
      assert.equal(resQ0.status, 200);
      assert.deepEqual(resQ0.headers.get("content-encoding"), None);
      assert.deepEqual(resQ0.headers.get("vary"), { tag: 1, _0: "Accept-Encoding" });

      // 4d. Dot-segments (/.env, /.git/config, /%2eenv) are rejected with 403
      assert.equal((await fetch(`http://127.0.0.1:${srv.port}/.env`)).status, 403);
      assert.equal((await fetch(`http://127.0.0.1:${srv.port}/.git/config`)).status, 403);
      assert.equal((await fetch(`http://127.0.0.1:${srv.port}/%2eenv`)).status, 403);

      // 4c. Directory index.html MIME type is text/html (not application/octet-stream)
      const resDir = await fetch(`http://127.0.0.1:${srv.port}/sub`);
      assert.equal(resDir.status, 200);
      assert.equal(resDir.headers.get("content-type"), "text/html; charset=utf-8");
      assert.equal(await resDir.text(), "<h1>Sub Index</h1>");

      // 5. Encoded traversal blocked via HTTP
      const resTravHttp = await fetch(`http://127.0.0.1:${srv.port}/..%2Fsecret.txt`);
      assert.equal(resTravHttp.status, 403);

      // 6. Direct unnormalized ../ traversal blocked in serveStatic
      const resTravDirect = await serveStatic(
        {
          method: "GET",
          url: "http://127.0.0.1/../../secret.txt",
          headers: Headers_from_native(new Headers()),
        },
        { rootDir }
      );
      assert.equal(resTravDirect.status, 403);

      // 7. Symlink escape (both direct file and .gz variant) blocked with 403
      const resSym = await fetch(`http://127.0.0.1:${srv.port}/escape-link.txt`);
      assert.equal(resSym.status, 403);
      const resSymGz = await serveStatic(
        {
          method: "GET",
          url: "http://127.0.0.1/precomp.txt",
          headers: Headers_from_native(new Headers({ "accept-encoding": "gzip" })),
        },
        { rootDir },
      );
      assert.equal(resSymGz.status, 403);
    } finally {
      await srv.close();
    }
  });

  it("gracefully drains in-flight requests without premature abort, drains waitUntil, and aborts active SSE on close()", async () => {
    let slowStartedResolve;
    const slowStarted = new Promise((r) => (slowStartedResolve = r));
    let sseStartedResolve;
    const sseStarted = new Promise((r) => (sseStartedResolve = r));

    let sseAborted = false;
    let slowSignalAbortedDuringDrain = false;
    let backgroundDone = false;
    let shutdownRanAfterDrain = false;

    const srv = await serveNode({
      port: 0,
      hostname: "127.0.0.1",
      signals: false,
      drainTimeoutMs: 5000,
      async setup() {
        return { ready: true };
      },
      async fetch(req, ctx) {
        if (req.url.pathname === "/slow") {
          slowStartedResolve();
          ctx.waitUntil(
            new Promise((resolve) =>
              setTimeout(() => {
                backgroundDone = true;
                resolve();
              }, 80)
            )
          );
          await new Promise((resolve) => setTimeout(resolve, 60));
          slowSignalAbortedDuringDrain = ctx.signal.aborted;
          return makeJsonResponse(200, { drained: true });
        }
        if (req.url.pathname === "/sse") {
          return Sse_stream(ctx, async ({ send, signal }) => {
            send({ event: "open", data: "ok" });
            sseStartedResolve();
            await new Promise((resolve) => {
              if (signal.aborted) return resolve();
              signal.addEventListener(
                "abort",
                () => {
                  sseAborted = true;
                  resolve();
                },
                { once: true }
              );
            });
          });
        }
        return makeJsonResponse(404, { error: "not found" });
      },
      async shutdown() {
        shutdownRanAfterDrain = backgroundDone && sseAborted;
      },
    });

    // Launch slow request + SSE stream concurrently
    const slowPromise = fetch(`http://127.0.0.1:${srv.port}/slow`);
    const sseRes = await fetch(`http://127.0.0.1:${srv.port}/sse`);
    const sseReader = sseRes.body.getReader();
    await sseReader.read(); // ensure stream is open

    await Promise.all([slowStarted, sseStarted]);

    // Trigger graceful close while slow request, waitUntil task, and SSE are active
    await srv.close();

    const slowRes = await slowPromise;
    assert.equal(slowRes.status, 200);
    assert.deepEqual(await slowRes.json(), { drained: true });
    assert.equal(slowSignalAbortedDuringDrain, false, "in-flight normal request signal must NOT be prematurely aborted during drain");
    assert.equal(sseAborted, true, "active SSE stream should be aborted on close()");
    assert.equal(backgroundDone, true, "waitUntil background task should finish before close() resolves");
    assert.equal(shutdownRanAfterDrain, true, "shutdown() should run after draining completes");
    await sseReader.cancel().catch(() => {});
  });

  it("honors alwaysShutdown option when 0 requests were handled", async () => {
    // 1. alwaysShutdown: false (default) with setup skips shutdown when 0 requests handled
    let setupCalls1 = 0;
    let shutdownCalls1 = 0;
    const srvDefault = await serveNode({
      port: 0,
      hostname: "127.0.0.1",
      signals: false,
      async setup() {
        setupCalls1 += 1;
        return { ready: true };
      },
      async fetch() {
        return makeJsonResponse(200, { ok: true });
      },
      async shutdown() {
        shutdownCalls1 += 1;
      },
    });
    await srvDefault.close();
    assert.equal(setupCalls1, 0);
    assert.equal(shutdownCalls1, 0);

    // 2. alwaysShutdown: true with setup runs shutdown(undefined) even with 0 requests without running setup
    let setupCalls2 = 0;
    let shutdownCalls2 = 0;
    let shutdownArg2 = "sentinel";
    const srvAlways = await serveNode({
      port: 0,
      hostname: "127.0.0.1",
      signals: false,
      alwaysShutdown: true,
      async setup() {
        setupCalls2 += 1;
        return { ready: true };
      },
      async fetch() {
        return makeJsonResponse(200, { ok: true });
      },
      async shutdown(state) {
        shutdownCalls2 += 1;
        shutdownArg2 = state;
      },
    });
    await srvAlways.close();
    assert.equal(setupCalls2, 0);
    assert.equal(shutdownCalls2, 1);
    assert.equal(shutdownArg2, undefined);

    // 3. createFetchHandler: alwaysShutdown: true vs false, and no-setup shutdown
    let fhShutdownDefault = 0;
    const fhDefault = createFetchHandler({
      async setup() { return { ok: true }; },
      async fetch() { return makeJsonResponse(200, { ok: true }); },
      async shutdown() { fhShutdownDefault += 1; },
    });
    await fhDefault.shutdown();
    assert.equal(fhShutdownDefault, 0);

    let fhShutdownAlways = 0;
    let fhShutdownArg = "sentinel";
    const fhAlways = createFetchHandler({
      alwaysShutdown: true,
      async setup() { return { ok: true }; },
      async fetch() { return makeJsonResponse(200, { ok: true }); },
      async shutdown(state) {
        fhShutdownAlways += 1;
        fhShutdownArg = state;
      },
    });
    await fhAlways.shutdown();
    assert.equal(fhShutdownAlways, 1);
    assert.equal(fhShutdownArg, undefined);

    let fhShutdownNoSetup = 0;
    const fhNoSetup = createFetchHandler({
      async fetch() { return makeJsonResponse(200, { ok: true }); },
      async shutdown() { fhShutdownNoSetup += 1; },
    });
    await fhNoSetup.shutdown();
    assert.equal(fhShutdownNoSetup, 1);
  });

  it("handles native non-2xx Response, user Fail({tag:0,_0:bigint}), rightmost X-Forwarded-Host/Proto, throwing onError, and serveNode timeouts", async () => {
    // 1. Native non-2xx Web Response is NOT misclassified as Fail (isFail)
    const fhNative = createFetchHandler({
      fetch: async () => new Response("Not Found Here", { status: 404 }),
    });
    const r404 = await fhNative(new Request("http://example.test/missing"));
    assert.equal(r404.status, 404);
    assert.equal(await r404.text(), "Not Found Here");

    // 2. Arbitrary user Fail({ tag: 0, _0: bigint }) is NOT misclassified as 413 Payload Too Large
    let sawUserErr = null;
    const fhUserErr = createFetchHandler({
      fetch: async () => {
        throw new Fail({ tag: 0, _0: 42n });
      },
      onError: (err) => {
        sawUserErr = err;
        return Response_text(404, "user not found");
      },
    });
    const rUserErr = await fhUserErr(new Request("http://example.test/item/42"));
    assert.equal(rUserErr.status, 404);
    assert.ok(sawUserErr instanceof Fail && sawUserErr.value._0 === 42n);

    // 3. createFetchHandler catches throwing onError and returns plain 500
    const fhThrowingOnError = createFetchHandler({
      fetch: async () => {
        throw new Error("boom");
      },
      onError: async () => {
        throw new Error("onError exploded");
      },
    });
    const r500 = await fhThrowingOnError(new Request("http://example.test/boom"));
    assert.equal(r500.status, 500);
    assert.equal(await r500.text(), "Internal Server Error");

    // 4. applyProxyHeaders selects rightmost X-Forwarded-Host and X-Forwarded-Proto by trustedHops
    const fhProxy1 = createFetchHandler({
      trustProxy: "all",
      trustedHops: 1,
      fetch: async (req) => makeJsonResponse(200, { url: Url_format(req.url) }),
    });
    const fhProxy2 = createFetchHandler({
      trustProxy: "all",
      trustedHops: 2,
      fetch: async (req) => makeJsonResponse(200, { url: Url_format(req.url) }),
    });
    const spoofedHeaders = {
      "x-forwarded-proto": "http, https, http",
      "x-forwarded-host": "evil.example, edge.bloodscript.dev, internal.proxy",
    };
    const p1 = await (await fhProxy1(new Request("http://127.0.0.1/check", { headers: spoofedHeaders }))).json();
    assert.equal(p1.url, "http://internal.proxy/check");
    const p2 = await (await fhProxy2(new Request("http://127.0.0.1/check", { headers: spoofedHeaders }))).json();
    assert.equal(p2.url, "https://edge.bloodscript.dev/check");

    // 5. serveNode sets default headersTimeout & requestTimeout, respects custom values, and passes native 404 Response
    const srvDefault = await serveNode({
      port: 0,
      hostname: "127.0.0.1",
      signals: false,
      fetch: async () => new Response("custom 404", { status: 404 }),
    });
    const srvCustom = await serveNode({
      port: 0,
      hostname: "127.0.0.1",
      signals: false,
      headersTimeout: 15_000,
      requestTimeout: 45_000,
      fetch: async () => Response_text(200, "ok"),
    });
    try {
      assert.equal(srvDefault.server.headersTimeout, 60_000);
      assert.equal(srvDefault.server.requestTimeout, 300_000);
      assert.equal(srvCustom.server.headersTimeout, 15_000);
      assert.equal(srvCustom.server.requestTimeout, 45_000);

      const node404 = await fetch(`http://127.0.0.1:${srvDefault.port}/missing`);
      assert.equal(node404.status, 404);
      assert.equal(await node404.text(), "custom 404");
    } finally {
      await Promise.all([srvDefault.close(), srvCustom.close()]);
    }
  });
});
