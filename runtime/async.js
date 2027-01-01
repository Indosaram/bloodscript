// Data that arrives later, content that waits for it, and content shown elsewhere in the page.
import { Fail, None, onTaskError, trap } from "./core.js";
import { abortSignal, aborted, message } from "./services.js";
import { adopt, batch, dispose, effect, nextNode, place, put, render, scope, signal, untrack, waiting, withCursor, withWaiting } from "./ui.js";

// While taking over a streamed page: which part this is and how many resources and boundaries it has made so far.
// Server and browser count alike, so the numbers name the same things. page is { read, waits, sameTime, late }.
let part = null, fallbackId = 0;
const nextId = () => part && part.id + "." + part.next++;
export const useId = () => "bls-" + (nextId() ?? "c" + ++fallbackId);
const runPart = (p, f) => { const o = part; part = p; try { return f(); } finally { part = o; } };
export const withPart = (page, id, f, boundary = false) => runPart(page && { page, id, next: 0, boundary }, f);
// Matches server partOut: runs a sibling view or row and its returned block inside one sub-part.
export function partFn(f) {
  if (!part?.boundary) return f();
  const p = { page: part.page, id: nextId(), next: 0, boundary: true }, block = runPart(p, f);
  return (parent, before) => runPart(p, () => block(parent, before));
}

const plain = (f) => withPart(null, "", f);
const DEF_ERR = { message: "Resource failed" };

export function resource(a, b, c) {
  const hasCtx = typeof a !== "function", ctx = hasCtx ? a : null, load = hasCtx ? b : a, track = hasCtx ? c : b;
  const value = signal(None), loading = signal(true), errSig = signal(None), again = signal(0);
  const page = part?.page, id = "r" + nextId();
  let early = null, turn = 0, held = page && track, ac = null, waited = false;
  const set = (v, err, isLoad) => batch(() => { if (v !== undefined) value.set(v); errSig.set(err); loading.set(isLoad); });
  const finish = (v, err) => set(v, v === undefined ? { tag: 1, _0: err ?? DEF_ERR } : None, false);
  const stop = () => (++turn, ac?.abort(), ac = null);
  const refetch = () => { if (!r._d) again.set(untrack(() => again.get()) + 1); };
  const reset = (v) => { if (!r._d) stop(), set(v, None, false); };
  if (held) {
    const take = (sent) => { if (!turn) sent ? finish(sent.v) : refetch(); }, sent = page.read(id);
    if (sent) { take(sent); if (page.late) page.late.push((early = signal(true))); }
    else { waited = true; page.waits.set(id, () => { waited = false; take(page.read(id)); }); }
  }
  adopt(() => {
    r._d = true;
    stop();
    if (waited) page.waits.delete(id);
  });
  render(() => {
    again.get();
    if (held) { held = false; track(); return; }
    ac?.abort();
    const myAc = (ac = new AbortController()), mine = ++turn;
    set(undefined, None, true);
    const reqCtx = ctx?.std$Http?.[abortSignal] ? Object.freeze({ ...ctx, std$Http: ctx.std$Http[abortSignal](myAc.signal) }) : ctx;
    (hasCtx ? load(reqCtx) : load()).then(
      (v) => { if (mine === turn) finish({ tag: 1, _0: v }); },
      (e) => {
        if (mine !== turn || e?.[aborted]) return;
        finish(undefined, { message: message(e instanceof Fail ? (e.value?._0 ?? e.value) : e) });
        onTaskError(e, true);
      },
    );
  });
  const read = (s, first) => {
    if (waiting && !waiting.done && !waiting.has(r)) { waiting.add(r); waiting.grown.set(waiting.size); }
    return !part?.boundary && early?.get() ? first : s.get();
  };
  const r = { get: () => read(value, None), isLoading: () => read(loading, true), refetch, loading, errSig, _g: read, _r: reset, _d: false };
  return r;
}
export const Resource_get = (r) => r.get();
export const Resource_is_loading = (r) => r.isLoading();
export const Resource_error = (r) => r._g(r.errSig, None);
export const Resource_mutate = (r, v) => r._r({ tag: 1, _0: v });
export const Resource_clear = (r) => r._r(None);
export const Resource_refetch = (r) => r.refetch();

