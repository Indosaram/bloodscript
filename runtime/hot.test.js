import { test } from "node:test";
import assert from "node:assert/strict";
import * as $ from "./ui.js";
import * as $hot from "./hot.js";

function setupDom() {
  const doc = {
    activeElement: null,
    listeners: new Map(),
    createComment(data = "") { return new Comment(data); },
    createTextNode(data = "") { return new Text(data); },
    createDocumentFragment() { return new Fragment(); },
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
      }
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    removeAttribute(k) { this.attrs.delete(k); }
    focus() { doc.activeElement = this; }
    setSelectionRange(start, end, dir = "none") {
      this.selectionStart = start;
      this.selectionEnd = end;
      this.selectionDirection = dir;
    }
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

  class Text extends Node {
    constructor(data) { super(3); this.data = String(data); }
  }

  class Comment extends Node {
    constructor(data) { super(8); this.data = String(data); }
  }

  class Fragment extends Node {
    constructor() { super(11); }
  }

  globalThis.document = doc;
  return { doc, El, Text, Comment, Fragment };
}

function elText(El, tag, renderFn) {
  return (parent, before) => {
    const node = new El(tag);
    const t = $.textIn(node);
    $.render(() => $.text(t, renderFn()));
    return $.close(node, node, parent, before);
  };
}

test("view returns a stable wrapper, runs newest f, and only marks changed when text or module says so", () => {
  const { El } = setupDom();
  const root = new El("div");
  let runs = 0;

  const v1 = $hot.view("m1.blsx#Greet", function Greet(ctx, props) {
    runs++;
    return elText(El, "p", () => "hi " + props.name);
  });
  $hot.module("m1.blsx", { onlyViews: true });

  const stop = $.renderTo(root, v1, {}, { name: "Ada" });
  assert.equal(root.textContent, "hi Ada");
  assert.equal(runs, 1);

  // Re-registering identical text with onlyViews: true does not trigger re-render.
  const v1Again = $hot.view("m1.blsx#Greet", function Greet(ctx, props) {
    runs++;
    return elText(El, "p", () => "hi " + props.name);
  });
  $hot.module("m1.blsx", { onlyViews: true });
  assert.equal(v1Again, v1);
  assert.equal($hot.apply().applied, 0);
  assert.equal(runs, 1);

  // Re-registering changed text marks it changed and updates in place.
  const v2 = $hot.view("m1.blsx#Greet", function Greet(ctx, props) {
    runs++;
    return elText(El, "p", () => "hello " + props.name + "!");
  });
  assert.equal(v2, v1);
  const res = $hot.apply();
  assert.equal(res.ok, true);
  assert.equal(res.applied, 1);
  assert.equal(root.textContent, "hello Ada!");
  assert.equal(runs, 2);

  // Module with onlyViews: false forces its views to re-render even with identical function text.
  let prefix = "v2:";
  const sameFn = (p) => function Greet(ctx, props) {
    runs++;
    return elText(El, "p", () => p + props.name);
  };
  $hot.view("m1b.blsx#Greet", sameFn(prefix));
  $hot.module("m1b.blsx", { onlyViews: false });
  const root2 = new El("div");
  const stop2 = $.renderTo(root2, $hot.view("m1b.blsx#Greet", sameFn(prefix)), {}, { name: "Lin" });
  assert.equal(root2.textContent, "v2:Lin");

  prefix = "v3:";
  $hot.view("m1b.blsx#Greet", sameFn(prefix));
  $hot.module("m1b.blsx", { onlyViews: false });
  assert.equal($hot.apply(["m1b.blsx"]).applied, 1);
  assert.equal(root2.textContent, "v3:Lin");

  stop();
  stop2();
});

