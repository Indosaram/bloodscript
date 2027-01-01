// Integration tests for runtime/http_server.js. Run with both `node` and `bun`:
//   node --test runtime/http_server.test.js
//   bun test runtime/http_server.test.js
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { connect as netConnect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { BsMap, Map_get } from "./collections.js";
import { Fail, keyPrim } from "./core.js";
import {
  BsHeaders,
  Cookie_parse_header,
  Headers_get,
  Method_to_str,
  Request_bytes,
  Request_form,
  Request_json,
  Request_multipart,
  Request_text,
  Response_append_header,
  Response_bytes,
  Response_empty,
  Response_stream,
  Response_text,
  Response_with_cookie,
  Response_with_header,
} from "./http.js";
import { checkCsrf, createServerService } from "./http_server.js";

const mapGet = (m, k) => {
  const r = Map_get(keyPrim, m, k);
  return r.tag === 1 ? r._0 : null;
};

const optVal = (o) => (o && o.tag === 1 ? o._0 : null);

function rawHttp({ port, method = "GET", path = "/", headers = {}, body = null, chunked = false }) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        resolve({
          status: res.statusCode,
          headers: res.headers,
          rawHeaders: res.rawHeaders,
          body: buf.toString("utf8"),
          buffer: buf,
        });
      });
    });
    req.on("error", reject);
    if (chunked && body) {
      req.setHeader("transfer-encoding", "chunked");
      for (let i = 0; i < body.length; i += 256) req.write(body.slice(i, i + 256));
      req.end();
    } else if (body !== null) {
      req.end(body);
    } else {
      req.end();
    }
  });
}

function decodeRawBody(raw) {
  const split = raw.indexOf("\r\n\r\n");
  const head = raw.slice(0, split);
  const body = raw.slice(split + 4);
  if (!/transfer-encoding:\s*chunked/i.test(head)) return body;
  let out = "";
  let i = 0;
  while (i < body.length) {
    const nl = body.indexOf("\r\n", i);
    if (nl === -1) break;
    const len = parseInt(body.slice(i, nl), 16);
    if (!len) break;
    out += body.slice(nl + 2, nl + 2 + len);
    i = nl + 2 + len + 2;
  }
  return out;
}

function sendRawSocket(port, payload, waitMs = 150) {
  return new Promise((resolve, reject) => {
    const sock = netConnect({ host: "127.0.0.1", port });
    const chunks = [];
    sock.on("data", (c) => chunks.push(c));
    sock.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    sock.on("error", reject);
    sock.write(payload);
    if (waitMs > 0) setTimeout(() => { sock.end(); }, waitMs);
  });
}

