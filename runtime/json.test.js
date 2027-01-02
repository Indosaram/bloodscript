import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { None } from "./core.js";
import { BsMap, BsSet } from "./collections.js";
import {
  jsonBool,
  jsonI32,
  jsonU32,
  jsonI64,
  jsonU64,
  jsonF64,
  jsonStr,
  jsonUnit,
  jsonBytes,
  jsonOption,
  jsonList,
  jsonTuple,
  jsonMapStr,
  jsonSet,
  jsonStruct,
  jsonEnum,
  jsonValue,
  Json_encode,
  Json_decode,
  Json_decode_bytes,
  Json_encode_safe_script,
  Json_parse,
  Json_text,
  legacyJsonStruct,
  legacyJsonEnum,
  legacyJsonOption,
} from "./json.js";
import { jsI32, jsStr } from "./ffi.js";

const Some = (x) => ({ tag: 1, _0: x });

function unwrapOk(res) {
  if (res.tag !== 0) assert.fail(`expected Ok, got Err: ${JSON.stringify(res._0)}`);
  return res._0;
}

function unwrapErr(res) {
  if (res.tag !== 1) assert.fail(`expected Err, got Ok: ${String(res._0)}`);
  return res._0;
}

describe("primitives", () => {
  it("bool round-trip and validation", () => {
    assert.equal(Json_encode(jsonBool, true), "true");
    assert.equal(Json_encode(jsonBool, false), "false");
    assert.equal(unwrapOk(Json_decode(jsonBool, "true")), true);
    assert.equal(unwrapOk(Json_decode(jsonBool, "false")), false);
    assert.equal(unwrapErr(Json_decode(jsonBool, "1")).path, "$");
  });

  it("i32 and u32 bounds", () => {
    assert.equal(Json_encode(jsonI32, -2147483648), "-2147483648");
    assert.equal(unwrapOk(Json_decode(jsonI32, "2147483647")), 2147483647);
    assert.equal(unwrapErr(Json_decode(jsonI32, "2147483648")).path, "$");
    assert.equal(unwrapErr(Json_decode(jsonI32, "1.5")).path, "$");

    assert.equal(Json_encode(jsonU32, 4294967295), "4294967295");
    assert.equal(unwrapOk(Json_decode(jsonU32, "0")), 0);
    assert.equal(unwrapErr(Json_decode(jsonU32, "-1")).path, "$");
    assert.equal(unwrapErr(Json_decode(jsonU32, "4294967296")).path, "$");
  });

  it("i64 and u64 precision beyond 2^53", () => {
    const bigPos = 9007199254740993n; // 2^53 + 1
    const bigNeg = -9223372036854775808n;
    const bigMaxI64 = 9223372036854775807n;
    const bigMaxU64 = 18446744073709551615n;

    const encodedI64 = Json_encode(jsonI64, bigPos);
    assert.equal(encodedI64, "9007199254740993");
    assert.equal(unwrapOk(Json_decode(jsonI64, encodedI64)), bigPos);
    assert.equal(unwrapOk(Json_decode(jsonI64, '"9007199254740993"')), bigPos);
    assert.equal(unwrapOk(Json_decode(jsonI64, String(bigNeg))), bigNeg);
    assert.equal(unwrapOk(Json_decode(jsonI64, String(bigMaxI64))), bigMaxI64);
    assert.equal(unwrapErr(Json_decode(jsonI64, '"9223372036854775808"')).path, "$");
    assert.equal(unwrapErr(Json_decode(jsonI64, '"-9223372036854775809"')).path, "$");

    const encodedU64 = Json_encode(jsonU64, bigMaxU64);
    assert.equal(encodedU64, "18446744073709551615");
    assert.equal(unwrapOk(Json_decode(jsonU64, encodedU64)), bigMaxU64);
    assert.equal(unwrapOk(Json_decode(jsonU64, '"18446744073709551615"')), bigMaxU64);
    assert.equal(unwrapErr(Json_decode(jsonU64, "-1")).path, "$");
    assert.equal(unwrapErr(Json_decode(jsonU64, '"18446744073709551616"')).path, "$");
  });

  it("f64 rejects non-finite numbers", () => {
    assert.equal(Json_encode(jsonF64, 3.25), "3.25");
    assert.equal(Json_encode(jsonF64, NaN), "null");
    assert.equal(Json_encode(jsonF64, Infinity), "null");
    assert.equal(unwrapOk(Json_decode(jsonF64, "3.25")), 3.25);
    assert.equal(unwrapErr(Json_decode(jsonF64, "null")).path, "$");
    assert.equal(unwrapErr(Json_decode(jsonF64, '"3.25"')).path, "$");
  });

  it("str and unit", () => {
    const s = 'hello "world"\n';
    assert.equal(Json_encode(jsonStr, s), JSON.stringify(s));
    assert.equal(unwrapOk(Json_decode(jsonStr, JSON.stringify(s))), s);
    assert.equal(unwrapErr(Json_decode(jsonStr, "123")).path, "$");

    assert.equal(Json_encode(jsonUnit, undefined), "null");
    assert.equal(unwrapOk(Json_decode(jsonUnit, "null")), undefined);
    assert.equal(unwrapErr(Json_decode(jsonUnit, "0")).path, "$");
  });

  it("bytes base64 round-trip and large chunked buffer", () => {
    const empty = new Uint8Array(0);
    assert.equal(Json_encode(jsonBytes, empty), '""');
    assert.deepEqual(unwrapOk(Json_decode(jsonBytes, '""')), empty);

    const sample = new Uint8Array([0, 1, 2, 253, 254, 255]);
    const enc = Json_encode(jsonBytes, sample);
    assert.deepEqual(unwrapOk(Json_decode(jsonBytes, enc)), sample);

    const large = new Uint8Array(70000);
    for (let i = 0; i < large.length; i++) large[i] = i & 0xff;
    assert.deepEqual(unwrapOk(Json_decode(jsonBytes, Json_encode(jsonBytes, large))), large);

    assert.equal(unwrapErr(Json_decode(jsonBytes, '"not!base64"')).path, "$");
  });
});

