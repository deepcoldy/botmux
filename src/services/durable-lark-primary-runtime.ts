import type { DurableCoordinationStore, DurableOutboxRecord, OutboxAttempt } from './durable-coordination.js';
import { durableSessionControlMaxAttempts } from './durable-lark-session-control.js';
import {
  createDurableLarkCanonicalDispatch,
  type DurableLarkCanonicalDispatchOptions,
} from './durable-lark-canonical-dispatch.js';
import {
  startDurableInboxPrimaryConsumer,
  type DurableInboxPrimaryClaimTiming,
  type DurableInboxPrimaryConsumer,
  type DurableInboxPrimaryExhausted,
  type DurableInboxPrimaryRetry,
  type DurableInboxPrimaryStopResult,
} from './durable-inbox-primary-consumer.js';
import {
  startDurableLarkPrimaryIngress,
  type DurableLarkIngressLeadership,
  type DurableLarkPrimaryIngress,
  type DurableLarkPrimaryIngressOptions,
  type DurableLarkPrimaryIngressStatus,
  type DurableLarkPrimaryIngressStopResult,
} from './durable-lark-primary-ingress.js';
import { reconcileAmbiguousLarkOutbox } from './durable-lark-outbox.js';
import {
  startDurableOutboxPump,
  type DurableOutboxDeliveryResult,
  type DurableOutboxPump,
  type DurableOutboxPumpOptions,
  type DurableOutboxPumpStopResult,
} from './durable-outbox-pump.js';
import {
  createDurableSessionFacade,
  type DurableSessionFacade,
  type DurableSessionFacadeStopResult,
} from './durable-session-facade.js';
import {
  createDurableSessionControlDispatch,
  type DurableSessionControlDispatchOptions,
} from './durable-session-control-dispatch.js';
import {
  startDurableSessionControlConsumer,
  type DurableSessionControlConsumer,
  type DurableSessionControlConsumerOptions,
  type DurableSessionControlConsumerStopResult,
} from './durable-session-control-consumer.js';

export interface DurableLarkPrimaryRuntimeOptions {
  store: DurableCoordinationStore;
  larkAppId: string;
  handleCanonical: DurableLarkCanonicalDispatchOptions['handle'];
  deliverOutbox: DurableOutboxPumpOptions['deliver'];
  onLeadershipAcquired?: (leadership: DurableLarkIngressLeadership) => void | Promise<void>;
  onLeadershipLost?: (reason: unknown) => void | Promise<void>;
  onIngressConflictKeptExisting?: DurableLarkPrimaryIngressOptions['onConflictKeptExisting'];
  resolveOrderingKey?: DurableLarkPrimaryIngressOptions['resolveOrderingKey'];
  onSessionLeaseLost?: (sessionKey: string, error: Error) => void;
  onInboxRetried?: (retry: DurableInboxPrimaryRetry) => void | Promise<void>;
  onInboxExhausted?: (exhausted: DurableInboxPrimaryExhausted) => void | Promise<void>;
  onInboxClaimSettled?: (timing: DurableInboxPrimaryClaimTiming) => void;
  /** An ambiguous outbox row was requeued inside its idempotency window. */
  onOutboxRequeued?: (record: DurableOutboxRecord) => void;
  /** An ambiguous outbox row could not be re-attempted and was abandoned. */
  onOutboxAbandoned?: (record: DurableOutboxRecord) => void;
  onError?: (error: unknown) => void;
  ingressOwnerId?: string;
  inboxWorkerId?: string;
  outboxWorkerId?: string;
  sessionOwnerId?: string;
  ingressElectionIntervalMs?: number;
  inboxIntervalMs?: number;
  /** Hold inbox claims until the replica pool completes its first successful
   * control reconciliation. Defaults to false outside the replica pool. */
  inboxInitiallyPaused?: boolean;
  outboxIntervalMs?: number;
  outboxReservationLeaseMs?: number;
  outboxAttemptTimeoutMs?: number;
  shutdownMs?: number;
  control?: {
    ownedPartitionKeys(): readonly string[];
    partitionKeyPrefix?: string;
    resolve: DurableSessionControlDispatchOptions['resolve'];
    workerId?: string;
    intervalMs?: number;
    onSettled?: DurableSessionControlConsumerOptions['onSettled'];
  };
}

export interface DurableLarkPrimaryRuntimeStopResult {
  kind: 'stopped' | 'timed_out';
  ingress: DurableLarkPrimaryIngressStopResult;
  inbox: DurableInboxPrimaryStopResult;
  outbox: DurableOutboxPumpStopResult;
  control?: DurableSessionControlConsumerStopResult;
  session: DurableSessionFacadeStopResult;
}

