// Hand-made fake dev server implementing CONTRACT.md for proving fixtures/cli/dev.mjs before `bls dev` exists.
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { watch } from "node:fs";
import { readFile } from "node:fs/promises";

const args = process.argv.slice(2);
let host = "127.0.0.1";
let port = 5173;
let explicitPort = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--port" && args[i + 1]) { port = Number(args[++i]); explicitPort = true; }
  else if (args[i] === "--host" && args[i + 1]) host = args[++i];
}

const etag = (s) => `"${createHash("sha1").update(s).digest("hex").slice(0, 12)}"`;
const version = new Map();
const modules = new Map();
const clients = new Set();
let build = 0;
let lastErrors = null;

function bump(mod) {
  const next = (version.get(mod) ?? 0) + 1;
  version.set(mod, next);
  return next;
}

async function readOpt(file) {
  try { return await readFile(file, "utf8"); } catch { return null; }
}

function compileProject(src) {
  const errors = [];
  if (src.leaf === null) {
    errors.push({ file: "middle.blsx", line: 1, column: 1, code: "E_IMPORT", message: "cannot read ./leaf.blsx", frame: 'import { ... } from "./leaf.blsx"' });
    return { ok: false, errors };
  }
  for (const [file, text] of Object.entries(src)) {
    if (text === null) continue;
    const m = text.match(/let\s+\w+\s*:\s*i32\s*=\s*"[^"]*"/);
    if (m) {
      const line = text.slice(0, m.index).split("\n").length;
      errors.push({ file, line, column: 1, code: "E_TYPE", message: "expected i32, found str", frame: m[0] });
    }
  }
  if (errors.length) return { ok: false, errors };

  const leafName = src.leaf.match(/export\s+view\s+(\w+)/)?.[1] ?? "Leaf";
  const midImport = src.middle.match(/import\s*\{\s*(\w+)\s*\}\s*from\s*"\.\/leaf\.blsx"/)?.[1] ?? "Leaf";
  if (leafName !== midImport) {
    return { ok: false, errors: [{ file: "middle.blsx", line: 1, column: 1, code: "E_NAME", message: `unknown export ${midImport} in ./leaf.blsx`, frame: src.middle.split("\n")[0] }] };
  }

  const leafText = src.leaf.match(/id="leaf-text">([^<]*)</)?.[1] ?? "Leaf v1";
  const hasBoom = /xs\[5\]/.test(src.leaf);
  const extraInt = src.leaf.match(/signal\s+extra\s*=\s*(\d+)/);
  const extraStr = src.leaf.match(/signal\s+extra\s*=\s*"([^"]*)"/);
  const midText = src.middle.match(/id="mid-text">([^<]*)</)?.[1] ?? "Middle v1";
  const fmtPrefix = src.format.match(/export\s+fn\s+format_tag[\s\S]*?"([^"$]*)\$\{label\}"/)?.[1] ?? "fmt:";

  const extraCode = extraInt
    ? `const extra = $hot.signal("extra", () => ${extraInt[1]}, "i32");
      const exSpan = el("span", { id: "leaf-extra" }, () => String(extra.get()));
      const exBtn = el("button", { id: "leaf-extra-inc", onclick: () => extra.set(extra.get() + 1) }, "+extra");
      root.append(exSpan, exBtn);`
    : extraStr
    ? `const extra = $hot.signal("extra", () => ${JSON.stringify(extraStr[1])}, "str");
      const exSpan = el("span", { id: "leaf-extra" }, () => String(extra.get()));
      const exBtn = el("button", { id: "leaf-extra-inc", onclick: () => extra.set(extra.get() + "!") }, "+extra");
      root.append(exSpan, exBtn);`
    : "";

  const out = new Map();
  out.set("async_data.js", src.async_data ?? 'export const loadGreeting = (name) => Promise.resolve(`hello ${name}`);\n');
  out.set("types.js", `import * as $hot from "/runtime/hot.js";\nexport const Item = (id, name) => ({ id, name });\n$hot.module("types.bls", { onlyViews: false });\n`);
  out.set("format.js", `import * as $hot from "/runtime/hot.js";
export const format_tag = (label) => ${JSON.stringify(fmtPrefix)} + label;
export const format_item = (item) => "#" + item.id + " " + item.name;
$hot.module("format.bls", { onlyViews: false });
`);
  out.set("leaf.js", `import * as $hot from "/runtime/hot.js";
import { format_tag } from "./format.js";
const { el } = $hot;
export const ${leafName} = $hot.view("leaf.blsx#${leafName}", function ${leafName}(props) {
  const count = $hot.signal("count", () => 0, "i32");
  ${hasBoom ? 'throw new RangeError("index 5 out of bounds");' : ""}
  const root = el("div", { id: "leaf" },
    el("span", { id: "leaf-text" }, ${JSON.stringify(leafText)}),
    el("span", { id: "leaf-fmt" }, format_tag(props.title)),
    el("span", { id: "leaf-count" }, () => String(count.get())),
    el("button", { id: "leaf-inc", onclick: () => count.set(count.get() + 1) }, "+leaf"),
  );
  ${extraCode}
  return root;
});
$hot.module("leaf.blsx", { onlyViews: true });
`);
  out.set("row.js", `import * as $hot from "/runtime/hot.js";
import { format_item } from "./format.js";
const { el } = $hot;
export const RowItem = $hot.view("row.blsx#RowItem", function RowItem(props) {
  const clicks = $hot.signal("clicks", () => 0, "i32");
  return el("li", { "data-key": String(props.item.id) },
    el("span", { class: "row-label" }, format_item(props.item)),
    el("span", { class: "row-count" }, () => String(clicks.get())),
    el("button", { class: "row-inc", onclick: () => clicks.set(clicks.get() + 1) }, "+row"),
  );
});
$hot.module("row.blsx", { onlyViews: true });
`);
  out.set("middle.js", `import * as $hot from "/runtime/hot.js";
import { ${midImport} } from "./leaf.js";
const { el } = $hot;
export const Middle = $hot.view("middle.blsx#Middle", function Middle() {
  const count = $hot.signal("count", () => 0, "i32");
  return el("section", { id: "middle" },
    el("h2", { id: "mid-text" }, ${JSON.stringify(midText)}),
    el("span", { id: "mid-count" }, () => String(count.get())),
    el("button", { id: "mid-inc", onclick: () => count.set(count.get() + 1) }, "+mid"),
    ${midImport}({ title: "ok" }),
  );
});
$hot.module("middle.blsx", { onlyViews: true });
`);
  out.set("app.js", `import * as $hot from "/runtime/hot.js";
import { Middle } from "./middle.js";
import { RowItem } from "./row.js";
import { loadGreeting } from "./async_data.js";
const { el } = $hot;
export const App = $hot.view("app.blsx#App", function App() {
  const count = $hot.signal("count", () => 0, "i32");
  const note = $hot.signal("note", () => "", "str");
  const items = $hot.signal("items", () => [{ id: 1, name: "alpha" }, { id: 2, name: "beta" }], "List<Item>");
  const greeting = $hot.signal("greeting", () => null, "Option<str>");
  if (greeting.get() === null) {
    loadGreeting("dev").then((v) => greeting.set(v));
  }
  const input = el("input", { id: "note-input", oninput: (e) => note.set(e.target.value) });
  input.value = note.get();
  const suspenseHost = el("div", { id: "suspense-box" });
  const renderSuspense = () => {
    const val = greeting.get();
    suspenseHost.replaceChildren(val === null
      ? el("p", { id: "suspense-fb" }, "loading...")
      : el("p", { id: "suspense-val" }, val));
  };
  $hot.effect(renderSuspense);
  const ul = el("ul", { id: "item-list" });
  for (const it of items.get()) {
    ul.append($hot.keyed(it.id, () => RowItem({ item: it })));
  }
  return el("main", { id: "app" },
    el("h1", { id: "app-title" }, "Dev Fixture"),
    el("span", { id: "root-count" }, () => String(count.get())),
    el("button", { id: "root-inc", onclick: () => count.set(count.get() + 1) }, "+root"),
    input,
    el("span", { id: "note-echo" }, () => note.get()),
    suspenseHost,
    Middle({}),
    ul,
  );
});
$hot.module("app.blsx", { onlyViews: true });
`);
  return { ok: true, out };
}

