import { test } from "node:test";
import assert from "node:assert/strict";
import { BsMap, BsSet } from "./collections.js";
import { Trap } from "./core.js";
import { stateIn, stateOut } from "./html.js";

const withProto = (value, extra = {}) => {
  const o = { ...extra };
  Object.defineProperty(o, "__proto__", { value, writable: true, enumerable: true, configurable: true });
  return o;
};

test("stateOut and stateIn round-trip records, special numbers, arrays, maps, and sets", () => {
  const map = new BsMap();
  map.entries.set("k1", [{ tag: 1, _0: 10n }, { count: 2, neg: -0 }]);
  const set = new BsSet();
  set.entries.set("s1", { name: "<tag>", vals: [1, 2n, undefined, NaN, Infinity, -Infinity] });
  const input = {
    now: 123,
    props: {
      big: 9007199254740993n,
      unit: undefined,
      negZero: -0,
      nan: NaN,
      inf: Infinity,
      ninf: -Infinity,
      bytes: new Uint8Array([1, 2, 255]),
      floats: new Float64Array([0.5, -0, NaN, Infinity]),
      list: [{ id: 1, map, set }],
    },
    stream: false,
  };

  const json = stateOut(input);
  assert.ok(!json.includes("<"), "stateOut must escape '<'");
  const out = stateIn(json);

  assert.equal(out.now, 123);
  assert.equal(out.stream, false);
  assert.equal(out.props.big, 9007199254740993n);
  assert.equal(out.props.unit, undefined);
  assert.ok(Object.is(out.props.negZero, -0));
  assert.ok(Number.isNaN(out.props.nan));
  assert.equal(out.props.inf, Infinity);
  assert.equal(out.props.ninf, -Infinity);
  assert.deepEqual(Array.from(out.props.bytes), [1, 2, 255]);
  assert.equal(out.props.floats[0], 0.5);
  assert.ok(Object.is(out.props.floats[1], -0));
  assert.ok(Number.isNaN(out.props.floats[2]));
  assert.equal(out.props.floats[3], Infinity);

  const rec = out.props.list[0];
  assert.equal(rec.id, 1);
  assert.ok(rec.map instanceof BsMap);
  const [mk, mv] = rec.map.entries.get("k1");
  assert.equal(mk.tag, 1);
  assert.equal(mk._0, 10n);
  assert.equal(mv.count, 2);
  assert.ok(Object.is(mv.neg, -0));

  assert.ok(rec.set instanceof BsSet);
  const sv = rec.set.entries.get("s1");
  assert.equal(sv.name, "<tag>");
  assert.equal(sv.vals[0], 1);
  assert.equal(sv.vals[1], 2n);
  assert.equal(sv.vals[2], undefined);
  assert.ok(Number.isNaN(sv.vals[3]));
  assert.equal(sv.vals[4], Infinity);
  assert.equal(sv.vals[5], -Infinity);
});

test("__proto__ stays an own property for unchanged and decoded values", () => {
  const nested = withProto({ a: 1 }, { id: 1 });
  const nestedOut = stateIn(stateOut(nested));
  assert.equal(Object.getPrototypeOf(nestedOut), Object.prototype);
  assert.ok(Object.hasOwn(nestedOut, "__proto__"));
  assert.deepEqual(nestedOut["__proto__"], { a: 1 });

  const nestedChanged = withProto({ a: 42n }, { id: 2 });
  const nestedChangedOut = stateIn(stateOut(nestedChanged));
  assert.equal(Object.getPrototypeOf(nestedChangedOut), Object.prototype);
  assert.ok(Object.hasOwn(nestedChangedOut, "__proto__"));
  assert.equal(nestedChangedOut["__proto__"].a, 42n);

  const directBig = withProto(42n, { id: 3 });
  const directBigOut = stateIn(stateOut(directBig));
  assert.equal(Object.getPrototypeOf(directBigOut), Object.prototype);
  assert.ok(Object.hasOwn(directBigOut, "__proto__"));
  assert.equal(directBigOut["__proto__"], 42n);

  const directArr = withProto([1, 2n], { id: 4 });
  const directArrOut = stateIn(stateOut(directArr));
  assert.equal(Object.getPrototypeOf(directArrOut), Object.prototype);
  assert.ok(Object.hasOwn(directArrOut, "__proto__"));
  assert.deepEqual(directArrOut["__proto__"], [1, 2n]);

  const directUnit = withProto(undefined, { id: 5 });
  const directUnitOut = stateIn(stateOut(directUnit));
  assert.equal(Object.getPrototypeOf(directUnitOut), Object.prototype);
  assert.ok(Object.hasOwn(directUnitOut, "__proto__"));
  assert.equal(directUnitOut["__proto__"], undefined);
});

test("stateOut does not mutate frozen caller values", () => {
  const inner = Object.freeze({ id: 7n, note: "hi", nested: Object.freeze({ x: -0 }) });
  const items = Object.freeze([inner]);
  const root = Object.freeze({ items, ok: true });
  const json = stateOut(root);
  const out = stateIn(json);
  assert.equal(out.items[0].id, 7n);
  assert.ok(Object.is(out.items[0].nested.x, -0));
  assert.equal(root.items[0].id, 7n);
  assert.ok(Array.isArray(root.items));
});

test("stateIn handles null and stateOut traps on functions", () => {
  assert.equal(stateIn("null"), null);
  assert.throws(() => stateOut({ fn: () => 1 }), (e) => e instanceof Trap && e.code === "panic");
});
