/**
 * Permanent regression fixture for quota-fallback chain switch semantics when
 * a session has an active/pending shared resume import (`pendingSharedResumeImport`
 * + `pendingSharedResumeImportGeneration` + `pendingSharedResumeImportPrevious`).
 *
 * Verifies:
 *  - On a fresh-CLI switch attempt, `pendingSharedResumeImportPrevious` is cleared
 *    before spawning the new CLI so the abandoned CLI's lineage cannot leak into
 *    the new CLI; if the new CLI fails to launch (returns false, rejects via
 *    `onAdmission('rejected')`, throws, or fails pre-fork persistence), rollback
 *    restores `pendingSharedResumeImportPrevious` and the full import lineage in
 *    both memory and durable session storage.
 *  - When the fresh-CLI switch succeeds, `pendingSharedResumeImportPrevious` is
 *    cleaned up in memory and durable storage so a later callback-less fork on
 *    the new CLI cannot mis-settle the abandoned CLI's snapshot.
 *  - On a same-CLI model switch, `pendingSharedResumeImportPrevious` is preserved
 *    on success and restored from an isolated deep clone if a failing fork
 *    mutates or clears it mid-flight.
 */
import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/types.js';

const killWorkerMock = vi.fn();
const forkWorkerMock = vi.fn((..._args: any[]) => true);
const prepareMock = vi.fn(async (..._args: any[]) => {});
const waitExitMock = vi.fn((worker: any) => new Promise<boolean>(resolve => worker.once('exit', () => resolve(true))));
const destroyPaneMock = vi.fn();
const updateSessionMock = vi.fn((_session: Session) => {});
let activeDs: any;
let persistedSnapshots: Session[] = [];

vi.mock('../src/core/worker-pool.js', () => ({
  killWorker: (ds: any) => {
    killWorkerMock(ds);
    const worker = ds.worker;
    ds.worker = null;
    queueMicrotask(() => worker?.emit('exit', 0));
  },
  forkWorker: (...args: any[]) => forkWorkerMock(...args),
  prepareFailedTurnRecoveryIdentity: (...args: any[]) => prepareMock(...args),
  destroyLivePaneBeforeRestart: (...args: any[]) => destroyPaneMock(...args),
  findActiveBySessionId: () => activeDs,
  isSessionRestartInFlight: () => false,
  isSessionTransferring: () => false,
  WORKER_SIGKILL_BACKSTOP_MS: 7_000,
  waitForWorkerExit: (worker: any) => waitExitMock(worker),
  ensureCliEnv: () => {},
  closeSessionForBackgroundCleanup: () => {},
  sendWorkerInput: () => false,
  getActiveSessionsRegistry: () => undefined,
  setActiveSessionIfActive: () => false,
}));

vi.mock('../src/core/session-manager.js', () => ({
  buildNewTopicCliInput: (prompt: string, _sid: string, cliId: string) => ({
    content: `<opening ${cliId}>${prompt}`,
  }),
  buildFollowUpCliInput: (prompt: string) => ({
    content: `<follow-up>${prompt}`,
  }),
  persistStreamCardState: () => {},
  rememberLastCliInput: (ds: any, userPrompt: string, input: any, turnId: string) => {
    ds.lastUserPrompt = userPrompt;
    ds.lastCliInput = input.content;
    ds.lastCliInputTurnId = turnId;
    ds.session.lastUserPrompt = userPrompt;
    ds.session.lastCliInput = input.content;
    ds.session.lastCliInputTurnId = turnId;
  },
}));

vi.mock('../src/services/session-store.js', () => ({
  updateSession: (session: Session) => {
    updateSessionMock(session);
    persistedSnapshots.push(structuredClone(session));
  },
}));

vi.mock('../src/services/transcript-resolver.js', () => ({
  resolveSessionTranscriptPath: () => null,
}));

vi.mock('../src/core/session-mutation-guard.js', () => ({
  hasProtectedSessionMutationOwnership: () => false,
}));

vi.mock('../src/im/lark/event-dispatcher.js', () => ({
  canTalk: () => true,
  canOperate: () => true,
}));

import { registerBot } from '../src/bot-registry.js';
import { startQuotaFallbackChainSwitch } from '../src/core/quota-fallback-chain-switch.js';

const APP = 'cli_resume_import_fallback';
const TURN = 'om_resume_import_turn';
const HUMAN = 'ou_human';
const OWNER = 'ou_owner';