describe("containers", () => {
  it("Option", () => {
    const optI32 = jsonOption(jsonI32);
    assert.equal(Json_encode(optI32, None), "null");
    assert.equal(Json_encode(optI32, Some(42)), "42");
    assert.deepEqual(unwrapOk(Json_decode(optI32, "null")), None);
    assert.deepEqual(unwrapOk(Json_decode(optI32, "42")), Some(42));
    assert.equal(unwrapErr(Json_decode(optI32, '"bad"')).path, "$");
  });

  it("List and Tuple", () => {
    const listStr = jsonList(jsonStr);
    assert.equal(Json_encode(listStr, ["a", "b"]), '["a","b"]');
    assert.deepEqual(unwrapOk(Json_decode(listStr, '["a","b"]')), ["a", "b"]);
    assert.equal(unwrapErr(Json_decode(listStr, '["a",2]')).path, "$[1]");

    const pair = jsonTuple([jsonStr, jsonI32]);
    assert.equal(Json_encode(pair, ["x", 7]), '["x",7]');
    assert.deepEqual(unwrapOk(Json_decode(pair, '["x",7]')), ["x", 7]);
    assert.equal(unwrapErr(Json_decode(pair, '["x"]')).path, "$");
    assert.equal(unwrapErr(Json_decode(pair, '["x","y"]')).path, "$[1]");
  });

  it("Map<str, V> and Set", () => {
    const mapI32 = jsonMapStr(jsonI32);
    const m = new BsMap();
    m.entries.set("alpha", ["alpha", 1]);
    m.entries.set("beta", ["beta", 2]);
    const enc = Json_encode(mapI32, m);
    assert.equal(enc, '{"alpha":1,"beta":2}');
    const dec = unwrapOk(Json_decode(mapI32, enc));
    assert.equal(dec.entries.get("alpha")[1], 1);
    assert.equal(dec.entries.get("beta")[1], 2);
    assert.equal(unwrapErr(Json_decode(mapI32, '{"alpha":"oops"}')).path, "$.alpha");

    const setStr = jsonSet({ key: (x) => x }, jsonStr);
    const s = new BsSet();
    s.entries.set("one", "one");
    s.entries.set("two", "two");
    const encSet = Json_encode(setStr, s);
    assert.equal(encSet, '["one","two"]');
    const decSet = unwrapOk(Json_decode(setStr, encSet));
    assert.deepEqual([...decSet], ["one", "two"]);
  });
});

