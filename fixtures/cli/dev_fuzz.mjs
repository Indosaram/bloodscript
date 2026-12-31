// Seeded differential fuzzer for `bls dev-compile`.
// Compares a lasting incremental `bls dev-compile` process against a fresh
// `bls dev-compile` process in an empty folder after every edit.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

// --- Seeded PRNG (mulberry32) ---
function makeRng(seed) {
  let s = seed >>> 0;
  return {
    next() {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    int(lo, hi) {
      return lo + Math.floor(this.next() * (hi - lo + 1));
    },
    pick(arr) {
      return arr[Math.floor(this.next() * arr.length)];
    },
    chance(p) {
      return this.next() < p;
    },
  };
}

// --- Process wrapper for `bls dev-compile` ---
function startCompiler(bls, entry, cwd) {
  const args = entry === "app.blsx" ? ["dev-compile"] : ["dev-compile", entry];
  const child = spawn(bls, args, { cwd, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });
  const rl = readline.createInterface({ input: child.stdout });
  const waiters = [];
  const lines = [];
  let closed = false;
  let exitCode = null;
  let exitResolve;
  const exitPromise = new Promise((res) => {
    exitResolve = res;
  });

  rl.on("line", (line) => {
    if (waiters.length > 0) {
      waiters.shift()(line);
    } else {
      lines.push(line);
    }
  });
  child.on("close", (code) => {
    closed = true;
    exitCode = code;
    exitResolve(code);
    while (waiters.length > 0) {
      waiters.shift()(null);
    }
  });

  let nextId = 0;
  return {
    async req(changed) {
      if (closed) {
        throw new Error(`compiler exited early (code=${exitCode}): ${stderr}`);
      }
      const id = ++nextId;
      child.stdin.write(JSON.stringify({ id, changed }) + "\n");
      const line =
        lines.length > 0
          ? lines.shift()
          : await new Promise((res) => waiters.push(res));
      if (line === null) {
        throw new Error(`compiler closed before reply to id=${id} (code=${exitCode}): ${stderr}`);
      }
      const resp = JSON.parse(line);
      if (resp.id !== id) {
        throw new Error(`mismatched id: expected ${id}, got ${resp.id}`);
      }
      return resp;
    },
    async close() {
      if (!closed) {
        child.stdin.end();
      }
      const code = await exitPromise;
      rl.close();
      return code;
    },
    kill() {
      if (!closed) {
        try {
          child.kill("SIGKILL");
        } catch {}
      }
    },
  };
}

// --- Filesystem snapshot helpers ---
function snapshotDir(root) {
  const out = new Map();
  if (!fs.existsSync(root)) return out;
  function walk(dir, relPrefix) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        walk(full, rel);
      } else if (ent.isFile()) {
        out.set(rel, fs.readFileSync(full));
      }
    }
  }
  walk(root, "");
  return out;
}

function writeProjectFiles(dir, files) {
  for (const [rel, content] of files.entries()) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
}

function syncFileChange(dir, rel, contentOrNull) {
  const full = path.join(dir, rel);
  if (contentOrNull === null) {
    if (fs.existsSync(full)) fs.unlinkSync(full);
  } else {
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, contentOrNull, "utf8");
  }
}

function compareSnapshots(a, b) {
  const diffs = [];
  for (const [k, bufA] of a.entries()) {
    if (!b.has(k)) {
      diffs.push(`extra file in incremental: ${k}`);
    } else {
      const bufB = b.get(k);
      if (!bufA.equals(bufB)) {
        const strA = bufA.toString("utf8");
        const strB = bufB.toString("utf8");
        let pos = 0;
        while (pos < strA.length && pos < strB.length && strA[pos] === strB[pos]) pos++;
        const ctxA = JSON.stringify(strA.slice(Math.max(0, pos - 30), pos + 60));
        const ctxB = JSON.stringify(strB.slice(Math.max(0, pos - 30), pos + 60));
        diffs.push(`content differs for ${k} (inc=${bufA.length}B vs fresh=${bufB.length}B at byte ${pos}): inc=${ctxA} vs fresh=${ctxB}`);
      }
    }
  }
  for (const k of b.keys()) {
    if (!a.has(k)) {
      diffs.push(`missing file in incremental: ${k}`);
    }
  }
  return diffs;
}

function normalizeErrors(errs) {
  return (errs || []).map((e) => ({
    file: e.file,
    line: e.line,
    column: e.column,
    code: e.code,
    message: e.message,
    frame: e.frame,
  }));
}

function errorsEqual(a, b) {
  const na = normalizeErrors(a);
  const nb = normalizeErrors(b);
  if (na.length !== nb.length) return false;
  for (let i = 0; i < na.length; i++) {
    if (
      na[i].file !== nb[i].file ||
      na[i].line !== nb[i].line ||
      na[i].column !== nb[i].column ||
      na[i].code !== nb[i].code ||
      na[i].message !== nb[i].message ||
      na[i].frame !== nb[i].frame
    ) {
      return false;
    }
  }
  return true;
}

function arraysEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

// --- Random project model ---
// Generates a valid BloodScript project of 5..30 modules with:
// - types module (struct + enum + error enum + trait)
// - impl module (trait impl + Show impl + inherent impl)
// - pass-through module (imports types, exports constructors/helpers)
// - consumer module (imports pass-through ONLY, holds transitive types in signals/calls)
// - effect module (functions toggling async / needs { Clock } / fails Err)
// - wasm module (@wasm functions) + wasm caller module (with optional loop)
// - extern JS files (ext_a.js importing ./ext_b.js) + extern wrapper module
// - extra random DAG modules (functions + views) up to N modules (5..30)
// - entry module (app.blsx for browser, or pages/index.blsx for server)
function createProjectModel(rng, entryMode) {
  if (entryMode === "site" || (entryMode === "all" && rng.chance(0.7))) {
    return createSiteProjectModel(rng);
  }
  const isServer = entryMode === "server" || ((entryMode === "mixed" || entryMode === "all") && rng.chance(0.25));
  const entry = isServer ? "pages/index.blsx" : "app.blsx";
  const numModules = rng.int(5, 30);

  const m = {
    isSite: false,
    isServer,
    entry,
    // Mutable structural parameters for generating consistent code & targeted mutations
    structExtraField: false,
    structFieldOrder: 0, // 0: id,name; 1: name,id
    enumOrder: 0, // 0: A,B; 1: B,A; 2: A,B,C
    enumPayload: false,
    traitExtraConst: 1,
    implShowEnabled: true,
    implShowVer: 1,
    effectAsync: false,
    effectNeedsClock: false,
    effectFails: false,
    effectMismatch: false,
    wasmEnabled: true,
    wasmBodyDelta: 0,
    wasmLoopCaller: false,
    wasmErrorMode: 0, // 0: none, 1: E_WASM_ASYNC, 2: E_WASM_LOOP
    externImported: true,
    externAVer: 1,
    externBVer: 1,
    externMissing: false,
    renamedHelper: null, // null or string path like "src/helper_r1.bls"
    renameHalfBroken: false, // file renamed on disk before importer updated
    renameSeq: 0,
    extShadowBls: false, // tests extensionless import resolution switching .blsx <-> .bls
    extraModPresent: false,
    extraModImported: false,
    extraModSeq: 0,
    cycleActive: false,
    codegenErrMode: 0, // 0: none, 1: E_URL, 2: E_HTML_NESTING, 3: E_ISLAND_PROP
    onlyViewsLeaf: true,
    leafStaticBody: false, // body-only toggle between static and dynamic in server mode
    bodyVer: new Map(), // path -> int
    sigExtraParam: false,
    // Track extra DAG modules (indices 0..extraCount-1)
    dagCount: Math.max(0, numModules - 8),
    dagEdges: [], // for each dag i, list of earlier dag indices it imports
    // Active raw overrides (for syntax errors, broken multi-file edits, out-of-order fixes)
    brokenFiles: new Map(), // rel -> broken content
    // Current materialized files
    files: new Map(),
  };

  // Build random acyclic edges among extra DAG modules
  for (let i = 0; i < m.dagCount; i++) {
    const deps = [];
    for (let j = 0; j < i; j++) {
      if (rng.chance(0.35) && deps.length < 3) deps.push(j);
    }
    m.dagEdges.push(deps);
  }

  materializeProject(m);
  return m;
}

function getVer(m, key) {
  return m.bodyVer.get(key) || 1;
}

function bumpVer(m, key) {
  m.bodyVer.set(key, getVer(m, key) + 1);
}

function relImport(fromFile, toFile) {
  const fromDir = path.posix.dirname(fromFile);
  let rel = path.posix.relative(fromDir, toFile);
  if (!rel.startsWith(".")) rel = "./" + rel;
  return rel;
}

