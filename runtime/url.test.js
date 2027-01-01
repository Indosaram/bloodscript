import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { BsMap } from "./collections.js";
import { None } from "./core.js";
import { Url_parse, Url_segments, Url_param, Url_params, Url_build, str_decode_url } from "./url.js";

const some = (x) => ({ tag: 1, _0: x });

test("Url_parse returns Result<Url, str> with unified fields, BsMap query, segments, param, and params", () => {
  const res = Url_parse("/tasks/5?tab=a%20b&x=1&x=2#h");
  assert.equal(res.tag, 0);
  const u = res._0;
  assert.equal(u.protocol, "");
  assert.equal(u.host, "");
  assert.equal(u.hostname, "");
  assert.equal(u.port, "");
  assert.equal(u.pathname, "/tasks/5");
  assert.equal(u.search, "?tab=a%20b&x=1&x=2");
  assert.equal(u.hash, "#h");
  assert.ok(u.query instanceof BsMap);
  assert.deepEqual(Url_segments(u), ["tasks", "5"]);
  assert.deepEqual(Url_param(u, "tab"), some("a b"));
  assert.deepEqual(Url_param(u, "x"), some("1"));
  assert.deepEqual(Url_param(u, "missing"), None);
  assert.deepEqual(Url_params(u, "x"), ["1", "2"]);
  assert.deepEqual(Url_params(u, "tab"), ["a b"]);
  assert.deepEqual(Url_params(u, "missing"), []);
});

test("Url_parse handles full URLs, treats + as space in query only, and decodes segments separately", () => {
  const res = Url_parse("/a+b/c%20d/e%2Ff?k+1=v+1&k%202=v%2B2&empty=&bare#frag");
  assert.equal(res.tag, 0);
  const u = res._0;
  assert.equal(u.pathname, "/a+b/c%20d/e%2Ff");
  assert.deepEqual(Url_segments(u), ["a+b", "c d", "e/f"]);
  assert.deepEqual(Url_param(u, "k 1"), some("v 1"));
  assert.deepEqual(Url_param(u, "k 2"), some("v+2"));
  assert.deepEqual(Url_param(u, "empty"), some(""));
  assert.deepEqual(Url_param(u, "bare"), some(""));
  assert.equal(u.hash, "#frag");

  const fullRes = Url_parse("https://example.com:8443/p/q?a=1&b=two#frag");
  assert.equal(fullRes.tag, 0);
  const full = fullRes._0;
  assert.equal(full.protocol, "https:");
  assert.equal(full.host, "example.com:8443");
  assert.equal(full.hostname, "example.com");
  assert.equal(full.port, "8443");
  assert.equal(full.pathname, "/p/q");
  assert.equal(full.search, "?a=1&b=two");
  assert.equal(full.hash, "#frag");
  assert.equal(full.query.entries.get("a")[1], "1");
  assert.equal(full.query.entries.get("b")[1], "two");
  assert.deepEqual(Url_segments(full), ["p", "q"]);

  const rootRes = Url_parse("/");
  assert.equal(rootRes.tag, 0);
  const root = rootRes._0;
  assert.equal(root.pathname, "/");
  assert.deepEqual(Url_segments(root), []);
  assert.equal(root.query.entries.size, 0);
  assert.equal(root.hash, "");

  // Preserves UTF-8 BOM in percent-encoded path segments.
  assert.deepEqual(Url_segments(Url_parse("/%EF%BB%BFa")._0), ["\uFEFFa"]);
  // Preserves double-question-mark query names just like URLSearchParams.
  assert.deepEqual(Url_param(Url_parse("/tasks/5??a=1")._0, "?a"), some("1"));
});

test("Url_parse returns Err on empty or unparseable URLs and handles malformed percent codes in valid paths", () => {
  for (const invalid of [
    "",
    "not a url",
    "http://bad host/a%ZZ/b?x=1&y=%GG#h",
    "http://[::1/bad?a=1",
    "://missing",
  ]) {
    const r = Url_parse(invalid);
    assert.equal(r.tag, 1, `expected Err for ${JSON.stringify(invalid)}`);
    assert.equal(r._0, "invalid url");
  }

  for (const validRel of [
    "/%",
    "/%2",
    "/%ZZ/%GG",
    "/%80/%C0%AF/%E0%A4%A/%ED%A0%80/%FF",
    "/a%ZZb?k=%ZZ&m=%E0%A4%A&n=%&o=%2",
    "?",
    "#",
    "?#",
  ]) {
    const r = Url_parse(validRel);
    assert.equal(r.tag, 0, `expected Ok for ${JSON.stringify(validRel)}`);
    const u = r._0;
    assert.equal(typeof u.pathname, "string");
    assert.ok(u.query instanceof BsMap);
    assert.equal(typeof u.hash, "string");
    assert.ok(Array.isArray(Url_segments(u)));
  }

  const bad = Url_parse("/a%ZZb/%E0%A4%A?k=%ZZ&m=%E0%A4%A")._0;
  assert.deepEqual(Url_segments(bad), ["a%ZZb", "\uFFFD%A"]);
  assert.deepEqual(Url_param(bad, "k"), some("%ZZ"));
  assert.deepEqual(Url_param(bad, "m"), some("\uFFFD%A"));
});

