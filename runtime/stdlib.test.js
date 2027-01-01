import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Fail, None, Trap } from "./core.js";
import * as std from "./stdlib.js";
import * as col from "./collections.js";

test("Path helpers and Path_resolve_within containment (Option ABI)", () => {
  assert.equal(std.Path_join(["a", "b", "c.txt"]), "a/b/c.txt");
  assert.equal(std.Path_normalize("a//b/../c/./d"), "a/c/d");
  assert.equal(std.Path_ext("dir/file.tar.gz"), ".gz");
  assert.equal(std.Path_ext("dir/noext"), "");
  assert.equal(std.Path_basename("a/b/c.txt"), "c.txt");
  assert.equal(std.Path_dirname("a/b/c.txt"), "a/b");

  const ok = std.Path_resolve_within("/var/data", "sub/file.txt");
  assert.equal(ok.tag, 1);
  assert.equal(ok._0, "/var/data/sub/file.txt");

  assert.deepEqual(std.Path_resolve_within("/var/data", "../escape"), None);
  assert.deepEqual(std.Path_resolve_within("/var/data", "/abs/path"), None);
  assert.deepEqual(std.Path_resolve_within("/var/data", "bad\0name"), None);
  assert.deepEqual(std.Path_resolve_within("/var/\0data", "sub/file.txt"), None);
  assert.deepEqual(std.Path_resolve_within("/var/data", "sub\\evil.txt"), None);
  assert.deepEqual(std.Path_resolve_within("/var/data", "C:evil.txt"), None);
  assert.deepEqual(std.Path_resolve_within("/var/data", "c:/windows/win.ini"), None);
});

test("Url and Query parsing, formatting, and component encoding (Prelude ABI)", () => {
  const parsed = std.Url_parse("https://example.com:8443/p/q?a=1&b=two#frag");
  assert.equal(parsed.tag, 0);
  const u = parsed._0;
  assert.equal(u.protocol, "https:");
  assert.equal(u.host, "example.com:8443");
  assert.equal(u.hostname, "example.com");
  assert.equal(u.port, "8443");
  assert.equal(u.pathname, "/p/q");
  assert.equal(u.search, "?a=1&b=two");
  assert.equal(u.hash, "#frag");
  assert.equal(u.query.entries.get("a")[1], "1");
  assert.equal(u.query.entries.get("b")[1], "two");

  const formatted = std.Url_format(u);
  assert.equal(formatted, "https://example.com:8443/p/q?a=1&b=two#frag");

  const q = std.Query_parse("?a=hi&b=two");
  assert.equal(q.entries.get("a")[1], "hi");
  assert.equal(q.entries.get("b")[1], "two");
  assert.equal(std.Query_format(q), "a=hi&b=two");

  assert.equal(std.Url_encode_component("a b/c?d"), "a%20b%2Fc%3Fd");
  assert.deepEqual(std.Url_decode_component("a%20b%2Fc%3Fd"), { tag: 0, _0: "a b/c?d" });
  assert.equal(std.Url_decode_component("%ZZ").tag, 1);
});

