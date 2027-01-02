import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";
import { proxyHttp, proxyUpgrade } from "./proxy.js";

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
  const target = { hostname: "127.0.0.1", port: upPort };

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

    // Connection header must not strip protected end-to-end security headers, while still dropping custom hop-by-hop headers.
    const r4 = await new Promise((resolve, reject) => {
      const req = httpRequest({
        hostname: "127.0.0.1",
        port: proxyPort,
        path: "/smuggle-check",
        method: "POST",
        headers: {
          connection: "keep-alive, Origin, Host, Cookie, Referer, Sec-Fetch-Site, Authorization, X-Hop-Secret",
          "keep-alive": "timeout=5",
          origin: `http://127.0.0.1:${proxyPort}`,
          referer: `http://127.0.0.1:${proxyPort}/form`,
          cookie: "sid=keep",
          "sec-fetch-site": "same-origin",
          authorization: "Bearer tok",
          "x-hop-secret": "drop-me",
          "content-type": "text/plain",
        },
      }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      });
      req.on("error", reject);
      req.end("hi");
    });
    assert.equal(r4, 200);
    assert.equal(seen.headers.host, `127.0.0.1:${proxyPort}`);
    assert.equal(seen.headers.origin, `http://127.0.0.1:${proxyPort}`);
    assert.equal(seen.headers.referer, `http://127.0.0.1:${proxyPort}/form`);
    assert.equal(seen.headers.cookie, "sid=keep");
    assert.equal(seen.headers["sec-fetch-site"], "same-origin");
    assert.equal(seen.headers.authorization, "Bearer tok");
    assert.equal(seen.headers["keep-alive"], undefined);
    assert.equal(seen.headers["x-hop-secret"], undefined);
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
    proxyHttp(req, res, { hostname: "127.0.0.1", port: upPort });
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
    proxyHttp(req, res, { hostname: "127.0.0.1", port: upPort });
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

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeMaskedTextFrame(text) {
  const payload = Buffer.from(text, "utf8");
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const masked = Buffer.allocUnsafe(payload.length);
  for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, masked]);
}

function encodeServerTextFrame(text) {
  const payload = Buffer.from(text, "utf8");
  return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
}

function decodeMaskedFrames(buf) {
  const msgs = [];
  let off = 0;
  while (off + 2 <= buf.length) {
    const opcode = buf[off] & 0x0f;
    const masked = (buf[off + 1] & 0x80) !== 0;
    const len = buf[off + 1] & 0x7f;
    const need = off + 2 + (masked ? 4 : 0) + len;
    if (buf.length < need) break;
    let p = off + 2;
    let payload;
    if (masked) {
      const mask = buf.subarray(p, p + 4);
      p += 4;
      payload = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i++) payload[i] = buf[p + i] ^ mask[i & 3];
    } else {
      payload = buf.subarray(p, p + len);
    }
    msgs.push({ opcode, text: payload.toString("utf8") });
    off = need;
  }
  return { msgs, rest: buf.subarray(off) };
}

function sendRawUpgrade(port, path, headers = {}, trailingBytes = null) {
  return new Promise((resolve, reject) => {
    const key = Buffer.from("the sample nonce").toString("base64");
    const sock = connect({ host: "127.0.0.1", port });
    let buf = Buffer.alloc(0);
    let settled = false;
    const finish = (fn, val) => {
      if (!settled) {
        settled = true;
        fn(val);
      }
    };
    sock.on("error", (err) => finish(reject, err));
    sock.on("connect", () => {
      const lines = [
        `GET ${path} HTTP/1.1`,
        `Host: ${headers.Host ?? `127.0.0.1:${port}`}`,
        `Upgrade: ${headers.Upgrade ?? "websocket"}`,
        `Connection: ${headers.Connection ?? "Upgrade"}`,
        `Sec-WebSocket-Key: ${key}`,
        "Sec-WebSocket-Version: 13",
      ];
      for (const [k, v] of Object.entries(headers)) {
        if (["Host", "Upgrade", "Connection"].includes(k)) continue;
        lines.push(`${k}: ${v}`);
      }
      const reqBuf = Buffer.from(`${lines.join("\r\n")}\r\n\r\n`);
      sock.write(trailingBytes ? Buffer.concat([reqBuf, trailingBytes]) : reqBuf);
    });
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const sep = buf.indexOf("\r\n\r\n");
      if (sep !== -1) {
        sock.off("data", onData);
        const head = buf.subarray(0, sep).toString("utf8");
        const rest = buf.subarray(sep + 4);
        const m = /^HTTP\/1\.1 (\d+)/.exec(head);
        finish(resolve, { status: m ? Number(m[1]) : 0, head, rest, sock, key });
      }
    };
    sock.on("data", onData);
    sock.on("close", () => finish(reject, new Error("socket closed before HTTP status line")));
  });
}

