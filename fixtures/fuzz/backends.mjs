// Random programs give the same results, changes to their arguments, and output as JavaScript, WasmGC, and linear memory:
// node backends.mjs BLS FROM TO, in an empty directory.
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { program, rng, value } from "./programs.mjs";

const [bls, from, to] = [process.argv[2], +process.argv[3], +process.argv[4]];
const marks = { js: "", gc: "@wasm\n", linear: '@wasm(mode = "linear")\n' };
const print = console.log;
let calls = 0, bad = 0;
const fail = (...lines) => { if (bad++ < 5) print(...lines); };

// Every program is a module of one project, so that there is only one build for each kind of module.
async function build(programs, mode) {
  mkdirSync(mode, { recursive: true });
  for (const p of programs) writeFileSync(mode + "/p" + p.seed + ".bls", p.text(marks[mode]));
  const uses = programs.map((p) => "import { " + p.fns[0].name + ' } from "./p' + p.seed + '.bls"\n').join("");
  writeFileSync(mode + "/main.bls", uses + 'export fn main() { print("") }\n');
  const made = spawnSync(bls, ["build", "main.bls"], { cwd: mode, encoding: "utf8" });
  if (made.status !== 0) throw new Error(mode + " does not build: " + (made.stdout + made.stderr).slice(0, 800));
  const load = (file) => import(pathToFileURL(process.cwd() + "/" + mode + "/out/" + file));
  const modules = {};
  for (const p of programs) modules[p.seed] = await load("modules/p" + p.seed + ".js");
  return { modules, $: await load("runtime/index.js") };
}
function call({ modules, $ }, p, f, seed) {
  const args = f.ps.map((p, i) => value(p.t, rng(seed + i), $)), lines = [];
  let result;
  console.log = (...words) => lines.push(words.join(" "));
  try { result = $.stateOut(modules[p.seed][f.name](...args)); } catch (e) {
    result = e instanceof $.Trap ? "trap " + e.code : "threw " + e;
  } finally { console.log = print; }
  return JSON.stringify([result, $.stateOut(args), lines]);
}

const programs = Array.from({ length: to - from }, (_, i) => program(from + i)), built = {};
for (const mode in marks) built[mode] = await build(programs, mode);
for (const p of programs) for (const f of p.fns) for (let k = 0; k < 12; k++) {
  const at = p.seed * 1000 + k * 17 + 1, js = call(built.js, p, f, at);
  calls++;
  for (const mode of ["gc", "linear"]) {
    const got = call(built[mode], p, f, at);
    if (got !== js) fail("seed " + p.seed + " " + f.name + " " + mode + "\n  js   " + js.slice(0, 400) + "\n  here " + got.slice(0, 400));
  }
}
print(calls + " calls, " + bad + " differences");
