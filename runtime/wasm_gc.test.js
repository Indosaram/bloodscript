import { test } from "node:test";
import assert from "node:assert/strict";
import * as gc from "./wasm_gc.js";
import { Io as BaseIo } from "./wasm.js";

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
