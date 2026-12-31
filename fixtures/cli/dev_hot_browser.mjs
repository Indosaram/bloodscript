// Multi-browser end-to-end test for hot refresh state preservation, lifecycle, error recovery,
// hydration, large lists, and memory stability in `bls dev`.
// Usage: node fixtures/cli/dev_hot_browser.mjs [--bls PATH] [--browser chromium|webkit|firefox|all]
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
  const child = spawn(blsBin, ["dev", "--host", "127.0.0.1", "--port", String(port)], {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });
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
async function until(page, fn, arg = undefined, timeout = 20000) {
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

// 1. DOM state, IME, forms/bind, if/match, children/slots/callbacks, services, root edit, CSS-only
async function testDomAndCore(browser, engine, step) {
  const workDir = await mkdtemp(join(tmpdir(), `bls-hot-dom-${engine}-`));
  await mkdir(join(workDir, "public"), { recursive: true });
  let hasVideo = false;
  let mediaServer = null;
  let videoSrcAttr = "";
  try {
    const ext = engine === "webkit" ? "mp4" : "webm";
    const mime = engine === "webkit" ? "video/mp4" : "video/webm";
    const clipPath = join(workDir, `public/clip.${ext}`);
    if (engine === "webkit") {
      execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=blue:s=32x32:d=4:r=10", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", clipPath], { stdio: "ignore" });
    } else {
      execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=blue:s=32x32:d=4:r=10", "-c:v", "libvpx", "-b:v", "10k", clipPath], { stdio: "ignore" });
    }
    const clipBuf = await readFile(clipPath);
    const mediaPort = await freePort();
    mediaServer = createHttpServer((req, res) => {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Accept-Ranges", "bytes");
      res.setHeader("Content-Type", mime);
      const range = req.headers.range;
      if (range) {
        const m = range.match(/bytes=(\d+)-(\d*)/);
        const start = m ? Number(m[1]) : 0;
        const end = m && m[2] ? Math.min(Number(m[2]), clipBuf.length - 1) : clipBuf.length - 1;
        res.writeHead(206, { "Content-Range": `bytes ${start}-${end}/${clipBuf.length}`, "Content-Length": end - start + 1 });
        res.end(clipBuf.subarray(start, end + 1));
      } else {
        res.writeHead(200, { "Content-Length": clipBuf.length });
        res.end(clipBuf);
      }
    });
    await new Promise((ok) => mediaServer.listen(mediaPort, "127.0.0.1", ok));
    videoSrcAttr = `http://127.0.0.1:${mediaPort}/clip.${ext}`;
    hasVideo = true;
  } catch {}

  await writeFile(join(workDir, "probe_fx.js"), `
window.__fxRuns = window.__fxRuns || [];
export function recordEffect(tag) {
  const el = document.querySelector("#fx-target");
  window.__fxRuns.push({ tag, connected: Boolean(el && el.isConnected), text: el?.textContent ?? null });
}
`);

  const childSrc = (ver, { insertBeforeInp = false, sigType = "str", className = "box v1" } = {}) => `
import { Clock, Dom } from "std/web"
extern module "./probe_fx.js" {
    fn recordEffect(tag: str) -> ()
}

export view Child() client needs { Clock, Dom } {
    signal count = 0
    ${sigType === "str" ? 'signal typed = "hello"' : "signal typed = 42"}
    signal ok = false
    signal pick = "a"
    effect {
        recordEffect("${ver}")
    }
    <div id="child-wrap" class="${className}">
        <style>{"@keyframes slide { from { transform: translateX(0px); } to { transform: translateX(200px); } } #anim-box { width: 20px; height: 20px; background: red; animation: slide 10s linear infinite; }"}</style>
        <span id="child-ver">${ver}</span>
        <span id="child-count">{count}</span>
        <button id="child-inc" on:click={fn() { count = count + 1 }}>+c</button>
        <span id="fx-target">fx-${ver}</span>
        ${insertBeforeInp ? '<h3 id="inserted-sibling">Inserted</h3>' : ""}
        <input id="bound-inp" bind:value={typed}/>
        <input id="uncontrolled-inp" value="defaultVal"/>
        <input id="ime-inp"/>
        <input id="chk-inp" type="checkbox" bind:checked={ok}/>
        <select id="sel-inp" bind:value={pick}><option value="a">A</option><option value="b">B</option></select>
        <p id="sel-text">Hello World From BloodScript</p>
        <div id="scroll-box" style="width:120px;height:80px;overflow:auto">
            <div style="width:400px;height:500px">tall content</div>
        </div>
        <details id="det"><summary id="det-sum">Toggle</summary><p>Details body</p></details>
        <div id="anim-box">anim</div>
        <video id="vid" src="${videoSrcAttr}" muted playsinline loop width="32" height="32"></video>
        <button id="set-title" on:click={fn() { Dom.set_title("t:${ver}:\${Clock.now_ms() > 0.0}") }}>title</button>
        <Portal target="#portal-host"><span class="portal-item">p-${ver}</span></Portal>
    </div>
}
`;

  const cardSrc = (ver) => `
export view Inner() {
    signal inner_n = 0
    <div id="inner-box">
        <span id="inner-ver">${ver}</span>
        <span id="inner-n">{inner_n}</span>
        <button id="inner-inc" on:click={fn() { inner_n = inner_n + 1 }}>+in</button>
    </div>
}

export view Card(header: ViewNode, footer: ViewNode, on_ping: Fn() -> (), children: ViewNode) {
    signal card_n = 0
    <section id="card-box">
        <span id="card-ver">${ver}</span>
        <span id="card-n">{card_n}</span>
        <button id="card-inc" on:click={fn() { card_n = card_n + 1 }}>+card</button>
        <button id="card-ping" on:click={on_ping}>ping</button>
        <div id="card-header">{header}</div>
        <div id="card-body">{children}</div>
        <div id="card-footer">{footer}</div>
    </section>
}
`;

  const branchSrc = (ver) => `
export view BranchA() {
    signal a = 0
    <div id="branch-a"><span>A:${ver}</span><span id="ba-n">{a}</span><button id="ba-inc" on:click={fn() { a = a + 1 }}>+a</button></div>
}
export view BranchB() {
    signal b = 0
    <div id="branch-b"><span>B:${ver}</span><span id="bb-n">{b}</span><button id="bb-inc" on:click={fn() { b = b + 1 }}>+b</button></div>
}
`;

  const appSrc = (ver) => `
import { Clock, Dom } from "std/web"
import { Child } from "./child.blsx"
import { Card, Inner } from "./card.blsx"
import { BranchA, BranchB } from "./branch.blsx"

export view App() client needs { Clock, Dom } {
    signal root_n = 0
    signal pings = 0
    signal flag = true
    signal mode = 0
    <main id="app-root" style="min-height: 2200px">
        <h1 id="root-ver">${ver}</h1>
        <span id="root-n">{root_n}</span>
        <button id="root-inc" on:click={fn() { root_n = root_n + 1 }}>+r</button>
        <span id="pings">{pings}</span>
        <button id="toggle-flag" on:click={fn() { flag = !flag }}>flag</button>
        <button id="next-mode" on:click={fn() { mode = (mode + 1) % 2 }}>mode</button>
        <div id="portal-host"></div>
        <Child/>
        <Card header={<h4 id="slot-h">H:${ver}</h4>} footer={<p id="slot-f">F:${ver}</p>} on_ping={fn() { pings = pings + 1 }}>
            <Inner/>
        </Card>
        <div id="if-host">{if flag { <BranchA/> } else { <BranchB/> }}</div>
        <div id="match-host">{match mode { 0 => <BranchA/>, _ => <BranchB/> }}</div>
    </main>
}
`;

  await writeFile(join(workDir, "child.blsx"), childSrc("v1"));
  await writeFile(join(workDir, "card.blsx"), cardSrc("v1"));
  await writeFile(join(workDir, "branch.blsx"), branchSrc("v1"));
  await writeFile(join(workDir, "app.blsx"), appSrc("root-v1"));

  const port = await freePort();
  const srv = startServer(workDir, port);
  try {
    const baseUrl = await srv.ready;
    const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
    const page = await context.newPage();
    const pageErrors = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));

    await page.goto(baseUrl);
    await until(page, () => document.querySelector("#child-ver")?.textContent === "v1");

    // Set up state across DOM and signals
    await page.click("#child-inc");
    await page.click("#child-inc");
    await page.click("#root-inc");
    await page.click("#card-inc");
    await page.click("#inner-inc");
    await page.click("#card-ping");
    await page.locator("#if-host #ba-inc").click();
    await page.click("#det-sum");
    await page.fill("#uncontrolled-inp", "");
    await page.fill("#bound-inp", "user-typed");
    await page.click("#chk-inp");
    await page.selectOption("#sel-inp", "b");

    // Video seek + play (event-driven, zero fixed sleeps)
    let vidBefore = { ok: false };
    if (hasVideo) {
      vidBefore = await page.evaluate(async () => {
        const v = document.querySelector("#vid");
        if (v.readyState < 1) {
          await new Promise((res) => {
            const t = setTimeout(res, 4000);
            v.addEventListener("loadedmetadata", () => { clearTimeout(t); res(); }, { once: true });
            v.addEventListener("error", () => { clearTimeout(t); res(); }, { once: true });
            v.load();
          });
        }
        if (v.readyState < 1) return { ok: false };
        await new Promise((res) => {
          const t = setTimeout(res, 3000);
          v.addEventListener("seeked", () => { clearTimeout(t); res(); }, { once: true });
          v.currentTime = 1.5;
        });
        v.playbackRate = 1.5;
        try { await v.play(); } catch {}
        return { ok: true, time: v.currentTime, paused: v.paused, rate: v.playbackRate };
      });
    }

    // Wait via rAF for CSS animation to advance >= 120ms
    const animBefore = await page.evaluate(() => new Promise((res) => {
      const el = document.querySelector("#anim-box");
      const check = () => {
        const a = el.getAnimations?.()[0];
        if (a && a.currentTime >= 120) res(a.currentTime);
        else requestAnimationFrame(check);
      };
      requestAnimationFrame(check);
    }));

    // Container scroll + non-input DOM text selection
    await page.evaluate(() => {
      window.__alive = 1;
      const box = document.querySelector("#scroll-box");
      box.scrollTop = 180;
      box.scrollLeft = 40;
      const p = document.querySelector("#sel-text");
      const range = document.createRange();
      range.setStart(p.firstChild, 2);
      range.setEnd(p.firstChild, 7);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      window.__fxRuns = [];
    });

    // Edit Child (v1 -> v2)
    await writeFile(join(workDir, "child.blsx"), childSrc("v2"));
    await until(page, () => document.querySelector("#child-ver")?.textContent === "v2");

    if (vidBefore.ok) {
      await page.evaluate(async () => {
        const v = document.querySelector("#vid");
        if (!v) return;
        if (v.readyState < 1) {
          await new Promise((res) => {
            const t = setTimeout(res, 4000);
            v.addEventListener("loadedmetadata", () => { clearTimeout(t); res(); }, { once: true });
          });
        }
        if (v.currentTime < 1.0) {
          await new Promise((res) => {
            const t = setTimeout(res, 3000);
            v.addEventListener("seeked", () => { clearTimeout(t); res(); }, { once: true });
          });
        }
      });
    }

    const afterV2 = await page.evaluate(() => {
      const anim = document.querySelector("#anim-box")?.getAnimations?.()[0];
      const v = document.querySelector("#vid");
      return {
        alive: window.__alive,
        count: document.querySelector("#child-count")?.textContent,
        detOpen: document.querySelector("#det")?.open,
        scrollTop: document.querySelector("#scroll-box")?.scrollTop,
        scrollLeft: document.querySelector("#scroll-box")?.scrollLeft,
        selText: window.getSelection()?.toString(),
        uncontrolled: document.querySelector("#uncontrolled-inp")?.value,
        animTime: anim ? anim.currentTime : null,
        vidTime: v?.currentTime,
        vidPaused: v?.paused,
        vidRate: v?.playbackRate,
        fxRuns: window.__fxRuns,
        portalCount: document.querySelectorAll("#portal-host .portal-item").length,
      };
    });

    assert.equal(afterV2.alive, 1);
    assert.equal(afterV2.count, "2");
    assert.equal(afterV2.detOpen, true, "open <details> must stay open");
    assert.equal(afterV2.scrollTop, 180);
    assert.equal(afterV2.scrollLeft, 40);
    assert.equal(afterV2.selText, "llo W", "DOM text selection must be preserved");
    assert.ok(afterV2.animTime !== null && afterV2.animTime >= animBefore - 20, `CSS animation reset: ${afterV2.animTime} < ${animBefore}`);
    if (vidBefore.ok) {
      assert.ok(afterV2.vidTime >= 1.2, `video currentTime reset: ${afterV2.vidTime}`);
      assert.equal(afterV2.vidRate, 1.5);
    }
    assert.equal(afterV2.uncontrolled, "");
    assert.equal(afterV2.fxRuns.length, 1);
    assert.equal(afterV2.fxRuns[0].connected, true);
    assert.equal(afterV2.fxRuns[0].text, "fx-v2", "effect must see connected new DOM");
    assert.equal(afterV2.portalCount, 1);
    step("1. DOM state (details, scroll, text selection, CSS anim, video, effect DOM)");

    // Focus + selection preserved when sibling inserted above #bound-inp
    await page.evaluate(() => {
      const inp = document.querySelector("#bound-inp");
      inp.focus();
      inp.setSelectionRange(1, 4);
    });
    await writeFile(join(workDir, "child.blsx"), childSrc("v3", { insertBeforeInp: true }));
    await until(page, () => document.querySelector("#child-ver")?.textContent === "v3");
    const afterSibling = await page.evaluate(() => ({
      activeId: document.activeElement?.id ?? null,
      start: document.activeElement?.selectionStart ?? null,
      end: document.activeElement?.selectionEnd ?? null,
    }));
    assert.equal(afterSibling.activeId, "bound-inp");
    assert.equal(afterSibling.start, 1);
    assert.equal(afterSibling.end, 4);
    step("2. focus & selection preserved across sibling insertion (#id match)");

    // Signal type change on bound input drops old string value
    await writeFile(join(workDir, "child.blsx"), childSrc("v4", { insertBeforeInp: true, sigType: "i32" }));
    await until(page, () => document.querySelector("#child-ver")?.textContent === "v4");
    assert.equal(await page.evaluate(() => document.querySelector("#bound-inp")?.value), "42");
    step("3. bound input resets cleanly on signal type change");

    // IME composition deferral (event-driven: wait for child.js?v= response, assert NOT replaced mid-composition, then compositionend)
    await page.evaluate(() => {
      const inp = document.querySelector("#ime-inp");
      inp.focus();
      inp.dispatchEvent(new CompositionEvent("compositionstart", { data: "한", bubbles: true }));
      inp.value = "한";
      window.__imeNodeBefore = inp;
    });
    const modFetched = page.waitForResponse((r) => r.url().includes("/modules/child.js?v=") && r.status() === 200);
    await writeFile(join(workDir, "child.blsx"), childSrc("v5", { insertBeforeInp: true, sigType: "i32" }));
    await modFetched;
    // Wait one animation frame after module response so hot.apply() has definitely run
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const midIme = await page.evaluate(() => ({
      ver: document.querySelector("#child-ver")?.textContent,
      sameNode: document.querySelector("#ime-inp") === window.__imeNodeBefore,
    }));
    assert.equal(midIme.ver, "v4", "hot reload must defer while IME is composing");
    assert.equal(midIme.sameNode, true, "composing input node must stay untouched");
    await page.evaluate(() => {
      const inp = document.querySelector("#ime-inp");
      inp.value = "한국";
      inp.dispatchEvent(new CompositionEvent("compositionend", { data: "한국", bubbles: true }));
    });
    await until(page, () => document.querySelector("#child-ver")?.textContent === "v5");
    assert.equal(await page.evaluate(() => document.querySelector("#ime-inp")?.value), "한국");
    step("4. IME composition deferred until compositionend");

    // Root view edit preserves window scroll, root & child DOM identity, Card/Inner/BranchA/pings signals
    await page.evaluate(() => {
      window.scrollTo(0, 450);
      window.__rootElBefore = document.querySelector("#app-root");
      window.__childElBefore = document.querySelector("#child-ver")?.parentElement;
    });
    const winYBefore = await page.evaluate(() => window.scrollY);
    await writeFile(join(workDir, "app.blsx"), appSrc("root-v2"));
    await until(page, () => document.querySelector("#root-ver")?.textContent === "root-v2");
    const afterRoot = await page.evaluate(() => ({
      y: window.scrollY,
      alive: window.__alive,
      sameRootEl: document.querySelector("#app-root") === window.__rootElBefore,
      sameChildEl: document.querySelector("#child-ver")?.parentElement === window.__childElBefore,
      rootN: document.querySelector("#root-n")?.textContent,
      cardN: document.querySelector("#card-n")?.textContent,
      innerN: document.querySelector("#inner-n")?.textContent,
      pings: document.querySelector("#pings")?.textContent,
      baN: document.querySelector("#if-host #ba-n")?.textContent,
    }));
    assert.equal(afterRoot.alive, 1);
    assert.equal(afterRoot.sameRootEl, true, "root element must be patched in place");
    assert.equal(afterRoot.sameChildEl, true, "unchanged child view must be reused in place");
    assert.ok(afterRoot.y >= winYBefore - 10, `window.scrollY dropped: ${winYBefore} -> ${afterRoot.y}`);
    assert.equal(afterRoot.rootN, "1");
    assert.equal(afterRoot.cardN, "1");
    assert.equal(afterRoot.innerN, "1");
    assert.equal(afterRoot.pings, "1");
    assert.equal(afterRoot.baN, "1");
    step("5. root view edit preserves window scroll & nested signals");

    // {if} and {match} drop state when branch switches and returns
    await page.click("#toggle-flag");
    await until(page, () => document.querySelector("#if-host #branch-b"));
    await page.click("#toggle-flag");
    await until(page, () => document.querySelector("#if-host #branch-a"));
    assert.equal(await page.evaluate(() => document.querySelector("#if-host #ba-n")?.textContent), "0");
    await page.click("#next-mode");
    await until(page, () => document.querySelector("#match-host #branch-b"));
    await page.locator("#match-host #bb-inc").click();
    await page.click("#next-mode");
    await until(page, () => document.querySelector("#match-host #branch-a"));
    assert.equal(await page.evaluate(() => document.querySelector("#match-host #ba-n")?.textContent), "0");
    step("6. {if} and {match} drop state on branch switch");

    // Card edit preserves Inner signal, slots, and callback
    await writeFile(join(workDir, "card.blsx"), cardSrc("v2"));
    await until(page, () => document.querySelector("#card-ver")?.textContent === "v2");
    await page.click("#card-ping");
    await until(page, () => document.querySelector("#pings")?.textContent === "2");
    assert.equal(await page.evaluate(() => document.querySelector("#inner-n")?.textContent), "1");
    assert.equal(await page.evaluate(() => document.querySelector("#slot-h")?.textContent), "H:root-v2");
    assert.equal(await page.evaluate(() => document.querySelector("#slot-f")?.textContent), "F:root-v2");
    step("7. children, slots, and parent callbacks");

    // Services (Clock, Dom) & CSS/class-only edit
    await page.click("#set-title");
    await until(page, () => document.title === "t:v5:true");
    await writeFile(join(workDir, "child.blsx"), childSrc("v5", { insertBeforeInp: true, sigType: "i32", className: "box v2" }));
    await until(page, () => document.querySelector("#child-wrap")?.className === "box v2");
    assert.equal(await page.evaluate(() => window.__alive), 1);
    assert.equal(await page.evaluate(() => document.querySelector("#child-count")?.textContent), "2");
    assert.deepEqual(pageErrors, []);
    step("8. services (Clock, Dom) & CSS/class-only edit");

    await context.close();
  } finally {
    await srv.stop();
    if (mediaServer) await new Promise((ok) => mediaServer.close(ok));
    await rm(workDir, { recursive: true, force: true });
  }
}

