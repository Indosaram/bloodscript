import { test } from "node:test";
import assert from "node:assert/strict";
import { partOut, eachOut, islandOut, resourceOut, suspenseOut, renderToStatic, renderToStream, renderToString, stateIn } from "./html.js";
import { withPart, partFn, resource } from "./async.js";

const ctx = { std$Clock: { now_ms: () => 0 } };
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};
const drain = async (stream) => {
  let out = "";
  const dec = new TextDecoder();
  for await (const chunk of stream) out += dec.decode(chunk, { stream: true });
  return out + dec.decode();
};
const tick = () => new Promise((r) => queueMicrotask(() => queueMicrotask(r)));

test("partOut starts sibling loads together before any resolves, once each, and discards partial output", async () => {
  const gates = { a: deferred(), b: deferred(), c: deferred() };
  const started = [];
  const counts = {};
  const child = (name) => (out) => {
    const r = resourceOut(async () => {
      started.push(name);
      counts[name] = (counts[name] ?? 0) + 1;
      return gates[name].promise;
    });
    out.push("<partial-" + name + ">");
    const v = r.get();
    out.push("<b>" + name + ":" + (v.tag ? v._0 : "-") + "</b>");
  };
  const view = () => (out) => suspenseOut(out, (o) => {
    partOut(o, (s) => child("a")(s));
    partOut(o, (s) => child("b")(s));
    partOut(o, (s) => child("c")(s));
  }, () => (o) => o.push("<i>wait</i>"));

  const stream = renderToStream(view, ctx);
  const reader = stream.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  assert.match(first, /<!--\?0\.0--><i>wait<\/i>/);
  assert.doesNotMatch(first, /partial-/);

  await tick();
  assert.deepEqual(started, ["a", "b", "c"]);

  gates.c.resolve("C");
  gates.a.resolve("A");
  gates.b.resolve("B");
  let rest = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    rest += new TextDecoder().decode(value);
  }
  assert.deepEqual(counts, { a: 1, b: 1, c: 1 });
  assert.match(rest, /<template id="app-b0\.0"><partial-a><b>a:A<\/b><partial-b><b>b:B<\/b><partial-c><b>c:C<\/b><\/template>/);
  assert.match(rest, /id="app-r0\.0\.0\.0"/);
  assert.match(rest, /id="app-r0\.0\.1\.0"/);
  assert.match(rest, /id="app-r0\.0\.2\.0"/);
});

test("eachOut starts keyed row loads together and keeps duplicate_key trap", async () => {
  const gates = [deferred(), deferred(), deferred()];
  const started = [];
  const view = () => (out) => suspenseOut(out, (o) => {
    eachOut(o, [0, 1, 2], (i) => i, (i) => (s) => {
      const r = resourceOut(async () => { started.push(i); return gates[i].promise; });
      const v = r.get();
      s.push("<li>" + (v.tag ? v._0 : "-") + "</li>");
    });
  }, () => (o) => o.push("loading"));

  const done = drain(renderToStream(view, ctx));
  await tick();
  assert.deepEqual(started, [0, 1, 2]);
  for (let i = 0; i < 3; i++) gates[i].resolve("r" + i);
  const html = await done;
  assert.match(html, /<li>r0<\/li><li>r1<\/li><li>r2<\/li>/);
  assert.match(html, /id="app-r0\.0\.0\.0"/);
  assert.match(html, /id="app-r0\.0\.1\.0"/);
  assert.match(html, /id="app-r0\.0\.2\.0"/);

  const dup = () => (out) => eachOut(out, [1, 1], (x) => x, () => (o) => o.push("x"));
  assert.throws(() => renderToString(dup, ctx), (e) => e.code === "duplicate_key");
});

