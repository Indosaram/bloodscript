import { test } from "node:test";
import assert from "node:assert/strict";
import { renderToStream, renderToString } from "./html.js";
import { hydrate } from "./hydrate.js";

const ctx = { std$Clock: { now_ms: () => 1700000000000 } };
const drain = async (stream) => {
  let out = "";
  const dec = new TextDecoder();
  for await (const chunk of stream) out += dec.decode(chunk, { stream: true });
  return out + dec.decode();
};

test("static view omits state and scripts in renderToString and renderToStream", async () => {
  const Static = (_ctx, { title }) => (out) => { out.push("<h1>" + title + "</h1>"); };
  Static.static = true;
  const html = renderToString(Static, ctx, { title: "hi" });
  assert.equal(html, '<div id="app"><h1>hi</h1></div>');
  assert.ok(!html.includes("-state"));
  assert.ok(!html.includes("<script"));
  const streamed = await drain(renderToStream(Static, ctx, { title: "hi" }));
  assert.equal(streamed, '<div id="app"><h1>hi</h1></div>');
  assert.ok(!streamed.includes("$bls="));
  assert.ok(!streamed.includes("<script"));
});

test("explicit script option still emits state and script on a static view", async () => {
  const Static = (_ctx, { n }) => (out) => { out.push("<p>" + n + "</p>"); };
  Static.static = true;
  const html = renderToString(Static, ctx, { n: 3 }, { nonce: "abc", script: "./app.js" });
  assert.ok(html.includes('id="app-state" nonce="abc"'));
  assert.ok(html.includes('<script type="module" nonce="abc" src="./app.js"></script>'));
  const streamed = await drain(renderToStream(Static, ctx, { n: 3 }, { nonce: "abc", script: "./app.js" }));
  assert.ok(streamed.includes('id="app-state" nonce="abc"'));
  assert.ok(streamed.includes('import("./app.js")'));
  assert.ok(streamed.includes("$bls="));
});

test("non-static view keeps state even without script option", async () => {
  const Live = (_ctx, { n }) => (out) => { out.push("<p>" + n + "</p>"); };
  const html = renderToString(Live, ctx, { n: 7 });
  assert.ok(html.includes('id="app-state"'));
  assert.ok(html.includes('"n":7'));
  const streamed = await drain(renderToStream(Live, ctx, { n: 7 }));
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
      () => hydrate(Static, ctx),
      (e) => e instanceof Error && e.message.includes("#app-state") && e.message.includes("script"),
    );
  } finally {
    globalThis.document = prev;
  }
});

test("cancelling a static renderToStream closes cleanly", async () => {
  const Static = () => (out) => { out.push("<p>ok</p>"); };
  Static.static = true;
  const reader = renderToStream(Static, ctx, {}).getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  await reader.cancel();
});
