// Changes the state of random.blsx at random and checks after each step that the page shows what the state says, and that
// whatever is still shown kept its element, typed text, count, and, if nothing moved, the focus.
// The page is random.js?n=STEPS&seed=NUMBER.
import * as $ from "../../runtime/index.js";
import { Page } from "./browser/random.js";
import { Page as ServerPage } from "./server/random.js";

const want = (s, extra) => {
  const cells = [], n = s.n, add = (at, text) => cells.push([at, String(text)]), kind = s.kind, x = kind._0;
  if (n > 6) add("if-high", n); else if (n > 2) add(n * 2 > 8 ? "if-mid" : "if-low", n * 2);
  if (kind.tag === "Num") add(x > 5 ? "match-big" : "match-num", x);
  if (kind.tag === "Text") add("match-text", x);
  if (kind.tag === "Pair") add(kind._1 ? "match-yes" : "match-no", kind._1 ? x : x + n);
  if (s.on) { add("show", n); if (n > 4) add("show-if", n); } else add(n % 2 ? "show-odd" : "show-even", n);
  add("box", "box");
  add(s.on ? "inner-on" : "inner-off", n);
  const shown = s.items.filter((i) => i.on || s.on);
  if (n !== 5) {
    for (const i of shown) {
      add("a" + i.id, i.tags.length + " " + n);
      if (i.kind.tag === "Num") add("a" + i.id + "-num", i.kind._0);
      if (i.kind.tag === "Text") add("a" + i.id + "-text", i.kind._0);
      for (const t of i.tags) add("a" + i.id + "-t" + t, t + " " + i.id);
    }
    for (const i of s.items) {
      const total = i.tags.length + n;
      if (i.kind.tag === "Num") add("b" + i.id + (i.kind._0 > 5 ? "-big" : "-num"), i.kind._0 + " " + total);
      else if (i.on) add("b" + i.id + "-on", total);
    }
    for (const i of s.items) if (i.kind.tag !== "Empty") add("c" + i.id + "-" + i.kind.tag.toLowerCase(), i.kind._0);
  }
  add("late", "late " + n);
  if (s.on) { add("side", n); for (const i of shown) add("side" + i.id, n); }
  return cells;
};