function materializeProject(m) {
  const files = new Map();
  const helperPath = m.renamedHelper || "src/helper.bls";

  // 1. src/types.bls
  const sFields =
    m.structFieldOrder === 0
      ? `id: i32, name: str${m.structExtraField ? ", tag: i32" : ""}`
      : `name: str, id: i32${m.structExtraField ? ", tag: i32" : ""}`;
  let eVariants;
  if (m.enumOrder === 0) {
    eVariants = m.enumPayload ? "A(i32), B" : "A, B";
  } else if (m.enumOrder === 1) {
    eVariants = m.enumPayload ? "B, A(i32)" : "B, A";
  } else {
    eVariants = m.enumPayload ? "A(i32), B, C" : "A, B, C";
  }
  const typeLines = [
    `export struct Item { ${sFields} }`,
    `export enum Mode { ${eVariants} }`,
    `export enum AppErr { Bad(i32) }`,
    ...(m.implShowEnabled
      ? [`impl Show for Item { fn show(self: Item) -> str { "item:${m.implShowVer}:\${self.name}:\${self.id}" } }`]
      : []),
    `impl Item { fn label(self: Item) -> str { "\${self.name}#\${self.id}_v${getVer(m, "src/types.bls")}" } }`,
    ``,
  ];
  files.set("src/types.bls", typeLines.join("\n"));

  // 2. src/impls.bls (defines Score trait + impl Score for Item)
  const implBody = [
    `import { Item } from "./types.bls"`,
    `export trait Score { fn score(self: Self) -> i32 }`,
    `impl Score for Item { fn score(self: Item) -> i32 { self.id + ${m.traitExtraConst} } }`,
    `export fn impl_tag() -> i32 { ${getVer(m, "src/impls.bls")} }`,
    ``,
  ].join("\n");
  files.set("src/impls.bls", implBody);

  // 3. src/pass.bls (passes Item and Mode through without consumer importing src/types.bls)
  const mkItem = m.structExtraField
    ? `Item { id: n, name: "n\${n}_v${getVer(m, "src/pass.bls")}", tag: n + 1 }`
    : `Item { id: n, name: "n\${n}_v${getVer(m, "src/pass.bls")}" }`;
  const mkMode = m.enumPayload ? `Mode.A(n)` : `Mode.A`;
  let matchMode;
  if (m.enumOrder === 2) {
    matchMode = m.enumPayload
      ? `match mode { Mode.A(x) => x, Mode.B => 2, Mode.C => 3 }`
      : `match mode { Mode.A => 1, Mode.B => 2, Mode.C => 3 }`;
  } else {
    matchMode = m.enumPayload
      ? `match mode { Mode.A(x) => x, Mode.B => 2 }`
      : `match mode { Mode.A => 1, Mode.B => 2 }`;
  }
  const extraSig = m.sigExtraParam ? `, bonus: i32` : "";
  const extraUse = m.sigExtraParam ? ` + bonus` : "";
  files.set(
    "src/pass.bls",
    [
      `import { Item, Mode } from "./types.bls"`,
      `import { Score } from "./impls.bls"`,
      `export fn make_item(n: i32) -> Item { ${mkItem} }`,
      `export fn make_mode(n: i32) -> Mode { ${mkMode} }`,
      `export fn mode_num(mode: Mode${extraSig}) -> i32 { (${matchMode})${extraUse} }`,
      `export fn item_score(it: Item) -> i32 { it.score() }`,
      ``,
    ].join("\n")
  );

  // 4. src/consumer.blsx (does NOT import src/types.bls! Uses Item & Mode transitively)
  let consumerErrMarkup = "";
  if (m.codegenErrMode === 1) {
    consumerErrMarkup = `<a href="javascript:alert(1)">bad</a>`;
  } else if (m.codegenErrMode === 2) {
    consumerErrMarkup = `<p><p>nested</p></p>`;
  }
  const extraArg = m.sigExtraParam ? `, 5` : "";
  const consumerLines = [
    `import { make_item, make_mode, mode_num, item_score } from "./pass.bls"`,
    ...(m.cycleActive ? [`import { Leaf } from "./leaf.blsx"`] : []),
    `export view Consumer(n: i32) {`,
    `    signal cur = make_item(n)`,
    `    signal md = make_mode(n)`,
    `    <div class="c-${getVer(m, "src/consumer.blsx")}">`,
    `        <span>{cur.label()}</span>`,
    `        <span>{"\${cur}"}</span>`,
    `        <span>{mode_num(md${extraArg}) + item_score(cur)}</span>`,
    `        ${consumerErrMarkup}`,
    `    </div>`,
    `}`,
    ``,
  ];
  files.set("src/consumer.blsx", consumerLines.join("\n"));

  // 5. src/effects.bls (toggles async, needs { Clock }, fails AppErr)
  const effImp = [
    `import { AppErr } from "./types.bls"`,
    ...(m.effectNeedsClock ? [`import { Clock } from "std/shared"`] : []),
  ];
  const asyncKw = m.effectAsync ? "async " : "";
  const needsClause = m.effectNeedsClock ? " needs { Clock }" : "";
  const failsClause = m.effectFails ? " fails AppErr" : "";
  const clockExpr = m.effectNeedsClock ? `Clock.now_ms() > 0.0` : `true`;
  const failStmt = m.effectFails ? `if x < 0 { fail AppErr.Bad(x) }\n    ` : "";
  const awaitPrefix = m.effectAsync ? "await " : "";
  const tryWrap = (expr) =>
    m.effectFails ? `try { ${expr}? } catch { Bad(e) => e }` : expr;
  const effLines = [
    ...effImp,
    `export ${asyncKw}fn step(x: i32) -> i32${needsClause}${failsClause} {`,
    `    ${failStmt}let ok = ${clockExpr}`,
    `    if ok { x + ${getVer(m, "src/effects.bls")} } else { 0 }`,
    `}`,
    `export ${asyncKw}fn run_step(x: i32) -> i32${needsClause} {`,
    `    ${tryWrap(`${awaitPrefix}step(x)`)}`,
    `}`,
    ``,
  ];
  files.set("src/effects.bls", effLines.join("\n"));

  // 6. src/wasm_mod.bls + src/wasm_use.bls
  const wasmAttr = m.wasmEnabled ? "@wasm\n" : "";
  const wasmAsync = m.wasmErrorMode === 1 ? "async " : "";
  files.set(
    "src/wasm_mod.bls",
    [
      `${wasmAttr}export ${wasmAsync}fn wcalc(a: i32, b: i32) -> i32 { a + b + ${m.wasmBodyDelta} }`,
      ``,
    ].join("\n")
  );
  const wasmUseBody = m.wasmLoopCaller
    ? m.wasmErrorMode === 2
      ? `var acc = 0\n    for i in 0..n {\n        print("\${i}")\n        acc = acc + wcalc(i, 1)\n    }\n    acc`
      : `var acc = 0\n    for i in 0..n { acc = acc + wcalc(i, 1) }\n    acc`
    : m.wasmErrorMode === 1
      ? `n + ${getVer(m, "src/wasm_use.bls")}`
      : `wcalc(n, ${getVer(m, "src/wasm_use.bls")})`;
  files.set(
    "src/wasm_use.bls",
    [
      `import { wcalc } from "./wasm_mod.bls"`,
      `export fn use_wasm(n: i32) -> i32 {`,
      `    ${wasmUseBody}`,
      `}`,
      ``,
    ].join("\n")
  );

  // 7. helper (possibly renamed) + extern JS files
  if (!m.externMissing) {
    files.set(
      "src/ext_b.js",
      `export function suffix() { return "_b${m.externBVer}"; }\n`
    );
    files.set(
      "src/ext_a.js",
      `import { suffix } from "./ext_b.js";\nexport function extLabel(s) { return s + "_a${m.externAVer}" + suffix(); }\n`
    );
  }
  const helperLines = [];
  if (m.externImported) {
    helperLines.push(`extern module "./ext_a.js" { fn extLabel(s: str) -> str }`);
    helperLines.push(`export fn help_str(s: str) -> str { "\${extLabel(s)}_h${getVer(m, "helper")}" }`);
  } else {
    helperLines.push(`export fn help_str(s: str) -> str { "\${s}_noext_h${getVer(m, "helper")}" }`);
  }
  files.set(helperPath, helperLines.join("\n") + "\n");

  // 8. src/leaf.blsx (can cycle with consumer.blsx, can toggle onlyViews, can toggle static vs dynamic)
  const leafLines = [];
  if (m.cycleActive) {
    leafLines.push(`import { Consumer } from "./consumer.blsx"`);
  }
  if (!m.onlyViewsLeaf) {
    leafLines.push(`export fn leaf_num() -> i32 { ${getVer(m, "src/leaf.blsx")} }`);
  }
  if (m.codegenErrMode === 3) {
    leafLines.push(`export view Leaf(cb: Fn(i32) -> i32) { <span>{cb(1)}</span> }`);
  } else if (m.leafStaticBody) {
    leafLines.push(`export view Leaf(label: str) { <span>{label}_static_v${getVer(m, "src/leaf.blsx")}</span> }`);
  } else {
    leafLines.push(`export view Leaf(label: str) {`);
    leafLines.push(`    signal clicks = ${getVer(m, "src/leaf.blsx")}`);
    leafLines.push(`    <button on:click={fn() { clicks = clicks + 1 }}>{label}:{clicks}</button>`);
    leafLines.push(`}`);
  }
  files.set("src/leaf.blsx", leafLines.join("\n") + "\n");

  // 8b. Extensionless import target: src/extless.blsx (always present) and optional src/extless.bls (shadows .blsx!)
  files.set("src/extless.blsx", `export fn extless_val() -> i32 { 10 + ${getVer(m, "extless_blsx")} }\n`);
  if (m.extShadowBls) {
    files.set("src/extless.bls", `export fn extless_val() -> i32 { 20 + ${getVer(m, "extless_bls")} }\n`);
  }

  // 9. Extra optional module (for add/delete tests)
  const extraPath = `src/extra_${m.extraModSeq}.bls`;
  if (m.extraModPresent) {
    files.set(
      extraPath,
      `export fn extra_val() -> i32 { ${100 + m.extraModSeq + getVer(m, "extra")} }\n`
    );
  }

  // 10. Extra random DAG modules (src/d0.bls .. src/d{dagCount-1}.bls)
  for (let i = 0; i < m.dagCount; i++) {
    const p = `src/d${i}.bls`;
    const deps = m.dagEdges[i];
    const lines = [];
    for (const d of deps) {
      lines.push(`import { d${d}_fn } from "./d${d}.bls"`);
    }
    const sumTerms = [String(getVer(m, p)), ...deps.map((d) => `d${d}_fn(x)`)];
    lines.push(`export fn d${i}_fn(x: i32) -> i32 { ${sumTerms.join(" + ")} }`);
    files.set(p, lines.join("\n") + "\n");
  }

  // 11. Entry module
  const entryHelperImport = m.renameHalfBroken ? "src/helper_missing_old.bls" : helperPath;
  const entryImports = [
    `import { impl_tag } from "${relImport(m.entry, "src/impls.bls")}"`,
    `import { Consumer } from "${relImport(m.entry, "src/consumer.blsx")}"`,
    `import { run_step } from "${relImport(m.entry, "src/effects.bls")}"`,
    `import { use_wasm } from "${relImport(m.entry, "src/wasm_use.bls")}"`,
    `import { help_str } from "${relImport(m.entry, entryHelperImport)}"`,
    `import { Leaf } from "${relImport(m.entry, "src/leaf.blsx")}"`,
    `import { extless_val } from "${relImport(m.entry, "src/extless")}"`,
  ];
  if (m.extraModImported) {
    entryImports.push(`import { extra_val } from "${relImport(m.entry, extraPath)}"`);
  }
  const dagLeafCalls = [];
  if (m.dagCount > 0) {
    // Import the last few DAG nodes so all DAG nodes are reachable or tested
    const imported = new Set();
    for (let i = Math.max(0, m.dagCount - 3); i < m.dagCount; i++) {
      imported.add(i);
    }
    for (const i of imported) {
      entryImports.push(`import { d${i}_fn } from "${relImport(m.entry, `src/d${i}.bls`)}"`);
      dagLeafCalls.push(`d${i}_fn(1)`);
    }
  }
  const extraExpr = m.extraModImported ? ` + extra_val()` : "";
  const dagExpr = dagLeafCalls.length > 0 ? ` + ${dagLeafCalls.join(" + ")}` : "";
  const effDisplay = m.effectAsync && !m.effectMismatch
    ? `<span>async</span>`
    : `<span>{run_step(3)}</span>`;
  const viewNeeds = m.effectNeedsClock && !m.effectAsync && !m.effectMismatch ? " needs { Clock }" : "";
  if (m.effectNeedsClock && !m.effectAsync && !m.effectMismatch) {
    entryImports.push(`import { Clock } from "std/shared"`);
  }
  const leafTag =
    m.codegenErrMode === 3
      ? `<Island><Leaf cb={fn(x: i32) -> i32 { x + 1 }}/></Island>`
      : `<Leaf label={help_str("hi")}/>`;

  const entryLines = [
    ...entryImports,
    `export view App()${viewNeeds} {`,
    `    <main data-v="${getVer(m, m.entry)}">`,
    `        <Consumer n={impl_tag() + use_wasm(2) + extless_val()${extraExpr}${dagExpr}}/>`,
    `        ${effDisplay}`,
    `        ${leafTag}`,
    `    </main>`,
    `}`,
    ``,
  ];
  files.set(m.entry, entryLines.join("\n"));

  // Apply any active broken overrides
  for (const [rel, broken] of m.brokenFiles.entries()) {
    if (broken === null) {
      files.delete(rel);
    } else {
      files.set(rel, broken);
    }
  }

  m.files = files;
}

