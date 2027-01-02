# BloodScript semantics

Every backend (JavaScript, linear Wasm, WasmGC) must give the same result for the same program. Where they could differ, this file decides.

## Values
| Type | Meaning | JavaScript form |
| --- | --- | --- |
| `bool` | `true` or `false` | boolean |
| `i32`, `u32` | 32-bit integers | number |
| `i64`, `u64` | 64-bit integers | BigInt |
| `f64` | IEEE 754 double | number |
| `str` | well-formed Unicode text | string |
| `()` | unit | `undefined` |
| tuple, struct | immutable record | array, object with a fixed key order |
| enum | one of its variants | object with a `tag` number first, then fields |
| `List<T>`, `Map<K, V>`, `Set<T>` | mutable shared collections in insertion order | Array, runtime map and set |
| `Bytes`, `F64Array` | mutable fixed-length buffers | `Uint8Array`, `Float64Array` |

There is no null, no `any`, and no implicit conversion. `Option<T>` and `Result<T, E>` are ordinary enums.

## Numbers
- An integer literal takes the type its context expects, otherwise `i32`. A float literal is `f64`. A literal outside its type's range is a compile error.
- `+ - *`, unary `-`, and conversions trap on integer overflow. `/` and `%` truncate toward zero and trap on a zero divisor and on `MIN / -1`. Shifts use the count modulo the width; `<<` discards high bits. `wrapping_add`, `wrapping_sub`, and `wrapping_mul` never trap.
- `f64` never traps. NaN is not equal to itself and signed zero is preserved. Converting `f64` to an integer truncates and traps on NaN or out-of-range values.

## Text
- `len()` and positions count UTF-16 code units, the native unit of both JavaScript strings and `wasm:js-string`. `code_unit(at)` and `slice(start, end)` trap with `index` out of range, and slicing through a surrogate pair traps with `surrogate`. Text entering from JavaScript is made well-formed.
- `<` on text compares code units. Interpolation needs `Show`. `var` strings support `s += part` (binary `+` on `str` is a compile error; join text with interpolation instead).
- `encode_url()` writes text as one part of a URL, like `encodeURIComponent`: spaces, `&`, `/`, and all but letters, digits, and `-_.!~*'()` are escaped.
- `decode_url()` reverses `encode_url()` and returns `Option<str>`: `None` for broken percent codes or bytes that are not valid UTF-8. It does not turn `+` into a space.
- `Url.parse(raw)` parses a relative or full URL into `Url { path: str, segments: List<str>, query: List<(str, str)>, hash: str }`: `path` is the decoded pathname, `segments` are its decoded non-empty `/`-separated parts, `query` holds all decoded `(name, value)` pairs in order, and `hash` is the fragment without `#`. `+` means a space in a query only; malformed percent codes stay literal and invalid UTF-8 bytes become U+FFFD, so `Url.parse` never crashes. `u.param(name)` returns the first matching value as `Option<str>`, and `u.params(name)` returns all values for `name` as `List<str>`.
- `Url.build(path, query = [], hash = "")` returns `path` with `query` percent-encoded (omitted when empty) and `#hash` when `hash` is non-empty.

## JSON
- `Json.parse(text)` fails with a `str` that names the place, such as `JSON[0].cents: expected i32, got string`. The type wanted must be known, from the context or as `Json.parse<List<Todo>>(text)`. `Json.text(value)` writes.
- A struct is an object, and a field may be missing only if it has a default. Other fields are ignored. `T?` is the value or `null`, `List` and tuples are arrays, and `Map<str, T>` is an object. A variant without fields is its name, any other `{ "tag": "Name", ... }` with tuple fields `_0`, `_1`.
- `@json("created-at")` before a field or a variant gives its name in JSON: `enum Status { @json("in_progress") InProgress }`. Only that name is then read. It does not change imported JavaScript.
- Numbers must fit their type. `i64` and `u64` are not allowed, because JSON numbers are not exact for them. Neither are an `Option` directly in an `Option`, sets, buffers, functions, traits, and type parameters (`E_JSON_TYPE`). Writing NaN or an infinity is a `json` trap.

