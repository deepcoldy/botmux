import { writeSync } from 'node:fs';
import { formatRejectionReason } from './daemon-rejection-guard.js';

/**
 * An uncaught exception may have interrupted arbitrary state changes. Never resume the daemon.
 *
 * Log-sink write failures (EPIPE family plus ENOSPC/EIO on stdout/stderr) are
 * contained upstream by installStdioEpipeGuard() and the logger safe sink
 * (src/utils/logger-sink.ts, issue #4491) and should not reach this listener.
 * This guard remains the policy for EVERY other uncaught exception — a throw
 * that may have left arbitrary state half-updated — so it still reports
 * synchronously and exits(1) for supervisor recovery. Do not widen it into a
 * blanket swallow.
 */
export function installDaemonFatalErrorGuard(): void {
  process.prependOnceListener('uncaughtException', error => {
    try {
      // Supervisor stderr may be a pipe; an async write can be lost at exit.
      writeSync(2, `[FATAL] uncaughtException in daemon; exiting for supervisor recovery\n${formatRejectionReason(error)}\n`);
    } finally {
      process.exit(1);
    }
  });
}
