// End-to-end browser test for static pages in `bls dev`.
// Usage: node fixtures/cli/dev_pages_browser.mjs [--bls PATH] [--browser chromium|webkit|firefox]
// 1. pages-only project (no app.blsx), public/, component, island (/islands/start.js)
// 2. edit island only -> hot update preserves island signal state without reload
// 3. edit page -> reload
// 4. edit component used by page -> reload
// 5. edit data file read by paths() -> dynamic route updates
// 6. add and delete a page -> 404 -> 200 -> 404
// 7. compile error in a page -> overlay shown -> fix -> overlay gone and page updated
// 8. project with both app.blsx and pages/ serves both
// 9. one edit among 200 pages renders only the edited page (0 of the other 199)
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { launch } from "../../scripts/browser.mjs";

const argv = process.argv.slice(2);
const option = (name, otherwise) => { const i = argv.indexOf(name); return i < 0 ? otherwise : argv[i + 1]; };
const bls = resolve(option("--bls", "out/test-bls"));
const engine = process.env.BLS_BROWSER = option("--browser", "chromium");

// A reload that a former step caused may come late and stop this navigation; then it starts again.
async function visit(page, url) {
  for (let left = 5; ; left--) {
    try { return await page.goto(url); }
    catch (e) { if (left === 0 || !/ERR_ABORTED|NS_BINDING_ABORTED|interrupted by another navigation/.test(e.message)) throw e; }
  }
}

