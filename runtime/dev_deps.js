// Bare npm dependency pre-bundling for `bls dev`.
// Resolves bare specifiers with Bun's browser conditions and bundles them together
// (`splitting: true`) into `<outDir>/_deps/<hash>/` so shared packages (e.g. `three`
// and `three/addons/*`) share a single module instance under strict CSP (`script-src 'self'`).
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const CACHE_VERSION = 1;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

export const DEP_MANIFEST_FILES = new Set([
  "package.json",
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
]);

function stripQueryHash(spec) {
  let s = spec;
  const h = s.indexOf("#");
  if (h >= 0) s = s.slice(0, h);
  const q = s.indexOf("?");
  if (q >= 0) s = s.slice(0, q);
  return s;
}

export function isBareSpecifier(spec) {
  if (!spec || typeof spec !== "string") return false;
  const base = stripQueryHash(spec);
  if (!base) return false;
  if (base.startsWith("./") || base.startsWith("../") || base.startsWith("/") || base.startsWith("#")) {
    return false;
  }
  if (SCHEME_RE.test(base)) return false;
  return true;
}

function normSlashes(p) {
  return p.replace(/\\/g, "/");
}

async function safeRealpath(p) {
  try {
    return await realpath(p);
  } catch {
    return resolve(p);
  }
}

async function fileStatTuple(p) {
  try {
    const st = await stat(p);
    if (!st.isFile()) return null;
    return [st.size, Math.trunc(st.mtimeMs)];
  } catch {
    return null;
  }
}

async function readRootManifestFingerprints(rootDir) {
  const out = [];
  for (const name of [...DEP_MANIFEST_FILES].sort()) {
    const full = join(rootDir, name);
    try {
      const buf = await readFile(full);
      const hash = createHash("sha256").update(buf).digest("hex").slice(0, 16);
      out.push([name, hash]);
    } catch {
      out.push([name, "-"]);
    }
  }
  return out;
}

function formatBuildLogs(logs, fallbackMsg) {
  if (!Array.isArray(logs) || logs.length === 0) return fallbackMsg;
  const parts = [];
  for (const l of logs) {
    if (!l) continue;
    const text = l.message || String(l);
    if (text) parts.push(text);
  }
  return parts.length > 0 ? parts.join("\n") : fallbackMsg;
}

function findProbeImports(metafile, probeReal, baseDir) {
  const inputs = metafile?.inputs;
  if (!inputs || typeof inputs !== "object") return null;
  for (const [k, info] of Object.entries(inputs)) {
    const full = resolve(baseDir, k);
    if (full === probeReal || normSlashes(k).endsWith("/_probe.js") || k === "_probe.js") {
      if (Array.isArray(info?.imports)) return info.imports;
    }
  }
  return null;
}

