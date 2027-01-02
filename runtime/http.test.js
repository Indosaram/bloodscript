import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Fail, None, Trap } from "./core.js";
import {
  BsHeaders,
  Headers_new,
  Headers_from_native,
  Headers_from_list,
  Headers_get,
  Headers_get_all,
  Headers_get_set_cookie,
  Headers_set,
  Headers_append,
  Headers_delete,
  Headers_has,
  Headers_entries,
  Headers_accepts,
  headersToWeb,
  headersToNode,
  Method_to_str,
  Method_from_str,
  Request_bytes,
  Request_text,
  Request_json,
  Request_form,
  Request_multipart,
  Request_with_body,
  Request_is_secure,
  Request_origin,
  Response_text,
  Response_html,
  Response_json,
  Response_bytes,
  Response_stream,
  Response_redirect,
  Response_empty,
  Response_with_header,
  Response_append_header,
  Response_with_cookie,
  Cookie_parse_header,
  SetCookie_for_request,
  SetCookie_format,
  Csrf_check,
  Csrf_check_same_origin,
  Cors_headers,
  Csp_build,
  createHttpClient,
} from "./http.js";

const enc = new TextEncoder();

function streamFromChunks(chunks) {
  let i = 0;
  return new ReadableStream({
    pull(controller) {
      if (i < chunks.length) {
        controller.enqueue(chunks[i++]);
      } else {
        controller.close();
      }
    },
  });
}

// Permissive JSON typeclass dictionary for testing Request_json / Response_json
const dJsonAny = {
  write: (v, buf) => { buf.s += JSON.stringify(v); },
  read: (raw) => raw,
  to_json: (v) => v,
  from_json: (v) => ({ tag: 0, _0: v }),
  encode: (v) => v,
  decode: (v) => ({ tag: 0, _0: v }),
};

describe("BsHeaders (lazy native-backed & RFC 6265 Set-Cookie)", () => {
  it("stays lazy on reads for Web Headers and materializes only on write", () => {
    const raw = new Headers({
      "Content-Type": "application/json",
      "X-Request-Id": "req-123",
    });
    const h = Headers_from_native(raw);

    assert.equal(h instanceof BsHeaders, true);
    assert.equal(h.isMaterialized, false);

    assert.deepEqual(Headers_get(h, "content-type"), { tag: 1, _0: "application/json" });
    assert.deepEqual(Headers_get(h, "X-REQUEST-ID"), { tag: 1, _0: "req-123" });
    assert.equal(Headers_has(h, "content-type"), true);
    assert.equal(Headers_has(h, "x-missing"), false);
    assert.deepEqual(Headers_get(h, "x-missing"), None);
    assert.equal(Headers_entries(h).length, 2);

    // Still not materialized after all read operations
    assert.equal(h.isMaterialized, false);

    // Materializes on first write
    Headers_set(h, "X-Added", "yes");
    assert.equal(h.isMaterialized, true);
    assert.deepEqual(Headers_get(h, "x-added"), { tag: 1, _0: "yes" });
    // Original native Headers untouched
    assert.equal(raw.has("x-added"), false);
  });

  it("stays lazy on reads for Node req.headers plain objects", () => {
    const nodeRaw = {
      host: "api.example.com",
      "x-forwarded-for": "10.0.0.1",
      "set-cookie": ["a=1; Path=/", "b=2; HttpOnly"],
    };
    const h = Headers_from_native(nodeRaw);
    assert.equal(h.isMaterialized, false);

    assert.deepEqual(Headers_get(h, "Host"), { tag: 1, _0: "api.example.com" });
    assert.deepEqual(Headers_get_set_cookie(h), ["a=1; Path=/", "b=2; HttpOnly"]);
    assert.equal(h.isMaterialized, false);

    Headers_delete(h, "x-forwarded-for");
    assert.equal(h.isMaterialized, true);
    assert.equal(Headers_has(h, "x-forwarded-for"), false);
    assert.equal(nodeRaw["x-forwarded-for"], "10.0.0.1");
  });

  it("preserves multiple Set-Cookie headers across append, web, and node conversions", () => {
    const h = Headers_from_list([
      ["Content-Type", "text/html"],
      ["Set-Cookie", "sid=abc; HttpOnly; Path=/"],
    ]);
    Headers_append(h, "set-cookie", "theme=dark; SameSite=Lax");
    Headers_append(h, "Set-Cookie", "prefs=1; Secure");

    const cookies = Headers_get_set_cookie(h);
    assert.deepEqual(cookies, [
      "sid=abc; HttpOnly; Path=/",
      "theme=dark; SameSite=Lax",
      "prefs=1; Secure",
    ]);
    assert.deepEqual(Headers_get_all(h, "set-cookie"), cookies);

    // Web Headers conversion preserves every Set-Cookie
    const webH = headersToWeb(h);
    assert.deepEqual(webH.getSetCookie(), cookies);

    // Wrapping Web Headers back preserves every Set-Cookie lazily
    const rewrapped = Headers_from_native(webH);
    assert.equal(rewrapped.isMaterialized, false);
    assert.deepEqual(Headers_get_set_cookie(rewrapped), cookies);

    // Node headers conversion keeps set-cookie as array
    const nodeH = headersToNode(h);
    assert.deepEqual(nodeH["set-cookie"], cookies);
    assert.equal(nodeH["content-type"], "text/html");
  });
});

