import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import { startDevClient } from "./dev_client.js";
import { wsFrame } from "./dev_server.js";

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// Minimal DOM supporting shadow DOM, textContent, events, and forbidding innerHTML.
function createFakeDom() {
  class FakeNode {
    constructor(tag) {
      this.tagName = tag ? tag.toUpperCase() : "#fragment";
      this.children = [];
      this.parentNode = null;
      this.listeners = new Map();
      this.id = "";
      this.className = "";
      this.type = "";
      this.shadowRoot = null;
      this._text = "";
    }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this.children.map((c) => c.textContent).join("");
    }
    set textContent(v) {
      this.children = [];
      this._text = String(v);
    }
    set innerHTML(_v) {
      throw new Error("innerHTML must never be used in dev_client.js");
    }
    appendChild(child) {
      if (child.tagName === "#fragment") {
        for (const c of child.children.slice()) this.appendChild(c);
        child.children = [];
        return child;
      }
      if (child.parentNode) child.remove();
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    remove() {
      if (!this.parentNode) return;
      const i = this.parentNode.children.indexOf(this);
      if (i >= 0) this.parentNode.children.splice(i, 1);
      this.parentNode = null;
    }
    attachShadow({ mode }) {
      const root = new FakeNode("#shadow");
      root.mode = mode;
      root.host = this;
      this.shadowRoot = root;
      return root;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(event) {
      for (const fn of [...(this.listeners.get(event.type) ?? [])]) fn(event);
    }
  }

  function findAll(root, pred, out = []) {
    if (!root) return out;
    if (pred(root)) out.push(root);
    for (const c of root.children) findAll(c, pred, out);
    return out;
  }

  const documentElement = new FakeNode("html");
  const body = new FakeNode("body");
  documentElement.appendChild(body);
  const document = {
    documentElement,
    body,
    createElement: (tag) => new FakeNode(tag),
    createDocumentFragment: () => new FakeNode(null),
  };

  const winListeners = new Map();
  const window = {
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      for (const fn of [...(winListeners.get(event.type) ?? [])]) fn(event);
    },
    listenerCount(type) {
      return winListeners.get(type)?.size ?? 0;
    },
  };

  return { document, window, findAll };
}

// Tiny fake hot.js matching the contract interface.
function createFakeHot() {
  const pending = new Set();
  const applies = [];
  let onApply = null;
  const hot = {
    view(id, fn) {
      pending.add(id);
      return fn;
    },
    module(_path, _meta) {},
    async apply() {
      const batch = [...pending];
      pending.clear();
      applies.push(batch);
      if (onApply) return await onApply(batch);
    },
  };
  return {
    hot,
    applies,
    setOnApply(fn) { onApply = fn; },
  };
}

// Tiny fake WebSocket server supporting drops and full stop/restart on the same port.
async function createFakeServer(initialBuild = 1) {
  let build = initialBuild;
  let server = null;
  let port = 0;
  let connections = 0;
  const clients = new Set();
  const waiters = [];

  function notifyWaiters() {
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (connections >= waiters[i].n) {
        const w = waiters.splice(i, 1)[0];
        w.resolve();
      }
    }
  }

  async function start(listenPort = 0) {
    server = http.createServer((req, res) => {
      res.writeHead(404).end();
    });
    server.on("upgrade", (req, socket) => {
      if (req.url === "/@bls/ws") {
        const key = req.headers["sec-websocket-key"];
        const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
        socket.write(
          "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
        );
        clients.add(socket);
        connections += 1;
        socket.write(wsFrame(0x1, JSON.stringify({ type: "hello", build })));
        socket.on("close", () => clients.delete(socket));
        socket.on("error", () => clients.delete(socket));
        notifyWaiters();
        return;
      }
      socket.destroy();
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(listenPort, "127.0.0.1", resolve);
    });
    port = server.address().port;
  }

  await start(0);

  return {
    get url() { return `ws://127.0.0.1:${port}/@bls/ws`; },
    get port() { return port; },
    get connections() { return connections; },
    setBuild(k) { build = k; },
    send(msg) {
      const payload = wsFrame(0x1, JSON.stringify(msg));
      for (const socket of clients) socket.write(payload);
    },
    sendPing() {
      const frame = wsFrame(0x9, Buffer.alloc(0));
      for (const socket of clients) socket.write(frame);
    },
    dropAll() {
      for (const socket of [...clients]) {
        clients.delete(socket);
        socket.destroy();
      }
    },
    async stop() {
      this.dropAll();
      if (!server) return;
      const s = server;
      server = null;
      s.closeAllConnections?.();
      await new Promise((resolve) => s.close(resolve));
    },
    async restart(newBuild) {
      build = newBuild;
      await start(port);
    },
    waitConnections(n) {
      if (connections >= n) return Promise.resolve();
      const d = deferred();
      waiters.push({ n, resolve: d.resolve });
      return d.promise;
    },
  };
}

