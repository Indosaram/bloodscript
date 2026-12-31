import { test } from "node:test";
import assert from "node:assert/strict";
import * as $ from "./html.js";
import { setTaskErrorHandler, Trap } from "./core.js";
import { stateOut, stateIn, renderToStream, resourceOut, suspenseOut, textOut } from "./html.js";
import { BsMap, BsSet } from "./collections.js";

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
    setTaskErrorHandler(null);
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
  const prev = setTaskErrorHandler((e) => errors.push(e.message));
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
    setTaskErrorHandler(prev);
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
