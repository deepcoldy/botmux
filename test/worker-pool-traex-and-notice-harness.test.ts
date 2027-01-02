import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __testOnly_resetBotRegistry, loadBotConfigs, registerBot } from '../src/bot-registry.js';
import {
  assertSessionLaunchModelChoiceAllowed,
  isSessionLaunchModelBlockedError,
  resolveSessionLaunchModelChoice,
} from '../src/core/session-model.js';
import { __testOnly_sessionAgentConfig, latestModelForRespawn } from '../src/core/worker-pool.js';
import { addTurnNotice } from '../src/services/ordinary-recovery-notice.js';
import type { RuntimeExecutionContinuationFailure } from '../src/services/session-contract.js';
import { admitSessionCommand } from '../src/services/session-command-gateway.js';
import { isSilentScheduledTurn } from '../src/core/silent-schedule-turns.js';
import * as sessionStore from '../src/services/session-store.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import type { Session } from '../src/types.js';
import { t } from '../src/i18n/index.js';
import { formatClockTime } from '../src/utils/clock-time.js';
import type { OrdinaryTurnRecoveryState } from '../src/services/ordinary-turn-recovery.js';
import { loadWorkerPoolClosure, loadWorkerPoolFunction } from './helpers/worker-pool-function-harness.js';

describe('host catalog cleanup before executor bootstrap', () => {
  it('routes catalog maintenance through the authenticated child channel before an executor is bound', async () => {
    const handleLegacyWorkerMessage = vi.fn(async () => {});
    const handle = loadWorkerPoolClosure<(msg: any) => Promise<void>>('handleWorkerMessage', {
      sessionController: {}, contractWorker: {}, handleLegacyWorkerMessage,
    });
    const msg = { type: 'traex_model_pool_prune', requestId: 'synthetic', availableModels: ['core'] };
    await handle(msg);
    expect(handleLegacyWorkerMessage).toHaveBeenCalledExactlyOnceWith(msg);
  });
});

describe('TraeX empty-pool launch block without module mocks', () => {
  const roots: string[] = [];
  let previousBotsConfig: string | undefined;

  afterEach(() => {
    __testOnly_resetBotRegistry();
    if (previousBotsConfig === undefined) delete process.env.BOTS_CONFIG;
    else process.env.BOTS_CONFIG = previousBotsConfig;
    previousBotsConfig = undefined;
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'traex-launch-blocked-'));
    roots.push(root);
    previousBotsConfig = process.env.BOTS_CONFIG;
    const path = join(root, 'bots.json');
    const tombstone = { enabled: true as const, models: [], catalogUnavailable: true as const };
    writeFileSync(path, JSON.stringify([{ larkAppId: 'cli_launch_blocked', larkAppSecret: 'synthetic',
      cliId: 'traex', model: 'auto', traexAutoModel: tombstone, apiOnly: true }]));
    process.env.BOTS_CONFIG = path;
    __testOnly_resetBotRegistry();
    loadBotConfigs().forEach(registerBot);
    const bot = { cliId: 'traex' as const, model: 'auto', traexAutoModel: tombstone };
    const ds: any = { larkAppId: 'cli_launch_blocked', session: {
      sessionId: 'launch-blocked', cliId: 'traex', agentFrozen: true,
      cliPathOverride: '/synthetic/traex',
      cliRuntime: { id: 'traex', displayName: 'TraeX', executable: '/synthetic/traex', source: 'legacy-path', update: {} },
    } };
    return { bot, ds, tombstone };
  }

  it('rejects sessionAgentConfig and preserves only the no-launch reattach exception', () => {
    const { bot, ds, tombstone } = fixture();
    expect(resolveSessionLaunchModelChoice(ds, bot)).toEqual({ traexAutoModel: tombstone, blocked: 'catalog_empty' });
    expect(() => __testOnly_sessionAgentConfig(ds, bot)).toThrow('catalog_empty');
    expect(__testOnly_sessionAgentConfig(ds, bot, { allowTraexCatalogEmptyReattach: true }))
      .toMatchObject({ model: undefined, traexAutoModel: undefined });
  });

  it('rejects latest model, auto policy and RPC carriers with the same blocked error', () => {
    const { bot, ds } = fixture();
    expect(() => latestModelForRespawn(ds)).toThrow('catalog_empty');
    const scope = {
      getBot: () => ({ config: bot }), resolveSessionLaunchModelChoice,
      assertSessionLaunchModelChoiceAllowed, isSessionLaunchModelBlockedError,
      sessionCliId: () => 'traex', resolveCodexRpcInput: () => false,
      config: { codexRpcInputDefault: false },
    };
    expect(() => loadWorkerPoolFunction('latestTraexAutoModelForRespawn', scope)(ds)).toThrow('catalog_empty');
    expect(() => loadWorkerPoolFunction('latestCodexRpcInputForRespawn', scope)(ds)).toThrow('catalog_empty');
  });
});

