import { test } from "node:test";
import assert from "node:assert/strict";
import * as $ from "./html.js";
import { setTaskErrorHandler } from "./core.js";

const ctx = { std$Clock: { now_ms: () => 0 } };
const gate = () => {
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
  const outer = gate(), inner = gate();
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
  const outer = gate(), g1 = gate(), g2 = gate(), g3 = gate();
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
  const g1 = gate(), g2 = gate();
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
  const gOk = gate(), gErr = gate();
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
  const g1 = gate(), g2 = gate();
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
  const g1 = gate(), g2 = gate();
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