## Binding and mutation
- `let` cannot be reassigned; `var` can. A `signal` is assigned with the same syntax and read by name. `derived` and `resource` are read-only.
- Struct, tuple, and enum fields never change; build a new value with `Name { x: 1, ..old }`. Tuple fields are read with `t.0`, `t.1`, and so on. Collections and buffers change through methods and `xs[i] = v` (`+=`, `-=`, `*=`, `/=`, `%=` also work on numeric elements). An out-of-range index traps with `index`.
- `Bytes` supports `b[i]` (element type `u32`, `i: i32`) and `b[i] = v`; an out-of-range index traps with `index`, writing a value above `255` traps with `convert`, and a negative length in `Bytes.new(len)` traps with `length`.
- `F64Array` supports `a[i]` (element type `f64`, `i: i32`) and `a[i] = v`; an out-of-range index traps with `index`, and a negative length in `F64Array.new(len)` traps with `length`.
- `for` iterates over `List<T>`, `Range<T>` (`a..b` exclusive and `a..=b` inclusive on integers), `Set<T>`, and `Map<K, V>` (yielding `(K, V)`). `Bytes` and `F64Array` are iterated by index (`for i in 0..b.len()`).
- Collections are shared: two names may refer to one list. Changing a collection held in a signal does not notify; assign a new value to the signal.
- Closures capture variables, not copies.

## Equality and order
- `==` needs `Eq` and compares structs, enums, tuples, lists, maps, sets, `Bytes`, and `F64Array` by content. Functions, signals, and external objects have no `Eq`. A type with only `Eq` fields gets `Eq` and `Show` automatically; `Ord` is written by hand except for numbers and `str`.
- Map and set keys need `Key`: `bool`, integers, `str`, and structs, tuples, or enums made only of those.

## Evaluation
- Left to right, once each. `&&`, `||`, and `??` stop early. `a |> f` is `f(a)` and `a |> f(b)` is `f(a, b)`.
- `e?` on `Option` returns `None` and on `Result` returns the error from the enclosing function, whose return type must match. Calling a function with `fails E` requires `?`, `??`, or `try`.
- `match` must cover every case. An unreachable arm is an error.
- A trap stops the current task and cannot be caught by `try`. It reports a code and source position.
- `await` is allowed only in async functions and closures. An async call starts immediately; dropping it without `await` or `spawn(...)` is an error, also with `let _ =` or inside a list, tuple, or `Option` that is never read.

- Parameter, prop, and field defaults may be any expression that needs no service, is not async, cannot fail, does not use `return`, and does not refer to other parameters, fields, or itself (`E_DEFAULT`). A default is evaluated anew each time it is used (including for a missing field in `Json.parse`), with names resolved in the module where it is written.
- `?` on a call to an async function that `fails` must be directly under `await`, where the failure appears. `spawn` takes only calls that cannot fail.
- Inside `try`, `?` and `fail` go to its `catch`, whose arms must cover the one error type raised in the body.

## Generics and traits
- In a trait, `Self` is the implementing type. A trait with a method whose first parameter is `Self` is an ordinary trait. A trait without one is a service: it can appear in `needs` and is called as `Db.query(...)`.
- In `impl T`, a function whose first parameter has type `T` is called as `x.f()`; any other is called as `T.f()`.
- Type parameters are invariant. Calls are specialized for Wasm and shared for JavaScript, with identical results.
- A trait used as a type, `dyn`-free, is dynamic dispatch: `let x: Show = todo`. The impl must be in the module of the trait or of the type, so there is only ever one, and it names a type: `impl<T> Show for T` is an error. Two such values may have different types, so a trait whose methods take a second `Self`, such as `Eq` and `Ord`, does not implement itself: `==` and `<` need a type or a bounded type parameter.
- Function types compare parameters exactly, except that a function needing fewer services may be used where more are allowed.

