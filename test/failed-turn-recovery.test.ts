import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';
import { nativeFinalPublicationContent, outputDeliveryJournal } from '../src/services/output-delivery-journal.js';
import { existingImDeliveryOutput } from '../src/services/im-delivery-recovery.js';
import { outputSnapshot } from '../src/services/universal-output-handoff.js';
import { dispatchDeferredTopicSend } from '../src/cli/deferred-topic-send.js';
import { prepareScheduledRecoveryRun, recordScheduledSessionRun } from '../src/core/scheduled-send.js';
import { advanceDeferredScheduleReplay } from '../src/core/deferred-schedule-replay.js';
import { scheduledAuthorityAdmissionKey, trustedCallerForScheduledTask } from '../src/core/scheduled-turn-provenance.js';
import type { ScheduleAuthorityRecord } from '../src/services/schedule-authority-store.js';
import type { ScheduledTask } from '../src/types.js';
import * as scheduler from '../src/core/scheduler.js';
import { ProtectedResultStore } from '../src/services/protected-result-store.js';
import { __testOnly_setRecoveryOutcomeStore, observeUnwrittenScheduledReplayRejection, prepareRecoveryOutcome,
  recoveryOutcomeStore, linkRecoveryOutcomeContinuation, replayRecoveryObservations } from '../src/core/recovery-outcome.js';
import { RecoveryOutcomeStore, recoveryStage } from '../src/services/recovery-outcomes.js';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { recoveryCardOutput } from './helpers/recovery-reply-card.js';
import { noteReplyCardTurnStarted } from '../src/core/reply-card-turn-start.js';
import * as pool from '../src/core/worker-pool.js';
import * as store from '../src/services/session-store.js';
import * as permissions from '../src/im/lark/event-dispatcher.js';
import * as manager from '../src/core/session-manager.js';
import { recoverFailedTurn, parseFailedTurnRecoveryRequest, noteFailedTurnRecoveryInput, canAdmitScheduledCapacityReplay,
  failedTurnCaller, recordLimitedFailedTurn, clearLimitedFailedTurn, recordFailedTurnTerminal } from '../src/core/failed-turn-recovery.js';
import type { DaemonSession } from '../src/core/types.js';
import { isSilentScheduledTurn } from '../src/core/silent-schedule-turns.js';
import { REPLY_TARGETS_MAX, beginReplyTargetTurn, inheritTurnReplyRouting, frozenReplyContextForTurn, resolveSessionReplyTarget } from '../src/core/reply-target.js';

const caller = { requestUserOpenId: 'ou_user_a', requestLarkAppId: 'cli_app', senderType: 'user' as const };
const request = { turnId: 'om_failed', failedAt: '2026-10-16T00:00:00.000Z', requestId: 'retry-1', mode: 'retry' as const };
let ds: any;
let registry: Map<string, DaemonSession>;
let rows: Map<string, any>;
let order: string[];
let outcomeRoot: string;

beforeEach(() => {
  outcomeRoot = mkdtempSync(join(tmpdir(), 'recovery-outcome-case-'));
  __testOnly_setRecoveryOutcomeStore(new RecoveryOutcomeStore(outcomeRoot));
  order = [];
  ds = { session: { sessionId: 'old', larkAppId: 'cli_app', status: 'active', cliId: 'codex', chatId: 'oc_chat',
    rootMessageId: 'om_root', scope: 'thread', title: 'task', ownerOpenId: 'ou_owner_b',
    replyTargets: { om_failed: { senderOpenId: 'ou_user_a', participants: [{ openId: 'ou_user_a', isBot: false }], updatedAt: request.failedAt } },
    lastFailedTurn: { turnId: request.turnId, failedAt: request.failedAt, status: 'failed',
      userPrompt: 'original task', cliInput: 'original wrapped input', retryCount: 0, trustedCaller: caller } },
    larkAppId: 'cli_app', chatId: 'oc_chat', chatType: 'group', scope: 'thread',
    workingDir: '/tmp/work', hasHistory: true, lastMessageAt: Date.parse(request.failedAt) - 1000,
    lastCliInputTurnId: request.turnId, lastScreenStatus: 'idle', worker: { killed: false }, cliVersion: 'test',
    currentReplyTarget: { turnId: request.turnId } };
  registry = new Map([['om_root:cli_app', ds]]);
  rows = new Map([['old', ds.session]]);
  vi.spyOn(pool, 'findActiveBySessionId').mockImplementation(id => [...registry.values()].find(x => x.session.sessionId === id));
  vi.spyOn(pool, 'getActiveSessionsRegistry').mockReturnValue(registry);
  vi.spyOn(store, 'getOwnedSession').mockImplementation(id => rows.get(id));
  vi.spyOn(store, 'updateSession').mockImplementation(row => {
    order.push('persist');
    // Real SQLite persistence refreshes nested row objects after every write.
    Object.assign(row, structuredClone(row));
    rows.set(row.sessionId, row);
  });
  vi.spyOn(store, 'closeSession').mockImplementation(id => { rows.get(id).status = 'closed'; });
  vi.spyOn(pool, 'closeSessionForBackgroundCleanup').mockImplementation(async id => {
    order.push('close'); rows.get(id).status = 'closed'; registry.clear();
    return { ok: true, outcome: 'closed', alreadyClosed: false, known: true } as any;
  });
  vi.spyOn(store, 'createSession').mockImplementation((chat, root, title, chatType, scope) => {
    const row = { sessionId: 'new', status: 'active', chatId: chat, rootMessageId: root, title, chatType, scope, createdAt: request.failedAt } as any;
    rows.set('new', row); return row;
  });
  vi.spyOn(pool, 'setActiveSessionIfActive').mockImplementation((map, key, value) => { map.set(key, value); return true; });
  vi.spyOn(pool, 'sendWorkerInput').mockImplementation(() => { order.push('send'); return true; });
  vi.spyOn(pool, 'forkWorker').mockImplementation((_target, _input, _resume, options) => {
    order.push('fork'); options?.onAdmission?.('accepted'); return true;
  });
  vi.spyOn(permissions, 'canTalk').mockReturnValue(true);
  vi.spyOn(pool, 'prepareFailedTurnRecoveryIdentity').mockResolvedValue(undefined);
  vi.spyOn(manager, 'rememberLastCliInput').mockImplementation((target, prompt, input, turnId) => {
    target.lastUserPrompt = prompt; target.lastCliInput = typeof input === 'string' ? input : input.content;
    target.lastCliInputTurnId = turnId; target.session.lastCliInputTurnId = turnId;
  });
  vi.spyOn(manager, 'buildFollowUpCliInput').mockImplementation((prompt, id) => ({ content: `${id}:${prompt}` }));
});
afterEach(() => { __testOnly_setRecoveryOutcomeStore(); rmSync(outcomeRoot, { recursive: true, force: true }); });

afterEach(() => vi.restoreAllMocks());

