import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  compileRoutes,
  matchRoute,
  paramsToBsMap,
  createRouter,
  handleLinkClick,
  isActiveSelector,
  isDataRequest,
  formatDataResponse,
  outlet,
  DATA_MIME,
  DATA_CONTENT_TYPE,
} from "./router.js";
import { stateIn } from "./html.js";
import { BsMap } from "./collections.js";
import { install as installDom, document as shimDocument } from "./dom.js";

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("compileRoutes & matchRoute (radix trie)", () => {
  const tree = compileRoutes([
    { id: "home", path: "/" },
    { id: "about", path: "/about" },
    { id: "api-runs", path: "/api/runs" },
    { id: "post-featured", path: "/posts/featured" },
    { id: "post-slug", path: "/posts/[slug]" },
    { id: "post-rest", path: "/posts/[...rest]" },
    { id: "org-repo", path: "/[org]/[repo]" },
    { id: "user-settings", path: "/[user]/settings" },
    { id: "docs-catchall", path: "/docs/[...path]" },
  ]);

  it("enforces priority: static > param > catch-all", () => {
    const mStatic = matchRoute(tree, "/posts/featured");
    assert.equal(mStatic.route.id, "post-featured");
    assert.deepEqual(mStatic.params, {});

    const mParam = matchRoute(tree, "/posts/hello-world");
    assert.equal(mParam.route.id, "post-slug");
    assert.deepEqual(mParam.params, { slug: "hello-world" });

    const mCatchAll = matchRoute(tree, "/posts/2026/12/release");
    assert.equal(mCatchAll.route.id, "post-rest");
    assert.deepEqual(mCatchAll.params, { rest: "2026/12/release" });
  });

  it("avoids param allocation on static matches", () => {
    const m1 = matchRoute(tree, "/about");
    const m2 = matchRoute(tree, "/api/runs");
    assert.equal(m1.route.id, "about");
    assert.equal(m2.route.id, "api-runs");
    assert.strictEqual(m1.params, m2.params);
    assert.deepEqual(m1.params, {});
  });

  it("matches multi-param /[org]/[repo] and backtracks static sibling /[user]/settings", () => {
    const repoMatch = matchRoute(tree, "/acme/bloodscript");
    assert.equal(repoMatch.route.id, "org-repo");
    assert.deepEqual(repoMatch.params, { org: "acme", repo: "bloodscript" });

    const settingsMatch = matchRoute(tree, "/alice/settings");
    assert.equal(settingsMatch.route.id, "user-settings");
    assert.deepEqual(settingsMatch.params, { user: "alice" });
  });

  it("matches catch-all /docs/[...path] and decodes URI segments", () => {
    const m = matchRoute(tree, "/docs/getting-started/hello%20world/radix");
    assert.equal(m.route.id, "docs-catchall");
    assert.deepEqual(m.params, { path: "getting-started/hello world/radix" });

    const single = matchRoute(tree, "/docs/intro/");
    assert.equal(single.route.id, "docs-catchall");
    assert.deepEqual(single.params, { path: "intro" });
  });

  it("returns null on unmatched paths and converts params to BsMap", () => {
    assert.equal(matchRoute(tree, "/does/not/exist/anywhere"), null);

    const m = matchRoute(tree, "/acme/bloodscript");
    const bsMap = paramsToBsMap(m.params);
    assert.ok(bsMap instanceof BsMap);
    assert.equal(bsMap.entries.get("org")?.[1], "acme");
    assert.equal(bsMap.entries.get("repo")?.[1], "bloodscript");
  });
});

