import test from "node:test";
import assert from "node:assert/strict";
import { eqPrim, eqStruct, showInt, showStr, showStruct, None } from "./core.js";
import { BsSet, Set_new, Set_has, Set_add } from "./collections.js";
import { GCounter_new, GCounter_inc, GCounter_merge, GCounter_value, RgaText_new, RgaText_insert, RgaText_merge, RgaText_text } from "./crdt.js";
import { createMemoryDb } from "./db_sqlite.js";
import { Outbox_init, Outbox_enqueue, Outbox_pending_count, Idempotency_init, Idempotency_once } from "./db_tx.js";
import {
  ModelChecker_check,
  ModelChecker_check_liveness,
  ModelChecker_assert_safe,
  ModelChecker_assert_live,
  SimWorld_now_ms,
  SimWorld_advance_ms,
  SimWorld_next_int,
  SimWorld_chance,
  SimWorld_send,
  SimWorld_deliver_next,
  SimWorld_pending_count,
  SimWorld_partition,
  SimWorld_heal,
  SimWorld_is_partitioned,
  SimWorld_crash,
  SimWorld_restart,
  SimWorld_is_crashed,
  SimWorld_log_event,
  Sim_run,
  Sim_assert_holds,
  Sim_run_async,
  Sim_assert_holds_async,
} from "./verify.js";

const Some = (x) => ({ tag: 1, _0: x });

test("ModelChecker.check finds shortest counterexample for double-spend race and verifies fixed spec", () => {
  const dEq = eqStruct([["balance", eqPrim], ["pending", eqPrim]]);
  const dShowS = showStruct("Acct", [["balance", showInt], ["pending", showInt]]);

  // Buggy spec: permits starting withdrawal whenever balance >= 60 even if one is already pending.
  const buggy = ModelChecker_check(
    dEq,
    dShowS,
    showStr,
    [{ balance: 100, pending: 0 }],
    (_ctx, s) => {
      const acts = [];
      if (s.balance >= 60 && s.pending < 2) acts.push("start_withdraw_60");
      if (s.pending > 0) acts.push("commit_withdraw_60");
      return acts;
    },
    (_ctx, s, act) => {
      if (act === "start_withdraw_60") return { balance: s.balance, pending: s.pending + 1 };
      return { balance: s.balance - 60, pending: s.pending - 1 };
    },
    [["non_negative_balance", (_ctx, s) => s.balance >= 0]],
    Some({ max_states: 1000, max_depth: 10 }),
  );

  assert.equal(buggy.ok, false);
  assert.equal(buggy.violated_invariant.tag, 1);
  assert.equal(buggy.violated_invariant._0, "non_negative_balance");
  // Shortest trace: init -> start -> start -> commit -> commit (5 entries)
  assert.equal(buggy.trace.length, 5);

  // Fixed spec: reserve funds atomically on start_withdraw.
  ModelChecker_assert_safe(
    dEq,
    dShowS,
    showStr,
    [{ balance: 100, pending: 0 }],
    (_ctx, s) => {
      const acts = [];
      if (s.balance >= 60) acts.push("reserve_60");
      if (s.pending > 0) acts.push("commit_60");
      if (s.pending > 0) acts.push("abort_60");
      return acts;
    },
    (_ctx, s, act) => {
      if (act === "reserve_60") return { balance: s.balance - 60, pending: s.pending + 1 };
      if (act === "commit_60") return { balance: s.balance, pending: s.pending - 1 };
      return { balance: s.balance + 60, pending: s.pending - 1 };
    },
    [["non_negative_balance", (_ctx, s) => s.balance >= 0]],
    None,
  );
});

