#!/usr/bin/env node
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

// ---------------------------------------------------------------------------
// CLI flags
// ---------------------------------------------------------------------------
const args = process.argv.slice(2);
const outputJson = args.includes("--json");
const samplesIdx = args.indexOf("--samples");
const SAMPLES =
  samplesIdx !== -1 && args[samplesIdx + 1]
    ? Math.max(1, Number.parseInt(args[samplesIdx + 1], 10))
    : 7;

const IS_BUN = typeof globalThis.Bun !== "undefined";
const RUNTIME_NAME = IS_BUN ? `bun ${globalThis.Bun.version}` : `node ${process.version}`;

// ---------------------------------------------------------------------------
// Timing helpers
// ---------------------------------------------------------------------------
function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

function measureSync(fn, { warmup = 2, samples = SAMPLES } = {}) {
  for (let i = 0; i < warmup; i++) fn();
  const times = [];
  for (let i = 0; i < samples; i++) {
    const t0 = performance.now();
    fn();
    times.push(performance.now() - t0);
  }
  return {
    medianMs: median(times),
    minMs: Math.min(...times),
    maxMs: Math.max(...times),
    samplesMs: times,
  };
}

async function measureAsync(fn, { warmup = 1, samples = SAMPLES } = {}) {
  for (let i = 0; i < warmup; i++) await fn();
  const times = [];
  for (let i = 0; i < samples; i++) {
    const t0 = performance.now();
    await fn();
    times.push(performance.now() - t0);
  }
  return {
    medianMs: median(times),
    minMs: Math.min(...times),
    maxMs: Math.max(...times),
    samplesMs: times,
  };
}

async function tryImport(specifier) {
  return import(specifier);
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
function makeRuns(count = 1000) {
  const out = new Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = {
      id: i + 1,
      name: `run-${i + 1}`,
      status: i % 5 === 0 ? "failed" : i % 3 === 0 ? "running" : "passed",
      durationMs: 120 + (i % 97) * 13,
      score: Number(((i % 100) / 100).toFixed(4)),
      cached: i % 2 === 0,
      tags: ["ci", i % 2 === 0 ? "fast" : "full", `shard-${i % 4}`],
    };
  }
  return out;
}

const RUNS_1000 = makeRuns(1000);

// ---------------------------------------------------------------------------
// 1. Zero-AST Json_encode / Json_decode vs raw JSON.stringify / JSON.parse
// ---------------------------------------------------------------------------
async function benchJson() {
  const {
    jsonBool,
    jsonF64,
    jsonI32,
    jsonList,
    jsonStr,
    jsonStruct,
    Json_encode,
    Json_decode,
  } = await tryImport("../runtime/json.js");
  const dRun = jsonStruct("Run", [
    ["id", "id", () => jsonI32],
    ["name", "name", () => jsonStr],
    ["status", "status", () => jsonStr],
    ["durationMs", "durationMs", () => jsonI32],
    ["score", "score", () => jsonF64],
    ["cached", "cached", () => jsonBool],
    ["tags", "tags", () => jsonList(jsonStr)],
  ]);
  const dRuns = jsonList(dRun);

  const rawEncoded = JSON.stringify(RUNS_1000);
  const blsEncoded = Json_encode(dRuns, RUNS_1000);

  const rawEncodeRes = measureSync(() => {
    const s = JSON.stringify(RUNS_1000);
    if (!s.length) throw new Error("empty encode");
  });
  const blsEncodeRes = measureSync(() => {
    const s = Json_encode(dRuns, RUNS_1000);
    if (!s.length) throw new Error("empty bls encode");
  });

  const rawDecodeRes = measureSync(() => {
    const v = JSON.parse(rawEncoded);
    if (!v) throw new Error("empty decode");
  });
  const blsDecodeRes = measureSync(() => {
    const v = Json_decode(dRuns, blsEncoded);
    if (v.tag !== 0) throw new Error("empty bls decode");
  });

  const encodeRatio = blsEncodeRes.medianMs / Math.max(rawEncodeRes.medianMs, 1e-6);
  const decodeRatio = blsDecodeRes.medianMs / Math.max(rawDecodeRes.medianMs, 1e-6);

  // Zero-AST path should stay close to native V8/JSC JSON speed (generous CI ceiling)
  const MAX_RATIO = 5.0;
  const pass = encodeRatio <= MAX_RATIO && decodeRatio <= MAX_RATIO;

  return {
    name: "json_zero_ast_1000_runs",
    pass,
    gate: `encodeRatio <= ${MAX_RATIO}x && decodeRatio <= ${MAX_RATIO}x`,
    metrics: {
      encode_bls_ms: Number(blsEncodeRes.medianMs.toFixed(3)),
      encode_raw_ms: Number(rawEncodeRes.medianMs.toFixed(3)),
      encode_ratio: Number(encodeRatio.toFixed(2)),
      decode_bls_ms: Number(blsDecodeRes.medianMs.toFixed(3)),
      decode_raw_ms: Number(rawDecodeRes.medianMs.toFixed(3)),
      decode_ratio: Number(decodeRatio.toFixed(2)),
      payload_bytes: rawEncoded.length,
    },
  };
}

