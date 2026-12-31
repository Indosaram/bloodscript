// Content that loads more once its first data is there stays hidden until all of it has come, as on the server.
import * as $ from "../../runtime/index.js";
import { Page } from "./browser/waterfall.js";

export default async function () {
  const loads = {}, load = (name) => (loads[name] ??= Promise.withResolvers());
  globalThis.load = (name) => load(name).promise;
  $.setTaskErrorHandler(() => {});
  document.body.innerHTML = '<div id="app"></div>';
  $.renderTo(document.getElementById("app"), Page, $.browserServices());
  const settle = () => new Promise((done) => { const c = new MessageChannel(); c.port1.onmessage = done; c.port2.postMessage(0); });
  const lines = [], see = async (what) => { await settle(); lines.push(what + ": " + [...document.querySelectorAll("p")].map((p) => p.textContent).join(", ")); };
  await see("at first");
  load("a").resolve("A");
  await see("after a");
  load("b").resolve("B");
  await see("after b");
  load("bad").reject(new Error("bad"));
  await see("after bad");
  return lines;
}
