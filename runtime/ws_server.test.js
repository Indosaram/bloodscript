// Production WebSocket server tests across serveNode, createServerService, serveBun, and WebSocketPair.
//   node --test runtime/ws_server.test.js
//   bun test runtime/ws_server.test.js
import assert from "node:assert/strict";
import crypto from "node:crypto";
import net from "node:net";
import test from "node:test";

import { Response_text } from "./http.js";
import { createServerService } from "./http_server.js";
import {
  EventSource_close,
  EventSource_connect,
  EventSource_is_open,
  EventSource_on_error,
  EventSource_on_event,
  EventSource_on_message,
  EventSource_on_open,
  SseSink_close,
  SseSink_comment,
  SseSink_is_closed,
  SseSink_on_close,
  SseSink_send,
  SseSink_send_event,
  SseSink_wait_closed,
  Sse_channel,
  WS_UPGRADE_SYM,
  WebSocket_close,
  WebSocket_connect,
  WebSocket_is_open,
  WebSocket_on_bytes,
  WebSocket_on_close,
  WebSocket_on_error,
  WebSocket_on_message,
  WebSocket_on_open,
  WebSocket_send,
  WebSocket_send_bytes,
  WebSocket_upgrade,
  WsSocket_close,
  WsSocket_is_open,
  WsSocket_on_bytes,
  WsSocket_on_close,
  WsSocket_on_message,
  WsSocket_send,
  WsSocket_send_bytes,
  acceptNodeWebSocket,
  acceptWebSocketPair,
  createBunWsHandlers,
} from "./realtime.js";
import { createFetchHandler, serveBun, serveNode } from "./server_http.js";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function makeClientKey() {
  return crypto.randomBytes(16).toString("base64");
}

function expectedAccept(key) {
  return crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
}

function encodeClientFrame(opcode, payload, { fin = true, masked = true, rsv = 0 } = {}) {
  const data = payload instanceof Uint8Array ? payload : Buffer.from(payload || "");
  const len = data.length;
  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) headerLen = 4;
  else if (len > 0xffff) headerLen = 10;

  const maskKey = masked ? crypto.randomBytes(4) : null;
  const out = Buffer.alloc(headerLen + (masked ? 4 : 0) + len);
  out[0] = (fin ? 0x80 : 0) | (rsv & 0x70) | (opcode & 0x0f);

  const maskBit = masked ? 0x80 : 0;
  if (len < 126) {
    out[1] = maskBit | len;
  } else if (len <= 0xffff) {
    out[1] = maskBit | 126;
    out.writeUInt16BE(len, 2);
  } else {
    out[1] = maskBit | 127;
    out.writeBigUInt64BE(BigInt(len), 2);
  }

  let pos = headerLen;
  if (masked) {
    maskKey.copy(out, pos);
    pos += 4;
    for (let i = 0; i < len; i++) {
      out[pos + i] = data[i] ^ maskKey[i & 3];
    }
  } else {
    data.copy(out, pos);
  }
  return out;
}

