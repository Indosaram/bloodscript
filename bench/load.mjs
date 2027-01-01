#!/usr/bin/env node
/**
 * BloodScript Backend Runtime — Concurrent Load & Latency Benchmark Suite
 * Zero external dependencies. Runs on Node 22+ and Bun 1.4+.
 *
 * Usage:
 *   node bench/load.mjs [--json] [--quick] [--only http|sqlite|ws] [--duration-ms 2000] [--requests N]
 */

import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir, cpus, platform, arch } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";

import { compileRoutes, matchRoute } from "../runtime/router.js";
import { Headers_get, Response_text } from "../runtime/http.js";
import { Json_encode, jsonBool, jsonI32, jsonStr, jsonStruct } from "../runtime/json.js";
import * as serverHttp from "../runtime/server_http.js";
import { createServerService } from "../runtime/http_server.js";
import { openSqlite, DbValue } from "../runtime/db_sqlite.js";
import {
  WebSocket_upgrade,
  WsSocket_send,
  WsSocket_on_message,
} from "../runtime/realtime.js";

const { serveNode, serveBun } = serverHttp;
const IS_BUN = typeof globalThis.Bun !== "undefined";

const dApiReply = jsonStruct("ApiReply", [
  ["ok", "ok", () => jsonBool],
  ["resource", "resource", () => jsonStr],
  ["action", "action", () => jsonStr],
  ["id", "id", () => jsonStr],
  ["reqId", "reqId", () => jsonStr],
]);

const dItemReply = jsonStruct("ItemReply", [
  ["ok", "ok", () => jsonBool],
  ["id", "id", () => jsonI32],
  ["count", "count", () => jsonI32],
]);

function parseArgs(argv) {
  const opts = { json: false, quick: false, only: null, durationMs: null, requests: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") opts.json = true;
    else if (arg === "--quick") opts.quick = true;
    else if (arg === "--only") opts.only = argv[++i] ?? null;
    else if (arg.startsWith("--only=")) opts.only = arg.slice("--only=".length);
    else if (arg === "--duration-ms") opts.durationMs = Number(argv[++i]);
    else if (arg.startsWith("--duration-ms=")) opts.durationMs = Number(arg.slice("--duration-ms=".length));
    else if (arg === "--requests") opts.requests = Number(argv[++i]);
    else if (arg.startsWith("--requests=")) opts.requests = Number(arg.slice("--requests=".length));
    else throw new Error(`Unknown CLI argument: ${arg}`);
  }
  if (opts.only !== null && !["http", "sqlite", "ws"].includes(opts.only)) {
    throw new Error(`Invalid --only value "${opts.only}". Expected: http | sqlite | ws`);
  }
  if (opts.durationMs === null && opts.requests === null) {
    opts.durationMs = opts.quick ? 500 : 1500;
  }
  return opts;
}

function hrNowNs() { return process.hrtime.bigint(); }
function nsToMs(ns) { return Number(ns) / 1e6; }
function nsToUs(ns) { return Number(ns) / 1e3; }

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarizeSamples(samples) {
  if (samples.length === 0) return { count: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 };
  const sorted = Float64Array.from(samples).sort();
  let sum = 0;
  for (let i = 0; i < sorted.length; i++) sum += sorted[i];
  return {
    count: sorted.length,
    min: sorted[0],
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted[sorted.length - 1],
    mean: sum / sorted.length,
  };
}

function round(val, decimals = 2) {
  const f = 10 ** decimals;
  return Math.round(val * f) / f;
}

function renderTable(headers, rows, rightAlign = new Set()) {
  const widths = headers.map((h, i) => {
    let w = String(h).length;
    for (const row of rows) w = Math.max(w, String(row[i] ?? "").length);
    return w;
  });
  const sep = "+" + widths.map((w) => "-".repeat(w + 2)).join("+") + "+";
  const fmtRow = (cells) =>
    "|" +
    cells
      .map((cell, i) => {
        const s = String(cell ?? "");
        const pad = " ".repeat(widths[i] - s.length);
        return rightAlign.has(i) ? ` ${pad}${s} ` : ` ${s}${pad} `;
      })
      .join("|") +
    "|";
  return [sep, fmtRow(headers), sep, ...rows.map(fmtRow), sep].join("\n");
}

