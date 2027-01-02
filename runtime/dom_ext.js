import { adopt, batch, dispose, effect, scope, untrack } from "./ui.js";
import { onTaskError, trap, None } from "./core.js";
import { checkUrl } from "./services.js";
import { BsMap } from "./collections.js";

// ============================================================================
// Internal helpers
// ============================================================================

function toWellFormedStr(value) {
  const s = String(value);
  if (typeof s.toWellFormed === "function") {
    return s.toWellFormed();
  }
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += s[i] + s[i + 1];
        i++;
      } else {
        out += "\uFFFD";
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += "\uFFFD";
    } else {
      out += s[i];
    }
  }
  return out;
}

function unwrapOption(value) {
  if (value === null || value === undefined || value === None) return null;
  if (typeof value === "object" && "tag" in value) {
    if (value.tag === 0) return null;
    if (value.tag === 1) return unwrapOption(value._0);
  }
  return value;
}

function normalizeCssProp(prop) {
  const name = String(prop);
  if (name.startsWith("--")) return name;
  return name.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

function toFileHandle(f) {
  return {
    name: String(f?.name ?? ""),
    size: BigInt(f?.size ?? 0),
    mime: String(f?.type ?? ""),
    raw: f,
  };
}

function isFileLike(val) {
  return (
    val !== null &&
    typeof val === "object" &&
    (typeof val.arrayBuffer === "function" || typeof val.text === "function")
  );
}

// ============================================================================
// 1. Refs
// ============================================================================

export function mountRef(el, ctx, fn) {
  if (el == null || typeof fn !== "function") return () => {};
  const s = scope(() => { effect(() => untrack(() => fn(ctx, el))); });
  return () => dispose(s);
}

// ============================================================================
// 2. DomNode helpers
// ============================================================================

export function DomNode_focus(el) {
  el?.focus?.();
}

export function DomNode_blur(el) {
  el?.blur?.();
}

export function DomNode_scroll_into_view(el) {
  el?.scrollIntoView?.();
}

export function DomNode_scroll_to(el, x, y) {
  if (!el) return;
  const nx = Number.isFinite(Number(x)) ? Number(x) : 0;
  const ny = Number.isFinite(Number(y)) ? Number(y) : 0;
  if (typeof el.scrollTo === "function") {
    el.scrollTo(nx, ny);
  } else {
    if ("scrollLeft" in el) el.scrollLeft = nx;
    if ("scrollTop" in el) el.scrollTop = ny;
  }
}

export function DomNode_scroll_to_bottom(el) {
  if (!el) return;
  const h = Number(el.scrollHeight ?? 0);
  if (typeof el.scrollTo === "function") {
    el.scrollTo(Number(el.scrollLeft ?? 0), h);
  } else if ("scrollTop" in el) {
    el.scrollTop = h;
  }
}

export function DomNode_scroll_top(el) {
  return Number(el?.scrollTop ?? 0);
}

export function DomNode_scroll_left(el) {
  return Number(el?.scrollLeft ?? 0);
}

export function DomNode_scroll_height(el) {
  return Number(el?.scrollHeight ?? 0);
}

export function DomNode_client_height(el) {
  return Number(el?.clientHeight ?? 0);
}

export function DomNode_select(el) {
  el?.select?.();
}

export function DomNode_bounding_rect(el) {
  const r = el?.getBoundingClientRect?.();
  if (!r) {
    return { x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0 };
  }
  const left = Number(r.left ?? r.x ?? 0);
  const top = Number(r.top ?? r.y ?? 0);
  const width = Number(r.width ?? 0);
  const height = Number(r.height ?? 0);
  const x = Number(r.x ?? left);
  const y = Number(r.y ?? top);
  const right = Number(r.right ?? left + width);
  const bottom = Number(r.bottom ?? top + height);
  return { x, y, width, height, top, right, bottom, left };
}

export function DomNode_show_modal(el) {
  el?.showModal?.();
}

export function DomNode_close(el) {
  el?.close?.();
}

// ============================================================================
// 2b. Browser Storage & Clipboard helpers (SSR-safe, quota/permission-safe)
// ============================================================================

function getWebStorage(kind) {
  try {
    const s = kind === "session" ? globalThis.sessionStorage : globalThis.localStorage;
    if (s && typeof s.getItem === "function") return s;
  } catch {}
  return null;
}

function isServiceCtx(v) {
  return typeof v === "object" && v !== null;
}

function unpackStorage1(a, b) {
  return isServiceCtx(a) ? b : a;
}

function unpackStorage2(a, b, c) {
  return isServiceCtx(a) ? [b, c] : [a, b];
}

export function Storage_local_get(a, b) {
  const rawKey = unpackStorage1(a, b);
  if (rawKey === undefined || rawKey === null) return None;
  const key = String(rawKey);
  const s = getWebStorage("local");
  if (!s) return None;
  try {
    const val = s.getItem(key);
    return val === null || val === undefined ? None : { tag: 1, _0: toWellFormedStr(val) };
  } catch {
    return None;
  }
}

export function Storage_local_set(a, b, c) {
  const [rawKey, rawVal] = unpackStorage2(a, b, c);
  if (rawKey === undefined || rawKey === null || rawVal === undefined) return false;
  const s = getWebStorage("local");
  if (!s) return false;
  try {
    s.setItem(String(rawKey), String(rawVal));
    return true;
  } catch {
    return false;
  }
}

export function Storage_local_remove(a, b) {
  const rawKey = unpackStorage1(a, b);
  if (rawKey === undefined || rawKey === null) return;
  const s = getWebStorage("local");
  if (!s) return;
  try {
    s.removeItem(String(rawKey));
  } catch {}
}

export function Storage_local_clear() {
  const s = getWebStorage("local");
  if (!s) return;
  try {
    s.clear();
  } catch {}
}

export function Storage_session_get(a, b) {
  const rawKey = unpackStorage1(a, b);
  if (rawKey === undefined || rawKey === null) return None;
  const key = String(rawKey);
  const s = getWebStorage("session");
  if (!s) return None;
  try {
    const val = s.getItem(key);
    return val === null || val === undefined ? None : { tag: 1, _0: toWellFormedStr(val) };
  } catch {
    return None;
  }
}

export function Storage_session_set(a, b, c) {
  const [rawKey, rawVal] = unpackStorage2(a, b, c);
  if (rawKey === undefined || rawKey === null || rawVal === undefined) return false;
  const s = getWebStorage("session");
  if (!s) return false;
  try {
    s.setItem(String(rawKey), String(rawVal));
    return true;
  } catch {
    return false;
  }
}

export function Storage_session_remove(a, b) {
  const rawKey = unpackStorage1(a, b);
  if (rawKey === undefined || rawKey === null) return;
  const s = getWebStorage("session");
  if (!s) return;
  try {
    s.removeItem(String(rawKey));
  } catch {}
}

export function Storage_session_clear() {
  const s = getWebStorage("session");
  if (!s) return;
  try {
    s.clear();
  } catch {}
}

export async function Clipboard_write_text(a, b) {
  const rawText = unpackStorage1(a, b);
  if (rawText === undefined || rawText === null) return false;
  const text = String(rawText);
  try {
    const clip = globalThis.navigator?.clipboard;
    if (!clip || typeof clip.writeText !== "function") return false;
    await clip.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export async function Clipboard_read_text() {
  try {
    const clip = globalThis.navigator?.clipboard;
    if (!clip || typeof clip.readText !== "function") return None;
    const text = await clip.readText();
    return text === null || text === undefined ? None : { tag: 1, _0: toWellFormedStr(text) };
  } catch {
    return None;
  }
}

// ============================================================================
// 3. CSP-safe style:*
// ============================================================================

export function styleProp(el, prop, value) {
  if (!el || !el.style || prop == null) return;
  const cssProp = normalizeCssProp(prop);
  const unwrapped = unwrapOption(value);
  if (unwrapped === null || unwrapped === undefined) {
    el.style.removeProperty(cssProp);
    return;
  }
  const strVal = String(unwrapped);
  if (strVal === "") {
    el.style.removeProperty(cssProp);
    return;
  }
  el.style.setProperty(cssProp, strVal);
}

// ============================================================================
// 4. Extended Event + File / FormData API
// ============================================================================

export function Event_code(e) {
  return String(e?.code ?? "");
}

export function Event_ctrl_key(e) {
  return Boolean(e?.ctrlKey);
}

export function Event_meta_key(e) {
  return Boolean(e?.metaKey);
}

export function Event_shift_key(e) {
  return Boolean(e?.shiftKey);
}

export function Event_alt_key(e) {
  return Boolean(e?.altKey);
}

export function Event_repeat(e) {
  return Boolean(e?.repeat);
}

export function Event_is_composing(e) {
  return Boolean(e?.isComposing);
}

export function Event_client_x(e) {
  return Number(e?.clientX ?? 0);
}

export function Event_client_y(e) {
  return Number(e?.clientY ?? 0);
}

export function Event_page_x(e) {
  return Number(e?.pageX ?? 0);
}

export function Event_page_y(e) {
  return Number(e?.pageY ?? 0);
}

export function Event_offset_x(e) {
  return Number(e?.offsetX ?? 0);
}

export function Event_offset_y(e) {
  return Number(e?.offsetY ?? 0);
}

export function Event_button(e) {
  return Number(e?.button ?? 0);
}

export function Event_delta_x(e) {
  return Number(e?.deltaX ?? 0);
}

export function Event_delta_y(e) {
  return Number(e?.deltaY ?? 0);
}

export function Event_current_value(e) {
  return String(e?.currentTarget?.value ?? "");
}

export function Event_files(e) {
  const list =
    e?.currentTarget?.files ??
    e?.target?.files ??
    e?.dataTransfer?.files ??
    e?.clipboardData?.files;
  if (!list) return [];
  return Array.from(list, toFileHandle);
}

export async function File_bytes(f) {
  const raw = f?.raw ?? f;
  if (typeof raw?.bytes === "function") {
    const b = await raw.bytes();
    return b instanceof Uint8Array ? b : new Uint8Array(b);
  }
  if (typeof raw?.arrayBuffer === "function") {
    return new Uint8Array(await raw.arrayBuffer());
  }
  trap("File_bytes: invalid File handle");
}

export async function File_text(f) {
  const raw = f?.raw ?? f;
  if (typeof raw?.text === "function") {
    return String(await raw.text());
  }
  if (typeof raw?.arrayBuffer === "function") {
    return new TextDecoder().decode(await raw.arrayBuffer());
  }
  trap("File_text: invalid File handle");
}

export function Event_form_data(e) {
  const rawFields = new Map();
  const files = [];

  const appendField = (key, value) => {
    const k = String(key);
    let arr = rawFields.get(k);
    if (!arr) {
      arr = [];
      rawFields.set(k, arr);
    }
    arr.push(String(value));
  };

  let fd = null;
  const target = e?.currentTarget ?? e?.target ?? null;

  if (e?.formData && typeof e.formData.entries === "function") {
    fd = e.formData;
  } else if (
    target &&
    typeof target.entries === "function" &&
    typeof FormData === "function" &&
    target instanceof FormData
  ) {
    fd = target;
  } else if (target && typeof FormData === "function") {
    try {
      fd = new FormData(target);
    } catch {
      fd = null;
    }
  }

  if (fd) {
    for (const [key, val] of fd.entries()) {
      if (isFileLike(val)) {
        files.push(toFileHandle(val));
      } else {
        appendField(key, val);
      }
    }
  } else if (target && Array.isArray(target.elements)) {
    for (const el of target.elements) {
      if (!el || !el.name || el.disabled) continue;
      if ((el.type === "checkbox" || el.type === "radio") && !el.checked) continue;
      if (el.type === "file" && el.files) {
        for (const f of Array.from(el.files)) {
          files.push(toFileHandle(f));
        }
      } else {
        appendField(el.name, el.value ?? "");
      }
    }
  }

  const fields = new BsMap();
  for (const [k, list] of rawFields) {
    fields.entries.set(k, [k, list]);
  }
  return { fields, files };
}

// ============================================================================
// 5. Event modifiers & window/document listeners
// ============================================================================

function attachListener(target, event, f, ctx, opts) {
  if (!target || typeof target.addEventListener !== "function" || typeof f !== "function") {
    return () => {};
  }

  const listenerOpts = opts
    ? {
        passive: Boolean(opts.passive),
        capture: Boolean(opts.capture),
        once: Boolean(opts.once),
      }
    : undefined;

  const handler = (e) => {
    batch(() => {
      try {
        const res = f(ctx, e);
        if (res && typeof res.then === "function") {
          res.catch((err) => onTaskError(err));
        }
      } catch (err) {
        onTaskError(err);
      }
    });
  };

  target.addEventListener(event, handler, listenerOpts);

  let disposed = false;
  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    target.removeEventListener(event, handler, listenerOpts);
  };

  adopt(cleanup);
  return cleanup;
}

export function onMod(el, name, f, ctx, opts) {
  return attachListener(el, name, f, ctx, opts);
}

export function Dom_on_window(event, ctx, f) {
  const win = typeof globalThis !== "undefined" ? globalThis.window : undefined;
  return attachListener(win, event, f, ctx, undefined);
}

export function Dom_on_document(event, ctx, f) {
  const doc = typeof globalThis !== "undefined" ? globalThis.document : undefined;
  return attachListener(doc, event, f, ctx, undefined);
}

// ============================================================================
// 6 & 7. URL validation, TrustedHtml sanitizer, setHtml/htmlOut, spreadAttrs
// ============================================================================

const DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i;
const SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;
const ALLOWED_SCHEMES = new Set(["http", "https", "mailto"]);

const URL_ATTRS = new Set([
  "href",
  "src",
  "action",
  "formaction",
  "xlink:href",
  "poster",
  "data",
  "cite",
  "background",
  "ping",
]);

export function checkUrlAllowImage(tag, attr, url) {
  if (typeof url !== "string") return false;
  const normTag = String(tag ?? "").toLowerCase();
  const normAttr = String(attr ?? "").toLowerCase();

  // Strip ASCII control characters (tabs, CR, LF, NUL, etc.) before scheme inspection.
  const cleaned = url.replace(/[\u0000-\u001F\u007F]+/g, "").trim();
  if (cleaned === "") return false;
  if (/^[/\\]{2}/.test(cleaned) || cleaned.startsWith("\\")) return false;

  // Allow base64 raster data URLs strictly on <img src>.
  if (normTag === "img" && normAttr === "src" && /^data:/i.test(cleaned)) {
    const m = DATA_IMAGE_RE.exec(cleaned);
    if (!m) return false;
    const payload = m[1].replace(/\s+/g, "");
    return payload.length > 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(payload);
  }

  // Enforce allowlisted schemes or safe relative URLs.
  const schemeMatch = SCHEME_RE.exec(cleaned);
  if (schemeMatch) {
    if (!ALLOWED_SCHEMES.has(schemeMatch[1].toLowerCase())) {
      return false;
    }
  } else {
    if (cleaned.startsWith("//")) return false;
    if (
      !cleaned.startsWith("/") &&
      !cleaned.startsWith("#") &&
      !cleaned.startsWith("?") &&
      !cleaned.startsWith("./") &&
      !cleaned.startsWith("../")
    ) {
      if (cleaned.includes(":")) return false;
    }
  }

  try {
    const res = checkUrl(cleaned);
    if (res === false || res === null) return false;
  } catch {
    return false;
  }
  return true;
}

export function urlAllowImage(raw) {
  if (!checkUrlAllowImage("img", "src", raw)) {
    trap("panic", "refused URL " + raw);
  }
  return String(raw);
}

const ALLOWED_TAGS = new Set([
  "p",
  "br",
  "b",
  "i",
  "em",
  "strong",
  "a",
  "ul",
  "ol",
  "li",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "blockquote",
  "pre",
  "code",
  "span",
  "div",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
  "img",
  "hr",
]);

const VOID_TAGS = new Set(["br", "hr", "img"]);

const DROP_CONTENT_TAGS = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "svg",
  "math",
  "template",
  "noscript",
  "textarea",
  "title",
  "xmp",
  "noembed",
  "noframes",
]);