class RawWsClient {
  constructor(socket, initialBuf = Buffer.alloc(0)) {
    this.socket = socket;
    this.buf = initialBuf;
    this.frames = [];
    this.waiters = [];
    this.closed = false;

    socket.on("data", (chunk) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      this._drain();
    });
    socket.on("close", () => {
      this.closed = true;
      this._flushWaiters();
    });
    socket.on("error", () => {
      this.closed = true;
      this._flushWaiters();
    });
    this._drain();
  }

  _drain() {
    while (this.buf.length >= 2) {
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;

      if (len === 126) {
        if (this.buf.length < off + 2) return;
        len = this.buf.readUInt16BE(off);
        off += 2;
      } else if (len === 127) {
        if (this.buf.length < off + 8) return;
        len = Number(this.buf.readBigUInt64BE(off));
        off += 8;
      }

      if (masked) off += 4;
      if (this.buf.length < off + len) return;

      const payload = Buffer.from(this.buf.subarray(off, off + len));
      this.buf = this.buf.subarray(off + len);
      this.frames.push({ fin, opcode, payload });
    }
    this._flushWaiters();
  }

  _flushWaiters() {
    while (this.waiters.length > 0 && (this.frames.length > 0 || this.closed)) {
      const { resolve, reject } = this.waiters.shift();
      if (this.frames.length > 0) resolve(this.frames.shift());
      else reject(new Error("Socket closed before frame arrived"));
    }
  }

  nextFrame(timeoutMs = 3000) {
    if (this.frames.length > 0) return Promise.resolve(this.frames.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(entry);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for WS frame after ${timeoutMs}ms`));
      }, timeoutMs);
      const entry = {
        resolve: (f) => { clearTimeout(timer); resolve(f); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      };
      this.waiters.push(entry);
    });
  }

  sendFrame(opcode, payload, opts) { this.socket.write(encodeClientFrame(opcode, payload, opts)); }
  sendText(text) { this.sendFrame(0x1, Buffer.from(text, "utf8")); }
  sendBinary(bytes) { this.sendFrame(0x2, bytes); }
  sendPing(payload = Buffer.from("ping")) { this.sendFrame(0x9, payload); }
  sendClose(code = 1000, reason = "") {
    const r = Buffer.from(reason, "utf8");
    const p = Buffer.alloc(2 + r.length);
    p.writeUInt16BE(code, 0);
    r.copy(p, 2);
    this.sendFrame(0x8, p);
  }
  destroy() { this.socket.destroy(); }
}

async function rawUpgrade(port, path = "/ws", extraHeaders = {}) {
  const key = makeClientKey();
  const socket = net.createConnection({ host: "127.0.0.1", port });
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });

  const lines = [
    `GET ${path} HTTP/1.1`,
    `Host: 127.0.0.1:${port}`,
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Key: ${key}`,
    "Sec-WebSocket-Version: 13",
    ...Object.entries(extraHeaders).map(([k, v]) => `${k}: ${v}`),
    "",
    "",
  ];
  socket.write(lines.join("\r\n"));

  let raw = Buffer.alloc(0);
  const headerEnd = await new Promise((resolve, reject) => {
    const onData = (chunk) => {
      raw = Buffer.concat([raw, chunk]);
      const idx = raw.indexOf("\r\n\r\n");
      if (idx >= 0) {
        socket.off("data", onData);
        socket.off("error", reject);
        resolve(idx);
      }
    };
    socket.on("data", onData);
    socket.once("error", reject);
  });

  const headText = raw.subarray(0, headerEnd).toString("latin1");
  const rest = raw.subarray(headerEnd + 4);
  const status = Number(headText.split("\r\n")[0].split(" ")[1]);
  const headers = {};
  for (const line of headText.split("\r\n").slice(1)) {
    const sep = line.indexOf(":");
    if (sep > 0) headers[line.slice(0, sep).trim().toLowerCase()] = line.slice(sep + 1).trim();
  }

  return { status, headers, expectedAccept: expectedAccept(key), client: new RawWsClient(socket, rest) };
}

function parseClosePayload(payload) {
  if (payload.length < 2) return { code: 1005, reason: "" };
  return { code: payload.readUInt16BE(0), reason: payload.subarray(2).toString("utf8") };
}

function makeEchoHandler() {
  return (req, ctx) => {
    const pathname = req.url?.pathname ?? "/";
    if (pathname === "/ws") {
      return WebSocket_upgrade(ctx, req, async (c, ws) => {
        WsSocket_on_message(c, ws, (_ctx, text) => {
          if (text === "close-me") {
            WsSocket_close(ws, 1000, "bye");
            return;
          }
          WsSocket_send(ws, `echo:${text}`);
        });
        WsSocket_on_bytes(c, ws, (_ctx, u8) => WsSocket_send_bytes(ws, u8));
        WsSocket_on_close(c, ws, () => {});
      });
    }
    return Response_text(404, "Not Found");
  };
}

test("serveNode: text echo, binary echo, >65 KiB payload, fragmented msg + interleaved ping, close", async () => {
  const server = await serveNode({ fetch: makeEchoHandler(), port: 0, hostname: "127.0.0.1", signals: false });
  try {
    const res = await rawUpgrade(server.port, "/ws");
    assert.equal(res.status, 101);
    assert.equal(res.headers["sec-websocket-accept"], res.expectedAccept);

    const c = res.client;
    c.sendText("hello world");
    const f1 = await c.nextFrame();
    assert.equal(f1.opcode, 0x1);
    assert.equal(f1.payload.toString("utf8"), "echo:hello world");

    const bin = crypto.randomBytes(256);
    c.sendBinary(bin);
    const f2 = await c.nextFrame();
    assert.equal(f2.opcode, 0x2);
    assert.deepEqual(f2.payload, bin);

    const big = crypto.randomBytes(70 * 1024);
    c.sendBinary(big);
    const f3 = await c.nextFrame();
    assert.equal(f3.opcode, 0x2);
    assert.equal(f3.payload.length, big.length);
    assert.deepEqual(f3.payload, big);

    c.sendFrame(0x1, Buffer.from("part1-"), { fin: false });
    c.sendPing(Buffer.from("mid-frag"));
    const pong = await c.nextFrame();
    assert.equal(pong.opcode, 0xa);
    assert.equal(pong.payload.toString("utf8"), "mid-frag");

    c.sendFrame(0x0, Buffer.from("part2-"), { fin: false });
    c.sendFrame(0x0, Buffer.from("part3"), { fin: true });
    const f4 = await c.nextFrame();
    assert.equal(f4.opcode, 0x1);
    assert.equal(f4.payload.toString("utf8"), "echo:part1-part2-part3");

    c.sendText("close-me");
    const closeFrame = await c.nextFrame();
    assert.equal(closeFrame.opcode, 0x8);
    assert.deepEqual(parseClosePayload(closeFrame.payload), { code: 1000, reason: "bye" });

    c.destroy();
  } finally {
    await server.close();
  }
});

