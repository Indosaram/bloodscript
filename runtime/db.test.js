import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { Fail, None, trap } from "./core.js";
import {
  DbError,
  DbValue,
  DbRow_i64,
  DbRow_i32,
  DbRow_f64,
  DbRow_bool,
  DbRow_str,
  DbRow_bytes,
  DbRow_opt_i64,
  DbRow_opt_i32,
  DbRow_opt_f64,
  DbRow_opt_bool,
  DbRow_opt_str,
  DbRow_opt_bytes,
  DbRow_decode,
  fromRowStruct,
  dbTransactionResult,
  migrateDb,
  openSqlite,
  createMemoryDb,
} from "./db_sqlite.js";
import { connectPostgres, convertPlaceholders, mapPgError, wrapPostgresPool } from "./db_postgres.js";
import { d1Adapter } from "./db_d1.js";
import { createRow } from "./server_core.js";

test("sqlite: typed DbValue round-trip including 64-bit BigInt and Bytes", async () => {
  const db = await createMemoryDb(`
    CREATE TABLE items (
      id INTEGER PRIMARY KEY,
      big_int INTEGER,
      flag INTEGER,
      ratio REAL,
      label TEXT,
      blob BLOB
    )
  `);
  try {
    const big = 9007199254740993n;
    const rawBytes = new Uint8Array([1, 2, 3, 255]);
    const res = db.execute(
      "INSERT INTO items (id, big_int, flag, ratio, label, blob) VALUES (?, ?, ?, ?, ?, ?)",
      [
        DbValue.Int(1n),
        DbValue.Int(big),
        DbValue.Bool(true),
        DbValue.Float(3.14),
        DbValue.Text("hello"),
        DbValue.Bytes(rawBytes),
      ]
    );
    assert.equal(res.rows_affected, 1n);
    assert.deepEqual(res.last_insert_id, { tag: 1, _0: 1n });

    db.execute(
      "INSERT INTO items (id, big_int, flag, ratio, label, blob) VALUES (?, ?, ?, ?, ?, ?)",
      [
        DbValue.Int(2n),
        DbValue.Null,
        DbValue.Null,
        DbValue.Null,
        DbValue.Null,
        DbValue.Null,
      ]
    );

    const rows = db.query("SELECT * FROM items ORDER BY id ASC", []);
    assert.equal(rows.length, 2);

    assert.deepEqual(DbRow_i64(rows[0], "big_int"), { tag: 0, _0: big });
    assert.deepEqual(DbRow_i32(rows[0], "id"), { tag: 0, _0: 1 });
    assert.deepEqual(DbRow_bool(rows[0], "flag"), { tag: 0, _0: true });
    assert.deepEqual(DbRow_f64(rows[0], "ratio"), { tag: 0, _0: 3.14 });
    assert.deepEqual(DbRow_str(rows[0], "label"), { tag: 0, _0: "hello" });
    assert.deepEqual(DbRow_bytes(rows[0], "blob"), { tag: 0, _0: rawBytes });

    assert.deepEqual(DbRow_opt_i64(rows[1], "big_int"), { tag: 0, _0: None });
    assert.deepEqual(DbRow_opt_i32(rows[1], "big_int"), { tag: 0, _0: None });
    assert.deepEqual(DbRow_opt_bool(rows[1], "flag"), { tag: 0, _0: None });
    assert.deepEqual(DbRow_opt_f64(rows[1], "ratio"), { tag: 0, _0: None });
    assert.deepEqual(DbRow_opt_str(rows[1], "label"), { tag: 0, _0: None });
    assert.deepEqual(DbRow_opt_bytes(rows[1], "blob"), { tag: 0, _0: None });
  } finally {
    db.close();
  }
});

test("sqlite: NULL is preserved as None and never turned into empty string", async () => {
  const db = await createMemoryDb("CREATE TABLE t (id INTEGER PRIMARY KEY, note TEXT)");
  try {
    db.execute("INSERT INTO t (id, note) VALUES (?, ?)", [DbValue.Int(1n), DbValue.Null]);
    db.execute("INSERT INTO t (id, note) VALUES (?, ?)", [DbValue.Int(2n), DbValue.Text("")]);
    const rows = db.query("SELECT id, note FROM t ORDER BY id ASC", []);

    assert.deepEqual(DbRow_opt_str(rows[0], "note"), { tag: 0, _0: None });
    assert.deepEqual(DbRow_opt_str(rows[1], "note"), { tag: 0, _0: { tag: 1, _0: "" } });
    assert.deepEqual(DbRow_str(rows[1], "note"), { tag: 0, _0: "" });
    const nullErr = DbRow_str(rows[0], "note");
    assert.equal(nullErr.tag, 1);
    assert.equal(nullErr._0.tag, 5);
  } finally {
    db.close();
  }
});

test("sqlite: fromRowStruct + DbRow_decode returns Ok and Err(Decode)", async () => {
  const db = await createMemoryDb(
    "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email TEXT)"
  );
  try {
    db.execute("INSERT INTO users (id, name, email) VALUES (?, ?, ?)", [
      DbValue.Int(42n),
      DbValue.Text("Ada"),
      DbValue.Null,
    ]);
    db.execute("INSERT INTO users (id, name, email) VALUES (?, ?, ?)", [
      DbValue.Int(43n),
      DbValue.Null,
      DbValue.Text("x@example.com"),
    ]);

    const UserFromRow = fromRowStruct("User", [
      ["id", "id", "i64"],
      ["name", "name", "str"],
      ["email", "email", "opt_str"],
    ]);

    const rows = db.query("SELECT id, name, email FROM users ORDER BY id ASC", []);
    const okRes = DbRow_decode(UserFromRow, rows[0]);
    assert.equal(okRes.tag, 0);
    assert.deepEqual(okRes._0, { id: 42n, name: "Ada", email: None });

    const errRes = DbRow_decode(UserFromRow, rows[1]);
    assert.equal(errRes.tag, 1);
    assert.equal(errRes._0.tag, 5); // DbError.Decode
  } finally {
    db.close();
  }
});

test("sqlite: UNIQUE violation maps to DbError.Constraint", async () => {
  const db = await createMemoryDb("CREATE TABLE u (id INTEGER PRIMARY KEY, email TEXT UNIQUE)");
  try {
    db.execute("INSERT INTO u (id, email) VALUES (?, ?)", [
      DbValue.Int(1n),
      DbValue.Text("a@b.com"),
    ]);
    assert.throws(
      () =>
        db.execute("INSERT INTO u (id, email) VALUES (?, ?)", [
          DbValue.Int(2n),
          DbValue.Text("a@b.com"),
        ]),
      (err) => err instanceof Fail && (err.value ?? err.payload ?? err.err ?? err._0)?.tag === 0
    );
  } finally {
    db.close();
  }
});

test("sqlite: transaction commit, rollback on Fail, rollback on trap, nested savepoint", async () => {
  const db = await createMemoryDb("CREATE TABLE accounts (id INTEGER PRIMARY KEY, bal INTEGER)");
  const ctx = { std$Db: db };
  try {
    // Commit
    await db.transaction(ctx, (txCtx) => {
      txCtx.std$Db.execute("INSERT INTO accounts VALUES (?, ?)", [
        DbValue.Int(1n),
        DbValue.Int(100n),
      ]);
    });
    assert.equal(db.query("SELECT * FROM accounts", []).length, 1);

    // Rollback on Fail
    await assert.rejects(
      () =>
        db.transaction(ctx, (txCtx) => {
          txCtx.std$Db.execute("INSERT INTO accounts VALUES (?, ?)", [
            DbValue.Int(2n),
            DbValue.Int(200n),
          ]);
          throw new Fail(DbError.Query("abort"));
        }),
      (err) => err instanceof Fail
    );
    assert.equal(db.query("SELECT * FROM accounts", []).length, 1);

    // Rollback on trap
    await assert.rejects(() =>
      db.transaction(ctx, (txCtx) => {
        txCtx.std$Db.execute("INSERT INTO accounts VALUES (?, ?)", [
          DbValue.Int(3n),
          DbValue.Int(300n),
        ]);
        trap("boom");
      })
    );
    assert.equal(db.query("SELECT * FROM accounts", []).length, 1);

    // Nested savepoint rollback preserves outer insert
    await db.transaction(ctx, async (txCtx) => {
      txCtx.std$Db.execute("INSERT INTO accounts VALUES (?, ?)", [
        DbValue.Int(4n),
        DbValue.Int(400n),
      ]);
      await assert.rejects(() =>
        txCtx.std$Db.transaction(txCtx, (innerCtx) => {
          innerCtx.std$Db.execute("INSERT INTO accounts VALUES (?, ?)", [
            DbValue.Int(5n),
            DbValue.Int(500n),
          ]);
          throw new Fail(DbError.Query("inner abort"));
        })
      );
    });
    const rows = db.query("SELECT id FROM accounts ORDER BY id ASC", []);
    assert.deepEqual(
      rows.map((r) => DbRow_i64(r, "id")._0),
      [1n, 4n]
    );
  } finally {
    db.close();
  }
});

