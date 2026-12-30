// Streams page_three to headless Chromium and prints what a person sees: node stream.mjs, beside server/ and browser/.
// Nothing here waits for time to pass: the test itself finishes each load and holds back the app's script.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { extname } from "node:path";
import { Page } from "./server/page_three.js";
import * as $ from "../../runtime/index.js";
import { serverServices } from "../../runtime/server.js";
const { chromium } = createRequire(process.env.BS_PLAYWRIGHT)("playwright-core");

const root = fileURLToPath(new URL("../../", import.meta.url));
const gate = () => { const g = {}; g.wait = new Promise((ok, no) => { g.open = ok; g.fail = no; }); return g; };
let loads, script, logged = [], streamed;
const load = (name) => (loads[name] ??= gate());
globalThis.slow = (name) => load(name).wait;
$.setTaskErrorHandler((e) => logged.push(e.message));
process.on("unhandledRejection", (e) => { console.log("unhandled: " + e); process.exit(1); });

const main = `import { Page } from "./browser/page_three.js";
import * as $ from "/runtime/index.js";
globalThis.calls = [];
globalThis.slow = (name) => { calls.push(name); return globalThis.never && name !== "next" ? new Promise(() => {}) : name === "bad" ? Promise.reject(new Error("bad")) : Promise.resolve("local " + name); };
$.setTaskErrorHandler((e) => calls.push("logged " + e.message));
const real = $.browserServices();
globalThis.stop = $.hydrate(Page, real);
globalThis.ready = true;`;
const server = createServer(async (req, res) => {
  const path = new URL(req.url, "http://x").pathname;
  try {
    if (path === "/") {
      const html = { "content-type": "text/html; charset=utf-8", "content-security-policy": "script-src 'nonce-n1' 'self'" };
      res.writeHead(200, html).write('<!doctype html><title>t</title><div id="side"></div>');
      const real = serverServices();
      const ctx = { ...real, std$Clock: { ...real.std$Clock, now_ms: () => 1000 } };
      const reader = $.renderToStream(Page, ctx, {}, { nonce: "n1", script: "/out/test-stream/main.js" }).getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done || streamed.cut) break;
        res.write(value);
      }
      if (streamed.cut) await reader.cancel();
      res.end();
      streamed.open();
    } else {
      if (path === "/out/test-stream/main.js") await script.wait;
      const body = path === "/out/test-stream/main.js" ? main : await readFile(root + path.slice(1));
      res.writeHead(200, { "content-type": "text/javascript" }).end(body);
    }
  } catch (e) { res.writeHead(404).end(String(e)); }
}).listen(0);

const browser = await chromium.launch();
const answer = { user: "USER", one: "</script><b>1</b>", two: "TWO", deep: "DEEP", row: "ROW", inner: "INNER" };
const finish = (name) => (name === "bad" ? load(name).fail(new Error("secret")) : load(name).open(answer[name]));
async function visit(f) {
  loads = {}; script = gate(); streamed = gate();
  const page = await browser.newPage();
  page.on("pageerror", (e) => console.log("pageerror: " + e.message));
  page.on("console", (m) => { if (m.type() === "error") console.log("console: " + m.text()); });
  await page.goto("http://localhost:" + server.address().port + "/", { waitUntil: "commit" });
  const text = (s) => page.waitForFunction((t) => document.querySelector("main")?.innerText.includes(t), s);
  const show = async (name) => console.log(name + ": " + (await page.evaluate(() => document.querySelector("#app").innerHTML.replace(/<!--.*?-->/g, "").replace(/\d{13}\.0/, "the real time"))));
  await f(page, text, show);
  await page.close();
}
try {
  console.log("== the app takes over first");
  await visit(async (page, text, show) => {
    await page.waitForSelector("output");
    await show("shell");
    script.open();
    await page.waitForFunction(() => globalThis.ready);
    await page.click("#n");
    for (const name of ["deep", "two", "one", "row", "bad", "user", "inner"]) finish(name);
    await streamed.wait;
    await text("INNER");
    await text("failed");
    await show("all");
    await page.click("#n");
    console.log("still live: " + (await page.evaluate(() => [document.querySelector("section").innerText, document.querySelector("em").innerText, document.querySelector("q").innerText, "calls " + calls.join()].join(" | "))));
    await page.click("#who");
    await text("local next");
    console.log("reload: " + (await page.evaluate(() => document.querySelector("#shell").innerText + " | " + document.querySelector("section").innerText + " | calls " + calls.join())));
    await page.click("#open");
    await page.click("#side u");
    console.log("portal: " + (await page.evaluate(() => document.querySelector("#side").innerText + " " + document.querySelector("#n").innerText)));
    await page.click("#open");
    console.log("portal closed: " + (await page.evaluate(() => document.querySelector("#side").childNodes.length)));
    await page.click("#open");
    await page.fill("#age", "41");
    await page.check("#ok");
    console.log("form: " + (await page.evaluate(() => document.querySelector("output").innerText)));
    await page.fill("#age", "x");
    console.log("not a number: " + (await page.evaluate(() => { const out = document.querySelector("output").innerText; stop(); return out + " | after stop " + document.querySelector("#side").childNodes.length + document.querySelector("#app").childNodes.length; })));
  });
  console.log("server log: " + logged.join());

  console.log("== everything arrives first");
  await visit(async (page, text, show) => {
    for (const name of ["user", "inner", "one", "two", "deep", "bad", "row"]) finish(name);
    await streamed.wait;
    await text("INNER");
    await show("before the script");
    await page.evaluate(() => {
      globalThis.seen = [];
      globalThis.watch = new MutationObserver((l) => seen.push(...l));
      watch.observe(document.querySelector("#app"), { subtree: true, childList: true, characterData: true, attributes: true });
    });
    script.open();
    await page.waitForFunction(() => globalThis.ready);
    console.log("mutations: " + (await page.evaluate(() => seen.push(...watch.takeRecords()) && seen.length)) + ", calls: " + (await page.evaluate(() => calls.join())));
    await page.click("#n");
    console.log("live: " + (await page.evaluate(() => document.querySelector("section").innerText + " | " + document.querySelector("em").innerText)));
  });

  console.log("== the server stops half way");
  await visit(async (page, text, show) => {
    await page.waitForSelector("output");
    script.open();
    await page.waitForFunction(() => globalThis.ready);
    streamed.cut = true;
    finish("one");
    await streamed.wait;
    for (const name of ["user", "one", "two", "deep", "row"]) await text("local " + name);
    await text("failed");
    await show("made here");
    console.log("calls: " + (await page.evaluate(() => calls.sort().join())));
  });
} finally {
  await browser.close();
  server.close();
}
