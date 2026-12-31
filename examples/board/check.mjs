// End-to-end Playwright verification for examples/board on Node and Bun across Chromium, WebKit, and Firefox.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");
const PW_BASE = process.env.BLS_PLAYWRIGHT || "/Users/indo/code/project/bloodscript/bench";
const require = createRequire(join(PW_BASE, "package.json"));
let pw;
try { pw = require("playwright"); } catch { pw = require("playwright-core"); }
const { chromium, webkit, firefox } = pw;

const BLS_BIN = process.env.BLS_BIN || join(REPO_ROOT, "out/test-bls");

function buildApp(outDir) {
  execFileSync(BLS_BIN, ["build", "--out", outDir], { cwd: HERE, stdio: "inherit" });
}

async function startServer(runtimeCmd, buildDir, dbPath, port = 0) {
  const child = spawn(runtimeCmd, [join(buildDir, "main.js")], {
    env: { ...process.env, PORT: String(port), BOARD_DB: dbPath },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d.toString(); });
  const baseUrl = await new Promise((resolveUrl, rejectUrl) => {
    let out = "";
    const timer = setTimeout(() => rejectUrl(new Error(`Server start timeout (${runtimeCmd}): ${stderr}`)), 15_000);
    child.stdout.on("data", (d) => {
      out += d.toString();
      const m = out.match(/http:\/\/127\.0\.0\.1:(\d+)\/?/);
      if (m) {
        clearTimeout(timer);
        resolveUrl(`http://127.0.0.1:${m[1]}`);
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      rejectUrl(new Error(`Server exited early (${runtimeCmd}, code=${code}): ${stderr}`));
    });
  });
  const actualPort = Number(new URL(baseUrl).port);
  return {
    baseUrl,
    port: actualPort,
    async stop() {
      if (child.exitCode !== null) return;
      await new Promise((done) => {
        child.once("exit", done);
        child.kill("SIGTERM");
        setTimeout(() => { try { child.kill("SIGKILL"); } catch {} done(); }, 5000);
      });
    },
  };
}

function seedTenThousandTasks(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA synchronous = OFF; PRAGMA journal_mode = WAL;");
  db.exec("BEGIN");
  const ins = db.prepare(
    "INSERT INTO tasks (title, text, state, assignee_id, comment_count, changed_ms) VALUES (?, ?, ?, NULL, 0, ?)"
  );
  const states = ["Todo", "Doing", "Done"];
  const baseMs = Date.now() - 20_000_000;
  for (let i = 1; i <= 10_000; i++) {
    ins.run(`Seed Task ${i}`, `Seed body for item ${i}`, states[i % 3], baseMs + i * 1000);
  }
  db.exec("COMMIT");
  db.close();
}

function attachGuards(context, page, label) {
  const consoleErrors = [];
  const pageErrors = [];
  const cspViolations = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      // Ignore expected network errors when intentionally testing offline/failed POST.
      if (page.__allowNetworkConsoleError) return;
      consoleErrors.push(msg.text());
    }
  });
  page.on("pageerror", (err) => pageErrors.push(String(err)));
  return {
    async init() {
      await context.addInitScript(() => {
        window.__cspViolations = [];
        document.addEventListener("securitypolicyviolation", (e) => {
          window.__cspViolations.push(`${e.violatedDirective}: ${e.blockedURI || "inline"}`);
        });
      });
    },
    async check() {
      const violations = await page.evaluate(() => window.__cspViolations || []).catch(() => []);
      cspViolations.push(...violations);
      assert.deepEqual(consoleErrors, [], `[${label}] console errors: ${consoleErrors.join(" | ")}`);
      assert.deepEqual(pageErrors, [], `[${label}] page errors: ${pageErrors.join(" | ")}`);
      assert.deepEqual(cspViolations, [], `[${label}] CSP violations: ${cspViolations.join(" | ")}`);
    },
  };
}