test("signals restore when name and type match, skip init, preserve falsy values, and reset on type change", () => {
  const { El } = setupDom();
  const root = new El("div");
  let countSig, flagSig, labelSig, dup2Sig;
  let initCalls = 0;

  const Counter = $hot.view("m2.blsx#Counter", function Counter(ctx, props) {
    countSig = $hot.signal("count", () => { initCalls++; return 1; }, "i32");
    flagSig = $hot.signal("flag", () => true, "bool");
    labelSig = $hot.signal("label", () => "init", "str");
    dup2Sig = $hot.signal("count#2", () => 10, "i32");
    return elText(El, "span", () => `${countSig.get()}|${flagSig.get()}|${labelSig.get()}|${dup2Sig.get()}|${props.step}`);
  });

  const step = $.signal(5);
  const stop = $.renderTo(root, Counter, { tag: "c" }, { get step() { return step.get(); } });
  assert.equal(root.textContent, "1|true|init|10|5");
  assert.equal(initCalls, 1);

  // Mutate signals including falsy values (0, false, "").
  countSig.set(0);
  flagSig.set(false);
  labelSig.set("");
  dup2Sig.set(99);
  assert.equal(root.textContent, "0|false||99|5");

  // Hot reload: count, flag, count#2 keep type; label changes type str -> i32; new signal added.
  let extraSig;
  $hot.view("m2.blsx#Counter", function Counter(ctx, props) {
    countSig = $hot.signal("count", () => { initCalls++; return 1; }, "i32");
    flagSig = $hot.signal("flag", () => true, "bool");
    labelSig = $hot.signal("label", () => 42, "i32");
    dup2Sig = $hot.signal("count#2", () => 10, "i32");
    extraSig = $hot.signal("extra", () => "new", "str");
    return elText(El, "span", () => `v2:${countSig.get()}|${flagSig.get()}|${labelSig.get()}|${dup2Sig.get()}|${extraSig.get()}|${props.step}`);
  });

  assert.equal($hot.apply(["m2.blsx#Counter"]).applied, 1);
  assert.equal(initCalls, 1, "restored signal must not re-run init thunk");
  assert.equal(root.textContent, "v2:0|false|42|99|new|5");

  // Reactive props still update after hot reload.
  step.set(7);
  assert.equal(root.textContent, "v2:0|false|42|99|new|7");
  stop();
});

test("outermost changed view renders first, child renders once with restored state, and sibling positions match", () => {
  const { El } = setupDom();
  const root = new El("div");
  let parentRuns = 0, childRuns = 0;
  const childSigs = [];

  const Child = $hot.view("m3.blsx#Child", function Child(ctx, props) {
    childRuns++;
    const n = $hot.signal("n", () => props.start, "i32");
    childSigs.push(n);
    return elText(El, "em", () => `${props.label}:${n.get()}`);
  });

  const Parent = $hot.view("m3.blsx#Parent", function Parent(ctx, props) {
    parentRuns++;
    const title = $hot.signal("title", () => "P1", "str");
    return (parent, before) => {
      const div = new El("div");
      const h = new El("h1");
      const t = $.textIn(h);
      $.render(() => $.text(t, title.get()));
      div.appendChild(h);
      const s1 = document.createComment("["), e1 = document.createComment("]");
      div.appendChild(s1); div.appendChild(e1);
      $.mount(div, s1, Child(ctx, { label: "A", start: 1 }));
      const s2 = document.createComment("["), e2 = document.createComment("]");
      div.appendChild(s2); div.appendChild(e2);
      $.mount(div, s2, Child(ctx, { label: "B", start: 2 }));
      return $.close(div, div, parent, before);
    };
  });

  const stop = $.renderTo(root, Parent, {}, {});
  assert.equal(root.textContent, "P1A:1B:2");
  childSigs[0].set(100);
  childSigs[1].set(200);
  assert.equal(root.textContent, "P1A:100B:200");

  // Both Parent and Child change at the same time.
  parentRuns = childRuns = 0;
  $hot.view("m3.blsx#Child", function Child(ctx, props) {
    childRuns++;
    const n = $hot.signal("n", () => props.start, "i32");
    return elText(El, "em", () => `[${props.label}=${n.get()}]`);
  });
  $hot.view("m3.blsx#Parent", function Parent(ctx, props) {
    parentRuns++;
    const title = $hot.signal("title", () => "P2", "str");
    return (parent, before) => {
      const div = new El("div");
      const h = new El("h1");
      const t = $.textIn(h);
      $.render(() => $.text(t, title.get() + "!"));
      div.appendChild(h);
      const s1 = document.createComment("["), e1 = document.createComment("]");
      div.appendChild(s1); div.appendChild(e1);
      $.mount(div, s1, Child(ctx, { label: "A", start: 1 }));
      const s2 = document.createComment("["), e2 = document.createComment("]");
      div.appendChild(s2); div.appendChild(e2);
      $.mount(div, s2, Child(ctx, { label: "B", start: 2 }));
      return $.close(div, div, parent, before);
    };
  });

  const res = $hot.apply();
  assert.equal(res.ok, true);
  assert.equal(parentRuns, 1);
  assert.equal(childRuns, 2, "each child renders once via parent, not a second time");
  assert.equal(root.textContent, "P1![A=100][B=200]");
  stop();
});

