import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { cacheControlOf, decodeSafePath, isHashedName, isServerPath, startServer } from "./serve.js";

const SERVE_PATH = fileURLToPath(new URL("./serve.js", import.meta.url));

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "bls-serve-test-"));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

function rawReq(port, path, { method = "GET", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("serves out/site with clean URLs and custom 404.html", async () => {
  await withTempDir(async (dir) => {
    await mkdir(join(dir, "site/about"), { recursive: true });
    await writeFile(join(dir, "site/index.html"), "<h1>home</h1>");
    await writeFile(join(dir, "site/about/index.html"), "<h1>about</h1>");
    await writeFile(join(dir, "site/guide.html"), "<h1>guide</h1>");
    await writeFile(join(dir, "site/404.html"), "<h1>missing</h1>");

    const srv = await startServer({ dir, port: 0 });
    try {
      const home = await rawReq(srv.port, "/");
      assert.equal(home.status, 200);
      assert.equal(home.body.toString(), "<h1>home</h1>");

      for (const p of ["/about", "/about/"]) {
        const r = await rawReq(srv.port, p);
        assert.equal(r.status, 200);
        assert.equal(r.body.toString(), "<h1>about</h1>");
      }
      for (const p of ["/guide", "/guide/"]) {
        const r = await rawReq(srv.port, p);
        assert.equal(r.status, 200);
        assert.equal(r.body.toString(), "<h1>guide</h1>");
      }
      const nf = await rawReq(srv.port, "/nope");
      assert.equal(nf.status, 404);
      assert.equal(nf.body.toString(), "<h1>missing</h1>");
      assert.match(nf.headers["content-type"], /^text\/html/);
    } finally {
      await srv.close();
    }
  });
});

test("serves out/app.html at / for a page build", async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "app.html"), "<!doctype html><div id=\"app\"></div>");
    await writeFile(join(dir, "app.js"), "console.log('hi');");

    const srv = await startServer({ dir, port: 0 });
    try {
      const root = await rawReq(srv.port, "/");
      assert.equal(root.status, 200);
      assert.equal(root.body.toString(), "<!doctype html><div id=\"app\"></div>");

      const js = await rawReq(srv.port, "/app.js");
      assert.equal(js.status, 200);
      assert.equal(js.body.toString(), "console.log('hi');");

      const nf = await rawReq(srv.port, "/missing");
      assert.equal(nf.status, 404);
    } finally {
      await srv.close();
    }
  });
});

test("serves --ssr with app.server.js stream and forwards request abort signal", async () => {
  await withTempDir(async (dir) => {
    const marker = join(dir, "aborted.txt");
    await writeFile(join(dir, "app.html"), "<!doctype html><p>static</p>");
    await writeFile(join(dir, "app.js"), "export const x = 1;");
    await writeFile(
      join(dir, "app.server.js"),
      `import { writeFileSync } from "node:fs";
let call = 0;
export function stream(props, options = {}) {
  const n = ++call;
  if (n === 1) {
    return new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode("<div id=\\"app\\">ssr-" + (options.signal instanceof AbortSignal) + "</div>"));
        c.close();
      }
    });
  }
  return new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode("<div>chunk1</div>"));
      options.signal?.addEventListener("abort", () => {
        writeFileSync(${JSON.stringify(marker)}, "aborted");
        try { c.close(); } catch {}
      }, { once: true });
    }
  });
}
`,
    );

    const srv = await startServer({ dir, port: 0, ssr: true });
    try {
      const ok = await rawReq(srv.port, "/");
      assert.equal(ok.status, 200);
      assert.match(ok.headers["content-type"], /^text\/html/);
      assert.match(ok.body.toString(), /^<!doctype html>/i);
      assert.match(ok.body.toString(), /ssr-true/);

      const asset = await rawReq(srv.port, "/app.js");
      assert.equal(asset.status, 200);
      assert.equal(asset.body.toString(), "export const x = 1;");

      // Second request: abort after receiving the first chunk and wait for the abort signal to fire.
      await new Promise((resolve, reject) => {
        const req = httpRequest({ host: "127.0.0.1", port: srv.port, path: "/" }, (res) => {
          res.once("data", () => {
            req.destroy();
            resolve();
          });
        });
        req.on("error", () => {});
        req.end();
      });

      // Wait until the server-side abort handler writes the marker file (poll event-wise up to 2s).
      const deadline = Date.now() + 2000;
      let sawAbort = false;
      while (Date.now() < deadline) {
        try {
          const { readFileSync } = await import("node:fs");
          if (readFileSync(marker, "utf8") === "aborted") { sawAbort = true; break; }
        } catch {}
        await new Promise((r) => setImmediate(r));
      }
      assert.equal(sawAbort, true);
    } finally {
      await srv.close();
    }
  });
});