async function startFixtureServer({ maxBodyBytes = 1024, requestTimeoutMs = 30000, ssrStream = null } = {}) {
  const workDir = await mkdtemp(join(tmpdir(), "bls-http-server-"));
  const buildDir = join(workDir, "out");
  const publicDir = join(buildDir, "public");
  await mkdir(join(publicDir, "api"), { recursive: true });
  await writeFile(join(workDir, "secret.txt"), "TOP_SECRET");
  await writeFile(join(publicDir, "style.css"), "body { color: #111; }\n");
  await writeFile(join(publicDir, "app.js"), "SHADOW_BAD");
  await writeFile(join(publicDir, "api", "shadow"), "SHADOW_API_BAD");
  await writeFile(join(publicDir, ".env"), "SECRET_KEY=123");
  await symlink(join(workDir, "secret.txt"), join(publicDir, "escape.txt"));
  await writeFile(join(buildDir, "app.js"), "REAL_APP_JS");
  await writeFile(join(buildDir, "app.wasm"), new Uint8Array([0x00, 0x61, 0x73, 0x6d]));
  await writeFile(join(buildDir, "app.server.js"), "export const secret = true;");
  await writeFile(join(buildDir, "main.js"), "export const main = true;");

  let handlerCalls = 0;
  let lastMethod = null;
  let streamCancelled = false;
  let streamChunksProduced = 0;

  const defaultSsrStream = (_props, { services, nonce, script }) => new ReadableStream({
    async start(controller) {
      const enc = new TextEncoder();
      controller.enqueue(enc.encode(`<main data-script="${script}">`));
      const me = await services.fetch("/api/me");
      const who = me.status === 200 ? await me.text() : "anon";
      controller.enqueue(enc.encode(`<p id="who">${who}</p><script nonce="${nonce}">boot()</script></main>`));
      controller.close();
    },
    cancel() {
      streamCancelled = true;
    },
  });

  const ac = new AbortController();
  let info = null;
  let done = null;
  const ready = new Promise((r) => {
    const srv = createServerService({
      buildDir: pathToFileURL(buildDir + "/"),
      ssrStream: ssrStream ?? defaultSsrStream,
      signal: ac.signal,
      quiet: true,
      onListening: (i) => { info = i; r(i); },
    });

    const handler = async (_ctx, req) => {
      handlerCalls++;
      // Verify typed BloodScript Request Prelude ABI
      assert.equal(typeof req.method?.tag, "number");
      assert.equal(typeof req.url?.pathname, "string");
      assert.ok(req.url.query instanceof BsMap);
      assert.ok(req.headers instanceof BsHeaders);
      assert.equal(typeof req.body?.tag, "number");
      assert.ok(req.client_ip && (req.client_ip.tag === 0 || req.client_ip.tag === 1));

      const method = Method_to_str(req.method);
      const pathname = req.url.pathname;
      const cookies = Cookie_parse_header(optVal(Headers_get(req.headers, "cookie")) ?? "");
      lastMethod = method;

      if (pathname === "/api/me") {
        const sid = mapGet(cookies, "sid");
        if (!sid) return Response_text(401, "Not signed in.");
        return Response_with_header(
          Response_text(200, JSON.stringify({ user: sid })),
          "content-type",
          "application/json; charset=utf-8",
        );
      }
      if (pathname === "/api/login" && method === "POST") {
        // Typed HttpResponse with multi-value Set-Cookie via Response_with_cookie
        let res = Response_with_header(
          Response_text(200, JSON.stringify({ ok: true })),
          "content-type",
          "application/json; charset=utf-8",
        );
        res = Response_with_cookie(res, "sid=alice; HttpOnly; SameSite=Lax; Path=/");
        res = Response_with_cookie(res, "theme=dark; SameSite=Lax; Path=/");
        return res;
      }
      if (pathname === "/api/logout" && method === "POST") {
        return Response_append_header(
          Response_empty(204),
          "set-cookie",
          "sid=; Max-Age=0; HttpOnly; SameSite=Lax; Path=/",
        );
      }
      if (pathname === "/api/echo") {
        let bodyText;
        try {
          bodyText = await Request_text(req);
        } catch (err) {
          if (err instanceof Fail && err.value?.tag === 1) {
            return Response_text(400, "Invalid UTF-8");
          }
          throw err;
        }
        return Response_with_header(
          Response_text(200, JSON.stringify({
            method,
            path: pathname,
            q: mapGet(req.url.query, "q"),
            state: mapGet(req.url.query, "state"),
            custom: optVal(Headers_get(req.headers, "x-custom")),
            sid: mapGet(cookies, "sid"),
            theme: mapGet(cookies, "theme"),
            badpct: mapGet(cookies, "bad"),
            client_ip: optVal(req.client_ip),
            body: bodyText,
          })),
          "content-type",
          "application/json; charset=utf-8",
        );
      }
      if (pathname === "/api/bytes" && method === "POST") {
        const bytes = await Request_bytes(req);
        return Response_bytes(200, "application/octet-stream", bytes);
      }
      if (pathname === "/api/json" && method === "POST") {
        const dAny = { json_read: (raw) => ({ tag: 0, _0: raw }) };
        const data = await Request_json(dAny, req);
        return Response_with_header(
          Response_text(200, JSON.stringify({ got: data })),
          "content-type",
          "application/json; charset=utf-8",
        );
      }
      if (pathname === "/api/form" && method === "POST") {
        const form = await Request_form(req);
        return Response_with_header(
          Response_text(200, JSON.stringify({ a: mapGet(form, "a"), b: mapGet(form, "b") })),
          "content-type",
          "application/json; charset=utf-8",
        );
      }
      if (pathname === "/api/multipart" && method === "POST") {
        const parts = await Request_multipart(req);
        return Response_with_header(
          Response_text(200, JSON.stringify(parts.map((p) => ({
            name: p.name,
            filename: optVal(p.filename),
            bytes: Array.from(p.data),
          })))),
          "content-type",
          "application/json; charset=utf-8",
        );
      }
      if (pathname === "/api/stream") {
        const rs = new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode("part1-"));
            c.enqueue(new TextEncoder().encode("part2"));
            c.close();
          },
        });
        return Response_stream(200, "text/plain; charset=utf-8", rs);
      }
      if (pathname === "/api/plain") {
        // Back-compat plain JS response shape { status, headers: Array<[k,v]>, body: string }
        return {
          status: 201,
          body: "plain-ok",
          headers: [
            ["x-plain", "yes"],
            ["set-cookie", "p=1; Path=/"],
            ["set-cookie", "q=2; Path=/"],
          ],
        };
      }
      if (pathname === "/api/crlf") {
        return { status: 200, body: "bad", headers: [["x-evil", "ok\r\nSet-Cookie: hacked=1"]] };
      }
      return { status: 404, body: "Not found", headers: [] };
    };

    done = srv.serve({}, handler, {
      tag: 1,
      _0: {
        port: { tag: 1, _0: 0 },
        host: "127.0.0.1",
        max_body_bytes: maxBodyBytes,
        request_timeout_ms: requestTimeoutMs,
        page_routes: ["/", "/tasks/*"],
        title: "Board & <Test>",
        description: "Team board",
        lang: "en",
        styles: ["/style.css"],
        icon: "/icon.svg",
        portals: ["dialog"],
      },
    });
  });

  await ready;
  return {
    workDir,
    buildDir,
    port: info.port,
    base: `http://127.0.0.1:${info.port}`,
    getHandlerCalls: () => handlerCalls,
    getLastMethod: () => lastMethod,
    isStreamCancelled: () => streamCancelled,
    getStreamChunksProduced: () => streamChunksProduced,
    incChunks: () => { streamChunksProduced++; },
    async close() {
      ac.abort();
      await done;
      await rm(workDir, { recursive: true, force: true });
    },
  };
}

