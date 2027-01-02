import test from "node:test";
import assert from "node:assert/strict";

import { adopt, dispose, effect, scope, signal } from "./ui.js";
import { None } from "./core.js";
import { BsMap } from "./collections.js";
import {
  mountRef,
  DomNode_focus,
  DomNode_blur,
  DomNode_scroll_into_view,
  DomNode_scroll_to,
  DomNode_scroll_to_bottom,
  DomNode_scroll_top,
  DomNode_scroll_left,
  DomNode_scroll_height,
  DomNode_client_height,
  DomNode_select,
  DomNode_bounding_rect,
  DomNode_show_modal,
  DomNode_close,
  Storage_local_get,
  Storage_local_set,
  Storage_local_remove,
  Storage_local_clear,
  Storage_session_get,
  Storage_session_set,
  Storage_session_remove,
  Storage_session_clear,
  Clipboard_write_text,
  Clipboard_read_text,
  styleProp,
  Event_code,
  Event_ctrl_key,
  Event_meta_key,
  Event_shift_key,
  Event_alt_key,
  Event_repeat,
  Event_is_composing,
  Event_client_x,
  Event_client_y,
  Event_page_x,
  Event_page_y,
  Event_offset_x,
  Event_offset_y,
  Event_button,
  Event_delta_x,
  Event_delta_y,
  Event_current_value,
  Event_files,
  File_bytes,
  File_text,
  Event_form_data,
  onMod,
  Dom_on_window,
  Dom_on_document,
  TrustedHtml_unsafe_from_str,
  TrustedHtml_sanitize,
  setHtml,
  htmlOut,
  checkUrlAllowImage,
  urlAllowImage,
  spreadAttrs,
} from "./dom_ext.js";

function createMockTarget() {
  const listeners = [];
  return {
    listeners,
    addEventListener(type, fn, opts) {
      listeners.push({ type, fn, opts });
    },
    removeEventListener(type, fn, opts) {
      const idx = listeners.findIndex(
        (l) =>
          l.type === type &&
          l.fn === fn &&
          Boolean(l.opts?.capture) === Boolean(opts?.capture)
      );
      if (idx !== -1) listeners.splice(idx, 1);
    },
    dispatch(type, event) {
      for (const l of [...listeners]) {
        if (l.type === type) {
          l.fn(event);
          if (l.opts?.once) {
            this.removeEventListener(type, l.fn, l.opts);
          }
        }
      }
    },
  };
}

function unwrapMapValue(val) {
  if (val && typeof val === "object" && "tag" in val) {
    return val.tag === 1 ? val._0 : undefined;
  }
  return val;
}

function makeBsMap(pairs) {
  const m = new BsMap();
  for (const [k, v] of pairs) {
    m.entries.set(k, [k, v]);
  }
  return m;
}

// ============================================================================
// TrustedHtml_sanitize XSS & allowlist tests
// ============================================================================

test("TrustedHtml_sanitize strips <script>, <style>, <iframe>, <object>, <embed>, <svg>, <math>", () => {
  assert.equal(htmlOut(TrustedHtml_sanitize("<p>Hello</p><script>alert(1)</script>")), "<p>Hello</p>");
  assert.equal(htmlOut(TrustedHtml_sanitize("<ScRiPt type='text/javascript'>evil()</ScRiPt>safe")), "safe");
  assert.equal(htmlOut(TrustedHtml_sanitize("<style>body{display:none}</style><p>ok</p>")), "<p>ok</p>");
  assert.equal(
    htmlOut(TrustedHtml_sanitize('<iframe srcdoc="<script>alert(1)</script>">fallback</iframe>ok')),
    "ok"
  );
  assert.equal(
    htmlOut(TrustedHtml_sanitize('<object data="evil.swf">bad</object><embed src="x">ok')),
    "ok"
  );
  assert.equal(htmlOut(TrustedHtml_sanitize('<svg onload="alert(1)"><circle r="10"/></svg>hi')), "hi");
  assert.equal(
    htmlOut(TrustedHtml_sanitize("<svg><svg></svg><script>alert(1)</script></svg>after")),
    "after"
  );
  assert.equal(htmlOut(TrustedHtml_sanitize("<math><mi>x</mi></math>text")), "text");
  assert.equal(
    htmlOut(
      TrustedHtml_sanitize(
        '<link rel="stylesheet" href="x"><meta http-equiv="refresh"><base href="https://evil.com"><form action="https://evil.com"><p>in</p></form>'
      )
    ),
    "<p>in</p>"
  );
});

