// Verifies that browser bundles include only needed services without losing any service
// needed by a hydrated view, a lazy/Suspense resource, an island, or a hot-refreshed module.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { launch } from "../../scripts/browser.mjs";

const bls = resolve("out/test-bls");

function startStaticServer(handlers) {
  return new Promise((done) => {
    const server = createServer(async (req, res) => {
      try {
        await handlers(req, res);
      } catch (e) {
        res.writeHead(500);
        res.end(String(e));
      }
    });
    server.listen(0, "127.0.0.1", () => done({ server, port: server.address().port }));
  });
}

const browser = await launch();
try {
  // 1. Hydrated app needing Clock + Dom (and NOT Http): bundle drops Http, hydration + click work.
  {
    const dir = mkdtempSync(join(tmpdir(), "bls-hyd-"));
    try {
      writeFileSync(
        join(dir, "app.blsx"),
        `import { Clock, Dom } from "std/web"
export view App() needs { Clock } client needs { Clock, Dom } {
    signal clicks = 0
    signal last = 0.0
    let rendered = Clock.now_ms()
    <main>
        <p id="rendered">{rendered}</p>
        <p id="clicks">{clicks}</p>
        <p id="last">{last}</p>
        <button id="go" on:click={fn() {
            clicks = clicks + 1
            last = Clock.now_ms()
            Dom.set_title("clicked-\${clicks}")
        }}>go</button>
    </main>
}
`,
      );
      execFileSync(bls, ["build", "app.blsx"], { cwd: dir, stdio: "pipe" });
      const bundle = readFileSync(join(dir, "out/app.js"), "utf8");
      assert.equal(bundle.includes("getSetCookie"), false, "hydrated app without Http must not bundle stdHttp");
      assert.equal(bundle.includes("AbortSignal"), false, "hydrated app without Http must not bundle AbortSignal");

      const { render } = await import(pathToFileURL(join(dir, "out/app.server.js")).href);
      const body = await render();
      const html = `<!doctype html><meta charset="utf-8"><title>init</title><div id="app">${body}</div><script type="module" src="/app.js"></script>`;
      const { server, port } = await startStaticServer((req, res) => {
        if (req.url === "/app.js") {
          res.writeHead(200, { "content-type": "application/javascript" });
          res.end(bundle);
          return;
        }
        res.writeHead(200, { "content-type": "text/html" });
        res.end(html);
      });
      try {
        const page = await browser.newPage();
        const errs = [];
        page.on("pageerror", (e) => errs.push(e.message));
        await page.goto(`http://127.0.0.1:${port}/`);
        await page.click("#go");
        await page.waitForFunction(() => document.title === "clicked-1");
        const last = Number(await page.textContent("#last"));
        assert.ok(last > 1_000_000_000_000, `expected Clock.now_ms() timestamp, got ${last}`);
        assert.deepEqual(errs, []);
        await page.close();
      } finally {
        server.close();
      }
      console.log("OK 1. Hydrated app (Clock + Dom, no Http): 0 bytes Http, hydration + click passed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 2. Lazily loaded Suspense + resource needing Http: bundle keeps Http and resolves in browser.
  {
    const dir = mkdtempSync(join(tmpdir(), "bls-lazy-"));
    try {
      writeFileSync(
        join(dir, "app.blsx"),
        `import { Http, HttpError } from "std/web"
async fn fetch_msg(n: i32) -> str needs { Http } fails HttpError {
    let r = await Http.get("/api/msg?n=\${n}")?
    r.body
}
export view App() needs { Http } client needs { Http } {
    signal round = 1
    resource msg = fetch_msg(round)
    <main>
        <Suspense fallback={<p id="status">loading</p>} error={<p id="status">err</p>}>
            <p id="status">{msg.get() ?? "none"}</p>
        </Suspense>
        <button id="reload" on:click={fn() { round = round + 1 }}>reload</button>
    </main>
}
`,
      );
      execFileSync(bls, ["build", "app.blsx"], { cwd: dir, stdio: "pipe" });
      const bundle = readFileSync(join(dir, "out/app.js"), "utf8");
      assert.equal(bundle.includes("getSetCookie"), true, "app with Http resource must keep stdHttp");

      let calls = 0;
      const { server, port } = await startStaticServer((req, res) => {
        if (req.url === "/app.js") {
          res.writeHead(200, { "content-type": "application/javascript" });
          res.end(bundle);
          return;
        }
        if (req.url.startsWith("/api/msg")) {
          calls += 1;
          res.writeHead(200, { "content-type": "text/plain" });
          res.end(`hello-${calls}`);
          return;
        }
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<!doctype html><meta charset="utf-8"><div id="app"></div><script type="module" src="/app.js"></script>`);
      });
      try {
        const page = await browser.newPage();
        const errs = [];
        page.on("pageerror", (e) => errs.push(e.message));
        await page.goto(`http://127.0.0.1:${port}/`);
        await page.waitForFunction(() => document.getElementById("status")?.textContent === "hello-1");
        await page.click("#reload");
        await page.waitForFunction(() => document.getElementById("status")?.textContent === "hello-2");
        assert.deepEqual(errs, []);
        await page.close();
      } finally {
        server.close();
      }
      console.log("OK 2. Lazy Suspense + resource (Http): Http retained and resolves on initial load + reload");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 3. Static site Island (on="load" and on="visible") needing Clock + Http: island receives services in browser.
  {
    const dir = mkdtempSync(join(tmpdir(), "bls-island-"));
    try {
      mkdirSync(join(dir, "pages"), { recursive: true });
      writeFileSync(
        join(dir, "widget.blsx"),
        `import { Clock, Http, HttpError } from "std/web"
async fn ping() -> str needs { Http } fails HttpError {
    let r = await Http.get("/api/ping")?
    r.body
}
export view Widget() needs { Clock } client needs { Clock, Http } {
    signal out = "idle"
    <section>
        <p id="island-out">{out}</p>
        <button id="island-btn" on:click={async fn() {
            let t = Clock.now_ms()
            let r = try { await ping()? } catch { _ => "fail" }
            let tag = if t > 0.0 { "ok" } else { "bad" }
            out = "\${r}:\${tag}"
        }}>ping</button>
    </section>
}
`,
      );
      writeFileSync(
        join(dir, "pages/index.blsx"),
        `import { Clock, Http } from "std/web"
import { Widget } from "../widget.blsx"
export view App() needs { Clock } client needs { Clock, Http } {
    <main>
        <h1>Site</h1>
        <Island on="visible"><Widget/></Island>
    </main>
}
`,
      );
      execFileSync(bls, ["build"], { cwd: dir, stdio: "pipe" });
      const siteDir = join(dir, "out/site");
      const { server, port } = await startStaticServer((req, res) => {
        if (req.url === "/api/ping") {
          res.writeHead(200, { "content-type": "text/plain" });
          res.end("pong");
          return;
        }
        const rel = req.url === "/" ? "index.html" : req.url.replace(/^\/+/, "");
        const ct = rel.endsWith(".js") ? "application/javascript" : "text/html";
        res.writeHead(200, { "content-type": ct });
        res.end(readFileSync(join(siteDir, rel)));
      });
      try {
        const page = await browser.newPage();
        const errs = [];
        page.on("pageerror", (e) => errs.push(e.message));
        await page.goto(`http://127.0.0.1:${port}/`);
        await page.waitForSelector("#island-btn");
        // Wait briefly for visible island hydration, then click until state updates.
        await page.waitForFunction(() => document.getElementById("island-out")?.textContent === "idle");
        for (let i = 0; i < 10; i++) {
          await page.click("#island-btn");
          const txt = await page.textContent("#island-out");
          if (txt === "pong:ok") break;
          await new Promise((r) => setTimeout(r, 100));
        }
        assert.equal(await page.textContent("#island-out"), "pong:ok");
        assert.deepEqual(errs, []);
        await page.close();
      } finally {
        server.close();
      }
      console.log("OK 3. Static site Island (on=visible, Clock + Http): lazy island received Clock and Http");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 4. Hot-refreshed module in `bls dev`: starts with 0 services, hot-edits to use Clock + Dom without reload.
  {
    const dir = mkdtempSync(join(tmpdir(), "bls-hot-"));
    try {
      const appFile = join(dir, "app.blsx");
      writeFileSync(
        appFile,
        `export view App() {
    signal count = 0
    <main>
        <p id="ver">v1:{count}</p>
        <button id="inc" on:click={fn() { count = count + 1 }}>+</button>
    </main>
}
`,
      );
      const devPort = await new Promise((ok, fail) => {
        const s = createServer();
        s.once("error", fail);
        s.listen(0, "127.0.0.1", () => {
          const { port } = s.address();
          s.close(() => ok(port));
        });
      });
      const dev = spawn(bls, ["dev", "--host", "127.0.0.1", "--port", String(devPort)], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
      let devOut = "";
      let devErr = "";
      const base = await new Promise((ready, failed) => {
        const onData = () => {
          const m = (devOut + devErr).match(/http:\/\/127\.0\.0\.1:\d+/);
          if (m) ready(m[0]);
        };
        dev.stdout.on("data", (d) => { devOut += d; onData(); });
        dev.stderr.on("data", (d) => { devErr += d; onData(); });
        dev.once("exit", (c) => failed(new Error(`bls dev exited ${c}: ${devOut}\n${devErr}`)));
      });
      try {
        const page = await browser.newPage();
        const errs = [];
        page.on("pageerror", (e) => errs.push(e.message));
        await page.goto(base + "/");
        await page.waitForFunction(() => document.getElementById("ver")?.textContent === "v1:0");
        await page.click("#inc");
        await page.waitForFunction(() => document.getElementById("ver")?.textContent === "v1:1");

        // Edit app.blsx to introduce Clock + Dom services that were not needed initially.
        writeFileSync(
          appFile,
          `import { Clock, Dom } from "std/web"
export view App() client needs { Clock, Dom } {
    signal count = 0
    <main>
        <p id="ver">v2:{count}</p>
        <button id="use" on:click={fn() {
            let t = Clock.now_ms()
            if t > 0.0 { Dom.set_title("hot-ok-\${count}") }
        }}>use</button>
    </main>
}
`,
        );
        await page.waitForFunction(() => document.getElementById("ver")?.textContent === "v2:1", { timeout: 10000 });
        await page.click("#use");
        await page.waitForFunction(() => document.title === "hot-ok-1", { timeout: 5000 });
        assert.deepEqual(errs, []);
        await page.close();
      } finally {
        dev.kill("SIGTERM");
        await new Promise((r) => dev.once("exit", r));
      }
      console.log("OK 4. Hot-refreshed module (0 services -> Clock + Dom): preserved state and services worked");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
} finally {
  await browser.close();
}
