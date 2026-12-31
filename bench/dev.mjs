// Dev loop benchmark: BloodScript vs Vite + Solid vs Vite + React
// Compares: build after edit, dev start to page (cold/warm), save to visible (leaf/root) across 10, 100, 1,000 components.
// usage: node bench/dev.mjs [--bls PATH] [--sizes 10,100,1000] [--samples N] [--build-samples N] [--start-samples N] [--work PATH] [--reload] [--only bls,solid,react] [--json]
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, watch, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { cpus, homedir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const here = dirname(fileURLToPath(import.meta.url));
const flag = (name) => process.argv.includes("--" + name);
const option = (name, fallback) => {
  const i = process.argv.indexOf("--" + name);
  return i < 0 ? fallback : process.argv[i + 1];
};

const blsBin = resolve(option("bls", join(here, "../out/bls")));
const sizes = option("sizes", "10,100,1000").split(",").map(Number).filter((n) => n > 0);
const samples = Number(option("samples", 10));
const buildSamples = option("build-samples", null);
const startSamples = Number(option("start-samples", 3));
const work = resolve(option("work", join(homedir(), ".cache/bloodscript/dev-bench")));
const forceReload = flag("reload");
const jsonOut = flag("json");
const only = new Set(option("only", "bls,solid,react").split(",").map((s) => s.trim()).filter(Boolean));
const settleMs = Number(option("settle-ms", 150));

const COMPETITOR_DEPS = {
  "@types/react": "^19.3.4",
  "@types/react-dom": "^19.3.0",
  "@vitejs/plugin-react": "^6.4.0",
  "react": "^19.3.1",
  "react-dom": "^19.3.1",
  "solid-js": "1.9",
  "typescript": "^7.1.2",
  "vite": "^8.4.6",
  "vite-plugin-solid": "^2.11.17",
};

function loadPlaywright() {
  const env = process.env.BLS_PLAYWRIGHT;
  const base = env ? (env.endsWith(".json") ? env : join(env, "package.json")) : join(here, "package.json");
  return createRequire(base)("playwright-core");
}

function runSync(cmd, args, cwd) {
  const a = performance.now();
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 1 << 26 });
  if (r.status !== 0) {
    throw new Error(cmd + " " + args.join(" ") + "\n" + ((r.stdout ?? "") + (r.stderr ?? "") + (r.error ?? "")).slice(-1200));
  }
  return { ms: performance.now() - a, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

const sorted = (xs) => [...xs].sort((a, b) => a - b);
const pct = (xs, q) => {
  const s = sorted(xs);
  return s[Math.floor((s.length - 1) * q)];
};
const stats = (xs) => ({
  p50: Number(pct(xs, 0.5).toFixed(2)),
  p95: Number(pct(xs, 0.95).toFixed(2)),
  min: Number(Math.min(...xs).toFixed(2)),
  max: Number(Math.max(...xs).toFixed(2)),
  n: xs.length,
});

function hasBlsDev() {
  const r = spawnSync(blsBin, ["--help"], { encoding: "utf8" });
  return /\bbls dev\b/.test((r.stdout ?? "") + (r.stderr ?? ""));
}

function ensureCompetitorPackages() {
  if (!only.has("solid") && !only.has("react")) return;
  mkdirSync(work, { recursive: true });
  const pkgPath = join(work, "package.json");
  const want = JSON.stringify({ private: true, type: "module", dependencies: COMPETITOR_DEPS }, null, 2) + "\n";
  const current = existsSync(pkgPath) ? readFileSync(pkgPath, "utf8") : "";
  const hasVite = existsSync(join(work, "node_modules/vite/package.json"));
  const hasSolid = existsSync(join(work, "node_modules/vite-plugin-solid/package.json"));
  const hasReact = existsSync(join(work, "node_modules/@vitejs/plugin-react/package.json"));
  if (current !== want || !hasVite || !hasSolid || !hasReact) {
    writeFileSync(pkgPath, want);
    const bunCheck = spawnSync("bun", ["--version"], { encoding: "utf8" });
    const installer = bunCheck.status === 0 ? ["bun", ["install"]] : ["npm", ["install", "--no-audit", "--no-fund"]];
    if (!jsonOut) console.error("Installing competitor packages in " + work + "...");
    runSync(installer[0], installer[1], work);
  }
}

// Component generators: identical structure and behavior across BloodScript, Solid, and React.
function genBls(i, n, v = 0) {
  const kids = [2 * i + 1, 2 * i + 2].filter((k) => k < n);
  return (
    kids.map((k) => `import { C${k} } from "./C${k}.blsx"\n`).join("") +
    `export struct Item${i} { id: i32, name: str }\n` +
    `fn items${i}(n: i32) -> List<Item${i}> {\n` +
    `    let out: List<Item${i}> = []\n` +
    `    for k in 0..n { out.push(Item${i} { id: k, name: "item \${k}" }) }\n` +
    `    out\n` +
    `}\n` +
    `export view C${i}(depth: i32) {\n` +
    `    signal count = 0\n` +
    `    derived twice = count * 2\n` +
    `    <section class="c">\n` +
    `        <h3 id="t${i}">component ${i} v${v}</h3>\n` +
    `        <button id="b${i}" on:click={fn() { count = count + 1 }}>{count} / {twice} / {depth}</button>\n` +
    `        {if count > 3 { <p>many</p> } else { <p>few</p> }}\n` +
    `        <ul><For each={items${i}(3)} key={fn(x: Item${i}) -> i32 { x.id }}>{fn(x: Item${i}) -> ViewNode { <li>{x.name}</li> }}</For></ul>\n` +
    kids.map((k) => `        <C${k} depth={depth + 1}/>\n`).join("") +
    `    </section>\n` +
    `}\n`
  );
}

function genJsx(react) {
  return (i, n, v = 0) => {
    const kids = [2 * i + 1, 2 * i + 2].filter((k) => k < n);
    const c = react ? "count" : "count()";
    const t = react ? "twice" : "twice()";
    const d = react ? "depth" : "props.depth";
    return (
      (react ? 'import { useState } from "react";\n' : 'import { createSignal, For, Show } from "solid-js";\n') +
      kids.map((k) => `import { C${k} } from "./C${k}";\n`).join("") +
      `interface Item${i} { id: number; name: string }\n` +
      `function items${i}(n: number): Item${i}[] {\n` +
      `  const out: Item${i}[] = [];\n` +
      `  for (let k = 0; k < n; k++) out.push({ id: k, name: \`item \${k}\` });\n` +
      `  return out;\n` +
      `}\n` +
      `export function C${i}` +
      (react
        ? `({ depth }: { depth: number }) {\n  const [count, setCount] = useState(0);\n  const twice = count * 2;\n`
        : `(props: { depth: number }) {\n  const [count, setCount] = createSignal(0);\n  const twice = () => count() * 2;\n`) +
      `  return <section ${react ? "className" : "class"}="c">\n` +
      `    <h3 id="t${i}">component ${i} v${v}</h3>\n` +
      `    <button id="b${i}" onClick={() => setCount((c) => c + 1)}>{${c}} / {${t}} / {${d}}</button>\n` +
      `    ${react ? "{count > 3 ? <p>many</p> : <p>few</p>}" : "<Show when={count() > 3} fallback={<p>few</p>}><p>many</p></Show>"}\n` +
      `    <ul>${react ? `{items${i}(3).map((x) => <li key={x.id}>{x.name}</li>)}` : `<For each={items${i}(3)}>{(x) => <li>{x.name}</li>}</For>`}</ul>\n` +
      kids.map((k) => `    <C${k} depth={${d} + 1} />\n`).join("") +
      `  </section>;\n` +
      `}\n`
    );
  };
}

const generators = { bls: genBls, solid: genJsx(false), react: genJsx(true) };
const indexHtml = '<!doctype html><meta charset="utf-8"><div id="app"></div><script type="module" src="/main.tsx"></script>';

function makeProjects(dir, n) {
  rmSync(dir, { recursive: true, force: true });
  for (const f of ["bls", "solid", "react"]) {
    if (!only.has(f)) continue;
    mkdirSync(join(dir, f), { recursive: true });
  }
  for (let i = 0; i < n; i++) {
    if (only.has("bls")) writeFileSync(join(dir, "bls", `C${i}.blsx`), generators.bls(i, n, 0));
    if (only.has("solid")) writeFileSync(join(dir, "solid", `C${i}.tsx`), generators.solid(i, n, 0));
    if (only.has("react")) writeFileSync(join(dir, "react", `C${i}.tsx`), generators.react(i, n, 0));
  }
  if (only.has("bls")) {
    writeFileSync(join(dir, "bls/app.blsx"), 'import { C0 } from "./C0.blsx"\nexport view App() { <C0 depth={0}/> }\n');
  }
  if (only.has("solid")) {
    writeFileSync(
      join(dir, "solid/main.tsx"),
      'import { render } from "solid-js/web";\nimport { C0 } from "./C0";\nrender(() => <C0 depth={0} />, document.getElementById("app")!);\n',
    );
  }
  if (only.has("react")) {
    writeFileSync(
      join(dir, "react/main.tsx"),
      'import { createRoot } from "react-dom/client";\nimport { C0 } from "./C0";\ncreateRoot(document.getElementById("app")!).render(<C0 depth={0} />);\n',
    );
  }
  for (const f of ["solid", "react"]) {
    if (!only.has(f)) continue;
    const sub = join(dir, f);
    writeFileSync(join(sub, "index.html"), indexHtml);
    writeFileSync(join(sub, "package.json"), '{"type":"module"}\n');
    writeFileSync(
      join(sub, "vite.config.js"),
      (f === "solid" ? 'import plugin from "vite-plugin-solid";' : 'import plugin from "@vitejs/plugin-react";') +
        '\nexport default { plugins: [plugin()], logLevel: "error", build: { chunkSizeWarningLimit: 1e6 } };\n',
    );
    writeFileSync(
      join(sub, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          module: "esnext",
          moduleResolution: "bundler",
          target: "es2022",
          lib: ["es2022", "dom", "dom.iterable"],
          jsx: f === "solid" ? "preserve" : "react-jsx",
          ...(f === "solid" ? { jsxImportSource: "solid-js" } : {}),
        },
        include: ["*.tsx"],
      }),
    );
  }
}