// Compute changed paths between oldFiles and newFiles
function diffFiles(oldFiles, newFiles) {
  const changed = [];
  for (const [k, v] of newFiles.entries()) {
    if (!oldFiles.has(k) || oldFiles.get(k) !== v) {
      changed.push(k);
    }
  }
  for (const k of oldFiles.keys()) {
    if (!newFiles.has(k)) {
      changed.push(k);
    }
  }
  changed.sort();
  return changed;
}

// Apply a random edit to model `m`, returning { kind, changedPaths, sendFullScan }
function applyRandomEdit(rng, m) {
  const oldFiles = new Map(m.files);
  let kind = "";
  let sendFullScan = false;

  // If there are currently any active error modes, frequently clear one so we get a rich mix of ok <-> err transitions
  const activeErrs = [];
  if (m.brokenFiles.size > 0) activeErrs.push("broken");
  if (m.cycleActive) activeErrs.push("cycle");
  if (m.codegenErrMode !== 0) activeErrs.push("codegen");
  if (m.wasmErrorMode !== 0) activeErrs.push("wasm_err");
  if (m.externMissing && m.externImported) activeErrs.push("extern_miss");
  if (m.extraModImported && !m.extraModPresent) activeErrs.push("extra_miss");
  if (m.effectMismatch) activeErrs.push("effect_mismatch");
  if (m.renameHalfBroken) activeErrs.push("rename_half");

  if (activeErrs.length > 0 && rng.chance(0.55)) {
    const pick = rng.pick(activeErrs);
    if (pick === "broken") {
      const keys = Array.from(m.brokenFiles.keys());
      const fixKey = rng.pick(keys);
      m.brokenFiles.delete(fixKey);
      kind = `fix_broken(${fixKey})`;
    } else if (pick === "cycle") {
      m.cycleActive = false;
      kind = "fix_cycle";
    } else if (pick === "codegen") {
      m.codegenErrMode = 0;
      kind = "fix_codegen_err";
    } else if (pick === "wasm_err") {
      m.wasmErrorMode = 0;
      kind = "fix_wasm_err";
    } else if (pick === "extern_miss") {
      m.externMissing = false;
      kind = "fix_extern_miss";
    } else if (pick === "effect_mismatch") {
      m.effectMismatch = false;
      kind = "fix_effect_mismatch";
    } else if (pick === "rename_half") {
      m.renameHalfBroken = false;
      kind = "fix_rename_half";
    } else if (pick === "extra_miss") {
      if (rng.chance(0.5)) {
        m.extraModPresent = true;
        kind = "fix_extra_create";
      } else {
        m.extraModImported = false;
        kind = "fix_extra_unimport";
      }
    }
    materializeProject(m);
  } else {
    const actions = [
      "body_edit",
      "sig_edit",
      "struct_enum_edit",
      "transitive_type_edit",
      "trait_impl_edit",
      "effect_edit",
      "wasm_edit",
      "extern_edit",
      "rename_file",
      "add_delete_file",
      "import_cycle",
      "syntax_error",
      "codegen_error",
      "sig_plus_codegen_error",
      "multi_file_break",
      "noop_edit",
    ];
    const act = rng.pick(actions);
    kind = act;

    switch (act) {
      case "body_edit": {
        if (rng.chance(0.25)) {
          m.leafStaticBody = !m.leafStaticBody;
          kind = `body_edit(leafStatic=${m.leafStaticBody})`;
        } else {
          const candidates = [m.entry, "src/consumer.blsx", "src/leaf.blsx", "src/pass.bls", "src/impls.bls", "src/wasm_use.bls", "helper"];
          if (m.dagCount > 0) candidates.push(`src/d${rng.int(0, m.dagCount - 1)}.bls`);
          const pick = rng.pick(candidates);
          bumpVer(m, pick);
          kind = `body_edit(${pick})`;
        }
        break;
      }
      case "sig_edit": {
        if (rng.chance(0.5)) {
          m.sigExtraParam = !m.sigExtraParam;
          kind = `sig_edit(extraParam=${m.sigExtraParam})`;
        } else {
          m.onlyViewsLeaf = !m.onlyViewsLeaf;
          kind = `sig_edit(onlyViewsLeaf=${m.onlyViewsLeaf})`;
        }
        break;
      }
      case "struct_enum_edit": {
        const sub = rng.int(0, 3);
        if (sub === 0) m.structExtraField = !m.structExtraField;
        else if (sub === 1) m.structFieldOrder = 1 - m.structFieldOrder;
        else if (sub === 2) m.enumOrder = (m.enumOrder + 1) % 3;
        else m.enumPayload = !m.enumPayload;
        kind = `struct_enum_edit(sub=${sub})`;
        break;
      }
      case "transitive_type_edit": {
        // Specifically mutate src/types.bls so src/consumer.blsx (which doesn't import src/types.bls) is affected
        if (rng.chance(0.5)) {
          m.structFieldOrder = 1 - m.structFieldOrder;
        } else {
          m.enumOrder = (m.enumOrder + 1) % 3;
        }
        kind = `transitive_type_edit(ord=${m.structFieldOrder},eord=${m.enumOrder})`;
        break;
      }
      case "trait_impl_edit": {
        const sub = rng.int(0, 2);
        if (sub === 0) {
          m.traitExtraConst = (m.traitExtraConst % 5) + 1;
        } else if (sub === 1) {
          m.implShowVer = (m.implShowVer % 5) + 1;
        } else {
          m.implShowEnabled = !m.implShowEnabled;
        }
        kind = `trait_impl_edit(c=${m.traitExtraConst},showEn=${m.implShowEnabled},show=${m.implShowVer})`;
        break;
      }
      case "effect_edit": {
        const sub = rng.int(0, 3);
        if (sub === 0) m.effectAsync = !m.effectAsync;
        else if (sub === 1) m.effectNeedsClock = !m.effectNeedsClock;
        else if (sub === 2) m.effectFails = !m.effectFails;
        else m.effectMismatch = !m.effectMismatch;
        kind = `effect_edit(async=${m.effectAsync},clock=${m.effectNeedsClock},fails=${m.effectFails},mis=${m.effectMismatch})`;
        break;
      }
      case "wasm_edit": {
        const sub = rng.int(0, 3);
        if (sub === 0) {
          m.wasmEnabled = !m.wasmEnabled;
          if (!m.wasmEnabled) m.wasmErrorMode = 0;
        } else if (sub === 1) {
          m.wasmBodyDelta = (m.wasmBodyDelta + 1) % 7;
        } else if (sub === 2) {
          m.wasmLoopCaller = !m.wasmLoopCaller;
          if (!m.wasmLoopCaller && m.wasmErrorMode === 2) m.wasmErrorMode = 0;
        } else {
          if (m.wasmEnabled) {
            m.wasmErrorMode = m.wasmErrorMode === 0 ? (m.wasmLoopCaller ? 2 : 1) : 0;
          } else {
            m.wasmEnabled = true;
            m.wasmErrorMode = 0;
          }
        }
        kind = `wasm_edit(en=${m.wasmEnabled},d=${m.wasmBodyDelta},loop=${m.wasmLoopCaller},err=${m.wasmErrorMode})`;
        break;
      }
      case "extern_edit": {
        const sub = rng.int(0, 3);
        if (sub === 0) {
          m.externAVer++;
          m.externMissing = false;
        } else if (sub === 1) {
          m.externBVer++;
          m.externMissing = false;
        } else if (sub === 2) {
          m.externImported = !m.externImported;
        } else {
          m.externMissing = !m.externMissing;
        }
        kind = `extern_edit(imp=${m.externImported},miss=${m.externMissing},a=${m.externAVer},b=${m.externBVer})`;
        break;
      }
      case "rename_file": {
        const sub = rng.int(0, 2);
        if (sub === 0) {
          m.renameSeq++;
          m.renamedHelper = m.renameSeq % 3 === 0 ? null : `src/helper_r${m.renameSeq}.bls`;
          m.renameHalfBroken = false;
          kind = `rename_file(${m.renamedHelper || "src/helper.bls"})`;
        } else if (sub === 1) {
          m.renameHalfBroken = !m.renameHalfBroken;
          kind = `rename_half(${m.renameHalfBroken})`;
        } else {
          m.extShadowBls = !m.extShadowBls;
          kind = `ext_shadow_bls(${m.extShadowBls})`;
        }
        break;
      }
      case "add_delete_file": {
        const sub = rng.int(0, 3);
        if (sub === 0) {
          m.extraModSeq++;
          m.extraModPresent = true;
          m.extraModImported = true;
        } else if (sub === 1) {
          // Import before creating
          m.extraModSeq++;
          m.extraModPresent = false;
          m.extraModImported = true;
        } else if (sub === 2) {
          // Create the missing imported file
          m.extraModPresent = true;
        } else {
          // Delete / unimport
          if (m.extraModPresent && m.extraModImported && rng.chance(0.5)) {
            m.extraModPresent = false; // delete while imported -> E_IMPORT_MISSING
          } else {
            m.extraModPresent = false;
            m.extraModImported = false;
          }
        }
        kind = `add_delete_file(seq=${m.extraModSeq},pres=${m.extraModPresent},imp=${m.extraModImported})`;
        break;
      }
      case "import_cycle": {
        m.cycleActive = !m.cycleActive;
        kind = `import_cycle(${m.cycleActive})`;
        break;
      }
      case "syntax_error": {
        const target = rng.pick(["src/leaf.blsx", "src/pass.bls", "src/consumer.blsx", m.entry]);
        m.brokenFiles.set(target, `export view Broken( { <p>oops</p> }\n`);
        kind = `syntax_error(${target})`;
        break;
      }
      case "codegen_error": {
        if (m.codegenErrMode !== 0) {
          m.codegenErrMode = 0;
        } else {
          m.codegenErrMode = m.isServer ? rng.pick([1, 2, 3]) : rng.pick([1, 2]);
        }
        kind = `codegen_error(mode=${m.codegenErrMode})`;
        break;
      }
      case "sig_plus_codegen_error": {
        // Suspected bug reproducer: change a signature AND trigger a codegen error in the same step!
        if (m.codegenErrMode === 0) {
          m.enumOrder = (m.enumOrder + 1) % 3;
          m.codegenErrMode = m.isServer ? 3 : 1;
        } else {
          m.codegenErrMode = 0;
        }
        kind = `sig_plus_codegen_error(eord=${m.enumOrder},cg=${m.codegenErrMode})`;
        break;
      }
      case "multi_file_break": {
        // Break 2-3 files at once (syntax/type errors) so later steps fix them in another order
        const pool = ["src/leaf.blsx", "src/pass.bls", "src/impls.bls", "src/consumer.blsx"];
        const count = rng.int(2, 3);
        const chosen = [];
        for (let i = 0; i < count; i++) {
          const p = rng.pick(pool);
          if (!chosen.includes(p)) {
            chosen.push(p);
            if (rng.chance(0.5)) {
              m.brokenFiles.set(p, `export fn broken_type() -> i32 { "not_an_int" }\n`);
            } else {
              m.brokenFiles.set(p, `export fn broken_syn( { 1 }\n`);
            }
          }
        }
        kind = `multi_file_break(${chosen.join(",")})`;
        break;
      }
      case "noop_edit": {
        sendFullScan = rng.chance(0.3);
        kind = sendFullScan ? "full_scan" : "noop_edit";
        break;
      }
    }

    materializeProject(m);
  }

  const changedPaths = diffFiles(oldFiles, m.files);
  return { kind, changedPaths, sendFullScan };
}