test("sqlite: dbTransactionResult rolls back on Result.Err and commits on Result.Ok", async () => {
  const db = await createMemoryDb("CREATE TABLE logs (id INTEGER PRIMARY KEY, msg TEXT)");
  const ctx = { std$Db: db };
  try {
    const errRes = await dbTransactionResult(ctx, (txCtx) => {
      txCtx.std$Db.execute("INSERT INTO logs VALUES (?, ?)", [
        DbValue.Int(1n),
        DbValue.Text("should rollback"),
      ]);
      return { tag: 1, _0: DbError.Query("domain failure") };
    });
    assert.equal(errRes.tag, 1);
    assert.equal(db.query("SELECT * FROM logs", []).length, 0);

    const okRes = await dbTransactionResult(ctx, (txCtx) => {
      txCtx.std$Db.execute("INSERT INTO logs VALUES (?, ?)", [
        DbValue.Int(2n),
        DbValue.Text("committed"),
      ]);
      return { tag: 0, _0: "done" };
    });
    assert.deepEqual(okRes, { tag: 0, _0: "done" });
    assert.equal(db.query("SELECT * FROM logs", []).length, 1);
  } finally {
    db.close();
  }
});

test("sqlite: LRU prepared statement cache records hits and misses", async () => {
  const db = await createMemoryDb("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT)");
  try {
    db.execute("INSERT INTO kv VALUES (?, ?)", [DbValue.Text("a"), DbValue.Text("1")]);
    const before = db.stats();
    assert.equal(before.misses, 1);
    assert.equal(before.hits, 0);

    db.query("SELECT v FROM kv WHERE k = ?", [DbValue.Text("a")]);
    db.query("SELECT v FROM kv WHERE k = ?", [DbValue.Text("a")]);
    db.query("SELECT v FROM kv WHERE k = ?", [DbValue.Text("a")]);

    const after = db.stats();
    assert.equal(after.misses, 2);
    assert.equal(after.hits, 2);
    assert.equal(after.size, 2);
  } finally {
    db.close();
  }
});

test("sqlite: migrateDb is idempotent", async () => {
  const db = await createMemoryDb();
  try {
    const migrations = [
      { version: 1, name: "init", sql: "CREATE TABLE m1 (id INTEGER PRIMARY KEY)" },
      { version: 2, name: "second", sql: "CREATE TABLE m2 (id INTEGER PRIMARY KEY)" },
    ];
    const first = await migrateDb(db, migrations);
    assert.equal(first.applied, 2);
    assert.deepEqual(first.versions, [1, 2]);

    const second = await migrateDb(db, migrations);
    assert.equal(second.applied, 0);
    assert.deepEqual(second.versions, []);
  } finally {
    db.close();
  }
});

test("postgres: placeholder conversion skips string literals and comments", () => {
  const sql =
    "SELECT ?, '?' AS lit, \"col?\" FROM t WHERE a = ? -- ?\n AND b = /* ? */ ?";
  assert.equal(
    convertPlaceholders(sql),
    "SELECT $1, '?' AS lit, \"col?\" FROM t WHERE a = $2 -- ?\n AND b = /* ? */ $3"
  );
});

test("postgres: SQLSTATE mapping and wrapPostgresPool client pinning", async () => {
  assert.equal(mapPgError({ code: "23505", message: "dup" }).tag, 0); // Constraint
  assert.equal(mapPgError({ code: "40001", message: "ser" }).tag, 1); // Serialization
  assert.equal(mapPgError({ code: "40P01", message: "deadlock" }).tag, 1); // Serialization
  assert.equal(mapPgError({ code: "57014", message: "timeout" }).tag, 2); // Timeout
  assert.equal(mapPgError({ code: "08006", message: "conn" }).tag, 3); // Connection
  assert.equal(mapPgError({ code: "42601", message: "syntax" }).tag, 4); // Query

  const clientCalls = [];
  let released = false;
  const mockClient = {
    async query(sql, params) {
      clientCalls.push([sql, params]);
      if (sql === "FAIL_DUP") {
        const e = new Error("duplicate key");
        e.code = "23505";
        throw e;
      }
      return { rows: [{ id: "9007199254740993" }], rowCount: 1 };
    },
    release() {
      released = true;
    },
  };
  const mockPool = {
    async query(sql, params) {
      return { rows: [{ sql, params }], rowCount: 2 };
    },
    async connect() {
      return mockClient;
    },
    async end() {},
  };

  const db = wrapPostgresPool(mockPool);
  const rows = await db.query("SELECT * FROM x WHERE id = ?", [DbValue.Int(9n)]);
  assert.equal(rows[0].sql, "SELECT * FROM x WHERE id = $1");
  assert.deepEqual(rows[0].params, ["9"]);

  await assert.rejects(
    () =>
      db.transaction({ std$Db: db }, async (txCtx) => {
        await txCtx.std$Db.execute("INSERT INTO x VALUES (?)", [DbValue.Text("hi")]);
        await txCtx.std$Db.query("FAIL_DUP", []);
      }),
    (err) => err instanceof Fail && (err.value ?? err.payload ?? err.err ?? err._0)?.tag === 0
  );
  assert.equal(released, true);
  assert.equal(clientCalls[0][0], "BEGIN");
  assert.equal(clientCalls[1][0], "INSERT INTO x VALUES ($1)");
  assert.equal(clientCalls[clientCalls.length - 1][0], "ROLLBACK");
});

test("d1: d1Adapter executes queries, returns ExecResult, and maps errors", async () => {
  const mockD1 = {
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async all() {
              return { results: [{ sql, args, v: "ok" }] };
            },
            async run() {
              if (sql.includes("DUP")) {
                throw new Error("UNIQUE constraint failed: t.email");
              }
              return { meta: { changes: 3, last_row_id: 77 } };
            },
          };
        },
        async all() {
          return { results: [{ sql }] };
        },
        async run() {
          return { meta: { changes: 1, last_row_id: 0 } };
        },
      };
    },
  };

  const db = d1Adapter(mockD1);
  const rows = await db.query("SELECT ? AS a", [DbValue.Text("z")]);
  assert.deepEqual(rows[0].args, ["z"]);

  const execRes = await db.execute("INSERT INTO t VALUES (?)", [DbValue.Bool(true)]);
  assert.equal(execRes.rows_affected, 3n);
  assert.deepEqual(execRes.last_insert_id, { tag: 1, _0: 77n });

  await assert.rejects(
    () => db.execute("INSERT DUP", [DbValue.Int(1n)]),
    (err) => err instanceof Fail && (err.value ?? err.payload ?? err.err ?? err._0)?.tag === 0
  );
});

// ---------------------------------------------------------------------------
// Regression tests for P0-8, P0-16, P0-26, P1-4, P1-11, P2-3, P3-5
// ---------------------------------------------------------------------------

