import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as sessionStore from '../src/services/session-store.js';
import { openDatabaseSyncNow } from '../src/services/sqlite-compat.js';
import { loadWorkerPoolMessageHandlers } from './helpers/worker-pool-message-harness.js';
import { loadWorkerPoolClosure, loadWorkerPoolFunction } from './helpers/worker-pool-function-harness.js';
import { isRestartableSharedClient, isSharedAdoptSession } from '../src/core/shared-adopt.js';
import { RestartCoordinator } from '../src/core/restart-coordinator.js';
import {
  applyObservedCliAutoTitle,
  cliAutoTitleObservationForTurn,
  createCliAutoTitlePoller,
  currentCliAutoTitle,
  resolveStreamingCardTitle,
  type CliAutoTitleObservation,
} from '../src/core/cli-auto-title.js';

function setup() {
  const ds = {
    session: {
      cliSessionId: 'parent', pendingForkSession: true as boolean | undefined,
      codexCleanupTarget: undefined, projectRouteRevision: 1, projectImportPending: true,
      title: '首轮标题', titleSource: 'initial' as 'initial' | 'user' | 'agent' | 'cli' | 'dashboard' | 'system',
      cliAutoTitle: '父会话自动摘要', cliTitleNativeSessionId: 'parent' as string | undefined,
    },
    initConfig: { forkSession: true },
    currentTurnTitle: '当前轮输入',
  };
  const update = vi.fn();
  const ownership = vi.fn();
  const associationChanged = vi.fn();
  const trigger = vi.fn();
  const titlePatch = vi.fn();
  const handle = loadWorkerPoolMessageHandlers(['cli_session_id'], {
    ds, effectiveCliId: 'antigravity', isLocalCliOpenReady: () => false,
    sessionStore: { updateSession: update }, recordOwnershipForDaemonSession: ownership,
    noteProjectAssociationChanged: associationChanged,
    managedAuxUiSuppressed: () => true,
    syncAntigravityGroupTitle: vi.fn(),
    cliAutoTitlePoller: { trigger },
    scheduleStreamingCardTitlePatch: titlePatch,
  });
  return { ds, update, ownership, associationChanged, handle, trigger, titlePatch };
}

