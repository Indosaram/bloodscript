import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ServerPage } from "./server/prop_memo.js";
import * as H from "../../runtime/html.js";

const ctx = { std$Clock: { now_ms: () => 0 } };

// 1. renderToString: ReadMany computes once, Unused does not trap, Branch depth 22 computes 22 times.
globalThis.__ticks = {};
globalThis.slow = async () => "OK";
const html = H.renderToString(ServerPage, ctx, { depth: 22 });
assert.equal(globalThis.__ticks.many, 1, `expected many=1, got ${globalThis.__ticks.many}`);
assert.equal(globalThis.__ticks.tree, 22, `expected tree=22, got ${globalThis.__ticks.tree}`);
assert.ok(html.replace(/<!--.*?-->/g, "").includes('<b id="many">6:6:6</b>'));
assert.ok(html.includes('<i id="unused">ok</i>'));

// 2. renderToStream: STOP inside child's <Suspense> is never cached; retry computes again and renders OK.
globalThis.__ticks = {};
let release;
globalThis.slow = () => new Promise((r) => { release = r; });
const stream = H.renderToStream(ServerPage, ctx, { depth: 5 });
const reader = stream.getReader();
const dec = new TextDecoder();
const first = await reader.read();
const shell = dec.decode(first.value);
assert.ok(shell.includes('<em id="swait">wait</em>'), "shell should show fallback");
assert.equal(globalThis.__ticks.susp ?? 0, 0, "STOP must interrupt before tick_str runs");
release("OK");
let rest = "";
while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  rest += dec.decode(value, { stream: true });
}
assert.ok(rest.includes('<q id="sval">OK</q>'), `stream should reveal OK, got: ${rest}`);
assert.equal(globalThis.__ticks.susp, 1, "retry after STOP should compute once");

// 3. Cheap prop border: CheapChild(item={i}, label={i.label}) must not emit $.derived.
const browserCode = readFileSync(new URL("./browser/prop_memo.js", import.meta.url), "utf8");
const cheapCall = browserCode.match(/CheapChild\(__bls_ctx, \{[^\n]+\}\)/)?.[0] ?? "";
assert.ok(cheapCall.includes("get item()") && cheapCall.includes("get label()"), `unexpected CheapChild call: ${cheapCall}`);
assert.ok(!cheapCall.includes("$t"), `cheap props must not use $.derived: ${cheapCall}`);

console.log("server ok");
