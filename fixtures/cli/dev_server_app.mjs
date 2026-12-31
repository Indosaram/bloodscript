// Multi-browser end-to-end test for managed app server support in `bls dev`:
// 1. Hot refresh keeps signal + DOM state on an SSR page (plus live public/ CSS without restart)
// 2. Error overlay shows and styles cleanly under strict CSP (style-src 'self', zero CSP violations)
// 3. A form POST sent during a server restart arrives exactly once
// 4. A server crash shows in the overlay and the next save recovers
// 5. 100 saves in a row leave exactly one server process
//
// Usage: node fixtures/cli/dev_server_app.mjs [--browser chromium|webkit|firefox|all]
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { launch } from "../../scripts/browser.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");

const argv = process.argv.slice(2);
let browserArg = process.env.BLS_BROWSER ?? "all";
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--browser" && argv[i + 1]) browserArg = argv[++i];
}
const browsers = browserArg === "all" ? ["chromium", "webkit", "firefox"] : [browserArg];

function freePort() {
  return new Promise((ok, fail) => {
    const s = createServer();
    s.once("error", fail);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => ok(port));
    });
  });
}

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function copyRuntimeFiles(destDir) {
  await mkdir(destDir, { recursive: true });
  const srcDir = join(repoRoot, "runtime");
  const files = await readdir(srcDir);
  await Promise.all(
    files
      .filter((f) => f.endsWith(".js") && !f.endsWith(".test.js"))
      .map((f) => copyFile(join(srcDir, f), join(destDir, f)))
  );
}

