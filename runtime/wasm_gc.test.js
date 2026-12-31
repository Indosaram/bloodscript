import { test } from "node:test";
import assert from "node:assert/strict";
import * as gc from "./wasm_gc.js";
import * as lin from "./wasm.js";
import { Io as BaseIo } from "./wasm.js";

class FakeIo extends BaseIo {
  start(exports) { this.x = exports; this.staged = new Map(); }
  id(at) { return at; }
  clear() { this.x.failing.value = 0; }
  stage(Type) {
    if (!this.staged.has(Type)) this.staged.set(Type, new Type(this.x.stage.buffer));
    return this.staged.get(Type);
  }
}

function makeBulkExports(extra = {}) {
  const stage = new WebAssembly.Memory({ initial: 1, maximum: 1 });
  const u8 = new Uint8Array(stage.buffer);
  const f64 = new Float64Array(stage.buffer);
  const calls = { putnB: 0, getnB: 0, putnF: 0, getnF: 0 };
  return {
    calls,
    exports: {
      failing: { value: 0 },
      stage,
      "list Bytes": (n) => new Uint8Array(n),
      "len Bytes": (a) => a.length,
      "putn Bytes": (a, off, count) => { calls.putnB++; a.set(u8.subarray(0, count), off); },
      "getn Bytes": (a, off, count) => { calls.getnB++; u8.set(a.subarray(off, off + count), 0); },
      "list F64Array": (n) => new Float64Array(n),
      "len F64Array": (a) => a.length,
      "putn F64Array": (a, off, count) => { calls.putnF++; a.set(f64.subarray(0, count), off); },
      "getn F64Array": (a, off, count) => { calls.getnF++; f64.set(a.subarray(off, off + count), 0); },
      echo_bytes: (a) => new Uint8Array(a),
      echo_floats: (a) => new Float64Array(a),
      flip_bytes: (a) => { for (let i = 0; i < a.length; i++) a[i] ^= 0x55; return a; },
      neg_floats: (a) => { for (let i = 0; i < a.length; i++) a[i] = -a[i]; return a; },
      ...extra,
    },
  };
}

test("Bytes boundary lengths 0, 1, 65535, 65536, 65537", () => {
  const { calls, exports } = makeBulkExports();
  const io = new FakeIo([]);
  io.start(exports);
  const echo = gc.wrap(io, "echo_bytes", [gc.bytes(false)], gc.bytes(false));
  for (const [n, wantChunks] of [[0, 0], [1, 1], [65535, 1], [65536, 1], [65537, 2]]) {
    calls.putnB = calls.getnB = 0;
    const src = new Uint8Array(n);
    for (let i = 0; i < n; i++) src[i] = (i * 31 + 7) & 255;
    const got = echo(src);
    assert.deepEqual(got, src);
    assert.equal(calls.putnB, wantChunks);
    assert.equal(calls.getnB, wantChunks);
  }
});

test("F64Array boundary lengths 0, 8191, 8192, 8193", () => {
  const { calls, exports } = makeBulkExports();
  const io = new FakeIo([]);
  io.start(exports);
  const echo = gc.wrap(io, "echo_floats", [gc.floats(false)], gc.floats(false));
  for (const [n, wantChunks] of [[0, 0], [8191, 1], [8192, 1], [8193, 2]]) {
    calls.putnF = calls.getnF = 0;
    const src = new Float64Array(n);
    for (let i = 0; i < n; i++) src[i] = i * 0.25 - 10;
    const got = echo(src);
    assert.deepEqual(got, src);
    assert.equal(calls.putnF, wantChunks);
    assert.equal(calls.getnF, wantChunks);
  }
});

