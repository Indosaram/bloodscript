import { test } from "node:test";
import assert from "node:assert/strict";
import * as $ from "./html.js";
import { setTaskErrorHandler, Trap } from "./core.js";
import { stateOut, stateIn, renderToStream, resourceOut, suspenseOut, textOut, partOut, eachOut, islandOut, renderToStatic, renderToString } from "./html.js";
import { BsMap, BsSet } from "./collections.js";
import { withPart, partFn, resource, suspense, portal } from "./async.js";
import * as html from "./html.js";
import { clientOnly, hydrate, hydrateIn, renderTo, takeIslands } from "./hydrate.js";
import * as runtimeIndex from "./index.js";
import { errorBoundary, errorBoundaryOut } from "./error_boundary.js";
import { createHeadCollector, headOut, renderHead } from "./head.js";
import { document as fakeDoc, install as installDom } from "./dom.js";
import { adopt, close, dispose, end, mount, nextNode, open, render, scope, show, signal, template, text, textIn, withCursor } from "./ui.js";

const ctx = { std$Clock: { now_ms: () => 0 } };
const gate = () => {
  let open, fail;
  const wait = new Promise((ok, no) => { open = ok; fail = no; });
  return { wait, open, fail };
};

// Minimal DOM supporting comment markers, templates, TreeWalker, and script execution for reveal tests.
function makeDom() {
  const byId = new Map();
  let walkerCalls = 0, walkedNodes = 0;

  class Node {
    constructor(nodeType, data = "") {
      this.nodeType = nodeType;
      this.data = data;
      this.parentNode = null;
      this.childNodes = [];
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const xs = this.parentNode.childNodes, i = xs.indexOf(this);
      return i >= 0 && i + 1 < xs.length ? xs[i + 1] : null;
    }
    append(node) {
      if (node.nodeType === 11) {
        for (const c of node.childNodes.slice()) this.append(c);
        return;
      }
      if (node.parentNode) node.remove();
      node.parentNode = this;
      this.childNodes.push(node);
    }
    remove() {
      if (!this.parentNode) return;
      const xs = this.parentNode.childNodes, i = xs.indexOf(this);
      if (i >= 0) xs.splice(i, 1);
      this.parentNode = null;
    }
    after(node) {
      const p = this.parentNode;
      if (!p) return;
      const xs = p.childNodes, at = xs.indexOf(this) + 1;
      const items = node.nodeType === 11 ? node.childNodes.slice() : [node];
      for (const c of items) {
        if (c.parentNode) c.remove();
        c.parentNode = p;
      }
      xs.splice(at, 0, ...items);
    }
  }
  class Element extends Node {
    constructor(tag, id, dataset = {}) {
      super(1);
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.dataset = dataset;
      if (tag === "template") this.content = new Node(11);
      if (id) byId.set(id, this);
    }
  }

  // Parses the small HTML subset emitted by renderToStream: comments, divs, templates, scripts, and simple elements.
  function parseInto(parent, html, scripts) {
    const stack = [parent];
    const re = /<!--([\s\S]*?)-->|<(\/?)([a-zA-Z0-9-]+)([^>]*)>|([^<]+)/g;
    let m;
    while ((m = re.exec(html))) {
      const cur = stack[stack.length - 1];
      if (m[1] !== undefined) {
        cur.append(new Node(8, m[1]));
      } else if (m[3]) {
        const closing = m[2] === "/", tag = m[3].toLowerCase(), attrs = m[4];
        if (closing) {
          if (stack.length > 1) stack.pop();
        } else if (tag === "script") {
          const end = html.indexOf("</script>", re.lastIndex);
          const body = html.slice(re.lastIndex, end);
          re.lastIndex = end + 9;
          const id = /id="([^"]*)"/.exec(attrs)?.[1];
          const nonce = /nonce="([^"]*)"/.exec(attrs)?.[1];
          const type = /type="([^"]*)"/.exec(attrs)?.[1];
          const el = new Element("script", id);
          el.textContent = body;
          el.nonce = nonce;
          el.type = type;
          scripts.push(el);
        } else {
          const id = /id="([^"]*)"/.exec(attrs)?.[1];
          const dataset = /\bdata-bad\b/.test(attrs) ? { bad: "" } : {};
          const el = new Element(tag, id, dataset);
          cur.append(el);
          stack.push(tag === "template" ? el.content : el);
        }
      } else if (m[5]) {
        cur.append(new Node(3, m[5]));
      }
    }
  }

  const root = new Node(11);
  const document = {
    getElementById: (id) => byId.get(id) ?? null,
    createTreeWalker(node, what) {
      walkerCalls++;
      const list = [];
      const visit = (n) => {
        for (const c of n.childNodes) {
          if (what === 128 && c.nodeType === 8) list.push(c);
          visit(c);
        }
      };
      visit(node);
      let i = 0;
      return {
        nextNode() {
          if (i >= list.length) return null;
          walkedNodes++;
          return list[i++];
        },
      };
    },
  };

  function runChunk(html) {
    const scripts = [];
    parseInto(root, html, scripts);
    const prevDoc = globalThis.document;
    globalThis.document = document;
    try {
      for (const s of scripts) {
        if (s.type === "application/json") continue;
        new Function(s.textContent)();
      }
    } finally {
      globalThis.document = prevDoc;
    }
    return scripts;
  }

  function serialize(node) {
    if (node.nodeType === 8) return "<!--" + node.data + "-->";
    if (node.nodeType === 3) return node.data;
    const tag = node.tagName.toLowerCase();
    return "<" + tag + ">" + node.childNodes.map(serialize).join("") + "</" + tag + ">";
  }

  return {
    document,
    runChunk,
    serialize: (id) => byId.get(id).childNodes.map(serialize).join(""),
    stats: () => ({ walkerCalls, walkedNodes }),
  };
}

async function collect(stream) {
  const dec = new TextDecoder();
  let text = "";
  for await (const chunk of stream) text += dec.decode(chunk, { stream: true });
  return text + dec.decode();
}

test("reveal indexes pending markers once instead of rescanning the app on every boundary", async () => {
  // Fails on the old code: old reveal called createTreeWalker once per boundary (40 calls, >8000 walked comments).
  const rows = 200, bounds = 40;
  const view = () => (out) => {
    for (let i = 0; i < rows; i++) out.push("<!--[--><p>r</p><!--]-->");
    for (let i = 0; i < bounds; i++) {
      $.suspenseOut(
        out,
        (o) => { const r = $.resourceOut(async () => i); const v = r.get(); o.push("<b>" + (v.tag ? v._0 : "") + "</b><!--]-->"); },
        () => (o) => o.push("<i>wait</i><!--]-->"),
      );
    }
  };
  const html = await collect($.renderToStream(view, ctx));
  const dom = makeDom();
  dom.runChunk(html);
  const out = dom.serialize("app");
  assert.equal(out.includes("<i>wait</i>"), false);
  assert.equal(out.includes("<b>0</b>"), true);
  assert.equal(out.includes("<b>39</b>"), true);
  const { walkerCalls, walkedNodes } = dom.stats();
  assert.equal(walkerCalls, 1);
  // 200 rows * 2 comments + 40 boundaries * 2 comments = 480 comments walked once.
  assert.equal(walkedNodes, rows * 2 + bounds * 2);
});

test("reveal handles nested boundaries arriving inside a revealed template", async () => {
  // Fails if revealed templates with pending children are not indexed into e.$b.
  const outerGate = gate(), innerGate = gate();
  const view = () => (out) => {
    $.suspenseOut(
      out,
      (o) => {
        const a = $.resourceOut(() => outerGate.wait);
        const av = a.get();
        o.push("<div>" + (av.tag ? av._0 : ""));
        $.suspenseOut(
          o,
          (o2) => {
            const b = $.resourceOut(() => innerGate.wait);
            const bv = b.get();
            o2.push("<span>" + (bv.tag ? bv._0 : "") + "</span><!--]-->");
          },
          () => (o2) => o2.push("<em>inner-wait</em><!--]-->"),
        );
        o.push("</div><!--]-->");
      },
      () => (o) => o.push("<em>outer-wait</em><!--]-->"),
    );
  };
  const dom = makeDom();
  const dec = new TextDecoder();
  const reader = $.renderToStream(view, ctx).getReader();

  // Shell chunk arrives first.
  const c0 = await reader.read();
  dom.runChunk(dec.decode(c0.value));
  assert.equal(dom.serialize("app").includes("<em>outer-wait</em>"), true);

  // Release outer boundary; inner stays pending.
  outerGate.open("OUTER:");
  while (!dom.serialize("app").includes("<em>inner-wait</em>")) {
    const c = await reader.read();
    assert.equal(c.done, false);
    dom.runChunk(dec.decode(c.value));
  }
  assert.equal(dom.serialize("app").includes("OUTER:"), true);
  assert.equal(dom.serialize("app").includes("<em>outer-wait</em>"), false);

  // Release inner boundary.
  innerGate.open("INNER");
  for (;;) {
    const c = await reader.read();
    if (c.done) break;
    dom.runChunk(dec.decode(c.value));
  }
  const finalHtml = dom.serialize("app");
  assert.equal(finalHtml.includes("<span>INNER</span>"), true);
  assert.equal(finalHtml.includes("<em>inner-wait</em>"), false);
  // 1 walk on app root + 1 walk on outer template (which had a pending child).
  assert.equal(dom.stats().walkerCalls, 2);
});

test("reveal isolates multiple apps on one page and preserves CSP nonces", async () => {
  const g1 = gate(), g2 = gate();
  const makeView = (g, label) => () => (out) => {
    $.suspenseOut(
      out,
      (o) => { const r = $.resourceOut(() => g.wait); const v = r.get(); o.push("<b>" + label + ":" + (v.tag ? v._0 : "") + "</b><!--]-->"); },
      () => (o) => o.push("<i>" + label + "-wait</i><!--]-->"),
    );
  };
  const r1 = $.renderToStream(makeView(g1, "A"), ctx, {}, { id: "app1", nonce: "n1" }).getReader();
  const r2 = $.renderToStream(makeView(g2, "B"), ctx, {}, { id: "app2", nonce: "n2" }).getReader();
  const dom = makeDom();
  const dec = new TextDecoder();

  const s1 = dom.runChunk(dec.decode((await r1.read()).value));
  const s2 = dom.runChunk(dec.decode((await r2.read()).value));
  assert.equal(s1.every((s) => s.nonce === "n1"), true);
  assert.equal(s2.every((s) => s.nonce === "n2"), true);

  // Resolve app2 first, then app1, after both shells have defined $bls.
  g2.open("2");
  for (;;) {
    const c = await r2.read();
    if (c.done) break;
    const scripts = dom.runChunk(dec.decode(c.value));
    assert.equal(scripts.every((s) => s.nonce === "n2"), true);
  }
  assert.equal(dom.serialize("app2").includes("<b>B:2</b>"), true);
  assert.equal(dom.serialize("app1").includes("<i>A-wait</i>"), true);

  g1.open("1");
  for (;;) {
    const c = await r1.read();
    if (c.done) break;
    const scripts = dom.runChunk(dec.decode(c.value));
    assert.equal(scripts.every((s) => s.nonce === "n1"), true);
  }
  assert.equal(dom.serialize("app1").includes("<b>A:1</b>"), true);
});