test("TrustedHtml_sanitize strips on* handlers, srcdoc, and unsafe URL schemes", () => {
  assert.equal(
    htmlOut(TrustedHtml_sanitize('<img src="https://example.com/a.png" onerror="alert(1)" alt="pic">')),
    '<img src="https://example.com/a.png" alt="pic">'
  );
  assert.equal(
    htmlOut(TrustedHtml_sanitize('<a href="javascript:alert(1)">click</a>')),
    "<a>click</a>"
  );
  assert.equal(
    htmlOut(TrustedHtml_sanitize('<a xlink:href="javascript:alert(1)">click</a>')),
    "<a>click</a>"
  );
  assert.equal(
    htmlOut(TrustedHtml_sanitize('<div onclick="alert(1)" onmouseover=alert(2) srcdoc="x">ok</div>')),
    "<div>ok</div>"
  );
});

test("TrustedHtml_sanitize blocks entity-encoded and control-char obfuscated javascript: URLs", () => {
  const payloads = [
    '<a href="jav&#x61;script:alert(1)">x</a>',
    '<a href="&#106;&#97;&#118;&#97;&#115;&#99;&#114;&#105;&#112;&#116;:alert(1)">x</a>',
    '<a href="java&#x09;script:alert(1)">x</a>',
    '<a href="java&#x0a;script:alert(1)">x</a>',
    '<a href="&#x20;javascript&colon;alert(1)">x</a>',
    '<a href="jav&#x61script:alert(1)">x</a>',
    '<a href="vbscript:msgbox(1)">x</a>',
    '<a href="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==">x</a>',
    '<img src="data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+">',
  ];
  for (const payload of payloads) {
    const out = htmlOut(TrustedHtml_sanitize(payload));
    assert.ok(!out.includes("href="), `expected href stripped for: ${payload} -> ${out}`);
    assert.ok(!out.includes("src="), `expected src stripped for: ${payload} -> ${out}`);
  }
});

test("TrustedHtml_sanitize preserves safe prose tags, safe URLs, and raster data:image on <img src>", () => {
  const png = "data:image/png;base64,iVBORw0KGgo=";
  const input =
    '<h1>Title</h1><p><strong>Bold</strong> and <em>italic</em> <a href="https://example.com" rel="noopener">link</a></p>' +
    '<ul><li><a href="/docs">docs</a></li><li><a href="#top">top</a></li><li><a href="mailto:hi@example.com">mail</a></li></ul>' +
    '<table><thead><tr><th scope="col">A</th></tr></thead><tbody><tr><td>1</td></tr></tbody></table>' +
    `<img src="${png}" alt="dot"><hr><br>`;

  const out = htmlOut(TrustedHtml_sanitize(input));
  assert.ok(out.includes("<h1>Title</h1>"));
  assert.ok(out.includes('<a href="https://example.com" rel="noopener">link</a>'));
  assert.ok(out.includes('<a href="/docs">docs</a>'));
  assert.ok(out.includes('<a href="#top">top</a>'));
  assert.ok(out.includes('<a href="mailto:hi@example.com">mail</a>'));
  assert.ok(out.includes(`<img src="${png}" alt="dot">`));
  assert.ok(out.includes("<hr><br>"));

  const linkData = htmlOut(TrustedHtml_sanitize(`<a href="${png}">img</a>`));
  assert.equal(linkData, "<a>img</a>");
});

test("TrustedHtml_unsafe_from_str, setHtml, and htmlOut enforce TrustedHtml branding", () => {
  const trusted = TrustedHtml_unsafe_from_str("<b>raw</b>");
  assert.equal(htmlOut(trusted), "<b>raw</b>");

  const el = { innerHTML: "" };
  setHtml(el, trusted);
  assert.equal(el.innerHTML, "<b>raw</b>");

  assert.throws(() => setHtml(el, "<b>not trusted</b>"));
  assert.throws(() => htmlOut("<b>not trusted</b>"));
});