test("views with a non-zero byteOffset", () => {
  const { exports } = makeBulkExports();
  const io = new FakeIo([]);
  io.start(exports);
  const echoB = gc.wrap(io, "echo_bytes", [gc.bytes(false)], gc.bytes(false));
  const echoF = gc.wrap(io, "echo_floats", [gc.floats(false)], gc.floats(false));

  const backingB = new Uint8Array(70000);
  backingB.fill(0xaa);
  const viewB = new Uint8Array(backingB.buffer, 13, 66000);
  for (let i = 0; i < viewB.length; i++) viewB[i] = (i + 3) & 255;
  assert.deepEqual(echoB(viewB), viewB);
  assert.equal(backingB[12], 0xaa);
  assert.equal(backingB[13 + 66000], 0xaa);

  const backingF = new Float64Array(9000);
  backingF.fill(999);
  const viewF = new Float64Array(backingF.buffer, 24, 8200);
  for (let i = 0; i < viewF.length; i++) viewF[i] = i + 0.5;
  assert.deepEqual(echoF(viewF), viewF);
  assert.equal(backingF[2], 999);
  assert.equal(backingF[3 + 8200], 999);
});

test("preserves exact NaN payload bits and -0", () => {
  const { exports } = makeBulkExports();
  const io = new FakeIo([]);
  io.start(exports);
  const echoF = gc.wrap(io, "echo_floats", [gc.floats(false)], gc.floats(false));
  const bits = new BigUint64Array([
    0x0000000000000000n, // +0.0
    0x8000000000000000n, // -0.0
    0x7ff8000000000001n, // quiet NaN with payload 1
    0xfff8000000123456n, // negative quiet NaN with payload
    0x7ff0000000000001n, // signaling NaN payload
    0x7ff0000000000000n, // +Infinity
    0xfff0000000000000n, // -Infinity
  ]);
  const src = new Float64Array(bits.buffer.slice(0));
  const got = echoF(src);
  const gotBits = new BigUint64Array(got.buffer, got.byteOffset, got.length);
  assert.deepEqual(gotBits, bits);
});

test("function mutating its argument updates the caller view in place", () => {
  const { exports } = makeBulkExports();
  const io = new FakeIo([]);
  io.start(exports);

  const flip = gc.wrap(io, "flip_bytes", [gc.bytes(true)], gc.bytes(false));
  const backingB = new Uint8Array(70000).fill(0x11);
  const srcB = new Uint8Array(backingB.buffer, 5, 65540);
  for (let i = 0; i < srcB.length; i++) srcB[i] = i & 255;
  const outB = flip(srcB);
  assert.equal(outB, srcB);
  assert.equal(srcB[0], 0x55);
  assert.equal(srcB[65535], 0xff ^ 0x55);
  assert.equal(srcB[65536], 0x00 ^ 0x55);
  assert.equal(srcB[65539], 0x03 ^ 0x55);
  assert.equal(backingB[4], 0x11);

  const neg = gc.wrap(io, "neg_floats", [gc.floats(true)], gc.floats(false));
  const srcF = new Float64Array(8200);
  srcF[0] = 0.0;
  srcF[8191] = 2.5;
  srcF[8192] = -3.25;
  const outF = neg(srcF);
  assert.equal(outF, srcF);
  assert.ok(Object.is(srcF[0], -0));
  assert.equal(srcF[8191], -2.5);
  assert.equal(srcF[8192], 3.25);
});

test("nested calls through callbacks preserve both buffers", () => {
  let innerCall;
  const innerInput = new Uint8Array(70000).fill(0x7e);
  const { exports } = makeBulkExports({
    outer(a) {
      const innerRes = innerCall(innerInput);
      assert.equal(innerRes, innerInput);
      for (let i = 0; i < a.length; i++) a[i] = (a[i] + 1) & 255;
      return a;
    },
  });
  const io = new FakeIo([]);
  io.start(exports);
  innerCall = gc.wrap(io, "flip_bytes", [gc.bytes(true)], gc.bytes(false));
  const outer = gc.wrap(io, "outer", [gc.bytes(true)], gc.bytes(false));

  const src = new Uint8Array(66000);
  for (let i = 0; i < src.length; i++) src[i] = i & 255;
  const got = outer(src);
  assert.equal(got, src);
  assert.equal(src[0], 1);
  assert.equal(src[65535], 0);
  assert.equal(src[65536], 1);
  assert.equal(src[65999], ((65999 & 255) + 1) & 255);
  assert.equal(innerInput[0], 0x7e ^ 0x55);
  assert.equal(innerInput[65535], 0x7e ^ 0x55);
  assert.equal(innerInput[65536], 0x7e ^ 0x55);
  assert.equal(innerInput[69999], 0x7e ^ 0x55);
});