// Writes a stand-in compiler speaking the `bls dev-compile` JSON-lines protocol with serverEntry/serverChanged.
async function writeStandInCompiler(workDir, pidLogPath, submitLogPath) {
  const compilerPath = join(workDir, ".standin-compiler.mjs");
  const code = `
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

const PID_LOG = ${JSON.stringify(pidLogPath)};
const SUBMIT_LOG = ${JSON.stringify(submitLogPath)};

function parseMeta(text) {
  const obj = {};
  for (const line of text.split("\\n")) {
    const idx = line.indexOf("=");
    if (idx > 0) obj[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return obj;
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, changed } = JSON.parse(line);
  const mainRaw = readFileSync("main.bls", "utf8");
  const appRaw = readFileSync("app.blsx", "utf8");

  if (mainRaw.includes("COMPILE_ERROR") || appRaw.includes("COMPILE_ERROR")) {
    const badFile = appRaw.includes("COMPILE_ERROR") ? "app.blsx" : "main.bls";
    console.log(JSON.stringify({
      id,
      ok: false,
      entry: "modules/app.js",
      serverEntry: "server/main.js",
      serverChanged: false,
      written: [],
      removed: [],
      sources: ["main.bls", "app.blsx"],
      errors: [{
        file: badFile,
        line: 1,
        column: 1,
        code: "E_SYNTAX",
        message: "unexpected token in " + badFile,
        frame: "1 | COMPILE_ERROR\\n  | ^^^^^^^^^^^^^",
      }],
      ms: 1,
    }));
    return;
  }

  const mainMeta = parseMeta(mainRaw);
  const appMeta = parseMeta(appRaw);
  const heading = appMeta.heading || "Hello SSR";
  const version = mainMeta.version || "v1";
  const delayMs = Number(mainMeta.delay || "0");
  const crashOnBoot = mainMeta.crash === "boot";

  const written = [];
  const mainChanged = changed.length === 0 || changed.includes("main.bls");
  const appChanged = changed.length === 0 || changed.includes("app.blsx");

  if (appChanged) {
    const tplHtml = '<main><h1 id="heading">' + heading + '</h1><p>Count: <span id="count"> </span></p><button id="inc" type="button">Inc</button><input id="note" type="text"><form id="submit-form" method="post" action="/api/submit"><input id="token-input" name="token" type="text" value="tok-initial"><button id="submit-btn" type="submit">Send</button></form></main>';
    const browserApp = [
      'import * as $ from "/runtime/index.js";',
      'import * as $hot from "/runtime/hot.js";',
      '$hot.module("/modules/app.js", { onlyViews: true });',
      'const $t0 = $.template(' + JSON.stringify(tplHtml) + ', true);',
      'export const App = $hot.view("/modules/app.js#App", (ctx) => {',
      '  const count = $hot.signal("count", () => 0, "i32");',
      '  return (parent, before) => {',
      '    const _0 = $.open($t0);',
      '    const _count = _0.querySelector("#count");',
      '    const _inc = _0.querySelector("#inc");',
      '    const _t = $.textIn(_count);',
      '    $.render(() => $.text(_t, String(count.get())));',
      '    $.on(_inc, "click", () => count.set(count.get() + 1), ctx);',
      '    $.close(_0, _0, parent, before);',
      '  };',
      '});',
    ].join("\\n") + "\\n";
    writeFileSync(join(modDir, "app.js"), browserApp);

    const serverApp = [
      'import { textOut } from "../runtime/html.js";',
      'export const HEADING = ' + JSON.stringify(heading) + ';',
      'export function App() {',
      '  return (out) => {',
      '    out.push(' + JSON.stringify('<main><h1 id="heading">') + ' + textOut(HEADING) + ' + JSON.stringify('</h1><p>Count: <span id="count">0</span></p><button id="inc" type="button">Inc</button><input id="note" type="text"><form id="submit-form" method="post" action="/api/submit"><input id="token-input" name="token" type="text" value="tok-initial"><button id="submit-btn" type="submit">Send</button></form></main>') + ');',
      '  };',
      '}',
    ].join("\\n") + "\\n";
    writeFileSync(join(srvModDir, "app.js"), serverApp);

    const appServerJs = [
      'import { renderToString } from "./runtime/html.js";',
      'import { App } from "./modules/app.js";',
      'export function renderApp(nonce) {',
      '  const body = renderToString(App, { std$Clock: { now_ms: () => Date.now() } }, {}, { id: "app" });',
      '  return ' + JSON.stringify('<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/style.css"></head><body>') + ' + body + ' + JSON.stringify('<script nonce="') + ' + nonce + ' + JSON.stringify('">import("/app.js")</script></body></html>') + ';',
      '}',
    ].join("\\n") + "\\n";
    writeFileSync(join(srvDir, "app.server.js"), appServerJs);
    written.push("modules/app.js", "server/modules/app.js", "server/app.server.js");
  }

  if (mainChanged) {
    const serverMain = [
      'import { randomBytes } from "node:crypto";',
      'import { appendFileSync } from "node:fs";',
      'import { createServer } from "node:http";',
      'import { renderApp } from "./app.server.js";',
      'const PORT = Number(process.env.PORT);',
      'const HOST = process.env.HOST || "127.0.0.1";',
      'const VERSION = ' + JSON.stringify(version) + ';',
      'const DELAY_MS = ' + String(delayMs) + ';',
      'const CRASH_ON_BOOT = ' + JSON.stringify(crashOnBoot) + ';',
      'function makeCsp(nonce) {',
      '  return ["default-src \\x27none\\x27", "script-src \\x27self\\x27 \\x27nonce-" + nonce + "\\x27 \\x27wasm-unsafe-eval\\x27", "style-src \\x27self\\x27", "connect-src \\x27self\\x27", "img-src \\x27self\\x27", "form-action \\x27self\\x27", "base-uri \\x27none\\x27", "frame-ancestors \\x27none\\x27"].join("; ");',
      '}',
      'appendFileSync(' + JSON.stringify(PID_LOG) + ', String(process.pid) + String.fromCharCode(10));',
      'if (CRASH_ON_BOOT) {',
      '  process.stderr.write("boot failure in main.bls" + String.fromCharCode(10));',
      '  process.exit(1);',
      '}',
      'const srv = createServer(async (req, res) => {',
      '  if (req.url === "/api/info") {',
      '    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-cache" });',
      '    res.end(JSON.stringify({ version: VERSION, pid: process.pid }));',
      '    return;',
      '  }',
      '  if (req.url === "/api/crash") {',
      '    process.stderr.write("unhandled crash in /api/crash" + String.fromCharCode(10));',
      '    process.exit(1);',
      '  }',
      '  if (req.method === "POST" && req.url === "/api/submit") {',
      '    const chunks = [];',
      '    for await (const c of req) chunks.push(c);',
      '    const body = Buffer.concat(chunks).toString("utf8");',
      '    appendFileSync(' + JSON.stringify(SUBMIT_LOG) + ', body + String.fromCharCode(10));',
      '    const nonce = randomBytes(12).toString("base64");',
      '    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": makeCsp(nonce) });',
      '    res.end(' + JSON.stringify('<!doctype html><div id="submitted">') + ' + body + " (" + VERSION + ")</div>");',
      '    return;',
      '  }',
      '  const nonce = randomBytes(12).toString("base64");',
      '  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": makeCsp(nonce), "cache-control": "no-cache" });',
      '  res.end(renderApp(nonce));',
      '});',
      'const stop = () => { srv.close(() => process.exit(0)); setTimeout(() => process.exit(0), 100).unref(); };',
      'process.on("SIGTERM", stop);',
      'if (process.env.BLS_WATCH_STDIN === "1") {',
      '  process.stdin.resume();',
      '  process.stdin.once("end", stop);',
      '  process.stdin.once("close", stop);',
      '}',
      'setTimeout(() => srv.listen(PORT, HOST), DELAY_MS);',
    ].join("\\n") + "\\n";
    writeFileSync(join(srvDir, "main.js"), serverMain);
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
`;
  await writeFile(compilerPath, code);
  return compilerPath;
}

