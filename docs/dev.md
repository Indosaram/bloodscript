# Development server and hot refresh

`bls dev` runs your app locally and updates views in place as you edit. `bls serve` serves a finished build without compiling. Both commands need [Bun](https://bun.sh).

## `bls dev`

```
bls dev [FILE] [--port N] [--host H]
```

`bls dev` compiles your project into `.bls/dev/out`, starts a local server, and watches every source file the compiler reads. It serves the page at `/`, compiled code under `/modules/` and `/runtime/`, and static files from `public/` at `/`. The browser asks again for every file, so it never shows an old one.

When a build fails, the previous output in `.bls/dev/out` stays untouched. Compile errors and errors thrown while updating a view appear in an in-page overlay. Press `Escape` to close the overlay; it also disappears on the next good build.

Press `Ctrl+C` to stop the server and the compiler process together. Nothing is left running in the background, even if the parent process is killed.

## `bls serve`

```
bls serve [DIR] [--port N] [--host H] [--ssr]
```

`bls serve` starts a local server for a finished build without running the compiler. By default it serves the `out` directory. Press `Ctrl+C` to stop it.

## Options

| Option | Command | Default | Meaning |
| --- | --- | --- | --- |
| `FILE` | `bls dev` | — | Optional entry file to compile and serve. |
| `DIR` | `bls serve` | `out` | Build directory to serve. |
| `--port N` | both | `5173` (`dev`), `4173` (`serve`) | Port to listen on. If omitted and the default port is taken, the server picks the next free port. |
| `--host H` | both | `127.0.0.1` | Host address to bind to. |
| `--ssr` | `bls serve` | off | Render `/` on the server with `app.server.js`. |

## What hot refresh keeps

When you edit a view, `bls dev` remakes the changed view in place instead of reloading the page.

- **Signal values.** A signal keeps its value when its name and type stay the same, including the fields of its structs and the variants of its enums.
- **Child views.** Signals inside views below a refreshed view are kept too, matched by view and position, or by key inside `<For>`.
- **Input state.** Focus, text selection, scroll position, and typed text stay when the element remains in the same place or has an `id`. So do open `<details>`, playing media, and running CSS animations. An update waits until an input method (such as Korean or Japanese) has finished composing.
- **The working page on error.** If the new version of a view throws while rendering, the old page stays on screen and the error appears in the overlay.

## What resets it

Some edits reset a single signal or element; others trigger a full page reload.

- **Signal name or type changes.** Renaming a signal or changing its type resets it to its initial value.
- **Moved views or inputs.** Moving a child view to another position (or changing its `<For>` key) resets its signals. Moving an input without an `id` loses its focus, selection, and typed text.
- **Non-view exports.** Editing a module that exports something other than views reloads the page if the import chain reaches the entry module without passing through a views-only module.
- **Static pages.** Pages below `pages/` are rendered on demand by the server and reload when edited. Islands in them refresh in place.
- **Failed updates or missed builds.** If fetching or applying an update fails, or if the browser reconnects after missing a build, the client reloads the page.

## Limits

- **Views-only boundaries.** Hot refresh stops at modules whose exports are all views; changes to shared non-view modules that reach the entry module cause a full reload.
- **Repeated names.** Signals with the same name in one view are told apart by their order.
- **Reconnect backoff.** If the connection to the dev server drops, the browser client reconnects with growing delays up to 2 seconds.
- **Dev only.** Hot-refresh hooks are emitted only by `bls dev`; `bls build` output is byte-for-byte unchanged and carries no hot-refresh cost.

## How it works

`bls dev` starts a local Bun server and a long-lived `bls` compiler process that keeps its cache in memory and talks to the server over stdin and stdout. On each edit, the compiler writes only changed files into `.bls/dev/out`, wrapping views and signals with hooks from `runtime/hot.js`. The server bumps a version number on each changed module and its importers up to the nearest views-only module, then notifies the browser over Server-Sent Events at `/@bls/events`. The browser client at `/@bls/client.js` imports the versioned modules and calls `apply` once, remaking changed views in place while restoring matching signals and input state. If an edit reaches the entry module without a views-only boundary, touches a static page, or fails to apply, the client reloads the page instead.