test("from_text and to_text handle empty text without staging calls", () => {
  const { calls, exports } = makeBulkExports();
  const io = new FakeIo([]);
  io.start(exports);
  const imp = gc.gcImports(io);

  const b = imp.from_text("");
  assert.equal(b.length, 0);
  assert.equal(calls.putnB, 0);
  assert.equal(imp.to_text(b), "");
  assert.equal(calls.getnB, 0);
});

test("from_text replaces lone surrogates with U+FFFD", () => {
  const { exports } = makeBulkExports();
  const io = new FakeIo([]);
  io.start(exports);
  const imp = gc.gcImports(io);
  const enc = new TextEncoder();

  for (const s of ["\uD800", "\uDC00", "a\uD800b", "\uDC00\uD800", "x".repeat(22000) + "\uD800y"]) {
    assert.deepEqual(imp.from_text(s), enc.encode(s));
  }
});

test("from_text and to_text handle 4-byte characters across 64 KiB boundary", () => {
  const { calls, exports } = makeBulkExports();
  const io = new FakeIo([]);
  io.start(exports);
  const imp = gc.gcImports(io);
  const enc = new TextEncoder();

  // Exact single-shot vs chunked threshold: 21845 * 3 = 65535 <= 65536, 21846 * 3 = 65538 > 65536
  for (const s of ["한".repeat(21845), "한".repeat(21846)]) {
    const b = imp.from_text(s);
    assert.deepEqual(b, enc.encode(s));
    assert.equal(imp.to_text(b), s);
  }

  // Place 4-byte emoji (F0 9F 98 80) straddling byte 65536 in every split position.
  for (const pad of [65533, 65534, 65535]) {
    const s = "a".repeat(pad) + "😀" + "z".repeat(10);
    calls.putnB = calls.getnB = 0;
    const b = imp.from_text(s);
    assert.equal(calls.putnB, 2);
    assert.deepEqual(b, enc.encode(s));
    assert.equal(imp.to_text(b), s);
    assert.equal(calls.getnB, 2);
  }
});

test("to_text rejects invalid UTF-8 and preserves BOM", () => {
  const { exports } = makeBulkExports();
  const io = new FakeIo([]);
  io.start(exports);
  const imp = gc.gcImports(io);

  // Single-chunk invalid UTF-8
  assert.equal(imp.to_text(new Uint8Array([0xff])), null);
  assert.equal(imp.to_text(new Uint8Array([0xc0, 0xaf])), null); // overlong
  assert.equal(imp.to_text(new Uint8Array([0xed, 0xa0, 0x80])), null); // surrogate
  assert.equal(imp.to_text(new Uint8Array([0xf0, 0x9f, 0x98])), null); // truncated 4-byte

  // Multi-chunk invalid UTF-8 straddling byte 65536
  const splitBad = new Uint8Array(65540).fill(0x61);
  splitBad.set([0xf0, 0x9f, 0x00, 0x80], 65534);
  assert.equal(imp.to_text(splitBad), null);

  // Truncated 4-byte sequence right across EOF after chunk boundary
  const trunc = new Uint8Array(65537).fill(0x61);
  trunc[65535] = 0xf0;
  trunc[65536] = 0x9f;
  assert.equal(imp.to_text(trunc), null);

  // Decoder state must stay clean after an error
  assert.equal(imp.to_text(new Uint8Array([0x6f, 0x6b])), "ok");

  // BOM is preserved (ignoreBOM: true)
  assert.equal(imp.to_text(new Uint8Array([0xef, 0xbb, 0xbf, 0x61])), "\uFEFFa");
});

