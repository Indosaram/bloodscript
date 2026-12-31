import { test } from "node:test";
import assert from "node:assert/strict";
import * as $ from "./html.js";
import { setTaskErrorHandler } from "./core.js";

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