## Services
- A function lists the services it uses in `needs`. A closure needs what its body uses. Calling, passing, or storing a function never hides a service: it must be listed by the caller or given with `provide`.
- A view's `needs` cover rendering, which cannot use `Dom` or `Random`. Event handlers, `effect`, bindings, and portal contents run only in the browser and use `client needs`. A view must list what the views inside it list.
- Browser builds provide `Clock Dom Http Random UnsafeJs`, server builds `Clock Crypto Db Env Fs Http Random Server Sqlite UnsafeJs`, shared builds `Clock Http Random`, and `@wasm` functions none. Only the entry's `main` and exported views are compared with this. A browser build cannot contain a module that imports `std/server`.
- `Sqlite.open(path)` opens a file or `":memory:"`, and `Db` then uses it too. Both `Db` and `Sqlite` take `List<Option<str>>` parameters (`None` binds SQL `NULL`) and return `List<Map<str, Option<str>>>` rows (`None` for SQL `NULL`, `Some("")` for empty text). All requests share this one connection, so a transaction must be one `Sqlite.exec` call: between two awaited calls another request can run its own SQL. `Crypto.hash_password` stores its settings in its result, so later versions can raise them and still verify old passwords.
- `Dom.push_url(url)` and `Dom.replace_url(url)` change the address and leave the page as it is, and `Dom.on_url(f)` calls `f` with the new path and query on Back and Forward until the view or effect that called it ends. `Dom.navigate(url)` loads a page. A `provide` layer for `Dom` may omit these three; they then do nothing.
- `Http` provides `get(url)`, `post(url, body)`, and `request(method, url, headers = [], body = "")`, all returning `Response { status, body, headers: List<(str, str)> = [], status_text: str = "" }` and failing with `HttpError`. `r.header(name)` returns the first header matching `name` ASCII case-insensitively, or `None`.
- A `provide` layer for `Http` may omit `request`. When omitted, `Http.request` forwards `"GET"` (case-insensitive) to the layer's `get(url)` and `"POST"` to `post(url, body)` (ignoring `headers`), and fails with `HttpError.Network("Http.request not implemented by layer")` for any other method.
- `Server` (from `std/server`, server builds only) provides `Server.serve<effect e>(handler: async Fn(Request) -> Response needs e, options: Option<ServeOptions> = None) needs e fails ServerError`. `Request` carries `method`, `path`, `query: Map<str, str>`, `headers: Map<str, str>`, `cookies: Map<str, str>`, and `body`. `ServeOptions` fields all have defaults: `port: Option<i32> = None`, `host = "127.0.0.1"`, `max_body_bytes = 65536`, `request_timeout_ms = 30000`, `page_routes: List<str> = []` (defaults to `["/"]`), `title = ""`, `description = ""`, `lang = "en"`, `styles: List<str> = []`, `icon = ""`, and `portals: List<str> = []`.
- `Server.serve` routes `/api/` paths to `handler` (a `HEAD` on `/api/` calls `handler` with method `"GET"` and drops the body), enforces same-origin CSRF checks on unsafe methods, serves static files from `public/` beside the entry (never shadowing built client assets or `/api/`), logs and returns `500` if a handler returns a disallowed header name or value, and forwards the incoming `Cookie` header during SSR only to the app's own `/api/`.

