import { describe, expect, it, vi } from 'vitest';
import { loadDaemonFunction } from './helpers/daemon-function-harness.js';
import { capPersonalBridgeExecutionText } from '../src/core/personal-substitute-inbound.js';
import { classifySlash, isCommandDecision } from '../src/core/command-router.js';
import { PLUGIN_IM_USER_BRIDGE_INBOUND_MAX_TEXT_LENGTH as CAP } from '../src/core/plugins/im-user-bridge/protocol.js';

function routingScope(captured: Record<string, any>) {
  return {
    capPersonalBridgeExecutionText,
    classifySlash,
    isCommandDecision,
    resolveOpeningSessionTransport: () => 'tmux',
    resolvePassthroughCommands: () => new Set(['/goal']),
    passthroughForSender: (commands: Set<string>) => commands,
    coldStartPassthroughCommands: () => new Set(['/goal']),
    sessionDelegatedSlashCommands: () => new Set(),
    pluginCommandsForRouting: () => new Map(),
    multilineCommandsForRouting: () => new Set(),
    evaluateTalk: () => ({ allowed: true, reason: 'allowed' }),
    evaluateBotTalk: () => ({ allowed: true, reason: 'allowed' }),
    buildCollabRoutingEvent: () => ({}),
    collabGateAdmissionDecision: () => ({ block: false }),
    grantRestrictedSlashCommandText: () => undefined,
    blockedPassthroughCommandReply: () => undefined,
    unsupportedForwardedFastReply: () => undefined,
    blockedLeadingTextReply: () => undefined,
    isRemoteRunnerSessionCli: () => false,
    passthroughRequiresArgsReply: () => undefined,
    commandDepsForInvocation: () => ({ sessionReply: vi.fn(async () => undefined) }),
    startInitialPassthroughSession: vi.fn(async (args: any) => { captured.coldStart = args; }),
    handleCommand: vi.fn(async () => { captured.closeCalls = (captured.closeCalls ?? 0) + 1; }),
    canRunDaemonCommand: () => true,
    config: { session: { dataDir: '/tmp/personal-bridge-test' }, daemon: { backendType: 'tmux' } },
    botAcceptsSlashFromBots: () => true,
  };
}

function newTopicSlash(text: string, personalBridgeInbound = true) {
  return {
    ctx: { personalBridgeInbound },
    data: { sender: { sender_id: { open_id: 'ou_owner' }, sender_type: 'user' }, message: {} },
    larkAppId: 'cli_target', chatId: 'oc_direct', chatType: 'p2p', scope: 'chat',
    anchor: 'oc_direct', messageId: 'om_inbound', replyAnchorId: 'om_inbound',
    parsed: { messageId: 'om_inbound', content: text, mentions: [], senderType: 'user' },
    resources: [], cmdContent: text,
    senderOpenId: 'ou_owner', senderUnionId: 'on_owner',
    teamTrustUnionId: undefined, teamTrustAppId: undefined,
    isBotSenderType: false, isForeignBotSender: false,
    substituteTrigger: undefined, forceTopic: null, forceTopicMode: 'default',
    botCfg: { cliId: 'claude' },
  };
}

