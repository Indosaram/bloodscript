import test from "node:test";
import assert from "node:assert/strict";
import { Trap, Fail } from "./core.js";
import { document, install } from "./dom.js";
import { errorBoundary, errorBoundaryOut } from "./error_boundary.js";
import { adopt, close, dispose, nextNode, open, render, scope, show, signal, template, withCursor } from "./ui.js";

install();

const makeEl = () => {
  const el = document.createElement("div");
  document.body.append(el);
  return el;
};

test("errorBoundary catches initial render() trap and reset() recovers", () => {
  const el = makeEl();
  let shouldTrap = true;
  let captured = null;
  let resetFn = null;

  const root = scope(() => {
    errorBoundary(
      el,
      null,
      (parent, before) => {
        const span = document.createElement("span");
        render(() => {
          if (shouldTrap) throw new Trap("boom", "initial");
          span.textContent = "recovered";
        });
        parent.insertBefore(span, before);
        return span;
      },
      (info, reset) => {
        captured = info;
        resetFn = reset;
        return (parent, before) => {
          const p = document.createElement("p");
          p.textContent = `err:${info.code}:${info.message}`;
          parent.insertBefore(p, before);
          return p;
        };
      },
    );
  });

  assert.equal(captured.code, "boom");
  assert.ok(el.textContent.includes("err:boom"));

  shouldTrap = false;
  resetFn();
  assert.equal(el.textContent, "recovered");
  dispose(root);
});

test("errorBoundary catches post-mount flush() trap when signal changes", () => {
  const el = makeEl();
  const count = signal(0);
  let captured = null;

  const root = scope(() => {
    errorBoundary(
      el,
      null,
      (parent, before) => {
        const span = document.createElement("span");
        render(() => {
          const v = count.get();
          if (v > 0) throw new Trap("overflow", "post-mount");
          span.textContent = `ok:${v}`;
        });
        parent.insertBefore(span, before);
        return span;
      },
      (info) => {
        captured = info;
        return (parent, before) => {
          const p = document.createElement("p");
          p.textContent = `caught:${info.code}`;
          parent.insertBefore(p, before);
          return p;
        };
      },
    );
  });

  assert.equal(el.textContent, "ok:0");
  assert.equal(captured, null);

  count.set(1);
  assert.equal(captured.code, "overflow");
  assert.equal(el.textContent, "caught:overflow");
  dispose(root);
});

test("errorBoundaryOut catches SSR trap and renders fallback, while rethrowing Fail", () => {
  const out = [];
  errorBoundaryOut(
    out,
    (o) => {
      o.push("<p>partial</p>");
      throw new Trap("divide_by_zero");
    },
    (info) => (o) => o.push(`<div class="err">${info.code}</div>`),
  );
  assert.equal(out.join(""), '<!--eb:err--><div class="err">divide_by_zero</div>');

  assert.throws(
    () => errorBoundaryOut([], () => { throw new Fail("expected"); }, () => () => {}),
    (e) => e instanceof Fail && e.value === "expected",
  );
});

test("errorBoundary catches post-mount traps inside dynamic children (<Show>)", () => {
  const el = makeEl();
  const visible = signal(false);
  const boom = signal(false);
  let captured = null;

  const root = scope(() => {
    errorBoundary(
      el,
      null,
      (parent, before) => {
        const start = document.createComment("[");
        const end = document.createComment("]");
        parent.insertBefore(start, before);
        parent.insertBefore(end, before);
        show(parent, start, () => visible.get(), (p, b) => {
          const span = document.createElement("span");
          render(() => {
            if (boom.get()) throw new Trap("dyn_boom", "from show");
            span.textContent = "dynamic-ok";
          });
          p.insertBefore(span, b);
          return span;
        });
        return start;
      },
      (info) => {
        captured = info;
        return (p, b) => {
          const div = document.createElement("div");
          div.textContent = "caught:" + info.code;
          p.insertBefore(div, b);
          return div;
        };
      },
    );
  });

  visible.set(true);
  assert.equal(el.textContent, "dynamic-ok");
  boom.set(true);
  assert.equal(captured?.code, "dyn_boom");
  assert.equal(el.textContent, "caught:dyn_boom");
  dispose(root);
});

test("errorBoundary initial render() trap does not leak sibling DOM or fallback scope", () => {
  const el = makeEl();
  let shouldTrap = true;
  let fbDisposed = 0;
  let siblingDisposed = 0;
  let resetFn = null;

  const root = scope(() => {
    errorBoundary(
      el,
      null,
      (parent, before) => {
        const first = document.createElement("span");
        first.textContent = "first";
        parent.insertBefore(first, before);
        render(() => {
          if (shouldTrap) throw new Trap("init_trap", "mid");
        });
        adopt(() => { siblingDisposed++; });
        const second = document.createElement("span");
        second.textContent = "LEAKED";
        parent.insertBefore(second, before);
        return first;
      },
      (info, reset) => {
        resetFn = reset;
        return (parent, before) => {
          adopt(() => { fbDisposed++; });
          const p = document.createElement("p");
          p.textContent = "fb:" + info.code;
          parent.insertBefore(p, before);
          return p;
        };
      },
    );
  });

  assert.equal(el.textContent, "fb:init_trap");
  assert.equal(siblingDisposed, 1);
  assert.equal(fbDisposed, 0);

  shouldTrap = false;
  resetFn();
  assert.equal(fbDisposed, 1);
  assert.equal(el.textContent, "firstLEAKED");
  dispose(root);
});

