import { randomUUID } from 'node:crypto';
import {
  DURABLE_INBOX_LANE_LARK_MESSAGE,
  type DurableInboxStore,
  type InboxClaim,
} from './durable-coordination.js';
import {
  parseDurableLarkMessageClaim,
  type DurableLarkMessageClaim,
} from './durable-inbox-shadow.js';
import {
  parseDurableLarkAdmissionReceipt,
  type DurableLarkAdmissionReceipt,
} from './durable-lark-admission.js';

export type DurableInboxPrimaryDispatchResult =
  | { kind: 'committed'; receipt: DurableLarkAdmissionReceipt }
  | { kind: 'ignored'; reason: string }
  /**
   * `progressToken`: opaque identity of the state the retry is waiting on (e.g.
   * live worker generation). Consecutive retries carrying the same token settle
   * as ignored after `maxStalledRetries` so a stuck state cannot block its
   * partition forever.
   * `wakeKey`: the event waits for a condition this process can observe (e.g.
   * one Session finishing its turn). It is redelivered as soon as
   * {@link DurableInboxPrimaryConsumer.wakeRetry} names that key, and no later
   * than the ordinary retry delay.
   * `retryAfterMs`: an earlier, bounded redelivery hint for retries that some
   * other live replica is expected to resolve by claiming the event itself (for
   * example the Session owner). Never later than the ordinary delay. This
   * consumer then yields claiming briefly so the peer replica can win the row.
   */
  | {
      kind: 'retry';
      reason: string;
      progressToken?: string;
      wakeKey?: string;
      retryAfterMs?: number;
      /** The input never got through (e.g. provider submit receipt timed out):
       *  spend the failure budget like an error instead of waiting up to the
       *  age ceiling behind a Session that cannot start. */
      countsAsFailure?: true;
    };

export interface DurableInboxPrimaryDispatchContext {
  claim: InboxClaim;
  signal: AbortSignal;
}

export interface DurableInboxPrimaryCommit {
  message: DurableLarkMessageClaim;
  result: DurableInboxPrimaryDispatchResult;
}

export interface DurableInboxPrimaryRetry {
  message: DurableLarkMessageClaim;
  result: Extract<DurableInboxPrimaryDispatchResult, { kind: 'retry' }>;
}

export interface DurableInboxPrimaryExhausted {
  message: DurableLarkMessageClaim;
  attempts: number;
}

export interface DurableInboxPrimaryStopResult {
  kind: 'stopped' | 'timed_out';
  inFlight: number;
}

export interface DurableInboxPrimaryConsumer {
  readonly workerId: string;
  ready: Promise<void>;
  /** Claim now instead of on the next poll tick (e.g. right after this process
   * enqueued an event). Same claim path, fencing, and FIFO as the tick. */
  wake(): void;
  /** Redeliver retried events that are waiting on `wakeKey` now instead of at
   * their retry delay. Unknown keys are a no-op. */
  wakeRetry(wakeKey: string): void;
  /** Start no new claims while in-flight and parked ones run their course, so
   * live peers take the rows this process would have claimed (shutdown began). */
  pauseClaims(): void;
  /** Undo {@link pauseClaims} when the shutdown was refused and the process stays online. */
  resumeClaims(): void;
  stop(timeoutMs?: number): Promise<DurableInboxPrimaryStopResult>;
  terminate(): void;
}

