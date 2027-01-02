import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startDevClient } from "./dev_client.js";
import { startDevServer } from "./dev_server.js";

const RUNTIME_DIR = dirname(fileURLToPath(import.meta.url));

async function withProject(files, fn) {
  const dir = await mkdtemp(join(tmpdir(), "bls-dev-srv-app-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = join(dir, rel);
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, content);
    }
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function openSSE(url) {
  const events = [];
  const waiters = [];

  const notify = () => {
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i];
      const idx = events.findIndex((e, pos) => pos >= w.from && w.pred(e));
      if (idx >= 0) {
        waiters.splice(i, 1);
        clearTimeout(w.timer);
        w.resolve({ event: events[idx], index: idx });
      }
    }
  };

  const wsUrl = url.replace(/^http/, "ws") + "/@bls/ws";
  const ws = new WebSocket(wsUrl);
  const ready = new Promise((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("WebSocket failed to open")), { once: true });
  });
  ws.addEventListener("message", (ev) => {
    events.push(JSON.parse(String(ev.data)));
    notify();
  });

  function nextEvent(pred, { from = 0, timeoutMs = 8000 } = {}) {
    const idx = events.findIndex((e, pos) => pos >= from && pred(e));
    if (idx >= 0) return Promise.resolve({ event: events[idx], index: idx });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`timed out waiting for dev event; seen=${JSON.stringify(events)}`));
      }, timeoutMs);
      waiters.push({ from, pred, resolve, timer });
    });
  }

  return {
    ready,
    events,
    nextEvent,
    close() { ws.close(); },
  };
}

