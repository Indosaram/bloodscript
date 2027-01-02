import test from "node:test";
import assert from "node:assert/strict";
import { Fail, None } from "./core.js";
import { createMemoryDb } from "./db_sqlite.js";
import {
  Outbox_init,
  Outbox_enqueue,
  Outbox_claim,
  Outbox_ack,
  Outbox_fail_retry,
  Outbox_pending_count,
  Idempotency_init,
  Idempotency_begin,
  Idempotency_complete,
  Idempotency_abort,
  Idempotency_once,
} from "./db_tx.js";

const Some = (x) => ({ tag: 1, _0: x });

function makeClock(initialMs = 1_700_000_000_000n) {
  let now = BigInt(initialMs);
  return {
    now_unix_ms: () => now,
    now_ms: () => Number(now),
    advance(ms) {
      now += BigInt(ms);
    },
  };
}

test("Outbox: atomic commit & rollback with Db.transaction", async () => {
  const db = await createMemoryDb("CREATE TABLE orders (id INTEGER PRIMARY KEY, amount INTEGER NOT NULL)");
  const clock = makeClock(1000n);
  const ctx = { std$Db: db, std$Clock: clock };

  await Outbox_init(ctx);

  // Rolled-back transaction must also roll back the outbox row.
  await assert.rejects(
    () =>
      db.transaction(ctx, async (txCtx) => {
        await txCtx.std$Db.execute("INSERT INTO orders (id, amount) VALUES (?, ?)", [
          { tag: 2, _0: 1n },
          { tag: 2, _0: 500n },
        ]);
        await Outbox_enqueue(txCtx, "order.created", '{"id":1}', Some("order:1"));
        throw new Fail({ tag: 6, _0: "boom" });
      }),
    (err) => err instanceof Fail,
  );

  assert.equal(await Outbox_pending_count(ctx), 0n);
  const ordersAfterRollback = await db.query("SELECT id FROM orders", []);
  assert.equal(ordersAfterRollback.length, 0);

  // Committed transaction persists both business row and outbox event.
  const eventId = await db.transaction(ctx, async (txCtx) => {
    await txCtx.std$Db.execute("INSERT INTO orders (id, amount) VALUES (?, ?)", [
      { tag: 2, _0: 2n },
      { tag: 2, _0: 900n },
    ]);
    return await Outbox_enqueue(txCtx, "order.created", '{"id":2}', Some("order:2"));
  });
  assert.ok(eventId > 0n);
  assert.equal(await Outbox_pending_count(ctx), 1n);

  // Duplicate dedup_key is idempotent and returns the same outbox ID.
  const dupId = await Outbox_enqueue(ctx, "order.created", '{"id":2}', Some("order:2"));
  assert.equal(dupId, eventId);
  assert.equal(await Outbox_pending_count(ctx), 1n);

  db.close();
});

test("Outbox: claim, crash lease-expiry reclaim, fail_retry backoff, dead-letter, and ack", async () => {
  const db = await createMemoryDb();
  const clock = makeClock(10_000n);
  const ctx = { std$Db: db, std$Clock: clock };

  await Outbox_init(ctx);
  const id1 = await Outbox_enqueue(ctx, "email.send", '{"to":"a@b.com"}', None);
  const id2 = await Outbox_enqueue(ctx, "webhook.fire", '{"n":2}', Some("wh:2"));
  assert.equal(await Outbox_pending_count(ctx), 2n);

  // Claim 1 event with 5s lease.
  const batch1 = await Outbox_claim(ctx, 1, 5000);
  assert.equal(batch1.length, 1);
  assert.equal(batch1[0].id, id1);
  assert.equal(batch1[0].attempts, 1);
  assert.equal(batch1[0].dedup_key.tag, 0);

  // Second worker claims only id2 because id1's lease is active.
  const batch2 = await Outbox_claim(ctx, 10, 5000);
  assert.equal(batch2.length, 1);
  assert.equal(batch2[0].id, id2);
  assert.equal(batch2[0].dedup_key.tag, 1);
  assert.equal(batch2[0].dedup_key._0, "wh:2");

  // Ack id2.
  await Outbox_ack(ctx, id2);
  assert.equal(await Outbox_pending_count(ctx), 1n);

  // Simulate worker 1 crashing before ack: advance past lease -> id1 is reclaimed!
  clock.advance(5001);
  const reclaimed = await Outbox_claim(ctx, 10, 5000);
  assert.equal(reclaimed.length, 1);
  assert.equal(reclaimed[0].id, id1);
  assert.equal(reclaimed[0].attempts, 2);

  // Fail with retry backoff of 2000ms (max_attempts = 3).
  await Outbox_fail_retry(ctx, id1, "503 upstream", 2000, 3);
  assert.equal((await Outbox_claim(ctx, 10, 5000)).length, 0);

  clock.advance(2000);
  const retryBatch = await Outbox_claim(ctx, 10, 5000);
  assert.equal(retryBatch.length, 1);
  assert.equal(retryBatch[0].attempts, 3);

  // Third failure reaches max_attempts=3 -> moves to 'dead' and leaves pending queue.
  await Outbox_fail_retry(ctx, id1, "permanent failure", 1000, 3);
  assert.equal(await Outbox_pending_count(ctx), 0n);
  clock.advance(10_000);
  assert.equal((await Outbox_claim(ctx, 10, 5000)).length, 0);

  db.close();
});

