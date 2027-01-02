# JavaScript output contract

The emitter (`js/`), the runtime (`runtime/*.js`), and JavaScript imports all follow this file. Meaning comes from `semantics.md`.

## Modules
- `a/b.bls` becomes the ES module `a/b.js`. Every item is exported. Other modules are read through `import * as` aliases; the runtime is `import * as $ from ` the relative path of its `index.js`.
- An item keeps its name. JavaScript reserved words get a trailing `$`. A local is `name$N`, where N is its number in the body. Names the emitter makes up start with `$`, so nothing written in BloodScript can meet them. A method is `Type$method` for `impl Type` and `Type$Trait$method` for `impl Trait for Type`.

## Values
| BloodScript | JavaScript |
| --- | --- |
| `bool`, `str`, `f64`, `i32`, `u32` | boolean, string, number; integers are never `-0` |
| `i64`, `u64` | BigInt |
| `()` | `undefined` |
| tuple | array |
| struct | object with fields in declaration order |
| enum | `{ tag, ... }`: the variant's number, then its fields. Tuple fields are `_0`, `_1`. A variant without fields is one frozen object |
| `Option` | `None` is `$.None` (`tag: 0`), `Some(x)` is `{ tag: 1, _0: x }` |
| `Result` | `Ok(x)` is `{ tag: 0, _0: x }`, `Err(e)` is `{ tag: 1, _0: e }` |
| `List`, `Bytes`, `F64Array` | Array, Uint8Array, Float64Array |
| `Map`, `Set` | `$.BsMap`, `$.BsSet` |
| `Range` | `{ start, end, inclusive }` |
| `Promise<T>` | Promise |
| a trait used as a type | `{ value, dict }` |

## Calls
Arguments come in this order: services, dictionaries, then the written arguments.
1. **Services.** `__bls_ctx` is the first argument of a function that has `needs` or an `effect` parameter, and of **every** function value (closures, function references, and callbacks given to the runtime), used or not. A caller without services passes `$.noCtx`. The object is frozen: `provide` makes a new one. A service is the property `std$Clock`, or `module path with non-letters as _` + `$Name` for services written by users.
2. **Dictionaries.** One per trait in each type parameter's bounds, in order; an impl's bounds come before a method's own.
3. The receiver, then the other arguments.

