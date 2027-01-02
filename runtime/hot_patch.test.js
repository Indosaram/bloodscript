import { test } from "node:test";
import assert from "node:assert/strict";
import * as $ from "./index.js";
import * as $hot from "./hot.js";

// Minimal DOM supporting <template> HTML parsing (elements, attributes, text, <!--[...]--> comments)
// for testing $hot in-place DOM patching and child reuse under both Node and Bun.
function setupDom() {
  const doc = {
    activeElement: null,
    listeners: new Map(),
    createComment(data = "") { return new Comment(data); },
    createTextNode(data = "") { return new Text(data); },
    createDocumentFragment() { return new Fragment(); },
    createElement(tag) {
      if (tag.toLowerCase() === "template") return new TemplateEl();
      return new El(tag);
    },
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
    constructor(tag) {
      super(1);
      this.tagName = tag.toUpperCase();
      this.localName = tag.toLowerCase();
      this.namespaceURI = "http://www.w3.org/1999/xhtml";
      this._attrs = new Map();
      this.listeners = new Map();
      this.scrollTop = 0;
      this.scrollLeft = 0;
      if (this.localName === "input" || this.localName === "textarea") {
        this.type = "text";
        this.defaultValue = "";
        this.value = "";
        this.selectionStart = null;
        this.selectionEnd = null;
        this.selectionDirection = "none";
      }
    }
    get id() { return this._attrs.get("id") ?? ""; }
    set id(v) { this.setAttribute("id", v); }
    get attributes() {
      return [...this._attrs.entries()].map(([name, value]) => ({ name, value }));
    }
    hasAttribute(k) { return this._attrs.has(k); }
    setAttribute(k, v) {
      this._attrs.set(k, String(v));
      if (k === "type" && this.localName === "input") this.type = String(v);
    }
    getAttribute(k) { return this._attrs.has(k) ? this._attrs.get(k) : null; }
    removeAttribute(k) { this._attrs.delete(k); }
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
    cloneNode(deep = false) {
      const c = new El(this.localName);
      for (const [k, v] of this._attrs) c.setAttribute(k, v);
      if (deep) {
        for (const ch of this.childNodes) c.appendChild(ch.cloneNode(true));
      }
      return c;
    }
  }

  class Text extends Node {
    constructor(data = "") { super(3); this.data = String(data); }
    cloneNode() { return new Text(this.data); }
  }

  class Comment extends Node {
    constructor(data = "") { super(8); this.data = String(data); }
    cloneNode() { return new Comment(this.data); }
  }

  class Fragment extends Node {
    constructor() { super(11); }
    cloneNode(deep = false) {
      const f = new Fragment();
      if (deep) for (const ch of this.childNodes) f.appendChild(ch.cloneNode(true));
      return f;
    }
  }

  function parseHtmlInto(frag, html) {
    const stack = [frag];
    let i = 0;
    const n = html.length;
    while (i < n) {
      if (html.startsWith("<!--", i)) {
        const endIdx = html.indexOf("-->", i + 4);
        const data = endIdx < 0 ? html.slice(i + 4) : html.slice(i + 4, endIdx);
        stack[stack.length - 1].appendChild(new Comment(data));
        i = endIdx < 0 ? n : endIdx + 3;
      } else if (html.startsWith("</", i)) {
        const endIdx = html.indexOf(">", i + 2);
        if (stack.length > 1) stack.pop();
        i = endIdx < 0 ? n : endIdx + 1;
      } else if (html[i] === "<") {
        const endIdx = html.indexOf(">", i + 1);
        const raw = html.slice(i + 1, endIdx).trim();
        const selfClose = raw.endsWith("/");
        const body = selfClose ? raw.slice(0, -1).trim() : raw;
        const space = body.search(/\s/);
        const tag = space < 0 ? body : body.slice(0, space);
        const el = new El(tag);
        if (space >= 0) {
          const attrStr = body.slice(space + 1);
          const re = /([a-zA-Z0-9_:-]+)(?:="([^"]*)")?/g;
          let m;
          while ((m = re.exec(attrStr))) el.setAttribute(m[1], m[2] ?? "");
        }
        stack[stack.length - 1].appendChild(el);
        const isVoid = selfClose || /^(input|br|hr|img|meta|link)$/.test(tag.toLowerCase());
        if (!isVoid) stack.push(el);
        i = endIdx + 1;
      } else {
        const nextTag = html.indexOf("<", i);
        const text = nextTag < 0 ? html.slice(i) : html.slice(i, nextTag);
        if (text.length) stack[stack.length - 1].appendChild(new Text(text));
        i = nextTag < 0 ? n : nextTag;
      }
    }
  }

  class TemplateEl extends El {
    constructor() {
      super("template");
      this.content = new Fragment();
    }
    set innerHTML(html) {
      for (const c of this.content.childNodes) c.parentNode = null;
      this.content.childNodes = [];
      parseHtmlInto(this.content, String(html));
    }
  }

  const prevDoc = globalThis.document;
  globalThis.document = doc;
  const host = new El("div");
  return {
    doc,
    host,
    restore() { globalThis.document = prevDoc; },
  };
}

