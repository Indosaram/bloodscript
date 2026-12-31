// Uses examples/web-app as a person does, in a browser: node web_app.mjs node|bun, beside out/.
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { SourceMap } from "node:module";
import { launch } from "../../scripts/browser.mjs";

const server = spawn(process.argv[2], ["out/main.js"], { env: { ...process.env, PORT: "0" }, stdio: ["ignore", "pipe", "pipe"] });
let errors = "";
server.stderr.on("data", (d) => { errors += d; });
const base = await new Promise((ready, failed) => {
  let text = "";
  server.stdout.on("data", (d) => { text += d; const m = text.match(/http:\S+\//); if (m) ready(m[0]); });
  server.on("exit", (code) => failed(new Error("the server ended with " + code + "\n" + errors)));
});
const browser = await launch();
try {
  for (const path of ["", "app.js", "app.js.map", "app.wasm", "app.gc.wasm", "style.css", "icon.svg", "api/runs", "main.js", "modules/memory_db.js", "../package.json"]) {
    const r = await fetch(base + path);
    await r.arrayBuffer();
    console.log(r.status + " " + r.headers.get("content-type") + " /" + path);
  }
  const post = async (path, body, headers) => { const r = await fetch(base + path, { method: "POST", body, headers }); return r.status + " " + (await r.text()); };
  console.log(await post("api/runs", '{"day":"2026-12-30","km":-1,"minutes":5,"note":""}'));
  console.log(await post("api/runs", "null"));
  console.log(await post("api/runs", "x".repeat(20000)));
  console.log(await post("api/runs/delete", "1", { "sec-fetch-site": "cross-site" }));
  console.log(await post("api/runs/delete", "1 or 1=1"));

  const html = await (await fetch(base)).text();
  const order = ['<h1>', 'class="waiting"', 'class="weeks"', '<b>City Marathon'].map((s) => html.indexOf(s));
  console.log("in order: " + order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1])));

  const page = await browser.newPage();
  const loaded = [];
  page.on("pageerror", (e) => console.log("pageerror: " + e.message));
  page.on("console", (m) => console.log("console: " + m.text()));
  page.on("response", (r) => loaded.push(new URL(r.url()).pathname));
  // An old engine, for which the page has the other WebAssembly file.
  if (process.env.BLS_NO_GC) await page.addInitScript(() => { WebAssembly.validate = () => false; });
  await page.addInitScript(() => {
    const focus = HTMLElement.prototype.focus;
    HTMLElement.prototype.focus = function () { window.trace = new Error().stack; return focus.call(this); };
    // The page is the app's once the form listens. The rows are there before that.
    window.live = new Promise((done) => {
      const add = EventTarget.prototype.addEventListener;
      EventTarget.prototype.addEventListener = function (name, ...rest) { add.call(this, name, ...rest); if (name === "submit") done(); };
    });
    addEventListener("DOMContentLoaded", () => {
      window.first = document.querySelector(".runs tbody tr");
    });
  });
  await page.goto(base);
  const rows = page.locator(".runs tbody tr"), text = (s) => page.locator(s).innerText();
  await page.waitForFunction(() => document.querySelectorAll(".runs tbody tr").length === 11);
  await page.evaluate(() => window.live);
  console.log("wasm: " + loaded.filter((p) => p.endsWith(".wasm")).sort().join(" ") + ", api calls: " + loaded.filter((p) => p.startsWith("/api/")).length);
  console.log("taken over: " + (await page.evaluate(() => window.first === document.querySelector(".runs tbody tr"))));
  console.log((await text(".weeks li:last-child")).replace(/\s+/g, " ") + " | " + (await text(".races li:first-child")).replace(/\s+/g, " "));

  await page.fill("#day", "2026-12-28");
  await page.fill("#km", "far");
  await page.click(".main");
  console.log("refused: " + (await text(".wrong")));
  await page.fill("#km", "10");
  await page.fill("#minutes", "48");
  await page.fill("#note", "<b>fast</b>");
  await page.keyboard.press("Enter");
  await rows.nth(11).waitFor();
  console.log("added: " + (await rows.first().innerText()).replace(/\s+/g, " ") + " | " + (await text(".done")) + " | km " + JSON.stringify(await page.inputValue("#km")) + ", focus " + (await page.evaluate(() => document.activeElement.id)));
  console.log((await text(".weeks li:last-child")).replace(/\s+/g, " ") + " | " + (await text(".races li:first-child")).replace(/\s+/g, " "));

  await rows.first().locator("button").click();
  await page.waitForFunction(() => document.activeElement.id === "keep");
  console.log("dialog: " + (await page.evaluate(() => [document.querySelector("#dialog").contains(document.activeElement), document.querySelector("main").inert].join())));
  const map = new SourceMap(JSON.parse(await readFile("out/app.js.map", "utf8")));
  const from = [...(await page.evaluate(() => window.trace)).matchAll(/app\.js:(\d+):(\d+)/g)].map(([, line, column]) => map.findEntry(line - 1, column - 1)).filter((e) => /\.blsx?$/.test(e.originalSource));
  const [file, line] = [from[0].originalSource.split("/").pop(), from[0].originalLine];
  console.log("focused by " + file + ": " + (await readFile(file, "utf8")).split("\n")[line].trim());
  await page.keyboard.press("Escape");
  console.log("kept: " + (await page.locator(".dialog").count()) + " dialogs, " + (await rows.count()) + " runs, inert " + (await page.evaluate(() => document.querySelector("main").inert)));
  await rows.first().locator("button").click();
  await page.click(".danger");
  await rows.nth(11).waitFor({ state: "detached" });
  console.log("deleted: " + (await rows.count()) + " runs, focus " + (await page.evaluate(() => document.activeElement.id)));

  await page.route("**/api/runs", (r) => (r.request().method() === "POST" ? r.abort() : r.continue()));
  await page.fill("#km", "5");
  await page.fill("#minutes", "25");
  page.removeAllListeners("console");
  await page.click(".main");
  await page.waitForFunction(() => document.querySelector(".wrong").innerText);
  console.log("offline: " + (await text(".wrong")) + " km " + (await page.inputValue("#km")));
} finally {
  await browser.close();
  server.removeAllListeners("exit");
  server.kill();
  await new Promise((r) => server.on("close", r));
}
const other = errors.split("\n").filter((l) => l && !/ExperimentalWarning|--trace-warnings/.test(l));
console.log("server ended, errors: " + other.length + other.map((l) => "\n" + l).join(""));
