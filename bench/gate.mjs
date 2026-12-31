// Milestone 1 gate: the same table in BloodScript, React, and Solid, in local Chrome, plus an edit in 500 modules.
// usage: node bench/gate.mjs [--bls PATH] [--samples N] [--max-solid-ratio N] [--max-check-ms N]. Prints JSON.
// Work goes to ~/.cache/bloodscript/gate. Exits 1 when a threshold fails.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import babel from "@babel/core";
import solidPreset from "babel-preset-solid";
import { chromium } from "playwright-core";

const here = dirname(fileURLToPath(import.meta.url));
const option = (name, fallback) => { const i = process.argv.indexOf("--" + name); return i < 0 ? fallback : process.argv[i + 1]; };
const bls = resolve(option("bls", join(here, "../out/bls")));
const samples = Number(option("samples", 40)), warmup = 10;
// Fixed before the first measurement. Do not change them to make a result pass.
const maxSolid = Number(option("max-solid-ratio", 1.25)), maxCheck = Number(option("max-check-ms", 200));
const work = join(homedir(), ".cache/bloodscript/gate");

const run = (cmd, args, cwd) => {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 1 << 26 });
  if (r.status !== 0) throw new Error(cmd + " " + args.join(" ") + "\n" + r.stdout + r.stderr + (r.error ?? ""));
  return r.stdout;
};
const p = (xs, q) => [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) * q)];
const stats = (xs) => ({ p50: p(xs, 0.5), p95: p(xs, 0.95), samples: xs });

function buildApps() {
  rmSync(work, { recursive: true, force: true });
  for (const name of ["bls", "react", "solid"]) mkdirSync(join(work, name), { recursive: true });
  cpSync(join(here, "app.blsx"), join(work, "bls/app.blsx"));
  run(bls, ["build", "--out", "out"], join(work, "bls"));
  cpSync(join(work, "bls/out/app.js"), join(work, "bls/app.js"));
  const solid = babel.transformFileSync(join(here, "solid.jsx"), { presets: [[solidPreset, { generate: "dom" }]], babelrc: false, configFile: false }).code;
  const entry = join(here, ".solid.gen.js");
  writeFileSync(entry, solid);
  try {
    const flags = ["--minify", "--target=browser", "--production"];
    run("bun", ["build", join(here, "react.jsx"), "--outfile=" + join(work, "react/app.js"), ...flags], here);
    run("bun", ["build", entry, "--outfile=" + join(work, "solid/app.js"), "--conditions=browser", ...flags], here);
  } finally { rmSync(entry); }
}

const types = { ".js": "text/javascript", ".html": "text/html" };
const isolated = { "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp" };
const server = createServer((req, res) => {
  const path = new URL(req.url, "http://x").pathname;
  try {
    const body = path.endsWith("/") ? '<!doctype html><meta charset="utf-8"><div id="app"></div><script type="module" src="./app.js"></script>' : readFileSync(join(work, path));
    res.writeHead(200, { ...isolated, "content-type": types[path.endsWith("/") ? ".html" : extname(path)] ?? "text/plain" }).end(body);
  } catch { res.writeHead(404).end(); }
});

// One sample of every operation. Script time only; "layout" adds the browser's layout.
function sample(n) {
  const q = (s) => document.querySelector(s);
  const time = (f) => {
    const a = performance.now();
    f();
    const b = performance.now();
    document.body.offsetHeight;
    return [b - a, performance.now() - a];
  };
  const type = (v) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(q("#filter"), v);
    q("#filter").dispatchEvent(new Event("input", { bubbles: true }));
  };
  const expect = (rows) => { if (document.querySelectorAll("tr").length !== rows || q("p").textContent !== rows + " rows") throw new Error("expected " + rows + " rows, found " + q("p").textContent); };
  const out = {};
  q("#clear").click();
  expect(0);
  document.body.offsetHeight;
  out.render = time(() => q("#create").click());
  expect(10000);
  const cells = document.querySelectorAll(".count"), picked = [];
  for (let i = 0; i < 100; i++) picked.push(cells[(i * 97 + n) % 10000]);
  const before = picked.map((c) => Number(c.textContent));
  const cell = time(() => { for (const c of picked) c.click(); });
  if (picked.some((c, i) => Number(c.textContent) !== before[i] + 1)) throw new Error("a cell did not change");
  out.cell = cell.map((x) => x / 100);
  out.filter = time(() => type("pony"));
  expect(909);
  out.unfilter = time(() => type(""));
  expect(10000);
  out.replace = time(() => q("#replace").click());
  if (!document.querySelectorAll("tr")[5000].textContent.includes("!")) throw new Error("the row was not replaced");
  return out;
}