test("sets accurate content types for js, wasm, svg, fonts, and unknown files", async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "index.html"), "ok");
    await writeFile(join(dir, "a.js"), "1");
    await writeFile(join(dir, "a.wasm"), Buffer.from([0, 97, 115, 109]));
    await writeFile(join(dir, "a.svg"), "<svg/>");
    await writeFile(join(dir, "a.woff2"), "w2");
    await writeFile(join(dir, "a.woff"), "w1");
    await writeFile(join(dir, "a.ttf"), "tf");
    await writeFile(join(dir, "a.css"), "body{}");
    await writeFile(join(dir, "a.bin"), "xx");

    const srv = await startServer({ dir, port: 0 });
    try {
      const checks = [
        ["/a.js", "text/javascript; charset=utf-8"],
        ["/a.wasm", "application/wasm"],
        ["/a.svg", "image/svg+xml"],
        ["/a.woff2", "font/woff2"],
        ["/a.woff", "font/woff"],
        ["/a.ttf", "font/ttf"],
        ["/a.css", "text/css; charset=utf-8"],
        ["/a.bin", "application/octet-stream"],
      ];
      for (const [p, want] of checks) {
        const r = await rawReq(srv.port, p);
        assert.equal(r.status, 200);
        assert.equal(r.headers["content-type"], want, p);
      }
    } finally {
      await srv.close();
    }
  });
});

test("supports ETag + 304 Not Modified and HEAD", async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "index.html"), "hello world");

    const srv = await startServer({ dir, port: 0 });
    try {
      const get = await rawReq(srv.port, "/");
      assert.equal(get.status, 200);
      assert.ok(get.headers.etag);
      assert.equal(get.body.toString(), "hello world");

      const head = await rawReq(srv.port, "/", { method: "HEAD" });
      assert.equal(head.status, 200);
      assert.equal(head.headers.etag, get.headers.etag);
      assert.equal(head.headers["content-length"], String("hello world".length));
      assert.equal(head.body.length, 0);

      const notMod = await rawReq(srv.port, "/", { headers: { "if-none-match": get.headers.etag } });
      assert.equal(notMod.status, 304);
      assert.equal(notMod.body.length, 0);

      const weakNotMod = await rawReq(srv.port, "/", { headers: { "if-none-match": "W/" + get.headers.etag } });
      assert.equal(weakNotMod.status, 304);
    } finally {
      await srv.close();
    }
  });
});

test("supports byte Range requests and 416", async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "index.html"), "0123456789");

    const srv = await startServer({ dir, port: 0 });
    try {
      const r1 = await rawReq(srv.port, "/", { headers: { range: "bytes=0-3" } });
      assert.equal(r1.status, 206);
      assert.equal(r1.headers["content-range"], "bytes 0-3/10");
      assert.equal(r1.headers["content-length"], "4");
      assert.equal(r1.body.toString(), "0123");

      const r2 = await rawReq(srv.port, "/", { headers: { range: "bytes=7-" } });
      assert.equal(r2.status, 206);
      assert.equal(r2.headers["content-range"], "bytes 7-9/10");
      assert.equal(r2.body.toString(), "789");

      const r3 = await rawReq(srv.port, "/", { headers: { range: "bytes=-3" } });
      assert.equal(r3.status, 206);
      assert.equal(r3.headers["content-range"], "bytes 7-9/10");
      assert.equal(r3.body.toString(), "789");

      const headRange = await rawReq(srv.port, "/", { method: "HEAD", headers: { range: "bytes=0-3" } });
      assert.equal(headRange.status, 206);
      assert.equal(headRange.headers["content-length"], "4");
      assert.equal(headRange.body.length, 0);

      const bad = await rawReq(srv.port, "/", { headers: { range: "bytes=50-60" } });
      assert.equal(bad.status, 416);
      assert.equal(bad.headers["content-range"], "bytes */10");
    } finally {
      await srv.close();
    }
  });
});

