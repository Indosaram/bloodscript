// Verifies single-text-node coalescing across client render, SSR, hydration, islands, streaming, and trap order.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import { Island, Page, StreamPage, TrapView } from "./server/text_one.js";
import * as $ from "../../runtime/index.js";
import { serverServices } from "../../runtime/server.js";
import { launch } from "../../scripts/browser.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const dir = fileURLToPath(new URL("./", import.meta.url)).slice(root.length - 1);
const gate = () => { const g = {}; g.wait = new Promise((ok, no) => { g.open = ok; g.fail = no; }); return g; };
let loadGate, cutStream = false;
globalThis.slow = () => (loadGate ??= gate()).wait;

const props = { item: { id: 7, label: "run", count: 5 }, note: "\nline2", opt: $.None, mode: 0 };
const ssrCtx = serverServices();

// 1. Server trap order: 1 / x traps divide_by_zero before xs[y] traps index.
let ssrTrap1 = "", ssrTrap2 = "";
try { $.renderToString(TrapView, ssrCtx, { x: 0, y: 99 }); } catch (e) { ssrTrap1 = e.code; }
try { $.renderToString(TrapView, ssrCtx, { x: 1, y: 99 }); } catch (e) { ssrTrap2 = e.code; }
assert.equal(ssrTrap1, "divide_by_zero");
assert.equal(ssrTrap2, "index");

const pageHtml = $.renderToString(Page, ssrCtx, props, { id: "app" });
const island1Html = $.renderToString(Island, ssrCtx, { label: "A", start: 1 }, { id: "island-1" });
const island2Html = $.renderToString(Island, ssrCtx, { label: "B", start: 10 }, { id: "island-2" });

// Server HTML must have NO comment markers inside coalesced elements.
assert.ok(pageHtml.includes('<td id="km">5 km</td>'), "km coalesced on server");
assert.ok(pageHtml.includes('<td id="id">#7 item</td>'), "id coalesced on server");
assert.ok(pageHtml.includes('<td id="both">run (5 pts)</td>'), "both coalesced on server");
assert.ok(pageHtml.includes('<p id="opt">none items</p>'), "opt coalesced on server");
assert.ok(pageHtml.includes('<p id="ifp">no!</p>'), "if/else coalesced on server");
assert.ok(pageHtml.includes('<p id="mat">zero mode</p>'), "match coalesced on server");
assert.ok(pageHtml.includes('<p id="nums">1 / 2</p>'), "numeric pair coalesced on server");
assert.ok(pageHtml.includes('<p id="empty"></p>'), "empty text on server");
assert.ok(pageHtml.includes('<option id="optel" value="a">run (5)</option>'), "option coalesced on server");
assert.ok(pageHtml.includes('<title>Site - E1</title>'), "title coalesced on server");
assert.ok(pageHtml.includes('<style>.x { color: red; }</style>'), "style raw on server");
assert.ok(pageHtml.includes('<pre id="pre">\n\nline2!</pre>'), "pre leading newline on server");
assert.ok(pageHtml.includes('<textarea id="ta">\n\nline2!</textarea>'), "textarea leading newline on server");
// Non-coalesced elements MUST keep comment markers on server.
assert.ok(pageHtml.includes('<p id="indep_str"><!--[-->hello<!--]--> <!--[-->0<!--]--></p>'), "independent str stays split");
assert.ok(pageHtml.includes('<p id="exp"><!--[-->E1<!--]--> <!--[-->0<!--]--></p>'), "expensive call stays split");
assert.ok(pageHtml.includes('<p id="vn">prefix <!--[--><em>yes</em><!--]--></p>'), "ViewNode stays split");
assert.ok(pageHtml.includes('<p id="optvn">prefix <!--[--><b>v</b><!--]--></p>'), "Option<ViewNode> stays split");

