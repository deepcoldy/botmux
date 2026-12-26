#!/bin/sh
# Build a Linux release binary inside the oldest supported glibc runtime.
#
# Bun and optional native canvas bindings are built against the builder's libc,
# so keep the explicit manylinux_2_28 environment and smoke the complete binary
# there. herdr-core needs no native compilation: its official Linux release is
# fully static and is embedded only after exact SHA256 verification.
set -eu

target="${1:-}"
out="${2:-}"
version="${3:-}"
usage() {
  echo "usage: $0 bun-linux-{x64|arm64} <output> <version> [--experimental-code-splitting] [--experimental-native-status-relay]" >&2
  exit 2
}
[ -n "$target" ] && [ -n "$out" ] && [ -n "$version" ] || usage
shift 3
code_splitting=0
relay=
for option in "$@"; do
  case "$option" in
    --experimental-code-splitting)
      [ "$code_splitting" = 0 ] || usage
      code_splitting=1
      ;;
    --experimental-native-status-relay)
      [ -z "$relay" ] || usage
      relay="$option"
      ;;
    *) usage ;;
  esac
done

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
  -e CODE_SPLITTING="$code_splitting" \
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
    node scripts/ci-net-retry.mjs npm install -g bun@1.5.0 --loglevel=error
    bun --version

    # Stamp only after the frozen install, mirroring release. No dependency
    # lifecycle script or native PTY toolchain is required; herdr-core is static.
    node scripts/ci-net-retry.mjs bun install --frozen-lockfile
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

    mkdir -p dist-bin
    build_args=(--target "$BUILD_TARGET" --out "dist-bin/$OUTPUT_NAME")
    if [ "$CODE_SPLITTING" = 1 ]; then
      build_args+=(--experimental-code-splitting)
    fi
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
      build_args+=(--experimental-native-status-relay "$helper")
    fi
    bun scripts/build-bun-binary.mjs "${build_args[@]}"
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
      bun scripts/fenced-run.ts -- bun scripts/smoke-native-status-relay.mjs "dist-bin/$OUTPUT_NAME" "$relay_sha"
      bun scripts/fenced-run.ts -- python3 scripts/smoke-native-status-relay-late-hup.py "dist-bin/$OUTPUT_NAME"
    fi
    cp "dist-bin/$OUTPUT_NAME" "/out/$OUTPUT_NAME"
    chown "$HOST_UID:$HOST_GID" "/out/$OUTPUT_NAME" 2>/dev/null || true
  '

echo "built $out_abs on glibc 2.28"
