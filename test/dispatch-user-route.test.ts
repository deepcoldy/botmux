import { recordCrossChatFollowThreadBinding, recordDispatchFollowThread, crossChatFollowThreadPath, persistCrossChatFollowThreadOffBeforeProvider } from '../src/services/cross-chat-follow-thread-store.js';
import { resolveCrossChatFollowedThread } from '../src/services/cross-chat-thread-binding.js';
import { capabilityOn } from '../src/services/trigger-user-auth.js';
import { answerDispatchTaskConsent, assertDispatchTaskApproved, confirmDispatchTask, deliverApprovedDispatchTask, deliverStickyDispatchWithUser, readTaskBinding, TASK_CONSENT_ACTION } from '../src/im/lark/dispatch-task-consent.js';
import { createDispatchReportBinding } from '../src/core/dispatch-report-binding.js';
import { messageSenderUnionIdFromDetail } from '../src/im/lark/client.js';
import { matchingScheduleBotGrant, botScheduleAuthority } from '../src/core/schedule-bot-grant.js';
/** Executes the production IPC handler with platform/network seams replaced. */
import { readFileSync, mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
let taskReadHook: (() => void) | undefined;
vi.mock('node:fs/promises', async () => {
  const { promises: original } = await import('node:fs');
  const readFile = original.readFile.bind(original);
  return { ...original, readFile: ((...args: Parameters<typeof original.readFile>) => {
    const hook = taskReadHook;
    taskReadHook = undefined;
    hook?.();
    return readFile(...args);
  }) as typeof original.readFile };
});
import { authorityForDispatch, resolveDispatchSenderUnionId, directHumanForDispatchOnly, dispatchCallerFromReply, deliverDispatchWithUser, resolveDispatchUser, scheduleCreateCapabilities, DISPATCH_USER_DELIVERY_MAX_BYTES } from '../src/core/dispatch-user-delegation.js';
import { beginReplyTargetTurn, fallbackTurnId, frozenReplyContextForTurn, pickTurnReplyTarget, resolveInboundReplySenderIdentity } from '../src/core/reply-target.js';
import { deliverWithDispatchTurnProtocol, dispatchTurnProtocolStorePath, resolveDispatchTurnProtocol, selectDispatchKickoffContent, renderDispatchTurnProtocol } from '../src/core/dispatch-turn-protocol.js';
import { authorizeSessionScopedIpc } from '../src/core/daemon-ipc-session-auth.js';
import { readJsonBody, JsonBodyTooLargeError } from '../src/core/dashboard-ipc-server.js';
import { decideQueuedReadyTransition } from '../src/core/queued-ready-transition.js';
import { minimaxCompactQueueSuppressesPromptReady } from '../src/core/inject-queue-policy.js';
import { narrowFramedPassthroughCommands, isCompactCommandContent } from '../src/core/passthrough-commands.js';
import { buildDispatchKickoffDelivery } from '../src/core/dispatch.js';

import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { loadWorkerPoolFunction } from './helpers/worker-pool-function-harness.js';
import { drainTraexRollout } from '../src/services/traex-transcript.js';
import { isStructuredBridgeLifecycleBlockingCli } from '../src/services/structured-bridge-clis.js';
import { isCodexAppCliId } from '../src/adapters/cli/types.js';
import { dispatchOnlyToolsForTurn } from '../src/services/trigger-user-auth.js';
import { allowsPersonalIdentityForTurn } from '../src/core/workflow-event-turn.js';
import { validateCodexAppManagedSendOrigin } from '../src/utils/codex-app-dispatch-ledger.js';
import {
  isDispatchOriginNotSendableError,
  isolatedDispatchOutputSinkAllowed,
  withIsolatedDispatchSinkFence,
} from '../src/core/dispatch-output-sink.js';

const source = ts.createSourceFile('daemon.ts', readFileSync('src/daemon.ts', 'utf8'), ts.ScriptTarget.Latest, true);
const route = source.statements.find(node => ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
  && node.expression.expression.getText(source) === 'ipcRoute'
  && node.expression.arguments[1]?.getText(source) === 'DISPATCH_USER_DELIVERY_ROUTE') as ts.ExpressionStatement;
const handler = (route.expression as ts.CallExpression).arguments[2];
const sourceGuards = ['sourceTopicWriteOptions', 'sessionTopicWriteOptions'].map(name => {
  const declaration = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
  if (!declaration) throw new Error('Missing source guard: ' + name);
  return declaration.getText(source);
}).join('\n');
const code = ts.transpileModule(sourceGuards + '\nconst handler = ' + handler.getText(source), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText;
const secret = 'test-host-secret';
let dataDir: string;
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), 'dispatch-ipc-')); });
afterEach(() => { rmSync(dataDir, { recursive: true, force: true }); });

function harness(overrides: Record<string, unknown> = {}, isHost = false) {
  const ds: any = { larkAppId: 'cli_source', chatId: 'oc_source', session: { sessionId: 'source-session' },
    managedTurnOrigin: { capability: 'c'.repeat(64), turnId: 'om_human', dispatchAttempt: 1 },
    activeInteractiveTurn: { turnId: 'om_human', caller: {
      senderType: 'user', requestLarkAppId: 'cli_source', requestUserOpenId: 'ou_alice', requestUserUnionId: 'on_alice',
    } },
  };
  const body = { sessionId: 'source-session', originCapability: 'c'.repeat(64), originTurnId: 'om_human',
    rootId: 'om_root', chatId: 'oc_target', content: '{"zh_cn":{"content":[]}}', targetAppIds: ['cli_target'], ...overrides };
  const send = vi.fn(async () => 'om_kickoff');
  const resolveUnionIdFromOpenId = vi.fn(async () => 'on_alice');
  const scope: any = {
    recordDispatchFollowThread, capabilityOn, readJsonBody: async () => body, DISPATCH_USER_DELIVERY_MAX_BYTES, JsonBodyTooLargeError,
    findActiveBySessionId: (id: string) => id === ds.session.sessionId ? ds : undefined,
    authorizeSessionScopedIpc, isTrustedHostIpcRequest: () => isHost, selfDaemonLarkAppId: 'cli_source',
    validateCodexAppManagedSendOrigin, isCodexAppCliId,
    isolatedDispatchOutputSinkAllowed, withIsolatedDispatchSinkFence, isDispatchOriginNotSendableError,
    jsonRes: (_res: unknown, status: number, value: any) => ({ status, value }),
    lookupMessageChatId: vi.fn(async () => 'oc_target'), readGroupCollaborationMode: () => undefined,
    evaluateProjectDispatchPolicy: vi.fn(() => ({ ok: true })),
    getBot: () => ({ config: { triggerUserAuth: { enabled: true, tools: ['bytedcli'] } } }),
    allowsPersonalIdentityForTurn,
    dispatchUserForTurn: vi.fn(async () => undefined),
    targetUserForDelegation: vi.fn(async () => 'ou_alice_target'),
    fallbackTurnId, frozenReplyContextForTurn,
    authorityForDispatch, resolveDispatchSenderUnionId, scheduleCreateCapabilities, directHumanForDispatchOnly, dispatchCallerFromReply, dispatchOnlyToolsForTurn,
    pickTurnReplyTarget: () => undefined,
    matchingScheduleBotGrant, botScheduleAuthority,
    readGlobalConfig: () => ({ scheduleDelegation: { createEnabled: true } }),
    getDashboardAdminOpenIds: () => ['ou_alice'],
    resolveMessageSenderUnionId: vi.fn(async () => null),
    resolveUnionIdFromOpenId, replyMessage: send, deliverDispatchWithUser, deliverApprovedDispatchTask, deliverStickyDispatchWithUser, assertDispatchTaskApproved,
    dispatchConsentCardAvailable: async () => true,
    selectDispatchKickoffContent, deliverWithDispatchTurnProtocol, isRegisteredDispatchRoot: () => true,
    config: { session: { dataDir } }, loadOrCreateDispatchReportBindingSecret: () => secret,
    readDispatchRegistryLoose: () => ({}),
    logger: { info: vi.fn(), warn: vi.fn() },
  };
  const run = new Function('scope', 'with (scope) { ' + code + '; return handler; }')(scope);
  return { ds, scope, send, body, run: (req: unknown = {}) => run(req, {}) };
}
const read = () => resolveDispatchUser({ dataDir, secret, appId: 'cli_target', chatId: 'oc_target', rootId: 'om_root', turnId: 'om_kickoff', waitMs: 0 });

