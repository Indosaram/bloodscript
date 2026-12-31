// Windowed <For row_height={...}>: keeps only rows near the visible viewport in the DOM.
import { trap } from "./core.js";
import { putOut } from "./html.js";
import { adopt, close, dispose, nextNode, place, render, effect, scope, signal, untrack } from "./ui.js";

// Number of rows rendered on the server before the trailing spacer.
export const SSR_ROWS = 40;
const OVERSCAN = 6;

function checkHeight(h) {
  if (typeof h !== "number" || !(h > 0 && Number.isFinite(h))) trap("row_height", String(h));
  return h;
}

function spacerKind(tag) {
  if (tag === "tbody" || tag === "thead" || tag === "tfoot" || tag === "table") return "tr";
  if (tag === "ul" || tag === "ol" || tag === "menu") return "li";
  return "div";
}

function spacerHtml(kind, h) {
  if (kind === "tr") {
    const d = h > 0 ? "" : ";display:none";
    return '<tr aria-hidden="true" role="presentation" style="height:' + h + 'px;padding:0;border:0;margin:0;overflow-anchor:none' + d + '"><td colspan="1000" style="height:' + h + 'px;padding:0;border:0;margin:0;line-height:0;font-size:0"></td></tr>';
  }
  if (kind === "li") {
    return '<li aria-hidden="true" role="presentation" style="height:' + h + 'px;list-style:none;padding:0;margin:0;border:0;overflow:hidden;overflow-anchor:none"></li>';
  }
  return '<div aria-hidden="true" style="height:' + h + 'px;padding:0;margin:0;border:0;overflow:hidden;overflow-anchor:none"></div>';
}

function makeSpacer(kind) {
  const el = document.createElement(kind);
  el.setAttribute("aria-hidden", "true");
  if (kind === "tr") {
    el.setAttribute("role", "presentation");
    el.style.cssText = "height:0px;padding:0;border:0;margin:0;overflow-anchor:none;display:none";
    const td = document.createElement("td");
    td.colSpan = 1000;
    td.style.cssText = "height:0px;padding:0;border:0;margin:0;line-height:0;font-size:0";
    el.appendChild(td);
  } else if (kind === "li") {
    el.setAttribute("role", "presentation");
    el.style.cssText = "height:0px;list-style:none;padding:0;margin:0;border:0;overflow:hidden;overflow-anchor:none";
  } else {
    el.style.cssText = "height:0px;padding:0;margin:0;border:0;overflow:hidden;overflow-anchor:none";
  }
  return el;
}

function setSpacer(el, kind, h) {
  const px = h + "px";
  if (el._h === px) return;
  el._h = px;
  el.style.height = px;
  if (kind === "tr") {
    el.style.display = h > 0 ? "" : "none";
    if (el.firstChild) el.firstChild.style.height = px;
  }
}

function findScroller(parent) {
  let cur = parent;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    const oy = getComputedStyle(cur).overflowY;
    if (oy === "auto" || oy === "scroll" || oy === "overlay") return cur;
    cur = cur.parentElement;
  }
  return window;
}

function nodes(row, f) {
  for (let n = row.first; n; ) {
    const next = n === row.last ? null : n.nextSibling;
    f(n);
    n = next;
  }
}

function removeRow(row) {
  dispose(row.scope);
  nodes(row, (n) => n.remove());
}

function rowHasFocus(row, active) {
  for (let n = row.first; n; ) {
    if (n === active || (n.nodeType === 1 && n.contains(active))) return true;
    n = n === row.last ? null : n.nextSibling;
  }
  return false;
}

// Server rendering: checks duplicate_key for the whole list, emits first SSR_ROWS and spacers.
export function eachWindowOut(out, items, key, body, marks, rowHeight, parentTag) {
  const h = checkHeight(rowHeight);
  const seen = new Set();
  for (let i = 0; i < items.length; i++) {
    const k = key(items[i]);
    if (seen.has(k)) trap("duplicate_key", String(k));
    seen.add(k);
  }
  const kind = spacerKind(parentTag);
  const count = Math.min(items.length, SSR_ROWS);
  out.push(spacerHtml(kind, 0));
  for (let i = 0; i < count; i++) {
    if (marks) out.push("<!--[-->");
    putOut(out, body(items[i]));
    if (marks) out.push("<!--]-->");
  }
  out.push(spacerHtml(kind, (items.length - count) * h));
}