function mount(viewFn, host, props = {}) {
  let stop;
  $.scope((s) => {
    stop = () => $.dispose(s);
    $.put(viewFn({}, props), { parent: host, before: null });
  });
  return stop;
}

test("1. in-place patch preserves root element identity, updates text/attrs, removes stale attrs", () => {
  const { host, restore } = setupDom();
  try {
    let setCount;
    const makeV = (title, cls, extraAttr) =>
      $hot.view("p1.blsx#App", () => {
        const count = $hot.signal("count", () => 0, "i32");
        setCount = (v) => count.set(v);
        const tpl = $.template(
          `<section id="root" class="${cls}"${extraAttr ? ` data-old="1"` : ""}><h3>${title}</h3><span id="c"> </span></section>`,
          true,
        );
        return (parent, before) => {
          const el = $hot.open(tpl);
          const sp = el.firstChild.nextSibling;
          const t = $.textIn(sp);
          $.render(() => $.text(t, String(count.get())));
          return $hot.close(el, el, parent, before);
        };
      });

    const App = makeV("v1", "a", true);
    const stop = mount(App, host);
    const rootBefore = host.childNodes.find((n) => n.nodeType === 1);
    const h3Before = rootBefore.firstChild;
    setCount(7);
    assert.equal(rootBefore.textContent, "v17");
    assert.equal(rootBefore.getAttribute("data-old"), "1");

    makeV("v2", "b", false);
    const res = $hot.apply();
    assert.equal(res.applied, 1);
    const rootAfter = host.childNodes.find((n) => n.nodeType === 1);
    assert.strictEqual(rootAfter, rootBefore, "root element must be patched in place");
    assert.strictEqual(rootAfter.firstChild, h3Before, "static child element must stay in place");
    assert.equal(rootAfter.getAttribute("class"), "b");
    assert.equal(rootAfter.getAttribute("data-old"), null, "stale attribute must be removed");
    assert.equal(rootAfter.textContent, "v27", "signal value preserved and text updated");
    stop();
  } finally {
      restore();
  }
});

test("2. $hot.mount reuses child instance and DOM in place when propKey matches", () => {
  const { host, restore } = setupDom();
  try {
    let childRenders = 0;
    let childEffects = 0;
    let childCleanups = 0;
    let bumpChild;

    const Child = $hot.view("p2.blsx#Child", (_ctx, props) => {
      childRenders++;
      const n = $hot.signal("n", () => 10, "i32");
      bumpChild = () => n.set(n.get() + 1);
      $.effect(() => {
        childEffects++;
        $.adopt(() => { childCleanups++; });
      });
      const tpl = $.template(`<div id="child"> </div>`, true);
      return (parent, before) => {
        const el = $hot.open(tpl);
        const t = $.textIn(el);
        $.render(() => $.text(t, `${props.depth}:${n.get()}`));
        return $hot.close(el, el, parent, before);
      };
    });

    const makeParent = (ver) =>
      $hot.view("p2.blsx#Parent", (ctx, props) => {
        const tpl = $.template(`<section><h3>${ver}</h3><!--[--><!--]--></section>`, true);
        return (parent, before) => {
          const el = $hot.open(tpl);
          const slot = el.firstChild.nextSibling;
          $hot.mount(
            null,
            slot,
            () => {
              const d = $.derived(() => props.depth + 1);
              return $.partFn(() => Child(ctx, { get depth() { return d.get(); } }));
            },
            "p2.blsx#Child|depth=(add p:depth 1)",
          );
          return $hot.close(el, el, parent, before);
        };
      });

    const depthSig = $.signal(0);
    const Parent = makeParent("v1");
    const stop = mount(Parent, host, { get depth() { return depthSig.get(); } });

    const rootBefore = host.childNodes.find((n) => n.nodeType === 1);
    const childBefore = rootBefore.childNodes.find((n) => n.nodeType === 1 && n.id === "child");
    bumpChild();
    assert.equal(childRenders, 1);
    assert.equal(childEffects, 1);
    assert.equal(childCleanups, 0);
    assert.equal(childBefore.textContent, "1:11");

    // Edit parent only; child propKey is identical -> child must be reused without re-render or effect re-run
    makeParent("v2");
    $hot.apply();

    const rootAfter = host.childNodes.find((n) => n.nodeType === 1);
    const childAfter = rootAfter.childNodes.find((n) => n.nodeType === 1 && n.id === "child");
    assert.strictEqual(rootAfter, rootBefore);
    assert.strictEqual(childAfter, childBefore, "child DOM must be reused in place");
    assert.equal(childRenders, 1, "reused child must not re-run");
    assert.equal(childEffects, 1, "reused child effect must not re-run");
    assert.equal(childCleanups, 0, "reused child cleanup must not run");
    assert.equal(rootAfter.firstChild.textContent, "v2");
    assert.equal(childAfter.textContent, "1:11");

    // Reactive prop from parent $props must still update the reused child
    depthSig.set(5);
    assert.equal(childAfter.textContent, "6:11");

    stop();
    assert.equal(childCleanups, 1, "cleanup runs once on final unmount");
  } finally {
      restore();
  }
});