const RAW_TEXT_DROP_TAGS = new Set([
  "script",
  "style",
  "iframe",
  "textarea",
  "title",
  "noscript",
  "xmp",
  "noembed",
  "noframes",
]);

const GLOBAL_ALLOWED_ATTRS = new Set(["class", "title", "dir", "lang", "role"]);

const TAG_ALLOWED_ATTRS = new Map([
  ["a", new Set(["href", "target", "rel"])],
  ["img", new Set(["src", "alt", "width", "height", "loading", "decoding"])],
  ["th", new Set(["colspan", "rowspan", "scope"])],
  ["td", new Set(["colspan", "rowspan"])],
  ["ol", new Set(["start", "type", "reversed"])],
]);

const ALLOWED_TARGETS = new Set(["_blank", "_self", "_parent", "_top"]);

const NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00A0",
  colon: ":",
  tab: "\t",
  newline: "\n",
  sol: "/",
  bsol: "\\",
  lpar: "(",
  rpar: ")",
  semi: ";",
};

function decodeHtmlEntities(str) {
  return str.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);?/g, (match, entity) => {
    if (entity[0] === "#") {
      const isHex = entity[1] === "x" || entity[1] === "X";
      const num = parseInt(isHex ? entity.slice(2) : entity.slice(1), isHex ? 16 : 10);
      if (!Number.isFinite(num) || num <= 0 || num > 0x10ffff || (num >= 0xd800 && num <= 0xdfff)) {
        return "\uFFFD";
      }
      return String.fromCodePoint(num);
    }
    const lower = entity.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, lower)) {
      return NAMED_ENTITIES[lower];
    }
    return match;
  });
}

