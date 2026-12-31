import { test } from "node:test";
import assert from "node:assert/strict";
import * as html from "./html.js";

const ctx = { std$Clock: { now_ms: () => 1700000000000 } };

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

const flushMicrotasks = async (n = 8) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

const parseIslands = (doc) => {
  const m = doc.match(/<script type="application\/json" id="bls-islands">([\s\S]*?)<\/script>/);
  assert.ok(m, "expected #bls-islands script");
  return html.stateIn(m[1]).islands;
};

test("renderToStatic starts sibling Suspense boundaries concurrently and skips finished ones", async () => {
  const d1 = deferred(), d2 = deferred();
  const started = [];
  let syncRenders = 0;

  const view = () => (out) => {
    html.suspenseOut(out, (o) => { syncRenders++; o.push("<b>sync</b>"); }, () => () => {});
    html.suspenseOut(out, (o) => {
      const r = html.resourceOut(() => { started.push(1); return d1.promise; });
      o.push("<i>" + r.get()._0 + "</i>");
    }, () => () => {});
    html.suspenseOut(out, (o) => {
      const r = html.resourceOut(() => { started.push(2); return d2.promise; });
      o.push("<u>" + r.get()._0 + "</u>");
    }, () => () => {});
  };

  const pending = html.renderToStatic(view, ctx);
  await flushMicrotasks();
  assert.deepEqual(started, [1, 2]);

  d2.resolve("two");
  await flushMicrotasks();
  d1.resolve("one");

  const doc = await pending;
  assert.equal(syncRenders, 1);
  assert.ok(doc.includes("<!--!0.0--><b>sync</b><!--!0.1--><i>one</i><!--!0.2--><u>two</u>"));
});

test("renderToStatic caps concurrent resource loads at 16", async () => {
  const total = 24;
  const gates = Array.from({ length: total }, () => deferred());
  const started = [];
  let inFlight = 0, maxInFlight = 0;

  const view = () => (out) => {
    for (let i = 0; i < total; i++) {
      html.suspenseOut(out, (o) => {
        const r = html.resourceOut(async () => {
          started.push(i);
          inFlight++;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          try { return await gates[i].promise; } finally { inFlight--; }
        });
        o.push("<p>" + r.get()._0 + "</p>");
      }, () => () => {});
    }
  };

  const pending = html.renderToStatic(view, ctx);
  await flushMicrotasks();
  assert.equal(inFlight, 16);
  assert.equal(started.length, 16);
  assert.deepEqual(started, Array.from({ length: 16 }, (_, i) => i));

  for (let i = 0; i < 8; i++) gates[i].resolve("v" + i);
  await flushMicrotasks();
  assert.equal(inFlight, 16);
  assert.equal(started.length, total);

  for (let i = 8; i < total; i++) gates[i].resolve("v" + i);
  const doc = await pending;
  assert.equal(maxInFlight, 16);
  const expected = Array.from({ length: total }, (_, i) => `<!--!0.${i}--><p>v${i}</p>`).join("");
  assert.ok(doc.includes(expected));
});

test("renderToStatic starts sibling Islands concurrently and keeps island order and data", async () => {
  const d0 = deferred(), d2 = deferred();
  const started = [];
  let syncRenders = 0;

  const slowIsland = (_c, p) => (out) => {
    const r = html.resourceOut(() => { started.push(p.k); return (p.k === 0 ? d0 : d2).promise; });
    out.push("<span>" + p.k + ":" + r.get()._0 + "</span>");
  };
  const syncIsland = (_c, p) => (out) => {
    syncRenders++;
    out.push("<span>" + p.k + ":sync</span>");
  };

  const view = (c) => (out) => {
    html.islandOut(out, "mod#Slow", "load", slowIsland, c, { k: 0 });
    html.islandOut(out, "mod#Sync", "visible", syncIsland, c, { k: 1 });
    html.islandOut(out, "mod#Slow", "load", slowIsland, c, { k: 2 });
  };

  const pending = html.renderToStatic(view, ctx, {}, { script: "/app.js" });
  await flushMicrotasks();
  assert.deepEqual(started, [0, 2]);

  d2.resolve("fast");
  await flushMicrotasks();
  d0.resolve("slow");

  const doc = await pending;
  assert.equal(syncRenders, 1);
  assert.ok(doc.includes("<!--island:0.0--><span>0:slow</span><!--]--><!--island:0.1--><span>1:sync</span><!--]--><!--island:0.2--><span>2:fast</span><!--]-->"));

  const islands = parseIslands(doc);
  assert.deepEqual(islands.map((i) => i.id), ["0.0", "0.1", "0.2"]);
  assert.deepEqual(islands.map((i) => i.props), [{ k: 0 }, { k: 1 }, { k: 2 }]);
  assert.deepEqual(islands[0].data["r0.0.0"], { v: { tag: 1, _0: "slow" } });
  assert.deepEqual(islands[1].data, {});
  assert.deepEqual(islands[2].data["r0.2.0"], { v: { tag: 1, _0: "fast" } });
});

