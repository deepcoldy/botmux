/** Execute the real CLI command and message.get wrappers without booting the CLI
 * entry point. Only transport, session storage and daemon IPC are substituted. */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { SHARED_ROUTE, authoritativeSharedFailures, sharedKey, sharedSpec } from '../src/core/shared-dispatch.js';
import { computeInputHash } from '../src/utils/canonical-input-hash.js';
import { pickTurnReplyTarget } from '../src/core/reply-target.js';
import { ProtectedResultStore } from '../src/services/protected-result-store.js';
import { isSilentMessageListenerSession, messageListenerSendBlocked } from '../src/core/message-listener-silence.js';
import { decodeDispatchBriefBase64, isNewTopicRepoDispatch, parseDispatchArgs, shouldUseLegacyPublishFallback, topicDispatchDirectory, unsupportedDirectLaunchOption, validateNewTopicRepoDispatchArgs } from '../src/cli/dispatch-args.js';
import { readMessageWithinContext } from '../src/im/lark/message-read-context.js';
import { LarkCallTimeoutError, withLarkCallTimeout } from '../src/im/lark/lark-get.js';
import { buildDispatchCompletionBrief, buildDispatchKickoffDelivery, buildDispatchMessages, buildProjectDispatchSyncAction,
  buildRepoPrimeText, parseDispatchBotSpec, resolveSendTarget } from '../src/core/dispatch.js';
import { createDispatchReportBinding, hasVerifiedDispatchReportBindingForCaller,
  resolveDispatchHandoffTarget,
  resolveVerifiedDispatchReportTarget } from '../src/core/dispatch-report-binding.js';
import { isTrustedVcMeetingHostRelayParent } from '../src/services/vc-meeting-send-policy.js';
import { resolveReportRelayFallbackTarget } from '../src/core/report-session-relay.js';
import { isDutyTurn } from '../src/utils/duty-turn.js';
import { buildDispatchHandoffRequest } from '../src/core/dispatch-handoff.js';
import { canonicalizeDispatchLaunchKickoff, dispatchLaunchInspection } from '../src/core/dispatch-launch-contract.js';
import { requestDirectDispatch } from '../src/cli/direct-dispatch.js';
import { isDispatchTaskTree } from '../src/core/dispatch-task-tree-json.js';
import { selectDispatchKickoffContent } from '../src/core/dispatch-turn-protocol.js';
import { persistDispatchLifecycle as persistLifecycleOnDisk } from '../src/core/dispatch-lifecycle.js';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';

