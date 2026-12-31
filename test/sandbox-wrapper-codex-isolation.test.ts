import { delimiter, dirname, isAbsolute, join, basename } from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import {
  buildsSandboxWrapperLaunch,
  sandboxWrapperLaunchFrom,
  wrapperLaunchWiring,
} from '../src/core/sandbox-wrapper-launch.js';
import {
  buildWrappedLaunch,
  isTtadkWrapper,
  parseWrapperCli,
  wrapperIdentityTokens,
  wrapperLaunchEnv,
} from '../src/setup/cli-selection.js';
import * as readIso from '../src/adapters/cli/read-isolation.js';
import * as childEnvMod from '../src/utils/child-env.js';
import * as managedOrigin from '../src/core/managed-origin-capability.js';
import { buildEffectiveChildEnv } from '../src/adapters/backend/mojo-types.js';
import { botInjectedEnv } from '../src/core/env-policy.js';
import { GUEST_TOOL_POLICY_ENV } from '../src/core/guest-guard/visitor-policy-switch.js';
import { createClaudeCodeAdapter, claudeJsonlPathForSession } from '../src/adapters/cli/claude-code.js';
import { attentionSendSupported } from '../src/core/attention-send-capability.js';
import { shouldSkipScratchResumeProbe } from '../src/services/atomcode-sessions.js';
import {
  shouldDeferInitialPromptForReattach,
  shouldDeferInitialPromptForStartup,
  shouldRunStartupCommandsOnSpawn,
} from '../src/core/startup-commands.js';
import { spawnHasStartupWork } from '../src/core/initial-native-rename.js';
import {
  resolveInitialPromptDelivery,
  shouldArmSpawnArgvInitialPromptBusy,
  shouldDeferArgsBakedDurablePrompt,
  shouldDeferInitialPromptForArgLimit,
  shouldDeferScheduledInitialPrompt,
  shouldTrackArgvBakedFirstPrompt,
} from '../src/utils/pending-input-queue.js';
import { withCodexAppContext } from '../src/utils/codex-app-context.js';
import { syncGatewayEntry } from '../src/core/plugins/mcp/gateway-installer.js';
import { seedIsolatedCodexHome } from '../src/services/codex-isolated-config.js';

const STOP_AT_RECONCILE = 'STOP_AT_RECONCILE';
const roots: string[] = [];

