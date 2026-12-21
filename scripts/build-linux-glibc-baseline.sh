#!/bin/sh
# Build a Linux release binary inside the oldest supported glibc runtime.
#
# pty.node is compiled from source (npm_config_build_from_source below) against the
# BUILDER's libc. Building on ubuntu-latest silently raised the shipped binary's
# floor to GLIBC_2.34. Node 22 itself supports glibc 2.28, so keep that as
# Botmux's explicit Linux floor and smoke the complete binary inside the same
# manylinux_2_28 environment before it can become a release artifact.
set -eu

target="${1:-}"
out="${2:-}"
version="${3:-}"
relay="${4:-}"
[ "$#" -le 4 ] && [ -n "$target" ] && [ -n "$out" ] && [ -n "$version" ] &&
  { [ -z "$relay" ] || [ "$relay" = --experimental-native-status-relay ]; } || {
  echo "usage: $0 bun-linux-{x64|arm64} <output> <version> [--experimental-native-status-relay]" >&2
  exit 2
}

case "$target" in
  bun-linux-x64)
    image="quay.io/pypa/manylinux_2_28_x86_64:latest"
    node_arch="x64"
    expected_uname="x86_64"
    ;;
  bun-linux-arm64)
    image="quay.io/pypa/manylinux_2_28_aarch64:latest"
    node_arch="arm64"
    expected_uname="aarch64"
    ;;
  *)
    echo "unsupported target: $target" >&2
    exit 2
    ;;
esac

command -v docker >/dev/null 2>&1 || {
  echo "docker is required for the glibc 2.28 release build" >&2
  exit 1
}

