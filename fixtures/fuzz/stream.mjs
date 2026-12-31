// Random pages streamed to a browser, with data, chunk borders, and the app's script arriving in random order. The page
// shows what its data says, is taken over without being made again, and every button works.
// node stream.mjs FROM TO, beside page.blsx built to out/. The delays only choose an order.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { setTimeout as after } from "node:timers/promises";
import { stream } from "./out/page.server.js";
import { setTaskErrorHandler } from "./out/runtime/core.js";
import { launch } from "../../../scripts/browser.mjs";
import { rng } from "../../../fixtures/fuzz/programs.mjs";

setTaskErrorHandler(() => {});
const Text = "Text", Res = "Res", Dep = "Dep", Susp = "Susp", Rows = "Rows", Cond = "Cond";
let now;
globalThis.tree = () => now.t;
globalThis.load = async (id) => {
  const { delays, fails } = now;
  if (delays[id]) await after(delays[id]);
  if (fails.includes(id)) throw new Error("failed");
  return "v" + id;
};
function plan(seed) {
  const r = rng(seed);
  let id = 0;
  const some = (deep) => Array.from({ length: 1 + r(3) }, () => node(deep));
  const node = (deep) => {
    const k = r(deep > 0 ? 8 : 3);
    if (k === 0) return { tag: Text, _0: "<t" + r(9) + ">" };
    if (k === 1) return { tag: Res, _0: id++ };
    if (k === 2) return { tag: Dep, _0: id++, _1: id++ };
    if (k < 6) return { tag: Susp, err: r(2) === 0, kids: some(deep - 1), id: id++ };
    if (k === 6) return { tag: Rows, _0: some(deep - 1) };
    return { tag: Cond, _0: r(2), _1: node(deep - 1), _2: node(deep - 1) };
  };
  const t = some(3), ids = Array.from({ length: id }, (_, i) => i);
  return { t, r, fails: ids.filter(() => r(6) === 0), delays: ids.map(() => (r(3) ? r(40) : 0)), script: r(3) ? r(60) : 0, cut: r(3) === 0 };
}
// What the page says once everything has arrived. `catches` is whether the boundary around it shows an error.
const FAILED = {};
function text({ fails }, nodes, catches) {
  const data = (id) => {
    if (!fails.includes(id)) return "v" + id;
    if (catches) throw FAILED;
    return null;
  };
  const show = (t) => {
    if (t.tag === Text) return t._0;
    if (t.tag === Res) return (data(t._0) ?? "none") + "r" + t._0 + ":0";
    if (t.tag === Dep) { const first = data(t._0); return first === null ? "nodep" : first + "+" + (data(t._1) ?? "none"); }
    if (t.tag === Rows) return text(now, t._0, catches);
    if (t.tag === Cond) return "pick" + show(t._0 % 2 === 0 ? t._1 : t._2);
    try { return text(now, t.kids, t.err); } catch (e) { if (e !== FAILED) throw e; return "err" + t.id; }
  };
  return nodes.map(show).join("");
}

const server = createServer(async (req, res) => {
  if (req.url === "/app.js") {
    await after(now.script);
    res.writeHead(200, { "content-type": "text/javascript" }).end(readFileSync("out/page.js"));
  } else if (req.url === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.write("<!doctype html><title>t</title><script>load = async (id) => { if (" + JSON.stringify(now.fails) + ".includes(id)) throw new Error('failed'); return 'v' + id; }; tree = () => (" + JSON.stringify(now.t).replaceAll("<", "\\u003c") + ");</script><body>");
    for await (const bytes of stream({}, { script: "/app.js" })) {
      for (let at = 0, size; at < bytes.length; at += size) {
        size = now.cut ? 1 + now.r(Math.ceil(bytes.length / 3)) : bytes.length;
        res.write(bytes.subarray(at, at + size));
        if (now.cut) await after(now.r(4));
      }
    }
    res.end();
  } else res.writeHead(404).end();
}).listen(0);
const browser = await launch(), page = await browser.newPage(), logged = [];
page.on("pageerror", (e) => logged.push(e.message));
page.on("console", (m) => { if (m.text().startsWith("could not take over")) logged.push(m.text().split("\n")[0]); });

const [from, to] = process.argv.slice(2).map(Number);
let bad = 0;
for (let seed = from; seed < to; seed++) {
  now = plan(seed);
  logged.length = 0;
  await page.goto("http://localhost:" + server.address().port + "/", { waitUntil: "load" });
  // The first button counts only after the page was taken over.
  const seen = await page.evaluate((want) => new Promise((done) => {
    const main = () => document.querySelector("#app main"), top = () => document.querySelector("button.b");
    const look = () => {
      if (main().textContent !== want) return top().textContent === "top:0" && top().click();
      stop();
      const others = [...document.querySelectorAll("button.b")].slice(1);
      for (const b of others) b.click();
      done(others.every((b) => b.isConnected && b.textContent.endsWith(":1")) ? "" : "a button does nothing");
    };
    const watch = new MutationObserver(look), tick = setInterval(look, 5);
    const late = setTimeout(() => { stop(); done("shows " + main().textContent + "\n instead of " + want); }, 5000);
    const stop = () => { watch.disconnect(); clearInterval(tick); clearTimeout(late); };
    watch.observe(document, { subtree: true, childList: true, characterData: true });
    look();
  }), "top:1" + text(now, now.t, false));
  const why = seen || logged[0];
  if (why && bad++ < 5) console.log("seed " + seed + ": " + why);
}
console.log(to - from + " pages, " + bad + " wrong");
await browser.close();
server.close();
