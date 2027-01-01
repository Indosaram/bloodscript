// Hot refresh runtime for `bls dev`: stable view wrappers, signal preservation, and in-place DOM patching.
import {
  adopt,
  batch,
  close as uiClose,
  dispose,
  each as uiEach,
  insert as uiInsert,
  mount as uiMount,
  nextNode,
  open as uiOpen,
  place as uiPlace,
  put,
  scope,
  show as uiShow,
  signal as uiSignal,
  textAt as uiTextAt,
  untrack,
} from "./ui.js";

const views = new Map();
const changed = new Set();
const orphans = new Set();
let current = null;
let keyStack = [];
let reloadingDepth = 0;
let targetedAncestors = null;
let pendingMountHook = null;
let composingEl = null;
let deferredApply = false;
const imeDocs = new WeakSet();
let onError = (err, id) => { console.error("hot refresh failed for " + id + ":", err); };

export function setErrorHandler(fn) { onError = fn; }

const encodeKey = (k) => (typeof k)[0] + ":" + String(k);
const isEl = (n) => n && n.nodeType === 1;
const tagOf = (el) => (el.tagName || el.localName || "").toUpperCase();
const UNSAFE_PATCH_TAGS = new Set(["script", "style", "iframe", "object", "embed", "canvas", "textarea"]);
const lastChildOf = (p) => p.lastChild ?? (p.childNodes?.length ? p.childNodes[p.childNodes.length - 1] : null);
const prevSiblingOf = (n) => {
  if ("previousSibling" in n) return n.previousSibling;
  const a = n.parentNode?.childNodes;
  const i = a ? a.indexOf(n) : -1;
  return i > 0 ? a[i - 1] : null;
};

// The matching `<!--]-->` comment for a `<!--[-->` start marker, skipping nested slots.
export function end(start) {
  let node = start.nextSibling;
  for (let depth = 0; node && (depth || node.data !== "]" || node.nodeType !== 8); node = node.nextSibling) {
    if (node.nodeType === 8) depth += (node.data === "[") - (node.data === "]");
  }
  return node;
}

function installImeListeners() {
  if (typeof document === "undefined" || typeof document.addEventListener !== "function") return;
  if (imeDocs.has(document)) return;
  imeDocs.add(document);
  document.addEventListener("compositionstart", (e) => {
    composingEl = e.target ?? document.activeElement ?? null;
  }, true);
  const finishComposition = () => {
    composingEl = null;
    if (deferredApply) {
      deferredApply = false;
      apply();
    }
  };
  document.addEventListener("compositionend", finishComposition, true);
}

function isNodeInRange(node, start, end) {
  if (!node) return false;
  for (let n = start.nextSibling; n && n !== end; n = n.nextSibling) {
    if (n === node || (isEl(n) && typeof n.contains === "function" && n.contains(node))) return true;
  }
  return false;
}

// Walk backwards through siblings and ancestors to find the enclosing hot view when mounted dynamically later.
function findParentInst(parent, before) {
  let cur = before ? prevSiblingOf(before) : lastChildOf(parent);
  let p = parent;
  let skip = 0;
  while (p) {
    while (cur) {
      if (cur.$hotEnd) skip++;
      else if (cur.$hotStart) {
        if (skip > 0) skip--;
        else return cur.$hotStart;
      }
      cur = prevSiblingOf(cur);
    }
    cur = prevSiblingOf(p);
    p = p.parentNode;
  }
  return null;
}

// Adopt any live views that were mounted into a detached fragment (e.g. <Suspense>) and later inserted into the DOM.
function adoptOrphans() {
  if (!orphans.size) return;
  for (const inst of [...orphans]) {
    if (!inst.alive) {
      orphans.delete(inst);
      continue;
    }
    const p = inst.start?.parentNode;
    if (!p) continue;
    const parentInst = findParentInst(p, inst.start);
    if (parentInst && parentInst !== inst) {
      inst.parent = parentInst;
      parentInst.children.add(inst);
      orphans.delete(inst);
    }
  }
}

function unmount(inst) {
  if (!inst.alive) return;
  inst.alive = false;
  orphans.delete(inst);
  views.get(inst.id)?.instances.delete(inst);
  if (inst.parent) {
    inst.parent.children.delete(inst);
    inst.parent = null;
  }
  if (inst.scope) {
    const s = inst.scope;
    inst.scope = null;
    dispose(s);
  }
  if (inst.propScope) {
    const ps = inst.propScope;
    inst.propScope = null;
    dispose(ps);
  }
  inst.children.clear();
  inst.signals.clear();
  if (inst.start) inst.start.$hotStart = null;
  if (inst.end) inst.end.$hotEnd = null;
  inst.ctx = null;
  inst.props = null;
  inst.propKey = null;
}

function snapshotOwnSignals(inst) {
  const signals = new Map();
  for (const [name, rec] of inst.signals) {
    signals.set(name, { type: rec.type, value: untrack(() => rec.signal.get()) });
  }
  return signals;
}

function snapshotTree(inst) {
  const signals = snapshotOwnSignals(inst);
  const children = [];
  for (const ch of inst.children) children.push(snapshotTree(ch));
  return {
    id: inst.id,
    keyPath: inst.keyPath,
    signals,
    children,
  };
}

function buildRestoreMap(children) {
  const map = new Map();
  for (const snap of children) {
    const k = snap.id + "\x1e" + snap.keyPath;
    let list = map.get(k);
    if (!list) map.set(k, (list = []));
    list.push(snap);
  }
  return map;
}