// 2. <Portal> child & <Show><Suspense> child signal preservation on parent edit
async function testPortalAndSuspense(browser, engine, step) {
  const workDir = await mkdtemp(join(tmpdir(), `bls-hot-portal-${engine}-`));
  await writeFile(join(workDir, "slow.js"), `
window.__pending = [];
export function loadSlow(tag) {
  return new Promise((resolve) => {
    if (window.__instant) { resolve("ok:" + tag); return; }
    window.__pending.push({ tag, resolve });
  });
}
`);
  await writeFile(join(workDir, "pchild.blsx"), `
export view PortalChild() {
    signal pc = 0
    <div id="pchild"><span id="pc-n">{pc}</span><button id="pc-inc" on:click={fn() { pc = pc + 1 }}>+p</button></div>
}
export view AsyncChild() {
    signal ac = 0
    <div id="achild"><span id="ac-n">{ac}</span><button id="ac-inc" on:click={fn() { ac = ac + 1 }}>+a</button></div>
}
`);
  const appSrc = (ver) => `
import { PortalChild, AsyncChild } from "./pchild.blsx"
extern module "./slow.js" { async fn loadSlow(tag: str) -> str }
export view App() {
    signal open = false
    resource data = loadSlow("${ver}")
    <main>
        <span id="aver">${ver}</span>
        <button id="open-btn" on:click={fn() { open = true }}>open</button>
        <div id="portal-target"></div>
        <Show when={open}>
            <Portal target="#portal-target"><PortalChild/></Portal>
            <Suspense fallback={<i id="afb">loading</i>}>
                <span id="adata">{data.get() ?? "none"}</span>
                <AsyncChild/>
            </Suspense>
        </Show>
    </main>
}
`;
  await writeFile(join(workDir, "app.blsx"), appSrc("v1"));
  const port = await freePort();
  const srv = startServer(workDir, port);
  try {
    const baseUrl = await srv.ready;
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(baseUrl);
    await until(page, () => document.querySelector("#aver")?.textContent === "v1");
    await page.evaluate(() => {
      window.__instant = true;
      for (const p of window.__pending) p.resolve("ok:" + p.tag);
      window.__pending = [];
    });
    await page.click("#open-btn");
    await until(page, () => document.querySelector("#pc-n") && document.querySelector("#ac-n"));
    await page.click("#pc-inc");
    await page.click("#pc-inc");
    await page.click("#ac-inc");
    await page.click("#ac-inc");
    await page.click("#ac-inc");

    await writeFile(join(workDir, "app.blsx"), appSrc("v2"));
    await until(page, () => document.querySelector("#aver")?.textContent === "v2");
    await until(page, () => document.querySelector("#pc-n") && document.querySelector("#ac-n"));
    assert.equal(await page.evaluate(() => document.querySelector("#pc-n")?.textContent), "2");
    assert.equal(await page.evaluate(() => document.querySelector("#ac-n")?.textContent), "3");
    assert.equal(await page.evaluate(() => document.querySelector("#adata")?.textContent), "ok:v2");
    step("9. <Portal> & <Show><Suspense> child signals preserved on parent edit");
    await context.close();
  } finally {
    await srv.stop();
    await rm(workDir, { recursive: true, force: true });
  }
}

