import * as nodeFs from 'node:fs';
import * as nodeChildProcess from 'node:child_process';
import { delimiter, dirname, join, resolve } from 'node:path';
import {
  reapRegisteredTestProcesses,
  SANDBOX_SCRIPT_LOG_BASENAME,
  TMUX_SERVER_LOG_BASENAME,
  TMUX_WRITER_LOCK_BASENAME,
  tmuxClosingStateDir,
} from '../../scripts/test-process-reaper.mjs';

export { TMUX_SERVER_LOG_BASENAME } from '../../scripts/test-process-reaper.mjs';

// Captured when this module is first evaluated — from the runners' setup /
// preload, before any test module runs. `bun test` mocks modules
// process-wide: a test that `mock.module('node:fs')`s a /proc/net/unix fixture
// would otherwise hand the end-of-run denial check that fixture as "denials",
// and a mocked spawnSync would silently skip the private-server cleanup.
const {
  appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, rmSync, statSync, writeFileSync,
} = { ...nodeFs };
const { spawnSync } = { ...nodeChildProcess };

/**
 * Test-wide tmux fence: no test may reach the HOST's tmux servers.
 *
 * WHY: the host's default server carried every live bot session, and tests
 * reached it three different ways (2026-10-19/20, ~10 outages):
 *   - an inherited TMUX (suite started inside a tmux pane) makes a client ignore
 *     TMUX_TMPDIR and talk to the caller's server (#2043 fixed the known tests);
 *   - a TMUX_TMPDIR pointing at a directory that does not exist is SILENTLY
 *     replaced by /tmp — tmux skips any entry of `$TMUX_TMPDIR:/tmp` whose
 *     realpath fails — so a test that forgot to mkdir its socket root drove,
 *     and finally `kill-server`ed, the host default server;
 *   - real-tmux tests that never set TMUX_TMPDIR at all.
 * Managed sessions now live on a dedicated `-L botmux` server, which sits in the
 * SAME host socket directory, so "a private label" is not isolation either.
 *
 * Two layers, shared by both runners (vitest setup files, `bun test` preload):
 *   1. env: every test file gets its own EXISTING, short TMUX_TMPDIR and loses
 *      TMUX / TMUX_PANE, so anything that inherits the environment is private;
 *   2. a `tmux` shim first on PATH that resolves the socket exactly like tmux
 *      (-S, -L, $TMUX, $TMUX_TMPDIR with the /tmp fallback) and refuses — exit 1
 *      plus a line in the deny log — any socket in a host socket directory. A
 *      non-empty deny log fails the run at teardown, even when the test itself
 *      swallowed the error.
 * Not covered: a child spawned with a hand-built env that drops PATH, or tmux
 * invoked by absolute path. Those still get layer 1 unless the env drops
 * TMUX_TMPDIR too.
 */

export interface TmuxFence {
  /** Short private root (socket paths are capped at ~104 bytes). */
  root: string;
  /** Directory holding the `tmux` shim, or null when the host has no tmux. */
  binDir: string | null;
  denyLog: string;
}

/** Give a real strict-worker fixture a private stand-in for the pre-PR /tmp
 * socket root. The worker intentionally probes that legacy root after its
 * current private root reports missing; without this adapter the repository
 * fence correctly rejects the probe as a host-socket access.
 *
 * The wrapper changes ONLY an exact TMUX_TMPDIR=/tmp, then executes the real
 * tmux resolved BEFORE the wrapper was prepended. A per-wrapper environment
 * tombstone makes any accidental re-entry exit 97 instead of forking forever.
 * Every target remains inside this fixture's private roots. */