function clearRestore(inst) {
  if (!inst.restore && !inst.restoreMap && !inst.getRestoreMap && !inst.slotRestore && !inst.patch && !inst.reusedRecords) {
    return;
  }
  inst.restore = null;
  inst.restoreMap = null;
  inst.getRestoreMap = null;
  inst.slotRestore = null;
  inst.patch = null;
  inst.reusedRecords = null;
  for (const ch of inst.children) clearRestore(ch);
}

function captureWinScroll() {
  return typeof window !== "undefined" && typeof window.scrollX === "number"
    ? { x: window.scrollX, y: window.scrollY }
    : null;
}

function restoreWinScroll(winScroll) {
  // A page at the top stays there, and reading its position now would force a layout.
  if (winScroll && (winScroll.x || winScroll.y) && typeof window !== "undefined" && typeof window.scrollTo === "function") {
    if (window.scrollX !== winScroll.x || window.scrollY !== winScroll.y) {
      window.scrollTo(winScroll.x, winScroll.y);
    }
  }
}

function captureDom(first, endNode, includeWinScroll = true) {
  const active = typeof document !== "undefined" ? document.activeElement : null;
  const winScroll = includeWinScroll ? captureWinScroll() : null;
  const inputs = new Map();
  const scrolls = new Map();
  const details = new Map();
  const anims = new Map();
  const media = new Map();
  const idCounts = new Map();
  const elToKey = new Map();
  let focus = null;

  // Query active document animations once (O(active animations)) instead of per-element (O(DOM nodes)).
  let activeAnimsByEl = null;
  if (typeof document !== "undefined" && typeof document.getAnimations === "function") {
    try {
      const all = document.getAnimations();
      if (all && all.length) {
        for (const a of all) {
          const target = a.effect?.target;
          if (target && a.animationName && typeof a.currentTime === "number") {
            if (!activeAnimsByEl) activeAnimsByEl = new Map();
            let list = activeAnimsByEl.get(target);
            if (!list) activeAnimsByEl.set(target, (list = []));
            list.push({
              name: a.animationName,
              time: a.currentTime,
              rate: a.playbackRate,
              paused: a.playState === "paused",
            });
          }
        }
      }
    } catch {}
  }

  let hasSelection = false;
  let selObj = null;
  if (typeof window !== "undefined" && typeof window.getSelection === "function") {
    try {
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0 && (!sel.isCollapsed || (active && active.isContentEditable))) {
        hasSelection = true;
        selObj = sel;
      }
    } catch {}
  }

  const getId = (node) => (typeof node.id === "string") ? node.id : (node.getAttribute?.("id") || "");
  const fastTag = (node) => node.tagName || (node.localName ? node.localName.toUpperCase() : "");

  const walk = (node, prefix, idx) => {
    const tag = fastTag(node);
    const id = getId(node);
    let path = null;
    let key = null;
    const ensureKey = () => {
      if (key !== null) return key;
      path = prefix ? prefix + "/" + idx + ":" + tag : idx + ":" + tag;
      key = path;
      if (id) {
        const c = idCounts.get(id) ?? 0;
        if (c === 1) key = "#" + id;
      }
      return key;
    };
    if (id) {
      const c = (idCounts.get(id) ?? 0) + 1;
      idCounts.set(id, c);
    }
    if (hasSelection) elToKey.set(node, ensureKey());

    if (node === active) {
      const k = ensureKey();
      focus = { key: k, path, sel: null };
      if (tag === "INPUT" || tag === "TEXTAREA") {
        try {
          if (typeof node.selectionStart === "number") {
            focus.sel = {
              start: node.selectionStart,
              end: node.selectionEnd,
              dir: node.selectionDirection,
            };
          }
        } catch {}
      }
    }

    if (tag === "INPUT") {
      const type = (node.type || "").toLowerCase();
      if (type === "checkbox" || type === "radio") {
        if (node.checked !== (node.defaultChecked ?? false)) {
          inputs.set(ensureKey(), { kind: "check", checked: node.checked });
        }
      } else if (typeof node.value === "string" && node.value !== (node.defaultValue ?? "")) {
        inputs.set(ensureKey(), { kind: "value", value: node.value });
      }
    } else if (tag === "TEXTAREA") {
      if (typeof node.value === "string" && node.value !== (node.defaultValue ?? "")) {
        inputs.set(ensureKey(), { kind: "value", value: node.value });
      }
    } else if (tag === "SELECT") {
      if (typeof node.value === "string" && node.value !== "") {
        inputs.set(ensureKey(), { kind: "select", value: node.value, selectedIndex: node.selectedIndex });
      }
    } else if (tag === "DETAILS") {
      if (typeof node.open === "boolean") {
        details.set(ensureKey(), node.open);
      }
    } else if (tag === "VIDEO" || tag === "AUDIO") {
      if (typeof node.currentTime === "number") {
        media.set(ensureKey(), {
          time: node.currentTime,
          paused: Boolean(node.paused),
          muted: Boolean(node.muted),
          volume: typeof node.volume === "number" ? node.volume : 1,
          rate: typeof node.playbackRate === "number" ? node.playbackRate : 1,
        });
      }
    }

    if (node.scrollTop || node.scrollLeft) {
      scrolls.set(ensureKey(), { top: node.scrollTop || 0, left: node.scrollLeft || 0 });
    }

    if (activeAnimsByEl) {
      const saved = activeAnimsByEl.get(node);
      if (saved) anims.set(ensureKey(), saved);
    }

    let c = node.firstChild;
    if (c) {
      let ci = 0;
      const myPrefix = path !== null ? path : (prefix ? prefix + "/" + idx + ":" + tag : idx + ":" + tag);
      for (; c; c = c.nextSibling) {
        if (isEl(c)) walk(c, myPrefix, ci++);
      }
    }
  };

  let ri = 0;
  for (let n = first; n && n !== endNode; n = n.nextSibling) {
    if (isEl(n)) walk(n, "", ri++);
  }

  let domSel = null;
  if (hasSelection && selObj) {
    try {
      const locOf = (node, offset) => {
        if (!node) return null;
        if (node.nodeType === 3) {
          const p = node.parentNode;
          const k = p && elToKey.get(p);
          if (!k) return null;
          let ci = 0;
          for (let c = p.firstChild; c; c = c.nextSibling, ci++) {
            if (c === node) return { key: k, childIdx: ci, offset };
          }
          return null;
        }
        if (isEl(node)) {
          const k = elToKey.get(node);
          return k ? { key: k, childIdx: -1, offset } : null;
        }
        return null;
      };
      const anchor = locOf(selObj.anchorNode, selObj.anchorOffset);
      const focusLoc = locOf(selObj.focusNode, selObj.focusOffset);
      if (anchor && focusLoc) domSel = { anchor, focus: focusLoc };
    } catch {}
  }

  return { inputs, scrolls, details, anims, media, focus, domSel, winScroll };
}