test("imports all update modules before calling hot.apply once and ignores pings", async () => {
  const srv = await createFakeServer(1);
  const { document, window } = createFakeDom();
  const { hot, applies, setOnApply } = createFakeHot();
  const imported = [];
  const applied = deferred();
  let reloaded = 0;

  setOnApply(() => applied.resolve());

  const client = startDevClient({
    wsUrl: srv.url,
    document,
    window,
    reload: () => { reloaded += 1; },
    importModule: async (url) => {
      if (url === "/runtime/hot.js") return hot;
      imported.push(url);
      hot.view(url, () => url);
      return {};
    },
  });

  try {
    await srv.waitConnections(1);
    srv.sendPing();
    srv.send({ type: "update", build: 2, modules: ["/modules/a.js?v=1", "/modules/b.js?v=1"] });
    await applied.promise;

    assert.deepEqual(imported, ["/modules/a.js?v=1", "/modules/b.js?v=1"]);
    assert.equal(applies.length, 1);
    assert.deepEqual(applies[0], ["/modules/a.js?v=1", "/modules/b.js?v=1"]);
    assert.equal(reloaded, 0);
  } finally {
    client.close();
    await srv.stop();
  }
});

test("serializes updates that arrive while one is being applied and preserves newer errors", async () => {
  const srv = await createFakeServer(1);
  const { document, window } = createFakeDom();
  const { hot, applies, setOnApply } = createFakeHot();
  const events = [];
  const gate1 = deferred();
  const mod1Started = deferred();
  const apply3Done = deferred();

  setOnApply((batch) => {
    events.push("apply:" + batch.join(","));
    if (batch[0] === "/modules/c.js?v=1") apply3Done.resolve();
  });

  const client = startDevClient({
    wsUrl: srv.url,
    document,
    window,
    reload: () => { throw new Error("unexpected reload"); },
    importModule: async (url) => {
      if (url === "/runtime/hot.js") return hot;
      events.push("import:" + url);
      if (url === "/modules/a.js?v=1") {
        mod1Started.resolve();
        await gate1.promise;
      }
      hot.view(url, () => url);
      return {};
    },
  });

  try {
    await srv.waitConnections(1);
    srv.send({ type: "update", build: 2, modules: ["/modules/a.js?v=1"] });
    await mod1Started.promise;

    // Two updates arrive while update 1 is still importing.
    srv.send({ type: "update", build: 3, modules: ["/modules/b.js?v=1"] });
    srv.send({ type: "update", build: 4, modules: ["/modules/c.js?v=1"] });

    // Release update 1; updates 2 and 3 must run strictly after it, never interleaved.
    gate1.resolve();
    await apply3Done.promise;

    assert.deepEqual(events, [
      "import:/modules/a.js?v=1",
      "apply:/modules/a.js?v=1",
      "import:/modules/b.js?v=1",
      "apply:/modules/b.js?v=1",
      "import:/modules/c.js?v=1",
      "apply:/modules/c.js?v=1",
    ]);
    assert.equal(applies.length, 3);

    // An error arriving while an update is in flight must remain visible after the older update finishes.
    const gate4 = deferred();
    const mod4Started = deferred();
    const origAppend = document.body.appendChild.bind(document.body);
    const overlayShown = deferred();
    document.body.appendChild = (node) => {
      const r = origAppend(node);
      if (node.id === "bls-dev-overlay") overlayShown.resolve();
      return r;
    };

    // Close and start a fresh client with gated import to test update-then-error race.
    client.close();
    const client2 = startDevClient({
      wsUrl: srv.url,
      document,
      window,
      reload: () => { throw new Error("unexpected reload"); },
      importModule: async (url) => {
        if (url === "/runtime/hot.js") return hot;
        if (url === "/modules/d.js?v=1") {
          mod4Started.resolve();
          await gate4.promise;
        }
        hot.view(url, () => url);
        return {};
      },
    });
    try {
      await srv.waitConnections(2);
      srv.send({ type: "update", build: 5, modules: ["/modules/d.js?v=1"] });
      await mod4Started.promise;
      srv.send({ type: "error", build: 6, errors: [{ file: "d.blsx", line: 2, column: 1, code: "E_PARSE", message: "bad token" }] });
      gate4.resolve();
      await overlayShown.promise;
      assert.ok(client2.overlay);
      assert.match(client2.overlay.shadowRoot.textContent, /bad token/);
    } finally {
      client2.close();
    }
  } finally {
    client.close();
    await srv.stop();
  }
});

