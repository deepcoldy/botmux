import type { WorkerToDaemon } from '../types.js';
import type { Session } from '../types.js';
import {
  getSkillFeedbackStore,
  type TurnCompletionEventPayload,
  type ResolveTurnTerminalStatus,
} from './skill-feedback-store.js';
import type { CompatibleFeedbackStore } from './feedback-storage-types.js';

/** The terminal facts the persistence layer needs. Timing is carried end-to-end
 *  (worker → daemon → queue → store) so `completed_at` is the turn's REAL
 *  completion instant rather than the row's write time, and `duration_ms` is the
 *  CLI's own execution span. Both stay optional: an emitter that cannot vouch
 *  for a real instant sends neither, and the store falls back honestly. */
export type PersistedTurnTerminal = Pick<
  Extract<WorkerToDaemon, { type: 'turn_terminal' }>,
  'turnId' | 'dispatchAttempt' | 'status' | 'completedAtMs' | 'durationMs' | 'nativeTurnId'
>;

/** Normalize the wire's epoch-ms timing into the store's column shape. Rejects
 *  non-finite / negative values instead of writing a nonsense timestamp. */
export function turnTerminalTiming(terminal: PersistedTurnTerminal): {
  completedAt?: string;
  durationMs?: number;
} {
  const completedAtMs = terminal.completedAtMs;
  const durationMs = terminal.durationMs;
  return {
    ...(typeof completedAtMs === 'number' && Number.isFinite(completedAtMs) && completedAtMs > 0
      ? { completedAt: new Date(completedAtMs).toISOString() }
      : {}),
    ...(typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0
      ? { durationMs: Math.round(durationMs) }
      : {}),
  };
}

export async function persistTurnTerminal(input: {
  dataDir: string;
  botAppId: string;
  session: Pick<Session, 'sessionId'>;
  terminal: PersistedTurnTerminal;
  store?: CompatibleFeedbackStore;
}): Promise<TurnCompletionEventPayload | undefined> {
  const store = input.store ?? await getSkillFeedbackStore(input.dataDir);
  const normalizedNativeTurnId = input.terminal.nativeTurnId?.trim() || undefined;
  return store.recordTurnTerminal({
    botAppId: input.botAppId,
    sessionId: input.session.sessionId,
    turnId: input.terminal.turnId,
    ...(normalizedNativeTurnId ? { nativeTurnId: normalizedNativeTurnId } : {}),
    dispatchAttempt: input.terminal.dispatchAttempt,
    status: input.terminal.status,
    ...turnTerminalTiming(input.terminal),
  });
}

// ---------------------------------------------------------------------------
// Nonblocking, tracked, deduplicated turn-terminal persistence queue.
//
// The daemon's per-turn onTurnTerminal must not block the Node event loop on a
// synchronous SQLite write (node:sqlite is synchronous; a cross-process write
// lock held by a `botmux send --response-kind final` subprocess previously
// stalled the whole loop up to busy_timeout). This queue instead uses the
// store's nonblocking tryRecordTurnTerminal (busy_timeout borrowed to 0) and
// retries busy turns on a timer, yielding the loop between attempts. Work is
// tracked so graceful shutdown can drain it (fire-and-forget would drop the
// last turn's persistence if the daemon exited immediately after).
// ---------------------------------------------------------------------------

export interface EnqueueTurnTerminalInput {
  dataDir: string;
  botAppId: string;
  sessionId: string;
  terminal: PersistedTurnTerminal;
  onError?: (error: unknown) => void;
  resolveStatusAtWrite?: ResolveTurnTerminalStatus;
  /** Inject a store (tests / remote backends). Defaults to the local store. */
  store?: CompatibleFeedbackStore;
  /** Test/tuning knobs. */
  retryBaseMs?: number;
  maxRetryMs?: number;
  maxAttempts?: number;
}

interface PendingItem {
  input: EnqueueTurnTerminalInput;
  attempts: number;
  promise: Promise<void>;
  resolve: () => void;
  timer?: ReturnType<typeof setTimeout>;
}

const pending = new Map<string, PendingItem>();
// Admission gate: once shutdown drain begins we stop accepting new work so the
// drain can reach a true quiescent point. Without this, drainTurnTerminalQueue
// only snapshots the promises live at call time, but the worker may not be
// stopped yet and onTurnTerminal could enqueue AFTER the snapshot, so the drain
// could report 0 while a just-enqueued terminal is silently skipped.
let admissionClosed = false;
// Count of failure-class terminal writes (write gave up / permanent storage
// error) with NO subsequent successful write in this process. It is a HEALTH
// signal for the maintenance drain gate ("is persistence currently settling?"),
// not a lifetime error tally: a later successful write proves the pipeline
// recovered and resets it, so one historical failure cannot permanently seal
// every future migration window. Non-loss events must NOT increment it:
//  - a same-key different-status conflict loses nothing (the first status is
//    already persisting; the conflict is reported separately via onError),
//  - a shutdown-admission refusal is by design (next-boot reconcile covers it).
let failedPersistence = 0;