test("ModelChecker.check_liveness detects both terminal-state deadlock and Tarjan SCC livelock cycles", () => {
  // 1. Livelock cycle: 0 <-> 1 forever, never reaching 2.
  const livelock = ModelChecker_check_liveness(
    eqPrim,
    showInt,
    showStr,
    [0],
    (_ctx, s) => (s === 0 ? ["to_1", "to_2"] : s === 1 ? ["to_0"] : ["stay"]),
    (_ctx, s, a) => (a === "to_1" ? 1 : a === "to_2" ? 2 : a === "to_0" ? 0 : s),
    [["valid_state", (_ctx, s) => s >= 0 && s <= 2]],
    [["reaches_done", (_ctx, s) => s === 2]],
    None,
  );
  assert.equal(livelock.ok, false);
  assert.equal(livelock.violated_invariant._0, "eventually: reaches_done");
  assert.ok(livelock.trace.some((line) => line.startsWith("[cycle]")));

  // 2. Terminal deadlock state without reaching goal: 0 -> 1 (dead end).
  const deadEnd = ModelChecker_check_liveness(
    eqPrim,
    showInt,
    showStr,
    [0],
    (_ctx, s) => (s === 0 ? ["stuck", "finish"] : []),
    (_ctx, _s, a) => (a === "stuck" ? 1 : 2),
    [],
    [["reaches_done", (_ctx, s) => s === 2]],
    None,
  );
  assert.equal(deadEnd.ok, false);
  assert.equal(deadEnd.deadlock, true);
  assert.ok(deadEnd.trace.some((line) => line.includes("terminal state")));

  // 3. Always terminates at goal 2 (no cycle outside 2, no non-2 terminal state).
  ModelChecker_assert_live(
    eqPrim,
    showInt,
    showStr,
    [0],
    (_ctx, s) => (s < 2 ? ["advance"] : ["done"]),
    (_ctx, s, a) => (a === "advance" ? s + 1 : s),
    [["bounded", (_ctx, s) => s <= 2]],
    [["reaches_done", (_ctx, s) => s === 2]],
    None,
  );
});

test("Sim.run deterministically catches duplicate-webhook double-charge and verifies idempotent fix", () => {
  const cfg = Some({
    seed: 1337,
    runs: 20,
    max_steps: 40,
    drop_rate: 0.1,
    duplicate_rate: 0.45,
    reorder_rate: 0.3,
    max_latency_ms: 50,
  });

  // Buggy receiver: charges on every webhook delivery without dedup.
  const runBuggy = () =>
    Sim_run(
      showInt,
      (_ctx, w) => {
        SimWorld_send(w, "gateway", "api", "charge", "order-1");
        return 0;
      },
      (_ctx, w, charges) => {
        const msg = SimWorld_deliver_next(w);
        if (msg.tag === 1 && msg._0.kind === "charge") return charges + 1;
        if (SimWorld_pending_count(w) === 0 && SimWorld_chance(w, 0.3)) {
          SimWorld_send(w, "gateway", "api", "charge", "order-1");
        }
        return charges;
      },
      [["at_most_once", (_ctx, _w, charges) => charges <= 1]],
      cfg,
    );

  const rep1 = runBuggy();
  const rep2 = runBuggy();
  assert.equal(rep1.ok, false);
  assert.equal(rep1.violated_invariant._0, "at_most_once");
  // Same seed produces byte-for-byte identical failure seed and trace!
  assert.equal(rep1.failed_seed._0, rep2.failed_seed._0);
  assert.deepEqual(rep1.trace, rep2.trace);

  // Fixed receiver: deduplicates by idempotency key even across crashes/restarts/partitions.
  Sim_assert_holds(
    showStruct("S", [["charges", showInt]]),
    (_ctx, w) => {
      SimWorld_send(w, "gateway", "api", "charge", "order-1");
      return { charges: 0, seen: Set_new() };
    },
    (_ctx, w, s) => {
      SimWorld_advance_ms(w, 10n);
      if (SimWorld_chance(w, 0.1)) SimWorld_crash(w, "api");
      if (SimWorld_is_crashed(w, "api") && SimWorld_chance(w, 0.5)) SimWorld_restart(w, "api");
      if (SimWorld_chance(w, 0.1)) SimWorld_partition(w, "gateway", "api");
      if (SimWorld_is_partitioned(w, "gateway", "api") && SimWorld_chance(w, 0.5)) {
        SimWorld_heal(w, "gateway", "api");
      }
      const msg = SimWorld_deliver_next(w);
      if (msg.tag === 1 && msg._0.kind === "charge") {
        const key = msg._0.payload;
        if (!Set_has({ key: (k) => k }, s.seen, key)) {
          Set_add({ key: (k) => k }, s.seen, key);
          SimWorld_log_event(w, `charged ${key}`);
          return { charges: s.charges + 1, seen: s.seen };
        }
      }
      if (SimWorld_next_int(w, 3) === 0) {
        SimWorld_send(w, "gateway", "api", "charge", "order-1");
      }
      assert.ok(SimWorld_now_ms(w) > 0n);
      return s;
    },
    [["at_most_once", (_ctx, _w, s) => s.charges <= 1]],
    cfg,
  );
});