test("P0-8: all DB drivers and transaction handles set typed and isBloodScriptDb markers", async () => {
  const sqlite = await createMemoryDb("CREATE TABLE m (id INTEGER PRIMARY KEY)");
  try {
    assert.equal(sqlite.typed, true);
    assert.equal(sqlite.isBloodScriptDb, true);
    await sqlite.transaction({ std$Db: sqlite }, async (txCtx) => {
      assert.notEqual(txCtx.std$Db, sqlite);
      assert.equal(txCtx.std$Db.typed, true);
      assert.equal(txCtx.std$Db.isBloodScriptDb, true);
      await txCtx.std$Db.transaction(txCtx, async (innerCtx) => {
        assert.equal(innerCtx.std$Db.typed, true);
        assert.equal(innerCtx.std$Db.isBloodScriptDb, true);
      });
    });
  } finally {
    sqlite.close();
  }

  const pgMockClient = {
    async query() {
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };
  const pgDb = wrapPostgresPool({
    async query() {
      return { rows: [], rowCount: 0 };
    },
    async connect() {
      return pgMockClient;
    },
    async end() {},
  });
  assert.equal(pgDb.typed, true);
  assert.equal(pgDb.isBloodScriptDb, true);
  await pgDb.transaction({ std$Db: pgDb }, async (txCtx) => {
    assert.equal(txCtx.std$Db.typed, true);
    assert.equal(txCtx.std$Db.isBloodScriptDb, true);
  });

  const d1Db = d1Adapter({
    prepare() {
      return { async all() { return { results: [] }; }, async run() { return { meta: {} }; } };
    },
  });
  assert.equal(d1Db.typed, true);
  assert.equal(d1Db.isBloodScriptDb, true);
});

test("P0-16: fromRowStruct.from_row returns Result and DbRow_decode never double-wraps", () => {
  const UserFromRow = fromRowStruct("User", [
    ["id", "id", "i64"],
    ["name", "name", "str"],
  ]);

  // Direct call to from_row matches trait FromRow -> Result<Self, DbError>
  const directOk = UserFromRow.from_row({ id: 7n, name: "Grace" });
  assert.deepEqual(directOk, { tag: 0, _0: { id: 7n, name: "Grace" } });

  const directErr = UserFromRow.from_row({ id: 7n, name: null });
  assert.equal(directErr.tag, 1);
  assert.equal(directErr._0.tag, 5); // DbError.Decode

  // DbRow_decode with fromRowStruct does NOT double-wrap Ok(Ok(...))
  const decodedOk = DbRow_decode(UserFromRow, { id: 7n, name: "Grace" });
  assert.deepEqual(decodedOk, { tag: 0, _0: { id: 7n, name: "Grace" } });

  const decodedErr = DbRow_decode(UserFromRow, { id: 7n, name: null });
  assert.equal(decodedErr.tag, 1);
  assert.equal(decodedErr._0.tag, 5);

  // Manual impl FromRow returning Result<T, DbError> directly
  const manualFromRow = {
    from_row(row) {
      if (row.ok) return { tag: 0, _0: { custom: row.ok } };
      return { tag: 1, _0: DbError.Decode("custom failure") };
    },
  };
  assert.deepEqual(DbRow_decode(manualFromRow, { ok: "yes" }), {
    tag: 0,
    _0: { custom: "yes" },
  });
  assert.deepEqual(DbRow_decode(manualFromRow, { ok: null }), {
    tag: 1,
    _0: { tag: 5, _0: "custom failure" },
  });

  // Defensive catch when a custom decoder throws Fail
  const throwingDecoder = {
    from_row() {
      throw new Fail(DbError.Decode("thrown decode error"));
    },
  };
  assert.deepEqual(DbRow_decode(throwingDecoder, {}), {
    tag: 1,
    _0: { tag: 5, _0: "thrown decode error" },
  });
});

test("P0-26: sqlite concurrent transactions serialize FIFO and isolate rollback", async () => {
  const db = await createMemoryDb("CREATE TABLE ledger (id INTEGER PRIMARY KEY, owner TEXT)");
  const ctx = { std$Db: db };
  const events = [];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    const txA = db
      .transaction(ctx, async (txCtx) => {
        events.push("A:start");
        txCtx.std$Db.execute("INSERT INTO ledger VALUES (?, ?)", [
          DbValue.Int(1n),
          DbValue.Text("A"),
        ]);
        await sleep(25);
        events.push("A:abort");
        throw new Fail(DbError.Query("abort A"));
      })
      .catch(() => "rolled_back_A");

    const txB = db.transaction(ctx, async (txCtx) => {
      events.push("B:start");
      txCtx.std$Db.execute("INSERT INTO ledger VALUES (?, ?)", [
        DbValue.Int(2n),
        DbValue.Text("B"),
      ]);
      await sleep(10);
      events.push("B:commit");
      return "committed_B";
    });

    const txC = db.transaction(ctx, async (txCtx) => {
      events.push("C:start");
      txCtx.std$Db.execute("INSERT INTO ledger VALUES (?, ?)", [
        DbValue.Int(3n),
        DbValue.Text("C"),
      ]);
      events.push("C:commit");
      return "committed_C";
    });

    const results = await Promise.all([txA, txB, txC]);
    assert.deepEqual(results, ["rolled_back_A", "committed_B", "committed_C"]);
    assert.deepEqual(events, [
      "A:start",
      "A:abort",
      "B:start",
      "B:commit",
      "C:start",
      "C:commit",
    ]);

    const rows = db.query("SELECT id, owner FROM ledger ORDER BY id ASC", []);
    assert.deepEqual(
      rows.map((r) => [DbRow_i64(r, "id")._0, DbRow_str(r, "owner")._0]),
      [
        [2n, "B"],
        [3n, "C"],
      ]
    );

    // Concurrent root execute while a rolling-back transaction is active must not be lost
    const txRoll = db
      .transaction(ctx, async (txCtx) => {
        txCtx.std$Db.execute("INSERT INTO ledger VALUES (?, ?)", [
          DbValue.Int(10n),
          DbValue.Text("roll"),
        ]);
        await sleep(15);
        throw new Fail(DbError.Query("rollback"));
      })
      .catch(() => {});

    const rootWrite = db.execute("INSERT INTO ledger VALUES (?, ?)", [
      DbValue.Int(11n),
      DbValue.Text("outside"),
    ]);

    await Promise.all([txRoll, rootWrite]);
    const afterRows = db.query("SELECT id FROM ledger WHERE id >= 10 ORDER BY id ASC", []);
    assert.deepEqual(
      afterRows.map((r) => DbRow_i64(r, "id")._0),
      [11n]
    );

    // Stale txDb handle rejects after transaction exits
    let leakedTxDb = null;
    await db.transaction(ctx, async (txCtx) => {
      leakedTxDb = txCtx.std$Db;
    });
    assert.throws(
      () => leakedTxDb.query("SELECT 1", []),
      (err) => err instanceof Fail && err.value?.tag === 6
    );
  } finally {
    db.close();
  }
});

test("P0-26: D1 rejects unsafe BigInt values and interactive transactions by default", async () => {
  const seen = [];
  const mockD1 = {
    prepare(sql) {
      return {
        bind(...args) {
          seen.push({ sql, args });
          return {
            async all() {
              return { results: [{ args }] };
            },
            async run() {
              return { meta: { changes: 1, last_row_id: 1 } };
            },
          };
        },
        async all() {
          return { results: [] };
        },
        async run() {
          return { meta: { changes: 0, last_row_id: 0 } };
        },
      };
    },
  };

  const db = d1Adapter(mockD1);

  // Safe integer bounds succeed
  await db.query("SELECT ?, ?", [
    DbValue.Int(9007199254740991n),
    DbValue.Int(-9007199254740991n),
  ]);
  assert.deepEqual(seen[0].args, [9007199254740991, -9007199254740991]);

  // Unsafe BigInt (> MAX_SAFE_INTEGER or < MIN_SAFE_INTEGER) fails instead of corrupting precision
  await assert.rejects(
    () => db.query("SELECT ?", [DbValue.Int(9007199254740992n)]),
    (err) =>
      err instanceof Fail &&
      err.value?.tag === 4 &&
      /safe integer range/i.test(err.value._0)
  );
  await assert.rejects(
    () => db.execute("INSERT INTO t VALUES (?)", [DbValue.Int(-9007199254740992n)]),
    (err) =>
      err instanceof Fail &&
      err.value?.tag === 4 &&
      /safe integer range/i.test(err.value._0)
  );

  // Interactive transaction fails closed with DbError.Failed (tag 6)
  await assert.rejects(
    () =>
      db.transaction({ std$Db: db }, async (txCtx) => {
        await txCtx.std$Db.execute("INSERT INTO t VALUES (1)", []);
      }),
    (err) =>
      err instanceof Fail &&
      err.value?.tag === 6 &&
      /interactive transactions/i.test(err.value._0)
  );

  // Explicit opt-in runs body
  const optInDb = d1Adapter(mockD1, { allowNonAtomicTransaction: true });
  const txOut = await optInDb.transaction({ std$Db: optInDb }, async (txCtx) => {
    assert.equal(txCtx.std$Db.isBloodScriptDb, true);
    return "ok";
  });
  assert.equal(txOut, "ok");
});

