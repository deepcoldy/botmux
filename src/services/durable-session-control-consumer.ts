import { randomUUID } from 'node:crypto';
import {
  DURABLE_INBOX_LANE_SESSION_CONTROL,
  type DurableInboxStore,
  type InboxClaim,
} from './durable-coordination.js';
import {
  parseDurableSessionControlClaim,
  type DurableLarkSessionControlClaim,
} from './durable-lark-session-control.js';
import {
  DurableSessionControlDeferredError,
  DurableSessionControlOwnerHandoffError,
} from './durable-session-control-errors.js';

export type DurableSessionControlDispatchResult =
  | { kind: 'settled' }
  | { kind: 'ignored'; reason: string };

export interface DurableSessionControlDispatchContext {
  claim: InboxClaim;
  signal: AbortSignal;
}

export interface DurableSessionControlConsumerOptions {
  store: DurableInboxStore;
  /** 每次 claim 前回读；只返回当前 Pod 可以执行的 session-control 分区。 */
  ownedPartitionKeys(): readonly string[];
  /**
   * Optional failover discovery scope. Exact locally-owned partitions are
   * always attempted first; the prefix is only consulted when no exact claim
   * is available.
   */
  partitionKeyPrefix?: string;
  dispatch(
    control: DurableLarkSessionControlClaim,
    context: DurableSessionControlDispatchContext,
  ): Promise<DurableSessionControlDispatchResult>;
  workerId?: string;
  intervalMs?: number;
  leaseDurationMs?: number;
  renewalIntervalMs?: number;
  retryDelayMs?: number;
  /** Fast requeue used only when a prefix failover raced the exact owner. */
  ownerHandoffRetryDelayMs?: number;
  /** Slow retry for provider-authority probes that intentionally made no
   * mutation because the remote was live or its state was inconclusive. */
  deferredRetryDelayMs?: number;
  /**
   * Per-control claim budget. undefined (the default, and the answer for
   * lifecycle controls) keeps retrying until the control settles; a number
   * settles the control as ignored once that many claims have failed, so a
   * best-effort control cannot block its partition's FIFO forever.
   */
  maxAttemptsFor?(control: DurableLarkSessionControlClaim): number | undefined;
  /** Give an exact local owner time to claim before cluster-prefix failover. */
  fallbackClaimIntervalMs?: number;
  concurrency?: number;
  batchSize?: number;
  shutdownMs?: number;
  now?: () => number;
  onSettled?: (input: {
    control: DurableLarkSessionControlClaim;
    result: DurableSessionControlDispatchResult;
  }) => void;
  onError?: (error: unknown) => void;
}

export interface DurableSessionControlConsumerStopResult {
  kind: 'stopped' | 'timed_out';
  inFlight: number;
}

export interface DurableSessionControlConsumer {
  readonly workerId: string;
  ready: Promise<void>;
  stop(timeoutMs?: number): Promise<DurableSessionControlConsumerStopResult>;
  terminate(): void;
}

interface Slot {
  index: number;
  running?: Promise<void>;
}

// SqliteDurableCoordinationStore deliberately caps one filtered claim at 256
// unique partitions so the generated IN clause stays bounded. A bot can own
// many more persisted (especially closed) Sessions, so the consumer must page
// that ownership set instead of forwarding it wholesale and disabling the
// entire control lane once the 257th Session appears.
const MAX_PARTITION_KEYS_PER_CLAIM = 256;

function boundedInteger(value: number, name: string, minimum: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

function normalizedPartitionKeys(values: readonly string[]): string[] {
  if (!Array.isArray(values) || values.length > 10_000) {
    throw new Error('ownedPartitionKeys must return at most 10000 partitions');
  }
  const unique = new Set<string>();
  for (const value of values) {
    const normalized = value.trim();
    if (!normalized || normalized.length > 1_024 || /[\r\n\0]/.test(normalized)) {
      throw new Error('ownedPartitionKeys returned an invalid partition');
    }
    unique.add(normalized);
  }
  return [...unique];
}

function timeoutPromise(ms: number): { promise: Promise<false>; cancel(): void } {
  let timer: NodeJS.Timeout | undefined;
  return {
    promise: new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), ms); }),
    cancel: () => {
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
  };
}