test("Sim.run_async verifies real SQLite Db + Idempotency + Outbox under simulated duplicate webhooks", async () => {
  await Sim_assert_holds_async(
    {},
    showInt,
    async (_ctx, w) => {
      const db = await createMemoryDb("CREATE TABLE ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, amt INTEGER NOT NULL)");
      const dbCtx = { std$Db: db };
      await Idempotency_init(dbCtx);
      await Outbox_init(dbCtx);
      SimWorld_send(w, "stripe", "api", "webhook", "evt_100");
      SimWorld_send(w, "stripe", "api", "webhook", "evt_100");
      return { db, dbCtx, delivered: 0 };
    },
    async (_ctx, w, st) => {
      const msg = SimWorld_deliver_next(w);
      if (msg.tag === 1) {
        await Idempotency_once(st.dbCtx, msg._0.payload, async (c) => {
          await c.std$Db.transaction(c, async (txCtx) => {
            await txCtx.std$Db.execute("INSERT INTO ledger (amt) VALUES (?)", [{ tag: 2, _0: 100n }]);
            await Outbox_enqueue(txCtx, "ledger.credited", msg._0.payload, Some(msg._0.payload));
          });
          return "credited";
        });
        st.delivered++;
      }
      return st;
    },
    [
      [
        "single_ledger_and_outbox_row",
        async (_ctx, _w, st) => {
          const rows = await st.db.query("SELECT COUNT(*) AS c FROM ledger", []);
          const outboxCnt = await Outbox_pending_count(st.dbCtx);
          const count = Number(rows[0].c);
          return count <= 1 && outboxCnt === BigInt(count);
        },
      ],
    ],
    Some({ seed: 7, runs: 5, max_steps: 10, drop_rate: 0.0, duplicate_rate: 0.5, reorder_rate: 0.2, max_latency_ms: 10 }),
  );
});

test("ModelChecker handles CRDTs (GCounter) and BsSet inside state structs", () => {
  const s0 = { a: GCounter_new(), b: GCounter_new(), seen: new BsSet() };
  const res = ModelChecker_check(
    null,
    { show: (s) => `(${GCounter_value(s.a)},${GCounter_value(s.b)})` },
    showStr,
    [s0],
    (_ctx, s) => {
      const acts = [];
      if (GCounter_value(s.a) < 2n) acts.push("inc_a");
      if (GCounter_value(s.b) < 2n) acts.push("inc_b");
      acts.push("sync");
      return acts;
    },
    (_ctx, s, act) => {
      if (act === "inc_a") return { ...s, a: GCounter_inc(s.a, "a", 1n) };
      if (act === "inc_b") return { ...s, b: GCounter_inc(s.b, "b", 1n) };
      const m = GCounter_merge(s.a, s.b);
      return { ...s, a: m, b: m };
    },
    [["bounded", (_ctx, s) => GCounter_value(s.a) <= 4n && GCounter_value(s.b) <= 4n]],
    Some({ max_states: 500, max_depth: 12 }),
  );
  assert.equal(res.ok, true);
  assert.ok(res.states_explored > 5);
});

