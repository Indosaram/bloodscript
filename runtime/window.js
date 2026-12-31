// Windowed <For row_height={...}>: keeps only rows near the visible viewport in the DOM.
import { trap } from "./core.js";
import { eachOut, putOut, staysStatic } from "./html.js";
import { adopt, attr, batch, close, dispose, effect, insert, nextNode, place, render, scope, signal, untrack } from "./ui.js";

// Number of rows rendered on the server before the trailing spacer.
export const SSR_ROWS = 40;
// Minimum overscan rows per side; actual overscan scales with viewport height (1x viewport).
const MIN_OVERSCAN = 6;

// Reference-counted overflow-anchor: none so overlapping lists restore the prior value in any disposal order.
const anchorRefs = new WeakMap();
// Tracks windowed lists per table so aria-rowcount/aria-rowindex are omitted when >1 list shares a table.
const tableLists = new WeakMap();

function disableAnchor(el) {
  let rec = anchorRefs.get(el);
  if (!rec) {
    rec = { count: 0, prev: el.style.overflowAnchor };
    anchorRefs.set(el, rec);
    el.style.overflowAnchor = "none";
  }
  rec.count++;
}

function restoreAnchor(el) {
  const rec = anchorRefs.get(el);
  if (!rec) return;
  if (--rec.count === 0) {
    el.style.overflowAnchor = rec.prev;
    anchorRefs.delete(el);
  }
}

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
    const ht = h > 0 ? ' height="' + h + '"' : "";
    return '<tr aria-hidden="true" role="presentation" data-bls-h="' + h + '"><td colspan="1000"' + ht + '></td></tr>';
  }
  if (kind === "li") {
    return '<li aria-hidden="true" role="presentation" data-bls-h="' + h + '"></li>';
  }
  return '<div aria-hidden="true" data-bls-h="' + h + '"></div>';
}

function initSpacerStyle(el, kind) {
  const s = el.style;
  s.height = "0px";
  s.padding = "0";
  s.border = "0";
  s.margin = "0";
  s.overflowAnchor = "none";
  if (kind === "tr") {
    s.display = "none";
    const td = el.firstChild;
    if (td && td.style) {
      const ts = td.style;
      ts.height = "0px";
      ts.padding = "0";
      ts.border = "0";
      ts.margin = "0";
      ts.lineHeight = "0";
      ts.fontSize = "0";
    }
  } else if (kind === "li") {
    s.listStyle = "none";
    s.overflow = "hidden";
  } else {
    s.overflow = "hidden";
  }
}

function makeSpacer(kind) {
  const el = document.createElement(kind);
  el.setAttribute("aria-hidden", "true");
  if (kind === "tr") {
    el.setAttribute("role", "presentation");
    const td = document.createElement("td");
    td.colSpan = 1000;
    el.appendChild(td);
  } else if (kind === "li") {
    el.setAttribute("role", "presentation");
  }
  initSpacerStyle(el, kind);
  return el;
}

function setSpacer(el, kind, h) {
  const px = h + "px";
  if (el._h === px) return;
  el._h = px;
  el.style.height = px;
  if (kind === "tr") {
    el.style.display = h > 0 ? "" : "none";
    if (el.firstChild) {
      el.firstChild.removeAttribute("height");
      el.firstChild.style.height = px;
    }
  }
}

