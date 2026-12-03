import { writeSync } from 'node:fs';
import { isStdioSinkWriteError } from './stdio-epipe-guard.js';

/**
 * Failure containment for the logger's stdout/stderr sinks (issue #4491).
 *
 * `logger.*` writes formatted lines straight to process.stdout /
 * process.stderr. When a sink is unwritable — ENOSPC on a full filesystem,
 * stderr redirected to /dev/full, EIO — the failure is delivered as an
 * ASYNCHRONOUS stream 'error' event, so the try/catch around `stream.write` at
 * the call site cannot see it. Without containment the event escalates to
 * uncaughtException and the daemon fatal guard exits(1); under a persistent
 * disk-full condition the supervisor restarts the daemon into the same
 * failure, producing a crash loop.
 *
 * {@link createSafeLogSink} closes both gaps for one sink:
 *  - synchronous throws from `write()` are caught and classified;
 *  - an 'error' listener contains the stdio-sink failure family, sharing the
 *    exact classification (`isStdioSinkWriteError`) used by
 *    installStdioEpipeGuard so the two layers never disagree;
 *  - after a contained failure the sink enters an exponential backoff window
 *    during which writes are dropped and counted, so a dead sink cannot turn
 *    every log call into a failing write / error-event storm. After the window
 *    one probe write is admitted; a failure (sync throw or async error) doubles
 *    the window ladder, capped at `maxBackoffMs`. The ladder is intentionally
 *    not reset by a write that returned synchronously — the failure may still
 *    arrive as a later 'error' event — so a persistently dead sink keeps
 *    probing at an increasingly sparse cadence until the process restarts;
 *  - a throttled emergency notice is emitted through `writeSync(2, ...)` — a
 *    raw fd write that never goes through the logger or the failing stream, so
 *    a broken stderr cannot recurse into itself. If fd 2 is itself the broken
 *    sink (e.g. stderr → /dev/full), the write throws and is swallowed.
 *
 * The 'error' listener is attached lazily on the first sink write. It
 * contains the stdio-sink family; for other errors it stays cooperative when
 * a sibling 'error' listener exists (a host handler in the bundled
 * workflow-core package, or `installStdioEpipeGuard` in botmux entries), and
 * re-throws when it is the sole listener so Node's default uncaught escalation
 * (non-zero exit) is preserved in one-shot CLI processes without the guard.
 * A synchronous throw from `stream.write` outside the family is still
 * re-thrown to the caller.
 *
 * Lazy attachment also ensures a sink that never writes (the CLI stdout sink
 * after `setSilent(true)` routes logger output to stderr) installs no
 * process-wide listener that could swallow the CLI's own JSON result-write
 * failure and turn a failed output into a successful exit code.
 */

/** Minimal writable-stream shape the safe sink needs (Node streams and test fakes both satisfy it). */
export interface LogWritableStream extends NodeJS.EventEmitter {
  write(chunk: string): boolean;
}

export interface SafeLogSinkOptions {
  /** Sink label used in the emergency notice ('stdout' / 'stderr'). */
  name?: string;
  /** Backoff after the first contained failure, in milliseconds. */
  baseBackoffMs?: number;
  /** Upper bound for the probe backoff ladder, in milliseconds. */
  maxBackoffMs?: number;
  /** Minimum interval between emergency notices, in milliseconds. */
  noticeIntervalMs?: number;
  /** Clock injection for deterministic tests. */
  now?: () => number;
  /** Emergency-notice writer injection; defaults to a guarded writeSync(2). */
  writeEmergency?: (message: string) => void;
}

export interface SafeLogSink {
  /** Write one formatted log chunk. Never throws for contained sink failures. */
  write(chunk: string): void;
  /** Chunks dropped while the sink was inside a backoff window. */
  droppedCount(): number;
  /** Contained sink failures observed (synchronous throws + async error events). */
  failureCount(): number;
}

const DEFAULT_BASE_BACKOFF_MS = 250;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
const DEFAULT_NOTICE_INTERVAL_MS = 1_000;