test("str_decode_url strictly percent-decodes UTF-8 and preserves +", () => {
  assert.deepEqual(str_decode_url("a+b%20c%2Bd"), some("a+b c+d"));
  assert.deepEqual(str_decode_url("%C3%A9%F0%9F%99%82"), some("é🙂"));
  assert.deepEqual(str_decode_url("%EF%BB%BF"), some("\uFEFF"));
  assert.equal(str_decode_url("%"), None);
  assert.equal(str_decode_url("%2"), None);
  assert.equal(str_decode_url("%GG"), None);
  assert.equal(str_decode_url("%80"), None);
  assert.equal(str_decode_url("%C0%AF"), None);
  assert.equal(str_decode_url("%ED%A0%80"), None);
});

test("Url_build encodes query values and round-trips with Url_parse and URLSearchParams", () => {
  assert.equal(Url_build("/", []), "/");
  assert.equal(Url_build("/tasks/5"), "/tasks/5");
  assert.equal(
    Url_build("/tasks/5", [["tab", "a b"], ["x", "1"], ["x", "2"]], "h"),
    "/tasks/5?tab=a%20b&x=1&x=2#h"
  );
  assert.equal(
    Url_build("/api/tasks", [["q", "a&b=c+d/é🙂#?%"]]),
    "/api/tasks?q=a%26b%3Dc%2Bd%2F%C3%A9%F0%9F%99%82%23%3F%25"
  );
  assert.equal(
    Url_build("/search?type=all", [["q", "a b"]]),
    "/search?type=all&q=a%20b"
  );
  assert.equal(Url_build("/docs", [], "intro"), "/docs#intro");
  assert.equal(Url_build("/docs#intro", [["q", "a b"]]), "/docs?q=a%20b#intro");
});