describe('personal bridge execution cap after full command classification', () => {
  it.each([
    ['executeNewTopicSlash', true], ['executeNewTopicSlash', false],
    ['executeThreadSlash', true], ['executeThreadSlash', false],
  ] as const)('keeps /queue native P2P distinct from ordinary bridge traffic in %s (native=%s)', async (name, native) => {
    const command = '/queue follow up';
    const routed = { sessionReply: vi.fn() };
    const commandDepsForInvocation = vi.fn((_input: { messageId: string; nativeP2pSubstituteInbound?: true }) => routed);
    const scope = {
      ...routingScope({}),
      commandDepsForInvocation,
      activeSessions: new Map([['route-key', { session: { cliId: 'codex-app', status: 'active' }, worker: { killed: false } }]]),
      sessionKey: () => 'route-key',
      mentionOpeningBotConfig: () => ({ cliId: 'codex-app' }),
      getBot: () => ({ config: { cliId: 'codex-app' } }),
      deriveSessionPhase: () => 'running',
      isResumeRecoveryPlaceholder: () => false,
      isRemoteBackendSession: () => false,
      isPiDmResetRouteSurface: () => false,
      isSyntheticPiDmResetTurn: () => false,
      pendingTopicRepoRecoveryByOwner: () => false,
    };
    const execute = loadDaemonFunction(name, scope);
    const slash = newTopicSlash(command);
    expect(await execute({
      ...slash, ctx: { ...slash.ctx, ...(native ? { nativeP2pSubstituteInbound: true } : {}) },
      routingChatId: slash.chatId, getThreadSender: vi.fn(), botSteerRequested: false,
    })).toBe(true);
    const invocation = commandDepsForInvocation.mock.calls[0][0];
    expect(invocation.messageId).toBe(slash.parsed.messageId);
    expect(invocation.nativeP2pSubstituteInbound === true).toBe(native);
    expect(scope.handleCommand).toHaveBeenCalledWith('/queue', slash.anchor,
      expect.objectContaining({ messageId: slash.parsed.messageId }), routed, slash.larkAppId, undefined, expect.anything());
  });

  it('caps new-topic cold-start raw content only after the full /goal decision', async () => {
    const full = '/goal ' + 'G'.repeat(CAP + 6000);
    const captured: Record<string, any> = {};
    const execute = loadDaemonFunction('executeNewTopicSlash', routingScope(captured));
    const handled = await execute(newTopicSlash(full));
    expect(handled).toBe(true);
    expect(captured.coldStart.commandContent).not.toBe(full);
    expect(Array.from(captured.coldStart.commandContent)).toHaveLength(CAP);
    expect(captured.coldStart.commandContent.startsWith('/goal ')).toBe(true);
  });

  it('leaves non-bridge cold-start content unchanged', async () => {
    const full = '/goal ' + 'G'.repeat(CAP + 6000);
    const captured: Record<string, any> = {};
    const execute = loadDaemonFunction('executeNewTopicSlash', routingScope(captured));
    await execute(newTopicSlash(full, false));
    expect(captured.coldStart.commandContent).toBe(full);
  });

  it('does not invoke close handling for a full multiline discussion', async () => {
    const full = '/close ' + 'x'.repeat(CAP + 21) + '\n/do-not-close';
    const captured: Record<string, any> = {};
    const execute = loadDaemonFunction('executeNewTopicSlash', routingScope(captured));
    const handled = await execute(newTopicSlash(full));
    expect(handled).toBe(false);
    expect(captured.closeCalls).toBeUndefined();
    expect(captured.coldStart).toBeUndefined();
  });

  it('caps existing-thread passthrough after classifying the full command', async () => {
    const full = '/goal ' + 'G'.repeat(CAP + 6000);
    const delivered: any[] = [];
    const ds = {
      session: { cliId: 'claude', status: 'active' }, worker: { killed: false }, initConfig: {},
    };
    const captured: Record<string, any> = {};
    const scope = {
      ...routingScope(captured),
      activeSessions: new Map([['route-key', ds]]),
      sessionKey: () => 'route-key',
      mentionOpeningBotConfig: () => ({ cliId: 'claude' }),
      getBot: () => ({ config: { cliId: 'claude' } }),
      deriveSessionPhase: () => 'running',
      isResumeRecoveryPlaceholder: () => false,
      isRemoteBackendSession: () => false,
      hasQueuedActivationAdmissionGate: () => false,
      hasCurrentDurableRawInputDispatch: () => false,
      hasCurrentDurableRawInputPreparation: () => false,
      fastToggleUnsupportedBackend: () => false,
      framedChatCompactBusy: () => false,
      shouldColdResumeDormantPassthrough: () => false,
      deliverPassthroughToExistingSession: vi.fn((...args: any[]) => { delivered.push(args); }),
      // Pi DM reset is a separate opt-in path; this execution-cap test does not exercise it.
      isPiDmResetRouteSurface: () => false,
      isSyntheticPiDmResetTurn: () => false,
      maybeHandlePiDmResetSlash: async () => false,
    };
    const execute = loadDaemonFunction('executeThreadSlash', scope);
    const handled = await execute({
      ctx: { personalBridgeInbound: true }, data: { message: { chat_id: 'oc_direct' }, sender: {} },
      larkAppId: 'cli_target', scope: 'chat', anchor: 'oc_direct', replyRootId: undefined,
      parsed: { messageId: 'om_inbound', content: full, mentions: [], senderType: 'user' },
      resources: [], cmdContent: full, routingChatId: 'oc_direct', chatType: 'p2p', chatId: 'oc_direct',
      senderOpenId: 'ou_owner', senderUnionId: 'on_owner', teamTrustUnionId: undefined,
      teamTrustAppId: undefined, isBotSenderType: false, isForeignBotSender: false,
      substituteTrigger: undefined, getThreadSender: vi.fn(), botSteerRequested: false,
    });
    expect(handled).toBe(true);
    expect(delivered).toHaveLength(1);
    expect(Array.from(delivered[0][2])).toHaveLength(CAP);
  });

  it('caps cascade raw items at the actual delivery call', async () => {
    const full = '/goal ' + 'G'.repeat(CAP + 6000);
    const delivered: any[] = [];
    const ds = { cliReadyGeneration: 1, cascadeDeferred: undefined, session: { cliId: 'claude' } };
    const run = loadDaemonFunction('runPassthroughCascade', {
      capPersonalBridgeExecutionText,
      waitForCliIdle: async () => 'idle',
      localeForBot: () => 'zh-CN',
      tr: () => 'notice',
      sessionReply: vi.fn(async () => undefined),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      framedChatCompactBusy: () => false,
      getBot: () => ({ config: { cliId: 'claude' } }),
      deliverPassthroughToExistingSession: vi.fn((...args: any[]) => { delivered.push(args); }),
      handleThreadReply: vi.fn(async () => undefined),
    });
    await run({
      ds, items: [{ kind: 'passthrough', cmd: '/goal', content: full }],
      anchor: 'oc_direct', larkAppId: 'cli_target', data: {}, ctx: { personalBridgeInbound: true },
      parsed: { messageId: 'om_inbound', mentions: [] }, senderIsBot: false, substitute: false,
    });
    expect(delivered).toHaveLength(1);
    expect(Array.from(delivered[0][2])).toHaveLength(CAP);
  });
});