test("P0-26: migrateDb supports multi-statement SQL, name version parsing, and non-exec splitting", async () => {
  // 1. SQLite multi-statement migration + inferred version from filename
  const db = await createMemoryDb();
  try {
    const res = await migrateDb(db, [
      {
        name: "002_posts.sql",
        sql: `
          CREATE TABLE posts (id INTEGER PRIMARY KEY, user_id INTEGER);
          CREATE INDEX idx_posts_user ON posts(user_id);
        `,
      },
      {
        name: "001_init.sql",
        sql: `
          CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);
          CREATE TABLE sessions (id INTEGER PRIMARY KEY, token TEXT);
          INSERT INTO users (id, name) VALUES (1, 'a;b');
        `,
      },
    ]);
    assert.equal(res.applied, 2);
    assert.deepEqual(res.versions, [1, 2]);
    assert.equal(db.query("SELECT * FROM users", []).length, 1);
    assert.equal(db.query("SELECT * FROM sessions", []).length, 0);
    assert.equal(db.query("SELECT * FROM posts", []).length, 0);

    // Invalid/missing version throws Fail(DbError.Query) instead of BigInt(NaN)
    await assert.rejects(
      () => migrateDb(db, [{ name: "no_number.sql", sql: "SELECT 1;" }]),
      (err) => err instanceof Fail && err.value?.tag === 4
    );
  } finally {
    db.close();
  }

  // 2. Non-exec DB (e.g. Postgres) splits statements respecting strings, E'...', comments, dollar-quotes
  const executedInTx = [];
  const nonExecMock = {
    async query(sql) {
      if (sql.includes("_bls_migrations")) return [{ version: 1 }];
      return [];
    },
    async execute() {
      return { rows_affected: 0n, last_insert_id: None };
    },
    async transaction(callerCtx, body) {
      const txDb = {
        async execute(sql, args) {
          executedInTx.push({ sql, args });
          return { rows_affected: 1n, last_insert_id: None };
        },
        async query() {
          return [];
        },
      };
      return await body({ ...callerCtx, std$Db: txDb });
    },
  };

  const pgRes = await migrateDb(nonExecMock, [
    { name: "001_already_applied.sql", sql: "CREATE TABLE skip_me (id INT);" },
    {
      name: "002_complex.sql",
      sql: `
        -- leading comment with ;
        CREATE TABLE items (id INT, note TEXT DEFAULT 'a;b''c', esc TEXT DEFAULT E'x\\';y');
        /* outer /* nested ; */ comment ; */
        CREATE FUNCTION f() RETURNS void AS $fn$
        BEGIN
          PERFORM 1;
          PERFORM 2;
        END;
        $fn$ LANGUAGE plpgsql;
        -- trailing comment only;
      `,
    },
  ]);
  assert.equal(pgRes.applied, 1);
  assert.deepEqual(pgRes.versions, [2]);
  // 2 migration statements + 1 INSERT INTO _bls_migrations
  assert.equal(executedInTx.length, 3);
  assert.match(executedInTx[0].sql, /CREATE TABLE items/);
  assert.match(executedInTx[0].sql, /E'x\\';y'/);
  assert.match(executedInTx[1].sql, /CREATE FUNCTION f\(\)/);
  assert.match(executedInTx[1].sql, /PERFORM 1;/);
  assert.match(executedInTx[2].sql, /INSERT INTO _bls_migrations/);
});

test("P1-4: postgres convertPlaceholders handles E-strings, nested comments, dollar-quotes, and JSONB", () => {
  // E'...' / e'...' backslash escapes
  assert.equal(
    convertPlaceholders("SELECT E'don\\'t touch ?' || e'back\\\\' || ?"),
    "SELECT E'don\\'t touch ?' || e'back\\\\' || $1"
  );
  // Identifier ending with E before string literal is NOT an escape string
  assert.equal(
    convertPlaceholders("SELECT CASE WHEN x = ? THEN 'a' ELSE'?' END"),
    "SELECT CASE WHEN x = $1 THEN 'a' ELSE'?' END"
  );

  // Nested block comments
  assert.equal(
    convertPlaceholders("SELECT /* outer /* inner ? */ still ? */ ?"),
    "SELECT /* outer /* inner ? */ still ? */ $1"
  );

  // Dollar-quoted strings vs digit-leading positional parameters
  assert.equal(
    convertPlaceholders("SELECT $$ ? $$, $tag$ ? $tag$, $_1$ ? $_1$, $1$foo$1$, ?"),
    "SELECT $$ ? $$, $tag$ ? $tag$, $_1$ ? $_1$, $1$foo$1$, $1"
  );
  assert.equal(
    convertPlaceholders("SELECT $1$ ? $1$"),
    "SELECT $1$ $1 $1$"
  );

  // JSONB ?|, ?&, and escaped ?? -> literal ?
  assert.equal(
    convertPlaceholders("SELECT data ?? 'k', data ?| ?, data ?& ? WHERE id = ?"),
    "SELECT data ? 'k', data ?| $1, data ?& $2 WHERE id = $3"
  );
});

test("P1-11: postgres wraps tx control errors and destroys poisoned client on ROLLBACK failure", async () => {
  function makePgHarness(queryHandler) {
    const releaseCalls = [];
    const client = {
      async query(sql, params) {
        return await queryHandler(sql, params);
      },
      release(destroy) {
        releaseCalls.push(destroy);
      },
    };
    const pool = {
      async query() {
        return { rows: [], rowCount: 0 };
      },
      async connect() {
        return client;
      },
      async end() {},
    };
    return { db: wrapPostgresPool(pool), releaseCalls };
  }

  // BEGIN failure wrapped as Fail(DbError) and poisons client so dead connection is discarded
  {
    const { db, releaseCalls } = makePgHarness(async (sql) => {
      if (sql === "BEGIN") {
        const e = new Error("connection lost");
        e.code = "08006";
        throw e;
      }
      return { rows: [], rowCount: 0 };
    });
    await assert.rejects(
      () => db.transaction({ std$Db: db }, async () => "never"),
      (err) => err instanceof Fail && err.value?.tag === 3
    );
    assert.deepEqual(releaseCalls, [true]);
  }

  // COMMIT failure (40001 Serialization) wrapped as Fail(DbError.Serialization)
  {
    const { db, releaseCalls } = makePgHarness(async (sql) => {
      if (sql === "COMMIT") {
        const e = new Error("could not serialize");
        e.code = "40001";
        throw e;
      }
      return { rows: [], rowCount: 0 };
    });
    await assert.rejects(
      () => db.transaction({ std$Db: db }, async () => "ok"),
      (err) => err instanceof Fail && err.value?.tag === 1
    );
    assert.deepEqual(releaseCalls, [undefined]);
  }

  // SAVEPOINT and RELEASE SAVEPOINT failures wrapped as Fail(DbError)
  {
    const { db } = makePgHarness(async (sql) => {
      if (sql.startsWith("SAVEPOINT ")) {
        const e = new Error("savepoint failed");
        e.code = "42601";
        throw e;
      }
      return { rows: [], rowCount: 0 };
    });
    await assert.rejects(
      () =>
        db.transaction({ std$Db: db }, async (txCtx) => {
          await txCtx.std$Db.transaction(txCtx, async () => "inner");
        }),
      (err) => err instanceof Fail && err.value?.tag === 4
    );
  }
  {
    const { db } = makePgHarness(async (sql) => {
      if (sql.startsWith("RELEASE SAVEPOINT ")) {
        const e = new Error("release failed");
        e.code = "40001";
        throw e;
      }
      return { rows: [], rowCount: 0 };
    });
    await assert.rejects(
      () =>
        db.transaction({ std$Db: db }, async (txCtx) => {
          await txCtx.std$Db.transaction(txCtx, async () => "inner");
        }),
      (err) => err instanceof Fail && err.value?.tag === 1
    );
  }

  // Failed ROLLBACK destroys poisoned connection via client.release(true)
  {
    const { db, releaseCalls } = makePgHarness(async (sql) => {
      if (sql === "ROLLBACK") {
        throw new Error("socket closed during rollback");
      }
      return { rows: [], rowCount: 0 };
    });
    await assert.rejects(
      () =>
        db.transaction({ std$Db: db }, async () => {
          throw new Fail(DbError.Query("original body error"));
        }),
      (err) => err instanceof Fail && err.value?.tag === 4 && err.value._0 === "original body error"
    );
    assert.deepEqual(releaseCalls, [true]);
  }
});

test("P2-3: DbRow accessors ignore prototype chain properties like toString and __proto__", () => {
  const row = { id: 1n };

  const toStrErr = DbRow_str(row, "toString");
  assert.equal(toStrErr.tag, 1);
  assert.equal(toStrErr._0.tag, 5);
  assert.match(toStrErr._0._0, /got undefined/);

  assert.deepEqual(DbRow_opt_str(row, "toString"), { tag: 0, _0: None });
  assert.deepEqual(DbRow_opt_str(row, "__proto__"), { tag: 0, _0: None });
  assert.deepEqual(DbRow_opt_str(row, "constructor"), { tag: 0, _0: None });

  const protoErr = DbRow_str(row, "__proto__");
  assert.equal(protoErr.tag, 1);
  assert.equal(protoErr._0.tag, 5);
  assert.match(protoErr._0._0, /got undefined/);
});

test("P3-5: sqlite last_insert_id is only populated for INSERT/REPLACE with changes > 0", async () => {
  const db = await createMemoryDb("CREATE TABLE docs (id INTEGER PRIMARY KEY, body TEXT)");
  try {
    const ins = db.execute("INSERT INTO docs (id, body) VALUES (?, ?)", [
      DbValue.Int(10n),
      DbValue.Text("v1"),
    ]);
    assert.equal(ins.rows_affected, 1n);
    assert.deepEqual(ins.last_insert_id, { tag: 1, _0: 10n });

    // UPDATE must NOT leak stale lastInsertRowid = 10n
    const upd = db.execute("UPDATE docs SET body = ? WHERE id = ?", [
      DbValue.Text("v2"),
      DbValue.Int(10n),
    ]);
    assert.equal(upd.rows_affected, 1n);
    assert.deepEqual(upd.last_insert_id, None);

    // INSERT OR IGNORE with 0 changes must NOT leak stale rowid
    const ign = db.execute("INSERT OR IGNORE INTO docs (id, body) VALUES (?, ?)", [
      DbValue.Int(10n),
      DbValue.Text("dup"),
    ]);
    assert.equal(ign.rows_affected, 0n);
    assert.deepEqual(ign.last_insert_id, None);

    // DELETE must NOT leak stale rowid
    const del = db.execute("DELETE FROM docs WHERE id = ?", [DbValue.Int(10n)]);
    assert.equal(del.rows_affected, 1n);
    assert.deepEqual(del.last_insert_id, None);

    // DDL must return None
    const ddl = db.execute("CREATE TABLE docs_extra (id INTEGER PRIMARY KEY)", []);
    assert.deepEqual(ddl.last_insert_id, None);

    // Leading comments + INSERT and REPLACE DO return Some(rowid)
    const commentedIns = db.execute(
      "-- insert comment\n/* block comment */ INSERT INTO docs (id, body) VALUES (?, ?)",
      [DbValue.Int(20n), DbValue.Text("v3")]
    );
    assert.deepEqual(commentedIns.last_insert_id, { tag: 1, _0: 20n });

    const rep = db.execute("  REPLACE INTO docs (id, body) VALUES (?, ?)", [
      DbValue.Int(20n),
      DbValue.Text("v4"),
    ]);
    assert.deepEqual(rep.last_insert_id, { tag: 1, _0: 20n });
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// Worker-thread file-backed SQLite + cross-process concurrency regression probes
// ---------------------------------------------------------------------------

function waitForChildReady(child, marker = "LOCKED") {
  return new Promise((resolve, reject) => {
    let stdoutBuf = "";
    let stderrBuf = "";
    let settled = false;

    const onStdout = (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      if (!settled && stdoutBuf.includes(marker)) {
        settled = true;
        cleanup();
        resolve();
      }
    };
    const onStderr = (chunk) => {
      stderrBuf += chunk.toString("utf8");
    };
    const onError = (err) => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(err);
      }
    };
    const onExit = (code) => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(
          new Error(
            `child exited (${code}) before "${marker}". stdout=${stdoutBuf} stderr=${stderrBuf}`
          )
        );
      }
    };
    function cleanup() {
      child.stdout.off("data", onStdout);
      child.stderr.off("data", onStderr);
      child.off("error", onError);
      child.off("exit", onExit);
    }

    child.stdout.on("data", onStdout);
    child.stderr.on("data", onStderr);
    child.on("error", onError);
    child.on("exit", onExit);
  });
}

