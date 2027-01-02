import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { watch } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, truncate, unlink, utimes, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import { connect as netConnect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDarwinFileWatcher, createModuleGraph, isAllowedWsOrigin, parseModuleMeta, rewriteImports, scanImports, startDevServer, wsFrame } from "./dev_server.js";

const DEV_SERVER_PATH = fileURLToPath(new URL("./dev_server.js", import.meta.url));

// Small fake compiler script that speaks the exact BloodScript dev-compile JSON-lines protocol.
const FAKE_COMPILER_SRC = `
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

const root = process.argv[2];
const outDir = join(root, ".bls", "dev", "out");
const modsDir = join(outDir, "modules");
const rtDir = join(outDir, "runtime");
mkdirSync(modsDir, { recursive: true });
mkdirSync(rtDir, { recursive: true });
writeFileSync(join(rtDir, "index.js"), "export const browserServices = () => ({}); export const renderTo = () => {}; export const hydrate = () => {};\\n");
writeFileSync(join(rtDir, "hot.js"), "export const view = (_id, f) => f; export const module = () => {}; export const apply = () => {};\\n");
writeFileSync(join(rtDir, "dev_client.js"), "console.log('dev-client');\\n");

appendFileSync(join(root, ".compiler-pids"), String(process.pid) + "\\n");
writeFileSync(join(root, ".compiler-pid"), String(process.pid));

const prevContent = new Map();

function walkSources(dir, acc = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === ".bls" || ent.name === "public" || ent.name.startsWith(".")) continue;
    const full = join(dir, ent.name);
    if (ent.isDirectory()) walkSources(full, acc);
    else if (ent.name.endsWith(".blsx") || ent.name.endsWith(".bls")) {
      acc.push(relative(root, full).split(sep).join("/"));
    }
  }
  return acc.sort();
}

function waitFileGone(flagPath) {
  if (!existsSync(flagPath)) return Promise.resolve();
  // Not with fs.watch: the system can drop the one event this waits for, and then the compiler would never answer.
  return new Promise((res) => {
    const id = setInterval(() => { if (!existsSync(flagPath)) { clearInterval(id); res(); } }, 5);
  });
}

function compileOne(rel) {
  const src = readFileSync(join(root, rel), "utf8");
  const errMatch = src.match(/^\\/\\/ ERROR:\\s*(.+)$/m);
  if (errMatch) {
    return { error: { file: rel, line: 1, column: 1, code: "E_TEST", message: errMatch[1].trim(), frame: src.split("\\n")[0] } };
  }
  const imports = [];
  for (const m of src.matchAll(/^\\/\\/ IMPORT:\\s*(.+)$/gm)) imports.push(m[1].trim());
  const onlyViews = !/^\\/\\/ ONLY_VIEWS:\\s*false$/m.test(src);
  const body = src.replace(/^\\/\\/.*$/gm, "").trim() || "export const v = 0;";
  const depth = rel.split("/").length - 1;
  const rtPrefix = "../".repeat(depth + 1) + "runtime/";
  const lines = [
    \`import * as $ from "\${rtPrefix}index.js";\`,
    \`import * as $hot from "\${rtPrefix}hot.js";\`,
    ...imports.map((imp, i) => \`import * as $m\${i} from "\${imp}";\`),
    body,
    \`$hot.module(\${JSON.stringify(rel)}, { onlyViews: \${onlyViews} });\`,
  ];
  const jsRel = "modules/" + rel.replace(/\\.blsx?$/, ".js");
  return { jsRel, code: lines.join("\\n") + "\\n" };
}

async function handle(req) {
  const t0 = Date.now();
  appendFileSync(join(root, ".compiler-requests.jsonl"), JSON.stringify(req) + "\\n");

  const crashOnce = join(root, ".crash-once");
  if (existsSync(crashOnce)) {
    unlinkSync(crashOnce);
    process.stderr.write("fake compiler fatal crash\\n");
    process.exit(1);
  }

  const holdFlag = join(root, ".hold-compile");
  if (existsSync(holdFlag)) {
    writeFileSync(join(root, ".in-compile"), String(req.id));
    process.stderr.write("IN_COMPILE:" + req.id + "\\n");
    await waitFileGone(holdFlag);
  }

  const sources = walkSources(root);
  const missingFlag = join(root, ".extra-sources.json");
  if (existsSync(missingFlag)) {
    for (const s of JSON.parse(readFileSync(missingFlag, "utf8"))) {
      if (!sources.includes(s)) sources.push(s);
    }
  }

  const targets = (!req.changed || req.changed.length === 0)
    ? sources.filter((s) => existsSync(join(root, s)))
    : req.changed.filter((s) => existsSync(join(root, s)));

  const results = [];
  const errors = [];
  for (const rel of targets) {
    if (rel.startsWith("pages/") && rel.endsWith(".blsx")) {
      const src = readFileSync(join(root, rel), "utf8");
      const errMatch = src.match(/^\\/\\/ ERROR:\\s*(.+)$/m);
      if (errMatch) {
        errors.push({ file: rel, line: 1, column: 1, code: "E_TEST", message: errMatch[1].trim(), frame: src.split("\\n")[0] });
      } else {
        const jsRel = "server/modules/" + rel.replace(/\\.blsx?$/, ".js");
        results.push({ jsRel, code: src });
      }
      continue;
    }
    const r = compileOne(rel);
    if (r.error) errors.push(r.error);
    else {
      results.push(r);
      const src = readFileSync(join(root, rel), "utf8");
      if (/^\\/\\/ SERVER_MIRROR$/m.test(src)) {
        results.push({ jsRel: "server/" + r.jsRel, code: r.code });
      }
    }
  }
  const pages = sources.filter((s) => s.startsWith("pages/") && s.endsWith(".blsx") && existsSync(join(root, s))).sort();
  if (errors.length > 0) {
    return { id: req.id, ok: false, errors, pages, sources, ms: Date.now() - t0 };
  }

  const written = [];
  const removed = [];
  const madeDirs = new Set();
  for (const r of results) {
    if (prevContent.get(r.jsRel) !== r.code) {
      const full = join(outDir, r.jsRel);
      const d = dirname(full);
      if (!madeDirs.has(d)) { mkdirSync(d, { recursive: true }); madeDirs.add(d); }
      writeFileSync(full, r.code);
      writeFileSync(full + ".map", JSON.stringify({ version: 3, sources: [r.jsRel], mappings: "" }));
      prevContent.set(r.jsRel, r.code);
      written.push(r.jsRel);
    }
  }

  const currentJs = new Set();
  for (const s of sources) {
    if (!existsSync(join(root, s))) continue;
    if (s.startsWith("pages/") && s.endsWith(".blsx")) {
      currentJs.add("server/modules/" + s.replace(/\\.blsx?$/, ".js"));
    } else {
      currentJs.add("modules/" + s.replace(/\\.blsx?$/, ".js"));
      const src = readFileSync(join(root, s), "utf8");
      if (/^\\/\\/ SERVER_MIRROR$/m.test(src)) {
        currentJs.add("server/modules/" + s.replace(/\\.blsx?$/, ".js"));
      }
    }
  }
  for (const old of [...prevContent.keys()]) {
    if (!currentJs.has(old)) {
      prevContent.delete(old);
      try { unlinkSync(join(outDir, old)); } catch {}
      removed.push(old);
    }
  }

  const entry = currentJs.has("modules/app.js")
    ? "modules/app.js"
    : (pages.length > 0 ? "" : ([...currentJs][0] || "modules/app.js"));
  return { id: req.id, ok: true, entry, pages, written, removed, sources, ms: Date.now() - t0 };
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", async (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const req = JSON.parse(line);
    const resp = await handle(req);
    process.stdout.write(JSON.stringify(resp) + "\\n");
  }
});
process.stdin.on("end", () => process.exit(0));
process.stdin.on("close", () => process.exit(0));
`;

async function withProject(files, fn) {
  const rawDir = await mkdtemp(join(tmpdir(), "bls-dev-test-"));
  const dir = await realpath(rawDir);
  const compilerPath = join(dir, ".fake-compiler.mjs");
  await writeFile(compilerPath, FAKE_COMPILER_SRC);
  const entries = Object.entries(files);
  const dirs = new Set(entries.map(([rel]) => dirname(join(dir, rel))));
  await Promise.all([...dirs].map((d) => mkdir(d, { recursive: true })));
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(32, entries.length) }, async () => {
    while (next < entries.length) {
      const [rel, content] = entries[next++];
      await writeFile(join(dir, rel), content);
    }
  }));
  try {
    return await fn(dir, compilerPath);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10 });
  }
}

function startTestServer(dir, compilerPath, extra = {}) {
  const stderrChunks = [];
  return startDevServer({
    rootDir: dir,
    port: 0,
    debounceMs: 15,
    restartDelayMs: 30,
    compilerCmd: process.execPath,
    compilerArgs: [compilerPath, dir],
    stderr: { write: (s) => stderrChunks.push(String(s)) },
    ...extra,
  }).then((srv) => Object.assign(srv, { stderrChunks }));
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

  function nextEvent(pred = () => true, { from = 0, timeoutMs = 5000 } = {}) {
    const idx = events.findIndex((e, pos) => pos >= from && pred(e));
    if (idx >= 0) return Promise.resolve({ event: events[idx], index: idx });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = waiters.indexOf(w);
        if (i >= 0) waiters.splice(i, 1);
        reject(new Error(`timed out waiting for dev event; seen=${JSON.stringify(events)}`));
      }, timeoutMs);
      const w = { pred, from, resolve, timer };
      waiters.push(w);
    });
  }

  return {
    ready,
    events,
    nextEvent,
    close: () => ws.close(),
  };
}

function waitForFile(filePath, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const dir = dirname(filePath);
    const check = async () => {
      try { await readFile(filePath); return true; } catch { return false; }
    };
    let done = false;
    const w = watch(dir, async () => {
      if (!done && await check()) { done = true; clearTimeout(t); w.close(); resolve(); }
    });
    const t = setTimeout(() => {
      if (!done) { done = true; w.close(); reject(new Error(`timed out waiting for ${filePath}`)); }
    }, timeoutMs);
    check().then((ok) => { if (ok && !done) { done = true; clearTimeout(t); w.close(); resolve(); } });
  });
}

function isPidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitForPidDead(pid, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return !isPidAlive(pid);
}

