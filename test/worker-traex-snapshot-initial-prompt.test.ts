import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { appendFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
import { shouldQueueInitialPrompt } from '../src/codex-rpc-lifecycle.js';
import { isOrdinaryImTurnId } from '../src/core/ordinary-im-turn.js';
import { parseScheduledTurnId } from '../src/core/scheduled-turn-provenance.js';
import { decideDurableArgvReattachSubmission, decideFlushSubmissionRejectionSettlement } from '../src/services/queued-activation-reconcile.js';
import { createClaudeCodeAdapter } from '../src/adapters/cli/claude-code.js';
import { isolationPanePolicyDigest } from '../src/adapters/cli/read-isolation.js';
import type { PtyHandle } from '../src/adapters/cli/types.js';
import { attentionSendSupported } from '../src/core/attention-send-capability.js';
import {
  inputForcesSerialTurn,
  resolveInitialPromptDelivery,
  resolveInitEffectivePrompt,
  shouldArmSpawnArgvInitialPromptBusy,
  shouldDeferArgsBakedDurablePrompt,
  shouldDeferInitialPromptForArgLimit,
  shouldDeferScheduledInitialPrompt,
  shouldTrackArgvBakedFirstPrompt,
  type PendingCliInput,
} from '../src/utils/pending-input-queue.js';
import {
  shouldDeferInitialPromptForReattach,
  shouldDeferInitialPromptForStartup,
  shouldRunStartupCommandsOnSpawn,
} from '../src/core/startup-commands.js';
import { spawnHasStartupWork } from '../src/core/initial-native-rename.js';
import { shouldSkipScratchResumeProbe } from '../src/services/atomcode-sessions.js';
import { resumeFallbackNotice } from '../src/services/resume-fallback-notice.js';
import { withCodexAppContext } from '../src/utils/codex-app-context.js';
import { applyOncallBytedcliTraceBinEnv, applyOncallTraceDirEnv, ONCALL_BYTEDCLI_TRACE_BIN_ENV } from '../src/utils/child-env.js';
import type { CodexAppTurnInput } from '../src/types.js';
import { loadWorkerFunction, loadWorkerMessageHandler } from './helpers/worker-function-harness.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';
import { publishCliSessionIdToDaemon } from '../src/core/cli-session-id-publisher.js';

const SKILL_CATALOG = '<botmux_skills mode="priority"><skill name="demo-skill">demo</skill></botmux_skills>';
const STOP_AFTER_BUILD_ARGS = 'STOP_AFTER_BUILD_ARGS';

function buildInitHandlerHarness(overrides: Record<string, any> = {}) {
  const noop = () => {};
  const pendingMessages: PendingCliInput[] = overrides.pendingMessages ?? [];
  const sent: any[] = [];
  const recordedStructuredInputs: Array<{ turnId: string | undefined; text: string }> = [];
  const inflightWrites: PendingCliInput[] = [];
  const bridgeMarked: Array<{ prompt: string; turnId: string; dispatchAttempt?: number }> = [];
  const watchedCompletions: any[] = [];

  const scope: Record<string, any> = {
    sessionId: 'sess-init-test',
    lastInitConfig: undefined,
    cliAdapter: { passesInitialPromptViaArgs: false },
    backend: { isReattach: false },
    cliSpawnGeneration: 1,
    webTerminalInputGeneration: 0,
    cliInterruptGeneration: 0,
    codexRpcEngine: undefined,
    deferredFreshRpcTurn: undefined,
    pendingAmbiguousFreshRpcActivation: undefined,
    lastSpawnDeferInitialPrompt: false,
    lastSpawnPersistentReattach: false,
    lastSpawnQueuedInitialPrompt: undefined,
    lastSpawnStructuredArgvPrompt: undefined,
    lastSpawnQueuedInitialPromptLogicalContent: undefined,
    lastSpawnEffectiveInitialPrompt: undefined,
    lastSpawnEffectivePromptCodexAppInput: undefined,
    lastSpawnInitialSkillCatalogFingerprint: undefined,
    lastSpawnArgvDurableInitialPrompt: false,
    lastSpawnArgvDurableInitialPromptSubmission: undefined,
    argvDurableInitialPromptCompletion: undefined,
    deliveredPromptCatalog: undefined,
    deliveredPromptCatalogDirty: false,
    promptCatalogNativeIdentityEpoch: 0,
    promptCatalogWriteIdentities: new WeakMap(),
    inputDeliveryObservedCliSessionId: undefined,
    nativeSessionForkPending: () => false,
    deliveredWikiIndexFingerprint: undefined,
    pluginSkillCatalogWriteSequence: 0,
    deliveredPluginSkillCatalogWriteSequence: 0,
    pluginSkillCatalogWriteSequences: new WeakMap(),
    wikiIndexWriteSequence: 0,
    deliveredWikiIndexWriteSequence: 0,
    pendingItemWikiIndexFingerprints: new WeakMap(),
    pendingItemWikiIndexWriteSequences: new WeakMap(),
    deliveredPluginSkillCatalogFingerprint: undefined,
    deferredPluginSkillCatalog: null,
    deferredPluginSkillCatalogDigest: undefined,
    deferredPluginSkillCatalogFingerprint: undefined,
    pendingInitialSkillCatalogFingerprint: undefined,
    isOrdinaryImTurnId,
    receiveOrdinaryImTurn: vi.fn(() => 'new'),
    acknowledgeTurnInputCommitted: vi.fn(),
    initializeWorkerSessionContract: noop,
    resetFollowUpReplyStateForInit: noop,
    resetFoldBackgroundUpdatesStateForInit: noop,
    configureTraexAutoModel: noop,
    applyCodexInstanceEnv: noop,
    seedInitTurnTerminals: noop,
    initializeFinalOutputHandoff: noop,
    restoreMissingFinalNotices: noop,
    applyInitFinalOutputBackpressure: noop,
    refreshTerminalWriteToken: noop,
    refreshTerminalCardViewToken: noop,
    applySessionOwnerEnv: noop,
    applyOncallTraceDirEnv,
    setDefaultLocale: noop,
    registerPromptOverrideResolver: noop,
    // spawnCliBody 启动时经 sessionStore.getSessionFresh 重读会话行（attention
    // 能力门控用）；harness 的最小 mock 需提供该导出，返回 undefined 时谓词按
    // cfg 上的上下文字段判定。
    sessionStore: { init: vi.fn(), getSessionFresh: vi.fn(() => undefined) },
    sessionLarkTransportEnabled: () => false,
    config: { daemon: { backendType: 'tmux' }, web: { workerHost: '127.0.0.1' } },
    resolveRenderDimensions: () => ({ cols: 160, rows: 50 }),
    log: vi.fn(),
    setCaptureIdentity: noop,
    rememberTurnLinkRefMode: noop,
    reserveActiveTurn: noop,
    markTurnExecutionStart: noop,
    writeCliPidMarker: noop,
    publishSandboxRelayCapability: noop,
    backendSupportsWebTerminal: () => false,
    isWorkflowWorker: () => false,
    startScreenUpdates: noop,
    startStuckDetector: noop,
    orchestrateCodexRpcInit: vi.fn(async () => ({ engaged: false, queuePrompt: false, abortSpawn: false })),
    sandboxEnabled: () => false,
    isCodexFamilyCliId: () => false,
    spawnCli: vi.fn(async () => undefined),
    traexAutoModelRuntimeEligible: () => false,
    publishActiveRuntime: noop,
    prepareCodexNativeTitleGeneration: async () => {},
    codexBridgeFallbackActive: () => false,
    inputDeliveryEvidence: { start: vi.fn(), writeStartedAtMs: () => undefined },
    codexBridgeMarkPendingTurn: vi.fn((prompt: string, turnId: string, dispatchAttempt?: number) => {
      bridgeMarked.push({ prompt, turnId, dispatchAttempt });
      return turnId;
    }),
    codexBridgeQueue: { confirmPendingTurn: vi.fn() },
    codexAppRecoveredDispatches: [],
    takeUnsentInputsFromPredecessor: () => [],
    remoteRunnerRecoveredTurnIdentity: undefined,
    reattachOpenTurnGate: false,
    activeTurnAuthority: new ActiveTurnAuthority(),
    shouldQueueInitialPrompt,
    inputForcesSerialTurn,
    parseScheduledTurnId,
    decideDurableArgvReattachSubmission,
    persistCliSessionId: vi.fn(),
    watchArgvDurableInitialPromptCompletion: vi.fn((entry: any) => watchedCompletions.push(entry)),
    recordStructuredInput: vi.fn((turnId: string | undefined, text: string) => {
      recordedStructuredInputs.push({ turnId, text });
    }),
    inflightInputs: { onWrite: vi.fn((item: PendingCliInput) => inflightWrites.push(item)) },
    coalescePendingScheduledInputs: noop,
    spawnCliReconciledActivationToken: undefined,
    pendingMessages,
    markActiveTurnStarted: vi.fn(),
    deferTurnInputCommitUntilSubmission: () => false,
    initPromptMaterialized: false,
    isPromptReady: false,
    flushPending: vi.fn(),
    send: (m: any) => sent.push(m),
    writeToken: 'wt',
    viewToken: 'vt',
    cardViewToken: 'cvt',
    capturedSpawnCommand: undefined,
    readSendMarkers: () => [],
    currentBotmuxTurnId: undefined,
    currentBotmuxDispatchAttempt: undefined,
    acknowledgeQueuedActivationToken: vi.fn(),
    CliSpawnSupersededError: class CliSpawnSupersededError extends Error {},
    sendFatalWorkerErrorAndExit: vi.fn(async (err: Error) => { throw err; }),
    ...overrides,
  };

  scope.publishDeliveredPromptCatalog = loadWorkerFunction('publishDeliveredPromptCatalog', scope);
  scope.noteDeliveredPromptCatalogDelivery = loadWorkerFunction('noteDeliveredPromptCatalogDelivery', scope);
  scope.bindPromptCatalogWriteIdentity = loadWorkerFunction('bindPromptCatalogWriteIdentity', scope);
  scope.notePluginSkillCatalogWrite = loadWorkerFunction('notePluginSkillCatalogWrite', scope);
  scope.promoteDeliveredPluginSkillCatalog = loadWorkerFunction('promoteDeliveredPluginSkillCatalog', scope);
  const handleInit = loadWorkerMessageHandler('init', scope);
  return {
    scope,
    sent,
    pendingMessages,
    recordedStructuredInputs,
    inflightWrites,
    bridgeMarked,
    watchedCompletions,
    handleInit,
  };
}

async function runRealSpawnBody(opts: {
  initialPrompt: string;
  cliPathOverride?: string;
  promptCodexAppInput?: CodexAppTurnInput;
  turnId?: string;
  willReattachPersistent?: boolean;
  resume?: boolean;
  cliSessionId?: string;
  resumeTargetExists?: boolean;
  deliveredPromptCatalog?: { cliId: 'traex'; cliSessionId: string; skillCatalogFingerprint?: string };
  traceBytedcli?: 'ordinary' | 'trigger';
}) {
  const createdOverrides: Array<string | undefined> = [];
  const buildArgsCalls: Array<{ initialPrompt?: string; path?: string; shellSubprocessEnv?: Record<string, string> }> = [];
  const observedCodexRpcEligibleOverrides: Array<string | undefined> = [];
  const noop = () => {};

  const makeAdapter = (override?: string) => ({
    id: 'traex',
    resolvedBin: override ?? '/opt/traex/current/traex',
    passesInitialPromptViaArgs: false,
    checkResumeTargetExists: () => opts.resumeTargetExists ?? true,
    buildArgs: (ctx: { initialPrompt?: string; env?: NodeJS.ProcessEnv; shellSubprocessEnv?: Record<string, string> }) => {
      buildArgsCalls.push({ initialPrompt: ctx.initialPrompt, path: ctx.env?.PATH, shellSubprocessEnv: ctx.shellSubprocessEnv });
      throw new Error(STOP_AFTER_BUILD_ARGS);
    },
  });

  const initMsg: any = {
    type: 'init',
    sessionId: 'sess-traex-snap-1',
    chatId: 'oc_chat',
    rootMessageId: 'om_root_1',
    turnId: opts.turnId ?? 'om_turn_1',
    workingDir: '/tmp/repo',
    cliId: 'traex',
    backendType: 'tmux',
    prompt: opts.initialPrompt,
    ...(opts.cliPathOverride !== undefined ? { cliPathOverride: opts.cliPathOverride } : {}),
    ...(opts.promptCodexAppInput ? { promptCodexAppInput: opts.promptCodexAppInput } : {}),
    resume: opts.resume ?? false,
    ...(opts.cliSessionId ? { cliSessionId: opts.cliSessionId } : {}),
    ...(opts.deliveredPromptCatalog ? { deliveredPromptCatalog: opts.deliveredPromptCatalog } : {}),
    larkAppId: 'app-traex',
    larkAppSecret: '',
    ...(opts.traceBytedcli ? {
      oncallTraceBytedcli: true, oncallTraceDir: '/fixture/trace',
      ...(opts.traceBytedcli === 'trigger' ? { triggerEnv: { PATH: '/fixture/bytedcli:/usr/bin' } } : {}),
    } : {}),
  };

  const h = buildInitHandlerHarness({
    sessionId: initMsg.sessionId,
    cliAdapter: null,
    backend: null,
    cliSpawnGeneration: 0,
    cliLifetimeNonce: 0,
    effectiveBackendType: 'tmux',
    remoteWsUrl: undefined,
    remoteThreadId: undefined,
    codexRpcEngine: null,
    traexInstallAtSpawn: undefined,
    traexAutoModelController: null,
    traexQuestionBridge: { reset: noop },
    closeRequested: false,
    promptReadyEdges: 0,
    promptReadyEdgesAtFreshCliStart: -1,
    consecutiveInWorkerRestarts: 0,
    codexAutoUpgrade: undefined,
    codexRunnerFreshness: 'fresh',
    persistCodexRunnerBuildOnReady: false,
    activeRestartAttemptId: undefined,
    hasRunStartupCommands: false,
    startupCommandCursor: 0,
    startupCommandsInProgress: false,
    bareShellLaunchBlocked: false,
    bareShellChecked: false,
    bareShellCheckInProgress: false,
    hookReviewInputHold: false,
    hookReviewInputHoldRevision: 0,
    hookReviewInputHoldNotified: false,
    hookReviewInputHoldSnapshot: '',
    lastSpawnEffectiveResume: false,
    lastSpawnEffectiveCliSessionId: undefined,
    inputDeliveryObservedCliSessionId: undefined,
    lastSpawnEffectiveAdapterSessionId: undefined,
    lastSpawnOuterBwrapActive: false,
    lastSpawnLinuxBwrap: false,
    spawnArgvNeedsWorkingSeed: false,
    spawnArgvInitialPromptBusy: false,
    spawnArgvTurnStartEvidenceSeen: false,
    spawnArgvTurnStartBusyScanTail: '',
    spawnArgvTurnStartEvidenceDeadlineMs: 0,
    SPAWN_ARGV_TURN_START_EVIDENCE_GRACE_MS: 5_000,
    spawnArgvSubmissionEvidence: undefined,
    kiroSessionIdCaptureArmed: false,
    kiroSessionIdCaptureBuffer: '',
    piInstallChangeReported: false,
    piInstallChangeScanTail: '',
    piInitialPromptReadonlyRoots: [],
    piInitialPromptCleanupPaths: [],
    piInitialPromptCleanupDirs: [],
    piInitialPromptAdditionalArgs: [],
    piInitialPromptEnv: {},
    ompRetiredTranscriptPaths: new Set(),
    ebsdRetiredTranscriptPaths: new Set(),
    inflightInputs: { takeCarryOver: () => [], takeStartedCarryOver: () => [], onWrite: vi.fn() },
    dirname,
    join,
    homedir,
    tmpdir,
    userInfo: () => ({ homedir: homedir() }),
    isolationPanePolicyDigest,
    isAbsolute,
    fileURLToPath,
    existsSync: () => true,
    mkdirSync: noop,
    botHomePath: () => '/tmp/bot-home',
    lstatSync: () => { throw new Error('absent'); },
    config: { session: { dataDir: '/tmp/bmx-test-data' }, daemon: { backendType: 'tmux' }, bypassCodexHookTrust: true, hideCodexRateLimitModelNudge: false },
    resetAntigravityNativeQuotaLog: noop,
    cancelAntigravityFoldedReconcilePending: noop,
    followBotTraeHome: noop,
    protectedHttpEgressCliSupportError: () => undefined,
    protectedMcpRedactedEnvKeys: () => [],
    networkPolicySupportError: () => undefined,
    networkProxyLaunchError: async () => undefined,
    resetCodexModelMigrationState: noop,
    backgroundTaskTracker: { reset: noop },
    ensureSessionTempDir: () => tmpdir(),
    pinSessionMcpGatewaySocketRoot: noop,
    applySessionTempEnv: noop,
    submitFailureChains: new Map(),
    inputDeliveryEvidence: { start: vi.fn(), reset: noop, clear: noop },
    queuedActivationReceipts: new Map(),
    forceClearSessionRenameInFlight: noop,
    shouldEnableProgramStatus: () => false,
    retiredTurnIds: new Set(),
    deviceCredentialIsolationMarkerPath: () => '/tmp/fenced-marker',
    DEVICE_AUTHORITY_DIRECTORY: 'device',
    DEVICE_CREDENTIAL_FILE: 'credential',
    protectedMcpHomePaths: () => [],
    credentialIsolationRequired: () => false,
    validateCliLaunchModeConfig: noop,
    resolveEffectiveCliId: (id: string) => id,
    createCliAdapterSync: (_id: string, override?: string) => {
      createdOverrides.push(override);
      return makeAdapter(override);
    },
    createAdapterAfterMissingCliWait: async (_in: unknown, adapter: unknown) => ({ adapter, waited: false }),
    shouldFenceTraexStartupInput: () => false,
    pluginCardActionCapabilitiesEnv: () => '{"schemaVersion":1,"plugins":[]}',
    backendCliCompatibilityError: () => undefined,
    preferredManagedTmuxSocket: () => undefined,
    decideBackendGate: () => ({ action: 'proceed' }),
    localSandboxApplies: () => true,
    resolveLocalSandboxMode: () => 'off',
    resolveSpawnNetworkShape: () => ({ mode: 'host', loopbackShared: opts.traceBytedcli !== undefined }),
    autoWorktreeFallbackSandboxError: () => undefined,
    backendSandboxCompatibilityError: () => undefined,
    evaluateCredentialOnlyIsolationGate: () => ({ required: false, mode: 'none' }),
    requestedSandboxTreeFlavour: () => 'none',
    readSessionMcpRuntimeManifest: () => null,
    herdrConfigForSession: () => undefined,
    persistentReattachBias: () => false,
    selectSessionBackend: () => ({
      backend: { spawn: vi.fn(), getChildPid: () => undefined },
      isReattach: opts.willReattachPersistent === true,
      persistentSessionName: undefined,
      persistentBackendTarget: undefined,
    }),
    credentialSourceForcesBotHome: () => false,
    shouldRedirectCliData: () => false,
    planCredentialSource: () => ({ kind: 'none' }),
    writeCredentialSourceStamp: noop,
    isolationPaneMarkerPath: () => '/tmp/pane-marker',
    policyOffTombstonePath: () => '/tmp/tombstone',
    sessionLarkTransportEnabled: () => true,
    // spawnCliBody 启动时调用 attention 能力谓词（PR #4158 接线）；注入真实
    // 纯函数，其依赖的 sessionStore mock 已在默认 scope 提供 getSessionFresh。
    attentionSendSupported,
    // master #4103 在 spawnCliBody 新增的 atomcode scratch 预检依赖；TraeX
    // 用例的 cliId 下该纯函数返回 false，注入真实实现以保持抽取执行完整。
    shouldSkipScratchResumeProbe,
    hostEntryExistsNoFollow: () => false,
    readIsolationOriginChannelId: undefined,
    shouldColdStartCodexAppReattach: () => false,
    isRemoteBackendType: () => false,
    resolveCommandEntry: (entry: string) => entry,
    botInjectedEnv: (env: Record<string, string> = {}) => opts.traceBytedcli ? env : {},
    readProcessStartIdentity: () => undefined,
    isTraexProcess: () => false,
    resolveInstallIdentity: () => undefined,
    prepareCodexAppControlGeneration: async () => {},
    decideCodexRunnerFreshness: () => ({ state: 'fresh', reason: 'fresh', persistOnReady: false }),
    preTrustCliWorkspace: async () => {},
    shouldRunStartupCommandsOnSpawn,
    resetFirstWriteLiveness: noop,
    clearStartupCommandAckHold: noop,
    cancelHookReviewReleaseProbe: noop,
    inputDeliveryObservedSessionIdAtSpawn: () => undefined,
    applyTraexStartupLaunchMode: noop,
    preflightTraexAutoModelBeforeSpawn: async () => {},
    resumeFallbackNotice,
    isTtadkWrapper: () => false,
    shouldPrepareInitialPromptArg: ({ hasPrompt }: { hasPrompt: boolean }) => hasPrompt,
    shouldDeferScheduledInitialPrompt,
    shouldDeferInitialPromptForStartup,
    spawnHasStartupWork,
    shouldDeferArgsBakedDurablePrompt,
    shouldDeferInitialPromptForReattach,
    shouldDeferInitialPromptForArgLimit,
    resolveInitialPromptDelivery,
    shouldTrackArgvBakedFirstPrompt,
    shouldArmSpawnArgvInitialPromptBusy,
    stopSpawnArgvTurnStartFailOpen: noop,
    armPendingArgvTurnExecutionStart: noop,
    hiddenRunSubmissionEvidence: () => undefined,
    usesLarkToolBinding: () => false,
    cleanupLarkToolBinding: noop,
    resolveCliExtraArgs: () => [],
    codexAppResumeRestoresReasoningEffort: () => false,
    isCodexFamilyCliId: () => false,
    isMessageListenerTaskAnchor: () => false,
    capabilityOn: () => false,
    shouldSkipScratchResumeProbe,
    nativeSubagentRuntimeHookCommand: () => undefined,
    FROZEN_NETWORK_POLICY_HINT: '',
    resolvePluginGenerationBot: () => ({ larkAppId: 'app-traex' }),
    readGlobalConfig: () => ({}),
    codexRpcEligible: (cfg: any) => {
      observedCodexRpcEligibleOverrides.push(cfg.cliPathOverride);
      return false;
    },
    withCodexAppContext,
    prepareCliPluginGeneration: vi.fn((genOpts: { prompt: string; replacesPriorGeneration?: boolean; previousSkillCatalogFingerprint?: string }) => {
      const hasPrompt = genOpts.prompt.trim().length > 0;
      const unchanged = genOpts.replacesPriorGeneration === true
        && genOpts.previousSkillCatalogFingerprint === 'fp-traex-1';
      return {
        pluginManifest: { pluginIds: ['demo-plugin'] },
        prompt: hasPrompt && !unchanged ? `${genOpts.prompt}\n\n${SKILL_CATALOG}` : genOpts.prompt,
        skillCatalog: unchanged ? undefined : SKILL_CATALOG,
        skillCatalogDigest: 'digest-1',
        skillCatalogFingerprint: 'fp-traex-1',
        ...(!hasPrompt && !unchanged ? { deferredSkillCatalog: SKILL_CATALOG } : {}),
        diagnostics: [],
      };
    }),
    delimiter,
    applyOncallBytedcliTraceBinEnv,
    sessionBytedcliTracePath: (_cfg: unknown, env: NodeJS.ProcessEnv) => '/fixture/trace:' + env.PATH,
  });

  h.scope.applySpawnOncallBytedcliTracePath = loadWorkerFunction('applySpawnOncallBytedcliTracePath', h.scope);
  h.scope.preRefreshPluginPrompts = new WeakMap();
  h.scope.deliveredPromptCatalog = undefined;
  h.scope.deliveredPromptCatalogDirty = false;
  const sharedSpawnBody = loadWorkerFunction<(cfg: any, spawnOpts?: any) => Promise<any>>('spawnCliBody', h.scope);
  const sharedRefresh = loadWorkerFunction<(cfg: any, adapter: any, preserve?: boolean) => void>('refreshCliPluginGeneration', h.scope);
  h.scope.refreshCliPluginGeneration = sharedRefresh;
  h.scope.refreshCliPluginGenerationAfterFreshFallback = loadWorkerFunction(
    'refreshCliPluginGenerationAfterFreshFallback', h.scope,
  );
  h.scope.prepareCliPluginGenerationAndGateway = async (cfg: any, adapter: any, preserve?: boolean) => {
    sharedRefresh(cfg, adapter, preserve);
    return null;
  };
  h.scope.spawnCli = async (cfg: any, spawnOpts: any) => {
    try {
      return await sharedSpawnBody(cfg, spawnOpts);
    } catch (err: any) {
      if (err?.message === STOP_AFTER_BUILD_ARGS) {
        return {
          effectiveInitialPrompt: h.scope.lastSpawnEffectiveInitialPrompt,
          effectivePromptCodexAppInput: h.scope.lastSpawnEffectivePromptCodexAppInput,
          effectiveInitialSkillCatalogFingerprint: h.scope.lastSpawnInitialSkillCatalogFingerprint,
        };
      }
      throw err;
    }
  };

  await h.handleInit(initMsg);
  return {
    initMsg,
    ...h,
    createdOverrides,
    buildArgsCalls,
    observedCodexRpcEligibleOverrides,
  };
}

it('injects the trace locator before buildArgs serializes tool-shell env', async () => {
  const result = await runRealSpawnBody({ initialPrompt: 'trace this turn', traceBytedcli: 'trigger' });
  expect(result.buildArgsCalls).toHaveLength(1);
  expect(result.buildArgsCalls[0]!.shellSubprocessEnv?.[ONCALL_BYTEDCLI_TRACE_BIN_ENV]).toBe('/fixture/trace');
});

it('keeps the real base PATH when neither bot nor trigger overrides PATH', async () => {
  const result = await runRealSpawnBody({ initialPrompt: 'trace ordinary turn', traceBytedcli: 'ordinary' });
  expect(result.buildArgsCalls).toHaveLength(1);
  const path = result.buildArgsCalls[0]!.path;
  expect(path).toBeDefined();
  expect(path).not.toBe('/fixture/trace:');
  expect(path!.startsWith('/fixture/trace:')).toBe(true);
  expect(path!.split(delimiter)).toContain('/usr/bin');
});

describe('pure initial prompt delivery helpers', () => {
  it('routes non-argv adapters directly to queuedContent even when defer is false', () => {
    expect(resolveInitialPromptDelivery({
      originalPrompt: `hello\n\n${SKILL_CATALOG}`,
      defer: false,
      passesInitialPromptViaArgs: false,
    })).toEqual({
      queuedContent: `hello\n\n${SKILL_CATALOG}`,
    });
  });

  it('keeps argv adapters single-delivery on argv when not deferred, and queued when deferred', () => {
    expect(resolveInitialPromptDelivery({
      originalPrompt: `hello\n\n${SKILL_CATALOG}`,
      preparedArg: '@/tmp/prompt.md',
      preparedDeferredContent: '/pi-initial-prompt',
      defer: false,
      passesInitialPromptViaArgs: true,
    })).toEqual({
      argvPrompt: '@/tmp/prompt.md',
    });

    expect(resolveInitialPromptDelivery({
      originalPrompt: `hello\n\n${SKILL_CATALOG}`,
      preparedArg: '@/tmp/prompt.md',
      preparedDeferredContent: '/pi-initial-prompt',
      defer: true,
      passesInitialPromptViaArgs: true,
    })).toEqual({
      queuedContent: '/pi-initial-prompt',
      logicalContent: `hello\n\n${SKILL_CATALOG}`,
    });

    expect(resolveInitialPromptDelivery({
      originalPrompt: `hello\n\n${SKILL_CATALOG}`,
      preparedArg: '@/tmp/prompt.md',
      preparedDeferredContent: '/pi-initial-prompt',
      defer: true,
      willReattachPersistent: true,
      passesInitialPromptViaArgs: true,
    })).toEqual({
      queuedContent: `hello\n\n${SKILL_CATALOG}`,
    });

    expect(resolveInitialPromptDelivery({
      originalPrompt: '',
      defer: false,
      passesInitialPromptViaArgs: false,
    })).toEqual({});
  });

  it('prefers explicit spawnResult (including cleared empty prompt) over stale init fallback', () => {
    expect(resolveInitEffectivePrompt({
      spawnResult: {
        effectiveInitialPrompt: '',
        effectivePromptCodexAppInput: undefined,
        effectiveInitialSkillCatalogFingerprint: undefined,
      },
      fallbackPrompt: 'stale original prompt',
      fallbackPromptCodexAppInput: { text: 'stale' },
      fallbackPendingSkillCatalogFingerprint: 'stale-fp',
    })).toEqual({
      effectiveInitialPrompt: '',
      effectivePromptCodexAppInput: undefined,
      effectiveInitialSkillCatalogFingerprint: undefined,
    });

    expect(resolveInitEffectivePrompt({
      spawnResult: undefined,
      lastSpawnEffectiveInitialPrompt: `enhanced\n\n${SKILL_CATALOG}`,
      lastSpawnEffectivePromptCodexAppInput: { text: 'enhanced' },
      lastSpawnInitialSkillCatalogFingerprint: 'fp-1',
      fallbackPrompt: 'raw',
    })).toEqual({
      effectiveInitialPrompt: `enhanced\n\n${SKILL_CATALOG}`,
      effectivePromptCodexAppInput: { text: 'enhanced' },
      effectiveInitialSkillCatalogFingerprint: 'fp-1',
    });
  });
});

describe('TraeX direct PTY initial prompt', () => {
  it('delivers <botmux_skills> on the opening PTY turn without changing the configured executable', async () => {
    const configuredPath = '/opt/traex/current/traex';
    const result = await runRealSpawnBody({
      initialPrompt: '请帮我排查线上问题',
      cliPathOverride: configuredPath,
      promptCodexAppInput: { text: '请帮我排查线上问题' },
    });

    expect(result.createdOverrides.at(-1)).toBe(configuredPath);
    expect(result.initMsg.cliPathOverride).toBe(configuredPath);
    expect(result.scope.lastInitConfig.cliPathOverride).toBe(configuredPath);
    expect(result.observedCodexRpcEligibleOverrides).toContain(configuredPath);
    expect(result.buildArgsCalls).toMatchObject([{ initialPrompt: undefined }]);
    expect(result.pendingMessages).toHaveLength(1);
    expect(result.pendingMessages[0].content).toBe(`请帮我排查线上问题

${SKILL_CATALOG}`);
    expect(result.pendingMessages[0].codexAppInput?.additionalContext?.botmux_plugin_skills).toEqual({
      kind: 'application',
      value: SKILL_CATALOG,
    });
    expect(result.pendingMessages[0].skillCatalogFingerprint).toBe('fp-traex-1');
    expect(result.scope.deliveredPluginSkillCatalogFingerprint).toBeUndefined();
  });

  it('keeps scheduled TraeX direct opening turn queued once with <botmux_skills> and serial flag', async () => {
    const scheduledTurnId = 'schedule:abcdef12:00000000-0000-4000-8000-000000000001';
    const result = await runRealSpawnBody({
      initialPrompt: '每日巡检任务',
      cliPathOverride: '/opt/traex/current/traex',
      turnId: scheduledTurnId,
    });

    expect(result.scope.lastSpawnDeferInitialPrompt).toBe(true);
    expect(result.buildArgsCalls).toMatchObject([{ initialPrompt: undefined }]);
    expect(result.pendingMessages).toHaveLength(1);
    expect(result.pendingMessages[0]).toMatchObject({
      content: `每日巡检任务\n\n${SKILL_CATALOG}`,
      turnId: scheduledTurnId,
      queueAfterActiveTurn: true,
      skillCatalogFingerprint: 'fp-traex-1',
    });
  });

  it('keeps empty prompt cold start empty and defers <botmux_skills> until the first real turn', async () => {
    const result = await runRealSpawnBody({
      initialPrompt: '',
      cliPathOverride: '/opt/traex/current/traex',
    });

    expect(result.pendingMessages).toEqual([]);
    expect(result.scope.deferredPluginSkillCatalog).toBe(SKILL_CATALOG);
    expect(result.scope.deferredPluginSkillCatalogFingerprint).toBe('fp-traex-1');
    expect(result.scope.deliveredPluginSkillCatalogFingerprint).toBeUndefined();
    expect(result.buildArgsCalls).toMatchObject([{ initialPrompt: undefined }]);
  });

  it('restores fresh catalog injection when a matching persisted fingerprint targets a missing resume transcript', async () => {
    const result = await runRealSpawnBody({
      initialPrompt: '[BOTMUX_CONTINUE]\n继续原任务',
      resume: true,
      cliSessionId: 'native-missing',
      resumeTargetExists: false,
      deliveredPromptCatalog: {
        cliId: 'traex', cliSessionId: 'native-missing', skillCatalogFingerprint: 'fp-traex-1',
      },
    });

    expect(result.scope.lastSpawnEffectiveResume).toBe(false);
    expect(result.scope.prepareCliPluginGeneration).toHaveBeenCalledTimes(2);
    expect(result.scope.prepareCliPluginGeneration).toHaveBeenLastCalledWith(expect.objectContaining({
      prompt: '[BOTMUX_CONTINUE]\n继续原任务',
      replacesPriorGeneration: false,
      previousSkillCatalogFingerprint: undefined,
    }));
    expect(result.pendingMessages).toHaveLength(1);
    expect(result.pendingMessages[0].content).toBe(`[BOTMUX_CONTINUE]\n继续原任务\n\n${SKILL_CATALOG}`);
    expect(result.pendingMessages[0].skillCatalogFingerprint).toBe('fp-traex-1');
    expect(result.initMsg.cliSessionId).toBeUndefined();
    expect(result.scope.lastInitConfig.cliSessionId).toBeUndefined();
  });

  it('keeps persistent reattach skipping plugin generation and preserving original opening prompt', async () => {
    const result = await runRealSpawnBody({
      initialPrompt: 'reattach waking turn',
      cliPathOverride: '/opt/traex/current/traex',
      willReattachPersistent: true,
    });

    expect(result.scope.prepareCliPluginGeneration).not.toHaveBeenCalled();
    expect(result.pendingMessages).toHaveLength(1);
    expect(result.pendingMessages[0].content).toBe('reattach waking turn');
    expect(result.pendingMessages[0].skillCatalogFingerprint).toBeUndefined();
  });
});

describe('init handler downstream consistency and non-regression', () => {
  function argvProofHarness(confirm: (baseline: number, content: string) => Promise<any>) {
    const h = buildInitHandlerHarness({
      cliAdapter: {
        passesInitialPromptViaArgs: true,
        durableInitialPromptViaArgs: true,
        confirmInitialPromptArgSubmission: vi.fn(confirm),
      },
      codexBridgeFallbackActive: () => true,
      lastSpawnDeferInitialPrompt: false,
      lastSpawnQueuedInitialPrompt: undefined,
      lastSpawnStructuredArgvPrompt: 'argv proof opening',
      lastSpawnArgvDurableInitialPrompt: true,
      lastSpawnArgvDurableInitialPromptSubmission: { baseline: 17, content: 'argv proof opening' },
      workerSessionEventScope: undefined,
      cliRestartInProgress: false,
      t: (key: string) => key,
      codexBridgeNotifyCliSessionId: vi.fn(),
      spawnCli: vi.fn(async () => ({
        effectiveInitialPrompt: 'argv proof opening',
        effectivePromptCodexAppInput: undefined,
        effectiveInitialSkillCatalogFingerprint: 'fp-argv-proven',
        effectiveInitialWikiIndexFingerprint: 'wiki-argv-proven',
      })),
    });
    h.scope.publishCliSessionIdToDaemon = publishCliSessionIdToDaemon;
    h.scope.persistCliSessionId = loadWorkerFunction('persistCliSessionId', h.scope);
    return h;
  }

  function argvProofMessage(): any {
    return {
      type: 'init', sessionId: 'sess-argv-proof', chatId: 'oc_chat', rootMessageId: 'om_argv_proof',
      turnId: 'om_argv_proof', dispatchAttempt: 1, workingDir: '/tmp/repo', cliId: 'opencode', backendType: 'tmux',
      prompt: 'argv proof opening', resume: false, larkAppId: 'app-argv', larkAppSecret: '',
    };
  }

  it('keeps argv spawn fingerprints process-local until exact native submission evidence exists', async () => {
    const h = buildInitHandlerHarness({
      cliAdapter: { passesInitialPromptViaArgs: true },
      codexBridgeFallbackActive: () => true,
      lastSpawnDeferInitialPrompt: false,
      lastSpawnQueuedInitialPrompt: undefined,
      lastSpawnStructuredArgvPrompt: 'resume with changed catalog',
      spawnCli: vi.fn(async () => ({
        effectiveInitialPrompt: 'resume with changed catalog',
        effectivePromptCodexAppInput: undefined,
        effectiveInitialSkillCatalogFingerprint: 'fp-argv-resume-changed',
      })),
    });
    h.scope.deliveredPromptCatalog = undefined;
    h.scope.deliveredPromptCatalogDirty = false;
    h.scope.nativeSessionForkPending = () => false;
    h.scope.publishDeliveredPromptCatalog = loadWorkerFunction('publishDeliveredPromptCatalog', h.scope);
    h.scope.noteDeliveredPromptCatalogDelivery = loadWorkerFunction('noteDeliveredPromptCatalogDelivery', h.scope);
    await h.handleInit({
      type: 'init', sessionId: 'sess-grok-argv-resume', chatId: 'oc_chat', rootMessageId: 'om_argv_resume',
      turnId: 'om_argv_resume', workingDir: '/tmp/repo', cliId: 'grok', backendType: 'tmux',
      prompt: 'resume with changed catalog', resume: true, cliSessionId: 'native-resume-known',
      larkAppId: 'app-grok', larkAppSecret: '',
    });
    expect(h.sent.filter(message => message.type === 'delivered_prompt_catalog')).toEqual([]);
    expect(h.scope.deliveredPluginSkillCatalogFingerprint).toBe('fp-argv-resume-changed');
  });

  it('publishes argv Skill and Wiki fingerprints only after an exact immediate native proof', async () => {
    let resolveProof!: (value: { submitted: true; cliSessionId: string }) => void;
    const proof = new Promise<{ submitted: true; cliSessionId: string }>(resolve => { resolveProof = resolve; });
    let proofStarted!: () => void;
    const started = new Promise<void>(resolve => { proofStarted = resolve; });
    const h = argvProofHarness(() => { proofStarted(); return proof; });
    const pending = h.handleInit(argvProofMessage());
    await started;
    expect(h.sent.filter(message => message.type === 'delivered_prompt_catalog')).toEqual([]);
    expect(h.inflightWrites[0]).toMatchObject({ skillCatalogFingerprint: 'fp-argv-proven' });

    resolveProof({ submitted: true, cliSessionId: 'native-argv-proven' });
    await pending;
    expect(h.sent.filter(message => message.type === 'delivered_prompt_catalog')).toEqual([{
      type: 'delivered_prompt_catalog', cliId: 'opencode', cliSessionId: 'native-argv-proven',
      skillCatalogFingerprint: 'fp-argv-proven', wikiIndexFingerprint: 'wiki-argv-proven',
    }]);
    expect(h.sent.filter(message => message.type === 'cli_session_id')).toEqual([
      expect.objectContaining({ cliSessionId: 'native-argv-proven' }),
    ]);
  });

  it('publishes an argv catalog only when a deferred receipt becomes authoritative', async () => {
    const h = argvProofHarness(async () => ({ submitted: false, recheck: () => false }));
    let confirmed: ((cliSessionId?: string) => void) | undefined;
    h.scope.scheduleSubmitFailureNotify = vi.fn((...args: any[]) => {
      confirmed = args[9];
      return undefined;
    });
    await h.handleInit(argvProofMessage());
    expect(h.sent.filter(message => message.type === 'delivered_prompt_catalog')).toEqual([]);
    expect(confirmed).toBeDefined();

    confirmed!('native-argv-deferred');
    expect(h.sent.filter(message => message.type === 'delivered_prompt_catalog')).toEqual([
      expect.objectContaining({
        cliSessionId: 'native-argv-deferred', skillCatalogFingerprint: 'fp-argv-proven',
        wikiIndexFingerprint: 'wiki-argv-proven',
      }),
    ]);
  });

  it('drops an argv proof that resolves after its CLI generation was replaced', async () => {
    let resolveProof!: (value: { submitted: true; cliSessionId: string }) => void;
    const proof = new Promise<{ submitted: true; cliSessionId: string }>(resolve => { resolveProof = resolve; });
    let proofStarted!: () => void;
    const started = new Promise<void>(resolve => { proofStarted = resolve; });
    const h = argvProofHarness(() => { proofStarted(); return proof; });
    const pending = h.handleInit(argvProofMessage());
    await started;
    h.scope.cliSpawnGeneration++;
    resolveProof({ submitted: true, cliSessionId: 'native-argv-stale' });
    await pending;
    expect(h.sent.filter(message => message.type === 'delivered_prompt_catalog')).toEqual([]);
    expect(h.sent.filter(message => message.type === 'cli_session_id')).toEqual([]);
  });

  it('fences an immediate argv proof across a native /clear before persisting any old identity', async () => {
    let resolveProof!: (value: { submitted: true; cliSessionId: string }) => void;
    const proof = new Promise<{ submitted: true; cliSessionId: string }>(resolve => { resolveProof = resolve; });
    let proofStarted!: () => void;
    const started = new Promise<void>(resolve => { proofStarted = resolve; });
    const h = argvProofHarness(() => { proofStarted(); return proof; });
    const pending = h.handleInit(argvProofMessage());
    await started;
    h.scope.persistCliSessionId('native-after-clear');
    resolveProof({ submitted: true, cliSessionId: 'native-abandoned-by-clear' });
    await pending;

    expect(h.sent.filter(message => message.type === 'cli_session_id')
      .map(message => message.cliSessionId)).toEqual(['native-after-clear']);
    expect(h.sent.filter(message => message.type === 'delivered_prompt_catalog')).toEqual([]);
  });

  it('fences a deferred argv proof across a native /clear before persisting any old identity', async () => {
    const h = argvProofHarness(async () => ({ submitted: false, recheck: () => false }));
    let confirmed: ((cliSessionId?: string) => void) | undefined;
    h.scope.scheduleSubmitFailureNotify = vi.fn((...args: any[]) => {
      confirmed = args[9];
      return undefined;
    });
    await h.handleInit(argvProofMessage());
    expect(confirmed).toBeDefined();
    h.scope.persistCliSessionId('native-after-clear');
    confirmed!('native-abandoned-by-clear');

    expect(h.sent.filter(message => message.type === 'cli_session_id')
      .map(message => message.cliSessionId)).toEqual(['native-after-clear']);
    expect(h.sent.filter(message => message.type === 'delivered_prompt_catalog')).toEqual([]);
  });

  it('submits argv-baked adapter prompt once without double-queueing and threads enhanced prompt to bridge, structured input, and inflight replay', async () => {
    const rawPrompt = 'investigate prod alert';
    const enhancedPrompt = `${rawPrompt}\n\n${SKILL_CATALOG}`;
    const h = buildInitHandlerHarness({
      cliAdapter: { passesInitialPromptViaArgs: true },
      codexBridgeFallbackActive: () => true,
      lastSpawnDeferInitialPrompt: false,
      lastSpawnQueuedInitialPrompt: undefined,
      lastSpawnStructuredArgvPrompt: '@/tmp/pi-prompt.md',
      // Deliberately return enhanced prompt WITHOUT mutating msg.prompt
      spawnCli: vi.fn(async () => ({
        effectiveInitialPrompt: enhancedPrompt,
        effectivePromptCodexAppInput: undefined,
        effectiveInitialSkillCatalogFingerprint: 'fp-argv-1',
      })),
    });

    const msg: any = {
      type: 'init',
      sessionId: 'sess-pi-argv',
      chatId: 'oc_chat',
      rootMessageId: 'om_argv_1',
      turnId: 'om_argv_1',
      workingDir: '/tmp/repo',
      cliId: 'pi',
      backendType: 'tmux',
      prompt: rawPrompt,
      resume: false,
      larkAppId: 'app-pi',
      larkAppSecret: '',
    };
    await h.handleInit(msg);

    // Argv prompt MUST NOT be double-queued
    expect(h.pendingMessages).toEqual([]);
    // Raw msg was not mutated, yet every downstream consumer got the enhanced prompt
    expect(msg.prompt).toBe(rawPrompt);
    expect(h.bridgeMarked).toEqual([
      { prompt: enhancedPrompt, turnId: 'om_argv_1', dispatchAttempt: undefined },
    ]);
    expect(h.recordedStructuredInputs).toEqual([
      { turnId: 'om_argv_1', text: '@/tmp/pi-prompt.md' },
    ]);
    expect(h.inflightWrites).toHaveLength(1);
    expect(h.inflightWrites[0].content).toBe(enhancedPrompt);
    expect(h.scope.deliveredPluginSkillCatalogFingerprint).toBe('fp-argv-1');
  });

  it('threads enhanced prompt and codexAppInput into queued PendingCliInput even without in-place msg mutation', async () => {
    const rawPrompt = 'run diagnostics';
    const enhancedPrompt = `${rawPrompt}\n\n${SKILL_CATALOG}`;
    const rawAppInput: CodexAppTurnInput = { text: rawPrompt };
    const enhancedAppInput = withCodexAppContext(rawAppInput, 'botmux_plugin_skills', SKILL_CATALOG, 'application');
    const h = buildInitHandlerHarness({
      cliAdapter: { passesInitialPromptViaArgs: false },
      lastSpawnQueuedInitialPrompt: undefined,
      spawnCli: vi.fn(async () => ({
        effectiveInitialPrompt: enhancedPrompt,
        effectivePromptCodexAppInput: enhancedAppInput,
        effectiveInitialSkillCatalogFingerprint: 'fp-queued-1',
      })),
    });

    const msg: any = {
      type: 'init',
      sessionId: 'sess-queued-1',
      chatId: 'oc_chat',
      rootMessageId: 'om_q_1',
      turnId: 'om_q_1',
      workingDir: '/tmp/repo',
      cliId: 'traex',
      backendType: 'tmux',
      prompt: rawPrompt,
      promptCodexAppInput: rawAppInput,
      resume: false,
      larkAppId: 'app-traex',
      larkAppSecret: '',
    };
    await h.handleInit(msg);

    expect(msg.prompt).toBe(rawPrompt);
    expect(h.pendingMessages).toHaveLength(1);
    expect(h.pendingMessages[0].content).toBe(enhancedPrompt);
    expect(h.pendingMessages[0].codexAppInput).toEqual(enhancedAppInput);
    expect(h.pendingMessages[0].skillCatalogFingerprint).toBe('fp-queued-1');
    expect(h.scope.deliveredPluginSkillCatalogFingerprint).toBeUndefined();
  });

  it('queues deferred argv prompt (scheduled / startup) once with logicalContent carrying enhanced prompt', async () => {
    const rawPrompt = 'long scheduled ask';
    const enhancedPrompt = `${rawPrompt}\n\n${SKILL_CATALOG}`;
    const scheduledTurnId = 'schedule:abcdef12:00000000-0000-4000-8000-000000000002';
    const h = buildInitHandlerHarness({
      cliAdapter: { passesInitialPromptViaArgs: true },
      codexBridgeFallbackActive: () => true,
      lastSpawnDeferInitialPrompt: true,
      lastSpawnQueuedInitialPrompt: '/pi-initial-prompt',
      lastSpawnQueuedInitialPromptLogicalContent: enhancedPrompt,
      spawnCli: vi.fn(async () => ({
        effectiveInitialPrompt: enhancedPrompt,
        effectivePromptCodexAppInput: undefined,
        effectiveInitialSkillCatalogFingerprint: 'fp-sched-1',
      })),
    });

    await h.handleInit({
      type: 'init',
      sessionId: 'sess-pi-sched',
      chatId: 'oc_chat',
      rootMessageId: scheduledTurnId,
      turnId: scheduledTurnId,
      workingDir: '/tmp/repo',
      cliId: 'pi',
      backendType: 'tmux',
      prompt: rawPrompt,
      resume: false,
      larkAppId: 'app-pi',
      larkAppSecret: '',
    });

    // Deferred: bridge mark waits for flushPending; queued once with short command + enhanced logicalContent
    expect(h.bridgeMarked).toEqual([]);
    expect(h.inflightWrites).toEqual([]);
    expect(h.pendingMessages).toHaveLength(1);
    expect(h.pendingMessages[0]).toMatchObject({
      content: '/pi-initial-prompt',
      logicalContent: enhancedPrompt,
      queueAfterActiveTurn: true,
      skillCatalogFingerprint: 'fp-sched-1',
    });
  });

  it('uses effectiveInitialPrompt consistently on durable argv persistent reattach probe and completion watcher', async () => {
    const rawPrompt = 'durable prompt';
    const enhancedPrompt = `durable prompt for sess-reattach-1\n\n${SKILL_CATALOG}`;
    const findInitialPromptArgSubmission = vi.fn(() => ({
      submitted: true,
      cliSessionId: 'native-reattach-1',
    }));
    const isInitialPromptComplete = vi.fn(() => false);
    const h = buildInitHandlerHarness({
      sessionId: 'sess-reattach-1',
      lastSpawnPersistentReattach: true,
      lastSpawnDeferInitialPrompt: true,
      cliAdapter: {
        passesInitialPromptViaArgs: true,
        durableInitialPromptViaArgs: true,
        findInitialPromptArgSubmission,
        isInitialPromptComplete,
        buildResumeCommand: () => 'opencode -s native-reattach-1',
      },
      spawnCli: vi.fn(async () => ({
        effectiveInitialPrompt: enhancedPrompt,
        effectivePromptCodexAppInput: undefined,
        effectiveInitialSkillCatalogFingerprint: undefined,
      })),
    });

    await h.handleInit({
      type: 'init',
      sessionId: 'sess-reattach-1',
      chatId: 'oc_chat',
      rootMessageId: 'om_reattach_1',
      turnId: 'om_reattach_1',
      dispatchAttempt: 1,
      workingDir: '/tmp/repo',
      cliId: 'opencode',
      backendType: 'tmux',
      prompt: rawPrompt,
      resume: false,
      larkAppId: 'app-oc',
      larkAppSecret: '',
      queuedActivationToken: 'tok-reattach',
    });

    expect(findInitialPromptArgSubmission).toHaveBeenCalledWith(0, enhancedPrompt);
    expect(h.pendingMessages).toEqual([]);
    expect(h.watchedCompletions).toHaveLength(1);
    expect(h.watchedCompletions[0]).toMatchObject({
      content: enhancedPrompt,
      cliSessionId: 'native-reattach-1',
      turnId: 'om_reattach_1',
    });
  });

  it('does not queue or commit when real spawnCli rejects canSubmit and clears cfg.prompt + pending fingerprint', async () => {
    const reservations = new Map<string, (outcome: string) => void>();
    let activeBinding: { bindingId: string } | undefined;
    const spawnEnv: Record<string, any> = {
      closeRequested: false,
      activeRestartAttemptId: undefined,
      initialInputOwnershipPending: true,
      pendingInitialSkillCatalogFingerprint: 'fp-rejected-1',
      spawnCliReconciledActivationToken: undefined,
      currentBotmuxTurnId: undefined,
      currentBotmuxDispatchAttempt: undefined,
      currentBotmuxCallerOpenId: undefined,
      setCaptureIdentity: vi.fn(),
      pendingRuntimeReservations: reservations,
      awaitRuntimeReservation: (_map: Map<string, any>, bindingId: string) =>
        new Promise<string>(resolve => { reservations.set(bindingId, resolve); }),
      RUNTIME_RESERVATION_SLOW_LOG_MS: 5_000,
      RUNTIME_RESERVATION_DEADLINE_MS: 30_000,
      decideFlushSubmissionRejectionSettlement: () => 'retain',
      isCodexAppCliId: () => false,
      send: (message: any) => {
        if (message.type === 'runtime_binding_started') reservations.get(message.bindingId)?.('granted');
      },
      log: vi.fn(),
      CliSpawnSupersededError: class CliSpawnSupersededError extends Error {},
      RuntimeReservationExpiredError: class RuntimeReservationExpiredError extends Error {},
      RuntimeReservationRefusedError: class RuntimeReservationRefusedError extends Error {},
      publishRuntimeContract: async () => {},
      workerSessionEventScope: {
        currentBinding: () => activeBinding,
        canSubmit: () => false,
        inspectSubmissionGate: () => undefined,
        beginRuntime: () => {
          activeBinding = { bindingId: 'bind-rej-1' };
          return activeBinding;
        },
        rememberExecution: vi.fn(),
        run: (_binding: unknown, fn: () => Promise<any>) => fn(),
        restoreAfterAbortedStart: vi.fn(),
        reportAbortedStart: vi.fn(),
      },
      spawnCliBody: async (cfg: any) => ({
        effectiveInitialPrompt: cfg.prompt,
        effectivePromptCodexAppInput: cfg.promptCodexAppInput,
        effectiveInitialSkillCatalogFingerprint: spawnEnv.pendingInitialSkillCatalogFingerprint,
      }),
    };
    const realSpawnCli = loadWorkerFunction<(cfg: any, opts?: any) => Promise<any>>('spawnCli', spawnEnv);

    const h = buildInitHandlerHarness({
      cliAdapter: { passesInitialPromptViaArgs: false },
      pendingInitialSkillCatalogFingerprint: 'fp-rejected-1',
      spawnCli: (cfg: any, opts: any) => realSpawnCli(cfg, opts),
    });

    await h.handleInit({
      type: 'init',
      sessionId: 'sess-rejected-1',
      chatId: 'oc_chat',
      rootMessageId: 'om_rej_1',
      turnId: 'om_rej_1',
      workingDir: '/tmp/repo',
      cliId: 'traex',
      backendType: 'tmux',
      prompt: 'non-empty incoming prompt',
      resume: false,
      larkAppId: 'app-traex',
      larkAppSecret: '',
    });

    expect(spawnEnv.pendingInitialSkillCatalogFingerprint).toBeUndefined();
    expect(spawnEnv.initialInputOwnershipPending).toBe(false);
    expect(h.pendingMessages).toEqual([]);
    expect(h.recordedStructuredInputs).toEqual([]);
    expect(h.inflightWrites).toEqual([]);
    expect(h.scope.deliveredPluginSkillCatalogFingerprint).toBeUndefined();
  });
});

describe('previousSkillCatalogFingerprint / deliveredPluginSkillCatalogFingerprint delivery lifecycle', () => {
  function captureRuntimeFingerprintPublications(h: ReturnType<typeof workerSubmitHarness>): {
    fingerprints: Array<string | undefined>;
    cliSessionIds: Array<string | undefined>;
  } {
    const fingerprints: Array<string | undefined> = [];
    const cliSessionIds: Array<string | undefined> = [];
    h.scope.traexAutoModelRuntimeEligible = () => true;
    h.scope.admitTraexAutoModelPendingInput = () => true;
    h.scope.traexAutoModelController = {
      beginTurn: vi.fn(),
      markInputSubmitted: vi.fn(),
      observeModelActivity: vi.fn(),
    };
    h.scope.persistCliSessionId = vi.fn((id: string) => {
      h.scope.lastInitConfig.cliSessionId = id;
    });
    h.scope.publishActiveRuntime = vi.fn(() => {
      fingerprints.push(h.scope.deliveredPluginSkillCatalogFingerprint);
      cliSessionIds.push(h.scope.lastInitConfig.cliSessionId);
    });
    h.scope.codexBridgeNotifyCliSessionId = vi.fn();
    return { fingerprints, cliSessionIds };
  }

  function useRealCliSessionPersistence(h: ReturnType<typeof workerSubmitHarness>): void {
    h.scope.lastInitConfig.cliId = 'codex';
    h.scope.publishCliSessionIdToDaemon = vi.fn(() => true);
    h.scope.codexBridgeNotifyCliSessionId = vi.fn();
    h.scope.currentCodexObservedPid = () => undefined;
    h.scope.persistCliSessionId = loadWorkerFunction('persistCliSessionId', h.scope);
  }

  it('stages pendingInitialSkillCatalogFingerprint at generation time and does not mark delivered until actual submit', () => {
    const prepare = vi.fn(() => ({
      pluginManifest: { pluginIds: ['demo'] },
      prompt: `hello\n\n${SKILL_CATALOG}`,
      skillCatalog: SKILL_CATALOG,
      skillCatalogDigest: 'digest-1',
      skillCatalogFingerprint: 'fp-1',
      diagnostics: [],
    }));
    const scope: Record<string, any> = {
      lastInitConfig: { cliSessionId: 'native-1' },
      traexAutoModelRuntimeEligible: () => true,
      deliveredPluginSkillCatalogFingerprint: undefined,
      deferredPluginSkillCatalog: null,
      deferredPluginSkillCatalogDigest: undefined,
      deferredPluginSkillCatalogFingerprint: undefined,
      pendingInitialSkillCatalogFingerprint: undefined,
      resolvePluginGenerationBot: () => ({ larkAppId: 'app-traex' }),
      readGlobalConfig: () => ({}),
      prepareCliPluginGeneration: prepare,
      config: { session: { dataDir: '/tmp/data' } },
      codexRpcEligible: () => false,
      sandboxEnabled: () => false,
      log: vi.fn(),
    };
    const refresh = loadWorkerFunction<(cfg: any, adapter: any, preserve?: boolean) => void>('refreshCliPluginGeneration', scope);

    // 1. Fresh generation embeds catalog into cfg.prompt: MUST NOT mark delivered yet
    const freshCfg = { sessionId: 's1', cliId: 'traex', workingDir: '/tmp', prompt: 'hello', resume: false };
    refresh(freshCfg, { id: 'traex' }, false);
    expect(freshCfg.prompt).toBe(`hello\n\n${SKILL_CATALOG}`);
    expect(scope.pendingInitialSkillCatalogFingerprint).toBe('fp-1');
    expect(scope.deliveredPluginSkillCatalogFingerprint).toBeUndefined();

    // 2. If the opening turn was never delivered and the session restarts/resumes
    //    (sameAutoSession / exactResumeSessionId), previousSkillCatalogFingerprint
    //    stays undefined so the catalog is NOT skipped!
    const resumeCfg = {
      sessionId: 's1',
      cliId: 'traex',
      workingDir: '/tmp',
      prompt: '',
      resume: true,
      cliSessionId: 'native-1',
    };
    refresh(resumeCfg, { id: 'traex' }, true);
    expect(prepare).toHaveBeenLastCalledWith(expect.objectContaining({
      replacesPriorGeneration: true,
      previousSkillCatalogFingerprint: undefined,
    }));
  });

  it('keeps deliveredPluginSkillCatalogFingerprint unset when opening turn is cancelled before queue', async () => {
    const h = buildInitHandlerHarness({
      cancelledQueuedTurnIds: new Set(['om_cancelled_1']),
      spawnCli: vi.fn(async () => ({
        effectiveInitialPrompt: `hello\n\n${SKILL_CATALOG}`,
        effectivePromptCodexAppInput: undefined,
        effectiveInitialSkillCatalogFingerprint: 'fp-cancelled-1',
      })),
    });

    await h.handleInit({
      type: 'init',
      sessionId: 'sess-cancel-1',
      chatId: 'oc_chat',
      rootMessageId: 'om_cancelled_1',
      turnId: 'om_cancelled_1',
      workingDir: '/tmp/repo',
      cliId: 'traex',
      backendType: 'tmux',
      prompt: 'hello',
      resume: false,
      larkAppId: 'app-traex',
      larkAppSecret: '',
    });

    expect(h.pendingMessages).toEqual([]);
    expect(h.scope.deliveredPluginSkillCatalogFingerprint).toBeUndefined();
    expect(h.scope.pendingInitialSkillCatalogFingerprint).toBeUndefined();
  });

  it('promotes item.skillCatalogFingerprint in flushPending only on non-failed submit and republishes auto-model runtime', async () => {
    // Case A: submit fails -> fingerprint NOT recorded
    const failedFingerprintsAtPublish: Array<string | undefined> = [];
    const failedHarness = workerSubmitHarness();
    failedHarness.scope.cliAdapter.writeInput = vi.fn(async () => ({ submitted: false, failureReason: 'composer busy' }));
    failedHarness.scope.dropFailedBridgeMark = vi.fn();
    failedHarness.scope.deliveredPluginSkillCatalogFingerprint = undefined;
    failedHarness.scope.traexAutoModelRuntimeEligible = () => true;
    failedHarness.scope.admitTraexAutoModelPendingInput = () => true;
    failedHarness.scope.traexAutoModelController = {
      beginTurn: vi.fn(),
      markInputSubmitted: vi.fn(),
      observeModelActivity: vi.fn(),
    };
    failedHarness.scope.publishActiveRuntime = vi.fn(() => {
      failedFingerprintsAtPublish.push(failedHarness.scope.deliveredPluginSkillCatalogFingerprint);
    });
    failedHarness.scope.pendingMessages.splice(0, failedHarness.scope.pendingMessages.length, {
      content: `hello\n\n${SKILL_CATALOG}`,
      turnId: 'om_fail_1',
      skillCatalogFingerprint: 'fp-submit-1',
    });
    await failedHarness.flush();
    expect(failedHarness.scope.deliveredPluginSkillCatalogFingerprint).toBeUndefined();
    expect(failedFingerprintsAtPublish.every(fp => fp === undefined)).toBe(true);

    // Case B: submit succeeds -> fingerprint recorded and auto-model runtime published with delivered fingerprint
    const okFingerprintsAtPublish: Array<string | undefined> = [];
    const okHarness = workerSubmitHarness();
    okHarness.scope.cliAdapter.writeInput = vi.fn(async () => ({ submitted: true, cliSessionId: 'native-ok-1', ownershipProven: true }));
    okHarness.scope.deliveredPluginSkillCatalogFingerprint = undefined;
    okHarness.scope.traexAutoModelRuntimeEligible = () => true;
    okHarness.scope.admitTraexAutoModelPendingInput = () => true;
    okHarness.scope.traexAutoModelController = {
      beginTurn: vi.fn(),
      markInputSubmitted: vi.fn(),
      observeModelActivity: vi.fn(),
    };
    okHarness.scope.publishActiveRuntime = vi.fn(() => {
      okFingerprintsAtPublish.push(okHarness.scope.deliveredPluginSkillCatalogFingerprint);
    });
    okHarness.scope.persistCliSessionId = (id: string) => {
      okHarness.scope.lastInitConfig.cliSessionId = id;
    };
    okHarness.scope.codexBridgeNotifyCliSessionId = vi.fn();
    const okItem: PendingCliInput = {
      content: `hello\n\n${SKILL_CATALOG}`,
      turnId: 'om_ok_1',
      skillCatalogFingerprint: 'fp-submit-1',
    };
    okHarness.scope.pendingMessages.splice(0, okHarness.scope.pendingMessages.length, okItem);
    await okHarness.flush();
    expect(okHarness.scope.deliveredPluginSkillCatalogFingerprint).toBe('fp-submit-1');
    expect(okItem.skillCatalogFingerprint).toBeUndefined();
    expect(okFingerprintsAtPublish.at(-1)).toBe('fp-submit-1');
    expect(okHarness.scope.lastInitConfig.cliSessionId).toBe('native-ok-1');
  });

  it('promotes the exact item fingerprint when a deferred recheck proves owned submission', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const h = workerSubmitHarness();
    const published = captureRuntimeFingerprintPublications(h);
    h.recheck.mockResolvedValue({
      submitted: true,
      cliSessionId: 'native-deferred-owned',
      ownershipProven: true,
    });
    h.scope.deliveredPluginSkillCatalogFingerprint = undefined;
    const item: PendingCliInput = {
      content: `hello\n\n${SKILL_CATALOG}`,
      turnId: 'delivery',
      dispatchAttempt: 1,
      skillCatalogFingerprint: 'fp-deferred-owned',
    };
    h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, item);
    try {
      await h.flush();
      expect(h.scope.deliveredPluginSkillCatalogFingerprint).toBeUndefined();

      await vi.advanceTimersByTimeAsync(20_000);

      expect(h.settlements[0]).toMatchObject({
        action: { kind: 'suppress-confirmed' }, lifecycle: 'confirmed',
      });
      expect(h.scope.persistCliSessionId).toHaveBeenCalledWith('native-deferred-owned');
      expect(h.scope.deliveredPluginSkillCatalogFingerprint).toBe('fp-deferred-owned');
      expect(item.skillCatalogFingerprint).toBeUndefined();
      expect(published.fingerprints.at(-1)).toBe('fp-deferred-owned');
      expect(published.cliSessionIds.at(-1)).toBe('native-deferred-owned');
    } finally {
      h.submitFailureChains.clear();
      h.queuedActivationReceipts.clear();
      vi.useRealTimers();
    }
  });

  it('promotes on exact-turn structured evidence even when the adapter recheck misses', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const h = workerSubmitHarness();
    const published = captureRuntimeFingerprintPublications(h);
    h.scope.lastInitConfig.cliSessionId = 'native-strong-evidence';
    h.scope.submitActivityEvidenceSince = () => 'structured-transcript';
    h.scope.deliveredPluginSkillCatalogFingerprint = undefined;
    const item: PendingCliInput = {
      content: `hello\n\n${SKILL_CATALOG}`,
      turnId: 'delivery',
      dispatchAttempt: 1,
      skillCatalogFingerprint: 'fp-strong-structured',
    };
    h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, item);
    try {
      await h.flush();
      await vi.advanceTimersByTimeAsync(20_000);

      expect(h.settlements[0]).toMatchObject({
        action: { kind: 'suppress-active', evidence: 'structured-transcript' },
      });
      expect(h.scope.deliveredPluginSkillCatalogFingerprint).toBe('fp-strong-structured');
      expect(item.skillCatalogFingerprint).toBeUndefined();
      expect(published.fingerprints.at(-1)).toBe('fp-strong-structured');
      expect(published.cliSessionIds.at(-1)).toBe('native-strong-evidence');
    } finally {
      h.submitFailureChains.clear();
      h.queuedActivationReceipts.clear();
      vi.useRealTimers();
    }
  });

  it('promotes the exact item fingerprint when queued-activation evidence settles later', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const h = workerSubmitHarness();
    // Isolate the receipt observer from the fallback warning chain: removing
    // its onSettled promotion must make this test fail on its own.
    h.scope.scheduleSubmitFailureNotify = vi.fn();
    const published = captureRuntimeFingerprintPublications(h);
    h.recheck.mockResolvedValue({
      submitted: true,
      cliSessionId: 'native-activation-owned',
      ownershipProven: true,
    });
    h.scope.deliveredPluginSkillCatalogFingerprint = undefined;
    const item: PendingCliInput = {
      content: `hello\n\n${SKILL_CATALOG}`,
      turnId: 'delivery',
      dispatchAttempt: 1,
      queuedActivationToken: 'activation-deferred-1',
      skillCatalogFingerprint: 'fp-activation-deferred',
    };
    h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, item);
    try {
      await h.flush();
      expect(h.scope.observeQueuedActivationReceipt).toHaveBeenCalled();
      expect(h.scope.deliveredPluginSkillCatalogFingerprint).toBeUndefined();

      await vi.advanceTimersByTimeAsync(20_000);

      expect(h.scope.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'queued_activation_submitted',
        activationToken: 'activation-deferred-1',
      }));
      expect(h.scope.deliveredPluginSkillCatalogFingerprint).toBe('fp-activation-deferred');
      expect(item.skillCatalogFingerprint).toBeUndefined();
      expect(published.fingerprints.at(-1)).toBe('fp-activation-deferred');
      expect(published.cliSessionIds.at(-1)).toBe('native-activation-owned');
    } finally {
      h.submitFailureChains.clear();
      h.queuedActivationReceipts.clear();
      vi.useRealTimers();
    }
  });

  it('does not promote a catalog when only a sibling Claude transcript contains the same input', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const root = mkdtempSync(join(tmpdir(), 'botmux-claude-foreign-catalog-'));
    const project = join(root, 'projects', 'project');
    mkdirSync(project, { recursive: true });
    const pinned = join(project, 'pinned.jsonl');
    const sibling = join(project, 'sibling.jsonl');
    writeFileSync(pinned, '');
    writeFileSync(sibling, '');
    const content = `<user_message>\nhello\n\n${SKILL_CATALOG}\n</user_message>`;
    const pty: PtyHandle = {
      write: vi.fn(),
      sendBracketedPaste: vi.fn(() => true),
      sendSpecialKeys: vi.fn(() => false),
      claudeJsonlPath: pinned,
    };
    const adapter = createClaudeCodeAdapter();
    const realWriteInput = adapter.writeInput.bind(adapter);
    const pendingWrite = realWriteInput(pty, content);
    await vi.runAllTimersAsync();
    const foreignWrite = await pendingWrite;
    const h = workerSubmitHarness();
    h.scope.lastInitConfig.cliId = 'claude-code';
    h.scope.cliAdapter = adapter;
    h.scope.submitActivityEvidenceSince = () => undefined;
    h.scope.deliveredPluginSkillCatalogFingerprint = undefined;
    const item: PendingCliInput = {
      content,
      turnId: 'delivery',
      dispatchAttempt: 1,
      skillCatalogFingerprint: 'fp-claude-foreign-receipt',
    };
    const noteWrite = loadWorkerFunction('notePluginSkillCatalogWrite', h.scope);
    noteWrite(item);
    try {
      expect(foreignWrite.submitted).toBe(false);
      appendFileSync(sibling, `${JSON.stringify({
        type: 'user', timestamp: new Date(4_000_000_000_000).toISOString(),
        message: { role: 'user', content },
      })}\n`);
      h.schedule(content, foreignWrite.recheck, 'history', undefined, undefined, 1, item, 'failed', false);

      await vi.advanceTimersByTimeAsync(20_000);

      // The real Claude recheck fans out to sibling JSONLs and returns bare true.
      // That may still suppress the old warning, but is not THIS pane's delivery.
      expect(h.settlements[0]).toMatchObject({ action: { kind: 'suppress-confirmed' } });
      expect(h.scope.deliveredPluginSkillCatalogFingerprint).toBeUndefined();
      expect(item.skillCatalogFingerprint).toBe('fp-claude-foreign-receipt');
    } finally {
      h.submitFailureChains.clear();
      h.queuedActivationReceipts.clear();
      vi.useRealTimers();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('records a recovered catalog before ACK when the persisted gate says already accepted', async () => {
    const h = workerSubmitHarness();
    const published = captureRuntimeFingerprintPublications(h);
    h.scope.lastInitConfig.cliSessionId = 'native-already-accepted';
    h.scope.workerSessionEventScope = {
      canSubmit: () => false,
      currentBinding: () => undefined,
      inspectSubmissionGate: () => ({
        canSubmit: false, reason: 'persisted_non_queued', phase: 'accepted',
      }),
    };
    h.scope.decideFlushSubmissionRejectionSettlement = decideFlushSubmissionRejectionSettlement;
    h.scope.deliveredPluginSkillCatalogFingerprint = undefined;
    const item: PendingCliInput = {
      content: `recovered\n\n${SKILL_CATALOG}`,
      turnId: 'delivery',
      dispatchAttempt: 1,
      queuedActivationToken: 'activation-already-accepted',
      skillCatalogFingerprint: 'fp-already-accepted',
    };
    h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, item);

    await h.flush();

    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    expect(h.scope.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'queued_activation_submitted', activationToken: 'activation-already-accepted',
    }));
    expect(h.scope.deliveredPluginSkillCatalogFingerprint).toBe('fp-already-accepted');
    expect(item.skillCatalogFingerprint).toBeUndefined();
    expect(published.fingerprints.at(-1)).toBe('fp-already-accepted');
    expect(published.cliSessionIds.at(-1)).toBe('native-already-accepted');
  });

  it('registers a recovered observe-only opening before delayed owned evidence settles it', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const h = workerSubmitHarness();
    const published = captureRuntimeFingerprintPublications(h);
    h.scope.workerSessionEventScope = {
      canSubmit: () => false,
      currentBinding: () => undefined,
      inspectSubmissionGate: () => ({
        canSubmit: false, reason: 'persisted_non_queued', phase: 'submitting',
      }),
    };
    h.scope.decideFlushSubmissionRejectionSettlement = decideFlushSubmissionRejectionSettlement;
    h.scope.durableArgvActivationRecheck = () => h.recheck;
    h.scope.scheduleSubmitFailureNotify = vi.fn();
    h.recheck.mockResolvedValue({
      submitted: true,
      cliSessionId: 'native-recovered-observed',
      ownershipProven: true,
    });
    h.scope.deliveredPluginSkillCatalogFingerprint = undefined;
    const item: PendingCliInput = {
      content: `recovered\n\n${SKILL_CATALOG}`,
      turnId: 'delivery',
      dispatchAttempt: 1,
      queuedActivationToken: 'activation-observe-only',
      skillCatalogFingerprint: 'fp-recovered-opening',
    };
    h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, item);
    try {
      await h.flush();
      expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
      expect(h.scope.observeUnconfirmedQueuedActivation).toHaveBeenCalled();
      expect(h.scope.deliveredPluginSkillCatalogFingerprint).toBeUndefined();

      await vi.advanceTimersByTimeAsync(20_000);

      expect(h.scope.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'queued_activation_submitted', activationToken: 'activation-observe-only',
      }));
      expect(h.scope.deliveredPluginSkillCatalogFingerprint).toBe('fp-recovered-opening');
      expect(item.skillCatalogFingerprint).toBeUndefined();
      expect(published.fingerprints.at(-1)).toBe('fp-recovered-opening');
      expect(published.cliSessionIds.at(-1)).toBe('native-recovered-observed');
    } finally {
      h.submitFailureChains.clear();
      h.queuedActivationReceipts.clear();
      vi.useRealTimers();
    }
  });

  it('does not treat a newly persisted foreign session id as previously observed deferred proof', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const h = workerSubmitHarness();
    useRealCliSessionPersistence(h);
    h.scope.inputDeliveryObservedCliSessionId = 'native-current-before-recheck';
    h.recheck.mockResolvedValue({
      submitted: true,
      cliSessionId: 'native-foreign-from-history',
    });
    h.scope.deliveredPluginSkillCatalogFingerprint = undefined;
    const item: PendingCliInput = {
      content: `hello\n\n${SKILL_CATALOG}`,
      turnId: 'delivery',
      dispatchAttempt: 1,
      skillCatalogFingerprint: 'fp-deferred-foreign-id',
    };
    h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, item);
    try {
      await h.flush();
      await vi.advanceTimersByTimeAsync(20_000);

      // Real persistence still learns the id, but that write must not make the
      // receipt look owned retroactively.
      expect(h.scope.inputDeliveryObservedCliSessionId).toBe('native-foreign-from-history');
      expect(h.scope.deliveredPluginSkillCatalogFingerprint).toBeUndefined();
      expect(item.skillCatalogFingerprint).toBe('fp-deferred-foreign-id');
    } finally {
      h.submitFailureChains.clear();
      h.queuedActivationReceipts.clear();
      vi.useRealTimers();
    }
  });

  it('does not use a newly persisted foreign id as ownership in recovered activation observation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const h = workerSubmitHarness();
    useRealCliSessionPersistence(h);
    h.scope.inputDeliveryObservedCliSessionId = 'native-current-before-activation';
    h.scope.workerSessionEventScope = {
      canSubmit: () => false,
      currentBinding: () => undefined,
      inspectSubmissionGate: () => ({
        canSubmit: false, reason: 'persisted_non_queued', phase: 'submitting',
      }),
    };
    h.scope.decideFlushSubmissionRejectionSettlement = decideFlushSubmissionRejectionSettlement;
    h.scope.durableArgvActivationRecheck = () => h.recheck;
    h.scope.scheduleSubmitFailureNotify = vi.fn();
    h.recheck.mockResolvedValue({
      submitted: true,
      cliSessionId: 'native-foreign-activation',
    });
    h.scope.deliveredPluginSkillCatalogFingerprint = undefined;
    const item: PendingCliInput = {
      content: `recovered\n\n${SKILL_CATALOG}`,
      turnId: 'delivery',
      dispatchAttempt: 1,
      queuedActivationToken: 'activation-foreign-id',
      skillCatalogFingerprint: 'fp-activation-foreign-id',
    };
    h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, item);
    try {
      await h.flush();
      await vi.advanceTimersByTimeAsync(20_000);

      expect(h.scope.inputDeliveryObservedCliSessionId).toBe('native-foreign-activation');
      expect(h.scope.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'queued_activation_submitted', activationToken: 'activation-foreign-id',
      }));
      expect(h.scope.deliveredPluginSkillCatalogFingerprint).toBeUndefined();
      expect(item.skillCatalogFingerprint).toBe('fp-activation-foreign-id');
    } finally {
      h.submitFailureChains.clear();
      h.queuedActivationReceipts.clear();
      vi.useRealTimers();
    }
  });

  it('does not promote or consume a fingerprint when an in-flight recheck becomes stale', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    let resolveOld!: (value: { submitted: true; cliSessionId: string; ownershipProven: true }) => void;
    const h = workerSubmitHarness();
    h.recheck.mockImplementation(() => new Promise(resolve => { resolveOld = resolve; }));
    h.scope.codexBridgeNotifyCliSessionId = vi.fn();
    h.scope.deliveredPluginSkillCatalogFingerprint = 'fp-current';
    const item: PendingCliInput = {
      content: `hello\n\n${SKILL_CATALOG}`,
      turnId: 'delivery',
      dispatchAttempt: 1,
      skillCatalogFingerprint: 'fp-stale-old',
    };
    h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, item);
    try {
      await h.flush();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(h.recheck).toHaveBeenCalledTimes(1);

      h.scope.cliSpawnGeneration += 1;
      h.submitFailureChains.clear();
      resolveOld({ submitted: true, cliSessionId: 'native-stale-old', ownershipProven: true });
      await vi.advanceTimersByTimeAsync(40_000);

      const promote = loadWorkerFunction('promoteDeliveredPluginSkillCatalog', h.scope);
      promote(item, () => false);
      expect(h.scope.deliveredPluginSkillCatalogFingerprint).toBe('fp-current');
      expect(item.skillCatalogFingerprint).toBe('fp-stale-old');
    } finally {
      h.submitFailureChains.clear();
      h.queuedActivationReceipts.clear();
      vi.useRealTimers();
    }
  });

  it('does not let an older deferred completion overwrite a newer submitted catalog fingerprint', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const h = workerSubmitHarness();
    h.scope.lastInitConfig.cliId = 'claude-code';
    h.scope.codexBridgeNotifyCliSessionId = vi.fn();
    const oldRecheck = vi.fn(async () => ({
      submitted: true,
      cliSessionId: 'native-older-deferred',
      ownershipProven: true,
    }));
    h.scope.cliAdapter.writeInput = vi.fn()
      .mockImplementationOnce(async () => ({ submitted: false, recheck: oldRecheck }))
      .mockImplementationOnce(async () => ({ submitted: true }));
    h.scope.deliveredPluginSkillCatalogFingerprint = undefined;
    const older: PendingCliInput = {
      content: `older\n\n${SKILL_CATALOG}`,
      turnId: 'older-deferred',
      skillCatalogFingerprint: 'fp-older-deferred',
    };
    const newer: PendingCliInput = {
      content: `newer\n\n${SKILL_CATALOG}`,
      turnId: 'newer-immediate',
      skillCatalogFingerprint: 'fp-newer-immediate',
    };
    h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, older, newer);
    try {
      await h.flush();
      expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
      // A later ready edge may submit the successor while the older adapter
      // recheck is still pending; its eventual completion must not roll back
      // the newer delivery ledger.
      await h.flush();
      expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(2);
      expect(h.scope.deliveredPluginSkillCatalogFingerprint).toBe('fp-newer-immediate');

      await vi.advanceTimersByTimeAsync(20_000);

      expect(oldRecheck).toHaveBeenCalledTimes(1);
      expect(h.scope.deliveredPluginSkillCatalogFingerprint).toBe('fp-newer-immediate');
    } finally {
      h.submitFailureChains.clear();
      h.queuedActivationReceipts.clear();
      vi.useRealTimers();
    }
  });

  it('keeps unchanged / zero-skill generation recording deliveredPluginSkillCatalogFingerprint immediately', () => {
    const prepare = vi.fn(() => ({
      pluginManifest: { pluginIds: [] },
      prompt: 'hello',
      skillCatalog: undefined,
      skillCatalogFingerprint: 'fp-empty',
      diagnostics: [],
    }));
    const scope: Record<string, any> = {
      lastInitConfig: undefined,
      traexAutoModelRuntimeEligible: () => false,
      deliveredPluginSkillCatalogFingerprint: undefined,
      deferredPluginSkillCatalog: null,
      deferredPluginSkillCatalogDigest: undefined,
      deferredPluginSkillCatalogFingerprint: undefined,
      pendingInitialSkillCatalogFingerprint: 'stale-pending',
      resolvePluginGenerationBot: () => ({ larkAppId: 'app-traex' }),
      readGlobalConfig: () => ({}),
      prepareCliPluginGeneration: prepare,
      config: { session: { dataDir: '/tmp/data' } },
      codexRpcEligible: () => false,
      sandboxEnabled: () => false,
      log: vi.fn(),
    };
    const refresh = loadWorkerFunction<(cfg: any, adapter: any, preserve?: boolean) => void>('refreshCliPluginGeneration', scope);
    refresh({ sessionId: 's2', cliId: 'traex', workingDir: '/tmp', prompt: 'hello', resume: false }, { id: 'traex' }, false);

    expect(scope.pendingInitialSkillCatalogFingerprint).toBeUndefined();
    expect(scope.deliveredPluginSkillCatalogFingerprint).toBe('fp-empty');
  });

  it('replaces a stale opening-item fingerprint with a newer deferred catalog in attachDeferredPluginSkillCatalog and holds promotion on write failure', async () => {
    // Scenario 1: Opening item queued with fp-v1, restart stages deferred fp-v2 before submit.
    // On successful submit, deliveredPluginSkillCatalogFingerprint must become fp-v2 (never reverted to fp-v1).
    const okHarness = workerSubmitHarness();
    okHarness.scope.attachDeferredPluginSkillCatalog = loadWorkerFunction('attachDeferredPluginSkillCatalog', okHarness.scope);
    okHarness.scope.withCodexAppContext = withCodexAppContext;
    okHarness.scope.deliveredPluginSkillCatalogFingerprint = undefined;
    okHarness.scope.deferredPluginSkillCatalog = '<botmux_skills_refresh>v2</botmux_skills_refresh>';
    okHarness.scope.deferredPluginSkillCatalogDigest = 'digest-v2';
    okHarness.scope.deferredPluginSkillCatalogFingerprint = 'fp-v2';
    okHarness.scope.cliAdapter.writeInput = vi.fn(async () => ({ submitted: true, ownershipProven: true }));
    okHarness.scope.pendingMessages.splice(0, okHarness.scope.pendingMessages.length, {
      content: `hello\n\n${SKILL_CATALOG}`,
      turnId: 'om_v1_then_v2',
      skillCatalogFingerprint: 'fp-v1',
    });
    await okHarness.flush();
    expect(okHarness.scope.deliveredPluginSkillCatalogFingerprint).toBe('fp-v2');
    expect(okHarness.scope.deferredPluginSkillCatalog).toBeNull();
    expect(okHarness.scope.deferredPluginSkillCatalogFingerprint).toBeUndefined();

    // Scenario 2: Deferred catalog attached at write edge, but submit fails -> delivered fingerprint MUST stay unset.
    const failHarness = workerSubmitHarness();
    failHarness.scope.attachDeferredPluginSkillCatalog = loadWorkerFunction('attachDeferredPluginSkillCatalog', failHarness.scope);
    failHarness.scope.withCodexAppContext = withCodexAppContext;
    failHarness.scope.dropFailedBridgeMark = vi.fn();
    failHarness.scope.deliveredPluginSkillCatalogFingerprint = undefined;
    failHarness.scope.deferredPluginSkillCatalog = '<botmux_skills_refresh>v2</botmux_skills_refresh>';
    failHarness.scope.deferredPluginSkillCatalogDigest = 'digest-v2';
    failHarness.scope.deferredPluginSkillCatalogFingerprint = 'fp-v2';
    failHarness.scope.cliAdapter.writeInput = vi.fn(async () => ({ submitted: false, failureReason: 'write failed' }));
    failHarness.scope.pendingMessages.splice(0, failHarness.scope.pendingMessages.length, {
      content: 'deferred turn',
      turnId: 'om_def_fail',
    });
    await failHarness.flush();
    expect(failHarness.scope.deliveredPluginSkillCatalogFingerprint).toBeUndefined();
  });
});
