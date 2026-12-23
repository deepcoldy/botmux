import { describe, expect, it } from 'vitest';
import { closeSync, openSync } from 'node:fs';
import { spawnSyncTsEvalWithRepoImports } from './helpers/ts-runner.js';

/**
 * Regression for issue #4491: `logger.*` writes straight to process.stdout /
 * process.stderr. When the log sink is unwritable (ENOSPC on a full filesystem,
 * stderr redirected to /dev/full, EIO), the failure arrives as an ASYNCHRONOUS
 * stream 'error' event that call-site try/catch cannot intercept. The stdio guard
 * used to re-throw every code outside the EPIPE family and the daemon fatal
 * guard turned that into process.exit(1) — so a disk-full incident turned into
 * a supervisor crash loop.
 *
 * The children below install the SAME two guards in the SAME order as
 * src/index-daemon.ts (installDaemonFatalErrorGuard first, then
 * installStdioEpipeGuard) and drive the real logger module.
 */

const GUARDED_LOGGER_CHILD = `
  import { installDaemonFatalErrorGuard } from './src/utils/daemon-fatal-error.js';
  import { installStdioEpipeGuard } from './src/utils/stdio-epipe-guard.js';
  import { logger } from './src/utils/logger.js';

  installDaemonFatalErrorGuard();
  installStdioEpipeGuard();

  logger.error('issue-4491 probe: error line');
  logger.warn('issue-4491 probe: warn line');
  logger.info('issue-4491 probe: info line');
  logger.debug('issue-4491 probe: debug line');

  // Stream 'error' events are delivered on a later tick. Wait long enough that
  // the old re-throw -> uncaughtException -> fatal-exit chain would have fired
  // (it exits within a few milliseconds); a contained run reaches this timer.
  setTimeout(() => { process.exit(0); }, 1200);
`;

const FATAL_UNCAUGHT_CHILD = `
  import { installDaemonFatalErrorGuard } from './src/utils/daemon-fatal-error.js';
  import { installStdioEpipeGuard } from './src/utils/stdio-epipe-guard.js';

  installDaemonFatalErrorGuard();
  installStdioEpipeGuard();

  // A genuine business-state exception must keep the established policy:
  // report via writeSync(2) and exit 1 for supervisor recovery.
  setTimeout(() => { throw new Error('issue-4491 control: real business uncaught'); }, 50);
`;

// Real-stdio topology for the R1.4/R1.5 review P2: activate the stderr sink
// (lazy listener) with NO stdio guard and NO host handler, then emit a
// non-family error on process.stderr while stderr is a pipe (the spawnSync
// capture topology). The sink is the sole error listener and must re-throw so
// the process exits 1 instead of swallowing the error and continuing.
const SOLE_NONFAMILY_STDERR_CHILD = `
  import { logger } from './src/utils/logger.js';

  logger.warn('issue-4491 probe: activate the stderr SafeLogSink');

  process.stderr.emit('error', Object.assign(new Error('EAGAIN sole-listener probe'), { code: 'EAGAIN' }));

  setTimeout(() => { process.exit(0); }, 500);
`;

describe('logger stdio sink write-failure containment (issue #4491)', () => {
  it.skipIf(process.platform !== 'linux')(
    'survives ENOSPC when stdout/stderr are redirected to /dev/full and exits 0',
    () => {
      // /dev/full is a Linux character device: every write(2) fails with ENOSPC.
      const result = (() => {
        const stdoutFd = openSync('/dev/full', 'w');
        const stderrFd = openSync('/dev/full', 'w');
        try {
          return spawnSyncTsEvalWithRepoImports(GUARDED_LOGGER_CHILD, {
            encoding: 'utf8',
            timeout: 30_000,
            // DEBUG=1 exercises the debug route too (it is gated on process.env.DEBUG
            // at logger module load, which happens inside the child).
            env: { ...process.env, DEBUG: '1' },
            // Numeric fds are inherited by the child as its fd 1 / fd 2, so the
            // child's process.stdout / process.stderr wrap /dev/full.
            stdio: ['ignore', stdoutFd, stderrFd],
          });
        } finally {
          closeSync(stdoutFd);
          closeSync(stderrFd);
        }
      })();

      // spawnSync itself must not report a spawn/timeout failure.
      expect(result.error).toBeUndefined();
      // Unfixed code: status 1 (fatal guard) — the FATAL write to /dev/full also
      // throws, but the guard's finally still calls process.exit(1).
      expect(result.status).toBe(0);
    },
  );

  it('keeps exiting 1 for a genuine non-log uncaughtException with both guards installed', () => {
    const result = spawnSyncTsEvalWithRepoImports(FATAL_UNCAUGHT_CHILD, {
      encoding: 'utf8',
      timeout: 15_000,
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('[FATAL] uncaughtException in daemon');
    expect(result.stderr).toContain('issue-4491 control: real business uncaught');
  });

  it('keeps RC=1 for a non-family stderr error when the sink is the sole listener on a piped stdio', () => {
    // Covers the real-stdio pipe topology that the fake-stream matrix cannot:
    // no stdio guard / host handler, sink lazily attached to process.stderr.
    const result = spawnSyncTsEvalWithRepoImports(SOLE_NONFAMILY_STDERR_CHILD, {
      encoding: 'utf8',
      timeout: 15_000,
    });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('EAGAIN');
  });
});
