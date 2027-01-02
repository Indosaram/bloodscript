import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createDepBundler, isBareSpecifier } from "./dev_deps.js";

async function makeTempProject(files) {
  const dir = await mkdtemp(join(tmpdir(), "bls-dev-deps-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, content, "utf8");
  }
  return dir;
}

test("isBareSpecifier distinguishes bare packages from relative, absolute, and protocol specifiers", () => {
  assert.equal(isBareSpecifier("three"), true);
  assert.equal(isBareSpecifier("three/addons/controls/OrbitControls.js"), true);
  assert.equal(isBareSpecifier("@scope/pkg"), true);
  assert.equal(isBareSpecifier("@scope/pkg/sub?foo=1#bar"), true);

  assert.equal(isBareSpecifier("./local.js"), false);
  assert.equal(isBareSpecifier("../parent.js"), false);
  assert.equal(isBareSpecifier("/modules/app.js"), false);
  assert.equal(isBareSpecifier("#internal"), false);
  assert.equal(isBareSpecifier("https://esm.sh/three"), false);
  assert.equal(isBareSpecifier("http://example.com/a.js"), false);
  assert.equal(isBareSpecifier("node:fs"), false);
  assert.equal(isBareSpecifier("data:text/javascript,export{}"), false);
  assert.equal(isBareSpecifier(""), false);
});

test("bundles multi-entry packages with splitting so subpaths share singleton instances, honors browser exports, and handles CJS/default", async () => {
  const dir = await makeTempProject({
    "package.json": JSON.stringify({ name: "demo", type: "module" }),
    "node_modules/three-lite/package.json": JSON.stringify({
      name: "three-lite",
      type: "module",
      exports: { ".": "./index.js", "./addons/*": "./addons/*" },
    }),
    "node_modules/three-lite/index.js": `
      export const INSTANCE_TOKEN = { id: Math.random() };
      export class Mesh { constructor(name) { this.name = name; } }
    `,
    "node_modules/three-lite/addons/controls.js": `
      import { INSTANCE_TOKEN, Mesh } from "three-lite";
      export function getToken() { return INSTANCE_TOKEN; }
      export function makeMesh() { return new Mesh("cube"); }
    `,
    "node_modules/env-pkg/package.json": JSON.stringify({
      name: "env-pkg",
      type: "module",
      exports: { ".": { browser: "./browser.js", import: "./node.js" } },
    }),
    "node_modules/env-pkg/browser.js": `export const target = "browser";\n`,
    "node_modules/env-pkg/node.js": `export const target = "node";\n`,
    "node_modules/esm-def/package.json": JSON.stringify({
      name: "esm-def",
      type: "module",
      main: "index.js",
    }),
    "node_modules/esm-def/index.js": `export default function hello() { return "world"; } export const ver = 3;\n`,
    "node_modules/cjs-mul/package.json": JSON.stringify({
      name: "cjs-mul",
      main: "index.js",
    }),
    "node_modules/cjs-mul/index.js": `module.exports = function mul(a, b) { return a * b; };\n`,
  });

  try {
    const outDir = join(dir, ".bls", "dev", "out");
    const bundler = createDepBundler({ rootDir: dir, outDir });
    const res = await bundler.sync([
      "three-lite",
      "three-lite/addons/controls.js",
      "env-pkg",
      "esm-def",
      "cjs-mul",
    ]);

    assert.equal(res.ok, true, res.error?.message);
    assert.equal(res.changed, true);
    assert.equal(res.map.size, 5);

    const loadMapped = async (spec) => {
      const mapped = res.map.get(spec);
      assert.ok(mapped && mapped.startsWith("/@bls/deps/"), `unexpected URL for ${spec}: ${mapped}`);
      const rel = mapped.slice("/@bls/deps/".length).split("?")[0];
      return import(pathToFileURL(join(bundler.depsDir, rel)).href);
    };

    const three = await loadMapped("three-lite");
    const controls = await loadMapped("three-lite/addons/controls.js");
    const envPkg = await loadMapped("env-pkg");
    const esmDef = await loadMapped("esm-def");
    const cjsMul = await loadMapped("cjs-mul");

    // Shared chunk singleton guarantees object identity and instanceof across main & addon entries.
    assert.strictEqual(three.INSTANCE_TOKEN, controls.getToken());
    assert.equal(controls.makeMesh() instanceof three.Mesh, true);
    assert.equal(envPkg.target, "browser");
    assert.equal(esmDef.default(), "world");
    assert.equal(esmDef.ver, 3);
    assert.equal(cjsMul.default(6, 7), 42);

    // Second sync with identical specs is an in-memory cache hit.
    const res2 = await bundler.sync([
      "three-lite",
      "three-lite/addons/controls.js",
      "env-pkg",
      "esm-def",
      "cjs-mul",
    ]);
    assert.equal(res2.ok, true);
    assert.equal(res2.changed, false);
    assert.equal(res2.hash, res.hash);

    // Fresh bundler instance reuses the disk cache without changing hash.
    const bundler2 = createDepBundler({ rootDir: dir, outDir });
    const resDisk = await bundler2.sync([
      "three-lite",
      "three-lite/addons/controls.js",
      "env-pkg",
      "esm-def",
      "cjs-mul",
    ]);
    assert.equal(resDisk.ok, true);
    assert.equal(resDisk.hash, res.hash);

    // Modifying a transitive dependency file invalidates the cache on forceRecheck.
    await writeFile(join(dir, "node_modules/env-pkg/browser.js"), `export const target = "browser-v2";\n`);
    const resUpdated = await bundler.sync(
      ["three-lite", "three-lite/addons/controls.js", "env-pkg", "esm-def", "cjs-mul"],
      true,
    );
    assert.equal(resUpdated.ok, true);
    assert.equal(resUpdated.changed, true);
    assert.notEqual(resUpdated.hash, res.hash);
    const envRel = resUpdated.map.get("env-pkg").slice("/@bls/deps/".length).split("?")[0];
    const envPkg2 = await import(pathToFileURL(join(bundler.depsDir, envRel)).href + `?t=${Date.now()}`);
    assert.equal(envPkg2.target, "browser-v2");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("returns structured E_DEV_DEP error for missing package and recovers once installed", async () => {
  const dir = await makeTempProject({
    "package.json": JSON.stringify({ name: "demo", type: "module" }),
  });

  try {
    const outDir = join(dir, ".bls", "dev", "out");
    const bundler = createDepBundler({ rootDir: dir, outDir });
    const failRes = await bundler.sync(["does-not-exist-pkg"]);
    assert.equal(failRes.ok, false);
    assert.equal(failRes.error?.code, "E_DEV_DEP");

    await mkdir(join(dir, "node_modules/does-not-exist-pkg"), { recursive: true });
    await writeFile(
      join(dir, "node_modules/does-not-exist-pkg/package.json"),
      JSON.stringify({ name: "does-not-exist-pkg", type: "module", main: "index.js" }),
    );
    await writeFile(join(dir, "node_modules/does-not-exist-pkg/index.js"), `export const ok = true;\n`);

    const okRes = await bundler.sync(["does-not-exist-pkg"], true);
    assert.equal(okRes.ok, true, okRes.error?.message);
    assert.equal(okRes.changed, true);
    assert.ok(okRes.map.get("does-not-exist-pkg")?.startsWith("/@bls/deps/"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