function extract(path: string, names: string[]): string {
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
  return names.map(name => {
    const declaration = source.statements.find(node =>
      (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name?.text === name);
    if (!declaration) throw new Error('Missing function: ' + name);
    return ts.transpileModule(declaration.getText(source).replace(/^export /, ''), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText.replace(/\bimport\(/g, '__import(');
  }).join('\n');
}

const cliCode = extract('src/cli.ts', ['resolveDispatchThreadId', 'freezeDispatchOriginClaim', 'cmdDispatch',
  // The handoff branch calls this module-local helper; extract it together with
  // its ancestor-context proof so the rejection path stays executable in the sandbox.
  'handOffDispatchToBoundSession', 'findAncestorSessionContext',
  // Real (not stubbed) task-tree sync so the default-off gate and its IPC
  // behaviour are exercised; only the HTTP layer (postCurrentSessionDaemonRoute) is a mock.
  'syncDispatchTaskTreeAfterDispatch', 'trySyncDispatchTaskTree', 'shellQuoteArg']);
// larkGet / larkRequestDeadline live in lark-get.ts (re-exported by client.ts).
const clientCode = extract('src/im/lark/lark-get.ts', ['larkRequestDeadline', 'larkGet'])
  + '\n' + extract('src/im/lark/client.ts', ['getMessageDetail', 'getMessageThreadId']);
const THREAD = 'omt_d4be107c616a';
type Mode = 'dispatch' | 'standby' | 'into';

function harness(mode: Mode, options: {
  chatMode?: 'normal' | 'topic';
  threadId?: unknown;
  failure?: 'permission' | 'network' | 'timeout' | 'send';
  acceptance?: 'accepted' | 'timed_out';
  consentPending?: boolean;
  consentDenied?: boolean;
  taskTreeCardEnabled?: boolean;
  sourceRootMessageId?: string;
  sourceScope?: 'thread' | 'chat';
  sourceCurrentReplyTarget?: { rootMessageId?: string; turnId?: string };
  sourceReplyTargets?: Record<string, { rootMessageId?: string; turnId?: string; quoteOnly?: boolean }>;
  sourceStatus?: string;
  additionalSessions?: Array<{
    sessionId: string; larkAppId: string; chatId: string; scope: 'thread' | 'chat'; status: string;
  }>;
  envTurnId?: string;
  freshTurnId?: string;
  hostRelayAuthorized?: boolean;
  workerPid?: number;
  parentPid?: number;
  resultDelivery?: 'relay' | 'publish' | 'publish-and-relay';
  dispatchRegistry?: Record<string, unknown>;
  bindingSecret?: string;
  briefFile?: { path: string; content: string };
  briefBase64?: string;
  resolveBotApps?: (receiver: string, chatId: string, appIds: string[]) => Promise<unknown>;
  multiTopicEnabled?: boolean;
  grantFailure?: string;
  realDataDir?: string;
} = {}) {
  const root = mode === 'into' ? 'om_existing' : 'om_seed';
  const stdout: string[] = [];
  const stderr: string[] = [];
  const steps: string[] = [];
  let currentThreadId: string | undefined = options.chatMode === 'topic' || mode === 'into' ? THREAD : undefined;
  const request = vi.fn(async (input: { signal: AbortSignal }) => {
    steps.push('lookup');
    // A normal-group seed need not carry thread_id until reply_in_thread succeeds.
    expect(steps.some(step => step === 'reply' || step === 'direct')).toBe(true);
    if (options.failure === 'network') throw new Error('network unavailable');
    if (options.failure === 'permission') return { code: 99991672, msg: 'permission denied' };
    if (options.failure === 'timeout') {
      return new Promise((_, reject) => input.signal.addEventListener('abort', () => reject(input.signal.reason), { once: true }));
    }
    return { code: 0, data: { items: [{ message_id: root,
      thread_id: Object.hasOwn(options, 'threadId') ? options.threadId : currentThreadId }] } };
  });
  const lookupScope = {
    ProtectedResultStore, config: { session: { dataDir: process.env.SESSION_DATA_DIR! } },
    readMessageWithinContext,
    getBotClient: () => ({ request }),
    logger: { debug: vi.fn() },
  };
  const getMessageThreadId = new Function('scope',
    'with (scope) { ' + clientCode + '; return getMessageThreadId; }')(lookupScope);
  const replyMessage = vi.fn(async (_app: string, target: string, _content: string, _type: string, inThread: boolean,
    _uuid?: string, _context?: unknown, writeOptions?: { beforeWrite?: () => Promise<void> }) => {
    await writeOptions?.beforeWrite?.();
    expect(target).toBe(root);
    expect(inThread).toBe(true);
    if (options.failure === 'send') throw new Error('reply failed');
    steps.push('reply');
    currentThreadId = THREAD;
    return mode === 'standby' ? 'om_prime' : 'om_kickoff';
  });
  const postCurrentSessionDaemonRoute = vi.fn(async (input: { path: string; body: any }) => {
    if (input.path === '/api/dispatch-user/deliver') {
      if (options.consentPending) return { ok: false, json: async () => ({ ok: false, error: 'task_consent_pending' }) };
      if (options.consentDenied) return { ok: false, json: async () => ({ ok: false, error: 'task_consent_denied' }) };
      const content = options.multiTopicEnabled === false
        ? selectDispatchKickoffContent(input.body, false).content
        : input.body.content;
      const messageId = await replyMessage('cli_source', input.body.rootId, content, 'post', true);
      return { ok: true, json: async () => ({ ok: true, messageId }) };
    }
    steps.push('seed');
    return { ok: true, json: async () => ({ ok: true, dispatchRoot: root }) };
  });
  const postSessionCliIpc = vi.fn(async (_port: number, _sessionId: string, _route: string, body: any) => ({
    ok: true,
    json: async () => ({ ok: true, sessionId: 'owner', turnId: body.turnId }),
  }));
  const persistDispatchLifecycle = vi.fn(async (input: Record<string, unknown>) => options.realDataDir
    ? persistLifecycleOnDisk({ ...input, dataDir: options.realDataDir! } as Parameters<typeof persistLifecycleOnDisk>[0])
    : { transportState: input.transportState, acceptanceState: input.acceptanceState, errorCode: input.errorCode });
  const timeoutSignals: AbortController[] = [];
  const timeout = vi.fn((ms: number) => {
    expect([2_000, 15_000]).toContain(ms);
    const controller = new AbortController();
    timeoutSignals.push(controller);
    if (options.failure === 'timeout') queueMicrotask(() => controller.abort(new Error('deadline exceeded')));
    return controller.signal;
  });
  const state = {
    randomUUID, createHash, buildDispatchHandoffRequest, decodeDispatchBriefBase64,
    SHARED_ROUTE, sharedKey, sharedSpec, authoritativeSharedFailures, computeInputHash,
    findDaemon: (_appId?: string) => ({ sharedDispatchProtocol: 'v1', dispatchDirectOrchestrationProtocol: 'v1' }),
    parseDispatchArgs, isNewTopicRepoDispatch, unsupportedDirectLaunchOption, validateNewTopicRepoDispatchArgs, shouldUseLegacyPublishFallback, topicDispatchDirectory, buildDispatchCompletionBrief, buildDispatchKickoffDelivery, buildDispatchMessages, buildProjectDispatchSyncAction,
    buildRepoPrimeText, parseDispatchBotSpec, resolveSendTarget, pickTurnReplyTarget,
    isSilentMessageListenerSession, messageListenerSendBlocked, isDutyTurn,
    isTrustedVcMeetingHostRelayParent, resolveReportRelayFallbackTarget,
    resolveSessionContext: (_dataDir: string, _envSessionId: string | undefined) => options.freshTurnId
      ? { sessionId: 'source', turnId: options.freshTurnId }
      : undefined,
    // cmdDispatch and findAncestorSessionContext now route through the CLI-layer
    // OpenCode 2 origin wrapper. No OpenCode 2 shared-service origin exists in
    // this sandbox, so the wrapper falls through to the overridable state stub.
    checkOpenCode2CliOrigin: () => undefined,
    resolveCliSessionContext: (dataDir: string, envSessionId: string | undefined) =>
      state.resolveSessionContext(dataDir, envSessionId),
    process: {
      env: {
        SESSION_DATA_DIR: '/isolated/data',
        ...(options.envTurnId ? { BOTMUX_TURN_ID: options.envTurnId } : {}),
        ...(options.hostRelayAuthorized ? { BOTMUX_HOST_RELAY_AUTHORIZED: '1' } : {}),
      },
      exitCode: 0,
      ppid: options.parentPid ?? 0,
      exit: (code: number) => { throw new Error('exit:' + code + '\n' + stderr.join('\n')); },
    },
    console: { log: (text: string) => stdout.push(text), error: (text: string) => stderr.push(text) },
    AbortSignal: { timeout },
    assertTurnTransportOrExit: vi.fn(), assertSessionTransportOrExit: vi.fn(),
    // Extracted cmdDispatch calls the machine-wide multi-topic gate; the gate's
    // own refusal path is covered by multi-topic-feature-gate.test.ts, so this
    // receipt/thread-id harness keeps the default-enabled behavior.
    isMultiTopicOrchestrationEnabled: () => options.multiTopicEnabled ?? true,
    // Extracted cmdDispatch calls the machine-wide task-tree card gate;
    // default-OFF in this harness so the receipt/thread-id tests keep the
    // pre-card shape (no attemptAt, no /dispatch-tree IPC). An explicit
    // taskTreeCardEnabled:true exercises the on path.
    isDispatchTaskTree, isDispatchTaskTreeCardEnabled: () => options.taskTreeCardEnabled === true,
    loadSessions: () => new Map([
      ['source', {
        sessionId: 'source', chatId: 'oc_chat', larkAppId: 'cli_source',
        status: options.sourceStatus ?? 'active',
        ...(options.workerPid !== undefined ? { pid: options.workerPid } : {}),
        ...(options.sourceScope ? { scope: options.sourceScope } : {}),
        ...(options.sourceRootMessageId ? { rootMessageId: options.sourceRootMessageId } : {}),
        ...(options.sourceCurrentReplyTarget ? { currentReplyTarget: options.sourceCurrentReplyTarget } : {}),
        ...(options.sourceReplyTargets ? { replyTargets: options.sourceReplyTargets } : {}),
      }],
      ...(options.additionalSessions ?? []).map(session => [session.sessionId, session] as const),
    ]),
    requireSessionById: async (sid: string) => ({
      sessionId: sid, chatId: 'oc_chat', larkAppId: 'cli_source',
      ...(options.workerPid !== undefined ? { pid: options.workerPid } : {}),
      ...(options.sourceScope ? { scope: options.sourceScope } : {}),
      ...(options.sourceRootMessageId ? { rootMessageId: options.sourceRootMessageId } : {}),
      ...(options.sourceCurrentReplyTarget ? { currentReplyTarget: options.sourceCurrentReplyTarget } : {}),
      ...(options.sourceReplyTargets ? { replyTargets: options.sourceReplyTargets } : {}),
    }),
    envPinnedRiffBot: undefined,
    assertProjectDispatchPolicy: vi.fn(async () => {}),
    ensureLocalBotCollaboration: vi.fn(async () => { if (options.grantFailure) throw new Error(options.grantFailure); }),
    resolveDataDir: () => options.realDataDir ?? '/isolated/data', join: (...parts: string[]) => parts.join('/'),
    existsSync: (path: string) => path === options.briefFile?.path,
    // Host-shaped caller: no isolation channel/relay, so no origin claim to freeze.
    readManagedOriginCapability: () => null,
    readDispatchReportBindingSecret: () => options.bindingSecret,
    findOnlineDaemon: () => ({ ipcPort: 12345 }),
    postSessionCliIpc,
    hasVerifiedDispatchReportBindingForCaller,
    resolveDispatchHandoffTarget,
    resolveVerifiedDispatchReportTarget,
    readFileSync: (path: string) => path.endsWith('orchestrate-dispatch.json')
      ? JSON.stringify(options.dispatchRegistry ?? {})
      : path === options.briefFile?.path ? options.briefFile.content : '[]',
    waitForExactDispatchAcceptance: vi.fn(async () => ({
      acceptedBotAppIds: options.acceptance === 'accepted' ? ['cli_target'] : [],
      missingBotAppIds: options.acceptance === 'accepted' ? [] : ['cli_target'],
    })),
    persistDispatchLifecycle, postCurrentSessionDaemonRoute,
    DISPATCH_REPORT_REGISTER_ROUTE: '/dispatch-report/register',
    DISPATCH_USER_DELIVERY_ROUTE: '/api/dispatch-user/deliver',
    trySyncProjectDispatch: vi.fn(async () => true),
    __import: async (path: string) => {
      if (path === './bot-registry.js') return {
        getBot: () => ({ config: { topicUnavailablePolicy: 'legacy' } }),
        registerBot: vi.fn(), loadBotConfigs: () => [{ larkAppId: 'cli_source' }, { larkAppId: 'cli_target' }],
      };
      if (path === './services/chat-reply-mode-store.js') return { resolveRegularGroupMode: () => 'new-topic' };
      if (path === './im/lark/client.js') return {
        getChatModeStrict: async () => 'topic', getMessageThreadId, replyMessage,
        resolveCurrentChatBotOpenIdsByLarkAppIds: options.resolveBotApps ?? (async () => ({
          ok: true, mappings: [{ larkAppId: 'cli_target', subjectOpenId: 'ou_target' }],
        })),
      };
      if (path === './core/role-resolver.js') return { readRoleDispatchCompletionEnabled: () => false };
      throw new Error('Unexpected import: ' + path);
    },
  };
  const command = new Function('state', 'with (state) { ' + cliCode + '; return cmdDispatch; }')(state);
  const args = ['--session-id', 'source',
    ...(options.acceptance || options.resolveBotApps ? ['--bot-app', 'cli_target'] : ['--bot', 'ou_target'])];
  if (mode === 'into') {
    args.push('--into', root);
    if (options.briefBase64 !== undefined) args.push('--brief-base64', options.briefBase64);
    else if (options.briefFile) args.push('--brief-file', options.briefFile.path);
    else args.push('--brief', '完成任务');
  } else if (mode === 'standby') args.push('--title', '任务', '--repo', '/repo', '--standby');
  else {
    args.push('--title', '任务');
    if (options.briefBase64 !== undefined) args.push('--brief-base64', options.briefBase64);
    else if (options.briefFile) args.push('--brief-file', options.briefFile.path);
    else args.push('--brief', '完成任务');
  }
  if (options.resultDelivery) args.push('--result-delivery', options.resultDelivery);
  return { run: () => command(args), command, root, stdout, stderr, state, steps, request,
    replyMessage, postCurrentSessionDaemonRoute, postSessionCliIpc, persistDispatchLifecycle, timeout, timeoutSignals };
}

function oldReceipt(mode: Mode) {
  const common = {
    success: true, sourceSessionId: 'source', targetAppIds: [], transportState: 'dispatched',
    acceptanceState: 'not_requested', errorCode: null, taskSent: mode !== 'standby', mode,
    threadRootId: mode === 'into' ? 'om_existing' : 'om_seed', chatId: 'oc_chat',
    bots: ['ou_target'], collaborationReady: false, projectSynced: true,
  };
  if (mode === 'into') return { ...common, kickoffMessageId: 'om_kickoff' };
  return { ...common, seedMessageId: 'om_seed', repo: mode === 'standby' ? '/repo' : null,
    ...(mode === 'standby' ? { primeMessageId: 'om_prime' } : { kickoffMessageId: 'om_kickoff' }) };
}

for (const chatMode of ['normal', 'topic'] as const) {
  describe(chatMode + ' group dispatch receipts', () => {
    for (const mode of ['dispatch', 'standby', 'into'] as const) {
      it(mode + ' adds only the real topic id after the existing thread reply', async () => {
        const h = harness(mode, { chatMode });
        await h.run();
        expect(h.stderr).toEqual([]);
        expect(h.stdout).toHaveLength(1);
        const { threadId, ...oldFields } = JSON.parse(h.stdout[0]);
        expect(threadId).toBe(THREAD);
        expect(threadId).toMatch(/^omt_[A-Za-z0-9_-]+$/);
        expect(oldFields).toEqual(oldReceipt(mode));
        expect(h.steps).toEqual(mode === 'into' ? ['reply', 'lookup'] : ['seed', 'reply', 'lookup']);
        expect(h.postCurrentSessionDaemonRoute).toHaveBeenCalledTimes(mode === 'dispatch' ? 2 : 1);
        // Card OFF (harness default): no /dispatch-tree call and the dispatch
        // entry gains no attemptAt — exactly the pre-card dispatch shape.
        expect(h.postCurrentSessionDaemonRoute.mock.calls.map(c => c[0]!.path))
          .not.toContain(expect.stringContaining('dispatch-tree'));
        expect((h.persistDispatchLifecycle.mock.calls[0]![0] as Record<string, unknown>).attemptStartedAt)
          .toBeUndefined();
        expect(h.request).toHaveBeenCalledExactlyOnceWith({
          method: 'GET', url: '/open-apis/im/v1/messages/' + h.root,
          params: { with_sender_name: 'true' }, timeout: 2_000, signal: h.timeoutSignals[0].signal,
        });
        expect(h.state.process.exitCode).toBe(0);
      });
    }
  });
}

describe('direct topic launches', () => {
  it.each([
    ['awaiting_proof', 'oc_other', true], ['delivery_unknown', 'oc_other', true],
    ['failed', 'oc_other', false], ['awaiting_proof', 'oc_chat', false],
  ] as const)('follows a confirmed root for %s in %s', async (state, chat, follows) => {
    const h = harness('into', { freshTurnId: 'om_source' });
    const record = vi.fn(() => true);
    Object.assign(h.state, {
      isAbsolute: () => true, createDispatchLaunchId: () => 'launch',
      canonicalizeDispatchLaunchKickoff: vi.fn(), resolveCliDispatchSourceCredential: vi.fn(),
      createDispatchLaunchOperationStore: vi.fn(), sharedLaunchStage: vi.fn(), dispatchLaunchInspection: vi.fn(),
      requireSessionById: async (sessionId: string) => ({ sessionId, chatId: 'oc_chat', larkAppId: 'cli_source', followThreadEpoch: 'e1' }),
      createCliAdapterSync: vi.fn(), createDispatchModelProbe: vi.fn(),
      resolveDispatchLaunchSpec: async () => ({ ok: true, requested: { model: 'm' }, effective: { model: 'm' } }),
      recordDispatchFollowThread: record,
      createDispatchLaunchSourceCoordinator: () => ({
        prepare: async () => ({ ok: true, operation: { state: 'prepared' } }),
        start: async () => ({ ok: true, operation: { state, rootMessageId: h.root } }),
      }),
    });
    const mode = ['--into', h.root, '--repo', '/repo'];
    await h.command(['--chat-id', chat, ...mode,
      '--bot-app', 'cli_target', '--brief', 'task']);
    expect(JSON.parse(h.stdout[0]!).success).toBe(state === 'awaiting_proof');
    if (!follows) expect(record).not.toHaveBeenCalled();
    else expect(record).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'source', sourceTurnId: 'om_source',
      messageId: h.root, targetChatId: chat, followThreadEpoch: 'e1', dispatchId: 'launch',
    }));
  });

  it('attributes the follow binding to the same fresh turn as the launch request', async () => {
    const h = harness('into', { freshTurnId: 'om_old_turn' });
    const record = vi.fn(() => true);
    const launchRequests: any[] = [];
    let contextCalls = 0;
    // Entry snapshot reads the old turn; the launch-time ancestor re-read sees
    // a rotated turn. The binding must align with the launch request, not the
    // stale entry snapshot.
    h.state.resolveSessionContext = () => {
      contextCalls += 1;
      return { sessionId: 'source', turnId: contextCalls === 1 ? 'om_old_turn' : 'om_new_turn' };
    };
    Object.assign(h.state, {
      isAbsolute: () => true, createDispatchLaunchId: () => 'launch',
      canonicalizeDispatchLaunchKickoff: vi.fn(), resolveCliDispatchSourceCredential: vi.fn(),
      createDispatchLaunchOperationStore: vi.fn(), sharedLaunchStage: vi.fn(), dispatchLaunchInspection: vi.fn(),
      requireSessionById: async (sessionId: string) => ({ sessionId, chatId: 'oc_chat', larkAppId: 'cli_source', followThreadEpoch: 'e1' }),
      createCliAdapterSync: vi.fn(), createDispatchModelProbe: vi.fn(),
      resolveDispatchLaunchSpec: async () => ({ ok: true, requested: { model: 'm' }, effective: { model: 'm' } }),
      recordDispatchFollowThread: record,
      createDispatchLaunchSourceCoordinator: () => ({
        prepare: async (request: any) => { launchRequests.push(request); return { ok: true, operation: { state: 'prepared' } }; },
        start: async () => ({ ok: true, operation: { state: 'awaiting_proof', rootMessageId: h.root } }),
      }),
    });
    await h.command(['--chat-id', 'oc_other', '--into', h.root, '--repo', '/repo',
      '--bot-app', 'cli_target', '--brief', 'task']);
    expect(launchRequests[0]!.source.turnId).toBe('om_new_turn');
    expect(record).toHaveBeenCalledWith(expect.objectContaining({
      sourceTurnId: 'om_new_turn', dispatchId: 'launch',
    }));
  });

  const directId = `dl_${'a'.repeat(32)}`;
  const directArgs = ['--title', 'Repo task', '--bot-app', 'cli_target', '--brief', 'task'];
  function directHarness(chatMode: 'normal' | 'topic' = 'normal', state: 'awaiting_proof' | 'delivery_unknown' = 'awaiting_proof') {
    const h = harness('dispatch', { chatMode, freshTurnId: 'om_source', taskTreeCardEnabled: true, sourceRootMessageId: 'om_parent' });
    const launchRequests: any[] = [];
    Object.assign(h.state, {
      isAbsolute: (p: string) => p.startsWith('/'), createDispatchLaunchId: () => directId,
      canonicalizeDispatchLaunchKickoff, dispatchLaunchInspection, requestDirectDispatch, safeRequirementUrl: () => true,
      sharedLaunchStage: vi.fn(),
      createCliAdapterSync: vi.fn(), createDispatchModelProbe: vi.fn(),
      resolveDispatchLaunchSpec: async () => ({ ok: true, requested: { model: 'm' }, effective: { model: 'm' } }),
      recordDispatchFollowThread: vi.fn(() => true),
    });
    h.postCurrentSessionDaemonRoute.mockImplementation(async ({ path, body }) => {
      if (path === '/api/sessions/source/dispatch-direct') {
        h.steps.push('direct');
        expect(body.targetOpenId).toBe('ou_target');
        launchRequests.push(body.request);
        const { directProtocol, dispatchId, targetLarkAppId, source, chatId, kickoff, requestedOverride, expiresAt } = body.request;
        const digest = `sha256:${'a'.repeat(64)}`;
        const createdAt = new Date(Date.parse(expiresAt) - 30_000).toISOString();
        return Response.json({ ok: true, operation: {
          schemaVersion: 1, directProtocol, dispatchId, targetLarkAppId, chatId, kickoff, requestedOverride,
          expiresAt, owner: 'source', state, sourceLarkAppId: source.larkAppId,
          ...(state === 'delivery_unknown' ? { errorCode: 'DELIVERY_UNKNOWN' } : {}),
          sourceSessionId: source.sessionId, sourceTurnId: source.turnId, createdAt, updatedAt: createdAt,
          rootMessageId: h.root, kickoffTurnId: h.root, targetSessionId: 'child', workerGeneration: 1,
          effectiveOverride: requestedOverride, launchIdentity: { cliId: 'codex', executable: 'codex', backendType: 'tmux',
            existingAppServer: false, codexRpcInput: false, cliRuntimeDigest: digest, botConfigDigest: digest, policyDigest: digest },
        } }) as any;
      }
      expect(path).toMatch(/dispatch-tree/);
      return { ok: true, json: async () => ({ ok: true }) } as any;
    });
    return { ...h, launchRequests };
  }

  it.each([
    { launch: ['--model', 'm', '--kind', 'review', '--task-id', 'REQ', '--task-url', 'https://example.com/req'], tree: true },
    { launch: ['--repo', '/srv/target', '--model', 'm'], tree: false },
    { launch: ['--repo', '/srv/target'], tree: false },
  ])('binds direct launch $launch through the source, then synchronizes both views', async ({launch, tree}) => {
    const h = directHarness();
    await h.command([...directArgs, ...launch, '--chat-id', 'oc_child']);
    expect(h.launchRequests, h.stdout[0]).toHaveLength(1);
    expect(h.stderr).toEqual([]);
    const request = h.launchRequests[0]!;
    expect(request).toMatchObject({ directProtocol: 'v1', chatId: 'oc_child',
      requestedOverride: launch.includes('--model') ? { model: 'm' } : null,
      source: { larkAppId: 'cli_source', sessionId: 'source', turnId: 'om_source' } });
    expect(request.source).not.toHaveProperty('callerUnionId');
    expect(request.kickoff.payload.workingDir).toBe(launch.includes('--repo') ? '/srv/target' : undefined);
    expect(h.replyMessage).not.toHaveBeenCalled();
    expect(h.state.ensureLocalBotCollaboration).not.toHaveBeenCalled();
    expect(h.state.waitForExactDispatchAcceptance).not.toHaveBeenCalled();
    expect(h.postCurrentSessionDaemonRoute.mock.calls[1]![0]!.body).toMatchObject({
      dispatchRoot: h.root, ...(tree ? { kind: 'review', taskId: 'REQ', taskUrl: 'https://example.com/req' } : {}),
    });
    expect(h.state.trySyncProjectDispatch).toHaveBeenCalledWith(expect.objectContaining({
      action: expect.objectContaining({ status: 'in_progress', directPhase: 'start', dispatchRoot: h.root }),
    }));
    expect((h.state as any).recordDispatchFollowThread).toHaveBeenCalledWith(expect.objectContaining({
      sourceTurnId: 'om_source', targetChatId: 'oc_child', messageId: h.root, dispatchId: request.dispatchId,
    }));
    expect(h.request).toHaveBeenCalledTimes(1);
    const receipt = JSON.parse(h.stdout[0]!);
    expect(receipt).toMatchObject({ success: true, taskSent: true, mode: 'dispatch', seedMessageId: h.root,
      threadRootId: h.root, threadId: null, dispatchId: request.dispatchId, state: 'awaiting_proof',
      requestedLaunch: request.requestedOverride });
    expect(receipt).not.toHaveProperty('effectiveRuntime');
  });

  it('reports the existing topic id with a single bounded lookup by the seed author', async () => {
    const h = directHarness('topic');
    const baseImport = h.state.__import;
    const readers: string[] = [];
    h.state.__import = async path => {
      const imported = await baseImport(path);
      if (path !== './im/lark/client.js') return imported;
      return { ...imported, getMessageThreadId: (appId: string, root: string, options: unknown) => {
        readers.push(appId);
        return (imported as any).getMessageThreadId(appId, root, options);
      } } as any;
    };
    await h.command([...directArgs, '--model', 'm', '--result-delivery', 'relay']);
    expect(JSON.parse(h.stdout[0]!).threadId).toBe(THREAD);
    expect(readers).toEqual(['cli_target']);
    expect(h.timeout).toHaveBeenCalledExactlyOnceWith(2000);
  });

  it('rejects a caller from another source session before granting or reserving a root', async () => {
    const h = directHarness();
    await expect(h.command([...directArgs, '--session-id', 'other', '--model', 'm'])).rejects.toThrow('受管 turn');
    expect(h.launchRequests).toHaveLength(0);
    expect(h.state.ensureLocalBotCollaboration).not.toHaveBeenCalled();
  });

  it.each(['connection', 'server'] as const)('retries a lost %s response with the exact operation and exposes its id', async loss => {
    const h = directHarness();
    const requests: unknown[] = [];
    h.postCurrentSessionDaemonRoute.mockImplementation(async ({ body }) => {
      requests.push(body);
      if (loss === 'connection') throw new Error('connection closed');
      return Response.json({ ok: false, errorCode: 'INTERNAL_ERROR', message: 'uncertain start' }, { status: 502 }) as any;
    });
    await h.command([...directArgs, '--model', 'm']);
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(requests[0]);
    const receipt = JSON.parse(h.stdout[0]!);
    expect(receipt).toMatchObject({ success: false, dispatchId: directId,
      errorCode: loss === 'connection' ? 'DIRECT_DISPATCH_UNCONFIRMED' : 'INTERNAL_ERROR' });
    expect(receipt).not.toHaveProperty('taskSent');
    expect(h.state.process.exitCode).toBe(1);
  });

  it('keeps the first delivery uncertain when the source turn rotates before replay', async () => {
    const h = directHarness();
    h.postCurrentSessionDaemonRoute.mockRejectedValueOnce(new Error('lost response'))
      .mockResolvedValueOnce(Response.json({ ok: false, errorCode: 'UNAUTHORIZED_SOURCE' }, { status: 403 }) as any);
    await h.command([...directArgs, '--model', 'm']);
    expect(h.postCurrentSessionDaemonRoute).toHaveBeenCalledTimes(2);
    const receipt = JSON.parse(h.stdout[0]!);
    expect(receipt).toMatchObject({ success: false, dispatchId: directId, errorCode: 'UNAUTHORIZED_SOURCE' });
    expect(receipt).not.toHaveProperty('taskSent');
  });

  it('reports a durable delivery_unknown without claiming the task was never sent', async () => {
    const h = directHarness('normal', 'delivery_unknown');
    await h.command([...directArgs, '--model', 'm']);
    expect(h.launchRequests).toHaveLength(1);
    const receipt = JSON.parse(h.stdout[0]!);
    expect(receipt).toMatchObject({ success: false, dispatchId: directId, state: 'delivery_unknown', seedMessageId: h.root });
    expect(receipt).not.toHaveProperty('taskSent');
    expect(h.state.trySyncProjectDispatch).not.toHaveBeenCalled();
  });

  it('preserves terminal source refusal without retry', async () => {
    const h = directHarness();
    h.postCurrentSessionDaemonRoute.mockImplementation(async () =>
      Response.json({ ok: false, errorCode: 'POLICY_DENIED' }, { status: 403 }) as any);
    await h.command([...directArgs, '--repo', '/work']);
    expect(h.postCurrentSessionDaemonRoute).toHaveBeenCalledTimes(1);
    expect(JSON.parse(h.stdout[0]!)).toMatchObject({ success: false, taskSent: false, errorCode: 'POLICY_DENIED' });
  });

  it.each(['cli_source', 'cli_target'])('refuses missing capability on %s before launch or grant', async disabled => {
    const h = directHarness();
    h.state.findDaemon = app => ({ sharedDispatchProtocol: 'v1', dispatchDirectOrchestrationProtocol: app === disabled ? '' : 'v1' });
    await expect(h.command([...directArgs, '--repo', '/srv/target'])).rejects.toThrow('exit:2');
    expect(JSON.parse(h.stderr[0]!)).toMatchObject({ errorCode: 'DISPATCH_PROTOCOL_UPGRADE_REQUIRED' });
    expect(h.postCurrentSessionDaemonRoute).not.toHaveBeenCalled();
    expect(h.state.ensureLocalBotCollaboration).not.toHaveBeenCalled();
  });

  it.each([
    ['--result-delivery', 'publish'], ['--result-delivery', 'publish-and-relay'], ['--result-delivery', 'reply'],
    ['--steer'], ['--delegate', 'schedule:create'], ['--no-delegate', 'schedule:create'],
    ['--bot', 'ou_target', '--repo', '/srv/target'],
  ])('rejects unsupported new-topic launch option %s before effects', async (...flags) => {
    const h = directHarness();
    await expect(h.command([...directArgs, '--model', 'm', ...flags])).rejects.toThrow('exit:2');
    expect(JSON.parse(h.stderr[0]!)).toMatchObject({ success: false, option: flags[0] });
    expect(h.postCurrentSessionDaemonRoute).not.toHaveBeenCalled();
    expect(h.state.ensureLocalBotCollaboration).not.toHaveBeenCalled();
  });

  it('preserves the zero-injection rejection for a non-relay direct launch', async () => {
    const h = directHarness();
    const baseImport = h.state.__import;
    h.state.__import = async path => path === './bot-registry.js'
      ? { ...await baseImport(path), loadBotConfigs: () => [{ larkAppId: 'cli_target', promptInjection: 'none' }] } as any
      : baseImport(path);
    await expect(h.command([...directArgs, '--model', 'm', '--result-delivery', 'publish'])).rejects.toThrow('exit:2');
    expect(JSON.parse(h.stderr[0]!)).toMatchObject({ errorCode: 'RESULT_DELIVERY_TARGET_UNSUPPORTED', option: '--result-delivery' });
    expect(h.steps).toEqual([]);
  });
});