// 3. View with an error in its first run (child & root) recovers on fix
async function testFirstRunErrors(browser, engine, step) {
  // Child first-run error
  const workDir = await mkdtemp(join(tmpdir(), `bls-hot-firsterr-${engine}-`));
  await writeFile(join(workDir, "broken_child.blsx"), `
export view BrokenChild() {
    let xs = [1]
    let boom = xs[5]
    <p id="fixed-child">child {boom}</p>
}
`);
  await writeFile(join(workDir, "app.blsx"), `
import { BrokenChild } from "./broken_child.blsx"
export view App() {
    <main id="app"><h1 id="hdr">Host</h1><BrokenChild/></main>
}
`);
  const port = await freePort();
  const srv = startServer(workDir, port);
  try {
    const baseUrl = await srv.ready;
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(baseUrl);
    await untilOverlay(page, true);
    await page.evaluate(() => { window.__alive = 1; });

    await writeFile(join(workDir, "broken_child.blsx"), `
export view BrokenChild() {
    <p id="fixed-child">child ok</p>
}
`);
    await untilOverlay(page, false);
    await until(page, () => document.querySelector("#fixed-child")?.textContent === "child ok");
    assert.equal(await page.evaluate(() => window.__alive), 1);
    assert.equal(await page.evaluate(() => document.querySelector("#hdr")?.textContent), "Host");
    await context.close();
  } finally {
    await srv.stop();
    await rm(workDir, { recursive: true, force: true });
  }

  // Root first-run error
  const workDir2 = await mkdtemp(join(tmpdir(), `bls-hot-rooterr-${engine}-`));
  await writeFile(join(workDir2, "app.blsx"), `
export view App() {
    let xs = [1]
    let boom = xs[5]
    <main id="fixed-root">root {boom}</main>
}
`);
  const port2 = await freePort();
  const srv2 = startServer(workDir2, port2);
  try {
    const baseUrl = await srv2.ready;
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(baseUrl);
    await untilOverlay(page, true);
    await page.evaluate(() => { window.__alive = 1; });

    await writeFile(join(workDir2, "app.blsx"), `
export view App() {
    <main id="fixed-root">root ok</main>
}
`);
    await untilOverlay(page, false);
    await until(page, () => document.querySelector("#fixed-root")?.textContent === "root ok");
    assert.equal(await page.evaluate(() => window.__alive), 1);
    await context.close();
  } finally {
    await srv2.stop();
    await rm(workDir2, { recursive: true, force: true });
  }
  step("10. first-run error in child and root views recovers on fix");
}

