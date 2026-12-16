import { spawn } from 'node:child_process';
import { closeSync, constants as fsConstants, fstatSync, openSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { isStandaloneBinary } from './core/self-spawn.js';
import { pinnedLauncherRequiresFd5 } from './core/linux-isolation.js';

/** Final non-blocking directory open for the fd-backed bwrap launcher.
 * The surrounding shell still owns the seccomp/args-file descriptors; this
 * entry only pins the directory and passes it as child fd 6. Keeping this in
 * the same runtime as Botmux avoids a Python/Perl dependency and works in the
 * standalone binary through its hidden entry token. */
const args = process.argv.slice(isStandaloneBinary() ? 3 : 2);
const [source, expectedDevice, expectedInode, command, ...commandArgs] = args;
const fail = (error: unknown): never => {
  const detail = error instanceof Error ? error.message : String(error);
  console.error(`[file-sandbox] pinned directory launch refused: ${detail}`);
  process.exit(1);
};
if (!source || !expectedDevice || !expectedInode || !command) fail('invalid launcher arguments');

let directoryFd!: number;
try {
  directoryFd = openSync(source, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY
    | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
} catch (error) {
  fail(error);
}
let child!: ReturnType<typeof spawn>;
try {
  const identity = fstatSync(directoryFd, { bigint: true });
  if (!identity.isDirectory() || identity.dev.toString() !== expectedDevice
    || identity.ino.toString() !== expectedInode) {
    fail('directory identity changed before bwrap exec');
  }
  const requiresFd5 = pinnedLauncherRequiresFd5(commandArgs);
  child = spawn(command, commandArgs, {
    env: process.env,
    // 3 = the botmux isolation seccomp pipe. fd 5 is the args file (--args 5)
    // or the stacked network seccomp filter (--add-seccomp-fd 5); preserve it
    // in either role. fd 0 already carries original stdin; do NOT copy helper
    // fd 4 (the runtime's eventpoll) — replace it with /dev/null. Inline mode
    // leaves fd 5 unused, so it too becomes /dev/null. The pinned directory is
    // always installed as child fd 6.
    stdio: [0, 1, 2, 3, 'ignore', requiresFd5 ? 5 : 'ignore', directoryFd],
  });
} catch (error) {
  try { closeSync(directoryFd); } catch { /* preserve the launch error */ }
  fail(error);
}
// spawn(2) has installed the duplicate in the child; the parent copy is no
// longer needed and must not keep the directory alive after child spawn failure.
try { closeSync(directoryFd); } catch { /* child owns its duplicate */ }
for (const signal of ['SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  });
}
child.once('error', (error) => fail(error));
child.once('exit', (code, signal) => {
  const signalNumber = signal ? osConstants.signals[signal] ?? 0 : 0;
  process.exit(code ?? 128 + signalNumber);
});