test("random URLs match Node URL and URLSearchParams and Url_build round-trips", () => {
  // Deterministic PRNG (mulberry32) so failures are reproducible.
  let seed = 0x517cc1b7;
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = (arr) => arr[Math.floor(next() * arr.length)];
  const randInt = (n) => Math.floor(next() * n);

  const pathTokens = [
    "a", "tasks", "5", "a+b", "a%20b", "a%2Bb", "%C3%A9", "%F0%9F%99%82",
    "%2F", "%ZZ", "%2", "%", "%E0%A4%A", "%80", "hello-world_1.2", "~test",
  ];
  const queryTokens = [
    "a", "b", "x", "tab", "", "a+b", "a%20b", "a%2Bb", "1&2", "k=v",
    "%C3%A9", "%F0%9F%99%82", "%ZZ", "%2", "%", "%E0%A4%A", "%80", "é", "🙂",
  ];
  const rawValues = [
    "", "hello", "a b", "a+b", "a&b=c", "a/b?c#d%e", "é🙂", "100% ok", "  spaced  ",
  ];

  // 1. Random parse comparisons against Node's URL and URLSearchParams.
  for (let i = 0; i < 400; i++) {
    const segCount = randInt(5);
    const segs = [];
    for (let s = 0; s < segCount; s++) segs.push(pick(pathTokens));
    const prefix = next() < 0.2 ? "https://example.com:8080" : "";
    const trailingSlash = segCount > 0 && next() < 0.25 ? "/" : "";
    const rawPath = "/" + segs.join("/") + trailingSlash;

    const qCount = randInt(6);
    const qParts = [];
    for (let q = 0; q < qCount; q++) {
      const k = pick(queryTokens);
      if (next() < 0.15) qParts.push(k);
      else qParts.push(k + "=" + pick(queryTokens));
    }
    const rawQuery = qCount > 0 ? "?" + qParts.join("&") : (next() < 0.1 ? "?" : "");
    const rawHash = next() < 0.35 ? "#" + pick(["h", "top", "a%20b", ""]) : "";
    const raw = prefix + rawPath + rawQuery + rawHash;

    const nodeUrl = new URL(raw, "http://example.invalid");
    const parsedRes = Url_parse(raw);
    assert.equal(parsedRes.tag, 0, `expected Ok for ${raw}`);
    const parsed = parsedRes._0;

    // param() and params() must match URLSearchParams.get() and getAll() for every key + a missing key.
    const nodeEntries = [...nodeUrl.searchParams.entries()];
    const keys = new Set(nodeEntries.map(([k]) => k));
    keys.add("__absent__");
    for (const k of keys) {
      const expectedOne = nodeUrl.searchParams.get(k);
      assert.deepEqual(
        Url_param(parsed, k),
        expectedOne === null ? None : some(expectedOne),
        `param(${k}) mismatch for ${raw}`
      );
      assert.deepEqual(
        Url_params(parsed, k),
        nodeUrl.searchParams.getAll(k),
        `params(${k}) mismatch for ${raw}`
      );
    }

    // Hash matches Node's URL.hash.
    assert.equal(parsed.hash, nodeUrl.hash, `hash mismatch for ${raw}`);

    // Path never turns '+' into space.
    if (!nodeUrl.pathname.includes("%20") && nodeUrl.pathname.includes("+")) {
      assert.ok(parsed.pathname.includes("+"), `+ was turned into space in pathname for ${raw}`);
    }
  }

  // 2. Random Url_build round-trip comparisons against Node's URLSearchParams and Url_parse.
  for (let i = 0; i < 200; i++) {
    const segCount = 1 + randInt(3);
    const segs = [];
    for (let s = 0; s < segCount; s++) segs.push(pick(["tasks", "users", "items", "42", "a+b"]));
    const path = "/" + segs.join("/");
    const pairs = [];
    const n = randInt(6);
    for (let j = 0; j < n; j++) {
      pairs.push([pick(["a", "x", "q", "k+1", "k&=", "é"]), pick(rawValues)]);
    }
    const hash = next() < 0.3 ? pick(["h", "section-1"]) : "";
    const built = Url_build(path, pairs, hash);

    const nodeUrl = new URL(built, "http://example.invalid");
    assert.equal(nodeUrl.pathname, path);
    assert.deepEqual([...nodeUrl.searchParams.entries()], pairs, `URLSearchParams mismatch for ${built}`);
    assert.equal(nodeUrl.hash, hash ? "#" + hash : "");

    const reparsed = Url_parse(built)._0;
    assert.equal(reparsed.pathname, path);
    assert.deepEqual(Url_segments(reparsed), segs);
    assert.equal(reparsed.hash, hash ? "#" + hash : "");
    for (const [k] of pairs) {
      assert.deepEqual(Url_params(reparsed, k), nodeUrl.searchParams.getAll(k));
    }
  }
});

test("Url runtime code is tree-shaken out of browser bundles when unused", () => {
  const dir = mkdtempSync(join(tmpdir(), "bls-url-shake-"));
  const indexPath = fileURLToPath(new URL("./index.js", import.meta.url));
  try {
    const unusedEntry = join(dir, "unused.js");
    const usedEntry = join(dir, "used.js");
    const unusedOut = join(dir, "unused.bundle.js");
    const usedOut = join(dir, "used.bundle.js");
    writeFileSync(unusedEntry, `import * as $ from ${JSON.stringify(indexPath)};\nconsole.log($.str_len("hi"));\n`);
    writeFileSync(usedEntry, `import * as $ from ${JSON.stringify(indexPath)};\nconsole.log($.Url_parse("/tasks/5?a=1"));\n`);

    execFileSync("bun", ["build", unusedEntry, "--minify", "--target=browser", `--outfile=${unusedOut}`]);
    execFileSync("bun", ["build", usedEntry, "--minify", "--target=browser", `--outfile=${usedOut}`]);

    const unusedBundle = readFileSync(unusedOut, "utf8");
    const usedBundle = readFileSync(usedOut, "utf8");
    assert.ok(!unusedBundle.includes("example.invalid"), "unused bundle should not contain Url_parse");
    assert.ok(!unusedBundle.includes("URLSearchParams"), "unused bundle should not contain URLSearchParams");
    assert.ok(usedBundle.includes("example.invalid"), "used bundle should contain Url_parse");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Url_parse rejects relative URLs with control characters, leading /\\, or changed origin", () => {
  for (const bypass of [
    "/\\example.com/foo",
    "/\t/example.com/foo",
    "/\n/example.com/foo",
    "/\r/example.com/foo",
    "/path\x00evil",
    "/path\x1fevil",
    "/path\x7fevil",
    "?a=\t1",
    "#sec\ntion",
  ]) {
    const res = Url_parse(bypass);
    assert.equal(res.tag, 1, `expected Err for ${JSON.stringify(bypass)}`);
    assert.equal(res._0, "invalid url");
  }
});
