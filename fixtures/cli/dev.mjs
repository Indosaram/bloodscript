// End-to-end browser test for `bls dev` (and `--fake` against fixtures/cli/dev_fake.mjs).
// Usage: node fixtures/cli/dev.mjs [--bls PATH] [--fake] [--browser chromium|webkit|firefox|all]
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { launch } from "../../scripts/browser.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");
const fixtureDir = join(repoRoot, "fixtures/dev");
const fakeServerPath = join(here, "dev_fake.mjs");

const argv = process.argv.slice(2);
let fake = false;
let blsBin = process.env.BLS_BIN ?? join(repoRoot, "out/test-bls");
let browserArg = process.env.BLS_BROWSER ?? "all";
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--fake") fake = true;
  else if (argv[i] === "--bls" && argv[i + 1]) blsBin = resolve(argv[++i]);
  else if (argv[i] === "--browser" && argv[i + 1]) browserArg = argv[++i];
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

function startServer(cwd, port) {
  const cmd = fake ? process.execPath : blsBin;
  const args = fake
    ? [fakeServerPath, "--host", "127.0.0.1", "--port", String(port)]
    : ["dev", "--host", "127.0.0.1", "--port", String(port)];
  const child = spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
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
  return { child, ready, stop, getStderr: () => stderr };
}

// Event-based wait using MutationObserver (zero fixed sleeps).
async function until(page, fn, arg = undefined, timeout = 15000) {
  return page.evaluate(({ fnSrc, arg, timeout }) => new Promise((ok, fail) => {
    const check = (0, eval)(fnSrc);
    const timer = setTimeout(() => { cleanup(); fail(new Error("timeout waiting for condition: " + fnSrc)); }, timeout);
    const observers = [];
    const seenRoots = new WeakSet();
    const observeRoot = (root) => {
      if (!root || seenRoots.has(root)) return;
      seenRoots.add(root);
      const ob = new MutationObserver(scan);
      ob.observe(root, { subtree: true, childList: true, characterData: true, attributes: true });
      observers.push(ob);
    };
    const watchShadows = () => {
      for (const el of document.querySelectorAll("*")) {
        if (el.shadowRoot) observeRoot(el.shadowRoot);
      }
    };
    const cleanup = () => {
      clearTimeout(timer);
      for (const ob of observers) ob.disconnect();
    };
    const scan = () => {
      watchShadows();
      try {
        const res = check(arg);
        if (res) { cleanup(); ok(res); }
      } catch {}
    };
    observeRoot(document);
    scan();
  }), { fnSrc: String(fn), arg, timeout });
}

async function untilOverlay(page, expectOpen, timeout = 15000) {
  return until(page, (want) => {
    for (const el of document.querySelectorAll("*")) {
      if (!el.shadowRoot) continue;
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") continue;
      const txt = (el.shadowRoot.textContent || "").trim();
      if (txt) return want ? txt : false;
    }
    return want ? false : true;
  }, expectOpen, timeout);
}

async function readCounts(page) {
  return page.evaluate(() => ({
    root: document.querySelector("#root-count")?.textContent?.trim(),
    mid: document.querySelector("#mid-count")?.textContent?.trim(),
    leaf: document.querySelector("#leaf-count")?.textContent?.trim(),
    rows: [...document.querySelectorAll("#item-list li")].map((li) => ({
      key: li.getAttribute("data-key"),
      label: li.querySelector(".row-label")?.textContent?.trim(),
      clicks: li.querySelector(".row-count")?.textContent?.trim(),
    })),
    note: document.querySelector("#note-input")?.value,
    echo: document.querySelector("#note-echo")?.textContent?.trim(),
    alive: window.__devAlive,
  }));
}

function leafSource({ name = "Leaf", text = "Leaf v1", extra = "", bodyPrefix = "" } = {}) {
  return `import { format_tag } from "./format.bls"

export view ${name}(title: str) {
    signal count = 0
${extra ? "    " + extra.split("\n").join("\n    ") + "\n" : ""}${bodyPrefix ? "    " + bodyPrefix.split("\n").join("\n    ") + "\n" : ""}    <div id="leaf">
        <span id="leaf-text">${text}</span>
        <span id="leaf-fmt">{format_tag(title)}</span>
        <span id="leaf-count">{count}</span>
        <button id="leaf-inc" on:click={fn() { count = count + 1 }}>+leaf</button>${
          extra.includes("signal extra = 10")
            ? `\n        <span id="leaf-extra">{extra}</span>\n        <button id="leaf-extra-inc" on:click={fn() { extra = extra + 1 }}>+extra</button>`
            : extra.includes('signal extra = "ten"')
            ? `\n        <span id="leaf-extra">{extra}</span>\n        <button id="leaf-extra-inc" on:click={fn() { extra = "\${extra}!" }}>+extra</button>`
            : ""
        }
    </div>
}
`;
}