export default async function () {
  const query = new URL(import.meta.url).searchParams, steps = +(query.get("n") ?? 400);
  let seed = +(query.get("seed") ?? 7);
  const r = (k) => (seed = (seed * 48271) % 2147483647) % k;
  const words = ["", "a", "<b>&amp;", "\u00e9\u{1f600}", "  two  ", "한글"];
  const kind = () => [{ tag: "Num", _0: r(9) }, { tag: "Num", _0: r(9) }, { tag: "Text", _0: words[r(6)] }, { tag: "Pair", _0: r(9), _1: r(2) === 1 }, "Empty"].map((k) => (k === "Empty" ? { tag: k } : k))[r(5)];
  const some = (k, f) => { const l = []; for (let i = 0; i < k; i++) if (r(3)) l.splice(r(l.length + 1), 0, f(i)); return l; };
  const item = (id) => ({ id, kind: kind(), on: r(2) === 1, tags: some(4, (t) => t) });
  const given = (k) => (k.tag === "Empty" ? "Empty" : k);
  const pass = (s) => ({ ...s, kind: given(s.kind), items: s.items.map((i) => ({ ...i, kind: given(i.kind) })) });
  // The same values as the program has them inside.
  const inner = (k) => ({ tag: ["Num", "Text", "Pair", "Empty"].indexOf(k.tag), _0: k._0, _1: k._1 });
  const first = { n: 4, on: true, kind: { tag: "Num", _0: 1 }, items: [item(0), item(1), item(2)] };
  const props = { first: { ...first, kind: inner(first.kind), items: first.items.map((i) => ({ ...i, kind: inner(i.kind) })) } };
  document.body.innerHTML = $.renderToString(ServerPage, $.browserServices(), props) + '<aside id="side"></aside>';
  const html = document.querySelectorAll(".cell").length, nodes = [...document.querySelectorAll(".cell")];
  $.hydrate(Page, $.browserServices());
  const q = (x) => document.querySelector(x), lines = [];
  let bad = 0, checks = 0, s = first, known = new Map(), focus = null;
  const form = { name: "ann", size: 3, agreed: false, pick: "b", note: "" };
  const fail = (step, what, got, wanted) => { if (bad++ < 5) lines.push("step " + step + ": " + what + ": " + JSON.stringify(got) + " instead of " + JSON.stringify(wanted)); };
  const settle = () => new Promise((done) => { const c = new MessageChannel(); c.port1.onmessage = done; c.port2.postMessage(0); });
  const check = (step, moved) => {
    const is = (what, got, wanted) => { checks++; if (JSON.stringify(got) !== JSON.stringify(wanted)) fail(step, what, got, wanted); };
    const cells = [...document.querySelectorAll(".cell")], next = new Map();
    is("cells", cells.map((e) => [e.dataset.at, e.querySelector("b").textContent]), want(s));
    for (const e of cells) {
      const at = e.dataset.at, old = known.get(at) ?? { e, typed: "", count: 0 };
      if (old.e !== e) fail(step, at + " was made again", 0, 0);
      is(at + " typed", e.firstChild.value, old.typed);
      is(at + " count", e.children[1].textContent, old.count + "/" + old.count * 2);
      next.set(at, { ...old, e });
    }
    known = next;
    if (focus && !known.has(focus)) focus = null;
    if (focus && !moved) is("focus", document.activeElement === known.get(focus).e.firstChild, true);
    if (moved && focus && document.activeElement !== known.get(focus).e.firstChild) focus = null;
    const echo = q("#echo");
    is("echo", echo.textContent, [form.name, form.size, form.agreed ? "yes" : "no", form.pick, form.note].join("|"));
    is("form", [q("#name").value, q("#size").value, q("#agreed").checked, q("#pick").value, q("#note").value], [form.name, String(form.size), form.agreed, form.pick, form.note]);
    is("attributes", [echo.className, echo.getAttribute("title"), echo.hidden], ["x" + (s.on ? " on" : "") + (s.n > 4 ? " many" : ""), s.on ? form.name : null, form.agreed]);
    const drawn = [...q("svg").children].map((e) => [e.localName, e.namespaceURI === q("svg").namespaceURI, e.getAttribute("width")]);
    is("svg", drawn, [["circle", true, null], s.on ? ["rect", true, String(s.n)] : ["linearGradient", true, null]]);
    is("math", [q("math").firstElementChild.localName, q("math").firstElementChild.namespaceURI === q("math").namespaceURI], [s.on ? "mi" : "mn", true]);
    q("#choice").click();
    is("chosen handler", q("#choice").textContent, s.on ? "yes" : "no");
    is("optional attribute", q("#maybe").checked, s.on && s.n > 4);
    is("radius", q("circle").getAttribute("r"), String(s.n));
  };
  await settle();
  check("first", true);
  if (nodes.some((e) => !e.isConnected)) fail("first", "the browser made cells again that the server had made", html, 0);
  const enter = (el, v, event = "input") => { el.value = v; el.dispatchEvent(new Event(event, { bubbles: true })); };
  for (let step = 1; step <= steps; step++) {
    const at = [...known.keys()][r(known.size)], cell = known.get(at), was = s;
    let moved = false;
    switch (r(16)) {
      case 0: case 1: s = { ...s, n: r(9) }; break;
      case 2: s = { ...s, on: !s.on }; break;
      case 3: s = { ...s, kind: kind() }; break;
      case 4: case 5: s = { ...s, items: s.items.map((i) => (r(2) ? { ...item(i.id), tags: i.tags } : i)) }; break;
      case 6: s = { ...s, items: s.items.map((i) => ({ ...i, tags: some(4, (t) => t) })) }; moved = true; break;
      case 7: s = { ...s, items: some(6, (id) => s.items.find((i) => i.id === id) ?? item(id)) }; moved = true; break;
      case 8: s = { n: r(9), on: r(2) === 1, kind: kind(), items: some(6, item) }; moved = true; break;
      case 9: case 10: cell.e.firstChild.value = cell.typed = words[r(6)] + step; break;
      case 11: case 12: cell.e.children[1].click(); cell.count++; break;
      case 13: cell.e.firstChild.focus(); focus = at; break;
      case 14: {
        const k = r(5), w = words[r(6)];
        if (k === 0) enter(q("#name"), (form.name = w));
        if (k === 1) enter(q("#size"), (form.size = r(100)));
        if (k === 2) { q("#agreed").click(); form.agreed = !form.agreed; }
        if (k === 3) enter(q("#pick"), (form.pick = "abc"[r(3)]), "change");
        if (k === 4) enter(q("#note"), (form.note = w + "\n" + w));
        break;
      }
      case 15: q("#reset").click(); Object.assign(form, { name: "", size: form.size + 1, agreed: !form.agreed, pick: "c", note: "<&" }); break;
    }
    if (s !== was) globalThis.setState(pass(s));
    await settle();
    check(step, moved);
  }
  lines.push(steps + " steps, " + bad + " differences" + (checks > steps * 10 ? "" : ", but only " + checks + " checks"));
  return lines;
}