test("an element's only child view goes away when the new code leaves the element empty", () => {
  const { host, restore } = setupDom();
  try {
    let cleanups = 0;
    const Child = $hot.view("only.blsx#Child", () => {
      $.adopt(() => { cleanups++; });
      const tpl = $.template("<em>child</em>", true);
      return (parent, before) => {
        const el = $hot.open(tpl);
        return $hot.close(el, el, parent, before);
      };
    });
    const parentView = (withChild) => $hot.view("only.blsx#Parent", (ctx) => {
      const tpl = $.template("<section></section>", true);
      return (parent, before) => {
        const el = $hot.open(tpl);
        if (withChild) $hot.mount(el, null, () => $.partFn(() => Child(ctx, {})), "only.blsx#Child|");
        return $hot.close(el, el, parent, before);
      };
    });
    const stop = mount(parentView(true), host, {});
    const section = host.childNodes.find((n) => n.nodeType === 1);
    assert.equal(section.textContent, "child");

    parentView(false);
    $hot.apply();
    assert.strictEqual(host.childNodes.find((n) => n.nodeType === 1), section);
    assert.equal(section.childNodes.length, 0);
    assert.equal(cleanups, 1);

    parentView(true);
    $hot.apply();
    assert.equal(section.textContent, "child");
    stop();
    assert.equal(cleanups, 2);
  } finally {
    restore();
  }
});

test("3. $hot.mount remounts child on propKey change, preserving signal & focus, disposing old propScope", () => {
  const { doc, host, restore } = setupDom();
  try {
    let childRenders = 0;
    let childCleanups = 0;
    let bumpChild;

    const Child = $hot.view("p3.blsx#Child", (_ctx, props) => {
      childRenders++;
      const n = $hot.signal("n", () => 0, "i32");
      bumpChild = () => n.set(n.get() + 1);
      $.effect(() => { $.adopt(() => { childCleanups++; }); });
      const tpl = $.template(`<div id="child"><input id="inp" type="text"/><span id="out"> </span></div>`, true);
      return (parent, before) => {
        const el = $hot.open(tpl);
        const sp = el.firstChild.nextSibling;
        const t = $.textIn(sp);
        $.render(() => $.text(t, `${props.label}:${n.get()}`));
        return $hot.close(el, el, parent, before);
      };
    });

    const makeParent = (label) =>
      $hot.view("p3.blsx#Parent", (ctx) => {
        const tpl = $.template(`<section><!--[--><!--]--></section>`, true);
        return (parent, before) => {
          const el = $hot.open(tpl);
          const slot = el.firstChild;
          $hot.mount(
            null,
            slot,
            () => $.partFn(() => Child(ctx, { label })),
            `p3.blsx#Child|label=${label}`,
          );
          return $hot.close(el, el, parent, before);
        };
      });

    const Parent = makeParent("A");
    const stop = mount(Parent, host);
    const rootBefore = host.childNodes.find((n) => n.nodeType === 1);
    const inp = rootBefore.childNodes.find((n) => n.id === "child").firstChild;
    inp.value = "typed";
    inp.focus();
    bumpChild();
    bumpChild();
    assert.equal(childRenders, 1);

    makeParent("B");
    $hot.apply();

    const rootAfter = host.childNodes.find((n) => n.nodeType === 1);
    assert.strictEqual(rootAfter, rootBefore, "parent still patches in place");
    assert.equal(childRenders, 2, "child remounted because propKey changed");
    assert.equal(childCleanups, 1, "old child effect disposed");
    const newChild = rootAfter.childNodes.find((n) => n.id === "child");
    assert.equal(newChild.firstChild.nextSibling.textContent, "B:2", "new prop + preserved signal");
    assert.equal(newChild.firstChild.value, "typed", "typed text preserved");
    assert.strictEqual(doc.activeElement, newChild.firstChild, "focus preserved");
    stop();
  } finally {
      restore();
  }
});

