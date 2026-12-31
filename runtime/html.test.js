import { test } from "node:test";
import assert from "node:assert/strict";
import { setTaskErrorHandler } from "./core.js";
import { renderToStream, resourceOut, suspenseOut, textOut } from "./html.js";

const ctx = { std$Clock: { now_ms: () => 1000 } };
const gate = () => {
  const g = {};
  g.wait = new Promise((ok, no) => { g.open = ok; g.fail = no; });
  return g;
};
const flushMicrotasks = async (n = 8) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};
const readAll = async (stream) => {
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

test("backpressure holds finished boundaries until the reader pulls", async () => {
  const gates = [gate(), gate(), gate()];
  let started = 0, rendered = 0;
  const view = () => (out) => {
    for (let i = 0; i < gates.length; i++) {
      suspenseOut(out, (o) => {
        const r = resourceOut(() => { started++; return gates[i].wait; });
        const v = r.get();
        rendered++;
        o.push("<p>" + textOut(v._0) + "</p>");
      }, () => (o) => o.push("<i>wait</i>"));
    }
  };
  const stream = renderToStream(view, ctx);
  await flushMicrotasks();
  // All top-level loads start at once before any read.
  assert.equal(started, 3);
  assert.equal(rendered, 0);

  // All loads finish while nobody is reading: boundaries must wait as data, not render.
  gates.forEach((g, i) => g.open("v" + i));
  await flushMicrotasks();
  assert.equal(rendered, 0);

  // Once the reader drains, every boundary renders and arrives in order.
  const html = await readAll(stream);
  assert.equal(rendered, 3);
  for (let i = 0; i < 3; i++) {
    assert.ok(html.includes("<p>v" + i + "</p>"));
    assert.ok(html.includes('"app-r0.' + i + '.0"'));
    assert.ok(html.includes('"app-b0.' + i + '"'));
  }
});

test("no deadlock when nobody reads until all loads have finished", async () => {
  const g1 = gate(), g2 = gate();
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
  const stream = renderToStream(view, ctx);
  await flushMicrotasks();
  g1.open("one");
  g2.open("two");
  await flushMicrotasks();
  const html = await readAll(stream);
  assert.ok(html.includes("<b>one</b>"));
  assert.ok(html.includes("<b>two</b>"));
});

test("no deadlock with a reader that reads once and pauses, or on a 0-boundary page", async () => {
  // 0-boundary page closes cleanly after the shell.
  const emptyReader = renderToStream(() => (out) => out.push("<main>ok</main>"), ctx).getReader();
  const first = await emptyReader.read();
  assert.equal(first.done, false);
  assert.ok(new TextDecoder().decode(first.value).includes("<main>ok</main>"));
  assert.equal((await emptyReader.read()).done, true);

  // Reader asks once for the shell, waits for load, then reads the rest.
  const g = gate();
  const view = () => (out) => suspenseOut(out, (o) => {
    const r = resourceOut(() => g.wait);
    o.push("<span>" + textOut(r.get()._0) + "</span>");
  }, () => (o) => o.push("<i>loading</i>"));
  const reader = renderToStream(view, ctx).getReader();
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
  const g1 = gate(), g2 = gate(), g3 = gate();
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
  const reader = renderToStream(view, ctx).getReader();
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
  const g1 = gate(), g2 = gate();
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
  const reader = renderToStream(view, ctx).getReader();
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
    const gBad = gate(), gThrow = gate();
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
    const stream = renderToStream(view, ctx);
    await flushMicrotasks();
    gBad.fail(new Error("load-failed"));
    gThrow.open("ok");
    const html = await readAll(stream);
    assert.ok(html.includes("<b>err-fallback</b>"));
    assert.ok(html.includes("data-bad"));
    assert.deepEqual(errors.sort(), ["boom", "load-failed"]);
  } finally {
    setTaskErrorHandler(prev);
  }
});

test("large boundaries encode one at a time under a slow reader", async () => {
  const big = "x".repeat(20_000);
  const gates = [gate(), gate(), gate(), gate()];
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
  const stream = renderToStream(view, ctx);
  await flushMicrotasks();
  for (const g of gates) g.open(big);
  await flushMicrotasks();
  assert.equal(rendered, 0);

  const reader = stream.getReader();
  await reader.read(); // shell
  // First pull encodes only the first resource chunk (20KB >= BATCH), not all 4 boundaries.
  await reader.read();
  assert.equal(rendered, 0);
  // Drain the rest and confirm all 4 rendered.
  for (;;) {
    const { done } = await reader.read();
    if (done) break;
  }
  assert.equal(rendered, 4);
});