describe("structs, enums, and error paths", () => {
  const ItemCodec = jsonStruct(
    "Item",
    [
      ["name", "item_name", () => jsonStr],
      ["km", "distance_km", () => jsonF64],
      ["note", "note", () => jsonOption(jsonStr)],
    ],
    true,
  );

  const RouteCodec = jsonStruct("Route", [
    ["id", "id", () => jsonI64],
    ["items", "items", () => jsonList(ItemCodec)],
  ]);

  it("nested structs with renamed fields and exact $.items[1].km error path", () => {
    const route = {
      id: 9007199254740993n,
      items: [
        { item_name: "A", distance_km: 1.5, note: Some("start") },
        { item_name: "B", distance_km: 4.25, note: None },
      ],
    };
    const enc = Json_encode(RouteCodec, route);
    const dec = unwrapOk(Json_decode(RouteCodec, enc));
    assert.equal(dec.id, 9007199254740993n);
    assert.deepEqual(dec.items, route.items);
    assert.deepEqual(Object.keys(dec.items[0]), ["item_name", "distance_km", "note"]);

    // Missing optional field defaults to None
    const decMissing = unwrapOk(
      Json_decode(RouteCodec, '{"id":1,"items":[{"name":"A","km":2}]}'),
    );
    assert.deepEqual(decMissing.items[0].note, None);

    // Exact nested error path
    const err = unwrapErr(
      Json_decode(
        RouteCodec,
        '{"id":1,"items":[{"name":"A","km":2},{"name":"B","km":"not-a-number"}]}',
      ),
    );
    assert.equal(err.path, "$.items[1].km");
  });

  it("enums with custom tagKey = 'type'", () => {
    const ShapeCodec = jsonEnum(
      "Shape",
      [
        ["Point", []],
        [
          "Circle",
          [
            ["r", "radius", () => jsonF64],
          ],
        ],
        [
          "Rect",
          [
            ["w", "width", () => jsonI32],
            ["h", "height", () => jsonI32],
          ],
        ],
      ],
      "type",
    );

    assert.equal(Json_encode(ShapeCodec, { tag: 0 }), '"Point"');
    assert.deepEqual(unwrapOk(Json_decode(ShapeCodec, '"Point"')), { tag: 0 });

    const circleEnc = Json_encode(ShapeCodec, { tag: 1, radius: 2.5 });
    assert.equal(circleEnc, '{"type":"Circle","r":2.5}');
    assert.deepEqual(unwrapOk(Json_decode(ShapeCodec, circleEnc)), { tag: 1, radius: 2.5 });

    const rectEnc = Json_encode(ShapeCodec, { tag: 2, width: 10, height: 20 });
    assert.equal(rectEnc, '{"type":"Rect","w":10,"h":20}');
    assert.deepEqual(unwrapOk(Json_decode(ShapeCodec, rectEnc)), {
      tag: 2,
      width: 10,
      height: 20,
    });

    assert.equal(unwrapErr(Json_decode(ShapeCodec, '{"type":"Unknown"}')).path, "$");
    assert.equal(unwrapErr(Json_decode(ShapeCodec, '{"type":"Rect","w":"bad","h":1}')).path, "$.w");
  });
});

