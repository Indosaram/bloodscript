// Internal streaming HTTP & WebSocket reverse proxy used by dev_server.js for the managed app server.
import { request } from "node:http";
import { connect } from "node:net";

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const PROTECTED_HEADERS = new Set([
  "authorization",
  "content-length",
  "content-security-policy",
  "content-type",
  "cookie",
  "host",
  "location",
  "origin",
  "referer",
  "set-cookie",
  "strict-transport-security",
  "vary",
  "www-authenticate",
  "x-content-type-options",
  "x-csrf-token",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-frame-options",
  "x-xsrf-token",
]);

function isProtectedHeader(lowerName) {
  return (
    PROTECTED_HEADERS.has(lowerName) ||
    lowerName.startsWith("sec-websocket-") ||
    lowerName.startsWith("sec-fetch-")
  );
}

function filterHeaders(rawHeaders) {
  const out = {};
  const drop = new Set(HOP_BY_HOP);
  const conn = rawHeaders["connection"];
  if (typeof conn === "string") {
    for (const part of conn.split(",")) {
      const name = part.trim().toLowerCase();
      if (name && !isProtectedHeader(name)) drop.add(name);
    }
  }
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (v === undefined) continue;
    if (drop.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

// Forward one HTTP request/response pair without buffering or retrying.
export function proxyHttp(req, res, target, opts = {}) {
  return new Promise((resolve) => {
    if (res.writableEnded || res.destroyed) {
      resolve();
      return;
    }

    const reqHeaders = filterHeaders(req.headers);
    const remoteAddr = req.socket?.remoteAddress || "127.0.0.1";
    reqHeaders["x-forwarded-for"] = reqHeaders["x-forwarded-for"]
      ? `${reqHeaders["x-forwarded-for"]}, ${remoteAddr}`
      : remoteAddr;
    reqHeaders["x-forwarded-proto"] = reqHeaders["x-forwarded-proto"] || "http";
    if (req.headers.host && !reqHeaders["x-forwarded-host"]) {
      reqHeaders["x-forwarded-host"] = req.headers.host;
    }
    // Host stays as it is, so that a comparison of Origin and Host in the app holds.

    let finished = false;
    const done = () => {
      if (!finished) {
        finished = true;
        resolve();
      }
    };

    const upReq = request({
      hostname: target.hostname,
      port: target.port,
      method: req.method,
      path: req.url || "/",
      headers: reqHeaders,
      agent: false,
    });

    const onClientClose = () => {
      if (!res.writableEnded) upReq.destroy();
      done();
    };
    const onReqError = () => {
      upReq.destroy();
      done();
    };

    const cleanup = () => {
      res.off("close", onClientClose);
      req.off("error", onReqError);
    };

    res.on("close", onClientClose);

    upReq.on("response", (upRes) => {
      const resHeaders = filterHeaders(upRes.headers);
      if (upRes.headers["set-cookie"]) {
        resHeaders["set-cookie"] = upRes.headers["set-cookie"];
      }
      const status = upRes.statusCode || 502;
      if (upRes.statusMessage) {
        res.writeHead(status, upRes.statusMessage, resHeaders);
      } else {
        res.writeHead(status, resHeaders);
      }
      res.flushHeaders?.();
      opts.onResponseHeaders?.(upRes);
      if (req.method === "HEAD") {
        upRes.resume();
        res.end();
        cleanup();
        done();
        return;
      }
      upRes.on("error", () => {
        if (!res.destroyed) res.destroy();
        cleanup();
        done();
      });
      upRes.on("end", () => {
        cleanup();
        done();
      });
      upRes.pipe(res);
    });

    upReq.on("error", (err) => {
      cleanup();
      if (res.writableEnded || res.destroyed) {
        done();
        return;
      }
      if (opts.onError) {
        opts.onError(err, req, res);
      } else if (!res.headersSent) {
        res.writeHead(502, {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-cache",
        });
        res.end(`Bad Gateway: ${err.message}\n`);
      } else {
        res.destroy();
      }
      done();
    });

    if (req.method === "GET" || req.method === "HEAD") {
      upReq.end();
    } else {
      req.on("error", onReqError);
      req.pipe(upReq);
    }
  });
}

const UPGRADE_DROP = new Set([
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
]);

function buildUpgradeRequestHead(req) {
  const method = String(req.method || "GET");
  const rawUrl = String(req.url || "/");
  if (/[\x00-\x20\x7f]/.test(method) || /[\x00-\x20\x7f]/.test(rawUrl)) {
    return null;
  }

  const pairs = [];
  if (Array.isArray(req.rawHeaders) && req.rawHeaders.length >= 2) {
    for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
      pairs.push([String(req.rawHeaders[i]), String(req.rawHeaders[i + 1])]);
    }
  } else if (req.headers && typeof req.headers === "object") {
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      if (Array.isArray(v)) {
        for (const item of v) pairs.push([k, String(item)]);
      } else {
        pairs.push([k, String(v)]);
      }
    }
  }

  const drop = new Set(UPGRADE_DROP);
  for (const [k, v] of pairs) {
    if (k.toLowerCase() !== "connection") continue;
    for (const part of v.split(",")) {
      const name = part.trim().toLowerCase();
      if (name && name !== "upgrade" && name !== "close" && name !== "connection" && !isProtectedHeader(name)) {
        drop.add(name);
      }
    }
  }

  const lines = [`${method} ${rawUrl} HTTP/1.1`];
  const xffParts = [];
  let hasXfp = false;
  let hasXfh = false;
  let hostVal = null;

  for (const [k, v] of pairs) {
    if (/[\r\n\0:]/.test(k) || /[\r\n\0]/.test(v)) continue;
    const lower = k.toLowerCase();
    if (drop.has(lower)) continue;
    if (lower === "connection") {
      const kept = [];
      for (const part of v.split(",")) {
        const trimmed = part.trim();
        const low = trimmed.toLowerCase();
        if (low === "upgrade" || low === "close") kept.push(trimmed);
      }
      if (kept.length > 0) lines.push(`${k}: ${kept.join(", ")}`);
      continue;
    }
    if (lower === "x-forwarded-for") {
      if (v.trim()) xffParts.push(v.trim());
      continue;
    }
    if (lower === "x-forwarded-proto") hasXfp = true;
    else if (lower === "x-forwarded-host") hasXfh = true;
    else if (lower === "host" && hostVal === null) hostVal = v;
    lines.push(`${k}: ${v}`);
  }

  const remoteAddr = req.socket?.remoteAddress || "127.0.0.1";
  xffParts.push(remoteAddr);
  lines.push(`x-forwarded-for: ${xffParts.join(", ")}`);
  if (!hasXfp) lines.push("x-forwarded-proto: http");
  const effectiveHost = hostVal || (typeof req.headers?.host === "string" ? req.headers.host : null);
  if (!hasXfh && effectiveHost && !/[\r\n\0]/.test(effectiveHost)) {
    lines.push(`x-forwarded-host: ${effectiveHost}`);
  }
  // Host stays as it is, so that a comparison of Origin and Host in the app holds.

  return `${lines.join("\r\n")}\r\n\r\n`;
}

