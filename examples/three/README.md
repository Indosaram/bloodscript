# BloodScript + Three.js

Minimal interactive 3D example combining BloodScript signals/views with `three` and `three/addons/controls/OrbitControls.js`.

## Run

```bash
bun install
bls dev
```

Or build for production (browser bundle + SSR module):

```bash
bls build
bls serve
```

## What this demonstrates

- **Bare npm imports in `bls dev`**: `three` and `three/addons/controls/OrbitControls.js` are pre-bundled together with shared chunks (`/@bls/deps/...`), so both share a single `THREE` runtime instance under strict CSP.
- **SSR safety**: `scene.js` is only referenced from `ref` and `effect`, so `bls build` strips the browser-only `extern` import from `out/modules/app.js` and `out/app.server.js` renders the `<canvas>` shell without touching `window` or WebGL.
- **Untracked `ref` mount + `on_cleanup`**: updating `speed`, `wireframe`, or `color` updates the live Three.js mesh through `effect` without re-running `ref` or recreating the `WebGLRenderer`.