describe('multi-topic-off legacy publish fallback', () => {
  const briefFile = { path: './legacy-task.md', content: '原始需求\n逐字第二行' };
  it('keeps the registered full-dispatch path when the gate is open', async () => {
    const h = harness('dispatch', { multiTopicEnabled: true, acceptance: 'accepted', resultDelivery: 'publish', briefFile });
    await h.run();
    expect(JSON.parse(h.stdout[0]!)).toMatchObject({ mode: 'dispatch', threadRootId: h.root, threadId: THREAD });
    expect(h.postCurrentSessionDaemonRoute.mock.calls.map(call => call[0]!.path)).toContain('/dispatch-report/register');
    expect(h.postCurrentSessionDaemonRoute.mock.calls[0]![0]!.body).not.toHaveProperty('legacyPublishFallback');
  });
  it('uses a top-level seed and existing-topic kickoff when the gate is closed', async () => {
    const h = harness('dispatch', { multiTopicEnabled: false, acceptance: 'accepted', resultDelivery: 'publish', briefFile });
    await h.run();
    expect(JSON.parse(h.stdout[0]!)).toMatchObject({
      success: true, mode: 'legacy-fallback', taskSent: true,
      seedMessageId: h.root, threadRootId: h.root, threadId: THREAD,
      kickoffMessageId: 'om_kickoff', transportState: 'dispatched', acceptanceState: 'accepted',
    });
    expect(h.steps).toEqual(['seed', 'reply', 'lookup']);
    expect(h.postCurrentSessionDaemonRoute.mock.calls.map(call => call[0]!.path))
      .toEqual(['/dispatch-report/register', '/api/dispatch-user/deliver']);
    expect(h.postCurrentSessionDaemonRoute.mock.calls[0]![0]!.body).toMatchObject({
      legacyPublishFallback: true, resultDelivery: 'publish', acceptanceRequested: true,
    });
    expect(h.state.ensureLocalBotCollaboration).toHaveBeenCalledExactlyOnceWith('oc_chat', ['cli_source', 'cli_target']);
    expect(h.persistDispatchLifecycle).not.toHaveBeenCalled();
    const kickoffContent = h.replyMessage.mock.calls[0]![2];
    expect(kickoffContent).toContain('原始需求');
    expect(kickoffContent).not.toContain('botmux report');
  });
  it('supports the canonical brief-base64 replay used by sandbox host watchers', async () => {
    const h = harness('dispatch', { multiTopicEnabled: false, acceptance: 'accepted', resultDelivery: 'publish',
      briefBase64: Buffer.from(briefFile.content, 'utf8').toString('base64') });
    await h.run();
    expect(JSON.parse(h.stdout[0]!)).toMatchObject({ mode: 'legacy-fallback', threadRootId: h.root, threadId: THREAD });
    expect(h.replyMessage.mock.calls[0]![2]).toContain('逐字第二行');
  });
  it('does not silently drop richer options through the legacy path', async () => {
    const h = harness('dispatch', { multiTopicEnabled: false, acceptance: 'accepted' });
    await expect(h.run()).rejects.toThrow('exit:2');
    expect(h.stderr.join('\n')).toContain('multi_topic_disabled');
    expect(h.replyMessage).not.toHaveBeenCalled();
    expect(h.state.ensureLocalBotCollaboration).not.toHaveBeenCalled();
    expect(h.postCurrentSessionDaemonRoute).not.toHaveBeenCalled();
  });
  it('fails closed before either message when collaboration grants fail', async () => {
    const h = harness('dispatch', { multiTopicEnabled: false, acceptance: 'accepted', resultDelivery: 'publish', briefFile, grantFailure: 'grant denied' });
    await expect(h.run()).rejects.toThrow('exit:1');
    expect(h.stderr.join('\n')).toContain('grant denied');
    expect(h.replyMessage).not.toHaveBeenCalled();
    expect(h.postCurrentSessionDaemonRoute).not.toHaveBeenCalled();
  });
  it('does not touch lifecycle registry state when the kickoff fails after the seed', async () => {
    const h = harness('dispatch', { multiTopicEnabled: false, acceptance: 'accepted', resultDelivery: 'publish', briefFile, failure: 'send' });
    await expect(h.run()).rejects.toThrow('exit:1');
    expect(JSON.parse(h.stderr.at(-1)!)).toMatchObject({ threadRootId: h.root, transportState: 'failed' });
    expect(h.persistDispatchLifecycle).not.toHaveBeenCalled();
  });
  it.each([{ failure: undefined }, { failure: 'send' as const }])('leaves no empty registry on disk after seed outcome: %j', async ({ failure }) => {
    const realDataDir = mkdtempSync(joinPath(tmpdir(), 'dispatch-legacy-registry-'));
    try {
      const h = harness('dispatch', { multiTopicEnabled: false, acceptance: 'accepted', resultDelivery: 'publish', briefFile, realDataDir, ...(failure ? { failure } : {}) });
      if (failure) await expect(h.run()).rejects.toThrow('exit:1');
      else await h.run();
      expect(existsSync(joinPath(realDataDir, 'orchestrate-dispatch.json'))).toBe(false);
    } finally {
      rmSync(realDataDir, { recursive: true, force: true });
    }
  });
});