test("rewriteImports rewrites only versioned relative non-runtime imports and ignores strings/comments", () => {
  const code = [
    `import * as $ from "../runtime/index.js";`,
    `import * as $hot from "../runtime/hot.js";`,
    `import * as $a from "./a.js";`,
    `import { x } from "./sub/b.js";`,
    `export { y } from "./c.js";`,
    `// import * as fake from "./a.js";`,
    `const s = 'import * as fake2 from "./a.js"';`,
    `const t = \`import from "./a.js" \${1}\`;`,
    `const r = /import from ".\\/a.js"/g;`,
    `$hot.module("app.blsx", { onlyViews: true });`,
  ].join("\n");

  const meta = parseModuleMeta(code, "/modules/app.js");
  assert.equal(meta.onlyViews, true);
  assert.deepEqual([...meta.imports].sort(), ["/modules/a.js", "/modules/c.js", "/modules/sub/b.js"]);

  // At version 0, nothing is rewritten.
  const v0 = new Map([["/modules/a.js", 0], ["/modules/sub/b.js", 0], ["/runtime/index.js", 5]]);
  assert.equal(rewriteImports(code, "/modules/app.js", v0), code);

  // At version > 0, only non-runtime versioned targets are rewritten.
  const v1 = new Map([["/modules/a.js", 3], ["/modules/sub/b.js", 0], ["/modules/c.js", 2], ["/runtime/index.js", 9]]);
  const out = rewriteImports(code, "/modules/app.js", v1);
  assert.match(out, /from "\.\.\/runtime\/index\.js"/);
  assert.match(out, /from "\.\.\/runtime\/hot\.js"/);
  assert.match(out, /from "\.\/a\.js\?v=3"/);
  assert.match(out, /from "\.\/sub\/b\.js"/);
  assert.match(out, /from "\.\/c\.js\?v=2"/);
  // Comments/strings/templates/regexes untouched
  assert.match(out, /\/\/ import \* as fake from "\.\/a\.js";/);
  assert.match(out, /'import \* as fake2 from "\.\/a\.js"'/);
  assert.match(out, /`import from "\.\/a\.js" \$\{1\}`/);
});

test("HTTP serves /, /@bls/client.js, /modules, /runtime, public/, no-cache, and ETag/304", async () => {
  await withProject({
    "app.blsx": `export const App = () => "hi";`,
    "public/hello.txt": "hello public",
  }, async (dir, compilerPath) => {
    const srv = await startTestServer(dir, compilerPath);
    try {
      const rootRes = await fetch(`${srv.url}/`);
      assert.equal(rootRes.status, 200);
      assert.equal(rootRes.headers.get("cache-control"), "no-cache");
      const etag = rootRes.headers.get("etag");
      assert.ok(etag);
      const html = await rootRes.text();
      const clientIdx = html.indexOf(`<script type="module" src="/@bls/client.js?build=`);
      const appIdx = html.indexOf(`"/modules/app.js"`);
      assert.ok(clientIdx >= 0 && appIdx > clientIdx, "client script must appear before app");

      const notMod = await fetch(`${srv.url}/`, { headers: { "if-none-match": etag } });
      assert.equal(notMod.status, 304);
      assert.equal(notMod.headers.get("cache-control"), "no-cache");

      const clientRes = await fetch(`${srv.url}/@bls/client.js`);
      assert.equal(clientRes.status, 200);
      assert.equal(clientRes.headers.get("cache-control"), "no-cache");
      assert.ok(clientRes.headers.get("etag"));
      assert.match(await clientRes.text(), /dev-client/);

      const modRes = await fetch(`${srv.url}/modules/app.js`);
      assert.equal(modRes.status, 200);
      assert.equal(modRes.headers.get("cache-control"), "no-cache");
      assert.ok(modRes.headers.get("etag"));

      const rtRes = await fetch(`${srv.url}/runtime/index.js`);
      assert.equal(rtRes.status, 200);
      assert.equal(rtRes.headers.get("cache-control"), "no-cache");

      const pubRes = await fetch(`${srv.url}/hello.txt`);
      assert.equal(pubRes.status, 200);
      assert.equal(pubRes.headers.get("cache-control"), "no-cache");
      assert.equal(await pubRes.text(), "hello public");
    } finally {
      await srv.close();
    }
  });
});

test("version propagation: onlyViews boundary vs full reload", async () => {
  await withProject({
    "app.blsx": `// IMPORT: ./view.js\n// IMPORT: ./core_util.js\n// ONLY_VIEWS: false\nexport const App = 1;`,
    "view.blsx": `// IMPORT: ./helper.js\nexport const Card = 1;`,
    "helper.bls": `// ONLY_VIEWS: false\nexport const fmt = () => "v1";`,
    "core_util.bls": `// ONLY_VIEWS: false\nexport const cfg = 1;`,
  }, async (dir, compilerPath) => {
    const srv = await startTestServer(dir, compilerPath, { keepaliveMs: 60 });
    const sse = openSSE(srv.url);
    try {
      await sse.ready;
      const { event: hello, index: hIdx } = await sse.nextEvent((e) => e.type === "hello");
      const html = await (await fetch(srv.url)).text();
      assert.equal(html.match(/client\.js\?build=(\d+)/)[1], String(hello.build));

      // 1. Edit helper.bls (onlyViews: false) imported by view.blsx (onlyViews: true) -> bumps helper & view, stops at view!
      await writeFile(join(dir, "helper.bls"), `// ONLY_VIEWS: false\nexport const fmt = () => "v2";`);
      const { event: upd1, index: i1 } = await sse.nextEvent((e) => e.type === "update", { from: hIdx + 1 });
      assert.deepEqual(upd1.modules, ["/modules/view.js?v=1"]);

      const viewCode = await (await fetch(`${srv.url}/modules/view.js?v=1`)).text();
      assert.match(viewCode, /from "\.\/helper\.js\?v=1"/);
      assert.doesNotMatch(viewCode, /runtime\/index\.js\?v=/);
      // app.js was NOT bumped because propagation stopped at view.js (onlyViews: true)
      assert.equal(srv.graph.versions.get("/modules/app.js"), 0);

      // 2. Edit view.blsx (onlyViews: true) directly -> bumps only view.js to v=2
      await writeFile(join(dir, "view.blsx"), `// IMPORT: ./helper.js\nexport const Card = 2;`);
      const { event: upd2, index: i2 } = await sse.nextEvent((e) => e.type === "update", { from: i1 + 1 });
      assert.deepEqual(upd2.modules, ["/modules/view.js?v=2"]);
      assert.equal(srv.graph.versions.get("/modules/app.js"), 0);

      // 3. Edit core_util.bls (onlyViews: false) imported by app.blsx (onlyViews: false, entry) -> full reload!
      await writeFile(join(dir, "core_util.bls"), `// ONLY_VIEWS: false\nexport const cfg = 2;`);
      const { event: rel } = await sse.nextEvent((e) => e.type === "reload", { from: i2 + 1 });
      assert.ok(rel.build > upd2.build);
    } finally {
      sse.close();
      await srv.close();
    }
  });
});

test("many saves in a row: never lose the last one and join saves during a compile", async () => {
  await withProject({
    "app.blsx": `// IMPORT: ./a.js\n// IMPORT: ./b.js\nexport const App = 1;`,
    "a.blsx": `export const A = "v0";`,
    "b.blsx": `export const B = "v0";`,
  }, async (dir, compilerPath) => {
    let resolveInCompile;
    const inCompile = new Promise((r) => { resolveInCompile = r; });
    const srv = await startTestServer(dir, compilerPath, {
      debounceMs: 20,
      stderr: {
        write: (s) => { if (String(s).includes("IN_COMPILE:")) resolveInCompile(); },
      },
    });
    const sse = openSSE(srv.url);
    try {
      await sse.ready;
      const { index: hIdx } = await sse.nextEvent((e) => e.type === "hello");

      // Hold the next compile so we can issue many saves while a compile is in flight.
      await writeFile(join(dir, ".hold-compile"), "1");
      await writeFile(join(dir, "a.blsx"), `export const A = "trigger";`);
      await Promise.race([
        inCompile,
        new Promise((_, rej) => setTimeout(() => rej(new Error("timed out waiting for IN_COMPILE")), 4000)),
      ]);

      // Burst 15 saves across a.blsx and b.blsx while compile #2 is running.
      for (let i = 1; i <= 15; i++) {
        await writeFile(join(dir, "a.blsx"), `export const A = "save-${i}";`);
        if (i % 3 === 0) await writeFile(join(dir, "b.blsx"), `export const B = "b-${i}";`);
      }
      await writeFile(join(dir, "a.blsx"), `export const A = "FINAL";`);
      await writeFile(join(dir, "b.blsx"), `export const B = "FINAL_B";`);

      // Release the held compile.
      await unlink(join(dir, ".hold-compile"));

      // Wait until the final values are served after SSE update events.
      let cursor = hIdx + 1;
      let aText = "", bText = "";
      while (!aText.includes(`"FINAL"`) || !bText.includes(`"FINAL_B"`)) {
        const { index } = await sse.nextEvent((e) => e.type === "update" || e.type === "reload" || e.type === "ok", { from: cursor });
        cursor = index + 1;
        aText = await (await fetch(`${srv.url}/modules/a.js`)).text();
        bText = await (await fetch(`${srv.url}/modules/b.js`)).text();
      }
      assert.match(aText, /"FINAL"/);
      assert.match(bText, /"FINAL_B"/);

      // Verify saves were coalesced/joined (far fewer compile requests than 22 writes).
      const reqs = (await readFile(join(dir, ".compiler-requests.jsonl"), "utf8"))
        .trim().split("\n").map((l) => JSON.parse(l));
      assert.ok(reqs.length < 10, `expected joined compiles, got ${reqs.length}`);
    } finally {
      sse.close();
      await srv.close();
    }
  });
});

test("atomic save via temp file and rename", async () => {
  await withProject({
    "app.blsx": `export const App = "initial";`,
  }, async (dir, compilerPath) => {
    const srv = await startTestServer(dir, compilerPath);
    const sse = openSSE(srv.url);
    try {
      await sse.ready;
      const { index: hIdx } = await sse.nextEvent((e) => e.type === "hello");

      // Simulate editor atomic save twice (proving watcher survives inode replacement).
      let cursor = hIdx + 1;
      for (const label of ["atomic-1", "atomic-2"]) {
        const tmp = join(dir, `.app.blsx.tmp.${label}`);
        await writeFile(tmp, `export const App = "${label}";`);
        await rename(tmp, join(dir, "app.blsx"));
        let code = "";
        while (!code.includes(label)) {
          cursor = (await sse.nextEvent((e) => e.type === "update", { from: cursor })).index + 1;
          code = await (await fetch(`${srv.url}/modules/app.js`)).text();
        }
        assert.match(code, new RegExp(label));
      }
    } finally {
      sse.close();
      await srv.close();
    }
  });
});

