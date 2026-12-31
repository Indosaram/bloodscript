import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { None } from "./core.js";
import { Url_parse, Url_param, Url_params, Url_build } from "./url.js";

const some = (x) => ({ tag: 1, _0: x });

test("Url_parse reads decoded path, segments, query values, repeated names, and hash", () => {
  const u = Url_parse("/tasks/5?tab=a%20b&x=1&x=2#h");
  assert.equal(u.path, "/tasks/5");
  assert.deepEqual(u.segments, ["tasks", "5"]);
  assert.deepEqual(u.query, [["tab", "a b"], ["x", "1"], ["x", "2"]]);
  assert.equal(u.hash, "h");
  assert.deepEqual(Url_param(u, "tab"), some("a b"));
  assert.deepEqual(Url_param(u, "x"), some("1"));
  assert.deepEqual(Url_param(u, "missing"), None);
  assert.deepEqual(Url_params(u, "x"), ["1", "2"]);
  assert.deepEqual(Url_params(u, "tab"), ["a b"]);
  assert.deepEqual(Url_params(u, "missing"), []);
});

test("Url_parse treats + as space in query only, decodes segments separately, and handles full URLs", () => {
  const u = Url_parse("/a+b/c%20d/e%2Ff?k+1=v+1&k%202=v%2B2&empty=&bare#frag");
  assert.equal(u.path, "/a+b/c d/e/f");
  assert.deepEqual(u.segments, ["a+b", "c d", "e/f"]);
  assert.deepEqual(Url_param(u, "k 1"), some("v 1"));
  assert.deepEqual(Url_param(u, "k 2"), some("v+2"));
  assert.deepEqual(Url_param(u, "empty"), some(""));
  assert.deepEqual(Url_param(u, "bare"), some(""));
  assert.equal(u.hash, "frag");

  const full = Url_parse("http://127.0.0.1:3000/login?next=%2Ftasks%2F5#top");
  assert.equal(full.path, "/login");
  assert.deepEqual(full.segments, ["login"]);
  assert.deepEqual(Url_param(full, "next"), some("/tasks/5"));
  assert.equal(full.hash, "top");

  const root = Url_parse("/");
  assert.equal(root.path, "/");
  assert.deepEqual(root.segments, []);
  assert.deepEqual(root.query, []);
  assert.equal(root.hash, "");

  // Preserves UTF-8 BOM in percent-encoded path segments.
  assert.equal(Url_parse("/%EF%BB%BFa").path, "/\uFEFFa");
  // Preserves double-question-mark query names just like URLSearchParams.
  assert.deepEqual(Url_parse("/tasks/5??a=1").query, [["?a", "1"]]);
});

test("Url_parse never crashes on malformed percent codes, invalid UTF-8, or broken URLs", () => {
  for (const raw of [
    "/%",
    "/%2",
    "/%ZZ/%GG",
    "/%80/%C0%AF/%E0%A4%A/%ED%A0%80/%FF",
    "/a%ZZb?k=%ZZ&m=%E0%A4%A&n=%&o=%2",
    "http://bad host/a%ZZ/b?x=1&y=%GG#h",
    "http://[::1/bad?a=1",
    "",
    "?",
    "#",
    "?#",
  ]) {
    const u = Url_parse(raw);
    assert.equal(typeof u.path, "string");
    assert.ok(Array.isArray(u.segments));
    assert.ok(Array.isArray(u.query));
    assert.equal(typeof u.hash, "string");
    assert.equal(u.path, u.path.toWellFormed());
  }
  const bad = Url_parse("/a%ZZb/%E0%A4%A?k=%ZZ&m=%E0%A4%A");
  assert.equal(bad.path, "/a%ZZb/\uFFFD%A");
  assert.deepEqual(bad.segments, ["a%ZZb", "\uFFFD%A"]);
  assert.deepEqual(Url_param(bad, "k"), some("%ZZ"));
  assert.deepEqual(Url_param(bad, "m"), some("\uFFFD%A"));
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
    const parsed = Url_parse(raw);

    // Query entries must match Node's URLSearchParams exactly.
    const nodeEntries = [...nodeUrl.searchParams.entries()];
    assert.deepEqual(parsed.query, nodeEntries, `query mismatch for ${raw}`);

    // param() and params() must match URLSearchParams.get() and getAll() for every key + a missing key.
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

    // Hash matches Node's URL.hash without leading '#'.
    assert.equal(parsed.hash, nodeUrl.hash.length > 0 ? nodeUrl.hash.slice(1) : "", `hash mismatch for ${raw}`);

    // Path never turns '+' into space.
    if (!nodeUrl.pathname.includes("%20") && nodeUrl.pathname.includes("+")) {
      assert.ok(parsed.path.includes("+"), `+ was turned into space in path for ${raw}`);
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

    const reparsed = Url_parse(built);
    assert.equal(reparsed.path, path);
    assert.deepEqual(reparsed.segments, segs);
    assert.deepEqual(reparsed.query, pairs);
    assert.equal(reparsed.hash, hash);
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