// --- Site (pages + islands + optional app.blsx) project model ---
function createSiteProjectModel(rng) {
  const initShape = rng.pick(["both", "pages_only", "both", "app_only"]);
  const hasApp = initShape === "both" || initShape === "app_only";
  const hasInitialPages = initShape === "both" || initShape === "pages_only";
  const dagCount = rng.int(1, 8);

  const m = {
    isSite: true,
    isServer: false,
    entry: "app.blsx", // triggers `bls dev-compile` (auto-discovery, no explicit entry)
    hasApp,
    // Pages presence
    hasPageIndex: hasInitialPages,
    hasPageAbout: hasInitialPages && rng.chance(0.8),
    hasPageGuide: hasInitialPages && rng.chance(0.6),
    hasPageSlug: hasInitialPages && rng.chance(0.85),
    extraPages: [], // list of seq ints for pages/extra_${seq}.blsx
    extraPageSeq: 0,
    // Dynamic [slug] page controls
    slugPathsVer: 1,
    slugPathsAsync: false,
    slugPathsMissing: false,
    slugUsesIsland: rng.chance(0.6),
    // Islands controls
    indexUsesCounter: rng.chance(0.8),
    indexUsesBadge: rng.chance(0.5),
    aboutUsesBadge: rng.chance(0.5),
    appUsesCounter: rng.chance(0.6),
    islandHasExtern: rng.chance(0.5),
    islandUsesWasm: rng.chance(0.4),
    islandOnlyViews: true,
    islandPropErr: false, // E_ISLAND_PROP
    // Shared component & types controls
    structExtraField: false,
    structFieldOrder: 0,
    enumOrder: 0,
    enumPayload: false,
    traitExtraConst: 1,
    implShowEnabled: true,
    implShowVer: 1,
    sharedExtraParam: false,
    sharedStaticErr: false, // E_STATIC in shared component used by pages
    codegenUrlErr: false, // E_URL in shared component
    // Wasm controls
    wasmEnabled: true,
    wasmBodyDelta: 0,
    wasmLoopCaller: false,
    wasmErrorMode: 0,
    // Extern JS controls
    externImported: true,
    externAVer: 1,
    externBVer: 1,
    externMissing: false,
    // Rename / extensionless shadow
    renamedHelper: null,
    renameHalfBroken: false,
    renameSeq: 0,
    extShadowBls: false,
    // DAG
    dagCount,
    dagEdges: [],
    // Versions & raw broken overrides
    bodyVer: new Map(),
    brokenFiles: new Map(),
    files: new Map(),
  };

  for (let i = 0; i < m.dagCount; i++) {
    const deps = [];
    for (let j = 0; j < i; j++) {
      if (rng.chance(0.35) && deps.length < 3) deps.push(j);
    }
    m.dagEdges.push(deps);
  }

  materializeSiteProject(m);
  return m;
}