test("dependent load inside one sibling waits for its prerequisite while other sibling runs in parallel", async () => {
  const first = deferred(), second = deferred(), sibling = deferred();
  const secondStarted = deferred();
  const started = [];
  const view = () => (out) => suspenseOut(out, (o) => {
    partOut(o, (s) => {
      const r1 = resourceOut(async () => { started.push("first"); return first.promise; });
      const v1 = r1.get();
      const key = v1.tag ? v1._0 : "WRONG";
      const r2 = resourceOut(async () => { started.push("second:" + key); secondStarted.resolve(); return second.promise; });
      const v2 = r2.get();
      s.push("<p>" + (v2.tag ? v2._0 : "-") + "</p>");
    });
    partOut(o, (s) => {
      const rs = resourceOut(async () => { started.push("sibling"); return sibling.promise; });
      const vs = rs.get();
      s.push("<span>" + (vs.tag ? vs._0 : "-") + "</span>");
    });
  }, () => (o) => o.push("wait"));

  const done = drain(renderToStream(view, ctx));
  await tick();
  assert.deepEqual(started, ["first", "sibling"]);

  first.resolve("real");
  await secondStarted.promise;
  // Dependent load MUST start while the slow sibling is still open.
  assert.deepEqual(started, ["first", "sibling", "second:real"]);

  sibling.resolve("ok");
  second.resolve("done");
  const html = await done;
  assert.match(html, /<p>done<\/p><span>ok<\/span>/);
  assert.match(html, /id="app-r0\.0\.0\.0"/);
  assert.match(html, /id="app-r0\.0\.0\.1"/);
  assert.match(html, /id="app-r0\.0\.1\.0"/);
});

test("failing sibling renders error fallback when provided and None otherwise", async () => {
  const g1 = deferred(), g2 = deferred();
  const viewErr = () => (out) => suspenseOut(out, (o) => {
    partOut(o, (s) => { resourceOut(() => g1.promise).get(); s.push("ok1"); });
    partOut(o, (s) => { resourceOut(() => g2.promise).get(); s.push("ok2"); });
  }, () => (o) => o.push("wait"), () => (o) => o.push("err"));

  const pErr = drain(renderToStream(viewErr, ctx));
  await tick();
  g1.reject(new Error("boom"));
  g2.resolve("fine");
  const htmlErr = await pErr;
  assert.match(htmlErr, /data-bad>err<\/template>/);

  const g3 = deferred();
  const viewNoErr = () => (out) => suspenseOut(out, (o) => {
    partOut(o, (s) => { const v = resourceOut(() => g3.promise).get(); s.push(v.tag ? v._0 : "none"); });
  }, () => (o) => o.push("wait"));
  const pNoErr = drain(renderToStream(viewNoErr, ctx));
  await tick();
  g3.reject(new Error("boom"));
  const htmlNoErr = await pNoErr;
  assert.match(htmlNoErr, /<template id="app-b0\.0">none<\/template>/);
});

test("cancelled stream stops retrying after cancellation", async () => {
  const g = deferred();
  let renders = 0;
  const view = () => (out) => suspenseOut(out, (o) => {
    partOut(o, (s) => {
      renders++;
      resourceOut(() => g.promise).get();
      s.push("done");
    });
  }, () => (o) => o.push("wait"));

  const reader = renderToStream(view, ctx).getReader();
  await reader.read();
  await tick();
  assert.equal(renders, 1);
  await reader.cancel();
  g.resolve("late");
  await tick();
  await tick();
  assert.equal(renders, 1);
});