test("reloads when a module throws during import or hot.apply throws", async () => {
  const srv = await createFakeServer(1);
  const { document, window } = createFakeDom();
  const { hot, setOnApply } = createFakeHot();

  // Case 1: module throws on import.
  const reloaded1 = deferred();
  let count1 = 0;
  const c1 = startDevClient({
    wsUrl: srv.url,
    document,
    window,
    reload: () => { count1 += 1; reloaded1.resolve(); },
    importModule: async (url) => {
      if (url === "/runtime/hot.js") return hot;
      throw new SyntaxError("broken module");
    },
  });
  try {
    await srv.waitConnections(1);
    srv.send({ type: "update", build: 2, modules: ["/modules/broken.js?v=1"] });
    await reloaded1.promise;
    assert.equal(count1, 1);
  } finally {
    c1.close();
  }

  // Case 2: hot.apply throws.
  const reloaded2 = deferred();
  let count2 = 0;
  setOnApply(() => { throw new Error("apply crashed"); });
  const c2 = startDevClient({
    wsUrl: srv.url,
    document,
    window,
    reload: () => { count2 += 1; reloaded2.resolve(); },
    importModule: async (url) => (url === "/runtime/hot.js" ? hot : {}),
  });
  try {
    await srv.waitConnections(2);
    srv.send({ type: "update", build: 3, modules: ["/modules/ok.js?v=1"] });
    await reloaded2.promise;
    assert.equal(count2, 1);
  } finally {
    c2.close();
    await srv.stop();
  }
});