function materializeSiteProject(m) {
  const files = new Map();
  const helperPath = m.renamedHelper || "src/shared_helper.bls";

  // 1. src/types.bls (shared across app, pages, and islands)
  const sFields =
    m.structFieldOrder === 0
      ? `id: i32, name: str${m.structExtraField ? ", tag: i32" : ""}`
      : `name: str, id: i32${m.structExtraField ? ", tag: i32" : ""}`;
  let eVariants;
  if (m.enumOrder === 0) {
    eVariants = m.enumPayload ? "A(i32), B" : "A, B";
  } else if (m.enumOrder === 1) {
    eVariants = m.enumPayload ? "B, A(i32)" : "B, A";
  } else {
    eVariants = m.enumPayload ? "A(i32), B, C" : "A, B, C";
  }
  const typeLines = [
    `export struct Item { ${sFields} }`,
    `export enum Mode { ${eVariants} }`,
    ...(m.implShowEnabled
      ? [`impl Show for Item { fn show(self: Item) -> str { "item:${m.implShowVer}:\${self.name}:\${self.id}" } }`]
      : []),
    `impl Item { fn label(self: Item) -> str { "\${self.name}#\${self.id}_v${getVer(m, "src/types.bls")}" } }`,
    ``,
  ];
  files.set("src/types.bls", typeLines.join("\n"));

  // 2. src/impls.bls
  files.set(
    "src/impls.bls",
    [
      `import { Item } from "./types.bls"`,
      `export trait Score { fn score(self: Self) -> i32 }`,
      `impl Score for Item { fn score(self: Item) -> i32 { self.id + ${m.traitExtraConst} } }`,
      `export fn impl_tag() -> i32 { ${getVer(m, "src/impls.bls")} }`,
      ``,
    ].join("\n")
  );

  // 3. src/pass.bls
  const mkItem = m.structExtraField
    ? `Item { id: n, name: "n\${n}_v${getVer(m, "src/pass.bls")}", tag: n + 1 }`
    : `Item { id: n, name: "n\${n}_v${getVer(m, "src/pass.bls")}" }`;
  const mkMode = m.enumPayload ? `Mode.A(n)` : `Mode.A`;
  let matchMode;
  if (m.enumOrder === 2) {
    matchMode = m.enumPayload
      ? `match mode { Mode.A(x) => x, Mode.B => 2, Mode.C => 3 }`
      : `match mode { Mode.A => 1, Mode.B => 2, Mode.C => 3 }`;
  } else {
    matchMode = m.enumPayload
      ? `match mode { Mode.A(x) => x, Mode.B => 2 }`
      : `match mode { Mode.A => 1, Mode.B => 2 }`;
  }
  files.set(
    "src/pass.bls",
    [
      `import { Item, Mode } from "./types.bls"`,
      `import { Score } from "./impls.bls"`,
      `export fn make_item(n: i32) -> Item { ${mkItem} }`,
      `export fn make_mode(n: i32) -> Mode { ${mkMode} }`,
      `export fn mode_num(mode: Mode) -> i32 { ${matchMode} }`,
      `export fn item_score(it: Item) -> i32 { it.score() }`,
      ``,
    ].join("\n")
  );

  // 4. Extern JS files + shared_helper.bls
  if (!m.externMissing) {
    files.set("src/ext_b.js", `export function suffix() { return "_b${m.externBVer}"; }\n`);
    files.set(
      "src/ext_a.js",
      `import { suffix } from "./ext_b.js";\nexport function extLabel(s) { return s + "_a${m.externAVer}" + suffix(); }\n`
    );
  }
  const helperLines = [];
  if (m.externImported) {
    helperLines.push(`extern module "./ext_a.js" { fn extLabel(s: str) -> str }`);
    helperLines.push(`export fn help_str(s: str) -> str { "\${extLabel(s)}_h${getVer(m, "helper")}" }`);
  } else {
    helperLines.push(`export fn help_str(s: str) -> str { "\${s}_noext_h${getVer(m, "helper")}" }`);
  }
  files.set(helperPath, helperLines.join("\n") + "\n");

  // 5. Wasm modules
  const wasmAttr = m.wasmEnabled ? "@wasm\n" : "";
  const wasmAsync = m.wasmErrorMode === 1 ? "async " : "";
  files.set(
    "src/wasm_mod.bls",
    `${wasmAttr}export ${wasmAsync}fn wcalc(a: i32, b: i32) -> i32 { a + b + ${m.wasmBodyDelta} }\n`
  );
  const wasmUseBody = m.wasmLoopCaller
    ? m.wasmErrorMode === 2
      ? `var acc = 0\n    for i in 0..n {\n        print("\${i}")\n        acc = acc + wcalc(i, 1)\n    }\n    acc`
      : `var acc = 0\n    for i in 0..n { acc = acc + wcalc(i, 1) }\n    acc`
    : m.wasmErrorMode === 1
      ? `n + ${getVer(m, "src/wasm_use.bls")}`
      : `wcalc(n, ${getVer(m, "src/wasm_use.bls")})`;
  files.set(
    "src/wasm_use.bls",
    [
      `import { wcalc } from "./wasm_mod.bls"`,
      `export fn use_wasm(n: i32) -> i32 {`,
      `    ${wasmUseBody}`,
      `}`,
      ``,
    ].join("\n")
  );

  // 6. Extensionless shadow target
  files.set("src/extless.blsx", `export fn extless_val() -> i32 { 10 + ${getVer(m, "extless_blsx")} }\n`);
  if (m.extShadowBls) {
    files.set("src/extless.bls", `export fn extless_val() -> i32 { 20 + ${getVer(m, "extless_bls")} }\n`);
  }

  // 7. Extra DAG modules
  for (let i = 0; i < m.dagCount; i++) {
    const p = `src/d${i}.bls`;
    const deps = m.dagEdges[i];
    const lines = [];
    for (const d of deps) {
      lines.push(`import { d${d}_fn } from "./d${d}.bls"`);
    }
    const sumTerms = [String(getVer(m, p)), ...deps.map((d) => `d${d}_fn(x)`)];
    lines.push(`export fn d${i}_fn(x: i32) -> i32 { ${sumTerms.join(" + ")} }`);
    files.set(p, lines.join("\n") + "\n");
  }

  // 8. src/shared.blsx — component shared by app.blsx AND pages/**/*.blsx
  const shHelperImp = m.renameHalfBroken ? "src/helper_missing_old.bls" : helperPath;
  const shExtraParam = m.sharedExtraParam ? `, note: str` : "";
  const shExtraSpan = m.sharedExtraParam ? `<span>{note}</span>` : "";
  const shStaticErr = m.sharedStaticErr ? `<button on:click={fn() { }}>illegal</button>` : "";
  const shUrlErr = m.codegenUrlErr ? `<a href="javascript:alert(1)">bad</a>` : "";
  const sharedLines = [
    `import { make_item, make_mode, mode_num, item_score } from "./pass.bls"`,
    `import { impl_tag } from "./impls.bls"`,
    `import { help_str } from "${relImport("src/shared.blsx", shHelperImp)}"`,
    `import { extless_val } from "./extless"`,
    `export view SharedCard(n: i32, title: str${shExtraParam}) {`,
    `    let it = make_item(n + impl_tag() + extless_val())`,
    `    let md = make_mode(n)`,
    `    <section class="shared-v${getVer(m, "src/shared.blsx")}">`,
    `        <h2>{help_str(title)}</h2>`,
    `        <span>{it.label()}</span>`,
    `        <span>{"\${it}"}</span>`,
    `        <span>{mode_num(md) + item_score(it)}</span>`,
    `        ${shExtraSpan}`,
    `        ${shStaticErr}`,
    `        ${shUrlErr}`,
    `    </section>`,
    `}`,
    ``,
  ];
  files.set("src/shared.blsx", sharedLines.join("\n"));

  // 9. Islands: src/island_helper.bls, src/island_counter.blsx, src/island_badge.blsx
  const ihLines = [];
  if (m.islandHasExtern) {
    ihLines.push(`extern module "./ext_a.js" { fn extLabel(s: str) -> str }`);
    ihLines.push(`export fn island_fmt(s: str) -> str { "\${extLabel(s)}_ih${getVer(m, "src/island_helper.bls")}" }`);
  } else {
    ihLines.push(`export fn island_fmt(s: str) -> str { "\${s}_ih${getVer(m, "src/island_helper.bls")}" }`);
  }
  files.set("src/island_helper.bls", ihLines.join("\n") + "\n");

  const icLines = [
    `import { make_item, item_score } from "./pass.bls"`,
    `import { island_fmt } from "./island_helper.bls"`,
    ...(m.islandUsesWasm ? [`import { use_wasm } from "./wasm_use.bls"`] : []),
  ];
  if (!m.islandOnlyViews) {
    icLines.push(`export fn island_ver() -> i32 { ${getVer(m, "src/island_counter.blsx")} }`);
  }
  const icExtra = m.islandUsesWasm ? ` + use_wasm(count)` : "";
  if (m.islandPropErr) {
    icLines.push(`export view IslandCounter(cb: Fn(i32) -> i32) { <span>{cb(1)}</span> }`);
  } else {
    icLines.push(`export view IslandCounter(label: str, start: i32) {`);
    icLines.push(`    signal count = start`);
    icLines.push(`    let it = make_item(count${icExtra})`);
    icLines.push(`    <div class="island-counter-v${getVer(m, "src/island_counter.blsx")}">`);
    icLines.push(`        <button on:click={fn() { count = count + 1 }}>{island_fmt(label)}:{count}:{item_score(it)}</button>`);
    icLines.push(`    </div>`);
    icLines.push(`}`);
  }
  files.set("src/island_counter.blsx", icLines.join("\n") + "\n");

  files.set(
    "src/island_badge.blsx",
    [
      `export view IslandBadge(tag: str) {`,
      `    signal active = false`,
      `    <button class="badge-v${getVer(m, "src/island_badge.blsx")}" on:click={fn() { active = !active }}>{tag}:{if active { "on" } else { "off" }}</button>`,
      `}`,
      ``,
    ].join("\n")
  );

  const sharedExtraArg = m.sharedExtraParam ? ` note="ok"` : "";
  const counterTag = m.islandPropErr
    ? `<Island><IslandCounter cb={fn(x: i32) -> i32 { x + 1 }}/></Island>`
    : `<Island><IslandCounter label="cnt" start={1}/></Island>`;

  // 10. Pages
  if (m.hasPageIndex) {
    const pImports = [`import { SharedCard } from "../src/shared.blsx"`];
    if (m.indexUsesCounter) pImports.push(`import { IslandCounter } from "../src/island_counter.blsx"`);
    if (m.indexUsesBadge) pImports.push(`import { IslandBadge } from "../src/island_badge.blsx"`);
    files.set(
      "pages/index.blsx",
      [
        ...pImports,
        `export view App() {`,
        `    <main data-page="index" data-v="${getVer(m, "pages/index.blsx")}">`,
        `        <h1>Home v${getVer(m, "pages/index.blsx")}</h1>`,
        `        <SharedCard n={1} title="home"${sharedExtraArg}/>`,
        ...(m.indexUsesCounter ? [`        ${counterTag}`] : []),
        ...(m.indexUsesBadge ? [`        <Island><IslandBadge tag="home"/></Island>`] : []),
        `    </main>`,
        `}`,
        ``,
      ].join("\n")
    );
  }

  if (m.hasPageAbout) {
    const pImports = [
      `import { SharedCard } from "../src/shared.blsx"`,
      `import { use_wasm } from "../src/wasm_use.bls"`,
    ];
    if (m.aboutUsesBadge) pImports.push(`import { IslandBadge } from "../src/island_badge.blsx"`);
    files.set(
      "pages/about.blsx",
      [
        ...pImports,
        `export view App() {`,
        `    <main data-page="about" data-v="${getVer(m, "pages/about.blsx")}">`,
        `        <h1>About v${getVer(m, "pages/about.blsx")}</h1>`,
        `        <SharedCard n={use_wasm(2)} title="about"${sharedExtraArg}/>`,
        ...(m.aboutUsesBadge ? [`        <Island><IslandBadge tag="about"/></Island>`] : []),
        `    </main>`,
        `}`,
        ``,
      ].join("\n")
    );
  }

  if (m.hasPageGuide) {
    const dagIdx = m.dagCount > 0 ? m.dagCount - 1 : -1;
    const pImports = [`import { SharedCard } from "../../src/shared.blsx"`];
    if (dagIdx >= 0) pImports.push(`import { d${dagIdx}_fn } from "../../src/d${dagIdx}.bls"`);
    const nExpr = dagIdx >= 0 ? `d${dagIdx}_fn(2)` : `7`;
    files.set(
      "pages/docs/guide.blsx",
      [
        ...pImports,
        `export view App() {`,
        `    <article data-page="guide" data-v="${getVer(m, "pages/docs/guide.blsx")}">`,
        `        <h1>Guide v${getVer(m, "pages/docs/guide.blsx")}</h1>`,
        `        <SharedCard n={${nExpr}} title="guide"${sharedExtraArg}/>`,
        `    </article>`,
        `}`,
        ``,
      ].join("\n")
    );
  }

  if (m.hasPageSlug) {
    const pImports = [`import { SharedCard } from "../../src/shared.blsx"`];
    if (m.slugUsesIsland) pImports.push(`import { IslandBadge } from "../../src/island_badge.blsx"`);
    const slugList =
      m.slugPathsVer % 3 === 0
        ? `["alpha", "beta", "gamma"]`
        : m.slugPathsVer % 3 === 1
          ? `["alpha", "beta"]`
          : `["solo-${m.slugPathsVer}"]`;
    const asyncKw = m.slugPathsAsync ? "async " : "";
    const pathsBlock = m.slugPathsMissing
      ? []
      : [`export ${asyncKw}fn paths() -> List<str> {`, `    ${slugList}`, `}`];
    files.set(
      "pages/items/[slug].blsx",
      [
        ...pImports,
        ...pathsBlock,
        `export view App(slug: str) {`,
        `    <article data-page="item" data-v="${getVer(m, "pages/items/[slug].blsx")}">`,
        `        <h1>Item: {slug}</h1>`,
        `        <SharedCard n={3} title={slug}${sharedExtraArg}/>`,
        ...(m.slugUsesIsland ? [`        <Island><IslandBadge tag={slug}/></Island>`] : []),
        `    </article>`,
        `}`,
        ``,
      ].join("\n")
    );
  }

  for (const seq of m.extraPages) {
    const p = `pages/extra_${seq}.blsx`;
    files.set(
      p,
      [
        `import { SharedCard } from "../src/shared.blsx"`,
        `export view App() {`,
        `    <main data-page="extra-${seq}" data-v="${getVer(m, p)}">`,
        `        <h1>Extra ${seq}</h1>`,
        `        <SharedCard n={${seq + 1}} title="extra-${seq}"${sharedExtraArg}/>`,
        `    </main>`,
        `}`,
        ``,
      ].join("\n")
    );
  }

  // 11. Optional app.blsx
  if (m.hasApp) {
    const appImports = [
      `import { SharedCard } from "./src/shared.blsx"`,
      `import { use_wasm } from "./src/wasm_use.bls"`,
    ];
    if (m.appUsesCounter && !m.islandPropErr) {
      appImports.push(`import { IslandCounter } from "./src/island_counter.blsx"`);
    }
    const dagLeafCalls = [];
    for (let i = Math.max(0, m.dagCount - 2); i < m.dagCount; i++) {
      appImports.push(`import { d${i}_fn } from "./src/d${i}.bls"`);
      dagLeafCalls.push(`d${i}_fn(1)`);
    }
    const dagExpr = dagLeafCalls.length > 0 ? ` + ${dagLeafCalls.join(" + ")}` : "";
    files.set(
      "app.blsx",
      [
        ...appImports,
        `export view App() {`,
        `    <main data-app="1" data-v="${getVer(m, "app.blsx")}">`,
        `        <SharedCard n={use_wasm(1)${dagExpr}} title="app"${sharedExtraArg}/>`,
        ...(m.appUsesCounter && !m.islandPropErr
          ? [`        <IslandCounter label="app-cnt" start={2}/>`]
          : []),
        `    </main>`,
        `}`,
        ``,
      ].join("\n")
    );
  }

  // Apply any active broken overrides (only if the file still exists in the project)
  for (const [rel, broken] of m.brokenFiles.entries()) {
    if (broken === null) {
      files.delete(rel);
    } else if (files.has(rel)) {
      files.set(rel, broken);
    }
  }

  m.files = files;
}