function clippingAncestors(parent) {
  const out = [], root = document.documentElement;
  for (let cur = parent; cur && cur !== root; cur = cur.parentElement) {
    // The overflow of body belongs to the window unless html has its own.
    if (cur === document.body && getComputedStyle(root).overflowY === "visible") continue;
    if (getComputedStyle(cur).overflowY !== "visible") out.push(cur);
  }
  return out;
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
export function eachWindowOut(out, items, key, body, marks, rowHeight, parentTag, fb) {
  const h = checkHeight(rowHeight);
  if (!items.length && fb) {
    putOut(out, fb());
    return;
  }
  // No code runs on a static page outside its islands, so nothing could draw the other rows.
  if (staysStatic()) return eachOut(out, items, key, body, marks);
  const seen = new Set();
  for (let i = SSR_ROWS; i < items.length; i++) {
    const k = key(items[i]);
    if (seen.has(k)) trap("duplicate_key", String(k));
    seen.add(k);
  }
  const kind = spacerKind(parentTag);
  const count = Math.min(items.length, SSR_ROWS);
  out.push(spacerHtml(kind, 0));
  eachOut(out, items.slice(0, count), key, body, marks, seen);
  out.push(spacerHtml(kind, (items.length - count) * h));
}

// Browser rendering: mounts only rows near the intersection of all clipping ancestors and the window.
export function eachWindow(el, start, list, key, body, live, rowHeight, fb) {
  const at = place(el, start);
  const parent = at.parent;
  const parentTag = parent.localName;
  const kind = spacerKind(parentTag);
  const getHeight = typeof rowHeight === "function" ? rowHeight : () => rowHeight;

  let items = [];
  let keys = [];
  let h = 0;
  let rendered = [];
  const mounted = new Map();
  let startIdx = 0;
  let endIdx = 0;
  let pinnedIdx = -1;
  let topH = 0;
  let botH = 0;
  let topSpacer = null;
  let midSpacer = null;
  let bottomSpacer = null;
  let fbScope = null;
  let resizeObserver = null;
  let tableEl = null;
  let disposed = false;
  let attached = false;
  const anchored = new Set();

  const parentRole = parent.getAttribute("role") ?? "";
  const isTable = parentTag === "tbody" || parentTag === "table" || parentRole === "rowgroup" || parentRole === "table" || parentRole === "grid" || parentRole === "treegrid";
  const isList = parentTag === "ul" || parentTag === "ol" || parentTag === "menu" || parentRole === "list" || parentRole === "listbox" || parentRole === "menu" || parentRole === "tree";

  const clearRowAria = () => {
    for (let i = 0; i < rendered.length; i++) {
      const first = rendered[i].first;
      if (first && first.nodeType === 1) attr(first, "aria-rowindex", null);
    }
  };

  function registerTable() {
    if (!isTable || tableEl) return;
    tableEl = parent.closest("table,[role=table],[role=grid],[role=treegrid]");
    if (!tableEl) return;
    let set = tableLists.get(tableEl);
    if (!set) {
      set = new Set();
      tableLists.set(tableEl, set);
    }
    set.add(clearRowAria);
    if (set.size > 1) {
      attr(tableEl, "aria-rowcount", null);
      for (const fn of set) fn();
    }
  }

  function soleContent() {
    return !topSpacer.previousElementSibling && !bottomSpacer.nextElementSibling;
  }

  function canSetTableAria() {
    if (!isTable || !tableEl) return false;
    if ((tableLists.get(tableEl)?.size ?? 0) !== 1) return false;
    if (tableEl.localName === "table" && (tableEl.tFoot || tableEl.tBodies.length > 1)) return false;
    return soleContent();
  }

  function updateAriaTable() {
    if (!isTable) return -1;
    registerTable();
    if (!tableEl) return -1;
    if (!canSetTableAria()) {
      attr(tableEl, "aria-rowcount", null);
      return -1;
    }
    const headerRows = tableEl.querySelectorAll("thead tr").length;
    attr(tableEl, "aria-rowcount", String(items.length + headerRows));
    return headerRows;
  }

  function applyRowAria(row, idx, headerRows, listAria) {
    const first = row.first;
    if (!first || first.nodeType !== 1) return;
    if (isTable) {
      attr(first, "aria-rowindex", headerRows >= 0 ? String(idx + 1 + headerRows) : null);
    } else if (isList) {
      attr(first, "aria-setsize", listAria ? String(items.length) : null);
      attr(first, "aria-posinset", listAria ? String(idx + 1) : null);
    }
  }

  const create = (k, item, before, idx) => {
    const hydrating = nextNode() !== undefined;
    const row = { k, item: live ? signal(item) : item, first: null, last: null, scope: null, idx };
    const prev = !hydrating ? (before ? before.previousSibling : parent.lastChild) : null;
    try {
      scope((s) => {
        row.scope = s;
        row.first = body(row.item)(parent, before);
        if (hydrating) {
          const after = nextNode();
          row.last = after ? after.previousSibling : parent.lastChild;
        } else {
          row.last = before ? before.previousSibling : parent.lastChild;
        }
      }, true);
    } catch (e) {
      if (row.scope) dispose(row.scope);
      if (!hydrating) {
        for (let n = prev ? prev.nextSibling : parent.firstChild; n && n !== before; ) {
          const next = n.nextSibling;
          n.remove();
          n = next;
        }
      }
      throw e;
    }
    return row;
  };

  function syncAnchors(clips) {
    const next = new Set(clips);
    next.add(parent);
    for (const el of next) {
      if (!anchored.has(el)) {
        disableAnchor(el);
        anchored.add(el);
      }
    }
    for (const el of anchored) {
      if (!next.has(el)) {
        restoreAnchor(el);
        anchored.delete(el);
      }
    }
  }

  function getListTop() {
    if (kind !== "tr" || topH > 0) return topSpacer.getBoundingClientRect().top;
    // A row can start with a comment, for example when a component draws it.
    for (const r of rendered) {
      for (let n = r.first; n; n = n === r.last ? null : n.nextSibling) {
        if (n.nodeType === 1) return n.getBoundingClientRect().top - r.idx * h;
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
    if (parent.getClientRects().length === 0) return [0, 0, 0, 0];

    const clips = clippingAncestors(parent);
    if (attached) syncAnchors(clips);

    let viewTop = 0;
    let viewBottom = window.innerHeight;
    for (let i = 0; i < clips.length; i++) {
      const r = clips[i].getBoundingClientRect();
      if (r.top > viewTop) viewTop = r.top;
      if (r.bottom < viewBottom) viewBottom = r.bottom;
    }
    if (viewBottom <= viewTop) return [0, 0, 0, 0];

    const listTop = getListTop();
    const relTop = viewTop - listTop;
    const relBottom = viewBottom - listTop;
    const total = n * h;
    if (relBottom <= 0) return [0, 0, relTop, relBottom];
    if (relTop >= total) return [n, n, relTop, relBottom];
    const overscan = Math.max(MIN_OVERSCAN, Math.ceil((viewBottom - viewTop) / h));
    const s = Math.max(0, Math.floor(relTop / h) - overscan);
    const e = Math.min(n, Math.ceil(relBottom / h) + overscan);
    return [s, e, relTop, relBottom];
  }

  function findPinnedIdx() {
    const active = document.activeElement;
    if (!active || active === document.body || active === document.documentElement) return -1;
    if (!parent.contains(active)) return -1;
    for (let i = 0; i < rendered.length; i++) {
      const r = rendered[i];
      if (rowHasFocus(r, active)) return keys.indexOf(r.k);
    }
    return -1;
  }

  function reconcile(s, e, pin, forceUpdate) {
    const n = items.length;
    // A row that is not live is made again for a new item, also when it has the focus.
    if (forceUpdate && !live && pin >= 0 && mounted.get(keys[pin]).item !== items[pin]) pin = -1;
    const pinAbove = pin >= 0 && pin < s;
    const pinBelow = pin >= e && pin < n;
    const pinInside = pin >= s && pin < e;

    const wantKeys = new Set();
    if (pinAbove || pinBelow) wantKeys.add(keys[pin]);
    for (let i = s; i < e; i++) wantKeys.add(keys[i]);

    for (let i = 0; i < rendered.length; i++) {
      const r = rendered[i];
      if (!wantKeys.has(r.k)) {
        removeRow(r);
        mounted.delete(r.k);
      }
    }

    const headerRows = updateAriaTable();
    const listAria = isList && soleContent();
    const pinRow = pin >= 0 ? mounted.get(keys[pin]) : null;

    const updatePinned = (row, idx) => {
      if (forceUpdate && live) row.item.set(items[idx]);
      row.idx = idx;
      applyRowAria(row, idx, headerRows, listAria);
    };

    const placeRange = (fromIdx, toIdx, beforeNode, outArr, outOffset) => {
      let before = beforeNode;
      for (let idx = toIdx - 1; idx >= fromIdx; idx--) {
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
        applyRowAria(row, idx, headerRows, listAria);
        outArr[outOffset + (idx - fromIdx)] = row;
        before = row.first;
      }
    };

    const totalOut = (e - s) + (pinRow && (pinAbove || pinBelow) ? 1 : 0);
    const nextRendered = new Array(totalOut);

    if (pinRow && pinAbove) {
      updatePinned(pinRow, pin);
      if (!midSpacer) midSpacer = makeSpacer(kind);
      if (pinRow.last.nextSibling !== midSpacer) parent.insertBefore(midSpacer, pinRow.last.nextSibling);
      nextRendered[0] = pinRow;
      placeRange(s, e, bottomSpacer, nextRendered, 1);
      topH = pin * h;
      setSpacer(topSpacer, kind, topH);
      setSpacer(midSpacer, kind, (s - pin - 1) * h);
      botH = (n - e) * h;
      setSpacer(bottomSpacer, kind, botH);
    } else if (pinRow && pinBelow) {
      updatePinned(pinRow, pin);
      if (!midSpacer) midSpacer = makeSpacer(kind);
      if (midSpacer.nextSibling !== pinRow.first) parent.insertBefore(midSpacer, pinRow.first);
      placeRange(s, e, midSpacer, nextRendered, 0);
      nextRendered[e - s] = pinRow;
      topH = s * h;
      setSpacer(topSpacer, kind, topH);
      setSpacer(midSpacer, kind, (pin - e) * h);
      botH = (n - pin - 1) * h;
      setSpacer(bottomSpacer, kind, botH);
    } else {
      if (midSpacer && midSpacer.parentNode) midSpacer.remove();
      if (pinRow && pinInside) {
        updatePinned(pinRow, pin);
        placeRange(pin + 1, e, bottomSpacer, nextRendered, pin + 1 - s);
        nextRendered[pin - s] = pinRow;
        placeRange(s, pin, pinRow.first, nextRendered, 0);
      } else {
        placeRange(s, e, bottomSpacer, nextRendered, 0);
      }
      topH = s * h;
      botH = (n - e) * h;
      setSpacer(topSpacer, kind, topH);
      setSpacer(bottomSpacer, kind, botH);
    }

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
      batch(() => reconcile(0, 0, pin, forceUpdate));
      [s, e] = computeRange();
    }

    if (!forceUpdate && s === startIdx && e === endIdx && pin === pinnedIdx) return;
    batch(() => reconcile(s, e, pin, forceUpdate));
  }

  const onScroll = (e) => {
    const t = e.target;
    if (t !== document && !t.contains?.(parent)) return;
    sync(false);
  };
  const onResize = () => sync(false);
  const onFocusOut = () => {
    if (pinnedIdx >= 0) queueMicrotask(() => { if (!disposed) sync(false); });
  };

  function setup() {
    if (disposed || attached) return;
    attached = true;
    parent.addEventListener("focusout", onFocusOut);
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    window.addEventListener("resize", onResize, { passive: true });
    let resizeQueued = false;
    resizeObserver = new ResizeObserver(() => {
      if (disposed || resizeQueued) return;
      resizeQueued = true;
      requestAnimationFrame(() => {
        resizeQueued = false;
        if (!disposed) sync(false);
      });
    });
    const firstTarget = parentTag === "tbody" && parent.parentElement ? parent.parentElement : parent;
    for (let cur = firstTarget; cur && cur !== document.body && cur !== document.documentElement; cur = cur.parentElement) {
      resizeObserver.observe(cur);
    }
    sync(false);
  }

  adopt(() => {
    disposed = true;
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    if (attached) {
      parent.removeEventListener("focusout", onFocusOut);
      document.removeEventListener("scroll", onScroll, { capture: true });
      window.removeEventListener("resize", onResize);
    }
    for (const el of anchored) restoreAnchor(el);
    anchored.clear();
    if (tableEl) {
      const set = tableLists.get(tableEl);
      if (set) {
        set.delete(clearRowAria);
        if (set.size === 0) {
          tableLists.delete(tableEl);
          attr(tableEl, "aria-rowcount", null);
        }
      }
      tableEl = null;
    }
    for (const row of mounted.values()) dispose(row.scope);
    rendered = [];
    mounted.clear();
    if (fbScope) {
      dispose(fbScope);
      fbScope = null;
    }
  });

  render(() => {
    const nextItems = list();
    const nextH = checkHeight(getHeight());
    untrack(() => {
      const n = nextItems.length;
      if (!n && fb) {
        items = nextItems;
        keys = [];
        h = nextH;
        if (topSpacer) {
          for (const row of mounted.values()) removeRow(row);
          rendered = [];
          mounted.clear();
          topSpacer.remove();
          if (midSpacer) midSpacer.remove();
          bottomSpacer.remove();
          topSpacer = midSpacer = bottomSpacer = null;
          startIdx = endIdx = topH = botH = 0;
          pinnedIdx = -1;
          at.empty();
        }
        if (!fbScope) fbScope = scope(() => insert(el, start, fb), true);
        return;
      }
      const nextKeys = new Array(n);
      const seen = new Set();
      for (let i = 0; i < n; i++) {
        const k = key(nextItems[i]);
        if (seen.has(k)) trap("duplicate_key", String(k));
        seen.add(k);
        nextKeys[i] = k;
      }
      if (fbScope) {
        dispose(fbScope);
        fbScope = null;
        at.empty();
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
          initSpacerStyle(topSpacer, kind);
          setSpacer(topSpacer, kind, 0);
          close(topSpacer, topSpacer, parent, at.before);

          const count = Math.min(n, SSR_ROWS);
          const init = new Array(count);
          for (let i = 0; i < count; i++) {
            const row = create(keys[i], items[i], null, i);
            mounted.set(keys[i], row);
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
          initSpacerStyle(bottomSpacer, kind);
          setSpacer(bottomSpacer, kind, botH);
          close(bottomSpacer, bottomSpacer, parent, at.before);

          const headerRows = updateAriaTable();
          const listAria = isList && soleContent();
          for (let i = 0; i < count; i++) applyRowAria(init[i], i, headerRows, listAria);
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