describe('continuation failure notice outbox', () => {
  function fixture() {
    const session: any = { sessionId: 'notice-session' };
    const ds = { larkAppId: 'cli_notice_test', session };
    const events: string[] = [];
    const snapshots: any[] = [];
    const updateSession = vi.fn(() => {
      events.push('persist');
      snapshots.push(structuredClone(session));
    });
    const resume = vi.fn(() => { events.push('resume'); });
    const enqueue = loadWorkerPoolFunction<(session: typeof ds, failure: RuntimeExecutionContinuationFailure) => void>(
      'enqueueContinuationFailureNotice',
      { createHash, addTurnNotice, sessionStore: { updateSession }, resumeTurnNotices: resume, isSilentScheduledTurn },
    );
    const failure: RuntimeExecutionContinuationFailure = {
      bindingId: 'replacement',
      continuation: {
        reason: 'traex-auto-model', execution: { executionId: 'execution-one', turnId: 'turn-one' },
        from: { runtimeId: 'source', epoch: 1 }, nativeSessionId: 'native',
      },
      notice: 'continuation stopped',
    };
    return { ds, events, snapshots, updateSession, resume, enqueue, failure };
  }

  it('persists an exact-turn notice before allowing the existing outbox to send', () => {
    const state = fixture();
    state.enqueue(state.ds, state.failure);
    expect(state.events).toEqual(['persist', 'resume']);
    expect(state.snapshots[0].turnNotices).toHaveLength(1);
    expect(state.snapshots[0].turnNotices[0]).toMatchObject({
      kind: 'user_notify', turnId: state.failure.continuation.execution.turnId,
      content: state.failure.notice, msgType: 'text', delivery: { state: 'pending', attempts: 0 },
    });
    expect(state.snapshots[0].turnNotices[0].delivery.uuid).toEqual(expect.any(String));
  });

  it('deduplicates retries, including an already-delivered outbox record', () => {
    const state = fixture();
    state.enqueue(state.ds, state.failure);
    const uuid = state.ds.session.turnNotices[0].delivery.uuid;
    state.enqueue(state.ds, state.failure);
    state.ds.session.turnNotices[0].delivery.state = 'delivered';
    state.enqueue(state.ds, state.failure);
    expect(state.updateSession).toHaveBeenCalledOnce();
    expect(state.ds.session.turnNotices).toHaveLength(1);
    expect(state.ds.session.turnNotices[0].delivery.uuid).toBe(uuid);
  });

  it('restores memory after a failed persistence write and retries with the same uuid', () => {
    const state = fixture();
    let failedUuid: string | undefined;
    state.updateSession.mockImplementationOnce(() => {
      failedUuid = state.ds.session.turnNotices[0].delivery.uuid;
      throw new Error('notice_store_failed');
    });
    expect(() => state.enqueue(state.ds, state.failure)).toThrow('notice_store_failed');
    expect(state.ds.session.turnNotices).toBeUndefined();
    expect(state.resume).not.toHaveBeenCalled();
    state.enqueue(state.ds, state.failure);
    expect(state.ds.session.turnNotices[0].delivery.uuid).toBe(failedUuid);
    expect(state.resume).toHaveBeenCalledOnce();
  });

  it('keeps different executions distinct, ignores absent/silent notices, and admits receipt-only commands', () => {
    const state = fixture();
    state.enqueue(state.ds, { ...state.failure, notice: undefined });
    expect(state.updateSession).not.toHaveBeenCalled();
    state.enqueue(state.ds, state.failure);
    state.enqueue(state.ds, {
      ...state.failure,
      continuation: { ...state.failure.continuation, execution: { executionId: 'execution-two', turnId: 'turn-two' } },
    });
    expect(state.ds.session.turnNotices).toHaveLength(2);
    expect(new Set(state.ds.session.turnNotices.map((notice: any) => notice.delivery.uuid)).size).toBe(2);

    const current = { runtimeId: 'current', epoch: 2 };
    expect(admitSessionCommand('continuation_failure_ack', undefined, current).allowed).toBe(true);
    expect(admitSessionCommand('message', undefined, current).allowed).toBe(false);

    const silentState = fixture();
    silentState.ds.session.scheduledRuns = {
      [silentState.failure.continuation.execution.turnId]: {
        taskId: 'task-one', runId: 'run-one',
        turnId: silentState.failure.continuation.execution.turnId, silent: true,
      },
    };
    silentState.enqueue(silentState.ds, silentState.failure);
    expect(silentState.updateSession).not.toHaveBeenCalled();
    expect(silentState.ds.session.turnNotices).toBeUndefined();
    expect(silentState.resume).not.toHaveBeenCalled();
  });
});