function unwrapOption(val) {
  if (val && typeof val === "object" && "tag" in val) return val.tag === 1 ? val._0 : null;
  return val ?? null;
}

function extractRequestPath(req) {
  if (req?.url && typeof req.url === "object" && typeof req.url.pathname === "string") {
    return req.url.pathname;
  }
  if (typeof req?.url === "string") {
    const qIdx = req.url.indexOf("?");
    const raw = qIdx === -1 ? req.url : req.url.slice(0, qIdx);
    return raw.startsWith("http") ? new URL(raw).pathname : raw;
  }
  return "/";
}

function startEventLoopMonitor(intervalMs = 10) {
  const drifts = [];
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    drifts.push(Math.max(0, now - last - intervalMs));
    last = now;
  }, intervalMs);
  return {
    stop() {
      clearInterval(timer);
      const stats = summarizeSamples(drifts);
      return {
        samples: stats.count,
        p50_ms: round(stats.p50, 2),
        p95_ms: round(stats.p95, 2),
        p99_ms: round(stats.p99, 2),
        max_ms: round(stats.max, 2),
      };
    },
  };
}

function sendKeepAliveRequest(agent, port, path, headers) {
  return new Promise((resolve, reject) => {
    const startNs = hrNowNs();
    const req = http.request(
      { hostname: "127.0.0.1", port, path, method: "GET", agent, headers },
      (res) => {
        res.on("data", () => {});
        res.on("end", () => {
          resolve({ statusCode: res.statusCode ?? 0, latencyMs: nsToMs(hrNowNs() - startNs) });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function runHttpLoad({ port, paths, concurrency, durationMs, requests, warmup = false }) {
  const agent = new http.Agent({
    keepAlive: true,
    maxSockets: concurrency,
    maxFreeSockets: concurrency,
    keepAliveMsecs: 30_000,
  });

  const latenciesMs = [];
  let errors = 0;
  let completed = 0;
  let issued = 0;
  const endTime = durationMs ? performance.now() + durationMs : Infinity;
  const maxRequests = requests ?? Infinity;
  const startWallNs = hrNowNs();

  try {
    const workers = Array.from({ length: concurrency }, (_, workerIdx) =>
      (async () => {
        let seq = workerIdx;
        while (true) {
          if (issued >= maxRequests) break;
          if (performance.now() >= endTime) break;
          const idx = issued++;
          const path = paths[seq % paths.length];
          seq++;
          try {
            const { statusCode, latencyMs } = await sendKeepAliveRequest(agent, port, path, {
              "x-request-id": `req-${workerIdx}-${idx}`,
            });
            if (statusCode >= 200 && statusCode < 300) {
              if (!warmup) latenciesMs.push(latencyMs);
              completed++;
            } else {
              errors++;
            }
          } catch {
            errors++;
          }
        }
      })(),
    );
    await Promise.all(workers);
  } finally {
    agent.destroy();
  }

  const elapsedSec = Math.max(1e-9, nsToMs(hrNowNs() - startWallNs) / 1000);
  const stats = summarizeSamples(latenciesMs);
  return {
    concurrency,
    requests: completed,
    rps: round(completed / elapsedSec, 1),
    p50_ms: round(stats.p50, 3),
    p95_ms: round(stats.p95, 3),
    p99_ms: round(stats.p99, 3),
    max_ms: round(stats.max, 3),
    errors,
  };
}

function buildFiftyRouteApi() {
  const resources = [
    "users", "orgs", "projects", "tasks", "invoices",
    "orders", "products", "sessions", "webhooks", "metrics",
  ];
  const routeDefs = [];
  const samplePaths = [];

  for (let i = 0; i < resources.length; i++) {
    const r = resources[i];
    const base = `/api/v1/${r}`;
    routeDefs.push(
      { id: `${r}-list`, pattern: base, resource: r, action: "list" },
      { id: `${r}-stats`, pattern: `${base}/stats`, resource: r, action: "stats" },
      { id: `${r}-get`, pattern: `${base}/:id`, resource: r, action: "get" },
      { id: `${r}-sub`, pattern: `${base}/:id/details/:subId`, resource: r, action: "detail" },
      { id: `${r}-all`, pattern: `${base}/files/*rest`, resource: r, action: "files" },
    );
    samplePaths.push(base, `${base}/${100 + i}`, `${base}/${100 + i}/details/${i + 1}`);
  }

  const compiled = compileRoutes(routeDefs);

  function handleRequest(req) {
    const path = extractRequestPath(req);
    const reqId = unwrapOption(Headers_get(req.headers, "x-request-id")) ?? "none";
    const matched = matchRoute(compiled, path);
    if (!matched) {
      return Response_text(404, Json_encode(dApiReply, { ok: false, resource: "none", action: "404", id: "", reqId }));
    }
    const r = matched.route;
    const id = matched.params?.id ?? "0";
    return Response_text(200, Json_encode(dApiReply, { ok: true, resource: r.resource, action: r.action, id, reqId }));
  }

  return { handleRequest, samplePaths, routeCount: routeDefs.length };
}

async function startServerService(handleRequest) {
  let info;
  let resolveListening;
  const listening = new Promise((r) => { resolveListening = r; });
  const service = createServerService({
    quiet: true,
    onListening: (i) => { info = i; resolveListening(); },
  });
  const servePromise = service.serve(
    {},
    async (_ctx, req) => handleRequest(req),
    { tag: 1, _0: { port: { tag: 1, _0: 0 }, host: "127.0.0.1" } },
  );
  await listening;
  return {
    port: info.port,
    async close() {
      info.close();
      await servePromise.catch(() => {});
    },
  };
}

async function runHttpSuite(opts) {
  const { handleRequest, samplePaths, routeCount } = buildFiftyRouteApi();
  const concurrencies = [1, 16, 64];
  const warmupReqs = opts.quick ? 40 : 120;

  const targets = [
    {
      name: "serveNode",
      start: () => serveNode({ hostname: "127.0.0.1", port: 0, signals: false, fetch: (req) => handleRequest(req) }),
    },
    {
      name: "createServerService",
      start: () => startServerService(handleRequest),
    },
  ];
  if (IS_BUN && typeof serveBun === "function") {
    targets.push({
      name: "serveBun",
      start: () => serveBun({ hostname: "127.0.0.1", port: 0, signals: false, fetch: (req) => handleRequest(req) }),
    });
  }

  const results = [];
  for (const target of targets) {
    const server = await target.start();
    try {
      await runHttpLoad({ port: server.port, paths: samplePaths, concurrency: 8, requests: warmupReqs, warmup: true });
      const levels = [];
      for (const concurrency of concurrencies) {
        levels.push(
          await runHttpLoad({
            port: server.port,
            paths: samplePaths,
            concurrency,
            durationMs: opts.requests ? null : opts.durationMs,
            requests: opts.requests,
          }),
        );
      }
      results.push({ server: target.name, routes: routeCount, levels });
    } finally {
      await server.close();
    }
  }

  const totalErrors = results.reduce((acc, t) => acc + t.levels.reduce((s, l) => s + l.errors, 0), 0);
  return { passed: totalErrors === 0, total_errors: totalErrors, targets: results };
}

async function seedSqliteDatabase(dbPath, rowCount = 10_000) {
  const db = await openSqlite(dbPath, { wal: true, readerPoolSize: 1 });
  try {
    await db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE items (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        category TEXT NOT NULL,
        score REAL NOT NULL
      );
      CREATE INDEX idx_items_score_cat ON items (score, category);
    `);

    const categories = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta", "theta"];
    const batchSize = 500;
    await db.exec("BEGIN IMMEDIATE;");
    for (let start = 1; start <= rowCount; start += batchSize) {
      const end = Math.min(rowCount, start + batchSize - 1);
      const values = [];
      for (let i = start; i <= end; i++) {
        const cat = categories[i % categories.length];
        const score = ((i * 37) % 1000) / 10;
        values.push(`(${i}, 'item_${i}', '${cat}', ${score.toFixed(1)})`);
      }
      await db.exec(`INSERT INTO items (id, name, category, score) VALUES ${values.join(",")};`);
    }
    await db.exec("COMMIT;");
  } finally {
    await db.close();
  }
}

function spawnWriteLockerProcess(dbPath, holdMs = 40, intervalMs = 60) {
  const sleepBetweenMs = Math.max(1, intervalMs - holdMs);
  const childCode = `
    const isBun = typeof globalThis.Bun !== "undefined";
    const dbPath = process.env.BS_DB_PATH;
    const holdMs = Number(process.env.BS_HOLD_MS || 40);
    const gapMs = Number(process.env.BS_GAP_MS || 20);
    let running = true;
    process.on("SIGTERM", () => { running = false; });
    process.on("SIGINT", () => { running = false; });
    const db = isBun
      ? new (await import("bun:sqlite")).Database(dbPath)
      : new (await import("node:sqlite")).DatabaseSync(dbPath);
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    process.stdout.write("READY\\n");
    let tick = 0;
    while (running) {
      try {
        db.exec("BEGIN IMMEDIATE;");
        db.exec("UPDATE items SET score = " + (((tick % 100) + 0.5).toFixed(1)) + " WHERE id = 1;");
        await sleep(holdMs);
        db.exec("COMMIT;");
        tick++;
      } catch {
        try { db.exec("ROLLBACK;"); } catch {}
      }
      if (running) await sleep(gapMs);
    }
    try { db.close(); } catch {}
    process.exit(0);
  `;
  const args = IS_BUN ? ["-e", childCode] : ["--no-warnings", "--input-type=module", "-e", childCode];
  const child = spawn(process.execPath, args, {
    env: { ...process.env, BS_DB_PATH: dbPath, BS_HOLD_MS: String(holdMs), BS_GAP_MS: String(sleepBetweenMs) },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const ready = new Promise((resolve, reject) => {
    let stdoutBuf = "";
    let stderrBuf = "";
    const timer = setTimeout(() => reject(new Error(`Write locker timed out: ${stderrBuf}`)), 10_000);
    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString();
      if (stdoutBuf.includes("READY")) { clearTimeout(timer); resolve(); }
    });
    child.stderr.on("data", (chunk) => { stderrBuf += chunk.toString(); });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
    child.on("exit", (code) => {
      if (!stdoutBuf.includes("READY")) { clearTimeout(timer); reject(new Error(`Exited early (${code}): ${stderrBuf}`)); }
    });
  });

  async function stop() {
    if (child.exitCode !== null || child.killed) return;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGTERM");
    const forceTimer = setTimeout(() => { if (child.exitCode === null) child.kill("SIGKILL"); }, 2000);
    await exited;
    clearTimeout(forceTimer);
  }

  return { child, ready, stop };
}

async function runSqliteSuite(opts) {
  const tempDir = mkdtempSync(join(tmpdir(), "bloodscript-bench-"));
  const dbPath = join(tempDir, "bench.sqlite");
  const rowCount = 10_000;

  try {
    await seedSqliteDatabase(dbPath, rowCount);

    // 2a: Raw Worker IPC Round-Trip Latency (microseconds)
    const ipcIterations = opts.quick ? 300 : 1000;
    const ipcLatenciesUs = [];
    const db2a = await openSqlite(dbPath, { wal: true, readerPoolSize: 1 });
    try {
      for (let i = 1; i <= 25; i++) {
        await db2a.query("SELECT id, name, score FROM items WHERE id = ?", [DbValue.Int(BigInt(i))]);
      }
      for (let i = 1; i <= ipcIterations; i++) {
        const id = ((i * 97) % rowCount) + 1;
        const t0 = hrNowNs();
        await db2a.query("SELECT id, name, score FROM items WHERE id = ?", [DbValue.Int(BigInt(id))]);
        ipcLatenciesUs.push(nsToUs(hrNowNs() - t0));
      }
    } finally {
      await db2a.close();
    }
    const ipcStats = summarizeSamples(ipcLatenciesUs);
    const part2a = {
      iterations: ipcIterations,
      p50_us: round(ipcStats.p50, 1),
      p95_us: round(ipcStats.p95, 1),
      p99_us: round(ipcStats.p99, 1),
      max_us: round(ipcStats.max, 1),
    };

    // 2b: Multi-Reader WAL Pool Scaling (readerPoolSize 1 vs 4)
    const burstSize = opts.quick ? 16 : 32;
    const rounds = opts.quick ? 2 : 3;
    const aggSql = "SELECT category, COUNT(*), AVG(score) FROM items WHERE score > ? GROUP BY category";

    async function benchReaderPool(readerPoolSize) {
      const db = await openSqlite(dbPath, { wal: true, readerPoolSize, eagerReaders: true });
      const latenciesMs = [];
      let totalQueries = 0;
      try {
        await Promise.all(
          Array.from({ length: readerPoolSize }, (_, i) => db.query(aggSql, [DbValue.Float(10 + i)])),
        );
        const wallStart = hrNowNs();
        for (let r = 0; r < rounds; r++) {
          await Promise.all(
            Array.from({ length: burstSize }, (_, j) =>
              (async () => {
                const threshold = ((r * burstSize + j) % 50) + 10;
                const t0 = hrNowNs();
                await db.query(aggSql, [DbValue.Float(threshold)]);
                latenciesMs.push(nsToMs(hrNowNs() - t0));
                totalQueries++;
              })(),
            ),
          );
        }
        const elapsedSec = Math.max(1e-9, nsToMs(hrNowNs() - wallStart) / 1000);
        const stats = summarizeSamples(latenciesMs);
        return {
          qps: round(totalQueries / elapsedSec, 1),
          p50_ms: round(stats.p50, 2),
          p95_ms: round(stats.p95, 2),
          p99_ms: round(stats.p99, 2),
          queries: totalQueries,
        };
      } finally {
        await db.close();
      }
    }

    const pool1 = await benchReaderPool(1);
    const pool4 = await benchReaderPool(4);
    const part2b = {
      burst_size: burstSize,
      rounds,
      qps_1: pool1.qps,
      qps_4: pool4.qps,
      speedup: round(pool4.qps / Math.max(0.001, pool1.qps), 2),
      p99_1_ms: pool1.p99_ms,
      p99_4_ms: pool4.p99_ms,
    };

    // 2c: HTTP Intake + Multi-Reader WAL Under Cross-Process Write Lock
    const locker = spawnWriteLockerProcess(dbPath, 40, 60);
    const db2c = await openSqlite(dbPath, { wal: true, readerPoolSize: 4, eagerReaders: true });
    let server2c = null;
    let loopMonitor = null;
    let part2c = null;

    try {
      await locker.ready;
      server2c = await serveNode({
        hostname: "127.0.0.1",
        port: 0,
        signals: false,
        async fetch(req) {
          const path = extractRequestPath(req);
          const idMatch = path.match(/\/items\/(\d+)$/);
          const id = idMatch ? Number(idMatch[1]) : 1;
          const rows = await db2c.query("SELECT id, name, category, score FROM items WHERE id = ?", [
            DbValue.Int(BigInt(id)),
          ]);
          return Response_text(200, Json_encode(dItemReply, { ok: true, id, count: rows.length }));
        },
      });

      const paths2c = Array.from({ length: 32 }, (_, i) => `/items/${(i * 137) % rowCount + 1}`);
      loopMonitor = startEventLoopMonitor(10);
      const load2c = await runHttpLoad({
        port: server2c.port,
        paths: paths2c,
        concurrency: 16,
        durationMs: opts.quick ? 800 : 2000,
      });
      const loopLag = loopMonitor.stop();
      loopMonitor = null;

      part2c = {
        concurrency: 16,
        requests: load2c.requests,
        rps: load2c.rps,
        p50_ms: load2c.p50_ms,
        p95_ms: load2c.p95_ms,
        p99_ms: load2c.p99_ms,
        errors: load2c.errors,
        event_loop_lag_p95_ms: loopLag.p95_ms,
        event_loop_lag_max_ms: loopLag.max_ms,
        passed: loopLag.max_ms < 50 && load2c.errors === 0,
      };
    } finally {
      if (loopMonitor) loopMonitor.stop();
      if (server2c) await server2c.close();
      await locker.stop();
      await db2c.close();
    }

    return { passed: part2c.passed, ipc_latency: part2a, wal_scaling: part2b, under_write_lock: part2c };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

async function runWsSuite(opts) {
  if (typeof globalThis.WebSocket !== "function") {
    throw new Error("globalThis.WebSocket is not available");
  }
  const concurrency = 8;
  const msgsPerClient = opts.quick ? 50 : 250;
  const totalExpected = concurrency * msgsPerClient;
  const latenciesMs = [];
  let errors = 0;

  const server = await serveNode({
    hostname: "127.0.0.1",
    port: 0,
    signals: false,
    fetch(req, ctx) {
      return WebSocket_upgrade(ctx, req, (c, ws) => {
        WsSocket_on_message(c, ws, (_ctx, msg) => {
          WsSocket_send(ws, msg);
        });
      });
    },
  });

  const sockets = [];
  try {
    const wsUrl = `ws://127.0.0.1:${server.port}/ws`;
    await Promise.all(
      Array.from({ length: concurrency }, () =>
        new Promise((resolve, reject) => {
          const ws = new globalThis.WebSocket(wsUrl);
          sockets.push(ws);
          const cleanup = () => { ws.removeEventListener("open", onOpen); ws.removeEventListener("error", onError); };
          const onOpen = () => { cleanup(); resolve(); };
          const onError = (err) => { cleanup(); reject(err instanceof Error ? err : new Error("WS connect failed")); };
          ws.addEventListener("open", onOpen);
          ws.addEventListener("error", onError);
        }),
      ),
    );

    const startWallNs = hrNowNs();
    await Promise.all(
      sockets.map((ws, clientId) =>
        (async () => {
          for (let seq = 0; seq < msgsPerClient; seq++) {
            const payload = `{"cid":${clientId},"seq":${seq},"kind":"ping"}`;
            const t0 = hrNowNs();
            try {
              const echoed = await new Promise((resolve, reject) => {
                const timer = setTimeout(() => { cleanup(); reject(new Error("WS echo timeout")); }, 5000);
                const cleanup = () => {
                  clearTimeout(timer);
                  ws.removeEventListener("message", onMessage);
                  ws.removeEventListener("error", onError);
                  ws.removeEventListener("close", onClose);
                };
                const onMessage = (ev) => { cleanup(); resolve(String(ev.data)); };
                const onError = () => { cleanup(); reject(new Error("WS error")); };
                const onClose = () => { cleanup(); reject(new Error("WS closed")); };
                ws.addEventListener("message", onMessage);
                ws.addEventListener("error", onError);
                ws.addEventListener("close", onClose);
                ws.send(payload);
              });
              if (echoed !== payload) errors++;
              else latenciesMs.push(nsToMs(hrNowNs() - t0));
            } catch {
              errors++;
            }
          }
        })(),
      ),
    );

    const elapsedSec = Math.max(1e-9, nsToMs(hrNowNs() - startWallNs) / 1000);
    const stats = summarizeSamples(latenciesMs);
    return {
      passed: errors === 0 && latenciesMs.length === totalExpected,
      clients: concurrency,
      messages_per_client: msgsPerClient,
      total_round_trips: latenciesMs.length,
      msg_per_sec: round(latenciesMs.length / elapsedSec, 1),
      p50_ms: round(stats.p50, 3),
      p95_ms: round(stats.p95, 3),
      p99_ms: round(stats.p99, 3),
      max_ms: round(stats.max, 3),
      errors,
    };
  } finally {
    await Promise.allSettled(
      sockets.map(
        (ws) =>
          new Promise((resolve) => {
            if (ws.readyState === globalThis.WebSocket.CLOSED) return resolve();
            const timer = setTimeout(resolve, 500);
            ws.addEventListener("close", () => { clearTimeout(timer); resolve(); }, { once: true });
            try { ws.close(); } catch { clearTimeout(timer); resolve(); }
          }),
      ),
    );
    await server.close();
  }
}

function printHumanReport(report) {
  const { meta, suites } = report;
  console.log(
    `BloodScript Concurrent Load & Latency Benchmark | ${meta.runtime} ${meta.runtime_version} | ${meta.platform}/${meta.arch} (${meta.cpus} CPUs) | mode=${meta.quick ? "quick" : "full"}`,
  );
  console.log("");

  if (suites.http) {
    console.log("Suite 1: Concurrent HTTP Server Load (50-Route Radix Router + Zero-AST JSON API)");
    const rows = [];
    for (const target of suites.http.targets) {
      for (const lvl of target.levels) {
        rows.push([
          target.server, lvl.concurrency, lvl.requests, lvl.rps.toFixed(1),
          lvl.p50_ms.toFixed(3), lvl.p95_ms.toFixed(3), lvl.p99_ms.toFixed(3), lvl.max_ms.toFixed(3), lvl.errors,
        ]);
      }
    }
    console.log(renderTable(["Server", "Conc", "Reqs", "RPS", "p50 (ms)", "p95 (ms)", "p99 (ms)", "max (ms)", "Errors"], rows, new Set([1, 2, 3, 4, 5, 6, 7, 8])));
    console.log("");
  }

  if (suites.sqlite) {
    console.log("Suite 2a: SQLite Worker IPC Round-Trip Latency (microseconds)");
    const s2a = suites.sqlite.ipc_latency;
    console.log(renderTable(["Iterations", "p50 (us)", "p95 (us)", "p99 (us)", "max (us)"], [[s2a.iterations, s2a.p50_us.toFixed(1), s2a.p95_us.toFixed(1), s2a.p99_us.toFixed(1), s2a.max_us.toFixed(1)]], new Set([0, 1, 2, 3, 4])));
    console.log("");

    console.log("Suite 2b: Multi-Reader WAL Pool Scaling (readerPoolSize 1 vs 4)");
    const s2b = suites.sqlite.wal_scaling;
    console.log(renderTable(["Burst x Rounds", "QPS (1)", "QPS (4)", "Speedup", "p99 1 (ms)", "p99 4 (ms)"], [[`${s2b.burst_size} x ${s2b.rounds}`, s2b.qps_1.toFixed(1), s2b.qps_4.toFixed(1), `${s2b.speedup.toFixed(2)}x`, s2b.p99_1_ms.toFixed(2), s2b.p99_4_ms.toFixed(2)]], new Set([1, 2, 3, 4, 5])));
    console.log("");

    console.log("Suite 2c: HTTP + Multi-Reader WAL Under Cross-Process 40ms/60ms Write Lock");
    const s2c = suites.sqlite.under_write_lock;
    console.log(renderTable(["Conc", "Reqs", "RPS", "p50 (ms)", "p95 (ms)", "p99 (ms)", "EL Lag Max (ms)", "Errors", "Status"], [[s2c.concurrency, s2c.requests, s2c.rps.toFixed(1), s2c.p50_ms.toFixed(3), s2c.p95_ms.toFixed(3), s2c.p99_ms.toFixed(3), s2c.event_loop_lag_max_ms.toFixed(2), s2c.errors, s2c.passed ? "PASS" : "FAIL"]], new Set([0, 1, 2, 3, 4, 5, 6, 7])));
    console.log("");
  }

  if (suites.ws) {
    console.log("Suite 3: Bidirectional WebSocket Server Throughput");
    const w = suites.ws;
    console.log(renderTable(["Clients", "Round-Trips", "msg/s", "p50 (ms)", "p95 (ms)", "p99 (ms)", "max (ms)", "Errors"], [[w.clients, w.total_round_trips, w.msg_per_sec.toFixed(1), w.p50_ms.toFixed(3), w.p95_ms.toFixed(3), w.p99_ms.toFixed(3), w.max_ms.toFixed(3), w.errors]], new Set([0, 1, 2, 3, 4, 5, 6, 7])));
    console.log("");
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const report = {
    meta: {
      timestamp: new Date().toISOString(),
      runtime: IS_BUN ? "bun" : "node",
      runtime_version: IS_BUN ? globalThis.Bun.version : process.versions.node,
      platform: platform(),
      arch: arch(),
      cpus: cpus().length,
      quick: opts.quick,
      only: opts.only,
    },
    suites: {},
    passed: true,
  };

  if (opts.only === null || opts.only === "http") {
    report.suites.http = await runHttpSuite(opts);
    if (!report.suites.http.passed) report.passed = false;
  }
  if (opts.only === null || opts.only === "sqlite") {
    report.suites.sqlite = await runSqliteSuite(opts);
    if (!report.suites.sqlite.passed) report.passed = false;
  }
  if (opts.only === null || opts.only === "ws") {
    report.suites.ws = await runWsSuite(opts);
    if (!report.suites.ws.passed) report.passed = false;
  }

  if (opts.json) process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  else printHumanReport(report);

  process.exitCode = report.passed ? 0 : 1;
}

main().catch((err) => {
  console.error(err?.stack ?? String(err));
  process.exitCode = 1;
});