test("shows compile error in shadow DOM, closes on Escape or button, and disappears on good build", async () => {
  const srv = await createFakeServer(1);
  const { document, window, findAll } = createFakeDom();
  const { hot, setOnApply } = createFakeHot();

  let onOverlayAdded = null;
  let onOverlayRemoved = null;
  const origAppend = document.body.appendChild.bind(document.body);
  document.body.appendChild = (node) => {
    const r = origAppend(node);
    if (node.id === "bls-dev-overlay") {
      const origRemove = node.remove.bind(node);
      node.remove = () => { origRemove(); onOverlayRemoved?.(); };
      onOverlayAdded?.();
    }
    return r;
  };

  const client = startDevClient({
    wsUrl: srv.url,
    document,
    window,
    reload: () => { throw new Error("unexpected reload"); },
    importModule: async (url) => (url === "/runtime/hot.js" ? hot : {}),
  });

  try {
    await srv.waitConnections(1);

    // 1. Error shows in shadow DOM.
    let shown = deferred();
    onOverlayAdded = () => shown.resolve();
    srv.send({
      type: "error",
      build: 2,
      errors: [{
        file: "src/app.blsx",
        line: 12,
        column: 4,
        code: "E_TYPE",
        message: "expected i32, found str",
        frame: "12 | let x: i32 = \"hi\"\n   |                ^^^^",
      }],
    });
    await shown.promise;

    assert.ok(client.overlay);
    assert.equal(client.overlay.shadowRoot.mode, "open");
    const text = client.overlay.shadowRoot.textContent;
    assert.match(text, /E_TYPE/);
    assert.match(text, /src\/app\.blsx:12:4/);
    assert.match(text, /expected i32, found str/);
    assert.match(text, /let x: i32 = "hi"/);

    // 2. Escape closes it.
    window.dispatchEvent({ type: "keydown", key: "Escape" });
    assert.equal(client.overlay, null);
    assert.equal(document.body.children.length, 0);

    // 3. Close button closes it.
    shown = deferred();
    onOverlayAdded = () => shown.resolve();
    srv.send({ type: "error", build: 3, errors: [{ message: "second error" }] });
    await shown.promise;
    const btn = findAll(client.overlay.shadowRoot, (n) => n.tagName === "BUTTON")[0];
    assert.ok(btn);
    btn.dispatchEvent({ type: "click" });
    assert.equal(client.overlay, null);

    // 4. Disappears on next good build (ok).
    shown = deferred();
    onOverlayAdded = () => shown.resolve();
    srv.send({ type: "error", build: 4, errors: [{ message: "third error" }] });
    await shown.promise;
    const removed1 = deferred();
    onOverlayRemoved = () => removed1.resolve();
    srv.send({ type: "ok", build: 5 });
    await removed1.promise;
    assert.equal(client.overlay, null);

    // 5. Disappears on next good build (update).
    shown = deferred();
    onOverlayAdded = () => shown.resolve();
    srv.send({ type: "error", build: 6, errors: [{ message: "fourth error" }] });
    await shown.promise;
    const applied = deferred();
    setOnApply(() => applied.resolve());
    const removed2 = deferred();
    onOverlayRemoved = () => removed2.resolve();
    srv.send({ type: "update", build: 7, modules: ["/modules/app.js?v=2"] });
    await Promise.all([applied.promise, removed2.promise]);
    assert.equal(client.overlay, null);
  } finally {
    client.close();
    await srv.stop();
  }
});

test("shows runtime errors from window events and hot.apply results, clearing on good build", async () => {
  const srv = await createFakeServer(1);
  const { document, window } = createFakeDom();
  const { hot, setOnApply } = createFakeHot();
  let onOverlayAdded = null;
  const origAppend = document.body.appendChild.bind(document.body);
  document.body.appendChild = (node) => {
    const r = origAppend(node);
    if (node.id === "bls-dev-overlay") onOverlayAdded?.(node);
    return r;
  };

  setOnApply(() => [{ file: "src/view.blsx", line: 7, column: 2, message: "render boom" }]);

  const client = startDevClient({
    wsUrl: srv.url,
    document,
    window,
    reload: () => { throw new Error("unexpected reload"); },
    importModule: async (url) => (url === "/runtime/hot.js" ? hot : {}),
  });

  try {
    await srv.waitConnections(1);

    window.dispatchEvent({ type: "error", error: new TypeError("cannot read x"), filename: "app.js", lineno: 9, colno: 3 });
    assert.ok(client.overlay);
    assert.match(client.overlay.shadowRoot.textContent, /cannot read x/);

    window.dispatchEvent({ type: "unhandledrejection", reason: new Error("async failed") });
    assert.match(client.overlay.shadowRoot.textContent, /async failed/);

    const applyShown = deferred();
    onOverlayAdded = () => applyShown.resolve();
    srv.send({ type: "update", build: 2, modules: ["/modules/v.js?v=1"] });
    await applyShown.promise;
    // hot.apply returned a render error: old page stays (no reload) and overlay shows the error.
    assert.ok(client.overlay);
    assert.match(client.overlay.shadowRoot.textContent, /render boom/);

    // Cleared on next ok.
    const removed = deferred();
    const origRemove = client.overlay.remove.bind(client.overlay);
    client.overlay.remove = () => { origRemove(); removed.resolve(); };
    srv.send({ type: "ok", build: 3 });
    await removed.promise;
    assert.equal(client.overlay, null);
  } finally {
    client.close();
    await srv.stop();
  }
});