for (const mode of ['dispatch', 'standby', 'into'] as const) {
  describe(mode + ' task-tree card gate', () => {
    it('OFF: persists no attemptStartedAt and makes no /dispatch-tree IPC (pre-card shape)', async () => {
      const h = harness(mode, { taskTreeCardEnabled: false });
      await h.run();
      expect(h.persistDispatchLifecycle).toHaveBeenCalledTimes(1);
      for (const call of h.persistDispatchLifecycle.mock.calls) {
        expect((call[0] as Record<string, unknown>).attemptStartedAt).toBeUndefined();
      }
      expect(h.postCurrentSessionDaemonRoute.mock.calls.map(c => c[0]!.path))
        .not.toContain(expect.stringContaining('dispatch-tree'));
    });

    it('ON: persists attemptStartedAt and calls the dispatch-tree IPC once', async () => {
      const h = harness(mode, { taskTreeCardEnabled: true });
      await h.run();
      expect((h.persistDispatchLifecycle.mock.calls[0]![0] as Record<string, unknown>).attemptStartedAt)
        .toEqual(expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/));
      const treeCalls = h.postCurrentSessionDaemonRoute.mock.calls
        .filter(c => c[0]!.path.includes('dispatch-tree'));
      expect(treeCalls).toHaveLength(1);
    });
  });
}