const importersOf = {
  "format.js": ["leaf.js", "row.js"],
  "types.js": ["format.js", "row.js", "app.js"],
  "leaf.js": ["middle.js"],
  "middle.js": ["app.js"],
  "row.js": ["app.js"],
};
const onlyViewsMap = {
  "app.js": true, "middle.js": true, "leaf.js": true, "row.js": true,
  "format.js": false, "types.js": false, "async_data.js": false,
};

function sendEvent(msg) {
  const payload = `data: ${JSON.stringify(msg)}\n\n`;
  for (const res of clients) {
    try { res.write(payload); } catch { clients.delete(res); }
  }
}

let building = false;
let pending = false;

async function rebuild(initial = false) {
  if (building) { pending = true; return; }
  building = true;
  try {
    do {
      pending = false;
      const src = {
        app: await readOpt("app.blsx"),
        middle: await readOpt("middle.blsx"),
        leaf: await readOpt("leaf.blsx"),
        row: await readOpt("row.blsx"),
        format: await readOpt("format.bls"),
        types: await readOpt("types.bls"),
        async_data: await readOpt("async_data.js"),
      };
      const result = compileProject(src);
      build += 1;
      if (!result.ok) {
        lastErrors = result.errors;
        if (!initial) sendEvent({ type: "error", build, errors: result.errors });
        continue;
      }
      const hadErrors = lastErrors !== null;
      lastErrors = null;
      const changed = [];
      for (const [name, code] of result.out) {
        if (modules.get(name) !== code) {
          modules.set(name, code);
          changed.push(name);
        }
      }
      if (initial) continue;
      if (changed.length === 0) {
        if (hadErrors) sendEvent({ type: "ok", build });
        continue;
      }
      const updateSet = new Set();
      const queue = [...changed];
      const bumped = new Set();
      while (queue.length) {
        const m = queue.shift();
        if (bumped.has(m)) continue;
        bumped.add(m);
        bump(m);
        if (onlyViewsMap[m]) {
          updateSet.add(m);
        } else {
          for (const imp of importersOf[m] ?? []) queue.push(imp);
        }
      }
      const urls = [...updateSet].map((m) => `/modules/${m}?v=${version.get(m)}`);
      sendEvent({ type: "update", build, modules: urls });
    } while (pending);
  } finally {
    building = false;
  }
}