test("4. targeted descendant blocks reuse when both parent and child change", () => {
  const { host, restore } = setupDom();
  try {
    let bumpChild;
    const makeChild = (tag) =>
      $hot.view("p4.blsx#Child", () => {
        const n = $hot.signal("n", () => 0, "i32");
        bumpChild = () => n.set(n.get() + 1);
        const tpl = $.template(`<p id="ch">${tag}: </p>`, true);
        return (parent, before) => {
          const el = $hot.open(tpl);
          const t = el.firstChild.nextSibling || el.appendChild(document.createTextNode(""));
          $.render(() => $.text(t, String(n.get())));
          return $hot.close(el, el, parent, before);
        };
      });

    let Child = makeChild("c1");
    const makeParent = (ptag) =>
      $hot.view("p4.blsx#Parent", () => {
        const tpl = $.template(`<section><h3>${ptag}</h3><!--[--><!--]--></section>`, true);
        return (parent, before) => {
          const el = $hot.open(tpl);
          $hot.mount(null, el.firstChild.nextSibling, () => $.partFn(() => Child({}, {})), "p4.blsx#Child");
          return $hot.close(el, el, parent, before);
        };
      });

    const Parent = makeParent("p1");
    const stop = mount(Parent, host);
    bumpChild();
    assert.equal(host.textContent, "p1c1: 1");

    // Both parent and child edited before apply()
    Child = makeChild("c2");
    makeParent("p2");
    $hot.apply();
    assert.equal(host.textContent, "p2c2: 1", "child must update to c2 while keeping signal=1");
    stop();
  } finally {
      restore();
  }
});

test("5. structural mismatch falls back to staging swap cleanly", () => {
  const { host, restore } = setupDom();
  try {
    let bump;
    const makeV = (tag) =>
      $hot.view("p5.blsx#App", () => {
        const n = $hot.signal("n", () => 0, "i32");
        bump = () => n.set(n.get() + 1);
        const tpl = $.template(`<${tag} id="root"><span> </span></${tag}>`, true);
        return (parent, before) => {
          const el = $hot.open(tpl);
          const t = $.textIn(el.firstChild);
          $.render(() => $.text(t, String(n.get())));
          return $hot.close(el, el, parent, before);
        };
      });

    const App = makeV("div");
    const stop = mount(App, host);
    const beforeEl = host.childNodes.find((n) => n.nodeType === 1);
    bump();
    assert.equal(beforeEl.localName, "div");
    assert.equal(beforeEl.textContent, "1");

    makeV("section");
    $hot.apply();
    const afterEl = host.childNodes.find((n) => n.nodeType === 1);
    assert.notStrictEqual(afterEl, beforeEl);
    assert.equal(afterEl.localName, "section");
    assert.equal(afterEl.textContent, "1", "signal preserved across fallback");
    stop();
  } finally {
      restore();
  }
});

test("6. rollback on throw restores patched text, attrs, stashed slots, and reused child", () => {
  const { host, restore } = setupDom();
  const errors = [];
  $hot.setErrorHandler((e) => errors.push(e));
  try {
    let childCleanups = 0;
    const Child = $hot.view("p6.blsx#Child", () => {
      const n = $hot.signal("n", () => 42, "i32");
      $.effect(() => { $.adopt(() => { childCleanups++; }); });
      const tpl = $.template(`<span id="ch"> </span>`, true);
      return (parent, before) => {
        const el = $hot.open(tpl);
        const t = $.textIn(el);
        $.render(() => $.text(t, String(n.get())));
        return $hot.close(el, el, parent, before);
      };
    });

    const makeParent = (ver, cls, boom) =>
      $hot.view("p6.blsx#Parent", (ctx) => {
        const tpl = $.template(`<section class="${cls}"><h3>${ver}</h3><!--[--><!--]--></section>`, true);
        return (parent, before) => {
          const el = $hot.open(tpl);
          $hot.mount(null, el.firstChild.nextSibling, () => $.partFn(() => Child(ctx, {})), "p6.blsx#Child");
          if (boom) throw new Error("boom in patch");
          return $hot.close(el, el, parent, before);
        };
      });

    const Parent = makeParent("good", "ok", false);
    const stop = mount(Parent, host);
    const rootBefore = host.childNodes.find((n) => n.nodeType === 1);
    const childBefore = rootBefore.childNodes.find((n) => n.id === "ch");
    assert.equal(rootBefore.getAttribute("class"), "ok");
    assert.equal(rootBefore.textContent, "good42");

    makeParent("bad", "broken", true);
    const res = $hot.apply();
    assert.equal(res.errors.length, 1);
    assert.equal(errors.length, 1);
    assert.equal(rootBefore.getAttribute("class"), "ok", "class rolled back");
    assert.equal(rootBefore.firstChild.textContent, "good", "text rolled back");
    assert.strictEqual(rootBefore.childNodes.find((n) => n.id === "ch"), childBefore, "reused child intact");
    assert.equal(childCleanups, 0, "reused child must NOT be unmounted on rollback");
    assert.equal(rootBefore.textContent, "good42");

    // Subsequent valid edit still works cleanly
    makeParent("fixed", "fixed-cls", false);
    const res2 = $hot.apply();
    assert.equal(res2.errors.length, 0);
    assert.equal(rootBefore.getAttribute("class"), "fixed-cls");
    assert.equal(rootBefore.textContent, "fixed42");
    assert.equal(childCleanups, 0);
    stop();
    assert.equal(childCleanups, 1);
  } finally {
      restore();
  }
});

