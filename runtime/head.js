import { adopt, effect } from "./ui.js";
import { textOut } from "./html.js";

const HEAD_ATTR = "data-bls-head";
const VALID_ATTR_KEY_RE = /^[A-Za-z_:][A-Za-z0-9_.:-]*$/;
const escAttr = (v) => String(v).replace(/[&"\r]/g, (c) => (c === "&" ? "&amp;" : c === '"' ? "&quot;" : "&#13;"));

function escapeCssAttrVal(v) {
  return String(v).replace(/[\\"\u0000-\u001F\u007F]/g, (ch) => {
    if (ch === "\\" || ch === '"') return "\\" + ch;
    return "\\" + ch.charCodeAt(0).toString(16) + " ";
  });
}

let activeHead = null;
let headMountSeq = 0;

/**
 * Escapes `<` to `\u003c` so JSON-LD payloads cannot break out of a `<script>` tag.
 * @param {string} json
 * @returns {string}
 */
export function escapeJsonLd(json) {
  return String(json ?? "").replace(/</g, "\\u003c");
}

/**
 * Normalizes a tag descriptor into its canonical type and attributes.
 * Accepts either `{ tag, ... }` or `{ type, ... }` (with `props`/`attrs` optional).
 * @param {object} raw
 */
function normalizeTag(raw) {
  const type = raw.tag ?? raw.type;
  const attrs = raw.attrs ?? raw.props ?? null;

  const getAttr = (name) => {
    if (raw[name] !== undefined) return raw[name];
    if (attrs && attrs[name] !== undefined) return attrs[name];
    return undefined;
  };

  const mergedAttrs = {};
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== undefined && v !== null && v !== false && VALID_ATTR_KEY_RE.test(k)) {
        mergedAttrs[k] = v;
      }
    }
  }
  for (const [k, v] of Object.entries(raw)) {
    if (
      k === "tag" ||
      k === "type" ||
      k === "key" ||
      k === "attrs" ||
      k === "props" ||
      k === "text" ||
      k === "children" ||
      k === "json"
    ) {
      continue;
    }
    if (v !== undefined && v !== null && v !== false && VALID_ATTR_KEY_RE.test(k)) {
      mergedAttrs[k] = v;
    }
  }

  return {
    type,
    key: raw.key,
    text: raw.text ?? raw.children,
    json: raw.json,
    attrs: mergedAttrs,
    getAttr,
  };
}

/**
 * Computes the deduplication key for a normalized head tag.
 * @param {ReturnType<typeof normalizeTag>} norm
 * @param {{ seq: number }} collector
 * @returns {string}
 */
function resolveHeadKey(norm, collector) {
  const next = () => (typeof collector.nextSeq === "function" ? collector.nextSeq() : collector.seq++);
  if (norm.type === "json_ld") {
    return "jsonld:" + (norm.key ?? next());
  }
  if (norm.key !== undefined && norm.key !== null) {
    return String(norm.key);
  }
  if (norm.type === "title") {
    return "title";
  }
  if (norm.type === "meta") {
    const name = norm.getAttr("name");
    if (name !== undefined && name !== null) return "meta:name:" + name;
    const prop = norm.getAttr("property");
    if (prop !== undefined && prop !== null) return "meta:prop:" + prop;
    if (norm.getAttr("charset") !== undefined && norm.getAttr("charset") !== null) {
      return "meta:charset";
    }
    return "meta:" + next();
  }
  if (norm.type === "link") {
    const rel = norm.getAttr("rel");
    if (rel === "canonical") return "link:canonical";
    return "link:" + next();
  }
  return `${norm.type}:${next()}`;
}

/**
 * Creates a request-scoped head collector.
 */
export function createHeadCollector() {
  const collector = {
    entries: new Map(),
    seq: 0,
    nextSeq() {
      return collector.seq++;
    },
    add(tag) {
      if (!tag) return;
      const norm = normalizeTag(tag);
      const key = resolveHeadKey(norm, collector);
      collector.entries.set(key, { ...norm, key });
    },
    render(nonce) {
      return renderHead(collector, nonce !== undefined ? { nonce } : undefined);
    },
  };
  return collector;
}

/**
 * Fallback dynamic scope for SSR when an `out` array does not carry `out.head`.
 * Always restores the previous collector in `finally`.
 * @template T
 * @param {ReturnType<typeof createHeadCollector>} collector
 * @param {() => T} fn
 * @returns {T}
 */