function rewriteImports(code) {
  return code.replace(/(from\s+["'])\.\/([^"']+\.js)(["'])/g, (_, pre, name, post) => {
    const v = version.get(name) ?? 0;
    return v > 0 ? `${pre}./${name}?v=${v}${post}` : `${pre}./${name}${post}`;
  });
}

const HOT_JS = `
const views = new Map();
const changedViews = new Set();
const instances = new Map();
let currentInst = null;
let currentKey = null;
let currentEffect = null;

export function effect(fn) {
  const run = () => {
    const prev = currentEffect;
    currentEffect = run;
    try { fn(); } finally { currentEffect = prev; }
  };
  run();
}

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const ch of children) {
    if (typeof ch === "function") {
      const t = document.createTextNode("");
      effect(() => { t.textContent = ch(); });
      node.append(t);
    } else if (ch instanceof Node) {
      node.append(ch);
    } else if (ch != null) {
      node.append(document.createTextNode(String(ch)));
    }
  }
  return node;
}

export function keyed(k, fn) {
  const prev = currentKey;
  currentKey = String(k);
  try { return fn(); } finally { currentKey = prev; }
}

export function signal(name, init, typeText) {
  const inst = currentInst;
  const prev = inst.prevSignals?.get(name);
  let value = (prev && prev.typeText === typeText) ? prev.value : init();
  const subs = new Set();
  const sig = {
    typeText,
    get value() { return value; },
    get() { if (currentEffect) subs.add(currentEffect); return value; },
    set(next) { value = next; for (const s of [...subs]) s(); },
  };
  inst.signals.set(name, sig);
  return sig;
}

function renderInstance(inst) {
  const rec = views.get(inst.id);
  const prev = currentInst;
  const prevChildren = inst.children;
  inst.prevSignals = inst.signals;
  inst.signals = new Map();
  inst.children = new Map();
  inst.childCounter = new Map();
  inst.prevChildren = prevChildren;
  currentInst = inst;
  try {
    const dom = rec.fn(inst.props);
    inst.prevSignals = null;
    inst.prevChildren = null;
    return dom;
  } catch (err) {
    inst.signals = inst.prevSignals;
    inst.children = prevChildren;
    inst.prevSignals = null;
    inst.prevChildren = null;
    throw err;
  } finally {
    currentInst = prev;
  }
}

function captureFocus(root) {
  const active = document.activeElement;
  if (!active || !root.contains(active) || !active.id) return null;
  return {
    id: active.id,
    value: "value" in active ? active.value : undefined,
    start: typeof active.selectionStart === "number" ? active.selectionStart : null,
    end: typeof active.selectionEnd === "number" ? active.selectionEnd : null,
    scrollTop: active.scrollTop,
    scrollLeft: active.scrollLeft,
  };
}

function restoreFocus(state) {
  if (!state) return;
  const el = document.getElementById(state.id);
  if (!el) return;
  if (state.value !== undefined && "value" in el) el.value = state.value;
  el.focus();
  if (state.start !== null && state.end !== null && typeof el.setSelectionRange === "function") {
    try { el.setSelectionRange(state.start, state.end); } catch {}
  }
  el.scrollTop = state.scrollTop;
  el.scrollLeft = state.scrollLeft;
}

export function view(id, fn) {
  const text = String(fn);
  const existing = views.get(id);
  if (existing) {
    if (existing.text !== text || existing.forceChanged) {
      existing.fn = fn;
      existing.text = text;
      existing.forceChanged = false;
      changedViews.add(id);
    }
    return existing.wrapper;
  }
  const wrapper = function (props = {}) {
    const parent = currentInst;
    let inst;
    if (parent) {
      const idx = parent.childCounter.get(id) ?? 0;
      parent.childCounter.set(id, idx + 1);
      const slot = currentKey !== null ? id + "@key:" + currentKey : id + "@" + idx;
      const prevInst = parent.prevChildren?.get(slot);
      if (prevInst && prevInst.id === id) {
        inst = prevInst;
        inst.props = props;
      } else {
        inst = { id, props, parent, depth: parent.depth + 1, signals: new Map(), children: new Map(), childCounter: new Map(), dom: null };
      }
      parent.children.set(slot, inst);
    } else {
      inst = { id, props, parent: null, depth: 0, signals: new Map(), children: new Map(), childCounter: new Map(), dom: null };
    }
    if (!instances.has(id)) instances.set(id, new Set());
    instances.get(id).add(inst);
    const dom = renderInstance(inst);
    inst.dom = dom;
    return dom;
  };
  views.set(id, { fn, text, wrapper, forceChanged: false });
  return wrapper;
}

export function module(path, meta) {
  for (const [id, rec] of views) {
    if (id.startsWith(path + "#")) {
      rec.forceChanged = true;
      changedViews.add(id);
    }
  }
}

export function mount(target, rootView) {
  const dom = rootView({});
  target.replaceChildren(dom);
}

export function apply() {
  const ids = [...changedViews];
  changedViews.clear();
  const list = [];
  for (const id of ids) {
    for (const inst of instances.get(id) ?? []) {
      if (inst.dom && inst.dom.isConnected) list.push(inst);
    }
  }
  list.sort((a, b) => a.depth - b.depth);
  const done = new Set();
  const errors = [];
  for (const inst of list) {
    let anc = inst.parent;
    let skip = false;
    while (anc) { if (done.has(anc)) { skip = true; break; } anc = anc.parent; }
    if (skip || !inst.dom?.isConnected) continue;
    const focusState = captureFocus(inst.dom);
    try {
      const nextDom = renderInstance(inst);
      inst.dom.replaceWith(nextDom);
      inst.dom = nextDom;
      restoreFocus(focusState);
      done.add(inst);
    } catch (err) {
      errors.push({ file: inst.id.split("#")[0], line: 0, column: 0, code: "E_RUNTIME", message: String(err?.message ?? err), frame: String(err?.stack ?? "") });
    }
  }
  return errors;
}
`;

