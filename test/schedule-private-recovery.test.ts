import { afterEach, expect, it, vi } from 'vitest';
import type { Session, ScheduledTask } from '../src/types.js';
import { scheduledTaskExecutionChatMatches } from '../src/core/schedule-execution-target.js';
import { authorizeScheduledTurn, mintScheduledContinuationTurnId, scheduledAuthorityAdmissionKey } from '../src/core/scheduled-turn-provenance.js';
import { prepareScheduledRecoveryRun, recordScheduledSessionRun, assertScheduledReplayPrincipal } from '../src/core/scheduled-send.js';
import { attachOrdinaryTurnRecovery, beginOrdinaryTurnRecovery, handleOrdinaryTurnRecoveryTerminal,
  disposeOrdinaryTurnRecovery } from '../src/services/ordinary-turn-recovery.js';
import type { ScheduleAuthorityRecord } from '../src/services/schedule-authority-store.js';
import { applyDeferredRunContext } from '../src/services/schedule-store.js';
import { ensureOrdinaryTurnRecoveryAttached, ensureReadonlyTaskContinuationAttached } from '../src/core/worker-pool.js';
import { disposeReadonlyTaskContinuation } from '../src/services/readonly-task-continuation.js';
import { registerBot } from '../src/bot-registry.js';

const originalTurn = 'schedule:abcdef12:00000000-0000-4000-8000-000000000001';
const nextTurn = 'schedule:abcdef12:00000000-0000-4000-8000-000000000002';
const task: ScheduledTask = { id: 'abcdef12', name: 'recovery', schedule: 'every 1h', prompt: 'report',
  workingDir: '/repo', larkAppId: 'cli_review', chatId: 'schedule-private', executionPosition: 'new-topic',
  enabled: true, createdAt: '2026-12-13T00:00:00Z', ownerOpenId: 'ou_creator', lastRunId: 'run-original',
  resultDelivery: { users: ['ou_a'], chats: [] } };
function session(): Session {
  return { sessionId: 'private-recovery', larkAppId: 'cli_review',
    chatId: 'schedule-private:abcdef12:00000000-0000-4000-8000-000000000001',
    chatType: 'p2p', scope: 'chat', rootMessageId: 'virtual', title: 'recovery', status: 'active',
    createdAt: task.createdAt };
}
const sessions: Session[] = [];
afterEach(() => {
  for (const s of sessions.splice(0)) { disposeOrdinaryTurnRecovery(s); disposeReadonlyTaskContinuation(s); }
  vi.unstubAllEnvs();
});

it('admits a coordinator-minted continuation at the original private execution anchor', async () => {
  const s = session(); sessions.push(s);
  recordScheduledSessionRun(s, { taskId: task.id, runId: 'run-original', turnId: originalTurn });
  const authority: ScheduleAuthorityRecord = { kind: 'direct', state: 'active', task, runScopes: [], selfManage: false };
  let clock = 0;
  const timers: Array<() => void> = [];
  const accepted: string[] = [];
  attachOrdinaryTurnRecovery(s, { now: () => clock,
    schedule: (_ms, run) => { timers.push(run); return run; }, cancel: () => {}, persist: () => {}, warn: () => {},
    continuationsEnabled: () => true, backoffMs: [1000],
    mintContinuationTurnId: logical => mintScheduledContinuationTurnId(logical, () => nextTurn.slice(nextTurn.lastIndexOf(':') + 1)),
    prepare: async dispatch => {
      prepareScheduledRecoveryRun(s, dispatch.turnId, { getAuthority: () => authority, admitManualTurn: () => false, persist: () => {} });
      if (!scheduledTaskExecutionChatMatches(task, s.chatId, dispatch.turnId, s)) throw new Error('binding_mismatch');
    }, enqueue: dispatch => { accepted.push(dispatch.turnId); return true; },
  });
  beginOrdinaryTurnRecovery(s, originalTurn);
  handleOrdinaryTurnRecoveryTerminal(s, { turnId: originalTurn, status: 'failed', errorCode: 'provider_unexpected_eof', retryable: true });
  expect(timers).toHaveLength(1);
  clock = 1000; timers.shift()!();
  for (let i = 0; i < 20; i++) await Promise.resolve();
  expect(accepted).toEqual([nextTurn]);
  expect(s.scheduledRuns?.[nextTurn]?.recoveryOfTurnId).toBe(originalTurn);
});

it('keeps provider recovery attached for a private execution without permitting chat transport', () => {
  const s = { ...session(), cliId: 'claude-code' as const }; sessions.push(s);
  registerBot({ larkAppId: s.larkAppId!, larkAppSecret: 'fixture', cliId: 'claude-code', allowedUsers: ['ou_creator'] });
  const ds = { session: s, larkAppId: s.larkAppId!, chatId: s.chatId, scope: 'chat', chatType: 'p2p' } as any;
  expect(ensureOrdinaryTurnRecoveryAttached(ds)).toBe(true);
});

