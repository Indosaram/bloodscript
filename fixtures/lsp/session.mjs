// Talks to "bls lsp" like an editor and prints the answers: node session.mjs BS DIR
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [bls, dir] = process.argv.slice(2).map((x) => resolve(x));
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir + "/a dir", { recursive: true });
const lib = `/// Adds one.
export fn inc(n: i32) -> i32 { n + 1 }
export struct Todo { title: str, done: bool }
impl Todo { fn flip(self: Todo) -> Todo { Todo { ..self, done: !self.done } } }
export enum Color { Red, Rgb(i32) }
`;
const main = `import { inc, Todo, Color } from "./a dir/lib.bls"
import { Clock } from "std/shared"
fn stamp(name: str) -> str needs { Clock } { "\${name} 한😀 \${Clock.now_ms()}" }
export fn main() needs { Clock } {
    let todo = Todo { title: "a", done: false }
    let total = inc(1)
    for word in ["x"] { print(word) }
    if total > 1 {
        let hidden = 1
        print("\${hidden}")
    }
    let c = Color.Rgb(3)
    print("한😀 \${total} \${stamp(todo.flip().title)}")
    match c { Color.Red => print("red"), Color.Rgb(n) => print("\${n}") }
    let list = [1, 2]
    print("\${list.map(fn(x: i32) { x + total }).len()}")
}
`;
writeFileSync(dir + "/a dir/lib.bls", lib);
writeFileSync(dir + "/main.bls", main);