test("serveNode: rejects unmasked (1002), oversized (1009), invalid UTF-8 (1007)", async () => {
  const server = await serveNode({ fetch: makeEchoHandler(), port: 0, hostname: "127.0.0.1", signals: false });
  try {
    {
      const { status, client } = await rawUpgrade(server.port, "/ws");
      assert.equal(status, 101);
      client.sendFrame(0x1, Buffer.from("oops"), { masked: false });
      const f = await client.nextFrame();
      assert.equal(f.opcode, 0x8);
      assert.equal(parseClosePayload(f.payload).code, 1002);
      client.destroy();
    }
    {
      const { status, client } = await rawUpgrade(server.port, "/ws");
      assert.equal(status, 101);
      client.sendBinary(Buffer.alloc(1024 * 1024 + 16));
      const f = await client.nextFrame();
      assert.equal(f.opcode, 0x8);
      assert.equal(parseClosePayload(f.payload).code, 1009);
      client.destroy();
    }
    {
      const { status, client } = await rawUpgrade(server.port, "/ws");
      assert.equal(status, 101);
      client.sendFrame(0x1, Buffer.from([0xc3, 0x28]));
      const f = await client.nextFrame();
      assert.equal(f.opcode, 0x8);
      assert.equal(parseClosePayload(f.payload).code, 1007);
      client.destroy();
    }
  } finally {
    await server.close();
  }
});

test("serveNode: HTTP GET to WS route returns 426, upgrade to non-WS returns 404, shutdown sends 1001", async () => {
  const server = await serveNode({ fetch: makeEchoHandler(), port: 0, hostname: "127.0.0.1", signals: false });

  const httpRes = await fetch(`http://127.0.0.1:${server.port}/ws`);
  assert.equal(httpRes.status, 426);
  assert.equal(httpRes.headers.get("upgrade"), "websocket");

  const badUpgrade = await rawUpgrade(server.port, "/does-not-exist");
  assert.equal(badUpgrade.status, 404);
  badUpgrade.client.destroy();

  const goodUpgrade = await rawUpgrade(server.port, "/ws");
  assert.equal(goodUpgrade.status, 101);
  const closePromise = goodUpgrade.client.nextFrame();
  await server.close();
  const shutdownFrame = await closePromise;
  assert.equal(shutdownFrame.opcode, 0x8);
  assert.equal(parseClosePayload(shutdownFrame.payload).code, 1001);
  goodUpgrade.client.destroy();
});

test("createServerService: /api/ws bidirectional text + binary", async () => {
  let info;
  let resolveReady;
  const ready = new Promise((r) => { resolveReady = r; });
  const srv = createServerService({
    quiet: true,
    onListening: (i) => { info = i; resolveReady(); },
  });
  const done = srv.serve(
    {},
    async (ctx, req) => {
      if (req.url?.pathname === "/api/ws") {
        return WebSocket_upgrade(ctx, req, (c, ws) => {
          assert.equal(WsSocket_is_open(ws), true);
          WsSocket_on_message(c, ws, (_ctx, text) => WsSocket_send(ws, `api:${text}`));
          WsSocket_on_bytes(c, ws, (_ctx, u8) => WsSocket_send_bytes(ws, u8));
        });
      }
      return Response_text(404, "Not Found");
    },
    { tag: 1, _0: { port: { tag: 1, _0: 0 }, host: "127.0.0.1" } }
  );
  await ready;

  try {
    // Cross-site browser Origin must be rejected (CSWSH protection)
    const crossOrigin = await rawUpgrade(info.port, "/api/ws", { Origin: "https://evil.example" });
    assert.equal(crossOrigin.status, 403);
    crossOrigin.client.destroy();

    // Same-origin browser Origin must succeed
    const { status, client } = await rawUpgrade(info.port, "/api/ws", { Origin: `http://127.0.0.1:${info.port}` });
    assert.equal(status, 101);

    client.sendText("ping-api");
    const f1 = await client.nextFrame();
    assert.equal(f1.opcode, 0x1);
    assert.equal(f1.payload.toString("utf8"), "api:ping-api");

    const payload = Buffer.from([1, 2, 3, 4, 5]);
    client.sendBinary(payload);
    const f2 = await client.nextFrame();
    assert.equal(f2.opcode, 0x2);
    assert.deepEqual(f2.payload, payload);

    client.sendClose(1000, "done");
    const cf = await client.nextFrame();
    assert.equal(cf.opcode, 0x8);
    assert.equal(parseClosePayload(cf.payload).code, 1000);
    client.destroy();
  } finally {
    info.close();
    await done;
  }
});