function applyRandomSiteEdit(rng, m) {
  const oldFiles = new Map(m.files);
  let kind = "";
  let sendFullScan = false;

  // Clean up brokenFiles entries for files that were deleted
  for (const rel of Array.from(m.brokenFiles.keys())) {
    if (!oldFiles.has(rel)) m.brokenFiles.delete(rel);
  }

  const activeErrs = [];
  if (m.brokenFiles.size > 0) activeErrs.push("broken");
  if (m.sharedStaticErr) activeErrs.push("static_err");
  if (m.islandPropErr) activeErrs.push("island_prop_err");
  if (m.codegenUrlErr) activeErrs.push("url_err");
  if (m.slugPathsMissing && m.hasPageSlug) activeErrs.push("slug_paths_missing");
  if (m.wasmErrorMode !== 0) activeErrs.push("wasm_err");
  if (m.externMissing && (m.externImported || m.islandHasExtern)) activeErrs.push("extern_miss");
  if (m.renameHalfBroken) activeErrs.push("rename_half");
  const hasAnyPage =
    m.hasPageIndex || m.hasPageAbout || m.hasPageGuide || m.hasPageSlug || m.extraPages.length > 0;
  if (!m.hasApp && !hasAnyPage) activeErrs.push("no_entry_at_all");

  if (activeErrs.length > 0 && rng.chance(0.55)) {
    const pick = rng.pick(activeErrs);
    if (pick === "broken") {
      const keys = Array.from(m.brokenFiles.keys());
      const fixKey = rng.pick(keys);
      m.brokenFiles.delete(fixKey);
      kind = `fix_broken(${fixKey})`;
    } else if (pick === "static_err") {
      m.sharedStaticErr = false;
      kind = "fix_static_err";
    } else if (pick === "island_prop_err") {
      m.islandPropErr = false;
      kind = "fix_island_prop_err";
    } else if (pick === "url_err") {
      m.codegenUrlErr = false;
      kind = "fix_url_err";
    } else if (pick === "slug_paths_missing") {
      m.slugPathsMissing = false;
      kind = "fix_slug_paths_missing";
    } else if (pick === "wasm_err") {
      m.wasmErrorMode = 0;
      kind = "fix_wasm_err";
    } else if (pick === "extern_miss") {
      m.externMissing = false;
      kind = "fix_extern_miss";
    } else if (pick === "rename_half") {
      m.renameHalfBroken = false;
      kind = "fix_rename_half";
    } else if (pick === "no_entry_at_all") {
      if (rng.chance(0.5)) {
        m.hasApp = true;
        kind = "fix_readd_app";
      } else {
        m.hasPageIndex = true;
        kind = "fix_readd_index_page";
      }
    }
    materializeSiteProject(m);
  } else {
    const actions = [
      "page_body_edit",
      "param_paths_edit",
      "page_add_delete",
      "app_add_delete",
      "island_edit",
      "shared_edit",
      "struct_enum_transitive_edit",
      "trait_impl_edit",
      "wasm_edit",
      "extern_edit",
      "extless_rename_edit",
      "syntax_type_error",
      "sig_plus_codegen_error",
      "multi_file_break",
      "noop_or_full_scan",
    ];
    const act = rng.pick(actions);
    kind = act;

    switch (act) {
      case "page_body_edit": {
        const pages = [];
        if (m.hasPageIndex) pages.push("pages/index.blsx");
        if (m.hasPageAbout) pages.push("pages/about.blsx");
        if (m.hasPageGuide) pages.push("pages/docs/guide.blsx");
        if (m.hasPageSlug) pages.push("pages/items/[slug].blsx");
        for (const seq of m.extraPages) pages.push(`pages/extra_${seq}.blsx`);
        if (pages.length > 0) {
          const p = rng.pick(pages);
          bumpVer(m, p);
          kind = `page_body_edit(${p})`;
        } else {
          m.hasPageIndex = true;
          kind = "page_body_edit(add_index)";
        }
        break;
      }
      case "param_paths_edit": {
        if (!m.hasPageSlug) {
          m.hasPageSlug = true;
          kind = "param_paths_edit(add_slug)";
        } else {
          const sub = rng.int(0, 3);
          if (sub === 0) {
            m.slugPathsVer++;
            m.slugPathsMissing = false;
            kind = `param_paths_edit(ver=${m.slugPathsVer})`;
          } else if (sub === 1) {
            m.slugPathsAsync = !m.slugPathsAsync;
            kind = `param_paths_edit(async=${m.slugPathsAsync})`;
          } else if (sub === 2) {
            m.slugPathsMissing = !m.slugPathsMissing;
            kind = `param_paths_edit(missing=${m.slugPathsMissing})`;
          } else {
            m.slugUsesIsland = !m.slugUsesIsland;
            kind = `param_paths_edit(island=${m.slugUsesIsland})`;
          }
        }
        break;
      }
      case "page_add_delete": {
        const sub = rng.int(0, 5);
        if (sub === 0) {
          m.hasPageIndex = !m.hasPageIndex;
          kind = `page_toggle(index=${m.hasPageIndex})`;
        } else if (sub === 1) {
          m.hasPageAbout = !m.hasPageAbout;
          kind = `page_toggle(about=${m.hasPageAbout})`;
        } else if (sub === 2) {
          m.hasPageGuide = !m.hasPageGuide;
          kind = `page_toggle(guide=${m.hasPageGuide})`;
        } else if (sub === 3) {
          m.hasPageSlug = !m.hasPageSlug;
          kind = `page_toggle(slug=${m.hasPageSlug})`;
        } else if (sub === 4) {
          if (m.extraPages.length < 3 && rng.chance(0.6)) {
            m.extraPageSeq++;
            m.extraPages.push(m.extraPageSeq);
            kind = `page_add(extra_${m.extraPageSeq})`;
          } else if (m.extraPages.length > 0) {
            const idx = rng.int(0, m.extraPages.length - 1);
            const removed = m.extraPages.splice(idx, 1)[0];
            kind = `page_del(extra_${removed})`;
          } else {
            m.extraPageSeq++;
            m.extraPages.push(m.extraPageSeq);
            kind = `page_add(extra_${m.extraPageSeq})`;
          }
        } else {
          // Delete ALL pages at once (tests transitioning pages -> empty)
          m.hasPageIndex = false;
          m.hasPageAbout = false;
          m.hasPageGuide = false;
          m.hasPageSlug = false;
          m.extraPages = [];
          kind = "page_del_all";
        }
        break;
      }
      case "app_add_delete": {
        if (rng.chance(0.65)) {
          m.hasApp = !m.hasApp;
          kind = `app_toggle(hasApp=${m.hasApp})`;
        } else if (m.hasApp) {
          if (rng.chance(0.5)) {
            bumpVer(m, "app.blsx");
            kind = "app_body_edit";
          } else {
            m.appUsesCounter = !m.appUsesCounter;
            kind = `app_counter_toggle(${m.appUsesCounter})`;
          }
        } else {
          m.hasApp = true;
          kind = "app_add";
        }
        break;
      }
      case "island_edit": {
        const sub = rng.int(0, 7);
        if (sub === 0) {
          m.indexUsesCounter = !m.indexUsesCounter;
          kind = `island_toggle(indexCounter=${m.indexUsesCounter})`;
        } else if (sub === 1) {
          m.indexUsesBadge = !m.indexUsesBadge;
          kind = `island_toggle(indexBadge=${m.indexUsesBadge})`;
        } else if (sub === 2) {
          m.aboutUsesBadge = !m.aboutUsesBadge;
          kind = `island_toggle(aboutBadge=${m.aboutUsesBadge})`;
        } else if (sub === 3) {
          const t = rng.pick(["src/island_counter.blsx", "src/island_badge.blsx", "src/island_helper.bls"]);
          bumpVer(m, t);
          kind = `island_body_edit(${t})`;
        } else if (sub === 4) {
          m.islandHasExtern = !m.islandHasExtern;
          kind = `island_extern(${m.islandHasExtern})`;
        } else if (sub === 5) {
          m.islandUsesWasm = !m.islandUsesWasm;
          kind = `island_wasm(${m.islandUsesWasm})`;
        } else if (sub === 6) {
          m.islandOnlyViews = !m.islandOnlyViews;
          kind = `island_only_views(${m.islandOnlyViews})`;
        } else {
          m.islandPropErr = !m.islandPropErr;
          kind = `island_prop_err(${m.islandPropErr})`;
        }
        break;
      }
      case "shared_edit": {
        const sub = rng.int(0, 4);
        if (sub === 0) {
          const t = rng.pick(["src/shared.blsx", "src/pass.bls", "src/impls.bls", "helper"]);
          bumpVer(m, t);
          kind = `shared_body_edit(${t})`;
        } else if (sub === 1) {
          m.sharedExtraParam = !m.sharedExtraParam;
          kind = `shared_sig_edit(extraParam=${m.sharedExtraParam})`;
        } else if (sub === 2) {
          m.sharedStaticErr = !m.sharedStaticErr;
          kind = `shared_static_err(${m.sharedStaticErr})`;
        } else if (sub === 3) {
          m.codegenUrlErr = !m.codegenUrlErr;
          kind = `shared_url_err(${m.codegenUrlErr})`;
        } else if (m.dagCount > 0) {
          const p = `src/d${rng.int(0, m.dagCount - 1)}.bls`;
          bumpVer(m, p);
          kind = `dag_body_edit(${p})`;
        }
        break;
      }
      case "struct_enum_transitive_edit": {
        const sub = rng.int(0, 3);
        if (sub === 0) m.structExtraField = !m.structExtraField;
        else if (sub === 1) m.structFieldOrder = 1 - m.structFieldOrder;
        else if (sub === 2) m.enumOrder = (m.enumOrder + 1) % 3;
        else m.enumPayload = !m.enumPayload;
        kind = `struct_enum_edit(sub=${sub})`;
        break;
      }
      case "trait_impl_edit": {
        const sub = rng.int(0, 2);
        if (sub === 0) m.traitExtraConst = (m.traitExtraConst % 5) + 1;
        else if (sub === 1) m.implShowVer = (m.implShowVer % 5) + 1;
        else m.implShowEnabled = !m.implShowEnabled;
        kind = `trait_impl_edit(c=${m.traitExtraConst},showEn=${m.implShowEnabled},show=${m.implShowVer})`;
        break;
      }
      case "wasm_edit": {
        const sub = rng.int(0, 3);
        if (sub === 0) {
          m.wasmEnabled = !m.wasmEnabled;
          if (!m.wasmEnabled) m.wasmErrorMode = 0;
        } else if (sub === 1) {
          m.wasmBodyDelta = (m.wasmBodyDelta + 1) % 7;
        } else if (sub === 2) {
          m.wasmLoopCaller = !m.wasmLoopCaller;
          if (!m.wasmLoopCaller && m.wasmErrorMode === 2) m.wasmErrorMode = 0;
        } else {
          if (m.wasmEnabled) {
            m.wasmErrorMode = m.wasmErrorMode === 0 ? (m.wasmLoopCaller ? 2 : 1) : 0;
          } else {
            m.wasmEnabled = true;
            m.wasmErrorMode = 0;
          }
        }
        kind = `wasm_edit(en=${m.wasmEnabled},d=${m.wasmBodyDelta},loop=${m.wasmLoopCaller},err=${m.wasmErrorMode})`;
        break;
      }
      case "extern_edit": {
        const sub = rng.int(0, 3);
        if (sub === 0) {
          m.externAVer++;
          m.externMissing = false;
        } else if (sub === 1) {
          m.externBVer++;
          m.externMissing = false;
        } else if (sub === 2) {
          m.externImported = !m.externImported;
        } else {
          m.externMissing = !m.externMissing;
        }
        kind = `extern_edit(imp=${m.externImported},miss=${m.externMissing},a=${m.externAVer},b=${m.externBVer})`;
        break;
      }
      case "extless_rename_edit": {
        const sub = rng.int(0, 2);
        if (sub === 0) {
          m.renameSeq++;
          m.renamedHelper = m.renameSeq % 3 === 0 ? null : `src/shared_helper_r${m.renameSeq}.bls`;
          m.renameHalfBroken = false;
          kind = `rename_file(${m.renamedHelper || "src/shared_helper.bls"})`;
        } else if (sub === 1) {
          m.renameHalfBroken = !m.renameHalfBroken;
          kind = `rename_half(${m.renameHalfBroken})`;
        } else {
          m.extShadowBls = !m.extShadowBls;
          kind = `ext_shadow_bls(${m.extShadowBls})`;
        }
        break;
      }
      case "syntax_type_error": {
        const pool = ["src/shared.blsx", "src/island_counter.blsx", "src/pass.bls"];
        if (m.hasApp) pool.push("app.blsx");
        if (m.hasPageIndex) pool.push("pages/index.blsx");
        if (m.hasPageSlug) pool.push("pages/items/[slug].blsx");
        const target = rng.pick(pool);
        if (rng.chance(0.5)) {
          m.brokenFiles.set(target, `export view Broken( { <p>oops</p> }\n`);
        } else {
          m.brokenFiles.set(target, `export fn broken_type() -> i32 { "nope" }\n`);
        }
        kind = `syntax_type_error(${target})`;
        break;
      }
      case "sig_plus_codegen_error": {
        if (!m.sharedStaticErr && !m.islandPropErr) {
          m.enumOrder = (m.enumOrder + 1) % 3;
          if (rng.chance(0.5)) m.sharedStaticErr = true;
          else m.islandPropErr = true;
        } else {
          m.sharedStaticErr = false;
          m.islandPropErr = false;
        }
        kind = `sig_plus_codegen_error(eord=${m.enumOrder},stat=${m.sharedStaticErr},iprop=${m.islandPropErr})`;
        break;
      }
      case "multi_file_break": {
        const pool = ["src/shared.blsx", "src/island_counter.blsx", "src/pass.bls", "src/impls.bls"];
        if (m.hasPageIndex) pool.push("pages/index.blsx");
        if (m.hasApp) pool.push("app.blsx");
        const count = rng.int(2, 3);
        const chosen = [];
        for (let i = 0; i < count; i++) {
          const p = rng.pick(pool);
          if (!chosen.includes(p)) {
            chosen.push(p);
            m.brokenFiles.set(
              p,
              rng.chance(0.5)
                ? `export fn broken_type() -> i32 { "not_an_int" }\n`
                : `export fn broken_syn( { 1 }\n`
            );
          }
        }
        kind = `multi_file_break(${chosen.join(",")})`;
        break;
      }
      case "noop_or_full_scan": {
        sendFullScan = rng.chance(0.3);
        kind = sendFullScan ? "full_scan" : "noop_edit";
        break;
      }
    }

    materializeSiteProject(m);
  }

  const changedPaths = diffFiles(oldFiles, m.files);
  return { kind, changedPaths, sendFullScan };
}