test("reveal hands off to $arrive after hydration and clears the cached marker map", async () => {
  const g1 = gate(), g2 = gate();
  const view = () => (out) => {
    $.suspenseOut(
      out,
      (o) => { const r = $.resourceOut(() => g1.wait); const v = r.get(); o.push("<b>" + (v.tag ? v._0 : "") + "</b><!--]-->"); },
      () => (o) => o.push("<i>w1</i><!--]-->"),
    );
    $.suspenseOut(
      out,
      (o) => { const r = $.resourceOut(() => g2.wait); const v = r.get(); o.push("<b>" + (v.tag ? v._0 : "") + "</b><!--]-->"); },
      () => (o) => o.push("<i>w2</i><!--]-->"),
    );
  };
  const dom = makeDom();
  const dec = new TextDecoder();
  const reader = $.renderToStream(view, ctx).getReader();

  dom.runChunk(dec.decode((await reader.read()).value));
  g1.open("first");
  while (!dom.serialize("app").includes("<b>first</b>")) {
    const c = await reader.read();
    dom.runChunk(dec.decode(c.value));
  }
  const appEl = dom.document.getElementById("app");
  assert.equal(appEl.$b instanceof Map, true);

  // Hydration takes over.
  const arrived = [];
  appEl.$arrive = (k) => arrived.push(k);
  g2.open("second");
  for (;;) {
    const c = await reader.read();
    if (c.done) break;
    dom.runChunk(dec.decode(c.value));
  }
  assert.equal(appEl.$b, 0);
  assert.equal(arrived.some((k) => k.startsWith("r")), true);
  assert.equal(arrived.some((k) => k.startsWith("b")), true);
});

test("reveal removes nested fallback comments and marks failed boundaries with x", async () => {
  const seen = [];
  setTaskErrorHandler((e) => seen.push(e.message));
  try {
    const g = gate();
    const view = () => (out) => {
      $.suspenseOut(
        out,
        (o) => { const r = $.resourceOut(() => g.wait); const v = r.get(); o.push("<b>" + (v.tag ? v._0 : "") + "</b><!--]-->"); },
        () => (o) => o.push("<!--[--><i>nested</i><!--]--><i>after</i><!--]-->"),
        () => (o) => o.push("<u>failed</u><!--]-->"),
      );
    };
    const dom = makeDom();
    const dec = new TextDecoder();
    const reader = $.renderToStream(view, ctx).getReader();
    dom.runChunk(dec.decode((await reader.read()).value));
    g.fail(new Error("boom"));
    for (;;) {
      const c = await reader.read();
      if (c.done) break;
      dom.runChunk(dec.decode(c.value));
    }
    const out = dom.serialize("app");
    assert.equal(out.includes("<!--x0.0--><u>failed</u>"), true);
    assert.equal(out.includes("nested"), false);
    assert.equal(out.includes("after"), false);
    assert.deepEqual(seen, ["boom"]);
  } finally {
    setTaskErrorHandler((e) => { console.error(e); });
  }
});

test("renderToStream stops cleanly when the stream is cancelled mid-flight", async () => {
  const g = gate();
  const view = () => (out) => {
    $.suspenseOut(
      out,
      (o) => { const r = $.resourceOut(() => g.wait); const v = r.get(); o.push("<b>" + (v.tag ? v._0 : "") + "</b><!--]-->"); },
      () => (o) => o.push("<i>wait</i><!--]-->"),
    );
  };
  const reader = $.renderToStream(view, ctx).getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  await reader.cancel();
  g.open("late");
  const next = await reader.read();
  assert.equal(next.done, true);
});

const gate_StreamReleaseS = () => {
  const g = {};
  g.wait = new Promise((ok, no) => { g.open = ok; g.fail = no; });
  return g;
};

const flush = () => new Promise((r) => setTimeout(r, 0));

const readAll = async (rs) => {
  const reader = rs.getReader(), dec = new TextDecoder();
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += dec.decode(value, { stream: true });
  }
  return out + dec.decode();
};

test("nested boundary can still read a resource created in an outer boundary after the outer flushes", async () => {
  const outer = gate_StreamReleaseS(), inner = gate_StreamReleaseS();
  const view = () => (out) => {
    $.suspenseOut(out, (o) => {
      const rOuter = $.resourceOut(() => outer.wait);
      $.suspenseOut(o, (o2) => {
        const rInner = $.resourceOut(() => inner.wait);
        const a = rOuter.get(), b = rInner.get();
        o2.push("<span>" + a._0 + ":" + b._0 + "</span>");
      }, () => (o2) => o2.push("inner-wait"));
      const a = rOuter.get();
      o.push("<p>" + a._0 + "</p>");
    }, () => (o) => o.push("outer-wait"));
  };
  const rs = $.renderToStream(view, ctx);
  const done = readAll(rs);
  outer.open("OUT");
  await flush();
  inner.open("IN");
  const html = await done;
  assert.match(html, /<p>OUT<\/p>/);
  assert.match(html, /<span>OUT:IN<\/span>/);
});

test("outer boundary with several nested boundaries arriving in any order", async () => {
  const outer = gate_StreamReleaseS(), g1 = gate_StreamReleaseS(), g2 = gate_StreamReleaseS(), g3 = gate_StreamReleaseS();
  const view = () => (out) => {
    $.suspenseOut(out, (o) => {
      const rOuter = $.resourceOut(() => outer.wait);
      const a = rOuter.get();
      o.push("<p>" + a._0 + "</p>");
      $.suspenseOut(o, (o2) => {
        const r1 = $.resourceOut(() => g1.wait);
        o2.push("<i>1:" + a._0 + ":" + r1.get()._0 + "</i>");
      }, () => (o2) => o2.push("w1"));
      $.suspenseOut(o, (o2) => {
        const r2 = $.resourceOut(() => g2.wait);
        o2.push("<i>2:" + a._0 + ":" + r2.get()._0 + "</i>");
      }, () => (o2) => o2.push("w2"));
      $.suspenseOut(o, (o2) => {
        const r3 = $.resourceOut(() => g3.wait);
        o2.push("<i>3:" + a._0 + ":" + r3.get()._0 + "</i>");
      }, () => (o2) => o2.push("w3"));
    }, () => (o) => o.push("outer-wait"));
  };
  const done = readAll($.renderToStream(view, ctx));
  outer.open("O");
  await flush();
  g3.open("C");
  await flush();
  g1.open("A");
  await flush();
  g2.open("B");
  const html = await done;
  assert.match(html, /<p>O<\/p>/);
  assert.match(html, /<i>1:O:A<\/i>/);
  assert.match(html, /<i>2:O:B<\/i>/);
  assert.match(html, /<i>3:O:C<\/i>/);
});

test("boundary re-attempted after a missing resource resolves reuses earlier resources", async () => {
  const g1 = gate_StreamReleaseS(), g2 = gate_StreamReleaseS();
  let calls1 = 0, calls2 = 0;
  const view = () => (out) => {
    $.suspenseOut(out, (o) => {
      const r1 = $.resourceOut(() => { calls1++; return g1.wait; });
      const r2 = $.resourceOut(() => { calls2++; return g2.wait; });
      o.push("<b>" + r1.get()._0 + "+" + r2.get()._0 + "</b>");
    }, () => (o) => o.push("wait"));
  };
  const done = readAll($.renderToStream(view, ctx));
  g1.open("A");
  await flush();
  g2.open("B");
  const html = await done;
  assert.equal(calls1, 1);
  assert.equal(calls2, 1);
  assert.match(html, /<b>A\+B<\/b>/);
});

test("loads settling after cancel do not encode, report errors, or re-attempt boundaries", async () => {
  const gOk = gate_StreamReleaseS(), gErr = gate_StreamReleaseS();
  let encoded = 0, errors = 0, attempts = 0;
  setTaskErrorHandler(() => { errors++; });
  try {
    const view = () => (out) => {
      $.suspenseOut(out, (o) => {
        attempts++;
        const r1 = $.resourceOut(() => gOk.wait);
        const r2 = $.resourceOut(() => gErr.wait);
        o.push("<b>" + r1.get()._0 + r2.get()._0 + "</b>");
      }, () => (o) => o.push("wait"));
    };
    const reader = $.renderToStream(view, ctx).getReader();
    await reader.read(); // shell
    const beforeCancelAttempts = attempts;
    await reader.cancel();
    gOk.open({ get v() { encoded++; return "ok"; } });
    gErr.fail(new Error("after cancel"));
    await flush();
    assert.equal(encoded, 0);
    assert.equal(errors, 0);
    assert.equal(attempts, beforeCancelAttempts);
  } finally {
    setTaskErrorHandler((e) => { console.error(e); });
  }
});

test("a load that depends on another starts without waiting for the reader", async () => {
  const g1 = gate_StreamReleaseS(), g2 = gate_StreamReleaseS();
  let step2Started = 0;
  const view = () => (out) => {
    $.suspenseOut(out, (o) => {
      const r1 = $.resourceOut(() => g1.wait);
      const a = r1.get();
      const r2 = $.resourceOut(() => { step2Started++; return g2.wait; });
      o.push("<b>" + a._0 + ":" + r2.get()._0 + "</b>");
    }, () => (o) => o.push("wait"));
  };
  const rs = $.renderToStream(view, ctx);
  await flush();
  assert.equal(step2Started, 0);
  g1.open("A");
  await flush();
  assert.equal(step2Started, 1);
  g2.open("B");
  const html = await readAll(rs);
  assert.match(html, /<b>A:B<\/b>/);
});

test("a two-step load is not started after cancel", async () => {
  const g1 = gate_StreamReleaseS(), g2 = gate_StreamReleaseS();
  let step2Started = 0;
  const view = () => (out) => {
    $.suspenseOut(out, (o) => {
      const r1 = $.resourceOut(() => g1.wait);
      const a = r1.get();
      const r2 = $.resourceOut(() => { step2Started++; return g2.wait; });
      o.push("<b>" + a._0 + ":" + r2.get()._0 + "</b>");
    }, () => (o) => o.push("wait"));
  };
  const reader = $.renderToStream(view, ctx).getReader();
  await reader.read(); // shell
  await reader.cancel();
  g1.open("A");
  await flush();
  assert.equal(step2Started, 0);
});

test("a task that has not begun when the stream is cancelled is skipped", async () => {
  let started = 0;
  const view = () => (out) => {
    $.suspenseOut(out, (o) => {
      const r = $.resourceOut(() => { started++; return Promise.resolve("A"); });
      o.push("<b>" + r.get()._0 + "</b>");
    }, () => (o) => o.push("wait"));
  };
  const rs = $.renderToStream(view, ctx);
  await rs.cancel();
  await flush();
  assert.equal(started, 0);
});

