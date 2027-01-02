import test from "node:test";
import assert from "node:assert/strict";
import { eqPrim, showInt, showStr, showStruct } from "./core.js";
import {
  GCounter_new,
  GCounter_inc,
  GCounter_value,
  GCounter_merge,
  GCounter_to_json,
  GCounter_from_json,
  eqGCounter,
  showGCounter,
  PnCounter_new,
  PnCounter_inc,
  PnCounter_dec,
  PnCounter_value,
  PnCounter_merge,
  PnCounter_to_json,
  PnCounter_from_json,
  eqPnCounter,
  showPnCounter,
  LwwRegister_new,
  LwwRegister_set,
  LwwRegister_get,
  LwwRegister_timestamp,
  LwwRegister_replica,
  LwwRegister_merge,
  eqLwwRegister,
  showLwwRegister,
  LwwMap_new,
  LwwMap_set,
  LwwMap_remove,
  LwwMap_get,
  LwwMap_has,
  LwwMap_keys,
  LwwMap_len,
  LwwMap_merge,
  eqLwwMap,
  showLwwMap,
  OrSet_new,
  OrSet_add,
  OrSet_remove,
  OrSet_has,
  OrSet_values,
  OrSet_len,
  OrSet_merge,
  OrSet_to_json,
  OrSet_from_json,
  eqOrSet,
  showOrSet,
  RgaText_new,
  RgaText_insert,
  RgaText_delete,
  RgaText_text,
  RgaText_len,
  RgaText_merge,
  RgaText_to_json,
  RgaText_from_json,
  eqRgaText,
  showRgaText,
  Crdt_verify_semilattice,
  Crdt_assert_semilattice,
} from "./crdt.js";

test("GCounter: immutability, merge convergence, JSON round-trip, and semilattice laws", () => {
  const c0 = GCounter_new();
  const a = GCounter_inc(GCounter_inc(c0, "node-a", 3n), "node-b", 1n);
  const b = GCounter_inc(GCounter_inc(c0, "node-b", 5n), "node-c", 2n);
  const c = GCounter_inc(a, "node-c", 4n);

  assert.equal(GCounter_value(c0), 0n);
  assert.equal(GCounter_value(a), 4n);
  assert.equal(GCounter_value(b), 7n);

  const ab = GCounter_merge(a, b);
  const ba = GCounter_merge(b, a);
  assert.equal(GCounter_value(ab), 10n);
  assert.equal(eqGCounter.eq(ab, ba), true);

  // JSON round-trip
  const decoded = GCounter_from_json(GCounter_to_json(ab));
  assert.equal(decoded.tag, 0);
  assert.equal(eqGCounter.eq(decoded._0, ab), true);

  // Struct Show uses .nested
  const dStruct = showStruct("Box", [["c", showGCounter]]);
  assert.ok(dStruct.show({ c: ab }).includes("GCounter(10"));

  Crdt_assert_semilattice(eqGCounter, showGCounter, [c0, a, b, c, ab], (_ctx, x, y) => GCounter_merge(x, y));
});

test("PnCounter: inc/dec, negative balances, JSON round-trip, and semilattice laws", () => {
  const p0 = PnCounter_new();
  const p1 = PnCounter_dec(PnCounter_inc(p0, "r1", 10n), "r1", 15n);
  const p2 = PnCounter_inc(PnCounter_dec(p0, "r2", 3n), "r2", 8n);
  const p3 = PnCounter_dec(p1, "r3", 2n);

  assert.equal(PnCounter_value(p1), -5n);
  assert.equal(PnCounter_value(p2), 5n);
  const merged = PnCounter_merge(p1, p2);
  assert.equal(PnCounter_value(merged), 0n);

  const roundTrip = PnCounter_from_json(PnCounter_to_json(merged));
  assert.equal(roundTrip.tag, 0);
  assert.equal(eqPnCounter.eq(roundTrip._0, merged), true);

  Crdt_assert_semilattice(eqPnCounter, showPnCounter, [p0, p1, p2, p3, merged], (_ctx, x, y) => PnCounter_merge(x, y));
});

