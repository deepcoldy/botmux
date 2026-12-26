#!/usr/bin/env bash
set -euo pipefail

# Prepare `botmux-darwin-arm64` and `botmux-darwin-x64` for the native macOS
# desktop build during a manual `workflow_dispatch` refresh of an existing
# Release.
#
# TRUST BOUNDARY (review finding): the workflow checks out the EXACT pinned
# release tag (see the `desktop` job checkout `ref`), and the job has already
# run `bun install --frozen-lockfile` and stamped package.json with the tag
# version. We therefore compile both CLI binaries FROM THAT TAG SOURCE. The
# subsequent release script Developer-ID signs and notarizes these bytes.
#
# We deliberately do NOT reuse the `botmux-darwin-*` attachments already on the
# GitHub Release as signing input: Release assets are mutable by anyone with
# asset-write access, and a matching `.sha256` plus a structurally valid
# `codesign --verify --strict` (ad-hoc signatures pass) does not authenticate the
# signing authority or the source. Reusing them would let a replaced asset be
# re-signed with the protected Developer ID identity and notarized. The normal
# tag-push path is unaffected: it downloads the signed artifact produced by the
# trusted `sign-darwin-binaries` job in the same run.
#
# Tags that predate the native Swift pipeline do not contain this script or
# `scripts/release-native-macos-desktop.sh`; release.yml guards that before
# invoking this file and fails with an actionable message.

DIST_DIR="${1:-dist-bin}"

mkdir -p "$DIST_DIR"

# Generated source/data modules and the typecheck/build gate must exist before
# the single-file compile, matching the `bun-binary-darwin` CI leg.
NODE_OPTIONS=--max-old-space-size=6144 bun run build

host_arch="$(node -p 'process.arch')"
for arch in arm64 x64; do
  # Loop keys are the Bun/asset arch names (arm64/x64); `lipo -archs` reports
  # the Mach-O arch (arm64 / x86_64). Keep this mapping identical to
  # .github/workflows/ci.yml (the x64:x86_64 verify loop) and
  # scripts/build-native-desktop.mjs ARCH_CONFIGS.machoArch — comparing the
  # raw loop key against lipo output wrongly refuses the correct x64 build.
  case "$arch" in
    arm64) macho_arch="arm64" ;;
    x64)   macho_arch="x86_64" ;;
    *) echo "REFUSING: unsupported arch $arch"; exit 1 ;;
  esac
  out="$DIST_DIR/botmux-darwin-$arch"
  echo "▶ building botmux-darwin-$arch from the pinned tag source"
  if [ "$arch" = "$host_arch" ]; then
    # Keep the native invocation free of empty-array expansion: macOS's Bash
    # 3.2 rejects an empty array under this script's nounset setting.
    bun scripts/build-bun-binary.mjs --target "bun-darwin-$arch" --out "$out"
  else
    # Match the normal tag-push builder: Bun 1.5 AOT only supports the native
    # OS/arch, so the other darwin target must use the legacy JIT runtime.
    bun scripts/build-bun-binary.mjs --target "bun-darwin-$arch" --out "$out" --no-aot
  fi
  chmod +x "$out"
  got="$(lipo -archs "$out" | tr -d '[:space:]')"
  [ "$got" = "$macho_arch" ] || {
    echo "REFUSING: $out has Mach-O arch \"$got\", expected \"$macho_arch\"" >&2
    exit 1
  }
  echo "✓ $out ($got)"
done

echo "Built both darwin CLI binaries from the pinned release tag source in $DIST_DIR"
