// The part of a browser's page that views use, for "bls test". There is no layout: every element is 0 pixels high.
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const RAW = new Set(["script", "style", "textarea", "title"]);
const ENTITIES = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#13;": "\r" };
const decode = (s) => s.replace(/&(amp|lt|gt|quot|#13);/g, (e) => ENTITIES[e]);

class Target {
  #listeners = [];
  addEventListener(type, call, options) {
    const capture = options === true || options?.capture === true;
    if (!this.#listeners.some((l) => l.type === type && l.call === call && l.capture === capture)) this.#listeners.push({ type, call, capture });
  }
  removeEventListener(type, call, options) {
    const capture = options === true || options?.capture === true;
    this.#listeners = this.#listeners.filter((l) => l.type !== type || l.call !== call || l.capture !== capture);
  }
  run(event, capture) {
    event.currentTarget = this;
    for (const l of this.#listeners) if (l.type === event.type && (capture === undefined || l.capture === capture)) l.call.call(this, event);
  }
  // Returns false when a listener prevented what the browser would do.
  dispatchEvent(event) {
    const path = [];
    for (let n = this; n; n = n.parentNode) path.push(n);
    path.push(window);
    event.target = this;
    event.path = path;
    for (let i = path.length - 1; i > 0 && !event.cancelBubble; i--) path[i].run(event, true);
    if (!event.cancelBubble) this.run(event);
    if (event.bubbles) for (let i = 1; i < path.length && !event.cancelBubble; i++) path[i].run(event, false);
    return !event.defaultPrevented;
  }
}
class PageEvent {
  constructor(type, options = {}) { Object.assign(this, { type, bubbles: true, defaultPrevented: false, cancelBubble: false }, options); }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this.cancelBubble = true; }
  composedPath() { return this.path; }
}

class Node extends Target {
  parentNode = null; previousSibling = null; nextSibling = null; firstChild = null; lastChild = null;
  constructor(nodeType, nodeName) { super(); this.nodeType = nodeType; this.nodeName = nodeName; }
  get parentElement() { return this.parentNode?.nodeType === 1 ? this.parentNode : null; }
  get childNodes() { const out = []; for (let n = this.firstChild; n; n = n.nextSibling) out.push(n); return out; }
  get isConnected() { let n = this; while (n.parentNode) n = n.parentNode; return n === document; }
  contains(node) { for (let n = node; n; n = n.parentNode) if (n === this) return true; return false; }
  insertBefore(node, before) {
    if (before && before.parentNode !== this) throw new Error("the node to insert before is not a child of this one");
    if (node.contains(this)) throw new Error("a node cannot be put into itself");
    if (node === before) return node;
    if (node.nodeType === 11) { for (const n of node.childNodes) this.insertBefore(n, before); return node; }
    node.remove();
    const after = before ?? null, prev = after ? after.previousSibling : this.lastChild;
    Object.assign(node, { parentNode: this, previousSibling: prev, nextSibling: after });
    if (prev) prev.nextSibling = node; else this.firstChild = node;
    if (after) after.previousSibling = node; else this.lastChild = node;
    return node;
  }
  appendChild(node) { return this.insertBefore(node, null); }
  append(...nodes) { for (const n of nodes) this.insertBefore(n, null); }
  remove() {
    const { parentNode: parent, previousSibling: prev, nextSibling: next } = this;
    if (!parent) return;
    if (this.contains(focused)) focused = null;
    if (prev) prev.nextSibling = next; else parent.firstChild = next;
    if (next) next.previousSibling = prev; else parent.lastChild = prev;
    this.parentNode = this.previousSibling = this.nextSibling = null;
  }
  replaceWith(...nodes) {
    for (const n of nodes) this.parentNode.insertBefore(n, this);
    this.remove();
  }
  get textContent() { return this.childNodes.map((n) => (n.nodeType === 8 ? "" : n.textContent)).join(""); }
  set textContent(text) {
    while (this.firstChild) this.firstChild.remove();
    if (text !== "") this.append(new Text(text));
  }
  cloneNode(deep) {
    const copy = this.copy();
    if (deep) for (const n of this.childNodes) copy.append(n.cloneNode(true));
    return copy;
  }
  copy() { return new Node(this.nodeType, this.nodeName); }
}
class Text extends Node {
  constructor(data) { super(3, "#text"); this.data = data; }
  get textContent() { return this.data; }
  set textContent(text) { this.data = text; }
  copy() { return new Text(this.data); }
}
class Comment extends Node {
  constructor(data) { super(8, "#comment"); this.data = data; }
  copy() { return new Comment(this.data); }
}

const LINES = /[\r\n]/g;
class Element extends Node {
  // What a person or the program changed; until then the attributes decide.
  #value; #checked; #selected;
  style = {}; scrollTop = 0; scrollLeft = 0; clientHeight = 0; clientTop = 0;
  constructor(name) { super(1, name.toUpperCase()); this.localName = name; this.attributes = new Map(); if (name === "template") this.content = new Node(11, "#fragment"); }
  copy() { const e = new Element(this.localName); for (const [k, v] of this.attributes) e.attributes.set(k, v); return e; }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  setAttribute(name, v) { this.attributes.set(name, String(v)); }
  removeAttribute(name) { this.attributes.delete(name); }
  hasAttribute(name) { return this.attributes.has(name); }
  get id() { return this.getAttribute("id") ?? ""; }
  get tagName() { return this.nodeName; }
  get type() { return this.getAttribute("type") ?? (this.localName === "button" ? "submit" : this.localName === "input" ? "text" : ""); }
  get disabled() {
    if (!["button", "input", "select", "textarea", "option", "fieldset"].includes(this.localName)) return undefined;
    return this.hasAttribute("disabled") || (this.localName !== "option" && this.parentElement?.closest("fieldset[disabled]") != null);
  }
  get options() { return this.querySelectorAll("option"); }
  get selected() {
    if (this.localName !== "option") return undefined;
    const list = this.closest("select");
    return !list || list.hasAttribute("multiple") ? this.#selected ?? this.hasAttribute("selected") : list.chosen() === this;
  }
  set selected(v) {
    const list = this.closest("select");
    if (v && list && !list.hasAttribute("multiple")) for (const o of list.options) o.#selected = false;
    this.#selected = v;
  }
  // The option that a select shows.
  chosen() {
    const all = this.options;
    return all.findLast((o) => o.#selected) ?? all.findLast((o) => o.#selected === undefined && o.hasAttribute("selected"))
      ?? (this.#value === null ? null : all.find((o) => !o.disabled) ?? null);
  }
  get defaultValue() { return this.localName === "textarea" ? this.textContent : this.localName === "input" ? this.getAttribute("value") ?? "" : undefined; }
  get defaultChecked() { return this.hasAttribute("checked"); }
  get value() {
    switch (this.localName) {
      case "input": return this.#value ?? (this.getAttribute("value") ?? (this.type === "checkbox" || this.type === "radio" ? "on" : ""));
      case "textarea": return this.#value ?? this.textContent;
      case "select": return this.chosen()?.value ?? "";
      case "option": return this.getAttribute("value") ?? this.textContent.trim();
      case "button": return this.getAttribute("value") ?? "";
    }
  }
  set value(v) {
    v = String(v);
    if (this.localName === "select") {
      let found = null;
      for (const o of this.options) { o.#selected = !found && o.value === v; if (o.#selected) found = o; }
      this.#value = found ? undefined : null;
    } else if (this.localName === "input") this.#value = this.type === "number" && !Number.isFinite(Number(v)) ? "" : v.replace(LINES, "");
    else if (this.localName === "textarea") this.#value = v.replace(/\r\n?/g, "\n");
    else this.setAttribute("value", v);
  }
  get checked() { return this.localName === "input" ? this.#checked ?? this.hasAttribute("checked") : undefined; }
  set checked(v) {
    if (v && this.type === "radio" && this.getAttribute("name")) {
      const name = this.getAttribute("name"), form = this.closest("form");
      for (const o of document.querySelectorAll("input")) if (o !== this && o.type === "radio" && o.getAttribute("name") === name && o.closest("form") === form) o.#checked = false;
    }
    this.#checked = v;
  }
  set innerHTML(html) {
    const root = this.content ?? this;
    root.textContent = "";
    parse(root, html);
  }
  closest(selector) { for (let e = this; e; e = e.parentElement) if (matches(e, selector)) return e; return null; }
  get previousElementSibling() { for (let n = this.previousSibling; n; n = n.previousSibling) if (n.nodeType === 1) return n; return null; }
  get nextElementSibling() { for (let n = this.nextSibling; n; n = n.nextSibling) if (n.nodeType === 1) return n; return null; }
  get tBodies() { return this.localName === "table" ? this.childNodes.filter((n) => n.nodeType === 1 && n.localName === "tbody") : undefined; }
  get tFoot() { return this.localName === "table" ? this.childNodes.find((n) => n.nodeType === 1 && n.localName === "tfoot") ?? null : undefined; }
  matches(selector) { return matches(this, selector); }
  querySelectorAll(selector) { return select(this, selector); }
  querySelector(selector) { return select(this, selector)[0] ?? null; }
  getBoundingClientRect() { return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }; }
  getClientRects() { return [this.getBoundingClientRect()]; }
  focus() {
    if (focused === this || !this.isConnected || this.disabled) return;
    this.ownerBlur();
    focused = this;
    this.dispatchEvent(new PageEvent("focus", { bubbles: false }));
    this.dispatchEvent(new PageEvent("focusin"));
  }
  blur() { if (focused === this) this.ownerBlur(); }
  ownerBlur() {
    const old = focused;
    focused = null;
    old?.dispatchEvent(new PageEvent("blur", { bubbles: false }));
    old?.dispatchEvent(new PageEvent("focusout"));
  }
}
let focused = null;

// The HTML that the compiler writes: every attribute is quoted and every element is closed.
function parse(root, html) {
  const token = /<!--([^]*?)-->|<\/([\w-]+)>|<([\w-]+)((?:\s+[^\s=>"]+(?:="[^"]*")?)*)\s*>|([^<]+)/y;
  let at = root;
  while (token.lastIndex < html.length) {
    const start = token.lastIndex, m = token.exec(html);
    if (!m) throw new Error("cannot read the HTML at " + html.slice(start, start + 40));
    const [, comment, closed, opened, attrs, text] = m;
    if (comment !== undefined) at.append(new Comment(comment));
    else if (closed) at = at.parentNode;
    else if (text !== undefined) at.append(new Text(decode(text)));
    else {
      const e = new Element(opened);
      for (const [, name, v] of attrs.matchAll(/([^\s=>"]+)(?:="([^"]*)")?/g)) e.attributes.set(name, decode(v ?? ""));
      at.append(e);
      if (RAW.has(opened)) {
        const end = html.indexOf("</" + opened + ">", token.lastIndex), inside = html.slice(token.lastIndex, end);
        if (inside) e.append(new Text(opened === "script" || opened === "style" ? inside : decode(inside.replace(opened === "textarea" ? /^\n/ : /^$/, ""))));
        token.lastIndex = end + opened.length + 3;
      } else if (!VOID.has(opened)) at = e;
    }
  }
}

const PART = /\*|([#.]?)((?:[\w-]|[^\x00-\x7f]|\\.)+)|\[\s*([\w:-]+)\s*(?:([~^$*|]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]+))\s*)?\]|:([\w-]+)(?:\(([^()]*(?:\([^()]*\))?[^()]*)\))?/y;
const parsed = new Map();
// A list of alternatives; each is a list of { join, tests } from left to right.
function compile(selector) {
  if (parsed.has(selector)) return parsed.get(selector);
  const bad = () => new Error("cannot read the selector " + JSON.stringify(selector));
  const out = [];
  let steps = [], tests = [], join = " ", i = 0;
  const step = () => { if (!tests.length) throw bad(); steps.push({ join, tests }); tests = []; };
  const text = selector.trim();
  while (i < text.length) {
    const gap = /\s*([>+~,])\s*|\s+/y;
    gap.lastIndex = i;
    const g = gap.exec(text);
    if (g) {
      step();
      join = g[1] ?? " ";
      if (join === ",") { out.push(steps); steps = []; join = " "; }
      i = gap.lastIndex;
      continue;
    }
    PART.lastIndex = i;
    const m = PART.exec(text);
    if (!m) throw bad();
    tests.push(part(m, bad));
    i = PART.lastIndex;
  }
  step();
  out.push(steps);
  parsed.set(selector, out);
  return out;
}
const siblings = (e) => e.parentNode?.childNodes.filter((n) => n.nodeType === 1) ?? [e];
function part([all, mark, name, attr, op, a, b, c, pseudo, inner], bad) {
  if (all === "*") return () => true;
  if (name) {
    const n = name.replace(/\\(.)/g, "$1");
    if (mark === "#") return (e) => e.id === n;
    if (mark === ".") return (e) => (e.getAttribute("class") ?? "").split(/\s+/).includes(n);
    return (e) => e.localName === n || e.localName === n.toLowerCase();
  }
  if (attr) {
    if (!op) return (e) => e.hasAttribute(attr);
    const want = a ?? b ?? c;
    const test = { "=": (v) => v === want, "^=": (v) => want !== "" && v.startsWith(want), "$=": (v) => want !== "" && v.endsWith(want),
      "*=": (v) => want !== "" && v.includes(want), "~=": (v) => v.split(/\s+/).includes(want), "|=": (v) => v === want || v.startsWith(want + "-") }[op];
    return (e) => e.hasAttribute(attr) && test(e.getAttribute(attr));
  }
  switch (pseudo) {
    case "first-child": return (e) => siblings(e)[0] === e;
    case "last-child": return (e) => siblings(e).at(-1) === e;
    case "checked": return (e) => e.checked === true || e.selected === true;
    case "disabled": return (e) => e.disabled === true;
    case "enabled": return (e) => e.disabled === false;
    case "not": { if (!inner) throw bad(); compile(inner); return (e) => !matches(e, inner); }
    case "nth-child": {
      const m = /^\s*(?:(odd|even)|(?:([+-]?\d*)n\s*(?:([+-])\s*(\d+))?)|(\d+))\s*$/.exec(inner ?? "");
      if (!m) throw bad();
      const by = m[1] ? 2 : m[5] ? 0 : m[2] === "" || m[2] === "+" ? 1 : m[2] === "-" ? -1 : Number(m[2]);
      const from = m[1] ? Number(m[1] === "odd") : m[5] ? Number(m[5]) : Number((m[3] ?? "") + (m[4] ?? 0));
      return (e) => { const d = siblings(e).indexOf(e) + 1 - from; return by === 0 ? d === 0 : d % by === 0 && d / by >= 0; };
    }
  }
  throw bad();
}
function matches(e, selector) { return compile(selector).some((steps) => fits(e, steps, steps.length - 1)); }
function fits(e, steps, i) {
  if (!steps[i].tests.every((t) => t(e))) return false;
  if (i === 0) return true;
  const { join } = steps[i];
  if (join === ">") return e.parentElement !== null && fits(e.parentElement, steps, i - 1);
  if (join === " ") { for (let p = e.parentElement; p; p = p.parentElement) if (fits(p, steps, i - 1)) return true; return false; }
  const all = siblings(e), k = all.indexOf(e);
  return join === "+" ? k > 0 && fits(all[k - 1], steps, i - 1) : all.slice(0, k).some((s) => fits(s, steps, i - 1));
}
function select(root, selector) {
  const out = [];
  compile(selector);
  const walk = (n) => { for (let c = n.firstChild; c; c = c.nextSibling) if (c.nodeType === 1) { if (matches(c, selector)) out.push(c); walk(c); } };
  walk(root);
  return out;
}

const document = new Node(9, "#document");
const window = new Target();
window.innerHeight = 768;
Object.assign(document, {
  title: "",
  documentElement: new Element("html"), body: new Element("body"),
  createElement: (name) => new Element(name),
  createTextNode: (text) => new Text(text),
  createComment: (text) => new Comment(text),
  createDocumentFragment: () => new Node(11, "#fragment"),
  getElementById: (id) => select(document, "*").find((e) => e.id === id) ?? null,
  querySelector: (selector) => select(document, selector)[0] ?? null,
  querySelectorAll: (selector) => select(document, selector),
});
Object.defineProperty(document, "activeElement", { get: () => focused ?? document.body });
document.append(document.documentElement);
document.documentElement.append(document.body);

// Views look for these names when they are shown, not before.
export function install() {
  Object.assign(globalThis, {
    document, window,
    getComputedStyle: () => ({ overflowY: "visible" }),
    requestAnimationFrame: (f) => setImmediate(() => f(performance.now())),
    ResizeObserver: class { observe() {} disconnect() {} },
  });
}
export { document, PageEvent };