// ============================================================================
// styleProp tests
// ============================================================================

test("styleProp sets and removes CSS properties safely including Option values", () => {
  const props = new Map();
  const el = {
    style: {
      setProperty(k, v) {
        props.set(k, v);
      },
      removeProperty(k) {
        props.delete(k);
      },
    },
  };

  styleProp(el, "color", "red");
  assert.equal(props.get("color"), "red");

  styleProp(el, "backgroundColor", "blue");
  assert.equal(props.get("background-color"), "blue");

  styleProp(el, "--accentColor", "#ff0");
  assert.equal(props.get("--accentColor"), "#ff0");

  styleProp(el, "opacity", { tag: 1, _0: 0.5 });
  assert.equal(props.get("opacity"), "0.5");

  styleProp(el, "opacity", None);
  assert.equal(props.has("opacity"), false);

  styleProp(el, "color", { tag: 0 });
  assert.equal(props.has("color"), false);

  styleProp(el, "background-color", "");
  assert.equal(props.has("background-color"), false);

  styleProp(el, "--accentColor", null);
  assert.equal(props.has("--accentColor"), false);
});

// ============================================================================
// mountRef & DomNode_* tests
// ============================================================================

test("mountRef schedules effect and runs cleanup on unmount", () => {
  let mountedEl = null;
  let mountedCtx = null;
  let cleanedUp = false;
  const el = { tagName: "DIV" };
  const ctx = { id: 42 };

  const dispose = mountRef(el, ctx, (c, node) => {
    mountedCtx = c;
    mountedEl = node;
    adopt(() => {
      cleanedUp = true;
    });
  });

  assert.equal(mountedEl, el);
  assert.equal(mountedCtx, ctx);
  assert.equal(cleanedUp, false);

  if (typeof dispose === "function") dispose();
  assert.equal(cleanedUp, true);
});

test("mountRef runs untracked so signal updates do not remount or re-dispose", () => {
  const speed = signal(1);
  let mountCalls = 0;
  let cleanupCalls = 0;
  let seenInitial = null;
  const el = { tagName: "CANVAS" };

  const dispose = mountRef(el, {}, () => {
    mountCalls++;
    seenInitial = speed.get();
    adopt(() => {
      cleanupCalls++;
    });
  });

  assert.equal(mountCalls, 1);
  assert.equal(seenInitial, 1);
  assert.equal(cleanupCalls, 0);

  speed.set(2);
  speed.set(3);
  assert.equal(mountCalls, 1);
  assert.equal(cleanupCalls, 0);

  dispose();
  assert.equal(cleanupCalls, 1);
});

test("DomNode_* helpers invoke underlying DOM methods and normalize bounding rect", () => {
  const calls = [];
  const el = {
    focus: () => calls.push("focus"),
    blur: () => calls.push("blur"),
    scrollIntoView: () => calls.push("scrollIntoView"),
    showModal: () => calls.push("showModal"),
    close: () => calls.push("close"),
    getBoundingClientRect: () => ({
      x: 10,
      y: 20,
      width: 100,
      height: 50,
      top: 20,
      right: 110,
      bottom: 70,
      left: 10,
    }),
  };

  DomNode_focus(el);
  DomNode_blur(el);
  DomNode_scroll_into_view(el);
  DomNode_show_modal(el);
  DomNode_close(el);

  assert.deepEqual(calls, ["focus", "blur", "scrollIntoView", "showModal", "close"]);
  assert.deepEqual(DomNode_bounding_rect(el), {
    x: 10,
    y: 20,
    width: 100,
    height: 50,
    top: 20,
    right: 110,
    bottom: 70,
    left: 10,
  });
});

// ============================================================================
// Event_*, File_*, Event_form_data tests
// ============================================================================