// 4. 200 edits: effects, event listeners, portals each run once
async function test200Edits(browser, engine, step) {
  const workDir = await mkdtemp(join(tmpdir(), `bls-hot-200-${engine}-`));
  await writeFile(join(workDir, "tracker.js"), `
window.__fxCount = 0;
window.__clickCount = 0;
window.__keyCount = 0;
export function onFx(v) { window.__fxCount++; window.__lastFx = v; }
export function onClick() { window.__clickCount++; }
export function onKey(k) { window.__keyCount++; }
`);
  const leafSrc = (n) => `
import { Event } from "std/web"
extern module "./tracker.js" {
    fn onFx(v: i32) -> ()
    fn onClick() -> ()
    fn onKey(k: str) -> ()
}
export view Leaf() {
    signal tick = 0
    effect { onFx(tick) }
    <div id="leaf200">
        <span id="lver">v${n}</span>
        <button id="ltick" on:click={fn() { tick = tick + 1
            onClick() }}>tick</button>
        <input id="lkey" on:keydown={fn(e: Event) { onKey(e.key()) }}/>
        <Portal target="#phost"><span class="p200">p${n}</span></Portal>
    </div>
}
`;
  await writeFile(join(workDir, "leaf.blsx"), leafSrc(0));
  await writeFile(join(workDir, "app.blsx"), `
import { Leaf } from "./leaf.blsx"
export view App() { <main><div id="phost"></div><Leaf/></main> }
`);
  const port = await freePort();
  const srv = startServer(workDir, port);
  try {
    const baseUrl = await srv.ready;
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(baseUrl);
    await until(page, () => document.querySelector("#lver")?.textContent === "v0");

    for (let i = 1; i <= 200; i++) {
      await writeFile(join(workDir, "leaf.blsx"), leafSrc(i));
      await until(page, (v) => document.querySelector("#lver")?.textContent === v, `v${i}`);
    }

    await page.evaluate(() => { window.__fxCount = 0; window.__clickCount = 0; window.__keyCount = 0; });
    await page.click("#ltick");
    await page.focus("#lkey");
    await page.keyboard.press("a");
    const counts = await page.evaluate(() => ({
      fx: window.__fxCount,
      click: window.__clickCount,
      key: window.__keyCount,
      portals: document.querySelectorAll("#phost .p200").length,
    }));
    assert.deepEqual(counts, { fx: 1, click: 1, key: 1, portals: 1 });
    step("11. 200 edits: effect, click, keydown, portal each run once");
    await context.close();
  } finally {
    await srv.stop();
    await rm(workDir, { recursive: true, force: true });
  }
}