test("views inside <For> match by key on parent hot reload and survive subsequent list moves/removals", () => {
  const { El } = setupDom();
  const root = new El("div");
  const rowSignals = new Map();

  const Row = $hot.view("m4.blsx#Row", function Row(ctx, props) {
    const clicks = $hot.signal("clicks", () => 0, "i32");
    rowSignals.set(props.id, clicks);
    return elText(El, "li", () => `${props.id}:${clicks.get()}`);
  });

  const items = $.signal([{ id: "a" }, { id: "b" }, { id: "c" }]);
  const List = $hot.view("m4.blsx#List", function List(ctx, props) {
    return (parent, before) => {
      const ul = new El("ul");
      $hot.each(ul, null, () => items.get(), (x) => x.id, (item) => Row(ctx, { id: item.get().id }), true);
      return $.close(ul, ul, parent, before);
    };
  });

  const stop = $.renderTo(root, List, {}, {});
  assert.equal(root.textContent, "a:0b:0c:0");
  rowSignals.get("a").set(11);
  rowSignals.get("b").set(22);
  rowSignals.get("c").set(33);
  assert.equal(root.textContent, "a:11b:22c:33");

  // Reorder and prepend a new item inside the updated List view: b and a must keep 22 and 11 by key!
  const reordered = $.signal([{ id: "z" }, { id: "c" }, { id: "a" }]);
  $hot.view("m4.blsx#List", function List(ctx, props) {
    return (parent, before) => {
      const ul = new El("ul");
      $hot.each(ul, null, () => reordered.get(), (x) => x.id, (item) => Row(ctx, { id: item.get().id }), true);
      return $.close(ul, ul, parent, before);
    };
  });
  assert.equal($hot.apply().applied, 1);
  assert.equal(root.textContent, "z:0c:33a:11");

  // Hot-reload Row itself in place, then mutate the <For> list to verify ui.js row anchors stayed valid.
  $hot.view("m4.blsx#Row", function Row(ctx, props) {
    const clicks = $hot.signal("clicks", () => 0, "i32");
    return elText(El, "li", () => `(${props.id}=${clicks.get()})`);
  });
  assert.equal($hot.apply().applied, 3);
  assert.equal(root.textContent, "(z=0)(c=33)(a=11)");

  // Move and remove rows after Row hot-reloaded.
  reordered.set([{ id: "a" }, { id: "z" }]);
  assert.equal(root.textContent, "(a=11)(z=0)");
  reordered.set([]);
  assert.equal(root.textContent, "");
  stop();
});

test("dynamically mounted child inside <Show> preserves signals when parent hot-reloads", () => {
  const { El } = setupDom();
  const root = new El("div");
  const open = $.signal(false);
  let childSig;

  const Panel = $hot.view("m5.blsx#Panel", function Panel() {
    childSig = $hot.signal("v", () => 1, "i32");
    return elText(El, "p", () => "panel:" + childSig.get());
  });

  const Shell = $hot.view("m5.blsx#Shell", function Shell(ctx) {
    return (parent, before) => {
      const div = new El("div");
      const s = document.createComment("["), e = document.createComment("]");
      div.appendChild(s); div.appendChild(e);
      $.show(div, s, () => open.get(), (p, b) => Panel(ctx, {})(p, b));
      return $.close(div, div, parent, before);
    };
  });

  const stop = $.renderTo(root, Shell, {}, {});
  assert.equal(root.textContent, "");

  // Toggle Show on AFTER initial render.
  open.set(true);
  assert.equal(root.textContent, "panel:1");
  childSig.set(77);
  assert.equal(root.textContent, "panel:77");

  // Hot-reload Shell: Panel must be recognized as a child of Shell and keep 77.
  $hot.view("m5.blsx#Shell", function Shell(ctx) {
    return (parent, before) => {
      const div = new El("div");
      const h = new El("span");
      h.appendChild(document.createTextNode("hdr:"));
      div.appendChild(h);
      const s = document.createComment("["), e = document.createComment("]");
      div.appendChild(s); div.appendChild(e);
      $.show(div, s, () => open.get(), (p, b) => Panel(ctx, {})(p, b));
      return $.close(div, div, parent, before);
    };
  });
  assert.equal($hot.apply().applied, 1);
  assert.equal(root.textContent, "hdr:panel:77");
  stop();
});

