import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type {
  DurableFencedInboxStore,
  DurableInboxEvent,
  DurableInsertResult,
  DurableSessionLeaseStore,
  SessionLease,
} from './durable-coordination.js';
import {
  durableLarkMessageEvent,
  type DurableLarkMessageEventType,
} from './durable-inbox-shadow.js';
import { durableLarkSessionControlEvent } from './durable-lark-session-control.js';
import { describeLarkMessageForDiagnostics, isLarkMessageInboxEvent } from './durable-inbox-idempotency.js';

export type DurableLarkPrimaryIngressStore = DurableFencedInboxStore & DurableSessionLeaseStore;

export interface DurableLarkIngressLeadership {
  lease: SessionLease;
  signal: AbortSignal;
}

export interface DurableLarkPrimaryIngressStatus {
  kind: 'leader' | 'standby' | 'stopped';
  epoch?: number;
}

export interface DurableLarkPrimaryIngressStopResult {
  kind: 'stopped' | 'timed_out';
  pendingPartitions: number;
  leaseReleased: boolean;
}

export interface DurableLarkPrimaryIngress {
  readonly ownerId: string;
  readonly leaseKey: string;
  ready: Promise<void>;
  status(): DurableLarkPrimaryIngressStatus;
  enqueueBeforeAck(input: {
    eventId: string;
    eventType?: DurableLarkMessageEventType;
    partitionKey: string;
    data: unknown;
    /** Only for an edit: the key its message's receive row carries. */
    orderingKey?: string;
    /** The pre-ACK detail lookup proved this update recalled; safe to skip a second lookup. */
    authoritativeRecall?: true;
  }): Promise<Exclude<DurableInsertResult, { kind: 'conflict' }>>;
  /**
   * Persist a realtime event received by any member of the Lark SDK connection
   * cluster. Unlike recovery scans, realtime delivery must not depend on the
   * single recovery-leader lease: Lark randomly selects one connected client,
   * so rejecting a standby client's event would create a p2p/WS-only gap.
   */
  enqueueClusterBeforeAck(input: {
    eventId: string;
    eventType?: DurableLarkMessageEventType;
    partitionKey: string;
    data: unknown;
    /** Only for an edit: the key its message's receive row carries. */
    orderingKey?: string;
    /** The pre-ACK detail lookup proved this update recalled; safe to skip a second lookup. */
    authoritativeRecall?: true;
  }): Promise<Exclude<DurableInsertResult, { kind: 'conflict' }>>;
  enqueueControlBeforeAck(input: {
    eventId: string;
    partitionKey: string;
    data: unknown;
  }): Promise<Exclude<DurableInsertResult, { kind: 'conflict' }>>;
  /** Realtime counterpart of enqueueControlBeforeAck for every WS replica. */
  enqueueClusterControlBeforeAck(input: {
    eventId: string;
    partitionKey: string;
    data: unknown;
  }): Promise<Exclude<DurableInsertResult, { kind: 'conflict' }>>;
  stop(timeoutMs?: number): Promise<DurableLarkPrimaryIngressStopResult>;
  terminate(): void;
}

export interface DurableLarkPrimaryIngressOptions {
  store: DurableLarkPrimaryIngressStore;
  larkAppId: string;
  /** 生产默认值包含进程与随机 boot identity；显式值仅用于测试。 */
  ownerId?: string;
  leaseDurationMs?: number;
  renewalIntervalMs?: number;
  leadershipProofMaxAgeMs?: number;
  electionIntervalMs?: number;
  ackTimeoutMs?: number;
  shutdownMs?: number;
  now?: () => number;
  monotonicNow?: () => number;
  /** Per-topic ordering key for a message row. Errors and `undefined` keep the
   * row a barrier for its whole chat partition. */
  resolveOrderingKey?: (input: {
    eventId: string;
    eventType: DurableLarkMessageEventType;
    data: unknown;
  }) => string | undefined;
  onLeadershipAcquired?: (leadership: DurableLarkIngressLeadership) => void | Promise<void>;
  onLeadershipLost?: (reason: unknown) => void | Promise<void>;
  /** A later copy of an already persisted Lark message differed from the stored
   * row; the stored row was kept and the copy acknowledged. */
  onConflictKeptExisting?: (conflict: DurableLarkIngressKeptConflict) => void;
  onError?: (error: unknown) => void;
}