const origCwd = process.cwd();

test("1. request parsing, repeated headers, repeated cookies, default security headers", async () => {
  const s = await startFixtureServer();
  try {
    const raw = await sendRawSocket(
      s.port,
      "GET /api/echo?state=todo&q=hello%20world HTTP/1.1\r\n" +
      "Host: 127.0.0.1\r\n" +
      "X-Custom: first\r\n" +
      "X-Custom: second\r\n" +
      "Cookie: sid=bob%201; bad=%E0%A4%A\r\n" +
      "Cookie: sid=ignored; theme=light\r\n" +
      "Connection: close\r\n\r\n",
      0,
    );
    assert.ok(raw.includes("200 OK"));
    assert.ok(/x-content-type-options:\s*nosniff/i.test(raw));
    assert.ok(/referrer-policy:\s*no-referrer/i.test(raw));
    const data = JSON.parse(decodeRawBody(raw));
    assert.equal(data.state, "todo");
    assert.equal(data.q, "hello world");
    assert.equal(data.custom, "first, second");
    assert.equal(data.sid, "bob 1");
    assert.equal(data.theme, "light");
    assert.equal(data.badpct, "%E0%A4%A");
    assert.equal(data.client_ip, "127.0.0.1");
  } finally {
    await s.close();
  }
});