test("deleted and recreated files and new directories", async () => {
  await withProject({
    "app.blsx": `export const App = "base";`,
    "frag.blsx": `export const Frag = "v1";`,
  }, async (dir, compilerPath) => {
    const srv = await startTestServer(dir, compilerPath);
    const sse = openSSE(srv.url);
    try {
      await sse.ready;
      let cursor = (await sse.nextEvent((e) => e.type === "hello")).index + 1;

      // Delete frag.blsx -> should trigger compile and remove /modules/frag.js
      await unlink(join(dir, "frag.blsx"));
      const evDel = await sse.nextEvent((e) => e.type === "reload" || e.type === "update" || e.type === "ok", { from: cursor });
      cursor = evDel.index + 1;
      assert.equal((await fetch(`${srv.url}/modules/frag.js`)).status, 404);

      // Recreate frag.blsx -> should recompile and serve new version
      await writeFile(join(dir, "frag.blsx"), `export const Frag = "recreated";`);
      const evRec = await sse.nextEvent((e) => e.type === "update" || e.type === "reload", { from: cursor });
      cursor = evRec.index + 1;
      const fragRes = await fetch(`${srv.url}/modules/frag.js`);
      assert.equal(fragRes.status, 200);
      assert.match(await fragRes.text(), /recreated/);

      // Create a brand new nested directory and a file inside it
      await mkdir(join(dir, "nested", "deep"), { recursive: true });
      await writeFile(join(dir, "nested", "deep", "newmod.blsx"), `export const Deep = "brand-new";`);
      await sse.nextEvent((e) => e.type === "update" || e.type === "reload", { from: cursor });
      const deepRes = await fetch(`${srv.url}/modules/nested/deep/newmod.js`);
      assert.equal(deepRes.status, 200);
      assert.match(await deepRes.text(), /brand-new/);
    } finally {
      sse.close();
      await srv.close();
    }
  });
});

test("compiler that dies: error shown, compiler restarts, the lost save is compiled", async () => {
  await withProject({
    "app.blsx": `export const App = "v1";`,
  }, async (dir, compilerPath) => {
    const srv = await startTestServer(dir, compilerPath, { restartDelayMs: 30 });
    const sse = openSSE(srv.url);
    try {
      await sse.ready;
      let cursor = (await sse.nextEvent((e) => e.type === "hello")).index + 1;
      const firstPid = Number((await readFile(join(dir, ".compiler-pid"), "utf8")).trim());

      // Arm one-shot crash and trigger a compile
      await writeFile(join(dir, ".crash-once"), "1");
      await writeFile(join(dir, "app.blsx"), `export const App = "crash-trigger";`);

      const evErr = await sse.nextEvent((e) => e.type === "error", { from: cursor });
      cursor = evErr.index + 1;
      assert.ok(evErr.event.errors.length >= 1);
      assert.match(evErr.event.errors[0].message, /compiler exited/i);

      const evOk = await sse.nextEvent((e) => e.type !== "error", { from: cursor });
      assert.ok(evOk.event.build > evErr.event.build);
      const code = await (await fetch(`${srv.url}/modules/app.js`)).text();
      assert.match(code, /crash-trigger/);
      const pids = (await readFile(join(dir, ".compiler-pids"), "utf8")).trim().split("\n").map(Number);
      assert.equal(pids[0], firstPid);
      assert.equal(pids.length, 2);
    } finally {
      sse.close();
      await srv.close();
    }
  });
});

