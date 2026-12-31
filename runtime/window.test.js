import { test } from "node:test";
import assert from "node:assert/strict";
import { renderToStatic, renderToString } from "./html.js";
import { eachWindowOut, SSR_ROWS } from "./window.js";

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
  assert.ok(html.startsWith('<tr aria-hidden="true" role="presentation" style="height:0px;'));
  assert.ok(html.includes('height:' + ((100 - SSR_ROWS) * 32) + 'px;'));
  assert.ok(html.includes('colspan="1000"'));

  const ulOut = [];
  eachOnPage(ulOut, items.slice(0, 5), (x) => x.id, (x) => (o) => o.push("<li>" + x.text + "</li>"), false, 24, "ul");
  const ulHtml = ulOut.join("");
  assert.equal((ulHtml.match(/<li>r\d+<\/li>/g) ?? []).length, 5);
  assert.ok(ulHtml.startsWith('<li aria-hidden="true"'));
  assert.ok(ulHtml.endsWith('height:0px;list-style:none;padding:0;margin:0;border:0;overflow:hidden;overflow-anchor:none"></li>'));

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
