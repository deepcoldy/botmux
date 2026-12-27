import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';
import { RecoveryOutcomeStore } from '../src/services/recovery-outcomes.js';
import {
  __testOnly_setRecoveryOutcomeStore,
  observeUnwrittenScheduledReplayRejection,
  prepareRecoveryOutcome,
  recoveryOutcomeStore,
} from '../src/core/recovery-outcome.js';
import { recordScheduledSessionRun } from '../src/core/scheduled-send.js';
import * as pool from '../src/core/worker-pool.js';
import * as store from '../src/services/session-store.js';
import * as permissions from '../src/im/lark/event-dispatcher.js';
import * as manager from '../src/core/session-manager.js';
import {
  canAdmitScheduledCapacityReplay,
  clearLimitedFailedTurn,
  recordFailedTurnTerminal,
  recordLimitedFailedTurn,
  recoverFailedTurn,
} from '../src/core/failed-turn-recovery.js';
import { beginReplyTargetTurn } from '../src/core/reply-target.js';
import type { DaemonSession } from '../src/core/types.js';

const caller = {
  requestUserOpenId: 'ou_user_a',
  requestLarkAppId: 'cli_app',
  senderType: 'user' as const,
};
const baseRequest = {
  turnId: 'om_failed',
  failedAt: '2026-10-16T00:00:00.000Z',
  requestId: 'retry-hardening-1',
  mode: 'retry' as const,
};

let ds: any;
let registry: Map<string, DaemonSession>;
let rows: Map<string, any>;
let outcomeRoot: string;

