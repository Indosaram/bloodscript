import { test } from "node:test";
import assert from "node:assert/strict";
import * as gc from "./wasm_gc.js";
import * as linear from "./wasm.js";
import { Io as BaseIo } from "./wasm.js";
import { List_clear, List_insert, List_pop, List_push, List_remove } from "./core.js";
import { setIndex } from "./collections.js";
import { jsI32, jsList } from "./ffi.js";

class FakeIo extends BaseIo {
  start(exports) { this.x = exports; this.u8 = this.f64 = null; }
  id(at) { return at; }
  clear() { this.x.failing.value = 0; }
  stage(Type) {
    return Type === Uint8Array
      ? (this.u8 ??= new Uint8Array(this.x.stage.buffer))
      : (this.f64 ??= new Float64Array(this.x.stage.buffer));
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

function makeListExports(extra = {}) {
  const calls = { list: 0, put: 0, at: 0 };
  return {
    calls,
    exports: {
      failing: { value: 0 },
      "list i32": (n) => { calls.list++; return new Array(n); },
      "len i32": (a) => a.length,
      "put i32": (a, i, v) => { calls.put++; a[i] = v; },
      "at i32": (a, i) => { calls.at++; return a[i]; },
      sum_i32: (a) => a.reduce((s, x) => s + x, 0),
      id_i32: (a) => a,
      same_ref: (a, b) => (a === b ? 1 : 0),
      bump_first: (a) => { a[0] += 100; return a[0]; },
      ...extra,
    },
  };
}

test("caches read-only argument lists >= 64 and skips copy on repeat calls", () => {
  const { calls, exports } = makeListExports();
  const io = new FakeIo([]);
  io.start(exports);
  const sum = gc.wrap(io, "sum_i32", [gc.list(() => gc.i32, false, true)], gc.i32);
  const xs = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.equal(sum(xs), 5050);
  assert.equal(calls.list, 1);
  assert.equal(calls.put, 100);
  // Second call with the same list skips copying completely.
  assert.equal(sum(xs), 5050);
  assert.equal(calls.list, 1);
  assert.equal(calls.put, 100);
});

test("skips cache for small lists under 64 elements", () => {
  const { calls, exports } = makeListExports();
  const io = new FakeIo([]);
  io.start(exports);
  const sum = gc.wrap(io, "sum_i32", [gc.list(() => gc.i32, false, true)], gc.i32);
  const small = Array.from({ length: 63 }, (_, i) => i);
  assert.equal(sum(small), 1953);
  assert.equal(sum(small), 1953);
  assert.equal(calls.list, 2);
  assert.equal(calls.put, 126);

  calls.list = calls.put = 0;
  const edge = Array.from({ length: 64 }, (_, i) => i);
  assert.equal(sum(edge), 2016);
  assert.equal(sum(edge), 2016);
  assert.equal(calls.list, 1);
  assert.equal(calls.put, 64);
});

test("preserves list identity when cached list is returned or aliased", () => {
  const { calls, exports } = makeListExports();
  const io = new FakeIo([]);
  io.start(exports);
  const listCodec = gc.list(() => gc.i32, false, true);
  const id = gc.wrap(io, "id_i32", [listCodec], listCodec);
  const same = gc.wrap(io, "same_ref", [listCodec, listCodec], gc.bool);
  const xs = Array.from({ length: 80 }, (_, i) => i);
  assert.equal(id(xs), xs);
  assert.equal(id(xs), xs);
  assert.equal(calls.list, 1);
  assert.equal(calls.at, 0);
  assert.equal(same(xs, xs), true);
  assert.equal(calls.list, 1);
});

test("invalidates cached list on every JS mutating method and setIndex", () => {
  const { calls, exports } = makeListExports();
  const io = new FakeIo([]);
  io.start(exports);
  const sum = gc.wrap(io, "sum_i32", [gc.list(() => gc.i32, false, true)], gc.i32);
  const xs = Array.from({ length: 64 }, () => 1);
  assert.equal(sum(xs), 64);
  assert.equal(calls.list, 1);

  setIndex(xs, 0, 11);
  assert.equal(sum(xs), 74);
  assert.equal(calls.list, 2);

  List_push(xs, 5);
  assert.equal(sum(xs), 79);
  assert.equal(calls.list, 3);

  assert.deepEqual(List_pop(xs), { tag: 1, _0: 5 });
  assert.equal(sum(xs), 74);
  assert.equal(calls.list, 4);

  List_insert(xs, 1, 20);
  assert.equal(sum(xs), 94);
  assert.equal(calls.list, 5);

  assert.equal(List_remove(xs, 1), 20);
  assert.equal(sum(xs), 74);
  assert.equal(calls.list, 6);

  List_clear(xs);
  assert.equal(sum(xs), 0);
  assert.equal(calls.list, 7);
});

test("never caches lists when changes is true or cache flag is false", () => {
  const { calls, exports } = makeListExports();
  const io = new FakeIo([]);
  io.start(exports);
  const bump = gc.wrap(io, "bump_first", [gc.list(() => gc.i32, true, true)], gc.i32);
  const sumNoCache = gc.wrap(io, "sum_i32", [gc.list(() => gc.i32, false, false)], gc.i32);
  const xs = Array.from({ length: 64 }, () => 1);
  assert.equal(bump(xs), 101);
  assert.equal(xs[0], 101);
  assert.equal(bump(xs), 201);
  assert.equal(xs[0], 201);
  assert.equal(calls.list, 2);

  calls.list = 0;
  assert.equal(sumNoCache(xs), 264);
  assert.equal(sumNoCache(xs), 264);
  assert.equal(calls.list, 2);
});

test("never caches Bytes or F64Array", () => {
  const { calls, exports } = makeBulkExports();
  const io = new FakeIo([]);
  io.start(exports);
  const echoB = gc.wrap(io, "echo_bytes", [gc.bytes(false)], gc.bytes(false));
  const echoF = gc.wrap(io, "echo_floats", [gc.floats(false)], gc.floats(false));
  const b = new Uint8Array(128).fill(7);
  const f = new Float64Array(128).fill(2.5);
  echoB(b);
  echoB(b);
  assert.equal(calls.putnB, 2);
  echoF(f);
  echoF(f);
  assert.equal(calls.putnF, 2);
});

test("invalidates cached list when updated by linear Wasm", () => {
  const { calls, exports } = makeListExports();
  const io = new FakeIo([]);
  io.start(exports);
  const sum = gc.wrap(io, "sum_i32", [gc.list(() => gc.i32, false, true)], gc.i32);
  const xs = Array.from({ length: 64 }, () => 1);
  assert.equal(sum(xs), 64);
  assert.equal(calls.list, 1);

  // Simulate a linear Wasm update mutating xs in place.
  const mem = new WebAssembly.Memory({ initial: 1 });
  const ints = new Int32Array(mem.buffer);
  ints[0] = 64; // len
  ints[1] = 64; // cap
  ints[2] = 16; // data ptr
  for (let i = 0; i < 64; i++) ints[4 + i] = 2;
  const linIo = new linear.Io([]);
  linIo.start({ memory: mem, heap: { value: 0 }, reset: () => {}, failing: { value: 0 } });
  linear.list(() => linear.i32, true).update(linIo, xs, 0);

  assert.equal(xs[0], 2);
  assert.equal(sum(xs), 128);
  assert.equal(calls.list, 2);
});

test("normal extern jsList copies both ways without corrupting cached list", () => {
  const { calls, exports } = makeListExports();
  const io = new FakeIo([]);
  io.start(exports);
  const sum = gc.wrap(io, "sum_i32", [gc.list(() => gc.i32, false, true)], gc.i32);
  const xs = Array.from({ length: 64 }, () => 1);
  assert.equal(sum(xs), 64);
  assert.equal(calls.list, 1);

  const conv = jsList(jsI32);
  const passedToJs = conv.out(xs, {});
  assert.notEqual(passedToJs, xs);
  passedToJs[0] = 999;
  passedToJs.push(123);
  // Original list and its WasmGC cache remain intact.
  assert.equal(sum(xs), 64);
  assert.equal(calls.list, 1);
});

test("different Io instances or codecs do not collide in cache", () => {
  const m1 = makeListExports();
  const m2 = makeListExports();
  const io1 = new FakeIo([]), io2 = new FakeIo([]);
  io1.start(m1.exports);
  io2.start(m2.exports);
  const sum1 = gc.wrap(io1, "sum_i32", [gc.list(() => gc.i32, false, true)], gc.i32);
  const sum2 = gc.wrap(io2, "sum_i32", [gc.list(() => gc.i32, false, true)], gc.i32);
  const xs = Array.from({ length: 64 }, () => 3);
  assert.equal(sum1(xs), 192);
  assert.equal(m1.calls.list, 1);
  assert.equal(sum2(xs), 192);
  assert.equal(m2.calls.list, 1);
});