## Views
- A view shows the last expression of its body. Markup before that is `E_MARKUP_DROPPED`; put several elements in one, or in a list. The statements before it run once. A `let` keeps the value from that moment; `signal`, `derived`, `resource`, and props read in markup, in `derived`, and in `effect` stay current.
- An app's entry view may be `export view App()` or `export view App(url: str)` (path with query, such as `"/tasks/5?tab=text"`, without host or hash). Any other prop on an app entry view is `E_START`. During server rendering, `Page.not_found()` sets the HTTP status to `404` and `Page.redirect(url, allow_external = false)` sends HTTP `302` with `Location` when called before streaming begins; once headers have been sent, both are no-ops for HTTP status. In the browser (including after hydration), `Page.not_found()` is a no-op and `Page.redirect` calls `location.replace(url)`. Redirect URLs reject control characters (`\r`, `\n`, `\0`, `\x00-\x1f`, `\x7f`) to prevent header splitting, and reject anything not starting with `/` (or starting with `//` or `/\`) unless `allow_external` is `true` (where `javascript:`, `data:`, and `vbscript:` are still refused).
- Changes made in one event handler are shown together. Rendering goes from parents to children, then `effect` blocks run. One that keeps changing what it reads is stopped with a `reactive_cycle` trap.
- One listener on the document serves every `on:click`, so JavaScript that stops a click before the document also stops these. Other events are listened to on the element.
- `<For>` keeps the nodes of an item whose key stays. A new item with the same key updates just what differs. A row given as a named function or a function value is made again.
- `<For ... row_height={h}>` (`h`: `i32` or `f64`, CSS pixels, must be greater than `0`; non-positive literals are a compile error and other non-positive or non-finite values trap with `row_height`) keeps only rows near the visible intersection of all clipping ancestors and the window in the page, with spacers preserving scroll height. All rows should have that fixed height: spacers and row positions are calculated from `row_height`, so rows whose rendered height differs from `row_height` may cause scrollbar drift or slight jumps (though the list settles without looping). Rows outside the visible window are not in the DOM, so browser find (Ctrl+F) and screen readers do not see rows out of view, and state inside a row (such as local signals or DOM state) is lost when it leaves view, except that a row holding focus stays mounted at its true position without moving in the DOM until focus leaves it. On tables, `aria-rowcount` and `aria-rowindex` are set only when the list is the sole row source (omitted when multiple lists share a table, when a `<tfoot>` or multiple `<tbody>` elements are present, or when sibling rows exist). `duplicate_key` still traps across the whole list. Server rendering emits the first 40 rows (`SSR_ROWS`) and a trailing spacer; hydration takes over without mismatch even when the browser restored a scroll position. Printing shows only the rows that are in the page. Browsers limit the height of a page (Chrome about 33 million pixels, Firefox about 17 million), so rows past `limit / row_height` cannot be reached.
- Text in markup is shown as it is written: `&amp;` is not read as `&`. Tables need their `<tbody>`, or `E_HTML_NESTING`.
- `if` and `match` in markup or as the last expression of a view keep their nodes, and the state of the views in them, while the same branch is chosen. Names bound by the pattern stay current. A branch that declares a `var` or a signal of its own is made again. Two equal keys trap with `duplicate_key`.
- `false` and `None` leave an attribute out; `aria-*`, `contenteditable`, `draggable`, and `spellcheck` write `true` or `false`. `bind:value` on a number ignores text that is not one.
- `<Suspense fallback={..} error={..}>` shows its content when every resource read in it has arrived, including those that only start once another has, or `error` if one failed. A `resource` may call a function that `fails`, without `?`. Without `error`, a failed resource stays `None`. Once shown, content stays: when a later load fails, the last value remains. A resource read outside any `<Suspense>` starts as `None`.
- When streaming, each sibling component and `<For>` row inside a `<Suspense>` runs in its own sub-part: at a missing resource it discards that part's output, records what is missing, and goes on to the next sibling so independent loads start together. Dependent reads within a view still wait.
- `<Portal target="#id">` adds its content to the end of that element, in the browser only. A missing target is a `portal_target` trap.
- `<Island on="load">` holds one view and matters on static pages, see below. On any other page it is that view and nothing more.
- `javascript:`, `data:`, and `vbscript:` URLs are refused, at compile time when written out (`E_URL`). Markup that a parser would rearrange is `E_HTML_NESTING`, also when the elements come from different views; the call that puts them together is then marked.

## Static pages
- Every `.blsx` file below `pages/` exports a view `App` and becomes an HTML file when `bls build` runs: `pages/about.blsx` is `/about/`, `index.blsx` is its directory, and `404.blsx` is `404.html`. The files of `public/` are copied beside them. Views that are not pages belong outside `pages/`.
- `pages/posts/[slug].blsx` is made once for every text that its `export fn paths() -> List<str>` returns, with `view App(slug: str)`. `paths` can be async, fail, and use services. A text may contain `/`.
- The build runs the page, so rendering may use what a server build provides, such as `Fs`. A page waits for everything it reads, also outside `<Suspense>`, and never shows a fallback. A `resource` that fails stops the build, even when there is an `error` to show.
- A page has no JavaScript except for its islands. An event handler, binding, `effect`, or `<Portal>` in a view shown outside one would never run and is a mistake (`E_STATIC`).
- An island is rendered by the build and taken over in the browser. Its code is loaded when the page is there (`on="load"`, the default), when the browser has nothing else to do (`"idle"`), or when it is first seen (`"visible"`). Each view is a file of its own, shared by all pages.
- The props of an island are written into the page, so they must be data (`E_ISLAND_PROP`): no functions, no children. Its view may only use services of the browser (`E_ISLAND_SERVICE`). A `resource` in it is loaded by the build and its result sent along. Islands share nothing; one inside another is part of it.
- `Clock` stands at the time of the build until an island is taken over. Read it in an `effect` for the time of the visit.
- Keep islands in files without code meant for the build only: a source map contains the whole file of each view in it.