export function getTurnTerminalPersistenceHealth(): { pending: number; failed: number; admissionClosed: boolean } {
  return { pending: pending.size, failed: failedPersistence, admissionClosed };
}

function dedupeKey(i: EnqueueTurnTerminalInput): string {
  return `${i.botAppId}|${i.sessionId}|${i.terminal.turnId}|${i.terminal.dispatchAttempt ?? 0}`;
}

/**
 * Enqueue a turn terminal for nonblocking persistence. Returns a promise that
 * settles when the terminal is durably recorded (or permanently gives up after
 * maxAttempts). Re-enqueuing the same (bot,session,turn,attempt) while one is
 * in flight returns the existing promise — the write is idempotent, so a repeat
 * signal need not queue twice. But if the repeat carries a DIFFERENT terminal
 * status for the same key, that is a real conflict (the store would throw
 * turn_terminal_status_conflict on commit); surface it immediately via onError
 * instead of silently letting the first-arrived status win.
 * Never rejects: terminal failures are surfaced via onError and the promise
 * resolves so a caller awaiting drain cannot hang. After shutdown drain closes
 * admission, new enqueues are refused (surfaced via onError) — the daemon is
 * stopping and the durable outbox / next boot reconcile; accepting here would
 * race the drain and could be silently dropped.
 */
export function enqueueTurnTerminal(input: EnqueueTurnTerminalInput): Promise<void> {
  const key = dedupeKey(input);
  const existing = pending.get(key);
  if (existing) {
    if (existing.input.terminal.status !== input.terminal.status) {
      // Not a persistence failure: the first status is already being written
      // and the write is idempotent. Surface the disagreement, do not count it
      // as lost persistence (that would seal future maintenance windows).
      input.onError?.(new Error(
        `turn_terminal_status_conflict_enqueue:${input.terminal.turnId.slice(0, 12)}:`
        + `${existing.input.terminal.status}!=${input.terminal.status}`,
      ));
      return existing.promise;
    }
    if (!existing.input.terminal.nativeTurnId?.trim() && input.terminal.nativeTurnId?.trim()) {
      existing.input.terminal.nativeTurnId = input.terminal.nativeTurnId.trim();
    }
    return existing.promise;
  }
  if (admissionClosed) {
    // Shutdown refusal is intentional (drain must reach quiescence); next-boot
    // reconcile owns the terminal. It is not a pipeline failure, so no counter.
    input.onError?.(new Error(`turn_terminal_persist_refused_shutdown:${input.terminal.turnId.slice(0, 12)}`));
    return Promise.resolve();
  }

  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  const item: PendingItem = {
    input: { ...input, terminal: { ...input.terminal } },
    attempts: 0,
    promise,
    resolve,
  };
  pending.set(key, item);
  // Kick off asynchronously so the caller's stack unwinds first (the store
  // resolve is async, and even the first attempt must not run inline).
  queueMicrotask(() => { void attempt(key); });
  return promise;
}

/** Classify an error thrown while opening the store or attempting the write.
 *  Busy/lock and transient FS pressure are recoverable (retry within bounds);
 *  schema-newer, status conflict, and corruption are permanent (give up). */
function isPermanentPersistError(error: unknown): boolean {
  const message = String((error as { message?: unknown })?.message ?? error).toLowerCase();
  return message.includes('turn_terminal_status_conflict')
    || message.includes('skill_feedback_schema_newer')
    || message.includes('skill_feedback_schema_invalid')
    || message.includes('malformed')
    || message.includes('not a database');
}

