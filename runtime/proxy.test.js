import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { parseProxyTarget, proxyHttp } from "./proxy.js";

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

test("parseProxyTarget validates schemes and extracts host, port, and basePath", () => {
  assert.deepEqual(parseProxyTarget("http://127.0.0.1:4000"), {
    protocol: "http:",
    hostname: "127.0.0.1",
    port: 4000,
    basePath: "",
  });
  assert.deepEqual(parseProxyTarget("https://example.com/sub/"), {
    protocol: "https:",
    hostname: "example.com",
    port: 443,
    basePath: "/sub",
  });
  assert.throws(() => parseProxyTarget("not a url"), /invalid proxy URL/);
  assert.throws(() => parseProxyTarget("ftp://127.0.0.1:21"), /http:\/\/ or https:\/\//);
});

test("proxyHttp preserves multiple Set-Cookie headers, CSRF headers, Host, 204, and HEAD", async () => {
  let seen = null;
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    seen = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: Buffer.concat(chunks).toString("utf8"),
    };
    if (req.url === "/cookies") {
      res.writeHead(201, {
        "content-type": "application/json",
        "set-cookie": [
          "sid=abc123; HttpOnly; SameSite=Lax; Path=/",
          "prefs=dark; Path=/; Max-Age=3600",
        ],
      });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/empty") {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("hello");
  });
  const upPort = await listen(upstream);
  const target = { protocol: "http:", hostname: "127.0.0.1", port: upPort, basePath: "" };

  const proxy = createServer((req, res) => {
    proxyHttp(req, res, target);
  });
  const proxyPort = await listen(proxy);

  try {
    const r1 = await fetch(`http://127.0.0.1:${proxyPort}/cookies`, {
      method: "POST",
      headers: {
        cookie: "existing=1",
        origin: `http://127.0.0.1:${proxyPort}`,
        referer: `http://127.0.0.1:${proxyPort}/login`,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      body: JSON.stringify({ name: "ada" }),
    });
    assert.equal(r1.status, 201);
    assert.deepEqual(r1.headers.getSetCookie(), [
      "sid=abc123; HttpOnly; SameSite=Lax; Path=/",
      "prefs=dark; Path=/; Max-Age=3600",
    ]);
    assert.equal(seen.method, "POST");
    assert.equal(seen.headers.cookie, "existing=1");
    assert.equal(seen.headers.host, `127.0.0.1:${proxyPort}`);
    assert.equal(seen.headers.origin, `http://127.0.0.1:${proxyPort}`);
    assert.equal(seen.headers["sec-fetch-site"], "same-origin");
    assert.equal(seen.headers["x-forwarded-host"], `127.0.0.1:${proxyPort}`);
    assert.equal(seen.body, JSON.stringify({ name: "ada" }));

    const r2 = await fetch(`http://127.0.0.1:${proxyPort}/empty`, { method: "DELETE" });
    assert.equal(r2.status, 204);
    assert.equal(await r2.text(), "");

    const r3 = await fetch(`http://127.0.0.1:${proxyPort}/head-check`, { method: "HEAD" });
    assert.equal(r3.status, 200);
    assert.equal(await r3.text(), "");
  } finally {
    await closeServer(proxy);
    await closeServer(upstream);
  }
});

test("proxyHttp streams response chunks immediately without buffering", async () => {
  const upstream = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.flushHeaders?.();
    res.write("chunk1");
    setTimeout(() => {
      res.write("chunk2");
      res.end();
    }, 120);
  });
  const upPort = await listen(upstream);
  const proxy = createServer((req, res) => {
    proxyHttp(req, res, { protocol: "http:", hostname: "127.0.0.1", port: upPort, basePath: "" });
  });
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/stream`);
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    const t0 = performance.now();
    const first = await reader.read();
    const t1 = performance.now() - t0;
    assert.equal(dec.decode(first.value), "chunk1");
    const second = await reader.read();
    const t2 = performance.now() - t0;
    assert.equal(dec.decode(second.value), "chunk2");
    assert.ok(t2 - t1 >= 80, `expected streaming gap >= 80ms, got ${(t2 - t1).toFixed(1)}ms`);
  } finally {
    await closeServer(proxy);
    await closeServer(upstream);
  }
});

test("proxyHttp never retries failed mutating requests and returns 502", async () => {
  let postCount = 0;
  const upstream = createServer((req, res) => {
    if (req.method === "POST") {
      postCount++;
      // Drop connection abruptly after receiving the request.
      req.socket.destroy();
      return;
    }
    res.writeHead(200);
    res.end("ok");
  });
  const upPort = await listen(upstream);
  const proxy = createServer((req, res) => {
    proxyHttp(req, res, { protocol: "http:", hostname: "127.0.0.1", port: upPort, basePath: "" });
  });
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/mutate`, {
      method: "POST",
      body: "action=create",
    });
    assert.equal(res.status, 502);
    assert.equal(postCount, 1, "mutating POST must never be retried");
  } finally {
    await closeServer(proxy);
    await closeServer(upstream);
  }
});