describe("createRouter: parallel navigate, redirects, race cancellation & prefetch", () => {
  const tree = compileRoutes([
    { id: "home", path: "/" },
    { id: "post", path: "/posts/[slug]" },
    { id: "login", path: "/login" },
    { id: "old", path: "/old" },
  ]);

  it("fetches SPA data and loads view chunk in parallel", async () => {
    const dataGate = deferred();
    const viewGate = deferred();
    const events = [];

    const router = createRouter({
      tree,
      initialUrl: "/",
      initialProps: { home: { title: "Home" } },
      loadView(routeId) {
        events.push(`view-start:${routeId}`);
        return viewGate.promise;
      },
      fetchData(url, init) {
        assert.equal(init.headers.Accept, DATA_MIME);
        events.push(`data-start:${url}`);
        return dataGate.promise;
      },
    });

    const navPromise = router.navigate("/posts/perf?tab=bench");

    // Both must be kicked off before either resolves
    assert.deepEqual(events, ["data-start:/posts/perf?tab=bench", "view-start:post"]);
    assert.equal(router.navigating(), true);

    const encoded = formatDataResponse({
      status: 200,
      redirect: null,
      propsByRoute: { post: { heading: "Fast Router" } },
      head: { title: "Fast Router" },
    });

    dataGate.resolve({ status: 200, text: async () => encoded.body });
    viewGate.resolve(() => "PostView");

    const res = await navPromise;
    assert.equal(res.ok, true);
    assert.equal(router.navigating(), false);
    assert.equal(router.url(), "/posts/perf?tab=bench");
    assert.equal(router.pathname(), "/posts/perf");
    assert.deepEqual(router.params(), { slug: "perf" });
    assert.deepEqual(router.query(), { tab: "bench" });
    assert.equal(router.matchedRoute().id, "post");
    assert.deepEqual(router.propsByRoute(), { post: { heading: "Fast Router" } });

    router.dispose();
  });

  it("follows server redirects seamlessly", async () => {
    const router = createRouter({
      tree,
      initialUrl: "/",
      loadView: async (id) => () => id,
      fetchData: async (url) => {
        if (url === "/old") {
          const redir = formatDataResponse({
            status: 302,
            redirect: "/login",
            propsByRoute: {},
            head: null,
          });
          return { status: 302, text: async () => redir.body };
        }
        const ok = formatDataResponse({
          status: 200,
          redirect: null,
          propsByRoute: { login: { message: "Sign in" } },
          head: { title: "Login" },
        });
        return { status: 200, text: async () => ok.body };
      },
    });

    const res = await router.navigate("/old");
    assert.equal(res.ok, true);
    assert.equal(router.pathname(), "/login");
    assert.equal(router.matchedRoute().id, "login");
    assert.deepEqual(router.propsByRoute(), { login: { message: "Sign in" } });
    assert.equal(router.navigating(), false);

    router.dispose();
  });

  it("cancels stale in-flight navigations via AbortController + monotonic nav ID", async () => {
    const slowGate = deferred();
    const fastGate = deferred();
    let slowSignal = null;

    const router = createRouter({
      tree,
      initialUrl: "/",
      loadView: async (id) => () => id,
      fetchData(url, init) {
        if (url === "/posts/slow") {
          slowSignal = init.signal;
          return slowGate.promise;
        }
        return fastGate.promise;
      },
    });

    const slowNav = router.navigate("/posts/slow");
    const fastNav = router.navigate("/posts/fast");

    // Slow navigation must be aborted immediately when fast navigation starts
    assert.equal(slowSignal.aborted, true);

    const fastBody = formatDataResponse({
      status: 200,
      propsByRoute: { post: { slug: "fast" } },
    }).body;
    fastGate.resolve({ status: 200, text: async () => fastBody });

    const fastRes = await fastNav;
    assert.equal(fastRes.ok, true);
    assert.equal(router.pathname(), "/posts/fast");

    // Even if the stale slow request later resolves, it must not overwrite /posts/fast
    const slowBody = formatDataResponse({
      status: 200,
      propsByRoute: { post: { slug: "slow" } },
    }).body;
    slowGate.resolve({ status: 200, text: async () => slowBody });

    const slowRes = await slowNav;
    assert.equal(slowRes.aborted, true);
    assert.equal(router.pathname(), "/posts/fast");
    assert.deepEqual(router.propsByRoute(), { post: { slug: "fast" } });

    router.dispose();
  });

  it("deduplicates prefetch and reuses warm cache on navigate", async () => {
    let dataCalls = 0;
    let viewCalls = 0;

    const router = createRouter({
      tree,
      initialUrl: "/",
      loadView: async (id) => {
        viewCalls++;
        return () => id;
      },
      fetchData: async () => {
        dataCalls++;
        const res = formatDataResponse({
          status: 200,
          propsByRoute: { login: { prefetched: true } },
        });
        return { status: 200, text: async () => res.body };
      },
    });

    router.prefetch("/login");
    router.prefetch("/login");
    assert.equal(dataCalls, 1);
    assert.equal(viewCalls, 1);

    await router.navigate("/login");
    assert.equal(dataCalls, 1);
    assert.equal(viewCalls, 1);
    assert.deepEqual(router.propsByRoute(), { login: { prefetched: true } });

    router.dispose();
  });

  it("rejects unsafe URLs via checkUrl", async () => {
    const router = createRouter({
      tree,
      initialUrl: "/",
      fetchData: async () => {
        throw new Error("Should not fetch unsafe URL");
      },
    });

    const res = await router.navigate("javascript:alert(1)");
    assert.equal(res.ok, false);
    assert.equal(router.pathname(), "/");

    router.dispose();
  });
});

