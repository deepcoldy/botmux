import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DurableInboxStore,
  DurableJson,
  InboxClaim,
  InboxClaimMutationResult,
} from '../src/services/durable-coordination.js';
import {
  startDurableInboxPrimaryConsumer,
  type DurableInboxPrimaryDispatchResult,
} from '../src/services/durable-inbox-primary-consumer.js';
import type { DurableLarkMessageClaim } from '../src/services/durable-inbox-shadow.js';
import { durableLarkAdmissionReceipt } from '../src/services/durable-lark-admission.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function sqliteStore(now: () => number): SqliteDurableCoordinationStore {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-primary-inbox-'));
  tempDirs.push(dir);
  return new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function claim(messageId: string, payload?: unknown): InboxClaim {
  return {
    event: {
      eventId: `im.message.receive_v1:cli_test:${messageId}`,
      partitionKey: 'lark-message-routing:cli_test:oc_test',
      payload: (payload ?? {
        version: 1,
        type: 'lark.im.message.receive_v1',
        larkAppId: 'cli_test',
        event: { message: { message_id: messageId } },
      }) as DurableJson,
      visibleAt: 1,
      createdAt: 1,
    },
    workerId: 'unassigned',
    claimEpoch: 1,
    claimUntil: 60_000,
    attempts: 1,
  };
}

function committed(message: DurableLarkMessageClaim): Extract<
  DurableInboxPrimaryDispatchResult,
  { kind: 'committed' }
> {
  const sessionKey = `${message.messageId}::${message.larkAppId}`;
  return {
    kind: 'committed',
    receipt: durableLarkAdmissionReceipt({
      message,
      lease: {
        sessionKey,
        ownerId: 'session-owner-boot',
        epoch: 3,
        leaseUntil: 60_000,
      },
      record: {
        sessionKey,
        revision: 5,
        value: { status: 'active' },
        updatedAt: 10_000,
      },
    }),
  };
}

function inboxStore(input: {
  claims: InboxClaim[];
  completed?: InboxClaim[];
  retried?: Array<{ claim: InboxClaim; visibleAt: number }>;
}): DurableInboxStore {
  return {
    enqueueInbox: vi.fn(),
    claimNextInbox: vi.fn(async ({ workerId }) => {
      const next = input.claims.shift();
      return next ? { ...next, workerId } : undefined;
    }),
    renewInboxClaim: vi.fn(async ({ claim: current, leaseDurationMs }) => ({
      kind: 'applied',
      claim: { ...current, claimUntil: current.claimUntil + leaseDurationMs },
    })),
    completeInboxClaim: vi.fn(async current => {
      input.completed?.push(current);
      return { kind: 'applied' } as InboxClaimMutationResult;
    }),
    retryInboxClaim: vi.fn(async retry => {
      input.retried?.push(retry);
      return { kind: 'applied' } as InboxClaimMutationResult;
    }),
  };
}

