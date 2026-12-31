// How long a change takes to show its mistakes in "bls lsp", in a project of 500 modules.
// usage: node bench/lsp.mjs [BS] [LIMIT_MS]. Exits 1 when the 95th percentile of 50 edits is over the limit.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [bls = "out/bls", limit = "100"] = process.argv.slice(2);
const dir = mkdtempSync(join(tmpdir(), "bls-lsp-"));
const module = (i, step) => `import { f${i - 1} } from "./m${i - 1}.bls"
export struct S${i} { value: i32, name: str }
export fn make${i}(n: i32) -> S${i} { S${i} { value: n + ${step}, name: "m${i}" } }
export fn f${i}(n: i32) -> i32 { make${i}(n).value + f${i - 1}(n) }
`;
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "m0.bls"), "export fn f0(n: i32) -> i32 { n }\n");
for (let i = 1; i < 500; i++) writeFileSync(join(dir, `m${i}.bls`), module(i, 1));
writeFileSync(join(dir, "main.bls"), 'import { f499 } from "./m499.bls"\nexport fn main() { print("${f499(1)}") }\n');

const child = spawn(resolve(bls), ["lsp"], { stdio: ["pipe", "pipe", "inherit"] });
let buffer = Buffer.alloc(0), wake;
const inbox = [];
child.stdout.on("data", (d) => {
  buffer = Buffer.concat([buffer, d]);
  for (let end; (end = buffer.indexOf("\r\n\r\n")) >= 0; ) {
    const n = Number(/Content-Length: (\d+)/.exec(buffer.subarray(0, end).toString())[1]);
    if (buffer.length < end + 4 + n) break;
    inbox.push(JSON.parse(buffer.subarray(end + 4, end + 4 + n).toString()));
    buffer = buffer.subarray(end + 4 + n);
  }
  wake?.();
});
const next = async (want) => {
  for (;;) {
    const i = inbox.findIndex(want);
    if (i >= 0) return inbox.splice(i, 1)[0];
    await new Promise((ok) => { wake = ok; });
  }
};
const send = (m) => { const text = JSON.stringify({ jsonrpc: "2.0", ...m }); child.stdin.write(`Content-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`); };
const uri = pathToFileURL(join(dir, "m250.bls")).href;
const shown = (bad) => next((m) => m.method === "textDocument/publishDiagnostics" && m.params.uri === uri && m.params.diagnostics.length > 0 === bad);

send({ id: 1, method: "initialize", params: { rootUri: pathToFileURL(dir).href } });
await next((m) => m.id === 1);
const begin = performance.now();
send({ method: "textDocument/didOpen", params: { textDocument: { uri, languageId: "bloodscript", version: 1, text: module(250, 1) } } });
await shown(false);
const first = performance.now() - begin, times = [];
for (let i = 0; i < 50; i++) {
  // Every other edit is a mistake, so each one changes what is shown.
  const bad = i % 2 === 0, from = performance.now();
  send({ method: "textDocument/didChange", params: { textDocument: { uri, version: i + 2 }, contentChanges: [{ text: module(250, bad ? `"${i}"` : i + 2) }] } });
  await shown(bad);
  times.push(performance.now() - from);
}
child.kill();
rmSync(dir, { recursive: true });
times.sort((a, b) => a - b);
const p95 = times[Math.floor((times.length - 1) * 0.95)];
console.log(JSON.stringify({ first, p50: times[24], p95, max: times.at(-1), limit: Number(limit) }));
process.exit(p95 <= Number(limit) ? 0 : 1);
