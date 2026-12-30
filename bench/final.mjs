// The finished system: how fast WebAssembly is on Node and Bun, and how much examples/web-app sends to a browser.
// usage: node bench/final.mjs [--bs PATH] [--samples N] [--min-mean N] [--min-kernel N] [--max-app-bytes N]
// Prints JSON, then a line for each threshold. Exits 1 when one fails.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const here = dirname(fileURLToPath(import.meta.url));
const option = (name, fallback) => { const i = process.argv.indexOf("--" + name); return i < 0 ? fallback : process.argv[i + 1]; };
const bs = resolve(option("bs", join(here, "../out/bs"))), samples = Number(option("samples", 30));
// Fixed before the first measurement. Do not change them to make a result pass.
const minMean = Number(option("min-mean", 1.2)), minKernel = Number(option("min-kernel", 0.9)), maxApp = Number(option("max-app-bytes", 15000));
const work = mkdtempSync(join(tmpdir(), "bs-final-"));
const run = (cmd, args, cwd) => {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 1 << 26 });
  if (r.status !== 0) throw new Error(cmd + " " + args.join(" ") + "\n" + r.stdout + r.stderr + (r.error ?? ""));
  return r.stdout;
};
const verdicts = [];
try {
  const kernels = readFileSync(join(here, "kernels.bs"), "utf8");
  for (const [name, mark] of [["js", ""], ["gc", "@wasm"], ["linear", '@wasm(mode = "linear")']]) writeFileSync(join(work, name + ".bs"), kernels.replaceAll(/^@kernel$/gm, mark));
  cpSync(join(here, "loops.bs"), join(work, "loops.bs"));
  for (const name of ["js", "gc", "linear", "loops"]) {
    const from = join(work, name);
    run(bs, ["build", name + ".bs", "--target", "server", "--out", from], work);
    // One directory for all, as they share the runtime.
    cpSync(join(from, "modules"), join(work, "all/modules"), { recursive: true });
    cpSync(join(from, "runtime"), join(work, "all/runtime"), { recursive: true });
  }
  const speed = ["node", "bun"].map((tool) => JSON.parse(run(tool, [join(here, "time.mjs"), join(work, "all/modules"), samples])));
  for (const { engine, kernels: all } of speed) {
    const gains = Object.entries(all).map(([name, t]) => [name, t.js / t.linear]);
    const mean = Math.exp(gains.reduce((sum, [, x]) => sum + Math.log(x), 0) / gains.length), [slowest, least] = gains.reduce((a, b) => (b[1] < a[1] ? b : a));
    verdicts.push([engine + ": linear WebAssembly over JavaScript, geometric mean", mean.toFixed(2), "at least " + minMean, mean >= minMean]);
    verdicts.push([engine + ": the slowest kernel, " + slowest, least.toFixed(2), "at least " + minKernel, least >= minKernel]);
  }
  const app = join(work, "app");
  mkdirSync(app);
  cpSync(join(here, "../examples/web-app"), app, { recursive: true, filter: (path) => !/[/\\](out|\.bs)$/.test(path) });
  run(bs, ["build"], app);
  const sizes = Object.fromEntries(["app.js", "app.wasm", "app.gc.wasm"].map((file) => [file, gzipSync(readFileSync(join(app, "out", file)), { level: 9 }).length]));
  verdicts.push(["examples/web-app, app.js after gzip", sizes["app.js"], "below " + maxApp, sizes["app.js"] < maxApp]);
  console.log(JSON.stringify({ speed, sizes }, null, 1));
} finally { rmSync(work, { recursive: true, force: true }); }
for (const [name, got, limit, ok] of verdicts) console.error((ok ? "ok   " : "FAIL ") + name + ": " + got + " (" + limit + ")");
if (verdicts.some((v) => !v[3])) process.exitCode = 1;