function startDev(cwd) {
  return new Promise((res, rej) => {
    const child = spawn(bls, ["dev"], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    let settled = false;
    const onData = (chunk) => {
      out += chunk.toString("utf8");
      const m = out.match(/BloodScript dev server listening on (http:\/\/[^\s]+)/);
      if (m && !settled) {
        settled = true;
        res({
          url: m[1],
          pid: child.pid,
          child,
          getStderr: () => err,
          stop: () => new Promise((done) => {
            if (child.exitCode !== null || child.signalCode !== null) return done();
            child.once("exit", () => done());
            child.kill("SIGINT");
          }),
        });
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", (c) => { err += c.toString("utf8"); });
    child.once("exit", (code, sig) => {
      if (!settled) {
        settled = true;
        rej(new Error(`bls dev exited early (code=${code}, sig=${sig}):\n${out}\n${err}`));
      }
    });
  });
}

async function waitForText(page, selector, expected) {
  await page.waitForFunction(
    ({ sel, text }) => {
      const el = document.querySelector(sel);
      return el !== null && el.textContent.trim() === text;
    },
    { sel: selector, text: expected },
    { timeout: 15000 },
  );
}

async function waitForOverlay(page, expectedSubstr) {
  await page.waitForFunction(
    (sub) => {
      const host = document.getElementById("bls-dev-overlay");
      if (!host || !host.shadowRoot) return false;
      return host.shadowRoot.textContent.includes(sub);
    },
    expectedSubstr,
    { timeout: 15000 },
  );
}

async function waitForNoOverlay(page) {
  await page.waitForFunction(() => document.getElementById("bls-dev-overlay") === null, null, { timeout: 15000 });
}

const root = mkdtempSync(join(tmpdir(), "bls-dev-pages-browser-"));
const browser = await launch();

try {
  // === Suite 1: Pages-only project (no app.blsx) ===
  const p1 = join(root, "pages-only");
  mkdirSync(join(p1, "pages", "posts"), { recursive: true });
  mkdirSync(join(p1, "public"), { recursive: true });
  mkdirSync(join(p1, "data"), { recursive: true });

  writeFileSync(join(p1, "public", "theme.css"), "body { background-color: rgb(1, 2, 3); }\n");
  writeFileSync(join(p1, "banner.blsx"), "export view Banner(text: str) { <header class=\"banner\">{text}</header> }\n");
  writeFileSync(join(p1, "counter.blsx"), [
    "export view Counter() {",
    "    signal count = 0",
    "    <div class=\"counter\">",
    "        <button id=\"inc\" on:click={fn() { count = count + 1 }}>count: {count}</button>",
    "    </div>",
    "}",
    "",
  ].join("\n"));
  writeFileSync(join(p1, "pages", "index.blsx"), [
    "import { Banner } from \"../banner.blsx\"",
    "import { Counter } from \"../counter.blsx\"",
    "export view App() {",
    "    <main>",
    "        <link rel=\"stylesheet\" href=\"/theme.css\"/>",
    "        <Banner text=\"hello-v1\"/>",
    "        <h1>Home v1</h1>",
    "        <Island><Counter/></Island>",
    "    </main>",
    "}",
    "",
  ].join("\n"));
  writeFileSync(join(p1, "data", "slugs.txt"), "alpha\nbeta\n");
  writeFileSync(join(p1, "pages", "posts", "[slug].blsx"), [
    "import { Fs } from \"std/server\"",
    "export async fn paths() -> List<str> needs { Fs } fails str {",
    "    let raw = try { await Fs.read_text(\"data/slugs.txt\")? } catch { _ => { fail \"no slugs\" } }",
    "    let out: List<str> = []",
    "    for line in raw.split(\"\\n\") {",
    "        let t = line.trim()",
    "        if t != \"\" { out.push(t) }",
    "    }",
    "    out",
    "}",
    "export view App(slug: str) {",
    "    <article><h1>Post: {slug}</h1></article>",
    "}",
    "",
  ].join("\n"));
  writeFileSync(join(p1, "pages", "404.blsx"), "export view App() { <h1>Not Found</h1> }\n");

  const srv1 = await startDev(p1);
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(10000); // below the limit of the whole test, so that a failure names its line
    const pageErrors = [];
    const requests = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));
    page.on("request", (req) => requests.push(new URL(req.url()).pathname));

    await visit(page, srv1.url + "/");
    await waitForText(page, "h1", "Home v1");
    await waitForText(page, ".banner", "hello-v1");
    await waitForText(page, "#inc", "count: 0");

    // Verify public/ CSS and /islands/start.js loaded
    const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    assert.equal(bg, "rgb(1, 2, 3)");
    assert.ok(requests.includes("/islands/start.js"), "expected /islands/start.js request");
    assert.deepEqual(pageErrors, []);

    // Wait for island hydration by clicking #inc until count increments, then click twice more -> 3
    await page.evaluate(() => { window.__pageMarker = 42; });
    await page.waitForFunction(() => {
      const b = document.getElementById("inc");
      if (!b) return false;
      if (b.textContent.trim() === "count: 0") b.click();
      return b.textContent.trim() === "count: 1";
    }, null, { timeout: 10000 });
    await page.click("#inc");
    await page.click("#inc");
    await waitForText(page, "#inc", "count: 3");

    // 1. Edit ONLY the island -> state (3) MUST survive without reload!
    writeFileSync(join(p1, "counter.blsx"), [
      "export view Counter() {",
      "    signal count = 0",
      "    <div class=\"counter\">",
      "        <button id=\"inc\" on:click={fn() { count = count + 1 }}>total: {count}</button>",
      "    </div>",
      "}",
      "",
    ].join("\n"));
    await waitForText(page, "#inc", "total: 3");
    const marker = await page.evaluate(() => window.__pageMarker);
    assert.equal(marker, 42, "editing only the island must hot-update without reloading the page");

    // 2. Edit the page -> reloads and shows Home v2
    const navPage = page.waitForNavigation({ timeout: 15000 });
    writeFileSync(join(p1, "pages", "index.blsx"), [
      "import { Banner } from \"../banner.blsx\"",
      "import { Counter } from \"../counter.blsx\"",
      "export view App() {",
      "    <main>",
      "        <link rel=\"stylesheet\" href=\"/theme.css\"/>",
      "        <Banner text=\"hello-v1\"/>",
      "        <h1>Home v2</h1>",
      "        <Island><Counter/></Island>",
      "    </main>",
      "}",
      "",
    ].join("\n"));
    await navPage;
    await waitForText(page, "h1", "Home v2");

    // 3. Edit a component used by the page -> reloads and updates banner
    const navComp = page.waitForNavigation({ timeout: 15000 });
    writeFileSync(join(p1, "banner.blsx"), "export view Banner(text: str) { <header class=\"banner\">banner: {text}</header> }\n");
    await navComp;
    await waitForText(page, ".banner", "banner: hello-v1");

    // 4. Compile error in a page -> overlay shown, then E_STATIC error -> overlay shown, then fix -> overlay gone
    writeFileSync(join(p1, "pages", "index.blsx"), [
      "import { Banner } from \"../banner.blsx\"",
      "export view App() {",
      "    let bad: i32 = \"oops\"",
      "    <main><Banner text=\"x\"/><h1>{bad}</h1></main>",
      "}",
      "",
    ].join("\n"));
    await waitForOverlay(page, "E_TYPE");

    writeFileSync(join(p1, "pages", "index.blsx"), [
      "export view App() {",
      "    <button on:click={fn() { }}>illegal</button>",
      "}",
      "",
    ].join("\n"));
    await waitForOverlay(page, "E_STATIC");

    const navFix = page.waitForNavigation({ timeout: 15000 });
    writeFileSync(join(p1, "pages", "index.blsx"), [
      "import { Banner } from \"../banner.blsx\"",
      "import { Counter } from \"../counter.blsx\"",
      "export view App() {",
      "    <main>",
      "        <Banner text=\"fixed\"/>",
      "        <h1>Home v3</h1>",
      "        <Island><Counter/></Island>",
      "    </main>",
      "}",
      "",
    ].join("\n"));
    await navFix;
    await waitForNoOverlay(page);
    await waitForText(page, "h1", "Home v3");

    // 4b. Runtime error in a page (500) -> auto-reloads to 200 when fixed
    const navRuntimeErr = page.waitForNavigation({ timeout: 15000 });
    writeFileSync(join(p1, "pages", "boom.blsx"), [
      "async fn explode() -> str fails str { fail \"kaboom\" }",
      "export view App() {",
      "    resource r = explode()",
      "    <h1>{r.get() ?? \"\"}</h1>",
      "}",
      "",
    ].join("\n"));
    await navRuntimeErr;
    const boomResp = await visit(page, srv1.url + "/boom");
    assert.equal(boomResp.status(), 500);
    await page.waitForFunction(() => document.body.textContent.includes("kaboom"), null, { timeout: 10000 });
    const navBoomFix = page.waitForNavigation({ timeout: 15000 });
    writeFileSync(join(p1, "pages", "boom.blsx"), "export view App() { <h1>Recovered</h1> }\n");
    await navBoomFix;
    await waitForText(page, "h1", "Recovered");
    unlinkSync(join(p1, "pages", "boom.blsx"));

    // 5. Data file read by paths()
    await visit(page, srv1.url + "/posts/alpha");
    await waitForText(page, "h1", "Post: alpha");
    const missingResp = await visit(page, srv1.url + "/posts/gamma");
    assert.equal(missingResp.status(), 404);
    await waitForText(page, "h1", "Not Found");
    const navData = page.waitForNavigation({ timeout: 15000 });
    writeFileSync(join(p1, "data", "slugs.txt"), "alpha\nbeta\ngamma\n");
    await navData;
    await waitForText(page, "h1", "Post: gamma");

    // 6. Add and delete a page
    const beforeAdd = await visit(page, srv1.url + "/added");
    assert.equal(beforeAdd.status(), 404);
    await waitForText(page, "h1", "Not Found");
    const navAdd = page.waitForNavigation({ timeout: 15000 });
    writeFileSync(join(p1, "pages", "added.blsx"), "export view App() { <h1>Added Page</h1> }\n");
    await navAdd;
    await waitForText(page, "h1", "Added Page");
    const navDel = page.waitForNavigation({ timeout: 15000 });
    unlinkSync(join(p1, "pages", "added.blsx"));
    await navDel;
    await waitForText(page, "h1", "Not Found");

    assert.deepEqual(pageErrors, []);
    await page.close();
  } finally {
    await srv1.stop();
  }
  console.log("suite1: ok");

  // === Suite 2: Both app.blsx and pages/ ===
  const p2 = join(root, "both");
  mkdirSync(join(p2, "pages"), { recursive: true });
  writeFileSync(join(p2, "app.blsx"), "export view App() { <main><h1>SPA App</h1></main> }\n");
  writeFileSync(join(p2, "pages", "about.blsx"), "export view App() { <main><h1>Static About</h1></main> }\n");

  const srv2 = await startDev(p2);
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(10000); // below the limit of the whole test, so that a failure names its line
    await visit(page, srv2.url + "/");
    await waitForText(page, "h1", "SPA App");
    await visit(page, srv2.url + "/about");
    await waitForText(page, "h1", "Static About");
    // Also when pages/index.blsx exists, / serves pages/index.blsx and /app.html serves app.blsx
    const navIdx = page.waitForNavigation({ timeout: 15000 });
    writeFileSync(join(p2, "pages", "index.blsx"), "export view App() { <main><h1>Static Home</h1></main> }\n");
    await navIdx;
    await visit(page, srv2.url + "/");
    await waitForText(page, "h1", "Static Home");
    await visit(page, srv2.url + "/app.html");
    await waitForText(page, "h1", "SPA App");
    await page.close();
  } finally {
    await srv2.stop();
  }
  console.log("suite2: ok");

  // === Suite 3: 200 pages — editing 1 page must not render the other 199 ===
  const p3 = join(root, "many-pages");
  mkdirSync(join(p3, "pages"), { recursive: true });
  const logFile = join(root, "many-pages-renders.log");
  writeFileSync(join(p3, "mark.js"), [
    "import { appendFileSync } from \"node:fs\";",
    `export function mark(name) { appendFileSync(${JSON.stringify(logFile)}, name + "\\n"); return name; }`,
    "",
  ].join("\n"));
  for (let i = 1; i <= 200; i++) {
    const name = `p${String(i).padStart(3, "0")}`;
    writeFileSync(
      join(p3, "pages", `${name}.blsx`),
      `extern module "../mark.js" { fn mark(name: str) -> str }\nexport view App() { <h1>{mark("${name}")} v1</h1> }\n`,
    );
  }

  const srv3 = await startDev(p3);
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(10000); // below the limit of the whole test, so that a failure names its line
    await visit(page, srv3.url + "/p001");
    await waitForText(page, "h1", "p001 v1");
    const initialRenders = readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean);
    assert.deepEqual(initialRenders, ["p001"], `expected only p001 to render initially, got ${initialRenders.length}`);

    // Clear log, edit p001, wait for reload, and verify only p001 rendered!
    writeFileSync(logFile, "");
    const t0 = Date.now();
    const nav200 = page.waitForNavigation({ timeout: 15000 });
    writeFileSync(
      join(p3, "pages", "p001.blsx"),
      `extern module "../mark.js" { fn mark(name: str) -> str }\nexport view App() { <h1>{mark("p001")} v2</h1> }\n`,
    );
    await nav200;
    await waitForText(page, "h1", "p001 v2");
    const editMs = Date.now() - t0;
    const afterRenders = readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean);
    assert.deepEqual(afterRenders, ["p001"], `expected only p001 to render after edit, got ${JSON.stringify(afterRenders)}`);
    console.log(`suite3: ok (200 pages, rendered=1/200, edit_reload_ms=${editMs})`);
    await page.close();
  } finally {
    await srv3.stop();
  }
} finally {
  await browser.close();
  rmSync(root, { recursive: true, force: true });
}
console.log(`ALL PASS (${engine})`);