for (const mode of ['dispatch', 'standby', 'into'] as const) {
  describe(mode + ' metadata failures', () => {
    it.each([undefined, null, '', '   ', 'om_seed', 'omt_', 'omt_bad value', 123])(
      'returns null for unavailable or invalid thread_id %s without changing old fields', async threadId => {
        const h = harness(mode, { threadId });
        await h.run();
        expect(JSON.parse(h.stdout[0])).toEqual({ ...oldReceipt(mode), threadId: null });
        expect(h.stderr).toEqual([]);
        expect(h.state.process.exitCode).toBe(0);
      },
    );
    it.each(['permission', 'network', 'timeout'] as const)('preserves success on %s lookup failure', async failure => {
      const h = harness(mode, { failure });
      await h.run();
      expect(JSON.parse(h.stdout[0])).toEqual({ ...oldReceipt(mode), threadId: null });
      expect(h.stderr).toEqual([]);
      expect(h.state.process.exitCode).toBe(0);
      expect(h.persistDispatchLifecycle).toHaveBeenCalledTimes(1);
      expect(h.request).toHaveBeenCalledTimes(1);
    });
    it('preserves transport failure and does not query metadata after a failed reply', async () => {
      const h = harness(mode, { failure: 'send' });
      await expect(h.run()).rejects.toThrow('exit:1');
      expect(h.stdout).toEqual([]);
      expect(JSON.parse(h.stderr[0])).toEqual({
        success: false, sourceSessionId: 'source', targetAppIds: [], chatId: 'oc_chat',
        threadRootId: h.root, threadId: null, transportState: 'failed', acceptanceState: 'failed',
        errorCode: 'TRANSPORT_FAILED', detail: 'reply failed',
      });
      expect(h.request).not.toHaveBeenCalled();
    });
  });
}