// Browser rendering: mounts only rows near the visible viewport of the nearest scrolling ancestor.
export function eachWindow(el, start, list, key, body, live, rowHeight) {
  const at = place(el, start);
  const parent = at.parent;
  const parentTag = parent.localName ?? "";
  const kind = spacerKind(parentTag);
  const getHeight = typeof rowHeight === "function" ? rowHeight : () => rowHeight;

  let items = [];
  let keys = [];
  let h = 0;
  let rendered = [];
  let mounted = new Map();
  let startIdx = 0;
  let endIdx = 0;
  let pinnedIdx = -1;
  let topH = 0;
  let botH = 0;
  let topSpacer = null;
  let bottomSpacer = null;
  let scroller = null;
  let resizeObserver = null;
  let tableEl = null;
  let disposed = false;
  let attached = false;
  let prevParentAnchor = null;
  let prevScrollerAnchor = null;
  let anchoredScroller = null;

  const parentRole = parent.getAttribute?.("role") ?? "";
  const isTable = parentTag === "tbody" || parentTag === "table" || parentRole === "rowgroup" || parentRole === "table" || parentRole === "grid" || parentRole === "treegrid";
  const isList = parentTag === "ul" || parentTag === "ol" || parentTag === "menu" || parentRole === "list" || parentRole === "listbox" || parentRole === "menu" || parentRole === "tree";

  const create = (k, item, before, idx) => {
    const hydrating = nextNode() !== undefined;
    const row = { k, item: live ? signal(item) : item, first: null, last: null, scope: null, idx };
    row.scope = scope(() => {
      row.first = body(row.item)(parent, before);
      if (hydrating) {
        const after = nextNode();
        row.last = after ? after.previousSibling : parent.lastChild;
      } else {
        row.last = before ? before.previousSibling : parent.lastChild;
      }
    }, true);
    return row;
  };

  function updateAriaTable() {
    if (!isTable) return;
    if (!tableEl) tableEl = parent.closest?.("table,[role=table],[role=grid],[role=treegrid]") ?? null;
    if (!tableEl) return;
    const headerRows = tableEl.querySelectorAll ? tableEl.querySelectorAll("thead tr").length : 0;
    const count = String(items.length + headerRows);
    if (tableEl.getAttribute("aria-rowcount") !== count) tableEl.setAttribute("aria-rowcount", count);
    return headerRows;
  }

  function applyRowAria(row, idx, headerRows) {
    const first = row.first;
    if (!first || first.nodeType !== 1) return;
    if (isTable) {
      const val = String(idx + 1 + headerRows);
      if (first.getAttribute("aria-rowindex") !== val) first.setAttribute("aria-rowindex", val);
    } else if (isList) {
      const sz = String(items.length), pos = String(idx + 1);
      if (first.getAttribute("aria-setsize") !== sz) first.setAttribute("aria-setsize", sz);
      if (first.getAttribute("aria-posinset") !== pos) first.setAttribute("aria-posinset", pos);
    }
  }

  function getListTop() {
    if (kind !== "tr" || topH > 0) return topSpacer.getBoundingClientRect().top;
    for (let i = 0; i < rendered.length; i++) {
      const r = rendered[i];
      if (r.idx === startIdx && r.first && r.first.nodeType === 1) {
        return r.first.getBoundingClientRect().top - startIdx * h;
      }
    }
    if (botH > 0) return bottomSpacer.getBoundingClientRect().top;
    return parent.getBoundingClientRect().top;
  }

  function computeRange() {
    const n = items.length;
    if (!n) return [0, 0, 0, 0];
    if (!parent.isConnected) {
      const count = Math.min(n, SSR_ROWS);
      return [0, count, 0, count * h];
    }
    // Hidden container (display: none): wait for ResizeObserver when shown.
    if (parent.getClientRects && parent.getClientRects().length === 0) {
      return [0, 0, 0, 0];
    }
    let viewTop, viewBottom;
    if (!scroller || scroller === window) {
      viewTop = 0;
      viewBottom = window.innerHeight || 0;
    } else {
      const sr = scroller.getBoundingClientRect();
      if (sr.height <= 0) return [0, 0, 0, 0];
      viewTop = sr.top;
      viewBottom = sr.bottom;
    }
    const listTop = getListTop();
    const relTop = viewTop - listTop;
    const relBottom = viewBottom - listTop;
    const total = n * h;
    if (relBottom <= 0) return [0, 0, relTop, relBottom];
    if (relTop >= total) return [n, n, relTop, relBottom];
    const s = Math.max(0, Math.floor(relTop / h) - OVERSCAN);
    const e = Math.min(n, Math.ceil(relBottom / h) + OVERSCAN);
    return [s, e, relTop, relBottom];
  }

  function findPinnedIdx() {
    const active = typeof document !== "undefined" ? document.activeElement : null;
    if (!active || active === document.body || active === document.documentElement) return -1;
    if (!parent.contains || !parent.contains(active)) return -1;
    for (let i = 0; i < rendered.length; i++) {
      const r = rendered[i];
      if (rowHasFocus(r, active)) return keys.indexOf(r.k);
    }
    return -1;
  }

  function reconcile(s, e, pin, forceUpdate) {
    const n = items.length;
    const wantIndices = [];
    if (pin >= 0 && pin < s) wantIndices.push(pin);
    for (let i = s; i < e; i++) wantIndices.push(i);
    if (pin >= e && pin < n) wantIndices.push(pin);

    const wantKeys = new Set();
    for (let i = 0; i < wantIndices.length; i++) wantKeys.add(keys[wantIndices[i]]);

    for (let i = 0; i < rendered.length; i++) {
      const r = rendered[i];
      if (!wantKeys.has(r.k)) {
        removeRow(r);
        mounted.delete(r.k);
      }
    }

    const headerRows = updateAriaTable() ?? 0;
    const nextRendered = new Array(wantIndices.length);
    let before = bottomSpacer;
    for (let i = wantIndices.length - 1; i >= 0; i--) {
      const idx = wantIndices[i];
      const k = keys[idx];
      const item = items[idx];
      let row = mounted.get(k);
      if (!row) {
        row = create(k, item, before, idx);
        mounted.set(k, row);
      } else {
        if (forceUpdate) {
          if (live) {
            row.item.set(item);
          } else if (row.item !== item) {
            removeRow(row);
            row = create(k, item, before, idx);
            mounted.set(k, row);
          }
        }
        row.idx = idx;
        if (row.last.nextSibling !== before) {
          const to = before;
          nodes(row, (node) => parent.insertBefore(node, to));
        }
      }
      applyRowAria(row, idx, headerRows);
      nextRendered[i] = row;
      before = row.first;
    }

    const pinAbove = pin >= 0 && pin < s ? 1 : 0;
    const pinBelow = pin >= e && pin < n ? 1 : 0;
    topH = Math.max(0, (s - pinAbove) * h);
    botH = Math.max(0, (n - e - pinBelow) * h);
    setSpacer(topSpacer, kind, topH);
    setSpacer(bottomSpacer, kind, botH);

    rendered = nextRendered;
    startIdx = s;
    endIdx = e;
    pinnedIdx = pin;
  }

  function sync(forceUpdate) {
    if (disposed || !topSpacer) return;
    let [s, e, relTop] = computeRange();
    const pin = findPinnedIdx();

    // If list shrank while scrolled past its new end, shrink spacers first so the browser clamps scrollTop, then re-measure.
    if (forceUpdate && items.length > 0 && s === items.length && e === items.length && relTop >= items.length * h) {
      reconcile(0, 0, pin, forceUpdate);
      [s, e] = computeRange();
    }

    if (!forceUpdate && s === startIdx && e === endIdx && pin === pinnedIdx) return;
    reconcile(s, e, pin, forceUpdate);
  }

  const onScroll = () => sync(false);
  const onResize = () => sync(false);
  const onFocusOut = () => {
    if (pinnedIdx >= 0) queueMicrotask(() => { if (!disposed) sync(false); });
  };

  function detachScroller() {
    if (scroller) {
      scroller.removeEventListener("scroll", onScroll);
      if (scroller === window) window.removeEventListener("resize", onResize);
      scroller = null;
    }
    if (anchoredScroller) {
      anchoredScroller.style.overflowAnchor = prevScrollerAnchor ?? "";
      anchoredScroller = null;
      prevScrollerAnchor = null;
    }
  }

  function attachScroller() {
    if (disposed || !parent.isConnected) return;
    const next = findScroller(parent);
    if (next === scroller) return;
    detachScroller();
    scroller = next;
    scroller.addEventListener("scroll", onScroll, { passive: true });
    if (scroller === window) {
      window.addEventListener("resize", onResize, { passive: true });
    } else {
      prevScrollerAnchor = scroller.style.overflowAnchor;
      scroller.style.overflowAnchor = "none";
      anchoredScroller = scroller;
      if (resizeObserver) resizeObserver.observe(scroller);
    }
  }

  function setup() {
    if (disposed || attached) return;
    attached = true;
    prevParentAnchor = parent.style.overflowAnchor;
    parent.style.overflowAnchor = "none";
    parent.addEventListener("focusout", onFocusOut);
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => {
        if (disposed) return;
        attachScroller();
        sync(false);
      });
      const target = parentTag === "tbody" && parent.parentElement ? parent.parentElement : parent;
      resizeObserver.observe(target);
    }
    attachScroller();
    sync(false);
  }

  adopt(() => {
    disposed = true;
    detachScroller();
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    if (attached) {
      parent.removeEventListener("focusout", onFocusOut);
      parent.style.overflowAnchor = prevParentAnchor ?? "";
    }
    if (tableEl) {
      tableEl.removeAttribute("aria-rowcount");
      tableEl = null;
    }
    for (let i = 0; i < rendered.length; i++) dispose(rendered[i].scope);
    rendered = [];
    mounted.clear();
  });

  render(() => {
    const nextItems = list();
    const nextH = checkHeight(getHeight());
    untrack(() => {
      const n = nextItems.length;
      const nextKeys = new Array(n);
      const seen = new Set();
      for (let i = 0; i < n; i++) {
        const k = key(nextItems[i]);
        if (seen.has(k)) trap("duplicate_key", String(k));
        seen.add(k);
        nextKeys[i] = k;
      }
      items = nextItems;
      keys = nextKeys;
      h = nextH;

      if (!topSpacer) {
        if (nextNode() !== undefined) {
          // Hydrate server-rendered [topSpacer, first SSR_ROWS rows, bottomSpacer].
          const ts = nextNode();
          if (!ts || ts.nodeType !== 1 || ts.localName !== kind) throw new Error("expected spacer " + kind);
          topSpacer = ts;
          topSpacer._h = "0px";
          close(topSpacer, topSpacer, parent, at.before);

          const count = Math.min(n, SSR_ROWS);
          const headerRows = updateAriaTable() ?? 0;
          const init = new Array(count);
          for (let i = 0; i < count; i++) {
            const row = create(keys[i], items[i], null, i);
            mounted.set(keys[i], row);
            applyRowAria(row, i, headerRows);
            init[i] = row;
          }
          rendered = init;
          startIdx = 0;
          endIdx = count;
          topH = 0;
          botH = (n - count) * h;

          const bs = nextNode();
          if (!bs || bs.nodeType !== 1 || bs.localName !== kind) throw new Error("expected spacer " + kind);
          bottomSpacer = bs;
          bottomSpacer._h = botH + "px";
          close(bottomSpacer, bottomSpacer, parent, at.before);
          return;
        }
        topSpacer = makeSpacer(kind);
        bottomSpacer = makeSpacer(kind);
        parent.insertBefore(topSpacer, at.before);
        parent.insertBefore(bottomSpacer, at.before);
      }

      sync(true);
    });
  });

  // Runs after close() attaches the template to the document and after hydration completes.
  effect(setup);
}