A dictionary is an object with one function per trait method, taking (services if that trait method has needs, the method's own dictionaries, receiver, arguments). `Eq` is `{ eq(a, b) }`, `Ord` is `{ cmp(a, b) }` (negative, 0, or positive), `Show` is `{ show(a) }`, `Key` is `{ key(a) }`: a primitive that is equal exactly when the values are.

An async function is a JavaScript async function. `fail e` throws `new $.Fail(e)`. A trap throws `$.Trap` with a `code`; `try` and `??` never catch it.

## Runtime exports
Traps: `Trap`, `trap(code)`, `Fail`, `noCtx`, and `failValue(caught)`, which returns the value of a `Fail` and throws anything else again. Codes: `overflow`, `divide_by_zero`, `index`, `convert`, `surrogate`, `panic`, `assert`, `length`, `boundary`, `js_error`, `reactive_cycle`, `duplicate_key`, `row_height`.

Integers, with `I32 U32 I64 U64` as suffix: `addI32 subI32 mulI32 divI32 remI32 negI32 shlI32 shrI32` and so on for each type (`negU32` and `negU64` do not exist). `& | ^` are `andI32 orI32 xorI32`. `f64` uses plain operators.

Dictionaries: `eqPrim` (`===`), `ordNum`, `ordStr`, `showInt` (i32, u32, i64, u64), `showF64`, `showStr`, `showBool`, `showUnit`, `keyPrim`, `eqUnit`, `keyUnit`. Builders: `eqList(d) showList(d) eqTuple([d...]) showTuple([d...]) keyTuple([d...]) eqMap(dv) showMap(dk, dv) eqSet() showSet(d) eqBytes showBytes eqF64Array showF64Array eqRange showRange(d)`; `eqStruct([[name, d]...]) keyStruct(...) showStruct(typeName, [[name, d]...])`; `eqEnum([[[name, d]...]...]) keyEnum(...)` with one field list per variant in order; `showEnum([[variantName, isTuple, [[name, d]...]]...])`. For recursive types a `d` may be a function returning the dictionary; builders call it at use time.

`show` text: numbers in decimal; `f64` as JavaScript prints it, except integral values below 1e21 end in `.0`, and `-0.0`, `NaN`, `Infinity`; `str` is unchanged at the top but quoted like JSON inside a collection, struct, or enum; `()`; `[1, 2]`; `(1, "a")`; `{"k": 1}` for maps; `{1, 2}` for sets; `Todo { id: 1, title: "x" }`; `Circle(2.0)`, `Box { w: 1.0 }`, `Dot`; `Some(1)`, `None`; `1..3`, `1..=3`. Every show dictionary also has `nested(a)`, the form used inside others.

Functions of the prelude keep their names: `print(text)`, `panic(message)`, `assert(condition)`, `assert_eq(dEq, dShow, actual, expected)`, `spawn(promise)`. A `Fail` or `Trap` in a spawned promise is reported once through `$.onTaskError(error)`, which can be replaced with `$.setTaskErrorHandler(f)`.

A built-in method is `Type_method`: `str_len(s)`, `i32_to_u32(x)`, `i64_wrapping_add(a, b)`, `List_push(xs, v)`, `List_new()`, `Option_is_some(o)`. `Url` helpers (`Url_parse`, `Url_param`, `Url_params`, `Url_build`) live in `runtime/url.js` as pure exports re-exported from `runtime/index.js` so browser bundlers drop them when unused; `Url` is `{ path, segments, query, hash }`. If it has an `effect` parameter, `__bls_ctx` comes first and is passed to the callback: `List_map(ctx, xs, f)` calls `f(ctx, x)`. Methods of `Map` and `Set` take the key dictionary first: `Map_get(dKey, m, k)`. `index(xs, i)` and `setIndex(xs, i, v)` work on lists, bytes, and float arrays and trap when out of range; `Bytes` elements are `u32` and storing more than 255 traps with `convert`. Iterating a `Map` yields `[key, value]` arrays, a `Set` its values, both in insertion order.

## Services
`browserServices()` from the runtime and `serverServices({ db, sqlite, fetch, buildDir })` from `runtime/server.js` return a frozen context. `db` is `{ query(sql, args): Promise<object[]>, execute(sql, args): Promise<number> }`, where `args` are `(string | null)[]` (`None` maps to `null`) and each returned row's `null`/`undefined` values become `None` while other values become `Some(String(v).toWellFormed())`. `sqlite` is a file path or `":memory:"`, opened lazily via `node:sqlite` (also exported as `openSqlite(path)`, which hides Node 22's `ExperimentalWarning` for `node:sqlite` without affecting other warnings or user `'warning'` listeners) and shared by `Db` and `Sqlite`. Each service is an object whose methods take the written arguments (preceded by `__bls_ctx` if that method has needs; of the built-in ones only `Server.serve` does). Their failures are `Fail` with a value of the declared enum, for example `{ tag: 0, _0: "message" }` for `HttpError.Network`.

HTTP types:
- `Response`: `{ status: number, body: string, headers: Array<[string, string]>, status_text: string }`. Multiple headers with the same name (such as `set-cookie`) are kept as separate pairs.
- `Request`: `{ method: string, path: string, query: BsMap, headers: BsMap, cookies: BsMap, body: string }`. Header names are lowercased; repeated request headers are joined with `", "` (`cookie` with `"; "`). Duplicate cookie names keep the first occurrence.
- `ServeOptions`: `{ port: Option<number>, host: string, max_body_bytes: number, request_timeout_ms: number, page_routes: string[], title: string, description: string, lang: string, styles: string[], icon: string, portals: string[] }`.
- `ctx.std$Server.serve(ctx, handler, options)` runs on Node 22+ and Bun 1.4+ (`runtime/http_server.js`). It serves `/api/` (always with CSRF checks; `HEAD` calls the handler with method `"GET"` and drops the body), built client assets (`/app.js`, `/app.js.map`, `/app.wasm`, `/app.gc.wasm`), `public/` beside the build output (resolved from `buildDir` / `import.meta.url`, never from the current directory, and never shadowing built files or `/api/`), and streaming SSR for `page_routes` (default `["/"]`). The incoming `Cookie` header is forwarded only to same-origin `/api/` requests during rendering. Invalid response header names or values are logged and return `500`.
- `Http` layers that omit `request` stay legal; calling `request` on such a layer delegates `"GET"` to `get` and `"POST"` to `post`, and fails with `HttpError.Network("Http.request not implemented by layer")` for other methods.

