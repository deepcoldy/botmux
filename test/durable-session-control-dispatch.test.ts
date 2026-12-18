import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InboxClaim } from '../src/services/durable-coordination.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import {
  durableDirectSessionControlEvent,
  durableLarkSessionControlEvent,
  durableLarkSessionControlEventId,
  durableLarkSessionControlPartition,
  parseDurableLarkSessionControlClaim,
  parseDurableSessionControlClaim,
} from '../src/services/durable-lark-session-control.js';
import { createDurableSessionControlDispatch } from '../src/services/durable-session-control-dispatch.js';
import { DurableSessionControlOwnerHandoffError } from '../src/services/durable-session-control-errors.js';

const tempDirs: string[] = [];

function makeStore(now: () => number): SqliteDurableCoordinationStore {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-control-dispatch-'));
  tempDirs.push(dir);
  return new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now });
}

function controlInput() {
  const event = durableLarkSessionControlEvent({
    larkAppId: 'cli_test',
    eventId: durableLarkSessionControlEventId('cli_test', 'evt_control'),
    partitionKey: durableLarkSessionControlPartition('cli_test', 'session-1'),
    data: {
      event_id: 'evt_control',
      action: { value: { action: 'close', session_id: 'session-1', root_id: 'om_root' } },
      operator: { open_id: 'ou_operator' },
      context: { open_message_id: 'om_card' },
    },
    now: 1,
  });
  const claim: InboxClaim = {
    event,
    workerId: 'control-worker',
    claimEpoch: 1,
    claimUntil: 100,
    attempts: 1,
  };
  return {
    control: parseDurableLarkSessionControlClaim(claim),
    context: { claim, signal: new AbortController().signal },
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('durable session control dispatch', () => {
  it('retries only canonical commit after a completed effect', async () => {
    let now = 10;
    const store = makeStore(() => now);
    const execute = vi.fn(async () => ({
      kind: 'completed' as const,
      result: { status: 'closed' },
    }));
    const commit = vi.fn()
      .mockRejectedValueOnce(new Error('canonical write unavailable'))
      .mockResolvedValueOnce(undefined);
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: 'session-owner',
      resolve: async () => ({
        kind: 'target',
        target: {
          sessionKey: 'om_root::cli_test',
          operationPayload: { action: 'close', sessionId: 'session-1' },
          execute,
          reconcile: async () => ({ kind: 'unknown', error: 'not expected' }),
          commit,
        },
      }),
    });
    const input = controlInput();

    await expect(dispatch(input.control, input.context)).rejects.toThrow('canonical write unavailable');
    expect(execute).toHaveBeenCalledOnce();
    expect(await store.readControlOperation(input.control.operationId)).toMatchObject({
      state: 'completed', result: { status: 'closed' }, attempts: 1,
    });
    now = 11;
    await expect(dispatch(input.control, input.context)).resolves.toEqual({ kind: 'settled' });
    expect(execute).toHaveBeenCalledOnce();
    expect(commit).toHaveBeenCalledTimes(2);
    await store.close();
  });

  it('keeps result-unknown work closed until reconciliation proves completion', async () => {
    let now = 10;
    const store = makeStore(() => now);
    const execute = vi.fn(async () => ({
      kind: 'ambiguous' as const,
      error: 'provider response lost',
    }));
    const reconcile = vi.fn(async () => ({
      kind: 'completed' as const,
      result: { status: 'resumed', generation: 2 },
      evidence: { source: 'backend', generation: 2 },
    }));
    const commit = vi.fn(async () => undefined);
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: 'session-owner',
      resolve: async () => ({
        kind: 'target',
        target: {
          sessionKey: 'om_root::cli_test',
          operationPayload: { action: 'resume', sessionId: 'session-1' },
          execute,
          reconcile,
          commit,
        },
      }),
    });
    const input = controlInput();

    await expect(dispatch(input.control, input.context)).rejects.toThrow('provider response lost');
    expect(await store.readControlOperation(input.control.operationId)).toMatchObject({ state: 'ambiguous' });
    now = 11;
    await expect(dispatch(input.control, input.context)).resolves.toEqual({ kind: 'settled' });
    expect(execute).toHaveBeenCalledOnce();
    expect(reconcile).toHaveBeenCalledOnce();
    expect(commit).toHaveBeenCalledWith(
      { status: 'resumed', generation: 2 },
      input.context.signal,
      expect.objectContaining({ sessionKey: 'om_root::cli_test' }),
    );
    await store.close();
  });

  it('reopens only after terminal not-applied evidence and starts a new attempt', async () => {
    let now = 10;
    const store = makeStore(() => now);
    const execute = vi.fn()
      .mockResolvedValueOnce({ kind: 'not_applied', error: 'rejected before dispatch' })
      .mockResolvedValueOnce({ kind: 'completed', result: { status: 'closed' } });
    const commit = vi.fn(async () => undefined);
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: 'session-owner',
      resolve: async () => ({
        kind: 'target',
        target: {
          sessionKey: 'om_root::cli_test',
          operationPayload: { action: 'close', sessionId: 'session-1' },
          execute,
          reconcile: async () => ({ kind: 'unknown', error: 'not expected' }),
          commit,
        },
      }),
    });
    const input = controlInput();

    await expect(dispatch(input.control, input.context)).rejects.toThrow('rejected before dispatch');
    expect(await store.readControlOperation(input.control.operationId)).toMatchObject({
      state: 'pending', attempts: 1,
    });
    now = 11;
    await expect(dispatch(input.control, input.context)).resolves.toEqual({ kind: 'settled' });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(await store.readControlOperation(input.control.operationId)).toMatchObject({
      state: 'completed', attempts: 2,
    });
    await store.close();
  });

  it('does not execute while another owner holds the canonical Session lease', async () => {
    const store = makeStore(() => 10);
    await store.acquireSessionLease({
      sessionKey: 'om_root::cli_test',
      ownerId: 'other-owner',
      leaseDurationMs: 1_000,
    });
    const execute = vi.fn();
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: 'session-owner',
      resolve: async () => ({
        kind: 'target',
        target: {
          sessionKey: 'om_root::cli_test',
          operationPayload: { action: 'close', sessionId: 'session-1' },
          execute,
          reconcile: vi.fn(),
          commit: vi.fn(),
        },
      }),
    });
    const input = controlInput();

    const error = await dispatch(input.control, input.context).then(
      () => undefined,
      reason => reason,
    );
    expect(error).toBeInstanceOf(DurableSessionControlOwnerHandoffError);
    expect(error).toMatchObject({
      name: 'DurableSessionControlOwnerHandoffError',
      message: 'durable session control Session is occupied by other-owner',
    });
    expect(execute).not.toHaveBeenCalled();
    await store.close();
  });

  it('never replays an operation whose effect attempt is still in progress', async () => {
    const store = makeStore(() => 10);
    const acquisition = await store.acquireSessionLease({
      sessionKey: 'om_root::cli_test',
      ownerId: 'session-owner',
      leaseDurationMs: 1_000,
    });
    if (acquisition.kind !== 'acquired') throw new Error('expected Session lease');
    const input = controlInput();
    await store.enqueueControlOperation({
      lease: acquisition.lease,
      operation: {
        operationId: input.control.operationId,
        sessionKey: 'om_root::cli_test',
        payload: { action: 'close', sessionId: 'session-1' },
        createdAt: 1,
      },
    });
    const begun = await store.beginControlOperationAttempt({
      lease: acquisition.lease,
      operationId: input.control.operationId,
    });
    expect(begun).toMatchObject({ kind: 'applied' });
    const execute = vi.fn();
    const commit = vi.fn();
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: 'session-owner',
      resolve: async () => ({
        kind: 'target',
        target: {
          sessionKey: 'om_root::cli_test',
          operationPayload: { action: 'close', sessionId: 'session-1' },
          execute,
          reconcile: vi.fn(),
          commit,
        },
      }),
    });

    await expect(dispatch(input.control, input.context)).rejects.toThrow(/attempt is still owned/);
    expect(execute).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect(await store.readControlOperation(input.control.operationId)).toMatchObject({
      state: 'attempting',
      attempts: 1,
    });
    await store.close();
  });

  it('fences a crashed prior owner attempting operation into ambiguous and reconciles under the new owner epoch (#4136)', async () => {
    let now = 10;
    const store = makeStore(() => now);
    const oldLease = await store.acquireSessionLease({
      sessionKey: 'om_root::cli_test',
      ownerId: 'owner-a',
      leaseDurationMs: 1_000,
    });
    if (oldLease.kind !== 'acquired') throw new Error('expected old lease');
    const input = controlInput();
    await store.enqueueControlOperation({
      lease: oldLease.lease,
      operation: {
        operationId: input.control.operationId,
        sessionKey: 'om_root::cli_test',
        payload: { action: 'close', sessionId: 'session-1' },
        createdAt: 1,
      },
    });
    const begun = await store.beginControlOperationAttempt({
      lease: oldLease.lease,
      operationId: input.control.operationId,
    });
    expect(begun).toMatchObject({ kind: 'applied' });
    // Old owner crashes; lease expires so owner-b takes epoch 2.
    now = 2_000;

    const execute = vi.fn();
    const reconcile = vi.fn(async () => ({
      kind: 'completed' as const,
      result: { status: 'closed' },
      evidence: { source: 'canonical-session', status: 'closed' },
    }));
    const commit = vi.fn(async () => undefined);
    const dispatchB = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: 'owner-b',
      resolve: async () => ({
        kind: 'target',
        target: {
          sessionKey: 'om_root::cli_test',
          operationPayload: { action: 'close', sessionId: 'session-1' },
          execute,
          reconcile,
          commit,
        },
      }),
    });

    await expect(dispatchB(input.control, input.context)).resolves.toEqual({ kind: 'settled' });
    expect(execute).not.toHaveBeenCalled();
    expect(reconcile).toHaveBeenCalledOnce();
    expect(commit).toHaveBeenCalledWith(
      { status: 'closed' },
      input.context.signal,
      expect.objectContaining({ sessionKey: 'om_root::cli_test' }),
    );
    expect(await store.readControlOperation(input.control.operationId)).toMatchObject({
      state: 'completed',
      attempts: 1,
      result: { status: 'closed' },
    });
    await store.close();
  });

  it('reopens a fenced attempting operation for safe retry when reconciliation proves not-applied (#4136)', async () => {
    let now = 10;
    const store = makeStore(() => now);
    const oldLease = await store.acquireSessionLease({
      sessionKey: 'om_root::cli_test',
      ownerId: 'owner-a',
      leaseDurationMs: 1_000,
    });
    if (oldLease.kind !== 'acquired') throw new Error('expected old lease');
    const input = controlInput();
    await store.enqueueControlOperation({
      lease: oldLease.lease,
      operation: {
        operationId: input.control.operationId,
        sessionKey: 'om_root::cli_test',
        payload: { action: 'close', sessionId: 'session-1' },
        createdAt: 1,
      },
    });
    await store.beginControlOperationAttempt({
      lease: oldLease.lease,
      operationId: input.control.operationId,
    });
    now = 2_000;

    const execute = vi.fn(async () => ({ kind: 'completed' as const, result: { status: 'closed' } }));
    const reconcile = vi.fn(async () => ({
      kind: 'not_applied' as const,
      error: 'prior owner crashed before side effect',
      evidence: { source: 'backend', applied: false },
    }));
    const commit = vi.fn(async () => undefined);
    const dispatchB = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: 'owner-b',
      resolve: async () => ({
        kind: 'target',
        target: {
          sessionKey: 'om_root::cli_test',
          operationPayload: { action: 'close', sessionId: 'session-1' },
          execute,
          reconcile,
          commit,
        },
      }),
    });

    // First redelivery fences attempting@epoch1 -> ambiguous -> reconciled not_applied -> pending.
    await expect(dispatchB(input.control, input.context)).rejects.toThrow(/proved not-applied/);
    expect(reconcile).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
    expect(await store.readControlOperation(input.control.operationId)).toMatchObject({
      state: 'pending',
      attempts: 1,
    });

    // Second redelivery executes cleanly under epoch 2 and settles.
    now = 2_001;
    await expect(dispatchB(input.control, input.context)).resolves.toEqual({ kind: 'settled' });
    expect(execute).toHaveBeenCalledOnce();
    expect(commit).toHaveBeenCalledOnce();
    await store.close();
  });

  it('serializes close and resume across ordinary and interactive partitions on one store', async () => {
    const store = makeStore(() => 10);
    const close = controlInput();
    const resumeEvent = durableDirectSessionControlEvent({
      source: 'trusted-host', larkAppId: 'cli_test',
      operationId: 'trusted-host.session-control:cli_test:session-1:1:resume',
      action: 'resume', sessionId: 'session-1', rootId: 'om_root', cardMessageId: 'om_card', now: 2,
    });
    const resumeClaim: InboxClaim = {
      event: resumeEvent, workerId: 'resume-worker', claimEpoch: 1, claimUntil: 100, attempts: 1,
    };
    const resume = {
      control: parseDurableSessionControlClaim(resumeClaim),
      context: { claim: resumeClaim, signal: new AbortController().signal },
    };
    expect(close.control.partitionKey).not.toBe(resume.control.partitionKey);
    const events: string[] = [];
    let releaseClose!: () => void;
    const closeGate = new Promise<void>(resolve => { releaseClose = resolve; });
    let markCloseStarted!: () => void;
    const closeStarted = new Promise<void>(resolve => { markCloseStarted = resolve; });
    const dispatch = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: 'shared-owner',
      resolve: async control => ({
        kind: 'target',
        target: {
          sessionKey: 'om_root::cli_test',
          operationPayload: { action: control.action, sessionId: 'session-1' },
          execute: async () => {
            events.push(`execute:${control.action}`);
            if (control.action === 'close') {
              markCloseStarted();
              await closeGate;
            }
            return {
              kind: 'completed' as const,
              result: { status: control.action === 'close' ? 'closed' : 'active' },
            };
          },
          reconcile: async () => ({ kind: 'unknown', error: 'not expected' }),
          commit: async () => { events.push(`commit:${control.action}`); },
        },
      }),
    });

    const closing = dispatch(close.control, close.context);
    await closeStarted;
    const resuming = dispatch(resume.control, resume.context);
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual(['execute:close']);
    releaseClose();
    await expect(closing).resolves.toEqual({ kind: 'settled' });
    await expect(resuming).resolves.toEqual({ kind: 'settled' });
    expect(events).toEqual(['execute:close', 'commit:close', 'execute:resume', 'commit:resume']);
    await store.close();
  });

  it('invokes prepareAttempt only for pending operations with the exact next attempt number (#5284)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-control-dispatch-prepare-'));
    tempDirs.push(dir);
    let now = 10;
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => now });
    const input = controlInput();

    // Seed an attempting@1 operation from crashed owner-a.
    const leaseA = await store.acquireSessionLease({
      sessionKey: 'om_root::cli_test',
      ownerId: 'owner-a',
      leaseDurationMs: 1_000,
    });
    if (leaseA.kind !== 'acquired') throw new Error('expected lease');
    await store.enqueueControlOperation({
      lease: leaseA.lease,
      operation: {
        operationId: input.control.operationId,
        sessionKey: 'om_root::cli_test',
        payload: { action: 'close', sessionId: 'session-1' },
        createdAt: 1,
      },
    });
    await store.beginControlOperationAttempt({
      lease: leaseA.lease,
      operationId: input.control.operationId,
    });

    now = 5_000;
    const preparedAttempts: number[] = [];
    const executedAttempts: number[] = [];
    const reconciledAttempts: number[] = [];
    const dispatchB = createDurableSessionControlDispatch({
      store,
      sessionOwnerId: 'owner-b',
      resolve: async () => ({
        kind: 'target',
        target: {
          sessionKey: 'om_root::cli_test',
          operationPayload: { action: 'close', sessionId: 'session-1' },
          prepareAttempt: async nextAttempt => { preparedAttempts.push(nextAttempt); },
          execute: async (_signal, attempt) => {
            executedAttempts.push(attempt.attempt);
            return { kind: 'completed', result: { status: 'closed' } };
          },
          reconcile: async (_signal, operation) => {
            reconciledAttempts.push(operation.attempts);
            return {
              kind: 'not_applied',
              error: 'proved before effect',
              evidence: { attempt: operation.attempts },
            };
          },
          commit: async () => undefined,
        },
      }),
    });

    // Claim 1: row is attempting -> prepareAttempt MUST NOT run; fences -> reconciles attempt 1 -> pending.
    await expect(dispatchB(input.control, input.context)).rejects.toThrow(
      'durable session control backend proved not-applied; retrying safely',
    );
    expect(preparedAttempts).toEqual([]);
    expect(reconciledAttempts).toEqual([1]);
    expect(executedAttempts).toEqual([]);

    // Claim 2: row is pending (attempts=1) -> prepareAttempt(2) runs before begin -> execute(attempt=2)!
    await expect(dispatchB(input.control, input.context)).resolves.toEqual({ kind: 'settled' });
    expect(preparedAttempts).toEqual([2]);
    expect(executedAttempts).toEqual([2]);
    await store.close();
  });
});