test("partFn matches partOut ID numbering inside Suspense and skips sub-part IDs outside", async () => {
  // Inside a boundary, sibling 0 creates r0.0.0.0 and stops; sibling 1 creates r0.0.1.0 and r0.0.1.1 (nested suspense).
  const g0 = deferred(), g1 = deferred();
  const serverIds = [];
  const view = () => (out) => suspenseOut(out, (o) => {
    partOut(o, (s) => { const v = resourceOut(() => g0.promise).get(); s.push("<a>" + v._0 + "</a>"); });
    partOut(o, (s) => {
      suspenseOut(s, (inner) => {
        const v = resourceOut(() => g1.promise).get();
        inner.push("<b>" + v._0 + "</b>");
      }, () => (f) => f.push("wait-inner"));
    });
  }, () => (o) => o.push("wait"));

  const p = drain(renderToStream(view, ctx));
  await tick();
  g0.resolve("x");
  g1.resolve("y");
  const html = await p;
  for (const m of html.matchAll(/id="app-(r[^"]+|b[^"]+)"/g)) serverIds.push(m[1]);
  assert.ok(serverIds.includes("r0.0.0.0"));
  assert.ok(serverIds.includes("r0.0.1.0.0"));
  assert.ok(serverIds.includes("b0.0"));

  // Check browser partFn produces the exact same resource IDs under withPart(..., boundary=true).
  const browserIds = [];
  const fakePage = { read: (id) => { browserIds.push(id); return undefined; }, waits: new Map(), sameTime: (f) => f() };
  withPart(fakePage, "0", () => {
    // Outside boundary: partFn must NOT shift IDs.
    const noSub = partFn(() => {
      resource(() => new Promise(() => {}), () => {});
      return () => {};
    });
    noSub();
    // Simulate entering suspense boundary 0.1 (after the root resource 0.0).
    withPart(fakePage, "0.0", () => {
      const s0 = partFn(() => {
        resource(() => new Promise(() => {}), () => {});
        return () => {};
      });
      s0();
      const s1 = partFn(() => {
        return () => withPart(fakePage, "0.0.1.0", () => {
          resource(() => new Promise(() => {}), () => {});
        }, true);
      });
      s1();
    }, true);
  }, false);
  assert.deepEqual(browserIds, ["r0.0", "r0.0.0.0", "r0.0.1.0.0"]);
});

test("partOut preserves select context across sub-part boundary", async () => {
  const g = deferred();
  const view = () => (out) => suspenseOut(out, (o) => {
    o.select.push("b");
    partOut(o, (s) => {
      const v = resourceOut(() => g.promise).get();
      s.push("<option" + (s.select[s.select.length - 1] === v._0 ? " selected" : "") + ">" + v._0 + "</option>");
    });
    o.select.pop();
  }, () => (o) => o.push("wait"));

  const p = drain(renderToStream(view, ctx));
  await tick();
  g.resolve("b");
  const html = await p;
  assert.match(html, /<option selected>b<\/option>/);
});

test("follow coalesces 100 sibling loads resolving in the same turn into one retry", async () => {
  const n = 100;
  const gates = Array.from({ length: n }, deferred);
  let attempts = 0;
  const items = Array.from({ length: n }, (_, i) => i);
  const view = () => (out) => suspenseOut(out, (o) => {
    attempts++;
    eachOut(o, items, (i) => i, (i) => (s) => {
      const v = resourceOut(() => gates[i].promise).get();
      s.push("<li>" + v._0 + "</li>");
    });
  }, () => (o) => o.push("wait"));

  const done = drain(renderToStream(view, ctx));
  await tick();
  assert.equal(attempts, 1);
  for (let i = 0; i < n; i++) gates[i].resolve("r" + i);
  const html = await done;
  assert.equal(attempts, 2);
  assert.match(html, /<li>r0<\/li>.*<li>r99<\/li>/);
});

test("follow handles 100 sibling loads resolving one by one without quadratic retries", async () => {
  const n = 100;
  const gates = Array.from({ length: n }, deferred);
  let attempts = 0, rowRuns = 0;
  const items = Array.from({ length: n }, (_, i) => i);
  const view = () => (out) => suspenseOut(out, (o) => {
    attempts++;
    eachOut(o, items, (i) => i, (i) => (s) => {
      rowRuns++;
      const v = resourceOut(() => gates[i].promise).get();
      s.push("<li>" + v._0 + "</li>");
    });
  }, () => (o) => o.push("wait"));

  const done = drain(renderToStream(view, ctx));
  await tick();
  assert.equal(attempts, 1);
  for (let i = 0; i < n; i++) {
    gates[i].resolve("r" + i);
    await tick();
  }
  const html = await done;
  assert.equal(attempts, 2);
  assert.equal(rowRuns, 2 * n);
  assert.match(html, /<li>r0<\/li>.*<li>r99<\/li>/);
});

