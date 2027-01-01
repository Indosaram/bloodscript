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
  assert.ok(html.includes('height="' + ((100 - SSR_ROWS) * 32) + '"'));
  assert.ok(!html.includes("style="));
  assert.ok(!html.includes("colspan"));
  assert.ok(html.endsWith('></tr>'));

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

test("eachWindow with live=false does not crash when list shrinks past scroll while a focused row's item changes", () => {
  install();
  const prevWin = globalThis.window;
  const prevRO = globalThis.ResizeObserver;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevGCS = globalThis.getComputedStyle;
  globalThis.window = { innerHeight: 200, addEventListener() {}, removeEventListener() {} };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  globalThis.requestAnimationFrame = (f) => f();
  globalThis.getComputedStyle = () => ({ overflowY: "visible" });

  try {
    document.body.textContent = "";
    const host = document.createElement("div");
    document.body.appendChild(host);
    host.getClientRects = () => [{ top: 0, bottom: 200, left: 0, right: 100 }];

    // Simulate listTop = -2000 (scrolled down 2000px), then clamped to 0 after spacers shrink
    let listTop = 0;
    const origCreate = document.createElement.bind(document);
    const patchRect = (node) => {
      node.getBoundingClientRect = () => ({ top: listTop, bottom: listTop + 200, left: 0, right: 100 });
      return node;
    };

    const items = signal(Array.from({ length: 100 }, (_, i) => ({ id: i, label: "v1-" + i })));
    const root = scope(() => {
      eachWindow(
        host,
        null,
        () => items.get(),
        (x) => x.id,
        (item) => (p, b) => {
          const btn = origCreate("button");
          btn.textContent = item.label;
          p.insertBefore(btn, b);
          return btn;
        },
        false,
        20,
      );
    }, true);

    // Patch topSpacer so computeRange sees scrolled-past-end geometry before clamp, then 0 after clamp
    const topSpacer = host.firstChild;
    let clamped = false;
    topSpacer.getBoundingClientRect = () => {
      if (clamped) return { top: 0, bottom: 0, left: 0, right: 100 };
      return { top: listTop, bottom: listTop, left: 0, right: 100 };
    };
    const origSetHeight = Object.getOwnPropertyDescriptor(topSpacer.style, "height");
    // Simulate browser clamping scrollTop once spacers shrink during reconcile(0, 0, ...)
    const bottomSpacer = host.lastChild;
    const prevSetStyle = bottomSpacer.style;
    const origStyle = bottomSpacer.style;
    let shrinkCount = 0;
    bottomSpacer.style = new Proxy(origStyle, {
      set(target, prop, value) {
        target[prop] = value;
        if (prop === "height" && value === "60px") {
          shrinkCount++;
          clamped = true;
        }
        return true;
      },
    });
    void prevSetStyle;
    void origSetHeight;
    void patchRect;

    // Focus row 0, then scroll past the upcoming shrunk length (3 rows * 20px = 60px)
    const focusedBtn = host.querySelector("button");
    assert.ok(focusedBtn);
    focusedBtn.focus();
    assert.equal(document.activeElement, focusedBtn);
    listTop = -1000;

    // Shrink list to 3 items and replace item 0 with a new object (live=false triggers pin = -1 and unmount in first reconcile)
    assert.doesNotThrow(() => {
      items.set([
        { id: 0, label: "v2-0" },
        { id: 1, label: "v2-1" },
        { id: 2, label: "v2-2" },
      ]);
    });
    assert.ok(shrinkCount >= 1);
    assert.ok(host.textContent.includes("v2-0"));
    dispose(root);
  } finally {
    document.activeElement?.blur?.();
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    if (prevRO === undefined) delete globalThis.ResizeObserver; else globalThis.ResizeObserver = prevRO;
    if (prevRAF === undefined) delete globalThis.requestAnimationFrame; else globalThis.requestAnimationFrame = prevRAF;
    if (prevGCS === undefined) delete globalThis.getComputedStyle; else globalThis.getComputedStyle = prevGCS;
  }
});