export interface DurableLarkIngressKeptConflict {
  eventId: string;
  /** `recovery`: the leader's history scan; `realtime`: a WS delivery. */
  source: 'recovery' | 'realtime';
  /** Content-free summary of the copy that was not stored. */
  incoming: Record<string, string | number | boolean | null>;
  /** Conflicts kept this way since the ingress started. */
  total: number;
}

export class DurableLarkIngressNotLeaderError extends Error {
  override readonly name = 'DurableLarkIngressNotLeaderError';
}

export class DurableLarkIngressAckTimeoutError extends Error {
  override readonly name = 'DurableLarkIngressAckTimeoutError';
}

/** A reused event id whose payload is not a copy of the stored event. Says
 * nothing about the ingress lease, so it never costs the leadership. */
export class DurableLarkIngressConflictError extends Error {
  override readonly name = 'DurableLarkIngressConflictError';
}

function boundedInteger(value: number, name: string, minimum: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

function boundedIdentity(value: string, name: string, maximum: number): string {
  const normalized = value.trim();
  if (!normalized || normalized.length > maximum || /[\r\n\0]/.test(normalized)) {
    throw new Error(`${name} must contain bounded non-empty text`);
  }
  return normalized;
}

function waitWithTimeout<T>(promise: Promise<T>, timeoutMs: number, error: Error): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(error), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function larkMessageId(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const envelope = value as Record<string, unknown>;
  const nested = envelope.event;
  const message = envelope.message ?? (
    nested && typeof nested === 'object' && !Array.isArray(nested)
      ? (nested as Record<string, unknown>).message
      : undefined
  );
  if (!message) {
    const recalledMessageId = (
      nested && typeof nested === 'object' && !Array.isArray(nested)
        ? nested as Record<string, unknown>
        : envelope
    ).message_id;
    return typeof recalledMessageId === 'string' ? recalledMessageId : undefined;
  }
  if (!message || typeof message !== 'object' || Array.isArray(message)) return undefined;
  const messageId = (message as Record<string, unknown>).message_id;
  return typeof messageId === 'string' ? messageId : undefined;
}

/**
 * Own one Lark application's primary ingress lease and persist events before
 * the WS handler resolves (therefore before the SDK emits ACK).
 *
 * This component does not start a WS client itself. The leadership callbacks
 * are the only permitted place for later daemon wiring to start/stop that
 * client. Same-partition writes are chained synchronously at API entry; an ACK
 * timeout rejects the handler but leaves the actual enqueue in that chain, so a
 * redelivery becomes a duplicate instead of overtaking the original write.
 *
 * The lease reuses the public fencing primitive under a reserved key. Client
 * timestamps are strictly increasing only within one leader epoch. A later
 * store-generated sequence (or equivalent proof) is still required before the
 * daemon can claim strict ordering across leader failover.
 */
export function startDurableLarkPrimaryIngress(
  options: DurableLarkPrimaryIngressOptions,
): DurableLarkPrimaryIngress {
  const larkAppId = boundedIdentity(options.larkAppId, 'larkAppId', 256);
  if (!larkAppId.startsWith('cli_')) throw new Error('larkAppId must be a Lark application id');
  const ownerId = boundedIdentity(
    options.ownerId ?? `lark-ingress:${process.pid}:${randomUUID()}`,
    'ownerId',
    256,
  );
  const leaseKey = `botmux.ingress:lark:${larkAppId}`;
  const leaseDurationMs = boundedInteger(
    options.leaseDurationMs ?? 15_000,
    'leaseDurationMs',
    3_000,
    300_000,
  );
  const renewalIntervalMs = boundedInteger(
    options.renewalIntervalMs ?? Math.floor(leaseDurationMs / 3),
    'renewalIntervalMs',
    250,
    Math.floor(leaseDurationMs / 2),
  );
  const leadershipProofMaxAgeMs = boundedInteger(
    options.leadershipProofMaxAgeMs ?? leaseDurationMs - (renewalIntervalMs * 2),
    'leadershipProofMaxAgeMs',
    250,
    leaseDurationMs - renewalIntervalMs,
  );
  const electionIntervalMs = boundedInteger(
    options.electionIntervalMs ?? 1_000,
    'electionIntervalMs',
    100,
    60_000,
  );
  const ackTimeoutMs = boundedInteger(options.ackTimeoutMs ?? 2_000, 'ackTimeoutMs', 100, 2_500);
  const shutdownMs = boundedInteger(options.shutdownMs ?? 5_000, 'shutdownMs', 0, 300_000);
  const now = options.now ?? Date.now;
  const monotonicNow = options.monotonicNow ?? (() => performance.now());
  const partitionTails = new Map<string, Promise<void>>();
  let lease: SessionLease | undefined;
  let leadershipController: AbortController | undefined;
  let leadershipProvedAt = Number.NEGATIVE_INFINITY;
  let electionTimer: NodeJS.Timeout | undefined;
  let electionRunning: Promise<void> | undefined;
  let stopPromise: Promise<DurableLarkPrimaryIngressStopResult> | undefined;
  let stopped = false;
  let lastCreatedAt = -1;
  let leadershipLoss: Promise<void> = Promise.resolve();
  let keptConflicts = 0;

  const reportError = (error: unknown): void => {
    try { options.onError?.(error); } catch { /* observers cannot alter leadership */ }
  };

  /**
   * Same Lark message id, different stored payload. The first persisted row
   * stays canonical (per store contract) and the copy is acknowledged as a
   * duplicate so a conflicting snapshot never aborts a recovery scan or causes
   * infinite WS redelivery. Non-message events keep failing without dropping
   * the ingress leadership lease.
   */
  const resolveConflict = (
    event: DurableInboxEvent,
    source: DurableLarkIngressKeptConflict['source'],
  ): { kind: 'duplicate' } => {
    if (!isLarkMessageInboxEvent(event)) {
      throw new DurableLarkIngressConflictError(`durable Lark ingress conflicting duplicate ${event.eventId}`);
    }
    keptConflicts += 1;
    try {
      options.onConflictKeptExisting?.({
        eventId: event.eventId,
        source,
        incoming: describeLarkMessageForDiagnostics(event.payload),
        total: keptConflicts,
      });
    } catch { /* observers cannot alter ingress */ }
    return { kind: 'duplicate' };
  };

  const leadershipIsFresh = (): boolean => !!lease
    && !!leadershipController
    && !leadershipController.signal.aborted
    && monotonicNow() - leadershipProvedAt <= leadershipProofMaxAgeMs;

  const notifyLeadershipLost = (reason: unknown): Promise<void> => {
    const notify = async (): Promise<void> => {
      try {
        await options.onLeadershipLost?.(reason);
      } catch (error) {
        reportError(error);
      }
    };
    leadershipLoss = leadershipLoss.then(notify, notify);
    return leadershipLoss;
  };

  const clearLeadership = (reason: unknown): SessionLease | undefined => {
    const previous = lease;
    lease = undefined;
    leadershipProvedAt = Number.NEGATIVE_INFINITY;
    const controller = leadershipController;
    leadershipController = undefined;
    controller?.abort(reason);
    if (controller) void notifyLeadershipLost(reason);
    return previous;
  };

  const acceptLeadership = async (acquired: SessionLease): Promise<void> => {
    const controller = new AbortController();
    lease = acquired;
    leadershipController = controller;
    leadershipProvedAt = monotonicNow();
    try {
      await options.onLeadershipAcquired?.({ lease: acquired, signal: controller.signal });
    } catch (error) {
      const previous = clearLeadership(error);
      reportError(error);
      if (previous) {
        await leadershipLoss;
        try { await options.store.releaseSessionLease(previous); }
        catch (releaseError) { reportError(releaseError); }
      }
    }
  };

  const electOrRenew = async (): Promise<void> => {
    if (stopped) return;
    if (!lease) {
      await leadershipLoss;
      if (stopped) return;
      const acquired = await options.store.acquireSessionLease({
        sessionKey: leaseKey,
        ownerId,
        leaseDurationMs,
      });
      if (acquired.kind === 'occupied') return;
      if (stopped) {
        try { await options.store.releaseSessionLease(acquired.lease); }
        catch (error) { reportError(error); }
        return;
      }
      await acceptLeadership(acquired.lease);
      return;
    }
    const currentLease = lease;
    const currentController = leadershipController;
    const renewed = await options.store.renewSessionLease({ lease: currentLease, leaseDurationMs });
    if (stopped || lease !== currentLease || leadershipController !== currentController) return;
    if (renewed.kind === 'stale') {
      clearLeadership(new Error(`durable Lark ingress lost lease epoch ${currentLease.epoch}`));
      return;
    }
    lease = renewed.lease;
    leadershipProvedAt = monotonicNow();
  };

  const tickElection = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (electionRunning) return electionRunning;
    electionRunning = electOrRenew()
      .catch(error => {
        clearLeadership(error);
        reportError(error);
      })
      .finally(() => { electionRunning = undefined; });
    return electionRunning;
  };

  const installElectionTimer = (): void => {
    if (stopped || electionTimer) return;
    const delayMs = lease ? renewalIntervalMs : electionIntervalMs;
    electionTimer = setTimeout(() => {
      electionTimer = undefined;
      void tickElection().finally(installElectionTimer);
    }, delayMs);
    electionTimer.unref?.();
  };

  const ready = tickElection().finally(installElectionTimer);

  const enqueueEventBeforeAck = (
    event: DurableInboxEvent,
    partitionKey: string,
  ): Promise<Exclude<DurableInsertResult, { kind: 'conflict' }>> => {
    if (stopped || !leadershipIsFresh()) {
      if (lease && !stopped) clearLeadership(new Error('durable Lark ingress leadership proof expired'));
      return Promise.reject(new DurableLarkIngressNotLeaderError('this process is not the current Lark ingress leader'));
    }
    const controller = leadershipController!;
    const expectedEpoch = lease!.epoch;
    const previous = partitionTails.get(partitionKey) ?? Promise.resolve();
    const operation = previous.catch(() => undefined).then(async () => {
      if (stopped || controller.signal.aborted || leadershipController !== controller
          || lease?.epoch !== expectedEpoch || !leadershipIsFresh()) {
        throw new DurableLarkIngressNotLeaderError('Lark ingress leadership changed before enqueue');
      }
      const currentLease = lease;
      if (!currentLease || currentLease.epoch !== expectedEpoch) {
        throw new DurableLarkIngressNotLeaderError('Lark ingress leadership changed before enqueue');
      }
      const result = await options.store.enqueueInboxWithLease({
        lease: currentLease,
        event,
      });
      if (result.kind === 'stale_lease') {
        throw new DurableLarkIngressNotLeaderError('Lark ingress lease expired before durable enqueue');
      }
      if (result.kind === 'conflict') return resolveConflict(event, 'recovery');
      return result;
    });
    const tail = operation.then(() => undefined, error => {
      // A payload conflict is about the event, not about who leads the ingress.
      if (leadershipController === controller && !(error instanceof DurableLarkIngressConflictError)) {
        clearLeadership(error);
      }
      reportError(error);
    });
    partitionTails.set(partitionKey, tail);
    void tail.finally(() => {
      if (partitionTails.get(partitionKey) === tail) partitionTails.delete(partitionKey);
    });

    return waitWithTimeout(
      operation,
      ackTimeoutMs,
      new DurableLarkIngressAckTimeoutError(`durable Lark ingress enqueue exceeded ${ackTimeoutMs}ms`),
    );
  };

  const enqueueClusterEventBeforeAck = (
    event: DurableInboxEvent,
    partitionKey: string,
  ): Promise<Exclude<DurableInsertResult, { kind: 'conflict' }>> => {
    if (stopped) {
      return Promise.reject(new DurableLarkIngressNotLeaderError('durable Lark ingress is stopped'));
    }
    const previous = partitionTails.get(partitionKey) ?? Promise.resolve();
    const operation = previous.catch(() => undefined).then(async () => {
      if (stopped) {
        throw new DurableLarkIngressNotLeaderError('durable Lark ingress is stopped');
      }
      const result = await options.store.enqueueInbox(event);
      if (result.kind === 'conflict') return resolveConflict(event, 'realtime');
      return result;
    });
    const tail = operation.then(() => undefined, reportError);
    partitionTails.set(partitionKey, tail);
    void tail.finally(() => {
      if (partitionTails.get(partitionKey) === tail) partitionTails.delete(partitionKey);
    });
    return waitWithTimeout(
      operation,
      ackTimeoutMs,
      new DurableLarkIngressAckTimeoutError(`durable Lark ingress enqueue exceeded ${ackTimeoutMs}ms`),
    );
  };

  const buildMessageEvent = (
    input: Parameters<DurableLarkPrimaryIngress['enqueueBeforeAck']>[0],
  ): { event: ReturnType<typeof durableLarkMessageEvent>; partitionKey: string } => {
    const eventId = boundedIdentity(input.eventId, 'eventId', 1_024);
    const partitionKey = boundedIdentity(input.partitionKey, 'partitionKey', 1_024);
    if (!partitionKey.startsWith(`lark-message-routing:${larkAppId}:`)) {
      throw new Error('durable Lark ingress partition does not match the application');
    }
    const messageId = larkMessageId(input.data);
    const eventType = input.eventType ?? 'lark.im.message.receive_v1';
    const expectedReceiveEventId = `im.message.receive_v1:${larkAppId}:${messageId}`;
    const expectedUpdatedPrefix = `im.message.updated_v1:${larkAppId}:`;
    if (!messageId || !messageId.startsWith('om_') || messageId.length > 256
        || (eventType !== 'lark.im.message.receive_v1'
          && eventType !== 'lark.im.message.updated_v1'
          && eventType !== 'lark.im.message.recalled_v1')
        || (eventType === 'lark.im.message.receive_v1' && eventId !== expectedReceiveEventId)
        || (eventType === 'lark.im.message.updated_v1'
          && (!eventId.startsWith(expectedUpdatedPrefix)
            || eventId.length === expectedUpdatedPrefix.length))
        || (eventType === 'lark.im.message.recalled_v1'
          && (!eventId.startsWith(`im.message.recalled_v1:${larkAppId}:`)
            || eventId.length === `im.message.recalled_v1:${larkAppId}:`.length))
        || (eventType === 'lark.im.message.updated_v1'
          && partitionKey === `lark-message-routing:${larkAppId}:__chatless__`)) {
      throw new Error('durable Lark ingress event does not match the application message identity');
    }
    const wallNow = now();
    if (!Number.isSafeInteger(wallNow) || wallNow < 0) {
      throw new Error('durable Lark ingress clock is invalid');
    }
    const createdAt = Math.max(wallNow, lastCreatedAt + 1);
    let orderingKey: string | undefined;
    if (eventType === 'lark.im.message.updated_v1' && typeof input.orderingKey === 'string'
        && input.orderingKey.startsWith('om_') && input.orderingKey.length <= 256) {
      orderingKey = input.orderingKey;
    } else {
      try {
        orderingKey = options.resolveOrderingKey?.({ eventId, eventType, data: input.data });
      } catch {
        orderingKey = undefined;
      }
    }
    const event = durableLarkMessageEvent({
      larkAppId,
      eventType,
      eventId,
      partitionKey,
      data: input.data,
      ...(orderingKey ? { orderingKey } : {}),
      ...(input.authoritativeRecall ? { authoritativeRecall: true as const } : {}),
      now: createdAt,
    });
    lastCreatedAt = createdAt;
    return { event, partitionKey };
  };

  const enqueueBeforeAck: DurableLarkPrimaryIngress['enqueueBeforeAck'] = input => {
    try {
      const { event, partitionKey } = buildMessageEvent(input);
      return enqueueEventBeforeAck(event, partitionKey);
    } catch (error) {
      return Promise.reject(error);
    }
  };

  const enqueueClusterBeforeAck: DurableLarkPrimaryIngress['enqueueClusterBeforeAck'] = input => {
    try {
      const { event, partitionKey } = buildMessageEvent(input);
      return enqueueClusterEventBeforeAck(event, partitionKey);
    } catch (error) {
      return Promise.reject(error);
    }
  };

  const buildControlEvent = (
    input: Parameters<DurableLarkPrimaryIngress['enqueueControlBeforeAck']>[0],
  ): { event: ReturnType<typeof durableLarkSessionControlEvent>; partitionKey: string } => {
    const partitionKey = boundedIdentity(input.partitionKey, 'partitionKey', 1_024);
    const wallNow = now();
    if (!Number.isSafeInteger(wallNow) || wallNow < 0) {
      throw new Error('durable Lark ingress clock is invalid');
    }
    const createdAt = Math.max(wallNow, lastCreatedAt + 1);
    const event = durableLarkSessionControlEvent({
      larkAppId,
      eventId: boundedIdentity(input.eventId, 'eventId', 1_024),
      partitionKey,
      data: input.data,
      now: createdAt,
    });
    lastCreatedAt = createdAt;
    return { event, partitionKey };
  };

  const enqueueControlBeforeAck: DurableLarkPrimaryIngress['enqueueControlBeforeAck'] = input => {
    try {
      const { event, partitionKey } = buildControlEvent(input);
      return enqueueEventBeforeAck(event, partitionKey);
    } catch (error) {
      return Promise.reject(error);
    }
  };

  const enqueueClusterControlBeforeAck: DurableLarkPrimaryIngress['enqueueClusterControlBeforeAck'] = input => {
    try {
      const { event, partitionKey } = buildControlEvent(input);
      return enqueueClusterEventBeforeAck(event, partitionKey);
    } catch (error) {
      return Promise.reject(error);
    }
  };

  const terminate = (): void => {
    stopped = true;
    if (electionTimer) clearTimeout(electionTimer);
    electionTimer = undefined;
    clearLeadership(new Error('durable Lark ingress terminated'));
  };

  return {
    ownerId,
    leaseKey,
    ready,
    enqueueBeforeAck,
    enqueueClusterBeforeAck,
    enqueueControlBeforeAck,
    enqueueClusterControlBeforeAck,
    status: () => stopped
      ? { kind: 'stopped' }
      : leadershipIsFresh() && lease
        ? { kind: 'leader', epoch: lease.epoch }
        : { kind: 'standby' },
    terminate,
    stop: (timeoutMs = shutdownMs) => {
      if (stopPromise) return stopPromise;
      const budget = boundedInteger(timeoutMs, 'timeoutMs', 0, 300_000);
      stopped = true;
      if (electionTimer) clearTimeout(electionTimer);
      electionTimer = undefined;
      const deadlineMarker = Symbol('durable Lark ingress shutdown deadline');
      let deadlineTimer: NodeJS.Timeout | undefined;
      const deadline = budget === 0
        ? Promise.resolve(deadlineMarker)
        : new Promise<typeof deadlineMarker>(resolve => {
            deadlineTimer = setTimeout(() => resolve(deadlineMarker), budget);
            deadlineTimer.unref?.();
          });
      stopPromise = (async () => {
        try {
          const pending = [...partitionTails.values()];
          const activeLeadershipLoss = leadershipLoss;
          const drain = Promise.allSettled([
            ...(electionRunning ? [electionRunning] : []),
            ...pending,
            activeLeadershipLoss,
          ]);
          const drained = await Promise.race([
            drain.then(() => true),
            deadline.then(() => false),
          ]);
          if (!drained) {
            clearLeadership(new Error('durable Lark ingress shutdown timed out'));
            return {
              kind: 'timed_out',
              pendingPartitions: partitionTails.size,
              leaseReleased: false,
            };
          }
          const previous = clearLeadership(new Error('durable Lark ingress stopped'));
          const cleaned = await Promise.race([
            leadershipLoss.then(() => true),
            deadline.then(() => false),
          ]);
          if (!cleaned) {
            return { kind: 'timed_out', pendingPartitions: 0, leaseReleased: false };
          }
          if (!previous) return { kind: 'stopped', pendingPartitions: 0, leaseReleased: true };
          if (budget === 0) {
            return { kind: 'timed_out', pendingPartitions: 0, leaseReleased: false };
          }
          const release = Promise.resolve(options.store.releaseSessionLease(previous)).then(
            released => ({ kind: 'released' as const, released }),
            error => ({ kind: 'failed' as const, error }),
          );
          const outcome = await Promise.race([
            release,
            deadline.then(() => ({ kind: 'deadline' as const })),
          ]);
          if (outcome.kind === 'deadline') {
            return { kind: 'timed_out', pendingPartitions: 0, leaseReleased: false };
          }
          if (outcome.kind === 'failed') {
            reportError(outcome.error);
            return { kind: 'timed_out', pendingPartitions: 0, leaseReleased: false };
          }
          return {
            kind: 'stopped',
            pendingPartitions: 0,
            leaseReleased: outcome.released.kind === 'applied' || outcome.released.kind === 'stale',
          };
        } finally {
          if (deadlineTimer) clearTimeout(deadlineTimer);
        }
      })();
      return stopPromise;
    },
  };
}