it('keeps an enabled TraeX continuation coordinator attached for a private execution', () => {
  vi.stubEnv('BOTMUX_TASK_CONTINUATION_ENABLED', 'true');
  const s = { ...session(), cliId: 'traex' as const }; sessions.push(s);
  registerBot({ larkAppId: s.larkAppId!, larkAppSecret: 'fixture', cliId: 'traex', allowedUsers: ['ou_creator'] });
  const ds = { session: s, larkAppId: s.larkAppId!, chatId: s.chatId, scope: 'chat', chatType: 'p2p' } as any;
  expect(ensureReadonlyTaskContinuationAttached(ds)).toBe(true);
});

it('requires an exact persisted original run before admitting recovery and retains owner checks', () => {
  const s = session();
  const original = { taskId: task.id, runId: 'run-original', turnId: originalTurn };
  const recovery = { ...original, turnId: nextTurn, recoveryOfTurnId: originalTurn };
  s.scheduledRuns = { [originalTurn]: original, [nextTurn]: recovery };
  const input = { turnId: nextTurn, sessionLarkAppId: 'cli_review', sessionChatId: s.chatId,
    executionSession: s, loadTask: () => task, isOwnerAllowed: () => true };
  expect(authorizeScheduledTurn(input)).toMatchObject({ ownerOpenId: 'ou_creator' });
  expect(authorizeScheduledTurn({ ...input, isOwnerAllowed: () => false })).toEqual({ error: 'owner_revoked' });
  expect(scheduledTaskExecutionChatMatches(task, s.chatId, nextTurn)).toBe(false);
  for (const changed of [
    { ...s, scheduledRuns: { [nextTurn]: recovery } },
    { ...s, scheduledRuns: { [originalTurn]: { ...original, runId: 'other' }, [nextTurn]: recovery } },
    { ...s, scheduledRuns: { [originalTurn]: { ...original, taskId: 'other' }, [nextTurn]: recovery } },
    { ...s, chatId: 'schedule-private:other' },
  ]) expect(scheduledTaskExecutionChatMatches(task, s.chatId, nextTurn, changed)).toBe(false);
});

it('keeps the original private topic when the provider continues a host replay', () => {
  const s = session();
  const providerTurn = 'schedule:abcdef12:00000000-0000-4000-8000-000000000003';
  const authority: ScheduleAuthorityRecord = { kind: 'direct', state: 'active', task, runScopes: [], selfManage: false };
  recordScheduledSessionRun(s, { taskId: task.id, runId: task.lastRunId!, turnId: originalTurn,
    replayAuthorityKey: scheduledAuthorityAdmissionKey(authority) });
  s.failedTurnRecovery = { originalTurnId: originalTurn, turnId: nextTurn, recoveryLogicalTurnId: nextTurn,
    scheduleReplay: true, caller: { requestLarkAppId: s.larkAppId! } };
  const deps = { getAuthority: () => authority, admitManualTurn: () => false, persist: () => {} };
  prepareScheduledRecoveryRun(s, nextTurn, deps);
  s.ordinaryTurnRecovery = { logicalTurnId: nextTurn, currentTurnId: providerTurn,
    status: 'dispatching', continuationsStarted: 1 };
  prepareScheduledRecoveryRun(s, providerTurn, deps);
  expect(s.scheduledRuns?.[providerTurn]?.recoveryOfTurnId).toBe(originalTurn);
  expect(scheduledTaskExecutionChatMatches(task, s.chatId, providerTurn, s)).toBe(true);
});

it('overlays the frozen resultDelivery snapshot on a legacy deferred claim, not the edited route', () => {
  const frozen = { users: ['ou_original'], chats: [], position: 'task' as const };
  const parked: ScheduledTask = {
    ...task,
    resultDelivery: { users: ['ou_new'], chats: [] },
    deferredRun: {
      runId: 'run-parked',
      context: { resultDelivery: frozen } as any,
    } as any,
  };
  const restored = applyDeferredRunContext(parked);
  expect(restored.resultDelivery).toEqual(frozen);
  // Deep copy: mutating the live context must not rewrite the restored route.
  (parked.deferredRun!.context as any).resultDelivery.users.push('ou_tamper');
  expect(restored.resultDelivery?.users).toEqual(['ou_original']);
});

it('rejects a scheduled replay that acquires a different principal', () => {
  const s = session();
  s.failedTurnRecovery = {
    originalTurnId: originalTurn, turnId: nextTurn, scheduleReplay: true,
    caller: {
      requestLarkAppId: s.larkAppId!, requestUserOpenId: 'ou_original', requestUserUnionId: 'on_original',
    },
  };
  expect(() => assertScheduledReplayPrincipal(s, nextTurn, { openId: 'ou_original', unionId: 'on_original' })).not.toThrow();
  expect(() => assertScheduledReplayPrincipal(s, nextTurn, { openId: 'ou_original', unionId: 'on_other' }))
    .toThrow('scheduled replay cannot acquire a different principal');

  delete s.failedTurnRecovery.caller.requestUserUnionId;
  expect(() => assertScheduledReplayPrincipal(s, nextTurn, { openId: 'ou_other' }))
    .toThrow('scheduled replay cannot acquire a different principal');
});
