// Hot refresh runtime for `bls dev`: stable view wrappers, signal preservation, and in-place DOM replacement.
import { adopt, batch, close, dispose, each as uiEach, nextNode, put, scope, signal as uiSignal, untrack } from "./ui.js";

const views = new Map();
const modules = new Map();
const changed = new Set();
let current = null;
let keyStack = [];
let onError = (err, id) => { console.error("hot refresh failed for " + id + ":", err); };

export function setErrorHandler(fn) { onError = fn; }

const encodeKey = (k) => (typeof k)[0] + ":" + String(k);
const isEl = (n) => n && n.nodeType === 1;
const tagOf = (el) => (el.tagName || el.localName || "").toUpperCase();
const lastChildOf = (p) => p.lastChild ?? (p.childNodes?.length ? p.childNodes[p.childNodes.length - 1] : null);
const prevSiblingOf = (n) => {
  if ("previousSibling" in n) return n.previousSibling;
  const a = n.parentNode?.childNodes;
  const i = a ? a.indexOf(n) : -1;
  return i > 0 ? a[i - 1] : null;
};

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

function unmount(inst) {
  if (!inst.alive) return;
  inst.alive = false;
  views.get(inst.id)?.instances.delete(inst);
  if (inst.parent) {
    const i = inst.parent.children.indexOf(inst);
    if (i >= 0) inst.parent.children.splice(i, 1);
  }
  if (inst.scope) {
    const s = inst.scope;
    inst.scope = null;
    dispose(s);
  }
}

function snapshotTree(inst) {
  const signals = new Map();
  for (const [name, rec] of inst.signals) {
    signals.set(name, { type: rec.type, value: untrack(() => rec.signal.get()) });
  }
  return {
    id: inst.id,
    keyPath: inst.keyPath,
    signals,
    children: inst.children.map(snapshotTree),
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
  inst.restore = null;
  inst.restoreMap = null;
  for (const ch of inst.children) clearRestore(ch);
}

function captureDom(start, end) {
  const active = typeof document !== "undefined" ? document.activeElement : null;
  const inputs = new Map();
  const scrolls = new Map();
  let focus = null;

  const walk = (node, prefix, idx) => {
    const tag = tagOf(node);
    const path = prefix ? prefix + "/" + idx + ":" + tag : idx + ":" + tag;

    if (node === active) {
      focus = { path, sel: null };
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
          inputs.set(path, { kind: "check", checked: node.checked });
        }
      } else if (typeof node.value === "string" && node.value !== (node.defaultValue ?? "")) {
        inputs.set(path, { kind: "value", value: node.value });
      }
    } else if (tag === "TEXTAREA") {
      if (typeof node.value === "string" && node.value !== (node.defaultValue ?? "")) {
        inputs.set(path, { kind: "value", value: node.value });
      }
    } else if (tag === "SELECT") {
      if (typeof node.value === "string" && node.value !== "") {
        inputs.set(path, { kind: "select", value: node.value, selectedIndex: node.selectedIndex });
      }
    }

    if (node.scrollTop || node.scrollLeft) {
      scrolls.set(path, { top: node.scrollTop || 0, left: node.scrollLeft || 0 });
    }

    let ci = 0;
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (isEl(c)) walk(c, path, ci++);
    }
  };

  let ri = 0;
  for (let n = start.nextSibling; n && n !== end; n = n.nextSibling) {
    if (isEl(n)) walk(n, "", ri++);
  }
  return { inputs, scrolls, focus };
}

function restoreDom(start, end, snap) {
  if (!snap) return;
  const { inputs, scrolls, focus } = snap;
  if (!inputs.size && !scrolls.size && !focus) return;

  let focusTarget = null;

  const walk = (node, prefix, idx) => {
    const tag = tagOf(node);
    const path = prefix ? prefix + "/" + idx + ":" + tag : idx + ":" + tag;

    const inp = inputs.get(path);
    if (inp) {
      if (inp.kind === "check") {
        const type = (node.type || "").toLowerCase();
        if (type === "checkbox" || type === "radio") node.checked = inp.checked;
      } else if (inp.kind === "value") {
        const type = (node.type || "").toLowerCase();
        if (tag !== "INPUT" || (type !== "checkbox" && type !== "radio")) node.value = inp.value;
      } else if (inp.kind === "select") {
        node.value = inp.value;
        if (typeof inp.selectedIndex === "number" && node.selectedIndex !== inp.selectedIndex) {
          node.selectedIndex = inp.selectedIndex;
        }
      }
    }

    const scr = scrolls.get(path);
    if (scr) {
      node.scrollTop = scr.top;
      node.scrollLeft = scr.left;
    }

    if (focus && focus.path === path) focusTarget = node;

    let ci = 0;
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (isEl(c)) walk(c, path, ci++);
    }
  };

  let ri = 0;
  for (let n = start.nextSibling; n && n !== end; n = n.nextSibling) {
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
}