test("focus, selection, scroll, and typed input text are preserved when elements stay in place", () => {
  const { doc, El } = setupDom();
  const root = new El("div");

  const Form = $hot.view("m6.blsx#Form", function Form() {
    return (parent, before) => {
      const wrap = new El("div");
      const h = new El("h2");
      h.appendChild(document.createTextNode("v1"));
      const inp = new El("input", { type: "text", value: "orig" });
      const untouched = new El("input", { type: "text", value: "orig" });
      const chk = new El("input", { type: "checkbox", checked: false });
      const box = new El("div");
      wrap.appendChild(h);
      wrap.appendChild(inp);
      wrap.appendChild(untouched);
      wrap.appendChild(chk);
      wrap.appendChild(box);
      return $.close(wrap, wrap, parent, before);
    };
  });
  const stop = $.renderTo(root, Form, {}, {});

  const oldWrap = root.childNodes.find((n) => n.nodeType === 1);
  const [, oldInp, , oldChk, oldBox] = oldWrap.childNodes;
  oldInp.value = "typed text";
  oldInp.focus();
  oldInp.setSelectionRange(2, 5, "forward");
  oldChk.checked = true;
  oldBox.scrollTop = 120;
  oldBox.scrollLeft = 35;

  // Hot reload with new heading and new default value.
  $hot.view("m6.blsx#Form", function Form() {
    return (parent, before) => {
      const wrap = new El("div");
      const h = new El("h2");
      h.appendChild(document.createTextNode("v2"));
      const inp = new El("input", { type: "text", value: "updated" });
      const untouched = new El("input", { type: "text", value: "updated" });
      const chk = new El("input", { type: "checkbox", checked: false });
      const box = new El("div");
      wrap.appendChild(h);
      wrap.appendChild(inp);
      wrap.appendChild(untouched);
      wrap.appendChild(chk);
      wrap.appendChild(box);
      return $.close(wrap, wrap, parent, before);
    };
  });
  assert.equal($hot.apply().applied, 1);

  const newWrap = root.childNodes.find((n) => n.nodeType === 1);
  assert.notEqual(newWrap, oldWrap);
  const [newH, newInp, newUntouched, newChk, newBox] = newWrap.childNodes;
  assert.equal(newH.textContent, "v2");
  assert.equal(newInp.value, "typed text");
  assert.equal(doc.activeElement, newInp);
  assert.equal(newInp.selectionStart, 2);
  assert.equal(newInp.selectionEnd, 5);
  assert.equal(newInp.selectionDirection, "forward");
  assert.equal(newUntouched.value, "updated", "untouched input adopts new default");
  assert.equal(newChk.checked, true);
  assert.equal(newBox.scrollTop, 120);
  assert.equal(newBox.scrollLeft, 35);

  // Replace the focused input with a <p>: focus must not land on <p>.
  $hot.view("m6.blsx#Form", function Form() {
    return (parent, before) => {
      const wrap = new El("div");
      wrap.appendChild(new El("h2"));
      wrap.appendChild(new El("p"));
      return $.close(wrap, wrap, parent, before);
    };
  });
  assert.equal($hot.apply().applied, 1);
  assert.equal(doc.activeElement, null);
  stop();
});