## Tests
- `test "title" { .. }` passes unless it traps, fails, or something it spawned does. `property "title"(n: i32) { .. }` is tried with 100 sets of random values; a failure is reduced to simpler values and printed with its seed.
- A test replaces a service with `provide Fake { .. }`. One that lists services in `needs` gets the real ones and runs every time.
- `Page.open(<App/>)` in a test shows a view without a browser, closing the page before it. `click`, `fill` (text fields and selects), and `press` do what a person would and send the same events; `text`, `texts`, `value`, `is_checked`, `is_disabled`, and `attr` read the page, and text comes without the spaces around it. They take a CSS selector, and all but `texts` need exactly one match (a `page` trap otherwise). `await page.settle()` waits for everything that does not wait for a clock or the network. Nothing has a size or a style, so a `<For row_height={..}>` list shows only its first rows. A resource that fails does not fail the test, because the view shows it; a trap in one does.
- `bls test` skips a test that passed when nothing it can reach has changed: definitions, impls of the types and traits they use, all constants, the compiler, the engine, imported JavaScript files, and package lock files. What imported JavaScript reads while running is not seen; use `--all` for that.

## WebAssembly
- `@wasm` compiles a function, and all it calls, to WebAssembly. Results, failures, traps, and output are those of the JavaScript version.
- A program gets one module that uses the engine's garbage collector and one that keeps values in its own memory. Engines without WasmGC load the second instead. `@wasm(mode = "linear")` always uses the second, which is often faster for work that finishes quickly; the first frees memory while it runs.
- It must be a plain function of a module: no type parameters (`E_WASM_GENERIC`), not async (`E_WASM_ASYNC`), no services (`E_WASM_SERVICE`), and nothing it reaches may call imported JavaScript or use `Json` (`E_WASM_EXTERN`). Inside, closures, generics, and traits work as usual.
- Numbers, text, tuples, structs, enums, `List`, `Map`, `Set`, `Bytes`, and `F64Array` can be passed and returned. Functions and trait values cannot (`E_WASM_TYPE`).
- Every call copies its arguments in and its result out, so many small calls with large values are slower than JavaScript. Collections that the function changes are copied back, also when it traps.
- A loop in JavaScript that calls a `@wasm` function in every round runs inside the second module instead when it has 64 rounds or more, so that values cross once. This holds for `for`, and for `map`, `filter`, `fold`, and `sort_by` of a list. The result, and the round that traps, stay the same.
- When its values are mostly records or text, whose copying costs more than the calls, the loop stays in JavaScript, unless every round passes a whole collection.
- Such a loop must have a number of rounds that is known when it starts, must not end early, print, or use services or imported JavaScript, and may change nothing from outside but variables and lists it only pushes to. Any other is a mistake (`E_WASM_LOOP`); `@allow_wasm_in_loop` before the function allows it. Tests, and loops that reach WebAssembly through another function, are not checked.
- The second module's memory is reused by the next call from JavaScript and never freed during one. A single long call keeps everything it made until it returns.
- `bls build` makes the modules smaller with `wasm-opt` 134 and warns when that is not installed.

