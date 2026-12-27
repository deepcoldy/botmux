/**
 * Process-group supervisor for one bytedcli invocation.
 *
 * This is a real bundled entry, not an inline `-e` program: Node launches the
 * compiled dist file and a Bun AOT executable dispatches the hidden
 * `__bytedcli-process-supervisor` token to this module via cli.ts.
 *
 * fd 3 reports the real CLI's exit, after which the supervisor exits with the
 * same code. The parent's close event then carries both the code and drained
 * output. A real CLI that keeps running leaves the supervisor alive until the
 * parent's timeout kills the whole group.
 */
import { spawn } from 'node:child_process';
import { writeSync } from 'node:fs';

export function runBytedcliProcessSupervisor(argv: readonly string[]): number {
  if (argv.length === 0) return 2;
  let reported = false;
  let exitCode = 1;
  const report = (code: number | null, message?: string): void => {
    if (reported) return;
    reported = true;
    exitCode = typeof code === 'number' ? code : 1;
    try { writeSync(3, `${JSON.stringify({ code: exitCode, message })}\n`); } catch { /* parent may already be gone */ }
    // Exiting the supervisor closes its stdio. The parent's close event then
    // has the real exit code and fully drained output; descendants that retain
    // the pipes keep the group alive for the parent's timeout cleanup instead.
    process.exit(exitCode);
  };
  const real = spawn(argv[0], argv.slice(1), {
    env: process.env,
    stdio: ['ignore', 'inherit', 'inherit'],
    detached: false,
  });
  real.once('error', error => report(1, error.message));
  real.once('exit', code => report(code));
  return 0;
}

// Node launches this file directly, without cli.ts's hidden-token dispatch.
// Bootstrap only in that shape; importing it from cli.ts (AOT) calls the same
// function explicitly and must not start a second real CLI.
if (process.argv[1]?.endsWith('bytedcli-process-supervisor.ts')
  || process.argv[1]?.endsWith('bytedcli-process-supervisor.js')) {
  void runBytedcliProcessSupervisor(process.argv.slice(2));
}
