/**
 * Pure, clock-injectable throttle for repetitive topic-index synchronization
 * error logs.
 *
 * When the underlying SQLite index is temporarily unavailable (permission
 * error, locked database, transient I/O error), repeated scheduler retries
 * would otherwise emit identical `[ERROR]` lines into `topic-index-err.log` on
 * every attempt. This throttle:
 * - emits immediately on the first error, on any error message change, or on
 *   the first error after a successful sync recovery;
 * - collapses identical repeats within `intervalMs` (default 60s) and emits
 *   one summary line carrying `(suppressed N repeats)` once the window elapses;
 * - guards against wall-clock backward jumps (`now < lastEmitAt`) by resetting
 *   the window rather than silencing errors indefinitely.
 */

export const DEFAULT_SYNC_ERROR_LOG_INTERVAL_MS = 60_000;

export const TOPIC_INDEX_SYNC_FAILED_PREFIX = '[topic-index] sync failed; retry on next change or full check';

export interface SyncErrorLogThrottleOptions {
  /** Minimum interval between repeated identical error logs. Default 60s. */
  intervalMs?: number;
  now?: () => number;
}

export interface SyncErrorLogDecision {
  emit: boolean;
  /** Normalized error message extracted from the thrown value. */
  message: string;
  /** Number of identical errors suppressed since the previous emission. */
  suppressed: number;
}

export interface SyncErrorRecoverySummary {
  /** Last error message observed before synchronization succeeded. */
  message: string;
  /** Total consecutive failed syncs before recovery. */
  totalFailures: number;
  /** Identical repeats folded across the whole failure episode. */
  suppressedRepeats: number;
}

export interface SyncErrorLogSink {
  error(msg: string, ...args: unknown[]): void;
  info(msg: string, ...args: unknown[]): void;
}

export function formatSyncErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.name;
  }
  return String(error);
}

export function formatThrottledSyncErrorDetail(
  decision: Pick<SyncErrorLogDecision, 'message' | 'suppressed'>,
): string {
  return decision.suppressed > 0
    ? `${decision.message} (suppressed ${decision.suppressed} repeats)`
    : decision.message;
}

export class SyncErrorLogThrottle {
  private lastMessage: string | null = null;
  private lastEmitAt = Number.NEGATIVE_INFINITY;
  private suppressed = 0;
  private suppressedEpisode = 0;
  private consecutiveFailures = 0;
  private readonly intervalMs: number;
  private readonly now: () => number;

  constructor(opts: SyncErrorLogThrottleOptions = {}) {
    const rawInterval = opts.intervalMs ?? DEFAULT_SYNC_ERROR_LOG_INTERVAL_MS;
    this.intervalMs = Number.isFinite(rawInterval) && rawInterval >= 0
      ? rawInterval
      : DEFAULT_SYNC_ERROR_LOG_INTERVAL_MS;
    this.now = opts.now ?? (() => Date.now());
  }

  record(error: unknown): SyncErrorLogDecision {
    const message = formatSyncErrorMessage(error);
    const current = this.now();
    this.consecutiveFailures += 1;

    if (this.lastMessage !== message || current < this.lastEmitAt) {
      this.lastMessage = message;
      this.lastEmitAt = current;
      this.suppressed = 0;
      return { emit: true, message, suppressed: 0 };
    }

    if (current - this.lastEmitAt < this.intervalMs) {
      this.suppressed += 1;
      this.suppressedEpisode += 1;
      return { emit: false, message, suppressed: this.suppressed };
    }

    const prevSuppressed = this.suppressed;
    this.lastEmitAt = current;
    this.suppressed = 0;
    return { emit: true, message, suppressed: prevSuppressed };
  }

  recordSuccess(): SyncErrorRecoverySummary | null {
    if (this.lastMessage === null) return null;
    const summary: SyncErrorRecoverySummary = {
      message: this.lastMessage,
      totalFailures: this.consecutiveFailures,
      suppressedRepeats: this.suppressedEpisode,
    };
    this.reset();
    return summary;
  }

  reset(): void {
    this.lastMessage = null;
    this.lastEmitAt = Number.NEGATIVE_INFINITY;
    this.suppressed = 0;
    this.suppressedEpisode = 0;
    this.consecutiveFailures = 0;
  }
}

export function createTopicIndexSyncLogHandlers(
  sink: SyncErrorLogSink,
  opts: SyncErrorLogThrottleOptions = {},
): { onError(error: unknown): void; onSuccess(): void } {
  const throttle = new SyncErrorLogThrottle(opts);
  return {
    onError(error: unknown): void {
      const decision = throttle.record(error);
      if (!decision.emit) return;
      sink.error(TOPIC_INDEX_SYNC_FAILED_PREFIX, formatThrottledSyncErrorDetail(decision));
    },
    onSuccess(): void {
      const recovered = throttle.recordSuccess();
      if (recovered && recovered.suppressedRepeats > 0) {
        sink.info(
          `[topic-index] sync recovered after ${recovered.totalFailures} failures (suppressed ${recovered.suppressedRepeats} repeats)`,
        );
      }
    },
  };
}