function collectVersions(browser) {
  const pkgVer = (name) => {
    const p = join(work, "node_modules", name, "package.json");
    return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")).version : null;
  };
  const blsVer = spawnSync(blsBin, ["--version"], { encoding: "utf8" }).stdout.trim();
  const bunVer = spawnSync("bun", ["--version"], { encoding: "utf8" }).stdout.trim();
  return {
    bls: blsVer,
    node: process.version,
    bun: bunVer || null,
    chrome: browser.version(),
    os: `${process.platform} ${process.arch}`,
    cpu: cpus()[0]?.model ?? "unknown",
    vite: pkgVer("vite"),
    fsevents: pkgVer("fsevents"),
    "solid-js": pkgVer("solid-js"),
    "vite-plugin-solid": pkgVer("vite-plugin-solid"),
    react: pkgVer("react"),
    "react-dom": pkgVer("react-dom"),
    "@vitejs/plugin-react": pkgVer("@vitejs/plugin-react"),
    typescript: pkgVer("typescript"),
  };
}

// Clock synchronization between Node's performance.timeOrigin + performance.now()
// and the page's performance.timeOrigin + performance.now() via minimum-RTT ping.
async function clockOffset(page) {
  let bestRtt = Infinity;
  let bestOffset = 0;
  for (let k = 0; k < 7; k++) {
    const t1 = performance.timeOrigin + performance.now();
    const pageNow = await page.evaluate(() => performance.timeOrigin + performance.now());
    const t2 = performance.timeOrigin + performance.now();
    const rtt = t2 - t1;
    if (rtt < bestRtt) {
      bestRtt = rtt;
      bestOffset = (t1 + t2) / 2 - pageNow;
    }
  }
  return { offset: bestOffset, rtt: bestRtt };
}