test("Bytes and F64Array use base64 when shorter and keep plain arrays when shorter", () => {
  const shortBytes = new Uint8Array([1, 2]);
  assert.deepEqual(JSON.parse(stateOut(shortBytes)), ["b", [1, 2]]);
  const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const encodedBytes = JSON.parse(stateOut(bytes));
  assert.equal(encodedBytes[0], "b");
  assert.equal(typeof encodedBytes[1], "string");

  const shortInts = new Float64Array([1, 2, 3]);
  assert.deepEqual(JSON.parse(stateOut(shortInts)), ["d", [1, 2, 3]]);

  // Large F64Array of counters, 2-decimal prices, and mostly zeros stay plain JSON.
  const counters = Float64Array.from({ length: 1000 }, (_, i) => i);
  assert.ok(Array.isArray(JSON.parse(stateOut(counters))[1]));
  const prices = Float64Array.from({ length: 1000 }, (_, i) => Math.round((i % 500) * 1.99 * 100) / 100);
  assert.ok(Array.isArray(JSON.parse(stateOut(prices))[1]));
  const zeros = new Float64Array(1000);
  zeros[7] = Math.PI;
  assert.ok(Array.isArray(JSON.parse(stateOut(zeros))[1]));

  // High-precision floats use base64.
  const floats = Float64Array.from({ length: 120 }, (_, i) => Math.sin(i + 1) * 1e6);
  const encodedFloats = JSON.parse(stateOut(floats));
  assert.equal(encodedFloats[0], "d");
  assert.equal(typeof encodedFloats[1], "string");
});

test("stateOut/stateIn preserves special floats, empty arrays, views, and odd alignment", () => {
  assert.equal(stateIn(stateOut(new Uint8Array(0))).length, 0);
  assert.equal(stateIn(stateOut(new Float64Array(0))).length, 0);

  const specials = new Float64Array([0, -0, NaN, Infinity, -Infinity, Number.MIN_VALUE, -1e300]);
  const decodedSpecials = stateIn(stateOut(specials));
  for (let i = 0; i < specials.length; i++) {
    assert.ok(Object.is(decodedSpecials[i], specials[i]), `mismatch at ${i}`);
  }

  // Non-zero byteOffset views into larger buffers (including odd offset for Bytes).
  const bigBytes = Uint8Array.from({ length: 50 }, (_, i) => (i * 17) & 255);
  const byteView = bigBytes.subarray(3, 19);
  assert.deepEqual(stateIn(stateOut(byteView)), byteView);

  const bigFloats = Float64Array.from({ length: 20 }, (_, i) => Math.sin(i + 1) * 123.456789);
  const floatView = bigFloats.subarray(3, 15);
  assert.deepEqual(stateIn(stateOut(floatView)), floatView);

  // Nested object containing both arrays plus plain-array decoding.
  const nested = { a: byteView, b: floatView, c: [1, 2, 3] };
  const rt = stateIn(stateOut(nested));
  assert.deepEqual(rt.a, byteView);
  assert.deepEqual(rt.b, floatView);
  assert.deepEqual(rt.c, [1, 2, 3]);

  assert.deepEqual(stateIn('["b",[0,127,255]]'), new Uint8Array([0, 127, 255]));
  const plainF64 = stateIn('["d",[1,["f","-0"],["f","NaN"],["f","Infinity"]]]');
  assert.ok(Object.is(plainF64[0], 1));
  assert.ok(Object.is(plainF64[1], -0));
  assert.ok(Number.isNaN(plainF64[2]));
  assert.ok(Object.is(plainF64[3], Infinity));
});

test("stateOut/stateIn round-trips random Bytes and F64Array", () => {
  let seed = 0x12345678;
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
  for (const n of [1, 2, 3, 7, 16, 100, 1025]) {
    const b = Uint8Array.from({ length: n }, () => (rand() * 256) | 0);
    assert.deepEqual(stateIn(stateOut(b)), b);
    const f = Float64Array.from({ length: n }, () => (rand() - 0.5) * 1e6);
    const rf = stateIn(stateOut(f));
    assert.equal(rf.length, f.length);
    for (let i = 0; i < n; i++) assert.ok(Object.is(rf[i], f[i]));
  }
});

test("stateIn decodes base64 without Uint8Array.fromBase64", () => {
  const b = Uint8Array.from({ length: 40000 }, (_, i) => i & 255);
  const f = Float64Array.from({ length: 500 }, (_, i) => (i === 0 ? -0 : i === 1 ? NaN : Math.sin(i) * 1e6));
  const sb = stateOut(b);
  const sf = stateOut(f);
  assert.equal(typeof JSON.parse(sb)[1], "string");
  assert.equal(typeof JSON.parse(sf)[1], "string");

  const savedFrom = Uint8Array.fromBase64;
  delete Uint8Array.fromBase64;
  try {
    assert.deepEqual(stateIn(sb), b);
    const rf = stateIn(sf);
    assert.equal(rf.length, f.length);
    for (let i = 0; i < f.length; i++) assert.ok(Object.is(rf[i], f[i]));
  } finally {
    if (savedFrom) Uint8Array.fromBase64 = savedFrom;
  }
});

const withProto = (value, extra = {}) => {
  const o = { ...extra };
  Object.defineProperty(o, "__proto__", { value, writable: true, enumerable: true, configurable: true });
  return o;
};

test("stateOut and stateIn round-trip records, special numbers, arrays, maps, and sets", () => {
  const map = new BsMap();
  map.entries.set("k1", [{ tag: 1, _0: 10n }, { count: 2, neg: -0 }]);
  const set = new BsSet();
  set.entries.set("s1", { name: "<tag>", vals: [1, 2n, undefined, NaN, Infinity, -Infinity] });
  const input = {
    now: 123,
    props: {
      big: 9007199254740993n,
      unit: undefined,
      negZero: -0,
      nan: NaN,
      inf: Infinity,
      ninf: -Infinity,
      bytes: new Uint8Array([1, 2, 255]),
      floats: new Float64Array([0.5, -0, NaN, Infinity]),
      list: [{ id: 1, map, set }],
    },
    stream: false,
  };

  const json = stateOut(input);
  assert.ok(!json.includes("<"), "stateOut must escape '<'");
  const out = stateIn(json);

  assert.equal(out.now, 123);
  assert.equal(out.stream, false);
  assert.equal(out.props.big, 9007199254740993n);
  assert.equal(out.props.unit, undefined);
  assert.ok(Object.is(out.props.negZero, -0));
  assert.ok(Number.isNaN(out.props.nan));
  assert.equal(out.props.inf, Infinity);
  assert.equal(out.props.ninf, -Infinity);
  assert.deepEqual(Array.from(out.props.bytes), [1, 2, 255]);
  assert.equal(out.props.floats[0], 0.5);
  assert.ok(Object.is(out.props.floats[1], -0));
  assert.ok(Number.isNaN(out.props.floats[2]));
  assert.equal(out.props.floats[3], Infinity);

  const rec = out.props.list[0];
  assert.equal(rec.id, 1);
  assert.ok(rec.map instanceof BsMap);
  const [mk, mv] = rec.map.entries.get("k1");
  assert.equal(mk.tag, 1);
  assert.equal(mk._0, 10n);
  assert.equal(mv.count, 2);
  assert.ok(Object.is(mv.neg, -0));

  assert.ok(rec.set instanceof BsSet);
  const sv = rec.set.entries.get("s1");
  assert.equal(sv.name, "<tag>");
  assert.equal(sv.vals[0], 1);
  assert.equal(sv.vals[1], 2n);
  assert.equal(sv.vals[2], undefined);
  assert.ok(Number.isNaN(sv.vals[3]));
  assert.equal(sv.vals[4], Infinity);
  assert.equal(sv.vals[5], -Infinity);
});

test("__proto__ stays an own property for unchanged and decoded values", () => {
  const nested = withProto({ a: 1 }, { id: 1 });
  const nestedOut = stateIn(stateOut(nested));
  assert.equal(Object.getPrototypeOf(nestedOut), Object.prototype);
  assert.ok(Object.hasOwn(nestedOut, "__proto__"));
  assert.deepEqual(nestedOut["__proto__"], { a: 1 });

  const nestedChanged = withProto({ a: 42n }, { id: 2 });
  const nestedChangedOut = stateIn(stateOut(nestedChanged));
  assert.equal(Object.getPrototypeOf(nestedChangedOut), Object.prototype);
  assert.ok(Object.hasOwn(nestedChangedOut, "__proto__"));
  assert.equal(nestedChangedOut["__proto__"].a, 42n);

  const directBig = withProto(42n, { id: 3 });
  const directBigOut = stateIn(stateOut(directBig));
  assert.equal(Object.getPrototypeOf(directBigOut), Object.prototype);
  assert.ok(Object.hasOwn(directBigOut, "__proto__"));
  assert.equal(directBigOut["__proto__"], 42n);

  const directArr = withProto([1, 2n], { id: 4 });
  const directArrOut = stateIn(stateOut(directArr));
  assert.equal(Object.getPrototypeOf(directArrOut), Object.prototype);
  assert.ok(Object.hasOwn(directArrOut, "__proto__"));
  assert.deepEqual(directArrOut["__proto__"], [1, 2n]);

  const directUnit = withProto(undefined, { id: 5 });
  const directUnitOut = stateIn(stateOut(directUnit));
  assert.equal(Object.getPrototypeOf(directUnitOut), Object.prototype);
  assert.ok(Object.hasOwn(directUnitOut, "__proto__"));
  assert.equal(directUnitOut["__proto__"], undefined);
});

test("stateOut does not mutate frozen caller values", () => {
  const inner = Object.freeze({ id: 7n, note: "hi", nested: Object.freeze({ x: -0 }) });
  const items = Object.freeze([inner]);
  const root = Object.freeze({ items, ok: true });
  const json = stateOut(root);
  const out = stateIn(json);
  assert.equal(out.items[0].id, 7n);
  assert.ok(Object.is(out.items[0].nested.x, -0));
  assert.equal(root.items[0].id, 7n);
  assert.ok(Array.isArray(root.items));
});

test("stateIn handles null and stateOut traps on functions", () => {
  assert.equal(stateIn("null"), null);
  assert.throws(() => stateOut({ fn: () => 1 }), (e) => e instanceof Trap && e.code === "panic");
});

const ctx_StreamBackpres = { std$Clock: { now_ms: () => 1000 } };

const gate_StreamBackpres = () => {
  const g = {};
  g.wait = new Promise((ok, no) => { g.open = ok; g.fail = no; });
  return g;
};

const flushMicrotasks = async (n = 8) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

const readAll_StreamBackpres = async (stream) => {
  const dec = new TextDecoder();
  const reader = stream.getReader();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += dec.decode(value, { stream: true });
  }
  return text + dec.decode();
};