export function envWithPrivateLegacyTmuxProbe(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const legacyRoot = join(root, 'legacy-tmux-root');
  const binDir = join(root, 'legacy-tmux-bin');
  mkdirSync(legacyRoot, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const originalPath = env.PATH ?? '';
  const realTmux = realTmuxBinary({ ...env, PATH: originalPath });
  if (!realTmux) throw new Error('real tmux is required for the private legacy probe');
  const wrapper = join(binDir, 'tmux');
  writeFileSync(wrapper, `#!/bin/sh
if [ "$TMUX_TMPDIR" = /tmp ]; then
  TMUX_TMPDIR=${shellSingleQuote(legacyRoot)}
  export TMUX_TMPDIR
fi
if [ "\${BOTMUX_TEST_TMUX_WRAPPER_ACTIVE:-}" = ${shellSingleQuote(wrapper)} ]; then
  echo 'recursive legacy tmux wrapper refused' >&2
  exit 97
fi
BOTMUX_TEST_TMUX_WRAPPER_ACTIVE=${shellSingleQuote(wrapper)}
export BOTMUX_TEST_TMUX_WRAPPER_ACTIVE
exec ${shellSingleQuote(realTmux)} "$@"
`);
  chmodSync(join(binDir, 'tmux'), 0o755);
  return { ...env, PATH: [binDir, originalPath].filter(Boolean).join(delimiter) };
}

const FENCE_ROOT_PREFIX = '/tmp/bmxt-';

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Canonical absolute dir of the registry log so the shim never loops on `.`. */
function registryDirForLog(serverLog: string): string {
  const dir = dirname(serverLog);
  try { return realpathSync(dir); } catch { return resolve(dir); }
}

function resolveRealTmux(pathValue: string | undefined, skipDir?: string): string | null {
  for (const dir of (pathValue ?? '').split(delimiter)) {
    if (!dir || dir === skipDir) continue;
    const candidate = join(dir, 'tmux');
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch { /* keep scanning */ }
  }
  return null;
}

/**
 * The REAL tmux binary behind the fence shim (null when the host has none).
 *
 * Only for comparisons that must observe tmux's own behaviour. The shim
 * refuses every host socket, so a case where tmux would legitimately answer
 * for a HOST socket (e.g. the /tmp fallback) can only be observed with the
 * real binary — and only with a probe that starts no server and addresses a
 * private, never-used label.
 */
export function realTmuxBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, 'tmux');
    try {
      if (!statSync(candidate).isFile()) continue;
      // Skip the fence shim itself: it refuses host sockets by design, so it
      // cannot answer questions about tmux's own behaviour.
      if (readFileSync(candidate, 'utf8').includes('refusing host tmux socket')) continue;
      return candidate;
    } catch { /* keep scanning */ }
  }
  return null;
}

function realDir(path: string): string | null {
  try { return realpathSync(path); } catch { return null; }
}

/** Socket directories that belong to the host, for the CURRENT uid.
 *
 *  /tmp is always a possible target (tmux falls back to it for a
 *  $TMUX_TMPDIR that does not name an existing directory), and every
 *  directory the raw value names stays host-owned even when tmux itself
 *  would ignore the whole value: the fence refuses more rather than less.
 *  What tmux would actually do with the value is decided by the shim below,
 *  which mirrors tmux exactly. */
export function hostTmuxSocketDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const bases = new Set<string>();
  const tmp = realDir('/tmp');
  if (tmp) bases.add(tmp);
  const raw = env.TMUX_TMPDIR ?? '';
  // The COMPLETE raw value first: tmux resolves it as ONE path, so a
  // directory whose NAME contains a colon is a real host root the shim may
  // land on. The colon-split entries below only add MORE conservative
  // refusals — they must never replace the whole-value registration.
  const whole = raw ? realDir(raw) : null;
  if (whole) bases.add(whole);
  for (const entry of raw.split(':')) {
    const resolved = entry ? realDir(entry) : null;
    if (resolved) bases.add(resolved);
  }
  return [...bases].map(base => join(base, `tmux-${uid}`));
}