describe('durable inbox primary consumer', () => {
  it('completes only after committed or explicitly ignored dispatch receipts', async () => {
    const completed: InboxClaim[] = [];
    const store = inboxStore({
      claims: [claim('om_commit'), claim('om_ignore')],
      completed,
    });
    const dispatch = vi.fn(async message => message.messageId === 'om_commit'
      ? committed(message)
      : { kind: 'ignored' as const, reason: 'not addressed to this bot' });
    const commits: string[] = [];
    const receipts: number[] = [];
    const consumer = startDurableInboxPrimaryConsumer({
      store,
      workerId: 'primary-boot',
      concurrency: 1,
      intervalMs: 60_000,
      dispatch,
      onCommitted: ({ message, result }) => {
        commits.push(message.messageId);
        if (result.kind === 'committed') receipts.push(result.receipt.sessionRevision);
      },
    });
    await consumer.ready;

    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(dispatch.mock.calls[0][0]).toMatchObject({
      messageId: 'om_commit',
      data: { message: { message_id: 'om_commit' } },
    });
    expect(completed.map(item => item.event.eventId)).toEqual([
      'im.message.receive_v1:cli_test:om_commit',
      'im.message.receive_v1:cli_test:om_ignore',
    ]);
    expect(commits).toEqual(['om_commit', 'om_ignore']);
    expect(receipts).toEqual([5]);
    expect(store.completeInboxClaim).toHaveBeenCalledTimes(2);
    expect(store.retryInboxClaim).not.toHaveBeenCalled();
    await consumer.stop();
  });

  it('retries an invalid envelope without exposing it to dispatch', async () => {
    const retried: Array<{ claim: InboxClaim; visibleAt: number }> = [];
    const store = inboxStore({
      claims: [claim('om_invalid', { version: 2 })],
      retried,
    });
    const dispatch = vi.fn();
    const errors: unknown[] = [];
    const consumer = startDurableInboxPrimaryConsumer({
      store,
      workerId: 'primary-boot',
      concurrency: 1,
      intervalMs: 60_000,
      retryDelayMs: 2_000,
      now: () => 10_000,
      dispatch,
      onError: error => errors.push(error),
    });
    await consumer.ready;

    expect(dispatch).not.toHaveBeenCalled();
    expect(store.completeInboxClaim).not.toHaveBeenCalled();
    expect(retried).toHaveLength(1);
    expect(retried[0].visibleAt).toBe(12_000);
    expect(errors).toHaveLength(1);
    await consumer.stop();
  });

  it('retries a dispatch failure while the claim is still owned', async () => {
    const retried: Array<{ claim: InboxClaim; visibleAt: number }> = [];
    const store = inboxStore({ claims: [claim('om_retry')], retried });
    const consumer = startDurableInboxPrimaryConsumer({
      store,
      workerId: 'primary-boot',
      concurrency: 1,
      intervalMs: 60_000,
      retryDelayMs: 500,
      now: () => 5_000,
      dispatch: async () => { throw new Error('durable admission unavailable'); },
      onError: () => { throw new Error('observer failure'); },
    });
    await consumer.ready;

    expect(store.completeInboxClaim).not.toHaveBeenCalled();
    expect(retried).toHaveLength(1);
    expect(retried[0].visibleAt).toBe(5_500);
    await consumer.stop();
  });

  it('requeues an explicit busy result without reporting a dispatch error', async () => {
    const retried: Array<{ claim: InboxClaim; visibleAt: number }> = [];
    // Explicit retry is a wait-state, not a failing attempt. Even an already
    // high attempt count must not hit the generic poison-row completion path.
    const busy = { ...claim('om_busy'), attempts: 999 };
    const store = inboxStore({ claims: [busy], retried });
    const errors: unknown[] = [];
    const commits: DurableInboxPrimaryDispatchResult[] = [];
    const consumer = startDurableInboxPrimaryConsumer({
      store,
      workerId: 'primary-boot',
      concurrency: 1,
      intervalMs: 60_000,
      retryDelayMs: 750,
      maxAttempts: 1,
      now: () => 9_000,
      dispatch: async () => ({ kind: 'retry', reason: 'session has an unfinished turn' }),
      onCommitted: ({ result }) => commits.push(result),
      onError: error => errors.push(error),
    });
    await consumer.ready;

    expect(store.completeInboxClaim).not.toHaveBeenCalled();
    expect(retried).toHaveLength(1);
    expect(retried[0].visibleAt).toBe(9_750);
    expect(commits).toHaveLength(0);
    expect(errors).toHaveLength(0);
    await consumer.stop();
  });

  it('lets another consumer slot commit while one partition head is explicitly busy', async () => {
    const completed: InboxClaim[] = [];
    const retried: Array<{ claim: InboxClaim; visibleAt: number }> = [];
    const busy = claim('om_busy_partition');
    busy.event.partitionKey = 'lark-message-routing:cli_test:oc_busy';
    const independent = claim('om_independent_partition');
    independent.event.partitionKey = 'lark-message-routing:cli_test:oc_independent';
    const store = inboxStore({ claims: [busy, independent], completed, retried });
    const consumer = startDurableInboxPrimaryConsumer({
      store,
      workerId: 'primary-boot',
      concurrency: 2,
      intervalMs: 60_000,
      now: () => 2_000,
      dispatch: async message => message.messageId === 'om_busy_partition'
        ? { kind: 'retry', reason: 'session has an unfinished turn' }
        : committed(message),
    });
    await consumer.ready;

    expect(retried.map(item => item.claim.event.partitionKey)).toEqual([
      'lark-message-routing:cli_test:oc_busy',
    ]);
    expect(completed.map(item => item.event.partitionKey)).toEqual([
      'lark-message-routing:cli_test:oc_independent',
    ]);
    await consumer.stop();
  });

  it('requeues a transient failure in SQLite with an incremented attempt', async () => {
    let now = 100;
    const store = sqliteStore(() => now);
    const event = claim('om_sqlite_retry').event;
    await store.enqueueInbox(event);
    const consumer = startDurableInboxPrimaryConsumer({
      store,
      workerId: 'primary-boot',
      concurrency: 1,
      intervalMs: 60_000,
      retryDelayMs: 500,
      now: () => now,
      dispatch: async () => { throw new Error('capture store unavailable'); },
    });
    await consumer.ready;

    expect(await store.claimNextInbox({
      workerId: 'too-early',
      leaseDurationMs: 1_000,
    })).toBeUndefined();
    now = 600;
    await expect(store.claimNextInbox({
      workerId: 'after-delay',
      leaseDurationMs: 1_000,
    })).resolves.toMatchObject({
      event: { eventId: event.eventId },
      attempts: 2,
    });
    await consumer.stop();
    await store.close();
  });

  it('settles an exhausted failure and continues with the next row', async () => {
    const completed: InboxClaim[] = [];
    const retried: Array<{ claim: InboxClaim; visibleAt: number }> = [];
    const exhausted = { ...claim('om_exhausted'), attempts: 3 };
    const store = inboxStore({
      claims: [exhausted, claim('om_after_exhausted')],
      completed,
      retried,
    });
    const commits: DurableInboxPrimaryDispatchResult[] = [];
    const errors: unknown[] = [];
    const consumer = startDurableInboxPrimaryConsumer({
      store,
      workerId: 'primary-boot',
      concurrency: 1,
      intervalMs: 60_000,
      maxAttempts: 3,
      dispatch: async message => {
        if (message.messageId === 'om_exhausted') throw new Error('provider unavailable');
        return committed(message);
      },
      onCommitted: ({ result }) => commits.push(result),
      onError: error => errors.push(error),
    });
    await consumer.ready;

    expect(completed.map(item => item.event.eventId)).toEqual([
      'im.message.receive_v1:cli_test:om_exhausted',
      'im.message.receive_v1:cli_test:om_after_exhausted',
    ]);
    expect(retried).toHaveLength(0);
    expect(commits[0]).toEqual({
      kind: 'ignored',
      reason: 'durable primary retry limit reached',
    });
    expect(commits[1]?.kind).toBe('committed');
    expect(errors.some(error => String(error).includes('retry limit reached'))).toBe(true);
    await consumer.stop();
  });

  it('keeps polling after a transient claim failure', async () => {
    vi.useFakeTimers();
    try {
      const completed: InboxClaim[] = [];
      const store = inboxStore({ claims: [claim('om_recovered')], completed });
      const fallback = vi.mocked(store.claimNextInbox).getMockImplementation()!;
      vi.mocked(store.claimNextInbox)
        .mockRejectedValueOnce(new Error('provider unavailable'))
        .mockImplementation(fallback);
      const errors: unknown[] = [];
      const consumer = startDurableInboxPrimaryConsumer({
        store,
        workerId: 'primary-boot',
        concurrency: 1,
        intervalMs: 10,
        dispatch: async message => committed(message),
        onError: error => errors.push(error),
      });
      await consumer.ready;
      expect(errors).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(10);
      expect(completed).toHaveLength(1);
      await consumer.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses an unproven dispatch receipt instead of completing the row', async () => {
    const retried: Array<{ claim: InboxClaim; visibleAt: number }> = [];
    const store = inboxStore({ claims: [claim('om_unproven')], retried });
    const consumer = startDurableInboxPrimaryConsumer({
      store,
      workerId: 'primary-boot',
      concurrency: 1,
      intervalMs: 60_000,
      now: () => 8_000,
      dispatch: async () => ({ kind: 'queued' } as never),
    });
    await consumer.ready;

    expect(store.completeInboxClaim).not.toHaveBeenCalled();
    expect(retried).toHaveLength(1);
    await consumer.stop();
  });

  it('refuses a bare committed marker without a fenced Session receipt', async () => {
    const retried: Array<{ claim: InboxClaim; visibleAt: number }> = [];
    const store = inboxStore({ claims: [claim('om_bare_commit')], retried });
    const consumer = startDurableInboxPrimaryConsumer({
      store,
      workerId: 'primary-boot',
      concurrency: 1,
      intervalMs: 60_000,
      now: () => 8_000,
      dispatch: async () => ({ kind: 'committed' } as never),
    });
    await consumer.ready;

    expect(store.completeInboxClaim).not.toHaveBeenCalled();
    expect(retried).toHaveLength(1);
    await consumer.stop();
  });

  it('refuses a committed receipt copied from another inbox event', async () => {
    const retried: Array<{ claim: InboxClaim; visibleAt: number }> = [];
    const store = inboxStore({ claims: [claim('om_expected')], retried });
    const consumer = startDurableInboxPrimaryConsumer({
      store,
      workerId: 'primary-boot',
      concurrency: 1,
      intervalMs: 60_000,
      now: () => 8_000,
      dispatch: async message => {
        const result = committed(message);
        return {
          ...result,
          receipt: {
            ...result.receipt,
            eventId: 'im.message.receive_v1:cli_test:om_other',
          },
        };
      },
    });
    await consumer.ready;

    expect(store.completeInboxClaim).not.toHaveBeenCalled();
    expect(retried).toHaveLength(1);
    await consumer.stop();
  });

  it('does not retry a completed row when the observer callback fails', async () => {
    const store = inboxStore({ claims: [claim('om_observer')] });
    const errors: unknown[] = [];
    const consumer = startDurableInboxPrimaryConsumer({
      store,
      workerId: 'primary-boot',
      concurrency: 1,
      intervalMs: 60_000,
      dispatch: async message => committed(message),
      onCommitted: () => { throw new Error('observer unavailable'); },
      onError: error => errors.push(error),
    });
    await consumer.ready;

    expect(store.completeInboxClaim).toHaveBeenCalledOnce();
    expect(store.retryInboxClaim).not.toHaveBeenCalled();
    expect(errors.some(error => String(error).includes('commit observer failed'))).toBe(true);
    await consumer.stop();
  });

  it('renews a long dispatch and completes with the latest claim proof', async () => {
    vi.useFakeTimers();
    try {
      const completed: InboxClaim[] = [];
      const store = inboxStore({ claims: [claim('om_long')], completed });
      const started = deferred<void>();
      const admission = deferred<void>();
      const consumer = startDurableInboxPrimaryConsumer({
        store,
        workerId: 'primary-boot',
        concurrency: 1,
        intervalMs: 60_000,
        leaseDurationMs: 3_000,
        renewalIntervalMs: 1_000,
        dispatch: message => {
          started.resolve();
          return admission.promise.then(() => committed(message));
        },
      });

      await started.promise;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(store.renewInboxClaim).toHaveBeenCalledOnce();
      admission.resolve();
      await consumer.ready;

      expect(completed).toHaveLength(1);
      expect(completed[0].claimUntil).toBe(63_000);
      await consumer.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts dispatch and leaves the row recoverable after stale renewal', async () => {
    vi.useFakeTimers();
    try {
      const store = inboxStore({ claims: [claim('om_stale')] });
      vi.mocked(store.renewInboxClaim).mockResolvedValue({ kind: 'stale' });
      const started = deferred<void>();
      const aborted = deferred<void>();
      const dispatch = vi.fn(async (message, { signal }) => {
        started.resolve();
        await new Promise<void>(resolve => {
          if (signal.aborted) return resolve();
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        aborted.resolve();
        return committed(message);
      });
      const errors: unknown[] = [];
      const consumer = startDurableInboxPrimaryConsumer({
        store,
        workerId: 'primary-boot',
        concurrency: 1,
        intervalMs: 60_000,
        leaseDurationMs: 3_000,
        renewalIntervalMs: 1_000,
        dispatch,
        onError: error => errors.push(error),
      });

      await started.promise;
      await vi.advanceTimersByTimeAsync(1_000);
      await aborted.promise;
      await consumer.ready;

      expect(errors.some(error => String(error).includes('renewal lost claim'))).toBe(true);
      expect(store.completeInboxClaim).not.toHaveBeenCalled();
      expect(store.retryInboxClaim).not.toHaveBeenCalled();
      await consumer.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds shutdown and aborts an in-flight dispatch without completing', async () => {
    const store = inboxStore({ claims: [claim('om_shutdown')] });
    const started = deferred<void>();
    const sawAbort = deferred<void>();
    const consumer = startDurableInboxPrimaryConsumer({
      store,
      workerId: 'primary-boot',
      concurrency: 1,
      intervalMs: 60_000,
      dispatch: async (message, { signal }) => {
        started.resolve();
        await new Promise<void>(resolve => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        sawAbort.resolve();
        return committed(message);
      },
    });

    await started.promise;
    await expect(consumer.stop(0)).resolves.toEqual({ kind: 'timed_out', inFlight: 1 });
    await sawAbort.promise;
    await consumer.ready;
    expect(store.completeInboxClaim).not.toHaveBeenCalled();
  });

  it('carries worker-acceptance evidence into failure exhaustion in SQLite', async () => {
    let clock = 1_000;
    const store = sqliteStore(() => clock);
    await store.enqueueInbox(claim('om_worker_evidence').event);
    const exhausted: Array<{ inputReachedWorker: boolean }> = [];
    const consumer = startDurableInboxPrimaryConsumer({
      store,
      workerId: 'primary-boot',
      concurrency: 1,
      intervalMs: 60_000,
      maxAttempts: 1,
      now: () => clock,
      dispatch: async (_message, context) => {
        context.admissionEvidence!.inputReachedWorker = true;
        throw new Error('canonical admission failed after worker acceptance');
      },
      onExhausted: entry => { exhausted.push(entry); },
    });
    await vi.waitFor(() => expect(exhausted).toHaveLength(1));
    expect(exhausted[0]).toMatchObject({ inputReachedWorker: true });
    await consumer.stop();
    await store.close();
  });

  it('restores worker-acceptance evidence from shared storage after a consumer restart', async () => {
    let clock = 1_000;
    const store = sqliteStore(() => clock);
    await store.enqueueInbox(claim('om_worker_restart_evidence').event);
    const retried = deferred<void>();
    const first = startDurableInboxPrimaryConsumer({
      store,
      workerId: 'primary-first-boot',
      concurrency: 1,
      intervalMs: 60_000,
      retryDelayMs: 100,
      now: () => clock,
      dispatch: async (_message, context) => {
        context.admissionEvidence!.inputReachedWorker = true;
        return { kind: 'retry', reason: 'provider submit receipt is still pending' };
      },
      onRetried: () => {
        clock += 100;
        retried.resolve();
      },
    });
    await retried.promise;
    await first.stop();

    const exhausted: Array<{ inputReachedWorker: boolean; inputEvidenceUnknown: boolean }> = [];
    const second = startDurableInboxPrimaryConsumer({
      store,
      workerId: 'primary-second-boot',
      concurrency: 1,
      intervalMs: 60_000,
      maxAttempts: 1,
      now: () => clock,
      dispatch: async () => { throw new Error('failed before another worker admission'); },
      onExhausted: entry => { exhausted.push(entry); },
    });
    await vi.waitFor(() => expect(exhausted).toHaveLength(1));
    expect(exhausted[0]).toMatchObject({ inputReachedWorker: true, inputEvidenceUnknown: false });
    await second.stop();
    await store.close();
  });

  it('clears per-claim memory and restores evidence from shared state on the next attempt', async () => {
    let clock = 1_000;
    const store = sqliteStore(() => clock);
    await store.enqueueInbox(claim('om_claim_memory_cleanup').event);
    const readEvidence = vi.spyOn(store, 'readAuxiliaryState');
    const retried = deferred<void>();
    const exhausted: Array<{ inputReachedWorker: boolean; inputEvidenceUnknown: boolean }> = [];
    let dispatches = 0;
    const consumer = startDurableInboxPrimaryConsumer({
      store,
      workerId: 'primary-memory-cleanup',
      concurrency: 1,
      intervalMs: 10,
      retryDelayMs: 100,
      maxAttempts: 1,
      now: () => clock,
      dispatch: async (_message, context) => {
        dispatches += 1;
        if (dispatches === 1) {
          context.admissionEvidence!.inputReachedWorker = true;
          return { kind: 'retry', reason: 'provider submit receipt is still pending' };
        }
        throw new Error('failed after the first claim released its memory');
      },
      onRetried: () => {
        clock += 100;
        readEvidence.mockClear();
        retried.resolve();
      },
      onExhausted: entry => { exhausted.push(entry); },
    });
    await retried.promise;
    await vi.waitFor(() => expect(exhausted).toHaveLength(1));
    expect(dispatches).toBe(2);
    // Without finally-cleanup the old in-memory Set/Map short-circuits this
    // recovery read. The read proves the next claim uses durable evidence and
    // still reaches the correct positive notification outcome.
    expect(readEvidence).toHaveBeenCalled();
    expect(exhausted[0]).toMatchObject({ inputReachedWorker: true, inputEvidenceUnknown: false });
    await consumer.stop();
    await store.close();
  });

  it('keeps an accepted intent unknown when the acceptance upgrade failed before restart', async () => {
    let clock = 1_000;
    const store = sqliteStore(() => clock);
    await store.enqueueInbox(claim('om_acceptance_upgrade_failed').event);
    const originalWrite = store.writeAuxiliaryState.bind(store);
    vi.spyOn(store, 'writeAuxiliaryState').mockImplementation(async input => {
      if ((input.value as { type?: unknown }).type === 'botmux.inbox.worker-accepted') {
        throw new Error('simulated acceptance evidence write failure');
      }
      return originalWrite(input);
    });
    const retried = deferred<void>();
    const first = startDurableInboxPrimaryConsumer({
      store,
      workerId: 'primary-intent-first-boot',
      concurrency: 1,
      intervalMs: 60_000,
      retryDelayMs: 100,
      now: () => clock,
      dispatch: async (_message, context) => {
        context.admissionEvidence!.inputReachedWorker = true;
        return { kind: 'retry', reason: 'provider submit receipt is still pending' };
      },
      onRetried: () => {
        clock += 100;
        retried.resolve();
      },
    });
    await retried.promise;
    await first.stop();

    const exhausted: Array<{ inputReachedWorker: boolean; inputEvidenceUnknown: boolean }> = [];
    const second = startDurableInboxPrimaryConsumer({
      store,
      workerId: 'primary-intent-second-boot',
      concurrency: 1,
      intervalMs: 60_000,
      maxAttempts: 1,
      now: () => clock,
      dispatch: async () => { throw new Error('failed before another worker admission'); },
      onExhausted: entry => { exhausted.push(entry); },
    });
    await vi.waitFor(() => expect(exhausted).toHaveLength(1));
    expect(exhausted[0]).toMatchObject({ inputReachedWorker: false, inputEvidenceUnknown: true });
    await second.stop();
    await store.close();
  });

  it('does not call dispatch when the pre-dispatch intent cannot be persisted', async () => {
    let clock = 1_000;
    const store = sqliteStore(() => clock);
    await store.enqueueInbox(claim('om_intent_write_failed').event);
    vi.spyOn(store, 'writeAuxiliaryState').mockRejectedValue(new Error('intent store unavailable'));
    const dispatch = vi.fn(async () => { throw new Error('dispatch must not run'); });
    const exhausted: Array<{ inputReachedWorker: boolean; inputEvidenceUnknown: boolean }> = [];
    const consumer = startDurableInboxPrimaryConsumer({
      store,
      workerId: 'primary-no-intent-no-worker',
      concurrency: 1,
      intervalMs: 60_000,
      maxAttempts: 1,
      now: () => clock,
      dispatch,
      onExhausted: entry => { exhausted.push(entry); },
    });
    await vi.waitFor(() => expect(exhausted).toHaveLength(1));
    expect(dispatch).not.toHaveBeenCalled();
    expect(exhausted[0]).toMatchObject({ inputReachedWorker: false, inputEvidenceUnknown: false });
    await consumer.stop();
    await store.close();
  });

  it('routes stalled terminal completion through the same exhaustion notification in SQLite', async () => {
    let clock = 1_000;
    const store = sqliteStore(() => clock);
    await store.enqueueInbox(claim('om_stalled_notice').event);
    const exhausted: Array<{ inputReachedWorker: boolean }> = [];
    const commits: DurableInboxPrimaryDispatchResult[] = [];
    let dispatches = 0;
    const consumer = startDurableInboxPrimaryConsumer({
      store,
      workerId: 'primary-boot',
      concurrency: 1,
      intervalMs: 10,
      retryDelayMs: 100,
      maxStalledRetries: 3,
      now: () => clock,
      dispatch: async () => {
        dispatches += 1;
        return { kind: 'retry', reason: 'live worker did not accept input', progressToken: 'live-worker:1:123' };
      },
      onRetried: () => { clock += 100; },
      onExhausted: entry => { exhausted.push(entry); },
      onCommitted: ({ result }) => { commits.push(result); },
    });
    await vi.waitFor(() => expect(exhausted).toHaveLength(1));
    expect(dispatches).toBe(3);
    expect(exhausted[0]).toMatchObject({ inputReachedWorker: false });
    expect(commits).toEqual([{
      kind: 'ignored',
      reason: 'durable primary retry made no progress: live worker did not accept input',
    }]);
    await consumer.stop();
    await store.close();
  });

  it('pauses and resumes claims, counts consecutive thrown failures, and reports claim timing', async () => {
    let clock = 1_000;
    const timings: unknown[] = [];
    const exhausted: unknown[] = [];
    const completed: InboxClaim[] = [];
    const baseClaim = claim('om_fail');
    const c1 = { ...baseClaim, event: { ...baseClaim.event, createdAt: 900 } };
    const c2 = { ...baseClaim, event: { ...baseClaim.event, createdAt: 900 }, attempts: 2 };
    const okClaim = claim('om_ok');
    const c3 = { ...okClaim, event: { ...okClaim.event, createdAt: 950 } };
    const store = inboxStore({ claims: [c1, c2, c3], completed });

    const consumer = startDurableInboxPrimaryConsumer({
      store,
      workerId: 'primary-boot',
      concurrency: 1,
      intervalMs: 60_000,
      maxAttempts: 2,
      now: () => clock,
      dispatch: async message => {
        clock += 50;
        if (message.messageId === 'om_fail') {
          throw new Error('receipt timed out');
        }
        return committed(message);
      },
      onExhausted: entry => { exhausted.push(entry); },
      onClaimSettled: timing => { timings.push(timing); },
    });
    await consumer.ready;
    expect(exhausted).toHaveLength(1);
    expect(completed.map(c => c.event.eventId)).toEqual([
      'im.message.receive_v1:cli_test:om_fail',
      'im.message.receive_v1:cli_test:om_ok',
    ]);
    expect(timings).toHaveLength(1);
    expect(timings[0]).toMatchObject({ eventId: 'im.message.receive_v1:cli_test:om_ok', heldMs: 50 });

    consumer.pauseClaims();
    const afterPause = claim('om_paused');
    vi.mocked(store.claimNextInbox).mockImplementationOnce(async input => ({
      ...afterPause,
      workerId: input.workerId,
    }));
    consumer.wake();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(completed.some(c => c.event.eventId === afterPause.event.eventId)).toBe(false);

    consumer.resumeClaims();
    await vi.waitFor(() => expect(completed.some(c => c.event.eventId === afterPause.event.eventId)).toBe(true));
    await consumer.stop();
  });

  it('requeues a claim returned after pause and drains every in-flight admission', async () => {
    const entered = deferred<void>();
    const release = deferred<void>();
    const delayed = claim('om_inflight_pause');
    const store = inboxStore({ claims: [] });
    vi.mocked(store.claimNextInbox).mockImplementationOnce(async input => {
      entered.resolve();
      await release.promise;
      return { ...delayed, workerId: input.workerId };
    });
    const dispatch = vi.fn();
    const consumer = startDurableInboxPrimaryConsumer({
      store,
      workerId: 'primary-boot',
      concurrency: 1,
      intervalMs: 60_000,
      now: () => 1_000,
      dispatch,
    });
    await entered.promise;
    expect(consumer.inFlightClaims()).toBe(1);

    let quiesced = false;
    const barrier = consumer.pauseClaimsAndDrain().then(() => { quiesced = true; });
    await Promise.resolve();
    expect(quiesced).toBe(false);
    release.resolve();
    await barrier;

    expect(quiesced).toBe(true);
    expect(consumer.inFlightClaims()).toBe(0);
    expect(dispatch).not.toHaveBeenCalled();
    expect(store.completeInboxClaim).not.toHaveBeenCalled();
    expect(store.retryInboxClaim).toHaveBeenCalledWith({
      claim: { ...delayed, workerId: 'primary-boot:0' },
      visibleAt: 1_000,
    });
    await consumer.stop();
  });

  it('requeues a pre-pause provider claim even if resume reopens the latest gate', async () => {
    const entered = deferred<void>();
    const release = deferred<void>();
    const delayed = claim('om_pause_resume_epoch');
    const store = inboxStore({ claims: [] });
    vi.mocked(store.claimNextInbox).mockImplementationOnce(async input => {
      entered.resolve();
      await release.promise;
      return { ...delayed, workerId: input.workerId };
    });
    const dispatch = vi.fn();
    const consumer = startDurableInboxPrimaryConsumer({
      store,
      workerId: 'primary-boot',
      concurrency: 1,
      intervalMs: 60_000,
      now: () => 1_000,
      dispatch,
    });
    await entered.promise;
    const barrier = consumer.pauseClaimsAndDrain();
    consumer.resumeClaims();
    release.resolve();
    await barrier;

    expect(dispatch).not.toHaveBeenCalled();
    expect(store.retryInboxClaim).toHaveBeenCalledWith({
      claim: { ...delayed, workerId: 'primary-boot:0' },
      visibleAt: 1_000,
    });
    expect(store.completeInboxClaim).not.toHaveBeenCalled();
    await consumer.stop();
  });

  it('initiallyPaused prevents the ready tick from issuing any claim', async () => {
    const completed: InboxClaim[] = [];
    const store = inboxStore({ claims: [claim('om_initially_paused')], completed });
    const consumer = startDurableInboxPrimaryConsumer({
      store,
      workerId: 'primary-boot',
      initiallyPaused: true,
      intervalMs: 60_000,
      dispatch: async message => committed(message),
    });
    await consumer.ready;
    expect(store.claimNextInbox).not.toHaveBeenCalled();
    expect(completed).toEqual([]);

    consumer.resumeClaims();
    await vi.waitFor(() => expect(completed).toHaveLength(1));
    await consumer.stop();
  });
});
