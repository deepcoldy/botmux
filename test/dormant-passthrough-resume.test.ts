import { describe, expect, it, vi } from 'vitest';
import { deriveSessionPhase } from '../src/core/session-phase.js';
import type { DaemonSession } from '../src/core/types.js';
import { loadDaemonFunction } from './helpers/daemon-function-harness.js';

function dormantSession(): DaemonSession {
  return {
    session: {
      sessionId: 'sess-dormant-raw',
      chatId: 'oc_dormant_raw',
      rootMessageId: 'om_dormant_raw',
      title: 'dormant raw',
      status: 'active',
      createdAt: new Date().toISOString(),
      cliId: 'codex',
      sessionLifecycle: 'suspended',
      suspendedColdResume: true,
    },
    worker: null,
    hasHistory: true,
  } as unknown as DaemonSession;
}

describe('dormant raw passthrough eligibility', () => {
  const shouldResume = loadDaemonFunction('shouldColdResumeDormantPassthrough', {
    deriveSessionPhase,
    hasQueuedActivationAdmissionGate: (ds: any) => ds.activationGate === true,
    isSessionTransferring: (ds: any) => ds.transferring === true,
    coldStartPassthroughCommands: () => new Set(['/goal']),
  });

  it.each([null, { killed: true }])('accepts a recoverable suspended session with worker=%o', worker => {
    const ds = dormantSession();
    ds.worker = worker as any;
    expect(shouldResume(ds, '/goal', 'cli_test', 'codex')).toBe(true);
  });

  it.each([
    ['a live worker', (ds: any) => { ds.worker = { killed: false }; }],
    ['closed status', (ds: any) => { ds.session.status = 'closed'; }],
    ['repo selection', (ds: any) => { ds.pendingRepo = true; }],
    ['worktree creation', (ds: any) => { ds.worktreeCreating = true; }],
    ['repo commit in flight', (ds: any) => { ds.pendingRepoCommitInFlight = true; }],
    ['dashboard queue ownership', (ds: any) => { ds.session.queued = true; }],
    ['an initial start claim', (ds: any) => { ds.initialStartPending = true; }],
    ['a crash diagnostic park', (ds: any) => { ds.crashDiagnosticParked = true; }],
    ['adopt ownership', (ds: any) => { ds.adoptedFrom = { tmuxTarget: 'external:0.0' }; }],
    ['adopt mode config', (ds: any) => { ds.initConfig = { adoptMode: true }; }],
    ['a principal lane', (ds: any) => { ds.session.principalLane = 'principal'; }],
    ['shared-cwd admission', (ds: any) => { ds.session.xpiSharedCwdAdmissionGroupId = 'group'; }],
    ['session transfer', (ds: any) => { ds.transferring = true; }],
    ['queued activation admission', (ds: any) => { ds.activationGate = true; }],
    ['an older raw opening', (ds: any) => { ds.pendingRawInput = '/goal earlier'; }],
    ['an older bundled follow-up', (ds: any) => { ds.pendingFollowUpInput = { userPrompt: 'earlier' }; }],
  ])('keeps the legacy rejection for %s', (_label, mutate) => {
    const ds = dormantSession();
    mutate(ds);
    expect(shouldResume(ds, '/goal', 'cli_test', 'codex')).toBe(false);
  });

  it('does not widen non-cold-start passthrough commands', () => {
    expect(shouldResume(dormantSession(), '/model', 'cli_test', 'codex')).toBe(false);
  });

  it('allows an orphaned pending buffer only for its exact accepted durable turn', () => {
    const ds = dormantSession();
    ds.pendingRawInput = '/goal exact accepted bytes';
    ds.pendingRawTurnId = 'om_exact_turn';
    ds.pendingRawInputForkAccepted = true;
    expect(shouldResume(ds, '/goal', 'cli_test', 'codex')).toBe(false);
    expect(shouldResume(ds, '/goal', 'cli_test', 'codex', {
      replayAcceptedPendingRawTurnId: 'om_other_turn',
    })).toBe(false);
    expect(shouldResume(ds, '/goal', 'cli_test', 'codex', {
      replayAcceptedPendingRawTurnId: 'om_exact_turn',
    })).toBe(true);
    ds.pendingRawInputForkAccepted = undefined;
    expect(shouldResume(ds, '/goal', 'cli_test', 'codex', {
      replayAcceptedPendingRawTurnId: 'om_exact_turn',
    })).toBe(false);
  });
});