export interface DurableLarkPrimaryRuntime {
  readonly ingress: DurableLarkPrimaryIngress;
  readonly inbox: DurableInboxPrimaryConsumer;
  readonly outbox: DurableOutboxPump;
  readonly control?: DurableSessionControlConsumer;
  readonly session: DurableSessionFacade;
  ready: Promise<void>;
  status(): DurableLarkPrimaryIngressStatus;
  stop(timeoutMs?: number): Promise<DurableLarkPrimaryRuntimeStopResult>;
  terminate(): void;
}

/** Apply one claim-gate decision to every primary inbox in this daemon. Pausing
 * is synchronous; a Promise is returned only when an existing admission must
 * settle. Keeping this glue here lets overlap tests execute the production
 * callback rather than a test-local reimplementation. */
export function setDurablePrimaryInboxClaimsPaused(
  runtimes: readonly Pick<DurableLarkPrimaryRuntime, 'inbox'>[],
  shouldPause: boolean,
): void | Promise<void> {
  if (!shouldPause) {
    for (const runtime of runtimes) runtime.inbox.resumeClaims();
    return;
  }
  for (const runtime of runtimes) runtime.inbox.pauseClaims();
  const pending = runtimes.filter(runtime => runtime.inbox.inFlightClaims() > 0);
  if (pending.length === 0) return;
  return Promise.all(
    pending.map(runtime => runtime.inbox.pauseClaimsAndDrain()),
  ).then(() => undefined);
}