function deferredRetryBackoff(baseMs: number, attempts: number): number {
  const exponent = Math.min(Math.max(attempts - 1, 0), 6);
  return Math.min(3_600_000, baseMs * (2 ** exponent));
}

/**
 * Owner-routed control consumer。Inbox claim 只保证 lane/partition FIFO；真正的
 * Session fencing、外部副作用 attempt 和 canonical Session 提交由 dispatch 回调完成。
 * 回调只有在这些状态都持久化后才能返回 settled，不能把“已丢进内存队列”当成功。
 */
export function startDurableSessionControlConsumer(
  options: DurableSessionControlConsumerOptions,
): DurableSessionControlConsumer {
  const workerId = (
    options.workerId ?? `session-control:${process.pid}:${randomUUID()}`
  ).trim();
  if (!workerId || workerId.length > 240) {
    throw new Error('durable session control workerId must contain at most 240 non-empty characters');
  }
  const intervalMs = boundedInteger(options.intervalMs ?? 500, 'intervalMs', 10, 60_000);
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
  const ownerHandoffRetryDelayMs = boundedInteger(
    options.ownerHandoffRetryDelayMs ?? 100,
    'ownerHandoffRetryDelayMs',
    10,
    5_000,
  );
  const deferredRetryDelayMs = boundedInteger(
    options.deferredRetryDelayMs ?? 60_000,
    'deferredRetryDelayMs',
    1_000,
    3_600_000,
  );
  const fallbackClaimIntervalMs = boundedInteger(
    options.fallbackClaimIntervalMs ?? 1_000,
    'fallbackClaimIntervalMs',
    0,
    60_000,
  );
  const concurrency = boundedInteger(options.concurrency ?? 4, 'concurrency', 1, 32);
  const batchSize = boundedInteger(options.batchSize ?? 32, 'batchSize', 1, 1_000);
  const shutdownMs = boundedInteger(options.shutdownMs ?? 5_000, 'shutdownMs', 0, 300_000);
  const now = options.now ?? Date.now;
  const partitionKeyPrefix = options.partitionKeyPrefix?.trim();
  if (options.partitionKeyPrefix !== undefined
      && (!partitionKeyPrefix || partitionKeyPrefix.length > 1_024 || /[\r\n\0]/.test(partitionKeyPrefix))) {
    throw new Error('partitionKeyPrefix must contain at most 1024 non-empty characters');
  }
  const slots: Slot[] = Array.from({ length: concurrency }, (_, index) => ({ index }));
  const controllers = new Set<AbortController>();
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let stopPromise: Promise<DurableSessionControlConsumerStopResult> | undefined;
  let partitionCursor = 0;
  let lastFallbackClaimAt = now();
  let fallbackWindowOpen = false;
  let fallbackProbeInFlight = false;

  const reportError = (error: unknown): void => {
    try { options.onError?.(error); } catch { /* observers cannot alter claim state */ }
  };

  const nextOwnedPartitionBatch = (): string[] => {
    const partitionKeys = normalizedPartitionKeys(options.ownedPartitionKeys());
    if (partitionKeys.length <= MAX_PARTITION_KEYS_PER_CLAIM) {
      partitionCursor = 0;
      return partitionKeys;
    }
    if (partitionCursor >= partitionKeys.length) partitionCursor = 0;
    const nextCursor = Math.min(
      partitionCursor + MAX_PARTITION_KEYS_PER_CLAIM,
      partitionKeys.length,
    );
    const batch = partitionKeys.slice(partitionCursor, nextCursor);
    partitionCursor = nextCursor === partitionKeys.length ? 0 : nextCursor;
    return batch;
  };

  const processClaim = async (
    initialClaim: InboxClaim,
    claimSource: 'exact' | 'prefix-probe' | 'prefix-fanout',
  ): Promise<void> => {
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
      if (ownershipLost || controller.signal.aborted || renewing) return;
      renewing = options.store.renewInboxClaim({ claim, leaseDurationMs })
        .then(result => {
          if (result.kind === 'stale') {
            loseOwnership(new Error(`durable session control renewal lost ${claim.event.eventId}`));
            return;
          }
          if (result.claim) claim = result.claim;
        })
        .catch(error => loseOwnership(new Error(
          `durable session control renewal failed for ${claim.event.eventId}: `
          + `${error instanceof Error ? error.message : String(error)}`,
        )))
        .finally(() => { renewing = undefined; });
    };
    const renewalTimer = setInterval(renew, renewalIntervalMs);
    renewalTimer.unref?.();

    let control: DurableLarkSessionControlClaim | undefined;
    try {
      control = parseDurableSessionControlClaim(claim);
      const result = await options.dispatch(control, { claim, signal: controller.signal });
      clearInterval(renewalTimer);
      if (renewing) await renewing;
      if (ownershipLost || controller.signal.aborted) return;
      if (result.kind !== 'settled' && result.kind !== 'ignored') {
        throw new Error('durable session control dispatch returned an invalid result');
      }
      if (result.kind === 'ignored' && (!result.reason.trim() || result.reason.length > 512)) {
        throw new Error('durable session control ignored result requires a bounded reason');
      }
      const completed = await options.store.completeInboxClaim(claim);
      if (completed.kind === 'stale') {
        loseOwnership(new Error(`durable session control completion lost ${claim.event.eventId}`));
        return;
      }
      try { options.onSettled?.({ control, result }); }
      catch (error) { reportError(error); }
      if (claimSource === 'prefix-probe') {
        // Only a fully settled prefix probe proves that this fallback window
        // contains canonical-only work which may safely use idle fanout slots.
        fallbackWindowOpen = true;
      }
    } catch (error) {
      clearInterval(renewalTimer);
      if (renewing) await renewing;
      if (ownershipLost || controller.signal.aborted) return;
      reportError(error);
      if (claimSource !== 'exact'
          && error instanceof DurableSessionControlOwnerHandoffError) {
        // A prefix probe raced a still-live exact owner. Close the shared
        // fallback fanout immediately so idle slots do not starve the exact
        // owner's filtered claim.
        fallbackWindowOpen = false;
        lastFallbackClaimAt = now();
      } else if (claimSource === 'prefix-probe') {
        // Unknown/provider failures are not authority to widen a prefix probe
        // into concurrent fallback claims.
        fallbackWindowOpen = false;
      }
      const maxAttempts = control ? options.maxAttemptsFor?.(control) : undefined;
      if (control && maxAttempts !== undefined && claim.attempts >= maxAttempts) {
        const completed = await options.store.completeInboxClaim(claim);
        if (completed.kind === 'stale') {
          reportError(new Error(`durable session control retry limit lost ${claim.event.eventId}`));
          return;
        }
        reportError(new Error(
          `durable session control retry limit reached for ${claim.event.eventId} after ${claim.attempts} attempts`,
        ));
        try {
          options.onSettled?.({
            control,
            result: { kind: 'ignored', reason: 'durable session control retry limit reached' },
          });
        } catch (observerError) { reportError(observerError); }
        return;
      }
      const delayMs = error instanceof DurableSessionControlOwnerHandoffError
        ? ownerHandoffRetryDelayMs
        : error instanceof DurableSessionControlDeferredError
          ? deferredRetryBackoff(deferredRetryDelayMs, claim.attempts)
          : retryDelayMs;
      const retried = await options.store.retryInboxClaim({
        claim,
        visibleAt: now() + delayMs,
      });
      if (retried.kind === 'stale') {
        reportError(new Error(`durable session control retry lost ${claim.event.eventId}`));
      }
    } finally {
      clearInterval(renewalTimer);
      if (claimSource === 'prefix-probe') fallbackProbeInFlight = false;
      controllers.delete(controller);
    }
  };

  const drainSlot = async (slot: Slot): Promise<void> => {
    const slotWorkerId = `${workerId}:${slot.index}`;
    for (let index = 0; index < batchSize && !stopped; index++) {
      let claim: InboxClaim | undefined;
      let claimSource: 'exact' | 'prefix-probe' | 'prefix-fanout' | undefined;
      try {
        const partitionKeys = nextOwnedPartitionBatch();
        let prefixClaimAttempted = false;
        if (partitionKeyPrefix
            && !fallbackWindowOpen
            && !fallbackProbeInFlight
            && now() - lastFallbackClaimAt >= fallbackClaimIntervalMs) {
          // Give exact owners the initial interval, then reserve exactly one
          // prefix-first probe. Other slots may continue exact-owner work, but
          // cannot join prefix fanout until this probe settles successfully.
          fallbackProbeInFlight = true;
          lastFallbackClaimAt = now();
          prefixClaimAttempted = true;
          try {
            claim = await options.store.claimNextInbox({
              workerId: slotWorkerId,
              lane: DURABLE_INBOX_LANE_SESSION_CONTROL,
              partitionKeyPrefix,
              leaseDurationMs,
            });
            if (claim) claimSource = 'prefix-probe';
            else fallbackProbeInFlight = false;
          } catch (error) {
            fallbackProbeInFlight = false;
            throw error;
          }
        }
        if (!claim && partitionKeys.length > 0) {
          claim = await options.store.claimNextInbox({
            workerId: slotWorkerId,
            lane: DURABLE_INBOX_LANE_SESSION_CONTROL,
            partitionKeys,
            leaseDurationMs,
          });
          if (claim) claimSource = 'exact';
        }
        if (!claim && partitionKeyPrefix && fallbackWindowOpen && !prefixClaimAttempted) {
          claim = await options.store.claimNextInbox({
            workerId: slotWorkerId,
            lane: DURABLE_INBOX_LANE_SESSION_CONTROL,
            partitionKeyPrefix,
            leaseDurationMs,
          });
          if (claim) claimSource = 'prefix-fanout';
          else {
            // The canonical-only backlog is drained. Restore the grace period
            // before a future row may use broad prefix discovery.
            fallbackWindowOpen = false;
            lastFallbackClaimAt = now();
          }
        }
        if (partitionKeys.length === 0 && !partitionKeyPrefix) return;
      } catch (error) {
        reportError(error);
        return;
      }
      if (!claim) return;
      if (claim.workerId !== slotWorkerId) {
        reportError(new Error(`durable session control claim belongs to ${claim.workerId}`));
        return;
      }
      if (!claimSource) {
        reportError(new Error('durable session control claim source is unavailable'));
        return;
      }
      await processClaim(claim, claimSource);
    }
  };

  const startSlot = (slot: Slot): Promise<void> => {
    if (slot.running) return slot.running;
    slot.running = drainSlot(slot).finally(() => { slot.running = undefined; });
    return slot.running;
  };

  const tick = async (): Promise<void> => {
    if (stopped) return;
    await Promise.all(slots.map(startSlot));
  };

  const installInterval = (): void => {
    if (stopped || timer) return;
    timer = setInterval(() => { void tick().catch(reportError); }, intervalMs);
    timer.unref?.();
  };

  const ready = tick().catch(reportError).finally(installInterval);

  const terminate = (): void => {
    stopped = true;
    if (timer) clearInterval(timer);
    timer = undefined;
    for (const controller of controllers) {
      controller.abort(new Error('durable session control consumer terminated'));
    }
  };

  return {
    workerId,
    ready,
    terminate,
    stop: (timeoutMs = shutdownMs) => {
      if (stopPromise) return stopPromise;
      stopped = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      const budget = boundedInteger(timeoutMs, 'timeoutMs', 0, 300_000);
      stopPromise = (async () => {
        const running = slots.flatMap(slot => slot.running ? [slot.running] : []);
        if (running.length === 0) return { kind: 'stopped', inFlight: 0 };
        if (budget === 0) {
          for (const controller of controllers) {
            controller.abort(new Error('durable session control shutdown timed out'));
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
          controller.abort(new Error('durable session control shutdown timed out'));
        }
        return { kind: 'timed_out', inFlight: running.length };
      })();
      return stopPromise;
    },
  };
}
