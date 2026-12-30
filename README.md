# BloodScript

An independent web language whose compiler, `bs`, is written in [Blood](https://github.com/anomalyco/blood). Early development.

```
bs new demo && cd demo
bs check
bs build
node out/main.js
```

[examples/web-app](examples/web-app) is a whole application: a streamed page, a form, a dialog, arithmetic in WebAssembly, and a server for Node and Bun. Run it with `bs build && node out/main.js` in that directory.

[examples/site](examples/site) is a static site: `bs build` turns every file below `pages/` into HTML, one page per recipe, and only the parts inside `<Island>` get JavaScript. Put `out/site` on any static host.

`.bs` files hold code and `.bsx` files hold pages. Building a page needs [Bun](https://bun.sh). See [docs/semantics.md](docs/semantics.md) for the language and [docs/js-abi.md](docs/js-abi.md) for what the compiler writes.