test("Crypto: timing_safe_eq, random, hash, HMAC, AES-GCM (fails ABI), scrypt + pbkdf2 + DoS bounds", async () => {
  const enc = new TextEncoder();
  assert.equal(std.timing_safe_eq(enc.encode("secret"), enc.encode("secret")), true);
  assert.equal(std.timing_safe_eq(enc.encode("secret"), enc.encode("secreX")), false);
  assert.equal(std.timing_safe_eq(enc.encode("short"), enc.encode("longer")), false);
  assert.equal(std.timing_safe_eq(new Uint8Array(0), new Uint8Array(0)), true);
  assert.equal(std.timing_safe_eq(enc.encode("a"), new Uint8Array(0)), false);
  assert.equal(std.timing_safe_eq(new Uint8Array(0), enc.encode("a")), false);

  const rnd = std.Crypto_random_bytes(32);
  assert.equal(rnd.length, 32);
  assert.match(std.Crypto_uuid_v4(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);

  const digest = await std.Crypto_sha256(enc.encode("hello"));
  assert.equal(digest.length, 32);
  const digest512 = await std.Crypto_sha512(enc.encode("hello"));
  assert.equal(digest512.length, 64);

  const mac1 = await std.Crypto_hmac_sha256(enc.encode("key"), enc.encode("msg"));
  const mac2 = await std.Crypto_hmac_sha256(enc.encode("key"), enc.encode("msg"));
  const mac3 = await std.Crypto_hmac_sha256(enc.encode("key"), enc.encode("other"));
  assert.deepEqual(mac1, mac2);
  assert.notDeepEqual(mac1, mac3);

  const ct = await std.Crypto_aes_gcm_encrypt(rnd, enc.encode("top secret"), { tag: 1, _0: enc.encode("aad") });
  const dec = await std.Crypto_aes_gcm_decrypt(rnd, ct, { tag: 1, _0: enc.encode("aad") });
  assert.ok(dec instanceof Uint8Array);
  assert.equal(new TextDecoder().decode(dec), "top secret");

  const tampered = ct.slice();
  tampered[tampered.length - 1] ^= 1;
  await assert.rejects(
    () => std.Crypto_aes_gcm_decrypt(rnd, tampered, { tag: 1, _0: enc.encode("aad") }),
    (e) => e instanceof Fail && e.value?.tag === 0 && typeof e.value._0 === "string",
  );
  await assert.rejects(
    () => std.Crypto_aes_gcm_decrypt(rnd, new Uint8Array(10)),
    (e) => e instanceof Fail && e.value?.tag === 0,
  );
  await assert.rejects(
    () => std.Crypto_aes_gcm_encrypt(new Uint8Array(3), enc.encode("bad key")),
    (e) => e instanceof Fail && e.value?.tag === 0,
  );

  const scryptPhc = await std.Crypto_hash_password("hunter2");
  assert.ok(scryptPhc.startsWith("$scrypt$"));
  assert.equal(await std.Crypto_verify_password("hunter2", scryptPhc), true);
  assert.equal(await std.Crypto_verify_password("wrong", scryptPhc), false);

  const pbkdf2Default = await std.Crypto_hash_password("hunter2", { algo: "pbkdf2" });
  assert.ok(pbkdf2Default.startsWith("$pbkdf2-sha256$i=600000$"));
  assert.equal(await std.Crypto_verify_password("hunter2", pbkdf2Default), true);
  assert.equal(await std.Crypto_verify_password("wrong", pbkdf2Default), false);

  // Cost parameter bounds prevent DoS
  const okSalt = std.Bytes_to_base64(new Uint8Array(16)).replace(/=+$/, "");
  const okHash = std.Bytes_to_base64(new Uint8Array(32)).replace(/=+$/, "");
  const bigSalt = std.Bytes_to_base64(new Uint8Array(65)).replace(/=+$/, "");
  assert.equal(await std.Crypto_verify_password("x", `$scrypt$ln=19,r=8,p=1$${okSalt}$${okHash}`), false);
  assert.equal(await std.Crypto_verify_password("x", `$scrypt$ln=14,r=17,p=1$${okSalt}$${okHash}`), false);
  assert.equal(await std.Crypto_verify_password("x", `$scrypt$ln=14,r=8,p=9$${okSalt}$${okHash}`), false);
  assert.equal(await std.Crypto_verify_password("x", `$scrypt$ln=18,r=16,p=8$${okSalt}$${okHash}`), false);
  assert.equal(await std.Crypto_verify_password("x", `$scrypt$ln=14,r=8,p=1$${bigSalt}$${okHash}`), false);
  assert.equal(await std.Crypto_verify_password("x", `$pbkdf2-sha256$i=2000001$${okSalt}$${okHash}`), false);
  assert.equal(await std.Crypto_verify_password("x", `$pbkdf2-sha256$i=1000$${bigSalt}$${okHash}`), false);

  // Scrypt maxmem handles small N with higher p (where 128*r*(N+p+2) > 128*N*r*2)
  const smallNScrypt = await std.Crypto_hash_password("pw-small-n", { ln: 1, r: 8, p: 4 });
  assert.ok(smallNScrypt.startsWith("$scrypt$ln=1,r=8,p=4$"));
  assert.equal(await std.Crypto_verify_password("pw-small-n", smallNScrypt), true);
  assert.equal(await std.Crypto_verify_password("wrong", smallNScrypt), false);

  // Synchronous random_token & pure-JS sha256_hex on createCryptoService()
  const svc = std.createCryptoService();
  const tok1 = svc.random_token(32);
  const tok2 = svc.random_token(32);
  assert.match(tok1, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(tok1, tok2);
  assert.throws(() => svc.random_token(0), (e) => e instanceof Trap && e.code === "panic");
  assert.throws(() => svc.random_token(-5), (e) => e instanceof Trap && e.code === "panic");

  for (const input of ["", "abc", "hello", "a".repeat(55), "a".repeat(56), "a".repeat(63), "a".repeat(64), "a".repeat(65), "x".repeat(200), "한국어 🚀 café"]) {
    const expected = createHash("sha256").update(input, "utf8").digest("hex");
    assert.equal(svc.sha256_hex(input), expected, `sha256_hex mismatch for length ${input.length}`);
  }

  // Cloudflare Workers default PBKDF2 cap (100,000 iterations when !hasNodeRuntime() + WebSocketPair)
  const procDesc = Object.getOwnPropertyDescriptor(globalThis, "process");
  const wsPairDesc = Object.getOwnPropertyDescriptor(globalThis, "WebSocketPair");
  try {
    Object.defineProperty(globalThis, "process", { value: undefined, configurable: true, writable: true });
    Object.defineProperty(globalThis, "WebSocketPair", { value: function MockPair() {}, configurable: true, writable: true });
    const cfHash = await std.Crypto_hash_password("cf-pw");
    assert.ok(cfHash.startsWith("$pbkdf2-sha256$i=100000$"), `expected 100k PBKDF2 cap on CF Workers, got: ${cfHash}`);
    assert.equal(await std.Crypto_verify_password("cf-pw", cfHash), true);
  } finally {
    if (procDesc) Object.defineProperty(globalThis, "process", procDesc);
    if (wsPairDesc) Object.defineProperty(globalThis, "WebSocketPair", wsPairDesc);
    else delete globalThis.WebSocketPair;
  }
});

test("DateTime and Regex helpers", () => {
  const dt0 = std.DateTime_from_unix_ms(0n);
  assert.equal(std.DateTime_to_iso(dt0), "1970-01-01T00:00:00.000Z");

  const parsed = std.DateTime_parse_iso("2025-03-15T12:30:00.000Z");
  assert.equal(parsed.tag, 0);
  assert.equal(std.DateTime_to_iso(parsed._0), "2025-03-15T12:30:00.000Z");
  assert.equal(std.DateTime_parse_iso("not-a-date").tag, 1);

  const httpDate = std.DateTime_to_http(parsed._0);
  assert.equal(httpDate, "Sat, 15 Mar 2025 12:30:00 GMT");
  assert.equal(std.DateTime_parse_http(httpDate).tag, 0);

  const tz = std.DateTime_format_tz(parsed._0, "UTC", { tag: 1, _0: "en-US" });
  assert.equal(typeof tz, "string");
  assert.ok(tz.includes("2025"));
  assert.throws(
    () => std.DateTime_format_tz(parsed._0, "Invalid/Timezone"),
    (e) => e instanceof Trap && e.code === "datetime",
  );

  const reRes = std.Regex_compile("(\\d+)-([a-z]+)", "g");
  assert.equal(reRes.tag, 0);
  const re = reRes._0;
  assert.equal(std.Regex_is_match(re, "id=42-abc"), true);
  const found = std.Regex_find(re, "id=42-abc");
  assert.equal(found.tag, 1);
  assert.equal(found._0.text, "42-abc");
  const all = std.Regex_find_all(re, "1-a 2-b");
  assert.equal(all.length, 2);
  const caps = std.Regex_captures(re, "42-abc");
  assert.equal(caps.tag, 1);
  assert.deepEqual(caps._0[1], { tag: 1, _0: "42" });
  assert.equal(std.Regex_replace(re, "1-a 2-b", "$2:$1"), "a:1 b:2");
  assert.equal(std.Regex_compile("[unclosed", "").tag, 1);
  // Zero-width match guard
  const zw = std.Regex_compile("a*", "g")._0;
  assert.ok(std.Regex_find_all(zw, "bb").length <= 3);
});

test("Task combinators, Bytes/Base64/Hex, str, f64, Option, Result, List", async () => {
  const ctx = { k: 10 };
  const [a, b] = await std.Task_all_2(ctx, async (c) => c.k + 1, async (c) => c.k + 2);
  assert.deepEqual([a, b], [11, 12]);
  const mapped = await std.Task_map(ctx, [1, 2, 3], async (c, x) => x * c.k);
  assert.deepEqual(mapped, [10, 20, 30]);
  await assert.rejects(
    () => std.Task_all(ctx, [async () => 1, async () => { throw new Fail("err"); }]),
    (e) => e instanceof Fail && e.value === "err",
  );

  const bytes = std.Bytes_from_list([72, 105, 33]);
  assert.deepEqual(std.Bytes_slice(bytes, 0, 2), new Uint8Array([72, 105]));
  assert.deepEqual(std.Bytes_concat([bytes, new Uint8Array([63])]), new Uint8Array([72, 105, 33, 63]));
  const b64 = std.Bytes_to_base64(bytes);
  assert.deepEqual(std.Bytes_from_base64(b64), { tag: 0, _0: bytes });
  const b64u = std.Bytes_to_base64url(new Uint8Array([251, 255, 254]));
  assert.ok(!b64u.includes("+") && !b64u.includes("/") && !b64u.includes("="));
  assert.deepEqual(std.Bytes_from_base64url(b64u), { tag: 0, _0: new Uint8Array([251, 255, 254]) });
  assert.equal(std.Bytes_to_hex(new Uint8Array([0, 15, 255])), "000fff");
  assert.deepEqual(std.Bytes_from_hex("000fff"), { tag: 0, _0: new Uint8Array([0, 15, 255]) });

  assert.equal(std.str_is_empty(""), true);
  assert.deepEqual(std.str_split_once("a=b=c", "="), { tag: 1, _0: ["a", "b=c"] });
  assert.deepEqual(std.str_parse_u32("42"), { tag: 1, _0: 42 });
  assert.deepEqual(std.str_parse_u32("-1"), { tag: 0 });
  assert.deepEqual(std.str_parse_i64("-9223372036854775808"), { tag: 1, _0: -9223372036854775808n });
  assert.deepEqual(std.str_parse_u64("18446744073709551615"), { tag: 1, _0: 18446744073709551615n });

  assert.equal(std.f64_pow(2, 10), 1024);
  assert.equal(std.f64_round(2.5), 3);
  assert.equal(std.f64_round(-2.5), -2);
  assert.equal(std.f64_trunc(-2.9), -2);
  assert.equal(std.f64_is_finite(1.5), true);
  assert.equal(std.f64_is_finite(Infinity), false);

  const eqNum = { eq: (x, y) => x === y };
  assert.equal(std.List_contains(eqNum, [1, 2, 3], 2), true);
  assert.deepEqual(std.List_index_of(eqNum, [1, 2, 3], 3), { tag: 1, _0: 2 });
  assert.deepEqual(std.List_flat_map({}, [1, 2], (_, x) => [x, x * 10]), [1, 10, 2, 20]);
  assert.deepEqual(std.Option_ok_or({ tag: 1, _0: 5 }, "e"), { tag: 0, _0: 5 });
  assert.deepEqual(std.Result_ok({ tag: 0, _0: 7 }), { tag: 1, _0: 7 });
  assert.deepEqual(std.Result_err({ tag: 1, _0: "x" }), { tag: 1, _0: "x" });

  // RFC 4648 §3.5: reject non-zero trailing padding bits in both collections.js and stdlib.js
  assert.equal(col.Bytes_from_base64("AB==").tag, 1);
  assert.equal(col.Bytes_from_base64("AAB=").tag, 1);
  assert.equal(col.Bytes_from_base64url("AB").tag, 1);
  assert.equal(col.Bytes_from_base64url("AAB").tag, 1);
  assert.deepEqual(col.Bytes_from_base64("AA=="), { tag: 0, _0: new Uint8Array([0]) });
  assert.deepEqual(col.Bytes_from_base64("AAA="), { tag: 0, _0: new Uint8Array([0, 0]) });
  assert.equal(std.Bytes_from_base64("AB==").tag, 1);
  assert.equal(std.Bytes_from_base64("AAB=").tag, 1);
  assert.equal(std.Bytes_from_base64url("AB").tag, 1);
  assert.equal(std.Bytes_from_base64url("AAB").tag, 1);
});

test("createLogService escapes CR/LF in text logs and resists __proto__ pollution", () => {
  const textLines = [];
  const textLog = std.createLogService({ json: false, sink: (l) => textLines.push(l) });
  textLog.info("hello\nFAKE [ERROR] injected\r", [["k\n1", "v\r\n2"]]);
  assert.equal(textLines.length, 1);
  assert.ok(!textLines[0].includes("\n") && !textLines[0].includes("\r"));
  assert.ok(textLines[0].includes("\\n") && textLines[0].includes("\\r"));

  const jsonLines = [];
  const jsonLog = std.createLogService({ json: true, sink: (l) => jsonLines.push(l) });
  jsonLog.info("ok", [["__proto__", "polluted"]]);
  assert.equal(({}).polluted, undefined);
  assert.ok(jsonLines[0].includes('"__proto__":"polluted"'));
});
