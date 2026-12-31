// End-to-end browser test: 14 open tabs against `bls dev` all load and receive updates, errors, and clears.
// Usage: node fixtures/cli/dev_tabs.mjs [--bls PATH] [--browser chromium|webkit|firefox|all]
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { launch } from "../../scripts/browser.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");

const argv = process.argv.slice(2);
let blsBin = process.env.BLS_BIN ?? join(repoRoot, "out/test-bls");
let browserArg = process.env.BLS_BROWSER ?? "all";
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--bls" && argv[i + 1]) blsBin = resolve(argv[++i]);
  else if (argv[i] === "--browser" && argv[i + 1]) browserArg = argv[++i];
}
const browsers = browserArg === "all" ? ["chromium", "webkit", "firefox"] : [browserArg];
const TAB_COUNT = 14;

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

function startServer(cwd, port) {
  const child = spawn(blsBin, ["dev", "--host", "127.0.0.1", "--port", String(port)], { cwd, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  let stdout = "";
  child.stderr.on("data", (d) => { stderr += d; });
  const ready = new Promise((ok, fail) => {
    const onData = (d) => {
      stdout += d;
      const m = (stdout + stderr).match(/http:\/\/127\.0\.0\.1:\d+\/?/);
      if (m) {
        child.stdout.off("data", onData);
        child.stderr.off("data", onData);
        ok(m[0].endsWith("/") ? m[0] : m[0] + "/");
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("exit", (code) => fail(new Error(`dev server exited (${code})\n${stdout}\n${stderr}`)));
  });
  async function stop() {
    if (child.exitCode !== null || child.killed) return;
    child.removeAllListeners("exit");
    const closed = new Promise((ok) => child.once("close", ok));
    child.kill("SIGTERM");
    await closed;
  }
  return { ready, stop };
}

function appSource(text) {
  return `export view App() { <p id="msg">${text}</p> }\n`;
}

async function runSuite(engine) {
  const workDir = await mkdtemp(join(tmpdir(), `bls-dev-tabs-${engine}-`));
  await writeFile(join(workDir, "app.blsx"), appSource("tabs v1"));
  const port = await freePort();
  const srv = startServer(workDir, port);
  let browser;
  const pageErrors = [];
  try {
    const baseUrl = await srv.ready;
    process.env.BLS_BROWSER = engine;
    browser = await launch();
    const context = await browser.newContext();
    const pages = [];

    // 1. Open 14 tabs in the same browser context; all must load without exhausting HTTP connections.
    for (let i = 0; i < TAB_COUNT; i++) {
      const page = await context.newPage();
      page.on("pageerror", (e) => pageErrors.push(`tab ${i}: ${e.message}`));
      await page.goto(baseUrl, { timeout: 10000 });
      await page.locator("#msg").getByText("tabs v1").waitFor({ timeout: 10000 });
      pages.push(page);
    }

    // 2. Save a valid edit; all 14 tabs must receive the update.
    await writeFile(join(workDir, "app.blsx"), appSource("tabs v2"));
    await Promise.all(pages.map((p) => p.locator("#msg").getByText("tabs v2").waitFor({ timeout: 15000 })));

    // 3. Save a compile error; all 14 tabs must display the error overlay.
    await writeFile(join(workDir, "app.blsx"), "export view App() { <p>broken }\n");
    await Promise.all(pages.map((p) => p.locator("#bls-dev-overlay").waitFor({ state: "attached", timeout: 15000 })));

    // 4. Fix the compile error; all 14 tabs must clear the overlay and show the new text.
    await writeFile(join(workDir, "app.blsx"), appSource("tabs v3"));
    await Promise.all(pages.map((p) => Promise.all([
      p.locator("#bls-dev-overlay").waitFor({ state: "detached", timeout: 15000 }),
      p.locator("#msg").getByText("tabs v3").waitFor({ timeout: 15000 }),
    ])));

    assert.equal(pageErrors.length, 0, `unexpected page errors: ${pageErrors.join("; ")}`);
  } finally {
    if (browser) await browser.close();
    await srv.stop();
    await rm(workDir, { recursive: true, force: true });
  }
}

for (const engine of browsers) {
  await runSuite(engine);
}
console.log(`ALL PASS (${browsers.join(", ")})`);
