/**
 * Contain stdio stream failures that must not take the process down.
 *
 * When botmux runs under pm2, the daemon's and each worker's stdout/stderr are
 * pipes to the pm2 God daemon (→ out_file / error_file). If the reader end
 * detaches — pm2 log streaming stops, the God daemon restarts, `botmux logs`
 * is piped to a command that exits early (e.g. `| head`), or the terminal
 * closes mid-stream — the next write fails with EPIPE. Because a piped
 * stdout/stderr is a Socket, the failed write surfaces as an 'error' event;
 * with no listener Node escalates it to an uncaughtException.
 *
 * That is fatal for botmux: daemon and worker both exit on an uncaught error (so a broken pipe would
 * take down a live CLI session). The real logs are captured by pm2's out/err
 * files regardless, so the correct behavior is to drop the failed write
 * silently and keep running rather than crash.
 *
 * Two classification tiers are kept deliberately separate:
 *
 *  - {@link isIgnorableStreamError} — the broken-pipe / destroyed-stream family.
 *    These codes are safe to ignore for ANY stream error that reaches a process
 *    backstop (the worker uncaughtException handler, the unhandledRejection
 *    guard, the atomcode and qoder runner stdio listeners), which is why those
 *    call sites keep using this narrow set unchanged.
 *  - {@link isStdioSinkWriteError} — the process's own stdout/stderr LOG SINK
 *    family: the pipe family plus ENOSPC / EDQUOT / EROFS / EIO, i.e. "the
 *    log sink is unwritable and retrying cannot help until the environment
 *    changes" (filesystem full, quota exceeded, read-only mount, device I/O
 *    error; reproduced by redirecting stderr to /dev/full, whose writes fail
 *    with ENOSPC). A logger write failing for these reasons must never escalate
 *    to the daemon fatal guard: under a persistent disk-full condition the
 *    supervisor would restart the daemon into the same failure and loop
 *    (issue #4491). This wider tier is used ONLY by the stdio guard listener
 *    attached to process.stdout/stderr and by the logger's own safe sink
 *    (src/utils/logger-sink.ts).
 *
 * {@link attachStreamErrorGuard} installs the wider tier on a stream. Errors
 * outside it are re-thrown so genuinely unexpected stream errors still surface
 * (the same outcome as having no listener at all for these codes). The daemon
 * fatal guard's uncaughtException → writeSync(2) → process.exit(1) recovery
 * policy is intentionally untouched.
 */

/**
 * Error codes that mean "the other end of a stream went away" or the stream is
 * already destroyed. Benign for a long-lived process whose real logs live in
 * pm2's files, and safe to suppress in generic process-level backstops.
 */
const IGNORED_STREAM_ERROR_CODES = new Set([
  'EPIPE',
  'ERR_STREAM_DESTROYED',
  'ECONNRESET',
  'EOF',
]);

/**
 * Additional codes for a process's OWN stdout/stderr log sink being unusable.
 * Scoped to the stdio guard / logger safe sink — deliberately NOT merged into
 * the generic classifier used by worker/rejection backstops, where an ENOSPC
 * may instead originate from a business store and must keep the existing
 * fatal teardown / exit policy.
 */
const UNWRITABLE_STDIO_SINK_CODES = new Set([
  'ENOSPC', // no space left on device (full log filesystem; /dev/full)
  'EDQUOT', // disk quota exceeded
  'EROFS', // read-only filesystem
  'EIO', // device I/O error
]);

let installed = false;

/** True if `err` is a broken-pipe-class stream error safe to swallow anywhere. */
export function isIgnorableStreamError(err: NodeJS.ErrnoException | null | undefined): boolean {
  return !!err && IGNORED_STREAM_ERROR_CODES.has(err.code ?? '');
}

/**
 * True if `err` is a failure of the process's own stdout/stderr LOG sink that
 * is safe to contain at the logging boundary: the broken-pipe family plus
 * sink-unwritable codes (ENOSPC / EDQUOT / EROFS / EIO). Used only by the
 * stdio guard listener and the logger safe sink.
 */
export function isStdioSinkWriteError(err: NodeJS.ErrnoException | null | undefined): boolean {
  if (isIgnorableStreamError(err)) return true;
  return !!err && UNWRITABLE_STDIO_SINK_CODES.has(err.code ?? '');
}

/**
 * Attach a stdio-sink-tolerant 'error' listener to a single stream. Exported
 * for unit testing with an injected EventEmitter.
 */
export function attachStreamErrorGuard(stream: NodeJS.EventEmitter): void {
  stream.on('error', (err: NodeJS.ErrnoException) => {
    if (isStdioSinkWriteError(err)) return;
    // Not a known stdio-sink failure — re-throw so genuinely unexpected stream
    // errors still surface (same outcome as having no listener at all).
    throw err;
  });
}

/**
 * Install the guard on process.stdout/stderr. Idempotent — safe to call from
 * multiple entry points (daemon, worker). Returns true if it installed this
 * call, false if it was already installed.
 *
 * `streams` defaults to the real process streams; it is parameterized only so
 * unit tests can inject fakes without touching the test runner's own stdio.
 */
export function installStdioEpipeGuard(
  streams: NodeJS.EventEmitter[] = [process.stdout, process.stderr],
): boolean {
  if (installed) return false;
  installed = true;
  for (const stream of streams) attachStreamErrorGuard(stream);
  return true;
}