test("LwwRegister: total-order tie-breaking (ts -> replica -> value) and semilattice laws", () => {
  const r1 = LwwRegister_new("alpha", 10n, "a");
  const r2 = LwwRegister_new("beta", 10n, "b");
  const r3 = LwwRegister_new("gamma", 10n, "b"); // same ts & replica, different value!
  const r4 = LwwRegister_set(r1, "newer", 20n, "a");

  assert.equal(LwwRegister_get(LwwRegister_merge(r1, r2)), "beta");
  assert.equal(LwwRegister_replica(LwwRegister_merge(r1, r2)), "b");
  assert.equal(LwwRegister_timestamp(r4), 20n);
  // Even same ts & replica converges deterministically!
  assert.equal(
    LwwRegister_get(LwwRegister_merge(r2, r3)),
    LwwRegister_get(LwwRegister_merge(r3, r2)),
  );

  // Lazy dict unwrapping works.
  const eqR = eqLwwRegister(() => eqPrim);
  const showR = showLwwRegister(() => showStr);
  assert.ok(showR.nested(r1).includes('"alpha"'));

  Crdt_assert_semilattice(eqR, showR, [r1, r2, r3, r4], (_ctx, x, y) => LwwRegister_merge(x, y));
});

test("LwwMap: set, tombstone remove, concurrent conflict resolution, and semilattice laws", () => {
  const m0 = LwwMap_new();
  const m1 = LwwMap_set(LwwMap_set(m0, "title", "Doc A", 1n, "r1"), "owner", "alice", 1n, "r1");
  const m2 = LwwMap_remove(LwwMap_set(m0, "title", "Doc B", 2n, "r2"), "owner", 2n, "r2");
  const m3 = LwwMap_set(m1, "title", "Doc C", 2n, "r1"); // same ts=2, replica r2 > r1

  const m12 = LwwMap_merge(m1, m2);
  assert.equal(LwwMap_has(m12, "owner"), false);
  assert.equal(LwwMap_get(m12, "owner").tag, 0);
  assert.equal(LwwMap_get(m12, "title")._0, "Doc B");
  assert.deepEqual(LwwMap_keys(m12), ["title"]);
  assert.equal(LwwMap_len(m12), 1);

  const eqM = eqLwwMap(eqPrim);
  const showM = showLwwMap(showStr);
  assert.ok(showM.nested(m12).includes('"title": "Doc B"'));

  Crdt_assert_semilattice(eqM, showM, [m0, m1, m2, m3, m12], (_ctx, x, y) => LwwMap_merge(x, y));
});

test("OrSet: add-wins semantics, re-add after remove, JSON round-trip, and semilattice laws", () => {
  const base = OrSet_add(OrSet_new(), "milk", "r1");
  // Replica 1 removes "milk", while replica 2 concurrently adds "milk" again.
  const r1 = OrSet_remove(base, "milk");
  const r2 = OrSet_add(base, "milk", "r2");
  const r3 = OrSet_add(r1, "bread", "r1");

  assert.equal(OrSet_has(r1, "milk"), false);
  const merged = OrSet_merge(r1, r2);
  assert.equal(OrSet_has(merged, "milk"), true);
  assert.deepEqual(OrSet_values(OrSet_merge(merged, r3)), ["bread", "milk"]);
  assert.equal(OrSet_len(OrSet_merge(merged, r3)), 2);

  const rt = OrSet_from_json(OrSet_to_json(merged));
  assert.equal(rt.tag, 0);
  assert.equal(eqOrSet.eq(rt._0, merged), true);

  Crdt_assert_semilattice(eqOrSet, showOrSet, [OrSet_new(), base, r1, r2, r3, merged], (_ctx, x, y) => OrSet_merge(x, y));
});

