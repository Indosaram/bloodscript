// Data that arrives later, content that waits for it, and content shown elsewhere in the page.
import { onTaskError, trap } from "./core.js";
import { adopt, batch, dispose, effect, nextNode, place, put, render, scope, signal, untrack, waiting, withCursor, withWaiting } from "./ui.js";

// While taking over a streamed page: which part this is and how many resources and boundaries it has made so far.
// Server and browser count alike, so the numbers name the same things. page is { read, waits, sameTime, late }.
let part = null;
const nextId = () => part && part.id + "." + part.next++;
export function withPart(page, id, f, boundary = false) {
  const outer = part;
  part = page && { page, id, next: 0, boundary };
  try { return f(); } finally { part = outer; }
}
// Matches server partOut: runs a sibling view or row and its returned block inside one sub-part.
export function partFn(f) {
  if (!part?.boundary) return f();
  const p = { page: part.page, id: nextId(), next: 0, boundary: true };
  const outer = part;
  part = p;
  let block;
  try { block = f(); } finally { part = outer; }
  return (parent, before) => {
    const o = part;
    part = p;
    try { return block(parent, before); } finally { part = o; }
  };
}

// load starts the work. track only reads what load depends on; without it nothing can be taken from the server.
export function resource(load, track) {
  const none = { tag: 0 }, value = signal(none), loading = signal(true), failed = signal(false), again = signal(0);
  const page = part?.page, id = "r" + nextId();
  let early = null, turn = 0, held = page && track;
  const finish = (v) => batch(() => {
    if (v) value.set(v); else failed.set(true);
    loading.set(false);
  });
  const refetch = () => again.set(untrack(() => again.get()) + 1);
  if (held) {
    const take = (sent) => { if (turn) return; if (sent) finish(sent.v); else refetch(); };
    const sent = page.read(id);
    if (sent) {
      take(sent);
      // The server made what is outside every boundary before the data came, so that starts without it here too.
      if (page.late) page.late.push((early = signal(true)));
    } else page.waits.set(id, () => take(page.read(id)));
  }
  adopt(() => { turn = -1; });
  render(() => {
    again.get();
    if (held) { held = false; track(); return; }
    const mine = ++turn;
    loading.set(true);
    failed.set(false);
    load().then((v) => { if (mine === turn) finish({ tag: 1, _0: v }); }, (e) => { if (mine === turn) { finish(); onTaskError(e, true); } });
  });
  const read = (s, first) => {
    if (waiting && !waiting.done && !waiting.has(r)) { waiting.add(r); waiting.grown.set(waiting.size); }
    return !part?.boundary && early?.get() ? first : s.get();
  };
  const r = { get: () => read(value, none), isLoading: () => read(loading, true), refetch, loading, failed };
  return r;
}
export const Resource_get = (r) => r.get();
export const Resource_is_loading = (r) => r.isLoading();
export const Resource_refetch = (r) => r.refetch();

// Shows fallback until everything that content reads before it is shown has arrived, or error if one of those failed.
export function suspense(el, start, content, fallback, error) {
  const at = place(el, start), page = part?.page, id = nextId(), mark = nextNode();
  const make = () => put(content, at), view = (f) => untrack(() => put(f(), at));
  if (!mark) return wait(at, content, fallback, error);
  const first = mark.nextSibling, kind = mark.data[0];
  if (kind === "!") return withCursor(first, () => withPart(page, id, make, true));
  if (kind === "x") return withCursor(first, () => withPart(null, "", () => view(error)));
  if (!page) return wait(at, content, fallback, error, first);
  const sent = signal(false);
  render(() => {
    if (!sent.get()) { withCursor(first, () => withPart(null, "", () => view(fallback))); return; }
    const chunk = page.read("b" + id);
    at.empty();
    untrack(() => {
      if (!chunk) return wait(at, content, fallback, error);
      const node = chunk.content.firstChild;
      at.parent.insertBefore(chunk.content, at.before);
      let made;
      try {
        withCursor(node, () => scope((s) => {
          made = s;
          if (chunk.dataset.bad === undefined) page.sameTime(() => withPart(page, id, make, true)); else view(error);
        }));
      } catch (e) {
        console.error("could not take over a part of the page, so it is made again:", e);
        dispose(made);
        at.empty();
        wait(at, content, fallback, error);
      }
    });
  });
  page.waits.set("b" + id, () => sent.set(true));
}
// Make content out of sight and show it when it is ready. first is the fallback's first node if the server made it.
function wait(at, content, fallback, error, first) {
  const hidden = document.createDocumentFragment(), used = new Set(), state = signal(0);
  let made, drawn = false;
  used.grown = signal(0);
  withWaiting(used, () => withCursor(undefined, () => withPart(null, "", () => scope((s) => {
    made = s;
    put(content, { parent: hidden, before: null });
  }))));
  const settle = () => {
    if (used.done) return;
    used.grown.get();
    let s = 1;
    for (const r of used) {
      if (error && r.failed.get()) { s = 2; break; }
      if (r.loading.get()) s = 0;
    }
    if (s) { used.done = true; state.set(s); }
  };
  untrack(settle);
  render(() => {
    const s = state.get(), view = (f) => withWaiting(null, () => { const v = f(); untrack(() => put(v, at)); });
    if (drawn || (s && first)) at.empty();
    if (s === 1) at.parent.insertBefore(hidden, at.before);
    else if (s === 2) { dispose(made); view(error); }
    else withCursor(drawn ? undefined : first, () => view(fallback));
    drawn = true;
  });
  // What arrives can make content that loads more, so this looks again only after that has been made.
  if (!used.done) effect(settle, 1e15);
}

// Shows content at the end of the element that target selects. It is made once the page is up to date.
export function portal(target, content) {
  effect(() => {
    const to = target(), el = document.querySelector(to);
    if (!el) trap("portal_target", to);
    const start = document.createComment("["), end = document.createComment("]");
    el.append(start, end);
    untrack(() => put(content, place(null, start)));
    adopt(() => {
      while (start.nextSibling !== end) start.nextSibling.remove();
      start.remove();
      end.remove();
    });
  });
}