// ---------------------------------------------------------------------------
// 2. Zero-copy DbRow + LRU prepared-statement SQLite vs legacy BsMap+String()
// ---------------------------------------------------------------------------
async function benchSqlite() {
  const { openSqlite, DbValue } = await tryImport("../runtime/db_sqlite.js");
  const db = await openSqlite(":memory:", { wal: false });

  db.exec(`
    CREATE TABLE runs (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      status TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      score REAL NOT NULL
    );
  `);

  db.exec("BEGIN;");
  const insSql = "INSERT INTO runs (id, name, status, duration_ms, score) VALUES (?, ?, ?, ?, ?)";
  for (const r of RUNS_1000) {
    db.execute(insSql, [
      DbValue.Int(BigInt(r.id)),
      DbValue.Text(r.name),
      DbValue.Text(r.status),
      DbValue.Int(BigInt(r.durationMs)),
      DbValue.Float(r.score),
    ]);
  }
  db.exec("COMMIT;");

  const querySql = "SELECT id, name, status, duration_ms, score FROM runs ORDER BY id";
  const queryZeroCopy = () => db.query(querySql, []);

  // Simulated legacy path: allocate a Map per row and coerce every value via String()
  const legacyConvert = (rows) => {
    const out = new Array(rows.length);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const m = new Map();
      if (row && typeof row === "object") {
        for (const [k, v] of Object.entries(row)) {
          m.set(k, v === null || v === undefined ? "" : String(v));
        }
      }
      out[i] = m;
    }
    return out;
  };

  const zeroCopyRes = measureSync(() => {
    const rows = queryZeroCopy();
    if (!rows || rows.length !== 1000) {
      throw new Error(`Expected 1000 rows, got ${rows?.length}`);
    }
  });

  const legacyRes = measureSync(() => {
    const rows = legacyConvert(queryZeroCopy());
    if (rows.length !== 1000) {
      throw new Error(`Expected 1000 legacy rows, got ${rows.length}`);
    }
  });

  if (typeof db.close === "function") db.close();

  const speedup = legacyRes.medianMs / Math.max(zeroCopyRes.medianMs, 1e-6);
  const pass = speedup >= 1.1;

  return {
    name: "sqlite_zerocopy_lru_1000_rows",
    pass,
    gate: "speedup >= 1.1x vs legacy BsMap+String()",
    metrics: {
      zerocopy_ms: Number(zeroCopyRes.medianMs.toFixed(3)),
      legacy_map_string_ms: Number(legacyRes.medianMs.toFixed(3)),
      speedup: Number(speedup.toFixed(2)),
      rows: 1000,
    },
  };
}

// ---------------------------------------------------------------------------
// 3. Radix router matching on 100 static + param + catch-all routes
// ---------------------------------------------------------------------------
async function benchRouter() {
  const { compileRoutes, matchRoute } = await tryImport("../runtime/router.js");
  const defs = [];
  for (let i = 0; i < 70; i++) defs.push({ id: `s${i}`, pattern: `/api/v1/resource-${i}/list` });
  for (let i = 0; i < 25; i++) defs.push({ id: `p${i}`, pattern: `/api/v1/projects/:projectId/items-${i}/:itemId` });
  for (let i = 0; i < 5; i++) defs.push({ id: `c${i}`, pattern: `/assets/bucket-${i}/*path` });
  const tree = compileRoutes(defs);

  const probePaths = [
    "/api/v1/resource-0/list",
    "/api/v1/resource-34/list",
    "/api/v1/resource-69/list",
    "/api/v1/projects/acme/items-12/42",
    "/api/v1/projects/core/items-24/99",
    "/assets/bucket-3/js/app/chunk.main.js",
  ];

  const ITERS_PER_SAMPLE = 50_000;
  const res = measureSync(() => {
    let hits = 0;
    for (let i = 0; i < ITERS_PER_SAMPLE; i++) {
      const m = matchRoute(tree, probePaths[i % probePaths.length]);
      if (m) hits++;
    }
    if (hits !== ITERS_PER_SAMPLE) {
      throw new Error(`Expected ${ITERS_PER_SAMPLE} route hits, got ${hits}`);
    }
  });

  const matchesPerSec = (ITERS_PER_SAMPLE / res.medianMs) * 1000;
  const MIN_MATCHES_PER_SEC = 200_000;
  const pass = matchesPerSec > MIN_MATCHES_PER_SEC;

  return {
    name: "router_radix_100_routes",
    pass,
    gate: `matches_per_sec > ${MIN_MATCHES_PER_SEC}`,
    metrics: {
      median_ms_per_50k: Number(res.medianMs.toFixed(3)),
      matches_per_sec: Math.round(matchesPerSec),
      routes_total: 100,
    },
  };
}

