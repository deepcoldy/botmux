#!/bin/bash
# usage: STAGE_REPO=<botmux clone> [STAGE_BUN=<bun path>] stage-build.sh <full-commit-sha> <baked-version> <out-dir>
# 从指定提交建隔离干净 worktree（node_modules 只链接 STAGE_REPO 的、不 install），完整 bun run build 后打 linux-x64 包，
# 打包脚本自身核对 dist 来源；随后在本机实际执行产物的 --version --json，必须是指定提交、dirty=false、版本一致。
# 输出目录必须不存在：临时目录里构建与校验；发布时以 mkdir 独占认领输出目录（已存在即失败，不复用、不借用别人的产物），
# 再移入文件，SHA256 与 EXPECTED_COMMIT 最后写，读者以它们为完成标记。
set -euo pipefail
SHA=$1; VER=$2; OUT=$3
# 所有路径在切换 cwd 之前规范化为绝对路径（相对路径相对调用时的 cwd 解释）。
abspath() { case "$1" in /*) printf '%s' "$1";; *) printf '%s/%s' "$PWD" "$1";; esac; }
OUT=$(abspath "$OUT")
[ -n "${STAGE_REPO:-}" ] && STAGE_REPO=$(cd "$STAGE_REPO" && pwd -P)
[ -n "${STAGE_BUN:-}" ] && STAGE_BUN=$(abspath "$STAGE_BUN")
REPO=${STAGE_REPO:?set STAGE_REPO to the botmux clone that owns node_modules}
BUN=${STAGE_BUN:-$(command -v bun || true)}
[ -x "$BUN" ] || { echo "ABORT bun not found; set STAGE_BUN"; exit 1; }
[[ $SHA =~ ^[0-9a-f]{40}$ ]] || { echo "ABORT need full 40-hex sha"; exit 1; }
[ -d "$REPO/node_modules" ] || { echo "ABORT $REPO/node_modules missing"; exit 1; }
DEPS=$(cd "$REPO/node_modules" && pwd -P)
[ "$(uname -s)-$(uname -m)" = "Linux-x86_64" ] || { echo "ABORT must run on linux x86_64 to execute the staged binary"; exit 1; }
[ -e "$OUT" ] && { echo "ABORT output $OUT already exists; refuse to reuse a staging directory"; exit 1; }
mkdir -p "$(dirname "$OUT")"
TMP=$(mktemp -d "$(dirname "$OUT")/.stage-XXXXXX")
W=$TMP/wt
cleanup() { git -C "$REPO" worktree remove --force "$W" >/dev/null 2>&1 || true; rm -rf "$TMP"; }
trap cleanup EXIT
git -C "$REPO" worktree add -q --detach "$W" "$SHA"
ln -s "$DEPS" "$W/node_modules"
cd "$W"
[ "$(git rev-parse HEAD)" = "$SHA" ] || { echo "ABORT checkout mismatch"; exit 1; }
LOG=$TMP/build.log
"$BUN" run build > "$LOG" 2>&1 || { echo "ABORT build failed"; tail -20 "$LOG"; exit 1; }
STAGE=$TMP/out; mkdir "$STAGE"
BIN=$STAGE/botmux-linux-x64
BOTMUX_VERIFY_BAKED_VERSION=$VER "$BUN" scripts/build-bun-binary.mjs --target bun-linux-x64 --out "$BIN"
"$BIN" --version --json | python3 -c '
import json,sys
d=json.load(sys.stdin)
ok=d.get("version")==sys.argv[1] and d.get("gitSha")==sys.argv[2] and d.get("dirty") is False
print("SELF-REPORT",d.get("version"),d.get("gitSha"),d.get("dirty"))
sys.exit(0 if ok else 1)' "$VER" "$SHA" || { echo "ABORT staged binary self-report mismatch"; exit 1; }
[ "$("$BIN" --version)" = "$VER" ] || { echo "ABORT plain --version mismatch"; exit 1; }
cp "$LOG" "$STAGE/build.log"
DIGEST=$(sha256sum "$BIN" | cut -d' ' -f1)
# 独占认领：mkdir 在目标已存在时失败，并发的第二个发布者到这里明确失败。
mkdir "$OUT" || { echo "ABORT output $OUT appeared during build; another publisher owns it"; exit 1; }
mv "$BIN" "$BIN.map" "$STAGE/build.log" "$OUT/"
[ "$(sha256sum "$OUT/botmux-linux-x64" | cut -d' ' -f1)" = "$DIGEST" ] || { echo "ABORT published digest changed"; exit 1; }
(cd "$OUT" && echo "$DIGEST  botmux-linux-x64" > SHA256)
echo "$SHA" > "$OUT/EXPECTED_COMMIT"
echo "STAGED $VER commit=$SHA sha256=$DIGEST"
