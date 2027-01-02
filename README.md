# BloodScript

**Fast blood. No clots.** Go straight to full-stack web — without TypeScript bugs, and without giving up speed.

![A click on "apples" sends a drop of blood to each of the two values that depend on it](docs/media/hero.gif)

BloodScript is an independent language and single native compiler (`bls`, written in [Blood](https://github.com/anomalyco/blood)) for reactive UI, server routes, SQL, tests, and WebAssembly. Instead of gluing together a framework, schema validator, effect library, test runner, migration tool, and Wasm toolchain, you start with one language — with Solid-class UI speed and compile-time boundary safety. It is in early development.

## Straight to full-stack

`bls new app --template fullstack` gives you file-based routing, streaming SSR, SQL migrations, WebSockets, capability-based testing, and six deployment targets in one project.

Server code lives in `.server.bls` files and uses explicit `needs` capabilities (`Db`, `Crypto`, `Fs`, `Env`, `Server`) that the compiler refuses to bundle for the browser. Shared structs automatically derive `FromRow` (SQL decoding) and `Json` (SSR-to-browser serialization):

```bls
// routes/orders.server.bls — server only; `Db` cannot enter client bundles
import { Db, Request } from "std/server"
import { Order } from "@/orders.bls"

export struct OrdersProps { orders: List<Order> }

export async fn loader(req: Request, params: Map<str, str>) -> OrdersProps needs { Db } {
    let rows = try {
        await Db.query("SELECT id, item, cents FROM orders ORDER BY id DESC", [])?
    } catch { _ => [] }
    let orders: List<Order> = []
    for row in rows {
        if let Ok(o) = row.decode<Order>() { orders.push(o) }
    }
    OrdersProps { orders }
}
```

```blsx
// routes/orders.blsx — fine-grained reactive view, no virtual DOM
import { Order } from "@/orders.bls"

export view App(orders: List<Order> = []) {
    signal filter = ""
    derived shown = orders.filter(fn(o) { o.item.contains(filter) })
    <main>
        <input bind:value={filter} placeholder="Filter orders"/>
        <ul><For each={shown} key={fn(o) { o.id }}>{fn(o) {
            <li>{o.item} — {o.cents}</li>
        }}</For></ul>
    </main>
}
```

What ships built in with `bls`:

- **Routing & rendering:** `routes/` pages, paired `.server.bls` loaders and form actions, `routes/api/*.bls`, 2-phase streaming SSR, `<For row_height>` virtualized lists, and `<Island>` partial hydration.
- **Data, auth & realtime:** `Db` across SQLite (WAL multi-reader pool), Postgres, and Cloudflare D1; `bls db migrate`; `Crypto` password hashing; same-origin CSRF checks; WebSockets.
- **Zero-mocking tests:** Swap any service with `provide FakeDb { ... }`, run headless UI tests via `Page.open(<App/>)`, run shrinking `property` tests, and skip unaffected tests automatically with `bls test`.
- **Dev & deploy:** State-preserving hot refresh (`bls dev`) across SSR pages and API servers, plus 6 built-in deploy adapters in `bls.toml`: `node`, `bun`, `cloudflare`, `vercel`, `deno`, and `static`.

On the same SQLite-backed order app rendered on every request (one Node 22 process each, 50 connections, medians of 5 rounds on an Apple M4 Max):

| Full-stack SQLite SSR | BloodScript 0.2 | Next.js 16.5 / React 19.2 | Ratio |
| --- | ---: | ---: | ---: |
| Pages per second | **20,767** | 1,747 | **12×** |
| Page JavaScript, gzip | **17.9 kB** | 137.1 kB | **7.7× smaller** |

## Stops what TypeScript lets through

![A bug passes TypeScript and leaves a stain at run time; BloodScript stops it before that](docs/media/bugs.gif)

This passes `tsc --strict`, thanks the customer, and loses the order:

```ts
async function save(order: string) {
  throw new Error(order + " was not stored");
}

export async function checkout() {
  save("Order 42");
  console.log("Thanks for your order");
}
```

The same program in BloodScript does not build:

```
main.bls:6:5: E_UNHANDLED_FAILURE unhandled failure of type `str`; handle it with `?`, `??`, or `try`
main.bls:6:5: E_PROMISE_DROPPED unused Promise<i32>; use await or spawn
```

| Bug | `tsc --strict` 7.0.2 | BloodScript |
| --- | --- | --- |
| [JSON of the wrong shape](examples/bugs/json) | passes, prints `Hello undefined` | stops where the data comes in: `expected str, got undefined` |
| [Forgotten `await`](examples/bugs/await) | passes, loses the error | does not build |
| [Failure nobody handles](examples/bugs/failure) | passes, crashes | does not build |
| [Missing case](examples/bugs/case) | passes, does nothing | does not build |
| [Object as a map key](examples/bugs/key) | passes, finds nothing | finds it, since keys are compared by content |

Lint rules can catch a few of these in TypeScript. BloodScript enforces them by default alongside boundaries that lint rules cannot cover:

- **JSON & JS FFI boundaries:** `Json.parse<T>` validates incoming data directly against the type with field-path errors (no separate schema definitions); `extern module` checks every value coming from JavaScript (`boundary` trap) unless marked `@trusted_extern` with `UnsafeJs`.
- **Server ↔ browser boundary:** `.server.bls` isolation, `needs` capability checking (`E_TARGET` / `E_ISLAND_SERVICE`), and mandatory `Json` serialization for loader, action, and island payloads.
- **Markup & URL boundaries:** `javascript:`, `data:`, and `vbscript:` URLs are refused at compile time (`E_URL`), and invalid HTML nesting is caught even across component calls (`E_HTML_NESTING`).

## Without giving up speed

All of this full-stack tooling and safety comes with no virtual DOM. The compiler knows which node reads which value, and writes the exact update — keeping bundles 11× smaller than React and runtime updates at Solid-class speed.

| Table of 10,000 rows | BloodScript | Solid 1.9 | React 19 |
| --- | ---: | ---: | ---: |
| Render, script only | 11.9 ms | **9.6 ms** | 114.8 ms |
| Render, script and layout | **81.5 ms** | 82.6 ms | 185.1 ms |
| Change one cell, script and layout | **0.22 ms** | 0.24 ms | 0.72 ms |
| Replace one row, script and layout | 12.1 ms | **7.5 ms** | 13.3 ms |
| JavaScript sent, gzip | **5.2 kB** | 6.3 kB | 58.8 kB |

- **Incremental compiler:** 64 ms for `bls check` after an edit in a project of 500 modules, and 13 ms in the editor (`bls lsp`).
- **Built-in WebAssembly:** Put `@wasm` above any pure function — no Rust toolchain or glue layer. Across six kernels it is 1.7× as fast as JavaScript on Node 22 and 1.4× on Bun 1.4, with automatic loop offloading (64+ rounds) and WasmGC + linear memory fallback.

UI and compiler medians on an Apple M4 Max with Chrome 159. Repeat them with `node bench/gate.mjs`, `node bench/final.mjs`, and `node bench/lsp.mjs`.

## Try it

```sh
npm install -g bloodscript
```

This installs a single native `bls` compiler binary with no npm dependencies for macOS arm64, Linux x64, Linux arm64, and Windows x64. Building pages, `bls dev`, and `bls serve` also use [Bun](https://bun.sh).

Start a full-stack app right away:

```sh
bls new app --template fullstack && cd app
bls dev                   # SSR + API server + state-preserving HMR on http://127.0.0.1:5173
bls check && bls test     # incremental type/effect check and affected-only tests
bls db migrate            # apply SQL migrations from migrations/
bls build                 # build for the adapter in bls.toml (node|bun|cloudflare|vercel|deno|static)
```

Or scaffold a standalone script, API, or static site, and run `.bls` files directly:

```sh
bls new demo              # minimal script + app template
bls new api --template api
bls new blog --template site
bls run main.bls          # compile and run directly
bls serve                 # serve a finished build on http://127.0.0.1:4173
```

`.bls` files hold code and `.blsx` files hold views. See [docs/dev.md](docs/dev.md) for `bls dev`, `bls serve`, and what hot refresh preserves.

`bls guide` explains the whole language in one page, and `bls guide std` lists everything built in. New projects include an `AGENTS.md` pointing both humans and coding agents there first.

To build `bls` from source, use Blood 0.0.28: `blood build cli.main --release -o out/bls`.

## Examples

- [examples/saas-starter](examples/saas-starter) is a full-stack starter with `routes/`, `.server.bls` loaders, SQLite migrations, `bls.toml`, session auth, and `@wasm` analytics.
- [examples/board](examples/board) is a task board for a team: accounts, sessions, SQLite, 10,000 tasks in a virtualized list, and every page from the server, with no JavaScript of its own. `bls dev` runs all of it.
- [examples/web-app](examples/web-app) is a streamed page, a form, a dialog, arithmetic in WebAssembly, and a server for Node and Bun (`bls build && node out/main.js`).
- [examples/site](examples/site) is a static site: `bls build` turns every file below `pages/` into HTML, and only parts inside `<Island>` ship JavaScript.
- [site](site) is the landing page, built the same way. Its four demos are islands.

## Documentation

[docs/semantics.md](docs/semantics.md) describes the language, [docs/grammar.md](docs/grammar.md) its syntax, [docs/js-abi.md](docs/js-abi.md) what the compiler writes, and [docs/dev.md](docs/dev.md) covers `bls dev`, `bls serve`, and hot refresh.
