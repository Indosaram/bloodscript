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

  return out;
}