function waitForChildExit(child) {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => resolve(code));
  });
}

test("sqlite worker mode: file-backed parity, routing, tx isolation, errors, migrateDb, stats", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bls-sqlite-worker-"));
  const dbPath = path.join(tmpDir, "app.db");
  const db = await openSqlite(dbPath, { busyTimeoutMs: 5000 });
  const ctx = { std$Db: db };
  try {
    assert.equal(db.typed, true);
    assert.equal(db.isBloodScriptDb, true);

    // Invalid txMode fails closed
    await assert.rejects(
      () => openSqlite(":memory:", { txMode: "bogus" }),
      (err) => err instanceof Fail && err.value?.tag === 4
    );

    // Invalid DB path maps to DbError.Connection across worker boundary
    await assert.rejects(
      () => openSqlite(path.join(tmpDir, "no-such-dir", "bad.db")),
      (err) => err instanceof Fail && err.value?.tag === 3
    );

    // migrateDb works cleanly with async txDb.exec in worker mode
    const mig = await migrateDb(db, [
      {
        name: "001_init.sql",
        sql: `
          CREATE TABLE items (
            id INTEGER PRIMARY KEY,
            big_int INTEGER,
            flag INTEGER,
            ratio REAL,
            label TEXT UNIQUE,
            blob BLOB
          );
          CREATE TABLE ledger (id INTEGER PRIMARY KEY, owner TEXT);
        `,
      },
    ]);
    assert.equal(mig.applied, 1);

    // Typed DbValue round-trip including 64-bit BigInt and Uint8Array
    const big = 9007199254740993n;
    const rawBytes = new Uint8Array([1, 2, 3, 255]);
    const ins = await db.execute(
      "INSERT INTO items (id, big_int, flag, ratio, label, blob) VALUES (?, ?, ?, ?, ?, ?)",
      [
        DbValue.Int(1n),
        DbValue.Int(big),
        DbValue.Bool(true),
        DbValue.Float(3.14),
        DbValue.Text("hello"),
        DbValue.Bytes(rawBytes),
      ]
    );
    assert.equal(ins.rows_affected, 1n);
    assert.deepEqual(ins.last_insert_id, { tag: 1, _0: 1n });

    // Read-only SELECT on WAL reader immediately sees committed write
    const rows = await db.query("SELECT * FROM items WHERE id = ?", [DbValue.Int(1n)]);
    assert.equal(rows.length, 1);
    assert.deepEqual(DbRow_i64(rows[0], "big_int"), { tag: 0, _0: big });
    assert.deepEqual(DbRow_bool(rows[0], "flag"), { tag: 0, _0: true });
    assert.deepEqual(DbRow_f64(rows[0], "ratio"), { tag: 0, _0: 3.14 });
    assert.deepEqual(DbRow_str(rows[0], "label"), { tag: 0, _0: "hello" });
    assert.deepEqual(DbRow_bytes(rows[0], "blob"), { tag: 0, _0: rawBytes });

    // Mutating queries via db.query(...) route to writer (never hit SQLITE_READONLY)
    const retIns = await db.query(
      "INSERT INTO items (id, label) VALUES (?, ?) RETURNING id, label",
      [DbValue.Int(2n), DbValue.Text("from-returning")]
    );
    assert.equal(retIns.length, 1);
    assert.equal(DbRow_i64(retIns[0], "id")._0, 2n);

    const retCteIns = await db.query(
      "WITH src(id, lbl) AS (SELECT 3, 'from-cte-insert') INSERT INTO items (id, label) SELECT id, lbl FROM src RETURNING id, label",
      []
    );
    assert.equal(retCteIns.length, 1);
    assert.equal(DbRow_str(retCteIns[0], "label")._0, "from-cte-insert");

    const retUpd = await db.query(
      "UPDATE items SET label = ? WHERE id = ? RETURNING label",
      [DbValue.Text("updated-cte"), DbValue.Int(3n)]
    );
    assert.equal(DbRow_str(retUpd[0], "label")._0, "updated-cte");

    const retDel = await db.query(
      "DELETE FROM items WHERE id = ? RETURNING id",
      [DbValue.Int(3n)]
    );
    assert.equal(DbRow_i64(retDel[0], "id")._0, 3n);

    // Read-only WITH ... SELECT routes to reader and succeeds
    const cteSel = await db.query(
      "WITH c AS (SELECT id, label FROM items) SELECT id, label FROM c ORDER BY id ASC",
      []
    );
    assert.deepEqual(
      cteSel.map((r) => DbRow_i64(r, "id")._0),
      [1n, 2n]
    );

    // Constraint error maps to Fail(DbError.Constraint) across worker boundary
    await assert.rejects(
      () =>
        db.execute("INSERT INTO items (id, label) VALUES (?, ?)", [
          DbValue.Int(99n),
          DbValue.Text("hello"),
        ]),
      (err) => err instanceof Fail && err.value?.tag === 0
    );

    // Read-your-own-writes isolation inside transaction + MVCC isolation on reader
    let leakedTxDb = null;
    await db.transaction(ctx, async (txCtx) => {
      leakedTxDb = txCtx.std$Db;
      assert.equal(txCtx.std$Db.typed, true);
      assert.equal(txCtx.std$Db.isBloodScriptDb, true);

      await txCtx.std$Db.execute("INSERT INTO ledger VALUES (?, ?)", [
        DbValue.Int(1n),
        DbValue.Text("uncommitted"),
      ]);
      // Inside tx: writer sees its own uncommitted insert
      const insideRows = await txCtx.std$Db.query("SELECT id FROM ledger", []);
      assert.equal(insideRows.length, 1);

      // Outside tx: WAL reader sees committed snapshot (0 rows, no dirty read, no deadlock)
      const outsideRows = await db.query("SELECT id FROM ledger", []);
      assert.equal(outsideRows.length, 0);

      // Nested savepoint rollback preserves outer insert
      await assert.rejects(() =>
        txCtx.std$Db.transaction(txCtx, async (innerCtx) => {
          await innerCtx.std$Db.execute("INSERT INTO ledger VALUES (?, ?)", [
            DbValue.Int(2n),
            DbValue.Text("nested-abort"),
          ]);
          throw new Fail(DbError.Query("inner abort"));
        })
      );
    });

    // After commit: WAL reader immediately sees row 1 (and NOT rolled-back row 2)
    const committedRows = await db.query("SELECT id FROM ledger ORDER BY id ASC", []);
    assert.deepEqual(
      committedRows.map((r) => DbRow_i64(r, "id")._0),
      [1n]
    );

    // Stale txDb handle rejects with DbError.Failed (tag 6)
    await assert.rejects(
      () => leakedTxDb.query("SELECT 1", []),
      (err) => err instanceof Fail && err.value?.tag === 6
    );

    // Concurrent root execute while a rolling-back tx is active is NOT lost
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const txRoll = db
      .transaction(ctx, async (txCtx) => {
        await txCtx.std$Db.execute("INSERT INTO ledger VALUES (?, ?)", [
          DbValue.Int(10n),
          DbValue.Text("roll"),
        ]);
        await sleep(20);
        throw new Fail(DbError.Query("rollback"));
      })
      .catch(() => {});
    const rootWrite = db.execute("INSERT INTO ledger VALUES (?, ?)", [
      DbValue.Int(11n),
      DbValue.Text("outside"),
    ]);
    await Promise.all([txRoll, rootWrite]);
    const ledgerAfter = await db.query("SELECT id FROM ledger WHERE id >= 10 ORDER BY id ASC", []);
    assert.deepEqual(
      ledgerAfter.map((r) => DbRow_i64(r, "id")._0),
      [11n]
    );

    // dbTransactionResult rolls back on Err and commits on Ok
    const errRes = await dbTransactionResult(ctx, async (txCtx) => {
      await txCtx.std$Db.execute("INSERT INTO ledger VALUES (?, ?)", [
        DbValue.Int(20n),
        DbValue.Text("err"),
      ]);
      return { tag: 1, _0: DbError.Query("domain err") };
    });
    assert.equal(errRes.tag, 1);
    assert.equal((await db.query("SELECT id FROM ledger WHERE id = 20", [])).length, 0);

    // Synchronous stats() reflects prepared statement cache activity
    const s = db.stats();
    assert.ok(s.misses > 0);
    assert.ok(s.size > 0);
    assert.equal(s.txDepth, 0);
  } finally {
    await db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("sqlite worker mode: idle unref allows process exit without calling db.close()", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bls-sqlite-unref-"));
  const dbPath = path.join(tmpDir, "idle.db");
  const modUrl = pathToFileURL(path.resolve("runtime/db_sqlite.js")).href;
  const script = `
    (async () => {
      const { openSqlite, DbValue } = await import(${JSON.stringify(modUrl)});
      const db = await openSqlite(${JSON.stringify(dbPath)}, { busyTimeoutMs: 5000 });
      await db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
      await db.execute("INSERT INTO t VALUES (?, ?)", [DbValue.Int(1n), DbValue.Text("ok")]);
      const rows = await db.query("SELECT v FROM t WHERE id = ?", [DbValue.Int(1n)]);
      if (rows.length !== 1 || rows[0].v !== "ok") process.exit(2);
      // Intentionally omit db.close() to verify worker.unref() allows clean process exit.
    })();
  `;
  try {
    const child = spawn(process.execPath, ["-e", script], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, 5000);
    try {
      const code = await waitForChildExit(child);
      assert.equal(code, 0, "idle sqlite worker should unref and let process exit cleanly");
    } finally {
      clearTimeout(timer);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Probe A: cross-process BEGIN IMMEDIATE waits on busy_timeout without SQLITE_BUSY_SNAPSHOT", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bls-sqlite-probe-a-"));
  const dbPath = path.join(tmpDir, "probe_a.db");
  const db = await openSqlite(dbPath, { busyTimeoutMs: 5000 });
  const ctx = { std$Db: db };
  let child = null;

  try {
    await db.exec(
      "CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, seen_count INTEGER NOT NULL)"
    );

    const childScript = `
      (async () => {
        const { DatabaseSync } = await import("node:sqlite");
        const raw = new DatabaseSync(${JSON.stringify(dbPath)});
        raw.exec("PRAGMA busy_timeout = 5000;");
        raw.exec("BEGIN IMMEDIATE;");
        const before = raw.prepare("SELECT COUNT(*) AS cnt FROM events").all();
        process.stdout.write("LOCKED\\n");
        await new Promise((r) => setTimeout(r, 400));
        raw.prepare("INSERT INTO events (source, seen_count) VALUES (?, ?)").run("child", before[0].cnt);
        raw.exec("COMMIT;");
        raw.close();
      })();
    `;

    child = spawn(process.execPath, ["-e", childScript], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    await waitForChildReady(child, "LOCKED");

    const t0 = performance.now();
    await db.transaction(ctx, async (txCtx) => {
      // SELECT then INSERT inside transaction: deferred BEGIN would fail immediately
      // with SQLITE_BUSY_SNAPSHOT; BEGIN IMMEDIATE waits cleanly for child's commit.
      const seen = await txCtx.std$Db.query("SELECT COUNT(*) AS cnt FROM events", []);
      const count = DbRow_i64(seen[0], "cnt")._0;
      await txCtx.std$Db.execute(
        "INSERT INTO events (source, seen_count) VALUES (?, ?)",
        [DbValue.Text("parent"), DbValue.Int(count)]
      );
    });
    const elapsedMs = performance.now() - t0;

    const exitCode = await waitForChildExit(child);
    assert.equal(exitCode, 0, "child writer process must commit and exit cleanly");
    assert.ok(
      elapsedMs >= 250,
      `expected parent BEGIN IMMEDIATE to wait for child lock (~400ms), got ${elapsedMs.toFixed(1)}ms`
    );

    const rows = await db.query(
      "SELECT source, seen_count FROM events ORDER BY id ASC",
      []
    );
    assert.deepEqual(
      rows.map((r) => [DbRow_str(r, "source")._0, DbRow_i64(r, "seen_count")._0]),
      [
        ["child", 0n],
        ["parent", 1n],
      ]
    );
  } finally {
    if (child && child.exitCode === null) {
      child.kill("SIGKILL");
    }
    await db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Probe B: event loop stays non-blocking and WAL reader stays fast under cross-process write lock", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bls-sqlite-probe-b-"));
  const dbPath = path.join(tmpDir, "probe_b.db");
  const db = await openSqlite(dbPath, { busyTimeoutMs: 5000 });
  let child = null;

  try {
    await db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT NOT NULL)");
    await db.execute("INSERT INTO items (id, val) VALUES (?, ?)", [
      DbValue.Int(1n),
      DbValue.Text("seed"),
    ]);

    const childScript = `
      (async () => {
        const { DatabaseSync } = await import("node:sqlite");
        const raw = new DatabaseSync(${JSON.stringify(dbPath)});
        raw.exec("PRAGMA busy_timeout = 5000;");
        raw.exec("BEGIN IMMEDIATE;");
        process.stdout.write("LOCKED\\n");
        await new Promise((r) => setTimeout(r, 500));
        raw.prepare("INSERT INTO items (id, val) VALUES (?, ?)").run(2, "child");
        raw.exec("COMMIT;");
        raw.close();
      })();
    `;

    child = spawn(process.execPath, ["-e", childScript], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    await waitForChildReady(child, "LOCKED");

    const beats = [];
    const tStart = performance.now();
    const timer = setInterval(() => {
      beats.push(performance.now());
    }, 20);

    let writeSettled = false;
    const writeStart = performance.now();
    const writePromise = db
      .execute("INSERT INTO items (id, val) VALUES (?, ?)", [
        DbValue.Int(3n),
        DbValue.Text("parent"),
      ])
      .then((res) => {
        writeSettled = true;
        return { res, elapsedMs: performance.now() - writeStart };
      });

    // Give writer worker a moment to block inside SQLite busy_timeout on child's lock
    await new Promise((r) => setTimeout(r, 40));

    const readStart = performance.now();
    const readRows = await db.query("SELECT id, val FROM items ORDER BY id ASC", []);
    const readElapsedMs = performance.now() - readStart;
    const writeSettledDuringRead = writeSettled;

    const { res: writeRes, elapsedMs: writeElapsedMs } = await writePromise;
    const tEnd = performance.now();
    clearInterval(timer);

    const exitCode = await waitForChildExit(child);
    assert.equal(exitCode, 0, "child writer process must exit cleanly");

    // 1. Heartbeats kept firing smoothly while writer worker was blocked (~500ms)
    const timeline = [tStart, ...beats, tEnd];
    let maxGapMs = 0;
    for (let i = 1; i < timeline.length; i++) {
      const gap = timeline[i] - timeline[i - 1];
      if (gap > maxGapMs) maxGapMs = gap;
    }
    assert.ok(
      beats.length >= 10,
      `expected >= 10 heartbeats during ~500ms lock, got ${beats.length}`
    );
    assert.ok(
      maxGapMs < 150,
      `event loop blocked! max heartbeat gap was ${maxGapMs.toFixed(1)}ms (limit < 150ms)`
    );

    // 2. Concurrent WAL reader SELECT finished fast while writer was still locked
    assert.equal(
      writeSettledDuringRead,
      false,
      "WAL reader SELECT must complete while parent INSERT is still waiting on child's write lock"
    );
    assert.ok(
      readElapsedMs < 100,
      `WAL reader SELECT took ${readElapsedMs.toFixed(1)}ms (limit < 100ms)`
    );
    assert.deepEqual(
      readRows.map((r) => [DbRow_i64(r, "id")._0, DbRow_str(r, "val")._0]),
      [[1n, "seed"]]
    );

    // 3. Parent INSERT succeeded cleanly right after child committed
    assert.ok(
      writeElapsedMs >= 300,
      `expected parent INSERT to wait for ~500ms child lock, got ${writeElapsedMs.toFixed(1)}ms`
    );
    assert.equal(writeRes.rows_affected, 1n);
    assert.deepEqual(writeRes.last_insert_id, { tag: 1, _0: 3n });

    const finalRows = await db.query("SELECT id, val FROM items ORDER BY id ASC", []);
    assert.deepEqual(
      finalRows.map((r) => [DbRow_i64(r, "id")._0, DbRow_str(r, "val")._0]),
      [
        [1n, "seed"],
        [2n, "child"],
        [3n, "parent"],
      ]
    );
  } finally {
    if (child && child.exitCode === null) {
      child.kill("SIGKILL");
    }
    await db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("postgres: stale txDb and savepoint handles reject after scope exit", async () => {
  const client = {
    async query() {
      return { rows: [{ ok: 1 }], rowCount: 1 };
    },
    release() {},
  };
  const db = wrapPostgresPool({
    async query() {
      return { rows: [], rowCount: 0 };
    },
    async connect() {
      return client;
    },
    async end() {},
  });

  let leakedOuter = null;
  let leakedInner = null;

  await db.transaction({ std$Db: db }, async (txCtx) => {
    leakedOuter = txCtx.std$Db;
    await txCtx.std$Db.transaction(txCtx, async (innerCtx) => {
      leakedInner = innerCtx.std$Db;
      await innerCtx.std$Db.query("SELECT 1", []);
    });

    // Inner savepoint handle is now stale even while outer tx is still active
    for (const op of [
      () => leakedInner.query("SELECT 1", []),
      () => leakedInner.execute("DELETE FROM t", []),
      () => leakedInner.transaction(txCtx, async () => "nope"),
    ]) {
      await assert.rejects(op, (err) => err instanceof Fail && err.value?.tag === 6);
    }

    // Outer handle is still active
    const outerRows = await txCtx.std$Db.query("SELECT 1", []);
    assert.equal(outerRows.length, 1);
  });

  // Outer handle is now stale after commit
  for (const op of [
    () => leakedOuter.query("SELECT 1", []),
    () => leakedOuter.execute("DELETE FROM t", []),
    () => leakedOuter.transaction({ std$Db: db }, async () => "nope"),
  ]) {
    await assert.rejects(op, (err) => err instanceof Fail && err.value?.tag === 6);
  }
});

test("DbRow_* unwraps server_core createRow wrappers cleanly", () => {
  const wrapped = createRow({ id: 42n, str: "col-named-str", raw: "col-named-raw", note: null });
  assert.deepEqual(DbRow_i64(wrapped, "id"), { tag: 0, _0: 42n });
  assert.deepEqual(DbRow_str(wrapped, "str"), { tag: 0, _0: "col-named-str" });
  assert.deepEqual(DbRow_str(wrapped, "raw"), { tag: 0, _0: "col-named-raw" });
  assert.deepEqual(DbRow_opt_str(wrapped, "note"), { tag: 0, _0: None });
  assert.equal(DbRow_str(wrapped, "toString").tag, 1);
});

test("migrateDb concurrent TOCTOU re-check, BIGINT versions, and direct-mode db.exec tx lock", async () => {
  const db = await createMemoryDb();
  try {
    const migrations = [
      {
        version: 20260401120000,
        name: "20260401120000_big_version.sql",
        sql: "CREATE TABLE big_ver (id INTEGER PRIMARY KEY);",
      },
    ];
    const [r1, r2] = await Promise.all([
      migrateDb(db, migrations),
      migrateDb(db, migrations),
    ]);
    assert.equal(r1.applied + r2.applied, 1);
    assert.deepEqual([...r1.versions, ...r2.versions], [20260401120000]);

    // Direct-mode db.exec serializes behind active transactions
    db.exec("CREATE TABLE exec_lock (id INTEGER PRIMARY KEY)");
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const txRoll = db
      .transaction({ std$Db: db }, async (txCtx) => {
        txCtx.std$Db.execute("INSERT INTO exec_lock VALUES (?)", [DbValue.Int(1n)]);
        await sleep(20);
        throw new Fail(DbError.Query("rollback"));
      })
      .catch(() => {});
    const rootExec = db.exec("INSERT INTO exec_lock VALUES (2)");
    await Promise.all([txRoll, rootExec]);
    const rows = db.query("SELECT id FROM exec_lock ORDER BY id ASC", []);
    assert.deepEqual(
      rows.map((r) => DbRow_i64(r, "id")._0),
      [2n]
    );
  } finally {
    db.close();
  }
});

test("WAL multi-reader pool scales lazily and distributes concurrent reads across reader workers", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-sqlite-pool-"));
  const dbPath = path.join(dir, "pool.sqlite");
  const heavyReadSql = `
    WITH RECURSIVE cnt(x) AS (
      SELECT 1
      UNION ALL
      SELECT x + 1 FROM cnt WHERE x < 120000
    )
    SELECT SUM(x * x) AS total FROM cnt
  `;

  try {
    const setupDb = await openSqlite(dbPath, { wal: true, readerPoolSize: 1 });
    await setupDb.exec("CREATE TABLE IF NOT EXISTS seed (id INTEGER PRIMARY KEY)");
    await setupDb.close();

    const singleDb = await openSqlite(dbPath, { wal: true, readerPoolSize: 1, eagerReaders: false });
    const singleRows = await Promise.all(Array.from({ length: 12 }, () => singleDb.query(heavyReadSql, [])));
    const singleStats = singleDb.stats();
    await singleDb.close();

    assert.equal(singleStats.readers, 1);
    assert.equal(singleStats.readerPoolSize, 1);
    assert.equal(singleStats.misses, 1);
    assert.equal(singleStats.hits, 11);
    const expectedTotal = DbRow_i64(singleRows[0][0], "total")._0;

    const poolDb = await openSqlite(dbPath, { wal: true, readerPoolSize: 4, eagerReaders: false });
    assert.equal(poolDb.stats().readers, 1);
    assert.equal(poolDb.stats().readerPoolSize, 4);

    const poolRows = await Promise.all(Array.from({ length: 12 }, () => poolDb.query(heavyReadSql, [])));
    const afterStats = poolDb.stats();
    await poolDb.close();

    for (const rows of poolRows) {
      assert.equal(DbRow_i64(rows[0], "total")._0, expectedTotal);
    }
    assert.ok(
      afterStats.readers >= 2 && afterStats.readers <= 4,
      `expected readers to scale lazily into 2..4, got ${afterStats.readers}`
    );
    // Each reader worker owns its own prepared-statement LRU cache, so >=2 misses proves multi-worker execution.
    assert.ok(
      afterStats.misses >= 2,
      `expected >=2 distinct reader caches to execute heavyReadSql, got misses=${afterStats.misses}`
    );
    assert.equal(afterStats.hits + afterStats.misses, 12);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("WAL multi-reader pool stays responsive under cross-process BEGIN IMMEDIATE lock", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-sqlite-xproc-"));
  const dbPath = path.join(dir, "xproc.sqlite");

  try {
    const db = await openSqlite(dbPath, { wal: true, readerPoolSize: 4, eagerReaders: true });
    await db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT)");
    await db.execute("INSERT INTO items (id, val) VALUES (?, ?)", [DbValue.Int(1n), DbValue.Text("hello")]);
    assert.equal(db.stats().readers, 4);

    const lockScript = `
      const isBun = typeof globalThis.Bun !== "undefined";
      const d = isBun
        ? new (await import("bun:sqlite")).Database(${JSON.stringify(dbPath)})
        : new (await import("node:sqlite")).DatabaseSync(${JSON.stringify(dbPath)});
      d.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
      d.exec("BEGIN IMMEDIATE");
      d.prepare("INSERT INTO items (id, val) VALUES (2, 'locked')").run();
      process.stdout.write("LOCKED\\n");
      setTimeout(() => { d.exec("COMMIT"); d.close(); }, 400);
    `;
    const args = typeof globalThis.Bun !== "undefined"
      ? ["-e", lockScript]
      : ["--no-warnings", "--input-type=module", "-e", lockScript];
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    await waitForChildReady(child, "LOCKED");

    const t0 = performance.now();
    const results = await Promise.all(
      Array.from({ length: 4 }, () => db.query("SELECT val FROM items WHERE id = ?", [DbValue.Int(1n)]))
    );
    const readMs = performance.now() - t0;

    assert.equal(results.length, 4);
    assert.equal(DbRow_str(results[0][0], "val")._0, "hello");
    assert.ok(readMs < 350, `expected 4 concurrent reads to bypass 400ms write lock, took ${readMs.toFixed(1)}ms`);

    assert.equal(await waitForChildExit(child), 0);
    await db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("idle unref() with multi-reader eagerReaders allows child process to exit without db.close()", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-sqlite-unref-pool-"));
  const dbPath = path.join(dir, "unref.sqlite");
  const modUrl = new URL("./db_sqlite.js", import.meta.url).href;

  try {
    const script = `
      import { openSqlite } from ${JSON.stringify(modUrl)};
      const db = await openSqlite(${JSON.stringify(dbPath)}, {
        wal: true,
        readerPoolSize: 3,
        eagerReaders: true,
      });
      await db.exec("CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY)");
      await db.query("SELECT 1 AS ok", []);
    `;
    const args = typeof globalThis.Bun !== "undefined"
      ? ["-e", script]
      : ["--no-warnings", "--input-type=module", "-e", script];
    const child = spawn(process.execPath, args, { stdio: "ignore" });
    const exitCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("child hung instead of exiting on idle unref()"));
      }, 5000);
      child.once("exit", (code) => { clearTimeout(timer); resolve(code); });
      child.once("error", (err) => { clearTimeout(timer); reject(err); });
    });
    assert.equal(exitCode, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("db.close() mid-burst while lazy readers are spawning closes cleanly with 0 unhandled rejections", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-sqlite-close-burst-"));
  const dbPath = path.join(dir, "burst.sqlite");
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);

  try {
    const db = await openSqlite(dbPath, { wal: true, readerPoolSize: 4, eagerReaders: false });
    await db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
    const heavyReadSql = `
      WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 80000)
      SELECT SUM(x) AS s FROM cnt
    `;
    const burst = Promise.allSettled(Array.from({ length: 12 }, () => db.query(heavyReadSql, [])));
    await db.close();
    const settled = await burst;
    await new Promise((r) => setImmediate(r));

    await assert.rejects(() => db.query("SELECT 1", []));
    assert.equal(unhandled.length, 0, `expected 0 unhandled rejections, got ${unhandled.length}`);
    assert.equal(settled.length, 12);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("DbRow_bytes decodes Cloudflare workerd D1 number[] BLOB arrays cleanly", () => {
  const row = { bin: [0, 1, 127, 128, 255], opt: [9, 8, 7], bad: [256] };
  const got = DbRow_bytes(row, "bin");
  assert.equal(got.tag, 0);
  assert.deepEqual(Array.from(got._0), [0, 1, 127, 128, 255]);
  const opt = DbRow_opt_bytes(row, "opt");
  assert.equal(opt.tag, 0);
  assert.equal(opt._0.tag, 1);
  assert.deepEqual(Array.from(opt._0._0), [9, 8, 7]);
  assert.equal(DbRow_bytes(row, "bad").tag, 1);
});

test("sqlite non-worker close() is idempotent and worker tx closes scope before COMMIT/ROLLBACK IPC", async () => {
  const mem = await createMemoryDb("CREATE TABLE t (id INTEGER PRIMARY KEY)");
  mem.close();
  assert.doesNotThrow(() => mem.close());

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bls-sqlite-scope-race-"));
  const dbPath = path.join(dir, "race.db");
  const db = await openSqlite(dbPath, { wal: true, readerPoolSize: 0 });
  try {
    await db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
    let lateWriteErr = null;
    await db.transaction({ std$Db: db }, async (txCtx) => {
      await txCtx.std$Db.execute("INSERT INTO t VALUES (?)", [DbValue.Int(1n)]);
      // Schedule an unawaited write two microtasks out so it fires right as body() settles
      // while COMMIT IPC is still in flight to the SQLite worker thread.
      lateWriteErr = Promise.resolve()
        .then(() => Promise.resolve())
        .then(() => txCtx.std$Db.execute("INSERT INTO t VALUES (?)", [DbValue.Int(2n)]))
        .then(
          () => null,
          (err) => err
        );
    });
    const commitRaceErr = await lateWriteErr;
    assert.ok(commitRaceErr instanceof Fail && commitRaceErr.value?.tag === 6);
    const rows = await db.query("SELECT id FROM t ORDER BY id", []);
    assert.deepEqual(rows.map((r) => DbRow_i64(r, "id")._0), [1n]);

    // Same for rollback path (fires while ROLLBACK IPC is in flight)
    let lateRollbackErr = null;
    await assert.rejects(
      () =>
        db.transaction({ std$Db: db }, async (txCtx) => {
          await txCtx.std$Db.execute("INSERT INTO t VALUES (?)", [DbValue.Int(3n)]);
          lateRollbackErr = Promise.resolve()
            .then(() => Promise.resolve())
            .then(() => txCtx.std$Db.execute("INSERT INTO t VALUES (?)", [DbValue.Int(4n)]))
            .then(
              () => null,
              (err) => err
            );
          throw new Fail(DbError.Query("abort"));
        }),
      (err) => err instanceof Fail && err.value?.tag === 4
    );
    const rollbackRaceErr = await lateRollbackErr;
    assert.ok(rollbackRaceErr instanceof Fail && rollbackRaceErr.value?.tag === 6);
    const rowsAfter = await db.query("SELECT id FROM t ORDER BY id", []);
    assert.deepEqual(rowsAfter.map((r) => DbRow_i64(r, "id")._0), [1n]);
  } finally {
    await db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("postgres: connectPostgres attaches error listener and migrateDb acquires advisory xact lock", async () => {
  const { EventEmitter } = await import("node:events");

  // 1. Default error listener prevents unhandled 'error' crash
  const pool1 = Object.assign(new EventEmitter(), {
    async query() { return { rows: [], rowCount: 0 }; },
    async connect() {
      return { async query() { return { rows: [], rowCount: 0 }; }, release() {} };
    },
    async end() {},
  });
  await connectPostgres(pool1);
  assert.doesNotThrow(() => pool1.emit("error", new Error("idle reset")));

  // 2. Custom opts.onError receives pool errors
  const seenErrors = [];
  const pool2 = Object.assign(new EventEmitter(), {
    async query() { return { rows: [], rowCount: 0 }; },
    async connect() {
      return { async query() { return { rows: [], rowCount: 0 }; }, release() {} };
    },
    async end() {},
  });
  await connectPostgres(pool2, { onError: (e) => seenErrors.push(e.message) });
  pool2.emit("error", new Error("custom-idle-err"));
  assert.deepEqual(seenErrors, ["custom-idle-err"]);

  // 3. migrateDb acquires pg_advisory_xact_lock before checking _bls_migrations inside tx
  const txSql = [];
  const pgPool = {
    async query() { return { rows: [], rowCount: 0 }; },
    async connect() {
      return {
        async query(sql) {
          txSql.push(sql);
          return { rows: [], rowCount: 0 };
        },
        release() {},
      };
    },
    async end() {},
  };
  const pgDb = wrapPostgresPool(pgPool);
  assert.equal(pgDb.dialect, "postgres");
  await migrateDb(pgDb, [{ version: 1, name: "001_init.sql", sql: "CREATE TABLE x (id INT);" }]);
  const lockIdx = txSql.findIndex((s) => s.includes("pg_advisory_xact_lock(7283910421849301)"));
  const checkIdx = txSql.findIndex((s) => s.includes("SELECT 1 FROM _bls_migrations"));
  assert.ok(lockIdx >= 0, `expected pg_advisory_xact_lock in tx queries: ${JSON.stringify(txSql)}`);
  assert.ok(checkIdx > lockIdx, `expected advisory lock before _bls_migrations check: ${JSON.stringify(txSql)}`);
});

test("d1: mapD1Error only maps connection/network when prefixed by D1_ERROR", async () => {
  const makeD1 = (errMsg) =>
    d1Adapter({
      prepare() {
        return {
          async all() {
            throw new Error(errMsg);
          },
          async run() {
            throw new Error(errMsg);
          },
        };
      },
    });

  // Regular query error mentioning "connection" must map to Query (tag 4), NOT Connection (tag 3)
  await assert.rejects(
    () => makeD1("no such column: connection_id").query("SELECT connection_id FROM t", []),
    (err) => err instanceof Fail && err.value?.tag === 4
  );
  // Actual D1_ERROR connection/network failures map to Connection (tag 3)
  await assert.rejects(
    () => makeD1("D1_ERROR: connection reset by peer").query("SELECT 1", []),
    (err) => err instanceof Fail && err.value?.tag === 3
  );
  await assert.rejects(
    () => makeD1("D1_ERROR: network timeout").query("SELECT 1", []),
    (err) => err instanceof Fail && err.value?.tag === 3
  );
});
