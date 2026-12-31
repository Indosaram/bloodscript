import { test } from "node:test";
import assert from "node:assert/strict";
import { stateOut, stateIn } from "./html.js";

test("Bytes and F64Array use base64 when shorter and keep plain arrays when shorter", () => {
  const shortBytes = new Uint8Array([1, 2]);
  assert.deepEqual(JSON.parse(stateOut(shortBytes)), ["b", [1, 2]]);
  const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const encodedBytes = JSON.parse(stateOut(bytes));
  assert.equal(encodedBytes[0], "b");
  assert.equal(typeof encodedBytes[1], "string");

  const shortInts = new Float64Array([1, 2, 3]);
  assert.deepEqual(JSON.parse(stateOut(shortInts)), ["d", [1, 2, 3]]);

  // Large F64Array of counters, 2-decimal prices, and mostly zeros stay plain JSON.
  const counters = Float64Array.from({ length: 1000 }, (_, i) => i);
  assert.ok(Array.isArray(JSON.parse(stateOut(counters))[1]));
  const prices = Float64Array.from({ length: 1000 }, (_, i) => Math.round((i % 500) * 1.99 * 100) / 100);
  assert.ok(Array.isArray(JSON.parse(stateOut(prices))[1]));
  const zeros = new Float64Array(1000);
  zeros[7] = Math.PI;
  assert.ok(Array.isArray(JSON.parse(stateOut(zeros))[1]));

  // High-precision floats use base64.
  const floats = Float64Array.from({ length: 120 }, (_, i) => Math.sin(i + 1) * 1e6);
  const encodedFloats = JSON.parse(stateOut(floats));
  assert.equal(encodedFloats[0], "d");
  assert.equal(typeof encodedFloats[1], "string");
});

test("stateOut/stateIn preserves special floats, empty arrays, views, and odd alignment", () => {
  assert.equal(stateIn(stateOut(new Uint8Array(0))).length, 0);
  assert.equal(stateIn(stateOut(new Float64Array(0))).length, 0);

  const specials = new Float64Array([0, -0, NaN, Infinity, -Infinity, Number.MIN_VALUE, -1e300]);
  const decodedSpecials = stateIn(stateOut(specials));
  for (let i = 0; i < specials.length; i++) {
    assert.ok(Object.is(decodedSpecials[i], specials[i]), `mismatch at ${i}`);
  }

  // Non-zero byteOffset views into larger buffers (including odd offset for Bytes).
  const bigBytes = Uint8Array.from({ length: 50 }, (_, i) => (i * 17) & 255);
  const byteView = bigBytes.subarray(3, 19);
  assert.deepEqual(stateIn(stateOut(byteView)), byteView);

  const bigFloats = Float64Array.from({ length: 20 }, (_, i) => Math.sin(i + 1) * 123.456789);
  const floatView = bigFloats.subarray(3, 15);
  assert.deepEqual(stateIn(stateOut(floatView)), floatView);

  // Nested object containing both arrays plus plain-array decoding.
  const nested = { a: byteView, b: floatView, c: [1, 2, 3] };
  const rt = stateIn(stateOut(nested));
  assert.deepEqual(rt.a, byteView);
  assert.deepEqual(rt.b, floatView);
  assert.deepEqual(rt.c, [1, 2, 3]);

  assert.deepEqual(stateIn('["b",[0,127,255]]'), new Uint8Array([0, 127, 255]));
  const plainF64 = stateIn('["d",[1,["f","-0"],["f","NaN"],["f","Infinity"]]]');
  assert.ok(Object.is(plainF64[0], 1));
  assert.ok(Object.is(plainF64[1], -0));
  assert.ok(Number.isNaN(plainF64[2]));
  assert.ok(Object.is(plainF64[3], Infinity));
});

test("stateOut/stateIn round-trips random Bytes and F64Array", () => {
  let seed = 0x12345678;
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
  for (const n of [1, 2, 3, 7, 16, 100, 1025]) {
    const b = Uint8Array.from({ length: n }, () => (rand() * 256) | 0);
    assert.deepEqual(stateIn(stateOut(b)), b);
    const f = Float64Array.from({ length: n }, () => (rand() - 0.5) * 1e6);
    const rf = stateIn(stateOut(f));
    assert.equal(rf.length, f.length);
    for (let i = 0; i < n; i++) assert.ok(Object.is(rf[i], f[i]));
  }
});

test("stateIn decodes base64 without Uint8Array.fromBase64", () => {
  const b = Uint8Array.from({ length: 40000 }, (_, i) => i & 255);
  const f = Float64Array.from({ length: 500 }, (_, i) => (i === 0 ? -0 : i === 1 ? NaN : Math.sin(i) * 1e6));
  const sb = stateOut(b);
  const sf = stateOut(f);
  assert.equal(typeof JSON.parse(sb)[1], "string");
  assert.equal(typeof JSON.parse(sf)[1], "string");

  const savedFrom = Uint8Array.fromBase64;
  delete Uint8Array.fromBase64;
  try {
    assert.deepEqual(stateIn(sb), b);
    const rf = stateIn(sf);
    assert.equal(rf.length, f.length);
    for (let i = 0; i < f.length; i++) assert.ok(Object.is(rf[i], f[i]));
  } finally {
    if (savedFrom) Uint8Array.fromBase64 = savedFrom;
  }
});