it.each(['dispatch', 'into'] as const)('%s reports a resumable consent wait without failing the task', async mode => {
  const h = harness(mode, { consentPending: true, acceptance: 'accepted' });
  await h.run();
  expect(JSON.parse(h.stderr.at(-1)!)).toMatchObject({ errorCode: 'TASK_CONSENT_PENDING', taskSent: false, threadRootId: h.root });
  expect(h.persistDispatchLifecycle).not.toHaveBeenCalled();
  expect(h.replyMessage).not.toHaveBeenCalled();
});

it.each(['dispatch', 'into'] as const)('%s preserves a task consent refusal without reporting transport failure', async mode => {
  const h = harness(mode, { consentDenied: true, acceptance: 'accepted', taskTreeCardEnabled: true });
  await h.run();
  const result = JSON.parse(h.stderr.at(-1)!);
  expect(result).toMatchObject({
    success: false, taskSent: false, errorCode: 'TASK_CONSENT_DENIED',
    sourceSessionId: 'source', targetAppIds: ['cli_target'], chatId: 'oc_chat', threadRootId: h.root,
  });
  expect(result).not.toHaveProperty('transportState');
  expect(result).not.toHaveProperty('acceptanceState');
  expect(h.stdout).toEqual([]);
  expect(h.state.process.exitCode).toBe(1);
  expect(h.persistDispatchLifecycle).not.toHaveBeenCalled();
  expect(h.replyMessage).not.toHaveBeenCalled();
  expect(h.request).not.toHaveBeenCalled();
  expect(h.postCurrentSessionDaemonRoute.mock.calls.map(c => c[0]!.path))
    .not.toContain(expect.stringContaining('dispatch-tree'));
});

it.each(['dispatch', 'into'] as const)('%s keeps acceptance timeout independent from thread metadata', async mode => {
  const h = harness(mode, { acceptance: 'timed_out' });
  await h.run();
  expect(JSON.parse(h.stdout[0])).toMatchObject({
    success: false, taskSent: true, threadId: THREAD, threadRootId: h.root,
    transportState: 'dispatched', acceptanceState: 'timed_out', errorCode: 'ACCEPTANCE_TIMEOUT',
    accepted: false, acceptedBotAppIds: [], missingBotAppIds: ['cli_target'],
  });
  expect(h.state.process.exitCode).toBe(1);
});

describe('dispatch --bot-app live membership failures', () => {
  // 真实的严格解析器，只替换 larkGet 与本机 Bot 配置。
  function liveResolver(larkGet: (client: { appId: string }, url: string) => Promise<unknown>) {
    const code = extract('src/im/lark/client.ts',
      ['listChatBotsViaMembersBots', 'resolveCurrentChatBotOpenIdsByLarkAppIds']);
    const client = (appId: string) => ({ appId });
    const scope = {
      config: { chatBotDiscovery: { listBotsApiTimeoutMs: 20 }, session: { dataDir: '/isolated/data' } },
      getBotClient: client,
      getAllBotClients: () => ['cli_source', 'cli_target'].map(appId => ({ appId, client: client(appId) })),
      readFileSync: () => JSON.stringify([{ larkAppId: 'cli_target', botName: 'Target' }]),
      join: (...parts: string[]) => parts.join('/'),
      larkGet,
      LarkCallTimeoutError,
      withLarkCallTimeout,
    };
    return new Function('scope', 'with (scope) { ' + code + '; return resolveCurrentChatBotOpenIdsByLarkAppIds; }')(scope);
  }
  const hang = () => new Promise<never>(() => {});
  const liveRows = async () => ({ code: 0, data: { items: [{ bot_id: 'ou_target', bot_name: 'Target' }] } });

  it.each([
    ['/members/bots', (_c: { appId: string }, url: string) => (url.endsWith('/members/bots') ? hang() : liveRows())],
    ['is_in_chat', (_c: { appId: string }, url: string) => (url.endsWith('/members/bots') ? liveRows() : hang())],
  ])('names the timeout env var when %s is slower than the deadline', async (_label, larkGet) => {
    const h = harness('dispatch', { resolveBotApps: liveResolver(larkGet) });
    await expect(h.run()).rejects.toThrow('exit:1');
    expect(h.stderr.join('\n')).toContain('BOTMUX_LARK_LIST_BOTS_API_TIMEOUT_MS');
    expect(h.replyMessage).not.toHaveBeenCalled();
    expect(h.postCurrentSessionDaemonRoute).not.toHaveBeenCalled();
  });

  it.each([
    { code: 99991672, msg: 'permission denied' },
    { code: 232011, msg: 'upstream timed out after 20ms' },
  ])('does not suggest the timeout env var for Feishu business error $code', async body => {
    const h = harness('dispatch', { resolveBotApps: liveResolver(async () => body) });
    await expect(h.run()).rejects.toThrow('exit:1');
    const stderr = h.stderr.join('\n');
    expect(stderr).toContain(String(body.code));
    expect(stderr).not.toContain('BOTMUX_LARK_LIST_BOTS_API_TIMEOUT_MS');
  });
});