export function withHead(collector, fn) {
  const prev = activeHead;
  activeHead = collector;
  try {
    return fn();
  } finally {
    activeHead = prev;
  }
}

/**
 * Resolves the head collector for a given SSR `out` array.
 * Prefers `out.head` for concurrent-SSR safety, falling back to `withHead`.
 * @param {any} out
 */
function getCollector(out) {
  return out?.head ?? activeHead;
}

/**
 * Registers head tags into `out.head` (or the active `withHead` collector).
 * Emits nothing into `<body>`.
 * @param {any} out
 * @param {Array<object> | object} tags
 */
export function headOut(out, tags) {
  const collector = getCollector(out);
  if (!collector || !tags) return;
  if (Array.isArray(tags)) {
    for (let i = 0; i < tags.length; i++) {
      collector.add(tags[i]);
    }
  } else {
    collector.add(tags);
  }
}

/**
 * Registers an XSS-safe JSON-LD `<script>` tag into `out.head`.
 * @param {any} out
 * @param {string | number | undefined} key
 * @param {string} jsonStr
 */
export function jsonLdOut(out, key, jsonStr) {
  headOut(out, {
    tag: "json_ld",
    key,
    json: escapeJsonLd(jsonStr),
  });
}

function formatAttrs(attrs) {
  let out = "";
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false || !VALID_ATTR_KEY_RE.test(k)) continue;
    if (v === true) {
      out += ` ${k}`;
    } else {
      out += ` ${k}="${escAttr(String(v))}"`;
    }
  }
  return out;
}

/**
 * Renders collected head tags into an HTML string.
 * @param {ReturnType<typeof createHeadCollector>} collector
 * @param {{ nonce?: string }} [options]
 * @returns {string}
 */
export function renderHead(collector, { nonce } = {}) {
  if (!collector || !collector.entries) return "";
  const nonceAttr =
    nonce !== undefined && nonce !== null && nonce !== ""
      ? ` nonce="${escAttr(String(nonce))}"`
      : "";
  const parts = [];

  for (const entry of collector.entries.values()) {
    if (entry.type === "title") {
      const text = entry.text ?? entry.attrs.content ?? "";
      parts.push(`<title>${textOut(String(text))}</title>`);
    } else if (entry.type === "meta") {
      parts.push(
        `<meta ${HEAD_ATTR}="${escAttr(entry.key)}"${formatAttrs(entry.attrs)}>`
      );
    } else if (entry.type === "link") {
      parts.push(
        `<link ${HEAD_ATTR}="${escAttr(entry.key)}"${formatAttrs(entry.attrs)}>`
      );
    } else if (entry.type === "json_ld") {
      const safeJson = escapeJsonLd(entry.json ?? entry.text ?? "");
      parts.push(
        `<script type="application/ld+json"${nonceAttr} ${HEAD_ATTR}="${escAttr(entry.key)}">${safeJson}</script>`
      );
    }
  }

  return parts.join("\n");
}

function findHeadElement(head, key) {
  if (!head) return null;
  if (typeof head.querySelector === "function") {
    try {
      const found = head.querySelector(`[${HEAD_ATTR}="${escapeCssAttrVal(key)}"]`);
      if (found) return found;
    } catch {
      // Fall through to exact attribute scan
    }
  }
  const children = head.children ?? head.childNodes ?? [];
  for (let i = 0; i < children.length; i++) {
    const el = children[i];
    if (el && typeof el.getAttribute === "function" && el.getAttribute(HEAD_ATTR) === key) {
      return el;
    }
  }
  return null;
}

function snapshotElement(el) {
  const attrs = new Map();
  if (el.attributes) {
    for (const attr of Array.from(el.attributes)) {
      attrs.set(attr.name, attr.value);
    }
  }
  return { attrs, textContent: el.textContent };
}

function restoreElement(el, snap) {
  if (el.attributes) {
    for (const attr of Array.from(el.attributes)) {
      if (!snap.attrs.has(attr.name)) {
        el.removeAttribute(attr.name);
      }
    }
  }
  for (const [k, v] of snap.attrs.entries()) {
    el.setAttribute(k, v);
  }
  if (snap.textContent !== undefined) {
    el.textContent = snap.textContent;
  }
}

