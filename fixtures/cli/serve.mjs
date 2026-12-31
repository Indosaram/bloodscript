// Starts `bls serve` in the current project, reads its page, and checks that nothing is left once `bls` is gone: node serve.mjs BLS
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { connect } from "node:net";
import { resolve } from "node:path";

const child = spawn(resolve(process.argv[2]), ["serve", "--port", "0"], { stdio: ["ignore", "pipe", "inherit"] });
const url = await new Promise((ok, fail) => {
  let text = "";
  child.stdout.on("data", (d) => { const m = (text += d).match(/http:\/\/\S+/); if (m) ok(new URL(m[0])); });
  child.once("exit", (code) => fail(new Error("bls serve ended with " + code + "\n" + text)));
});
const page = await fetch(url);
assert.equal(page.status, 200);
assert.match(await page.text(), /<div id="app">/);
// The server's end closes this connection.
const open = connect(Number(url.port), url.hostname);
await new Promise((ok) => open.once("connect", ok));
const gone = new Promise((ok, fail) => {
  open.once("close", ok);
  open.on("error", () => {});
  setTimeout(() => fail(new Error("the server outlived bls")), 10_000).unref();
});
child.removeAllListeners("exit");
child.kill();
await gone;
console.log("served, and stopped with bls");