const CLIENT_JS = `
import { apply } from "/runtime/hot.js";

let lastBuild = null;
let overlayHost = null;
let delay = 100;
let es = null;

function hideOverlay() {
  if (overlayHost) { overlayHost.remove(); overlayHost = null; }
}

function showOverlay(errors) {
  hideOverlay();
  overlayHost = document.createElement("bls-error-overlay");
  overlayHost.style.cssText = "position:fixed;inset:0;z-index:2147483647;";
  const root = overlayHost.attachShadow({ mode: "open" });
  const box = document.createElement("div");
  box.style.cssText = "position:fixed;inset:0;background:rgba(20,10,10,0.92);color:#ffd7d7;font:14px/1.5 monospace;padding:24px;overflow:auto;";
  const pre = document.createElement("pre");
  pre.textContent = errors.map((e) => (e.file || "") + ":" + (e.line || 0) + " " + (e.code || "") + " " + (e.message || "") + "\\n" + (e.frame || "")).join("\\n\\n");
  box.append(pre);
  root.append(box);
  document.documentElement.append(overlayHost);
}

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") hideOverlay();
});

function connect() {
  es = new EventSource("/@bls/events");
  es.onopen = () => { delay = 100; };
  es.onmessage = async (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === "hello") {
      if (lastBuild !== null && msg.build !== lastBuild) { location.reload(); return; }
      lastBuild = msg.build;
    } else if (msg.type === "reload") {
      location.reload();
    } else if (msg.type === "error") {
      lastBuild = msg.build;
      showOverlay(msg.errors || []);
    } else if (msg.type === "ok") {
      lastBuild = msg.build;
      hideOverlay();
    } else if (msg.type === "update") {
      lastBuild = msg.build;
      hideOverlay();
      try {
        await Promise.all((msg.modules || []).map((u) => import(u)));
      } catch {
        location.reload();
        return;
      }
      const runErrors = apply();
      if (runErrors.length) showOverlay(runErrors);
    }
  };
  es.onerror = () => {
    es.close();
    const wait = delay;
    delay = Math.min(delay * 2, 2000);
    setTimeout(connect, wait);
  };
}
connect();
`;