function boundedInteger(value: number, name: string, minimum: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

function primarySessionOwnsLiveRuntime(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const envelope = value as Record<string, unknown>;
  if (envelope.type !== 'botmux.session.primary'
      || !envelope.session
      || typeof envelope.session !== 'object'
      || Array.isArray(envelope.session)) return false;
  return (envelope.session as Record<string, unknown>).status === 'active';
}

/** Compose the primary data plane under one shutdown budget. */
export function startDurableLarkPrimaryRuntime(
  options: DurableLarkPrimaryRuntimeOptions,
): DurableLarkPrimaryRuntime {
  const shutdownMs = boundedInteger(options.shutdownMs ?? 10_000, 'shutdownMs', 0, 300_000);
  const reportError = (error: unknown): void => {
    try { options.onError?.(error); } catch { /* observers cannot alter reconciliation */ }
  };
  const session = createDurableSessionFacade({
    store: options.store,
    ...(options.sessionOwnerId ? { ownerId: options.sessionOwnerId } : {}),
    shutdownMs,
    keepLeaseAlive: primarySessionOwnsLiveRuntime,
    onLeaseLost: (sessionKey, error) => {
      reportError(new Error(
        `durable active Session lease lost for ${sessionKey}: ${error.message}`,
      ));
      try { options.onSessionLeaseLost?.(sessionKey, error); } catch (callbackError) {
        reportError(callbackError);
      }
    },
  });
  const dispatch = createDurableLarkCanonicalDispatch({
    facade: session,
    store: options.store,
    handle: options.handleCanonical,
    onAdmissionRetry: ({ eventId, attempt, error }) => reportError(new Error(
      `durable canonical admission attempt ${attempt} failed for ${eventId}; retrying: `
      + `${error instanceof Error ? error.message : String(error)}`,
    )),
  });
  const inbox = startDurableInboxPrimaryConsumer({
    store: options.store,
    partitionKeyPrefix: `lark-message-routing:${options.larkAppId}:`,
    dispatch,
    ...(options.inboxWorkerId ? { workerId: options.inboxWorkerId } : {}),
    ...(options.inboxIntervalMs === undefined ? {} : { intervalMs: options.inboxIntervalMs }),
    ...(options.inboxInitiallyPaused === undefined ? {} : { initiallyPaused: options.inboxInitiallyPaused }),
    shutdownMs,
    onRetried: options.onInboxRetried,
    onExhausted: options.onInboxExhausted,
    ...(options.onInboxClaimSettled ? { onClaimSettled: options.onInboxClaimSettled } : {}),
    onError: reportError,
  });
  const outbox = startDurableOutboxPump({
    store: options.store,
    larkAppId: options.larkAppId,
    deliver: options.deliverOutbox,
    ...(options.outboxWorkerId ? { workerId: options.outboxWorkerId } : {}),
    ...(options.outboxIntervalMs === undefined ? {} : { intervalMs: options.outboxIntervalMs }),
    ...(options.outboxReservationLeaseMs === undefined
      ? {}
      : { reservationLeaseMs: options.outboxReservationLeaseMs }),
    ...(options.outboxAttemptTimeoutMs === undefined
      ? {}
      : { attemptTimeoutMs: options.outboxAttemptTimeoutMs }),
    shutdownMs,
    reconcileAmbiguous: reconcileAmbiguousLarkOutbox,
    ...(options.onOutboxRequeued ? { onRequeued: options.onOutboxRequeued } : {}),
    ...(options.onOutboxAbandoned ? { onAbandoned: options.onOutboxAbandoned } : {}),
    onError: reportError,
    onLateResult: (attempt: OutboxAttempt, result: DurableOutboxDeliveryResult | Error) => {
      // Timeout already committed ambiguous. Only an exact delivered receipt
      // may reconcile that same attempt; late retry/error outcomes stay closed.
      if (result instanceof Error || result.kind !== 'delivered') return;
      void options.store.completeOutboxAttempt({ attempt, receipt: result.receipt }).then(
        mutation => {
          if (mutation.kind === 'stale') {
            reportError(new Error(
              `durable outbox late receipt lost attempt ${attempt.record.messageId}`,
            ));
          }
        },
        reportError,
      );
    },
  });
  const control = options.control
    ? startDurableSessionControlConsumer({
        store: options.store,
        ownedPartitionKeys: options.control.ownedPartitionKeys,
        ...(options.control.partitionKeyPrefix
          ? { partitionKeyPrefix: options.control.partitionKeyPrefix }
          : {}),
        dispatch: createDurableSessionControlDispatch({
          store: options.store,
          sessionOwnerId: session.ownerId,
          ownsSessionLease: sessionKey => session.ownsLease(sessionKey),
          resolve: options.control.resolve,
        }),
        maxAttemptsFor: durableSessionControlMaxAttempts,
        ...(options.control.workerId ? { workerId: options.control.workerId } : {}),
        ...(options.control.intervalMs === undefined
          ? {}
          : { intervalMs: options.control.intervalMs }),
        shutdownMs,
        ...(options.control.onSettled ? { onSettled: options.control.onSettled } : {}),
        onError: reportError,
      })
    : undefined;
  const leaderIngress = startDurableLarkPrimaryIngress({
    store: options.store,
    larkAppId: options.larkAppId,
    ...(options.ingressOwnerId ? { ownerId: options.ingressOwnerId } : {}),
    ...(options.ingressElectionIntervalMs === undefined
      ? {}
      : { electionIntervalMs: options.ingressElectionIntervalMs }),
    shutdownMs,
    ...(options.resolveOrderingKey ? { resolveOrderingKey: options.resolveOrderingKey } : {}),
    onLeadershipAcquired: options.onLeadershipAcquired,
    onLeadershipLost: options.onLeadershipLost,
    ...(options.onIngressConflictKeptExisting
      ? { onConflictKeptExisting: options.onIngressConflictKeptExisting }
      : {}),
    onError: reportError,
  });
  // A message this replica just persisted is claimed at once instead of on
  // the inbox's next poll tick; other replicas keep polling as before.
  const wakeInboxAfter = <T>(enqueued: Promise<T>): Promise<T> => enqueued.then(result => {
    inbox.wake();
    return result;
  });
  const ingress: DurableLarkPrimaryIngress = {
    ...leaderIngress,
    enqueueBeforeAck: input => wakeInboxAfter(leaderIngress.enqueueBeforeAck(input)),
    enqueueClusterBeforeAck: input => wakeInboxAfter(leaderIngress.enqueueClusterBeforeAck(input)),
  };
  let stopPromise: Promise<DurableLarkPrimaryRuntimeStopResult> | undefined;
  const ready = Promise.all([
    inbox.ready,
    outbox.ready,
    ...(control ? [control.ready] : []),
    ingress.ready,
  ]).then(() => undefined);
  const remaining = (deadline: number): number => Math.max(0, deadline - Date.now());

  return {
    ingress,
    inbox,
    outbox,
    ...(control ? { control } : {}),
    session,
    ready,
    status: () => ingress.status(),
    stop: (timeoutMs = shutdownMs) => {
      if (stopPromise) return stopPromise;
      const budget = boundedInteger(timeoutMs, 'timeoutMs', 0, 300_000);
      const deadline = Date.now() + budget;
      stopPromise = (async () => {
        const ingressResult = await ingress.stop(remaining(deadline));
        const inboxResult = await inbox.stop(remaining(deadline));
        const controlResult = control ? await control.stop(remaining(deadline)) : undefined;
        const outboxResult = await outbox.stop(remaining(deadline));
        const sessionResult = await session.stop(remaining(deadline));
        return {
          kind: ingressResult.kind === 'stopped'
            && inboxResult.kind === 'stopped'
            && (!controlResult || controlResult.kind === 'stopped')
            && outboxResult.kind === 'stopped'
            && sessionResult.kind === 'stopped'
            ? 'stopped'
            : 'timed_out',
          ingress: ingressResult,
          inbox: inboxResult,
          ...(controlResult ? { control: controlResult } : {}),
          outbox: outboxResult,
          session: sessionResult,
        };
      })();
      return stopPromise;
    },
    terminate: () => {
      ingress.terminate();
      inbox.terminate();
      control?.terminate();
      outbox.terminate();
      session.terminate();
    },
  };
}