type PreviousImportSnapshot = NonNullable<Session['pendingSharedResumeImportPrevious']>;

function makePreviousImportSnapshot(): PreviousImportSnapshot {
  return {
    workingDir: '/workspace/original-repo',
    cliSessionId: 'claude-native-previous',
    title: 'Original topic',
    projectRouteRevision: 6,
    projectImportSource: 'bind',
    pendingSharedResumeImport: 'claude-native-earlier',
    pendingSharedResumeImportGeneration: 5,
    pendingForkSession: false,
    projectImportPending: false,
    hasHistory: true,
  };
}

function fakeWorker(): any {
  const worker = new EventEmitter() as any;
  worker.killed = false;
  worker.exitCode = null;
  worker.signalCode = null;
  return worker;
}

function makeDs(
  overrides: Record<string, any> = {},
  sessionOverrides: Partial<Session> = {},
): any {
  const worker = fakeWorker();
  const previousSnapshot = makePreviousImportSnapshot();
  return {
    larkAppId: APP,
    chatId: 'oc_chat',
    chatType: 'group',
    scope: 'thread',
    workingDir: '/workspace/imported-repo',
    worker,
    workerGeneration: 7,
    hasHistory: true,
    lastCliInputTurnId: TURN,
    lastUserPrompt: '继续排查构建失败的原因',
    activeInteractiveTurn: {
      turnId: TURN,
      caller: { requestUserOpenId: HUMAN, requestLarkAppId: APP, senderType: 'user' },
      userPrompt: '继续排查构建失败的原因',
    },
    session: {
      sessionId: 'sess-resume-import-fallback',
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      status: 'active',
      ownerOpenId: OWNER,
      title: 'Imported topic',
      workingDir: '/workspace/imported-repo',
      cliId: 'claude-code',
      model: 'claude-opus-5-5',
      cliSessionId: 'claude-native-import',
      workerGeneration: 7,
      agentFrozen: true,
      projectRouteRevision: 7,
      projectImportSource: 'resume_import',
      pendingSharedResumeImport: 'claude-native-import',
      pendingSharedResumeImportGeneration: 7,
      pendingSharedResumeImportPrevious: previousSnapshot,
      replyTargets: {
        [TURN]: {
          rootMessageId: 'om_root',
          senderOpenId: HUMAN,
          participants: [{ openId: HUMAN, isBot: false }],
          updatedAt: '2026-12-07T00:00:00.000Z',
        },
      },
      ...sessionOverrides,
    },
    ...overrides,
  };
}

function makeTrigger(ds: any, kind: 'usage' | 'rate' = 'rate') {
  const reply = vi.fn(async (_text: string) => 'om_notice');
  const fallThrough = vi.fn();
  return {
    reply,
    fallThrough,
    args: {
      kind,
      transient: false,
      sourceTurnId: TURN,
      worker: ds.worker,
      reply,
      fallThrough,
    },
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 12; i++) {
    await new Promise(resolve => setTimeout(resolve, 0));
  }
}

function registerChainBot(steps: Array<{ cliId: string; model?: string }>): void {
  registerBot({
    larkAppId: APP,
    larkAppSecret: 'secret',
    cliId: 'claude-code',
    model: 'claude-opus-5-5',
    allowedUsers: [OWNER],
    env: { ANTHROPIC_BASE_URL: 'https://relay.example' },
    quotaFallbackChain: {
      enabled: true,
      kinds: ['usage', 'rate'],
      steps,
    },
  } as any);
}