test("concurrency limit caps in-flight loads at 16 and starts queued loads in page order", async () => {
  const n = 40;
  const gates = Array.from({ length: n }, deferred);
  const started = [];
  let inFlight = 0, maxInFlight = 0;
  let onStart = null;
  const nextStart = () => new Promise((res) => { onStart = res; });
  const items = Array.from({ length: n }, (_, i) => i);
  const view = () => (out) => suspenseOut(out, (o) => {
    eachOut(o, items, (i) => i, (i) => (s) => {
      const v = resourceOut(async () => {
        started.push(i);
        inFlight++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        if (onStart) { const w = onStart; onStart = null; w(i); }
        try { return await gates[i].promise; } finally { inFlight--; }
      }).get();
      s.push("<li>" + v._0 + "</li>");
    });
  }, () => (o) => o.push("wait"));

  const done = drain(renderToStream(view, ctx));
  await tick();
  assert.equal(started.length, 16);
  assert.deepEqual(started, Array.from({ length: 16 }, (_, i) => i));
  assert.equal(maxInFlight, 16);

  // Resolving an out-of-order slot must still start the next queued load in page order (16).
  const p16 = nextStart();
  gates[3].resolve("r3");
  assert.equal(await p16, 16);
  assert.equal(maxInFlight, 16);

  // Drain all remaining loads in reverse order of active slots.
  for (let i = 0; i < n; i++) {
    if (i !== 3) gates[i].resolve("r" + i);
  }
  const html = await done;
  assert.equal(maxInFlight, 16);
  assert.deepEqual(started, Array.from({ length: n }, (_, i) => i));
  assert.match(html, /<li>r0<\/li><li>r1<\/li>.*<li>r39<\/li>/);
});

test("nested Suspense, dependent chains, and nested renderToStream never deadlock on the limit", async () => {
  const n = 20;
  const g1 = Array.from({ length: n }, deferred);
  const g2 = Array.from({ length: n }, deferred);
  const innerGates = [deferred(), deferred(), deferred(), deferred()];
  const nestedStreamGate = deferred();
  let inFlight = 0, maxInFlight = 0;
  const track = (p) => async () => {
    inFlight++;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    try { return await p; } finally { inFlight--; }
  };
  const view = () => (out) => suspenseOut(out, (o) => {
    // 20 siblings (> 16 limit), each with a dependent second load.
    eachOut(o, Array.from({ length: n }, (_, i) => i), (i) => i, (i) => (s) => {
      const a = resourceOut(track(g1[i].promise)).get();
      const b = resourceOut(track(g2[i].promise)).get();
      s.push("<p>" + a._0 + ":" + b._0 + "</p>");
    });
    // 4 siblings with nested Suspense boundaries.
    for (let j = 0; j < 4; j++) {
      partOut(o, (s) => {
        suspenseOut(s, (inner) => {
          const v = resourceOut(track(innerGates[j].promise)).get();
          inner.push("<i>" + v._0 + "</i>");
        }, () => (f) => f.push("w"));
      });
    }
    // Sibling whose load itself runs a nested renderToStream (must use its own per-render limit).
    partOut(o, (s) => {
      const v = resourceOut(async () => {
        const subView = () => (so) => suspenseOut(so, (si) => {
          const sv = resourceOut(() => nestedStreamGate.promise).get();
          si.push("<em>" + sv._0 + "</em>");
        }, () => (sf) => sf.push("sw"));
        const p = drain(renderToStream(subView, ctx));
        nestedStreamGate.resolve("sub");
        return await p;
      }).get();
      s.push("<section>" + (v.tag && v._0.includes("<em>sub</em>") ? "ok" : "bad") + "</section>");
    });
  }, () => (o) => o.push("wait"));

  const done = drain(renderToStream(view, ctx));
  await tick();
  assert.equal(maxInFlight, 16);
  for (let i = 0; i < n; i++) g1[i].resolve("a" + i);
  for (let i = 0; i < n; i++) g2[i].resolve("b" + i);
  for (let j = 0; j < 4; j++) innerGates[j].resolve("in" + j);
  const html = await done;
  assert.ok(maxInFlight <= 16);
  assert.match(html, /<p>a0:b0<\/p>.*<p>a19:b19<\/p>/);
  assert.match(html, /<i>in0<\/i>.*<i>in3<\/i>/);
  assert.match(html, /<section>ok<\/section>/);
});