test("Event_* accessors extract keyboard, pointer, wheel, and input values", () => {
  const ev = {
    code: "KeyK",
    ctrlKey: true,
    metaKey: false,
    shiftKey: true,
    altKey: false,
    repeat: true,
    isComposing: false,
    clientX: 12,
    clientY: 34,
    pageX: 56,
    pageY: 78,
    offsetX: 9,
    offsetY: 10,
    button: 2,
    deltaX: -1.5,
    deltaY: 120,
    currentTarget: { value: "hello" },
  };

  assert.equal(Event_code(ev), "KeyK");
  assert.equal(Event_ctrl_key(ev), true);
  assert.equal(Event_meta_key(ev), false);
  assert.equal(Event_shift_key(ev), true);
  assert.equal(Event_alt_key(ev), false);
  assert.equal(Event_repeat(ev), true);
  assert.equal(Event_is_composing(ev), false);
  assert.equal(Event_client_x(ev), 12);
  assert.equal(Event_client_y(ev), 34);
  assert.equal(Event_page_x(ev), 56);
  assert.equal(Event_page_y(ev), 78);
  assert.equal(Event_offset_x(ev), 9);
  assert.equal(Event_offset_y(ev), 10);
  assert.equal(Event_button(ev), 2);
  assert.equal(Event_delta_x(ev), -1.5);
  assert.equal(Event_delta_y(ev), 120);
  assert.equal(Event_current_value(ev), "hello");
  assert.equal(Event_current_value({}), "");
});

test("Event_files, File_bytes, File_text, and Event_form_data handle files and fields", async () => {
  const rawFile = {
    name: "notes.txt",
    size: 5,
    type: "text/plain",
    async arrayBuffer() {
      return new TextEncoder().encode("hello").buffer;
    },
    async text() {
      return "hello";
    },
  };

  const files = Event_files({ currentTarget: { files: [rawFile] } });
  assert.equal(files.length, 1);
  assert.equal(files[0].name, "notes.txt");
  assert.equal(files[0].size, 5n);
  assert.equal(files[0].mime, "text/plain");
  assert.equal(files[0].raw, rawFile);

  const bytes = await File_bytes(files[0]);
  assert.deepEqual(Array.from(bytes), Array.from(new TextEncoder().encode("hello")));
  assert.equal(await File_text(files[0]), "hello");

  const mockFormData = {
    *entries() {
      yield ["tag", "a"];
      yield ["tag", "b"];
      yield ["title", "Post"];
      yield ["attachment", rawFile];
    },
  };
  const parsed = Event_form_data({ formData: mockFormData });
  assert.ok(parsed.fields instanceof BsMap);
  assert.deepEqual(unwrapMapValue(parsed.fields.entries.get("tag")?.[1]), ["a", "b"]);
  assert.deepEqual(unwrapMapValue(parsed.fields.entries.get("title")?.[1]), ["Post"]);
  assert.equal(parsed.files.length, 1);
  assert.equal(parsed.files[0].name, "notes.txt");
});

// ============================================================================
// onMod, Dom_on_window, Dom_on_document cleanup tests
// ============================================================================

test("onMod registers options and cleans up automatically on effect unmount", () => {
  const el = createMockTarget();
  const seen = [];
  const ctx = { name: "ctx" };

  const root = scope(() => {
    effect(() => {
      onMod(
        el,
        "wheel",
        (c, e) => {
          seen.push([c.name, e.deltaY]);
        },
        ctx,
        { passive: true, capture: true, once: false }
      );
    });
  });

  assert.equal(el.listeners.length, 1);
  assert.deepEqual(el.listeners[0].opts, { passive: true, capture: true, once: false });

  el.dispatch("wheel", { deltaY: 100 });
  assert.deepEqual(seen, [["ctx", 100]]);

  dispose(root);
  assert.equal(el.listeners.length, 0);

  el.dispatch("wheel", { deltaY: 200 });
  assert.deepEqual(seen, [["ctx", 100]]);
});