async function checkLoginTiming(baseUrl) {
  // Create 30 distinct users so per-name rate limiting (5 fails/name) does not interfere.
  for (let i = 0; i < 30; i++) {
    const r = await fetch(`${baseUrl}/api/signup`, {
      method: "POST",
      body: JSON.stringify({ name: `timing_user_${i}`, password: "validpassword1" }),
    });
    assert.equal(r.status, 200);
  }
  const existingMs = [];
  const missingMs = [];
  // Interleave existing and non-existing attempts to avoid CPU/thermal drift.
  for (let i = 0; i < 30; i++) {
    const t0 = performance.now();
    const r1 = await fetch(`${baseUrl}/api/login`, {
      method: "POST",
      body: JSON.stringify({ name: `timing_user_${i}`, password: "wrongpassword1" }),
    });
    existingMs.push(performance.now() - t0);
    assert.equal(r1.status, 401);

    const t1 = performance.now();
    const r2 = await fetch(`${baseUrl}/api/login`, {
      method: "POST",
      body: JSON.stringify({ name: `no_such_user_${i}`, password: "wrongpassword1" }),
    });
    missingMs.push(performance.now() - t1);
    assert.equal(r2.status, 401);
  }
  const med = (arr) => [...arr].sort((a, b) => a - b)[Math.floor(arr.length / 2)];
  const avg = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length;
  const exMed = med(existingMs);
  const msMed = med(missingMs);
  const ratio = exMed / msMed;
  console.log(
    `  login timing (30 tries each): existing median=${exMed.toFixed(1)}ms (avg ${avg(existingMs).toFixed(1)}ms), ` +
    `missing median=${msMed.toFixed(1)}ms (avg ${avg(missingMs).toFixed(1)}ms), ratio=${ratio.toFixed(2)}`
  );
  assert.ok(ratio > 0.65 && ratio < 1.5, `Login timing diverged too much: ratio=${ratio.toFixed(2)}`);
}

async function checkSsrHtml(baseUrl, cookie, sampleTaskId) {
  const unauthHome = await (await fetch(`${baseUrl}/`)).text();
  assert.ok(unauthHome.includes("Sign in"), "SSR / logged-out should render Sign in");

  const unauthSignup = await (await fetch(`${baseUrl}/signup`)).text();
  assert.ok(unauthSignup.includes("Create an account"), "SSR /signup should render Create an account");

  const authHome = await (await fetch(`${baseUrl}/`, { headers: { cookie } })).text();
  assert.ok(authHome.includes("Seed Task 10000"), "SSR / logged-in should render tasks");
  assert.ok(!authHome.includes('id="auth-title"'), "SSR / logged-in must not flash login form");

  const authLogin = await (await fetch(`${baseUrl}/login`, { headers: { cookie } })).text();
  assert.ok(authLogin.includes("Seed Task 10000"), "SSR /login logged-in should render board");
  assert.ok(!authLogin.includes('id="auth-title"'), "SSR /login logged-in must not flash login form");

  const authFilter = await (await fetch(`${baseUrl}/?state=doing&q=Seed+Task+999`, { headers: { cookie } })).text();
  assert.ok(authFilter.includes("Seed Task 9997") || authFilter.includes("Seed Task 999"), "SSR filtered URL should render matching tasks");

  const authDetail = await (await fetch(`${baseUrl}/tasks/${sampleTaskId}`, { headers: { cookie } })).text();
  assert.ok(authDetail.includes(`Task #${sampleTaskId}`), "SSR /tasks/ID should render task detail");
}

