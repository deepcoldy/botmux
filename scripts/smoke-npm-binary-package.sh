#!/bin/sh
# Run the compiled smoke from a locally packed platform package, isolated from
# build outputs such as linked chunk source maps. This never publishes a package.
set -eu

if [ "$#" -ne 3 ]; then
  echo "usage: $0 <platform-package.json> <compiled-binary> <version>" >&2
  exit 2
fi
manifest="$1"
binary="$2"
version="$3"
scripts_dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
scratch="$(mktemp -d "${TMPDIR:-/tmp}/botmux-npm-binary.XXXXXX")"
trap 'rm -rf -- "$scratch"' EXIT
trap 'exit 1' HUP INT TERM
stage="$scratch/stage"
unpacked="$scratch/unpacked"
mkdir -p "$stage" "$unpacked"

cp "$manifest" "$stage/package.json"
install -m 755 "$binary" "$stage/botmux"
npm version "$version" --no-git-tag-version --allow-same-version --ignore-scripts --prefix "$stage"
archive="$(npm pack "$stage" --pack-destination "$scratch" --ignore-scripts --silent)"
tar -xzf "$scratch/$archive" -C "$unpacked"

packaged_binary="$unpacked/package/botmux"
test -x "$packaged_binary"
cmp "$binary" "$packaged_binary"
node "$scripts_dir/smoke-bun-binary.mjs" "$packaged_binary"