test("2. HEAD on /api/ calls handler with GET and drops body; multi Set-Cookie; 204", async () => {
  const s = await startFixtureServer();
  try {
    const head = await rawHttp({ port: s.port, method: "HEAD", path: "/api/echo?q=hi" });
    assert.equal(head.status, 200);
    assert.equal(head.body, "");
    assert.equal(s.getLastMethod(), "GET");

    const login = await rawHttp({ port: s.port, method: "POST", path: "/api/login", body: "{}" });
    assert.equal(login.status, 200);
    const setCookies = [];
    for (let i = 0; i < login.rawHeaders.length; i += 2) {
      if (login.rawHeaders[i].toLowerCase() === "set-cookie") setCookies.push(login.rawHeaders[i + 1]);
    }
    assert.equal(setCookies.length, 2);

    const logout = await rawHttp({ port: s.port, method: "POST", path: "/api/logout" });
    assert.equal(logout.status, 204);
    assert.equal(logout.body, "");
  } finally {
    await s.close();
  }
});

test("3. body limits, bad content-length, invalid UTF-8, CSRF always on", async () => {
  const s = await startFixtureServer({ maxBodyBytes: 1024 });
  try {
    const big = await rawHttp({ port: s.port, method: "POST", path: "/api/echo", body: "x".repeat(2000) });
    assert.equal(big.status, 413);

    const chunked = await rawHttp({ port: s.port, method: "POST", path: "/api/echo", body: "y".repeat(2000), chunked: true });
    assert.equal(chunked.status, 413);

    const badUtf8 = await rawHttp({
      port: s.port,
      method: "POST",
      path: "/api/echo",
      headers: { "content-length": "2" },
      body: Buffer.from([0xff, 0xfe]),
    });
    assert.equal(badUtf8.status, 400);

    const cross = await rawHttp({ port: s.port, method: "POST", path: "/api/echo", headers: { "sec-fetch-site": "cross-site" }, body: "x" });
    assert.equal(cross.status, 403);
    const evilOrigin = await rawHttp({ port: s.port, method: "POST", path: "/api/echo", headers: { origin: "https://evil.example" }, body: "x" });
    assert.equal(evilOrigin.status, 403);
    const getCross = await rawHttp({ port: s.port, method: "GET", path: "/api/echo", headers: { "sec-fetch-site": "cross-site" } });
    assert.equal(getCross.status, 200);
  } finally {
    await s.close();
  }
});

test("4. static files from buildDir/public (not cwd), no shadowing, traversal & symlink blocked", async () => {
  const s = await startFixtureServer();
  const otherCwd = await mkdtemp(join(tmpdir(), "bls-other-cwd-"));
  try {
    // Serving must never depend on process.cwd().
    process.chdir(otherCwd);
    const css = await rawHttp({ port: s.port, path: "/style.css" });
    assert.equal(css.status, 200);
    assert.equal(css.headers["content-type"], "text/css; charset=utf-8");

    // public/app.js must NOT shadow built out/app.js.
    const js = await rawHttp({ port: s.port, path: "/app.js" });
    assert.equal(js.status, 200);
    assert.equal(js.body, "REAL_APP_JS");

    // public/api/shadow must NOT shadow /api/.
    const apiShadow = await rawHttp({ port: s.port, path: "/api/shadow" });
    assert.equal(apiShadow.status, 404);
    assert.equal(apiShadow.body, "Not found");

    // Traversal, backslash, null byte, dotfile, symlink escape, server files.
    assert.equal((await rawHttp({ port: s.port, path: "/%2e%2e/secret.txt" })).status, 403);
    assert.equal((await rawHttp({ port: s.port, path: "/../secret.txt" })).status, 403);
    assert.equal((await rawHttp({ port: s.port, path: "/a%5cb" })).status, 403);
    assert.equal((await rawHttp({ port: s.port, path: "/a%00b" })).status, 403);
    assert.equal((await rawHttp({ port: s.port, path: "/%ZZ" })).status, 400);
    assert.equal((await rawHttp({ port: s.port, path: "/.env" })).status, 403);
    assert.equal((await rawHttp({ port: s.port, path: "/escape.txt" })).status, 403);
    assert.equal((await rawHttp({ port: s.port, path: "/app.server.js" })).status, 403);
    assert.equal((await rawHttp({ port: s.port, path: "/main.js" })).status, 403);
    assert.equal((await rawHttp({ port: s.port, path: "/style.css", method: "POST" })).status, 405);
  } finally {
    process.chdir(origCwd);
    await rm(otherCwd, { recursive: true, force: true });
    await s.close();
  }
});