function expectRestoredImportLineage(ds: any, expectedPrevious: PreviousImportSnapshot): void {
  expect(ds.session.cliId).toBe('claude-code');
  expect(ds.session.model).toBe('claude-opus-5-5');
  expect(ds.session.cliSessionId).toBe('claude-native-import');
  expect(ds.session.workingDir).toBe('/workspace/imported-repo');
  expect(ds.session.projectImportSource).toBe('resume_import');
  expect(ds.session.projectRouteRevision).toBe(7);
  expect(ds.session.pendingSharedResumeImport).toBe('claude-native-import');
  expect(ds.session.pendingSharedResumeImportGeneration).toBe(7);
  expect(ds.session.pendingSharedResumeImportPrevious).toEqual(expectedPrevious);
  expect(ds.session.quotaFallback).toBeUndefined();
  expect(ds.session.cliLaunchSnapshot).toBeUndefined();
  expect(ds.session.failedTurnRecovery).toBeUndefined();
  expect(ds.hasHistory).toBe(true);

  const persisted = persistedSnapshots.at(-1);
  expect(persisted).toBeDefined();
  expect(persisted!.cliId).toBe('claude-code');
  expect(persisted!.cliSessionId).toBe('claude-native-import');
  expect(persisted!.workingDir).toBe('/workspace/imported-repo');
  expect(persisted!.projectImportSource).toBe('resume_import');
  expect(persisted!.projectRouteRevision).toBe(7);
  expect(persisted!.pendingSharedResumeImport).toBe('claude-native-import');
  expect(persisted!.pendingSharedResumeImportGeneration).toBe(7);
  expect(persisted!.pendingSharedResumeImportPrevious).toEqual(expectedPrevious);
  expect(persisted!.quotaFallback).toBeUndefined();
  expect(persisted!.cliLaunchSnapshot).toBeUndefined();
}