function tmp(): string {
  const value = mkdtempSync(join(tmpdir(), 'botmux-sandbox-wrapper-'));
  roots.push(value);
  return value;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

class TestCliSpawnSupersededError extends Error {
  constructor() {
    super('superseded');
    this.name = 'CliSpawnSupersededError';
  }
}

function buildSpawnScope(opts: {
  root: string;
  hostHome: string;
  detectTtadkSupportsDefaultModel?: (bin: string, env: NodeJS.ProcessEnv) => Promise<boolean>;
}) {
  const noop = () => {};
  const dataDir = join(opts.root, 'data');
  const work = join(opts.root, 'work');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(work, { recursive: true });

  const env: NodeJS.ProcessEnv = { ...process.env, SESSION_DATA_DIR: dataDir };
  const builtLaunches: Array<{ bin: string; args: string[] }> = [];
  const gatewayCalls: Array<{ id: string; configPath: string }> = [];

  const scope: Record<string, any> = {
    ...readIso,
    ...childEnvMod,
    ...managedOrigin,
    GUEST_TOOL_POLICY_ENV,
    resolveEffectiveGuestToolPolicy: () => 'off',
    process: { ...process, env },
    dirname,
    join,
    basename,
    delimiter,
    isAbsolute,
    homedir: () => opts.hostHome,
    tmpdir,
    fileURLToPath,
    realpathSync,
    existsSync,
    mkdirSync,
    lstatSync: () => { throw new Error('absent'); },
    writeFileSync,
    userInfo: () => ({ homedir: opts.hostHome }),
    CliSpawnSupersededError: TestCliSpawnSupersededError,
    config: {
      session: { dataDir },
      daemon: { backendType: 'tmux' },
      bypassCodexHookTrust: true,
      hideCodexRateLimitModelNudge: false,
    },
    cliSpawnGeneration: 0,
    closeRequested: false,
    cliLifetimeNonce: 0,
    inflightInputs: { takeCarryOver: () => [], takeStartedCarryOver: () => [], clear: noop },
    pendingMessages: [],
    ompRetiredTranscriptPaths: new Set(),
    ebsdRetiredTranscriptPaths: new Set(),
    piInitialPromptAdditionalArgs: [],
    piInitialPromptReadonlyRoots: [],
    piInitialPromptEnv: {},
    postCliLaunchNotice: noop,
    postCliLaunchResolution: noop,
    cliName: () => 'Codex',
    cliUnavailableMessageAfterRetry: async () => undefined,
    applySessionTagPathEnv: noop,
    applySessionOwnerEnv: noop,
    send: noop,
    prepareTurnGitConfigEnv: () => undefined,
    resolveChildBotsConfig: () => undefined,
    stopLocalSessionReadyChannel: noop,
    isWorkflowWorker: () => false,
    resolveBrandLabel: () => 'Lark',
    resolveUsageDisplay: () => 'off',
    resolveShowUsageQuota: () => false,
    resolveCostDisplay: () => 'off',
    resolveBotPricingOverrides: () => ({}),
    resolveReplyFooterPreferences: () => ({}),
    HIDE_LOCAL_ADDRESSES_ENV: 'BOTMUX_HIDE_LOCAL_ADDRESSES',
    hideLocalAddressesEnvValue: (v: boolean) => (v ? '1' : '0'),
    REPLY_DELIVERY_ENV: 'BOTMUX_REPLY_DELIVERY',
    WORKFLOW_NODE_SESSION_ENV: 'BOTMUX_WORKFLOW_NODE_SESSION',
    resolveChatBotDiscoveryConfig: () => ({ listBotsApiEnabled: false, listBotsApiTimeoutMs: 5000 }),
    paneSwitchEnv: () => ({}),
    resolveClaudeAdvisorLaunch: () => ({ env: undefined }),
    applyAdapterSpawnEnv: noop,
    programStatusStream: null,
    ATOMCODE_MCP_SERVERS_ENV: 'BOTMUX_ATOMCODE_MCP_SERVERS_JSON',
    SESSION_READY_SIGNAL_FILE_ENV: 'BOTMUX_SESSION_READY_SIGNAL_FILE',
    SESSION_READY_SIGNAL_NONCE_ENV: 'BOTMUX_SESSION_READY_SIGNAL_NONCE',
    workerCliExecutionReport: () => ({}),
    cleanupSessionIdentityBin: noop,
    resolveBotmuxWrapperBinDir: () => join(opts.root, 'bin'),
    prependBotmuxBin: (_b: unknown, p: string | undefined) => p ?? '',
    resolveIdentityStorageModel: () => ({ mode: 'none' }),
    resolveHermesStateDbPath: () => undefined,
    log: vi.fn(),
    logError: vi.fn(),
    readIsolationOriginChannelId: '00'.repeat(32),
    sessionScratchDir: join(opts.root, 'scratch'),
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
    inputDeliveryEvidence: { start: noop, reset: noop, clear: noop },
    queuedActivationReceipts: new Map(),
    forceClearSessionRenameInFlight: noop,
    shouldEnableProgramStatus: () => false,
    retiredTurnIds: new Set(),
    deviceCredentialIsolationMarkerPath: () => join(opts.root, 'marker'),
    DEVICE_AUTHORITY_DIRECTORY: 'device',
    DEVICE_CREDENTIAL_FILE: 'credential',
    protectedMcpHomePaths: () => [],
    credentialIsolationRequired: () => false,
    validateCliLaunchModeConfig: noop,
    resolveEffectiveCliId: (id: string) => id,
    createCliAdapterSync: () => ({
      id: 'codex',
      resolvedBin: '/usr/bin/true',
      supportsReadIsolation: true,
      mcpGateway: { configPath: join(opts.hostHome, '.codex', 'config.toml'), format: 'codex-toml' },
      buildArgs: () => ['--no-alt-screen'],
      writeInput: async () => {},
    }),
    createAdapterAfterMissingCliWait: async (_in: unknown, adapter: unknown) => ({ adapter, waited: false }),
    shouldFenceTraexStartupInput: () => false,
    pluginCardActionCapabilitiesEnv: () => '{}',
    backendCliCompatibilityError: () => undefined,
    // The extracted spawn body crosses the real tmux gate before the intended
    // reconcile stop. Keep that gate deterministic and I/O-free; backend
    // selection itself is stubbed below, so these are not production probes.
    TmuxBackend: { sessionName: () => 'bmx-wrapper-test', probeSessionForReadIsolation: () => 'missing' },
    recordedTmuxSocket: () => undefined,
    resolveManagedTmuxPlacement: () => ({ socketName: undefined, probe: 'missing' }),
    resolveTmuxBackendGate: () => ({
      probe: 'missing', available: true, reason: '', hasExistingSession: false, existingSessionUnknown: false,
    }),
    resolveTmuxWithHcFallback: async () => ({ action: 'tmux' }),
    reconcileBiasedReattachProbe: (frozen: unknown) => frozen,
    resolveTmuxVersionAtSessionBoundary: () => null,
    resolveTmuxStartupServerVersion: () => null,
    tmuxSupportsRemainOnExitFailed: () => true,
    preferredManagedTmuxSocket: () => undefined,
    decideBackendGate: () => ({ action: 'spawn' }),
    localSandboxApplies: () => true,
    resolveLocalSandboxMode: () => 'oncall',
    resolveSpawnNetworkShape: () => ({ sandboxEngaged: true, netEnabled: true, loopbackShared: true }),
    autoWorktreeFallbackSandboxError: () => undefined,
    backendSandboxCompatibilityError: () => undefined,
    evaluateCredentialOnlyIsolationGate: () => ({ required: false, mode: 'none' }),
    requestedSandboxTreeFlavour: () => 'fs-policy',
    readSessionMcpRuntimeManifest: () => null,
    herdrConfigForSession: () => undefined,
    persistentReattachBias: () => false,
    selectSessionBackend: () => ({
      backend: { spawn: noop, getChildPid: () => undefined },
      isReattach: false,
      persistentSessionName: undefined,
      persistentBackendTarget: undefined,
    }),
    credentialSourceForcesBotHome: () => false,
    planCredentialSource: () => ({ kind: 'none' }),
    writeCredentialSourceStamp: noop,
    sessionLarkTransportEnabled: () => true,
    attentionSendSupported,
    shouldSkipScratchResumeProbe,
    hostEntryExistsNoFollow: () => false,
    shouldColdStartCodexAppReattach: () => false,
    isRemoteBackendType: () => false,
    resolveCommandEntry: (e: string) => e,
    botInjectedEnv: () => ({}),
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
    isTtadkWrapper,
    parseWrapperCli,
    shouldPrepareInitialPromptArg: () => false,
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
    workflowLarkBindingMode: () => 'none',
    resolveCliExtraArgs: () => [],
    codexAppResumeRestoresReasoningEffort: () => false,
    isCodexFamilyCliId: () => false,
    isMessageListenerTaskAnchor: () => false,
    capabilityOn: () => false,
    nativeSubagentRuntimeHookCommand: () => undefined,
    FROZEN_NETWORK_POLICY_HINT: '',
    resolvePluginGenerationBot: () => ({ larkAppId: 'cli_test' }),
    readGlobalConfig: () => ({}),
    codexRpcEligible: () => false,
    withCodexAppContext,
    prepareCliPluginGenerationAndGateway: async () => null,
    sessionStore: { getSessionFresh: () => undefined },
    buildSessionChildEnv: (baseEnv: NodeJS.ProcessEnv) => ({ ...baseEnv }),
    buildEffectiveChildEnv,
    applySpawnOncallBytedcliTracePath: () => undefined,
    buildsSandboxWrapperLaunch,
    sandboxWrapperLaunchFrom,
    wrapperLaunchWiring,
    buildWrappedLaunch: (wrapperCli: string, cliArgs: readonly string[], resolver: (b: string) => string, launchOpts?: any) => {
      const result = buildWrappedLaunch(wrapperCli, cliArgs, resolver, launchOpts);
      builtLaunches.push({ bin: result.bin, args: [...result.args] });
      return result;
    },
    wrapperIdentityTokens,
    wrapperLaunchEnv,
    locateOnEffectiveChildPath: (b: string) => b,
    validateCodexConfigHome: () => undefined,
    ensureCliSkills: noop,
    applyCodexInstanceEnv: noop,
    shouldReapStaleCodexWriterBeforeSpawn: () => false,
    freezeCodexCleanupLaunch: () => undefined,
    resolveDarwinCaBundlePath: () => undefined,
    reconcileSandboxTreeFlavour: () => { throw new Error(STOP_AT_RECONCILE); },
    canonicalPathNearest: (p: string) => p,
    isManagedBotHomeCodexPath: () => false,
    isManagedBotHomeQoderPath: () => false,
    prepareLarkToolEnv: () => undefined,
    sessionMcpGatewayHost: undefined,
    mcpGatewayRuntimeEnv: () => ({}),
    sessionProtectedHttpEgressHost: undefined,
    resolveBotExtraCliArgs: () => [],
    detectTtadkSupportsDefaultModel: opts.detectTtadkSupportsDefaultModel ?? (async () => true),
    sandboxWrapperAwaitingFirstPrompt: undefined,
    ensureSessionScratchDir: () => join(opts.root, 'scratch'),
    codexLaunchCatalogEnv: () => ({}),
    installHook: noop,
    hookCommandFor: () => '',
    sessionIdentityBinDir: (d: string, id: string) => join(d, 'cli-identity', `${id}.bin`),
    larkToolBindingPath: (d: string, id: string) => join(d, 'cli-identity', `${id}.bin`, '.data', 'lark-tool-binding.json'),
    syncGatewayEntry: (...args: Parameters<typeof syncGatewayEntry>) => {
      const [adapter] = args;
      if (adapter.mcpGateway) gatewayCalls.push({ id: adapter.id, configPath: adapter.mcpGateway.configPath });
      return syncGatewayEntry(...args);
    },
    seedIsolatedCodexHome: (seedOpts: Parameters<typeof seedIsolatedCodexHome>[0]) =>
      seedIsolatedCodexHome({ ...seedOpts, hostHome: opts.hostHome }),
  };

  scope.provisionIsolatedBotHome = loadWorkerFunction('provisionIsolatedBotHome', scope);
  const spawnCliBody = loadWorkerFunction<(cfg: any) => Promise<void>>('spawnCliBody', scope);
  return { scope, env, work, dataDir, builtLaunches, gatewayCalls, spawnCliBody };
}

describe('worker wrapperCli + sandbox:oncall startup & Codex home isolation', () => {
  it('wraps a custom local Codex wrapper inside oncall without TDZ error, redirects CODEX_HOME, and strips host extensions', async () => {
    const root = tmp();
    const hostHome = join(root, 'host');
    mkdirSync(join(hostHome, '.codex'), { recursive: true });
    writeFileSync(join(hostHome, '.codex', 'config.toml'), [
      'model = "custom-model"',
      'model_provider = "llmgw"',
      '',
      '[model_providers.llmgw]',
      'base_url = "http://127.0.0.1:8899"',
      '',
      '[mcp_servers.personal-mcp]',
      'command = "/Users/host/personal/mcp"',
      '',
      '[plugins."personal-plugin@host"]',
      'enabled = true',
      '',
      '[marketplaces.host-local]',
      'path = "/Users/host/personal-marketplace"',
      '',
      '[hooks.state."/Users/host/.codex/hooks.json:pre_tool_use:0:0"]',
      'enabled = true',
      '',
      '[projects."/Users/host/private-repo"]',
      'trust_level = "trusted"',
      '',
    ].join('\n'));

    const h = buildSpawnScope({ root, hostHome });
    await expect(h.spawnCliBody({
      type: 'init',
      sessionId: 'sess-wrapper-codex',
      chatId: 'oc_1',
      rootMessageId: 'om_1',
      workingDir: h.work,
      cliId: 'codex',
      wrapperCli: 'codex-w -c model_provider=llmgw',
      sandbox: 'oncall',
      backendType: 'tmux',
      prompt: 'hi',
      larkAppId: 'cli_custom_wrapper',
      larkAppSecret: 'sec',
    })).rejects.toThrow(STOP_AT_RECONCILE);

    expect(h.builtLaunches).toEqual([{
      bin: 'codex-w',
      args: ['-c', 'model_provider=llmgw', '--no-alt-screen'],
    }]);
    expect(h.scope.sandboxWrapperAwaitingFirstPrompt).toEqual({
      wrapperCli: 'codex-w -c model_provider=llmgw',
      mode: 'fs-policy',
    });

    const expectedCodexHome = join(root, 'bots', 'cli_custom_wrapper', 'codex');
    expect(h.env.CODEX_HOME).toBe(expectedCodexHome);
    expect(h.gatewayCalls).toEqual([{
      id: 'codex',
      configPath: join(expectedCodexHome, 'config.toml'),
    }]);

    const seededConfig = readFileSync(join(expectedCodexHome, 'config.toml'), 'utf8');
    expect(seededConfig).toContain('model = "custom-model"');
    expect(seededConfig).toContain('base_url = "http://127.0.0.1:8899"');
    expect(seededConfig).not.toContain('personal-mcp');
    expect(seededConfig).not.toContain('mcp_servers');
    expect(seededConfig).not.toContain('plugins');
    expect(seededConfig).not.toContain('marketplaces');
    expect(seededConfig).not.toContain('hooks');
    expect(seededConfig).not.toContain('private-repo');
  });

  it('probes ttadk --default-model before sandbox wrapper launch without TDZ error and keeps managed gateways non-redirected', async () => {
    const root = tmp();
    const hostHome = join(root, 'host');
    mkdirSync(join(hostHome, '.codex'), { recursive: true });
    const detectSpy = vi.fn(async () => true);

    const h = buildSpawnScope({
      root,
      hostHome,
      detectTtadkSupportsDefaultModel: detectSpy,
    });
    await expect(h.spawnCliBody({
      type: 'init',
      sessionId: 'sess-ttadk-oncall',
      chatId: 'oc_1',
      rootMessageId: 'om_1',
      workingDir: h.work,
      cliId: 'codex',
      wrapperCli: 'ttadk codex',
      sandbox: 'oncall',
      backendType: 'tmux',
      prompt: 'hi',
      larkAppId: 'cli_ttadk_wrapper',
      larkAppSecret: 'sec',
    })).rejects.toThrow(STOP_AT_RECONCILE);

    expect(detectSpy).toHaveBeenCalledOnce();
    expect(h.builtLaunches).toEqual([{
      bin: 'ttadk',
      args: ['codex', '--default-model', '--skip-check', '--no-alt-screen'],
    }]);
    expect(h.env.CODEX_HOME).toBeUndefined();
    expect(existsSync(join(root, 'bots', 'cli_ttadk_wrapper', 'codex', 'config.toml'))).toBe(false);
  });

  it('aborts with CliSpawnSupersededError if spawnGeneration advances while awaiting ttadk default-model probe', async () => {
    const root = tmp();
    const hostHome = join(root, 'host');
    mkdirSync(join(hostHome, '.codex'), { recursive: true });
    let scopeRef!: Record<string, any>;
    const h = buildSpawnScope({
      root,
      hostHome,
      detectTtadkSupportsDefaultModel: async () => {
        scopeRef.cliSpawnGeneration += 1;
        return true;
      },
    });
    scopeRef = h.scope;

    await expect(h.spawnCliBody({
      type: 'init',
      sessionId: 'sess-ttadk-superseded',
      chatId: 'oc_1',
      rootMessageId: 'om_1',
      workingDir: h.work,
      cliId: 'codex',
      wrapperCli: 'ttadk codex',
      sandbox: 'oncall',
      backendType: 'tmux',
      prompt: 'hi',
      larkAppId: 'cli_ttadk_superseded',
      larkAppSecret: 'sec',
    })).rejects.toBeInstanceOf(TestCliSpawnSupersededError);

    expect(h.builtLaunches).toEqual([]);
  });
});

describe('retired TMates env stripping in real spawnCliBody', () => {
  it('removes TMATES_BOT_PROFILE from inherited and per-bot layers before merge', async () => {
    const root = tmp();
    const hostHome = join(root, 'host');
    mkdirSync(hostHome, { recursive: true });
    const h = buildSpawnScope({ root, hostHome });
    // Inherited daemon env layer carries the legacy profile path + JWT reference.
    h.env.TMATES_BOT_PROFILE = '/ambient/tmates.json';
    // Per-bot bots.json env layer carries its own value.
    h.scope.botInjectedEnv = () => ({ TMATES_BOT_PROFILE: '/private/config/tmates.json', SAFE_KEY: 'ok' });

    const merged: Array<{ base: Record<string, unknown>; botEnv: Record<string, unknown>; effective: Record<string, unknown> }> = [];
    const realBuild = h.scope.buildEffectiveChildEnv;
    h.scope.buildEffectiveChildEnv = (opts: { base: Record<string, unknown>; botEnv: Record<string, unknown> }) => {
      const effective = realBuild(opts);
      merged.push({ base: opts.base, botEnv: opts.botEnv, effective });
      return effective;
    };

    // The spawn body is expected to stop at the stubbed reconcile gate; the env
    // merge happens before that, so a rejection is fine for this assertion.
    await h.spawnCliBody({
      type: 'init',
      sessionId: 'sess-tmates-env',
      chatId: 'oc_1',
      rootMessageId: 'om_1',
      workingDir: h.work,
      cliId: 'codex',
      wrapperCli: 'ttadk codex',
      backendType: 'tmux',
      prompt: 'hi',
      larkAppId: 'cli_tmates_env',
      larkAppSecret: 'sec',
    }).catch(() => undefined);

    expect(merged.length).toBeGreaterThan(0);
    for (const call of merged) {
      expect(call.base.TMATES_BOT_PROFILE).toBeUndefined();
      expect(call.botEnv.TMATES_BOT_PROFILE).toBeUndefined();
      expect(call.effective.TMATES_BOT_PROFILE).toBeUndefined();
      // Unrelated env still flows through.
      expect(call.botEnv.SAFE_KEY).toBe('ok');
    }
  });

  it('keeps the legacy profile out of the generated Claude settings file', async () => {
    const root = tmp();
    const hostHome = join(root, 'host');
    mkdirSync(hostHome, { recursive: true });
    const h = buildSpawnScope({ root, hostHome });
    h.scope.botInjectedEnv = botInjectedEnv;
    const claudeDataDir = join(root, 'claude-home');
    const actual = createClaudeCodeAdapter();
    const buildArgsCalls: unknown[] = [];
    h.scope.createCliAdapterSync = () => {
      return {
      ...actual,
      buildArgs: (options: unknown) => {
        buildArgsCalls.push(options);
        return actual.buildArgs(options as never);
      },
      resolvedBin: '/usr/bin/true',
      claudeDataDir,
      supportsReadIsolation: true,
      supportsProgramStatus: false,
    }};
    h.scope.nativeStatusRelayAvailable = () => false;
    h.scope.claudeJsonlPathForSession = claudeJsonlPathForSession;
    h.scope.sessionReadyHookCommand = () => '';
    h.scope.userPromptHookCommand = () => '';
    h.scope.claudeStopFailureHookCommand = () => '';
    h.scope.claudeCompactionHookCommand = () => '';
    h.scope.statuslineHookCommand = () => '';
    h.scope.resolveShadowedStatusLine = () => ({ command: '' });

    await h.spawnCliBody({
      type: 'init',
      sessionId: 'sess-tmates-claude-settings',
      chatId: 'oc_1',
      rootMessageId: 'om_1',
      workingDir: h.work,
      cliId: 'claude-code',
      env: { TMATES_BOT_PROFILE: '/private/config/tmates.json', SAFE_KEY: 'ok' },
      backendType: 'tmux',
      sandbox: 'oncall',
      prompt: 'hi',
      larkAppId: 'cli_tmates_claude_settings',
      larkAppSecret: 'sec',
    }).catch(() => undefined);

    const settingsPath = (buildArgsCalls[0] as { settingsFilePath: string }).settingsFilePath;
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
    expect(settings.env?.TMATES_BOT_PROFILE).toBeUndefined();
    expect(settings.env?.SAFE_KEY).toBe('ok');
  });
});