function startDevServerProcess(workDir, compilerPath, port) {
  const devServerPath = join(repoRoot, "runtime/dev_server.js");
  const child = spawn("bun", [
    devServerPath,
    "--root", workDir,
    "--host", "127.0.0.1",
    "--port", String(port),
    "--compiler", process.execPath,
    "--compiler-args", JSON.stringify([compilerPath]),
  ], {
    cwd: workDir,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d; });
  const ready = new Promise((ok, fail) => {
    const onData = (d) => {
      stdout += d;
      const m = (stdout + stderr).match(/http:\/\/127\.0\.0\.1:\d+\/?/);
      if (m) {
        child.stdout.off("data", onData);
        child.stderr.off("data", onData);
        ok(m[0].replace(/\/$/, ""));
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("exit", (code) => fail(new Error(`dev_server exited (${code})\n${stdout}\n${stderr}`)));
  });
  async function stop() {
    if (child.exitCode !== null || child.killed) return;
    child.removeAllListeners("exit");
    const closed = new Promise((ok) => child.once("close", ok));
    child.kill("SIGTERM");
    await closed;
  }
  return { child, ready, stop, getStderr: () => stderr };
}

async function waitFor(fn, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timeout waiting for ${label}${lastErr ? `: ${lastErr.message}` : ""}`);
}

async function runSuite(engine) {
  const workDir = await mkdtemp(join(tmpdir(), `bls-dev-app-${engine}-`));
  const outDir = join(workDir, ".bls/dev/out");
  await copyRuntimeFiles(join(outDir, "runtime"));
  await copyRuntimeFiles(join(outDir, "server/runtime"));
  await mkdir(join(workDir, "public"), { recursive: true });
  await writeFile(join(workDir, "public/style.css"), "body { background-color: rgb(250, 250, 250); }\n");
  await writeFile(join(workDir, "app.blsx"), "heading=Hello SSR v1\n");
  await writeFile(join(workDir, "main.bls"), "version=v1\ndelay=0\n");

  const pidLog = join(workDir, ".pids.log");
  const submitLog = join(workDir, ".submits.log");
  const compilerPath = await writeStandInCompiler(workDir, pidLog, submitLog);
  const port = await freePort();
  const srv = startDevServerProcess(workDir, compilerPath, port);

  process.env.BLS_BROWSER = engine;
  const browser = await launch();

  try {
    const baseUrl = await srv.ready;
    const context = await browser.newContext();
    const page = await context.newPage();

    const pageErrors = [];
    const consoleErrors = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.addInitScript(() => {
      window.__cspViolations = [];
      document.addEventListener("securitypolicyviolation", (e) => {
        window.__cspViolations.push({
          directive: e.violatedDirective,
          blockedURI: e.blockedURI,
        });
      });
    });

    // 1. Hot refresh keeps state on a page rendered by the server
    const nav = await page.goto(baseUrl + "/", { waitUntil: "load" });
    const initialHtml = await page.content();
    assert.equal(nav.status(), 200, `${engine}: GET / failed (${nav.status()}): ${srv.getStderr()}`);
    assert.match(initialHtml, /id="heading"/, `${engine}: missing #heading in HTML:\n${initialHtml}\npageErrors=${JSON.stringify(pageErrors)}\nconsoleErrors=${JSON.stringify(consoleErrors)}\nstderr=${srv.getStderr()}`);
    await page.evaluate(() => { window.__pageToken = "same-doc-instance"; });
    assert.equal(await page.textContent("#heading"), "Hello SSR v1");

    // Click Inc 3 times (signal state) and type into #note (DOM input state).
    await page.click("#inc");
    await page.click("#inc");
    await page.click("#inc");
    assert.equal(await page.textContent("#count"), "3");
    await page.fill("#note", "keep-my-draft");

    // Edit view-only app.blsx -> hot refresh updates heading while preserving count=3, input, and same document.
    await writeFile(join(workDir, "app.blsx"), "heading=Hello SSR v2\n");
    await waitFor(async () => (await page.textContent("#heading")) === "Hello SSR v2", "hot-refreshed heading");
    assert.equal(await page.textContent("#count"), "3", `${engine}: signal count lost on hot refresh`);
    assert.equal(await page.inputValue("#note"), "keep-my-draft", `${engine}: input text lost on hot refresh`);
    assert.equal(await page.evaluate(() => window.__pageToken), "same-doc-instance", `${engine}: page reloaded instead of hot refresh`);

    // Verify background SSR restart also updated server HTML for next reload.
    await waitFor(async () => {
      const html = await (await fetch(baseUrl + "/")).text();
      return html.includes("Hello SSR v2");
    }, "updated SSR HTML after background restart");

    // Verify public/style.css edit takes effect without restarting server.
    const infoBeforeCss = await (await fetch(baseUrl + "/api/info")).json();
    await writeFile(join(workDir, "public/style.css"), "body { background-color: rgb(220, 235, 255); }\n");
    await waitFor(async () => {
      const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
      return bg === "rgb(220, 235, 255)";
    }, "live public/style.css update");
    const infoAfterCss = await (await fetch(baseUrl + "/api/info")).json();
    assert.equal(infoAfterCss.pid, infoBeforeCss.pid, `${engine}: public/ CSS save must not restart server`);

    // 2. Error overlay shows under the strict CSP (zero CSP violations, styled via /@bls/overlay.css)
    await writeFile(join(workDir, "app.blsx"), "COMPILE_ERROR\n");
    const overlayCheck = await waitFor(async () => {
      return page.evaluate(() => {
        const host = document.getElementById("bls-dev-overlay");
        if (!host || !host.shadowRoot) return null;
        const text = host.shadowRoot.textContent || "";
        if (!text.includes("unexpected token")) return null;
        const back = host.shadowRoot.querySelector(".back");
        const panel = host.shadowRoot.querySelector(".panel");
        if (!back || !panel) return null;
        const backStyle = getComputedStyle(back);
        const panelStyle = getComputedStyle(panel);
        if (backStyle.position !== "fixed") return null;
        return {
          text,
          position: backStyle.position,
          panelBg: panelStyle.backgroundColor,
          cspViolations: window.__cspViolations || [],
        };
      });
    }, "styled error overlay under strict CSP");
    assert.equal(overlayCheck.position, "fixed");
    assert.equal(overlayCheck.panelBg, "rgb(22, 24, 29)");
    assert.deepEqual(overlayCheck.cspViolations, [], `${engine}: CSP violations on overlay: ${JSON.stringify(overlayCheck.cspViolations)}`);

    // Fix compile error -> overlay clears automatically.
    await writeFile(join(workDir, "app.blsx"), "heading=Hello SSR v2\n");
    await waitFor(async () => page.evaluate(() => !document.getElementById("bls-dev-overlay")), "overlay cleared");

    // 3. A form sent during a restart arrives exactly once
    // Configure server with a 200ms startup delay, then trigger a restart via view edit so the browser
    // form navigation is not cancelled by a concurrent full-page reload while the POST is held.
    await writeFile(join(workDir, "main.bls"), "version=v2\ndelay=200\n");
    await waitFor(async () => {
      const r = await fetch(baseUrl + "/api/info").catch(() => null);
      if (!r || r.status !== 200) return false;
      return (await r.json()).version === "v2";
    }, "server v2 ready");
    await waitFor(async () => page.evaluate(() => Boolean(document.getElementById("token-input"))), "form ready after v2 reload");

    const uniqueToken = `form-during-restart-${engine}`;
    await page.fill("#token-input", uniqueToken);
    const pidBeforeFormRestart = (await (await fetch(baseUrl + "/api/info")).json()).pid;
    await writeFile(join(workDir, "app.blsx"), "heading=Hello SSR v3\n");
    await waitFor(async () => (await page.textContent("#heading")) === "Hello SSR v3", "v3 hot update started server restart");
    // App server is now restarting (200ms bind delay); submit the form during the restart window.
    await Promise.all([
      page.waitForNavigation({ waitUntil: "load" }),
      page.click("#submit-btn"),
    ]);
    const submittedText = await page.textContent("#submitted");
    assert.match(submittedText, new RegExp(uniqueToken));
    const pidAfterFormRestart = (await (await fetch(baseUrl + "/api/info")).json()).pid;
    assert.notEqual(pidAfterFormRestart, pidBeforeFormRestart, `${engine}: expected a new server PID after restart`);
    const submitLines = (await readFile(submitLog, "utf8")).trim().split("\n").filter((l) => l.includes(uniqueToken));
    assert.equal(submitLines.length, 1, `${engine}: expected form submission once, got ${submitLines.length}: ${JSON.stringify(submitLines)}`);

    // 4. A crash shows and the next save recovers
    await page.goto(baseUrl + "/", { waitUntil: "load" });
    await fetch(baseUrl + "/api/crash", { method: "POST" }).catch(() => {});
    const crashOverlay = await waitFor(async () => {
      return page.evaluate(() => {
        const host = document.getElementById("bls-dev-overlay");
        if (!host || !host.shadowRoot) return null;
        const text = host.shadowRoot.textContent || "";
        if (!text.includes("E_SERVER_CRASH")) return null;
        return { text, cspViolations: window.__cspViolations || [] };
      });
    }, "crash overlay");
    assert.match(crashOverlay.text, /unhandled crash/);
    assert.deepEqual(crashOverlay.cspViolations, [], `${engine}: CSP violations on crash overlay`);

    // Next save recovers and reloads cleanly.
    await writeFile(join(workDir, "main.bls"), "version=v3\ndelay=0\n");
    await waitFor(async () => {
      const r = await fetch(baseUrl + "/api/info").catch(() => null);
      if (!r || r.status !== 200) return false;
      const j = await r.json();
      return j.version === "v3";
    }, "server recovery after crash");
    await waitFor(async () => {
      try {
        return await page.evaluate(() => !document.getElementById("bls-dev-overlay") && document.getElementById("heading")?.textContent === "Hello SSR v3");
      } catch {
        return false;
      }
    }, "page recovered after crash");

    // 5. 100 saves in a row leave one server process
    for (let i = 1; i <= 100; i++) {
      await writeFile(join(workDir, "main.bls"), `version=burst-${i}\ndelay=0\n`);
    }
    const finalInfo = await waitFor(async () => {
      const r = await fetch(baseUrl + "/api/info").catch(() => null);
      if (!r || r.status !== 200) return null;
      const j = await r.json();
      return j.version === "burst-100" ? j : null;
    }, "final version burst-100 after 100 saves", 20000);

    const allPids = [...new Set((await readFile(pidLog, "utf8")).trim().split("\n").map(Number).filter(Boolean))];
    const alivePids = allPids.filter((p) => isAlive(p));
    assert.deepEqual(alivePids, [finalInfo.pid], `${engine}: expected 1 alive server PID (${finalInfo.pid}), found ${JSON.stringify(alivePids)}`);

    // Check zero unexpected page errors / CSP violations (wait for any reload from burst-100 to settle).
    assert.deepEqual(pageErrors, [], `${engine}: unexpected pageerrors: ${JSON.stringify(pageErrors)}`);
    const finalCsp = await waitFor(async () => {
      try {
        return await page.evaluate(() => window.__cspViolations || []);
      } catch {
        return null;
      }
    }, "final page settled");
    assert.deepEqual(finalCsp, [], `${engine}: unexpected CSP violations: ${JSON.stringify(finalCsp)}`);

    await context.close();
    console.log(`PASS [${engine}]: hot refresh, strict CSP overlay, form-once during restart, crash+recovery, 100 saves -> 1 server (pid ${finalInfo.pid}, ${allPids.length} total spawns)`);
  } finally {
    await browser.close();
    await srv.stop();
    // Verify the final server PID is dead after dev_server stops.
    const pidText = await readFile(pidLog, "utf8").catch(() => "");
    const lingering = [...new Set(pidText.trim().split("\n").map(Number).filter(Boolean))].filter((p) => isAlive(p));
    assert.deepEqual(lingering, [], `${engine}: orphan server PIDs after stop: ${JSON.stringify(lingering)}`);
    await rm(workDir, { recursive: true, force: true });
  }
}

for (const engine of browsers) {
  await runSuite(engine);
}