describe('fork identity acknowledgement', () => {
  it('rolls back a failed native switch in SQLite, then keeps the first committed task boundary on replay', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-title-switch-'));
    const appId = 'cli_title_switch';
    vi.stubEnv('SESSION_DATA_DIR', dir);
    vi.useFakeTimers({ toFake: ['Date'] });
    sessionStore.init(appId);
    try {
      const h = setup();
      const session = sessionStore.createSession('oc_test', 'om_test', '开场', 'group', 'thread');
      session.cliSessionId = 'parent';
      sessionStore.updateSession(session);
      Object.assign(h.ds, { session });
      h.update.mockImplementation(sessionStore.updateSession);
      const switchNative = () => h.handle({ type: 'cli_session_id', cliSessionId: 'replacement' });
      const db = openDatabaseSyncNow(join(dir, 'session-stores', appId, 'sessions.db'))!;
      try {
        db.exec("CREATE TRIGGER reject_switch BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT, 'switch blocked'); END");
        expect(switchNative).toThrow(/switch blocked/);
        expect(h.titlePatch).not.toHaveBeenCalled();
        for (const row of [session, sessionStore.getSessionFresh(session.sessionId)!]) {
          expect(row.cliSessionId).toBe('parent');
          expect(row.dashboardTaskSinceMs).toBeUndefined();
        }
        db.exec('DROP TRIGGER reject_switch');
      } finally { db.close(); }
      const retriedAt = Date.now() + 15_000;
      vi.setSystemTime(retriedAt);
      switchNative();
      expect(sessionStore.getSessionFresh(session.sessionId)).toMatchObject({
        cliSessionId: 'replacement', dashboardTaskSinceMs: retriedAt,
      });
      vi.setSystemTime(retriedAt + 15_000);
      switchNative();
      expect(session.dashboardTaskSinceMs).toBe(retriedAt);
      expect(sessionStore.getSessionFresh(session.sessionId)?.dashboardTaskSinceMs).toBe(retriedAt);
      expect(h.titlePatch).toHaveBeenCalledTimes(1);
    } finally {
      sessionStore.init(appId, { owner: false });
      vi.useRealTimers();
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed after a real native-id rollback and recovers only after a successful replay', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-shared-native-rollback-'));
    const appId = 'cli_shared_native_rollback';
    const endpoint = 'unix:///tmp/shared-native-rollback.sock';
    vi.stubEnv('SESSION_DATA_DIR', dir);
    sessionStore.init(appId);
    const coordinator = new RestartCoordinator({ timeoutMs: 60_000 });
    try {
      const session = sessionStore.createSession('oc_test', 'om_test', 'shared', 'group', 'thread');
      Object.assign(session, {
        cliId: 'codex', cliSessionId: 'native-before', existingAppServerEndpoint: endpoint,
        backendType: 'tmux', status: 'active', larkAppId: appId,
      });
      sessionStore.updateSession(session);
      const sent: any[] = [];
      const ds: any = {
        session, larkAppId: appId, workerGeneration: 1,
        initConfig: { cliId: 'codex', cliSessionId: 'native-before', existingAppServerEndpoint: endpoint },
        worker: { killed: false, send: (msg: any) => { sent.push(msg); return true; } },
        workerReady: true, cliReady: true, hasHistory: true,
      };
      const handle = loadWorkerPoolMessageHandlers(['cli_session_id'], {
        ds, workerGeneration: 1, effectiveCliId: 'codex', isLocalCliOpenReady: () => false, isSharedAdoptSession,
        sessionStore: { updateSession: sessionStore.updateSession },
        recordOwnershipForDaemonSession: () => {}, noteProjectAssociationChanged: () => {},
        managedAuxUiSuppressed: () => true, syncAntigravityGroupTitle: () => {},
        cliAutoTitlePoller: { trigger: () => {} }, scheduleStreamingCardTitlePatch: () => false,
      });
      const restartScope: any = {
        RestartCoordinator, findActiveBySessionId: () => ds, controllerForSession: () => undefined,
        isSessionTransferring: () => false, sessionContractPrimary: () => false,
        isSessionLaunchModelBlockedError: () => false,
        afterWorkerIpcBootstrap: (_worker: unknown, dispatch: () => void) => { dispatch(); return true; },
        restartIpcReason: () => ({}), restartSessionEnvFields: () => ({}),
        latestModelForRespawn: () => undefined, latestTraexAutoModelForRespawn: () => undefined,
        latestCodexRpcInputForRespawn: () => undefined, latestLarkToolBindingForRespawn: () => undefined,
        latestReplyDeliveryForRespawn: () => undefined, latestQoderPermissionModeForRespawn: () => undefined,
        latestDisableCliBypassForRespawn: () => undefined, latestTriggerUserAuthForRespawn: () => undefined,
        latestPinEffortForRespawn: () => ({}), latestLaunchCommandsForRespawn: () => ({}),
        latestClaudeAdvisorForRespawn: () => ({}),
        callbacks: { getSessionWorkingDir: () => dir },
        logger: { warn: () => {}, info: () => {}, error: () => {} }, tag: () => 'probe',
        restartCoordinator: coordinator,
      };
      const requestRestart = loadWorkerPoolFunction<(subject: any, observer: any) => any>('requestSessionRestart', restartScope);
      const db = openDatabaseSyncNow(join(dir, 'session-stores', appId, 'sessions.db'))!;
      try {
        db.exec("CREATE TRIGGER reject_native_switch BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT, 'native switch blocked'); END");
        expect(() => handle({ type: 'cli_session_id', cliSessionId: 'native-after' })).toThrow(/native switch blocked/);
      } finally {
        db.exec('DROP TRIGGER IF EXISTS reject_native_switch');
        db.close();
      }
      // Real updateSession rollback re-pairs session/init to the OLD id. The
      // independent failure marker must still stop the already-advanced worker.
      expect(ds.session.cliSessionId).toBe('native-before');
      expect(ds.initConfig.cliSessionId).toBe('native-before');
      expect(sessionStore.getSessionFresh(session.sessionId)?.cliSessionId).toBe('native-before');
      expect(ds.nativeCliSessionIdPersistenceFailed).toBe('native-after');
      expect(isRestartableSharedClient(ds)).toBe(false);
      const refused = requestRestart(ds, { source: 'slash', notify: () => {} });
      expect(refused?.startFailure).toBeDefined();
      expect(sent.filter(msg => msg?.type === 'restart')).toHaveLength(0);

      handle({ type: 'cli_session_id', cliSessionId: 'native-after' });
      expect(ds.session.cliSessionId).toBe('native-after');
      expect(ds.initConfig.cliSessionId).toBe('native-after');
      expect(ds.nativeCliSessionIdPersistenceFailed).toBeUndefined();
      expect(isRestartableSharedClient(ds)).toBe(true);
      const restarted = requestRestart(ds, { source: 'slash', notify: () => {} });
      expect(restarted?.startFailure).toBeUndefined();
      expect(sent.filter(msg => msg?.type === 'restart')).toHaveLength(1);
      expect(sent.find(msg => msg?.type === 'restart')).toMatchObject({ reason: 'operator' });
    } finally {
      coordinator.reset();
      sessionStore.init(appId, { owner: false });
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an early observation of the parent cannot consume the persisted fork intent', () => {
    const h = setup();
    h.handle({ type: 'cli_session_id', cliSessionId: 'parent' });
    expect(h.ds.session.pendingForkSession).toBe(true);
    expect(h.ds.initConfig.forkSession).toBe(true);
    expect(h.update).not.toHaveBeenCalled();
    expect(h.ownership).not.toHaveBeenCalled();
    expect(h.associationChanged).not.toHaveBeenCalled();
  });

  it('acknowledges an independent child and permits normal same-id refreshes afterwards', () => {
    const h = setup();
    h.handle({ type: 'cli_session_id', cliSessionId: 'child' });
    expect(h.ds.session.cliSessionId).toBe('child');
    expect(h.ds.session.pendingForkSession).toBeUndefined();
    expect(h.ds.initConfig.forkSession).toBe(false);
    expect(h.update).toHaveBeenCalledTimes(1);
    expect(h.associationChanged).toHaveBeenCalledExactlyOnceWith(h.ds.session);
    expect(h.ds.session.projectRouteRevision).toBe(1);
    h.handle({ type: 'cli_session_id', cliSessionId: 'child' });
    expect(h.update).toHaveBeenCalledTimes(2);
    expect(h.ownership).toHaveBeenCalledTimes(2);
    expect(h.associationChanged).toHaveBeenCalledTimes(1);
  });

  it('invalidates the association episode only when an acknowledged native session changes', () => {
    const h = setup();
    h.ds.session.pendingForkSession = undefined;
    h.ds.initConfig.forkSession = false;
    h.handle({ type: 'cli_session_id', cliSessionId: 'replacement' });
    expect(h.ds.session).toMatchObject({
      dashboardTaskSinceMs: expect.any(Number),
      cliSessionId: 'replacement', projectRouteRevision: 2, projectImportPending: false,
    });
    expect(h.update).toHaveBeenCalledExactlyOnceWith(h.ds.session);
    expect(h.associationChanged).toHaveBeenCalledExactlyOnceWith(h.ds.session);
    h.handle({ type: 'cli_session_id', cliSessionId: 'replacement' });
    expect(h.ds.session.projectRouteRevision).toBe(2);
    expect(h.associationChanged).toHaveBeenCalledTimes(1);
    expect(h.ownership).toHaveBeenCalledTimes(2);
  });

  it('invalidates automatic and CLI-canonical card promotion on /clear or /resume only', () => {
    const h = setup();
    h.ds.session.pendingForkSession = undefined;
    h.ds.initConfig.forkSession = false;
    h.ds.session.title = '旧 CLI canonical';
    h.ds.session.titleSource = 'cli';
    h.ds.session.cliTitleNativeSessionId = undefined; // legacy cache: bind it to the outgoing id
    h.handle({ type: 'cli_session_id', cliSessionId: 'replacement' });

    expect(h.ds.session.cliTitleNativeSessionId).toBe('parent');
    expect(h.ds.session.title).toBe('旧 CLI canonical'); // canonical session.title is not rewritten
    expect(h.titlePatch).toHaveBeenCalledTimes(1);
    expect(resolveStreamingCardTitle(h.ds.session as any, h.ds.currentTurnTitle, 'Claude', { autoTitle: true }))
      .toBe('当前轮输入');

    h.handle({ type: 'cli_session_id', cliSessionId: 'replacement' });
    expect(h.titlePatch).toHaveBeenCalledTimes(1); // same-id refresh is not another episode edge
    expect(h.trigger).toHaveBeenCalledTimes(2);
  });

  it('keeps same-id titles, invalidates them for a fork child, and never overrides manual titles', () => {
    const same = setup();
    same.ds.session.pendingForkSession = undefined;
    same.ds.initConfig.forkSession = false;
    same.handle({ type: 'cli_session_id', cliSessionId: 'parent' });
    expect(same.ds.session.cliTitleNativeSessionId).toBe('parent');
    expect(same.titlePatch).not.toHaveBeenCalled();
    expect(resolveStreamingCardTitle(same.ds.session as any, same.ds.currentTurnTitle, 'Claude', { autoTitle: true }))
      .toBe('父会话自动摘要');

    const forked = setup();
    forked.handle({ type: 'cli_session_id', cliSessionId: 'child' });
    expect(forked.ds.session.projectRouteRevision).toBe(1); // preserve existing fork routing semantics
    expect(forked.ds.session.cliTitleNativeSessionId).toBe('parent');
    expect(forked.titlePatch).toHaveBeenCalledTimes(1);
    expect(resolveStreamingCardTitle(forked.ds.session as any, forked.ds.currentTurnTitle, 'Claude', { autoTitle: true }))
      .toBe('当前轮输入');

    const manual = setup();
    manual.ds.session.title = '手动标题';
    manual.ds.session.titleSource = 'user';
    manual.handle({ type: 'cli_session_id', cliSessionId: 'child' });
    expect(resolveStreamingCardTitle(manual.ds.session as any, manual.ds.currentTurnTitle, 'Claude', { autoTitle: true }))
      .toBe('手动标题');
  });
});

