// <ErrorBoundary fallback={fn(err, reset) { ... }}> — catches both render() and post-mount flush() traps.
import { Fail } from "./core.js";
import { adopt, batch, dispose, nextNode, place, put, scope, untrack, withCursor, withError } from "./ui.js";

function toTrapInfo(e) {
  if (e && typeof e === "object") {
    return {
      code: typeof e.code === "string" ? e.code : "runtime_error",
      message: typeof e.message === "string" ? e.message : String(e),
    };
  }
  return { code: "runtime_error", message: String(e) };
}

let activeBoundary = null;

export function errorBoundary(el, start, content, fallback) {
  const at = place(el, start);
  const outer = activeBoundary;
  let active = null, fbScope = null, failed = false, mounting = false, caughtErr = null;

  const disposeContent = () => {
    if (active) {
      const prev = active;
      active = null;
      dispose(prev);
    }
  };

  const disposeFallback = () => {
    if (fbScope) {
      const prev = fbScope;
      fbScope = null;
      dispose(prev);
    }
  };

  const clear = () => {
    disposeContent();
    disposeFallback();
    at.empty();
  };

  adopt(() => {
    disposeContent();
    disposeFallback();
  });

  const reset = () => {
    if (!failed) return;
    failed = false;
    caughtErr = null;
    batch(() => {
      clear();
      withCursor(undefined, mount);
    });
  };

  const showFallback = (e) => {
    const info = toTrapInfo(e);
    const prev = activeBoundary;
    activeBoundary = outer;
    try {
      untrack(() => {
        withCursor(undefined, () => {
          withError(outer, () => {
            scope((s) => {
              fbScope = s;
              put(fallback(info, reset), at);
            }, true);
          });
        });
      });
    } catch (fe) {
      disposeFallback();
      if (outer) outer(fe);
      else throw fe;
    } finally {
      activeBoundary = prev;
    }
  };

  const onError = (e) => {
    if (e instanceof Fail || e?.code === "hydration") throw e;
    if (failed) return;
    failed = true;
    if (mounting) {
      caughtErr = e;
      return;
    }
    batch(() => {
      clear();
      showFallback(e);
    });
  };

  const mount = () => {
    const hydrating = nextNode() !== undefined;
    const mark = hydrating ? nextNode() : null;
    const ssrFallback = mark?.nodeType === 8 && mark.data === "eb:err";
    if (ssrFallback) at.empty();
    mounting = true;
    caughtErr = null;
    const prev = activeBoundary;
    activeBoundary = onError;
    try {
      const runContent = () => {
        withError(onError, () => {
          scope((s) => {
            active = s;
            put(content, at);
          }, true);
        });
      };
      if (ssrFallback) withCursor(undefined, runContent);
      else runContent();
    } catch (e) {
      if (e instanceof Fail || e?.code === "hydration") {
        mounting = false;
        disposeContent();
        throw e;
      }
      if (!failed) {
        failed = true;
        caughtErr = e;
      }
    } finally {
      activeBoundary = prev;
      mounting = false;
    }
    if (failed) {
      const err = caughtErr;
      caughtErr = null;
      batch(() => {
        clear();
        showFallback(err);
      });
      if (hydrating) withCursor(at.before);
    } else if (ssrFallback) {
      withCursor(at.before);
    }
  };

  mount();
  return { reset, dispose: clear };
}

export function errorBoundaryOut(out, content, fallback) {
  const buf = Object.assign([], { select: out.select ? out.select.slice() : [] });
  const staged = [];
  if (out.head) {
    buf.head = typeof out.head.add === "function" ? { add: (tag) => staged.push(tag) } : staged;
  }
  try {
    if (typeof content === "function") content(buf);
  } catch (e) {
    if (e instanceof Fail || (e && typeof e === "object" && !("message" in e) && !("code" in e))) throw e;
    out.push("<!--eb:err-->");
    const fb = fallback(toTrapInfo(e), () => {});
    if (typeof fb === "function") fb(out);
    else if (typeof fb === "string") out.push(fb);
    return;
  }
  if (out.head && staged.length) {
    if (typeof out.head.add === "function") {
      for (let i = 0; i < staged.length; i++) out.head.add(staged[i]);
    } else if (Array.isArray(out.head)) {
      out.head.push(...staged);
    }
  }
  for (let i = 0; i < buf.length; i++) out.push(buf[i]);
}