test("Crdt.verify_semilattice catches idempotence, commutativity, and associativity violations", () => {
  const nums = [1, 2, 3, 4];

  // Broken idempotence: addition (1 + 1 != 1)
  const badIdem = Crdt_verify_semilattice(eqPrim, showInt, nums, (_ctx, a, b) => a + b);
  assert.equal(badIdem.ok, false);
  assert.equal(badIdem.law, "idempotence");
  assert.equal(badIdem.counterexample.tag, 1);

  // Broken commutativity: left-bias (a != b)
  const badComm = Crdt_verify_semilattice(eqPrim, showInt, nums, (_ctx, a, _b) => a);
  assert.equal(badComm.ok, false);
  assert.equal(badComm.law, "commutativity");

  // Broken associativity: rock-paper-scissors (idempotent & commutative, NOT associative!)
  const rps = (_ctx, a, b) => {
    if (a === b) return a;
    if ((a === 0 && b === 1) || (a === 1 && b === 0)) return 1;
    if ((a === 1 && b === 2) || (a === 2 && b === 1)) return 2;
    return 0;
  };
  const badAssoc = Crdt_verify_semilattice(eqPrim, showInt, [0, 1, 2], rps);
  assert.equal(badAssoc.ok, false);
  assert.equal(badAssoc.law, "associativity");

  // Valid semilattice (max) passes even with >16 samples (deterministic stride sampling).
  const many = Array.from({ length: 24 }, (_, i) => i);
  const ok = Crdt_verify_semilattice(eqPrim, showInt, many, (_ctx, a, b) => (a > b ? a : b));
  assert.equal(ok.ok, true);
  assert.ok(ok.cases_checked > 4000);

  // assert_semilattice traps on failure
  assert.throws(
    () => Crdt_assert_semilattice(eqPrim, showInt, [0, 1, 2], rps),
    (err) => err.code === "assert" && err.message.includes("associativity"),
  );
});

test("RgaText: collaborative text editing, Hangul/emoji code points, non-interleaving convergence, JSON, and semilattice laws", () => {
  const empty = RgaText_new();
  const base = RgaText_insert(empty, 0, "안녕🌍!", "r1");
  assert.equal(RgaText_text(base), "안녕🌍!");
  assert.equal(RgaText_len(base), 4);

  // Two replicas concurrently insert full words at the same cursor index (index 2, before 🌍).
  const a = RgaText_insert(base, 2, " Alice", "a");
  const b = RgaText_insert(base, 2, " Bob", "b");
  const c = RgaText_delete(RgaText_insert(base, 4, "!!", "c"), 2, 1); // delete 🌍 and append !!

  const ab = RgaText_merge(a, b);
  const ba = RgaText_merge(b, a);
  assert.equal(eqRgaText.eq(ab, ba), true);
  assert.equal(RgaText_text(ab), RgaText_text(ba));
  // Concurrent words at the same anchor stay contiguous (no character interleaving!).
  assert.equal(RgaText_text(ab), "안녕 Bob Alice🌍!");

  // 3-way merge converges in every order and preserves c's deletion of 🌍.
  const abc = RgaText_merge(ab, c);
  const cab = RgaText_merge(c, ba);
  assert.equal(eqRgaText.eq(abc, cab), true);
  assert.equal(RgaText_text(abc), "안녕 Bob Alice!!!");

  // JSON round-trip
  const rt = RgaText_from_json(RgaText_to_json(abc));
  assert.equal(rt.tag, 0);
  assert.equal(eqRgaText.eq(rt._0, abc), true);

  // Struct Show uses .nested
  const dDoc = showStruct("Doc", [["body", showRgaText]]);
  assert.ok(dDoc.show({ body: abc }).includes("RgaText("));

  // Full semilattice law verification (Idempotence, Commutativity, Associativity).
  Crdt_assert_semilattice(
    eqRgaText,
    showRgaText,
    [empty, base, a, b, c, ab, abc],
    (_ctx, x, y) => RgaText_merge(x, y),
  );
});