test("cancelled stream never starts queued loads after reader disconnects", async () => {
  const n = 50;
  const gates = Array.from({ length: n }, deferred);
  const started = [];
  const items = Array.from({ length: n }, (_, i) => i);
  const view = () => (out) => suspenseOut(out, (o) => {
    eachOut(o, items, (i) => i, (i) => (s) => {
      const v = resourceOut(() => { started.push(i); return gates[i].promise; }).get();
      s.push("<li>" + v._0 + "</li>");
    });
  }, () => (o) => o.push("wait"));

  const reader = renderToStream(view, ctx).getReader();
  await reader.read();
  await tick();
  assert.equal(started.length, 16);

  await reader.cancel();
  for (let i = 0; i < 16; i++) gates[i].resolve("r" + i);
  await tick();
  await tick();
  assert.equal(started.length, 16);
});

test("failing load beyond concurrency limit renders error fallback or None in exact slot", async () => {
  const n = 25;
  const gatesErr = Array.from({ length: n }, deferred);
  const items = Array.from({ length: n }, (_, i) => i);
  const viewErr = () => (out) => suspenseOut(out, (o) => {
    eachOut(o, items, (i) => i, (i) => (s) => {
      const v = resourceOut(() => gatesErr[i].promise).get();
      s.push("<li>" + v._0 + "</li>");
    });
  }, () => (o) => o.push("wait"), () => (o) => o.push("err"));

  const pErr = drain(renderToStream(viewErr, ctx));
  await tick();
  gatesErr[2].reject(new Error("boom-limit"));
  for (let i = 0; i < n; i++) if (i !== 2) gatesErr[i].resolve("r" + i);
  const htmlErr = await pErr;
  assert.match(htmlErr, /data-bad>err<\/template>/);

  const gatesNone = Array.from({ length: n }, deferred);
  const viewNone = () => (out) => suspenseOut(out, (o) => {
    eachOut(o, items, (i) => i, (i) => (s) => {
      const v = resourceOut(() => gatesNone[i].promise).get();
      s.push("<li>" + (v.tag ? v._0 : "none") + "</li>");
    });
  }, () => (o) => o.push("wait"));

  const pNone = drain(renderToStream(viewNone, ctx));
  await tick();
  gatesNone[20].reject(new Error("boom-queued"));
  for (let i = 0; i < n; i++) if (i !== 20) gatesNone[i].resolve("r" + i);
  const htmlNone = await pNone;
  assert.match(htmlNone, /<li>r19<\/li><li>none<\/li><li>r21<\/li>/);
});

test("nested partOut and direct resource in same boundary keep exact order and output", async () => {
  const gA = deferred(), gB = deferred(), gDirect = deferred(), gAfter = deferred();
  const view = () => (out) => suspenseOut(out, (o) => {
    partOut(o, (parent) => {
      partOut(parent, (c) => { const v = resourceOut(() => gA.promise).get(); c.push("<a>" + v._0 + "</a>"); });
      partOut(parent, (c) => { const v = resourceOut(() => gB.promise).get(); c.push("<b>" + v._0 + "</b>"); });
    });
    const d = resourceOut(() => gDirect.promise).get();
    o.push("<d>" + d._0 + "</d>");
    partOut(o, (after) => {
      const v = resourceOut(() => gAfter.promise).get();
      after.push("<e>" + v._0 + "</e>");
    });
  }, () => (o) => o.push("wait"));

  const p = drain(renderToStream(view, ctx));
  await tick();
  gDirect.resolve("D");
  await tick();
  gAfter.resolve("E");
  gB.resolve("B");
  gA.resolve("A");
  const html = await p;
  assert.match(html, /<template id="app-b0\.0"><a>A<\/a><b>B<\/b><d>D<\/d><e>E<\/e><\/template>/);
});

test("eachOut with marks wraps changing rows and starts row loads in parallel", async () => {
  const gates = [deferred(), deferred()];
  const started = [];
  const view = () => (out) => suspenseOut(out, (o) => {
    eachOut(o, [0, 1], (i) => i, (i) => {
      const r = resourceOut(async () => { started.push(i); return gates[i].promise; });
      const v = r.get();
      return (s) => s.push("<p>" + (v.tag ? v._0 : "-") + "</p>");
    }, true);
  }, () => (o) => o.push("wait"));

  const done = drain(renderToStream(view, ctx));
  await tick();
  assert.deepEqual(started, [0, 1]);
  gates[1].resolve("B");
  gates[0].resolve("A");
  const html = await done;
  assert.match(html, /<template id="app-b0\.0"><!--\[--><p>A<\/p><!--\]--><!--\[--><p>B<\/p><!--\]--><\/template>/);
  assert.match(html, /id="app-r0\.0\.0\.0"/);
  assert.match(html, /id="app-r0\.0\.1\.0"/);
});