test("errorBoundary mounts fallback cleanly with fresh cursor during hydration", () => {
  const el = makeEl();
  const ssrChild = document.createElement("span");
  ssrChild.textContent = "ssr";
  el.append(ssrChild);

  const root = scope(() => {
    withCursor(el.firstChild, () => {
      errorBoundary(
        el,
        null,
        () => { throw new Trap("hydrate_fail", "boom"); },
        (info) => (p, b) => {
          assert.equal(nextNode(), undefined);
          const div = document.createElement("div");
          div.textContent = "fallback:" + info.code;
          p.insertBefore(div, b);
          return div;
        },
      );
    });
  });

  assert.equal(el.textContent, "fallback:hydrate_fail");
  dispose(root);
});

test("errorBoundary rethrowing Fail in flush() does not freeze reactivity", () => {
  const el = makeEl();
  const trigger = signal(0);
  const other = signal(0);
  const seen = [];

  const root = scope(() => {
    errorBoundary(
      el,
      null,
      (p, b) => {
        const span = document.createElement("span");
        render(() => {
          if (trigger.get() === 1) throw new Fail("expected_fail");
          span.textContent = "ok";
        });
        p.insertBefore(span, b);
        return span;
      },
      () => () => {},
    );
    render(() => { seen.push(other.get()); });
  });

  assert.throws(() => trigger.set(1), (e) => e instanceof Fail && e.value === "expected_fail");
  other.set(42);
  assert.deepEqual(seen, [0, 42]);
  dispose(root);
});

test("errorBoundary hydrates SSR fallback marker cleanly without fake hydration mismatch", () => {
  const tpl = template("<span>client-ok</span>", true);
  const out = [];
  errorBoundaryOut(
    out,
    () => { throw new Trap("ssr_only", "server failed"); },
    (info) => (o) => o.push(`<p class="err">${info.code}</p>`),
  );
  const ssrHtml = out.join("");
  assert.equal(ssrHtml, '<!--eb:err--><p class="err">ssr_only</p>');

  // 1. Client succeeds: consumes <!--eb:err--> + fallback DOM and mounts content non-hydrating
  const el1 = makeEl();
  el1.innerHTML = ssrHtml;
  let afterCursor1 = "unset";
  const root1 = scope(() => {
    withCursor(el1.firstChild, () => {
      errorBoundary(
        el1,
        null,
        (p, b) => {
          const span = open(tpl);
          return close(span, span, p, b);
        },
        (info) => (p, b) => {
          const div = document.createElement("div");
          div.textContent = "fb:" + info.message;
          p.insertBefore(div, b);
          return div;
        },
      );
      afterCursor1 = nextNode();
    });
  });
  assert.equal(el1.textContent, "client-ok");
  assert.equal(afterCursor1, null);
  dispose(root1);

  // 2. Client also throws: catches REAL client error instead of ui.open() mismatch
  const el2 = makeEl();
  el2.innerHTML = ssrHtml;
  let captured = null;
  const root2 = scope(() => {
    withCursor(el2.firstChild, () => {
      errorBoundary(
        el2,
        null,
        (p, b) => {
          const span = open(tpl);
          render(() => { throw new Trap("client_real", "real-boom"); });
          return close(span, span, p, b);
        },
        (info) => {
          captured = info;
          return (p, b) => {
            const div = document.createElement("div");
            div.textContent = `fb:${info.code}:${info.message}`;
            p.insertBefore(div, b);
            return div;
          };
        },
      );
    });
  });
  assert.equal(captured?.code, "client_real");
  assert.match(captured?.message, /real-boom/);
  assert.ok(!captured?.message.includes("expected <span"));
  assert.equal(el2.textContent, `fb:client_real:${captured.message}`);
  dispose(root2);

  // 3. Comment-bounded slot with siblings advances cursor to closing <!--]-->
  const el3 = makeEl();
  el3.innerHTML = `<!--[-->${ssrHtml}<!--]--><p>sibling</p>`;
  const startComment = el3.firstChild;
  let afterCursor3 = null;
  const root3 = scope(() => {
    withCursor(startComment, () => {
      errorBoundary(
        null,
        startComment,
        (p, b) => {
          const span = open(tpl);
          return close(span, span, p, b);
        },
        () => () => {},
      );
      afterCursor3 = nextNode();
    });
  });
  assert.equal(afterCursor3?.nodeType, 8);
  assert.equal(afterCursor3?.data, "]");
  assert.equal(el3.textContent, "client-oksibling");
  dispose(root3);

  // 4. Genuine hydration mismatch without <!--eb:err--> propagates instead of being swallowed
  const el4 = makeEl();
  el4.innerHTML = "<div>wrong-tag</div>";
  assert.throws(() => {
    const r = scope(() => {
      withCursor(el4.firstChild, () => {
        errorBoundary(
          el4,
          null,
          (p, b) => {
            const span = open(tpl);
            return close(span, span, p, b);
          },
          () => () => {},
        );
      });
    });
    dispose(r);
  }, /expected <span>/);
});
