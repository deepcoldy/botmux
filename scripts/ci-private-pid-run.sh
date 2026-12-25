#!/usr/bin/env bash
# Run one CI command with a private PID namespace and a fresh /proc. This keeps
# same-uid tmux servers from other self-hosted jobs out of the test process
# reaper; no host settings, packages, systemd scopes, or persistent state change.
# Missing/denied namespace support fails instead of using the shared host /proc.
set -euo pipefail

if [ "$#" -eq 0 ]; then
  echo "usage: ci-private-pid-run.sh <command> [args...]" >&2
  exit 64
fi
if ! command -v setpriv >/dev/null 2>&1; then
  echo "ci-private-pid-run.sh requires setpriv for parent-death cleanup" >&2
  exit 69
fi

if [ "$(id -u)" -eq 0 ]; then
  # Root already has every uid mapped: no user namespace, so cross-uid reaper
  # tests retain their real semantics. --kill-child kills namespace init when
  # its launcher dies, which then kills every remaining test descendant.
  if ! command -v unshare >/dev/null 2>&1; then
    echo "ci-private-pid-run.sh requires unshare for root" >&2
    exit 69
  fi
  launcher=(unshare --mount --propagation private --pid --fork --mount-proc --kill-child)
else
  # bwrap preserves a non-root caller's uid/gid instead of turning the suite into
  # namespace-root. Filesystem read-write and network access stay unchanged.
  if ! command -v bwrap >/dev/null 2>&1; then
    echo "ci-private-pid-run.sh requires bwrap for non-root (ci-enable-bwrap.sh provisions it)" >&2
    exit 69
  fi
  launcher=(bwrap --bind / / --unshare-user --unshare-pid --proc /proc --dev /dev --die-with-parent)
fi

# Track the ACTUAL namespace process, not a setsid intermediary. If this shell is
# force-killed, pdeathsig kills that process; namespace cleanup then kills every
# remaining descendant, including those which deliberately detached sessions.
setpriv --pdeathsig KILL "${launcher[@]}" -- "$@" &
child=$!
exit_code=0
forward_term() {
  exit_code=$1
  kill -TERM "$child" 2>/dev/null || true
  # bwrap/unshare themselves need not forward TERM to their inner command. After
  # one short grace, kill the namespace launcher directly; its own death cleanup
  # handles the whole inner tree. Until we wait(), a dead child is a zombie and
  # its pid cannot be reused for this kill.
  sleep 0.2
  kill -KILL "$child" 2>/dev/null || true
}
trap 'forward_term 129' HUP
trap 'forward_term 130' INT
trap 'forward_term 143' TERM

wait "$child"
status=$?
if [ "$exit_code" -ne 0 ]; then
  # The first wait may return because the trap interrupted it, before the inner
  # command exits. Reap the actual namespace process before returning the code.
  wait "$child" || true
  exit "$exit_code"
fi
exit "$status"
