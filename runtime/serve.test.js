import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { cacheControlOf, isHashedName, startServer } from "./serve.js";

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
