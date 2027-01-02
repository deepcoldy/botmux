import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { config } from '../src/config.js';
import { registerBot } from '../src/bot-registry.js';
import * as sessionStore from '../src/services/session-store.js';
import * as workerPool from '../src/core/worker-pool.js';
import {
  cancelDaemonQueuedTurnForRecall,
  type RecallQueuedCancelRuntime,
} from '../src/core/recall-queued-cancel.js';
import {
  clearTombstonedActivationHeadForRelease,
  hasRecoverableActivationHead,
  retryCancelledActivationPersistence,
} from '../src/core/deferred-schedule-settlement.js';

const root = mkdtempSync(join(tmpdir(), 'botmux-recall-cancel-wal-'));
const APP = 'cli_recall_cancel_wal';

afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => {
  sessionStore.__testOnly_setBeforeRowPersist(undefined);
});

function setup(): void {
  config.session.dataDir = join(root, 'data');
  registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'pi', workingDir: root, allowedUsers: [] } as any);
  sessionStore.init(APP);
  workerPool.initWorkerPool({
    sessionReply: async () => 'om_reply', getSessionWorkingDir: () => root,
    getActiveCount: () => 1, closeSession: async () => {},
  } as any);
}

function makeRuntime(): RecallQueuedCancelRuntime {
  return {
    updateSession: session => sessionStore.updateSession(session),
    clearTombstonedActivationHeadForRelease: target =>
      clearTombstonedActivationHeadForRelease(target, sessionStore.updateSession),
    promoteQueuedActivationTail: target => workerPool.promoteQueuedActivationTail(target),
    commitPendingOpeningCancellation: () => ({ cancelled: false }),
    commitInitialStartOpeningCancellation: () => ({ cancelled: false }),
    pendingOpeningTurnId: () => undefined,
  };
}

function restoredDs(session: any): any {
  return {
    session, worker: null, hasHistory: true, initialStartPending: true,
    larkAppId: APP, chatId: session.chatId, chatType: 'group', scope: 'thread', workingDir: root,
  };
}