export interface DurableInboxPrimaryConsumerOptions {
  store: DurableInboxStore;
  /** 生产默认值包含进程与随机 boot identity；显式值仅用于测试。 */
  workerId?: string;
  /**
   * Only claim partitions whose key starts with this value, e.g. one Lark
   * application's `lark-message-routing:<App>:`. Several bots' daemons share
   * one store; omitted means every partition of the lane.
   */
  partitionKeyPrefix?: string;
  dispatch(
    message: DurableLarkMessageClaim,
    context: DurableInboxPrimaryDispatchContext,
  ): Promise<DurableInboxPrimaryDispatchResult>;
  /** Poll period for rows this process was not woken for: retries coming due
   * and messages a peer replica received for a Session this replica owns.
   * Only one slot polls while idle, so the period is cheap. */
  intervalMs?: number;
  leaseDurationMs?: number;
  renewalIntervalMs?: number;
  retryDelayMs?: number;
  /** Stop retrying one permanently failing row before it can block the whole partition forever. */
  maxAttempts?: number;
  /** Consecutive explicit retries carrying an unchanged progressToken. */
  maxStalledRetries?: number;
  concurrency?: number;
  batchSize?: number;
  shutdownMs?: number;
  now?: () => number;
  onCommitted?: (commit: DurableInboxPrimaryCommit) => void;
  /** Runs only after the claim is durably returned to queued. Failures are
   * observational: they never complete or poison the retained Inbox row. */
  onRetried?: (retry: DurableInboxPrimaryRetry) => void | Promise<void>;
  /** Runs after a failing row was completed at the retry limit, i.e. dropped.
   * Observational like onRetried: it cannot reopen the completed row. */
  onExhausted?: (exhausted: DurableInboxPrimaryExhausted) => void | Promise<void>;
  /** Timing of one completed claim: how long the row waited to be claimed and
   * how long this replica held it. Observational only. */
  onClaimSettled?: (timing: DurableInboxPrimaryClaimTiming) => void;
  onError?: (error: unknown) => void;
}

export interface DurableInboxPrimaryClaimTiming {
  eventId: string;
  orderingKey?: string;
  attempts: number;
  /** Row created -> claimed by this replica. */
  claimWaitMs: number;
  /** Claimed -> completed. */
  heldMs: number;
}

interface Slot {
  index: number;
  running?: Promise<void>;
}

/** A retried claim that waits for its wake key. It stays claimed — and so keeps
 * its partition blocked exactly like a queued, not-yet-visible retry — until it
 * is handed back to the queue by a wake, its retry deadline, or shutdown. */
interface ParkedRetry {
  claim: InboxClaim;
  message: DurableLarkMessageClaim;
  result: Extract<DurableInboxPrimaryDispatchResult, { kind: 'retry' }>;
  wakeKey: string;
  /** When the ordinary retry would have become visible. */
  deadline: number;
  /** Resolves once the claim lease was cut to the retry window. */
  leased: Promise<'applied' | 'stale' | 'unknown'>;
  timer?: NodeJS.Timeout;
  released?: Promise<void>;
}

/** Slack between a parked retry's deadline and its shortened claim lease, so a
 * slightly late hand-back still owns the claim. */
const PARKED_RETRY_LEASE_SLACK_MS = 2_000;
/** A failing row this old is completed even when no process saw `maxAttempts`
 * failures in a row (e.g. restarts in between). Measured in time, not claims:
 * every explicit retry is also a claim, and a follow-up may legitimately wait
 * behind a long-running turn. */
const FAILING_ROW_MAX_AGE_MS = 6 * 60 * 60 * 1000;
/** Bound for the per-event failure streaks this process remembers. */
const FAILURE_STREAK_LIMIT = 4_096;
/** Floor for a dispatch-provided early retry hint, so a hint cannot spin the queue. */
const MIN_RETRY_HINT_MS = 100;
/** Margin past the peer's next poll before this consumer claims again, so the
 * peer replica has a clear window to claim a handed-back row. */
const PEER_CLAIM_YIELD_SLACK_MS = 200;

