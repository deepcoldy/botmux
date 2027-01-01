import { randomUUID } from 'node:crypto';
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

export type TransientWorkerSpawnRetryTerminalReason = 'exhausted' | 'aborted' | 'invalidated' | 'rejected' | 'permanent_error';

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
  /** Optional async preparation executed AFTER the backoff delay and
   *  immediately BEFORE the next synchronous retry attempt. Awaited in-band;
   *  any thrown error aborts the retry loop and propagates to the caller. */
  afterBackoff?: (context: {
    error: unknown;
    code: TransientWorkerSpawnErrorCode;
    retry: number;
    maxRetries: number;
  }) => Promise<void> | void;
  /** Exactly one terminal exit after a marked failure established retry ownership.
   * The error is the terminal cause; code is the latest marked spawn errno. */
  onTerminal?: (context: {
    error: unknown;
    code: TransientWorkerSpawnErrorCode;
    attempts: number;
    reason: TransientWorkerSpawnRetryTerminalReason;
    retryOwner: string;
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

interface RetryOwnership {
  id: string;
  lastTransientCode?: TransientWorkerSpawnErrorCode;
  unspawnedWorkerGenerations: Map<string, number>;
  originalInputs: Map<string, unknown>;
}

/** Synchronous operation stack. Each retry operation has its own frame; the
 * stack is empty during backoff, so concurrent sessions cannot leak ownership,
 * generation reuse or input snapshots into one another. */
const retryOwnershipStack: RetryOwnership[] = [];
function activeRetryOwnership(): RetryOwnership | undefined {
  return retryOwnershipStack[retryOwnershipStack.length - 1];
}

export function isTransientWorkerSpawnRetryOwned(): boolean {
  return activeRetryOwnership() !== undefined;
}

export function transientWorkerSpawnRetryOwner(): string | undefined {
  return activeRetryOwnership()?.id;
}

/** True only after an earlier attempt in this same retry operation proved that
 * its synchronous spawn returned no child. A first permanent failure must keep
 * the legacy direct-launch behavior. */
export function isTransientWorkerSpawnRetryRecovering(): boolean {
  return activeRetryOwnership()?.lastTransientCode !== undefined;
}

/** Remember the exact generation whose real spawn catch proved no child was
 * returned. Direct drains have no active frame and therefore record nothing. */
export function noteUnspawnedWorkerGenerationForRetry(sessionId: string, workerGeneration: number): void {
  activeRetryOwnership()?.unspawnedWorkerGenerations.set(sessionId, workerGeneration);
}

/** A later attempt may reuse only the generation recorded by this same retry
 * frame. The caller additionally verifies both runtime and persisted current
 * generations before selecting it. */
export function reusableUnspawnedWorkerGenerationForRetry(sessionId: string): number | undefined {
  const active = activeRetryOwnership();
  if (!active?.lastTransientCode) return undefined;
  return active.unspawnedWorkerGenerations.get(sessionId);
}

/** Preserve the capacity-admission input before LinkRefs/group-context freeze
 * mutates launch data. Nested fork calls receive a fresh clone, and every later
 * attempt starts from the same immutable original snapshot. */
export function workerSpawnRetryInputForAttempt<T>(sessionId: string, input: T): T {
  const active = activeRetryOwnership();
  if (!active) return input;
  if (!active.originalInputs.has(sessionId)) {
    active.originalInputs.set(sessionId, structuredClone(input));
    return input;
  }
  return structuredClone(active.originalInputs.get(sessionId)) as T;
}

/**
 * Retry a synchronous, pre-admission worker launch without blocking the daemon
 * event loop. The operation itself stays synchronous. Accepted/deferred returns
 * end retry ownership; an exact false/"rejected" return after a marked failure
 * is a terminal admission rejection and receives the same settlement callback.
 * Only an error marked by the real spawn catch can enter the bounded backoff loop.
 */
export async function withTransientWorkerSpawnRetry<T>(
  operation: (attempt: number) => T,
  options: TransientWorkerSpawnRetryOptions,
): Promise<T> {
  const delays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const ownership: RetryOwnership = { id: randomUUID(), unspawnedWorkerGenerations: new Map(), originalInputs: new Map() };
  let attempt = 0;
  let terminalReason: TransientWorkerSpawnRetryTerminalReason = 'permanent_error';
  let terminalNotified = false;
  const notifyTerminal = (error: unknown, reason: TransientWorkerSpawnRetryTerminalReason): void => {
    if (terminalNotified || !ownership.lastTransientCode) return;
    terminalNotified = true;
    options.onTerminal?.({
      error, code: ownership.lastTransientCode, attempts: attempt + 1, reason, retryOwner: ownership.id,
    });
  };
  try {
    for (;;) {
      terminalReason = 'permanent_error';
      let outcome: { ok: true; value: T } | { ok: false; error: unknown };
      retryOwnershipStack.push(ownership);
      try {
        outcome = { ok: true, value: operation(attempt) };
      } catch (error) {
        outcome = { ok: false, error };
      } finally {
        retryOwnershipStack.pop();
      }
      if (outcome.ok) {
        const value = outcome.value as unknown;
        if (ownership.lastTransientCode && (value === false || value === 'rejected')) {
          notifyTerminal(new Error('Worker spawn retry ended with a rejected admission'), 'rejected');
        }
        return outcome.value;
      }
      const error = outcome.error;
      const code = isTransientWorkerSpawnError(error) ? transientWorkerSpawnErrorCode(error) : undefined;
      if (!code) throw error;
      ownership.lastTransientCode = code;
      if (attempt >= delays.length) {
        terminalReason = 'exhausted';
        logger.error(
          `[${options.label}] Worker executable spawn remained unavailable (${code}) `
          + `after ${attempt + 1} attempts; preserving the original delivery failure path: `
          + `${error instanceof Error ? error.message : String(error)}`,
        );
        throw error;
      }
      if (options.signal?.aborted) {
        terminalReason = 'aborted';
        throw error;
      }
      if (options.shouldRetry?.() === false) {
        terminalReason = 'invalidated';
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
        terminalReason = 'aborted';
        throw error;
      }
      if (options.shouldRetry?.() === false) {
        terminalReason = 'invalidated';
        throw error;
      }
      if (options.afterBackoff) {
        await options.afterBackoff({ error, code, retry, maxRetries: delays.length });
        if (options.signal?.aborted) {
          terminalReason = 'aborted';
          throw error;
        }
        if (options.shouldRetry?.() === false) {
          terminalReason = 'invalidated';
          throw error;
        }
      }
      attempt++;
    }
  } catch (error) {
    notifyTerminal(error, terminalReason);
    throw error;
  }
}