describe('Mojo notice receipt persistence', () => {
  const registry = new Map<string, DaemonSession>();
  const scope = { sessionStore, activeSessionKey, activeSessionsRegistry: registry,
    logger: { warn: vi.fn() }, tag: (ds: DaemonSession) => ds.session.sessionId };
  const canForkRegisteredSession = loadWorkerPoolFunction<(ds: DaemonSession) => boolean>('canForkRegisteredSession', scope);
  const markDelivered = loadWorkerPoolFunction<(
    ds: DaemonSession, session: Session,
    flag: 'mojoQuarantineNoticePending' | 'mojoLegacyPinNoticePending',
    identity: (session: Session) => string, expectedIdentity: string, expectedGeneration: number | undefined,
  ) => void>('markMojoNoticeDelivered', { ...scope, canForkRegisteredSession });
  let row: Session;
  let ds: DaemonSession;

  beforeEach(() => {
    sessionStore.init(`notice-receipt-${crypto.randomUUID()}`);
    row = sessionStore.createSession('oc_example', 'om_example', 'receipt', 'group', 'thread');
    Object.assign(row, { workerGeneration: 1, mojoQuarantinedLineage: 'prior-lineage',
      mojoQuarantineNoticePending: true, mojoLegacyPinNoticePending: true });
    sessionStore.updateSession(row);
    ds = { session: row, chatId: row.chatId, larkAppId: 'example-app', scope: 'thread', workerGeneration: 1 } as DaemonSession;
    registry.set(activeSessionKey(ds), ds);
  });
  afterEach(() => {
    registry.clear();
    sessionStore.init('notice-receipt-disposed');
  });

  const identity = (session: Session): string => session.mojoQuarantinedLineage ?? '';
  const complete = (): void => markDelivered(ds, row, 'mojoQuarantineNoticePending', identity, 'prior-lineage', 1);

  it('clears only the delivered receipt and survives a store reload', () => {
    complete();
    const fresh = sessionStore.getSessionFresh(row.sessionId)!;
    expect(fresh.mojoQuarantineNoticePending).toBe(false);
    expect(fresh.mojoLegacyPinNoticePending).toBe(true);
    expect(fresh.workerGeneration).toBe(1);
    expect(fresh.mojoQuarantinedLineage).toBe('prior-lineage');
  });

  it.each(['generation', 'lineage', 'closed'])('preserves a durable successor after a late completion (%s)', kind => {
    const successor = { ...row };
    if (kind === 'generation') successor.workerGeneration = 2;
    if (kind === 'lineage') successor.mojoQuarantinedLineage = 'successor-lineage';
    if (kind === 'closed') successor.status = 'closed';
    sessionStore.updateSession(successor);
    complete();
    const fresh = sessionStore.getSessionFresh(row.sessionId)!;
    expect(fresh.mojoQuarantineNoticePending).toBe(true);
    expect(fresh.workerGeneration).toBe(successor.workerGeneration);
    expect(fresh.mojoQuarantinedLineage).toBe(successor.mojoQuarantinedLineage);
    expect(fresh.status).toBe(successor.status);
  });

  it.each(['registry', 'session'])('does not persist for a replaced host owner (%s)', kind => {
    if (kind === 'registry') registry.set(activeSessionKey(ds), { ...ds });
    else ds.session = { ...row };
    complete();
    expect(sessionStore.getSessionFresh(row.sessionId)!.mojoQuarantineNoticePending).toBe(true);
  });
});

