import { test } from "node:test";
import assert from "node:assert/strict";
import { islandOut, renderToStatic, resourceOut, stateIn, suspenseOut, textOut } from "./html.js";

const ctx = { std$Clock: { now_ms: () => 42 } };
const parseIslands = (html) => {
  const m = html.match(/<script type="application\/json" id="bls-islands">([^<]*)<\/script>/);
  assert.ok(m, "expected #bls-islands script");
  return stateIn(m[1]);
};

test("renderToStatic packs several resources inside one island", async () => {
  const Multi = () => {
    const a = resourceOut(async () => "alpha");
    const b = resourceOut(async () => "beta");
    const c = resourceOut(async () => 7);
    return (out) => {
      out.push(textOut(a.get()._0) + "," + textOut(b.get()._0) + "," + textOut(c.get()._0));
    };
  };
  const Page = () => (out) => islandOut(out, "Multi", "visible", Multi, ctx, { label: "m" });
  const html = await renderToStatic(Page, ctx, {}, { title: "multi", script: "/app.js" });
  assert.ok(html.includes("<!--island:0.0-->alpha,beta,7<!--]-->"));
  const { now, islands } = parseIslands(html);
  assert.equal(now, 42);
  assert.equal(islands.length, 1);
  assert.equal(islands[0].id, "0.0");
  assert.deepEqual(islands[0].data, {
    "r0.0.0": { v: { tag: 1, _0: "alpha" } },
    "r0.0.1": { v: { tag: 1, _0: "beta" } },
    "r0.0.2": { v: { tag: 1, _0: 7 } },
  });
});

test("renderToStatic keeps Suspense resource data inside its enclosing island", async () => {
  const Inner = () => {
    const outer = resourceOut(async () => "outer");
    return (out) => {
      out.push(textOut(outer.get()._0) + ":");
      suspenseOut(out, (sOut) => {
        const inner = resourceOut(async () => "nested");
        sOut.push(textOut(inner.get()._0));
      }, () => (fOut) => fOut.push("..."));
    };
  };
  const Page = () => (out) => islandOut(out, "Inner", "idle", Inner, ctx, {});
  const html = await renderToStatic(Page, ctx, {}, { title: "suspense", script: "/app.js" });
  assert.ok(html.includes("<!--island:0.0-->outer:<!--!0.0.1-->nested<!--]-->"));
  const { islands } = parseIslands(html);
  assert.equal(islands.length, 1);
  assert.deepEqual(islands[0].data, {
    "r0.0.0": { v: { tag: 1, _0: "outer" } },
    "r0.0.1.0": { v: { tag: 1, _0: "nested" } },
  });
});

test("renderToStatic preserves island data when an island is entered again after a pause", async () => {
  let resolveFirst, resolveSecond;
  const firstReady = new Promise((r) => { resolveFirst = r; });
  const secondReady = new Promise((r) => { resolveSecond = r; });
  let visits = 0;

  const Paused = () => {
    visits++;
    const a = resourceOut(() => firstReady);
    return (out) => {
      const av = a.get();
      const b = resourceOut(() => secondReady);
      out.push(textOut(av._0) + "+" + textOut(b.get()._0));
    };
  };
  const Page = () => (out) => islandOut(out, "Paused", "visible", Paused, ctx, {});
  const done = renderToStatic(Page, ctx, {}, { title: "paused", script: "/app.js" });
  await Promise.resolve();
  resolveFirst("one");
  await Promise.resolve();
  resolveSecond("two");
  const html = await done;
  assert.ok(visits >= 2, "expected island to be entered more than once");
  assert.ok(html.includes("<!--island:0.0-->one+two<!--]-->"));
  const { islands } = parseIslands(html);
  assert.equal(islands.length, 1);
  assert.deepEqual(islands[0].data, {
    "r0.0.0": { v: { tag: 1, _0: "one" } },
    "r0.0.1": { v: { tag: 1, _0: "two" } },
  });
});

test("renderToStatic keeps data separate for island ids 0.1 and 0.11", async () => {
  const Card = (_ctx, props) => {
    const r = resourceOut(async () => "val-" + props.n);
    return (out) => out.push(textOut(r.get()._0));
  };
  const Page = () => (out) => {
    for (let n = 0; n < 12; n++) islandOut(out, "Card", "visible", Card, ctx, { n });
  };
  const html = await renderToStatic(Page, ctx, {}, { title: "ids", script: "/app.js" });
  const { islands } = parseIslands(html);
  assert.equal(islands.length, 12);
  const i1 = islands.find((i) => i.id === "0.1");
  const i11 = islands.find((i) => i.id === "0.11");
  assert.ok(i1 && i11);
  assert.deepEqual(i1.data, { "r0.1.0": { v: { tag: 1, _0: "val-1" } } });
  assert.deepEqual(i11.data, { "r0.11.0": { v: { tag: 1, _0: "val-11" } } });
});

test("renderToStatic omits island scripts on a page without islands", async () => {
  const Page = () => {
    const r = resourceOut(async () => "plain");
    return (out) => out.push("<p>" + textOut(r.get()._0) + "</p>");
  };
  const html = await renderToStatic(Page, ctx, {}, { title: "static", script: "/app.js" });
  assert.ok(html.includes("<p>plain</p>"));
  assert.ok(!html.includes("bls-islands"));
  assert.ok(!html.includes("<script"));
});
