#!/usr/bin/env bash
set -euo pipefail

# Prepare `botmux-darwin-arm64` and `botmux-darwin-x64` for the native macOS
# desktop build during a manual `workflow_dispatch` refresh.
#
# Prefers reusing the exact CLI binaries already attached to the existing GitHub
# Release (verifying SHA-256 checksums and strict Mach-O signatures), avoiding a
# redundant full TypeScript build and two Bun compiles on macos-15. Falls back
# to compiling locally only when an older Release lacks those assets.

RELEASE_TAG="${1:?release tag required (e.g. v3.60.0)}"
DIST_DIR="${2:-dist-bin}"

mkdir -p "$DIST_DIR"

try_reuse_release_binaries() {
  local tmp_dir
  tmp_dir="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/botmux-release-cli.XXXXXX")"
  trap 'rm -rf "$tmp_dir"' RETURN

  if ! gh release download "$RELEASE_TAG" \
    --pattern 'botmux-darwin-*' \
    --dir "$tmp_dir" \
    --repo "$GITHUB_REPOSITORY" 2>/dev/null; then
    return 1
  fi

  local arch bin sha
  for arch in arm64 x64; do
    bin="$tmp_dir/botmux-darwin-$arch"
    sha="$bin.sha256"
    [ -s "$bin" ] || return 1
    [ -s "$sha" ] || return 1
  done

  (
    cd "$tmp_dir"
    shasum -a 256 -c botmux-darwin-arm64.sha256
    shasum -a 256 -c botmux-darwin-x64.sha256
  ) || return 1

  for arch in arm64 x64; do
    chmod +x "$tmp_dir/botmux-darwin-$arch"
    codesign --verify --strict --verbose=2 "$tmp_dir/botmux-darwin-$arch" || return 1
    cp "$tmp_dir/botmux-darwin-$arch" "$DIST_DIR/botmux-darwin-$arch"
    cp "$tmp_dir/botmux-darwin-$arch.sha256" "$DIST_DIR/botmux-darwin-$arch.sha256"
    chmod +x "$DIST_DIR/botmux-darwin-$arch"
  done

  echo "Reused verified darwin CLI binaries from release $RELEASE_TAG"
  return 0
}

if try_reuse_release_binaries; then
  exit 0
fi

echo "Release $RELEASE_TAG does not have verifiable darwin CLI binaries; building them locally"
NODE_OPTIONS=--max-old-space-size=6144 bun run build
for arch in arm64 x64; do
  bun scripts/build-bun-binary.mjs --target "bun-darwin-$arch" --out "$DIST_DIR/botmux-darwin-$arch"
  chmod +x "$DIST_DIR/botmux-darwin-$arch"
done