repo_root="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
case "$out" in
  /*) out_abs="$out" ;;
  *) out_abs="$repo_root/$out" ;;
esac
out_dir="$(dirname -- "$out_abs")"
out_name="$(basename -- "$out_abs")"
mkdir -p "$out_dir"

docker run --rm \
  -v "$repo_root:/src:ro" \
  -v "$out_dir:/out" \
  -e BUILD_TARGET="$target" \
  -e BUILD_VERSION="$version" \
  -e OUTPUT_NAME="$out_name" \
  -e EXPERIMENTAL_NATIVE_RELAY="$relay" \
  -e BOTMUX_MIXED_SMOKE \
  -e NODE_ARCH="$node_arch" \
  -e EXPECTED_UNAME="$expected_uname" \
  -e HOST_UID="$(id -u)" \
  -e HOST_GID="$(id -g)" \
  "$image" /bin/bash -euo pipefail -c '
    [ "$(uname -m)" = "$EXPECTED_UNAME" ] || {
      echo "runner/image architecture mismatch: expected $EXPECTED_UNAME, got $(uname -m)" >&2
      exit 1
    }
    getconf GNU_LIBC_VERSION | grep -qx "glibc 2.28" || {
      echo "REFUSING: build container is not glibc 2.28" >&2
      getconf GNU_LIBC_VERSION >&2
      exit 1
    }

    work=/tmp/botmux-build
    mkdir -p "$work"
    tar -C /src --exclude=.git --exclude=node_modules --exclude=dist --exclude=dist-bin -cf - . \
      | tar -C "$work" -xf -
    cd "$work"
    rm -rf node_modules dist dist-bin

    node_version=22.22.3
    node_url="https://nodejs.org/dist/v${node_version}/node-v${node_version}-linux-${NODE_ARCH}.tar.xz"
    for attempt in 1 2 3 4 5; do
      curl -fsSL "$node_url" -o /tmp/node.tar.xz && break
      [ "$attempt" -lt 5 ] || {
        echo "failed to download Node.js after $attempt attempts" >&2
        exit 1
      }
      echo "Node.js download failed (attempt $attempt/5); retrying in 2s..." >&2
      sleep 2
    done
    mkdir -p /opt/node
    tar -xJf /tmp/node.tar.xz -C /opt/node --strip-components=1
    export PATH="/opt/node/bin:$PATH"
    node --version
    # The Node distribution already includes matching headers. Reuse them so
    # node-gyp does not download them again through its HTTP client at install.
    test -f /opt/node/include/node/node.h
    test -f /opt/node/include/node/config.gypi
    export npm_config_nodedir=/opt/node
    node scripts/ci-net-retry.mjs npm install -g bun@1.5.0 --loglevel=error
    bun --version

    # Compiles node-pty on glibc 2.28; trustedDependencies makes this lifecycle
    # script run under Bun. Since 1.2.0-beta.15 node-pty ships linux prebuilds and
    # would skip node-gyp; build_from_source makes its install script delete them
    # and compile, so the floor check below inspects what we built. It only takes
    # effect when node-pty is actually (re)installed — a clean checkout in CI.
    # Stamp only after the frozen install, mirroring release.
    npm_config_build_from_source=true node scripts/ci-net-retry.mjs bun install --frozen-lockfile
    npm version "$BUILD_VERSION" --no-git-tag-version --allow-same-version
    bun run build

    check_glibc_floor() {
      local native=$1 highest
      highest="$(readelf --version-info "$native" | grep -o "GLIBC_[0-9.]*" | sort -Vu | tail -1)"
      [ -n "$highest" ] || { echo "no GLIBC symbol version found in $native" >&2; exit 1; }
      [ "$(printf "%s\n" "$highest" GLIBC_2.28 | sort -V | tail -1)" = GLIBC_2.28 ] || {
        echo "REFUSING: $native requires $highest (maximum supported is GLIBC_2.28)" >&2
        exit 1
      }
      echo "$native glibc floor OK: highest required symbol is $highest"
    }

    native=node_modules/node-pty/build/Release/pty.node
    test -f "$native" || { echo "node-pty native missing: $native" >&2; exit 1; }
    check_glibc_floor "$native"

    mkdir -p dist-bin
    relay_args=()
    if [ "$EXPERIMENTAL_NATIVE_RELAY" = --experimental-native-status-relay ]; then
      helper="$work/dist-bin/botmux-program-status-relay"
      cc -std=c11 -O2 -Wall -Wextra -Werror native/program-status-relay.c -o "$helper" -lutil
      check_glibc_floor "$helper"
      # The standard builder checks ELF class/architecture. Verify the dynamic
      # interpreter as well because execve can succeed before ld.so fails.
      case "$EXPECTED_UNAME" in
        x86_64) interpreter=/lib64/ld-linux-x86-64.so.2 ;;
        aarch64) interpreter=/lib/ld-linux-aarch64.so.1 ;;
      esac
      readelf --program-headers --wide "$helper" | grep -F "[Requesting program interpreter: $interpreter]"
      readelf --dynamic "$helper" | grep NEEDED
      relay_sha="$(sha256sum "$helper" | cut -d" " -f1)"
      relay_args=(--experimental-native-status-relay "$helper")
    fi
    bun scripts/build-bun-binary.mjs --target "$BUILD_TARGET" --out "dist-bin/$OUTPUT_NAME" "${relay_args[@]}"
    node scripts/smoke-bun-binary.mjs "dist-bin/$OUTPUT_NAME"
    if [ "${BOTMUX_MIXED_SMOKE:-}" = 1 ]; then
      # PR-only cross-mode regression: the JIT comparison is never copied to
      # /out or shipped. Exercise both crash restart and supervisor recovery
      # after in-place JIT↔AOT replacement, for all/system plugin env policies.
      bun scripts/build-bun-binary.mjs --no-aot --target "$BUILD_TARGET" \
        --out "dist-bin/${OUTPUT_NAME}-jit"
      node scripts/smoke-bun-mixed-runtime.mjs \
        "dist-bin/${OUTPUT_NAME}-jit" "dist-bin/$OUTPUT_NAME"
    fi
    if [ "$EXPERIMENTAL_NATIVE_RELAY" = --experimental-native-status-relay ]; then
      # Prove the binary can execute the embedded image after removing the
      # loose helper in the build directory.
      rm "$helper"
      bun scripts/fenced-run.ts -- node scripts/smoke-native-status-relay.mjs "dist-bin/$OUTPUT_NAME" "$relay_sha"
      bun scripts/fenced-run.ts -- python3 scripts/smoke-native-status-relay-late-hup.py "dist-bin/$OUTPUT_NAME"
    fi
    cp "dist-bin/$OUTPUT_NAME" "/out/$OUTPUT_NAME"
    chown "$HOST_UID:$HOST_GID" "/out/$OUTPUT_NAME" 2>/dev/null || true
  '

echo "built $out_abs on glibc 2.28"