// 5. <For row_height={32}> with 10,000 rows scroll preservation
async function test10kWindowed(browser, engine, step) {
  const workDir = await mkdtemp(join(tmpdir(), `bls-hot-10k-${engine}-`));
  await writeFile(join(workDir, "gen.js"), `
export function makeRows(n) { const out = []; for (let i = 0; i < n; i++) out.push(i); return out; }
`);
  await writeFile(join(workDir, "row.blsx"), `
export view BigRow(id: i32) {
    <div class="brow" data-id={id} style="height:32px;box-sizing:border-box">Row {id}</div>
}
`);
  const app10k = (ver) => `
import { BigRow } from "./row.blsx"
extern module "./gen.js" { fn makeRows(n: i32) -> List<i32> }
export view App() {
    signal rows = makeRows(10000)
    <main>
        <span id="wver">${ver}</span>
        <div id="wbox" style="height:320px;overflow-y:auto">
            <For each={rows} key={fn(x: i32) -> i32 { x }} row_height={32}>
                {fn(x: i32) -> ViewNode { <BigRow id={x}/> }}
            </For>
        </div>
    </main>
}
`;
  await writeFile(join(workDir, "app.blsx"), app10k("v1"));
  const port = await freePort();
  const srv = startServer(workDir, port);
  try {
    const baseUrl = await srv.ready;
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(baseUrl);
    await until(page, () => document.querySelectorAll("#wbox .brow").length > 0);
    await page.evaluate(() => { document.querySelector("#wbox").scrollTop = 16000; });
    await until(page, () => document.querySelector('#wbox .brow[data-id="500"]'));

    await writeFile(join(workDir, "app.blsx"), app10k("v2"));
    await until(page, () => document.querySelector("#wver")?.textContent === "v2");
    await until(page, () => document.querySelector('#wbox .brow[data-id="500"]'));
    const scrollTop = await page.evaluate(() => document.querySelector("#wbox")?.scrollTop);
    assert.ok(scrollTop >= 15900, `10k windowed scrollTop lost: ${scrollTop}`);
    step("12. 10,000-row <For row_height> scroll preserved on parent edit");
    await context.close();
  } finally {
    await srv.stop();
    await rm(workDir, { recursive: true, force: true });
  }
}