## JavaScript imports
- `extern module "./tools.js"` and `"package"` import a module's exports. `"global"` and `"global:Math"` read functions of `globalThis` or of an object in it.
- JavaScript sees `Option` as the value or `undefined`, `Map` and `Set` as its own, a variant without fields as its name, any other as `{ tag: "Name", ... }` with tuple fields `_0`, `_1`. Values are copied both ways, so neither side can change the other's; only `Bytes`, `F64Array`, and external types are shared.
- Every value coming in is checked: results, callback arguments, and what a returned function returns. A wrong one is a `boundary` trap that names the place, what was expected, and what came.
- Types without a check, such as traits and type parameters, cannot cross (`E_EXTERN_TYPE`). `@trusted_extern` allows them: values pass unchanged and unchecked, and callers need `UnsafeJs`.
- A callback may use only the services the imported function lists, and gets those of its caller. JavaScript receives just the written arguments.
- Something thrown becomes the declared failure if it has that form; `fails str` takes any error's message. Everything else is a `js_error` trap. Constructors and properties need a small JavaScript helper.

## Names
The prelude provides `Option Some None Result Ok Err List Map Set Json Url Eq Ord Show Key print assert spawn`. A variant is written `Enum.Name`, or just `Name` where the type is already known: from a declared type, a parameter, or the value being matched. Service modules come from `std/web` and `std/server`. A local name may shadow an outer local but not a parameter of the same function, an item, or an import.

## 0.2.0 Semantics Additions

### Dual-`ctx` Parameterized `provide` & SSR→Browser Serialized Boundary Contract

1. **Call-site `needs` enforcement (`E_NEEDS`)**: At every `provide Name(arg), Other { ... }` site, each service listed in `Name`'s `needs` clause must be satisfied by either the enclosing capability context or an earlier layer in the same `provide` list.
2. **Dual-`ctx` separation**: The layer captures the outer `ctx` at the `provide` site and resolves its own `needs` services exclusively through that outer `ctx`. When a caller invokes a method on the provided service, caller-supplied callbacks (`effect e`) run under the caller's `ctx`.
3. **SSR→Browser Serialized Boundary Contract**: Every value crossing between server execution and browser execution (`.server.bls` loader payloads, `<Island>` props, Server Action arguments/results) must implement `Json`. Opaque JS handles (`@js_class`), closures, and capability contexts are rejected.

### Function Subtyping Coercion (`fails: None <: Some(E)`)

An infallible function or closure (`fails: None`) coerces implicitly wherever a fallible function type (`fails: Some(E)`) with compatible parameter and return types is expected. The reverse direction (`Some(E) <: None`) is rejected.

### Auto-Derived `trait Json` & `trait FromRow`

- **`trait Json`**: Ordinary trait (`json_write`, `json_read`) automatically derived for primitives, `Option<T>`, `List<T>`, `Map<str, T>`, `Bytes`, tuples, structs, and enums whose fields satisfy `Json`. Supports `@rename("wire")` / `@json("wire")` and `@tag("type")`. Use `Json.encode(v)`, `Json.decode<T>(s)`, and `Json.decode_bytes<T>(b)` for zero-AST serialization.
- **`trait FromRow`**: Ordinary trait (`from_row`) automatically derived for structs whose fields map to SQL columns; decoded via `row.decode<T>()`.

### `std/*` Module Registry & `node:*` Target Guard (`E_TARGET`)

| Module | Allowed Targets | Scope |
| --- | --- | --- |
| `std/shared`, `std/json`, `std/url`, `std/crypto`, `std/time`, `std/regex`, `std/http`, `std/crdt`, `std/verify` | `Shared`, `Browser`, `Server` | Portable stdlib, Web/HTTP types, immutable CRDTs, and model-checking/DST verification |
| `std/web` | `Browser`, `Server` (SSR) | DOM, reactivity helpers (`on_cleanup`, `batch`, `untrack`, `use_id`), `Router`, `Storage`, `Clipboard`, `EventSource`, `WebSocket` |
| `std/server`, `std/sql` | `Server` | `Db`, `Outbox`, `Idempotency`, `Fs`, `Env`, `Sse`, `SseSink`, `SseEvent`, `Ssr`, `FromRow` |

`extern module "node:*"` is permitted only on `Server`; referencing it from `Browser` or `Shared` emits `E_TARGET`.

### Stateful Server Lifecycle under `E_CONST`