function restoreDom(first, endNode, snap) {
  if (!snap) return;
  const { inputs, scrolls, details, anims, media, focus, domSel, winScroll } = snap;
  const hasDomWork = inputs.size || scrolls.size || details.size || anims.size || media.size || focus || domSel;

  if (hasDomWork) {
    const idCounts = new Map();
    const getId = (node) => (typeof node.id === "string" && node.id) ? node.id : (node.getAttribute?.("id") || "");
    let focusTarget = null;
    const keyToEl = domSel ? new Map() : null;

    const walk = (node, prefix, idx) => {
      const tag = tagOf(node);
      const path = prefix ? prefix + "/" + idx + ":" + tag : idx + ":" + tag;
      const id = getId(node);
      let key = path;
      if (id) {
        const c = (idCounts.get(id) ?? 0) + 1;
        idCounts.set(id, c);
        if (c === 1) key = "#" + id;
      }
      if (keyToEl) keyToEl.set(key, node);

      const inp = inputs.get(key) ?? (key !== path ? inputs.get(path) : undefined);
      if (inp) {
        if (inp.kind === "check") {
          const type = (node.type || "").toLowerCase();
          if ((type === "checkbox" || type === "radio") && node.checked === (node.defaultChecked ?? false)) {
            node.checked = inp.checked;
          }
        } else if (inp.kind === "value") {
          const type = (node.type || "").toLowerCase();
          if ((tag !== "INPUT" || (type !== "checkbox" && type !== "radio")) && node.value === (node.defaultValue ?? "")) {
            node.value = inp.value;
          }
        } else if (inp.kind === "select") {
          if (node.selectedIndex <= 0) {
            node.value = inp.value;
            if (typeof inp.selectedIndex === "number" && node.selectedIndex !== inp.selectedIndex) {
              node.selectedIndex = inp.selectedIndex;
            }
          }
        }
      }

      if (tag === "DETAILS") {
        const openVal = details.has(key) ? details.get(key) : (key !== path && details.has(path) ? details.get(path) : undefined);
        if (openVal !== undefined) node.open = openVal;
      }

      if (tag === "VIDEO" || tag === "AUDIO") {
        const med = media.get(key) ?? (key !== path ? media.get(path) : undefined);
        if (med) {
          try {
            node.muted = med.muted;
            node.volume = med.volume;
            node.playbackRate = med.rate;
            let applied = false;
            const applyTime = () => {
              if (applied) return;
              if (med.time > 0 && node.seekable && node.seekable.length === 0 && node.readyState < 3) return;
              applied = true;
              try {
                if (med.time > 0) node.currentTime = med.time;
                node.playbackRate = med.rate;
                if (!med.paused) node.play?.()?.catch?.(() => {});
              } catch {}
            };
            if (node.readyState >= 1) applyTime();
            if (!applied) {
              node.addEventListener?.("loadedmetadata", applyTime, { once: true });
              node.addEventListener?.("canplay", applyTime, { once: true });
            }
          } catch {}
        }
      }

      const scr = scrolls.get(key) ?? (key !== path ? scrolls.get(path) : undefined);
      if (scr) {
        node.scrollTop = scr.top;
        node.scrollLeft = scr.left;
      }

      if (anims.size) {
        const savedAnims = anims.get(key) ?? (key !== path ? anims.get(path) : undefined);
        if (savedAnims && typeof node.getAnimations === "function") {
          try {
            const list = node.getAnimations();
            for (const s of savedAnims) {
              const match = list.find((a) => a.animationName === s.name);
              if (match) {
                match.currentTime = s.time;
                if (typeof s.rate === "number") match.playbackRate = s.rate;
                if (s.paused) match.pause();
              }
            }
          } catch {}
        }
      }

      if (focus && (focus.key === key || focus.path === path)) focusTarget = node;

      let ci = 0;
      for (let c = node.firstChild; c; c = c.nextSibling) {
        if (isEl(c)) walk(c, path, ci++);
      }
    };

    let ri = 0;
    for (let n = first; n && n !== endNode; n = n.nextSibling) {
      if (isEl(n)) walk(n, "", ri++);
    }

    if (focusTarget) {
      try { focusTarget.focus?.({ preventScroll: true }); } catch { try { focusTarget.focus?.(); } catch {} }
      if (focus.sel) {
        try {
          if (typeof focusTarget.setSelectionRange === "function") {
            focusTarget.setSelectionRange(focus.sel.start, focus.sel.end, focus.sel.dir);
          } else {
            focusTarget.selectionStart = focus.sel.start;
            focusTarget.selectionEnd = focus.sel.end;
          }
        } catch {}
      }
    }

    if (domSel && keyToEl && typeof window !== "undefined" && typeof window.getSelection === "function") {
      try {
        const resolveLoc = (loc) => {
          const el = keyToEl.get(loc.key);
          if (!el) return null;
          if (loc.childIdx >= 0) {
            const node = el.childNodes[loc.childIdx];
            if (!node || node.nodeType !== 3) return null;
            return { node, offset: Math.min(loc.offset, node.data.length) };
          }
          return { node: el, offset: Math.min(loc.offset, el.childNodes.length) };
        };
        const a = resolveLoc(domSel.anchor);
        const f = resolveLoc(domSel.focus);
        if (a && f) {
          const sel = window.getSelection();
          if (typeof sel.setBaseAndExtent === "function") {
            sel.setBaseAndExtent(a.node, a.offset, f.node, f.offset);
          } else if (typeof document.createRange === "function") {
            const r = document.createRange();
            r.setStart(a.node, a.offset);
            r.setEnd(f.node, f.offset);
            sel.removeAllRanges();
            sel.addRange(r);
          }
        }
      } catch {}
    }
  }

  restoreWinScroll(winScroll);
}