async function runSeed(bls, seed, numEdits, entryMode, maxFailures) {
  const rng = makeRng(seed);
  const m = createProjectModel(rng, entryMode);
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), `bls-fuzz-s${seed}-`));
  const incDir = path.join(baseDir, "inc");
  fs.mkdirSync(incDir, { recursive: true });
  writeProjectFiles(incDir, m.files);

  const inc = startCompiler(bls, m.entry, incDir);
  const history = [];
  const failures = [];
  let stepsRun = 0;
  let okSteps = 0;
  let errSteps = 0;

  async function runFreshOracle() {
    const freshDir = path.join(baseDir, `fresh_${stepsRun}`);
    fs.mkdirSync(freshDir, { recursive: true });
    writeProjectFiles(freshDir, m.files);
    const fresh = startCompiler(bls, m.entry, freshDir);
    try {
      const resp = await fresh.req([]);
      const code = await fresh.close();
      if (code !== 0) {
        throw new Error(`fresh compiler exited with code ${code}`);
      }
      const snap = snapshotDir(path.join(freshDir, ".bls", "dev", "out"));
      return { resp, snap };
    } finally {
      fresh.kill();
      fs.rmSync(freshDir, { recursive: true, force: true });
    }
  }

  let prevGoodSnap = new Map();

  try {
    // Step 0: initial full compile
    for (let step = 0; step <= numEdits; step++) {
      let stepDesc = "initial";
      let reqChanged = [];

      if (step > 0) {
        const edit = m.isSite ? applyRandomSiteEdit(rng, m) : applyRandomEdit(rng, m);
        stepDesc = edit.kind;
        // Apply diffs to incDir
        for (const rel of edit.changedPaths) {
          syncFileChange(incDir, rel, m.files.has(rel) ? m.files.get(rel) : null);
        }
        if (edit.sendFullScan) {
          reqChanged = [];
        } else if (edit.changedPaths.length > 0) {
          reqChanged = edit.changedPaths;
        } else if (m.files.has(m.entry)) {
          // noop edit on an existing file
          reqChanged = [m.entry];
        } else {
          const first = m.files.keys().next();
          reqChanged = first.done ? [] : [first.value];
        }
      }

      stepsRun++;
      history.push(`step ${step}: ${stepDesc} changed=${JSON.stringify(reqChanged)}`);

      const beforeSnap = snapshotDir(path.join(incDir, ".bls", "dev", "out"));
      const incResp = await inc.req(reqChanged);
      const afterSnap = snapshotDir(path.join(incDir, ".bls", "dev", "out"));
      const { resp: freshResp, snap: freshSnap } = await runFreshOracle();

      const stepIssues = [];

      if (step === 0 && !incResp.ok && process.env.FUZZ_DEBUG === "1") {
        console.error("STEP0 ERR:", JSON.stringify(incResp.errors, null, 2));
      }
      if (incResp.ok !== freshResp.ok) {
        stepIssues.push(`ok mismatch: inc=${incResp.ok} fresh=${freshResp.ok} incErrs=${JSON.stringify(incResp.errors)} freshErrs=${JSON.stringify(freshResp.errors)}`);
      }
      if (!arraysEqual(incResp.sources, freshResp.sources)) {
        stepIssues.push(`sources mismatch: inc=${JSON.stringify(incResp.sources)} fresh=${JSON.stringify(freshResp.sources)}`);
      }
      if (!arraysEqual(incResp.pages, freshResp.pages)) {
        stepIssues.push(`pages mismatch: inc=${JSON.stringify(incResp.pages)} fresh=${JSON.stringify(freshResp.pages)}`);
      }

      if (!incResp.ok && !freshResp.ok) {
        errSteps++;
        if (!errorsEqual(incResp.errors, freshResp.errors)) {
          stepIssues.push(`errors mismatch:\n  inc=${JSON.stringify(normalizeErrors(incResp.errors))}\n  fresh=${JSON.stringify(normalizeErrors(freshResp.errors))}`);
        }
        const mutDiffs = compareSnapshots(afterSnap, beforeSnap);
        if (mutDiffs.length > 0) {
          stepIssues.push(`output changed on failure: ${mutDiffs.join("; ")}`);
        }
      } else if (incResp.ok && freshResp.ok) {
        okSteps++;
        if (incResp.entry !== freshResp.entry) {
          stepIssues.push(`entry mismatch: inc=${incResp.entry} fresh=${freshResp.entry}`);
        }
        const outDiffs = compareSnapshots(afterSnap, freshSnap);
        if (outDiffs.length > 0) {
          stepIssues.push(`output mismatch vs fresh (${outDiffs.length} diffs): ${outDiffs.slice(0, 5).join("; ")}`);
        }
        // Check written / removed accuracy vs prevGoodSnap
        const expectedWritten = [];
        const expectedRemoved = [];
        for (const [k, buf] of afterSnap.entries()) {
          if (k.endsWith(".map")) continue;
          if (!prevGoodSnap.has(k) || !prevGoodSnap.get(k).equals(buf)) {
            expectedWritten.push(k);
          }
        }
        for (const k of prevGoodSnap.keys()) {
          if (k.endsWith(".map")) continue;
          if (!afterSnap.has(k)) {
            expectedRemoved.push(k);
          }
        }
        expectedWritten.sort();
        expectedRemoved.sort();
        if (!arraysEqual(incResp.written, expectedWritten)) {
          stepIssues.push(`written mismatch: reported=${JSON.stringify(incResp.written)} actual=${JSON.stringify(expectedWritten)}`);
        }
        if (!arraysEqual(incResp.removed, expectedRemoved)) {
          stepIssues.push(`removed mismatch: reported=${JSON.stringify(incResp.removed)} actual=${JSON.stringify(expectedRemoved)}`);
        }
        prevGoodSnap = afterSnap;
      }

      if (stepIssues.length > 0) {
        failures.push({
          seed,
          step,
          entry: m.entry,
          modules: m.files.size,
          stepDesc,
          issues: stepIssues,
          recentHistory: history.slice(-6),
        });
        if (failures.length >= maxFailures) break;
      }
    }

    const code = await inc.close();
    if (code !== 0) {
      failures.push({
        seed,
        step: stepsRun,
        entry: m.entry,
        modules: m.files.size,
        stepDesc: "close",
        issues: [`incremental compiler exited with code ${code}`],
        recentHistory: history.slice(-6),
      });
    }
  } finally {
    inc.kill();
    fs.rmSync(baseDir, { recursive: true, force: true });
  }

  return { seed, stepsRun, okSteps, errSteps, modules: m.files.size, entry: m.entry, failures };
}