const types = { ".js": "text/javascript", ".mjs": "text/javascript", ".html": "text/html" };
const server = createServer(async (req, res) => {
  const path = new URL(req.url, "http://x").pathname;
  try {
    if (path === "/page") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end("<!doctype html>" + pageHtml);
      return;
    }
    if (path === "/islands") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end("<!doctype html>" + island1Html + island2Html);
      return;
    }
    if (path === "/stream" || path === "/stream-drop") {
      cutStream = path === "/stream-drop";
      loadGate = gate();
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).write("<!doctype html>");
      const reader = $.renderToStream(StreamPage, ssrCtx, {}, { script: dir + "stream_client.mjs" }).getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(value);
        if (cutStream) {
          await reader.cancel();
          break;
        }
      }
      res.end();
      return;
    }
    if (path === dir + "stream_client.mjs") {
      res.writeHead(200, { "content-type": "text/javascript" }).end(
        `import { StreamPage } from "./browser/text_one.js";\n` +
        `import * as $ from "/runtime/index.js";\n` +
        `globalThis.slow = async (name) => "CLIENT_" + name;\n` +
        `globalThis.__streamErrors = [];\n` +
        `console.error = (...a) => globalThis.__streamErrors.push(a.join(" "));\n` +
        `globalThis.__stopStream = $.hydrate(StreamPage, $.browserServices());\n` +
        `document.documentElement.dataset.hydrated = "1";\n`
      );
      return;
    }
    const body = await readFile(root + path.slice(1));
    res.writeHead(200, { "content-type": types[extname(path)] ?? "text/plain" }).end(body);
  } catch (e) {
    res.writeHead(404).end(String(e));
  }
});
await new Promise((ok) => server.listen(0, ok));
const base = "http://localhost:" + server.address().port;
const browser = await launch();