if (typeof Bun !== "undefined") {
  test("serveBun: bidirectional text & binary using globalThis.WebSocket", async () => {
    const server = await serveBun({ fetch: makeEchoHandler(), port: 0, hostname: "127.0.0.1", signals: false });
    try {
      const ws = new globalThis.WebSocket(`ws://127.0.0.1:${server.port}/ws`);
      ws.binaryType = "arraybuffer";

      await new Promise((resolve, reject) => {
        ws.onopen = resolve;
        ws.onerror = reject;
      });

      const textReply = new Promise((resolve) => {
        ws.onmessage = (evt) => resolve(evt.data);
      });
      ws.send("bun-hello");
      assert.equal(await textReply, "echo:bun-hello");

      const bin = new Uint8Array([9, 8, 7, 6]);
      const binReply = new Promise((resolve) => {
        ws.onmessage = (evt) => resolve(new Uint8Array(evt.data));
      });
      ws.send(bin);
      assert.deepEqual(await binReply, bin);

      ws.close(1000, "done");
    } finally {
      await server.close();
    }
  });
}

test("createFetchHandler: mock WebSocketPair upgrade path (Cloudflare Workers)", async () => {
  const origPair = globalThis.WebSocketPair;

  class MockEndpoint extends EventTarget {
    constructor() { super(); this.accepted = false; this.closed = false; this.peer = null; }
    accept() { this.accepted = true; }
    send(data) {
      if (this.closed) throw new Error("closed");
      this.peer.dispatchEvent(new MessageEvent("message", { data }));
    }
    close(code = 1000, reason = "") {
      if (this.closed) return;
      this.closed = true;
      this.peer.closed = true;
      this.peer.dispatchEvent(Object.assign(new Event("close"), { code, reason }));
    }
  }

  let lastClient = null;
  globalThis.WebSocketPair = class MockWebSocketPair {
    constructor() {
      const client = new MockEndpoint();
      const server = new MockEndpoint();
      client.peer = server;
      server.peer = client;
      this[0] = client;
      this[1] = server;
      lastClient = client;
    }
  };

  try {
    const fetchHandler = createFetchHandler({
      fetch: (req, ctx) =>
        WebSocket_upgrade(ctx, req, (c, ws) => {
          WsSocket_on_message(c, ws, (_ctx, text) => WsSocket_send(ws, `edge:${text}`));
        }),
    });

    const req = new Request("https://example.com/ws", {
      headers: { Upgrade: "websocket" },
    });
    const res = await fetchHandler(req);
    assert.equal(res.status, 101);
    assert.ok(lastClient);
    assert.equal(lastClient.peer.accepted, true);

    const received = [];
    lastClient.addEventListener("message", (evt) => received.push(evt.data));
    lastClient.send("hi-cf");
    assert.deepEqual(received, ["edge:hi-cf"]);

    lastClient.close(1000, "ok");
  } finally {
    if (origPair === undefined) delete globalThis.WebSocketPair;
    else globalThis.WebSocketPair = origPair;
  }
});

test("realtime WS exports sanity check", () => {
  assert.equal(typeof WS_UPGRADE_SYM, "symbol");
  assert.equal(typeof acceptNodeWebSocket, "function");
  assert.equal(typeof acceptWebSocketPair, "function");
  assert.equal(typeof createBunWsHandlers, "function");
});