// --- CLI ---
function parseArgs(argv) {
  const opts = {
    bls: "",
    seed: 1,
    seeds: 2,
    edits: 30,
    jobs: 1,
    entryMode: "mixed",
    maxFailures: 1,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--bls") opts.bls = argv[++i];
    else if (a === "--seed") opts.seed = Number(argv[++i]);
    else if (a === "--seeds") opts.seeds = Number(argv[++i]);
    else if (a === "--edits") opts.edits = Number(argv[++i]);
    else if (a === "--jobs") opts.jobs = Number(argv[++i]);
    else if (a === "--entry-mode") opts.entryMode = argv[++i];
    else if (a === "--max-failures") opts.maxFailures = Number(argv[++i]);
    else throw new Error(`unknown option: ${a}`);
  }
  if (!opts.bls) throw new Error("missing --bls <path>");
  opts.bls = path.resolve(opts.bls);
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv);
  const t0 = Date.now();
  const seedList = [];
  for (let i = 0; i < opts.seeds; i++) seedList.push(opts.seed + i);

  let nextIdx = 0;
  let totalSteps = 0;
  let totalOk = 0;
  let totalErr = 0;
  const allFailures = [];

  async function worker() {
    while (nextIdx < seedList.length) {
      const s = seedList[nextIdx++];
      const res = await runSeed(opts.bls, s, opts.edits, opts.entryMode, opts.maxFailures);
      totalSteps += res.stepsRun;
      totalOk += res.okSteps;
      totalErr += res.errSteps;
      for (const f of res.failures) allFailures.push(f);
    }
  }

  const workers = [];
  for (let w = 0; w < Math.max(1, opts.jobs); w++) workers.push(worker());
  await Promise.all(workers);

  const ms = Date.now() - t0;
  if (allFailures.length > 0) {
    console.error(`FAIL seeds=${opts.seeds} steps=${totalSteps} ok=${totalOk} err=${totalErr} failures=${allFailures.length} ms=${ms}`);
    for (const f of allFailures.slice(0, 20)) {
      console.error(`--- seed=${f.seed} step=${f.step} entry=${f.entry} mods=${f.modules} (${f.stepDesc}) ---`);
      for (const iss of f.issues) console.error(`  ${iss}`);
      console.error(`  history:\n    ${f.recentHistory.join("\n    ")}`);
    }
    process.exit(1);
  }
  console.log(`ok seeds=${opts.seeds} steps=${totalSteps} ok=${totalOk} err=${totalErr} ms=${ms}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
