import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { cp, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stateIn } from "./html.js";
import { createDevPages, injectDevClient, urlToPath } from "./dev_pages.js";

const RUNTIME_DIR = resolve(dirname(fileURLToPath(import.meta.url)));

async function withServerDir(fn) {
  const root = await mkdtemp(join(tmpdir(), "bls-dev-pages-"));
  const serverDir = join(root, ".bls", "dev", "out", "server");
  await mkdir(join(serverDir, "modules", "pages"), { recursive: true });
  await mkdir(join(serverDir, "runtime"), { recursive: true });
  for (const name of await readdir(RUNTIME_DIR)) {
    if (!name.endsWith(".js") || name.endsWith(".test.js")) continue;
    await cp(join(RUNTIME_DIR, name), join(serverDir, "runtime", name));
  }
  try {
    return await fn({ root, serverDir });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function writeMod(serverDir, rel, code) {
  const full = join(serverDir, "modules", rel);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, code);
}

test("urlToPath normalizes URLs and rejects traversal or invalid encoding", () => {
  assert.equal(urlToPath("/"), "index.html");
  assert.equal(urlToPath("/?q=1#top"), "index.html");
  assert.equal(urlToPath("/index.html"), "index.html");
  assert.equal(urlToPath("/about"), "about/index.html");
  assert.equal(urlToPath("/about/"), "about/index.html");
  assert.equal(urlToPath("/about/index.html"), "about/index.html");
  assert.equal(urlToPath("/recipes/focaccia"), "recipes/focaccia/index.html");
  assert.equal(urlToPath("/recipes/a/b/"), "recipes/a/b/index.html");
  assert.equal(urlToPath("/recipes/hello%20world"), "recipes/hello world/index.html");
  assert.equal(urlToPath("/404.html"), "404.html");
  assert.equal(urlToPath("http://127.0.0.1:5173/about?x=1"), "about/index.html");
  assert.equal(urlToPath("/../secret"), null);
  assert.equal(urlToPath("/a/%2e%2e/b"), null);
  assert.equal(urlToPath("//double"), null);
  assert.equal(urlToPath("/%E0%A4%A"), null);
});

test("injectDevClient inserts script before islands or closing body tag", () => {
  const withIslands = '<!doctype html>\n<html><body><p>hi</p><script type="application/json" id="bls-islands">{}</script><script type="module" src="/islands/start.js"></script></body></html>\n';
  const out1 = injectDevClient(withIslands, "/@bls/client.js");
  const clientIdx = out1.indexOf('<script type="module" src="/@bls/client.js"></script>');
  const islandsIdx = out1.indexOf('<script type="application/json" id="bls-islands">');
  assert.ok(clientIdx > 0 && clientIdx < islandsIdx);

  const plain = "<!doctype html>\n<html><body><p>hi</p></body></html>\n";
  const out2 = injectDevClient(plain);
  assert.match(out2, /<p>hi<\/p><script type="module" src="\/@bls\/client\.js"><\/script><\/body>/);

  assert.equal(injectDevClient(plain, null), plain);
  assert.equal(injectDevClient(plain, ""), plain);
});

test("renders static pages, 404 fallback, and auto-discovers pages when omitted", async () => {
  await withServerDir(async ({ root, serverDir }) => {
    await writeMod(serverDir, "pages/index.js", `
      export function App() { return (out) => out.push("<h1>Home</h1>"); }
    `);
    await writeMod(serverDir, "pages/about.js", `
      export function App() { return (out) => out.push("<h1>About</h1>"); }
    `);
    await writeMod(serverDir, "pages/404.js", `
      export function App() { return (out) => out.push("<h1>Missing</h1>"); }
    `);

    const dev = createDevPages({ serverDir, cwd: root });
    try {
      const home = await dev.render("/");
      assert.equal(home.status, 200);
      assert.equal(home.file, "pages/index.blsx");
      assert.equal(home.route, "index");
      assert.match(home.html, /^<!doctype html>\n/);
      assert.match(home.html, /<h1>Home<\/h1>/);
      assert.match(home.html, /<script type="module" src="\/@bls\/client\.js"><\/script><\/body>/);
      assert.doesNotMatch(home.html, /bls-islands/);

      const homeHtml = await dev.render("/index.html");
      assert.equal(homeHtml.status, 200);
      assert.match(homeHtml.html, /<h1>Home<\/h1>/);

      for (const u of ["/about", "/about/", "/about/index.html", "/about?x=1"]) {
        const res = await dev.render(u);
        assert.equal(res.status, 200);
        assert.equal(res.file, "pages/about.blsx");
        assert.match(res.html, /<h1>About<\/h1>/);
      }

      const missing = await dev.render("/nope");
      assert.equal(missing.status, 404);
      assert.equal(missing.file, "pages/404.blsx");
      assert.match(missing.html, /<h1>Missing<\/h1>/);
      assert.match(missing.html, /\/@bls\/client\.js/);

      const direct404 = await dev.render("/404.html");
      assert.equal(direct404.status, 200);
      assert.match(direct404.html, /<h1>Missing<\/h1>/);
    } finally {
      await dev.close();
    }
  });
});

test("returns null for unmatched URL when no 404 page exists", async () => {
  await withServerDir(async ({ root, serverDir }) => {
    await writeMod(serverDir, "pages/index.js", `
      export function App() { return (out) => out.push("<p>ok</p>"); }
    `);
    const dev = createDevPages({ serverDir, cwd: root, pages: ["pages/index.blsx"] });
    try {
      assert.equal(await dev.render("/missing"), null);
      assert.equal(await dev.render("/../bad"), null);
    } finally {
      await dev.close();
    }
  });
});

test("renders dynamic routes with paths(), takesServices, nested slashes, and tag$ prop", async () => {
  await withServerDir(async ({ root, serverDir }) => {
    await writeFile(join(root, "slugs.txt"), "focaccia\nguides/sourdough\n");
    await writeMod(serverDir, "pages/recipes/[slug].js", `
      export async function paths(ctx) {
        const text = await ctx.std$Fs.read_text("slugs.txt");
        return text.trim().split("\\n");
      }
      paths.takesServices = true;
      export function App(_ctx, props) {
        return (out) => out.push("<article>" + props.slug + "</article>");
      }
    `);
    await writeMod(serverDir, "pages/tags/[tag].js", `
      export function paths() { return ["bread"]; }
      export function App(_ctx, props) {
        return (out) => out.push("<span>" + props.tag$ + "</span>");
      }
    `);

    const dev = createDevPages({
      serverDir,
      cwd: root,
      pages: ["pages/recipes/[slug].blsx", "pages/tags/[tag].blsx"],
    });
    try {
      const r1 = await dev.render("/recipes/focaccia");
      assert.equal(r1.status, 200);
      assert.equal(r1.file, "pages/recipes/[slug].blsx");
      assert.equal(r1.route, "recipes/focaccia");
      assert.match(r1.html, /<article>focaccia<\/article>/);

      const r2 = await dev.render("/recipes/guides/sourdough/");
      assert.equal(r2.status, 200);
      assert.equal(r2.route, "recipes/guides/sourdough");
      assert.match(r2.html, /<article>guides\/sourdough<\/article>/);

      const tag = await dev.render("/tags/bread");
      assert.equal(tag.status, 200);
      assert.match(tag.html, /<span>bread<\/span>/);

      assert.equal(await dev.render("/recipes/unknown"), null);
    } finally {
      await dev.close();
    }
  });
});

test("renders islands and async resources with dev client before island bootstrap", async () => {
  await withServerDir(async ({ root, serverDir }) => {
    await writeFile(join(root, "note.txt"), "fresh bread");
    await writeMod(serverDir, "pages/lab.js", `
      import { islandOut, resourceOut, suspenseOut } from "../../runtime/html.js";
      export function App(ctx) {
        return (out) => {
          const r = resourceOut(() => ctx.std$Fs.read_text("note.txt"));
          suspenseOut(out, (o) => {
            const v = r.get();
            o.push("<p>" + (v.tag ? v._0 : "") + "</p>");
          }, () => (o) => o.push("loading"));
          islandOut(out, "lab.blsx#Counter", "idle", (_c, p) => (o) => {
            const v = resourceOut(async () => "count:" + p.start).get();
            o.push("<button>" + (v.tag ? v._0 : "") + "</button>");
          }, ctx, { start: 7 });
        };
      }
    `);

    const dev = createDevPages({ serverDir, cwd: root, pages: ["pages/lab.blsx"] });
    try {
      const res = await dev.render("/lab");
      assert.equal(res.status, 200);
      assert.match(res.html, /<p>fresh bread<\/p>/);
      assert.match(res.html, /<button>count:7<\/button>/);
      const clientIdx = res.html.indexOf('<script type="module" src="/@bls/client.js"></script>');
      const islandsIdx = res.html.indexOf('<script type="application/json" id="bls-islands">');
      const startIdx = res.html.indexOf('<script type="module" src="/islands/start.js"></script>');
      assert.ok(clientIdx > 0 && clientIdx < islandsIdx && islandsIdx < startIdx);
      const payload = stateIn(res.html.match(/id="bls-islands">([^<]+)<\/script>/)[1]);
      assert.equal(payload.islands.length, 1);
      assert.equal(payload.islands[0].name, "lab.blsx#Counter");
      assert.equal(payload.islands[0].on, "idle");
      assert.equal(payload.islands[0].props.start, 7);
    } finally {
      await dev.close();
    }
  });
});

test("reports route collisions, invalid paths(), and Fail errors with status 500", async () => {
  await withServerDir(async ({ root, serverDir }) => {
    await writeMod(serverDir, "pages/a.js", `export function App() { return (o) => o.push("<p>a</p>"); }`);
    await writeMod(serverDir, "pages/a/index.js", `export function App() { return (o) => o.push("<p>b</p>"); }`);

    const dev1 = createDevPages({ serverDir, cwd: root, pages: ["pages/a.blsx", "pages/a/index.blsx"] });
    try {
      const res = await dev1.render("/a");
      assert.equal(res.status, 500);
      assert.match(res.error.message, /pages\/a\.blsx makes a\/index\.html too/);
      assert.match(res.html, /\/@bls\/client\.js/);
    } finally {
      await dev1.close();
    }

    await writeMod(serverDir, "pages/bad/[x].js", `
      export function paths() { return ["../up"]; }
      export function App(_c, p) { return (o) => o.push(p.x); }
    `);
    await writeMod(serverDir, "pages/boom.js", `
      import { Fail } from "../../runtime/core.js";
      export function App() { return () => { throw new Fail({ tag: 0, _0: "no-data" }); }; }
    `);
    const dev2 = createDevPages({ serverDir, cwd: root, pages: ["pages/bad/[x].blsx", "pages/boom.blsx"] });
    try {
      const badPath = await dev2.render("/bad/anything");
      assert.equal(badPath.status, 500);
      assert.match(badPath.error.message, /cannot be part of a URL/);

      const boom = await dev2.render("/boom");
      assert.equal(boom.status, 500);
      assert.equal(boom.file, "pages/boom.blsx");
      assert.match(boom.error.message, /failed with .*no-data/);
      assert.match(boom.html, /\/@bls\/client\.js/);
    } finally {
      await dev2.close();
    }
  });
});

test("uses fresh code after edits without restarting server and isolates console.log", async () => {
  await withServerDir(async ({ root, serverDir }) => {
    await writeMod(serverDir, "shared.js", `export const greeting = "v1";`);
    await writeMod(serverDir, "pages/index.js", `
      import { greeting } from "../shared.js";
      export function App() {
        return (out) => {
          console.log("user log should not break IPC");
          out.push("<p>" + greeting + "</p>");
        };
      }
    `);

    const dev = createDevPages({ serverDir, cwd: root, pages: ["pages/index.blsx"] });
    try {
      const r1 = await dev.render("/");
      assert.equal(r1.status, 200);
      assert.match(r1.html, /<p>v1<\/p>/);

      // Edit transitive dependency AND add a new page, then reload without creating a new server.
      await writeMod(serverDir, "shared.js", `export const greeting = "v2";`);
      await writeMod(serverDir, "pages/new.js", `
        export function App() { return (out) => out.push("<p>added</p>"); }
      `);
      await dev.reload(["pages/index.blsx", "pages/new.blsx"]);

      const [r2, r3] = await Promise.all([dev.render("/"), dev.render("/new")]);
      assert.equal(r2.status, 200);
      assert.match(r2.html, /<p>v2<\/p>/);
      assert.equal(r3.status, 200);
      assert.match(r3.html, /<p>added<\/p>/);
    } finally {
      await dev.close();
    }
  });
});

test("reloading while a render is in flight returns fresh output without hanging", async () => {
  await withServerDir(async ({ root, serverDir }) => {
    let arrived, release;
    const hit = new Promise((r) => { arrived = r; });
    const gate = new Promise((r) => { release = r; });
    const srv = createServer((_req, res) => {
      arrived();
      gate.then(() => { res.end("slow-v1"); });
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const { port } = srv.address();

    await writeMod(serverDir, "pages/index.js", `
      import { resourceOut } from "../../runtime/html.js";
      export function App() {
        return (out) => {
          const v = resourceOut(() => fetch("http://127.0.0.1:${port}/").then((r) => r.text())).get();
          out.push("<p>" + (v.tag ? v._0 : "") + "</p>");
        };
      }
    `);

    const dev = createDevPages({ serverDir, cwd: root, pages: ["pages/index.blsx"] });
    try {
      const first = dev.render("/");
      await hit;
      await writeMod(serverDir, "pages/index.js", `
        export function App() { return (out) => out.push("<p>fast-v2</p>"); }
      `);
      const reloaded = dev.reload();
      const second = dev.render("/");
      release();
      const [r1, r2] = await Promise.all([first, second]);
      await reloaded;
      assert.equal(r1.status, 200);
      assert.match(r1.html, /<p>(slow-v1|fast-v2)<\/p>/);
      assert.equal(r2.status, 200);
      assert.match(r2.html, /<p>fast-v2<\/p>/);
    } finally {
      release();
      await dev.close();
      await new Promise((r) => srv.close(r));
    }
  });
});

test("dev pages worker exits via grace timer when stdin closes during a hung render", async () => {
  await withServerDir(async ({ root, serverDir }) => {
    let hitResolve;
    const hit = new Promise((r) => { hitResolve = r; });
    const sockets = new Set();
    const srv = createServer((_req, _res) => { hitResolve(); });
    srv.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const { port } = srv.address();

    await writeMod(serverDir, "pages/hang.js", `
      import { resourceOut } from "../../runtime/html.js";
      export function App() {
        return (out) => {
          const v = resourceOut(() => fetch("http://127.0.0.1:${port}/").then((r) => r.text())).get();
          out.push("<p>" + (v.tag ? v._0 : "") + "</p>");
        };
      }
    `);

    const workerPath = join(RUNTIME_DIR, "dev_pages.js");
    const child = spawn(process.execPath, [workerPath, "--bls-dev-pages-worker"], {
      cwd: root,
      stdio: ["pipe", "ignore", "ignore", "pipe"],
      env: {
        ...process.env,
        BLS_DEV_PAGES_EXIT_GRACE_MS: "150",
        BLS_DEV_PAGES_CONFIG: JSON.stringify({
          serverDir,
          pages: ["pages/hang.blsx"],
          clientScript: "/@bls/client.js",
          islandScript: "/islands/start.js",
        }),
      },
    });
    const exited = new Promise((r) => child.once("exit", (code, signal) => r({ code, signal })));
    try {
      child.stdin.write(JSON.stringify({ id: 1, url: "/hang" }) + "\n");
      await hit;
      // Simulate parent dev_server dying: close stdin pipe while render is hung.
      child.stdin.end();
      const res = await Promise.race([
        exited,
        new Promise((_, rej) => setTimeout(() => rej(new Error("worker orphaned past grace period")), 7000)),
      ]);
      assert.equal(res.code, 0);
    } finally {
      try { child.kill("SIGKILL"); } catch {}
      for (const s of sockets) s.destroy();
      await new Promise((r) => srv.close(r));
    }
  });
});