function parseTemplate(t) {
  if (t.node) return t.node;
  if (typeof document === "undefined" || typeof document.createElement !== "function") return null;
  const el = document.createElement("template");
  const { content } = el;
  el.innerHTML = (t.outer ? "<" + t.outer + ">" : "") + t.html;
  if (t.outer) content.firstChild.replaceWith(...content.firstChild.childNodes);
  return (t.node = t.single ? content.firstChild : content);
}

function canPatchTree(liveEl, tplEl, scrolls) {
  if (!isEl(liveEl) || !isEl(tplEl)) return false;
  const tag = (liveEl.localName || "").toLowerCase();
  if (tag !== (tplEl.localName || "").toLowerCase()) return false;
  if (liveEl.namespaceURI !== tplEl.namespaceURI) return false;
  if (UNSAFE_PATCH_TAGS.has(tag)) return false;
  if (tag === "input") {
    const lt = (liveEl.getAttribute?.("type") || "text").toLowerCase();
    const tt = (tplEl.getAttribute?.("type") || "text").toLowerCase();
    if (lt !== tt) return false;
  }
  if (scrolls && (liveEl.scrollTop || liveEl.scrollLeft)) {
    scrolls.push({ el: liveEl, top: liveEl.scrollTop || 0, left: liveEl.scrollLeft || 0 });
  }
  let tc = tplEl.firstChild;
  if (!tc) return true;
  let lc = liveEl.firstChild;
  while (tc) {
    if (tc.nodeType === 8 && tc.data === "[" && tc.nextSibling && tc.nextSibling.nodeType === 8 && tc.nextSibling.data === "]") {
      if (!lc || lc.nodeType !== 8 || lc.data !== "[") return false;
      const lcEnd = end(lc);
      if (!lcEnd) return false;
      tc = tc.nextSibling.nextSibling;
      lc = lcEnd.nextSibling;
    } else if (tc.nodeType === 1) {
      if (!lc || lc.nodeType !== 1 || !canPatchTree(lc, tc, scrolls)) return false;
      tc = tc.nextSibling;
      lc = lc.nextSibling;
    } else if (tc.nodeType === 3) {
      if (!lc || lc.nodeType !== 3) return false;
      tc = tc.nextSibling;
      lc = lc.nextSibling;
    } else {
      return false;
    }
  }
  return lc === null;
}

function stashSlot(parent, start, before, undo, slot, skipAutoRestore = false) {
  const first = start ? start.nextSibling : parent.firstChild;
  if (!first || first === before) return null;
  const domSnap = captureDom(first, before, false);
  const frag = document.createDocumentFragment();
  let cur = first;
  while (cur && cur !== before) {
    const next = cur.nextSibling;
    frag.appendChild(cur);
    cur = next;
  }
  undo.stashed.push({
    parent,
    start,
    before,
    frag,
    slot,
    hadHotMount: Boolean(slot && slot.$hotMount),
    domSnap,
    skipAutoRestore,
  });
  return domSnap;
}