test("5. streaming SSR, CSP nonce, cookie forwarding only to /api/ (not //evil), CRLF 500", async () => {
  const s = await startFixtureServer();
  try {
    const anon = await rawHttp({ port: s.port, path: "/" });
    assert.equal(anon.status, 200);
    const m = anon.headers["content-security-policy"].match(/'nonce-([^']+)'/);
    assert.ok(m);
    assert.ok(anon.body.includes(`<title>Board &amp; &lt;Test&gt;</title>`));
    assert.ok(anon.body.includes(`nonce="${m[1]}"`));
    assert.ok(anon.body.includes(`<p id="who">anon</p>`));

    const authed = await rawHttp({ port: s.port, path: "/tasks/42", headers: { cookie: "sid=alice" } });
    assert.equal(authed.status, 200);
    assert.ok(authed.body.includes(`<p id="who">{"user":"alice"}</p>`));

    const origErr = console.error;
    console.error = () => {};
    try {
      const crlf = await rawHttp({ port: s.port, path: "/api/crlf" });
      assert.equal(crlf.status, 500);
      assert.equal(crlf.headers["set-cookie"], undefined);
    } finally {
      console.error = origErr;
    }
  } finally {
    await s.close();
  }
});

test("6. slow client and vanished client in the middle of a request", async () => {
  const s = await startFixtureServer();
  try {
    // Slow client sending headers + body in small pieces.
    const slowResp = await new Promise((resolve, reject) => {
      const sock = netConnect({ host: "127.0.0.1", port: s.port });
      let data = "";
      sock.on("data", (c) => { data += c.toString("utf8"); });
      sock.on("end", () => resolve(data));
      sock.on("error", reject);
      sock.write("POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhe");
      setTimeout(() => sock.write("ll"), 40);
      setTimeout(() => sock.write("o"), 80);
    });
    assert.ok(slowResp.includes("200 OK"));
    assert.equal(JSON.parse(decodeRawBody(slowResp)).body, "hello");

    // Vanished client mid-body must NOT call handler or crash server.
    const callsBefore = s.getHandlerCalls();
    await new Promise((resolve) => {
      const sock = netConnect({ host: "127.0.0.1", port: s.port });
      sock.on("error", () => {});
      sock.on("connect", () => {
        sock.write("POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 100\r\n\r\npartial");
        setTimeout(() => { sock.destroy(); resolve(); }, 30);
      });
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(s.getHandlerCalls(), callsBefore);

    // Server still responds normally.
    const ok = await rawHttp({ port: s.port, path: "/api/echo?q=alive" });
    assert.equal(ok.status, 200);
  } finally {
    await s.close();
  }
});

test("7. slow and vanished client in the middle of a streamed page", async () => {
  let cancelled = false;
  let timer = null;
  const slowStream = () => new ReadableStream({
    start(controller) {
      const enc = new TextEncoder();
      controller.enqueue(enc.encode("<p>chunk1</p>"));
      timer = setInterval(() => {
        try { controller.enqueue(enc.encode("<p>tick</p>")); } catch {}
      }, 30);
    },
    cancel() {
      cancelled = true;
      if (timer) clearInterval(timer);
    },
  });
  const s = await startFixtureServer({ ssrStream: slowStream });
  try {
    await new Promise((resolve) => {
      const sock = netConnect({ host: "127.0.0.1", port: s.port });
      sock.on("error", () => {});
      sock.on("connect", () => {
        sock.write("GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
      });
      sock.once("data", () => {
        sock.destroy();
        resolve();
      });
    });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(cancelled, true, "SSR stream must be cancelled when client vanishes");
    const ok = await rawHttp({ port: s.port, path: "/api/echo?q=still-up" });
    assert.equal(ok.status, 200);
  } finally {
    if (timer) clearInterval(timer);
    await s.close();
  }
});

test("8. client not reading a streamed page keeps memory flat (backpressure)", async () => {
  const CHUNK = new Uint8Array(64 * 1024); // 64 KiB
  let produced = 0;
  let stop = false;
  const bigStream = () => new ReadableStream({
    pull(controller) {
      if (stop || produced >= 2000) { controller.close(); return; }
      produced++;
      controller.enqueue(CHUNK);
    },
    cancel() {
      stop = true;
    },
  }, { highWaterMark: 1 });

  const s = await startFixtureServer({ ssrStream: bigStream });
  try {
    const beforeHeap = process.memoryUsage().rss;
    const sock = netConnect({ host: "127.0.0.1", port: s.port });
    sock.on("error", () => {});
    sock.pause(); // Stop reading from the socket completely.
    await new Promise((r) => sock.on("connect", r));
    sock.write("GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
    await new Promise((r) => setTimeout(r, 400));
    const afterHeap = process.memoryUsage().rss;
    const producedWhilePaused = produced;
    sock.destroy();
    await new Promise((r) => setTimeout(r, 100));

    // Must stop well short of producing all 2000 chunks (128 MiB).
    assert.ok(producedWhilePaused < 400, `backpressure failed: produced ${producedWhilePaused} chunks (64 KiB each)`);
    const growthMb = (afterHeap - beforeHeap) / (1024 * 1024);
    assert.ok(growthMb < 64, `RSS grew too much while client paused: ${growthMb.toFixed(1)} MiB`);
  } finally {
    stop = true;
    await s.close();
  }
});

test("9. 200 concurrent connections at once", async () => {
  const s = await startFixtureServer();
  try {
    // Launch 200 simultaneous requests (with tiny backoff only on macOS somaxconn=128 SYN bursts).
    const hit = async (i) => {
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          return await rawHttp({ port: s.port, path: `/api/echo?q=${i}` });
        } catch (e) {
          if ((e?.code !== "ECONNRESET" && e?.code !== "EPIPE") || attempt === 4) throw e;
          await new Promise((r) => setTimeout(r, 10 * (attempt + 1)));
        }
      }
    };
    const results = await Promise.all(Array.from({ length: 200 }, (_, i) => hit(i)));
    assert.equal(results.length, 200);
    for (let i = 0; i < 200; i++) {
      assert.equal(results[i].status, 200);
      assert.equal(JSON.parse(results[i].body).q, String(i));
    }
  } finally {
    await s.close();
  }
});

test("10. two servers on one port: second fails cleanly, first stays healthy", async () => {
  const s = await startFixtureServer();
  const srv2 = createServerService({ quiet: true });
  try {
    let failed = false;
    try {
      await srv2.serve({}, async () => ({ status: 200, body: "ok", headers: [] }), {
        tag: 1,
        _0: { port: { tag: 1, _0: s.port }, host: "127.0.0.1" },
      });
    } catch (e) {
      failed = true;
      assert.equal(e.value.tag, 0);
      assert.ok(String(e.value._0).toLowerCase().includes("in use") || String(e.value._0).includes("EADDRINUSE"));
    }
    assert.equal(failed, true);
    const ok = await rawHttp({ port: s.port, path: "/api/echo?q=first-ok" });
    assert.equal(ok.status, 200);
  } finally {
    await s.close();
  }
});

test("11. Ctrl+C (SIGINT) during an active stream exits cleanly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bls-http-sigint-"));
  const scriptPath = join(dir, "srv.mjs");
  const modUrl = pathToFileURL(join(process.cwd(), "runtime/http_server.js")).href;
  await writeFile(scriptPath, `
import { createServerService } from ${JSON.stringify(modUrl)};
let timer;
const ssrStream = () => new ReadableStream({
  start(c) {
    const enc = new TextEncoder();
    c.enqueue(enc.encode("<p>started</p>"));
    timer = setInterval(() => { try { c.enqueue(enc.encode("<p>tick</p>")); } catch {} }, 50);
  },
  cancel() { clearInterval(timer); },
});
const srv = createServerService({ ssrStream });
await srv.serve({}, async () => ({ status: 200, body: "ok", headers: [] }), {
  tag: 1, _0: { port: { tag: 1, _0: 0 }, host: "127.0.0.1", page_routes: ["/"] }
});
`);
  const runtimeBin = process.execPath;
  const child = spawn(runtimeBin, [scriptPath], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d; });
  try {
    const url = await new Promise((resolve, reject) => {
      let out = "";
      child.stdout.on("data", (d) => { out += d; const m = out.match(/http:\/\/[^\s/]+:\d+\//); if (m) resolve(m[0]); });
      child.on("exit", (code) => reject(new Error(`exited early with ${code}: ${stderr}`)));
    });
    const port = Number(new URL(url).port);
    await new Promise((resolve) => {
      const sock = netConnect({ host: "127.0.0.1", port });
      sock.on("connect", () => sock.write("GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"));
      sock.once("data", () => resolve());
      sock.on("error", () => resolve());
    });
    const exited = new Promise((resolve) => child.on("exit", (code, sig) => resolve({ code, sig })));
    child.kill("SIGINT");
    const result = await Promise.race([
      exited,
      new Promise((_, reject) => setTimeout(() => reject(new Error("server did not stop on SIGINT")), 3000)),
    ]);
    assert.ok(result.code === 0 || result.sig === "SIGINT", `unexpected exit: ${JSON.stringify(result)} stderr=${stderr}`);
  } finally {
    try { child.kill("SIGKILL"); } catch {}
    await rm(dir, { recursive: true, force: true });
  }
});

test("12. a request that is being answered when the server stops gets its answer", async () => {
  const stop = new AbortController();
  let port, release, running;
  const started = new Promise((r) => { running = r; });
  const wait = new Promise((r) => { release = r; });
  let listening;
  const ready = new Promise((r) => { listening = r; });
  const service = createServerService({ signal: stop.signal, quiet: true, onListening: (at) => { port = at.port; listening(); } });
  const stopped = service.serve({}, async () => {
    running();
    await wait;
    return Response_text(201, "saved");
  }, { port: { tag: 1, _0: 0 } });
  await ready;
  const answer = rawHttp({ port, method: "POST", path: "/api/save", body: "x" });
  await started;
  stop.abort();
  release();
  const r = await answer;
  assert.equal(r.status, 201);
  assert.equal(r.body, "saved");
  await stopped;
});

test("13. Request_* helpers (bytes, json, form, multipart) and HttpResponse variants (Bytes, Stream, plain back-compat)", async () => {
  const s = await startFixtureServer();
  try {
    // Request_bytes + Response_bytes with arbitrary non-UTF-8 binary data
    const binPayload = Buffer.from([0x00, 0xff, 0xfe, 0x42, 0x7f]);
    const bytesRes = await rawHttp({
      port: s.port,
      method: "POST",
      path: "/api/bytes",
      headers: { "content-type": "application/octet-stream" },
      body: binPayload,
    });
    assert.equal(bytesRes.status, 200);
    assert.deepEqual(bytesRes.buffer, binPayload);

    // Request_json
    const jsonRes = await rawHttp({
      port: s.port,
      method: "POST",
      path: "/api/json",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ n: 42 }),
    });
    assert.equal(jsonRes.status, 200);
    assert.deepEqual(JSON.parse(jsonRes.body), { got: { n: 42 } });

    // Request_form
    const formRes = await rawHttp({
      port: s.port,
      method: "POST",
      path: "/api/form",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "a=hello+world&b=2",
    });
    assert.equal(formRes.status, 200);
    assert.deepEqual(JSON.parse(formRes.body), { a: "hello world", b: "2" });

    // Request_multipart
    const boundary = "----blsTestBoundary";
    const mpBody = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      Buffer.from([1, 2, 255]),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const mpRes = await rawHttp({
      port: s.port,
      method: "POST",
      path: "/api/multipart",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      body: mpBody,
    });
    assert.equal(mpRes.status, 200);
    assert.deepEqual(JSON.parse(mpRes.body), [{ name: "file", filename: "a.bin", bytes: [1, 2, 255] }]);

    // Response_stream
    const streamRes = await rawHttp({ port: s.port, path: "/api/stream" });
    assert.equal(streamRes.status, 200);
    assert.equal(streamRes.body, "part1-part2");

    // Plain JS { status, headers: Array<[k,v]>, body: string } back-compat with multi Set-Cookie
    const plainRes = await rawHttp({ port: s.port, path: "/api/plain" });
    assert.equal(plainRes.status, 201);
    assert.equal(plainRes.body, "plain-ok");
    assert.equal(plainRes.headers["x-plain"], "yes");
    const plainCookies = [];
    for (let i = 0; i < plainRes.rawHeaders.length; i += 2) {
      if (plainRes.rawHeaders[i].toLowerCase() === "set-cookie") plainCookies.push(plainRes.rawHeaders[i + 1]);
    }
    assert.deepEqual(plainCookies, ["p=1; Path=/", "q=2; Path=/"]);
  } finally {
    await s.close();
  }
});

