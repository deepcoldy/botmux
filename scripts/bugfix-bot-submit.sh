#!/usr/bin/env bash
# Reference submit command for bugfix-bot code auto-fix
# (autoRemediation.codeFix.submitCommand). It receives the verified fix branch
# through environment variables and prints the PR URL as its last line:
#   BUGFIX_WORKTREE BUGFIX_BRANCH BUGFIX_BASE_REF BUGFIX_PR_TITLE BUGFIX_PR_BODY_FILE
#
# Options:
#   --repo <owner/name>       PR target repository (required)
#   --base <branch>           PR base branch (default: master)
#   --push-remote <remote>    remote to push the branch to (default: origin)
#   --head-owner <owner>      fork owner for cross-repo PRs (omit for same-repo)
#   --ssh <host>              push and open the PR from <host> instead of here
#   --remote-dir <path>       checkout on <host> holding <push-remote> (with --ssh)
#
# Example (push and open the PR from a jump host):
#   ["bash","/abs/path/scripts/bugfix-bot-submit.sh","--repo","owner/botmux",
#    "--head-owner","me","--ssh","jump-host","--remote-dir","~/botmux"]
# Idempotent: re-running for a branch that already has an open PR prints that PR.
set -euo pipefail

repo='' base='master' push_remote='origin' head_owner='' ssh_host='' remote_dir=''
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) repo="$2"; shift 2 ;;
    --base) base="$2"; shift 2 ;;
    --push-remote) push_remote="$2"; shift 2 ;;
    --head-owner) head_owner="$2"; shift 2 ;;
    --ssh) ssh_host="$2"; shift 2 ;;
    --remote-dir) remote_dir="$2"; shift 2 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
: "${repo:?--repo is required}" "${BUGFIX_WORKTREE:?}" "${BUGFIX_BRANCH:?}" "${BUGFIX_PR_TITLE:?}" "${BUGFIX_PR_BODY_FILE:?}"
head="${head_owner:+$head_owner:}$BUGFIX_BRANCH"

open_pr() {
  # $1 = directory holding the branch
  cd "$1"
  # Reusing an existing PR must not rewrite its branch: a reviewer may already
  # have added corrective commits. Return before any push or local ref update.
  existing=$(gh pr list --repo "$repo" --head "$BUGFIX_BRANCH" --state open --json url --jq '.[0].url // empty')
  if [ -n "$existing" ]; then echo "$existing"; return 0; fi
  # A diverged pre-existing branch without an open PR is left for a human too:
  # this automation never force-overwrites commits it does not contain.
  git push -q -u "$push_remote" "$BUGFIX_BRANCH"
  gh pr create --repo "$repo" --base "$base" --head "$head" --title "$BUGFIX_PR_TITLE" --body-file "$PR_BODY"
}

if [ -z "$ssh_host" ]; then
  PR_BODY="$BUGFIX_PR_BODY_FILE" open_pr "$BUGFIX_WORKTREE" | tail -n 1
  exit 0
fi

: "${remote_dir:?--remote-dir is required with --ssh}"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# Full history of the branch so the remote needs no shared base ref.
git -C "$BUGFIX_WORKTREE" bundle create "$work/fix.bundle" "$BUGFIX_BRANCH" >/dev/null 2>&1
cp "$BUGFIX_PR_BODY_FILE" "$work/body.md"
# Agent-influenced text (title) travels as a file, never as shell code.
printf '%s' "$BUGFIX_PR_TITLE" > "$work/title.txt"
remote_tmp=$(ssh -o BatchMode=yes "$ssh_host" 'mktemp -d')
scp -q "$work/fix.bundle" "$work/body.md" "$work/title.txt" "$ssh_host:$remote_tmp/"
# Arguments are %q-quoted for the remote shell; the script reads them as
# plain positional values and never evals them.
ssh -o BatchMode=yes "$ssh_host" bash -s -- \
  "$(printf %q "$remote_dir")" "$(printf %q "$remote_tmp")" "$(printf %q "$BUGFIX_BRANCH")" \
  "$(printf %q "$repo")" "$(printf %q "$base")" "$(printf %q "$push_remote")" "$(printf %q "$head")" <<'REMOTE' | tail -n 1
set -euo pipefail
dir="$1"; tmp="$2"; branch="$3"; repo="$4"; base="$5"; remote="$6"; head="$7"
case "$dir" in "~") dir="$HOME" ;; "~/"*) dir="$HOME/${dir#\~/}" ;; esac
trap 'rm -rf "$tmp"' EXIT
title=$(cat "$tmp/title.txt")
cd "$dir"
# An existing PR is returned before fetching into the automation ref or pushing
# its branch, so retries cannot rewind reviewer commits in either SSH or local mode.
existing=$(gh pr list --repo "$repo" --head "$branch" --state open --json url --jq '.[0].url // empty')
if [ -n "$existing" ]; then echo "$existing"; exit 0; fi
git fetch -q -f "$tmp/fix.bundle" "$branch:refs/bugfix-bot/$branch"
git push -q "$remote" "refs/bugfix-bot/$branch:refs/heads/$branch"
gh pr create --repo "$repo" --base "$base" --head "$head" --title "$title" --body-file "$tmp/body.md"
REMOTE