const child = spawn(bls, ["lsp"], { cwd: dir, stdio: ["pipe", "pipe", "inherit"] });
let buffer = Buffer.alloc(0), wake;
const inbox = [];
child.stdout.on("data", (d) => {
  buffer = Buffer.concat([buffer, d]);
  for (;;) {
    const end = buffer.indexOf("\r\n\r\n");
    if (end < 0) break;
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
const raw = (text) => child.stdin.write("Content-Length: " + Buffer.byteLength(text) + "\r\n\r\n" + text);
const send = (m) => raw(JSON.stringify({ jsonrpc: "2.0", ...m }));
let id = 0;
const ask = (method, params) => { const mine = ++id; send({ id: mine, method, params }); return next((m) => m.id === mine); };
const uri = (path) => pathToFileURL(dir + "/" + path).href;
const clean = (x) => JSON.stringify(x).replaceAll(pathToFileURL(dir).href, "ROOT");
const place = (text, mark, skip = 0) => {
  const at = text.indexOf(mark) + skip, before = text.slice(0, at).split("\n");
  return { line: before.length - 1, character: before.at(-1).length };
};
const look = (method, path, text, mark, skip) => ask("textDocument/" + method, { textDocument: { uri: uri(path) }, position: place(text, mark, skip) });
const change = (path, text) => send({ method: "textDocument/didChange", params: { textDocument: { uri: uri(path), version: 2 }, contentChanges: [{ text }] } });
const diags = async (path) => clean((await next((m) => m.method === "textDocument/publishDiagnostics" && m.params.uri === uri(path))).params.diagnostics);

console.log("too early: " + clean(await look("hover", "main.bls", main, "inc(1)")));
const ready = await ask("initialize", { processId: null, rootUri: pathToFileURL(dir).href, capabilities: {} });
console.log("capabilities: " + Object.keys(ready.result.capabilities).join());
send({ method: "initialized", params: {} });
send({ method: "textDocument/didOpen", params: { textDocument: { uri: uri("main.bls"), languageId: "bloodscript", version: 1, text: main } } });
console.log("open: " + (await diags("main.bls")));

for (const [mark, skip] of [["inc(1)"], ["Todo {"], ["stamp(todo"], ["todo.flip"], ["flip()"], [".title)}", 1], ["now_ms()"], ["Clock }"], ["Rgb(3)"], ["total}"], ["x + total"], ["map(fn"], ["let total", 5], ["\"red\"", 2], ["print(word)"]]) {
  const hover = await look("hover", "main.bls", main, mark, skip), to = await look("definition", "main.bls", main, mark, skip);
  const at = to.result && to.result.uri.split("/").at(-1) + ":" + (to.result.range.start.line + 1) + ":" + (to.result.range.start.character + 1) + "-" + (to.result.range.end.character + 1);
  console.log(mark + "\n  " + (hover.result ? JSON.stringify(hover.result.contents.value.replace("```bloodscript\n", "").replace("\n```", "")) : "nothing") + "\n  " + at);
}

const labels = async (text, mark, skip) => {
  change("main.bls", text);
  return (await look("completion", "main.bls", text, mark, skip)).result.map((x) => x.label);
};
const typed = (line) => main.replace("    let list", "    " + line + "\n    let list");
console.log("todo.: " + (await labels(typed("todo."), "todo.\n", 5)).join());
console.log("todo.fl: " + (await labels(typed("print(todo.fl)"), "todo.fl)", 7)).join());
console.log("Color.: " + (await labels(typed("Color."), "Color.\n", 6)).join());
console.log("Clock.: " + (await labels(typed("Clock."), "Clock.\n", 6)).join());
console.log("list: " + (await labels(main.replace("list.map", "list."), "list.(", 5)).slice(0, 5).join());
const names = await labels(typed("to"), "    to\n", 6);
console.log("names: " + names.slice(0, 8).join() + "; hidden " + ["word", "hidden", "n", "list"].filter((x) => names.includes(x)).join());
console.log("in a string: " + (await labels(main, "\"red\"", 2)).length);

change("main.bls", main);
await look("hover", "main.bls", main, "inc(1)");
inbox.length = 0;
change("main.bls", main.replace("inc(1)", "inc(\"한\", 2)").replace("c = Color.Rgb(3)", "c = Color.Rgb(\"x\")"));
console.log("mistakes: " + (await diags("main.bls")));
change("main.bls", "export fn main( {{{ \"");
console.log("broken: " + (JSON.parse(await diags("main.bls")).length > 0));
console.log("hover in broken text: " + clean((await look("hover", "main.bls", "export fn main", "main")).result));
change("main.bls", main);
console.log("fixed: " + (await diags("main.bls")));

send({ method: "textDocument/didOpen", params: { textDocument: { uri: uri("a dir/lib.bls"), languageId: "bloodscript", version: 1, text: lib } } });
await diags("a dir/lib.bls");
change("a dir/lib.bls", lib.replace("n: i32) -> i32 { n + 1 }", "n: str) -> i32 { n.len() }"));
console.log("unsaved change in another file: " + (await diags("main.bls")));
send({ method: "textDocument/didClose", params: { textDocument: { uri: uri("a dir/lib.bls") } } });
console.log("closed without saving: " + (await diags("main.bls")));

raw("{\"jsonrpc\": oops");
console.log("not JSON: " + clean(await next((m) => m.id === null)));
child.stdin.write("Nonsense: 1\r\n\r\n");
console.log("unknown method: " + clean(await ask("textDocument/nothing", {})));
console.log("bad parameters: " + clean(await ask("textDocument/hover", { position: 5 })));
console.log("past the end: " + clean(await ask("textDocument/hover", { textDocument: { uri: uri("main.bls") }, position: { line: 999, character: 999 } })));
send({ method: "textDocument/didChange", params: { nonsense: true } });
console.log("still answers: " + ((await look("hover", "main.bls", main, "inc(1)")).result !== null));
console.log("shutdown: " + clean(await ask("shutdown")));
console.log("after shutdown: " + clean(await look("hover", "main.bls", main, "inc(1)")));
send({ method: "exit" });
console.log("exit " + (await new Promise((ok) => child.on("close", ok))) + ", files on disk: " + existsSync(dir + "/.bls"));
