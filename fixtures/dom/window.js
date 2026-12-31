import * as $ from "../../../runtime/index.js";
import { SSR_ROWS } from "../../../runtime/window.js";
import * as browserMod from "./browser/window.js";
import * as serverMod from "./server/window.js";

const makeItems = (n, base = 0, prefix = "row") =>
  Array.from({ length: n }, (_, i) => ({ id: base + i, text: prefix + "-" + (base + i) }));

const scrollToAndWait = (box, top) => new Promise((resolve) => {
  const prev = box.scrollTop;
  const onScroll = () => { box.removeEventListener("scroll", onScroll); resolve(); };
  box.addEventListener("scroll", onScroll);
  box.scrollTop = top;
  if (box.scrollTop === prev) {
    box.removeEventListener("scroll", onScroll);
    resolve();
  }
});

const waitResize = (el, mutate) => new Promise((resolve) => {
  const ro = new ResizeObserver(() => { ro.disconnect(); requestAnimationFrame(resolve); });
  ro.observe(el);
  mutate();
});

export default async function () {
  const out = [];
  const check = (name, ok, detail = "") => out.push((ok ? "ok: " : "FAIL: ") + name + (ok ? "" : " (" + detail + ")"));
  const ctx = $.browserServices();

  // 1. Table: initial window, scroll to middle & end, add, remove, reorder, replace, shorten while scrolled, empty, resize, ARIA.
  const box = document.createElement("div");
  box.style.cssText = "height:320px;overflow-y:auto;position:relative";
  document.body.append(box);
  const rowsSig = $.signal(makeItems(1000));
  const hSig = $.signal(32);
  let stop = $.renderTo(box, browserMod.TableList, ctx, { get rows() { return rowsSig.get(); }, get h() { return hSig.get(); } });

  const dataRows = () => [...box.querySelectorAll("tbody tr[data-id]")];
  const ids = () => dataRows().map((r) => Number(r.dataset.id));
  const table = () => box.querySelector("table");

  check("table initial windowed", dataRows().length > 0 && dataRows().length < 40 && ids()[0] === 0, "len=" + dataRows().length);
  check("table aria-rowcount", table().getAttribute("aria-rowcount") === "1001", table().getAttribute("aria-rowcount"));
  check("table aria-rowindex first", dataRows()[0].getAttribute("aria-rowindex") === "2", dataRows()[0].getAttribute("aria-rowindex"));

  // Fast jump to middle (row 500)
  await scrollToAndWait(box, 500 * 32);
  const midIds = ids();
  check("table scroll mid includes 500..509", midIds.includes(500) && midIds.includes(509) && midIds[0] > 480 && midIds.length < 40, midIds.join(","));
  check("table aria-rowindex at 500", box.querySelector('tr[data-id="500"]')?.getAttribute("aria-rowindex") === "502");
  check("table scrollTop did not jump", Math.abs(box.scrollTop - 500 * 32) <= 1, String(box.scrollTop));

  // Fast jump to very end
  await scrollToAndWait(box, 999 * 32);
  const endIds = ids();
  check("table scroll end includes 999", endIds[endIds.length - 1] === 999 && endIds.length < 40, endIds.join(","));

  // List gets shorter while scrolled down (1000 -> 20)
  rowsSig.set(makeItems(20));
  const shortIds = ids();
  check("table shortened while scrolled", shortIds.includes(19) && shortIds.length <= 20, shortIds.join(","));
  check("table aria-rowcount after shorten", table().getAttribute("aria-rowcount") === "21", table().getAttribute("aria-rowcount"));

  // Add, remove, reorder, replace, empty
  rowsSig.set(makeItems(100));
  await scrollToAndWait(box, 0);
  // Prepend 1 item
  rowsSig.set([{ id: 9999, text: "prepended" }, ...makeItems(100)]);
  check("table prepend", ids()[0] === 9999 && dataRows()[0].children[1].textContent === "prepended", ids().slice(0, 5).join(","));
  // Remove first item
  rowsSig.set(rowsSig.get().slice(1));
  check("table remove first", ids()[0] === 0, ids().slice(0, 5).join(","));
  // Reorder: reverse
  rowsSig.set(makeItems(100).reverse());
  check("table reverse", ids()[0] === 99 && ids()[1] === 98, ids().slice(0, 5).join(","));
  // Replace all with new keys
  rowsSig.set(makeItems(200, 5000, "rep"));
  check("table replace all", ids()[0] === 5000 && dataRows()[0].children[1].textContent === "rep-5000", ids().slice(0, 5).join(","));
  // Empty list
  rowsSig.set([]);
  check("table empty", dataRows().length === 0 && table().getAttribute("aria-rowcount") === "1", String(dataRows().length));

  // Resize container taller
  rowsSig.set(makeItems(200));
  const countBefore = dataRows().length;
  await waitResize(box, () => { box.style.height = "640px"; });
  check("table resize grows visible rows", dataRows().length > countBefore, countBefore + "->" + dataRows().length);

  // duplicate_key traps for WHOLE list (far outside visible window)
  let dupCode = "";
  try {
    const dup = makeItems(500);
    dup[450] = { id: 300, text: "dup" };
    rowsSig.set(dup);
  } catch (e) { dupCode = e.code ?? String(e); }
  check("duplicate_key traps outside viewport", dupCode === "duplicate_key", dupCode);
  rowsSig.set(makeItems(100));

  // Runtime row_height <= 0 traps
  let badHCode = "";
  try { hSig.set(0); } catch (e) { badHCode = e.code ?? String(e); }
  check("runtime row_height=0 traps", badHCode === "row_height", badHCode);
  hSig.set(32);

  stop();
  box.remove();

  // 2. Hidden container at first, shown later
  const hidBox = document.createElement("div");
  hidBox.style.cssText = "display:none;height:320px;overflow-y:auto";
  document.body.append(hidBox);
  stop = $.renderTo(hidBox, browserMod.UlList, ctx, { rows: makeItems(300) });
  check("hidden container mounts 0 rows initially", hidBox.querySelectorAll("li[data-id]").length === 0, String(hidBox.querySelectorAll("li[data-id]").length));
  await waitResize(hidBox, () => { hidBox.style.display = "block"; });
  check("hidden container renders when shown", hidBox.querySelectorAll("li[data-id]").length > 5 && hidBox.querySelectorAll("li[data-id]").length < 40, String(hidBox.querySelectorAll("li[data-id]").length));
  stop();
  hidBox.remove();

  // 3. UL list: ARIA setsize/posinset + focus preservation while scrolled out + blur cleanup
  const ulBox = document.createElement("div");
  ulBox.style.cssText = "height:320px;overflow-y:auto";
  document.body.append(ulBox);
  const ulSig = $.signal(makeItems(500));
  stop = $.renderTo(ulBox, browserMod.UlList, ctx, { get rows() { return ulSig.get(); } });
  const li0 = ulBox.querySelector('li[data-id="0"]');
  check("ul aria-setsize/posinset", li0?.getAttribute("aria-setsize") === "500" && li0?.getAttribute("aria-posinset") === "1");

  const input2 = ulBox.querySelector('li[data-id="2"] input');
  input2.focus();
  input2.value = "typed-before";
  // Firefox brings a newly focused field into view in the next frame, in any list. Let that happen first.
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  await scrollToAndWait(ulBox, 250 * 32);
  check("focus kept while scrolled out", document.activeElement === input2 && input2.value === "typed-before" && ulBox.querySelector('li[data-id="250"]') !== null);
  input2.value = "typed-while-out";
  await scrollToAndWait(ulBox, 0);
  check("focus kept after scrolling back", document.activeElement === input2 && ulBox.querySelector('li[data-id="2"] input') === input2 && input2.value === "typed-while-out");
  // Scroll out again, then blur -> off-screen row is removed
  await scrollToAndWait(ulBox, 250 * 32);
  input2.blur();
  await Promise.resolve();
  check("blurred off-screen row removed", ulBox.querySelector('li[data-id="2"]') === null);
  stop();
  ulBox.remove();

  // 4. Two lists in one container + plain div has no invalid ARIA
  const twoBox = document.createElement("div");
  twoBox.style.cssText = "height:320px;overflow-y:auto";
  document.body.append(twoBox);
  stop = $.renderTo(twoBox, browserMod.TwoDivLists, ctx, { first: makeItems(200, 0, "a"), second: makeItems(200, 0, "b") });
  check("two lists top shows list A only", twoBox.querySelectorAll(".a").length > 0 && twoBox.querySelectorAll(".b").length === 0);
  check("plain div has no invalid aria", twoBox.querySelector(".a").getAttribute("aria-posinset") === null && twoBox.querySelector(".a").getAttribute("aria-rowindex") === null);
  // Boundary between list A (200*32 = 6400) and list B
  await scrollToAndWait(twoBox, 6400 - 160);
  check("two lists boundary shows both A and B", twoBox.querySelector('.a[data-id="199"]') !== null && twoBox.querySelector('.b[data-id="0"]') !== null);
  // Deep inside list B
  await scrollToAndWait(twoBox, 6400 + 100 * 32);
  check("two lists bottom shows list B only", twoBox.querySelectorAll(".a").length === 0 && twoBox.querySelector('.b[data-id="100"]') !== null);
  stop();
  twoBox.remove();

  // 5. SSR + Hydrate at scrollTop=0 AND with browser-restored scroll position
  const ssrItems = makeItems(300);
  const ssrHtml = $.renderToString(serverMod.TableList, ctx, { rows: ssrItems, h: 32 }, { id: "ssr1" });
  const ssrHost = document.createElement("div");
  ssrHost.style.cssText = "height:320px;overflow-y:auto";
  ssrHost.innerHTML = ssrHtml;
  document.body.append(ssrHost);
  const ssrCount = ssrHost.querySelectorAll("tbody tr[data-id]").length;
  const firstRowBefore = ssrHost.querySelector('tbody tr[data-id="0"]');
  let errCount = 0;
  const origErr = console.error;
  console.error = (...a) => { errCount++; origErr(...a); };
  const stopSsr1 = $.hydrate(browserMod.TableList, ctx, { id: "ssr1" });
  check("ssr renders SSR_ROWS", ssrCount === SSR_ROWS, String(ssrCount));
  check("hydrate at 0 reuses row without mismatch", errCount === 0 && ssrHost.querySelector('tbody tr[data-id="0"]') === firstRowBefore);
  stopSsr1();
  ssrHost.remove();

  // Hydrate with restored scroll position (scrollTop = 120 * 32)
  const ssrHtml2 = $.renderToString(serverMod.TableList, ctx, { rows: ssrItems, h: 32 }, { id: "ssr2" });
  const ssrHost2 = document.createElement("div");
  ssrHost2.style.cssText = "height:320px;overflow-y:auto";
  ssrHost2.innerHTML = ssrHtml2;
  document.body.append(ssrHost2);
  ssrHost2.scrollTop = 120 * 32;
  const stopSsr2 = $.hydrate(browserMod.TableList, ctx, { id: "ssr2" });
  console.error = origErr;
  check("hydrate with restored scroll shows row 120 without mismatch", errCount === 0 && ssrHost2.querySelector('tbody tr[data-id="120"]') !== null, "err=" + errCount);
  stopSsr2();
  ssrHost2.remove();

  // 5b. Window scrolling (no overflow-y ancestor)
  const winHost = document.createElement("div");
  document.body.append(winHost);
  stop = $.renderTo(winHost, browserMod.UlList, ctx, { rows: makeItems(300) });
  check("window scroll initial windowed", winHost.querySelectorAll("li[data-id]").length > 0 && winHost.querySelectorAll("li[data-id]").length < 60);
  await new Promise((resolve) => {
    const onScroll = () => { window.removeEventListener("scroll", onScroll); resolve(); };
    window.addEventListener("scroll", onScroll);
    window.scrollTo(0, 150 * 32);
  });
  check("window scroll to row 150", winHost.querySelector('li[data-id="150"]') !== null);
  stop();
  winHost.remove();
  window.scrollTo(0, 0);

  // 6. 100-round listener & ResizeObserver cleanup
  let listeners = 0, observers = 0;
  const { addEventListener, removeEventListener } = EventTarget.prototype;
  EventTarget.prototype.addEventListener = function (...a) { listeners++; return addEventListener.apply(this, a); };
  EventTarget.prototype.removeEventListener = function (...a) { listeners--; return removeEventListener.apply(this, a); };
  const OrigRO = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class extends OrigRO {
    constructor(cb) { super(cb); observers++; }
    disconnect() { observers--; return super.disconnect(); }
  };
  const cleanBox = document.createElement("div");
  cleanBox.style.cssText = "height:320px;overflow-y:auto";
  document.body.append(cleanBox);
  const small = makeItems(100);
  for (let i = 0; i < 100; i++) {
    const s = $.renderTo(cleanBox, browserMod.UlList, ctx, { rows: small });
    s();
  }
  EventTarget.prototype.addEventListener = addEventListener;
  EventTarget.prototype.removeEventListener = removeEventListener;
  globalThis.ResizeObserver = OrigRO;
  cleanBox.remove();
  check("100 rounds zero leaked listeners and observers", listeners === 0 && observers === 0, `listeners=${listeners}, observers=${observers}`);

  // 7. Defect 1: overflow-x:auto wrapper (must NOT mount all 1000 rows), nested scrollers, wrapper becoming scrollable later.
  const oxHost = document.createElement("div");
  document.body.append(oxHost);
  stop = $.renderTo(oxHost, browserMod.OverflowXTable, ctx, { rows: makeItems(1000) });
  const oxCount = oxHost.querySelectorAll("tr.ox-row").length;
  check("overflow-x wrapper stays windowed", oxCount > 0 && oxCount < 100, "count=" + oxCount);
  await new Promise((resolve) => {
    const onScroll = () => { window.removeEventListener("scroll", onScroll); resolve(); };
    window.addEventListener("scroll", onScroll);
    window.scrollTo(0, 300 * 32);
  });
  check("overflow-x wrapper updates on window scroll", oxHost.querySelector('tr.ox-row[data-id="300"]') !== null);
  stop();
  oxHost.remove();
  window.scrollTo(0, 0);

  // Nested scrollers: outer clips inner, scrolling either updates rows
  const outer = document.createElement("div");
  outer.style.cssText = "height:240px;overflow-y:auto";
  const pad = document.createElement("div");
  pad.style.cssText = "height:200px";
  const inner = document.createElement("div");
  inner.style.cssText = "height:600px;overflow-y:auto";
  outer.append(pad, inner);
  document.body.append(outer);
  stop = $.renderTo(inner, browserMod.UlList, ctx, { rows: makeItems(500) });
  const nestedInitial = inner.querySelectorAll("li[data-id]").length;
  // Visible intersection is only 40px (240 - 200), so much fewer rows than a 600px unclipped inner
  check("nested scrollers intersect visible area", nestedInitial > 0 && nestedInitial < 25, "len=" + nestedInitial);
  // Scroll outer down 200px so inner fills outer (240px)
  await scrollToAndWait(outer, 200);
  const nestedAfterOuter = inner.querySelectorAll("li[data-id]").length;
  check("nested scrollers react to outer scroll", nestedAfterOuter > nestedInitial, nestedInitial + "->" + nestedAfterOuter);
  // Scroll inner down to row 200
  await scrollToAndWait(inner, 200 * 32);
  check("nested scrollers react to inner scroll", inner.querySelector('li[data-id="200"]') !== null);
  stop();
  outer.remove();

  // Wrapper that later becomes scrollable
  const dynWrap = document.createElement("div");
  document.body.append(dynWrap);
  stop = $.renderTo(dynWrap, browserMod.UlList, ctx, { rows: makeItems(500) });
  await waitResize(dynWrap, () => { dynWrap.style.cssText = "height:200px;overflow-y:auto"; });
  await scrollToAndWait(dynWrap, 150 * 32);
  check("wrapper becoming scrollable later updates rows", dynWrap.querySelector('li[data-id="150"]') !== null);
  stop();
  dynWrap.remove();

  // 8. Defect 2: focused row pinned at TRUE position (above and below), never moved in DOM
  const pinBox = document.createElement("div");
  pinBox.style.cssText = "height:320px;overflow-y:auto;position:relative";
  document.body.append(pinBox);
  const pinSig = $.signal(makeItems(1000));
  stop = $.renderTo(pinBox, browserMod.UlList, ctx, { get rows() { return pinSig.get(); } });
  const ul = pinBox.querySelector("ul");
  const li3 = pinBox.querySelector('li[data-id="3"]');
  const in3 = li3.querySelector("input");
  let li3Moved = false;
  const mo = new MutationObserver((muts) => {
    for (const m of muts) {
      for (const n of m.removedNodes) if (n === li3) li3Moved = true;
      for (const n of m.addedNodes) if (n === li3) li3Moved = true;
    }
  });
  mo.observe(ul, { childList: true });
  in3.focus();
  await scrollToAndWait(pinBox, 500 * 32);
  const ulTop = ul.getBoundingClientRect().top;
  const li3Offset = li3.getBoundingClientRect().top - ulTop;
  check("pinned row above stays at true position", Math.abs(li3Offset - 3 * 32) <= 2, "offset=" + li3Offset);
  check("pinned row above never moved in DOM", !li3Moved && document.activeElement === in3, "moved=" + li3Moved);
  in3.scrollIntoView({ block: "nearest" });
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  check("scrolling focused row into view returns to row 3", pinBox.scrollTop < 200, "scrollTop=" + pinBox.scrollTop);
  mo.disconnect();
  in3.blur();

  // Pin BELOW visible window
  await scrollToAndWait(pinBox, 500 * 32);
  const li500 = pinBox.querySelector('li[data-id="500"]');
  const in500 = li500.querySelector("input");
  let li500Moved = false;
  const mo2 = new MutationObserver((muts) => {
    for (const m of muts) {
      for (const n of m.removedNodes) if (n === li500) li500Moved = true;
      for (const n of m.addedNodes) if (n === li500) li500Moved = true;
    }
  });
  mo2.observe(ul, { childList: true });
  in500.focus();
  await scrollToAndWait(pinBox, 0);
  const li500Offset = li500.getBoundingClientRect().top - ul.getBoundingClientRect().top;
  check("pinned row below stays at true position", Math.abs(li500Offset - 500 * 32) <= 2, "offset=" + li500Offset);
  check("pinned row below never moved in DOM", !li500Moved && document.activeElement === in500, "moved=" + li500Moved);
  mo2.disconnect();
  in500.blur();
  stop();
  pinBox.remove();

  // 9. Defect 3: overflowAnchor refcount with two lists in one scroller (both disposal orders)
  for (const order of ["first-then-second", "second-then-first"]) {
    const sc = document.createElement("div");
    sc.style.cssText = "height:320px;overflow-y:auto;overflow-anchor:auto";
    const h1 = document.createElement("div"), h2 = document.createElement("div");
    sc.append(h1, h2);
    document.body.append(sc);
    const s1 = $.renderTo(h1, browserMod.UlList, ctx, { rows: makeItems(100, 0, "x") });
    const s2 = $.renderTo(h2, browserMod.UlList, ctx, { rows: makeItems(100, 0, "y") });
    const duringBoth = sc.style.overflowAnchor;
    if (order === "first-then-second") { s1(); } else { s2(); }
    const afterOne = sc.style.overflowAnchor;
    if (order === "first-then-second") { s2(); } else { s1(); }
    const afterBoth = sc.style.overflowAnchor;
    check("overflowAnchor restored (" + order + ")", duringBoth === "none" && afterOne === "none" && afterBoth === "auto", `${duringBoth}/${afterOne}/${afterBoth}`);
    sc.remove();
  }

  // 10. Defect 4: scroll-created rows have proper owner/batch: effect sees DOM, Suspense/resource, forms, error in row body
  const pending = new Map();
  globalThis.slow = (name) => new Promise((res) => pending.set(name, res));
  const fxInDom = new Map();
  const origLog = console.log;
  const richBox = document.createElement("div");
  richBox.style.cssText = "height:200px;overflow-y:auto";
  document.body.append(richBox);
  console.log = (msg) => {
    if (typeof msg === "string" && msg.startsWith("fx:")) {
      const id = Number(msg.slice(3));
      fxInDom.set(id, richBox.querySelector(`li[data-rich-id="${id}"]`) !== null);
    } else origLog(msg);
  };
  stop = $.renderTo(richBox, browserMod.RichList, ctx, {
    rows: makeItems(400, 0, "v"),
    bad_id: -1,
  });
  // Initial row 0
  const r0 = richBox.querySelector('li[data-rich-id="0"]');
  check("initial row effect sees DOM", fxInDom.get(0) === true, String(fxInDom.get(0)));
  check("initial row suspense fallback", r0?.querySelector("i")?.textContent === "wait");
  pending.get("r-0")?.("ok-0");
  await new Promise((r) => setTimeout(r, 10));
  check("initial row suspense resolved", r0?.querySelector("b")?.textContent === "ok-0", r0?.querySelector("b")?.textContent);
  // Scroll to row 200 (created from scroll event)
  await scrollToAndWait(richBox, 200 * 32);
  const r200 = richBox.querySelector('li[data-rich-id="200"]');
  check("scroll row effect sees DOM", fxInDom.get(200) === true, String(fxInDom.get(200)));
  check("scroll row suspense fallback", r200?.querySelector("i")?.textContent === "wait");
  pending.get("r-200")?.("ok-200");
  await new Promise((r) => setTimeout(r, 10));
  check("scroll row suspense resolved", r200?.querySelector("b")?.textContent === "ok-200", r200?.querySelector("b")?.textContent);
  // Forms inside scroll-created row
  const txt200 = r200.querySelector("input.txt");
  const chk200 = r200.querySelector("input.chk");
  txt200.value = "edited";
  txt200.dispatchEvent(new Event("input"));
  chk200.checked = true;
  chk200.dispatchEvent(new Event("change"));
  check("scroll row form bindings work", r200.querySelector("em.out")?.textContent === "edited:Y", r200.querySelector("em.out")?.textContent);
  stop();
  richBox.remove();

  // Error inside a scroll-created row body: error surfaces cleanly without leaking effects/DOM
  const errBox = document.createElement("div");
  errBox.style.cssText = "height:200px;overflow-y:auto";
  document.body.append(errBox);
  let scrollErr = null;
  const onWinErr = (e) => { e.preventDefault(); scrollErr = e.error; };
  window.addEventListener("error", onWinErr);
  let badFxRan = false;
  console.log = (msg) => {
    if (msg === "fx:200") badFxRan = true;
    else if (typeof msg !== "string" || !msg.startsWith("fx:")) origLog(msg);
  };
  stop = $.renderTo(errBox, browserMod.RichList, ctx, {
    rows: makeItems(300, 0, "e"),
    bad_id: 200,
  });
  await scrollToAndWait(errBox, 200 * 32);
  window.removeEventListener("error", onWinErr);
  console.log = origLog;
  check("scroll row error surfaces cleanly without running its effect", scrollErr !== null && !badFxRan && errBox.querySelector('li[data-rich-id="200"]') === null, `err=${scrollErr}, fx=${badFxRan}`);
  stop();
  errBox.remove();
  delete globalThis.slow;

  // 11. Defect 6: ARIA omitted for two lists in one table & tfoot; mismatched row heights settle without looping
  const t2Box = document.createElement("div");
  t2Box.style.cssText = "height:320px;overflow-y:auto";
  document.body.append(t2Box);
  stop = $.renderTo(t2Box, browserMod.TwoListsInTable, ctx, { first: makeItems(50, 0, "a"), second: makeItems(50, 100, "b") });
  const t2 = t2Box.querySelector("table");
  check("two lists in one tbody omit aria-rowcount/index", t2.getAttribute("aria-rowcount") === null && t2Box.querySelector("tr[aria-rowindex]") === null, t2.getAttribute("aria-rowcount"));
  stop();
  t2Box.remove();

  const tb2Box = document.createElement("div");
  tb2Box.style.cssText = "height:320px;overflow-y:auto";
  document.body.append(tb2Box);
  stop = $.renderTo(tb2Box, browserMod.TwoTbodiesTable, ctx, { first: makeItems(50, 0, "a"), second: makeItems(50, 100, "b") });
  const tb2 = tb2Box.querySelector("table");
  check("two tbodies in one table omit aria-rowcount/index", tb2.getAttribute("aria-rowcount") === null && tb2Box.querySelector("tr[aria-rowindex]") === null, tb2.getAttribute("aria-rowcount"));
  stop();
  tb2Box.remove();

  const tfBox = document.createElement("div");
  tfBox.style.cssText = "height:320px;overflow-y:auto";
  document.body.append(tfBox);
  stop = $.renderTo(tfBox, browserMod.TfootTable, ctx, { rows: makeItems(50, 0, "f") });
  const tf = tfBox.querySelector("table");
  check("table with tfoot omits aria-rowcount/index", tf.getAttribute("aria-rowcount") === null && tfBox.querySelector("tr[aria-rowindex]") === null, tf.getAttribute("aria-rowcount"));
  stop();
  tfBox.remove();

  // Mismatched row heights (taller 56px and shorter 16px vs row_height=32) must settle without looping
  for (const css_h of ["56px", "16px"]) {
    const mmBox = document.createElement("div");
    mmBox.style.cssText = "height:320px;overflow-y:auto";
    document.body.append(mmBox);
    stop = $.renderTo(mmBox, browserMod.MismatchedList, ctx, { rows: makeItems(200), css_h });
    await scrollToAndWait(mmBox, 100 * 32);
    await scrollToAndWait(mmBox, mmBox.scrollHeight);
    let mutations = 0;
    const mmObs = new MutationObserver(() => { mutations++; });
    mmObs.observe(mmBox.querySelector("ul"), { childList: true, attributes: true, subtree: true });
    for (let f = 0; f < 6; f++) await new Promise((r) => requestAnimationFrame(r));
    mmObs.disconnect();
    check("mismatched height " + css_h + " settles without looping", mutations < 5, "mutations=" + mutations);
    stop();
    mmBox.remove();
  }

  // 12. Rows that start with a comment, a page whose body has overflow, and a focused row that is not live.
  const frames = async (n) => { for (let i = 0; i < n; i++) await new Promise((r) => requestAnimationFrame(r)); };
  const pageBox = document.createElement("div"), root = document.documentElement, was = [root.style.cssText, document.body.style.cssText];
  root.style.height = "100%";
  document.body.style.cssText += ";height:100%;overflow-x:hidden";
  document.body.prepend(pageBox);
  stop = $.renderTo(pageBox, browserMod.ComponentTable, ctx, { rows: makeItems(5000) });
  await frames(3);
  const kept = pageBox.querySelector('tr[data-id="0"]');
  await frames(4);
  check("component rows stay in the page", kept !== null && kept.isConnected);
  const bodyTop = pageBox.getBoundingClientRect().top + window.scrollY;
  await new Promise((r) => { document.addEventListener("scroll", r, { once: true }); window.scrollTo(0, bodyTop + 3000 * 32); });
  await frames(2);
  const shown = pageBox.querySelector('tr[data-id="3005"]')?.getBoundingClientRect();
  check("body overflow does not hide the rows", shown !== undefined && Math.abs(shown.top - 5 * 32) <= 1, String(shown?.top));
  stop();
  pageBox.remove();
  [root.style.cssText, document.body.style.cssText] = was;
  window.scrollTo(0, 0);

  const fnBox = document.createElement("div"), fnRows = $.signal(makeItems(1000, 0, "old"));
  fnBox.style.cssText = "height:320px;overflow-y:auto";
  document.body.append(fnBox);
  stop = $.renderTo(fnBox, browserMod.FunctionTable, ctx, { get rows() { return fnRows.get(); } });
  fnBox.querySelector('tr[data-id="3"] input').focus();
  fnRows.set(makeItems(1000, 0, "new"));
  check("focused row shows its new item", fnBox.querySelector('tr[data-id="3"]').textContent === "new-3", fnBox.querySelector('tr[data-id="3"]')?.textContent);
  stop();
  fnBox.remove();

  return out;
}
