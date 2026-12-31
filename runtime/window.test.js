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
  assert.ok(!html.includes("colspan"));
  assert.ok(html.endsWith('></tr>'));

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

test("Page.open renders windowed <For> inside a table without crashing", async () => {
  const { document } = await import("./dom.js");
  const { Page_open, Page_texts, Page_settle } = await import("./page.js");
  const { eachWindow } = await import("./window.js");
  const { template, open, close } = await import("./ui.js");

  const t = template('<table><thead><tr><th>Title</th></tr></thead><tbody><!----></tbody></table>', false);
  const items = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, title: "Row " + (i + 1) }));
  Page_open((parent, before) => {
    const first = open(t);
    const tb = first.querySelector("tbody");
    const marker = tb.firstChild;
    eachWindow(tb, marker, () => items, (x) => x.id, (item) => (p, b) => {
      const tr = document.createElement("tr");
      tr.setAttribute("class", "row");
      const td = document.createElement("td");
      td.textContent = item.get().title;
      tr.appendChild(td);
      p.insertBefore(tr, b);
      return tr;
    }, true, 56);
    return close(first, first.parentNode.lastChild, parent, before);
  });
  await Page_settle();
  const rows = Page_texts({}, ".row");
  assert.ok(rows.length > 0 && rows.length < 100);
  assert.equal(rows[0], "Row 1");
  const table = document.querySelector("table");
  assert.equal(table.getAttribute("aria-rowcount"), "101");
  assert.equal(document.querySelector("tr.row").getAttribute("aria-rowindex"), "2");
});

test("Page.open omits table aria-rowcount with tfoot or multiple tbodies or sibling rows", async () => {
  const { document } = await import("./dom.js");
  const { Page_open } = await import("./page.js");
  const { eachWindow } = await import("./window.js");
  const { template, open, close } = await import("./ui.js");

  const items = [{ id: 1, title: "One" }];
  const cases = [
    '<table><thead><tr><th>T</th></tr></thead><tbody><!----></tbody><tfoot><tr><td>F</td></tr></tfoot></table>',
    '<table><tbody><!----></tbody><tbody><tr><td>B2</td></tr></tbody></table>',
    '<table><tbody><tr><td>Pre</td></tr><!----></tbody></table>',
  ];
  for (const html of cases) {
    const t = template(html, false);
    Page_open((parent, before) => {
      const first = open(t);
      const tb = first.querySelector("tbody");
      const marker = tb.lastChild;
      eachWindow(tb, marker, () => items, (x) => x.id, (item) => (p, b) => {
        const tr = document.createElement("tr");
        const td = document.createElement("td");
        td.textContent = item.get().title;
        tr.appendChild(td);
        p.insertBefore(tr, b);
        return tr;
      }, true, 56);
      return close(first, first.parentNode.lastChild, parent, before);
    });
    assert.equal(document.querySelector("table").getAttribute("aria-rowcount"), null, html);
  }
});