function patchTree(liveEl, tplEl, undo, preserved) {
  const hadClick = Object.prototype.hasOwnProperty.call(liveEl, "$click");
  undo.clicks.push({ el: liveEl, had: hadClick, fn: hadClick ? liveEl.$click : undefined });

  const liveAttrs = liveEl.attributes;
  const tplAttrs = tplEl.attributes;
  if (liveAttrs && tplAttrs) {
    const origAttrs = [];
    for (let i = 0; i < liveAttrs.length; i++) {
      origAttrs.push([liveAttrs[i].name, liveAttrs[i].value]);
    }
    undo.attrs.push({ el: liveEl, orig: origAttrs });

    const isDetails = (liveEl.localName || "").toLowerCase() === "details";
    for (let i = origAttrs.length - 1; i >= 0; i--) {
      const name = origAttrs[i][0];
      if (!tplEl.hasAttribute(name)) {
        if (isDetails && name === "open") continue;
        liveEl.removeAttribute(name);
      }
    }
    for (let i = 0; i < tplAttrs.length; i++) {
      const a = tplAttrs[i];
      if (liveEl.getAttribute(a.name) !== a.value) {
        liveEl.setAttribute(a.name, a.value);
      }
    }
  }

  let tc = tplEl.firstChild;
  if (!tc) {
    if (liveEl.$hotMount) {
      // The new template looks the same whether the element holds one view or nothing: see dropRemoved.
      const inst = liveEl.firstChild?.$hotStart;
      if (inst) { preserved.add(inst); undo.sole.push({ el: liveEl, inst }); }
    } else if (liveEl.firstChild) {
      stashSlot(liveEl, null, null, undo, liveEl);
    }
    return;
  }

  let lc = liveEl.firstChild;
  while (tc) {
    if (tc.nodeType === 8 && tc.data === "[" && tc.nextSibling && tc.nextSibling.nodeType === 8 && tc.nextSibling.data === "]") {
      const lcEnd = end(lc);
      if (lc.$hotMount) {
        if (lc.nextSibling?.$hotStart) preserved.add(lc.nextSibling.$hotStart);
      } else if (lc.nextSibling !== lcEnd) {
        stashSlot(liveEl, lc, lcEnd, undo, lc);
      }
      tc = tc.nextSibling.nextSibling;
      lc = lcEnd.nextSibling;
    } else if (tc.nodeType === 1) {
      patchTree(lc, tc, undo, preserved);
      tc = tc.nextSibling;
      lc = lc.nextSibling;
    } else if (tc.nodeType === 3) {
      undo.texts.push({ node: lc, oldData: lc.data });
      if (lc.data !== tc.data) lc.data = tc.data;
      tc = tc.nextSibling;
      lc = lc.nextSibling;
    }
  }
}

// Take out the only view of an element when the new code put nothing in its place.
function dropRemoved(undo) {
  for (const { el, inst } of undo.sole) {
    if (inst._wasReused || el.firstChild?.$hotStart !== inst) continue;
    stashSlot(el, null, null, undo, el, true);
    el.$hotMount = false;
  }
}

function rollbackPatch(undo) {
  for (let i = undo.stashed.length - 1; i >= 0; i--) {
    const s = undo.stashed[i];
    if (s.slot) s.slot.$hotMount = s.hadHotMount;
    let cur = s.start ? s.start.nextSibling : s.parent.firstChild;
    while (cur && cur !== s.before) {
      const next = cur.nextSibling;
      cur.remove();
      cur = next;
    }
    s.parent.insertBefore(s.frag, s.before);
    if (s.domSnap) {
      const first = s.start ? s.start.nextSibling : s.parent.firstChild;
      restoreDom(first, s.before, s.domSnap);
    }
  }
  for (let i = undo.texts.length - 1; i >= 0; i--) {
    const t = undo.texts[i];
    t.node.data = t.oldData;
  }
  for (let i = undo.attrs.length - 1; i >= 0; i--) {
    const rec = undo.attrs[i];
    const el = rec.el;
    const origMap = new Map(rec.orig);
    if (el.attributes) {
      for (let j = el.attributes.length - 1; j >= 0; j--) {
        const name = el.attributes[j].name;
        if (!origMap.has(name)) el.removeAttribute(name);
      }
    }
    for (const [name, val] of rec.orig) {
      if (el.getAttribute(name) !== val) el.setAttribute(name, val);
    }
  }
  for (let i = undo.clicks.length - 1; i >= 0; i--) {
    const c = undo.clicks[i];
    if (c.had) c.el.$click = c.fn;
    else delete c.el.$click;
  }
  for (let i = undo.mountFlags.length - 1; i >= 0; i--) {
    const m = undo.mountFlags[i];
    m.slot.$hotMount = m.val;
  }
}

export function open(t) {
  const patch = current?.patch;
  if (patch && patch.ready && nextNode() === undefined) {
    patch.ready = false;
    if (t.single) {
      const tplRoot = parseTemplate(t);
      const scrolls = [];
      if (tplRoot && canPatchTree(patch.oldRoot, tplRoot, scrolls)) {
        patch.active = true;
        patch.winScroll = captureWinScroll();
        patch.undo.scrolls = scrolls;
        patchTree(patch.oldRoot, tplRoot, patch.undo, patch.preserved);
        return patch.oldRoot;
      }
    }
  }
  return uiOpen(t);
}

export function close(first, last, parent, before) {
  const patch = current?.patch;
  if (patch && patch.active && first === patch.oldRoot) {
    return first;
  }
  return uiClose(first, last, parent, before);
}

export function clearSlot(el, start) {
  const slot = start || el;
  if (!slot || !slot.$hotMount) return;
  const before = start ? end(start) : null;
  const parent = before ? before.parentNode : el;
  if (current?.patch?.active) {
    const res = stashSlot(parent, start, before, current.patch.undo, slot);
    if (!res) current.patch.undo.mountFlags.push({ slot, val: true });
    slot.$hotMount = false;
  } else {
    slot.$hotMount = false;
    let cur = start ? start.nextSibling : parent.firstChild;
    while (cur && cur !== before) {
      const next = cur.nextSibling;
      cur.remove();
      cur = next;
    }
  }
}