test("renderToStatic runs sibling loads via stream.load under limit and matches island sub-part IDs", async () => {
  const n = 20;
  const gates = Array.from({ length: n }, deferred);
  let inFlight = 0, maxInFlight = 0;
  const islandGates = [deferred(), deferred()];
  const islandView = () => (out) => {
    partOut(out, (s) => { const v = resourceOut(() => islandGates[0].promise).get(); s.push("<a>" + v._0 + "</a>"); });
    partOut(out, (s) => { const v = resourceOut(() => islandGates[1].promise).get(); s.push("<b>" + v._0 + "</b>"); });
  };
  const view = () => (out) => {
    eachOut(out, Array.from({ length: n }, (_, i) => i), (i) => i, (i) => (s) => {
      const v = resourceOut(async () => {
        inFlight++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        try { return await gates[i].promise; } finally { inFlight--; }
      }).get();
      s.push("<li>" + v._0 + "</li>");
    });
    islandOut(out, "mod#Widget", "load", islandView, ctx, { k: 1 });
  };

  const pending = renderToStatic(view, ctx, {}, { title: "t", script: "/islands/start.js" });
  await tick();
  assert.equal(maxInFlight, 16);
  for (let i = 0; i < n; i++) gates[i].resolve("r" + i);
  islandGates[0].resolve("ia");
  islandGates[1].resolve("ib");
  const html = await pending;
  assert.equal(maxInFlight, 16);
  assert.match(html, /<li>r0<\/li>.*<li>r19<\/li>/);
  assert.match(html, /<!--island:0\.20--><a>ia<\/a><b>ib<\/b><!--\]-->/);

  // Verify the island's serialized data keys match client takeIsland (withPart(..., boundary=true) + partFn).
  const m = html.match(/<script type="application\/json" id="bls-islands">([\s\S]*?)<\/script>/);
  assert.ok(m);
  const { islands } = stateIn(m[1]);
  assert.equal(islands.length, 1);
  const island = islands[0];
  const clientKeys = [];
  const fakePage = { read: (k) => { clientKeys.push(k); return island.data[k]; }, waits: new Map(), sameTime: (f) => f() };
  withPart(fakePage, island.id, () => {
    partFn(() => { resource(() => new Promise(() => {}), () => {}); return () => {}; })();
    partFn(() => { resource(() => new Promise(() => {}), () => {}); return () => {}; })();
  }, true);
  assert.deepEqual(clientKeys, Object.keys(island.data));
  assert.equal(island.data[clientKeys[0]].v._0, "ia");
  assert.equal(island.data[clientKeys[1]].v._0, "ib");
});

test("islandOut on a streamed page runs inside partOut and matches partFn IDs", async () => {
  const g0 = deferred(), g1 = deferred();
  const started = [];
  const child = (name, gate) => () => (out) => {
    const v = resourceOut(async () => { started.push(name); return gate.promise; }).get();
    out.push("<span>" + v._0 + "</span>");
  };
  const view = () => (out) => suspenseOut(out, (o) => {
    islandOut(o, "mod#A", "load", child("a", g0), ctx, {});
    islandOut(o, "mod#B", "load", child("b", g1), ctx, {});
  }, () => (o) => o.push("wait"));

  const done = drain(renderToStream(view, ctx));
  await tick();
  assert.deepEqual(started, ["a", "b"]);
  g0.resolve("A");
  g1.resolve("B");
  const html = await done;
  assert.match(html, /<template id="app-b0\.0"><span>A<\/span><span>B<\/span><\/template>/);
  assert.match(html, /id="app-r0\.0\.0\.0"/);
  assert.match(html, /id="app-r0\.0\.1\.0"/);
});