describe("handleLinkClick & isActiveSelector", () => {
  const tree = compileRoutes([
    { id: "home", path: "/" },
    { id: "about", path: "/about" },
  ]);

  it("bypasses modifier keys, non-primary buttons, target=_blank, and defaultPrevented", () => {
    const navigated = [];
    const fakeRouter = {
      navigate(href, opts) {
        navigated.push({ href, opts });
      },
    };

    const makeEvent = (overrides = {}) => {
      const ev = {
        button: 0,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        ...overrides,
      };
      return ev;
    };

    // Modifier keys & middle click bypass
    for (const mod of [
      { metaKey: true },
      { ctrlKey: true },
      { shiftKey: true },
      { altKey: true },
      { button: 1 },
      { button: 2 },
      { defaultPrevented: true },
    ]) {
      const ev = makeEvent(mod);
      assert.equal(handleLinkClick(fakeRouter, ev, "/about"), false);
    }
    assert.equal(navigated.length, 0);

    // target="_blank" bypass
    const blankEv = makeEvent();
    assert.equal(handleLinkClick(fakeRouter, blankEv, "/about", { target: "_blank" }), false);
    assert.equal(blankEv.defaultPrevented, false);

    // Normal primary click triggers SPA navigation
    const okEv = makeEvent();
    assert.equal(handleLinkClick(fakeRouter, okEv, "/about"), true);
    assert.equal(okEv.defaultPrevented, true);
    assert.equal(navigated.length, 1);
    assert.equal(navigated[0].href, "/about");
  });

  it("tracks active route via O(1) isActiveSelector", async () => {
    const router = createRouter({
      tree,
      initialUrl: "/",
      fetchData: async () => ({
        status: 200,
        text: async () => formatDataResponse({ status: 200, propsByRoute: {} }).body,
      }),
    });

    const isActive = isActiveSelector(router);
    assert.equal(isActive("/"), true);
    assert.equal(isActive("/about"), false);

    await router.navigate("/about");
    assert.equal(isActive("/"), false);
    assert.equal(isActive("/about"), true);

    router.dispose();
  });
});

describe("submitAction & automatic loader revalidation", () => {
  const tree = compileRoutes([
    { id: "todos", path: "/todos" },
    { id: "done", path: "/done" },
  ]);

  it("submits formData with Accept: application/x-bls-data and revalidates active loaders", async () => {
    let items = ["Initial"];
    const requests = [];

    const router = createRouter({
      tree,
      initialUrl: "/todos",
      initialProps: { todos: { items: ["Initial"] } },
      fetchData: async (url, init) => {
        requests.push({ url, method: init.method, accept: init.headers.Accept });
        if (init.method === "POST" && url === "/todos/add") {
          items = [...items, "New Task"];
          const actionResp = formatDataResponse({
            status: 200,
            data: { created: true },
            errors: null,
          });
          return { status: 200, text: async () => actionResp.body };
        }
        // Revalidation GET for /todos
        const loaderResp = formatDataResponse({
          status: 200,
          propsByRoute: { todos: { items } },
        });
        return { status: 200, text: async () => loaderResp.body };
      },
    });

    const result = await router.submitAction("/todos/add", "title=New+Task");
    assert.equal(result.status, 200);
    assert.deepEqual(result.data, { created: true });
    assert.equal(result.errors, null);

    // Must have sent POST action then GET revalidation
    assert.deepEqual(requests, [
      { url: "/todos/add", method: "POST", accept: DATA_MIME },
      { url: "/todos", method: "GET", accept: DATA_MIME },
    ]);
    assert.deepEqual(router.propsByRoute(), { todos: { items: ["Initial", "New Task"] } });

    router.dispose();
  });

  it("follows redirect returned by submitAction", async () => {
    const router = createRouter({
      tree,
      initialUrl: "/todos",
      fetchData: async (url, init) => {
        if (init.method === "POST") {
          const res = formatDataResponse({ status: 303, redirect: "/done" });
          return { status: 303, text: async () => res.body };
        }
        const res = formatDataResponse({
          status: 200,
          propsByRoute: { done: { ok: true } },
        });
        return { status: 200, text: async () => res.body };
      },
    });

    const result = await router.submitAction("/todos/complete", {});
    assert.equal(result.redirect, "/done");
    assert.equal(router.pathname(), "/done");
    assert.deepEqual(router.propsByRoute(), { done: { ok: true } });

    router.dispose();
  });
});

