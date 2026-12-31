import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createHeadCollector,
  withHead,
  headOut,
  renderHead,
  headMount,
  jsonLdOut,
  jsonLdMount,
} from "./head.js";
import { adopt, dispose, render, scope } from "./ui.js";

function createMockElement(tagName) {
  const attrs = new Map();
  let parent = null;
  const el = {
    tagName: tagName.toUpperCase(),
    textContent: "",
    get attributes() {
      return Array.from(attrs.entries()).map(([name, value]) => ({ name, value }));
    },
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
    setAttribute(name, value) {
      attrs.set(name, String(value));
    },
    removeAttribute(name) {
      attrs.delete(name);
    },
    remove() {
      if (parent) {
        parent.removeChild(el);
      }
    },
    _setParent(p) {
      parent = p;
    },
  };
  return el;
}

function createMockDocument(initialTitle = "Initial Title") {
  const children = [];
  const head = {
    children,
    appendChild(el) {
      if (!children.includes(el)) {
        children.push(el);
        el._setParent(head);
      }
      return el;
    },
    removeChild(el) {
      const idx = children.indexOf(el);
      if (idx !== -1) {
        children.splice(idx, 1);
        el._setParent(null);
      }
      return el;
    },
    querySelector(selector) {
      const match = /^\[data-bls-head="([^"]+)"\]$/.exec(selector);
      if (!match) return null;
      const key = match[1];
      return children.find((el) => el.getAttribute("data-bls-head") === key) ?? null;
    },
  };

  return {
    title: initialTitle,
    head,
    createElement(tag) {
      return createMockElement(tag);
    },
  };
}

function mountScope(fn) {
  const root = scope(() => { fn(); });
  return () => dispose(root);
}