test("7. $hotMount slot transitioning to $hot.insert unmounts old child cleanly", () => {
  const { host, restore } = setupDom();
  try {
    let cleanups = 0;
    const Child = $hot.view("p7.blsx#Child", () => {
      $.effect(() => { $.adopt(() => { cleanups++; }); });
      const tpl = $.template(`<b id="ch">child</b>`, true);
      return (parent, before) => {
        const el = $hot.open(tpl);
        return $hot.close(el, el, parent, before);
      };
    });

    const plainTpl = $.template(`<i>plain</i>`, true);
    const makeParent = (useChild) =>
      $hot.view("p7.blsx#Parent", (ctx) => {
        const tpl = $.template(`<section><!--[--><!--]--></section>`, true);
        return (parent, before) => {
          const el = $hot.open(tpl);
          const slot = el.firstChild;
          if (useChild) {
            $hot.mount(null, slot, () => $.partFn(() => Child(ctx, {})), "p7.blsx#Child");
          } else {
            $hot.insert(null, slot, () => (p, b) => {
              const i = $hot.open(plainTpl);
              return $hot.close(i, i, p, b);
            });
          }
          return $hot.close(el, el, parent, before);
        };
      });

    const Parent = makeParent(true);
    const stop = mount(Parent, host);
    assert.equal(host.textContent, "child");
    assert.equal(cleanups, 0);

    makeParent(false);
    $hot.apply();
    assert.equal(host.textContent, "plain");
    assert.equal(cleanups, 1, "old child unmounted when slot switched to $hot.insert");

    makeParent(true);
    $hot.apply();
    assert.equal(host.textContent, "child");
    stop();
    assert.equal(cleanups, 2);
  } finally {
      restore();
  }
});

test("8. 200 consecutive in-place parent edits with reused child leak zero effects or DOM nodes", () => {
  const { host, restore } = setupDom();
  try {
    let childEffects = 0;
    let childCleanups = 0;
    let parentEffects = 0;
    let parentCleanups = 0;

    const Child = $hot.view("p8.blsx#Child", () => {
      $.effect(() => {
        childEffects++;
        $.adopt(() => { childCleanups++; });
      });
      const tpl = $.template(`<span id="ch">ok</span>`, true);
      return (parent, before) => {
        const el = $hot.open(tpl);
        return $hot.close(el, el, parent, before);
      };
    });

    const makeParent = (i) =>
      $hot.view("p8.blsx#Parent", (ctx) => {
        $.effect(() => {
          parentEffects++;
          $.adopt(() => { parentCleanups++; });
        });
        const tpl = $.template(`<section><h3>v${i}</h3><!--[--><!--]--></section>`, true);
        return (parent, before) => {
          const el = $hot.open(tpl);
          $hot.mount(null, el.firstChild.nextSibling, () => $.partFn(() => Child(ctx, {})), "p8.blsx#Child");
          return $hot.close(el, el, parent, before);
        };
      });

    const Parent = makeParent(0);
    const stop = mount(Parent, host);
    const rootBefore = host.childNodes.find((n) => n.nodeType === 1);
    const childBefore = rootBefore.childNodes.find((n) => n.id === "ch");

    for (let i = 1; i <= 200; i++) {
      makeParent(i);
      $hot.apply();
    }

    assert.strictEqual(host.childNodes.find((n) => n.nodeType === 1), rootBefore);
    assert.strictEqual(rootBefore.childNodes.find((n) => n.id === "ch"), childBefore);
    assert.equal(rootBefore.firstChild.textContent, "v200");
    assert.equal(childEffects, 1);
    assert.equal(childCleanups, 0);
    assert.equal(parentEffects, 201);
    assert.equal(parentCleanups, 200);
    stop();
    assert.equal(childCleanups, 1);
    assert.equal(parentCleanups, 201);
  } finally {
      restore();
  }
});