test("serveNode + createFetchHandler: CSWSH Origin validation and allowedWsOrigins", async () => {
  const srvDefault = await serveNode({ fetch: makeEchoHandler(), port: 0, hostname: "127.0.0.1", signals: false });
  const srvAllowlist = await serveNode({
    fetch: makeEchoHandler(),
    port: 0,
    hostname: "127.0.0.1",
    signals: false,
    allowedWsOrigins: ["https://trusted.example"],
  });

  try {
    // 1. Cross-origin, null, and non-http(s) Origin rejected with 403
    for (const badOrigin of ["https://evil.example", "null", "javascript:alert(1)", "file:///etc/passwd"]) {
      const r = await rawUpgrade(srvDefault.port, "/ws", { Origin: badOrigin });
      assert.equal(r.status, 403, `expected 403 for Origin: ${badOrigin}`);
      r.client.destroy();
    }

    // 2. Same-host Origin succeeds
    const sameRes = await rawUpgrade(srvDefault.port, "/ws", { Origin: `http://127.0.0.1:${srvDefault.port}` });
    assert.equal(sameRes.status, 101);
    sameRes.client.destroy();

    // 3. Explicit allowedWsOrigins allows listed origin and blocks unlisted
    const allowedRes = await rawUpgrade(srvAllowlist.port, "/ws", { Origin: "https://trusted.example" });
    assert.equal(allowedRes.status, 101);
    allowedRes.client.destroy();

    const deniedRes = await rawUpgrade(srvAllowlist.port, "/ws", { Origin: "https://evil.example" });
    assert.equal(deniedRes.status, 403);
    deniedRes.client.destroy();

    // 4. createFetchHandler rejects cross-origin WS upgrade with 403
    const origPair = globalThis.WebSocketPair;
    globalThis.WebSocketPair = class MockPair {
      constructor() {
        const ep = () => Object.assign(new EventTarget(), { accept() {}, send() {}, close() {} });
        this[0] = ep();
        this[1] = ep();
      }
    };
    try {
      const fh = createFetchHandler({
        fetch: (req, ctx) => WebSocket_upgrade(ctx, req, () => {}),
      });
      const rBad = await fh(new Request("https://app.example/ws", {
        headers: { Upgrade: "websocket", Origin: "https://evil.example" },
      }));
      assert.equal(rBad.status, 403);

      const rGood = await fh(new Request("https://app.example/ws", {
        headers: { Upgrade: "websocket", Origin: "https://app.example" },
      }));
      assert.equal(rGood.status, 101);
    } finally {
      if (origPair === undefined) delete globalThis.WebSocketPair;
      else globalThis.WebSocketPair = origPair;
    }
  } finally {
    await Promise.all([srvDefault.close(), srvAllowlist.close()]);
  }
});

test("realtime RFC 6455 hardening: fragment flood cap (1009), pipelined frames > maxRxBufferBytes, UTF-8 close truncation", async () => {
  const utf8Fatal = new TextDecoder("utf-8", { fatal: true });

  const srv = await serveNode({
    port: 0,
    hostname: "127.0.0.1",
    signals: false,
    fetch: (req, ctx) => {
      if (req.url?.pathname === "/ws-small") {
        return WebSocket_upgrade(
          ctx,
          req,
          (c, ws) => {
            WsSocket_on_message(c, ws, (_c, text) => {
              if (text === "close-utf8") {
                // 122 ASCII bytes + 4-byte emoji = 126 bytes (splits right across byte 123)
                WsSocket_close(ws, 1000, "a".repeat(122) + "😀extra");
                return;
              }
              WsSocket_send(ws, `ok:${text.length}`);
            });
          },
          { maxMessageBytes: 1024 }
        );
      }
      return Response_text(404, "Not Found");
    },
  });

  try {
    // 1. Continuation fragment flood (> 1024 0-byte continuation frames) closes with 1009
    {
      const { status, client } = await rawUpgrade(srv.port, "/ws-small");
      assert.equal(status, 101);
      const chunks = [encodeClientFrame(0x1, Buffer.alloc(0), { fin: false })];
      for (let i = 0; i < 1025; i++) {
        chunks.push(encodeClientFrame(0x0, Buffer.alloc(0), { fin: false }));
      }
      client.socket.write(Buffer.concat(chunks));
      const cf = await client.nextFrame();
      assert.equal(cf.opcode, 0x8);
      assert.equal(parseClosePayload(cf.payload).code, 1009);
      client.destroy();
    }

    // 2. Pipelined valid frames totaling > maxRxBufferBytes (80 * 1000B = 80 KiB > 66560B) all succeed
    {
      const { status, client } = await rawUpgrade(srv.port, "/ws-small");
      assert.equal(status, 101);
      const payload = "x".repeat(1000);
      const batch = [];
      for (let i = 0; i < 80; i++) {
        batch.push(encodeClientFrame(0x1, Buffer.from(payload, "utf8")));
      }
      client.socket.write(Buffer.concat(batch));
      for (let i = 0; i < 80; i++) {
        const f = await client.nextFrame();
        assert.equal(f.opcode, 0x1);
        assert.equal(f.payload.toString("utf8"), "ok:1000");
      }
      client.destroy();
    }

    // 3. Close reason truncation never splits a multi-byte UTF-8 codepoint at byte 123
    {
      const { status, client } = await rawUpgrade(srv.port, "/ws-small");
      assert.equal(status, 101);
      client.sendText("close-utf8");
      const cf = await client.nextFrame();
      assert.equal(cf.opcode, 0x8);
      assert.ok(cf.payload.length <= 125);
      const reasonBytes = cf.payload.subarray(2);
      const decoded = utf8Fatal.decode(reasonBytes);
      assert.equal(decoded, "a".repeat(122));
      client.destroy();
    }
  } finally {
    await srv.close();
  }
});