describe('recall queued cancellation write-ahead recovery', () => {
  it('persists the tombstone before a failed tail cleanup so restart cannot replay the recalled turn', () => {
    setup();
    const session = sessionStore.createSession('oc_recall_wal_tail', 'om_recall_wal_tail', 'recall wal tail');
    Object.assign(session, {
      larkAppId: APP, scope: 'thread', cliId: 'pi', cliSessionId: 'human-native', workingDir: root,
      queuedActivationTail: [
        { id: 'tail-cancel', order: 1, userPrompt: 'RECALLED_TAIL', cliInput: { content: 'RECALLED_TAIL' }, turnId: 'om_cancel_tail' },
        { id: 'tail-keep', order: 2, userPrompt: 'KEEP_TAIL', cliInput: { content: 'KEEP_TAIL' }, turnId: 'om_keep_tail' },
      ],
    });
    sessionStore.updateSession(session);
    const ds = {
      session, worker: { killed: false }, larkAppId: APP, chatId: session.chatId,
      chatType: 'group', scope: 'thread', workingDir: root, hasHistory: true,
    } as any;

    let writes = 0;
    sessionStore.__testOnly_setBeforeRowPersist(() => {
      writes += 1;
      if (writes === 2) throw new Error('controlled tail cleanup failure');
    });
    expect(cancelDaemonQueuedTurnForRecall(ds, 'om_cancel_tail', makeRuntime())).toBe(false);
    expect(writes).toBe(2);
    expect(ds.activationCancellationPending).toBe(true);
    expect(ds.session.queuedActivationTail?.map((entry: any) => entry.turnId)).toEqual(['om_keep_tail']);
    sessionStore.__testOnly_setBeforeRowPersist(undefined);

    // Simulate a daemon restart before the 100 ms retry runs.
    sessionStore.init(APP);
    const fresh = sessionStore.getSessionFresh(session.sessionId)!;
    expect(fresh.cancelledActivationTurnIds).toContain('om_cancel_tail');
    expect(fresh.queuedActivationTail?.map(entry => entry.turnId)).toEqual(['om_cancel_tail', 'om_keep_tail']);
    const restored = restoredDs(fresh);
    expect(workerPool.promoteQueuedActivationTail(restored, { send: false })).toBe(true);
    expect(restored.session.queuedActivationTurnId).toBe('om_keep_tail');
    expect(restored.session.queuedActivationTurnId).not.toBe('om_cancel_tail');
    expect(restored.session.queuedActivationTail).toBeUndefined();
  });

  it('persists the tombstone before a failed journal cleanup so restart skips the recalled head', () => {
    setup();
    const session = sessionStore.createSession('oc_recall_wal_journal', 'om_recall_wal_journal', 'recall wal journal');
    Object.assign(session, {
      larkAppId: APP, scope: 'thread', cliId: 'pi', cliSessionId: 'human-native', workingDir: root,
      queuedActivationPending: true,
      queuedActivationToken: 'tok-recall-head',
      queuedActivationInput: { content: 'RECALLED_HEAD' },
      queuedActivationTurnId: 'om_cancel_head',
      queuedActivationTail: [
        { id: 'tail-next', order: 1, userPrompt: 'KEEP_NEXT', cliInput: { content: 'KEEP_NEXT' }, turnId: 'om_keep_next' },
      ],
    });
    sessionStore.updateSession(session);
    const ds = {
      session, worker: { killed: false }, larkAppId: APP, chatId: session.chatId,
      chatType: 'group', scope: 'thread', workingDir: root, hasHistory: true,
    } as any;

    let writes = 0;
    sessionStore.__testOnly_setBeforeRowPersist(() => {
      writes += 1;
      if (writes === 2) throw new Error('controlled journal cleanup failure');
    });
    expect(cancelDaemonQueuedTurnForRecall(ds, 'om_cancel_head', makeRuntime())).toBe(false);
    expect(writes).toBe(2);
    expect(ds.activationCancellationPending).toBe(true);
    sessionStore.__testOnly_setBeforeRowPersist(undefined);

    sessionStore.init(APP);
    const fresh = sessionStore.getSessionFresh(session.sessionId)!;
    expect(fresh.cancelledActivationTurnIds).toContain('om_cancel_head');
    expect(fresh.queuedActivationPending).toBe(true);
    expect(fresh.queuedActivationTurnId).toBe('om_cancel_head');
    expect(hasRecoverableActivationHead(fresh)).toBe(false);

    const restored = restoredDs(fresh);
    expect(clearTombstonedActivationHeadForRelease(restored, sessionStore.updateSession)).toBe(true);
    expect(workerPool.promoteQueuedActivationTail(restored, { send: false })).toBe(true);
    expect(restored.session.queuedActivationTurnId).toBe('om_keep_next');
    expect(restored.session.queuedActivationTurnId).not.toBe('om_cancel_head');
  });

  it('keeps fail-closed in-memory state when the write-ahead write fails and persists it on retry', () => {
    setup();
    const session = sessionStore.createSession('oc_recall_wal_retry', 'om_recall_wal_retry', 'recall wal retry');
    Object.assign(session, {
      larkAppId: APP, scope: 'thread', cliId: 'pi', cliSessionId: 'human-native', workingDir: root,
      queuedActivationTail: [
        { id: 'tail-cancel', order: 1, userPrompt: 'RECALLED_RETRY', cliInput: { content: 'RECALLED_RETRY' }, turnId: 'om_cancel_retry' },
        { id: 'tail-keep', order: 2, userPrompt: 'KEEP_RETRY', cliInput: { content: 'KEEP_RETRY' }, turnId: 'om_keep_retry' },
      ],
    });
    sessionStore.updateSession(session);
    const ds = {
      session, worker: { killed: false }, larkAppId: APP, chatId: session.chatId,
      chatType: 'group', scope: 'thread', workingDir: root, hasHistory: true,
    } as any;

    sessionStore.__testOnly_setBeforeRowPersist(() => { throw new Error('persistent write failure'); });
    expect(cancelDaemonQueuedTurnForRecall(ds, 'om_cancel_retry', makeRuntime())).toBe(false);
    expect(ds.activationCancellationPending).toBe(true);
    expect(ds.session.cancelledActivationTurnIds).toEqual(['om_cancel_retry']);
    expect(ds.session.queuedActivationTail?.map((entry: any) => entry.turnId)).toEqual(['om_keep_retry']);
    sessionStore.__testOnly_setBeforeRowPersist(undefined);

    expect(retryCancelledActivationPersistence(ds, sessionStore.updateSession)).toBe(true);
    expect(ds.activationCancellationPending).toBeUndefined();
    const durable = sessionStore.getSessionFresh(session.sessionId)!;
    expect(durable.cancelledActivationTurnIds).toEqual(['om_cancel_retry']);
    expect(durable.queuedActivationTail?.map(entry => entry.turnId)).toEqual(['om_keep_retry']);
  });
});