// Installs a pre-parse MutationObserver via addInitScript so both initial renders
// and full-page reloads record the exact microtask performance.now() when target text appears.
async function installPageObserver(page) {
  await page.addInitScript(() => {
    const raw = sessionStorage.getItem("__bls_watch");
    if (!raw) return;
    let want;
    try {
      want = JSON.parse(raw);
    } catch {
      return;
    }
    window.__blsWatchDone = new Promise((resolve) => {
      const check = () => {
        const el = document.getElementById(want.id);
        if (el && (want.suffix === "" || (el.textContent ?? "").endsWith(want.suffix))) {
          obs.disconnect();
          resolve(performance.timeOrigin + performance.now());
          return true;
        }
        return false;
      };
      const obs = new MutationObserver(() => { check(); });
      obs.observe(document, { childList: true, subtree: true, characterData: true });
      check();
    });
  });
}

// Arms an in-page MutationObserver before a file write for HMR (no reload) updates.
async function armHmrObserver(page, id, suffix) {
  await page.evaluate(
    ([id, suffix]) => {
      window.__hmrDone = new Promise((resolve) => {
        const check = () => {
          const el = document.getElementById(id);
          if (el && (el.textContent ?? "").endsWith(suffix)) {
            obs.disconnect();
            resolve(performance.timeOrigin + performance.now());
            return true;
          }
          return false;
        };
        const obs = new MutationObserver(() => { check(); });
        obs.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
        check();
      });
    },
    [id, suffix],
  );
}