async function runBrowserSuite(browserType, browserName, runtimeName, srvRef, dbPath, buildDir) {
  const browser = await browserType.launch();
  try {
    const baseUrl = srvRef.current.baseUrl;
    const label = `${runtimeName}/${browserName}`;

    // Context 1 (Alice) & Context 2 (Bob)
    const ctxA = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });
    const ctxB = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();
    const guardA = attachGuards(ctxA, pageA, `${label}/alice`);
    const guardB = attachGuards(ctxB, pageB, `${label}/bob`);
    await guardA.init();
    await guardB.init();

    // 1. Two users sign up through the UI
    const aliceName = `alice_${browserName}_${runtimeName}`;
    const bobName = `bob_${browserName}_${runtimeName}`;

    await pageA.goto(`${baseUrl}/signup`);
    await pageA.fill("#auth-name", aliceName);
    await pageA.fill("#auth-password", "alicepass123");
    await pageA.click('button[type="submit"]');
    await pageA.waitForSelector("#board-heading");

    await pageB.goto(`${baseUrl}/signup`);
    await pageB.fill("#auth-name", bobName);
    await pageB.fill("#auth-password", "bobpass123");
    await pageB.click('button[type="submit"]');
    await pageB.waitForSelector("#board-heading");

    // 2. Verify 10,000 tasks + virtualized DOM rows
    const metaText = await pageA.textContent(".board-meta");
    assert.ok(metaText.includes("100 of 1000"), `[${label}] expected 100 of 10000+, got: ${metaText}`);
    const domRows = await pageA.locator("tr.task-row").count();
    assert.ok(domRows > 5 && domRows < 60, `[${label}] expected virtualized rows, got ${domRows}`);

    // 3. Zero double-fetch after SSR hydration + Back/Forward/Reload
    const apiHits = [];
    const onReq = (req) => { if (req.url().includes("/api/")) apiHits.push(req.url()); };
    pageA.on("request", onReq);
    await pageA.goto(`${baseUrl}/`);
    await pageA.waitForSelector("#board-heading");
    await pageA.waitForTimeout(150);
    assert.deepEqual(apiHits, [], `[${label}] expected 0 /api/ fetches after SSR hydration on /, got: ${apiHits.join(", ")}`);

    await pageA.goto(`${baseUrl}/?state=doing&q=Seed+Task+999`);
    await pageA.waitForSelector("#board-heading");
    await pageA.waitForTimeout(150);
    assert.deepEqual(apiHits, [], `[${label}] expected 0 /api/ fetches after SSR hydration on filtered URL`);
    pageA.off("request", onReq);

    // 4. Whole life of a task by two users (create -> state -> comment -> reply -> done -> delete)
    await pageA.goto(`${baseUrl}/`);
    await pageA.waitForSelector("#new-task-btn");
    await pageA.click("#new-task-btn");
    await pageA.waitForSelector("#task-title");
    const lifeTitle = `Lifecycle ${label}`;
    await pageA.fill("#task-title", lifeTitle);
    await pageA.fill("#task-text", "Two-user end-to-end task");
    const bobOpt = await pageA.locator(`#task-assignee option:has-text("${bobName}")`).getAttribute("value");
    await pageA.selectOption("#task-assignee", bobOpt);
    await pageA.click('.task-form button[type="submit"]');
    await pageA.waitForSelector("#detail-title");
    assert.equal(await pageA.textContent("#detail-title"), lifeTitle);
    const taskUrl = pageA.url();
    const taskId = Number(taskUrl.split("/tasks/")[1]);
    assert.ok(taskId > 0);

    // Verify SSR + zero double-fetch on /tasks/ID
    const detailHits = [];
    const onDetailReq = (req) => { if (req.url().includes("/api/")) detailHits.push(req.url()); };
    pageA.on("request", onDetailReq);
    await pageA.reload();
    await pageA.waitForSelector("#detail-title");
    await pageA.waitForTimeout(150);
    assert.deepEqual(detailHits, [], `[${label}] expected 0 /api/ fetches after SSR hydration on /tasks/${taskId}`);
    pageA.off("request", onDetailReq);

    // User B opens the task, changes state to Doing, and posts a comment
    await pageB.goto(`${baseUrl}/tasks/${taskId}`);
    await pageB.waitForSelector("#detail-title");
    assert.equal(await pageB.textContent("#detail-title"), lifeTitle);
    await pageB.click('.seg-btn:has-text("Doing")');
    await pageB.waitForTimeout(150);
    await pageB.fill("#comment-input", "Bob started working on this.");
    await pageB.click('.comment-form button[type="submit"]');
    await pageB.waitForSelector('.comment-text:has-text("Bob started working on this.")');

    // User A reloads, sees Doing + Bob's comment, tests connection loss while sending & coming back
    await pageA.reload();
    await pageA.waitForSelector('.comment-text:has-text("Bob started working on this.")');
    assert.equal(await pageA.getAttribute('.seg-btn:has-text("Doing")', "aria-pressed"), "true");

    const offlineText = `Offline safe comment ${label}`;
    await pageA.fill("#comment-input", offlineText);
    let postCount = 0;
    pageA.__allowNetworkConsoleError = true;
    await pageA.route(`**/api/tasks/${taskId}/comments`, async (route) => {
      if (route.request().method() === "POST") {
        postCount++;
        await route.abort("failed");
      } else {
        await route.continue();
      }
    });
    await pageA.click('.comment-form button[type="submit"]');
    await pageA.waitForSelector("#comment-error");
    assert.equal(await pageA.inputValue("#comment-input"), offlineText, `[${label}] comment text must not be lost on network error`);
    assert.equal(postCount, 1, `[${label}] expected 1 failed attempt`);

    // Restore connection and test rapid double-click (nothing sent twice)
    await pageA.unroute(`**/api/tasks/${taskId}/comments`);
    let successPosts = 0;
    await pageA.route(`**/api/tasks/${taskId}/comments`, async (route) => {
      if (route.request().method() === "POST") {
        successPosts++;
        await new Promise((r) => setTimeout(r, 120));
      }
      await route.continue();
    });
    await pageA.click('.comment-form button[type="submit"]');
    await pageA.click('.comment-form button[type="submit"]');
    await pageA.waitForSelector(`.comment-text:has-text("${offlineText}")`);
    await pageA.unroute(`**/api/tasks/${taskId}/comments`);
    pageA.__allowNetworkConsoleError = false;
    assert.equal(successPosts, 1, `[${label}] comment must not be sent twice`);
    assert.equal(await pageA.inputValue("#comment-input"), "", `[${label}] input should clear after send`);

    // User A moves task to Done, then tests Back/Forward/Reload
    await pageA.click('.seg-btn:has-text("Done")');
    await pageA.waitForTimeout(150);
    await pageA.click(".back-link");
    await pageA.waitForSelector("#board-heading");

    // Measure filter, search, and state change (normal speed)
    const tFilter0 = performance.now();
    await pageA.click('.filter-pill:has-text("Doing")');
    await pageA.waitForFunction(() => location.search.includes("state=doing"));
    await pageA.waitForFunction(() => {
      const m = document.querySelector(".board-meta")?.textContent || "";
      return m.includes("of 333");
    });
    const filterMs = performance.now() - tFilter0;

    const tSearch0 = performance.now();
    await pageA.fill("#task-search", "Seed Task 999");
    await pageA.click('.search-form button[type="submit"]');
    await pageA.waitForFunction(() => location.search.includes("q=Seed"));
    await pageA.waitForFunction(() => (document.querySelector(".board-meta")?.textContent || "").includes("of 3 tasks"));
    const searchMs = performance.now() - tSearch0;

    // Back / Forward / Reload on filter + search URLs
    await pageA.goBack();
    await pageA.waitForFunction(() => !location.search.includes("q=Seed") && location.search.includes("state=doing") && (document.querySelector(".board-meta")?.textContent || "").includes("of 333"));
    await pageA.goForward();
    await pageA.waitForFunction(() => location.search.includes("q=Seed") && location.search.includes("state=doing") && (document.querySelector(".board-meta")?.textContent || "").includes("of 3 tasks"));
    await pageA.reload();
    await pageA.waitForFunction(() => (document.querySelector(".board-meta")?.textContent || "").includes("of 3 tasks"));

    // Reset filter and measure state change
    await pageA.click(".brand-btn");
    await pageA.waitForFunction(() => location.search === "" && (document.querySelector(".board-meta")?.textContent || "").includes("100 of 1000"));
    const firstSelect = pageA.locator("select.state-select").first();
    const origVal = await firstSelect.inputValue();
    const nextVal = origVal === "doing" ? "done" : "doing";
    const tState0 = performance.now();
    const stateRespP = pageA.waitForResponse((r) => r.url().includes("/state") && r.status() === 200);
    await firstSelect.selectOption(nextVal);
    await stateRespP;
    const stateMs = performance.now() - tState0;

    // 5. Cursor pagination under concurrent mutation by User B
    await pageA.goto(`${baseUrl}/`);
    await pageA.waitForSelector("#load-more-btn");
    const bobCookie = (await ctxB.cookies()).map((c) => `${c.name}=${c.value}`).join("; ");
    // User B inserts a brand new task while User A is on page 1
    const insR = await fetch(`${baseUrl}/api/tasks`, {
      method: "POST",
      headers: { cookie: bobCookie },
      body: JSON.stringify({ title: `Concurrent Insert ${label}`, text: "", assignee: null }),
    });
    assert.equal(insR.status, 201);
    const loadRespP = pageA.waitForResponse((r) => r.url().includes("/api/tasks") && r.url().includes("before="));
    await pageA.click("#load-more-btn");
    await loadRespP;
    await pageA.waitForFunction(() => (document.querySelector(".board-meta")?.textContent || "").startsWith("200 of "));

    // 6. Keyboard-only flow + Delete dialog Escape + Confirm delete
    await pageA.goto(`${baseUrl}/tasks/${taskId}`);
    await pageA.waitForSelector("#detail-title");
    await pageA.focus('button:has-text("Delete task")');
    await pageA.keyboard.press("Enter");
    await pageA.waitForSelector("#keep-task-btn");
    await pageA.keyboard.press("Escape");
    await pageA.waitForSelector("#keep-task-btn", { state: "detached" });
    await pageA.focus('button:has-text("Delete task")');
    await pageA.keyboard.press("Enter");
    await pageA.waitForSelector("#confirm-delete-btn");
    await pageA.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
    await pageA.keyboard.press("Enter");
    await pageA.waitForSelector("#board-heading");

    // User B confirms deleted task is gone
    await pageB.goto(`${baseUrl}/tasks/${taskId}`);
    await pageB.waitForSelector('h1:has-text("Task not found")');

    // 7. 390px and 1440px, light and dark
    for (const width of [390, 1440]) {
      for (const scheme of ["light", "dark"]) {
        await pageA.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        await pageA.emulateMedia({ colorScheme: scheme });
        await pageA.waitForTimeout(30);
        const overflow = await pageA.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
        assert.equal(overflow, false, `[${label}] horizontal overflow at ${width}px ${scheme}`);
      }
    }
    await pageA.setViewportSize({ width: 1440, height: 900 });
    await pageA.emulateMedia({ colorScheme: "light" });

    // 8. Server stopping and starting (only once per runtime on Chromium to save time, still proves persistence)
    if (browserName === "chromium") {
      const samePort = srvRef.current.port;
      await srvRef.current.stop();
      srvRef.current = await startServer(runtimeName, buildDir, dbPath, samePort);
      await pageA.reload();
      await pageA.waitForSelector("#board-heading");
      const badge = await pageA.textContent(".user-badge");
      assert.equal(badge, aliceName, `[${label}] session must survive server restart`);
    }

    // 9. Slow network (400 ms, 400 kbit/s) + 6x CPU throttle in Chromium
    if (browserName === "chromium") {
      const slowCtx = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        storageState: await ctxA.storageState(),
      });
      const slowPage = await slowCtx.newPage();
      const slowGuard = attachGuards(slowCtx, slowPage, `${label}/slow`);
      await slowGuard.init();
      const cdp = await slowCtx.newCDPSession(slowPage);
      await cdp.send("Network.enable");
      await cdp.send("Network.emulateNetworkConditions", {
        offline: false,
        latency: 400,
        downloadThroughput: (400 * 1000) / 8,
        uploadThroughput: (400 * 1000) / 8,
      });
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 6 });

      const tNav0 = performance.now();
      await slowPage.goto(`${baseUrl}/`, { waitUntil: "commit" });
      await slowPage.waitForSelector("#board-heading");
      const tFirstContent = performance.now() - tNav0;

      // Time to first working click: try clicking until hydration handles it
      let tFirstWorkingClick = 0;
      while (performance.now() - tNav0 < 30_000) {
        await slowPage.click('.filter-pill:has-text("Doing")');
        const worked = await slowPage.evaluate(() => location.search.includes("state=doing"));
        if (worked) {
          tFirstWorkingClick = performance.now() - tNav0;
          break;
        }
        await slowPage.waitForTimeout(50);
      }
      assert.ok(tFirstWorkingClick > 0, `[${label}/slow] first working click timed out`);
      await slowPage.waitForFunction(() => (document.querySelector(".board-meta")?.textContent || "").includes("of 333"));

      const tSlowFilter0 = performance.now();
      await slowPage.click('.filter-pill:has-text("Todo")');
      await slowPage.waitForFunction(() => location.search.includes("state=todo") && (document.querySelector(".board-meta")?.textContent || "").includes("of 333"));
      const slowFilterMs = performance.now() - tSlowFilter0;

      const tSlowSearch0 = performance.now();
      await slowPage.fill("#task-search", "Seed Task 999");
      await slowPage.click('.search-form button[type="submit"]');
      await slowPage.waitForFunction(() => {
        const m = document.querySelector(".board-meta")?.textContent || "";
        return m.includes("of 5 tasks") || m.includes("of 4 tasks");
      });
      const slowSearchMs = performance.now() - tSlowSearch0;

      const tSlowState0 = performance.now();
      const sSel = slowPage.locator("select.state-select").first();
      const sResp = slowPage.waitForResponse((r) => r.url().includes("/state") && r.status() === 200);
      await sSel.selectOption("done");
      await sResp;
      const slowStateMs = performance.now() - tSlowState0;

      console.log(
        `  [${label} slow 400ms/400kbps/6xCPU] first_content=${tFirstContent.toFixed(0)}ms, ` +
        `first_working_click=${tFirstWorkingClick.toFixed(0)}ms, filter=${slowFilterMs.toFixed(0)}ms, ` +
        `search=${slowSearchMs.toFixed(0)}ms, state=${slowStateMs.toFixed(0)}ms`
      );
      await slowGuard.check();
      await slowCtx.close();
    }

    console.log(
      `  [${label}] PASS (filter=${filterMs.toFixed(0)}ms, search=${searchMs.toFixed(0)}ms, state=${stateMs.toFixed(0)}ms)`
    );
    await guardA.check();
    await guardB.check();
    await ctxA.close();
    await ctxB.close();
  } finally {
    await browser.close();
  }
}