test("backpressure renders only a little ahead of the reader", async () => {
  const gates = Array.from({ length: 8 }, gate_StreamBackpres), wide = "x".repeat(6000);
  let started = 0, rendered = 0;
  const view = () => (out) => {
    for (let i = 0; i < gates.length; i++) {
      suspenseOut(out, (o) => {
        const r = resourceOut(() => { started++; return gates[i].wait; });
        const v = r.get();
        rendered++;
        o.push("<p>" + textOut(v._0) + "</p>" + wide);
      }, () => (o) => o.push("<i>wait</i>"));
    }
  };
  const stream = renderToStream(view, ctx_StreamBackpres);
  await flushMicrotasks();
  // All top-level loads start at once before any read.
  assert.equal(started, 8);
  assert.equal(rendered, 0);

  // All loads finish while nobody is reading: after 16 KiB of HTML the boundaries wait as data.
  gates.forEach((g, i) => g.open("v" + i));
  await flushMicrotasks();
  assert.equal(rendered, 3);

  // Once the reader drains, every boundary renders and arrives in order.
  const html = await readAll_StreamBackpres(stream);
  assert.equal(rendered, 8);
  for (let i = 0; i < 8; i++) {
    assert.ok(html.includes("<p>v" + i + "</p>"));
    assert.ok(html.includes('"app-r0.' + i + '.0"'));
    assert.ok(html.includes('"app-b0.' + i + '"'));
  }
});

test("no deadlock when nobody reads until all loads have finished", async () => {
  const g1 = gate_StreamBackpres(), g2 = gate_StreamBackpres();
  const view = () => (out) => {
    suspenseOut(out, (o) => {
      const r1 = resourceOut(() => g1.wait);
      o.push("<b>" + textOut(r1.get()._0) + "</b>");
    }, () => (o) => o.push("<i>1</i>"));
    suspenseOut(out, (o) => {
      const r2 = resourceOut(() => g2.wait);
      o.push("<b>" + textOut(r2.get()._0) + "</b>");
    }, () => (o) => o.push("<i>2</i>"));
  };
  const stream = renderToStream(view, ctx_StreamBackpres);
  await flushMicrotasks();
  g1.open("one");
  g2.open("two");
  await flushMicrotasks();
  const html = await readAll_StreamBackpres(stream);
  assert.ok(html.includes("<b>one</b>"));
  assert.ok(html.includes("<b>two</b>"));
});

test("no deadlock with a reader that reads once and pauses, or on a 0-boundary page", async () => {
  // 0-boundary page closes cleanly after the shell.
  const emptyReader = renderToStream(() => (out) => out.push("<main>ok</main>"), ctx_StreamBackpres).getReader();
  const first = await emptyReader.read();
  assert.equal(first.done, false);
  assert.ok(new TextDecoder().decode(first.value).includes("<main>ok</main>"));
  assert.equal((await emptyReader.read()).done, true);

  // Reader asks once for the shell, waits for load, then reads the rest.
  const g = gate_StreamBackpres();
  const view = () => (out) => suspenseOut(out, (o) => {
    const r = resourceOut(() => g.wait);
    o.push("<span>" + textOut(r.get()._0) + "</span>");
  }, () => (o) => o.push("<i>loading</i>"));
  const reader = renderToStream(view, ctx_StreamBackpres).getReader();
  const shell = await reader.read();
  assert.equal(shell.done, false);
  assert.ok(new TextDecoder().decode(shell.value).includes("<i>loading</i>"));
  g.open("ready");
  const dec = new TextDecoder();
  let rest = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    rest += dec.decode(value, { stream: true });
  }
  rest += dec.decode();
  assert.ok(rest.includes("<span>ready</span>"));
});

test("sequential resources inside a boundary do not block a ready sibling", async () => {
  const g1 = gate_StreamBackpres(), g2 = gate_StreamBackpres(), g3 = gate_StreamBackpres();
  const view = () => (out) => {
    suspenseOut(out, (o) => {
      const a = resourceOut(() => g1.wait).get()._0;
      const b = resourceOut(() => g2.wait).get()._0;
      o.push("<p>" + a + "+" + b + "</p>");
    }, () => (o) => o.push("<i>w1</i>"));
    suspenseOut(out, (o) => {
      const c = resourceOut(() => g3.wait).get()._0;
      o.push("<p>" + c + "</p>");
    }, () => (o) => o.push("<i>w2</i>"));
  };
  const reader = renderToStream(view, ctx_StreamBackpres).getReader();
  const dec = new TextDecoder();
  await reader.read(); // shell
  // g1 and g3 finish while g2 is still pending; sibling g3 must still arrive before g2 opens.
  g1.open("A");
  g3.open("C");
  let seen = "";
  while (!seen.includes("<p>C</p>")) {
    const { done, value } = await reader.read();
    assert.equal(done, false);
    seen += dec.decode(value, { stream: true });
  }
  g2.open("B");
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    seen += dec.decode(value, { stream: true });
  }
  seen += dec.decode();
  assert.ok(seen.includes("<p>A+B</p>"));
});

test("cancel drops queued boundaries without rendering or encoding them", async () => {
  const g1 = gate_StreamBackpres(), g2 = gate_StreamBackpres();
  let rendered = 0;
  const view = () => (out) => {
    for (const g of [g1, g2]) {
      suspenseOut(out, (o) => {
        const r = resourceOut(() => g.wait);
        const v = r.get();
        rendered++;
        o.push("<p>" + v._0 + "</p>");
      }, () => (o) => o.push("<i>wait</i>"));
    }
  };
  const reader = renderToStream(view, ctx_StreamBackpres).getReader();
  await reader.read(); // shell
  await reader.cancel();
  g1.open("late1");
  g2.open("late2");
  await flushMicrotasks();
  assert.equal(rendered, 0);
});

test("failed resource and boundary errors report to onTaskError and close the stream", async () => {
  const errors = [];
  setTaskErrorHandler((e) => errors.push(e.message));
  try {
    const gBad = gate_StreamBackpres(), gThrow = gate_StreamBackpres();
    const view = () => (out) => {
      suspenseOut(
        out,
        (o) => { const r = resourceOut(() => gBad.wait); o.push("<p>" + r.get()._0 + "</p>"); },
        () => (o) => o.push("<i>w1</i>"),
        () => (o) => o.push("<b>err-fallback</b>")
      );
      suspenseOut(
        out,
        (o) => { const r = resourceOut(() => gThrow.wait); r.get(); throw new Error("boom"); },
        () => (o) => o.push("<i>w2</i>")
      );
    };
    const stream = renderToStream(view, ctx_StreamBackpres);
    await flushMicrotasks();
    gBad.fail(new Error("load-failed"));
    gThrow.open("ok");
    const html = await readAll_StreamBackpres(stream);
    assert.ok(html.includes("<b>err-fallback</b>"));
    assert.ok(html.includes("data-bad"));
    assert.deepEqual(errors.sort(), ["boom", "load-failed"]);
  } finally {
    setTaskErrorHandler((e) => { console.error(e); });
  }
});

test("large boundaries encode one at a time under a slow reader", async () => {
  const big = "x".repeat(20_000);
  const gates = [gate_StreamBackpres(), gate_StreamBackpres(), gate_StreamBackpres(), gate_StreamBackpres()];
  let rendered = 0;
  const view = () => (out) => {
    for (const g of gates) {
      suspenseOut(out, (o) => {
        const r = resourceOut(() => g.wait);
        const v = r.get();
        rendered++;
        o.push("<p>" + v._0 + "</p>");
      }, () => (o) => o.push("<i>w</i>"));
    }
  };
  const stream = renderToStream(view, ctx_StreamBackpres);
  await flushMicrotasks();
  for (const g of gates) g.open(big);
  await flushMicrotasks();
  // One is made ahead, which is already more than the limit.
  assert.equal(rendered, 1);

  const reader = stream.getReader();
  await reader.read(); // shell
  // First pull encodes only the first resource chunk (20KB >= BATCH), not all 4 boundaries.
  await reader.read();
  assert.equal(rendered, 1);
  // Drain the rest and confirm all 4 rendered.
  for (;;) {
    const { done } = await reader.read();
    if (done) break;
  }
  assert.equal(rendered, 4);
});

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

const ctx_StaticParallel = { std$Clock: { now_ms: () => 1700000000000 } };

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

  const pending = html.renderToStatic(view, ctx_StaticParallel);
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

  const pending = html.renderToStatic(view, ctx_StaticParallel);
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

  const pending = html.renderToStatic(view, ctx_StaticParallel, {}, { script: "/app.js" });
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

  const pending = html.renderToStatic(view, ctx_StaticParallel, {}, { script: "/app.js" });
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

  const pending = html.renderToStatic(view, ctx_StaticParallel);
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

  const pending = html.renderToStatic(view, ctx_StaticParallel);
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

const ctx_IslandStaticDa = { std$Clock: { now_ms: () => 42 } };

const parseIslands_IslandStaticDa = (html) => {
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
  const Page = () => (out) => islandOut(out, "Multi", "visible", Multi, ctx_IslandStaticDa, { label: "m" });
  const html = await renderToStatic(Page, ctx_IslandStaticDa, {}, { title: "multi", script: "/app.js" });
  assert.ok(html.includes("<!--island:0.0-->alpha,beta,7<!--]-->"));
  const { now, islands } = parseIslands_IslandStaticDa(html);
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
  const Page = () => (out) => islandOut(out, "Inner", "idle", Inner, ctx_IslandStaticDa, {});
  const html = await renderToStatic(Page, ctx_IslandStaticDa, {}, { title: "suspense", script: "/app.js" });
  assert.ok(html.includes("<!--island:0.0-->outer:<!--!0.0.1-->nested<!--]-->"));
  const { islands } = parseIslands_IslandStaticDa(html);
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
  const Page = () => (out) => islandOut(out, "Paused", "visible", Paused, ctx_IslandStaticDa, {});
  const done = renderToStatic(Page, ctx_IslandStaticDa, {}, { title: "paused", script: "/app.js" });
  await Promise.resolve();
  resolveFirst("one");
  await Promise.resolve();
  resolveSecond("two");
  const html = await done;
  assert.ok(visits >= 2, "expected island to be entered more than once");
  assert.ok(html.includes("<!--island:0.0-->one+two<!--]-->"));
  const { islands } = parseIslands_IslandStaticDa(html);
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
    for (let n = 0; n < 12; n++) islandOut(out, "Card", "visible", Card, ctx_IslandStaticDa, { n });
  };
  const html = await renderToStatic(Page, ctx_IslandStaticDa, {}, { title: "ids", script: "/app.js" });
  const { islands } = parseIslands_IslandStaticDa(html);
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
  const html = await renderToStatic(Page, ctx_IslandStaticDa, {}, { title: "static", script: "/app.js" });
  assert.ok(html.includes("<p>plain</p>"));
  assert.ok(!html.includes("bls-islands"));
  assert.ok(!html.includes("<script"));
});

const ctx_StaticPageNoSc = { std$Clock: { now_ms: () => 1700000000000 } };

test("static view omits state and scripts in renderToString and renderToStream", async () => {
  const Static = (_ctx, { title }) => (out) => { out.push("<h1>" + title + "</h1>"); };
  Static.static = true;
  const html = renderToString(Static, ctx_StaticPageNoSc, { title: "hi" });
  assert.equal(html, '<div id="app"><h1>hi</h1></div>');
  assert.ok(!html.includes("-state"));
  assert.ok(!html.includes("<script"));
  const streamed = await drain(renderToStream(Static, ctx_StaticPageNoSc, { title: "hi" }));
  assert.equal(streamed, '<div id="app"><h1>hi</h1></div>');
  assert.ok(!streamed.includes("$bls="));
  assert.ok(!streamed.includes("<script"));
});

