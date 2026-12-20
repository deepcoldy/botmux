import './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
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

vi.mock('../src/core/shared-antigravity-opening.js', () => ({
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

import {
  forkWorker,
  initWorkerPool,
  setActiveSessionsRegistry,
} from '../src/core/worker-pool.js';
import { DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE } from '../src/core/existing-app-server.js';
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
});
