import { readFile } from "node:fs/promises";

// Beside the project's own files, not beside this one: the build runs a copy of it.
const DIR = "../examples/bugs/";
const KINDS = /(\/\/.*)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|\b(async|await|function|fn|export|const|let|new|throw|if|switch|case|break|match|enum|struct|type|extern|module|return|fail|fails|default)\b/g;

function parts(line) {
  const out = [];
  let at = 0;
  for (const m of line.matchAll(KINDS)) {
    if (m.index > at) out.push({ kind: "plain", text: line.slice(at, m.index) });
    out.push({ kind: m[1] ? "note" : m[2] ? "text" : "word", text: m[0] });
    at = m.index + m[0].length;
  }
  if (at < line.length) out.push({ kind: "plain", text: line.slice(at) });
  return out.map((p, n) => ({ n, ...p }));
}

const code = async (path) => (await readFile(DIR + path, "utf8")).trimEnd().split("\n").map((line, n) => ({ n, parts: parts(line) }));

export async function read_bugs() {
  const all = JSON.parse(await readFile(DIR + "bugs.json", "utf8"));
  return Promise.all(all.map(async (bug) => ({ ...bug, ts_code: await code(bug.slug + "/code.ts"), bls_code: await code(bug.slug + "/main.bls") })));
}