test("compresses with brotli or gzip once and enforces cache memory limit", async () => {
  await withTempDir(async (dir) => {
    const textA = "alpha ".repeat(400);
    const textB = "beta ".repeat(400);
    await writeFile(join(dir, "index.html"), textA);
    await writeFile(join(dir, "other.js"), textB);

    // First verify single compression + both encodings with a generous limit.
    const srv = await startServer({ dir, port: 0, maxCacheBytes: 64 * 1024 });
    try {
      const br1 = await rawReq(srv.port, "/", { headers: { "accept-encoding": "gzip, br" } });
      assert.equal(br1.status, 200);
      assert.equal(br1.headers["content-encoding"], "br");
      assert.equal(br1.headers.vary, "Accept-Encoding");
      assert.equal(brotliDecompressSync(br1.body).toString(), textA);
      assert.equal(srv.cache.compressions, 1);

      // Second request hits cache without compressing again.
      const br2 = await rawReq(srv.port, "/", { headers: { "accept-encoding": "br" } });
      assert.equal(br2.status, 200);
      assert.equal(srv.cache.compressions, 1);

      const gz = await rawReq(srv.port, "/", { headers: { "accept-encoding": "gzip" } });
      assert.equal(gz.status, 200);
      assert.equal(gz.headers["content-encoding"], "gzip");
      assert.equal(gunzipSync(gz.body).toString(), textA);
      assert.equal(srv.cache.compressions, 2);
    } finally {
      await srv.close();
    }

    // Now verify eviction when maxCacheBytes only fits one compressed entry.
    const small = await startServer({ dir, port: 0, maxCacheBytes: 64 });
    try {
      await rawReq(small.port, "/", { headers: { "accept-encoding": "gzip" } });
      assert.ok(small.cache.bytes <= 64);
      await rawReq(small.port, "/other.js", { headers: { "accept-encoding": "gzip" } });
      assert.ok(small.cache.bytes <= 64);
      assert.ok(small.cache.entries.size <= 1);
    } finally {
      await small.close();
    }
  });
});

test("uses long immutable cache only for hashed filenames", async () => {
  assert.equal(isHashedName("chunk-a1b2c3d4.js"), true);
  assert.equal(isHashedName("style.9f8e7d6c.css"), true);
  assert.equal(isHashedName("app.js"), false);
  assert.equal(isHashedName("my-component.js"), false);
  assert.equal(isHashedName("index-a1b2c3d4.html"), false);
  assert.match(cacheControlOf("chunk-a1b2c3d4.js"), /immutable/);
  assert.match(cacheControlOf("app.js"), /max-age=0/);

  await withTempDir(async (dir) => {
    await writeFile(join(dir, "index.html"), "hi");
    await writeFile(join(dir, "app.js"), "1");
    await writeFile(join(dir, "chunk-a1b2c3d4.js"), "2");

    const srv = await startServer({ dir, port: 0 });
    try {
      const unhashed = await rawReq(srv.port, "/app.js");
      assert.equal(unhashed.headers["cache-control"], "public, max-age=0, must-revalidate");
      const hashed = await rawReq(srv.port, "/chunk-a1b2c3d4.js");
      assert.equal(hashed.headers["cache-control"], "public, max-age=31536000, immutable");
    } finally {
      await srv.close();
    }
  });
});

