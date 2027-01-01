#!/usr/bin/env node
/**
 * Live Database E2E Integration & Stress Verification for BloodScript.
 *
 * Exercises:
 *   1. Real ephemeral PostgreSQL 16 (initdb + pg_ctl + postgres) via `pg` + `runtime/db_postgres.js`
 *   2. Real local Cloudflare Workers `workerd` D1 via `miniflare` + `runtime/db_d1.js`
 *
 * Usage:
 *   node bench/live_db_e2e.mjs [--only postgres|d1]
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Fail } from "../runtime/core.js";
import {
  DbRow_bool,
  DbRow_bytes,
  DbRow_f64,
  DbRow_i32,
  DbRow_i64,
  DbRow_opt_bool,
  DbRow_opt_bytes,
  DbRow_opt_f64,
  DbRow_opt_i32,
  DbRow_opt_i64,
  DbRow_opt_str,
  DbRow_str,
  DbValue,
  migrateDb,
} from "../runtime/db_sqlite.js";
import { connectPostgres, wrapPostgresPool } from "../runtime/db_postgres.js";
import { d1Adapter } from "../runtime/db_d1.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, "..");

function parseArgs(argv) {
  let only = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--only") only = argv[++i];
    else if (arg.startsWith("--only=")) only = arg.slice("--only=".length);
    else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node bench/live_db_e2e.mjs [--only postgres|d1]");
      process.exit(0);
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  if (only !== null && only !== "postgres" && only !== "d1") {
    throw new Error(`Invalid --only value "${only}". Expected "postgres" or "d1".`);
  }
  return {
    runPostgres: only === null || only === "postgres",
    runD1: only === null || only === "d1",
  };
}

const results = [];

async function runSubtest(suite, name, fn) {
  const start = performance.now();
  try {
    const note = await fn();
    const ms = (performance.now() - start).toFixed(1);
    results.push({ suite, name, ok: true, ms });
    console.log(`[PASS] ${suite} :: ${name} (${ms}ms)${note ? ` — ${note}` : ""}`);
  } catch (err) {
    const ms = (performance.now() - start).toFixed(1);
    results.push({ suite, name, ok: false, ms, err });
    console.error(`[FAIL] ${suite} :: ${name} (${ms}ms)`);
    console.error(`       ${err?.stack || err}`);
  }
}

function safeStringify(v) {
  return JSON.stringify(v, (_k, val) => (typeof val === "bigint" ? `${val}n` : val));
}

function unwrapOk(res, label = "DbRow") {
  if (res?.tag !== 0) {
    assert.fail(`${label}: expected Result.Ok (tag 0), got ${safeStringify(res)}`);
  }
  return res._0;
}

function isOptionNone(v) {
  return v && typeof v === "object" && v.tag === 0;
}

function unwrapOptionSome(v, label = "Option") {
  if (v?.tag !== 1) {
    assert.fail(`${label}: expected Option.Some (tag 1), got ${safeStringify(v)}`);
  }
  return v._0;
}

function extractDbErrorTag(err) {
  if (err instanceof Fail && err.value && typeof err.value.tag === "number") return err.value.tag;
  if (err && typeof err.tag === "number") return err.tag;
  return undefined;
}

function assertBytesEqual(actual, expected, label = "bytes") {
  assert.ok(actual instanceof Uint8Array, `${label}: expected Uint8Array`);
  assert.deepEqual(Array.from(actual), Array.from(expected), `${label}: byte mismatch`);
}

async function assertRejectsDbErrorTag(fn, expectedTag, label) {
  let caught = null;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught !== null, `${label}: expected rejection with DbError tag ${expectedTag}`);
  const tag = extractDbErrorTag(caught);
  assert.equal(tag, expectedTag, `${label}: expected DbError tag ${expectedTag}, got ${tag} (${caught?.message || JSON.stringify(caught?.value ?? caught)})`);
  return caught;
}

function deferred() {
  let resolveFn, rejectFn;
  const promise = new Promise((res, rej) => { resolveFn = res; rejectFn = rej; });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

async function getFreePort() {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", rej);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? rej(err) : res(port)));
    });
  });
}

function getCandidateNodeModulesDirs() {
  const dirs = [join(REPO_ROOT, "node_modules")];
  if (process.env.BLS_GLOBAL_NODE_MODULES) dirs.push(resolve(process.env.BLS_GLOBAL_NODE_MODULES));
  dirs.push(join(homedir(), ".bun", "install", "global", "node_modules"));
  return [...new Set(dirs.filter((d) => existsSync(d)))];
}

async function resolveExternalPackage(pkgName) {
  const errors = [];
  for (const nmDir of getCandidateNodeModulesDirs()) {
    const anchor = join(nmDir, "_bls_resolver_.cjs");
    const req = createRequire(anchor);
    try {
      const resolvedPath = req.resolve(pkgName);
      const mod = await import(pathToFileURL(resolvedPath).href);
      return { mod, resolvedPath, nodeModulesDir: nmDir };
    } catch (err) {
      const pkgDir = join(nmDir, pkgName);
      const pkgJsonPath = join(pkgDir, "package.json");
      if (existsSync(pkgJsonPath)) {
        try {
          const pkgJson = req(pkgJsonPath);
          const entry =
            (typeof pkgJson.exports === "string" && pkgJson.exports) ||
            pkgJson.exports?.["."]?.import ||
            pkgJson.exports?.["."]?.default ||
            pkgJson.module ||
            pkgJson.main ||
            "index.js";
          const entryPath = resolve(pkgDir, entry);
          const mod = await import(pathToFileURL(entryPath).href);
          return { mod, resolvedPath: entryPath, nodeModulesDir: nmDir };
        } catch (esmErr) {
          errors.push(`${nmDir}: ${esmErr.message}`);
        }
      } else {
        errors.push(`${nmDir}: ${err.message}`);
      }
    }
  }
  throw new Error(`Could not resolve "${pkgName}":\n${errors.join("\n")}`);
}

function findPgBin(binName) {
  const candidates = [];
  if (process.env.PG_BIN_DIR) candidates.push(process.env.PG_BIN_DIR);
  candidates.push(
    "/opt/homebrew/bin",
    "/opt/homebrew/opt/postgresql@16/bin",
    "/usr/local/bin",
    "/usr/local/opt/postgresql@16/bin"
  );
  for (const dir of candidates) {
    const full = join(dir, binName);
    if (existsSync(full)) return full;
  }
  return binName;
}

async function startEphemeralPostgres(tmpDir) {
  const initdb = findPgBin("initdb");
  const pgCtl = findPgBin("pg_ctl");
  const pgData = join(tmpDir, "pgdata");
  const pgLog = join(tmpDir, "postgres.log");

  let sockDir = join(tmpDir, "s");
  let extraSockDirToClean = null;
  if (sockDir.length > 75) {
    sockDir = mkdtempSync(join("/tmp", "bls-pgs-"));
    extraSockDirToClean = sockDir;
  } else {
    mkdirSync(sockDir, { recursive: true });
  }

  const port = await getFreePort();
  execFileSync(
    initdb,
    ["-D", pgData, "-U", "postgres", "-A", "trust", "--encoding=UTF8", "--no-locale"],
    { stdio: "pipe" }
  );

  const pgOpts = [
    `-p ${port}`,
    `-h 127.0.0.1`,
    `-k ${sockDir}`,
    `-c max_connections=100`,
    `-c shared_buffers=32MB`,
    `-c log_min_messages=warning`,
  ].join(" ");

  execFileSync(pgCtl, ["-D", pgData, "-l", pgLog, "-w", "-o", pgOpts, "start"], { stdio: "pipe" });

  return {
    port,
    pgData,
    connectionString: `postgres://postgres@127.0.0.1:${port}/postgres`,
    stop() {
      try { execFileSync(pgCtl, ["-D", pgData, "-m", "immediate", "stop"], { stdio: "pipe" }); } catch {}
      if (extraSockDirToClean) {
        try { rmSync(extraSockDirToClean, { recursive: true, force: true }); } catch {}
      }
    },
  };
}

async function runPostgresSuite(tmpDir, cleanupStack) {
  const SUITE = "Postgres16";
  console.log(`\n=== Running ${SUITE} Live E2E Suite ===`);

  const { mod: pgMod, nodeModulesDir: pgNodeModulesDir } = await resolveExternalPackage("pg");
  const Pool = pgMod.Pool || pgMod.default?.Pool;
  assert.ok(Pool, "Resolved `pg` module does not export Pool");

  const pgServer = await startEphemeralPostgres(tmpDir);
  cleanupStack.push(() => pgServer.stop());
  console.log(`Started ephemeral PostgreSQL 16 on 127.0.0.1:${pgServer.port}`);

  const pool = new Pool({ connectionString: pgServer.connectionString, max: 32 });
  const db = await connectPostgres(pool);
  const ctx = { std$Db: db };
  cleanupStack.push(async () => {
    try { await db.close(); } catch { try { await pool.end(); } catch {} }
  });

  await runSubtest(SUITE, "connectPostgres & wrapPostgresPool contract", async () => {
    assert.equal(db.typed, true);
    assert.equal(db.isBloodScriptDb, true);
    const wrapped = wrapPostgresPool(pool);
    const rows = await wrapped.query("SELECT 1::int AS one", []);
    assert.equal(unwrapOk(DbRow_i32(rows[0], "one")), 1);
  });

  await runSubtest(SUITE, "typed round-trip (BIGINT > 2^53, BYTEA, BOOL, FLOAT, INT, TEXT, NULL)", async () => {
    await db.execute(
      `CREATE TABLE typed_rt (
        id INTEGER PRIMARY KEY,
        big_val BIGINT NOT NULL,
        opt_big BIGINT,
        i32_val INTEGER NOT NULL,
        opt_i32 INTEGER,
        f64_val DOUBLE PRECISION NOT NULL,
        opt_f64 DOUBLE PRECISION,
        bool_val BOOLEAN NOT NULL,
        opt_bool BOOLEAN,
        txt_val TEXT NOT NULL,
        opt_txt TEXT,
        bin_val BYTEA NOT NULL,
        opt_bin BYTEA
      )`,
      []
    );

    const bigBeyondSafe = 9007199254740993n;
    const sampleBytes = new Uint8Array([0, 1, 2, 127, 128, 254, 255]);

    await db.execute(
      `INSERT INTO typed_rt VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        DbValue.Int(1n),
        DbValue.Int(bigBeyondSafe),
        DbValue.Int(-9007199254740995n),
        DbValue.Int(-42n),
        DbValue.Int(7n),
        DbValue.Float(3.141592653589793),
        DbValue.Float(-0.25),
        DbValue.Bool(true),
        DbValue.Bool(false),
        DbValue.Text("bloodscript-pg-rocket"),
        DbValue.Text("present"),
        DbValue.Bytes(sampleBytes),
        DbValue.Bytes(new Uint8Array([9, 8, 7])),
      ]
    );

    await db.execute(
      `INSERT INTO typed_rt VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        DbValue.Int(2n),
        DbValue.Int(0n),
        DbValue.Null,
        DbValue.Int(0n),
        DbValue.Null,
        DbValue.Float(0.0),
        DbValue.Null,
        DbValue.Bool(false),
        DbValue.Null,
        DbValue.Text(""),
        DbValue.Null,
        DbValue.Bytes(new Uint8Array([])),
        DbValue.Null,
      ]
    );

    const rows = await db.query("SELECT * FROM typed_rt ORDER BY id ASC", []);
    assert.equal(rows.length, 2);

    const r1 = rows[0];
    assert.equal(unwrapOk(DbRow_i64(r1, "big_val")), bigBeyondSafe);
    assert.equal(unwrapOptionSome(unwrapOk(DbRow_opt_i64(r1, "opt_big"))), -9007199254740995n);
    assert.equal(unwrapOk(DbRow_i32(r1, "i32_val")), -42);
    assert.equal(unwrapOptionSome(unwrapOk(DbRow_opt_i32(r1, "opt_i32"))), 7);
    assert.equal(unwrapOk(DbRow_f64(r1, "f64_val")), 3.141592653589793);
    assert.equal(unwrapOptionSome(unwrapOk(DbRow_opt_f64(r1, "opt_f64"))), -0.25);
    assert.equal(unwrapOk(DbRow_bool(r1, "bool_val")), true);
    assert.equal(unwrapOptionSome(unwrapOk(DbRow_opt_bool(r1, "opt_bool"))), false);
    assert.equal(unwrapOk(DbRow_str(r1, "txt_val")), "bloodscript-pg-rocket");
    assert.equal(unwrapOptionSome(unwrapOk(DbRow_opt_str(r1, "opt_txt"))), "present");
    assertBytesEqual(unwrapOk(DbRow_bytes(r1, "bin_val")), sampleBytes, "pg BYTEA");
    assertBytesEqual(unwrapOptionSome(unwrapOk(DbRow_opt_bytes(r1, "opt_bin"))), new Uint8Array([9, 8, 7]), "pg opt BYTEA");

    const r2 = rows[1];
    assert.equal(unwrapOk(DbRow_bool(r2, "bool_val")), false);
    assert.ok(isOptionNone(unwrapOk(DbRow_opt_i64(r2, "opt_big"))));
    assert.ok(isOptionNone(unwrapOk(DbRow_opt_i32(r2, "opt_i32"))));
    assert.ok(isOptionNone(unwrapOk(DbRow_opt_f64(r2, "opt_f64"))));
    assert.ok(isOptionNone(unwrapOk(DbRow_opt_bool(r2, "opt_bool"))));
    assert.ok(isOptionNone(unwrapOk(DbRow_opt_str(r2, "opt_txt"))));
    assert.ok(isOptionNone(unwrapOk(DbRow_opt_bytes(r2, "opt_bin"))));
    assertBytesEqual(unwrapOk(DbRow_bytes(r2, "bin_val")), new Uint8Array([]), "pg empty BYTEA");
  });

  await runSubtest(SUITE, "migrateDb idempotency & concurrent Promise.all TOCTOU safety", async () => {
    const migrations = [
      { version: 1, name: "001_create_mig_items.sql", sql: "CREATE TABLE IF NOT EXISTS mig_items (id SERIAL PRIMARY KEY, code TEXT NOT NULL UNIQUE);" },
      { version: 2, name: "002_seed_mig_items.sql", sql: "INSERT INTO mig_items (code) VALUES ('m1'), ('m2') ON CONFLICT DO NOTHING;" },
      { version: 3, name: "003_add_mig_note.sql", sql: "ALTER TABLE mig_items ADD COLUMN IF NOT EXISTS note TEXT NOT NULL DEFAULT 'ok';" },
    ];
    // First apply once + verify idempotent concurrent re-run
    const first = await migrateDb(db, migrations);
    assert.equal(first.applied, 3);
    const [r1, r2] = await Promise.all([migrateDb(db, migrations), migrateDb(db, migrations)]);
    assert.equal(r1.applied + r2.applied, 0);

    const rows = await db.query("SELECT code, note FROM mig_items ORDER BY code ASC", []);
    assert.equal(rows.length, 2);
    assert.equal(unwrapOk(DbRow_str(rows[0], "code")), "m1");
    assert.equal(unwrapOk(DbRow_str(rows[0], "note")), "ok");
    assert.equal(unwrapOk(DbRow_str(rows[1], "code")), "m2");
  });

  await runSubtest(SUITE, "JSONB ??, ?|, ?& + $tag$...$tag$ + '?' literals + ? placeholders", async () => {
    await db.execute(
      `CREATE TABLE jsonb_ops (id INTEGER PRIMARY KEY, label TEXT NOT NULL, payload JSONB NOT NULL)`,
      []
    );
    await db.execute(
      `INSERT INTO jsonb_ops (id, label, payload) VALUES (?, ?, ?::jsonb)`,
      [DbValue.Int(1n), DbValue.Text("target"), DbValue.Text(JSON.stringify({ alpha: 1, beta: 2, gamma: 3 }))]
    );

    const rows = await db.query(
      `SELECT
         id,
         $tag$keep ? inside dollar-quote$tag$ AS dq_lit,
         'keep ? inside single-quote' AS sq_lit,
         (payload ?? 'alpha') AS has_alpha,
         (payload ?| ARRAY['alpha', 'nope']) AS has_any,
         (payload ?& ARRAY['alpha', 'beta']) AS has_all
       FROM jsonb_ops
       WHERE id = ?
         AND label = ?
         AND payload ?? 'alpha'
         AND payload ?| ARRAY['beta', 'missing']
         AND payload ?& ARRAY['alpha', 'gamma']`,
      [DbValue.Int(1n), DbValue.Text("target")]
    );
    assert.equal(rows.length, 1);
    assert.equal(unwrapOk(DbRow_i32(rows[0], "id")), 1);
    assert.equal(unwrapOk(DbRow_str(rows[0], "dq_lit")), "keep ? inside dollar-quote");
    assert.equal(unwrapOk(DbRow_str(rows[0], "sq_lit")), "keep ? inside single-quote");
    assert.equal(unwrapOk(DbRow_bool(rows[0], "has_alpha")), true);
    assert.equal(unwrapOk(DbRow_bool(rows[0], "has_any")), true);
    assert.equal(unwrapOk(DbRow_bool(rows[0], "has_all")), true);
  });

  await runSubtest(SUITE, "transaction commit, rollback, nested SAVEPOINT, stale txDb rejection", async () => {
    await db.execute(`CREATE TABLE tx_log (k TEXT PRIMARY KEY)`, []);

    await db.transaction(ctx, async (txCtx) => {
      await txCtx.std$Db.execute("INSERT INTO tx_log (k) VALUES (?)", [DbValue.Text("committed")]);
    });

    await assert.rejects(
      () =>
        db.transaction(ctx, async (txCtx) => {
          await txCtx.std$Db.execute("INSERT INTO tx_log (k) VALUES (?)", [DbValue.Text("rolled_back")]);
          throw new Error("boom-rollback");
        }),
      /boom-rollback/
    );

    let leakedTx = null;
    await db.transaction(ctx, async (outerCtx) => {
      leakedTx = outerCtx.std$Db;
      await outerCtx.std$Db.execute("INSERT INTO tx_log (k) VALUES (?)", [DbValue.Text("outer_ok")]);

      await outerCtx.std$Db.transaction(outerCtx, async (inner1Ctx) => {
        await inner1Ctx.std$Db.execute("INSERT INTO tx_log (k) VALUES (?)", [DbValue.Text("inner1_ok")]);
      });

      try {
        await outerCtx.std$Db.transaction(outerCtx, async (inner2Ctx) => {
          await inner2Ctx.std$Db.execute("INSERT INTO tx_log (k) VALUES (?)", [DbValue.Text("inner2_abort")]);
          throw new Error("abort-inner2");
        });
      } catch (err) {
        assert.match(err.message, /abort-inner2/);
      }
    });

    const rows = await db.query("SELECT k FROM tx_log ORDER BY k ASC", []);
    assert.deepEqual(rows.map((r) => unwrapOk(DbRow_str(r, "k"))), ["committed", "inner1_ok", "outer_ok"]);

    await assertRejectsDbErrorTag(() => leakedTx.query("SELECT 1", []), 6, "stale txDb");
  });

  await runSubtest(SUITE, "SQLSTATE 23505 -> DbError.Constraint (tag 0)", async () => {
    await db.execute(`CREATE TABLE uniq_t (email TEXT PRIMARY KEY)`, []);
    await db.execute(`INSERT INTO uniq_t (email) VALUES (?)`, [DbValue.Text("a@b.com")]);
    await assertRejectsDbErrorTag(
      () => db.execute(`INSERT INTO uniq_t (email) VALUES (?)`, [DbValue.Text("a@b.com")]),
      0,
      "23505 UNIQUE violation"
    );
  });

  await runSubtest(SUITE, "SQLSTATE 57014 -> DbError.Timeout (tag 2)", async () => {
    await assertRejectsDbErrorTag(
      () =>
        db.transaction(ctx, async (txCtx) => {
          await txCtx.std$Db.execute(`SET LOCAL statement_timeout = '50ms'`, []);
          await txCtx.std$Db.query(`SELECT pg_sleep(0.5)`, []);
        }),
      2,
      "57014 statement_timeout"
    );
  });

  await runSubtest(SUITE, "SQLSTATE 40001 -> DbError.Serialization (tag 1)", async () => {
    await db.execute(`CREATE TABLE ser_kv (k INTEGER PRIMARY KEY, v INTEGER NOT NULL)`, []);
    await db.execute(`INSERT INTO ser_kv (k, v) VALUES (1, 10), (2, 20)`, []);

    const bothRead = deferred();
    const tx1Ready = deferred();
    const tx2Ready = deferred();
    const tx1Done = deferred();

    const p1 = db.transaction(ctx, async (txCtx) => {
      await txCtx.std$Db.execute(`SET TRANSACTION ISOLATION LEVEL SERIALIZABLE`, []);
      const r = await txCtx.std$Db.query(`SELECT SUM(v)::int AS s FROM ser_kv`, []);
      const sum = unwrapOk(DbRow_i32(r[0], "s"));
      tx1Ready.resolve();
      await bothRead.promise;
      await txCtx.std$Db.execute(`UPDATE ser_kv SET v = ? WHERE k = 1`, [DbValue.Int(BigInt(sum + 1))]);
    });

    const p2 = db.transaction(ctx, async (txCtx) => {
      await txCtx.std$Db.execute(`SET TRANSACTION ISOLATION LEVEL SERIALIZABLE`, []);
      const r = await txCtx.std$Db.query(`SELECT SUM(v)::int AS s FROM ser_kv`, []);
      const sum = unwrapOk(DbRow_i32(r[0], "s"));
      tx2Ready.resolve();
      await bothRead.promise;
      await tx1Done.promise;
      await txCtx.std$Db.execute(`UPDATE ser_kv SET v = ? WHERE k = 2`, [DbValue.Int(BigInt(sum + 2))]);
    });

    await Promise.all([tx1Ready.promise, tx2Ready.promise]);
    bothRead.resolve();

    const settled = await Promise.allSettled([p1.finally(() => tx1Done.resolve()), p2]);
    const rejected = settled.filter((s) => s.status === "rejected");
    assert.equal(rejected.length, 1, `Expected 1 SERIALIZABLE failure, got ${rejected.length}`);
    assert.equal(extractDbErrorTag(rejected[0].reason), 1);
  });

  await runSubtest(SUITE, "20 concurrent SELECT ... FOR UPDATE workers (zero lost updates)", async () => {
    await db.execute(`CREATE TABLE accounts (id INTEGER PRIMARY KEY, balance BIGINT NOT NULL)`, []);
    await db.execute(`INSERT INTO accounts (id, balance) VALUES (1, 0)`, []);

    const WORKERS = 20;
    const ITERS_PER_WORKER = 10;
    const TOTAL_TX = WORKERS * ITERS_PER_WORKER;
    const latencies = [];

    const suiteStart = performance.now();
    await Promise.all(
      Array.from({ length: WORKERS }, async () => {
        for (let iter = 0; iter < ITERS_PER_WORKER; iter++) {
          const t0 = performance.now();
          await db.transaction(ctx, async (txCtx) => {
            const rows = await txCtx.std$Db.query(
              `SELECT balance FROM accounts WHERE id = ? FOR UPDATE`,
              [DbValue.Int(1n)]
            );
            const cur = unwrapOk(DbRow_i64(rows[0], "balance"));
            await txCtx.std$Db.execute(`UPDATE accounts SET balance = ? WHERE id = ?`, [
              DbValue.Int(cur + 1n),
              DbValue.Int(1n),
            ]);
          });
          latencies.push(performance.now() - t0);
        }
      })
    );
    const elapsedMs = performance.now() - suiteStart;

    const finalRows = await db.query(`SELECT balance FROM accounts WHERE id = ?`, [DbValue.Int(1n)]);
    const finalBalance = unwrapOk(DbRow_i64(finalRows[0], "balance"));
    assert.equal(finalBalance, BigInt(TOTAL_TX));

    latencies.sort((a, b) => a - b);
    const p50 = latencies[Math.floor(latencies.length * 0.5)].toFixed(1);
    const p95 = latencies[Math.floor(latencies.length * 0.95)].toFixed(1);
    const p99 = latencies[Math.floor(latencies.length * 0.99)].toFixed(1);
    const tps = ((TOTAL_TX / elapsedMs) * 1000).toFixed(0);
    return `${TOTAL_TX} tx, sum=${finalBalance}, ${tps} tx/s, p50=${p50}ms p95=${p95}ms p99=${p99}ms`;
  });

  await runSubtest(SUITE, "compiled .bls Node adapter server (out/bls build) + live Postgres 16 + SIGTERM", async () => {
    const blsBin = join(REPO_ROOT, "out", "bls");
    assert.ok(existsSync(blsBin), `BloodScript compiler not found at ${blsBin}`);

    await db.execute(
      `CREATE TABLE IF NOT EXISTS http_items (id SERIAL PRIMARY KEY, title TEXT NOT NULL)`,
      []
    );

    const appDir = join(tmpDir, "bls-pg-app");
    mkdirSync(appDir, { recursive: true });

    writeFileSync(
      join(appDir, "bls.toml"),
      `[build]\nadapter = "node"\n`
    );

    writeFileSync(
      join(appDir, "main.bls"),
      `import { Db, DbError, DbValue, HttpResponse, Request } from "std/server"
import { Method } from "std/http"

export async fn fetch(req: Request) -> HttpResponse needs { Db } {
    if req.url.pathname == "/health" {
        let ok = try {
            let rows = await Db.query("SELECT 1::int AS ok", [])?
            rows.len()
        } catch { _ => 0 }
        return HttpResponse.text(200, "ok:\${ok}")
    }
    if req.url.pathname == "/items" && req.method == Method.Post {
        let title = try { await req.text()? } catch { _ => "untitled" }
        let res = try {
            let _ = await Db.execute("INSERT INTO http_items (title) VALUES (?)", [DbValue.Text(title)])?
            HttpResponse.text(201, "created:\${title}")
        } catch { _ => HttpResponse.text(500, "db error") }
        return res
    }
    if req.url.pathname == "/items" {
        let cnt = try {
            let rows = await Db.query("SELECT id, title FROM http_items ORDER BY id ASC", [])?
            rows.len()
        } catch { _ => 0 }
        return HttpResponse.text(200, "count:\${cnt}")
    }
    HttpResponse.text(404, "not found")
}
`
    );

    execFileSync(blsBin, ["build", "main.bls"], { cwd: appDir, stdio: "pipe" });
    const entryFile = join(appDir, "out", "server.js");
    assert.ok(existsSync(entryFile), `Missing built Node adapter at ${entryFile}`);

    const httpPort = await getFreePort();
    const child = spawn(process.execPath, [entryFile], {
      cwd: appDir,
      env: {
        ...process.env,
        PORT: String(httpPort),
        HOST: "127.0.0.1",
        DATABASE_URL: pgServer.connectionString,
        NODE_PATH: [pgNodeModulesDir, process.env.NODE_PATH].filter(Boolean).join(":"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stderrBuf = "";
    child.stderr.on("data", (chunk) => { stderrBuf += chunk.toString(); });
    const killChild = () => {
      if (child.exitCode === null && !child.killed) {
        try { child.kill("SIGKILL"); } catch {}
      }
    };
    cleanupStack.push(killChild);

    try {
      const baseUrl = `http://127.0.0.1:${httpPort}`;
      let ready = false;
      for (let i = 0; i < 50; i++) {
        if (child.exitCode !== null) {
          throw new Error(`Compiled server exited early (${child.exitCode}):\n${stderrBuf}`);
        }
        try {
          const res = await fetch(`${baseUrl}/health`);
          const txt = await res.text();
          if (res.ok && txt === "ok:1") { ready = true; break; }
          if (i === 49) stderrBuf += `\nlast /health: status=${res.status} body=${txt}`;
        } catch (e) {
          if (i === 49) stderrBuf += `\nlast /health err: ${e.message}`;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(ready, `Compiled server failed to respond on /health:\n${stderrBuf}`);

      const postRes = await fetch(`${baseUrl}/items`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "from-bls-server",
      });
      assert.equal(postRes.status, 201);
      assert.equal(await postRes.text(), "created:from-bls-server");

      const getRes = await fetch(`${baseUrl}/items`);
      assert.equal(getRes.status, 200);
      assert.equal(await getRes.text(), "count:1");

      const pgRows = await db.query(`SELECT title FROM http_items`, []);
      assert.equal(pgRows.length, 1);
      assert.equal(unwrapOk(DbRow_str(pgRows[0], "title")), "from-bls-server");

      const exitPromise = new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error("Server did not exit within 5s after SIGTERM")), 5000);
        child.once("exit", (code, signal) => { clearTimeout(timer); res({ code, signal }); });
      });
      child.kill("SIGTERM");
      const { code, signal } = await exitPromise;
      assert.ok(code === 0 || signal === "SIGTERM", `Unexpected exit: code=${code}, signal=${signal}`);
      return `HTTP GET/POST verified + clean SIGTERM exit (code=${code}, signal=${signal})`;
    } finally {
      killChild();
    }
  });
}

async function runD1Suite(tmpDir, cleanupStack) {
  const SUITE = "Miniflare-D1";
  console.log(`\n=== Running ${SUITE} Live E2E Suite ===`);

  const { mod: mfMod } = await resolveExternalPackage("miniflare");
  const Miniflare = mfMod.Miniflare || mfMod.default?.Miniflare;
  assert.ok(Miniflare, "Resolved `miniflare` module does not export Miniflare");

  const d1PersistDir = join(tmpDir, "d1-state");
  mkdirSync(d1PersistDir, { recursive: true });

  const mf = new Miniflare({
    modules: true,
    script: `export default { fetch() { return new Response("ok"); } };`,
    d1Databases: { DB: "bls-live-e2e-d1" },
    d1Persist: d1PersistDir,
  });
  cleanupStack.push(async () => {
    try { await mf.dispose(); } catch {}
  });

  const d1Raw = await mf.getD1Database("DB");
  const d1Strict = d1Adapter(d1Raw);
  const d1NonAtomic = d1Adapter(d1Raw, { allowNonAtomicTransaction: true });

  await runSubtest(SUITE, "typed round-trip & BLOB bind/decode (workerd Array<number> check)", async () => {
    assert.equal(d1Strict.typed, true);
    assert.equal(d1Strict.isBloodScriptDb, true);

    await d1Strict.execute(
      `CREATE TABLE d1_typed (
        id INTEGER PRIMARY KEY,
        i_val INTEGER NOT NULL,
        f_val REAL NOT NULL,
        b_val INTEGER NOT NULL,
        s_val TEXT NOT NULL,
        bin_val BLOB NOT NULL,
        opt_bin BLOB
      )`,
      []
    );

    const payload = new Uint8Array([0, 1, 2, 127, 128, 254, 255]);
    const subview = new Uint8Array([99, 0, 1, 2, 127, 128, 254, 255, 88]).subarray(1, 8);
    await d1Strict.execute(
      `INSERT INTO d1_typed (id, i_val, f_val, b_val, s_val, bin_val, opt_bin) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        DbValue.Int(1n),
        DbValue.Int(1234567890123n),
        DbValue.Float(2.718281828),
        DbValue.Bool(true),
        DbValue.Text("workerd-d1-ok"),
        DbValue.Bytes(subview),
        DbValue.Null,
      ]
    );

    const rawRes = await d1Raw.prepare("SELECT bin_val FROM d1_typed WHERE id = 1").all();
    const rawBlob = rawRes.results?.[0]?.bin_val;
    const rawType = Array.isArray(rawBlob) ? `Array(${rawBlob.length})` : Object.prototype.toString.call(rawBlob);

    const rows = await d1Strict.query("SELECT * FROM d1_typed WHERE id = ?", [DbValue.Int(1n)]);
    assert.equal(rows.length, 1);

    const row = rows[0];
    assert.equal(unwrapOk(DbRow_i64(row, "i_val")), 1234567890123n);
    assert.equal(unwrapOk(DbRow_f64(row, "f_val")), 2.718281828);
    assert.equal(unwrapOk(DbRow_bool(row, "b_val")), true);
    assert.equal(unwrapOk(DbRow_str(row, "s_val")), "workerd-d1-ok");
    assertBytesEqual(unwrapOk(DbRow_bytes(row, "bin_val")), payload, `D1 BLOB (raw=${rawType})`);
    assert.ok(isOptionNone(unwrapOk(DbRow_opt_bytes(row, "opt_bin"))));

    return `raw D1 BLOB type=${rawType}`;
  });

  await runSubtest(SUITE, "default allowNonAtomicTransaction=false rejects transaction & migrateDb", async () => {
    await assertRejectsDbErrorTag(
      () => d1Strict.transaction({ std$Db: d1Strict }, async (txCtx) => txCtx.std$Db.query("SELECT 1", [])),
      6,
      "D1 default transaction"
    );
    await assertRejectsDbErrorTag(
      () => migrateDb(d1Strict, [{ version: 1, name: "001_nope.sql", sql: "CREATE TABLE nope (id INTEGER);" }]),
      6,
      "D1 default migrateDb"
    );
  });

  await runSubtest(SUITE, "allowNonAtomicTransaction=true migrateDb apply & idempotency", async () => {
    const migrations = [
      { version: 1, name: "001_d1_users.sql", sql: "CREATE TABLE d1_users (id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL);" },
      { version: 2, name: "002_d1_seed.sql", sql: "INSERT INTO d1_users (id, email) VALUES (1, 'ada@example.com');" },
    ];
    const m1 = await migrateDb(d1NonAtomic, migrations);
    assert.equal(m1.applied, 2);
    const m2 = await migrateDb(d1NonAtomic, migrations);
    assert.equal(m2.applied, 0);

    const rows = await d1NonAtomic.query("SELECT id, email FROM d1_users", []);
    assert.equal(rows.length, 1);
    assert.equal(unwrapOk(DbRow_i32(rows[0], "id")), 1);
    assert.equal(unwrapOk(DbRow_str(rows[0], "email")), "ada@example.com");
  });

  await runSubtest(SUITE, "UNIQUE constraint violation -> DbError.Constraint (tag 0)", async () => {
    await assertRejectsDbErrorTag(
      () =>
        d1Strict.execute(`INSERT INTO d1_users (id, email) VALUES (?, ?)`, [
          DbValue.Int(2n),
          DbValue.Text("ada@example.com"),
        ]),
      0,
      "D1 UNIQUE violation"
    );
  });

  await runSubtest(SUITE, "50 parallel writes & reads against live workerd D1", async () => {
    await d1Strict.execute(`CREATE TABLE d1_kv (k INTEGER PRIMARY KEY, v TEXT NOT NULL)`, []);
    await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        d1Strict.execute(`INSERT INTO d1_kv (k, v) VALUES (?, ?)`, [
          DbValue.Int(BigInt(i)),
          DbValue.Text(`val-${i}`),
        ])
      )
    );
    const rows = await d1Strict.query(`SELECT COUNT(*) AS cnt FROM d1_kv`, []);
    assert.equal(unwrapOk(DbRow_i32(rows[0], "cnt")), 50);
  });
}

async function main() {
  const { runPostgres, runD1 } = parseArgs(process.argv.slice(2));
  const tmpDir = mkdtempSync(join(tmpdir(), "bls-live-db-"));
  const cleanupStack = [];

  let cleanedUp = false;
  async function cleanup() {
    if (cleanedUp) return;
    cleanedUp = true;
    for (let i = cleanupStack.length - 1; i >= 0; i--) {
      try { await cleanupStack[i](); } catch {}
    }
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }

  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.once(sig, async () => { await cleanup(); process.exit(130); });
  }

  try {
    if (runPostgres) await runPostgresSuite(tmpDir, cleanupStack);
    if (runD1) await runD1Suite(tmpDir, cleanupStack);
  } finally {
    await cleanup();
  }

  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n=== Live DB E2E Summary: ${passed} passed, ${failed} failed ===`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error("[FATAL]", err?.stack || err);
  process.exit(1);
});
