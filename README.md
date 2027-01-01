# BloodScript

**Fast blood. No clots.** A web language that updates only what changed, and stops bugs that TypeScript lets through.

![A click on "apples" sends a drop of blood to each of the two values that depend on it](docs/media/hero.gif)

BloodScript is an independent language for pages, servers, and WebAssembly. Its compiler, `bls`, is written in [Blood](https://github.com/anomalyco/blood). It is in early development.

## Fast

There is no virtual DOM. The compiler knows which node reads which value, and writes the code that goes there.

| Table of 10,000 rows | BloodScript | Solid 1.9 | React 19 |
| --- | ---: | ---: | ---: |
| Render, script only | 10.8 ms | **9.6 ms** | 114.8 ms |
| Render, script and layout | **81.5 ms** | 82.6 ms | 185.1 ms |
| Change one cell, script and layout | **0.22 ms** | 0.24 ms | 0.72 ms |
| Replace one row, script and layout | 12.1 ms | **7.5 ms** | 13.3 ms |
| JavaScript sent, gzip | **5.2 kB** | 6.3 kB | 58.8 kB |

- **Checking:** 67 ms for `bls check` after an edit in a project of 500 modules, and 13 ms in the editor.
- **WebAssembly:** put `@wasm` above a function. Across six kernels it is 1.7 times as fast as the JavaScript version on Node 22, and 1.4 times on Bun 1.4.

Medians on an Apple M4 Max with Chrome 159. Repeat them with `node bench/gate.mjs`, `node bench/final.mjs`, and `node bench/lsp.mjs`.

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

Lint rules can find some of these in TypeScript. BloodScript needs none.

## Try it

```
npm install -g bloodscript
```

This installs `bls` for macOS arm64, Linux x64, Linux arm64, and Windows x64. It is one program with no npm dependencies. Then make a project:

```
bls new demo && cd demo
bls check
bls build
node out/main.js
```

Or scaffold a full-stack, API, or static site project, run a script directly, and apply migrations:

```
bls new app --template fullstack|api|site
bls run main.bls          # compile and run directly
bls db migrate            # apply SQL migrations
```

Deployment targets are configured in `bls.toml` using 6 built-in adapters: `node`, `bun`, `cloudflare`, `vercel`, `deno`, and `static`.

`.bls` files hold code and `.blsx` files hold pages. Building a page needs [Bun](https://bun.sh).

`bls guide` explains the language in one page, and `bls guide std` lists everything built in. A new project has an `AGENTS.md` that sends coding agents there first.

For local development with hot refresh, run `bls dev` (default `http://127.0.0.1:5173`). To serve a finished build without compiling, run `bls serve` (default `out` on `http://127.0.0.1:4173`). Both need [Bun](https://bun.sh); see [docs/dev.md](docs/dev.md) for options and what hot refresh keeps.

To build `bls` itself, use Blood 0.0.28: `blood build cli.main --release -o out/bls`.

## Examples

- [examples/web-app](examples/web-app) is a whole application: a streamed page, a form, a dialog, arithmetic in WebAssembly, and a server for Node and Bun. Run it with `bls build && node out/main.js` in that directory.
- [examples/board](examples/board) is a task board for a team: accounts, sessions, SQLite, 10,000 tasks in a list, and every page from the server, with no JavaScript of its own. `bls dev` in that directory runs all of it.
- [examples/saas-starter](examples/saas-starter) is a full-stack starter with `routes/`, SQLite/PostgreSQL migrations, `bls.toml`, auth, and Wasm analytics.
- [examples/site](examples/site) is a static site: `bls build` turns every file below `pages/` into HTML, one page per recipe, and only the parts inside `<Island>` get JavaScript. Put `out/site` on any static host.
- [site](site) is the landing page, made the same way. Its demos are islands.

## Documentation

[docs/semantics.md](docs/semantics.md) describes the language, [docs/grammar.md](docs/grammar.md) its syntax, [docs/js-abi.md](docs/js-abi.md) what the compiler writes, and [docs/dev.md](docs/dev.md) covers `bls dev`, `bls serve`, and hot refresh.