describe("Headers_accepts", () => {
  it("negotiates by quality factor and specificity", () => {
    const h = Headers_from_native({
      accept: "text/html;q=0.8, application/json;q=0.95, */*;q=0.1",
    });
    assert.deepEqual(Headers_accepts(h, ["text/html", "application/json"]), {
      tag: 1,
      _0: "application/json",
    });

    const hReject = Headers_from_native({
      accept: "application/json;q=0, text/plain;q=1",
    });
    assert.deepEqual(Headers_accepts(hReject, ["application/json"]), None);
    assert.deepEqual(Headers_accepts(hReject, ["application/json", "text/plain"]), {
      tag: 1,
      _0: "text/plain",
    });

    // Missing Accept header defaults to first candidate
    assert.deepEqual(Headers_accepts(Headers_new(), ["application/json", "text/html"]), {
      tag: 1,
      _0: "application/json",
    });
  });
});

describe("Method_to_str & Method_from_str", () => {
  it("round-trips standard and custom HTTP methods", () => {
    for (const [str, tag] of [
      ["GET", 0],
      ["POST", 1],
      ["PUT", 2],
      ["PATCH", 3],
      ["DELETE", 4],
      ["HEAD", 5],
      ["OPTIONS", 6],
    ]) {
      const m = Method_from_str(str.toLowerCase());
      assert.equal(m.tag, tag);
      assert.equal(Method_to_str(m), str);
    }
    const custom = Method_from_str("purge");
    assert.deepEqual(custom, { tag: 7, _0: "PURGE" });
    assert.equal(Method_to_str(custom), "PURGE");
  });
});

describe("Request body readers, webhook pattern & BodyError", () => {
  it("supports Request_bytes + Request_with_body HMAC webhook pattern", async () => {
    const payload = JSON.stringify({ event: "invoice.paid", amount: 4200 });
    const stream = streamFromChunks([
      enc.encode(payload.slice(0, 12)),
      enc.encode(payload.slice(12)),
    ]);
    const req = {
      method: Method_from_str("POST"),
      url: "https://example.com/webhooks/stripe",
      headers: Headers_from_native({ "content-type": "application/json" }),
      body: { tag: 3, _0: stream },
    };

    // 1. Middleware reads raw bytes for HMAC verification
    const raw = await Request_bytes(req, 1024);
    assert.equal(new TextDecoder().decode(raw), payload);

    // 2. Original request is now consumed -> AlreadyConsumed
    await assert.rejects(
      () => Request_bytes(req, 1024),
      (e) => e?.value?.tag === 4,
    );

    // 3. Middleware attaches Body.Bytes(raw) via Request_with_body for downstream
    const req2 = Request_with_body(req, { tag: 2, _0: raw });
    const jsonVal = await Request_json(dJsonAny, req2, 1024);
    assert.deepEqual(jsonVal, { event: "invoice.paid", amount: 4200 });
  });

  it("enforces maxBytes strictly and returns BodyError.TooLarge", async () => {
    const stream = streamFromChunks([new Uint8Array(6), new Uint8Array(6)]);
    const req = {
      method: Method_from_str("POST"),
      url: "https://example.com/upload",
      headers: Headers_new(),
      body: { tag: 3, _0: stream },
    };
    await assert.rejects(
      () => Request_bytes(req, 10),
      (e) => e?.value?.tag === 0 && e?.value?._0 === 10n,
    );
  });

  it("returns BodyError.InvalidUtf8 on invalid UTF-8 byte sequences", async () => {
    const req = {
      method: Method_from_str("POST"),
      url: "https://example.com/text",
      headers: Headers_new(),
      body: { tag: 2, _0: new Uint8Array([0xff, 0xfe, 0xfd]) },
    };
    await assert.rejects(
      () => Request_text(req, 1024),
      (e) => e?.value?.tag === 1,
    );
  });

  it("parses application/x-www-form-urlencoded via Request_form", async () => {
    const req = {
      method: Method_from_str("POST"),
      url: "https://example.com/login",
      headers: Headers_from_native({ "content-type": "application/x-www-form-urlencoded" }),
      body: { tag: 1, _0: "user=alice&role=admin+user" },
    };
    const form = await Request_form(req);
    assert.equal(form.entries.get("user")?.[1], "alice");
    assert.equal(form.entries.get("role")?.[1], "admin user");
  });
});