function escapeText(str) {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(str) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function isAsciiAlpha(ch) {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function isTagNameChar(ch) {
  const c = ch.charCodeAt(0);
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    (c >= 48 && c <= 57) ||
    c === 45 ||
    c === 58
  );
}

function isWhitespace(ch) {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

export function TrustedHtml_unsafe_from_str(a, b) {
  const raw = b !== undefined ? b : a;
  return { __bls_html: toWellFormedStr(raw) };
}

export function TrustedHtml_sanitize(s) {
  const input = toWellFormedStr(s ?? "");
  const len = input.length;
  let i = 0;
  let out = "";
  const openStack = [];
  let dropTag = null;
  let dropDepth = 0;

  while (i < len) {
    if (dropTag !== null) {
      const lt = input.indexOf("<", i);
      if (lt === -1) break;
      i = lt;

      if (i + 2 < len && input[i + 1] === "/" && isAsciiAlpha(input[i + 2])) {
        let j = i + 2;
        while (j < len && isTagNameChar(input[j])) j++;
        const closeName = input.slice(i + 2, j).toLowerCase();
        if (
          closeName === dropTag &&
          (j >= len || isWhitespace(input[j]) || input[j] === ">" || input[j] === "/")
        ) {
          const gt = input.indexOf(">", j);
          i = gt === -1 ? len : gt + 1;
          dropDepth--;
          if (dropDepth <= 0) {
            dropTag = null;
            dropDepth = 0;
          }
          continue;
        }
      }

      if (!RAW_TEXT_DROP_TAGS.has(dropTag) && i + 1 < len && isAsciiAlpha(input[i + 1])) {
        let j = i + 1;
        while (j < len && isTagNameChar(input[j])) j++;
        const openName = input.slice(i + 1, j).toLowerCase();
        if (
          openName === dropTag &&
          (j >= len || isWhitespace(input[j]) || input[j] === ">" || input[j] === "/")
        ) {
          const gt = input.indexOf(">", j);
          i = gt === -1 ? len : gt + 1;
          dropDepth++;
          continue;
        }
      }

      i++;
      continue;
    }

    if (input[i] !== "<") {
      const nextLt = input.indexOf("<", i);
      const end = nextLt === -1 ? len : nextLt;
      const text = decodeHtmlEntities(input.slice(i, end));
      out += escapeText(text);
      i = end;
      continue;
    }

    if (input.startsWith("<!--", i)) {
      const endComment = input.indexOf("-->", i + 4);
      i = endComment === -1 ? len : endComment + 3;
      continue;
    }

    if (input.startsWith("<![CDATA[", i)) {
      const endCdata = input.indexOf("]]>", i + 9);
      i = endCdata === -1 ? len : endCdata + 3;
      continue;
    }

    if (i + 1 < len && (input[i + 1] === "!" || input[i + 1] === "?")) {
      const gt = input.indexOf(">", i + 2);
      i = gt === -1 ? len : gt + 1;
      continue;
    }

    if (i + 1 < len && input[i + 1] === "/") {
      if (i + 2 < len && isAsciiAlpha(input[i + 2])) {
        let j = i + 2;
        while (j < len && isTagNameChar(input[j])) j++;
        const closeTag = input.slice(i + 2, j).toLowerCase();
        const gt = input.indexOf(">", j);
        i = gt === -1 ? len : gt + 1;

        if (ALLOWED_TAGS.has(closeTag) && !VOID_TAGS.has(closeTag)) {
          const stackIdx = openStack.lastIndexOf(closeTag);
          if (stackIdx !== -1) {
            while (openStack.length > stackIdx) {
              out += `</${openStack.pop()}>`;
            }
          }
        }
        continue;
      }
      const gt = input.indexOf(">", i + 2);
      i = gt === -1 ? len : gt + 1;
      continue;
    }

    if (i + 1 < len && isAsciiAlpha(input[i + 1])) {
      let j = i + 1;
      while (j < len && isTagNameChar(input[j])) j++;
      const tag = input.slice(i + 1, j).toLowerCase();

      const attrs = [];
      let selfClosing = false;

      while (j < len) {
        while (j < len && isWhitespace(input[j])) j++;
        if (j >= len) break;
        if (input[j] === ">") {
          j++;
          break;
        }
        if (input[j] === "/") {
          j++;
          while (j < len && isWhitespace(input[j])) j++;
          if (j < len && input[j] === ">") {
            selfClosing = true;
            j++;
            break;
          }
          continue;
        }

        const nameStart = j;
        while (
          j < len &&
          !isWhitespace(input[j]) &&
          input[j] !== "=" &&
          input[j] !== ">" &&
          input[j] !== "/"
        ) {
          j++;
        }
        const attrName = input.slice(nameStart, j).toLowerCase();
        let attrVal = "";

        while (j < len && isWhitespace(input[j])) j++;
        if (j < len && input[j] === "=") {
          j++;
          while (j < len && isWhitespace(input[j])) j++;
          if (j < len && (input[j] === '"' || input[j] === "'")) {
            const quote = input[j++];
            const valStart = j;
            while (j < len && input[j] !== quote) j++;
            attrVal = input.slice(valStart, j);
            if (j < len && input[j] === quote) j++;
          } else {
            const valStart = j;
            while (j < len && !isWhitespace(input[j]) && input[j] !== ">") j++;
            attrVal = input.slice(valStart, j);
          }
        }

        if (attrName) {
          attrs.push([attrName, attrVal]);
        }
      }

      i = j;

      if (DROP_CONTENT_TAGS.has(tag)) {
        if (tag !== "embed") {
          dropTag = tag;
          dropDepth = 1;
        }
        continue;
      }

      if (!ALLOWED_TAGS.has(tag)) {
        continue;
      }

      const tagSpecific = TAG_ALLOWED_ATTRS.get(tag);
      const seenAttrs = new Set();
      const keptAttrs = [];
      let isBlankTarget = false;
      let relIdx = -1;

      for (const [attrName, rawVal] of attrs) {
        if (seenAttrs.has(attrName)) continue;
        if (attrName.startsWith("on") || attrName === "srcdoc" || attrName === "style") {
          continue;
        }
        const allowed =
          GLOBAL_ALLOWED_ATTRS.has(attrName) ||
          (tagSpecific !== undefined && tagSpecific.has(attrName));
        if (!allowed) continue;

        const decodedVal = decodeHtmlEntities(rawVal);

        if (URL_ATTRS.has(attrName)) {
          if (!checkUrlAllowImage(tag, attrName, decodedVal)) {
            continue;
          }
        }

        if (attrName === "target") {
          const lowerTarget = decodedVal.toLowerCase();
          if (!ALLOWED_TARGETS.has(lowerTarget)) {
            continue;
          }
          if (lowerTarget === "_blank") {
            isBlankTarget = true;
          }
        }

        seenAttrs.add(attrName);
        if (attrName === "rel") relIdx = keptAttrs.length;
        keptAttrs.push([attrName, decodedVal]);
      }

      if (isBlankTarget) {
        if (relIdx !== -1) {
          const tokens = keptAttrs[relIdx][1]
            .split(/\s+/)
            .filter((t) => t && t.toLowerCase() !== "opener");
          const lowerTokens = new Set(tokens.map((t) => t.toLowerCase()));
          if (!lowerTokens.has("noopener")) tokens.push("noopener");
          if (!lowerTokens.has("noreferrer")) tokens.push("noreferrer");
          keptAttrs[relIdx][1] = tokens.join(" ");
        } else {
          keptAttrs.push(["rel", "noopener noreferrer"]);
        }
      }

      let serializedAttrs = "";
      for (const [attrName, val] of keptAttrs) {
        serializedAttrs += ` ${attrName}="${escapeAttr(val)}"`;
      }

      out += `<${tag}${serializedAttrs}>`;
      if (!VOID_TAGS.has(tag)) {
        openStack.push(tag);
      }
      continue;
    }

    out += "&lt;";
    i++;
  }

  while (openStack.length > 0) {
    out += `</${openStack.pop()}>`;
  }

  return { __bls_html: toWellFormedStr(out) };
}

function assertTrustedHtml(trusted, caller) {
  if (trusted === null || typeof trusted !== "object" || typeof trusted.__bls_html !== "string") {
    trap(`${caller}: expected TrustedHtml value`);
  }
}

export function setHtml(el, trusted) {
  assertTrustedHtml(trusted, "setHtml");
  if (el != null) {
    el.innerHTML = trusted.__bls_html;
  }
}

export function htmlOut(trusted) {
  assertTrustedHtml(trusted, "htmlOut");
  return trusted.__bls_html;
}

const FORBIDDEN_SPREAD_ATTRS = new Set([
  "style",
  "is",
  "srcdoc",
  "innerhtml",
  "outerhtml",
  "__proto__",
  "constructor",
  "prototype",
]);
const SVG_ANIM_TAGS = new Set(["animate", "set", "animatetransform", "animatemotion"]);
const SVG_ANIM_ATTRS = new Set(["attributename", "href", "xlink:href", "from", "to", "values"]);

const spreadPrev = /*#__PURE__*/ new WeakMap();

export function spreadAttrs(el, map) {
  if (el == null) return;
  const prev = spreadPrev.get(el);
  if (map == null) {
    if (prev) {
      for (const origKey of prev.values()) el.removeAttribute?.(origKey);
      spreadPrev.delete(el);
    }
    return;
  }

  let entries;
  if (typeof map.entries === "function") {
    entries = map.entries();
  } else if (typeof map[Symbol.iterator] === "function") {
    entries = map;
  } else if (typeof map === "object") {
    entries = Object.entries(map);
  } else {
    return;
  }

  const tagName = String(el.localName ?? el.tagName ?? "").toLowerCase();
  const next = new Map();

  for (const [rawKey, rawVal] of entries) {
    const key = String(rawKey);
    const lower = key.toLowerCase();

    if (lower.startsWith("on")) {
      trap("panic", `spreadAttrs: forbidden event attribute "${key}"`);
    }
    if (FORBIDDEN_SPREAD_ATTRS.has(lower)) {
      trap("panic", `spreadAttrs: forbidden attribute "${key}"`);
    }
    if (SVG_ANIM_TAGS.has(tagName) && SVG_ANIM_ATTRS.has(lower)) {
      trap("panic", `spreadAttrs: forbidden SVG animation attribute "${key}"`);
    }

    const unwrapped = unwrapOption(rawVal);
    if (unwrapped === null || unwrapped === undefined || unwrapped === false) {
      el.removeAttribute?.(key);
      next.delete(lower);
      continue;
    }

    if (unwrapped === true) {
      el.setAttribute?.(key, "");
      next.set(lower, key);
      continue;
    }

    const strVal = String(unwrapped);
    if (URL_ATTRS.has(lower)) {
      if (!checkUrlAllowImage(tagName, lower, strVal)) {
        trap("panic", `spreadAttrs: unsafe URL for attribute "${key}"`);
      }
    }

    el.setAttribute?.(key, strVal);
    next.set(lower, key);
  }

  if (prev) {
    for (const [lower, origKey] of prev) {
      if (!next.has(lower)) el.removeAttribute?.(origKey);
    }
  }
  spreadPrev.set(el, next);
}