test("explicit script option still emits state and script on a static view", async () => {
  const Static = (_ctx, { n }) => (out) => { out.push("<p>" + n + "</p>"); };
  Static.static = true;
  const html = renderToString(Static, ctx_StaticPageNoSc, { n: 3 }, { nonce: "abc", script: "./app.js" });
  assert.ok(html.includes('id="app-state" nonce="abc"'));
  assert.ok(html.includes('<script type="module" nonce="abc" src="./app.js"></script>'));
  const streamed = await drain(renderToStream(Static, ctx_StaticPageNoSc, { n: 3 }, { nonce: "abc", script: "./app.js" }));
  assert.ok(streamed.includes('id="app-state" nonce="abc"'));
  assert.ok(streamed.includes('import("./app.js")'));
  assert.ok(streamed.includes("$bls="));
});

test("non-static view keeps state even without script option", async () => {
  const Live = (_ctx, { n }) => (out) => { out.push("<p>" + n + "</p>"); };
  const html = renderToString(Live, ctx_StaticPageNoSc, { n: 7 });
  assert.ok(html.includes('id="app-state"'));
  assert.ok(html.includes('"n":7'));
  const streamed = await drain(renderToStream(Live, ctx_StaticPageNoSc, { n: 7 }));
  assert.ok(streamed.includes('id="app-state"'));
  assert.ok(streamed.includes("$bls="));
});

test("hydrate throws a clear error when #id-state is missing on a static view", () => {
  const prev = globalThis.document;
  globalThis.document = { getElementById: (id) => (id === "app" ? { id } : null) };
  try {
    const Static = () => () => {};
    Static.static = true;
    assert.throws(
      () => hydrate(Static, ctx_StaticPageNoSc),
      (e) => e instanceof Error && e.message.includes("#app-state") && e.message.includes("script"),
    );
  } finally {
    globalThis.document = prev;
  }
});

test("cancelling a static renderToStream closes cleanly", async () => {
  const Static = () => (out) => { out.push("<p>ok</p>"); };
  Static.static = true;
  const reader = renderToStream(Static, ctx_StaticPageNoSc, {}).getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  await reader.cancel();
});

test("SSR <Suspense error={fn(err, retry)}> receives ResourceError in renderToStream and renderToStringAsync", async () => {
  const errs = [];
  setTaskErrorHandler((e) => errs.push(e.message));
  try {
    const view = () => (out) => {
      suspenseOut(
        out,
        (o) => { const r = resourceOut(async () => { throw new Error("db_down"); }); o.push("<p>" + r.get()._0 + "</p>"); },
        () => (o) => o.push("<i>wait</i>"),
        (err, retry) => (o) => {
          assert.equal(typeof retry, "function");
          o.push("<b>err:" + textOut(err.message) + "</b>");
        },
      );
    };
    const streamed = await drain(renderToStream(view, ctx));
    assert.ok(streamed.includes("<b>err:db_down</b>"));
    const buffered = await html.renderToStringAsync(view, ctx);
    assert.ok(buffered.includes("<b>err:db_down</b>"));
  } finally {
    setTaskErrorHandler((e) => { console.error(e); });
  }
});

test("AbortSignal terminates renderToStringAsync and renderToStream immediately without hanging", async () => {
  const neverView = () => (out) => {
    suspenseOut(
      out,
      (o) => { const r = resourceOut(() => new Promise(() => {})); o.push("<p>" + r.get()._0 + "</p>"); },
      () => (o) => o.push("<i>loading</i>"),
    );
  };

  // Pre-aborted renderToStringAsync
  const preAc = new AbortController();
  preAc.abort(new Error("already-aborted"));
  await assert.rejects(
    () => html.renderToStringAsync(neverView, ctx, {}, { signal: preAc.signal }),
    /already-aborted/,
  );

  // Mid-flight aborted renderToStringAsync
  const midAc = new AbortController();
  const pAsync = html.renderToStringAsync(neverView, ctx, {}, { signal: midAc.signal });
  setTimeout(() => midAc.abort(new Error("mid-aborted")), 10);
  await assert.rejects(() => pAsync, /mid-aborted/);

  // Pre-aborted renderToStream
  const preStreamAc = new AbortController();
  preStreamAc.abort(new Error("stream-pre-aborted"));
  const preStream = renderToStream(neverView, ctx, {}, { signal: preStreamAc.signal });
  await assert.rejects(() => drain(preStream), /stream-pre-aborted/);

  // Mid-flight aborted renderToStream
  const midStreamAc = new AbortController();
  const midStream = renderToStream(neverView, ctx, {}, { signal: midStreamAc.signal });
  const reader = midStream.getReader();
  const shellChunk = await reader.read();
  assert.equal(shellChunk.done, false);
  setTimeout(() => midStreamAc.abort(new Error("stream-mid-aborted")), 10);
  await assert.rejects(() => reader.read(), /stream-mid-aborted/);
});

test("Suspense retry() recovers for BOTH inside-created and outside-created resources, and resource cleans up page.waits", async () => {
  installDom();
  const prevErr = console.error;
  setTaskErrorHandler(() => {});
  try {
    // 1. Inside-created resource fails on attempt 1, succeeds on retry()
    let insideAttempts = 0, retryInside = null, capturedErr = null;
    const host1 = fakeDoc.createElement("div");
    fakeDoc.body.append(host1);
    const root1 = scope(() => {
      suspense(
        host1,
        null,
        (parent, before) => {
          const r = resource(async () => {
            insideAttempts++;
            if (insideAttempts === 1) throw new Error("fail-1");
            return "inside-ok";
          });
          const p = fakeDoc.createElement("p");
          render(() => {
            const v = r.get();
            p.textContent = v.tag ? v._0 : "...";
          });
          parent.insertBefore(p, before);
          return p;
        },
        () => (p, b) => { const s = fakeDoc.createElement("span"); s.textContent = "loading"; p.insertBefore(s, b); return s; },
        (err, retry) => {
          capturedErr = err;
          retryInside = retry;
          return (p, b) => { const bEl = fakeDoc.createElement("b"); bEl.textContent = "err:" + err.message; p.insertBefore(bEl, b); return bEl; };
        },
      );
    }, true);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(capturedErr?.message, "fail-1");
    assert.equal(host1.textContent, "err:fail-1");
    retryInside();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(insideAttempts, 2);
    assert.equal(host1.textContent, "inside-ok");
    dispose(root1);

    // 2. Outside-created resource recovers via retry(), and a later refetch() does NOT dispose mounted DOM
    let outAttempts = 0, retryOutside = null, contentDisposed = 0;
    const host2 = fakeDoc.createElement("div");
    fakeDoc.body.append(host2);
    let outsideRes;
    const root2 = scope(() => {
      outsideRes = resource(async () => {
        outAttempts++;
        if (outAttempts === 1) throw new Error("out-fail");
        return "out-v" + outAttempts;
      });
      suspense(
        host2,
        null,
        (parent, before) => {
          adopt(() => { contentDisposed++; });
          const p = fakeDoc.createElement("p");
          render(() => {
            const v = outsideRes.get();
            p.textContent = v.tag ? v._0 : "...";
          });
          parent.insertBefore(p, before);
          return p;
        },
        () => (p, b) => { const s = fakeDoc.createElement("span"); s.textContent = "wait"; p.insertBefore(s, b); return s; },
        (err, retry) => {
          retryOutside = retry;
          return (p, b) => { const bEl = fakeDoc.createElement("b"); bEl.textContent = "err:" + err.message; p.insertBefore(bEl, b); return bEl; };
        },
      );
    }, true);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(host2.textContent, "err:out-fail");
    assert.equal(contentDisposed, 1); // disposed on entering error state
    retryOutside();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(host2.textContent, "out-v2");
    assert.equal(contentDisposed, 1);
    // Subsequent refetch() must keep mounted content alive and update it in place!
    outsideRes.refetch();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(contentDisposed, 1);
    assert.equal(host2.textContent, "out-v3");
    dispose(root2);
    assert.equal(contentDisposed, 2);

    // 3. Disposing a pending streamed resource removes its entry from page.waits
    const waits = new Map();
    const fakePage = { read: () => undefined, waits, sameTime: (f) => f() };
    let disposedRes;
    const sRes = scope(() => {
      withPart(fakePage, "0", () => {
        disposedRes = resource(() => new Promise(() => {}), () => {});
      });
    }, true);
    assert.equal(waits.size, 1);
    dispose(sRes);
    assert.equal(waits.size, 0);
    // Refetch on disposed resource is a safe no-op
    disposedRes.refetch();
  } finally {
    console.error = prevErr;
    setTaskErrorHandler((e) => { console.error(e); });
  }
});