Under `E_CONST`, module-level mutable state is disallowed. Server entrypoints manage persistent state through `setup() -> State`, `fetch(req: Request, state: State) -> Response`, and `shutdown(state: State)`.

### Hybrid Routing, SPA Data Protocol, Server Actions, Two-Phase SSR & `<Island>` Slots

- Physical `.server.bls` / `.blsx` route pairing under `routes/` ensures server-only code never enters client bundles. Loaders may return either a props struct directly or `LoaderResult<T>` (`Data(T) | Response(HttpResponse)`) for type-safe redirects, error statuses, and cookies.
- Directory-scoped `routes/_middleware.bls` modules export `before(req, params) -> Option<HttpResponse>` and/or `after(req, res) -> HttpResponse` in onion order for matched routes in their subtree (`after` skips WebSocket upgrade handoffs).
- Client `<Link>` navigations send `Accept: application/x-bls-data` to fetch loader payloads directly for in-place SPA transitions.
- Two-phase SSR (`Ssr.render_async` / `Ssr.stream`) runs loaders before streaming HTML so 404/302/cookies and `<Head>`/`<JsonLd>` settle before the shell flushes.
- `<Island>` static children preserve server-rendered DOM inside `<!--island-slot:ID-->` comment markers during client hydration.

### 4-Way Wasm Parity & `E_WASM_STD` Guard

- `f64.trunc`, `f64.min`, `f64.max`, `f64.is_finite`, and `str.is_empty` lower to native Wasm instructions; `f64.pow`, `f64.exp`, `f64.ln`, and `f64.round` use host imports for exact IEEE-754 / ECMA-262 parity across JS, linear Wasm, and WasmGC.
- JS-only stdlib calls inside `@wasm` fail at compile time with `E_WASM_STD`.

### Transactional I/O Guard (`E_IO_IN_TX`), Outbox & Idempotency, CRDTs (`std/crdt`), and Verification (`std/verify`)

- **`E_IO_IN_TX`**: The effect solver rejects any `Db.transaction(...)` body whose direct or transitive inferred `needs` contain external I/O services (`Http`, `Server`, `Dom`). Side effects that must accompany a transaction are recorded atomically via `Outbox.enqueue` and dispatched outside the transaction (`Outbox.claim`, `ack`, `fail_retry`, `pending_count`); duplicate requests/webhooks are guarded with `Idempotency` (`init`, `begin`, `complete`, `abort`, `once`, which always requires `Db` and propagates its callback's `effect e`).
- **`std/crdt`**: `GCounter`, `PnCounter`, `LwwRegister<T>`, `LwwMap<V>`, `OrSet`, and `RgaText` (collaborative text RGA CRDT with code-point inserts/deletes and non-interleaving concurrent convergence) are immutable semilattices with deterministic total-order conflict resolution and automatic `Eq`/`Show` trait support (`LwwRegister<T>` and `LwwMap<V>` derive `Eq`/`Show` whenever their element type does). `Crdt.verify_semilattice` and `Crdt.assert_semilattice` verify idempotence, commutativity, and associativity over sample sets and report formatted counterexamples.
- **`std/verify` & `bls verify`**: `ModelChecker` (`check`, `check_liveness`, `assert_safe`, `assert_live`) performs explicit-state BFS invariant checking (requiring `S: Eq + Show, A: Show` and canonical structural state hashing across `List`, `Map`, `Set`, and CRDTs) and iterative Tarjan SCC liveness/livelock verification with shortest counterexample traces. `Sim` (`run`, `assert_holds`, `run_async`, `assert_holds_async`) and `SimWorld` provide deterministic seeded fault/crash simulation (drop, duplicate, reorder, latency, network partition/heal, node crash/restart, virtual clock) usable both in pure tests and with real `async needs e` services such as `Db`. The `bls verify` subcommand runs static type/effect checks (including `E_IO_IN_TX`), auto-discovers verification specs/properties/CRDT suites, supports `--seed N` single-seed replay, `--runs N`, `--max-states N`, `--max-depth N`, `-k/--filter`, `--engine node|bun`, and `--format json`.
