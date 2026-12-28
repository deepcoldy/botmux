import { logger } from '../utils/logger.js';

/**
 * Synchronous posix_spawn failures that can be produced by an executable which
 * is being replaced in place. ENOENT is deliberately absent: a missing entry is
 * reported asynchronously and has different recovery semantics. EACCES,
 * EINVAL, EAGAIN and resource/quota failures are permanent for this retry too.
 */
export type TransientWorkerSpawnErrorCode = 'EBADMACHO' | 'ENOEXEC' | 'ETXTBSY';

const TRANSIENT_CODES = new Set<TransientWorkerSpawnErrorCode>(['EBADMACHO', 'ENOEXEC', 'ETXTBSY']);
const TRANSIENT_MESSAGE = /\b(EBADMACHO|ENOEXEC|ETXTBSY)\b/;

/** Only the exact synchronous spawn catches may mark an error. The WeakSet is
 * intentionally separate from the textual classifier: an unrelated adapter or
 * persistence error which happens to contain "ENOEXEC" is never retryable. */
const synchronousSpawnFailures = new WeakSet<object>();

export function transientWorkerSpawnErrorCode(error: unknown): TransientWorkerSpawnErrorCode | undefined {
  if (!error || (typeof error !== 'object' && typeof error !== 'function')) return undefined;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string') {
    // An explicit permanent errno wins over transient-looking text in a path or
    // message (for example EACCES for a file named "ENOEXEC").
    return TRANSIENT_CODES.has(code as TransientWorkerSpawnErrorCode)
      ? code as TransientWorkerSpawnErrorCode
      : undefined;
  }
  const message = error instanceof Error ? error.message : String(error);
  return TRANSIENT_MESSAGE.exec(message)?.[1] as TransientWorkerSpawnErrorCode | undefined;
}

/** Mark only after workerSpawnerImpl/spawnWorker threw before returning a child. */
export function markTransientWorkerSpawnError(error: unknown): TransientWorkerSpawnErrorCode | undefined {
  const code = transientWorkerSpawnErrorCode(error);
  if (code && error && (typeof error === 'object' || typeof error === 'function')) {
    synchronousSpawnFailures.add(error as object);
  }
  return code;
}

export function isTransientWorkerSpawnError(error: unknown): error is Error {
  return !!error && (typeof error === 'object' || typeof error === 'function')
    && synchronousSpawnFailures.has(error as object);
}

/** Four total attempts over fourteen seconds; no configuration surface. */
const DEFAULT_RETRY_DELAYS_MS = [2_000, 4_000, 8_000] as const;

export interface TransientWorkerSpawnRetryOptions {
  label: string;
  /** Millisecond delays are injectable so tests never wait in real seconds. */
  retryDelaysMs?: readonly number[];
  signal?: AbortSignal;
  /** Rechecked before and after every delay (close/replace/external wake). */
  shouldRetry?: () => boolean;
  /** Per-attempt caller compensation, before yielding to the event loop. */
  beforeRetry?: (context: {
    error: unknown;
    code: TransientWorkerSpawnErrorCode;
    retry: number;
    maxRetries: number;
    delayMs: number;
  }) => void;
  /** Last marked failure after the full bounded budget, before rethrowing it. */
  onExhausted?: (context: {
    error: unknown;
    code: TransientWorkerSpawnErrorCode;
    attempts: number;
  }) => void;
  /** Aborted after a marked failure, before any further spawn attempt. */
  onAborted?: (context: {
    error: unknown;
    code: TransientWorkerSpawnErrorCode;
  }) => void;
}

async function waitForRetry(delayMs: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  return new Promise(resolve => {
    let timer: NodeJS.Timeout | undefined;
    const finish = (completed: boolean): void => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(completed);
    };
    const onAbort = (): void => finish(false);
    timer = setTimeout(() => finish(true), delayMs);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    // An abort between the first check and listener registration must not hang.
    if (signal?.aborted) onAbort();
  });
}

/**
 * Depth of synchronous operations owned by withTransientWorkerSpawnRetry.
 * The capacity layer only installs its same-boot drain fence for a head whose
 * spawn failure is owned by an explicit bounded retry. Background drains and
 * other direct launchers keep the legacy rollback reason, so their periodic
 * dequeue retries are unchanged. The depth is cleared before every backoff
 * await: the flag must never leak into an unrelated session's drain tick.
 *
 * This helper is synchronous by contract: if operation() returned a promise
 * whose continuation spawned, ownership would no longer be observable.
 */
let retryOwnedDepth = 0;

export function isTransientWorkerSpawnRetryOwned(): boolean {
  return retryOwnedDepth > 0;
}

/**
 * Retry a synchronous, pre-admission worker launch without blocking the daemon
 * event loop. The operation itself stays synchronous: if it returns, even with
 * a deferred admission, this helper never second-guesses that ownership. Only
 * an error marked by the real spawn catch can enter the bounded backoff loop.
 */
export async function withTransientWorkerSpawnRetry<T>(
  operation: (attempt: number) => T,
  options: TransientWorkerSpawnRetryOptions,
): Promise<T> {
  const delays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  let attempt = 0;
  for (;;) {
    let outcome: { ok: true; value: T } | { ok: false; error: unknown };
    retryOwnedDepth++;
    try {
      outcome = { ok: true, value: operation(attempt) };
    } catch (error) {
      outcome = { ok: false, error };
    } finally {
      retryOwnedDepth--;
    }
    if (outcome.ok) return outcome.value;
    const error = outcome.error;
    const code = isTransientWorkerSpawnError(error) ? transientWorkerSpawnErrorCode(error) : undefined;
    if (!code) throw error;
    if (attempt >= delays.length) {
      logger.error(
        `[${options.label}] Worker executable spawn remained unavailable (${code}) `
        + `after ${attempt + 1} attempts; preserving the original delivery failure path: `
        + `${error instanceof Error ? error.message : String(error)}`,
      );
      options.onExhausted?.({ error, code, attempts: attempt + 1 });
      throw error;
    }
    if (options.signal?.aborted || options.shouldRetry?.() === false) {
      if (options.signal?.aborted) options.onAborted?.({ error, code });
      throw error;
    }
    const delayMs = Math.max(0, Math.floor(delays[attempt]!));
    const retry = attempt + 1;
    options.beforeRetry?.({ error, code, retry, maxRetries: delays.length, delayMs });
    logger.warn(
      `[${options.label}] Worker executable is being replaced (${code}); `
      + `retry ${retry}/${delays.length} in ${delayMs}ms; synchronous spawn returned no child process`,
    );
    if (!await waitForRetry(delayMs, options.signal) || options.signal?.aborted) {
      options.onAborted?.({ error, code });
      throw error;
    }
    if (options.shouldRetry?.() === false) throw error;
    attempt++;
  }
}