test("Island slotted children emit <!--/island-slot--> and hydrate with siblings via setCursor, and on=client_only skips SSR", async () => {
  // 1. Slotted children HTML + client hydration via takeIslands
  const Card = (_ctx, { title, children }) => (out) => {
    out.push("<section><h2>" + textOut(title) + "</h2>");
    children(out);
    out.push("<footer>end</footer></section>");
  };
  const PageWithSlot = (c) => (out) => {
    islandOut(out, "Card", "load", Card, c, {
      title: "Box",
      children: (co) => co.push("<p>slotted</p>"),
    });
  };
  const slotHtml = await renderToStatic(PageWithSlot, ctx, {}, { title: "slot", script: "/app.js" });
  assert.ok(slotHtml.includes("<!--island-slot:0.0--><p>slotted</p><!--/island-slot-->"));
  assert.ok(!slotHtml.includes("<!--island-slot:0.0--><p>slotted</p><!--]-->"));

  // Hydrate into headless DOM with fake TreeWalker + getElementById
  installDom();
  fakeDoc.body.textContent = "";
  const container = fakeDoc.createElement("div");
  fakeDoc.body.append(container);
  const startC = fakeDoc.createComment("island:0.0");
  const sec = fakeDoc.createElement("section");
  const h2 = fakeDoc.createElement("h2");
  h2.textContent = "Box";
  const slotStartC = fakeDoc.createComment("island-slot:0.0");
  const slotP = fakeDoc.createElement("p");
  slotP.textContent = "slotted";
  const slotEndC = fakeDoc.createComment("/island-slot");
  const footer = fakeDoc.createElement("footer");
  footer.textContent = "end";
  sec.append(h2, slotStartC, slotP, slotEndC, footer);
  const endC = fakeDoc.createComment("]");
  container.append(startC, sec, endC);

  const scriptEl = fakeDoc.createElement("script");
  scriptEl.setAttribute("id", "bls-islands");
  const stateMatch = slotHtml.match(/<script type="application\/json" id="bls-islands">([\s\S]*?)<\/script>/);
  scriptEl.textContent = stateMatch[1];
  fakeDoc.body.append(scriptEl);

  const prevCreateTW = fakeDoc.createTreeWalker;
  fakeDoc.createTreeWalker = (root, what) => {
    const list = [];
    const visit = (n) => {
      for (const ch of n.childNodes) {
        if (what === 128 && ch.nodeType === 8) list.push(ch);
        visit(ch);
      }
    };
    visit(root);
    let idx = -1;
    const walker = {
      get currentNode() { return idx >= 0 ? list[idx] : root; },
      set currentNode(n) { idx = list.indexOf(n); },
      nextNode() {
        idx++;
        return idx < list.length ? list[idx] : null;
      },
    };
    return walker;
  };
  let hydratedErr = 0;
  const origConsoleErr = console.error;
  console.error = (...args) => { hydratedErr++; origConsoleErr(...args); };
  try {
    const secTpl = template("<section><h2></h2><footer>end</footer></section>", true);
    const awaitImportUi = await import("./ui.js");
    // Verify slot adoption advances cursor properly inside section
    let afterSlotNode = null;
    const SlotCheckCard = (_c, { children }) => (parent, before) => {
      const s = open(secTpl);
      const childH2 = s.firstChild;
      awaitImportUi.withCursor(childH2.nextSibling, () => {
        children(s, null);
        afterSlotNode = awaitImportUi.nextNode();
      });
      return close(s, s, parent, before);
    };
    const stop = takeIslands({ Card: async () => SlotCheckCard }, ctx);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(hydratedErr, 0);
    assert.equal(afterSlotNode, footer);
    assert.equal(slotP.parentNode, sec); // preserved in place!
    stop();

    // 2. <Island on="client_only"> skips SSR body and mounts fresh on client
    let serverCalls = 0;
    const ClientOnlyWidget = (_c, { msg }) => {
      serverCalls++;
      return (out) => out.push("<div>" + msg + "</div>");
    };
    const ClientOnlyPage = (c) => (out) => {
      islandOut(out, "ClientOnly", "client_only", ClientOnlyWidget, c, { msg: "browser-only" });
    };
    const coHtml = await renderToStatic(ClientOnlyPage, ctx, {}, { title: "co", script: "/app.js" });
    assert.equal(serverCalls, 0);
    assert.ok(coHtml.includes('data-on="client_only"'));
    assert.ok(!coHtml.includes("<div>browser-only</div>"));

    // Non-static SSR also skips client_only body
    const coStr = renderToString(ClientOnlyPage, ctx);
    assert.equal(serverCalls, 0);
    assert.ok(coStr.includes('data-on="client_only"'));

    // Client takeIslands mounts client_only fresh with cursor === undefined
    fakeDoc.body.textContent = "";
    const coHost = fakeDoc.createElement("div");
    const coStart = fakeDoc.createComment("island:0.0");
    const coTpl = fakeDoc.createElement("template");
    coTpl.setAttribute("data-on", "client_only");
    const coEnd = fakeDoc.createComment("]");
    coHost.append(coStart, coTpl, coEnd);
    const coScript = fakeDoc.createElement("script");
    coScript.setAttribute("id", "bls-islands");
    const coMatch = coHtml.match(/<script type="application\/json" id="bls-islands">([\s\S]*?)<\/script>/);
    coScript.textContent = coMatch[1];
    fakeDoc.body.append(coHost, coScript);

    let sawCursor = "not-called";
    const stopCo = takeIslands({
      ClientOnly: async () => (_c, { msg }) => (parent, before) => {
        sawCursor = awaitImportUi.nextNode();
        const div = fakeDoc.createElement("div");
        div.textContent = "mounted:" + msg;
        parent.insertBefore(div, before);
        return div;
      },
    }, ctx);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(hydratedErr, 0);
    assert.equal(sawCursor, undefined);
    assert.equal(coHost.textContent, "mounted:browser-only");
    stopCo();
  } finally {
    console.error = origConsoleErr;
    fakeDoc.createTreeWalker = prevCreateTW;
  }
});

test("clientOnly is exported from hydrate.js and index.js, hydrates <template data-on='client_only'> without mismatch, and works in CSR", () => {
  assert.equal(runtimeIndex.clientOnly, clientOnly);
  installDom();

  const pageTpl = template("<div><p>before</p><!--[--><!--]--><!--[--><!--]--><p> </p></div>", true);
  const siblingTpl = template("<em>after-view</em>", true);
  const widgetTpl = template("<span>client-widget</span>", true);

  let widgetCursor = "unset";
  let siblingNode = null;
  let afterTextNode = null;

  const Page = () => (parent, before) => {
    const root = open(pageTpl);
    const s1 = root.firstChild.nextSibling;
    const e1 = end(s1);
    const s2 = e1.nextSibling;
    const e2 = end(s2);
    const pAfter = e2.nextSibling;
    afterTextNode = textIn(pAfter);

    clientOnly(null, s1, (p, b) => {
      widgetCursor = nextNode();
      const w = open(widgetTpl);
      return close(w, w, p, b);
    });
    mount(null, s2, (p, b) => {
      const em = open(siblingTpl);
      siblingNode = em;
      return close(em, em, p, b);
    });
    text(afterTextNode, "after-text");
    return close(root, root, parent, before);
  };

  // 1. SSR hydration with sibling view and element after <Island on="client_only">
  const host = fakeDoc.createElement("div");
  fakeDoc.body.append(host);
  host.innerHTML = '<div><p>before</p><!--[--><template data-on="client_only"></template><!--]--><!--[--><em>after-view</em><!--]--><p>after-text</p></div>';
  const origEm = host.querySelector("em");
  const origP = host.querySelectorAll("p")[1];

  const stopHydrate = hydrateIn(host, Page, ctx);
  assert.equal(widgetCursor, undefined);
  assert.equal(host.querySelector("template"), null);
  assert.equal(host.querySelector("span")?.textContent, "client-widget");
  assert.equal(siblingNode, origEm, "next sibling view must hydrate existing DOM node");
  assert.equal(afterTextNode.parentNode, origP, "trailing element must hydrate without mismatch");
  assert.equal(host.textContent, "beforeclient-widgetafter-viewafter-text");
  stopHydrate();

  // 2. Single-child element hydration: <div><template data-on="client_only"></template></div>
  const singleTpl = template("<div></div>", true);
  const SinglePage = () => (parent, before) => {
    const div = open(singleTpl);
    clientOnly(div, null, (p, b) => {
      const w = open(widgetTpl);
      return close(w, w, p, b);
    });
    return close(div, div, parent, before);
  };
  const hostSingle = fakeDoc.createElement("div");
  fakeDoc.body.append(hostSingle);
  hostSingle.innerHTML = '<div><template data-on="client_only"></template></div>';
  const stopSingle = hydrateIn(hostSingle, SinglePage, ctx);
  assert.equal(hostSingle.querySelector("template"), null);
  assert.equal(hostSingle.textContent, "client-widget");
  stopSingle();

  // 3. Normal CSR (not hydrating)
  const csrHost = fakeDoc.createElement("div");
  fakeDoc.body.append(csrHost);
  widgetCursor = "unset";
  const stopCsr = renderTo(csrHost, Page, ctx);
  assert.equal(widgetCursor, undefined);
  assert.equal(csrHost.textContent, "beforeclient-widgetafter-viewafter-text");
  stopCsr();
});

test("Suspense retry() waits for dependent waterfall inner resource after outer resource failure, and recovers on inner failure", async () => {
  installDom();
  setTaskErrorHandler(() => {});
  try {
    // Case 1: Outer resource fails on attempt 1; on retry(), outer resolves and triggers a dependent inner resource.
    // Suspense MUST stay on fallback until the inner waterfall resource resolves (never latch state = 1 early!).
    let outerAttempts = 0;
    let outerGate = deferred();
    let innerGate = deferred();
    let innerStarted = 0;
    let retryFn = null;

    const host = fakeDoc.createElement("div");
    fakeDoc.body.append(host);
    const root = scope(() => {
      const rOuter = resource(() => {
        outerAttempts++;
        if (outerAttempts === 1) return Promise.reject(new Error("outer-boom"));
        return outerGate.promise;
      });
      suspense(
        host,
        null,
        (parent, before) => {
          const start = fakeDoc.createComment("[");
          const endC = fakeDoc.createComment("]");
          parent.insertBefore(start, before);
          parent.insertBefore(endC, before);
          show(
            parent,
            start,
            () => rOuter.get().tag === 1,
            (p, b) => {
              const outerVal = rOuter.get()._0;
              const rInner = resource(() => {
                innerStarted++;
                return innerGate.promise;
              });
              const el = fakeDoc.createElement("p");
              render(() => {
                const iv = rInner.get();
                el.textContent = outerVal + ":" + (iv.tag ? iv._0 : "EMPTY");
              });
              p.insertBefore(el, b);
              return el;
            },
          );
          return start;
        },
        () => (p, b) => { const s = fakeDoc.createElement("span"); s.textContent = "WAIT"; p.insertBefore(s, b); return s; },
        (err, retry) => {
          retryFn = retry;
          return (p, b) => { const el = fakeDoc.createElement("b"); el.textContent = "ERR:" + err.message; p.insertBefore(el, b); return el; };
        },
      );
    }, true);

    await new Promise((r) => setTimeout(r, 10));
    assert.equal(host.textContent, "ERR:outer-boom");
    assert.equal(innerStarted, 0);

    // Trigger retry() — outer is now pending
    retryFn();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(outerAttempts, 2);
    assert.equal(host.textContent, "WAIT");

    // Resolve outer — inner waterfall resource starts, Suspense MUST remain on WAIT!
    outerGate.resolve("OUTER");
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(innerStarted, 1);
    assert.equal(host.textContent, "WAIT", "Suspense must wait for dependent waterfall resource instead of latching state=1 early");

    // Resolve inner — Suspense now reveals full content
    innerGate.resolve("INNER");
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(host.textContent, "OUTER:INNER");
    dispose(root);

    // Case 2: Outer succeeds, dependent inner fails on attempt 1, succeeds on retry()
    let innerAttempts = 0;
    let retryInner = null;
    const host2 = fakeDoc.createElement("div");
    fakeDoc.body.append(host2);
    const root2 = scope(() => {
      const rOuter2 = resource(async () => "BASE");
      suspense(
        host2,
        null,
        (parent, before) => {
          const start = fakeDoc.createComment("[");
          const endC = fakeDoc.createComment("]");
          parent.insertBefore(start, before);
          parent.insertBefore(endC, before);
          show(
            parent,
            start,
            () => rOuter2.get().tag === 1,
            (p, b) => {
              const rInner2 = resource(async () => {
                innerAttempts++;
                if (innerAttempts === 1) throw new Error("inner-fail");
                return "CHILD-OK";
              });
              const el = fakeDoc.createElement("p");
              render(() => {
                const iv = rInner2.get();
                el.textContent = rOuter2.get()._0 + ":" + (iv.tag ? iv._0 : "...");
              });
              p.insertBefore(el, b);
              return el;
            },
          );
          return start;
        },
        () => (p, b) => { const s = fakeDoc.createElement("span"); s.textContent = "LOADING"; p.insertBefore(s, b); return s; },
        (err, retry) => {
          retryInner = retry;
          return (p, b) => { const el = fakeDoc.createElement("b"); el.textContent = "ERR:" + err.message; p.insertBefore(el, b); return el; };
        },
      );
    }, true);

    await new Promise((r) => setTimeout(r, 15));
    assert.equal(host2.textContent, "ERR:inner-fail");
    retryInner();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(innerAttempts, 2);
    assert.equal(host2.textContent, "BASE:CHILD-OK");
    dispose(root2);
  } finally {
    setTaskErrorHandler((e) => { console.error(e); });
  }
});