describe("syntax errors, UTF-8, JsonValue, and script escaping", () => {
  it("invalid JSON syntax returns Err at $", () => {
    const err = unwrapErr(Json_decode(jsonI32, "{bad json"));
    assert.equal(err.path, "$");
  });

  it("Json_decode_bytes rejects malformed UTF-8", () => {
    const valid = new TextEncoder().encode('"hello"');
    assert.equal(unwrapOk(Json_decode_bytes(jsonStr, valid)), "hello");

    const invalidUtf8 = new Uint8Array([0x22, 0xff, 0xfe, 0x22]);
    const err = unwrapErr(Json_decode_bytes(jsonStr, invalidUtf8));
    assert.equal(err.path, "$");
    assert.equal(err.message, "invalid UTF-8");
  });

  it("JsonValue round-trip", () => {
    const obj = new BsMap();
    obj.entries.set("n", ["n", { tag: 0 }]);
    obj.entries.set("b", ["b", { tag: 1, _0: true }]);
    obj.entries.set("x", ["x", { tag: 2, _0: 3.5 }]);
    obj.entries.set("s", ["s", { tag: 3, _0: "hi" }]);
    obj.entries.set("a", ["a", { tag: 4, _0: [{ tag: 2, _0: 1 }, { tag: 1, _0: false }] }]);

    const val = { tag: 5, _0: obj };
    const enc = Json_encode(jsonValue, val);
    const dec = unwrapOk(Json_decode(jsonValue, enc));
    assert.equal(dec.tag, 5);
    assert.deepEqual(dec._0.entries.get("n")[1], { tag: 0 });
    assert.deepEqual(dec._0.entries.get("b")[1], { tag: 1, _0: true });
    assert.deepEqual(dec._0.entries.get("x")[1], { tag: 2, _0: 3.5 });
    assert.deepEqual(dec._0.entries.get("s")[1], { tag: 3, _0: "hi" });
    assert.deepEqual(dec._0.entries.get("a")[1], {
      tag: 4,
      _0: [{ tag: 2, _0: 1 }, { tag: 1, _0: false }],
    });
  });

  it("Json_encode_safe_script escapes <, >, &, U+2028, and U+2029", () => {
    const payload = "</script><script>a & b --> ]]> \u2028\u2029";
    const out = Json_encode_safe_script(jsonStr, payload);
    assert.equal(out.includes("<"), false);
    assert.equal(out.includes(">"), false);
    assert.equal(out.includes("&"), false);
    assert.equal(out.includes("\u2028"), false);
    assert.equal(out.includes("\u2029"), false);
    assert.equal(out.includes("\\u003c/script\\u003e"), true);
    assert.equal(out.includes("\\u0026"), true);
    assert.equal(out.includes("\\u2028"), true);
    assert.equal(out.includes("\\u2029"), true);
    assert.equal(unwrapOk(Json_decode(jsonStr, out)), payload);
  });
});