function uncorkSocket(sock) {
  if (!sock || typeof sock.uncork !== "function") return;
  let n = 0;
  while (sock.writableCorked > 0 && n++ < 16) sock.uncork();
}

// Forward one HTTP Upgrade (e.g. WebSocket) over a raw TCP tunnel without buffering or retrying.
export function proxyUpgrade(req, clientSocket, head, target, opts = {}) {
  return new Promise((resolve) => {
    if (!clientSocket || clientSocket.destroyed || !clientSocket.writable) {
      opts.onUpstreamResponse?.();
      resolve();
      return;
    }
    // Bun may hand a reused keep-alive HTTP/1.1 socket to `upgrade` while still corked.
    uncorkSocket(clientSocket);

    const requestHead = buildUpgradeRequestHead(req);
    if (!requestHead) {
      try {
        clientSocket.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      } catch {
        clientSocket.destroy();
      }
      opts.onUpstreamResponse?.();
      resolve();
      return;
    }

    let finished = false;
    let upstreamResponded = false;
    let upEnded = false;
    let responseNotified = false;

    const notifyResponse = () => {
      if (!responseNotified) {
        responseNotified = true;
        opts.onUpstreamResponse?.();
      }
    };

    const rejectBadGateway = (err) => {
      if (opts.onError) {
        opts.onError(err, req, clientSocket);
      } else if (!clientSocket.destroyed && clientSocket.writable) {
        try {
          clientSocket.end(
            "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
          );
        } catch {
          clientSocket.destroy();
        }
      }
    };

    const done = () => {
      if (!finished) {
        finished = true;
        notifyResponse();
        resolve();
      }
    };

    const upSocket = connect({ host: target.hostname, port: target.port });
    clientSocket.setNoDelay?.(true);
    upSocket.setNoDelay?.(true);

    const onClientError = () => {
      if (!upSocket.destroyed) upSocket.destroy();
      done();
    };
    const onClientClose = () => {
      if (!upSocket.destroyed) upSocket.destroy();
      done();
    };

    const onUpError = (err) => {
      if (!finished && !upstreamResponded) {
        rejectBadGateway(err);
      } else if (upstreamResponded && !clientSocket.destroyed) {
        clientSocket.destroy();
      }
      done();
    };
    const onUpEnd = () => {
      upEnded = true;
    };
    const onUpClose = () => {
      if (!finished && !upstreamResponded) {
        rejectBadGateway(new Error("Upstream closed before responding"));
      } else if (upstreamResponded && !upEnded && !clientSocket.destroyed) {
        clientSocket.destroy();
      }
      done();
    };

    clientSocket.on("error", onClientError);
    clientSocket.on("close", onClientClose);
    upSocket.on("error", onUpError);
    upSocket.on("end", onUpEnd);
    upSocket.on("close", onUpClose);

    upSocket.once("connect", () => {
      if (finished || clientSocket.destroyed || !clientSocket.writable) {
        if (!upSocket.destroyed) upSocket.destroy();
        done();
        return;
      }
      uncorkSocket(clientSocket);
      upSocket.once("data", () => {
        upstreamResponded = true;
        notifyResponse();
      });
      upSocket.pipe(clientSocket);
      upSocket.write(requestHead);
      if (head && head.length > 0) {
        upSocket.write(head);
      }
      if (clientSocket.readableEnded) {
        upSocket.end();
      } else {
        clientSocket.pipe(upSocket);
        clientSocket.resume?.();
      }
    });
  });
}