test("SSR-failed Suspense hydration preserves real error message (including comment-unsafe chars) and wires working retry()", async () => {
  installDom();
  setTaskErrorHandler(() => {});
  try {
    const specialMsg = 'db_down --> </script> "quoted" & 100%';
    // 1. Buffered renderToStringAsync encodes error safely in <!--x0.0:...--> and hydrates with real err + working retry()
    const serverView = () => (out) => {
      out.push("<div>");
      suspenseOut(
        out,
        (o) => { const r = resourceOut(async () => { throw new Error(specialMsg); }); o.push("<p>" + r.get()._0 + "</p>"); },
        () => (o) => o.push("<i>wait</i>"),
        (err) => (o) => o.push("<b>" + textOut(err.message) + "</b>"),
      );
      out.push("</div>");
    };
    const ssrHtml = await html.renderToStringAsync(serverView, ctx);
    // Ensure comment-unsafe characters were encoded so comment cannot break out
    const commentMatch = ssrHtml.match(/<!--(x0\.0:[^>]*)-->/);
    assert.ok(commentMatch, "expected encoded error comment");
    assert.equal(commentMatch[1].includes("--"), false);
    assert.equal(commentMatch[1].includes("<"), false);

    // Mount SSR output into fakeDoc and hydrate via hydrate()
    fakeDoc.body.textContent = "";
    const appDiv = fakeDoc.createElement("div");
    appDiv.setAttribute("id", "app");
    const innerMatch = ssrHtml.match(/<div id="app">([\s\S]*?)<\/div><script/);
    appDiv.innerHTML = innerMatch[1];
    const stateScript = fakeDoc.createElement("script");
    stateScript.setAttribute("id", "app-state");
    const stateMatch = ssrHtml.match(/<script type="application\/json" id="app-state">([\s\S]*?)<\/script>/);
    stateScript.textContent = stateMatch[1];
    fakeDoc.body.append(appDiv, stateScript);

    const wrapTpl = template("<div></div>", true);
    const errTpl = template("<b> </b>", true);
    const okTpl = template("<p> </p>", true);
    const waitTpl = template("<i>wait</i>", true);
    let hydratedErr = null, hydratedRetry = null, clientFetches = 0;

    const ClientView = () => (parent, before) => {
      const div = open(wrapTpl);
      suspense(
        div,
        null,
        (p, b) => {
          const r = resource(async () => { clientFetches++; return "RECOVERED"; });
          const el = open(okTpl);
          const tn = textIn(el);
          render(() => { const v = r.get(); text(tn, v.tag ? v._0 : ""); });
          return close(el, el, p, b);
        },
        () => (p, b) => { const el = open(waitTpl); return close(el, el, p, b); },
        (err, retry) => {
          hydratedErr = err;
          hydratedRetry = retry;
          return (p, b) => {
            const el = open(errTpl);
            text(textIn(el), err.message);
            return close(el, el, p, b);
          };
        },
      );
      return close(div, div, parent, before);
    };

    const origBold = appDiv.querySelector("b");
    const stop = hydrate(ClientView, ctx);
    assert.equal(hydratedErr?.message, specialMsg);
    assert.equal(appDiv.querySelector("b"), origBold, "error view must hydrate existing SSR node");
    assert.equal(clientFetches, 0);

    // Retry must clear error view, run content fresh, and recover!
    hydratedRetry();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(clientFetches, 1);
    assert.equal(appDiv.textContent, "RECOVERED");
    stop();

    // 2. Streaming SSR: chunk arrives AFTER hydrate() with data-err="..." data-bad, preserves error & retries outside resource
    const streamGate = deferred();
    const streamServerView = () => (out) => {
      const r = resourceOut(() => streamGate.promise);
      out.push("<div>");
      suspenseOut(
        out,
        (o) => { o.push("<p>" + r.get()._0 + "</p>"); },
        () => (o) => o.push("<i>wait</i>"),
        (err) => (o) => o.push("<b>" + textOut(err.message) + "</b>"),
      );
      out.push("</div>");
    };
    const streamPending = drain(renderToStream(streamServerView, ctx));
    await tick();
    streamGate.reject(new Error("stream_boom"));
    const streamedHtml = await streamPending;
    assert.match(streamedHtml, /data-err="stream_boom" data-bad>/);

    // Simulate hydration receiving shell first while document is still loading, then resource + bad template chunks arriving
    const prevReadyState = fakeDoc.readyState;
    fakeDoc.readyState = "loading";
    try {
      fakeDoc.body.textContent = "";
      const app2 = fakeDoc.createElement("div");
      app2.setAttribute("id", "app");
      app2.innerHTML = "<div><!--?0.1--><i>wait</i></div>";
      const state2 = fakeDoc.createElement("script");
      state2.setAttribute("id", "app-state");
      state2.textContent = stateOut({ now: 0, props: {}, stream: true });
      fakeDoc.body.append(app2, state2);

      let streamErr = null, streamRetry = null, outRefetches = 0;
      const StreamClientView = () => {
        const r = resource(async () => { outRefetches++; return "STREAM-RECOVERED"; }, () => {});
        return (parent, before) => {
          const div = open(wrapTpl);
          suspense(
            div,
            null,
            (p, b) => {
              const el = open(okTpl);
              const tn = textIn(el);
              render(() => { const v = r.get(); text(tn, v.tag ? v._0 : ""); });
              return close(el, el, p, b);
            },
            () => (p, b) => { const el = open(waitTpl); return close(el, el, p, b); },
            (err, retry) => {
              streamErr = err;
              streamRetry = retry;
              return (p, b) => {
                const el = open(errTpl);
                text(textIn(el), err.message);
                return close(el, el, p, b);
              };
            },
          );
          return close(div, div, parent, before);
        };
      };

      const stop2 = hydrate(StreamClientView, ctx);
      // Deliver resource failure chunk and failed boundary template chunk (each followed by its inline $bls script)
      const resScript = fakeDoc.createElement("script");
      resScript.setAttribute("id", "app-r0.0");
      resScript.textContent = stateOut({});
      const resRun = fakeDoc.createElement("script");
      const tplChunk = fakeDoc.createElement("template");
      tplChunk.setAttribute("id", "app-b0.1");
      tplChunk.setAttribute("data-err", "stream_boom");
      tplChunk.setAttribute("data-bad", "");
      tplChunk.innerHTML = "<b>stream_boom</b>";
      const tplRun = fakeDoc.createElement("script");
      fakeDoc.body.append(resScript, resRun, tplChunk, tplRun);
      app2.$arrive("r0.0");
      app2.$arrive("b0.1");

      assert.equal(streamErr?.message, "stream_boom");
      assert.equal(app2.textContent, "stream_boom");

      // Retry must refetch the outside-created failed resource and recover!
      streamRetry();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(outRefetches, 1);
      assert.equal(app2.textContent, "STREAM-RECOVERED");
      stop2();

      // 3. Streaming SSR where reveal ran BEFORE hydrate() (comment is <!--x0.1--> and template with data-err stays in DOM)
      fakeDoc.body.textContent = "";
      const app3 = fakeDoc.createElement("div");
      app3.setAttribute("id", "app");
      app3.innerHTML = "<div><!--x0.1--><b>pre_reveal_err</b></div>";
      const state3 = fakeDoc.createElement("script");
      state3.setAttribute("id", "app-state");
      state3.textContent = stateOut({ now: 0, props: {}, stream: true });
      const res3 = fakeDoc.createElement("script");
      res3.setAttribute("id", "app-r0.0");
      res3.textContent = stateOut({});
      const tpl3 = fakeDoc.createElement("template");
      tpl3.setAttribute("id", "app-b0.1");
      tpl3.setAttribute("data-err", "pre_reveal_err");
      tpl3.setAttribute("data-bad", "");
      const run3 = fakeDoc.createElement("script");
      fakeDoc.body.append(app3, state3, res3, tpl3, run3);

      streamErr = null;
      streamRetry = null;
      outRefetches = 0;
      const stop3 = hydrate(StreamClientView, ctx);
      assert.equal(streamErr?.message, "pre_reveal_err");
      streamRetry();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(outRefetches, 1);
      assert.equal(app3.textContent, "STREAM-RECOVERED");
      stop3();
    } finally {
      fakeDoc.readyState = prevReadyState;
    }
  } finally {
    setTaskErrorHandler((e) => { console.error(e); });
  }
});