function applyElementProps(el, entry) {
  el.setAttribute(HEAD_ATTR, entry.key);
  if (entry.type === "json_ld") {
    el.setAttribute("type", "application/ld+json");
    const safeJson = escapeJsonLd(entry.json ?? entry.text ?? "");
    if (el.textContent !== safeJson) {
      el.textContent = safeJson;
    }
    return;
  }

  // Remove stale attributes (except data-bls-head) when updating an existing node
  if (el.attributes) {
    for (const attr of Array.from(el.attributes)) {
      if (attr.name !== HEAD_ATTR && !(attr.name in entry.attrs)) {
        el.removeAttribute(attr.name);
      }
    }
  }
  for (const [k, v] of Object.entries(entry.attrs)) {
    if (v === undefined || v === null || v === false || !VALID_ATTR_KEY_RE.test(k)) continue;
    el.setAttribute(k, v === true ? "" : String(v));
  }
}

function tagNameForEntry(entry) {
  return entry.type === "json_ld" ? "script" : entry.type;
}

/**
 * Mounts reactive head metadata inside `render(() => ...)` / `effect(...)`.
 * Reuses SSR-rendered `[data-bls-head="key"]` tags without flicker and restores
 * previous `<title>` / SSR nodes or removes created nodes on `adopt` unmount.
 * @param {() => Array<object> | object} tagsFn
 */
export function headMount(tagsFn) {
  if (typeof document === "undefined" || !document.head) return;

  const head = document.head;
  const initialTitle = document.title;
  let hadTitle = false;

  /** @type {Map<string, { el: any, created: boolean, snapshot: any }>} */
  const owned = new Map();

  const cleanupKey = (key) => {
    const rec = owned.get(key);
    if (!rec) return;
    owned.delete(key);
    if (rec.created) {
      if (typeof rec.el.remove === "function") {
        rec.el.remove();
      } else if (head.removeChild) {
        head.removeChild(rec.el);
      }
    } else if (rec.snapshot) {
      restoreElement(rec.el, rec.snapshot);
    }
  };

  const cleanupAll = () => {
    if (hadTitle) {
      document.title = initialTitle;
      hadTitle = false;
    }
    for (const key of Array.from(owned.keys())) {
      cleanupKey(key);
    }
  };

  const slotKeys = [];

  adopt(cleanupAll);

  effect(() => {
    const raw = typeof tagsFn === "function" ? tagsFn() : tagsFn;
    const list = !raw ? [] : Array.isArray(raw) ? raw : [raw];

    let slotIdx = 0;
    const tempCollector = {
      nextSeq() {
        const idx = slotIdx++;
        if (slotKeys[idx] === undefined) slotKeys[idx] = headMountSeq++;
        return slotKeys[idx];
      },
    };
    const nextEntries = new Map();
    for (let i = 0; i < list.length; i++) {
      if (!list[i]) continue;
      const norm = normalizeTag(list[i]);
      if (
        norm.type !== "title" &&
        norm.type !== "meta" &&
        norm.type !== "link" &&
        norm.type !== "json_ld"
      ) {
        continue;
      }
      const key = resolveHeadKey(norm, tempCollector);
      nextEntries.set(key, { ...norm, key });
    }

    // Handle <title>
    if (nextEntries.has("title")) {
      const titleEntry = nextEntries.get("title");
      nextEntries.delete("title");
      const nextTitle = String(titleEntry.text ?? titleEntry.attrs.content ?? "");
      hadTitle = true;
      if (document.title !== nextTitle) {
        document.title = nextTitle;
      }
    } else if (hadTitle) {
      document.title = initialTitle;
      hadTitle = false;
    }

    // Remove or restore keys no longer emitted
    for (const key of Array.from(owned.keys())) {
      if (!nextEntries.has(key)) {
        cleanupKey(key);
      }
    }

    // Create or reuse/update current keys
    for (const [key, entry] of nextEntries.entries()) {
      let rec = owned.get(key);
      if (!rec) {
        const existing = findHeadElement(head, key);
        if (existing) {
          rec = { el: existing, created: false, snapshot: snapshotElement(existing) };
        } else {
          const el = document.createElement(tagNameForEntry(entry));
          applyElementProps(el, entry);
          head.appendChild(el);
          rec = { el, created: true, snapshot: null };
        }
        owned.set(key, rec);
      }
      applyElementProps(rec.el, entry);
    }
  });
}

/**
 * Reactively mounts an XSS-safe JSON-LD `<script>` tag in `document.head`.
 * @param {string | number} key
 * @param {() => string | string} jsonStrFn
 */
export function jsonLdMount(key, jsonStrFn) {
  headMount(() => ({
    tag: "json_ld",
    key,
    json: escapeJsonLd(typeof jsonStrFn === "function" ? jsonStrFn() : jsonStrFn),
  }));
}