test("realtime async on_open race: buffers early frames and quick disconnects across Node, Bun handlers, and WebSocketPair", async () => {
  // 1. Node serveNode: async on_open awaits DB lookup (40ms) before attaching on_message & on_close
  let quickCloseReceived = null;
  let quickCloseResolve;
  const quickCloseDone = new Promise((r) => { quickCloseResolve = r; });

  const srv = await serveNode({
    port: 0,
    hostname: "127.0.0.1",
    signals: false,
    fetch: (req, ctx) => {
      if (req.url?.pathname === "/ws-slow-open") {
        return WebSocket_upgrade(ctx, req, async (c, ws) => {
          await new Promise((r) => setTimeout(r, 40));
          WsSocket_on_message(c, ws, (_c, msg) => WsSocket_send(ws, `delayed:${msg}`));
        });
      }
      if (req.url?.pathname === "/ws-slow-open-close") {
        return WebSocket_upgrade(ctx, req, async (c, ws) => {
          await new Promise((r) => setTimeout(r, 40));
          WsSocket_on_close(c, ws, (_c, code, reason) => {
            quickCloseReceived = { code, reason };
            quickCloseResolve();
          });
        });
      }
      if (req.url?.pathname === "/ws-await-msg") {
        return WebSocket_upgrade(ctx, req, async (c, ws) => {
          let resolveMsg;
          const gotMsg = new Promise((r) => { resolveMsg = r; });
          WsSocket_on_message(c, ws, (_c, msg) => {
            WsSocket_send(ws, `awaited:${msg}`);
            resolveMsg();
          });
          await gotMsg;
        });
      }
      return Response_text(404, "Not Found");
    },
  });

  try {
    // 1a. Early message sent immediately upon 101 arrives after async on_open finishes
    {
      const { status, client } = await rawUpgrade(srv.port, "/ws-slow-open");
      assert.equal(status, 101);
      client.sendText("early-bird");
      const reply = await client.nextFrame();
      assert.equal(reply.opcode, 0x1);
      assert.equal(reply.payload.toString("utf8"), "delayed:early-bird");
      client.destroy();
    }

    // 1b. Quick disconnect during async on_open still delivers on_close
    {
      quickCloseReceived = null;
      const { status, client } = await rawUpgrade(srv.port, "/ws-slow-open-close");
      assert.equal(status, 101);
      client.sendClose(1000, "bye-fast");
      await Promise.race([
        quickCloseDone,
        new Promise((_, rej) => setTimeout(() => rej(new Error("timed out waiting for quick on_close")), 2000)),
      ]);
      assert.deepEqual(quickCloseReceived, { code: 1000, reason: "bye-fast" });
      client.destroy();
    }

    // 1c. Awaiting a message inside async on_open after attaching on_message does NOT deadlock
    {
      const { status, client } = await rawUpgrade(srv.port, "/ws-await-msg");
      assert.equal(status, 101);
      client.sendText("ping-no-deadlock");
      const reply = await client.nextFrame();
      assert.equal(reply.payload.toString("utf8"), "awaited:ping-no-deadlock");
      client.destroy();
    }
  } finally {
    await srv.close();
  }

  // 2. createBunWsHandlers: buffers early messages and close during async on_open in FIFO order
  {
    const log = [];
    const handlers = createBunWsHandlers();
    const fakeBunWs = {
      data: {
        upgradeDesc: {
          ctx: undefined,
          onOpen: async (_c, ws) => {
            await new Promise((r) => setTimeout(r, 25));
            WsSocket_on_message(ws, (m) => log.push(`msg:${m}`));
            WsSocket_on_close(ws, (code, reason) => log.push(`close:${code}:${reason}`));
          },
        },
        wsHandle: null,
      },
      send() {},
      close() {},
      readyState: 1,
    };
    handlers.open(fakeBunWs);
    handlers.message(fakeBunWs, "first");
    handlers.message(fakeBunWs, "second");
    handlers.close(fakeBunWs, 1000, "done");
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(log, ["msg:first", "msg:second", "close:1000:done"]);
  }

  // 3. acceptWebSocketPair: buffers early messages and close during async on_open in FIFO order
  {
    const origPair = globalThis.WebSocketPair;
    let clientEp = null;
    class MockEndpoint extends EventTarget {
      constructor() { super(); this.peer = null; }
      accept() {}
      send(data) { this.peer.dispatchEvent(new MessageEvent("message", { data })); }
      close(code = 1000, reason = "") {
        this.peer.dispatchEvent(Object.assign(new Event("close"), { code, reason }));
      }
    }
    globalThis.WebSocketPair = class MockPair {
      constructor() {
        const c = new MockEndpoint();
        const s = new MockEndpoint();
        c.peer = s;
        s.peer = c;
        this[0] = c;
        this[1] = s;
        clientEp = c;
      }
    };
    try {
      const log = [];
      acceptWebSocketPair({
        ctx: undefined,
        onOpen: async (_c, ws) => {
          await new Promise((r) => setTimeout(r, 25));
          WsSocket_on_message(ws, (m) => log.push(`msg:${m}`));
          WsSocket_on_close(ws, (code, reason) => log.push(`close:${code}:${reason}`));
        },
      });
      clientEp.send("cf-1");
      clientEp.send("cf-2");
      clientEp.close(1000, "cf-done");
      await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(log, ["msg:cf-1", "msg:cf-2", "close:1000:cf-done"]);
    } finally {
      if (origPair === undefined) delete globalThis.WebSocketPair;
      else globalThis.WebSocketPair = origPair;
    }
  }
});