describe('shared resume-import identity acknowledgement', () => {
  function sharedHandler(ds: any, workerGeneration: number, update: ReturnType<typeof vi.fn>) {
    const scope: Record<string, unknown> = {
      ds, workerGeneration, effectiveCliId: 'antigravity', isLocalCliOpenReady: () => false,
      sessionStore: { updateSession: update }, recordOwnershipForDaemonSession: vi.fn(),
      noteProjectAssociationChanged: vi.fn(), managedAuxUiSuppressed: () => true,
      syncAntigravityGroupTitle: vi.fn(), cliAutoTitlePoller: { trigger: vi.fn() },
      scheduleStreamingCardTitlePatch: vi.fn(),
    };
    scope.sharedResumeImportReceiptAuthorized = loadWorkerPoolFunction('sharedResumeImportReceiptAuthorized', scope);
    scope.clearSharedResumeImportIntent = loadWorkerPoolFunction('clearSharedResumeImportIntent', scope);
    scope.restoreSharedResumeImportIntent = loadWorkerPoolFunction('restoreSharedResumeImportIntent', scope);
    return loadWorkerPoolMessageHandlers(['cli_session_id'], scope);
  }

  function sharedSetup(overrides: {
    target?: string;
    initTarget?: string;
    receiptGeneration?: number;
    boundGeneration?: number;
    allow?: boolean;
  } = {}) {
    const target = overrides.target ?? 'native-b';
    const workerGeneration = overrides.receiptGeneration ?? 2;
    const update = vi.fn();
    const ds: any = {
      workerGeneration,
      initConfig: {
        allowSharedResumeImport: overrides.allow ?? true,
        cliSessionId: overrides.initTarget ?? target,
      },
      currentTurnTitle: '当前轮输入',
      session: {
        workerGeneration,
        cliSessionId: target,
        pendingSharedResumeImport: target,
        pendingSharedResumeImportGeneration: overrides.boundGeneration ?? 2,
        title: '导入会话', titleSource: 'initial', projectRouteRevision: 1, projectImportPending: true,
      },
    };
    const handle = sharedHandler(ds, workerGeneration, update);
    return { ds, handle, update };
  }

  it('an authorized replacement consumes its exact same-id acknowledgement', () => {
    const h = sharedSetup();
    h.handle({ type: 'cli_session_id', cliSessionId: 'native-b' });
    expect(h.ds.session.cliSessionId).toBe('native-b');
    expect(h.ds.session.pendingSharedResumeImport).toBeUndefined();
    expect(h.ds.session.pendingSharedResumeImportGeneration).toBeUndefined();
    expect(h.ds.initConfig.allowSharedResumeImport).toBe(false);
    expect(h.update).toHaveBeenCalledTimes(1);
  });

  it('restores the capability and pending generation when receipt persistence fails, then retries', () => {
    const h = sharedSetup();
    h.update.mockImplementationOnce(() => { throw new Error('receipt disk full'); });

    expect(() => h.handle({ type: 'cli_session_id', cliSessionId: 'native-b' })).toThrow('receipt disk full');
    expect(h.ds.session.pendingSharedResumeImport).toBe('native-b');
    expect(h.ds.session.pendingSharedResumeImportGeneration).toBe(2);
    expect(h.ds.initConfig.allowSharedResumeImport).toBe(true);

    h.handle({ type: 'cli_session_id', cliSessionId: 'native-b' });
    expect(h.ds.session.pendingSharedResumeImport).toBeUndefined();
    expect(h.ds.session.pendingSharedResumeImportGeneration).toBeUndefined();
    expect(h.ds.initConfig.allowSharedResumeImport).toBe(false);
    expect(h.update).toHaveBeenCalledTimes(2);
  });

  it.each([
    {
      name: 'a previous A worker during a deferred A→B replacement',
      overrides: { receiptGeneration: 1, boundGeneration: 2, initTarget: 'native-a' },
      messageId: 'native-a',
    },
    {
      name: 'a generation mismatch even when the native id matches',
      overrides: { receiptGeneration: 1, boundGeneration: 2 },
      messageId: 'native-b',
    },
    {
      name: 'a replacement without the one-shot capability',
      overrides: { allow: false },
      messageId: 'native-b',
    },
  ])('rejects $name before writing the session', ({ overrides, messageId }) => {
    const h = sharedSetup(overrides);
    const before = structuredClone(h.ds);
    h.handle({ type: 'cli_session_id', cliSessionId: messageId });
    expect(h.ds).toEqual(before);
    expect(h.update).not.toHaveBeenCalled();
  });

  it('rejects a different native id from the authorized replacement', () => {
    const h = sharedSetup();
    const before = structuredClone(h.ds);
    h.handle({ type: 'cli_session_id', cliSessionId: 'native-c' });
    expect(h.ds).toEqual(before);
    expect(h.update).not.toHaveBeenCalled();
  });

  it('preserves B across a late A acknowledgement, then lets the B replacement consume it', () => {
    const h = sharedSetup({ receiptGeneration: 1, boundGeneration: 2, initTarget: 'native-a' });
    h.handle({ type: 'cli_session_id', cliSessionId: 'native-a' });
    expect(h.ds.session.cliSessionId).toBe('native-b');
    expect(h.ds.session.pendingSharedResumeImport).toBe('native-b');
    expect(h.ds.initConfig.allowSharedResumeImport).toBe(true);

    h.ds.workerGeneration = 2;
    h.ds.session.workerGeneration = 2;
    h.ds.initConfig = { allowSharedResumeImport: true, cliSessionId: 'native-b' };
    sharedHandler(h.ds, 2, h.update)({ type: 'cli_session_id', cliSessionId: 'native-b' });
    expect(h.ds.session.pendingSharedResumeImport).toBeUndefined();
    expect(h.ds.session.pendingSharedResumeImportGeneration).toBeUndefined();
    expect(h.ds.initConfig.allowSharedResumeImport).toBe(false);
    expect(h.update).toHaveBeenCalledTimes(1);
  });
});