test("modules that an earlier run left on the disk are known: the first edit updates in place", async () => {
  const graph = createModuleGraph();
  const out = await mkdtemp(join(tmpdir(), "bls-warm-"));
  try {
    await mkdir(join(out, "modules"));
    await writeFile(join(out, "modules/app.js"), 'import { Leaf } from "./leaf.js";\n$hot.module("app.blsx", { onlyViews: true });\n');
    await writeFile(join(out, "modules/leaf.js"), '$hot.module("leaf.blsx", { onlyViews: false });\n');
    await graph.applyCompile(out, { entry: "modules/app.js", written: [], removed: [] }, true);
    assert.deepEqual(await graph.applyCompile(out, { entry: "modules/app.js", written: ["modules/leaf.js"], removed: [] }, false), { action: "update", modules: ["/modules/app.js?v=1"], serverChanged: false });
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});

test("path traversal: /../, %2e%2e, and symlinks out of the project are blocked", async () => {
  const outsideRaw = await mkdtemp(join(tmpdir(), "bls-outside-"));
  const outsideDir = await realpath(outsideRaw);
  const secretFile = join(outsideDir, "secret.txt");
  await writeFile(secretFile, "TOP_SECRET_DATA");

  try {
    await withProject({
      "app.blsx": `export const App = "ok";`,
      "public/ok.txt": "public-ok",
    }, async (dir, compilerPath) => {
      // Symlink inside public/ pointing outside the project
      await symlink(secretFile, join(dir, "public", "escape.txt"));

      const srv = await startTestServer(dir, compilerPath);
      try {
        // Symlink inside .bls/dev/out/modules pointing outside the project
        await symlink(secretFile, join(dir, ".bls", "dev", "out", "modules", "escape.js"));

        const attacks = [
          "/../secret.txt",
          "/%2e%2e/secret.txt",
          "/%2E%2E/secret.txt",
          "/modules/../../secret.txt",
          "/modules/%2e%2e/%2e%2e/secret.txt",
          "/runtime/%2e%2e/modules/app.js",
          "/escape.txt",
          "/modules/escape.js",
          "/%2e%2e%5csecret.txt",
          "/modules/app.js%00.txt",
        ];

        const rawGet = (rawPath) => new Promise((resolve, reject) => {
          const req = httpRequest({ hostname: srv.host, port: srv.port, path: rawPath, method: "GET" }, (res) => {
            const chunks = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
          });
          req.on("error", reject);
          req.end();
        });

        for (const p of attacks) {
          const { status, body } = await rawGet(p);
          assert.ok(status === 400 || status === 403 || status === 404, `${p} returned ${status}`);
          assert.ok(!body.includes("TOP_SECRET_DATA"), `${p} leaked secret!`);
        }
      } finally {
        await srv.close();
      }
    });
  } finally {
    await rm(outsideDir, { recursive: true, force: true });
  }
});

test("ports in use: auto-increments when port not strict, fails when explicit --port is taken", async () => {
  const blocker = createServer((_, res) => res.end("taken"));
  await new Promise((r) => blocker.listen(0, "127.0.0.1", r));
  const takenPort = blocker.address().port;

  try {
    await withProject({ "app.blsx": `export const App = 1;` }, async (dir, compilerPath) => {
      // When strictPort is false (default when --port is omitted), picks next free port.
      const srv = await startTestServer(dir, compilerPath, { port: takenPort, strictPort: false });
      try {
        assert.ok(srv.port > takenPort, `expected port > ${takenPort}, got ${srv.port}`);
        const res = await fetch(`${srv.url}/`);
        assert.equal(res.status, 200);
      } finally {
        await srv.close();
      }

      // When strictPort is true (explicit --port N), rejects with EADDRINUSE.
      await assert.rejects(
        () => startTestServer(dir, compilerPath, { port: takenPort, strictPort: true }),
        (err) => err?.code === "EADDRINUSE",
      );
    });
  } finally {
    await new Promise((r) => blocker.close(r));
  }
});

test("no process left after SIGINT, SIGTERM, and SIGKILL of the parent", async () => {
  for (const sig of ["SIGINT", "SIGTERM", "SIGKILL"]) {
    await withProject({ "app.blsx": `export const App = 1;` }, async (dir, compilerPath) => {
      const parent = spawn(process.execPath, [
        DEV_SERVER_PATH,
        "--root", dir,
        "--port", "0",
        "--compiler", process.execPath,
        "--compiler-args", JSON.stringify([compilerPath, dir]),
      ], { stdio: ["ignore", "pipe", "pipe"] });

      await new Promise((resolve, reject) => {
        let out = "";
        const t = setTimeout(() => reject(new Error(`server did not start for ${sig}: ${out}`)), 5000);
        parent.stdout.setEncoding("utf8");
        parent.stdout.on("data", (chunk) => {
          out += chunk;
          if (out.includes("listening on http://")) { clearTimeout(t); resolve(); }
        });
        parent.once("exit", (code) => { clearTimeout(t); reject(new Error(`exited early (${code})`)); });
      });

      const compilerPid = Number((await readFile(join(dir, ".compiler-pid"), "utf8")).trim());
      assert.ok(compilerPid > 0 && isPidAlive(compilerPid), `compiler ${compilerPid} should be alive before ${sig}`);

      const exited = new Promise((r) => parent.once("exit", r));
      parent.kill(sig);
      await exited;

      const dead = await waitForPidDead(compilerPid, 3000);
      assert.equal(dead, true, `compiler child ${compilerPid} survived parent ${sig}`);
    });
  }
});

test("1,000 modules: initial compile and incremental edit work without polling", async () => {
  // Verify dev_server.js does not use fs.watchFile (polling).
  const serverSrc = await readFile(DEV_SERVER_PATH, "utf8");
  assert.doesNotMatch(serverSrc, /\bwatchFile\b/, "dev_server.js must not poll with watchFile");

  const files = {};
  const appImports = [];
  for (let i = 0; i < 1000; i++) {
    const dirIdx = Math.floor(i / 100);
    const rel = `d${dirIdx}/m${i}.blsx`;
    files[rel] = `export const M${i} = ${i};`;
    if (i < 10) appImports.push(`// IMPORT: ./d${dirIdx}/m${i}.js`);
  }
  files["app.blsx"] = [...appImports, `export const App = 1;`].join("\n");

  await withProject(files, async (dir, compilerPath) => {
    const srv = await startTestServer(dir, compilerPath);
    const sse = openSSE(srv.url);
    try {
      await sse.ready;
      const { index: hIdx } = await sse.nextEvent((e) => e.type === "hello");

      const r999 = await fetch(`${srv.url}/modules/d9/m999.js`);
      assert.equal(r999.status, 200);
      assert.match(await r999.text(), /M999 = 999/);

      // Edit one module out of 1,000 and verify fast incremental update
      await writeFile(join(dir, "d5", "m500.blsx"), `export const M500 = 50000;`);
      const { event: upd } = await sse.nextEvent((e) => e.type === "update", { from: hIdx + 1 });
      assert.deepEqual(upd.modules, ["/modules/d5/m500.js?v=1"]);

      const r500 = await fetch(`${srv.url}/modules/d5/m500.js?v=1`);
      assert.equal(r500.status, 200);
      assert.match(await r500.text(), /M500 = 50000/);
    } finally {
      sse.close();
      await srv.close();
    }
  });
});

test("compile error keeps output unchanged and emits error then ok on fix", async () => {
  await withProject({
    "app.blsx": `export const App = "good";`,
  }, async (dir, compilerPath) => {
    const srv = await startTestServer(dir, compilerPath);
    const sse = openSSE(srv.url);
    try {
      await sse.ready;
      let cursor = (await sse.nextEvent((e) => e.type === "hello")).index + 1;

      await writeFile(join(dir, "app.blsx"), `// ERROR: type mismatch\nexport const App = "bad";`);
      const evErr = await sse.nextEvent((e) => e.type === "error", { from: cursor });
      cursor = evErr.index + 1;
      assert.equal(evErr.event.errors[0].message, "type mismatch");

      // Output stayed unchanged
      const stillGood = await (await fetch(`${srv.url}/modules/app.js`)).text();
      assert.match(stillGood, /"good"/);

      // Revert to same good content -> nothing written, emits ok to clear overlay
      await writeFile(join(dir, "app.blsx"), `export const App = "good";`);
      const evOk = await sse.nextEvent((e) => e.type === "ok", { from: cursor });
      assert.ok(evOk.event.build > evErr.event.build);
    } finally {
      sse.close();
      await srv.close();
    }
  });
});

test("static pages render via createDevPages with client script injected and reload on change", async () => {
  await withProject({
    "app.blsx": `export const App = "app";`,
    "pages/about.blsx": `export const App = () => (out) => { out.push("<h1>About v1</h1>"); };\n`,
    "public/style.css": "body { color: red; }",
  }, async (dir, compilerPath) => {
    const srv = await startTestServer(dir, compilerPath);
    const sse = openSSE(srv.url);
    try {
      await sse.ready;
      let cursor = (await sse.nextEvent((e) => e.type === "hello")).index + 1;

      // Both app.blsx (at /) and static page (at /about) are served
      const rootRes = await fetch(`${srv.url}/`);
      assert.equal(rootRes.status, 200);
      assert.match(await rootRes.text(), /import \* as \$entry from "\/modules\/app\.js"/);

      const buildBefore = srv.build;
      const res = await fetch(`${srv.url}/about`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("cache-control"), "no-cache");
      const html = await res.text();
      assert.ok(html.includes("<h1>About v1</h1>"));
      // macOS can report the files made before the start only now, which is one more reload.
      const shown = Number(html.match(/<script type="module" src="\/@bls\/client\.js\?build=(\d+)"><\/script>/)?.[1]);
      assert.ok(shown >= buildBefore && shown <= srv.build, `build ${shown} is not from ${buildBefore} to ${srv.build}`);

      // Editing a static page triggers reload and fresh render
      await writeFile(join(dir, "pages", "about.blsx"), `export const App = () => (out) => { out.push("<h1>About v2</h1>"); };\n`);
      let edited = "";
      while (!edited.includes("<h1>About v2</h1>")) {
        cursor = (await sse.nextEvent((e) => e.type === "reload", { from: cursor })).index + 1;
        const res2 = await fetch(`${srv.url}/about`);
        assert.equal(res2.status, 200);
        edited = await res2.text();
      }

      // Editing a public/ asset triggers reload
      await writeFile(join(dir, "public", "style.css"), "body { color: blue; }");
      await sse.nextEvent((e) => e.type === "reload", { from: cursor });
    } finally {
      sse.close();
      await srv.close();
    }
  });
});

test("pages-only project serves /islands/start.js, hot-updates island-only edits, and reloads on data file edits", async () => {
  await withProject({
    "pages/index.blsx": `export const App = () => (out) => { out.push("<h1>Home</h1>"); };\n`,
    "counter.blsx": `// SERVER_MIRROR\nexport const Counter = () => "v1";\n`,
    "data/items.txt": "alpha\n",
  }, async (dir, compilerPath) => {
    const srv = await startTestServer(dir, compilerPath);
    const sse = openSSE(srv.url);
    try {
      await sse.ready;
      let cursor = (await sse.nextEvent((e) => e.type === "hello")).index + 1;

      // Pages-only project serves / without app.blsx
      const home = await fetch(`${srv.url}/`);
      assert.equal(home.status, 200);
      assert.ok((await home.text()).includes("<h1>Home</h1>"));

      // Write islands_start.js and verify /islands/start.js serves it with rewritten imports
      await writeFile(
        join(dir, ".bls", "dev", "out", "modules", "islands_start.js"),
        `import { takeIslands } from "../runtime/index.js";\ntakeIslands({ "counter.blsx#Counter": () => import("../modules/counter.js").then((m) => m.Counter) });\n`,
      );
      const start1 = await fetch(`${srv.url}/islands/start.js`);
      assert.equal(start1.status, 200);
      assert.ok((await start1.text()).includes(`"../modules/counter.js"`));

      // Editing only an island (which writes both modules/counter.js and server/modules/counter.js) emits hot update
      await writeFile(join(dir, "counter.blsx"), `// SERVER_MIRROR\nexport const Counter = () => "v2";\n`);
      const evUpdate = await sse.nextEvent((e) => e.type === "update", { from: cursor });
      cursor = evUpdate.index + 1;
      assert.ok(evUpdate.event.modules.includes("/modules/counter.js?v=1"));

      // /islands/start.js now rewrites the island import to ?v=1
      const start2 = await fetch(`${srv.url}/islands/start.js`);
      assert.equal(start2.status, 200);
      assert.ok((await start2.text()).includes(`"../modules/counter.js?v=1"`));

      // Editing a non-source data file (e.g. read by paths()) reloads devPages and broadcasts reload
      await writeFile(join(dir, "data", "items.txt"), "alpha\nbeta\n");
      await sse.nextEvent((e) => e.type === "reload", { from: cursor });
    } finally {
      sse.close();
      await srv.close();
    }
  });
});

test("CLI prints clean error on port in use and stops cleanly if project is deleted", async () => {
  await withProject({
    "app.blsx": `// ONLY_VIEWS: true\nexport const App = 1;`,
  }, async (dir, compilerPath) => {
    const first = await startTestServer(dir, compilerPath);
    try {
      // Explicit taken --port exits 2 with a clean error message (no stack trace).
      const taken = spawn(
        process.execPath,
        [DEV_SERVER_PATH, "--root", dir, "--port", String(first.port), "--compiler", process.execPath, "--compiler-args", JSON.stringify([compilerPath, dir])],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let err = "";
      taken.stderr.on("data", (d) => { err += d.toString(); });
      const code = await new Promise((r) => taken.once("exit", r));
      assert.equal(code, 2);
      assert.match(err, /already in use/);
      assert.ok(!err.includes("at listenWithPortFallback"));

      // Deleting the project while running still lets the server answer 404 for missing modules and close cleanly.
      const compPid = first.compilerPid;
      // The compiler may still be writing into it, so deleting is tried again.
      await rm(dir, { recursive: true, force: true, maxRetries: 10 });
      const res = await fetch(`${first.url}/modules/app.js`);
      assert.equal(res.status, 404);
      await first.close();
      if (compPid) {
        const deadline = Date.now() + 3000;
        let dead = false;
        while (Date.now() < deadline) {
          try { process.kill(compPid, 0); } catch { dead = true; break; }
          await new Promise((r) => setImmediate(r));
        }
        assert.equal(dead, true);
      }
    } finally {
      await first.close();
    }
  });
});

test("editor safe writes: vim writebackup, JetBrains safe write, and sed -i", async () => {
  await withProject({
    "app.blsx": `export const App = "v0";`,
  }, async (dir, compilerPath) => {
    const srv = await startTestServer(dir, compilerPath);
    const sse = openSSE(srv.url);
    try {
      await sse.ready;
      let cursor = (await sse.nextEvent((e) => e.type === "hello")).index + 1;
      const target = join(dir, "app.blsx");

      // Vim writebackup: rename target -> target~, write target, unlink target~
      const bak = join(dir, "app.blsx~");
      await rename(target, bak);
      await writeFile(target, `export const App = "vim-v1";`);
      await unlink(bak);
      cursor = (await sse.nextEvent((e) => e.type === "update", { from: cursor })).index + 1;
      assert.match(await (await fetch(`${srv.url}/modules/app.js`)).text(), /vim-v1/);

      // JetBrains safe write: write ___jb_tmp___, rename target -> ___jb_old___, rename tmp -> target, unlink old
      const jbTmp = join(dir, "app.blsx___jb_tmp___");
      const jbOld = join(dir, "app.blsx___jb_old___");
      await writeFile(jbTmp, `export const App = "jb-v2";`);
      await rename(target, jbOld);
      await rename(jbTmp, target);
      await unlink(jbOld);
      cursor = (await sse.nextEvent((e) => e.type === "update", { from: cursor })).index + 1;
      assert.match(await (await fetch(`${srv.url}/modules/app.js`)).text(), /jb-v2/);

      // sed -i in-place edit (temp file + rename)
      const sedArgs = process.platform === "darwin" ? ["-i", "", "s/jb-v2/sed-v3/", target] : ["-i", "s/jb-v2/sed-v3/", target];
      execFileSync("sed", sedArgs);
      await sse.nextEvent((e) => e.type === "update", { from: cursor });
      assert.match(await (await fetch(`${srv.url}/modules/app.js`)).text(), /sed-v3/);
      assert.equal(sse.events.filter((e) => e.type === "error").length, 0);
    } finally {
      sse.close();
      await srv.close();
    }
  });
});

test("truncate then write does not flash an empty-file compile error", async () => {
  await withProject({
    "app.blsx": `export const App = "v1";`,
    "other.blsx": `export const Other = "v1";`,
  }, async (dir, compilerPath) => {
    const srv = await startTestServer(dir, compilerPath, { debounceMs: 5, emptyGraceMs: 400 });
    const sse = openSSE(srv.url);
    try {
      await sse.ready;
      let cursor = (await sse.nextEvent((e) => e.type === "hello")).index + 1;

      // Truncate app.blsx and edit other.blsx; wait for other.js to compile while app.blsx is empty.
      await truncate(join(dir, "app.blsx"), 0);
      await writeFile(join(dir, "other.blsx"), `export const Other = "v2";`);
      cursor = (await sse.nextEvent(
        (e) => e.type === "update" && e.modules.some((m) => m.startsWith("/modules/other.js")),
        { from: cursor },
      )).index + 1;
      assert.equal(sse.events.filter((e) => e.type === "error").length, 0);

      // Now finish writing app.blsx and verify it updates cleanly with zero transient errors.
      await writeFile(join(dir, "app.blsx"), `export const App = "after-truncate";`);
      await sse.nextEvent(
        (e) => e.type === "update" && e.modules.some((m) => m.startsWith("/modules/app.js")),
        { from: cursor },
      );
      assert.equal(sse.events.filter((e) => e.type === "error").length, 0);
      assert.match(await (await fetch(`${srv.url}/modules/app.js`)).text(), /after-truncate/);
    } finally {
      sse.close();
      await srv.close();
    }
  });
});

test("touch without content change does not trigger a compile", async () => {
  await withProject({
    "app.blsx": `export const App = "v1";`,
    "other.blsx": `export const Other = "v1";`,
  }, async (dir, compilerPath) => {
    const srv = await startTestServer(dir, compilerPath);
    const sse = openSSE(srv.url);
    try {
      await sse.ready;
      let cursor = (await sse.nextEvent((e) => e.type === "hello")).index + 1;
      // A file saved just before the start has no known content yet; an edit makes it known.
      await writeFile(join(dir, "app.blsx"), `export const App = "v2";`);
      cursor = (await sse.nextEvent((e) => e.type === "update", { from: cursor })).index + 1;
      const before = (await readFile(join(dir, ".compiler-requests.jsonl"), "utf8")).trim().split("\n").length;

      const future = new Date(Date.now() + 2000);
      await utimes(join(dir, "app.blsx"), future, future);
      await writeFile(join(dir, "other.blsx"), `export const Other = "v2";`);
      await sse.nextEvent((e) => e.type === "update", { from: cursor });

      const reqs = (await readFile(join(dir, ".compiler-requests.jsonl"), "utf8"))
        .trim().split("\n").map((l) => JSON.parse(l));
      const afterInit = reqs.slice(before);
      assert.ok(afterInit.length >= 1);
      for (const req of afterInit) {
        assert.ok(!req.changed.includes("app.blsx"), `touched app.blsx should not be compiled: ${JSON.stringify(reqs)}`);
      }
    } finally {
      sse.close();
      await srv.close();
    }
  });
});

test("git checkout changing 500 files and git stash / pop", async () => {
  const files = { "app.blsx": `export const App = "branch-a";` };
  for (let i = 0; i < 500; i++) files[`src/f${i}.blsx`] = `export const F${i} = "a-${i}";`;

  await withProject(files, async (dir, compilerPath) => {
    const git = (...args) => execFileSync("git", ["-c", "core.fsync=none", "-c", "gc.auto=0", ...args], { cwd: dir, stdio: "pipe" });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    git("add", "app.blsx", "src");
    git("commit", "-q", "-m", "branch-a");
    git("checkout", "-q", "-b", "branch-b");
    await writeFile(join(dir, "app.blsx"), `export const App = "branch-b";`);
    await Promise.all(Array.from({ length: 500 }, (_, i) =>
      writeFile(join(dir, "src", `f${i}.blsx`), `export const F${i} = "b-${i}";`),
    ));
    git("add", "app.blsx", "src");
    git("commit", "-q", "-m", "branch-b");
    git("checkout", "-q", "main");

    const srv = await startTestServer(dir, compilerPath);
    const sse = openSSE(srv.url);
    try {
      await sse.ready;
      let cursor = (await sse.nextEvent((e) => e.type === "hello")).index + 1;

      git("checkout", "-q", "branch-b");
      let f499 = "";
      while (!f499.includes(`"b-499"`)) {
        const ev = await sse.nextEvent((e) => e.type === "update" || e.type === "reload", { from: cursor });
        cursor = ev.index + 1;
        f499 = await (await fetch(`${srv.url}/modules/src/f499.js`)).text();
      }
      assert.match(await (await fetch(`${srv.url}/modules/src/f0.js`)).text(), /"b-0"/);
      assert.match(f499, /"b-499"/);

      // Edit app.blsx, git stash, then git stash pop
      // A save empties the file first, so a compile that runs right then gives one more update, with the empty file.
      const appBecomes = async (re) => {
        let text = "";
        while (!re.test(text)) {
          cursor = (await sse.nextEvent((e) => e.type === "update" && e.modules.some((m) => m.startsWith("/modules/app.js")), { from: cursor })).index + 1;
          text = await (await fetch(`${srv.url}/modules/app.js`)).text();
        }
      };
      await writeFile(join(dir, "app.blsx"), `export const App = "stashed-edit";`);
      await appBecomes(/stashed-edit/);

      git("stash", "-q");
      await appBecomes(/branch-b/);

      git("stash", "pop", "-q");
      await appBecomes(/stashed-edit/);
    } finally {
      sse.close();
      await srv.close();
    }
  });
});

test("copied nested folder, folder rename, and recreating old folder name", async () => {
  const copySrc = await realpath(await mkdtemp(join(tmpdir(), "bls-copy-src-")));
  await mkdir(join(copySrc, "tree", "a", "b"), { recursive: true });
  await writeFile(join(copySrc, "tree", "a", "b", "leaf.blsx"), `export const Leaf = "copied";`);
  try {
    await withProject({
      "app.blsx": `export const App = "v1";`,
      "sub/mod.blsx": `export const Mod = "v1";`,
    }, async (dir, compilerPath) => {
      // The way of watching is the one this system uses: one watcher per folder on Linux. On macOS such watchers can get no
      // events at all, and nothing uses them there.
      const srv = await startTestServer(dir, compilerPath);
      const sse = openSSE(srv.url);
      try {
        await sse.ready;
        let cursor = (await sse.nextEvent((e) => e.type === "hello")).index + 1;
        // A save empties the file first (O_TRUNC before write), and a tree copy/rename can span multiple events;
        // wait across update/reload events until the expected module state arrives (bounded by nextEvent's timeout).
        const moduleBecomes = async (modPath, re) => {
          let text = "";
          while (!re.test(text)) {
            cursor = (await sse.nextEvent((e) => e.type === "update" || e.type === "reload", { from: cursor })).index + 1;
            const res = await fetch(`${srv.url}${modPath}`);
            text = res.status === 200 ? await res.text() : "";
          }
          assert.match(text, re);
        };

        // Copy a nested folder tree in, then edit a file inside it
        await cp(join(copySrc, "tree"), join(dir, "tree"), { recursive: true });
        await moduleBecomes("/modules/tree/a/b/leaf.js", /copied/);

        await writeFile(join(dir, "tree", "a", "b", "leaf.blsx"), `export const Leaf = "edited";`);
        await moduleBecomes("/modules/tree/a/b/leaf.js", /edited/);

        // Rename sub -> renamed, edit renamed/mod.blsx, then recreate sub/ and edit inside it
        await rename(join(dir, "sub"), join(dir, "renamed"));
        while (true) {
          cursor = (await sse.nextEvent((e) => e.type === "update" || e.type === "reload", { from: cursor })).index + 1;
          const oldRes = await fetch(`${srv.url}/modules/sub/mod.js`);
          const newRes = await fetch(`${srv.url}/modules/renamed/mod.js`);
          if (oldRes.status === 404 && newRes.status === 200) break;
        }
        assert.equal((await fetch(`${srv.url}/modules/sub/mod.js`)).status, 404);
        assert.equal((await fetch(`${srv.url}/modules/renamed/mod.js`)).status, 200);

        await writeFile(join(dir, "renamed", "mod.blsx"), `export const Mod = "v2";`);
        await moduleBecomes("/modules/renamed/mod.js", /v2/);

        await mkdir(join(dir, "sub"));
        await writeFile(join(dir, "sub", "fresh.blsx"), `export const Fresh = "f1";`);
        await moduleBecomes("/modules/sub/fresh.js", /f1/);

        await writeFile(join(dir, "sub", "fresh.blsx"), `export const Fresh = "f2";`);
        await moduleBecomes("/modules/sub/fresh.js", /f2/);
      } finally {
        sse.close();
        await srv.close();
      }
    });
  } finally {
    await rm(copySrc, { recursive: true, force: true });
  }
});

test("case-only rename triggers full compile and node_modules changes are ignored", async () => {
  await withProject({
    "app.blsx": `export const App = "v1";`,
    "foo.blsx": `export const Foo = "v1";`,
    "node_modules/pkg/dep.blsx": `export const Dep = "v1";`,
  }, async (dir, compilerPath) => {
    const srv = await startTestServer(dir, compilerPath);
    const sse = openSSE(srv.url);
    try {
      await sse.ready;
      let cursor = (await sse.nextEvent((e) => e.type === "hello")).index + 1;

      // Modifying inside node_modules must never trigger a compile
      await writeFile(join(dir, "node_modules", "pkg", "dep.blsx"), `export const Dep = "v2";`);
      await writeFile(join(dir, "app.blsx"), `export const App = "v2";`);
      cursor = (await sse.nextEvent((e) => e.type === "update", { from: cursor })).index + 1;
      const reqs1 = (await readFile(join(dir, ".compiler-requests.jsonl"), "utf8"))
        .trim().split("\n").map((l) => JSON.parse(l));
      for (const req of reqs1.slice(1)) {
        assert.ok(!req.changed.some((p) => p.includes("node_modules")), `node_modules leaked: ${JSON.stringify(req)}`);
      }

      // Case-only rename foo.blsx -> Foo.blsx must trigger a full compile (changed: [])
      await rename(join(dir, "foo.blsx"), join(dir, "Foo.blsx"));
      // Other compiles may come before it (the save above) and after it (the renamed file is as new as that compile).
      let after = [];
      while (!after.some((req) => req.changed.length === 0)) {
        cursor = (await sse.nextEvent((e) => e.type === "update" || e.type === "reload", { from: cursor })).index + 1;
        after = (await readFile(join(dir, ".compiler-requests.jsonl"), "utf8"))
          .trim().split("\n").map((l) => JSON.parse(l)).slice(reqs1.length);
      }
    } finally {
      sse.close();
      await srv.close();
    }
  });
});

test("a save while the first compile runs is compiled, although its bytes are already on the disk when the answer comes", async () => {
  await withProject({ "app.blsx": "one" }, async (dir) => {
    const compiler = join(dir, ".saving-compiler.mjs");
    await writeFile(compiler, `import { writeFileSync } from "node:fs"; import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (l) => {
  const { id, changed } = JSON.parse(l);
  if (id === 1) writeFileSync("app.blsx", "two");
  else process.stderr.write("REQUEST " + JSON.stringify(changed) + "\\n");
  console.log(JSON.stringify({ id, ok: true, entry: "modules/app.js", written: [], removed: [], sources: ["app.blsx"], ms: 0 }));
}).on("close", () => process.exit(0));`);
    let seen;
    const second = new Promise((r) => { seen = r; });
    const srv = await startDevServer({ rootDir: dir, port: 0, compilerCmd: process.execPath, compilerArgs: [compiler], stderr: { write: (t) => { if (String(t).includes("REQUEST")) seen(String(t)); } } });
    let timer;
    try {
      const got = await Promise.race([second, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("the save was lost")), 5000); })]);
      assert.match(got, /REQUEST (\[\]|\["app\.blsx"\])/);
    } finally {
      clearTimeout(timer);
      await srv.close();
    }
  });
});