describe("SSR head collector & deduplication", () => {
  it("deduplicates title, meta (name/property/charset), canonical link, and explicit key", () => {
    const collector = createHeadCollector();
    const out = [];
    out.head = collector;

    // Layout metadata
    headOut(out, [
      { tag: "title", text: "Layout Title" },
      { tag: "meta", charset: "utf-8" },
      { tag: "meta", name: "description", content: "Layout description" },
      { tag: "meta", property: "og:title", content: "OG Layout" },
      { tag: "link", rel: "canonical", href: "https://example.com/layout" },
      { tag: "link", key: "theme-css", rel: "stylesheet", href: "/v1.css" },
    ]);

    // Child page overrides
    headOut(out, [
      { tag: "title", text: "Child <Page> Title" },
      { tag: "meta", name: "description", content: 'Child "quoted" desc' },
      { tag: "meta", property: "og:title", content: "OG Child" },
      { tag: "link", rel: "canonical", href: "https://example.com/child" },
      { tag: "link", key: "theme-css", rel: "stylesheet", href: "/v2.css" },
    ]);

    // Nothing emitted into body
    assert.equal(out.length, 0);

    const html = renderHead(collector);
    assert.equal((html.match(/<title>/g) ?? []).length, 1);
    assert.ok(html.includes("<title>Child &lt;Page&gt; Title</title>"));
    assert.equal((html.match(/name="description"/g) ?? []).length, 1);
    assert.ok(html.includes('content="Child &quot;quoted&quot; desc"'));
    assert.equal((html.match(/property="og:title"/g) ?? []).length, 1);
    assert.ok(html.includes('content="OG Child"'));
    assert.equal((html.match(/charset="/g) ?? []).length, 1);
    assert.equal((html.match(/rel="canonical"/g) ?? []).length, 1);
    assert.ok(html.includes('href="https://example.com/child"'));
    assert.equal((html.match(/rel="stylesheet"/g) ?? []).length, 1);
    assert.ok(html.includes('href="/v2.css"'));
  });
});

describe("JsonLd XSS breakout protection", () => {
  it("escapes < as \\u003c and applies nonce attribute", () => {
    const collector = createHeadCollector();
    const out = [];
    out.head = collector;

    const payload = JSON.stringify({
      "@context": "https://schema.org",
      name: "</script><script>alert(1)</script>",
    });

    jsonLdOut(out, "product", payload);

    const html = renderHead(collector, { nonce: 'n"123' });
    assert.ok(!html.includes("</script><script>alert(1)</script>"));
    assert.ok(html.includes("\\u003c/script>\\u003cscript>alert(1)\\u003c/script>"));
    assert.ok(html.includes('type="application/ld+json"'));
    assert.ok(html.includes('nonce="n&quot;123"'));
    assert.ok(html.includes('data-bls-head="jsonld:product"'));
  });

  it("escapes < even when added directly via collector.add", () => {
    const collector = createHeadCollector();
    collector.add({ tag: "json_ld", json: '{"x":"</script>"}' });
    const html = collector.render();
    assert.ok(html.includes("\\u003c/script>"));
    assert.ok(html.includes('data-bls-head="jsonld:0"'));
  });
});

describe("Concurrent SSR isolation", () => {
  it("isolates per-request metadata via out.head", async () => {
    const reqA = [];
    reqA.head = createHeadCollector();
    const reqB = [];
    reqB.head = createHeadCollector();

    headOut(reqA, { tag: "title", text: "Request A" });
    await Promise.resolve();
    headOut(reqB, { tag: "title", text: "Request B" });
    await Promise.resolve();
    headOut(reqA, { tag: "meta", name: "req", content: "A" });
    headOut(reqB, { tag: "meta", name: "req", content: "B" });

    const htmlA = renderHead(reqA.head);
    const htmlB = renderHead(reqB.head);

    assert.ok(htmlA.includes("<title>Request A</title>"));
    assert.ok(htmlA.includes('content="A"'));
    assert.ok(!htmlA.includes("Request B"));

    assert.ok(htmlB.includes("<title>Request B</title>"));
    assert.ok(htmlB.includes('content="B"'));
    assert.ok(!htmlB.includes("Request A"));
  });

  it("restores active collector in withHead even when fn throws", () => {
    const outer = createHeadCollector();
    const inner = createHeadCollector();
    const plainOut = [];

    withHead(outer, () => {
      headOut(plainOut, { tag: "meta", name: "scope", content: "outer-before" });
      assert.throws(() => {
        withHead(inner, () => {
          headOut(plainOut, { tag: "meta", name: "scope", content: "inner" });
          throw new Error("boom");
        });
      }, /boom/);
      headOut(plainOut, { tag: "meta", name: "after", content: "outer-after" });
    });

    assert.ok(renderHead(inner).includes('content="inner"'));
    const outerHtml = renderHead(outer);
    assert.ok(outerHtml.includes('content="outer-before"'));
    assert.ok(outerHtml.includes('content="outer-after"'));
    assert.ok(!outerHtml.includes('content="inner"'));
  });
});

describe("CSR headMount & jsonLdMount", () => {
  it("hydrates by reusing SSR tags, updates reactively, and restores on unmount", () => {
    const prevDoc = globalThis.document;
    const mockDoc = createMockDocument("SSR Initial");
    globalThis.document = mockDoc;

    try {
      // Simulate SSR-rendered meta tag already in document.head
      const ssrMeta = createMockElement("meta");
      ssrMeta.setAttribute("data-bls-head", "meta:name:description");
      ssrMeta.setAttribute("name", "description");
      ssrMeta.setAttribute("content", "SSR Desc");
      mockDoc.head.appendChild(ssrMeta);

      const dispose = mountScope(() => {
        headMount(() => [
          { tag: "title", text: "CSR Title" },
          { tag: "meta", name: "description", content: "CSR Desc" },
          { tag: "link", rel: "canonical", href: "https://example.com/csr" },
        ]);
        jsonLdMount("article", () => '{"headline":"</script>Safe"}');
      });

      assert.equal(mockDoc.title, "CSR Title");
      // Reused SSR node reference (no flicker)
      const hydratedMeta = mockDoc.head.querySelector('[data-bls-head="meta:name:description"]');
      assert.equal(hydratedMeta, ssrMeta);
      assert.equal(hydratedMeta.getAttribute("content"), "CSR Desc");

      const canonical = mockDoc.head.querySelector('[data-bls-head="link:canonical"]');
      assert.ok(canonical);
      assert.equal(canonical.getAttribute("href"), "https://example.com/csr");

      const ldScript = mockDoc.head.querySelector('[data-bls-head="jsonld:article"]');
      assert.ok(ldScript);
      assert.equal(ldScript.textContent, '{"headline":"\\u003c/script>Safe"}');

      if (typeof dispose === "function") {
        dispose();
        assert.equal(mockDoc.title, "SSR Initial");
        assert.equal(ssrMeta.getAttribute("content"), "SSR Desc");
        assert.equal(mockDoc.head.querySelector('[data-bls-head="link:canonical"]'), null);
        assert.equal(mockDoc.head.querySelector('[data-bls-head="jsonld:article"]'), null);
      }
    } finally {
      globalThis.document = prevDoc;
    }
  });

  it("escapes CSS selector values, skips invalid attribute keys, and avoids seq collisions across multiple <Head>s", () => {
    // SSR: invalid attribute keys must be skipped
    const collector = createHeadCollector();
    const out = [];
    out.head = collector;
    headOut(out, {
      tag: "meta",
      name: "desc",
      content: "safe",
      attrs: {
        'bad" onclick="alert(1)': "x",
        "123invalid": "y",
        "data-ok": "yes",
      },
    });
    const html = renderHead(collector);
    assert.ok(html.includes('data-ok="yes"'));
    assert.ok(!html.includes("onclick"));
    assert.ok(!html.includes("123invalid"));

    const prevDoc = globalThis.document;
    const mockDoc = createMockDocument("Init");
    // Track selectors passed to querySelector and throw on unescaped quotes inside attribute selector
    const seenSelectors = [];
    const origQs = mockDoc.head.querySelector.bind(mockDoc.head);
    mockDoc.head.querySelector = (sel) => {
      seenSelectors.push(sel);
      if (/^\[data-bls-head="([^"\\]|\\.)*"\]$/.test(sel)) {
        return origQs(sel);
      }
      throw new SyntaxError("invalid selector: " + sel);
    };
    globalThis.document = mockDoc;

    try {
      const stop1 = mountScope(() => {
        headMount(() => [
          { tag: "link", rel: "stylesheet", href: "/a.css", attrs: { "bad key": "x", media: "screen" } },
          { tag: "meta", key: 'evil"] script, [x="', name: "q", content: "v1" },
        ]);
      });
      const stop2 = mountScope(() => {
        headMount(() => [
          { tag: "link", rel: "stylesheet", href: "/b.css" },
        ]);
      });

      const links = mockDoc.head.children.filter((el) => el.tagName === "LINK");
      assert.equal(links.length, 2);
      assert.notEqual(links[0].getAttribute("data-bls-head"), links[1].getAttribute("data-bls-head"));
      assert.equal(links[0].getAttribute("href"), "/a.css");
      assert.equal(links[0].getAttribute("bad key"), null);
      assert.equal(links[0].getAttribute("media"), "screen");
      assert.equal(links[1].getAttribute("href"), "/b.css");

      // Escaped selector was used for the quote-containing key without SyntaxError.
      assert.ok(seenSelectors.some((s) => s.includes('\\"')));

      stop2();
      const remainingLinks = mockDoc.head.children.filter((el) => el.tagName === "LINK");
      assert.equal(remainingLinks.length, 1);
      assert.equal(remainingLinks[0].getAttribute("href"), "/a.css");
      stop1();
    } finally {
      globalThis.document = prevDoc;
    }
  });

  it("restricts headMount tags to title, meta, link, and json_ld (skips script, base, style)", () => {
    const prevDoc = globalThis.document;
    const mockDoc = createMockDocument("Init");
    globalThis.document = mockDoc;

    try {
      const stop = mountScope(() => {
        headMount(() => [
          { tag: "title", text: "Safe Title" },
          { tag: "meta", name: "robots", content: "index" },
          { tag: "link", rel: "canonical", href: "https://example.com" },
          { tag: "script", src: "https://evil.com/xss.js", text: "alert(1)" },
          { tag: "base", href: "https://evil.com/" },
          { tag: "style", text: "body { display: none }" },
        ]);
        jsonLdMount("safe", () => '{"@type":"Thing"}');
      });

      assert.equal(mockDoc.title, "Safe Title");
      const tags = mockDoc.head.children.map((el) => el.tagName);
      assert.deepEqual(tags, ["META", "LINK", "SCRIPT"]);
      assert.equal(mockDoc.head.children[2].getAttribute("type"), "application/ld+json");
      assert.equal(mockDoc.head.children[2].getAttribute("src"), null);
      assert.equal(mockDoc.head.children.some((el) => el.tagName === "BASE"), false);
      assert.equal(mockDoc.head.children.some((el) => el.tagName === "STYLE"), false);
      stop();
    } finally {
      globalThis.document = prevDoc;
    }
  });
});