async function waitForHttp(url, timeoutMs = 60000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
      if (res.ok || res.status < 500) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("Timed out waiting for " + url);
}

async function killChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGKILL");
  await new Promise((r) => {
    child.once("exit", r);
    setTimeout(r, 5000);
  });
}

// Opens a page and measures exact time from startEpoch (Node clock) until #t{last} appears in the DOM
// using a MutationObserver + performance.now() inside the page, corrected for clock offset.
async function openAndMeasureVisible(browser, url, targetId, startEpoch) {
  const page = await browser.newPage();
  await page.bringToFront();
  await page.addInitScript((id) => {
    window.__firstRenderDone = new Promise((resolve) => {
      const check = () => {
        if (document.getElementById(id)) {
          obs.disconnect();
          resolve(performance.timeOrigin + performance.now());
          return true;
        }
        return false;
      };
      const obs = new MutationObserver(() => { check(); });
      obs.observe(document, { childList: true, subtree: true });
      check();
    });
  }, targetId);
  await page.goto(url, { waitUntil: "commit", timeout: 120000 });
  const tSeenPage = await page.evaluate(() => window.__firstRenderDone);
  const { offset } = await clockOffset(page);
  const ms = tSeenPage + offset - startEpoch;
  return { page, ms };
}

// Reload dev wrapper for bls when using --reload mode (includes real OS file watching + HTTP + SSE reload).
function startBlsReloadServer(dir) {
  const clients = new Set();
  const mime = { ".js": "text/javascript; charset=utf-8", ".html": "text/html; charset=utf-8", ".wasm": "application/wasm", ".css": "text/css; charset=utf-8" };
  const reloadScript = '<script>new EventSource("/@bls/events").onmessage=(e)=>{if(e.data==="reload")location.reload();};</script>';

  let building = false;
  let queued = false;
  let lastBuild = { watchEpoch: 0, buildMs: 0 };
  const seenFiles = new Map();

  const runBuildAsync = () =>
    new Promise((resolve, reject) => {
      const a = performance.now();
      const ch = spawn(blsBin, ["build"], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
      let err = "";
      ch.stdout.on("data", (d) => { err += d; });
      ch.stderr.on("data", (d) => { err += d; });
      ch.on("close", (code) => {
        const ms = performance.now() - a;
        if (code === 0) resolve(ms);
        else reject(new Error("bls build failed:\n" + err.slice(-1000)));
      });
    });

  const triggerBuild = async (watchEpoch) => {
    if (building) {
      queued = true;
      return;
    }
    building = true;
    try {
      const buildMs = await runBuildAsync();
      lastBuild = { watchEpoch, buildMs };
      for (const res of clients) res.write("data: reload\n\n");
    } finally {
      building = false;
      if (queued) {
        queued = false;
        triggerBuild(performance.timeOrigin + performance.now());
      }
    }
  };

  const server = createServer((req, res) => {
    const pathname = new URL(req.url, "http://127.0.0.1").pathname;
    if (pathname === "/@bls/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write(": ok\n\n");
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }
    const rel = pathname === "/" ? "/app.html" : pathname;
    const full = join(dir, "out", rel);
    try {
      let body = readFileSync(full);
      if (rel === "/app.html") {
        body = Buffer.from(body.toString("utf8").replace("<script", reloadScript + "<script"));
      }
      res.writeHead(200, {
        "content-type": mime[extname(rel)] ?? "application/octet-stream",
        "cache-control": "no-cache",
      }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });

  let watcher = null;

  return {
    async start() {
      // Initial build + start listening + start file watcher
      await runBuildAsync();
      await new Promise((r) => server.listen(0, "127.0.0.1", r));
      watcher = watch(dir, { recursive: true }, (_event, filename) => {
        if (!filename) return;
        const norm = filename.replaceAll("\\", "/");
        if (norm.startsWith(".bls/") || norm.startsWith("out/") || !/\.blsx?$/.test(norm)) return;
        try {
          const st = statSync(join(dir, norm));
          const key = `${st.mtimeMs}:${st.size}`;
          if (seenFiles.get(norm) === key) return;
          seenFiles.set(norm, key);
        } catch {
          return;
        }
        triggerBuild(performance.timeOrigin + performance.now());
      });
      return "http://127.0.0.1:" + server.address().port + "/";
    },
    getLastBuild: () => lastBuild,
    async close() {
      watcher?.close();
      for (const res of clients) res.end();
      clients.clear();
      await new Promise((r) => server.close(r));
    },
  };
}

let nextPort = 5600;

async function startVite(dir, cold) {
  if (cold) {
    for (const d of ["node_modules", ".vite"]) rmSync(join(dir, d), { recursive: true, force: true });
  }
  const port = nextPort++;
  const url = `http://127.0.0.1:${port}/`;
  const startEpoch = performance.timeOrigin + performance.now();
  const child = spawn(
    process.execPath,
    [join(work, "node_modules/vite/bin/vite.js"), "--port", String(port), "--strictPort", "--host", "127.0.0.1"],
    { cwd: dir, stdio: "ignore" },
  );
  await waitForHttp(url);
  return { url, startEpoch, close: () => killChild(child) };
}

async function startBlsDev(dir, cold) {
  if (cold) {
    for (const d of [".bls", "out"]) rmSync(join(dir, d), { recursive: true, force: true });
  }
  const port = nextPort++;
  const url = `http://127.0.0.1:${port}/`;
  const startEpoch = performance.timeOrigin + performance.now();
  const child = spawn(blsBin, ["dev", "--port", String(port), "--host", "127.0.0.1"], { cwd: dir, stdio: "ignore" });
  await waitForHttp(url);
  return { url, startEpoch, close: () => killChild(child) };
}

async function startBlsReload(dir, cold) {
  if (cold) {
    for (const d of [".bls", "out"]) rmSync(join(dir, d), { recursive: true, force: true });
  }
  const startEpoch = performance.timeOrigin + performance.now();
  const srv = startBlsReloadServer(dir);
  const url = await srv.start();
  return { url, startEpoch, getLastBuild: srv.getLastBuild, close: () => srv.close() };
}

function measureBuilds(dir, n, editCounter) {
  const N = buildSamples ? Number(buildSamples) : n >= 1000 ? 5 : 7;
  const bin = join(work, "node_modules/.bin");
  const out = {};
  const editLeaf = (f) => {
    editCounter.v++;
    const i = n - 1;
    writeFileSync(join(dir, f, `C${i}${f === "bls" ? ".blsx" : ".tsx"}`), generators[f](i, n, editCounter.v));
  };

  if (only.has("bls")) {
    const cwd = join(dir, "bls");
    const cold = [], afterEdit = [], checkAfterEdit = [];
    for (let k = 0; k < N; k++) {
      rmSync(join(cwd, ".bls"), { recursive: true, force: true });
      rmSync(join(cwd, "out"), { recursive: true, force: true });
      cold.push(runSync(blsBin, ["build"], cwd).ms);
      editLeaf("bls");
      checkAfterEdit.push(runSync(blsBin, ["check"], cwd).ms);
      editLeaf("bls");
      afterEdit.push(runSync(blsBin, ["build"], cwd).ms);
    }
    const gzip = gzipSync(readFileSync(join(cwd, "out/app.js"))).length;
    out.bls = { cold: stats(cold), after_edit: stats(afterEdit), check_after_edit: stats(checkAfterEdit), gzip_bytes: gzip };
  }

  for (const f of ["solid", "react"]) {
    if (!only.has(f)) continue;
    const cwd = join(dir, f);
    const viteBuild = [], tsc = [];
    for (let k = 0; k < N; k++) {
      editLeaf(f);
      viteBuild.push(runSync(join(bin, "vite"), ["build"], cwd).ms);
      tsc.push(runSync(join(bin, "tsc"), ["-p", "."], cwd).ms);
    }
    const assets = readdirSync(join(cwd, "dist/assets")).filter((x) => x.endsWith(".js"));
    const gzip = assets.reduce((sum, x) => sum + gzipSync(readFileSync(join(cwd, "dist/assets", x))).length, 0);
    out[f] = { after_edit: stats(viteBuild), tsc: stats(tsc), gzip_bytes: gzip };
  }

  return out;
}

async function measureDevStart(browser, starter, dir, targetId) {
  const res = {};
  for (const cold of [true, false]) {
    const times = [];
    for (let k = 0; k < startSamples; k++) {
      const s = await starter(dir, cold);
      let page;
      try {
        const opened = await openAndMeasureVisible(browser, s.url, targetId, s.startEpoch);
        page = opened.page;
        times.push(opened.ms);
      } finally {
        await page?.close();
        await s.close();
      }
    }
    res[cold ? "cold" : "warm"] = stats(times);
  }
  return res;
}

async function measureSaveToVisibleHmr(browser, framework, starter, dir, n, editCounter) {
  const s = await starter(dir, false);
  let page;
  try {
    const opened = await openAndMeasureVisible(browser, s.url, "t" + (n - 1), s.startEpoch);
    page = opened.page;
    await page.waitForLoadState("networkidle", { timeout: 60000 });
    const { offset } = await clockOffset(page);
    const ext = framework === "bls" ? ".blsx" : ".tsx";
    const result = {};

    for (const [label, i] of [["leaf", n - 1], ["root", 0]]) {
      await page.evaluate(() => { window.__same = 1; });
      await page.click("#b0");
      await page.click("#b" + (n - 1));
      const beforeEdited = await page.evaluate((id) => document.getElementById("b" + id)?.textContent?.split(" ")[0], i);
      const beforeOther = await page.evaluate((id) => document.getElementById("b" + id)?.textContent?.split(" ")[0], i ? 0 : n - 1);

      const times = [];
      const totalRuns = samples + 1; // 1 warmup + N measured
      for (let k = 0; k < totalRuns; k++) {
        if (k > 0 && settleMs > 0) await new Promise((r) => setTimeout(r, settleMs));
        editCounter.v++;
        const v = editCounter.v;
        await armHmrObserver(page, "t" + i, " v" + v);
        const tWrite = performance.timeOrigin + performance.now();
        writeFileSync(join(dir, `C${i}${ext}`), generators[framework](i, n, v));
        const tSeenPage = await page.evaluate(() => window.__hmrDone);
        const ms = tSeenPage + offset - tWrite;
        if (k > 0) times.push(ms);
      }

      const pageKept = await page.evaluate(() => window.__same === 1);
      const editedCount = await page.evaluate((id) => document.getElementById("b" + id)?.textContent?.split(" ")[0], i);
      const otherCount = await page.evaluate((id) => document.getElementById("b" + id)?.textContent?.split(" ")[0], i ? 0 : n - 1);
      result[label] = {
        ...stats(times),
        page_kept: pageKept,
        edited_count: `${beforeEdited}->${editedCount}`,
        other_count: `${beforeOther}->${otherCount}`,
      };
    }
    return result;
  } finally {
    await page?.close();
    await s.close();
  }
}

async function measureSaveToVisibleReload(browser, dir, n, editCounter) {
  const s = await startBlsReload(dir, false);
  let page;
  try {
    page = await browser.newPage();
    await page.bringToFront();
    await installPageObserver(page);
    await page.goto(s.url, { waitUntil: "load", timeout: 120000 });
    await page.waitForSelector("#t" + (n - 1), { timeout: 120000 });
    // Let SSE EventSource connect before first edit
    await new Promise((r) => setTimeout(r, 150));

    const result = {};
    for (const [label, i] of [["leaf", n - 1], ["root", 0]]) {
      const total = [], watchMs = [], buildMs = [], reloadMs = [];
      const totalRuns = samples + 1; // 1 warmup + N measured
      for (let k = 0; k < totalRuns; k++) {
        if (k > 0 && settleMs > 0) await new Promise((r) => setTimeout(r, settleMs));
        editCounter.v++;
        const v = editCounter.v;
        await page.evaluate(
          ([id, suffix]) => sessionStorage.setItem("__bls_watch", JSON.stringify({ id, suffix })),
          ["t" + i, " v" + v],
        );
        const reloaded = page.waitForEvent("load", { timeout: 120000 });
        const tWrite = performance.timeOrigin + performance.now();
        writeFileSync(join(dir, `C${i}.blsx`), generators.bls(i, n, v));
        await reloaded;
        const tSeenPage = await page.evaluate(() => window.__blsWatchDone);
        const { offset } = await clockOffset(page);
        const tSeenNode = tSeenPage + offset;
        const lb = s.getLastBuild();
        if (k > 0) {
          const tot = tSeenNode - tWrite;
          const wMs = Math.max(0, lb.watchEpoch - tWrite);
          const bMs = lb.buildMs;
          const rMs = Math.max(0, tot - wMs - bMs);
          total.push(tot);
          watchMs.push(wMs);
          buildMs.push(bMs);
          reloadMs.push(rMs);
        }
      }
      result[label] = {
        ...stats(total),
        watch: stats(watchMs),
        build: stats(buildMs),
        reload: stats(reloadMs),
        page_kept: false,
      };
    }
    return result;
  } finally {
    await page?.close();
    await s.close();
  }
}

function fmt(st) {
  if (!st) return "-";
  return `${st.p50.toFixed(1)} ms (${st.min.toFixed(0)}-${st.max.toFixed(0)})`;
}

function printTable(report) {
  const v = report.versions;
  console.log("=== Versions ===");
  console.log(`  bls: ${v.bls} (mode: ${report.bls_mode})`);
  console.log(`  node: ${v.node} | bun: ${v.bun} | chrome: ${v.chrome}`);
  console.log(`  host: ${v.os} (${v.cpu})`);
  if (v.vite) {
    console.log(`  vite: ${v.vite} (fsevents: ${v.fsevents}) | typescript: ${v.typescript}`);
    console.log(`  solid-js: ${v["solid-js"]} (vite-plugin-solid: ${v["vite-plugin-solid"]})`);
    console.log(`  react: ${v.react} (@vitejs/plugin-react: ${v["@vitejs/plugin-react"]})`);
  }
  console.log(`  work dir: ${report.work}`);
  console.log("");

  for (const [size, data] of Object.entries(report.sizes)) {
    console.log(`=== ${size} components ===`);
    console.log("  Build after edit:");
    if (data.build.bls) {
      console.log(`    bls build (after edit)         ${fmt(data.build.bls.after_edit)}  [cold: ${fmt(data.build.bls.cold)}, check: ${fmt(data.build.bls.check_after_edit)}, gzip: ${data.build.bls.gzip_bytes} B]`);
    }
    if (data.build.solid) {
      console.log(`    solid vite build               ${fmt(data.build.solid.after_edit)}  [tsc: ${fmt(data.build.solid.tsc)}, gzip: ${data.build.solid.gzip_bytes} B]`);
    }
    if (data.build.react) {
      console.log(`    react vite build               ${fmt(data.build.react.after_edit)}  [tsc: ${fmt(data.build.react.tsc)}, gzip: ${data.build.react.gzip_bytes} B]`);
    }
    console.log("  Dev start -> page:");
    for (const f of ["bls", "solid", "react"]) {
      if (!data.dev_start[f]) continue;
      const tag = f === "bls" ? `bls (${report.bls_mode})` : `${f} (vite)`;
      console.log(`    ${tag.padEnd(28)} cold: ${fmt(data.dev_start[f].cold).padEnd(22)} warm: ${fmt(data.dev_start[f].warm)}`);
    }
    console.log("  Save -> visible (MutationObserver + performance.now, clock-corrected):");
    for (const f of ["bls", "solid", "react"]) {
      if (!data.save_to_visible[f]) continue;
      const tag = f === "bls" ? `bls (${report.bls_mode})` : `${f} (vite)`;
      for (const target of ["leaf", "root"]) {
        const m = data.save_to_visible[f][target];
        const extra =
          m.watch
            ? ` [watch ${m.watch.p50.toFixed(1)}, build ${m.build.p50.toFixed(1)}, reload ${m.reload.p50.toFixed(1)}]`
            : ` [kept: ${m.page_kept}, edited: ${m.edited_count}, other: ${m.other_count}]`;
        console.log(`    ${(tag + " " + target).padEnd(28)} ${fmt(m).padEnd(22)}${extra}`);
      }
    }
    console.log("");
  }
}

ensureCompetitorPackages();
const blsMode = forceReload || !hasBlsDev() ? "reload" : "dev";
const pw = loadPlaywright();
const browser = await pw.chromium.launch({
  channel: "chrome",
  args: [
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
  ],
});
const editCounter = { v: 100 };

try {
  const versions = collectVersions(browser);
  const report = {
    bls_mode: blsMode,
    work,
    samples,
    start_samples: startSamples,
    settle_ms: settleMs,
    versions,
    sizes: {},
  };

  for (const n of sizes) {
    if (!jsonOut) console.error(`[bench/dev] running ${n} components...`);
    const dir = join(work, "a" + n);
    makeProjects(dir, n);
    const targetId = "t" + (n - 1);

    const build = measureBuilds(dir, n, editCounter);
    const dev_start = {};
    const save_to_visible = {};

    if (only.has("bls")) {
      const blsStarter = blsMode === "dev" ? startBlsDev : startBlsReload;
      dev_start.bls = await measureDevStart(browser, blsStarter, join(dir, "bls"), targetId);
      save_to_visible.bls =
        blsMode === "dev"
          ? await measureSaveToVisibleHmr(browser, "bls", startBlsDev, join(dir, "bls"), n, editCounter)
          : await measureSaveToVisibleReload(browser, join(dir, "bls"), n, editCounter);
    }

    for (const f of ["solid", "react"]) {
      if (!only.has(f)) continue;
      dev_start[f] = await measureDevStart(browser, startVite, join(dir, f), targetId);
      save_to_visible[f] = await measureSaveToVisibleHmr(browser, f, startVite, join(dir, f), n, editCounter);
    }

    report.sizes[String(n)] = { build, dev_start, save_to_visible };
  }

  if (jsonOut) console.log(JSON.stringify(report, null, 2));
  else printTable(report);
} finally {
  await browser.close();
}