test("when a new version throws, the old page stays live, the error is reported, and a later fix recovers", () => {
  const { El } = setupDom();
  const root = new El("div");
  const reported = [];
  $hot.setErrorHandler((err, id) => reported.push({ id, msg: err.message }));

  let sig;
  const Buggy = $hot.view("m7.blsx#Buggy", function Buggy() {
    sig = $hot.signal("n", () => 1, "i32");
    return elText(El, "p", () => "ok:" + sig.get());
  });

  const stop = $.renderTo(root, Buggy, {}, {});
  sig.set(5);
  assert.equal(root.textContent, "ok:5");

  // Broken version throws inside render/effect.
  $hot.view("m7.blsx#Buggy", function Buggy() {
    const n = $hot.signal("n", () => 1, "i32");
    $.effect(() => { throw new Error("boom in effect " + n.get()); });
    return elText(El, "p", () => "broken:" + n.get());
  });

  const bad = $hot.apply();
  assert.equal(bad.ok, false);
  assert.equal(bad.applied, 0);
  assert.equal(bad.errors.length, 1);
  assert.deepEqual(reported, [{ id: "m7.blsx#Buggy", msg: "boom in effect 5" }]);

  // Old DOM and old reactivity are still completely intact!
  assert.equal(root.textContent, "ok:5");
  sig.set(9);
  assert.equal(root.textContent, "ok:9");

  // Subsequent fixed version applies cleanly and gets the latest signal value (9).
  $hot.view("m7.blsx#Buggy", function Buggy() {
    sig = $hot.signal("n", () => 1, "i32");
    return elText(El, "p", () => "fixed:" + sig.get());
  });
  const good = $hot.apply();
  assert.equal(good.ok, true);
  assert.equal(good.applied, 1);
  assert.equal(root.textContent, "fixed:9");
  stop();
});

test("unmounted views are removed from tracking and old effects are disposed on hot reload", () => {
  const { El } = setupDom();
  const root = new El("div");
  const cleanups = [];
  let runs = 0;

  const Live = $hot.view("m8.blsx#Live", function Live() {
    runs++;
    $.adopt(() => cleanups.push("v1"));
    return elText(El, "span", () => "v1");
  });

  const stop = $.renderTo(root, Live, {}, {});
  assert.equal(runs, 1);

  $hot.view("m8.blsx#Live", function Live() {
    runs++;
    $.adopt(() => cleanups.push("v2"));
    return elText(El, "span", () => "v2");
  });
  assert.equal($hot.apply().applied, 1);
  assert.deepEqual(cleanups, ["v1"]);
  assert.equal(runs, 2);

  stop();
  assert.deepEqual(cleanups, ["v1", "v2"]);

  // After stop(), hot-reloading the view does nothing (zero live instances).
  $hot.view("m8.blsx#Live", function Live() {
    runs++;
    return elText(El, "span", () => "v3");
  });
  assert.equal($hot.apply().applied, 0);
  assert.equal(runs, 2);
});

test("recursive self-nested view reloads outermost-first once and preserves signals at every depth", () => {
  const { El } = setupDom();
  const root = new El("div");
  const sigs = [];
  let runs = 0;

  const Tree = $hot.view("m9.blsx#Tree", function (ctx, props) {
    runs++;
    const tag = $hot.signal("tag", () => "d" + props.depth, "str");
    sigs.push(tag);
    return (parent, before) => {
      const div = new El("div");
      const span = new El("span");
      const t = $.textIn(span);
      $.render(() => $.text(t, tag.get()));
      div.appendChild(span);
      if (props.depth > 0) {
        const s = document.createComment("["), e = document.createComment("]");
        div.appendChild(s); div.appendChild(e);
        $.mount(div, s, Tree(ctx, { depth: props.depth - 1 }));
      }
      return $.close(div, div, parent, before);
    };
  });

  const stop = $.renderTo(root, Tree, {}, { depth: 2 });
  assert.equal(root.textContent, "d2d1d0");
  sigs[0].set("R2");
  sigs[1].set("R1");
  sigs[2].set("R0");
  assert.equal(root.textContent, "R2R1R0");

  runs = 0;
  $hot.view("m9.blsx#Tree", function (ctx, props) {
    runs++;
    const tag = $hot.signal("tag", () => "x" + props.depth, "str");
    return (parent, before) => {
      const div = new El("div");
      const span = new El("span");
      const t = $.textIn(span);
      $.render(() => $.text(t, "[" + tag.get() + "]"));
      div.appendChild(span);
      if (props.depth > 0) {
        const s = document.createComment("["), e = document.createComment("]");
        div.appendChild(s); div.appendChild(e);
        $.mount(div, s, Tree(ctx, { depth: props.depth - 1 }));
      }
      return $.close(div, div, parent, before);
    };
  });

  const res = $hot.apply();
  assert.equal(res.ok, true);
  assert.equal(res.applied, 1, "only outermost Tree instance is directly reloaded");
  assert.equal(runs, 3, "each of the 3 levels renders once, not twice");
  assert.equal(root.textContent, "[R2][R1][R0]");
  stop();
});