// ---------------------------------------------------------------------------
// 4. Lazy Headers + HTTP JSON request/response on ephemeral local server
// ---------------------------------------------------------------------------
async function benchHttp() {
  const { Headers_get, Response_text } = await tryImport("../runtime/http.js");
  const { serveNode } = await tryImport("../runtime/server_http.js");

  const payloadStr = JSON.stringify({ ok: true, count: 50, items: RUNS_1000.slice(0, 50) });
  const server = await serveNode({
    hostname: "127.0.0.1",
    port: 0,
    signals: false,
    async fetch(req) {
      Headers_get(req.headers, "accept");
      return Response_text(200, payloadStr);
    },
  });

  const port = server.port;
  assert.ok(port, "Ephemeral HTTP server did not expose a bound port");
  const url = `http://127.0.0.1:${port}/api/runs`;

  const REQUESTS_PER_SAMPLE = 50;
  try {
    const res = await measureAsync(async () => {
      for (let i = 0; i < REQUESTS_PER_SAMPLE; i++) {
        const r = await fetch(url, { headers: { accept: "application/json" } });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const body = await r.json();
        if (!body.ok) throw new Error("unexpected JSON payload");
      }
    });

    const reqPerSec = (REQUESTS_PER_SAMPLE / res.medianMs) * 1000;
    const MIN_REQ_PER_SEC = 200;
    const pass = reqPerSec >= MIN_REQ_PER_SEC;

    return {
      name: "http_lazy_headers_json_loopback",
      pass,
      gate: `req_per_sec >= ${MIN_REQ_PER_SEC}`,
      metrics: {
        median_ms_per_50_req: Number(res.medianMs.toFixed(3)),
        req_per_sec: Math.round(reqPerSec),
      },
    };
  } finally {
    await server.close();
  }
}

// ---------------------------------------------------------------------------
// 5. Buffered renderToStringAsync vs renderToStream on a 200-row table view
// ---------------------------------------------------------------------------
async function benchHtmlStreaming() {
  const { renderToStringAsync, renderToStream, textOut } = await tryImport("../runtime/html.js");
  const { serverServices } = await tryImport("../runtime/server_core.js");
  const ctx = serverServices();
  const rows = RUNS_1000.slice(0, 200);
  const TableView = () => (out) => {
    out.push("<table><thead><tr><th>ID</th><th>Name</th><th>Status</th><th>Duration</th><th>Score</th></tr></thead><tbody>");
    for (const r of rows) {
      out.push(`<tr><td>${r.id}</td><td>${textOut(r.name)}</td><td>${textOut(r.status)}</td><td>${r.durationMs}</td><td>${r.score}</td></tr>`);
    }
    out.push("</tbody></table>");
  };

  const bufferedRes = await measureAsync(async () => {
    const html = await renderToStringAsync(TableView, ctx);
    if (!html || html.length < 1000) throw new Error("unexpected buffered HTML output");
  });

  const streamRes = await measureAsync(async () => {
    const stream = renderToStream(TableView, ctx);
    let totalBytes = 0;
    const reader = stream.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value?.byteLength ?? value?.length ?? 0;
    }
    if (totalBytes < 1000) throw new Error("unexpected streamed HTML byte count");
  });

  const pass = bufferedRes.medianMs < 50 && streamRes.medianMs < 50;

  return {
    name: "html_render_200_row_table",
    pass,
    gate: "buffered_ms < 50 && stream_ms < 50",
    metrics: {
      buffered_ms: Number(bufferedRes.medianMs.toFixed(3)),
      stream_ms: Number(streamRes.medianMs.toFixed(3)),
      rows: 200,
    },
  };
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------
async function main() {
  const suites = [
    benchJson,
    benchSqlite,
    benchRouter,
    benchHttp,
    benchHtmlStreaming,
  ];

  const results = [];
  for (const suite of suites) {
    try {
      results.push(await suite());
    } catch (err) {
      results.push({
        name: suite.name,
        pass: false,
        gate: "runtime execution",
        error: err instanceof Error ? err.message : String(err),
        metrics: {},
      });
    }
  }

  const allPassed = results.every((r) => r.pass);

  if (outputJson) {
    console.log(
      JSON.stringify(
        {
          runtime: RUNTIME_NAME,
          samples: SAMPLES,
          pass: allPassed,
          results,
        },
        null,
        2
      )
    );
  } else {
    console.log(`BloodScript Full-Stack Benchmark (${RUNTIME_NAME}, samples=${SAMPLES})`);
    for (const r of results) {
      const status = r.pass ? "PASS" : "FAIL";
      console.log(`  [${status}] ${r.name}  (gate: ${r.gate})`);
      if (r.error) {
        console.log(`         error: ${r.error}`);
      } else {
        const kv = Object.entries(r.metrics)
          .map(([k, v]) => `${k}=${v}`)
          .join("  ");
        console.log(`         ${kv}`);
      }
    }
  }

  if (!allPassed) {
    process.exitCode = 1;
  }
}

await main();