const INDEX_HTML = `<!doctype html><meta charset="utf-8"><title>Dev Fixture</title><div id="root"></div><script type="module" src="/@bls/client.js"></script><script type="module">import { App } from "/modules/app.js"; import { mount } from "/runtime/hot.js"; mount(document.getElementById("root"), App);</script>`;

await rebuild(true);

const server = createServer((req, res) => {
  const url = new URL(req.url, `http://${host}`);
  const p = url.pathname;
  if (p === "/@bls/events") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    clients.add(res);
    res.write(`data: ${JSON.stringify({ type: "hello", build })}\n\n`);
    if (lastErrors) res.write(`data: ${JSON.stringify({ type: "error", build, errors: lastErrors })}\n\n`);
    const timer = setInterval(() => { try { res.write(": ping\n\n"); } catch {} }, 15000);
    req.on("close", () => { clearInterval(timer); clients.delete(res); });
    return;
  }
  let body = null;
  let type = "text/javascript; charset=utf-8";
  if (p === "/" || p === "/index.html") { body = INDEX_HTML; type = "text/html; charset=utf-8"; }
  else if (p === "/@bls/client.js") body = CLIENT_JS;
  else if (p === "/runtime/hot.js") body = HOT_JS;
  else if (p.startsWith("/modules/")) {
    const mod = modules.get(p.slice("/modules/".length));
    if (mod !== undefined) body = rewriteImports(mod);
  }
  if (body === null) { res.writeHead(404, { "cache-control": "no-cache" }).end("not found"); return; }
  res.writeHead(200, { "content-type": type, "cache-control": "no-cache", etag: etag(body) }).end(body);
});

const watcher = watch(".", (_, filename) => {
  if (!filename || /\.(blsx?|js)$/.test(filename)) rebuild(false);
});

function listen(tryPort) {
  server.once("error", (err) => {
    if (!explicitPort && err.code === "EADDRINUSE") listen(tryPort + 1);
    else { console.error(err.message); process.exit(1); }
  });
  server.listen(tryPort, host, () => {
    const addr = server.address();
    console.log(`http://${host}:${addr.port}/`);
  });
}
listen(port);

function shutdown() {
  watcher.close();
  for (const c of clients) c.end();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