/** POSIX sh shim: resolve the socket like tmux does, refuse host sockets. */
export function tmuxFenceShimScript(realTmux: string, hostDirs: readonly string[], denyLog: string,
  serverLog = join(denyLog, '..', TMUX_SERVER_LOG_BASENAME)): string {
  return `#!/bin/sh
# Generated by test/helpers/tmux-fence.ts — refuses host tmux sockets in tests.
set -f
REAL=${shellSingleQuote(realTmux)}
DENY_LOG=${shellSingleQuote(denyLog)}
SERVER_LOG=${shellSingleQuote(serverLog)}
REGISTRY_DIR=${shellSingleQuote(registryDirForLog(serverLog))}
WRITER_LOCK_BASENAME=${shellSingleQuote(TMUX_WRITER_LOCK_BASENAME)}
CLOSING_STATE_DIR=${shellSingleQuote(tmuxClosingStateDir())}
HOST_DIRS=${shellSingleQuote(hostDirs.join('\n'))}
# Capture BOTH self and parent before any utility runs. dash/execv callers keep
# the original mask in self. A bash child can clear some bits at startup while
# its waiting parent retains the complete mask, so bash uses that exact parent
# snapshot rather than combining two processes' potentially different masks.
self_sigblk=''
parent_sigblk=''
if [ -r /proc/self/status ]; then
  while read -r key value; do
    case "$key" in SigBlk:*) self_sigblk=$value; break ;; esac
  done < /proc/self/status
fi
if [ -r "/proc/$PPID/status" ]; then
  while read -r key value; do
    case "$key" in SigBlk:*) parent_sigblk=$value; break ;; esac
  done < "/proc/$PPID/status"
fi
caller_sigblk=$self_sigblk
runtime_shell=''
if [ -r /proc/$$/exe ]; then
  runtime_shell=$(readlink /proc/$$/exe 2>/dev/null)
fi
if [ -z "$runtime_shell" ] && [ "$self_sigblk" != "$parent_sigblk" ]; then
  echo 'botmux test tmux fence: cannot identify runtime shell for mask recovery' >&2
  exit 1
fi
if [ "\${runtime_shell##*/}" = bash ] && [ -n "$parent_sigblk" ]; then
  caller_sigblk=$parent_sigblk
fi
if [ -e /proc/self/status ] && [ -z "$self_sigblk" ] && [ -z "$parent_sigblk" ]; then
  echo 'botmux test tmux fence: cannot read caller signal mask' >&2
  exit 1
fi
exec_real() {
  [ -n "$caller_sigblk" ] || exec "$REAL" "$@"
  current_sigblk=''
  if [ -r /proc/self/status ]; then
    while read -r key value; do
      case "$key" in SigBlk:*) current_sigblk=$value; break ;; esac
    done < /proc/self/status
  fi
  [ "$current_sigblk" != "$caller_sigblk" ] || exec "$REAL" "$@"
  # exec the interpreter so REAL keeps the monitored PID and its own exit
  # status/signal after the interpreter restores the exact selected mask.
  if ! command -v python3 >/dev/null 2>&1; then
    echo 'botmux test tmux fence: python3 is required to restore the caller signal mask' >&2
    exit 1
  fi
  exec python3 -c 'import os, signal, sys
mask = int(sys.argv[1], 16)
signal.pthread_sigmask(signal.SIG_SETMASK, {n for n in range(1, 65) if mask & (1 << (n - 1))})
os.execv(sys.argv[2], sys.argv[2:])' "$caller_sigblk" "$REAL" "$@"
}
# Per-namespace fixtures must not register namespace-local pids in the host
# reaper's log. Honour the override ONLY with the explicit namespace marker;
# an ambient custom path in a same-namespace process keeps the legacy behavior.
if [ "\${BOTMUX_TMUX_FENCE_NAMESPACE_PID:-}" = 1 ] && [ -n "\${BOTMUX_TMUX_SERVER_LOG:-}" ]; then
  SERVER_LOG=$BOTMUX_TMUX_SERVER_LOG
fi
label=''
socket=''
expect=''
command=''
for a in "$@"; do
  if [ -n "$expect" ]; then
    case "$expect" in L) label=$a ;; S) socket=$a ;; esac
    expect=''
    continue
  fi
  case "$a" in
    --|-) break ;;
    -?*) ;;
    *) command=$a; break ;;
  esac
  rest=\${a#-}
  while [ -n "$rest" ]; do
    c=\${rest%"\${rest#?}"}
    rest=\${rest#?}
    case "$c" in
      V) exec_real "$@" ;;
      c|f|L|S|T)
        if [ -n "$rest" ]; then
          case "$c" in L) label=$rest ;; S) socket=$rest ;; esac
          rest=''
        else
          expect=$c
        fi ;;
    esac
  done
done
if [ -z "$socket" ]; then
  if [ -z "$label" ] && [ -n "$TMUX" ] && [ "\${TMUX#,}" = "$TMUX" ]; then
    socket=\${TMUX%%,*}
  else
    [ -n "$label" ] || label=default
    # tmux resolves $TMUX_TMPDIR as ONE path and silently falls back to /tmp
    # when it does not name an existing directory. A colon separated value is
    # not a list for tmux — the whole string is one path that does not
    # resolve — so it must land on /tmp here too. tmux also realpath()s the
    # value, so resolve it the same way: a symlink to a host root must compare
    # as that root even before tmux-<uid> exists under it.
    if [ -n "$TMUX_TMPDIR" ] && [ -d "$TMUX_TMPDIR" ] \\
      && base=$(cd "$TMUX_TMPDIR" 2>/dev/null && pwd -P); then
      :
    else
      base=/tmp
    fi
    socket="$base/tmux-$(id -u)/$label"
  fi
fi
register_server() {
  [ -n "$SERVER_LOG" ] || return 1
  pid=$(exec_real -S "$socket" display-message -p '#{pid}' 2>/dev/null)
  case "$pid" in ''|*[!0-9]*) return 1 ;; esac
  started=$(LC_ALL=C ps -p "$pid" -o lstart= 2>/dev/null | awk '{$1=$1;print}')
  comm=$(LC_ALL=C ps -p "$pid" -o comm= 2>/dev/null | awk '{$1=$1;print}')
  [ -n "$started" ] && [ -n "$comm" ] || return 1
  printf '%s\t%s\t%s\n' "$pid" "$started|$comm" "$socket" >> "$SERVER_LOG"
}
record_server_intent() {
  # Only an explicit private-PID-namespace fixture may suppress this record:
  # its local client pid is not a valid host-side liveness token. Merely using
  # a custom registry is NOT enough — same-namespace reaper tests rely on it.
  [ "\${BOTMUX_TMUX_FENCE_NAMESPACE_PID:-}" != 1 ] || return 0
  # Synchronous before exec: no background writer can lose a scheduling race.
  # $$ stays the real client's pid across exec. A monitor appends done only after
  # this exact start token exits (or becomes a zombie), including SIGKILL exits.
  printf 'pending\t%s\t%s\t%s\n' "$socket" "$$" "$1" >> "$SERVER_LOG" 2>/dev/null || true
}
client_start_token() {
  [ -r "/proc/$1/stat" ] || return 1
  IFS= read -r stat < "/proc/$1/stat" || return 1
  rest=\${stat##*)}
  set -- $rest
  [ "$#" -ge 20 ] || return 1
  shift 19
  printf '%s' "$1"
}
# dash/bash can clear the shell's blocked SIGCHLD while waiting for a
# foreground external utility. Keep every utility in a subshell (or command
# substitution) so the shell that finally execs REAL retains the caller's mask.
# Never add foreground rm/mkdir/rmdir/sleep calls to this generated script.
monitor_client() {
  client_pid=$1
  client_start=$2
  intent_token=$3
  while :; do
    if [ -n "$client_start" ]; then
      [ -e "/proc/$client_pid/stat" ] || break
      if ! IFS= read -r stat < "/proc/$client_pid/stat"; then
        [ -e "/proc/$client_pid/stat" ] || break
        exit 1
      fi
      rest=\${stat##*)}
      set -- $rest
      [ "$#" -ge 20 ] || exit 1
      state=$1
      shift 19
      [ "$1" = "$client_start" ] || break
      [ "$state" = "Z" ] && break
    else
      kill -0 "$client_pid" 2>/dev/null || break
    fi
    (sleep 0.05)
  done
  # Never mkdir here: teardown may already have removed an otherwise-settled
  # root. Failure to append leaves the intent unterminated and thus fail-closed.
  printf 'done\t%s\t%s\t%s\n' "$socket" "$client_pid" "$intent_token" >> "$SERVER_LOG" 2>/dev/null || true
}
start_monitored_client() {
  # Explicit PID-namespace fixtures suppress every registry write, including
  # the completion record the monitor would append.
  [ "\${BOTMUX_TMUX_FENCE_NAMESPACE_PID:-}" = 1 ] && exec_real "$@"
  intent_file=$(mktemp "\${TMPDIR:-/tmp}/bmxt-intent.XXXXXX") || exit 1
  (rm -f "$intent_file")
  intent_token=\${intent_file##*/}
  # Closing protocol shared with the reaper/cleanup. One registry-wide mutex
  # serializes the marker check and pending append with cleanup. A registry
  # closing marker (outer root sweep) or this socket's durable marker
  # (targeted cleanup) rejects a late start without exec'ing the real server.
  registry_dir="$REGISTRY_DIR"
  writer_lock="$registry_dir/$WRITER_LOCK_BASENAME"
  # SHA-256 hex identical to Node's createHash; bounded filenames and
  # collision-free across ASCII/non-ASCII. Fail closed (non-zero, no output) if
  # neither tool produces a valid 64-char lowercase hex digest, so a broken
  # hash tool can never degrade into an empty key and bypass the marker.
  hash_stdin() {
    h=""
    if command -v sha256sum >/dev/null 2>&1; then
      h=$(sha256sum); rc=$?
      # Check the tool's own exit status, not cut (whose pipe status masks
      # a hashing failure and could leave a valid-looking empty key).
      [ "$rc" -ne 0 ] && return 1
      h=\${h%%[[:space:]]*}
    elif command -v shasum >/dev/null 2>&1; then
      h=$(shasum -a 256); rc=$?
      [ "$rc" -ne 0 ] && return 1
      h=\${h%%[[:space:]]*}
    fi
    case "$h" in
      ''|*[!0-9a-f]*) return 1 ;;
    esac
    [ "\${#h}" -eq 64 ] || return 1
    printf '%s' "$h"
  }
  hash_or_exit() {
    "$@" || {
      echo "botmux test tmux fence: cannot compute closing key; refusing tmux start" >&2
      exit 1
    }
  }
  registry_key=$(printf '%s' "$registry_dir" | hash_or_exit hash_stdin)
  registry_closing="$CLOSING_STATE_DIR/$registry_key.closing"
  registry_reject="$CLOSING_STATE_DIR/$registry_key.rejected"
  socket_key=$(printf '%s\\0%s' "$registry_dir" "$socket" | hash_or_exit hash_stdin)
  socket_closing="$CLOSING_STATE_DIR/s-$socket_key.closing"
  socket_reject="$socket_closing.rejected"
  reject_late_writer() {
    reject_log=$1
    reason=\${2:-closing}
    (mkdir -p "$(dirname "$reject_log")" 2>/dev/null) || true
    printf 'rejected\t%s\t%s\t%s\n' "$socket" "$$" "$reason" >> "$reject_log" 2>/dev/null || true
    echo "botmux test tmux fence: cleanup closed socket $socket; refusing a late tmux start" >&2
    exit 1
  }
  # A nested registry created after the parent sweep inherits the parent's
  # external tombstone: walk every ancestor dir and use its closing key. The
  # first match is the nearest closed registry boundary.
  resolve_registry_closing() {
    d="$registry_dir"
    while [ -n "$d" ]; do
      # Canonicalize an existing component (symlink TMPDIR -> session tmp);
      # a not-yet-created nested suffix keeps its lexical path. The sweep
      # tombstones the realpath parent, which this walk reaches next.
      if [ -d "$d" ]; then
        c=$(cd "$d" 2>/dev/null && pwd -P) || c="$d"
      else
        c="$d"
      fi
      k=$(printf '%s' "$c" | hash_stdin) || exit 1
      if [ -d "$CLOSING_STATE_DIR/$k.closing" ]; then
        registry_closing="$CLOSING_STATE_DIR/$k.closing"
        registry_reject="$CLOSING_STATE_DIR/$k.rejected"
        return 0
      fi
      [ "$d" = "/" ] && break
      d=$(dirname "$d")
    done
    return 1
  }
  # Ownership-gated EXIT cleanup: every error path while the lock is held
  # (hash failure, closing rejection) must release it; otherwise a stale lock
  # blocks all later starts/reaps. exec replaces the shell after the normal
  # release, so the trap does not fire there.
  lock_held=0
  cleanup_writer_lock() {
    if [ "$lock_held" = 1 ]; then
      (rmdir "$writer_lock" 2>/dev/null) || true
    fi
  }
  trap cleanup_writer_lock EXIT
  lock_waited=0
  while ! (mkdir "$writer_lock" 2>/dev/null); do
    if resolve_registry_closing; then
      reject_late_writer "$registry_reject" registry-closing
    fi
    [ -d "$socket_closing" ] && reject_late_writer "$socket_reject" socket-closing
    (sleep 0.05)
    lock_waited=$((lock_waited + 1))
    [ "$lock_waited" -ge 200 ] && reject_late_writer "$registry_reject" lock-timeout
  done
  lock_held=1
  if resolve_registry_closing; then
    reject_late_writer "$registry_reject" registry-closing
  fi
  if [ -d "$socket_closing" ]; then
    reject_late_writer "$socket_reject" socket-closing
  fi
  client_start=$(client_start_token "$$" 2>/dev/null) || client_start=''
  record_server_intent "$intent_token"
  (rmdir "$writer_lock" 2>/dev/null) || true
  lock_held=0
  monitor_client "$$" "$client_start" "$intent_token" &
  exec_real "$@"
}
# tmux accepts unambiguous unique abbreviations (new-s, new-se, start-s, ...).
# Prefix-match the start commands so a closing gate cannot be bypassed by an
# abbreviation that the exact-name case used to miss.
is_start_command() {
  c=$1
  case "$c" in
    new-session|new|start-server|start) return 0 ;;
  esac
  case "new-session" in "$c"*) return 0 ;; esac
  case "start-server" in "$c"*) return 0 ;; esac
  return 1
}
case "$socket" in */*) dir=\${socket%/*} ;; *) dir=. ;; esac
rdir=$(cd "$dir" 2>/dev/null && pwd -P) || rdir=$dir
old_ifs=$IFS
IFS='
'
for host in $HOST_DIRS; do
  if [ "$rdir" = "$host" ]; then
    IFS=$old_ifs
    printf '%s\\t%s\\t%s\\n' "$socket" "$PWD" "$*" >> "\${BOTMUX_TMUX_FENCE_LOG:-$DENY_LOG}"
    echo "botmux test tmux fence: refusing host tmux socket $socket (args: $*). Use a private TMUX_TMPDIR that EXISTS — tmux silently falls back to /tmp otherwise — or an explicit private -S path." >&2
    exit 1
  fi
done
IFS=$old_ifs
if is_start_command "$command"; then
  # exec preserves the real client's PID, timeout, signals and exit status;
  # the monitor supplies the terminal record needed by the cleanup protocol.
  start_monitored_client "$@"
elif [ "$command" = kill-server ]; then
  # Capture the pid BEFORE a failing cleanup can delete the socket directory.
  register_server
  exec_real "$@"
fi
exec_real "$@"
`;
}