beforeEach(() => {
  outcomeRoot = mkdtempSync(join(tmpdir(), 'recovery-hardening-'));
  __testOnly_setRecoveryOutcomeStore(new RecoveryOutcomeStore(outcomeRoot));
  ds = {
    session: {
      sessionId: 'old',
      larkAppId: 'cli_app',
      status: 'active',
      cliId: 'codex',
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      scope: 'thread',
      title: 'task',
      ownerOpenId: 'ou_owner_b',
      workerGeneration: 1,
      replyTargets: {
        om_failed: {
          senderOpenId: 'ou_user_a',
          participants: [{ openId: 'ou_user_a', isBot: false }],
          updatedAt: baseRequest.failedAt,
        },
      },
      lastFailedTurn: {
        turnId: baseRequest.turnId,
        failedAt: baseRequest.failedAt,
        status: 'failed',
        userPrompt: 'original task',
        cliInput: 'original wrapped input',
        retryCount: 0,
        trustedCaller: caller,
      },
    },
    larkAppId: 'cli_app',
    chatId: 'oc_chat',
    chatType: 'group',
    scope: 'thread',
    workingDir: '/tmp/work',
    hasHistory: true,
    workerGeneration: 1,
    lastMessageAt: Date.parse(baseRequest.failedAt) - 1000,
    lastCliInputTurnId: baseRequest.turnId,
    lastUserPrompt: 'original task',
    lastCliInput: 'original wrapped input',
    lastScreenStatus: 'idle',
    worker: { killed: false },
    cliVersion: 'test',
    currentReplyTarget: { turnId: baseRequest.turnId },
  };
  registry = new Map([['om_root:cli_app', ds]]);
  rows = new Map([['old', structuredClone(ds.session)]]);
  vi.spyOn(pool, 'findActiveBySessionId').mockImplementation(
    id => [...registry.values()].find(item => item.session.sessionId === id),
  );
  vi.spyOn(pool, 'getActiveSessionsRegistry').mockReturnValue(registry);
  vi.spyOn(store, 'getOwnedSession').mockImplementation(id => rows.get(id));
  vi.spyOn(store, 'updateSession').mockImplementation(row => {
    const cloned = structuredClone(row);
    Object.assign(row, cloned);
    rows.set(row.sessionId, structuredClone(row));
  });
  vi.spyOn(store, 'closeSession').mockImplementation(id => {
    const existing = rows.get(id);
    if (existing) existing.status = 'closed';
  });
  vi.spyOn(pool, 'closeSessionForBackgroundCleanup').mockImplementation(async id => {
    const existing = rows.get(id);
    if (existing) existing.status = 'closed';
    registry.clear();
    return { ok: true, outcome: 'closed', alreadyClosed: false, known: true } as any;
  });
  vi.spyOn(store, 'createSession').mockImplementation((chat, root, title, chatType, scope) => {
    const row = {
      sessionId: 'new',
      status: 'active',
      chatId: chat,
      rootMessageId: root,
      title,
      chatType,
      scope,
      createdAt: baseRequest.failedAt,
    } as any;
    rows.set('new', structuredClone(row));
    return row;
  });
  vi.spyOn(pool, 'setActiveSessionIfActive').mockImplementation((map, key, value) => {
    map.set(key, value);
    return true;
  });
  vi.spyOn(pool, 'sendWorkerInput').mockReturnValue(true);
  vi.spyOn(pool, 'forkWorker').mockImplementation((_target, _input, _resume, options) => {
    options?.onAdmission?.('accepted');
    return true;
  });
  vi.spyOn(permissions, 'canTalk').mockReturnValue(true);
  vi.spyOn(pool, 'prepareFailedTurnRecoveryIdentity').mockResolvedValue(undefined);
  vi.spyOn(manager, 'rememberLastCliInput').mockImplementation((target, prompt, input, turnId) => {
    target.lastUserPrompt = prompt;
    target.lastCliInput = typeof input === 'string' ? input : input.content;
    target.lastCliInputTurnId = turnId;
    target.session.lastCliInputTurnId = turnId;
  });
  vi.spyOn(manager, 'buildFollowUpCliInput').mockImplementation((prompt, id) => ({
    content: `${id}:${prompt}`,
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  __testOnly_setRecoveryOutcomeStore();
  rmSync(outcomeRoot, { recursive: true, force: true });
});

describe('failed-turn recovery state machine hardening', () => {
  describe('receipt consistency and persistence failure rollback', () => {
    it('rolls back in-memory attempting receipt when pre-dispatch persistence throws so subsequent retries and cleanup succeed', async () => {
      ds.session.lastFailedTurn.limitedSnapshot = true;
      ds.usageLimit = { limited: true, kind: 'rate' };
      ds.lastScreenStatus = 'limited';

      vi.mocked(store.updateSession).mockImplementationOnce(() => {
        throw new Error('sqlite busy before dispatch');
      });

      await expect(recoverFailedTurn('old', baseRequest)).rejects.toThrow('sqlite busy before dispatch');
      expect(ds.session.lastFailedTurn?.recovery).toBeUndefined();
      expect(rows.get('old')?.lastFailedTurn?.recovery).toBeUndefined();
      expect(pool.sendWorkerInput).not.toHaveBeenCalled();

      // Different requestId must not be rejected with failure_already_claimed.
      const second = await recoverFailedTurn('old', {
        ...baseRequest,
        requestId: 'retry-hardening-2',
      });
      expect(second).toMatchObject({ ok: true, state: 'accepted' });
      expect(pool.sendWorkerInput).toHaveBeenCalledTimes(1);
    });

    it('allows same requestId to actually dispatch after pre-dispatch persistence rollback instead of returning a phantom attempting receipt', async () => {
      vi.mocked(store.updateSession).mockImplementationOnce(() => {
        throw new Error('transient disk error');
      });

      await expect(recoverFailedTurn('old', baseRequest)).rejects.toThrow('transient disk error');
      expect(ds.session.lastFailedTurn?.recovery).toBeUndefined();

      const retry = await recoverFailedTurn('old', baseRequest);
      expect(retry).toMatchObject({ ok: true, state: 'accepted' });
      expect(pool.sendWorkerInput).toHaveBeenCalledTimes(1);
    });

    it('does not wedge clearLimitedFailedTurn after a failed pre-dispatch claim write', async () => {
      ds.session.lastFailedTurn.limitedSnapshot = true;
      ds.usageLimit = { limited: true, kind: 'rate' };
      ds.lastScreenStatus = 'limited';

      vi.mocked(store.updateSession).mockImplementationOnce(() => {
        throw new Error('transient write failure');
      });
      await expect(recoverFailedTurn('old', baseRequest)).rejects.toThrow('transient write failure');

      clearLimitedFailedTurn(ds, baseRequest.turnId);
      expect(ds.session.lastFailedTurn).toBeUndefined();
      expect(rows.get('old')?.lastFailedTurn).toBeUndefined();
    });

    it('handles secondary persistence failures in abandonUndispatched and catch settle without throwing or splitting memory from disk', async () => {
      let updateCalls = 0;
      vi.mocked(store.updateSession).mockImplementation(row => {
        updateCalls += 1;
        if (updateCalls === 1) {
          // Initial write-ahead attempting receipt succeeds.
          const cloned = structuredClone(row);
          Object.assign(row, cloned);
          rows.set(row.sessionId, structuredClone(row));
          return;
        }
        // Subsequent writes (target persist, abandonUndispatched rollback,
        // and catch dispatch_unknown persist) all fail.
        throw new Error(`disk offline #${updateCalls}`);
      });

      const result = await recoverFailedTurn('old', baseRequest);
      expect(result).toMatchObject({
        ok: true,
        state: 'dispatch_unknown',
        sessionId: 'old',
        originalTurnId: baseRequest.turnId,
        resultId: expect.any(String),
      });
      expect(pool.sendWorkerInput).not.toHaveBeenCalled();

      // In-memory state stays aligned with the durable disk attempting fence.
      expect(rows.get('old')?.lastFailedTurn?.recovery?.state).toBe('attempting');
      expect(ds.session.lastFailedTurn?.recovery?.state).toBe('attempting');

      // Undispatched live mutations were still rolled back despite storage error.
      expect(ds.activeInteractiveTurn).toBeUndefined();
      expect(ds.session.failedTurnRecovery).toBeUndefined();

      // Outcome archive still receives dispatch_unknown notification.
      if (!result.ok || !result.resultId) throw new Error('expected resultId');
      expect(recoveryOutcomeStore().read(result.resultId)?.dispatch).toBe('dispatch_unknown');
    });

    it('keeps memory fence aligned with disk and notifies outcome store when post-IPC persistence fails repeatedly', async () => {
      let updateCalls = 0;
      vi.mocked(store.updateSession).mockImplementation(row => {
        updateCalls += 1;
        if (updateCalls <= 3) {
          // 1: initial attempting receipt, 2: target session update, 3: pre-await persistRecord
          const cloned = structuredClone(row);
          Object.assign(row, cloned);
          rows.set(row.sessionId, structuredClone(row));
          return;
        }
        // 4: post-IPC target session update, 5: catch dispatch_unknown persist
        throw new Error(`post-ipc disk error #${updateCalls}`);
      });

      const result = await recoverFailedTurn('old', baseRequest);
      expect(result).toMatchObject({ ok: true, state: 'dispatch_unknown', resultId: expect.any(String) });
      expect(pool.sendWorkerInput).toHaveBeenCalledTimes(1);
      // ipcAttempted was true, so activeInteractiveTurn must NOT be rolled back as undispatched.
      expect(ds.activeInteractiveTurn?.turnId).toBe(result.ok ? result.turnId : undefined);
      expect(rows.get('old')?.lastFailedTurn?.recovery?.state).toBe('attempting');
      expect(ds.session.lastFailedTurn?.recovery?.state).toBe('attempting');
      if (!result.ok || !result.resultId) throw new Error('expected resultId');
      expect(recoveryOutcomeStore().read(result.resultId)?.dispatch).toBe('dispatch_unknown');
    });

    it('cleans up fresh target registry and keeps persisted sessionId/state consistent when closeSession and fallback persist both fail', async () => {
      let updateCalls = 0;
      vi.mocked(store.updateSession).mockImplementation(row => {
        updateCalls += 1;
        if (updateCalls <= 2) {
          // 1: initial attempting receipt on 'old', 2: created 'new' session update
          const cloned = structuredClone(row);
          Object.assign(row, cloned);
          rows.set(row.sessionId, structuredClone(row));
          return;
        }
        throw new Error(`fresh outage #${updateCalls}`);
      });
      vi.mocked(store.closeSession).mockImplementation(() => {
        throw new Error('closeSession failed during outage');
      });

      const result = await recoverFailedTurn('old', { ...baseRequest, mode: 'fresh' });
      expect(result).toMatchObject({ ok: true, state: 'dispatch_unknown' });
      expect(registry.size).toBe(0);
      expect(pool.forkWorker).not.toHaveBeenCalled();
      expect(ds.session.lastFailedTurn?.recovery).toMatchObject({
        state: 'attempting',
        sessionId: 'old',
      });
      expect(rows.get('old')?.lastFailedTurn?.recovery).toMatchObject({
        state: 'attempting',
        sessionId: 'old',
      });
    });
  });

  describe('bounded limited failed-turn retries without orphan timers', () => {
    it('does not leak orphan timers on consecutive recordLimitedFailedTurn failures and stops after bounded attempts', () => {
      vi.useFakeTimers();
      delete ds.session.lastFailedTurn;
      ds.activeInteractiveTurn = { turnId: baseRequest.turnId, caller };
      ds.usageLimit = { limited: true, kind: 'rate' };

      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
      let updateAttempts = 0;
      vi.mocked(store.updateSession).mockImplementation(() => {
        updateAttempts += 1;
        throw new Error('persistent sqlite readonly');
      });

      expect(() => recordLimitedFailedTurn(ds, baseRequest.turnId)).toThrow('persistent sqlite readonly');
      expect(updateAttempts).toBe(1);
      expect(setTimeoutSpy).toHaveBeenCalledTimes(1);

      // Step through the first retry (500ms): must schedule ONLY 1 replacement timer, never 2.
      vi.advanceTimersByTime(500);
      expect(updateAttempts).toBe(2);
      expect(setTimeoutSpy).toHaveBeenCalledTimes(2);

      // Step through the second retry (1000ms): still strictly 1 timer per failure.
      vi.advanceTimersByTime(1000);
      expect(updateAttempts).toBe(3);
      expect(setTimeoutSpy).toHaveBeenCalledTimes(3);

      // Advance well past the entire 12-attempt backoff window (~4 minutes) and then another 10 minutes.
      vi.advanceTimersByTime(15 * 60_000);
      expect(updateAttempts).toBe(13); // 1 initial + 12 bounded retries
      expect(setTimeoutSpy).toHaveBeenCalledTimes(12); // 12 retry timers total, none scheduled after exhaustion

      // Advancing another 10 minutes must never fire again.
      vi.advanceTimersByTime(10 * 60_000);
      expect(updateAttempts).toBe(13);
      expect(setTimeoutSpy).toHaveBeenCalledTimes(12);
    });

    it('does not leak orphan timers when directFailure proof sync fails repeatedly on an existing limitedSnapshot', () => {
      vi.useFakeTimers();
      ds.session.lastFailedTurn.limitedSnapshot = true;
      ds.usageLimit = { limited: true, kind: 'usage', directFailure: true };

      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
      let updateAttempts = 0;
      vi.mocked(store.updateSession).mockImplementation(() => {
        updateAttempts += 1;
        throw new Error('disk full');
      });

      expect(() => recordLimitedFailedTurn(ds, baseRequest.turnId)).toThrow('disk full');
      expect(updateAttempts).toBe(1);
      expect(setTimeoutSpy).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(500);
      expect(updateAttempts).toBe(2);
      expect(setTimeoutSpy).toHaveBeenCalledTimes(2);

      vi.advanceTimersByTime(20 * 60_000);
      expect(updateAttempts).toBe(13);
      expect(setTimeoutSpy).toHaveBeenCalledTimes(12);
    });

    it('bounds clearLimitedFailedTurn retry attempts under persistent storage outage', () => {
      vi.useFakeTimers();
      ds.session.lastFailedTurn.limitedSnapshot = true;

      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
      let updateAttempts = 0;
      vi.mocked(store.updateSession).mockImplementation(() => {
        updateAttempts += 1;
        throw new Error('sqlite readonly');
      });

      clearLimitedFailedTurn(ds, baseRequest.turnId);
      expect(updateAttempts).toBe(1);
      expect(setTimeoutSpy).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(20 * 60_000);
      expect(updateAttempts).toBe(13); // 1 initial + 12 bounded retries
      expect(setTimeoutSpy).toHaveBeenCalledTimes(12);

      vi.advanceTimersByTime(10 * 60_000);
      expect(updateAttempts).toBe(13);
      expect(setTimeoutSpy).toHaveBeenCalledTimes(12);
    });
  });

  describe('scheduled capacity replay continuation fences and cancelled terminal cleanup', () => {
    function setupScheduledReplayFixture(options?: { continuation?: boolean }) {
      const originalTurnId = 'schedule:direct01:11111111-1234-1234-1234-123456789abc';
      const firstReplayTurn = 'schedule:direct01:22222222-1234-1234-1234-123456789abc';
      const continuationTurn = 'schedule:direct01:33333333-1234-1234-1234-123456789abc';

      ds.session.lastFailedTurn = undefined;
      ds.lastCliInputTurnId = originalTurnId;
      ds.lastUserPrompt = 'scheduled check';
      ds.lastCliInput = 'wrapped scheduled check';
      ds.session.workerGeneration = 1;
      beginReplyTargetTurn(ds, 'om_root', originalTurnId, undefined, {
        senderOpenId: 'ou_bot',
        participants: [{ openId: 'ou_bot', isBot: true }],
      });
      recordFailedTurnTerminal(
        ds,
        { turnId: originalTurnId, status: 'failed', errorCode: 'codex_rate_limited' },
        { workerGeneration: 1, caller: undefined, silent: false },
      );
      const failure = ds.session.lastFailedTurn;
      recordScheduledSessionRun(ds.session, {
        taskId: 'direct01',
        runId: 'run-1',
        turnId: originalTurnId,
      });
      recordScheduledSessionRun(ds.session, {
        taskId: 'direct01',
        runId: 'run-1',
        turnId: firstReplayTurn,
        recoveryOfTurnId: originalTurnId,
      });
      if (options?.continuation) {
        recordScheduledSessionRun(ds.session, {
          taskId: 'direct01',
          runId: 'run-1',
          turnId: continuationTurn,
          recoveryOfTurnId: originalTurnId,
        });
      }

      const archive = recoveryOutcomeStore();
      const outcome = prepareRecoveryOutcome(ds, failure, 'sched-req-1', firstReplayTurn);
      archive.target(outcome.id, ds.session.sessionId);
      archive.dispatch(outcome.id, 'accepted');

      const activeTurn = options?.continuation ? continuationTurn : firstReplayTurn;
      ds.session.failedTurnRecovery = {
        originalTurnId,
        turnId: activeTurn,
        recoveryLogicalTurnId: firstReplayTurn,
        recoveryAttempt: options?.continuation ? 1 : 0,
        scheduleReplay: true,
        resultId: outcome.id,
        caller: { requestLarkAppId: ds.larkAppId, source: 'failed_turn_recovery' },
      };
      failure.recovery = {
        turnId: firstReplayTurn,
        resultId: outcome.id,
        state: 'accepted',
        mode: 'retry',
        sessionId: ds.session.sessionId,
        requestId: 'sched-req-1',
      };
      return { originalTurnId, firstReplayTurn, continuationTurn, activeTurn, failure, outcome, archive };
    }

    it('blocks continuation admission when capacityReplayRetired is true, dispatch is cancelled, or execution is completed/cancelled, while allowing failed prior attempt', () => {
      vi.stubEnv('SESSION_DATA_DIR', outcomeRoot);
      const { continuationTurn, failure, outcome, archive } = setupScheduledReplayFixture({ continuation: true });

      // Healthy continuation with no terminal yet is admitted.
      expect(canAdmitScheduledCapacityReplay(ds, continuationTurn)).toBe(true);

      // Prior attempt failed -> continuation is still admitted.
      archive.terminal(
        {
          id: outcome.id,
          appId: ds.larkAppId,
          sessionId: ds.session.sessionId,
          turnId: outcome.turnId,
          workerGeneration: 1,
        },
        { status: 'failed', errorCode: 'rate_limited', completedAt: '2026-10-16T00:01:00.000Z' },
      );
      expect(canAdmitScheduledCapacityReplay(ds, continuationTurn)).toBe(true);

      // Retired failure must reject continuation.
      failure.capacityReplayRetired = true;
      expect(canAdmitScheduledCapacityReplay(ds, continuationTurn)).toBe(false);
      delete failure.capacityReplayRetired;
      expect(canAdmitScheduledCapacityReplay(ds, continuationTurn)).toBe(true);

      // Cancelled dispatch in outcome store must reject continuation.
      archive.dispatch(outcome.id, 'cancelled');
      expect(canAdmitScheduledCapacityReplay(ds, continuationTurn)).toBe(false);
      archive.dispatch(outcome.id, 'accepted');
      expect(canAdmitScheduledCapacityReplay(ds, continuationTurn)).toBe(true);
    });

    it.each(['completed', 'cancelled'] as const)(
      'blocks continuation admission when outcome execution status is %s',
      status => {
        vi.stubEnv('SESSION_DATA_DIR', outcomeRoot);
        const { continuationTurn, outcome, archive } = setupScheduledReplayFixture({ continuation: true });
        archive.terminal(
          {
            id: outcome.id,
            appId: ds.larkAppId,
            sessionId: ds.session.sessionId,
            turnId: outcome.turnId,
            workerGeneration: 1,
          },
          { status, completedAt: '2026-10-16T00:02:00.000Z' },
        );
        expect(canAdmitScheduledCapacityReplay(ds, continuationTurn)).toBe(false);
      },
    );

    it('replays pending rejection observations before admitting a continuation', () => {
      vi.stubEnv('SESSION_DATA_DIR', outcomeRoot);
      const { continuationTurn, outcome, archive } = setupScheduledReplayFixture({ continuation: true });
      const spy = vi.spyOn(archive, 'terminal').mockImplementationOnce(() => {
        throw new Error('archive transiently locked');
      });
      try {
        expect(observeUnwrittenScheduledReplayRejection(ds, continuationTurn, 1)).toBe(true);
        expect(archive.read(outcome.id)?.execution).toBeUndefined();
      } finally {
        spy.mockRestore();
      }
      // canAdmitScheduledCapacityReplay calls replayRecoveryObservations() before reading outcome.
      expect(canAdmitScheduledCapacityReplay(ds, continuationTurn)).toBe(false);
    });

    it('rejects continuation when resultId is missing or outcome binding mismatches session/app/turn', () => {
      vi.stubEnv('SESSION_DATA_DIR', outcomeRoot);
      const { continuationTurn } = setupScheduledReplayFixture({ continuation: true });

      const originalResultId = ds.session.failedTurnRecovery.resultId;
      delete ds.session.failedTurnRecovery.resultId;
      expect(canAdmitScheduledCapacityReplay(ds, continuationTurn)).toBe(false);
      ds.session.failedTurnRecovery.resultId = originalResultId;

      const originalAppId = ds.larkAppId;
      ds.larkAppId = 'cli_other_app';
      expect(canAdmitScheduledCapacityReplay(ds, continuationTurn)).toBe(false);
      ds.larkAppId = originalAppId;

      const originalLogical = ds.session.failedTurnRecovery.recoveryLogicalTurnId;
      ds.session.failedTurnRecovery.recoveryLogicalTurnId = 'schedule:direct01:99999999-1234-1234-1234-123456789abc';
      expect(canAdmitScheduledCapacityReplay(ds, continuationTurn)).toBe(false);
      ds.session.failedTurnRecovery.recoveryLogicalTurnId = originalLogical;

      expect(canAdmitScheduledCapacityReplay(ds, continuationTurn)).toBe(true);
    });

    it('rejects first-hop replay when lastFailedTurn was replaced by an unrelated failure or when replay.originalTurnId already delivered', async () => {
      vi.stubEnv('SESSION_DATA_DIR', outcomeRoot);
      const { originalTurnId, firstReplayTurn, failure } = setupScheduledReplayFixture({ continuation: false });
      expect(canAdmitScheduledCapacityReplay(ds, firstReplayTurn)).toBe(true);

      // Unrelated failure replacing lastFailedTurn must be rejected.
      const savedFailure = ds.session.lastFailedTurn;
      ds.session.lastFailedTurn = {
        turnId: 'om_unrelated',
        failedAt: '2026-10-16T00:05:00.000Z',
        status: 'failed',
        userPrompt: 'other',
        cliInput: 'other',
        retryCount: 0,
      };
      expect(canAdmitScheduledCapacityReplay(ds, firstReplayTurn)).toBe(false);

      // Even if failure.turnId differs from replay.originalTurnId (e.g. chained failure
      // bound via recovery.resultId), originalCapacityOutput must still inspect replay.originalTurnId.
      ds.session.lastFailedTurn = {
        ...savedFailure,
        turnId: 'schedule:direct01:aaaaaaaa-1234-1234-1234-123456789abc',
        originalTurnId: undefined,
        recovery: failure.recovery,
      };
      const ledger = new TurnSendLedger(outcomeRoot);
      const key = { larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: originalTurnId };
      try {
        await ledger.execute(key, 'final', 'already delivered original output', async () => 'om_delivered_orig');
        expect(canAdmitScheduledCapacityReplay(ds, firstReplayTurn)).toBe(false);
      } finally {
        rmSync(ledger.recordPath(key), { force: true });
      }
    });

    it('clears unclaimed provisional limitedSnapshot on current-generation cancelled terminal without touching claimed or formal records', () => {
      ds.workerGeneration = 5;
      ds.session.workerGeneration = 5;
      ds.usageLimit = { limited: true, kind: 'rate' };
      ds.session.lastFailedTurn = {
        ...ds.session.lastFailedTurn,
        errorCode: 'rate_limited',
        limitedSnapshot: true,
      };

      // Stale generation cancelled terminal must NOT clear the provisional snapshot.
      recordFailedTurnTerminal(
        ds,
        { turnId: baseRequest.turnId, status: 'cancelled' },
        { workerGeneration: 4, caller, silent: false },
      );
      expect(ds.session.lastFailedTurn?.turnId).toBe(baseRequest.turnId);

      // Current generation cancelled terminal MUST clear the unclaimed provisional snapshot.
      recordFailedTurnTerminal(
        ds,
        { turnId: baseRequest.turnId, status: 'cancelled' },
        { workerGeneration: 5, caller, silent: false },
      );
      expect(ds.session.lastFailedTurn).toBeUndefined();
      expect(rows.get('old')?.lastFailedTurn).toBeUndefined();

      // Claimed limitedSnapshot must survive cancelled terminal and retire capacity replay.
      ds.session.lastFailedTurn = {
        turnId: baseRequest.turnId,
        failedAt: baseRequest.failedAt,
        status: 'failed',
        errorCode: 'rate_limited',
        userPrompt: 'original task',
        cliInput: 'original wrapped input',
        retryCount: 0,
        trustedCaller: caller,
        limitedSnapshot: true,
        recovery: {
          requestId: 'req-claimed',
          mode: 'retry',
          turnId: 'bmx-recovery-claimed',
          sessionId: 'old',
          state: 'accepted',
        },
      };
      recordFailedTurnTerminal(
        ds,
        { turnId: baseRequest.turnId, status: 'cancelled' },
        { workerGeneration: 5, caller, silent: false },
      );
      expect(ds.session.lastFailedTurn?.recovery?.requestId).toBe('req-claimed');
      expect(ds.session.lastFailedTurn?.capacityReplayRetired).toBe(true);

      // Formal non-provisional failed terminal must survive cancelled terminal and retire capacity replay.
      ds.session.lastFailedTurn = {
        turnId: baseRequest.turnId,
        failedAt: baseRequest.failedAt,
        status: 'failed',
        errorCode: 'rate_limited',
        userPrompt: 'original task',
        cliInput: 'original wrapped input',
        retryCount: 0,
        trustedCaller: caller,
      };
      recordFailedTurnTerminal(
        ds,
        { turnId: baseRequest.turnId, status: 'cancelled' },
        { workerGeneration: 5, caller, silent: false },
      );
      expect(ds.session.lastFailedTurn?.turnId).toBe(baseRequest.turnId);
      expect(ds.session.lastFailedTurn?.capacityReplayRetired).toBe(true);
    });
  });

  describe('timestamp NaN fail-closed protection and fresh-mode target linearization boundary', () => {
    it.each([
      ['corrupted failedAt string', () => {
        ds.session.lastFailedTurn.failedAt = 'not-a-date';
      }, { failedAt: 'not-a-date' }],
      ['NaN lastMessageAt', () => {
        ds.lastMessageAt = Number.NaN;
      }, {}],
      ['Infinity lastMessageAt', () => {
        ds.lastMessageAt = Number.POSITIVE_INFINITY;
      }, {}],
      ['NaN lastDirectTerminalInputAt', () => {
        ds.lastDirectTerminalInputAt = Number.NaN;
      }, {}],
    ] as const)('fails closed with newer_input on invalid timestamp (%s)', async (_label, mutate, overrides) => {
      mutate();
      const result = await recoverFailedTurn('old', { ...baseRequest, ...overrides });
      expect(result).toEqual({ ok: false, error: 'newer_input' });
      expect(store.updateSession).not.toHaveBeenCalled();
      expect(pool.sendWorkerInput).not.toHaveBeenCalled();
      expect(pool.closeSessionForBackgroundCleanup).not.toHaveBeenCalled();
    });

    it.each([
      ['pendingPrompt', (target: any) => { target.pendingPrompt = { content: 'concurrent' }; }],
      ['pendingFollowUps', (target: any) => { target.pendingFollowUps = ['follow-up']; }],
      ['pendingFollowUpTurnIds', (target: any) => { target.pendingFollowUpTurnIds = ['om_follow']; }],
      ['foreign activeInteractiveTurn', (target: any) => { target.activeInteractiveTurn = { turnId: 'om_foreign' }; }],
      ['foreign lastCliInputTurnId', (target: any) => { target.lastCliInputTurnId = 'om_foreign'; }],
      ['lastMessageAt advanced', (target: any) => { target.lastMessageAt += 1; }],
      ['lastMessageAt NaN', (target: any) => { target.lastMessageAt = Number.NaN; }],
      ['working screen status', (target: any) => { target.lastScreenStatus = 'working'; }],
      ['analyzing screen status', (target: any) => { target.lastScreenStatus = 'analyzing'; }],
      ['ordinaryTurnRecovery backoff', (target: any) => { target.session.ordinaryTurnRecovery = { status: 'backoff' }; }],
      ['protected mutation ownership', (target: any) => { target.session.queuedActivationPending = true; }],
    ] as const)(
      'cancels fresh recovery and cleans up new target when concurrent mutation occurs during identity await (%s)',
      async (_label, mutateTarget) => {
        vi.mocked(pool.prepareFailedTurnRecoveryIdentity).mockImplementation(async target => {
          mutateTarget(target);
        });

        const result = await recoverFailedTurn('old', { ...baseRequest, mode: 'fresh' });
        expect(result).toMatchObject({ ok: true, state: 'cancelled' });
        expect(pool.forkWorker).not.toHaveBeenCalled();
        expect(registry.size).toBe(0);
        expect(rows.get('new')?.status).toBe('closed');
      },
    );

    it('still admits fresh recovery when target has no concurrent mutations during identity await', async () => {
      const result = await recoverFailedTurn('old', { ...baseRequest, mode: 'fresh' });
      expect(result).toMatchObject({ ok: true, state: 'accepted', sessionId: 'new' });
      expect(pool.forkWorker).toHaveBeenCalledTimes(1);
    });
  });
});