describe('quota-fallback shared resume import rollback and cleanup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    persistedSnapshots = [];
    forkWorkerMock.mockImplementation(() => true);
    prepareMock.mockImplementation(async () => {});
    destroyPaneMock.mockImplementation(() => {});
    updateSessionMock.mockImplementation(() => {});
    waitExitMock.mockImplementation(
      (worker: any) => new Promise<boolean>(resolve => worker.once('exit', () => resolve(true))),
    );
    registerChainBot([
      { cliId: 'traex', model: 'GPT-6.1-Sol' },
      { cliId: 'traex', model: 'DeepSeek-V4.1-Flash' },
    ]);
  });

  it('clears pendingSharedResumeImportPrevious during fresh-CLI spawn and restores it when forkWorker returns false', async () => {
    const expectedPrevious = makePreviousImportSnapshot();
    const ds = makeDs();
    activeDs = ds;

    let observedAtFork: Partial<Session> | undefined;
    forkWorkerMock.mockImplementationOnce((forkedDs: any) => {
      observedAtFork = {
        cliSessionId: forkedDs.session.cliSessionId,
        pendingSharedResumeImport: forkedDs.session.pendingSharedResumeImport,
        pendingSharedResumeImportGeneration: forkedDs.session.pendingSharedResumeImportGeneration,
        pendingSharedResumeImportPrevious: forkedDs.session.pendingSharedResumeImportPrevious,
        quotaFallback: structuredClone(forkedDs.session.quotaFallback),
      };
      return false;
    });

    const { reply, fallThrough, args } = makeTrigger(ds);
    expect(startQuotaFallbackChainSwitch(ds, args)).toBe(true);
    await settle();

    expect(killWorkerMock).toHaveBeenCalledTimes(1);
    expect(destroyPaneMock).toHaveBeenCalledTimes(1);
    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
    // During the fresh-CLI launch attempt, the abandoned CLI's import lineage must be cleared.
    expect(observedAtFork).toEqual({
      cliSessionId: undefined,
      pendingSharedResumeImport: undefined,
      pendingSharedResumeImportGeneration: undefined,
      pendingSharedResumeImportPrevious: undefined,
      quotaFallback: { step: 1, cliId: 'traex', model: 'GPT-6.1-Sol' },
    });
    // The pre-fork durable write cleared the snapshot; rollback must re-persist it.
    expect(persistedSnapshots.length).toBeGreaterThanOrEqual(3);
    expect(persistedSnapshots.at(-2)!.pendingSharedResumeImportPrevious).toBeUndefined();

    expectRestoredImportLineage(ds, expectedPrevious);
    expect(fallThrough).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledTimes(1);
    expect(reply.mock.calls[0]![0]).toMatch(new RegExp(`^<at id=${OWNER}></at> `));
  });

  it('restores pendingSharedResumeImportPrevious when fresh-CLI forkWorker rejects via onAdmission', async () => {
    const expectedPrevious = makePreviousImportSnapshot();
    const ds = makeDs();
    activeDs = ds;

    forkWorkerMock.mockImplementationOnce((_ds: any, _input: any, _resume: any, opts: any) => {
      opts?.onAdmission?.('rejected');
      // Return true despite rejected admission to prove the admission gate triggers rollback.
      return true;
    });

    const { reply, fallThrough, args } = makeTrigger(ds, 'usage');
    expect(startQuotaFallbackChainSwitch(ds, args)).toBe(true);
    await settle();

    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
    expectRestoredImportLineage(ds, expectedPrevious);
    expect(fallThrough).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledTimes(1);
    expect(reply.mock.calls[0]![0]).toMatch(new RegExp(`^<at id=${OWNER}></at> `));
  });

  it('restores pendingSharedResumeImportPrevious when fresh-CLI forkWorker throws', async () => {
    const expectedPrevious = makePreviousImportSnapshot();
    const deliveredPromptCatalog: Session['deliveredPromptCatalog'] = {
      cliId: 'claude-code', cliSessionId: 'claude-native-import',
      skillCatalogFingerprint: 'skill-delivered', wikiIndexFingerprint: 'wiki-delivered',
    };
    const ds = makeDs({}, { deliveredPromptCatalog });
    activeDs = ds;

    forkWorkerMock.mockImplementationOnce(() => {
      throw new Error('spawn ENOENT');
    });

    const { reply, fallThrough, args } = makeTrigger(ds);
    expect(startQuotaFallbackChainSwitch(ds, args)).toBe(true);
    await settle();

    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
    expectRestoredImportLineage(ds, expectedPrevious);
    expect(ds.session.deliveredPromptCatalog).toEqual(deliveredPromptCatalog);
    expect(persistedSnapshots.at(-1)?.deliveredPromptCatalog).toEqual(deliveredPromptCatalog);
    expect(fallThrough).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledTimes(1);
    expect(reply.mock.calls[0]![0]).toMatch(new RegExp(`^<at id=${OWNER}></at> `));
  });

  it('restores pendingSharedResumeImportPrevious when pre-fork persistence throws after applyFreshCliLaunch', async () => {
    const expectedPrevious = makePreviousImportSnapshot();
    const ds = makeDs();
    activeDs = ds;

    let persistCalls = 0;
    updateSessionMock.mockImplementation(() => {
      persistCalls += 1;
      // Call 1: routing preparation; Call 2: post-applyFreshCliLaunch write; Call 3: rollback write.
      if (persistCalls === 2) throw new Error('disk_full');
    });

    const { reply, fallThrough, args } = makeTrigger(ds);
    expect(startQuotaFallbackChainSwitch(ds, args)).toBe(true);
    await settle();

    expect(forkWorkerMock).not.toHaveBeenCalled();
    expectRestoredImportLineage(ds, expectedPrevious);
    expect(fallThrough).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledTimes(1);
  });

  it('drops pendingSharedResumeImportPrevious in memory and storage when fresh-CLI launch succeeds', async () => {
    const ds = makeDs();
    activeDs = ds;

    const { reply, fallThrough, args } = makeTrigger(ds);
    expect(startQuotaFallbackChainSwitch(ds, args)).toBe(true);
    await settle();

    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
    const [, , forkResumeOpts] = forkWorkerMock.mock.calls[0]!;
    expect(forkResumeOpts).toMatchObject({ resume: false });

    expect(ds.session.quotaFallback).toEqual({ step: 1, cliId: 'traex', model: 'GPT-6.1-Sol' });
    expect(ds.session.cliLaunchSnapshot).toMatchObject({ state: 'pending', cliId: 'traex', model: 'GPT-6.1-Sol' });
    expect(ds.session.cliSessionId).toBeUndefined();
    expect(ds.session.pendingSharedResumeImport).toBeUndefined();
    expect(ds.session.pendingSharedResumeImportGeneration).toBeUndefined();
    expect(ds.session.pendingSharedResumeImportPrevious).toBeUndefined();
    expect(ds.hasHistory).toBe(false);

    const persisted = persistedSnapshots.at(-1);
    expect(persisted).toBeDefined();
    expect(persisted!.pendingSharedResumeImport).toBeUndefined();
    expect(persisted!.pendingSharedResumeImportGeneration).toBeUndefined();
    expect(persisted!.pendingSharedResumeImportPrevious).toBeUndefined();
    expect(persisted!.cliSessionId).toBeUndefined();
    expect(persisted!.quotaFallback).toEqual({ step: 1, cliId: 'traex', model: 'GPT-6.1-Sol' });

    expect(fallThrough).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledTimes(1);
    expect(reply.mock.calls[0]![0]).toContain('TRAE · GPT-6.1-Sol');
  });

  it('preserves pendingSharedResumeImportPrevious across a successful same-CLI model switch', async () => {
    registerChainBot([{ cliId: 'claude-code', model: 'claude-sonnet-5-5' }]);
    const expectedPrevious = makePreviousImportSnapshot();
    const ds = makeDs();
    activeDs = ds;

    const { reply, fallThrough, args } = makeTrigger(ds, 'usage');
    expect(startQuotaFallbackChainSwitch(ds, args)).toBe(true);
    await settle();

    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
    const [, , forkResumeOpts] = forkWorkerMock.mock.calls[0]!;
    expect(forkResumeOpts).toMatchObject({ resume: true });

    expect(ds.session.quotaFallback).toEqual({ step: 1, cliId: 'claude-code', model: 'claude-sonnet-5-5' });
    expect(ds.session.cliSessionId).toBe('claude-native-import');
    expect(ds.session.workingDir).toBe('/workspace/imported-repo');
    expect(ds.session.projectImportSource).toBe('resume_import');
    expect(ds.session.projectRouteRevision).toBe(7);
    expect(ds.session.pendingSharedResumeImport).toBe('claude-native-import');
    expect(ds.session.pendingSharedResumeImportGeneration).toBe(7);
    expect(ds.session.pendingSharedResumeImportPrevious).toEqual(expectedPrevious);
    expect(ds.hasHistory).toBe(true);

    const persisted = persistedSnapshots.at(-1);
    expect(persisted!.pendingSharedResumeImportPrevious).toEqual(expectedPrevious);
    expect(fallThrough).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledTimes(1);
  });

  it('restores an uncorrupted deep clone of pendingSharedResumeImportPrevious when a failing same-CLI fork mutates it', async () => {
    registerChainBot([{ cliId: 'claude-code', model: 'claude-sonnet-5-5' }]);
    const expectedPrevious = makePreviousImportSnapshot();
    const ds = makeDs();
    activeDs = ds;

    forkWorkerMock.mockImplementationOnce((forkedDs: any) => {
      if (forkedDs.session.pendingSharedResumeImportPrevious) {
        forkedDs.session.pendingSharedResumeImportPrevious.workingDir = '/corrupted/repo';
        forkedDs.session.pendingSharedResumeImportPrevious.title = 'Corrupted';
      }
      forkedDs.session.pendingSharedResumeImportPrevious = undefined;
      forkedDs.session.pendingSharedResumeImport = undefined;
      return false;
    });

    const { reply, fallThrough, args } = makeTrigger(ds, 'usage');
    expect(startQuotaFallbackChainSwitch(ds, args)).toBe(true);
    await settle();

    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
    expectRestoredImportLineage(ds, expectedPrevious);
    expect(fallThrough).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledTimes(1);
  });

  it('carries restored pendingSharedResumeImportPrevious across a failed switch and drops it when a later switch succeeds', async () => {
    const expectedPrevious = makePreviousImportSnapshot();
    const ds = makeDs();
    activeDs = ds;

    forkWorkerMock.mockImplementationOnce(() => false);
    const first = makeTrigger(ds, 'usage');
    expect(startQuotaFallbackChainSwitch(ds, first.args)).toBe(true);
    await settle();

    expectRestoredImportLineage(ds, expectedPrevious);
    expect(ds.quotaFallbackChainSwitching).toBe(false);

    // The previous CLI resumes on a new worker and hits quota again; now the fallback CLI starts cleanly.
    ds.worker = fakeWorker();
    const second = makeTrigger(ds, 'usage');
    expect(startQuotaFallbackChainSwitch(ds, second.args)).toBe(true);
    await settle();

    expect(forkWorkerMock).toHaveBeenCalledTimes(2);
    expect(ds.session.quotaFallback).toEqual({ step: 1, cliId: 'traex', model: 'GPT-6.1-Sol' });
    expect(ds.session.cliSessionId).toBeUndefined();
    expect(ds.session.pendingSharedResumeImport).toBeUndefined();
    expect(ds.session.pendingSharedResumeImportGeneration).toBeUndefined();
    expect(ds.session.pendingSharedResumeImportPrevious).toBeUndefined();
    expect(persistedSnapshots.at(-1)!.pendingSharedResumeImportPrevious).toBeUndefined();
  });
});