test("14. Host header validation (400), hardened checkCsrf, and 413 Connection: close teardown", async () => {
  const s = await startFixtureServer({ maxBodyBytes: 64 });
  try {
    // Malformed Host headers rejected with 400 Bad Request
    for (const badHost of ["example.com/admin?", "user@example.com", "bad host", "example.com:99999"]) {
      const raw = await sendRawSocket(
        s.port,
        `GET /api/echo HTTP/1.1\r\nHost: ${badHost}\r\nConnection: close\r\n\r\n`,
        0,
      );
      assert.ok(raw.startsWith("HTTP/1.1 400 "), `expected 400 for Host ${badHost}, got: ${raw.slice(0, 60)}`);
    }

    // Hardened CSRF: Origin is ALWAYS validated even when Sec-Fetch-Site is same-origin
    const bothEvil = await rawHttp({
      port: s.port,
      method: "POST",
      path: "/api/echo",
      headers: {
        "sec-fetch-site": "same-origin",
        origin: "https://evil.example",
      },
      body: "hi",
    });
    assert.equal(bothEvil.status, 403);

    // Referer fallback validated when neither Sec-Fetch-Site nor Origin is present
    const badRef = await rawHttp({
      port: s.port,
      method: "POST",
      path: "/api/echo",
      headers: { referer: "https://evil.example/form" },
      body: "hi",
    });
    assert.equal(badRef.status, 403);

    const goodRef = await rawHttp({
      port: s.port,
      method: "POST",
      path: "/api/echo",
      headers: { referer: `http://127.0.0.1:${s.port}/form` },
      body: "hi",
    });
    assert.equal(goodRef.status, 200);

    // Direct unit checks on checkCsrf(method, reqHeaders, isEncrypted) including HTTPS downgrade protection
    assert.equal(
      checkCsrf("POST", { host: "app.example.com", "sec-fetch-site": "same-origin", origin: "http://app.example.com" }, true),
      false,
    );
    assert.equal(
      checkCsrf("POST", { host: "app.example.com", "sec-fetch-site": "same-origin", origin: "https://app.example.com" }, true),
      true,
    );
    assert.equal(
      checkCsrf("POST", { host: "app.example.com", referer: "http://app.example.com/p" }, true),
      false,
    );
    assert.equal(
      checkCsrf("POST", { host: "app.example.com", referer: "https://app.example.com/p" }, true),
      true,
    );
    assert.equal(
      checkCsrf("POST", { host: "app.example.com" }, true),
      true,
    );

    // 413 oversized body sends Connection: close and terminates the TCP socket
    const oversizedRaw = await new Promise((resolve, reject) => {
      const sock = netConnect({ host: "127.0.0.1", port: s.port });
      let data = "";
      sock.on("data", (c) => { data += c.toString("utf8"); });
      sock.on("close", () => resolve(data));
      sock.on("error", () => resolve(data));
      sock.write(
        "POST /api/echo HTTP/1.1\r\n" +
        `Host: 127.0.0.1:${s.port}\r\n` +
        "Connection: keep-alive\r\n" +
        "Content-Length: 1000\r\n\r\n" +
        "a".repeat(200),
      );
    });
    assert.ok(oversizedRaw.startsWith("HTTP/1.1 413 "), `expected 413, got: ${oversizedRaw.slice(0, 60)}`);
    assert.match(oversizedRaw, /connection:\s*close/i);
  } finally {
    await s.close();
  }
});