function reloadInstance(inst) {
  if (!inst.alive) return null;
  const entry = views.get(inst.id);
  const parentNode = inst.end.parentNode;
  if (!entry || !parentNode) return null;

  const snap = snapshotTree(inst);
  const domSnap = captureDom(inst.start, inst.end);
  const staging = document.createDocumentFragment();
  const nextInst = {
    id: inst.id,
    ctx: inst.ctx,
    props: inst.props,
    parent: inst.parent,
    children: [],
    signals: new Map(),
    keyPath: inst.keyPath,
    start: inst.start,
    end: inst.end,
    scope: null,
    alive: true,
    restore: snap,
    restoreMap: buildRestoreMap(snap.children),
  };

  let newScope = null;
  const prevInst = current;
  const prevKeys = keyStack;
  try {
    current = nextInst;
    keyStack = [];
    batch(() => {
      scope((s) => {
        newScope = s;
        const res = entry.fn(inst.ctx, inst.props);
        put(res, { parent: staging, before: null });
      }, true);
    });
  } catch (err) {
    if (newScope) {
      try { dispose(newScope); } catch {}
    }
    onError(err, inst.id);
    return { ok: false, error: err };
  } finally {
    clearRestore(nextInst);
    current = prevInst;
    keyStack = prevKeys;
  }

  const oldScope = inst.scope;
  const oldChildren = inst.children;
  inst.scope = newScope;
  inst.signals = nextInst.signals;
  inst.children = nextInst.children;
  for (const ch of inst.children) ch.parent = inst;

  if (oldScope) dispose(oldScope);
  for (const ch of oldChildren) {
    if (ch.alive) unmount(ch);
  }

  while (inst.start.nextSibling && inst.start.nextSibling !== inst.end) {
    inst.start.nextSibling.remove();
  }
  while (staging.firstChild) {
    parentNode.insertBefore(staging.firstChild, inst.end);
  }

  restoreDom(inst.start, inst.end, domSnap);
  return { ok: true };
}

export function view(id, f) {
  let entry = views.get(id);
  const text = String(f);
  if (entry) {
    entry.fn = f;
    if (text !== entry.text) {
      entry.text = text;
      changed.add(id);
    }
    return entry.wrap;
  }

  const wrap = function hotView(ctx, props) {
    return (parent, before) => {
      const parentInst = current ?? findParentInst(parent, before);
      const kp = keyStack.length ? keyStack.join("\x1f") : "";
      let snap = null;
      if (parentInst?.restoreMap) {
        const list = parentInst.restoreMap.get(id + "\x1e" + kp);
        if (list && list.length) snap = list.shift();
      }

      const start = document.createComment("");
      const end = document.createComment("");
      const inst = {
        id,
        ctx,
        props,
        parent: parentInst,
        children: [],
        signals: new Map(),
        keyPath: kp,
        start,
        end,
        scope: null,
        alive: true,
        restore: snap,
        restoreMap: snap ? buildRestoreMap(snap.children) : null,
      };
      start.$hotStart = inst;
      end.$hotEnd = inst;

      entry.instances.add(inst);
      if (parentInst) parentInst.children.push(inst);
      adopt(() => unmount(inst));

      const hydrating = nextNode() !== undefined;
      if (!hydrating) parent.insertBefore(start, before);

      const prevInst = current;
      const prevKeys = keyStack;
      let innerFirst = null;
      try {
        current = inst;
        keyStack = [];
        scope((s) => {
          inst.scope = s;
          const res = entry.fn(ctx, props);
          if (hydrating) {
            innerFirst = typeof res === "function" ? res(parent, before) : (put(res, { parent, before }), null);
          } else {
            put(res, { parent, before });
          }
        }, true);
      } catch (err) {
        unmount(inst);
        if (!hydrating && start.parentNode) start.remove();
        throw err;
      } finally {
        if (!prevInst?.restore) clearRestore(inst);
        current = prevInst;
        keyStack = prevKeys;
      }

      if (hydrating) {
        const after = nextNode();
        if (innerFirst && innerFirst.parentNode) {
          innerFirst.parentNode.insertBefore(start, innerFirst);
          innerFirst.parentNode.insertBefore(end, after ?? null);
        }
        return start;
      }

      close(end, end, parent, before);
      return start;
    };
  };

  entry = { id, fn: f, text, wrap, instances: new Set() };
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

export function module(modId, meta) {
  const prev = modules.get(modId);
  const onlyViews = !!meta?.onlyViews;
  modules.set(modId, { onlyViews });
  if (!prev) return;
  const prefix = modId + "#";
  if (!onlyViews || meta?.changed === true) {
    for (const id of views.keys()) {
      if (id.startsWith(prefix)) changed.add(id);
    }
  } else if (Array.isArray(meta?.changed)) {
    for (const name of meta.changed) {
      const id = views.has(name) ? name : prefix + name;
      if (views.has(id)) changed.add(id);
    }
  }
}

export function withKey(k, f) {
  keyStack.push(encodeKey(k));
  try { return f(); } finally { keyStack.pop(); }
}

export function each(el, start, list, key, body, live) {
  return uiEach(el, start, list, key, (item) => {
    const k = key(live ? untrack(() => item.get()) : item);
    return withKey(k, () => {
      const block = body(item);
      if (typeof block !== "function") return block;
      return (parent, before) => withKey(k, () => block(parent, before));
    });
  }, live);
}

function depthOf(inst) {
  let d = 0;
  for (let p = inst.parent; p; p = p.parent) d++;
  return d;
}

export function apply(ids) {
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
  for (const id of targets) {
    const entry = views.get(id);
    if (!entry) continue;
    for (const inst of entry.instances) {
      if (inst.alive) list.push(inst);
    }
  }
  list.sort((a, b) => depthOf(a) - depthOf(b));

  let applied = 0;
  const errors = [];
  for (const inst of list) {
    if (!inst.alive) continue;
    let ancestorTargeted = false;
    for (let p = inst.parent; p; p = p.parent) {
      if (targets.has(p.id)) { ancestorTargeted = true; break; }
    }
    if (ancestorTargeted) continue;

    const res = reloadInstance(inst);
    if (res?.ok) applied++;
    else if (res && !res.ok) errors.push({ id: inst.id, error: res.error });
  }
  return { ok: errors.length === 0, applied, errors };
}