## Views
A view is `(ctx, props) => block`; props that can change are getters (computed ones memoize lazily through `derived` in the browser and on first completed read on the server). A block is `(parent, before) => first node` and always starts and ends with a node that stays. Its static HTML is a template; `<!--[-->` and `<!--]-->` enclose each part whose nodes can change, unless the part is all an element contains or the element holds only cheap text that fits in one text node. `$.renderTo(element, view, ctx, props)` shows a view and returns a function that removes it. Inside `<For>`, `a == b` or `a != b` between an outer signal/derived/prop and a row local/field path of type `bool`, `i32`, `u32`, `i64`, `u64`, or `str` lowers to `$.select(source)` from `runtime/select.js`, which maps each read key to a `signal<bool>` updated by one watcher.

Modules that use `<For ... row_height={h}>` also import `runtime/window.js` as `$win` (`eachWindow` in the browser, `eachWindowOut` on the server, `SSR_ROWS = 40`). Modules that do not use `row_height` do not import `runtime/window.js` and compile to identical code.

## Server rendering
For the server, the same view compiles to `(out) => void`, which adds HTML text to `out`; handlers and effects are left out. `renderToString(view, ctx, props, { id, nonce, script })` returns the page part: an element with the HTML, a JSON script with the props and the time of rendering, and the script that starts the app. Every inline or linked script carries the nonce. If a view and everything it can reach need no browser code, the server module sets `View.static = true`, and `renderToString` / `renderToStream` omit the JSON state and scripts unless an explicit `script` option is given.

In the browser, `hydrate(view, ctx, { id })` runs the browser build over those nodes without changing them. During this first run `Clock` returns the time of rendering. Text typed before the page was ready is kept. If `#<id>-state` is missing (for example on a static view rendered without `script`), `hydrate` throws a clear error. If the page does not match the view, an error is logged and the view is shown from scratch. Props must be data: functions cannot be sent. Inside a `<Suspense>`, each sibling component and `<For>` row runs in a numbered sub-part (`$.partOut` on the server, `$.partFn` in the browser) so server and browser keep matching resource and boundary IDs even when a sibling stops early.

For an app entry view `export view App(url: str)`, the emitter sets `App.takesUrl = true;` (and `app.server.js` exports `takesUrl = true`). Apps with `export view App()` omit it so their output is unchanged byte for byte. `Server.serve` and `bls serve --ssr` pass `{ url }` (raw request path and query without `#hash`, `.toWellFormed()`) when `takesUrl` is true, and `renderTo` in `app.js` / `bls dev` passes `{ url: location.pathname + location.search }`. `hydrate` receives the server's `props.url` from `#<id>-state`. `renderToStream(view, ctx, props, options)` accepts an optional `options.onHead({ status, location })` callback invoked once synchronously after the initial shell render and before the first chunk is written; returning `false` suppresses the body and cancels pending loads (used for `302` redirects and `HEAD`). `Page_not_found()` and `Page_redirect(url, allowExternal = false)` (exported from `runtime/html.js`) update the pending page status/redirect before `onHead` fires, are no-ops for HTTP status once streaming has begun, and in the browser call `location.replace(safe)` (or no-op for `Page_not_found`). `safeRedirectUrl` rejects control characters and non-relative URLs (unless `allowExternal` is `true`).

## Static pages and islands
`renderToStatic(view, ctx, props, { title, script })` renders a whole document again and again until nothing it reads is missing. A view that does not start with `<html>` gets a head with `title`. For the server, an island is `$.islandOut(out, "module#Name", on, view, ctx, props)`: on a static page it puts `<!--island:ID-->` and `<!--]-->` around the view, anywhere else it only renders it. The page ends with a JSON script `bls-islands`, `{ now, islands: [{ id, name, on, props, data }] }` where `data` has the results of the island's resources, and one linked script, both left out when there are no islands. No inline script is written, so `script-src 'self'` is enough.

In the browser, `takeIslands(views, ctx)` gets a function for each name that imports the view, and runs it over the island's nodes like `hydrate` does over a page.

## What `bls build` writes
`main.bls` gives `main.js` for Node and Bun. `app.blsx` gives `app.js` (one minified file), `app.html` that loads it, and `app.server.js`, whose `render(props, { services, id, nonce, script })` returns HTML that `app.js` takes over, and `stream` with the same arguments a `ReadableStream` of it. `services` goes to `serverServices`. `modules/` and `runtime/` belong to the server files. `pages/` gives `site/`, which is all that a static host needs: the HTML files, the files of `public/`, and `islands/` with `start.js` and a file for each island. It has to be served from the root of a domain. `site.files` lists them, so that the next build can take away what is gone; it is not part of the site. Browser builds and pages need Bun installed. If anything is wrong, no file is written. Results of checks are kept in `.bls/cache.db`.

After changing `runtime/*.js`, run `scripts/embed-runtime.sh`: `bls` carries a copy.

