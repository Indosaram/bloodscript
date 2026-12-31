// HTTP for main.bls, on Node and Bun: the streamed page, the files that `bls build` wrote for the browser, and /api/.
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";

const TYPES = { js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8", wasm: "application/wasm", map: "application/json", svg: "image/svg+xml" };
// The only files anyone can ask for. style.css and icon.svg are beside this file, the others one directory up.
const FILES = new Map([
  ["/style.css", "./style.css"],
  ["/icon.svg", "./icon.svg"],
  ["/app.js", "../app.js"],
  ["/app.js.map", "../app.js.map"],
  ["/app.wasm", "../app.wasm"],
  ["/app.gc.wasm", "../app.gc.wasm"],
]);
const HEADERS = { "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" };
const MAX_BODY = 10_000;

const head = (nonce) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>Running log</title>
<meta name="description" content="Your runs, your weeks, and what they say about your next race.">
<link rel="icon" href="/icon.svg">
<link rel="stylesheet" href="/style.css">
<link rel="modulepreload" href="/app.js" nonce="${nonce}">
</head>
<body>
<div id="dialog"></div>
`;

async function body(req) {
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > MAX_BODY) return null;
    parts.push(part);
  }
  return new TextDecoder().decode(Buffer.concat(parts));
}

export async function serve(answer) {
  // Only a built program has a page; `bls test` runs without one.
  const { stream } = await import("../app.server.js");

  // While it renders, the page asks for /api/ without going through the network.
  const fetch = async (url, { method = "GET", body = "" } = {}) => {
    const r = await answer(method, url, body);
    return new Response(r.body, { status: r.status });
  };

  async function page(res) {
    const nonce = randomBytes(16).toString("base64");
    res.writeHead(200, {
      ...HEADERS,
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": `default-src 'none'; script-src 'self' 'nonce-${nonce}' 'wasm-unsafe-eval'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
    });
    res.write(head(nonce));
    const reader = stream({}, { services: { fetch }, nonce, script: "/app.js" }).getReader();
    res.on("close", () => reader.cancel());
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(value);
    }
    res.end("</body>\n</html>\n");
  }

  async function handle(req, res) {
    const path = new URL(req.url, "http://localhost").pathname;
    const send = (status, type, data) => res.writeHead(status, { ...HEADERS, "content-type": type }).end(data);
    if (path.startsWith("/api/")) {
      // Another site can send a form here but cannot set this header.
      if (req.method !== "GET" && req.headers["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin") return send(403, "text/plain", "");
      const text = await body(req);
      if (text === null) return send(413, "text/plain", "");
      const r = await answer(req.method, path, text);
      return send(r.status, r.status === 200 && r.body ? "application/json" : "text/plain; charset=utf-8", r.body);
    }
    if (req.method !== "GET" && req.method !== "HEAD") return send(405, "text/plain", "");
    if (path === "/") return page(res);
    const file = FILES.get(path);
    if (!file) return send(404, "text/plain", "There is nothing here.");
    send(200, TYPES[file.split(".").pop()], await readFile(new URL(file, import.meta.url)));
  }

  return new Promise((stopped, failed) => {
    const server = createServer((req, res) => {
      handle(req, res).catch((e) => {
        console.error(e);
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
    server.on("error", failed);
    server.on("close", stopped);
    server.listen(Number(process.env.PORT ?? 3000), "127.0.0.1", () => console.log(`http://localhost:${server.address().port}/`));
    for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => { server.close(); server.closeAllConnections(); });
  });
}