test("refuses path traversal, %2e encoding, and symlinks outside DIR", async () => {
  await withTempDir(async (base) => {
    const dir = join(base, "out");
    await mkdir(dir);
    await writeFile(join(base, "secret.txt"), "top-secret");
    await writeFile(join(dir, "index.html"), "ok");
    await symlink(join(base, "secret.txt"), join(dir, "escape.txt"));

    const srv = await startServer({ dir, port: 0 });
    try {
      for (const bad of ["/../secret.txt", "/%2e%2e/secret.txt", "/%2E%2E/secret.txt", "/a/../../secret.txt", "/%2e/index.html", "/escape.txt"]) {
        const r = await rawReq(srv.port, bad);
        assert.equal(r.status, 403, bad);
        assert.ok(!r.body.toString().includes("top-secret"), bad);
      }
    } finally {
      await srv.close();
    }
  });
});

test("reports missing build and handles port already in use", async () => {
  await withTempDir(async (dir) => {
    await assert.rejects(() => startServer({ dir: join(dir, "nope"), port: 0 }), /no build found/);
    await assert.rejects(() => startServer({ dir, port: 0 }), /no build found/);

    await writeFile(join(dir, "index.html"), "hi");
    await assert.rejects(() => startServer({ dir, port: 0, ssr: true }), /no app\.server\.js/);

    const first = await startServer({ dir, port: 0 });
    try {
      await assert.rejects(
        () => startServer({ dir, port: first.port, portExplicit: true }),
        (err) => err.code === "EADDRINUSE" && /already in use/.test(err.message),
      );
      const next = await startServer({ dir, port: first.port, portExplicit: false });
      try {
        assert.notEqual(next.port, first.port);
      } finally {
        await next.close();
      }
    } finally {
      await first.close();
    }
  });
});

test("CLI exits cleanly on SIGINT with no process left", async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "index.html"), "ok");
    const child = spawn(process.execPath, [SERVE_PATH, dir, "--port", "0"], { stdio: ["ignore", "pipe", "pipe"] });
    const line = await new Promise((resolve, reject) => {
      let out = "";
      child.stdout.on("data", (d) => {
        out += d.toString();
        if (out.includes("\n")) resolve(out.trim());
      });
      child.on("error", reject);
      child.on("exit", (code) => reject(new Error(`exited early with ${code}`)));
    });
    assert.match(line, /http:\/\/127\.0\.0\.1:\d+/);
    const port = Number(line.match(/:(\d+)$/)[1]);
    const ok = await rawReq(port, "/");
    assert.equal(ok.status, 200);

    const exited = new Promise((resolve) => child.once("exit", (code, sig) => resolve({ code, sig })));
    child.kill("SIGINT");
    const res = await exited;
    assert.equal(res.code, 0);
  });
});

test("never serves app.server.js or server modules/runtime to browsers", async () => {
  await withTempDir(async (dir) => {
    await mkdir(join(dir, "modules"), { recursive: true });
    await mkdir(join(dir, "runtime"), { recursive: true });
    await mkdir(join(dir, "server"), { recursive: true });
    await writeFile(join(dir, "app.html"), "<!doctype html><div id=\"app\"></div>");
    await writeFile(join(dir, "app.js"), "console.log('client');");
    await writeFile(join(dir, "package.json"), "{ \"type\": \"module\" }\n");
    await writeFile(join(dir, "modules/secret.js"), "export const secret = 42;");
    await writeFile(join(dir, "runtime/server.js"), "export const serverOnly = true;");
    await writeFile(join(dir, "server/page.js"), "export const page = 1;");
    await writeFile(
      join(dir, "app.server.js"),
      `export function stream() { return new ReadableStream({ start(c) { c.enqueue("<div>ssr</div>"); c.close(); } }); }\n`,
    );

    for (const ssr of [true, false]) {
      const srv = await startServer({ dir, port: 0, ssr });
      try {
        const ok = await rawReq(srv.port, "/app.js");
        assert.equal(ok.status, 200);
        const blocked = [
          "/app.server.js",
          "/APP.SERVER.JS",
          "/%61pp.server.js",
          "/modules/secret.js",
          "/Modules/secret.js",
          "/runtime/server.js",
          "/Runtime/server.js",
          "/server/page.js",
          "/package.json",
        ];
        for (const p of blocked) {
          const r = await rawReq(srv.port, p);
          assert.equal(r.status, 403, `ssr=${ssr} path=${p}`);
          assert.ok(!r.body.toString().includes("secret"), p);
          assert.ok(!r.body.toString().includes("serverOnly"), p);
        }
      } finally {
        await srv.close();
      }
    }
  });
});