test("nested from_text and to_text calls do not clobber staging memory", () => {
  let imp;
  const { exports } = makeBulkExports({
    outer(a) {
      const inner = imp.from_text("a".repeat(65534) + "😀inner");
      assert.equal(imp.to_text(inner), "a".repeat(65534) + "😀inner");
      return a;
    },
  });
  const io = new FakeIo([]);
  io.start(exports);
  imp = gc.gcImports(io);

  const outerBytes = imp.from_text("b".repeat(65535) + "한outer");
  const wrapOuter = gc.wrap(io, "outer", [gc.bytes(true)], gc.bytes(false));
  const res = wrapOuter(outerBytes);
  assert.equal(res, outerBytes);
  assert.equal(imp.to_text(res), "b".repeat(65535) + "한outer");
});

function makeTrackedExports(instId, base) {
  const lookups = Object.create(null), stage = new WebAssembly.Memory({ initial: 1, maximum: 1 });
  const bulk = (of, view) => ({
    ["list " + of]: (n) => ({ inst: instId, items: new Array(n) }),
    ["len " + of]: (a) => a.items.length,
    ["putn " + of]: (a, off, n) => { for (let i = 0; i < n; i++) a.items[off + i] = view[i]; },
    ["getn " + of]: (a, off, n) => { for (let i = 0; i < n; i++) view[i] = a.items[off + i]; },
  });
  const raw = {
    stage,
    ...bulk("i32", new Int32Array(stage.buffer)),
    ...bulk("i64", new BigInt64Array(stage.buffer)),
    ...bulk("f64", new Float64Array(stage.buffer)),
    failing: { value: 0 },
    tag: (o) => o.tag,
    "list ref": (n) => ({ inst: instId, items: new Array(n) }),
    "len ref": (a) => a.items.length,
    "put ref": (a, i, v) => { a.items[i] = v; },
    "at ref": (a, i) => a.items[i],
    ...base,
  };
  const exports = new Proxy(raw, {
    get(target, prop, recv) {
      if (typeof prop === "string") lookups[prop] = (lookups[prop] ?? 0) + 1;
      return Reflect.get(target, prop, recv);
    },
  });
  return { exports, lookups };
}

function addStructExports(bag, instId, key, arity, tagged = false) {
  bag["new " + key] = (...args) => tagged
    ? { inst: instId, tag: args[0], vals: args.slice(1) }
    : { inst: instId, vals: args };
  for (let i = 0; i < arity; i++) {
    bag["get" + i + " " + key] = (o) => {
      assert.equal(o.inst, instId);
      return o.vals[i];
    };
  }
}

test("record and tuple resolve exports once per instance and isolate separate instances", () => {
  const raw1 = {}, raw2 = {};
  addStructExports(raw1, 1, "i32,text,f64", 3);
  addStructExports(raw2, 2, "i32,text,f64", 3);
  addStructExports(raw1, 1, "i32,f64", 2);
  addStructExports(raw2, 2, "i32,f64", 2);
  const t1 = makeTrackedExports(1, raw1), t2 = makeTrackedExports(2, raw2);
  const io1 = new FakeIo([]), io2 = new FakeIo([]);
  io1.start(t1.exports);
  io2.start(t2.exports);

  const rec = gc.record(() => [["b", 0, gc.i32], ["a", 4, gc.str], ["c", 8, gc.f64]]);
  const tup = gc.tuple(() => [["0", 0, gc.i32], ["1", 8, gc.f64]]);

  for (let i = 0; i < 5; i++) {
    const r1 = rec.put(io1, { b: i, a: "x" + i, c: i + 0.5 });
    const r2 = rec.put(io2, { b: i + 10, a: "y" + i, c: i + 1.5 });
    assert.equal(r1.inst, 1);
    assert.equal(r2.inst, 2);
    const out1 = rec.take(io1, r1);
    const out2 = rec.take(io2, r2);
    assert.deepEqual(Object.keys(out1), ["b", "a", "c"]);
    assert.deepEqual(out1, { b: i, a: "x" + i, c: i + 0.5 });
    assert.deepEqual(out2, { b: i + 10, a: "y" + i, c: i + 1.5 });

    const u1 = tup.put(io1, [i, i * 2.5]);
    const u2 = tup.put(io2, [i + 1, i * 3.5]);
    assert.equal(u1.inst, 1);
    assert.equal(u2.inst, 2);
    const tu1 = tup.take(io1, u1);
    const tu2 = tup.take(io2, u2);
    assert.ok(Array.isArray(tu1) && Array.isArray(tu2));
    assert.deepEqual(tu1, [i, i * 2.5]);
    assert.deepEqual(tu2, [i + 1, i * 3.5]);
  }

  for (const lookups of [t1.lookups, t2.lookups]) {
    assert.equal(lookups["new i32,text,f64"], 1);
    assert.equal(lookups["get0 i32,text,f64"], 1);
    assert.equal(lookups["get1 i32,text,f64"], 1);
    assert.equal(lookups["get2 i32,text,f64"], 1);
    assert.equal(lookups["new i32,f64"], 1);
    assert.equal(lookups["get0 i32,f64"], 1);
    assert.equal(lookups["get1 i32,f64"], 1);
  }
});

