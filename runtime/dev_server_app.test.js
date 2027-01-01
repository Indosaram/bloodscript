import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { startDevClient } from "./dev_client.js";
import { startDevServer } from "./dev_server.js";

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
