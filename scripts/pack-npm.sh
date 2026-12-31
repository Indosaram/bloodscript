#!/usr/bin/env bash
# Builds `bls` for macOS arm64 and Linux on a Mac, takes a ready out/bls.exe for Windows x64, and packs the npm package into out/npm. Publish it with `npm publish out/npm/*.tgz`.
# Linking for Linux needs `brew install lld@22`.
set -euo pipefail
cd "$(cd "$(dirname "$0")/.." && pwd)"
hash="$(scripts/source-hash.sh)"
[ -f out/bls.exe ] || { echo "missing out/bls.exe; run scripts/remote.sh build first" >&2; exit 1; }
LC_ALL=C grep -aFq -- "$hash" out/bls.exe || { echo "stale out/bls.exe: does not contain source hash $hash; run scripts/remote.sh build first" >&2; exit 1; }
alpine="https://dl-cdn.alpinelinux.org/alpine/v3.22/main"
work="$(mktemp -d)"; cp cli/build_info.blood "$work/build_info"
trap 'cp "$work/build_info" cli/build_info.blood; rm -rf "$work"' EXIT

# What a static Linux program links with. The Linux libraries come from Alpine.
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
rm -rf out/npm; mkdir -p out/npm/package/bin
for pair in darwin-arm64:aarch64-apple-darwin linux-arm64:aarch64-unknown-linux-musl linux-x64:x86_64-unknown-linux-musl; do
  blood build cli.main --release --target "${pair#*:}" -o "out/npm/package/bin/bls-${pair%%:*}"
done
cp out/bls.exe out/npm/package/bin/bls-win32-x64.exe
cp npm/package.json npm/bls.js README.md LICENSE out/npm/package/
want="bls $(node -p 'require("./npm/package.json").version') $hash"; got="$(node out/npm/package/bls.js --version)"
[ "$want" = "$got" ] || { echo "the package is $want, but the program says $got" >&2; exit 1; }
npm pack ./out/npm/package --pack-destination out/npm