test("choice resolves exports once per instance and preserves Option, tag order, and u64", () => {
  const raw1 = {}, raw2 = {};
  for (const [bag, id] of [[raw1, 1], [raw2, 2]]) {
    addStructExports(bag, id, "#", 0, true);
    addStructExports(bag, id, "#f64", 1, true);
    addStructExports(bag, id, "#text", 1, true);
    addStructExports(bag, id, "#i32,i64,ref", 3, true);
  }
  const t1 = makeTrackedExports(1, raw1), t2 = makeTrackedExports(2, raw2);
  const io1 = new FakeIo([]), io2 = new FakeIo([]);
  io1.start(t1.exports);
  io2.start(t2.exports);

  const optStr = gc.choice(() => [[[], 4], [[["_0", 4, gc.str]], 8]]);
  const shape = gc.choice(() => [
    [[], 4],
    [[["_0", 8, gc.f64]], 16],
    [[["w", 4, gc.i32], ["h", 8, gc.u64], ["label", 16, optStr]], 24],
  ]);

  const cases = [
    { tag: 0 },
    { tag: 1, _0: 2.5 },
    { tag: 2, w: 7, h: 18446744073709551615n, label: { tag: 0 } },
    { tag: 2, w: -3, h: 42n, label: { tag: 1, _0: "hi" } },
  ];
  for (let round = 0; round < 3; round++) {
    for (const c of cases) {
      const a1 = shape.put(io1, c), a2 = shape.put(io2, c);
      assert.equal(a1.inst, 1);
      assert.equal(a2.inst, 2);
      const o1 = shape.take(io1, a1), o2 = shape.take(io2, a2);
      assert.deepEqual(o1, c);
      assert.deepEqual(o2, c);
      assert.equal(Object.keys(o1)[0], "tag");
      if (c.tag === 2) assert.deepEqual(Object.keys(o1), ["tag", "w", "h", "label"]);
    }
  }
  for (const lookups of [t1.lookups, t2.lookups]) {
    assert.equal(lookups["new #i32,i64,ref"], 1);
    assert.equal(lookups["get0 #i32,i64,ref"], 1);
    assert.equal(lookups["get1 #i32,i64,ref"], 1);
    assert.equal(lookups["get2 #i32,i64,ref"], 1);
    assert.equal(lookups["new #f64"], 1);
    assert.equal(lookups["get0 #f64"], 1);
  }
});