test("concurrent first requests for one big file compress it once", async () => {
  await withTempDir(async (dir) => {
    const big = "const line = 'bloodscript-compression-dedup';\n".repeat(15000);
    await writeFile(join(dir, "index.html"), "ok");
    await writeFile(join(dir, "big.js"), big);

    const srv = await startServer({ dir, port: 0 });
    try {
      const gzReqs = await Promise.all(
        Array.from({ length: 12 }, () => rawReq(srv.port, "/big.js", { headers: { "accept-encoding": "gzip" } })),
      );
      for (const r of gzReqs) {
        assert.equal(r.status, 200);
        assert.equal(r.headers["content-encoding"], "gzip");
        assert.equal(gunzipSync(r.body).toString(), big);
      }
      assert.equal(srv.cache.compressions, 1);

      const brReqs = await Promise.all(
        Array.from({ length: 12 }, () => rawReq(srv.port, "/big.js", { headers: { "accept-encoding": "br" } })),
      );
      for (const r of brReqs) {
        assert.equal(r.status, 200);
        assert.equal(r.headers["content-encoding"], "br");
        assert.equal(brotliDecompressSync(r.body).toString(), big);
      }
      assert.equal(srv.cache.compressions, 2);
    } finally {
      await srv.close();
    }
  });
});

test("SSR handles 1000 mid-stream drops, HEAD abort, early drop, and slow readers cleanly", async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "app.html"), "<!doctype html><div>static</div>");
    await writeFile(join(dir, "big.bin"), Buffer.alloc(256 * 1024, 65));
    await writeFile(
      join(dir, "app.server.js"),
      `let started = 0;
let cleaned = 0;
let signalAborts = 0;
let earlyStarted = null;
let releaseEarly = null;
export const stats = () => ({ started, cleaned, signalAborts });
export const armEarlyDrop = () => new Promise((r) => { earlyStarted = r; });
export const finishEarly = () => { if (releaseEarly) releaseEarly(); };
export async function stream(props, options = {}) {
  started++;
  let done = false;
  const finish = () => { if (!done) { done = true; cleaned++; } };
  options.signal?.addEventListener("abort", () => { signalAborts++; finish(); }, { once: true });
  if (earlyStarted) {
    const notify = earlyStarted;
    earlyStarted = null;
    await new Promise((r) => { releaseEarly = r; notify(); });
  }
  const chunk = new TextEncoder().encode("<div>" + "a".repeat(2048) + "</div>");
  return new ReadableStream({
    start(c) {
      c.enqueue(chunk);
      options.signal?.addEventListener("abort", () => { try { c.close(); } catch {} }, { once: true });
    },
    cancel() {
      finish();
    }
  });
}
`,
    );

    const srv = await startServer({ dir, port: 0, ssr: true });
    const mod = await import(`file://${join(dir, "app.server.js")}`);
    try {
      // 1. HEAD aborts signal and cleans up.
      const headRes = await rawReq(srv.port, "/", { method: "HEAD" });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.body.length, 0);
      assert.equal(mod.stats().signalAborts, 1);
      assert.equal(mod.stats().cleaned, 1);

      // 2. Client disconnects before async stream() resolves; stream is still cancelled.
      const earlyReady = mod.armEarlyDrop();
      const earlySock = createConnection({ host: "127.0.0.1", port: srv.port });
      earlySock.write("GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
      await earlyReady;
      const earlyClosed = new Promise((r) => earlySock.once("close", r));
      earlySock.destroy();
      await earlyClosed;
      const deadlineEarly = Date.now() + 2000;
      while (mod.stats().signalAborts < 2 && Date.now() < deadlineEarly) {
        await new Promise((r) => setImmediate(r));
      }
      mod.finishEarly();
      assert.equal(mod.stats().signalAborts, 2);
      assert.equal(mod.stats().cleaned, 2);

      // 3. 1,000 mid-stream client drops: cleanup runs for every single one.
      const dropOnce = () => new Promise((resolve) => {
        const req = httpRequest({ host: "127.0.0.1", port: srv.port, path: "/" }, (res) => {
          res.once("data", () => { req.destroy(); resolve(); });
          res.once("error", () => resolve());
        });
        req.on("error", () => resolve());
        req.end();
      });
      for (let batch = 0; batch < 100; batch++) {
        await Promise.all(Array.from({ length: 10 }, dropOnce));
      }
      const deadline = Date.now() + 5000;
      while (mod.stats().cleaned < mod.stats().started && Date.now() < deadline) {
        await new Promise((r) => setImmediate(r));
      }
      assert.equal(mod.stats().started, 1002);
      assert.equal(mod.stats().cleaned, 1002);

      // 4. Slow reader on static file drops mid-transfer; server stays responsive.
      await new Promise((resolve) => {
        const sock = createConnection({ host: "127.0.0.1", port: srv.port });
        sock.write("GET /big.bin HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
        sock.once("data", () => {
          sock.pause();
          sock.destroy();
          resolve();
        });
      });
      const after = await rawReq(srv.port, "/app.html");
      assert.equal(after.status, 200);
    } finally {
      await srv.close();
    }
  });
});