// Execute the production entry that creates the reply registry, then let the
// real dispatch IPC handler consume it after the live caller has gone away.
function daemonEntry(name: string, scope: Record<string, unknown>): any {
  const declaration = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
  if (!declaration) throw new Error('Missing production entry: ' + name);
  const entryCode = ts.transpileModule(declaration.getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  return new Function('scope', `with (scope) { ${entryCode}; return ${name}; }`)(scope);
}

function restoreEntryCallerForDispatch(h: ReturnType<typeof harness>, turnId: string): void {
  h.ds.managedTurnOrigin.turnId = turnId;
  h.body.originTurnId = turnId;
  h.ds.activeInteractiveTurn = undefined;
  h.scope.pickTurnReplyTarget = pickTurnReplyTarget;
  h.scope.resolveMessageSenderUnionId.mockResolvedValue('on_from_message');
  h.scope.resolveUnionIdFromOpenId.mockResolvedValue(null);
}

async function expectEntrySenderSigned(h: ReturnType<typeof harness>, messageId: string): Promise<void> {
  expect((await h.run()).status).toBe(200);
  expect(h.scope.resolveMessageSenderUnionId).toHaveBeenCalledExactlyOnceWith('cli_source', messageId);
  expect(h.scope.resolveUnionIdFromOpenId).not.toHaveBeenCalled();
  expect((await read())?.authority).toMatchObject({ openId: 'ou_alice', unionId: 'on_from_message' });
}

async function submitQueuedFollowUp(h: ReturnType<typeof harness>, messageId: string): Promise<void> {
  h.ds.worker = { killed: false };
  h.ds.session.workerGeneration = 1;
  h.ds.session.cliSessionId = 'native';
  const submit = daemonEntry('submitQueuedMessage', {
    activeSessions: new Map([['session-key', h.ds]]), activeSessionKey: () => 'session-key',
    senderIsBotTriState: () => false, isKnownPeerBot: () => false,
    canTalk: () => true,
    config: h.scope.config, resolveSender: async () => ({ name: 'Alice' }),
    getBot: () => ({ config: { botName: 'source', botOpenId: 'ou_bot' } }),
    buildFollowUpCliInput: () => 'queued-input', sessionPromptInjection: () => undefined,
    beginReplyTargetTurn, resolveInboundReplySenderIdentity, noteTurnReceived: async () => {},
    trustedCallerForInboundTurn: async () => ({
      senderType: 'user', requestLarkAppId: 'cli_source', requestUserOpenId: 'ou_alice',
    }),
    sendWorkerInput: () => true, beginNewTurn: () => {}, rememberLastCliInput: () => {},
    markSessionActivity: () => {}, sessionStore: { updateSession: () => {} },
  });
  expect(await submit(h.ds, {
    messageId, senderId: 'ou_alice', senderType: 'user', mentions: [], threadId: 'omt_thread',
  }, 'queued follow-up', { mode: 'thread', rootMessageId: 'om_root' })).toBe(true);
}

function deliverPassthrough(h: ReturnType<typeof harness>, messageId: string, turnId?: string): void {
  h.ds.worker = { killed: false };
  const deliver = daemonEntry('deliverPassthroughToExistingSession', {
    isSessionTransferring: () => false, sessionStore: { updateSession: () => {} },
    getBot: () => ({ config: {} }),
    buildTurnParticipants: () => ({ participants: [{ openId: 'ou_alice', isBot: false }], incomplete: false }),
    beginReplyTargetTurn, resolveInboundReplySenderIdentity, isLocalCliCommand: () => false,
    invalidateIdleAutoCompactRetryForTurn: () => ({ changed: false }),
    sendWorkerSessionInput: () => true, trustedSessionController: () => undefined,
    mojoLivePatchForSession: () => undefined, beginNewTurn: () => {}, markPassthroughActivity: () => {},
    // PR #4426 added the modal/disable guards at the top of the extracted
    // delivery function; this harness exercises delivery mechanics with the
    // guards neutralized (guard behavior is covered via the real exported
    // seam in test/antigravity-passthrough-guard.test.ts).
    blockedPassthroughCommandReply: () => undefined,
    passthroughRequiresArgsReply: () => undefined,
    // The accepted passthrough fences its raw input (card command queue).
    rawInputFenceFor: loadWorkerPoolFunction('rawInputFenceFor', {}),
    // The delivery fence resolves narrow framed /compact support from the same
    // table as production; this harness session has no cliId, so it returns [].
    narrowFramedPassthroughCommands,
    // The extracted delivery function classifies `/compact` for the
    // noAnswerRequired branch; production import is the same leaf module.
    isCompactCommandContent,

    logger: { info: vi.fn(), warn: vi.fn() },
  });
  expect(deliver(h.ds, '/compact', '/compact', 'om_root', 'cli_source', {
    messageId, replyRootId: 'om_root', senderOpenId: 'ou_alice', senderIsBot: false,
    substitute: false, inThread: true, ...(turnId ? { turnId } : {}),
  })).toBe(true);
}

// Run the actual worker screen-ready gate against a real transcript queue.
// Stop at its release boundary: the remainder only schedules UI/input work.
const workerSource = ts.createSourceFile('worker.ts', readFileSync('src/worker.ts', 'utf8'), ts.ScriptTarget.Latest, true);
const readyCode = ts.transpileModule(['hasStructuredLifecycleBlock', 'traexFirstPromptViewportRejects', 'nativeSessionForkPending', 'holdForNativeSessionFork', 'markPromptReady'].map(name => {
  const node = workerSource.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
  if (!node) throw new Error(`missing worker function ${name}`);
  return node.getText(workerSource);
}).join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
function screenReady(queue: CodexBridgeQueue, cliId = 'traex', quotaPending: unknown = undefined) {
  const released = Symbol('released');
  const release = vi.fn(() => { throw released; });
  const scope = {
    workerSessionEventScope: undefined,
    minimaxCompactQueueSuppressesPromptReady, pendingRawInputs: [],
    lastInitConfig: { cliId }, codexBridgeQueue: queue, isStructuredBridgeLifecycleBlockingCli, isCodexAppCliId,
    rpcTurnsAwaitingActivation: new Set(), rpcLifecycleFailClosedOwners: new Set(), rpcTerminalHydrationOwners: new Set(),
    idleDetector: { isStartupPending: () => false, reset: vi.fn(), isReadyEvidenceWeak: () => false },
    remoteRunnerRecoveredTurnInFlight: false,
    traexQuotaPending: quotaPending,
    bareShellLaunchBlocked: false, currentInputDeliveryQuarantine: () => false,
    currentPostTerminalInputFence: () => false, isPromptReady: false,
    stopStructuredStartGraceRecheck: vi.fn(), cliRestartInProgress: false, cliSubmissionInFlight: null,
    // This fixture exercises lifecycle/delegation, not a live process tree.
    // Root refresh and publication are covered by worker-codex-execution-root.
    currentCodexObservedPid: vi.fn(),
    // markPromptReady calls this module-level let unconditionally (optional
    // chaining only guards nullish VALUES, not an identifier missing from a
    // bare `with(scope)` object); the sandbox leaf path has its own suite.
    refreshSandboxedCliLeafAttestation: undefined,
    // AGY folded background hold (worker.ts module-level let). The rework reads
    // it at the top of markPromptReady; undefined keeps the `hold && ...` guard
    // false and short-circuits before the retain helper is referenced.
    antigravityFoldedBackgroundHold: undefined,
    // Shared-thread attach ACK/retry state (worker.ts module-level let).
    // markPromptReady reads it unconditionally at the top; this fixture never
    // sets sharedThreadDefaults, so the retry block stays inert, but the
    // identifier must exist in the bare `with(scope)` sandbox.
    sharedThreadAttachConfirmationPending: undefined,
    stopBusyPatternIdleProbe: vi.fn(), readyGate: { shouldHold: () => false },
    // markPromptReady consults the Pi submit-ready gate; this harness drives
    // TRAE/Codex lifecycle boundaries and never arms the Pi gate, so the hold
    // is inert (the identifier must exist in the with(scope) sandbox).
    piSubmitReadyGate: { shouldHold: () => false },
    // markPromptReady's busy-deferral bookkeeping (worker.ts module-level
    // symbols in the real process): this fixture asserts lifecycle/release
    // boundaries, so the throttle stays quiet and the bookkeeping is stubbed.
    busyReadyLogThrottle: { shouldLog: () => false },
    warnPromptReadySkipped: vi.fn(),
    busyReadyDeferral: { clear: vi.fn() },
    cancelTurnTerminalReadyRecovery: vi.fn(),
    forceReadyAfterTurnTerminal: false,
    currentBotmuxTurnId: undefined,
    awaitingPostSessionStartPromptEvidence: false, isSettlingFirstFlush: false,
    freshnessInputQueue: { onPromptReady: () => 'continue' }, spawnArgvTurnStartGateHolds: () => false,
    spawnArgvInitialPromptBusy: false, ptyOutputGeneration: { snapshot: () => 1 },
    backgroundTaskTracker: { pendingTurnAgents: () => 0 },
    structuredRejectedReadyEvidenceGeneration: undefined, log: vi.fn(),
    scheduleStructuredStartGraceRecheck: vi.fn(), flushQueuedInputAfterTurnStartEvidence: vi.fn(),
    // These cases all run AFTER the first prompt was admitted
    // (awaitingFirstPrompt:false below), so the cold-resume stale-turn release
    // is inert by its first guard; stub it like the other module boundaries.
    releaseInterruptedStructuredBridgeOnFirstPrompt: vi.fn(),
    durableTurnInFlight: false, preserveActiveTurnAuthorityForReady: false,
    releaseActiveTurnAuthority: release,
    queuedTurnAdvanceConsumedForPrompt: undefined, queuedTypeAheadTurns: [],
    syncQueuedTurnsFromMarkerDisk: () => false,
    decideQueuedReadyTransition,
    // These cases drive a turn already in flight, so the first prompt has been
    // admitted; the traex viewport veto (covered by the startup integration
    // suite) is inert here.
    awaitingFirstPrompt: false,
    // ...and no startup dialog can be up (covered by
    // worker-claude-startup-dialog.integration.test.ts).
    probeStartupBlocker: () => null,
    // These cases run after the first prompt was admitted; the TraeX-only
    // native startup fence (covered by traex-startup-input) is inert here.
    traexNativeStartupInputIsPending: () => false,
    // Secretary v2 settled-turn bookkeeping (worker.ts module-level state):
    // TRAE is not an explicit-turn-terminal CLI, so these stay inert here.
    isExistingAppServerSharedBridge: () => false, codexBridgeFallbackActive: () => false,
    codexRpcEngine: undefined, cliAdapter: undefined, promptReadyDisplacedTurns: [],
    activeTurnAuthority: { snapshot: () => undefined },
    // Native-wake per-frame episode fence (worker.ts module state + helper).
    // These lifecycle cases never arm a native wake, so the episode is absent and
    // the evidence check is permissive; the identifier must exist in the bare
    // with(scope) sandbox because the sliced markPromptReady reads it directly.
    activeNativeWakeEpisodeId: undefined,
    activeNativeWakeReadinessRevision: undefined,
    promptReadinessRevision: 0,
    idleReadinessEvidenceIsCurrent: () => true,
  };
  const run = new Function('scope', `with (scope) { ${readyCode}; return markPromptReady; }`)(scope);
  try { run(); } catch (err) { if (err !== released) throw err; }
  return release.mock.calls.length > 0;
}

describe('cross-chat dispatch follow-up', () => {
  const sourceSession = { sessionId: 'source-session', larkAppId: 'cli_source', chatId: 'oc_source',
    status: 'active', scope: 'chat', rootMessageId: 'oc_source', followThreadEpoch: 'epoch1' } as const;
  const local = { ...sourceSession, sessionId: 'local', chatId: 'oc_target', scope: 'thread', rootMessageId: 'om_root' } as const;
  const resolve = (candidate: string, includeLocal = false) => resolveCrossChatFollowedThread({
    dataDir, larkAppId: sourceSession.larkAppId, chatId: local.chatId, candidateRootIds: [candidate],
    sessions: includeLocal ? [sourceSession, local] : [sourceSession],
  });

  it.each([false, true])('routes actual mentions without creating a report (registered=%s)', async registered => {
    const h = harness();
    h.scope.isRegisteredDispatchRoot = () => registered;
    Object.assign(h.ds.session, sourceSession);
    expect((await h.run()).status).toBe(200);
    for (const candidate of ['om_root', 'om_kickoff']) {
      expect(resolve(candidate)).toMatchObject({ sourceSessionId: sourceSession.sessionId, sourceTurnId: 'om_human',
        followedRootMessageId: 'om_root', sourceReceiptMessageId: 'om_kickoff' });
    }
    expect(resolve('om_root', true)).toBeNull();
    expect(h.send).toHaveBeenCalledOnce();
  });

  it('keeps the newer turn when the first accepted kickoff returns last', async () => {
    const launch = (turnId: string) => {
      const h = harness({ originTurnId: turnId, targetAppIds: [] });
      Object.assign(h.ds.session, sourceSession);
      h.ds.managedTurnOrigin.turnId = h.ds.activeInteractiveTurn.turnId = turnId;
      return h;
    };
    const old = launch('om_old');
    const fresh = launch('om_new');
    const accepted = Promise.withResolvers<void>();
    const receipt = Promise.withResolvers<string>();
    old.send.mockImplementationOnce(() => {
      accepted.resolve();
      return receipt.promise;
    });
    const pending = old.run();
    await accepted.promise;
    fresh.send.mockResolvedValueOnce('om_new_post');
    expect((await fresh.run()).status).toBe(200);
    const admitted = resolve('om_root');
    expect(admitted).toMatchObject({ sourceTurnId: 'om_new', sourceReceiptMessageId: 'om_new_post' });
    receipt.resolve('om_old_post');
    expect((await pending).status).toBe(200);
    expect(resolve('om_root')).toEqual(admitted);
    expect(resolve('om_old_post')).toEqual(admitted);
  });

  it('deduplicates direct launches by operation across A → B → A in one turn', () => {
    const other = { ...sourceSession, sessionId: 'other' };
    const lookup = () => resolveCrossChatFollowedThread({ dataDir, larkAppId: sourceSession.larkAppId,
      chatId: local.chatId, candidateRootIds: ['om_root'], sessions: [sourceSession, other] });
    const launch = (sessionId: string, dispatchId: string, sentAtMs: number) => {
      expect(recordDispatchFollowThread({ dataDir, sessionId, dispatchId, sentAtMs,
        sourceTurnId: 'om_same', followThreadEpoch: sourceSession.followThreadEpoch,
        targetChatId: local.chatId, messageId: 'om_root' })).toBe(true);
    };
    launch(sourceSession.sessionId, 'a1', 1000);
    launch(other.sessionId, 'b1', 2000);
    launch(sourceSession.sessionId, 'a1', 2500);
    expect(lookup()?.sourceSessionId).toBe(other.sessionId);
    launch(sourceSession.sessionId, 'a2', 3000);
    expect(lookup()?.sourceSessionId).toBe(sourceSession.sessionId);
    launch(sourceSession.sessionId, 'a2', 4000);
    expect(readFileSync(crossChatFollowThreadPath(dataDir, sourceSession.sessionId), 'utf8').trim().split('\n')).toHaveLength(2);
  });

  it('resolves old parents to the same latest dispatcher as the daemon root recheck', async () => {
    const other = { ...sourceSession, sessionId: 'other', chatId: 'oc_other', rootMessageId: 'oc_other' };
    const activeSessions = new Map([sourceSession, other].map(session => [session.chatId, { ...session, session }]));
    const findCrossChatFollowedThread = daemonEntry('findCrossChatFollowedThread', {
      activeSessions, config: { session: { dataDir } }, resolveCrossChatFollowedThread,
    });
    const isCurrent = daemonEntry('crossChatFollowUpIsCurrent', {
      activeSessions, findCrossChatFollowedThread, sessionKey: (anchor: string) => anchor, logger: { info: vi.fn() },
    });
    const lookup = (candidate = 'om_root') => findCrossChatFollowedThread([candidate], local.chatId, sourceSession.larkAppId);
    const reply = () => ({ larkAppId: sourceSession.larkAppId, messageId: 'om_reply', crossChatThreadFollowUp: lookup('om_post_1') });
    const now = vi.spyOn(performance, 'now');
    try {
      for (const [index, caller] of [sourceSession, other, sourceSession].entries()) {
        now.mockReturnValue(1000 + index);
        const turnId = 'om_human_' + index;
        const h = harness({ sessionId: caller.sessionId, originTurnId: turnId, targetAppIds: [] });
        h.ds.chatId = caller.chatId;
        Object.assign(h.ds.session, caller);
        h.ds.managedTurnOrigin.turnId = h.ds.activeInteractiveTurn.turnId = turnId;
        h.send.mockResolvedValueOnce('om_post_' + index);
        expect((await h.run()).status).toBe(200);
        expect(lookup()).toMatchObject({ sourceSessionId: caller.sessionId, sourceTurnId: turnId });
      }
      expect(resolve('om_post_2')).toMatchObject({ sourceTurnId: 'om_human_2' });
      expect(lookup('om_post_0')).toEqual(lookup());
      const admitted = reply();
      expect(admitted.crossChatThreadFollowUp).toEqual(lookup());
      expect(isCurrent(admitted)).toBe(true);
      expect(resolve('om_post_0', true)).toBeNull();
      expect(recordDispatchFollowThread({ dataDir, sessionId: sourceSession.sessionId, followThreadEpoch: sourceSession.followThreadEpoch,
        targetChatId: local.chatId, targetRootMessageId: local.rootMessageId, messageId: 'om_post_0', sentAtMs: Date.now() })).toBe(true);
      expect(lookup()).toMatchObject({ sourceTurnId: 'om_human_2' });
      persistCrossChatFollowThreadOffBeforeProvider({ dataDir, sessionId: sourceSession.sessionId,
        targetChatId: local.chatId, targetRootMessageId: local.rootMessageId, followThreadEpoch: sourceSession.followThreadEpoch });
      expect(resolve('om_post_2')).toBeNull();
      expect(isCurrent(admitted)).toBe(false);
      expect(recordCrossChatFollowThreadBinding(dataDir, sourceSession.sessionId, {
        sentAtMs: performance.timeOrigin + 2000, deliveryKind: 'detoured_send', targetChatId: local.chatId,
        targetRootMessageId: local.rootMessageId, messageId: 'om_reopen',
        crossChatFollowThread: 'at', followThreadEpoch: sourceSession.followThreadEpoch,
      })).toBe(true);
      expect(reply().crossChatThreadFollowUp).toMatchObject({ sourceReceiptMessageId: 'om_reopen' });
      expect(isCurrent(reply())).toBe(true);
      expect(isCurrent(admitted)).toBe(false);
    } finally { now.mockRestore(); }
  });

  it('preserves an explicit off across dispatch and allows a new epoch', async () => {
    const h = harness();
    Object.assign(h.ds.session, sourceSession);
    persistCrossChatFollowThreadOffBeforeProvider({ dataDir, sessionId: sourceSession.sessionId,
      targetChatId: local.chatId, targetRootMessageId: local.rootMessageId, followThreadEpoch: sourceSession.followThreadEpoch });
    expect((await h.run()).status).toBe(200);
    expect(resolve('om_root')).toBeNull();
    h.ds.session.followThreadEpoch = 'epoch2';
    h.send.mockResolvedValueOnce('om_second');
    expect((await h.run()).status).toBe(200);
    expect(resolveCrossChatFollowedThread({ dataDir, larkAppId: sourceSession.larkAppId, chatId: local.chatId,
      candidateRootIds: ['om_root'], sessions: [h.ds.session] })).toMatchObject({ followThreadEpoch: 'epoch2' });
  });

  it('does not bind same-chat or rejected writes', async () => {
    const h = harness();
    h.ds.chatId = local.chatId;
    expect((await h.run()).status).toBe(200);
    h.ds.chatId = sourceSession.chatId;
    h.send.mockRejectedValueOnce(new Error('rejected'));
    expect((await h.run()).status).toBe(502);
    expect(() => readFileSync(crossChatFollowThreadPath(dataDir, sourceSession.sessionId))).toThrow(/ENOENT/);
  });

  it('keeps the original epoch if the session resets during the provider write', async () => {
    const h = harness();
    Object.assign(h.ds.session, sourceSession);
    h.send.mockImplementationOnce(async () => {
      h.ds.session.followThreadEpoch = 'epoch2';
      return 'om_kickoff';
    });
    expect((await h.run()).status).toBe(200);
    expect(resolve('om_root')).toBeTruthy();
    expect(resolveCrossChatFollowedThread({ dataDir, larkAppId: sourceSession.larkAppId, chatId: local.chatId,
      candidateRootIds: ['om_root'], sessions: [h.ds.session] })).toBeNull();
  });

  it('keeps an off-period receipt as an alias so a later reopen expands the old parent', () => {
    const oldParent = 'om_old_parent';
    // Off is persisted before the receipt's binding lands.
    persistCrossChatFollowThreadOffBeforeProvider({ dataDir, sessionId: sourceSession.sessionId,
      targetChatId: local.chatId, targetRootMessageId: local.rootMessageId, followThreadEpoch: sourceSession.followThreadEpoch });
    // The late receipt arrives while off is authoritative.
    expect(recordDispatchFollowThread({ dataDir, sessionId: sourceSession.sessionId,
      followThreadEpoch: sourceSession.followThreadEpoch, sourceTurnId: 'om_old_turn',
      targetChatId: local.chatId, targetRootMessageId: local.rootMessageId, messageId: oldParent, sentAtMs: 1000 })).toBe(true);
    // Off still blocks routing before the explicit reopen.
    expect(resolve(oldParent)).toBeNull();
    // Explicit at reopen bound to the same root.
    expect(recordCrossChatFollowThreadBinding(dataDir, sourceSession.sessionId, {
      sentAtMs: 5000, deliveryKind: 'detoured_send', targetChatId: local.chatId,
      targetRootMessageId: local.rootMessageId, messageId: 'om_reopen',
      crossChatFollowThread: 'at', followThreadEpoch: sourceSession.followThreadEpoch,
    })).toBe(true);
    // The withdrawn root leaves only the old parent; its alias mapping must
    // expand to the root and route to the reopen owner.
    expect(resolve(oldParent)).toMatchObject({ sourceReceiptMessageId: 'om_reopen' });
  });
});

describe('dispatch user IPC end-to-end identity binding', () => {
  it('does not sign a personal delegation for an owner actor with no opt-in', async () => {
    const h = harness({ originTurnId: 'trg_owner_fixture' });
    h.ds.managedTurnOrigin.turnId = 'trg_owner_fixture';
    h.ds.activeInteractiveTurn.turnId = 'trg_owner_fixture';
    expect((await h.run()).status).toBe(200);
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.scope.resolveUnionIdFromOpenId).not.toHaveBeenCalled();
    expect(await read()).toBeUndefined();
  });

  const dispatchOnly = { tools: ['bytedcli'], targetAppIds: ['cli_target'], chatIds: ['oc_target'] };
  const restrictSource = (h: ReturnType<typeof harness>) => {
    h.scope.getBot = () => ({ config: { triggerUserAuth: {
      enabled: true, tools: ['lark-cli'], dispatchOnly,
    } } });
  };
  it('records source consent and reuses it for the same signed workstream across requests', async () => {
    const h = harness({ content: JSON.stringify({ zh_cn: { title: '', content: [[{ tag: 'text', text: 'Review the change' }]] } }) });
    h.ds.chatType = 'group';
    const owner = { openId: 'ou_alice', receivingAppId: 'cli_target', receivingChatId: 'oc_target' };
    const binding = createDispatchReportBinding(secret, { dispatchRoot: 'om_root', targetSessionId: 'source-session',
      targetLarkAppId: 'cli_source', targetChatId: 'oc_source', targetScope: 'thread',
      taskOwner: owner, sourceName: 'test', issuedAt: new Date().toISOString() });
    writeFileSync(join(dataDir, 'orchestrate-dispatch.json'), JSON.stringify({ om_root: { reportBinding: binding } }));
    let dispatches = 0;
    const send = vi.fn(async (_app, _turn, _content, type) => type === 'interactive' ? 'om_consent' : 'om_delivery' + ++dispatches);
    Object.assign(h.scope, { readTaskBinding, confirmDispatchTask,
      loadBotConfigs: () => [{ larkAppId: 'cli_target', triggerUserAuth: { enabled: true, tools: ['bytedcli'] } }],
      findCurrentChatUserMembers: async (app: string, chat: string) => {
        expect(app).toBe('cli_source');
        return new Set(chat === 'oc_source' ? ['ou_alice'] : []);
      },
      replyMessage: send, evaluateTalk: () => ({ allowed: true }),
    });
    const result = h.run();
    await vi.waitFor(async () => expect((await readTaskBinding(dataDir, secret, 'om_root'))?.taskOwner?.consentMessageId).toBe('om_consent'));
    const click = { action: { value: { action: TASK_CONSENT_ACTION, root: 'om_root', choice: 'approve' } },
      operator: { open_id: 'ou_alice' }, context: { open_message_id: 'om_consent', open_chat_id: 'oc_source' } };
    expect(await answerDispatchTaskConsent(dataDir, secret, 'cli_other', click)).toBe(false);
    expect(await answerDispatchTaskConsent(dataDir, secret, 'cli_source', { ...click, operator: { open_id: 'ou_other' } })).toBe(false);
    expect(await answerDispatchTaskConsent(dataDir, secret, 'cli_source', { ...click, context: { ...click.context, open_message_id: 'om_copy' } })).toBe(false);
    expect(send.mock.calls.filter(call => call[3] === 'post')).toHaveLength(0);
    expect(await answerDispatchTaskConsent(dataDir, secret, 'cli_source', click)).toBe(true);
    const oldRouting = readFileSync(join(dataDir, 'orchestrate-dispatch.json'));
    expect((await result).status).toBe(200);
    const exact = await resolveDispatchUser({ dataDir, secret, appId: 'cli_target', chatId: 'oc_target', rootId: 'om_root', turnId: 'om_delivery1', waitMs: 0 });
    expect(exact).toMatchObject({ domain: 'botmux.dispatch-user.task.v1', authority: { tools: ['bytedcli'] } });
    expect(await resolveDispatchUser({ dataDir, secret, appId: 'cli_other', chatId: 'oc_target', rootId: 'om_root', turnId: 'om_delivery1', waitMs: 0 })).toBeUndefined();
    h.ds.managedTurnOrigin.turnId = h.ds.activeInteractiveTurn.turnId = h.body.originTurnId = 'om_followup';
    expect((await h.run()).status).toBe(200);
    expect(send.mock.calls.filter(call => call[3] === 'interactive')).toHaveLength(1);
    click.action.value.choice = 'deny';
    expect(await answerDispatchTaskConsent(dataDir, secret, 'cli_source', click)).toBe(true);
    click.action.value.choice = 'approve';
    expect(await answerDispatchTaskConsent(dataDir, secret, 'cli_source', click)).toBe(false);
    expect((await h.run()).value.error).toBe('task_consent_denied');
    writeFileSync(join(dataDir, 'orchestrate-dispatch.json'), oldRouting);
    expect((await h.run()).value.error).toBe('task_consent_denied');
    expect(dispatches).toBe(2);
  });

  it.each(['revocation', 'turn replacement'] as const)('refuses %s between approval and provider write', async race => {
    const h = harness();
    h.ds.chatType = 'group';
    const owner = { openId: 'ou_alice', receivingAppId: 'cli_target', receivingChatId: 'oc_target',
      consentMessageId: 'om_consent' };
    const binding = createDispatchReportBinding(secret, { dispatchRoot: 'om_root', targetSessionId: 'source-session',
      targetLarkAppId: 'cli_source', targetChatId: 'oc_source', targetScope: 'thread',
      taskOwner: owner, sourceName: 'test', issuedAt: new Date().toISOString() });
    writeFileSync(join(dataDir, 'orchestrate-dispatch.json'), JSON.stringify({ om_root: { reportBinding: binding } }));
    const click = { action: { value: { action: TASK_CONSENT_ACTION, root: 'om_root', choice: 'approve' } },
      operator: { open_id: 'ou_alice' }, context: { open_message_id: 'om_consent', open_chat_id: 'oc_source' } };
    expect(await answerDispatchTaskConsent(dataDir, secret, 'cli_source', click)).toBe(true);
    Object.assign(h.scope, { readTaskBinding, confirmDispatchTask,
      loadBotConfigs: () => [{ larkAppId: 'cli_target', triggerUserAuth: { enabled: true, tools: ['bytedcli'] } }],
      evaluateTalk: () => ({ allowed: true }),
      findCurrentChatUserMembers: async (_app: string, chat: string) => {
        if (chat !== 'oc_source') return new Set();
        if (race === 'revocation') {
          expect(await answerDispatchTaskConsent(dataDir, secret, 'cli_source',
            { ...click, action: { value: { ...click.action.value, choice: 'deny' } } })).toBe(true);
        }
        return new Set(['ou_alice']);
      },
      replyMessage: async (...args: any[]) => {
        taskReadHook = () => { h.ds.managedTurnOrigin.turnId = 'om_next'; };
        try {
          await args[7]?.beforeWrite();
          return h.send(...args);
        } finally { taskReadHook = undefined; }
      },
    });
    const result = await h.run();
    expect(result.value.error).toBe(race === 'revocation' ? 'task_consent_denied' : 'dispatch_delivery_failed');
    if (race === 'turn replacement') expect(result.value.detail).toBe('dispatch origin changed before provider effect');
    expect(h.send).not.toHaveBeenCalled();
    expect(await read()).toBeUndefined();
  });

  it('keeps a task denial sticky after the owner joins the target chat', async () => {
    const h = harness();
    h.ds.chatType = 'group';
    const owner = { openId: 'ou_alice', receivingAppId: 'cli_target', receivingChatId: 'oc_target',
      consentMessageId: 'om_consent' };
    const binding = createDispatchReportBinding(secret, { dispatchRoot: 'om_root', targetSessionId: 'source-session',
      targetLarkAppId: 'cli_source', targetChatId: 'oc_source', targetScope: 'thread',
      taskOwner: owner, sourceName: 'test', issuedAt: new Date().toISOString() });
    writeFileSync(join(dataDir, 'orchestrate-dispatch.json'), JSON.stringify({ om_root: { reportBinding: binding } }));
    expect(await answerDispatchTaskConsent(dataDir, secret, 'cli_source', {
      action: { value: { action: TASK_CONSENT_ACTION, root: 'om_root', choice: 'deny' } },
      operator: { open_id: 'ou_alice' },
      context: { open_message_id: 'om_consent', open_chat_id: 'oc_source' },
    })).toBe(true);
    Object.assign(h.scope, { readTaskBinding,
      loadBotConfigs: () => [{ larkAppId: 'cli_target', triggerUserAuth: { enabled: true, tools: ['bytedcli'] } }],
      evaluateTalk: () => ({ allowed: true }),
      // The human has since become a member of the execution chat. Membership
      // must not reopen a consent they explicitly refused for this task.
      findCurrentChatUserMembers: async () => new Set(['ou_alice']),
    });
    const result = await h.run();
    expect(result.status).toBe(409);
    expect(result.value).toMatchObject({ error: 'task_consent_denied', dispatchRoot: 'om_root' });
    expect(h.send).not.toHaveBeenCalled();
    expect(await read()).toBeUndefined();
  });

  it.each(['explicit', 'automatic'] as const)('keeps a task denial sticky with %s schedule delegation', async scheduleMode => {
    const h = harness(scheduleMode === 'explicit' ? { delegateScheduleCreate: true } : {});
    h.ds.chatType = 'group';
    const owner = { openId: 'ou_alice', receivingAppId: 'cli_target', receivingChatId: 'oc_target',
      consentMessageId: 'om_consent' };
    const binding = createDispatchReportBinding(secret, { dispatchRoot: 'om_root', targetSessionId: 'source-session',
      targetLarkAppId: 'cli_source', targetChatId: 'oc_source', targetScope: 'thread',
      taskOwner: owner, sourceName: 'test', issuedAt: new Date().toISOString() });
    writeFileSync(join(dataDir, 'orchestrate-dispatch.json'), JSON.stringify({ om_root: { reportBinding: binding } }));
    expect(await answerDispatchTaskConsent(dataDir, secret, 'cli_source', {
      action: { value: { action: TASK_CONSENT_ACTION, root: 'om_root', choice: 'deny' } },
      operator: { open_id: 'ou_alice' },
      context: { open_message_id: 'om_consent', open_chat_id: 'oc_source' },
    })).toBe(true);
    Object.assign(h.scope, { readTaskBinding,
      loadBotConfigs: () => [{ larkAppId: 'cli_target', triggerUserAuth: { enabled: true, tools: ['bytedcli'] } }],
      evaluateTalk: () => ({ allowed: true }),
      findCurrentChatUserMembers: async () => new Set(['ou_alice']),
      // Both paths would otherwise issue immediate bytedcli AND a schedule
      // capability whose run scope can use the same personal credential.
      readGlobalConfig: () => ({ scheduleDelegation: {
        createEnabled: true, runScopes: ['bytedcli'],
        ...(scheduleMode === 'automatic' ? { defaultOnDispatchFromBotAppIds: ['cli_source'] } : {}),
      } }),
    });
    const result = await h.run();
    expect(result.status).toBe(409);
    expect(result.value).toMatchObject({ error: 'task_consent_denied', dispatchRoot: 'om_root' });
    expect(h.send).not.toHaveBeenCalled();
    expect(await read()).toBeUndefined();
  });

  it.each(['multi-target', 'legacy-recipient', 'ownerless-route-replay'] as const)(
    'keeps a task denial sticky with automatic schedule and %s', async scenario => {
      const h = harness(scenario === 'multi-target' ? { targetAppIds: ['cli_target', 'cli_other'] }
        : scenario === 'legacy-recipient' ? { hasLegacyBots: true } : {});
      h.ds.chatType = 'group';
      const route = { dispatchRoot: 'om_root', targetSessionId: 'source-session',
        targetLarkAppId: 'cli_source', targetChatId: 'oc_source', targetScope: 'thread' as const,
        sourceName: 'test', issuedAt: new Date().toISOString() };
      const owner = { openId: 'ou_alice', receivingAppId: 'cli_target', receivingChatId: 'oc_target',
        consentMessageId: 'om_consent' };
      writeFileSync(join(dataDir, 'orchestrate-dispatch.json'), JSON.stringify({ om_root: {
        reportBinding: createDispatchReportBinding(secret, { ...route, taskOwner: owner }),
      } }));
      expect(await answerDispatchTaskConsent(dataDir, secret, 'cli_source', {
        action: { value: { action: TASK_CONSENT_ACTION, root: 'om_root', choice: 'deny' } },
        operator: { open_id: 'ou_alice' }, context: { open_message_id: 'om_consent', open_chat_id: 'oc_source' },
      })).toBe(true);
      if (scenario === 'ownerless-route-replay') {
        // A genuine signed pre-owner route can be replayed, but it must not hide
        // the host-only denied tombstone left by the newer owner route.
        writeFileSync(join(dataDir, 'orchestrate-dispatch.json'), JSON.stringify({ om_root: {
          reportBinding: createDispatchReportBinding(secret, route),
        } }));
      }
      Object.assign(h.scope, { readTaskBinding,
        loadBotConfigs: () => [{ larkAppId: 'cli_target', triggerUserAuth: { enabled: true, tools: ['bytedcli'] } }],
        evaluateTalk: () => ({ allowed: true }),
        findCurrentChatUserMembers: async () => new Set(['ou_alice']),
        readGlobalConfig: () => ({ scheduleDelegation: {
          createEnabled: true, runScopes: ['bytedcli'], defaultOnDispatchFromBotAppIds: ['cli_source'],
        } }),
      });
      const result = await h.run();
      expect(result.status).toBe(409);
      expect(result.value).toMatchObject({ error: 'task_consent_denied', dispatchRoot: 'om_root' });
      expect(h.send).not.toHaveBeenCalled();
      expect(await read()).toBeUndefined();
    });

  it.each(['provider-write', 'bind'] as const)('rechecks a sticky task decision before schedule %s', async edge => {
    const h = harness();
    h.ds.chatType = 'group';
    const owner = { openId: 'ou_alice', receivingAppId: 'cli_target', receivingChatId: 'oc_target',
      consentMessageId: 'om_consent' };
    const binding = createDispatchReportBinding(secret, { dispatchRoot: 'om_root', targetSessionId: 'source-session',
      targetLarkAppId: 'cli_source', targetChatId: 'oc_source', targetScope: 'thread',
      taskOwner: owner, sourceName: 'test', issuedAt: new Date().toISOString() });
    writeFileSync(join(dataDir, 'orchestrate-dispatch.json'), JSON.stringify({ om_root: { reportBinding: binding } }));
    const click = { action: { value: { action: TASK_CONSENT_ACTION, root: 'om_root', choice: 'approve' } },
      operator: { open_id: 'ou_alice' }, context: { open_message_id: 'om_consent', open_chat_id: 'oc_source' } };
    expect(await answerDispatchTaskConsent(dataDir, secret, 'cli_source', click)).toBe(true);
    let sent = false;
    Object.assign(h.scope, { readTaskBinding,
      loadBotConfigs: () => [{ larkAppId: 'cli_target', triggerUserAuth: { enabled: true, tools: ['bytedcli'] } }],
      evaluateTalk: () => ({ allowed: true }),
      findCurrentChatUserMembers: async () => new Set(['ou_alice']),
      readGlobalConfig: () => ({ scheduleDelegation: {
        createEnabled: true, runScopes: ['bytedcli'], defaultOnDispatchFromBotAppIds: ['cli_source'],
      } }),
      replyMessage: async (...args: any[]) => {
        if (edge === 'provider-write') {
          click.action.value.choice = 'deny';
          expect(await answerDispatchTaskConsent(dataDir, secret, 'cli_source', click)).toBe(true);
        }
        await args[7]?.beforeWrite?.();
        if (edge === 'bind') {
          click.action.value.choice = 'deny';
          expect(await answerDispatchTaskConsent(dataDir, secret, 'cli_source', click)).toBe(true);
        }
        sent = true;
        return 'om_kickoff';
      },
    });
    const result = await h.run();
    expect(result.status).toBe(409);
    expect(result.value).toMatchObject({ error: 'task_consent_denied', dispatchRoot: 'om_root' });
    expect(sent).toBe(edge === 'bind');
    expect(await read()).toBeUndefined();
  });

  it.each(['ordinary', 'explicit', 'automatic'] as const)('binds a first member delivery without a decision directory: %s', async mode => {
    const h = harness(mode === 'explicit' ? { delegateScheduleCreate: true } : {});
    h.ds.chatType = 'group';
    // Initial taskOwner is present, but no consent card or host decision has
    // ever existed: the decision directory itself starts absent.
    const owner = { openId: 'ou_alice', receivingAppId: 'cli_target', receivingChatId: 'oc_target' };
    const binding = createDispatchReportBinding(secret, { dispatchRoot: 'om_root', targetSessionId: 'source-session',
      targetLarkAppId: 'cli_source', targetChatId: 'oc_source', targetScope: 'thread',
      taskOwner: owner, sourceName: 'test', issuedAt: new Date().toISOString() });
    writeFileSync(join(dataDir, 'orchestrate-dispatch.json'), JSON.stringify({ om_root: { reportBinding: binding } }));
    Object.assign(h.scope, { readTaskBinding,
      loadBotConfigs: () => [{ larkAppId: 'cli_target', triggerUserAuth: { enabled: true, tools: ['bytedcli'] } }],
      evaluateTalk: () => ({ allowed: true }),
      findCurrentChatUserMembers: async () => new Set(['ou_alice']),
      readGlobalConfig: () => ({ scheduleDelegation: {
        createEnabled: true, runScopes: ['bytedcli'],
        ...(mode === 'automatic' ? { defaultOnDispatchFromBotAppIds: ['cli_source'] } : {}),
      } }),
    });
    const result = await h.run();
    expect(result.status).toBe(200);
    const delegated = await read();
    expect(delegated).toMatchObject({
      domain: mode === 'ordinary' ? 'botmux.dispatch-user.v1' : 'botmux.dispatch-user.v2',
      authority: { tools: ['bytedcli'] },
    });
    if (mode !== 'ordinary') {
      expect(scheduleCreateCapabilities(delegated!.authority)).toEqual([
        expect.objectContaining({ allowedRunScopes: ['bytedcli'] }),
      ]);
    }
  });

  it('signs the direct sender for one allowed dispatch without changing the source CLI policy', async () => {
    const h = harness();
    h.ds.chatId = 'oc_target';
    restrictSource(h);
    expect((await h.run()).status).toBe(200);
    expect((await read())?.authority).toMatchObject({
      appId: 'cli_source', openId: 'ou_alice', unionId: 'on_alice', tools: ['lark-cli', 'bytedcli'],
    });
  });
  it('signs dispatch-only tools for the exact recorded human turn after the active turn was cleared', async () => {
    const h = harness();
    h.ds.chatId = 'oc_target';
    restrictSource(h);
    h.ds.activeInteractiveTurn = undefined;
    h.ds.session.replyTargets = { om_human: { senderOpenId: 'ou_alice',
      participants: [{ openId: 'ou_alice', isBot: false }] } };
    h.scope.pickTurnReplyTarget = pickTurnReplyTarget;
    expect((await h.run()).status).toBe(200);
    expect((await read())?.authority).toMatchObject({ openId: 'ou_alice',
      tools: ['lark-cli', 'bytedcli'] });
  });
  it('forwards an already signed bytedcli grant through a bot with no own tools', async () => {
    const h = harness();
    h.ds.chatId = 'oc_target';
    h.scope.getBot = () => ({ config: { triggerUserAuth: {
      enabled: true, tools: [], dispatchOnly,
    } } });
    h.ds.activeInteractiveTurn.caller = { senderType: 'bot', requestLarkAppId: 'cli_source' };
    h.scope.dispatchUserForTurn = vi.fn(async () => ({ authority: {
      appId: 'cli_upstream', openId: 'ou_alice', unionId: 'on_alice', tools: ['bytedcli'],
    } }));
    expect((await h.run()).status).toBe(200);
    expect((await read())?.authority).toMatchObject({
      appId: 'cli_upstream', openId: 'ou_alice', tools: ['bytedcli'],
    });
  });
  it.each(['no signed grant', 'different signed tool', 'outside target allowlist'])(
    'does not invent bytedcli for an automatic turn with %s', async scenario => {
      const h = harness();
      h.ds.chatId = 'oc_target';
      h.scope.getBot = () => ({ config: { triggerUserAuth: {
        enabled: true, tools: [], dispatchOnly,
      } } });
      h.ds.activeInteractiveTurn.caller = { senderType: 'bot', requestLarkAppId: 'cli_source' };
      if (scenario === 'different signed tool') h.scope.dispatchUserForTurn = vi.fn(async () => ({ authority: {
        appId: 'cli_upstream', openId: 'ou_alice', unionId: 'on_alice', tools: ['lark-cli'],
      } }));
      if (scenario === 'outside target allowlist') {
        h.body.targetAppIds = ['cli_other'];
        h.scope.dispatchUserForTurn = vi.fn(async () => ({ authority: {
          appId: 'cli_upstream', openId: 'ou_alice', unionId: 'on_alice', tools: ['bytedcli'],
        } }));
      }
      expect((await h.run()).status).toBe(200);
      const signed = await resolveDispatchUser({ dataDir, secret,
        appId: h.body.targetAppIds[0], chatId: 'oc_target', rootId: 'om_root',
        turnId: 'om_kickoff', waitMs: 0 });
      expect(signed).toBeUndefined();
    });
  describe('a dispatch-only forward versus an automatic host bot grant', () => {
    const forwardingBotTurn = (h: ReturnType<typeof harness>, upstreamTools: string[]) => {
      h.ds.chatId = 'oc_target';
      h.scope.getBot = () => ({ config: { triggerUserAuth: { enabled: true, tools: [], dispatchOnly } } });
      h.ds.activeInteractiveTurn.caller = { senderType: 'bot', requestLarkAppId: 'cli_source' };
      h.scope.dispatchUserForTurn = vi.fn(async () => ({ authority: {
        appId: 'cli_upstream', openId: 'ou_alice', unionId: 'on_alice', tools: upstreamTools,
      } }));
      h.scope.readGlobalConfig = () => ({ scheduleDelegation: { createEnabled: true,
        botGrants: [{ id: 'team', sourceAppId: 'cli_source', targetAppIds: ['cli_target'],
          chatIds: ['oc_target'], controllerUnionId: 'on_sponsor' }] } });
      h.scope.resolveTargetAppOpenId = vi.fn(async () => ({ status: 'resolved', openId: 'ou_alice' }));
    };
    it('forwards a signed dispatch-only tool instead of attaching the host grant', async () => {
      const h = harness();
      forwardingBotTurn(h, ['bytedcli']);
      expect((await h.run()).status).toBe(200);
      const payload = await read();
      expect(payload?.authority).toMatchObject({ unionId: 'on_alice', tools: ['bytedcli'] });
      expect(scheduleCreateCapabilities(payload!.authority)).toEqual([]);
    });
    it('still attaches the host grant when the signed grant has no tool dispatchOnly can forward', async () => {
      const h = harness();
      forwardingBotTurn(h, ['lark-cli']);
      expect((await h.run()).status).toBe(200);
      const payload = await read();
      expect(payload?.authority).toMatchObject({ unionId: 'on_sponsor', tools: [] });
      expect(scheduleCreateCapabilities(payload!.authority)).toEqual([
        expect.objectContaining({ botGrantId: 'team' }),
      ]);
    });
  });
  it.each(['bot sender', 'synthetic turn', 'failed recovery', 'active bot'])
    ('does not restore dispatch-only tools from an ineligible recorded %s', async scenario => {
      const h = harness();
      h.ds.chatId = 'oc_target';
      restrictSource(h);
      h.ds.activeInteractiveTurn = scenario === 'active bot'
        ? { turnId: 'om_human', caller: { senderType: 'bot', requestLarkAppId: 'cli_source' } }
        : undefined;
      if (scenario === 'synthetic turn') {
        h.ds.managedTurnOrigin.turnId = 'trg_synthetic';
        h.body.originTurnId = 'trg_synthetic';
      }
      if (scenario === 'failed recovery') h.ds.session.failedTurnRecovery = {
        turnId: 'om_human', caller: { senderType: 'bot', requestLarkAppId: 'cli_source' },
      };
      h.ds.session.replyTargets = { [h.ds.managedTurnOrigin.turnId]: {
        senderOpenId: 'ou_alice', participants: [{ openId: 'ou_alice', isBot: scenario === 'bot sender' }],
      } };
      h.scope.pickTurnReplyTarget = pickTurnReplyTarget;
      expect((await h.run()).status).toBe(200);
      const authority = (await read())?.authority;
      if (scenario === 'bot sender' || scenario === 'failed recovery' || scenario === 'active bot')
        expect(authority).toBeUndefined();
      else expect(authority?.tools).toEqual(['lark-cli']);
    });
  it('keeps the human tool grant when an automatic schedule grant also matches', async () => {
    const h = harness();
    h.ds.chatId = 'oc_target';
    restrictSource(h);
    h.scope.getDashboardAdminOpenIds = () => [];
    h.scope.readGlobalConfig = () => ({ scheduleDelegation: { createEnabled: true,
      defaultOnDispatchFromBotAppIds: ['cli_source'], runScopes: ['bytedcli'],
      botGrants: [{ id: 'team', sourceAppId: 'cli_source', targetAppIds: ['cli_target'],
        chatIds: ['oc_target'], controllerUnionId: 'on_sponsor' }],
    } });
    expect((await h.run()).status).toBe(200);
    expect((await read())?.authority).toMatchObject({ openId: 'ou_alice', unionId: 'on_alice',
      tools: ['lark-cli', 'bytedcli'] });
    expect(scheduleCreateCapabilities((await read())!.authority)).toEqual([]);
  });
  it('keeps an administrator\'s default schedule grant alongside dispatch-only tools', async () => {
    const h = harness();
    h.ds.chatId = 'oc_target';
    h.scope.getBot = () => ({ config: { triggerUserAuth: {
      enabled: true, tools: [], dispatchOnly,
    } } });
    h.scope.readGlobalConfig = () => ({ scheduleDelegation: {
      createEnabled: true, defaultOnDispatchFromBotAppIds: ['cli_source'],
    } });
    expect((await h.run()).status).toBe(200);
    const authority = (await read())?.authority;
    expect(authority).toMatchObject({ openId: 'ou_alice', tools: ['bytedcli'] });
    expect(scheduleCreateCapabilities(authority!)).toEqual([
      expect.objectContaining({ action: 'schedule:create', targetAppId: 'cli_target' }),
    ]);
  });
  it.each(['source-chat', 'target-chat', 'target-app', 'mixed-target', 'bot', 'recovered-caller', 'inherited'])(
    'does not add dispatch-only credentials for %s', async scenario => {
      const h = harness();
      h.ds.chatId = 'oc_target';
      restrictSource(h);
      if (scenario === 'source-chat') h.ds.chatId = 'oc_other';
      if (scenario === 'target-chat') h.body.chatId = 'oc_other';
      if (scenario === 'target-app') h.body.targetAppIds = ['cli_other'];
      if (scenario === 'mixed-target') h.body.targetAppIds = ['cli_target', 'cli_other'];
      if (scenario === 'bot') h.ds.activeInteractiveTurn.caller = {
        senderType: 'bot', requestLarkAppId: 'cli_source',
      };
      if (scenario === 'recovered-caller') h.ds.session.failedTurnRecovery = {
        turnId: 'om_human', caller: { senderType: 'bot', requestLarkAppId: 'cli_source' },
      };
      if (scenario === 'inherited') h.scope.dispatchUserForTurn = vi.fn(async () => ({ authority: {
        appId: 'cli_upstream', openId: 'ou_alice', unionId: 'on_alice', tools: ['lark-cli'],
      } }));
      h.scope.lookupMessageChatId = vi.fn(async () => h.body.chatId);
      expect((await h.run()).status).toBe(200);
      const signed = await resolveDispatchUser({ dataDir, secret,
        appId: h.body.targetAppIds[0], chatId: h.body.chatId, rootId: 'om_root',
        turnId: 'om_kickoff', waitMs: 0 });
      if (scenario === 'bot' || scenario === 'recovered-caller') expect(signed).toBeUndefined();
      else expect(signed?.authority.tools).toEqual(['lark-cli']);
    });
  it('does not add dispatch-only credentials when the shared chat is outside the chatIds allowlist', async () => {
    const h = harness();
    h.ds.chatId = 'oc_other_group';
    h.body.chatId = 'oc_other_group';
    restrictSource(h);
    h.scope.lookupMessageChatId = vi.fn(async () => 'oc_other_group');
    expect((await h.run()).status).toBe(200);
    const signed = await resolveDispatchUser({ dataDir, secret,
      appId: h.body.targetAppIds[0], chatId: 'oc_other_group', rootId: 'om_root',
      turnId: 'om_kickoff', waitMs: 0 });
    expect(signed?.authority.tools).toEqual(['lark-cli']);
  });
  it.each(['completed', 'failed', 'aborted'] as const)('keeps TRAE human delegation through transient screen-idle until %s', async outcome => {
    const h = harness({}, true); // sandbox off: host IPC authentication is available
    const path = join(dataDir, 'rollout.jsonl');
    const record = (type: string, payload: object) => JSON.stringify({
      timestamp: '2026-01-01T00:00:01.000Z', type, payload,
    }) + '\n';
    writeFileSync(path, record('event_msg', { type: 'user_message', message: 'delegate query', turn_id: 'native_turn' })
      + record('event_msg', { type: 'agent_message', message: 'I will delegate the query.' })
      + record('response_item', { type: 'function_call', name: 'Bash', arguments: '{}', call_id: 'call_dispatch' }));
    const queue = new CodexBridgeQueue();
    queue.mark('om_human', 'delegate query', Date.parse('2026-01-01T00:00:00.000Z'));
    const started = drainTraexRollout(path, 0);
    queue.ingest(started.events);
    expect(queue.hasBlockingTurn()).toBe(true);
    // A quiet/redrawn PTY is not a terminal while the transcript is running.
    expect(screenReady(queue)).toBe(false);
    expect((await h.run()).status).toBe(200);
    expect((await read())?.authority.openId).toBe('ou_alice');
    expect((await read())?.sourceTurnId).toBe('om_human');
    appendFileSync(path, record('event_msg', outcome === 'aborted'
      ? { type: 'turn_aborted', turn_id: 'native_turn', reason: 'interrupted' }
      : { type: 'task_complete', turn_id: 'native_turn', last_agent_message: 'done',
          ...(outcome === 'failed' ? { error: { message: 'provider failed' } } : {}) }));
    queue.ingest(drainTraexRollout(path, started.newOffset).events);
    expect(screenReady(queue)).toBe(true);
    expect(queue.drainEmittable()).toMatchObject([{ turnId: 'om_human',
      ...(outcome !== 'completed' ? { terminalStatus: outcome === 'failed' ? 'failed' : 'ambiguous' } : {}) }]);
  });
  it('keeps the existing Codex lifecycle gate and does not turn a bare TRAE mark into permanent busy', () => {
    const queue = new CodexBridgeQueue();
    queue.mark('om_human', 'query');
    expect(screenReady(queue)).toBe(true);
    queue.confirmPendingTurn('om_human');
    expect(screenReady(queue)).toBe(false);
    queue.ingest([{ kind: 'user', text: 'query', uuid: 'u', timestampMs: Date.now() }]);
    expect(screenReady(queue, 'codex')).toBe(false);
  });
  it('keeps the ready gate closed while a traex quota recovery lookup is pending', () => {
    const queue = new CodexBridgeQueue();
    queue.mark('om_human', 'query');
    expect(screenReady(queue)).toBe(true);
    expect(screenReady(queue, 'traex', { turnId: 'om_human' })).toBe(false);
  });
  it.each([undefined, { capability: 'p'.repeat(64), policyCapability: 'p'.repeat(64) }])(
    'rejects host dispatch without live turn authority instead of silently sending without a human', async origin => {
      const h = harness({}, true);
      h.ds.managedTurnOrigin = origin;
      expect(await h.run()).toMatchObject({ status: 403, value: { error: 'dispatch_turn_unproven' } });
      expect(h.send).not.toHaveBeenCalled();
      expect(await read()).toBeUndefined();
    });
  it.each(['legacy', 'disabled', 'no-tools'])('does not resolve delegation when it is not requested (%s)', async mode => {
    const h = harness(mode === 'legacy' ? { targetAppIds: [], hasLegacyBots: true } : {});
    delete h.ds.activeInteractiveTurn.caller.requestUserUnionId;
    if (mode !== 'legacy') h.scope.getBot = () => ({ config: { triggerUserAuth: {
      enabled: mode !== 'disabled', tools: mode === 'disabled' ? ['bytedcli'] : [],
    } } });
    h.scope.dispatchUserForTurn = vi.fn(async () => { throw new Error('corrupt store'); });
    h.scope.resolveUnionIdFromOpenId = vi.fn(async () => { throw new Error('contact unavailable'); });
    expect((await h.run()).status).toBe(200);
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.scope.dispatchUserForTurn).not.toHaveBeenCalled();
    expect(h.scope.resolveUnionIdFromOpenId).not.toHaveBeenCalled();
    expect(await read()).toBeUndefined();
  });
  it.each([0, 1])('enforces the complete UTF-8 body boundary (extra bytes=%s)', async extra => {
    const h = harness({ targetAppIds: [], content: '授权测试' });
    const prefixBytes = Buffer.byteLength(JSON.stringify(h.body));
    h.body.content += 'x'.repeat(DISPATCH_USER_DELIVERY_MAX_BYTES - prefixBytes + extra);
    const bytes = Buffer.from(JSON.stringify(h.body));
    const req = Readable.from([bytes.subarray(0, 30000), bytes.subarray(30000)]) as any;
    req.headers = {}; // Exercise streaming byte counting, not just Content-Length.
    h.scope.readJsonBody = readJsonBody;
    const result = await h.run(req);
    expect(result.status).toBe(extra ? 413 : 200);
    if (extra) {
      expect(result.value).toEqual({ ok: false, error: 'dispatch_body_too_large', maxBytes: DISPATCH_USER_DELIVERY_MAX_BYTES });
      expect(h.send).not.toHaveBeenCalled();
    } else expect(h.send).toHaveBeenCalledOnce();
  });
  it.each([false, true])('ignores claimed user identity and binds the actual sent message (host=%s)', async host => {
    const h = harness({ user: 'mallory', requested_by: 'mallory', authority: { openId: 'ou_mallory' }, sourceTurnId: 'forged' }, host);
    expect(await h.run()).toEqual({ status: 200, value: { ok: true, messageId: 'om_kickoff' } });
    expect((await read())?.authority.openId).toBe('ou_alice');
    expect((await read())?.sourceTurnId).toBe('om_human');
    expect(h.send).toHaveBeenCalledExactlyOnceWith('cli_source', 'om_root', expect.any(String), 'post', true,
      undefined, undefined, expect.objectContaining({ beforeWrite: expect.any(Function) }));
  });
  it('rejects a stale capability before any message or identity write', async () => {
    const h = harness({ originCapability: 'stale' });
    expect((await h.run()).status).toBe(403);
    expect(h.send).not.toHaveBeenCalled();
    expect(await read()).toBeUndefined();
  });
  it('rejects routing a root into a different chat', async () => {
    const h = harness({ chatId: 'oc_wrong' });
    expect((await h.run()).status).toBe(403);
    expect(h.send).not.toHaveBeenCalled();
  });
  it('treats unavailable root lookup as a provider failure, not a route mismatch', async () => {
    const h = harness();
    h.scope.lookupMessageChatId = vi.fn(async () => { throw new Error('network unavailable'); });
    expect(await h.run()).toMatchObject({ status: 502, value: { error: 'dispatch_delivery_failed' } });
    expect(h.send).not.toHaveBeenCalled();
    expect(await read()).toBeUndefined();
  });
  it('refuses a root whose successful lookup contains no chat', async () => {
    const h = harness();
    h.scope.lookupMessageChatId = vi.fn(async () => null);
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'dispatch_chat_mismatch' } });
    expect(h.send).not.toHaveBeenCalled();
  });
  it('does not acquire a human identity from an ordinary peer-bot turn', async () => {
    const h = harness(); h.ds.activeInteractiveTurn.caller.senderType = 'bot';
    expect((await h.run()).status).toBe(200);
    expect(await read()).toBeUndefined();
  });
  it('issues schedule scope without triggerUserAuth and only from a direct human turn', async () => {
    const h = harness({ delegateScheduleCreate: true });
    h.scope.getBot = () => ({ config: {} });
    expect((await h.run()).status).toBe(200);
    const delegated = await read();
    expect(delegated?.domain).toBe('botmux.dispatch-user.v2');
    expect(delegated && scheduleCreateCapabilities(delegated.authority)).toEqual([
      expect.objectContaining({ action: 'schedule:create', targetAppId: 'cli_target', allowedRunScopes: [] }),
    ]);

    const bot = harness({ delegateScheduleCreate: true });
    bot.scope.getBot = () => ({ config: {} });
    bot.ds.activeInteractiveTurn.caller.senderType = 'bot';
    expect(await bot.run()).toMatchObject({ status: 403, value: { error: 'schedule_delegation_source_operator_denied' } });
  });
  it('does not let a talk-only human request persistent schedule authority', async () => {
    const h = harness({ delegateScheduleCreate: true });
    h.scope.getBot = () => ({ config: {} });
    h.scope.getDashboardAdminOpenIds = () => [];
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_delegation_source_operator_denied' } });
    expect(h.send).not.toHaveBeenCalled();
  });
  it.each(['bot', 'report'])('issues host bot grants on %s-triggered turns without personal credentials', async kind => {
    const h = harness();
    h.ds.chatId = 'oc_target';
    h.ds.activeInteractiveTurn = { turnId: 'om_human', caller: { senderType: 'bot', requestLarkAppId: 'cli_source' } };
    if (kind === 'report') h.ds.activeInteractiveTurn = undefined;
    h.scope.readGlobalConfig = () => ({ scheduleDelegation: { createEnabled: true, selfManageEnabled: true,
      botGrants: [{ id: 'team', sourceAppId: 'cli_source', targetAppIds: ['cli_target'],
        chatIds: ['oc_target'], controllerUnionId: 'on_sponsor' }] } });
    h.scope.resolveTargetAppOpenId = vi.fn(async () => ({ status: 'resolved', openId: 'ou_alice' }));
    expect((await h.run()).status).toBe(200);
    const payload = await read();
    expect(payload?.authority.tools).toEqual([]);
    expect(payload?.authority.unionId).toBe('on_sponsor');
    expect(payload && scheduleCreateCapabilities(payload.authority)).toEqual([
      expect.objectContaining({ botGrantId: 'team', allowedRunScopes: [], allowSelfManage: true }),
    ]);
  });
  it('does not accept a non-admin sponsor for a host bot grant', async () => {
    const h = harness();
    h.ds.chatId = 'oc_target';
    h.ds.activeInteractiveTurn = { turnId: 'om_human', caller: { senderType: 'bot', requestLarkAppId: 'cli_source' } };
    h.scope.readGlobalConfig = () => ({ scheduleDelegation: { createEnabled: true,
      botGrants: [{ id: 'team', sourceAppId: 'cli_source', targetAppIds: ['cli_target'],
        chatIds: ['oc_target'], controllerUnionId: 'on_sponsor' }] } });
    h.scope.resolveTargetAppOpenId = vi.fn(async () => ({ status: 'resolved', openId: 'ou_other' }));
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_bot_grant_controller_denied' } });
    expect(h.send).not.toHaveBeenCalled();
  });
  describe('host bot grant versus the person driving the source turn', () => {
    // The sponsor resolves to a second, real administrator: had the grant
    // replaced the dispatch, the signed record would carry ou_sponsor/on_sponsor
    // and no tools instead of the caller's own identity.
    const withGrant = (h: ReturnType<typeof harness>, grant: boolean) => {
      h.scope.readGlobalConfig = () => ({ scheduleDelegation: { createEnabled: true, selfManageEnabled: true,
        ...(grant ? { botGrants: [{ id: 'team', sourceAppId: 'cli_source', targetAppIds: ['cli_target'],
          chatIds: ['oc_target'], controllerUnionId: 'on_sponsor' }] } : {}) } });
      h.scope.getDashboardAdminOpenIds = () => ['ou_alice', 'ou_sponsor'];
      h.scope.resolveTargetAppOpenId = vi.fn(async () => ({ status: 'resolved', openId: 'ou_sponsor' }));
      // The source turn runs inside the granted chat, so only the caller decides.
      h.ds.chatId = 'oc_target';
    };
    const flags = {
      plain: {}, delegate: { delegateScheduleCreate: true }, 'no-delegate': { suppressScheduleCreate: true },
    } as const;
    const cells = (['plain', 'delegate', 'no-delegate'] as const)
      .flatMap(flag => [true, false].map(grant => [flag, grant] as const));

    // Matching names the target chat; the grant also requires the dispatch to
    // be made from a granted chat, so reaching the source bot elsewhere (here a
    // p2p chat) and naming the granted chat with --chat-id gets nothing.
    it('does not apply a grant to a dispatch made outside the granted chats', async () => {
      const carol = { senderType: 'user', requestLarkAppId: 'cli_source',
        requestUserOpenId: 'ou_carol', requestUserUnionId: 'on_carol' };
      const explicit = harness({ delegateScheduleCreate: true });
      withGrant(explicit, true);
      Object.assign(explicit.ds, { chatId: 'oc_p2p_carol', chatType: 'p2p' });
      explicit.ds.activeInteractiveTurn = { turnId: 'om_human', caller: carol };
      expect(await explicit.run()).toMatchObject({ status: 403,
        value: { error: 'schedule_delegation_source_operator_denied' } });
      expect(explicit.send).not.toHaveBeenCalled();

      const bot = harness();
      withGrant(bot, true);
      bot.ds.chatId = 'oc_other_group';
      bot.ds.activeInteractiveTurn = { turnId: 'om_human', caller: { senderType: 'bot', requestLarkAppId: 'cli_source' } };
      expect((await bot.run()).status).toBe(200);
      expect(await read()).toBeUndefined();
      expect(bot.scope.resolveTargetAppOpenId).not.toHaveBeenCalled();
    });

    // A bot turn may carry a person's delegation from upstream. The grant
    // treats it like any other non-administrator turn: the dispatch is signed
    // for the controller; `--no-delegate schedule:create` keeps the upstream
    // person's immediate tools.
    it('replaces an inherited delegation on a bot turn unless the dispatch opts out', async () => {
      const upstream = { appId: 'cli_upstream', openId: 'ou_h', unionId: 'on_h', tools: ['bytedcli'] };
      const botTurn = { turnId: 'om_human', caller: { senderType: 'bot', requestLarkAppId: 'cli_source' } };
      const granted = harness();
      withGrant(granted, true);
      granted.ds.activeInteractiveTurn = botTurn;
      granted.scope.dispatchUserForTurn = vi.fn(async () => ({ authority: upstream }));
      expect((await granted.run()).status).toBe(200);
      const signed = await read();
      expect(signed?.authority).toMatchObject({ openId: 'ou_sponsor', unionId: 'on_sponsor', tools: [] });
      expect(granted.scope.dispatchUserForTurn).not.toHaveBeenCalled();

      rmSync(join(dataDir, 'dispatch-user-delegations.json'), { force: true });
      const optOut = harness({ suppressScheduleCreate: true });
      withGrant(optOut, true);
      optOut.ds.activeInteractiveTurn = botTurn;
      optOut.scope.dispatchUserForTurn = vi.fn(async () => ({ authority: upstream }));
      expect((await optOut.run()).status).toBe(200);
      const kept = await read();
      expect(kept?.authority).toMatchObject({ appId: 'cli_upstream', openId: 'ou_h', unionId: 'on_h', tools: ['bytedcli'] });
      expect(scheduleCreateCapabilities(kept!.authority)).toEqual([]);
    });

    // Host run scopes describe personal credentials a task may keep; a service
    // grant carries none, so a source bot without those tools still qualifies.
    it('does not require the source bot to hold the host run scopes for a service grant', async () => {
      const h = harness();
      withGrant(h, true);
      const policy = h.scope.readGlobalConfig();
      h.scope.readGlobalConfig = () => ({ scheduleDelegation: { ...policy.scheduleDelegation, runScopes: ['bytedcli'] } });
      h.scope.getBot = () => ({ config: {} });
      h.ds.activeInteractiveTurn = { turnId: 'om_human', caller: { senderType: 'bot', requestLarkAppId: 'cli_source' } };
      expect((await h.run()).status).toBe(200);
      expect(scheduleCreateCapabilities((await read())!.authority)).toEqual([
        expect.objectContaining({ botGrantId: 'team', allowedRunScopes: [] }),
      ]);
    });

    it.each(cells)('keeps an administrator\'s own %s dispatch unchanged (grant configured: %s)', async (flag, grant) => {
      const h = harness(flags[flag]);
      withGrant(h, grant);
      expect((await h.run()).status).toBe(200);
      const payload = await read();
      expect(payload?.authority).toMatchObject({
        appId: 'cli_source', openId: 'ou_alice', unionId: 'on_alice', tools: ['bytedcli'],
      });
      const caps = scheduleCreateCapabilities(payload!.authority);
      if (flag === 'delegate') {
        // schedule:create comes from the administrator's own v2 delegation.
        expect(caps).toEqual([expect.objectContaining({ action: 'schedule:create', targetAppId: 'cli_target',
          targetChatId: 'oc_target', allowSelfManage: true })]);
        expect(caps[0].botGrantId).toBeUndefined();
      } else {
        expect(caps).toEqual([]);
      }
      expect(h.scope.resolveTargetAppOpenId).not.toHaveBeenCalled();
    });

    it('keeps an administrator\'s restored turn on their own identity too', async () => {
      const h = harness();
      withGrant(h, true);
      h.ds.activeInteractiveTurn = undefined;
      h.scope.pickTurnReplyTarget = () => ({ senderOpenId: 'ou_alice',
        participants: [{ openId: 'ou_alice', isBot: false }] });
      expect((await h.run()).status).toBe(200);
      const payload = await read();
      expect(payload?.authority).toMatchObject({ openId: 'ou_alice', unionId: 'on_alice', tools: ['bytedcli'] });
      expect(scheduleCreateCapabilities(payload!.authority)).toEqual([]);
    });

    // The grant matches on app and chat only. A person who is not an
    // administrator but can talk to the source bot there gets the service
    // authority, exactly like a bot turn; opting out keeps their own tools.
    it('gives a non-administrator the documented service authority, and their own tools on opt-out', async () => {
      const carol = { senderType: 'user', requestLarkAppId: 'cli_source',
        requestUserOpenId: 'ou_carol', requestUserUnionId: 'on_carol' };
      const granted = harness();
      withGrant(granted, true);
      granted.ds.activeInteractiveTurn = { turnId: 'om_human', caller: carol };
      expect((await granted.run()).status).toBe(200);
      const signed = await read();
      expect(signed?.authority).toMatchObject({ openId: 'ou_sponsor', unionId: 'on_sponsor', tools: [] });
      expect(scheduleCreateCapabilities(signed!.authority)).toEqual([
        expect.objectContaining({ botGrantId: 'team', allowedRunScopes: [], allowSelfManage: true }),
      ]);
      expect(granted.scope.logger.info).toHaveBeenCalledWith(expect.stringMatching(
        /auto-attached schedule:create .*trigger=user:ou_carol grant=team signer=ou_sponsor /));

      rmSync(join(dataDir, 'dispatch-user-delegations.json'), { force: true });
      const optOut = harness({ suppressScheduleCreate: true });
      withGrant(optOut, true);
      optOut.ds.activeInteractiveTurn = { turnId: 'om_human', caller: carol };
      expect((await optOut.run()).status).toBe(200);
      const own = await read();
      expect(own?.authority).toMatchObject({ openId: 'ou_carol', unionId: 'on_carol', tools: ['bytedcli'] });
      expect(scheduleCreateCapabilities(own!.authority)).toEqual([]);
      expect(optOut.scope.resolveTargetAppOpenId).not.toHaveBeenCalled();
    });
  });
  it('can default schedule delegation by source orchestrator and honors one-shot opt-out', async () => {
    const enabled = harness();
    enabled.scope.getBot = () => ({ config: {} });
    enabled.scope.readGlobalConfig = () => ({ scheduleDelegation: {
      createEnabled: true, defaultOnDispatchFromBotAppIds: ['cli_source'],
    } });
    expect((await enabled.run()).status).toBe(200);
    expect((await read())?.domain).toBe('botmux.dispatch-user.v2');
    expect(enabled.scope.logger.info).toHaveBeenCalledWith(expect.stringContaining(
      '[schedule-delegation:audit] auto-attached schedule:create',
    ));

    rmSync(dataDir, { recursive: true, force: true });
    dataDir = mkdtempSync(join(tmpdir(), 'dispatch-ipc-'));
    const suppressed = harness({ suppressScheduleCreate: true });
    suppressed.scope.getBot = () => ({ config: {} });
    suppressed.scope.readGlobalConfig = enabled.scope.readGlobalConfig;
    expect((await suppressed.run()).status).toBe(200);
    expect(await read()).toBeUndefined();
  });
  it('binds configured bytedcli run scope and self-management into a default grant', async () => {
    const h = harness();
    h.scope.readGlobalConfig = () => ({ scheduleDelegation: {
      createEnabled: true,
      defaultOnDispatchFromBotAppIds: ['cli_source'],
      runScopes: ['bytedcli'],
      selfManageEnabled: true,
    } });
    expect((await h.run()).status).toBe(200);
    const delegated = await read();
    expect(delegated && scheduleCreateCapabilities(delegated.authority)).toEqual([
      expect.objectContaining({ allowedRunScopes: ['bytedcli'], allowSelfManage: true }),
    ]);
  });
  it('refuses persistent bytedcli scope when the source bot does not govern that tool', async () => {
    const h = harness({ delegateScheduleCreate: true });
    h.scope.getBot = () => ({ config: { triggerUserAuth: { enabled: true, tools: ['lark-cli'] } } });
    h.scope.readGlobalConfig = () => ({ scheduleDelegation: {
      createEnabled: true, runScopes: ['bytedcli'],
    } });
    expect(await h.run()).toMatchObject({
      status: 403,
      value: { error: 'schedule_delegation_source_run_scope_unavailable' },
    });
    expect(h.send).not.toHaveBeenCalled();
  });
  it('refuses sending after the active turn changes during identity resolution', async () => {
    const h = harness(); delete h.ds.activeInteractiveTurn.caller.requestUserUnionId;
    h.scope.resolveUnionIdFromOpenId = async () => { h.ds.managedTurnOrigin.turnId = 'om_bob'; return 'on_alice'; };
    expect((await h.run()).status).toBe(409);
    expect(h.send).not.toHaveBeenCalled();
  });
  it.each(['active', 'restored'])('signs the exact inbound message sender with Contact unavailable (%s)', async mode => {
    const h = harness();
    beginReplyTargetTurn(h.ds, undefined, 'om_human', undefined, {
      sourceMessageId: 'om_human', senderOpenId: 'ou_alice', participants: [{ openId: 'ou_alice', isBot: false }],
    });
    delete h.ds.activeInteractiveTurn.caller.requestUserUnionId;
    if (mode === 'restored') {
      h.ds.activeInteractiveTurn = undefined;
      h.ds.session = JSON.parse(JSON.stringify(h.ds.session));
    }
    h.scope.pickTurnReplyTarget = pickTurnReplyTarget;
    h.scope.resolveMessageSenderUnionId.mockResolvedValue('on_from_message');
    h.scope.resolveUnionIdFromOpenId.mockResolvedValue(null);
    expect((await h.run()).status).toBe(200);
    expect(h.scope.resolveMessageSenderUnionId).toHaveBeenCalledExactlyOnceWith('cli_source', 'om_human');
    expect(h.scope.resolveUnionIdFromOpenId).not.toHaveBeenCalled();
    expect((await read())?.authority).toMatchObject({ openId: 'ou_alice', unionId: 'on_from_message' });
  });
  it('signs a restored /queue sender through its original message when Contact is unavailable', async () => {
    const h = harness();
    await submitQueuedFollowUp(h, 'om_queued');
    restoreEntryCallerForDispatch(h, 'om_queued');
    await expectEntrySenderSigned(h, 'om_queued');
  });
  it('signs a restored first-passthrough sender through its original message when Contact is unavailable', async () => {
    const h = harness();
    deliverPassthrough(h, 'om_passthrough');
    restoreEntryCallerForDispatch(h, 'om_passthrough');
    await expectEntrySenderSigned(h, 'om_passthrough');
  });
  it('keeps a cascade turn pinned to the real message without authenticating the derived turn id', async () => {
    const h = harness();
    deliverPassthrough(h, 'om_passthrough', 'om_passthrough#c1');
    expect(h.ds.session.turnReplyContexts['om_passthrough#c1'].sourceMessageId).toBe('om_passthrough');
    const fromMessage = vi.fn(async () => 'on_derived_turn_must_not_be_used');
    const fromContact = vi.fn(async () => null);
    await expect(resolveDispatchSenderUnionId(
      h.ds.session, 'om_passthrough#c1', 'cli_source', 'ou_alice', fromMessage, fromContact,
    )).resolves.toBeNull();
    expect(fromMessage).not.toHaveBeenCalled();
    expect(fromContact).toHaveBeenCalledExactlyOnceWith('cli_source', 'ou_alice');
  });
  it('does not borrow a non-human compact-card sender for the click operator', async () => {
    const h = harness();
    deliverPassthrough(h, 'om_bot_card');
    const fromMessage = vi.fn(async () => messageSenderUnionIdFromDetail({
      items: [{ message_id: 'om_bot_card', sender: { sender_type: 'app', id_type: 'union_id', id: 'on_card_sender' } }],
    }, 'om_bot_card'));
    const fromContact = vi.fn(async () => 'on_click_operator');
    await expect(resolveDispatchSenderUnionId(
      h.ds.session, 'om_bot_card', 'cli_source', 'ou_alice', fromMessage, fromContact,
    )).resolves.toBe('on_click_operator');
    expect(fromMessage).toHaveBeenCalledExactlyOnceWith('cli_source', 'om_bot_card');
    expect(fromContact).toHaveBeenCalledExactlyOnceWith('cli_source', 'ou_alice');
  });
  it('does not deliver after the source turn changes during the message lookup', async () => {
    const h = harness();
    delete h.ds.activeInteractiveTurn.caller.requestUserUnionId;
    beginReplyTargetTurn(h.ds, undefined, 'om_human', undefined, {
      sourceMessageId: 'om_human', senderOpenId: 'ou_alice', participants: [{ openId: 'ou_alice', isBot: false }],
    });
    h.scope.resolveMessageSenderUnionId.mockImplementation(async () => {
      h.ds.managedTurnOrigin.turnId = 'om_next';
      return 'on_from_message';
    });
    expect((await h.run()).status).toBe(409);
    expect(h.send).not.toHaveBeenCalled();
  });
  it.each(['different message', 'different sender', 'unknown sender', 'copied recovery'])(
    'never uses a message sender with inconsistent origin evidence (%s)', async scenario => {
      const h = harness();
      delete h.ds.activeInteractiveTurn.caller.requestUserUnionId;
      const sender = scenario === 'different sender' ? 'ou_other' : 'ou_alice';
      beginReplyTargetTurn(h.ds, undefined, 'om_human', undefined, {
        sourceMessageId: scenario === 'different message' ? 'om_other' : 'om_human',
        senderOpenId: sender, participants: [{ openId: sender, isBot: scenario === 'unknown sender' ? undefined : false }],
      });
      if (scenario === 'copied recovery') {
        h.ds.session.ordinaryTurnRecovery = { currentTurnId: 'om_human', logicalTurnId: 'om_original' };
      }
      h.scope.resolveMessageSenderUnionId.mockResolvedValue('on_other');
      h.scope.resolveUnionIdFromOpenId.mockResolvedValue(null);
      expect((await h.run()).status).toBe(502);
      expect(h.scope.resolveMessageSenderUnionId).not.toHaveBeenCalled();
      expect(h.send).not.toHaveBeenCalled();
    },
  );
  it('unknown cross-app identity fails before sending a task', async () => {
    const h = harness(); delete h.ds.activeInteractiveTurn.caller.requestUserUnionId;
    h.scope.resolveUnionIdFromOpenId = async () => null;
    expect((await h.run()).status).toBe(502);
    expect(h.send).not.toHaveBeenCalled();
  });
  it('nested dispatch preserves the verified origin and does not adopt the peer identity', async () => {
    const h = harness(); h.ds.activeInteractiveTurn.caller.senderType = 'bot';
    h.scope.dispatchUserForTurn = async () => ({ authority: {
      appId: 'cli_origin', openId: 'ou_original', unionId: 'on_original', tools: ['bytedcli'],
    } });
    expect((await h.run()).status).toBe(200);
    expect((await read())?.authority.openId).toBe('ou_original');
  });
  describe('from a workflow node session (交接带发起人身份, design §10.3)', () => {
    const workflowRef = { runId: 'r1', nodeId: 'write', attemptId: 'write#001/attempts/001', revision: 1, nonce: `wfh_${'n'.repeat(24)}` };
    function nodeTurn(passedOn: { inherit: true; workflow: unknown } | { inherit: false }, personAllowed = true) {
      const h = harness(); h.ds.activeInteractiveTurn.caller.senderType = 'bot';
      h.scope.dispatchUserForTurn = async () => ({
        authority: { appId: 'cli_main', openId: 'ou_original', unionId: 'on_original', tools: ['bytedcli'] },
        workflow: workflowRef,
      });
      h.scope.targetUserForDelegation = vi.fn(async () => (personAllowed ? 'ou_alice_target' : undefined));
      h.scope.inheritWorkflowDelegation = vi.fn(async (input: any) => {
        // The decision gets this bot's own dispatch check of the person.
        expect(await input.targetUserAllowed(input.inherited.authority)).toBe(personAllowed);
        return passedOn;
      });
      h.scope.v3DefaultBaseDir = () => '/runs';
      return h;
    }
    it('passes the initiator on as a record tied to the node attempt when its run allows it', async () => {
      const h = nodeTurn({ inherit: true, workflow: { ...workflowRef, hop: 1 } });
      expect((await h.run()).status).toBe(200);
      expect(h.scope.inheritWorkflowDelegation).toHaveBeenCalledWith(expect.objectContaining({
        targetAppIds: ['cli_target'], chatId: 'oc_target', baseDir: '/runs',
      }));
      expect(await read()).toMatchObject({ domain: 'botmux.dispatch-user.workflow.v1', workflow: { hop: 1 }, authority: { openId: 'ou_original' } });
    });
    it.each([true, false])('otherwise dispatches without the initiator, never refused (person passes: %s)', async (allowed) => {
      const h = nodeTurn({ inherit: false }, allowed);
      expect((await h.run()).status).toBe(200);
      expect(h.send).toHaveBeenCalledTimes(1);
      expect(await read()).toBeUndefined();
    });
  });
});

