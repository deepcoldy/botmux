import { describe, expect, it, vi } from 'vitest';
import { cancelDaemonQueuedTurnForRecall, type RecallQueuedCancelRuntime } from '../src/core/recall-queued-cancel.js';
import type { DaemonSession } from '../src/core/types.js';

function makeDs(overrides: Partial<DaemonSession> = {}): DaemonSession {
  return {
    session: {
      sessionId: 'sess-q', status: 'active', chatId: 'oc_q', larkAppId: 'app-q',
      createdAt: new Date().toISOString(),
    },
    chatId: 'oc_q', larkAppId: 'app-q', scope: 'thread',
    worker: { killed: false } as any,
    ...overrides,
  } as DaemonSession;
}

function makeRuntime(overrides: Partial<RecallQueuedCancelRuntime> = {}): RecallQueuedCancelRuntime & {
  updateSession: ReturnType<typeof vi.fn>;
  clearTombstonedActivationHeadForRelease: ReturnType<typeof vi.fn>;
  promoteQueuedActivationTail: ReturnType<typeof vi.fn>;
  commitPendingOpeningCancellation: ReturnType<typeof vi.fn>;
  commitInitialStartOpeningCancellation: ReturnType<typeof vi.fn>;
  pendingOpeningTurnId: ReturnType<typeof vi.fn>;
} {
  return {
    updateSession: vi.fn(),
    clearTombstonedActivationHeadForRelease: vi.fn(() => true),
    promoteQueuedActivationTail: vi.fn(() => true),
    commitPendingOpeningCancellation: vi.fn(() => ({ cancelled: true })),
    commitInitialStartOpeningCancellation: vi.fn(() => ({ cancelled: true })),
    pendingOpeningTurnId: vi.fn(() => undefined),
    ...overrides,
  } as any;
}