// 6. Server-rendered & hydrated page (root, single child, fragment child) hot-reloading in place
async function testHydratedHot(browser, engine, step) {
  const htmlPage = `<!doctype html><html><body>
<div id="app"><main id="h-app"><span id="ha-ver">v1</span><span id="ha-n">0</span><button id="ha-inc">+a</button><div id="sc-host"><div id="sc-box"><span id="sc-ver">v1</span><span id="sc-n">0</span><button id="sc-inc">+s</button></div></div><div id="frag-host"><span id="fc-ver">v1</span><span id="fc-n">0</span><button id="fc-inc">+f</button></div></main></div>
<script id="app-state" type="application/json">{"now":1000,"props":{}}<\/script>
<script type="module">
import * as $ from "/runtime/ui.js";
import * as $hyd from "/runtime/hydrate.js";
import * as $hot from "/runtime/hot.js";
import { browserServices } from "/runtime/services.js";

const ctx = browserServices();
function reg(ver) {
  const SingleChild = $hot.view("hyd.blsx#SingleChild", function SingleChild() {
    const sc = $hot.signal("sc", () => 0, "i32");
    const tpl = $.template('<div id="sc-box"><span id="sc-ver">' + ver + '</span><span id="sc-n"> </span><button id="sc-inc">+s</button></div>', true);
    return (parent, before) => {
      const el = $.open(tpl);
      const t = $.textIn(el.children[1]);
      $.render(() => $.text(t, sc.get()));
      $.on(el.children[2], "click", () => sc.set(sc.get() + 1));
      return $.close(el, el, parent, before);
    };
  });
  const FragChild = $hot.view("hyd.blsx#FragChild", function FragChild() {
    const fc = $hot.signal("fc", () => 0, "i32");
    const t1 = $.template('<span id="fc-ver">' + ver + '</span>', true);
    const t2 = $.template('<span id="fc-n"> </span>', true);
    const t3 = $.template('<button id="fc-inc">+f</button>', true);
    return [
      (parent, before) => { const e = $.open(t1); return $.close(e, e, parent, before); },
      (parent, before) => { const e = $.open(t2); const t = $.textIn(e); $.render(() => $.text(t, fc.get())); return $.close(e, e, parent, before); },
      (parent, before) => { const e = $.open(t3); $.on(e, "click", () => fc.set(fc.get() + 1)); return $.close(e, e, parent, before); },
    ];
  });
  const App = $hot.view("hyd.blsx#App", function App() {
    const ha = $hot.signal("ha", () => 0, "i32");
    const tpl = $.template('<main id="h-app"><span id="ha-ver">' + ver + '</span><span id="ha-n"> </span><button id="ha-inc">+a</button><div id="sc-host"></div><div id="frag-host"></div></main>', true);
    return (parent, before) => {
      const el = $.open(tpl);
      const t = $.textIn(el.children[1]);
      $.render(() => $.text(t, ha.get()));
      $.on(el.children[2], "click", () => ha.set(ha.get() + 1));
      $.mount(el.children[3], null, SingleChild(ctx, {}));
      $.mount(el.children[4], null, FragChild(ctx, {}));
      return $.close(el, el, parent, before);
    };
  });
  return { App, SingleChild, FragChild };
}
const { App } = reg("v1");
const oldMain = document.querySelector("#h-app");
$hyd.hydrate(App, ctx);
window.__hydratedSame = document.querySelector("#h-app") === oldMain;
window.__hotEdit = (ver, which) => { reg(ver); return $hot.apply(which ? [which] : undefined); };
window.__ready = true;
<\/script></body></html>`;

  const srv = createHttpServer(async (req, res) => {
    if (req.url === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(htmlPage);
      return;
    }
    if (req.url.startsWith("/runtime/")) {
      const data = await readFile(join(repoRoot, req.url));
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
      res.end(data);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
  const { port } = srv.address();
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${port}/`);
    await page.waitForFunction(() => window.__ready === true);
    assert.equal(await page.evaluate(() => window.__hydratedSame), true);
    await page.click("#ha-inc");
    await page.click("#sc-inc");
    await page.click("#sc-inc");
    await page.click("#fc-inc");
    await page.click("#fc-inc");
    await page.click("#fc-inc");

    const rFrag = await page.evaluate(() => window.__hotEdit("v2", "hyd.blsx#FragChild"));
    assert.equal(rFrag.applied, 1);
    assert.equal(await page.evaluate(() => document.querySelector("#fc-ver")?.textContent), "v2");
    assert.equal(await page.evaluate(() => document.querySelector("#fc-n")?.textContent), "3");

    const rSingle = await page.evaluate(() => window.__hotEdit("v3", "hyd.blsx#SingleChild"));
    assert.equal(rSingle.applied, 1);
    assert.equal(await page.evaluate(() => document.querySelector("#sc-ver")?.textContent), "v3");
    assert.equal(await page.evaluate(() => document.querySelector("#sc-n")?.textContent), "2");

    const rApp = await page.evaluate(() => window.__hotEdit("v4", "hyd.blsx#App"));
    assert.equal(rApp.applied, 1);
    assert.equal(await page.evaluate(() => document.querySelector("#ha-ver")?.textContent), "v4");
    assert.equal(await page.evaluate(() => document.querySelector("#ha-n")?.textContent), "1");
    assert.equal(await page.evaluate(() => document.querySelector("#sc-n")?.textContent), "2");
    assert.equal(await page.evaluate(() => document.querySelector("#fc-n")?.textContent), "3");
    step("13. hydrated page (root, single child, fragment child) hot-reloads in place");
    await context.close();
  } finally {
    srv.close();
  }
}

// 7. Memory over 1,000 edits (Chromium CDP)
async function testMemory1000(browser, engine, step) {
  if (engine !== "chromium") {
    step("14. 1,000 edits memory (CDP skipped: Chromium-only)");
    return;
  }
  const workDir = await mkdtemp(join(tmpdir(), `bls-hot-mem-${engine}-`));
  await writeFile(join(workDir, "app.blsx"), `
export view App() {
    signal n = 0
    <main><span id="mver">v0</span><span id="mn">{n}</span></main>
}
`);
  const port = await freePort();
  const srv = startServer(workDir, port);
  try {
    const baseUrl = await srv.ready;
    const context = await browser.newContext();
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send("HeapProfiler.enable");
    await page.goto(baseUrl);
    await until(page, () => document.querySelector("#mver")?.textContent === "v0");

    const measure = async () => {
      await cdp.send("HeapProfiler.collectGarbage");
      const heap = await cdp.send("Runtime.getHeapUsage");
      const dom = await page.evaluate(() => document.querySelectorAll("*").length);
      return { heapMB: +(heap.usedSize / (1024 * 1024)).toFixed(2), dom };
    };
    const m0 = await measure();
    await page.evaluate(async () => {
      const hot = await import("/runtime/hot.js");
      const ui = await import("/runtime/ui.js");
      window.__runHotBatch = (from, to) => {
        for (let i = from; i <= to; i++) {
          const payload = "x".repeat(4096) + i;
          hot.view("app.blsx#App", function App() {
            const n = hot.signal("n", () => 0, "i32");
            ui.effect(() => { n.get(); });
            return (parent, before) => {
              const main = document.createElement("main");
              const s1 = document.createElement("span");
              s1.id = "mver";
              s1.textContent = "v" + i + ":" + payload.length;
              const s2 = document.createElement("span");
              s2.id = "mn";
              s2.textContent = String(n.get());
              main.append(s1, s2);
              return ui.close(main, main, parent, before);
            };
          });
          hot.apply();
        }
      };
    });
    await page.evaluate(() => window.__runHotBatch(1, 200));
    const m200 = await measure();
    await page.evaluate(() => window.__runHotBatch(201, 1000));
    const m1000 = await measure();
    const growth = +(m1000.heapMB - m200.heapMB).toFixed(2);
    assert.equal(m1000.dom, m0.dom, `DOM node count grew: ${m0.dom} -> ${m1000.dom}`);
    assert.ok(growth < 3.0, `heap grew ${growth}MB over 800 edits (${m200.heapMB}MB -> ${m1000.heapMB}MB)`);
    step(`14. 1,000 edits memory stable (m200=${m200.heapMB}MB, m1000=${m1000.heapMB}MB, growth=${growth}MB, dom=${m1000.dom})`);
    await cdp.detach();
    await context.close();
  } finally {
    await srv.stop();
    await rm(workDir, { recursive: true, force: true });
  }
}

for (const engine of browsers) {
  process.env.BLS_BROWSER = engine;
  const browser = await launch();
  const step = (name) => console.log(`[${engine}] ok: ${name}`);
  try {
    await testDomAndCore(browser, engine, step);
    await testPortalAndSuspense(browser, engine, step);
    await testFirstRunErrors(browser, engine, step);
    await test200Edits(browser, engine, step);
    await test10kWindowed(browser, engine, step);
    await testHydratedHot(browser, engine, step);
    await testMemory1000(browser, engine, step);
  } finally {
    await browser.close();
  }
  console.log(`ALL PASS (${engine})`);
}