test("proxyUpgrade tunnels WebSocket upgrades with headers, query, subprotocol, early head, and hop-by-hop filtering", async () => {
  let seen = null;
  const upstream = createServer();
  upstream.on("upgrade", (req, socket, head) => {
    seen = {
      method: req.method,
      url: req.url,
      headers: { ...req.headers },
    };
    const key = req.headers["sec-websocket-key"];
    const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
    const proto = req.headers["sec-websocket-protocol"];
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n` +
      (proto ? `Sec-WebSocket-Protocol: ${proto}\r\n` : "") +
      "\r\n"
    );
    let rx = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
    const handle = (chunk) => {
      if (chunk) rx = Buffer.concat([rx, chunk]);
      const parsed = decodeMaskedFrames(rx);
      rx = parsed.rest;
      for (const m of parsed.msgs) {
        if (m.opcode === 0x1) socket.write(encodeServerTextFrame(`echo:${m.text}`));
        if (m.opcode === 0x8) socket.end(Buffer.from([0x88, 0x00]));
      }
    };
    socket.on("data", handle);
    socket.on("end", () => socket.end());
    socket.on("error", () => socket.destroy());
    if (rx.length) handle(null);
  });
  const upPort = await listen(upstream);

  let responseCallbacks = 0;
  const proxy = createServer();
  proxy.on("upgrade", (req, socket, head) => {
    proxyUpgrade(req, socket, head, { hostname: "127.0.0.1", port: upPort }, {
      onUpstreamResponse() {
        responseCallbacks++;
      },
    });
  });
  const proxyPort = await listen(proxy);

  try {
    const res = await sendRawUpgrade(
      proxyPort,
      "/api/ws?room=42",
      {
        Origin: `http://127.0.0.1:${proxyPort}`,
        Cookie: "sid=ws123",
        Connection: "keep-alive, Upgrade, Origin, Host, Cookie, X-Hop-Secret",
        "Keep-Alive": "timeout=5",
        "X-Hop-Secret": "drop-me",
        "Proxy-Authorization": "Basic abc",
        "Sec-WebSocket-Protocol": "chat.v1",
      },
      encodeMaskedTextFrame("early"),
    );

    assert.equal(res.status, 101);
    const expectedAccept = createHash("sha1").update(res.key + WS_GUID).digest("base64");
    assert.ok(res.head.includes(`Sec-WebSocket-Accept: ${expectedAccept}`));
    assert.ok(res.head.includes("Sec-WebSocket-Protocol: chat.v1"));
    assert.equal(responseCallbacks, 1);

    assert.equal(seen.method, "GET");
    assert.equal(seen.url, "/api/ws?room=42");
    assert.equal(seen.headers.host, `127.0.0.1:${proxyPort}`);
    assert.equal(seen.headers.origin, `http://127.0.0.1:${proxyPort}`);
    assert.equal(seen.headers.cookie, "sid=ws123");
    assert.equal(seen.headers.upgrade, "websocket");
    assert.equal(seen.headers.connection, "Upgrade");
    assert.equal(seen.headers["keep-alive"], undefined);
    assert.equal(seen.headers["x-hop-secret"], undefined);
    assert.equal(seen.headers["proxy-authorization"], undefined);
    assert.equal(seen.headers["x-forwarded-host"], `127.0.0.1:${proxyPort}`);
    assert.equal(seen.headers["x-forwarded-proto"], "http");
    assert.ok(seen.headers["x-forwarded-for"]);

    let rx = Buffer.from(res.rest);
    const waitFrame = () => new Promise((resolve, reject) => {
      const check = () => {
        if (rx.length >= 2) {
          const len = rx[1] & 0x7f;
          if (rx.length >= 2 + len) {
            const text = rx.subarray(2, 2 + len).toString("utf8");
            rx = rx.subarray(2 + len);
            res.sock.off("data", onData);
            resolve(text);
            return true;
          }
        }
        return false;
      };
      const onData = (c) => {
        rx = Buffer.concat([rx, c]);
        check();
      };
      if (!check()) {
        res.sock.on("data", onData);
        res.sock.once("error", reject);
      }
    });

    assert.equal(await waitFrame(), "echo:early");
    res.sock.write(encodeMaskedTextFrame("second"));
    assert.equal(await waitFrame(), "echo:second");
    res.sock.destroy();
  } finally {
    await closeServer(proxy);
    await closeServer(upstream);
  }
});