test("list (inArray) resolves exports once per instance, preserves sharing, and converts u32", () => {
  const raw1 = { mutate: (a) => { a.items.push(99); a.items[0] = 42; return a; } };
  const raw2 = { echo: (a) => a };
  const t1 = makeTrackedExports(1, raw1), t2 = makeTrackedExports(2, raw2);
  const io1 = new FakeIo([]), io2 = new FakeIo([]);
  io1.start(t1.exports);
  io2.start(t2.exports);

  const listI32 = gc.list(() => gc.i32, true);
  const mutate = gc.wrap(io1, "mutate", [listI32], listI32);
  const echo = gc.wrap(io2, "echo", [listI32], listI32);

  for (let i = 0; i < 4; i++) {
    const xs = [1, 2, 3];
    const out = mutate(xs);
    assert.equal(out, xs);
    assert.deepEqual(xs, [42, 2, 3, 99]);
    const ys = [10, 20];
    assert.equal(echo(ys), ys);
  }
  for (const lookups of [t1.lookups, t2.lookups]) {
    assert.equal(lookups["list i32"], 1);
    assert.equal(lookups["putn i32"], 1);
    assert.equal(lookups["len i32"], 1);
    assert.equal(lookups["getn i32"], 1);
  }

  // u32 must not be treated as an identity codec (values >= 2^31 convert via |0 and >>>0).
  const listU32 = gc.list(() => gc.u32, false);
  const rawU = { echo_u32: (a) => { assert.equal(a.items[0], 4000000000 | 0); return a; } };
  const tu = makeTrackedExports(3, rawU);
  const iou = new FakeIo([]);
  iou.start(tu.exports);
  const echoU32 = gc.wrap(iou, "echo_u32", [listU32], listU32);
  assert.deepEqual(echoU32([4000000000, 0, 4294967295]), [4000000000, 0, 4294967295]);
});

test("lists of numbers keep every value across staging chunks", () => {
  const t = makeTrackedExports(1, { echo: (a) => ({ ...a }) }), io = new FakeIo([]);
  io.start(t.exports);
  const kinds = [
    [gc.f64, 8192, (i) => [NaN, -0, Infinity, i / 3][i % 4]],
    [gc.i32, 16384, (i) => (i % 2 ? -i : 2147483647 - i)],
    [gc.u32, 16384, (i) => 4294967295 - i],
    [gc.bool, 16384, (i) => i % 3 === 0],
    [gc.i64, 8192, (i) => -9223372036854775808n + BigInt(i)],
    [gc.u64, 8192, (i) => 18446744073709551615n - BigInt(i)],
  ];
  for (const [codec, chunk, make] of kinds) {
    const list = gc.list(() => codec, false), echo = gc.wrap(io, "echo", [list], list);
    for (const n of [0, 1, chunk - 1, chunk, chunk + 1]) {
      const xs = Array.from({ length: n }, (_, i) => make(i)), out = echo(xs);
      assert.notEqual(out, xs);
      assert.deepEqual(out, xs);
    }
  }
});

test("nested structs, 5+ field structs, and recursive enums round-trip cleanly", () => {
  const raw = {};
  addStructExports(raw, 1, "i32,i32,i32,i32,text", 5);
  addStructExports(raw, 1, "i32,ref,i32", 3);
  addStructExports(raw, 1, "#", 0, true);
  addStructExports(raw, 1, "#ref,i32", 2, true);
  const t = makeTrackedExports(1, raw);
  const io = new FakeIo([]);
  io.start(t.exports);

  // 5-field struct with bool + u32 + unit + i32 + str
  const wide = gc.record(() => [
    ["flag", 0, gc.bool],
    ["u", 4, gc.u32],
    ["empty", 8, gc.unit],
    ["n", 12, gc.i32],
    ["s", 16, gc.str],
  ]);
  const wv = { flag: true, u: 3000000000, empty: undefined, n: -7, s: "five" };
  const wOut = wide.take(io, wide.put(io, wv));
  assert.deepEqual(Object.keys(wOut), ["flag", "u", "empty", "n", "s"]);
  assert.deepEqual(wOut, wv);

  // Recursive enum Tree { Leaf, Node { left: List<Tree>, value: i32 } }
  const treeList = gc.list(() => tree, false);
  const tree = gc.choice(() => [
    [[], 4],
    [[["left", 4, treeList], ["value", 8, gc.i32]], 12],
  ]);
  const sample = {
    tag: 1,
    left: [{ tag: 0 }, { tag: 1, left: [{ tag: 0 }], value: 2 }],
    value: 1,
  };
  assert.deepEqual(tree.take(io, tree.put(io, sample)), sample);
});

