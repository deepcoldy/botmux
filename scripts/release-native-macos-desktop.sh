#!/usr/bin/env bash
set -euo pipefail

# Build, Developer ID sign, notarize, staple, and verify the native Swift
# Botmux.app for both Apple Silicon (arm64) and Intel (x64).
#
# Reuses prebuilt CLI binaries from `$DIST_DIR/botmux-darwin-{arm64,x64}` so CI
# does not recompile the Bun single-file executables a second time, and enforces
# `--identifier com.botmux.cli` on Contents/Resources/bin/botmux so macOS TCC
# grants stay bound across runtime self-updates.

DIST_DIR="${1:-dist-bin}"
OUT_DIR="${2:-dist/native-desktop}"
VERSION="${BOTMUX_DESKTOP_VERSION:?BOTMUX_DESKTOP_VERSION is required}"
IDENTIFIER="${BOTMUX_CODESIGN_IDENTIFIER:-com.botmux.cli}"
CERT_LINK="${MAC_CSC_LINK:-}"
CERT_PASSWORD="${MAC_CSC_KEY_PASSWORD:-}"
API_KEY_P8="${APPLE_API_KEY_P8:-}"
API_KEY_ID="${APPLE_API_KEY_ID:-}"
API_ISSUER="${APPLE_API_ISSUER:-}"
RUNNER_TMP="${RUNNER_TEMP:-${TMPDIR:-/tmp}}"
KEYCHAIN_PATH="$RUNNER_TMP/botmux-desktop-signing.keychain-db"
CERT_PATH="$RUNNER_TMP/botmux-desktop-signing.p12"
AUTH_KEY_PATH="$RUNNER_TMP/AuthKey.p8"
KEYCHAIN_PASSWORD="$(openssl rand -hex 32)"

fail() {
  echo "botmux native macOS desktop release: $*" >&2
  exit 1
}

[ "$(uname -s)" = "Darwin" ] || fail "must run on macOS"
[ -n "$CERT_LINK" ] || fail "MAC_CSC_LINK is required"
[ -n "$CERT_PASSWORD" ] || fail "MAC_CSC_KEY_PASSWORD is required"
[ -n "$API_KEY_P8" ] || fail "APPLE_API_KEY_P8 is required"
[ -n "$API_KEY_ID" ] || fail "APPLE_API_KEY_ID is required"
[ -n "$API_ISSUER" ] || fail "APPLE_API_ISSUER is required"

for arch in arm64 x64; do
  [ -f "$DIST_DIR/botmux-darwin-$arch" ] || fail "missing CLI binary: $DIST_DIR/botmux-darwin-$arch"
  chmod +x "$DIST_DIR/botmux-darwin-$arch"
done

ORIGINAL_KEYCHAINS=()

cleanup() {
  if [ "${#ORIGINAL_KEYCHAINS[@]}" -gt 0 ]; then
    security list-keychain -d user -s "${ORIGINAL_KEYCHAINS[@]}" >/dev/null 2>&1 || true
  fi
  security delete-keychain "$KEYCHAIN_PATH" >/dev/null 2>&1 || true
  rm -f "$CERT_PATH" "$AUTH_KEY_PATH"
}
trap cleanup EXIT

case "$CERT_LINK" in
  file://*)
    cp "${CERT_LINK#file://}" "$CERT_PATH"
    ;;
  http://*|https://*)
    curl --fail --silent --show-error --location "$CERT_LINK" --output "$CERT_PATH"
    ;;
  *)
    if [ -f "$CERT_LINK" ]; then
      cp "$CERT_LINK" "$CERT_PATH"
    else
      printf '%s' "${CERT_LINK#*base64,}" | /usr/bin/base64 -D > "$CERT_PATH"
    fi
    ;;
esac
[ -s "$CERT_PATH" ] || fail "decoded signing certificate is empty"

case "$API_KEY_P8" in
  *"-----BEGIN"*)
    printf '%s' "$API_KEY_P8" > "$AUTH_KEY_PATH"
    ;;
  *)
    printf '%s' "$API_KEY_P8" | /usr/bin/base64 -D > "$AUTH_KEY_PATH"
    ;;
