# Development server and hot refresh

`bls dev` runs your app locally and updates views in place as you edit. <!-- check --> `bls serve` serves a finished build without compiling. <!-- check --> Both commands need [Bun](https://bun.sh). <!-- check -->

## `bls dev`

```
bls dev [FILE] [--port N] [--host H]
```

`bls dev` compiles your project into `.bls/dev/out`, starts a local server, and watches every source file the compiler reads. <!-- check --> It serves the page at `/`, compiled code under `/modules/` and `/runtime/`, and static files from `public/` at `/`. <!-- check --> Every response uses `cache-control: no-cache` and an `etag`. <!-- check -->

When a build fails, the previous output in `.bls/dev/out` stays untouched. <!-- check --> Compile errors and errors thrown while updating a view appear in an in-page overlay. <!-- check --> Press `Escape` to close the overlay; it also disappears on the next good build. <!-- check -->

Press `Ctrl+C` to stop the server and the compiler process together. <!-- check --> Nothing is left running in the background, even if the parent process is killed. <!-- check -->

## `bls serve`

```
bls serve [DIR] [--port N] [--host H]
```

`bls serve` starts a local server for a finished build without running the compiler. <!-- check --> By default it serves the `out` directory. <!-- check --> Press `Ctrl+C` to stop it. <!-- check -->

## Options

| Option | Command | Default | Meaning |
| --- | --- | --- | --- |
| `FILE` | `bls dev` | — | Optional entry file to compile and serve. <!-- check --> |
| `DIR` | `bls serve` | `out` | Build directory to serve. <!-- check --> |
| `--port N` | both | `5173` (`dev`), `4173` (`serve`) | Port to listen on. <!-- check --> If omitted and the default port is taken, the server picks the next free port. <!-- check --> |
| `--host H` | both | `127.0.0.1` | Host address to bind to. <!-- check --> |

## What hot refresh keeps

When you edit a view, `bls dev` remakes the changed view in place instead of reloading the page. <!-- check -->

- **Signal values.** A signal keeps its value when its name and type stay the same. <!-- check -->
- **Child views.** Signals inside views below a refreshed view are kept too, matched by view and position, or by key inside `<For>`. <!-- check -->
- **Input state.** Focus, text selection, scroll position, and typed text stay when the element remains in the same place. <!-- check -->
- **The working page on error.** If the new version of a view throws while rendering, the old page stays on screen and the error appears in the overlay. <!-- check -->

## What resets it

Some edits reset a single signal or element; others trigger a full page reload. <!-- check -->

- **Signal name or type changes.** Renaming a signal or changing its type resets it to its initial value. <!-- check -->
- **Moved views or inputs.** Moving a child view to another position (or changing its `<For>` key) resets its signals, and moving an input loses its focus, selection, scroll position, and typed text. <!-- check -->
- **Non-view exports.** Editing a module that exports something other than views reloads the page if the import chain reaches the entry module without passing through a views-only module. <!-- check -->
- **Static pages.** Pages under `pages/*.blsx` are rendered on demand by the server and reload the page when edited. <!-- check -->
- **Failed updates or missed builds.** If fetching or applying an update fails, or if the browser reconnects after missing a build, the client reloads the page. <!-- check -->

## Limits

- **Static page islands.** Static pages under `pages/*.blsx` always do a full reload on change; islands do not hot refresh yet. <!-- check -->
- **Views-only boundaries.** Hot refresh stops at modules whose exports are all views; changes to shared non-view modules that reach the entry module cause a full reload. <!-- check -->
- **Type-text matching.** Signal preservation checks the signal's name and its type as text; repeated signal names in one view are distinguished in order (`#2`, `#3`). <!-- check -->
- **Reconnect backoff.** If the connection to the dev server drops, the browser client reconnects with growing delays up to 2 seconds. <!-- check -->
- **Dev only.** Hot-refresh hooks are emitted only by `bls dev`; `bls build` output is byte-for-byte unchanged and carries no hot-refresh cost. <!-- check -->

## How it works

`bls dev` starts a local Bun server and a long-lived `bls` compiler process that keeps its cache in memory and talks to the server over stdin and stdout. <!-- check --> On each edit, the compiler writes only changed files into `.bls/dev/out`, wrapping views and signals with hooks from `runtime/hot.js`. <!-- check --> The server bumps a version number on each changed module and its importers up to the nearest views-only module, then notifies the browser over Server-Sent Events at `/@bls/events`. <!-- check --> The browser client at `/@bls/client.js` imports the versioned modules and calls `apply` once, remaking changed views in place while restoring matching signals and input state. <!-- check --> If an edit reaches the entry module without a views-only boundary, touches a static page, or fails to apply, the client reloads the page instead. <!-- check -->
