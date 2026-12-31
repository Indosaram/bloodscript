import { App } from "./browser/prop_memo.js";
import * as $ from "../../runtime/index.js";

export default async function run() {
  globalThis.__ticks = {};
  let resolveSlow;
  globalThis.slow = () => new Promise((r) => { resolveSlow = r; });

  const root = document.createElement("div");
  document.body.append(root);
  const stop = $.renderTo(root, App, $.browserServices());
  const out = [];
  const t = (k) => globalThis.__ticks[k] ?? 0;

  out.push(`init many=${root.querySelector("#many").textContent} ticks=${t("many")}`);
  out.push(`unused=${root.querySelector("#unused").textContent}`);
  out.push(`handler before=${root.querySelector("#hbtn").textContent} ticks=${t("handler")}`);
  out.push(`tree items=${root.querySelectorAll(".b").length} ticks=${t("tree")}`);
  out.push(`susp before=${root.querySelector("#swait")?.textContent ?? "none"}:${root.querySelector("#sval")?.textContent ?? "none"}`);

  // Handler-only prop: lazy, cached across clicks, recomputes on change.
  root.querySelector("#hbtn").click();
  root.querySelector("#hbtn").click();
  out.push(`handler click1=${root.querySelector("#hbtn").textContent} ticks=${t("handler")}`);

  // Non-Eq function prop.
  root.querySelector("#fbtn").click();
  const f1 = root.querySelector("#fbtn").textContent;
  root.querySelector("#flip").click();
  root.querySelector("#fbtn").click();
  const f2 = root.querySelector("#fbtn").textContent;
  out.push(`fn=${f1}->${f2}`);

  // Signal update: many and handler each recompute once.
  root.querySelector("#inc").click();
  out.push(`after inc many=${root.querySelector("#many").textContent} ticks=${t("many")}`);
  root.querySelector("#hbtn").click();
  out.push(`handler click2=${root.querySelector("#hbtn").textContent} ticks=${t("handler")}`);

  // Resource resolves inside child's <Suspense>.
  const revealed = new Promise((resolve) => {
    const obs = new MutationObserver(() => {
      if (root.querySelector("#sval")) { obs.disconnect(); resolve(); }
    });
    obs.observe(root, { childList: true, subtree: true });
  });
  resolveSlow("OK");
  await revealed;
  out.push(`susp after=${root.querySelector("#swait")?.textContent ?? "none"}:${root.querySelector("#sval")?.textContent ?? "none"}`);

  stop();
  return out;
}