test("9. rollback removes DOM and restores $hotMount for empty comment slot populated by mount/insert/show/each/textAt/mountVal", () => {
  const { host, restore } = setupDom();
  const errors = [];
  $hot.setErrorHandler((e) => errors.push(e));
  try {
    const slotNodes = (slot) => {
      const end = $hot.end(slot);
      const out = [];
      for (let n = slot.nextSibling; n && n !== end; n = n.nextSibling) out.push(n);
      return out;
    };

    let childCleanups = 0;
    let keptCleanups = 0;
    const KeptChild = $hot.view("p9.blsx#Kept", () => {
      const n = $hot.signal("n", () => 7, "i32");
      $.effect(() => { $.adopt(() => { keptCleanups++; }); });
      const tpl = $.template(`<b id="kept"> </b>`, true);
      return (parent, before) => {
        const el = $hot.open(tpl);
        const t = $.textIn(el);
        $.render(() => $.text(t, String(n.get())));
        return $hot.close(el, el, parent, before);
      };
    });

    const NewChild = $hot.view("p9.blsx#New", (_ctx, props) => {
      $.effect(() => { $.adopt(() => { childCleanups++; }); });
      const tpl = $.template(`<em id="new">new</em>`, true);
      return (parent, before) => {
        const el = $hot.open(tpl);
        if (props.boom) throw new Error("boom inside mounted child");
        return $hot.close(el, el, parent, before);
      };
    });

    const modes = [
      { name: "mount-later", throwIn: false, kind: "mount" },
      { name: "mount-inside", throwIn: true, kind: "mount" },
      { name: "insert-later", throwIn: false, kind: "insert" },
      { name: "insert-inside", throwIn: true, kind: "insert" },
      { name: "show-later", throwIn: false, kind: "show" },
      { name: "show-inside", throwIn: true, kind: "show" },
      { name: "each-later", throwIn: false, kind: "each" },
      { name: "each-inside", throwIn: true, kind: "each" },
      { name: "textAt-later", throwIn: false, kind: "textAt" },
      { name: "textAt-inside", throwIn: true, kind: "textAt" },
      { name: "mountVal-later", throwIn: false, kind: "mountVal" },
      { name: "mountVal-inside", throwIn: true, kind: "mountVal" },
    ];

    const itemTpl = $.template(`<i>item</i>`, true);
    const makeParent = (mode, validText = null) =>
      $hot.view("p9.blsx#Parent", (ctx) => {
        const tpl = $.template(`<section class="${mode ? "bad" : "ok"}"><h3>${mode ? mode.name : (validText ?? "v1")}</h3><!--[--><!--]--><!--[--><!--]--></section>`, true);
        return (parent, before) => {
          const el = $hot.open(tpl);
          const slot1 = el.firstChild.nextSibling;
          const slot2 = $hot.end(slot1).nextSibling;
          $hot.mount(null, slot2, () => $.partFn(() => KeptChild(ctx, {})), "p9.blsx#Kept");
          if (mode) {
            if (mode.kind === "mount") {
              $hot.mount(null, slot1, () => $.partFn(() => NewChild(ctx, { boom: mode.throwIn })), "p9.blsx#New");
            } else if (mode.kind === "insert") {
              $hot.insert(null, slot1, () => (p, b) => {
                const n = $hot.open(itemTpl);
                $hot.close(n, n, p, b);
                if (mode.throwIn) throw new Error("boom in insert");
                return n;
              });
            } else if (mode.kind === "show") {
              $hot.show(null, slot1, () => true, (p, b) => {
                const n = $hot.open(itemTpl);
                $hot.close(n, n, p, b);
                if (mode.throwIn) throw new Error("boom in show");
                return n;
              });
            } else if (mode.kind === "each") {
              $hot.each(null, slot1, () => [1, 2], (x) => x, (x) => (p, b) => {
                const n = $hot.open(itemTpl);
                $hot.close(n, n, p, b);
                if (mode.throwIn && x === 2) throw new Error("boom in each");
                return n;
              }, false);
            } else if (mode.kind === "textAt") {
              const t = $hot.textAt(slot1);
              $.render(() => {
                $.text(t, "dyn");
                if (mode.throwIn) throw new Error("boom in textAt");
              });
            } else if (mode.kind === "mountVal") {
              $hot.mountVal(null, slot1, (p, b) => {
                const n = $hot.open(itemTpl);
                $hot.close(n, n, p, b);
                if (mode.throwIn) throw new Error("boom in mountVal");
                return n;
              });
            }
            if (!mode.throwIn) throw new Error("boom later in view");
          } else if (validText) {
            const t = $hot.textAt(slot1);
            $.text(t, validText);
          }
          return $hot.close(el, el, parent, before);
        };
      });

    const stop = mount(makeParent(null), host);
    const root = host.childNodes.find((n) => n.nodeType === 1);
    const slot1 = root.firstChild.nextSibling;
    const keptEl = root.childNodes.find((n) => n.id === "kept");
    root.scrollTop = 45;
    assert.deepEqual(slotNodes(slot1), []);
    assert.equal(Boolean(slot1.$hotMount), false);

    let expectedErrors = 0;
    for (const mode of modes) {
      const cleanupsBefore = childCleanups;
      makeParent(mode);
      const res = $hot.apply();
      expectedErrors++;
      assert.equal(res.ok, false, mode.name);
      assert.equal(errors.length, expectedErrors, mode.name);
      assert.deepEqual(slotNodes(slot1), [], `no leftover DOM after rollback for ${mode.name}`);
      assert.equal(Boolean(slot1.$hotMount), false, `$hotMount restored to false for ${mode.name}`);
      assert.equal(root.getAttribute("class"), "ok", `attr restored for ${mode.name}`);
      assert.equal(root.firstChild.textContent, "v1", `text restored for ${mode.name}`);
      assert.equal(root.scrollTop, 45, `scroll restored for ${mode.name}`);
      assert.strictEqual(root.childNodes.find((n) => n.id === "kept"), keptEl, `reused child intact for ${mode.name}`);
      assert.equal(keptCleanups, 0, `reused child not unmounted for ${mode.name}`);
      if (mode.kind === "mount" && !mode.throwIn) {
        assert.equal(childCleanups, cleanupsBefore + 1, "newly mounted child cleaned up on later throw");
      }
    }

    // Subsequent valid apply recovers cleanly
    makeParent(null, "recovered");
    const okRes = $hot.apply();
    assert.equal(okRes.ok, true);
    assert.equal(okRes.applied, 1);
    assert.equal(slotNodes(slot1).length, 1);
    assert.equal(slotNodes(slot1)[0].data, "recovered");
    assert.strictEqual(root.childNodes.find((n) => n.id === "kept"), keptEl);
    assert.equal(keptCleanups, 0);

    stop();
    assert.equal(keptCleanups, 1);
  } finally {
    restore();
  }
});