async function runBunCli(bunCmd, args, cwd) {
  try {
    const res = await execFileAsync(bunCmd, args, {
      cwd,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    return { ok: true, stdout: res.stdout || "", stderr: res.stderr || "" };
  } catch (err) {
    const stderr = err?.stderr ? String(err.stderr) : "";
    const stdout = err?.stdout ? String(err.stdout) : "";
    const msg = (stderr || stdout || err?.message || "bun build failed").trim();
    return { ok: false, error: msg };
  }
}

export function createDepBundler(options) {
  const rootDir = resolve(options.rootDir);
  const outDir = resolve(options.outDir);
  const depsDir = join(outDir, "_deps");
  const bunCmd = options.bunCmd || "bun";

  let bunRevisionPromise = null;
  let seq = 0;
  let lastKey = "";
  let lastHash = "";
  let lastMap = new Map();
  let lastManifestInputs = [];
  let lastSpecs = [];
  let lastError = null;
  let realRootPromise = null;

  const getRealRoot = () => (realRootPromise ??= safeRealpath(rootDir));

  async function getBunRevision() {
    if (typeof globalThis.Bun?.revision === "string" && globalThis.Bun.revision) {
      return globalThis.Bun.revision;
    }
    if (!bunRevisionPromise) {
      bunRevisionPromise = runBunCli(bunCmd, ["--revision"], rootDir).then((r) =>
        r.ok ? r.stdout.trim() || "unknown" : "unknown",
      );
    }
    return bunRevisionPromise;
  }

  async function inputsUnchanged(recordedInputs) {
    if (!Array.isArray(recordedInputs) || recordedInputs.length === 0) return false;
    for (const [absPath, size, mtimeMs] of recordedInputs) {
      const cur = await fileStatTuple(absPath);
      if (!cur || cur[0] !== size || cur[1] !== mtimeMs) return false;
    }
    return true;
  }

  async function tryLoadDiskCache(depHash, expectedSpecs) {
    const dir = join(depsDir, depHash);
    let raw;
    try {
      raw = await readFile(join(dir, "manifest.json"), "utf8");
    } catch {
      return null;
    }
    let manifest;
    try {
      manifest = JSON.parse(raw);
    } catch {
      return null;
    }
    if (manifest?.version !== CACHE_VERSION || manifest?.hash !== depHash || !manifest?.bundleHash) return null;
    if (!Array.isArray(manifest.specs) || manifest.specs.length !== expectedSpecs.length) return null;
    for (let i = 0; i < expectedSpecs.length; i++) {
      if (manifest.specs[i] !== expectedSpecs[i]) return null;
    }
    if (!Array.isArray(manifest.files) || manifest.files.length === 0) return null;
    for (const f of manifest.files) {
      if (!(await fileStatTuple(join(dir, f)))) return null;
    }
    if (!(await inputsUnchanged(manifest.inputs))) return null;
    const map = new Map();
    if (manifest.map && typeof manifest.map === "object") {
      for (const [spec, url] of Object.entries(manifest.map)) {
        map.set(spec, url);
      }
    }
    if (map.size !== expectedSpecs.length) return null;
    return { map, inputs: manifest.inputs, bundleHash: manifest.bundleHash };
  }

  async function resolveSpecsInProcess(specs, probeDir) {
    const probePath = join(probeDir, "_probe.js");
    const probeCode = specs.map((s) => `import ${JSON.stringify(s)};`).join("\n") + "\n";
    await writeFile(probePath, probeCode, "utf8");
    const probeReal = await safeRealpath(probePath);
    let res;
    try {
      res = await globalThis.Bun.build({
        entrypoints: [probeReal],
        target: "browser",
        format: "esm",
        metafile: true,
        write: false,
        plugins: [
          {
            name: "bls-dev-dep-probe",
            setup(build) {
              build.onLoad({ filter: /.*/ }, (args) => {
                if (args.path === probeReal) return undefined;
                return { contents: "", loader: "js" };
              });
            },
          },
        ],
      });
    } catch (e) {
      return { ok: false, error: formatBuildLogs(e?.errors, e?.message || String(e)) };
    }
    if (!res.success) {
      return { ok: false, error: formatBuildLogs(res.logs, "failed to resolve npm dependencies") };
    }
    const imports = findProbeImports(res.metafile, probeReal, process.cwd());
    if (!imports) {
      return { ok: false, error: "failed to read dependency resolution metadata" };
    }
    const resolvedBySpec = new Map();
    for (const imp of imports) {
      if (!imp?.original || !imp?.path || imp.external) continue;
      const abs = await safeRealpath(resolve(process.cwd(), imp.path));
      resolvedBySpec.set(imp.original, abs);
    }
    for (const s of specs) {
      if (!resolvedBySpec.has(s)) {
        return { ok: false, error: `Could not resolve npm package "${s}" for browser` };
      }
    }
    return { ok: true, resolvedBySpec };
  }

  async function resolveSpecsCli(specs, probeDir) {
    const realRoot = await getRealRoot();
    const probePath = join(probeDir, "_probe.js");
    const probeOut = join(probeDir, "probe_out");
    const probeMeta = join(probeDir, "probe.meta.json");
    const probeCode = specs.map((s) => `import ${JSON.stringify(s)};`).join("\n") + "\n";
    await writeFile(probePath, probeCode, "utf8");
    const probeReal = await safeRealpath(probePath);

    const run = await runBunCli(
      bunCmd,
      ["build", probeReal, "--target=browser", "--format=esm", `--outdir=${probeOut}`, `--metafile=${probeMeta}`],
      realRoot,
    );
    if (!run.ok) return { ok: false, error: run.error };
    let meta;
    try {
      meta = JSON.parse(await readFile(probeMeta, "utf8"));
    } catch (e) {
      return { ok: false, error: `failed to read probe metafile: ${e?.message || e}` };
    }
    const imports = findProbeImports(meta, probeReal, realRoot);
    if (!imports) {
      return { ok: false, error: "failed to read dependency resolution metadata" };
    }
    const resolvedBySpec = new Map();
    for (const imp of imports) {
      if (!imp?.original || !imp?.path || imp.external) continue;
      const abs = await safeRealpath(resolve(realRoot, imp.path));
      resolvedBySpec.set(imp.original, abs);
    }
    for (const s of specs) {
      if (!resolvedBySpec.has(s)) {
        return { ok: false, error: `Could not resolve npm package "${s}" for browser` };
      }
    }
    return { ok: true, resolvedBySpec };
  }

  async function bundleEntriesInProcess(uniqueEntries, stageDir) {
    let res;
    try {
      res = await globalThis.Bun.build({
        entrypoints: uniqueEntries,
        outdir: stageDir,
        target: "browser",
        format: "esm",
        splitting: true,
        sourcemap: "none",
        metafile: true,
        define: {
          "process.env.NODE_ENV": '"development"',
          "globalThis.__BLS_BROWSER__": "true",
        },
        naming: {
          entry: "dep-[hash].[ext]",
          chunk: "chunk-[hash].[ext]",
          asset: "asset-[hash].[ext]",
        },
      });
    } catch (e) {
      return { ok: false, error: formatBuildLogs(e?.errors, e?.message || String(e)) };
    }
    if (!res.success) {
      return { ok: false, error: formatBuildLogs(res.logs, "failed to bundle npm dependencies") };
    }
    return { ok: true, metafile: res.metafile, baseDir: process.cwd() };
  }

  async function bundleEntriesCli(uniqueEntries, stageDir, metaPath) {
    const realRoot = await getRealRoot();
    const args = [
      "build",
      ...uniqueEntries,
      `--outdir=${stageDir}`,
      "--target=browser",
      "--format=esm",
      "--splitting",
      "--entry-naming=dep-[hash].[ext]",
      "--chunk-naming=chunk-[hash].[ext]",
      "--asset-naming=asset-[hash].[ext]",
      `--metafile=${metaPath}`,
      "--define",
      'process.env.NODE_ENV="development"',
      "--define",
      "globalThis.__BLS_BROWSER__=true",
    ];
    const run = await runBunCli(bunCmd, args, realRoot);
    if (!run.ok) return { ok: false, error: run.error };
    let metafile;
    try {
      metafile = JSON.parse(await readFile(metaPath, "utf8"));
    } catch (e) {
      return { ok: false, error: `failed to read bundle metafile: ${e?.message || e}` };
    }
    return { ok: true, metafile, baseDir: realRoot };
  }

  async function cleanupOldHashDirs(keepHash) {
    try {
      const entries = await readdir(depsDir, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        if (e.name === keepHash) continue;
        if (e.name.startsWith(".tmp-") || /^[0-9a-f]{16}$/.test(e.name)) {
          await rm(join(depsDir, e.name), { recursive: true, force: true }).catch(() => {});
        }
      }
    } catch {}
  }

  async function sync(bareSpecifiers, forceRecheck = false) {
    const specs = [...new Set(bareSpecifiers || [])].filter(isBareSpecifier).sort();
    lastSpecs = specs;

    if (specs.length === 0) {
      const changed = lastHash !== "" || lastMap.size > 0 || lastError !== null;
      lastKey = "";
      lastHash = "";
      lastMap = new Map();
      lastManifestInputs = [];
      lastError = null;
      return { ok: true, changed, hash: "", map: lastMap };
    }

    const realRoot = await getRealRoot();
    const bunRev = await getBunRevision();
    const rootManifests = await readRootManifestFingerprints(realRoot);
    const fastKey = JSON.stringify([CACHE_VERSION, bunRev, specs, rootManifests]);

    if (
      !forceRecheck &&
      fastKey === lastKey &&
      lastHash !== "" &&
      lastMap.size === specs.length &&
      lastError === null
    ) {
      return { ok: true, changed: false, hash: lastHash, map: lastMap };
    }

    if (
      forceRecheck &&
      fastKey === lastKey &&
      lastHash !== "" &&
      lastMap.size === specs.length &&
      lastError === null &&
      (await inputsUnchanged(lastManifestInputs))
    ) {
      return { ok: true, changed: false, hash: lastHash, map: lastMap };
    }

    await mkdir(depsDir, { recursive: true });
    const tmpId = `.tmp-${process.pid}-${++seq}`;
    const workDir = join(depsDir, tmpId);
    const probeDir = join(workDir, "probe");
    const stageDir = join(workDir, "bundle");
    await mkdir(probeDir, { recursive: true });

    try {
      // Bun's in-process `Bun.build` caches negative `node_modules` lookups across calls in the same process,
      // so after a missing-package error or manifest change (e.g. `bun add three`), use a fresh CLI subprocess
      // to guarantee up-to-date directory resolution.
      let useInProcess = typeof globalThis.Bun?.build === "function" && !forceRecheck && lastError === null;
      let probed = useInProcess
        ? await resolveSpecsInProcess(specs, probeDir)
        : await resolveSpecsCli(specs, probeDir);
      if (!probed.ok && useInProcess) {
        useInProcess = false;
        probed = await resolveSpecsCli(specs, probeDir);
      }
      if (!probed.ok) {
        lastError = probed.error;
        return {
          ok: false,
          changed: false,
          hash: lastHash,
          map: lastMap,
          error: {
            file: "",
            line: 0,
            column: 0,
            code: "E_DEV_DEP",
            message: probed.error,
            frame: "",
          },
        };
      }

      const resolvedBySpec = probed.resolvedBySpec;
      const entryPairs = [];
      for (const s of specs) {
        const abs = resolvedBySpec.get(s);
        const st = await fileStatTuple(abs);
        entryPairs.push([s, abs, st]);
      }
      const depHash = createHash("sha256")
        .update(JSON.stringify([CACHE_VERSION, bunRev, rootManifests, entryPairs]))
        .digest("hex")
        .slice(0, 16);

      const diskHit = await tryLoadDiskCache(depHash, specs);
      if (diskHit) {
        const changed = diskHit.bundleHash !== lastHash || lastError !== null;
        lastKey = fastKey;
        lastHash = diskHit.bundleHash;
        lastMap = diskHit.map;
        lastManifestInputs = diskHit.inputs;
        lastError = null;
        return { ok: true, changed, hash: diskHit.bundleHash, map: lastMap };
      }

      const uniqueEntries = [...new Set(resolvedBySpec.values())].sort();
      await mkdir(stageDir, { recursive: true });
      const metaPath = join(workDir, "bundle.meta.json");
      const bundled = useInProcess
        ? await bundleEntriesInProcess(uniqueEntries, stageDir)
        : await bundleEntriesCli(uniqueEntries, stageDir, metaPath);

      if (!bundled.ok) {
        lastError = bundled.error;
        return {
          ok: false,
          changed: false,
          hash: lastHash,
          map: lastMap,
          error: {
            file: "",
            line: 0,
            column: 0,
            code: "E_DEV_DEP",
            message: bundled.error,
            frame: "",
          },
        };
      }

      const outputs = bundled.metafile?.outputs || {};
      const entryToOutRel = new Map();
      const files = [];
      for (const [outKey, info] of Object.entries(outputs)) {
        const rel = normSlashes(outKey).replace(/^\.\//, "");
        if (!rel || rel.includes("..")) continue;
        files.push(rel);
        if (info?.entryPoint) {
          const epAbs = await safeRealpath(resolve(bundled.baseDir, info.entryPoint));
          entryToOutRel.set(epAbs, rel);
        }
      }
      files.sort();

      const recordedInputs = [];
      const seenInput = new Set();
      for (const inKey of Object.keys(bundled.metafile?.inputs || {})) {
        const abs = await safeRealpath(resolve(bundled.baseDir, inKey));
        if (seenInput.has(abs)) continue;
        seenInput.add(abs);
        const st = await fileStatTuple(abs);
        if (st) recordedInputs.push([abs, st[0], st[1]]);
      }
      recordedInputs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

      const bundleHash = createHash("sha256")
        .update(JSON.stringify([depHash, files, recordedInputs]))
        .digest("hex")
        .slice(0, 16);

      const nextMap = new Map();
      for (const s of specs) {
        const abs = resolvedBySpec.get(s);
        const outRel = entryToOutRel.get(abs);
        if (!outRel) {
          const msg = `Bundler did not emit an output entry for npm package "${s}"`;
          lastError = msg;
          return {
            ok: false,
            changed: false,
            hash: lastHash,
            map: lastMap,
            error: { file: "", line: 0, column: 0, code: "E_DEV_DEP", message: msg, frame: "" },
          };
        }
        nextMap.set(s, `/@bls/deps/${depHash}/${outRel}?b=${bundleHash}`);
      }

      const mapObj = {};
      for (const [k, v] of nextMap) mapObj[k] = v;
      await writeFile(
        join(stageDir, "manifest.json"),
        JSON.stringify({ version: CACHE_VERSION, hash: depHash, bundleHash, specs, files, map: mapObj, inputs: recordedInputs }),
        "utf8",
      );

      const finalDir = join(depsDir, depHash);
      await rm(finalDir, { recursive: true, force: true }).catch(() => {});
      await rename(stageDir, finalDir);
      await cleanupOldHashDirs(depHash);

      const changed = bundleHash !== lastHash || lastError !== null;
      lastKey = fastKey;
      lastHash = bundleHash;
      lastMap = nextMap;
      lastManifestInputs = recordedInputs;
      lastError = null;
      return { ok: true, changed, hash: bundleHash, map: lastMap };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  return {
    depsDir,
    get hash() { return lastHash; },
    get map() { return lastMap; },
    get specs() { return lastSpecs; },
    get lastError() { return lastError; },
    sync,
  };
}
