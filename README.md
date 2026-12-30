# BloodScript

An independent web language whose compiler, `bs`, is written in [Blood](https://github.com/anomalyco/blood). Early development.

```
bs new demo && cd demo
bs check
bs build
node out/main.js
```

`.bs` files hold code and `.bsx` files hold pages. Building a page needs [Bun](https://bun.sh). See [docs/semantics.md](docs/semantics.md) for the language and [docs/js-abi.md](docs/js-abi.md) for what the compiler writes.