test("CLI exits cleanly on SIGHUP and SIGTERM with no process left", async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "index.html"), "ok");
    for (const sig of ["SIGHUP", "SIGTERM"]) {
      const child = spawn(process.execPath, [SERVE_PATH, dir, "--port", "0"], { stdio: ["ignore", "pipe", "pipe"] });
      await new Promise((resolve, reject) => {
        let out = "";
        child.stdout.on("data", (d) => {
          out += d.toString();
          if (out.includes("\n")) resolve(out.trim());
        });
        child.on("error", reject);
        child.on("exit", (code) => reject(new Error(`exited early with ${code}`)));
      });
      const exited = new Promise((resolve) => child.once("exit", (code, s) => resolve({ code, sig: s })));
      child.kill(sig);
      const res = await exited;
      assert.equal(res.code, 0, sig);
    }
  });
});

test("blocks server/deploy/DB/dotfile paths, hides server dirs for server.js/routes.server.js, normalizes // for SSR, guards >4MiB & uncached HEAD compression, and sends nosniff", async () => {
  assert.deepEqual(decodeSafePath("//"), { path: "/", trailingSlash: false });
  assert.deepEqual(decodeSafePath("///about//"), { path: "/about/", trailingSlash: true });

  for (const p of [
    "/server.js",
    "/sub/server.mjs",
    "/server.js.map",
    "/server.mjs.map",
    "/main.js",
    "/main.js.map",
    "/worker.js",
    "/worker.js.map",
    "/Dockerfile",
    "/dockerfile",
    "/wrangler.toml",
    "/vercel.json",
    "/.env",
    "/nested/.env.local",
    "/.git/config",
    "/data/app.db",
    "/app.db-wal",
    "/app.db-shm",
  ]) {
    assert.equal(isServerPath(p, false), true, `should block ${p} even when hideServerDirs=false`);
  }
  for (const ok of ["/app.js", "/app.js.map", "/page.js", "/assets/page.js"]) {
    assert.equal(isServerPath(ok, false), false, `should allow ${ok}`);
    assert.equal(isServerPath(ok, true), false, `should allow ${ok}`);
  }

  // resolveBuild sets hideServerDirs=true when server.js or routes.server.js exists alongside index.html
  for (const serverFile of ["server.js", "routes.server.js"]) {
    await withTempDir(async (dir) => {
      await mkdir(join(dir, "modules"), { recursive: true });
      await writeFile(join(dir, "index.html"), "<h1>ok</h1>");
      await writeFile(join(dir, serverFile), "export default {};");
      await writeFile(join(dir, "modules/secret.js"), "secret");
      await writeFile(join(dir, ".env"), "SECRET=1");
      await writeFile(join(dir, "data.db"), "sqlite");
      await writeFile(join(dir, "app.js"), "console.log(1);");
      await writeFile(join(dir, "app.js.map"), "{}");

      const srv = await startServer({ dir, port: 0 });
      try {
        for (const blocked of [`/${serverFile}`, "/modules/secret.js", "/.env", "/data.db"]) {
          const r = await rawReq(srv.port, blocked);
          assert.equal(r.status, 403, `${serverFile}: ${blocked}`);
        }
        const okJs = await rawReq(srv.port, "/app.js");
        assert.equal(okJs.status, 200);
        assert.equal(okJs.headers["x-content-type-options"], "nosniff");
        const okMap = await rawReq(srv.port, "/app.js.map");
        assert.equal(okMap.status, 200);
      } finally {
        await srv.close();
      }
    });
  }

  // GET // does not bypass --ssr root matching
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "app.html"), "<div>STATIC-BYPASS</div>");
    await writeFile(
      join(dir, "app.server.js"),
      `export function stream() { return new ReadableStream({ start(c) { c.enqueue("<div>SSR-ROOT</div>"); c.close(); } }); }\n`,
    );
    const srv = await startServer({ dir, port: 0, ssr: true });
    try {
      const r = await rawReq(srv.port, "//");
      assert.equal(r.status, 200);
      assert.equal(r.headers["x-content-type-options"], "nosniff");
      assert.match(r.body.toString(), /SSR-ROOT/);
      assert.ok(!r.body.toString().includes("STATIC-BYPASS"));
    } finally {
      await srv.close();
    }
  });

  // Uncached HEAD skips compression; cached HEAD reuses cache; >4MiB skips in-memory compression
  await withTempDir(async (dir) => {
    const smallText = "hello compressible world ".repeat(100);
    await writeFile(join(dir, "index.html"), smallText);
    await writeFile(join(dir, "huge.txt"), Buffer.alloc(4 * 1024 * 1024 + 1, 65));

    const srv = await startServer({ dir, port: 0 });
    try {
      const headUncached = await rawReq(srv.port, "/", { method: "HEAD", headers: { "accept-encoding": "br, gzip" } });
      assert.equal(headUncached.status, 200);
      assert.equal(headUncached.headers["content-encoding"], undefined);
      assert.equal(headUncached.headers["content-length"], String(smallText.length));
      assert.equal(headUncached.headers["x-content-type-options"], "nosniff");
      assert.equal(srv.cache.compressions, 0);

      const getBr = await rawReq(srv.port, "/", { headers: { "accept-encoding": "br" } });
      assert.equal(getBr.status, 200);
      assert.equal(getBr.headers["content-encoding"], "br");
      assert.equal(getBr.headers["x-content-type-options"], "nosniff");
      assert.equal(srv.cache.compressions, 1);

      const headCached = await rawReq(srv.port, "/", { method: "HEAD", headers: { "accept-encoding": "br" } });
      assert.equal(headCached.status, 200);
      assert.equal(headCached.headers["content-encoding"], "br");
      assert.equal(headCached.headers["content-length"], String(getBr.body.length));
      assert.equal(headCached.body.length, 0);
      assert.equal(srv.cache.compressions, 1);

      const huge = await rawReq(srv.port, "/huge.txt", { headers: { "accept-encoding": "br, gzip" } });
      assert.equal(huge.status, 200);
      assert.equal(huge.headers["content-encoding"], undefined);
      assert.equal(huge.headers["x-content-type-options"], "nosniff");
      assert.equal(huge.body.length, 4 * 1024 * 1024 + 1);
      assert.equal(srv.cache.compressions, 1);
    } finally {
      await srv.close();
    }
  });
});