const errOf = (m, t) => {
  const i = m.indexOf(":"), s = i > 0 ? JSON.parse(m.slice(i + 1)) : t?.getAttribute("data-err");
  return s ? { message: s } : DEF_ERR;
};

// Shows fallback until everything that content reads before it is shown has arrived, or error if one of those failed.
export function suspense(el, start, content, fallback, error) {
  const at = place(el, start), page = part?.page, id = nextId(), mark = nextNode(), key = "b" + id;
  const make = () => put(content, at), go = (f, e) => wait(at, content, fallback, error, f, e);
  if (!mark) return go();
  const first = mark.nextSibling, kind = mark.data[0];
  if (kind === "!") return withCursor(first, () => withPart(page, id, make, true));
  if (kind === "x") return go(first, errOf(mark.data, page?.read(key)));
  if (!page) return go(first);
  const sent = signal(false);
  render(() => {
    if (!sent.get()) { withCursor(first, () => plain(() => untrack(() => put(fallback(), at)))); return; }
    const chunk = page.read(key);
    at.empty();
    untrack(() => {
      if (!chunk) return go();
      const node = chunk.content.firstChild;
      at.parent.insertBefore(chunk.content, at.before);
      let made;
      try {
        withCursor(node, () => scope((s) => {
          made = s;
          chunk.getAttribute("data-bad") == null ? page.sameTime(() => withPart(page, id, make, true)) : go(node, errOf("", chunk));
        }));
      } catch (e) {
        console.error("could not take over a part of the page, so it is made again:", e);
        dispose(made);
        at.empty();
        go();
      }
    });
  });
  page.waits.set(key, () => sent.set(true));
}

function wait(at, content, fallback, error, first, initErr) {
  let hidden, made = null, drawn = false, lastErr = initErr || DEF_ERR;
  const used = new Set(), state = signal(initErr ? 2 : 0);
  used.grown = signal(0);
  const drop = () => { if (made) { dispose(made); made = null; } };
  adopt(drop);
  const build = () => {
    hidden = document.createDocumentFragment();
    used.done = false;
    withWaiting(used, () => withCursor(undefined, () => plain(() => scope((s) => { made = s; put(content, { parent: hidden, before: null }); }, true))));
  };
  const settle = () => {
    if (untrack(() => state.get()) === 1) return;
    used.grown.get();
    if (initErr) return;
    let s = 1;
    for (const r of used) {
      if (error) {
        const e = r.errSig.get();
        if (e.tag) { lastErr = e._0; s = 2; break; }
      }
      if (r.loading.get()) s = 0;
    }
    if (s === 1) used.done = true;
    if (s === 2) drop();
    state.set(s);
  };
  const retry = () => batch(() => {
    initErr = 0;
    drop();
    used.clear();
    used.grown.set(0);
    untrack(() => {
      build();
      let n = 0;
      for (const r of used) if (!r._d && r.errSig.get().tag) r.refetch(), n++;
      if (!n) settle();
    });
  });
  if (!initErr) build(), untrack(settle);
  render(() => {
    const s = state.get(), keep = !drawn && (!s || initErr);
    if (drawn || (first && !keep)) at.empty();
    if (s === 1) { if (!made) untrack(build); at.parent.insertBefore(hidden, at.before); }
    else {
      if (s) drop();
      withCursor(keep ? first : undefined, () => withWaiting(null, () => plain(() => {
        const v = s ? error?.(lastErr, retry) : fallback();
        untrack(() => put(v, at));
      })));
    }
    drawn = true;
  });
  if (!used.done) effect(settle, 1e15);
}

// Shows content at the end of the element that target selects. It is made once the page is up to date.
export function portal(target, content) {
  effect(() => {
    const to = target(), el = document.querySelector(to);
    if (!el) trap("portal_target", to);
    const start = document.createComment("["), end = document.createComment("]");
    el.append(start, end);
    const at = place(null, start);
    adopt(() => { at.empty(); start.remove(); end.remove(); });
    untrack(() => put(content, at));
  });
}