function createMinimalDom() {
  class FakeNode {
    constructor(tag) {
      this.tagName = tag ? tag.toUpperCase() : "#fragment";
      this.children = [];
      this.parentNode = null;
      this.shadowRoot = null;
      this.id = "";
      this.className = "";
      this.rel = "";
      this.href = "";
      this.type = "";
      this._text = "";
    }
    set textContent(v) { this.children = []; this._text = String(v); }
    get textContent() { return this.children.length ? this.children.map((c) => c.textContent).join("") : this._text; }
    appendChild(child) {
      if (child.tagName === "#fragment") {
        for (const c of child.children.slice()) this.appendChild(c);
        child.children = [];
        return child;
      }
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    remove() {
      if (!this.parentNode) return;
      const i = this.parentNode.children.indexOf(this);
      if (i >= 0) this.parentNode.children.splice(i, 1);
      this.parentNode = null;
    }
    attachShadow({ mode }) {
      const root = new FakeNode("#shadow");
      root.mode = mode;
      this.shadowRoot = root;
      return root;
    }
    addEventListener() {}
  }
  const findAll = (root, pred, out = []) => {
    if (!root) return out;
    if (pred(root)) out.push(root);
    for (const c of root.children) findAll(c, pred, out);
    return out;
  };
  const body = new FakeNode("body");
  const document = {
    body,
    documentElement: body,
    createElement: (tag) => new FakeNode(tag),
    createDocumentFragment: () => new FakeNode(null),
  };
  const window = { addEventListener() {}, removeEventListener() {} };
  return { document, window, findAll };
}

test("dev_client overlay uses external /@bls/overlay.css link for strict CSP and supports inline fallback", () => {
  const dom1 = createMinimalDom();
  const c1 = startDevClient({ WebSocket: null, document: dom1.document, window: dom1.window });
  try {
    c1.showCompileErrors([{ code: "E_TEST", message: "boom" }]);
    const root = c1.overlay.shadowRoot;
    const links = dom1.findAll(root, (n) => n.tagName === "LINK");
    const styles = dom1.findAll(root, (n) => n.tagName === "STYLE");
    assert.equal(links.length, 1);
    assert.equal(links[0].rel, "stylesheet");
    assert.equal(links[0].href, "/@bls/overlay.css");
    assert.equal(styles.length, 0);
  } finally {
    c1.close();
  }

  const dom2 = createMinimalDom();
  const c2 = startDevClient({ WebSocket: null, overlayCssUrl: null, document: dom2.document, window: dom2.window });
  try {
    c2.showCompileErrors([{ code: "E_TEST", message: "boom" }]);
    const root = c2.overlay.shadowRoot;
    assert.equal(dom2.findAll(root, (n) => n.tagName === "LINK").length, 0);
    assert.equal(dom2.findAll(root, (n) => n.tagName === "STYLE").length, 1);
  } finally {
    c2.close();
  }
});

test("managed app server: SSR, /app.js shim, /@bls/overlay.css, live public/, view hot-update + background SSR restart, server reload, crash and recovery", async () => {
  await withProject({
    "main.bls": "server v1",
    "app.blsx": "view v1",
    "public/style.css": "body { color: red; }",
    "public/api/trap.txt": "should never hide /api/",
  }, async (dir) => {
    const submitLog = join(dir, ".submits.log");
    const compiler = join(dir, ".app-server-compiler.mjs");
    await writeFile(compiler, `
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const outDir = join(process.cwd(), ".bls/dev/out");
const modDir = join(outDir, "modules");
const srvDir = join(outDir, "server");
const srvModDir = join(srvDir, "modules");
mkdirSync(modDir, { recursive: true });
mkdirSync(srvModDir, { recursive: true });
writeFileSync(join(srvDir, "package.json"), '{ "type": "module" }\\n');

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, changed } = JSON.parse(line);
  const mainSrc = readFileSync("main.bls", "utf8").trim();
  const appSrc = readFileSync("app.blsx", "utf8").trim();

  if (mainSrc.includes("COMPILE_ERROR") || appSrc.includes("COMPILE_ERROR")) {
    console.log(JSON.stringify({
      id,
      ok: false,
      entry: "modules/app.js",
      serverEntry: "server/main.js",
      serverChanged: false,
      written: [],
      removed: [],
      sources: ["main.bls", "app.blsx"],
      errors: [{ file: mainSrc.includes("COMPILE_ERROR") ? "main.bls" : "app.blsx", line: 1, column: 1, code: "E_TEST", message: "simulated compile error", frame: "" }],
      ms: 1,
    }));
    return;
  }

  const written = [];
  const mainChanged = changed.length === 0 || changed.includes("main.bls");
  const appChanged = changed.length === 0 || changed.includes("app.blsx");

  if (appChanged) {
    writeFileSync(join(modDir, "app.js"),
      'import * as $hot from "/runtime/hot.js";\\n$hot.module("/modules/app.js", { onlyViews: true });\\nexport const App = () => ' + JSON.stringify(appSrc) + ';\\n'
    );
    writeFileSync(join(srvModDir, "app.js"),
      'export const appLabel = ' + JSON.stringify(appSrc) + ';\\n'
    );
    writeFileSync(join(srvDir, "app.server.js"), [
      'import { appLabel } from "./modules/app.js";',
      'export function renderPage() { return "<!doctype html><div id=app>" + appLabel + "</div><script src=/app.js type=module></script>"; }',
    ].join("\\n") + "\\n");
    written.push("modules/app.js", "server/modules/app.js", "server/app.server.js");
  }

  if (mainChanged) {
    const serverCode = \`
import { createServer } from "node:http";
import { appendFileSync } from "node:fs";
import { renderPage } from "./app.server.js";
const port = Number(process.env.PORT);
const host = process.env.HOST || "127.0.0.1";
const mainLabel = \${JSON.stringify(mainSrc)};
const submitLog = ${JSON.stringify(submitLog)};
const srv = createServer(async (req, res) => {
  if (req.url === "/api/info") {
    res.writeHead(200, {
      "content-type": "application/json",
      "set-cookie": ["a=1; HttpOnly; Path=/", "b=2; SameSite=Lax; Path=/"],
    });
    res.end(JSON.stringify({ mainLabel, pid: process.pid, host: req.headers.host }));
    return;
  }
  if (req.url === "/api/trap.txt") {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("from-api");
    return;
  }
  if (req.url === "/api/crash") {
    process.stderr.write("intentional server crash\\\\n");
    process.exit(1);
  }
  if (req.method === "POST" && req.url === "/api/submit") {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString("utf8");
    appendFileSync(submitLog, body + "\\\\n");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ saved: body, mainLabel }));
    return;
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(renderPage() + "<!-- " + mainLabel + " -->");
});
const stop = () => { srv.close(() => process.exit(0)); setTimeout(() => process.exit(0), 100).unref(); };
process.on("SIGTERM", stop);
if (process.env.BLS_WATCH_STDIN === "1") {
  process.stdin.resume();
  process.stdin.once("end", stop);
  process.stdin.once("close", stop);
}
setTimeout(() => srv.listen(port, host), mainLabel.includes("SLOW") ? 100 : 0);
\`;
    writeFileSync(join(srvDir, "main.js"), serverCode);
    written.push("server/main.js");
  }

  console.log(JSON.stringify({
    id,
    ok: true,
    entry: "modules/app.js",
    serverEntry: "server/main.js",
    serverChanged: mainChanged || appChanged,
    written,
    removed: [],
    sources: ["main.bls", "app.blsx"],
    ms: 1,
  }));
}).on("close", () => process.exit(0));
`);

    const srv = await startDevServer({
      rootDir: dir,
      port: 0,
      compilerCmd: process.execPath,
      compilerArgs: [compiler],
      stdout: { write() {} },
      stderr: { write() {} },
    });

    const sse = openSSE(srv.url);
    try {
      await sse.ready;
      const { index: helloIdx } = await sse.nextEvent((e) => e.type === "hello");
      let cursor = helloIdx + 1;

      const page1 = await fetch(srv.url + "/");
      assert.equal(page1.status, 200);
      assert.match(await page1.text(), /view v1.*server v1/);

      const shim = await fetch(srv.url + "/app.js");
      assert.equal(shim.status, 200);
      const shimText = await shim.text();
      assert.match(shimText, /\/@bls\/client\.js\?build=/);
      assert.match(shimText, /\/modules\/app\.js/);

      const cssOverlay = await fetch(srv.url + "/@bls/overlay.css");
      assert.equal(cssOverlay.status, 200);
      assert.match(cssOverlay.headers.get("content-type"), /text\/css/);
      assert.match(await cssOverlay.text(), /\.panel\{/);

      const api1 = await fetch(srv.url + "/api/info");
      assert.equal(api1.status, 200);
      assert.deepEqual(api1.headers.getSetCookie(), ["a=1; HttpOnly; Path=/", "b=2; SameSite=Lax; Path=/"]);
      const info1 = await api1.json();
      assert.equal(info1.mainLabel, "server v1");
      assert.equal(info1.host, `${srv.host}:${srv.port}`);

      const css1 = await fetch(srv.url + "/style.css");
      assert.equal(css1.status, 200);
      assert.equal(await css1.text(), "body { color: red; }");
      const trap = await fetch(srv.url + "/api/trap.txt");
      assert.equal(trap.status, 200);
      assert.equal(await trap.text(), "from-api");

      const pidBeforeCss = srv.serverPid;
      await writeFile(join(dir, "public/style.css"), "body { color: blue; }");
      const pubReload = await sse.nextEvent((e) => e.type === "reload", { from: cursor });
      cursor = pubReload.index + 1;
      assert.equal(srv.serverPid, pidBeforeCss, "public/ edit must not restart app server");
      assert.equal(await (await fetch(srv.url + "/style.css")).text(), "body { color: blue; }");

      await writeFile(join(dir, "app.blsx"), "view v2");
      const upd = await sse.nextEvent((e) => e.type === "update", { from: cursor });
      cursor = upd.index + 1;
      assert.ok(upd.event.modules.some((m) => m.startsWith("/modules/app.js?v=")));
      const ssrDeadline = Date.now() + 5000;
      let sawV2 = false;
      while (Date.now() < ssrDeadline) {
        const html = await (await fetch(srv.url + "/")).text();
        if (html.includes("view v2")) { sawV2 = true; break; }
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(sawV2, true, "background app server restart should serve updated SSR HTML");

      const reloadP = sse.nextEvent((e) => e.type === "reload", { from: cursor });
      await writeFile(join(dir, "main.bls"), "server v2 SLOW");
      await new Promise((r) => setTimeout(r, 25));
      const postRes = await fetch(srv.url + "/api/submit", { method: "POST", body: "form-once" });
      assert.equal(postRes.status, 200);
      const reloadEv = await reloadP;
      cursor = reloadEv.index + 1;
      const submits = (await readFile(submitLog, "utf8")).trim().split("\n");
      assert.deepEqual(submits, ["form-once"]);

      await writeFile(join(dir, "main.bls"), "COMPILE_ERROR");
      const errEv = await sse.nextEvent((e) => e.type === "error", { from: cursor });
      cursor = errEv.index + 1;
      assert.equal((await fetch(srv.url + "/api/info")).status, 200);

      await writeFile(join(dir, "main.bls"), "server v3");
      const fixEv = await sse.nextEvent((e) => e.type === "reload", { from: cursor });
      cursor = fixEv.index + 1;
      assert.equal((await (await fetch(srv.url + "/api/info")).json()).mainLabel, "server v3");

      await fetch(srv.url + "/api/crash").catch(() => {});
      const crashEv = await sse.nextEvent((e) => e.type === "error", { from: cursor });
      cursor = crashEv.index + 1;
      assert.equal(crashEv.event.errors[0].code, "E_SERVER_CRASH");
      assert.equal((await fetch(srv.url + "/api/info")).status, 502);
      const crashPage = await fetch(srv.url + "/");
      assert.equal(crashPage.status, 502);
      assert.match(await crashPage.text(), /\/@bls\/client\.js/);

      await writeFile(join(dir, "main.bls"), "server v4");
      const recEv = await sse.nextEvent((e) => e.type === "reload", { from: cursor });
      cursor = recEv.index + 1;
      assert.equal((await (await fetch(srv.url + "/api/info")).json()).mainLabel, "server v4");

      const finalPid = srv.serverPid;
      assert.ok(finalPid);
      sse.close();
      await srv.close();
      let alive = true;
      try { process.kill(finalPid, 0); } catch { alive = false; }
      assert.equal(alive, false, "app server process must exit when dev server closes");
    } finally {
      sse.close();
      await srv.close();
    }
  });
});

test("managed app server: initial compile error returns 503 on /api and 500 overlay on /, then starts on fix", async () => {
  await withProject({ "main.bls": "COMPILE_ERROR" }, async (dir) => {
    const compiler = join(dir, ".init-err-compiler.mjs");
    await writeFile(compiler, `
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const srvDir = join(process.cwd(), ".bls/dev/out/server");
mkdirSync(srvDir, { recursive: true });
writeFileSync(join(srvDir, "package.json"), '{ "type": "module" }\\n');
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id } = JSON.parse(line);
  const src = readFileSync("main.bls", "utf8").trim();
  if (src.includes("COMPILE_ERROR")) {
    console.log(JSON.stringify({
      id, ok: false, entry: "", serverEntry: "server/main.js", serverChanged: false,
      written: [], removed: [], sources: ["main.bls"],
      errors: [{ file: "main.bls", line: 1, column: 1, code: "E_INIT", message: "initial error", frame: "" }],
      ms: 1,
    }));
    return;
  }
  writeFileSync(join(srvDir, "main.js"), \`
import { createServer } from "node:http";
const srv = createServer((req, res) => { res.writeHead(200); res.end("started-ok"); });
const stop = () => { srv.close(() => process.exit(0)); setTimeout(() => process.exit(0), 50).unref(); };
process.on("SIGTERM", stop);
if (process.env.BLS_WATCH_STDIN === "1") { process.stdin.resume(); process.stdin.once("end", stop); process.stdin.once("close", stop); }
srv.listen(Number(process.env.PORT), process.env.HOST || "127.0.0.1");
\`);
  console.log(JSON.stringify({
    id, ok: true, entry: "", serverEntry: "server/main.js", serverChanged: true,
    written: ["server/main.js"], removed: [], sources: ["main.bls"], ms: 1,
  }));
}).on("close", () => process.exit(0));
`);

    const srv = await startDevServer({
      rootDir: dir,
      port: 0,
      compilerCmd: process.execPath,
      compilerArgs: [compiler],
      stdout: { write() {} },
      stderr: { write() {} },
    });
    try {
      const apiRes = await fetch(srv.url + "/api/ping");
      assert.equal(apiRes.status, 503);
      const pageRes = await fetch(srv.url + "/");
      assert.equal(pageRes.status, 500);
      assert.match(await pageRes.text(), /\/@bls\/client\.js/);

      await writeFile(join(dir, "main.bls"), "ok");
      const deadline = Date.now() + 5000;
      let started = false;
      while (Date.now() < deadline) {
        const r = await fetch(srv.url + "/api/ping");
        if (r.status === 200 && (await r.text()) === "started-ok") { started = true; break; }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(started, true, "server should start automatically after fixing initial compile error");
    } finally {
      await srv.close();
    }
  });
});

test("managed routes server: /routes.client.js shim, SSR + /api proxy, view-only HMR update, and API reload", async () => {
  await withProject({
    "routes/index.blsx": "page v1",
    "routes/api/health.bls": "ok v1",
  }, async (dir) => {
    const compiler = join(dir, ".routes-compiler.mjs");
    await writeFile(compiler, `
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const outDir = join(process.cwd(), ".bls/dev/out");
const modDir = join(outDir, "modules");
const chunkDir = join(modDir, "route_chunks");
const modRoutesDir = join(modDir, "routes");
const srvDir = join(outDir, "server");
const srvRoutesDir = join(srvDir, "modules/routes");
const srvApiDir = join(srvRoutesDir, "api");
mkdirSync(chunkDir, { recursive: true });
mkdirSync(modRoutesDir, { recursive: true });
mkdirSync(srvApiDir, { recursive: true });
writeFileSync(join(srvDir, "package.json"), '{ "type": "module" }\\n');

let bootWritten = false;
let lastPageSrc = null;
let lastHealthSrc = null;

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, changed } = JSON.parse(line);
  const pageSrc = readFileSync("routes/index.blsx", "utf8").trim();
  const healthSrc = readFileSync("routes/api/health.bls", "utf8").trim();

  const written = [];
  const pageChanged = !bootWritten || pageSrc !== lastPageSrc;
  const apiChanged = !bootWritten || healthSrc !== lastHealthSrc;
  lastPageSrc = pageSrc;
  lastHealthSrc = healthSrc;

  if (pageChanged) {
    writeFileSync(join(modRoutesDir, "index.js"),
      'import * as $hot from "../../runtime/hot.js";\\n$hot.module("routes/index.blsx", { onlyViews: true });\\nexport const App = () => ' + JSON.stringify(pageSrc) + ';\\n'
    );
    writeFileSync(join(srvRoutesDir, "index.js"),
      'export const pageLabel = ' + JSON.stringify(pageSrc) + ';\\n'
    );
    written.push("modules/routes/index.js", "server/modules/routes/index.js");
  }

  if (apiChanged) {
    writeFileSync(join(srvApiDir, "health.js"),
      'export const healthLabel = ' + JSON.stringify(healthSrc) + ';\\n'
    );
    written.push("server/modules/routes/api/health.js");
  }

  if (!bootWritten) {
    bootWritten = true;
    writeFileSync(join(chunkDir, "0.js"), [
      'import * as viewMod from "../routes/index.js";',
      'export const Page = viewMod.App;',
      'export const Composed = Page;',
      'export default Composed;',
    ].join("\\n") + "\\n");
    writeFileSync(join(modDir, "routes.client.js"), [
      'import * as chunk_0 from "./route_chunks/0.js";',
      'export const routeManifest = [{ id: "/", pattern: "/", load: () => Promise.resolve(chunk_0) }];',
    ].join("\\n") + "\\n");
    writeFileSync(join(srvDir, "server.js"), \`
import { createServer } from "node:http";
import { pageLabel } from "./modules/routes/index.js";
import { healthLabel } from "./modules/routes/api/health.js";
if (process.env.BLS_WATCH_STDIN === "1") {
  let stopping = false;
  const stop = () => { if (!stopping) { stopping = true; process.emit("SIGTERM"); } };
  process.stdin.resume();
  process.stdin.once("end", stop);
  process.stdin.once("close", stop);
}
const srv = createServer((req, res) => {
  if (req.url === "/api/health") {
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end(healthLabel);
    return;
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end('<!doctype html><div id="app">' + pageLabel + '</div><script type="module" src="/routes.client.js"></script>');
});
const shutdown = () => { srv.close(() => process.exit(0)); setTimeout(() => process.exit(0), 100).unref(); };
process.on("SIGTERM", shutdown);
srv.listen(Number(process.env.PORT), process.env.HOST || "127.0.0.1");
\`);
    written.push("modules/route_chunks/0.js", "modules/routes.client.js", "server/server.js");
  }

  console.log(JSON.stringify({
    id,
    ok: true,
    entry: "modules/routes.client.js",
    serverEntry: "server/server.js",
    serverChanged: pageChanged || apiChanged,
    written,
    removed: [],
    sources: ["routes/index.blsx", "routes/api/health.bls"],
    ms: 1,
  }));
}).on("close", () => process.exit(0));
`);

    const srv = await startDevServer({
      rootDir: dir,
      port: 0,
      compilerCmd: process.execPath,
      compilerArgs: [compiler],
      stdout: { write() {} },
      stderr: { write() {} },
    });

    const sse = openSSE(srv.url);
    try {
      await sse.ready;
      const { index: helloIdx } = await sse.nextEvent((e) => e.type === "hello");
      let cursor = helloIdx + 1;

      const shim = await fetch(srv.url + "/routes.client.js");
      assert.equal(shim.status, 200);
      const shimText = await shim.text();
      assert.match(shimText, /import "\/@bls\/client\.js\?build=\d+";/);
      assert.match(shimText, /import "\/modules\/routes\.client\.js(?:\?v=\d+)?";/);
      assert.doesNotMatch(shimText, /\$entry\.App/);

      const subShim = await fetch(srv.url + "/sub/routes.client.js");
      assert.equal(subShim.status, 200);
      assert.match(await subShim.text(), /import "\/modules\/routes\.client\.js(?:\?v=\d+)?";/);

      const page1 = await fetch(srv.url + "/");
      assert.equal(page1.status, 200);
      assert.match(await page1.text(), /page v1/);

      const api1 = await fetch(srv.url + "/api/health");
      assert.equal(api1.status, 200);
      assert.equal(await api1.text(), "ok v1");

      await writeFile(join(dir, "routes/index.blsx"), "page v2");
      const upd = await sse.nextEvent((e) => e.type === "update", { from: cursor });
      cursor = upd.index + 1;
      assert.ok(upd.event.modules.some((m) => m.startsWith("/modules/routes/index.js?v=")));

      const chunkRes = await fetch(srv.url + "/modules/route_chunks/0.js");
      assert.equal(chunkRes.status, 200);
      assert.match(await chunkRes.text(), /\.\.\/routes\/index\.js\?v=[1-9]\d*/);

      const ssrDeadline = Date.now() + 5000;
      let sawV2 = false;
      while (Date.now() < ssrDeadline) {
        const html = await (await fetch(srv.url + "/")).text();
        if (html.includes("page v2")) { sawV2 = true; break; }
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(sawV2, true, "background server restart should serve updated SSR HTML");

      await writeFile(join(dir, "routes/api/health.bls"), "ok v2");
      const reloadEv = await sse.nextEvent((e) => e.type === "reload", { from: cursor });
      cursor = reloadEv.index + 1;
      const api2 = await fetch(srv.url + "/api/health");
      assert.equal(api2.status, 200);
      assert.equal(await api2.text(), "ok v2");

      const finalPid = srv.serverPid;
      assert.ok(finalPid);
      sse.close();
      await srv.close();
      let alive = true;
      try { process.kill(finalPid, 0); } catch { alive = false; }
      assert.equal(alive, false, "routes server process must exit when dev server closes");
    } finally {
      sse.close();
      await srv.close();
    }
  });
});

function rawUpgrade(port, path, headers = {}) {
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
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${key}`,
        "Sec-WebSocket-Version: 13",
      ];
      for (const [k, v] of Object.entries(headers)) {
        if (k === "Host") continue;
        lines.push(`${k}: ${v}`);
      }
      sock.write(`${lines.join("\r\n")}\r\n\r\n`);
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

function openWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const inbox = [];
    const waiters = [];
    let closedInfo = null;
    let closeResolve;
    const closed = new Promise((r) => { closeResolve = r; });

    ws.addEventListener("message", (ev) => {
      const msg = String(ev.data);
      if (waiters.length > 0) {
        waiters.shift()(msg);
      } else {
        inbox.push(msg);
      }
    });
    ws.addEventListener("close", (ev) => {
      closedInfo = { code: ev.code, reason: ev.reason };
      closeResolve(closedInfo);
    });
    ws.addEventListener("open", () => {
      resolve({
        ws,
        closed,
        send(text) { ws.send(text); },
        nextMessage(timeoutMs = 5000) {
          if (inbox.length > 0) return Promise.resolve(inbox.shift());
          return new Promise((res, rej) => {
            const t = setTimeout(() => rej(new Error("timed out waiting for WS message")), timeoutMs);
            waiters.push((msg) => { clearTimeout(t); res(msg); });
          });
        },
        close() { try { ws.close(); } catch {} },
      });
    }, { once: true });
    ws.addEventListener("error", () => reject(new Error(`WebSocket failed to open: ${url}`)), { once: true });
  });
}

test("managed app server proxies WebSocket upgrades (createServerService + WebSocket_upgrade), enforces Origin, and restarts without drain stall", async () => {
  await withProject({
    "main.bls": "v1",
  }, async (dir) => {
    const httpServerUrl = pathToFileURL(join(RUNTIME_DIR, "http_server.js")).href;
    const realtimeUrl = pathToFileURL(join(RUNTIME_DIR, "realtime.js")).href;
    const httpUrl = pathToFileURL(join(RUNTIME_DIR, "http.js")).href;

    const compiler = join(dir, ".ws-app-compiler.mjs");
    await writeFile(compiler, `
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const srvDir = join(process.cwd(), ".bls/dev/out/server");
mkdirSync(srvDir, { recursive: true });
writeFileSync(join(srvDir, "package.json"), '{ "type": "module" }\\n');
let lastSrc = null;
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id } = JSON.parse(line);
  const label = readFileSync("main.bls", "utf8").trim();
  const changed = label !== lastSrc;
  lastSrc = label;
  if (changed) {
    writeFileSync(join(srvDir, "main.js"), \`
import { createServerService } from ${JSON.stringify(httpServerUrl)};
import { WebSocket_upgrade, WsSocket_on_message, WsSocket_send } from ${JSON.stringify(realtimeUrl)};
import { Headers_get, Response_text } from ${JSON.stringify(httpUrl)};

const ac = new AbortController();
if (process.env.BLS_WATCH_STDIN === "1") {
  process.stdin.resume();
  process.stdin.once("end", () => ac.abort());
  process.stdin.once("close", () => ac.abort());
}
const label = \${JSON.stringify(label)};
const svc = createServerService({ signal: ac.signal, quiet: true });
await svc.serve(
  {},
  async (ctx, req) => {
    if (req.url.pathname === "/api/crash") {
      setTimeout(() => process.exit(1), 5);
      return Response_text(200, "bye");
    }
    if (req.url.pathname === "/api/ws") {
      const cookieOpt = Headers_get(req.headers, "cookie");
      const cookie = cookieOpt.tag === 1 ? cookieOpt._0 : "";
      const hostOpt = Headers_get(req.headers, "host");
      const host = hostOpt.tag === 1 ? hostOpt._0 : "";
      const room = new URLSearchParams(req.url.search).get("room") || "default";
      return WebSocket_upgrade(ctx, req, async (c, ws) => {
        WsSocket_send(ws, \\\`open:\\\${label}:\\\${room}:\\\${cookie}:\\\${host}\\\`);
        WsSocket_on_message(c, ws, (_c, msg) => {
          WsSocket_send(ws, \\\`\\\${label}:\\\${room}:\\\${msg}\\\`);
        });
      });
    }
    return Response_text(404, "not found");
  },
  {
    tag: 1,
    _0: {
      host: process.env.HOST || "127.0.0.1",
      port: { tag: 1, _0: Number(process.env.PORT) },
    },
  },
);
if (process.env.BLS_WATCH_STDIN === "1") process.exit(0);
\`);
  }
  console.log(JSON.stringify({
    id, ok: true, entry: "", serverEntry: "server/main.js", serverChanged: changed,
    written: changed ? ["server/main.js"] : [], removed: [], sources: ["main.bls"], ms: 1,
  }));
}).on("close", () => process.exit(0));
`);

    const srv = await startDevServer({
      rootDir: dir,
      port: 0,
      compilerCmd: process.execPath,
      compilerArgs: [compiler],
      appServerStopGraceMs: 2500,
      stdout: { write() {} },
      stderr: { write() {} },
    });

    const sse = openSSE(srv.url);
    try {
      await sse.ready;
      const { index: helloIdx } = await sse.nextEvent((e) => e.type === "hello");
      let cursor = helloIdx + 1;

      // 1. Bidirectional WebSocket through bls dev proxy
      const c1 = await openWs(`ws://127.0.0.1:${srv.port}/api/ws?room=alpha`);
      assert.equal(await c1.nextMessage(), `open:v1:alpha::127.0.0.1:${srv.port}`);
      c1.send("hello");
      assert.equal(await c1.nextMessage(), "v1:alpha:hello");

      // 2. Same-origin raw upgrade preserves Cookie, Host, and Origin
      const rawOk = await rawUpgrade(srv.port, "/api/ws?room=cookie-test", {
        Origin: `http://127.0.0.1:${srv.port}`,
        Cookie: "sid=tok42",
      });
      assert.equal(rawOk.status, 101);
      const expectedAccept = createHash("sha1")
        .update(rawOk.key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
        .digest("base64");
      assert.ok(rawOk.head.includes(`Sec-WebSocket-Accept: ${expectedAccept}`));
      const openText = await new Promise((resolve, reject) => {
        let rx = Buffer.from(rawOk.rest);
        const tryRead = () => {
          if (rx.length >= 2) {
            const len = rx[1] & 0x7f;
            if (rx.length >= 2 + len) {
              resolve(rx.subarray(2, 2 + len).toString("utf8"));
              return true;
            }
          }
          return false;
        };
        if (!tryRead()) {
          rawOk.sock.on("data", (d) => { rx = Buffer.concat([rx, d]); tryRead(); });
          rawOk.sock.once("error", reject);
        }
      });
      assert.equal(openText, `open:v1:cookie-test:sid=tok42:127.0.0.1:${srv.port}`);
      rawOk.sock.destroy();

      // 3. Cross-origin WS upgrade rejected with 403 by the managed app server
      const badOrigin = await rawUpgrade(srv.port, "/api/ws", { Origin: "https://evil.example" });
      assert.equal(badOrigin.status, 403);
      badOrigin.sock.destroy();

      // 4. Non-WS app route returns 404; internal /@bls/* stays 404
      const missingWs = await rawUpgrade(srv.port, "/api/missing", { Origin: `http://127.0.0.1:${srv.port}` });
      assert.equal(missingWs.status, 404);
      missingWs.sock.destroy();
      const internalWs = await rawUpgrade(srv.port, "/@bls/unknown", { Origin: `http://127.0.0.1:${srv.port}` });
      assert.equal(internalWs.status, 404);
      internalWs.sock.destroy();

      // 5. Editing main.bls while c1 is open restarts promptly (no 2.5s drain stall) and sends 1001
      const t0 = performance.now();
      await writeFile(join(dir, "main.bls"), "v2");
      const [closeInfo, reloadEv] = await Promise.all([
        c1.closed,
        sse.nextEvent((e) => e.type === "reload", { from: cursor }),
      ]);
      const restartMs = performance.now() - t0;
      cursor = reloadEv.index + 1;
      assert.equal(closeInfo.code, 1001);
      assert.ok(restartMs < 2000, `expected restart without waiting on stopGraceMs (2500ms), took ${restartMs.toFixed(0)}ms`);

      // Reconnect talks to v2
      const c2 = await openWs(`ws://127.0.0.1:${srv.port}/api/ws?room=beta`);
      assert.equal(await c2.nextMessage(), `open:v2:beta::127.0.0.1:${srv.port}`);
      c2.send("again");
      assert.equal(await c2.nextMessage(), "v2:beta:again");
      c2.close();
      await c2.closed;

      // 6. Crashed app server rejects WS upgrades with 502
      await fetch(srv.url + "/api/crash").catch(() => {});
      const crashEv = await sse.nextEvent((e) => e.type === "error", { from: cursor });
      cursor = crashEv.index + 1;
      assert.equal(crashEv.event.errors[0].code, "E_SERVER_CRASH");
      const crashedWs = await rawUpgrade(srv.port, "/api/ws", { Origin: `http://127.0.0.1:${srv.port}` });
      assert.equal(crashedWs.status, 502);
      crashedWs.sock.destroy();
    } finally {
      sse.close();
      await srv.close();
    }
  });
});

test("managed routes server (serveNode + WebSocket_upgrade) returns 503 on initial compile error, then proxies WebSockets and closes cleanly", async () => {
  await withProject({
    "routes/api/ws.bls": "COMPILE_ERROR",
  }, async (dir) => {
    const serverHttpUrl = pathToFileURL(join(RUNTIME_DIR, "server_http.js")).href;
    const realtimeUrl = pathToFileURL(join(RUNTIME_DIR, "realtime.js")).href;
    const httpUrl = pathToFileURL(join(RUNTIME_DIR, "http.js")).href;

    const compiler = join(dir, ".routes-ws-compiler.mjs");
    await writeFile(compiler, `
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const srvDir = join(process.cwd(), ".bls/dev/out/server");
mkdirSync(srvDir, { recursive: true });
writeFileSync(join(srvDir, "package.json"), '{ "type": "module" }\\n');
let lastSrc = null;
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id } = JSON.parse(line);
  const src = readFileSync("routes/api/ws.bls", "utf8").trim();
  const changed = src !== lastSrc;
  lastSrc = src;
  if (src.includes("COMPILE_ERROR")) {
    console.log(JSON.stringify({
      id, ok: false, entry: "", serverEntry: "server/server.js", serverChanged: false,
      written: [], removed: [], sources: ["routes/api/ws.bls"],
      errors: [{ file: "routes/api/ws.bls", line: 1, column: 1, code: "E_INIT", message: "bad ws route", frame: "" }],
      ms: 1,
    }));
    return;
  }
  if (changed) {
    writeFileSync(join(srvDir, "server.js"), \`
import { serveNode } from ${JSON.stringify(serverHttpUrl)};
import { WebSocket_upgrade, WsSocket_on_message, WsSocket_send } from ${JSON.stringify(realtimeUrl)};
import { Response_text } from ${JSON.stringify(httpUrl)};

const handle = await serveNode({
  hostname: process.env.HOST || "127.0.0.1",
  port: Number(process.env.PORT),
  fetch: async (req, ctx) => {
    if (req.url.pathname === "/api/ws") {
      return WebSocket_upgrade(ctx, req, async (c, ws) => {
        WsSocket_on_message(c, ws, (_c, msg) => { WsSocket_send(ws, "routes:" + msg); });
      });
    }
    return Response_text(404, "not found");
  },
});
const stop = () => { handle.close().then(() => process.exit(0), () => process.exit(1)); };
process.once("SIGTERM", stop);
if (process.env.BLS_WATCH_STDIN === "1") {
  process.stdin.resume();
  process.stdin.once("end", stop);
  process.stdin.once("close", stop);
}
\`);
  }
  console.log(JSON.stringify({
    id, ok: true, entry: "", serverEntry: "server/server.js", serverChanged: changed,
    written: changed ? ["server/server.js"] : [], removed: [], sources: ["routes/api/ws.bls"], ms: 1,
  }));
}).on("close", () => process.exit(0));
`);

    const srv = await startDevServer({
      rootDir: dir,
      port: 0,
      compilerCmd: process.execPath,
      compilerArgs: [compiler],
      stdout: { write() {} },
      stderr: { write() {} },
    });

    try {
      // 1. Initial compile error -> 503
      const initErr = await rawUpgrade(srv.port, "/api/ws", { Origin: `http://127.0.0.1:${srv.port}` });
      assert.equal(initErr.status, 503);
      initErr.sock.destroy();

      // 2. Fix route -> WS upgrade succeeds through serveNode
      await writeFile(join(dir, "routes/api/ws.bls"), "ok");
      const deadline = Date.now() + 5000;
      let client = null;
      while (Date.now() < deadline && !client) {
        try {
          client = await openWs(`ws://127.0.0.1:${srv.port}/api/ws`);
        } catch {
          await new Promise((r) => setTimeout(r, 30));
        }
      }
      assert.ok(client, "routes WebSocket should connect after fixing initial compile error");
      client.send("ping");
      assert.equal(await client.nextMessage(), "routes:ping");

      // 3. Closing dev server while WS is open terminates cleanly and kills child process
      const finalPid = srv.serverPid;
      assert.ok(finalPid);
      await srv.close();
      const closeInfo = await client.closed;
      assert.ok(closeInfo.code === 1001 || closeInfo.code === 1006);
      let alive = true;
      try { process.kill(finalPid, 0); } catch { alive = false; }
      assert.equal(alive, false, "routes server process must exit when dev server closes");
    } finally {
      await srv.close();
    }
  });
});

test("managed app server: open SSE does not stall restart, .env reloads live, custom publicDir serves live, and @import CSS bundles + watches partials", async () => {
  await withProject({
    ".env": "APP_LABEL=env-v1\n",
    "static/hello.txt": "static-v1",
    "src/tokens.css": ":root { --accent: red; }\n",
    "src/style.css": "@import \"./tokens.css\";\nbody { color: var(--accent); }\n",
    "main.bls": "v1",
  }, async (dir) => {
    const serverHttpUrl = pathToFileURL(join(RUNTIME_DIR, "server_http.js")).href;
    const realtimeUrl = pathToFileURL(join(RUNTIME_DIR, "realtime.js")).href;
    const httpUrl = pathToFileURL(join(RUNTIME_DIR, "http.js")).href;

    const compiler = join(dir, ".dx-compiler.mjs");
    await writeFile(compiler, `
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const srvDir = join(process.cwd(), ".bls/dev/out/server");
const cssDir = join(srvDir, "public/assets");
mkdirSync(cssDir, { recursive: true });
writeFileSync(join(srvDir, "package.json"), '{ "type": "module" }\\n');
let lastSrc = null;
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id } = JSON.parse(line);
  const label = readFileSync("main.bls", "utf8").trim();
  const changed = label !== lastSrc;
  lastSrc = label;
  const rawCss = readFileSync("src/style.css", "utf8");
  writeFileSync(join(cssDir, "style.css"), rawCss);
  if (changed) {
    writeFileSync(join(srvDir, "server.js"), \`
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serveNode } from ${JSON.stringify(serverHttpUrl)};
import { Sse_channel, SseSink_send } from ${JSON.stringify(realtimeUrl)};
import { Response_text } from ${JSON.stringify(httpUrl)};

const label = \${JSON.stringify(label)};
const handle = await serveNode({
  hostname: process.env.HOST || "127.0.0.1",
  port: Number(process.env.PORT),
  fetch: async (req, ctx) => {
    if (req.url.pathname === "/api/env") {
      return Response_text(200, label + ":" + (process.env.APP_LABEL || ""));
    }
    if (req.url.pathname === "/assets/style.css") {
      return Response_text(200, readFileSync(join(${JSON.stringify(join(dir, ".bls/dev/out/server/public/assets/style.css"))}), "utf8"));
    }
    if (req.url.pathname === "/api/events") {
      return Sse_channel(ctx, async (_c, sink) => {
        SseSink_send(sink, "connected:" + label);
        await new Promise((r) => {
          const sig = ctx.signal;
          if (sig?.aborted) r();
          else sig?.addEventListener("abort", r, { once: true });
        });
      });
    }
    return Response_text(404, "not found");
  },
});
const stop = () => { handle.close().then(() => process.exit(0), () => process.exit(1)); };
process.once("SIGTERM", stop);
if (process.env.BLS_WATCH_STDIN === "1") {
  process.stdin.resume();
  process.stdin.once("end", stop);
  process.stdin.once("close", stop);
}
\`);
  }
  console.log(JSON.stringify({
    id, ok: true, entry: "", serverEntry: "server/server.js", serverChanged: changed,
    written: changed ? ["server/server.js"] : [], removed: [],
    sources: ["main.bls", "src/style.css"],
    publicDir: "static",
    css: [{ src: "src/style.css", out: "server/public/assets/style.css" }],
    ms: 1,
  }));
}).on("close", () => process.exit(0));
`);

    const srv = await startDevServer({
      rootDir: dir,
      port: 0,
      compilerCmd: process.execPath,
      compilerArgs: [compiler],
      appServerStopGraceMs: 2500,
      stdout: { write() {} },
      stderr: { write() {} },
    });

    const devWs = openSSE(srv.url);
    try {
      await devWs.ready;
      const { index: helloIdx } = await devWs.nextEvent((e) => e.type === "hello");
      let cursor = helloIdx + 1;

      // 1. Custom publicDir ("static/") is served live
      const pub1 = await fetch(srv.url + "/hello.txt");
      assert.equal(pub1.status, 200);
      assert.equal(await pub1.text(), "static-v1");

      await writeFile(join(dir, "static/hello.txt"), "static-v2");
      const pubEv = await devWs.nextEvent((e) => e.type === "reload", { from: cursor });
      cursor = pubEv.index + 1;
      assert.equal(await (await fetch(srv.url + "/hello.txt")).text(), "static-v2");

      // 2. .env loaded on startup and live-reloaded on edit
      assert.equal(await (await fetch(srv.url + "/api/env")).text(), "v1:env-v1");
      await writeFile(join(dir, ".env"), "APP_LABEL=env-v2\n");
      const envEv = await devWs.nextEvent((e) => e.type === "reload", { from: cursor });
      cursor = envEv.index + 1;
      assert.equal(await (await fetch(srv.url + "/api/env")).text(), "v1:env-v2");

      // 3. @import CSS bundled via Bun and re-bundled when imported partial changes
      const css1 = await (await fetch(srv.url + "/assets/style.css")).text();
      assert.ok(css1.includes("--accent: red") || css1.includes("--accent:red"), `expected bundled tokens.css in: ${css1}`);
      await writeFile(join(dir, "src/tokens.css"), ":root { --accent: green; }\n");
      const cssEv = await devWs.nextEvent((e) => e.type === "reload", { from: cursor });
      cursor = cssEv.index + 1;
      const css2 = await (await fetch(srv.url + "/assets/style.css")).text();
      assert.ok(css2.includes("--accent: green") || css2.includes("--accent:green"), `expected updated tokens.css in: ${css2}`);

      // 4. Open SSE stream does NOT stall appServer.restart for stopGraceMs (2500ms)
      const sseRes = await fetch(srv.url + "/api/events");
      assert.equal(sseRes.status, 200);
      const reader = sseRes.body.getReader();
      const firstChunk = new TextDecoder().decode((await reader.read()).value);
      assert.ok(firstChunk.includes("data: connected:v1"));

      const t0 = performance.now();
      await writeFile(join(dir, "main.bls"), "v2");
      const reloadEv = await devWs.nextEvent((e) => e.type === "reload", { from: cursor });
      const restartMs = performance.now() - t0;
      cursor = reloadEv.index + 1;
      assert.ok(restartMs < 2000, `open SSE stream stalled restart (${restartMs.toFixed(0)}ms >= 2000ms)`);
      assert.equal(await (await fetch(srv.url + "/api/env")).text(), "v2:env-v2");
      await reader.cancel().catch(() => {});
    } finally {
      devWs.close();
      await srv.close();
    }
  });
});
