// Serves out/site the way any static host does and prints what a person and the browser see: node site.mjs, in the project.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { launch } from "../../scripts/browser.mjs";

const types = { html: "text/html; charset=utf-8", js: "text/javascript", css: "text/css", wasm: "application/wasm" };
let asked = [];
const server = createServer(async (req, res) => {
  const path = decodeURIComponent(new URL(req.url, "http://x").pathname), file = path.endsWith("/") ? path + "index.html" : path;
  asked.push(path.replace(/-[a-z0-9]{8}\./, "-HASH."));
  // No inline script may run: a static page needs none.
  const headers = (name) => ({ "content-type": types[name.split(".").pop()] ?? "text/plain", "content-security-policy": "script-src 'self' 'wasm-unsafe-eval'" });
  try {
    let body = await readFile("out/site" + file);
    // As if something had changed the page before the island's code came.
    if (req.url.endsWith("?changed")) body = String(body).replace(/(<section class="amounts">)(<h2>.*?<\/h2>)/, "$1<p>new</p>$2");
    res.writeHead(200, headers(file)).end(body);
  } catch { res.writeHead(404, headers(".html")).end(await readFile("out/site/404.html")); }
}).listen(0);

// The test's own limit is 30 seconds and shows no output, so a wait that never ends is reported here.
let at = "starting the browser";
setTimeout(() => { console.log("stuck: " + at); process.exit(1); }, 20_000).unref();
const browser = await launch();
// Resolves when the page's document satisfies the test, which runs again after every change.
const until = (page, test) => page.evaluate((test) => new Promise((done) => {
  const f = (0, eval)(test), look = () => { if (f()) { watch.disconnect(); done(); } };
  const watch = new MutationObserver(look);
  watch.observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
  look();
}), String(test));
async function visit(path, f, options = {}) {
  asked = [];
  const page = await browser.newPage({ viewport: { width: 800, height: 600 }, ...options });
  page.on("pageerror", (e) => console.log("pageerror: " + e.message));
  const said = new Promise((ok) => {
    page.on("console", (m) => { if (m.type() === "error" && !m.text().includes("404")) { console.log("console: " + m.text().split(": ")[0]); ok(); } });
  });
  // Counts changes that nobody asked for: taking over an island makes none. An island is live once it listens.
  await page.addInitScript(() => {
    globalThis.live = new Promise((ok) => {
      const add = EventTarget.prototype.addEventListener;
      EventTarget.prototype.addEventListener = function (name, ...rest) {
        if (this instanceof Node && (name === "click" || name === "input")) ok();
        return add.call(this, name, ...rest);
      };
    });
    globalThis.changes = 0;
    document.addEventListener("DOMContentLoaded", () => {
      globalThis.watch = new MutationObserver((l) => { changes += l.length; });
      watch.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
    });
  });
  console.log("== " + (at = path));
  await page.goto("http://localhost:" + server.address().port + path);
  await f(page, (s) => page.locator(s).innerText(), said);
  await page.close();
}
const loaded = () => asked.filter((p) => p.startsWith("/islands/")).sort().join(" ");
try {
  await visit("/", async (page, text) => {
    await page.evaluate(() => live);
    console.log("loaded: " + loaded());
    await page.fill("#words", "olive");
    await until(page, () => document.querySelectorAll(".find li").length === 1);
    console.log("found: " + (await text(".find li a")));
    await page.click(".find li a");
    console.log(await text("h1"));
  });
  await visit("/recipes/rye-loaf/", async (page, text) => {
    console.log("before it is seen: " + loaded());
    await page.locator(".amounts").scrollIntoViewIfNeeded();
    await page.evaluate(() => live);
    console.log("then: " + loaded() + ", changes: " + (await page.evaluate(() => changes)));
    await page.click("text=+");
    await until(page, () => document.querySelector("output").textContent === "9");
    console.log((await text(".amounts li:first-child")).replace("\n", " "));
  }, { viewport: { width: 800, height: 200 } });
  await visit("/recipes/focaccia/?changed", async (page, text, said) => {
    await said;
    await page.evaluate(() => live);
    await page.click("text=+");
    await until(page, () => document.querySelector("output").textContent === "7");
    console.log("made again: " + (await page.locator(".amounts").count()) + " " + (await page.locator(".amounts p").count()));
  });
  await visit("/nowhere", async (page, text) => console.log((await text("h1")) + ", scripts: " + (await page.locator("script").count()) + ", loaded: " + loaded()));
  await visit("/lab/", async (page, text) => {
    const state = JSON.parse(await page.locator("#bls-islands").textContent());
    console.log("islands: " + state.islands[1].map((i) => i.name + " " + i.on).join(", "));
    await until(page, () => document.documentElement.dataset.ready === "3");
    console.log("changes: " + (await page.evaluate(() => changes)) + ", loads in the browser: " + (await page.evaluate(() => globalThis.loads ?? 0)));
    console.log(await text("#a"));
    await page.click("#a button");
    await page.click("#a .again");
    await until(page, () => document.querySelector("#a i").textContent.includes("browser"));
    console.log(await text("#a"));
    console.log("the other one: " + (await text("#b")));
    console.log("no javascript: " + (await text("#plain")));
  });
} finally {
  await browser.close();
  server.close();
}