test("renderToStatic keeps document order for an Island inside Suspense before a sync Island", async () => {
  const d0 = deferred();
  let syncIslandRenders = 0;

  const innerIsland = (_c, p) => (out) => { out.push("<em>" + p.label + "</em>"); };
  const afterIsland = (_c, p) => (out) => { syncIslandRenders++; out.push("<strong>" + p.label + "</strong>"); };

  const view = (c) => (out) => {
    html.suspenseOut(out, (o) => {
      const r = html.resourceOut(() => d0.promise);
      const val = r.get()._0;
      html.islandOut(o, "mod#Inner", "load", innerIsland, c, { label: val });
    }, () => () => {});
    html.islandOut(out, "mod#After", "visible", afterIsland, c, { label: "second" });
  };

  const pending = html.renderToStatic(view, ctx, {}, { script: "/app.js" });
  await flushMicrotasks();
  d0.resolve("first");

  const doc = await pending;
  assert.equal(syncIslandRenders, 1);
  const islands = parseIslands(doc);
  assert.deepEqual(islands.map((i) => i.name), ["mod#Inner", "mod#After"]);
  assert.deepEqual(islands.map((i) => i.props.label), ["first", "second"]);
});

test("renderToStatic starts nested Suspense boundaries concurrently", async () => {
  const d1 = deferred(), d2 = deferred();
  const started = [];

  const view = () => (out) => {
    html.suspenseOut(out, (outer) => {
      html.suspenseOut(outer, (o) => {
        const r = html.resourceOut(() => { started.push("a"); return d1.promise; });
        o.push("<a>" + r.get()._0 + "</a>");
      }, () => () => {});
      html.suspenseOut(outer, (o) => {
        const r = html.resourceOut(() => { started.push("b"); return d2.promise; });
        o.push("<b>" + r.get()._0 + "</b>");
      }, () => () => {});
    }, () => () => {});
  };

  const pending = html.renderToStatic(view, ctx);
  await flushMicrotasks();
  assert.deepEqual(started, ["a", "b"]);

  d2.resolve("B");
  d1.resolve("A");
  const doc = await pending;
  assert.ok(doc.includes("<!--!0.0--><!--!0.0.0--><a>A</a><!--!0.0.1--><b>B</b>"));
});

test("renderToStatic throws the first failing boundary in document order and skips queued loads", async () => {
  const total = 20;
  const gates = Array.from({ length: total }, () => deferred());
  let startedCount = 0;

  const view = () => (out) => {
    for (let i = 0; i < total; i++) {
      html.suspenseOut(out, (o) => {
        const r = html.resourceOut(() => { startedCount++; return gates[i].promise; });
        o.push("<p>" + r.get()._0 + "</p>");
      }, () => () => {});
    }
  };

  const pending = html.renderToStatic(view, ctx);
  await flushMicrotasks();
  assert.equal(startedCount, 16);

  // Boundary 1 fails before boundary 0, yet boundary 0 is earlier in document order.
  gates[1].reject(new Error("err-1"));
  await flushMicrotasks();
  gates[0].reject(new Error("err-0"));
  for (let i = 2; i < 16; i++) gates[i].resolve("ok-" + i);

  await assert.rejects(pending, { message: "err-0" });
  assert.equal(startedCount, 16);
});