test("a file saved after its digest and put back is compiled again", async () => {
  await withProject({ "app.blsx": "one", "b.blsx": "b" }, async (dir) => {
    const compiler = join(dir, ".saving-compiler.mjs");
    // Request 2 reads "between", which is on the disk only from the digest to the end of the compile.
    await writeFile(compiler, `import { writeFileSync } from "node:fs"; import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (l) => {
  const { id, changed } = JSON.parse(l);
  if (id === 2) writeFileSync("app.blsx", "between");
  process.stderr.write("REQUEST " + id + " " + JSON.stringify(changed) + "\\n");
  console.log(JSON.stringify({ id, ok: true, entry: "modules/app.js", written: [], removed: [], sources: ["app.blsx", "b.blsx"], ms: 0 }));
}).on("close", () => process.exit(0));`);
    const seen = [];
    const waiting = new Map();
    const request = (n) => new Promise((resolve, reject) => {
      if (seen.length >= n) return resolve(seen[n - 1]);
      const timer = setTimeout(() => reject(new Error("no request " + n + " after " + JSON.stringify(seen))), 4000);
      waiting.set(n, (x) => { clearTimeout(timer); resolve(x); });
    });
    const srv = await startDevServer({ rootDir: dir, port: 0, compilerCmd: process.execPath, compilerArgs: [compiler], stderr: { write: (t) => {
      for (const l of String(t).split("\n")) if (l.startsWith("REQUEST")) { seen.push(l); waiting.get(seen.length)?.(l); }
    } } });
    try {
      await writeFile(join(dir, "app.blsx"), "two");
      await request(2);
      await request(3);
      await writeFile(join(dir, "app.blsx"), "two");
      assert.match(await request(4), /app\.blsx|\[\]/);
    } finally {
      await srv.close();
    }
  });
});