describe('ordinary recovery wait display and notice', () => {
  const NOW = Date.parse('2026-11-13T11:08:19.343Z');

  function backoff(over: Partial<OrdinaryTurnRecoveryState> = {}): OrdinaryTurnRecoveryState {
    return {
      logicalTurnId: 'om_task', currentTurnId: 'om_task', continuationsStarted: 0, status: 'backoff',
      nextAttemptAt: NOW + 120_000, providerRetryAt: NOW + 117_000, windowEndsAt: NOW + 55 * 60_000,
      windowMinutes: 55, windowFollowsCache: true,
      ...over,
    };
  }

  it('patches live status card only on wait transitions and swallows patch errors', () => {
    const scope: Record<string, any> = {
      ordinaryRecoveryWaitCardKeys: new WeakMap(),
      scheduleActiveRuntimePatch: vi.fn(),
      logger: { warn: vi.fn() },
      tag: () => 'test',
    };
    const refresh = loadWorkerPoolFunction<(ds: any) => void>('refreshOrdinaryRecoveryWaitCard', scope);
    const ds: any = { session: {} };
    ds.session.ordinaryTurnRecovery = { ...backoff(), status: 'running', nextAttemptAt: undefined };
    refresh(ds);
    expect(scope.scheduleActiveRuntimePatch).not.toHaveBeenCalled();
    ds.session.ordinaryTurnRecovery = backoff();
    refresh(ds);
    refresh(ds);
    expect(scope.scheduleActiveRuntimePatch).toHaveBeenCalledTimes(1);
    ds.session.ordinaryTurnRecovery = backoff({ nextAttemptAt: NOW + 300_000 });
    refresh(ds);
    expect(scope.scheduleActiveRuntimePatch).toHaveBeenCalledTimes(2);
    ds.session.ordinaryTurnRecovery = { ...backoff(), status: 'dispatching', nextAttemptAt: undefined };
    refresh(ds);
    ds.session.ordinaryTurnRecovery = { ...backoff(), status: 'running', nextAttemptAt: undefined };
    refresh(ds);
    expect(scope.scheduleActiveRuntimePatch).toHaveBeenCalledTimes(3);

    scope.scheduleActiveRuntimePatch.mockImplementation(() => { throw new Error('card gone'); });
    ds.session.ordinaryTurnRecovery = backoff();
    expect(() => refresh(ds)).not.toThrow();
    expect(scope.logger.warn).toHaveBeenCalledTimes(1);
  });

  function noticeHarness(stillOwns = true) {
    const sessionReply = vi.fn(async (..._args: unknown[]) => 'om_notice');
    const scope: Record<string, any> = {
      localeForBot: () => 'zh',
      tr: t,
      sessionCliDisplayName: () => 'Claude',
      formatClockTime,
      ordinaryRecoveryWindowNote: loadWorkerPoolFunction('ordinaryRecoveryWindowNote', { tr: t }),
      ordinaryTurnRecoveryStillOwnsSession: () => stillOwns,
      tellSubstituteOwner: () => false,
      requireCallbacks: () => ({ sessionReply }),
      sessionAnchorId: () => 'om_root',
      randomUUID,
      logger: { warn: vi.fn() },
      tag: () => 'test',
    };
    const notify = loadWorkerPoolFunction<(ds: any, state: OrdinaryTurnRecoveryState, botCfg: any) => void>(
      'notifyOrdinaryTurnRecoveryWaiting', scope);
    const state = backoff();
    const ds: any = { larkAppId: 'app', session: { sessionId: 'sid', ordinaryTurnRecovery: state } };
    return { scope, notify, ds, state, sessionReply };
  }

  it('formats waiting notices for cache vs plain windows and withdraws when superseded or unowned', async () => {
    const h = noticeHarness();
    h.notify(h.ds, h.state, {});
    expect(h.sessionReply).toHaveBeenCalledTimes(1);
    const [anchor, content, msgType, appId, turnId, opts] = h.sessionReply.mock.calls[0] as any[];
    expect([anchor, msgType, appId, turnId]).toEqual(['om_root', 'text', 'app', 'om_task']);
    expect(content).toBe(t('worker.ordinary_recovery_waiting', {
      cliName: 'Claude',
      eta: t('worker.ordinary_recovery_waiting_eta', { eta: formatClockTime(h.state.providerRetryAt!, 'zh') }, 'zh'),
      at: formatClockTime(h.state.nextAttemptAt!, 'zh'),
      windowEnd: formatClockTime(h.state.windowEndsAt!, 'zh'),
      windowNote: t('worker.ordinary_recovery_window_note_cache', { minutes: '55' }, 'zh'),
    }, 'zh'));
    expect(() => opts.beforeWrite()).not.toThrow();

    const h2 = noticeHarness();
    const plain = backoff({ windowMinutes: 15, windowFollowsCache: undefined });
    h2.ds.session.ordinaryTurnRecovery = plain;
    h2.notify(h2.ds, plain, {});
    const plainContent = (h2.sessionReply.mock.calls[0] as any[])[1] as string;
    expect(plainContent).toContain(t('worker.ordinary_recovery_window_note', { minutes: '15' }, 'zh'));
    expect(plainContent).not.toContain(t('worker.ordinary_recovery_window_note_cache', { minutes: '15' }, 'zh'));

    const h3 = noticeHarness();
    h3.sessionReply.mockImplementation(async (...args: unknown[]) => {
      (args[5] as { beforeWrite: () => void }).beforeWrite();
      return 'om_notice';
    });
    h3.ds.session.ordinaryTurnRecovery = { logicalTurnId: 'om_newer', currentTurnId: 'om_newer', continuationsStarted: 0, status: 'running' };
    h3.notify(h3.ds, h3.state, {});
    await vi.waitFor(() => expect(h3.scope.logger.warn).toHaveBeenCalledTimes(1));

    const h4 = noticeHarness(false);
    h4.sessionReply.mockImplementation(async (...args: unknown[]) => {
      (args[5] as { beforeWrite: () => void }).beforeWrite();
      return 'om_notice';
    });
    h4.notify(h4.ds, h4.state, {});
    await vi.waitFor(() => expect(h4.scope.logger.warn).toHaveBeenCalledTimes(1));
  });
});
