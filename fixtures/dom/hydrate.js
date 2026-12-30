import * as $ from "../../runtime/index.js";
import { Page } from "./browser/page_two.js";

export default async function () {
  const out = [];
  const say = (name, v) => out.push(name + ": " + v);
  const app = document.getElementById("app"), q = (s) => app.querySelector(s);
  const shown = () => app.innerHTML.replace(/\r/g, "[CR]").replace(/\u2028/g, "[LS]").replace(/<!--.*?-->/g, "").replace(/<time>.*<\/time>/, "<time/>");
  const html = app.innerHTML, nodes = [...app.querySelectorAll("*")];
  const time = Number(q("time").textContent);
  say("before", shown());
  say("skew", Math.round((Date.now() - time) / 60000) + " minutes");
  // Typed before the page was ready.
  q("#name").value = "early";
  const seen = [];
  const watch = new MutationObserver((l) => seen.push(...l));
  const all = { subtree: true, childList: true, characterData: true, attributes: true };
  watch.observe(app, all);
  let effects = [];
  const log = console.log;
  console.log = (t) => effects.push(t);
  q("#name").value = "ann";
  const stop = $.hydrate(Page, $.browserServices());
  seen.push(...watch.takeRecords());
  say("mutations", seen.length);
  say("same nodes", nodes.every((n, i) => n === [...app.querySelectorAll("*")][i]) && html === app.innerHTML);
  say("effects", effects.join());
  q("button").click();
  say("after click", shown());
  q("#name").value = "bob";
  q("#name").dispatchEvent(new Event("input"));
  say("after typing", q("p").textContent + " " + effects.join());
  stop();

  app.innerHTML = html;
  q("#name").value = "early";
  $.hydrate(Page, $.browserServices())();
  say("typed early", effects.at(-1));

  const errors = [];
  console.error = (...a) => errors.push(a.join(" "));
  app.innerHTML = html.replace("<ul>", "<ol>").replace("</ul>", "</ol>").replace("<i>closed</i>", "");
  const stop2 = $.hydrate(Page, $.browserServices());
  say("wrong page", errors.length + " " + (q("i").textContent === "closed") + " " + q("ul").children.length + " " + (app.children.length === 1));
  q("button").click();
  say("still works", q("u").textContent);
  stop2();
  say("ran", globalThis.ran);
  console.log = log;
  return out;
}