export function textAt(start) {
  clearSlot(null, start);
  return uiTextAt(start);
}

export function mountVal(el, start, v) {
  clearSlot(el, start);
  return uiMount(el, start, v);
}

export function insert(el, start, fn) {
  clearSlot(el, start);
  return uiInsert(el, start, fn);
}

export function show(el, start, when, yes, no) {
  clearSlot(el, start);
  return uiShow(el, start, when, yes, no);
}

function mountFresh(el, start, parent, before, slot, make, propKey) {
  let propScope = null;
  let mountedInst = null;
  const hydrating = nextNode() !== undefined;
  const at = hydrating ? uiPlace(el, start) : { parent, before };
  const prevMountHook = pendingMountHook;
  pendingMountHook = (inst) => {
    mountedInst = inst;
    pendingMountHook = null;
  };
  try {
    scope((ps) => {
      propScope = ps;
      const block = make();
      put(block, at);
    }, true);
  } catch (err) {
    pendingMountHook = prevMountHook;
    if (propScope) { try { dispose(propScope); } catch {} }
    throw err;
  }
  pendingMountHook = prevMountHook;

  if (mountedInst) {
    mountedInst.propScope = propScope;
    mountedInst.propKey = propKey;
    slot.$hotMount = true;
    const myGen = mountedInst.ownerGen;
    adopt(() => { if (mountedInst.ownerGen === myGen) unmount(mountedInst); });
  } else if (propScope) {
    adopt(() => dispose(propScope));
  }
  return mountedInst;
}

export function mount(el, start, make, propKey) {
  const slot = start || el;
  const hydrating = nextNode() !== undefined;
  if (hydrating) {
    mountFresh(el, start, null, null, slot, make, propKey);
    return;
  }
  const before = start ? end(start) : null;
  const parent = before ? before.parentNode : el;

  const first = start ? start.nextSibling : parent.firstChild;
  if (
    current?.patch?.active &&
    slot.$hotMount &&
    first && first.$hotStart &&
    first.$hotStart.end.nextSibling === before
  ) {
    const oldInst = first.$hotStart;
    if (
      oldInst.alive &&
      propKey != null &&
      oldInst.propKey === propKey &&
      oldInst.ctx === current.ctx &&
      (!targetedAncestors || !targetedAncestors.has(oldInst))
    ) {
      const oldGen = oldInst.ownerGen;
      oldInst.ownerGen = oldGen + 1;
      oldInst.parent = current;
      oldInst._wasReused = true;
      current.children.add(oldInst);
      current.reusedRecords.push({ inst: oldInst, oldGen });
      const myGen = oldInst.ownerGen;
      adopt(() => { if (oldInst.ownerGen === myGen) unmount(oldInst); });
      return;
    }
    const childSnap = snapshotTree(oldInst);
    const childDomSnap = stashSlot(parent, start, before, current.patch.undo, slot, true);
    slot.$hotMount = false;
    const prevSlotRestore = current.slotRestore;
    current.slotRestore = childSnap;
    let mounted = null;
    try {
      mounted = mountFresh(el, start, parent, before, slot, make, propKey);
    } finally {
      current.slotRestore = prevSlotRestore;
    }
    if (mounted && childDomSnap) restoreDom(mounted.start.nextSibling, mounted.end, childDomSnap);
    return;
  }

  if (slot.$hotMount) clearSlot(el, start);
  mountFresh(el, start, parent, before, slot, make, propKey);
}