test("default debounceMs (0) handles truncate-then-write, atomic rename, and cached getRewritten without false errors", async () => {
  await withProject({
    "app.blsx": `// IMPORT: ./leaf.js\nexport const v = 0;`,
    "leaf.blsx": `export const leaf = 1;`,
  }, async (dir, compilerPath) => {
    // Use default debounceMs (do not override it).
    const srv = await startDevServer({
      rootDir: dir,
      port: 0,
      restartDelayMs: 30,
      compilerCmd: process.execPath,
      compilerArgs: [compilerPath, dir],
      stderr: { write: () => {} },
    });
    const sse = openSSE(srv.url);
    try {
      await sse.ready;
      let cursor = (await sse.nextEvent((e) => e.type === "hello")).index + 1;
      const errors = [];

      // 1. Multi-step truncate-then-write
      const appPath = join(dir, "app.blsx");
      await truncate(appPath, 0);
      await writeFile(appPath, `// IMPORT: ./leaf.js\nexport const v = 2;`);
      const ev1 = await sse.nextEvent((e) => {
        if (e.type === "error") errors.push(e);
        return e.type === "update";
      }, { from: cursor });
      cursor = ev1.index + 1;
      assert.deepEqual(ev1.event.modules, ["/modules/app.js?v=1"]);

      // 2. Atomic temp + rename
      const tmpPath = join(dir, "leaf.blsx.tmp");
      await writeFile(tmpPath, `export const leaf = 2;`);
      await rename(tmpPath, join(dir, "leaf.blsx"));
      const ev2 = await sse.nextEvent((e) => {
        if (e.type === "error") errors.push(e);
        return e.type === "update";
      }, { from: cursor });
      assert.deepEqual(ev2.event.modules, ["/modules/leaf.js?v=1"]);

      // 3. Cached getRewritten reflects updated dependency versions
      const appRewritten = srv.graph.getRewritten("/modules/app.js");
      assert.ok(appRewritten && appRewritten.includes("./leaf.js?v=1"));
      const httpRes = await fetch(`${srv.url}/modules/app.js?v=1`);
      assert.equal(httpRes.status, 200);
      assert.equal(await httpRes.text(), appRewritten);

      assert.equal(errors.length, 0, `unexpected error events: ${JSON.stringify(errors)}`);
    } finally {
      sse.close();
      await srv.close();
    }
  });
});

function rawWsUpgrade(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const wsNonce = Buffer.from("the sample nonce").toString("base64");
    const sock = netConnect(port, "127.0.0.1");
    const hdrs = {
      Host: `127.0.0.1:${port}`,
      Upgrade: "websocket",
      Connection: "Upgrade",
      "Sec-WebSocket-Key": wsNonce,
      "Sec-WebSocket-Version": "13",
      ...headers,
    };
    const reqText = `GET ${path} HTTP/1.1\r\n` + Object.entries(hdrs).map(([k, v]) => `${k}: ${v}`).join("\r\n") + "\r\n\r\n";
    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf("\r\n\r\n");
      if (idx >= 0) {
        sock.off("data", onData);
        const head = buf.subarray(0, idx).toString("utf8");
        const rest = buf.subarray(idx + 4);
        const status = Number(head.split("\r\n")[0].split(" ")[1]);
        resolve({ status, head, rest, sock, key: wsNonce });
      }
    };
    sock.on("data", onData);
    sock.once("error", reject);
    sock.write(reqText);
  });
}

function makeMaskedClientFrame(opcode, payload = Buffer.alloc(0)) {
  const data = Buffer.from(payload);
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const masked = Buffer.allocUnsafe(data.length);
  for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ mask[i & 3];
  return Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | data.length]), mask, masked]);
}

function readServerFrames(sock, initial) {
  let buf = Buffer.from(initial);
  const frames = [];
  const waiters = [];
  const parse = () => {
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) break; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      if (buf.length < off + len) break;
      const payload = buf.subarray(off, off + len);
      buf = buf.subarray(off + len);
      frames.push({ opcode, payload });
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(frames[frames.length - 1])) {
          const w = waiters.splice(i, 1)[0];
          clearTimeout(w.timer);
          w.resolve(frames[frames.length - 1]);
        }
      }
    }
  };
  sock.on("data", (chunk) => { buf = Buffer.concat([buf, chunk]); parse(); });
  parse();
  return {
    nextFrame(pred, timeoutMs = 5000) {
      const found = frames.find(pred);
      if (found) return Promise.resolve(found);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out waiting for frame; seen opcodes=${frames.map((f) => f.opcode)}`)), timeoutMs);
        waiters.push({ pred, resolve, timer });
      });
    },
  };
}

test("WebSocket Origin check, keepalive ping, client ping/pong, close, SSE removed, and other addresses refused", async () => {
  // Unit checks for isAllowedWsOrigin
  assert.equal(isAllowedWsOrigin("http://127.0.0.1:5173", "127.0.0.1:5173"), true);
  assert.equal(isAllowedWsOrigin("http://192.168.1.42:5173", "192.168.1.42:5173"), true);
  assert.equal(isAllowedWsOrigin("http://[::1]:5173", "[::1]:5173"), true);
  assert.equal(isAllowedWsOrigin("http://localhost", "localhost:80"), true);
  assert.equal(isAllowedWsOrigin("https://dev.example.com", "dev.example.com:443"), true);
  assert.equal(isAllowedWsOrigin(undefined, "127.0.0.1:5173"), true);
  assert.equal(isAllowedWsOrigin("https://evil.example", "127.0.0.1:5173"), false);
  assert.equal(isAllowedWsOrigin("http://127.0.0.1:9999", "127.0.0.1:5173"), false);
  assert.equal(isAllowedWsOrigin("null", "127.0.0.1:5173"), false);
  assert.equal(isAllowedWsOrigin("http://127.0.0.1:5173", ""), false);

  // Frame encoder length boundaries (short + 16-bit extended)
  const longText = "a".repeat(200);
  const longFrame = wsFrame(0x1, longText);
  assert.equal(longFrame[0], 0x81);
  assert.equal(longFrame[1], 126);
  assert.equal(longFrame.readUInt16BE(2), 200);
  assert.equal(longFrame.subarray(4).toString("utf8"), longText);

  await withProject({
    "app.blsx": `export const App = 1;`,
  }, async (dir, compilerPath) => {
    const srv = await startTestServer(dir, compilerPath, { keepaliveMs: 50 });
    try {
      // 1. Old SSE endpoint is completely removed (404)
      const oldSse = await fetch(`${srv.url}/@bls/events`);
      assert.equal(oldSse.status, 404);

      // 2. Cross-origin and null-origin WebSocket upgrades are rejected with 403
      const bad1 = await rawWsUpgrade(srv.port, "/@bls/ws", { Origin: "https://evil.example" });
      assert.equal(bad1.status, 403);
      bad1.sock.destroy();

      const bad2 = await rawWsUpgrade(srv.port, "/@bls/ws", { Origin: "null" });
      assert.equal(bad2.status, 403);
      bad2.sock.destroy();

      // 3. Same-origin WebSocket upgrade succeeds, sends hello, keepalive ping, answers ping->pong, and echoes close
      const ok = await rawWsUpgrade(srv.port, "/@bls/ws", { Origin: `http://127.0.0.1:${srv.port}` });
      assert.equal(ok.status, 101);
      const expectedAccept = createHash("sha1").update(ok.key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      assert.ok(ok.head.includes(`Sec-WebSocket-Accept: ${expectedAccept}`));

      const reader = readServerFrames(ok.sock, ok.rest);
      const helloFrame = await reader.nextFrame((f) => f.opcode === 0x1);
      assert.equal(JSON.parse(helloFrame.payload.toString("utf8")).type, "hello");

      // Keepalive ping frame arrives automatically
      const keepalivePing = await reader.nextFrame((f) => f.opcode === 0x9);
      assert.equal(keepalivePing.opcode, 0x9);

      // Client ping gets pong with matching payload
      ok.sock.write(makeMaskedClientFrame(0x9, Buffer.from("hi")));
      const pong = await reader.nextFrame((f) => f.opcode === 0xa);
      assert.equal(pong.payload.toString("utf8"), "hi");

      // Client close gets close echo and closes cleanly
      const closed = new Promise((r) => ok.sock.once("end", r));
      ok.sock.write(makeMaskedClientFrame(0x8, Buffer.from([0x03, 0xe8])));
      const closeReply = await reader.nextFrame((f) => f.opcode === 0x8);
      assert.deepEqual([...closeReply.payload], [0x03, 0xe8]);
      await closed;
      ok.sock.destroy();

      // 4. A WebSocket for another address is refused at once
      const other = await rawWsUpgrade(srv.port, "/api/ws", { Origin: `http://127.0.0.1:${srv.port}` });
      assert.equal(other.status, 404);
      other.sock.destroy();
    } finally {
      await srv.close();
    }
  });
});

test("dev server attaches stdin error handler so compiler EPIPE exit does not crash process", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bls-dev-epipe-"));
  const uncaught = [];
  const onUncaught = (err) => uncaught.push(err);
  process.on("uncaughtException", onUncaught);
  try {
    const epipeCompiler = join(dir, ".epipe-compiler.mjs");
    // Immediately closes stdin and exits without reading so writes to stdin hit EPIPE.
    await writeFile(epipeCompiler, "process.stdin.destroy(); process.exit(1);\n");
    await writeFile(join(dir, "app.blsx"), "export const App = 1;\n");

    const srv = await startDevServer({
      rootDir: dir,
      port: 0,
      compilerCmd: process.execPath,
      compilerArgs: [epipeCompiler],
      restartDelayMs: 10000,
    });
    try {
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(uncaught.length, 0);
    } finally {
      await srv.close();
    }
  } finally {
    process.off("uncaughtException", onUncaught);
    await rm(dir, { recursive: true, force: true });
  }
});