describe("Request_multipart (Prelude List<MultipartPart> & linear KMP scanner)", () => {
  it("parses text fields and binary file uploads without UTF-8 corruption", async () => {
    const boundary = "----BsBoundary7MA4YWxkTrZu0gW";
    // Non-UTF-8 PNG magic bytes
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00]);

    const part1 = enc.encode(
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="title"\r\n\r\n` +
      `Avatar Upload\r\n` +
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="avatar"; filename="pic.png"\r\n` +
      `Content-Type: image/png\r\n\r\n`,
    );
    const tail = enc.encode(`\r\n--${boundary}--\r\n`);

    const full = new Uint8Array(part1.byteLength + pngBytes.byteLength + tail.byteLength);
    full.set(part1, 0);
    full.set(pngBytes, part1.byteLength);
    full.set(tail, part1.byteLength + pngBytes.byteLength);

    const req = {
      method: Method_from_str("POST"),
      url: "https://example.com/upload",
      headers: Headers_from_native({
        "content-type": `multipart/form-data; boundary=${boundary}`,
      }),
      body: { tag: 2, _0: full },
    };

    const parts = await Request_multipart(req, 4096);
    assert.equal(Array.isArray(parts), true);
    assert.equal(parts.length, 2);

    assert.equal(parts[0].name, "title");
    assert.deepEqual(parts[0].filename, None);
    assert.deepEqual(parts[0].content_type, None);
    assert.equal(new TextDecoder().decode(parts[0].data), "Avatar Upload");

    assert.equal(parts[1].name, "avatar");
    assert.deepEqual(parts[1].filename, { tag: 1, _0: "pic.png" });
    assert.deepEqual(parts[1].content_type, { tag: 1, _0: "image/png" });
    assert.deepEqual(parts[1].data, pngBytes);
  });

  it("enforces maxBytes, maxParts, maxHeaderBytes, and linear-time scanning", async () => {
    const boundary = "B123";
    const body = enc.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="big"\r\n\r\n` +
      "x".repeat(200) +
      `\r\n--${boundary}--\r\n`,
    );
    const req = {
      method: Method_from_str("POST"),
      url: "https://example.com/upload",
      headers: Headers_from_native({
        "content-type": `multipart/form-data; boundary=${boundary}`,
      }),
      body: { tag: 2, _0: body },
    };
    await assert.rejects(
      () => Request_multipart(req, 64),
      (e) => e?.value?.tag === 0 && e?.value?._0 === 64n,
    );

    // maxParts > 1000 rejected
    let manyParts = "";
    for (let i = 0; i < 1001; i++) {
      manyParts += `--${boundary}\r\nContent-Disposition: form-data; name="p${i}"\r\n\r\nx\r\n`;
    }
    manyParts += `--${boundary}--\r\n`;
    await assert.rejects(
      () => Request_multipart({
        method: Method_from_str("POST"),
        url: "https://example.com/upload",
        headers: Headers_from_native({ "content-type": `multipart/form-data; boundary=${boundary}` }),
        body: { tag: 2, _0: enc.encode(manyParts) },
      }),
      (e) => e instanceof Fail && e.value?.tag === 3,
    );

    // maxHeaderBytes > 16384 rejected
    const hugeHeader = enc.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="x"\r\nX-Pad: ${"a".repeat(17000)}\r\n\r\nok\r\n--${boundary}--\r\n`,
    );
    await assert.rejects(
      () => Request_multipart({
        method: Method_from_str("POST"),
        url: "https://example.com/upload",
        headers: Headers_from_native({ "content-type": `multipart/form-data; boundary=${boundary}` }),
        body: { tag: 2, _0: hugeHeader },
      }),
      (e) => e instanceof Fail && e.value?.tag === 3,
    );
  });
});

