// Runs a page in headless Chromium: node scripts/dom.mjs PAGE.js [DOCUMENT.html]. The page's default export returns lines to print.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { extname, join, normalize } from "node:path";
const { chromium } = createRequire(process.env.BS_PLAYWRIGHT ?? process.cwd() + "/")("playwright-core");

const types = { ".js": "text/javascript", ".mjs": "text/javascript", ".html": "text/html; charset=utf-8", ".wasm": "application/wasm" };
const server = createServer(async (req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname));
  try {
    const body = path === "/" ? "<!doctype html><title>t</title><body></body>" : await readFile(join(process.cwd(), path));
    res.writeHead(200, { "content-type": types[path === "/" ? ".html" : extname(path)] ?? "application/octet-stream" }).end(body);
  } catch { res.writeHead(404).end(); }
}).listen(0);
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  page.on("pageerror", (e) => console.log("pageerror: " + (e.message ?? e)));
  page.on("console", (m) => { if (m.type() === "error") console.log("console: " + m.text()); });
  await page.goto("http://localhost:" + server.address().port + "/" + (process.argv[3] ?? ""));
  const lines = await page.evaluate(async (file) => (await import(file)).default(), "/" + process.argv[2]);
  console.log(lines.join("\n"));
} finally {
  await browser.close();
  server.close();
}
