import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Fail } from "./core.js";
import { islandOut, resourceOut, stateIn, suspenseOut } from "./html.js";
import { writeSite } from "./site.js";

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};
const tick = () => new Promise((r) => setImmediate(r));
async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "bls-site-test-"));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}
async function captureErrors(fn) {
  const errors = [], orig = console.error;
  console.error = (...args) => errors.push(args.join(" "));
  try { return { result: await fn(), errors }; } finally { console.error = orig; }
}

test("writes pages concurrently up to 32", async () => {
  await withTempDir(async (dir) => {
    const n = 40, gates = Array.from({ length: n }, deferred);
    let active = 0, maxActive = 0, started = 0;
    const ready = deferred();
    const pages = Array.from({ length: n }, (_, i) => ({
      file: `pages/p${i}.blsx`,
      load: async () => ({
        App: () => (out) => {
          const v = resourceOut(async () => {
            if (++started === 32) ready.resolve();
            if (++active > maxActive) maxActive = active;
            await gates[i].promise;
            active--;
            return `page-${i}`;
          }).get();
          out.push(`<p>${v.tag ? v._0 : ""}</p>`);
        },
      }),
    }));
    const run = writeSite(pages, dir, "/islands/start.js");
    const reached = await Promise.race([ready.promise.then(() => true), tick().then(() => tick()).then(() => false)]);
    if (reached) {
      await tick();
      assert.equal(active, 32);
      assert.equal(started, 32);
    }
    for (const g of gates) g.resolve();
    assert.equal(await run, true);
    assert.equal(maxActive, 32);
    assert.match(await readFile(join(dir, "p39/index.html"), "utf8"), /<p>page-39<\/p>/);
  });
});

test("keeps html.js part state isolated across overlapping awaits", async () => {
  await withTempDir(async (dir) => {
    const n = 6, g1 = Array.from({ length: n }, deferred), g2 = Array.from({ length: n }, deferred);
    let s1 = 0, s2 = 0;
    const all1 = deferred(), all2 = deferred();
    const pages = Array.from({ length: n }, (_, i) => ({
      file: `pages/iso${i}.blsx`,
      load: async () => ({
        App: (ctx) => (out) => {
          suspenseOut(out, (o) => {
            const v = resourceOut(async () => { if (++s1 === n) all1.resolve(); await g1[i].promise; return `first-${i}`; }).get();
            o.push(`<main>${v.tag ? v._0 : ""}</main>`);
          }, () => (o) => o.push("loading"));
          islandOut(out, `mod#Island${i}`, "load", () => (o) => {
            const v = resourceOut(async () => { if (++s2 === n) all2.resolve(); await g2[i].promise; return `island-${i}`; }).get();
            o.push(`<span>${v.tag ? v._0 : ""}</span>`);
          }, ctx, { idx: i });
        },
      }),
    }));
    const run = writeSite(pages, dir, "/islands/start.js");
    await all1.promise;
    for (let i = n - 1; i >= 0; i--) g1[i].resolve();
    await all2.promise;
    for (let i = n - 1; i >= 0; i--) g2[i].resolve();
    assert.equal(await run, true);
    for (let i = 0; i < n; i++) {
      const html = await readFile(join(dir, `iso${i}/index.html`), "utf8");
      assert.match(html, new RegExp(`<main>first-${i}</main>`));
      assert.match(html, new RegExp(`<span>island-${i}</span>`));
      const payload = stateIn(html.match(/id="bls-islands">([^<]+)<\/script>/)[1]);
      assert.equal(payload.islands[0].name, `mod#Island${i}`);
      assert.equal(payload.islands[0].props.idx, i);
      assert.equal(JSON.stringify(payload.islands[0].data).includes(`island-${i}`), true);
    }
  });
});

test("reports the earliest failure in page order and stops taking new jobs", async () => {
  await withTempDir(async (dir) => {
    const p0Gate = deferred(), p1Failed = deferred();
    const pages = Array.from({ length: 40 }, (_, i) => ({
      file: `pages/p${i}.blsx`,
      load: async () => ({
        App: () => (out) => {
          const v = resourceOut(async () => {
            if (i === 0) { await p0Gate.promise; throw new Fail({ tag: 0, _0: "p0-boom" }); }
            if (i === 1) { p1Failed.resolve(); throw new Error("p1-early"); }
            return `p${i}`;
          }).get();
          out.push(`<p>${v.tag ? v._0 : ""}</p>`);
        },
      }),
    }));
    const { result, errors } = await captureErrors(async () => {
      const run = writeSite(pages, dir, "/islands/start.js");
      await p1Failed.promise;
      await tick();
      p0Gate.resolve();
      return await run;
    });
    assert.equal(result, false);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /^pages\/p0\.blsx: failed with /);
    assert.match(errors[0], /p0-boom/);
    assert.ok(!(await readdir(dir)).includes("p39"));
  });
});

test("reports path collision before writing any files", async () => {
  await withTempDir(async (dir) => {
    const pages = [
      { file: "pages/a.blsx", load: async () => ({ App: () => (out) => out.push("<p>first</p>") }) },
      { file: "pages/a/index.blsx", load: async () => ({ App: () => (out) => out.push("<p>second</p>") }) },
    ];
    const { result, errors } = await captureErrors(() => writeSite(pages, dir, "/islands/start.js"));
    assert.equal(result, false);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /^pages\/a\/index\.blsx: Error: pages\/a\.blsx makes a\/index\.html too/);
    assert.deepEqual(await readdir(dir), []);
  });
});