/**
 * Create the per-run fence (vitest globalSetup / bun preload).
 *
 * A Bun runner child sets BOTMUX_TMUX_FENCE_ROOTS to a manifest in its scratch
 * directory. In that mode the root MUST stay at /tmp/bmxt-*: nesting it below
 * the already-long scratch path can exceed Linux's 108-byte sockaddr_un limit
 * for otherwise valid tmux labels. The manifest lets the outer runner find and
 * reap every root if this process is killed before its afterAll teardown.
 */
export function createTmuxFence(env: NodeJS.ProcessEnv = process.env): TmuxFence {
  // The runner deliberately does not set ROOTS on Windows. Also ignore an
  // inherited one here: Windows has no tmux socket, and /tmp is not a reliable
  // system temp directory there; its runner supplies PARENT=scratch instead.
  const manifest = process.platform === 'win32' ? undefined : env.BOTMUX_TMUX_FENCE_ROOTS;
  const root = manifest || !env.BOTMUX_TMUX_FENCE_PARENT
    ? mkdtempSync(FENCE_ROOT_PREFIX)
    : mkdtempSync(join(env.BOTMUX_TMUX_FENCE_PARENT, 'bmxt-'));
  if (manifest) {
    // Synchronous registration closes the startup window before any test can
    // spawn a detached server. Append because one process may create fixtures.
    appendFileSync(manifest, `${root}\n`, 'utf8');
  }
  const denyLog = join(root, 'denied.log');
  const serverLog = join(root, TMUX_SERVER_LOG_BASENAME);
  writeFileSync(denyLog, '');
  writeFileSync(serverLog, '');
  writeFileSync(join(root, SANDBOX_SCRIPT_LOG_BASENAME), '');
  const realTmux = resolveRealTmux(env.PATH);
  if (!realTmux || process.platform === 'win32') return { root, binDir: null, denyLog };
  const binDir = join(root, 'bin');
  mkdirSync(binDir);
  const shim = join(binDir, 'tmux');
  writeFileSync(shim, tmuxFenceShimScript(realTmux, hostTmuxSocketDirs(env), denyLog, serverLog));
  chmodSync(shim, 0o755);
  return { root, binDir, denyLog };
}