test("linear tuple.take caches parts() and preserves field values and order", () => {
  const mem = new WebAssembly.Memory({ initial: 1 });
  let heap = 64;
  const io = new lin.Io([]);
  io.start({
    memory: mem,
    heap: { value: 64 },
    reset: (base) => { heap = base; },
    alloc: (size) => { const at = heap; heap += (size + 7) & ~7; return at; },
    failing: { value: 0 },
  });

  let partCalls = 0;
  const pair = lin.tuple(() => {
    partCalls++;
    return [["0", 0, lin.i32], ["1", 8, lin.f64], ["2", 16, lin.u32]];
  }, 24);

  const ptrs = [];
  for (let i = 0; i < 10; i++) ptrs.push(pair.put(io, [i - 5, i * 0.5, 4000000000 + i]));
  const afterPutCalls = partCalls;
  for (let i = 0; i < 10; i++) {
    const got = pair.take(io, ptrs[i]);
    assert.ok(Array.isArray(got));
    assert.deepEqual(got, [i - 5, i * 0.5, 4000000000 + i]);
  }
  // parts() must be resolved once for take, not once per tuple.
  assert.equal(partCalls - afterPutCalls, 1);
});

test("all field types, nested structs, nested options, and empty lists round-trip cleanly", () => {
  const raw = {};
  addStructExports(raw, 1, "i32,i32,i32,i64,i64,f64,text,i32", 8);
  addStructExports(raw, 1, "ref,ref,ref,ref", 4);
  addStructExports(raw, 1, "#ref", 1, true);
  addStructExports(raw, 1, "#i32", 1, true);
  addStructExports(raw, 1, "#", 0, true);
  addStructExports(raw, 1, "", 0);
  const t = makeTrackedExports(1, raw);
  const io = new FakeIo([]);
  io.start(t.exports);

  const allPrims = gc.record(() => [
    ["b", 0, gc.bool],
    ["i", 4, gc.i32],
    ["u", 8, gc.u32],
    ["i64v", 16, gc.i64],
    ["u64v", 24, gc.u64],
    ["f", 32, gc.f64],
    ["s", 40, gc.str],
    ["z", 44, gc.unit],
  ]);
  const emptyRec = gc.record(() => []);
  const optI32 = gc.choice(() => [[[], 4], [[["_0", 4, gc.i32]], 8]]);
  const optOptI32 = gc.choice(() => [[[], 4], [[["_0", 4, optI32]], 8]]);
  const listAll = gc.list(() => allPrims, false);
  const outer = gc.record(() => [
    ["inner", 0, allPrims],
    ["opt", 4, optOptI32],
    ["items", 8, listAll],
    ["zero", 12, emptyRec],
  ]);

  const sample = {
    inner: { b: false, i: -2147483648, u: 4294967295, i64v: -9007199254740993n, u64v: 18446744073709551615n, f: -0, s: "한🚀", z: undefined },
    opt: { tag: 1, _0: { tag: 1, _0: -42 } },
    items: [],
    zero: {},
  };
  const out = outer.take(io, outer.put(io, sample));
  assert.deepEqual(out, sample);
  assert.ok(Object.is(out.inner.f, -0));

  const noneSample = {
    inner: { b: true, i: 0, u: 0, i64v: 0n, u64v: 0n, f: Number.NaN, s: "", z: undefined },
    opt: { tag: 0 },
    items: [],
    zero: {},
  };
  const noneOut = outer.take(io, outer.put(io, noneSample));
  assert.ok(Number.isNaN(noneOut.inner.f));
  assert.deepEqual({ ...noneOut.inner, f: 0 }, { ...noneSample.inner, f: 0 });
  assert.deepEqual(noneOut.opt, { tag: 0 });
  assert.deepEqual(noneOut.items, []);
  assert.deepEqual(noneOut.zero, {});
});