test("handles overlay with very long error text and with many errors", async () => {
  const { document, window, findAll } = createFakeDom();
  const client = startDevClient({
    WebSocket: null,
    document,
    window,
  });

  try {
    const longMsg = "X".repeat(10000);
    const longFrame = "Y".repeat(12000);
    client.showCompileErrors([{
      file: "src/" + "a".repeat(300) + ".blsx",
      line: 99,
      column: 1,
      code: "E_LONG",
      message: longMsg,
      frame: longFrame,
    }]);
    assert.ok(client.overlay);
    const longText = client.overlay.shadowRoot.textContent;
    assert.ok(longText.includes(longMsg));
    assert.ok(longText.includes(longFrame));

    const many = Array.from({ length: 120 }, (_, i) => ({
      file: `src/f${i}.blsx`,
      line: i + 1,
      column: 2,
      code: `E_${i}`,
      message: `problem number ${i}`,
      frame: `${i + 1} | bad_${i}()`,
    }));
    client.showCompileErrors(many);
    const cards = findAll(client.overlay.shadowRoot, (n) => n.tagName === "ARTICLE");
    assert.equal(cards.length, 120);
    const title = findAll(client.overlay.shadowRoot, (n) => n.className === "title")[0];
    assert.equal(title.textContent, "Compile error (120)");
    assert.match(cards[0].textContent, /problem number 0/);
    assert.match(cards[119].textContent, /problem number 119/);
  } finally {
    client.close();
  }
});

test("renders HTML in error text strictly as plain text without innerHTML", async () => {
  const { document, window, findAll } = createFakeDom();
  const client = startDevClient({
    WebSocket: null,
    document,
    window,
  });

  try {
    const payload = '<script>window.__xss=1</script><img src=x onerror="alert(1)"><b>bold</b>';
    client.showCompileErrors([{
      file: "<b>evil.blsx</b>",
      line: 1,
      column: 1,
      code: "<svg onload=alert(1)>",
      message: payload,
      frame: `1 | let s = "${payload}"`,
    }]);
    assert.ok(client.overlay);
    const root = client.overlay.shadowRoot;
    assert.equal(findAll(root, (n) => n.tagName === "SCRIPT").length, 0);
    assert.equal(findAll(root, (n) => n.tagName === "IMG").length, 0);
    assert.equal(findAll(root, (n) => n.tagName === "B").length, 0);
    assert.equal(findAll(root, (n) => n.tagName === "SVG").length, 0);
    assert.ok(root.textContent.includes(payload));
    assert.ok(root.textContent.includes("<b>evil.blsx</b>"));
    assert.ok(root.textContent.includes("<svg onload=alert(1)>"));
  } finally {
    client.close();
  }
});

test("reconnects with growing delays up to 2 s and resets delay after reconnecting", () => {
  const { document, window } = createFakeDom();
  const instances = [];
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.closed = false;
      instances.push(this);
    }
    close() { this.closed = true; }
  }

  const delays = [];
  let nextTask = null;
  const client = startDevClient({
    wsUrl: "/@bls/ws",
    WebSocket: FakeWebSocket,
    document,
    window,
    setTimeout(fn, ms) {
      delays.push(ms);
      nextTask = fn;
      return delays.length;
    },
    clearTimeout() { nextTask = null; },
  });

  try {
    assert.equal(instances.length, 1);
    for (let i = 0; i < 7; i++) {
      instances[instances.length - 1].onerror();
      assert.equal(instances[instances.length - 1].closed, true);
      const run = nextTask;
      nextTask = null;
      run();
    }
    assert.deepEqual(delays, [100, 200, 400, 800, 1600, 2000, 2000]);

    // Successful open resets delay back to 100 ms.
    instances[instances.length - 1].onopen();
    instances[instances.length - 1].onerror();
    assert.equal(delays[delays.length - 1], 100);
  } finally {
    client.close();
    assert.equal(window.listenerCount("keydown"), 0);
    assert.equal(window.listenerCount("error"), 0);
    assert.equal(window.listenerCount("unhandledrejection"), 0);
    assert.equal(window.listenerCount("beforeunload"), 0);
    assert.equal(window.listenerCount("pagehide"), 0);
    assert.equal(window.listenerCount("pageshow"), 0);
  }
});