test("10. rollback removes DOM and restores $hotMount for empty element populated by textIn/mount/insert", () => {
  const { host, restore } = setupDom();
  const errors = [];
  $hot.setErrorHandler((e) => errors.push(e));
  try {
    let childCleanups = 0;
    const Child = $hot.view("p10.blsx#Child", (_ctx, props) => {
      $.effect(() => { $.adopt(() => { childCleanups++; }); });
      const tpl = $.template(`<span>child</span>`, true);
      return (parent, before) => {
        const el = $hot.open(tpl);
        if (props.boom) throw new Error("boom in child");
        return $hot.close(el, el, parent, before);
      };
    });

    const boxTpl = $.template(`<i>inserted</i>`, true);
    const makeParent = (mode) =>
      $hot.view("p10.blsx#Parent", (ctx) => {
        const tpl = $.template(`<section><div id="box"></div></section>`, true);
        return (parent, before) => {
          const el = $hot.open(tpl);
          const box = el.firstChild;
          if (mode === "textIn-later") {
            const t = $.textIn(box);
            $.text(t, "hello");
            throw new Error("boom after textIn");
          } else if (mode === "textIn-render") {
            const t = $.textIn(box);
            $.render(() => { $.text(t, "hi"); throw new Error("boom in textIn render"); });
          } else if (mode === "mount-later") {
            $hot.mount(box, null, () => $.partFn(() => Child(ctx, { boom: false })), "p10.blsx#Child");
            throw new Error("boom after mount");
          } else if (mode === "mount-inside") {
            $hot.mount(box, null, () => $.partFn(() => Child(ctx, { boom: true })), "p10.blsx#Child");
          } else if (mode === "insert-later") {
            $hot.insert(box, null, () => (p, b) => {
              const n = $hot.open(boxTpl);
              return $hot.close(n, n, p, b);
            });
            throw new Error("boom after insert");
          } else if (mode === "insert-inside") {
            $hot.insert(box, null, () => (p, b) => {
              const n = $hot.open(boxTpl);
              $hot.close(n, n, p, b);
              throw new Error("boom in insert");
            });
          } else if (mode === "valid-mount") {
            $hot.mount(box, null, () => $.partFn(() => Child(ctx, { boom: false })), "p10.blsx#Child");
          }
          return $hot.close(el, el, parent, before);
        };
      });

    const stop = mount(makeParent("empty"), host);
    const root = host.childNodes.find((n) => n.nodeType === 1);
    const box = root.firstChild;
    assert.equal(box.childNodes.length, 0);
    assert.equal(Boolean(box.$hotMount), false);

    for (const mode of ["textIn-later", "textIn-render", "mount-later", "mount-inside", "insert-later", "insert-inside"]) {
      makeParent(mode);
      const res = $hot.apply();
      assert.equal(res.ok, false, mode);
      assert.equal(box.childNodes.length, 0, `box must stay empty after rollback for ${mode}`);
      assert.equal(Boolean(box.$hotMount), false, `box.$hotMount must stay false for ${mode}`);
    }
    assert.equal(childCleanups, 1, "child mounted in mount-later was cleaned up on rollback");

    // Subsequent valid apply succeeds
    makeParent("valid-mount");
    const okRes = $hot.apply();
    assert.equal(okRes.ok, true);
    assert.equal(box.textContent, "child");
    assert.equal(box.$hotMount, true);

    stop();
    assert.equal(childCleanups, 2);
  } finally {
    restore();
  }
});

