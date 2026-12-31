// HTTP, static files, SSR streaming, and crypto for main.bls on Node and Bun.
import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { promisify } from "node:util";

const scryptAsync = promisify(scrypt);
const SCRYPT_LEN = 64;
const MAX_BODY = Number(process.env.BOARD_MAX_BODY ?? 65_536);
const BODY_TIMEOUT_MS = Number(process.env.BOARD_BODY_TIMEOUT_MS ?? 10_000);

const TYPES = {
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  wasm: "application/wasm",
  map: "application/json",
  svg: "image/svg+xml",
};

const FILES = new Map([
  ["/style.css", "./style.css"],
  ["/icon.svg", "./icon.svg"],
  ["/app.js", "../app.js"],
  ["/app.js.map", "../app.js.map"],
  ["/app.wasm", "../app.wasm"],
  ["/app.gc.wasm", "../app.gc.wasm"],
]);

const HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

export async function hash_password(password) {
  const salt = randomBytes(16).toString("hex");
  const key = await scryptAsync(password, salt, SCRYPT_LEN);
  return `${salt}:${Buffer.from(key).toString("hex")}`;
}

export async function verify_password(password, stored) {
  const at = stored.indexOf(":");
  if (at <= 0) return false;
  const salt = stored.slice(0, at);
  const expected = Buffer.from(stored.slice(at + 1), "hex");
  if (expected.length !== SCRYPT_LEN) return false;
  const actual = Buffer.from(await scryptAsync(password, salt, SCRYPT_LEN));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function new_token() {
  return randomBytes(32).toString("hex");
}

export function hash_token(token) {
  return createHash("sha256").update(token).digest("hex");
}

const head = (nonce) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>Team board</title>
<link rel="stylesheet" href="/style.css">
<link rel="modulepreload" href="/app.js" nonce="${nonce}">
</head>
<body>
<div id="dialog"></div>
`;

function readBody(req) {
  return new Promise((resolve) => {
    const parts = [];
    let size = 0;
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("aborted", onAbort);
      req.off("close", onClose);
      req.off("error", onAbort);
      resolve(outcome);
    };
    const timer = setTimeout(() => finish({ kind: "timeout" }), BODY_TIMEOUT_MS);
    const onData = (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        finish({ kind: "too_large" });
        return;
      }
      parts.push(chunk);
    };
    const onEnd = () => finish({ kind: "ok", text: new TextDecoder().decode(Buffer.concat(parts)) });
    const onAbort = () => finish({ kind: "aborted" });
    const onClose = () => { if (!req.complete) finish({ kind: "aborted" }); };
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("aborted", onAbort);
    req.on("close", onClose);
    req.on("error", onAbort);
  });
}

export async function serve(answer) {
  let stream = null;
  try {
    ({ stream } = await import("../app.server.js"));
  } catch {
    stream = null;
  }

  function send(res, status, type, data, extra = {}) {
    if (res.writableEnded || res.destroyed) return;
    const headers = { ...HEADERS, ...extra };
    if (status !== 204 && type) headers["content-type"] = type;
    res.writeHead(status, headers);
    res.end(status === 204 ? undefined : data);
  }

  async function renderPage(req, res) {
    if (!stream) return send(res, 404, "text/plain; charset=utf-8", "Page bundle is not built.");
    const cookie = String(req.headers.cookie ?? "");
    const host = String(req.headers.host ?? "localhost");
    const fetch = async (url, { method = "GET", body = "" } = {}) => {
      const parsed = new URL(url, "http://localhost");
      const r = await answer({
        method,
        path: parsed.pathname,
        query: parsed.search.startsWith("?") ? parsed.search.slice(1) : "",
        body,
        cookie,
        sec_fetch_site: "same-origin",
        origin: "",
        host,
      });
      return new Response(r.body, { status: r.status });
    };
    const nonce = randomBytes(16).toString("base64");
    res.writeHead(200, {
      ...HEADERS,
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": `default-src 'none'; script-src 'self' 'nonce-${nonce}' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
    });
    res.write(head(nonce));
    const reader = stream({ initial_url: req.url ?? "/" }, { services: { fetch }, nonce, script: "/app.js" }).getReader();
    res.on("close", () => reader.cancel());
    for (;;) {
      const { done, value } = await reader.read();
      if (done || res.destroyed) break;
      res.write(value);
    }
    if (!res.destroyed) res.end("</body>\n</html>\n");
  }

  async function handle(req, res) {
    const parsed = new URL(req.url ?? "/", "http://localhost");
    const path = parsed.pathname;
    const query = parsed.search.startsWith("?") ? parsed.search.slice(1) : "";
    if (path.startsWith("/api/")) {
      const body = await readBody(req);
      if (body.kind === "aborted") {
        if (!res.destroyed) res.destroy();
        return;
      }
      if (body.kind === "timeout") {
        send(res, 408, "text/plain; charset=utf-8", "Request timed out.", { connection: "close" });
        req.destroy();
        return;
      }
      if (body.kind === "too_large") {
        send(res, 413, "text/plain; charset=utf-8", "Request body is too large.", { connection: "close" });
        req.destroy();
        return;
      }
      const r = await answer({
        method: req.method ?? "GET",
        path,
        query,
        body: body.text,
        cookie: String(req.headers.cookie ?? ""),
        sec_fetch_site: String(req.headers["sec-fetch-site"] ?? ""),
        origin: String(req.headers.origin ?? ""),
        host: String(req.headers.host ?? ""),
      });
      if (res.destroyed) return;
      const extra = r.set_cookie ? { "set-cookie": r.set_cookie } : {};
      return send(res, r.status, r.content_type, r.body, extra);
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      return send(res, 405, "text/plain; charset=utf-8", "Method not allowed.");
    }
    if (path === "/favicon.ico") {
      return send(res, 204, "", "");
    }
    const file = FILES.get(path);
    if (file) {
      try {
        const data = await readFile(new URL(file, import.meta.url));
        return send(res, 200, TYPES[file.split(".").pop()], data);
      } catch {
        return send(res, 404, "text/plain; charset=utf-8", "There is nothing here.");
      }
    }
    return renderPage(req, res);
  }

  return new Promise((stopped, failed) => {
    const server = createServer((req, res) => {
      handle(req, res).catch((e) => {
        console.error(e);
        if (!res.headersSent && !res.destroyed) {
          send(res, 500, "text/plain; charset=utf-8", "Something went wrong on the server.");
        } else if (!res.destroyed) {
          res.end();
        }
      });
    });
    server.headersTimeout = BODY_TIMEOUT_MS;
    server.requestTimeout = BODY_TIMEOUT_MS * 2;
    server.on("error", failed);
    server.on("close", stopped);
    server.listen(Number(process.env.PORT ?? 3000), "127.0.0.1", () => {
      console.log(`http://127.0.0.1:${server.address().port}/`);
    });
    for (const signal of ["SIGINT", "SIGTERM"]) {
      process.once(signal, () => {
        server.close();
        server.closeAllConnections();
      });
    }
  });
}