function reloadInstance(inst) {
  if (!inst.alive) return null;
  const entry = views.get(inst.id);
  const parentNode = inst.end.parentNode;
  if (!entry || !parentNode) return null;

  if (composingEl && isNodeInRange(composingEl, inst.start, inst.end)) {
    changed.add(inst.id);
    deferredApply = true;
    return { ok: true, deferred: true };
  }

  adoptOrphans();
  const ownSignals = snapshotOwnSignals(inst);
  const oldRoot = inst.start.nextSibling;
  const canTryPatch = Boolean(oldRoot && isEl(oldRoot) && oldRoot.nextSibling === inst.end);
  const patch = canTryPatch
    ? {
        oldRoot,
        ready: false,
        active: false,
        winScroll: null,
        preserved: new Set(),
        undo: { stashed: [], texts: [], attrs: [], clicks: [], mountFlags: [], scrolls: [], sole: [] },
      }
    : null;

  let restoreMapCache = null;
  const getRestoreMap = () => {
    if (!restoreMapCache) {
      const snaps = [];
      for (const ch of inst.children) {
        if (ch._wasReused || patch?.preserved.has(ch)) continue;
        snaps.push(snapshotTree(ch));
      }
      restoreMapCache = buildRestoreMap(snaps);
      nextInst.restoreMap = restoreMapCache;
    }
    return restoreMapCache;
  };

  let domSnap = null;
  const staging = document.createDocumentFragment();
  const reusedRecords = [];
  const nextInst = {
    id: inst.id,
    ctx: inst.ctx,
    props: inst.props,
    parent: inst.parent,
    children: new Set(),
    signals: new Map(),
    keyPath: inst.keyPath,
    ownerGen: inst.ownerGen,
    propScope: inst.propScope,
    propKey: inst.propKey,
    start: inst.start,
    end: inst.end,
    scope: null,
    alive: true,
    restore: { signals: ownSignals },
    restoreMap: null,
    getRestoreMap,
    slotRestore: null,
    patch,
    reusedRecords,
  };

  let newScope = null;
  let swapped = false;
  const oldScope = inst.scope;
  const oldSignals = inst.signals;
  const oldChildren = inst.children;
  const oldFrag = document.createDocumentFragment();
  const prevInst = current;
  const prevKeys = keyStack;
  reloadingDepth++;
  try {
    batch(() => {
      try {
        current = nextInst;
        keyStack = [];
        scope((s) => {
          newScope = s;
          const res = entry.fn(inst.ctx, inst.props);
          if (patch) patch.ready = true;
          put(res, { parent: staging, before: null });
        }, true);
      } finally {
        if (patch) patch.ready = false;
        current = prevInst;
        keyStack = prevKeys;
      }

      if (patch?.active) {
        dropRemoved(patch.undo);
        inst.scope = newScope;
        inst.signals = nextInst.signals;
        inst.children = nextInst.children;
        inst.restore = nextInst.restore;
        inst.restoreMap = nextInst.restoreMap;
        inst.getRestoreMap = getRestoreMap;
        for (const ch of inst.children) ch.parent = inst;
        for (const s of patch.undo.stashed) {
          if (s.domSnap && !s.skipAutoRestore) {
            const first = s.start ? s.start.nextSibling : s.parent.firstChild;
            restoreDom(first, s.before, s.domSnap);
          }
        }
        for (const sc of patch.undo.scrolls) {
          if (sc.el.scrollTop !== sc.top) sc.el.scrollTop = sc.top;
          if (sc.el.scrollLeft !== sc.left) sc.el.scrollLeft = sc.left;
        }
        restoreWinScroll(patch.winScroll);
        swapped = true;
      } else {
        domSnap = captureDom(inst.start.nextSibling, inst.end);
        inst.scope = newScope;
        inst.signals = nextInst.signals;
        inst.children = nextInst.children;
        inst.restore = nextInst.restore;
        inst.restoreMap = nextInst.restoreMap;
        inst.getRestoreMap = getRestoreMap;
        for (const ch of inst.children) ch.parent = inst;

        while (inst.start.nextSibling && inst.start.nextSibling !== inst.end) {
          oldFrag.appendChild(inst.start.nextSibling);
        }
        while (staging.firstChild) {
          parentNode.insertBefore(staging.firstChild, inst.end);
        }
        swapped = true;

        restoreDom(inst.start.nextSibling, inst.end, domSnap);
      }
    });
  } catch (err) {
    if (patch?.active) {
      inst.scope = oldScope;
      inst.signals = oldSignals;
      inst.children = oldChildren;
      for (let i = reusedRecords.length - 1; i >= 0; i--) {
        const rec = reusedRecords[i];
        rec.inst.parent = inst;
        rec.inst.ownerGen = rec.oldGen;
        rec.inst._wasReused = false;
        oldChildren.add(rec.inst);
      }
      if (newScope) {
        try { dispose(newScope); } catch {}
      }
      for (const ch of [...nextInst.children]) {
        if (ch.alive && !oldChildren.has(ch)) unmount(ch);
      }
      rollbackPatch(patch.undo);
      for (const sc of patch.undo.scrolls) {
        if (sc.el.scrollTop !== sc.top) sc.el.scrollTop = sc.top;
        if (sc.el.scrollLeft !== sc.left) sc.el.scrollLeft = sc.left;
      }
      restoreWinScroll(patch.winScroll);
    } else if (swapped) {
      inst.scope = oldScope;
      inst.signals = oldSignals;
      inst.children = oldChildren;
      if (newScope) {
        try { dispose(newScope); } catch {}
      }
      for (const ch of [...nextInst.children]) {
        if (ch.alive) unmount(ch);
      }
      while (inst.start.nextSibling && inst.start.nextSibling !== inst.end) {
        inst.start.nextSibling.remove();
      }
      while (oldFrag.firstChild) {
        parentNode.insertBefore(oldFrag.firstChild, inst.end);
      }
      restoreDom(inst.start.nextSibling, inst.end, domSnap);
    } else if (newScope) {
      try { dispose(newScope); } catch {}
    }
    onError(err, inst.id);
    return { ok: false, error: err };
  } finally {
    reloadingDepth--;
    for (const rec of reusedRecords) rec.inst._wasReused = false;
    clearRestore(nextInst);
    clearRestore(inst);
    current = prevInst;
    keyStack = prevKeys;
  }

  for (const rec of reusedRecords) oldChildren.delete(rec.inst);
  if (oldScope) dispose(oldScope);
  for (const ch of oldChildren) {
    if (ch.alive) unmount(ch);
  }
  return { ok: true };
}