test("ModelChecker hashes RgaText states and honors BLS_VERIFY_* CLI overrides with replay hint", () => {
  // 1. RgaText inside ModelChecker state converges cleanly.
  const t0 = { a: RgaText_new(), b: RgaText_new() };
  const mc = ModelChecker_check(
    null,
    { show: (s) => `${RgaText_text(s.a)}|${RgaText_text(s.b)}` },
    showStr,
    [t0],
    (_ctx, s) => {
      const acts = [];
      if (RgaText_text(s.a).length < 1) acts.push("ins_a");
      if (RgaText_text(s.b).length < 1) acts.push("ins_b");
      acts.push("sync");
      return acts;
    },
    (_ctx, s, act) => {
      if (act === "ins_a") return { ...s, a: RgaText_insert(s.a, 0, "A", "a") };
      if (act === "ins_b") return { ...s, b: RgaText_insert(s.b, 0, "B", "b") };
      const m = RgaText_merge(s.a, s.b);
      return { a: m, b: m };
    },
    [["bounded", (_ctx, s) => RgaText_text(s.a).length <= 2 && RgaText_text(s.b).length <= 2]],
    Some({ max_states: 100, max_depth: 6 }),
  );
  assert.equal(mc.ok, true);
  assert.ok(mc.states_explored >= 4);

  // 2. BLS_VERIFY_* env overrides control runs, seed, max_states, and max_depth.
  const saved = {
    seed: process.env.BLS_VERIFY_SEED,
    runs: process.env.BLS_VERIFY_RUNS,
    maxStates: process.env.BLS_VERIFY_MAX_STATES,
    maxDepth: process.env.BLS_VERIFY_MAX_DEPTH,
  };
  try {
    process.env.BLS_VERIFY_SEED = "99";
    process.env.BLS_VERIFY_RUNS = "3";
    const rep = Sim_run(
      showInt,
      (_ctx, _w) => 0,
      (_ctx, _w, n) => n + 1,
      [["always_ok", (_ctx, _w, n) => n >= 0]],
      Some({ seed: 1, runs: 50, max_steps: 4 }),
    );
    assert.equal(rep.ok, true);
    assert.equal(rep.runs_completed, 3);

    // Sim_assert_holds trap message includes replay hint with exact overridden seed.
    assert.throws(
      () =>
        Sim_assert_holds(
          showInt,
          (_ctx, _w) => 0,
          (_ctx, _w, n) => n + 1,
          [["fails_at_2", (_ctx, _w, n) => n < 2]],
          Some({ seed: 1, runs: 10, max_steps: 5 }),
        ),
      (err) => err.code === "assert" && err.message.includes("replay: bls verify --seed 99"),
    );

    process.env.BLS_VERIFY_MAX_STATES = "2";
    process.env.BLS_VERIFY_MAX_DEPTH = "1";
    const capped = ModelChecker_check(
      eqPrim,
      showInt,
      showStr,
      [0],
      (_ctx, n) => ["inc"],
      (_ctx, n) => n + 1,
      [],
      Some({ max_states: 1000, max_depth: 50 }),
    );
    assert.equal(capped.ok, true);
    assert.equal(capped.states_explored, 2);
    assert.equal(capped.max_depth_reached, 1);
  } finally {
    if (saved.seed === undefined) delete process.env.BLS_VERIFY_SEED; else process.env.BLS_VERIFY_SEED = saved.seed;
    if (saved.runs === undefined) delete process.env.BLS_VERIFY_RUNS; else process.env.BLS_VERIFY_RUNS = saved.runs;
    if (saved.maxStates === undefined) delete process.env.BLS_VERIFY_MAX_STATES; else process.env.BLS_VERIFY_MAX_STATES = saved.maxStates;
    if (saved.maxDepth === undefined) delete process.env.BLS_VERIFY_MAX_DEPTH; else process.env.BLS_VERIFY_MAX_DEPTH = saved.maxDepth;
  }
});