esac
chmod 600 "$AUTH_KEY_PATH"
[ -s "$AUTH_KEY_PATH" ] || fail "decoded App Store Connect API key is empty"

# Register the temporary keychain in the user search domain BEFORE importing,
# matching scripts/sign-macos-cli-binaries.sh (avoids errSecItemNotFound on
# headless CI runners).
security delete-keychain "$KEYCHAIN_PATH" >/dev/null 2>&1 || true
security create-keychain -p "$KEYCHAIN_PASSWORD" "$KEYCHAIN_PATH"
security set-keychain-settings -lut 21600 "$KEYCHAIN_PATH"
security unlock-keychain -p "$KEYCHAIN_PASSWORD" "$KEYCHAIN_PATH"

while IFS= read -r kc_entry; do
  kc_entry="${kc_entry#"${kc_entry%%[![:space:]]*}"}"
  kc_entry="${kc_entry#\"}"
  kc_entry="${kc_entry%\"}"
  [ -n "$kc_entry" ] && ORIGINAL_KEYCHAINS+=("$kc_entry")
done < <(security list-keychain -d user)
security list-keychain -d user -s "$KEYCHAIN_PATH"

security import "$CERT_PATH" \
  -k "$KEYCHAIN_PATH" \
  -P "$CERT_PASSWORD" \
  -T /usr/bin/codesign \
  -T /usr/bin/security
security set-key-partition-list \
  -S apple-tool:,apple:,codesign: \
  -s \
  -k "$KEYCHAIN_PASSWORD" \
  "$KEYCHAIN_PATH" >/dev/null

IDENTITY="$(
  security find-identity -v -p codesigning "$KEYCHAIN_PATH" \
    | awk '/"Developer ID Application:/ { print $2; exit }'
)"
[ -n "$IDENTITY" ] || fail "no Developer ID Application identity found"

notarize_file() {
  local target="$1"
  local out_json="$RUNNER_TMP/notary-$(basename "$target").json"
  echo "▶ Submitting for notarization: $target"
  set +e
  xcrun notarytool submit "$target" \
    --key "$AUTH_KEY_PATH" \
    --key-id "$API_KEY_ID" \
    --issuer "$API_ISSUER" \
    --wait \
    --output-format json > "$out_json"
  local rc=$?
  set -e

  local status sub_id
  status="$(node -e '
    const fs = require("fs");
    try { const j = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); process.stdout.write(String(j.status || "")); }
    catch { process.stdout.write(""); }
  ' "$out_json")"
  sub_id="$(node -e '
    const fs = require("fs");
    try { const j = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); process.stdout.write(String(j.id || "")); }
    catch { process.stdout.write(""); }
  ' "$out_json")"

  echo "Notarization result for $(basename "$target"): status=${status:-unknown} id=${sub_id:-unknown} rc=$rc"
  if [ "$rc" -ne 0 ] || [ "$status" != "Accepted" ]; then
    cat "$out_json" >&2 || true
    if [ -n "$sub_id" ]; then
      echo "Fetching Apple notarization log for $sub_id..." >&2
      xcrun notarytool log "$sub_id" \
        --key "$AUTH_KEY_PATH" \
        --key-id "$API_KEY_ID" \
        --issuer "$API_ISSUER" >&2 || true
    fi
    fail "notarization failed for $target (status=${status:-unknown})"
  fi
  rm -f "$out_json"
}

mkdir -p "$OUT_DIR"

# 1. Build and Developer ID sign both arm64 and x64 Botmux.app + initial .zip for notarization.
for arch in arm64 x64; do
  BOTMUX_MAC_SIGN_IDENTITY="$IDENTITY" \
  BOTMUX_MAC_SIGN_KEYCHAIN="$KEYCHAIN_PATH" \
  BOTMUX_CODESIGN_IDENTIFIER="$IDENTIFIER" \
  BOTMUX_DESKTOP_VERSION="$VERSION" \
    bun scripts/build-native-desktop.mjs \
      --arch "$arch" \
      --binary "$DIST_DIR/botmux-darwin-$arch" \
      --out-dir "$OUT_DIR" \
      --zip
done

