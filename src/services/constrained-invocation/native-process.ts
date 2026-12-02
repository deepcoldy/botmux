import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';

/** A POSIX owner guard for native CLIs that keep running after stdin EOF.
 * The shell is the process-group leader, so cancellation and owner death have
 * exactly the same target. No user text is interpolated into shell source.
 * Unlike a Node script path, this also works in a compiled Botmux binary.
 *
 * Owner liveness is tracked via an anonymous kernel pipe/socketpair on fd 3:
 * the guard subshell blocks in the POSIX builtin `read` with zero polling and
 * zero forks while alive, and receives immediate EOF if the owner exits or is
 * SIGKILLed (works inside Linux bwrap and macOS Seatbelt where `/bin/ps` is
 * unavailable or blocked). Both fd 3 and saved stdin (fd 4) are closed before
 * exec'ing the native process so no descendant can ever inherit them.
 *
 * Hardening for hosts where `/bin/sh` is GNU `bash` (macOS, RHEL/Fedora):
 * - Guard-local `set +eu` and `||`-guarded waits/cleanup neutralize inherited
 *   `SHELLOPTS=errexit`/`nounset` without changing the exported options seen
 *   by the native process (bash automatically updates exported `SHELLOPTS`).
 * - `unset TMOUT` in the guard subshell prevents `bash` `read` from timing out
 *   with exit 142 (`SIGALRM`) and killing healthy long-lived sessions.
 * - `command` bypasses exported `BASH_FUNC_*` functions, and `PATH` places
 *   `/usr/bin:/bin` before any caller `PATH` entry when invoking `sleep 1`. */
const OWNER_GUARD = `
exec 4<&0
(
  set +eu
  unset TMOUT
  exec 0<&3 3<&- 4<&-
  while IFS= command read -r x; do :; done
  exec 0</dev/null
  trap '' TERM INT
  command kill -TERM -$$ 2>/dev/null
  PATH="/usr/bin:/bin\${PATH:+:\$PATH}" command sleep 1
  command kill -KILL -$$ 2>/dev/null
) </dev/null >/dev/null 2>&1 &
guard=$!
"$@" <&4 4<&- 3<&- &
native=$!
exec 4<&- 3<&-
status=0
wait "$native" || status=$?
command kill -TERM "$guard" 2>/dev/null || :
wait "$guard" 2>/dev/null || :
exit "$status"
`;

export function spawnOwnedModelProcess(
  executable: string,
  args: readonly string[],
  runtime: { cwd: string; env: NodeJS.ProcessEnv },
): ChildProcessByStdio<Writable, Readable, Readable> {
  if (!['darwin', 'linux'].includes(process.platform)) throw new Error('native_owner_guard_unsupported');
  const child = spawn('/bin/sh', ['-c', OWNER_GUARD, 'botmux-model-only', executable, ...args], {
    cwd: runtime.cwd, env: runtime.env, stdio: ['pipe', 'pipe', 'pipe', 'pipe'], detached: true,
  });
  const guard = child.stdio[3];
  if (guard) {
    guard.on('error', () => {});
    // Keep the parent fd alive until owner exit without pinning the event loop
    // if a caller explicitly unrefs the child.
    (guard as { unref?: () => void }).unref?.();
    const closeGuard = () => guard.destroy();
    child.once('exit', closeGuard);
    child.once('error', closeGuard);
  }
  return child as ChildProcessByStdio<Writable, Readable, Readable>;
}