test("createDarwinFileWatcher detects in-place writes, atomic renames, >200 files, and LRU promotion without sleeps", async () => {
  if (process.platform !== "darwin") {
    assert.equal(createDarwinFileWatcher({ realRoot: tmpdir(), onEvents: () => {} }), null);
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), "bls-darwin-vnode-"));
  const realRoot = await realpath(dir);
  const file = join(realRoot, "leaf.blsx");
  await writeFile(file, "v0\n");

  const makeWaiterHub = () => {
    const waiters = [];
    return {
      onEvents(files) {
        for (const f of files) {
          for (let i = waiters.length - 1; i >= 0; i--) {
            if (waiters[i].rel === f) {
              clearTimeout(waiters[i].timer);
              const w = waiters.splice(i, 1)[0];
              w.resolve(f);
            }
          }
        }
      },
      nextEvent(rel, timeoutMs = 2000) {
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`timed out waiting for vnode event on ${rel}`)), timeoutMs);
          waiters.push({ rel, resolve, timer });
        });
      },
    };
  };

  const hub = makeWaiterHub();
  const watcher = createDarwinFileWatcher({ realRoot, onEvents: hub.onEvents });
  assert.ok(watcher, "expected darwin vnode watcher on macOS");

  const lruHub = makeWaiterHub();
  const lruWatcher = createDarwinFileWatcher({ realRoot, maxFiles: 2, onEvents: lruHub.onEvents });
  assert.ok(lruWatcher, "expected LRU darwin vnode watcher on macOS");

  try {
    await watcher.sync(new Set(["leaf.blsx"]));

    // 1. In-place write triggers immediate vnode event
    const p1 = hub.nextEvent("leaf.blsx");
    await writeFile(file, "v1\n");
    assert.equal(await p1, "leaf.blsx");

    // 2. Atomic rename (temp file -> target) triggers event and re-attaches to the new inode
    const tmp = join(realRoot, "leaf.blsx.tmp");
    await writeFile(tmp, "v2\n");
    const p2 = hub.nextEvent("leaf.blsx");
    await rename(tmp, file);
    assert.equal(await p2, "leaf.blsx");

    // 3. Subsequent write on the renamed inode still triggers an event
    const p3 = hub.nextEvent("leaf.blsx");
    await writeFile(file, "v3\n");
    assert.equal(await p3, "leaf.blsx");

    // 4. Watching >200 files succeeds without dropping back to zero
    const manyNames = Array.from({ length: 300 }, (_, i) => `c${i}.blsx`);
    await Promise.all(manyNames.map((n) => writeFile(join(realRoot, n), "init\n")));
    await watcher.sync(new Set(manyNames));
    assert.equal(watcher.stats.activeCount, 300);
    const leafRel = manyNames[299];
    const pLeaf = hub.nextEvent(leafRel);
    await writeFile(join(realRoot, leafRel), "updated\n");
    assert.equal(await pLeaf, leafRel);

    // 5. Exceeding maxFiles caps active fds cleanly, survives GC, and touch() promotes an uncovered file
    await Promise.all(["a.blsx", "b.blsx", "c.blsx"].map((n) => writeFile(join(realRoot, n), "v0\n")));
    globalThis.Bun?.gc?.(true);
    await lruWatcher.sync(new Set(["a.blsx", "b.blsx", "c.blsx"]));
    assert.equal(lruWatcher.stats.activeCount, 2);
    await lruWatcher.touch("c.blsx");
    assert.equal(lruWatcher.stats.activeCount, 2);
    const pPromoted = lruHub.nextEvent("c.blsx");
    await writeFile(join(realRoot, "c.blsx"), "v1\n");
    assert.equal(await pPromoted, "c.blsx");
  } finally {
    lruWatcher.close();
    watcher.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Windows save resilience: transient EBUSY/EPERM defers without error and ancestor dir change does not trigger full recompile", async () => {
  await withProject({
    "app.blsx": `// IMPORT: ./src/leaf.js\nexport const App = 1;`,
    "src/leaf.blsx": `export const Leaf = "v0";`,
  }, async (dir, compilerPath) => {
    const leafAbs = join(dir, "src", "leaf.blsx");
    let injectBusy = 0;
    let busyHits = 0;
    const srv = await startTestServer(dir, compilerPath, {
      debounceMs: 0,
      missingGraceMs: 400,
      readFile: async (p, ...args) => {
        if (p === leafAbs && injectBusy > 0) {
          injectBusy--;
          busyHits++;
          const err = new Error("resource busy or locked");
          err.code = busyHits === 1 ? "EBUSY" : "EPERM";
          throw err;
        }
        return readFile(p, ...args);
      },
    });
    const sse = openSSE(srv.url);
    try {
      await sse.ready;
      let cursor = (await sse.nextEvent((e) => e.type === "hello")).index + 1;

      // 1. Simulate Windows sharing violation (EBUSY then EPERM) on the first two read attempts after save.
      injectBusy = 2;
      await writeFile(leafAbs, `export const Leaf = "v1-after-busy";`);
      const ev1 = await sse.nextEvent((e) => e.type === "update" || e.type === "error", { from: cursor });
      cursor = ev1.index + 1;
      assert.equal(ev1.event.type, "update", "transient EBUSY/EPERM must defer and succeed without flashing error");
      assert.equal(busyHits, 2, "expected both injected EBUSY/EPERM attempts to be retried");
      const code1 = await (await fetch(`${srv.url}/modules/src/leaf.js`)).text();
      assert.match(code1, /v1-after-busy/);

      // 2. Touch ancestor directory mtime (simulates Windows ReadDirectoryChangesW FILE_ACTION_MODIFIED on parent dir)
      //    then perform a normal leaf edit; verify no spurious full recompile (changed: []) was triggered.
      const beforeReqs = (await readFile(join(dir, ".compiler-requests.jsonl"), "utf8"))
        .trim().split("\n").length;
      const nowSec = Date.now() / 1000 + 1;
      await utimes(join(dir, "src"), nowSec, nowSec);
      await writeFile(leafAbs, `export const Leaf = "v2-incremental";`);
      const ev2 = await sse.nextEvent((e) => e.type === "update" || e.type === "reload", { from: cursor });
      assert.equal(ev2.event.type, "update");
      const code2 = await (await fetch(`${srv.url}/modules/src/leaf.js`)).text();
      assert.match(code2, /v2-incremental/);

      const reqs = (await readFile(join(dir, ".compiler-requests.jsonl"), "utf8"))
        .trim().split("\n").map((l) => JSON.parse(l));
      const fullAfterTouch = reqs.slice(beforeReqs).filter((r) => !r.changed || r.changed.length === 0);
      assert.deepEqual(fullAfterTouch, [], `unexpected full compile after ancestor dir mtime change: ${JSON.stringify(reqs)}`);
    } finally {
      sse.close();
      await srv.close();
    }
  });
});

test("pre-bundles bare npm imports with shared chunks, rewrites /modules/*.js, serves /@bls/deps/*, and keeps leaf HMR fast", async () => {
  await withProject({
    "package.json": JSON.stringify({ name: "three-demo", type: "module" }),
    "node_modules/three-lite/package.json": JSON.stringify({
      name: "three-lite",
      type: "module",
      exports: { ".": "./index.js", "./addons/*": "./addons/*" },
    }),
    "node_modules/three-lite/index.js": `export const TOKEN = { k: 1 }; export class Scene {}\n`,
    "node_modules/three-lite/addons/controls.js": `import { TOKEN, Scene } from "three-lite"; export const ctrl = () => ({ TOKEN, ok: new Scene() instanceof Scene });\n`,
    "node_modules/extra-pkg/package.json": JSON.stringify({ name: "extra-pkg", type: "module", main: "index.js" }),
    "node_modules/extra-pkg/index.js": `export const EXTRA = "yes";\n`,
    "app.blsx": `// IMPORT: three-lite\n// IMPORT: three-lite/addons/controls.js\n// IMPORT: ./src/leaf.js\nexport const App = 1;`,
    "src/leaf.blsx": `export const Leaf = "v0";`,
  }, async (dir, compilerPath) => {
    const srv = await startTestServer(dir, compilerPath, { debounceMs: 0 });
    const sse = openSSE(srv.url);
    try {
      await sse.ready;
      let cursor = (await sse.nextEvent((e) => e.type === "hello")).index + 1;

      const appRes = await fetch(`${srv.url}/modules/app.js`);
      assert.equal(appRes.status, 200);
      const appCode = await appRes.text();
      assert.doesNotMatch(appCode, /from "three-lite"/);
      assert.doesNotMatch(appCode, /from "three-lite\/addons\/controls\.js"/);

      const depUrls = [...appCode.matchAll(/from "(\/@bls\/deps\/[^"]+)"/g)].map((m) => m[1]);
      assert.equal(depUrls.length, 2, `expected 2 rewritten dep URLs in:\n${appCode}`);

      // Both pre-bundled entries and their shared chunk are served with immutable cache headers.
      const bodies = [];
      for (const u of depUrls) {
        const r = await fetch(`${srv.url}${u}`);
        assert.equal(r.status, 200, `failed to fetch ${u}`);
        assert.match(r.headers.get("content-type") || "", /javascript/);
        assert.match(r.headers.get("cache-control") || "", /immutable/);
        bodies.push(await r.text());
      }
      const chunkMatch = bodies[0].match(/from "(\.\/chunk-[^"]+)"/);
      assert.ok(chunkMatch, `expected shared chunk import in:\n${bodies[0]}`);
      const depBase = depUrls[0].split("?")[0].replace(/\/[^/]+$/, "");
      const chunkRes = await fetch(`${srv.url}${depBase}/${chunkMatch[1].slice(2)}`);
      assert.equal(chunkRes.status, 200);
      assert.match(await chunkRes.text(), /TOKEN/);

      // Editing a view-only leaf still hot-updates without reloading or re-bundling deps.
      await writeFile(join(dir, "src/leaf.blsx"), `export const Leaf = "v1";`);
      const evLeaf = await sse.nextEvent((e) => e.type === "update" || e.type === "reload", { from: cursor });
      cursor = evLeaf.index + 1;
      assert.equal(evLeaf.event.type, "update");

      // Adding a new bare npm import triggers a clean reload and rewrites the new specifier.
      await writeFile(
        join(dir, "app.blsx"),
        `// IMPORT: three-lite\n// IMPORT: three-lite/addons/controls.js\n// IMPORT: extra-pkg\n// IMPORT: ./src/leaf.js\nexport const App = 2;`,
      );
      const evAdd = await sse.nextEvent((e) => e.type === "reload" || e.type === "error", { from: cursor });
      assert.equal(evAdd.event.type, "reload");
      const appCode2 = await (await fetch(`${srv.url}/modules/app.js`)).text();
      const depUrls2 = [...appCode2.matchAll(/from "(\/@bls\/deps\/[^"]+)"/g)].map((m) => m[1]);
      assert.equal(depUrls2.length, 3);
      for (const u of depUrls2) {
        const r = await fetch(`${srv.url}${u}`);
        assert.equal(r.status, 200);
      }
    } finally {
      sse.close();
      await srv.close();
    }
  });
});

test("reports E_DEV_DEP error for missing npm package and recovers when package.json changes", async () => {
  await withProject({
    "package.json": JSON.stringify({ name: "recover-demo", type: "module" }),
    "app.blsx": `// IMPORT: late-pkg\nexport const App = 1;`,
  }, async (dir, compilerPath) => {
    const srv = await startTestServer(dir, compilerPath, { debounceMs: 0 });
    const sse = openSSE(srv.url);
    try {
      await sse.ready;
      const errEv = await sse.nextEvent((e) => e.type === "error");
      assert.equal(errEv.event.errors[0]?.code, "E_DEV_DEP");
      const cursor = errEv.index + 1;

      await mkdir(join(dir, "node_modules/late-pkg"), { recursive: true });
      await writeFile(
        join(dir, "node_modules/late-pkg/package.json"),
        JSON.stringify({ name: "late-pkg", type: "module", main: "index.js" }),
      );
      await writeFile(join(dir, "node_modules/late-pkg/index.js"), `export const READY = 1;\n`);
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({ name: "recover-demo", type: "module", dependencies: { "late-pkg": "1.0.0" } }),
      );

      const recEv = await sse.nextEvent((e) => e.type === "reload" || e.type === "ok", { from: cursor });
      assert.equal(recEv.event.type, "reload");

      const appCode = await (await fetch(`${srv.url}/modules/app.js`)).text();
      const m = appCode.match(/from "(\/@bls\/deps\/[^"]+)"/);
      assert.ok(m, `expected rewritten dep URL after recovery:\n${appCode}`);
      const depRes = await fetch(`${srv.url}${m[1]}`);
      assert.equal(depRes.status, 200);
      assert.match(await depRes.text(), /READY/);
    } finally {
      sse.close();
      await srv.close();
    }
  });
});