function executeScope(overrides: Record<string, unknown> = {}) {
  const sessionReply = vi.fn(async () => undefined);
  const reenter = vi.fn(async () => undefined);
  const deliver = vi.fn(() => true);
  const ds = dormantSession();
  const scope = {
    activeSessions: new Map([['route-key', ds]]),
    sessionKey: () => 'route-key',
    capPersonalBridgeExecutionText: (_ctx: unknown, text: string) => text,
    classifySlash: () => ({ kind: 'passthrough', cmd: '/goal', content: '/goal', delivery: 'to_session' }),
    isCommandDecision: () => true,
    deriveSessionPhase,
    isResumeRecoveryPlaceholder: () => false,
    isRemoteBackendSession: () => false,
    resolveOpeningSessionTransport: () => 'terminal',
    resolvePassthroughCommands: () => new Set(['/goal']),
    passthroughForSender: (commands: Set<string>) => commands,
    coldStartPassthroughCommands: () => new Set(['/goal']),
    sessionDelegatedSlashCommands: () => new Set(),
    pluginCommandsForRouting: () => new Map(),
    multilineCommandsForRouting: () => new Set(),
    mentionOpeningBotConfig: () => ({ cliId: 'codex' }),
    getBot: () => ({ config: { cliId: 'codex' } }),
    botAcceptsSlashFromBots: () => true,
    evaluateTalk: () => ({ allowed: true, reason: 'allowed' }),
    evaluateBotTalk: () => ({ allowed: true, reason: 'allowed' }),
    buildCollabRoutingEvent: () => ({}),
    collabGateAdmissionDecision: () => ({ block: false }),
    grantRestrictedSlashCommandText: () => undefined,
    commandDepsForInvocation: () => ({ sessionReply }),
    effortTaskFingerprint: () => 'effort-fingerprint',
    effortTaskReplayFor: () => undefined,
    isRemoteRunnerSessionCli: () => false,
    remoteRunnerPassthroughReplyKey: () => 'daemon.remote_runner_passthrough',
    passthroughRequiresArgsReply: () => undefined,
    hasQueuedActivationAdmissionGate: () => false,
    hasCurrentDurableRawInputDispatch: () => false,
    hasCurrentDurableRawInputPreparation: () => false,
    fastToggleUnsupportedBackend: () => false,
    framedChatCompactBusy: () => false,
    shouldColdResumeDormantPassthrough: () => true,
    blockedPassthroughCommandReply: () => undefined,
    handleThreadReplyAdmitted: reenter,
    deliverPassthroughToExistingSession: deliver,
    // Pi DM reset is a separate opt-in path; these dormant-entry guards do not exercise it.
    isPiDmResetRouteSurface: () => false,
    isSyntheticPiDmResetTurn: () => false,
    maybeHandlePiDmResetSlash: async () => false,
    markIngressAdmitted: (ctx: any) => { ctx.ingressAdmission = { admitted: true }; },
    config: { session: { dataDir: '/tmp/dormant-raw-test' }, daemon: { backendType: 'tmux' } },
    tr: () => 'remote runner rejected',
    localeForBot: () => 'en',
    tag: () => 'sess-dormant',
    logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
    ...overrides,
  };
  return { ds, sessionReply, reenter, deliver, scope };
}

function slashInput() {
  return {
    ctx: { chatId: 'oc_dormant_raw', messageId: 'om_goal', chatType: 'group', scope: 'thread', anchor: 'om_dormant_raw', larkAppId: 'cli_test' },
    data: { message: { chat_id: 'oc_dormant_raw' }, sender: { sender_type: 'user' } },
    larkAppId: 'cli_test', scope: 'thread', anchor: 'om_dormant_raw', replyRootId: undefined,
    parsed: { messageId: 'om_goal', content: '/goal', mentions: [], senderType: 'user' },
    resources: [], cmdContent: '/goal', routingChatId: 'oc_dormant_raw', chatType: 'group', chatId: 'oc_dormant_raw',
    senderOpenId: 'ou_user', senderUnionId: undefined, teamTrustUnionId: undefined, teamTrustAppId: undefined,
    isBotSenderType: false, isForeignBotSender: false, substituteTrigger: undefined, getThreadSender: vi.fn(),
  };
}

describe('dormant raw passthrough pre-wake guards', () => {
  it('keeps the remote-runner rejection and never re-enters admission', async () => {
    const { sessionReply, reenter, deliver, scope } = executeScope({
      isRemoteRunnerSessionCli: () => true,
      shouldColdResumeDormantPassthrough: () => { throw new Error('wake eligibility must not be reached'); },
    });
    const execute = loadDaemonFunction('executeThreadSlash', scope);
    expect(await execute(slashInput())).toBe(true);
    expect(sessionReply).toHaveBeenCalledWith('om_dormant_raw', 'remote runner rejected', 'text', 'cli_test');
    expect(reenter).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
  });

  it('keeps the required-arguments rejection and never re-enters admission', async () => {
    const { sessionReply, reenter, deliver, scope } = executeScope({
      passthroughRequiresArgsReply: () => 'arguments required',
    });
    const execute = loadDaemonFunction('executeThreadSlash', scope);
    expect(await execute(slashInput())).toBe(true);
    expect(sessionReply).toHaveBeenCalledWith('om_dormant_raw', 'arguments required', 'text', 'cli_test');
    expect(reenter).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
  });

  it('suppresses a durable retry after the same live worker accepted the raw IPC', async () => {
    const { ds, reenter, deliver, scope } = executeScope({
      hasCurrentDurableRawInputDispatch: () => true,
    });
    ds.worker = { killed: false } as any;
    const execute = loadDaemonFunction('executeThreadSlash', scope);
    const input: any = slashInput();
    input.ctx.durablePrimaryDispatch = { attempt: 8, signal: new AbortController().signal };

    expect(await execute(input)).toBe(true);

    expect(reenter).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    expect(input.ctx.ingressAdmission).toEqual({ admitted: true });
    expect(input.ctx.durablePrimaryDispatch.admissionEvidence).toBeUndefined();
  });

  it('rechecks the blocked-command guard before waking', async () => {
    const { sessionReply, reenter, deliver, scope } = executeScope({
      blockedPassthroughCommandReply: () => 'command blocked',
    });
    const execute = loadDaemonFunction('executeThreadSlash', scope);
    expect(await execute(slashInput())).toBe(true);
    expect(sessionReply).toHaveBeenCalledWith('om_dormant_raw', 'command blocked', 'text', 'cli_test');
    expect(reenter).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
  });
});
