import { test } from "node:test";
import assert from "node:assert/strict";
import * as $ui from "./ui.js";
import { hydrateIn, renderTo } from "./hydrate.js";
import * as $hot from "./hot.js";
const $ = { ...$ui, hydrateIn, renderTo };

function setupDom() {
  let activeAnims = [];
  let selection = {
    rangeCount: 0,
    isCollapsed: true,
    anchorNode: null,
    anchorOffset: 0,
    focusNode: null,
    focusOffset: 0,
    setBaseAndExtent(an, ao, fn, fo) {
      this.anchorNode = an;
      this.anchorOffset = ao;
      this.focusNode = fn;
      this.focusOffset = fo;
      this.rangeCount = 1;
      this.isCollapsed = an === fn && ao === fo;
    },
  };
  let winScroll = { x: 0, y: 0 };

  const doc = {
    activeElement: null,
    listeners: new Map(),
    createComment(data = "") { return new Comment(data); },
    createTextNode(data = "") { return new Text(data); },
    createDocumentFragment() { return new Fragment(); },
    getAnimations() { return activeAnims.slice(); },
    addEventListener(name, fn) {
      let list = this.listeners.get(name);
      if (!list) this.listeners.set(name, (list = []));
      list.push(fn);
    },
    removeEventListener(name, fn) {
      const list = this.listeners.get(name);
      if (!list) return;
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
    dispatch(name, event) {
      for (const fn of (this.listeners.get(name) ?? []).slice()) fn(event);
    },
  };

  class Node {
    constructor(nodeType) {
      this.nodeType = nodeType;
      this.parentNode = null;
      this.childNodes = [];
    }
    get firstChild() { return this.childNodes[0] ?? null; }
    get lastChild() { return this.childNodes.length ? this.childNodes[this.childNodes.length - 1] : null; }
    get nextSibling() {
      const a = this.parentNode?.childNodes, i = a ? a.indexOf(this) : -1;
      return i >= 0 && i + 1 < a.length ? a[i + 1] : null;
    }
    get previousSibling() {
      const a = this.parentNode?.childNodes, i = a ? a.indexOf(this) : -1;
      return i > 0 ? a[i - 1] : null;
    }
    contains(node) {
      for (let cur = node; cur; cur = cur.parentNode) if (cur === this) return true;
      return false;
    }
    remove() {
      const a = this.parentNode?.childNodes, i = a ? a.indexOf(this) : -1;
      if (i >= 0) a.splice(i, 1);
      if (doc.activeElement && this.contains(doc.activeElement)) doc.activeElement = null;
      this.parentNode = null;
    }
    insertBefore(node, ref) {
      if (node.nodeType === 11) {
        while (node.firstChild) this.insertBefore(node.firstChild, ref);
        return node;
      }
      if (node.parentNode) node.remove();
      node.parentNode = this;
      const i = ref ? this.childNodes.indexOf(ref) : -1;
      if (i < 0) this.childNodes.push(node); else this.childNodes.splice(i, 0, node);
      return node;
    }
    appendChild(node) { return this.insertBefore(node, null); }
    set textContent(v) {
      if (v === "") {
        for (const c of this.childNodes) c.parentNode = null;
        this.childNodes = [];
      } else {
        this.textContent = "";
        this.appendChild(new Text(String(v)));
      }
    }
    get textContent() {
      return this.childNodes.map((c) => (c.nodeType === 3 ? c.data : c.nodeType === 1 ? c.textContent : "")).join("");
    }
  }

  class El extends Node {
    constructor(tag, opts = {}) {
      super(1);
      this.tagName = tag.toUpperCase();
      this.localName = tag.toLowerCase();
      this.attrs = new Map();
      this.listeners = new Map();
      this.scrollTop = 0;
      this.scrollLeft = 0;
      this.id = opts.id ?? "";
      if (this.id) this.attrs.set("id", this.id);
      this._anims = [];
      if (this.localName === "input" || this.localName === "textarea") {
        this.type = opts.type ?? "text";
        this.defaultValue = opts.value ?? "";
        this.value = this.defaultValue;
        this.defaultChecked = opts.checked ?? false;
        this.checked = this.defaultChecked;
        this.selectionStart = null;
        this.selectionEnd = null;
        this.selectionDirection = "none";
      } else if (this.localName === "select") {
        this.value = opts.value ?? "";
        this.selectedIndex = opts.selectedIndex ?? 0;
      } else if (this.localName === "details") {
        this.open = opts.open ?? false;
      } else if (this.localName === "video" || this.localName === "audio") {
        this.currentTime = opts.currentTime ?? 0;
        this.paused = opts.paused ?? true;
        this.muted = opts.muted ?? false;
        this.volume = opts.volume ?? 1;
        this.playbackRate = opts.playbackRate ?? 1;
        this.readyState = opts.readyState ?? 2;
      }
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
      if (k === "id") this.id = String(v);
    }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    removeAttribute(k) {
      this.attrs.delete(k);
      if (k === "id") this.id = "";
    }
    focus() { doc.activeElement = this; }
    setSelectionRange(start, end, dir = "none") {
      this.selectionStart = start;
      this.selectionEnd = end;
      this.selectionDirection = dir;
    }
    play() { this.paused = false; return Promise.resolve(); }
    getAnimations() { return this._anims.slice(); }
    addEventListener(name, fn) {
      let list = this.listeners.get(name);
      if (!list) this.listeners.set(name, (list = []));
      list.push(fn);
    }
    removeEventListener(name, fn) {
      const list = this.listeners.get(name);
      if (!list) return;
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    }
  }
  class Text extends Node { constructor(data) { super(3); this.data = String(data); } }
  class Comment extends Node { constructor(data) { super(8); this.data = String(data); } }
  class Fragment extends Node { constructor() { super(11); } }

  globalThis.document = doc;
  globalThis.window = {
    get scrollX() { return winScroll.x; },
    get scrollY() { return winScroll.y; },
    scrollTo(x, y) { winScroll = { x, y }; },
    getSelection() { return selection; },
  };
  return {
    doc,
    El,
    Text,
    Comment,
    selection,
    setActiveAnims(list) { activeAnims = list; },
    getWinScroll() { return winScroll; },
    setWinScroll(x, y) { winScroll = { x, y }; },
  };
}

test("preserves <details>.open, <video> playback state, CSS animation currentTime, DOM text selection, and #id focus across sibling shift", () => {
  const { doc, El, Text, selection, setActiveAnims } = setupDom();
  const root = new El("div");

  let v2Anim = null;
  const makeView = (ver, addSibling) => $hot.view("hb1.blsx#Panel", function Panel() {
    return (parent, before) => {
      const wrap = new El("div", { id: "wrap" });
      if (addSibling) wrap.appendChild(new El("h3"));
      const inp = new El("input", { id: "my-inp", value: "init" });
      const det = new El("details", { id: "my-det", open: false });
      const p = new El("p", { id: "my-p" });
      p.appendChild(new Text("Hello World " + ver));
      const box = new El("div", { id: "my-anim" });
      const anim = {
        animationName: "slide",
        currentTime: 0,
        playbackRate: 1,
        playState: "running",
        effect: { target: box },
        pause() { this.playState = "paused"; },
      };
      box._anims = [anim];
      if (ver === "v2") v2Anim = anim;
      const vid = new El("video", { id: "my-vid", readyState: 2 });
      wrap.appendChild(inp);
      wrap.appendChild(det);
      wrap.appendChild(p);
      wrap.appendChild(box);
      wrap.appendChild(vid);
      return $.close(wrap, wrap, parent, before);
    };
  });

  const Panel = makeView("v1", false);
  const stop = $.renderTo(root, Panel, {}, {});

  const oldWrap = root.childNodes.find((n) => n.nodeType === 1);
  const [oldInp, oldDet, oldP, oldBox, oldVid] = oldWrap.childNodes;
  oldInp.focus();
  oldInp.setSelectionRange(1, 3, "forward");
  oldDet.open = true;
  selection.setBaseAndExtent(oldP.firstChild, 2, oldP.firstChild, 7);
  oldBox._anims[0].currentTime = 1234;
  oldBox._anims[0].playState = "paused";
  setActiveAnims([oldBox._anims[0]]);
  oldVid.currentTime = 2.5;
  oldVid.paused = false;
  oldVid.muted = true;
  oldVid.playbackRate = 1.5;

  makeView("v2", true);
  assert.equal($hot.apply().applied, 1);

  const newWrap = root.childNodes.find((n) => n.nodeType === 1);
  const [, newInp, newDet, newP, , newVid] = newWrap.childNodes;
  assert.equal(doc.activeElement, newInp);
  assert.equal(newInp.selectionStart, 1);
  assert.equal(newInp.selectionEnd, 3);
  assert.equal(newDet.open, true);
  assert.equal(selection.anchorNode, newP.firstChild);
  assert.equal(selection.anchorOffset, 2);
  assert.equal(selection.focusNode, newP.firstChild);
  assert.equal(selection.focusOffset, 7);
  assert.equal(v2Anim.currentTime, 1234);
  assert.equal(v2Anim.playState, "paused");
  assert.equal(newVid.currentTime, 2.5);
  assert.equal(newVid.paused, false);
  assert.equal(newVid.muted, true);
  assert.equal(newVid.playbackRate, 1.5);
  stop();
});

test("defers hot reload during IME composition and applies on compositionend", () => {
  const { doc, El, Text } = setupDom();
  const root = new El("div");

  const makeView = (ver) => $hot.view("hb2.blsx#Ime", function Ime() {
    return (parent, before) => {
      const wrap = new El("div");
      const tag = new El("span");
      tag.appendChild(new Text(ver));
      const inp = new El("input", { id: "ime-el" });
      wrap.appendChild(tag);
      wrap.appendChild(inp);
      return $.close(wrap, wrap, parent, before);
    };
  });

  const Ime = makeView("v1");
  const stop = $.renderTo(root, Ime, {}, {});
  const oldWrap = root.childNodes.find((n) => n.nodeType === 1);
  const oldInp = oldWrap.childNodes[1];

  // Start IME composition inside the view
  doc.dispatch("compositionstart", { target: oldInp });
  makeView("v2");
  const r1 = $hot.apply();
  assert.equal(r1.applied, 0);
  assert.equal(root.textContent, "v1");
  assert.equal(root.childNodes.find((n) => n.nodeType === 1).childNodes[1], oldInp);

  // End IME composition: deferred update applies automatically
  doc.dispatch("compositionend", { target: oldInp });
  assert.equal(root.textContent, "v2");
  stop();
});

test("effects run after DOM swap so they observe connected new DOM", () => {
  const { El, Text } = setupDom();
  const root = new El("div");
  const seen = [];

  const makeView = (ver) => $hot.view("hb3.blsx#Fx", function Fx() {
    $.effect(() => {
      seen.push(root.textContent);
    });
    return (parent, before) => {
      const p = new El("p");
      p.appendChild(new Text("fx-" + ver));
      return $.close(p, p, parent, before);
    };
  });

  const Fx = makeView("v1");
  const stop = $.renderTo(root, Fx, {}, {});
  assert.deepEqual(seen, ["fx-v1"]);

  makeView("v2");
  assert.equal($hot.apply().applied, 1);
  assert.deepEqual(seen, ["fx-v1", "fx-v2"]);
  stop();
});

test("view with an error in its first run stays anchored and recovers on next hot fix", () => {
  const { El, Text } = setupDom();
  const root = new El("div");
  const errs = [];
  $hot.setErrorHandler((err, id) => errs.push({ id, msg: err.message }));

  const Broken = $hot.view("hb4.blsx#Broken", function Broken() {
    throw new Error("first-run boom");
  });
  const stop = $.renderTo(root, Broken, {}, {});
  assert.equal(errs.length, 1);
  assert.equal(errs[0].id, "hb4.blsx#Broken");
  assert.equal(root.textContent, "");

  $hot.view("hb4.blsx#Broken", function Broken() {
    return (parent, before) => {
      const p = new El("p");
      p.appendChild(new Text("recovered!"));
      return $.close(p, p, parent, before);
    };
  });
  const res = $hot.apply();
  assert.equal(res.ok, true);
  assert.equal(res.applied, 1);
  assert.equal(root.textContent, "recovered!");
  stop();
});

test("hydrated fragment-returning view inserts start/end markers and hot-reloads in place", () => {
  const { El, Text } = setupDom();
  const root = new El("div");
  const s1 = new El("span");
  s1.appendChild(new Text("v1"));
  const s2 = new El("span");
  s2.appendChild(new Text("0"));
  root.appendChild(s1);
  root.appendChild(s2);

  let sig;
  const reg = (ver) => $hot.view("hb5.blsx#Frag", function Frag() {
    sig = $hot.signal("n", () => 0, "i32");
    return [
      (parent, before) => {
        const cur = $.nextNode();
        const el = cur ?? new El("span");
        if (!cur) el.appendChild(new Text(ver));
        return $.close(el, el, parent, before);
      },
      (parent, before) => {
        const cur = $.nextNode();
        const el = cur ?? new El("span");
        const t = $.textIn(el);
        $.render(() => $.text(t, sig.get()));
        return $.close(el, el, parent, before);
      },
    ];
  });

  const Frag = reg("v1");
  const stop = $.hydrateIn(root, Frag, {}, {}, () => {});
  sig.set(7);
  assert.equal(root.textContent, "v17");

  reg("v2");
  const res = $hot.apply();
  assert.equal(res.applied, 1);
  assert.equal(root.textContent, "v27");
  stop();
});

test("bound input does not clobber reactive value when signal type resets", () => {
  const { El } = setupDom();
  const root = new El("div");

  let sig;
  const makeView = (type, init) => $hot.view("hb6.blsx#Bound", function Bound() {
    sig = $hot.signal("val", () => init, type);
    return (parent, before) => {
      const inp = new El("input", { id: "b-inp", value: "" });
      $.render(() => { inp.value = String(sig.get()); });
      return $.close(inp, inp, parent, before);
    };
  });

  const Bound = makeView("str", "hello");
  const stop = $.renderTo(root, Bound, {}, {});
  sig.set("typed");
  assert.equal(root.childNodes.find((n) => n.nodeType === 1).value, "typed");

  // Type changes str -> i32: signal resets to 42 and input must show "42", not "typed"
  makeView("i32", 42);
  assert.equal($hot.apply().applied, 1);
  assert.equal(root.childNodes.find((n) => n.nodeType === 1).value, "42");
  stop();
});

test("200 hot edits keep exactly 1 active effect, timer, and subscription (no doubling or leaks)", () => {
  const { El, Text } = setupDom();
  const root = new El("div");

  const activeTimers = new Set();
  const subscribers = new Set();
  let fxRuns = 0;
  let subEvents = 0;
  let timerIdSeq = 0;

  let tick;
  const makeView = (ver) => $hot.view("hb7.blsx#Sub", function Sub() {
    tick = $hot.signal("tick", () => 0, "i32");
    $.effect(() => {
      tick.get();
      fxRuns++;
      const tid = ++timerIdSeq;
      activeTimers.add(tid);
      $.adopt(() => activeTimers.delete(tid));
      const fn = () => { subEvents++; };
      subscribers.add(fn);
      $.adopt(() => subscribers.delete(fn));
    });
    return (parent, before) => {
      const p = new El("p");
      p.appendChild(new Text("v" + ver));
      return $.close(p, p, parent, before);
    };
  });

  const Sub = makeView(0);
  const stop = $.renderTo(root, Sub, {}, {});
  assert.equal(activeTimers.size, 1);
  assert.equal(subscribers.size, 1);

  for (let i = 1; i <= 200; i++) {
    makeView(i);
    assert.equal($hot.apply().applied, 1);
  }

  assert.equal(root.textContent, "v200");
  assert.equal(activeTimers.size, 1);
  assert.equal(subscribers.size, 1);

  fxRuns = 0;
  subEvents = 0;
  tick.set(1);
  for (const fn of subscribers) fn();
  assert.equal(fxRuns, 1);
  assert.equal(subEvents, 1);
  assert.equal(activeTimers.size, 1);
  assert.equal(subscribers.size, 1);

  stop();
  assert.equal(activeTimers.size, 0);
  assert.equal(subscribers.size, 0);
});