/**
 * Fence one test process: a fresh existing TMUX_TMPDIR under the run root, no
 * inherited TMUX, and the shim first on PATH. Per FILE (vitest forks one
 * process per file) so two files' `-L botmux` servers never meet.
 */
export function applyTmuxFenceEnv(fence: TmuxFence, env: NodeJS.ProcessEnv = process.env): { socketRoot: string; denyLog: string } {
  const socketRoot = mkdtempSync(join(fence.root, 'f-'));
  // Per-process deny log (outside the socket root) so a refusal is pinned on
  // the file that caused it; children that drop it fall back to the run log.
  const denyLog = `${socketRoot}.denied.log`;
  writeFileSync(denyLog, '');
  env.BOTMUX_TMUX_FENCE_LOG = denyLog;
  env.BOTMUX_TMUX_SERVER_LOG = join(fence.root, TMUX_SERVER_LOG_BASENAME);
  env.BOTMUX_TEST_SANDBOX_SCRIPT_LOG = join(fence.root, SANDBOX_SCRIPT_LOG_BASENAME);
  env.TMUX_TMPDIR = socketRoot;
  delete env.TMUX;
  delete env.TMUX_PANE;
  if (fence.binDir) {
    const parts = (env.PATH ?? '').split(delimiter).filter(part => part && part !== fence.binDir);
    env.PATH = [fence.binDir, ...parts].join(delimiter);
  }
  return { socketRoot, denyLog };
}