function middleSource({ text = "Middle v1", leafName = "Leaf" } = {}) {
  return `import { ${leafName} } from "./leaf.blsx"

export view Middle() {
    signal count = 0
    <section id="middle">
        <h2 id="mid-text">${text}</h2>
        <span id="mid-count">{count}</span>
        <button id="mid-inc" on:click={fn() { count = count + 1 }}>+mid</button>
        <${leafName} title="ok"/>
    </section>
}
`;
}

async function runSuite(engine) {
  const workDir = await mkdtemp(join(tmpdir(), `bls-dev-e2e-${engine}-`));
  await cp(fixtureDir, workDir, { recursive: true });
  const port = await freePort();
  let srv = startServer(workDir, port);
  process.env.BLS_BROWSER = engine;
  let browser;
  const pageErrors = [];
  const step = (name) => console.log(`[${engine}] ok: ${name}`);

  try {
    const baseUrl = await srv.ready;
    browser = await launch();
    const context = await browser.newContext();
    const page = await context.newPage();
    page.on("pageerror", (e) => pageErrors.push(e.message));

    // 1. Page appears
    await page.goto(baseUrl);
    await until(page, () =>
      document.querySelector("#app-title")?.textContent === "Dev Fixture" &&
      document.querySelector("#leaf-text")?.textContent === "Leaf v1" &&
      document.querySelector("#mid-text")?.textContent === "Middle v1" &&
      document.querySelector("#leaf-fmt")?.textContent === "fmt:ok" &&
      document.querySelector("#suspense-val")?.textContent === "hello dev" &&
      document.querySelectorAll("#item-list li").length === 2
    );

    // Establish interactive state everywhere
    for (let i = 0; i < 2; i++) await page.click("#root-inc");
    for (let i = 0; i < 3; i++) await page.click("#mid-inc");
    for (let i = 0; i < 4; i++) await page.click("#leaf-inc");
    for (let i = 0; i < 2; i++) await page.locator('#item-list li[data-key="1"] .row-inc').click();
    for (let i = 0; i < 5; i++) await page.locator('#item-list li[data-key="2"] .row-inc').click();
    await page.fill("#note-input", "draft text");
    await page.evaluate(() => {
      const inp = document.querySelector("#note-input");
      inp.focus();
      inp.setSelectionRange(2, 5);
      window.__devAlive = 1;
    });
    const init = await readCounts(page);
    assert.equal(init.root, "2");
    assert.equal(init.mid, "3");
    assert.equal(init.leaf, "4");
    assert.deepEqual(init.rows.map((r) => r.clicks), ["2", "5"]);
    assert.equal(init.note, "draft text");
    assert.equal(init.echo, "draft text");
    step("1. page appears");

    // 2. Edit text of a leaf (counts kept everywhere, page not reloaded)
    await writeFile(join(workDir, "leaf.blsx"), leafSource({ text: "Leaf v2" }));
    await until(page, () => document.querySelector("#leaf-text")?.textContent === "Leaf v2");
    const afterLeaf = await readCounts(page);
    assert.equal(afterLeaf.alive, 1, "page reloaded on leaf edit");
    assert.equal(afterLeaf.root, "2");
    assert.equal(afterLeaf.mid, "3");
    assert.equal(afterLeaf.leaf, "4");
    assert.deepEqual(afterLeaf.rows.map((r) => r.clicks), ["2", "5"]);
    assert.equal(afterLeaf.note, "draft text");
    const focusInfo = await page.evaluate(() => {
      const el = document.activeElement;
      return { id: el?.id, start: el?.selectionStart, end: el?.selectionEnd };
    });
    assert.equal(focusInfo.id, "note-input");
    assert.equal(focusInfo.start, 2);
    assert.equal(focusInfo.end, 5);
    step("2. edit leaf text (counts & input preserved, no reload)");

    // 3. Edit a middle view
    await writeFile(join(workDir, "middle.blsx"), middleSource({ text: "Middle v2" }));
    await until(page, () => document.querySelector("#mid-text")?.textContent === "Middle v2");
    const afterMid = await readCounts(page);
    assert.equal(afterMid.alive, 1, "page reloaded on middle edit");
    assert.equal(afterMid.root, "2");
    assert.equal(afterMid.mid, "3");
    assert.equal(afterMid.leaf, "4");
    assert.deepEqual(afterMid.rows.map((r) => r.clicks), ["2", "5"]);
    assert.equal(afterMid.note, "draft text");
    step("3. edit middle view");

    // 4. Edit a function module
    await writeFile(join(workDir, "format.bls"), `import { Item } from "./types.bls"\n\nexport fn format_tag(label: str) -> str {\n    "FMT:\${label}"\n}\n\nexport fn format_item(item: Item) -> str {\n    "#\${item.id} \${item.name}"\n}\n`);
    await until(page, () => document.querySelector("#leaf-fmt")?.textContent === "FMT:ok");
    const afterFn = await readCounts(page);
    assert.equal(afterFn.alive, 1, "page reloaded on function module edit");
    assert.equal(afterFn.root, "2");
    assert.equal(afterFn.mid, "3");
    assert.equal(afterFn.leaf, "4");
    assert.deepEqual(afterFn.rows.map((r) => r.clicks), ["2", "5"]);
    step("4. edit function module");

    // 5. Add a signal
    await writeFile(join(workDir, "leaf.blsx"), leafSource({ text: "Leaf v2", extra: "signal extra = 10" }));
    await until(page, () => document.querySelector("#leaf-extra")?.textContent === "10");
    await page.click("#leaf-extra-inc");
    await until(page, () => document.querySelector("#leaf-extra")?.textContent === "11");
    const afterAddSig = await readCounts(page);
    assert.equal(afterAddSig.alive, 1);
    assert.equal(afterAddSig.leaf, "4");
    assert.equal(afterAddSig.mid, "3");
    assert.equal(afterAddSig.root, "2");
    step("5. add signal");

    // 6. Change the type of a signal
    await writeFile(join(workDir, "leaf.blsx"), leafSource({ text: "Leaf v2", extra: 'signal extra = "ten"' }));
    await until(page, () => document.querySelector("#leaf-extra")?.textContent === "ten");
    const afterTypeSig = await readCounts(page);
    assert.equal(afterTypeSig.alive, 1);
    assert.equal(afterTypeSig.leaf, "4", "unrelated signal count lost on sibling type change");
    assert.equal(afterTypeSig.mid, "3");
    assert.equal(afterTypeSig.root, "2");
    step("6. change signal type");

    // 7. Type error -> overlay, page alive -> fix -> gone
    await writeFile(join(workDir, "leaf.blsx"), leafSource({ text: "Leaf bad", bodyPrefix: 'let bad: i32 = "not-an-int"' }));
    const errText = await untilOverlay(page, true);
    assert.ok(errText.length > 0, "overlay should contain error details");
    assert.equal(await page.evaluate(() => window.__devAlive), 1);
    // Close overlay with Escape and verify page is alive and interactive
    await page.keyboard.press("Escape");
    await untilOverlay(page, false);
    await page.click("#root-inc");
    await until(page, () => document.querySelector("#root-count")?.textContent === "3");
    // Re-trigger error so we also verify automatic disappearance on fix
    await writeFile(join(workDir, "leaf.blsx"), leafSource({ text: "Leaf bad 2", bodyPrefix: 'let bad2: i32 = "still-bad"' }));
    await untilOverlay(page, true);
    await writeFile(join(workDir, "leaf.blsx"), leafSource({ text: "Leaf recovered" }));
    await untilOverlay(page, false);
    await until(page, () => document.querySelector("#leaf-text")?.textContent === "Leaf recovered");
    const afterFix = await readCounts(page);
    assert.equal(afterFix.alive, 1);
    assert.equal(afterFix.root, "3");
    assert.equal(afterFix.mid, "3");
    assert.equal(afterFix.leaf, "4");
    step("7. type error -> overlay, page alive -> fix -> gone");

    // 8. Run error
    await writeFile(join(workDir, "leaf.blsx"), leafSource({ text: "Leaf boom {boom}", bodyPrefix: "let xs = [1]\nlet boom = xs[5]" }));
    const runErr = await untilOverlay(page, true);
    assert.ok(runErr.length > 0, "runtime error overlay missing");
    // Old page stays intact
    assert.equal(await page.evaluate(() => document.querySelector("#leaf-text")?.textContent), "Leaf recovered");
    assert.equal(await page.evaluate(() => window.__devAlive), 1);
    await writeFile(join(workDir, "leaf.blsx"), leafSource({ text: "Leaf after-run-err" }));
    await untilOverlay(page, false);
    await until(page, () => document.querySelector("#leaf-text")?.textContent === "Leaf after-run-err");
    assert.equal(await page.evaluate(() => document.querySelector("#leaf-count")?.textContent), "4");
    step("8. run error -> old page kept -> fix -> gone");

    // 9. Rename a view
    await writeFile(join(workDir, "leaf.blsx"), leafSource({ name: "LeafRenamed", text: "Leaf renamed" }));
    await writeFile(join(workDir, "middle.blsx"), middleSource({ text: "Middle v2", leafName: "LeafRenamed" }));
    await until(page, () => document.querySelector("#leaf-text")?.textContent === "Leaf renamed");
    await untilOverlay(page, false);
    const afterRename = await readCounts(page);
    assert.equal(afterRename.alive, 1);
    assert.equal(afterRename.root, "3");
    assert.equal(afterRename.mid, "3");
    assert.deepEqual(afterRename.rows.map((r) => r.clicks), ["2", "5"]);
    step("9. rename view");

    // 10. Delete a used file and bring it back
    await unlink(join(workDir, "leaf.blsx"));
    await untilOverlay(page, true);
    assert.equal(await page.evaluate(() => document.querySelector("#leaf-text")?.textContent), "Leaf renamed");
    await writeFile(join(workDir, "leaf.blsx"), leafSource({ name: "LeafRenamed", text: "Leaf restored" }));
    await untilOverlay(page, false);
    await until(page, () => document.querySelector("#leaf-text")?.textContent === "Leaf restored");
    assert.equal(await page.evaluate(() => window.__devAlive), 1);
    step("10. delete used file and bring it back");

    // 11. 50 fast saves, last one wins
    for (let i = 1; i <= 50; i++) {
      await writeFile(join(workDir, "leaf.blsx"), leafSource({ name: "LeafRenamed", text: `Leaf save-${i}` }));
    }
    await until(page, () => document.querySelector("#leaf-text")?.textContent === "Leaf save-50");
    await untilOverlay(page, false);
    const after50 = await readCounts(page);
    assert.equal(after50.alive, 1);
    assert.equal(after50.root, "3");
    assert.equal(after50.mid, "3");
    step("11. 50 fast saves, last one wins");

    // 12. Server stopped and started
    await srv.stop();
    await writeFile(join(workDir, "leaf.blsx"), leafSource({ name: "LeafRenamed", text: "Leaf after-restart" }));
    const reloaded = page.waitForEvent("load", { timeout: 15000 });
    srv = startServer(workDir, port);
    await srv.ready;
    await reloaded;
    await until(page, () => document.querySelector("#leaf-text")?.textContent === "Leaf after-restart");
    await page.click("#root-inc");
    await page.click("#leaf-inc");
    await until(page, () =>
      document.querySelector("#root-count")?.textContent === "1" &&
      document.querySelector("#leaf-count")?.textContent === "1"
    );
    await page.evaluate(() => { window.__devAlive = 1; });
    step("12. server stopped and started");

    // 13. Slow network (CDP — Chromium only)
    if (engine === "chromium") {
      const cdp = await context.newCDPSession(page);
      await cdp.send("Network.enable");
      await cdp.send("Network.emulateNetworkConditions", {
        offline: false,
        latency: 120,
        downloadThroughput: 64 * 1024,
        uploadThroughput: 64 * 1024,
      });
      await writeFile(join(workDir, "leaf.blsx"), leafSource({ name: "LeafRenamed", text: "Leaf slow-net" }));
      await until(page, () => document.querySelector("#leaf-text")?.textContent === "Leaf slow-net");
      const afterSlow = await readCounts(page);
      assert.equal(afterSlow.alive, 1);
      assert.equal(afterSlow.root, "1");
      assert.equal(afterSlow.leaf, "1");
      await cdp.send("Network.emulateNetworkConditions", {
        offline: false,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
      });
      await cdp.detach();
      step("13. slow network (CDP)");
    } else {
      step("13. slow network (CDP skipped: Chromium-only)");
    }

    // 14. Background tab
    const fgTab = await context.newPage();
    await fgTab.goto(baseUrl);
    await until(fgTab, () => document.querySelector("#leaf-text") !== null);
    await fgTab.bringToFront();
    await writeFile(join(workDir, "leaf.blsx"), leafSource({ name: "LeafRenamed", text: "Leaf bg-update" }));
    await until(fgTab, () => document.querySelector("#leaf-text")?.textContent === "Leaf bg-update");
    await page.bringToFront();
    await until(page, () => document.querySelector("#leaf-text")?.textContent === "Leaf bg-update");
    const afterBg = await readCounts(page);
    assert.equal(afterBg.alive, 1, "background tab reloaded instead of hot-updating");
    assert.equal(afterBg.root, "1");
    assert.equal(afterBg.leaf, "1");
    await fgTab.close();
    step("14. background tab");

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