test("client WebSocket_connect: safe send before OPEN, on_open, is_open, on_bytes/send_bytes, on_error", async () => {
  const server = await serveNode({ fetch: makeEchoHandler(), port: 0, hostname: "127.0.0.1", signals: false });
  try {
    const ws = WebSocket_connect(`ws://127.0.0.1:${server.port}/ws`);
    // Before handshake completes, is_open is false and send returns false without throwing InvalidStateError
    assert.equal(WebSocket_is_open(ws), false);
    assert.equal(WebSocket_send(ws, "too-early"), false);
    assert.equal(WebSocket_send_bytes(ws, new Uint8Array([1, 2])), false);

    let opened = false;
    const openP = new Promise((resolve) => {
      WebSocket_on_open({}, ws, () => {
        opened = true;
        resolve();
      });
    });
    const textP = new Promise((resolve) => {
      WebSocket_on_message({}, ws, (_c, msg) => resolve(msg));
    });
    const bytesP = new Promise((resolve) => {
      WebSocket_on_bytes({}, ws, (_c, data) => resolve(data));
    });

    await openP;
    assert.equal(opened, true);
    assert.equal(WebSocket_is_open(ws), true);

    assert.equal(WebSocket_send(ws, "hi-client"), true);
    assert.equal(await textP, "echo:hi-client");

    const bin = new Uint8Array([9, 8, 7, 6]);
    assert.equal(WebSocket_send_bytes(ws, bin), true);
    assert.deepEqual(await bytesP, bin);

    WebSocket_close(ws, 1000, "done");
    assert.equal(WebSocket_is_open(ws), false);
    assert.equal(WebSocket_send(ws, "after-close"), false);

    // Mock error event fires on_error
    const origWS = globalThis.WebSocket;
    globalThis.WebSocket = class FakeErrWS extends EventTarget {
      readyState = 0;
      send() {}
      close() { this.readyState = 3; }
    };
    try {
      const errWs = WebSocket_connect("ws://127.0.0.1:1/ws");
      const errMsg = new Promise((resolve) => {
        WebSocket_on_error({}, errWs, (_c, msg) => resolve(msg));
      });
      errWs.socket.dispatchEvent(Object.assign(new Event("error"), { message: "boom" }));
      assert.equal(await errMsg, "boom");
      WebSocket_close(errWs);
    } finally {
      globalThis.WebSocket = origWS;
    }
  } finally {
    await server.close();
  }
});