test("11. rollback removes partial DOM inserted mid-mount into empty slot and restores cleared empty $hotMount slot", () => {
  const { host, restore } = setupDom();
  const errors = [];
  $hot.setErrorHandler((e) => errors.push(e));
  try {
    const partialTpl = $.template(`<span>part1</span>`, true);
    const PartialChild = $hot.view("p11.blsx#Partial", () => {
      return (parent, before) => {
        // Insert partial DOM into the parent slot before throwing mid-mount
        const n = $hot.open(partialTpl);
        $hot.close(n, n, parent, before);
        throw new Error("mid-mount failure");
      };
    });

    const makeParent = (mode) =>
      $hot.view("p11.blsx#Parent", (ctx) => {
        const tpl = $.template(`<section><!--[--><!--]--><div></div></section>`, true);
        return (parent, before) => {
          const el = $hot.open(tpl);
          const commentSlot = el.firstChild;
          const emptyDiv = $hot.end(commentSlot).nextSibling;
          if (mode === "partial-comment") {
            $hot.mount(null, commentSlot, () => $.partFn(() => PartialChild(ctx, {})), "p11.blsx#Partial");
          } else if (mode === "partial-el") {
            $hot.mount(emptyDiv, null, () => $.partFn(() => PartialChild(ctx, {})), "p11.blsx#Partial");
          } else if (mode === "clear-empty-hotmount") {
            $hot.insert(emptyDiv, null, () => (p, b) => {
              const n = $hot.open(partialTpl);
              return $hot.close(n, n, p, b);
            });
            throw new Error("boom after clearing empty $hotMount");
          } else if (mode === "recover") {
            const t = $hot.textAt(commentSlot);
            $.text(t, "ok-comment");
            const dt = $.textIn(emptyDiv);
            $.text(dt, "ok-div");
          }
          return $hot.close(el, el, parent, before);
        };
      });

    const stop = mount(makeParent("empty"), host);
    const root = host.childNodes.find((n) => n.nodeType === 1);
    const commentSlot = root.firstChild;
    const commentEnd = $hot.end(commentSlot);
    const emptyDiv = commentEnd.nextSibling;

    makeParent("partial-comment");
    assert.equal($hot.apply().ok, false);
    assert.strictEqual(commentSlot.nextSibling, commentEnd, "partial DOM removed from empty comment slot");
    assert.equal(Boolean(commentSlot.$hotMount), false);

    makeParent("partial-el");
    assert.equal($hot.apply().ok, false);
    assert.equal(emptyDiv.childNodes.length, 0, "partial DOM removed from empty element");
    assert.equal(Boolean(emptyDiv.$hotMount), false);

    // Simulate a $hotMount slot that is currently empty, then cleared and populated before throwing
    emptyDiv.$hotMount = true;
    makeParent("clear-empty-hotmount");
    assert.equal($hot.apply().ok, false);
    assert.equal(emptyDiv.childNodes.length, 0, "DOM inserted after clearing empty $hotMount slot must be removed");
    assert.equal(emptyDiv.$hotMount, true, "$hotMount flag restored to true");

    // Reset flag and verify valid recovery
    emptyDiv.$hotMount = false;
    makeParent("recover");
    const okRes = $hot.apply();
    assert.equal(okRes.ok, true);
    assert.equal(root.textContent, "ok-commentok-div");

    stop();
  } finally {
    restore();
  }
});