try {
  const page = await browser.newPage();
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));

  // 2. Full page SSR + hydration + client-only render + trap order + expensive call isolation.
  await page.goto(base + "/page");
  const r1 = await page.evaluate(async (dir) => {
    const { Page, TrapView } = await import(dir + "browser/text_one.js");
    const $ = await import("/runtime/index.js");
    const app = document.getElementById("app");
    const q = (s) => app.querySelector(s);
    const seen = [], errs = [];
    console.error = (...a) => errs.push(a.join(" "));
    const watch = new MutationObserver((l) => seen.push(...l));
    watch.observe(app, { subtree: true, childList: true, characterData: true, attributes: true });
    globalThis.__expCalls = 0;
    const stop = $.hydrate(Page, $.browserServices());
    seen.push(...watch.takeRecords());
    const hydrateMuts = seen.length;
    const expAfterHydrate = globalThis.__expCalls;

    // Verify single text node for coalesced elements, >1 for non-coalesced.
    const counts = {
      km: q("#km").childNodes.length,
      id: q("#id").childNodes.length,
      both: q("#both").childNodes.length,
      opt: q("#opt").childNodes.length,
      ifp: q("#ifp").childNodes.length,
      mat: q("#mat").childNodes.length,
      nums: q("#nums").childNodes.length,
      emptyBefore: q("#empty").childNodes.length,
      optel: q("#optel").childNodes.length,
      title: q("title").childNodes.length,
      pre: q("#pre").childNodes.length,
      ta: q("#ta").childNodes.length,
      indep_str: q("#indep_str").childNodes.length,
      exp: q("#exp").childNodes.length,
      long_static: q("#long_static").childNodes.length,
    };
    const preBefore = q("#pre").textContent;
    const taBefore = q("#ta").value;

    // Bumping counter MUST NOT re-run expensive(a) inside #exp!
    q("#bump_c").click();
    const expAfterBump = globalThis.__expCalls;
    const expTextAfterBump = q("#exp").textContent;

    // Updating all signals works cleanly.
    q("#inc").click();
    const afterInc = {
      km: q("#km").textContent,
      id: q("#id").textContent,
      both: q("#both").textContent,
      opt: q("#opt").textContent,
      ifp: q("#ifp").textContent,
      mat: q("#mat").textContent,
      nums: q("#nums").textContent,
      empty: q("#empty").textContent,
      emptyNodes: q("#empty").childNodes.length,
      optel: q("#optel").textContent,
      title: q("title").textContent,
      vn: q("#vn").innerHTML.replace(/<!--.*?-->/g, ""),
      optvn: q("#optvn").innerHTML.replace(/<!--.*?-->/g, ""),
      indep_str: q("#indep_str").textContent,
    };
    q("#clear_empty").click();
    const emptyCleared = q("#empty").textContent;
    stop();

    // Client-only render: check leading newline in pre/textarea + trap order.
    const box = document.createElement("div");
    document.body.append(box);
    const stop2 = $.renderTo(box, Page, $.browserServices(), { item: { id: 7, label: "run", count: 5 }, note: "\nline2", opt: $.None, mode: 0 });
    const clientPre = box.querySelector("#pre").textContent;
    const clientTa = box.querySelector("#ta").value;
    const clientKmNodes = box.querySelector("#km").childNodes.length;
    stop2();

    let trap1 = "", trap2 = "";
    try { $.renderTo(box, TrapView, $.browserServices(), { x: 0, y: 99 }); } catch (e) { trap1 = e.code; }
    try { $.renderTo(box, TrapView, $.browserServices(), { x: 1, y: 99 }); } catch (e) { trap2 = e.code; }
    box.remove();

    return { hydrateMuts, errs, expAfterHydrate, expAfterBump, expTextAfterBump, counts, preBefore, taBefore, afterInc, emptyCleared, clientPre, clientTa, clientKmNodes, trap1, trap2 };
  }, dir);

  assert.equal(r1.hydrateMuts, 0, "0 mutations on full-page hydration");
  assert.deepEqual(r1.errs, [], "0 console errors on hydration");
  assert.equal(r1.counts.km, 1);
  assert.equal(r1.counts.id, 1);
  assert.equal(r1.counts.both, 1);
  assert.equal(r1.counts.opt, 1);
  assert.equal(r1.counts.ifp, 1);
  assert.equal(r1.counts.mat, 1);
  assert.equal(r1.counts.nums, 1);
  assert.equal(r1.counts.emptyBefore, 0, "empty text stays detached during hydration");
  assert.equal(r1.counts.optel, 1);
  assert.equal(r1.counts.title, 1);
  assert.equal(r1.counts.pre, 1);
  assert.equal(r1.counts.ta, 1);
  assert.ok(r1.counts.indep_str > 1, "independent str + signal stays split");
  assert.ok(r1.counts.exp > 1, "expensive call + signal stays split");
  assert.ok(r1.counts.long_static > 1, "long static (>256 B) stays split");
  assert.equal(r1.expAfterBump, r1.expAfterHydrate, "expensive(a) MUST NOT re-run when neighbour counter changes");
  assert.equal(r1.expTextAfterBump, "E1 1");
  assert.equal(r1.preBefore, "\nline2!");
  assert.equal(r1.taBefore, "\nline2!");
  assert.equal(r1.clientPre, "\nline2!");
  assert.equal(r1.clientTa, "\nline2!");
  assert.equal(r1.clientKmNodes, 1);
  assert.equal(r1.afterInc.km, "6 km");
  assert.equal(r1.afterInc.id, "#7 item");
  assert.equal(r1.afterInc.both, "next (6 pts)");
  assert.equal(r1.afterInc.opt, "3 items");
  assert.equal(r1.afterInc.ifp, "yes!");
  assert.equal(r1.afterInc.mat, "one mode");
  assert.equal(r1.afterInc.nums, "1 / 3");
  assert.equal(r1.afterInc.empty, "hi");
  assert.equal(r1.afterInc.emptyNodes, 1);
  assert.equal(r1.afterInc.optel, "next (6)");
  assert.equal(r1.afterInc.title, "New - E1");
  assert.equal(r1.afterInc.vn, "prefix <u>no</u>");
  assert.equal(r1.afterInc.optvn, "prefix ");
  assert.equal(r1.afterInc.indep_str, "hello 2");
  assert.equal(r1.emptyCleared, "");
  assert.equal(r1.trap1, "divide_by_zero");
  assert.equal(r1.trap2, "index");

  // 3. Islands hydration (two independent islands on one page).
  await page.goto(base + "/islands");
  const r2 = await page.evaluate(async (dir) => {
    const { Island } = await import(dir + "browser/text_one.js");
    const $ = await import("/runtime/index.js");
    const seen = [], errs = [];
    console.error = (...a) => errs.push(a.join(" "));
    const watch = new MutationObserver((l) => seen.push(...l));
    watch.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
    const s1 = $.hydrate(Island, $.browserServices(), { id: "island-1" });
    const s2 = $.hydrate(Island, $.browserServices(), { id: "island-2" });
    seen.push(...watch.takeRecords());
    const muts = seen.length;
    const i1 = document.getElementById("island-1");
    const i2 = document.getElementById("island-2");
    const oneNode1 = i1.querySelector(".ione").childNodes.length;
    const oneNode2 = i2.querySelector(".ione").childNodes.length;
    i1.querySelector(".ibtn").click();
    const out = {
      muts, errs, oneNode1, oneNode2,
      t1: i1.querySelector(".ival").textContent + "|" + i1.querySelector(".ione").textContent,
      t2: i2.querySelector(".ival").textContent + "|" + i2.querySelector(".ione").textContent,
    };
    s1(); s2();
    return out;
  }, dir);
  assert.equal(r2.muts, 0, "0 mutations on islands hydration");
  assert.deepEqual(r2.errs, []);
  assert.equal(r2.oneNode1, 1);
  assert.equal(r2.oneNode2, 1);
  assert.equal(r2.t1, "A: 2|2 km");
  assert.equal(r2.t2, "B: 10|10 km");

  // 4. Streamed hydration: fallback arrives, browser hydrates, then streamed chunk reveals coalesced text.
  const nav = page.goto(base + "/stream", { waitUntil: "commit" });
  await page.waitForFunction(() => document.documentElement.dataset.hydrated === "1");
  const fbNodes = await page.evaluate(() => document.getElementById("fb").childNodes.length);
  assert.equal(fbNodes, 1, "stream fallback coalesced");
  loadGate.open("SERVER_OK");
  await nav;
  await page.waitForFunction(() => document.getElementById("sp")?.textContent === "streamed SERVER_OK km");
  const r3 = await page.evaluate(() => {
    const spNodes = document.getElementById("sp").childNodes.length;
    const snNodes = document.getElementById("sn_out").childNodes.length;
    document.getElementById("sn").click();
    const snAfter = document.getElementById("sn_out").textContent;
    globalThis.__stopStream();
    return { spNodes, snNodes, snAfter, errs: globalThis.__streamErrors };
  });
  assert.equal(r3.spNodes, 1, "streamed content coalesced");
  assert.equal(r3.snNodes, 1, "streamed counter coalesced");
  assert.equal(r3.snAfter, "1 clicks");
  assert.deepEqual(r3.errs, []);

  // 5. Dropped stream connection: server cuts off before boundary arrives; client loads fallback seamlessly.
  await page.goto(base + "/stream-drop");
  await page.waitForFunction(() => document.getElementById("sp")?.textContent === "streamed CLIENT_ready km");
  const r4 = await page.evaluate(() => {
    const spNodes = document.getElementById("sp").childNodes.length;
    globalThis.__stopStream();
    return { spNodes, errs: globalThis.__streamErrors };
  });
  assert.equal(r4.spNodes, 1, "dropped-stream client fallback coalesced");
  assert.deepEqual(r4.errs, []);

  assert.deepEqual(pageErrors, []);
  console.log("ok: text_one");
} finally {
  await browser.close();
  server.close();
}