describe("Response constructors & immutable modifiers", () => {
  it("builds typed responses and appends multiple cookies immutably (Prelude SameSite tags)", () => {
    const r0 = Response_text(200, "hello");
    const r1 = Response_with_cookie(r0, {
      name: "sid",
      value: "xyz",
      path: "/",
      http_only: true,
      secure: true,
      same_site: { tag: 0 }, // SameSite.Strict
    });
    const r2 = Response_with_cookie(r1, {
      name: "prefs",
      value: "dark",
      same_site: { tag: 1 }, // SameSite.Lax
    });

    assert.deepEqual(Headers_get_set_cookie(r0.headers), []);
    assert.deepEqual(Headers_get_set_cookie(r1.headers), [
      "sid=xyz; Path=/; HttpOnly; Secure; SameSite=Strict",
    ]);
    assert.deepEqual(Headers_get_set_cookie(r2.headers), [
      "sid=xyz; Path=/; HttpOnly; Secure; SameSite=Strict",
      "prefs=dark; SameSite=Lax",
    ]);

    const rHtml = Response_html(200, "<h1>Hi</h1>");
    assert.deepEqual(Headers_get(rHtml.headers, "content-type"), {
      tag: 1,
      _0: "text/html; charset=utf-8",
    });

    const rJson = Response_json(dJsonAny, 201, { ok: true });
    assert.equal(rJson.status, 201);
    assert.equal(rJson.body._0, '{"ok":true}');

    const rBytes = Response_bytes(200, "application/octet-stream", new Uint8Array([1, 2, 3]));
    assert.equal(rBytes.body.tag, 2);
    assert.deepEqual(rBytes.body._0, new Uint8Array([1, 2, 3]));

    const rStream = Response_stream(200, "text/event-stream", streamFromChunks([]));
    assert.equal(rStream.body.tag, 3);

    const rRedir = Response_redirect(302, "/login");
    assert.deepEqual(Headers_get(rRedir.headers, "location"), { tag: 1, _0: "/login" });

    const rEmpty = Response_with_header(
      Response_append_header(Response_empty(204), "x-tag", "a"),
      "x-done",
      "1",
    );
    assert.equal(rEmpty.status, 204);
    assert.deepEqual(Headers_get(rEmpty.headers, "x-done"), { tag: 1, _0: "1" });
  });
});