describe('cancelDaemonQueuedTurnForRecall', () => {
  it('cancels a matching pending repo opening', () => {
    const ds = makeDs({ pendingRepo: true } as any);
    const runtime = makeRuntime({ pendingOpeningTurnId: vi.fn(() => 'om_open') });

    expect(cancelDaemonQueuedTurnForRecall(ds, 'om_open', runtime)).toBe(true);
    expect(runtime.commitPendingOpeningCancellation).toHaveBeenCalledWith(ds, { expectedTurnId: 'om_open' });
  });

  it('cancels a pending pinned-working-dir opening before its fork helper runs', () => {
    const ds = makeDs({
      pendingRepo: false,
      initialStartPending: true,
      pendingTurnId: 'om_open',
      pendingPrompt: 'hello',
      worker: null,
    } as any);
    const runtime = makeRuntime({ pendingOpeningTurnId: vi.fn(() => 'om_open') });

    expect(cancelDaemonQueuedTurnForRecall(ds, 'om_open', runtime)).toBe(true);
    expect(runtime.commitPendingOpeningCancellation).not.toHaveBeenCalled();
    expect(runtime.commitInitialStartOpeningCancellation).toHaveBeenCalledWith(ds, { expectedTurnId: 'om_open' });
  });

  it('cancels a pending raw initial opening too', () => {
    const ds = makeDs({
      pendingRepo: false,
      initialStartPending: true,
      pendingRawTurnId: 'om_raw',
      pendingRawInput: '/compact',
      worker: null,
    } as any);
    const runtime = makeRuntime({ pendingOpeningTurnId: vi.fn(() => 'om_raw') });

    expect(cancelDaemonQueuedTurnForRecall(ds, 'om_raw', runtime)).toBe(true);
    expect(runtime.commitInitialStartOpeningCancellation).toHaveBeenCalledWith(ds, { expectedTurnId: 'om_raw' });
  });

  it('removes one recalled buffered follow-up and keeps parallel arrays aligned', () => {
    const ds = makeDs({
      pendingFollowUps: ['first', 'second', 'third'],
      pendingFollowUpTurnIds: ['om_1', 'om_2', 'om_3'],
      pendingFollowUpTurnId: 'om_3',
      pendingCodexAppFollowUps: ['c1', 'c2', 'c3'],
      pendingCodexAppFollowUpContexts: ['x1', 'x2', 'x3'],
      pendingCodexAppFollowUpGateAccepted: [true, true, true],
    } as any);
    const runtime = makeRuntime();

    expect(cancelDaemonQueuedTurnForRecall(ds, 'om_2', runtime)).toBe(true);
    expect(ds.pendingFollowUps).toEqual(['first', 'third']);
    expect(ds.pendingFollowUpTurnIds).toEqual(['om_1', 'om_3']);
    expect(ds.pendingFollowUpTurnId).toBe('om_3');
    expect(ds.pendingCodexAppFollowUps).toEqual(['c1', 'c3']);
    expect(ds.pendingCodexAppFollowUpContexts).toEqual(['x1', 'x3']);
    expect(ds.pendingCodexAppFollowUpGateAccepted).toEqual([true, true]);
    expect(runtime.updateSession).not.toHaveBeenCalled();
  });

  it('clears a matching pending follow-up input', () => {
    const ds = makeDs({
      pendingFollowUpInput: { userPrompt: 'x', cliInput: 'x', turnId: 'om_f' },
    } as any);

    expect(cancelDaemonQueuedTurnForRecall(ds, 'om_f', makeRuntime())).toBe(true);
    expect(ds.pendingFollowUpInput).toBeUndefined();
  });

  it('tombstones and removes a queued activation tail entry, persisting the change', () => {
    const ds = makeDs();
    ds.session.queuedActivationTail = [
      { id: 'a', order: 1, turnId: 'om_a', userPrompt: 'a', cliInput: {} as any },
      { id: 'b', order: 2, turnId: 'om_b', userPrompt: 'b', cliInput: {} as any },
    ];
    const runtime = makeRuntime();

    expect(cancelDaemonQueuedTurnForRecall(ds, 'om_a', runtime)).toBe(true);
    expect(ds.session.cancelledActivationTurnIds).toEqual(['om_a']);
    expect(ds.session.queuedActivationTail?.map(entry => entry.turnId)).toEqual(['om_b']);
    expect(runtime.updateSession).toHaveBeenCalledWith(ds.session);
    expect(runtime.clearTombstonedActivationHeadForRelease).not.toHaveBeenCalled();
    expect(runtime.promoteQueuedActivationTail).not.toHaveBeenCalled();
  });

  it('clears a matching activation journal head and promotes the remaining tail', () => {
    const ds = makeDs();
    ds.session.queuedActivationPending = true;
    ds.session.queuedActivationTurnId = 'om_head';
    ds.session.queuedActivationInput = {} as any;
    ds.session.queuedActivationTail = [
      { id: 'n', order: 2, turnId: 'om_next', userPrompt: 'n', cliInput: {} as any },
    ];
    const runtime = makeRuntime();

    expect(cancelDaemonQueuedTurnForRecall(ds, 'om_head', runtime)).toBe(true);
    expect(ds.session.cancelledActivationTurnIds).toEqual(['om_head']);
    expect(runtime.updateSession).toHaveBeenCalledTimes(1);
    expect(runtime.clearTombstonedActivationHeadForRelease).toHaveBeenCalledWith(ds);
    expect(runtime.promoteQueuedActivationTail).toHaveBeenCalledWith(ds);
  });

  it('persists the tombstone before pruning the tail or clearing the journal head', () => {
    const tailDs = makeDs();
    tailDs.session.queuedActivationTail = [
      { id: 'a', order: 1, turnId: 'om_a', userPrompt: 'a', cliInput: {} as any },
      { id: 'b', order: 2, turnId: 'om_b', userPrompt: 'b', cliInput: {} as any },
    ];
    const tailSnapshots: Array<{ tombstoned?: string[]; tail?: string[] }> = [];
    const tailRuntime = makeRuntime({
      updateSession: vi.fn((session: any) => {
        tailSnapshots.push({
          tombstoned: session.cancelledActivationTurnIds ? [...session.cancelledActivationTurnIds] : undefined,
          tail: session.queuedActivationTail?.map((entry: any) => entry.turnId),
        });
      }),
    });

    expect(cancelDaemonQueuedTurnForRecall(tailDs, 'om_a', tailRuntime)).toBe(true);
    expect(tailSnapshots).toEqual([
      { tombstoned: ['om_a'], tail: ['om_a', 'om_b'] },
      { tombstoned: ['om_a'], tail: ['om_b'] },
    ]);

    const journalDs = makeDs();
    journalDs.session.queuedActivationPending = true;
    journalDs.session.queuedActivationTurnId = 'om_head';
    journalDs.session.queuedActivationInput = {} as any;
    const events: string[] = [];
    const journalRuntime = makeRuntime({
      updateSession: vi.fn(() => { events.push('write-ahead'); }),
      clearTombstonedActivationHeadForRelease: vi.fn(() => { events.push('cleanup'); return true; }),
    });

    expect(cancelDaemonQueuedTurnForRecall(journalDs, 'om_head', journalRuntime)).toBe(true);
    expect(events).toEqual(['write-ahead', 'cleanup']);
  });

  it('keeps a failed cleanup write fail-closed after the write-ahead tombstone persisted', () => {
    const ds = makeDs();
    ds.session.queuedActivationPending = true;
    ds.session.queuedActivationTurnId = 'om_head';
    ds.session.queuedActivationInput = {} as any;
    ds.session.queuedActivationTail = [
      { id: 'n', order: 2, turnId: 'om_next', userPrompt: 'n', cliInput: {} as any },
    ];
    const runtime = makeRuntime({
      clearTombstonedActivationHeadForRelease: vi.fn(() => false),
    });

    expect(cancelDaemonQueuedTurnForRecall(ds, 'om_head', runtime)).toBe(false);
    expect(runtime.updateSession).toHaveBeenCalledTimes(1);
    expect(ds.session.cancelledActivationTurnIds).toEqual(['om_head']);
    expect(ds.session.queuedActivationTail?.map(entry => entry.turnId)).toEqual(['om_next']);
    expect(ds.activationCancellationPending).toBe(true);
  });

  it('keeps the tombstone and pruned tail fail-closed when persisting cancellation fails', () => {
    const ds = makeDs();
    ds.session.queuedActivationTail = [
      { id: 'a', order: 1, turnId: 'om_a', userPrompt: 'a', cliInput: {} as any },
      { id: 'b', order: 2, turnId: 'om_b', userPrompt: 'b', cliInput: {} as any },
    ];
    const runtime = makeRuntime({
      updateSession: vi.fn(() => { throw new Error('disk full'); }),
    });

    expect(cancelDaemonQueuedTurnForRecall(ds, 'om_a', runtime)).toBe(false);
    expect(ds.session.cancelledActivationTurnIds).toEqual(['om_a']);
    expect(ds.session.queuedActivationTail?.map(entry => entry.turnId)).toEqual(['om_b']);
    expect(ds.activationCancellationPending).toBe(true);
  });

  it('keeps a cancelled journal head tombstoned in memory when the release write fails', () => {
    const ds = makeDs();
    ds.session.queuedActivationPending = true;
    ds.session.queuedActivationTurnId = 'om_head';
    ds.session.queuedActivationInput = {} as any;
    ds.session.queuedActivationTail = [
      { id: 'n', order: 2, turnId: 'om_next', userPrompt: 'n', cliInput: {} as any },
    ];
    const runtime = makeRuntime({
      clearTombstonedActivationHeadForRelease: vi.fn(() => false),
    });

    expect(cancelDaemonQueuedTurnForRecall(ds, 'om_head', runtime)).toBe(false);
    expect(ds.session.cancelledActivationTurnIds).toEqual(['om_head']);
    expect(ds.session.queuedActivationTail?.map(entry => entry.turnId)).toEqual(['om_next']);
    expect(ds.activationCancellationPending).toBe(true);
  });

  it('returns false when the turn is not in any daemon-owned queue', () => {
    const runtime = makeRuntime();
    expect(cancelDaemonQueuedTurnForRecall(makeDs(), 'om_missing', runtime)).toBe(false);
    expect(runtime.updateSession).not.toHaveBeenCalled();
  });
});
