// Internal streaming HTTP reverse proxy used by dev_server.js for the managed app server.
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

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

function filterHeaders(rawHeaders, extraDrop) {
  const out = {};
  const drop = new Set(HOP_BY_HOP);
  if (extraDrop) {
    for (const h of extraDrop) drop.add(h.toLowerCase());
  }
  const conn = rawHeaders["connection"];
  if (typeof conn === "string") {
    for (const part of conn.split(",")) {
      const name = part.trim().toLowerCase();
      if (name) drop.add(name);
    }
  }
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (v === undefined) continue;
    if (drop.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

export function parseProxyTarget(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`invalid proxy URL \`${raw}\``);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(`proxy URL must use http:// or https://: \`${raw}\``);
  }
  return {
    protocol: u.protocol,
    hostname: u.hostname,
    port: u.port ? Number(u.port) : (u.protocol === "https:" ? 443 : 80),
    basePath: u.pathname === "/" ? "" : u.pathname.replace(/\/+$/, ""),
  };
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
    // Keep Host intact by default so Origin/Host CSRF checks match on localhost.
    if (opts.changeOrigin) {
      reqHeaders["host"] = target.port ? `${target.hostname}:${target.port}` : target.hostname;
    }

    const reqUrl = req.url || "/";
    const path = target.basePath ? target.basePath + reqUrl : reqUrl;
    const doRequest = target.protocol === "https:" ? httpsRequest : httpRequest;

    let finished = false;
    const done = () => {
      if (!finished) {
        finished = true;
        resolve();
      }
    };

    const upReq = doRequest({
      hostname: target.hostname,
      port: target.port,
      method: req.method,
      path,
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