describe("Cookies, CSRF, CORS & CSP", () => {
  it("parses Cookie headers and formats Set-Cookie headers", () => {
    const parsed = Cookie_parse_header('sid=abc123; theme="dark"; msg=hello%20world');
    assert.equal(parsed.entries.get("sid")?.[1], "abc123");
    assert.equal(parsed.entries.get("theme")?.[1], "dark");
    assert.equal(parsed.entries.get("msg")?.[1], "hello world");

    const formatted = SetCookie_format({
      name: "session",
      value: "tok_99",
      path: { tag: 1, _0: "/" },
      domain: { tag: 1, _0: "example.com" },
      max_age: { tag: 1, _0: 3600 },
      http_only: true,
      secure: true,
      same_site: { tag: 1, _0: { tag: 2 } }, // Some(SameSite.None)
    });
    assert.equal(
      formatted,
      "session=tok_99; Path=/; Domain=example.com; Max-Age=3600; HttpOnly; Secure; SameSite=None",
    );

    // Cookie injection guards
    assert.throws(() => SetCookie_format({ name: "bad;name", value: "1" }), (e) => e instanceof Trap && e.code === "cookie");
    assert.throws(() => SetCookie_format({ name: "bad=name", value: "1" }), (e) => e instanceof Trap && e.code === "cookie");
    assert.throws(() => SetCookie_format({ name: "sid", value: "1; HttpOnly" }), (e) => e instanceof Trap && e.code === "cookie");
    assert.throws(() => SetCookie_format({ name: "sid", value: "1\r\nSet-Cookie: evil=1" }), (e) => e instanceof Trap && e.code === "cookie");
    assert.throws(() => SetCookie_format({ name: "sid", value: "1", path: "/; Domain=evil.com" }), (e) => e instanceof Trap && e.code === "cookie");
    assert.throws(() => SetCookie_format({ name: "sid", value: "1", domain: "evil.com\r\nX: 1" }), (e) => e instanceof Trap && e.code === "cookie");
  });

  it("enforces Sec-Fetch-Site + full Origin comparison (no scheme downgrade) in Csrf_check", () => {
    // Safe method always passes
    assert.equal(
      Csrf_check({ method: Method_from_str("GET"), headers: Headers_new() }),
      true,
    );

    // Cross-site blocked even if Origin matches
    assert.equal(
      Csrf_check(
        {
          method: Method_from_str("POST"),
          headers: Headers_from_native({
            "sec-fetch-site": "cross-site",
            origin: "https://app.example.com",
            host: "app.example.com",
          }),
        },
        "https://app.example.com",
      ),
      false,
    );

    // Same-origin with matching Origin passes
    assert.equal(
      Csrf_check(
        {
          method: Method_from_str("POST"),
          headers: Headers_from_native({
            "sec-fetch-site": "same-origin",
            origin: "https://app.example.com",
          }),
        },
        "https://app.example.com",
      ),
      true,
    );

    // Accepts Prelude Url struct when expectedOrigin is omitted
    assert.equal(
      Csrf_check({
        method: Method_from_str("POST"),
        url: { protocol: "https:", host: "app.example.com", hostname: "app.example.com", port: "", pathname: "/submit", search: "", hash: "" },
        headers: Headers_from_native({
          origin: "https://app.example.com",
          host: "app.example.com",
        }),
      }),
      true,
    );

    // Blocks HTTP -> HTTPS scheme downgrade even when Host matches!
    assert.equal(
      Csrf_check({
        method: Method_from_str("POST"),
        url: { protocol: "https:", host: "app.example.com", hostname: "app.example.com", port: "", pathname: "/submit", search: "", hash: "" },
        headers: Headers_from_native({
          origin: "http://app.example.com",
          host: "app.example.com",
        }),
      }),
      false,
    );

    // Mismatched Origin blocked
    assert.equal(
      Csrf_check(
        {
          method: Method_from_str("POST"),
          url: "https://app.example.com/submit",
          headers: Headers_from_native({
            origin: "https://evil.example.com",
            host: "app.example.com",
          }),
        },
      ),
      false,
    );

    // Missing all origin headers on POST fails closed
    assert.equal(
      Csrf_check({
        method: Method_from_str("POST"),
        url: "https://app.example.com/submit",
        headers: Headers_from_native({ host: "app.example.com" }),
      }),
      false,
    );
  });

  it("builds safe CORS and CSP headers (blocks wildcard+credentials, null origin, and CSP injection)", () => {
    const cors = Cors_headers(
      {
        method: Method_from_str("OPTIONS"),
        headers: Headers_from_native({
          origin: "https://client.example.com",
          "access-control-request-method": "POST",
          "access-control-request-headers": "X-Custom-Header",
        }),
      },
      {
        allow_origins: ["https://client.example.com"],
        allow_headers: ["*"],
        allow_credentials: true,
        max_age: 600,
      },
    );
    assert.deepEqual(Headers_get(cors, "access-control-allow-origin"), {
      tag: 1,
      _0: "https://client.example.com",
    });
    assert.deepEqual(Headers_get(cors, "access-control-allow-credentials"), {
      tag: 1,
      _0: "true",
    });
    assert.deepEqual(Headers_get(cors, "access-control-max-age"), { tag: 1, _0: "600" });
    assert.deepEqual(Headers_get_all(cors, "vary"), ["Origin", "Access-Control-Request-Headers"]);

    // Wildcard + allow_credentials: true MUST NOT reflect arbitrary origin
    const corsBad = Cors_headers(
      {
        method: Method_from_str("GET"),
        headers: Headers_from_native({ origin: "https://evil.example.com" }),
      },
      { allow_origins: ["*"], allow_credentials: true },
    );
    assert.deepEqual(Headers_get(corsBad, "access-control-allow-origin"), None);
    assert.deepEqual(Headers_get(corsBad, "access-control-allow-credentials"), None);

    // "null" origin blocked under "*" unless explicitly allowed
    const corsNullBlocked = Cors_headers(
      {
        method: Method_from_str("GET"),
        headers: Headers_from_native({ origin: "null" }),
      },
      { allow_origins: ["*"] },
    );
    assert.deepEqual(Headers_get(corsNullBlocked, "access-control-allow-origin"), None);

    const corsNullAllowed = Cors_headers(
      {
        method: Method_from_str("GET"),
        headers: Headers_from_native({ origin: "null" }),
      },
      { allow_origins: ["null"] },
    );
    assert.deepEqual(Headers_get(corsNullAllowed, "access-control-allow-origin"), {
      tag: 1,
      _0: "null",
    });

    // CSP object input
    const csp = Csp_build(
      {
        "default-src": ["'self'"],
        "script-src": ["'self'"],
        "upgrade-insecure-requests": [],
      },
      "abc123",
    );
    assert.equal(
      csp,
      "default-src 'self'; script-src 'self' 'nonce-abc123'; upgrade-insecure-requests",
    );

    // CSP BloodScript List<(str, str)> tuple array input + 'none' guard
    const cspList = Csp_build(
      [
        ["default-src", "'self'"],
        ["script-src", "'self' https://cdn.example.com"],
        ["style-src", "'NONE'"],
      ],
      { tag: 1, _0: "n0nce_+/=" },
    );
    assert.equal(
      cspList,
      "default-src 'self'; script-src 'self' https://cdn.example.com 'nonce-n0nce_+/='; style-src 'NONE'",
    );

    // CSP injection attempts rejected
    assert.throws(() => Csp_build([["script-src; evil", "'self'"]]), (e) => e instanceof Trap && e.code === "csp");
    assert.throws(() => Csp_build([["script-src", "'self'; object-src *"]]), (e) => e instanceof Trap && e.code === "csp");
    assert.throws(() => Csp_build([["script-src", "'self'\r\nX-Inject: 1"]]), (e) => e instanceof Trap && e.code === "csp");
    assert.throws(() => Csp_build([["script-src", "'self'"]], "bad' 'unsafe-inline"), (e) => e instanceof Trap && e.code === "csp");
  });
});