test("when a parent throws and rolls back, a changed child under it does not partially apply", () => {
  const { El } = setupDom();
  const root = new El("div");
  const errors = [];
  $hot.setErrorHandler((err, id) => errors.push(id));

  let childRuns = 0;
  const Leaf = $hot.view("m10.blsx#Leaf", function Leaf() {
    childRuns++;
    return elText(El, "span", () => "leaf-v1");
  });
  const Outer = $hot.view("m10.blsx#Outer", function Outer(ctx) {
    return (parent, before) => {
      const div = new El("div");
      const s = document.createComment("["), e = document.createComment("]");
      div.appendChild(s); div.appendChild(e);
      $.mount(div, s, Leaf(ctx, {}));
      return $.close(div, div, parent, before);
    };
  });

  const stop = $.renderTo(root, Outer, {}, {});
  assert.equal(root.textContent, "leaf-v1");
  childRuns = 0;

  $hot.view("m10.blsx#Leaf", function Leaf() {
    childRuns++;
    return elText(El, "span", () => "leaf-v2");
  });
  $hot.view("m10.blsx#Outer", function Outer() {
    throw new Error("outer failed");
  });

  const res = $hot.apply();
  assert.equal(res.ok, false);
  assert.equal(res.applied, 0);
  assert.deepEqual(errors, ["m10.blsx#Outer"]);
  assert.equal(childRuns, 0);
  assert.equal(root.textContent, "leaf-v1");
  stop();
});

test("selective apply(ids) only applies requested views and leaves others pending", () => {
  const { El } = setupDom();
  const r1 = new El("div"), r2 = new El("div");

  const A = $hot.view("m11a.blsx#A", function A() { return elText(El, "p", () => "A1"); });
  const B = $hot.view("m11b.blsx#B", function B() { return elText(El, "p", () => "B1"); });
  const s1 = $.renderTo(r1, A, {}, {});
  const s2 = $.renderTo(r2, B, {}, {});

  $hot.view("m11a.blsx#A", function A() { return elText(El, "p", () => "A2"); });
  $hot.view("m11b.blsx#B", function B() { return elText(El, "p", () => "B2"); });

  assert.equal($hot.apply(["m11a.blsx#A"]).applied, 1);
  assert.equal(r1.textContent, "A2");
  assert.equal(r2.textContent, "B1");

  assert.equal($hot.apply().applied, 1);
  assert.equal(r2.textContent, "B2");
  s1();
  s2();
});

test("cyclic views use stable wrappers so updating one view updates calls from an unchanged caller", () => {
  const { El } = setupDom();
  const root = new El("div");

  const A = $hot.view("m12a.blsx#A", function A(ctx, props) {
    return (parent, before) => {
      const div = new El("div");
      div.appendChild(document.createTextNode("A1("));
      if (props.n > 0) {
        const s = document.createComment("["), e = document.createComment("]");
        div.appendChild(s); div.appendChild(e);
        $.mount(div, s, B(ctx, { n: props.n - 1 }));
      }
      div.appendChild(document.createTextNode(")"));
      return $.close(div, div, parent, before);
    };
  });
  const B = $hot.view("m12b.blsx#B", function B(ctx, props) {
    return (parent, before) => {
      const div = new El("div");
      div.appendChild(document.createTextNode("B("));
      if (props.n > 0) {
        const s = document.createComment("["), e = document.createComment("]");
        div.appendChild(s); div.appendChild(e);
        $.mount(div, s, A(ctx, { n: props.n - 1 }));
      }
      div.appendChild(document.createTextNode(")"));
      return $.close(div, div, parent, before);
    };
  });

  const stop = $.renderTo(root, A, {}, { n: 2 });
  assert.equal(root.textContent, "A1(B(A1()))");

  // Only A changes; B keeps its original reference to A's stable wrapper.
  $hot.view("m12a.blsx#A", function A(ctx, props) {
    return (parent, before) => {
      const div = new El("div");
      div.appendChild(document.createTextNode("A2("));
      if (props.n > 0) {
        const s = document.createComment("["), e = document.createComment("]");
        div.appendChild(s); div.appendChild(e);
        $.mount(div, s, B(ctx, { n: props.n - 1 }));
      }
      div.appendChild(document.createTextNode(")"));
      return $.close(div, div, parent, before);
    };
  });
  assert.equal($hot.apply().applied, 1);
  assert.equal(root.textContent, "A2(B(A2()))");
  stop();
});