test("nested ErrorBoundary catches inner fallback throws (sync & reactive) and errorBoundaryOut stages out.head", () => {
  installDom();

  // 1. Sync throw inside inner fallback during initial mount is caught by outer ErrorBoundary
  const host1 = fakeDoc.createElement("div");
  fakeDoc.body.append(host1);
  let outerCaught1 = null;
  const root1 = scope(() => {
    errorBoundary(
      host1,
      null,
      (p, b) => {
        const innerHost = fakeDoc.createElement("section");
        p.insertBefore(innerHost, b);
        errorBoundary(
          innerHost,
          null,
          () => { throw new Trap("inner_err", "first"); },
          () => { throw new Trap("inner_fb_sync", "fallback blew up"); },
        );
        return innerHost;
      },
      (info) => {
        outerCaught1 = info;
        return (p, b) => {
          const div = fakeDoc.createElement("div");
          div.textContent = "outer:" + info.code;
          p.insertBefore(div, b);
          return div;
        };
      },
    );
  });
  assert.equal(outerCaught1?.code, "inner_fb_sync");
  assert.equal(host1.textContent, "outer:inner_fb_sync");
  dispose(root1);

  // 2. Post-mount reactive throw inside inner fallback is caught by outer ErrorBoundary without escaping flush()
  const host2 = fakeDoc.createElement("div");
  fakeDoc.body.append(host2);
  const triggerInner = signal(false);
  const triggerFbBoom = signal(false);
  let outerCaught2 = null;
  const root2 = scope(() => {
    errorBoundary(
      host2,
      null,
      (p, b) => {
        const innerHost = fakeDoc.createElement("section");
        p.insertBefore(innerHost, b);
        errorBoundary(
          innerHost,
          null,
          (ip, ib) => {
            const span = fakeDoc.createElement("span");
            render(() => {
              if (triggerInner.get()) throw new Trap("inner_post", "post");
              span.textContent = "inner-ok";
            });
            ip.insertBefore(span, ib);
            return span;
          },
          () => (fp, fb) => {
            const em = fakeDoc.createElement("em");
            render(() => {
              if (triggerFbBoom.get()) throw new Trap("inner_fb_reactive", "reactive fb");
              em.textContent = "inner-fb-ok";
            });
            fp.insertBefore(em, fb);
            return em;
          },
        );
        return innerHost;
      },
      (info) => {
        outerCaught2 = info;
        return (p, b) => {
          const div = fakeDoc.createElement("div");
          div.textContent = "outer:" + info.code;
          p.insertBefore(div, b);
          return div;
        };
      },
    );
  });
  assert.equal(host2.textContent, "inner-ok");
  triggerInner.set(true);
  assert.equal(host2.textContent, "inner-fb-ok");
  assert.equal(outerCaught2, null);
  triggerFbBoom.set(true);
  assert.equal(outerCaught2?.code, "inner_fb_reactive");
  assert.equal(host2.textContent, "outer:inner_fb_reactive");
  dispose(root2);

  // 3. errorBoundaryOut stages out.head (HeadCollector and plain array) and discards on throw, commits on success
  const collectorFail = createHeadCollector();
  const outFail = [];
  outFail.head = collectorFail;
  headOut(outFail, { tag: "title", text: "Base Title" });
  errorBoundaryOut(
    outFail,
    (buf) => {
      headOut(buf, { tag: "title", text: "Leaked Title" });
      headOut(buf, { tag: "meta", name: "leaked", content: "bad" });
      buf.push("<p>partial</p>");
      throw new Trap("ssr_boom", "oops");
    },
    (info) => (o) => {
      headOut(o, { tag: "meta", name: "error", content: info.code });
      o.push("<p>fallback</p>");
    },
  );
  assert.equal(outFail.join(""), "<!--eb:err--><p>fallback</p>");
  const failHeadHtml = renderHead(collectorFail);
  assert.ok(failHeadHtml.includes("<title>Base Title</title>"));
  assert.ok(!failHeadHtml.includes("Leaked Title"));
  assert.ok(!failHeadHtml.includes("leaked"));
  assert.ok(failHeadHtml.includes('content="ssr_boom"'));

  const collectorOk = createHeadCollector();
  const outOk = [];
  outOk.head = collectorOk;
  errorBoundaryOut(
    outOk,
    (buf) => {
      headOut(buf, { tag: "title", text: "Committed Title" });
      buf.push("<p>ok</p>");
    },
    () => (o) => o.push("<p>fb</p>"),
  );
  assert.equal(outOk.join(""), "<p>ok</p>");
  assert.ok(renderHead(collectorOk).includes("<title>Committed Title</title>"));

  // Plain array out.head also stages and rolls back on throw
  const arrOut = [];
  arrOut.head = ["base"];
  errorBoundaryOut(arrOut, (buf) => { buf.head.push("discard"); throw new Trap("x"); }, () => (o) => o.push("fb"));
  assert.deepEqual(arrOut.head, ["base"]);
  errorBoundaryOut(arrOut, (buf) => { buf.head.push("keep"); buf.push("ok"); }, () => () => {});
  assert.deepEqual(arrOut.head, ["base", "keep"]);
});

test("safeRedirectUrl blocks external, scheme-relative, control-char, and script URLs", () => {
  assert.equal(html.safeRedirectUrl("/login"), "/login");
  assert.equal(html.safeRedirectUrl("/tasks/5?tab=text"), "/tasks/5?tab=text");
  assert.equal(html.safeRedirectUrl("/a%20b/%ED%95%9C%EA%B8%80"), "/a%20b/%ED%95%9C%EA%B8%80");
  assert.throws(() => html.safeRedirectUrl("/tasks/5\r\nSet-Cookie: a=1"), { name: "Trap", code: "panic" });
  assert.throws(() => html.safeRedirectUrl("/tasks/5\0x"), { name: "Trap", code: "panic" });
  assert.throws(() => html.safeRedirectUrl("//evil.example/x"), { name: "Trap", code: "panic" });
  assert.throws(() => html.safeRedirectUrl("/\\evil.example/x"), { name: "Trap", code: "panic" });
  assert.throws(() => html.safeRedirectUrl("https://evil.example/x"), { name: "Trap", code: "panic" });
  assert.throws(() => html.safeRedirectUrl("javascript:alert(1)"), { name: "Trap", code: "panic" });
  assert.throws(() => html.safeRedirectUrl("data:text/html,hi"), { name: "Trap", code: "panic" });
  assert.equal(html.safeRedirectUrl("https://example.com/ok", true), "https://example.com/ok");
  assert.throws(() => html.safeRedirectUrl("https://example.com/ok\r\nX: 1", true), { name: "Trap", code: "panic" });
  assert.throws(() => html.safeRedirectUrl("javascript:alert(1)", true), { name: "Trap", code: "panic" });
});

test("Page_not_found and Page_redirect report status via onHead before the first chunk", async () => {
  const NotFound = () => (out) => { html.Page_not_found(); out.push("<p>missing</p>"); };
  let head404 = null;
  const body404 = await drain(renderToStream(NotFound, ctx, {}, { onHead: (h) => { head404 = h; } }));
  assert.deepEqual(head404, { status: 404, location: null });
  assert.ok(body404.includes("<p>missing</p>"));

  const Redir = () => (out) => { html.Page_redirect("/login"); out.push("<p>secret</p>"); };
  let head302 = null;
  const body302 = await drain(renderToStream(Redir, ctx, {}, {
    onHead: (h) => { head302 = h; return h.status < 300 || h.status >= 400; },
  }));
  assert.deepEqual(head302, { status: 302, location: "/login" });
  assert.equal(body302, "");
});

test("Page_not_found and Page_redirect after streaming started do not change already-sent head", async () => {
  const g = gate();
  let head = null;
  const view = () => (out) => {
    $.suspenseOut(
      out,
      (o) => {
        const r = $.resourceOut(() => g.wait);
        const v = r.get();
        if (v.tag) {
          html.Page_not_found();
          html.Page_redirect("/late");
          o.push("<p>" + v._0 + "</p><!--]-->");
        }
      },
      () => (o) => o.push("<i>wait</i><!--]-->"),
    );
  };
  const reader = renderToStream(view, ctx, {}, { onHead: (h) => { head = h; } }).getReader();
  const c0 = await reader.read();
  assert.equal(c0.done, false);
  assert.deepEqual(head, { status: 200, location: null });
  g.open("done");
  let rest = "";
  const dec = new TextDecoder();
  for (;;) {
    const c = await reader.read();
    if (c.done) break;
    rest += dec.decode(c.value, { stream: true });
  }
  assert.deepEqual(head, { status: 200, location: null });
  assert.ok(rest.includes("<p>done</p>"));
});

test("Page_redirect calls location.replace in browser mode", () => {
  const calls = [];
  const prevLoc = globalThis.location;
  globalThis.location = { replace: (u) => calls.push(u) };
  try {
    html.Page_redirect("/after");
    assert.deepEqual(calls, ["/after"]);
  } finally {
    if (prevLoc === undefined) delete globalThis.location;
    else globalThis.location = prevLoc;
  }
});

test("renderToStringAsync invokes onHead with status/redirect after awaiting async work", async () => {
  const Async404 = () => (out) => {
    const r = resourceOut(async () => "missing");
    const v = r.get();
    if (v.tag) {
      html.Page_not_found();
      out.push("<p>" + v._0 + "</p>");
    }
  };
  let head404 = null;
  const html404 = await html.renderToStringAsync(Async404, ctx, {}, {
    onHead: (h) => { head404 = h; },
  });
  assert.equal(head404?.status, 404);
  assert.equal(head404?.location, null);
  assert.equal(head404?.redirect, null);
  assert.ok(html404.includes("<p>missing</p>"));

  const AsyncRedirect = () => (out) => {
    const r = resourceOut(async () => "/login");
    const v = r.get();
    if (v.tag) {
      html.Page_redirect(v._0);
      out.push("<p>secret</p>");
    }
  };
  let headRedir = null;
  const htmlRedir = await html.renderToStringAsync(AsyncRedirect, ctx, {}, {
    onHead: (h) => { headRedir = h; return false; },
  });
  assert.equal(headRedir?.status, 302);
  assert.equal(headRedir?.location, "/login");
  assert.equal(headRedir?.redirect, "/login");
  assert.equal(htmlRedir, "");
});

test("renderToStatic with islands and no options.script does not crash", async () => {
  const view = (c) => (out) => {
    islandOut(out, "Widget", "load", () => (o) => o.push("<button>hi</button>"), c, { n: 1 });
  };
  const out = await renderToStatic(view, ctx);
  assert.ok(out.includes("<button>hi</button>"));
  assert.ok(out.includes('id="bls-islands"'));
  assert.ok(!out.includes('<script type="module"'));
});

test("portal registers cleanup before mounting content so throwing content does not leak comment markers", () => {
  installDom();
  const target = fakeDoc.createElement("div");
  target.setAttribute("id", "portal-host");
  fakeDoc.body.textContent = "";
  fakeDoc.body.append(target);

  let root;
  assert.throws(() => {
    scope((s) => {
      root = s;
      portal(() => "#portal-host", (p, b) => {
        const span = fakeDoc.createElement("span");
        span.textContent = "partial";
        p.insertBefore(span, b);
        throw new Error("portal-boom");
      });
    }, true);
  }, /portal-boom/);

  dispose(root);
  assert.equal(target.childNodes.length, 0);
});

test("Suspense retry staying in error state disposes made scope immediately without leaking", async () => {
  installDom();
  const host = fakeDoc.createElement("div");
  fakeDoc.body.textContent = "";
  fakeDoc.body.append(host);

  setTaskErrorHandler(() => {});
  try {
    let madeCreated = 0;
    let madeDisposals = 0;
    let retryFn = null;
    let errMsg = null;

    let res;
    const resOwner = scope(() => {
      res = resource(async () => { throw new Error("still-broken"); });
    }, true);

    const root = scope(() => {
      suspense(
        host,
        null,
        (p, b) => {
          madeCreated++;
          adopt(() => { madeDisposals++; });
          const el = fakeDoc.createElement("div");
          render(() => {
            const v = res.get();
            el.textContent = v.tag ? v._0 : "";
          });
          p.insertBefore(el, b);
          return el;
        },
        () => (p, b) => {
          const el = fakeDoc.createElement("i");
          el.textContent = "loading";
          p.insertBefore(el, b);
          return el;
        },
        (err, retry) => {
          errMsg = err.message;
          retryFn = retry;
          return (p, b) => {
            const el = fakeDoc.createElement("b");
            el.textContent = err.message;
            p.insertBefore(el, b);
            return el;
          };
        },
      );
    }, true);

    await new Promise((r) => setTimeout(r, 15));
    assert.equal(errMsg, "still-broken");
    assert.equal(madeCreated, 1);
    assert.equal(madeDisposals, 1);

    // Dispose the resource's owner so retry() hits !n -> settle() staying in state 2.
    dispose(resOwner);
    retryFn();
    assert.equal(madeCreated, 2);
    assert.equal(madeDisposals, 2);

    dispose(root);
  } finally {
    setTaskErrorHandler((e) => { console.error(e); });
  }
});