describe('controlled failed-turn recovery', () => {
  describe('capacity replay from the recorded execution', () => {
    function recordUnbound(turnId: string, limited = false, root = 'om_root') {
      ds.session.lastFailedTurn = undefined;
      ds.lastCliInputTurnId = turnId;
      ds.lastUserPrompt = 'task without a person';
      ds.lastCliInput = 'exact daemon-prepared input';
      ds.session.workerGeneration = 1;
      beginReplyTargetTurn(ds, root, turnId, undefined, {
        senderOpenId: 'ou_bot', participants: [{ openId: 'ou_bot', isBot: true }],
      });
      if (limited) {
        ds.usageLimit = { limited: true, kind: 'rate' };
        ds.lastScreenStatus = 'limited';
        recordLimitedFailedTurn(ds, turnId);
      } else {
        recordFailedTurnTerminal(ds, { turnId, status: 'failed', errorCode: 'codex_rate_limited' },
          { workerGeneration: 1, caller: undefined, silent: false });
      }
      return { ...request, turnId, failedAt: ds.session.lastFailedTurn.failedAt };
    }

    function recordDeferredCapacityFailure(owner?: Pick<ScheduledTask, 'ownerOpenId' | 'ownerUnionId'>) {
      const originalTurnId = 'schedule:direct01:11111111-1234-1234-1234-123456789abc';
      const routingAnchor = 'schedule-task:direct01';
      const task: ScheduledTask = {
        ...owner, id: 'direct01', name: 'silent check', schedule: 'every 30m', prompt: 'check',
        workingDir: '/repo', larkAppId: 'cli_app', chatId: 'oc_chat', executionPosition: 'task',
        enabled: true, createdAt: '2026-10-15T00:00:00.000Z', lastRunId: 'run-original',
      };
      const authority: ScheduleAuthorityRecord = { kind: 'direct', state: 'active', task, runScopes: [], selfManage: false };
      ds.session.rootMessageId = routingAnchor;
      ds.runtimeRoutingAnchor = routingAnchor;
      ds.session.deferredScheduleRun = {
        taskId: task.id, turnId: originalTurnId, routingAnchor,
        topicTitle: 'silent check', createdAt: task.createdAt, runId: task.lastRunId,
      };
      ds.deferredScheduleUnconfirmedTurnId = originalTurnId;
      recordScheduledSessionRun(ds.session, {
        taskId: task.id, runId: task.lastRunId!, turnId: originalTurnId, silent: true,
        replayAuthorityKey: scheduledAuthorityAdmissionKey(authority),
      });
      ds.session.lastFailedTurn = undefined;
      ds.lastCliInputTurnId = originalTurnId;
      ds.lastUserPrompt = 'silent scheduled task';
      ds.lastCliInput = 'exact silent scheduled input';
      ds.session.workerGeneration = 1;
      const scheduledCaller = trustedCallerForScheduledTask(task, ds.larkAppId);
      recordFailedTurnTerminal(ds, { turnId: originalTurnId, status: 'failed', errorCode: 'codex_rate_limited' },
        { workerGeneration: 1, scheduledCaller, caller: failedTurnCaller(ds, originalTurnId, { scheduledCaller }), silent: true });
      return {
        authority, originalTurnId,
        retry: { ...request, turnId: originalTurnId, failedAt: ds.session.lastFailedTurn.failedAt },
      };
    }

    function prepareDeferredReplay(authority: ScheduleAuthorityRecord, afterPrepare?: () => void) {
      vi.spyOn(scheduler, 'getScheduleAuthorityRecord').mockReturnValue(authority);
      vi.spyOn(scheduler, 'revokeManualRunTurn').mockImplementation(() => {});
      vi.mocked(pool.prepareFailedTurnRecoveryIdentity).mockImplementation(async (target, turnId) => {
        prepareScheduledRecoveryRun(target.session, turnId, {
          getAuthority: () => authority,
          admitManualTurn: () => false,
          persist: () => store.updateSession(target.session),
        });
        await advanceDeferredScheduleReplay(target, turnId, () => store.updateSession(target.session));
        afterPrepare?.();
      });
    }

    it.each(['unchanged', 'permission revoked', 'owner changed', 'next occurrence'] as const)(
      'rechecks the original scheduled actor before a capacity retry (%s)', async scenario => {
        const { authority, originalTurnId, retry } = recordDeferredCapacityFailure({
          ownerOpenId: 'ou_creator', ownerUnionId: 'on_creator',
        });
        const original = trustedCallerForScheduledTask(authority.task, ds.larkAppId)!;
        expect(ds.session.lastFailedTurn.trustedCaller).toEqual(original);
        prepareDeferredReplay(authority, () => {
          if (scenario === 'permission revoked') vi.mocked(permissions.canTalk).mockReturnValue(false);
          if (scenario === 'owner changed') authority.task.ownerUnionId = 'on_other';
          if (scenario === 'next occurrence') authority.task.lastRunId = 'run-next';
        });
        const result = await recoverFailedTurn('old', retry);
        expect(permissions.canTalk).toHaveBeenCalledWith('cli_app', 'oc_chat', 'ou_creator', undefined, 'on_creator', 'group');
        if (scenario === 'unchanged') {
          expect(result).toMatchObject({ ok: true, state: 'accepted', originalTurnId });
          expect(await recoverFailedTurn('old', retry)).toEqual(result);
          expect(pool.sendWorkerInput).toHaveBeenCalledTimes(1);
          expect(pool.sendWorkerInput).toHaveBeenCalledWith(ds, expect.objectContaining({ content: 'exact silent scheduled input' }),
            expect.stringMatching(/^schedule:direct01:/), expect.objectContaining({ trustedCaller: original, atMostOnce: true }));
          expect(ds.session.scheduledRun).toMatchObject({ runId: 'run-original', recoveryOfTurnId: originalTurnId });
        } else {
          expect(result).toMatchObject({ ok: true, state: scenario === 'permission revoked' ? 'cancelled' : 'dispatch_unknown' });
          expect(ds.session.deferredScheduleRun.turnId).toBe(originalTurnId);
          expect(ds.deferredScheduleUnconfirmedTurnId).toBe(originalTurnId);
          expect(pool.sendWorkerInput).not.toHaveBeenCalled();
          expect(pool.forkWorker).not.toHaveBeenCalled();
        }
      });

    it('inherits the verified caller when a semantic terminal rebuilds after live identity is retired', () => {
      const { authority, originalTurnId } = recordDeferredCapacityFailure({
        ownerOpenId: 'ou_creator', ownerUnionId: 'on_creator',
      });
      const original = trustedCallerForScheduledTask(authority.task, ds.larkAppId)!;
      const firstFailedAt = ds.session.lastFailedTurn.failedAt;
      // The replacement producer's terminal reaches bookkeeping with no live
      // map entry (worker generation changed / historical replay).
      recordFailedTurnTerminal(ds, {
        turnId: originalTurnId, status: 'failed', errorCode: 'codex_auth_failed', directFailure: true,
      }, { workerGeneration: 1, caller: undefined, silent: true });
      const updated = ds.session.lastFailedTurn;
      expect(updated.errorCode).toBe('codex_auth_failed');
      expect(updated.directFailure).toBe(true);
      expect(updated.failedAt).toBe(firstFailedAt);
      expect(updated.trustedCaller).toEqual(original);
    });

    it('enriches an identical capacity redelivery when the current generation now carries the verified caller', () => {
      const turnId = 'schedule:direct01:22222222-2222-4222-8222-222222222222';
      const task: ScheduledTask = {
        id: 'direct01', name: 'silent check', schedule: 'every 30m', prompt: 'check',
        workingDir: '/repo', larkAppId: 'cli_app', chatId: 'oc_chat', executionPosition: 'task',
        enabled: true, createdAt: '2026-10-15T00:00:00.000Z', lastRunId: 'run-original',
        ownerOpenId: 'ou_creator', ownerUnionId: 'on_creator',
      };
      const original = trustedCallerForScheduledTask(task, ds.larkAppId)!;
      ds.session.lastFailedTurn = undefined;
      ds.lastCliInputTurnId = turnId;
      ds.lastUserPrompt = 'silent scheduled task';
      ds.lastCliInput = 'exact silent scheduled input';
      ds.workerGeneration = 2;
      ds.session.workerGeneration = 2;
      // A stale-generation historical terminal lands before the current
      // generation can supply the verified principal / capacity replay.
      recordFailedTurnTerminal(ds,
        { turnId, status: 'failed', errorCode: 'codex_rate_limited' },
        { workerGeneration: 1, caller: undefined, silent: true });
      const first = ds.session.lastFailedTurn;
      expect(first.trustedCaller).toBeUndefined();
      expect(first.capacityReplay).toBeUndefined();
      const firstFailedAt = first.failedAt;
      // The identical evidence is redelivered by the current generation with
      // the daemon-verified caller; the fast path must rebuild, not reflush
      // the incomplete first record.
      recordFailedTurnTerminal(ds,
        { turnId, status: 'failed', errorCode: 'codex_rate_limited' },
        { workerGeneration: 2, scheduledCaller: original, caller: original, silent: true });
      const updated = ds.session.lastFailedTurn;
      expect(updated.errorCode).toBe('codex_rate_limited');
      expect(updated.failedAt).toBe(firstFailedAt);
      expect(updated.trustedCaller).toEqual(original);
      expect(updated.capacityReplay).toBeTruthy();
    });

    it('recaptures capacity replay when a caller-bearing first record was generation-gated', () => {
      const turnId = 'schedule:direct01:55555555-5555-4555-8555-555555555555';
      const task: ScheduledTask = {
        id: 'direct01', name: 'silent check', schedule: 'every 30m', prompt: 'check',
        workingDir: '/repo', larkAppId: 'cli_app', chatId: 'oc_chat', executionPosition: 'task',
        enabled: true, createdAt: '2026-10-15T00:00:00.000Z', lastRunId: 'run-original',
        ownerOpenId: 'ou_creator', ownerUnionId: 'on_creator',
      };
      const original = trustedCallerForScheduledTask(task, ds.larkAppId)!;
      ds.session.lastFailedTurn = undefined;
      ds.lastCliInputTurnId = turnId;
      ds.lastUserPrompt = 'silent scheduled task';
      ds.lastCliInput = 'exact silent scheduled input';
      ds.workerGeneration = 2;
      ds.session.workerGeneration = 2;
      // Historical gen1 terminal resolves the caller but the generation fence
      // skips captureCapacityReplay, so the record has a principal but no route.
      recordFailedTurnTerminal(ds,
        { turnId, status: 'failed', errorCode: 'codex_rate_limited' },
        { workerGeneration: 1, caller: original, silent: true });
      const first = ds.session.lastFailedTurn;
      expect(first.trustedCaller).toEqual(original);
      expect(first.capacityReplay).toBeUndefined();
      const firstFailedAt = first.failedAt;
      // Current gen2 identical redelivery must add the replay route rather than
      // fast-returning the caller-complete-but-replay-missing record.
      recordFailedTurnTerminal(ds,
        { turnId, status: 'failed', errorCode: 'codex_rate_limited' },
        { workerGeneration: 2, scheduledCaller: original, caller: original, silent: true });
      const updated = ds.session.lastFailedTurn;
      expect(updated.failedAt).toBe(firstFailedAt);
      expect(updated.trustedCaller).toEqual(original);
      expect(updated.capacityReplay).toBeDefined();
    });

    it('enriches replay for a genuinely owner-less scheduled task on a current-generation redelivery', () => {
      const turnId = 'schedule:direct01:66666666-6666-4666-8666-666666666666';
      const task: ScheduledTask = {
        id: 'direct01', name: 'system check', schedule: 'every 30m', prompt: 'check',
        workingDir: '/repo', larkAppId: 'cli_app', chatId: 'oc_chat', executionPosition: 'task',
        enabled: true, createdAt: '2026-10-15T00:00:00.000Z', lastRunId: 'run-original',
      };
      vi.spyOn(scheduler, 'getScheduleAuthorityRecord').mockReturnValue({
        kind: 'direct', state: 'active', task, runScopes: [], selfManage: false,
      } as ScheduleAuthorityRecord);
      ds.session.lastFailedTurn = undefined;
      ds.lastCliInputTurnId = turnId;
      ds.lastUserPrompt = 'system scheduled task';
      ds.lastCliInput = 'exact system scheduled input';
      ds.workerGeneration = 2;
      ds.session.workerGeneration = 2;
      // Stale-generation historical record: no caller and the gen fence skips
      // capture, so it has neither principal nor replay route.
      recordFailedTurnTerminal(ds,
        { turnId, status: 'failed', errorCode: 'codex_rate_limited' },
        { workerGeneration: 1, caller: undefined, silent: true });
      expect(ds.session.lastFailedTurn.trustedCaller).toBeUndefined();
      expect(ds.session.lastFailedTurn.capacityReplay).toBeUndefined();
      const firstFailedAt = ds.session.lastFailedTurn.failedAt;
      // Current-generation identical redelivery must let the real capture gates
      // produce a caller-less replay for the owner-less task.
      recordFailedTurnTerminal(ds,
        { turnId, status: 'failed', errorCode: 'codex_rate_limited' },
        { workerGeneration: 2, caller: undefined, silent: true });
      const updated = ds.session.lastFailedTurn;
      expect(updated.failedAt).toBe(firstFailedAt);
      expect(updated.trustedCaller).toBeUndefined();
      expect(updated.capacityReplay).toBeTruthy();
    });

    it('keeps a union-only creator fail-closed when its transient caller is gone on redelivery', () => {
      const turnId = 'schedule:direct01:77777777-7777-4777-8777-777777777777';
      const task: ScheduledTask = {
        id: 'direct01', name: 'union-only human', schedule: 'every 30m', prompt: 'check',
        workingDir: '/repo', larkAppId: 'cli_app', chatId: 'oc_chat', executionPosition: 'task',
        enabled: true, createdAt: '2026-10-15T00:00:00.000Z', lastRunId: 'run-original',
        ownerUnionId: 'on_creator_only',
      };
      vi.spyOn(scheduler, 'getScheduleAuthorityRecord').mockReturnValue({
        kind: 'direct', state: 'active', task, runScopes: [], selfManage: false,
      } as ScheduleAuthorityRecord);
      ds.session.lastFailedTurn = undefined;
      ds.lastCliInputTurnId = turnId;
      ds.lastUserPrompt = 'union task';
      ds.lastCliInput = 'exact union scheduled input';
      ds.workerGeneration = 2;
      ds.session.workerGeneration = 2;
      // First current-generation terminal carries the raw unverified snapshot;
      // the real capture gate refuses caller-less replay.
      const raw = trustedCallerForScheduledTask(task, ds.larkAppId);
      recordFailedTurnTerminal(ds,
        { turnId, status: 'failed', errorCode: 'codex_rate_limited' },
        { workerGeneration: 2, caller: undefined, scheduledCaller: raw, silent: true });
      expect(ds.session.lastFailedTurn.trustedCaller).toBeUndefined();
      expect(ds.session.lastFailedTurn.capacityReplay).toBeUndefined();
      // Redelivery after the live map entry was retired: no snapshot and no
      // validated caller, but the durable authority still names the human claim.
      recordFailedTurnTerminal(ds,
        { turnId, status: 'failed', errorCode: 'codex_rate_limited' },
        { workerGeneration: 2, caller: undefined, silent: true });
      const updated = ds.session.lastFailedTurn;
      expect(updated.trustedCaller).toBeUndefined();
      expect(updated.capacityReplay).toBeUndefined();
    });

    it.each(['om_bot_input', 'trg_connector_input', 'task-local-input'])(
      'replays the exact input without deriving a person from %s', async turnId => {
        const retry = recordUnbound(turnId);
        const snapshot = structuredClone(ds.session.lastFailedTurn);
        expect(snapshot).toMatchObject({ capacityReplay: { larkAppId: 'cli_app', chatId: 'oc_chat',
          rootMessageId: 'om_root', replyTarget: { mode: 'thread', rootMessageId: 'om_root' } } });
        expect(snapshot.trustedCaller).toBeUndefined();
        expect(await recoverFailedTurn('old', retry)).toMatchObject({ ok: true, state: 'accepted', originalTurnId: turnId });
        expect(await recoverFailedTurn('old', retry)).toMatchObject({ ok: true, state: 'accepted' });
        expect(pool.sendWorkerInput).toHaveBeenCalledTimes(1);
        expect(pool.sendWorkerInput).toHaveBeenCalledWith(ds,
          expect.objectContaining({ content: 'exact daemon-prepared input' }), expect.any(String),
          expect.objectContaining({ atMostOnce: true,
            trustedCaller: {
              requestLarkAppId: 'cli_app', source: 'failed_turn_recovery',
              ...(turnId.startsWith('om_') ? { failedTurnOrigin: { messageId: turnId, chatId: 'oc_chat' } } : {}),
            } }));
        expect(permissions.canTalk).not.toHaveBeenCalled();
        expect(failedTurnCaller(ds, ds.activeInteractiveTurn.turnId)).toBeUndefined();
      });

    it('preserves an exact top-level destination for a flat chat', async () => {
      ds.scope = ds.session.scope = 'chat';
      const retry = recordUnbound('trg_flat', false, ds.chatId);
      const result = await recoverFailedTurn('old', retry);
      expect(result).toMatchObject({ ok: true, state: 'accepted' });
      if (!result.ok) throw new Error(result.error);
      expect(frozenReplyContextForTurn(ds, result.turnId).target).toEqual({ mode: 'plain', chatId: ds.chatId });
    });

    it('captures a native limited observation without waiting for a human or a terminal', async () => {
      const retry = recordUnbound('om_bot_limited', true);
      expect(ds.session.lastFailedTurn.limitedSnapshot).toBe(true);
      expect(await recoverFailedTurn('old', retry)).toMatchObject({ ok: true, state: 'accepted' });
    });

    it.each([
      ['user without a verified open id', { senderType: 'user', requestLarkAppId: 'cli_app' }],
      ['schedule creator without a verified open id', { source: 'schedule_creator', requestLarkAppId: 'cli_app', taskId: 'direct01' }],
      ['bot with an owner attribution', {
        senderType: 'bot', requestLarkAppId: 'cli_app',
        botOwner: { source: 'bot_config', openId: 'ou_owner', unionId: 'on_owner', email: 'owner@example.com' },
      }],
      ['caller from another app', { requestLarkAppId: 'cli_other' }],
      ['caller whose sender type is unknown', { requestUserOpenId: 'ou_unknown', requestLarkAppId: 'cli_app' }],
      ['unknown sender without a principal snapshot', { requestLarkAppId: 'cli_app' }],
    ])('does not downgrade a known %s to a service replay', async (_kind, activeCaller) => {
      const turnId = 'om_known_caller';
      ds.activeInteractiveTurn = { turnId, caller: activeCaller };
      recordUnbound(turnId);
      expect(ds.session.lastFailedTurn.trustedCaller).toBeUndefined();
      expect(ds.session.lastFailedTurn.capacityReplay).toBeUndefined();
    });

    it('does not let an unknown sender bypass revoked original-user access', async () => {
      const turnId = 'om_unknown_revoked';
      ds.activeInteractiveTurn = {
        turnId, caller: { requestUserOpenId: 'ou_revoked', requestLarkAppId: 'cli_app' },
      };
      const retry = recordUnbound(turnId);
      vi.mocked(permissions.canTalk).mockReturnValue(false);
      expect(await recoverFailedTurn('old', retry)).toEqual({ ok: false, error: 'original_actor_unavailable' });
      expect(pool.sendWorkerInput).not.toHaveBeenCalled();
    });

    it('does not downgrade a rejected scheduled-caller cache entry to a service replay', () => {
      const turnId = 'schedule:direct01:33333333-1234-1234-1234-123456789abc';
      ds.scheduledTurnCallers = new Map([[turnId, { requestUserOpenId: 'ou_unknown', requestLarkAppId: 'cli_app' }]]);
      recordUnbound(turnId);
      expect(ds.session.lastFailedTurn.trustedCaller).toBeUndefined();
      expect(ds.session.lastFailedTurn.capacityReplay).toBeUndefined();
    });

    it.each([
      ['bot service', {
        senderType: 'bot', requestLarkAppId: 'cli_app', requestUserOpenId: 'ou_bot_service', requestUserUnionId: 'on_bot_service',
      }],
      ['service recovery', { source: 'failed_turn_recovery', requestLarkAppId: 'cli_app' }],
    ])('still captures an explicitly same-app %s turn without a human principal', (_kind, activeCaller) => {
      const turnId = 'om_service_bot';
      ds.activeInteractiveTurn = { turnId, caller: activeCaller };
      recordUnbound(turnId);
      expect(ds.session.lastFailedTurn.trustedCaller).toBeUndefined();
      expect(ds.session.lastFailedTurn.capacityReplay).toMatchObject({ larkAppId: 'cli_app', chatId: 'oc_chat' });
    });

    it.each([
      ['already_answered', 'retry'], ['delivery_unknown', 'retry'],
      ['already_answered', 'fresh'], ['delivery_unknown', 'fresh'],
    ] as const)('holds the original turn when delivery is %s (%s)', async (state, mode) => {
      const retry = recordUnbound('om_result');
      if (mode === 'fresh') ds.session.lastFailedTurn.trustedCaller = caller;
      const key = { larkAppId: 'cli_app', sessionId: 'old', turnId: retry.turnId };
      const ledger = new TurnSendLedger(config.session.dataDir);
      const path = ledger.recordPath(key);
      mkdirSync(ledger.sessionDirectory(key.sessionId), { recursive: true });
      const evidence = state === 'already_answered'
        ? { final: { fingerprint: 'answer', messageId: 'om_delivered', deliveredAtMs: Date.now() } }
        : { publication: { fingerprint: 'answer', providerUuid: 'unknown', startedAtMs: Date.now() } };
      writeFileSync(path, JSON.stringify({ version: 1, ...key, ...evidence }), { mode: 0o600 });
      try {
        expect(await recoverFailedTurn('old', { ...retry, mode })).toEqual({ ok: false, error: state });
        expect(pool.sendWorkerInput).not.toHaveBeenCalled();
        expect(pool.closeSessionForBackgroundCleanup).not.toHaveBeenCalled();
      } finally { rmSync(path, { force: true }); }
    });

    it.each(['late delivery', 'original completion', 'worker rejection'] as const)(
      'reconciles an accepted scheduled replay with %s before execution', async scenario => {
        const originalTurnId = 'schedule:direct01:11111111-1234-1234-1234-123456789abc';
        const turnId = 'schedule:direct01:22222222-1234-1234-1234-123456789abc';
        recordUnbound(originalTurnId);
        const failure = ds.session.lastFailedTurn;
        const archive = recoveryOutcomeStore();
        const result = prepareRecoveryOutcome(ds, failure, 'scheduler-replay', turnId);
        archive.target(result.id, ds.session.sessionId);
        archive.dispatch(result.id, 'accepted');
        ds.session.failedTurnRecovery = { originalTurnId, turnId, scheduleReplay: true,
          resultId: result.id, caller };
        failure.recovery = { turnId, resultId: result.id, state: 'accepted', mode: 'retry',
          sessionId: ds.session.sessionId, requestId: 'scheduler-replay' };
        expect(canAdmitScheduledCapacityReplay(ds, turnId)).toBe(true);
        if (scenario === 'late delivery') {
          const ledger = new TurnSendLedger(config.session.dataDir);
          const key = { larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: originalTurnId };
          try {
            await ledger.execute(key, 'final', 'original completed', async () => 'om_late_scheduled');
            expect(canAdmitScheduledCapacityReplay(ds, turnId)).toBe(false);
          } finally { rmSync(ledger.recordPath(key), { force: true }); }
        } else if (scenario === 'original completion') {
          recordFailedTurnTerminal(ds, { turnId: originalTurnId, status: 'completed' },
            { workerGeneration: 1, caller, silent: false });
          expect(canAdmitScheduledCapacityReplay(ds, turnId)).toBe(false);
          expect(ds.session.lastFailedTurn.recovery.resultId).toBe(result.id);
        } else {
          observeUnwrittenScheduledReplayRejection(ds, turnId, 1);
          const afterReload = new RecoveryOutcomeStore(outcomeRoot).read(result.id)!;
          expect(afterReload).toMatchObject({ dispatch: 'accepted', execution: { status: 'cancelled' } });
          expect(afterReload.startedAt).toBeUndefined();
          expect(recoveryStage(afterReload)).toBe('cancelled');
          expect(canAdmitScheduledCapacityReplay(ds, turnId)).toBe(false);
        }
      });

    it('records a pre-admission rejection for an exact provider continuation', () => {
      const originalTurnId = 'schedule:direct01:11111111-1234-1234-1234-123456789abc';
      const firstReplayTurn = 'schedule:direct01:22222222-1234-1234-1234-123456789abc';
      const continuation = 'schedule:direct01:33333333-1234-1234-1234-123456789abc';
      recordUnbound(originalTurnId);
      const failure = ds.session.lastFailedTurn;
      const result = prepareRecoveryOutcome(ds, failure, 'scheduler-replay', firstReplayTurn);
      const archive = recoveryOutcomeStore();
      archive.target(result.id, ds.session.sessionId);
      archive.dispatch(result.id, 'accepted');
      ds.session.failedTurnRecovery = {
        originalTurnId, turnId: firstReplayTurn, scheduleReplay: true, resultId: result.id,
        caller: { requestLarkAppId: ds.larkAppId, source: 'failed_turn_recovery' },
      };
      failure.recovery = {
        turnId: firstReplayTurn, resultId: result.id, state: 'accepted', mode: 'retry',
        sessionId: ds.session.sessionId, requestId: 'scheduler-replay',
      };
      expect(linkRecoveryOutcomeContinuation(ds, firstReplayTurn, continuation, 1)).toBeDefined();
      expect(observeUnwrittenScheduledReplayRejection(ds, continuation, 1)).toBe(true);
      expect(archive.read(result.id)).toMatchObject({
        turnId: firstReplayTurn, recoveryAttempt: 1,
        execution: { status: 'cancelled' },
      });
    });

    it('settles a rejected replay after either the archive or its durable event journal accepts it', () => {
      const originalTurnId = 'schedule:direct01:11111111-1234-1234-1234-123456789abc';
      const replayTurn = 'schedule:direct01:22222222-1234-1234-1234-123456789abc';
      recordUnbound(originalTurnId);
      const failure = ds.session.lastFailedTurn;
      const result = prepareRecoveryOutcome(ds, failure, 'scheduler-replay', replayTurn);
      const archive = recoveryOutcomeStore();
      archive.target(result.id, ds.session.sessionId);
      archive.dispatch(result.id, 'accepted');
      ds.session.failedTurnRecovery = {
        originalTurnId, turnId: replayTurn, scheduleReplay: true, resultId: result.id,
        caller: { requestLarkAppId: ds.larkAppId, source: 'failed_turn_recovery' },
      };
      failure.recovery = {
        turnId: replayTurn, resultId: result.id, state: 'accepted', mode: 'retry',
        sessionId: ds.session.sessionId, requestId: 'scheduler-replay',
      };
      const terminal = vi.spyOn(archive, 'terminal').mockImplementationOnce(() => { throw new Error('archive unavailable'); });
      try {
        expect(observeUnwrittenScheduledReplayRejection(ds, replayTurn, 1)).toBe(true);
        expect(archive.read(result.id)?.execution).toBeUndefined();
      } finally { terminal.mockRestore(); }
      replayRecoveryObservations();
      expect(archive.read(result.id)?.execution).toMatchObject({ status: 'cancelled' });
    });

    it('checks prior continuation delivery before admitting another scheduled replay continuation', async () => {
      vi.stubEnv('SESSION_DATA_DIR', outcomeRoot);
      const originalTurnId = 'schedule:direct01:11111111-1234-1234-1234-123456789abc';
      const firstReplayTurn = 'schedule:direct01:22222222-1234-1234-1234-123456789abc';
      const secondContinuation = 'schedule:direct01:33333333-1234-1234-1234-123456789abc';
      const thirdContinuation = 'schedule:direct01:44444444-1234-1234-1234-123456789abc';
      recordUnbound(originalTurnId);
      const failure = ds.session.lastFailedTurn;
      for (const [turnId, recoveryOfTurnId] of [
        [originalTurnId, undefined], [firstReplayTurn, originalTurnId],
        [secondContinuation, originalTurnId], [thirdContinuation, originalTurnId],
      ] as const) {
        recordScheduledSessionRun(ds.session, {
          taskId: 'direct01', runId: 'run-original', turnId, recoveryOfTurnId,
        });
      }
      const result = prepareRecoveryOutcome(ds, failure, 'scheduler-replay', firstReplayTurn);
      const archive = recoveryOutcomeStore();
      archive.target(result.id, ds.session.sessionId);
      archive.dispatch(result.id, 'accepted');
      ds.session.failedTurnRecovery = {
        originalTurnId, turnId: thirdContinuation, recoveryLogicalTurnId: firstReplayTurn,
        recoveryAttempt: 2, scheduleReplay: true, resultId: result.id,
        caller: { requestLarkAppId: ds.larkAppId, source: 'failed_turn_recovery' },
      };
      failure.recovery = {
        turnId: firstReplayTurn, resultId: result.id, state: 'accepted', mode: 'retry',
        sessionId: ds.session.sessionId, requestId: 'scheduler-replay',
      };
      const ledger = new TurnSendLedger(outcomeRoot);
      const key = { larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: secondContinuation };
      try {
        await ledger.execute(key, 'final', 'answered by the previous continuation', async () => 'om_second_answer');
        expect(canAdmitScheduledCapacityReplay(ds, thirdContinuation)).toBe(false);
      } finally {
        rmSync(ledger.recordPath(key), { force: true });
        vi.unstubAllEnvs();
      }
    });

    it.each([false, true])('ignores only the journal-bound capacity notice (business receipt=%s)', async business => {
      vi.stubEnv('SESSION_DATA_DIR', outcomeRoot);
      try {
        const retry = recordUnbound('om_typed_notice');
        const key = { larkAppId: 'cli_app', sessionId: 'old', turnId: retry.turnId };
        const journal = outputDeliveryJournal(outcomeRoot, key.larkAppId);
        const notice = journal.accept(outputSnapshot(key.larkAppId, {
          type: 'final_output', sessionId: key.sessionId, turnId: key.turnId, lastUuid: 'notice',
          content: 'Too many requests', turnFailed: true, turnFailureCode: 'codex_rate_limited',
          codexAppRateLimitRetryLabel: '5 min',
        }), { kind: 'im', chatId: 'oc_chat', chatType: 'group',
          context: { target: { mode: 'thread', rootMessageId: 'om_root' } } });
        try {
          await new TurnSendLedger(outcomeRoot).execute(key, 'final',
            business ? 'a previously delivered answer' : nativeFinalPublicationContent(notice), async () => 'om_published');
          const result = await recoverFailedTurn('old', retry);
          if (business) {
            expect(result).toEqual({ ok: false, error: 'already_answered' });
            expect(pool.sendWorkerInput).not.toHaveBeenCalled();
          } else {
            expect(result).toMatchObject({ ok: true, state: 'accepted' });
            expect(pool.sendWorkerInput).toHaveBeenCalledTimes(1);
          }
        } finally { journal.close(); }
      } finally { vi.unstubAllEnvs(); }
    });

    it('does not treat a suppressed silent capacity notice as a delivered answer', async () => {
      vi.stubEnv('SESSION_DATA_DIR', outcomeRoot);
      const retry = recordUnbound('om_suppressed_notice');
      ds.session.lastFailedTurn.silent = true;
      const key = { larkAppId: 'cli_app', sessionId: 'old', turnId: retry.turnId };
      const journal = outputDeliveryJournal(outcomeRoot, key.larkAppId);
      try {
        journal.accept(outputSnapshot(key.larkAppId, {
          type: 'final_output', sessionId: key.sessionId, turnId: key.turnId, lastUuid: 'notice',
          content: 'Too many requests', turnFailed: true, turnFailureCode: 'codex_rate_limited',
          codexAppRateLimitRetryLabel: '5 min',
        }), { kind: 'suppressed', reason: 'admission_suppressed' });
        const ledger = new TurnSendLedger(outcomeRoot);
        const observed = existingImDeliveryOutput({
          dataDir: outcomeRoot, key, journal, ignoreCapacityNotices: true,
        }, ledger);
        const result = await recoverFailedTurn('old', retry);
        expect(observed).toBeUndefined();
        expect(result).toMatchObject({ ok: true, state: 'accepted' });
        expect(pool.sendWorkerInput).toHaveBeenCalledTimes(1);
      } finally {
        journal.close();
        vi.unstubAllEnvs();
      }
    });

    it.each([false, true])('hands an unmaterialized deferred topic to the replay only without a binding (materialized=%s)', async materialized => {
      vi.stubEnv('SESSION_DATA_DIR', outcomeRoot);
      try {
        const { authority, originalTurnId, retry } = recordDeferredCapacityFailure();
        prepareDeferredReplay(authority);
        const sendRoot = vi.fn(async () => 'om_recovered_root');
        const sendTitleSeed = vi.fn(async () => 'om_recovered_title');
        const replyRoot = vi.fn(async () => 'om_recovered_reply');
        const dispatch = (currentTurnId: string, content: string) => dispatchDeferredTopicSend({
          dataDir: outcomeRoot, session: ds.session, currentTurnId, explicitTopLevel: false,
          content, msgType: 'text', sendRoot, sendTitleSeed, replyRoot,
        });
        if (materialized) await dispatch(originalTurnId, 'partial progress');

        const result = await recoverFailedTurn('old', retry);
        expect(result).toMatchObject({ ok: true, state: 'accepted' });
        if (!result.ok) throw new Error(result.error);
        const published = await dispatch(result.turnId, 'recovered answer');
        expect(published).toMatchObject({ handled: true, materializedNow: !materialized });
        expect(ds.session.deferredScheduleRun.turnId).toBe(materialized ? originalTurnId : result.turnId);
        expect(ds.deferredScheduleUnconfirmedTurnId).toBe(materialized ? originalTurnId : result.turnId);
        expect(ds.session.deferredScheduleRun.runId).toBe('run-original');

        if (materialized) {
          expect(replyRoot).toHaveBeenLastCalledWith('om_recovered_title', 'recovered answer', 'text', undefined);
        } else {
          expect(sendTitleSeed).toHaveBeenLastCalledWith('silent check', 'old', expect.any(Function));
          expect(replyRoot).toHaveBeenLastCalledWith('om_recovered_title', 'recovered answer', 'text', undefined);
        }
      } finally { vi.unstubAllEnvs(); }
    });

    it('serializes deferred ownership handoff with an in-flight original materialization', async () => {
      vi.stubEnv('SESSION_DATA_DIR', outcomeRoot);
      try {
        const { authority, originalTurnId, retry } = recordDeferredCapacityFailure();
        prepareDeferredReplay(authority);
        let releaseTitle!: () => void;
        let titleStarted!: () => void;
        const titleStartedPromise = new Promise<void>(resolve => { titleStarted = resolve; });
        const sendTitleSeed = vi.fn(async () => {
          titleStarted();
          await new Promise<void>(resolve => { releaseTitle = resolve; });
          return 'om_original_title';
        });
        const replyRoot = vi.fn(async () => 'om_reply');
        const dispatch = (currentTurnId: string, content: string) => dispatchDeferredTopicSend({
          dataDir: outcomeRoot, session: ds.session, currentTurnId, explicitTopLevel: false,
          content, msgType: 'text', sendRoot: vi.fn(async () => 'om_root'),
          sendTitleSeed, replyRoot,
        });
        const originalPublication = dispatch(originalTurnId, 'original answer');
        await titleStartedPromise;
        const recovery = recoverFailedTurn('old', retry);
        await vi.waitFor(() => expect(pool.prepareFailedTurnRecoveryIdentity).toHaveBeenCalled());
        await new Promise<void>(resolve => setImmediate(resolve));
        releaseTitle();
        const [originalResult, result] = await Promise.all([originalPublication, recovery]);
        expect(originalResult).toMatchObject({ materializedNow: true, rootMessageId: 'om_original_title' });
        expect(result).toMatchObject({ ok: true, state: 'accepted' });
        if (!result.ok) throw new Error(result.error);
        await expect(dispatch(result.turnId, 'replay answer')).resolves.toMatchObject({
          materializedNow: false, rootMessageId: 'om_original_title',
        });
        expect(ds.session.deferredScheduleRun.turnId).toBe(originalTurnId);
      } finally { vi.unstubAllEnvs(); }
    });

    it('restores the original deferred owner when a replay is cancelled after identity preparation', async () => {
      vi.stubEnv('SESSION_DATA_DIR', outcomeRoot);
      try {
        const { authority, originalTurnId, retry } = recordDeferredCapacityFailure();
        prepareDeferredReplay(authority, () => {
          noteFailedTurnRecoveryInput(ds.larkAppId, ds.runtimeRoutingAnchor, 'om_new_input');
        });
        const result = await recoverFailedTurn('old', retry);
        expect(result).toMatchObject({ ok: true, state: 'cancelled' });
        if (!result.ok) throw new Error(result.error);
        expect(pool.sendWorkerInput).not.toHaveBeenCalled();
        expect(ds.session.deferredScheduleRun).toMatchObject({ turnId: originalTurnId, runId: 'run-original' });
        expect(ds.deferredScheduleUnconfirmedTurnId).toBe(originalTurnId);
        expect(ds.session.scheduledRuns?.[result.turnId]).toBeUndefined();
      } finally { vi.unstubAllEnvs(); }
    });

    it.each(['delivered', 'unknown'] as const)('does not replay a protected %s result', async state => {
      vi.stubEnv('SESSION_DATA_DIR', outcomeRoot);
      try {
        const retry = recordUnbound('om_protected_result');
        const store = new ProtectedResultStore(outcomeRoot);
        const context = { appId: 'cli_app', pluginId: 'fixture', sessionId: 'old', turnId: retry.turnId,
          ownerUnionId: 'on_fixture', chatId: 'oc_chat' };
        store.begin(context, 'fixture-delivery', 'e'.repeat(64));
        if (state === 'delivered') {
          store.update(context, 'fixture-delivery', { message: { messageId: 'om_protected', kind: 'primary' } });
        }
        store.update(context, 'fixture-delivery', { status: state });
        expect(await recoverFailedTurn('old', retry)).toEqual({
          ok: false, error: state === 'delivered' ? 'already_answered' : 'delivery_unknown',
        });
        expect(pool.sendWorkerInput).not.toHaveBeenCalled();
      } finally { vi.unstubAllEnvs(); }
    });

    it('restores deferred ownership when the handoff itself cannot be persisted', async () => {
      vi.stubEnv('SESSION_DATA_DIR', outcomeRoot);
      try {
        const { authority, originalTurnId, retry } = recordDeferredCapacityFailure();
        prepareDeferredReplay(authority);
        const update = vi.mocked(store.updateSession).getMockImplementation()!;
        let injected = false;
        vi.mocked(store.updateSession).mockImplementation(row => {
          if (!injected && row.deferredScheduleRun && row.deferredScheduleRun.turnId !== originalTurnId) {
            injected = true;
            throw new Error('handoff store unavailable');
          }
          update(row);
        });
        expect(await recoverFailedTurn('old', retry)).toMatchObject({ ok: true, state: 'dispatch_unknown' });
        expect(injected).toBe(true);
        expect(pool.sendWorkerInput).not.toHaveBeenCalled();
        expect(ds.session.deferredScheduleRun).toMatchObject({ turnId: originalTurnId, runId: 'run-original' });
        expect(ds.deferredScheduleUnconfirmedTurnId).toBe(originalTurnId);
      } finally { vi.unstubAllEnvs(); }
    });

    it('cancels while preparing a provisional retry when the original finishes without a reply', async () => {
      const retry = recordUnbound('om_self_healed', true);
      vi.mocked(pool.prepareFailedTurnRecoveryIdentity).mockImplementationOnce(async () => {
        ds.usageLimit = undefined;
        ds.lastScreenStatus = 'idle';
        recordFailedTurnTerminal(ds, { turnId: retry.turnId, status: 'completed' },
          { workerGeneration: 1, caller: undefined, silent: true });
      });
      expect(await recoverFailedTurn('old', retry)).toMatchObject({ ok: true, state: 'cancelled' });
      expect(pool.sendWorkerInput).not.toHaveBeenCalled();
    });

    it('retires an unclaimed capacity failure if the original completes before a retry', async () => {
      const retry = recordUnbound('om_finished');
      recordFailedTurnTerminal(ds, { turnId: retry.turnId, status: 'completed' },
        { workerGeneration: 1, caller: undefined, silent: true });
      expect(await recoverFailedTurn('old', retry)).toEqual({ ok: false, error: 'failure_changed' });
      expect(pool.sendWorkerInput).not.toHaveBeenCalled();
    });

    it('cancels an unbound retry when new input arrives during identity preparation', async () => {
      const retry = recordUnbound('om_recovery_race');
      vi.mocked(pool.prepareFailedTurnRecoveryIdentity).mockImplementationOnce(async () => {
        noteFailedTurnRecoveryInput('cli_app', 'om_root', 'om_new_input');
      });
      expect(await recoverFailedTurn('old', retry)).toMatchObject({ ok: true, state: 'cancelled' });
      expect(await recoverFailedTurn('old', retry)).toMatchObject({ ok: true, state: 'cancelled' });
      expect(pool.sendWorkerInput).not.toHaveBeenCalled();
    });
  });

  it.each([false, true])('inherits the original retry destination without granting its identity (quote=%s)', quoteOnly => {
    ds.scope = ds.session.scope = 'chat';
    beginReplyTargetTurn(ds, 'om_topic_a', 'om_original', undefined, {
      quoteOnly, senderOpenId: 'ou_original', participants: [{ openId: 'ou_original', isBot: false }],
    });
    beginReplyTargetTurn(ds, 'om_topic_b', 'om_later');
    inheritTurnReplyRouting(ds, 'om_original', 'retry_new');
    expect(resolveSessionReplyTarget(ds, 'retry_new')).toEqual({
      mode: quoteOnly ? 'quote' : 'thread', rootMessageId: 'om_topic_a',
    });
    expect(frozenReplyContextForTurn(ds, 'retry_new').target).toEqual(frozenReplyContextForTurn(ds, 'om_original').target);
    expect(failedTurnCaller(ds, 'retry_new')).toBeUndefined();
  });
  it.each([false, true])('retains the frozen retry destination after the short reply index is pruned (quote=%s)', quoteOnly => {
    ds.scope = ds.session.scope = 'chat';
    beginReplyTargetTurn(ds, 'om_original_topic', 'om_original', '2026-10-16T00:00:00.000Z', { quoteOnly });
    for (let index = 0; index <= REPLY_TARGETS_MAX; index++) {
      beginReplyTargetTurn(ds, `om_new_topic_${index}`, `om_new_${index}`, '2026-10-17T00:00:00.000Z');
    }
    expect(ds.session.replyTargets.om_original).toBeUndefined();
    inheritTurnReplyRouting(ds, 'om_original', 'retry_new');
    expect(resolveSessionReplyTarget(ds, 'retry_new')).toEqual({
      mode: quoteOnly ? 'quote' : 'thread', rootMessageId: 'om_original_topic',
    });
    expect(frozenReplyContextForTurn(ds, 'retry_new').target).toEqual(resolveSessionReplyTarget(ds, 'retry_new'));
  });
  it.each(['failed', 'ambiguous', 'limited'])(
    'never captures newer input under a late predecessor identity (%s)', async status => {
      ds.currentReplyTarget = undefined;
      await recoverFailedTurn('old', request);
      const priorReceipt = structuredClone(ds.session.lastFailedTurn);
      for (const turnId of ['om_user_b', 'om_user_c']) {
        beginReplyTargetTurn(ds, 'om_root', turnId, undefined, {
          senderOpenId: `ou_${turnId}`, participants: [{ openId: `ou_${turnId}`, isBot: false }],
        });
        manager.rememberLastCliInput(ds, `${turnId} prompt`, `${turnId} wrapped`, turnId);
      }
      if (status === 'limited') {
        ds.usageLimit = { limited: true, kind: 'rate' };
        recordLimitedFailedTurn(ds, 'om_user_b');
      } else {
        recordFailedTurnTerminal(ds, { turnId: 'om_user_b', status },
          { workerGeneration: 1, caller: failedTurnCaller(ds, 'om_user_b'), silent: false });
      }
      expect(ds.session.lastFailedTurn).toEqual(priorReceipt);
      recordFailedTurnTerminal(ds, { turnId: 'om_user_c', status: 'failed' },
        { workerGeneration: 1, caller: failedTurnCaller(ds, 'om_user_c'), silent: false });
      expect(ds.session.lastFailedTurn).toMatchObject({ turnId: 'om_user_c',
        cliInput: 'om_user_c wrapped', trustedCaller: { requestUserOpenId: 'ou_om_user_c' } });
    });
  it('records a scheduled failure even when the visible reply cursor belongs to an old human', () => {
    const turnId = 'schedule:fixture:next';
    manager.rememberLastCliInput(ds, 'scheduled prompt', 'scheduled input', turnId);
    const creator = { ...caller, source: 'schedule_creator' as const, taskId: 'fixture' };
    recordFailedTurnTerminal(ds, { turnId, status: 'failed' },
      { workerGeneration: 1, caller: creator, silent: true });
    expect(ds.session.lastFailedTurn).toMatchObject({ turnId, cliInput: 'scheduled input', trustedCaller: creator });
  });
  it.each([
    { mode: 'retry', cliId: 'codex' }, { mode: 'fresh', cliId: 'codex' },
    { mode: 'retry', cliId: 'claude-code' }, { mode: 'fresh', cliId: 'claude-code' },
  ] as const)(
    'records the next human failure after a thread recovery ($cliId, $mode)', async ({ mode, cliId }) => {
      // Thread ingress owns per-turn entries, not the chat-scope reply cursor.
      ds.session.cliId = cliId;
      ds.currentReplyTarget = undefined;
      const recovered = await recoverFailedTurn('old', { ...request, mode });
      expect(recovered).toMatchObject({ ok: true, state: 'accepted' });
      const target = [...registry.values()][0] as any;
      const nextCaller = { ...caller, requestUserOpenId: 'ou_user_c' };
      const nextTurn = 'om_next_human';
      beginReplyTargetTurn(target, 'om_root', nextTurn, undefined, {
        senderOpenId: nextCaller.requestUserOpenId,
        participants: [{ openId: nextCaller.requestUserOpenId, isBot: false }],
      });
      target.lastCliInputTurnId = 'om_next_human';
      target.lastUserPrompt = 'new task';
      target.lastCliInput = 'new wrapped input';
      target.activeInteractiveTurn = { turnId: nextTurn, caller: nextCaller };
      recordFailedTurnTerminal(target,
        { turnId: nextTurn, status: 'failed', errorCode: 'codex_invalid_request' },
        { workerGeneration: 1, caller: failedTurnCaller(target, nextTurn), silent: false });
      expect(target.session.lastFailedTurn).toMatchObject({
        turnId: nextTurn, originalTurnId: nextTurn, errorCode: 'codex_invalid_request',
        userPrompt: 'new task', cliInput: 'new wrapped input', trustedCaller: nextCaller,
      });
      expect(target.session.lastFailedTurn.recovery).toBeUndefined();
      expect(target.currentReplyTarget).toBeUndefined();
      expect(target.session.currentReplyTarget).toBeUndefined();
    });
  it.each(['retry', 'fresh'] as const)(
    'keeps chat recovery routing and rejects late terminals after new input (%s)', async mode => {
      ds.scope = ds.session.scope = 'chat';
      ds.session.replyTargets.om_failed.rootMessageId = 'om_topic_a';
      const recovered = await recoverFailedTurn('old', { ...request, mode });
      expect(recovered).toMatchObject({ ok: true, state: 'accepted' });
      if (!recovered.ok) throw new Error('recovery rejected');
      const target = [...registry.values()][0] as any;
      expect(target.currentReplyTarget).toMatchObject({ rootMessageId: 'om_topic_a', turnId: recovered.turnId });
      expect(target.session.currentReplyTarget).toEqual(target.currentReplyTarget);
      beginReplyTargetTurn(target, 'om_topic_b', 'om_next_human');
      target.lastCliInputTurnId = 'om_next_human';
      target.lastUserPrompt = 'new task';
      target.lastCliInput = 'new wrapped input';
      recordFailedTurnTerminal(target, { turnId: recovered.turnId, status: 'failed' },
        { workerGeneration: 1, caller, silent: false });
      expect(target.session.lastFailedTurn?.turnId).not.toBe(recovered.turnId);
      recordFailedTurnTerminal(target, { turnId: 'om_next_human', status: 'failed' },
        { workerGeneration: 1, caller, silent: false });
      expect(target.session.lastFailedTurn?.turnId).toBe('om_next_human');
      expect(target.currentReplyTarget).toMatchObject({ rootMessageId: 'om_topic_b', turnId: 'om_next_human' });
    });
  it('preserves follow-up provenance into a cold recovery retry', async () => {
    ds.worker = null;
    ds.session.lastFailedTurn.isFollowUp = true;

    await recoverFailedTurn('old', request);

    expect(pool.forkWorker).toHaveBeenCalledWith(ds,
      expect.objectContaining({ content: 'original wrapped input', isFollowUp: true }),
      expect.objectContaining({ resume: true }), expect.anything());
  });

  it('replays exact input once with original user A, never the owner B', async () => {
    const first = await recoverFailedTurn('old', request);
    expect(first).toMatchObject({ ok: true, state: 'accepted', sessionId: 'old', originalTurnId: 'om_failed' });
    if (!first.ok) throw new Error('recovery rejected');
    expect(first.resultId).toMatch(/^[a-f0-9]{64}$/);
    expect(ds.session.lastFailedTurn.recovery.resultId).toBe(first.resultId);
    expect(ds.session.failedTurnRecovery.resultId).toBe(first.resultId);
    expect(ds.session.failedTurnRecovery.recoveryLogicalTurnId).toBe(first.turnId);
    expect(ds.session.failedTurnRecovery.recoveryAttempt).toBe(0);
    expect(pool.sendWorkerInput).toHaveBeenCalledWith(ds, { content: 'original wrapped input' }, expect.stringMatching(/^bmx-recovery-/),
      { trustedCaller: { ...caller, source: 'failed_turn_recovery' }, atMostOnce: true, onDeferred: expect.any(Function) });
    expect(order.indexOf('persist')).toBeLessThan(order.indexOf('send'));
    expect(await recoverFailedTurn('old', request)).toEqual(first);
    expect(pool.sendWorkerInput).toHaveBeenCalledTimes(1);
    expect(ds.session.failedTurnRecovery.caller).toEqual(caller);
    expect(failedTurnCaller(ds, first.ok ? first.turnId : '')).toEqual(caller);
    expect(await recoverFailedTurn('old', { ...request, requestId: 'other' })).toEqual({ ok: false, error: 'failure_already_claimed' });
  });
  it.each([false, true])('hands the reply card to an accepted recovery only when visible (silent: %s)', async silent => {
    noteReplyCardTurnStarted(ds, request.turnId);
    ds.session.lastFailedTurn.silent = silent;
    ds.session.lastFailedTurn.answersInChat = true;
    const result = await recoverFailedTurn('old', request);
    if (!result.ok || result.state !== 'accepted') throw new Error('expected accepted recovery');
    const output = await recoveryCardOutput(ds, result.turnId);
    expect(output).toEqual(silent ? { recap: [], next: 0 } : { recap: [expect.stringContaining('已完成')], next: 1 });
    const previous = await recoveryCardOutput(ds, request.turnId);
    expect(previous.next).toBe(silent ? 1 : 0);
  });

  it.each(['chat', 'http', 'old'] as const)('uses failure-time destination proof after HTTP settlement (%s)', async source => {
    noteReplyCardTurnStarted(ds, request.turnId);
    ds.lastUserPrompt = 'original task';
    ds.lastCliInput = 'wrapped input';
    if (source === 'http') ds.pendingWaitPromises = new Map([[request.turnId, {}]]);
    if (source !== 'old') {
      recordFailedTurnTerminal(ds, { turnId: request.turnId, status: 'failed' },
        { workerGeneration: 1, caller, silent: false });
    }
    delete ds.pendingWaitPromises;
    const failedAt = ds.session.lastFailedTurn.failedAt;
    const result = await recoverFailedTurn('old', { ...request, failedAt });
    if (!result.ok || result.state !== 'accepted') throw new Error('expected accepted recovery');
    expect((await recoveryCardOutput(ds, result.turnId)).next).toBe(source === 'chat' ? 1 : 0);
    expect((await recoveryCardOutput(ds, request.turnId)).next).toBe(source === 'chat' ? 0 : 1);
  });

  it('retains the visible card when the original retry answers a non-chat destination', async () => {
    noteReplyCardTurnStarted(ds, request.turnId);
    ds.suppressedFinalOutputTurns = new Set([request.turnId]);
    const result = await recoverFailedTurn('old', request);
    if (!result.ok || result.state !== 'accepted') throw new Error('expected accepted recovery');
    expect((await recoveryCardOutput(ds, result.turnId)).next).toBe(0);
    expect((await recoveryCardOutput(ds, request.turnId)).next).toBe(1);
  });

  it.each(['accepted', 'rejected'] as const)('keeps the previous card until cold failed-turn admission settles (%s)', async outcome => {
    ds.worker = null;
    ds.session.lastFailedTurn.answersInChat = true;
    noteReplyCardTurnStarted(ds, request.turnId);
    let settle!: (value: 'accepted' | 'rejected') => void;
    vi.mocked(pool.forkWorker).mockImplementationOnce((_target, _input, _resume, options) => {
      settle = options!.onAdmission!;
      options!.onAdmission!('deferred');
      return true;
    });
    const result = await recoverFailedTurn('old', request);
    if (!result.ok) throw new Error('expected queued recovery');
    expect((await recoveryCardOutput(ds, result.turnId)).next).toBe(0);
    settle(outcome);
    expect((await recoveryCardOutput(ds, result.turnId)).next).toBe(outcome === 'accepted' ? 1 : 0);
  });

  it('rebuilds a clean native conversation in the original topic with fresh prompt context', async () => {
    ds.session.cliSessionId = 'poisoned-native';
    const result = await recoverFailedTurn('old', { ...request, mode: 'fresh' });
    expect(result).toMatchObject({ ok: true, state: 'accepted', sessionId: 'new' });
    const target = [...registry.values()][0];
    expect(target.session.cliSessionId).toBeUndefined();
    expect(target.session.rootMessageId).toBe('om_root');
    expect(target.session.larkAppId).toBe('cli_app');
    expect(target.session.ownerOpenId).toBe('ou_owner_b');
    expect(target.session.failedTurnRecovery?.caller.requestUserOpenId).toBe('ou_user_a');
    expect(pool.forkWorker).toHaveBeenCalledWith(target, { content: 'new:original task' }, expect.objectContaining({ resume: false, atMostOnce: true }), expect.anything());
    expect(order.indexOf('persist')).toBeLessThan(order.indexOf('close'));
    expect(order.indexOf('close')).toBeLessThan(order.indexOf('fork'));
    expect(await recoverFailedTurn('old', { ...request, mode: 'fresh' })).toEqual(result);
    expect(pool.closeSessionForBackgroundCleanup).toHaveBeenCalledTimes(1);
  });
  it('preserves the frozen CLI, sandbox and routing posture without sharing mutable configuration', async () => {
    const posture = {
      cliId: 'claude-code', cliConfigDir: '/tmp/claude-profile', agentFrozen: true,
      cliRuntime: { id: 'test', update: { mode: 'manual' } }, cliPathOverride: '/tmp/cli',
      wrapperCli: 'claude-code', cliLaunchMode: 'code', backendType: 'tmux',
      model: 'recorded-model', modelBackendVariant: 'max', reasoningEffort: 'medium',
      serviceTier: 'priority', sandbox: 'scratch', autoWorktreeFallbackDir: '/tmp/work',
      sandboxScratch: { storage: 'tmpfs', tmpfsSizeMb: 128, denyPaths: ['/private'], network: false },
      sandboxPaths: { readWrite: ['/tmp/work'], deny: ['/secret'] },
      sandboxHidePaths: ['/hidden'], sandboxReadonlyPaths: ['/readonly'], sandboxNetwork: false,
      sandboxNetworkPolicy: { version: 1, public: { mode: 'block' }, private: { mode: 'block' } },
    };
    Object.assign(ds.session, structuredClone(posture), {
      larkThreadId: 'omt_original', creatorOpenId: 'ou_creator', lastCallerOpenId: 'ou_last_caller',
    });
    await recoverFailedTurn('old', { ...request, mode: 'fresh' });
    const child = [...registry.values()][0].session;
    expect(child).toMatchObject(posture);
    expect(child).toMatchObject({ larkAppId: 'cli_app', larkThreadId: 'omt_original',
      creatorOpenId: 'ou_creator', lastCallerOpenId: 'ou_last_caller' });
    for (const field of ['cliRuntime', 'sandboxScratch', 'sandboxPaths', 'sandboxNetworkPolicy']) {
      expect(child[field]).not.toBe(ds.session[field]);
    }
    expect(child.cliSessionId).toBeUndefined();
  });
  it.each(['adopt', 'adopt-mode', 'remote', 'principal-lane', 'retired-workspace'])(
    'refuses unsupported lifecycle ownership before close or dispatch (%s)', async kind => {
      if (kind === 'adopt') ds.adoptedFrom = { tmuxTarget: 'other-pane' };
      if (kind === 'adopt-mode') ds.initConfig = { adoptMode: true };
      if (kind === 'remote') ds.session.backendType = 'mojo';
      if (kind === 'principal-lane') ds.session.principalLane = { principalKey: 'other' };
      if (kind === 'retired-workspace') ds.session.workspaceRetirement = { state: 'retiring' };
      expect(await recoverFailedTurn('old', { ...request, mode: 'fresh' }))
        .toEqual({ ok: false, error: 'recovery_unsupported' });
      expect(pool.closeSessionForBackgroundCleanup).not.toHaveBeenCalled();
      expect(pool.forkWorker).not.toHaveBeenCalled();
      expect(pool.sendWorkerInput).not.toHaveBeenCalled();
    });
  it('rejects a failure frozen under another app without closing or dispatching', async () => {
    ds.session.lastFailedTurn.trustedCaller = { ...caller, requestLarkAppId: 'cli_other' };
    expect(await recoverFailedTurn('old', { ...request, mode: 'fresh' }))
      .toEqual({ ok: false, error: 'original_actor_unavailable' });
    expect(pool.closeSessionForBackgroundCleanup).not.toHaveBeenCalled();
    expect(pool.forkWorker).not.toHaveBeenCalled();
  });
  it.each(['quota-cleared', 'not-limited', 'screen-recovered'])(
    'does not replay a temporary quota snapshot after native self-recovery (%s)', async kind => {
      ds.session.lastFailedTurn.limitedSnapshot = true;
      ds.usageLimit = { limited: true, kind: 'rate' };
      ds.lastScreenStatus = 'limited';
      if (kind === 'quota-cleared') ds.usageLimit = undefined;
      if (kind === 'not-limited') ds.usageLimit.limited = false;
      if (kind === 'screen-recovered') ds.lastScreenStatus = 'idle';
      expect(await recoverFailedTurn('old', request)).toEqual({ ok: false, error: 'failure_changed' });
      expect(pool.sendWorkerInput).not.toHaveBeenCalled();
      expect(pool.closeSessionForBackgroundCleanup).not.toHaveBeenCalled();
    });
  it('still admits a currently limited snapshot, and retains its receipt after the limit clears', async () => {
    ds.session.lastFailedTurn.limitedSnapshot = true;
    ds.usageLimit = { limited: true, kind: 'rate' }; ds.lastScreenStatus = 'limited';
    const accepted = await recoverFailedTurn('old', request);
    expect(accepted).toMatchObject({ ok: true, state: 'accepted' });
    ds.usageLimit = undefined; ds.lastScreenStatus = 'idle';
    expect(await recoverFailedTurn('old', request)).toEqual(accepted);
    expect(pool.sendWorkerInput).toHaveBeenCalledTimes(1);
  });
  it('removes an unclaimed quota snapshot when the native screen recovers', async () => {
    ds.session.lastFailedTurn.limitedSnapshot = true;
    clearLimitedFailedTurn(ds);
    expect(ds.session.lastFailedTurn).toBeUndefined();
    expect(rows.get('old').lastFailedTurn).toBeUndefined();
    expect(await recoverFailedTurn('old', request)).toEqual({ ok: false, error: 'failure_changed' });
    expect(pool.sendWorkerInput).not.toHaveBeenCalled();
  });
  it('only clears the quota observation for the completed native turn', () => {
    ds.session.lastFailedTurn.limitedSnapshot = true;
    clearLimitedFailedTurn(ds, 'other-turn');
    expect(ds.session.lastFailedTurn).toBeDefined();
    clearLimitedFailedTurn(ds, request.turnId);
    expect(ds.session.lastFailedTurn).toBeUndefined();
  });
  it('expires provisional quota observations on current-generation native completion', () => {
    ds.session.workerGeneration = 4;
    ds.session.lastFailedTurn.limitedSnapshot = true;
    recordFailedTurnTerminal(ds, { turnId: request.turnId, status: 'completed' },
      { workerGeneration: 3, caller, silent: false });
    expect(ds.session.lastFailedTurn).toBeDefined();
    recordFailedTurnTerminal(ds, { turnId: request.turnId, status: 'completed' },
      { workerGeneration: 4, caller, silent: false });
    expect(ds.session.lastFailedTurn).toBeUndefined();
  });
  it('replaces an unclaimed quota observation with the real failed terminal', () => {
    ds.session.lastFailedTurn.limitedSnapshot = true;
    ds.lastUserPrompt = 'actual prompt'; ds.lastCliInput = 'actual wrapped input';
    recordFailedTurnTerminal(ds, { turnId: request.turnId, status: 'failed', errorCode: 'rate_limited' },
      { workerGeneration: 1, caller, silent: false });
    expect(ds.session.lastFailedTurn).toMatchObject({ userPrompt: 'actual prompt', trustedCaller: caller });
    expect(ds.session.lastFailedTurn.limitedSnapshot).toBeUndefined();
    clearLimitedFailedTurn(ds);
    expect(ds.session.lastFailedTurn).toBeDefined();
  });
  it('does not let a safe-composer maintenance refusal overwrite the human retry ledger', () => {
    delete ds.session.lastFailedTurn;
    ds.currentReplyTarget = undefined;
    ds.lastUserPrompt = 'previous successful prompt';
    ds.lastCliInput = 'previous successful wrapped input';

    recordFailedTurnTerminal(ds, {
      turnId: 'auto-compact:abc', status: 'failed', errorCode: 'safe_composer_required',
    }, { workerGeneration: 1, caller, silent: false });
    expect(ds.session.lastFailedTurn).toBeUndefined();
    expect(store.updateSession).not.toHaveBeenCalled();

    recordFailedTurnTerminal(ds, {
      turnId: request.turnId, status: 'failed', errorCode: 'worker_failed',
    }, { workerGeneration: 1, caller, silent: false });
    expect(ds.session.lastFailedTurn).toMatchObject({
      turnId: request.turnId,
      cliInput: 'previous successful wrapped input',
      errorCode: 'worker_failed',
    });
  });
  it.each(['failed', 'completed'])('keeps a claimed recovery fence across late terminal events (%s)', status => {
    ds.session.workerGeneration = 1;
    ds.session.lastFailedTurn.limitedSnapshot = true;
    ds.session.lastFailedTurn.recovery = { ...request, turnId: 'recovery', sessionId: 'old', state: 'attempting' };
    ds.lastCliInput = 'late input';
    recordFailedTurnTerminal(ds, { turnId: request.turnId, status }, { workerGeneration: 1, caller, silent: false });
    expect(ds.session.lastFailedTurn.recovery.state).toBe('attempting');
    expect(store.updateSession).not.toHaveBeenCalled();
  });
  it('retains real failed terminals when a later screen changes', () => {
    clearLimitedFailedTurn(ds);
    expect(ds.session.lastFailedTurn?.turnId).toBe(request.turnId);
    expect(store.updateSession).not.toHaveBeenCalled();
  });
  it.each(['attempting', 'accepted', 'dispatch_unknown', 'cancelled'])(
    'retains claimed quota snapshots and durable receipts (%s)', state => {
      ds.session.lastFailedTurn.limitedSnapshot = true;
      ds.session.lastFailedTurn.recovery = { requestId: request.requestId, mode: request.mode,
        turnId: 'recovery', sessionId: 'old', state };
      clearLimitedFailedTurn(ds, request.turnId);
      expect(ds.session.lastFailedTurn?.recovery?.state).toBe(state);
      expect(store.updateSession).not.toHaveBeenCalled();
    });
  it.each(['input-owner', 'clock', 'queue', 'active', 'working', 'native-recovery'])('rejects newer or owned input before any close (%s)', async kind => {
    if (kind === 'input-owner') ds.lastCliInputTurnId = 'om_new';
    if (kind === 'clock') ds.lastMessageAt = Date.parse(request.failedAt) + 1;
    if (kind === 'queue') ds.session.queuedActivationTail = [{}];
    if (kind === 'active') ds.activeInteractiveTurn = { turnId: 'om_new' };
    if (kind === 'working') ds.lastScreenStatus = 'working';
    if (kind === 'native-recovery') ds.session.ordinaryTurnRecovery = { status: 'backoff' };
    expect(await recoverFailedTurn('old', { ...request, mode: 'fresh' })).toEqual({ ok: false, error: 'newer_input' });
    expect(pool.closeSessionForBackgroundCleanup).not.toHaveBeenCalled(); expect(pool.forkWorker).not.toHaveBeenCalled();
  });
  it('does not mistake an old routing cursor for a newer accepted input', async () => {
    ds.currentReplyTarget.turnId = 'old-recovery-cursor';
    expect(await recoverFailedTurn('old', request)).toMatchObject({ ok: true, state: 'accepted' });
  });
  it('cancels an obsolete replay when input arrives while teardown awaits', async () => {
    let release!: () => void;
    vi.mocked(pool.closeSessionForBackgroundCleanup).mockImplementation(async () => {
      await new Promise<void>(resolve => { release = resolve; });
      ds.session.status = 'closed'; registry.clear();
      return { ok: true, outcome: 'closed', alreadyClosed: false, known: true } as any;
    });
    const result = recoverFailedTurn('old', { ...request, mode: 'fresh' });
    await vi.waitFor(() => expect(pool.closeSessionForBackgroundCleanup).toHaveBeenCalled());
    noteFailedTurnRecoveryInput('cli_app', 'om_root', 'om_new'); release();
    expect(await result).toMatchObject({ ok: true, state: 'cancelled' });
    expect(store.createSession).not.toHaveBeenCalled(); expect(pool.forkWorker).not.toHaveBeenCalled();
  });
  it.each(['retry', 'fresh'] as const)('cancels input arriving during normal identity publication without a phantom active turn (%s)', async mode => {
    vi.mocked(pool.prepareFailedTurnRecoveryIdentity).mockImplementation(async () => {
      noteFailedTurnRecoveryInput('cli_app', 'om_root', 'om_new');
    });
    expect(await recoverFailedTurn('old', { ...request, mode })).toMatchObject({ ok: true, state: 'cancelled' });
    expect(pool.sendWorkerInput).not.toHaveBeenCalled(); expect(pool.forkWorker).not.toHaveBeenCalled();
    if (mode === 'retry') expect(ds.activeInteractiveTurn).toBeUndefined();
    else expect(registry.size).toBe(0);
  });
  it('retains scheduled creator provenance and prepares the normal scheduled authority', async () => {
    ds.session.lastFailedTurn.trustedCaller = { ...caller, source: 'schedule_creator', taskId: 'abcdef12' };
    ds.session.lastFailedTurn.silent = true;
    const result = await recoverFailedTurn('old', request);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('scheduled recovery refused');
    expect(result.state).toBe('accepted');
    expect(result.turnId).toMatch(/^schedule:abcdef12:/);
    expect(pool.prepareFailedTurnRecoveryIdentity).toHaveBeenCalledWith(ds, expect.stringMatching(/^schedule:abcdef12:/));
    expect(isSilentScheduledTurn(ds, result.turnId)).toBe(true);
    expect(pool.sendWorkerInput).toHaveBeenCalledWith(ds, expect.anything(), expect.anything(), expect.objectContaining({ trustedCaller: { ...caller, source: 'schedule_creator', taskId: 'abcdef12' } }));
  });
  it('refuses scheduled capacity fresh before replacing the original session', async () => {
    ds.session.lastFailedTurn.trustedCaller = { ...caller, source: 'schedule_creator', taskId: 'abcdef12' };
    ds.session.lastFailedTurn.errorCode = 'codex_rate_limited';
    ds.session.lastFailedTurn.silent = true;
    expect(await recoverFailedTurn('old', { ...request, mode: 'fresh' }))
      .toEqual({ ok: false, error: 'schedule_original_authority_unavailable' });
    expect(pool.closeSessionForBackgroundCleanup).not.toHaveBeenCalled();
    expect(store.createSession).not.toHaveBeenCalled();
    expect(pool.forkWorker).not.toHaveBeenCalled();
  });
  it('uses the exact persisted caller after scheduled live state is released', () => {
    const scheduled = { ...caller, source: 'schedule_creator' as const, taskId: 'abcdef12' };
    ds.session.lastFailedTurn.trustedCaller = scheduled;
    ds.session.replyTargets = {};
    ds.activeInteractiveTurn = undefined;
    ds.scheduledTurnCallers = undefined;
    expect(failedTurnCaller(ds, request.turnId, { includeRecordedCaller: true })).toEqual(scheduled);
    expect(failedTurnCaller(ds, 'om_other', { includeRecordedCaller: true })).toBeUndefined();
  });
  it('does not revive a persisted caller for a cross-chat failure', () => {
    ds.session.replyTargets = {};
    ds.session.turnReplyContexts = {};
    ds.activeInteractiveTurn = undefined;
    ds.session.lastFailedTurn.crossChatOrigin = {
      sourceChatId: 'oc_origin', followedChatId: 'oc_followed', followedRootMessageId: 'om_followed',
    };
    expect(failedTurnCaller(ds, request.turnId, { includeRecordedCaller: true })).toBeUndefined();
  });
  it.each(['retry', 'fresh'] as const)('preserves exact-input attachments through %s recovery', async mode => {
    const attachments = [{ type: 'image' as const, name: 'evidence.png', path: '/tmp/evidence.png' }];
    ds.session.lastFailedTurn.attachments = attachments;
    const result = await recoverFailedTurn('old', { ...request, mode });
    expect(result).toMatchObject({ ok: true, state: 'accepted' });
    if (mode === 'retry') {
      expect(pool.sendWorkerInput).toHaveBeenCalledWith(ds, expect.objectContaining({ attachments }), expect.anything(), expect.anything());
    } else {
      expect(manager.buildFollowUpCliInput).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ attachments }));
    }
  });
  it('preserves clean Codex App task text and local image references on fresh recovery', async () => {
    ds.session.lastFailedTurn.codexAppInput = { text: 'original image task', clientUserMessageId: 'old-client-id', localImages: [{ path: '/tmp/image.png' }] };
    await recoverFailedTurn('old', { ...request, mode: 'fresh' });
    expect(pool.forkWorker).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ codexAppInput: { text: 'original image task', localImages: [{ path: '/tmp/image.png' }] } }), expect.anything(), expect.anything());
  });
  it('coalesces simultaneous recovery and retains an unknown dispatch fence', async () => {
    vi.mocked(pool.sendWorkerInput).mockImplementation(() => { throw new Error('IPC unknown'); });
    const results = await Promise.all([recoverFailedTurn('old', request), recoverFailedTurn('old', request)]);
    expect(results[0]).toMatchObject({ ok: true, state: 'dispatch_unknown' });
    expect(results[1]).toMatchObject({ ok: false, error: 'recovery_in_progress' });
    expect(pool.sendWorkerInput).toHaveBeenCalledTimes(1);
    expect(await recoverFailedTurn('old', request)).toMatchObject({ ok: true, state: 'dispatch_unknown' });
    expect(pool.sendWorkerInput).toHaveBeenCalledTimes(1);
  });
  it('refuses recovery after original user access is revoked', async () => {
    vi.mocked(permissions.canTalk).mockReturnValue(false);
    expect(await recoverFailedTurn('old', request)).toEqual({ ok: false, error: 'original_actor_no_longer_allowed' });
    expect(pool.sendWorkerInput).not.toHaveBeenCalled();
  });
  it('cancels without dispatch when access is revoked at the final linearization edge', async () => {
    vi.mocked(permissions.canTalk).mockReturnValueOnce(true).mockReturnValueOnce(false);
    expect(await recoverFailedTurn('old', request)).toMatchObject({ ok: true, state: 'cancelled', resultId: expect.any(String) });
    expect(permissions.canTalk).toHaveBeenCalledTimes(2);
    expect(pool.sendWorkerInput).not.toHaveBeenCalled();
    expect(pool.forkWorker).not.toHaveBeenCalled();
    expect(ds.session.failedTurnRecovery).toBeUndefined();
  });
  it('never substitutes an owner for a failure without a principal snapshot', async () => {
    delete ds.session.lastFailedTurn.trustedCaller;
    expect(await recoverFailedTurn('old', request)).toEqual({ ok: false, error: 'original_actor_unavailable' });
    expect(pool.sendWorkerInput).not.toHaveBeenCalled();
  });
  it('fails closed before dispatch when the claim cannot be persisted', async () => {
    vi.mocked(store.updateSession).mockImplementation(() => { throw new Error('disk unavailable'); });
    await expect(recoverFailedTurn('old', { ...request, mode: 'fresh' })).rejects.toThrow('disk unavailable');
    expect(pool.closeSessionForBackgroundCleanup).not.toHaveBeenCalled(); expect(pool.forkWorker).not.toHaveBeenCalled();
  });
  it('does not start beside a residual process from a failed close', async () => {
    vi.mocked(pool.closeSessionForBackgroundCleanup).mockResolvedValue({ ok: true, outcome: 'closed_with_residual' } as any);
    expect(await recoverFailedTurn('old', { ...request, mode: 'fresh' })).toMatchObject({ ok: true, state: 'dispatch_unknown' });
    expect(pool.forkWorker).not.toHaveBeenCalled();
  });
  it('retains a write-ahead fence across daemon restart without redispatch', async () => {
    ds.session.lastFailedTurn.recovery = { requestId: request.requestId, mode: request.mode, turnId: 'bmx-recovery-prior', sessionId: 'old', state: 'attempting' };
    registry.clear();
    expect(await recoverFailedTurn('old', request)).toMatchObject({ ok: true, state: 'attempting' });
    expect(pool.sendWorkerInput).not.toHaveBeenCalled();
  });
  it('captures limited input once from the active user, not the session owner', () => {
    delete ds.session.lastFailedTurn;
    ds.activeInteractiveTurn = { turnId: request.turnId, caller };
    ds.lastUserPrompt = 'task'; ds.lastCliInput = 'wrapped';
    ds.usageLimit = { limited: true, kind: 'rate' };
    recordLimitedFailedTurn(ds, request.turnId);
    expect(ds.session.lastFailedTurn).toMatchObject({ trustedCaller: caller, errorCode: 'rate_limited', originalTurnId: request.turnId, limitedSnapshot: true });
    const first = ds.session.lastFailedTurn;
    recordLimitedFailedTurn(ds, request.turnId);
    expect(ds.session.lastFailedTurn).toBe(first);
  });
  it('does not record a carried-over limit for a turn that already completed', () => {
    // Observed on a recovery turn: the earlier 429 left ds.usageLimit set, the
    // recovery turn answered and settled `completed`, and the next idle frame
    // was projected `limited` for the same turn id — recording it marked an
    // answered turn as rate_limited and invited a second replay.
    delete ds.session.lastFailedTurn;
    ds.activeInteractiveTurn = { turnId: request.turnId, caller };
    ds.lastUserPrompt = 'task'; ds.lastCliInput = 'wrapped';
    ds.usageLimit = { limited: true, kind: 'rate' };
    ds.terminalIdentityTurnIds = new Set([request.turnId]);
    recordLimitedFailedTurn(ds, request.turnId);
    expect(ds.session.lastFailedTurn).toBeUndefined();
    // A turn still in flight (no terminal observed) records as before.
    ds.terminalIdentityTurnIds = new Set(['om_other']);
    recordLimitedFailedTurn(ds, request.turnId);
    expect(ds.session.lastFailedTurn).toMatchObject({ turnId: request.turnId, limitedSnapshot: true });
  });
  it('rejects cross-chat caller capture and durable recovery even with a persisted trusted caller', async () => {
    const crossChatOrigin = {
      sourceChatId: 'oc_origin', followedChatId: 'oc_followed', followedRootMessageId: 'om_followed_root',
    };
    ds.session.replyTargets.om_failed.crossChatOrigin = crossChatOrigin;
    ds.session.turnReplyContexts = {
      om_failed: { target: { mode: 'thread', rootMessageId: 'om_root' }, crossChatOrigin },
    };
    expect(failedTurnCaller(ds, request.turnId)).toBeUndefined();
    ds.lastUserPrompt = 'original task';
    ds.lastCliInput = 'original wrapped input';
    recordFailedTurnTerminal(ds, { turnId: request.turnId, status: 'failed' },
      { workerGeneration: 1, caller, silent: false });
    expect(ds.session.lastFailedTurn.crossChatOrigin).toEqual(crossChatOrigin);
    ds.session.lastFailedTurn.failedAt = request.failedAt;
    await expect(recoverFailedTurn('old', request)).resolves.toEqual({ ok: false, error: 'original_actor_unavailable' });
    expect(pool.sendWorkerInput).not.toHaveBeenCalled();
  });
  it('rejects recovery after the short reply index is pruned but the cross-chat context survives', async () => {
    const crossChatOrigin = {
      sourceChatId: 'oc_origin', followedChatId: 'oc_followed', followedRootMessageId: 'om_followed_root',
    };
    ds.scope = ds.session.scope = 'chat';
    beginReplyTargetTurn(ds, undefined, request.turnId, request.failedAt, {
      senderOpenId: caller.requestUserOpenId,
      participants: [{ openId: caller.requestUserOpenId, isBot: false }], crossChatOrigin,
    });
    for (let index = 0; index < 40; index++) {
      beginReplyTargetTurn(ds, undefined, `om_later_${index}`, `2026-10-17T00:00:${String(index).padStart(2, '0')}.000Z`);
    }
    expect(ds.session.replyTargets[request.turnId]).toBeUndefined();
    expect(ds.session.turnReplyContexts[request.turnId].crossChatOrigin).toEqual(crossChatOrigin);
    expect(failedTurnCaller(ds, request.turnId)).toBeUndefined();
    await expect(recoverFailedTurn('old', request)).resolves.toEqual({ ok: false, error: 'original_actor_unavailable' });
    expect(pool.sendWorkerInput).not.toHaveBeenCalled();
  });
  it('rejects bot/unknown attribution and does not infer a human from an owner', () => {
    ds.session.replyTargets = {}; delete ds.session.lastFailedTurn.trustedCaller;
    expect(failedTurnCaller(ds, request.turnId)).toBeUndefined();
    ds.activeInteractiveTurn = { turnId: request.turnId, caller: { ...caller, senderType: 'bot' } };
    expect(failedTurnCaller(ds, request.turnId)).toBeUndefined();
  });
  it.each(['interactive', 'recovery', 'schedule'])(
    'does not replace an explicit cross-app caller with a reply-target guess (%s)', source => {
      const foreign = { ...caller, requestLarkAppId: 'cli_other' };
      if (source === 'interactive') ds.activeInteractiveTurn = { turnId: request.turnId, caller: foreign };
      if (source === 'recovery') ds.session.failedTurnRecovery = { turnId: request.turnId, caller: foreign };
      if (source === 'schedule') ds.scheduledTurnCallers = new Map([[request.turnId, foreign]]);
      expect(failedTurnCaller(ds, request.turnId)).toBeUndefined();
    });
  it.each([undefined, 'cli_other'])('does not attach an unbound reply target to the live app (%s)', appId => {
    ds.session.larkAppId = appId;
    expect(failedTurnCaller(ds, request.turnId)).toBeUndefined();
  });
  it('rejects caller, input and scope overrides from clients', () => {
    expect(parseFailedTurnRecoveryRequest(request)).toEqual(request);
    for (const extra of [{ caller }, { instruction: 'other task' }, { larkAppId: 'other' }, { trustedCaller: caller }]) {
      expect(parseFailedTurnRecoveryRequest({ ...request, ...extra })).toBeUndefined();
    }
  });

  it('tracks directFailure updates/revocations on unclaimed provisional snapshots without mutating real terminals or claimed recoveries', () => {
    // 1. Real terminal record (!limitedSnapshot) MUST stay immutable to provisional limit proof changes.
    ds.usageLimit = {
      limited: true, kind: 'usage', retryAtMs: Date.now() + 60_000,
      retryLabel: '1m', retryReady: false, source: 'antigravity-native-log', directFailure: true,
    };
    recordLimitedFailedTurn(ds, request.turnId);
    expect(ds.session.lastFailedTurn.directFailure).toBeUndefined();

    // 2. Provisional limitedSnapshot accepts directFailure addition and revocation, rolling back on SQLite error.
    ds.session.lastFailedTurn = undefined;
    ds.lastUserPrompt = 'do work';
    ds.lastCliInput = 'do work';
    ds.usageLimit.directFailure = undefined;
    recordLimitedFailedTurn(ds, request.turnId);
    expect(ds.session.lastFailedTurn?.limitedSnapshot).toBe(true);
    expect(ds.session.lastFailedTurn?.directFailure).toBeUndefined();

    const boundary = { sampledTranscriptPath: '/tmp/current.jsonl', minByteOffset: 42 };
    ds.usageLimit = { ...ds.usageLimit, directFailure: true, antigravityWriteBoundary: boundary };
    recordLimitedFailedTurn(ds, request.turnId);
    expect(ds.session.lastFailedTurn?.directFailure).toBe(true);
    expect(ds.session.lastFailedTurn?.antigravityWriteBoundary).toEqual(boundary);

    // Revocation failure rolls back in-memory lastFailedTurn cleanly.
    vi.spyOn(store, 'updateSession').mockImplementationOnce(() => { throw new Error('sqlite busy'); });
    ds.usageLimit = { ...ds.usageLimit, directFailure: undefined };
    expect(() => recordLimitedFailedTurn(ds, request.turnId)).toThrow('sqlite busy');
    expect(ds.session.lastFailedTurn?.directFailure).toBe(true);
    expect(ds.session.lastFailedTurn?.antigravityWriteBoundary).toEqual(boundary);

    // Successful revocation clears directFailure and its boundary together.
    recordLimitedFailedTurn(ds, request.turnId);
    expect(ds.session.lastFailedTurn?.directFailure).toBeUndefined();
    expect(ds.session.lastFailedTurn?.antigravityWriteBoundary).toBeUndefined();

    // Claimed recovery freezes provisional snapshot.
    ds.session.lastFailedTurn.recovery = { requestId: 'r1', mode: 'retry', turnId: 'bmx-r1', sessionId: 'old', state: 'attempting' };
    ds.usageLimit = { ...ds.usageLimit, directFailure: true };
    recordLimitedFailedTurn(ds, request.turnId);
    expect(ds.session.lastFailedTurn?.directFailure).toBeUndefined();

    // Completed turn in terminalIdentityTurnIds cannot recreate a provisional snapshot.
    ds.session.lastFailedTurn = undefined;
    ds.terminalIdentityTurnIds = new Set([request.turnId]);
    recordLimitedFailedTurn(ds, request.turnId);
    expect(ds.session.lastFailedTurn).toBeUndefined();
  });

  it.each([
    'clone',
    'new-turn',
    'new-failed-at',
    'recovery-claim',
    'ownership-lost',
    'generation-change',
    'current-turn',
    'new-limit',
    'unrelated-completed',
  ] as const)('enforces six-way fences on clearLimitedFailedTurn retry (%s)', mode => {
    vi.useFakeTimers();
    try {
      ds.workerGeneration = 1;
      ds.session.workerGeneration = 1;
      ds.usageLimit = undefined;
      ds.session.lastFailedTurn = {
        turnId: 'om_A',
        failedAt: '2026-10-16T00:00:00.000Z',
        status: 'failed',
        userPrompt: 'task A',
        cliInput: 'task A',
        retryCount: 0,
        trustedCaller: caller,
        limitedSnapshot: true,
        directFailure: true,
      };
      ds.lastCliInputTurnId = 'om_A';

      vi.spyOn(store, 'updateSession').mockImplementationOnce(() => { throw new Error('disk locked'); });
      clearLimitedFailedTurn(ds, 'om_A');
      expect(ds.session.lastFailedTurn?.turnId).toBe('om_A');

      if (mode === 'clone') {
        ds.session.lastFailedTurn = structuredClone(ds.session.lastFailedTurn);
      } else if (mode === 'new-turn') {
        ds.session.lastFailedTurn = { ...ds.session.lastFailedTurn, turnId: 'om_B' };
      } else if (mode === 'new-failed-at') {
        ds.session.lastFailedTurn = { ...ds.session.lastFailedTurn, failedAt: '2026-10-16T00:05:00.000Z' };
      } else if (mode === 'recovery-claim') {
        ds.session.lastFailedTurn.recovery = { requestId: 'r1', mode: 'retry', turnId: 'bmx-r1', sessionId: 'old', state: 'attempting' };
      } else if (mode === 'ownership-lost') {
        registry.clear();
      } else if (mode === 'generation-change') {
        ds.workerGeneration = 2;
      } else if (mode === 'current-turn') {
        ds.lastCliInputTurnId = 'om_newer';
      } else if (mode === 'new-limit') {
        ds.usageLimit = {
          limited: true, kind: 'usage', retryAtMs: Date.now() + 60_000,
          retryLabel: '1m', retryReady: false, source: 'antigravity-native-log',
          nativeEpisodeKey: 'log:new-episode', directFailure: true,
        };
      } else if (mode === 'unrelated-completed') {
        // unrelated turn B completing MUST NOT cancel turn A's sole cleanup retry!
        recordFailedTurnTerminal(ds, { turnId: 'om_B', status: 'completed' }, {
          workerGeneration: 1, caller, silent: false,
        });
      }

      vi.advanceTimersByTime(600);

      if (mode === 'clone' || mode === 'unrelated-completed') {
        expect(ds.session.lastFailedTurn).toBeUndefined();
      } else {
        expect(ds.session.lastFailedTurn).toBeDefined();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['retry', 'fresh'] as const)('cancels pending %s recovery when Web Terminal submits direct input during async waits', async mode => {
    vi.spyOn(pool, 'prepareFailedTurnRecoveryIdentity').mockImplementationOnce(async () => {
      // Simulate direct Web Terminal input arriving mid-await even without an IM cancel callback.
      ds.lastDirectTerminalInputAt = Date.parse(request.failedAt) + 500;
      noteFailedTurnRecoveryInput(ds.larkAppId, ds.session.rootMessageId, `web-terminal:${ds.lastDirectTerminalInputAt}`);
    });
    const result = await recoverFailedTurn(ds.session.sessionId, { ...request, mode });
    expect(result).toMatchObject({ ok: true, state: 'cancelled' });
    expect(pool.sendWorkerInput).not.toHaveBeenCalled();
    expect(pool.forkWorker).not.toHaveBeenCalled();
  });

  it('blocks recovery after async await even without noteFailedTurnRecoveryInput when newerInput detects lastDirectTerminalInputAt', async () => {
    vi.spyOn(pool, 'prepareFailedTurnRecoveryIdentity').mockImplementationOnce(async () => {
      ds.lastDirectTerminalInputAt = Date.parse(request.failedAt) + 1000;
    });
    const result = await recoverFailedTurn(ds.session.sessionId, { ...request, mode: 'retry' });
    expect(result).toMatchObject({ ok: true, state: 'cancelled' });
    expect(pool.sendWorkerInput).not.toHaveBeenCalled();
  });

  it('preserves currentGenerationCompleted authorization when an un-authorized clearLimitedFailedTurn runs during the same SQLite outage', () => {
    vi.useFakeTimers();
    try {
      ds.workerGeneration = 1;
      ds.session.workerGeneration = 1;
      ds.lastCliInputTurnId = 'om_A';
      ds.usageLimit = {
        limited: true, kind: 'usage', retryAtMs: Date.now() + 60_000,
        retryLabel: '1m', retryReady: false, source: 'antigravity-native-log',
      };
      ds.session.lastFailedTurn = {
        turnId: 'om_A', failedAt: '2026-10-16T00:00:00.000Z', status: 'failed',
        userPrompt: 'task A', cliInput: 'task A', retryCount: 0, trustedCaller: caller,
        limitedSnapshot: true,
      };
      vi.spyOn(store, 'updateSession')
        .mockImplementationOnce(() => { throw new Error('sqlite busy 1'); })
        .mockImplementationOnce(() => { throw new Error('sqlite busy 2'); });
      // Authorized current-generation completion fails first, then un-authorized clear runs during the same outage.
      recordFailedTurnTerminal(ds, { turnId: 'om_A', status: 'completed' }, {
        workerGeneration: 1, caller, silent: false,
      });
      clearLimitedFailedTurn(ds);
      // After SQLite recovers, preserved currentGenerationCompleted authorization still clears past sticky usageLimit.
      vi.advanceTimersByTime(600);
      expect(ds.session.lastFailedTurn).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
