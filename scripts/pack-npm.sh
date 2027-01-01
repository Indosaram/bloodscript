#!/usr/bin/env bash
# Builds `bls` for macOS and Linux on a Mac, takes a ready out/bls.exe for Windows x64, and packs into out/npm the package `bloodscript` and one package for each platform with its program.
# Publish the platforms first: `for p in out/npm/bloodscript-*-*-*.tgz out/npm/bloodscript-[0-9]*.tgz; do npm publish "$p" --access public; done`.
# Linking for Linux needs `brew install lld@22`.
set -euo pipefail
cd "$(cd "$(dirname "$0")/.." && pwd)"
hash="$(scripts/source-hash.sh)"
[ -f out/bls.exe ] || { echo "missing out/bls.exe; run scripts/remote.sh build first" >&2; exit 1; }
LC_ALL=C grep -aFq -- "$hash" out/bls.exe || { echo "stale out/bls.exe: does not contain source hash $hash; run scripts/remote.sh build first" >&2; exit 1; }
alpine="https://dl-cdn.alpinelinux.org/alpine/v3.22/main"
work="$(mktemp -d)"; cp cli/build_info.blood "$work/build_info"
trap 'cp "$work/build_info" cli/build_info.blood; rm -rf "$work"' EXIT

library() { # ARCH FILE SHA256
  curl -fsSL --retry 3 -o "$work/apk" "$alpine/$1/$2"
  echo "$3  $work/apk" | shasum -a 256 -c - >/dev/null
  mkdir -p "$work/$1" "$work/sysroot/usr/lib/$1-linux-musl"
  tar xzf "$work/apk" -C "$work/$1" 2>/dev/null
}
library x86_64 musl-dev-1.2.5-r14.apk b646efcd0ae59577bdb427893429645cb71b745f411fd2f4190ffcd09b313e8d
library x86_64 gcc-14.2.0-r6.apk 4fd10bd05784f596e5ff0adc724a94b71380fac0ac276bd257dd861e8b5822e6
library aarch64 musl-dev-1.2.5-r14.apk 05893b5ee0b24b77997a8e57e653d3215b3c466d2fda77dc4f7240dd0b102015
library aarch64 gcc-14.2.0-r6.apk 0224b985a055ef90324dee9a65c5683f28499f0798db23cae90b40ebba620772
for arch in x86_64 aarch64; do
  find "$work/$arch/usr/lib" \( -name '*.a' -o -name '*.o' \) -exec cp {} "$work/sysroot/usr/lib/$arch-linux-musl/" \;
done
export BLOOD_MUSL_SYSROOT="$work/sysroot"

printf 'namespace cli\n\npub const SOURCE_HASH: str = "%s"\n' "$hash" > cli/build_info.blood
# Laid out as npm installs them, so that the launcher can be tried.
modules=out/npm/node_modules
rm -rf out/npm; mkdir -p "$modules/bloodscript"
platforms=(darwin-arm64 darwin-x64 linux-arm64 linux-x64 win32-x64)
built_platforms=()
for platform in "${platforms[@]}"; do
  dir="$modules/@bloodscript/$platform"; mkdir -p "$dir/bin"
  case "$platform" in
    darwin-arm64) target=aarch64-apple-darwin ;;
    darwin-x64) target=x86_64-apple-darwin ;;
    linux-arm64) target=aarch64-unknown-linux-musl ;;
    linux-x64) target=x86_64-unknown-linux-musl ;;
    win32-x64) target= ;;
  esac
  if [ -n "$target" ]; then blood build cli.main --release --target "$target" -o "$dir/bin/bls"; else cp out/bls.exe "$dir/bin/bls.exe"; chmod +x "$dir/bin/bls.exe"; fi
  cp LICENSE "$dir/"
  built_platforms+=("$platform")
done
cp npm/bls.js README.md LICENSE "$modules/bloodscript/"
mkdir -p "$modules/bloodscript/docs"
cp docs/*.md "$modules/bloodscript/docs/"
node - "$modules" "${built_platforms[@]}" <<'JS'
const { readFileSync, writeFileSync } = require("node:fs");
const [modules, ...platforms] = process.argv.slice(2), main = require("./npm/package.json");
if (platforms.length === 0) throw new Error("No platform packages were built");
const readmePath = `${modules}/bloodscript/README.md`;
const rawBase = "https://raw.githubusercontent.com/Indosaram/bloodscript/main/";
const blobBase = "https://github.com/Indosaram/bloodscript/blob/main/";
const treeBase = "https://github.com/Indosaram/bloodscript/tree/main/";
let readme = readFileSync(readmePath, "utf8");
readme = readme.replace(/!\[([^\]]*)\]\((?:\.\/)?(docs\/[^)\s]+)\)/g, (_, alt, path) => {
  return `![${alt}](${rawBase}${path})`;
});
readme = readme.replace(/(?<!!)\[([^\]]+)\]\((?:\.\/)?((?:docs|examples|site)(?:\/[^)\s]*)?)\)/g, (_, text, path) => {
  const clean = path.split(/[?#]/)[0];
  const isDir = clean.endsWith("/") || !/\.[a-z0-9]+$/i.test(clean.split("/").pop());
  return `[${text}](${isDir ? treeBase : blobBase}${path})`;
});
const leftover = readme.match(/\]\((?:\.\/)?(?:docs|examples|site)(?:\/[^)\s]*)?\)/g);
if (leftover) {
  throw new Error(`Relative links remain in packaged README.md: ${leftover.join(", ")}`);
}
writeFileSync(readmePath, readme);
const write = (p) => writeFileSync(`${modules}/${p.name}/package.json`, JSON.stringify(p, null, 2) + "\n");
const { version, license, homepage, repository, bugs } = main;
const builtPkgs = new Set();
for (const platform of platforms) {
  const [os, cpu] = platform.split("-");
  const name = "@bloodscript/" + platform;
  builtPkgs.add(name);
  write({ name, version, description: `The bls program of bloodscript for ${platform}`, license, homepage, repository, bugs, files: ["bin"], os: [os], cpu: [cpu] });
}
const alignedDeps = {};
for (const k of Object.keys(main.optionalDependencies || {})) {
  if (builtPkgs.has(k)) alignedDeps[k] = version;
}
for (const k of builtPkgs) {
  if (!(k in alignedDeps)) alignedDeps[k] = version;
}
write({ ...main, optionalDependencies: alignedDeps });
JS
want="bls $(node -p 'require("./npm/package.json").version') $hash"; got="$(node "$modules/bloodscript/bls.js" --version)"
[ "$want" = "$got" ] || { echo "the package is $want, but the program says $got" >&2; exit 1; }
for dir in "$modules"/@bloodscript/* "$modules/bloodscript"; do npm pack "./$dir" --pack-destination out/npm; done