describe('dispatch --into completion protocol gating', () => {
  const SECRET = 'test-into-binding-secret';
  const legacyBinding = () => createDispatchReportBinding(SECRET, {
    dispatchRoot: 'om_existing',
    targetLarkAppId: 'cli_source',
    targetSessionId: 'session-old',
    sourceName: '旧版群编排子任务',
    issuedAt: '2026-08-10T00:00:00.000Z',
  });
  const kickoffText = (h: ReturnType<typeof harness>): string => {
    const content = h.replyMessage.mock.calls[0]?.[2] as string;
    const parsed = JSON.parse(content) as { zh_cn: { content: Array<Array<{ tag: string; text?: string }>> } };
    return parsed.zh_cn.content.flat().filter(node => node.tag === 'text').map(node => node.text).join('\n');
  };

  it('omits botmux report --dispatch-root when --into targets an unregistered topic', async () => {
    const h = harness('into', { acceptance: 'accepted', bindingSecret: SECRET, dispatchRegistry: {} });
    await h.run();
    const text = kickoffText(h);
    expect(text).toContain('完成任务');
    expect(text).not.toContain('botmux report --dispatch-root');
    expect(text).not.toContain('不要在本话题 @ 来源 bot');
  });

  it('omits botmux report --dispatch-root when --into targets a topic bound to another orchestrator', async () => {
    const foreignBinding = createDispatchReportBinding(SECRET, {
      dispatchRoot: 'om_existing',
      targetLarkAppId: 'cli_other_lead',
      targetSessionId: 'other-session',
      targetChatId: 'oc_chat',
      targetScope: 'thread',
      sourceName: '其他编排',
      issuedAt: '2026-11-24T00:00:00.000Z',
    });
    const h = harness('into', {
      acceptance: 'accepted',
      bindingSecret: SECRET,
      dispatchRegistry: { om_existing: { reportBinding: foreignBinding } },
    });
    await h.run();
    expect(kickoffText(h)).not.toContain('botmux report --dispatch-root');
  });

  it('hands off canonical argv with a frozen brief and without the caller session id', async () => {
    const handoffBinding = createDispatchReportBinding(SECRET, {
      dispatchRoot: 'om_existing', targetLarkAppId: 'cli_source', targetSessionId: 'owner',
      targetChatId: 'oc_chat', targetScope: 'thread', sourceName: '原话题编排',
      issuedAt: '2026-11-24T00:00:00.000Z',
    });
    const h = harness('into', {
      acceptance: 'accepted', resultDelivery: 'publish-and-relay', freshTurnId: 'om_caller_turn',
      bindingSecret: SECRET, dispatchRegistry: { om_existing: { reportBinding: handoffBinding } },
      briefFile: { path: './task.md', content: '批次正文\n第二行' },
    });
    await expect(h.run()).rejects.toThrow('exit:0');
    expect(h.postSessionCliIpc).toHaveBeenCalledTimes(1);
    const [, sessionId, route, body] = h.postSessionCliIpc.mock.calls[0]!;
    expect(sessionId).toBe('source');
    expect(route).toBe('dispatch-handoff');
    const expected = buildDispatchHandoffRequest({
      dispatchRoot: 'om_existing',
      argv: ['dispatch', '--session-id', 'source', '--bot-app', 'cli_target', '--into', 'om_existing',
        '--brief-file', './task.md', '--result-delivery', 'publish-and-relay'],
      briefSnapshot: '批次正文\n第二行',
      origin: { sessionId: 'source', larkAppId: 'cli_source', turnId: 'om_caller_turn' },
    });
    expect(expected.ok).toBe(true);
    if (!expected.ok) return;
    expect(body).toEqual({
      rootMessageId: 'om_existing', argv: expected.value.argv, turnId: expected.value.turnId,
      originTurnId: 'om_caller_turn',
    });
    expect(body.prompt).toBeUndefined();
    expect(body.argv).not.toContain('./task.md');
    const replay = parseDispatchArgs(body.argv.slice(1));
    const replayBrief = replay.ok
      ? replay.value.brief ?? ((replay.value as any).briefBase64
        ? Buffer.from((replay.value as any).briefBase64, 'base64').toString('utf8') : undefined)
      : undefined;
    expect(replayBrief).toBe('批次正文\n第二行');
  });

  it('decodes the base64 brief when the owner replays the command', async () => {
    const brief = 'nul\0and\x1b[31m\n批次正文';
    const h = harness('into', {
      sourceRootMessageId: 'om_existing', briefBase64: Buffer.from(brief, 'utf8').toString('base64'),
    });
    await h.run();
    expect(kickoffText(h)).toContain(brief);
  });

  it('keeps botmux report --dispatch-root when --into targets a verified dispatch bound to this caller', async () => {
    const ownBinding = createDispatchReportBinding(SECRET, {
      dispatchRoot: 'om_existing',
      targetLarkAppId: 'cli_source',
      targetSessionId: 'source',
      targetChatId: 'oc_chat',
      targetScope: 'thread',
      sourceName: '子任务',
      issuedAt: '2026-11-24T00:00:00.000Z',
    });
    const h = harness('into', {
      acceptance: 'accepted',
      bindingSecret: SECRET,
      dispatchRegistry: { om_existing: { reportBinding: ownBinding } },
    });
    await h.run();
    expect(kickoffText(h)).toContain('botmux report --dispatch-root om_existing');
  });

  it('omits legacy report protocol when --into --bot stays in the caller own topic', async () => {
    const h = harness('into', { sourceRootMessageId: 'om_existing' });
    await h.run();
    const text = kickoffText(h);
    expect(text).toContain('完成任务');
    expect(text).not.toContain('botmux report');
    expect(text).not.toContain('不要在本话题 @ 主bot');
  });

  it('keeps botmux report --dispatch-root in chat-scope even when currentReplyTarget or active turn points to the bound topic', async () => {
    const chatBinding = createDispatchReportBinding(SECRET, {
      dispatchRoot: 'om_existing',
      targetLarkAppId: 'cli_source',
      targetSessionId: 'source',
      targetChatId: 'oc_chat',
      targetScope: 'chat',
      sourceName: '群编排子任务',
      issuedAt: '2026-11-24T00:00:00.000Z',
    });
    const hQueuedOverwrite = harness('into', {
      acceptance: 'accepted',
      sourceScope: 'chat',
      envTurnId: 'turn-a',
      sourceReplyTargets: { 'turn-a': { rootMessageId: 'om_topic_a', turnId: 'turn-a' } },
      sourceCurrentReplyTarget: { rootMessageId: 'om_existing', turnId: 'turn-b' },
      bindingSecret: SECRET,
      dispatchRegistry: { om_existing: { reportBinding: chatBinding } },
    });
    await hQueuedOverwrite.run();
    expect(kickoffText(hQueuedOverwrite)).toContain('botmux report --dispatch-root om_existing');

    const hSameTopicActive = harness('into', {
      acceptance: 'accepted',
      sourceScope: 'chat',
      envTurnId: 'turn-b',
      sourceReplyTargets: { 'turn-b': { rootMessageId: 'om_existing', turnId: 'turn-b' } },
      sourceCurrentReplyTarget: { rootMessageId: 'om_existing', turnId: 'turn-b' },
      bindingSecret: SECRET,
      dispatchRegistry: { om_existing: { reportBinding: chatBinding } },
    });
    await hSameTopicActive.run();
    expect(kickoffText(hSameTopicActive)).toContain('botmux report --dispatch-root om_existing');
  });

  it('keeps legacy report protocol when the exact chat turn only quotes the into root', async () => {
    const h = harness('into', {
      sourceScope: 'chat',
      freshTurnId: 'turn-quote',
      sourceReplyTargets: {
        'turn-quote': { rootMessageId: 'om_existing', turnId: 'turn-quote', quoteOnly: true },
      },
    });
    await h.run();
    expect(kickoffText(h)).toContain('--legacy-dispatch');
  });

  it('keeps legacy report protocol when only a stale env turn points to the into root', async () => {
    const h = harness('into', {
      sourceScope: 'chat',
      envTurnId: 'turn-stale-spawn',
      sourceReplyTargets: {
        'turn-stale-spawn': { rootMessageId: 'om_existing', turnId: 'turn-stale-spawn' },
      },
      sourceCurrentReplyTarget: { rootMessageId: 'om_current', turnId: 'turn-current' },
    });
    await h.run();
    expect(kickoffText(h)).toContain('--legacy-dispatch');
  });

  it('uses fresh process-tree turn identity instead of stale env or a later queued reply target', async () => {
    const hSameTurn = harness('into', {
      sourceScope: 'chat',
      freshTurnId: 'turn-a',
      envTurnId: 'turn-stale-spawn',
      sourceReplyTargets: {
        'turn-a': { rootMessageId: 'om_existing', turnId: 'turn-a' },
        'turn-stale-spawn': { rootMessageId: 'om_other', turnId: 'turn-stale-spawn' },
      },
      sourceCurrentReplyTarget: { rootMessageId: 'om_other', turnId: 'turn-b' },
    });
    await hSameTurn.run();
    expect(kickoffText(hSameTurn)).not.toContain('botmux report');

    const hCrossTurn = harness('into', {
      sourceScope: 'chat',
      freshTurnId: 'turn-a',
      envTurnId: 'turn-stale-spawn',
      sourceReplyTargets: {
        'turn-a': { rootMessageId: 'om_topic_a', turnId: 'turn-a' },
        'turn-stale-spawn': { rootMessageId: 'om_existing', turnId: 'turn-stale-spawn' },
      },
      sourceCurrentReplyTarget: { rootMessageId: 'om_existing', turnId: 'turn-b' },
    });
    await hCrossTurn.run();
    expect(kickoffText(hCrossTurn)).toContain('--legacy-dispatch');
  });

  it('accepts env turn identity only for a parent-bound authorized host relay', async () => {
    const base = {
      sourceScope: 'chat' as const,
      envTurnId: 'turn-a',
      hostRelayAuthorized: true,
      workerPid: 4242,
      sourceReplyTargets: { 'turn-a': { rootMessageId: 'om_existing', turnId: 'turn-a' } },
    };
    const hTrusted = harness('into', { ...base, parentPid: 4242 });
    await hTrusted.run();
    expect(kickoffText(hTrusted)).not.toContain('botmux report');

    const hWrongParent = harness('into', { ...base, parentPid: 4343 });
    await hWrongParent.run();
    expect(kickoffText(hWrongParent)).toContain('--legacy-dispatch');
  });

  it.each(['relay', 'publish'] as const)('keeps %s protocol for a proven legacy chat-scope successor', async resultDelivery => {
    const h = harness('into', {
      acceptance: 'accepted',
      resultDelivery,
      sourceScope: 'chat',
      bindingSecret: SECRET,
      dispatchRegistry: { om_existing: { reportBinding: legacyBinding() } },
      additionalSessions: [{
        sessionId: 'session-old', larkAppId: 'cli_source', chatId: 'oc_chat', scope: 'chat', status: 'closed',
      }],
    });
    await h.run();
    const text = kickoffText(h);
    expect(text).toContain('botmux report --dispatch-root om_existing');
    if (resultDelivery === 'publish') expect(text).toContain('--delivery publish');
  });

  it('rejects legacy successor protocol when the original is active or the successor is not unique', async () => {
    const activeOriginal = harness('into', {
      acceptance: 'accepted', sourceScope: 'chat', bindingSecret: SECRET,
      dispatchRegistry: { om_existing: { reportBinding: legacyBinding() } },
      additionalSessions: [{
        sessionId: 'session-old', larkAppId: 'cli_source', chatId: 'oc_chat', scope: 'chat', status: 'active',
      }],
    });
    await activeOriginal.run();
    expect(kickoffText(activeOriginal)).not.toContain('botmux report --dispatch-root');

    const ambiguous = harness('into', {
      acceptance: 'accepted', sourceScope: 'chat', bindingSecret: SECRET,
      dispatchRegistry: { om_existing: { reportBinding: legacyBinding() } },
      additionalSessions: [
        { sessionId: 'session-old', larkAppId: 'cli_source', chatId: 'oc_chat', scope: 'chat', status: 'closed' },
        { sessionId: 'session-other', larkAppId: 'cli_source', chatId: 'oc_chat', scope: 'chat', status: 'active' },
      ],
    });
    await ambiguous.run();
    expect(kickoffText(ambiguous)).not.toContain('botmux report --dispatch-root');

    const fallbackSelectsOther = harness('into', {
      acceptance: 'accepted', sourceScope: 'chat', sourceStatus: 'closed', bindingSecret: SECRET,
      dispatchRegistry: { om_existing: { reportBinding: legacyBinding() } },
      additionalSessions: [
        { sessionId: 'session-old', larkAppId: 'cli_source', chatId: 'oc_chat', scope: 'chat', status: 'closed' },
        { sessionId: 'session-other', larkAppId: 'cli_source', chatId: 'oc_chat', scope: 'chat', status: 'active' },
      ],
    });
    await fallbackSelectsOther.run();
    expect(kickoffText(fallbackSelectsOther)).not.toContain('botmux report --dispatch-root');

    const crossChat = harness('into', {
      acceptance: 'accepted', sourceScope: 'chat', bindingSecret: SECRET,
      dispatchRegistry: { om_existing: { reportBinding: legacyBinding() } },
      additionalSessions: [{
        sessionId: 'session-old', larkAppId: 'cli_source', chatId: 'oc_other', scope: 'chat', status: 'closed',
      }],
    });
    await crossChat.run();
    expect(kickoffText(crossChat)).not.toContain('botmux report --dispatch-root');
  });

  it('rejects a legacy successor when the original session was thread-scope', async () => {
    const h = harness('into', {
      acceptance: 'accepted', resultDelivery: 'publish', sourceScope: 'chat', bindingSecret: SECRET,
      dispatchRegistry: { om_existing: { reportBinding: legacyBinding() } },
      additionalSessions: [{
        sessionId: 'session-old', larkAppId: 'cli_source', chatId: 'oc_chat', scope: 'thread', status: 'closed',
      }],
    });
    await expect(h.run()).rejects.toThrow('exit:1');
    expect(h.replyMessage).not.toHaveBeenCalled();
  });

  it('rejects a moved original row that conflicts with the signed target chat', async () => {
    const movedBinding = createDispatchReportBinding(SECRET, {
      dispatchRoot: 'om_existing',
      targetLarkAppId: 'cli_source',
      targetSessionId: 'session-old',
      targetChatId: 'oc_original',
      targetScope: 'chat',
      sourceName: '群编排子任务',
      issuedAt: '2026-11-24T00:00:00.000Z',
    });
    const h = harness('into', {
      acceptance: 'accepted', sourceScope: 'chat', bindingSecret: SECRET,
      dispatchRegistry: { om_existing: { reportBinding: movedBinding } },
      additionalSessions: [{
        sessionId: 'session-old', larkAppId: 'cli_source', chatId: 'oc_chat', scope: 'chat', status: 'closed',
      }],
    });
    await h.run();
    expect(kickoffText(h)).not.toContain('botmux report --dispatch-root');
  });
});