describe("isDataRequest & formatDataResponse round-trip with stateIn", () => {
  it("detects Accept: application/x-bls-data on Headers and plain objects", () => {
    const h = new Headers({ Accept: "application/x-bls-data, */*;q=0.1" });
    assert.equal(isDataRequest(h), true);
    assert.equal(isDataRequest({ accept: DATA_MIME }), true);
    assert.equal(isDataRequest({ Accept: "text/html" }), false);
    assert.equal(isDataRequest(null), false);
  });

  it("round-trips payload through formatDataResponse and stateIn", () => {
    const payload = {
      status: 200,
      redirect: null,
      propsByRoute: {
        post: {
          title: "BloodScript",
          tags: ["fast", "ssr", "spa"],
          count: 42,
        },
      },
      head: { title: "BloodScript — Post" },
    };

    const formatted = formatDataResponse(payload);
    assert.equal(formatted.status, 200);
    assert.equal(formatted.headers["content-type"], DATA_CONTENT_TYPE);
    assert.equal(formatted.headers.vary, "Accept");

    const decoded = stateIn(formatted.body);
    assert.deepEqual(decoded, payload);
  });

  it("unwraps BsHeaders Option<str> in isDataRequest", () => {
    const someAccept = { get: (k) => (k === "accept" ? { tag: 1, _0: DATA_MIME } : { tag: 0 }) };
    const noneAccept = { get: () => ({ tag: 0 }) };
    const htmlAccept = { get: () => ({ tag: 1, _0: "text/html" }) };
    assert.equal(isDataRequest(someAccept), true);
    assert.equal(isDataRequest(noneAccept), false);
    assert.equal(isDataRequest(htmlAccept), false);
  });

  it("auto-compiles routes array and strips basePath in createRouter", async () => {
    const router = createRouter({
      routes: [
        { pattern: "/", load: async () => () => "Home" },
        { pattern: "/posts/[id]", load: async () => () => "Post" },
      ],
      basePath: "/app/",
      initialUrl: "/app/posts/42",
      fetchData: async () => ({
        status: 200,
        text: async () => formatDataResponse({ status: 200, propsByRoute: { "/": {} } }).body,
      }),
    });
    assert.equal(router.matchedRoute().pattern, "/posts/[id]");
    assert.deepEqual(router.params(), { id: "42" });

    await router.navigate("/app/");
    assert.equal(router.matchedRoute().pattern, "/");
    router.dispose();
  });

  it("renders outlet with insert(el, start, fn) argument order", () => {
    installDom();
    const container = shimDocument.createElement("div");
    const start = shimDocument.createComment("[");
    const end = shimDocument.createComment("]");
    container.appendChild(start);
    container.appendChild(end);

    const router = createRouter({
      routes: [
        {
          id: "home",
          pattern: "/",
          view: () => (parent, before) => {
            const span = shimDocument.createElement("span");
            span.textContent = "outlet-ok";
            parent.insertBefore(span, before);
            return span;
          },
        },
      ],
      initialUrl: "/",
    });

    outlet(container, start, router);
    assert.equal(container.textContent, "outlet-ok");
    router.dispose();
  });
});