describe('ordinary dispatch keeps the completion protocol hidden', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(10_000); });
  afterEach(() => { vi.useRealTimers(); });
  const delivery = buildDispatchKickoffDelivery({ title: 'Login', brief: 'Fix login', bots: [{ openId: 'ou_target', role: 'fixer' }],
    dispatchRootId: 'om_root', exactReportRootEnabled: true, sameTopicSendEnabled: false });
  const visible = delivery.visibleContent;
  const protocol = { dispatchRoot: 'om_root', resultDelivery: 'relay', sameTopicSendEnabled: false };
  const inline = delivery.content;
  const hidden = () => resolveDispatchTurnProtocol({ dataDir, secret, appId: 'cli_target', chatId: 'oc_target',
    rootId: 'om_root', messageId: 'om_kickoff', waitMs: 0 });
  function ordinary(overrides: Record<string, unknown> = {}) {
    return harness({ content: inline, visibleContent: visible, completionProtocol: protocol, ...overrides });
  }
  it('keeps ordinary dispatch completion hidden', async () => {
    const fixture = ordinary();
    expect((await fixture.run()).status).toBe(200);
    expect(fixture.send.mock.calls[0][2]).toBe(visible);
    expect(await hidden()).toEqual(protocol);
  });
  it('keeps hidden completion when one of several targets is unknown', async () => {
    const fixture = ordinary({ targetAppIds: ['cli_target', 'cli_unknown'] });
    expect((await fixture.run()).status).toBe(200);
    expect(fixture.send.mock.calls[0][2]).toBe(visible);
    expect(await hidden()).toEqual(protocol);
  });
  it('does not bind completion into an unregistered topic after whole-dispatch fallback', async () => {
    const fixture = ordinary({ targetAppIds: ['cli_target', 'cli_unknown'] });
    fixture.scope.isRegisteredDispatchRoot = () => false;
    expect((await fixture.run()).status).toBe(200);
    expect(fixture.send.mock.calls[0][2]).toBe(visible);
    expect(await hidden()).toBeUndefined();
  });
});