describe('kickoff completion protocol placement', () => {
  const deliveryBody = (h: ReturnType<typeof harness>) => {
    const call = h.postCurrentSessionDaemonRoute.mock.calls
      .map(([input]) => input as { path: string; body: any })
      .find(input => input.path === '/api/dispatch-user/deliver');
    if (!call) throw new Error('no delivery request');
    return call.body;
  };
  const postText = (json: string) => JSON.parse(json).zh_cn.content.flat()
    .map((node: { tag: string; text?: string }) => node.text ?? '').join('\n');

  it.each(['dispatch', 'into'] as const)('%s --bot-app posts the brief only and hands the protocol over as hidden context', async mode => {
    // `--into` keeps the protocol only for a verified binding to this caller.
    const secret = 'test-placement-binding-secret';
    const h = harness(mode, mode === 'into' ? {
      acceptance: 'accepted',
      bindingSecret: secret,
      dispatchRegistry: { om_existing: { reportBinding: createDispatchReportBinding(secret, {
        dispatchRoot: 'om_existing', targetLarkAppId: 'cli_source', targetSessionId: 'source',
        targetChatId: 'oc_chat', targetScope: 'thread', sourceName: '子任务', issuedAt: '2026-11-24T00:00:00.000Z',
      }) } },
    } : { acceptance: 'accepted' });
    await h.run();
    const body = deliveryBody(h);
    expect(postText(body.visibleContent)).toContain('完成任务');
    expect(postText(body.visibleContent)).not.toContain('完成回报');
    expect(postText(body.visibleContent)).not.toContain('botmux report');
    expect(body.completionProtocol).toEqual({
      dispatchRoot: h.root,
      resultDelivery: 'relay',
      sameTopicSendEnabled: false,
      // `--into` a verified bound root pins the exact kickoff generation so a
      // later redispatch cannot be mistaken for the original task.
      ...(mode === 'into' ? { reportRequiresExact: true } : {}),
    });
    // An older source daemon ignores the new fields and posts `content`: the
    // protocol must still be there, so a deploy skew never loses it.
    expect(postText(body.content)).toContain(`botmux report --dispatch-root ${h.root}`);
  });

  it.each(['dispatch', 'into'] as const)('%s legacy --bot (possibly another machine) keeps the visible footer', async mode => {
    const h = harness(mode);
    await h.run();
    const body = deliveryBody(h);
    // No hidden protocol: a registered root posts `content` (inline footer);
    // the brief-only copy is used only when the root is not a dispatch at all.
    expect(body.completionProtocol).toBeUndefined();
    expect(postText(body.visibleContent)).not.toContain('完成回报');
    expect(postText(body.content)).toContain('— 完成回报 —');
    expect(postText(body.content)).toContain('--legacy-dispatch');
  });
});

it('runs the shared CLI against one root, targets only unaccepted rows, and never invokes legacy lifecycle sync', async () => {
  const h = harness('dispatch');
  const rows = [{ target: 'cli_target', accepted: false }, { target: 'cli_done', accepted: true }];
  const original = h.state.__import;
  Object.assign(h.state, { __import: async (path: string) => {
    if (path === './bot-registry.js') return { registerBot: () => {}, loadBotConfigs: () => [
      { larkAppId: 'cli_source' }, { larkAppId: 'cli_target' }, { larkAppId: 'cli_done' },
    ] };
    return original(path);
  } });
  h.postCurrentSessionDaemonRoute.mockImplementation(async ({ path, body }) => {
    let receipt: Record<string, unknown> = { ok: true, runId: 'run', root: 'om_work', rows };
    if (path === '/api/dispatch-user/deliver') {
      expect(body).toMatchObject({ rootId: 'om_work', sharedRow: 'cli_target', targetAppIds: ['cli_target'] });
      expect(JSON.parse(body.content).zh_cn.content[0][0].user_id).toBe('ou_target');
      receipt = { ok: true, messageId: 'om_kickoff' };
    } else {
      expect(path).toBe(SHARED_ROUTE);
      if (body.op === 'observe') rows[0]!.accepted = true;
    }
    return { ok: true, json: async () => receipt } as any;
  });
  const args = ['--session-id', 'source', '--title', 'review', '--shared-thread', 'review42', '--brief', 'check',
    '--bot-app', 'cli_target', '--bot-app', 'cli_done'];
  await h.command(args);
  await h.command(args);
  expect(JSON.parse(h.stdout.at(-1)!)).toMatchObject({ success: true, root: 'om_work' });
  expect(h.postCurrentSessionDaemonRoute.mock.calls.filter(([call]) => call.path === '/api/dispatch-user/deliver')).toHaveLength(1);
  expect(h.persistDispatchLifecycle).not.toHaveBeenCalled();
});