describe('native episode transition during an in-flight title read', () => {
  it.each(['persist', 'patch'] as const)('rejects the old episode after a %s failure', async failure => {
    const worker = {};
    const workerGeneration = 1;
    const ds = {
      worker,
      workerGeneration,
      initConfig: {},
      currentTurnTitle: 'B 当前输入',
      session: {
        sessionId: 'botmux-session', cliSessionId: 'parent', cliAutoTitle: 'A baseline',
        cliTitleNativeSessionId: 'parent', title: '首轮标题', titleSource: 'initial',
        pendingForkSession: undefined, projectRouteRevision: 1, projectImportPending: false,
      },
    };
    const writes: Array<Record<string, unknown>> = [];
    let failNextNativeWrite = failure === 'persist';
    const updateSession = vi.fn((session: Record<string, unknown>) => {
      if (failNextNativeWrite) {
        failNextNativeWrite = false;
        throw new Error('injected native-id persistence failure');
      }
      writes.push(JSON.parse(JSON.stringify(session)) as Record<string, unknown>);
    });
    let failNextPatch = failure === 'patch';
    const titlePatch = vi.fn(() => {
      if (failNextPatch) {
        failNextPatch = false;
        throw new Error('injected title repaint failure');
      }
      return true;
    });
    const record = loadWorkerPoolClosure<(rawTitle: string, observation: CliAutoTitleObservation) => boolean>('recordCliAutoTitle', {
      ds, worker, workerGeneration, applyObservedCliAutoTitle,
      sessionStore: { updateSession }, logger: { warn: vi.fn() },
      scheduleStreamingCardTitlePatch: titlePatch, t: 'test-native-episode',
    });
    const captureObservation = (): CliAutoTitleObservation => cliAutoTitleObservationForTurn(
      ds.session as any,
      (ds as any).currentTurnId,
      ds.session.cliSessionId,
    );
    const reads: Array<(title: string) => void> = [];
    const poller = createCliAutoTitlePoller<CliAutoTitleObservation>({
      isEligible: () => true,
      getCurrentTitle: () => currentCliAutoTitle(ds.session as any),
      captureContext: captureObservation,
      readTitle: () => new Promise<string>(resolve => { reads.push(resolve); }),
      onTitleChanged: (title, observation) => { if (observation) record(title, observation); },
      retryDelaysMs: [],
    });
    const handle = loadWorkerPoolMessageHandlers(['cli_session_id'], {
      ds, effectiveCliId: 'claude-code', isLocalCliOpenReady: () => false,
      sessionStore: { updateSession }, recordOwnershipForDaemonSession: vi.fn(),
      noteProjectAssociationChanged: vi.fn(), managedAuxUiSuppressed: () => true,
      syncAntigravityGroupTitle: vi.fn(), cliAutoTitlePoller: poller,
      scheduleStreamingCardTitlePatch: titlePatch,
    });
    const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

    poller.trigger(); // A is now in flight.
    await flush();
    expect(reads).toHaveLength(1);
    expect(() => handle({ type: 'cli_session_id', cliSessionId: 'child' })).toThrow(`injected ${failure === 'persist' ? 'native-id persistence' : 'title repaint'} failure`);
    await flush();
    // finally must start B even when native-id persistence or repaint failed.
    expect(reads).toHaveLength(2);

    reads[0]('A revised late title');
    await flush();
    expect(ds.session.cliAutoTitle).toBe('A baseline');
    expect(ds.session.cliTitleNativeSessionId).toBe('parent');
    expect(writes.some(write => write.cliAutoTitle === 'A revised late title')).toBe(false);

    reads[1]('B native title');
    await flush();
    expect(ds.session.cliAutoTitle).toBe('B native title');
    expect(ds.session.cliTitleNativeSessionId).toBe('child');
    expect(writes.at(-1)).toMatchObject({ cliSessionId: 'child', cliAutoTitle: 'B native title', cliTitleNativeSessionId: 'child' });
    poller.dispose();
  });
});
