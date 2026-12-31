import { test } from "node:test";
import assert from "node:assert/strict";
import { renderToStatic, renderToString } from "./html.js";
import { eachWindow, eachWindowOut, SSR_ROWS } from "./window.js";
import { document, install } from "./dom.js";
import { adopt, dispose, scope, signal } from "./ui.js";

const ctx = { std$Clock: { now_ms: () => 0 } };
// Parts of a page can only be made while a page is made.
const eachOnPage = (...args) => renderToString(() => () => eachWindowOut(...args), ctx);

test("eachWindowOut renders at most SSR_ROWS and valid spacers per container tag", () => {
  const items = Array.from({ length: 100 }, (_, i) => ({ id: i, text: "r" + i }));
  const out = [];
  eachOnPage(out, items, (x) => x.id, (x) => (o) => o.push("<tr><td>" + x.text + "</td></tr>"), false, 32, "tbody");
  const html = out.join("");
  const dataRows = html.match(/<tr><td>r\d+<\/td><\/tr>/g) ?? [];
  assert.equal(dataRows.length, SSR_ROWS);
  assert.ok(html.startsWith('<tr aria-hidden="true" role="presentation" data-bls-h="0">'));
  assert.ok(html.includes('data-bls-h="' + ((100 - SSR_ROWS) * 32) + '"'));
  assert.ok(!html.includes("style="));
  assert.ok(html.includes('colspan="1000"'));

  const ulOut = [];
  eachOnPage(ulOut, items.slice(0, 5), (x) => x.id, (x) => (o) => o.push("<li>" + x.text + "</li>"), false, 24, "ul");
  const ulHtml = ulOut.join("");
  assert.equal((ulHtml.match(/<li>r\d+<\/li>/g) ?? []).length, 5);
  assert.ok(ulHtml.startsWith('<li aria-hidden="true"'));
  assert.ok(ulHtml.endsWith('data-bls-h="0"></li>'));
  assert.ok(!ulHtml.includes("style="));

  const divOut = [];
  eachOnPage(divOut, [], (x) => x.id, () => () => {}, false, 20, "div");
  const divHtml = divOut.join("");
  assert.equal((divHtml.match(/<div aria-hidden="true"/g) ?? []).length, 2);
});

test("eachWindowOut traps duplicate_key beyond SSR_ROWS", () => {
  const items = Array.from({ length: 200 }, (_, i) => ({ id: i === 150 ? 100 : i }));
  assert.throws(
    () => eachOnPage([], items, (x) => x.id, () => () => {}, false, 32, "div"),
    (e) => e.code === "duplicate_key" && String(e.message).includes("100"),
  );
});

test("eachWindowOut traps non-positive or non-finite row_height", () => {
  for (const bad of [0, -1, -32.5, Number.NaN, Infinity, -Infinity]) {
    assert.throws(
      () => eachOnPage([], [{ id: 1 }], (x) => x.id, () => () => {}, false, bad, "div"),
      (e) => e.code === "row_height",
    );
  }
});

test("a static page has every row, because no code draws the others later", async () => {
  const items = Array.from({ length: 100 }, (_, i) => ({ id: i }));
  const html = await renderToStatic(() => (out) => eachWindowOut(out, items, (x) => x.id, (x) => (o) => o.push("<p>r" + x.id + "</p>"), false, 20, "div"), ctx);
  assert.equal(html.match(/<p>r\d+<\/p>/g).length, 100);
  assert.ok(!html.includes("aria-hidden"));
});

test("eachWindowOut and eachWindow support fallback when list is empty", () => {
  const out = [];
  eachOnPage(out, [], (x) => x.id, () => () => {}, false, 24, "div", () => (o) => o.push("<p>no rows</p>"));
  assert.equal(out.join(""), "<p>no rows</p>");

  install();
  globalThis.window ??= { innerHeight: 600, addEventListener() {}, removeEventListener() {} };
  globalThis.ResizeObserver ??= class { observe() {} disconnect() {} };
  globalThis.requestAnimationFrame ??= (f) => f();
  const host = document.createElement("div");
  const items = signal([]);
  let fbDisposed = 0;
  const root = scope(() => {
    eachWindow(
      host,
      null,
      () => items.get(),
      (x) => x.id,
      (item) => (p, b) => {
        const div = document.createElement("div");
        div.textContent = "row:" + item.get().id;
        p.insertBefore(div, b);
        return div;
      },
      true,
      24,
      () => (p, b) => {
        adopt(() => { fbDisposed++; });
        const pEl = document.createElement("p");
        pEl.textContent = "empty-window";
        p.insertBefore(pEl, b);
        return pEl;
      },
    );
  }, true);
  assert.equal(host.textContent, "empty-window");
  items.set([{ id: 1 }, { id: 2 }]);
  assert.equal(fbDisposed, 1);
  assert.ok(host.textContent.includes("row:1"));
  assert.ok(host.textContent.includes("row:2"));
  items.set([]);
  assert.equal(host.textContent, "empty-window");
  dispose(root);
  assert.equal(fbDisposed, 2);
});