describe("createHttpClient (Http.send, get, post — fails HttpError ABI)", () => {
  it("sends requests with headers/body and returns HttpResponse directly with lazy Headers + Body.Bytes", async () => {
    let seenUrl = null;
    let seenInit = null;
    const mockFetch = async (url, init) => {
      seenUrl = url;
      seenInit = init;
      const resHeaders = new Headers({ "content-type": "application/json" });
      resHeaders.append("set-cookie", "a=1");
      resHeaders.append("set-cookie", "b=2");
      return new Response('{"ok":true}', { status: 200, headers: resHeaders });
    };

    const client = createHttpClient({ fetch: mockFetch, httpTimeoutMs: 5000 });
    const res = await client.send({
      method: Method_from_str("POST"),
      url: "https://api.example.com/items",
      headers: Headers_from_native({ authorization: "Bearer tok" }),
      body: { tag: 1, _0: '{"name":"widget"}' },
      credentials: "include",
      redirect: "manual",
    });

    assert.equal(seenUrl, "https://api.example.com/items");
    assert.equal(seenInit.method, "POST");
    assert.equal(seenInit.headers.get("authorization"), "Bearer tok");
    assert.equal(seenInit.credentials, "include");
    assert.equal(seenInit.redirect, "manual");

    assert.equal(res.status, 200);
    assert.equal(res.headers.isMaterialized, false);
    assert.deepEqual(Headers_get_set_cookie(res.headers), ["a=1", "b=2"]);
    assert.equal(res.body.tag, 2);
    assert.equal(new TextDecoder().decode(res.body._0), '{"ok":true}');

    // Shorthand get & post
    const getRes = await client.get("https://api.example.com/health");
    assert.equal(getRes.status, 200);
    assert.equal(seenInit.method, "GET");

    const postRes = await client.post("https://api.example.com/ping", "hello");
    assert.equal(postRes.status, 200);
    assert.equal(seenInit.method, "POST");
  });

  it("throws Fail with only Prelude HttpError tags (0 = Network, 1 = Timeout)", async () => {
    const slowFetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      });

    const client = createHttpClient({ fetch: slowFetch, httpTimeoutMs: 5000 });

    // InvalidUrl -> HttpError.Network (tag 0)
    await assert.rejects(
      () => client.get("not-a-valid-url"),
      (e) => e instanceof Fail && e.value?.tag === 0 && typeof e.value._0 === "string",
    );

    // Timeout -> HttpError.Timeout (tag 1)
    await assert.rejects(
      () => client.send({
        method: Method_from_str("GET"),
        url: "https://api.example.com/slow",
        timeout_ms: { tag: 1, _0: 20 },
      }),
      (e) => e instanceof Fail && e.value?.tag === 1,
    );

    // Aborted via AbortController -> HttpError.Network (tag 0)
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => client.send({
        method: Method_from_str("GET"),
        url: "https://api.example.com/abort",
        signal: ac.signal,
      }),
      (e) => e instanceof Fail && e.value?.tag === 0,
    );

    // BodyTooLarge -> HttpError.Network (tag 0)
    const bigClient = createHttpClient({
      fetch: async () => new Response(new Uint8Array(64), { status: 200 }),
    });
    await assert.rejects(
      () => bigClient.send({
        method: Method_from_str("GET"),
        url: "https://api.example.com/big",
        max_bytes: 16,
      }),
      (e) => e instanceof Fail && e.value?.tag === 0,
    );

    // Network error -> HttpError.Network (tag 0)
    const netClient = createHttpClient({
      fetch: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    await assert.rejects(
      () => netClient.get("https://api.example.com/down"),
      (e) => e instanceof Fail && e.value?.tag === 0 && /ECONNREFUSED/.test(e.value._0),
    );
  });

  it("Request_is_secure, Request_origin, SetCookie_for_request, and Csrf_check_same_origin work for HTTP and HTTPS", () => {
    const httpReq = {
      method: Method_from_str("POST"),
      url: { protocol: "http:", host: "192.168.1.42:5173", hostname: "192.168.1.42", port: "5173", pathname: "/api/login" },
      headers: Headers_from_native({ origin: "http://192.168.1.42:5173" }),
    };
    const httpsReq = {
      method: Method_from_str("POST"),
      url: { protocol: "https:", host: "app.example.com", hostname: "app.example.com", port: "", pathname: "/api/login" },
      headers: Headers_from_native({ origin: "https://app.example.com" }),
    };
    const evilReq = {
      method: Method_from_str("POST"),
      url: httpsReq.url,
      headers: Headers_from_native({ origin: "https://evil.example" }),
    };

    assert.equal(Request_is_secure(httpReq), false);
    assert.equal(Request_origin(httpReq), "http://192.168.1.42:5173");
    assert.equal(Request_is_secure(httpsReq), true);
    assert.equal(Request_origin(httpsReq), "https://app.example.com");

    const localCookie = SetCookie_for_request(httpReq, "sid", "tok1", { tag: 1, _0: 3600 });
    const localHeader = SetCookie_format(localCookie);
    assert.ok(localHeader.includes("sid=tok1"));
    assert.ok(localHeader.includes("HttpOnly"));
    assert.ok(localHeader.includes("SameSite=Lax"));
    assert.ok(localHeader.includes("Max-Age=3600"));
    assert.equal(localHeader.includes("Secure"), false);

    const prodCookie = SetCookie_for_request(httpsReq, "sid", "tok2", None);
    const prodHeader = SetCookie_format(prodCookie);
    assert.ok(prodHeader.includes("Secure"));
    assert.ok(prodHeader.includes("HttpOnly"));

    assert.equal(Csrf_check_same_origin(httpReq), true);
    assert.equal(Csrf_check_same_origin(httpsReq), true);
    assert.equal(Csrf_check_same_origin(evilReq), false);
  });
});