test("Idempotency: begin/complete/abort/TTL and once guard", async () => {
  const db = await createMemoryDb();
  const clock = makeClock(50_000n);
  const ctx = { std$Db: db, std$Clock: clock };

  await Idempotency_init(ctx);

  // Fresh -> InProgress -> Completed
  assert.deepEqual(await Idempotency_begin(ctx, "pay:1", 10_000), { tag: 0 });
  assert.deepEqual(await Idempotency_begin(ctx, "pay:1", 10_000), { tag: 2 });
  await Idempotency_complete(ctx, "pay:1", '{"receipt":"r1"}');
  assert.deepEqual(await Idempotency_begin(ctx, "pay:1", 10_000), { tag: 1, _0: '{"receipt":"r1"}' });

  // After TTL expires, key becomes Fresh again.
  clock.advance(10_001);
  assert.deepEqual(await Idempotency_begin(ctx, "pay:1", 10_000), { tag: 0 });
  await Idempotency_abort(ctx, "pay:1");
  assert.deepEqual(await Idempotency_begin(ctx, "pay:1", 10_000), { tag: 0 });
  await Idempotency_abort(ctx, "pay:1");

  // Idempotency.once executes exactly once on retries and aborts on failure.
  let runs = 0;
  await assert.rejects(
    () =>
      Idempotency_once(ctx, "charge:42", async (_c) => {
        runs++;
        throw new Fail({ tag: 6, _0: "transient" });
      }),
    (err) => err instanceof Fail,
  );
  assert.equal(runs, 1);

  const first = await Idempotency_once(ctx, "charge:42", async (_c) => {
    runs++;
    return "ok:42";
  });
  const second = await Idempotency_once(ctx, "charge:42", async (_c) => {
    runs++;
    return "should-not-run";
  });
  assert.equal(first, "ok:42");
  assert.equal(second, "ok:42");
  assert.equal(runs, 2);

  // Concurrent in-progress key fails with DbError.Constraint (tag 0).
  assert.deepEqual(await Idempotency_begin(ctx, "inflight:1", 10_000), { tag: 0 });
  await assert.rejects(
    () => Idempotency_once(ctx, "inflight:1", async () => "nope"),
    (err) => err instanceof Fail && err.value.tag === 0,
  );

  db.close();
});

test("Outbox & Idempotency: Postgres dialect emits ON CONFLICT DO NOTHING without throwing", async () => {
  const seenSql = [];
  const dedupStore = new Map();
  let nextId = 10n;
  const mockPgDb = {
    dialect: "postgres",
    async query(sql, args) {
      seenSql.push(sql);
      if (sql.includes("INSERT INTO _bls_outbox")) {
        const dedup = args[2]?.tag === 4 ? args[2]._0 : null;
        if (dedup && dedupStore.has(dedup)) return [];
        const id = nextId++;
        if (dedup) dedupStore.set(dedup, id);
        return [{ id }];
      }
      if (sql.includes("SELECT id FROM _bls_outbox")) {
        const id = dedupStore.get(args[0]._0);
        return id ? [{ id }] : [];
      }
      return [];
    },
    async execute(sql) {
      seenSql.push(sql);
      return { rows_affected: 1n, last_insert_id: None };
    },
  };
  const ctx = { std$Db: mockPgDb, std$Clock: makeClock(100n) };

  await Outbox_init(ctx);
  assert.ok(seenSql.some((s) => s.includes("BIGSERIAL PRIMARY KEY")));

  const a = await Outbox_enqueue(ctx, "t", "p", Some("k1"));
  const b = await Outbox_enqueue(ctx, "t", "p", Some("k1"));
  assert.equal(a, 10n);
  assert.equal(b, 10n);
  assert.ok(seenSql.some((s) => s.includes("ON CONFLICT (dedup_key) DO NOTHING") && s.includes("RETURNING id")));
});