test("closes cleanly on beforeunload/pagehide without scheduling a reconnect and restores on persisted pageshow", () => {
  const { document, window } = createFakeDom();
  const instances = [];
  let scheduled = 0;
  let reloadCount = 0;

  class FakeWS {
    constructor(url) {
      this.url = url;
      this.closed = false;
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
      instances.push(this);
    }
    close() {
      this.closed = true;
    }
  }

  const client = startDevClient({
    wsUrl: "ws://127.0.0.1:5173/@bls/ws",
    build: 1,
    document,
    window,
    WebSocket: FakeWS,
    reload: () => { reloadCount += 1; },
    setTimeout: () => { scheduled += 1; return scheduled; },
    clearTimeout: () => {},
  });

  try {
    assert.equal(instances.length, 1);
    const first = instances[0];
    assert.equal(first.closed, false);

    // Navigating away (e.g. Firefox firing beforeunload before closing the WebSocket):
    // must close the socket immediately and never schedule a reconnect or reload.
    window.dispatchEvent({ type: "beforeunload" });
    assert.equal(first.closed, true);
    assert.equal(scheduled, 0);
    assert.equal(instances.length, 1);

    // Even if a late close/message arrives after beforeunload, no reconnect or reload happens.
    first.onclose?.();
    assert.equal(scheduled, 0);
    assert.equal(reloadCount, 0);

    // Restoring from bfcache (pageshow with persisted: true) reconnects cleanly.
    window.dispatchEvent({ type: "pageshow", persisted: true });
    assert.equal(instances.length, 2);
    assert.equal(instances[1].closed, false);

    // pagehide also closes cleanly without scheduling a reconnect.
    window.dispatchEvent({ type: "pagehide", persisted: false });
    assert.equal(instances[1].closed, true);
    assert.equal(scheduled, 0);
  } finally {
    client.close();
    assert.equal(window.listenerCount("beforeunload"), 0);
    assert.equal(window.listenerCount("pagehide"), 0);
    assert.equal(window.listenerCount("pageshow"), 0);
  }
});

test("handles connection drop and server restart, reloading only when build changed", async () => {
  const srv = await createFakeServer(1);
  const { document, window } = createFakeDom();
  const reloaded = deferred();
  let reloadCount = 0;

  const client = startDevClient({
    wsUrl: srv.url,
    document,
    window,
    initialDelay: 5,
    maxDelay: 20,
    reload: () => { reloadCount += 1; reloaded.resolve(); },
  });

  try {
    // 1. Initial connection (build 1) -> no reload.
    await srv.waitConnections(1);
    assert.equal(reloadCount, 0);

    // 2. Connection dropped, server still on build 1 -> reconnects without reload.
    srv.dropAll();
    await srv.waitConnections(2);
    assert.equal(reloadCount, 0);

    // 3. Server stops completely, then restarts on same port with build 2 -> reconnects and reloads.
    await srv.stop();
    await srv.restart(2);
    await srv.waitConnections(3);
    await reloaded.promise;
    assert.equal(reloadCount, 1);
  } finally {
    client.close();
    await srv.stop();
  }
});

test("reloads immediately on reload event", async () => {
  const srv = await createFakeServer(1);
  const { document, window } = createFakeDom();
  const reloaded = deferred();
  let reloadCount = 0;

  const client = startDevClient({
    wsUrl: srv.url,
    document,
    window,
    reload: () => { reloadCount += 1; reloaded.resolve(); },
  });

  try {
    await srv.waitConnections(1);
    srv.send({ type: "reload", build: 2 });
    await reloaded.promise;
    assert.equal(reloadCount, 1);
  } finally {
    client.close();
    await srv.stop();
  }
});
