#!/usr/bin/env bash
# Builds `bls` per platform and packs the thin `bloodscript` npm launcher plus optional per-platform packages into out/npm.
set -euo pipefail
cd "$(cd "$(dirname "$0")/.." && pwd)"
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

hash="$(scripts/source-hash.sh)"
ver="$(node -p 'require("./npm/package.json").version')"
printf 'namespace cli\n\npub const SOURCE_HASH: str = "%s"\n' "$hash" > cli/build_info.blood
rm -rf out/npm; mkdir -p out/npm/package

built_slugs=()
for pair in darwin-arm64:aarch64-apple-darwin:darwin:arm64 darwin-x64:x86_64-apple-darwin:darwin:x64 linux-arm64:aarch64-unknown-linux-musl:linux:arm64 linux-x64:x86_64-unknown-linux-musl:linux:x64; do
  IFS=: read -r slug target os cpu <<< "$pair"
  built_slugs+=("$slug")
  pkgdir="out/npm/$slug"
  mkdir -p "$pkgdir/bin"
  blood build cli.main --release --target "$target" -o "$pkgdir/bin/bls"
  cat > "$pkgdir/package.json" <<EOF
{
  "name": "@bloodscript/$slug",
  "version": "$ver",
  "description": "BloodScript ($slug native binary)",
  "license": "MIT",
  "os": ["$os"],
  "cpu": ["$cpu"],
  "files": ["bin"]
}
EOF
  cp LICENSE "$pkgdir/"
  npm pack "./$pkgdir" --pack-destination out/npm
done

cp npm/package.json npm/bls.js README.md LICENSE out/npm/package/
VER="$ver" BUILT_SLUGS="${built_slugs[*]}" node -e '
  const fs = require("node:fs");
  const v = process.env.VER;
  const slugs = (process.env.BUILT_SLUGS || "").split(/\s+/).filter(Boolean);
  if (slugs.length === 0) throw new Error("No platform packages were built");
  const builtPkgs = new Set(slugs.map((slug) => "@bloodscript/" + slug));
  const pkgPath = "out/npm/package/package.json";
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  pkg.version = v;
  const alignedDeps = {};
  for (const k of Object.keys(pkg.optionalDependencies || {})) {
    if (builtPkgs.has(k)) alignedDeps[k] = v;
  }
  for (const k of builtPkgs) {
    if (!(k in alignedDeps)) alignedDeps[k] = v;
  }
  pkg.optionalDependencies = alignedDeps;
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
'
want="bls $ver $hash"
host_slug="$(node -p 'process.platform + "-" + process.arch')"
got="$("out/npm/$host_slug/bin/bls" --version)"
[ "$want" = "$got" ] || { echo "the package is $want, but the program says $got" >&2; exit 1; }
npm pack ./out/npm/package --pack-destination out/npm