export function view(id, f) {
  installImeListeners();
  let entry = views.get(id);
  if (entry) {
    // The module ran again, so it or something it uses is new. The text of `f` does not show that.
    entry.fn = f;
    changed.add(id);
    return entry.wrap;
  }

  const wrap = function hotView(ctx, props) {
    return (parent, before) => {
      const parentInst = current ?? findParentInst(parent, before);
      const kp = keyStack.length ? keyStack.join("\x1f") : "";
      let snap = null;
      if (parentInst?.slotRestore && parentInst.slotRestore.id === id) {
        snap = parentInst.slotRestore;
        parentInst.slotRestore = null;
      } else if (parentInst) {
        const rmap = parentInst.restoreMap ?? parentInst.getRestoreMap?.();
        if (rmap) {
          const list = rmap.get(id + "\x1e" + kp);
          if (list && list.length) snap = list.shift();
        }
      }

      const start = document.createComment("");
      const endNode = document.createComment("");
      const inst = {
        id,
        ctx,
        props,
        parent: parentInst,
        children: new Set(),
        signals: new Map(),
        keyPath: kp,
        ownerGen: 0,
        propScope: null,
        propKey: null,
        _wasReused: false,
        start,
        end: endNode,
        scope: null,
        alive: true,
        restore: snap,
        restoreMap: snap ? buildRestoreMap(snap.children) : null,
        getRestoreMap: null,
        slotRestore: null,
        patch: null,
        reusedRecords: null,
      };
      start.$hotStart = inst;
      endNode.$hotEnd = inst;
      if (pendingMountHook) pendingMountHook(inst);

      entry.instances.add(inst);
      if (parentInst) parentInst.children.add(inst);
      else orphans.add(inst);
      const mountGen = inst.ownerGen;
      adopt(() => { if (inst.ownerGen === mountGen) unmount(inst); });

      const firstHydrating = nextNode();
      const hydrating = firstHydrating !== undefined;
      if (!hydrating) parent.insertBefore(start, before);

      const prevInst = current;
      const prevKeys = keyStack;
      try {
        current = inst;
        keyStack = [];
        scope((s) => {
          inst.scope = s;
          const res = entry.fn(ctx, props);
          put(res, { parent, before });
        }, true);
      } catch (err) {
        if (hydrating || reloadingDepth > 0) {
          unmount(inst);
          if (!hydrating && start.parentNode) start.remove();
          throw err;
        }
        // Keep the placeholder anchored so a later hot edit can recover from a first-run error.
        if (inst.scope) {
          const s = inst.scope;
          inst.scope = null;
          try { dispose(s); } catch {}
        }
        for (const ch of [...inst.children]) {
          if (ch.alive) unmount(ch);
        }
        while (start.nextSibling && start.nextSibling !== before) {
          start.nextSibling.remove();
        }
        uiClose(endNode, endNode, parent, before);
        onError(err, id);
        if (typeof reportError === "function" && typeof window !== "undefined" && typeof window.addEventListener === "function") {
          reportError(err);
        }
        return start;
      } finally {
        if (!prevInst?.restore && reloadingDepth === 0) clearRestore(inst);
        current = prevInst;
        keyStack = prevKeys;
      }

      if (hydrating) {
        const after = nextNode();
        const host = firstHydrating?.parentNode ?? parent;
        if (host) {
          if (firstHydrating && firstHydrating.parentNode === host) {
            host.insertBefore(start, firstHydrating);
          } else {
            host.insertBefore(start, after ?? before ?? null);
          }
          host.insertBefore(endNode, after ?? null);
        }
        return start;
      }

      uiClose(endNode, endNode, parent, before);
      return start;
    };
  };

  entry = { id, fn: f, wrap, instances: new Set() };
  views.set(id, entry);
  return wrap;
}

export function signal(name, init, type) {
  let value;
  const saved = current?.restore?.signals.get(name);
  if (saved && saved.type === type) {
    value = saved.value;
  } else {
    value = init();
  }
  const s = uiSignal(value);
  if (current) current.signals.set(name, { type, signal: s });
  return s;
}

// The dev server reads `onlyViews` from the call in the module's text.
export function module() {}

export function withKey(k, f) {
  keyStack.push(encodeKey(k));
  try { return f(); } finally { keyStack.pop(); }
}

export function each(el, start, list, key, body, live, fb) {
  clearSlot(el, start);
  return uiEach(el, start, list, key, (item) => {
    const k = key(live ? untrack(() => item.get()) : item);
    return withKey(k, () => {
      const block = body(item);
      if (typeof block !== "function") return block;
      return (parent, before) => withKey(k, () => block(parent, before));
    });
  }, live, fb);
}

function depthOf(inst) {
  let d = 0;
  for (let p = inst.parent; p; p = p.parent) d++;
  return d;
}

export function apply(ids) {
  adoptOrphans();
  const targets = new Set();
  if (ids == null) {
    for (const id of changed) targets.add(id);
  } else {
    for (const id of ids) {
      if (views.has(id)) {
        if (changed.has(id)) targets.add(id);
      } else {
        const prefix = id + "#";
        for (const vid of changed) {
          if (vid.startsWith(prefix)) targets.add(vid);
        }
      }
    }
  }

  for (const id of targets) changed.delete(id);

  const list = [];
  const ancestors = new Set();
  for (const id of targets) {
    const entry = views.get(id);
    if (!entry) continue;
    for (const inst of entry.instances) {
      if (inst.alive) {
        list.push(inst);
        for (let p = inst; p && !ancestors.has(p); p = p.parent) ancestors.add(p);
      }
    }
  }
  list.sort((a, b) => depthOf(a) - depthOf(b));

  let applied = 0;
  const errors = [];
  const prevAncestors = targetedAncestors;
  targetedAncestors = ancestors;
  try {
    for (const inst of list) {
      if (!inst.alive) continue;
      let ancestorTargeted = false;
      for (let p = inst.parent; p; p = p.parent) {
        if (targets.has(p.id)) { ancestorTargeted = true; break; }
      }
      if (ancestorTargeted) continue;

      const res = reloadInstance(inst);
      if (res?.ok && !res.deferred) applied++;
      else if (res && !res.ok) errors.push({ id: inst.id, error: res.error });
    }
  } finally {
    targetedAncestors = prevAncestors;
  }
  return { ok: errors.length === 0, applied, errors };
}