# 2. Notarize both .app archives in parallel so wall-clock stays ~1x Apple wait.
notarize_file "$OUT_DIR/Botmux-${VERSION}-mac-arm64.zip" &
PID_ARM64=$!
notarize_file "$OUT_DIR/Botmux-${VERSION}-mac-x64.zip" &
PID_X64=$!
RC_ARM64=0; RC_X64=0
wait "$PID_ARM64" || RC_ARM64=$?
wait "$PID_X64" || RC_X64=$?
[ "$RC_ARM64" -eq 0 ] && [ "$RC_X64" -eq 0 ] || fail "app archive notarization failed (arm64=$RC_ARM64 x64=$RC_X64)"

# 3. Staple tickets onto Botmux.app, rebuild final .zip (now with stapled ticket)
#    and build drag-to-Applications .dmg, then Developer ID sign the .dmg files.
for arch in arm64 x64; do
  app_dir="$OUT_DIR/$arch/Botmux.app"
  dmg_path="$OUT_DIR/Botmux-${VERSION}-mac-${arch}.dmg"
  xcrun stapler staple "$app_dir"
  xcrun stapler validate "$app_dir"

  BOTMUX_DESKTOP_VERSION="$VERSION" \
    bun scripts/build-native-desktop.mjs \
      --arch "$arch" \
      --out-dir "$OUT_DIR" \
      --pack-existing \
      --zip \
      --dmg

  codesign --force --sign "$IDENTITY" --keychain "$KEYCHAIN_PATH" --timestamp "$dmg_path"
done

# 4. Notarize both DMGs in parallel, then staple and validate them.
notarize_file "$OUT_DIR/Botmux-${VERSION}-mac-arm64.dmg" &
PID_DMG_ARM64=$!
notarize_file "$OUT_DIR/Botmux-${VERSION}-mac-x64.dmg" &
PID_DMG_X64=$!
RC_DMG_ARM64=0; RC_DMG_X64=0
wait "$PID_DMG_ARM64" || RC_DMG_ARM64=$?
wait "$PID_DMG_X64" || RC_DMG_X64=$?
[ "$RC_DMG_ARM64" -eq 0 ] && [ "$RC_DMG_X64" -eq 0 ] || fail "DMG notarization failed (arm64=$RC_DMG_ARM64 x64=$RC_DMG_X64)"

EXPECTED_CLI_REQUIREMENT=""
for arch in arm64 x64; do
  app_dir="$OUT_DIR/$arch/Botmux.app"
  cli_bin="$app_dir/Contents/Resources/bin/botmux"
  dmg_path="$OUT_DIR/Botmux-${VERSION}-mac-${arch}.dmg"
  zip_path="$OUT_DIR/Botmux-${VERSION}-mac-${arch}.zip"

  xcrun stapler staple "$dmg_path"
  xcrun stapler validate "$dmg_path"

  codesign --verify --deep --strict --verbose=2 "$app_dir"
  spctl --assess --verbose --type exec "$app_dir"
  xcrun stapler validate "$app_dir"

  codesign --verify --strict --verbose=2 "$dmg_path"
  spctl --assess --verbose --type open --context context:primary-signature "$dmg_path"

  requirement="$(codesign -dr - "$cli_bin" 2>&1 | sed -n 's/^designated => //p')"
  [ -n "$requirement" ] || fail "embedded CLI in $app_dir has no designated requirement"
  case "$requirement" in
    *cdhash*) fail "embedded CLI in $app_dir still has a cdhash requirement" ;;
  esac
  if [ -z "$EXPECTED_CLI_REQUIREMENT" ]; then
    EXPECTED_CLI_REQUIREMENT="$requirement"
  elif [ "$requirement" != "$EXPECTED_CLI_REQUIREMENT" ]; then
    fail "embedded arm64 and x64 CLI designated requirements differ"
  fi

  [ -s "$dmg_path" ] || fail "missing DMG: $dmg_path"
  [ -s "$zip_path" ] || fail "missing ZIP: $zip_path"
done

echo "✓ Signed, notarized, stapled, and verified native Botmux.app (arm64 + x64) for v$VERSION"
echo "Embedded CLI designated requirement: $EXPECTED_CLI_REQUIREMENT"
