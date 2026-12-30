// Renders the page on the server: node render.mjs. Prints the document.
import { Page } from "./server/page_two.js";
import * as $ from "../../runtime/index.js";
import { serverServices } from "../../runtime/server.js";

const bad = "</script><!--<script>alert(1)</script>\r\n\" & ' é😀 \u2028 <b>";
const tags = (...xs) => { const s = $.Set_new(); for (const x of xs) $.Set_add($.keyPrim, s, x); return s; };
const by = $.Map_new();
$.Map_set($.keyPrim, by, "x", -0);
const props = { posts: [{ id: 1, title: bad, tags: tags("new", "a") }, { id: 2, title: "", tags: tags() }], big: 9007199254740993n, by, note: "\n" + bad };
// The server's clock is an hour behind the browser's.
const real = serverServices();
const ctx = { ...real, std$Clock: { ...real.std$Clock, now_ms: () => Date.now() - 3600000 + Math.random() } };
const html = $.renderToString(Page, ctx, props, { nonce: "n0", script: import.meta.url.slice(import.meta.url.lastIndexOf("/out/")).replace("render.mjs", "main.js") });
console.log('<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="script-src \'nonce-n0\' \'self\'"><title>t</title></head><body>' + html + "</body></html>");