async function measureApps() {
  await new Promise((done) => server.listen(0, done));
  const browser = await chromium.launch({ channel: "chrome", args: ["--js-flags=--expose-gc"] });
  const names = ["bls", "react", "solid"], raw = {};
  try {
    const pages = {};
    for (const name of names) {
      const page = (pages[name] = await browser.newPage());
      page.on("pageerror", (e) => { console.error(name + ": " + e); process.exitCode = 1; });
      await page.goto("http://localhost:" + server.address().port + "/" + name + "/");
      await page.waitForFunction(() => document.querySelectorAll("tr").length === 10000);
      raw[name] = {};
    }
    for (let i = 0; i < warmup + samples; i++) {
      for (let k = 0; k < 3; k++) {
        const name = names[(i + k) % 3], page = pages[name];
        await page.bringToFront();
        await page.evaluate(() => gc());
        const one = await page.evaluate(sample, i);
        if (i >= warmup) for (const [op, [script, layout]] of Object.entries(one)) {
          (raw[name][op] ??= { script: [], layout: [] }).script.push(script);
          raw[name][op].layout.push(layout);
        }
      }
    }
    // Server rendering and taking the page over.
    const out = join(work, "bls/out");
    const { render } = await import(pathToFileURL(join(out, "app.server.js")));
    writeFileSync(join(out, "ssr.html"), "<!doctype html>" + render().replace(/<script type="module".*/, ""));
    cpSync(join(here, "hydrate.js"), join(out, "hydrate.js"));
    const page = await browser.newPage();
    await page.goto("http://localhost:" + server.address().port + "/bls/out/ssr.html");
    const hydration = await page.evaluate(async () => (await import("/bls/out/hydrate.js")).default());
    const version = browser.version(), apps = {};
    for (const name of names) {
      apps[name] = { gzip: gzipSync(readFileSync(join(work, name, "app.js")), { level: 9 }).length };
      for (const [op, t] of Object.entries(raw[name])) apps[name][op] = { ...stats(t.script), layout_p50: p(t.layout, 0.5) };
    }
    return { chrome: version, apps, hydration };
  } finally {
    await browser.close();
    server.close();
  }
}

function measureCheck() {
  const dir = join(work, "modules");
  mkdirSync(dir);
  const body = (i, extra) => {
    const uses = [i * 2 + 1, i * 2 + 2].filter((k) => k < 499);
    return uses.map((k) => 'import { total' + k + " } from \"./m" + k + '.bls"\n').join("") + "export struct Item" + i + " { id: i32, name: str }\n" +
      "export fn total" + i + "(n: i32) -> i32 { n + " + extra + uses.map((k) => " + total" + k + "(n)").join("") + " }\n" +
      "export fn names" + i + "(xs: List<Item" + i + ">) -> List<str> { xs.filter(fn(x: Item" + i + ') -> bool { x.id > 0 }).map(fn(x: Item' + i + ') -> str { "${x.id}: ${x.name}" }) }\n' +
      "fn label" + i + "(x: Option<i32>) -> str { match x { Some(v) => \"${v}\", None => \"none\" } }\n";
  };
  for (let i = 0; i < 499; i++) writeFileSync(join(dir, "m" + i + ".bls"), body(i, 0));
  writeFileSync(join(dir, "main.bls"), 'import { total0 } from "./m0.bls"\nexport fn main() { print("' + "$" + '{total0(1)}") }\n');
  const check = () => {
    const a = performance.now();
    const r = JSON.parse(run(bls, ["check", "--format", "json"], dir));
    return [performance.now() - a, r];
  };
  const [cold, all] = check();
  const times = [];
  for (let i = 0; i < 30; i++) {
    const m = (i * 37) % 499;
    writeFileSync(join(dir, "m" + m + ".bls"), body(m, 1000 + i));
    const [ms, r] = check();
    if (r.diagnostics.length || r.checked.length !== 1) throw new Error("expected one definition to be checked again, got " + JSON.stringify(r.checked));
    times.push(ms);
  }
  return { definitions: all.checked.length, cold_ms: cold, edit_ms: stats(times) };
}

buildApps();
const check = measureCheck();
const result = await measureApps();
const { bls: B, react: R, solid: S } = result.apps;
const verdicts = [
  ["single cell below React", B.cell.p50, R.cell.p50, B.cell.p50 < R.cell.p50],
  ...["cell", "render", "filter", "unfilter"].map((op) => [op + " at most " + maxSolid + "x Solid", B[op].p50, S[op].p50 * maxSolid, B[op].p50 <= S[op].p50 * maxSolid]),
  ["bundle smaller than React", B.gzip, R.gzip, B.gzip < R.gzip],
  ["edit check below " + maxCheck + " ms", check.edit_ms.p50, maxCheck, check.edit_ms.p50 < maxCheck],
  ["hydration changes nothing", result.hydration.join(", "), "", result.hydration.slice(0, 4).join() === "rows 10000,mutations 0,same true,errors 0"],
].map(([name, got, limit, ok]) => ({ name, got, limit, ok }));
console.log(JSON.stringify({ verdicts, check, ...result }, null, 1));
for (const v of verdicts) console.error((v.ok ? "ok   " : "FAIL ") + v.name + ": " + v.got + (v.limit === "" ? "" : " (limit " + v.limit + ")"));
if (verdicts.some((v) => !v.ok)) process.exitCode = 1;