test("scanImports handles comments, strings, templates, regexes, property access, dynamic import, and exports", () => {
  const src = [
    `// import "./line-comment.js";`,
    `/* export * from "./block-comment.js"; */`,
    `const s1 = "import './double-str.js'";`,
    `const s2 = 'export { a } from "./single-str.js"';`,
    `const t1 = \`import "./tpl.js" \${"import './tpl-expr.js'" /* import "./tpl-comment.js" */} \` + \`nested \${\`inner\`}\`;`,
    `const r1 = /import "\\/fake\\/.js"/g;`,
    `const r2 = /[/]import ".\\/charclass.js"/;`,
    `const div1 = a / b / 2;`,
    `const div2 = fn() / 2;`,
    `const div3 = arr[0] / 2;`,
    `let k = 1; const div4 = k++ / 2;`,
    `obj.import("./prop-import.js");`,
    `obj.export;`,
    `const metaUrl = import.meta.url;`,
    `const nonLit = import("./concat-" + name);`,
    `const nestedDyn = import(import("./nested-dyn.js"));`,
    `const objMethod = { import: () => import("./in-obj.js") };`,
    `import "./side-effect.js";`,
    `import def from './default.js';`,
    `import * as ns from "./star.js";`,
    `import {\n  alpha,\n  beta as b,\n} from "./multiline.js";`,
    `const dyn1 = import("./dyn1.js");`,
    `const dyn2 = import("./dyn2.js", { with: { type: "json" } });`,
    `export * from "./reall.js";`,
    `export * as rens from "./rens.js";`,
    `export { a, b as c } from "./relist.js";`,
    `export { s1, s2 };`,
    `export const afterExport = 1;`,
  ].join("\n");

  const found = scanImports(src);
  assert.deepEqual(
    found.map((s) => s.value),
    [
      "./nested-dyn.js",
      "./in-obj.js",
      "./side-effect.js",
      "./default.js",
      "./star.js",
      "./multiline.js",
      "./dyn1.js",
      "./dyn2.js",
      "./reall.js",
      "./rens.js",
      "./relist.js",
    ],
  );
  // Every returned token slice matches the exact quoted literal in `src`.
  for (const s of found) {
    assert.equal(src.slice(s.start, s.end), s.quote + s.value + s.quote);
  }
});

test("createModuleGraph incremental applyCompile is O(1) on 600-module graph, discovers new transitive imports, and handles removals/entry changes", async () => {
  const rawDir = await mkdtemp(join(tmpdir(), "bls-graph-inc-"));
  const outDir = await realpath(rawDir);
  try {
    const modsDir = join(outDir, "modules");
    await mkdir(modsDir, { recursive: true });
    const N = 600;
    const appImports = [];
    const written = ["modules/app.js"];
    for (let i = 0; i < N; i++) {
      appImports.push(`import { C${i} } from "./c${i}.js";`);
      written.push(`modules/c${i}.js`);
      await writeFile(
        join(modsDir, `c${i}.js`),
        `export const C${i} = ${i};\n$hot.module("c${i}.blsx", { onlyViews: true });\n`,
      );
    }
    await writeFile(
      join(modsDir, "app.js"),
      `${appImports.join("\n")}\nexport const App = 1;\n$hot.module("app.blsx", { onlyViews: true });\n`,
    );

    const graph = createModuleGraph();
    const initRes = await graph.applyCompile(outDir, { entry: "modules/app.js", written, removed: [] }, true);
    assert.equal(initRes.action, "initial");
    assert.equal(graph.modules.size, N + 1);

    // Edit 1 leaf module: verify BFS does NOT walk the 600 unrelated modules.
    await writeFile(
      join(modsDir, "c250.js"),
      `export const C250 = 2500;\n$hot.module("c250.blsx", { onlyViews: true });\n`,
    );
    let getCount = 0;
    let setCount = 0;
    const origGet = graph.modules.get.bind(graph.modules);
    const origSet = graph.modules.set.bind(graph.modules);
    graph.modules.get = (k) => { getCount++; return origGet(k); };
    graph.modules.set = (k, v) => { setCount++; return origSet(k, v); };
    const incRes = await graph.applyCompile(outDir, { entry: "modules/app.js", written: ["modules/c250.js"], removed: [] }, false);
    graph.modules.get = origGet;
    graph.modules.set = origSet;

    assert.equal(incRes.action, "update");
    assert.deepEqual(incRes.modules, ["/modules/c250.js?v=1"]);
    assert.equal(setCount, 1, `expected only 1 module learned, got ${setCount}`);
    assert.ok(getCount < 20, `expected O(1) module lookups on 600-module graph, got ${getCount}`);

    // Add a new transitive chain on disk (c250 -> newA -> newB) where only c250 is listed in written.
    await writeFile(join(modsDir, "newB.js"), `export const B = 2;\n$hot.module("newB.blsx", { onlyViews: true });\n`);
    await writeFile(join(modsDir, "newA.js"), `import { B } from "./newB.js";\nexport const A = B;\n$hot.module("newA.blsx", { onlyViews: true });\n`);
    await writeFile(join(modsDir, "c250.js"), `import { A } from "./newA.js";\nexport const C250 = A;\n$hot.module("c250.blsx", { onlyViews: true });\n`);
    const transRes = await graph.applyCompile(outDir, { entry: "modules/app.js", written: ["modules/c250.js"], removed: [] }, false);
    assert.equal(transRes.action, "update");
    assert.ok(graph.modules.has("/modules/newA.js"), "expected newA to be discovered");
    assert.ok(graph.modules.has("/modules/newB.js"), "expected transitive newB to be discovered");
    assert.ok(graph.importers.get("/modules/newB.js")?.has("/modules/newA.js"));

    // Removal of newB propagates to importer newA and removes newB cleanly.
    const remRes = await graph.applyCompile(outDir, { entry: "modules/app.js", written: [], removed: ["modules/newB.js"] }, false);
    assert.equal(remRes.action, "update");
    assert.equal(graph.modules.has("/modules/newB.js"), false);
    assert.deepEqual(remRes.modules, ["/modules/newA.js?v=1"]);

    // Entry change triggers full discovery from the new entry.
    await writeFile(join(modsDir, "altLeaf.js"), `export const Alt = 1;\n$hot.module("altLeaf.blsx", { onlyViews: true });\n`);
    await writeFile(join(modsDir, "app2.js"), `import { Alt } from "./altLeaf.js";\nexport const App2 = Alt;\n$hot.module("app2.blsx", { onlyViews: true });\n`);
    const entryRes = await graph.applyCompile(outDir, { entry: "modules/app2.js", written: ["modules/app2.js"], removed: [] }, false);
    assert.equal(entryRes.action, "update");
    assert.ok(graph.modules.has("/modules/app2.js"));
    assert.ok(graph.modules.has("/modules/altLeaf.js"));

    // Optional inline writtenMeta works without reading the file from disk.
    const inlineCode = `export const Inline = 42;\n$hot.module("inline.blsx", { onlyViews: true });\n`;
    const inlineRes = await graph.applyCompile(outDir, {
      entry: "modules/app2.js",
      written: ["modules/inline_only.js"],
      removed: [],
      writtenMeta: { "modules/inline_only.js": { code: inlineCode } },
    }, false);
    assert.equal(inlineRes.action, "update");
    assert.equal(graph.getRewritten("/modules/inline_only.js"), inlineCode);
  } finally {
    await rm(outDir, { recursive: true, force: true, maxRetries: 10 });
  }
});

test("createModuleGraph caches rewritten output/Buffer/ETag and invalidates on dep version, depMap, or module change", async () => {
  const rawDir = await mkdtemp(join(tmpdir(), "bls-graph-cache-"));
  const outDir = await realpath(rawDir);
  try {
    const modsDir = join(outDir, "modules");
    await mkdir(modsDir, { recursive: true });
    await writeFile(join(modsDir, "leaf.js"), `export const Leaf = 1;\n$hot.module("leaf.blsx", { onlyViews: true });\n`);
    await writeFile(
      join(modsDir, "app.js"),
      `import { Leaf } from "./leaf.js";\nimport { x } from "pkg-a";\nexport const App = [Leaf, x];\n$hot.module("app.blsx", { onlyViews: true });\n`,
    );

    const graph = createModuleGraph();
    await graph.applyCompile(outDir, { entry: "modules/app.js", written: ["modules/app.js", "modules/leaf.js"], removed: [] }, true);

    const depMap = new Map([["pkg-a", "/@bls/deps/hash1/pkg-a.js"]]);
    const e1 = graph.getRewrittenEntry("/modules/app.js", depMap);
    const e2 = graph.getRewrittenEntry("/modules/app.js", depMap);
    assert.ok(e1 && Buffer.isBuffer(e1.buf) && typeof e1.etag === "string");
    assert.strictEqual(e1, e2, "unchanged inputs should return the cached entry object");
    assert.match(e1.code, /from "\/@bls\/deps\/hash1\/pkg-a\.js"/);

    // Bump dependency version -> cache invalidates.
    graph.versions.set("/modules/leaf.js", 1);
    const e3 = graph.getRewrittenEntry("/modules/app.js", depMap);
    assert.notStrictEqual(e3, e1);
    assert.notEqual(e3.etag, e1.etag);
    assert.match(e3.code, /from "\.\/leaf\.js\?v=1"/);
    assert.strictEqual(graph.getRewrittenEntry("/modules/app.js", depMap), e3);

    // Mutate depMap -> cache invalidates.
    depMap.set("pkg-a", "/@bls/deps/hash2/pkg-a.js");
    const e4 = graph.getRewrittenEntry("/modules/app.js", depMap);
    assert.notStrictEqual(e4, e3);
    assert.notEqual(e4.etag, e3.etag);
    assert.match(e4.code, /from "\/@bls\/deps\/hash2\/pkg-a\.js"/);

    // Recompile module itself -> cache invalidates.
    await writeFile(
      join(modsDir, "app.js"),
      `import { Leaf } from "./leaf.js";\nimport { x } from "pkg-a";\nexport const App = [Leaf, x, 2];\n$hot.module("app.blsx", { onlyViews: true });\n`,
    );
    await graph.applyCompile(outDir, { entry: "modules/app.js", written: ["modules/app.js"], removed: [] }, false);
    const e5 = graph.getRewrittenEntry("/modules/app.js", depMap);
    assert.notStrictEqual(e5, e4);
    assert.notEqual(e5.etag, e4.etag);
    assert.match(e5.code, /\[Leaf, x, 2\]/);
  } finally {
    await rm(outDir, { recursive: true, force: true, maxRetries: 10 });
  }
});