export function readTmuxFenceLog(path: string): string[] {
  try {
    return readFileSync(path, 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

/** Every refusal of the run: the run log plus each file's own log. */
export function readTmuxFenceDenials(fence: Pick<TmuxFence, 'root' | 'denyLog'>): string[] {
  let perFile: string[] = [];
  try { perFile = readdirSync(fence.root).filter(name => name.endsWith('.denied.log')); } catch { /* gone */ }
  return [fence.denyLog, ...perFile.map(name => join(fence.root, name))].flatMap(readTmuxFenceLog);
}

/** Kill every private server the run left behind, then drop the root. */
export function teardownTmuxFence(fence: TmuxFence): void {
  const realTmux = resolveRealTmux(process.env.PATH, fence.binDir ?? undefined);
  if (realTmux && existsSync(fence.root)) {
    const env = { ...process.env };
    delete env.TMUX;
    delete env.TMUX_PANE;
    for (const fileDir of readdirSync(fence.root)) {
      if (!fileDir.startsWith('f-')) continue;
      const fileRoot = join(fence.root, fileDir);
      let uidDirs: string[] = [];
      try { uidDirs = readdirSync(fileRoot).filter(name => name.startsWith('tmux-')); } catch { continue; }
      for (const uidDir of uidDirs) {
        let sockets: string[] = [];
        try { sockets = readdirSync(join(fileRoot, uidDir)); } catch { continue; }
        for (const socket of sockets) {
          // -S with a path INSIDE the private root: can never address a host server.
          spawnSync(realTmux, ['-S', join(fileRoot, uidDir, socket), 'kill-server'], { stdio: 'ignore', timeout: 3000, env });
        }
      }
    }
  }
  // Pass the real binary (not the PATH shim) so transient inspection_unknown
  // records on already-dead sockets can be corroborated by explicit
  // not-running probes instead of failing a fully-passing file (issue #6134).
  const reaped = reapRegisteredTestProcesses(fence.root, { tmux: realTmux ?? null, env: process.env });
  for (const ref of reaped.tmuxFailed) {
    console.warn(`[test cleanup] tmux server pid ${ref.pid} identity=${ref.identity} socket=${ref.socket} is still alive`);
  }
  if (reaped.tmuxFailed.length > 0) {
    console.warn(`[test cleanup] unresolved tmux failures: ${JSON.stringify(reaped.tmuxFailed)}`);
  }
  // A closing rejection means the late writer never started a server; record
  // it for diagnostics but do not fail the file or keep the root for it.
  for (const writer of reaped.rejectedWriters ?? []) {
    console.warn(`[test cleanup] rejected late tmux writer (no server left) for ${writer.socket}: ${writer.evidence}`);
  }
  if (reaped.sandboxFailed.length > 0) {
    console.warn(`[test cleanup] sandbox process(es) still alive: ${reaped.sandboxFailed.join(', ')}`);
  }
  if (reaped.tmuxFailed.length > 0 || reaped.sandboxFailed.length > 0) {
    process.exitCode = 1;
    console.warn(`[test cleanup] keeping ${fence.root} because process cleanup could not be confirmed`);
    return;
  }
  rmSync(fence.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

export function tmuxFenceDenialError(denials: readonly string[]): Error {
  return new Error(
    `tmux test fence refused ${denials.length} attempt(s) to reach a HOST tmux socket ` +
    '(socket\tcwd\targs):\n' + denials.join('\n'),
  );
}