describe("trait Json interop, defaults, legacy compat, and edge cases", () => {
  const customTag = {
    json_write(self, out) {
      jsonStr.json_write("tag:" + self.v, out);
    },
    json_read(raw, path) {
      const r = jsonStr.json_read(raw, path);
      if (r.tag === 1) return r;
      if (!r._0.startsWith("tag:")) {
        return { tag: 1, _0: { path, message: "missing tag: prefix" } };
      }
      return { tag: 0, _0: { v: r._0.slice(4) } };
    },
  };

  it("manual impl Json dicts work directly and inside all container/struct/enum codecs", () => {
    assert.equal(Json_encode(customTag, { v: "ok" }), '"tag:ok"');
    assert.deepEqual(unwrapOk(Json_decode(customTag, '"tag:ok"')), { v: "ok" });
    assert.equal(unwrapErr(Json_decode(customTag, '"bad"')).path, "$");

    const optC = jsonOption(customTag);
    assert.equal(Json_encode(optC, Some({ v: "a" })), '"tag:a"');
    assert.deepEqual(unwrapOk(Json_decode(optC, '"tag:a"')), Some({ v: "a" }));

    const listC = jsonList(customTag);
    assert.equal(Json_encode(listC, [{ v: "x" }]), '["tag:x"]');
    assert.deepEqual(unwrapOk(Json_decode(listC, '["tag:x"]')), [{ v: "x" }]);
    assert.equal(unwrapErr(Json_decode(listC, '["nope"]')).path, "$[0]");

    const tupleC = jsonTuple([customTag, jsonI32]);
    assert.deepEqual(unwrapOk(Json_decode(tupleC, '["tag:t",5]')), [{ v: "t" }, 5]);

    const mapC = jsonMapStr(customTag);
    const m = unwrapOk(Json_decode(mapC, '{"k":"tag:m"}'));
    assert.deepEqual(m.entries.get("k")[1], { v: "m" });
    assert.equal(Json_encode(mapC, m), '{"k":"tag:m"}');

    const setC = jsonSet({ key: (x) => x.v }, customTag);
    const s = unwrapOk(Json_decode(setC, '["tag:s"]'));
    assert.deepEqual([...s], [{ v: "s" }]);
    assert.equal(Json_encode(setC, s), '["tag:s"]');

    const structC = jsonStruct("Wrap", [["t", "t", () => customTag]], true);
    assert.equal(Json_encode(structC, { t: { v: "w" } }), '{"t":"tag:w"}');
    assert.deepEqual(unwrapOk(Json_decode(structC, '{"t":"tag:w"}')), { t: { v: "w" } });

    const enumC = jsonEnum("E", [["One", [["t", "t", () => customTag]]]]);
    assert.equal(Json_encode(enumC, { tag: 0, t: { v: "e" } }), '{"tag":"One","t":"tag:e"}');
    assert.deepEqual(unwrapOk(Json_decode(enumC, '{"tag":"One","t":"tag:e"}')), { tag: 0, t: { v: "e" } });
  });

  it("built-in codecs expose json_write and json_read returning Result", () => {
    const buf = { s: "" };
    jsonI32.json_write(42, buf);
    assert.equal(buf.s, "42");
    assert.deepEqual(jsonI32.json_read(42, "$.n"), { tag: 0, _0: 42 });
    const err = jsonI32.json_read("bad", "$.n");
    assert.equal(err.tag, 1);
    assert.equal(err._0.path, "$.n");

    for (const c of [
      jsonBool, jsonI32, jsonU32, jsonI64, jsonU64, jsonF64, jsonStr, jsonUnit, jsonBytes, jsonValue,
      jsonOption(jsonI32), jsonList(jsonI32), jsonTuple([jsonI32]), jsonMapStr(jsonI32),
      jsonSet({ key: String }, jsonI32), jsonStruct("S", []), jsonEnum("E", [["A", []]]),
    ]) {
      assert.equal(typeof c.json_write, "function");
      assert.equal(typeof c.json_read, "function");
    }
  });

  it("jsonStruct and jsonEnum honor field[3] default thunks on missing keys", () => {
    const Cfg = jsonStruct("Cfg", [
      ["host", "host", () => jsonStr, () => "localhost"],
      ["port", "port", () => jsonI32, () => 8080],
    ]);
    assert.deepEqual(unwrapOk(Json_decode(Cfg, "{}")), { host: "localhost", port: 8080 });
    assert.deepEqual(unwrapOk(Json_decode(Cfg, '{"port":3000}')), { host: "localhost", port: 3000 });

    const Action = jsonEnum("Action", [
      ["Fetch", [
        ["url", "url", () => jsonStr],
        ["retries", "retries", () => jsonI32, () => 3],
      ]],
    ]);
    assert.deepEqual(unwrapOk(Json_decode(Action, '{"tag":"Fetch","url":"/api"}')), {
      tag: 0,
      url: "/api",
      retries: 3,
    });
  });

  it("Json_parse and Json_text work with new codecs and keep legacy codecs intact", () => {
    const Point = jsonStruct("Point", [["x", "x", () => jsonI32], ["y", "y", () => jsonOption(jsonStr)]]);
    const txt = Json_text({ x: 3, y: Some("hi") }, Point);
    assert.equal(txt, '{"x":3,"y":"hi"}');
    assert.deepEqual(Json_parse(txt, Point), { x: 3, y: Some("hi") });

    const Ev = jsonEnum("Ev", [["Ping", []], ["Val", [["n", "n", () => jsonI32]]]]);
    assert.deepEqual(Json_parse(Json_text({ tag: 1, n: 9 }, Ev), Ev), { tag: 1, n: 9 });
    assert.deepEqual(Json_parse("null", jsonOption(jsonI32)), None);

    const LegacyPoint = legacyJsonStruct("LP", [["x", "x", () => jsI32], ["y", "y", () => legacyJsonOption(jsStr)]]);
    assert.deepEqual(Json_parse('{"x":7,"y":null}', LegacyPoint), { x: 7, y: None });
    const LegacyEv = legacyJsonEnum("LE", [["A", []]]);
    assert.deepEqual(Json_parse('"A"', LegacyEv), { tag: 0 });
  });

  it("handles f64 BigInt round-trip, -0 normalization on i32/u32, and lone-surrogate keys", () => {
    const bigF = 10000000000000000; // 1e16 (>= 2^53)
    const encF = Json_encode(jsonF64, bigF);
    assert.equal(unwrapOk(Json_decode(jsonF64, encF)), bigF);
    assert.equal(unwrapOk(Json_decode(jsonF64, "9007199254740992")), 9007199254740992);

    const zi = unwrapOk(Json_decode(jsonI32, "-0"));
    const zu = unwrapOk(Json_decode(jsonU32, "-0"));
    assert.ok(Object.is(zi, 0));
    assert.ok(Object.is(zu, 0));

    const m = unwrapOk(Json_decode(jsonMapStr(jsonI32), '{"a\\ud800b":1}'));
    assert.ok(m.entries.has("a\ufffdb"));
    assert.equal(m.entries.get("a\ufffdb")[1], 1);

    const v = unwrapOk(Json_decode(jsonValue, '{"k\\udc00":2}'));
    assert.ok(v._0.entries.has("k\ufffd"));
    assert.deepEqual(v._0.entries.get("k\ufffd")[1], { tag: 2, _0: 2 });
  });

  it("guards against stack overflow on deeply nested JSON in Json_decode and Json_decode_bytes", () => {
    // 1. Nested arrays > MAX_JSON_DEPTH (256) with jsonValue
    const deepArr = "[".repeat(300) + "1" + "]".repeat(300);
    const errArr = unwrapErr(Json_decode(jsonValue, deepArr));
    assert.equal(errArr.message, "nesting depth exceeded");

    // 2. Nested objects > MAX_JSON_DEPTH (256) with jsonValue
    const deepObj = '{"a":'.repeat(300) + "1" + "}".repeat(300);
    const errObj = unwrapErr(Json_decode(jsonValue, deepObj));
    assert.equal(errObj.message, "nesting depth exceeded");

    // 3. Recursive struct codec exceeding depth limit
    const NodeCodec = jsonStruct("Node", [
      ["next", "next", () => jsonOption(NodeCodec)],
    ]);
    const deepNodes = '{"next":'.repeat(300) + "null" + "}".repeat(300);
    const errNode = unwrapErr(Json_decode(NodeCodec, deepNodes));
    assert.equal(errNode.message, "nesting depth exceeded");

    // 4. Extreme depth returns Err cleanly (never throws RangeError)
    const extreme = "[".repeat(20000) + "0" + "]".repeat(20000);
    const errExtreme = unwrapErr(Json_decode(jsonValue, extreme));
    assert.ok(errExtreme.path.startsWith("$"));
    assert.equal(errExtreme.message, "nesting depth exceeded");

    const errBytes = unwrapErr(Json_decode_bytes(jsonValue, new TextEncoder().encode(extreme)));
    assert.ok(errBytes.path.startsWith("$"));
    assert.equal(errBytes.message, "nesting depth exceeded");

    // 4b. RangeError fallback catches stack overflow from custom decoders cleanly
    const rangeErrCodec = {
      json_read() {
        throw new RangeError("Maximum call stack size exceeded");
      },
    };
    const errFallback = unwrapErr(Json_decode(rangeErrCodec, "{}"));
    assert.equal(errFallback.path, "$");
    assert.equal(errFallback.message, "nesting depth exceeded");

    // 5. Large flat arrays succeed cleanly without hitting depth cap
    const flat = "[" + Array.from({ length: 1000 }, (_, i) => i).join(",") + "]";
    const decodedFlat = unwrapOk(Json_decode(jsonList(jsonI32), flat));
    assert.equal(decodedFlat.length, 1000);
  });

  it("matches JSON.stringify across escapes/control chars/Unicode/surrogates, memoizes field thunks, and preserves nested lazy error paths", () => {
    const samples = [
      "",
      "plain-ascii-123",
      'quote"and\\backslash',
      "ctrl\x00\x01\x08\t\n\r\x1f",
      "한국어 café naïve — €",
      "emoji 😀🚀🇺🇸",
      "lone-hi-\ud800-and-lo-\udfff",
    ];
    for (const s of samples) {
      assert.equal(Json_encode(jsonStr, s), JSON.stringify(s));
    }
    assert.equal(Json_encode(jsonList(jsonStr), samples), JSON.stringify(samples));

    let structThunkCalls = 0;
    let enumThunkCalls = 0;
    const Row = jsonStruct("Row", [
      ["k", "k", () => { structThunkCalls++; return jsonStr; }],
      ["xs", "xs", () => jsonList(jsonI32)],
    ]);
    const rows = Array.from({ length: 10 }, (_, i) => ({ k: `r${i}`, xs: [i, i + 1] }));
    const encRows = Json_encode(jsonList(Row), rows);
    assert.deepEqual(unwrapOk(Json_decode(jsonList(Row), encRows)), rows);
    assert.equal(structThunkCalls, 1, "jsonStruct must resolve field thunks lazily once");

    const Msg = jsonEnum("Msg", [
      ["Data", [["vals", "vals", () => { enumThunkCalls++; return jsonList(jsonStr); }]]],
    ]);
    for (let i = 0; i < 5; i++) {
      const enc = Json_encode(Msg, { tag: 0, vals: ["a", "b"] });
      assert.deepEqual(unwrapOk(Json_decode(Msg, enc)), { tag: 0, vals: ["a", "b"] });
    }
    assert.equal(enumThunkCalls, 1, "jsonEnum must resolve variant field thunks lazily once");

    // Nested error path across struct -> list -> enum -> tuple -> map -> custom codec returning sub-path
    const customSub = {
      json_write(v, buf) { jsonStr.json_write(v, buf); },
      json_read(raw, path) {
        if (raw !== "ok") return { tag: 1, _0: { path: path + ".inner", message: "bad inner" } };
        return { tag: 0, _0: raw };
      },
    };
    const Nested = jsonStruct("Nested", [
      ["items", "items", () => jsonList(jsonEnum("E", [
        ["Wrap", [["pair", "pair", () => jsonTuple([jsonI32, jsonMapStr(customSub)])]]],
      ]))],
    ]);
    const badJson = '{"items":[{"tag":"Wrap","pair":[1,{"k":"ok"}]},{"tag":"Wrap","pair":[2,{"m":"nope"}]}]}';
    const err = unwrapErr(Json_decode(Nested, badJson));
    assert.equal(err.path, "$.items[1].pair[1].m.inner");
    assert.equal(err.message, "bad inner");

    // List primitive fast-path errors report exact index
    assert.equal(unwrapErr(Json_decode(jsonList(jsonStr), '["ok", 42]')).path, "$[1]");
    assert.equal(unwrapErr(Json_decode(jsonList(jsonI32), '[1, 2, 1.5]')).path, "$[2]");
  });
});
