import './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  agyOpenMock,
  forkMock,
  checkWorkerAdmissionMock,
  sessionReplyMock,
  getBotMock,
  mutateOwnedMock,
  getOwnedMock,
  updateSessionMock,
} = vi.hoisted(() => ({
  agyOpenMock: vi.fn(),
  forkMock: vi.fn(),
  checkWorkerAdmissionMock: vi.fn(() => ({ allowed: true, pressure: { warnings: [] } })),
  sessionReplyMock: vi.fn(async () => 'om_reply'),
  getBotMock: vi.fn(),
  mutateOwnedMock: vi.fn(),
  getOwnedMock: vi.fn(),
  updateSessionMock: vi.fn(),
}));

vi.mock('../src/core/shared-antigravity-opening.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/shared-antigravity-opening.js')>(),
  openAntigravitySharedConversation: (...args: unknown[]) => agyOpenMock(...args),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    fork: (...args: unknown[]) => forkMock(...args),
  };
});

vi.mock('../src/core/worker-budget.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/worker-budget.js')>();
  return {
    ...actual,
    checkWorkerAdmission: (...args: unknown[]) => checkWorkerAdmissionMock(...args),
  };
});

vi.mock('../src/services/hook-runner.js', () => ({
  emitHookEvent: vi.fn(),
}));

vi.mock('../src/services/session-tag.js', () => ({
  offerSessionTagOnSpawn: vi.fn(),
}));

vi.mock('../src/skills/installer.js', () => ({
  ensureSkills: vi.fn(),
  ensureAskSkill: vi.fn(),
  ensureWhiteboardSkill: vi.fn(),
  ensureChatManagerSkill: vi.fn(),
  removeWorkflowSkills: vi.fn(),
  removeGlobalBotmuxSkills: vi.fn(),
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

vi.mock('@larksuiteoapi/node-sdk', () => ({
  Client: class {},
  WSClient: class { start() {} },
  EventDispatcher: class { register() {} },
  LoggerLevel: { info: 2 },
}));

vi.mock('../src/bot-registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/bot-registry.js')>();
  return {
    ...actual,
    getBot: (...args: unknown[]) => getBotMock(...args),
    getAllBots: () => [],
  };
});

vi.mock('../src/services/session-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/session-store.js')>();
  return {
    ...actual,
    getOwnedSession: (...args: unknown[]) => getOwnedMock(...args),
    updateSession: (...args: unknown[]) => updateSessionMock(...args),
    mutateOwnedSessionsAtomically: (...args: unknown[]) => mutateOwnedMock(...args),
  };
});

// Synthetic fake workers emit unscoped IPC messages; bypass v2 session-contract
// envelope verification the same way session-lifecycle-start.test.ts does.
vi.mock('../src/core/session-controller.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/session-controller.js')>(),
  controllerForSession: () => undefined,
}));

vi.mock('../src/core/session-discovery.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/session-discovery.js')>(),
  validateAdoptTarget: () => true,
}));

import {
  forkWorker,
  initWorkerPool,
  setActiveSessionsRegistry,
} from '../src/core/worker-pool.js';
import { DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE } from '../src/core/existing-app-server.js';
import { startAdoptSession, startCodexAppThreadSession, startResumeImportSession } from '../src/core/command-handler.js';
import {
  captureAntigravitySharedOpeningTakeoverSnapshot,
  consumeAntigravitySharedOpeningForTakeover,
} from '../src/core/shared-antigravity-opening.js';
import { recordTurnOutcome } from '../src/core/turn-outcome.js';
import { clearCodexInstanceBots, registerCodexInstanceBot } from '../src/services/codex-instance-pool.js';
import {
  acquireDeviceIsolationFreeze,
  releaseDeviceIsolationFreeze,
  resetDeviceIsolationActivationForTest,
} from '../src/core/device-isolation-activation.js';
import { qoderProjectSlug } from '../src/services/qoder-sessions.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';

function makeFakeWorker() {
  const emitter = new EventEmitter() as any;
  emitter.pid = 424242;
  emitter.killed = false;
  emitter.connected = true;
  emitter.stdout = new EventEmitter();
  emitter.stderr = new EventEmitter();
  emitter.send = vi.fn();
  emitter.kill = vi.fn(() => { emitter.killed = true; });
  return emitter;
}

