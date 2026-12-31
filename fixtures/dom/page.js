import * as $ from "../../runtime/index.js";
import { Counter, Form, Pick, Table } from "./app.js";

const plain = (el) => el.innerHTML.replace(/<!--.*?-->/g, "");
// Changes to the page made by f, and what they were.
async function changes(el, f) {
  const seen = [];
  const watch = new MutationObserver((l) => seen.push(...l));
  watch.observe(el, { subtree: true, childList: true, characterData: true, attributes: true });
  f();
  seen.push(...watch.takeRecords());
  watch.disconnect();
  return seen;
}

export default async function () {
  const out = [];
  const say = (name, v) => out.push(name + ": " + v);
  const box = document.createElement("div");
  document.body.append(box);
  const ctx = $.browserServices();

  // Listeners added and removed. The first click handler adds the document's one, which stays.
  // They are counted, to prove that nothing is left.
  let listeners = 0;
  const { addEventListener, removeEventListener } = EventTarget.prototype;
  EventTarget.prototype.addEventListener = function (...a) { listeners++; return addEventListener.apply(this, a); };
  EventTarget.prototype.removeEventListener = function (...a) { listeners--; return removeEventListener.apply(this, a); };

  let stop = $.renderTo(box, Counter, ctx, { start: 1 });
  say("counter", plain(box));
  box.querySelector("#add").click();
  say("after add", plain(box));
  box.querySelector("span button").click();
  say("after reset", plain(box));
  say("listeners", listeners);
  stop();
  say("stopped", box.innerHTML + listeners);

  const rows = Array.from({ length: 6 }, (_, i) => ({ id: i + 1, label: "r" + (i + 1) }));
  stop = $.renderTo(box, Table, ctx, { rows, picked: 2 });
  const table = () => [...box.querySelectorAll("tr")].map((r) => r.textContent + (r.className.includes("on") ? "*" : "")).join(" ");
  const list = () => [...box.querySelectorAll("li")].map((r) => r.textContent).join(" ");
  const nodes = () => [...box.querySelectorAll("tr")];
  say("table", table() + " | " + list());
  let before = nodes();
  let m = await changes(box.querySelector("table"), () => box.querySelector("#edit").click());
  say("edit", m.length + " " + m[0].type + " " + table() + " | " + list());
  say("same rows", nodes().every((r, i) => r === before[i]));
  m = await changes(box.querySelector("tbody"), () => box.querySelector("#swap").click());
  say("swap", m.length + " " + table() + " | " + list());
  m = await changes(box.querySelector("table"), () => nodes()[0].click());
  say("pick", m.length + " " + table());
  box.querySelector("#drop").click();
  say("drop", table() + " | " + list());
  box.querySelector("#front").click();
  say("front", table() + " | " + list());
  say("table listeners", listeners);
  box.querySelector("#clear").click();
  say("clear", table() + "|" + list() + "| " + listeners);
  stop();

  stop = $.renderTo(box, Form, ctx, { url: "/a?b=1&c" });
  const q = (s) => box.querySelector(s);
  say("form", plain(box));
  say("values", [q("#name").value, q("#age").value, q("#ok").checked, q("#pick").value, q("textarea").value].join());
  const type = (s, v) => { const el = q(s); el.focus(); el.value = v; el.dispatchEvent(new Event("input", { bubbles: true })); };
  type("#name", "김<b>");
  type("#age", "x");
  type("#age", " 42 ");
  q("#ok").click();
  q("#key").dispatchEvent(new KeyboardEvent("keydown", { key: "K" }));
  say("typed", plain(box));
  say("values", [q("#name").value, q("#age").value, q("#ok").checked, q("textarea").value, q("svg").lastElementChild.namespaceURI].join());
  stop();
  say("end", box.innerHTML + listeners);
  try {
    $.renderTo(box, Form, ctx, { url: " java\nscript:alert(1)" });
    say("bad url", "shown");
  } catch (e) { say("bad url", e.message.replace("\n", "?")); }
  stop = $.renderTo(box, Pick, ctx, {});
  const picked = () => [...box.querySelectorAll("p")].map((p) => p.textContent).join();
  const picks = [picked()];
  for (const id of ["#fill", "#both"]) { box.querySelector(id).click(); picks.push(picked()); }
  say("pick", picks.join("|"));
  stop();
  return out;
}