async function attempt(key: string): Promise<void> {
  const item = pending.get(key);
  if (!item) return;
  const { input } = item;
  const maxAttempts = input.maxAttempts ?? 50;
  item.attempts += 1;
  try {
    const store = input.store ?? await getSkillFeedbackStore(input.dataDir);
    const sentNativeTurnId = input.terminal.nativeTurnId?.trim() || undefined;
    const result = await store.tryRecordTurnTerminal({
      botAppId: input.botAppId,
      sessionId: input.sessionId,
      turnId: input.terminal.turnId,
      ...(sentNativeTurnId ? { nativeTurnId: sentNativeTurnId } : {}),
      dispatchAttempt: input.terminal.dispatchAttempt,
      status: input.terminal.status,
      ...turnTerminalTiming(input.terminal),
    }, ...(input.resolveStatusAtWrite ? [input.resolveStatusAtWrite] as const : []));
    if (result.done) {
      // A successful write proves the persistence pipeline is healthy again;
      // clear any failure-class tally so a past give-up cannot block a later
      // maintenance window for the rest of this process's lifetime.
      failedPersistence = 0;
      // If a same-key duplicate supplied nativeTurnId while an earlier
      // undefined-nativeTurnId write was in flight, run one idempotent
      // follow-up write before settling so the late nativeTurnId is not lost.
      if (!sentNativeTurnId && item.input.terminal.nativeTurnId?.trim()) {
        item.attempts = 0;
        queueMicrotask(() => { void attempt(key); });
        return;
      }
      finish(key);
      return;
    }
    // Write lock busy: reschedule with capped backoff, yielding the loop.
    if (item.attempts >= maxAttempts) {
      failedPersistence += 1;
      input.onError?.(new Error(`turn_terminal_persist_gave_up:${input.terminal.turnId.slice(0, 12)}:busy_after_${item.attempts}`));
      finish(key);
      return;
    }
    scheduleRetry(key, item, input);
  } catch (error) {
    // A store-open failure (concurrent-migration lock, transient FS/ENOSPC) is
    // often recoverable: getSkillFeedbackStore evicts the rejected promise so
    // the next attempt reopens, and "next turn" will NOT re-enqueue this key —
    // so finishing here would permanently lose this terminal. Retry within
    // bounds; only a provably permanent error (schema newer, corruption) or
    // exhausting the bound gives up. A status CONFLICT is permanent for this
    // write but not a data loss (a terminal row with another status already
    // exists), so it is surfaced without tainting the health counter.
    const conflict = String((error as { message?: unknown })?.message ?? error).toLowerCase().includes('turn_terminal_status_conflict');
    if (isPermanentPersistError(error) || item.attempts >= maxAttempts) {
      if (!conflict) failedPersistence += 1;
      input.onError?.(error);
      finish(key);
      return;
    }
    input.onError?.(error); // surface each transient failure, but keep retrying
    scheduleRetry(key, item, input);
  }
}

function scheduleRetry(key: string, item: PendingItem, input: EnqueueTurnTerminalInput): void {
  const base = input.retryBaseMs ?? 25;
  const cap = input.maxRetryMs ?? 500;
  const delay = Math.min(base * item.attempts, cap);
  item.timer = setTimeout(() => { void attempt(key); }, delay);
  item.timer.unref?.();
}

function finish(key: string): void {
  const item = pending.get(key);
  if (!item) return;
  if (item.timer) clearTimeout(item.timer);
  pending.delete(key);
  item.resolve();
}

/**
 * Close admission and await all in-flight turn-terminal persistence, bounded by
 * timeoutMs. Called during graceful shutdown so the last turns are not lost.
 * Closing admission FIRST removes the race where a terminal enqueued after the
 * snapshot is skipped. Loops until the queue is truly empty (not a static
 * snapshot) so items rescheduled onto a backoff timer are also awaited. Returns
 * the count still pending when the bound elapsed (0 = fully drained).
 * Best-effort: a nonzero return is logged by the caller, not fatal — the
 * durable outbox and next-boot reconciliation cover anything not flushed.
 */
export async function drainTurnTerminalQueue(timeoutMs = 3000): Promise<number> {
  admissionClosed = true;
  if (pending.size === 0) return 0;
  // Keepalive: the queue's retry timers are unref'd (so they never hold the
  // process open on their own), and graceful shutdown invokes this drain from a
  // fire-and-forget SIGTERM handler that nobody awaits. Without a ref'd handle
  // the event loop could see "nothing left to do" and exit while an unref'd
  // retry is still pending, truncating the drain. Hold ONE ref'd timer for the
  // drain's lifetime and release it in finally.
  const keepalive = setInterval(() => { /* ref'd no-op: keep the loop alive during drain */ }, 1000);
  try {
    const deadline = Date.now() + timeoutMs;
    while (pending.size > 0 && Date.now() < deadline) {
      const remainingMs = Math.max(0, deadline - Date.now());
      const all = Promise.all([...pending.values()].map(item => item.promise));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), remainingMs); timer.unref?.(); });
      await Promise.race([all.then(() => 'drained' as const), timeout]);
      if (timer) clearTimeout(timer);
      // Re-check pending.size: items rescheduled onto a backoff timer (whose
      // promise was not in this snapshot's resolved set) are picked up next loop.
    }
    return pending.size;
  } finally {
    clearInterval(keepalive);
  }
}

/** Test-only: current in-flight count. */
export function __testOnly_pendingTurnTerminalCount(): number {
  return pending.size;
}

/** Test-only: reopen admission (drain closes it for the process otherwise). */
export function __testOnly_reopenTurnTerminalAdmission(): void {
  admissionClosed = false;
  failedPersistence = 0;
}