test("Dom_on_window and Dom_on_document register listeners and clean up on unmount", () => {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const mockWin = createMockTarget();
  const mockDoc = createMockTarget();
  globalThis.window = mockWin;
  globalThis.document = mockDoc;

  try {
    const events = [];
    const ctx = { tag: "global" };

    const root = scope(() => {
      effect(() => {
        Dom_on_window("resize", ctx, (c, e) => events.push(["win", c.tag, e.width]));
        Dom_on_document("keydown", ctx, (c, e) => events.push(["doc", c.tag, e.code]));
      });
    });

    assert.equal(mockWin.listeners.length, 1);
    assert.equal(mockDoc.listeners.length, 1);

    mockWin.dispatch("resize", { width: 1280 });
    mockDoc.dispatch("keydown", { code: "Escape" });
    assert.deepEqual(events, [
      ["win", "global", 1280],
      ["doc", "global", "Escape"],
    ]);

    dispose(root);
    assert.equal(mockWin.listeners.length, 0);
    assert.equal(mockDoc.listeners.length, 0);
  } finally {
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

// ============================================================================
// checkUrlAllowImage & spreadAttrs tests
// ============================================================================

test("checkUrlAllowImage allows safe URLs and raster data:image/* only on <img src>", () => {
  assert.equal(checkUrlAllowImage("a", "href", "https://example.com/path"), true);
  assert.equal(checkUrlAllowImage("a", "href", "http://example.com"), true);
  assert.equal(checkUrlAllowImage("a", "href", "mailto:user@example.com"), true);
  assert.equal(checkUrlAllowImage("a", "href", "/relative/path"), true);
  assert.equal(checkUrlAllowImage("a", "href", "#section"), true);

  assert.equal(checkUrlAllowImage("img", "src", "data:image/png;base64,AAAA"), true);
  assert.equal(checkUrlAllowImage("img", "src", "data:image/jpeg;base64,/9j/4AAQ"), true);
  assert.equal(checkUrlAllowImage("img", "src", "data:image/webp;base64,UklGRg=="), true);

  assert.equal(checkUrlAllowImage("img", "src", "data:image/svg+xml;base64,PHN2Zz4="), false);
  assert.equal(checkUrlAllowImage("img", "src", "data:text/html;base64,PHNjcmlwdD4="), false);
  assert.equal(checkUrlAllowImage("a", "href", "data:image/png;base64,AAAA"), false);
  assert.equal(checkUrlAllowImage("a", "href", "javascript:alert(1)"), false);
  assert.equal(checkUrlAllowImage("a", "href", "java\tscript:alert(1)"), false);
  assert.equal(checkUrlAllowImage("a", "href", "//evil.com/phish"), false);
});

test("spreadAttrs applies safe attrs, handles Option, and rejects on*, srcdoc, and unsafe URLs", () => {
  const attrs = new Map();
  const img = {
    tagName: "IMG",
    setAttribute(k, v) {
      attrs.set(k, v);
    },
    removeAttribute(k) {
      attrs.delete(k);
    },
  };

  const map = makeBsMap([
    ["src", "data:image/png;base64,AAAA"],
    ["alt", { tag: 1, _0: "avatar" }],
    ["hidden", false],
    ["title", None],
  ]);

  spreadAttrs(img, map);
  assert.equal(attrs.get("src"), "data:image/png;base64,AAAA");
  assert.equal(attrs.get("alt"), "avatar");
  assert.equal(attrs.has("hidden"), false);
  assert.equal(attrs.has("title"), false);

  assert.throws(() => spreadAttrs(img, makeBsMap([["onclick", "alert(1)"]])));
  assert.throws(() => spreadAttrs(img, makeBsMap([["srcdoc", "<p>hi</p>"]])));
  assert.throws(() => spreadAttrs(img, makeBsMap([["src", "javascript:alert(1)"]])));
  assert.throws(() =>
    spreadAttrs(img, makeBsMap([["src", "data:image/svg+xml;base64,PHN2Zz4="]]))
  );
});

test("TrustedHtml_unsafe_from_str handles both 1-arg (html) and 2-arg (ctx, html)", () => {
  assert.equal(htmlOut(TrustedHtml_unsafe_from_str("<em>one</em>")), "<em>one</em>");
  assert.equal(htmlOut(TrustedHtml_unsafe_from_str({ std$UnsafeJs: {} }, "<em>two</em>")), "<em>two</em>");
});

test("urlAllowImage returns safe URLs and traps on unsafe or protocol-relative/backslash URLs", () => {
  assert.equal(urlAllowImage("https://example.com/pic.png"), "https://example.com/pic.png");
  assert.equal(urlAllowImage("/img/a.png"), "/img/a.png");
  assert.equal(urlAllowImage("data:image/png;base64,AAAA"), "data:image/png;base64,AAAA");

  for (const bad of [
    "javascript:alert(1)",
    "data:image/svg+xml;base64,PHN2Zz4=",
    "//evil.com/x.png",
    "/\\evil.com/x.png",
    "\\/evil.com/x.png",
    "\\\\evil.com/x.png",
    "\\evil.com/x.png",
    "/\t/evil.com/x.png",
    "/\n\\evil.com/x.png",
  ]) {
    assert.equal(checkUrlAllowImage("img", "src", bad), false, `expected false for ${JSON.stringify(bad)}`);
    assert.throws(() => urlAllowImage(bad), (e) => e.code === "panic" && e.message.includes("refused URL"));
  }
});

test("TrustedHtml_sanitize handles self-closing non-void tags, strips id, and forces rel on target=_blank", () => {
  // Non-void allowed self-closing tags must still be closed properly.
  assert.equal(htmlOut(TrustedHtml_sanitize("<a/>hello")), "<a>hello</a>");
  assert.equal(htmlOut(TrustedHtml_sanitize("<p><a/><b>hi</b></p>")), "<p><a><b>hi</b></a></p>");

  // Self-closing forbidden tags must still strip their content.
  assert.equal(htmlOut(TrustedHtml_sanitize("<script/>alert(1)</script>ok")), "ok");
  assert.equal(htmlOut(TrustedHtml_sanitize("<iframe/><b>bad</b></iframe>ok")), "ok");
  assert.equal(htmlOut(TrustedHtml_sanitize("<style/>body{}</style>ok")), "ok");
  assert.equal(htmlOut(TrustedHtml_sanitize("<textarea/><img src=x onerror=1></textarea>ok")), "ok");
  assert.equal(htmlOut(TrustedHtml_sanitize("<title/><img src=x onerror=1></title>ok")), "ok");
  assert.equal(htmlOut(TrustedHtml_sanitize("<xmp/><img src=x onerror=1></xmp>ok")), "ok");
  assert.equal(htmlOut(TrustedHtml_sanitize("<noscript/><img src=x onerror=1></noscript>ok")), "ok");
  assert.equal(htmlOut(TrustedHtml_sanitize("<template/><img src=x onerror=1></template>ok")), "ok");
  assert.equal(htmlOut(TrustedHtml_sanitize("<svg/><script>alert(1)</script>")), "");
  assert.equal(htmlOut(TrustedHtml_sanitize("<math/><mi>x</mi></math>ok")), "ok");

  // Strips id to prevent DOM clobbering.
  assert.equal(htmlOut(TrustedHtml_sanitize('<div id="location" class="box">hi</div>')), '<div class="box">hi</div>');

  // Forces rel="noopener noreferrer" when target="_blank" (regardless of attr order or existing opener).
  assert.equal(
    htmlOut(TrustedHtml_sanitize('<a href="https://example.com" target="_blank">go</a>')),
    '<a href="https://example.com" target="_blank" rel="noopener noreferrer">go</a>'
  );
  assert.equal(
    htmlOut(TrustedHtml_sanitize('<a href="https://example.com" rel="opener nofollow" target="_BLANK">go</a>')),
    '<a href="https://example.com" rel="nofollow noopener noreferrer" target="_BLANK">go</a>'
  );
});

test("spreadAttrs blocks style, is, innerHTML, outerHTML, proto keys, and SVG animation attrs", () => {
  const mkEl = (tag) => ({
    tagName: tag.toUpperCase(),
    localName: tag.toLowerCase(),
    attrs: new Map(),
    setAttribute(k, v) { this.attrs.set(k, v); },
    removeAttribute(k) { this.attrs.delete(k); },
  });

  const div = mkEl("div");
  for (const forbidden of [
    ["style", "color:red"],
    ["is", "evil-el"],
    ["innerHTML", "<script>1</script>"],
    ["outerHTML", "<script>1</script>"],
    ["__proto__", "x"],
    ["constructor", "x"],
    ["prototype", "x"],
    ["href", "/\\evil.com"],
    ["action", "javascript:alert(1)"],
    ["formaction", "javascript:alert(1)"],
    ["xlink:href", "javascript:alert(1)"],
  ]) {
    assert.throws(() => spreadAttrs(div, makeBsMap([forbidden])), `expected trap for ${forbidden[0]}`);
  }

  for (const tag of ["animate", "set", "animateTransform"]) {
    const el = mkEl(tag);
    for (const attr of ["attributeName", "href", "xlink:href", "from", "to", "values"]) {
      assert.throws(() => spreadAttrs(el, makeBsMap([[attr, "x"]])), `expected trap for ${tag} ${attr}`);
    }
  }
});

test("spreadAttrs reactively removes keys omitted on subsequent calls without touching non-spread attrs", () => {
  const attrs = new Map([["id", "keep-me"]]);
  const el = {
    tagName: "BUTTON",
    localName: "button",
    setAttribute(k, v) { attrs.set(k, v); },
    removeAttribute(k) { attrs.delete(k); },
  };

  spreadAttrs(el, makeBsMap([["data-a", "1"], ["data-b", "2"], ["disabled", true]]));
  assert.equal(attrs.get("id"), "keep-me");
  assert.equal(attrs.get("data-a"), "1");
  assert.equal(attrs.get("data-b"), "2");
  assert.equal(attrs.get("disabled"), "");

  // Omit data-b and disabled, update data-a, add data-c
  spreadAttrs(el, makeBsMap([["data-a", "10"], ["data-c", "3"]]));
  assert.equal(attrs.get("id"), "keep-me");
  assert.equal(attrs.get("data-a"), "10");
  assert.equal(attrs.has("data-b"), false);
  assert.equal(attrs.has("disabled"), false);
  assert.equal(attrs.get("data-c"), "3");

  // Empty map removes all remaining spread attrs while preserving non-spread id
  spreadAttrs(el, makeBsMap([]));
  assert.equal(attrs.get("id"), "keep-me");
  assert.equal(attrs.has("data-a"), false);
  assert.equal(attrs.has("data-c"), false);
});

test("DATA_IMAGE_RE allows data:image/gif;base64 on <img src> while still rejecting it elsewhere and blocking SVG", () => {
  const gif = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
  assert.equal(checkUrlAllowImage("img", "src", gif), true);
  assert.equal(urlAllowImage(gif), gif);
  assert.equal(htmlOut(TrustedHtml_sanitize(`<img src="${gif}" alt="dot">`)), `<img src="${gif}" alt="dot">`);

  const attrs = new Map();
  const img = { tagName: "IMG", setAttribute: (k, v) => attrs.set(k, v), removeAttribute: (k) => attrs.delete(k) };
  spreadAttrs(img, makeBsMap([["src", gif]]));
  assert.equal(attrs.get("src"), gif);

  assert.equal(checkUrlAllowImage("a", "href", gif), false);
  assert.equal(checkUrlAllowImage("img", "src", "data:image/gif;base64,"), false);
  assert.equal(checkUrlAllowImage("img", "src", "data:image/svg+xml;base64,PHN2Zz4="), false);
});

test("spreadAttrs tracks names lowercased so case-switched attrs do not remove newly set attr", () => {
  // Simulate HTML DOM case-insensitive attribute storage
  const attrs = new Map();
  const div = {
    tagName: "DIV",
    localName: "div",
    setAttribute(k, v) { attrs.set(k.toLowerCase(), v); },
    removeAttribute(k) { attrs.delete(k.toLowerCase()); },
  };

  spreadAttrs(div, makeBsMap([["DATA-X", "1"]]));
  assert.equal(attrs.get("data-x"), "1");

  // Switching case from DATA-X to data-x must keep the newly set value
  spreadAttrs(div, makeBsMap([["data-x", "2"]]));
  assert.equal(attrs.get("data-x"), "2");

  // Omitting it removes it cleanly
  spreadAttrs(div, makeBsMap([]));
  assert.equal(attrs.has("data-x"), false);
});

test("DomNode scroll/select helpers work cleanly and stay SSR-safe on null", () => {
  const calls = [];
  const el = {
    scrollLeft: 0,
    scrollTop: 12,
    scrollHeight: 420,
    clientHeight: 100,
    scrollTo(x, y) { calls.push(["scrollTo", x, y]); this.scrollLeft = x; this.scrollTop = y; },
    select() { calls.push(["select"]); },
  };
  DomNode_scroll_to(el, 5, 80);
  assert.equal(DomNode_scroll_left(el), 5);
  assert.equal(DomNode_scroll_top(el), 80);
  assert.equal(DomNode_scroll_height(el), 420);
  assert.equal(DomNode_client_height(el), 100);
  DomNode_scroll_to_bottom(el);
  assert.equal(DomNode_scroll_top(el), 420);
  DomNode_select(el);
  assert.deepEqual(calls, [["scrollTo", 5, 80], ["scrollTo", 5, 420], ["select"]]);

  // SSR-safe on null/undefined
  DomNode_scroll_to(null, 1, 2);
  DomNode_scroll_to_bottom(null);
  DomNode_select(null);
  assert.equal(DomNode_scroll_top(null), 0);
  assert.equal(DomNode_scroll_left(null), 0);
  assert.equal(DomNode_scroll_height(null), 0);
  assert.equal(DomNode_client_height(null), 0);
});

test("Storage and Clipboard helpers handle browser APIs, SSR absence, and quota/permission errors", async () => {
  const makeMemStorage = () => {
    const m = new Map();
    return {
      getItem: (k) => (m.has(k) ? m.get(k) : null),
      setItem: (k, v) => { m.set(k, v); },
      removeItem: (k) => { m.delete(k); },
      clear: () => { m.clear(); },
    };
  };
  const origLocalDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const origSessionDesc = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");

  try {
    Object.defineProperty(globalThis, "localStorage", { value: makeMemStorage(), configurable: true });
    Object.defineProperty(globalThis, "sessionStorage", { value: makeMemStorage(), configurable: true });

    assert.deepEqual(Storage_local_get({}, "theme"), None);
    assert.deepEqual(Storage_local_get({}, undefined), None);
    assert.equal(Storage_local_set({}, "theme"), false);
    assert.equal(Storage_local_set({}, "theme", "dark"), true);
    assert.deepEqual(Storage_local_get({}, "theme"), { tag: 1, _0: "dark" });
    Storage_local_remove({}, "theme");
    assert.deepEqual(Storage_local_get({}, "theme"), None);
    Storage_local_set({}, "a", "1");
    Storage_local_clear({});
    assert.deepEqual(Storage_local_get({}, "a"), None);

    assert.equal(Storage_session_set({}, "tab", "home"), true);
    assert.deepEqual(Storage_session_get({}, "tab"), { tag: 1, _0: "home" });
    Storage_session_remove({}, "tab");
    assert.deepEqual(Storage_session_get({}, "tab"), None);
    Storage_session_set({}, "b", "2");
    Storage_session_clear({});
    assert.deepEqual(Storage_session_get({}, "b"), None);

    // Quota error returns false instead of throwing
    Object.defineProperty(globalThis, "localStorage", {
      value: {
        getItem() { throw new Error("blocked"); },
        setItem() { throw new Error("QuotaExceededError"); },
        removeItem() { throw new Error("blocked"); },
        clear() { throw new Error("blocked"); },
      },
      configurable: true,
    });
    assert.equal(Storage_local_set({}, "k", "v"), false);
    assert.deepEqual(Storage_local_get({}, "k"), None);

    // Clipboard success + denied fallback
    let clipBuf = "";
    Object.defineProperty(globalThis, "navigator", {
      value: {
        clipboard: {
          async writeText(t) { clipBuf = t; },
          async readText() { return clipBuf; },
        },
      },
      configurable: true,
    });
    assert.equal(await Clipboard_write_text({}, "copied!"), true);
    assert.deepEqual(await Clipboard_read_text({}), { tag: 1, _0: "copied!" });

    Object.defineProperty(globalThis, "navigator", {
      value: {
        clipboard: {
          async writeText() { throw new Error("NotAllowedError"); },
          async readText() { throw new Error("NotAllowedError"); },
        },
      },
      configurable: true,
    });
    assert.equal(await Clipboard_write_text({}, "x"), false);
    assert.deepEqual(await Clipboard_read_text({}), None);
  } finally {
    if (origLocalDesc) Object.defineProperty(globalThis, "localStorage", origLocalDesc);
    else delete globalThis.localStorage;
    if (origSessionDesc) Object.defineProperty(globalThis, "sessionStorage", origSessionDesc);
    else delete globalThis.sessionStorage;
    if (origNavDesc) Object.defineProperty(globalThis, "navigator", origNavDesc);
    else delete globalThis.navigator;
  }
});