test("Sse_channel (SseSink event/id/retry/comment/on_close) and EventSource_connect client", async () => {
  let closedCallbackFired = false;
  let sendAfterClose = true;
  const ac = new AbortController();

  const res = Sse_channel(
    { signal: ac.signal },
    async (ctx, sink) => {
      SseSink_on_close(ctx, sink, () => { closedCallbackFired = true; });
      assert.equal(SseSink_is_closed(sink), false);
      assert.equal(SseSink_send(sink, "plain"), true);
      assert.equal(
        SseSink_send_event(sink, {
          data: "hello",
          event: { tag: 1, _0: "chat" },
          id: { tag: 1, _0: "42" },
          retry: { tag: 1, _0: 2000 },
        }),
        true,
      );
      assert.equal(SseSink_comment(sink, "keep"), true);
      SseSink_close(sink);
      assert.equal(SseSink_is_closed(sink), true);
      sendAfterClose = SseSink_send(sink, "late");
    },
    { heartbeatMs: 0 },
  );

  assert.equal(res.status, 200);
  const reader = res.body._0.getReader();
  const dec = new TextDecoder();
  let full = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    full += dec.decode(value, { stream: true });
  }
  assert.ok(full.includes("data: plain\n\n"));
  assert.ok(full.includes("id: 42\nevent: chat\nretry: 2000\ndata: hello\n\n"));
  assert.ok(full.includes(": keep\n\n"));
  assert.equal(closedCallbackFired, true);
  assert.equal(sendAfterClose, false);

  // Sse_channel + SseSink_wait_closed keeps a pub/sub stream open until client aborts without polling
  let heldSink = null;
  let heldEnded = false;
  const subAc = new AbortController();
  const subRes = Sse_channel(
    { signal: subAc.signal },
    async (_ctx, sink) => {
      heldSink = sink;
      SseSink_send(sink, "initial");
      await SseSink_wait_closed(sink);
      heldEnded = true;
    },
    { heartbeatMs: 0 },
  );
  const subReader = subRes.body._0.getReader();
  const firstChunk = dec.decode((await subReader.read()).value);
  assert.equal(firstChunk, "data: initial\n\n");
  assert.equal(heldEnded, false);
  assert.equal(SseSink_send(heldSink, "pushed-later"), true);
  const secondChunk = dec.decode((await subReader.read()).value);
  assert.equal(secondChunk, "data: pushed-later\n\n");
  subAc.abort();
  const doneChunk = await subReader.read();
  assert.equal(doneChunk.done, true);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(heldEnded, true);
  assert.equal(SseSink_is_closed(heldSink), true);

  // Client EventSource_connect with mock EventSource
  const origES = globalThis.EventSource;
  let seenOpts = null;
  class FakeES extends EventTarget {
    constructor(url, opts) {
      super();
      this.url = url;
      this.readyState = 0;
      seenOpts = opts;
    }
    close() { this.readyState = 2; }
  }
  globalThis.EventSource = FakeES;
  try {
    const es = EventSource_connect("/api/events", true);
    assert.deepEqual(seenOpts, { withCredentials: true });
    assert.equal(EventSource_is_open(es), false);

    const log = [];
    EventSource_on_open({}, es, () => log.push("open"));
    EventSource_on_message({}, es, (_c, d) => log.push(`msg:${d}`));
    EventSource_on_event({}, es, "chat", (_c, d) => log.push(`chat:${d}`));
    EventSource_on_error({}, es, (_c, m) => log.push(`err:${m}`));

    es.source.readyState = 1;
    es.source.dispatchEvent(new Event("open"));
    assert.equal(EventSource_is_open(es), true);

    es.source.dispatchEvent(Object.assign(new Event("message"), { data: "m1" }));
    es.source.dispatchEvent(Object.assign(new Event("chat"), { data: "c1" }));
    es.source.dispatchEvent(Object.assign(new Event("error"), { message: "net" }));

    assert.deepEqual(log, ["open", "msg:m1", "chat:c1", "err:net"]);
    // Late onOpen microtask must not fire if readyState leaves OPEN before microtask executes
    let staleOpenFired = false;
    EventSource_on_open({}, es, () => { staleOpenFired = true; });
    es.source.readyState = 0; // reconnecting before microtask
    await Promise.resolve();
    assert.equal(staleOpenFired, false);
    EventSource_close(es);
    assert.equal(EventSource_is_open(es), false);
  } finally {
    if (origES === undefined) delete globalThis.EventSource;
    else globalThis.EventSource = origES;
  }
});