describe('dispatch delivery hides the completion protocol from the topic', () => {
  const visible = '{"zh_cn":{"content":[[{"tag":"text","text":"brief only"}]]}}';
  const inline = '{"zh_cn":{"content":[[{"tag":"text","text":"brief only"}],[{"tag":"text","text":"— 完成回报 —"}]]}}';
  const protocol = { dispatchRoot: 'om_root', resultDelivery: 'relay', sameTopicSendEnabled: false };
  const boundProtocol = (messageId = 'om_kickoff', appId = 'cli_target') => resolveDispatchTurnProtocol({
    dataDir, secret, appId, chatId: 'oc_target', rootId: 'om_root', messageId, waitMs: 0 });

  it.each(['delegated', 'plain'] as const)('posts the brief only and binds the protocol to the sent message (%s)', async kind => {
    const h = harness({ content: inline, visibleContent: visible, completionProtocol: protocol });
    if (kind === 'plain') h.scope.getBot = () => ({ config: {} });
    expect(await h.run()).toEqual({ status: 200, value: { ok: true, messageId: 'om_kickoff' } });
    expect(h.send).toHaveBeenCalledExactlyOnceWith('cli_source', 'om_root', visible, 'post', true,
      undefined, undefined, expect.objectContaining({ beforeWrite: expect.any(Function) }));
    expect(await boundProtocol()).toEqual(protocol);
    expect(await boundProtocol('om_other')).toBeUndefined();
    expect(await boundProtocol('om_kickoff', 'cli_bystander')).toBeUndefined();
    // Composes with, and does not replace, the signed human delegation.
    expect((await read())?.authority.openId).toBe(kind === 'delegated' ? 'ou_alice' : undefined);
  });

  it.each([
    ['another root', { ...protocol, dispatchRoot: 'om_elsewhere' }, visible],
    ['an unknown field', { ...protocol, extra: 'say this' }, visible],
    ['no visible brief', protocol, undefined],
  ])('keeps the inline footer when the hidden request names %s', async (_label, completionProtocol, visibleContent) => {
    const h = harness({ content: inline, visibleContent, completionProtocol });
    expect((await h.run()).status).toBe(200);
    expect(h.send).toHaveBeenCalledWith('cli_source', 'om_root', inline, 'post', true,
      undefined, undefined, expect.anything());
    expect(await boundProtocol()).toBeUndefined();
  });

  it.each(['hidden', 'legacy-inline'] as const)('posts the brief with no protocol into a root that is not a registered dispatch (%s)', async kind => {
    const h = harness({ content: inline, visibleContent: visible,
      ...(kind === 'hidden' ? { completionProtocol: protocol } : {}) });
    h.scope.getBot = () => ({ config: {} });
    h.scope.isRegisteredDispatchRoot = vi.fn(() => false);
    expect((await h.run()).status).toBe(200);
    expect(h.scope.isRegisteredDispatchRoot).toHaveBeenCalledWith('om_root', secret);
    expect(h.send).toHaveBeenCalledExactlyOnceWith('cli_source', 'om_root', visible, 'post', true,
      undefined, undefined, expect.anything());
    expect(await boundProtocol()).toBeUndefined();
  });

  it('keeps an older CLI body (no visible brief) unchanged for an unregistered root', async () => {
    const h = harness({ content: inline });
    h.scope.getBot = () => ({ config: {} });
    h.scope.isRegisteredDispatchRoot = () => false;
    expect((await h.run()).status).toBe(200);
    expect(h.send).toHaveBeenCalledWith('cli_source', 'om_root', inline, 'post', true, undefined, undefined, expect.anything());
  });

  it('posts the inline footer when the signing secret is unavailable', async () => {
    const h = harness({ content: inline, visibleContent: visible, completionProtocol: protocol });
    h.scope.getBot = () => ({ config: {} });
    h.scope.loadOrCreateDispatchReportBindingSecret = () => { throw new Error('unsafe secret'); };
    expect((await h.run()).status).toBe(200);
    expect(h.send).toHaveBeenCalledWith('cli_source', 'om_root', inline, 'post', true,
      undefined, undefined, expect.anything());
  });

  it('leaves no pending record behind when the provider definitively rejects the post', async () => {
    const h = harness({ content: inline, visibleContent: visible, completionProtocol: protocol });
    h.scope.getBot = () => ({ config: {} });
    h.send.mockRejectedValueOnce(Object.assign(new Error('reply rejected'), { response: { status: 403 } }));
    expect((await h.run()).status).toBe(502);
    const store = JSON.parse(readFileSync(dispatchTurnProtocolStorePath(dataDir), 'utf8'));
    expect(Object.keys(store)).toEqual([]);
  });

  it('leaves no pending record behind when a local pre-provider origin fence stops the post', async () => {
    const h = harness({ content: inline, visibleContent: visible, completionProtocol: protocol });
    h.scope.getBot = () => ({ config: {} });
    h.send.mockRejectedValueOnce(Object.assign(
      new Error('dispatch origin changed before provider effect'),
      { code: 'dispatch_origin_changed_before_provider' },
    ));
    expect((await h.run()).status).toBe(502);
    const store = JSON.parse(readFileSync(dispatchTurnProtocolStorePath(dataDir), 'utf8'));
    expect(Object.keys(store)).toEqual([]);
  });
});