function boundedInteger(value: number, name: string, minimum: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

function workerIdFrom(value: string | undefined): string {
  const workerId = (value ?? `primary-inbox:${process.pid}:${randomUUID()}`).trim();
  if (!workerId || workerId.length > 240) {
    throw new Error('durable inbox primary workerId must contain at most 240 non-empty characters');
  }
  return workerId;
}

function timeoutPromise(ms: number): { promise: Promise<false>; cancel(): void } {
  let timer: NodeJS.Timeout | undefined;
  return {
    promise: new Promise<false>(resolve => {
      timer = setTimeout(() => resolve(false), ms);
    }),
    cancel: () => {
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
  };
}

/**
 * Provider-neutral durable inbox consumer for the primary coordination path.
 *
 * The dispatch callback must return only after the event is durably classified
 * as committed, ignored, or retry. A committed result includes the fenced
 * Session epoch/revision receipt and is revalidated against the claimed inbox
 * identity. A stale/failed claim renewal aborts the callback and prevents
 * complete/retry mutations, leaving the row recoverable after its lease.
 */
export function startDurableInboxPrimaryConsumer(
  options: DurableInboxPrimaryConsumerOptions,
): DurableInboxPrimaryConsumer {
  const workerId = workerIdFrom(options.workerId);
  // Omitted rather than `undefined` so a single-bot call carries exactly the
  // same input as before.
  const partitionScope = options.partitionKeyPrefix === undefined
    ? {}
    : { partitionKeyPrefix: options.partitionKeyPrefix };
  const intervalMs = boundedInteger(options.intervalMs ?? 100, 'intervalMs', 10, 60_000);
  const leaseDurationMs = boundedInteger(
    options.leaseDurationMs ?? 60_000,
    'leaseDurationMs',
    1_000,
    300_000,
  );
  const renewalIntervalMs = boundedInteger(
    options.renewalIntervalMs ?? Math.max(250, Math.floor(leaseDurationMs / 3)),
    'renewalIntervalMs',
    100,
    leaseDurationMs - 1,
  );
  const retryDelayMs = boundedInteger(options.retryDelayMs ?? 5_000, 'retryDelayMs', 100, 3_600_000);
  const maxAttempts = boundedInteger(options.maxAttempts ?? 16, 'maxAttempts', 1, 1_000);
  const maxStalledRetries = boundedInteger(options.maxStalledRetries ?? 3, 'maxStalledRetries', 1, 1_000);
  // eventId -> last progressToken and how many retries in a row carried it.
  // In-memory on purpose: a restart is itself progress (new worker generation).
  const stalls = new Map<string, { token: string; count: number }>();
  const MAX_TRACKED_STALLS = 1_024;
  const concurrency = boundedInteger(options.concurrency ?? 4, 'concurrency', 1, 32);
  const batchSize = boundedInteger(options.batchSize ?? 32, 'batchSize', 1, 1_000);
  const shutdownMs = boundedInteger(options.shutdownMs ?? 5_000, 'shutdownMs', 0, 300_000);
  const now = options.now ?? Date.now;
  const slots: Slot[] = Array.from({ length: concurrency }, (_, index) => ({ index }));
  const controllers = new Set<AbortController>();
  const parked = new Map<string, ParkedRetry>();
  // A crash while parked must not hide the row much longer than the retry it
  // replaces: cut the claim lease to the retry window (plus slack). A retry
  // delay that does not fit in one lease keeps the plain queued retry.
  const parkedLeaseMs = retryDelayMs + PARKED_RETRY_LEASE_SLACK_MS;
  const canParkRetries = parkedLeaseMs <= leaseDurationMs;
  let stopped = false;
  let claimsPaused = false;
  let claimsYieldUntil = 0;
  // Consecutive dispatch failures per event on this process. `claim.attempts`
  // also counts every explicit retry (busy Session, peer owner, pending
  // receipt), so only consecutive failures spend the retry budget; any explicit
  // non-failure result resets it.
  const failureStreaks = new Map<string, number>();
  let timer: NodeJS.Timeout | undefined;
  let stopPromise: Promise<DurableInboxPrimaryStopResult> | undefined;
  // Resolved by the next successful claim, so an idle tick's single probe can
  // bring the other slots in the moment it finds work.
  const claimedWaiters = new Set<() => void>();
  let slotsHoldingRows = 0;
  const notifyClaimed = (): void => {
    for (const resolve of [...claimedWaiters]) resolve();
  };
  /** Whether `probing` claimed a row before it finished; never leaves a waiter behind. */
  const claimsBefore = async (probing: Promise<void>): Promise<boolean> => {
    let resolveClaimed!: () => void;
    const claimed = new Promise<true>(resolve => { resolveClaimed = () => resolve(true); });
    claimedWaiters.add(resolveClaimed);
    try {
      return await Promise.race([probing.then(() => false as const), claimed]);
    } finally {
      claimedWaiters.delete(resolveClaimed);
    }
  };
  const reportError = (error: unknown): void => {
    try { options.onError?.(error); } catch { /* observers cannot alter claim state */ }
  };

  /** Count one failure for this row; true once it should be settled for good. */
  const recordFailure = (claim: InboxClaim): boolean => {
    const eventId = claim.event.eventId;
    const failures = (failureStreaks.get(eventId) ?? 0) + 1;
    failureStreaks.delete(eventId);
    failureStreaks.set(eventId, failures);
    if (failureStreaks.size > FAILURE_STREAK_LIMIT) {
      failureStreaks.delete(failureStreaks.keys().next().value!);
    }
    if (failures < maxAttempts && now() - claim.event.createdAt < FAILING_ROW_MAX_AGE_MS) {
      return false;
    }
    failureStreaks.delete(eventId);
    return true;
  };

  /** Complete a row that will never succeed and tell observers it was dropped. */
  const exhaustClaim = async (
    claim: InboxClaim,
    message: DurableLarkMessageClaim | undefined,
  ): Promise<void> => {
    stalls.delete(claim.event.eventId);
    const completed = await options.store.completeInboxClaim(claim);
    if (completed.kind === 'stale') {
      reportError(new Error(`durable inbox primary retry limit lost claim ${claim.event.eventId}`));
      return;
    }
    reportError(new Error(
      `durable inbox primary retry limit reached for ${claim.event.eventId} after ${claim.attempts} attempts`,
    ));
    if (message) {
      try {
        await options.onExhausted?.({ message, attempts: claim.attempts });
      } catch (observerError) {
        reportError(new Error(
          `durable inbox primary exhausted observer failed for ${claim.event.eventId}: `
          + `${observerError instanceof Error ? observerError.message : String(observerError)}`,
        ));
      }
      try {
        options.onCommitted?.({
          message,
          result: {
            kind: 'ignored',
            reason: 'durable primary retry limit reached',
          },
        });
      } catch (observerError) {
        reportError(new Error(
          `durable inbox primary commit observer failed for ${claim.event.eventId}: `
          + `${observerError instanceof Error ? observerError.message : String(observerError)}`,
        ));
      }
    }
  };

  const processClaim = async (initialClaim: InboxClaim): Promise<void> => {
    const claimedAt = now();
    const controller = new AbortController();
    controllers.add(controller);
    let claim = initialClaim;
    let ownershipLost = false;
    let renewing: Promise<void> | undefined;
    const loseOwnership = (error: unknown): void => {
      if (ownershipLost) return;
      ownershipLost = true;
      controller.abort(error);
      reportError(error);
    };
    const renew = (): void => {
      // Graceful stop halts NEW claims but must keep an admitted dispatch
      // fenced until it settles. Only termination/ownership loss aborts renew.
      if (ownershipLost || controller.signal.aborted || renewing) return;
      renewing = options.store.renewInboxClaim({ claim, leaseDurationMs })
        .then(result => {
          if (result.kind === 'stale') {
            loseOwnership(new Error(`durable inbox primary renewal lost claim ${claim.event.eventId}`));
            return;
          }
          if (result.claim) claim = result.claim;
        })
        .catch(error => {
          loseOwnership(new Error(
            `durable inbox primary renewal failed for ${claim.event.eventId}: `
            + `${error instanceof Error ? error.message : String(error)}`,
          ));
        })
        .finally(() => { renewing = undefined; });
    };
    const renewalTimer = setInterval(renew, renewalIntervalMs);
    renewalTimer.unref?.();

    let message: DurableLarkMessageClaim | undefined;
    try {
      message = parseDurableLarkMessageClaim(claim);
      const result = await options.dispatch(message, { claim, signal: controller.signal });
      clearInterval(renewalTimer);
      if (renewing) await renewing;
      if (ownershipLost || controller.signal.aborted) return;
      if (result.kind === 'retry' && result.countsAsFailure) {
        if (recordFailure(claim)) {
          await exhaustClaim(claim, message);
          return;
        }
      } else {
        failureStreaks.delete(claim.event.eventId);
      }
      if (result.kind !== 'committed' && result.kind !== 'ignored' && result.kind !== 'retry') {
        throw new Error('durable inbox primary dispatch returned an invalid receipt');
      }
      if (result.kind === 'retry') {
        const reason = result.reason.trim();
        if (!reason || reason.length > 512) {
          throw new Error('durable inbox primary retry result requires a bounded reason');
        }
        const eventId = claim.event.eventId;
        const token = typeof result.progressToken === 'string' && result.progressToken
          ? result.progressToken
          : undefined;
        if (token === undefined) {
          stalls.delete(eventId);
        } else {
          const previous = stalls.get(eventId);
          const count = previous?.token === token ? previous.count + 1 : 1;
          stalls.delete(eventId);
          if (count >= maxStalledRetries) {
            const completed = await options.store.completeInboxClaim(claim);
            if (completed.kind === 'stale') {
              loseOwnership(new Error(`durable inbox primary stalled retry lost claim ${eventId}`));
              return;
            }
            reportError(new Error(
              `durable inbox primary gave up on ${eventId} after ${count} retries without progress: ${reason}`,
            ));
            try {
              options.onCommitted?.({
                message,
                result: { kind: 'ignored', reason: `durable primary retry made no progress: ${reason}` },
              });
            } catch (error) {
              reportError(new Error(
                `durable inbox primary commit observer failed for ${eventId}: `
                + `${error instanceof Error ? error.message : String(error)}`,
              ));
            }
            return;
          }
          stalls.set(eventId, { token, count });
          if (stalls.size > MAX_TRACKED_STALLS) {
            const oldest = stalls.keys().next().value;
            if (oldest !== undefined) stalls.delete(oldest);
          }
        }
        if (result.wakeKey !== undefined) {
          const wakeKey = result.wakeKey.trim();
          if (!wakeKey || wakeKey.length > 512) {
            throw new Error('durable inbox primary retry wakeKey must be bounded');
          }
          if (!stopped && canParkRetries) {
            parkRetry(claim, message, { ...result, wakeKey }, wakeKey);
            return;
          }
        }
        if (result.retryAfterMs !== undefined
            && (!Number.isFinite(result.retryAfterMs) || result.retryAfterMs <= 0)) {
          throw new Error('durable inbox primary retryAfterMs must be a positive finite number');
        }
        const retryAfterMs = result.retryAfterMs === undefined
          ? retryDelayMs
          : Math.min(retryDelayMs, Math.max(MIN_RETRY_HINT_MS, Math.trunc(result.retryAfterMs)));
        const retried = await options.store.retryInboxClaim({
          claim,
          visibleAt: now() + retryAfterMs,
        });
        if (retried.kind === 'stale') {
          loseOwnership(new Error(`durable inbox primary retry lost claim ${claim.event.eventId}`));
          return;
        }
        if (result.retryAfterMs !== undefined) {
          claimsYieldUntil = Math.max(
            claimsYieldUntil,
            now() + retryAfterMs + intervalMs + PEER_CLAIM_YIELD_SLACK_MS,
          );
        }
        try {
          await options.onRetried?.({ message, result });
        } catch (error) {
          reportError(new Error(
            `durable inbox primary retry observer failed for ${claim.event.eventId}: `
            + `${error instanceof Error ? error.message : String(error)}`,
          ));
        }
        return;
      }
      const validatedResult: DurableInboxPrimaryDispatchResult = result.kind === 'committed'
        ? { kind: 'committed', receipt: parseDurableLarkAdmissionReceipt(result.receipt, message) }
        : result;
      if (result.kind === 'ignored' && (!result.reason.trim() || result.reason.length > 512)) {
        throw new Error('durable inbox primary ignored result requires a bounded reason');
      }
      stalls.delete(claim.event.eventId);
      const completed = await options.store.completeInboxClaim(claim);
      if (completed.kind === 'stale') {
        loseOwnership(new Error(`durable inbox primary completion lost claim ${claim.event.eventId}`));
        return;
      }
      try {
        const orderingKey = (claim.event.payload as { orderingKey?: unknown } | null)?.orderingKey;
        const settledAt = now();
        options.onClaimSettled?.({
          eventId: claim.event.eventId,
          ...(typeof orderingKey === 'string' ? { orderingKey } : {}),
          attempts: claim.attempts,
          claimWaitMs: Math.max(0, claimedAt - claim.event.createdAt),
          heldMs: Math.max(0, settledAt - claimedAt),
        });
      } catch { /* observers cannot alter the claim */ }
      try {
        options.onCommitted?.({ message, result: validatedResult });
      } catch (error) {
        reportError(new Error(
          `durable inbox primary commit observer failed for ${claim.event.eventId}: `
          + `${error instanceof Error ? error.message : String(error)}`,
        ));
      }
    } catch (error) {
      clearInterval(renewalTimer);
      if (renewing) await renewing;
      if (ownershipLost || controller.signal.aborted) return;
      reportError(error);
      if (recordFailure(claim)) {
        await exhaustClaim(claim, message);
        return;
      }
      const retried = await options.store.retryInboxClaim({
        claim,
        visibleAt: now() + retryDelayMs,
      });
      if (retried.kind === 'stale') {
        reportError(new Error(`durable inbox primary retry lost claim ${claim.event.eventId}`));
      }
    } finally {
      clearInterval(renewalTimer);
      controllers.delete(controller);
    }
  };

  /** Hand a parked claim back to the queue, visible at `visibleAt`. */
  const releaseParked = (entry: ParkedRetry, visibleAt: number): Promise<void> => {
    if (entry.released) return entry.released;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
    entry.released = (async () => {
      try {
        const leased = await entry.leased;
        if (leased === 'stale') return;
        const retried = await options.store.retryInboxClaim({ claim: entry.claim, visibleAt });
        if (retried.kind === 'stale') {
          reportError(new Error(`durable inbox primary retry lost claim ${entry.claim.event.eventId}`));
          return;
        }
        try {
          await options.onRetried?.({ message: entry.message, result: entry.result });
        } catch (error) {
          reportError(new Error(
            `durable inbox primary retry observer failed for ${entry.claim.event.eventId}: `
            + `${error instanceof Error ? error.message : String(error)}`,
          ));
        }
      } catch (error) {
        reportError(error);
      } finally {
        if (parked.get(entry.claim.event.eventId) === entry) parked.delete(entry.claim.event.eventId);
      }
    })();
    return entry.released;
  };

  const parkRetry = (
    claim: InboxClaim,
    message: DurableLarkMessageClaim,
    result: Extract<DurableInboxPrimaryDispatchResult, { kind: 'retry' }>,
    wakeKey: string,
  ): void => {
    const deadline = now() + retryDelayMs;
    const entry: ParkedRetry = {
      claim,
      message,
      result,
      wakeKey,
      deadline,
      leased: options.store.renewInboxClaim({ claim, leaseDurationMs: parkedLeaseMs }).then(
        renewed => {
          if (renewed.kind !== 'stale') return 'applied' as const;
          reportError(new Error(`durable inbox primary retry lost claim ${claim.event.eventId}`));
          return 'stale' as const;
        },
        error => {
          // The claim keeps its previous lease; the hand-back is still owned.
          reportError(error);
          return 'unknown' as const;
        },
      ),
    };
    parked.set(claim.event.eventId, entry);
    entry.timer = setTimeout(() => {
      void releaseParked(entry, now()).then(() => tick()).catch(reportError);
    }, retryDelayMs);
    entry.timer.unref?.();
  };

  const drainSlot = async (slot: Slot): Promise<void> => {
    const slotWorkerId = `${workerId}:${slot.index}`;
    for (let index = 0; index < batchSize && !stopped; index++) {
      if (claimsPaused || now() < claimsYieldUntil) return;
      let claim: InboxClaim | undefined;
      try {
        claim = await options.store.claimNextInbox({
          workerId: slotWorkerId,
          lane: DURABLE_INBOX_LANE_LARK_MESSAGE,
          leaseDurationMs,
          ...partitionScope,
        });
      } catch (error) {
        reportError(error);
        return;
      }
      if (!claim) return;
      notifyClaimed();
      if (claim.workerId !== slotWorkerId) {
        reportError(new Error(
          `durable inbox provider returned a claim owned by ${claim.workerId}`,
        ));
        return;
      }
      slotsHoldingRows++;
      try {
        await processClaim(claim);
      } finally {
        slotsHoldingRows--;
      }
    }
  };

  const startSlot = (slot: Slot): Promise<void> => {
    if (slot.running) return slot.running;
    slot.running = drainSlot(slot).finally(() => { slot.running = undefined; });
    return slot.running;
  };

  const tick = async (): Promise<void> => {
    if (stopped) return;
    // While the Inbox is idle only one slot probes: every slot polling on each
    // tick multiplies empty claims by concurrency. As soon as a slot holds a
    // row, the remaining slots join and drain in parallel.
    if (slotsHoldingRows > 0) {
      await Promise.all(slots.map(startSlot));
      return;
    }
    const probing = startSlot(slots[0]!);
    if (await claimsBefore(probing)) {
      await Promise.all(slots.map(startSlot));
    } else {
      await probing;
    }
  };

  const installInterval = (): void => {
    if (stopped || timer) return;
    timer = setInterval(() => {
      void tick().catch(reportError);
    }, intervalMs);
    timer.unref?.();
  };

  const ready = tick().catch(error => {
    reportError(error);
  }).finally(installInterval);

  const wake = (): void => {
    if (stopped) return;
    void tick().catch(reportError);
  };

  const wakeRetry = (wakeKey: string): void => {
    if (stopped) return;
    for (const entry of [...parked.values()]) {
      if (entry.wakeKey !== wakeKey || entry.released) continue;
      void releaseParked(entry, now()).then(() => tick()).catch(reportError);
    }
  };

  const terminate = (): void => {
    stopped = true;
    if (timer) clearInterval(timer);
    timer = undefined;
    // Parked claims keep their shortened lease and become claimable when it
    // expires, like a retry whose visibility time passed.
    for (const entry of parked.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    parked.clear();
    for (const controller of controllers) {
      controller.abort(new Error('durable inbox primary consumer terminated'));
    }
  };

  return {
    workerId,
    ready,
    wake,
    wakeRetry,
    pauseClaims: () => { claimsPaused = true; },
    resumeClaims: () => {
      if (!claimsPaused) return;
      claimsPaused = false;
      wake();
    },
    terminate,
    stop: (timeoutMs = shutdownMs) => {
      if (stopPromise) return stopPromise;
      stopped = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      const budget = boundedInteger(timeoutMs, 'timeoutMs', 0, 300_000);
      // Parked retries go back to the queue visible at their original deadline.
      const handedBack = [...parked.values()].map(entry => releaseParked(entry, entry.deadline));
      stopPromise = (async () => {
        const running = [
          ...slots.flatMap(slot => slot.running ? [slot.running] : []),
          ...handedBack,
        ];
        if (running.length === 0) return { kind: 'stopped', inFlight: 0 };
        if (budget === 0) {
          for (const controller of controllers) {
            controller.abort(new Error('durable inbox primary shutdown timed out'));
          }
          return { kind: 'timed_out', inFlight: running.length };
        }
        const timeout = timeoutPromise(budget);
        const drained = await Promise.race([
          Promise.allSettled(running).then(() => true as const),
          timeout.promise,
        ]);
        timeout.cancel();
        if (drained) return { kind: 'stopped', inFlight: 0 };
        for (const controller of controllers) {
          controller.abort(new Error('durable inbox primary shutdown timed out'));
        }
        return { kind: 'timed_out', inFlight: running.length };
      })();
      return stopPromise;
    },
  };
}
