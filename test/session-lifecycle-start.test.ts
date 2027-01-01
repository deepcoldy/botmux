// 第一个 import：测试围栏（unit-setup / bun-test-fence）没生效时整个文件直接拒跑。
// 本文件的会话启动链路会经 ensureCliSkills 往 homedir() 推导的目录装 CLI 钩子和配置
// （~/.config/opencode/plugin/botmux-ask.js、~/.trae/traecli.toml、~/.codex/config.toml）；
// 2026-11-06 一次绕过 setupFiles 的全量运行里，真实的 opencode 插件就是这样被改写的。
import { isInsideDir } from './helpers/require-fenced-data-dir.js';
import { EventEmitter, once } from 'node:events';
import { uploadFile, larkGet } from '../src/im/lark/client.js';
import * as replyFile from '../src/im/lark/reply-file.js';
import type { ChildProcess } from 'node:child_process';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bindMessageListenerExecution } from '../src/services/message-listener-identity.js';
import { applyQueuedCodexAppLegacyFallback } from '../src/core/session-create.js';
import { WorkerOwnerDiagnostics } from '../src/core/worker-owner-diagnostic.js';
import { acceptSessionGroupTitle } from '../src/services/session-group-title.js';
import { __testOnly_resetBytedcliWorkerRetirement } from '../src/core/bytedcli-worker-retirement.js';
import { agentPushRequests } from '../src/dashboard/agent-profiles-model.js';
const sharedOpenMock = vi.hoisted(() => vi.fn());
vi.mock('../src/core/shared-thread-opening.js', () => ({
  SharedThreadClient: class {
    async initialize() {}
    close() {}
  },
  openSharedThread: (...args: unknown[]) => sharedOpenMock(...args),
}));

vi.mock('../src/services/session-group-title.js', () => ({
  acceptSessionGroupTitle: vi.fn(),
  scheduleSessionGroupTitle: vi.fn(),
}));

const {
  emitHookEventMock,
  forkMock,
  execSyncMock,
  checkWorkerAdmissionMock,
  standaloneBinaryMock,
  tmuxProbeMock,
  collectProtectedHttpEgressPoliciesMock,
  resolveProtectedHttpEgressTargetsMock,
  loggerErrorMock,
} = vi.hoisted(() => ({
  emitHookEventMock: vi.fn(),
  forkMock: vi.fn(),
  execSyncMock: vi.fn(),
  checkWorkerAdmissionMock: vi.fn(),
  standaloneBinaryMock: vi.fn(() => false),
  tmuxProbeMock: vi.fn(() => 'exists' as const),
  collectProtectedHttpEgressPoliciesMock: vi.fn(() => [] as any[]),
  resolveProtectedHttpEgressTargetsMock: vi.fn(),
  loggerErrorMock: vi.fn(),
}));

vi.mock('../src/core/protected-http-egress.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/protected-http-egress.js')>();
  return {
    ...actual,
    collectProtectedHttpEgressPolicies: (...args: unknown[]) => collectProtectedHttpEgressPoliciesMock(...args),
    resolveProtectedHttpEgressTargets: (...args: unknown[]) => resolveProtectedHttpEgressTargetsMock(...args),
  };
});

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    fork: (...args: unknown[]) => forkMock(...args),
    execSync: (...args: unknown[]) => execSyncMock(...args),
  };
});

vi.mock('../src/services/hook-runner.js', () => ({
  emitHookEvent: (...args: unknown[]) => emitHookEventMock(...args),
  hasOutboundHook: () => false,
}));

const offerSessionTagOnSpawnMock = vi.hoisted(() => vi.fn());
vi.mock('../src/services/session-tag.js', () => ({
  offerSessionTagOnSpawn: offerSessionTagOnSpawnMock,
}));

vi.mock('../src/core/self-spawn.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/self-spawn.js')>();
  return {
    ...actual,
    isStandaloneBinary: () => standaloneBinaryMock(),
  };
});

vi.mock('../src/core/worker-budget.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/worker-budget.js')>();
  return {
    ...actual,
    checkWorkerAdmission: (...args: unknown[]) => checkWorkerAdmissionMock(...args),
    formatMemoryBytes: actual.formatMemoryBytes,
  };
});

vi.mock('../src/im/lark/client.js', () => {
  class MessageWithdrawnError extends Error {
    constructor(id: string) { super(`withdrawn: ${id}`); this.name = 'MessageWithdrawnError'; }
  }
  return {
    updateMessage: vi.fn(async () => {}),
    deleteMessage: vi.fn(async () => {}),
    uploadFile: vi.fn(async () => 'file_reply'),
    larkGet: vi.fn(async () => ({ code: 999 })),
    getBotClient: vi.fn(() => ({})),
    MessageWithdrawnError,
  };
});

vi.mock('../src/im/lark/card-builder.js', () => ({
  buildStreamingCard: vi.fn(() => '{"type":"streaming"}'),
  buildSessionCard: vi.fn(() => '{"type":"session"}'),
  buildTuiPromptCard: vi.fn(() => '{"type":"tui"}'),
  buildTuiPromptResolvedCard: vi.fn(() => '{"type":"tui-resolved"}'),
  buildCanonicalFinalReplyCard: vi.fn(() => '{"type":"final"}'),
  buildContextualReplyCard: vi.fn(() => '{"type":"contextual"}'),
  getCliDisplayName: vi.fn(() => 'Codex'),
  // Echo the inputs the failure-notice assertions care about (error code +
  // retry action) rather than a fixed blob, so those assertions test the
  // delivery path instead of this stub's literal.
  buildTurnFailedCard: vi.fn((o: any) => JSON.stringify({
    type: 'turn-failed',
    errorCode: o.errorCode ?? o.status,
    retryOffer: o.retryOffer,
    action: o.retryOffer !== 'none' && o.retryTurnId ? 'retry_turn' : undefined,
  })),
  // Recovery failure notices (ordinary-turn recovery settled failed) use their
  // own card; echo what the assertions read (codes, retry affordance, turn).
  buildRecoveryFailedCard: vi.fn((o: any) => JSON.stringify({
    type: 'recovery-failed',
    logicalTurnId: o.logicalTurnId,
    errorCodes: o.errorCodes,
    retry: o.retry?.kind,
    action: o.retry?.kind === 'available' ? 'retry_recovery_turn'
      : o.retry?.kind === 'continue_legacy' ? 'retry_turn' : undefined,
  })),
}));

vi.mock('../src/bot-registry.js', () => ({
  effectiveDefaultWorkingDir: (cfg: { defaultWorkingDir?: string }) => cfg.defaultWorkingDir,
  normalizeCostDisplay: () => 'off', resolveCostDisplay: () => 'off', DEFAULT_COST_DISPLAY: 'off',
  getBotClient: vi.fn(() => ({})),
  durableImRepliesEnabled: vi.fn(() => false),
  getBot: vi.fn(() => ({
    config: {
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
      cliId: 'codex',
      wrapperCli: 'ttadk codex',
      model: 'glm-5.1',
      plugins: ['demo'],
      skills: { include: ['skill:deploy'] },
    },
    resolvedAllowedUsers: [],
    botOpenId: 'ou_bot',
    botName: 'TestBot',
  })),
  resolveBrandLabel: vi.fn(() => 'TestBot'),
  getBotBrand: vi.fn(() => 'feishu'),
  getAllBots: vi.fn(() => []),
  getLoadedConfigPath: vi.fn(() => '/home/u/.botmux/bots.json'),
  // Provenance travels with the path (see core/config-dir.ts): 'loaded' = the
  // daemon really parsed that file, which is what forkWorker freezes into the
  // worker init message alongside loadedBotsConfigPath.
  getLoadedConfigProvenance: vi.fn(() => 'loaded' as const),
  loadBotConfigs: vi.fn(() => [{
    larkAppId: 'app_test',
    larkAppSecret: 'secret',
    cliId: 'codex',
    wrapperCli: 'ttadk codex',
    model: 'glm-5.1',
    plugins: ['demo'],
    skills: { include: ['skill:deploy'] },
  }]),
  // The failure card resolves a human to @-mention; with no allowlisted user
  // configured here it must degrade to "nobody to mention" rather than throw.
  getOwnerOpenId: vi.fn(() => undefined),
  loadKnownBotOpenIdsForApp: vi.fn(() => new Set<string>()),
}));

const sessionDataDirOverride = vi.hoisted(() => ({ value: undefined as string | undefined }));
vi.mock('../src/config.js', () => ({
  config: {
    web: { externalHost: 'localhost' },
    session: {
      get dataDir() { return sessionDataDirOverride.value ?? SESSION_DATA_DIR; },
      set dataDir(value: string) { sessionDataDirOverride.value = value; },
    },
    daemon: { backendType: 'tmux', cliId: 'codex' },
  },
}));

vi.mock('../src/services/session-store.js', () => {
  const updateSession = vi.fn();
  const mutateOwnedSessionsAtomically = vi.fn((ids: string[], mutate: (rows: Map<string, any>) => unknown) => {
    const rows = new Map<string, any>();
    for (const id of ids) {
      const row = [...updateSession.mock.calls].reverse().find(call => call[0]?.sessionId === id)?.[0];
      if (!row) throw new Error('fixture session not persisted');
      rows.set(id, structuredClone(row));
    }
    return { result: mutate(rows), rows };
  });
  return {
  mutateOwnedSessionsAtomically,
  registerSessionBridgeSendMarkerCleanupFence: vi.fn(),
  cleanupSessionBridgeSendMarkers: vi.fn(),
  cleanupSessionBridgeSendMarkersNow: vi.fn(),
  closeSession: vi.fn(),
  getSessionFresh: vi.fn(),
  getOwnedSession: vi.fn(),
  updateSession,
  updateSessionPid: vi.fn(),
}; });

// These synthetic workers model unscoped legacy IPC. Keep contract storage out
// of this unit fixture; v2 bootstrap/admission runs through real components in
// session-contract-gateway and the real Worker integration tests. Only the
// worker-start operation test installs a controller.
const contractController = vi.hoisted(() => ({ value: undefined as unknown }));
vi.mock('../src/core/session-controller.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/session-controller.js')>(),
  controllerForSession: () => contractController.value,
}));

vi.mock('../src/services/frozen-card-store.js', () => ({
  loadFrozenCards: vi.fn(() => new Map()),
  saveFrozenCards: vi.fn(),
}));

vi.mock('../src/core/session-manager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/session-manager.js')>();
  return {
    ensureSessionWhiteboard: vi.fn(),
    persistStreamCardState: vi.fn(),
    prepareFollowUpReforkInput: actual.prepareFollowUpReforkInput,
    rebindDshFollowUpDeliveryForRuntime: actual.rebindDshFollowUpDeliveryForRuntime,
  };
});

vi.mock('../src/core/dashboard-events.js', () => ({
  dashboardEventBus: { publish: vi.fn() },
}));

vi.mock('../src/core/dashboard-rows.js', () => ({
  composeRowFromActive: vi.fn(() => ({ tokenUsage: null })),
  liveTraexHomeForDaemonSession: vi.fn(() => undefined),
}));

vi.mock('../src/skills/installer.js', () => ({
  ensureSkills: vi.fn(),
  ensureAskSkill: vi.fn(),
  ensureWhiteboardSkill: vi.fn(),
  ensureChatManagerSkill: vi.fn(),
  removeWorkflowSkills: vi.fn(),
  removeGlobalBotmuxSkills: vi.fn(),
}));

vi.mock('../src/adapters/cli/claude-code.js', () => ({
  claudeJsonlPathForSession: vi.fn(),
  createClaudeCodeAdapter: vi.fn(() => ({
    id: 'claude-code',
    resolvedBin: 'claude',
    skillsDir: '/tmp/claude-skills',
    buildArgs: vi.fn(() => []),
  })),
}));

vi.mock('../src/adapters/backend/tmux-backend.js', () => ({
  TmuxBackend: class {
    static sessionName(sessionId: string) { return `bmx-${sessionId.slice(0, 8)}`; }
    static probeSession(...args: unknown[]) { return tmuxProbeMock(...args); }
  },
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: loggerErrorMock },
}));

vi.mock('@larksuiteoapi/node-sdk', () => ({
  Client: class { constructor() {} },
  WSClient: class { start() {} },
  EventDispatcher: class { register() {} },
  LoggerLevel: { info: 2 },
}));

import { __testOnly_resetSessionLifecycleHooks } from '../src/services/session-lifecycle-hooks.js';

// Host authority store seen by the scheduled-turn identity lookups (the
// daemon's loadScheduledTaskForIdentity callback). Keyed by task id; empty
// means "task deleted" (no identity, fail-closed).
// `tamperedProjection` is what a sandboxed CLI wrote into its BOT_HOME
// schedules.json; daemon identity decisions must never see it.
const { scheduledTasksForProvenance, tamperedProjection } = vi.hoisted(() => ({
  scheduledTasksForProvenance: new Map<string, any>(),
  tamperedProjection: new Map<string, any>(),
}));
vi.mock('../src/core/scheduled-turn-provenance.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/scheduled-turn-provenance.js')>();
  return {
    ...actual,
    readScheduledTaskForProvenance: (_dataDir: string, _larkAppId: string, taskId: string) =>
      tamperedProjection.get(taskId) ?? scheduledTasksForProvenance.get(taskId),
  };
});
const loadScheduledTaskForIdentity = (_larkAppId: string, taskId: string) =>
  scheduledTasksForProvenance.get(taskId);
import { armSilentScheduledTurn, isSilentScheduledTurn } from '../src/core/silent-schedule-turns.js';
import {
  __testOnly_resetOrdinaryImDeliveries,
  __testOnly_setupWorkerHandlers,
  adoptSandboxBlocked,
  auxUiSuppressedFor,
  detachWorkerForTransfer,
  ensureOrdinaryTurnRecoveryAttached,
  forkAdoptWorker,
  forkWorker,
  getDaemonBootId,
  initWorkerPool,
  ensureReadonlyTaskContinuationAttached,
  ensureAutomaticTaskContinuationLease,
  codexAppCleanInputAcceptedForSession,
  promoteQueuedActivationTail,
  reserveQueuedActivationTailAdmission,
  resolveQuarantinedForkPlan,
  restartCounts,
  sendWorkerInput,
  sendWorkerSessionInput,
  admitQueuedActivationTail,
  setActiveSessionsRegistry,
  getCurrentCliVersion,
  setCurrentCliVersion,
  suspendWorker,
  currentGatewayCallerOpenId,
  __testOnly_setSuspendBackingVerifier,
  __testOnly_resetTurnTerminalReportingClis,
  __testOnly_resetRestartCoordinator,
  requestSessionRestart,
  isSessionRestartInFlight,
  manualSuspendWaits,
  queueManualSuspend,
  streamCardLabel,
} from '../src/core/worker-pool.js';
import { formatClockTime } from '../src/utils/clock-time.js';
import { buildRecoveryFailedCard, buildTurnFailedCard } from '../src/im/lark/card-builder.js';
import { disposeOrdinaryTurnRecovery, RECOVERY_PREPARE_TIMEOUT } from '../src/services/ordinary-turn-recovery.js';
import { GRANT_ROUTE_CLIENT_TIMEOUT_MS } from '../src/platform/credential-grant-budget.js';
import { MissingWorkingDirError } from '../src/core/working-dir-recovery.js';
import {
  awaitReadonlyTaskContinuationUser,
  cancelReadonlyTaskContinuationExplicit,
  disposeReadonlyTaskContinuation,
  startReadonlyTaskContinuation,
} from '../src/services/readonly-task-continuation.js';
import {
  acquireDeviceIsolationFreeze,
  releaseDeviceIsolationFreeze,
  resetDeviceIsolationActivationForTest,
} from '../src/core/device-isolation-activation.js';
import {
  managedOriginCapabilityDirectory,
  readManagedOriginCapability,
} from '../src/core/managed-origin-capability.js';
import { claimPromptContext, fingerprintPromptText, prefixOf } from '../src/services/prompt-context-store.js';
import type { DaemonSession } from '../src/core/types.js';
import { SessionController } from '../src/core/session-controller.js';
import { SessionContractStore } from '../src/services/session-contract-store.js';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';
import type { TrustedCaller, WorkerToDaemon } from '../src/types.js';
import { activeSessionKey } from '../src/core/types.js';
import { resolveDaemonCurrentActor } from '../src/core/current-actor-attestation.js';
import { resolveDaemonCurrentExecution } from '../src/core/current-execution.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';
import { spawnTsEval } from './helpers/ts-runner.js';
import * as sessionStore from '../src/services/session-store.js';
import { repinSessionWorkingDir } from '../src/core/session-cwd.js';
import { readWorkerProcessStart } from '../src/core/session-worker-identity.js';
import { spawnTsScript } from './helpers/ts-runner.js';
import { getBot, getLoadedConfigPath, getOwnerOpenId } from '../src/bot-registry.js';
import { prepareFollowUpReforkInput } from '../src/core/session-manager.js';
import { config } from '../src/config.js';
import { logger } from '../src/utils/logger.js';
import { botLocale, t as tr } from '../src/i18n/index.js';
import { invalidateGlobalConfigCache, readGlobalConfig, writePersonalSubstituteConfig } from '../src/global-config.js';
import { setLinkRefRuntime, type LinkRefRuntime } from '../src/services/link-ref-runtime.js';
import { dashboardEventBus } from '../src/core/dashboard-events.js';
import { retireCodexAppDispatchAfterBackingMissing } from '../src/utils/codex-app-dispatch-ledger.js';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { cliSelectionSnapshot } from '../src/core/cli-selection-snapshot.js';
import { runtimeInstallationKey } from '../src/adapters/cli/runtime.js';
import { qoderProjectSlug } from '../src/services/qoder-sessions.js';

// 上面那些钩子和配置都按 homedir() 落盘：HOME 不在本文件的测试围栏内就拒绝加载，一个文件都不写。
if (!isInsideDir(homedir(), process.env.__TEST_DATA_DIR_FENCE)) {
  throw new Error(`refusing to run: HOME ${homedir()} is not inside the test fence`);
}

// The session working directory these fixtures point at. It must exist:
// forkWorker refuses to start a CLI whose directory is gone (it no longer falls
// back to $HOME), and a fixed path like `/repo` exists on some hosts but not on
// CI, which is how a missing-directory failure once hid behind a green local run.
const REPO = mkdtempSync(join(tmpdir(), 'botmux-lifecycle-repo-'));
const SESSION_DATA_DIR = mkdtempSync(join(tmpdir(), 'botmux-lifecycle-data-'));
afterAll(() => {
  rmSync(REPO, { recursive: true, force: true });
  rmSync(SESSION_DATA_DIR, { recursive: true, force: true });
});

function makeFakeWorker() {
  const worker = new EventEmitter() as any;
  worker.killed = false;
  worker.send = vi.fn();
  worker.kill = vi.fn();
  worker.pid = 12345;
  worker.stdout = new EventEmitter();
  worker.stderr = new EventEmitter();
  return worker;
}

function makeDs(overrides?: Partial<DaemonSession>): DaemonSession {
  return {
    session: {
      sessionId: 'sid-start-test',
      rootMessageId: 'om_root',
      chatId: 'oc_chat',
      title: 'Start Test',
      status: 'active',
      createdAt: new Date('2026-05-27T00:00:00.000Z').toISOString(),
      chatType: 'group',
      workingDir: REPO,
    },
    worker: null,
    workerPort: null,
    workerToken: null,
    larkAppId: 'app_test',
    chatId: 'oc_chat',
    chatType: 'group',
    scope: 'thread',
    spawnedAt: 1234,
    cliVersion: '1.0',
    lastMessageAt: 5678,
    hasHistory: false,
    workingDir: REPO,
    ...overrides,
  } as DaemonSession;
}

function defaultBot(overrides: Record<string, unknown> = {}) {
  return {
    config: {
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
      cliId: 'codex',
      wrapperCli: 'ttadk codex',
      model: 'glm-5.1',
      plugins: ['demo'],
      skills: { include: ['skill:deploy'] },
      ...overrides,
    },
    resolvedAllowedUsers: [],
    botOpenId: 'ou_bot',
    botName: 'TestBot',
  } as any;
}

describe('new topics on the existing shared server', () => {
  function setup() {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ wrapperCli: undefined }));
    const ds = makeDs();
    ds.session.cliId = 'codex';
    ds.session.sharedThreadOpening = { endpoint: 'unix:///tmp/shared-test.sock' };
    vi.mocked(sessionStore.getOwnedSession).mockImplementation(() => ds.session);
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    vi.mocked(sessionStore.mutateOwnedSessionsAtomically).mockImplementation((ids, mutate) => {
      const rows = new Map([[ds.session.sessionId, ds.session]]);
      return { result: mutate(rows), rows };
    });
    return ds;
  }

  it('carries recovery publication on a shared-opening missing-directory refusal', () => {
    const ds = setup();
    const gone = join(REPO, 'deleted-shared-opening');
    const publication = Promise.resolve(true);
    const onMissingWorkingDir = vi.fn(() => publication);
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => gone,
      onMissingWorkingDir,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });

    let refusal: unknown;
    try {
      forkWorker(ds, 'first task', 'om_shared_missing');
    } catch (error) {
      refusal = error;
    }

    expect(refusal).toBeInstanceOf(MissingWorkingDirError);
    expect((refusal as MissingWorkingDirError).recoveryPublication).toBe(publication);
    expect(onMissingWorkingDir).toHaveBeenCalledWith(ds, gone, { turnId: 'om_shared_missing' });
    expect(sharedOpenMock).not.toHaveBeenCalled();
    expect(forkMock).not.toHaveBeenCalled();
  });

  it.each(['app_test', 'app_other'])('resolves a reused Agent execution profile before thread creation for %s', async appId => {
    const ds = setup();
    ds.larkAppId = appId;
    ds.session.larkAppId = appId;
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    const push = agentPushRequests({ exec: {
      cliId: 'codex', model: 'gpt-5.4', reasoningEffort: 'medium', configDir: '',
    } }, appId).find(request => request.section === 'exec')!;
    // Agent templates use the existing Bot /agent API; its materialized values
    // must reach the same launch resolver as manually configured Bot defaults.
    vi.mocked(getBot).mockImplementation(() => defaultBot({
      larkAppId: appId, wrapperCli: undefined, ...push.body,
    }));
    expect(ds.session.model).toBeUndefined();
    expect(ds.session.reasoningEffort).toBeUndefined();
    const actual = await vi.importActual<typeof import('../src/core/shared-thread-opening.js')>(
      '../src/core/shared-thread-opening.js');
    const request = vi.fn(async (_method: string, _params: unknown) => ({
      thread: { id: 'agent-default-thread', name: 'Existing name' },
    }));
    sharedOpenMock.mockImplementation((mutate: Parameters<typeof actual.openSharedThread>[0],
      _client: unknown, defaults: Parameters<typeof actual.openSharedThread>[2]) =>
      actual.openSharedThread(mutate, { request }, defaults));
    forkWorker(ds, 'first task', 'first-turn');
    await vi.waitFor(() => expect(forkMock).toHaveBeenCalledOnce());
    expect(request).toHaveBeenCalledWith('thread/start', {
      cwd: REPO, ephemeral: false, model: 'gpt-5.4',
      config: { model_reasoning_effort: 'medium' },
    });
    expect(ds.initConfig).toMatchObject({
      sharedThreadDefaults: { model: 'gpt-5.4', reasoningEffort: 'medium' },
      cliSessionId: 'agent-default-thread', existingAppServerEndpoint: 'unix:///tmp/shared-test.sock',
    });
  });

  it('yields an old shared-client exit to the correlated operator restart', async () => {
    const ds = setup();
    ds.session.cliSessionId = 'native-before-restart';
    ds.session.existingAppServerEndpoint = ds.session.sharedThreadOpening!.endpoint;
    forkWorker(ds, 'first', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    try {
      const request = requestSessionRestart(ds, { source: 'slash', notify: vi.fn() });
      expect(request?.startFailure).toBeUndefined();
      worker.emit('message', { type: 'claude_exit', code: 17, signal: null });
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(ds.worker).toBe(worker);
      expect(worker.send).not.toHaveBeenCalledWith({ type: 'close' });
    } finally {
      __testOnly_resetRestartCoordinator();
    }
  });

  it('ignores a predecessor exit even after the newer restart episode has settled', async () => {
    const ds = setup();
    ds.session.cliSessionId = 'native-before-restart';
    ds.session.existingAppServerEndpoint = ds.session.sharedThreadOpening!.endpoint;
    forkWorker(ds, 'first', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    try {
      const request = requestSessionRestart(ds, { source: 'slash', notify: vi.fn() });
      worker.emit('message', { type: 'cli_restart_begin', episode: 1 });
      worker.emit('message', { type: 'restart_result', attemptId: request!.attemptId, status: 'succeeded' });
      await vi.waitFor(() => expect(isSessionRestartInFlight(ds)).toBe(false));

      worker.emit('message', { type: 'claude_exit', code: 17, signal: null, episode: 0 });
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(ds.worker).toBe(worker);
      expect(worker.send).not.toHaveBeenCalledWith({ type: 'close' });
    } finally {
      __testOnly_resetRestartCoordinator();
    }
  });

  it('still retires a shared client that exits in the current restart episode', async () => {
    const ds = setup();
    ds.session.cliSessionId = 'native-before-restart';
    ds.session.existingAppServerEndpoint = ds.session.sharedThreadOpening!.endpoint;
    forkWorker(ds, 'first', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    try {
      const request = requestSessionRestart(ds, { source: 'slash', notify: vi.fn() });
      worker.emit('message', { type: 'cli_restart_begin', episode: 1 });
      worker.emit('message', { type: 'restart_result', attemptId: request!.attemptId, status: 'succeeded' });
      await vi.waitFor(() => expect(isSessionRestartInFlight(ds)).toBe(false));
      worker.emit('message', { type: 'claude_exit', code: 17, signal: null, episode: 1 });
      await vi.waitFor(() => expect(ds.worker).toBeNull());
    } finally {
      __testOnly_resetRestartCoordinator();
    }
  });

  it('keeps a native shared conversation change restartable after persisting its new identity', async () => {
    const ds = setup();
    ds.session.cliSessionId = 'native-before-clear';
    ds.session.existingAppServerEndpoint = ds.session.sharedThreadOpening!.endpoint;
    forkWorker(ds, 'first', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'cli_session_id', cliSessionId: 'native-after-clear' });
    await vi.waitFor(() => expect(ds.session.cliSessionId).toBe('native-after-clear'));
    expect(ds.initConfig?.cliSessionId).toBe('native-after-clear');
    try {
      const request = requestSessionRestart(ds, { source: 'slash', notify: vi.fn() });
      expect(request?.startFailure).toBeUndefined();
      expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'restart', attemptId: request!.attemptId, reason: 'operator',
      }));
    } finally {
      __testOnly_resetRestartCoordinator();
    }
  });

  it('keeps restart fail-closed when a native identity cannot be persisted', async () => {
    const ds = setup();
    ds.session.cliSessionId = 'native-before-clear';
    ds.session.existingAppServerEndpoint = ds.session.sharedThreadOpening!.endpoint;
    forkWorker(ds, 'first', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    vi.mocked(sessionStore.updateSession).mockImplementationOnce(() => {
      // Match the real store's failure semantics: the live row is restored to
      // the durable old identity even though the worker already advanced.
      ds.session.cliSessionId = 'native-before-clear';
      throw new Error('native-id store busy');
    });
    worker.emit('message', { type: 'cli_session_id', cliSessionId: 'native-after-clear' });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(ds.session.cliSessionId).toBe('native-before-clear');
    expect(ds.initConfig?.cliSessionId).toBe('native-before-clear');
    expect(ds.nativeCliSessionIdPersistenceFailed).toBe('native-after-clear');
    try {
      const request = requestSessionRestart(ds, { source: 'slash', notify: vi.fn() });
      expect(request?.startFailure).toBeDefined();
      expect(worker.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'restart' }));
    } finally {
      __testOnly_resetRestartCoordinator();
    }
  });

  it('retries an unacknowledged first attach and never replays defaults after a confirmed prompt', () => {
    const ds = setup();
    const pendingDefaults = { model: 'gpt-5.3-codex', reasoningEffort: 'high' } as const;
    const threadId = 'retry-thread';
    ds.session.cliSessionId = threadId;
    ds.session.existingAppServerEndpoint = ds.session.sharedThreadOpening!.endpoint;
    Object.assign(ds.session.sharedThreadOpening!, { threadId, phase: 'created', pendingDefaults });
    forkWorker(ds, 'retry', true);
    expect(ds.initConfig?.sharedThreadDefaults).toEqual(pendingDefaults);
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'prompt_ready' });
    worker.emit('message', { type: 'prompt_ready', sharedThreadAttached: 'other-thread' });
    expect(ds.session.sharedThreadOpening?.pendingDefaults).toEqual(pendingDefaults);
    worker.emit('message', { type: 'prompt_ready', sharedThreadAttached: threadId });
    expect(ds.session.sharedThreadOpening?.pendingDefaults).toBeUndefined();
    expect(ds.initConfig?.sharedThreadDefaults).toBeUndefined();
    ds.worker = null;
    ds.session.model = 'gpt-5.4';
    forkWorker(ds, '', true);
    expect(forkMock).toHaveBeenCalledTimes(2);
    expect(ds.initConfig?.sharedThreadDefaults).toBeUndefined();
  });

  it('accepts a late shared-thread attach receipt without publishing another ready transition', () => {
    const ds = setup();
    const pendingDefaults = { model: 'gpt-5.3-codex', reasoningEffort: 'high' } as const;
    const threadId = 'late-attach-thread';
    ds.session.cliSessionId = threadId;
    ds.session.existingAppServerEndpoint = ds.session.sharedThreadOpening!.endpoint;
    Object.assign(ds.session.sharedThreadOpening!, { threadId, phase: 'created', pendingDefaults });
    forkWorker(ds, 'retry', true);
    const worker = forkMock.mock.results.at(-1)!.value;

    worker.emit('message', { type: 'prompt_ready' });
    expect(ds.cliReady).toBe(true);
    const readyGeneration = ds.cliReadyGeneration;
    worker.emit('message', { type: 'shared_thread_attached', threadId: 'other-thread', cliGeneration: 7 });
    expect(ds.session.sharedThreadOpening?.pendingDefaults).toEqual(pendingDefaults);
    worker.emit('message', { type: 'shared_thread_attached', threadId, cliGeneration: 7 });

    expect(ds.session.sharedThreadOpening?.pendingDefaults).toBeUndefined();
    expect(ds.initConfig?.sharedThreadDefaults).toBeUndefined();
    expect(ds.cliReadyGeneration).toBe(readyGeneration);
    expect(worker.send).toHaveBeenCalledWith({ type: 'shared_thread_attached_ack', threadId, cliGeneration: 7 });
    // A duplicate confirmation is an ACK retry, not another readiness edge.
    worker.emit('message', { type: 'shared_thread_attached', threadId, cliGeneration: 7 });
    expect(ds.cliReadyGeneration).toBe(readyGeneration);
    expect(worker.send.mock.calls.filter(([message]) => message.type === 'shared_thread_attached_ack')).toHaveLength(2);
    ds.worker = null;
    ds.session.model = 'gpt-5.4';
    forkWorker(ds, '', true);
    expect(ds.initConfig?.sharedThreadDefaults).toBeUndefined();
  });

  it('still commits the ready latch when the durable defaults cleanup throws', async () => {
    const ds = setup();
    const pendingDefaults = { model: 'gpt-5.3-codex', reasoningEffort: 'high' } as const;
    const threadId = 'retry-thread';
    ds.session.cliSessionId = threadId;
    ds.session.existingAppServerEndpoint = ds.session.sharedThreadOpening!.endpoint;
    Object.assign(ds.session.sharedThreadOpening!, { threadId, phase: 'created', pendingDefaults });
    forkWorker(ds, 'retry', true);
    const worker = forkMock.mock.results.at(-1)!.value;
    vi.mocked(sessionStore.mutateOwnedSessionsAtomically).mockImplementationOnce(() => {
      throw new Error('shared-store busy');
    });
    worker.emit('message', { type: 'prompt_ready', sharedThreadAttached: threadId, cliGeneration: 7 });
    // A cleanup persistence failure must not abort the authoritative ready edge.
    await vi.waitFor(() => expect(ds.cliReady).toBe(true));
    // No ACK: the worker retains its snapshot and can retry the durable cleanup.
    expect(ds.session.sharedThreadOpening?.pendingDefaults).toEqual(pendingDefaults);
    expect(ds.initConfig?.sharedThreadDefaults).toEqual(pendingDefaults);
    expect(worker.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'shared_thread_attached_ack' }));

    worker.emit('message', { type: 'shared_thread_attached', threadId, cliGeneration: 7 });
    expect(ds.session.sharedThreadOpening?.pendingDefaults).toBeUndefined();
    expect(ds.initConfig?.sharedThreadDefaults).toBeUndefined();
    expect(worker.send).toHaveBeenCalledWith({ type: 'shared_thread_attached_ack', threadId, cliGeneration: 7 });
    ds.worker = null;
    ds.session.model = 'gpt-5.4';
    forkWorker(ds, '', true);
    expect(ds.initConfig?.sharedThreadDefaults).toBeUndefined();
  });

  it('does not attach pending defaults when the opening and bound thread ids differ', () => {
    const ds = setup();
    const pendingDefaults = { model: 'gpt-5.3-codex', reasoningEffort: 'high' } as const;
    ds.session.cliSessionId = 'bound-thread';
    ds.session.existingAppServerEndpoint = ds.session.sharedThreadOpening!.endpoint;
    Object.assign(ds.session.sharedThreadOpening!, {
      threadId: 'opening-thread', phase: 'created', pendingDefaults,
    });
    forkWorker(ds, 'retry', true);
    expect(ds.initConfig?.sharedThreadDefaults).toBeUndefined();
  });

  it('passes effective group effort and a one-turn model override before worker launch', async () => {
    const ds = setup();
    vi.mocked(getBot).mockImplementation(() => defaultBot({
      wrapperCli: undefined, model: 'gpt-5.4', reasoningEffort: undefined,
    }));
    ds.session.groupDefaultModels = { codex: { model: 'gpt-5.4', reasoningEffort: 'high' } };
    ds.spawnModelOverride = 'gpt-5.3-codex';
    const actual = await vi.importActual<typeof import('../src/core/shared-thread-opening.js')>(
      '../src/core/shared-thread-opening.js');
    const request = vi.fn(async (method: string, _params: unknown) => {
      if (method === 'thread/start') expect(forkMock).not.toHaveBeenCalled();
      return { thread: { id: 'resolved-default-thread', name: 'Existing name' } };
    });
    sharedOpenMock.mockImplementation((mutate: Parameters<typeof actual.openSharedThread>[0],
      _client: unknown, defaults: Parameters<typeof actual.openSharedThread>[2]) =>
      actual.openSharedThread(mutate, { request }, defaults));
    forkWorker(ds, 'first task', 'first-turn');
    await vi.waitFor(() => expect(forkMock).toHaveBeenCalledOnce());
    expect(request).toHaveBeenCalledWith('thread/start', {
      cwd: REPO, ephemeral: false, model: 'gpt-5.3-codex',
      config: { model_reasoning_effort: 'high' },
    });
  });

  function replacementAfterClose(oldDs: DaemonSession): DaemonSession {
    const replacement = {
      ...oldDs,
      session: structuredClone(oldDs.session),
      worker: null,
      hasHistory: true,
      initialStartPending: false,
      initialStartClaimToken: undefined,
    } as DaemonSession;
    // reactivateClosedSession intentionally abandons the closed lifecycle FIFO;
    // the next inbound becomes the new durable head.
    replacement.session.queuedActivationPending = undefined;
    replacement.session.queuedActivationToken = undefined;
    replacement.session.queuedActivationInput = undefined;
    replacement.session.queuedActivationRawInput = undefined;
    replacement.session.queuedActivationRawTurnId = undefined;
    replacement.session.queuedActivationTurnId = undefined;
    replacement.session.queuedActivationDispatchAttempt = undefined;
    replacement.session.queuedActivationResume = undefined;
    replacement.session.queuedActivationTail = undefined;
    replacement.session.queuedActivationTailNextOrder = undefined;
    vi.mocked(sessionStore.getOwnedSession).mockImplementation(() => replacement.session);
    setActiveSessionsRegistry(new Map([[activeSessionKey(replacement), replacement]]));
    return replacement;
  }

  it('attaches a shared fork without fabricating an opening user message', async () => {
    const ds = setup();
    ds.session.sharedThreadOpening!.sourceThreadId = 'source-thread';
    sharedOpenMock.mockImplementation(async () => {
      expect(ds.session.queuedActivationInput).toBeUndefined();
      ds.session.cliSessionId = 'fork-thread';
      ds.session.existingAppServerEndpoint = 'unix:///tmp/shared-test.sock';
      return 'fork-thread';
    });
    expect(() => forkWorker(ds, '', true)).not.toThrow();
    await vi.waitFor(() => expect(forkMock).toHaveBeenCalledOnce());
    expect(ds.initConfig).toMatchObject({ cliSessionId: 'fork-thread', resume: true, prompt: '' });
    expect(ds.session.queuedActivationInput).toBeUndefined();
  });

  it('replays the first task arriving while the empty fork opener is still creating the thread', async () => {
    const ds = setup();
    ds.session.sharedThreadOpening!.sourceThreadId = 'source-thread';
    let releaseOpening!: () => void;
    sharedOpenMock.mockImplementation(() => new Promise<void>(resolve => {
      releaseOpening = () => {
        // The mocked opener normally binds inside openSharedThread; the IIFE
        // re-reads the persisted row after the call settles.
        ds.session.cliSessionId = 'fork-thread';
        ds.session.existingAppServerEndpoint = 'unix:///tmp/shared-test.sock';
        resolve();
      };
    }));

    // /fork --create with no task: the empty opener only reserves the server thread.
    expect(() => forkWorker(ds, '', true)).not.toThrow();
    await vi.waitFor(() => expect(sharedOpenMock).toHaveBeenCalledOnce());
    expect(forkMock).not.toHaveBeenCalled();

    // The user's first real task reaches the new group before thread/fork settles.
    forkWorker(ds, 'first task', 'om_first_task');
    expect(ds.session.queuedActivationInput?.content).toBe('first task');
    expect(ds.session.queuedActivationToken).toBeTruthy();

    // The opener finishes binding; it must serve the promoted head instead of
    // aborting its replay on the activation-token change from undefined -> token.
    releaseOpening();
    await vi.waitFor(() => expect(forkMock).toHaveBeenCalledOnce(), { timeout: 5000 });
    expect(ds.initConfig).toMatchObject({
      cliSessionId: 'fork-thread',
      existingAppServerEndpoint: 'unix:///tmp/shared-test.sock',
      resume: true,
      prompt: 'first task',
    });
  });

  it('journals the first input before creation and retains a successor in the existing FIFO', async () => {
    const ds = setup();
    let release!: () => void;
    sharedOpenMock.mockImplementation(async () => {
      expect(ds.session.queuedActivationInput?.content).toBe('first');
      expect(forkMock).not.toHaveBeenCalled();
      await new Promise<void>(resolve => { release = resolve; });
      ds.session.cliSessionId = 'native-test';
      ds.session.existingAppServerEndpoint = 'unix:///tmp/shared-test.sock';
      return 'native-test';
    });
    forkWorker(ds, 'first', 'first-turn');
    forkWorker(ds, 'first', 'first-turn');
    forkWorker(ds, 'second', 'second-turn');
    await vi.waitFor(() => expect(sharedOpenMock).toHaveBeenCalledOnce());
    expect(ds.session.queuedActivationInput?.content).toBe('first');
    expect(ds.session.queuedActivationTail).toHaveLength(1);
    expect(ds.session.queuedActivationTail?.[0].cliInput.content).toBe('second');
    release();
    await vi.waitFor(() => expect(forkMock).toHaveBeenCalledOnce());
    expect(ds.initConfig).toMatchObject({ cliSessionId: 'native-test',
      existingAppServerEndpoint: 'unix:///tmp/shared-test.sock', resume: true, prompt: 'first' });
  });

  it.each(['top-level', 'nested-authority'] as const)(
    'accepts enqueue-time-only drift with %s key reordering while keeping the durable timestamp',
    async order => {
    const ds = setup();
    const t0 = 1_700_000_001_000;
    const t1 = t0 + 10_000;
    const caller = { requestUserOpenId: 'ou_opening', requestLarkAppId: 'app_test', senderType: 'user' as const };
    const controller = { requestUserOpenId: 'ou_controller', requestLarkAppId: 'app_test', senderType: 'user' as const };
    let release!: () => void;
    sharedOpenMock.mockImplementation(() => new Promise<void>(resolve => {
      release = () => {
        ds.session.cliSessionId = 'native-test';
        ds.session.existingAppServerEndpoint = 'unix:///tmp/shared-test.sock';
        resolve();
      };
    }));
    const first: any = {
      content: 'first', codexAppSteerable: true,
      trustedCaller: caller, trustedController: controller, enqueuedAt: t0,
    };
    forkWorker(ds, first, 'first-turn');
    expect(ds.session.queuedActivationInput).toMatchObject({ content: 'first', enqueuedAt: t0 });

    // Rebuild identical values with a new timestamp and different top-level or
    // nested-authority key insertion order. Neither is semantic drift.
    const retry: any = order === 'top-level'
      ? {
          trustedController: { ...controller }, enqueuedAt: t1,
          trustedCaller: { ...caller }, content: 'first', codexAppSteerable: true,
        }
      : {
          content: 'first', codexAppSteerable: true,
          trustedCaller: {
            senderType: 'user', requestLarkAppId: 'app_test', requestUserOpenId: 'ou_opening',
          },
          trustedController: { ...controller }, enqueuedAt: t1,
        };
    expect(() => forkWorker(ds, retry, 'first-turn')).not.toThrow();
    await vi.waitFor(() => expect(sharedOpenMock).toHaveBeenCalledOnce());
    expect(ds.session.queuedActivationInput).toMatchObject({
      content: 'first', enqueuedAt: t0, trustedCaller: caller, trustedController: controller,
      codexAppSteerable: true,
    });

    release();
    await vi.waitFor(() => expect(forkMock).toHaveBeenCalledOnce());
    expect(ds.initConfig).toMatchObject({ prompt: 'first', enqueuedAt: t0 });
    await new Promise(resolve => setImmediate(resolve));
  });

  it.each(['content', 'trustedCaller', 'trustedController', 'codexAppSteerable'] as const)(
    'rejects shared-opening %s drift even when the enqueue timestamp also differs', async field => {
      const ds = setup();
      const t0 = 1_700_000_001_000;
      const payload = (): any => ({
        content: 'first',
        codexAppSteerable: true,
        trustedCaller: { requestUserOpenId: 'ou_opening', requestLarkAppId: 'app_test', senderType: 'user' },
        trustedController: { requestUserOpenId: 'ou_controller', requestLarkAppId: 'app_test', senderType: 'user' },
        enqueuedAt: t0,
      });
      sharedOpenMock.mockImplementation(async () => {
        ds.session.cliSessionId = 'native-test';
        ds.session.existingAppServerEndpoint = 'unix:///tmp/shared-test.sock';
        return 'native-test';
      });
      const first = payload();
      forkWorker(ds, first, 'first-turn');
      const retry = payload();
      retry.enqueuedAt = t0 + 10_000;
      if (field === 'content') retry.content = 'changed';
      if (field === 'trustedCaller') retry.trustedCaller.requestUserOpenId = 'ou_changed';
      if (field === 'trustedController') retry.trustedController.requestUserOpenId = 'ou_changed';
      if (field === 'codexAppSteerable') delete retry.codexAppSteerable;

      expect(() => forkWorker(ds, retry, 'first-turn')).toThrow('Shared opening turn payload changed');
      expect(ds.session.queuedActivationInput).toMatchObject({
        content: 'first', enqueuedAt: t0,
        trustedCaller: first.trustedCaller, trustedController: first.trustedController,
        codexAppSteerable: true,
      });
      // Let the first single-flight opener settle before the next fixture starts.
      await vi.waitFor(() => expect(sharedOpenMock).toHaveBeenCalledOnce());
      await new Promise(resolve => setImmediate(resolve));
    },
  );

  it('preserves the opening input when remote creation fails', async () => {
    const ds = setup();
    sharedOpenMock.mockRejectedValue(new Error('connection lost'));
    forkWorker(ds, 'first', 'first-turn');
    await vi.waitFor(() => expect(loggerErrorMock).toHaveBeenCalled());
    expect(ds.session.queuedActivationInput?.content).toBe('first');
    expect(ds.session.queuedActivationPending).toBe(true);
    expect(ds.initialStartPending).toBe(false);
    expect(forkMock).not.toHaveBeenCalled();
    sharedOpenMock.mockImplementation(async () => {
      ds.session.cliSessionId = 'retried-native';
      ds.session.existingAppServerEndpoint = 'unix:///tmp/shared-test.sock';
      return 'retried-native';
    });
    forkWorker(ds, '', { resume: true, turnId: 'first-turn' });
    await vi.waitFor(() => expect(forkMock).toHaveBeenCalledOnce());
    expect(ds.initConfig?.prompt).toBe('first');
  });

  it('restores a queued opening even when hasHistory was set during daemon recovery', async () => {
    const ds = setup();
    ds.hasHistory = true;
    sharedOpenMock.mockImplementation(async () => {
      ds.session.cliSessionId = 'restored-native';
      ds.session.existingAppServerEndpoint = 'unix:///tmp/shared-test.sock';
      return 'restored-native';
    });
    forkWorker(ds, 'first', 'first-turn');
    await vi.waitFor(() => expect(forkMock).toHaveBeenCalledOnce());
    expect(ds.initConfig?.cliSessionId).toBe('restored-native');
  });

  it('does not create remotely if journaling fails', () => {
    const ds = setup();
    sharedOpenMock.mockReset();
    vi.mocked(sessionStore.updateSession).mockImplementation(() => { throw new Error('disk full'); });
    expect(() => forkWorker(ds, 'first', 'first-turn')).toThrow('disk full');
    expect(sharedOpenMock).not.toHaveBeenCalled();
    expect(forkMock).not.toHaveBeenCalled();
  });

  it('does not launch a new activation from a stale creation callback', async () => {
    const ds = setup();
    sharedOpenMock.mockImplementation(async () => {
      ds.session.cliSessionId = 'native-test';
      ds.session.existingAppServerEndpoint = 'unix:///tmp/shared-test.sock';
      ds.session.backgroundExecutionEpoch = 1;
      ds.session.queuedActivationToken = 'replacement-activation';
      return 'native-test';
    });
    forkWorker(ds, 'first', 'first-turn');
    await vi.waitFor(() => expect(sharedOpenMock).toHaveBeenCalledOnce());
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(forkMock).not.toHaveBeenCalled();
  });

  it('releases the opening gate after a final post-binding admission rejection', async () => {
    const ds = setup();
    sharedOpenMock.mockImplementation(async () => {
      ds.session.cliSessionId = 'native-test';
      ds.session.existingAppServerEndpoint = 'unix:///tmp/shared-test.sock';
      return 'native-test';
    });
    const allowed = { allowed: true, reasons: [], pressure: { warnings: [] }, policy: {} } as any;
    const blocked = { allowed: false, reasons: ['host memory exhausted'], pressure: { warnings: [] }, policy: {} } as any;
    checkWorkerAdmissionMock.mockReturnValueOnce(allowed).mockReturnValueOnce(blocked).mockReturnValue(allowed);
    const admissions: string[] = [];
    forkWorker(ds, 'first', 'first-turn', { onAdmission: value => admissions.push(value) });

    await vi.waitFor(() => expect(admissions).toEqual(['deferred', 'rejected']));
    expect(ds.session.queuedActivationPending).toBe(true);
    expect(ds.session.queuedActivationInput?.content).toBe('first');
    expect(ds.worker).toBeNull();
    expect(ds.initialStartPending).toBe(false);
    expect(ds.initialStartClaimToken).toBeUndefined();
    expect(forkMock).not.toHaveBeenCalled();

    // With the route gate released, the next recovery fork attaches the bound
    // thread and replays the retained head instead of creating another one.
    forkWorker(ds, ds.session.queuedActivationInput!, { resume: true, turnId: 'first-turn' });
    await vi.waitFor(() => expect(forkMock).toHaveBeenCalledOnce());
    expect(sharedOpenMock).toHaveBeenCalledOnce();
    expect(ds.initConfig).toMatchObject({
      cliSessionId: 'native-test', existingAppServerEndpoint: 'unix:///tmp/shared-test.sock',
      prompt: 'first', resume: true,
    });
  });

  it('preserves native serial execution from a durable payload into cold-fork init', async () => {
    const ds = setup();
    // Use the ordinary local-fork branch, not this describe's shared-open path.
    ds.session.sharedThreadOpening = undefined;
    forkWorker(ds, { content: 'native serial', queueAfterActiveTurn: true }, {
      resume: true, turnId: 'om_native_serial',
    });
    await vi.waitFor(() => expect(forkMock).toHaveBeenCalledOnce());
    expect(ds.initConfig).toMatchObject({
      prompt: 'native serial', resume: true, queueAfterActiveTurn: true,
    });
  });

  it('releases the opening gate on a synchronous tail-only refusal without hiding its quarantine', async () => {
    const ds = setup();
    sharedOpenMock.mockImplementation(async () => {
      ds.session.cliSessionId = 'native-test';
      ds.session.existingAppServerEndpoint = 'unix:///tmp/shared-test.sock';
      ds.quarantinedActivationTailPromotion = true;
      return 'native-test';
    });
    const admissions: string[] = [];
    forkWorker(ds, 'first', 'first-turn', { onAdmission: value => admissions.push(value) });

    await vi.waitFor(() => expect(admissions).toEqual(['deferred', 'rejected']), { timeout: 5000 });
    expect(forkMock).not.toHaveBeenCalled();
    expect(ds.worker).toBeNull();
    expect(ds.quarantinedActivationTailPromotion).toBe(true);
    expect(ds.session.queuedActivationPending).toBe(true);
    expect(ds.session.queuedActivationInput?.content).toBe('first');
    expect(ds.initialStartPending).toBe(false);
    expect(ds.initialStartClaimToken).toBeUndefined();
  });

  it('releases the opening gate when the bound worker spawn fails after generation reservation', async () => {
    const ds = setup();
    ds.initialStartClaimToken = 'opening-claim';
    const generationBefore = ds.session.workerGeneration;
    const pendingDefaults = { model: 'gpt-5.3-codex', reasoningEffort: 'high' } as const;
    sharedOpenMock.mockImplementation(async () => {
      Object.assign(ds.session.sharedThreadOpening!, { threadId: 'native-test', phase: 'created', pendingDefaults });
      ds.session.cliSessionId = 'native-test';
      ds.session.existingAppServerEndpoint = 'unix:///tmp/shared-test.sock';
      return 'native-test';
    });
    forkMock.mockImplementationOnce(() => { throw new Error('spawn failed'); });
    forkWorker(ds, 'first', 'first-turn');

    await vi.waitFor(() => expect(forkMock).toHaveBeenCalledOnce(), { timeout: 5000 });
    expect(ds.session.workerGeneration).not.toBe(generationBefore);
    expect(ds.worker).toBeNull();
    expect(ds.session.queuedActivationPending).toBe(true);
    expect(ds.session.queuedActivationInput?.content).toBe('first');
    expect(ds.initialStartPending).toBe(false);
    expect(ds.initialStartClaimToken).toBeUndefined();

    ds.session.model = 'changed-while-retrying';
    forkMock.mockImplementation(() => makeFakeWorker());
    forkWorker(ds, ds.session.queuedActivationInput!, { resume: true, turnId: 'first-turn' });
    await vi.waitFor(() => expect(forkMock).toHaveBeenCalledTimes(2), { timeout: 5000 });
    expect(sharedOpenMock).toHaveBeenCalledOnce();
    expect(ds.initConfig).toMatchObject({
      cliSessionId: 'native-test', existingAppServerEndpoint: 'unix:///tmp/shared-test.sock',
      prompt: 'first', resume: true, sharedThreadDefaults: pendingDefaults,
    });
  });

  it('keeps the claim and caller out-flag through deferred marginal admission', async () => {
    vi.useFakeTimers();
    const ds = setup();
    sharedOpenMock.mockImplementation(async () => {
      ds.session.cliSessionId = 'native-test';
      ds.session.existingAppServerEndpoint = 'unix:///tmp/shared-test.sock';
      return 'native-test';
    });
    const allowed = { allowed: true, reasons: [], pressure: { warnings: [] }, policy: {} } as any;
    const marginal = {
      allowed: false,
      reasons: ['available memory 7.5 GiB is below the reserved 8.0 GiB'],
      pressure: {
        totalMemoryBytes: 32 * 1024 ** 3,
        availableMemoryBytes: 7.5 * 1024 ** 3,
        memoryFullAvg10: 0,
        warnings: [],
      },
      policy: {
        memoryAdmissionEnabled: true,
        minAvailableMemoryBytes: 8 * 1024 ** 3,
        maxMemoryFullAvg10: 20,
        minAvailableMemorySource: 'default',
        maxMemoryFullAvg10Source: 'default',
      },
    } as any;
    checkWorkerAdmissionMock.mockReturnValueOnce(allowed).mockReturnValueOnce(marginal).mockReturnValue(allowed);
    const admissions: string[] = [];
    const opts = { onAdmission: (value: string) => admissions.push(value), marginalReclaimScheduled: false };
    forkWorker(ds, 'first', 'first-turn', opts);

    await vi.advanceTimersByTimeAsync(0);
    expect(admissions).toEqual(['deferred', 'deferred']);
    expect(opts.marginalReclaimScheduled).toBe(true);
    expect(ds.initialStartPending).toBe(true);
    expect(ds.worker).toBeNull();
    expect(forkMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2_000);
    expect(admissions).toEqual(['deferred', 'deferred', 'accepted']);
    expect(forkMock).toHaveBeenCalledOnce();
    expect(ds.initConfig).toMatchObject({
      cliSessionId: 'native-test', existingAppServerEndpoint: 'unix:///tmp/shared-test.sock',
      prompt: 'first', resume: true,
    });
  });

  it('releases the opening gate when deferred marginal admission ends in rejection', async () => {
    vi.useFakeTimers();
    const ds = setup();
    sharedOpenMock.mockImplementation(async () => {
      ds.session.cliSessionId = 'native-test';
      ds.session.existingAppServerEndpoint = 'unix:///tmp/shared-test.sock';
      return 'native-test';
    });
    const allowed = { allowed: true, reasons: [], pressure: { warnings: [] }, policy: {} } as any;
    const marginal = {
      allowed: false,
      reasons: ['available memory 7.5 GiB is below the reserved 8.0 GiB'],
      pressure: {
        totalMemoryBytes: 32 * 1024 ** 3,
        availableMemoryBytes: 7.5 * 1024 ** 3,
        memoryFullAvg10: 0,
        warnings: [],
      },
      policy: {
        memoryAdmissionEnabled: true,
        minAvailableMemoryBytes: 8 * 1024 ** 3,
        maxMemoryFullAvg10: 20,
        minAvailableMemorySource: 'default',
        maxMemoryFullAvg10Source: 'default',
      },
    } as any;
    const exhausted = {
      ...marginal,
      reasons: ['host memory exhausted'],
      pressure: { ...marginal.pressure, availableMemoryBytes: 0.1 * 1024 ** 3 },
    };
    checkWorkerAdmissionMock.mockReturnValueOnce(allowed).mockReturnValueOnce(marginal).mockReturnValue(exhausted);
    const admissions: string[] = [];
    const opts = { onAdmission: (value: string) => admissions.push(value), marginalReclaimScheduled: false };
    forkWorker(ds, 'first', 'first-turn', opts);

    await vi.advanceTimersByTimeAsync(0);
    expect(admissions).toEqual(['deferred', 'deferred']);
    expect(ds.initialStartPending).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);

    expect(admissions).toEqual(['deferred', 'deferred', 'rejected']);
    expect(opts.marginalReclaimScheduled).toBe(true);
    expect(forkMock).not.toHaveBeenCalled();
    expect(ds.worker).toBeNull();
    expect(ds.session.queuedActivationPending).toBe(true);
    expect(ds.session.queuedActivationInput?.content).toBe('first');
    expect(ds.initialStartPending).toBe(false);
    expect(ds.initialStartClaimToken).toBeUndefined();
  });

  it('hands the retained activation to a replacement runtime when the stale opener settles', async () => {
    const oldDs = setup();
    let release!: () => void;
    let current: DaemonSession | undefined;
    sharedOpenMock.mockImplementation(async () => {
      await new Promise<void>(resolve => { release = resolve; });
      // The durable transaction updates the reactivated row even though the old
      // runtime is no longer allowed to launch it.
      if (!current) throw new Error('replacement runtime missing');
      current.session.cliSessionId = 'native-replacement';
      current.session.existingAppServerEndpoint = 'unix:///tmp/shared-test.sock';
      return 'native-replacement';
    });
    forkWorker(oldDs, 'first', 'first-turn');
    await vi.waitFor(() => expect(sharedOpenMock).toHaveBeenCalledOnce());

    const replacement = replacementAfterClose(oldDs);
    current = replacement;

    forkWorker(replacement, 'second', 'second-turn');
    expect(sharedOpenMock).toHaveBeenCalledOnce();
    expect(replacement.session.queuedActivationInput?.content).toBe('second');
    expect(replacement.initialStartPending).toBe(true);

    release();
    await vi.waitFor(() => expect(forkMock).toHaveBeenCalledOnce());
    expect(sharedOpenMock).toHaveBeenCalledOnce();
    expect(replacement.worker).not.toBeNull();
    expect(replacement.initConfig).toMatchObject({
      cliSessionId: 'native-replacement', existingAppServerEndpoint: 'unix:///tmp/shared-test.sock',
      prompt: 'second', resume: true,
    });
  });

  it.each(['activation token', 'claim token'] as const)('does not run a registered handoff after its %s changes', async changed => {
    const oldDs = setup();
    let release!: () => void;
    sharedOpenMock.mockImplementation(async () => {
      await new Promise<void>(resolve => { release = resolve; });
      return 'native-stale';
    });
    forkWorker(oldDs, 'first', 'first-turn');
    await vi.waitFor(() => expect(sharedOpenMock).toHaveBeenCalledOnce());

    const replacement = replacementAfterClose(oldDs);
    forkWorker(replacement, 'second', 'second-turn');
    expect(replacement.initialStartPending).toBe(true);
    if (changed === 'activation token') {
      replacement.session.queuedActivationToken = 'newer-activation-token';
      replacement.session.queuedActivationTurnId = 'third-turn';
      replacement.session.queuedActivationInput = { content: 'third' };
    } else {
      replacement.initialStartClaimToken = 'newer-claim';
    }

    release();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(sharedOpenMock).toHaveBeenCalledOnce();
    expect(forkMock).not.toHaveBeenCalled();
    expect(replacement.initialStartPending).toBe(true);
    expect(replacement.initialStartClaimToken).toBe(changed === 'claim token' ? 'newer-claim' : undefined);
  });
});

beforeEach(() => {
  __testOnly_setSuspendBackingVerifier(() => true);
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.mocked(sessionStore.getOwnedSession).mockReset();
  vi.mocked(sessionStore.mutateOwnedSessionsAtomically).mockImplementation((ids, mutate) => {
    const rows = new Map<string, any>();
    for (const id of ids) {
      const row = [...vi.mocked(sessionStore.updateSession).mock.calls].reverse()
        .find(call => call[0]?.sessionId === id)?.[0];
      if (!row) throw new Error('fixture session not persisted');
      rows.set(id, structuredClone(row));
    }
    return { result: mutate(rows), rows };
  });
  delete process.env.BOTMUX_TASK_CONTINUATION_ENABLED;
  delete process.env.BOTMUX_READONLY_CONTINUATION_ENABLED;
  vi.mocked(sessionStore.getSessionFresh).mockReturnValue(undefined);
  vi.mocked(sessionStore.updateSession).mockImplementation(() => undefined);
  vi.mocked(sessionStore.updateSessionPid).mockImplementation(() => undefined);
  tmuxProbeMock.mockReturnValue('exists');
  __testOnly_resetOrdinaryImDeliveries();
  config.session.dataDir = SESSION_DATA_DIR;
  rmSync(config.session.dataDir, { recursive: true, force: true });
  mkdirSync(config.session.dataDir, { recursive: true, mode: 0o700 });
  __testOnly_resetBytedcliWorkerRetirement();
  vi.mocked(getBot).mockImplementation(() => defaultBot());
  __testOnly_resetSessionLifecycleHooks();
  restartCounts.clear();
  standaloneBinaryMock.mockReturnValue(false);
  forkMock.mockImplementation(() => makeFakeWorker());
  collectProtectedHttpEgressPoliciesMock.mockReturnValue([]);
  resolveProtectedHttpEgressTargetsMock.mockReset();
  checkWorkerAdmissionMock.mockReturnValue({
    allowed: true,
    reasons: [],
    pressure: { totalMemoryBytes: 32 * 1024 ** 3, warnings: [] },
    policy: {
      memoryAdmissionEnabled: true,
      minAvailableMemoryBytes: 8 * 1024 ** 3,
      maxMemoryFullAvg10: 20,
      minAvailableMemorySource: 'default',
      maxMemoryFullAvg10Source: 'default',
    },
  });
  initWorkerPool({
    sessionReply: vi.fn(async () => 'om_reply'),
    getSessionWorkingDir: () => REPO,
    getActiveCount: () => 1,
    closeSession: vi.fn(),
    loadScheduledTaskForIdentity,
  });
  tamperedProjection.clear();
  setActiveSessionsRegistry(undefined);
  setLinkRefRuntime(undefined);
});

afterEach(() => {
  __testOnly_setSuspendBackingVerifier();
  __testOnly_resetBytedcliWorkerRetirement();
  delete process.env.BOTMUX_TASK_CONTINUATION_ENABLED;
  delete process.env.BOTMUX_READONLY_CONTINUATION_ENABLED;
  disposeReadonlyTaskContinuation({ sessionId: 'sid-start-test' });
  setActiveSessionsRegistry(undefined);
  setLinkRefRuntime(undefined);
});

describe('worker start operation', () => {
  it.each(['unchanged', 'clear', 'switch-launch', 'enable'])('rechecks restored Codex adopt history at deferred fork (%s)', async change => {
    const chosen = join(REPO, 'chosen-home');
    const other = join(REPO, 'other-home');
    mkdirSync(chosen, { recursive: true });
    mkdirSync(other, { recursive: true });
    const legacy = change === 'enable';
    const live = defaultBot({ cliId: 'codex', wrapperCli: undefined, backendType: 'tmux',
      codexAdoptHistoryDir: legacy ? undefined : chosen, cliConfigDir: chosen, model: undefined });
    vi.mocked(getBot).mockReturnValue(live);
    const ds = makeDs({ hasHistory: true });
    const store = await vi.importActual<typeof import('../src/services/session-store.js')>('../src/services/session-store.js');
    store.init('app_test');
    const row = store.createSession('oc_adopt', 'om_adopt', 'original', 'group', 'thread');
    const target = 'new-thread';
    Object.assign(row, { cliId: 'codex', workingDir: REPO, cliSessionId: target, title: 'imported',
      pendingSharedResumeImport: target, pendingSharedResumeImportPrevious: {
        workingDir: REPO, title: 'original', cliSessionId: 'old-thread', hasHistory: false,
        selectedCodexHistoryHome: legacy ? null : chosen,
      } });
    store.updateSession(row);
    store.init('app_test');
    ds.session = store.getOwnedSession(row.sessionId)!;
    vi.mocked(sessionStore.updateSession).mockImplementation(s => store.updateSession(s));
    const reply = vi.fn(async () => 'om_result');
    initWorkerPool({ sessionReply: reply, getSessionWorkingDir: () => REPO, getActiveCount: () => 1 });
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    // Hold the real admission boundary across the config edit; no timing sleeps.
    const nonce = 'r'.repeat(32);
    acquireDeviceIsolationFreeze({ nonce, inventoryGeneration: 'g1', leaseIdFactory: () => 'adopt-lease' });
    try {
      expect(forkWorker(ds, '', { resume: true, turnId: 'adopt-turn' })).toBe(true);
      expect(forkMock).not.toHaveBeenCalled();
      if (change === 'clear') delete live.config.codexAdoptHistoryDir;
      if (change === 'switch-launch') live.config.cliConfigDir = other;
      if (change === 'enable') live.config.codexAdoptHistoryDir = chosen;
      releaseDeviceIsolationFreeze({ nonce, leaseId: 'adopt-lease' });
      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      store.init('app_test');
      const final = store.getOwnedSession(row.sessionId)!;
      expect(forkMock).toHaveBeenCalledTimes(change === 'unchanged' ? 1 : 0);
      expect(final.cliSessionId).toBe(change === 'unchanged' ? target : 'old-thread');
      expect(final.pendingSharedResumeImportPrevious).toBeUndefined();
      expect(final).not.toHaveProperty('selectedCodexHistoryHome');
      expect(reply).toHaveBeenCalledTimes(1);
    } finally {
      setActiveSessionsRegistry(undefined);
      resetDeviceIsolationActivationForTest();
    }
  });

  it.each([false, true])('keeps the adopted screenshot after capture identity precedes execution start (pre-admitted=%s)', async preAdmitted => {
    vi.useFakeTimers();
    const data = mkdtempSync(join(tmpdir(), 'botmux-adopt-screenshot-'));
    const store = new SessionContractStore(data, 'app_test');
    try {
      const ds = makeDs({
        adoptedFrom: { tmuxTarget: 'adopt-screenshot:0.0', originalCliPid: 23456, cliId: 'codex', cwd: REPO },
        displayMode: 'screenshot',
      });
      const controller = new SessionController(ds, store);
      contractController.value = controller;
      const child: ChildProcess = makeFakeWorker();
      forkMock.mockImplementationOnce(() => child);
      forkAdoptWorker(ds);
      const contract = ds.initConfig?.sessionContract;
      if (!contract) throw new Error('Adopt init did not include the session contract');
      const scope = new WorkerSessionEventScope(contract.session, contract.worker);
      const binding = scope.beginRuntime();
      controller.reserveBinding(binding.bindingId, contract.worker);
      const runtime = controller.bindRuntime(binding.bindingId, contract.worker, {
        backend: 'tmux', physicalId: '23456:start', nativeSessionId: 'adopt-screenshot', proof: 'process_start',
      });
      scope.assign(binding.bindingId, runtime.ref);
      const turnId = 'om_adopt_screenshot';
      const execution = preAdmitted ? controller.admitInput(turnId) : undefined;
      const emit = async (message: WorkerToDaemon): Promise<void> => {
        child.emit('message', scope.run(binding, () => ({ ...message, sessionContract: scope.envelope() }), execution));
        await vi.advanceTimersByTimeAsync(0);
      };

      await emit({ type: 'capture_identity', revision: 1, turnId });
      expect(ds.captureIdentity).toMatchObject({ revision: 1, turnId });
      expect(store.executions(controller.ref, turnId)[0]).toMatchObject({ phase: 'queued' });
      expect(store.executions(controller.ref, turnId)[0].runtime).toBeUndefined();
      await emit({ type: 'turn_execution_started', turnId, startedAtMs: Date.now() });
      await emit({ type: 'screenshot_uploaded', imageKey: 'img_adopt', status: 'working', turnId, captureRevision: 1 });
      expect(ds.currentImageKey).toBe('img_adopt');
      expect(ds.currentImageSource).toMatchObject({ imageKey: 'img_adopt', turnId });
    } finally {
      contractController.value = undefined;
      store.close();
      rmSync(data, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });

  it.each([
    { cliId: 'codex', restored: false },
    { cliId: 'codex', restored: true },
    { cliId: 'claude-code', restored: false },
    { cliId: 'claude-code', restored: true },
  ])('confirms the first adopted runtime without a retry ($cliId, restored=$restored)', async ({ cliId, restored }) => {
    vi.useFakeTimers();
    const data = mkdtempSync(join(tmpdir(), 'botmux-adopt-contract-'));
    const store = new SessionContractStore(data, 'app_test');
    try {
      const ds = makeDs({
        adoptedFrom: { tmuxTarget: 'adopt-contract:0.0', originalCliPid: 23456, sessionId: 'fixture-adopted', cliId, cwd: REPO },
      });
      const controller = new SessionController(ds, store);
      contractController.value = controller;
      const child: ChildProcess = makeFakeWorker();
      const sent: unknown[] = [];
      vi.spyOn(child, 'send').mockImplementation(message => { sent.push(message); return true; });
      forkMock.mockImplementationOnce(() => child);

      expect(ds.initConfig).toBeUndefined();
      expect(forkAdoptWorker(ds, { restoredFromMetadata: restored })).toBe('accepted');
      const contract = ds.initConfig?.sessionContract;
      if (!contract) throw new Error('Adopt init did not include the session contract');
      const scope = new WorkerSessionEventScope(contract.session, contract.worker);
      const binding = scope.beginRuntime(ds.initConfig?.restartAttemptId);
      const message: WorkerToDaemon = scope.run(binding, () => ({
        type: 'runtime_binding_started',
        bindingId: binding.bindingId,
        ...(binding.operationId ? { operationId: binding.operationId } : {}),
        sessionContract: scope.envelope(),
      }));
      child.emit('message', message);
      await vi.advanceTimersByTimeAsync(0);

      expect(sent).toContainEqual(expect.objectContaining({
        type: 'runtime_contract_reserved', bindingId: binding.bindingId, mayStart: true,
      }));
      expect(store.binding(controller.ref, binding.bindingId)?.phase).toBe('starting');
      expect(forkMock).toHaveBeenCalledOnce();
    } finally {
      contractController.value = undefined;
      store.close();
      rmSync(data, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });

  it.each(['normal', 'adopt'])('starts a %s worker under a restart that takes over an unverified Stop', mode => {
    const data = mkdtempSync(join(tmpdir(), 'botmux-start-operation-'));
    const store = new SessionContractStore(data, 'app_test');
    try {
      const ds = makeDs(mode === 'adopt' ? {
        adoptedFrom: { tmuxTarget: 'bmx-start-operation:0.0', originalCliPid: 23456, sessionId: 'fixture-adopted', cliId: 'codex', cwd: REPO },
      } : undefined);
      const controller = new SessionController(ds, store); const worker = controller.bindWorker(1).worker;
      controller.reserveBinding('binding-old', worker);
      controller.bindRuntime('binding-old', worker, { backend: 'tmux', physicalId: '111:start', nativeSessionId: 'native-old', proof: 'process_start' });
      const execution = controller.admitInput('om_stopped_turn');
      const stop = controller.beginControl('cancel', undefined, execution).operation;
      controller.controlStarted(stop.operationId); controller.controlResult(stop.operationId, 'uncertain');
      contractController.value = controller;
      const child = makeFakeWorker(); const send = child.send; forkMock.mockImplementationOnce(() => child);
      if (mode === 'adopt') forkAdoptWorker(ds, { prompt: '' });
      else forkWorker(ds, '');
      const init = send.mock.calls[0][0];
      expect(init.type).toBe('init');
      expect(init.structuredNoticeAck).toBe(true);
      expect(controller.operation()).toMatchObject({ kind: 'restart', operationId: init.restartAttemptId });
      expect(controller.operation(stop.operationId)).toMatchObject({ phase: 'uncertain', error: 'superseded_by_restart' });
    } finally {
      contractController.value = undefined; store.close(); rmSync(data, { recursive: true, force: true });
    }
  });
  it.each(['normal', 'adopt'])('resumes a %s worker over a timed-out requested restart and starts the next restart afresh', async mode => {
    vi.useFakeTimers();
    __testOnly_resetRestartCoordinator();
    const data = mkdtempSync(join(tmpdir(), 'botmux-resume-supersedes-restart-'));
    const store = new SessionContractStore(data, 'app_test');
    try {
      const ds = makeDs(mode === 'adopt' ? {
        adoptedFrom: { tmuxTarget: 'bmx-resume-restart:0.0', originalCliPid: 23456, sessionId: 'fixture-adopted', cliId: 'codex', cwd: REPO },
      } : undefined);
      ds.workerGeneration = 1; ds.session.workerGeneration = 1; ds.hasHistory = true;
      const initialWorker = makeFakeWorker(); ds.worker = initialWorker;
      const controller = new SessionController(ds, store); const oldWorker = controller.bindWorker(1).worker;
      controller.reserveBinding('binding-before-restart', oldWorker);
      controller.bindRuntime('binding-before-restart', oldWorker, { backend: 'tmux', physicalId: '111:start', nativeSessionId: 'native-old', proof: 'process_start' });
      const suspend = controller.beginControl('suspend').operation; controller.controlStarted(suspend.operationId);
      controller.controlResult(suspend.operationId, 'confirmed');
      contractController.value = controller;
      setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
      const firstNotify = vi.fn();
      const first = requestSessionRestart(ds, { source: 'cli_crash', notify: firstNotify })!;
      await vi.advanceTimersByTimeAsync(40_001);
      expect(controller.operation(first.attemptId)).toMatchObject({ kind: 'restart', phase: 'uncertain' });

      ds.worker = null;
      const child = makeFakeWorker(); const send = child.send; forkMock.mockImplementationOnce(() => child);
      if (mode === 'adopt') expect(forkAdoptWorker(ds, { prompt: '' })).toBe('accepted');
      else expect(forkWorker(ds, '', { resume: true, restartAttemptId: first.attemptId })).toBe(true);
      const init = send.mock.calls[0][0];
      const resumeId = init.restartAttemptId as string;
      expect(init.type).toBe('init');
      expect(resumeId).not.toBe(first.attemptId);
      expect(controller.operation()).toMatchObject({ kind: 'resume', operationId: resumeId });
      for (let i = 0; i < 8; i++) await Promise.resolve();
      expect(firstNotify.mock.calls.map(([status]) => status)).toEqual(['in_progress', 'timed_out', 'cancelled']);
      expect(isSessionRestartInFlight(ds)).toBe(false);

      controller.reserveBinding('binding-resumed-worker', init.sessionContract.worker);
      const bound = controller.bindRuntime('binding-resumed-worker', init.sessionContract.worker, {
        backend: 'tmux', physicalId: '222:start', nativeSessionId: mode === 'adopt' ? 'fixture-adopted' : 'native-resume', proof: 'process_start',
      }, resumeId);
      expect(bound.phase).toBe('starting');
      controller.controlResult(resumeId, 'confirmed');
      expect(store.read(controller.ref)?.lifecycle).toBe('active');

      // This case exercises daemon recovery/coordinator state, not the user entry
      // point (which rejects traditional adoption before reaching the pool).
      const second = requestSessionRestart(ds, { source: 'cli_crash', notify: vi.fn() })!;
      expect(second.joined).toBe(false);
      expect(second.attemptId).not.toBe(first.attemptId);
      expect(second.attemptId).not.toBe(resumeId);
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'restart', attemptId: second.attemptId }));
      expect(controller.operation(second.attemptId)).toMatchObject({ kind: 'restart', phase: 'applying' });
    } finally {
      __testOnly_resetRestartCoordinator();
      contractController.value = undefined;
      setActiveSessionsRegistry(undefined);
      store.close(); rmSync(data, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });
});

describe('TraeX empty-pool launch refusal', () => {
  function blockOnTraexCatalog(): void {
    vi.mocked(getBot).mockImplementation(() => defaultBot({
      cliId: 'traex', wrapperCli: undefined, model: 'auto',
      traexAutoModel: { enabled: true, models: [], catalogUnavailable: true },
    }));
  }

  it.each([
    { name: 'new topic', resumeOrTurnId: { turnId: 'om_catalog_new' } },
    { name: 'restored session', resumeOrTurnId: { resume: true, turnId: 'om_catalog_restore' } },
  ])('rejects a $name before any worker or model launch and reports the admission failure', ({ resumeOrTurnId }) => {
    blockOnTraexCatalog();
    const ds = makeDs({ session: { ...makeDs().session, cliId: 'traex', agentFrozen: true } });
    const onAdmission = vi.fn();
    const onAdmissionBlocked = vi.fn();
    const turnId = resumeOrTurnId.turnId;
    expect(forkWorker(ds, 'do not launch', resumeOrTurnId, { onAdmission, onAdmissionBlocked })).toBe(true);
    expect(onAdmission).toHaveBeenCalledWith('rejected');
    expect(onAdmissionBlocked).toHaveBeenCalledWith({
      turnId,
      content: tr('worker.traex_auto_model.catalog_empty', {}, botLocale(getBot(ds.larkAppId).config)),
    });
    expect(forkMock).not.toHaveBeenCalled();
    expect(ds.worker).toBeNull();
  });

  it('still permits a live persistent-backend reattach without launching a model', () => {
    blockOnTraexCatalog();
    const ds = makeDs({ session: { ...makeDs().session, cliId: 'traex', agentFrozen: true } });
    expect(forkWorker(ds, '', { resume: true }, { reattachLiveBackend: true })).toBe(true);
    expect(forkMock).toHaveBeenCalledOnce();
    expect(ds.initConfig?.model).toBeUndefined();
    expect(ds.initConfig?.traexAutoModel).toBeUndefined();
  });

  it('rejects an in-place restart before IPC and reports catalog_empty through the restart failure path', async () => {
    blockOnTraexCatalog();
    const worker = makeFakeWorker();
    const ds = makeDs({
      session: { ...makeDs().session, cliId: 'traex', agentFrozen: true, model: 'core' },
      worker, workerReady: true,
      initConfig: { cliId: 'traex', model: 'core', traexAutoModel: { enabled: true, models: ['core'] } } as any,
    });
    const sessionReply = vi.fn(async () => 'om_catalog_restart_failed');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => REPO, getActiveCount: () => 1,
      closeSession: vi.fn(), loadScheduledTaskForIdentity });
    const notify = vi.fn(async () => {});
    __testOnly_resetRestartCoordinator();
    try {
      const result = requestSessionRestart(ds, { source: 'slash', notify });
      expect(result?.startFailure).toBeDefined();
      expect(worker.send).not.toHaveBeenCalled();
      expect(forkMock).not.toHaveBeenCalled();
      expect(ds.workerReady).toBe(true);
      await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('failed', expect.any(String)));
      const expected = tr('worker.traex_auto_model.catalog_empty', {}, botLocale(getBot(ds.larkAppId).config));
      expect(sessionReply.mock.calls.some(call => call[1] === expected)).toBe(true);
    } finally {
      __testOnly_resetRestartCoordinator();
    }
  });
});

describe('protected MCP env stays out of ordinary worker IPC', () => {
  it.each(['normal', 'adopt'])('redacts newly configured rejected env-source names from %s fork inheritance and worker policy', mode => {
    const trustedHome = mkdtempSync(join(tmpdir(), 'botmux-live-redaction-home-'));
    const configPath = join(trustedHome, 'global.json');
    vi.stubEnv('HOME', trustedHome);
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', configPath);
    vi.stubEnv('BOTMUX_SANDBOX', '0');
    vi.stubEnv('FIXTURE_LIVE_LEGACY_SECRET', 'inherited-legacy-secret');
    vi.stubEnv('FIXTURE_LIVE_REDACTED', 'inherited-redacted-secret');
    try {
      writeFileSync(configPath, '{}');
      invalidateGlobalConfigCache();
      expect(readGlobalConfig().protectedMcpCapabilities).toBeUndefined();
      // The daemon is already running when an operator adds a rejected legacy
      // source. Its recognizable names still need to reach the actual fork.
      writeFileSync(configPath, JSON.stringify({ protectedMcpCapabilities: {
        legacy: {
          secret: { source: 'env', name: 'FIXTURE_LIVE_LEGACY_SECRET' },
          isolation: { redactEnv: ['FIXTURE_LIVE_REDACTED'] },
        },
      } }));
      invalidateGlobalConfigCache();
      vi.mocked(getBot).mockImplementation(() => defaultBot({
        env: { FIXTURE_LIVE_LEGACY_SECRET: 'bot-reintroduced-secret', SAFE_VISIBLE_VALUE: 'visible' },
      }));
      const ds = makeDs(mode === 'adopt' ? {
        adoptedFrom: {
          tmuxTarget: 'bmx-live-redaction:0.0', originalCliPid: 23456,
          sessionId: 'fixture-adopted', cliId: 'codex', cwd: REPO,
        },
      } : undefined);
      if (mode === 'adopt') forkAdoptWorker(ds, { prompt: 'live env redaction' });
      else forkWorker(ds, 'live env redaction');
      const env = forkMock.mock.calls.at(-1)![2].env;
      const init = (ds.worker as any).send.mock.calls[0][0];
      expect(env.FIXTURE_LIVE_LEGACY_SECRET).toBeUndefined();
      expect(env.FIXTURE_LIVE_REDACTED).toBeUndefined();
      expect(init.protectedMcpPolicy.redactEnv).toEqual(expect.arrayContaining([
        'FIXTURE_LIVE_LEGACY_SECRET', 'FIXTURE_LIVE_REDACTED',
      ]));
      expect(init.env?.FIXTURE_LIVE_LEGACY_SECRET).toBeUndefined();
      if (mode === 'normal') expect(init.env).toEqual({ SAFE_VISIBLE_VALUE: 'visible' });
      expect(JSON.stringify(init)).not.toContain('bot-reintroduced-secret');
    } finally {
      vi.unstubAllEnvs();
      invalidateGlobalConfigCache();
      rmSync(trustedHome, { recursive: true, force: true });
    }
  });

  it('removes daemon-protected values from the initial worker payload after live bot reinjection', () => {
    const trustedHome = mkdtempSync(join(tmpdir(), 'botmux-lifecycle-secret-home-'));
    const configPath = join(trustedHome, '.botmux', 'config.json');
    mkdirSync(join(trustedHome, '.botmux', 'protected-secrets'), { recursive: true, mode: 0o700 });
    writeFileSync(join(trustedHome, '.botmux', 'protected-secrets', 'fixture.key'),
      'fixture-file-secret', { mode: 0o600 });
    writeFileSync(configPath, JSON.stringify({
      protectedMcpCapabilities: {
        'fixture.secret.v1': {
          enabled: true,
          allowedPluginIds: ['demo'],
          secret: { source: 'file', path: '.botmux/protected-secrets/fixture.key' },
          containmentProfile: 'local-stdio-secret-v1',
          isolation: { redactEnv: ['FIXTURE_PROTECTED_SECRET', 'FIXTURE_PROTECTED_REDACTED'] },
        },
      },
    }), { mode: 0o600 });
    vi.stubEnv('HOME', trustedHome);
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', configPath);
    try {
      vi.mocked(getBot).mockImplementation(() => defaultBot({
        env: {
          FIXTURE_PROTECTED_SECRET: 'reintroduced-secret',
          FIXTURE_PROTECTED_REDACTED: 'reintroduced-token',
          SAFE_VISIBLE_VALUE: 'visible',
        },
      }));
      const ds = makeDs();

      forkWorker(ds, 'ordinary protected env payload', { turnId: 'om_protected_init' });

      const worker = forkMock.mock.results.at(-1)!.value;
      const init = vi.mocked(worker.send).mock.calls[0][0];
      expect(init.type).toBe('init');
      expect(init.env).toEqual({ SAFE_VISIBLE_VALUE: 'visible' });
      expect(JSON.stringify(init)).not.toContain('reintroduced-secret');
      expect(JSON.stringify(init)).not.toContain('reintroduced-token');
      expect(JSON.stringify(init)).not.toContain('fixture-file-secret');
    } finally {
      vi.unstubAllEnvs();
      rmSync(trustedHome, { recursive: true, force: true });
    }
  });
});

describe('protected HTTP egress policy freezing at worker preparation', () => {
  const ownerDiagnostics = vi.fn();
  beforeEach(() => initWorkerPool({
    onOwnerDiagnostic: ownerDiagnostics, sessionReply: vi.fn(async () => 'om_reply'),
    getSessionWorkingDir: () => REPO, getActiveCount: () => 1, closeSession: vi.fn(),
    loadScheduledTaskForIdentity,
  }));
  const policy = {
    id: 'fixture.write.v1',
    targets: [{
      scheme: 'https' as const,
      host: 'fixture.internal.example',
      port: 443,
      denyRoutes: [{ methods: ['POST'], path: '/v1/items/update' }],
    }],
  };

  it('rejects feedback maintenance before reading bot configuration or starting protected DNS', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-maintenance-before-freeze-'));
    const previousDataDir = config.session.dataDir;
    config.session.dataDir = dataDir;
    try {
      writeFileSync(join(dataDir, 'feedback-maintenance.json'), JSON.stringify({
        migrationId: 'fixture', state: 'draining', generation: 1,
        participants: [], blockers: [],
      }));
      const ds = makeDs();
      const onAdmission = vi.fn();

      expect(forkWorker(ds, 'maintenance opening', false, { onAdmission })).toBe(false);

      expect(onAdmission.mock.calls).toEqual([['rejected']]);
      expect(getBot).not.toHaveBeenCalled();
      expect(collectProtectedHttpEgressPoliciesMock).not.toHaveBeenCalled();
      expect(resolveProtectedHttpEgressTargetsMock).not.toHaveBeenCalled();
      expect(forkMock).not.toHaveBeenCalled();
      expect(ds.session.protectedHttpEgressPolicy).toBeUndefined();
    } finally {
      config.session.dataDir = previousDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('rechecks feedback maintenance after DNS before persisting a policy or creating a worker', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-maintenance-during-freeze-'));
    const previousDataDir = config.session.dataDir;
    config.session.dataDir = dataDir;
    let resolveDns!: (addresses: string[][]) => void;
    const dns = new Promise<string[][]>(resolve => { resolveDns = resolve; });
    collectProtectedHttpEgressPoliciesMock.mockReturnValue([{
      pluginId: 'fixture-plugin',
      capabilityId: 'fixture.actor-write.v1',
      policy,
      policyDigest: 'd'.repeat(64),
    }]);
    resolveProtectedHttpEgressTargetsMock.mockReturnValue(dns);
    vi.mocked(getBot).mockImplementation(() => defaultBot({ plugins: ['fixture-plugin'] }));
    try {
      const ds = makeDs();
      const onAdmission = vi.fn();

      expect(forkWorker(ds, 'opening before maintenance', false, { onAdmission })).toBe(true);
      expect(resolveProtectedHttpEgressTargetsMock).toHaveBeenCalledTimes(1);
      expect(forkMock).not.toHaveBeenCalled();
      writeFileSync(join(dataDir, 'feedback-maintenance.json'), JSON.stringify({
        migrationId: 'fixture', state: 'draining', generation: 1,
        participants: [], blockers: [],
      }));
      resolveDns([['10.20.30.40']]);
      await vi.waitFor(() => expect(onAdmission.mock.calls).toEqual([['rejected']]));

      expect(forkMock).not.toHaveBeenCalled();
      expect(sessionStore.updateSession).not.toHaveBeenCalled();
      expect(ds.session.protectedHttpEgressPolicy).toBeUndefined();
    } finally {
      resolveDns([['10.20.30.40']]);
      await dns;
      config.session.dataDir = previousDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('freezes the enabled plugin policy into worker init even when no actor capability is enabled', async () => {
    collectProtectedHttpEgressPoliciesMock.mockReturnValue([{
      pluginId: 'fixture-plugin',
      capabilityId: 'fixture.actor-write.v1',
      policy,
      policyDigest: 'd'.repeat(64),
    }]);
    resolveProtectedHttpEgressTargetsMock.mockResolvedValue([['10.20.30.40', '2001:db8::40']]);
    vi.mocked(getBot).mockImplementation(() => defaultBot({ plugins: ['fixture-plugin'] }));
    const ds = makeDs();

    expect(forkWorker(ds, 'protected egress', { turnId: 'om_egress_init' })).toBe(true);
    await vi.waitFor(() => expect(forkMock).toHaveBeenCalledTimes(1));

    const worker = forkMock.mock.results.at(-1)!.value;
    const init = vi.mocked(worker.send).mock.calls[0][0];
    expect(init.protectedHttpEgressPolicy).toEqual({
      pluginId: 'fixture-plugin',
      capabilityId: 'fixture.actor-write.v1',
      policy,
      policyDigest: 'd'.repeat(64),
      frozenAddresses: [['10.20.30.40', '2001:db8::40']],
    });
    expect(init.protectedLoopbackProxyAttestation).toEqual({
      secret: expect.stringMatching(/^[a-f0-9]{64}$/),
      workerGeneration: ds.workerGeneration,
    });
    expect(ds.protectedLoopbackProxyAttestation).toEqual(init.protectedLoopbackProxyAttestation);
    expect(JSON.stringify(init.env ?? {})).not.toContain(init.protectedLoopbackProxyAttestation.secret);
    expect(init.protectedMcpPolicy.capabilities).toEqual([]);
  });

  it('does not retrofit a newly enabled protected egress policy onto a legacy resumed session', () => {
    collectProtectedHttpEgressPoliciesMock.mockReturnValue([{
      pluginId: 'fixture-plugin',
      capabilityId: 'fixture.actor-write.v1',
      policy,
      policyDigest: 'd'.repeat(64),
    }]);
    vi.mocked(getBot).mockImplementation(() => defaultBot({ plugins: ['fixture-plugin'] }));
    resolveProtectedHttpEgressTargetsMock.mockResolvedValue([['10.20.30.40']]);
    const ds = makeDs({ hasHistory: true });

    expect(forkWorker(ds, 'legacy resume', true)).toBe(true);

    expect(collectProtectedHttpEgressPoliciesMock).not.toHaveBeenCalled();
    expect(resolveProtectedHttpEgressTargetsMock).not.toHaveBeenCalled();
    expect(ds.session.protectedHttpEgressPolicy).toBeNull();
    expect(sessionStore.updateSession).toHaveBeenCalledWith(ds.session);
    const worker = forkMock.mock.results.at(-1)!.value;
    expect(vi.mocked(worker.send).mock.calls[0][0]).toEqual(expect.objectContaining({
      type: 'init',
      protectedHttpEgressPolicy: undefined,
    }));
  });

  it('freezes the absence of protected egress on a fresh session', () => {
    collectProtectedHttpEgressPoliciesMock.mockReturnValue([]);
    const ds = makeDs();

    expect(forkWorker(ds, 'fresh unprotected session', { turnId: 'om_unprotected' })).toBe(true);

    expect(ds.session.protectedHttpEgressPolicy).toBeNull();
    expect(sessionStore.updateSession).toHaveBeenCalledWith(ds.session);
    const worker = forkMock.mock.results.at(-1)!.value;
    expect(vi.mocked(worker.send).mock.calls[0][0]).toEqual(expect.objectContaining({
      type: 'init',
      protectedHttpEgressPolicy: undefined,
    }));
  });

  it('persists the frozen protected egress policy on a fresh session', async () => {
    collectProtectedHttpEgressPoliciesMock.mockReturnValue([{
      pluginId: 'fixture-plugin',
      capabilityId: 'fixture.actor-write.v1',
      policy,
      policyDigest: 'd'.repeat(64),
    }]);
    vi.mocked(getBot).mockImplementation(() => defaultBot({ plugins: ['fixture-plugin'] }));
    resolveProtectedHttpEgressTargetsMock.mockResolvedValue([['10.20.30.40']]);
    const ds = makeDs();

    expect(forkWorker(ds, 'fresh protected session', { turnId: 'om_fresh' })).toBe(true);
    await vi.waitFor(() => expect(forkMock).toHaveBeenCalledTimes(1));

    expect(ds.session.protectedHttpEgressPolicy).toEqual({
      pluginId: 'fixture-plugin',
      capabilityId: 'fixture.actor-write.v1',
      policy,
      policyDigest: 'd'.repeat(64),
      frozenAddresses: [['10.20.30.40']],
    });
  });

  it('reuses a session-frozen protected egress policy without resolving DNS again', () => {
    const frozen = {
      pluginId: 'fixture-plugin',
      capabilityId: 'fixture.actor-write.v1',
      policy,
      policyDigest: 'd'.repeat(64),
      frozenAddresses: [['10.20.30.40']],
    };
    collectProtectedHttpEgressPoliciesMock.mockReturnValue([{
      pluginId: 'replacement-plugin',
      capabilityId: 'replacement.actor-write.v1',
      policy: { ...policy, id: 'replacement.write.v1' },
      policyDigest: 'e'.repeat(64),
    }]);
    resolveProtectedHttpEgressTargetsMock.mockResolvedValue([['10.99.99.99']]);
    const ds = makeDs({ hasHistory: true });
    ds.session.protectedHttpEgressPolicy = structuredClone(frozen);

    expect(forkWorker(ds, 'protected resume', true)).toBe(true);

    expect(collectProtectedHttpEgressPoliciesMock).not.toHaveBeenCalled();
    expect(resolveProtectedHttpEgressTargetsMock).not.toHaveBeenCalled();
    const worker = forkMock.mock.results.at(-1)!.value;
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'init',
      protectedHttpEgressPolicy: frozen,
    }));
  });

  it('keeps a session-frozen absence when a policy is enabled before resume', () => {
    collectProtectedHttpEgressPoliciesMock.mockReturnValue([{
      pluginId: 'fixture-plugin',
      capabilityId: 'fixture.actor-write.v1',
      policy,
      policyDigest: 'd'.repeat(64),
    }]);
    const ds = makeDs({ hasHistory: true });
    ds.session.protectedHttpEgressPolicy = null;

    expect(forkWorker(ds, 'unprotected resume', { resume: true })).toBe(true);

    expect(ds.session.protectedHttpEgressPolicy).toBeNull();
    expect(collectProtectedHttpEgressPoliciesMock).not.toHaveBeenCalled();
    expect(resolveProtectedHttpEgressTargetsMock).not.toHaveBeenCalled();
    const worker = forkMock.mock.results[0]!.value;
    expect(vi.mocked(worker.send).mock.calls[0][0]).toMatchObject({
      type: 'init',
      protectedHttpEgressPolicy: undefined,
    });
  });

  it('fails closed before child creation when the protected egress freeze cannot be persisted', async () => {
    collectProtectedHttpEgressPoliciesMock.mockReturnValue([{
      pluginId: 'fixture-plugin',
      capabilityId: 'fixture.actor-write.v1',
      policy,
      policyDigest: 'd'.repeat(64),
    }]);
    vi.mocked(getBot).mockImplementation(() => defaultBot({ plugins: ['fixture-plugin'] }));
    resolveProtectedHttpEgressTargetsMock.mockResolvedValue([['10.20.30.40']]);
    vi.mocked(sessionStore.updateSession).mockImplementation(session => {
      if (session.protectedHttpEgressPolicy !== undefined) {
        throw new Error('protected egress disk full');
      }
    });
    const ds = makeDs();
    const onAdmissionBlocked = vi.fn();

    expect(forkWorker(ds, 'protected persistence failure', { turnId: 'om_persist_fail' }, {
      onAdmissionBlocked,
    })).toBe(true);
    await vi.waitFor(() => expect(onAdmissionBlocked).toHaveBeenCalled());

    expect(onAdmissionBlocked).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.any(String),
      turnId: 'om_persist_fail',
    }));
    expect(ownerDiagnostics).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      kind: 'startup_failure', reason: expect.stringContaining('protected egress disk full'),
    }));
    expect(onAdmissionBlocked.mock.calls[0]?.[0].content).not.toContain('protected egress disk full');
    expect(ds.session.protectedHttpEgressPolicy).toBeUndefined();
    expect(forkMock).not.toHaveBeenCalled();
  });

  it('keeps a durable protected egress policy reloaded after a concurrent freeze conflict', async () => {
    const currentPolicy = {
      pluginId: 'current-plugin',
      capabilityId: 'current.actor-write.v1',
      policy: { ...policy, id: 'current.write.v1' },
      policyDigest: 'c'.repeat(64),
    };
    const durablePolicy = {
      pluginId: 'durable-plugin',
      capabilityId: 'durable.actor-write.v1',
      policy: { ...policy, id: 'durable.write.v1' },
      policyDigest: 'a'.repeat(64),
      frozenAddresses: [['10.10.10.10']],
    };
    collectProtectedHttpEgressPoliciesMock.mockReturnValue([currentPolicy]);
    resolveProtectedHttpEgressTargetsMock.mockResolvedValue([['10.20.30.40']]);
    vi.mocked(getBot).mockImplementation(() => defaultBot({ plugins: ['current-plugin'] }));
    const ds = makeDs();
    const blocked = vi.fn();
    let firstFreeze = true;
    vi.mocked(sessionStore.updateSession).mockImplementation(session => {
      if (firstFreeze && session.protectedHttpEgressPolicy !== undefined) {
        firstFreeze = false;
        session.protectedHttpEgressPolicy = structuredClone(durablePolicy);
        throw new Error('Session changed concurrently; routing write refused');
      }
    });

    expect(forkWorker(ds, 'first', { turnId: 'om_first' }, {
      onAdmissionBlocked: blocked,
    })).toBe(true);
    await vi.waitFor(() => expect(blocked).toHaveBeenCalled());
    expect(ds.session.protectedHttpEgressPolicy).toEqual(durablePolicy);

    expect(forkWorker(ds, 'retry', { turnId: 'om_retry' })).toBe(true);
    await vi.waitFor(() => expect(forkMock).toHaveBeenCalledTimes(1));
    expect(resolveProtectedHttpEgressTargetsMock).toHaveBeenCalledTimes(1);
    expect(vi.mocked(forkMock.mock.results[0]!.value.send).mock.calls[0][0])
      .toEqual(expect.objectContaining({ protectedHttpEgressPolicy: durablePolicy }));
  });

  it('keeps a durable frozen absence reloaded after a concurrent freeze conflict', () => {
    const ds = makeDs();
    vi.mocked(sessionStore.getSessionFresh).mockImplementation(() => ({
      ...structuredClone(ds.session),
      protectedHttpEgressPolicy: null,
    }));
    vi.mocked(sessionStore.updateSession).mockImplementation(session => {
      if (session.protectedHttpEgressPolicy === null) {
        throw new Error('Session changed concurrently; routing write refused');
      }
    });

    expect(() => forkWorker(ds, 'concurrent unprotected freeze', { turnId: 'om_null_conflict' }))
      .toThrow('Session changed concurrently; routing write refused');
    expect(ds.session.protectedHttpEgressPolicy).toBeNull();
    expect(forkMock).not.toHaveBeenCalled();
  });

  it('fails closed before forking when more than one enabled plugin declares a policy', () => {
    collectProtectedHttpEgressPoliciesMock.mockReturnValue([
      {
        pluginId: 'fixture-one',
        capabilityId: 'fixture.actor-write.v1',
        policy,
        policyDigest: '1'.repeat(64),
      },
      {
        pluginId: 'fixture-two',
        capabilityId: 'fixture.other-actor-write.v1',
        policy: { ...policy, id: 'fixture.other.v1' },
        policyDigest: '2'.repeat(64),
      },
    ]);
    vi.mocked(getBot).mockImplementation(() => defaultBot({ plugins: ['fixture-one', 'fixture-two'] }));

    expect(() => forkWorker(makeDs(), 'ambiguous egress', { turnId: 'om_egress_many' }))
      .toThrow('multiple_protected_http_egress_policies');
    expect(forkMock).not.toHaveBeenCalled();
    expect(resolveProtectedHttpEgressTargetsMock).not.toHaveBeenCalled();
  });

  it('surfaces DNS freeze failure through the caller-owned admission notice lane', async () => {
    collectProtectedHttpEgressPoliciesMock.mockReturnValue([{
      pluginId: 'fixture-plugin',
      capabilityId: 'fixture.actor-write.v1',
      policy,
      policyDigest: 'd'.repeat(64),
    }]);
    resolveProtectedHttpEgressTargetsMock.mockRejectedValue(new Error('dns unavailable'));
    vi.mocked(getBot).mockImplementation(() => defaultBot({ plugins: ['fixture-plugin'] }));
    const onAdmission = vi.fn();
    const onAdmissionBlocked = vi.fn();

    expect(forkWorker(makeDs(), 'protected egress', { turnId: 'om_egress_dns' }, {
      onAdmission,
      onAdmissionBlocked,
    })).toBe(true);
    await vi.waitFor(() => expect(onAdmission).toHaveBeenCalledWith('rejected'));

    expect(onAdmissionBlocked).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.any(String),
      turnId: 'om_egress_dns',
    }));
    expect(ownerDiagnostics).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      kind: 'startup_failure', reason: expect.stringContaining('dns unavailable'),
    }));
    expect(onAdmissionBlocked.mock.calls[0]?.[0].content).not.toContain('dns unavailable');
    expect(forkMock).not.toHaveBeenCalled();
  });

  it('removes DNS followers before rejecting them when target resolution fails', async () => {
    collectProtectedHttpEgressPoliciesMock.mockReturnValue([{
      pluginId: 'fixture-plugin',
      capabilityId: 'fixture.actor-write.v1',
      policy,
      policyDigest: 'd'.repeat(64),
    }]);
    let failLookup!: (error: Error) => void;
    resolveProtectedHttpEgressTargetsMock.mockReturnValue(new Promise((_, reject) => {
      failLookup = reject;
    }));
    vi.mocked(getBot).mockImplementation(() => defaultBot({ plugins: ['fixture-plugin'] }));
    const ds = makeDs();
    const followerAdmissions: string[] = [];
    const durabilityEvents: string[] = [];
    const followerBlocked = vi.fn();

    expect(forkWorker(ds, 'opening', { turnId: 'om_dns_opening' })).toBe(true);
    expect(forkWorker(ds, 'follower', { turnId: 'om_dns_follower' }, {
      onAdmission: admission => {
        followerAdmissions.push(admission);
        if (admission === 'rejected') durabilityEvents.push('follower rejected');
      },
      onAdmissionBlocked: followerBlocked,
    })).toBe(true);
    const followerTailId = ds.session.queuedActivationTail?.[0]?.id;
    expect(followerTailId).toBeTruthy();
    vi.mocked(sessionStore.updateSession).mockImplementation(session => {
      if (!session.queuedActivationTail?.some(entry => entry.id === followerTailId)) {
        durabilityEvents.push('cleanup persisted');
      }
    });

    failLookup(new Error('dns unavailable'));
    await vi.waitFor(() => expect(followerAdmissions).toEqual(['deferred', 'rejected']));

    expect(durabilityEvents.slice(0, 2)).toEqual(['cleanup persisted', 'follower rejected']);
    expect(ds.session.queuedActivationTail?.some(entry => entry.id === followerTailId)).toBeFalsy();
    expect(followerBlocked).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.any(String),
      turnId: 'om_dns_follower',
    }));
    expect(ownerDiagnostics).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      kind: 'startup_failure', reason: expect.stringContaining('dns unavailable'),
    }));
    expect(followerBlocked.mock.calls[0]?.[0].content).not.toContain('dns unavailable');
    expect(forkMock).not.toHaveBeenCalled();
  });

  it('durably queues a concurrent input behind one pending DNS freeze and forks exactly once', async () => {
    standaloneBinaryMock.mockReturnValue(true);
    collectProtectedHttpEgressPoliciesMock.mockReturnValue([{
      pluginId: 'fixture-plugin',
      capabilityId: 'fixture.actor-write.v1',
      policy,
      policyDigest: 'd'.repeat(64),
    }]);
    let finishLookup!: (addresses: string[][]) => void;
    resolveProtectedHttpEgressTargetsMock.mockReturnValue(new Promise(resolve => {
      finishLookup = resolve;
    }));
    vi.mocked(getBot).mockImplementation(() => defaultBot({ plugins: ['fixture-plugin'] }));
    const ds = makeDs();
    const firstAdmission = vi.fn();
    const secondAdmission = vi.fn();

    expect(forkWorker(ds, 'first protected turn', { turnId: 'om_egress_first' }, {
      onAdmission: firstAdmission,
    })).toBe(true);
    expect(forkWorker(ds, { content: 'second protected turn', isFollowUp: true }, {
      turnId: 'om_egress_second',
    }, { onAdmission: secondAdmission })).toBe(true);

    expect(forkMock).not.toHaveBeenCalled();
    expect(ds.session.queuedActivationTail).toEqual([
      expect.objectContaining({
        userPrompt: 'second protected turn',
        turnId: 'om_egress_second',
        cliInput: expect.objectContaining({ content: 'second protected turn', isFollowUp: true }),
      }),
    ]);
    expect(secondAdmission).toHaveBeenCalledWith('deferred');
    const queuedFollowUp = ds.session.queuedActivationTail![0]!.cliInput;

    finishLookup([['10.20.30.40']]);
    await vi.waitFor(() => expect(forkMock).toHaveBeenCalledTimes(1));

    const worker = forkMock.mock.results[0]!.value;
    expect(secondAdmission).toHaveBeenLastCalledWith('deferred');
    worker.emit('message', { type: 'worker_ipc_ready' });
    await vi.waitFor(() => expect(secondAdmission).toHaveBeenLastCalledWith('accepted'));
    const businessMessages = vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message.type !== 'worker_ipc_probe');
    expect(businessMessages[0]).toMatchObject({
      type: 'init',
      prompt: 'first protected turn',
      turnId: 'om_egress_first',
    });
    expect(businessMessages[1]).toMatchObject({
      type: 'message',
      content: 'second protected turn',
      turnId: 'om_egress_second',
    });
    // The live promotion stays slim; a later cold recovery of this exact queued
    // payload restores its declarations instead of losing them at the rebuilds.
    const cold = prepareFollowUpReforkInput(ds, queuedFollowUp);
    expect(cold.content).toContain(`<session_id>${ds.session.sessionId}</session_id>`);
    expect(cold.content).toContain('<botmux_formatting>');
  });

  it.each([true, { resume: true, turnId: 'om_dns_resume' }] as const)(
    'keeps a nonempty resume behind the pending DNS freeze (%j)', async resume => {
      standaloneBinaryMock.mockReturnValue(true);
      collectProtectedHttpEgressPoliciesMock.mockReturnValue([{
        pluginId: 'fixture-plugin',
        capabilityId: 'fixture.actor-write.v1',
        policy,
        policyDigest: 'd'.repeat(64),
      }]);
      let finishLookup!: (addresses: string[][]) => void;
      resolveProtectedHttpEgressTargetsMock.mockReturnValue(new Promise(resolve => {
        finishLookup = resolve;
      }));
      const ds = makeDs();
      ds.session.sessionId = `sid-dns-resume-${typeof resume}`;
      const admissions: string[] = [];

      forkWorker(ds, 'opening protected turn', { turnId: 'om_dns_opening' });
      // Resume observers reuse the in-flight snapshot even if live plugins
      // have changed; re-reading them would lose the pending opening's policy.
      collectProtectedHttpEgressPoliciesMock.mockImplementation(() => {
        throw new Error('resume must reuse pending policy');
      });
      forkWorker(ds, 'resumed follower', resume, {
        onAdmission: admission => admissions.push(admission),
      });
      const beforeDns = {
        worker: ds.worker,
        policy: ds.session.protectedHttpEgressPolicy,
        tail: structuredClone(ds.session.queuedActivationTail),
        admissions: [...admissions],
      };
      finishLookup([['10.20.30.40']]);
      await Promise.resolve();
      const worker = ds.worker as ReturnType<typeof makeFakeWorker>;
      worker.emit('message', { type: 'worker_ipc_ready' });
      await Promise.resolve();

      expect(beforeDns.worker).toBeNull();
      expect(beforeDns.policy).toBeUndefined();
      expect(beforeDns.admissions).toEqual(['deferred']);
      expect(beforeDns.tail).toEqual([
        expect.objectContaining({ userPrompt: 'resumed follower' }),
      ]);
      expect(admissions).toEqual(['deferred', 'accepted']);
      expect(forkMock).toHaveBeenCalledTimes(1);
      expect(collectProtectedHttpEgressPoliciesMock).toHaveBeenCalledTimes(1);
      expect(ds.session.protectedHttpEgressPolicy).toMatchObject({
        pluginId: 'fixture-plugin',
        policyDigest: 'd'.repeat(64),
        frozenAddresses: [['10.20.30.40']],
      });
      const messages = vi.mocked(worker.send).mock.calls
        .map(call => call[0]).filter(message => message.type !== 'worker_ipc_probe');
      expect(messages).toEqual([
        expect.objectContaining({ type: 'init', prompt: 'opening protected turn' }),
        expect.objectContaining({ type: 'message', content: 'resumed follower' }),
      ]);
    },
  );

  it.each([true, { resume: true }, false] as const)(
    'accepts an empty DNS waiter after the opening worker bootstraps (%j)', async resume => {
      standaloneBinaryMock.mockReturnValue(true);
      collectProtectedHttpEgressPoliciesMock.mockReturnValue([{
        pluginId: 'fixture-plugin',
        capabilityId: 'fixture.actor-write.v1',
        policy,
        policyDigest: 'd'.repeat(64),
      }]);
      let finishLookup!: (addresses: string[][]) => void;
      resolveProtectedHttpEgressTargetsMock.mockReturnValue(new Promise(resolve => {
        finishLookup = resolve;
      }));
      const ds = makeDs();
      ds.session.sessionId = `sid-empty-dns-waiter-${JSON.stringify(resume)}`;
      const admissions: string[] = [];

      forkWorker(ds, 'opening protected turn', { turnId: 'om_empty_waiter_opening' });
      forkWorker(ds, '', resume, { onAdmission: admission => admissions.push(admission) });
      const beforeDns = { worker: ds.worker, admissions: [...admissions] };
      finishLookup([['10.20.30.40']]);
      await Promise.resolve();
      const beforeBootstrap = [...admissions];
      const worker = ds.worker as ReturnType<typeof makeFakeWorker>;
      worker.emit('message', { type: 'worker_ipc_ready' });
      await Promise.resolve();

      expect(beforeDns).toEqual({ worker: null, admissions: ['deferred'] });
      expect(beforeBootstrap).toEqual(['deferred']);
      expect(admissions).toEqual(['deferred', 'accepted']);
      expect(ds.session.queuedActivationTail).toBeUndefined();
      expect(forkMock).toHaveBeenCalledTimes(1);
      expect(vi.mocked(worker.send).mock.calls.map(call => call[0])
        .filter(message => message.type !== 'worker_ipc_probe')).toEqual([
        expect.objectContaining({ type: 'init', prompt: 'opening protected turn' }),
      ]);
    },
  );

  it('rejects both resume messages and empty resume observers when pending DNS fails', async () => {
    collectProtectedHttpEgressPoliciesMock.mockReturnValue([{
      pluginId: 'fixture-plugin',
      capabilityId: 'fixture.actor-write.v1',
      policy,
      policyDigest: 'd'.repeat(64),
    }]);
    let failLookup!: (error: Error) => void;
    resolveProtectedHttpEgressTargetsMock.mockReturnValue(new Promise((_, reject) => {
      failLookup = reject;
    }));
    const ds = makeDs();
    ds.session.sessionId = 'sid-dns-resume-failure';
    const messageAdmissions: string[] = [];
    const observerAdmissions: string[] = [];
    const messageBlocked = vi.fn();
    const observerBlocked = vi.fn();
    const persistedTails: Array<typeof ds.session.queuedActivationTail> = [];
    vi.mocked(sessionStore.updateSession).mockImplementation(session => {
      persistedTails.push(structuredClone(session.queuedActivationTail));
    });

    forkWorker(ds, 'opening protected turn', { turnId: 'om_resume_failure_opening' });
    forkWorker(ds, 'resume message', { resume: true, turnId: 'om_resume_message' }, {
      onAdmission: admission => messageAdmissions.push(admission),
      onAdmissionBlocked: messageBlocked,
    });
    let observerError: unknown;
    try {
      forkWorker(ds, '', true, {
        onAdmission: admission => observerAdmissions.push(admission),
        onAdmissionBlocked: observerBlocked,
      });
    } catch (error) {
      observerError = error;
    }
    const beforeFailure = {
      message: [...messageAdmissions], observer: [...observerAdmissions], worker: ds.worker,
    };
    failLookup(new Error('dns unavailable'));
    await Promise.resolve();

    expect(observerError).toBeUndefined();
    expect(beforeFailure).toEqual({ message: ['deferred'], observer: ['deferred'], worker: null });
    expect(messageAdmissions).toEqual(['deferred', 'rejected']);
    expect(observerAdmissions).toEqual(['deferred', 'rejected']);
    expect(persistedTails).toContainEqual([
      expect.objectContaining({ userPrompt: 'resume message', turnId: 'om_resume_message' }),
    ]);
    expect(persistedTails.at(-1)).toBeUndefined();
    expect(ds.session.queuedActivationTail).toBeUndefined();
    expect(ds.session.protectedHttpEgressPolicy).toBeUndefined();
    expect(messageBlocked).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.any(String), turnId: 'om_resume_message',
    }));
    expect(ownerDiagnostics).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      kind: 'startup_failure', reason: expect.stringContaining('dns unavailable'),
    }));
    expect(messageBlocked.mock.calls[0]?.[0].content).not.toContain('dns unavailable');
    expect(observerBlocked).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.any(String),
    }));
    expect(ownerDiagnostics).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      kind: 'startup_failure', reason: expect.stringContaining('dns unavailable'),
    }));
    expect(observerBlocked.mock.calls[0]?.[0].content).not.toContain('dns unavailable');
    expect(forkMock).not.toHaveBeenCalled();
  });

  it('accepts an empty resume observer even when a message follower cannot be durably promoted', async () => {
    standaloneBinaryMock.mockReturnValue(true);
    collectProtectedHttpEgressPoliciesMock.mockReturnValue([{
      pluginId: 'fixture-plugin',
      capabilityId: 'fixture.actor-write.v1',
      policy,
      policyDigest: 'd'.repeat(64),
    }]);
    let finishLookup!: (addresses: string[][]) => void;
    resolveProtectedHttpEgressTargetsMock.mockReturnValue(new Promise(resolve => {
      finishLookup = resolve;
    }));
    const ds = makeDs();
    ds.session.sessionId = 'sid-empty-resume-promotion-failure';
    const messageAdmissions: string[] = [];
    const observerAdmissions: string[] = [];

    forkWorker(ds, 'opening protected turn', { turnId: 'om_promotion_opening' });
    forkWorker(ds, 'durable message follower', { turnId: 'om_promotion_follower' }, {
      onAdmission: admission => messageAdmissions.push(admission),
    });
    forkWorker(ds, '', { resume: true }, {
      onAdmission: admission => observerAdmissions.push(admission),
    });
    finishLookup([['10.20.30.40']]);
    await Promise.resolve();
    vi.mocked(sessionStore.updateSession).mockImplementation(session => {
      if (session.queuedActivationPending) throw new Error('promotion disk full');
    });
    const worker = ds.worker as ReturnType<typeof makeFakeWorker>;
    worker.emit('message', { type: 'worker_ipc_ready' });
    await Promise.resolve();

    expect(observerAdmissions).toEqual(['deferred', 'accepted']);
    expect(messageAdmissions).toEqual(['deferred', 'rejected']);
    expect(ds.session.queuedActivationTail).toEqual([
      expect.objectContaining({ userPrompt: 'durable message follower', turnId: 'om_promotion_follower' }),
    ]);
    expect(ds.session.queuedActivationPending).toBeFalsy();
    expect(vi.mocked(worker.send).mock.calls.map(call => call[0])
      .filter(message => message.type !== 'worker_ipc_probe')).toEqual([
      expect.objectContaining({ type: 'init', prompt: 'opening protected turn' }),
    ]);
  });

  it.each([null, { pluginId: 'replacement-plugin', policyDigest: 'e'.repeat(64) }] as const)(
    'keeps the frozen policy conflict guard ahead of pending resume admission (%j)', async replacement => {
      standaloneBinaryMock.mockReturnValue(true);
      collectProtectedHttpEgressPoliciesMock.mockReturnValue([{
        pluginId: 'fixture-plugin',
        capabilityId: 'fixture.actor-write.v1',
        policy,
        policyDigest: 'd'.repeat(64),
      }]);
      let finishLookup!: (addresses: string[][]) => void;
      resolveProtectedHttpEgressTargetsMock.mockReturnValue(new Promise(resolve => {
        finishLookup = resolve;
      }));
      const ds = makeDs();
      ds.session.sessionId = `sid-dns-frozen-conflict-${replacement === null ? 'null' : 'object'}`;
      const onAdmission = vi.fn();
      forkWorker(ds, 'opening protected turn', { turnId: 'om_conflict_opening' });
      ds.session.protectedHttpEgressPolicy = replacement === null ? null : {
        ...replacement, capabilityId: 'replacement.actor.v1', policy,
        frozenAddresses: [['10.99.99.99']],
      };
      let resumeError: unknown;
      try {
        forkWorker(ds, 'conflicting resume', true, { onAdmission });
      } catch (error) {
        resumeError = error;
      }
      delete ds.session.protectedHttpEgressPolicy;
      finishLookup([['10.20.30.40']]);
      await Promise.resolve();
      const worker = ds.worker as ReturnType<typeof makeFakeWorker>;
      worker.emit('message', { type: 'worker_ipc_ready' });
      await Promise.resolve();

      expect(resumeError).toEqual(new Error('protected_http_egress_policy_changed_during_freeze'));
      expect(onAdmission).not.toHaveBeenCalled();
      expect(ds.session.queuedActivationTail).toBeUndefined();
      expect(forkMock).toHaveBeenCalledTimes(1);
    },
  );

  it('refuses an ordinary follower when the pending DNS policy is disabled in live config', async () => {
    standaloneBinaryMock.mockReturnValue(true);
    collectProtectedHttpEgressPoliciesMock.mockReturnValue([{
      pluginId: 'fixture-plugin',
      capabilityId: 'fixture.actor-write.v1',
      policy,
      policyDigest: 'd'.repeat(64),
    }]);
    let finishLookup!: (addresses: string[][]) => void;
    resolveProtectedHttpEgressTargetsMock.mockReturnValue(new Promise(resolve => {
      finishLookup = resolve;
    }));
    const ds = makeDs();
    ds.session.sessionId = 'sid-dns-policy-disabled';
    const onAdmission = vi.fn();

    forkWorker(ds, 'opening protected turn', { turnId: 'om_disabled_opening' });
    collectProtectedHttpEgressPoliciesMock.mockReturnValue([]);
    let followerError: unknown;
    try {
      forkWorker(ds, 'ordinary follower', { turnId: 'om_disabled_follower' }, { onAdmission });
    } catch (error) {
      followerError = error;
    }
    const beforeDns = { worker: ds.worker, policy: ds.session.protectedHttpEgressPolicy };
    finishLookup([['10.20.30.40']]);
    await Promise.resolve();
    const worker = ds.worker as ReturnType<typeof makeFakeWorker>;
    worker.emit('message', { type: 'worker_ipc_ready' });
    await Promise.resolve();

    expect(beforeDns).toEqual({ worker: null, policy: undefined });
    expect(followerError).toEqual(new Error('protected_http_egress_policy_changed_during_freeze'));
    expect(onAdmission).not.toHaveBeenCalled();
    expect(ds.session.queuedActivationTail).toBeUndefined();
    expect(ds.session.protectedHttpEgressPolicy).toMatchObject({
      pluginId: 'fixture-plugin', policyDigest: 'd'.repeat(64),
      frozenAddresses: [['10.20.30.40']],
    });
    expect(forkMock).toHaveBeenCalledTimes(1);
    expect(vi.mocked(worker.send).mock.calls.map(call => call[0])
      .filter(message => message.type !== 'worker_ipc_probe')).toEqual([
      expect.objectContaining({ type: 'init', prompt: 'opening protected turn' }),
    ]);
  });

  it.each(['accepted', 'rejected'] as const)(
    'settles DNS waiters before an admission callback synchronously reenters forkWorker (%s)', async outcome => {
      standaloneBinaryMock.mockReturnValue(true);
      collectProtectedHttpEgressPoliciesMock.mockReturnValue([{
        pluginId: 'fixture-plugin',
        capabilityId: 'fixture.actor-write.v1',
        policy,
        policyDigest: 'd'.repeat(64),
      }]);
      let finishLookup!: (addresses: string[][]) => void;
      resolveProtectedHttpEgressTargetsMock.mockReturnValue(new Promise(resolve => {
        finishLookup = resolve;
      }));
      const ds = makeDs();
      ds.session.sessionId = `sid-dns-callback-reentry-${outcome}`;
      const observerAdmissions: string[] = [];
      const followerAdmissions: string[] = [];

      forkWorker(ds, 'opening protected turn', { turnId: 'om_callback_opening' });
      forkWorker(ds, outcome === 'accepted' ? '' : 'failed promotion follower', { resume: true }, {
        onAdmission: admission => {
          observerAdmissions.push(admission);
          if (admission === outcome) {
            forkWorker(ds, 'reentered follower', { turnId: 'om_callback_reentered' }, {
              onAdmission: next => followerAdmissions.push(next),
            });
          }
        },
      });
      finishLookup([['10.20.30.40']]);
      await Promise.resolve();
      if (outcome === 'rejected') {
        let failPromotion = true;
        vi.mocked(sessionStore.updateSession).mockImplementation(session => {
          if (failPromotion && session.queuedActivationPending) {
            failPromotion = false;
            throw new Error('promotion disk full');
          }
        });
      }
      const worker = ds.worker as ReturnType<typeof makeFakeWorker>;
      worker.emit('message', { type: 'worker_ipc_ready' });
      await Promise.resolve();

      expect(observerAdmissions).toEqual(['deferred', outcome]);
      expect(followerAdmissions).toEqual(outcome === 'accepted' ? ['accepted'] : ['deferred']);
      // With no durable owner the ordinary fork path may replace the worker;
      // its new init must carry the reentered input instead of parking it in a
      // settled DNS tail. A retained activation tail must keep the same FIFO.
      if (ds.worker !== worker) {
        ds.worker!.emit('message', { type: 'worker_ipc_ready' });
        await Promise.resolve();
      }
      if (outcome === 'rejected') {
        expect(ds.session.queuedActivationTail?.map(entry => entry.userPrompt))
          .toEqual(['failed promotion follower', 'reentered follower']);
        expect(promoteQueuedActivationTail(ds)).toBe(true);
        worker.emit('message', {
          type: 'queued_activation_submitted', sessionId: ds.session.sessionId,
          activationToken: ds.session.queuedActivationToken,
        });
        await Promise.resolve();
        expect(promoteQueuedActivationTail(ds)).toBe(true);
      }
      expect(ds.session.queuedActivationTail).toBeUndefined();
      expect(forkMock.mock.results.flatMap(result =>
        vi.mocked(result.value.send).mock.calls.map(call => call[0]))
        .filter(message => message.type === 'message'
          || (message.type === 'init' && message.prompt !== 'opening protected turn'))
        .map(message => message.type === 'init' ? message.prompt : message.content))
        .toEqual(outcome === 'accepted'
          ? ['reentered follower'] : ['failed promotion follower', 'reentered follower']);
    },
  );

  it('rejects and removes DNS followers when the standalone worker exits before IPC bootstrap', async () => {
    standaloneBinaryMock.mockReturnValue(true);
    collectProtectedHttpEgressPoliciesMock.mockReturnValue([{
      pluginId: 'fixture-plugin',
      capabilityId: 'fixture.actor-write.v1',
      policy,
      policyDigest: 'd'.repeat(64),
    }]);
    let finishFirstLookup!: (addresses: string[][]) => void;
    resolveProtectedHttpEgressTargetsMock
      .mockReturnValueOnce(new Promise(resolve => {
        finishFirstLookup = resolve;
      }))
      .mockResolvedValueOnce([['10.20.30.41']]);
    vi.mocked(getBot).mockImplementation(() => defaultBot({ plugins: ['fixture-plugin'] }));
    const ds = makeDs();
    const firstFollowerAdmission = vi.fn();
    const secondFollowerAdmission = vi.fn();

    expect(forkWorker(ds, 'opening protected turn', { turnId: 'om_egress_opening' })).toBe(true);
    expect(forkWorker(ds, 'first queued protected follower', {
      turnId: 'om_egress_follower_1',
    }, { onAdmission: firstFollowerAdmission })).toBe(true);
    expect(forkWorker(ds, 'second queued protected follower', {
      turnId: 'om_egress_follower_2',
    }, { onAdmission: secondFollowerAdmission })).toBe(true);
    expect(firstFollowerAdmission).toHaveBeenCalledWith('deferred');
    expect(secondFollowerAdmission).toHaveBeenCalledWith('deferred');
    const followerTailIds = ds.session.queuedActivationTail?.map(entry => entry.id) ?? [];
    expect(followerTailIds).toHaveLength(2);
    const unrelatedTail = admitQueuedActivationTail(ds, {
      userPrompt: 'unrelated queued turn',
      cliInput: { content: 'unrelated queued turn' },
      turnId: 'om_unrelated_tail',
    });

    finishFirstLookup([['10.20.30.40']]);
    await vi.waitFor(() => expect(forkMock).toHaveBeenCalledTimes(1));

    const persistedTailsAfterExit: Array<typeof ds.session.queuedActivationTail> = [];
    vi.mocked(sessionStore.updateSession).mockImplementation(session => {
      persistedTailsAfterExit.push(structuredClone(session.queuedActivationTail));
    });
    const firstWorker = forkMock.mock.results[0]!.value;
    firstWorker.emit('exit', 1, null);

    await vi.waitFor(() => expect(firstFollowerAdmission).toHaveBeenLastCalledWith('rejected'));
    expect(secondFollowerAdmission).toHaveBeenLastCalledWith('rejected');
    expect(ds.session.queuedActivationTail).toEqual([
      expect.objectContaining({ id: unrelatedTail.id, turnId: 'om_unrelated_tail' }),
    ]);
    expect(ds.session.queuedActivationTail?.some(entry => followerTailIds.includes(entry.id))).toBe(false);
    expect(persistedTailsAfterExit).toContainEqual([
      expect.objectContaining({ id: unrelatedTail.id, turnId: 'om_unrelated_tail' }),
    ]);

    expect(forkWorker(ds, 'retry protected turn', { turnId: 'om_egress_retry' })).toBe(true);
    await vi.waitFor(() => expect(forkMock).toHaveBeenCalledTimes(2));
    expect(resolveProtectedHttpEgressTargetsMock).toHaveBeenCalledTimes(1);
    const retryWorker = forkMock.mock.results[1]!.value;
    retryWorker.emit('message', { type: 'worker_ipc_ready' });
  });

  it('keeps a failed pre-ready follower cleanup pending until a later fork persists it', async () => {
    standaloneBinaryMock.mockReturnValue(true);
    collectProtectedHttpEgressPoliciesMock.mockReturnValue([{
      pluginId: 'fixture-plugin',
      capabilityId: 'fixture.actor-write.v1',
      policy,
      policyDigest: 'd'.repeat(64),
    }]);
    let finishFirstLookup!: (addresses: string[][]) => void;
    resolveProtectedHttpEgressTargetsMock
      .mockReturnValueOnce(new Promise(resolve => {
        finishFirstLookup = resolve;
      }))
      .mockResolvedValueOnce([['10.20.30.41']]);
    vi.mocked(getBot).mockImplementation(() => defaultBot({ plugins: ['fixture-plugin'] }));
    const ds = makeDs();
    const followerAdmissions: string[] = [];
    const followerBlocked = vi.fn();
    const durabilityEvents: string[] = [];

    expect(forkWorker(ds, 'opening protected turn', { turnId: 'om_egress_persist_opening' })).toBe(true);
    expect(forkWorker(ds, 'queued protected follower', {
      turnId: 'om_egress_persist_follower',
    }, {
      onAdmission: admission => {
        followerAdmissions.push(admission);
        if (admission === 'rejected') durabilityEvents.push('follower rejected');
      },
      onAdmissionBlocked: followerBlocked,
    })).toBe(true);
    expect(followerAdmissions).toEqual(['deferred']);
    const followerTailId = ds.session.queuedActivationTail?.[0]?.id;
    expect(followerTailId).toBeTruthy();

    finishFirstLookup([['10.20.30.40']]);
    await vi.waitFor(() => expect(forkMock).toHaveBeenCalledTimes(1));

    let cleanupWriteAttempts = 0;
    vi.mocked(sessionStore.updateSession).mockImplementation(session => {
      if (session.queuedActivationTail !== undefined) return;
      cleanupWriteAttempts += 1;
      if (cleanupWriteAttempts === 1) throw new Error('cleanup disk full');
      durabilityEvents.push('cleanup persisted');
    });
    const firstWorker = forkMock.mock.results[0]!.value;
    firstWorker.emit('exit', 1, null);

    expect(cleanupWriteAttempts).toBe(1);
    expect(followerAdmissions).toEqual(['deferred']);
    expect(ds.session.queuedActivationTail).toEqual([
      expect.objectContaining({ id: followerTailId, turnId: 'om_egress_persist_follower' }),
    ]);
    expect(followerBlocked).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.any(String),
      turnId: 'om_egress_persist_follower',
    }));
    expect(ownerDiagnostics).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      kind: 'startup_failure', reason: expect.stringContaining('cleanup persistence failed'),
    }));
    expect(followerBlocked.mock.calls[0]?.[0].content).not.toContain('cleanup persistence failed');
    expect(resolveProtectedHttpEgressTargetsMock).toHaveBeenCalledTimes(1);
    expect(forkMock).toHaveBeenCalledTimes(1);

    expect(forkWorker(ds, 'retry after cleanup failure', {
      turnId: 'om_egress_persist_retry',
    })).toBe(true);
    await vi.waitFor(() => expect(forkMock).toHaveBeenCalledTimes(2));
    expect(resolveProtectedHttpEgressTargetsMock).toHaveBeenCalledTimes(1);
    expect(cleanupWriteAttempts).toBeGreaterThanOrEqual(2);
    expect(followerAdmissions).toEqual(['deferred', 'rejected']);
    expect(durabilityEvents.slice(0, 2)).toEqual(['cleanup persisted', 'follower rejected']);
    expect(ds.session.queuedActivationTail?.some(entry => entry.id === followerTailId)).toBeFalsy();

    const retryWorker = forkMock.mock.results[1]!.value;
    retryWorker.emit('message', { type: 'worker_ipc_ready' });
  });

  it('reports a post-freeze preparation exception as preparation failure rather than DNS failure', async () => {
    collectProtectedHttpEgressPoliciesMock.mockReturnValue([{
      pluginId: 'fixture-plugin',
      capabilityId: 'fixture.actor-write.v1',
      policy,
      policyDigest: 'd'.repeat(64),
    }]);
    resolveProtectedHttpEgressTargetsMock.mockResolvedValue([['10.20.30.40']]);
    checkWorkerAdmissionMock.mockImplementation(() => {
      throw new Error('late preparation boom');
    });
    vi.mocked(getBot).mockImplementation(() => defaultBot({ plugins: ['fixture-plugin'] }));
    const onAdmissionBlocked = vi.fn();

    expect(forkWorker(makeDs(), 'protected egress', { turnId: 'om_egress_late' }, {
      onAdmissionBlocked,
    })).toBe(true);
    await vi.waitFor(() => expect(onAdmissionBlocked).toHaveBeenCalled());

    expect(onAdmissionBlocked).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.any(String),
      turnId: 'om_egress_late',
    }));
    expect(ownerDiagnostics).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      kind: 'startup_failure', reason: expect.stringContaining('Worker preparation failed after protected egress freeze: late preparation boom'),
    }));
    expect(onAdmissionBlocked.mock.calls[0]?.[0].content).not.toContain('Worker preparation failed after protected egress freeze: late preparation boom');
    expect(loggerErrorMock).toHaveBeenCalledWith(expect.stringContaining(
      'Worker preparation after protected HTTP egress freeze failed',
    ));
    expect(loggerErrorMock).not.toHaveBeenCalledWith(expect.stringContaining(
      'Protected HTTP egress target freeze failed',
    ));
    expect(forkMock).not.toHaveBeenCalled();
  });

  it('removes DNS followers before rejecting them when post-freeze preparation fails', async () => {
    collectProtectedHttpEgressPoliciesMock.mockReturnValue([{
      pluginId: 'fixture-plugin',
      capabilityId: 'fixture.actor-write.v1',
      policy,
      policyDigest: 'd'.repeat(64),
    }]);
    let finishLookup!: (addresses: string[][]) => void;
    resolveProtectedHttpEgressTargetsMock.mockReturnValue(new Promise(resolve => {
      finishLookup = resolve;
    }));
    vi.mocked(getBot).mockImplementation(() => defaultBot({ plugins: ['fixture-plugin'] }));
    const ds = makeDs();
    const followerAdmissions: string[] = [];
    const durabilityEvents: string[] = [];
    const followerBlocked = vi.fn();

    expect(forkWorker(ds, 'opening', { turnId: 'om_opening' })).toBe(true);
    expect(forkWorker(ds, 'follower', { turnId: 'om_follower' }, {
      onAdmission: admission => {
        followerAdmissions.push(admission);
        if (admission === 'rejected') durabilityEvents.push('follower rejected');
      },
      onAdmissionBlocked: followerBlocked,
    })).toBe(true);
    expect(followerAdmissions).toEqual(['deferred']);
    const followerTailId = ds.session.queuedActivationTail?.[0]?.id;
    expect(followerTailId).toBeTruthy();

    let preparationFailed = false;
    vi.mocked(sessionStore.updateSession).mockImplementation(session => {
      if (!session.queuedActivationTail?.some(entry => entry.id === followerTailId)) {
        durabilityEvents.push('cleanup persisted');
      }
      if (!preparationFailed
        && session.protectedHttpEgressPolicy !== undefined
        && session.sandbox !== undefined) {
        preparationFailed = true;
        throw new Error('post-policy preparation write failed');
      }
    });
    finishLookup([['10.20.30.40']]);
    await vi.waitFor(() => expect(followerAdmissions).toEqual(['deferred', 'rejected']));

    expect(durabilityEvents.slice(0, 2)).toEqual(['cleanup persisted', 'follower rejected']);
    expect(ds.session.queuedActivationTail?.some(entry => entry.id === followerTailId)).toBeFalsy();
    expect(followerBlocked).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.any(String),
      turnId: 'om_follower',
    }));
    expect(ownerDiagnostics).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      kind: 'startup_failure', reason: expect.stringContaining('post-policy preparation write failed'),
    }));
    expect(followerBlocked.mock.calls[0]?.[0].content).not.toContain('post-policy preparation write failed');

    expect(forkWorker(ds, 'retry opening', { turnId: 'om_retry' })).toBe(true);
    await vi.waitFor(() => expect(forkMock).toHaveBeenCalledTimes(1));
    const retryWorker = forkMock.mock.results[0]!.value;
    retryWorker.emit('message', { type: 'worker_ipc_ready' });
    await Promise.resolve();
    expect(resolveProtectedHttpEgressTargetsMock).toHaveBeenCalledTimes(1);
    expect(vi.mocked(retryWorker.send).mock.calls
      .map(call => call[0])
      .some(message => message.type === 'message' && message.turnId === 'om_follower'))
      .toBe(false);
  });
});

describe('LinkRef turn admission mode freeze', () => {
  it('resolves an unfrozen source sidecar at the real fork boundary', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ linkRefs: { mode: 'enabled' } }));
    const prepareTurn = vi.fn(({ payload }: { payload: any }) => ({
      ...payload,
      content: `${payload.content}\n\n<link-ref-companion />`,
      linkRefs: { mode: 'enabled' },
    }));
    setLinkRefRuntime({ prepareTurn } as unknown as LinkRefRuntime);
    const ds = makeDs();

    forkWorker(ds, {
      content: 'task',
      linkRefs: {
        // Builder placeholder only: sources mean this envelope has not crossed
        // the daemon admission boundary and therefore is not frozen yet.
        mode: 'disabled',
        sources: [{ sourceType: 'user_message', kind: 'text', text: 'source' }],
      },
    }, { turnId: 'om_link_ref_admit' });

    const worker = forkMock.mock.results.at(-1)!.value;
    const init = vi.mocked(worker.send).mock.calls[0][0];
    expect(prepareTurn).toHaveBeenCalledWith(expect.objectContaining({ mode: 'enabled' }));
    expect(init.prompt).toContain('<link-ref-companion />');
    expect(init.linkRefMode).toBe('enabled');
  });

  it('reuses a source-free mode already frozen in a queued record', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ linkRefs: { mode: 'disabled' } }));
    const prepareTurn = vi.fn(({ payload }: { payload: any }) => payload);
    setLinkRefRuntime({ prepareTurn } as unknown as LinkRefRuntime);
    const ds = makeDs();

    forkWorker(ds, {
      content: 'queued task',
      linkRefs: { mode: 'observe' },
    }, { turnId: 'om_link_ref_frozen' });

    const worker = forkMock.mock.results.at(-1)!.value;
    const init = vi.mocked(worker.send).mock.calls[0][0];
    expect(prepareTurn).not.toHaveBeenCalled();
    expect(init.linkRefMode).toBe('observe');
  });

  it('freezes mode when a successor first enters the durable activation tail', () => {
    const bot = defaultBot({ linkRefs: { mode: 'enabled' } });
    vi.mocked(getBot).mockImplementation(() => bot);
    const prepareTurn = vi.fn(({ payload }: { payload: any }) => ({
      ...payload,
      content: `${payload.content}\n\n<frozen-link-ref />`,
      linkRefs: { mode: 'enabled' },
    }));
    setLinkRefRuntime({ prepareTurn } as unknown as LinkRefRuntime);
    const ds = makeDs({ worker: makeFakeWorker() });

    admitQueuedActivationTail(ds, {
      userPrompt: 'queued',
      turnId: 'om_link_ref_tail',
      cliInput: {
        content: 'queued',
        linkRefs: {
          mode: 'disabled',
          sources: [{ sourceType: 'user_message', kind: 'text', text: 'queued source' }],
        },
      },
    });
    bot.config.linkRefs = { mode: 'disabled' };

    expect(ds.session.queuedActivationTail?.[0]?.cliInput).toEqual(expect.objectContaining({
      content: 'queued',
      linkRefs: {
        mode: 'enabled',
        sources: [{ sourceType: 'user_message', kind: 'text', text: 'queued source' }],
      },
    }));
    expect(promoteQueuedActivationTail(ds)).toBe(true);
    expect(prepareTurn).toHaveBeenCalledOnce();
    expect(ds.worker?.send).toHaveBeenCalledWith(expect.objectContaining({
      turnId: 'om_link_ref_tail',
      linkRefMode: 'enabled',
      content: expect.stringContaining('<frozen-link-ref />'),
    }));
  });

  it('uses the pending-repository mode frozen before a later config change', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ linkRefs: { mode: 'disabled' } }));
    const prepareTurn = vi.fn(({ payload }: { payload: any }) => ({
      ...payload,
      content: `${payload.content}\n\n<pending-link-ref />`,
      linkRefs: { mode: 'enabled' },
    }));
    setLinkRefRuntime({ prepareTurn } as unknown as LinkRefRuntime);
    const ds = makeDs();
    ds.pendingLinkRefMode = 'enabled';

    forkWorker(ds, {
      content: 'pending opening',
      linkRefs: {
        mode: 'disabled',
        sources: [{ sourceType: 'user_message', kind: 'text', text: 'pending source' }],
      },
    }, { turnId: 'om_pending_link_ref' });

    const worker = forkMock.mock.results.at(-1)!.value;
    const init = vi.mocked(worker.send).mock.calls[0][0];
    expect(prepareTurn).toHaveBeenCalledWith(expect.objectContaining({ mode: 'enabled' }));
    expect(init.prompt).toContain('<pending-link-ref />');
    expect(init.linkRefMode).toBe('enabled');
  });

  it('does not upgrade a pending-repository turn frozen as disabled', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ linkRefs: { mode: 'enabled' } }));
    const prepareTurn = vi.fn(({ payload }: { payload: any }) => payload);
    setLinkRefRuntime({ prepareTurn } as unknown as LinkRefRuntime);
    const ds = makeDs();
    ds.pendingLinkRefMode = 'disabled';

    forkWorker(ds, { content: 'legacy pending opening' }, { turnId: 'om_pending_disabled' });

    const worker = forkMock.mock.results.at(-1)!.value;
    const init = vi.mocked(worker.send).mock.calls[0][0];
    expect(prepareTurn).not.toHaveBeenCalled();
    expect(init.prompt).toBe('legacy pending opening');
    expect(init).not.toHaveProperty('linkRefMode');
  });
});

describe('narrow XPI shared-cwd generation admission seam', () => {
  it('delivers reserveWorkerGeneration actual max result before child creation', () => {
    const order: string[] = [];
    forkMock.mockImplementation(() => {
      order.push('fork');
      return makeFakeWorker();
    });
    const ds = makeDs({ workerGeneration: 9 });
    ds.session.workerGeneration = 3;
    let admittedGeneration: number | undefined;

    expect(forkWorker(ds, 'synthetic input', {
      turnId: 'turn-xpi-generation',
      onWorkerGenerationReserved(workerGeneration) {
        admittedGeneration = workerGeneration;
        order.push(`admit:${workerGeneration}`);
      },
    })).toBe(true);

    expect(admittedGeneration).toBe(10);
    expect(ds.workerGeneration).toBe(10);
    expect(ds.session.workerGeneration).toBe(10);
    expect(order).toEqual(['admit:10', 'fork']);
  });
});

describe('host memory pressure worker admission', () => {
  it('blocks a fresh/resumed fork before child creation and posts retry guidance', async () => {
    const sessionReply = vi.fn(async () => 'om_pressure');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    checkWorkerAdmissionMock.mockReturnValue({
      allowed: false,
      reasons: ['MemAvailable 1.0 GiB is below the reserved 8.0 GiB'],
      pressure: {
        totalMemoryBytes: 32 * 1024 ** 3,
        availableMemoryBytes: 1024 ** 3,
        memoryFullAvg10: 25,
        warnings: [],
      },
      policy: {
        minAvailableMemoryBytes: 8 * 1024 ** 3,
        maxMemoryFullAvg10: 20,
        minAvailableMemorySource: 'default',
        maxMemoryFullAvg10Source: 'default',
      },
    });
    const ds = makeDs({ hasHistory: true });

    const admissions: string[] = [];
    expect(forkWorker(ds, 'resume me', { resume: true, turnId: 'om_retry' }, {
      onAdmission: admission => admissions.push(admission),
    })).toBe(true);
    await Promise.resolve();

    expect(forkMock).not.toHaveBeenCalled();
    expect(ds.worker).toBeNull();
    expect(admissions).toEqual(['rejected']);
    expect(sessionReply).toHaveBeenCalledWith(
      'om_root',
      expect.any(String),
      'text',
      'app_test',
      'om_retry',
      { sourceSessionId: 'sid-start-test' },
    );
  });

  it('clears the host_memory projection when a later admission is allowed', () => {
    checkWorkerAdmissionMock.mockReturnValueOnce({ allowed: false, reasons: ['host memory exhausted'],
      pressure: { warnings: [] }, policy: {} } as any);
    const ds = makeDs({ hasHistory: true, currentTurnId: 'om_memory_recovery' });
    const waitingEvents = (): unknown[] => vi.mocked(dashboardEventBus.publish).mock.calls
      .map(([event]) => event as any)
      .filter(event => event.type === 'session.update' && event.body.sessionId === ds.session.sessionId
        && Object.hasOwn(event.body.patch, 'waiting'))
      .map(event => event.body.patch.waiting);

    forkWorker(ds, 'retry after pressure', { resume: true, turnId: 'om_memory_recovery' });
    expect(waitingEvents().at(-1)).toMatchObject({ reason: 'host_memory' });
    expect(forkMock).not.toHaveBeenCalled();

    forkWorker(ds, 'retry after pressure', { resume: true, turnId: 'om_memory_recovery' });
    expect(waitingEvents().at(-1)).toBeNull();
    expect(forkMock).toHaveBeenCalledTimes(1);
  });

  it('hands blocked admission to a durable caller without a direct provider reply', () => {
    const sessionReply = vi.fn(async () => 'om_pressure');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    checkWorkerAdmissionMock.mockReturnValue({
      allowed: false,
      reasons: ['MemAvailable 1.0 GiB is below the reserved 8.0 GiB'],
      pressure: { warnings: [] },
      policy: {
        minAvailableMemoryBytes: 8 * 1024 ** 3,
        maxMemoryFullAvg10: 20,
        minAvailableMemorySource: 'default',
        maxMemoryFullAvg10Source: 'default',
      },
    } as any);
    const ds = makeDs({ hasHistory: true });
    const blocked = vi.fn();

    expect(forkWorker(ds, 'resume me', { resume: true, turnId: 'om_durable_retry' }, {
      onAdmissionBlocked: blocked,
    })).toBe(true);

    expect(blocked).toHaveBeenCalledWith({
      content: expect.any(String),
      turnId: 'om_durable_retry',
    });
    expect(sessionReply).not.toHaveBeenCalled();
    expect(forkMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('keeps background recovery owner-only even with a retained turn (%s)', async (retainedTurn) => {
    const sessionReply = vi.fn(async () => 'om_pressure');
    const onMemoryAdmissionBlocked = vi.fn();
    initWorkerPool({ sessionReply, onMemoryAdmissionBlocked, getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1, closeSession: vi.fn() });
    checkWorkerAdmissionMock.mockReturnValue({ allowed: false, reasons: ['host memory exhausted'],
      pressure: { warnings: [] }, policy: {} } as any);
    const ds = makeDs({ hasHistory: true });
    ds.session.currentReplyTarget = { turnId: 'om_old', rootMessageId: 'om_old', updatedAt: new Date().toISOString() };
    const admissions: string[] = [];
    expect(forkWorker(ds, retainedTurn ? 'retained input' : '',
      retainedTurn ? { resume: true, turnId: 'om_old' } : true,
      { memoryNoticeAudience: 'owner-only', onAdmission: value => admissions.push(value) })).toBe(true);
    await Promise.resolve();
    expect(onMemoryAdmissionBlocked).toHaveBeenCalledWith(ds, checkWorkerAdmissionMock.mock.results[0]!.value);
    expect(sessionReply).not.toHaveBeenCalled();
    expect(forkMock).not.toHaveBeenCalled();
    expect(admissions).toEqual(['rejected']);
  });

  it('does not borrow an old reply target for an owner-only blank fork', () => {
    const sessionReply = vi.fn(async () => 'om_pressure');
    const onMemoryAdmissionBlocked = vi.fn();
    initWorkerPool({ sessionReply, onMemoryAdmissionBlocked, getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1, closeSession: vi.fn() });
    checkWorkerAdmissionMock.mockReturnValue({ allowed: false, reasons: ['host memory exhausted'],
      pressure: { warnings: [] }, policy: {} } as any);
    const ds = makeDs({ hasHistory: true });
    ds.session.currentReplyTarget = { turnId: 'om_old', rootMessageId: 'om_old', updatedAt: new Date().toISOString() };
    forkWorker(ds, '', true, { memoryNoticeAudience: 'owner-only' });
    expect(onMemoryAdmissionBlocked).toHaveBeenCalledTimes(1);
    expect(sessionReply).not.toHaveBeenCalled();
    expect(forkMock).not.toHaveBeenCalled();
  });

  it('reports a rejected voice-shaped request through the current reply target', () => {
    const sessionReply = vi.fn(async () => 'om_pressure');
    const onMemoryAdmissionBlocked = vi.fn();
    initWorkerPool({ sessionReply, onMemoryAdmissionBlocked, getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1, closeSession: vi.fn() });
    checkWorkerAdmissionMock.mockReturnValue({ allowed: false, reasons: ['host memory exhausted'],
      pressure: { warnings: [] }, policy: {} } as any);
    const ds = makeDs({ hasHistory: true });
    ds.session.currentReplyTarget = { turnId: 'om_old', rootMessageId: 'om_old', updatedAt: new Date().toISOString() };
    forkWorker(ds, 'voice summary request', true);
    expect(onMemoryAdmissionBlocked).toHaveBeenCalledTimes(1);
    expect(sessionReply).toHaveBeenCalledWith(
      'om_root', expect.any(String), 'text', 'app_test', 'om_old',
      { sourceSessionId: 'sid-start-test' },
    );
    expect(forkMock).not.toHaveBeenCalled();
  });

  it('reports a rejected blank user wake through the current reply target', () => {
    const sessionReply = vi.fn(async () => 'om_pressure');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1, closeSession: vi.fn() });
    checkWorkerAdmissionMock.mockReturnValue({ allowed: false, reasons: ['host memory exhausted'],
      pressure: { warnings: [] }, policy: {} } as any);
    const ds = makeDs({ hasHistory: true });
    ds.session.currentReplyTarget = { turnId: 'om_old', rootMessageId: 'om_old', updatedAt: new Date().toISOString() };
    forkWorker(ds, '', true);
    expect(sessionReply).toHaveBeenCalledWith(
      'om_root', expect.any(String), 'text', 'app_test', 'om_old',
      { sourceSessionId: 'sid-start-test' },
    );
    expect(forkMock).not.toHaveBeenCalled();
  });

  it('still replies to the exact current request when owner notification throws', () => {
    const sessionReply = vi.fn(async () => 'om_pressure');
    initWorkerPool({ sessionReply, onMemoryAdmissionBlocked: () => { throw new Error('owner unavailable'); },
      getSessionWorkingDir: () => REPO, getActiveCount: () => 1, closeSession: vi.fn() });
    checkWorkerAdmissionMock.mockReturnValue({ allowed: false, reasons: ['available memory 0.1 GiB'],
      pressure: { warnings: [] }, policy: {} } as any);
    forkWorker(makeDs(), 'current request', 'om_current');
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply.mock.calls[0]![1]).not.toMatch(/GiB|PSI|reserve|0\.1/);
    expect(sessionReply.mock.calls[0]![4]).toBe('om_current');
    expect(forkMock).not.toHaveBeenCalled();
  });

  it('preserves owner-only restoration when device isolation defers its fork', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async (..._args: unknown[]) => 'om_reply');
    const onMemoryAdmissionBlocked = vi.fn();
    initWorkerPool({ sessionReply, onMemoryAdmissionBlocked, getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1, closeSession: vi.fn() });
    checkWorkerAdmissionMock.mockReturnValue({ allowed: false, reasons: ['host memory exhausted'],
      pressure: { warnings: [] }, policy: {} } as any);
    const ds = makeDs({ hasHistory: true });
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    acquireDeviceIsolationFreeze({ nonce: 'm'.repeat(32), inventoryGeneration: 'memory-notice',
      leaseIdFactory: () => 'memory-notice-lease' });
    try {
      forkWorker(ds, 'restored input', { resume: true, turnId: 'om_historical' },
        { memoryNoticeAudience: 'owner-only' });
      releaseDeviceIsolationFreeze({ nonce: 'm'.repeat(32), leaseId: 'memory-notice-lease' });
      await vi.advanceTimersByTimeAsync(1);
      expect(onMemoryAdmissionBlocked).toHaveBeenCalledTimes(1);
      expect(sessionReply).not.toHaveBeenCalled();
      expect(forkMock).not.toHaveBeenCalled();
    } finally {
      resetDeviceIsolationActivationForTest();
    }
  });

  it('preserves owner-only audience when device isolation starts during egress preparation', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async (..._args: unknown[]) => 'om_reply');
    const onMemoryAdmissionBlocked = vi.fn();
    initWorkerPool({ sessionReply, onMemoryAdmissionBlocked, getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1, closeSession: vi.fn() });
    checkWorkerAdmissionMock.mockReturnValue({ allowed: false, reasons: ['host memory exhausted'],
      pressure: { warnings: [] }, policy: {} } as any);
    let resolveDns!: (addresses: string[][]) => void;
    const dns = new Promise<string[][]>(resolve => { resolveDns = resolve; });
    const policy = { id: 'memory.write.v1', targets: [{ scheme: 'https', host: 'memory.example.com',
      port: 443, denyRoutes: [{ methods: ['POST'], path: '/update' }] }] };
    collectProtectedHttpEgressPoliciesMock.mockReturnValue([{ pluginId: 'memory-plugin',
      capabilityId: 'memory.write', policy, policyDigest: 'a'.repeat(64) }] as any);
    resolveProtectedHttpEgressTargetsMock.mockReturnValue(dns);
    const ds = makeDs();
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    forkWorker(ds, 'restored input', { resume: false, turnId: 'om_historical' },
      { memoryNoticeAudience: 'owner-only' });
    acquireDeviceIsolationFreeze({ nonce: 'e'.repeat(32), inventoryGeneration: 'memory-egress',
      leaseIdFactory: () => 'memory-egress-lease' });
    try {
      resolveDns([['192.0.2.10']]);
      await vi.advanceTimersByTimeAsync(1);
      releaseDeviceIsolationFreeze({ nonce: 'e'.repeat(32), leaseId: 'memory-egress-lease' });
      await vi.advanceTimersByTimeAsync(1);
      expect(onMemoryAdmissionBlocked).toHaveBeenCalledTimes(1);
      expect(sessionReply).not.toHaveBeenCalled();
      expect(forkMock).not.toHaveBeenCalled();
    } finally {
      resetDeviceIsolationActivationForTest();
    }
  });

  it('reports accepted after a worker receives its init message', () => {
    const ds = makeDs();
    const admissions: string[] = [];

    expect(forkWorker(ds, 'hello', false, {
      onAdmission: admission => admissions.push(admission),
    })).toBe(true);

    expect(forkMock).toHaveBeenCalledTimes(1);
    expect(admissions).toEqual(['accepted']);
  });

  it.skipIf(process.platform !== 'linux').each([
    { allowed: false, expectedForks: 0, expectedStarted: false, expectedAdmission: 'rejected' },
    { allowed: true, expectedForks: 1, expectedStarted: true, expectedAdmission: 'accepted' },
  ])('runs the durable resume-import preflight at the prepared-fork boundary (allowed=$allowed)', ({
    allowed, expectedForks, expectedStarted, expectedAdmission,
  }) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-final-import-preflight-'));
    const previousDataDir = process.env.SESSION_DATA_DIR;
    const targetId = allowed ? 'isolated-resume-target' : 'missing-resume-target';
    try {
      process.env.SESSION_DATA_DIR = join(root, 'data');
      vi.mocked(getBot).mockImplementation(() => defaultBot({
        cliId: 'qodercli', wrapperCli: undefined, readIsolation: true,
      }));
      const ds = makeDs();
      ds.session.cliId = 'qodercli';
      ds.session.pendingSharedResumeImport = targetId;
      ds.session.pendingSharedResumeImportPrevious = {
        workingDir: REPO, title: 'Start Test', hasHistory: false,
      };
      ds.initConfig = { cliId: 'qodercli', readIsolation: true, backendType: 'pty' } as any;
      if (allowed) {
        const projectDir = join(root, 'bots', 'app_test', 'qoder', 'projects', qoderProjectSlug(REPO));
        mkdirSync(projectDir, { recursive: true });
        writeFileSync(join(projectDir, `${targetId}.jsonl`),
          `${JSON.stringify({ type: 'workspace-directories', directories: [REPO] })}\n`
          + `${JSON.stringify({ type: 'user', cwd: REPO, message: { role: 'user', content: 'resume' } })}\n`);
      }
      const admissions: string[] = [];

      expect(forkWorker(ds, '', true, {
        onAdmission: admission => admissions.push(admission),
      })).toBe(expectedStarted);

      expect(forkMock).toHaveBeenCalledTimes(expectedForks);
      expect(admissions).toEqual([expectedAdmission]);
    } finally {
      if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = previousDataDir;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux').each([
    { allowed: false, expectedAdmission: 'rejected' },
    { allowed: true, expectedAdmission: 'accepted' },
  ])('settles a durable resume import without an admission callback ($expectedAdmission)', async ({ allowed, expectedAdmission }) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-durable-import-settlement-'));
    const previousDataDir = process.env.SESSION_DATA_DIR;
    const targetId = allowed ? 'durable-resume-target' : 'durable-missing-target';
    const previousOpening = {
      serverFile: '~/.gemini/antigravity-cli/daemon/cli-server.json',
      home: REPO, cwd: REPO, title: 'Original shared opening', projectRouteRevision: 4,
    };
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => REPO, getActiveCount: () => 1 });
    try {
      process.env.SESSION_DATA_DIR = join(root, 'data');
      vi.mocked(getBot).mockImplementation(() => defaultBot({
        cliId: 'qodercli', wrapperCli: undefined, readIsolation: true,
      }));
      const ds = makeDs({ hasHistory: true });
      ds.session.cliId = 'qodercli';
      ds.session.cliSessionId = targetId;
      ds.session.title = 'Imported target';
      ds.session.projectRouteRevision = 8;
      ds.session.projectImportSource = 'resume_import';
      ds.session.pendingSharedResumeImport = targetId;
      ds.session.pendingSharedResumeImportPrevious = {
        workingDir: REPO,
        cliSessionId: 'previous-cli',
        title: 'Original session',
        projectRouteRevision: 4,
        antigravitySharedOpening: previousOpening,
        sharedServer: undefined,
        lastTurn: undefined,
        lastHumanMessageAt: undefined,
        hasHistory: false,
      };
      ds.initConfig = { cliId: 'qodercli', readIsolation: true, backendType: 'pty' } as any;
      if (allowed) {
        const projectDir = join(root, 'bots', 'app_test', 'qoder', 'projects', qoderProjectSlug(REPO));
        mkdirSync(projectDir, { recursive: true });
        writeFileSync(join(projectDir, `${targetId}.jsonl`),
          `${JSON.stringify({ type: 'workspace-directories', directories: [REPO] })}\n`
          + `${JSON.stringify({ type: 'user', cwd: REPO, message: { role: 'user', content: 'resume' } })}\n`);
      }

      expect(forkWorker(ds, '', true)).toBe(allowed);
      await vi.waitFor(() => expect(sessionReply).toHaveBeenCalled());

      if (expectedAdmission === 'accepted') {
        expect(ds.session.cliSessionId).toBe(targetId);
        expect(ds.session.pendingSharedResumeImportPrevious).toBeUndefined();
        expect(sessionReply.mock.calls.at(-1)?.[1]).toBe(tr('cmd.adopt.resume_success', {
          cliName: 'Codex', project: REPO.split('/').pop(), title: 'Imported target',
        }, botLocale(getBot(ds.larkAppId).config)));

        // A later import on the same ds is a new transaction, not a duplicate.
        const secondId = 'durable-second-target';
        const secondProjectDir = join(root, 'bots', 'app_test', 'qoder', 'projects', qoderProjectSlug(REPO));
        writeFileSync(join(secondProjectDir, `${secondId}.jsonl`),
          `${JSON.stringify({ type: 'workspace-directories', directories: [REPO] })}\n`
          + `${JSON.stringify({ type: 'user', cwd: REPO, message: { role: 'user', content: 'second' } })}\n`);
        ds.session.cliSessionId = secondId;
        ds.session.title = 'Second target';
        ds.session.pendingSharedResumeImport = secondId;
        ds.session.pendingSharedResumeImportPrevious = {
          workingDir: REPO, cliSessionId: targetId, title: 'Imported target', hasHistory: true,
        };
        expect(forkWorker(ds, '', true)).toBe(true);
        await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(2));
        expect(ds.session.pendingSharedResumeImportPrevious).toBeUndefined();
      } else {
        expect(ds.session.cliSessionId).toBe('previous-cli');
        expect(ds.session.title).toBe('Original session');
        expect(ds.session.projectRouteRevision).toBe(4);
        expect(ds.session.antigravitySharedOpening).toEqual(previousOpening);
        expect(vi.mocked(sessionStore.updateSession).mock.calls.at(-1)?.[1]).toEqual({
          antigravitySharedBindingTransition: expect.objectContaining({ expectedCliSessionId: targetId }),
        });
        expect(ds.session.pendingSharedResumeImport).toBeUndefined();
        expect(ds.session.pendingSharedResumeImportPrevious).toBeUndefined();
        expect(ds.hasHistory).toBe(false);
        expect('hasHistory' in ds.session).toBe(false);
        expect(sessionReply.mock.calls.at(-1)?.[1]).toBe(tr('cmd.adopt.resume_start_failed', {
          cliName: 'Codex',
        }, botLocale(getBot(ds.larkAppId).config)));
      }
    } finally {
      if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = previousDataDir;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')(
    'uses the live config at the actual deferred launch when revalidating a durable resume import',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'botmux-deferred-durable-import-'));
      const previousDataDir = process.env.SESSION_DATA_DIR;
      const targetId = 'shared-resume-target';
      const ownerOpenId = 'ou_0123456789abcdef0123456789abcdef';
      const ds = makeDs({ hasHistory: true });
      ds.session.cliId = 'qodercli';
      ds.session.assistantOwnerOpenId = ownerOpenId;
      ds.session.pendingSharedResumeImport = targetId;
      ds.session.pendingSharedResumeImportPrevious = {
        workingDir: REPO, title: 'Start Test', hasHistory: true,
      };
      ds.initConfig = { cliId: 'qodercli', readIsolation: true, backendType: 'pty' } as any;
      const projectDir = join(root, 'bots', 'app_test', 'qoder', 'projects', qoderProjectSlug(REPO));
      mkdirSync(projectDir, { recursive: true });
      writeFileSync(join(projectDir, `${targetId}.jsonl`),
        `${JSON.stringify({ type: 'workspace-directories', directories: [REPO] })}\n`
        + `${JSON.stringify({ type: 'user', cwd: REPO, message: { role: 'user', content: 'resume' } })}\n`);
      process.env.SESSION_DATA_DIR = join(root, 'data');
      setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
      let liveAssistantMode = false;
      vi.mocked(getBot).mockImplementation(() => defaultBot({
        cliId: 'qodercli', wrapperCli: undefined, readIsolation: true, assistantMode: liveAssistantMode,
      }));
      acquireDeviceIsolationFreeze({
        nonce: 'n'.repeat(32),
        inventoryGeneration: 'g1',
        leaseIdFactory: () => 'lease-1',
      });
      const admissions: string[] = [];
      try {
        expect(forkWorker(ds, '', { resume: true, turnId: 'om_deferred_import' }, {
          onAdmission: admission => admissions.push(admission),
        })).toBe(true);
        expect(admissions).toEqual(['deferred']);

        liveAssistantMode = true;
        releaseDeviceIsolationFreeze({ nonce: 'n'.repeat(32), leaseId: 'lease-1' });
        await vi.waitFor(() => expect(admissions).toContain('rejected'));

        expect(forkMock).not.toHaveBeenCalled();
      } finally {
        setActiveSessionsRegistry(undefined);
        resetDeviceIsolationActivationForTest();
        if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
        else process.env.SESSION_DATA_DIR = previousDataDir;
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== 'linux').each([
    { allowed: false },
    { allowed: true },
  ])('settles a deferred durable import without a callback (allowed=$allowed)', async ({ allowed }) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-deferred-no-callback-import-'));
    const previousDataDir = process.env.SESSION_DATA_DIR;
    const targetId = allowed ? 'deferred-no-callback-target' : 'deferred-no-callback-missing';
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => REPO, getActiveCount: () => 1 });
    const ds = makeDs({ hasHistory: true });
    ds.session.cliId = 'qodercli';
    ds.session.cliSessionId = targetId;
    ds.session.title = 'Deferred target';
    ds.session.projectRouteRevision = 8;
    ds.session.projectImportSource = 'resume_import';
    ds.session.pendingSharedResumeImport = targetId;
    ds.session.pendingSharedResumeImportPrevious = {
      workingDir: REPO,
      cliSessionId: 'previous-cli',
      title: 'Original session',
      projectRouteRevision: 4,
      hasHistory: false,
    };
    ds.initConfig = { cliId: 'qodercli', readIsolation: true, backendType: 'pty' } as any;
    try {
      process.env.SESSION_DATA_DIR = join(root, 'data');
      vi.mocked(getBot).mockImplementation(() => defaultBot({
        cliId: 'qodercli', wrapperCli: undefined, readIsolation: true,
      }));
      if (allowed) {
        const projectDir = join(root, 'bots', 'app_test', 'qoder', 'projects', qoderProjectSlug(REPO));
        mkdirSync(projectDir, { recursive: true });
        writeFileSync(join(projectDir, `${targetId}.jsonl`),
          `${JSON.stringify({ type: 'workspace-directories', directories: [REPO] })}\n`
          + `${JSON.stringify({ type: 'user', cwd: REPO, message: { role: 'user', content: 'resume' } })}\n`);
      }
      setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
      acquireDeviceIsolationFreeze({
        nonce: 'n'.repeat(32),
        inventoryGeneration: 'g1',
        leaseIdFactory: () => 'lease-1',
      });

      expect(forkWorker(ds, '', { resume: true, turnId: 'om_deferred_no_callback' })).toBe(true);
      releaseDeviceIsolationFreeze({ nonce: 'n'.repeat(32), leaseId: 'lease-1' });
      await vi.waitFor(() => expect(sessionReply).toHaveBeenCalled());

      expect(forkMock).toHaveBeenCalledTimes(allowed ? 1 : 0);
      expect(ds.session.pendingSharedResumeImportPrevious).toBeUndefined();
      if (allowed) {
        expect(ds.session.cliSessionId).toBe(targetId);
        expect(sessionReply.mock.calls.at(-1)?.[1]).toBe(tr('cmd.adopt.resume_success', {
          cliName: 'Codex', project: REPO.split('/').pop(), title: 'Deferred target',
        }, botLocale(getBot(ds.larkAppId).config)));
      } else {
        expect(ds.session.cliSessionId).toBe('previous-cli');
        expect(ds.session.title).toBe('Original session');
        expect(ds.session.projectRouteRevision).toBe(4);
        expect(ds.session.pendingSharedResumeImport).toBeUndefined();
        expect(ds.hasHistory).toBe(false);
        expect(sessionReply.mock.calls.at(-1)?.[1]).toBe(tr('cmd.adopt.resume_start_failed', {
          cliName: 'Codex',
        }, botLocale(getBot(ds.larkAppId).config)));
      }
    } finally {
      setActiveSessionsRegistry(undefined);
      resetDeviceIsolationActivationForTest();
      if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = previousDataDir;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('forks the worker without daemon-only sentinels, bot tokens, or the egress socket locator', () => {
    // The sentinel is the daemon/dashboard cores' private exit code: a worker
    // that inherited it would exit 90 on a clean stop, read as a crash.
    const keys = [
      'BOTMUX_PM2_GRACEFUL_EXIT_CODE',
      'GITHUB_TOKEN',
      'GH_TOKEN',
      'BOTMUX_PROTECTED_EGRESS_SOCKET',
    ] as const;
    const prev = keys.map(key => process.env[key]);
    keys.forEach(key => { process.env[key] = 'leaked'; });
    try {
      expect(forkWorker(makeDs(), 'hello', false)).toBe(true);
      const options = forkMock.mock.calls[0]![2] as { env: NodeJS.ProcessEnv };
      expect(options.env.PATH).toBeDefined();
      for (const key of keys) expect(key in options.env, key).toBe(false);
    } finally {
      keys.forEach((key, i) => {
        if (prev[i] === undefined) delete process.env[key];
        else process.env[key] = prev[i];
      });
    }
  });

  it('leaves explicit retry ownership with the caller during device isolation', async () => {
    const ds = makeDs({ hasHistory: true });
    setActiveSessionsRegistry(new Map([['active', ds]]));
    acquireDeviceIsolationFreeze({
      nonce: 'n'.repeat(32),
      inventoryGeneration: 'g1',
      leaseIdFactory: () => 'lease-1',
    });
    const admissions: string[] = [];

    try {
      expect(forkWorker(ds, 'resume me', { resume: true, turnId: 'om_deferred' }, {
        onAdmission: admission => admissions.push(admission),
        deferDuringDeviceIsolation: false,
      })).toBe(true);
      expect(admissions).toEqual(['rejected']);
      releaseDeviceIsolationFreeze({ nonce: 'n'.repeat(32), leaseId: 'lease-1' });
      await new Promise(resolve => setImmediate(resolve));

      expect(forkMock).not.toHaveBeenCalled();
      expect(admissions).toEqual(['rejected']);
    } finally {
      setActiveSessionsRegistry(undefined);
      resetDeviceIsolationActivationForTest();
    }
  });

  // Marginal band (memory-only rejection within 10% of the reserve): the fork
  // is synchronously deferred, idle workers are reclaimed, and after a short
  // wait admission is re-checked exactly once. These tests pin the forkWorker
  // glue: prompt preservation, coalescing, generation guard, rejection and the
  // device-freeze re-entry interaction.
  const marginalDecision = {
    allowed: false,
    reasons: ['available memory 7.5 GiB is below the reserved 8.0 GiB'],
    pressure: {
      totalMemoryBytes: 32 * 1024 ** 3,
      availableMemoryBytes: 7.5 * 1024 ** 3,
      warnings: [],
    },
    policy: {
      memoryAdmissionEnabled: true,
      minAvailableMemoryBytes: 8 * 1024 ** 3,
      maxMemoryFullAvg10: 20,
      minAvailableMemorySource: 'default',
      maxMemoryFullAvg10Source: 'default',
    },
  };

  it('keeps restored input silent while a coalesced marginal retry reports the current request', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async (..._args: unknown[]) => 'om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1, closeSession: vi.fn() });
    const blocked = { ...marginalDecision,
      pressure: { ...marginalDecision.pressure, availableMemoryBytes: 0.1 * 1024 ** 3 } };
    checkWorkerAdmissionMock.mockReturnValueOnce(marginalDecision as any)
      .mockReturnValueOnce(marginalDecision as any).mockReturnValue(blocked as any);
    const ds = makeDs({ hasHistory: true });
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    forkWorker(ds, 'restored input', { resume: true, turnId: 'om_previous' },
      { memoryNoticeAudience: 'owner-only' });
    forkWorker(ds, 'current input', { resume: true, turnId: 'om_current' });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply.mock.calls[0]![4]).toBe('om_current');
    expect(forkMock).not.toHaveBeenCalled();
  });

  it('reclaims, retries once after the wait, and re-forks with the original prompt', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    checkWorkerAdmissionMock.mockReturnValueOnce(marginalDecision as any);
    const ds = makeDs();
    const registry = new Map<string, DaemonSession>([[activeSessionKey(ds), ds]]);
    setActiveSessionsRegistry(registry);
    const admissions: string[] = [];

    expect(forkWorker(ds, 'marginal prompt', 'om_marginal', {
      onAdmission: admission => admissions.push(admission),
    })).toBe(true);
    expect(admissions).toEqual(['deferred']);
    expect(forkMock).not.toHaveBeenCalled();

    // Let the reclaim (mutation gate + candidate scan) settle, then pass the
    // 2s re-check wait. The second admission read resolves allowed.
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(2_000);

    expect(forkMock).toHaveBeenCalledTimes(1);
    expect(admissions).toEqual(['deferred', 'accepted']);
    expect(sessionReply).not.toHaveBeenCalled();

    const worker = forkMock.mock.results[0]!.value;
    worker.emit('message', { type: 'worker_ipc_ready' });
    expect(vi.mocked(worker.send).mock.calls.at(-1)?.[0]).toMatchObject({
      type: 'init',
      prompt: 'marginal prompt',
      turnId: 'om_marginal',
    });
  });

  it('coalesces two concurrent marginal forks: one spawn, second input routed into it', async () => {
    vi.useFakeTimers();
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    // Both synchronous forks read marginal and share the same reclaim pass.
    checkWorkerAdmissionMock.mockReturnValueOnce(marginalDecision as any);
    checkWorkerAdmissionMock.mockReturnValueOnce(marginalDecision as any);
    const ds = makeDs();
    setActiveSessionsRegistry(new Map<string, DaemonSession>([[activeSessionKey(ds), ds]]));
    const admissions: string[] = [];
    const onAdmission = (admission: string) => admissions.push(admission);

    expect(forkWorker(ds, 'first prompt', 'om_first', { onAdmission })).toBe(true);
    expect(forkWorker(ds, 'second prompt', { turnId: 'om_second', atMostOnce: true }, { onAdmission })).toBe(true);
    expect(forkMock).not.toHaveBeenCalled();

    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(2_000);

    expect(forkMock).toHaveBeenCalledTimes(1);
    expect(admissions).toEqual(['deferred', 'deferred', 'accepted', 'accepted']);
    // Two initial reads, one fresh read per waiter, and one recursive fork read.
    expect(checkWorkerAdmissionMock.mock.calls).toHaveLength(5);

    const worker = forkMock.mock.results[0]!.value;
    worker.emit('message', { type: 'worker_ipc_ready' });
    const sent = vi.mocked(worker.send).mock.calls.map(call => call[0]);
    expect(sent).toContainEqual(expect.objectContaining({
      type: 'init',
      prompt: 'first prompt',
      turnId: 'om_first',
    }));
    expect(sent).toContainEqual(expect.objectContaining({
      type: 'message',
      content: 'second prompt',
      atMostOnce: true,
    }));
  });

  it('reports independent outcomes for concurrent marginal forks for different sessions', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => REPO,
      getActiveCount: () => 2, closeSession: vi.fn() });
    const allowed = { ...marginalDecision, allowed: true, reasons: [] };
    const blocked = { ...marginalDecision,
      pressure: { ...marginalDecision.pressure, memoryFullAvg10: 25 } };
    checkWorkerAdmissionMock.mockReturnValueOnce(marginalDecision as any)
      .mockReturnValueOnce(marginalDecision as any)
      .mockReturnValueOnce(allowed as any).mockReturnValueOnce(blocked as any)
      .mockReturnValue(allowed as any);
    const first = makeDs();
    const second = makeDs();
    second.session.sessionId = 'sid-second-marginal';
    second.session.rootMessageId = 'om_second_root';
    setActiveSessionsRegistry(new Map([[activeSessionKey(first), first], [activeSessionKey(second), second]]));
    const firstAdmission = vi.fn();
    const secondAdmission = vi.fn();
    const blockedNotice = vi.fn();

    expect(forkWorker(first, 'first prompt', 'om_first', { onAdmission: firstAdmission })).toBe(true);
    expect(forkWorker(second, 'second prompt', 'om_second', {
      onAdmission: secondAdmission, onAdmissionBlocked: blockedNotice,
    })).toBe(true);
    expect(firstAdmission.mock.calls).toEqual([['deferred']]);
    expect(secondAdmission.mock.calls).toEqual([['deferred']]);
    await vi.advanceTimersByTimeAsync(2_000);

    expect(firstAdmission.mock.calls).toEqual([['deferred'], ['accepted']]);
    expect(secondAdmission.mock.calls).toEqual([['deferred'], ['rejected']]);
    expect(blockedNotice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ turnId: 'om_second' }));
    expect(sessionReply).not.toHaveBeenCalled();
    expect(forkMock).toHaveBeenCalledTimes(1);
    expect(second.worker).toBeNull();
    const worker = forkMock.mock.results[0]!.value;
    worker.emit('message', { type: 'worker_ipc_ready' });
    expect(vi.mocked(worker.send).mock.calls.at(-1)?.[0]).toMatchObject({
      type: 'init', prompt: 'first prompt', turnId: 'om_first',
    });
  });

  it('keeps a coalesced grouped fork in the leased queue instead of routing without a slot', async () => {
    vi.useFakeTimers();
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    checkWorkerAdmissionMock.mockReturnValueOnce(marginalDecision as any);
    checkWorkerAdmissionMock.mockReturnValueOnce(marginalDecision as any);
    const ds = makeDs();
    ds.session.xpiSharedCwdAdmissionGroupId = 'xpi:coalesce-group';
    setActiveSessionsRegistry(new Map<string, DaemonSession>([[activeSessionKey(ds), ds]]));
    const admissions: string[] = [];
    const onAdmission = (admission: string) => admissions.push(admission);

    const firstOpts: Record<string, unknown> = { onAdmission };
    const secondOpts: Record<string, unknown> = { onAdmission };
    forkWorker(ds, 'group first', 'om_group_first', firstOpts);
    forkWorker(ds, 'group second', { turnId: 'om_group_second', atMostOnce: true }, secondOpts);
    // Both calls entered the marginal async path; the out-flag is the XPI call
    // sites' only way to distinguish that deferral from freeze/transfer gates.
    expect(firstOpts.marginalReclaimScheduled).toBe(true);
    expect(secondOpts.marginalReclaimScheduled).toBe(true);

    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(2_000);

    // Leading waiter re-forks (accepted); the coalesced waiter stays deferred:
    // its daemon call site already persisted it in the XPI queue, which must
    // perform the single leased dispatch. Routing here would bypass the lease.
    expect(forkMock).toHaveBeenCalledTimes(1);
    expect(admissions).toEqual(['deferred', 'deferred', 'accepted', 'deferred']);

    const worker = forkMock.mock.results[0]!.value;
    worker.emit('message', { type: 'worker_ipc_ready' });
    const sent = vi.mocked(worker.send).mock.calls.map(call => call[0]);
    expect(sent).toContainEqual(expect.objectContaining({
      type: 'init',
      prompt: 'group first',
    }));
    expect(sent.some(message => message.type === 'message' && message.content === 'group second')).toBe(false);
  });

  it('stays silent when the session is superseded while the rescue is waiting', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    const registry = new Map<string, DaemonSession>([[activeSessionKey(ds), ds]]);
    setActiveSessionsRegistry(registry);
    const replacement = makeDs();
    let swapped = false;
    checkWorkerAdmissionMock
      .mockReturnValueOnce(marginalDecision as any)
      // The re-check runs AFTER the wait: swap the registry entry then.
      .mockImplementationOnce(() => {
        swapped = true;
        registry.set(activeSessionKey(ds), replacement);
        return {
          allowed: true,
          reasons: [],
          pressure: { totalMemoryBytes: 32 * 1024 ** 3, warnings: [] },
          policy: {
            minAvailableMemoryBytes: 8 * 1024 ** 3,
            maxMemoryFullAvg10: 20,
            minAvailableMemorySource: 'default',
            maxMemoryFullAvg10Source: 'default',
          },
        };
      });
    const admissions: string[] = [];

    forkWorker(ds, 'superseded prompt', 'om_old', {
      onAdmission: admission => admissions.push(admission),
    });

    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(2_000);

    expect(forkMock).not.toHaveBeenCalled();
    expect(sessionReply).not.toHaveBeenCalled();
    expect(admissions).toEqual(['deferred']);
    // The guard runs DURING the re-check, not via an unrelated early return:
    // the swap side effect proves the retry actually reached its re-read.
    expect(swapped).toBe(true);
  });

  it('rejects with the blocked notice when the single re-check is still marginal', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_blocked');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    checkWorkerAdmissionMock.mockReturnValueOnce(marginalDecision as any);
    const ds = makeDs();
    setActiveSessionsRegistry(new Map<string, DaemonSession>([[activeSessionKey(ds), ds]]));
    const admissions: string[] = [];

    expect(forkWorker(ds, 'still blocked', 'om_blocked_turn', {
      onAdmission: admission => admissions.push(admission),
    })).toBe(true);
    expect(admissions).toEqual(['deferred']);

    // The re-check still reads marginal.
    checkWorkerAdmissionMock.mockReturnValueOnce(marginalDecision as any);

    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(2_000);

    expect(forkMock).not.toHaveBeenCalled();
    expect(admissions).toEqual(['deferred', 'rejected']);
    // Fork read + exactly one re-check read; the rejection came from the retry,
    // not from reclassifying the synchronous decision as hard.
    expect(checkWorkerAdmissionMock.mock.calls).toHaveLength(2);
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply).toHaveBeenCalledWith(
      'om_root',
      expect.any(String),
      'text',
      'app_test',
      'om_blocked_turn',
      { sourceSessionId: 'sid-start-test' },
    );
  });

  it('queues behind a device freeze activated during the wait and forks after release', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    checkWorkerAdmissionMock.mockReturnValueOnce(marginalDecision as any);
    const ds = makeDs();
    setActiveSessionsRegistry(new Map<string, DaemonSession>([[activeSessionKey(ds), ds]]));

    // A normal fork enters the async reclaim path; a freeze activated DURING
    // the wait must queue the re-entrant fork and replay it on release.
    expect(forkWorker(ds, 'freeze racing prompt', 'om_freeze_race')).toBe(true);
    expect(forkMock).not.toHaveBeenCalled();

    await Promise.resolve();
    resetDeviceIsolationActivationForTest();
    acquireDeviceIsolationFreeze({
      nonce: 'n'.repeat(32),
      inventoryGeneration: 'g1',
      leaseIdFactory: () => 'lease-marginal',
    });
    await vi.advanceTimersByTimeAsync(2_000);

    // Re-check passed, but the freeze activated during the wait queues the
    // re-entrant fork instead of dropping it.
    expect(forkMock).not.toHaveBeenCalled();
    expect(sessionReply).not.toHaveBeenCalled();

    // Freeze release replays the deferred spawn on the next setImmediate tick.
    // Switch back to real timers FIRST: under fake timers that tick is queued
    // by Sinon and discarded when the fake clock is torn down.
    vi.useRealTimers();
    releaseDeviceIsolationFreeze({ nonce: 'n'.repeat(32), leaseId: 'lease-marginal' });
    await new Promise(resolve => setImmediate(resolve));
    expect(forkMock).toHaveBeenCalledTimes(1);

    const worker = forkMock.mock.results[0]!.value;
    worker.emit('message', { type: 'worker_ipc_ready' });
    expect(vi.mocked(worker.send).mock.calls.at(-1)?.[0]).toMatchObject({
      type: 'init',
      prompt: 'freeze racing prompt',
      turnId: 'om_freeze_race',
    });
    resetDeviceIsolationActivationForTest();
  });

  it('keeps the synchronous rejection for callers opting out of deferral even when marginal', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_blocked');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    checkWorkerAdmissionMock.mockReturnValue(marginalDecision as any);
    const ds = makeDs();
    setActiveSessionsRegistry(new Map<string, DaemonSession>([[activeSessionKey(ds), ds]]));
    const admissions: string[] = [];

    // The doc-comment live delivery passes false: its provider only preserves
    // the redelivery while the rejection is synchronous, so the marginal band
    // must not divert it into the async reclaim path.
    const forkOpts: Record<string, unknown> = {
      deferDuringDeviceIsolation: false,
      onAdmission: (admission: string) => admissions.push(admission),
    };
    expect(forkWorker(ds, 'doc comment prompt', { turnId: 'om_doc_blocked' }, forkOpts)).toBe(true);
    // Opting out skips the marginal block entirely, so the async-path out-flag
    // must not be set either.
    expect(forkOpts.marginalReclaimScheduled).toBeUndefined();

    // Exactly one synchronous admission read, one immediate rejection; no
    // reclaim wait or re-check is scheduled.
    expect(checkWorkerAdmissionMock.mock.calls).toHaveLength(1);
    expect(admissions).toEqual(['rejected']);
    expect(forkMock).not.toHaveBeenCalled();
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply).toHaveBeenCalledWith(
      'om_root',
      expect.any(String),
      'text',
      'app_test',
      'om_doc_blocked',
      { sourceSessionId: 'sid-start-test' },
    );

    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(checkWorkerAdmissionMock.mock.calls).toHaveLength(1);
    expect(forkMock).not.toHaveBeenCalled();
    expect(admissions).toEqual(['rejected']);
  });
});

describe('ordinary IM worker receipt acknowledgement', () => {
  it('propagates durable-primary attribution through the actual fork init message', () => {
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();

    expect(forkWorker(ds, 'durable opening', {
      turnId: 'om_durable_opening',
      dispatchAttempt: 9,
      durablePrimaryInbox: true,
    })).toBe(true);

    expect(ds.initConfig).toMatchObject({
      type: 'init',
      prompt: 'durable opening',
      turnId: 'om_durable_opening',
      dispatchAttempt: 9,
      durablePrimaryInbox: true,
    });
  });

  it('starts standalone init delivery only after the Worker IPC bootstrap is ready', async () => {
    vi.useFakeTimers();
    standaloneBinaryMock.mockReturnValue(true);
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();

    expect(forkWorker(ds, 'hello', { turnId: 'om_business' })).toBe(true);
    const worker = forkMock.mock.results.at(-1)!.value;
    expect(vi.mocked(worker.send).mock.calls.map(call => call[0])).toEqual([
      { type: 'worker_ipc_probe' },
    ]);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(sessionReply).not.toHaveBeenCalled();
    expect(vi.mocked(worker.send).mock.calls).toHaveLength(1);

    worker.emit('message', { type: 'worker_ipc_ready' });
    const init = vi.mocked(worker.send).mock.calls.at(-1)?.[0];
    expect(init).toMatchObject({
      type: 'init',
      prompt: 'hello',
      turnId: 'om_business',
    });

    worker.emit('message', { type: 'turn_input_received', turnId: 'om_business' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_business' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('releases standalone init delivery after the bounded bootstrap fallback', async () => {
    vi.useFakeTimers();
    standaloneBinaryMock.mockReturnValue(true);
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();

    expect(forkWorker(ds, 'hello', { turnId: 'om_fallback' })).toBe(true);
    const worker = forkMock.mock.results.at(-1)!.value;
    await vi.advanceTimersByTimeAsync(29_999);
    expect(vi.mocked(worker.send).mock.calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(vi.mocked(worker.send).mock.calls.at(-1)?.[0]).toMatchObject({
      type: 'init',
      prompt: 'hello',
      turnId: 'om_fallback',
    });

    worker.emit('message', { type: 'turn_input_received', turnId: 'om_fallback' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_fallback' });
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it.each([
    { cliId: 'codex', codexRpcInput: false },
    { cliId: 'codex', codexRpcInput: true },
    { cliId: 'claude-code', codexRpcInput: false },
  ])('waits quietly for $cliId rpc=$codexRpcInput to commit after duplicate receipts', async ({ cliId, codexRpcInput }) => {
    vi.useFakeTimers();
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId, codexRpcInput }));
    const sessionReply = vi.fn(async () => 'om_delayed');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    forkWorker(ds, 'hello', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'ready', port: 3456, token: 'token' });
    await Promise.resolve();
    expect(ds.initConfig?.cliId).toBe(cliId);
    expect(ds.initConfig?.codexRpcInput === true).toBe(codexRpcInput);
    sessionReply.mockClear();
    vi.mocked(worker.send).mockImplementation((_message: any, callback?: (err?: Error | null) => void) => {
      callback?.(null);
      return true;
    });

    expect(sendWorkerInput(ds, 'business turn', 'om_business')).toBe(true);
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_business' });
    await vi.advanceTimersByTimeAsync(90_001);
    expect(sessionReply).not.toHaveBeenCalled();
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_business' });
    await vi.advanceTimersByTimeAsync(90_001);
    expect(sessionReply).not.toHaveBeenCalled();
    const businessSends = vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.type === 'message' && message?.turnId === 'om_business');
    expect(businessSends).toHaveLength(1);
  });

  it('settles tracking when the exact live worker generation commits the turn', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    forkWorker(ds, 'hello', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'ready', port: 3456, token: 'token' });
    await Promise.resolve();
    sessionReply.mockClear();
    vi.mocked(worker.send).mockImplementation((_message: any, callback?: (err?: Error | null) => void) => {
      callback?.(null);
      return true;
    });

    expect(sendWorkerInput(ds, 'business turn', 'om_business')).toBe(true);
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_business' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_business' });
    await vi.advanceTimersByTimeAsync(90_001);

    const businessSends = vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.type === 'message' && message?.turnId === 'om_business');
    expect(businessSends).toHaveLength(1);
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('keeps tracking a pending turn so a later worker exit is visible', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_delayed');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    forkWorker(ds, 'hello', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'ready', port: 3456, token: 'token' });
    await Promise.resolve();
    sessionReply.mockClear();
    vi.mocked(worker.send).mockImplementation((_message: any, callback?: (err?: Error | null) => void) => {
      callback?.(null);
      return true;
    });

    expect(sendWorkerInput(ds, 'business turn', 'om_business')).toBe(true);
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_business' });
    await vi.advanceTimersByTimeAsync(90_001);
    expect(sessionReply).not.toHaveBeenCalled();

    worker.emit('exit', 1, null);
    await Promise.resolve();
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply.mock.calls[0]?.[1]).toContain('无法确认这条消息是否已进入 Worker 的执行队列');
    expect(sessionReply.mock.calls[0]?.[1]).toContain('不要直接重发');
  });

  it('waits quietly when the worker receipt arrives late', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_delayed');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    forkWorker(ds, 'hello', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'ready', port: 3456, token: 'token' });
    await Promise.resolve();
    sessionReply.mockClear();
    vi.mocked(worker.send).mockImplementation((_message: any, callback?: (err?: Error | null) => void) => {
      callback?.(null);
      return true;
    });

    expect(sendWorkerInput(ds, 'business turn', 'om_business')).toBe(true);
    await vi.advanceTimersByTimeAsync(90_001);
    expect(sessionReply).not.toHaveBeenCalled();

    worker.emit('message', { type: 'turn_input_received', turnId: 'om_business' });
    await vi.advanceTimersByTimeAsync(90_001);

    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('clears tracking when a pending turn later commits', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_delayed');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    forkWorker(ds, 'hello', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'ready', port: 3456, token: 'token' });
    await Promise.resolve();
    sessionReply.mockClear();
    vi.mocked(worker.send).mockImplementation((_message: any, callback?: (err?: Error | null) => void) => {
      callback?.(null);
      return true;
    });

    expect(sendWorkerInput(ds, 'business turn', 'om_business')).toBe(true);
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_business' });
    await vi.advanceTimersByTimeAsync(90_001);
    expect(sessionReply).not.toHaveBeenCalled();

    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_business' });
    worker.emit('exit', 1, null);
    await Promise.resolve();

    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('keeps tracking a pending turn so a later rejection retries and fails visibly', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    forkWorker(ds, 'hello', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'ready', port: 3456, token: 'token' });
    await Promise.resolve();
    sessionReply.mockClear();
    vi.mocked(worker.send).mockImplementation((_message: any, callback?: (err?: Error | null) => void) => {
      callback?.(null);
      return true;
    });

    expect(sendWorkerInput(ds, 'business turn', 'om_business')).toBe(true);
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_business' });
    await vi.advanceTimersByTimeAsync(90_001);
    expect(sessionReply).not.toHaveBeenCalled();

    worker.emit('message', {
      type: 'turn_input_rejected',
      turnId: 'om_business',
      reason: 'cli_input_unavailable',
    });
    let businessSends = vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.type === 'message' && message?.turnId === 'om_business');
    expect(businessSends).toHaveLength(2);

    worker.emit('message', { type: 'turn_input_received', turnId: 'om_business' });
    worker.emit('message', {
      type: 'turn_input_rejected',
      turnId: 'om_business',
      reason: 'cli_input_unavailable',
    });
    await Promise.resolve();

    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply.mock.calls[0]?.[1]).toContain('无法确认这条消息是否已进入 Worker 的执行队列');
    businessSends = vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.type === 'message' && message?.turnId === 'om_business');
    expect(businessSends).toHaveLength(2);
  });

  it('reports an unstageable pre-admission rejection as a known non-execution', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_reply');
    // The daemon declines the handoff — the XPI switch TTL-skew path (the daemon
    // already reads the switch off). The delivery falls back to retry/fail, and
    // its terminal notice must still describe a KNOWN outcome: the turn never
    // entered the worker queue.
    const onOrdinaryImInputRejected = vi.fn(async () => false);
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
      onOrdinaryImInputRejected,
    });
    const ds = makeDs();
    forkWorker(ds, 'hello', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'ready', port: 3456, token: 'token' });
    await Promise.resolve();
    sessionReply.mockClear();
    vi.mocked(worker.send).mockImplementation((_message: any, callback?: (err?: Error | null) => void) => {
      callback?.(null);
      return true;
    });

    const trustedCaller = {
      requestUserOpenId: 'ou_b',
      requestUserUnionId: 'on_b',
      requestLarkAppId: 'app_test',
      senderType: 'user' as const,
    };
    expect(sendWorkerInput(ds, {
      content: 'business turn',
      rerouteEnvelope: {
        turnId: 'om_business',
        text: 'business turn',
        userPrompt: 'business turn',
        senderName: 'B',
        createdAt: 1,
      },
    }, 'om_business', { trustedCaller })).toBe(true);
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_business' });

    const rejection = {
      type: 'turn_input_rejected',
      turnId: 'om_business',
      reason: 'cross_principal_requires_owner_confirmation',
      rejectedBeforeAdmission: true,
      activeTurnId: 'om_active_a',
      activeCaller: {
        requestUserOpenId: 'ou_a',
        requestUserUnionId: 'on_a',
        requestLarkAppId: 'app_test',
        senderType: 'user',
      },
    };
    const businessSends = () => vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.type === 'message' && message?.turnId === 'om_business');

    worker.emit('message', rejection);
    await vi.waitFor(() => expect(businessSends()).toHaveLength(2));
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_business' });
    worker.emit('message', rejection);
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalled());

    const bodies = sessionReply.mock.calls.map(call => String(call[1]));
    const terminal = bodies.at(-1)!;
    expect(terminal).toContain('没有被执行');
    expect(terminal).toContain('om_business');
    expect(terminal).toContain('cross_principal_requires_owner_confirmation');
    // The ambiguous-outcome notice must not be used for a rejection the daemon
    // can describe exactly: it tells the user not to resend, which would strand
    // a message that provably never ran.
    for (const body of bodies) {
      expect(body).not.toContain('无法确认这条消息是否已进入 Worker 的执行队列');
      expect(body).not.toContain('不要直接重发');
    }
    expect(businessSends()).toHaveLength(2);
  });

  it('hands a deterministic pre-admission rejection back exactly once without retrying the worker input', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_reply');
    let acceptHandoff: (() => void) | undefined;
    const handoffAccepted = new Promise<void>(resolve => { acceptHandoff = resolve; });
    const onOrdinaryImInputRejected = vi.fn(async () => {
      await handoffAccepted;
      return true;
    });
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
      onOrdinaryImInputRejected,
    });
    const ds = makeDs();
    forkWorker(ds, 'hello', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'ready', port: 3456, token: 'token' });
    await Promise.resolve();
    sessionReply.mockClear();
    vi.mocked(worker.send).mockImplementation((_message: any, callback?: (err?: Error | null) => void) => {
      callback?.(null);
      return true;
    });

    const trustedCaller = {
      requestUserOpenId: 'ou_b',
      requestUserUnionId: 'on_b',
      requestLarkAppId: 'app_test',
      senderType: 'user' as const,
    };
    expect(sendWorkerInput(ds, {
      content: 'business turn',
      rerouteEnvelope: {
        turnId: 'om_business',
        text: 'business turn',
        userPrompt: 'business turn',
        senderName: 'B',
        createdAt: 1,
      },
    }, 'om_business', { trustedCaller })).toBe(true);
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_business' });

    const rejection = {
      type: 'turn_input_rejected',
      turnId: 'om_business',
      reason: 'cross_principal_requires_owner_confirmation',
      rejectedBeforeAdmission: true,
      activeTurnId: 'om_active_a',
      activeCaller: {
        requestUserOpenId: 'ou_a',
        requestUserUnionId: 'on_a',
        requestLarkAppId: 'app_test',
        senderType: 'user',
      },
    };
    worker.emit('message', rejection);
    await vi.waitFor(() => expect(onOrdinaryImInputRejected).toHaveBeenCalledTimes(1));
    // A concurrent duplicate reject attempt must join the same in-flight
    // handoff rather than invoke the daemon callback again.
    worker.emit('message', rejection);
    await Promise.resolve();
    expect(onOrdinaryImInputRejected).toHaveBeenCalledTimes(1);
    acceptHandoff?.();
    await Promise.resolve();
    await Promise.resolve();
    // A later duplicate after durable acceptance also finds no delivery record.
    worker.emit('message', rejection);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(onOrdinaryImInputRejected).toHaveBeenCalledTimes(1);
    expect(onOrdinaryImInputRejected).toHaveBeenCalledWith(ds, expect.objectContaining({
      turnId: 'om_business',
      rejectedBeforeAdmission: true,
      activeTurnId: 'om_active_a',
      message: expect.objectContaining({
        type: 'message',
        turnId: 'om_business',
        trustedCaller,
        rerouteEnvelope: expect.objectContaining({ turnId: 'om_business' }),
      }),
    }));
    const businessSends = vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.type === 'message' && message?.turnId === 'om_business');
    expect(businessSends).toHaveLength(1);
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('fails a deterministic rejection the daemon cannot reroute at once as not executed, without retrying', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_reply');
    const onOrdinaryImInputRejected = vi.fn(async () => 'not_executed' as const);
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
      onOrdinaryImInputRejected,
    });
    const ds = makeDs();
    forkWorker(ds, 'hello', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'ready', port: 3456, token: 'token' });
    await Promise.resolve();
    sessionReply.mockClear();
    vi.mocked(worker.send).mockImplementation((_message: any, callback?: (err?: Error | null) => void) => {
      callback?.(null);
      return true;
    });

    // A peer bot's message arrives while a caller-less scheduled turn runs, so
    // the daemon has no principal to ask for confirmation.
    const peerBot = {
      requestUserOpenId: 'ou_peer_bot',
      requestUserUnionId: 'on_peer_bot',
      requestLarkAppId: 'app_test',
      senderType: 'bot' as const,
    };
    expect(sendWorkerInput(ds, 'business turn', 'om_business', { trustedCaller: peerBot })).toBe(true);
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_business' });
    const rejection = {
      type: 'turn_input_rejected',
      turnId: 'om_business',
      reason: 'cross_principal_requires_owner_confirmation',
      rejectedBeforeAdmission: true,
      activeTurnId: 'schedule:abcd1234:00000000-0000-4000-8000-000000000000',
    };
    worker.emit('message', rejection);
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(1));
    worker.emit('message', rejection);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(onOrdinaryImInputRejected).toHaveBeenCalledTimes(1);
    const businessSends = vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.type === 'message' && message?.turnId === 'om_business');
    expect(businessSends).toHaveLength(1);
    expect(sessionReply).toHaveBeenCalledTimes(1);
    const terminal = String(sessionReply.mock.calls[0]?.[1]);
    expect(terminal).toContain('没有被执行');
    expect(terminal).toContain('om_business');
    expect(terminal).toContain('cross_principal_requires_owner_confirmation');
    expect(terminal).not.toContain('无法确认这条消息是否已进入 Worker 的执行队列');
  });

  it('retries the exact turn once and reports a visible failure when no receipt ACK arrives', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_failure');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    forkWorker(ds, 'hello', false);
    const worker = forkMock.mock.results.at(-1)!.value;

    expect(sendWorkerInput(ds, 'business turn', 'om_business')).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    let businessSends = vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.type === 'message' && message?.turnId === 'om_business');
    expect(businessSends).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(2_000);
    await Promise.resolve();
    expect(sessionReply).toHaveBeenCalledWith(
      'om_root',
      expect.stringContaining('无法确认这条消息是否已进入 Worker 的执行队列'),
      'text',
      'app_test',
      'om_business',
    );
    businessSends = vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.type === 'message' && message?.turnId === 'om_business');
    expect(businessSends).toHaveLength(2);
  });

  it('waits quietly after parent IPC confirms the enqueue', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_delayed');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    forkWorker(ds, 'hello', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    vi.mocked(worker.send).mockImplementation((_message: any, callback?: (err?: Error | null) => void) => {
      callback?.(null);
      return true;
    });

    expect(sendWorkerInput(ds, 'business turn', 'om_business')).toBe(true);
    await vi.advanceTimersByTimeAsync(90_001);
    await Promise.resolve();

    const businessSends = vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.type === 'message' && message?.turnId === 'om_business');
    expect(businessSends).toHaveLength(1);
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('retries immediately when the parent IPC callback rejects the enqueue', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_failure');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    forkWorker(ds, 'hello', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    vi.mocked(worker.send).mockImplementation((message: any, callback?: (err?: Error | null) => void) => {
      if (message?.type === 'message') callback?.(new Error('channel closed'));
    });

    expect(sendWorkerInput(ds, 'business turn', 'om_business')).toBe(true);
    await vi.runAllTicks();

    const businessSends = vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.type === 'message' && message?.turnId === 'om_business');
    expect(businessSends).toHaveLength(2);
    expect(sessionReply).toHaveBeenCalledWith(
      'om_root',
      expect.stringContaining('无法确认这条消息是否已进入 Worker 的执行队列'),
      'text',
      'app_test',
      'om_business',
    );
  });

  it('waits quietly when an IPC retry is later confirmed', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_delayed');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    forkWorker(ds, 'hello', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    let deliveryAttempt = 0;
    vi.mocked(worker.send).mockImplementation((message: any, callback?: (err?: Error | null) => void) => {
      if (message?.type !== 'message') return true;
      deliveryAttempt += 1;
      callback?.(deliveryAttempt === 1 ? new Error('channel backpressure') : null);
      return true;
    });

    expect(sendWorkerInput(ds, 'business turn', 'om_business')).toBe(true);
    await vi.runAllTicks();
    await vi.advanceTimersByTimeAsync(90_001);
    await Promise.resolve();

    const businessSends = vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.type === 'message' && message?.turnId === 'om_business');
    expect(businessSends).toHaveLength(2);
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('settles a transport retry when the first attempt ACK arrives late', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    forkWorker(ds, 'hello', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'ready', port: 3456, token: 'token' });
    await Promise.resolve();
    sessionReply.mockClear();
    vi.mocked(worker.send).mockImplementation(() => true);

    expect(sendWorkerInput(ds, 'business turn', 'om_business')).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_business' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_business' });
    await vi.advanceTimersByTimeAsync(5_000);

    const businessSends = vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.type === 'message' && message?.turnId === 'om_business');
    expect(businessSends).toHaveLength(2);
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('lets a receipt from the first attempt suppress a late callback error', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    forkWorker(ds, 'hello', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'ready', port: 3456, token: 'token' });
    await Promise.resolve();
    sessionReply.mockClear();
    let callback: ((err?: Error | null) => void) | undefined;
    vi.mocked(worker.send).mockImplementation((_message: any, next?: (err?: Error | null) => void) => {
      callback = next;
      return true;
    });

    expect(sendWorkerInput(ds, 'business turn', 'om_business')).toBe(true);
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_business' });
    callback?.(new Error('late callback error'));
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_business' });
    await vi.advanceTimersByTimeAsync(5_000);

    const businessSends = vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.type === 'message' && message?.turnId === 'om_business');
    expect(businessSends).toHaveLength(1);
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('reports an ambiguous delivery when the live worker exits before receipt', async () => {
    const sessionReply = vi.fn(async () => 'om_failure');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    forkWorker(ds, 'hello', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'ready', port: 3456, token: 'token' });
    await Promise.resolve();
    sessionReply.mockClear();
    vi.mocked(worker.send).mockImplementation((_message: any, callback?: (err?: Error | null) => void) => {
      callback?.(null);
      return true;
    });

    expect(sendWorkerInput(ds, 'business turn', 'om_business')).toBe(true);
    worker.emit('exit', 1, null);
    await Promise.resolve();

    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply.mock.calls[0]?.[1]).toContain('无法确认这条消息是否已进入 Worker 的执行队列');
    expect(sessionReply.mock.calls[0]?.[1]).toContain('不要直接重发');
  });

  it('uses only the startup failure notice when a cold worker exits before ready', async () => {
    const sessionReply = vi.fn(async () => 'om_failure');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    const worker = makeFakeWorker();
    vi.mocked(worker.send).mockImplementation((_message: any, callback?: (err?: Error | null) => void) => {
      callback?.(null);
      return true;
    });
    forkMock.mockImplementationOnce(() => worker);

    forkWorker(ds, 'cold start', 'om_kickoff');
    worker.emit('exit', 1, null);
    await Promise.resolve();

    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply.mock.calls[0]?.[1]).toContain('会话启动失败');
    expect(sessionReply.mock.calls[0]?.[1]).not.toContain('无法确认这条消息');
  });

  it('reports a concurrent follow-up separately when a cold worker exits before ready', async () => {
    const sessionReply = vi.fn(async () => 'om_failure');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    const worker = makeFakeWorker();
    vi.mocked(worker.send).mockImplementation((_message: any, callback?: (err?: Error | null) => void) => {
      callback?.(null);
      return true;
    });
    forkMock.mockImplementationOnce(() => worker);

    forkWorker(ds, 'cold start', 'om_kickoff');
    expect(sendWorkerInput(ds, 'follow-up', 'om_followup')).toBe(true);
    worker.emit('exit', 1, null);
    await Promise.resolve();

    expect(sessionReply).toHaveBeenCalledTimes(2);
    expect(sessionReply.mock.calls.map(call => call[1])).toEqual(expect.arrayContaining([
      expect.stringContaining('会话启动失败'),
      expect.stringContaining('无法确认这条消息是否已进入 Worker 的执行队列'),
    ]));
    expect(sessionReply.mock.calls.filter(call => call[4] === 'om_kickoff')).toHaveLength(1);
    expect(sessionReply.mock.calls.filter(call => call[4] === 'om_followup')).toHaveLength(1);
  });

  it('suppresses ordinary delivery failure during an intentional routing transfer', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    forkWorker(ds, 'hello', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.connected = true;
    worker.exitCode = null;
    worker.signalCode = null;
    worker.emit('message', { type: 'ready', port: 3456, token: 'token' });
    await Promise.resolve();
    sessionReply.mockClear();
    vi.mocked(worker.send).mockImplementation((message: any, callback?: (err?: Error | null) => void) => {
      callback?.(null);
      if (message?.type === 'detach_for_transfer') {
        queueMicrotask(() => {
          worker.emit('message', { type: 'transfer_detached', requestId: message.requestId });
          worker.exitCode = 0;
          worker.emit('exit', 0, null);
        });
      }
      return true;
    });

    expect(sendWorkerInput(ds, 'business turn', 'om_business')).toBe(true);
    await expect(detachWorkerForTransfer(ds, { timeoutMs: 100 })).resolves.toBe(true);
    await Promise.resolve();

    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('reports an honest unconfirmed notice when suspendWorker retires the worker before commit', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs({ initConfig: { backendType: 'tmux' } as any });
    forkWorker(ds, 'hello', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'ready', port: 3456, token: 'token' });
    await Promise.resolve();
    sessionReply.mockClear();
    vi.mocked(worker.send).mockImplementation((_message: any, callback?: (err?: Error | null) => void) => {
      callback?.(null);
      return true;
    });

    // The daemon never observes a commit ACK for this turn: suspend detaches
    // the worker and destroys the CLI, and nothing redelivers the message. A
    // deliberate retirement must not misreport an ambiguous crash, but it must
    // not stay silent either — the user gets one honest unconfirmed notice
    // that asks them to check the session before resending.
    expect(sendWorkerInput(ds, 'business turn', 'om_business')).toBe(true);
    expect(suspendWorker(ds, 'test_retirement')).toBe(true);
    worker.emit('exit', 0, null);
    await Promise.resolve();

    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply.mock.calls[0]?.[1]).toContain('主动休眠或更换');
    expect(sessionReply.mock.calls[0]?.[1]).toContain('若未执行，再重新发送');
    expect(sessionReply.mock.calls[0]?.[1]).not.toContain('无法确认这条消息是否已进入 Worker 的执行队列');
    expect(sessionReply.mock.calls[0]?.[4]).toBe('om_business');
  });

  it('stays silent when the commit ACK arrives after suspendWorker detached the worker', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs({ initConfig: { backendType: 'tmux' } as any });
    forkWorker(ds, 'hello', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'ready', port: 3456, token: 'token' });
    await Promise.resolve();
    sessionReply.mockClear();
    vi.mocked(worker.send).mockImplementation((_message: any, callback?: (err?: Error | null) => void) => {
      callback?.(null);
      return true;
    });

    // The worker committed the turn, but its fire-and-forget ACK drains only
    // AFTER suspendWorker nulled ds.worker. The stale-worker gate must still
    // let the old worker settle its own delivery record, or the exit
    // settlement would misreport a committed turn as unconfirmed.
    expect(sendWorkerInput(ds, 'business turn', 'om_business')).toBe(true);
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_business' });
    expect(suspendWorker(ds, 'test_retirement')).toBe(true);
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_business' });
    worker.emit('exit', 0, null);
    await Promise.resolve();

    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('stays silent when the commit ACK arrives after a replacement fork advanced the generation', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    forkWorker(ds, 'hello', false);
    const oldWorker = forkMock.mock.results.at(-1)!.value;
    oldWorker.emit('message', { type: 'ready', port: 3456, token: 'token' });
    await Promise.resolve();
    sessionReply.mockClear();
    vi.mocked(oldWorker.send).mockImplementation((_message: any, callback?: (err?: Error | null) => void) => {
      callback?.(null);
      return true;
    });

    expect(sendWorkerInput(ds, 'business turn', 'om_business')).toBe(true);
    // Replacement fork: reserveWorkerGeneration advances the generation and
    // the double-fork guard retires the old worker before its ACKs drain.
    forkWorker(ds, '', true);
    oldWorker.emit('message', { type: 'turn_input_committed', turnId: 'om_business' });
    oldWorker.emit('exit', 0, null);
    await Promise.resolve();

    expect(sessionReply).not.toHaveBeenCalled();
  });

  it.each([{ live: true }, { live: false }])('retires the exact old broker generation before replacement spawn (live old worker=$live)', async ({ live }) => {
    const events: string[] = [];
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
      onWorkerGenerationRetired: async (_session, { workerGeneration }) => {
        events.push(`retire:${workerGeneration}@${ds.workerGeneration}`);
      },
    });
    const ds = makeDs();
    ds.session.sessionId = `sid-strict-retirement-${live}`;
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    forkMock.mockImplementation(() => { events.push('fork'); return makeFakeWorker(); });
    forkWorker(ds, 'hello', false);
    const oldWorker = forkMock.mock.results.at(-1)!.value;
    oldWorker.emit('message', { type: 'ready', port: 3456, token: 'token' });
    await Promise.resolve();
    Object.assign(ds.session, { bytecloudBrokerStrict: true, bytecloudBrokerColdStart: true });
    ds.initConfig = { ...ds.initConfig, bytedcliContainment: {} } as any;
    if (!live) { ds.worker = null; ds.workerReady = false; }

    forkWorker(ds, '', true);
    const duplicateAdmission = vi.fn();
    forkWorker(ds, 'second-replacement', true, { onAdmission: duplicateAdmission });
    expect(duplicateAdmission).toHaveBeenCalledWith('rejected');
    expect(forkMock).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(forkMock).toHaveBeenCalledTimes(2));
    expect(events).toEqual(['fork', 'retire:1@2', 'fork']);
  });

  it('does not overwrite a pending retirement when the old worker exits', async () => {
    let release!: () => void;
    const cleanup = new Promise<void>(resolve => { release = resolve; });
    const retired: number[] = [];
    const firstAdmission = vi.fn(), retryAdmission = vi.fn();
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
      onWorkerGenerationRetired: async (_session, { workerGeneration }) => {
        retired.push(workerGeneration);
        if (workerGeneration === 1) await cleanup;
      },
    });
    const ds = makeDs(); ds.session.sessionId = 'sid-strict-retirement-exit';
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    forkWorker(ds, 'hello', false);
    const oldWorker = forkMock.mock.results.at(-1)!.value;
    oldWorker.emit('message', { type: 'ready', port: 3456, token: 'token' });
    await Promise.resolve();
    Object.assign(ds.session, { bytecloudBrokerStrict: true, bytecloudBrokerColdStart: true });
    ds.initConfig = { ...ds.initConfig, bytedcliContainment: {} } as any;

    forkWorker(ds, 'first-replacement', true, { onAdmission: firstAdmission });
    await Promise.resolve();
    expect(firstAdmission).toHaveBeenCalledWith('deferred');
    expect(retired).toEqual([1]);
    oldWorker.emit('exit', 0, null);
    release();
    await vi.waitFor(() => expect(firstAdmission).toHaveBeenCalledWith('rejected'));
    expect(forkMock).toHaveBeenCalledTimes(1);

    forkWorker(ds, 'explicit-retry', true, { onAdmission: retryAdmission });
    await vi.waitFor(() => expect(forkMock).toHaveBeenCalledTimes(2));
    expect(retired).toEqual([1, ds.workerGeneration - 1]);
  });

  it('settles the original replacement when runtime identity changes during cleanup', async () => {
    let release!: () => void;
    const cleanup = new Promise<void>(resolve => { release = resolve; });
    const admission = vi.fn();
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'), getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1, closeSession: vi.fn(),
      onWorkerGenerationRetired: async () => cleanup,
    });
    const ds = makeDs(); ds.session.sessionId = 'sid-strict-retirement-takeover';
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    forkWorker(ds, 'hello', false);
    const oldWorker = forkMock.mock.results.at(-1)!.value;
    oldWorker.emit('message', { type: 'ready', port: 3456, token: 'token' });
    await Promise.resolve();
    Object.assign(ds.session, { bytecloudBrokerStrict: true, bytecloudBrokerColdStart: true });
    ds.initConfig = { ...ds.initConfig, bytedcliContainment: {} } as any;
    forkWorker(ds, 'original-replacement', true, { onAdmission: admission });
    await Promise.resolve();
    setActiveSessionsRegistry(new Map());
    release();
    await vi.waitFor(() => expect(admission).toHaveBeenCalledWith('rejected'));
    expect(forkMock).toHaveBeenCalledTimes(1);
  });

  it('stays silent when suspendWorker retires the worker after the turn committed', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs({ initConfig: { backendType: 'tmux' } as any });
    forkWorker(ds, 'hello', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'ready', port: 3456, token: 'token' });
    await Promise.resolve();
    sessionReply.mockClear();
    vi.mocked(worker.send).mockImplementation((_message: any, callback?: (err?: Error | null) => void) => {
      callback?.(null);
      return true;
    });

    expect(sendWorkerInput(ds, 'business turn', 'om_business')).toBe(true);
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_business' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_business' });
    expect(suspendWorker(ds, 'test_retirement')).toBe(true);
    worker.emit('exit', 0, null);
    await Promise.resolve();

    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('reports the retirement notice instead of the pre-ready exit notice when suspendWorker retires a cold-starting worker', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs({ initConfig: { backendType: 'tmux' } as any });
    const worker = makeFakeWorker();
    vi.mocked(worker.send).mockImplementation((_message: any, callback?: (err?: Error | null) => void) => {
      callback?.(null);
      return true;
    });
    forkMock.mockImplementationOnce(() => worker);

    // Cold start with a tracked prompt; suspend lands BEFORE the worker ever
    // reports ready (reachable in production: a re-forked session can carry the
    // previous generation's lastScreenStatus='idle' into the pre-ready window,
    // where the idle sweeper may suspend it under live_worker_cap).
    forkWorker(ds, 'cold start', 'om_kickoff');
    // The IPC preload ACKs the receipt before the full worker module loads,
    // so a real pre-ready record is received-but-uncommitted, not blank.
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_kickoff' });
    expect(suspendWorker(ds, 'pre_ready_retirement')).toBe(true);
    worker.emit('exit', 0, null);
    await Promise.resolve();

    // A deliberate suspend exits with code 0 and killed=false. It must not be
    // misreported as "exited before becoming ready" or as an ambiguous crash
    // — but the opening prompt never produced a commit ACK, so the user still
    // gets exactly one honest unconfirmed notice.
    expect(worker.killed).toBe(false);
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply.mock.calls[0]?.[1]).toContain('主动休眠或更换');
    expect(sessionReply.mock.calls[0]?.[1]).not.toContain('就绪前退出');
    expect(sessionReply.mock.calls[0]?.[1]).not.toContain('无法确认这条消息是否已进入 Worker 的执行队列');
    expect(sessionReply.mock.calls[0]?.[4]).toBe('om_kickoff');
  });

  it('renders the retirement unconfirmed notice in the bot English locale', async () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ lang: 'en' }));
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs({ initConfig: { backendType: 'tmux' } as any });
    forkWorker(ds, 'hello', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'ready', port: 3456, token: 'token' });
    await Promise.resolve();
    sessionReply.mockClear();
    vi.mocked(worker.send).mockImplementation((_message: any, callback?: (err?: Error | null) => void) => {
      callback?.(null);
      return true;
    });

    expect(sendWorkerInput(ds, 'business turn', 'om_business')).toBe(true);
    expect(suspendWorker(ds, 'test_retirement')).toBe(true);
    worker.emit('exit', 0, null);
    await Promise.resolve();

    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply.mock.calls[0]?.[1]).toContain('deliberately suspended or replaced');
    expect(sessionReply.mock.calls[0]?.[1]).toContain('resend the message only if it did not run');
  });

  it('renders delivery failure notices in the bot English locale', async () => {
    vi.useFakeTimers();
    vi.mocked(getBot).mockImplementation(() => defaultBot({ lang: 'en' }));
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    forkWorker(ds, 'hello', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'ready', port: 3456, token: 'token' });
    await Promise.resolve();
    sessionReply.mockClear();
    vi.mocked(worker.send).mockImplementation(() => true);
    expect(sendWorkerInput(ds, 'delivery failed', 'om_delivery_failed')).toBe(true);
    await vi.advanceTimersByTimeAsync(4_000);

    expect(sessionReply.mock.calls.map(call => call[1])).toEqual([
      expect.stringContaining('could not confirm whether this message entered the Worker execution queue'),
    ]);
    expect(sessionReply.mock.calls.every(call => String(call[1]).includes('do not resend'))).toBe(true);
  });

  it('retries a turn that the worker received but could not enqueue', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_failure');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    forkWorker(ds, 'hello', false);
    const worker = forkMock.mock.results.at(-1)!.value;

    expect(sendWorkerInput(ds, 'business turn', 'om_business')).toBe(true);
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_business' });
    worker.emit('message', {
      type: 'turn_input_rejected',
      turnId: 'om_business',
      reason: 'cli_input_unavailable',
    });
    let businessSends = vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.type === 'message' && message?.turnId === 'om_business');
    expect(businessSends).toHaveLength(2);

    worker.emit('message', { type: 'turn_input_received', turnId: 'om_business' });
    worker.emit('message', {
      type: 'turn_input_rejected',
      turnId: 'om_business',
      reason: 'cli_input_unavailable',
    });
    await Promise.resolve();

    expect(sessionReply).toHaveBeenCalledWith(
      'om_root',
      expect.stringContaining('无法确认这条消息是否已进入 Worker 的执行队列'),
      'text',
      'app_test',
      'om_business',
    );
    businessSends = vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.type === 'message' && message?.turnId === 'om_business');
    expect(businessSends).toHaveLength(2);
  });

  it('ignores a stale worker ACK and fails the original generation visibly', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_failure');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    forkWorker(ds, 'first', false);
    const firstWorker = forkMock.mock.results.at(-1)!.value;
    expect(sendWorkerInput(ds, 'business turn', 'om_business')).toBe(true);

    forkWorker(ds, 'replacement', { resume: true });
    firstWorker.emit('message', { type: 'turn_input_received', turnId: 'om_business' });
    await vi.advanceTimersByTimeAsync(2_000);
    await Promise.resolve();

    expect(sessionReply).toHaveBeenCalledWith(
      'om_root',
      expect.stringContaining('无法确认这条消息是否已进入 Worker 的执行队列'),
      'text',
      'app_test',
      'om_business',
    );
  });

  it('keeps a transport-confirmed cold-start init queued when the worker is slow', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_delayed');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    const worker = makeFakeWorker();
    vi.mocked(worker.send).mockImplementation((_message: any, callback?: (err?: Error | null) => void) => {
      callback?.(null);
      return true;
    });
    forkMock.mockImplementationOnce(() => worker);

    forkWorker(ds, 'cold start', 'om_kickoff');
    await vi.advanceTimersByTimeAsync(90_001);
    await Promise.resolve();

    const initSends = vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.type === 'init' && message?.turnId === 'om_kickoff');
    expect(initSends).toHaveLength(1);
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('waits quietly during a slow startup after init is received', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_failure');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();

    forkWorker(ds, 'cold start', 'om_kickoff');
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_kickoff' });
    await vi.advanceTimersByTimeAsync(90_001);

    const initSends = vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.type === 'init' && message?.turnId === 'om_kickoff');
    expect(initSends).toHaveLength(1);
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('waits quietly for a non-codex cold start and follow-up to commit', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_delayed');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    vi.mocked(getBot).mockReturnValueOnce({
      config: {
        larkAppId: 'app_claude',
        larkAppSecret: 'secret',
        cliId: 'claude-code',
        wrapperCli: 'claude',
        model: 'claude-3-7-sonnet',
        plugins: [],
        skills: { include: [] },
      },
      resolvedAllowedUsers: [],
      botOpenId: 'ou_bot',
      botName: 'ClaudeBot',
    } as any);
    const ds = makeDs({ larkAppId: 'app_claude' });

    forkWorker(ds, 'cold start claude', 'om_claude_kickoff');
    expect(ds.initConfig?.cliId).toBe('claude-code');
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_claude_kickoff' });

    await vi.advanceTimersByTimeAsync(90_001);
    expect(sessionReply).not.toHaveBeenCalled();

    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_claude_kickoff' });

    // Follow-up message arriving before worker emits ready (still cold starting) must also be protected
    expect(sendWorkerInput(ds, 'followup prompt', 'om_claude_followup')).toBe(true);
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_claude_followup' });
    await vi.advanceTimersByTimeAsync(90_001);
    expect(sessionReply).not.toHaveBeenCalled();
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_claude_followup' });

    await vi.advanceTimersByTimeAsync(90_000);
    expect(sessionReply).not.toHaveBeenCalled();
  });
});

describe('TraeX task continuation', () => {
  const trustedCaller = {
    requestUserOpenId: 'ou_owner',
    requestUserUnionId: 'on_owner',
    requestLarkAppId: 'app_test',
    senderType: 'user' as const,
  };

  function startTraexLease(botOverrides: Record<string, unknown> = {}) {
    vi.useFakeTimers();
    process.env.BOTMUX_TASK_CONTINUATION_ENABLED = 'true';
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'traex', ...botOverrides }));
    const ds = makeDs();
    if (botOverrides.backendType === 'pty') {
      ds.session.backendType = 'hc';
    }
    forkWorker(ds, 'original task', 'om_original');
    const worker = forkMock.mock.results.at(-1)!.value;
    ds.workerReady = true;
    worker.emit('message', {
      type: 'task_continuation_rpc_status',
      sessionId: ds.session.sessionId,
      rpcGeneration: 'rpc-proof',
      eligible: true,
    });
    expect(startReadonlyTaskContinuation(ds.session, {
      turnId: 'om_original',
      workerGeneration: ds.workerGeneration!,
      authorizationMode: 'inherited',
      startMode: 'explicit',
      trustedCaller,
      ttlMs: 60_000,
      maxContinuations: 2,
    })).toMatchObject({ status: 'active', continuationsStarted: 0 });
    return { ds, worker };
  }

  it('automatically arms an admitted user turn when RPC proof arrives afterwards', () => {
    vi.useFakeTimers();
    process.env.BOTMUX_TASK_CONTINUATION_ENABLED = 'true';
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'traex' }));
    const ds = makeDs();
    forkWorker(ds, 'original task', 'om_original');
    const worker = forkMock.mock.results.at(-1)!.value;
    ds.activeInteractiveTurn = { turnId: 'om_original', caller: trustedCaller };
    ds.managedTurnOrigin = { capability: 'capability', turnId: 'om_original' };

    worker.emit('message', {
      type: 'task_continuation_rpc_status',
      sessionId: ds.session.sessionId,
      rpcGeneration: 'rpc-proof',
      eligible: true,
    });

    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      logicalTurnId: 'om_original',
      currentTurnId: 'om_original',
      currentWorkerGeneration: ds.workerGeneration,
      status: 'active',
      authorizationMode: 'inherited',
      startMode: 'automatic',
      trustedCaller,
    });
  });

  it('settles an automatically armed normal completion after a default progress reply', async () => {
    vi.useFakeTimers();
    process.env.BOTMUX_TASK_CONTINUATION_ENABLED = 'true';
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'traex' }));
    const ds = makeDs();
    forkWorker(ds, 'ordinary question', 'om_original');
    const worker = forkMock.mock.results.at(-1)!.value;
    ds.activeInteractiveTurn = { turnId: 'om_original', caller: trustedCaller };
    ds.managedTurnOrigin = { capability: 'capability', turnId: 'om_original' };
    worker.emit('message', {
      type: 'task_continuation_rpc_status',
      sessionId: ds.session.sessionId,
      rpcGeneration: 'rpc-proof',
      eligible: true,
    });
    worker.emit('message', {
      type: 'explicit_reply_observed',
      turnId: 'om_original',
      messageId: 'om_progress_reply',
      responseKind: 'progress',
    });
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_original',
      status: 'completed',
    });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(15_000);

    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      logicalTurnId: 'om_original',
      currentTurnId: 'om_original',
      startMode: 'automatic',
      status: 'completed',
      continuationsStarted: 0,
    });
    expect(vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.type === 'message'
        && message?.turnId?.startsWith('bmx-continuation-'))).toHaveLength(0);
  });

  it('automatically arms when turn authority arrives after RPC proof', () => {
    vi.useFakeTimers();
    process.env.BOTMUX_TASK_CONTINUATION_ENABLED = 'true';
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'traex' }));
    const ds = makeDs();
    forkWorker(ds, 'original task', 'om_original');
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', {
      type: 'task_continuation_rpc_status',
      sessionId: ds.session.sessionId,
      rpcGeneration: 'rpc-proof',
      eligible: true,
    });
    expect(ds.session.readonlyTaskContinuation).toBeUndefined();

    ds.activeInteractiveTurn = { turnId: 'om_original', caller: trustedCaller };
    ds.managedTurnOrigin = { capability: 'capability', turnId: 'om_original' };
    expect(ensureAutomaticTaskContinuationLease(ds)).toBe(true);
    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      logicalTurnId: 'om_original',
      status: 'active',
    });
  });

  it('automatically arms when the live managed-turn proof is the last proof to arrive', () => {
    vi.useFakeTimers();
    process.env.BOTMUX_TASK_CONTINUATION_ENABLED = 'true';
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'traex' }));
    const ds = makeDs();
    forkWorker(ds, 'original task', 'om_original');
    const worker = forkMock.mock.results.at(-1)!.value;
    ds.activeInteractiveTurn = { turnId: 'om_original', caller: trustedCaller };
    worker.emit('message', {
      type: 'task_continuation_rpc_status',
      sessionId: ds.session.sessionId,
      rpcGeneration: 'rpc-proof',
      eligible: true,
    });
    expect(ds.session.readonlyTaskContinuation).toBeUndefined();

    worker.emit('message', {
      type: 'managed_turn_origin',
      sessionId: ds.session.sessionId,
      capability: 'capability',
      turnId: 'om_original',
    });

    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      logicalTurnId: 'om_original',
      status: 'active',
    });
  });

  it('automatically continues an allowlisted rate limit without an explicit start call', async () => {
    vi.useFakeTimers();
    process.env.BOTMUX_TASK_CONTINUATION_ENABLED = 'true';
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'traex' }));
    const ds = makeDs();
    forkWorker(ds, 'original task', 'om_original');
    const worker = forkMock.mock.results.at(-1)!.value;
    ds.activeInteractiveTurn = { turnId: 'om_original', caller: trustedCaller };
    ds.managedTurnOrigin = { capability: 'capability', turnId: 'om_original' };
    worker.emit('message', {
      type: 'task_continuation_rpc_status',
      sessionId: ds.session.sessionId,
      rpcGeneration: 'rpc-proof',
      eligible: true,
    });

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_original',
      status: 'failed',
      errorCode: 'codex_rate_limited',
    });
    await Promise.resolve();
    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      status: 'backoff',
      lastErrorCode: 'codex_rate_limited',
      continuationsStarted: 0,
    });

    ds.workerReady = true;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.type === 'message'
        && message?.turnId?.startsWith('bmx-continuation-'))).toHaveLength(1);
  });

  it('does not silently re-arm a turn after explicit cancellation', () => {
    vi.useFakeTimers();
    process.env.BOTMUX_TASK_CONTINUATION_ENABLED = 'true';
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'traex' }));
    const ds = makeDs();
    forkWorker(ds, 'original task', 'om_original');
    const worker = forkMock.mock.results.at(-1)!.value;
    ds.activeInteractiveTurn = { turnId: 'om_original', caller: trustedCaller };
    ds.managedTurnOrigin = { capability: 'capability', turnId: 'om_original' };
    worker.emit('message', {
      type: 'task_continuation_rpc_status',
      sessionId: ds.session.sessionId,
      rpcGeneration: 'rpc-proof',
      eligible: true,
    });
    expect(cancelReadonlyTaskContinuationExplicit(ds.session, 'om_original'))
      .toMatchObject({ status: 'cancelled' });

    worker.emit('message', {
      type: 'task_continuation_rpc_status',
      sessionId: ds.session.sessionId,
      rpcGeneration: 'rpc-proof-repeat',
      eligible: true,
    });

    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      logicalTurnId: 'om_original',
      status: 'cancelled',
    });
  });

  it('does not silently re-arm a turn after it starts awaiting user input', () => {
    vi.useFakeTimers();
    process.env.BOTMUX_TASK_CONTINUATION_ENABLED = 'true';
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'traex' }));
    const ds = makeDs();
    forkWorker(ds, 'original task', 'om_original');
    const worker = forkMock.mock.results.at(-1)!.value;
    ds.activeInteractiveTurn = { turnId: 'om_original', caller: trustedCaller };
    ds.managedTurnOrigin = { capability: 'capability', turnId: 'om_original' };
    worker.emit('message', {
      type: 'task_continuation_rpc_status',
      sessionId: ds.session.sessionId,
      rpcGeneration: 'rpc-proof',
      eligible: true,
    });
    expect(awaitReadonlyTaskContinuationUser(ds.session, 'om_original'))
      .toMatchObject({ status: 'awaiting_user' });

    worker.emit('message', {
      type: 'task_continuation_rpc_status',
      sessionId: ds.session.sessionId,
      rpcGeneration: 'rpc-proof-repeat',
      eligible: true,
    });
    worker.emit('message', {
      type: 'managed_turn_origin',
      sessionId: ds.session.sessionId,
      capability: 'capability-repeat',
      turnId: 'om_original',
    });

    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      logicalTurnId: 'om_original',
      status: 'awaiting_user',
    });
  });

  it.each([
    ['bot caller', 'om_original', { ...trustedCaller, senderType: 'bot' as const }],
    ['synthetic turn', 'bmx-synthetic', trustedCaller],
  ])('does not automatically arm an ineligible %s', (_label, turnId, caller) => {
    vi.useFakeTimers();
    process.env.BOTMUX_TASK_CONTINUATION_ENABLED = 'true';
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'traex' }));
    const ds = makeDs();
    forkWorker(ds, 'original task', turnId);
    const worker = forkMock.mock.results.at(-1)!.value;
    ds.activeInteractiveTurn = { turnId, caller };
    ds.managedTurnOrigin = { capability: 'capability', turnId };
    worker.emit('message', {
      type: 'task_continuation_rpc_status',
      sessionId: ds.session.sessionId,
      rpcGeneration: 'rpc-proof',
      eligible: true,
    });

    expect(ds.session.readonlyTaskContinuation).toBeUndefined();
  });

  it.each([
    ['shared/adopt session', { adoptedFrom: { sessionId: 'external' } }, undefined],
    ['VC receiver', {}, {
      vcMeetingReceiver: { listenerAppId: 'app', meetingId: 'm', memberId: 'u', memberEpoch: 1 },
    }],
    ['deferred schedule', {}, { deferredScheduleRun: { turnId: 'schedule-turn' } }],
    ['external topicless trigger', {}, { externalTriggerTopicless: true }],
  ])('does not automatically arm an ineligible %s', (_label, daemonShape, sessionShape) => {
    vi.useFakeTimers();
    process.env.BOTMUX_TASK_CONTINUATION_ENABLED = 'true';
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'traex' }));
    const ds = makeDs();
    forkWorker(ds, 'original task', 'om_original');
    const worker = forkMock.mock.results.at(-1)!.value;
    Object.assign(ds, daemonShape);
    if (sessionShape) Object.assign(ds.session, sessionShape);
    ds.activeInteractiveTurn = { turnId: 'om_original', caller: trustedCaller };
    ds.managedTurnOrigin = { capability: 'capability', turnId: 'om_original' };

    worker.emit('message', {
      type: 'task_continuation_rpc_status',
      sessionId: ds.session.sessionId,
      rpcGeneration: 'rpc-proof',
      eligible: true,
    });

    expect(ds.session.readonlyTaskContinuation).toBeUndefined();
  });

  it('fails closed without dispatch when automatic lease persistence fails', () => {
    vi.useFakeTimers();
    process.env.BOTMUX_TASK_CONTINUATION_ENABLED = 'true';
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'traex' }));
    const ds = makeDs();
    forkWorker(ds, 'original task', 'om_original');
    const worker = forkMock.mock.results.at(-1)!.value;
    ds.activeInteractiveTurn = { turnId: 'om_original', caller: trustedCaller };
    ds.managedTurnOrigin = { capability: 'capability', turnId: 'om_original' };
    vi.mocked(sessionStore.updateSession).mockImplementationOnce(() => {
      throw new Error('session store unavailable');
    });

    worker.emit('message', {
      type: 'task_continuation_rpc_status',
      sessionId: ds.session.sessionId,
      rpcGeneration: 'rpc-proof',
      eligible: true,
    });

    expect(ds.session.readonlyTaskContinuation).toBeUndefined();
    expect(vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.turnId?.startsWith('bmx-continuation-'))).toHaveLength(0);
  });

  it('does not automatically arm without the rollout switch or the current RPC proof', () => {
    vi.useFakeTimers();
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'traex' }));
    const ds = makeDs();
    forkWorker(ds, 'original task', 'om_original');
    ds.activeInteractiveTurn = { turnId: 'om_original', caller: trustedCaller };
    ds.managedTurnOrigin = { capability: 'capability', turnId: 'om_original' };

    expect(ensureAutomaticTaskContinuationLease(ds)).toBe(false);
    process.env.BOTMUX_TASK_CONTINUATION_ENABLED = 'true';
    expect(ensureAutomaticTaskContinuationLease(ds)).toBe(false);
    expect(ds.session.readonlyTaskContinuation).toBeUndefined();
  });

  it('continues a completed turn and the exact output-limit failure without replaying the task', async () => {
    const { ds, worker } = startTraexLease();

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_original',
      status: 'completed',
    });
    await Promise.resolve();
    expect(ds.session.readonlyTaskContinuation).toMatchObject({ status: 'backoff' });

    await vi.advanceTimersByTimeAsync(1_000);
    const first = vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .find(message => message?.type === 'message'
        && message?.turnId?.startsWith('bmx-continuation-'));
    expect(first).toEqual(expect.objectContaining({
      content: expect.stringContaining('[BOTMUX_CONTINUATION]'),
    }));
    expect(first.content).not.toContain('original task');

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: first.turnId,
      dispatchAttempt: first.dispatchAttempt,
      status: 'failed',
      errorCode: 'codex_output_limit_exceeded',
    });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1_000);

    const continuations = vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.type === 'message'
        && message?.turnId?.startsWith('bmx-continuation-'));
    expect(continuations).toHaveLength(2);
    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      status: 'active',
      continuationsStarted: 2,
      currentTurnId: continuations[1].turnId,
    });
  });

  it('ignores the MR1 failed-turn fallback and lets the exact output-limit terminal continue', async () => {
    const { ds, worker } = startTraexLease();

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_original',
      status: 'completed',
    });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1_000);

    const first = vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .find(message => message?.type === 'message'
        && message?.turnId?.startsWith('bmx-continuation-'));
    expect(first).toEqual(expect.objectContaining({ dispatchAttempt: 1 }));

    worker.emit('message', {
      type: 'final_output',
      sessionId: ds.session.sessionId,
      turnId: first.turnId,
      dispatchAttempt: first.dispatchAttempt,
      lastUuid: 'mr1-failed-turn-fallback',
      content: 'model output limit exceeded: max_output_tokens',
      turnFailed: true,
    });
    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      status: 'active',
      currentTurnId: first.turnId,
      continuationsStarted: 1,
    });

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: first.turnId,
      dispatchAttempt: first.dispatchAttempt,
      status: 'failed',
      errorCode: 'codex_output_limit_exceeded',
    });
    await Promise.resolve();
    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      status: 'backoff',
      continuationsStarted: 1,
    });

    await vi.advanceTimersByTimeAsync(1_000);
    const continuations = vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.type === 'message'
        && message?.turnId?.startsWith('bmx-continuation-'));
    expect(continuations).toHaveLength(2);
    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      status: 'active',
      continuationsStarted: 2,
      currentTurnId: continuations[1].turnId,
    });
  });

  it('does not mistake the original turn MR1 failed fallback for business-final proof', async () => {
    const { ds, worker } = startTraexLease();

    worker.emit('message', {
      type: 'final_output',
      sessionId: ds.session.sessionId,
      turnId: 'om_original',
      lastUuid: 'mr1-original-failed-turn-fallback',
      content: 'model output limit exceeded: max_output_tokens',
      turnFailed: true,
    });
    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      status: 'active',
      currentTurnId: 'om_original',
      continuationsStarted: 0,
    });

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_original',
      status: 'failed',
      errorCode: 'codex_output_limit_exceeded',
    });
    await Promise.resolve();
    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      status: 'backoff',
      continuationsStarted: 0,
    });

    await vi.advanceTimersByTimeAsync(1_000);
    const continuations = vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.type === 'message'
        && message?.turnId?.startsWith('bmx-continuation-'));
    expect(continuations).toHaveLength(1);
    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      status: 'active',
      continuationsStarted: 1,
      currentTurnId: continuations[0].turnId,
    });
  });

  it('keeps an overdue restored backoff waiting for the live worker RPC proof', async () => {
    vi.useFakeTimers();
    process.env.BOTMUX_TASK_CONTINUATION_ENABLED = 'true';
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'traex' }));
    const now = Date.now();
    const ds = makeDs();
    ds.session.cliId = 'traex';
    ds.session.workerGeneration = 7;
    ds.session.readonlyTaskContinuation = {
      leaseId: 'readonly-cold-backoff',
      logicalTurnId: 'om_original',
      currentTurnId: 'om_original',
      currentWorkerGeneration: 7,
      createdAt: now - 10_000,
      expiresAt: now + 60_000,
      maxContinuations: 2,
      continuationsStarted: 0,
      authorizationMode: 'inherited',
      trustedCaller,
      status: 'backoff',
      nextAttemptAt: now - 1,
    };

    forkWorker(ds, '', { resume: true });
    const worker = forkMock.mock.results.at(-1)!.value;
    await vi.advanceTimersByTimeAsync(2_000);

    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      status: 'backoff',
      continuationsStarted: 0,
    });
    expect(vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.turnId?.startsWith('bmx-continuation-'))).toHaveLength(0);

    worker.emit('message', { type: 'ready', port: 3456, token: 'token' });
    worker.emit('message', {
      type: 'task_continuation_rpc_status',
      sessionId: ds.session.sessionId,
      rpcGeneration: 'rpc-proof-after-restore',
      eligible: true,
    });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1_000);

    const continuations = vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.type === 'message'
        && message?.turnId?.startsWith('bmx-continuation-'));
    expect(continuations).toHaveLength(1);
    expect(continuations[0]).toEqual(expect.objectContaining({
      dispatchAttempt: 1,
      taskContinuation: {
        leaseId: 'readonly-cold-backoff',
        rpcGeneration: 'rpc-proof-after-restore',
        authorizationMode: 'inherited',
      },
      trustedCaller,
    }));
    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      status: 'active',
      continuationsStarted: 1,
      currentTurnId: continuations[0].turnId,
      currentWorkerGeneration: 8,
    });
    expect(ds.activeInteractiveTurn).toEqual({
      turnId: continuations[0].turnId,
      caller: trustedCaller,
    });

    await vi.advanceTimersByTimeAsync(5_000);
    expect(vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.turnId?.startsWith('bmx-continuation-'))).toHaveLength(1);
  });

  it('binds managed current-actor provenance to the inherited continuation caller', async () => {
    const { ds, worker } = startTraexLease();
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_original',
      status: 'completed',
    });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1_000);

    const continuation = vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .find(message => message?.type === 'message'
        && message?.turnId?.startsWith('bmx-continuation-'));
    worker.emit('message', {
      type: 'managed_turn_origin',
      sessionId: ds.session.sessionId,
      capability: 'continuation-live-capability',
      turnId: continuation.turnId,
      dispatchAttempt: continuation.dispatchAttempt,
    });

    expect(ds.managedTurnOrigin).toMatchObject({
      turnId: continuation.turnId,
      dispatchAttempt: continuation.dispatchAttempt,
      callerOpenId: trustedCaller.requestUserOpenId,
    });
  });

  it('continues a transient connection failure with bounded backoff', async () => {
    const { ds, worker } = startTraexLease();
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_original',
      status: 'failed',
      errorCode: 'codex_connection_failed',
    });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      status: 'active',
      lastErrorCode: 'codex_connection_failed',
      continuationsStarted: 1,
    });
    expect(vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.turnId?.startsWith('bmx-continuation-'))).toHaveLength(1);
  });

  it('awaits user when the original turn CLI exits without a dispatch attempt', async () => {
    const { ds, worker } = startTraexLease();

    worker.emit('message', {
      type: 'claude_exit',
      code: 17,
      signal: null,
      turnId: 'om_original',
    });
    await Promise.resolve();

    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      status: 'awaiting_user',
      currentTurnId: 'om_original',
      continuationsStarted: 0,
      lastErrorCode: 'cli_exit',
    });
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'restart',
      reason: 'cli_crash',
    }));

    worker.emit('message', { type: 'ready', port: 3456, token: 'replacement' });
    worker.emit('message', {
      type: 'task_continuation_rpc_status',
      sessionId: ds.session.sessionId,
      rpcGeneration: 'rpc-proof-after-cli-exit',
      eligible: true,
    });
    await vi.advanceTimersByTimeAsync(5_000);

    expect(vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.type === 'message'
        && message?.turnId?.startsWith('bmx-continuation-'))).toHaveLength(0);
  });

  it('fails visibly when a crashed hc worker leaves its backend unverified while awaiting user', async () => {
    const { ds, worker } = startTraexLease({ backendType: 'pty' });

    worker.emit('exit', 9, null);
    await Promise.resolve();
    await Promise.resolve();

    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      status: 'failed',
      currentTurnId: 'om_original',
      continuationsStarted: 0,
      lastErrorCode: 'continuation_worker_exit_backend_unverified',
    });
    expect(forkMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.type === 'message'
        && message?.turnId?.startsWith('bmx-continuation-'))).toHaveLength(0);
  });

  it('does not replace a crashed tmux worker while awaiting user', async () => {
    vi.useFakeTimers();
    process.env.BOTMUX_TASK_CONTINUATION_ENABLED = 'true';
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'traex', backendType: 'tmux' }));
    const ds = makeDs();
    forkWorker(ds, 'original task', 'om_original');
    const worker = forkMock.mock.results.at(-1)!.value;
    ds.workerReady = true;
    ds.activeInteractiveTurn = { turnId: 'om_original', caller: trustedCaller };
    ds.managedTurnOrigin = { capability: 'capability', turnId: 'om_original' };
    worker.emit('message', {
      type: 'task_continuation_rpc_status',
      sessionId: ds.session.sessionId,
      rpcGeneration: 'rpc-proof',
      eligible: true,
    });
    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      status: 'active',
      startMode: 'automatic',
    });
    tmuxProbeMock.mockReturnValue('missing');

    worker.emit('exit', 9, null);
    await Promise.resolve();
    await Promise.resolve();

    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      status: 'awaiting_user',
      currentTurnId: 'om_original',
      continuationsStarted: 0,
      lastErrorCode: 'cli_exit',
    });
    expect(forkMock).toHaveBeenCalledTimes(1);
  });

  it('awaits user after a synthetic continuation ends ambiguously', async () => {
    const { ds, worker } = startTraexLease({ backendType: 'pty' });
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_original',
      status: 'completed',
    });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      status: 'active',
      continuationsStarted: 1,
    });

    const first = ds.session.readonlyTaskContinuation!;
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: first.currentTurnId,
      dispatchAttempt: first.currentDispatchAttempt,
      status: 'ambiguous',
      errorCode: 'cli_exit',
    });
    worker.emit('exit', 9, null);
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(10_000);

    const firstWorkerContinuations = vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.type === 'message'
        && message?.turnId?.startsWith('bmx-continuation-'));
    expect(firstWorkerContinuations).toHaveLength(1);
    expect(forkMock).toHaveBeenCalledTimes(1);
    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      status: 'failed',
      continuationsStarted: 1,
      lastErrorCode: 'continuation_worker_exit_backend_unverified',
    });
  });

  it.each(['exists', 'unknown'] as const)(
    'fails visibly instead of replaying when a crashed worker leaves the persistent backend %s',
    async probe => {
      const { ds, worker } = startTraexLease({ backendType: 'tmux' });
      tmuxProbeMock.mockReturnValue(probe);

      worker.emit('exit', 9, null);
      await Promise.resolve();
      await Promise.resolve();

      expect(ds.session.readonlyTaskContinuation).toMatchObject({
        status: 'failed',
        currentTurnId: 'om_original',
        continuationsStarted: 0,
        lastErrorCode: 'continuation_worker_exit_backend_unverified',
      });
      expect(forkMock).toHaveBeenCalledTimes(1);
    },
  );

  it('ignores a delayed exit from a replaced worker generation', async () => {
    vi.useFakeTimers();
    process.env.BOTMUX_TASK_CONTINUATION_ENABLED = 'true';
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'traex', backendType: 'pty' }));
    const ds = makeDs();
    Object.assign(ds.session, { backendType: 'hc' });
    forkWorker(ds, 'first', 'om_first');
    const staleWorker = forkMock.mock.results.at(-1)!.value;
    forkWorker(ds, 'replacement', { resume: true, turnId: 'om_replacement' });
    const replacement = forkMock.mock.results.at(-1)!.value;
    ds.workerReady = true;
    replacement.emit('message', {
      type: 'task_continuation_rpc_status',
      sessionId: ds.session.sessionId,
      rpcGeneration: 'replacement-proof',
      eligible: true,
    });
    expect(startReadonlyTaskContinuation(ds.session, {
      turnId: 'om_replacement',
      workerGeneration: ds.workerGeneration!,
      authorizationMode: 'inherited',
      trustedCaller,
      ttlMs: 60_000,
      maxContinuations: 2,
    })).toMatchObject({ status: 'active' });

    staleWorker.emit('exit', 9, null);
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(ds.worker).toBe(replacement);
    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      status: 'active',
      currentTurnId: 'om_replacement',
      continuationsStarted: 0,
    });
    expect(forkMock).toHaveBeenCalledTimes(2);
  });

  it('settles an original turn only on an explicit final send marker', async () => {
    const { ds, worker } = startTraexLease();
    worker.emit('message', {
      type: 'explicit_reply_observed',
      turnId: 'om_original',
      messageId: 'om_final_reply',
      responseKind: 'final',
    });
    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      status: 'completed',
      completedMessageId: 'om_final_reply',
    });
  });

  it('keeps non-provenance observers live when a principal lane binding is missing', () => {
    const { ds, worker } = startTraexLease();
    const now = new Date().toISOString();
    ds.session.principalLane = {
      version: 1,
      laneId: 'lane-b',
      sourceSessionId: 'source-a',
      principalKey: 'user:union:b',
      principal: { senderType: 'user', kind: 'union', unionId: 'b' },
      routingAnchor: 'principal-lane:b',
      displayTarget: { scope: 'chat', larkAppId: 'app_test', chatId: 'oc_group' },
      workspaceEpoch: 1,
      phase: 'active',
      revision: 1,
      createdAt: now,
      updatedAt: now,
    };

    worker.emit('message', {
      type: 'explicit_reply_observed',
      turnId: 'om_original',
      messageId: 'om_final_without_binding',
      responseKind: 'final',
    });

    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      status: 'completed',
      completedMessageId: 'om_final_without_binding',
    });
  });

  it('does not settle on progress or a final marker from another turn', () => {
    const { ds, worker } = startTraexLease();
    worker.emit('message', {
      type: 'explicit_reply_observed',
      turnId: 'om_original',
      messageId: 'om_progress',
      responseKind: 'progress',
    });
    worker.emit('message', {
      type: 'explicit_reply_observed',
      turnId: 'om_other',
      messageId: 'om_other_final',
      responseKind: 'final',
    });

    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      status: 'active',
      currentTurnId: 'om_original',
    });
  });

  it('keeps a continuation live for its exact synthetic turn and cancels it for any other admitted turn', async () => {
    const { ds, worker } = startTraexLease();
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_original',
      status: 'completed',
    });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1_000);

    const continuation = vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .find(message => message?.type === 'message'
        && message?.turnId?.startsWith('bmx-continuation-'));
    expect(continuation).toEqual(expect.objectContaining({ dispatchAttempt: 1 }));
    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      status: 'active',
      currentTurnId: continuation.turnId,
      currentDispatchAttempt: 1,
    });

    expect(sendWorkerInput(ds, 'same continuation', continuation.turnId, {
      dispatchAttempt: 1,
    })).toBe(true);
    expect(ds.session.readonlyTaskContinuation).toMatchObject({ status: 'active' });

    expect(sendWorkerInput(ds, 'scheduled side turn', 'schedule-other-turn')).toBe(true);
    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      status: 'cancelled',
      cancelledByTurnId: 'schedule-other-turn',
    });
  });

  it('treats the original leased turn final output as business-final proof', () => {
    const { ds, worker } = startTraexLease();
    worker.emit('message', {
      type: 'final_output',
      sessionId: ds.session.sessionId,
      turnId: 'om_original',
      lastUuid: 'original-final',
      content: '{"status":"completed","content":"ordinary output"}',
    });

    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      status: 'completed',
      currentTurnId: 'om_original',
      completedMessageId: 'original-final',
    });
    expect(ds.session.readonlyTaskContinuation?.currentDispatchAttempt).toBeUndefined();
    expect(ds.session.readonlyTaskContinuation?.pendingDelivery).toBeUndefined();
  });

  it('keeps a local failed fence when cancelling for new input cannot persist', () => {
    const { ds, worker } = startTraexLease();
    vi.mocked(sessionStore.updateSession).mockImplementation(() => {
      throw new Error('session store unavailable');
    });

    expect(sendWorkerInput(ds, 'new instruction', 'om_interrupt')).toBe(true);

    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      status: 'failed',
      currentTurnId: 'om_original',
      lastErrorCode: 'readonly_continuation_user_cancel_persist_failed',
    });
    expect(vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.turnId?.startsWith('bmx-continuation-'))).toHaveLength(0);
  });

  it('settles a synthetic continuation only for the exact dispatch attempt', async () => {
    const sessionReply = vi.fn(async () => 'om_readonly_final');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const { ds, worker } = startTraexLease();
    setActiveSessionsRegistry(new Map([['om_root::app_test', ds]]));
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_original',
      status: 'completed',
    });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1_000);

    const continuation = vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .find(message => message?.type === 'message'
        && message?.turnId?.startsWith('bmx-continuation-'));
    worker.emit('message', {
      type: 'final_output',
      sessionId: ds.session.sessionId,
      turnId: continuation.turnId,
      dispatchAttempt: 2,
      lastUuid: 'wrong-attempt',
      content: '{"status":"completed","content":"wrong"}',
    });
    expect(ds.session.readonlyTaskContinuation).toMatchObject({ status: 'active' });

    vi.useRealTimers();
    worker.emit('message', {
      type: 'final_output',
      sessionId: ds.session.sessionId,
      turnId: continuation.turnId,
      dispatchAttempt: 1,
      lastUuid: 'exact-attempt',
      content: '{"status":"completed","content":"done"}',
    });
    expect(ds.session.readonlyTaskContinuation).toMatchObject({ status: 'delivering' });
    await vi.waitFor(() => expect(ds.session.readonlyTaskContinuation).toMatchObject({
      status: 'completed',
      completedMessageId: 'om_readonly_final',
      pendingDelivery: undefined,
    }), { timeout: 5_000, interval: 50 });
    expect(ds.session.readonlyTaskContinuation?.lastErrorCode).toBeUndefined();
    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      status: 'completed',
      completedMessageId: 'om_readonly_final',
      pendingDelivery: undefined,
    });
    expect(sessionReply).toHaveBeenCalledWith(
      'om_root',
      expect.any(String),
      'interactive',
      'app_test',
      continuation.turnId,
      expect.objectContaining({ uuid: expect.stringMatching(/^bf_/) }),
    );
    setActiveSessionsRegistry(undefined);
  });

  it('replays one recent persisted daemon-owned delivery after daemon restore', async () => {
    process.env.BOTMUX_TASK_CONTINUATION_ENABLED = 'true';
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'traex' }));
    const sessionReply = vi.fn(async () => 'om_recovered_final');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    ds.session.cliId = 'traex';
    ds.session.workerGeneration = 7;
    ds.session.readonlyTaskContinuation = {
      leaseId: 'readonly-restored',
      logicalTurnId: 'om_original',
      currentTurnId: 'bmx-continuation-restored',
      currentDispatchAttempt: 2,
      currentWorkerGeneration: 7,
      createdAt: Date.now() - 10_000,
      expiresAt: Date.now() + 60_000,
      maxContinuations: 3,
      continuationsStarted: 2,
      authorizationMode: 'inherited',
      trustedCaller,
      status: 'delivering',
      pendingDelivery: {
        kind: 'completed',
        content: 'restored result',
        startedAt: Date.now() - 1_000,
      },
    };
    setActiveSessionsRegistry(new Map([['om_root::app_test', ds]]));

    expect(ensureReadonlyTaskContinuationAttached(ds)).toBe(true);
    await vi.waitFor(() => expect(ds.session.readonlyTaskContinuation).toMatchObject({
      status: 'completed',
      completedMessageId: 'om_recovered_final',
    }), { timeout: 5_000, interval: 50 });
    expect(ds.session.readonlyTaskContinuation?.lastErrorCode).toBeUndefined();

    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      status: 'completed',
      completedMessageId: 'om_recovered_final',
    });
    expect(sessionReply).toHaveBeenCalledTimes(1);
    setActiveSessionsRegistry(undefined);
  });

  it('keeps a rejected warning pending and replays it with one stable UUID after restore', async () => {
    vi.useFakeTimers();
    process.env.BOTMUX_TASK_CONTINUATION_ENABLED = 'true';
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'traex' }));
    let reject = true;
    const sessionReply = vi.fn(async () => {
      if (reject) throw new Error('lark unavailable');
      return 'om_recovered_warning';
    });
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    ds.session.cliId = 'traex';
    ds.session.readonlyTaskContinuation = {
      leaseId: 'readonly-warning-restored',
      logicalTurnId: 'om_original',
      currentTurnId: 'bmx-continuation-failed',
      currentDispatchAttempt: 2,
      currentWorkerGeneration: 7,
      createdAt: Date.now() - 10_000,
      expiresAt: Date.now() + 60_000,
      maxContinuations: 3,
      continuationsStarted: 2,
      status: 'failed',
      lastErrorCode: 'readonly_continuation_enqueue_failed',
      pendingWarning: { startedAt: Date.now() - 1_000, deliveryAttempts: 0 },
    };
    setActiveSessionsRegistry(new Map([['om_root::app_test', ds]]));

    expect(ensureReadonlyTaskContinuationAttached(ds)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    for (let pump = 0; pump < 3 && sessionReply.mock.calls.length < 3; pump++) {
      await vi.advanceTimersByTimeAsync(20_000);
    }
    expect(sessionReply).toHaveBeenCalledTimes(3);
    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      status: 'failed',
      pendingWarning: expect.any(Object),
    });
    expect(ds.session.readonlyTaskContinuation?.warningDispatched).toBeUndefined();
    const firstUuid = sessionReply.mock.calls[0]?.[5]?.uuid;
    expect(firstUuid).toMatch(/^bf_/);
    expect(sessionReply.mock.calls.every(call => call[5]?.uuid === firstUuid)).toBe(true);

    await vi.waitFor(() => expect(ds.session.readonlyTaskContinuation?.pendingWarning?.nextAttemptAt).toBeDefined());
    const retryAt = ds.session.readonlyTaskContinuation?.pendingWarning?.nextAttemptAt;
    reject = false;
    await vi.advanceTimersByTimeAsync(Math.max(0, retryAt! - Date.now()) + 1);

    await vi.waitFor(() => expect(ds.session.readonlyTaskContinuation).toMatchObject({
      warningDispatched: true,
      warningMessageId: 'om_recovered_warning',
      pendingWarning: undefined,
    }));
    expect(sessionReply).toHaveBeenCalledTimes(4);
    expect(sessionReply.mock.calls[3]?.[5]?.uuid).toBe(firstUuid);
    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      warningDispatched: true,
      warningMessageId: 'om_recovered_warning',
      pendingWarning: undefined,
    });
    setActiveSessionsRegistry(undefined);
  });

  it('expires a stale warning outbox without replaying it and restores dashboard attention', () => {
    process.env.BOTMUX_TASK_CONTINUATION_ENABLED = 'true';
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'traex' }));
    const sessionReply = vi.fn(async () => 'om_unexpected');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    ds.session.cliId = 'traex';
    ds.session.readonlyTaskContinuation = {
      leaseId: 'readonly-warning-expired',
      logicalTurnId: 'om_original',
      currentTurnId: 'bmx-continuation-failed',
      currentDispatchAttempt: 2,
      currentWorkerGeneration: 7,
      createdAt: Date.now() - 60 * 60_000,
      expiresAt: Date.now() - 1,
      maxContinuations: 3,
      continuationsStarted: 2,
      status: 'failed',
      lastErrorCode: 'readonly_continuation_enqueue_failed',
      pendingWarning: {
        startedAt: Date.now() - 55 * 60_000,
        deliveryAttempts: 4,
        nextAttemptAt: Date.now() - 1,
      },
    };

    expect(ensureReadonlyTaskContinuationAttached(ds)).toBe(true);

    expect(sessionReply).not.toHaveBeenCalled();
    expect(ds.agentAttention).toMatchObject({ kind: 'blocked' });
    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      status: 'failed',
      lastErrorCode: 'readonly_continuation_warning_delivery_expired',
      pendingWarning: undefined,
    });
  });

  it('settles a persisted warning after cold restore even when the kill switch is off', async () => {
    vi.useFakeTimers();
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'traex' }));
    const sessionReply = vi.fn(async () => 'om_disabled_recovered_warning');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    ds.session.cliId = 'traex';
    ds.session.readonlyTaskContinuation = {
      leaseId: 'readonly-warning-disabled',
      logicalTurnId: 'om_original',
      currentTurnId: 'bmx-continuation-failed',
      currentDispatchAttempt: 1,
      currentWorkerGeneration: 7,
      createdAt: Date.now() - 10_000,
      expiresAt: Date.now() + 60_000,
      maxContinuations: 3,
      continuationsStarted: 1,
      status: 'failed',
      lastErrorCode: 'readonly_continuation_enqueue_failed',
      pendingWarning: { startedAt: Date.now() - 1_000, deliveryAttempts: 0 },
    };

    expect(ensureReadonlyTaskContinuationAttached(ds)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);

    await vi.waitFor(() => expect(ds.session.readonlyTaskContinuation).toMatchObject({
      warningDispatched: true,
      warningMessageId: 'om_disabled_recovered_warning',
      pendingWarning: undefined,
    }));
    expect(sessionReply).toHaveBeenCalledOnce();
    expect(ds.agentAttention).toMatchObject({ kind: 'blocked' });
    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      warningDispatched: true,
      warningMessageId: 'om_disabled_recovered_warning',
      pendingWarning: undefined,
    });
    expect(vi.mocked(forkMock)).not.toHaveBeenCalled();
  });

  it('cancels a restored live lease when the feature becomes ineligible', () => {
    process.env.BOTMUX_TASK_CONTINUATION_ENABLED = 'true';
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'traex' }));
    const ds = makeDs();
    expect(ensureReadonlyTaskContinuationAttached(ds)).toBe(true);
    startReadonlyTaskContinuation(ds.session, {
      turnId: 'om_original', workerGeneration: ds.workerGeneration ?? 1,
      authorizationMode: 'inherited',
      trustedCaller,
    });

    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex' }));
    ds.session.cliId = 'codex';
    expect(ensureReadonlyTaskContinuationAttached(ds)).toBe(false);
    expect(ds.session.readonlyTaskContinuation).toMatchObject({
      status: 'cancelled',
      lastErrorCode: 'readonly_continuation_ineligible',
    });
  });

  it.each([
    ['non-TraeX', defaultBot({ cliId: 'codex' }), {}],
    ['adopt', defaultBot({ cliId: 'traex' }), { adoptedFrom: { sessionId: 'external' } }],
    ['VC receiver', defaultBot({ cliId: 'traex' }), {
      session: { vcMeetingReceiver: { listenerAppId: 'app', meetingId: 'm', memberId: 'u', memberEpoch: 1 } },
    }],
    ['deferred schedule', defaultBot({ cliId: 'traex' }), {
      session: { deferredScheduleRun: { turnId: 'schedule-turn' } },
    }],
    ['external topicless trigger', defaultBot({ cliId: 'traex' }), {
      session: { externalTriggerTopicless: true },
    }],
    ['no Lark transport', defaultBot({ cliId: 'traex' }), { chatId: 'http_async_test' }],
  ])('does not attach for %s sessions', (_label, bot, shape) => {
    process.env.BOTMUX_TASK_CONTINUATION_ENABLED = 'true';
    vi.mocked(getBot).mockImplementation(() => bot as any);
    const { session: sessionShape, ...daemonShape } = shape as any;
    const ds = makeDs(daemonShape);
    if (sessionShape) Object.assign(ds.session, sessionShape);

    expect(ensureReadonlyTaskContinuationAttached(ds)).toBe(false);
    expect(startReadonlyTaskContinuation(ds.session, {
      turnId: 'om_original', workerGeneration: ds.workerGeneration ?? 1,
      authorizationMode: 'inherited',
      trustedCaller,
    })).toBeUndefined();
  });

  it('stays disabled unless the machine-wide switch is explicitly true', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'traex' }));
    const ds = makeDs();
    expect(ensureReadonlyTaskContinuationAttached(ds)).toBe(false);
    expect(ds.session.readonlyTaskContinuation).toBeUndefined();
  });
});

describe('ordinary Claude semantic recovery', () => {
  it('replays the 11-13 gateway 503: waits for the provider\'s time, says so in the chat and on the card, then continues', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-11-13T11:08:19.343Z'));
    vi.mocked(getBot).mockImplementation(() => defaultBot({
      cliId: 'claude-code', providerRecovery: { enabled: true },
      // A 1-hour prompt cache: the wait follows it (55 minutes).
      promptCache: { ttl: '1h' },
    }));
    const sessionReply = vi.fn(async () => 'om_notice');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    forkWorker(ds, 'review PR', 'om_original');
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_original' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_original' });
    const recoveries = () => vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.type === 'message' && message?.turnId?.startsWith('bmx-recovery-'));
    const providerAvailableAt = Date.parse('2026-11-13T11:10:16Z');
    const lastAnsweredAt = Date.parse('2026-11-13T11:07:58Z');

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_original',
      status: 'failed',
      errorCode: 'provider_server_error',
      retryable: true,
      providerRetryAtMs: providerAvailableAt,
      providerLastSuccessAtMs: lastAnsweredAt,
    });
    await vi.advanceTimersByTimeAsync(0);
    const state = ds.session.ordinaryTurnRecovery!;
    expect(state).toEqual(expect.objectContaining({
      status: 'backoff',
      providerRetryAt: providerAvailableAt,
      windowEndsAt: lastAnsweredAt + 55 * 60_000,
      windowMinutes: 55,
      windowFollowsCache: true,
    }));
    expect(state.nextAttemptAt!).toBeGreaterThan(providerAvailableAt);

    // One plain notice in the topic: what is wrong and when it continues.
    expect(sessionReply).toHaveBeenCalledTimes(1);
    const [, notice, msgType, , replyTurnId] = sessionReply.mock.calls[0] as unknown as unknown[];
    expect(msgType).toBe('text');
    expect(replyTurnId).toBe('om_original');
    expect(notice).toContain(formatClockTime(providerAvailableAt, 'zh'));
    expect(notice).toContain(formatClockTime(state.nextAttemptAt!, 'zh'));
    expect(notice).toContain(formatClockTime(state.windowEndsAt!, 'zh'));
    // The live card reads 「预计 HH:MM 自动续跑」 while the CLI sits at its prompt.
    ds.lastScreenStatus = 'idle';
    expect(streamCardLabel(ds)).toEqual({ recoveryAt: state.nextAttemptAt });

    // Where the fixed 2s/8s ladder continued — and gave up — nothing happens.
    await vi.advanceTimersByTimeAsync(providerAvailableAt - Date.now());
    expect(recoveries()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(state.nextAttemptAt! - Date.now());
    expect(recoveries()).toHaveLength(1);
    const continuation = recoveries()[0];
    worker.emit('message', { type: 'turn_input_received', turnId: continuation.turnId });
    worker.emit('message', { type: 'turn_input_committed', turnId: continuation.turnId });
    worker.emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: continuation.turnId, status: 'completed',
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('completed');
    expect(sessionReply.mock.calls.filter(call => (call as unknown[])[2] === 'interactive')).toHaveLength(0);
    expect(streamCardLabel(ds)).not.toEqual(expect.objectContaining({ recoveryAt: expect.any(Number) }));
  });

  it('a turn someone completes in the web terminal during the wait cancels it, like a new message', async () => {
    vi.useFakeTimers();
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'claude-code', providerRecovery: { enabled: true } }));
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    forkWorker(ds, 'review PR', 'om_original');
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_original' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_original' });
    worker.emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_original', status: 'failed',
      errorCode: 'provider_server_error', retryable: true, providerRetryAtMs: Date.now() + 120_000,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('backoff');

    await vi.advanceTimersByTimeAsync(60_000);
    // A turn typed in the pane: the worker forwards no reply for it (local-typed),
    // only its terminal under the bridge's `local-<uuid>` id.
    worker.emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'local-u-typed-1', status: 'completed',
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({
      status: 'cancelled', cancelledByTurnId: 'local-u-typed-1',
    }));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(vi.mocked(worker.send).mock.calls.map(call => call[0])
      .filter(message => message?.type === 'message' && message?.turnId?.startsWith('bmx-recovery-'))).toHaveLength(0);
  });

  it('a web-terminal turn after the recovery already stopped leaves that failure and its attention alone', async () => {
    vi.useFakeTimers();
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'claude-code', providerRecovery: { enabled: true } }));
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    forkWorker(ds, 'review PR', 'om_original');
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_original' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_original' });
    // The provider expects to be back in three hours: beyond the window, so
    // the recovery stops at once and says so.
    worker.emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_original', status: 'failed',
      errorCode: 'provider_server_error', retryable: true, providerRetryAtMs: Date.now() + 3 * 60 * 60_000,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({
      status: 'exhausted', stopReason: 'provider_eta_beyond_window',
    }));
    const attention = ds.agentAttention;
    expect(attention).toEqual(expect.objectContaining({ kind: 'blocked' }));
    worker.emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'local-u-typed-2', status: 'completed',
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('exhausted');
    expect(ds.agentAttention).toBe(attention);
  });

  it('a background wake answering during the wait does not cancel it', async () => {
    vi.useFakeTimers();
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'claude-code', providerRecovery: { enabled: true } }));
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    forkWorker(ds, 'review PR', 'om_original');
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_original' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_original' });
    worker.emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_original', status: 'failed',
      errorCode: 'provider_server_error', retryable: true, providerRetryAtMs: Date.now() + 120_000,
    });
    await vi.advanceTimersByTimeAsync(0);
    worker.emit('message', {
      type: 'final_output', content: 'background task finished', lastUuid: 'a-wake', turnId: 'local-headless-1',
      kind: 'local-turn-headless',
    });
    worker.emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'local-headless-1', status: 'completed',
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('backoff');
    await vi.advanceTimersByTimeAsync(ds.session.ordinaryTurnRecovery!.nextAttemptAt! - Date.now());
    expect(vi.mocked(worker.send).mock.calls.map(call => call[0])
      .filter(message => message?.type === 'message' && message?.turnId?.startsWith('bmx-recovery-'))).toHaveLength(1);
  });

  it('keeps continuing on the backoff ladder until the recovery window closes, then warns exactly once', async () => {
    vi.useFakeTimers();
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'claude-code', providerRecovery: { enabled: true } }));
    const sessionReply = vi.fn(async () => 'om_warning');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    forkWorker(ds, 'original task', 'om_original');
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_original' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_original' });
    const recoveries = () => vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.type === 'message'
        && message?.turnId?.startsWith('bmx-recovery-'));
    const fail = (turnId: string) => worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId,
      status: 'failed',
      errorCode: 'provider_unexpected_eof',
      retryable: true,
    });

    const firstFailureAt = Date.now();
    fail('om_original');
    await vi.advanceTimersByTimeAsync(0);
    // No provider hint and no reported last success: the window runs from the
    // first failure; without a 1-hour prompt cache it is the 15-minute default.
    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({
      status: 'backoff',
      nextAttemptAt: firstFailureAt + 2_000,
      windowEndsAt: firstFailureAt + 15 * 60_000,
      windowMinutes: 15,
    }));
    expect(ds.session.ordinaryTurnRecovery?.windowFollowsCache).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(recoveries()).toHaveLength(1);
    expect(recoveries()[0]).toEqual(expect.objectContaining({
      content: expect.stringContaining('[BOTMUX_RECOVERY]'),
    }));
    expect(recoveries()[0].content).not.toContain('original task');

    const delays: number[] = [];
    while (ds.session.ordinaryTurnRecovery?.status !== 'exhausted') {
      const recovery = recoveries().at(-1);
      worker.emit('message', { type: 'turn_input_received', turnId: recovery.turnId });
      worker.emit('message', { type: 'turn_input_committed', turnId: recovery.turnId });
      fail(recovery.turnId);
      await vi.advanceTimersByTimeAsync(0);
      const state = ds.session.ordinaryTurnRecovery!;
      if (state.status === 'exhausted') break;
      expect(state.status).toBe('backoff');
      // Never scheduled past the window.
      expect(state.nextAttemptAt!).toBeLessThanOrEqual(state.windowEndsAt!);
      delays.push(state.nextAttemptAt! - Date.now());
      const before = recoveries().length;
      await vi.advanceTimersByTimeAsync(state.nextAttemptAt! - Date.now());
      expect(recoveries()).toHaveLength(before + 1);
      expect(recoveries().length).toBeLessThan(40);
    }
    // The ladder lengthens to minutes instead of giving up after ~10 seconds.
    expect(delays[0]).toBe(8_000);
    expect(delays[1]).toBeGreaterThanOrEqual(30_000);
    expect(Math.max(...delays)).toBeGreaterThanOrEqual(300_000);
    expect(Date.now()).toBeGreaterThanOrEqual(firstFailureAt + 15 * 60_000);
    const ids = recoveries().map(message => message.turnId);
    expect(new Set(ids).size).toBe(ids.length);

    await Promise.resolve();
    const cards = sessionReply.mock.calls.filter(call => (call as unknown[])[2] === 'interactive');
    expect(cards).toHaveLength(1);
    // This fixture never recorded a lastFailedTurn, so the card offers no
    // retry button; the raw error code stays visible. Delivered through the
    // recovery-notice outbox with a stable Feishu uuid.
    expect(sessionReply).toHaveBeenCalledWith(
      'om_root',
      expect.stringContaining('provider_unexpected_eof'),
      'interactive',
      'app_test',
      'om_original',
      expect.objectContaining({ uuid: expect.any(String) }),
    );
    expect(cards[0][1]).not.toContain('retry_turn');
    // One plain "waiting for the provider" notice once the waits reached a minute.
    const waiting = sessionReply.mock.calls.filter(call => (call as unknown[])[2] === 'text');
    expect(waiting).toHaveLength(1);
    expect(waiting[0][1]).toContain('自动续跑');
    expect(ds.agentAttention).toEqual(expect.objectContaining({
      kind: 'blocked',
      reason: expect.stringContaining(`自动续跑 ${ids.length} 次`),
    }));
    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({
      status: 'exhausted',
      stopReason: 'window_closed',
      continuationsStarted: ids.length,
      alertSentAt: expect.any(Number),
    }));

    fail(ids.at(-1)!);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(sessionReply.mock.calls.filter(call => (call as unknown[])[2] === 'interactive')).toHaveLength(1);
    expect(recoveries()).toHaveLength(ids.length);
  });

  it.each([
    ['opencode', {}],
    ['codex', { adoptedFrom: { sessionId: 'external' } }],
    ['codex', { chatId: 'http_async_test' }],
    ['claude-code', { adoptedFrom: { sessionId: 'external' } }],
    ['claude-code', { session: { vcMeetingReceiver: { listenerAppId: 'app', meetingId: 'm', memberId: 'u', memberEpoch: 1 } } }],
    ['claude-code', { chatId: 'http_async_test' }],
  ])('does not attach semantic recovery outside eligible ordinary Lark sessions (%s)', async (cliId, shape) => {
    vi.useFakeTimers();
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId, providerRecovery: { enabled: true } }));
    const { session: sessionShape, ...daemonShape } = shape as any;
    const ds = makeDs(daemonShape);
    if (sessionShape) Object.assign(ds.session, sessionShape);
    forkWorker(ds, 'task', 'om_original');
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_original',
      status: 'failed',
      errorCode: 'provider_unexpected_eof',
      retryable: true,
    });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ds.session.ordinaryTurnRecovery).toBeUndefined();
    expect(vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.turnId?.startsWith('bmx-recovery-'))).toHaveLength(0);
  });

  it('warns an adopt user when a suppressed provider failure has no recovery consumer', async () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'claude-code', providerRecovery: { enabled: true } }));
    const sessionReply = vi.fn(async () => 'om_warning');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs({
      adoptedFrom: { sessionId: 'external', cliId: 'claude-code', cwd: REPO },
    } as any);
    forkWorker(ds, 'adopted turn', 'om_adopted');
    const worker = forkMock.mock.results.at(-1)!.value;

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_adopted',
      status: 'failed',
      errorCode: 'provider_unexpected_eof',
      retryable: true,
    });

    // Adopt sessions have no recovery consumer, so this failure now surfaces as
    // the interactive failure card. The raw error code stays visible in the
    // card body — it is the only thing distinguishing a real provider fault
    // from the unconditional "cannot retry safely" fallback wording.
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledWith(
      'om_root',
      expect.stringContaining('provider_unexpected_eof'),
      'interactive',
      'app_test',
      'om_adopted',
      expect.objectContaining({ sourceSessionId: 'sid-start-test' }),
    ));
    expect(ds.session.ordinaryTurnRecovery).toBeUndefined();
    expect(ds.agentAttention).toEqual(expect.objectContaining({
      kind: 'blocked',
      reason: expect.stringContaining('provider_unexpected_eof'),
    }));
  });

  // The failure card must not become a SECOND notice for a failure the user can
  // already see. Structured-bridge CLIs (codex/pi/omp/grok/traex/ebsd) post
  // their own `final_output` card on a `failed` terminal — one that also
  // preserves any partial answer — so this path must stay out of their way and
  // only cover what was previously SILENT.
  it('does not double-notify a structured CLI whose failed turn already posted a card', async () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex' }));
    const sessionReply = vi.fn(async () => 'om_x');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs({ sessionOverrides: { cliId: 'codex' } } as any);
    forkWorker(ds, 'codex turn', 'om_codex');
    const worker = forkMock.mock.results.at(-1)!.value;

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_codex',
      status: 'failed',
      errorCode: 'codex_task_failed',
    });
    // Let the terminal handler's async work settle. No fake timers in this
    // describe block, so yield the real microtask/macrotask queue instead.
    await new Promise(r => setTimeout(r, 50));

    const cards = vi.mocked(sessionReply).mock.calls.filter(c => c[2] === 'interactive');
    expect(cards).toHaveLength(0);
  });

  it('posts a card for a structured CLI turn that would otherwise be silent', async () => {
    // `ambiguous` is the gap: the bridge gate only emits its own notice for
    // `failed`, so a dead CLI / failed input write previously produced NOTHING
    // and looked exactly like a clean finish.
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex' }));
    const sessionReply = vi.fn(async () => 'om_x');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs({ sessionOverrides: { cliId: 'codex' } } as any);
    forkWorker(ds, 'codex turn', 'om_codex2');
    const worker = forkMock.mock.results.at(-1)!.value;

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_codex2',
      status: 'ambiguous',
      errorCode: 'cli_exit',
    });

    await vi.waitFor(() => {
      const cards = vi.mocked(sessionReply).mock.calls.filter(c => c[2] === 'interactive');
      expect(cards).toHaveLength(1);
      expect(cards[0][1]).toContain('cli_exit');
    });
  });

  it('stays silent when the user aborted the turn themselves', async () => {
    // Esc, or the card's own ⏹ stop button (which sends ^C). The user already
    // knows; a card here would be the very alert noise this feature reduces.
    //
    // The code is the one a REAL codex session produces — reason-suffixed, per
    // codex-transcript.ts. A fixed code from another adapter would pass while
    // this session's actual abort code sailed through to a card.
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex' }));
    const sessionReply = vi.fn(async () => 'om_x');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs({ sessionOverrides: { cliId: 'codex' } } as any);
    forkWorker(ds, 'codex turn', 'om_codex3');
    const worker = forkMock.mock.results.at(-1)!.value;

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_codex3',
      status: 'ambiguous',
      errorCode: 'codex_turn_aborted:user_interrupt',
    });
    await new Promise(r => setTimeout(r, 50));

    expect(vi.mocked(sessionReply).mock.calls.filter(c => c[2] === 'interactive')).toHaveLength(0);
  });

  it('keeps turn N as recovery owner when type-ahead N+1 is admitted', async () => {
    vi.useFakeTimers();
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'claude-code', providerRecovery: { enabled: true } }));
    const sessionReply = vi.fn(async () => 'om_warning');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    forkWorker(ds, 'turn N', 'om_turn_n');
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_turn_n' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_turn_n' });

    expect(sendWorkerInput(ds, 'turn N+1', 'om_turn_n_plus_1')).toBe(true);
    expect(ds.session.ordinaryTurnRecovery).toMatchObject({
      logicalTurnId: 'om_turn_n',
      currentTurnId: 'om_turn_n',
      status: 'running',
    });

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_turn_n',
      status: 'failed',
      errorCode: 'provider_unexpected_eof',
      retryable: true,
    });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(2_000);

    expect(vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.turnId?.startsWith('bmx-recovery-'))).toHaveLength(1);
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('does not cancel the running terminal owner when N+1 is staged behind activation', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'claude-code', providerRecovery: { enabled: true } }));
    const ds = makeDs();
    forkWorker(ds, 'turn N', 'om_turn_n');
    ds.session.queuedActivationPending = true;
    ds.session.queuedActivationInput = { content: 'turn N' };

    expect(sendWorkerInput(ds, 'turn N+1', 'om_turn_n_plus_1')).toBe(true);
    expect(ds.session.ordinaryTurnRecovery).toMatchObject({
      logicalTurnId: 'om_turn_n',
      currentTurnId: 'om_turn_n',
      status: 'running',
    });
  });

  it('cancels a pending backoff when a fresh user message is admitted', async () => {
    vi.useFakeTimers();
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'claude-code', providerRecovery: { enabled: true } }));
    const ds = makeDs();
    forkWorker(ds, 'original task', 'om_original');
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_original' });
    await Promise.resolve();
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_original',
      status: 'failed',
      errorCode: 'provider_unexpected_eof',
      retryable: true,
    });
    await Promise.resolve();

    expect(sendWorkerInput(ds, 'new instruction', 'om_new')).toBe(true);
    await vi.advanceTimersByTimeAsync(20_000);

    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({
      logicalTurnId: 'om_new',
      currentTurnId: 'om_new',
      continuationsStarted: 0,
      status: 'running',
    }));
    expect(vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.turnId?.startsWith('bmx-recovery-'))).toHaveLength(0);
  });

  it('starts recovery tracking when an admitted queued user turn is promoted to the worker', async () => {
    vi.useFakeTimers();
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'claude-code', providerRecovery: { enabled: true } }));
    const ds = makeDs();
    forkWorker(ds, 'opening turn');
    ds.session.queuedActivationPending = true;
    ds.session.queuedActivationInput = { content: 'opening turn' };

    expect(sendWorkerInput(ds, 'queued instruction', 'om_queued')).toBe(true);
    ds.session.queuedActivationPending = undefined;
    ds.session.queuedActivationInput = undefined;
    expect(promoteQueuedActivationTail(ds)).toBe(true);

    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({
      logicalTurnId: 'om_queued',
      currentTurnId: 'om_queued',
      continuationsStarted: 0,
      status: 'running',
    }));
  });

  it('keeps a pending backoff armed when queued user input admission fails', async () => {
    vi.useFakeTimers();
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'claude-code', providerRecovery: { enabled: true } }));
    const ds = makeDs();
    forkWorker(ds, 'original task', 'om_original');
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_original' });
    await Promise.resolve();
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_original',
      status: 'failed',
      errorCode: 'provider_unexpected_eof',
      retryable: true,
    });
    await Promise.resolve();
    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({
      logicalTurnId: 'om_original',
      currentTurnId: 'om_original',
      status: 'backoff',
    }));
    ds.session.queuedActivationPending = true;
    ds.session.queuedActivationInput = { content: 'opening turn' };
    vi.mocked(sessionStore.updateSession).mockImplementation(() => {
      throw new Error('session store unavailable');
    });

    expect(sendWorkerInput(ds, 'new instruction', 'om_new')).toBe(false);
    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({
      logicalTurnId: 'om_original',
      currentTurnId: 'om_original',
      status: 'backoff',
    }));

    vi.mocked(sessionStore.updateSession).mockImplementation(() => undefined);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({
      logicalTurnId: 'om_original',
      currentTurnId: expect.stringMatching(/^bmx-recovery-/),
      continuationsStarted: 1,
      status: 'running',
    }));
    expect(ds.session.queuedActivationTail).toEqual([
      expect.objectContaining({ turnId: expect.stringMatching(/^bmx-recovery-/) }),
    ]);
  });

  it('does not report an admitted user turn as failed when recovery bookkeeping persistence fails', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'claude-code', providerRecovery: { enabled: true } }));
    const ds = makeDs();
    forkWorker(ds, 'original task', 'om_original');
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_original',
      status: 'failed',
      errorCode: 'provider_unexpected_eof',
      retryable: true,
    });
    vi.mocked(sessionStore.updateSession).mockImplementation(() => {
      throw new Error('session store unavailable');
    });

    expect(sendWorkerInput(ds, 'new instruction', 'om_new')).toBe(true);
    expect(vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.type === 'message' && message?.turnId === 'om_new'))
      .toHaveLength(1);
    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({
      logicalTurnId: 'om_original',
      currentTurnId: 'om_original',
      status: 'running',
    }));
  });

  it('does not clear exhausted recovery attention when cancellation persistence fails', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'claude-code', providerRecovery: { enabled: true } }));
    const ds = makeDs();
    forkWorker(ds, 'original task', 'om_original');
    ds.session.ordinaryTurnRecovery = {
      logicalTurnId: 'om_original',
      currentTurnId: 'bmx-recovery-last',
      continuationsStarted: 2,
      status: 'exhausted',
      alertSentAt: Date.now(),
      warningDispatched: true,
    };
    const recoveryAttention = {
      kind: 'blocked',
      reason: 'automatic continuation exhausted',
      at: Date.now(),
    };
    ds.agentAttention = recoveryAttention;
    vi.mocked(sessionStore.updateSession).mockImplementation(() => {
      throw new Error('session store unavailable');
    });

    expect(sendWorkerInput(ds, 'new instruction', 'om_new')).toBe(true);

    expect(ds.agentAttention).toEqual(recoveryAttention);
  });

  it('clears exhausted recovery attention when a fresh user message is admitted', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'claude-code', providerRecovery: { enabled: true } }));
    const ds = makeDs();
    forkWorker(ds, 'original task', 'om_original');
    ds.session.ordinaryTurnRecovery = {
      logicalTurnId: 'om_original',
      currentTurnId: 'bmx-recovery-last',
      continuationsStarted: 2,
      status: 'exhausted',
      alertSentAt: Date.now(),
      warningDispatched: true,
    };
    ds.agentAttention = {
      kind: 'blocked',
      reason: 'automatic continuation exhausted',
      at: Date.now(),
    };

    expect(sendWorkerInput(ds, 'new instruction', 'om_new')).toBe(true);

    expect(ds.agentAttention).toBeUndefined();
    expect(vi.mocked(dashboardEventBus.publish)).toHaveBeenCalledWith({
      type: 'session.update',
      body: {
        sessionId: ds.session.sessionId,
        patch: expect.objectContaining({ agentAttention: null }),
      },
    });
  });

  it('preserves unrelated attention when a fresh user message is admitted', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'claude-code', providerRecovery: { enabled: true } }));
    const ds = makeDs();
    forkWorker(ds, 'original task', 'om_original');
    const unrelatedAttention = {
      kind: 'blocked',
      reason: 'manual authorization required',
      at: Date.now(),
    };
    ds.agentAttention = unrelatedAttention;

    expect(sendWorkerInput(ds, 'new instruction', 'om_new')).toBe(true);

    expect(ds.agentAttention).toEqual(unrelatedAttention);
    expect(vi.mocked(dashboardEventBus.publish)).not.toHaveBeenCalledWith({
      type: 'session.update',
      body: {
        sessionId: ds.session.sessionId,
        patch: expect.objectContaining({ agentAttention: null }),
      },
    });
  });

  it('cold-resumes through forkWorker when the recovery timer finds no live worker', async () => {
    vi.useFakeTimers();
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'claude-code', providerRecovery: { enabled: true } }));
    const ds = makeDs();
    forkWorker(ds, 'original task', 'om_original');
    const firstWorker = forkMock.mock.results.at(-1)!.value;
    firstWorker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_original',
      status: 'failed',
      errorCode: 'provider_unexpected_eof',
      retryable: true,
    });
    ds.worker = null;

    await vi.advanceTimersByTimeAsync(2_000);

    expect(forkMock).toHaveBeenCalledTimes(2);
    const replacement = forkMock.mock.results.at(-1)!.value;
    const recoveryInit = vi.mocked(replacement.send).mock.calls
      .map(call => call[0])
      .find(message => message?.type === 'init'
        && message?.turnId?.startsWith('bmx-recovery-'));
    expect(recoveryInit).toEqual(expect.objectContaining({
      resume: true,
      prompt: expect.stringContaining('[BOTMUX_RECOVERY]'),
    }));
    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({
      status: 'running',
      continuationsStarted: 1,
      currentTurnId: recoveryInit.turnId,
    }));
  });

  it('raises one recovery warning when the synthetic turn never reaches the worker', async () => {
    vi.useFakeTimers();
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'claude-code', providerRecovery: { enabled: true } }));
    const sessionReply = vi.fn(async () => 'om_warning');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    forkWorker(ds, 'original task', 'om_original');
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_original' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_original' });
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_original',
      status: 'failed',
      errorCode: 'provider_unexpected_eof',
      retryable: true,
    });

    await vi.advanceTimersByTimeAsync(6_000);
    await Promise.resolve();

    const recoverySends = vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.type === 'message'
        && message?.turnId?.startsWith('bmx-recovery-'));
    expect(recoverySends).toHaveLength(2);
    expect(sessionReply).toHaveBeenCalledTimes(1);
    // Now an interactive failure card. `recovery_delivery_failed` describes the
    // CONTINUATION's fate, not the original turn's — and the button re-injects
    // `lastFailedTurn`, which still points at the original turn (this path
    // emits no turn_terminal). So the card must NOT advertise a safe resend.
    expect(sessionReply).toHaveBeenCalledWith(
      'om_root',
      expect.stringContaining('recovery_delivery_failed'),
      'interactive',
      'app_test',
      'om_original',
      expect.objectContaining({ uuid: expect.any(String) }),
    );
    // The builder is stubbed in this suite, so assert on the decision it was
    // handed: this turn has no recorded human sender (no reply registry entry,
    // no caller) and no lastFailedTurn, so there is nothing it may re-deliver
    // or continue — never a button that replays a turn of unknown progress.
    const recoveryCard = JSON.parse(
      vi.mocked(sessionReply).mock.calls.find(c => c[2] === 'interactive')![1] as string,
    );
    expect(recoveryCard.retry).toBe('none');
    expect(recoveryCard.action).toBeUndefined();
    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({
      status: 'attention_required',
      lastErrorCode: 'recovery_delivery_failed',
      alertSentAt: expect.any(Number),
      warningDispatched: true,
    }));
  });
});

describe('persistent backend target handoff', () => {
  it('passes the recorded shared Herdr target back to a replacement worker', () => {
    const target = {
      backendType: 'herdr' as const,
      sessionName: 'original-work',
      agentName: 'botmux-sid-star',
    };
    const ds = makeDs();
    ds.session.backendType = 'herdr';
    ds.session.persistentBackendTarget = target;

    forkWorker(ds, 'resume', true);

    const worker = forkMock.mock.results.at(-1)!.value;
    expect(vi.mocked(worker.send).mock.calls[0][0]).toEqual(expect.objectContaining({
      type: 'init',
      backendType: 'herdr',
      persistentBackendTarget: target,
    }));
  });

  it('passes the herdr config when herdr comes from the session stamp rather than the bot', () => {
    // The bot sets no backendType, so herdr is decided by the stamp (or the
    // daemon-wide BACKEND_TYPE). The env-level herdr config must still reach
    // the worker, with the bot's own herdr fields layered over it.
    vi.mocked(getBot).mockImplementation(() => defaultBot({ herdr: { tab: '3' } }));
    const daemon = config.daemon as { herdr?: unknown };
    daemon.herdr = { sessionName: 'default', placement: 'split', tab: '9' };
    try {
      const ds = makeDs();
      ds.session.backendType = 'herdr';

      forkWorker(ds, 'resume', true);

      const worker = forkMock.mock.results.at(-1)!.value;
      expect(vi.mocked(worker.send).mock.calls[0][0]).toEqual(expect.objectContaining({
        type: 'init',
        backendType: 'herdr',
        backendConfig: { sessionName: 'default', placement: 'split', tab: '3' },
      }));
    } finally {
      delete daemon.herdr;
    }
  });
});

// The full local-address rule in the CLI system prompt is decided per bot when
// the worker is forked; bots that have not turned the switch on get no flag.
describe('hideLocalAddresses rides the worker init for the system prompt', () => {
  const readInit = () => {
    const worker = forkMock.mock.results.at(-1)!.value;
    return vi.mocked(worker.send).mock.calls[0][0];
  };

  it('is absent for a bot with the default (off)', () => {
    forkWorker(makeDs(), 'hello', false);
    expect(readInit().hideLocalAddresses).toBeUndefined();
  });

  it('is set for a bot that turned it on', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ hideLocalAddresses: true }));
    forkWorker(makeDs(), 'hello', false);
    expect(readInit().hideLocalAddresses).toBe(true);
  });
});

// The native goal status card is opt-in per bot; only a worker forked while it
// is on reads the CLI goal store.
describe('goalStatusCard rides the worker init', () => {
  const readInit = () => {
    const worker = forkMock.mock.results.at(-1)!.value;
    return vi.mocked(worker.send).mock.calls[0][0];
  };

  it('is absent for a bot with the default (off)', () => {
    forkWorker(makeDs(), 'hello', false);
    expect(readInit().goalStatusCard).toBeUndefined();
  });

  it('is set for a bot that turned it on', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ goalStatusCard: true }));
    forkWorker(makeDs(), 'hello', false);
    expect(readInit().goalStatusCard).toBe(true);
  });
});

// 缓存过期自动压缩 is a per-session setting on the session row: a forked
// worker (new topic, restore, cold resume) reads it from init.
describe('kimiCacheExpiryAutoCompact rides the worker init from the session row', () => {
  const readInit = () => {
    const worker = forkMock.mock.results.at(-1)!.value;
    return vi.mocked(worker.send).mock.calls[0][0];
  };

  it('is absent while the session has not opted in', () => {
    forkWorker(makeDs(), 'hello', false);
    expect(readInit().kimiCacheExpiryAutoCompact).toBeUndefined();
    const off = makeDs();
    off.session.kimiCacheExpiryAutoCompact = { enabled: false };
    forkWorker(off, 'hello', false);
    expect(readInit().kimiCacheExpiryAutoCompact).toBeUndefined();
  });

  it('is set for a session that turned it on', () => {
    const ds = makeDs();
    ds.session.kimiCacheExpiryAutoCompact = { enabled: true };
    forkWorker(ds, 'hello', false);
    expect(readInit().kimiCacheExpiryAutoCompact).toBe(true);
  });
});

describe('no-transport read isolation follows local sandbox config (not forced)', () => {
  // Behavioral lock for the 2026-08 change: a no-transport session (apiOnly bot
  // OR HTTP virtual chat) is NO LONGER force-isolated. readIsolation is opt-in
  // only — driven purely by explicit per-bot `readIsolation` — so a no-transport
  // session with no sandbox config reads the disk like a normal chat. The env
  // secret-withhold (asserted in the describe below) is a SEPARATE boundary and
  // stays independent of this.
  const readInit = () => {
    const worker = forkMock.mock.results.at(-1)!.value;
    return vi.mocked(worker.send).mock.calls[0][0];
  };

  it('apiOnly bot WITHOUT sandbox config → readIsolation:false (was forced true)', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ apiOnly: true, larkAppSecret: '' }));
    const ds = makeDs();
    forkWorker(ds, 'hello', false);
    expect(readInit().readIsolation).toBe(false);
  });

  it('HTTP virtual session (http_wait_) on a normal bot WITHOUT sandbox → readIsolation:false', () => {
    const ds = makeDs({ chatId: 'http_wait_abc', session: { ...makeDs().session, chatId: 'http_wait_abc' } });
    forkWorker(ds, 'hello', false);
    expect(readInit().readIsolation).toBe(false);
  });

  it('HTTP virtual session (http_async_) on a normal bot WITHOUT sandbox → readIsolation:false', () => {
    const ds = makeDs({ chatId: 'http_async_xyz', session: { ...makeDs().session, chatId: 'http_async_xyz' } });
    forkWorker(ds, 'hello', false);
    expect(readInit().readIsolation).toBe(false);
  });

  it('no-transport session with explicit bot readIsolation:true STILL isolates (follows config)', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ apiOnly: true, larkAppSecret: '', readIsolation: true }));
    const ds = makeDs();
    forkWorker(ds, 'hello', false);
    // Proves the follow-config path: the owner can still opt in; the change only
    // removed the FORCED disjunct, not the explicit opt-in.
    expect(readInit().readIsolation).toBe(true);
  });

  it('a normal transport-enabled chat is unaffected (readIsolation:false by default)', () => {
    const ds = makeDs();
    forkWorker(ds, 'hello', false);
    expect(readInit().readIsolation).toBe(false);
  });
});

describe('no-transport workers never receive the Lark app secret', () => {
  // The secret is withheld at the daemon→worker boundary (fork env AND init
  // message) rather than trusting an apiOnly flag the sandboxed agent could
  // flip; both fork paths (fresh + adopt) must do it.
  const lastFork = (ds: DaemonSession) => ({
    env: (forkMock.mock.calls.at(-1)?.[2] as { env?: Record<string, string | undefined> }).env ?? {},
    init: vi.mocked((ds.worker as any).send).mock.calls[0][0],
  });
  const virtualDs = (overrides: Partial<DaemonSession> = {}) => makeDs({
    chatId: 'http_async_secret', session: { ...makeDs().session, chatId: 'http_async_secret' }, ...overrides,
  });
  const adoptedFrom = {
    source: 'tmux', tmuxTarget: 'work:0.0', originalCliPid: 4242, sessionId: 'sess-adopt-secret',
    cliId: 'claude-code', cwd: REPO, paneCols: 200, paneRows: 50,
  } as DaemonSession['adoptedFrom'];

  it('apiOnly bot: empty secret in fork env and init even when bots.json carries one', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ apiOnly: true, larkAppSecret: 'real-secret' }));
    const ds = makeDs();
    forkWorker(ds, 'hello', false);
    const { env, init } = lastFork(ds);
    expect(env.LARK_APP_SECRET).toBe('');
    expect(init.larkAppSecret).toBe('');
    expect(init.apiOnly).toBe(true);
  });

  it('HTTP virtual chat on a normal bot: secret withheld, and the adopt path never forks at all', () => {
    const fresh = virtualDs();
    forkWorker(fresh, 'hello', false);
    expect(lastFork(fresh).env.LARK_APP_SECRET).toBe('');
    expect(lastFork(fresh).init.larkAppSecret).toBe('');

    // Adopt would attach an unconfined pre-existing CLI: refused before any fork
    // and the stale adopt metadata is dropped so it cold-starts instead.
    forkMock.mockClear();
    const adopted = virtualDs({ adoptedFrom });
    forkAdoptWorker(adopted, { prompt: 'hi', turnId: 'om_adopt_secret' });
    expect(forkMock).not.toHaveBeenCalled();
    expect(adopted.adoptedFrom).toBeUndefined();
  });

  it('a real chat keeps the secret, and the init freezes the daemon-loaded bots config path', () => {
    const ds = makeDs();
    forkWorker(ds, 'hello', false);
    const { env, init } = lastFork(ds);
    expect(env.LARK_APP_SECRET).toBe('secret');
    expect(init.larkAppSecret).toBe('secret');
    // Host-owned facts the worker's fs policy denies against — never re-guessed
    // from env inside the worker.
    expect(init.loadedBotsConfigPath).toBe('/home/u/.botmux/bots.json');
    expect(init.loadedBotsConfigProvenance).toBe('loaded');
  });

  it('adopt-observe is refused for apiOnly bots and HTTP virtual chats (cold-start instead)', () => {
    expect(adoptSandboxBlocked({ apiOnly: true })).toBe(true);
    expect(adoptSandboxBlocked({}, { chatId: 'http_async_adopt' })).toBe(true);
    expect(adoptSandboxBlocked({}, { chatId: 'headless_hl_adopt1234' })).toBe(true);
    expect(adoptSandboxBlocked({}, { chatId: 'oc_real_chat' })).toBe(false);
  });
});

describe('CLI runtime session freeze', () => {
  it('migrates an old agentFrozen session from its own cliPathOverride', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({
      wrapperCli: undefined,
      cliRuntime: {
        id: 'new-codex',
        displayName: 'New Codex',
        executable: '/opt/new-codex',
        update: { provider: 'none' },
      },
      cliPathOverride: '/opt/new-codex',
    }));
    const ds = makeDs();
    ds.session.cliId = 'codex';
    ds.session.cliPathOverride = '/opt/legacy/vendor-codex';
    ds.session.agentFrozen = true;

    forkWorker(ds, 'resume', true);

    const worker = forkMock.mock.results.at(-1)!.value;
    const init = vi.mocked(worker.send).mock.calls[0][0];
    expect(init).toEqual(expect.objectContaining({
      cliId: 'codex',
      cliPathOverride: '/opt/legacy/vendor-codex',
      cliRuntime: {
        id: 'vendor-codex',
        displayName: 'vendor-codex',
        executable: '/opt/legacy/vendor-codex',
        source: 'legacy-path',
        update: { provider: 'auto' },
      },
    }));
    expect(ds.session.cliRuntime).toEqual(init.cliRuntime);
  });

  it('repairs a missing executable shadow from configured and legacy frozen snapshots', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ wrapperCli: undefined }));
    for (const source of ['configured', 'legacy-path'] as const) {
      const executable = `/opt/frozen-${source}`;
      const ds = makeDs();
      ds.session.cliId = 'codex';
      ds.session.agentFrozen = true;
      ds.session.cliRuntime = {
        id: `frozen-${source}`,
        displayName: `Frozen ${source}`,
        executable,
        source,
        update: source === 'configured' ? { provider: 'none' } : { provider: 'auto' },
      };
      ds.session.cliPathOverride = undefined;

      forkWorker(ds, 'resume', true);

      const worker = forkMock.mock.results.at(-1)!.value;
      const init = vi.mocked(worker.send).mock.calls[0][0];
      expect(init.cliPathOverride).toBe(executable);
      expect(ds.session.cliPathOverride).toBe(executable);
    }
  });

  it('uses the frozen runtime snapshot instead of a stale executable shadow', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ wrapperCli: undefined }));
    const ds = makeDs();
    ds.session.cliId = 'codex';
    ds.session.agentFrozen = true;
    ds.session.cliRuntime = {
      id: 'frozen-vendor',
      displayName: 'Frozen Vendor',
      executable: '/opt/frozen-vendor',
      source: 'configured',
      update: { provider: 'none' },
    };
    ds.session.cliPathOverride = '/opt/stale-other-vendor';

    forkWorker(ds, 'resume', true);

    const worker = forkMock.mock.results.at(-1)!.value;
    const init = vi.mocked(worker.send).mock.calls[0][0];
    expect(init.cliPathOverride).toBe('/opt/frozen-vendor');
    expect(ds.session.cliPathOverride).toBe('/opt/frozen-vendor');
  });

  it('keeps a newly frozen runtime stable after the bot runtime changes', () => {
    const bot = defaultBot({
      wrapperCli: undefined,
      cliRuntime: {
        id: 'vendor-codex',
        displayName: 'VendorCodex',
        executable: '/opt/vendor-codex',
        update: { provider: 'self' },
      },
      // Parsed BotConfig exposes this compatibility shadow to old call sites.
      cliPathOverride: '/opt/vendor-codex',
    });
    vi.mocked(getBot).mockImplementation(() => bot);
    const ds = makeDs();

    forkWorker(ds, 'first turn', false);
    const firstWorker = forkMock.mock.results.at(-1)!.value;
    const firstInit = vi.mocked(firstWorker.send).mock.calls[0][0];
    expect(firstInit).toEqual(expect.objectContaining({
      cliPathOverride: '/opt/vendor-codex',
      cliRuntime: expect.objectContaining({
        id: 'vendor-codex',
        displayName: 'VendorCodex',
        executable: '/opt/vendor-codex',
        source: 'configured',
      }),
    }));

    bot.config.cliRuntime = {
      id: 'other-codex',
      displayName: 'Other Codex',
      executable: '/opt/other-codex',
      update: { provider: 'none' },
    };
    bot.config.cliPathOverride = '/opt/other-codex';
    forkWorker(ds, 'resume', true);

    const resumedWorker = forkMock.mock.results.at(-1)!.value;
    const resumedInit = vi.mocked(resumedWorker.send).mock.calls[0][0];
    expect(resumedInit.cliRuntime).toEqual(firstInit.cliRuntime);
    expect(resumedInit.cliPathOverride).toBe('/opt/vendor-codex');
    expect(ds.session.cliRuntime).toEqual(firstInit.cliRuntime);
  });
});

describe('delivered-final failure-notice opt-in init wiring', () => {
  it.each([undefined, false, 'true'])('does not send the experimental field when the bot value is %s', value => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ suppressDeliveredFinalFailureNotice: value }));
    const ds = makeDs();
    forkWorker(ds, 'hello', { turnId: 'om_default' });
    const worker = forkMock.mock.results.at(-1)!.value;
    const init = vi.mocked(worker.send).mock.calls[0][0];
    expect(init.type).toBe('init');
    expect(init).not.toHaveProperty('suppressDeliveredFinalFailureNotice');
  });

  it('freezes an explicit opt-in on the worker init', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ suppressDeliveredFinalFailureNotice: true }));
    const ds = makeDs();
    forkWorker(ds, 'hello', { turnId: 'om_opt_in' });
    const worker = forkMock.mock.results.at(-1)!.value;
    const init = vi.mocked(worker.send).mock.calls[0][0];
    expect(init.suppressDeliveredFinalFailureNotice).toBe(true);
    expect(ds.initConfig?.suppressDeliveredFinalFailureNotice).toBe(true);
  });
});

describe('cold-fork follow-up declarations', () => {
  it('restores formatting and session id on the actual resume fork payload', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex' }));
    const ds = makeDs({ hasHistory: true });
    ds.session.cliId = 'codex';
    const payload = {
      content: '<botmux_reminder>reply</botmux_reminder>\n\n<user_message>\ncontinue\n</user_message>',
      isFollowUp: true as const,
    };

    forkWorker(ds, payload, { resume: true, turnId: 'om_refork_declarations' });
    const worker = forkMock.mock.results.at(-1)!.value;
    const init = vi.mocked(worker.send).mock.calls[0][0];
    expect(init.prompt).toContain('<session_id>sid-start-test</session_id>');
    expect(init.prompt).toContain('<botmux_formatting>');
    expect(init.prompt).toContain('continue');
  });

  it('also restores declarations when an existing session cold-forks without native resume', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex' }));
    const ds = makeDs();
    ds.session.cliId = 'codex';
    const payload = { content: 'fresh follow-up after an empty start', isFollowUp: true as const };

    forkWorker(ds, payload, { resume: false, turnId: 'om_fresh_follow_up' });
    const worker = forkMock.mock.results.at(-1)!.value;
    const init = vi.mocked(worker.send).mock.calls[0][0];
    expect(init.prompt).toContain('<session_id>sid-start-test</session_id>');
    expect(init.prompt).toContain('<botmux_formatting>');
    expect(init.prompt).toContain(payload.content);
  });
});

describe('Codex App clean-input feature gate', () => {
  const payload = {
    content: '<user_message>legacy</user_message>',
    codexAppInput: { text: 'clean' },
  };

  it('omits the sidecar by default/off, preserving the legacy init prompt', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app' }));
    const ds = makeDs();
    forkWorker(ds, payload, { turnId: 'om_off' });
    const worker = forkMock.mock.results.at(-1)!.value;
    const init = vi.mocked(worker.send).mock.calls[0][0];
    expect(init.prompt).toBe(payload.content);
    expect(init).not.toHaveProperty('promptCodexAppInput');
  });

  it('attaches the sidecar only when explicitly enabled and stamps the message id', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app', codexAppCleanInput: true }));
    const ds = makeDs();
    forkWorker(ds, payload, { turnId: 'om_on' });
    const worker = forkMock.mock.results.at(-1)!.value;
    const init = vi.mocked(worker.send).mock.calls[0][0];
    expect(init.prompt).toBe(payload.content);
    expect(init.promptCodexAppInput).toEqual({ text: 'clean', clientUserMessageId: 'om_on' });
    expect(init.turnId).toBe('om_on');
  });

  it('keeps clean input and durable metadata atomic on a cold fork', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app', codexAppCleanInput: true }));
    const ds = makeDs();
    forkWorker(ds, payload, { turnId: 'delivery-1', dispatchAttempt: 4 });
    const worker = forkMock.mock.results.at(-1)!.value;

    expect(vi.mocked(worker.send).mock.calls[0][0]).toEqual(expect.objectContaining({
      prompt: payload.content,
      promptCodexAppInput: { text: 'clean', clientUserMessageId: 'delivery-1' },
      turnId: 'delivery-1',
      dispatchAttempt: 4,
    }));
  });

  it('resolves explicit meeting IM origin while keeping the clean live sidecar', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app', codexAppCleanInput: true }));
    const worker = makeFakeWorker();
    const ds = makeDs({ worker });
    const origin = {
      listenerAppId: 'listener', meetingId: 'meeting', memberId: 'member',
      memberEpoch: 1, agentAppId: 'agent', ownerBootId: 'boot', ownerEpoch: 1,
      membershipGeneration: 1, sinkOwnerGeneration: 1,
      receiverSessionId: ds.session.sessionId, larkMessageId: 'om_vc_im',
    };
    ds.session.vcMeetingImTurnOrigins = { om_vc_im: origin };

    expect(sendWorkerInput(ds, payload, 'om_vc_im')).toBe(true);
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'message',
      content: payload.content,
      codexAppInput: { text: 'clean', clientUserMessageId: 'om_vc_im' },
      turnId: 'om_vc_im',
      codexAppDispatchId: expect.any(String),
      vcMeetingImTurnOrigin: origin,
    }));
  });

  it('freezes non-Lark delivery sinks into every accepted Codex App entry', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app' }));
    const cases = [
      {
        sink: 'doc_comment',
        prepare: (ds: any, turnId: string) => {
          ds.session.docCommentTargets = {
            [turnId]: { fileToken: 'doc', fileType: 'docx', commentId: 'comment', turnId },
          };
        },
      },
      {
        sink: 'http_wait',
        prepare: (ds: any, turnId: string) => {
          ds.pendingWaitPromises = new Map([[turnId, { resolve: vi.fn() }]]);
        },
      },
      {
        sink: 'http_async',
        prepare: (ds: any, turnId: string) => {
          ds.asyncTriggerResults = new Map([[turnId, { status: 'pending', createdAt: Date.now() }]]);
        },
      },
      {
        sink: 'suppressed',
        prepare: (ds: any, turnId: string) => {
          ds.suppressedFinalOutputTurns = new Map([[turnId, 1]]);
        },
      },
    ] as const;

    for (const [index, fixture] of cases.entries()) {
      const turnId = `turn-sink-${index}`;
      const ds = makeDs({ worker: makeFakeWorker() });
      fixture.prepare(ds, turnId);
      expect(sendWorkerInput(ds, `payload-${index}`, turnId, {
        ...(fixture.sink === 'suppressed' ? { dispatchAttempt: 1 } : {}),
      })).toBe(true);
      expect(ds.session.codexAppDispatchLedger?.[0]?.deliverySink).toBe(fixture.sink);
    }
  });

  it('R5-B1-2: preserves codexAppSteerable through the queued admit → promote copy chain (persisted tail + queuedActivationInput + accept-ledger)', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app' }));
    // Worker-null session already behind a queued-activation gate so a new input
    // is ADMITTED to the durable tail (not sent live). This is the exact copy
    // chain codex flagged: admit rebuild → promote exactInput → accept-ledger.
    const ds = makeDs({
      worker: makeFakeWorker(),
      initialStartPending: true,
    } as any);
    ds.session.queuedActivationPending = true; // gate: force admit path
    ds.session.queuedActivationInput = { content: 'opening' };

    ds.session.turnReplyContexts = {
      'turn-steer-tail': { target: { mode: 'thread', rootMessageId: 'om_root' },
        requesterOpenId: 'ou_requester', requesterIsBot: false, replyTargetSenderOpenId: 'ou_quoted' },
    };
    // Admit a plain-human steerable follow-up into the tail, including listener provenance.
    const trustedCaller = { requestLarkAppId: 'app_test', requestUserOpenId: 'ou_requester',
      senderType: 'user' as const, observedByListener: true as const };
    expect(sendWorkerInput(ds, { content: 'follow', codexAppSteerable: true }, 'turn-steer-tail', {
      codexAppSteerable: true, trustedCaller,
    })).toBe(true);
    // The PERSISTED tail entry must carry the frozen flag (admit must not strip).
    const tailEntry = ds.session.queuedActivationTail?.find(e => e.turnId === 'turn-steer-tail');
    expect(tailEntry?.cliInput.codexAppSteerable).toBe(true);

    // Now promote the tail head (simulate the opening ACK draining the gate).
    ds.session.queuedActivationPending = false;
    const promoted = promoteQueuedActivationTail(ds, { send: false });
    expect(promoted).toBe(true);
    // The promoted queuedActivationInput and the fresh accept-ledger entry must
    // both still carry the flag (promote exactInput + acceptCodexAppDispatch COPY).
    expect(ds.session.queuedActivationInput?.codexAppSteerable).toBe(true);
    expect(ds.session.codexAppDispatchLedger?.find(e => e.codexAppSteerable)).toMatchObject({
      requesterOpenId: 'ou_requester', requesterIsBot: false, replyTargetSenderOpenId: 'ou_quoted', trustedCaller,
    });
  });

  // The promote IPC must take the caller from the FROZEN promote record. A tail
  // that sat in the queue past the replyTargets eviction window has no live
  // senderOpenId to look up, and an empty caller makes the wrapper refuse a
  // legitimate same-principal continuation.
  it('promoted activation carries turnCallerOpenId from the frozen record, not a live replyTargets lookup', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'claude-code' }));
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, initialStartPending: true } as any);
    ds.session.queuedActivationPending = true;
    ds.session.queuedActivationInput = { content: 'opening' };
    const trustedCaller = {
      requestUserOpenId: 'ou_tail', requestLarkAppId: 'app_test', senderType: 'user' as const,
    };
    expect(sendWorkerInput(ds, 'follow', 'turn-tail-caller', { trustedCaller })).toBe(true);
    // The turn never landed in replyTargets — emulate the eviction/prune window.
    delete ds.session.replyTargets?.['turn-tail-caller'];
    ds.activeInteractiveTurn = undefined;
    ds.session.queuedActivationPending = false;

    expect(promoteQueuedActivationTail(ds)).toBe(true);

    expect(vi.mocked(worker.send).mock.calls.at(-1)?.[0]).toMatchObject({
      type: 'message',
      turnId: 'turn-tail-caller',
      turnCallerOpenId: 'ou_tail',
    });
  });

  it('delivers a pending Mojo notice at the promoted activation adapter ACK', async () => {
    const sessionReply = vi.fn(async () => 'om_notice');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1, closeSession: vi.fn() });
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, initialStartPending: true } as any);
    ds.session.queuedActivationPending = true;
    ds.session.queuedActivationInput = { content: 'opening' };
    ds.session.mojoQuarantineNoticePending = true;
    ds.session.mojoQuarantinedLineage = 'prior-lineage';
    expect(sendWorkerInput(ds, 'follow', 'om_activation_tail')).toBe(true);
    ds.session.queuedActivationPending = false;
    expect(promoteQueuedActivationTail(ds)).toBe(true);
    expect(sessionReply).not.toHaveBeenCalled();
    expect(ds.session.mojoQuarantineNoticePending).toBe(true);

    __testOnly_setupWorkerHandlers(ds, worker);
    worker.emit('message', {
      type: 'queued_activation_submitted', sessionId: ds.session.sessionId,
      activationToken: ds.session.queuedActivationToken,
    });
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(ds.session.mojoQuarantineNoticePending).toBe(false));
    expect(sessionReply.mock.calls[0]?.[4]).toBe('om_activation_tail');
  });

  it('R5-B1-2: a missing/false steer authorization stays forced-serial through the same copy chain', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app' }));
    const ds = makeDs({ worker: makeFakeWorker(), initialStartPending: true } as any);
    ds.session.queuedActivationPending = true;
    ds.session.queuedActivationInput = { content: 'opening' };

    // No codexAppSteerable → forced serial; the flag must be absent everywhere.
    expect(sendWorkerInput(ds, { content: 'follow' }, 'turn-serial-tail')).toBe(true);
    const tailEntry = ds.session.queuedActivationTail?.find(e => e.turnId === 'turn-serial-tail');
    expect(tailEntry?.cliInput.codexAppSteerable).toBeUndefined();

    ds.session.queuedActivationPending = false;
    expect(promoteQueuedActivationTail(ds, { send: false })).toBe(true);
    expect(ds.session.queuedActivationInput?.codexAppSteerable).toBeUndefined();
    expect(ds.session.codexAppDispatchLedger?.every(e => e.codexAppSteerable !== true)).toBe(true);
  });

  it('resolves explicit meeting IM origin while keeping the clean cold-fork sidecar', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app', codexAppCleanInput: true }));
    const ds = makeDs();
    const origin = {
      listenerAppId: 'listener', meetingId: 'meeting', memberId: 'member',
      memberEpoch: 1, agentAppId: 'agent', ownerBootId: 'boot', ownerEpoch: 1,
      membershipGeneration: 1, sinkOwnerGeneration: 1,
      receiverSessionId: ds.session.sessionId, larkMessageId: 'om_vc_cold',
    };
    ds.session.vcMeetingImTurnOrigins = { om_vc_cold: origin };

    forkWorker(ds, payload, { resume: true, turnId: 'om_vc_cold' });
    const worker = forkMock.mock.results.at(-1)!.value;
    expect(vi.mocked(worker.send).mock.calls[0][0]).toEqual(expect.objectContaining({
      prompt: payload.content,
      promptCodexAppInput: { text: 'clean', clientUserMessageId: 'om_vc_cold' },
      turnId: 'om_vc_cold',
      vcMeetingImTurnOrigin: origin,
    }));
  });

  it('does not re-attribute an empty restore to the previous turn or its meeting authority', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app', codexAppCleanInput: true }));
    const ds = makeDs({
      currentReplyTarget: {
        rootMessageId: 'om_root',
        turnId: 'om_previous_vc',
        updatedAt: new Date().toISOString(),
      },
      managedTurnOrigin: {
        capability: 'previous-capability',
        turnId: 'om_previous_vc',
      },
    });
    const origin = {
      listenerAppId: 'listener', meetingId: 'meeting', memberId: 'member',
      memberEpoch: 1, agentAppId: 'agent', ownerBootId: 'boot', ownerEpoch: 1,
      membershipGeneration: 1, sinkOwnerGeneration: 1,
      receiverSessionId: ds.session.sessionId, larkMessageId: 'om_previous_vc',
    };
    ds.session.vcMeetingImTurnOrigins = { om_previous_vc: origin };

    forkWorker(ds, '', true);

    const worker = forkMock.mock.results.at(-1)!.value;
    const init = vi.mocked(worker.send).mock.calls[0][0];
    expect(init.prompt).toBe('');
    expect(init.turnId).toBeUndefined();
    expect(init.vcMeetingImTurnOrigin).toBeUndefined();
    expect(init).not.toHaveProperty('promptCodexAppInput');
    expect(ds.managedTurnOrigin).toBeUndefined();
  });

  it('mints a durable identity without borrowing previous-turn routing for a no-id fork', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app', codexAppCleanInput: true }));
    const ds = makeDs({
      currentReplyTarget: {
        rootMessageId: 'om_root',
        turnId: 'om_current_vc',
        updatedAt: new Date().toISOString(),
      },
    });
    const origin = {
      listenerAppId: 'listener', meetingId: 'meeting', memberId: 'member',
      memberEpoch: 1, agentAppId: 'agent', ownerBootId: 'boot', ownerEpoch: 1,
      membershipGeneration: 1, sinkOwnerGeneration: 1,
      receiverSessionId: ds.session.sessionId, larkMessageId: 'om_current_vc',
    };
    ds.session.vcMeetingImTurnOrigins = { om_current_vc: origin };

    forkWorker(ds, payload, { resume: true });

    const worker = forkMock.mock.results.at(-1)!.value;
    const init = vi.mocked(worker.send).mock.calls[0][0];
    expect(init).toEqual(expect.objectContaining({
      prompt: payload.content,
      promptCodexAppInput: {
        text: 'clean',
        clientUserMessageId: expect.stringMatching(/^codex-app-dispatch-/),
      },
      turnId: expect.stringMatching(/^codex-app-dispatch-/),
      codexAppDispatchId: expect.any(String),
    }));
    expect(init.promptCodexAppInput.clientUserMessageId).toBe(init.turnId);
    expect(init.replyTurnId).toBeUndefined();
    expect(init.vcMeetingImTurnOrigin).toBeUndefined();
  });

  it('mints distinct persisted identities for consecutive live no-id inputs without losing reply routing', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app', codexAppCleanInput: true }));
    const worker = makeFakeWorker();
    const ds = makeDs({
      worker,
      currentReplyTarget: {
        rootMessageId: 'om_root',
        turnId: 'om_route',
        updatedAt: new Date().toISOString(),
      },
    });

    expect(sendWorkerInput(ds, { content: 'scheduler one', codexAppInput: { text: 'one' } })).toBe(true);
    expect(sendWorkerInput(ds, { content: 'scheduler two', codexAppInput: { text: 'two' } })).toBe(true);

    const messages = vi.mocked(worker.send).mock.calls.map(call => call[0]);
    expect(messages).toHaveLength(2);
    expect(messages[0]).toEqual(expect.objectContaining({
      turnId: expect.stringMatching(/^codex-app-dispatch-/),
      replyTurnId: 'om_route',
      codexAppDispatchId: expect.any(String),
    }));
    expect(messages[1]).toEqual(expect.objectContaining({
      turnId: expect.stringMatching(/^codex-app-dispatch-/),
      replyTurnId: 'om_route',
      codexAppDispatchId: expect.any(String),
    }));
    expect(messages[1].turnId).not.toBe(messages[0].turnId);
    expect(ds.session.codexAppDispatchLedger).toHaveLength(2);
    expect(ds.session.codexAppDispatchLedger?.map(entry => entry.replyTurnId)).toEqual([
      'om_route',
      'om_route',
    ]);
  });

  it('freezes the opening requester independently of the quoted author on fork', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app' }));
    const ds = makeDs();
    ds.session.cliId = 'codex-app';
    ds.session.turnReplyContexts = {
      om_root: { target: { mode: 'thread', rootMessageId: 'om_root' },
        requesterOpenId: 'ou_requester', requesterIsBot: false, replyTargetSenderOpenId: 'ou_quoted' },
    };
    const trustedCaller = { requestLarkAppId: 'app_test', requestUserOpenId: 'ou_requester',
      senderType: 'user' as const, observedByListener: true as const };
    forkWorker(ds, 'opening', { turnId: 'om_root', trustedCaller });
    expect(ds.session.codexAppDispatchLedger?.[0]).toMatchObject({
      turnId: 'om_root', requesterOpenId: 'ou_requester', requesterIsBot: false, replyTargetSenderOpenId: 'ou_quoted', trustedCaller,
    });
  });

  it('copies the inbound turn registry into the durable ledger after mutable reply state advances', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app' }));
    const worker = makeFakeWorker();
    const ds = makeDs({
      worker,
      scope: 'chat',
      currentReplyTarget: {
        rootMessageId: 'om_topic_b', turnId: 'turn-b', updatedAt: new Date().toISOString(),
      },
    });
    ds.session.scope = 'chat';
    ds.session.cliId = 'codex-app';
    ds.session.currentReplyTarget = ds.currentReplyTarget;
    ds.session.turnReplyContexts = {
      'turn-a': {
        target: { mode: 'thread', rootMessageId: 'om_topic_a' },
        requesterOpenId: 'ou_requester', requesterIsBot: false,
        quoteTargetId: 'turn-a',
        replyTargetSenderOpenId: 'ou_a',
      },
      'turn-b': { target: { mode: 'thread', rootMessageId: 'om_topic_b' } },
    };

    const trustedCaller = { requestLarkAppId: 'app_test', requestUserOpenId: 'ou_requester',
      senderType: 'user' as const, observedByListener: true as const };
    expect(sendWorkerInput(ds, 'late A input', 'turn-a', { trustedCaller })).toBe(true);
    expect(ds.session.codexAppDispatchLedger?.[0]?.trustedCaller).toEqual(trustedCaller);
    expect(ds.session.codexAppDispatchLedger?.[0]?.replyTarget)
      .toEqual({ mode: 'thread', rootMessageId: 'om_topic_a' });
    expect(ds.session.codexAppDispatchLedger?.[0]).toMatchObject({
      requesterOpenId: 'ou_requester', requesterIsBot: false,
      quoteTargetId: 'turn-a', replyTargetSenderOpenId: 'ou_a',
    });
  });

  it('copies cross-chat origin into the durable Codex App ledger for recovery fencing', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app' }));
    const worker = makeFakeWorker();
    const ds = makeDs({ worker });
    ds.session.cliId = 'codex-app';
    const crossChatOrigin = {
      sourceChatId: 'oc_origin', followedChatId: 'oc_followed', followedRootMessageId: 'om_followed_root',
    };
    ds.session.turnReplyContexts = {
      om_cross: {
        target: { mode: 'thread', rootMessageId: 'om_origin_root' },
        replyTargetSenderOpenId: 'ou_stranger_b', replyTargetSenderIsBot: false, crossChatOrigin,
      },
    };

    expect(sendWorkerInput(ds, 'cross-chat reply', 'om_cross', { codexAppSteerable: true })).toBe(true);
    expect(ds.session.codexAppDispatchLedger?.[0]).toMatchObject({
      turnId: 'om_cross', replyTargetSenderOpenId: 'ou_stranger_b', codexAppSteerable: true, crossChatOrigin,
    });
  });

  it('rejects an empty double-fork before mutating or killing a ledger-owned live worker', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app' }));
    const worker = makeFakeWorker();
    const ds = makeDs({ worker });
    ds.session.cliId = 'codex-app';
    ds.session.queued = true;
    ds.session.codexAppDispatchLedger = [
      { dispatchId: 'old', turnId: 'turn-old', state: 'prepared', content: 'old' },
    ];

    forkWorker(ds, '', true);

    expect(forkMock).not.toHaveBeenCalled();
    expect(worker.send).not.toHaveBeenCalled();
    expect(worker.kill).not.toHaveBeenCalled();
    expect(ds.worker).toBe(worker);
    expect(ds.session.queued).toBe(true);
    expect(sessionStore.updateSession).not.toHaveBeenCalled();
  });

  it('routes a non-empty double-fork into the existing durable FIFO without replacing its worker', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app', codexAppCleanInput: true }));
    const worker = makeFakeWorker();
    const ds = makeDs({ worker });
    ds.session.cliId = 'codex-app';
    ds.session.codexAppDispatchLedger = [
      { dispatchId: 'old', turnId: 'turn-old', state: 'prepared', content: 'old' },
    ];

    forkWorker(ds, { content: 'next', codexAppInput: { text: 'next clean' } }, {
      resume: true,
      turnId: 'turn-next',
      dispatchAttempt: 2,
    });

    expect(forkMock).not.toHaveBeenCalled();
    expect(worker.kill).not.toHaveBeenCalled();
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'message',
      content: 'next',
      turnId: 'turn-next',
      dispatchAttempt: 2,
      codexAppDispatchId: expect.any(String),
    }));
    expect(ds.session.codexAppDispatchLedger?.map(entry => entry.turnId))
      .toEqual(['turn-old', 'turn-next']);
  });

  it('defers a grouped non-empty double-fork instead of routing it without the lease', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app', codexAppCleanInput: true }));
    const worker = makeFakeWorker();
    const ds = makeDs({ worker });
    ds.session.cliId = 'codex-app';
    ds.session.xpiSharedCwdAdmissionGroupId = 'xpi:double-fork-group';
    ds.session.codexAppDispatchLedger = [
      { dispatchId: 'old', turnId: 'turn-old', state: 'prepared', content: 'old' },
    ];
    const admissions: string[] = [];

    forkWorker(ds, { content: 'next' }, { turnId: 'om_group_follower' }, {
      onAdmission: admission => admissions.push(admission),
    });

    // The grouped turn is already owned by the leased journal; routing it into
    // the live worker would run two group members' CLIs in the same cwd.
    expect(forkMock).not.toHaveBeenCalled();
    expect(worker.send).not.toHaveBeenCalled();
    expect(worker.kill).not.toHaveBeenCalled();
    expect(admissions).toEqual(['deferred']);
  });

  it('stages a non-Codex double-fork behind a tokened activation without live IPC', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'claude-code' }));
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, initialStartPending: true });
    Object.assign(ds.session, {
      cliId: 'claude-code',
      queuedActivationPending: true,
      queuedActivationToken: 'opening-token',
      queuedActivationInput: { content: 'OPENING_N' },
      queuedActivationTurnId: 'turn-opening',
    });

    forkWorker(ds, { content: 'FOLLOWER_N1' }, {
      resume: true,
      turnId: 'turn-follower',
      dispatchAttempt: 3,
    });

    expect(forkMock).not.toHaveBeenCalled();
    expect(worker.send).not.toHaveBeenCalled();
    expect(worker.kill).not.toHaveBeenCalled();
    expect(ds.session.queuedActivationTail).toEqual([
      expect.objectContaining({
        order: 1,
        turnId: 'turn-follower',
        dispatchAttempt: 3,
        userPrompt: 'FOLLOWER_N1',
        cliInput: { content: 'FOLLOWER_N1' },
      }),
    ]);
    expect(sessionStore.updateSession).toHaveBeenCalledWith(ds.session);
  });

  it('keeps a dsh payload on the existing official worker when live TUI config meets the double-fork guard', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'dsh', dshRuntime: 'tui', wrapperCli: undefined }));
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, initialStartPending: true });
    ds.initConfig = { cliId: 'dsh', dshRuntime: 'official' } as any;
    const runnerReminder = tr('ai.followup.reminder_runner_auto', undefined, 'zh');
    const transcriptTail = tr('ai.whiteboard.block_tail_transcript', undefined, 'zh');
    const original = [
      `<botmux_reminder>${runnerReminder}</botmux_reminder>`,
      '',
      '<whiteboard id="wb_dsh">', transcriptTail, '</whiteboard>',
      '',
      '<user_message>', 'FROZEN_OFFICIAL_FOLLOWER', '</user_message>',
    ].join('\n');
    Object.assign(ds.session, {
      cliId: 'dsh',
      queuedActivationPending: true,
      queuedActivationToken: 'opening-token',
      queuedActivationInput: { content: 'OPENING_N' },
      queuedActivationTurnId: 'turn-opening',
    });

    forkWorker(ds, { content: original, isFollowUp: true }, {
      resume: true,
      turnId: 'turn-dsh-follower',
    });

    expect(forkMock).not.toHaveBeenCalled();
    expect(worker.send).not.toHaveBeenCalled();
    expect(worker.kill).not.toHaveBeenCalled();
    expect(ds.session.queuedActivationTail).toEqual([
      expect.objectContaining({
        turnId: 'turn-dsh-follower',
        cliInput: expect.objectContaining({ content: original }),
      }),
    ]);
  });

  it('rebinds an official-source payload when the protected live worker already runs TUI', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'dsh', dshRuntime: 'tui', wrapperCli: undefined }));
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, initialStartPending: true });
    ds.initConfig = { cliId: 'dsh', dshRuntime: 'tui' } as any;
    const runnerReminder = tr('ai.followup.reminder_runner_auto', undefined, 'zh');
    const standardReminder = tr('ai.followup.reminder', undefined, 'zh');
    const sendTail = tr('ai.whiteboard.block_tail_send', undefined, 'zh');
    const original = [
      `<botmux_reminder>${runnerReminder}</botmux_reminder>`, '',
      '<whiteboard id="wb_dsh">', tr('ai.whiteboard.block_tail_transcript', undefined, 'zh'), '</whiteboard>', '',
      '<user_message>', 'OFFICIAL_SOURCE_FOR_TUI_WORKER', '</user_message>',
    ].join('\n');
    Object.assign(ds.session, {
      cliId: 'dsh', queuedActivationPending: true, queuedActivationToken: 'opening-token',
      queuedActivationInput: { content: 'OPENING_N' }, queuedActivationTurnId: 'turn-opening',
    });

    forkWorker(ds, { content: original, isFollowUp: true }, { resume: true, turnId: 'turn-tui-follower' });

    const staged = ds.session.queuedActivationTail?.[0]?.cliInput;
    expect(forkMock).not.toHaveBeenCalled();
    expect(staged?.content).toContain(`<botmux_reminder>${standardReminder}</botmux_reminder>`);
    expect(staged?.content).toContain(sendTail);
    expect(staged?.content).not.toContain(runnerReminder);
    expect(staged?.dshFollowUpDelivery).toMatchObject({ runtime: 'tui', reminder: standardReminder });
  });

  it('rebinds a persisted official tail during promotion into the live TUI worker', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'dsh', dshRuntime: 'tui', wrapperCli: undefined }));
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, hasHistory: true });
    ds.initConfig = { cliId: 'dsh', dshRuntime: 'tui' } as any;
    ds.session.cliId = 'dsh';
    const runnerReminder = tr('ai.followup.reminder_runner_auto', undefined, 'zh');
    const standardReminder = tr('ai.followup.reminder', undefined, 'zh');
    const transcriptTail = tr('ai.whiteboard.block_tail_transcript', undefined, 'zh');
    const sendTail = tr('ai.whiteboard.block_tail_send', undefined, 'zh');
    const original = [
      `<botmux_reminder>${runnerReminder}</botmux_reminder>`, '',
      '<whiteboard id="wb_dsh">', transcriptTail, '</whiteboard>', '',
      '<user_message>', 'PERSISTED_OFFICIAL_TAIL', '</user_message>',
    ].join('\n');
    const tailEntry = {
      id: 'tail-dsh-tui', order: 1, userPrompt: original, turnId: 'turn-dsh-tail',
      cliInput: {
        content: original, isFollowUp: true as const,
        dshFollowUpDelivery: { runtime: 'official' as const, reminder: runnerReminder, whiteboardTail: transcriptTail },
      },
    };
    ds.session.queuedActivationTail = [tailEntry];

    expect(promoteQueuedActivationTail(ds)).toBe(true);

    const sent = vi.mocked(worker.send).mock.calls.at(-1)?.[0];
    expect(sent).toMatchObject({ type: 'message', turnId: 'turn-dsh-tail' });
    expect(sent.content).toContain(`<botmux_reminder>${standardReminder}</botmux_reminder>`);
    expect(sent.content).toContain(sendTail);
    expect(sent.content).not.toContain(runnerReminder);
    expect(ds.session.queuedActivationInput?.content).toBe(sent.content);
    expect(ds.session.queuedActivationInput?.dshFollowUpDelivery).toMatchObject({ runtime: 'tui', reminder: standardReminder });
    expect(tailEntry.cliInput.content).toBe(original);
  });

  it('keeps legacy official direct-route payloads without initConfig when live config is TUI', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'dsh', dshRuntime: 'tui', wrapperCli: undefined }));
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, hasHistory: true });
    ds.session.cliId = 'dsh';
    ds.session.codexAppDispatchLedger = [{ dispatchId: 'old', turnId: 'turn-old', state: 'prepared', content: 'old' }];
    const runnerReminder = tr('ai.followup.reminder_runner_auto', undefined, 'zh');
    const original = [
      `<botmux_reminder>${runnerReminder}</botmux_reminder>`, '',
      '<whiteboard id="wb_dsh">', tr('ai.whiteboard.block_tail_transcript', undefined, 'zh'), '</whiteboard>', '',
      '<user_message>', 'LEGACY_OFFICIAL_DIRECT', '</user_message>',
    ].join('\n');

    forkWorker(ds, { content: original, isFollowUp: true }, { resume: true, turnId: 'turn-legacy-official' });

    const sent = vi.mocked(worker.send).mock.calls.at(-1)?.[0];
    expect(forkMock).not.toHaveBeenCalled();
    expect(sent).toMatchObject({ type: 'message', content: original, turnId: 'turn-legacy-official' });
  });

  it('uses persisted TUI provenance for a legacy direct-route worker without initConfig', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'dsh', dshRuntime: 'official', wrapperCli: undefined }));
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, hasHistory: true });
    ds.session.cliId = 'dsh';
    ds.session.codexAppDispatchLedger = [{ dispatchId: 'old', turnId: 'turn-old', state: 'prepared', content: 'old' }];
    const standardReminder = tr('ai.followup.reminder', undefined, 'zh');
    const sendTail = tr('ai.whiteboard.block_tail_send', undefined, 'zh');
    const original = [
      `<botmux_reminder>${standardReminder}</botmux_reminder>`, '',
      '<whiteboard id="wb_dsh">', sendTail, '</whiteboard>', '',
      '<user_message>', 'LEGACY_TUI_PROVENANCE_DIRECT', '</user_message>',
    ].join('\n');

    forkWorker(ds, {
      content: original, isFollowUp: true,
      dshFollowUpDelivery: { runtime: 'tui', reminder: standardReminder, whiteboardTail: sendTail },
    }, { resume: true, turnId: 'turn-legacy-tui' });

    const sent = vi.mocked(worker.send).mock.calls.at(-1)?.[0];
    expect(sent.content).toContain(`<botmux_reminder>${standardReminder}</botmux_reminder>`);
    expect(sent.content).toContain(sendTail);
    expect(sent.content).not.toContain(tr('ai.followup.reminder_runner_auto', undefined, 'zh'));
  });

  it('preserves dsh delivery provenance behind a real protected-DNS pending queue', async () => {
    standaloneBinaryMock.mockReturnValue(true);
    collectProtectedHttpEgressPoliciesMock.mockReturnValue([{
      pluginId: 'fixture-plugin', capabilityId: 'fixture.actor-write',
      policy: {
        id: 'fixture.write.v1',
        targets: [{ scheme: 'https' as const, host: 'fixture.internal.example', port: 443,
          denyRoutes: [{ methods: ['POST'], path: '/v1/items/update' }] }],
      },
      policyDigest: 'd'.repeat(64),
    }]);
    let finishLookup!: (addresses: string[][]) => void;
    resolveProtectedHttpEgressTargetsMock.mockReturnValue(new Promise(resolve => { finishLookup = resolve; }));
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'dsh', dshRuntime: 'tui', wrapperCli: undefined }));
    const ds = makeDs({ hasHistory: true });
    ds.session.cliId = 'dsh';
    forkWorker(ds, 'DSH_DNS_OPENING', { turnId: 'om_dsh_dns_open' });
    const reminder = 'RETIRED_DNS_TUI BOTMUX_NOTHING_TO_SEND';
    const input = {
      content: `<botmux_reminder>${reminder}</botmux_reminder>\n\n<user_message>\nDNS_TAIL\n</user_message>`,
      isFollowUp: true as const,
      dshFollowUpDelivery: { runtime: 'tui' as const, reminder },
    };
    const admissions: string[] = [];
    forkWorker(ds, input, { resume: true, turnId: 'om_dsh_dns_tail' }, {
      onAdmission: admission => admissions.push(admission),
    });

    const queued = ds.session.queuedActivationTail?.find(entry => entry.turnId === 'om_dsh_dns_tail');
    expect(queued?.cliInput.dshFollowUpDelivery).toEqual(input.dshFollowUpDelivery);
    finishLookup([['10.20.30.41']]);
    await vi.waitFor(() => expect(forkMock).toHaveBeenCalledTimes(1));
    const worker = forkMock.mock.results[0]!.value;
    worker.emit('message', { type: 'worker_ipc_ready' });
    await vi.waitFor(() => expect(admissions).toContain('accepted'));
  });

  it('preserves non-dsh declaration compensation on protected double-fork tails', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex' }));
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, initialStartPending: true });
    Object.assign(ds.session, {
      cliId: 'codex', queuedActivationPending: true, queuedActivationToken: 'opening-token',
      queuedActivationInput: { content: 'OPENING_N' }, queuedActivationTurnId: 'turn-opening',
    });
    const original = '<user_message>\nCODEX_DOUBLE_FORK_DECLARATIONS\n</user_message>';

    forkWorker(ds, { content: original, isFollowUp: true }, { resume: true, turnId: 'turn-codex-follower' });

    const staged = ds.session.queuedActivationTail?.[0]?.cliInput.content;
    expect(forkMock).not.toHaveBeenCalled();
    expect(staged).toContain(`<session_id>${ds.session.sessionId}</session_id>`);
    expect(staged).toContain('<botmux_formatting>');
    expect(staged).toContain(original);
  });

  it('rejects a gated non-Codex double-fork when exact-tail persistence fails', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'claude-code' }));
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, initialStartPending: true });
    Object.assign(ds.session, {
      cliId: 'claude-code',
      queuedActivationPending: true,
      queuedActivationToken: 'opening-token',
      queuedActivationInput: { content: 'OPENING_N' },
      queuedActivationTurnId: 'turn-opening',
    });
    vi.mocked(sessionStore.updateSession).mockImplementationOnce(() => {
      throw new Error('tail store unavailable');
    });

    expect(() => forkWorker(ds, 'FOLLOWER_MUST_NOT_SEND', { turnId: 'turn-follower' }))
      .toThrow('tail store unavailable');

    expect(forkMock).not.toHaveBeenCalled();
    expect(worker.send).not.toHaveBeenCalled();
    expect(worker.kill).not.toHaveBeenCalled();
    expect(ds.session.queuedActivationTail).toBeUndefined();
    expect(ds.session.queuedActivationPending).toBe(true);
  });

  it('rolls back an exact tail promotion when its single durable write fails', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'claude-code' }));
    const ds = makeDs({ hasHistory: true, initialStartPending: true });
    ds.session.cliId = 'claude-code';
    ds.session.queuedActivationTail = [{
      id: 'tail-promote-1',
      order: 1,
      userPrompt: 'PROMOTE_ME',
      cliInput: { content: 'PROMOTE_ME' },
      turnId: 'turn-promote',
      dispatchAttempt: 4,
    }];
    ds.session.queuedActivationTailNextOrder = 1;
    vi.mocked(sessionStore.updateSession).mockImplementationOnce(() => {
      throw new Error('promotion store unavailable');
    });

    expect(promoteQueuedActivationTail(ds, { send: false })).toBe(false);

    expect(ds.session.queuedActivationPending).toBeUndefined();
    expect(ds.session.queuedActivationToken).toBeUndefined();
    expect(ds.session.queuedActivationInput).toBeUndefined();
    expect(ds.session.queuedActivationTail).toEqual([expect.objectContaining({
      id: 'tail-promote-1',
      turnId: 'turn-promote',
      dispatchAttempt: 4,
      cliInput: { content: 'PROMOTE_ME' },
    })]);
    expect(ds.pendingPrompt).toBeUndefined();
  });

  // ── Central quarantine guard (resolveQuarantinedForkPlan inside forkWorker) ──
  // These drive the REAL forkWorker + REAL promoteQueuedActivationTail (only the
  // child fork + session store are faked), so they cover the actual wiring codex
  // asked for: restore-time quarantine → next real fork boundary. A helper-only
  // unit test could not catch the P2-A/P2-B defects (wrong fork target / missed
  // entry point) because those live in how forkWorker applies the plan.
  describe('quarantined tail-only owner recovery at the fork boundary', () => {
    function quarantinedDs(cliId: 'codex-app' | 'claude-code'): DaemonSession {
      const ds = makeDs({
        hasHistory: true,
        initialStartPending: true,
        quarantinedActivationTailPromotion: true,
      });
      ds.session.cliId = cliId;
      // The old head that failed to promote at restore, still parked in the tail.
      ds.session.queuedActivationTail = [{
        id: 'tail-head',
        order: 1,
        userPrompt: 'OLD_HEAD',
        cliInput: { content: 'OLD_HEAD' },
        turnId: 'turn-old-head',
        dispatchAttempt: 7,
      }];
      ds.session.queuedActivationTailNextOrder = 1;
      return ds;
    }

    it('REFUSES a non-empty fork while quarantined (returns false, no fork, no promotion, no overtaking)', () => {
      vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app' }));
      const ds = quarantinedDs('codex-app');

      const forked = forkWorker(ds, 'BRAND_NEW_TURN', { turnId: 'turn-new' });

      expect(forked).toBe(false);
      // No worker started — the caller must treat the session as still worker-less.
      expect(forkMock).not.toHaveBeenCalled();
      // Promotion NOT attempted (a non-empty prompt could overtake the old head;
      // the guard bails before touching promotion).
      expect(ds.session.queuedActivationPending).toBeUndefined();
      // Still quarantined; the old head is untouched at the front of the tail.
      expect(ds.quarantinedActivationTailPromotion).toBe(true);
      expect(ds.session.queuedActivationTail?.[0]?.turnId).toBe('turn-old-head');
    });

    it('retry FAILS → refuses the blank fork, keeps worker:null + gate + quarantine (never a live worker beside an unpromoted tail)', () => {
      vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app' }));
      const ds = quarantinedDs('codex-app');
      // Promotion's single durable write still fails transiently.
      vi.mocked(sessionStore.updateSession).mockImplementationOnce(() => {
        throw new Error('promotion store still unavailable');
      });

      const forked = forkWorker(ds, '', true);

      expect(forked).toBe(false);
      expect(forkMock).not.toHaveBeenCalled();
      // Gate stays held and the session stays quarantined for a later boundary.
      expect(ds.initialStartPending).toBe(true);
      expect(ds.quarantinedActivationTailPromotion).toBe(true);
      // Old head not promoted, still parked exactly.
      expect(ds.session.queuedActivationPending).toBeUndefined();
      expect(ds.session.queuedActivationTail?.[0]?.turnId).toBe('turn-old-head');
    });

    it('retry SUCCEEDS (Codex App) → clears quarantine, forks a recovery worker for the PROMOTED OLD HEAD via the ledger', () => {
      vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app' }));
      const ds = quarantinedDs('codex-app');

      const forked = forkWorker(ds, '', true);

      expect(forked).toBe(true);
      // Promotion moved the old head into the tokened activation.
      expect(ds.session.queuedActivationPending).toBe(true);
      expect(ds.session.queuedActivationInput?.content).toBe('OLD_HEAD');
      expect(ds.session.queuedActivationTurnId).toBe('turn-old-head');
      // Quarantine cleared; a real worker was forked to recover it.
      expect(ds.quarantinedActivationTailPromotion).toBeUndefined();
      expect(forkMock).toHaveBeenCalledTimes(1);
      // Codex App recovers through its dispatch ledger, NOT the init prompt arg:
      // the promoted old head travels as the tokened queuedActivationInput (+ the
      // recovered ledger entry), so the worker is spawned with an EMPTY init
      // prompt — never a synthetic opening turn. (The head content is asserted via
      // queuedActivationInput above.)
      const worker = forkMock.mock.results.at(-1)!.value;
      const init = vi.mocked(worker.send).mock.calls[0][0];
      expect(init.type).toBe('init');
      expect(init.prompt).toBe('');
      expect(init.queuedActivationToken).toBeTruthy();
    });

    it('retry SUCCEEDS (non-Codex) → forks the exact queuedActivationInput as the recovery prompt (not an opening builder envelope)', () => {
      vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'claude-code' }));
      const ds = quarantinedDs('claude-code');

      const forked = forkWorker(ds, '', true);

      expect(forked).toBe(true);
      expect(ds.session.queuedActivationPending).toBe(true);
      expect(ds.session.queuedActivationInput?.content).toBe('OLD_HEAD');
      expect(ds.quarantinedActivationTailPromotion).toBeUndefined();
      expect(forkMock).toHaveBeenCalledTimes(1);
      // Non-Codex resubmits the exact recovered input as the worker prompt — a
      // plain 'OLD_HEAD', with no new-topic routing/<user_message> envelope wrapped
      // around it (which forkReservedInitialSession would have produced).
      const worker = forkMock.mock.results.at(-1)!.value;
      const init = vi.mocked(worker.send).mock.calls[0][0];
      expect(init.type).toBe('init');
      expect(init.prompt).toBe('OLD_HEAD');
      expect(init.prompt).not.toContain('<user_message>');
    });

    it('is a pure pass-through for a NON-quarantined session (no promotion side effects)', () => {
      vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app' }));
      const ds = quarantinedDs('codex-app');
      ds.quarantinedActivationTailPromotion = undefined; // not quarantined

      const forked = forkWorker(ds, '', true);

      expect(forked).toBe(true);
      // The old head is left exactly where it was — the guard did not promote it.
      expect(ds.session.queuedActivationPending).toBeUndefined();
      expect(ds.session.queuedActivationTail?.[0]?.turnId).toBe('turn-old-head');
    });
  });

  // `/cli <id>` 只在会话「尚未启动」时生效：它写一个 pending 的 cliLaunchSnapshot，既不动
  // session.cliId（此时仍为空）也不起 worker；首次 forkWorker 的 sessionAgentConfig 才把它
  // resolve 并把 session.cliId 盖成所选 CLI。所以「snapshot 与 session.cliId 不一致」的窗口只有
  // 一个：pending 且尚未首次 fork。该窗口里的 admission / 记账判定必须按 snapshot 所选 CLI，
  // 而不是 bot 默认 CLI——否则和 forkWorker（resolve 之后才判定）对同一会话给出相反结论。
  describe('/cli-selected CLI before the first fork (pending cliLaunchSnapshot)', () => {
    function snapshotFor(cliId: string, state: 'pending' | 'resolved' = 'pending') {
      return {
        version: 1,
        state,
        entryId: cliId,
        cliId,
        cliRuntime: null,
        cliPathOverride: null,
        wrapperCli: null,
        cliLaunchMode: null,
        model: null,
        reasoningEffort: null,
        modelBackendVariant: null,
        launchShell: null,
        startupCommands: [],
      } as any;
    }

    /** 尚未首次 fork 的 /cli 会话：snapshot pending、session.cliId 为空。 */
    function preForkSelectedDs(selected: string): DaemonSession {
      const ds = makeDs();
      ds.session.cliLaunchSnapshot = snapshotFor(selected);
      expect(ds.session.cliId).toBeUndefined();
      return ds;
    }

    function withTail(ds: DaemonSession): DaemonSession {
      ds.session.queuedActivationTail = [{
        id: 'tail-follow',
        order: 1,
        userPrompt: 'FOLLOW',
        cliInput: { content: 'FOLLOW' },
        turnId: 'turn-follow',
      }];
      ds.session.queuedActivationTailNextOrder = 1;
      return ds;
    }

    it('clean-input gate follows the selected Codex App even when the bot default is another CLI', () => {
      vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'claude-code', codexAppCleanInput: true }));
      const ds = preForkSelectedDs('codex-app');

      expect(codexAppCleanInputAcceptedForSession(ds)).toBe(true);
      // follower 的 arrival-time 冻结决定也走同一判定（reserve → admit 把它固化进 durable tail）。
      expect(reserveQueuedActivationTailAdmission(ds).codexAppInputAccepted).toBe(true);
    });

    it('clean-input gate follows a selected Codex RPC transport without requiring Codex App clean-input', () => {
      vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'claude-code', codexRpcInput: true }));
      const ds = preForkSelectedDs('codex');
      expect(codexAppCleanInputAcceptedForSession(ds)).toBe(true);
      expect(reserveQueuedActivationTailAdmission(ds).codexAppInputAccepted).toBe(true);

      ds.initConfig = { codexRpcInput: false } as any;
      expect(codexAppCleanInputAcceptedForSession(ds)).toBe(false);
    });

    it('clean-input gate rejects a selected non-Codex-App CLI even when the bot default is codex-app', () => {
      vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app', codexAppCleanInput: true }));
      const ds = preForkSelectedDs('claude-code');

      expect(codexAppCleanInputAcceptedForSession(ds)).toBe(false);
      expect(reserveQueuedActivationTailAdmission(ds).codexAppInputAccepted).toBe(false);
    });

    it('agrees with the post-fork judgement: resolved snapshot (session.cliId stamped) gives the same answer', () => {
      vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'claude-code', codexAppCleanInput: true }));
      const ds = preForkSelectedDs('codex-app');
      const pending = codexAppCleanInputAcceptedForSession(ds);

      // 首次 fork 之后：snapshot resolved，session.cliId 被盖成所选 CLI。
      ds.session.cliLaunchSnapshot!.state = 'resolved';
      ds.session.cliId = 'codex-app';
      ds.session.agentFrozen = true;

      expect(codexAppCleanInputAcceptedForSession(ds)).toBe(pending);
      expect(pending).toBe(true);
    });

    it('promoting a tail head before the first fork opens a Codex App ledger entry for a selected Codex App', () => {
      vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'claude-code' }));
      const ds = withTail(preForkSelectedDs('codex-app'));

      expect(promoteQueuedActivationTail(ds, { send: false })).toBe(true);

      expect(ds.session.codexAppDispatchLedger).toHaveLength(1);
      expect(ds.session.codexAppDispatchLedger?.[0]).toEqual(expect.objectContaining({
        turnId: 'turn-follow',
        queuedActivationToken: ds.session.queuedActivationToken,
      }));
    });

    it('promoting a tail head before the first fork never opens a Codex App ledger entry for a selected non-Codex-App CLI', () => {
      vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app' }));
      const ds = withTail(preForkSelectedDs('claude-code'));

      expect(promoteQueuedActivationTail(ds, { send: false })).toBe(true);

      expect(ds.session.queuedActivationPending).toBe(true);
      expect(ds.session.codexAppDispatchLedger ?? []).toHaveLength(0);
    });

    it('quarantined-tail recovery decides ledger-vs-resubmit by the selected CLI, in step with the promote it just ran', () => {
      // 选了 Codex App、bot 默认不是：promote 开了 ledger entry，恢复 fork 就必须走 ledger（空 prompt），
      // 不能再按 bot 默认 CLI 重提交 queuedActivationInput（同一 turn 会被投递两次）。
      vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'claude-code' }));
      const codexAppSelected = withTail(preForkSelectedDs('codex-app'));
      codexAppSelected.quarantinedActivationTailPromotion = true;
      const viaLedger = resolveQuarantinedForkPlan(codexAppSelected, '', true);
      expect(viaLedger.fork).toBe(true);
      expect(viaLedger.promptInput).toBe('');
      expect(codexAppSelected.session.codexAppDispatchLedger).toHaveLength(1);

      // 反过来：bot 默认是 codex-app、会话选了别的 CLI：不能走 ledger，必须原样重提交。
      vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app' }));
      const otherSelected = withTail(preForkSelectedDs('claude-code'));
      otherSelected.quarantinedActivationTailPromotion = true;
      const resubmit = resolveQuarantinedForkPlan(otherSelected, '', true);
      expect(resubmit.fork).toBe(true);
      expect((resubmit.promptInput as { content: string }).content).toBe('FOLLOW');
      expect(otherSelected.session.codexAppDispatchLedger ?? []).toHaveLength(0);
    });

    it('sessions without a snapshot keep the session.cliId ?? bot.cliId judgement (unchanged)', () => {
      vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app', codexAppCleanInput: true }));
      // 没冻结过 cliId：回落 bot。
      expect(codexAppCleanInputAcceptedForSession(makeDs())).toBe(true);
      // 已冻结成别的 CLI：不被 bot 后来改成 codex-app 带偏。
      const frozen = makeDs();
      frozen.session.cliId = 'claude-code';
      expect(codexAppCleanInputAcceptedForSession(frozen)).toBe(false);
      // adopt 会话永不接受 clean sidecar。
      const adopted = makeDs({ adoptedFrom: { cliId: 'codex-app' } } as any);
      expect(codexAppCleanInputAcceptedForSession(adopted)).toBe(false);
    });
  });

  it('promotes the admitted clean sidecar exactly even after the live config gate flips off', () => {
    let cleanInputEnabled = true;
    vi.mocked(getBot).mockImplementation(() => defaultBot({
      cliId: 'codex-app',
      codexAppCleanInput: cleanInputEnabled,
    }));
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, initialStartPending: true, hasHistory: true });
    Object.assign(ds.session, {
      cliId: 'codex-app',
      queuedActivationPending: true,
      queuedActivationToken: 'opening-token',
      queuedActivationInput: { content: 'OPENING_N' },
      queuedActivationTurnId: 'turn-opening',
    });
    const admittedSidecar = {
      text: 'FOLLOWER_CLEAN_N1',
      additionalContext: {
        hidden: { kind: 'application' as const, value: '<hidden>exact</hidden>' },
      },
    };

    expect(sendWorkerInput(ds, {
      content: '<user_message>FOLLOWER_LEGACY_N1</user_message>',
      codexAppInput: admittedSidecar,
    }, 'turn-follower', { dispatchAttempt: 5 })).toBe(true);
    expect(worker.send).not.toHaveBeenCalled();
    expect(ds.session.queuedActivationTail?.[0]?.cliInput.codexAppInput).toEqual({
      ...admittedSidecar,
      clientUserMessageId: 'turn-follower',
    });

    // Model the opening ACK, then flip the immediate setting before N+1 is
    // promoted. The persisted entry—not current config—is authoritative.
    Object.assign(ds.session, {
      queuedActivationPending: undefined,
      queuedActivationToken: undefined,
      queuedActivationInput: undefined,
      queuedActivationTurnId: undefined,
      queuedActivationDispatchAttempt: undefined,
      queuedActivationResume: undefined,
    });
    cleanInputEnabled = false;

    expect(promoteQueuedActivationTail(ds)).toBe(true);

    const exactSidecar = {
      ...admittedSidecar,
      clientUserMessageId: 'turn-follower',
    };
    expect(ds.session.queuedActivationInput?.codexAppInput).toEqual(exactSidecar);
    expect(ds.session.codexAppDispatchLedger?.at(-1)?.codexAppInput).toEqual(exactSidecar);
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'message',
      turnId: 'turn-follower',
      dispatchAttempt: 5,
      codexAppInput: exactSidecar,
      queuedActivationToken: expect.any(String),
    }));
  });

  it('derives Qoder images from attachments before staging an attachments-only retry into the activation tail', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'qodercli' }));
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, initialStartPending: true, hasHistory: true });
    Object.assign(ds.session, {
      cliId: 'qodercli',
      queuedActivationPending: true,
      queuedActivationToken: 'opening-token-qoder',
      queuedActivationInput: { content: 'OPENING_Q' },
      queuedActivationTurnId: 'turn-opening-q',
    });
    const image = { type: 'image' as const, path: '/tmp/attach-only.png', name: 'attach-only.png', resourceKey: 'k' };

    // An attachments-only retry (the shape retry_last_task//retry now send)
    // must derive localImages at staging time so the durable tail keeps them.
    expect(sendWorkerInput(ds, {
      content: 'attachments only',
      attachments: [image],
    }, 'turn-qoder-tail')).toBe(true);
    expect(worker.send).not.toHaveBeenCalled();
    expect(ds.session.queuedActivationTail?.[0]?.cliInput.localImages).toEqual(['/tmp/attach-only.png']);

    // Promote after the opening ACK: the promoted worker IPC must carry the path.
    Object.assign(ds.session, {
      queuedActivationPending: undefined,
      queuedActivationToken: undefined,
      queuedActivationInput: undefined,
      queuedActivationTurnId: undefined,
      queuedActivationDispatchAttempt: undefined,
      queuedActivationResume: undefined,
    });
    expect(promoteQueuedActivationTail(ds)).toBe(true);
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'message',
      turnId: 'turn-qoder-tail',
      localImages: ['/tmp/attach-only.png'],
    }));
  });

  it('retries the exact pre-init activation sidecar after the live gate flips off', () => {
    let cleanInputEnabled = true;
    vi.mocked(getBot).mockImplementation(() => defaultBot({
      cliId: 'codex-app',
      codexAppCleanInput: cleanInputEnabled,
    }));
    const ds = makeDs();
    Object.assign(ds.session, {
      cliId: 'codex-app',
      queued: true,
      queuedPrompt: '<user_message>OPENING_LEGACY</user_message>',
      queuedCodexAppText: 'OPENING_CLEAN',
    });
    const exactSidecar = {
      text: 'OPENING_CLEAN',
      additionalContext: {
        hidden: { kind: 'application' as const, value: '<hidden>retry-exact</hidden>' },
      },
      clientUserMessageId: 'turn-exact-retry',
    };
    const failingWorker = makeFakeWorker();
    failingWorker.send = vi.fn(() => {
      throw new Error('init IPC rejected before acceptance');
    });
    forkMock.mockReturnValueOnce(failingWorker);

    expect(() => forkWorker(ds, {
      content: '<user_message>OPENING_LEGACY</user_message>',
      codexAppInput: {
        text: exactSidecar.text,
        additionalContext: exactSidecar.additionalContext,
      },
    }, { turnId: 'turn-exact-retry', dispatchAttempt: 7 }))
      .toThrow('init IPC rejected before acceptance');

    expect(ds.session.queued).toBe(true);
    expect(ds.session.queuedActivationInput?.codexAppInput).toEqual(exactSidecar);
    expect(ds.session.codexAppDispatchLedger).toEqual([]);

    cleanInputEnabled = false;
    const retained = ds.session.queuedActivationInput!;
    forkWorker(ds, retained, {
      turnId: ds.session.queuedActivationTurnId,
      dispatchAttempt: ds.session.queuedActivationDispatchAttempt,
    });

    const retryWorker = forkMock.mock.results.at(-1)!.value;
    const retryInit = vi.mocked(retryWorker.send).mock.calls[0]![0];
    expect(retryInit.promptCodexAppInput).toEqual(exactSidecar);
    expect(ds.session.queuedActivationInput?.codexAppInput).toEqual(exactSidecar);
    expect(ds.session.codexAppDispatchLedger?.at(-1)?.codexAppInput).toEqual(exactSidecar);
  });

  it('rolls back only the new double-fork acceptance when existing-worker IPC fails', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app' }));
    const worker = makeFakeWorker();
    worker.send = vi.fn(() => { throw new Error('ipc failed'); });
    const ds = makeDs({ worker });
    ds.session.cliId = 'codex-app';
    const oldEntry = { dispatchId: 'old', turnId: 'turn-old', state: 'accepted' as const, content: 'old' };
    ds.session.codexAppDispatchLedger = [oldEntry];

    forkWorker(ds, 'next', { turnId: 'turn-next' });

    expect(forkMock).not.toHaveBeenCalled();
    expect(worker.kill).not.toHaveBeenCalled();
    expect(ds.worker).toBe(worker);
    expect(ds.session.codexAppDispatchLedger).toEqual([oldEntry]);
  });

  it('persists queued dequeue and Codex App acceptance until the exact submission ACK', async () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app' }));
    const oldEntry = {
      dispatchId: 'dispatch-existing',
      turnId: 'turn-existing',
      state: 'accepted' as const,
      content: 'existing FIFO item',
    };
    const ds = makeDs();
    Object.assign(ds.session, {
      cliId: 'codex-app',
      queued: true,
      queuedPrompt: 'queued opening',
      queuedCodexAppText: 'queued clean input',
      queuedCodexAppMessageContext: 'queued context',
      codexAppDispatchLedger: [oldEntry],
    });
    const persisted: Array<DaemonSession['session']> = [];
    vi.mocked(sessionStore.updateSession).mockImplementation(session => {
      persisted.push(structuredClone(session));
    });

    forkWorker(ds, 'queued opening', { turnId: 'turn-queued' });

    const firstDequeued = persisted.find(snapshot => snapshot.queued === false);
    expect(firstDequeued).toMatchObject({
      queued: false,
      queuedActivationPending: true,
      queuedActivationToken: expect.any(String),
      queuedActivationInput: { content: 'queued opening' },
      queuedActivationTurnId: 'turn-queued',
      queuedPrompt: 'queued opening',
      queuedCodexAppText: 'queued clean input',
      queuedCodexAppMessageContext: 'queued context',
      codexAppDispatchLedger: [
        oldEntry,
        expect.objectContaining({
          turnId: 'turn-queued',
          state: 'accepted',
          queuedActivationToken: expect.any(String),
        }),
      ],
    });
    expect(persisted).not.toContainEqual(expect.objectContaining({
      queued: false,
      codexAppDispatchLedger: [oldEntry],
    }));
    expect(ds.session).toMatchObject({
      queued: false,
      queuedActivationPending: true,
      queuedActivationToken: expect.any(String),
      queuedActivationInput: { content: 'queued opening' },
      queuedPrompt: 'queued opening',
      codexAppDispatchLedger: [
        oldEntry,
        expect.objectContaining({ turnId: 'turn-queued', state: 'accepted' }),
      ],
    });
    const worker = forkMock.mock.results.at(-1)!.value;
    const init = vi.mocked(worker.send).mock.calls[0]![0];
    expect(init.queuedActivationToken).toBe(ds.session.queuedActivationToken);
    worker.emit('message', {
      type: 'queued_activation_submitted',
      sessionId: ds.session.sessionId,
      activationToken: init.queuedActivationToken,
    });
    await vi.waitFor(() => expect(ds.session.queuedActivationPending).toBeUndefined());
    expect(ds.session.queuedActivationPending).toBeUndefined();
    expect(ds.session.queuedPrompt).toBeUndefined();
    expect(ds.session.queuedActivationInput).toBeUndefined();
  });

  it('recovers a post-init crash journal through the accepted Codex FIFO until its ACK', async () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app' }));
    const accepted = {
      dispatchId: 'dispatch-accepted-before-crash',
      turnId: 'turn-queued',
      state: 'accepted' as const,
      content: 'queued opening',
    };
    const ds = makeDs();
    Object.assign(ds.session, {
      cliId: 'codex-app',
      queued: false,
      queuedActivationPending: true,
      queuedPrompt: 'queued opening',
      queuedCodexAppText: 'queued clean input',
      queuedCodexAppMessageContext: 'queued context',
      codexAppDispatchLedger: [accepted],
    });
    const persisted: Array<DaemonSession['session']> = [];
    vi.mocked(sessionStore.updateSession).mockImplementation(session => {
      persisted.push(structuredClone(session));
    });

    forkWorker(ds, '', true);

    const worker = forkMock.mock.results.at(-1)!.value;
    const init = vi.mocked(worker.send).mock.calls[0][0];
    expect(init).toMatchObject({
      prompt: '',
      resume: true,
      queuedActivationToken: expect.any(String),
      codexAppRecoveredDispatches: [expect.objectContaining({
        ...accepted,
        queuedActivationToken: expect.any(String),
      })],
    });
    expect(init).not.toHaveProperty('codexAppDispatchId');
    expect(ds.session.codexAppDispatchLedger).toEqual([accepted]);
    expect(ds.session.queued).toBe(false);
    expect(ds.session.queuedActivationPending).toBe(true);
    expect(ds.session.queuedPrompt).toBe('queued opening');
    worker.emit('message', {
      type: 'queued_activation_submitted',
      sessionId: ds.session.sessionId,
      activationToken: init.queuedActivationToken,
    });
    await vi.waitFor(() => expect(ds.session.queuedActivationPending).toBeUndefined());
    expect(ds.session.queuedActivationPending).toBeUndefined();
    expect(ds.session.queuedPrompt).toBeUndefined();
    expect(persisted).toContainEqual(expect.objectContaining({
      queued: false,
      queuedActivationPending: undefined,
      queuedPrompt: undefined,
      codexAppDispatchLedger: [accepted],
    }));
  });

  it('durably restores a queued payload and preserves the prior FIFO when child fork throws', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({
      cliId: 'codex-app',
      codexAppCleanInput: true,
    }));
    const oldEntry = {
      dispatchId: 'dispatch-existing',
      turnId: 'turn-existing',
      state: 'accepted' as const,
      content: 'existing FIFO item',
    };
    const ds = makeDs();
    Object.assign(ds.session, {
      cliId: 'codex-app',
      queued: true,
      queuedPrompt: '<queued>wrapped opening</queued>',
      queuedCodexAppText: 'clean opening',
      queuedCodexAppMessageContext: '<context>queued</context>',
      codexAppDispatchLedger: [oldEntry],
    });
    const persisted: Array<DaemonSession['session']> = [];
    vi.mocked(sessionStore.updateSession).mockImplementation(session => {
      persisted.push(structuredClone(session));
    });
    forkMock.mockImplementationOnce(() => { throw new Error('synchronous fork failed'); });

    expect(() => forkWorker(ds, {
      content: '<queued>wrapped opening</queued>',
      codexAppInput: { text: 'clean opening' },
    }, { turnId: 'turn-queued' })).toThrow('synchronous fork failed');

    expect(ds.worker).toBeNull();
    expect(ds.session).toMatchObject({
      queued: true,
      queuedPrompt: '<queued>wrapped opening</queued>',
      queuedCodexAppText: 'clean opening',
      queuedCodexAppMessageContext: '<context>queued</context>',
    });
    expect(ds.session.codexAppDispatchLedger).toEqual([oldEntry]);
    expect(persisted.at(-1)).toMatchObject({
      queued: true,
      queuedPrompt: '<queued>wrapped opening</queued>',
      queuedCodexAppText: 'clean opening',
      queuedCodexAppMessageContext: '<context>queued</context>',
      codexAppDispatchLedger: [oldEntry],
    });
  });

  it('fences the child and atomically restores queued/FIFO state when init IPC throws', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app' }));
    const oldEntry = {
      dispatchId: 'dispatch-existing',
      turnId: 'turn-existing',
      state: 'prepared' as const,
      content: 'existing FIFO item',
    };
    const ds = makeDs();
    Object.assign(ds.session, {
      cliId: 'codex-app',
      queued: true,
      queuedPrompt: 'queued opening',
      queuedCodexAppText: 'queued clean input',
      queuedCodexAppMessageContext: 'queued context',
      codexAppDispatchLedger: [oldEntry],
    });
    const persisted: Array<DaemonSession['session']> = [];
    vi.mocked(sessionStore.updateSession).mockImplementation(session => {
      persisted.push(structuredClone(session));
    });
    const worker = makeFakeWorker();
    worker.send = vi.fn(() => { throw new Error('synchronous init IPC failed'); });
    forkMock.mockReturnValueOnce(worker);

    expect(() => forkWorker(ds, 'queued opening', { turnId: 'turn-queued' }))
      .toThrow('synchronous init IPC failed');

    expect(worker.kill).toHaveBeenCalledOnce();
    expect(ds.worker).toBeNull();
    expect(ds.session).toMatchObject({
      queued: true,
      queuedPrompt: 'queued opening',
      queuedCodexAppText: 'queued clean input',
      queuedCodexAppMessageContext: 'queued context',
    });
    expect(ds.session.codexAppDispatchLedger).toEqual([oldEntry]);
    expect(persisted.at(-1)).toMatchObject({
      queued: true,
      queuedPrompt: 'queued opening',
      codexAppDispatchLedger: [oldEntry],
    });
  });

  it('retains the exact Codex activation journal after init IPC until submission is proved', async () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app' }));
    const ds = makeDs();
    Object.assign(ds.session, {
      cliId: 'codex-app',
      queued: true,
      queuedPrompt: 'queued opening',
      queuedCodexAppText: 'queued clean input',
      codexAppDispatchLedger: [],
    });

    forkWorker(ds, 'queued opening', { turnId: 'turn-queued' });
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('error', new Error('async spawn error after send returned'));
    await Promise.resolve();

    expect(ds.session.queued).toBe(false);
    expect(ds.session.queuedActivationPending).toBe(true);
    expect(ds.session.queuedActivationToken).toEqual(expect.any(String));
    expect(ds.session.queuedActivationInput).toEqual({ content: 'queued opening' });
    expect(ds.session.queuedPrompt).toBe('queued opening');
    expect(ds.session.codexAppDispatchLedger).toEqual([
      expect.objectContaining({ turnId: 'turn-queued', state: 'accepted' }),
    ]);
    expect(ds.worker).toBeNull();
    expect(ds.initialStartPending).toBe(false);
    expect(worker.kill).toHaveBeenCalledOnce();
  });

  it.each(['error', 'exit'] as const)(
    'retains the exact non-Codex activation journal when its worker emits %s before ACK',
    async event => {
      const ds = makeDs();
      Object.assign(ds.session, {
        cliId: 'codex',
        queued: true,
        queuedPrompt: 'BACKLOG_AND_TRIGGER_REPLY',
      });

      forkWorker(ds, { content: 'BACKLOG_AND_TRIGGER_REPLY' }, {
        turnId: 'turn-trigger-reply',
        dispatchAttempt: 3,
      });
      const worker = forkMock.mock.results.at(-1)!.value;
      if (event === 'error') worker.emit('error', new Error('pre-ACK worker error'));
      else worker.emit('exit', 1, null);
      await Promise.resolve();

      expect(ds.worker).toBeNull();
      expect(ds.initialStartPending).toBe(false);
      expect(ds.session).toMatchObject({
        queued: false,
        queuedPrompt: 'BACKLOG_AND_TRIGGER_REPLY',
        queuedActivationPending: true,
        queuedActivationToken: expect.any(String),
        queuedActivationInput: { content: 'BACKLOG_AND_TRIGGER_REPLY' },
        queuedActivationTurnId: 'turn-trigger-reply',
        queuedActivationDispatchAttempt: 3,
        queuedActivationResume: false,
      });
      expect(vi.mocked(sessionStore.updateSession).mock.calls.map(call => call[0]))
        .toContainEqual(expect.objectContaining({
          queued: false,
          queuedActivationPending: true,
          queuedActivationInput: { content: 'BACKLOG_AND_TRIGGER_REPLY' },
        }));
    },
  );

  it('keeps the worker authoritative and restores its journal when ACK persistence fails', async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      const ds = makeDs();
      Object.assign(ds.session, {
        queued: true,
        queuedPrompt: 'queued opening',
      });
      forkWorker(ds, 'queued opening', { turnId: 'turn-queued' });
      const worker = forkMock.mock.results.at(-1)!.value;
      const init = vi.mocked(worker.send).mock.calls[0]![0];
      vi.mocked(sessionStore.updateSession).mockImplementationOnce(() => {
        throw new Error('ACK journal write failed');
      });

      worker.emit('message', {
        type: 'queued_activation_submitted',
        sessionId: ds.session.sessionId,
        activationToken: init.queuedActivationToken,
      });
      await Promise.resolve();

      expect(ds.worker).toBe(worker);
      expect(worker.kill).not.toHaveBeenCalled();
      expect(ds.hasHistory).toBe(false);
      expect(ds.initialStartPending).toBe(true);
      expect(ds.session).toMatchObject({
        queued: false,
        queuedActivationPending: true,
        queuedActivationToken: init.queuedActivationToken,
        queuedActivationInput: { content: 'queued opening' },
        queuedPrompt: 'queued opening',
      });

      await vi.advanceTimersByTimeAsync(100);
      expect(ds.hasHistory).toBe(true);
      expect(ds.initialStartPending).toBe(false);
      expect(ds.session.queuedActivationPending).toBeUndefined();
      expect(ds.session.queuedActivationToken).toBeUndefined();
      expect(ds.session.queuedActivationInput).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('never reports retryable activation failure after init IPC accepted the worker', () => {
    const enforceLiveSessionCap = vi.fn(() => {
      throw new Error('post-send cap projection failed');
    });
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
      enforceLiveSessionCap,
    });
    vi.mocked(sessionStore.updateSessionPid).mockImplementationOnce(() => {
      throw new Error('post-send pid persistence failed');
    });
    vi.mocked(dashboardEventBus.publish).mockImplementationOnce(() => {
      throw new Error('post-send dashboard projection failed');
    });
    const ds = makeDs();
    Object.assign(ds.session, {
      queued: true,
      queuedPrompt: 'queued opening',
    });

    expect(() => forkWorker(ds, 'queued opening', { turnId: 'turn-queued' }))
      .not.toThrow();
    expect(ds.worker).toBe(forkMock.mock.results.at(-1)!.value);
    expect(ds.session).toMatchObject({
      queued: false,
      queuedActivationPending: true,
      queuedActivationInput: { content: 'queued opening' },
    });
    expect(enforceLiveSessionCap).toHaveBeenCalledOnce();
  });

  it('retries only an unaccepted ACK follow-up with exponential backoff capped at five seconds', async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      const callTimes: number[] = [];
      const release = vi.fn((session: DaemonSession) => {
        callTimes.push(Date.now());
        if (callTimes.length < 9) return false;
        session.initialStartPending = false;
        return true;
      });
      initWorkerPool({
        sessionReply: vi.fn(async () => 'om_reply'),
        getSessionWorkingDir: () => REPO,
        getActiveCount: () => 1,
        closeSession: vi.fn(),
        onQueuedActivationSubmitted: release,
      });
      const ds = makeDs();
      Object.assign(ds.session, {
        queued: true,
        queuedPrompt: 'queued opening',
      });

      forkWorker(ds, 'queued opening', { turnId: 'turn-queued' });
      const worker = forkMock.mock.results.at(-1)!.value;
      const init = vi.mocked(worker.send).mock.calls[0]![0];
      worker.emit('message', {
        type: 'queued_activation_submitted',
        sessionId: ds.session.sessionId,
        activationToken: init.queuedActivationToken,
      });
      await vi.advanceTimersByTimeAsync(0);
      for (let i = 0; i < 8; i++) await vi.runOnlyPendingTimersAsync();

      expect(release).toHaveBeenCalledTimes(9);
      expect(callTimes.slice(1).map((time, i) => time - callTimes[i]!))
        .toEqual([100, 200, 400, 800, 1_600, 3_200, 5_000, 5_000]);
      expect(ds.initialStartPending).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['accepted', 'prepared'] as const)(
    'does not restore crashed %s N beside hub replay N+1 after exact backing-missing retirement',
    state => {
      vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app' }));
      const ds = makeDs();
      ds.session.cliId = 'codex-app';
      ds.session.codexAppDispatchLedger = [{
        dispatchId: 'old-dispatch', turnId: 'delivery', dispatchAttempt: 1,
        state, content: 'old N',
      }];
      const retired = retireCodexAppDispatchAfterBackingMissing(
        ds.session.codexAppDispatchLedger,
        'delivery',
        1,
      );
      expect(retired.ok).toBe(true);
      if (!retired.ok) return;
      ds.session.codexAppDispatchLedger = retired.ledger;
      sessionStore.updateSession(ds.session);

      forkWorker(ds, 'hub replay N+1', {
        resume: true,
        turnId: 'delivery',
        dispatchAttempt: 2,
      });

      const worker = forkMock.mock.results.at(-1)!.value;
      const init = vi.mocked(worker.send).mock.calls[0][0];
      expect(init.codexAppRecoveredDispatches).toBeUndefined();
      expect(init).toEqual(expect.objectContaining({
        turnId: 'delivery',
        dispatchAttempt: 2,
        codexAppDispatchId: expect.not.stringMatching(/^old-dispatch$/),
      }));
      expect(ds.session.codexAppDispatchLedger).toEqual([
        expect.objectContaining({
          turnId: 'delivery', dispatchAttempt: 2, state: 'accepted',
        }),
      ]);
    },
  );

  it('starts an old queued activation without a sidecar and a modern one with exactly one', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app', codexAppCleanInput: true }));
    const oldPayload = applyQueuedCodexAppLegacyFallback({
      content: '<user_message>QUEUED_OLD\n\nCURRENT_OLD</user_message>',
      codexAppInput: { text: 'CURRENT_OLD' },
    }, { queued: true, queuedText: undefined });
    forkWorker(makeDs(), oldPayload, { turnId: 'om_old_queued' });
    const oldWorker = forkMock.mock.results.at(-1)!.value;
    const oldInit = vi.mocked(oldWorker.send).mock.calls[0][0];
    expect(oldInit.prompt.match(/QUEUED_OLD/g)).toHaveLength(1);
    expect(oldInit.prompt.match(/CURRENT_OLD/g)).toHaveLength(1);
    expect(oldInit).not.toHaveProperty('promptCodexAppInput');

    const modernPayload = applyQueuedCodexAppLegacyFallback({
      content: '<user_message>QUEUED_NEW\n\nCURRENT_NEW</user_message>',
      codexAppInput: { text: 'QUEUED_NEW\n\nCURRENT_NEW' },
    }, { queued: true, queuedText: 'QUEUED_NEW' });
    forkWorker(makeDs(), modernPayload, { turnId: 'om_new_queued' });
    const modernWorker = forkMock.mock.results.at(-1)!.value;
    const modernInit = vi.mocked(modernWorker.send).mock.calls[0][0];
    expect(modernInit.promptCodexAppInput.text.match(/QUEUED_NEW/g)).toHaveLength(1);
    expect(modernInit.promptCodexAppInput.text.match(/CURRENT_NEW/g)).toHaveLength(1);
  });

  it('uses the session-frozen CLI and freezes each live turn at send time', () => {
    const bot = defaultBot({ cliId: 'claude-code', codexAppCleanInput: true });
    vi.mocked(getBot).mockImplementation(() => bot);
    const worker = makeFakeWorker();
    const ds = makeDs({ worker });
    ds.session.cliId = 'codex-app' as any;
    ds.session.agentFrozen = true;

    expect(sendWorkerInput(ds, payload, 'om_1')).toBe(true);
    expect(worker.send).toHaveBeenLastCalledWith(expect.objectContaining({
      type: 'message',
      content: payload.content,
      codexAppInput: { text: 'clean', clientUserMessageId: 'om_1' },
      turnId: 'om_1',
      codexAppDispatchId: expect.any(String),
    }));

    bot.config.codexAppCleanInput = undefined;
    expect(sendWorkerInput(ds, payload, 'om_2')).toBe(true);
    expect(worker.send).toHaveBeenLastCalledWith(expect.objectContaining({
      type: 'message', content: payload.content, turnId: 'om_2',
      codexAppDispatchId: expect.any(String),
    }));
  });

  it('never applies the sidecar to a frozen non-Codex-App session', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app', codexAppCleanInput: true }));
    const worker = makeFakeWorker();
    const ds = makeDs({ worker });
    ds.session.cliId = 'claude-code' as any;
    ds.session.agentFrozen = true;
    sendWorkerInput(ds, payload, 'om_other');
    expect(worker.send).toHaveBeenCalledWith({
      type: 'message', content: payload.content, turnId: 'om_other',
    });
  });

  it('keeps Riff lineage fields while rejecting a Codex App sidecar on the Riff CLI', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({
      cliId: 'riff',
      backendType: 'riff',
      riff: { baseUrl: 'https://riff.example' },
      codexAppCleanInput: true,
    }));
    const ds = makeDs();
    ds.session.riffParentTaskId = 'riff-parent-task';
    ds.session.riffRepoDirs = ['/repo/primary', '/repo/secondary'];

    forkWorker(ds, payload, { turnId: 'om_riff' });

    const worker = forkMock.mock.results.at(-1)!.value;
    const init = vi.mocked(worker.send).mock.calls[0][0];
    expect(init).toEqual(expect.objectContaining({
      type: 'init',
      cliId: 'riff',
      backendType: 'riff',
      backendConfig: { baseUrl: 'https://riff.example' },
      riffParentTaskId: 'riff-parent-task',
      riffRepoDirs: ['/repo/primary', '/repo/secondary'],
      prompt: payload.content,
      turnId: 'om_riff',
    }));
    expect(init).not.toHaveProperty('promptCodexAppInput');
  });
});

describe('TraeX RPC ordinary follow-up steer policy', () => {
  const caller = {
    requestUserOpenId: 'ou_owner',
    requestUserUnionId: 'on_owner',
    requestLarkAppId: 'app_test',
    senderType: 'user' as const,
  };

  function traexRpcSession(overrides: Partial<DaemonSession> = {}): {
    ds: DaemonSession;
    worker: ReturnType<typeof makeFakeWorker>;
  } {
    vi.mocked(getBot).mockImplementation(() => defaultBot({
      cliId: 'traex',
      codexRpcInput: true,
      groupSerialInput: undefined,
    }));
    const worker = makeFakeWorker();
    const base = makeDs();
    const ds = makeDs({
      worker,
      session: { ...base.session, cliId: 'traex' },
      initConfig: { type: 'init', cliId: 'traex', codexRpcInput: true } as any,
      ...overrides,
    });
    return { ds, worker };
  }

  it('admits an ordinary interactive follow-up to the worker steering gate', () => {
    const { ds, worker } = traexRpcSession();

    expect(sendWorkerInput(ds, 'follow-up', 'om_followup', { trustedCaller: caller })).toBe(true);

    expect(worker.send).toHaveBeenLastCalledWith(expect.objectContaining({
      type: 'message',
      turnId: 'om_followup',
    }));
    expect(worker.send.mock.calls.at(-1)?.[0]).not.toHaveProperty('queueAfterActiveTurn');
  });

  it('admits an ordinary human follow-up independently of the legacy Codex-App flag', () => {
    const { ds, worker } = traexRpcSession();

    expect(sendWorkerInput(ds, 'human follow-up', 'om_human_followup', {
      codexAppSteerable: true,
      trustedCaller: caller,
    })).toBe(true);

    expect(worker.send).toHaveBeenLastCalledWith(expect.objectContaining({
      type: 'message',
      turnId: 'om_human_followup',
      codexAppSteerable: true,
    }));
    expect(worker.send.mock.calls.at(-1)?.[0]).not.toHaveProperty('queueAfterActiveTurn');
  });

  it.each([
    {
      name: 'durable dispatch',
      turnId: 'om_delivery',
      opts: { dispatchAttempt: 1, trustedCaller: caller },
      overrides: {},
    },
    {
      name: 'explicit steer',
      turnId: 'om_steer',
      opts: {
        codexAppSteerable: true as const,
        trustedCaller: { ...caller, senderType: 'bot' as const },
      },
      overrides: {},
    },
    {
      name: 'adopt session',
      turnId: 'om_adopt',
      opts: { trustedCaller: caller },
      overrides: { adoptedFrom: { source: 'tmux' as const, tmuxTarget: '0:1.0' } },
    },
    {
      name: 'different principal',
      turnId: 'om_other',
      opts: {
        trustedCaller: {
          requestUserOpenId: 'ou_other', requestUserUnionId: 'on_other',
          requestLarkAppId: 'app_test', senderType: 'user' as const,
        },
      },
      overrides: {
        activeInteractiveTurn: { turnId: 'om_active', caller },
      },
    },
  ])('does not misclassify $name as an ordinary FIFO follow-up', ({ turnId, opts, overrides }) => {
    const { ds, worker } = traexRpcSession(overrides as Partial<DaemonSession>);

    expect(sendWorkerInput(ds, 'control-or-excluded', turnId, opts)).toBe(true);

    expect(worker.send).toHaveBeenLastCalledWith(expect.not.objectContaining({
      queueAfterActiveTurn: true,
    }));
  });

  it('preserves public schedule input queue policy', () => {
    const { ds, worker } = traexRpcSession();
    expect(sendWorkerInput(ds, 'scheduled', 'schedule:abcdef12:turn', {
      trustedCaller: { ...caller, source: 'schedule_creator', taskId: 'abcdef12' },
    })).toBe(true);
    expect(worker.send).toHaveBeenLastCalledWith(expect.objectContaining({ queueAfterActiveTurn: true }));
  });

  it('does not change non-TraeX RPC input defaults', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex', codexRpcInput: true }));
    const worker = makeFakeWorker();
    const base = makeDs();
    const ds = makeDs({
      worker,
      session: { ...base.session, cliId: 'codex' },
      initConfig: { type: 'init', cliId: 'codex', codexRpcInput: true } as any,
    });

    expect(sendWorkerInput(ds, 'follow-up', 'om_codex', { trustedCaller: caller })).toBe(true);

    expect(worker.send).toHaveBeenLastCalledWith(expect.not.objectContaining({
      queueAfterActiveTurn: true,
    }));
  });

  it('always gives a followed cross-chat continuation its own serial turn', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex', codexRpcInput: true }));
    const worker = makeFakeWorker();
    const base = makeDs();
    const ds = makeDs({
      worker,
      session: { ...base.session, cliId: 'codex' },
      initConfig: { type: 'init', cliId: 'codex', codexRpcInput: true } as any,
    });
    const replyBot = {
      requestUserOpenId: 'ou_reply_bot', requestUserUnionId: 'on_reply_bot',
      requestLarkAppId: 'app_test', senderType: 'bot' as const,
      taskContinuation: {
        appId: 'app_test', openId: 'ou_source_human', sourceSessionId: 'source-session',
        sourceTurnId: 'om_source_turn',
      },
    };

    expect(sendWorkerInput(ds, 'cross-chat result', 'om_reply', {
      trustedCaller: replyBot,
    })).toBe(true);

    expect(worker.send).toHaveBeenLastCalledWith(expect.objectContaining({
      type: 'message',
      turnId: 'om_reply',
      trustedCaller: replyBot,
      queueAfterActiveTurn: true,
    }));
  });
});

describe('OpenCode 2 nightly worker init', () => {
  it.each(['managed', 'adopted', 'unprobed'])('reads the installation selected for a %s launch', mode => {
    const bin = join(REPO, 'fixture-oc2-' + mode);
    const runtimeKey = runtimeInstallationKey({ cliId: 'opencode2', cliPathOverride: bin });
    const previous = getCurrentCliVersion(runtimeKey);
    const previousFallback = getCurrentCliVersion();
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'opencode2', cliPathOverride: bin, wrapperCli: undefined }));
    try {
      if (mode !== 'unprobed') setCurrentCliVersion('2 v0.0.0-next-16334', runtimeKey);
      setCurrentCliVersion('2 v0.0.0-beta-17823');
      const ds = makeDs();
      if (mode === 'adopted') {
        ds.adoptedFrom = { source: 'tmux', tmuxTarget: 'work:0.0', originalCliPid: 4242, sessionId: 'ses_fixture', cliId: 'opencode2', cwd: REPO };
        expect(forkAdoptWorker(ds)).toBe('accepted');
      } else {
        expect(forkWorker(ds, 'hello', false)).toBe(true);
      }
      const child = forkMock.mock.results.at(-1)!.value;
      if (mode !== 'adopted') child.emit('message', { type: 'ready', port: 3456, token: 'fixture' });
      expect(child.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'init', cliId: 'opencode2', cliPathOverride: bin,
        cliVersion: mode === 'unprobed' ? 'unknown' : '2 v0.0.0-next-16334',
      }));
    } finally {
      setCurrentCliVersion(previous, runtimeKey);
      setCurrentCliVersion(previousFallback);
    }
  });
});

describe('bot→bot queue marker', () => {
  const peerBot = {
    requestUserOpenId: 'ou_peer_bot', requestUserUnionId: 'on_peer_bot',
    requestLarkAppId: 'app_test', senderType: 'bot' as const,
  };

  function claudeSession(): { ds: DaemonSession; worker: ReturnType<typeof makeFakeWorker> } {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'claude-code', groupSerialInput: undefined }));
    const worker = makeFakeWorker();
    const base = makeDs();
    return { ds: makeDs({ worker, session: { ...base.session, cliId: 'claude-code' } }), worker };
  }

  it('marks only an input the bot→bot rule alone holds', () => {
    const { ds, worker } = claudeSession();
    expect(sendWorkerInput(ds, 'review result', 'om_bot', { trustedCaller: peerBot, foreignBotSender: true })).toBe(true);
    expect(worker.send).toHaveBeenLastCalledWith(expect.objectContaining({
      turnId: 'om_bot', queueAfterActiveTurn: true, foreignBotInput: true,
    }));
  });

  it('preserves both bot queue provenance and the bounded source identity for followed replies', () => {
    const { ds, worker } = claudeSession();
    const taskContinuation = {
      appId: 'app_test', openId: 'owner', sourceSessionId: ds.session.sessionId, sourceTurnId: 'om_source',
    };
    expect(sendWorkerInput(ds, 'result', 'om_reply', {
      trustedCaller: { ...peerBot, taskContinuation }, foreignBotSender: true,
    })).toBe(true);
    expect(worker.send.mock.calls.at(-1)?.[0]).toMatchObject({
      turnId: 'om_reply', queueAfterActiveTurn: true, foreignBotInput: true,
      trustedCaller: { senderType: 'bot', taskContinuation },
    });
  });

  it('keeps a workflow main-topic handoff on its own serial rule', () => {
    const { ds, worker } = claudeSession();
    expect(sendWorkerInput(ds, 'node handoff', 'om_handoff', {
      trustedCaller: peerBot, foreignBotSender: true, queueAfterActiveTurn: true,
    })).toBe(true);
    const message = worker.send.mock.calls.at(-1)?.[0];
    expect(message).toMatchObject({ turnId: 'om_handoff', queueAfterActiveTurn: true });
    expect(message).not.toHaveProperty('foreignBotInput');
    expect(message).not.toHaveProperty('steeredBotInput');
  });

  it('marks a foreign bot\'s @steer input, which goes into the running turn', () => {
    const { ds, worker } = claudeSession();
    expect(sendWorkerInput(ds, 'stop now', 'om_steer', {
      trustedCaller: peerBot, foreignBotSender: true, botSteerRequested: true,
    })).toBe(true);
    const message = worker.send.mock.calls.at(-1)?.[0];
    expect(message).toMatchObject({ turnId: 'om_steer', steeredBotInput: true });
    expect(message).not.toHaveProperty('queueAfterActiveTurn');
    expect(message).not.toHaveProperty('foreignBotInput');
  });

  it('does not mark an @steer that a serial rule still queues', () => {
    const { ds, worker } = claudeSession();
    expect(sendWorkerInput(ds, 'node handoff', 'om_handoff', {
      trustedCaller: peerBot, foreignBotSender: true, botSteerRequested: true, queueAfterActiveTurn: true,
    })).toBe(true);
    expect(worker.send.mock.calls.at(-1)?.[0]).not.toHaveProperty('steeredBotInput');
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'claude-code', groupSerialInput: { [ds.chatId]: true } }));
    expect(sendWorkerInput(ds, 'group fifo', 'om_group', {
      trustedCaller: { ...peerBot, requestLarkAppId: ds.larkAppId }, foreignBotSender: true, botSteerRequested: true,
    })).toBe(true);
    const grouped = worker.send.mock.calls.at(-1)?.[0];
    expect(grouped).toMatchObject({ turnId: 'om_group', queueAfterActiveTurn: true });
    expect(grouped).not.toHaveProperty('steeredBotInput');
  });

  it('does not mark an @steer where the bot→bot rule does not apply', () => {
    const { ds, worker } = claudeSession();
    const steer = { trustedCaller: peerBot, foreignBotSender: true as const, botSteerRequested: true as const };
    const adopted = makeDs({ worker, adoptedFrom: { tmuxTarget: 'bmx-1', originalCliPid: 1 } as any, session: { ...ds.session, cliId: 'claude-code' } });
    expect(sendWorkerInput(adopted, 'adopted steer', 'om_adopted', steer)).toBe(true);
    expect(worker.send.mock.calls.at(-1)?.[0]).toMatchObject({ turnId: 'om_adopted' });
    expect(worker.send.mock.calls.at(-1)?.[0]).not.toHaveProperty('steeredBotInput');
    expect(sendWorkerInput(ds, 'durable steer', 'om_durable', { ...steer, dispatchAttempt: 1 })).toBe(true);
    expect(worker.send.mock.calls.at(-1)?.[0]).toMatchObject({ turnId: 'om_durable', dispatchAttempt: 1 });
    expect(worker.send.mock.calls.at(-1)?.[0]).not.toHaveProperty('steeredBotInput');
  });
});

describe('OpenCode version in worker init', () => {
  it.each(['managed', 'adopted'])('sends the probed installation version to the %s worker', mode => {
    const bin = join(REPO, 'fixture-opencode');
    const runtimeKey = runtimeInstallationKey({ cliId: 'opencode', cliPathOverride: bin });
    const previous = getCurrentCliVersion(runtimeKey);
    const previousFallback = getCurrentCliVersion();
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'opencode', cliPathOverride: bin, wrapperCli: undefined }));
    try {
      setCurrentCliVersion('1.17.11', runtimeKey);
      setCurrentCliVersion('1.19.1'); // Another installation probed more recently.
      const ds = makeDs();
      if (mode === 'managed') {
        expect(forkWorker(ds, 'hello', false)).toBe(true);
      } else {
        ds.adoptedFrom = { source: 'tmux', tmuxTarget: 'work:0.0', originalCliPid: 4242, sessionId: 'adopted-opencode', cliId: 'opencode', cwd: REPO };
        expect(forkAdoptWorker(ds)).toBe('accepted');
      }
      const child = forkMock.mock.results.at(-1)!.value;
      if (mode === 'managed') child.emit('message', { type: 'ready', port: 3456, token: 'test' });
      expect(child.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'init', cliId: 'opencode', cliVersion: '1.17.11',
      }));
    } finally {
      setCurrentCliVersion(previous, runtimeKey);
      setCurrentCliVersion(previousFallback);
    }
  });
});

describe('OpenCode launch notice visible delivery', () => {
  it('flushes a silent launch report at a visible receipt and latches only after delivery', async () => {
    const sessionReply = vi.fn(async () => 'om_notice');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => REPO, getActiveCount: () => 1, closeSession: vi.fn() });
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'opencode', wrapperCli: undefined }));
    const worker = makeFakeWorker();
    const ds = makeDs({ worker });
    ds.silentScheduledTurns = new Map([['om_silent', Date.now()]]);
    __testOnly_setupWorkerHandlers(ds, worker);
    const key = 'opencode-auto-1.17.11';
    const notice = {
      type: 'user_notify',
      cliLaunchNotice: { key, kind: 'opencode_auto_needs_newer_cli', flag: '--auto', version: '1.17.11' },
      message: 'upgrade OpenCode to 1.17.12', turnId: 'om_silent',
    };

    worker.emit('message', notice);
    await vi.waitFor(() => expect(ds.cliLaunchNoticePending?.has(key)).toBe(true));
    expect(sessionReply).not.toHaveBeenCalled();
    expect(worker.send).not.toHaveBeenCalledWith({ type: 'cli_launch_notice_ack', key });

    // The visible input does not launch a CLI and produces no second report.
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_visible' });
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(1));
    expect(sessionReply.mock.calls[0]?.[1]).toBe(notice.message);
    expect(sessionReply.mock.calls[0]?.[4]).toBe('om_visible');
    await vi.waitFor(() => expect(worker.send).toHaveBeenCalledWith({ type: 'cli_launch_notice_ack', key }));

    // A launch racing the ACK may report again: the daemon retries the ACK but
    // never spends another visible notification on the same key.
    worker.emit('message', { ...notice, turnId: 'om_visible' });
    await vi.waitFor(() => expect(vi.mocked(worker.send).mock.calls.filter(([msg]) =>
      msg.type === 'cli_launch_notice_ack' && msg.key === key)).toHaveLength(2));
    expect(sessionReply).toHaveBeenCalledTimes(1);
  });

  it('keeps an attempt-scoped suppressed replay report pending until a visible receipt', async () => {
    const sessionReply = vi.fn(async () => 'om_notice');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => REPO, getActiveCount: () => 1, closeSession: vi.fn() });
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'opencode', wrapperCli: undefined }));
    const worker = makeFakeWorker();
    const ds = makeDs({ worker });
    // The replay turn has no silent-scheduled id; it is suppressed only through
    // the attempt watermark (ordinaryManagedSuppression: attempt <= armedThrough).
    ds.suppressedFinalOutputTurns = new Map([['om_replay', 1]]);
    __testOnly_setupWorkerHandlers(ds, worker);
    const key = 'opencode-auto-1.17.11';
    const replayNotice = {
      type: 'user_notify',
      cliLaunchNotice: { key, kind: 'opencode_auto_needs_newer_cli', flag: '--auto', version: '1.17.11' },
      message: 'upgrade OpenCode to 1.17.12', turnId: 'om_replay', dispatchAttempt: 1,
    };

    worker.emit('message', replayNotice);
    await vi.waitFor(() => expect(ds.cliLaunchNoticePending?.has(key)).toBe(true));
    expect(sessionReply).not.toHaveBeenCalled();
    expect(worker.send).not.toHaveBeenCalledWith({ type: 'cli_launch_notice_ack', key });

    // A teardown may repeat the same fact with empty attribution. It must
    // inherit the pending replay pair rather than becoming a visible report.
    worker.emit('message', { ...replayNotice, turnId: undefined, dispatchAttempt: undefined });
    await vi.waitFor(() => expect(ds.cliLaunchNoticePending?.get(key)).toMatchObject({
      turnId: 'om_replay', dispatchAttempt: 1,
    }));
    expect(sessionReply).not.toHaveBeenCalled();
    expect(worker.send).not.toHaveBeenCalledWith({ type: 'cli_launch_notice_ack', key });

    // The real attempt-scoped replay receipt is committed, not received: the
    // latter is reserved for attemptless ordinary IM. Its exact attempt must
    // still keep the pending report suppressed.
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_replay', dispatchAttempt: 1 });
    await new Promise(resolve => setImmediate(resolve));
    expect(sessionReply).not.toHaveBeenCalled();
    expect(worker.send).not.toHaveBeenCalledWith({ type: 'cli_launch_notice_ack', key });

    // A later ordinary visible input flushes the pending notice once, attributed
    // to the visible turn; the replay attempt watermark does not gate it.
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_visible' });
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(1));
    expect(sessionReply.mock.calls[0]?.[1]).toBe(replayNotice.message);
    expect(sessionReply.mock.calls[0]?.[4]).toBe('om_visible');
    await vi.waitFor(() => expect(worker.send).toHaveBeenCalledWith({ type: 'cli_launch_notice_ack', key }));
  });

  it('settles a pending old-version notice on a supported launch resolution', async () => {
    const sessionReply = vi.fn(async () => 'om_notice');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => REPO, getActiveCount: () => 1, closeSession: vi.fn() });
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'opencode', wrapperCli: undefined }));
    const worker = makeFakeWorker();
    const ds = makeDs({ worker });
    ds.silentScheduledTurns = new Map([['om_silent', Date.now()]]);
    __testOnly_setupWorkerHandlers(ds, worker);
    const oldKey = 'opencode-auto-1.17.11';
    worker.emit('message', {
      type: 'user_notify',
      cliLaunchNotice: { key: oldKey, kind: 'opencode_auto_needs_newer_cli', flag: '--auto', version: '1.17.11' },
      message: 'upgrade OpenCode to 1.17.12', turnId: 'om_silent',
    });
    await vi.waitFor(() => expect(ds.cliLaunchNoticePending?.has(oldKey)).toBe(true));

    worker.emit('message', {
      type: 'cli_launch_notice_resolved', turnId: 'om_silent',
      cliLaunchNotice: {
        key: 'opencode-auto-1.17.12', kind: 'opencode_auto_needs_newer_cli', flag: '--auto', version: '1.17.12',
        pendingKeys: [oldKey],
      },
    });
    await vi.waitFor(() => expect(worker.send).toHaveBeenCalledWith({ type: 'cli_launch_notice_ack', key: oldKey }));
    expect(ds.cliLaunchNoticePending?.size ?? 0).toBe(0);
    expect(sessionReply).not.toHaveBeenCalled();

    worker.emit('message', { type: 'turn_input_received', turnId: 'om_visible' });
    await new Promise(resolve => setImmediate(resolve));
    expect(sessionReply).not.toHaveBeenCalled();
  });
});

describe('adopt worker re-fork forwards the incoming turn (PR#293 issue #3)', () => {
  // A tmux-adopted claude-code session whose bridge worker has exited. When a
  // new Lark turn arrives, the daemon's worker-null branch now routes adopt
  // sessions to forkAdoptWorker (not forkWorker, which would spawn a fresh
  // bmx-* CLI and lose bridge semantics). forkAdoptWorker must carry that
  // turn's prompt + turnId into the init so the worker delivers it to the
  // observed pane instead of dropping it.
  function makeAdoptDs(): DaemonSession {
    return makeDs({
      adoptedFrom: {
        source: 'tmux',
        tmuxTarget: 'work:0.0',
        originalCliPid: 4242,
        sessionId: 'sess-adopt-live',
        cliId: 'claude-code',
        cwd: REPO,
        paneCols: 200,
        paneRows: 50,
      },
    });
  }

  it('forwards the re-fork prompt + turnId into the adopt init (not dropped)', () => {
    const ds = makeAdoptDs();
    forkAdoptWorker(ds, { prompt: '<bridge>hello from Lark</bridge>', turnId: 'om_refork_turn' });

    const init = vi.mocked((ds.worker as any).send).mock.calls[0][0];
    expect(init).toEqual(expect.objectContaining({
      type: 'init',
      adoptMode: true,
      adoptSource: 'tmux',
      adoptTmuxTarget: 'work:0.0',
      structuredNoticeAck: true,
      cliId: 'claude-code',
      prompt: '<bridge>hello from Lark</bridge>',
      turnId: 'om_refork_turn',
    }));
    expect(init).not.toHaveProperty('replyStyle');
  });

  it('admits LinkRefs from the complete adopt re-fork payload', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ linkRefs: { mode: 'enabled' } }));
    const prepareTurn = vi.fn(({ payload }: { payload: any }) => ({
      ...payload,
      content: `${payload.content}\n\n<adopt-link-ref-companion />`,
      linkRefs: { mode: 'enabled' },
    }));
    setLinkRefRuntime({ prepareTurn } as unknown as LinkRefRuntime);
    const ds = makeAdoptDs();

    forkAdoptWorker(ds, {
      payload: {
        content: '<bridge>hello from Lark</bridge>',
        linkRefs: {
          mode: 'disabled',
          sources: [{ sourceType: 'user_message', kind: 'text', text: 'https://example.test/action' }],
        },
      },
      turnId: 'om_adopt_link_ref',
    });

    expect(prepareTurn).toHaveBeenCalledWith(expect.objectContaining({ mode: 'enabled' }));
    expect(vi.mocked((ds.worker as any).send).mock.calls[0][0]).toEqual(expect.objectContaining({
      prompt: expect.stringContaining('<adopt-link-ref-companion />'),
      turnId: 'om_adopt_link_ref',
      linkRefMode: 'enabled',
    }));
  });

  it('forwards atMostOnce into an adopt init so a retained XPI turn is not replayed by the worker', () => {
    const ds = makeAdoptDs();
    forkAdoptWorker(ds, {
      prompt: '<bridge>retained XPI turn</bridge>',
      turnId: 'om_adopt_at_most_once',
      atMostOnce: true,
    });

    expect(vi.mocked((ds.worker as any).send).mock.calls[0][0]).toEqual(expect.objectContaining({
      type: 'init',
      turnId: 'om_adopt_at_most_once',
      atMostOnce: true,
    }));
  });

  it('passes reserveWorkerGeneration actual max result to adopt admission before child creation', () => {
    const order: string[] = [];
    forkMock.mockImplementation(() => {
      order.push('fork');
      return makeFakeWorker();
    });
    const ds = makeAdoptDs();
    ds.workerGeneration = 12;
    ds.session.workerGeneration = 4;
    let admittedGeneration: number | undefined;

    expect(forkAdoptWorker(ds, {
      prompt: '<bridge>generation</bridge>',
      turnId: 'om_adopt_generation',
      onWorkerGenerationReserved(workerGeneration) {
        admittedGeneration = workerGeneration;
        order.push(`admit:${workerGeneration}`);
      },
    })).toBe('accepted');

    expect(admittedGeneration).toBe(13);
    expect(ds.workerGeneration).toBe(13);
    expect(ds.session.workerGeneration).toBe(13);
    expect(order).toEqual(['admit:13', 'fork']);
  });

  it('defaults to an observe-only empty prompt when no turn rides along (restore path)', () => {
    const ds = makeAdoptDs();
    forkAdoptWorker(ds, { restoredFromMetadata: true });

    const init = vi.mocked((ds.worker as any).send).mock.calls[0][0];
    expect(init).toEqual(expect.objectContaining({
      type: 'init',
      adoptMode: true,
      prompt: '',
    }));
    expect(init.turnId).toBeUndefined();
  });

  it('refuses external adoption when the session carries a pinned Codex instance binding', () => {
    const ds = makeAdoptDs();
    ds.session.cliInstanceBinding = {
      version: 1,
      source: 'default',
      instanceId: 'a',
      cliId: 'codex',
      codexHome: '/tmp/codex-a',
      authMode: 'isolated',
    };

    expect(() => forkAdoptWorker(ds)).toThrow(
      'External adoption cannot carry a Codex instance binding',
    );
    expect(forkMock).not.toHaveBeenCalled();
  });

  it('keeps an adopted turn accepted when post-init pid persistence fails', () => {
    const ds = makeAdoptDs();
    vi.mocked(sessionStore.updateSessionPid).mockImplementationOnce(() => {
      throw new Error('pid persistence failed');
    });

    expect(forkAdoptWorker(ds, {
      prompt: '<bridge>accepted once</bridge>',
      turnId: 'om_adopt_pid_failure',
    })).toBe('accepted');

    const worker = ds.worker as any;
    expect(worker.send).toHaveBeenCalledTimes(1);
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'init',
      prompt: '<bridge>accepted once</bridge>',
      turnId: 'om_adopt_pid_failure',
    }));
  });

  it.each([false, true])('preserves previous env risk before adopt init dispatch, including send failure (fail=%s)', failSend => {
    const ds = makeAdoptDs();
    ds.mojoAppliedUnprovableEnvKeys = ['LD_PRELOAD'];
    ds.mojoRetiringUnprovableEnvKeys = ['PATH'];
    const child: ChildProcess = makeFakeWorker();
    vi.spyOn(child, 'send').mockImplementation(() => {
      expect(ds.mojoRetiringUnprovableEnvKeys?.slice().sort()).toEqual(['LD_PRELOAD', 'PATH']);
      expect(ds.mojoAppliedUnprovableEnvKeys).toBeUndefined();
      if (failSend) throw new Error('Init dispatch failed');
      return true;
    });
    forkMock.mockReturnValueOnce(child);

    if (failSend) {
      expect(() => forkAdoptWorker(ds)).toThrow('Init dispatch failed');
      expect(ds.initConfig).toBeUndefined();
    } else {
      expect(forkAdoptWorker(ds)).toBe('accepted');
    }
    expect(ds.mojoRetiringUnprovableEnvKeys?.slice().sort()).toEqual(['LD_PRELOAD', 'PATH']);
    expect(child.send).toHaveBeenCalledOnce();
  });

  it.each([false, true])('cleans up and reports a synchronous adopt init send failure (previous init=%s)', hasPreviousInit => {
    const ds = makeAdoptDs();
    if (hasPreviousInit) forkAdoptWorker(ds);
    const previousInitConfig = ds.initConfig;
    const worker = makeFakeWorker();
    worker.send.mockImplementationOnce(() => {
      throw new Error('init send failed');
    });
    forkMock.mockReturnValueOnce(worker);

    expect(() => forkAdoptWorker(ds, {
      prompt: '<bridge>not accepted</bridge>',
      turnId: 'om_adopt_send_failure',
    })).toThrow('init send failed');

    expect(ds.worker).toBeNull();
    expect(ds.initConfig).toBe(previousInitConfig);
    expect(worker.kill).toHaveBeenCalledTimes(1);
  });
});

describe('session.start lifecycle integration', () => {
  it('offers sessionTag after session.start with a detached read-only snapshot', () => {
    const base = makeDs();
    const sessionTag = {
      nonce: 'nonce-one', messageId: 'om_card',
      options: { options: [{ value: 'proj-a', text: 'Core service' }], toggles: [] },
      selection: { path: ['proj-a'], toggles: {} }, seq: 1, submittedSeq: 1,
      sentAt: '2026-11-28T00:00:00.000Z',
    };
    const ds = makeDs({ session: { ...base.session, sessionTag } });
    forkWorker(ds, 'hello', false);

    const startCall = emitHookEventMock.mock.calls.find(call => call[0] === 'session.start');
    expect(startCall).toBeDefined();
    expect(offerSessionTagOnSpawnMock).toHaveBeenCalledOnce();
    expect(offerSessionTagOnSpawnMock.mock.invocationCallOrder[0]!)
      .toBeGreaterThan(emitHookEventMock.mock.invocationCallOrder[emitHookEventMock.mock.calls.indexOf(startCall!)]!);
    expect(ds.initConfig?.sessionTag).toEqual(sessionTag);
    expect(ds.initConfig?.sessionTag).not.toBe(sessionTag);

    const options = offerSessionTagOnSpawnMock.mock.calls[0]![1];
    expect(options.sessionGone()).toBe(false);
    contractController.value = { store: { read: () => ({ lifecycle: 'closing' }) } };
    try { expect(options.sessionGone()).toBe(true); }
    finally { contractController.value = undefined; }
  });

  it('does not offer sessionTag to a meeting receiver', () => {
    const base = makeDs();
    forkWorker(makeDs({ session: { ...base.session, vcMeetingReceiver: true } }), 'hello', false);
    expect(offerSessionTagOnSpawnMock).not.toHaveBeenCalled();
  });

  it('emits session.start after forkWorker spawns a worker', () => {
    forkWorker(makeDs(), 'hello', false);

    expect(emitHookEventMock).toHaveBeenCalledWith('session.start', expect.objectContaining({
      sessionId: 'sid-start-test',
      reason: 'worker_spawn',
      pid: 12345,
    }));
  });

  it('removes GitHub tokens from the daemon→worker fork env', () => {
    vi.stubEnv('GITHUB_TOKEN', 'ghp_secret');
    vi.stubEnv('GH_TOKEN', 'ghs_secret');

    forkWorker(makeDs(), 'hello', false);

    const forkOpts = forkMock.mock.calls.at(-1)?.[2] as { env?: Record<string, string | undefined> } | undefined;
    expect(forkOpts?.env?.GITHUB_TOKEN).toBeUndefined();
    expect(forkOpts?.env?.GH_TOKEN).toBeUndefined();

    vi.unstubAllEnvs();
  });

  it('preserves the host-scoped Go build policy in the daemon→worker fork env', () => {
    vi.stubEnv('GOFLAGS', '-p=4');

    forkWorker(makeDs(), 'hello', false);

    const forkOpts = forkMock.mock.calls.at(-1)?.[2] as { env?: Record<string, string | undefined> } | undefined;
    expect(forkOpts?.env?.GOFLAGS).toBe('-p=4');

    vi.unstubAllEnvs();
  });

  it('removes leaked workflow identity from the daemon→worker fork env', () => {
    vi.stubEnv('BOTMUX_WORKFLOW', '1');
    vi.stubEnv('BOTMUX_WORKFLOW_RUN_ID', 'run-leaked');
    vi.stubEnv('BOTMUX_WORKFLOW_NODE_ID', 'node-leaked');
    vi.stubEnv('BOTMUX_V3_GOAL', '1');
    vi.stubEnv('BOTMUX_GOAL_ATTEMPT_DIR', '/tmp/leaked-attempt');

    forkWorker(makeDs(), 'hello', false);

    const forkOpts = forkMock.mock.calls.at(-1)?.[2] as { env?: Record<string, string | undefined> } | undefined;
    expect(forkOpts?.env?.BOTMUX_WORKFLOW).toBeUndefined();
    expect(forkOpts?.env?.BOTMUX_WORKFLOW_RUN_ID).toBeUndefined();
    expect(forkOpts?.env?.BOTMUX_WORKFLOW_NODE_ID).toBeUndefined();
    expect(forkOpts?.env?.BOTMUX_V3_GOAL).toBeUndefined();
    expect(forkOpts?.env?.BOTMUX_GOAL_ATTEMPT_DIR).toBeUndefined();

    vi.unstubAllEnvs();
  });

  it('re-checks the resident-session cap after spawn and again on an idle edge', async () => {
    const enforceLiveSessionCap = vi.fn();
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 31,
      closeSession: vi.fn(),
      enforceLiveSessionCap,
    });
    const ds = makeDs();

    forkWorker(ds, 'hello', false);
    expect(enforceLiveSessionCap).toHaveBeenCalledTimes(1);

    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'ready', port: 3456, token: 'token' });
    worker.emit('message', { type: 'screen_update', content: '', status: 'idle' });
    await Promise.resolve();
    expect(enforceLiveSessionCap).toHaveBeenCalledTimes(2);
  });

  it('persists an exact root-bound dispatch receipt only from the live worker generation', async () => {
    const ds = makeDs();
    ds.session.scope = 'chat';
    ds.session.rootMessageId = 'oc_chat';
    ds.session.replyTargets = {
      om_kickoff: { rootMessageId: 'om_dispatch_root', updatedAt: '2026-07-14T09:00:01.000Z' },
    };
    forkWorker(ds, 'hello', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    vi.mocked(sessionStore.updateSession).mockClear();

    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_kickoff' });
    await Promise.resolve();
    expect(ds.session.dispatchInputReceipts?.om_kickoff).toEqual({
      rootMessageId: 'om_dispatch_root',
      committedAt: expect.any(String),
      workerGeneration: 1,
    });
    expect(ds.session.workerGeneration).toBe(1);
    expect(sessionStore.updateSession).toHaveBeenCalledWith(ds.session);

    const prior = ds.session.dispatchInputReceipts;
    ds.worker = makeFakeWorker();
    vi.mocked(sessionStore.updateSession).mockClear();
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_stale_worker' });
    await Promise.resolve();
    expect(ds.session.dispatchInputReceipts).toBe(prior);
    expect(sessionStore.updateSession).not.toHaveBeenCalled();
  });

  it('does not fork a worker when the generation reservation cannot be persisted', () => {
    const ds = makeDs();
    const currentWorker = makeFakeWorker();
    ds.worker = currentWorker;
    ds.workerGeneration = 4;
    ds.session.workerGeneration = 4;
    ds.session.cliId = 'codex';
    ds.session.backendType = 'tmux';
    ds.session.sandbox = false;
    ds.session.sandboxHidePaths = [];
    ds.session.sandboxReadonlyPaths = [];
    ds.session.sandboxNetwork = true;
    vi.mocked(sessionStore.updateSession).mockImplementationOnce(() => {
      throw new Error('generation persistence failed');
    });

    expect(() => forkWorker(ds, 'hello', false)).toThrow(
      'generation persistence failed',
    );
    expect(forkMock).not.toHaveBeenCalled();
    expect(currentWorker.send).not.toHaveBeenCalled();
    expect(currentWorker.kill).not.toHaveBeenCalled();
    expect(ds.worker).toBe(currentWorker);
    expect(ds.workerGeneration).toBe(4);
    expect(ds.session.workerGeneration).toBe(4);
  });

  it('rotates the persisted generation before replacement IPC and rejects the old worker receipt', async () => {
    const ds = makeDs();
    ds.session.scope = 'chat';
    ds.session.rootMessageId = 'oc_chat';
    ds.session.replyTargets = {
      om_kickoff: { rootMessageId: 'om_dispatch_root', updatedAt: '2026-07-14T09:00:01.000Z' },
    };

    forkWorker(ds, 'first', false);
    const firstWorker = forkMock.mock.results.at(-1)!.value;
    firstWorker.emit('message', { type: 'turn_input_committed', turnId: 'om_kickoff' });
    await Promise.resolve();
    expect(ds.session.dispatchInputReceipts?.om_kickoff?.workerGeneration).toBe(1);

    // A daemon restore/refork replaces the Node worker. Generation 2 is
    // persisted immediately; the generation-1 receipt remains audit evidence
    // but can no longer satisfy acceptance.
    forkWorker(ds, 'replacement', { resume: true });
    const replacementWorker = forkMock.mock.results.at(-1)!.value;
    expect(ds.worker).toBe(replacementWorker);
    expect(ds.workerGeneration).toBe(2);
    expect(ds.session.workerGeneration).toBe(2);
    expect(ds.session.dispatchInputReceipts?.om_kickoff?.workerGeneration).toBe(1);

    vi.mocked(sessionStore.updateSession).mockClear();
    firstWorker.emit('message', { type: 'turn_input_committed', turnId: 'om_kickoff' });
    await Promise.resolve();
    expect(ds.session.dispatchInputReceipts?.om_kickoff?.workerGeneration).toBe(1);
    expect(sessionStore.updateSession).not.toHaveBeenCalled();
    firstWorker.emit('exit', 0, null);
    await Promise.resolve();
    expect(ds.worker).toBe(replacementWorker);
    expect(ds.session.workerGeneration).toBe(2);

    replacementWorker.emit('message', { type: 'turn_input_committed', turnId: 'om_kickoff' });
    await Promise.resolve();
    expect(ds.session.dispatchInputReceipts?.om_kickoff?.workerGeneration).toBe(2);
    expect(sessionStore.updateSession).toHaveBeenCalledWith(ds.session);
  });

  it('fences the persisted generation when the ACKing worker exits before dispatch polling', async () => {
    const ds = makeDs();
    ds.session.scope = 'chat';
    ds.session.rootMessageId = 'oc_chat';
    ds.session.replyTargets = {
      om_kickoff: { rootMessageId: 'om_dispatch_root', updatedAt: '2026-07-14T09:00:01.000Z' },
    };
    forkWorker(ds, 'first', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    ds.session.pid = worker.pid;
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_kickoff' });
    await Promise.resolve();
    expect(ds.session.dispatchInputReceipts?.om_kickoff?.workerGeneration).toBe(1);

    vi.mocked(sessionStore.updateSession).mockClear();
    worker.emit('exit', 1, null);
    await Promise.resolve();
    expect(ds.worker).toBeNull();
    expect(ds.workerGeneration).toBe(2);
    expect(ds.session.workerGeneration).toBe(2);
    expect(ds.session.pid).toBeUndefined();
    expect(ds.session.dispatchInputReceipts?.om_kickoff?.workerGeneration).toBe(1);
    expect(sessionStore.updateSession).toHaveBeenCalledWith(ds.session);
  });

  it('emits session.start after forkAdoptWorker spawns an adopt worker', () => {
    forkAdoptWorker(makeDs({
      adoptedFrom: {
        tmuxTarget: 'bmx-deadbeef:0.0',
        originalCliPid: 23456,
        sessionId: 'codex-session',
        cliId: 'codex',
        cwd: REPO,
      },
    }));

    expect(emitHookEventMock).toHaveBeenCalledWith('session.start', expect.objectContaining({
      sessionId: 'sid-start-test',
      reason: 'adopt',
      adoptedFrom: 'bmx-deadbeef:0.0',
      pid: 12345,
    }));
  });

  it('removes GitHub tokens from the daemon→adopt-worker fork env', () => {
    vi.stubEnv('GITHUB_TOKEN', 'ghp_secret');
    vi.stubEnv('GH_TOKEN', 'ghs_secret');

    forkAdoptWorker(makeDs({
      adoptedFrom: {
        tmuxTarget: 'bmx-deadbeef:0.0',
        originalCliPid: 23456,
        sessionId: 'codex-session',
        cliId: 'codex',
        cwd: REPO,
      },
    }));

    const forkOpts = forkMock.mock.calls.at(-1)?.[2] as { env?: Record<string, string | undefined> } | undefined;
    expect(forkOpts?.env?.GITHUB_TOKEN).toBeUndefined();
    expect(forkOpts?.env?.GH_TOKEN).toBeUndefined();

    vi.unstubAllEnvs();
  });

  it('removes leaked workflow identity from the daemon→adopt-worker fork env', () => {
    vi.stubEnv('BOTMUX_WORKFLOW', '1');
    vi.stubEnv('BOTMUX_WORKFLOW_PTY_LOG_PATH', '/tmp/leaked-pty.log');
    vi.stubEnv('BOTMUX_V3_GOAL', '1');
    vi.stubEnv('BOTMUX_GOAL_MANIFEST_PATH', '/tmp/leaked-manifest.json');

    forkAdoptWorker(makeDs({
      adoptedFrom: {
        tmuxTarget: 'bmx-deadbeef:0.0',
        originalCliPid: 23456,
        sessionId: 'codex-session',
        cliId: 'codex',
        cwd: REPO,
      },
    }));

    const forkOpts = forkMock.mock.calls.at(-1)?.[2] as { env?: Record<string, string | undefined> } | undefined;
    expect(forkOpts?.env?.BOTMUX_WORKFLOW).toBeUndefined();
    expect(forkOpts?.env?.BOTMUX_WORKFLOW_PTY_LOG_PATH).toBeUndefined();
    expect(forkOpts?.env?.BOTMUX_V3_GOAL).toBeUndefined();
    expect(forkOpts?.env?.BOTMUX_GOAL_MANIFEST_PATH).toBeUndefined();

    vi.unstubAllEnvs();
  });

  it('passes plugin bindings and Skill policy to the worker for CLI-generation refresh', () => {
    forkWorker(makeDs(), 'hello', false);

    const worker = forkMock.mock.results.at(-1)!.value;
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'init',
      pluginBindings: ['demo'],
      skillPolicy: { include: ['skill:deploy'] },
    }));
  });

  it.each([
    ['codex'],
    ['traex'],
  ] as const)('derives a fresh %s native title from the untruncated first prompt', (cliId) => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId, wrapperCli: undefined }));
    const titlePrompt = '帮我看下https://example.com/product/alpha/content/videoTag 这个页面的接口你能打开吗？我这访问一直报错，看起来访问到sample.api.service这，像是权限服务报错。';
    const ds = makeDs({
      session: {
        ...makeDs().session,
        cliId,
        title: '@TestBot 帮我看下https://example.com/product/alp',
        nativeSessionTitle: '[BotMux·Lark] @TestBot 帮我看下https://example.com/product/alp',
      },
    });
    forkWorker(ds, `
<botmux_routing>routing instructions</botmux_routing>
<user_message>
@TestBot ${titlePrompt}
</user_message>
`, false);
    const worker = forkMock.mock.results.at(-1)!.value;
    const init = vi.mocked(worker.send).mock.calls[0][0];

    expect(init).toEqual(expect.objectContaining({
      type: 'init',
      nativeSessionTitle: `[BotMux·Lark] ${titlePrompt}`,
      nativeSessionTitlePrompt: titlePrompt,
    }));
    expect(init.nativeSessionTitle).toContain('/product/alpha/content/videoTag');
  });

  it.each([
    ['codex'],
    ['traex'],
  ] as const)('waits when a fresh %s topic only contains the bot mention', (cliId) => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId, wrapperCli: undefined }));
    const ds = makeDs({
      session: {
        ...makeDs().session,
        cliId,
        title: '@@TestBot',
        nativeSessionTitle: '[BotMux·Lark] @@TestBot',
        chatDisplayName: 'BotMux 标题优化群',
      },
    });
    forkWorker(ds, `
<user_message>
@@TestBot
</user_message>
`, false);
    const worker = forkMock.mock.results.at(-1)!.value;
    const init = vi.mocked(worker.send).mock.calls[0][0];

    expect(init).toEqual(expect.objectContaining({
      nativeSessionTitle: '[BotMux·Lark] BotMux 标题优化群',
    }));
    expect(init).not.toHaveProperty('nativeSessionTitlePrompt');
    expect(ds.session.nativeSessionTitleAwaitingContent).toBe(true);
  });

  it.each([
    ['codex'],
    ['traex'],
  ] as const)('reapplies the group fallback when a pending %s worker restarts before any content', (cliId) => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId, wrapperCli: undefined }));
    const ds = makeDs({
      session: {
        ...makeDs().session,
        cliId,
        nativeSessionTitle: '[BotMux·Lark] BotMux 标题优化群',
        nativeSessionTitleAwaitingContent: true,
        chatDisplayName: 'BotMux 标题优化群',
      },
    });
    forkWorker(ds, '<user_message>@@TestBot</user_message>', true);
    const worker = forkMock.mock.results.at(-1)!.value;
    const init = vi.mocked(worker.send).mock.calls[0][0];

    expect(init).toEqual(expect.objectContaining({
      resume: true,
      nativeSessionTitle: '[BotMux·Lark] BotMux 标题优化群',
    }));
    expect(init).not.toHaveProperty('nativeSessionTitlePrompt');
    expect(ds.session.nativeSessionTitleAwaitingContent).toBe(true);
  });

  it.each([
    ['codex'],
    ['traex'],
  ] as const)('consumes only the first meaningful follow-up for a pending %s title', (cliId) => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId, wrapperCli: undefined }));
    const worker = makeFakeWorker();
    const ds = makeDs({
      worker,
      session: {
        ...makeDs().session,
        cliId,
        nativeSessionTitle: '[BotMux·Lark] 新话题',
        nativeSessionTitleAwaitingContent: true,
      },
    });

    expect(sendWorkerInput(ds, '<user_message>@@TestBot</user_message>', 'om_mention')).toBe(true);
    expect(ds.session.nativeSessionTitleAwaitingContent).toBe(true);
    expect(worker.send).toHaveBeenLastCalledWith({
      type: 'message',
      content: '<user_message>@@TestBot</user_message>',
      turnId: 'om_mention',
    });

    expect(sendWorkerInput(ds, '<user_message>@TestBot 帮我查下当前会话标题</user_message>', 'om_topic')).toBe(true);
    expect(ds.session.nativeSessionTitle).toBe('[BotMux·Lark] 帮我查下当前会话标题');
    expect(ds.session.nativeSessionTitleAwaitingContent).toBeUndefined();
    expect(worker.send).toHaveBeenLastCalledWith({
      type: 'message',
      content: '<user_message>@TestBot 帮我查下当前会话标题</user_message>',
      nativeSessionTitle: '[BotMux·Lark] 帮我查下当前会话标题',
      nativeSessionTitlePrompt: '帮我查下当前会话标题',
      turnId: 'om_topic',
    });

    expect(sendWorkerInput(ds, '<user_message>第二条有效内容</user_message>', 'om_later')).toBe(true);
    expect(worker.send).toHaveBeenLastCalledWith({
      type: 'message',
      content: '<user_message>第二条有效内容</user_message>',
      turnId: 'om_later',
    });
  });

  it.each([
    ['codex'],
    ['traex'],
  ] as const)('consumes a pending %s title when a stopped worker resumes', (cliId) => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId, wrapperCli: undefined }));
    const ds = makeDs({
      session: {
        ...makeDs().session,
        cliId,
        cliSessionId: 'codex-native-pending',
        nativeSessionTitle: '[BotMux·Lark] 新话题',
        nativeSessionTitleAwaitingContent: true,
      },
    });
    forkWorker(ds, '<user_message>@TestBot 分析图片安全拦截</user_message>', true);
    const worker = forkMock.mock.results.at(-1)!.value;
    const init = vi.mocked(worker.send).mock.calls[0][0];

    expect(init).toEqual(expect.objectContaining({
      resume: true,
      nativeSessionTitle: '[BotMux·Lark] 分析图片安全拦截',
      nativeSessionTitlePrompt: '分析图片安全拦截',
    }));
    expect(ds.session.nativeSessionTitleAwaitingContent).toBeUndefined();
  });

  it.each([
    ['codex'],
    ['traex'],
  ] as const)('passes the pending fallback when a stopped %s worker has no native session id yet', (cliId) => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId, wrapperCli: undefined }));
    const ds = makeDs({
      session: {
        ...makeDs().session,
        cliId,
        nativeSessionTitle: '[BotMux·Lark] 新话题',
        nativeSessionTitleAwaitingContent: true,
      },
    });
    forkWorker(ds, '<user_message>@TestBot 分析 worker 启动失败</user_message>', true);
    const worker = forkMock.mock.results.at(-1)!.value;
    const init = vi.mocked(worker.send).mock.calls[0][0];

    expect(init).toEqual(expect.objectContaining({
      resume: true,
      nativeSessionTitle: '[BotMux·Lark] 分析 worker 启动失败',
      nativeSessionTitlePrompt: '分析 worker 启动失败',
    }));
    expect(ds.session.nativeSessionTitleAwaitingContent).toBeUndefined();
  });

  it('keeps a persisted user-defined title when a fresh Codex worker starts', () => {
    const ds = makeDs({
      session: {
        ...makeDs().session,
        title: '我的手动标题',
        nativeSessionTitle: '我的手动标题',
        nativeSessionTitleUserDefined: true,
      },
    });
    forkWorker(ds, 'hello', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    const init = vi.mocked(worker.send).mock.calls[0][0];

    expect(init).toEqual(expect.objectContaining({
      nativeSessionTitle: '我的手动标题',
    }));
    expect(init).not.toHaveProperty('nativeSessionTitlePrompt');
  });

  it('does not invent a title while resuming a legacy Codex session', () => {
    const ds = makeDs({
      session: {
        ...makeDs().session,
        cliSessionId: 'codex-native-1',
      },
    });
    forkWorker(ds, 'hello', true);
    const worker = forkMock.mock.results.at(-1)!.value;
    const init = vi.mocked(worker.send).mock.calls[0][0];

    expect(init).not.toHaveProperty('nativeSessionTitle');
    expect(init).not.toHaveProperty('nativeSessionTitlePrompt');
  });

  it('reapplies a managed Lark title after its Codex session resumes', () => {
    const ds = makeDs({
      session: {
        ...makeDs().session,
        cliSessionId: 'codex-native-manual',
        nativeSessionTitle: '[BotMux·Lark] 我的持久化标题',
      },
    });
    forkWorker(ds, '继续处理', true);
    const worker = forkMock.mock.results.at(-1)!.value;
    const init = vi.mocked(worker.send).mock.calls[0][0];

    expect(init).toEqual(expect.objectContaining({
      resume: true,
      cliSessionId: 'codex-native-manual',
      nativeSessionTitle: '[BotMux·Lark] 我的持久化标题',
    }));
    expect(init).not.toHaveProperty('nativeSessionTitlePrompt');
  });

  it('persists a generated native title from the current worker', () => {
    const ds = makeDs({
      session: {
        ...makeDs().session,
        nativeSessionTitle: '[BotMux·Lark] 原始内容',
      },
    });
    forkWorker(ds, '<user_message>原始内容</user_message>', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    vi.mocked(sessionStore.updateSession).mockClear();

    worker.emit('message', {
      type: 'native_session_title_generated',
      title: '[BotMux·Lark] 排查图片安全拦截',
    });

    expect(ds.session.nativeSessionTitle).toBe('[BotMux·Lark] 排查图片安全拦截');
    expect(ds.session.nativeSessionTitleAwaitingContent).toBeUndefined();
    expect(ds.initConfig?.nativeSessionTitle).toBe('[BotMux·Lark] 排查图片安全拦截');
    expect(ds.initConfig?.nativeSessionTitlePrompt).toBeUndefined();
    expect(sessionStore.updateSession).toHaveBeenCalledWith(ds.session);
  });

  it('forwards the current Codex chat resident semantic title to group naming', () => {
    const ds = makeDs({ scope: 'chat' });
    ds.session.scope = 'chat';
    forkWorker(ds, '<user_message>排查超时</user_message>', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    vi.mocked(acceptSessionGroupTitle).mockClear();
    worker.emit('message', { type: 'native_session_title_generated', title: '[BotMux·Lark] 排查超时' });
    expect(acceptSessionGroupTitle).toHaveBeenCalledWith(ds.larkAppId, ds.session, '[BotMux·Lark] 排查超时');
    vi.mocked(acceptSessionGroupTitle).mockClear();
    ds.session.nativeSessionTitleUserDefined = true;
    worker.emit('message', { type: 'native_session_title_generated', title: '[BotMux·Lark] 迟到标题' });
    expect(acceptSessionGroupTitle).not.toHaveBeenCalled();
  });

  it('ignores a late generated title after the user explicitly renames the session', () => {
    const ds = makeDs({
      session: {
        ...makeDs().session,
        nativeSessionTitle: '用户标题',
        nativeSessionTitleUserDefined: true,
      },
    });
    forkWorker(ds, '<user_message>原始内容</user_message>', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    vi.mocked(sessionStore.updateSession).mockClear();

    worker.emit('message', {
      type: 'native_session_title_generated',
      title: '[BotMux·Lark] 迟到的模型标题',
    });

    expect(ds.session.nativeSessionTitle).toBe('用户标题');
    expect(sessionStore.updateSession).not.toHaveBeenCalled();
  });
});

describe('blocker #3: forkAdoptWorker refuses sandbox-enabled bots', () => {
  const adopt = () => makeDs({
    adoptedFrom: {
      tmuxTarget: 'bmx-deadbeef:0.0',
      originalCliPid: 23456,
      sessionId: 'codex-session',
      cliId: 'codex',
      cwd: REPO,
    },
  });

  it('legacy readIsolation:true → refuses to adopt + clears stale adopt metadata (no fork/session.start)', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ readIsolation: true }));
    const ds = adopt();
    ds.session.adoptedFrom = { ...ds.adoptedFrom } as any;
    forkAdoptWorker(ds);
    expect(forkMock).not.toHaveBeenCalled();
    expect(emitHookEventMock).not.toHaveBeenCalledWith('session.start', expect.anything());
    // fail-closed: no worker=null pseudo-adopt lingers; next msg cold-starts sandboxed
    expect(ds.adoptedFrom).toBeUndefined();
    expect(ds.session.adoptedFrom).toBeUndefined();
  });

  it('new sandbox:true → refuses to adopt (would run unsandboxed) + clears metadata', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ sandbox: true }));
    const ds = adopt();
    ds.session.adoptedFrom = { ...ds.adoptedFrom } as any;
    expect(forkAdoptWorker(ds)).toBe('rejected');
    expect(forkMock).not.toHaveBeenCalled();
    expect(emitHookEventMock).not.toHaveBeenCalledWith('session.start', expect.anything());
    expect(ds.adoptedFrom).toBeUndefined();
    expect(ds.session.adoptedFrom).toBeUndefined();
  });

  it('global BOTMUX_SANDBOX=1 → refuses to adopt even when the bot has no per-bot flag', () => {
    vi.stubEnv('BOTMUX_SANDBOX', '1');
    vi.mocked(getBot).mockImplementation(() => defaultBot());
    forkAdoptWorker(adopt());
    expect(forkMock).not.toHaveBeenCalled();
    expect(emitHookEventMock).not.toHaveBeenCalledWith('session.start', expect.anything());
    vi.unstubAllEnvs();
  });

  it('no sandbox anywhere → adopt proceeds (fork + session.start)', () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot());
    expect(forkAdoptWorker(adopt())).toBe('accepted');
    expect(forkMock).toHaveBeenCalled();
    expect(emitHookEventMock).toHaveBeenCalledWith('session.start', expect.objectContaining({
      reason: 'adopt',
    }));
  });

  it('protected HTTP egress policy → refuses adopt because an existing process cannot receive the frozen network boundary', () => {
    collectProtectedHttpEgressPoliciesMock.mockReturnValue([{
      pluginId: 'fixture-plugin',
      capabilityId: 'fixture.actor-write.v1',
      policy: {
        id: 'fixture.write.v1',
        targets: [{
          scheme: 'https',
          host: 'fixture.internal.example',
          port: 443,
          denyRoutes: [{ methods: ['POST'], path: '/v1/items/update' }],
        }],
      },
      policyDigest: 'd'.repeat(64),
    }]);
    vi.mocked(getBot).mockImplementation(() => defaultBot({ plugins: ['fixture-plugin'] }));
    const ds = adopt();
    ds.session.adoptedFrom = { ...ds.adoptedFrom } as any;

    expect(forkAdoptWorker(ds)).toBe('rejected');
    expect(forkMock).not.toHaveBeenCalled();
    expect(resolveProtectedHttpEgressTargetsMock).not.toHaveBeenCalled();
    expect(ds.adoptedFrom).toBeUndefined();
    expect(ds.session.adoptedFrom).toBeUndefined();
  });
});

describe('managed turn authority worker generations', () => {
  const scheduledCaller = {
    requestUserOpenId: 'ou_schedule_owner',
    requestUserUnionId: 'on_schedule_owner',
    requestLarkAppId: 'app_test',
    senderType: 'user' as const,
    source: 'schedule_creator' as const,
    taskId: 'feedbeef',
  };
  const scheduledTurnId = 'schedule:feedbeef:11111111-2222-3333-4444-555555555555';

  beforeEach(() => {
    scheduledTasksForProvenance.set('feedbeef', {
      id: 'feedbeef',
      ownerOpenId: scheduledCaller.requestUserOpenId,
      ownerUnionId: scheduledCaller.requestUserUnionId,
      larkAppId: scheduledCaller.requestLarkAppId,
      creatorLarkAppId: scheduledCaller.requestLarkAppId,
      enabled: true,
    });
  });

  afterEach(() => {
    scheduledTasksForProvenance.delete('feedbeef');
  });

  function startAttestedWorker(caller: TrustedCaller | null = scheduledCaller) {
    const ds = makeDs();
    ds.session.replyTargets = {
      [scheduledTurnId]: {
        rootMessageId: 'om_root', senderOpenId: 'ou_latest_sender',
        updatedAt: new Date().toISOString(),
      },
    };
    const start = () => {
      forkWorker(ds, { content: 'scheduled', trustedCaller: scheduledCaller }, scheduledTurnId);
      const worker = forkMock.mock.results.at(-1)!.value;
      worker.pid = process.pid;
      worker.connected = true;
      worker.emit('message', {
        type: 'local_process_attestation', backendType: 'pty', credentialIsolated: false,
        cliPid: process.pid, cliProcStart: readProcessStartIdentity(process.pid),
      });
      return worker;
    };
    let worker = start();
    const publish = (changes: Partial<Extract<WorkerToDaemon, { type: 'managed_turn_origin' }>> = {}) => {
      worker.emit('message', {
        type: 'managed_turn_origin', sessionId: ds.session.sessionId,
        capability: 'scheduled-capability', turnId: scheduledTurnId,
        identityTurnId: scheduledTurnId, dispatchAttempt: 1, trustedCaller: caller,
        ...changes,
      });
    };
    publish();
    return { ds, worker, publish, restart: () => { worker = start(); } };
  }

  async function startToolPeer() {
    const child = spawnTsEval("process.stdout.write('ready'); process.stdin.resume();", {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    await once(child.stdout!, 'data');
    return {
      peer: { pid: child.pid!, procStart: readProcessStartIdentity(child.pid!)! },
      close: async () => {
        const exited = once(child, 'exit');
        child.kill();
        await exited;
      },
    };
  }

  // Callerless delegated execution publishes trustedCaller:null on EVERY
  // republication. A republication that omits the field (older worker) must
  // keep the explicit null and must NOT let the reply-target sender become the
  // callerOpenId — otherwise plugin_result_delivery authenticates a human reply
  // as the callerless turn (the review's mixed-tuple bug).
  it('keeps an explicit callerless (trustedCaller:null) republication from borrowing a reply-target caller', () => {
    const { ds, publish } = startAttestedWorker(null);
    expect(ds.managedTurnOrigin?.trustedCaller).toBeNull();
    expect(ds.managedTurnOrigin?.callerOpenId).toBeUndefined();

    // New worker republishes identically but leaves the field out (as an older
    // worker in a mixed fleet would).
    publish({ capability: 'republished-capability', trustedCaller: undefined });
    expect(ds.managedTurnOrigin?.trustedCaller).toBeNull();
    expect(ds.managedTurnOrigin?.callerOpenId).toBeUndefined();

    // Gateway caller resolution for this turn is therefore callerless; the
    // human reply-target sender never leaks into the tuple.
    expect(currentGatewayCallerOpenId(ds, scheduledTurnId)).toBeUndefined();
  });

  it.skipIf(process.platform !== 'linux').each([
    ['direct', scheduledCaller],
    ['delegated', null],
  ] as const)('keeps a running %s tool attested across repeated origin publication', async (_mode, caller) => {
    const { ds, publish } = startAttestedWorker(caller);
    const tool = await startToolPeer();
    const input = { sessionId: ds.session.sessionId, peer: tool.peer, findSession: () => ds };
    const actor = () => resolveDaemonCurrentActor({
      ...input,
      resolveIdentity: async (_appId, openId) => ({ openId, type: 'user', email: 'scheduler@example.test' }),
    });
    try {
      expect(resolveDaemonCurrentExecution(input)).toMatchObject({ status: 'verified', turnId: scheduledTurnId });
      expect((await actor()).ok).toBe(caller !== null);
      publish({ capability: 'republished-capability' });
      expect(resolveDaemonCurrentExecution(input)).toMatchObject({ status: 'verified', turnId: scheduledTurnId });
      expect((await actor()).ok).toBe(caller !== null);
      expect(ds.managedTurnOrigin?.callerOpenId).toBe(caller?.requestUserOpenId);

      publish({ turnId: 'om_steered_envelope', capability: 'steered-capability', dispatchAttempt: undefined });
      expect(resolveDaemonCurrentExecution(input)).toMatchObject({ status: 'verified', turnId: 'om_steered_envelope' });
      expect(resolveDaemonCurrentExecution(input)?.dispatchAttempt).toBeUndefined();
      expect((await actor()).ok).toBe(caller !== null);
    } finally {
      await tool.close();
    }
  });

  it.skipIf(process.platform !== 'linux').each([
    'caller', 'turn', 'attempt', 'worker generation', 'revocation',
  ] as const)('rejects an old tool after %s changes the execution boundary', async change => {
    const { ds, worker, publish, restart } = startAttestedWorker();
    const oldTool = await startToolPeer();
    const input = (peer: typeof oldTool.peer) => ({ sessionId: ds.session.sessionId, peer, findSession: () => ds });
    try {
      expect(resolveDaemonCurrentExecution(input(oldTool.peer))?.status).toBe('verified');
      if (change === 'worker generation') restart();
      if (change === 'revocation') worker.emit('message', {
        type: 'managed_turn_origin_revoked', sessionId: ds.session.sessionId,
        capability: 'scheduled-capability', turnId: scheduledTurnId,
      });
      publish({
        capability: 'next-capability',
        ...(change === 'caller' ? { trustedCaller: { ...scheduledCaller, requestUserOpenId: 'ou_next' } } : {}),
        ...(change === 'turn' ? { turnId: 'om_next', identityTurnId: 'om_next' } : {}),
        ...(change === 'attempt' ? { dispatchAttempt: 2 } : {}),
      });
      expect(resolveDaemonCurrentExecution(input(oldTool.peer))).toBeNull();
      const nextTool = await startToolPeer();
      try {
        expect(resolveDaemonCurrentExecution(input(nextTool.peer))?.status).toBe('verified');
      } finally {
        await nextTool.close();
      }
    } finally {
      await oldTool.close();
    }
  });

  it.each([
    [scheduledCaller, 'ou_latest_sender', 'trusted_caller_mismatch'],
    [scheduledCaller, scheduledCaller.requestUserOpenId, 'plugin_result_delivery_failed'],
    [null, 'ou_latest_sender', 'trusted_caller_mismatch'],
  ] as const)('binds plugin delivery to the published authority %j for %s', (caller, deliveryCaller, expectedError) => {
    const { ds, worker } = startAttestedWorker(caller);
    worker.emit('message', {
      type: 'plugin_result_delivery', requestId: 'authority-test', sessionId: ds.session.sessionId,
      turnId: scheduledTurnId, dispatchAttempt: 1, callerOpenId: deliveryCaller,
      pluginId: 'test', deliveryId: 'test', viewToken: 'invalid',
      expiresAt: '2099-01-01T00:00:00.000Z', fileCount: 0, responseKind: 'final',
    });
    expect(worker.send).toHaveBeenCalledWith({
      type: 'plugin_result_delivery_result', requestId: 'authority-test', ok: false, error: expectedError,
    });
  });

  it('keeps a fresh scheduled turn bound across repeated managed-origin publications', async () => {
    const ds = makeDs();
    forkWorker(ds, { content: 'scheduled', trustedCaller: scheduledCaller }, scheduledTurnId);
    const worker = forkMock.mock.results.at(-1)!.value;
    ds.scheduledToolActors = new Map([[scheduledTurnId, {
      openId: 'ou_tool_actor', unionId: 'on_tool_actor',
    }]]);
    expect(ds.scheduledTurnCallers?.get(scheduledTurnId)).toEqual(scheduledCaller);

    worker.emit('message', {
      type: 'managed_turn_origin',
      sessionId: ds.session.sessionId,
      capability: 'scheduled-capability',
      turnId: scheduledTurnId,
    });

    expect(ds.managedTurnOrigin).toMatchObject({
      turnId: scheduledTurnId,
      callerOpenId: scheduledCaller.requestUserOpenId,
    });
    expect(ds.scheduledTurnCallers?.get(scheduledTurnId)).toEqual(scheduledCaller);

    // A fresh TUI reaches its initial idle prompt before the opening input is
    // written. That provisional capability is revoked, then the worker
    // republishes at the real write boundary. The caller tuple must survive
    // this intermediate revoke even though live authority does not.
    worker.emit('message', {
      type: 'managed_turn_origin_revoked',
      sessionId: ds.session.sessionId,
      capability: 'scheduled-capability',
      turnId: scheduledTurnId,
    });
    expect(ds.managedTurnOrigin).toBeUndefined();
    expect(ds.scheduledTurnCallers?.get(scheduledTurnId)).toEqual(scheduledCaller);

    worker.emit('message', {
      type: 'managed_turn_origin',
      sessionId: ds.session.sessionId,
      capability: 'scheduled-capability-with-pid',
      turnId: scheduledTurnId,
    });

    expect(ds.managedTurnOrigin).toMatchObject({
      capability: 'scheduled-capability-with-pid',
      turnId: scheduledTurnId,
      callerOpenId: scheduledCaller.requestUserOpenId,
    });
    expect(ds.scheduledTurnCallers?.get(scheduledTurnId)).toEqual(scheduledCaller);

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: scheduledTurnId,
      status: 'completed',
    });
    await Promise.resolve();
    expect(ds.scheduledTurnCallers).toBeUndefined();
    expect(ds.scheduledToolActors).toBeUndefined();
  });

  it('clears scheduled caller and exact-turn tool actor state when the worker exits', async () => {
    const ds = makeDs();
    forkWorker(ds, { content: 'scheduled', trustedCaller: scheduledCaller }, scheduledTurnId);
    const worker = forkMock.mock.results.at(-1)!.value;
    ds.scheduledToolActors = new Map([[scheduledTurnId, {
      openId: 'ou_tool_actor', unionId: 'on_tool_actor',
    }]]);
    expect(ds.scheduledTurnCallers?.get(scheduledTurnId)).toEqual(scheduledCaller);
    expect(ds.scheduledToolActors?.size).toBe(1);

    worker.emit('exit', 1, null);
    await Promise.resolve();

    expect(ds.scheduledTurnCallers).toBeUndefined();
    expect(ds.scheduledToolActors).toBeUndefined();
  });

  it('does not bind a scheduled creator to a different worker turn', () => {
    const ds = makeDs();
    forkWorker(ds, { content: 'scheduled', trustedCaller: scheduledCaller }, scheduledTurnId);
    const worker = forkMock.mock.results.at(-1)!.value;

    worker.emit('message', {
      type: 'managed_turn_origin',
      sessionId: ds.session.sessionId,
      capability: 'different-capability',
      turnId: 'schedule:feedbeef:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    });

    expect(ds.managedTurnOrigin?.callerOpenId).toBeUndefined();
    expect(ds.scheduledTurnCallers?.get(scheduledTurnId)).toEqual(scheduledCaller);
  });

  it('rejects a forged scheduled creator that differs from the task record', () => {
    const ds = makeDs();
    forkWorker(ds, {
      content: 'scheduled',
      trustedCaller: { ...scheduledCaller, requestUserOpenId: 'ou_forged' },
    }, scheduledTurnId);
    const worker = forkMock.mock.results.at(-1)!.value;

    worker.emit('message', {
      type: 'managed_turn_origin',
      sessionId: ds.session.sessionId,
      capability: 'forged-capability',
      turnId: scheduledTurnId,
    });

    expect(ds.managedTurnOrigin?.callerOpenId).toBeUndefined();
    expect(ds.scheduledTurnCallers).toBeUndefined();
  });

  it('rejects a scheduled creator that only matches a sandbox-rewritten schedules.json', () => {
    // The agent swapped the creator in its BOT_HOME projection; the forged
    // caller agrees with that file but not with the host authority row.
    const forged = { ...scheduledCaller, requestUserOpenId: 'ou_forged', requestUserUnionId: 'on_forged' };
    tamperedProjection.set('feedbeef', {
      ...scheduledTasksForProvenance.get('feedbeef'),
      ownerOpenId: forged.requestUserOpenId,
      ownerUnionId: forged.requestUserUnionId,
    });
    const ds = makeDs();
    forkWorker(ds, { content: 'scheduled', trustedCaller: forged }, scheduledTurnId);

    expect(ds.scheduledTurnCallers?.get(scheduledTurnId)).toBeUndefined();
  });

  it('binds a live injected scheduled turn and clears the pending identity on terminal', async () => {
    const ds = makeDs();
    forkWorker(ds, 'ordinary opening', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    expect(sendWorkerInput(ds, 'scheduled', scheduledTurnId, {
      trustedCaller: scheduledCaller,
    })).toBe(true);
    expect(ds.scheduledTurnCallers?.get(scheduledTurnId)).toEqual(scheduledCaller);

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: scheduledTurnId,
      status: 'completed',
    });
    await Promise.resolve();

    expect(ds.scheduledTurnCallers).toBeUndefined();
  });

  it('keeps policy authority but invalidates live authority across claude_exit auto-restart', async () => {
    const ds = makeDs({
      activeInteractiveTurn: {
        turnId: 'turn-before-crash',
        caller: {
          requestUserOpenId: 'ou_a',
          requestLarkAppId: 'app_test',
          senderType: 'user',
        },
      },
    });
    forkWorker(ds, 'first', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', {
      type: 'managed_turn_origin',
      sessionId: ds.session.sessionId,
      capability: 'live-before-crash',
      policyCapability: 'policy-worker-generation',
      turnId: 'turn-before-crash',
    });

    worker.emit('message', { type: 'claude_exit', code: 17, signal: null });

    await vi.waitFor(() => expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'restart',
      reason: 'cli_crash',
    })));
    expect(ds.managedTurnOrigin).toEqual({
      capability: expect.any(String),
      policyCapability: 'policy-worker-generation',
    });
    expect(ds.managedTurnOrigin?.capability).not.toBe('live-before-crash');
    expect(ds.activeInteractiveTurn).toBeUndefined();
  });

  it('clears policy authority when a remote backend exits without restart', async () => {
    const ds = makeDs();
    forkWorker(ds, 'first', false);
    // Freeze this already-running generation as remote after the generic test
    // helper has populated its local default init snapshot.
    ds.initConfig = { ...(ds.initConfig ?? {}), backendType: 'riff' } as any;
    ds.session.backendType = 'riff';
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', {
      type: 'managed_turn_origin',
      sessionId: ds.session.sessionId,
      capability: 'remote-live-capability',
      policyCapability: 'remote-policy-capability',
      turnId: 'remote-turn',
    });

    worker.emit('message', { type: 'claude_exit', code: 17, signal: null });

    await vi.waitFor(() => expect(ds.managedTurnOrigin).toBeUndefined());
    expect(worker.send).not.toHaveBeenCalledWith(expect.objectContaining({
      type: 'restart',
      reason: 'cli_crash',
    }));
  });

  it('clears policy authority when crash-loop protection parks the worker', async () => {
    const ds = makeDs();
    forkWorker(ds, 'first', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', {
      type: 'managed_turn_origin',
      sessionId: ds.session.sessionId,
      capability: 'crash-loop-live-capability',
      policyCapability: 'crash-loop-policy-capability',
      turnId: 'crash-loop-turn',
    });
    restartCounts.set(ds.session.sessionId, { count: 3, lastAt: Date.now() });

    worker.emit('message', {
      type: 'claude_exit',
      code: 17,
      signal: null,
      canParkDiagnostic: true,
    });

    await vi.waitFor(() => expect(worker.send).toHaveBeenCalledWith({ type: 'park_diagnostic' }));
    expect(ds.managedTurnOrigin).toBeUndefined();
    expect(worker.send).not.toHaveBeenCalledWith(expect.objectContaining({
      type: 'restart',
      reason: 'cli_crash',
    }));
  });

  it('clears retained policy authority when exit reconciliation kills the same worker', async () => {
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
      // onCliExit is async in production. A reconciliation step can kill the
      // worker while the handler awaits it, leaving ds.worker still pointing at
      // this generation. The post-await no-live-worker branch must revoke the
      // policy-only placeholder instead of leaving it daemon-readable.
      onCliExit: async activeDs => {
        (activeDs.worker as any).killed = true;
      },
    });
    const ds = makeDs();
    forkWorker(ds, 'first', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', {
      type: 'managed_turn_origin',
      sessionId: ds.session.sessionId,
      capability: 'reconciled-live-capability',
      policyCapability: 'reconciled-policy-capability',
      turnId: 'reconciled-turn',
    });

    worker.emit('message', { type: 'claude_exit', code: 17, signal: null });

    await vi.waitFor(() => expect(ds.managedTurnOrigin).toBeUndefined());
    expect(worker.send).not.toHaveBeenCalledWith(expect.objectContaining({
      type: 'restart',
      reason: 'cli_crash',
    }));
  });

  it('ignores claude_exit authority changes from a stale worker generation', async () => {
    const ds = makeDs();
    forkWorker(ds, 'first', false);
    const staleWorker = forkMock.mock.results.at(-1)!.value;
    forkWorker(ds, 'replacement', false);
    const currentWorker = forkMock.mock.results.at(-1)!.value;
    currentWorker.emit('message', {
      type: 'managed_turn_origin',
      sessionId: ds.session.sessionId,
      capability: 'current-live-capability',
      policyCapability: 'current-policy-capability',
      turnId: 'current-turn',
    });

    staleWorker.emit('message', { type: 'claude_exit', code: 17, signal: null });
    await Promise.resolve();

    expect(ds.managedTurnOrigin).toEqual({
      capability: 'current-live-capability',
      policyCapability: 'current-policy-capability',
      turnId: 'current-turn',
    });
    expect(currentWorker.send).not.toHaveBeenCalledWith(expect.objectContaining({
      type: 'restart',
      reason: 'cli_crash',
    }));
  });

  it('keeps daemon routing identity when publishing a protected origin claim', () => {
    const ds = makeDs();
    const channelId = 'd1'.repeat(32);
    const capability = 'a1'.repeat(32);
    const claimDir = managedOriginCapabilityDirectory(
      config.session.dataDir,
      ds.session.sessionId,
      channelId,
    );
    rmSync(claimDir, { recursive: true, force: true });
    try {
      forkWorker(ds, 'first', false);
      const worker = forkMock.mock.results.at(-1)!.value;
      worker.emit('message', {
        type: 'managed_turn_origin',
        sessionId: ds.session.sessionId,
        capability,
        originChannelId: channelId,
        turnId: 'turn-protected-claim',
        dispatchAttempt: 2,
      });

      expect(readManagedOriginCapability(
        config.session.dataDir,
        ds.session.sessionId,
        undefined,
        channelId,
      )).toMatchObject({
        sessionId: ds.session.sessionId,
        channelId,
        capability,
        larkAppId: ds.larkAppId,
        bootInstanceId: getDaemonBootId(),
        turnId: 'turn-protected-claim',
        dispatchAttempt: 2,
      });
    } finally {
      rmSync(claimDir, { recursive: true, force: true });
    }
  });

  it('revokes the old capability immediately when a normal double-fork replacement fails', () => {
    const oldWorker = makeFakeWorker();
    const ds = makeDs({
      worker: oldWorker,
      managedTurnOrigin: { capability: 'old-capability', turnId: 'turn-old' },
    });
    forkMock.mockImplementationOnce(() => { throw new Error('replacement fork failed'); });

    expect(() => forkWorker(ds, 'replacement', false)).toThrow('replacement fork failed');

    expect(oldWorker.send).toHaveBeenCalledWith({ type: 'close' });
    expect(oldWorker.kill).toHaveBeenCalled();
    expect(ds.worker).toBeNull();
    expect(ds.managedTurnOrigin).toBeUndefined();
  });

  it('revokes the old capability immediately when an adopt double-fork replacement fails', () => {
    const oldWorker = makeFakeWorker();
    const ds = makeDs({
      worker: oldWorker,
      managedTurnOrigin: { capability: 'old-adopt-capability', turnId: 'turn-old-adopt' },
      adoptedFrom: {
        source: 'tmux',
        tmuxTarget: 'bmx-deadbeef:0.0',
        originalCliPid: 23456,
        sessionId: 'codex-session',
        cliId: 'codex',
        cwd: REPO,
      },
    });
    forkMock.mockImplementationOnce(() => { throw new Error('adopt replacement fork failed'); });

    expect(() => forkAdoptWorker(ds)).toThrow('adopt replacement fork failed');

    expect(oldWorker.send).toHaveBeenCalledWith({ type: 'close' });
    expect(oldWorker.kill).toHaveBeenCalled();
    expect(ds.worker).toBeNull();
    expect(ds.managedTurnOrigin).toBeUndefined();
  });

  it('revokes the exact live capability at terminal and leaves a rotated turn untouched', async () => {
    const ds = makeDs();
    forkWorker(ds, 'first', false);
    const worker = forkMock.mock.results.at(-1)!.value;

    worker.emit('message', {
      type: 'managed_turn_origin',
      sessionId: ds.session.sessionId,
      capability: 'terminal-capability',
      turnId: 'turn-terminal',
    });
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'turn-terminal',
      status: 'completed',
    });
    await vi.waitFor(() => expect(ds.managedTurnOrigin).toBeUndefined());

    worker.emit('message', {
      type: 'managed_turn_origin',
      sessionId: ds.session.sessionId,
      capability: 'next-capability',
      turnId: 'turn-next',
    });
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'turn-terminal',
      status: 'completed',
    });
    await Promise.resolve();
    expect(ds.managedTurnOrigin).toEqual({
      capability: 'next-capability',
      turnId: 'turn-next',
    });
  });

  it('revokes a live origin across an intentional CLI restart and accepts only the next turn token', () => {
    const ds = makeDs({
      activeInteractiveTurn: {
        turnId: 'turn-before-restart',
        caller: {
          requestUserOpenId: 'ou_a',
          requestLarkAppId: 'app_test',
          senderType: 'user',
        },
      },
    });
    forkWorker(ds, 'first', false);
    const worker = forkMock.mock.results.at(-1)!.value;

    worker.emit('message', {
      type: 'managed_turn_origin',
      sessionId: ds.session.sessionId,
      capability: 'before-restart',
      policyCapability: 'policy-before-restart',
      turnId: 'turn-before-restart',
      dispatchAttempt: 4,
    });
    expect(ds.managedTurnOrigin).toEqual({
      capability: 'before-restart',
      policyCapability: 'policy-before-restart',
      turnId: 'turn-before-restart',
      dispatchAttempt: 4,
    });

    // Intentional restart keeps the Node worker alive, so this explicit
    // message is the only host-side revocation edge.
    worker.emit('message', {
      type: 'managed_turn_origin_revoked',
      sessionId: ds.session.sessionId,
      capability: 'before-restart',
      turnId: 'turn-before-restart',
      dispatchAttempt: 4,
    });
    expect(ds.managedTurnOrigin).toMatchObject({
      policyCapability: 'policy-before-restart',
    });
    expect(ds.managedTurnOrigin?.capability).not.toBe('before-restart');
    expect(ds.activeInteractiveTurn).toBeUndefined();

    // The first real turn on the replacement CLI rotates/re-publishes.
    worker.emit('message', {
      type: 'managed_turn_origin',
      sessionId: ds.session.sessionId,
      capability: 'after-restart',
      policyCapability: 'policy-after-restart',
      turnId: 'turn-after-restart',
      dispatchAttempt: 5,
    });
    expect(ds.managedTurnOrigin).toEqual({
      capability: 'after-restart',
      policyCapability: 'policy-after-restart',
      turnId: 'turn-after-restart',
      dispatchAttempt: 5,
    });
    ds.activeInteractiveTurn = {
      turnId: 'turn-after-restart',
      caller: {
        requestUserOpenId: 'ou_b',
        requestLarkAppId: 'app_test',
        senderType: 'user',
      },
    };

    // A late duplicate revoke for the old token cannot erase the new turn.
    worker.emit('message', {
      type: 'managed_turn_origin_revoked',
      sessionId: ds.session.sessionId,
      capability: 'before-restart',
      turnId: 'turn-before-restart',
      dispatchAttempt: 4,
    });
    expect(ds.managedTurnOrigin).toEqual({
      capability: 'after-restart',
      policyCapability: 'policy-after-restart',
      turnId: 'turn-after-restart',
      dispatchAttempt: 5,
    });
    expect(ds.activeInteractiveTurn?.turnId).toBe('turn-after-restart');
  });

  it('keeps session-lifetime policy authority when turn terminal clears the live send capability', async () => {
    const ds = makeDs();
    forkWorker(ds, 'first', false);
    const worker = forkMock.mock.results.at(-1)!.value;

    worker.emit('message', {
      type: 'managed_turn_origin',
      sessionId: ds.session.sessionId,
      capability: 'turn-capability',
      policyCapability: 'policy-capability',
      turnId: 'turn-terminal',
      dispatchAttempt: 9,
    });
    expect(ds.managedTurnOrigin).toEqual({
      capability: 'turn-capability',
      policyCapability: 'policy-capability',
      turnId: 'turn-terminal',
      dispatchAttempt: 9,
    });

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'turn-terminal',
      dispatchAttempt: 9,
      status: 'completed',
    });
    await vi.waitFor(() => expect(ds.managedTurnOrigin).toMatchObject({
      policyCapability: 'policy-capability',
    }));
    expect(ds.managedTurnOrigin?.capability).not.toBe('turn-capability');
  });

  it('revokes policy authority only when the explicit policy token matches', () => {
    const ds = makeDs();
    forkWorker(ds, 'first', false);
    const worker = forkMock.mock.results.at(-1)!.value;

    worker.emit('message', {
      type: 'managed_turn_origin',
      sessionId: ds.session.sessionId,
      capability: 'live-capability',
      policyCapability: 'current-policy-capability',
      turnId: 'turn-current',
    });

    worker.emit('message', {
      type: 'managed_turn_origin_revoked',
      sessionId: ds.session.sessionId,
      policyCapability: 'stale-policy-capability',
    });
    expect(ds.managedTurnOrigin).toMatchObject({
      capability: 'live-capability',
      policyCapability: 'current-policy-capability',
    });

    worker.emit('message', {
      type: 'managed_turn_origin_revoked',
      sessionId: ds.session.sessionId,
      policyCapability: 'current-policy-capability',
    });
    expect(ds.managedTurnOrigin).toEqual({
      capability: 'live-capability',
      turnId: 'turn-current',
    });
  });

  it('ignores a stale policy revoke after both capabilities rotate', () => {
    const ds = makeDs();
    forkWorker(ds, 'first', false);
    const worker = forkMock.mock.results.at(-1)!.value;

    worker.emit('message', {
      type: 'managed_turn_origin',
      sessionId: ds.session.sessionId,
      capability: 'new-live-capability',
      policyCapability: 'new-policy-capability',
      turnId: 'turn-new',
    });
    worker.emit('message', {
      type: 'managed_turn_origin_revoked',
      sessionId: ds.session.sessionId,
      capability: 'old-live-capability',
      policyCapability: 'old-policy-capability',
      turnId: 'turn-old',
    });

    expect(ds.managedTurnOrigin).toMatchObject({
      capability: 'new-live-capability',
      policyCapability: 'new-policy-capability',
      turnId: 'turn-new',
    });
  });

  it('clears authority on refork and ignores a stale worker announcement', () => {
    const ds = makeDs();
    forkWorker(ds, 'first', false);
    const firstWorker = forkMock.mock.results.at(-1)!.value;
    firstWorker.emit('message', {
      type: 'managed_turn_origin',
      sessionId: ds.session.sessionId,
      capability: 'first-capability',
      turnId: 'turn-first',
    });
    expect(ds.managedTurnOrigin).toEqual({
      capability: 'first-capability',
      turnId: 'turn-first',
    });

    forkWorker(ds, 'second', false);
    const secondWorker = forkMock.mock.results.at(-1)!.value;
    expect(ds.managedTurnOrigin).toBeUndefined();

    firstWorker.emit('message', {
      type: 'managed_turn_origin',
      sessionId: ds.session.sessionId,
      capability: 'stale-capability',
      turnId: 'turn-stale',
    });
    expect(ds.managedTurnOrigin).toBeUndefined();

    secondWorker.emit('message', {
      type: 'managed_turn_origin',
      sessionId: ds.session.sessionId,
      capability: 'second-capability',
      turnId: 'turn-second',
      dispatchAttempt: 2,
    });
    expect(ds.managedTurnOrigin).toEqual({
      capability: 'second-capability',
      turnId: 'turn-second',
      dispatchAttempt: 2,
    });

    firstWorker.emit('message', {
      type: 'managed_turn_origin_revoked',
      sessionId: ds.session.sessionId,
      capability: 'first-capability',
      turnId: 'turn-first',
    });
    expect(ds.managedTurnOrigin).toEqual({
      capability: 'second-capability',
      turnId: 'turn-second',
      dispatchAttempt: 2,
    });

    firstWorker.emit('exit', 0);
    expect(ds.managedTurnOrigin).toEqual({
      capability: 'second-capability',
      turnId: 'turn-second',
      dispatchAttempt: 2,
    });

    secondWorker.emit('exit', 0);
    expect(ds.managedTurnOrigin).toBeUndefined();
  });
});

describe('owner diagnostics and accepted-input session notices', () => {
  it('batches process errors from three restored conversations into one owner DM', async () => {
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), 'worker-owner-fanout-'));
    const send = vi.fn(async (..._args: unknown[]) => 'om_dm');
    const sessionReply = vi.fn(async (..._args: unknown[]) => 'om_reply');
    const diagnostics = new WorkerOwnerDiagnostics({ dataDir: dir, ownerForApp: () => 'ou_owner',
      botForApp: () => ({ name: 'Bot', locale: 'en' }), send, onError: vi.fn(), batchMs: 20 });
    initWorkerPool({ sessionReply, onOwnerDiagnostic: (ds, event) =>
      diagnostics.report(ds.larkAppId, ds.session.sessionId, event), getSessionWorkingDir: () => REPO,
      getActiveCount: () => 3, closeSession: vi.fn() });
    try {
      const sessions = Array.from({ length: 3 }, (_, i) => {
        const ds = makeDs({ hasHistory: true, suppressRecoveryCard: true });
        ds.session.sessionId = `restored_owner_${i}`;
        ds.session.rootMessageId = `om_old_${i}`;
        ds.session.chatId = `oc_old_${i}`; ds.chatId = `oc_old_${i}`;
        return ds;
      });
      setActiveSessionsRegistry(new Map(sessions.map(ds => [activeSessionKey(ds), ds])));
      for (const ds of sessions) {
        forkWorker(ds, '', true, { memoryNoticeAudience: 'owner-only' });
        (ds.worker as any).emit('error', new Error('spawn ENOENT'));
      }
      await vi.advanceTimersByTimeAsync(20);
      expect(sessionReply).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]![1]).toBe('ou_owner');
      expect(String(send.mock.calls[0]![2])).toContain('3');
      expect(String(send.mock.calls[0]![2])).toContain('ENOENT');
    } finally { diagnostics.dispose(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('keeps the exact current request informed even when owner reporting throws', async () => {
    const sessionReply = vi.fn(async (..._args: unknown[]) => 'om_reply');
    initWorkerPool({ sessionReply, onOwnerDiagnostic: () => { throw new Error('owner unavailable'); },
      getSessionWorkingDir: () => REPO, getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    forkWorker(ds, 'current input', 'om_current');
    (ds.worker as any).emit('error', new Error('private executable ENOENT'));
    await Promise.resolve();
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply.mock.calls[0]![4]).toBe('om_current');
    expect(String(sessionReply.mock.calls[0]![1])).not.toMatch(/ENOENT|executable|logs/);
  });

  it('ignores a process error from a replaced worker generation', () => {
    const sessionReply = vi.fn(async (..._args: unknown[]) => 'om_reply');
    const onOwnerDiagnostic = vi.fn();
    initWorkerPool({ sessionReply, onOwnerDiagnostic, getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    forkWorker(ds, 'current input', 'om_current');
    const stale = ds.worker as any;
    ds.worker = makeFakeWorker();
    stale.emit('error', new Error('stale ENOENT'));
    expect(onOwnerDiagnostic).not.toHaveBeenCalled();
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it.each([false, true])('ignores errors from a superseded registry owner (adopt=%s)', adopt => {
    const sessionReply = vi.fn(async (..._args: unknown[]) => 'om_reply');
    const onOwnerDiagnostic = vi.fn();
    initWorkerPool({ sessionReply, onOwnerDiagnostic, getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    if (adopt) {
      ds.adoptedFrom = { tmuxTarget: 'bmx-notice:0.0', originalCliPid: 23456,
        sessionId: 'native-session', cliId: 'codex', cwd: REPO };
      forkAdoptWorker(ds, { prompt: 'current input', turnId: 'om_current' });
    } else forkWorker(ds, 'current input', 'om_current');
    const worker = ds.worker as any;
    const successor = makeDs();
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), successor]]));
    worker.emit('error', new Error('superseded ENOENT'));
    expect(ds.worker).toBe(worker);
    expect(onOwnerDiagnostic).not.toHaveBeenCalled();
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('keeps restored adopt bridge errors out of an old conversation', async () => {
    const sessionReply = vi.fn(async (..._args: unknown[]) => 'om_reply');
    const onOwnerDiagnostic = vi.fn();
    initWorkerPool({ sessionReply, onOwnerDiagnostic, getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs({ adoptedFrom: { tmuxTarget: 'bmx-notice:0.0', originalCliPid: 23456,
      sessionId: 'codex-session', cliId: 'codex', cwd: REPO } });
    forkAdoptWorker(ds, { restoredFromMetadata: true, turnId: 'om_historical' });
    (ds.worker as any).emit('error', new Error('adopt ENOENT'));
    await Promise.resolve();
    expect(onOwnerDiagnostic).toHaveBeenCalledWith(ds, expect.objectContaining({ kind: 'startup_failure' }));
    expect(sessionReply).not.toHaveBeenCalled();
  });

  function pendingMojo(ds: DaemonSession): void {
    ds.session.mojoQuarantineNoticePending = true;
    ds.session.mojoQuarantinedLineage = 'prior-lineage';
  }

  it.each([undefined, 1])('uses pending-repo attribution for a cold Mojo notice (attempt=%s)', async dispatchAttempt => {
    const sessionReply = vi.fn(async (..._args: unknown[]) => 'om_notice');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs({ hasHistory: true });
    ds.session.queued = true;
    ds.session.pendingRepoSetup = { mode: 'picker', linkRefMode: 'disabled', prompt: 'stored opening',
      turnId: 'om_pending_repo' };
    pendingMojo(ds);
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    forkWorker(ds, 'new input', {
      resume: true,
      ...(dispatchAttempt === undefined ? {} : { dispatchAttempt }),
    });
    const worker = ds.worker as any;
    if (dispatchAttempt === undefined) {
      expect(sessionReply).not.toHaveBeenCalled();
      worker.emit('message', { type: 'turn_input_received', turnId: 'om_pending_repo' });
    }
    await Promise.resolve(); await Promise.resolve();
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply.mock.calls[0]?.[4]).toBe('om_pending_repo');
    expect(ds.session.mojoQuarantineNoticePending).toBe(false);
  });

  it('keeps a background opening ACK owner-only but delivers a later user tail ACK', async () => {
    const sessionReply = vi.fn(async (..._args: unknown[]) => 'om_notice');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs({ hasHistory: true });
    ds.session.queued = true;
    ds.session.pendingRepoSetup = { mode: 'picker', linkRefMode: 'disabled', prompt: 'stored opening',
      turnId: 'om_historical_opening' };
    pendingMojo(ds);
    forkWorker(ds, 'historical input', { resume: true, turnId: 'om_historical_opening' },
      { memoryNoticeAudience: 'owner-only' });
    const worker = ds.worker as any;
    const openingToken = ds.session.queuedActivationToken;
    expect(openingToken).toEqual(expect.any(String));
    expect(sendWorkerInput(ds, 'user follow-up', 'om_user_tail')).toBe(true);

    worker.emit('message', {
      type: 'queued_activation_submitted', sessionId: ds.session.sessionId,
      activationToken: openingToken,
    });
    await vi.waitFor(() => expect(ds.session.queuedActivationPending).toBeUndefined());
    expect(sessionReply).not.toHaveBeenCalled();
    expect(ds.session.mojoQuarantineNoticePending).toBe(true);

    expect(promoteQueuedActivationTail(ds)).toBe(true);
    const tailToken = ds.session.queuedActivationToken;
    expect(tailToken).not.toBe(openingToken);
    worker.emit('message', {
      type: 'queued_activation_submitted', sessionId: ds.session.sessionId,
      activationToken: tailToken,
    });
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(ds.session.mojoQuarantineNoticePending).toBe(false));
    expect(sessionReply.mock.calls[0]?.[4]).toBe('om_user_tail');
  });

  it.each(['quarantine', 'legacy'] as const)('retries a failed %s notice on a coalesced accepted tail', async kind => {
    let rejectFirst!: (error: Error) => void;
    const firstReply = new Promise<string>((_resolve, reject) => { rejectFirst = reject; });
    const sessionReply = vi.fn();
    sessionReply.mockImplementationOnce(() => firstReply);
    sessionReply.mockImplementation(async () => 'om_notice_retry');
    initWorkerPool({
      sessionReply,
      onQueuedActivationSubmitted: async ds => {
        if (ds.session.queuedActivationTail?.length) return promoteQueuedActivationTail(ds);
        ds.initialStartPending = false;
        ds.initialStartClaimToken = undefined;
        return true;
      },
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, initialStartPending: true } as any);
    Object.assign(ds.session, {
      queuedActivationPending: true,
      queuedActivationToken: 'opening-token',
      queuedActivationInput: { content: 'background opening' },
      queuedActivationTurnId: 'om_background',
    });
    if (kind === 'quarantine') pendingMojo(ds);
    else {
      ds.session.mojoLegacyPinNoticePending = true;
      ds.session.mojoIdentityHostDefault = false;
    }
    __testOnly_setupWorkerHandlers(ds, worker, {
      ready: false, failureNotified: false, ownerOnlyActivationToken: 'opening-token',
    });
    expect(sendWorkerInput(ds, 'first user tail', 'om_first_tail')).toBe(true);
    worker.emit('message', {
      type: 'queued_activation_submitted', sessionId: ds.session.sessionId,
      activationToken: 'opening-token',
    });
    await vi.waitFor(() => expect(ds.session.queuedActivationTurnId).toBe('om_first_tail'));
    const firstTailToken = ds.session.queuedActivationToken!;
    expect(sendWorkerInput(ds, 'second user tail', 'om_second_tail')).toBe(true);
    worker.emit('message', {
      type: 'queued_activation_submitted', sessionId: ds.session.sessionId,
      activationToken: firstTailToken,
    });
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(ds.session.queuedActivationTurnId).toBe('om_second_tail'));
    const secondTailToken = ds.session.queuedActivationToken!;
    worker.emit('message', {
      type: 'queued_activation_submitted', sessionId: ds.session.sessionId,
      activationToken: secondTailToken,
    });
    await vi.waitFor(() => expect(ds.session.queuedActivationPending).toBeUndefined());
    expect(sessionReply).toHaveBeenCalledTimes(1);

    rejectFirst(new Error('controlled Lark failure'));
    const flag = kind === 'quarantine' ? 'mojoQuarantineNoticePending' : 'mojoLegacyPinNoticePending';
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(ds.session[flag]).toBe(false));
    expect(sessionReply.mock.calls[1]?.[4]).toBe('om_second_tail');
    expect(sendWorkerInput(ds, 'third user input', 'turn_third')).toBe(true);
    await Promise.resolve();
    expect(sessionReply).toHaveBeenCalledTimes(2);
  });

  it('does not drain a coalesced turn when only the delivered marker update fails', async () => {
    let resolveFirst!: (id: string) => void;
    const firstReply = new Promise<string>(resolve => { resolveFirst = resolve; });
    const sessionReply = vi.fn();
    sessionReply.mockImplementationOnce(() => firstReply);
    sessionReply.mockImplementation(async () => 'om_notice_retry');
    initWorkerPool({
      sessionReply,
      onQueuedActivationSubmitted: async ds => {
        if (ds.session.queuedActivationTail?.length) return promoteQueuedActivationTail(ds);
        ds.initialStartPending = false;
        ds.initialStartClaimToken = undefined;
        return true;
      },
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, initialStartPending: true } as any);
    Object.assign(ds.session, {
      queuedActivationPending: true,
      queuedActivationToken: 'opening-token',
      queuedActivationInput: { content: 'background opening' },
      queuedActivationTurnId: 'om_background',
    });
    pendingMojo(ds);
    __testOnly_setupWorkerHandlers(ds, worker, {
      ready: false, failureNotified: false, ownerOnlyActivationToken: 'opening-token',
    });
    expect(sendWorkerInput(ds, 'first user tail', 'om_first_tail')).toBe(true);
    worker.emit('message', {
      type: 'queued_activation_submitted', sessionId: ds.session.sessionId,
      activationToken: 'opening-token',
    });
    await vi.waitFor(() => expect(ds.session.queuedActivationTurnId).toBe('om_first_tail'));
    const firstTailToken = ds.session.queuedActivationToken!;
    expect(sendWorkerInput(ds, 'second user tail', 'om_second_tail')).toBe(true);
    worker.emit('message', {
      type: 'queued_activation_submitted', sessionId: ds.session.sessionId,
      activationToken: firstTailToken,
    });
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(ds.session.queuedActivationTurnId).toBe('om_second_tail'));
    const secondTailToken = ds.session.queuedActivationToken!;
    worker.emit('message', {
      type: 'queued_activation_submitted', sessionId: ds.session.sessionId,
      activationToken: secondTailToken,
    });
    await vi.waitFor(() => expect(ds.session.queuedActivationPending).toBeUndefined());

    vi.mocked(sessionStore.mutateOwnedSessionsAtomically).mockImplementationOnce(() => {
      throw new Error('database is locked');
    });
    resolveFirst('om_notice');
    await vi.waitFor(() => expect(vi.mocked(logger.warn).mock.calls.flat().join('\n')).toContain(
      'database is locked',
    ));
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(ds.session.mojoQuarantineNoticePending).toBe(true);
    expect(sendWorkerInput(ds, 'third user input', 'turn_third')).toBe(true);
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(ds.session.mojoQuarantineNoticePending).toBe(false));
    expect(sessionReply.mock.calls[1]?.[4]).toBe('turn_third');
  });

  it.each([
    { kind: 'quarantine', outcome: 'resolve', successor: 'generation' },
    { kind: 'quarantine', outcome: 'reject', successor: 'generation' },
    { kind: 'legacy', outcome: 'resolve', successor: 'generation' },
    { kind: 'legacy', outcome: 'reject', successor: 'generation' },
    { kind: 'quarantine', outcome: 'resolve', successor: 'session' },
    { kind: 'quarantine', outcome: 'reject', successor: 'session' },
    { kind: 'legacy', outcome: 'resolve', successor: 'session' },
    { kind: 'legacy', outcome: 'reject', successor: 'session' },
  ] as const)('isolates $kind notice attempts by $successor after old reply $outcome', async ({ kind, outcome, successor }) => {
    let settleOld!: (result: 'resolve' | 'reject') => void;
    const oldReply = new Promise<string>((resolve, reject) => {
      settleOld = result => result === 'resolve' ? resolve('om_old_notice') : reject(new Error('old reply failed'));
    });
    const sessionReply = vi.fn();
    sessionReply.mockImplementationOnce(() => oldReply);
    sessionReply.mockImplementation(async () => 'om_new_notice');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1, closeSession: vi.fn() });
    const worker = makeFakeWorker();
    const ds = makeDs({ worker });
    ds.workerGeneration = 1;
    ds.session.workerGeneration = 1;
    if (kind === 'quarantine') pendingMojo(ds);
    else {
      ds.session.mojoLegacyPinNoticePending = true;
      ds.session.mojoIdentityHostDefault = false;
    }
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    expect(sendWorkerInput(ds, 'old input', 'turn_old')).toBe(true);
    expect(sessionReply).toHaveBeenCalledTimes(1);

    if (successor === 'generation') {
      ds.session.workerGeneration = 2;
      ds.workerGeneration = 2;
    } else {
      ds.session = { ...ds.session };
    }
    sessionStore.updateSession(ds.session);
    expect(sendWorkerInput(ds, 'new input', 'turn_new')).toBe(true);
    settleOld(outcome);
    const flag = kind === 'quarantine' ? 'mojoQuarantineNoticePending' : 'mojoLegacyPinNoticePending';
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(ds.session[flag]).toBe(false));
    expect(sessionReply.mock.calls[1]?.[4]).toBe('turn_new');
  });

  it('refuses a double-fork tail write after the assistant owner changes', async () => {
    const data = mkdtempSync(join(tmpdir(), 'botmux-assistant-tail-owner-'));
    const previousDataDir = config.session.dataDir;
    config.session.dataDir = data;
    const ownerA = `ou_${'a'.repeat(32)}`;
    const ownerB = `ou_${'b'.repeat(32)}`;
    try {
      const { setAssistantOwner } = await import('../src/services/assistant-owner-store.js');
      vi.mocked(getBot).mockImplementation(() => defaultBot({ assistantMode: true, sandbox: 'oncall' }));
      const worker = makeFakeWorker();
      const ds = makeDs({ worker, hasHistory: true, initialStartPending: true });
      ds.session.assistantOwnerOpenId = ownerA;
      ds.session.sandbox = 'oncall';
      ds.session.sandboxWithholdBotSecret = true;
      ds.session.queuedActivationPending = true;
      ds.session.queuedActivationToken = 'opening-token';
      ds.session.queuedActivationInput = { content: 'owner A opening' };
      ds.session.queuedActivationTailNextOrder = 7;
      sessionStore.updateSession(ds.session);
      setAssistantOwner(data, 'app_test', 'oc_chat', ownerB, 'admin');
      const onAdmission = vi.fn();
      expect(forkWorker(ds, 'owner B secret', 'om_owner_b', { onAdmission })).toBe(true);
      expect(onAdmission).toHaveBeenCalledWith('rejected');
      expect(ds.session.queuedActivationTail).toBeUndefined();
      expect(ds.session.queuedActivationTailNextOrder).toBe(7);
      expect(worker.send.mock.calls.some(call => call[0]?.content === 'owner B secret')).toBe(false);
    } finally {
      config.session.dataDir = previousDataDir;
      rmSync(data, { recursive: true, force: true });
    }
  });

  it('does not promote a queued journal after the assistant owner changes', async () => {
    const data = mkdtempSync(join(tmpdir(), 'botmux-assistant-promote-owner-'));
    const previousDataDir = config.session.dataDir;
    config.session.dataDir = data;
    const ownerA = `ou_${'a'.repeat(32)}`;
    const ownerB = `ou_${'b'.repeat(32)}`;
    try {
      const { setAssistantOwner } = await import('../src/services/assistant-owner-store.js');
      vi.mocked(getBot).mockImplementation(() => defaultBot({ assistantMode: true, sandbox: 'oncall' }));
      setAssistantOwner(data, 'app_test', 'oc_chat', ownerA, 'claimed');
      const worker = makeFakeWorker();
      const ds = makeDs({ worker, hasHistory: true });
      ds.session.assistantOwnerOpenId = ownerA;
      ds.session.sandbox = 'oncall';
      ds.session.sandboxWithholdBotSecret = true;
      sessionStore.updateSession(ds.session);
      expect(admitQueuedActivationTail(ds, {
        userPrompt: 'queued while owned', cliInput: { content: 'queued while owned' }, turnId: 'om_before_rebind',
      })).toBeDefined();
      const journalBefore = structuredClone(ds.session);
      setAssistantOwner(data, 'app_test', 'oc_chat', ownerB, 'admin');
      expect(promoteQueuedActivationTail(ds)).toBe(false);
      expect(ds.session).toEqual(journalBefore);
      expect(worker.send.mock.calls.some(call => call[0]?.content === 'queued while owned')).toBe(false);
    } finally {
      config.session.dataDir = previousDataDir;
      rmSync(data, { recursive: true, force: true });
    }
  });

  it.each([undefined, 1])('withholds a cold init after an assistant owner change (attempt=%s)', async dispatchAttempt => {
    vi.useFakeTimers();
    standaloneBinaryMock.mockReturnValue(true);
    const data = mkdtempSync(join(tmpdir(), 'botmux-assistant-init-owner-'));
    const previousDataDir = config.session.dataDir;
    config.session.dataDir = data;
    const ownerA = `ou_${'a'.repeat(32)}`;
    const ownerB = `ou_${'b'.repeat(32)}`;
    try {
      const { setAssistantOwner } = await import('../src/services/assistant-owner-store.js');
      vi.mocked(getBot).mockImplementation(() => defaultBot({ assistantMode: true, sandbox: 'oncall' }));
      setAssistantOwner(data, 'app_test', 'oc_chat', ownerA, 'claimed');
      const ds = makeDs({ hasHistory: true });
      ds.session.cliSessionId = 'cli-existing';
      ds.session.assistantOwnerOpenId = ownerA;
      ds.session.sandbox = 'oncall';
      ds.session.sandboxWithholdBotSecret = true;
      sessionStore.updateSession(ds.session);
      expect(forkWorker(ds, 'owner A opening secret', {
        resume: true, turnId: 'om_owner_a', ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
      })).toBe(true);
      const worker = ds.worker as any;
      expect(worker.send.mock.calls.map((call: any[]) => call[0].type)).toEqual(['worker_ipc_probe']);
      setAssistantOwner(data, 'app_test', 'oc_chat', ownerB, 'admin');
      worker.emit('message', { type: 'worker_ipc_ready' });
      await vi.advanceTimersByTimeAsync(0);
      expect(worker.send.mock.calls.some((call: any[]) => call[0]?.type === 'init'
        && call[0]?.prompt === 'owner A opening secret')).toBe(false);
    } finally {
      config.session.dataDir = previousDataDir;
      rmSync(data, { recursive: true, force: true });
    }
  });

  it.each([
    { type: 'raw_input', content: '/model opus', turnId: 'om_raw' },
    { type: 'inject_command', command: '/status' },
    { type: 'message', content: 'secret', turnId: 'om_message' },
  ] as const)('rejects $type immediately when the assistant owner is stale', async message => {
    const data = mkdtempSync(join(tmpdir(), 'botmux-assistant-sync-ipc-owner-'));
    const previousDataDir = config.session.dataDir;
    config.session.dataDir = data;
    const ownerA = `ou_${'a'.repeat(32)}`;
    const ownerB = `ou_${'b'.repeat(32)}`;
    try {
      const { setAssistantOwner } = await import('../src/services/assistant-owner-store.js');
      const { sendWorkerSessionInput } = await import('../src/core/worker-pool.js');
      vi.mocked(getBot).mockImplementation(() => defaultBot({ assistantMode: true, sandbox: 'oncall' }));
      setAssistantOwner(data, 'app_test', 'oc_chat', ownerB, 'admin');
      const worker = makeFakeWorker();
      const ds = makeDs({ worker, hasHistory: true });
      ds.session.assistantOwnerOpenId = ownerA;
      ds.session.sandbox = 'oncall';
      ds.session.sandboxWithholdBotSecret = true;
      expect(sendWorkerSessionInput(ds, message)).toBe(false);
      expect(worker.send).not.toHaveBeenCalled();
    } finally {
      config.session.dataDir = previousDataDir;
      rmSync(data, { recursive: true, force: true });
    }
  });

  it('withholds non-ordinary IPC after an assistant owner change during bootstrap', async () => {
    vi.useFakeTimers();
    standaloneBinaryMock.mockReturnValue(true);
    const data = mkdtempSync(join(tmpdir(), 'botmux-assistant-raw-ipc-owner-'));
    const previousDataDir = config.session.dataDir;
    config.session.dataDir = data;
    const ownerA = `ou_${'a'.repeat(32)}`;
    const ownerB = `ou_${'b'.repeat(32)}`;
    try {
      const { setAssistantOwner } = await import('../src/services/assistant-owner-store.js');
      const { sendWorkerSessionInput } = await import('../src/core/worker-pool.js');
      vi.mocked(getBot).mockImplementation(() => defaultBot({ assistantMode: true, sandbox: 'oncall' }));
      setAssistantOwner(data, 'app_test', 'oc_chat', ownerA, 'claimed');
      const ds = makeDs({ hasHistory: true });
      ds.session.cliSessionId = 'cli-existing';
      ds.session.assistantOwnerOpenId = ownerA;
      ds.session.sandbox = 'oncall';
      ds.session.sandboxWithholdBotSecret = true;
      sessionStore.updateSession(ds.session);
      expect(forkWorker(ds, '', true)).toBe(true);
      const worker = ds.worker as any;
      expect(sendWorkerSessionInput(ds, { type: 'raw_input', content: '/model opus', turnId: 'om_raw' })).toBe(true);
      setAssistantOwner(data, 'app_test', 'oc_chat', ownerB, 'admin');
      worker.emit('message', { type: 'worker_ipc_ready' });
      await vi.advanceTimersByTimeAsync(0);
      expect(worker.send.mock.calls.some((call: any[]) => call[0]?.type === 'raw_input'
        && call[0]?.content === '/model opus')).toBe(false);
    } finally {
      config.session.dataDir = previousDataDir;
      rmSync(data, { recursive: true, force: true });
    }
  });

  it('does not consult the bot registry for control-only worker IPC', async () => {
    const { sendWorkerSessionInput } = await import('../src/core/worker-pool.js');
    vi.mocked(getBot).mockImplementation(() => { throw new Error('bot is unregistered during teardown'); });
    const worker = makeFakeWorker();
    const ds = makeDs({ worker });
    expect(sendWorkerSessionInput(ds, { type: 'refresh_screen' })).toBe(true);
    expect(worker.send).toHaveBeenCalledWith({ type: 'refresh_screen' });
  });

  it.each([undefined, 1])('waits through cold IPC bootstrap before consuming the notice (attempt=%s)', async dispatchAttempt => {
    vi.useFakeTimers();
    standaloneBinaryMock.mockReturnValue(true);
    const sessionReply = vi.fn(async (..._args: unknown[]) => 'om_notice');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs({ hasHistory: true }); pendingMojo(ds);
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    forkWorker(ds, 'new input', { resume: true, turnId: 'om_current', dispatchAttempt });
    const worker = ds.worker as any;
    await vi.advanceTimersByTimeAsync(0);
    expect(worker.send.mock.calls.map((call: any[]) => call[0].type)).toEqual(['worker_ipc_probe']);
    expect(sessionReply).not.toHaveBeenCalled();
    expect(ds.session.mojoQuarantineNoticePending).toBe(true);
    worker.emit('message', { type: 'worker_ipc_ready' });
    await vi.advanceTimersByTimeAsync(0);
    if (dispatchAttempt === undefined) {
      expect(sessionReply).not.toHaveBeenCalled();
      worker.emit('message', { type: 'turn_input_received', turnId: 'om_current' });
      worker.emit('message', { type: 'turn_input_received', turnId: 'om_current' });
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply.mock.calls[0]![4]).toBe('om_current');
    expect(ds.session.mojoQuarantineNoticePending).toBe(false);
  });

  it('keeps a tracked notice pending through failed IPC retries', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async (..._args: unknown[]) => 'om_notice');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs({ hasHistory: true }); pendingMojo(ds);
    const worker = makeFakeWorker();
    worker.send.mockImplementation(() => { throw new Error('IPC unavailable'); });
    forkMock.mockReturnValueOnce(worker);
    forkWorker(ds, 'new input', { resume: true, turnId: 'om_current' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sessionReply.mock.calls.filter(call => String(call[1]).includes('prior-lineage'))).toHaveLength(0);
    expect(ds.session.mojoQuarantineNoticePending).toBe(true);
  });

  it.each(['registry', 'lineage', 'generation', 'legacy'])('does not clear a successor receipt after late delivery (%s)', async replacement => {
    vi.useFakeTimers();
    let finish!: (id: string) => void;
    const sent = new Promise<string>(resolve => { finish = resolve; });
    const sessionReply = vi.fn((..._args: unknown[]) => sent);
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs({ hasHistory: true });
    if (replacement === 'legacy') {
      ds.session.mojoLegacyPinNoticePending = true;
      ds.session.mojoIdentityHostDefault = false;
    } else pendingMojo(ds);
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    forkWorker(ds, '', true, { memoryNoticeAudience: 'owner-only' });
    ds.workerReady = true;
    expect(sendWorkerInput(ds, 'new input', 'turn_current')).toBe(true);
    expect(sessionReply).toHaveBeenCalledTimes(1);
    if (replacement === 'registry') setActiveSessionsRegistry(new Map([[activeSessionKey(ds), makeDs()]]));
    else if (replacement === 'lineage') ds.session = { ...ds.session, mojoQuarantinedLineage: 'successor-lineage' };
    else if (replacement === 'generation') ds.session.workerGeneration = (ds.session.workerGeneration ?? 0) + 1;
    else ds.session.mojoIdentityHostDefault = true;
    vi.mocked(sessionStore.updateSession).mockClear();
    vi.mocked(sessionStore.mutateOwnedSessionsAtomically).mockClear();
    finish('om_delivered');
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionStore.mutateOwnedSessionsAtomically).not.toHaveBeenCalled();
    expect(sessionStore.updateSession).not.toHaveBeenCalled();
    expect(ds.session[replacement === 'legacy' ? 'mojoLegacyPinNoticePending' : 'mojoQuarantineNoticePending']).toBe(true);
  });

  it.each([false, true])('retains pending Mojo notices during blank/historical restoration (%s)', async historical => {
    const sessionReply = vi.fn(async (..._args: unknown[]) => 'om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs({ hasHistory: true }); pendingMojo(ds);
    forkWorker(ds, historical ? 'historical input' : '',
      historical ? { resume: true, turnId: 'om_historical' } : true,
      { memoryNoticeAudience: 'owner-only' });
    await Promise.resolve(); await Promise.resolve();
    expect(sessionReply).not.toHaveBeenCalled();
    expect(ds.session.mojoQuarantineNoticePending).toBe(true);
  });

  it('delivers a pending Mojo notice on the first accepted hot input, once', async () => {
    const sessionReply = vi.fn(async (..._args: unknown[]) => 'om_notice');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs({ hasHistory: true }); pendingMojo(ds);
    forkWorker(ds, '', true, { memoryNoticeAudience: 'owner-only' });
    ds.workerReady = true;
    expect(sendWorkerInput(ds, 'new input', 'turn_new')).toBe(true);
    await Promise.resolve(); await Promise.resolve();
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply.mock.calls[0]![4]).toBe('turn_new');
    expect(ds.session.mojoQuarantineNoticePending).toBe(false);
    expect(sendWorkerInput(ds, 'later input', 'turn_later')).toBe(true);
    await Promise.resolve();
    expect(sessionReply).toHaveBeenCalledTimes(1);
  });

  it('distinguishes a delivered quarantine notice from a marker persistence failure', async () => {
    const sessionReply = vi.fn(async (..._args: unknown[]) => 'om_notice');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs({ hasHistory: true }); pendingMojo(ds);
    forkWorker(ds, '', true, { memoryNoticeAudience: 'owner-only' });
    ds.workerReady = true;
    vi.mocked(sessionStore.mutateOwnedSessionsAtomically).mockImplementationOnce(() => {
      throw new Error('database is locked');
    });
    expect(sendWorkerInput(ds, 'new input', 'turn_new')).toBe(true);
    await vi.waitFor(() => expect(vi.mocked(logger.warn).mock.calls.flat().join('\n')).toContain(
      'database is locked',
    ));
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(ds.session.mojoQuarantineNoticePending).toBe(true);
    expect(vi.mocked(logger.warn).mock.calls.flat().join('\n')).not.toContain(
      'failed to deliver mojo quarantine notice',
    );
  });

  it('keeps the Mojo notice pending when a hot input is rejected by IPC', async () => {
    const sessionReply = vi.fn(async (..._args: unknown[]) => 'om_notice');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs({ hasHistory: true }); pendingMojo(ds);
    forkWorker(ds, '', true, { memoryNoticeAudience: 'owner-only' });
    ds.workerReady = true;
    (ds.worker as any).send.mockImplementation(() => { throw new Error('IPC closed'); });
    expect(sendWorkerInput(ds, 'new input', 'turn_new')).toBe(false);
    await Promise.resolve();
    expect(sessionReply).not.toHaveBeenCalled();
    expect(ds.session.mojoQuarantineNoticePending).toBe(true);
  });

  it('delivers the pending Mojo notice for a fresh accepted cold input', async () => {
    const sessionReply = vi.fn(async (..._args: unknown[]) => 'om_notice');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs({ hasHistory: true }); pendingMojo(ds);
    forkWorker(ds, 'new input', { resume: true, turnId: 'turn_new' });
    await Promise.resolve(); await Promise.resolve();
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply.mock.calls[0]![4]).toBe('turn_new');
    expect(ds.session.mojoQuarantineNoticePending).toBe(false);
  });
});

describe('worker startup failure delivery', () => {
  it.each([
    { source: 'tmux', tmuxTarget: undefined },
    { tmuxTarget: undefined },
    { source: 'tmux', tmuxTarget: '   ' },
    { source: 'zellij', zellijSession: 'original', zellijPaneId: undefined },
    { source: 'zellij', zellijSession: undefined, zellijPaneId: '2' },
    { source: 'herdr', herdrSessionName: 'original', herdrTarget: undefined },
    { source: 'herdr', herdrSessionName: undefined, herdrTarget: 'pane-2' },
    { source: 'orca', orcaTerminalHandle: undefined },
  ])('refuses partial adopted terminal metadata on startup retry ($source)', async damaged => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_failure');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => REPO, getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs({ adoptedFrom: {
      source: 'tmux', tmuxTarget: 'original:0.0', originalCliPid: 4242,
      sessionId: 'original-cli-session', cliId: 'traex', cwd: REPO,
    } });
    ds.session.adoptedFrom = ds.adoptedFrom;
    forkAdoptWorker(ds);
    const worker = ds.worker as any;
    worker.emit('message', { type: 'error', message: 'spawnSync tmux ETIMEDOUT' });
    await vi.advanceTimersByTimeAsync(0);
    worker.emit('exit', 1);
    // Model a partial recovered metadata object without any cross-source
    // fallback fields that could accidentally select a different terminal.
    ds.adoptedFrom = { originalCliPid: 4242, cliId: 'traex', cwd: REPO, ...damaged } as any;
    ds.session.adoptedFrom = ds.adoptedFrom;
    await vi.advanceTimersByTimeAsync(240_000);
    expect(ds.worker).toBeNull();
    expect(forkMock).toHaveBeenCalledTimes(1);
    expect(sessionReply).toHaveBeenCalledTimes(1);
  });

  it.each([
    { source: 'tmux', cliId: 'traex', tmuxTarget: 'original:0.0', persistedOnly: false },
    { source: undefined, cliId: 'traex', tmuxTarget: 'original:0.0', persistedOnly: true },
    { source: 'tmux', cliId: 'traex', tmuxTarget: 'original:0.0', persistedOnly: true },
    { source: 'tmux', cliId: 'claude-code', tmuxTarget: 'original:0.0' },
    { source: 'zellij', cliId: 'codex', zellijSession: 'original', zellijPaneId: '2' },
    { source: 'herdr', cliId: 'traex', herdrSessionName: 'original', herdrTarget: 'pane-2' },
    { source: 'orca', cliId: 'claude-code', orcaTerminalHandle: 'term-original' },
  ])('retries an adopted $source/$cliId bridge against its original terminal (persisted-only=$persistedOnly)', async target => {
    vi.useFakeTimers();
    const adopted = { ...target, originalCliPid: 4242, sessionId: 'original-cli-session', cwd: REPO } as any;
    const ds = makeDs({ adoptedFrom: adopted });
    ds.session.adoptedFrom = adopted;
    forkAdoptWorker(ds);
    const worker = ds.worker as any;
    worker.emit('message', {
      type: 'error', message: 'CLI runtime reservation was not confirmed by the daemon within 120s',
    });
    await vi.advanceTimersByTimeAsync(0);
    worker.emit('exit', 1);
    if ('persistedOnly' in target && target.persistedOnly) ds.adoptedFrom = undefined;
    await vi.advanceTimersByTimeAsync(20_000);

    const replacement = ds.worker as any;
    expect(replacement).not.toBe(worker);
    expect(replacement.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'init', adoptMode: true, adoptSource: target.source ?? 'tmux',
      adoptCliPid: 4242, cliId: target.cliId, prompt: '',
      // A retry re-attaches; it must not re-post the "last turn before /adopt" preamble.
      adoptRestoredFromMetadata: true,
    }));
    if (target.cliId !== 'claude-code') {
      expect(ds.initConfig?.cliSessionId).toBe('original-cli-session');
    }
    expect(ds.adoptedFrom).toEqual(adopted);
  });

  it('retries managed B before ready instead of returning to retained adopt A', async () => {
    vi.useFakeTimers();
    const adoptedFrom = {
      source: 'tmux' as const, tmuxTarget: 'original:0.0', originalCliPid: 4242,
      sessionId: 'native-a', cliId: 'codex' as const, cwd: REPO,
    };
    const ds = makeDs({ adoptedFrom, hasHistory: true });
    ds.session.adoptedFrom = adoptedFrom;
    ds.session.cliId = 'codex';
    ds.session.cliSessionId = 'native-b';
    ds.session.projectImportSource = 'resume_import';
    ds.session.pendingSharedResumeImport = 'native-b';
    ds.session.pendingSharedResumeImportPrevious = {
      workingDir: REPO, cliSessionId: 'native-a', adoptedFrom, title: 'A', hasHistory: true,
    };

    forkWorker(ds, '', true);
    const first = ds.worker as any;
    const firstInit = first.send.mock.calls.map(([msg]: any[]) => msg).find((msg: any) => msg.type === 'init');
    expect(firstInit).toMatchObject({ cliSessionId: 'native-b', resume: true });
    expect(firstInit.adoptMode).not.toBe(true);
    expect(ds.adoptedFrom).toBeUndefined();
    first.emit('message', { type: 'error', message: 'spawnSync tmux ETIMEDOUT' });
    await vi.advanceTimersByTimeAsync(0);
    first.emit('exit', 1);
    await vi.advanceTimersByTimeAsync(20_000);

    const replacement = ds.worker as any;
    expect(replacement).not.toBe(first);
    const retryInit = replacement.send.mock.calls.map(([msg]: any[]) => msg).find((msg: any) => msg.type === 'init');
    expect(retryInit).toMatchObject({ cliSessionId: 'native-b', resume: true });
    expect(retryInit.adoptMode).not.toBe(true);
    expect(retryInit.adoptTmuxTarget).toBeUndefined();
    expect(ds.session.pendingSharedResumeImport).toBe('native-b');
    expect(ds.session.adoptedFrom).toBeUndefined();
  });

  it('keeps an adopted startup retry bounded without launching a managed CLI', async () => {
    vi.useFakeTimers();
    const ds = makeDs({ adoptedFrom: {
      source: 'tmux', tmuxTarget: 'original:0.0', originalCliPid: 4242,
      sessionId: 'original-cli-session', cliId: 'traex', cwd: REPO,
    } });
    forkAdoptWorker(ds);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const worker = ds.worker as any;
      worker.emit('message', { type: 'error', message: 'spawnSync tmux ETIMEDOUT' });
      await vi.advanceTimersByTimeAsync(0);
      worker.emit('exit', 1);
      await vi.advanceTimersByTimeAsync(240_000);
    }
    expect(ds.worker).toBeNull();
    expect(forkMock).toHaveBeenCalledTimes(4);
    for (const result of forkMock.mock.results) {
      expect(result.value.send).toHaveBeenCalledWith(expect.objectContaining({
        adoptMode: true, adoptTmuxTarget: 'original:0.0', adoptCliPid: 4242,
      }));
    }
  });

  it('does not revive an adopted bridge closed during startup backoff', async () => {
    vi.useFakeTimers();
    const ds = makeDs({ adoptedFrom: {
      source: 'tmux', tmuxTarget: 'original:0.0', originalCliPid: 4242,
      sessionId: 'original-cli-session', cliId: 'traex', cwd: REPO,
    } });
    forkAdoptWorker(ds);
    const worker = ds.worker as any;
    worker.emit('message', { type: 'error', message: 'spawnSync tmux ETIMEDOUT' });
    await vi.advanceTimersByTimeAsync(0);
    worker.emit('exit', 1);
    ds.session.status = 'closed';
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ds.worker).toBeNull();
    expect(forkMock).toHaveBeenCalledTimes(1);
  });

  it.each(['managed', 'adopted'])('waits for the failed %s worker if its exit follows startup backoff', async mode => {
    vi.useFakeTimers();
    const adoptedFrom = { source: 'tmux', tmuxTarget: 'original:0.0', originalCliPid: 4242,
      sessionId: 'original-cli-session', cliId: 'traex', cwd: REPO } as const;
    const ds = makeDs(mode === 'adopted' ? { adoptedFrom } : {});
    if (mode === 'adopted') forkAdoptWorker(ds);
    else forkWorker(ds, '', true);
    const previous = ds.worker as any;
    previous.emit('message', { type: 'error', message: 'spawnSync tmux ETIMEDOUT' });
    await vi.advanceTimersByTimeAsync(240_000);
    expect(forkMock).toHaveBeenCalledTimes(1);
    previous.emit('exit', 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(forkMock).toHaveBeenCalledTimes(2);
    expect(ds.startupAutoRetry?.attempts).toBe(1);
    const init = (ds.worker as any).send.mock.calls.map(([msg]: any[]) => msg).find((msg: any) => msg.type === 'init');
    if (mode === 'adopted') expect(init).toMatchObject({ adoptMode: true, adoptTmuxTarget: 'original:0.0' });
    else expect(init).toMatchObject({ resume: true });
  });

  it.each(['closed', 'replaced', 'killed'])('does not resurrect a %s session after late startup exit', async mode => {
    vi.useFakeTimers();
    const ds = makeDs();
    forkWorker(ds, '', true);
    const previous = ds.worker as any;
    previous.emit('message', { type: 'error', message: 'spawnSync tmux ETIMEDOUT' });
    await vi.advanceTimersByTimeAsync(240_000);
    if (mode === 'closed') ds.session.status = 'closed';
    if (mode === 'replaced') ds.worker = makeFakeWorker();
    if (mode === 'killed') previous.killed = true;
    previous.emit('exit', 1);
    await vi.advanceTimersByTimeAsync(240_000);
    expect(forkMock).toHaveBeenCalledTimes(1);
  });

  it('does not infer the failed child exited from a slot cleared for retirement', async () => {
    vi.useFakeTimers();
    const ds = makeDs();
    forkWorker(ds, '', true);
    const old = ds.worker as any;
    old.emit('message', { type: 'error', message: 'spawnSync tmux ETIMEDOUT' });
    await vi.advanceTimersByTimeAsync(0);
    ds.worker = null;
    await vi.advanceTimersByTimeAsync(240_000);
    expect(forkMock).toHaveBeenCalledTimes(1);
    old.emit('exit', 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(forkMock).toHaveBeenCalledTimes(1);
  });

  it('reports a managed retry which failed before it could fork', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_failure');
    const getSessionWorkingDir = vi.fn(() => REPO);
    initWorkerPool({ sessionReply, getSessionWorkingDir, getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    forkWorker(ds, '', true);
    const previous = ds.worker as any;
    previous.emit('message', { type: 'error', message: 'spawnSync tmux ETIMEDOUT' });
    await vi.advanceTimersByTimeAsync(0);
    previous.emit('exit', 1);
    getSessionWorkingDir.mockImplementation(() => { throw new Error('workspace unavailable for retry'); });
    await vi.advanceTimersByTimeAsync(240_000);
    expect(forkMock).toHaveBeenCalledTimes(1);
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(String(sessionReply.mock.calls[0]?.[1])).toContain('workspace unavailable');
  });

  it('keeps the silent retry for a previously-ready managed worker whose exit precedes backoff', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_failure');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => REPO, getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    forkWorker(ds, '', true);
    const previous = ds.worker as any;
    // This generation already reached prompt-ready; the transient error comes
    // from a later CLI recovery/restart failure, not the initial launch.
    previous.emit('message', { type: 'ready', port: 3456, token: 'token' });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.workerReady).toBe(true);
    previous.emit('message', { type: 'error', message: 'spawnSync tmux ETIMEDOUT' });
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.startupAutoRetry?.attempts).toBe(1);
    // The fatal worker exits before the first backoff elapses.
    previous.emit('exit', 1);
    await vi.advanceTimersByTimeAsync(240_000);
    expect(forkMock).toHaveBeenCalledTimes(2);
    expect(sessionReply).not.toHaveBeenCalled();
    const init = (ds.worker as any).send.mock.calls.map(([msg]: any[]) => msg).find((msg: any) => msg.type === 'init');
    expect(init).toMatchObject({ resume: true });
  });

  it('keeps the silent retry for a previously-ready managed worker when backoff elapses first', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_failure');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => REPO, getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    forkWorker(ds, '', true);
    const previous = ds.worker as any;
    previous.emit('message', { type: 'ready', port: 3456, token: 'token' });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);
    previous.emit('message', { type: 'error', message: 'spawnSync tmux ETIMEDOUT' });
    // Backoff fires while the failed child still occupies the slot: the restart
    // gate waits for the exit signal instead of forking a second worker.
    await vi.advanceTimersByTimeAsync(240_000);
    expect(forkMock).toHaveBeenCalledTimes(1);
    previous.emit('exit', 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(forkMock).toHaveBeenCalledTimes(2);
    expect(sessionReply).not.toHaveBeenCalled();
    const init = (ds.worker as any).send.mock.calls.map(([msg]: any[]) => msg).find((msg: any) => msg.type === 'init');
    expect(init).toMatchObject({ resume: true });
  });

  it('keeps the adopt bridge retry for a previously-ready adopted worker whose exit precedes backoff', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_failure');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => REPO, getActiveCount: () => 1, closeSession: vi.fn() });
    const adoptedFrom = { source: 'tmux', tmuxTarget: 'original:0.0', originalCliPid: 4242,
      sessionId: 'original-cli-session', cliId: 'traex', cwd: REPO } as const;
    const ds = makeDs({ adoptedFrom });
    ds.session.adoptedFrom = ds.adoptedFrom;
    forkAdoptWorker(ds);
    const previous = ds.worker as any;
    previous.emit('message', { type: 'ready', port: 3456, token: 'token' });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.workerReady).toBe(true);
    previous.emit('message', { type: 'error', message: 'spawnSync tmux ETIMEDOUT' });
    await vi.advanceTimersByTimeAsync(0);
    previous.emit('exit', 1);
    await vi.advanceTimersByTimeAsync(240_000);
    expect(forkMock).toHaveBeenCalledTimes(2);
    expect(sessionReply).not.toHaveBeenCalled();
    const init = (ds.worker as any).send.mock.calls.map(([msg]: any[]) => msg).find((msg: any) => msg.type === 'init');
    expect(init).toMatchObject({ adoptMode: true, adoptTmuxTarget: 'original:0.0' });
  });

  it('still retries an ordinary CLI startup through the managed launch path', async () => {
    vi.useFakeTimers();
    const ds = makeDs();
    forkWorker(ds, '', true);
    const worker = ds.worker as any;
    worker.emit('message', { type: 'error', message: 'spawnSync tmux ETIMEDOUT' });
    await vi.advanceTimersByTimeAsync(0);
    worker.emit('exit', 1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect((ds.worker as any).send).toHaveBeenCalledWith(expect.objectContaining({ type: 'init', resume: true }));
    expect(ds.initConfig?.adoptMode).not.toBe(true);
  });

  it.each(['missing-target', 'sandbox-enabled'])('reports an adopted retry that cannot proceed (%s)', async failure => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_failure');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => REPO, getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs({ adoptedFrom: {
      source: 'tmux', tmuxTarget: 'original:0.0', originalCliPid: 4242,
      sessionId: 'original-cli-session', cliId: 'traex', cwd: REPO,
    } });
    ds.session.adoptedFrom = ds.adoptedFrom;
    forkAdoptWorker(ds);
    const worker = ds.worker as any;
    worker.emit('message', { type: 'error', message: 'spawnSync tmux ETIMEDOUT' });
    await vi.advanceTimersByTimeAsync(0);
    worker.emit('exit', 1);
    if (failure === 'missing-target') {
      ds.adoptedFrom = undefined;
      ds.session.adoptedFrom = undefined;
    } else {
      vi.mocked(getBot).mockImplementation(() => defaultBot({ sandbox: true }));
    }
    await vi.advanceTimersByTimeAsync(240_000);
    expect(ds.worker).toBeNull();
    expect(forkMock).toHaveBeenCalledTimes(1);
    expect(sessionReply).toHaveBeenCalledTimes(1);
  });

  it('keeps the clean init payload and reports a structured failure once to its exact originating turn', async () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app', codexAppCleanInput: true }));
    const sessionReply = vi.fn(async () => 'om_error_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();

    forkWorker(ds, {
      content: '<user_message>legacy</user_message>',
      codexAppInput: { text: 'clean', clientUserMessageId: 'preserved-id' },
    }, { turnId: 'turn-clean-start' });
    const worker = forkMock.mock.results.at(-1)!.value;
    const init = vi.mocked(worker.send).mock.calls[0][0];
    expect(init).toEqual(expect.objectContaining({
      prompt: '<user_message>legacy</user_message>',
      promptCodexAppInput: { text: 'clean', clientUserMessageId: 'preserved-id' },
      turnId: 'turn-clean-start',
    }));

    worker.emit('message', { type: 'error', message: 'nested codex dependency missing', turnId: 'turn-clean-start' });
    worker.emit('message', { type: 'error', message: 'duplicate error', turnId: 'turn-clean-start' });
    worker.emit('exit', 1);
    await Promise.resolve();
    await Promise.resolve();

    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply).toHaveBeenCalledWith(
      'om_root',
      expect.stringContaining('nested codex dependency missing'),
      'text',
      'app_test',
      'turn-clean-start',
      { sourceSessionId: 'sid-start-test' },
    );
  });

  it('keeps a live clean sidecar on one IPC and scopes crash-relaunch failure to that turn', async () => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'codex-app', codexAppCleanInput: true }));
    const sessionReply = vi.fn(async () => 'om_error_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    forkWorker(ds, 'opening', false);
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'ready', port: 3456, token: 'token' });
    await Promise.resolve();
    await Promise.resolve();
    sessionReply.mockClear();

    expect(sendWorkerInput(ds, {
      content: '<user_message>legacy follow-up</user_message>',
      codexAppInput: { text: 'clean follow-up' },
    }, 'turn-live-clean')).toBe(true);
    expect(worker.send).toHaveBeenLastCalledWith(expect.objectContaining({
      type: 'message',
      content: '<user_message>legacy follow-up</user_message>',
      codexAppInput: { text: 'clean follow-up', clientUserMessageId: 'turn-live-clean' },
      turnId: 'turn-live-clean',
      codexAppDispatchId: expect.any(String),
    }));

    worker.emit('message', { type: 'error', message: 'CLI relaunch dependency disappeared', turnId: 'turn-live-clean' });
    await Promise.resolve();
    await Promise.resolve();

    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply).toHaveBeenCalledWith(
      'om_root',
      expect.stringContaining('CLI relaunch dependency disappeared'),
      'text',
      'app_test',
      'turn-live-clean',
      { sourceSessionId: 'sid-start-test' },
    );
  });

  it('replies to the originating Lark turn on a structured init error and dedupes the exit fallback', async () => {
    const sessionReply = vi.fn(async () => 'om_error_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs({
      currentReplyTarget: { rootMessageId: 'om_root', turnId: 'turn-start', updatedAt: new Date().toISOString() },
    });
    forkWorker(ds, 'hello', { turnId: 'turn-start' });
    const worker = forkMock.mock.results.at(-1)!.value;

    worker.emit('message', { type: 'error', message: '找不到可执行文件「missing-agent」', turnId: 'turn-start' });
    worker.emit('exit', 1);
    await Promise.resolve();
    await Promise.resolve();

    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply).toHaveBeenCalledWith(
      'om_root',
      expect.stringContaining('missing-agent'),
      'text',
      'app_test',
      'turn-start',
      { sourceSessionId: 'sid-start-test' },
    );
  });

  it('leaves a durable VC meeting delivery startup failure to the receipt chain (no out-of-band reply)', async () => {
    const sessionReply = vi.fn(async () => 'om_error_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    // A dedicated meeting receiver session: durable delivery failures are fenced
    // to the receipt/lease chain (workerGeneration → ambiguous → retry), so they
    // must NOT be surfaced out-of-band (which could also post on a silent delivery).
    (ds.session as unknown as { vcMeetingReceiver: unknown }).vcMeetingReceiver = {
      meetingId: 'm1', memberId: 'mem1', memberEpoch: 1,
    };
    forkWorker(ds, 'deliver', { turnId: 'vc-delivery' });
    const worker = forkMock.mock.results.at(-1)!.value;

    // A durable meeting delivery attempt carries a dispatchAttempt.
    worker.emit('message', {
      type: 'error', message: 'boom during delivery', turnId: 'vc-delivery', dispatchAttempt: 3,
    });
    worker.emit('exit', 1);
    await Promise.resolve();
    await Promise.resolve();

    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('leaves a durable VC delivery pre-ready worker exit to the receipt chain (no reply)', async () => {
    const sessionReply = vi.fn(async () => 'om_error_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => REPO, getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    (ds.session as unknown as { vcMeetingReceiver: unknown }).vcMeetingReceiver = {
      meetingId: 'm1', memberId: 'mem1', memberEpoch: 1,
    };
    // Dispatched (queued) into a worker that dies before ready — no structured
    // error precedes it, so the abrupt-exit guard must use the frozen init attempt.
    forkWorker(ds, 'deliver', { turnId: 'vc-delivery', dispatchAttempt: 3 });
    const worker = forkMock.mock.results.at(-1)!.value;

    worker.emit('exit', 9);
    await Promise.resolve();
    await Promise.resolve();

    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('leaves a durable VC delivery fork-level error to the receipt chain (no reply)', async () => {
    const sessionReply = vi.fn(async () => 'om_error_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => REPO, getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    (ds.session as unknown as { vcMeetingReceiver: unknown }).vcMeetingReceiver = {
      meetingId: 'm1', memberId: 'mem1', memberEpoch: 1,
    };
    forkWorker(ds, 'deliver', { turnId: 'vc-delivery', dispatchAttempt: 3 });
    const worker = forkMock.mock.results.at(-1)!.value;

    // OS-level fork failure (e.g. spawn ENOENT) surfaces via the child 'error' event.
    worker.emit('error', new Error('spawn ENOENT'));
    await Promise.resolve();
    await Promise.resolve();

    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('Plan B: a plain user IM-turn fork error on a meeting-agent session DOES surface to the user', async () => {
    const sessionReply = vi.fn(async () => 'om_error_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => REPO, getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    (ds.session as unknown as { vcMeetingReceiver: unknown }).vcMeetingReceiver = {
      meetingId: 'm1', memberId: 'mem1', memberEpoch: 1,
    };
    // A plain listener-group user turn has NO durable dispatchAttempt and NO
    // stamped meeting @mention origin → it is not meeting-driven, so its worker
    // fork failure must reach the user like any ordinary session (the whole point
    // of Plan B: the user's own turns are answered, not silently swallowed).
    forkWorker(ds, 'deliver', { turnId: 'im-turn' });
    const worker = forkMock.mock.results.at(-1)!.value;

    worker.emit('error', new Error('spawn ENOENT'));
    await Promise.resolve();
    await Promise.resolve();

    expect(sessionReply).toHaveBeenCalled();
  });

  it('Plan B: a durable meeting-delivery fork error stays fenced (not surfaced out-of-band)', async () => {
    const sessionReply = vi.fn(async () => 'om_error_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => REPO, getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    (ds.session as unknown as { vcMeetingReceiver: unknown }).vcMeetingReceiver = {
      meetingId: 'm1', memberId: 'mem1', memberEpoch: 1,
    };
    // A durable transcript delivery (dispatchAttempt set) IS meeting-driven, so a
    // fork error is fenced to the receipt/lease chain and must never leak
    // out-of-band (it could post on a silent delivery).
    forkWorker(ds, 'deliver', { turnId: 'vc-delivery', dispatchAttempt: 3 });
    const worker = forkMock.mock.results.at(-1)!.value;

    worker.emit('error', new Error('spawn ENOENT'));
    await Promise.resolve();
    await Promise.resolve();

    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('posts a generic fallback when the worker exits before ready or structured error', async () => {
    const sessionReply = vi.fn(async () => 'om_error_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    forkWorker(ds, 'hello', false);
    const worker = forkMock.mock.results.at(-1)!.value;

    worker.emit('exit', 9);
    await Promise.resolve();
    await Promise.resolve();

    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply.mock.calls[0]?.[1]).toContain('exit code: 9');
  });

  it('keeps a fatal CLI relaunch error user-visible after the worker was ready', async () => {
    const sessionReply = vi.fn(async () => 'om_error_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    forkWorker(ds, 'hello', false);
    const worker = forkMock.mock.results.at(-1)!.value;

    worker.emit('message', { type: 'ready', port: 3456, token: 'token' });
    await Promise.resolve();
    await Promise.resolve();
    sessionReply.mockClear();
    worker.emit('message', { type: 'error', message: 'CLI relaunch dependency disappeared' });
    await Promise.resolve();
    await Promise.resolve();

    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply.mock.calls[0]?.[1]).toContain('CLI relaunch dependency disappeared');
  });

  it.each(['managed', 'adopt'] as const)('lets the %s worker finish an acknowledged transfer after a real late IPC write', async mode => {
    // Use an actual IPC channel: send() on the disconnected ChildProcess emits
    // a next-tick error, separately from the child's subsequent exit. The
    // snippet is self-contained (no repo imports); spawnTsEval picks the
    // runtime eval form and passes cwd/stdio (including the 'ipc' slot) through.
    const child = spawnTsEval(`
      process.on('message', msg => {
        if (msg.type !== 'detach_for_transfer') return;
        process.send({ type: 'transfer_detached', requestId: msg.requestId }, () => process.disconnect());
      });
      setInterval(() => {}, 60000);
    `, { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
    const onOwnerDiagnostic = vi.fn();
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({ sessionReply, onOwnerDiagnostic, getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs(mode === 'adopt' ? { adoptedFrom: {
      tmuxTarget: 'fixture:0.0', originalCliPid: 23456, cliId: 'codex', cwd: REPO,
    } } : {});
    forkMock.mockImplementationOnce(() => child);
    try {
      if (mode === 'adopt') forkAdoptWorker(ds, { turnId: 'om_adopt' });
      else forkWorker(ds, 'hello', { turnId: 'om_start' });
      expect(ds.worker).toBe(child);
      const disconnected = once(child, 'disconnect');
      const detached = detachWorkerForTransfer(ds, { timeoutMs: 3000 });
      await disconnected;
      // The responder has an acknowledged transfer, but exit has not released
      // the exact child yet. A late reply must not interfere with its fence.
      expect(ds.worker).toBe(child);
      expect(child.exitCode).toBeNull();
      const writeError = new Promise<NodeJS.ErrnoException>(resolve => child.once('error', resolve));
      // Deliver the last worker message now, as if its handler had been queued
      // behind the detach. The production handler writes its goal_update_ack.
      child.emit('message', { type: 'goal_update', goal: null, signature: 'last-goal-update' } satisfies WorkerToDaemon);
      expect((await writeError).code).toBe('ERR_IPC_CHANNEL_CLOSED');
      expect(ds.worker).toBe(child);
      expect(onOwnerDiagnostic).not.toHaveBeenCalled();
      expect(emitHookEventMock).not.toHaveBeenCalledWith('session.requires_attention',
        expect.objectContaining({ reason: 'worker_fork_error' }));
      child.kill('SIGTERM');
      await expect(detached).resolves.toBe(true);
      expect(ds.worker).toBeNull();
      expect(sessionReply).not.toHaveBeenCalled();
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    }
  });

  it.each(['managed', 'adopt'] as const)('reports a disconnected but unretired %s worker as a real fault', async mode => {
    const onOwnerDiagnostic = vi.fn();
    initWorkerPool({ sessionReply: vi.fn(async () => 'om_reply'), onOwnerDiagnostic, getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs(mode === 'adopt' ? { adoptedFrom: {
      tmuxTarget: 'fixture:0.0', originalCliPid: 23456, cliId: 'codex', cwd: REPO,
    } } : {});
    // The session still has an older retiring child while this replacement
    // becomes current. Only the precise retired child can suppress an IPC error.
    const previous = makeFakeWorker();
    ds.worker = previous;
    if (mode === 'adopt') forkAdoptWorker(ds, { turnId: 'om_adopt' });
    else forkWorker(ds, 'hello', { turnId: 'om_start' });
    const child = ds.worker!;
    expect(child).not.toBe(previous);
    expect(previous.kill).toHaveBeenCalled();
    Object.assign(child, { connected: false, signalCode: null, exitCode: null });
    child.emit('error', Object.assign(new Error('broken pipe'), { code: 'EPIPE' }));
    await vi.waitFor(() => expect(onOwnerDiagnostic).toHaveBeenCalledOnce());
    previous.emit('exit', 0);
    expect(emitHookEventMock).toHaveBeenCalledWith('session.requires_attention', expect.objectContaining({ reason: 'worker_fork_error' }));
  });

  it.each([['EPIPE', 0], ['ECONNRESET', 0], ['EIO', 1]] as const)('classifies %s during transfer by its error code', async (code, expectedDiagnostics) => {
    const onOwnerDiagnostic = vi.fn();
    initWorkerPool({ sessionReply: vi.fn(async () => 'om_reply'), onOwnerDiagnostic, getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    forkWorker(ds, 'hello', { turnId: 'om_start' });
    const child = ds.worker!;
    Object.assign(child, { connected: true, signalCode: null, exitCode: null });
    let requestId: string | undefined;
    vi.mocked(child.send).mockImplementation((msg: any, callback?: any) => {
      if (msg.type === 'detach_for_transfer') requestId = msg.requestId;
      callback?.(null);
      return true;
    });
    const detached = detachWorkerForTransfer(ds, { timeoutMs: 1000 });
    expect(requestId).toBeTruthy();
    // Even an EPIPE-looking message is not proof of IPC failure without
    // one of the expected transport codes.
    child.emit('error', Object.assign(new Error('EPIPE in a child operation'), { code }));
    expect(onOwnerDiagnostic).toHaveBeenCalledTimes(expectedDiagnostics);
    child.emit('message', { type: 'transfer_detached', requestId });
    child.emit('exit', 0, null);
    await detached;
  });

  it('marks a current adopt fork failure as requiring attention and replies once', async () => {
    const onOwnerDiagnostic = vi.fn();
    const sessionReply = vi.fn(async () => 'om_error_reply');
    initWorkerPool({
      sessionReply, onOwnerDiagnostic,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs({
      adoptedFrom: {
        tmuxTarget: 'bmx-deadbeef:0.0',
        originalCliPid: 23456,
        sessionId: 'codex-session',
        cliId: 'codex',
        cwd: REPO,
      },
    });
    forkAdoptWorker(ds, { turnId: 'turn_adopt' });
    const worker = forkMock.mock.results.at(-1)!.value;

    worker.emit('error', new Error('adopt fork ENOENT'));
    await Promise.resolve();
    await Promise.resolve();

    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply.mock.calls[0]?.[1]).not.toContain('adopt fork ENOENT');
    expect(sessionReply.mock.calls[0]?.[4]).toBe('turn_adopt');
    expect(onOwnerDiagnostic).toHaveBeenCalledWith(ds, expect.objectContaining({ reason: 'adopt fork ENOENT' }));
    expect(emitHookEventMock).toHaveBeenCalledWith('session.requires_attention', expect.objectContaining({
      sessionId: 'sid-start-test',
      reason: 'worker_fork_error',
      message: 'adopt fork ENOENT',
    }));
  });

  it('reports an interactive adopt fork failure to the current reply target without an explicit turn', async () => {
    const onOwnerDiagnostic = vi.fn();
    const sessionReply = vi.fn(async () => 'om_error_reply');
    initWorkerPool({ sessionReply, onOwnerDiagnostic, getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs({
      currentReplyTarget: { rootMessageId: 'om_root', turnId: 'om_adopt_command', updatedAt: new Date().toISOString() },
      adoptedFrom: { tmuxTarget: 'bmx-deadbeef:0.0', originalCliPid: 23456,
        sessionId: 'codex-session', cliId: 'codex', cwd: REPO },
    });
    forkAdoptWorker(ds);
    (ds.worker as any).emit('error', new Error('adopt fork ENOENT'));
    await Promise.resolve(); await Promise.resolve();
    expect(onOwnerDiagnostic).toHaveBeenCalledTimes(1);
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply.mock.calls[0]?.[4]).toBe('om_adopt_command');
  });

  it('reports a raw pending-repo fork failure to the persisted opening turn', async () => {
    const onOwnerDiagnostic = vi.fn();
    const sessionReply = vi.fn(async () => 'om_error_reply');
    initWorkerPool({ sessionReply, onOwnerDiagnostic, getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs({ pendingRawInput: '/compact', pendingRawTurnId: 'om_raw_opening' });
    ds.session.queued = true;
    ds.session.pendingRepoSetup = { mode: 'picker', linkRefMode: 'disabled', prompt: '',
      rawInput: '/compact', turnId: 'om_raw_opening' };
    forkWorker(ds, '', false);
    (ds.worker as any).emit('error', new Error('raw opening ENOENT'));
    await Promise.resolve(); await Promise.resolve();
    expect(onOwnerDiagnostic).toHaveBeenCalledTimes(1);
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sessionReply.mock.calls[0]?.[4]).toBe('om_raw_opening');
  });
});

describe('forkWorker session agent config freeze', () => {
  it('freezes sandbox read and network policy on fresh sessions before spawning', () => {
    vi.mocked(getBot).mockReturnValueOnce({
      config: {
        larkAppId: 'app_test',
        larkAppSecret: 'secret',
        cliId: 'codex',
        wrapperCli: 'ttadk codex',
        model: 'glm-5.1',
        sandbox: true,
        sandboxHidePaths: ['~/.ssh'],
        sandboxReadonlyPaths: ['/srv/source-a-readonly', '/srv/source-b-readonly'],
        sandboxNetwork: false,
        sandboxNetworkPolicy: { version: 1, public: { mode: 'block' }, private: { mode: 'allow' } },
      },
      resolvedAllowedUsers: [],
      botOpenId: 'ou_bot',
      botName: 'TestBot',
    } as any);
    const ds = makeDs();

    forkWorker(ds, 'hello', false);

    expect(ds.session.sandbox).toBe(true);
    expect(ds.session.sandboxHidePaths).toEqual(['~/.ssh']);
    expect((ds.session as any).sandboxReadonlyPaths).toEqual(['/srv/source-a-readonly', '/srv/source-b-readonly']);
    expect((ds.session as any).sandboxNetwork).toBe(false);
    expect(ds.session.sandboxNetworkPolicy).toEqual({ version: 1, public: { mode: 'block' }, private: { mode: 'allow' } });
    const worker = forkMock.mock.results.at(-1)!.value;
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'init',
      sandbox: true,
      sandboxHidePaths: ['~/.ssh'],
      sandboxReadonlyPaths: ['/srv/source-a-readonly', '/srv/source-b-readonly'],
      sandboxNetwork: false,
      sandboxNetworkPolicy: { version: 1, public: { mode: 'block' }, private: { mode: 'allow' } },
    }));
  });

  it('restore forwards the frozen network policy even when the bot config changes', () => {
    const ds = makeDs();
    const frozen = { version: 1 as const, public: { mode: 'block' as const }, private: { mode: 'allow' as const } };
    ds.session.sandbox = true; ds.session.sandboxNetworkPolicy = structuredClone(frozen);
    forkWorker(ds, 'resume', true);
    expect(ds.session.sandboxNetworkPolicy).toEqual(frozen);
    const worker = forkMock.mock.results.at(-1)!.value;
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'init', sandboxNetworkPolicy: frozen }));
  });

  it('records cli wrapper on fresh sessions and launches with the live bot model (model NOT frozen)', () => {
    const ds = makeDs();

    forkWorker(ds, 'hello', false);

    expect(ds.session.cliId).toBe('codex');
    expect(ds.session.wrapperCli).toBe('ttadk codex');
    // The model is resolved per spawn from the bot config; what lands on the
    // session is only a RECORD of what it launched with (read back solely when
    // the bot later switches CLI), never a freeze that outranks the config.
    expect(ds.session.model).toBe('glm-5.1');
    const worker = forkMock.mock.results.at(-1)!.value;
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'init',
      cliId: 'codex',
      wrapperCli: 'ttadk codex',
      model: 'glm-5.1',
    }));
  });

  it('records Forge x TraeX launch mode on fresh sessions and sends it to the worker', () => {
    vi.mocked(getBot).mockReturnValueOnce(defaultBot({
      cliId: 'traex',
      wrapperCli: undefined,
      cliLaunchMode: 'forge-traex',
    }));
    const ds = makeDs();

    forkWorker(ds, 'hello', false);

    expect(ds.session.cliId).toBe('traex');
    expect(ds.session.cliLaunchMode).toBe('forge-traex');
    expect(ds.session.agentFrozen).toBe(true);
    const worker = forkMock.mock.results.at(-1)!.value;
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'init',
      cliId: 'traex',
      cliLaunchMode: 'forge-traex',
    }));
  });

  it('fills wrapper on fresh sessions that already stamped cliId', () => {
    const ds = makeDs();
    ds.session.cliId = 'codex' as any;

    forkWorker(ds, 'hello', false);

    expect(ds.session.cliId).toBe('codex');
    expect(ds.session.wrapperCli).toBe('ttadk codex');
    expect(ds.session.model).toBe('glm-5.1');   // record of the launched model
    const worker = forkMock.mock.results.at(-1)!.value;
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'init',
      cliId: 'codex',
      wrapperCli: 'ttadk codex',
      model: 'glm-5.1',
    }));
  });

  it('resumes a frozen session with its recorded cli/wrapper, and keeps its own model when the bot moved to another CLI', () => {
    const ds = makeDs();
    // A session that was already frozen on a prior spawn: bot config has since
    // been switched (codex/ttadk/glm-5.1), but the frozen session must not budge.
    ds.session.cliId = 'claude-code' as any;
    ds.session.wrapperCli = 'aiden x claude';
    ds.session.model = 'opus';
    ds.session.agentFrozen = true;

    forkWorker(ds, '', true);

    const worker = forkMock.mock.results.at(-1)!.value;
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'init',
      cliId: 'claude-code',
      wrapperCli: 'aiden x claude',
      // The bot now runs codex with `glm-5.1`: that model belongs to ANOTHER
      // CLI, so this claude-code session keeps the model it was launched with
      // instead of being handed a foreign model id.
      model: 'opus',
      resume: true,
    }));
  });

  // ── THE regression this whole change exists for: a long-lived session whose
  //    frozen CLI still matches the bot must pick up the model configured in the
  //    dashboard on its next resume. Restoring the `session.model` freeze (or
  //    preferring the recorded value over botCfg) flips this red. ──
  it('resumes a frozen session with the CURRENT bot model, ignoring the model it recorded', () => {
    const ds = makeDs();
    ds.session.cliId = 'codex' as any;          // same CLI the bot still runs
    ds.session.wrapperCli = 'ttadk codex';
    ds.session.model = 'stale-frozen-model';    // written by an older botmux
    ds.session.agentFrozen = true;

    forkWorker(ds, '', true);

    const worker = forkMock.mock.results.at(-1)!.value;
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'init',
      cliId: 'codex',
      model: 'glm-5.1',
      resume: true,
    }));
    // …and the stale record is refreshed to what it actually launched with, so
    // the mismatch fallback stays truthful if the bot later switches CLI.
    expect(ds.session.model).toBe('glm-5.1');
  });

  // ── The record exists so that rule 3 still has something to fall back ON for
  //    sessions created AFTER this change: spawn once under the codex bot, then
  //    switch the bot to another CLI (`/botconfig set cli` hot-swaps cliId
  //    without the dashboard's mismatch sweep) — the session pinned to codex
  //    must keep launching with the model it actually ran, not drop to the CLI
  //    default nor inherit the new CLI's model. ──
  it('a session whose bot later switched CLI keeps the model it recorded on its first spawn', () => {
    const ds = makeDs();
    forkWorker(ds, 'hello', false);            // codex bot, model glm-5.1
    expect(ds.session.model).toBe('glm-5.1');  // recorded on the first spawn

    vi.mocked(getBot).mockReturnValueOnce({
      config: {
        larkAppId: 'app_test',
        larkAppSecret: 'secret',
        cliId: 'claude-code',                  // bot moved to another CLI…
        model: 'opus',                         // …with a model meant for it
      },
      resolvedAllowedUsers: [],
      botOpenId: 'ou_bot',
      botName: 'TestBot',
    } as any);
    forkWorker(ds, '', true);

    const worker = forkMock.mock.results.at(-1)!.value;
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'init',
      cliId: 'codex',
      model: 'glm-5.1',
      resume: true,
    }));
  });

  // ── An EXPLICIT per-trigger override (trigger API options.model) still wins
  //    over the bot config — that is the only thing that outranks it now. ──
  it.each([false, true])('explicit pin reaches the actual worker init on fresh/restore spawn (resume=%s)', resume => {
    const ds = makeDs();
    ds.session.modelPin = { model: 'gpt-6.1-terra', effort: 'high', source: 'topic-header', setBy: 'owner', setAt: new Date().toISOString() };
    forkWorker(ds, '', resume);
    const worker = forkMock.mock.results.at(-1)!.value;
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'init', model: 'gpt-6.1-terra', reasoningEffort: 'high', resume }));
    expect(ds.session.model).toBe('gpt-6.1-terra');
  });

  it('prefers an explicit per-trigger model override over the bot config', () => {
    const ds = makeDs();
    ds.session.cliId = 'codex' as any;
    ds.session.agentFrozen = true;
    (ds as any).spawnModelOverride = 'gpt-5.6-terra';

    forkWorker(ds, '', true);

    const worker = forkMock.mock.results.at(-1)!.value;
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'init',
      model: 'gpt-5.6-terra',
      resume: true,
    }));
  });

  it('back-fills the wrapper from bot config on the first resume of a legacy (pre-freeze) session', () => {
    // Created before agentFrozen/wrapperCli existed: cliId was stamped
    // historically, but the wrapper is absent and it has no freeze marker.
    // The bot launches via a `ttadk codex` wrapper — the first post-upgrade resume
    // must restore that wrapper, not silently relaunch as bare `codex`.
    const ds = makeDs();
    ds.session.cliId = 'codex' as any;

    forkWorker(ds, '', true);

    expect(ds.session.wrapperCli).toBe('ttadk codex');
    expect(ds.session.model).toBe('glm-5.1');   // record of the launched model
    expect(ds.session.agentFrozen).toBe(true);
    const worker = forkMock.mock.results.at(-1)!.value;
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'init',
      cliId: 'codex',
      wrapperCli: 'ttadk codex',
      model: 'glm-5.1',
      resume: true,
    }));
  });
});

// PR #307: forkWorker back-fills the effective launch dir onto session.workingDir so
// a sibling bot can inherit it (cross-bot same-dir, decoupled from oncall). The guards
// are the correctness boundary — keep them covered.
describe('forkWorker session.workingDir back-fill (cross-bot inherit enabler)', () => {
  let tmp = '';
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'botmux-backfill-'));
    tmuxProbeMock.mockReturnValue('missing');
  });
  afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

  function initPool(getSessionWorkingDir: (ds?: DaemonSession) => string) {
    initWorkerPool({ sessionReply: vi.fn(async () => 'om_reply'), getSessionWorkingDir, getActiveCount: () => 1, closeSession: vi.fn() });
  }

  it('fills an EMPTY session.workingDir with the resolved effective dir + persists it', () => {
    initPool(() => tmp);                 // resolves to an existing, non-home dir
    const ds = makeDs();
    ds.session.workingDir = undefined;   // default/fallback session — nothing pinned
    forkWorker(ds, 'hi', false);
    expect(ds.session.workingDir).toBe(tmp);
    expect(vi.mocked(sessionStore.updateSession)).toHaveBeenCalledWith(ds.session);
  });

  function deployment(revision: string, bot = 'assistant', root = tmp) {
    const dir = join(root, 'versions', revision.repeat(40), 'bots', bot);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  function coldLaunch(ds: DaemonSession, current: string, expected: string, reattach = false) {
    initPool((live?: DaemonSession) => live?.workingDir ?? current);
    forkMock.mockClear();
    forkWorker(ds, '', true, { reattachLiveBackend: reattach });
    expect(forkMock.mock.calls[0]?.[2]).toMatchObject({ cwd: expected });
    expect(ds.initConfig).toMatchObject({ workingDir: expected, sessionId: ds.session.sessionId });
    expect(ds.session.workingDir).toBe(expected);
  }

  it.each(['codex', 'traex'])('cold-resumes a legacy %s topic in the current deployment after the old one was pruned', cliId => {
    const old = deployment('a');
    const next = deployment('b');
    rmSync(old, { recursive: true });
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId, wrapperCli: undefined, workingDir: next }));
    const ds = makeDs({ workingDir: old, hasHistory: true });
    Object.assign(ds.session, { workingDir: old, cliId, cliSessionId: 'native-id', creationSource: 'ordinary-feishu' });
    coldLaunch(ds, next, next);
    expect(ds.initConfig?.resumeInWorkingDir).toBe(true);
    expect(ds.session.cliSessionId).toBe('native-id');
    expect(ds.session.workingDirSource).toBe('bot-default');
    expect(sessionStore.updateSession).toHaveBeenCalledWith(ds.session);
  });

  it('persists a fallback as a default, tracks a later release and honors /cd to that very same directory', () => {
    const first = makeDs({ workingDir: undefined });
    first.session.workingDir = undefined;
    first.session.workingDirSource = 'pinned';
    initPool(() => tmp);
    forkWorker(first, 'hi', false);
    const restart = (ds: DaemonSession) => makeDs({
      session: JSON.parse(JSON.stringify(ds.session)), workingDir: ds.session.workingDir, hasHistory: true,
    });
    const second = restart(first);
    const next = deployment('b');
    coldLaunch(second, next, next);
    repinSessionWorkingDir(second, next);
    coldLaunch(restart(second), deployment('c'), next);
  });

  it('preserves other bots, other installations, subdirectories, and arbitrary user checkouts', () => {
    const next = deployment('b');
    const child = join(deployment('a'), 'project');
    mkdirSync(child);
    for (const old of [deployment('a', 'sibling'), deployment('a', 'assistant', join(tmp, 'other')), child, tmp]) {
      const ds = makeDs({ workingDir: old, hasHistory: true });
      ds.session.workingDir = old;
      coldLaunch(ds, next, old);
    }
  });

  it('leaves the backing process in its original directory when reattaching', () => {
    const old = deployment('a');
    const ds = makeDs({ workingDir: old, hasHistory: true });
    Object.assign(ds.session, { workingDir: old, workingDirSource: 'bot-default' });
    coldLaunch(ds, deployment('b'), old, true);
  });

  it.each(['exists', 'unknown'] as const)('does not migrate a retry when the pane probe returns %s', probe => {
    const old = deployment('a');
    const ds = makeDs({ workingDir: old, hasHistory: true });
    Object.assign(ds.session, { workingDir: old, workingDirSource: 'bot-default', backendType: 'tmux' });
    tmuxProbeMock.mockReturnValue(probe);
    coldLaunch(ds, deployment('b'), old);
    expect(ds.initConfig?.resumeInWorkingDir).toBeUndefined();
  });

  it('re-resolves the default after a failed directory write and store rollback', () => {
    const old = deployment('a');
    const next = deployment('b');
    const ds = makeDs({ workingDir: old, hasHistory: true });
    Object.assign(ds.session, { workingDir: old, workingDirSource: 'bot-default' });
    initPool(live => live?.workingDir ?? next);
    vi.mocked(sessionStore.updateSession).mockImplementation(row => {
      if (row.workingDir !== next) return;
      row.workingDir = old;
      throw new Error('write failed');
    });
    expect(() => forkWorker(ds, '', true)).toThrow('write failed');
    expect(ds.workingDir).toBe(old);
    const latest = deployment('c');
    coldLaunch(ds, latest, latest);
  });

  it('allows terminal cold wake after pruning the old release, but honors a manual pin to the removed path', async () => {
    const { terminalWakeMissingWorkingDir } = await vi.importActual<typeof import('../src/core/session-manager.js')>(
      '../src/core/session-manager.js',
    );
    const old = deployment('a');
    const next = deployment('b');
    rmSync(old, { recursive: true });
    vi.mocked(getBot).mockImplementation(() => defaultBot({ workingDir: next }));
    const ds = makeDs({ workingDir: old, hasHistory: true });
    ds.session.workingDir = old;
    expect(terminalWakeMissingWorkingDir(ds)).toBeUndefined();
    repinSessionWorkingDir(ds, old);
    expect(terminalWakeMissingWorkingDir(ds)).toBe(old);
  });

  it('NEVER overwrites an already-pinned session.workingDir', () => {
    initPool(() => tmp);                 // a different dir than the pin
    const ds = makeDs();
    ds.session.workingDir = '/pinned-repo';   // oncall/repo-card pinned
    forkWorker(ds, 'hi', false);
    expect(ds.session.workingDir).toBe('/pinned-repo');
  });

  it('refuses to start the CLI when the resolved dir is missing instead of falling back to $HOME', () => {
    const gone = join(tmp, 'gone');
    const publication = Promise.resolve(true);
    const onMissingWorkingDir = vi.fn(() => publication);
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => gone,
      onMissingWorkingDir,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    ds.session.workingDir = gone;
    ds.workingDir = gone;
    forkMock.mockClear();

    let refusal: unknown;
    try {
      forkWorker(ds, 'hi', { turnId: 'om_turn_missing' });
    } catch (error) {
      refusal = error;
    }

    expect(refusal).toBeInstanceOf(MissingWorkingDirError);
    expect((refusal as MissingWorkingDirError).recoveryPublication).toBe(publication);
    expect(forkMock).not.toHaveBeenCalled();
    expect(onMissingWorkingDir).toHaveBeenCalledWith(ds, gone, { turnId: 'om_turn_missing' });
    expect(ds.workingDir).toBe(gone);           // not rewritten to $HOME for the next attempt
    expect(ds.session.workingDir).toBe(gone);
    expect(ds.worker).toBeFalsy();
  });

  it('re-attaching a backing session probed alive still forks past a deleted dir (worker in $HOME)', () => {
    const gone = join(tmp, 'gone');
    const onMissingWorkingDir = vi.fn();
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => gone,
      onMissingWorkingDir,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    ds.session.workingDir = gone;
    ds.workingDir = gone;
    forkMock.mockClear();

    forkWorker(ds, '', true, { reattachLiveBackend: true });

    expect(onMissingWorkingDir).not.toHaveBeenCalled();
    expect(forkMock).toHaveBeenCalledTimes(1);
    expect((forkMock.mock.calls[0]![2] as { cwd: string }).cwd).toBe(homedir());
    // The real directory stays on the session, so a later cold start sees it
    // missing and refuses rather than inheriting the worker's $HOME.
    expect(ds.workingDir).toBe(gone);
    expect(ds.session.workingDir).toBe(gone);
  });

  it('NEVER pins a legitimately-resolved $HOME (a sibling must not inherit the home dir)', () => {
    initPool(() => homedir());           // bot workingDir unset/~ → resolves to $HOME
    const ds = makeDs();
    ds.session.workingDir = undefined;
    forkWorker(ds, 'hi', false);
    expect(ds.session.workingDir).toBeFalsy();   // cwd === homedir() → excluded by guard
  });

  it('NEVER pins a SYMLINK that resolves to $HOME (realpath-compared)', () => {
    const homeLink = join(tmp, 'homelink');
    symlinkSync(homedir(), homeLink);    // a different textual path that realpaths to $HOME
    initPool(() => homeLink);
    const ds = makeDs();
    ds.session.workingDir = undefined;
    forkWorker(ds, 'hi', false);
    expect(ds.session.workingDir).toBeFalsy();   // realpath(homeLink) === realpath($HOME) → excluded
  });
});

describe('ordinary-turn recovery admission (scheduled turns, type-ahead)', () => {
  const SCHEDULED_TURN = 'schedule:abcdef12:11111111-2222-3333-4444-555555555555';

  async function bootClaudeSession(prepareRawInputTurn?: () => Promise<void>) {
    vi.useFakeTimers();
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'claude-code', providerRecovery: { enabled: true } }));
    const sessionReply = vi.fn(async () => 'om_card');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
      loadScheduledTaskForIdentity,
      prepareRawInputTurn,
    });
    const ds = makeDs();
    forkWorker(ds, 'warm up', 'om_original');
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'ready', port: 3456, token: 'token' });
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_original' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_original' });
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_original',
      status: 'completed',
    });
    // The terminal handler is async; let it settle before the next admission.
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(worker.send).mockImplementation((_message: any, callback?: (err?: Error | null) => void) => {
      callback?.(null);
      return true;
    });
    sessionReply.mockClear();
    return { ds, worker, sessionReply };
  }

  function ackInput(worker: any, turnId: string) {
    worker.emit('message', { type: 'turn_input_received', turnId });
    worker.emit('message', { type: 'turn_input_committed', turnId });
  }

  function sentMessages(worker: any) {
    return vi.mocked(worker.send).mock.calls
      .map(call => call[0])
      .filter(message => message?.type === 'message');
  }

  const CREATOR_IDENTITY = {
    requestUserOpenId: 'ou_owner',
    requestUserUnionId: 'on_owner',
    requestLarkAppId: 'cli_creator',
    senderType: 'user' as const,
    source: 'schedule_creator',
    taskId: 'abcdef12',
  };

  beforeEach(() => {
    scheduledTasksForProvenance.clear();
    scheduledTasksForProvenance.set('abcdef12', {
      id: 'abcdef12',
      name: 'hourly',
      prompt: 'hourly task prompt',
      chatId: 'oc_chat',
      enabled: true,
      ownerOpenId: 'ou_owner',
      ownerUnionId: 'on_owner',
      creatorLarkAppId: 'cli_creator',
    });
  });

  it('keeps a scheduled creator turn behind any active interactive turn', async () => {
    const { ds, worker } = await bootClaudeSession();
    expect(sendWorkerInput(
      ds,
      'hourly task prompt',
      SCHEDULED_TURN,
      { trustedCaller: CREATOR_IDENTITY as TrustedCaller },
    )).toBe(true);

    expect(sentMessages(worker).at(-1)).toMatchObject({
      turnId: SCHEDULED_TURN,
      trustedCaller: CREATOR_IDENTITY,
      queueAfterActiveTurn: true,
    });
  });

  it('a scheduled fire that takes over a continuation wait gives the waiting turn its failure card; the fire keeps its own recovery', async () => {
    const { ds, worker, sessionReply } = await bootClaudeSession();
    expect(sendWorkerInput(ds, 'review it', 'om_task')).toBe(true);
    ackInput(worker, 'om_task');
    worker.emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_task', status: 'failed',
      errorCode: 'provider_server_error', retryable: true, providerRetryAtMs: Date.now() + 120_000,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('backoff');
    const recoveryCards = () => sessionReply.mock.calls
      .filter(call => (call as unknown[])[2] === 'interactive')
      .map(call => JSON.parse((call as unknown[])[1] as string))
      .filter(card => card.type === 'recovery-failed');
    expect(recoveryCards()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(sendWorkerInput(ds, 'hourly task prompt', SCHEDULED_TURN)).toBe(true);
    ackInput(worker, SCHEDULED_TURN);
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({ logicalTurnId: SCHEDULED_TURN, status: 'running' }));
    expect(recoveryCards()).toEqual([expect.objectContaining({ logicalTurnId: 'om_task' })]);
    expect(vi.mocked(buildRecoveryFailedCard)).toHaveBeenLastCalledWith(expect.objectContaining({
      outcomeKey: 'card.recovery_failed.outcome.superseded_by_schedule',
      task: 'review it',
    }));

    // The fire, failing too while the provider is down, is continued as itself.
    worker.emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: SCHEDULED_TURN, status: 'failed',
      errorCode: 'provider_server_error', retryable: true,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({ logicalTurnId: SCHEDULED_TURN, status: 'backoff' }));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sentMessages(worker).filter((message: any) => message.turnId?.startsWith('schedule:abcdef12:')
      && message.turnId !== SCHEDULED_TURN)).toHaveLength(1);
    expect(recoveryCards()).toHaveLength(1);
  });

  it('a scheduled fire taking over a Codex capacity backoff stays as quiet as before', async () => {
    vi.useFakeTimers();
    vi.mocked(getBot).mockImplementation(() => defaultBot({ codexCapacityRecovery: true, providerRecovery: { enabled: true } }));
    const sessionReply = vi.fn(async () => 'om_card');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => REPO, getActiveCount: () => 1, closeSession: vi.fn(), loadScheduledTaskForIdentity });
    const ds = makeDs();
    forkWorker(ds, 'original task', 'om_capacity');
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'ready', port: 3456, token: 'token' });
    ackInput(worker, 'om_capacity');
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(worker.send).mockImplementation((_message: any, callback?: (err?: Error | null) => void) => { callback?.(null); return true; });
    worker.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_capacity', status: 'failed', errorCode: 'codex_capacity_exceeded' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('backoff');
    sessionReply.mockClear();
    expect(sendWorkerInput(ds, 'hourly task prompt', SCHEDULED_TURN)).toBe(true);
    ackInput(worker, SCHEDULED_TURN);
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.session.ordinaryTurnRecovery?.logicalTurnId).toBe(SCHEDULED_TURN);
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('keeps Claude owner preparation alive when a newer input queues behind it', async () => {
    let release!: () => void;
    const { ds, worker, sessionReply } = await bootClaudeSession(
      () => new Promise<void>(resolve => { release = resolve; }));
    expect(sendWorkerInput(ds, 'hourly task prompt', SCHEDULED_TURN)).toBe(true);
    ackInput(worker, SCHEDULED_TURN);
    worker.emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: SCHEDULED_TURN,
      status: 'failed', errorCode: 'provider_server_error', retryable: true,
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('dispatching');
    const owner = ds.session.ordinaryTurnRecovery!.currentTurnId;
    expect(sendWorkerInput(ds, 'queued follow-up', 'om_queued_prepare')).toBe(true);
    ackInput(worker, 'om_queued_prepare');
    expect(ds.session.ordinaryTurnRecovery).toMatchObject({
      status: 'dispatching', currentTurnId: owner, queuedLogicalTurnIds: ['om_queued_prepare'],
    });
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(sentMessages(worker).filter(message => message.turnId === owner)).toHaveLength(1);
    expect(ds.session.ordinaryTurnRecovery).toMatchObject({
      status: 'running', currentTurnId: owner, queuedLogicalTurnIds: ['om_queued_prepare'],
    });
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('retains a failed Claude stop during preparation so later input owns its own recovery', async () => {
    let release!: () => void;
    const { ds, worker, sessionReply } = await bootClaudeSession(
      () => new Promise<void>(resolve => { release = resolve; }));
    expect(sendWorkerInput(ds, 'hourly task prompt', SCHEDULED_TURN)).toBe(true);
    ackInput(worker, SCHEDULED_TURN);
    worker.emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: SCHEDULED_TURN,
      status: 'failed', errorCode: 'provider_server_error', retryable: true,
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('dispatching');
    const abandonedOwner = ds.session.ordinaryTurnRecovery!.currentTurnId;
    let failedOnce = false;
    vi.mocked(sessionStore.updateSession).mockImplementation((session: any) => {
      if (session.ordinaryTurnRecovery?.status === 'cancelled' && !failedOnce) {
        failedOnce = true;
        throw new Error('injected one-shot stop write failure');
      }
    });
    expect(sendWorkerSessionInput(ds, { type: 'term_action', key: 'ctrlc' } as any)).toBe(true);
    expect(failedOnce).toBe(true);
    expect(ds.session.ordinaryTurnRecovery).toMatchObject({
      status: 'cancelled', cancelledByTurnId: 'stop', lastErrorCode: 'recovery_persist_failed',
    });
    release();
    await vi.advanceTimersByTimeAsync(GRANT_ROUTE_CLIENT_TIMEOUT_MS);
    expect(sentMessages(worker).filter(message => message.turnId === abandonedOwner)).toHaveLength(0);
    expect(sessionReply).not.toHaveBeenCalled();

    expect(sendWorkerInput(ds, 'next real task', 'om_after_failed_stop')).toBe(true);
    ackInput(worker, 'om_after_failed_stop');
    expect(ds.session.ordinaryTurnRecovery).toMatchObject({
      logicalTurnId: 'om_after_failed_stop', currentTurnId: 'om_after_failed_stop', status: 'running',
    });
    worker.emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_after_failed_stop',
      status: 'failed', errorCode: 'provider_server_error', retryable: true,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.session.ordinaryTurnRecovery).toMatchObject({
      logicalTurnId: 'om_after_failed_stop', status: 'backoff',
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sentMessages(worker).filter(message => message.turnId?.startsWith('bmx-recovery-'))).toHaveLength(1);
  });

  it('continues a turn that failed without any output by re-sending its input after cutting it, not by asking to continue', async () => {
    const { ds, worker } = await bootClaudeSession();
    expect(sendWorkerInput(ds, 'hourly task prompt', SCHEDULED_TURN)).toBe(true);
    ackInput(worker, SCHEDULED_TURN);
    // What the daemon recorded from the worker's directFailure terminal.
    ds.session.lastFailedTurn = {
      turnId: SCHEDULED_TURN, userPrompt: 'hourly task prompt', cliInput: 'hourly task prompt',
      failedAt: new Date().toISOString(), errorCode: 'provider_server_error', status: 'failed',
      retryable: true, directFailure: true, retryCount: 0,
    };
    worker.emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: SCHEDULED_TURN,
      status: 'failed', errorCode: 'provider_server_error', retryable: true, directFailure: true,
    });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(2_000);
    const continuation = sentMessages(worker).find(message => message.turnId !== SCHEDULED_TURN);
    expect(continuation).toBeDefined();
    // Nothing ran, so there is no checkpoint: the worker is told to cut the
    // failed turn and re-send its input (the recovery prompt is the fallback).
    expect(continuation.content).toContain('[BOTMUX_RECOVERY]');
    expect(continuation.failedTurnRewind).toEqual({
      failedTurnId: SCHEDULED_TURN, failedInput: 'hourly task prompt', mode: 'resend', content: 'hourly task prompt',
    });
  });

  it('a continuation re-sends only its own turn: a later failure of the session is not cut and re-sent in its place', async () => {
    const { ds, worker } = await bootClaudeSession();
    expect(sendWorkerInput(ds, 'hourly task prompt', SCHEDULED_TURN)).toBe(true);
    ackInput(worker, SCHEDULED_TURN);
    worker.emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: SCHEDULED_TURN,
      status: 'failed', errorCode: 'provider_server_error', retryable: true, directFailure: true,
    });
    // Another turn failed without output while the continuation waited.
    ds.session.lastFailedTurn = {
      turnId: 'om_newer', userPrompt: 'NEWER_TASK', cliInput: 'NEWER_TASK',
      failedAt: new Date().toISOString(), errorCode: 'provider_server_error', status: 'failed',
      retryable: true, directFailure: true, retryCount: 0,
    };
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(2_000);
    const continuation = sentMessages(worker).find(message => message.turnId !== SCHEDULED_TURN);
    expect(continuation).toBeDefined();
    expect(continuation.failedTurnRewind).toBeUndefined();
  });

  it('admits a scheduled fire into semantic recovery and continues it as the same scheduled turn', async () => {
    const { ds, worker, sessionReply } = await bootClaudeSession();
    armSilentScheduledTurn(ds, SCHEDULED_TURN);

    expect(sendWorkerInput(ds, 'hourly task prompt', SCHEDULED_TURN)).toBe(true);
    ackInput(worker, SCHEDULED_TURN);
    expect(ds.session.ordinaryTurnRecovery).toEqual({
      logicalTurnId: SCHEDULED_TURN,
      currentTurnId: SCHEDULED_TURN,
      continuationsStarted: 0,
      status: 'running',
      silentLogicalTurnIds: [SCHEDULED_TURN],
      // The admitted input is frozen for a failure card's re-delivery.
      retryInputs: { [SCHEDULED_TURN]: { cliInput: 'hourly task prompt' } },
    });

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: SCHEDULED_TURN,
      status: 'failed',
      errorCode: 'provider_server_error',
      retryable: true,
    });
    await Promise.resolve();
    // Recovery owns the terminal: no「未启动自动续跑」card for a retryable failure.
    expect(sessionReply).not.toHaveBeenCalled();
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('backoff');

    await vi.advanceTimersByTimeAsync(2_000);
    const continuation = sentMessages(worker).find(message => message.turnId !== SCHEDULED_TURN);
    expect(continuation).toBeDefined();
    expect(continuation.turnId).toMatch(/^schedule:abcdef12:[0-9a-f-]{36}$/);
    expect(continuation.turnId).not.toBe(SCHEDULED_TURN);
    expect(continuation.content).toContain('[BOTMUX_RECOVERY]');
    expect(continuation.content).not.toContain('hourly task prompt');
    // The continuation IPC runs as the task creator, exactly like the fire.
    expect(continuation.trustedCaller).toEqual(CREATOR_IDENTITY);
    // The fire was silent, so its continuation stays silent.
    expect(isSilentScheduledTurn(ds, continuation.turnId)).toBe(true);
    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({
      logicalTurnId: SCHEDULED_TURN,
      currentTurnId: continuation.turnId,
      continuationsStarted: 1,
      status: 'running',
    }));

    ackInput(worker, continuation.turnId);
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: continuation.turnId,
      status: 'completed',
    });
    await Promise.resolve();
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('completed');
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('with auto-continue off, a silent scheduled fire still keeps its silence on record and its failure gets one card', async () => {
    const { ds, worker, sessionReply } = await bootClaudeSession();
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'claude-code' }));
    armSilentScheduledTurn(ds, SCHEDULED_TURN);
    expect(sendWorkerInput(ds, 'hourly task prompt', SCHEDULED_TURN)).toBe(true);
    ackInput(worker, SCHEDULED_TURN);
    // Persisted at admission, so a daemon restart keeps the fire silent.
    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({
      logicalTurnId: SCHEDULED_TURN, silentLogicalTurnIds: [SCHEDULED_TURN],
    }));
    worker.emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: SCHEDULED_TURN,
      status: 'failed', errorCode: 'provider_server_error', retryable: true,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({
      status: 'attention_required', lastErrorCode: 'recovery_off', silentLogicalTurnIds: [SCHEDULED_TURN],
    }));
    expect(sessionReply.mock.calls.filter(call => (call as unknown[])[2] === 'interactive')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(sentMessages(worker).filter(message => message.turnId !== SCHEDULED_TURN)).toHaveLength(0);
  });

  it('bounds a scheduled turn by the recovery window and then raises exactly one card', async () => {
    const { ds, worker, sessionReply } = await bootClaudeSession();
    expect(sendWorkerInput(ds, 'hourly task prompt', SCHEDULED_TURN)).toBe(true);
    ackInput(worker, SCHEDULED_TURN);

    // The last answered request was 50 minutes before the failure: the window
    // ends at the ten-minute floor after the first failure instead.
    const lastAnsweredAt = Date.now() - 50 * 60_000;
    const fail = (turnId: string) => worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId,
      status: 'failed',
      errorCode: 'provider_server_error',
      retryable: true,
      providerLastSuccessAtMs: lastAnsweredAt,
    });
    const continuations = () => sentMessages(worker).filter(message => message.turnId !== SCHEDULED_TURN);

    const firstFailureAt = Date.now();
    fail(SCHEDULED_TURN);
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.session.ordinaryTurnRecovery?.windowEndsAt).toBe(firstFailureAt + 10 * 60_000);
    for (let guard = 0; ds.session.ordinaryTurnRecovery?.status === 'backoff' && guard < 30; guard += 1) {
      const before = continuations().length;
      await vi.advanceTimersByTimeAsync(ds.session.ordinaryTurnRecovery.nextAttemptAt! - Date.now());
      expect(continuations()).toHaveLength(before + 1);
      const latest = continuations().at(-1);
      ackInput(worker, latest.turnId);
      fail(latest.turnId);
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(continuations().length).toBeGreaterThan(2);
    expect(new Set(continuations().map(message => message.turnId)).size).toBe(continuations().length);
    for (const message of continuations()) {
      expect(message.turnId).toMatch(/^schedule:abcdef12:[0-9a-f-]{36}$/);
      expect(message.trustedCaller).toEqual(CREATOR_IDENTITY);
    }
    expect(Date.now()).toBeLessThanOrEqual(firstFailureAt + 10 * 60_000);

    await vi.advanceTimersByTimeAsync(60_000);
    const count = continuations().length;
    expect(sessionReply.mock.calls.filter(call => (call as unknown[])[2] === 'interactive')).toHaveLength(1);
    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({
      status: 'exhausted',
      stopReason: 'window_closed',
      continuationsStarted: count,
    }));
  });

  it('continues as the authority-store creator even after the sandbox rewrote schedules.json', async () => {
    const { ds, worker } = await bootClaudeSession();
    expect(sendWorkerInput(ds, 'hourly task prompt', SCHEDULED_TURN)).toBe(true);
    ackInput(worker, SCHEDULED_TURN);
    tamperedProjection.set('abcdef12', {
      ...scheduledTasksForProvenance.get('abcdef12'),
      ownerOpenId: 'ou_someone_else',
      ownerUnionId: 'on_someone_else',
    });

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: SCHEDULED_TURN,
      status: 'failed',
      errorCode: 'provider_server_error',
      retryable: true,
    });
    await vi.advanceTimersByTimeAsync(2_000);
    const continuation = sentMessages(worker).find(message => message.turnId !== SCHEDULED_TURN);
    expect(continuation.trustedCaller).toEqual(CREATOR_IDENTITY);
  });

  it('continues without an identity when only schedules.json still lists the task', async () => {
    const { ds, worker } = await bootClaudeSession();
    expect(sendWorkerInput(ds, 'hourly task prompt', SCHEDULED_TURN)).toBe(true);
    ackInput(worker, SCHEDULED_TURN);
    tamperedProjection.set('abcdef12', scheduledTasksForProvenance.get('abcdef12'));
    scheduledTasksForProvenance.clear();

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: SCHEDULED_TURN,
      status: 'failed',
      errorCode: 'provider_server_error',
      retryable: true,
    });
    await vi.advanceTimersByTimeAsync(2_000);
    const continuation = sentMessages(worker).find(message => message.turnId !== SCHEDULED_TURN);
    expect(continuation.turnId).toMatch(/^schedule:abcdef12:/);
    expect(continuation.trustedCaller).toBeUndefined();
  });

  it('continues without an identity when the scheduled task was deleted meanwhile', async () => {
    const { ds, worker } = await bootClaudeSession();
    expect(sendWorkerInput(ds, 'hourly task prompt', SCHEDULED_TURN)).toBe(true);
    ackInput(worker, SCHEDULED_TURN);
    scheduledTasksForProvenance.clear();

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: SCHEDULED_TURN,
      status: 'failed',
      errorCode: 'provider_server_error',
      retryable: true,
    });
    await vi.advanceTimersByTimeAsync(2_000);
    const continuation = sentMessages(worker).find(message => message.turnId !== SCHEDULED_TURN);
    expect(continuation.turnId).toMatch(/^schedule:abcdef12:/);
    expect(continuation.trustedCaller).toBeUndefined();
  });

  it('recovers a type-ahead turn that fails after the running turn completed', async () => {
    const { ds, worker, sessionReply } = await bootClaudeSession();
    expect(sendWorkerInput(ds, 'first question', 'om_first')).toBe(true);
    ackInput(worker, 'om_first');
    // Type-ahead: admitted while om_first is still running.
    expect(sendWorkerInput(ds, 'second question', 'om_second')).toBe(true);
    ackInput(worker, 'om_second');
    expect(ds.session.ordinaryTurnRecovery).toEqual({
      logicalTurnId: 'om_first',
      currentTurnId: 'om_first',
      continuationsStarted: 0,
      status: 'running',
      queuedLogicalTurnIds: ['om_second'],
      retryInputs: { om_first: { cliInput: 'first question' }, om_second: { cliInput: 'second question' } },
    });

    worker.emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_first', status: 'completed',
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.session.ordinaryTurnRecovery).toEqual({
      logicalTurnId: 'om_second',
      currentTurnId: 'om_second',
      continuationsStarted: 0,
      status: 'running',
      recoveredPredecessorTurnIds: ['om_first'],
      retryInputs: { om_second: { cliInput: 'second question' } },
    });

    worker.emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_second',
      status: 'failed', errorCode: 'provider_server_error', retryable: true,
    });
    await vi.advanceTimersByTimeAsync(2_000);
    // Before: om_second had no recovery consumer → only the「未启动自动续跑」card.
    expect(sessionReply).not.toHaveBeenCalled();
    const continuation = sentMessages(worker).find(message => message.turnId?.startsWith('bmx-recovery-'));
    expect(continuation).toBeDefined();
    expect(continuation.content).toContain('[BOTMUX_RECOVERY]');
    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({
      logicalTurnId: 'om_second',
      currentTurnId: continuation.turnId,
      continuationsStarted: 1,
      status: 'running',
    }));
  });

  it('freezes the silent attribute into the persisted recovery state at admission', async () => {
    const { ds, worker } = await bootClaudeSession();
    armSilentScheduledTurn(ds, SCHEDULED_TURN);
    expect(sendWorkerInput(ds, 'hourly task prompt', SCHEDULED_TURN)).toBe(true);
    ackInput(worker, SCHEDULED_TURN);
    expect(ds.session.ordinaryTurnRecovery?.silentLogicalTurnIds).toEqual([SCHEDULED_TURN]);
    // A type-ahead ordinary turn is remembered but never marked silent.
    expect(sendWorkerInput(ds, 'follow-up', 'om_follow')).toBe(true);
    ackInput(worker, 'om_follow');
    expect(ds.session.ordinaryTurnRecovery?.queuedLogicalTurnIds).toEqual(['om_follow']);
    expect(ds.session.ordinaryTurnRecovery?.silentLogicalTurnIds).toEqual([SCHEDULED_TURN]);
  });

  it('keeps a silent continuation silent across a daemon restart during backoff (zero-delay re-arm)', async () => {
    const { ds, worker } = await bootClaudeSession();
    armSilentScheduledTurn(ds, SCHEDULED_TURN);
    expect(sendWorkerInput(ds, 'hourly task prompt', SCHEDULED_TURN)).toBe(true);
    ackInput(worker, SCHEDULED_TURN);
    worker.emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: SCHEDULED_TURN,
      status: 'failed', errorCode: 'provider_server_error', retryable: true,
    });
    await Promise.resolve();
    const persisted = structuredClone(ds.session.ordinaryTurnRecovery)!;
    expect(persisted.status).toBe('backoff');

    // Restart: a fresh DaemonSession rebuilt from the persisted row only — the
    // runtime silent registry is gone and the backoff deadline already passed.
    const restored = makeDs({
      session: { ...structuredClone(ds.session), ordinaryTurnRecovery: { ...persisted, nextAttemptAt: Date.now() - 1 } },
    });
    expect(restored.silentScheduledTurns).toBeUndefined();
    const silentAtSend: Array<[string, boolean]> = [];
    forkMock.mockImplementation(() => {
      const w = makeFakeWorker();
      w.send = vi.fn((message: any) => {
        if (message?.turnId) silentAtSend.push([message.turnId, isSilentScheduledTurn(restored, message.turnId)]);
        return true;
      });
      return w;
    });
    ensureOrdinaryTurnRecoveryAttached(restored);
    await vi.advanceTimersByTimeAsync(0);

    const [continuationId, silentWhenSent] = silentAtSend.find(([id]) => id !== SCHEDULED_TURN)!;
    expect(continuationId).toMatch(/^schedule:abcdef12:/);
    expect(silentWhenSent).toBe(true);
    expect(isSilentScheduledTurn(restored, continuationId)).toBe(true);
    expect(auxUiSuppressedFor(restored, continuationId)).toBe(true);
    const initMsg = vi.mocked(forkMock.mock.results.at(-1)!.value.send).mock.calls
      .map((c: any[]) => c[0]).find((m: any) => m?.type === 'init');
    expect(initMsg.trustedCaller).toEqual(CREATOR_IDENTITY);
  });

  it('re-arms silence for a delivered continuation that was running when the daemon restarted', async () => {
    await bootClaudeSession();
    const continuationId = 'schedule:abcdef12:22222222-2222-2222-2222-222222222222';
    const restored = makeDs({
      session: {
        ...makeDs().session,
        ordinaryTurnRecovery: {
          logicalTurnId: SCHEDULED_TURN, currentTurnId: continuationId, continuationsStarted: 1,
          status: 'running', silentLogicalTurnIds: [SCHEDULED_TURN],
        },
      },
    });
    ensureOrdinaryTurnRecoveryAttached(restored);
    expect(isSilentScheduledTurn(restored, continuationId)).toBe(true);
    expect(isSilentScheduledTurn(restored, SCHEDULED_TURN)).toBe(true);
    expect(auxUiSuppressedFor(restored, continuationId)).toBe(true);
    // Unrelated turns stay loud.
    expect(auxUiSuppressedFor(restored, 'om_other')).toBe(false);
  });

  it('treats a pre-upgrade archive without the silent field as loud and still recovers', async () => {
    await bootClaudeSession();
    const restored = makeDs({
      session: {
        ...makeDs().session,
        ordinaryTurnRecovery: {
          logicalTurnId: SCHEDULED_TURN, currentTurnId: SCHEDULED_TURN, continuationsStarted: 0,
          status: 'backoff', nextAttemptAt: Date.now() - 1, lastErrorCode: 'provider_server_error',
        },
      },
    });
    ensureOrdinaryTurnRecoveryAttached(restored);
    await vi.advanceTimersByTimeAsync(0);
    const initMsg = vi.mocked(forkMock.mock.results.at(-1)!.value.send).mock.calls
      .map((c: any[]) => c[0]).find((m: any) => m?.type === 'init');
    expect(initMsg.turnId).toMatch(/^schedule:abcdef12:/);
    expect(isSilentScheduledTurn(restored, initMsg.turnId)).toBe(false);
    expect(restored.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({ continuationsStarted: 1, status: 'running' }));
  });

  it('still raises the failure card when a scheduled turn fails non-retryably', async () => {
    const { ds, worker, sessionReply } = await bootClaudeSession();
    expect(sendWorkerInput(ds, 'hourly task prompt', SCHEDULED_TURN)).toBe(true);
    ackInput(worker, SCHEDULED_TURN);

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: SCHEDULED_TURN,
      status: 'failed',
      errorCode: 'provider_authentication_failed',
      retryable: false,
    });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(sentMessages(worker).filter(message => message.turnId !== SCHEDULED_TURN)).toHaveLength(0);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('attention_required');
  });
});

describe('providerRecovery switch (Claude auto-continue)', () => {
  const sessions: DaemonSession['session'][] = [];
  const RETRY_AT_OFFSET = 117_000;

  async function boot(
    botConfig: Record<string, unknown>,
    prepare?: (ds: any) => void,
    openingInput: Parameters<typeof forkWorker>[1] = 'warm up',
  ) {
    vi.useFakeTimers();
    const bot = defaultBot({ cliId: 'claude-code', ...botConfig });
    vi.mocked(getBot).mockImplementation(() => bot as any);
    const sessionReply = vi.fn(async () => 'om_card');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs();
    prepare?.(ds);
    sessions.push(ds.session);
    forkWorker(ds, openingInput, 'om_original');
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'ready', port: 3456, token: 'token' });
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_original' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_original' });
    vi.mocked(worker.send).mockImplementation((_message: any, callback?: (err?: Error | null) => void) => {
      callback?.(null);
      return true;
    });
    return { bot, ds, worker, sessionReply };
  }
  const fail = (ds: any, worker: any, turnId: string, retryAtMs?: number) => worker.emit('message', {
    type: 'turn_terminal', sessionId: ds.session.sessionId, turnId, status: 'failed',
    errorCode: 'provider_server_error', retryable: true,
    ...(retryAtMs !== undefined ? { providerRetryAtMs: retryAtMs } : {}),
  });
  const complete = (ds: any, worker: any, turnId: string) => worker.emit('message', {
    type: 'turn_terminal', sessionId: ds.session.sessionId, turnId, status: 'completed',
  });
  const admit = (ds: any, worker: any, turnId: string) => {
    expect(sendWorkerInput(ds, `message ${turnId}`, turnId)).toBe(true);
    worker.emit('message', { type: 'turn_input_received', turnId });
    worker.emit('message', { type: 'turn_input_committed', turnId });
  };
  const continuations = (worker: any) => vi.mocked(worker.send).mock.calls.map(call => call[0])
    .filter(message => message?.type === 'message' && message?.turnId?.startsWith('bmx-recovery-'));
  const cardsOf = (sessionReply: any, type: string) => sessionReply.mock.calls
    .filter((call: unknown[]) => call[2] === 'interactive' && JSON.parse(call[1] as string).type === type);

  afterEach(() => {
    vi.unstubAllEnvs();
    invalidateGlobalConfigCache();
    for (const session of sessions.splice(0)) disposeOrdinaryTurnRecovery(session);
  });

  it('is off by default: the failure settles at once with one card naming the provider\'s time, and nothing is continued', async () => {
    const { ds, worker, sessionReply } = await boot({});
    const retryAt = Date.now() + RETRY_AT_OFFSET;
    fail(ds, worker, 'om_original', retryAt);
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({
      logicalTurnId: 'om_original', status: 'attention_required', lastErrorCode: 'recovery_off',
      causeErrorCode: 'provider_server_error', providerRetryAt: retryAt,
    }));
    expect(cardsOf(sessionReply, 'recovery-failed')).toHaveLength(1);
    expect(cardsOf(sessionReply, 'turn-failed')).toHaveLength(0);
    expect(vi.mocked(buildRecoveryFailedCard)).toHaveBeenLastCalledWith(expect.objectContaining({
      continuationOff: { providerRetryAt: new Date(retryAt) },
      outcomeKey: 'card.recovery_failed.outcome.off',
    }));
    expect(ds.agentAttention).toEqual(expect.objectContaining({ kind: 'blocked' }));
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(continuations(worker)).toHaveLength(0);
    expect(cardsOf(sessionReply, 'recovery-failed')).toHaveLength(1);
  });

  it('leaves the provider time off the card when it has already passed', async () => {
    const { ds, worker } = await boot({});
    fail(ds, worker, 'om_original', Date.now() - 1_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.mocked(buildRecoveryFailedCard)).toHaveBeenLastCalledWith(expect.objectContaining({ continuationOff: {} }));
  });

  it('the waiting notice re-checks at send time that the wait is still on', async () => {
    const { ds, worker, sessionReply } = await boot({ providerRecovery: { enabled: true } });
    fail(ds, worker, 'om_original', Date.now() + RETRY_AT_OFFSET);
    await vi.advanceTimersByTimeAsync(0);
    const notice = sessionReply.mock.calls.find((call: unknown[]) => call[2] === 'text') as unknown[] | undefined;
    const beforeWrite = (notice?.[5] as { beforeWrite?: () => void } | undefined)?.beforeWrite;
    expect(beforeWrite).toBeTypeOf('function');
    expect(() => beforeWrite!()).not.toThrow();
    admit(ds, worker, 'om_next');
    expect(() => beforeWrite!()).toThrow();
  });

  it.each([
    ['working', 0], ['analyzing', 0], ['stalled', 0],
    // A usage limit is not someone driving the CLI: the continuation goes and
    // meets the rate-limit handling.
    ['limited', 1],
  ] as const)('a continuation that comes due while the CLI is %s: %i sent', async (status, sent) => {
    const { ds, worker } = await boot({ providerRecovery: { enabled: true } });
    fail(ds, worker, 'om_original', Date.now() + RETRY_AT_OFFSET);
    await vi.advanceTimersByTimeAsync(0);
    ds.lastScreenStatus = status;
    await vi.advanceTimersByTimeAsync(ds.session.ordinaryTurnRecovery!.nextAttemptAt! - Date.now());
    expect(continuations(worker)).toHaveLength(sent);
  });

  it('a 1-hour cache window that closes is explained by the cache on the card', async () => {
    const { ds, worker } = await boot({ providerRecovery: { enabled: true }, promptCache: { ttl: '1h' } });
    worker.emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_original', status: 'failed',
      errorCode: 'provider_server_error', retryable: true,
      providerRetryAtMs: Date.now() + 3 * 60 * 60_000, providerLastSuccessAtMs: Date.now() - 60_000,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.mocked(buildRecoveryFailedCard)).toHaveBeenLastCalledWith(expect.objectContaining({
      recoveryWindow: expect.objectContaining({ minutes: 55, followsCache: true }),
    }));
  });

  it('with it off, the next admitted message clears that failure\'s attention, as before', async () => {
    const { ds, worker } = await boot({});
    fail(ds, worker, 'om_original');
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.agentAttention).toEqual(expect.objectContaining({ kind: 'blocked' }));
    admit(ds, worker, 'om_next');
    expect(ds.agentAttention).toBeUndefined();
    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({ logicalTurnId: 'om_next', status: 'running' }));
  });

  it.each([
    ['the machine-wide switch', {}, true],
    ['a bot override that switches it off under the global "on"', { providerRecovery: { enabled: false } }, false],
  ])('follows %s', async (_label, botConfig, expectRecovery) => {
    const configPath = join(mkdtempSync(join(tmpdir(), 'botmux-provider-recovery-')), 'config.json');
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', configPath);
    writeFileSync(configPath, JSON.stringify({ providerRecovery: { enabled: true, maxWaitMinutes: 20 } }));
    invalidateGlobalConfigCache();
    const { ds, worker, sessionReply } = await boot(botConfig);
    fail(ds, worker, 'om_original');
    await vi.advanceTimersByTimeAsync(0);
    if (expectRecovery) {
      expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({ status: 'backoff', windowMinutes: 20 }));
      expect(cardsOf(sessionReply, 'recovery-failed')).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(continuations(worker)).toHaveLength(1);
    } else {
      expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({ lastErrorCode: 'recovery_off' }));
      expect(cardsOf(sessionReply, 'recovery-failed')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(continuations(worker)).toHaveLength(0);
    }
  });

  it('switching it off during a wait: the card stops promising a time at once, and it settles with one notice when due', async () => {
    const { bot, ds, worker, sessionReply } = await boot({ providerRecovery: { enabled: true } });
    fail(ds, worker, 'om_original', Date.now() + RETRY_AT_OFFSET);
    await vi.advanceTimersByTimeAsync(0);
    const waiting = ds.session.ordinaryTurnRecovery!;
    expect(waiting.status).toBe('backoff');
    ds.lastScreenStatus = 'idle';
    expect(streamCardLabel(ds)).toEqual({ recoveryAt: waiting.nextAttemptAt });
    (bot.config as any).providerRecovery = { enabled: false };
    expect(streamCardLabel(ds)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(waiting.nextAttemptAt! - Date.now());
    expect(continuations(worker)).toHaveLength(0);
    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({
      status: 'attention_required', lastErrorCode: 'recovery_disabled', warningDispatched: true,
    }));
    expect(cardsOf(sessionReply, 'recovery-failed')).toHaveLength(1);
    expect(ds.agentAttention?.reason).toMatch(/自动续跑已关闭|Automatic continuation/);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(continuations(worker)).toHaveLength(0);
  });

  it('a wait settled by switching it off ends like any failure left to a person: the card keeps the message, the next one clears the attention', async () => {
    const { bot, ds, worker } = await boot({ providerRecovery: { enabled: true } });
    admit(ds, worker, 'om_wait');
    fail(ds, worker, 'om_wait', Date.now() + RETRY_AT_OFFSET);
    await vi.advanceTimersByTimeAsync(0);
    (bot.config as any).providerRecovery = { enabled: false };
    await vi.advanceTimersByTimeAsync(ds.session.ordinaryTurnRecovery!.nextAttemptAt! - Date.now());
    expect(vi.mocked(buildRecoveryFailedCard)).toHaveBeenLastCalledWith(expect.objectContaining({ task: 'message om_wait' }));
    expect(ds.agentAttention).toEqual(expect.objectContaining({ kind: 'blocked' }));
    admit(ds, worker, 'om_next');
    complete(ds, worker, 'om_next');
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.agentAttention).toBeUndefined();
  });

  it('switching it off during a wait and then sending a message replaces the wait quietly, as a new message always did', async () => {
    const { bot, ds, worker, sessionReply } = await boot({ providerRecovery: { enabled: true } });
    fail(ds, worker, 'om_original', Date.now() + RETRY_AT_OFFSET);
    await vi.advanceTimersByTimeAsync(0);
    (bot.config as any).providerRecovery = { enabled: false };
    await vi.advanceTimersByTimeAsync(30_000);
    admit(ds, worker, 'om_next');
    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({ logicalTurnId: 'om_next', status: 'running' }));
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(cardsOf(sessionReply, 'recovery-failed')).toHaveLength(0);
    expect(continuations(worker)).toHaveLength(0);
  });

  it('switching it off while a continuation runs keeps its lost-terminal check', async () => {
    const { bot, ds, worker, sessionReply } = await boot({ providerRecovery: { enabled: true } });
    fail(ds, worker, 'om_original');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(continuations(worker)).toHaveLength(1);
    const continuation = continuations(worker)[0];
    worker.emit('message', { type: 'turn_input_received', turnId: continuation.turnId });
    worker.emit('message', { type: 'turn_input_committed', turnId: continuation.turnId });
    (bot.config as any).providerRecovery = { enabled: false };
    // The CLI goes idle but the continuation's own terminal never arrives.
    worker.emit('message', { type: 'prompt_ready' });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({
      status: 'attention_required', lastErrorCode: 'recovery_outcome_unverified',
    }));
    expect(cardsOf(sessionReply, 'recovery-failed')).toHaveLength(1);
  });

  it('a restart with a hand-off interrupted mid-way settles it even though the switch is off', async () => {
    const { ds, sessionReply } = await boot({}, ds => {
      ds.session.ordinaryTurnRecovery = {
        logicalTurnId: 'om_before', currentTurnId: 'bmx-recovery-before', continuationsStarted: 1,
        status: 'dispatching', causeErrorCode: 'provider_server_error',
      };
    });
    await vi.advanceTimersByTimeAsync(0);
    // Settled (and announced) on attach; the fork's own turn then takes the slot.
    expect(cardsOf(sessionReply, 'recovery-failed')).toHaveLength(1);
    expect(vi.mocked(buildRecoveryFailedCard)).toHaveBeenCalledWith(expect.objectContaining({
      logicalTurnId: 'om_before', outcomeKey: 'card.recovery_failed.outcome.interrupted',
    }));
    expect(ds.session.ordinaryTurnRecovery?.status).not.toBe('dispatching');
  });

  it('follows the prompt cache this session\'s CLI was started with, not a later change of the bot', async () => {
    const { bot, ds, worker } = await boot({ providerRecovery: { enabled: true } });
    (bot.config as any).promptCache = { ttl: '1h' };
    fail(ds, worker, 'om_original');
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({ status: 'backoff', windowMinutes: 15 }));
    expect(ds.session.ordinaryTurnRecovery?.windowFollowsCache).toBeUndefined();
  });

  it('switching it off: the next failure is not continued', async () => {
    const { bot, ds, worker, sessionReply } = await boot({ providerRecovery: { enabled: true } });
    complete(ds, worker, 'om_original');
    await vi.advanceTimersByTimeAsync(0);
    (bot.config as any).providerRecovery = { enabled: false };
    admit(ds, worker, 'om_next');
    fail(ds, worker, 'om_next');
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({ logicalTurnId: 'om_next', lastErrorCode: 'recovery_off' }));
    expect(cardsOf(sessionReply, 'recovery-failed')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(continuations(worker)).toHaveLength(0);
  });

  it('switching it on applies to the next failure without restarting the session', async () => {
    const { bot, ds, worker } = await boot({});
    complete(ds, worker, 'om_original');
    await vi.advanceTimersByTimeAsync(0);
    (bot.config as any).providerRecovery = { enabled: true };
    admit(ds, worker, 'om_next');
    fail(ds, worker, 'om_next');
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('backoff');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(continuations(worker)).toHaveLength(1);
  });

  it('carries the saved hook envelope into a non-direct-failure live continuation', async () => {
    const envelope = '<botmux_reminder>LIVE_CONTINUATION_ENVELOPE</botmux_reminder>';
    const { ds, worker } = await boot(
      { providerRecovery: { enabled: true } }, undefined,
      { content: 'warm up', hookEnvelope: envelope },
    );
    fail(ds, worker, 'om_original');
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2_000);
    const continuation = continuations(worker)[0];
    expect(continuation.content).toContain('[BOTMUX_RECOVERY]');
    const visible = continuation.content.includes(envelope)
      ? continuation.content
      : claimPromptContext(
        ds.session.sessionId,
        continuation.turnId,
        fingerprintPromptText(continuation.content),
        prefixOf(continuation.content),
      );
    expect(visible).toContain(envelope);
  });

  it('carries the saved hook envelope into a direct-failure continuation that reforks', async () => {
    const envelope = '<botmux_reminder>DORMANT_CONTINUATION_ENVELOPE</botmux_reminder>';
    const { ds, worker } = await boot(
      { providerRecovery: { enabled: true } }, undefined,
      { content: 'warm up', hookEnvelope: envelope },
    );
    worker.emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_original', status: 'failed',
      errorCode: 'provider_server_error', retryable: true, directFailure: true,
    });
    await vi.advanceTimersByTimeAsync(0);
    ds.session.lastFailedTurn = {
      turnId: 'om_original', userPrompt: 'warm up', cliInput: 'warm up', hookEnvelope: envelope,
      failedAt: new Date().toISOString(), status: 'failed', directFailure: true, retryCount: 0,
    };
    worker.killed = true;
    ds.worker = null;
    await vi.advanceTimersByTimeAsync(2_000);
    const next = forkMock.mock.results.at(-1)!.value;
    expect(next).not.toBe(worker);
    const init = vi.mocked(next.send).mock.calls.map(call => call[0])
      .find(message => message?.type === 'init' && message?.turnId?.startsWith('bmx-recovery-'));
    expect(init.prompt).toContain('[BOTMUX_RECOVERY]');
    expect(init.prompt).toContain(envelope);
  });
});

describe('Codex capacity recovery', () => {
  async function boot(botOverrides: Record<string, unknown> = {}) {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ codexCapacityRecovery: true, ...botOverrides }));
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_card');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => REPO, getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    forkWorker(ds, 'original task', 'om_capacity');
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'ready', port: 3456, token: 'token' });
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_capacity' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_capacity' });
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(worker.send).mockImplementation((_message: any, callback?: (err?: Error | null) => void) => {
      callback?.(null); return true;
    });
    worker.send.mockClear(); sessionReply.mockClear();
    return { ds, worker, sessionReply };
  }
  function continuations(worker: any) {
    return vi.mocked(worker.send).mock.calls.map(call => call[0] as any)
      .filter(message => message?.type === 'message' && message.turnId?.startsWith('bmx-recovery-'));
  }
  function fail(ds: DaemonSession, worker: any, turnId = 'om_capacity', errorCode = 'codex_capacity_exceeded') {
    worker.emit('message', { type: 'final_output', turnId, lastUuid: turnId, content: 'capacity diagnostic', turnFailed: true, turnFailureCode: errorCode });
    worker.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId, status: 'failed', errorCode });
  }

  it.each([undefined, false])('does not inject recovery inputs when the opt-in is %s', async codexCapacityRecovery => {
    const { ds, worker, sessionReply } = await boot({ codexCapacityRecovery });
    fail(ds, worker);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(continuations(worker)).toHaveLength(0);
    expect(ds.session.ordinaryTurnRecovery).toBeUndefined();
    expect(sessionReply).toHaveBeenCalledOnce();
  });

  it('does not restore an old persisted Codex backoff when the opt-in is absent', async () => {
    const { ds, worker, sessionReply } = await boot({ codexCapacityRecovery: undefined });
    ds.session.ordinaryTurnRecovery = {
      logicalTurnId: 'om_capacity', currentTurnId: 'om_capacity', status: 'backoff', continuationsStarted: 0,
      nextAttemptAt: Date.now() - 1, lastErrorCode: 'codex_capacity_exceeded',
    };
    expect(ensureOrdinaryTurnRecoveryAttached(ds)).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(continuations(worker)).toHaveLength(0);
    expect(ds.session.ordinaryTurnRecovery).toMatchObject({ status: 'cancelled', warningDispatched: true });
    expect(sessionReply).toHaveBeenCalledOnce();
  });

  it.each(['final-first', 'terminal-first'] as const)('opt-off mid-backoff settles durably and sends one card (%s)', async order => {
    const { ds, worker, sessionReply } = await boot();
    let durable: any;
    vi.mocked(sessionStore.updateSession).mockImplementation(s => { durable = structuredClone(s.ordinaryTurnRecovery); });
    if (order === 'final-first') fail(ds, worker);
    else worker.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_capacity', status: 'failed', errorCode: 'codex_capacity_exceeded' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('backoff');
    vi.mocked(getBot).mockImplementation(() => defaultBot({ codexCapacityRecovery: false }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(continuations(worker)).toHaveLength(0);
    expect(sessionReply).toHaveBeenCalledOnce();
    expect(ds.agentAttention).toBeDefined();
    expect(durable).toMatchObject({ status: 'cancelled', lastErrorCode: 'recovery_disabled', warningDispatched: true });
    // A late rollout must not duplicate the explicit opt-off notice.
    worker.emit('message', { type: 'final_output', turnId: 'om_capacity', lastUuid: 'disabled-diagnostic', content: 'capacity diagnostic', turnFailed: true, turnFailureCode: 'codex_capacity_exceeded' });
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionReply).toHaveBeenCalledOnce();
    disposeOrdinaryTurnRecovery(ds.session);
    // Fresh process with only the durable row, and the feature enabled again.
    const restored = makeDs({ session: { ...structuredClone(ds.session), ordinaryTurnRecovery: structuredClone(durable) } });
    vi.mocked(getBot).mockImplementation(() => defaultBot({ codexCapacityRecovery: true }));
    ensureOrdinaryTurnRecoveryAttached(restored);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(restored.session.ordinaryTurnRecovery?.status).toBe('cancelled');
    expect(sessionReply).toHaveBeenCalledOnce();
    expect(continuations(worker)).toHaveLength(0);
  });

  it.each([[60_000, true], [-60_000, false]] as const)(
    'a failure card outside any recovery names an upcoming provider time only (offset %i)', async (offset, shown) => {
      const { ds, worker } = await boot({ codexCapacityRecovery: undefined });
      // A terminal no recovery owns gets the generic failure card.
      worker.emit('message', {
        type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_capacity', status: 'ambiguous',
        errorCode: 'cli_exit', providerRetryAtMs: Date.now() + offset,
      });
      await vi.advanceTimersByTimeAsync(0);
      const opts = vi.mocked(buildTurnFailedCard).mock.calls.at(-1)?.[0] as { providerRetryAt?: Date } | undefined;
      expect(opts).toBeDefined();
      expect(opts!.providerRetryAt !== undefined).toBe(shown);
    });

  it('a restart with the opt-in off still delivers a failure card it owed but never recorded', async () => {
    const { ds, sessionReply } = await boot({ codexCapacityRecovery: undefined });
    ds.session.ordinaryTurnRecovery = {
      logicalTurnId: 'om_capacity', currentTurnId: 'om_capacity', status: 'exhausted', continuationsStarted: 2,
      lastErrorCode: 'codex_capacity_exceeded', alertSentAt: Date.now(), warningDispatched: true, failureNoticeOwed: true,
    };
    expect(ensureOrdinaryTurnRecoveryAttached(ds)).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sessionReply).toHaveBeenCalledOnce();
  });

  it('a restart with the opt-in off still re-arms the silent mark of a scheduled turn it tracked', async () => {
    const { ds } = await boot({ codexCapacityRecovery: undefined });
    const fire = 'schedule:task-1:00000000-0000-4000-8000-000000000001';
    ds.session.ordinaryTurnRecovery = {
      logicalTurnId: fire, currentTurnId: fire, status: 'completed', continuationsStarted: 0, silentLogicalTurnIds: [fire],
    };
    expect(isSilentScheduledTurn(ds, fire)).toBe(false);
    expect(ensureOrdinaryTurnRecoveryAttached(ds)).toBe(false);
    expect(isSilentScheduledTurn(ds, fire)).toBe(true);
  });

  it('its backoff keeps the card as before even where the Claude auto-continue switch is on', async () => {
    const { ds, worker } = await boot({ providerRecovery: { enabled: true } });
    fail(ds, worker);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('backoff');
    ds.lastScreenStatus = 'idle';
    expect(streamCardLabel(ds)).not.toEqual(expect.objectContaining({ recoveryAt: expect.any(Number) }));
  });

  it('a turn typed in the terminal during the capacity backoff leaves it running as before', async () => {
    const { ds, worker } = await boot();
    fail(ds, worker);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('backoff');
    worker.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'local-u-typed', status: 'completed' });
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('backoff');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(continuations(worker)).toHaveLength(1);
  });

  it('opt-off followed by a diagnostic before the timer settles once without a second card', async () => {
    const { ds, worker, sessionReply } = await boot();
    worker.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_capacity', status: 'failed', errorCode: 'codex_capacity_exceeded' });
    await vi.advanceTimersByTimeAsync(1_000);
    vi.mocked(getBot).mockImplementation(() => defaultBot({ codexCapacityRecovery: false }));
    worker.emit('message', { type: 'final_output', turnId: 'om_capacity', lastUuid: 'before-opt-off-timer', content: 'capacity diagnostic', turnFailed: true, turnFailureCode: 'codex_capacity_exceeded' });
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledOnce());
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('cancelled');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(continuations(worker)).toHaveLength(0);
    expect(sessionReply).toHaveBeenCalledOnce();
  });

  it('turning recovery off after success still suppresses the already recovered predecessor diagnostic', async () => {
    const { ds, worker, sessionReply } = await boot();
    worker.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_capacity', status: 'failed', errorCode: 'codex_capacity_exceeded' });
    await vi.advanceTimersByTimeAsync(15_000);
    const turnId = continuations(worker)[0].turnId;
    worker.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId, status: 'completed' });
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(getBot).mockImplementation(() => defaultBot({ codexCapacityRecovery: false }));
    worker.emit('message', { type: 'final_output', turnId: 'om_capacity', lastUuid: 'success-then-opt-off', content: 'obsolete diagnostic', turnFailed: true, turnFailureCode: 'codex_capacity_exceeded' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sessionReply).not.toHaveBeenCalled();
    expect(continuations(worker)).toHaveLength(1);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('completed');
  });

  it('opt-off save failure still fences the pending recovery and reports its failure once', async () => {
    const { ds, worker, sessionReply } = await boot();
    fail(ds, worker);
    await vi.advanceTimersByTimeAsync(1_000);
    vi.mocked(sessionStore.updateSession).mockImplementation(s => {
      if (s.ordinaryTurnRecovery?.status === 'cancelled') throw new Error('disk full on opt-off');
    });
    vi.mocked(getBot).mockImplementation(() => defaultBot({ codexCapacityRecovery: false }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(continuations(worker)).toHaveLength(0);
    expect(ds.session.ordinaryTurnRecovery).toMatchObject({ status: 'cancelled', warningDispatched: true });
    expect(ds.agentAttention).toBeDefined();
    expect(sessionReply).toHaveBeenCalledOnce();
  });

  it('turning the opt-in off before failure keeps the normal failure UI', async () => {
    const { ds, worker, sessionReply } = await boot();
    vi.mocked(getBot).mockImplementation(() => defaultBot({ codexCapacityRecovery: false }));
    fail(ds, worker);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(continuations(worker)).toHaveLength(0);
    expect(sessionReply).toHaveBeenCalledOnce();
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('cancelled');
  });

  it('continues capacity failures twice with backoff and one actionable exhaustion card', async () => {
    const { ds, worker, sessionReply } = await boot();
    fail(ds, worker);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(continuations(worker)).toHaveLength(0);
    expect(sessionReply).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(continuations(worker)).toHaveLength(1);
    const first = continuations(worker)[0];
    expect(first.content).toContain('checkpoint');
    expect(first.content).not.toContain('original task');
    worker.emit('message', { type: 'turn_input_received', turnId: first.turnId });
    worker.emit('message', { type: 'turn_input_committed', turnId: first.turnId });
    fail(ds, worker, first.turnId);
    await vi.advanceTimersByTimeAsync(44_999);
    expect(continuations(worker)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    const second = continuations(worker)[1];
    expect(second.turnId).not.toBe(first.turnId);
    worker.emit('message', { type: 'turn_input_received', turnId: second.turnId });
    worker.emit('message', { type: 'turn_input_committed', turnId: second.turnId });
    fail(ds, worker, second.turnId);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(continuations(worker)).toHaveLength(2);
    expect(ds.session.ordinaryTurnRecovery).toMatchObject({ status: 'exhausted', continuationsStarted: 2 });
    expect(sessionReply).toHaveBeenCalledOnce();
    expect(sessionReply.mock.calls[0][1]).toContain('recovery-failed');
  });

  it('uses capacity advice for a Codex runtime with a custom display name', async () => {
    const { ds, worker } = await boot({ wrapperCli: undefined, cliRuntime: {
      id: 'vendor-codex', displayName: 'VendorCodex', executable: '/opt/vendor-codex', update: { provider: 'none' },
    } });
    fail(ds, worker);
    await vi.advanceTimersByTimeAsync(15_000);
    fail(ds, worker, continuations(worker)[0].turnId);
    await vi.advanceTimersByTimeAsync(45_000);
    fail(ds, worker, continuations(worker)[1].turnId);
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.agentAttention?.reason).toContain('VendorCodex');
    expect(ds.agentAttention?.reason).toMatch(/切换模型|change models/);
  });

  it.each(['codex_auth_failed', 'codex_rate_limited', 'codex_upstream_error', 'codex_connection_failed'])(
    'keeps %s on the normal failure path without automatic continuation', async errorCode => {
      const { ds, worker, sessionReply } = await boot();
      fail(ds, worker, 'om_capacity', errorCode);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(continuations(worker)).toHaveLength(0);
      expect(sessionReply).toHaveBeenCalledOnce();
    },
  );

  it('new user input cancels the backoff and cannot revive the failed task', async () => {
    const { ds, worker } = await boot();
    fail(ds, worker);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sendWorkerInput(ds, 'new task', 'om_new')).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(continuations(worker)).toHaveLength(0);
    expect(ds.session.ordinaryTurnRecovery).toMatchObject({ logicalTurnId: 'om_new', status: 'running' });
  });

  it('a type-ahead successor prevents late predecessor failure from scheduling recovery', async () => {
    const { ds, worker } = await boot();
    expect(sendWorkerInput(ds, 'new task', 'om_new')).toBe(true);
    fail(ds, worker);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(continuations(worker)).toHaveLength(0);
    expect(ds.session.ordinaryTurnRecovery?.logicalTurnId).toBe('om_new');
  });

  it('Ctrl+C cancels recovery during the backoff', async () => {
    const { ds, worker } = await boot();
    fail(ds, worker);
    await vi.advanceTimersByTimeAsync(1_000);
    const { sendWorkerSessionInput } = await import('../src/core/worker-pool.js');
    expect(sendWorkerSessionInput(ds, { type: 'term_action', key: 'ctrlc' })).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(continuations(worker)).toHaveLength(0);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('cancelled');
  });

  it('backoff persistence failure still delivers exactly one failure card', async () => {
    const { ds, worker, sessionReply } = await boot();
    vi.mocked(sessionStore.updateSession).mockImplementation(s => {
      if (s.ordinaryTurnRecovery?.status === 'backoff') throw new Error('disk full saving backoff');
    });
    fail(ds, worker);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(continuations(worker)).toHaveLength(0);
    expect(sessionReply).toHaveBeenCalledOnce();
    expect(sessionReply.mock.calls[0][1]).toContain('turn-failed');
  });

  it.each(['ctrlc', 'esc'] as const)('%s cancellation lets a late capacity diagnostic use the failure UI', async key => {
    const { ds, worker, sessionReply } = await boot();
    worker.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_capacity', status: 'failed', errorCode: 'codex_capacity_exceeded' });
    await vi.advanceTimersByTimeAsync(1_000);
    const { sendWorkerSessionInput } = await import('../src/core/worker-pool.js');
    expect(sendWorkerSessionInput(ds, { type: 'term_action', key })).toBe(true);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('cancelled');
    worker.emit('message', { type: 'final_output', turnId: 'om_capacity', lastUuid: 'late-after-stop', content: 'late capacity diagnostic', turnFailed: true, turnFailureCode: 'codex_capacity_exceeded' });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(continuations(worker)).toHaveLength(0);
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledOnce());
  });

  it('a timer persistence failure stops recovery without crashing or executing input', async () => {
    const { ds, worker, sessionReply } = await boot();
    fail(ds, worker);
    await vi.advanceTimersByTimeAsync(1_000);
    vi.mocked(sessionStore.updateSession).mockImplementationOnce(() => { throw new Error('disk full'); });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(continuations(worker)).toHaveLength(0);
    expect(ds.session.ordinaryTurnRecovery).toMatchObject({ status: 'attention_required', lastErrorCode: 'recovery_persist_failed' });
    expect(sessionReply).toHaveBeenCalledOnce();
  });

  it('suppresses a capacity fallback arriving after the RPC terminal', async () => {
    const { ds, worker, sessionReply } = await boot();
    worker.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_capacity', status: 'failed', errorCode: 'codex_capacity_exceeded' });
    await vi.advanceTimersByTimeAsync(0);
    worker.emit('message', { type: 'final_output', turnId: 'om_capacity', lastUuid: 'om_capacity', content: 'late capacity diagnostic', turnFailed: true, turnFailureCode: 'codex_capacity_exceeded' });
    await vi.advanceTimersByTimeAsync(14_999);
    expect(sessionReply).not.toHaveBeenCalled();
    expect(continuations(worker)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(continuations(worker)).toHaveLength(1);
  });

  it('does not show an old capacity diagnostic after its continuation succeeded', async () => {
    const { ds, worker, sessionReply } = await boot();
    worker.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_capacity', status: 'failed', errorCode: 'codex_capacity_exceeded' });
    await vi.advanceTimersByTimeAsync(15_000);
    const turnId = continuations(worker)[0].turnId;
    worker.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId, status: 'completed' });
    await vi.advanceTimersByTimeAsync(0);
    worker.emit('message', { type: 'final_output', turnId: 'om_capacity', lastUuid: 'very-late-capacity', content: 'obsolete capacity diagnostic', turnFailed: true, turnFailureCode: 'codex_capacity_exceeded' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('completed');
    expect(continuations(worker)).toHaveLength(1);
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('never continues a capacity failure that belongs to an HTTP waiter', async () => {
    const { ds, worker, sessionReply } = await boot();
    const reject = vi.fn();
    ds.pendingWaitPromises = new Map([['om_capacity', { resolve: vi.fn(), reject }]]);
    fail(ds, worker);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reject).toHaveBeenCalledOnce();
    expect(continuations(worker)).toHaveLength(0);
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('a completed continuation settles recovery without another retry', async () => {
    const { ds, worker } = await boot();
    fail(ds, worker);
    await vi.advanceTimersByTimeAsync(15_000);
    const turnId = continuations(worker)[0].turnId;
    worker.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId, status: 'completed' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(continuations(worker)).toHaveLength(1);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('completed');
  });
});

describe('Codex transient (gateway 5xx / connection) recovery', () => {
  /** One live bot object, so a `/botconfig` flip mid-test is visible to the
   *  already-attached coordinator exactly as in production. */
  async function boot(botOverrides: Record<string, unknown> = {}, listener: boolean | 'no-sender' | 'human' = false, prepareRawInputTurn?: () => Promise<void>, callerOverrides: Record<string, unknown> = {}) {
    const bot = defaultBot({ codexTransientRecovery: true, ...botOverrides });
    vi.mocked(getBot).mockImplementation(() => bot);
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_card');
    initWorkerPool({ prepareRawInputTurn: prepareRawInputTurn ?? (async () => {}), sessionReply, getSessionWorkingDir: () => REPO, getActiveCount: () => 1, closeSession: vi.fn() });
    const ds = makeDs();
    if (listener) {
      ds.session.larkAppId = ds.larkAppId;
      bot.config.globalMessageListener = { enabled: true, prompt: 'observe' };
      ds.session.messageListenerExecution = bindMessageListenerExecution('om_gateway', bot.config.globalMessageListener, undefined, ds.chatId);
    }
    forkWorker(ds, listener === true || listener === 'human' ? { content: 'original task', trustedCaller: {
      observedByListener: true, senderType: listener === 'human' ? 'user' : 'bot', requestUserOpenId: 'ou_source',
      requestLarkAppId: ds.larkAppId, requestUserUnionId: 'on_source', ...callerOverrides,
    } } : 'original task', 'om_gateway');
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'ready', port: 3456, token: 'token' });
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_gateway' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_gateway' });
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(worker.send).mockImplementation((_message: any, callback?: (err?: Error | null) => void) => {
      callback?.(null); return true;
    });
    worker.send.mockClear(); sessionReply.mockClear();
    return { bot, ds, worker, sessionReply };
  }
  function continuations(worker: any) {
    return vi.mocked(worker.send).mock.calls.map(call => call[0] as any)
      .filter(message => message?.type === 'message' && message.turnId?.startsWith('bmx-recovery-'));
  }
  function fail(ds: DaemonSession, worker: any, turnId = 'om_gateway', errorCode = 'codex_upstream_error') {
    worker.emit('message', { type: 'final_output', turnId, lastUuid: turnId, content: 'gateway diagnostic', turnFailed: true, turnFailureCode: errorCode });
    worker.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId, status: 'failed', errorCode });
  }
  function accept(worker: any, turnId: string) {
    worker.emit('message', { type: 'turn_input_received', turnId });
    worker.emit('message', { type: 'turn_input_committed', turnId });
  }
  /** Fail the original turn and every continuation until the ladder runs out. */
  async function failUntilExhausted(ds: DaemonSession, worker: any, errorCode: string) {
    fail(ds, worker, 'om_gateway', errorCode);
    await vi.advanceTimersByTimeAsync(0);
    for (let index = 0; index < 20; index++) {
      if (ds.session.ordinaryTurnRecovery?.status !== 'backoff') break;
      await vi.advanceTimersByTimeAsync(Math.max(0, ds.session.ordinaryTurnRecovery.nextAttemptAt! - Date.now()));
      await vi.advanceTimersByTimeAsync(0);
      const continued = continuations(worker)[index];
      accept(worker, continued.turnId);
      fail(ds, worker, continued.turnId, errorCode);
      await vi.advanceTimersByTimeAsync(0);
    }
    await vi.advanceTimersByTimeAsync(600_000);
  }

  it.each(['codex_upstream_error', 'codex_connection_failed'])(
    'continues %s five times without an early card, then posts one generic failure card', async errorCode => {
      const { ds, worker, sessionReply } = await boot();
      await failUntilExhausted(ds, worker, errorCode);
      const sent = continuations(worker);
      expect(sent).toHaveLength(5);
      expect(new Set(sent.map(message => message.turnId)).size).toBe(5);
      expect(sent[0].content).toContain('checkpoint');
      expect(ds.session.ordinaryTurnRecovery).toMatchObject({ status: 'exhausted', continuationsStarted: 5 });
      // Six failed terminals, one card: nothing was posted while recovering.
      expect(sessionReply).toHaveBeenCalledOnce();
      expect(sessionReply.mock.calls[0][1]).toContain('recovery-failed');
      expect(ds.agentAttention?.reason).not.toMatch(/切换模型|change models/);
    },
  );

  const listenerOnly = { codexTransientRecovery: undefined, codexListenerTransientRecovery: true };
  const listenerOwner = (name: string) => ({
    openId: `ou_${name}`, unionId: `on_${name}`, email: `${name}@example.com`, source: 'bot_config' as const,
  });
  function installListenerOwner(owner: ReturnType<typeof listenerOwner>): void {
    const path = join(REPO, `listener-owner-${owner.unionId}.json`);
    writeFileSync(path, JSON.stringify([{ larkAppId: 'app_test', botActorOwnerBindings: [{
      sourceBotOpenId: 'ou_source', sourceBotUnionId: 'on_source',
      ownerUnionId: owner.unionId, ownerEmail: owner.email,
    }] }]));
    vi.mocked(getLoadedConfigPath).mockReturnValue(path);
    vi.mocked(larkGet).mockImplementation(async (_client, url) => String(url).includes(owner.unionId)
      ? { code: 0, data: { user: { open_id: owner.openId, union_id: owner.unionId, enterprise_email: owner.email } } }
      : { code: 999 });
  }
  it('preserves the observed bot and exact message on a listener continuation, with no success alert', async () => {
    const { ds, worker, sessionReply } = await boot(listenerOnly, true);
    fail(ds, worker);
    await vi.advanceTimersByTimeAsync(15_000);
    const [next] = continuations(worker);
    expect(next?.trustedCaller).toEqual({ observedByListener: true, requestUserOpenId: 'ou_source',
      senderType: 'bot', requestLarkAppId: ds.larkAppId, requestUserUnionId: 'on_source', listenerSourceMessageId: 'om_gateway' });
    expect(ds.session.messageListenerExecutions?.[next.turnId]).toMatchObject({ turnId: next.turnId, chatId: ds.chatId });
    accept(worker, next.turnId);
    worker.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: next.turnId, status: 'completed' });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(sessionReply).not.toHaveBeenCalled();
    expect(continuations(worker)).toHaveLength(1);
    expect(ds.preparingInteractiveTurn).toBeUndefined();
  });
  it('rebinds the current canonical bot owner before identity preparation and again before enqueue', async () => {
    const previous = listenerOwner('oldowner');
    const current = listenerOwner('currentowner');
    installListenerOwner(current);
    const { ds, worker, sessionReply } = await boot({ ...listenerOnly,
      triggerUserAuth: { enabled: true, tools: ['lark-cli'], allowBotActorOwner: true } }, true, undefined, { botOwner: previous });
    fail(ds, worker);
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.waitFor(() => expect(continuations(worker)).toHaveLength(1), { timeout: 2_000, interval: 10 });
    const [next] = continuations(worker);
    expect(next?.trustedCaller).toMatchObject({ requestUserUnionId: 'on_source', botOwner: current });
    expect(next?.trustedCaller.botOwner).not.toEqual(previous);
    expect(ds.preparingInteractiveTurn).toBeUndefined();
    expect(vi.mocked(larkGet).mock.calls).toHaveLength(2);
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it.each(['missing', 'policy', 'contact'])('rejects an unverified listener owner before preparation: %s', async variant => {
    const previous = listenerOwner('oldowner');
    const current = listenerOwner('currentowner');
    installListenerOwner(current);
    if (variant === 'missing') {
      const path = join(REPO, 'listener-owner-missing.json');
      writeFileSync(path, JSON.stringify([{ larkAppId: 'app_test' }]));
      vi.mocked(getLoadedConfigPath).mockReturnValue(path);
    }
    if (variant === 'contact') {
      vi.mocked(larkGet).mockImplementation(async () => ({ code: 0, data: { user: {
        open_id: current.openId, union_id: current.unionId, enterprise_email: 'mismatch@example.com',
      } } }));
    }
    const prepare = vi.fn(async () => {});
    const { ds, worker, sessionReply } = await boot({ ...listenerOnly,
      triggerUserAuth: { enabled: true, tools: ['lark-cli'], allowBotActorOwner: variant !== 'policy' } }, true, prepare, { botOwner: previous });
    fail(ds, worker);
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.waitFor(() => expect(ds.session.ordinaryTurnRecovery?.status).toBe('attention_required'), { timeout: 2_000, interval: 10 });
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.session.ordinaryTurnRecovery?.lastErrorCode).toBe('recovery_enqueue_failed');
    expect(prepare).not.toHaveBeenCalled();
    expect(continuations(worker)).toHaveLength(0);
    expect(ds.preparingInteractiveTurn).toBeUndefined();
    expect(sessionReply).toHaveBeenCalledOnce();
  });

  it('rejects a canonical owner change that lands during identity preparation', async () => {
    const previous = listenerOwner('oldowner');
    const initial = listenerOwner('initialowner');
    const replacement = listenerOwner('replacementowner');
    installListenerOwner(initial);
    const { ds, worker, sessionReply } = await boot({ ...listenerOnly,
      triggerUserAuth: { enabled: true, tools: ['lark-cli'], allowBotActorOwner: true } }, true,
    async () => { installListenerOwner(replacement); }, { botOwner: previous });
    fail(ds, worker);
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.waitFor(() => expect(ds.session.ordinaryTurnRecovery?.status).toBe('attention_required'), { timeout: 2_000, interval: 10 });
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.session.ordinaryTurnRecovery?.lastErrorCode).toBe('recovery_enqueue_failed');
    expect(continuations(worker)).toHaveLength(0);
    expect(ds.preparingInteractiveTurn).toBeUndefined();
    expect(sessionReply).toHaveBeenCalledOnce();
  });

  it.each([
    ['listener-replaced', 'codex_upstream_error'],
    ['listener-chat-transferred', 'codex_upstream_error'],
    ['listener-cli-changed', 'codex_upstream_error'],
    ['codexListenerTransientRecovery', 'codex_upstream_error'],
    ['codexCapacityRecovery', 'codex_capacity_exceeded'],
  ])('checks %s again after asynchronous preparation', async (key, code) => {
    let release!: () => void;
    const { bot, ds, worker, sessionReply } = await boot({ ...listenerOnly, codexCapacityRecovery: true },
      true, () => new Promise<void>(resolve => { release = resolve; }));
    fail(ds, worker, 'om_gateway', code);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('dispatching');
    if (key === 'listener-replaced') bot.config.globalMessageListener.prompt = 'replaced';
    else if (key === 'listener-chat-transferred') {
      ds.chatId = 'oc_transferred';
      ds.session.chatId = 'oc_transferred';
    } else if (key === 'listener-cli-changed') ds.session.cliId = 'claude-code';
    else bot.config[key] = false;
    release();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(continuations(worker)).toHaveLength(0);
    expect(sessionReply).toHaveBeenCalledOnce();
  });

  it('times out stuck listener identity preparation once and fences late completion', async () => {
    let release!: () => void;
    const { ds, worker, sessionReply } = await boot(listenerOnly, true,
      () => new Promise<void>(resolve => { release = resolve; }));
    fail(ds, worker);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('dispatching');
    expect(continuations(worker)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(GRANT_ROUTE_CLIENT_TIMEOUT_MS);
    expect(ds.session.ordinaryTurnRecovery).toMatchObject({
      status: 'attention_required', lastErrorCode: RECOVERY_PREPARE_TIMEOUT, warningDispatched: true,
    });
    expect(ds.preparingInteractiveTurn).toBeUndefined();
    expect(sessionReply).toHaveBeenCalledOnce();
    expect(ds.agentAttention?.reason).toBe(tr('worker.ordinary_recovery_enqueue_failed', { cliName: 'Codex' },
      botLocale(getBot(ds.larkAppId).config)));
    expect(vi.mocked(buildRecoveryFailedCard).mock.calls.at(-1)?.[0]).toMatchObject({
      causeKey: 'card.recovery_failed.cause.provider_unreachable',
      outcomeKey: 'card.recovery_failed.outcome.not_submitted',
      errorCodes: ['codex_upstream_error', RECOVERY_PREPARE_TIMEOUT],
    });
    release();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(continuations(worker)).toHaveLength(0);
    expect(sessionReply).toHaveBeenCalledOnce();
  });

  it('clears listener preparation when pre-enqueue and attention persistence both fail', async () => {
    const update = vi.mocked(sessionStore.updateSession);
    const previous = update.getMockImplementation();
    const { ds, worker } = await boot(listenerOnly, true,
      async () => { update.mockImplementation(() => { throw new Error('injected persistent write failure'); }); });
    ds.session.turnReplyContexts = { om_gateway: {
      target: { mode: 'thread', chatId: ds.chatId, rootMessageId: 'om_root' },
    } };
    fail(ds, worker);
    try {
      await vi.advanceTimersByTimeAsync(15_000);
      expect(continuations(worker)).toHaveLength(0);
      expect(ds.preparingInteractiveTurn).toBeUndefined();
    } finally {
      if (previous) update.mockImplementation(previous);
      else update.mockReset();
    }
    await vi.advanceTimersByTimeAsync(600_000);
    expect(continuations(worker)).toHaveLength(0);
    expect(ds.preparingInteractiveTurn).toBeUndefined();
  });

  it('only alerts once after all five listener attempts', async () => {
    const { ds, worker, sessionReply } = await boot(listenerOnly, true);
    vi.mocked(getOwnerOpenId).mockReturnValueOnce('ou_admin');
    await failUntilExhausted(ds, worker, 'codex_upstream_error');
    expect(continuations(worker)).toHaveLength(5);
    expect(sessionReply).toHaveBeenCalledOnce();
    expect(vi.mocked(buildRecoveryFailedCard)).toHaveBeenLastCalledWith(expect.objectContaining({ mentionOpenId: 'ou_admin' }));
  });
  it.each(['disabled', 'revision', 'group', 'app', 'chat', 'chat-missing', 'missing'])('rejects stale listener binding %s', async variant => {
    // Even a broad opt-in must not replay a listener whose sender was lost.
    const { bot, ds, worker, sessionReply } = await boot(variant === 'missing' ? {} : listenerOnly,
      variant === 'missing' ? 'no-sender' : true);
    fail(ds, worker);
    await vi.advanceTimersByTimeAsync(1);
    if (variant === 'disabled') bot.config.globalMessageListener.enabled = false;
    if (variant === 'revision') bot.config.globalMessageListener.prompt = 'edited';
    if (variant === 'group') bot.config.messageListenerGroupRevisions = { [ds.chatId]: 'edited' };
    if (variant === 'app') ds.session.larkAppId = 'other';
    if (variant === 'chat') {
      ds.chatId = 'oc_transferred';
      ds.session.chatId = 'oc_transferred';
    }
    if (variant === 'chat-missing') delete ds.session.messageListenerExecution!.chatId;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(continuations(worker)).toHaveLength(0);
    expect(sessionReply).toHaveBeenCalledOnce();
  });
  it('does not take over ordinary messages in listener-only mode', async () => {
    const { ds, worker, sessionReply } = await boot(listenerOnly);
    fail(ds, worker);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(continuations(worker)).toHaveLength(0);
    expect(sessionReply).toHaveBeenCalledOnce();
  });

  it('does not retrofit capacity recovery onto an ordinary turn admitted with an empty owned set', async () => {
    const { bot, ds, worker, sessionReply } = await boot(listenerOnly);
    bot.config.codexListenerTransientRecovery = false;
    bot.config.codexCapacityRecovery = true;
    fail(ds, worker, 'om_gateway', 'codex_capacity_exceeded');
    await vi.advanceTimersByTimeAsync(600_000);
    expect(continuations(worker)).toHaveLength(0);
    expect(sessionReply).toHaveBeenCalledOnce();
  });

  it('keeps existing transient recovery for a human automatic-listener turn', async () => {
    const { ds, worker, sessionReply } = await boot({}, 'human');
    fail(ds, worker);
    await vi.advanceTimersByTimeAsync(15_000);
    const [next] = continuations(worker);
    expect(next).toBeDefined();
    expect(next.trustedCaller).toBeUndefined();
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('does not let the listener-only switch authorize a human listener turn', async () => {
    const { ds, worker, sessionReply } = await boot(listenerOnly, 'human');
    fail(ds, worker);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(continuations(worker)).toHaveLength(0);
    expect(sessionReply).toHaveBeenCalledOnce();
  });

  it('waits longer between later attempts', async () => {
    const { ds, worker } = await boot();
    fail(ds, worker);
    await vi.advanceTimersByTimeAsync(0);
    const delays: number[] = [];
    for (let index = 0; index < 5; index++) {
      const state = ds.session.ordinaryTurnRecovery!;
      expect(state.status).toBe('backoff');
      delays.push(state.nextAttemptAt! - Date.now());
      await vi.advanceTimersByTimeAsync(state.nextAttemptAt! - Date.now());
      await vi.advanceTimersByTimeAsync(0);
      const continued = continuations(worker)[index];
      accept(worker, continued.turnId);
      fail(ds, worker, continued.turnId);
      await vi.advanceTimersByTimeAsync(0);
    }
    for (let index = 1; index < delays.length; index++) expect(delays[index]).toBeGreaterThan(delays[index - 1]);
  });

  it('a 503 that recovers on a continuation settles without any failure card', async () => {
    const { ds, worker, sessionReply } = await boot();
    fail(ds, worker);
    await vi.advanceTimersByTimeAsync(15_000);
    const [continued] = continuations(worker);
    accept(worker, continued.turnId);
    worker.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: continued.turnId, status: 'completed' });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(continuations(worker)).toHaveLength(1);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('completed');
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('with only capacity recovery on, a 503 keeps its immediate failure card', async () => {
    const { ds, worker, sessionReply } = await boot({ codexTransientRecovery: undefined, codexCapacityRecovery: true });
    fail(ds, worker);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(continuations(worker)).toHaveLength(0);
    expect(sessionReply).toHaveBeenCalledOnce();
  });

  it('with only transient recovery on, a capacity refusal keeps its immediate failure card', async () => {
    const { ds, worker, sessionReply } = await boot();
    fail(ds, worker, 'om_gateway', 'codex_capacity_exceeded');
    await vi.advanceTimersByTimeAsync(600_000);
    expect(continuations(worker)).toHaveLength(0);
    expect(sessionReply).toHaveBeenCalledOnce();
  });

  it('turning the switch on applies from the next turn without restarting the session', async () => {
    const { bot, ds, worker, sessionReply } = await boot({ codexTransientRecovery: undefined, codexCapacityRecovery: true });
    bot.config.codexTransientRecovery = true;
    expect(sendWorkerInput(ds, 'next task', 'om_next')).toBe(true);
    accept(worker, 'om_next');
    await vi.advanceTimersByTimeAsync(0);
    fail(ds, worker, 'om_next');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(continuations(worker)).toHaveLength(1);
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('turning the switch on between the two IPCs of a failure keeps that failure on its card', async () => {
    const { bot, ds, worker, sessionReply } = await boot({ codexTransientRecovery: undefined, codexCapacityRecovery: true });
    diagnostic(worker, 'om_gateway', 'codex_upstream_error');
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledOnce());
    bot.config.codexTransientRecovery = true;
    terminal(ds, worker, 'om_gateway', 'codex_upstream_error');
    await vi.advanceTimersByTimeAsync(600_000);
    expect(continuations(worker)).toHaveLength(0);
    expect(sessionReply).toHaveBeenCalledOnce();
  });

  it('turning the switch off during a wait stops at the due time with exactly one notice', async () => {
    const { bot, ds, worker, sessionReply } = await boot({ codexCapacityRecovery: true });
    fail(ds, worker);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('backoff');
    bot.config.codexTransientRecovery = false;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(continuations(worker)).toHaveLength(0);
    expect(ds.session.ordinaryTurnRecovery).toMatchObject({ status: 'attention_required', lastErrorCode: 'recovery_disabled' });
    expect(sessionReply).toHaveBeenCalledOnce();
    expect(ds.agentAttention?.reason).not.toMatch(/容量|capacity/i);
  });

  it('new user input during the wait cancels recovery', async () => {
    const { ds, worker } = await boot();
    fail(ds, worker);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sendWorkerInput(ds, 'new task', 'om_new')).toBe(true);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(continuations(worker)).toHaveLength(0);
  });

  // A failure arrives as two IPCs (diagnostic final_output and turn_terminal)
  // in either order; a switch flipped between them must still yield one card.
  function diagnostic(worker: any, turnId: string, errorCode: string) {
    worker.emit('message', { type: 'final_output', turnId, lastUuid: turnId, content: 'gateway diagnostic', turnFailed: true, turnFailureCode: errorCode });
  }
  function terminal(ds: DaemonSession, worker: any, turnId: string, errorCode: string) {
    worker.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId, status: 'failed', errorCode });
  }
  const CAPACITY_TEXT = /容量|capacity/i;

  it.each([
    ['both switches on', { codexCapacityRecovery: true }],
    ['transient only', {}],
  ])('diagnostic first, switch off, terminal: exactly one card (%s)', async (_label, overrides) => {
    const { bot, ds, worker, sessionReply } = await boot(overrides);
    diagnostic(worker, 'om_gateway', 'codex_upstream_error');
    await vi.advanceTimersByTimeAsync(0);
    bot.config.codexTransientRecovery = false;
    terminal(ds, worker, 'om_gateway', 'codex_upstream_error');
    await vi.advanceTimersByTimeAsync(600_000);
    expect(continuations(worker)).toHaveLength(0);
    expect(sessionReply).toHaveBeenCalledOnce();
    expect(ds.agentAttention?.reason).not.toMatch(CAPACITY_TEXT);
  });

  it.each([
    ['both switches on', { codexCapacityRecovery: true }],
    ['transient only', {}],
  ])('terminal first, switch off during the wait, late diagnostic: exactly one card (%s)', async (_label, overrides) => {
    const { bot, ds, worker, sessionReply } = await boot(overrides);
    terminal(ds, worker, 'om_gateway', 'codex_upstream_error');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('backoff');
    bot.config.codexTransientRecovery = false;
    diagnostic(worker, 'om_gateway', 'codex_upstream_error');
    await vi.advanceTimersByTimeAsync(600_000);
    expect(continuations(worker)).toHaveLength(0);
    expect(sessionReply).toHaveBeenCalledOnce();
    expect(ds.agentAttention?.reason).not.toMatch(CAPACITY_TEXT);
  });

  it('capacity-only opt-out between the two IPCs keeps the capacity wording', async () => {
    const { bot, ds, worker, sessionReply } = await boot({ codexTransientRecovery: undefined, codexCapacityRecovery: true });
    diagnostic(worker, 'om_gateway', 'codex_capacity_exceeded');
    await vi.advanceTimersByTimeAsync(0);
    bot.config.codexCapacityRecovery = false;
    terminal(ds, worker, 'om_gateway', 'codex_capacity_exceeded');
    await vi.advanceTimersByTimeAsync(600_000);
    expect(sessionReply).toHaveBeenCalledOnce();
    expect(ds.agentAttention?.reason).toMatch(CAPACITY_TEXT);
  });

  it('a later turn after turning the switch off gets the ordinary 503 card again', async () => {
    const { bot, ds, worker, sessionReply } = await boot({ codexCapacityRecovery: true });
    bot.config.codexTransientRecovery = false;
    expect(sendWorkerInput(ds, 'next task', 'om_next')).toBe(true);
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_next' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_next' });
    await vi.advanceTimersByTimeAsync(0);
    sessionReply.mockClear();
    fail(ds, worker, 'om_next');
    await vi.advanceTimersByTimeAsync(600_000);
    expect(continuations(worker)).toHaveLength(0);
    expect(sessionReply).toHaveBeenCalledOnce();
    // The turn's own diagnostic as an ordinary reply, not a recovery notice.
    expect(sessionReply.mock.calls[0][1]).toContain('gateway diagnostic');
    expect(ds.agentAttention?.reason ?? '').not.toMatch(/自动续跑|continuation/i);
  });

  it.each(['codex_auth_failed', 'codex_rate_limited', 'codex_invalid_request', 'codex_payload_too_large'])(
    'never continues %s', async errorCode => {
      const { ds, worker, sessionReply } = await boot({ codexCapacityRecovery: true });
      fail(ds, worker, 'om_gateway', errorCode);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(continuations(worker)).toHaveLength(0);
      expect(sessionReply).toHaveBeenCalledOnce();
    },
  );
});

it('an admitted Codex successor fences old recovery even when saving its new state fails', async () => {
  vi.mocked(getBot).mockImplementation(() => defaultBot({ codexCapacityRecovery: true }));
  vi.useFakeTimers();
  const ds = makeDs();
  forkWorker(ds, 'original task', 'om_original');
  const worker = forkMock.mock.results.at(-1)!.value;
  worker.emit('message', { type: 'ready', port: 3456, token: 'token' });
  worker.emit('message', { type: 'turn_input_received', turnId: 'om_original' });
  worker.emit('message', { type: 'turn_input_committed', turnId: 'om_original' });
  await vi.advanceTimersByTimeAsync(0);
  vi.mocked(worker.send).mockImplementation((_message: any, cb?: (err?: Error | null) => void) => { cb?.(null); return true; });
  worker.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_original', status: 'failed', errorCode: 'codex_capacity_exceeded' });
  await vi.advanceTimersByTimeAsync(0);
  vi.mocked(sessionStore.updateSession).mockImplementation(s => {
    if (s.ordinaryTurnRecovery?.logicalTurnId === 'om_new' && s.ordinaryTurnRecovery.status === 'running') throw new Error('disk full after admission');
  });
  expect(sendWorkerInput(ds, 'new task', 'om_new')).toBe(true);
  expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'message', turnId: 'om_new' }), expect.any(Function));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(ds.session.ordinaryTurnRecovery).toMatchObject({ status: 'cancelled', logicalTurnId: 'om_new' });
  expect(vi.mocked(worker.send).mock.calls.map(c => c[0] as any).filter(m => m?.turnId?.startsWith('bmx-recovery-'))).toHaveLength(0);
});

describe('/btw side answer relay', () => {
  const forkWithReply = (overrides?: Partial<DaemonSession>) => {
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    expect(forkWorker(makeDs(overrides), 'hello', false)).toBe(true);
    return { sessionReply, worker: forkMock.mock.results.at(-1)!.value };
  };

  it('replies under the /btw turn, capping long answers and flagging screen-read ones', async () => {
    const { sessionReply, worker } = forkWithReply();
    worker.emit('message', { type: 'btw_answer', turnId: 'om_btw_short', question: 'what is 1+1?', answer: 'Two.', source: 'clipboard' });
    const long = `${'a'.repeat(6_000)}TAIL_BEYOND_CAP`;
    worker.emit('message', { type: 'btw_answer', turnId: 'om_btw_clip', question: 'long?', answer: long, source: 'clipboard' });
    worker.emit('message', { type: 'btw_answer', turnId: 'om_btw_screen', question: 'long?', answer: long, source: 'screen' });
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(3));

    expect(sessionReply.mock.calls.map(call => [call[2], call[4]])).toEqual([
      ['interactive', 'om_btw_short'],
      ['interactive', 'om_btw_clip'],
      ['interactive', 'om_btw_screen'],
    ]);
    const [short, clip, screen] = sessionReply.mock.calls.map(call => String(call[1]));
    expect(short).toContain('what is 1+1?');
    expect(short).toContain('Two.');
    for (const card of [clip, screen]) {
      expect(card).toContain('a'.repeat(1_000));
      expect(card).not.toContain('TAIL_BEYOND_CAP');
    }
    // A screen-read answer carries an extra "may be partial" note.
    expect(screen.length).toBeGreaterThan(clip.length);
  });

  it('drops the answer when the session has no Lark transport', async () => {
    const { sessionReply, worker } = forkWithReply({ chatId: 'http_async_btw' });
    worker.emit('message', { type: 'btw_answer', turnId: 'om_btw', question: 'q', answer: 'a', source: 'clipboard' });
    await new Promise(resolveTick => setTimeout(resolveTick, 20));
    expect(sessionReply).not.toHaveBeenCalled();
  });
});

describe('folded-turn reply relay', () => {
  const forkWithReply = (overrides?: Partial<DaemonSession>, sessionReply = vi.fn(async (..._args: unknown[]) => 'om_reply')) => {
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs(overrides);
    expect(forkWorker(ds, 'hello', false)).toBe(true);
    return { sessionReply, ds, worker: forkMock.mock.results.at(-1)!.value };
  };
  const adopted = { adoptedFrom: { tmuxTarget: 'adopt-folded:0.0', originalCliPid: 23456, cliId: 'claude-code', cwd: REPO } };
  const claudeSession = { session: { ...makeDs().session, cliId: 'claude-code' } } as Partial<DaemonSession>;
  let backgroundDataDir: string;
  let previousDataDir: string;
  beforeEach(() => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ followUpReply: true }));
    previousDataDir = config.session.dataDir;
    backgroundDataDir = mkdtempSync(join(REPO, 'background-delivery-'));
    config.session.dataDir = backgroundDataDir;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    config.session.dataDir = previousDataDir;
    rmSync(backgroundDataDir, { recursive: true, force: true });
  });
  const reply = (turnId: string, answer: string, source: 'text' | 'thinking' = 'text', replyUuid = `${turnId}-a1`) =>
    ({ type: 'absorbed_reply', turnId, answer, replyUuid, source });
  const settle = () => new Promise(resolveTick => setTimeout(resolveTick, 20));
  // 进展卡的行为契约是「纯正文结构」：解析卡片 JSON 后只有一个正文 markdown
  // 元素，没有卡片 header、heading 标题、分割线、CLI 标签行或回复页脚。
  // 不钉任何文案/emoji/措辞——翻译或图标调整不应让行为测试变红；结构变异
  // （进展卡退回 buildContextualReplyCard 的重卡片）仍会被元素数量/类型断言咬红。
  const expectPlainProgressCard = (rawCard: unknown, answer: string) => {
    const card = JSON.parse(String(rawCard)) as {
      header?: unknown;
      body?: { elements?: Array<Record<string, unknown>> };
    };
    expect(card.header).toBeUndefined();
    const elements = card.body?.elements ?? [];
    expect(elements).toHaveLength(1);
    const bodyElement = elements[0];
    expect(bodyElement.tag).toBe('markdown');
    expect(bodyElement.text_size).toBeUndefined();
    expect(String(bodyElement.content)).toContain(answer);
    expect(elements.some(el => el.tag === 'hr')).toBe(false);
    expect(elements.some(el => typeof el.element_id === 'string' && el.element_id.startsWith('botmux_reply_footer'))).toBe(false);
    return card;
  };
  // 正对照：折叠追问卡保留上下文 chrome（heading 标题 + 分割线 + 页脚），
  // 证明上面的结构断言在重卡片出现时确实看得见。
  const expectContextualFollowUpCardChrome = (rawCard: unknown) => {
    const card = JSON.parse(String(rawCard)) as { body?: { elements?: Array<Record<string, unknown>> } };
    const elements = card.body?.elements ?? [];
    expect(elements.some(el => el.text_size === 'heading-2')).toBe(true);
    expect(elements.some(el => el.tag === 'hr')).toBe(true);
    expect(elements.some(el => typeof el.element_id === 'string' && el.element_id.startsWith('botmux_reply_footer'))).toBe(true);
  };

  it('gates ordinary Antigravity progress on followUpReply, posts a plain progress card, and acknowledges only on success', async () => {
    vi.useFakeTimers();
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'antigravity', followUpReply: false }));
    const sessionReply = vi.fn(async (..._args: unknown[]) => 'om_progress')
      .mockRejectedValueOnce(new Error('transient'));
    const { ds, worker } = forkWithReply({ session: { ...makeDs().session, cliId: 'antigravity' } }, sessionReply);
    // Off by default: ordinary tool progress is not posted.
    worker.emit('message', { ...reply('om_task', 'Hidden when off'), progress: true, antigravityProgress: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionReply).not.toHaveBeenCalled();

    // Enabled: posts a plain body-only card without contextual title/label/footer chrome.
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'antigravity', followUpReply: true }));
    worker.emit('message', { ...reply('om_task', 'Checking implementation'), progress: true, antigravityProgress: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionReply).toHaveBeenCalledTimes(1);
    // 纯正文进展卡：结构断言（无标题/分割线/CLI 标签/页脚），不钉文案。
    expectPlainProgressCard(sessionReply.mock.calls[0][1], 'Checking implementation');
    expect(ds.finalOutputDeliveriesInFlight?.size ?? 0).toBe(0);
    expect(worker.send.mock.calls.some(([msg]: any[]) => msg.type === 'absorbed_reply_delivered')).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sessionReply).toHaveBeenCalledTimes(2);
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'absorbed_reply_delivered', turnId: 'om_task', replyUuid: 'om_task-a1',
    }));
  });

  it('never posts standalone Antigravity progress or follow-up cards for a personal substitute turn', async () => {
    vi.useFakeTimers();
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(backgroundDataDir, 'config.json'));
    const owner = 'ou_personal_antigravity_owner';
    writePersonalSubstituteConfig({
      enabled: true,
      targetBotAppId: 'cli_antigravity',
      transport: 'platform',
      targets: [{ openId: owner }],
    });
    vi.mocked(getBot).mockImplementation(() => defaultBot({
      cliId: 'antigravity', larkAppId: 'cli_antigravity', followUpReply: true,
    }));
    const policy = { personal: true, personalOwner: { openId: owner } };
    const sessionReply = vi.fn(async () => 'om_source_forbidden');
    const { worker } = forkWithReply({
      larkAppId: 'cli_antigravity',
      session: {
        ...makeDs().session,
        cliId: 'antigravity',
        replyTargets: {
          om_task: { updatedAt: new Date().toISOString(), substituteOwnerPolicy: policy },
          om_followup: { updatedAt: new Date().toISOString(), substituteOwnerPolicy: policy },
        },
      },
    }, sessionReply);
    sessionReply.mockClear();

    worker.emit('message', { ...reply('om_task', 'PRIVATE PROGRESS'), progress: true, antigravityProgress: true });
    await vi.advanceTimersByTimeAsync(0);
    worker.emit('message', { ...reply('om_followup', 'PRIVATE FOLLOW UP'), progress: true, backgroundProgress: true });
    await vi.advanceTimersByTimeAsync(0);

    expect(sessionReply).not.toHaveBeenCalled();
    for (const [turnId, replyUuid] of [['om_task', 'om_task-a1'], ['om_followup', 'om_followup-a1']]) {
      expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'absorbed_reply_skipped', turnId, replyUuid,
      }));
    }
    expect(worker.send.mock.calls.some(([msg]: any[]) => msg.type === 'absorbed_reply_delivered')).toBe(false);
  });

  it('stops retrying an ordinary Antigravity progress reply once followUpReply is turned off', async () => {
    vi.useFakeTimers();
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'antigravity', followUpReply: true }));
    const sessionReply = vi.fn(async (..._args: unknown[]) => 'om_progress')
      .mockRejectedValueOnce(new Error('transient'));
    const { worker } = forkWithReply({ session: { ...makeDs().session, cliId: 'antigravity' } }, sessionReply);
    worker.emit('message', { ...reply('om_task', 'Checking implementation'), progress: true, antigravityProgress: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionReply).toHaveBeenCalledTimes(1);
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'antigravity', followUpReply: false }));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(worker.send.mock.calls.some(([msg]: any[]) => msg.type === 'absorbed_reply_delivered')).toBe(false);
  });

  it.each(['turn_terminal', 'final_output'] as const)('cancels an Antigravity progress retry at %s', async terminal => {
    vi.useFakeTimers();
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'antigravity', followUpReply: true }));
    const sessionReply = vi.fn(async (..._args: unknown[]) => 'om_reply')
      .mockRejectedValueOnce(new Error('transient'));
    const { ds, worker } = forkWithReply({ session: { ...makeDs().session, cliId: 'antigravity' } }, sessionReply);
    worker.emit('message', { ...reply('om_task', 'STALE_PROGRESS'), progress: true, antigravityProgress: true });
    await vi.advanceTimersByTimeAsync(0);
    worker.emit('message', terminal === 'turn_terminal'
      ? { type: terminal, sessionId: ds.session.sessionId, turnId: 'om_task', status: 'completed' }
      : { type: terminal, sessionId: ds.session.sessionId, turnId: 'om_task', lastUuid: 'final', content: 'FINAL' });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sessionReply.mock.calls.filter(call => String(call[1]).includes('STALE_PROGRESS'))).toHaveLength(1);
    worker.emit('message', { ...reply('om_task', 'LATE_PROGRESS', 'text', 'late'), progress: true, antigravityProgress: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionReply.mock.calls.some(call => String(call[1]).includes('LATE_PROGRESS'))).toBe(false);
  });

  it('delivers Antigravity background text without followUpReply in zero-prompt mode and retries through a superseded terminal', async () => {
    vi.useFakeTimers();
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'antigravity', followUpReply: false }));
    const sessionReply = vi.fn(async (..._args: unknown[]) => 'om_reply')
      .mockRejectedValueOnce(new Error('lark transient failure'));
    const { ds, worker } = forkWithReply({ session: { ...makeDs().session, cliId: 'antigravity', promptInjection: 'none' } }, sessionReply);
    worker.emit('message', { ...reply('om_bg', 'Completed report'), progress: true, backgroundProgress: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(ds.finalOutputDeliveriesInFlight?.size).toBe(1);
    worker.emit('message', { type: 'turn_terminal', turnId: 'om_bg', status: 'ambiguous', terminalErrorCode: 'antigravity_turn_superseded' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sessionReply).toHaveBeenCalledTimes(2);
    expect(sessionReply.mock.calls.map(call => (call[5] as { uuid: string }).uuid)[1])
      .toBe((sessionReply.mock.calls[0][5] as { uuid: string }).uuid);
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'absorbed_reply_delivered', turnId: 'om_bg' }));
  });

  it('skips a speculative Antigravity background preview in explicit send mode when followUpReply is off and releases the worker wait', async () => {
    vi.useFakeTimers();
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'antigravity', replyDelivery: 'send', followUpReply: false }));
    const sessionReply = vi.fn(async (..._args: unknown[]) => 'om_reply');
    const { worker } = forkWithReply({ session: { ...makeDs().session, cliId: 'antigravity' } }, sessionReply);
    worker.emit('message', { ...reply('om_bg_send_off', 'Waiting for build (task-193) to finish.'), progress: true, backgroundProgress: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionReply).not.toHaveBeenCalled();
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'absorbed_reply_skipped',
      turnId: 'om_bg_send_off',
    }));
  });

  it('delivers an Antigravity preserved final after a pre-intent speculative skip following a live policy flip', async () => {
    vi.useFakeTimers();
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'antigravity', replyDelivery: 'send', followUpReply: false }));
    const sessionReply = vi.fn(async (..._args: unknown[]) => 'om_reply');
    const { worker } = forkWithReply({ session: { ...makeDs().session, cliId: 'antigravity' } }, sessionReply);
    const preview = {
      ...reply('om_bg_preserved', '完整结论：唤醒前的实质正文不能丢。', 'text', 'preserved-uuid'),
      progress: true,
      backgroundProgress: true,
    } as const;
    worker.emit('message', preview);
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionReply).not.toHaveBeenCalled();
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'absorbed_reply_skipped',
      turnId: 'om_bg_preserved',
    }));

    worker.emit('message', { ...preview, antigravityPreservedFinal: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'absorbed_reply_delivered',
      turnId: 'om_bg_preserved',
    }));
  });

  it('delivers the entire long background report as a file and acknowledges only after the file succeeds', async () => {
    vi.useFakeTimers();
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'antigravity', followUpReply: false }));
    const prepare = vi.spyOn(replyFile, 'prepareReplyFile').mockImplementation(async source => ({
      sourceDigest: 'source', policy: 'test', bytes: Buffer.from(source), digest: 'digest',
    }));
    try {
      const sessionReply = vi.fn(async (...args: unknown[]) => {
        if (args[2] === 'file' && !fileFailed) { fileFailed = true; throw new Error('temporary file send failure'); }
        return 'om_reply';
      });
      let fileFailed = false;
      const { worker } = forkWithReply({ session: { ...makeDs().session, cliId: 'antigravity', promptInjection: 'none' } }, sessionReply);
      const report = `${'完整报告😀'.repeat(2000)}TAIL_OF_FULL_REPORT`;
      worker.emit('message', { ...reply('om_long_bg', report), progress: true, backgroundProgress: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(worker.send.mock.calls.some(call => call[0]?.type === 'absorbed_reply_delivered')).toBe(false);
      expect(vi.mocked(uploadFile).mock.calls.at(-1)?.[1].bytes.toString()).toBe(report);
      await vi.advanceTimersByTimeAsync(5000);
      const files = sessionReply.mock.calls.filter(call => call[2] === 'file');
      expect(files).toHaveLength(2);
      expect(files.map(call => call[4])).toEqual(['om_long_bg', 'om_long_bg']);
      expect((files[0][5] as { uuid: string }).uuid).toBe((files[1][5] as { uuid: string }).uuid);
      expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'absorbed_reply_delivered', turnId: 'om_long_bg' }));
    } finally { prepare.mockRestore(); }
  });

  it('replies under the folded message, capping a long answer', async () => {
    const { sessionReply, worker } = forkWithReply(adopted);
    worker.emit('message', reply('om_followup', '用的是 gpt-6-astra。'));
    const long = `${'a'.repeat(6_000)}TAIL_BEYOND_CAP`;
    worker.emit('message', reply('om_followup_long', long));
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(2));
    expect(sessionReply.mock.calls.map(call => [call[2], call[4]])).toEqual([
      ['interactive', 'om_followup'],
      ['interactive', 'om_followup_long'],
    ]);
    const [short, capped] = sessionReply.mock.calls.map(call => String(call[1]));
    expect(short).toContain('用的是 gpt-6-astra。');
    expect(capped).toContain('a'.repeat(1_000));
    expect(capped).not.toContain('TAIL_BEYOND_CAP');
  });

  it('retries a failed delivery under one provider key', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async (..._args: unknown[]) => 'om_reply')
      .mockRejectedValueOnce(new Error('lark 5xx (transient)'));
    const { worker } = forkWithReply(adopted, sessionReply);
    worker.emit('message', reply('om_followup', 'answer'));
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionReply).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sessionReply).toHaveBeenCalledTimes(2);
    const keys = sessionReply.mock.calls.map(call => (call[5] as { uuid?: string } | undefined)?.uuid);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
    // A different answer for the same turn is a different provider message.
    worker.emit('message', reply('om_followup', 'answer', 'text', 'om_followup-a2'));
    await vi.advanceTimersByTimeAsync(0);
    expect((sessionReply.mock.calls[2][5] as { uuid?: string }).uuid).not.toBe(keys[0]);
  });

  it('holds graceful shutdown while a delivery is in flight, and stops retrying once the session moves on', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async (..._args: unknown[]) => 'om_reply')
      .mockRejectedValueOnce(new Error('lark 5xx (transient)'));
    const { ds, worker } = forkWithReply(adopted, sessionReply);
    worker.emit('message', reply('om_followup', 'answer'));
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(ds.finalOutputDeliveriesInFlight?.size).toBe(1);
    ds.session.status = 'closed';
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(ds.finalOutputDeliveriesInFlight?.size ?? 0).toBe(0);
  });

  it('records a reply marked as its turn\'s final as what the turn delivered', async () => {
    const { sessionReply, ds, worker } = forkWithReply(adopted);
    worker.emit('message', { ...reply('om_folded', 'answer'), turnReply: true });
    worker.emit('message', reply('om_steered', 'answer'));
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(2));
    await settle();
    expect(ds.turnTerminalCarriers?.get('om_folded')).toEqual({ messageId: 'om_reply', kind: 'non_patchable', responseKind: 'final' });
    expect(ds.turnTerminalCarriers?.get('om_steered')).toBeUndefined();
  });

  it('does not record a late final after the session loses ownership', async () => {
    let complete!: (messageId: string) => void;
    const sessionReply = vi.fn(() => new Promise<string>(resolve => { complete = resolve; }));
    const { ds, worker } = forkWithReply(adopted, sessionReply);
    worker.emit('message', { ...reply('om_folded_late', 'answer'), turnReply: true });
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(1));
    ds.session.status = 'closed';
    complete('om_late_reply');
    await settle();
    expect(ds.turnTerminalCarriers?.get('om_folded_late')).toBeUndefined();
    expect(ds.finalOutputDeliveriesInFlight?.size ?? 0).toBe(0);
  });

  it('posts an answer from a thinking summary only while thinking is shown', async () => {
    const { sessionReply, worker } = forkWithReply(adopted);
    worker.emit('message', reply('om_text', 'from text', 'text'));
    worker.emit('message', reply('om_thinking', 'from thinking', 'thinking'));
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(2));
    const [textCard, thinkingCard] = sessionReply.mock.calls.map(call => String(call[1]));
    // The card says which kind of output answered.
    expect(thinkingCard.replace('from thinking', '')).not.toBe(textCard.replace('from text', ''));

    vi.mocked(getBot).mockImplementation(() => defaultBot({ followUpReply: true, cotEnabled: false }));
    worker.emit('message', reply('om_thinking_off', 'hidden thinking', 'thinking'));
    worker.emit('message', reply('om_text_off', 'still shown', 'text'));
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(3));
    await settle();
    expect(sessionReply.mock.calls.map(call => call[4])).toEqual(['om_text', 'om_thinking', 'om_text_off']);

    vi.mocked(getBot).mockImplementation(() => defaultBot({ followUpReply: true, noCotChats: [makeDs().chatId] }));
    worker.emit('message', reply('om_thinking_chat_off', 'hidden thinking', 'thinking'));
    await settle();
    expect(sessionReply).toHaveBeenCalledTimes(3);
  });

  it('renders a Codex progress reply as a plain body-only card distinct from a follow-up answer and posts it under that message', async () => {
    const { sessionReply, worker } = forkWithReply();
    worker.emit('message', reply('om_steer', 'same body'));
    worker.emit('message', { ...reply('om_task', 'same body'), progress: true });
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(2));
    expect(sessionReply.mock.calls.map(call => [call[2], call[4]])).toEqual([['interactive', 'om_steer'], ['interactive', 'om_task']]);
    const [followUpCardRaw, progressCardRaw] = sessionReply.mock.calls.map(call => call[1]);
    const followUpCard = String(followUpCardRaw);
    const progressCard = String(progressCardRaw);
    expect(progressCard).toContain('same body');
    expect(progressCard).not.toBe(followUpCard);
    // Codex 进展同样渲染为纯正文结构卡；同轮折叠追问卡保留上下文 chrome（正对照）。
    expectPlainProgressCard(progressCardRaw, 'same body');
    expectContextualFollowUpCardChrome(followUpCardRaw);
    vi.mocked(getBot).mockImplementation(() => defaultBot());
    worker.emit('message', { ...reply('om_task', 'later', 'text', 'om_task-a2'), progress: true });
    await settle();
    expect(sessionReply).toHaveBeenCalledTimes(2);
  });

  it('posts a reply under the turn\'s own inbound message, not the session\'s current target', async () => {
    const { sessionReply, ds, worker } = forkWithReply();
    const ownTarget = { mode: 'thread' as const, rootMessageId: 'om_task' };
    ds.session.turnReplyContexts = { om_task: { target: ownTarget }, om_steer: { target: { mode: 'thread', rootMessageId: 'om_steer' } } };
    worker.emit('message', { ...reply('om_task', 'progress'), progress: true });
    worker.emit('message', reply('om_steer', 'answer'));
    await vi.waitFor(() => expect(sessionReply).toHaveBeenCalledTimes(2));
    expect(sessionReply.mock.calls.map(call => (call[5] as { replyTarget?: unknown }).replyTarget)).toEqual([
      ownTarget, { mode: 'thread', rootMessageId: 'om_steer' },
    ]);
  });

  it('delivers progress without holding the turn\'s final or a shutdown, and stops retrying once the option is off', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async (..._args: unknown[]) => 'om_reply')
      .mockRejectedValueOnce(new Error('lark 5xx (transient)'));
    const { ds, worker } = forkWithReply({}, sessionReply);
    worker.emit('message', { ...reply('om_task', 'progress'), progress: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(ds.finalOutputDeliveriesInFlight?.size ?? 0).toBe(0);
    expect(ds.finalOutputDeliveriesByTurn?.get('om_task')?.size ?? 0).toBe(0);
    vi.mocked(getBot).mockImplementation(() => defaultBot());
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sessionReply).toHaveBeenCalledTimes(1);
  });

  it('drops an older progress retry once a newer progress supersedes it', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async (..._args: unknown[]) => 'om_reply')
      .mockRejectedValueOnce(new Error('lark 5xx (transient)'));
    const { worker } = forkWithReply({}, sessionReply);
    worker.emit('message', { ...reply('om_task', 'P1 stale', 'text', 'om_task-p1'), progress: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionReply).toHaveBeenCalledTimes(1);
    worker.emit('message', { ...reply('om_task', 'P2 newer', 'text', 'om_task-p2'), progress: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionReply).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sessionReply).toHaveBeenCalledTimes(2);
    expect(String(sessionReply.mock.calls[1][1])).toContain('P2 newer');
  });

  it('cancels a progress retry at turn terminal and keeps its tombstone through active-state churn', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async (..._args: unknown[]) => 'om_reply')
      .mockRejectedValueOnce(new Error('lark 5xx (transient)'));
    const { ds, worker } = forkWithReply({}, sessionReply);
    worker.emit('message', { ...reply('om_task', 'P1 stale', 'text', 'om_task-p1'), progress: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionReply).toHaveBeenCalledTimes(1);
    worker.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_task', status: 'completed' });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sessionReply).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 256; i++) {
      worker.emit('message', {
        ...reply(`om_other_${i}`, `progress ${i}`, 'text', `om_other_${i}-a1`), progress: true,
      });
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionReply).toHaveBeenCalledTimes(257);
    worker.emit('message', { ...reply('om_task', 'late progress', 'text', 'om_task-late'), progress: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionReply).toHaveBeenCalledTimes(257);
  });

  it('drops an empty answer and one for a session without a Lark transport', async () => {
    const live = forkWithReply(adopted);
    live.worker.emit('message', reply('om_blank', '  \n '));
    await settle();
    expect(live.sessionReply).not.toHaveBeenCalled();
    const noTransport = forkWithReply({ ...adopted, chatId: 'http_async_folded' });
    noTransport.worker.emit('message', reply('om_followup', 'a'));
    await settle();
    expect(noTransport.sessionReply).not.toHaveBeenCalled();
  });

  it.each([true, false])('hands followUpReply=%s to the worker of a new and of an adopted session alike', followUpReply => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ followUpReply }));
    initWorkerPool({ sessionReply: vi.fn(async () => 'om_reply'), getSessionWorkingDir: () => REPO, getActiveCount: () => 1, closeSession: vi.fn() });
    const fresh = makeDs(claudeSession);
    expect(forkWorker(fresh, 'hello', false)).toBe(true);
    const inits = [fresh.initConfig];
    for (const cliId of ['claude-code', 'codex']) {
      const ds = makeDs({ adoptedFrom: { tmuxTarget: 'adopt-switch:0.0', originalCliPid: 23456, sessionId: 'adopted-native', cliId, cwd: REPO } });
      forkMock.mockImplementationOnce(() => makeFakeWorker());
      expect(forkAdoptWorker(ds)).toBe('accepted');
      expect(ds.initConfig?.adoptMode).toBe(true);
      inits.push(ds.initConfig);
    }
    expect(inits.map(init => init?.followUpReply)).toEqual(Array(3).fill(followUpReply ? true : undefined));
  });

  it.each([undefined, true, false])('resolves foldBackgroundUpdates=%s for Claude Code and Codex primary workers and omits it from adopt workers', foldBackgroundUpdates => {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ foldBackgroundUpdates }));
    initWorkerPool({ sessionReply: vi.fn(async () => 'om_reply'), getSessionWorkingDir: () => REPO, getActiveCount: () => 1, closeSession: vi.fn() });
    const primarySessions = [
      claudeSession,
      { session: { ...makeDs().session, cliId: 'codex' } } as Partial<DaemonSession>,
    ];
    for (const session of primarySessions) {
      const fresh = makeDs(session);
      expect(forkWorker(fresh, 'hello', false)).toBe(true);
      expect(fresh.initConfig?.foldBackgroundUpdates).toBe(foldBackgroundUpdates === false ? undefined : true);
    }
    const adoptedDs = makeDs({ adoptedFrom: { tmuxTarget: 'adopt-switch:0.0', originalCliPid: 23456, sessionId: 'adopted-native', cliId: 'claude-code', cwd: REPO } });
    forkMock.mockImplementationOnce(() => makeFakeWorker());
    expect(forkAdoptWorker(adoptedDs)).toBe('accepted');
    expect(adoptedDs.initConfig?.foldBackgroundUpdates).toBeUndefined();
  });

  it('posts nothing while followUpReply is off, checked when the reply arrives', async () => {
    const { sessionReply, worker } = forkWithReply(adopted);
    vi.mocked(getBot).mockImplementation(() => defaultBot());
    worker.emit('message', reply('om_followup', 'a'));
    await settle();
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('takes it from a Codex session, adopted or not, and ignores other sessions that cannot fold input', async () => {
    const codex = forkWithReply();
    codex.worker.emit('message', reply('om_steer', 'answered mid-turn'));
    await vi.waitFor(() => expect(codex.sessionReply).toHaveBeenCalledTimes(1));
    const claude = forkWithReply(claudeSession);
    claude.worker.emit('message', reply('om_followup', 'a'));
    await settle();
    expect(claude.sessionReply).not.toHaveBeenCalled();
  });
});

describe('worker pid record', () => {
  // A real idle child stands in for the forked worker so its birth identity is
  // readable; updateSessionPid is mocked and only the cleanup signals it.
  async function withIdleChild(run: (pid: number) => void): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-fork-pid-identity-'));
    const script = join(dir, 'worker.js');
    writeFileSync(script, 'setTimeout(() => {}, 600_000);\n');
    const child = spawnTsScript(script, [], { stdio: 'ignore' });
    try {
      await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
      run(child.pid!);
    } finally {
      child.kill('SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('persists a forked worker pid together with its birth identity', async () => {
    await withIdleChild(pid => {
      const worker = makeFakeWorker();
      worker.pid = pid;
      forkMock.mockImplementationOnce(() => worker);

      forkWorker(makeDs(), 'hello', { turnId: 'om_pid_identity' });

      const identity = readWorkerProcessStart(pid);
      expect(identity).toBeTruthy();
      expect(sessionStore.updateSessionPid).toHaveBeenCalledWith('sid-start-test', pid, identity);
    });
  });

  it('persists an adopt worker pid together with its birth identity', async () => {
    await withIdleChild(pid => {
      const worker = makeFakeWorker();
      worker.pid = pid;
      forkMock.mockImplementationOnce(() => worker);
      const ds = makeDs({
        adoptedFrom: {
          source: 'tmux',
          tmuxTarget: 'work:0.0',
          originalCliPid: 4242,
          sessionId: 'sess-adopt-pid',
          cliId: 'claude-code',
          cwd: REPO,
          paneCols: 200,
          paneRows: 50,
        },
      });

      forkAdoptWorker(ds, { prompt: 'hi', turnId: 'om_adopt_pid_identity' });

      expect(sessionStore.updateSessionPid).toHaveBeenCalledWith('sid-start-test', pid, readWorkerProcessStart(pid));
    });
  });
});

describe('turn failure diagnostics: only a workflow draft clarify session asks its worker for them', () => {
  const headless = { id: 'hl_draft', createdAt: '2026-11-06T00:00:00.000Z', source: 'cli' as const };
  const initOf = () => {
    const worker = forkMock.mock.results.at(-1)!.value;
    return vi.mocked(worker.send).mock.calls.map(call => call[0]).find(message => message.type === 'init');
  };

  it('a draft clarify session (marker persisted on session.headless): the init asks for them', () => {
    const ds = makeDs({ hasHistory: true, chatId: 'headless_hl_draft' });
    ds.session.chatId = 'headless_hl_draft';
    ds.session.headless = { ...headless, failureDiagnostics: true };
    expect(forkWorker(ds, '', true)).toBe(true);
    expect(initOf()).toMatchObject({ type: 'init', captureTurnFailureDiagnostics: true });
  });

  it.each([
    ['an ordinary topic session', undefined, 'oc_chat'],
    ['a `botmux headless` session', headless, 'headless_hl_draft'],
    // The transfer into the main topic forks the topic's worker before the
    // binding is recorded (or the recording never lands): the chat decides.
    ['a draft clarify session whose transfer into its topic forks the worker', { ...headless, failureDiagnostics: true as const }, 'oc_topic'],
    ['a draft clarify session already bound into its topic', { ...headless, failureDiagnostics: true as const, boundChatId: 'oc_topic' }, 'oc_topic'],
  ] as const)('%s: the init does not carry the field at all', (_name, headlessBlock, chatId) => {
    const ds = makeDs({ hasHistory: true, chatId });
    ds.session.chatId = chatId;
    if (headlessBlock) ds.session.headless = { ...headlessBlock };
    expect(forkWorker(ds, '', true)).toBe(true);
    const init = initOf();
    expect(init).toMatchObject({ type: 'init' });
    expect(Object.keys(init)).not.toContain('captureTurnFailureDiagnostics');
  });
});

describe('settledTurnTerminals on worker init', () => {
  const initOf = () => {
    const worker = forkMock.mock.results.at(-1)!.value;
    return vi.mocked(worker.send).mock.calls.map(call => call[0]).find(message => message.type === 'init');
  };

  it('passes completed ordinaryTurnRecovery ids on forkWorker and forkAdoptWorker', () => {
    const ds = makeDs({ hasHistory: true });
    ds.session.ordinaryTurnRecovery = {
      version: 1,
      logicalTurnId: 'om_prev_logical',
      currentTurnId: 'bmx-recovery-prev',
      status: 'completed',
      updatedAt: '2026-11-11T00:00:00.000Z',
    } as any;
    expect(forkWorker(ds, '', true)).toBe(true);
    expect(initOf()?.settledTurnTerminals).toEqual([
      { turnId: 'om_prev_logical', status: 'completed' },
      { turnId: 'bmx-recovery-prev', status: 'completed' },
    ]);

    const adopted = makeDs({
      adoptedFrom: { tmuxTarget: 'adopt-settled:0.0', originalCliPid: 23456, sessionId: 'sess-adopt', cliId: 'claude-code', cwd: REPO },
    });
    adopted.session.ordinaryTurnRecovery = {
      version: 1,
      logicalTurnId: 'om_adopt_done',
      currentTurnId: 'om_adopt_done',
      status: 'completed',
      updatedAt: '2026-11-11T00:00:00.000Z',
    } as any;
    expect(forkAdoptWorker(adopted, { restoredFromMetadata: true })).toBe('accepted');
    expect(initOf()?.settledTurnTerminals).toEqual([{ turnId: 'om_adopt_done', status: 'completed' }]);
  });

  it('omits settledTurnTerminals when ordinaryTurnRecovery is running, cancelled, or matches the opening turn', () => {
    for (const status of ['running', 'cancelled'] as const) {
      const ds = makeDs({ hasHistory: true });
      ds.session.ordinaryTurnRecovery = {
        version: 1,
        logicalTurnId: `om_${status}`,
        currentTurnId: `om_${status}`,
        status,
        ...(status === 'cancelled' ? { cancelledByTurnId: 'stop' } : {}),
        updatedAt: '2026-11-11T00:00:00.000Z',
      } as any;
      expect(forkWorker(ds, '', true)).toBe(true);
      expect(initOf()?.settledTurnTerminals).toBeUndefined();
    }

    const matching = makeDs({ hasHistory: true });
    matching.session.ordinaryTurnRecovery = {
      version: 1,
      logicalTurnId: 'om_same_turn',
      currentTurnId: 'om_same_turn',
      status: 'completed',
      updatedAt: '2026-11-11T00:00:00.000Z',
    } as any;
    expect(forkWorker(matching, 'hello', 'om_same_turn')).toBe(true);
    expect(initOf()?.settledTurnTerminals).toBeUndefined();
  });
});

// `botmux suspend` while a re-forked worker starts on the message that woke
// the session: the previous worker crashed while idle, so that idle is still
// on the session. The opening input of a CLI that takes it on its command line
// is committed without ever being queued, so no backlog report precedes the
// commit. The suspend must wait for the new CLI's own idle, not cut the turn
// off right at the commit on the old idle.
describe('a suspend queued while a re-forked worker takes its opening input', () => {
  const ticks = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };

  it('waits for the new CLI to go idle after its first turn, not the previous worker\'s idle', async () => {
    __testOnly_resetTurnTerminalReportingClis();
    const ds = makeDs();
    expect(forkWorker(ds, 'first', 'om_first')).toBe(true);
    const first = forkMock.mock.results.at(-1)!.value;
    first.emit('message', { type: 'worker_ipc_ready' });
    first.emit('message', { type: 'turn_input_received', turnId: 'om_first' });
    first.emit('message', { type: 'turn_input_committed', turnId: 'om_first' });
    first.emit('message', { type: 'ready', port: 0, token: 'tok' });
    first.emit('message', { type: 'prompt_ready' });
    first.emit('message', { type: 'screen_update', status: 'idle', content: '' });
    await ticks();
    first.emit('exit', 1, null);
    await ticks();
    expect(ds.lastScreenStatus).toBe('idle');

    expect(forkWorker(ds, 'wake me', 'om_wake')).toBe(true);
    const next = forkMock.mock.results.at(-1)!.value;
    next.emit('message', { type: 'worker_ipc_ready' });
    const waits = manualSuspendWaits(ds);
    expect(waits.waitingFor).toEqual(['input']);
    queueManualSuspend(ds, waits);
    next.emit('message', { type: 'turn_input_received', turnId: 'om_wake' });
    next.emit('message', { type: 'ready', port: 0, token: 'tok2' });
    next.emit('message', { type: 'turn_input_committed', turnId: 'om_wake' });
    await ticks();
    expect(ds.worker).toBe(next);

    next.emit('message', { type: 'screen_update', status: 'working', content: '' });
    await ticks();
    expect(ds.worker).toBe(next);
    next.emit('message', { type: 'prompt_ready' });
    next.emit('message', { type: 'screen_update', status: 'idle', content: '' });
    await ticks();
    expect(ds.worker).toBeNull();
    expect(ds.pendingSuspendReason).toBeUndefined();
  });

  // A follow-up the new worker refuses before it has reported a screen status
  // of its own: its CLI may already show a prompt, but the status on the
  // session is still the previous worker's idle, so the claim is not
  // re-checked against it.
  it('keeps the claim when a follow-up fails before the new worker has reported its screen', async () => {
    __testOnly_resetTurnTerminalReportingClis();
    const ds = makeDs();
    expect(forkWorker(ds, 'first', 'om_first')).toBe(true);
    const first = forkMock.mock.results.at(-1)!.value;
    first.emit('message', { type: 'worker_ipc_ready' });
    first.emit('message', { type: 'turn_input_committed', turnId: 'om_first' });
    first.emit('message', { type: 'ready', port: 0, token: 'tok' });
    first.emit('message', { type: 'prompt_ready' });
    first.emit('message', { type: 'screen_update', status: 'idle', content: '' });
    await ticks();
    first.emit('exit', 1, null);
    await ticks();

    expect(forkWorker(ds, 'wake me', 'om_wake')).toBe(true);
    const next = forkMock.mock.results.at(-1)!.value;
    next.emit('message', { type: 'worker_ipc_ready' });
    next.emit('message', { type: 'ready', port: 0, token: 'tok2' });
    next.emit('message', { type: 'turn_input_committed', turnId: 'om_wake' });
    next.emit('message', { type: 'prompt_ready' });
    await ticks();
    expect(ds.cliReady).toBe(true);
    expect(sendWorkerInput(ds, 'one more thing', 'om_more')).toBe(true);
    queueManualSuspend(ds, manualSuspendWaits(ds));
    for (let attempt = 0; attempt < 2; attempt++) {
      next.emit('message', { type: 'turn_input_rejected', turnId: 'om_more', reason: 'busy', rejectedBeforeAdmission: true });
      await ticks();
    }
    expect(next.send.mock.calls.filter(([message]: [any]) => message?.type === 'message' && message.turnId === 'om_more')).toHaveLength(2);
    expect(ds.worker).toBe(next);
    expect(ds.pendingSuspendReason).toBe('manual_suspend');
  });
});

describe('quota fallback chain step launch', () => {
  const relayBot = () => defaultBot({
    cliId: 'claude-code',
    wrapperCli: undefined,
    model: 'claude-opus-5-5',
    env: { ANTHROPIC_BASE_URL: 'https://relay.example' },
  });

  function stepDs(onChain: boolean): DaemonSession {
    const ds = makeDs();
    ds.session.cliId = 'claude-code';
    ds.session.agentFrozen = true;
    ds.session.cliLaunchSnapshot = { ...cliSelectionSnapshot('traex'), model: 'GPT-6.1-Sol' };
    if (onChain) ds.session.quotaFallback = { step: 1, cliId: 'traex', model: 'GPT-6.1-Sol' };
    return ds;
  }

  async function initMessage(): Promise<any> {
    for (let i = 0; i < 10; i++) await new Promise(resolve => setTimeout(resolve, 0));
    const worker = forkMock.mock.results.at(-1)?.value;
    return worker && vi.mocked(worker.send).mock.calls.map((call: any[]) => call[0]).find((m: any) => m?.type === 'init');
  }

  it('launches the step CLI and model as a fresh conversation without the bot env', async () => {
    vi.mocked(getBot).mockImplementation(relayBot);
    const ds = stepDs(true);

    expect(forkWorker(ds, { content: 'handoff' }, { resume: false, turnId: 'bmx-quota-fallback-1' })).toBe(true);
    const init = await initMessage();

    expect(init).toMatchObject({ cliId: 'traex', model: 'GPT-6.1-Sol', resume: false, turnId: 'bmx-quota-fallback-1' });
    expect(JSON.stringify(init.env ?? {})).not.toContain('relay.example');
    expect(ds.session.cliId).toBe('traex');
    expect(ds.session.cliLaunchSnapshot?.state).toBe('resolved');
  });

  it('keeps refusing a /cli selection on a bot with env', async () => {
    vi.mocked(getBot).mockImplementation(relayBot);
    const ds = stepDs(false);

    let refused: unknown;
    try { forkWorker(ds, { content: 'x' }, { resume: false, turnId: 'om_cli' }); } catch (error) { refused = error; }
    const init = await initMessage();

    expect(String(refused ?? '')).toMatch(/bot env/);
    expect(init).toBeUndefined();
  });
});

describe('shared resume-import replacement generation', () => {
  afterEach(() => resetDeviceIsolationActivationForTest());

  function importDs(target = 'native-a') {
    vi.mocked(getBot).mockImplementation(() => defaultBot({ cliId: 'antigravity', wrapperCli: undefined }));
    const ds = makeDs();
    ds.session.cliId = 'antigravity';
    ds.session.cliSessionId = target;
    ds.session.pendingSharedResumeImport = target;
    ds.session.pendingSharedResumeImportGeneration = undefined;
    ds.hasHistory = true;
    return ds;
  }

  async function spawnImportWorker(ds: DaemonSession, resume = true) {
    expect(forkWorker(ds, '', resume)).toBe(true);
    await vi.waitFor(() => expect(forkMock).toHaveBeenCalled());
    const worker = forkMock.mock.results.at(-1)!.value;
    const init = vi.mocked(worker.send).mock.calls.map((call: any[]) => call[0]).find((m: any) => m?.type === 'init');
    return { worker, init };
  }

  it('binds exact resume and clears superseded import intents', async () => {
    const exact = importDs();
    const exactSpawn = await spawnImportWorker(exact);
    expect(exactSpawn.init).toMatchObject({
      cliId: 'antigravity', cliSessionId: 'native-a', resume: true, allowSharedResumeImport: true,
    });
    expect(exact.session.pendingSharedResumeImportGeneration).toBe(exact.workerGeneration);

    vi.mocked(forkMock).mockClear();
    const mismatch = importDs('native-other');
    mismatch.session.cliSessionId = 'native-a';
    const mismatchSpawn = await spawnImportWorker(mismatch);
    expect(mismatchSpawn.init.cliSessionId).toBe('native-a');
    expect(mismatchSpawn.init.allowSharedResumeImport).toBeUndefined();
    expect(mismatch.session.pendingSharedResumeImport).toBeUndefined();
    expect(mismatch.session.pendingSharedResumeImportGeneration).toBeUndefined();

    vi.mocked(forkMock).mockClear();
    const fresh = importDs();
    const freshSpawn = await spawnImportWorker(fresh, false);
    expect(freshSpawn.init.resume).toBe(false);
    expect(freshSpawn.init.allowSharedResumeImport).toBeUndefined();
    expect(fresh.session.pendingSharedResumeImport).toBeUndefined();
    expect(fresh.session.pendingSharedResumeImportGeneration).toBeUndefined();
  });

  it('keeps an unbound intent retryable when its generation write fails', async () => {
    const ds = importDs();
    vi.mocked(sessionStore.updateSession).mockImplementation((session: any) => {
      if (session.pendingSharedResumeImportGeneration !== undefined) throw new Error('binding disk full');
    });

    expect(() => forkWorker(ds, '', true)).toThrow('binding disk full');
    expect(forkMock).not.toHaveBeenCalled();
    expect(ds.session.pendingSharedResumeImport).toBe('native-a');
    expect(ds.session.pendingSharedResumeImportGeneration).toBeUndefined();

    vi.mocked(sessionStore.updateSession).mockImplementation(() => undefined);
    const retry = await spawnImportWorker(ds);
    expect(retry.init).toMatchObject({ cliSessionId: 'native-a', allowSharedResumeImport: true });
    expect(ds.session.pendingSharedResumeImportGeneration).toBe(ds.workerGeneration);
  });

  it('imports B instead of carrying a contradictory pending native fork', async () => {
    const ds = importDs('native-b');
    ds.session.pendingForkSession = true;
    ds.session.forkedFrom = 'parent-botmux-session';
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    const spawned = await spawnImportWorker(ds);
    expect(spawned.init).toMatchObject({
      cliSessionId: 'native-b', allowSharedResumeImport: true, forkSession: false,
    });
    expect(spawned.init.forkSourceSessionId).toBeUndefined();
    expect(ds.session.pendingForkSession).toBeUndefined();

    spawned.worker.emit('message', { type: 'cli_session_id', cliSessionId: 'native-b' });
    await vi.waitFor(() => expect(ds.session.pendingSharedResumeImport).toBeUndefined());
    expect(ds.session.cliSessionId).toBe('native-b');
    expect(ds.session.pendingForkSession).toBeUndefined();
  });

  it('rejects fork-minted C before ready, then accepts its duplicate after the import ready', async () => {
    const ds = importDs('native-b');
    ds.session.pendingForkSession = true;
    ds.session.forkedFrom = 'parent-botmux-session';
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    const spawned = await spawnImportWorker(ds);
    expect(spawned.init).toMatchObject({ forkSession: false, allowSharedResumeImport: true });
    expect(ds.session.pendingForkSession).toBeUndefined();

    spawned.worker.emit('message', { type: 'cli_session_id', cliSessionId: 'native-c' });
    await Promise.resolve();
    expect(ds.session.cliSessionId).toBe('native-b');
    expect(ds.session.pendingSharedResumeImport).toBe('native-b');

    spawned.worker.emit('message', { type: 'ready', port: 0, token: 'import-ready' });
    await vi.waitFor(() => expect(ds.session.pendingSharedResumeImport).toBeUndefined());
    spawned.worker.emit('message', { type: 'cli_session_id', cliSessionId: 'native-c' });
    await vi.waitFor(() => expect(ds.session.cliSessionId).toBe('native-c'));
    expect(ds.session.pendingForkSession).toBeUndefined();
  });

  it.each([false, true])('adopt supersedes a pending import and accepts C (restored=%s)', async restored => {
    const ds = importDs('native-b');
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    await spawnImportWorker(ds);
    expect(ds.session.pendingSharedResumeImportGeneration).toBe(ds.workerGeneration);
    ds.adoptedFrom = {
      source: 'tmux', tmuxTarget: 'adopt-c:0.0', originalCliPid: 23456,
      cliId: 'antigravity', cwd: REPO, sessionId: 'native-b',
    } as any;

    expect(forkAdoptWorker(ds, { restoredFromMetadata: restored })).toBe('accepted');
    expect(ds.session.pendingSharedResumeImport).toBeUndefined();
    expect(ds.session.pendingSharedResumeImportGeneration).toBeUndefined();

    const adoptedWorker = forkMock.mock.results.at(-1)!.value;
    adoptedWorker.emit('message', { type: 'cli_session_id', cliSessionId: 'native-c' });
    await vi.waitFor(() => expect(ds.session.cliSessionId).toBe('native-c'));
    expect(ds.adoptedFrom?.sessionId).toBe('native-c');
  });

  it('keeps ready consumption retryable when its receipt write fails', async () => {
    const ds = importDs();
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    const spawned = await spawnImportWorker(ds);
    let fail = true;
    vi.mocked(sessionStore.updateSession).mockImplementation(() => {
      if (fail) {
        fail = false;
        throw new Error('ready receipt disk full');
      }
    });

    spawned.worker.emit('message', { type: 'ready', port: 0, token: 'first-ready' });
    await vi.waitFor(() => expect(sessionStore.updateSession).toHaveBeenCalled());
    expect(ds.session.pendingSharedResumeImport).toBe('native-a');
    expect(ds.session.pendingSharedResumeImportGeneration).toBe(ds.workerGeneration);
    expect(ds.initConfig.allowSharedResumeImport).toBe(true);

    spawned.worker.emit('message', { type: 'ready', port: 0, token: 'retry-ready' });
    await vi.waitFor(() => expect(ds.session.pendingSharedResumeImport).toBeUndefined());
    expect(ds.session.pendingSharedResumeImportGeneration).toBeUndefined();
    expect(ds.initConfig.allowSharedResumeImport).toBe(false);
  });

  it.each(['ready', 'cli_session_id'] as const)(
    'keeps B authoritative across a deferred A→B replacement and late A %s', async receipt => {
      const ds = importDs('native-a');
      setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
      const first = await spawnImportWorker(ds);
      const generationA = ds.workerGeneration!;
      expect(first.init).toMatchObject({ cliSessionId: 'native-a', allowSharedResumeImport: true });
      expect(ds.session.pendingSharedResumeImportGeneration).toBe(generationA);

      const acquired = acquireDeviceIsolationFreeze({
        nonce: 'r'.repeat(32), inventoryGeneration: `shared-import-${receipt}`, leaseMs: 30_000,
      });
      expect(acquired.ok).toBe(true);
      if (!acquired.ok) return;
      try {
        // The second explicit import is persisted before forkWorker defers its
        // replacement, exactly as startResumeImportSession does.
        ds.session.cliSessionId = 'native-b';
        ds.session.pendingSharedResumeImport = 'native-b';
        ds.session.pendingSharedResumeImportGeneration = undefined;
        expect(forkWorker(ds, '', true)).toBe(true);
        expect(forkMock).toHaveBeenCalledTimes(1);

        first.worker.emit('message', receipt === 'ready'
          ? { type: 'ready', port: 0, token: 'old-ready' }
          : { type: 'cli_session_id', cliSessionId: 'native-a' });
        await Promise.resolve();
        expect(ds.session.pendingSharedResumeImport).toBe('native-b');
        expect(ds.session.pendingSharedResumeImportGeneration).toBeUndefined();
        expect(ds.session.cliSessionId).toBe('native-b');

        releaseDeviceIsolationFreeze({ nonce: 'r'.repeat(32), leaseId: acquired.lease.leaseId });
        await vi.waitFor(() => expect(forkMock).toHaveBeenCalledTimes(2));
        const replacement = forkMock.mock.results.at(-1)!.value;
        const init = vi.mocked(replacement.send).mock.calls.map((call: any[]) => call[0]).find((m: any) => m?.type === 'init');
        expect(init).toMatchObject({ cliSessionId: 'native-b', resume: true, allowSharedResumeImport: true });
        expect(ds.workerGeneration).toBeGreaterThan(generationA);
        expect(ds.session.pendingSharedResumeImportGeneration).toBe(ds.workerGeneration);

        replacement.emit('message', receipt === 'ready'
          ? { type: 'ready', port: 0, token: 'replacement-ready' }
          : { type: 'cli_session_id', cliSessionId: 'native-b' });
        await vi.waitFor(() => expect(ds.session.pendingSharedResumeImport).toBeUndefined());
        expect(ds.session.pendingSharedResumeImportGeneration).toBeUndefined();
        expect(ds.session.cliSessionId).toBe('native-b');
        expect(ds.initConfig.allowSharedResumeImport).toBe(false);
      } finally {
        releaseDeviceIsolationFreeze({ nonce: 'r'.repeat(32), leaseId: acquired.lease.leaseId });
      }
    },
  );
});

describe('frozen oncall launch shape', () => {
  // protected-topic migration admits only the boolean representation because
  // this fork boundary drops string 'oncall'. If the string case changes,
  // migration eligibility must be revisited in the same change.
  it.each([
    { persisted: true as const, expected: true },
    { persisted: 'oncall' as const, expected: undefined },
  ])('passes persisted sandbox=$persisted through the real forkWorker init', ({ persisted, expected }) => {
    const ds = makeDs();
    ds.session.sandbox = persisted;
    ds.session.protectedResults = true;
    ds.session.sandboxWithholdBotSecret = true;
    forkWorker(ds, 'probe', 'probe-turn');
    const worker = forkMock.mock.results.at(-1)!.value;
    const init = vi.mocked(worker.send).mock.calls[0][0];
    expect(init.sandbox).toBe(expected);
  });
});

describe('protected rollback live-cache fork projection', () => {
  it('omits protected init fields after the rollback cache sync drops them', () => {
    // Regression: updateSession's Object.assign used to keep stale
    // protectedResults/protectedResultTools keys on the live object when the
    // durable row (an offline protected-topic rollback) no longer had them.
    const ds = makeDs();
    ds.session.sandbox = true;
    ds.session.sandboxWithholdBotSecret = true;
    ds.session.protectedResults = true;
    ds.session.protectedResultTools = { 'custom-report-mcp': ['render_report'] };
    forkWorker(ds, 'probe', 'probe-turn');
    const before = vi.mocked(forkMock.mock.results.at(-1)!.value.send).mock.calls[0][0];
    expect(before.protectedResults).toBe(true);
    expect(before.protectedResultTools).toEqual({ 'custom-report-mcp': ['render_report'] });

    // The fixed updateSession cache sync deletes the keys; model the rolled-back
    // live shape and confirm the next fork init no longer carries the policy.
    delete ds.session.protectedResults;
    delete ds.session.protectedResultTools;
    forkWorker(ds, 'probe', 'probe-turn-2');
    const after = vi.mocked(forkMock.mock.results.at(-1)!.value.send).mock.calls[0][0];
    expect(after.protectedResults).toBeUndefined();
    expect(after.protectedResultTools).toBeUndefined();
  });
});

describe('providerRecovery switch (Antigravity executor error auto-continue)', () => {
  const sessions: DaemonSession['session'][] = [];
  async function bootAntigravity(
    botConfig: Record<string, unknown>,
    prepare?: (ds: any) => void,
  ) {
    vi.useFakeTimers();
    const bot = defaultBot({ cliId: 'antigravity', ...botConfig });
    vi.mocked(getBot).mockImplementation(() => bot as any);
    const sessionReply = vi.fn(async () => 'om_card');
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => REPO,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const ds = makeDs({ backendType: 'tmux' });
    ds.session.cliId = 'antigravity';
    prepare?.(ds);
    sessions.push(ds.session);
    forkWorker(ds, 'check mr 102', 'om_agy_orig');
    const worker = forkMock.mock.results.at(-1)!.value;
    worker.emit('message', { type: 'ready', port: 3456, token: 'token' });
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_agy_orig' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_agy_orig' });
    vi.mocked(worker.send).mockImplementation((_message: any, callback?: (err?: Error | null) => void) => {
      callback?.(null);
      return true;
    });
    return { bot, ds, worker, sessionReply };
  }

  const continuations = (worker: any) => vi.mocked(worker.send).mock.calls.map(call => call[0])
    .filter(message => message?.type === 'message' && message?.turnId?.startsWith('bmx-recovery-'));
  const cardsOf = (sessionReply: any, type: string) => sessionReply.mock.calls
    .filter((call: unknown[]) => call[2] === 'interactive' && JSON.parse(call[1] as string).type === type);

  afterEach(() => {
    vi.unstubAllEnvs();
    invalidateGlobalConfigCache();
    for (const session of sessions.splice(0)) disposeOrdinaryTurnRecovery(session);
  });

  it('auto-continues retryable Antigravity provider_server_error (404) when providerRecovery is enabled and suppresses duplicate failure cards', async () => {
    const { ds, worker, sessionReply } = await bootAntigravity({ providerRecovery: { enabled: true } });

    // Channel B structured failed fallback precedes turn_terminal — recovery
    // owns the failure so the fallback notice must be suppressed.
    worker.emit('message', {
      type: 'final_output',
      sessionId: ds.session.sessionId,
      turnId: 'om_agy_orig',
      lastUuid: 'om_agy_orig',
      content: '模型服务连接失败',
      turnFailed: true,
      turnFailureCode: 'provider_server_error',
    });
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_agy_orig',
      status: 'failed',
      errorCode: 'provider_server_error',
      retryable: true,
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({
      logicalTurnId: 'om_agy_orig',
      status: 'backoff',
      lastErrorCode: 'provider_server_error',
    }));
    expect(cardsOf(sessionReply, 'recovery-failed')).toHaveLength(0);
    expect(cardsOf(sessionReply, 'turn-failed')).toHaveLength(0);
    // No Channel B failed text fallback leaked to the chat.
    expect(sessionReply).not.toHaveBeenCalled();

    // First backoff step (2s) dispatches [BOTMUX_RECOVERY] continuation.
    await vi.advanceTimersByTimeAsync(2_000);
    const sent = continuations(worker);
    expect(sent).toHaveLength(1);
    expect(sent[0].content).toContain('[BOTMUX_RECOVERY]');

    // Continuation completes cleanly.
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: sent[0].turnId,
      status: 'completed',
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('completed');
    expect(cardsOf(sessionReply, 'recovery-failed')).toHaveLength(0);
  });

  it('posts one unified recovery-failed card without auto-continuing when providerRecovery is off (default)', async () => {
    const { ds, worker, sessionReply } = await bootAntigravity({});

    worker.emit('message', {
      type: 'final_output',
      sessionId: ds.session.sessionId,
      turnId: 'om_agy_orig',
      lastUuid: 'om_agy_orig',
      content: '模型服务连接失败',
      turnFailed: true,
      turnFailureCode: 'provider_server_error',
    });
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_agy_orig',
      status: 'failed',
      errorCode: 'provider_server_error',
      retryable: true,
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({
      logicalTurnId: 'om_agy_orig',
      status: 'attention_required',
      lastErrorCode: 'recovery_off',
      causeErrorCode: 'provider_server_error',
    }));
    expect(cardsOf(sessionReply, 'recovery-failed')).toHaveLength(1);
    expect(cardsOf(sessionReply, 'turn-failed')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(continuations(worker)).toHaveLength(0);
  });

  it('never auto-continues non-retryable Antigravity auth errors even with providerRecovery enabled', async () => {
    const { ds, worker, sessionReply } = await bootAntigravity({ providerRecovery: { enabled: true } });

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_agy_orig',
      status: 'failed',
      errorCode: 'provider_authentication_failed',
      retryable: false,
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({
      status: 'attention_required',
      lastErrorCode: 'provider_authentication_failed',
    }));
    expect(cardsOf(sessionReply, 'recovery-failed')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(continuations(worker)).toHaveLength(0);
  });

  it('cancels a pending Antigravity backoff when a newer human message arrives', async () => {
    const { ds, worker } = await bootAntigravity({ providerRecovery: { enabled: true } });

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_agy_orig',
      status: 'failed',
      errorCode: 'provider_server_error',
      retryable: true,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('backoff');

    expect(sendWorkerInput(ds, '卡住了吗', 'om_agy_followup')).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(continuations(worker)).toHaveLength(0);
    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({
      logicalTurnId: 'om_agy_followup',
      status: 'running',
    }));
  });

  it.each([
    ['adopted', { adoptedFrom: { sessionId: 'ext-agy' } }, {}],
    ['Antigravity ACP', {}, { env: { AGY_BOTMUX_TRANSPORT: 'acp' } }],
    ['non-Lark http_async', { chatId: 'http_async_agy' }, {}],
    ['vc meeting receiver', { session: { vcMeetingReceiver: { listenerAppId: 'app', meetingId: 'm', memberId: 'u', memberEpoch: 1 } } }, {}],
  ])('does not attach ordinary recovery for %s Antigravity sessions', async (_label, shape, botOverrides) => {
    const { ds, worker } = await bootAntigravity({ providerRecovery: { enabled: true }, ...botOverrides }, target => {
      const { session: sessionShape, ...daemonShape } = shape as any;
      Object.assign(target, daemonShape);
      if (sessionShape) Object.assign(target.session, sessionShape);
    });

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_agy_orig',
      status: 'failed',
      errorCode: 'provider_server_error',
      retryable: true,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ds.session.ordinaryTurnRecovery).toBeUndefined();
    expect(continuations(worker)).toHaveLength(0);
  });

  it.each([
    ['zmx', (ds: any) => { ds.session.backendType = 'zmx'; }],
    ['orca', (ds: any) => { ds.session.backendType = 'orca'; }],
    ['scratch COW sandbox', (ds: any) => { ds.session.sandbox = 'scratch'; }],
  ])('R7#5 does not attach providerRecovery for Antigravity on %s without a structured terminal producer', async (_label, mutate) => {
    const { ds, worker } = await bootAntigravity({ providerRecovery: { enabled: true } }, mutate);

    // No recovery row is created at admission/attach for these targets.
    expect(ds.session.ordinaryTurnRecovery).toBeUndefined();

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_agy_orig',
      status: 'failed',
      errorCode: 'provider_server_error',
      retryable: true,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ds.session.ordinaryTurnRecovery).toBeUndefined();
    expect(continuations(worker)).toHaveLength(0);
  });

  it('R9#3 excludes Antigravity recovery under machine-wide BOTMUX_SANDBOX=scratch even when the frozen session is off', async () => {
    vi.stubEnv('BOTMUX_SANDBOX', 'scratch');
    const { ds, worker } = await bootAntigravity({ providerRecovery: { enabled: true } }, (target: any) => {
      // Session frozen off; the operator-level force is not materialised here.
      target.session.sandbox = 'off';
    });

    expect(ds.session.ordinaryTurnRecovery).toBeUndefined();
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_agy_orig',
      status: 'failed',
      errorCode: 'provider_server_error',
      retryable: true,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ds.session.ordinaryTurnRecovery).toBeUndefined();
    expect(continuations(worker)).toHaveLength(0);
  });

  it('stops a pending Antigravity backoff and posts a failure card when providerRecovery is turned off mid-wait', async () => {
    const { bot, ds, worker, sessionReply } = await bootAntigravity({ providerRecovery: { enabled: true } });

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_agy_orig',
      status: 'failed',
      errorCode: 'provider_server_error',
      retryable: true,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('backoff');

    (bot.config as any).providerRecovery = { enabled: false };
    await vi.advanceTimersByTimeAsync(2_000);

    expect(continuations(worker)).toHaveLength(0);
    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({
      status: 'attention_required',
      lastErrorCode: 'recovery_disabled',
    }));
    expect(cardsOf(sessionReply, 'recovery-failed')).toHaveLength(1);
  });

  it('settles a pending Antigravity backoff with one notice when transport hot-switches to ACP', async () => {
    const { bot, ds, worker, sessionReply } = await bootAntigravity({ providerRecovery: { enabled: true } });

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_agy_orig',
      status: 'failed',
      errorCode: 'provider_server_error',
      retryable: true,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('backoff');

    // Hot-switch the live Bot transport to ACP while the backoff is pending.
    (bot.config as any).env = { ...((bot.config as any).env ?? {}), AGY_BOTMUX_TRANSPORT: 'acp' };
    if (ds.initConfig?.env) (ds.initConfig as any).env.AGY_BOTMUX_TRANSPORT = 'acp';
    await vi.advanceTimersByTimeAsync(2_000);

    expect(continuations(worker)).toHaveLength(0);
    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({
      status: 'attention_required',
      lastErrorCode: 'recovery_disabled',
    }));
    expect(cardsOf(sessionReply, 'recovery-failed')).toHaveLength(1);
  });

  it('settles a running Antigravity owner with final_output then terminal after transport hot-switches to ACP, with one notice', async () => {
    const { bot, ds, worker, sessionReply } = await bootAntigravity({ providerRecovery: { enabled: true } });
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('running');

    (bot.config as any).env = { ...((bot.config as any).env ?? {}), AGY_BOTMUX_TRANSPORT: 'acp' };
    if (ds.initConfig?.env) (ds.initConfig as any).env.AGY_BOTMUX_TRANSPORT = 'acp';

    // The ordered final_output diagnostic arrives first (before terminal). It
    // must be suppressed as an exact provider owner so it does not post a second
    // visible failure card; the terminal owns the single recovery notice.
    worker.emit('message', {
      type: 'final_output',
      sessionId: ds.session.sessionId,
      turnId: 'om_agy_orig',
      lastUuid: 'om_agy_orig',
      content: '模型服务连接失败',
      turnFailed: true,
      turnFailureCode: 'provider_server_error',
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(cardsOf(sessionReply, 'recovery-failed')).toHaveLength(0);

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_agy_orig',
      status: 'failed',
      errorCode: 'provider_server_error',
      retryable: true,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(continuations(worker)).toHaveLength(0);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('attention_required');
    expect(ds.session.ordinaryTurnRecovery?.nextAttemptAt).toBeUndefined();
    // Exactly one interactive failure notice across final_output + terminal.
    expect(cardsOf(sessionReply, 'recovery-failed')).toHaveLength(1);
    expect(sessionReply.mock.calls.filter((call: unknown[]) => call[2] === 'interactive')).toHaveLength(1);
  });

  it('consumes a completed terminal after transport hot-switch to ACP instead of leaving durable running', async () => {
    const { bot, ds, worker } = await bootAntigravity({ providerRecovery: { enabled: true } });
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('running');

    (bot.config as any).env = { ...((bot.config as any).env ?? {}), AGY_BOTMUX_TRANSPORT: 'acp' };
    if (ds.initConfig?.env) (ds.initConfig as any).env.AGY_BOTMUX_TRANSPORT = 'acp';

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_agy_orig',
      status: 'completed',
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(continuations(worker)).toHaveLength(0);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('completed');
  });

  it('R7#4 keeps a running owner attached when ensureAttached re-runs after ACP switch so a later completed terminal is consumed', async () => {
    const { bot, ds, worker } = await bootAntigravity({ providerRecovery: { enabled: true } });
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('running');

    // Hot-switch to ACP (eligibility flips false) BEFORE the owner terminal.
    (bot.config as any).env = { ...((bot.config as any).env ?? {}), AGY_BOTMUX_TRANSPORT: 'acp' };
    if (ds.initConfig?.env) (ds.initConfig as any).env.AGY_BOTMUX_TRANSPORT = 'acp';

    // A re-attach/restore-style ensureAttached call must not detach the in-flight
    // running coordinator before its terminal IPC is consumed.
    expect(ensureOrdinaryTurnRecoveryAttached(ds)).toBe(true);

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_agy_orig',
      status: 'completed',
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(continuations(worker)).toHaveLength(0);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('completed');
  });

  it('R7#4 settles an ineligible running owner with one notice when ensureAttached re-runs and a failed provider terminal arrives', async () => {
    const { bot, ds, worker, sessionReply } = await bootAntigravity({ providerRecovery: { enabled: true } });
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('running');

    (bot.config as any).env = { ...((bot.config as any).env ?? {}), AGY_BOTMUX_TRANSPORT: 'acp' };
    if (ds.initConfig?.env) (ds.initConfig as any).env.AGY_BOTMUX_TRANSPORT = 'acp';
    expect(ensureOrdinaryTurnRecoveryAttached(ds)).toBe(true);

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_agy_orig',
      status: 'failed',
      errorCode: 'provider_server_error',
      retryable: true,
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(continuations(worker)).toHaveLength(0);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('attention_required');
    expect(cardsOf(sessionReply, 'recovery-failed')).toHaveLength(1);
  });

  it('keeps antigravity_turn_superseded and antigravity_conversation_retired silent and promotes queued successors for 404 recovery', async () => {
    const { ds, worker, sessionReply } = await bootAntigravity({ providerRecovery: { enabled: true } });

    // Queue follow-up while om_agy_orig is still running.
    expect(sendWorkerInput(ds, 'follow up', 'om_agy_next')).toBe(true);
    worker.emit('message', { type: 'turn_input_received', turnId: 'om_agy_next' });
    worker.emit('message', { type: 'turn_input_committed', turnId: 'om_agy_next' });

    // Original turn is silently superseded by the follow-up.
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_agy_orig',
      status: 'ambiguous',
      errorCode: 'antigravity_turn_superseded',
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(cardsOf(sessionReply, 'recovery-failed')).toHaveLength(0);
    expect(ds.agentAttention).toBeUndefined();
    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({
      logicalTurnId: 'om_agy_next',
      currentTurnId: 'om_agy_next',
      status: 'running',
    }));

    // The promoted follow-up hits 404 and auto-continues normally.
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_agy_next',
      status: 'failed',
      errorCode: 'provider_server_error',
      retryable: true,
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(continuations(worker)).toHaveLength(1);
    expect(cardsOf(sessionReply, 'recovery-failed')).toHaveLength(0);

    // Conversation rotation (/new or /fork) also stays silent.
    const { ds: ds2, worker: worker2, sessionReply: reply2 } = await bootAntigravity({ providerRecovery: { enabled: true } });
    worker2.emit('message', {
      type: 'turn_terminal',
      sessionId: ds2.session.sessionId,
      turnId: 'om_agy_orig',
      status: 'ambiguous',
      errorCode: 'antigravity_conversation_retired',
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(cardsOf(reply2, 'recovery-failed')).toHaveLength(0);
    expect(ds2.agentAttention).toBeUndefined();
  });

  it('cancels a pending Antigravity backoff on manual Esc / Ctrl-C stop', async () => {
    const { ds, worker } = await bootAntigravity({ providerRecovery: { enabled: true } });

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_agy_orig',
      status: 'failed',
      errorCode: 'provider_server_error',
      retryable: true,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('backoff');

    expect(sendWorkerSessionInput(ds, { type: 'term_action', key: 'esc' } as any)).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(continuations(worker)).toHaveLength(0);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('cancelled');
  });

  it('does not resume an Antigravity backoff after stop cancellation write failure and daemon restart', async () => {
    const { ds, worker } = await bootAntigravity({ providerRecovery: { enabled: true } });
    worker.emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_agy_orig',
      status: 'failed', errorCode: 'provider_server_error', retryable: true,
    });
    await vi.advanceTimersByTimeAsync(0);
    const durableBackoff = structuredClone(ds.session.ordinaryTurnRecovery!);
    expect(durableBackoff.status).toBe('backoff');

    vi.mocked(sessionStore.updateSession).mockImplementation(s => {
      if (s.ordinaryTurnRecovery?.status === 'cancelled') throw new Error('stop write failed');
    });
    expect(sendWorkerSessionInput(ds, { type: 'term_action', key: 'esc' } as any)).toBe(true);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('cancelled');

    // The last successful durable row is still backoff. Restore it through the
    // real Antigravity attach policy, not a hand-built coordinator default.
    disposeOrdinaryTurnRecovery(ds.session);
    ds.session.ordinaryTurnRecovery = durableBackoff;
    expect(ensureOrdinaryTurnRecoveryAttached(ds)).toBe(true);
    expect(ds.session.ordinaryTurnRecovery).toMatchObject({
      status: 'attention_required', lastErrorCode: 'recovery_restart_unverified',
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(continuations(worker)).toHaveLength(0);
  });

  it('does not double-post failure cards for non-provider Antigravity failures or adopted sessions', async () => {
    const { ds, worker, sessionReply } = await bootAntigravity({ providerRecovery: { enabled: true } });

    worker.emit('message', {
      type: 'final_output',
      sessionId: ds.session.sessionId,
      turnId: 'om_agy_orig',
      lastUuid: 'om_agy_orig',
      content: '执行失败',
      turnFailed: true,
      turnFailureCode: 'execution_failed',
    });
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_agy_orig',
      status: 'failed',
      errorCode: 'execution_failed',
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(cardsOf(sessionReply, 'recovery-failed')).toHaveLength(0);
    expect(sessionReply).toHaveBeenCalledTimes(1);

    const { ds: adoptedDs, worker: adoptedWorker, sessionReply: adoptedReply } = await bootAntigravity(
      { providerRecovery: { enabled: true } },
      target => { target.adoptedFrom = { sessionId: 'ext-agy' }; },
    );
    adoptedWorker.emit('message', {
      type: 'final_output',
      sessionId: adoptedDs.session.sessionId,
      turnId: 'om_agy_adopted',
      lastUuid: 'om_agy_adopted',
      content: '模型服务连接失败',
      turnFailed: true,
      turnFailureCode: 'provider_server_error',
    });
    adoptedWorker.emit('message', {
      type: 'turn_terminal',
      sessionId: adoptedDs.session.sessionId,
      turnId: 'om_agy_adopted',
      status: 'failed',
      errorCode: 'provider_server_error',
      retryable: true,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(cardsOf(adoptedReply, 'turn-failed')).toHaveLength(0);
    expect(cardsOf(adoptedReply, 'recovery-failed')).toHaveLength(0);
    await vi.waitFor(() => expect(adoptedReply).toHaveBeenCalledTimes(1));
  });

  it('raises recovery_superseded_by_schedule when a scheduled task preempts an Antigravity backoff wait', async () => {
    const { ds, worker, sessionReply } = await bootAntigravity({ providerRecovery: { enabled: true } });

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_agy_orig',
      status: 'failed',
      errorCode: 'provider_server_error',
      retryable: true,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('backoff');

    const scheduleTurnId = 'schedule:task_42:11111111-1111-4111-8111-111111111111';
    expect(sendWorkerInput(ds, 'run scheduled check', scheduleTurnId)).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(continuations(worker)).toHaveLength(0);
    expect(cardsOf(sessionReply, 'recovery-failed')).toHaveLength(1);
    expect(vi.mocked(buildRecoveryFailedCard)).toHaveBeenLastCalledWith(expect.objectContaining({
      outcomeKey: 'card.recovery_failed.outcome.superseded_by_schedule',
    }));
  });

  it('cancels a pending Antigravity backoff when a local web-terminal turn completes and never leaks Claude 1h promptCache TTL', async () => {
    const { ds, worker } = await bootAntigravity({
      providerRecovery: { enabled: true },
      promptCache: { ttl: '1h' },
    });
    // Simulate restored session before initConfig is populated.
    ds.initConfig = undefined;

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_agy_orig',
      status: 'failed',
      errorCode: 'provider_server_error',
      retryable: true,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.session.ordinaryTurnRecovery).toEqual(expect.objectContaining({
      status: 'backoff',
      windowMinutes: 15,
    }));
    expect(ds.session.ordinaryTurnRecovery?.windowFollowsCache).toBeUndefined();

    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'local-abc123',
      status: 'completed',
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(continuations(worker)).toHaveLength(0);
    expect(ds.session.ordinaryTurnRecovery?.status).toBe('cancelled');
  });
});