describe('worker-pool integration for Antigravity newTopics: create', () => {
  let tempDir: string;
  let origBotmuxSandbox: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'botmux-agy-pool-'));
    origBotmuxSandbox = process.env.BOTMUX_SANDBOX;
    delete process.env.BOTMUX_SANDBOX;
    agyOpenMock.mockReset();
    forkMock.mockReset();
    forkMock.mockImplementation(() => makeFakeWorker());
    checkWorkerAdmissionMock.mockReset();
    checkWorkerAdmissionMock.mockReturnValue({ allowed: true, pressure: { warnings: [] } });
    sessionReplyMock.mockReset();
    sessionReplyMock.mockResolvedValue('om_reply');
    updateSessionMock.mockReset();
    initWorkerPool({
      sessionReply: sessionReplyMock,
      getSessionWorkingDir: () => tempDir,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
  });

  afterEach(() => {
    if (origBotmuxSandbox === undefined) delete process.env.BOTMUX_SANDBOX;
    else process.env.BOTMUX_SANDBOX = origBotmuxSandbox;
    setActiveSessionsRegistry(new Map());
    rmSync(tempDir, { recursive: true, force: true });
  });

  function makeBot(overrides: Record<string, unknown> = {}) {
    return {
      config: {
        name: 'agy-shared-create',
        larkAppId: 'cli_agy_pool',
        larkAppSecret: 'secret',
        cliId: 'antigravity',
        backendType: 'pty',
        model: 'gemini-helium-medium',
        reasoningEffort: 'high',
        env: { HOME: tempDir },
        existingAppServer: {
          serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE,
          newTopics: 'create',
        },
        ...overrides,
      },
      botOpenId: 'ou_bot',
      botName: 'AgyBot',
    };
  }

  function makeSession(overrides: Record<string, unknown> = {}): DaemonSession {
    const session: any = {
      sessionId: 'sess-agy-pool-1',
      chatId: 'oc_pool_1',
      larkAppId: 'cli_agy_pool',
      rootMessageId: 'om_root_pool_1',
      title: 'Agy Shared Pool Topic',
      workingDir: tempDir,
      createdAt: '2026-12-21T00:00:00Z',
      lastActiveAt: '2026-12-21T00:00:00Z',
      status: 'active',
      cliId: 'antigravity',
      projectRouteRevision: 1,
      antigravitySharedOpening: {
        serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE,
      },
      ...overrides,
    };
    return {
      session,
      larkAppId: session.larkAppId,
      chatId: session.chatId,
      rootMessageId: session.rootMessageId,
      scope: 'thread',
      workingDir: tempDir,
      worker: null,
      workerPort: null,
      workerToken: null,
      workerViewToken: null,
      workerCardViewToken: null,
      workerGeneration: 0,
      cliReady: false,
      cliReadyGeneration: 0,
      hasHistory: false,
      initialStartPending: true,
      initialStartClaimToken: 'claim-1',
      pendingMessages: [],
    } as unknown as DaemonSession;
  }

  function wireSession(ds: DaemonSession, botOverrides: Record<string, unknown> = {}) {
    getBotMock.mockImplementation(() => makeBot(botOverrides));
    getOwnedMock.mockImplementation(() => ds.session);
    mutateOwnedMock.mockImplementation((_ids: string[], mutate: (rows: Map<string, any>) => unknown) => {
      const rows = new Map([[ds.session.sessionId, ds.session]]);
      return { result: mutate(rows), rows };
    });
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
  }

  it.each([
    ['1', /unsandboxed|sandbox/i],
    ['oncall', /unsandboxed|sandbox/i],
    ['scratch', /unsandboxed|sandbox/i],
    ['bogus-mode', /BOTMUX_SANDBOX|invalid/i],
  ] as const)('blocks BOTMUX_SANDBOX=%s before CreateConversation and on recovery launch', (envVal, pattern) => {
    process.env.BOTMUX_SANDBOX = envVal;
    const ds = makeSession();
    wireSession(ds);

    expect(() => forkWorker(ds, 'hello', 'turn-1')).toThrow(pattern);
    expect(agyOpenMock).not.toHaveBeenCalled();
    expect(forkMock).not.toHaveBeenCalled();

    // Recovery / bound sharedServer path also refuses BOTMUX_SANDBOX
    const bound = makeSession({
      sessionId: 'sess-agy-bound-sb',
      cliSessionId: '11111111-2222-3333-4444-555555555555',
      sharedServer: {
        transport: 'agy-connect',
        serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE,
        home: tempDir,
      },
      antigravitySharedOpening: undefined,
    });
    wireSession(bound);
    expect(() => forkWorker(bound, '', true)).toThrow(pattern);
    expect(forkMock).not.toHaveBeenCalled();
  });

  it('keeps concurrent opening single-flight, hands off to replacement runtime from durable store while preserving turn-1 -> turn-2 ordering, and releases initialStartPending on failure', async () => {
    const ds1 = makeSession();
    // Simulate a real durable SQLite row independent of ds1/ds2 in-memory snapshots
    let durableRow: any = structuredClone(ds1.session);
    getBotMock.mockImplementation(() => makeBot());
    getOwnedMock.mockImplementation((id: string) => (id === durableRow.sessionId ? structuredClone(durableRow) : undefined));
    mutateOwnedMock.mockImplementation((ids: string[], mutate: (rows: Map<string, any>) => unknown) => {
      const rows = new Map<string, any>();
      for (const id of ids) {
        if (id === durableRow.sessionId) rows.set(id, structuredClone(durableRow));
      }
      const result = mutate(rows);
      if (rows.has(durableRow.sessionId)) durableRow = structuredClone(rows.get(durableRow.sessionId));
      return { result, rows };
    });
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds1), ds1]]));

    let resolveOpen!: () => void;
    const openGate = new Promise<void>(resolve => {
      resolveOpen = resolve;
    });

    const cid = '99999999-aaaa-bbbb-cccc-dddddddddddd';
    const admissions: string[] = [];
    agyOpenMock.mockImplementationOnce(async (mutate: (change: (row: any) => unknown) => unknown) => {
      await openGate;
      // Commit binding ONLY to the durable row (never touching ds2.session directly)
      mutate((row: any) => {
        row.cliSessionId = cid;
        row.sharedServer = {
          transport: 'agy-connect',
          serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE,
          home: tempDir,
        };
        row.antigravitySharedOpening = {
          serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE,
          home: tempDir,
          cwd: tempDir,
          title: 'Agy Shared Pool Topic',
          projectRouteRevision: 1,
          phase: 'created',
          conversationId: cid,
          pendingDefaults: { model: 'gemini-helium-medium', reasoningEffort: 'high' },
        };
      });
      return cid;
    });

    // First fork enters deferred opening with turn-1
    forkWorker(ds1, 'first prompt', 'turn-1', {
      onAdmission: a => admissions.push(`ds1:${a}`),
    });
    expect(admissions).toEqual(['ds1:deferred']);
    expect(agyOpenMock).toHaveBeenCalledTimes(1);

    // Second concurrent fork on same runtime with turn-2 stays single-flight and queues behind turn-1
    forkWorker(ds1, 'second prompt', 'turn-2', {
      onAdmission: a => admissions.push(`ds1-t2:${a}`),
    });
    expect(agyOpenMock).toHaveBeenCalledTimes(1);
    expect(ds1.session.queuedActivationTurnId).toBe('turn-1');
    expect(ds1.session.queuedActivationInput).toMatchObject({ content: 'first prompt' });
    expect(ds1.session.queuedActivationTail?.map(entry => entry.turnId)).toEqual(['turn-2']);
    expect(ds1.session.queuedActivationTail?.[0]?.cliInput).toMatchObject({ content: 'second prompt' });

    // Replacement runtime with same sessionId starts WITHOUT sharedServer/cliSessionId in memory
    const ds2 = makeSession();
    ds2.session = structuredClone(ds1.session);
    expect(ds2.session.sharedServer).toBeUndefined();
    expect(ds2.session.cliSessionId).toBeUndefined();
    ds2.initialStartPending = true;
    ds2.initialStartClaimToken = 'claim-2';
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds2), ds2]]));

    forkWorker(ds2, 'first prompt', 'turn-1', {
      onAdmission: a => admissions.push(`ds2:${a}`),
    });
    expect(agyOpenMock).toHaveBeenCalledTimes(1);

    // Settle opener: ds2 must read the committed binding from durable store and launch turn-1 first,
    // keeping turn-2 queued behind it in strict turn-1 -> turn-2 order.
    resolveOpen();

    await vi.waitFor(() => expect(forkMock).toHaveBeenCalledOnce());
    expect(agyOpenMock).toHaveBeenCalledTimes(1);
    expect(ds2.session.cliSessionId).toBe(cid);
    expect(ds2.session.sharedServer?.home).toBe(tempDir);
    expect(ds2.initConfig?.cliSessionId).toBe(cid);
    expect(ds2.initConfig?.prompt).toBe('first prompt');
    expect(ds2.initConfig?.turnId).toBe('turn-1');
    expect(ds2.session.queuedActivationTail?.map(entry => entry.turnId)).toEqual(['turn-2']);
    expect(ds2.initConfig?.sharedThreadDefaults).toEqual({
      model: 'gemini-helium-medium',
      reasoningEffort: 'high',
    });

    // Separate session failure releases initialStartPending while retaining queuedActivationInput
    const dsFail = makeSession({ sessionId: 'sess-agy-fail', rootMessageId: 'om_root_fail' });
    wireSession(dsFail);
    agyOpenMock.mockImplementationOnce(() => Promise.reject(new Error('server offline')));

    forkWorker(dsFail, 'queued prompt', 'turn-fail');
    await vi.waitFor(() => expect(dsFail.initialStartPending).toBe(false));
    expect(dsFail.initialStartClaimToken).toBeUndefined();
    expect(dsFail.session.queuedActivationInput).toMatchObject({ content: 'queued prompt' });
    expect(sessionReplyMock).toHaveBeenCalledWith(
      'om_root_fail',
      expect.stringContaining('Antigravity shared conversation opening failed'),
      'text',
      'cli_agy_pool',
      'turn-fail',
      { sourceSessionId: 'sess-agy-fail' },
    );
  });

  it('clears pendingDefaults on shared_thread_attached ACK and never re-injects bot defaults on restart', () => {
    const cid = 'abababab-1111-2222-3333-444444444444';
    const pendingDefaults = { model: 'gemini-helium-medium', reasoningEffort: 'high' as const };
    const ds = makeSession({
      cliSessionId: cid,
      sharedServer: {
        transport: 'agy-connect',
        serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE,
        home: tempDir,
      },
      antigravitySharedOpening: {
        serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE,
        home: tempDir,
        cwd: tempDir,
        title: 'Agy Shared Pool Topic',
        projectRouteRevision: 1,
        phase: 'created',
        conversationId: cid,
        pendingDefaults,
      },
    });
    wireSession(ds, { model: 'bot-default-v2', reasoningEffort: 'medium' });

    // First launch carries sharedThreadDefaults ONLY (initConfig.model/reasoningEffort stay undefined)
    forkWorker(ds, 'hello', true);
    expect(ds.initConfig?.sharedThreadDefaults).toEqual(pendingDefaults);
    expect(ds.initConfig?.model).toBeUndefined();
    expect(ds.initConfig?.reasoningEffort).toBeUndefined();

    const worker = forkMock.mock.results.at(-1)!.value;
    // Non-matching conversationId must NOT clear pendingDefaults
    worker.emit('message', { type: 'prompt_ready', sharedThreadAttached: 'other-conv', cliGeneration: 3 });
    expect(ds.session.antigravitySharedOpening?.pendingDefaults).toEqual(pendingDefaults);

    // Matching conversationId clears pendingDefaults and emits shared_thread_attached_ack
    worker.emit('message', { type: 'prompt_ready', sharedThreadAttached: cid, cliGeneration: 3 });

    expect(ds.session.antigravitySharedOpening?.pendingDefaults).toBeUndefined();
    expect(ds.initConfig?.sharedThreadDefaults).toBeUndefined();
    expect(worker.send).toHaveBeenCalledWith({
      type: 'shared_thread_attached_ack',
      threadId: cid,
      cliGeneration: 3,
    });

    // Duplicate late shared_thread_attached still gets an ACK retry
    worker.emit('message', { type: 'shared_thread_attached', threadId: cid, cliGeneration: 3 });
    expect(
      worker.send.mock.calls.filter(([m]: [{ type?: string }]) => m?.type === 'shared_thread_attached_ack'),
    ).toHaveLength(2);

    // Simulate restart after bot config changed model/effort: restart must pass NO defaults
    ds.worker = null;
    wireSession(ds, { model: 'bot-default-v3-later', reasoningEffort: 'low' });
    forkWorker(ds, '', true);
    expect(forkMock).toHaveBeenCalledTimes(2);
    expect(ds.initConfig?.sharedThreadDefaults).toBeUndefined();
    expect(ds.initConfig?.model).toBeUndefined();
    expect(ds.initConfig?.reasoningEffort).toBeUndefined();
  });

  it('consumes an unstarted opening for native resume import and restores it when launch fails', async () => {
    const targetId = 'native-antigravity-resume-target';
    const ds = makeSession();
    ds.initialStartPending = false;
    ds.initialStartClaimToken = undefined;
    wireSession(ds, { existingAppServer: undefined });
    const activeSessions = new Map([[activeSessionKey(ds), ds]]);
    const deps = {
      activeSessions,
      sessionReply: sessionReplyMock,
      getActiveCount: () => 0,
      lastRepoScan: undefined,
    } as any;

    await startResumeImportSession({
      cliSessionId: targetId, cwd: tempDir, title: 'Imported native conversation', lastActivityAt: 1,
    }, ds, deps, 'cli_agy_pool');

    expect(ds.session.cliSessionId).toBe(targetId);
    expect(ds.session.antigravitySharedOpening).toBeUndefined();
    expect(forkMock).toHaveBeenCalledTimes(1);
    expect(updateSessionMock.mock.calls[0]?.[1]).toEqual({
      antigravitySharedBindingTransition: expect.objectContaining({ expectedCliSessionId: undefined }),
    });

    const rollback = makeSession({ sessionId: 'sess-agy-resume-rollback', rootMessageId: 'om_resume_rollback' });
    rollback.initialStartPending = false;
    rollback.initialStartClaimToken = undefined;
    const previousOpening = structuredClone(rollback.session.antigravitySharedOpening);
    wireSession(rollback, { existingAppServer: undefined });
    const rollbackSessions = new Map([[activeSessionKey(rollback), rollback]]);
    updateSessionMock.mockClear();
    forkMock.mockClear();
    forkMock.mockImplementationOnce(() => { throw new Error('spawn exploded'); });

    await startResumeImportSession({
      cliSessionId: targetId, cwd: tempDir, title: 'Rejected native import', lastActivityAt: 1,
    }, rollback, { ...deps, activeSessions: rollbackSessions }, 'cli_agy_pool');

    expect(forkMock).toHaveBeenCalledTimes(1);
    expect(rollback.session.cliSessionId).toBeUndefined();
    expect(rollback.session.antigravitySharedOpening).toEqual(previousOpening);
    expect(updateSessionMock.mock.calls.at(-1)?.[1]).toEqual({
      antigravitySharedBindingTransition: expect.objectContaining({ expectedCliSessionId: targetId }),
    });
  });

  it('consumes an unstarted opening for Codex App takeover and compensates a synchronous fork failure', async () => {
    const thread = {
      threadId: 'codex-app-target-thread', name: 'Codex App target', preview: 'preview', cwd: tempDir,
    };
    const ds = makeSession();
    ds.initialStartPending = false;
    ds.initialStartClaimToken = undefined;
    wireSession(ds, { cliId: 'codex-app', existingAppServer: undefined });
    const activeSessions = new Map([[activeSessionKey(ds), ds]]);
    const deps = {
      activeSessions,
      sessionReply: sessionReplyMock,
      getActiveCount: () => 0,
      lastRepoScan: undefined,
    } as any;

    await startCodexAppThreadSession(thread, ds, deps, 'cli_agy_pool');

    expect(ds.session.cliId).toBe('codex-app');
    expect(ds.session.cliSessionId).toBe(thread.threadId);
    expect(ds.session.antigravitySharedOpening).toBeUndefined();
    expect(forkMock).toHaveBeenCalledTimes(1);
    expect(updateSessionMock.mock.calls[0]?.[1]).toEqual({
      antigravitySharedBindingTransition: expect.objectContaining({ expectedCliSessionId: undefined }),
    });

    const rollback = makeSession({ sessionId: 'sess-agy-codex-rollback', rootMessageId: 'om_codex_rollback' });
    rollback.initialStartPending = false;
    rollback.initialStartClaimToken = undefined;
    const previousOpening = structuredClone(rollback.session.antigravitySharedOpening);
    wireSession(rollback, { cliId: 'codex-app', existingAppServer: undefined });
    const rollbackSessions = new Map([[activeSessionKey(rollback), rollback]]);
    updateSessionMock.mockClear();
    forkMock.mockClear();
    forkMock.mockImplementationOnce(() => { throw new Error('spawn exploded'); });

    await expect(startCodexAppThreadSession(
      { ...thread, threadId: 'codex-app-rejected-thread' },
      rollback,
      { ...deps, activeSessions: rollbackSessions },
      'cli_agy_pool',
    )).rejects.toThrow(/spawn exploded/);

    expect(forkMock).toHaveBeenCalledTimes(1);
    expect(rollback.session.cliId).toBe('antigravity');
    expect(rollback.session.cliSessionId).toBeUndefined();
    expect(rollback.session.antigravitySharedOpening).toEqual(previousOpening);
    expect(updateSessionMock.mock.calls.at(-1)?.[1]).toEqual({
      antigravitySharedBindingTransition: expect.objectContaining({ expectedCliSessionId: 'codex-app-rejected-thread' }),
    });
  });

  describe('durable takeover rollback overlaps', () => {
    it('restores the pre-import turn boundary after a late receipt and a durable rejected retry', async () => {
      const tempDir = mkdtempSync(join(tmpdir(), 'botmux-agy-real-rollback-probe-'));
      const previousDataDir = process.env.SESSION_DATA_DIR;
      const actualStore = await vi.importActual<typeof import('../src/services/session-store.js')>(
        '../src/services/session-store.js',
      );
      process.env.SESSION_DATA_DIR = join(tempDir, 'data');
      clearCodexInstanceBots();
      registerCodexInstanceBot({
        larkAppId: 'cli_agy_pool', larkAppSecret: 'secret', cliId: 'antigravity',
        existingAppServer: { serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE, newTopics: 'create' },
      } as any);
      actualStore.init('cli_agy_pool');
      forkMock.mockReset();
      forkMock.mockImplementation(() => makeFakeWorker());
      checkWorkerAdmissionMock.mockReset();
      checkWorkerAdmissionMock.mockReturnValue({ allowed: true, pressure: { warnings: [] } });
      sessionReplyMock.mockReset();
      sessionReplyMock.mockResolvedValue('om_reply');
      initWorkerPool({
        sessionReply: sessionReplyMock, getSessionWorkingDir: () => tempDir,
        getActiveCount: () => 1, closeSession: vi.fn(),
      });
      try {
        const row = actualStore.createSession('oc_real_rollback', 'om_real_rollback', 'Real rollback', 'group', 'thread', {
          source: 'ordinary-feishu',
        });
        actualStore.mutateOwnedSessionsAtomically([row.sessionId], rows => {
          const current = rows.get(row.sessionId)!;
          current.antigravitySharedOpening = {
            serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE,
            home: tempDir, cwd: tempDir, title: 'Real rollback',
            projectRouteRevision: current.projectRouteRevision,
            phase: 'created', conversationId: '12345678-1234-4234-8234-123456789abc',
          };
        }, { sharedThreadOpeningWrite: true });
        const previousRow = actualStore.getOwnedSession(row.sessionId)!;
        const previous = captureAntigravitySharedOpeningTakeoverSnapshot(previousRow);
        const imported = structuredClone(previousRow);
        imported.cliId = 'qodercli';
        imported.cliSessionId = 'missing-native-target';
        imported.projectRouteRevision = (imported.projectRouteRevision ?? 1) + 1;
        imported.projectImportSource = 'resume_import';
        imported.pendingSharedResumeImport = 'missing-native-target';
        imported.pendingSharedResumeImportPrevious = {
          ...previous,
          workingDir: tempDir, title: previousRow.title, hasHistory: false,
        };
        actualStore.updateSession(imported, consumeAntigravitySharedOpeningForTakeover(imported, previous));

        const ds = {
          session: actualStore.getOwnedSession(row.sessionId)!,
          larkAppId: 'cli_agy_pool', chatId: row.chatId, rootMessageId: row.rootMessageId,
          scope: 'thread', workingDir: tempDir, worker: null, workerPort: null,
          workerToken: null, workerViewToken: null, workerCardViewToken: null,
          workerGeneration: 0, cliReady: false, cliReadyGeneration: 0,
          hasHistory: true, initialStartPending: false, pendingMessages: [],
          initConfig: { cliId: 'qodercli', readIsolation: true, backendType: 'pty' },
        } as unknown as DaemonSession;
        getBotMock.mockImplementation(() => ({
          config: {
            name: 'agy-shared-create', larkAppId: 'cli_agy_pool', larkAppSecret: 'secret',
            cliId: 'qodercli', backendType: 'pty', env: { HOME: tempDir },
            readIsolation: true, wrapperCli: undefined, existingAppServer: undefined,
          }, botOpenId: 'ou_bot', botName: 'AgyBot',
        }));
        getOwnedMock.mockImplementation((id: string) => actualStore.getOwnedSession(id));
        updateSessionMock.mockImplementation((session: any, options: any) => actualStore.updateSession(session, options));
        mutateOwnedMock.mockImplementation((ids: string[], change: any, options: any) =>
          actualStore.mutateOwnedSessionsAtomically(ids, change, options));
        setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));

        await recordTurnOutcome(ds, { turnId: 'late-old-worker-turn', status: 'cancelled' } as any, {
          recoveryHandled: false, isFinalDelivered: () => false, now: () => 1_700_000_000_000,
        });
        ds.session.lastHumanMessageAt = new Date(1_700_000_000_000).toISOString();
        actualStore.updateSession(ds.session);
        expect(ds.session.lastTurn?.turnId).toBe('late-old-worker-turn');

        actualStore.init('cli_agy_pool');
        ds.session = actualStore.getOwnedSession(row.sessionId)!;
        setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
        expect(forkWorker(ds, '', true)).toBe(false);

        actualStore.init('cli_agy_pool');
        const durable = actualStore.getOwnedSession(row.sessionId)!;
        expect(durable.cliSessionId).toBeUndefined();
        expect(durable.antigravitySharedOpening?.conversationId).toBe(previous.antigravitySharedOpening?.conversationId);
        expect({ lastTurn: durable.lastTurn, lastHumanMessageAt: durable.lastHumanMessageAt })
          .toEqual({ lastTurn: undefined, lastHumanMessageAt: undefined });
      } finally {
        clearCodexInstanceBots();
        if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
        else process.env.SESSION_DATA_DIR = previousDataDir;
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('surfaces a process-adopt compensation failure when the old created reservation was reoccupied', async () => {
      const tempDir = mkdtempSync(join(tmpdir(), 'botmux-agy-adopt-rollback-conflict-'));
      const previousDataDir = process.env.SESSION_DATA_DIR;
      const previousSandbox = process.env.BOTMUX_SANDBOX;
      delete process.env.BOTMUX_SANDBOX;
      const actualStore = await vi.importActual<typeof import('../src/services/session-store.js')>(
        '../src/services/session-store.js',
      );
      process.env.SESSION_DATA_DIR = join(tempDir, 'data');
      clearCodexInstanceBots();
      registerCodexInstanceBot({
        larkAppId: 'cli_agy_pool', larkAppSecret: 'secret', cliId: 'antigravity',
        existingAppServer: { serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE, newTopics: 'create' },
      } as any);
      actualStore.init('cli_agy_pool');
      sessionReplyMock.mockReset();
      sessionReplyMock.mockResolvedValue('om_reply');
      initWorkerPool({
        sessionReply: sessionReplyMock, getSessionWorkingDir: () => tempDir,
        getActiveCount: () => 1, closeSession: vi.fn(),
      });
      try {
        const conversationId = '22345678-1234-4234-8234-123456789abc';
        const row = actualStore.createSession('oc_adopt_conflict', 'om_adopt_conflict', 'Adopt conflict', 'group', 'thread', {
          source: 'ordinary-feishu',
        });
        const other = actualStore.createSession('oc_adopt_conflict', 'om_adopt_other', 'Other topic', 'group', 'thread', {
          source: 'ordinary-feishu',
        });
        actualStore.mutateOwnedSessionsAtomically([row.sessionId], rows => {
          const current = rows.get(row.sessionId)!;
          current.antigravitySharedOpening = {
            serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE,
            home: tempDir, cwd: tempDir, title: 'Adopt conflict',
            projectRouteRevision: current.projectRouteRevision,
            phase: 'created', conversationId,
          };
        }, { sharedThreadOpeningWrite: true });
        const ds = {
          session: actualStore.getOwnedSession(row.sessionId)!,
          larkAppId: 'cli_agy_pool', chatId: row.chatId, rootMessageId: row.rootMessageId,
          scope: 'thread', workingDir: tempDir, worker: null, workerPort: null,
          workerToken: null, workerViewToken: null, workerCardViewToken: null,
          workerGeneration: 0, cliReady: false, cliReadyGeneration: 0,
          hasHistory: false, initialStartPending: false, pendingMessages: [],
        } as unknown as DaemonSession;
        ds.session.bytecloudBrokerStrict = true;
        getBotMock.mockImplementation(() => ({
          config: {
            name: 'agy-shared-create', larkAppId: 'cli_agy_pool', larkAppSecret: 'secret',
            cliId: 'antigravity', backendType: 'pty', env: { HOME: tempDir },
            existingAppServer: undefined,
          }, botOpenId: 'ou_bot', botName: 'AgyBot',
        }));
        getOwnedMock.mockImplementation((id: string) => actualStore.getOwnedSession(id));
        updateSessionMock.mockImplementation((session: any, options: any) => actualStore.updateSession(session, options));
        mutateOwnedMock.mockImplementation((ids: string[], change: any, options: any) =>
          actualStore.mutateOwnedSessionsAtomically(ids, change, options));
        const activeSessions = new Map([[activeSessionKey(ds), ds]]);
        setActiveSessionsRegistry(activeSessions);

        let persistCount = 0;
        actualStore.__testOnly_setBeforeRowPersist(sessionId => {
          if (sessionId !== row.sessionId) return;
          persistCount += 1;
          if (persistCount !== 2) return;
          actualStore.__testOnly_setBeforeRowPersist(undefined);
          const claim = actualStore.getOwnedSession(other.sessionId)!;
          claim.cliSessionId = conversationId;
          claim.sharedServer = {
            transport: 'agy-connect', serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE, home: tempDir,
          };
          delete claim.antigravitySharedOpening;
          actualStore.updateSession(claim, {
            antigravitySharedBindingTransition: {
              expectedSharedServer: undefined, expectedCliSessionId: undefined,
              expectedLastTurn: undefined, expectedLastHumanMessageAt: undefined,
            },
          });
        });

        await startAdoptSession({
          source: 'tmux', tmuxTarget: 'fake:0.0', cliPid: 4242,
          sessionId: 'native-process-target', cliId: 'antigravity', cwd: tempDir,
          paneCols: 80, paneRows: 24,
        }, ds, {
          activeSessions, sessionReply: sessionReplyMock, getActiveCount: () => 1, lastRepoScan: undefined,
        } as any, 'cli_agy_pool');

        actualStore.init('cli_agy_pool');
        const durable = actualStore.getOwnedSession(row.sessionId)!;
        expect(durable.cliSessionId).toBe('native-process-target');
        expect(durable.antigravitySharedOpening).toBeUndefined();
        expect(actualStore.getOwnedSession(other.sessionId)?.cliSessionId).toBe(conversationId);
        expect(sessionReplyMock.mock.calls.at(-1)?.[1]).toMatch(/rollback|回滚/);
      } finally {
        actualStore.__testOnly_setBeforeRowPersist(undefined);
        clearCodexInstanceBots();
        if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
        else process.env.SESSION_DATA_DIR = previousDataDir;
        if (previousSandbox === undefined) delete process.env.BOTMUX_SANDBOX;
        else process.env.BOTMUX_SANDBOX = previousSandbox;
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it.each([false, true])('keeps memory and runtime on the durable row when a late old-worker receipt rejects deferred rollback (routeC=%s)', async routeC => {
      const tempDir = mkdtempSync(join(tmpdir(), 'botmux-agy-deferred-receipt-cas-'));
      const previousDataDir = process.env.SESSION_DATA_DIR;
      const actualStore = await vi.importActual<typeof import('../src/services/session-store.js')>(
        '../src/services/session-store.js',
      );
      process.env.SESSION_DATA_DIR = join(tempDir, 'data');
      clearCodexInstanceBots();
      registerCodexInstanceBot({
        larkAppId: 'cli_agy_pool', larkAppSecret: 'secret', cliId: 'antigravity',
        existingAppServer: { serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE, newTopics: 'create' },
      } as any);
      actualStore.init('cli_agy_pool');
      sessionReplyMock.mockReset();
      sessionReplyMock.mockResolvedValue('om_reply');
      forkMock.mockReset();
      forkMock.mockImplementation(() => makeFakeWorker());
      checkWorkerAdmissionMock.mockReset();
      checkWorkerAdmissionMock.mockReturnValue({ allowed: true, pressure: { warnings: [] } });
      initWorkerPool({
        sessionReply: sessionReplyMock, getSessionWorkingDir: () => tempDir,
        getActiveCount: () => 1, closeSession: vi.fn(),
      });
      try {
        const row = actualStore.createSession('oc_deferred_receipt', 'om_deferred_receipt', 'Deferred receipt', 'group', 'thread', {
          source: 'ordinary-feishu',
        });
        actualStore.mutateOwnedSessionsAtomically([row.sessionId], rows => {
          const current = rows.get(row.sessionId)!;
          current.cliId = 'qodercli';
          current.antigravitySharedOpening = {
            serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE,
            home: tempDir, cwd: tempDir, title: 'Deferred receipt',
            projectRouteRevision: current.projectRouteRevision,
            phase: 'created', conversationId: '32345678-1234-4234-8234-123456789abc',
          };
        }, { sharedThreadOpeningWrite: true });
        const targetId = 'target-removed-during-deferral';
        const projectDir = join(tempDir, 'bots', 'cli_agy_pool', 'qoder', 'projects', qoderProjectSlug(tempDir));
        mkdirSync(projectDir, { recursive: true });
        const targetFile = join(projectDir, `${targetId}.jsonl`);
        writeFileSync(targetFile,
          `${JSON.stringify({ type: 'workspace-directories', directories: [tempDir] })}\n`
          + `${JSON.stringify({ type: 'user', cwd: tempDir, message: { role: 'user', content: 'resume' } })}\n`);
        const previousAdoptedFrom = {
          source: 'tmux' as const, tmuxTarget: 'old-a:0.0', cliId: 'qodercli' as const,
          sessionId: 'native-a', cwd: tempDir,
        };
        const ds = {
          session: actualStore.getOwnedSession(row.sessionId)!,
          larkAppId: 'cli_agy_pool', chatId: row.chatId, rootMessageId: row.rootMessageId,
          scope: 'thread', workingDir: tempDir, worker: makeFakeWorker(), workerPort: null,
          workerToken: null, workerViewToken: null, workerCardViewToken: null,
          workerGeneration: 1, cliReady: true, cliReadyGeneration: 1,
          hasHistory: true, initialStartPending: false, pendingMessages: [],
          initConfig: {
            cliId: 'qodercli', readIsolation: true, backendType: 'pty', adoptMode: true, cliSessionId: 'native-a',
          },
        } as unknown as DaemonSession;
        ds.workingDir = join(tempDir, 'old-a-runtime');
        ds.adoptedFrom = previousAdoptedFrom;
        ds.session.adoptedFrom = structuredClone(previousAdoptedFrom);
        ds.confirmedTraeHome = join(tempDir, 'old-confirmed-home');
        ds.persistentReattachUnconfirmedTraeHome = true;
        getBotMock.mockImplementation(() => ({
          config: {
            name: 'agy-shared-create', larkAppId: 'cli_agy_pool', larkAppSecret: 'secret',
            cliId: 'qodercli', backendType: 'pty', env: { HOME: tempDir },
            readIsolation: true, wrapperCli: undefined, existingAppServer: undefined,
          }, botOpenId: 'ou_bot', botName: 'AgyBot',
        }));
        getOwnedMock.mockImplementation((id: string) => actualStore.getOwnedSession(id));
        updateSessionMock.mockImplementation((session: any, options: any) => actualStore.updateSession(session, options));
        mutateOwnedMock.mockImplementation((ids: string[], change: any, options: any) =>
          actualStore.mutateOwnedSessionsAtomically(ids, change, options));
        const activeSessions = new Map([[activeSessionKey(ds), ds]]);
        setActiveSessionsRegistry(activeSessions);
        acquireDeviceIsolationFreeze({
          nonce: 'd'.repeat(32), inventoryGeneration: 'deferred-receipt', leaseIdFactory: () => 'deferred-receipt-lease',
        });

        await startResumeImportSession({
          cliSessionId: targetId, cwd: tempDir, title: 'Deferred native target', lastActivityAt: 1,
        }, ds, {
          activeSessions, sessionReply: sessionReplyMock, getActiveCount: () => 1, lastRepoScan: undefined,
        } as any, 'cli_agy_pool');
        expect(ds.session.pendingSharedResumeImportGeneration).toBeUndefined();
        expect(ds.session.antigravitySharedOpening).toBeUndefined();

        await recordTurnOutcome(ds, { turnId: 'deferred-old-worker-receipt', status: 'cancelled' } as any, {
          recoveryHandled: false, isFinalDelivered: () => false, now: () => 1_700_000_100_000,
        });
        ds.session.lastHumanMessageAt = new Date(1_700_000_100_000).toISOString();
        actualStore.updateSession(ds.session);
        const cDir = join(tempDir, 'route-c');
        let injectionAttempted = false;
        let injectionTurnId: string | undefined;
        if (routeC) {
          actualStore.__testOnly_setBeforeRowPersist(sessionId => {
            if (injectionAttempted || sessionId !== row.sessionId) return;
            injectionAttempted = true;
            actualStore.__testOnly_setBeforeRowPersist(undefined);
            // An independent committed writer advances B to C after
            // importStillCurrent sampled B but before the rollback raw-row CAS.
            const newer = actualStore.getSessionFresh(row.sessionId)!;
            injectionTurnId = newer.lastTurn?.turnId;
            newer.cliSessionId = 'native-c';
            newer.workingDir = cDir;
            delete newer.adoptedFrom;
            actualStore.updateSession(newer);
          });
        }
        rmSync(targetFile, { force: true });
        releaseDeviceIsolationFreeze({ nonce: 'd'.repeat(32), leaseId: 'deferred-receipt-lease' });
        await vi.waitFor(() => expect(sessionReplyMock.mock.calls.length).toBeGreaterThanOrEqual(2));
        if (routeC) {
          expect(injectionAttempted).toBe(true);
          expect(injectionTurnId).toBe('deferred-old-worker-receipt');
          await vi.waitFor(() => expect(actualStore.getOwnedSession(row.sessionId)?.cliSessionId).toBe('native-c'));
        }

        actualStore.init('cli_agy_pool');
        const durableBeforeMetadata = actualStore.getOwnedSession(row.sessionId)!;
        expect(durableBeforeMetadata.cliSessionId).toBe(routeC ? 'native-c' : targetId);
        expect(durableBeforeMetadata.lastTurn?.turnId).toBe('deferred-old-worker-receipt');
        expect(ds.session.lastTurn).toEqual(durableBeforeMetadata.lastTurn);
        expect(ds.session.lastHumanMessageAt).toEqual(durableBeforeMetadata.lastHumanMessageAt);
        expect(ds.session.cliSessionId).toBe(routeC ? 'native-c' : targetId);
        expect(ds.workingDir).toBe(routeC ? cDir : tempDir);
        expect(ds.adoptedFrom).toEqual(routeC ? undefined : previousAdoptedFrom);
        expect(ds.confirmedTraeHome).toBe(routeC ? undefined : join(tempDir, 'old-confirmed-home'));
        expect(ds.persistentReattachUnconfirmedTraeHome).toBe(!routeC);
        expect(ds.initConfig?.adoptMode).toBe(!routeC);
        expect(ds.initConfig?.cliSessionId).toBe(routeC ? 'native-c' : 'native-a');

        ds.session.title = 'Metadata after failed rollback';
        actualStore.updateSession(ds.session);
        actualStore.init('cli_agy_pool');
        const durableAfterMetadata = actualStore.getOwnedSession(row.sessionId)!;
        expect(durableAfterMetadata.lastTurn).toEqual(durableBeforeMetadata.lastTurn);
        expect(durableAfterMetadata.lastHumanMessageAt).toEqual(durableBeforeMetadata.lastHumanMessageAt);
      } finally {
        actualStore.__testOnly_setBeforeRowPersist(undefined);
        resetDeviceIsolationActivationForTest();
        clearCodexInstanceBots();
        if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
        else process.env.SESSION_DATA_DIR = previousDataDir;
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
});