test("proxyUpgrade forwards non-101 rejections and returns 502 when upstream is unreachable", async () => {
  const upstream = createServer();
  upstream.on("upgrade", (req, socket) => {
    if (req.url === "/forbidden") {
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      return;
    }
    socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
  });
  const upPort = await listen(upstream);

  const deadServer = createServer();
  const deadPort = await listen(deadServer);
  await closeServer(deadServer);

  let callbacks = 0;
  const proxy = createServer();
  proxy.on("upgrade", (req, socket, head) => {
    const port = req.url === "/down" ? deadPort : upPort;
    proxyUpgrade(req, socket, head, { hostname: "127.0.0.1", port }, {
      onUpstreamResponse() {
        callbacks++;
      },
    });
  });
  const proxyPort = await listen(proxy);

  try {
    const r403 = await sendRawUpgrade(proxyPort, "/forbidden");
    assert.equal(r403.status, 403);
    r403.sock.destroy();

    const r404 = await sendRawUpgrade(proxyPort, "/missing");
    assert.equal(r404.status, 404);
    r404.sock.destroy();

    const r502 = await sendRawUpgrade(proxyPort, "/down");
    assert.equal(r502.status, 502);
    r502.sock.destroy();

    assert.equal(callbacks, 3);
  } finally {
    await closeServer(proxy);
    await closeServer(upstream);
  }
});

test("proxyUpgrade flushes 101 and frames immediately on a reused HTTP/1.1 keep-alive socket", async () => {
  const upstream = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain", "content-length": "7" });
    res.end("http-ok");
  });
  upstream.on("upgrade", (req, socket, head) => {
    const key = req.headers["sec-websocket-key"];
    const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    let rx = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
    const handle = (chunk) => {
      if (chunk) rx = Buffer.concat([rx, chunk]);
      const parsed = decodeMaskedFrames(rx);
      rx = parsed.rest;
      for (const m of parsed.msgs) {
        if (m.opcode === 0x1) socket.write(encodeServerTextFrame(`ka:${m.text}`));
      }
    };
    socket.on("data", handle);
    socket.on("end", () => socket.end());
    socket.on("error", () => socket.destroy());
    if (rx.length) handle(null);
  });
  const upPort = await listen(upstream);

  const proxy = createServer((req, res) => {
    proxyHttp(req, res, { hostname: "127.0.0.1", port: upPort });
  });
  proxy.on("upgrade", (req, socket, head) => {
    proxyUpgrade(req, socket, head, { hostname: "127.0.0.1", port: upPort });
  });
  const proxyPort = await listen(proxy);

  try {
    // Reuse one raw TCP socket for a normal HTTP/1.1 keep-alive request followed immediately by WS Upgrade.
    const sock = connect({ host: "127.0.0.1", port: proxyPort });
    await new Promise((resolve, reject) => {
      sock.once("connect", resolve);
      sock.once("error", reject);
    });

    const readUntil = (predicate) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        sock.off("data", onData);
        reject(new Error("timed out waiting for response on reused keep-alive socket"));
      }, 3000);
      const onData = (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        const out = predicate(buf);
        if (out !== null) {
          clearTimeout(timer);
          sock.off("data", onData);
          resolve(out);
        }
      };
      const immediate = predicate(buf);
      if (immediate !== null) {
        clearTimeout(timer);
        resolve(immediate);
        return;
      }
      sock.on("data", onData);
      sock.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    let buf = Buffer.alloc(0);
    sock.write(
      `GET / HTTP/1.1\r\nHost: 127.0.0.1:${proxyPort}\r\nConnection: keep-alive\r\n\r\n`
    );
    const httpDone = await readUntil((b) => {
      const idx = b.indexOf("http-ok");
      if (idx === -1) return null;
      return idx + "http-ok".length;
    });
    // Strip trailing chunked terminator if present.
    buf = Buffer.alloc(0);

    const key = Buffer.from("keepalive-nonce!").toString("base64");
    sock.write(
      `GET /api/ws HTTP/1.1\r\n` +
      `Host: 127.0.0.1:${proxyPort}\r\n` +
      `Upgrade: websocket\r\n` +
      `Connection: Upgrade\r\n` +
      `Sec-WebSocket-Key: ${key}\r\n` +
      `Sec-WebSocket-Version: 13\r\n\r\n`
    );

    const upRes = await readUntil((b) => {
      const sep = b.indexOf("\r\n\r\n");
      if (sep === -1) return null;
      const headText = b.subarray(0, sep).toString("utf8");
      buf = b.subarray(sep + 4);
      return headText;
    });
    assert.ok(upRes.startsWith("HTTP/1.1 101"), `expected 101, got: ${upRes}`);

    sock.write(encodeMaskedTextFrame("reused"));
    const reply = await readUntil((b) => {
      if (b.length < 2) return null;
      const len = b[1] & 0x7f;
      if (b.length < 2 + len) return null;
      const text = b.subarray(2, 2 + len).toString("utf8");
      buf = b.subarray(2 + len);
      return text;
    });
    assert.equal(reply, "ka:reused");
    assert.ok(httpDone > 0);
    sock.destroy();
  } finally {
    await closeServer(proxy);
    await closeServer(upstream);
  }
});