export function createSafeLogSink(
  stream: LogWritableStream,
  options: SafeLogSinkOptions = {},
): SafeLogSink {
  const name = options.name ?? 'stdio';
  const baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
  const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  const noticeIntervalMs = options.noticeIntervalMs ?? DEFAULT_NOTICE_INTERVAL_MS;
  const now = options.now ?? (() => Date.now());
  const writeEmergency = options.writeEmergency ?? ((message: string): void => {
    try {
      writeSync(2, message);
    } catch {
      // fd 2 may itself be the unwritable sink (e.g. stderr → /dev/full);
      // there is nowhere to report the failure, and containment must not throw.
    }
  });

  // `backoffMs` is the current ladder step; it only grows via contain() and is
  // capped. A synchronous write success does NOT reset it because the sink
  // failure can still surface as a later asynchronous 'error' event.
  let backoffMs = 0;
  let retryAt = 0;
  let lastNoticeAt = 0;
  let dropped = 0;
  let failures = 0;

  function notifyFailure(code: string): void {
    const at = now();
    if (lastNoticeAt !== 0 && at - lastNoticeAt < noticeIntervalMs) return;
    lastNoticeAt = at;
    try {
      writeEmergency(
        `[botmux] logger ${name} sink write failed (${code}); log writes are `
        + `backing off (${dropped} dropped so far)\n`,
      );
    } catch {
      // The emergency path must never break containment (an injected or raw
      // writer can fail exactly when the sink is dead).
    }
  }

  function contain(err: NodeJS.ErrnoException): void {
    failures += 1;
    backoffMs = Math.min(maxBackoffMs, backoffMs === 0 ? baseBackoffMs : backoffMs * 2);
    retryAt = now() + backoffMs;
    notifyFailure(err.code ?? 'UNKNOWN');
  }

  // The listener is attached on the first actual write rather than at
  // construction: constructing the module-level sinks in logger.ts (or
  // importing the bundled workflow-core runtime into a host) must not install
  // a process-stdio 'error' listener before the sink has written anything.
  let errorListenerAttached = false;
  // Number of 'error' listeners already on the stream when THIS sink attaches
  // (before adding its own). Captured once, because a sibling `once` wrapper
  // removes itself during dispatch before a later sink listener runs, so a
  // live listenerCount() inside the handler would undercount that sibling.
  let siblingListenersAtAttach = 0;
  function ensureErrorListener(): void {
    if (errorListenerAttached) return;
    errorListenerAttached = true;
    siblingListenersAtAttach = stream.listenerCount('error');
    stream.on('error', (err: NodeJS.ErrnoException) => {
      if (isStdioSinkWriteError(err)) {
        contain(err);
        return;
      }
      // Non-family errors preserve the stream's default escalation unless a
      // sibling listener owns the event. Two signals together cover every
      // registration topology (`.on`/`.once`, either order, stdio guard):
      //  - siblingListenersAtAttach > 0: a host/guard listener existed before
      //    this sink attached (including a `once` that may self-remove);
      //  - live listenerCount > 1: a sibling registered after attachment is
      //    still present at dispatch start.
      // Only when this sink is the sole listener in both views do we re-throw,
      // restoring Node's zero-listener uncaught escalation (RC=1) for
      // one-shot CLI processes without the stdio guard.
      if (siblingListenersAtAttach === 0 && stream.listenerCount('error') <= 1) {
        throw err;
      }
      // Otherwise stay cooperative: the sibling (host handler or stdio guard)
      // handles or re-throws; do not abort EventEmitter iteration past it.
    });
  }

  return {
    write(chunk: string): void {
      ensureErrorListener();
      const at = now();
      if (retryAt !== 0 && at < retryAt) {
        dropped += 1;
        return;
      }
      if (retryAt !== 0) {
        // Backoff elapsed: admit one probe write. Disarm the window; a failure
        // below re-arms it and continues the doubled ladder.
        retryAt = 0;
      }
      try {
        stream.write(chunk);
        // A synchronous return only means the write was accepted; the actual
        // sink failure may still arrive as an async 'error' event, so the
        // backoff ladder is deliberately left untouched here.
      } catch (err) {
        const e = err as NodeJS.ErrnoException;
        if (isStdioSinkWriteError(e)) {
          contain(e);
          return;
        }
        throw err;
      }
    },
    droppedCount: () => dropped,
    failureCount: () => failures,
  };
}