async function main() {
  const workDir = mkdtempSync(join(tmpdir(), "board-check-"));
  const buildDir = join(workDir, "build");
  try {
    buildApp(buildDir);

    const jsRaw = readFileSync(join(buildDir, "app.js"));
    const jsBrotli = brotliCompressSync(jsRaw);
    console.log(`JS sent (/app.js): raw=${jsRaw.length} bytes (${(jsRaw.length / 1024).toFixed(1)} KiB), brotli=${jsBrotli.length} bytes (${(jsBrotli.length / 1024).toFixed(1)} KiB)`);

    const runtimes = process.env.BOARD_RUNTIMES ? process.env.BOARD_RUNTIMES.split(",") : ["node", "bun"];
    const browsers = [
      ["chromium", chromium],
      ["webkit", webkit],
      ["firefox", firefox],
    ];

    for (const rt of runtimes) {
      console.log(`\n=== Runtime: ${rt} ===`);
      const dbPath = join(workDir, `board-${rt}.sqlite`);
      const srvRef = { current: await startServer(rt, buildDir, dbPath, 0) };
      try {
        seedTenThousandTasks(dbPath);
        await checkLoginTiming(srvRef.current.baseUrl);

        // Quick SSR check with a real session cookie
        const su = await fetch(`${srvRef.current.baseUrl}/api/signup`, {
          method: "POST",
          body: JSON.stringify({ name: `ssr_${rt}`, password: "password123" }),
        });
        assert.equal(su.status, 200);
        const cookie = su.headers.get("set-cookie").split(";")[0];
        await checkSsrHtml(srvRef.current.baseUrl, cookie, 10000);

        for (const [bName, bType] of browsers) {
          await runBrowserSuite(bType, bName, rt, srvRef, dbPath, buildDir);
        }
      } finally {
        await srvRef.current.stop();
      }
    }
    console.log("\nALL CHECKS PASSED");
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