## Imports
An imported function is a constant made by `$.importSync` or `$.importAsync` from the place it lives and one converter per parameter, result, and failure. It always takes `__bls_ctx` first, passes it to callbacks, and never to JavaScript. Converters are `{ in(value, where), out(value, ctx) }` objects in `runtime/ffi.js`; results go through `__bls_marshal_in`.

## Source maps
The emitter marks a position with U+0001, the decimal byte offset in the `.bls` source, and U+0002, directly before the token it belongs to. These two characters never appear otherwise: string literals escape them.


## 0.2.0 JS ABI Additions

### Opt-In Auxiliary Runtime Imports

Compiled JS modules emit auxiliary runtime namespace imports only when referenced:

| Namespace | Runtime Module | Purpose |
| --- | --- | --- |
| `$std` | `stdlib.js` | `Url`, `Query`, `DateTime`, `Regex`, `Crypto`, `Path`, `Task`, `Log` |
| `$react` | `reactivity.js` | `Signal.new_eq`, `Derived.new_eq`, `on_cleanup`, `batch`, `untrack` |
| `$dom` | `dom_ext.js` | `DomNode`, `Storage`, `Clipboard`, `style:*`, `prop:*`, `{...attrs}`, `on:*|mods`, `bind:group/values/files/open` |
| `$head` | `head.js` | `<Head>` and `<JsonLd>` hoisting & reconciliation |
| `$err` | `error_boundary.js` | `<ErrorBoundary>` ownership (`errOwners` `WeakMap`) |
| `$http` | `http.js` | `Headers`, `Request`, `Response`, `Cookie`, `Csrf`, `Cors`, `Csp`, `Http.send` |
| `$sql` | `db_sqlite.js` | `DbRow`, `DbValue`, `FromRow`, `dbTransactionResult`, `Outbox`, `Idempotency` (re-exported from `db_tx.js`) |
| `$rt` | `realtime.js` | `Sse`, `SseSink`, `EventSource`, `WebSocket`, `WsSocket` |
| `$crdt` | `crdt.js` | `GCounter`, `PnCounter`, `LwwRegister`, `LwwMap`, `OrSet`, `RgaText`, `Crdt` (`verify_semilattice`/`assert_semilattice`), and CRDT `eq*`/`show*` dictionaries |
| `$verify` | `verify.js` | `ModelChecker` (`check`, `check_liveness`, `assert_safe`, `assert_live`), `SimWorld`, `Sim` (`run`, `assert_holds`, `run_async`, `assert_holds_async`), and `BLS_VERIFY_*` CLI override hooks |

### Dual-`ctx` Layer Factory ABI & Generic `.Service` `dict_args`

A parameterized or `needs`-bearing `provide Name(p: T) for Service needs { ... }` lowers to a factory accepting outer `ctx` first:

```js
export const Name = (__bls_outer, ...args) => Object.freeze({
  methodName(__bls_ctx, ...params) {
    // Layer's own `needs` resolve via __bls_outer; caller callbacks run under __bls_ctx
  },
});
```

Generic service methods receive trailing trait dictionaries (`dict_args`) alongside `__bls_ctx`.

### Zero-AST `Json` & `FromRow` Dictionaries

- `Json` dictionaries lower to `{ write(out, val), read(raw, path) }` writing directly to a string builder and reading directly from parsed values without allocating an intermediate `JsonValue` AST.
- `FromRow` dictionaries lower via `$sql.fromRowStruct(name, fields)` decoding SQL rows directly into typed structs.

### Extended FFI Helpers

`extern module` bindings lower to `importDefaultSync/Async`, `importNewSync`, `importMethodSync/Async`, `importProp`, `jsInstance` (`@js_class`), `jsEvent`, `jsDomNode`, and `jsPromise`.

### Static ES `.wasm` Import Loader (`wasm_import = "static"`)

When targeting Cloudflare Workers (`adapter = "cloudflare"`), `js.wasm_loader_opts(..., true)` emits static ES `.wasm` imports (`import linearMod from "./stem.wasm"`) for both linear and WasmGC outputs, avoiding runtime `fetch`/`node:fs` loading.

### Zero-Hot-Path-Cost `<ErrorBoundary>` & `hydrateIn`

- `<ErrorBoundary>` registers handlers via `errOwners` (`WeakMap`) and invokes `ui.js`'s `onErrorHook` only when an exception unwinds, adding zero overhead to non-throwing renders.
- `hydrateIn` lives in `runtime/hydrate.js` (keeping `runtime/ui.js` under the 3,000 B gzip budget) and preserves `<!--island-slot:ID-->` static children untouched inside dynamic `<Island>` boundaries.
