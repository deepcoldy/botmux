import { configuredCliExecutionMode, delegatedCliExecutionAllowed } from '../src/core/cli-execution-mode.js';
import { normalizeScheduleResultDelivery, isSchedulePrivateDelivery, SCHEDULE_PRIVATE_CHAT_ID } from '../src/core/schedule-result-targets.js';
import { matchingScheduleBotGrant } from '../src/core/schedule-bot-grant.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { authorizeSessionScopedIpc } from '../src/core/daemon-ipc-session-auth.js';
import { dispatchCallerFromReply, resolveDispatchSenderUnionId, scheduleCreateCapabilities } from '../src/core/dispatch-user-delegation.js';
import { resolveRunAs } from '../src/core/run-as.js';
import { pickTurnReplyTarget, registryTurnMayAuthenticateHuman } from '../src/core/reply-target.js';
import { isSilentMessageListenerSession, messageListenerSendBlocked } from '../src/core/message-listener-silence.js';
import { computeInputHash } from '../src/utils/canonical-input-hash.js';
import { SCHEDULE_DELEGATION_DEFAULT_MAX_TASKS_PER_TURN } from '../src/global-config.js';
import { capabilityOn, parseTriggerUserAuthConfig } from '../src/services/trigger-user-auth.js';
import { capabilityOfTool, bytecloudBrokerEnabled } from '../src/core/identity-policy.js';
import { validateScheduleChildOneShot } from '../src/core/schedule-child-one-shot.js';
import {
  isBotAuthoredTurnCaller,
  matchingScheduleBotTurnFollowUpGrant,
  scheduleBotTurnFollowUpGrantId,
  validateScheduleBotTurnFollowUp,
} from '../src/core/schedule-bot-turn-follow-up.js';
import { askAnswerForTurn, rememberAskAnswerTurn } from '../src/core/ask-answer-turn.js';
import { askAnswerScheduleScopeAllowed, countLiveTalkerTasks, effectiveTalkerSchedulePolicy, talkerSchedulePolicy, talkerScheduleScopeError } from '../src/core/schedule-talker.js';
import {
  assertScheduledAuthorityCurrent,
  authorizeScheduledTurn,
  parseScheduledTurnId,
  readScheduledTaskFromAuthority,
} from '../src/core/scheduled-turn-provenance.js';
import { noteManagedTurnPublication } from '../src/core/managed-turn-epoch.js';
import * as realScheduler from '../src/core/scheduler.js';
import { parseSchedule } from '../src/core/scheduler.js';
import { config } from '../src/config.js';
import { ScheduleAuthorityStore } from '../src/services/schedule-authority-store.js';
import * as scheduleStore from '../src/services/schedule-store.js';

// A real directory: capabilityScheduleWorkingDir realpaths both sides.
const REPO = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-sched-repo-')));

const source = ts.createSourceFile(
  'daemon.ts', readFileSync('src/daemon.ts', 'utf8'), ts.ScriptTarget.Latest, true,
);
const route = source.statements.find(node => ts.isExpressionStatement(node)
  && ts.isCallExpression(node.expression)
  && node.expression.expression.getText(source) === 'ipcRoute'
  && node.expression.arguments[1]?.getText(source) === 'SCHEDULE_DELEGATED_ADD_ROUTE') as ts.ExpressionStatement;
const handler = (route.expression as ts.CallExpression).arguments[2];
const callerHelper = source.statements.find(node => ts.isFunctionDeclaration(node)
  && node.name?.text === 'scheduleCallerForTurn');
const workingDirHelper = source.statements.find(node => ts.isFunctionDeclaration(node)
  && node.name?.text === 'capabilityScheduleWorkingDir');
const code = ts.transpileModule(`${callerHelper?.getText(source) ?? ''}
${workingDirHelper?.getText(source) ?? ''}
const handler = ${handler.getText(source)}`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText;

/** The audit argument every direct (session-bound) create must carry: the
 *  server-side live turn, never a body value. */
const DIRECT_TURN = { directTurn: {
  turnId: 'om_kickoff', maxTasksPerTurn: SCHEDULE_DELEGATION_DEFAULT_MAX_TASKS_PER_TURN,
}, creatingTurn: { sessionId: 'target-session', turnId: 'om_kickoff' } };

function harness(overrides: Record<string, unknown> = {}) {
  const turnId = 'om_kickoff';
  const ds: any = {
    larkAppId: 'cli_target', chatId: 'oc_chat', chatType: 'group', scope: 'thread',
    workingDir: REPO,
    session: { sessionId: 'target-session', scope: 'thread', rootMessageId: 'om_root',
      replyTargets: { [turnId]: { rootMessageId: 'om_root' } } },
    workerGeneration: 7,
    managedTurnOrigin: { capability: 'c'.repeat(64), turnId },
    activeInteractiveTurn: { turnId, caller: {
      senderType: 'bot', requestLarkAppId: 'cli_target', requestUserOpenId: 'ou_peer_bot',
    } },
  };
  const body: any = {
    sessionId: 'target-session', originCapability: 'c'.repeat(64), originTurnId: turnId,
    task: { id: 'a1b2c3d4', name: 'poll', schedule: 'every 30m', prompt: 'check',
      workingDir: REPO, chatId: 'oc_chat', rootMessageId: 'om_root',
      executionPosition: 'topic', larkAppId: 'cli_target' },
    ...overrides,
  };
  // Typed as the real result union so a test can stub a refusal.
  const commitDelegatedTask = vi.fn((): { ok: boolean; replay?: boolean; task?: any; error?: string } => ({
    ok: true, replay: false,
    task: { ...body.task, enabled: true, createdAt: '2026-09-28T00:00:00.000Z' } }));
  const scope: any = {
    normalizeScheduleResultDelivery,
    isSchedulePrivateDelivery, SCHEDULE_PRIVATE_CHAT_ID,
    readJsonBody: async () => body,
    realpathSync, existsSync,
    validateRoleLibraryPath: vi.fn((): { ok: boolean; resolvedPath?: string } => ({ ok: false })),
    findActiveBySessionId: () => ds,
    authorizeSessionScopedIpc,
    // The Remote Runner relay is a host re-exec that signs with the daemon
    // secret; every other caller here is a capability-only (sandboxed) CLI.
    isTrustedHostIpcRequest: () => body.remoteRunnerSessionTool === true,
    selfDaemonLarkAppId: 'cli_target',
    jsonRes: (_res: unknown, status: number, value: unknown) => ({ status, value }),
    matchingScheduleBotGrant,
    readGlobalConfig: () => ({ scheduleDelegation: { createEnabled: true } }),
    getBot: () => ({ config: { triggerUserAuth: { enabled: true,
      tools: ['lark-cli', 'bytedcli'] } } }),
    pickTurnReplyTarget, dispatchCallerFromReply, registryTurnMayAuthenticateHuman,
    isSilentMessageListenerSession, messageListenerSendBlocked,
    getMessageChatId: vi.fn(async (_app: string, messageId: string) =>
      messageId === 'om_foreign_root' ? 'oc_other_chat' : 'oc_chat'),
    getChatRoutingFacts: vi.fn(async (): Promise<{ external: boolean; mode: 'group' | 'p2p' }> =>
      ({ external: false, mode: 'group' })),
    dispatchUserForTurn: async () => ({
      domain: 'botmux.dispatch-user.v2', deliveryId: 'delivery-1', messageId: turnId,
      sourceSessionId: 'source-session', sourceAppId: 'cli_source', sourceTurnId: 'om_human',
      rootId: 'om_root', chatId: 'oc_chat', targetAppIds: ['cli_target'],
      issuedAt: Date.now(),
      authority: { appId: 'cli_source', openId: 'ou_user_source', unionId: 'on_user', tools: [],
        capabilities: [{ action: 'schedule:create', targetAppId: 'cli_target', targetChatId: 'oc_chat',
          allowedExecutionPositions: ['top-level', 'topic'], allowedRunScopes: [] }] },
    }),
    scheduleCreateCapabilities,
    resolveTargetAppOpenId: async () => ({ status: 'resolved', openId: 'ou_user_target' }),
    getDashboardAdminOpenIds: () => ['ou_user_target'],
    canOperate: (_app: string, _chat: string, openId: string) => scope.getDashboardAdminOpenIds().includes(openId),
    listChatMemberOpenIds: async () => ['ou_user_target'],
    findCurrentChatUserMembers: async (appId: string, chatId: string, openIds: readonly string[]) => {
      const members = await scope.listChatMemberOpenIds(appId, chatId);
      return new Set(openIds.filter(id => members.includes(id)));
    },
    resolveUnionIdFromOpenId: async () => 'on_user',
    personOf: () => undefined,
    resolveDispatchSenderUnionId, resolveMessageSenderUnionId: vi.fn(async () => null),
    // Talker policy inputs (core/schedule-talker): off unless a test enables it.
    talkerSchedulePolicy, talkerScheduleScopeError, countLiveTalkerTasks,
    askAnswerForTurn, askAnswerScheduleScopeAllowed,
    evaluateTalk: vi.fn(() => ({ allowed: true, reason: 'p2pOpen' })),
    computeInputHash,
    validateScheduleChildOneShot,
    isBotAuthoredTurnCaller, matchingScheduleBotTurnFollowUpGrant,
    validateScheduleBotTurnFollowUp, scheduleBotTurnFollowUpGrantId,
    logger: { info: vi.fn(), warn: vi.fn() },
    assertScheduledAuthorityCurrent,
    authorizeScheduledTurn,
    parseScheduledTurnId,
    readScheduledTaskFromAuthority,
    SCHEDULE_DELEGATION_DEFAULT_MAX_TASKS_PER_TURN,
    capabilityOn, configuredCliExecutionMode, delegatedCliExecutionAllowed,
    capabilityOfTool, bytecloudBrokerEnabled,
    scheduleAuthorityStore: { getRecord: vi.fn(() => undefined), listRecords: vi.fn((): unknown[] => []) },
    createHash,
    scheduler: { parseSchedule, commitDelegatedTask, addTask: vi.fn((task: unknown) => task) },
    assistantScheduleCreatorAllowed: vi.fn((): boolean => true),
  };
  // Personal-assistant ownership of a chat: nobody owns one unless a test says so.
  scope.isAssistantOwnerOfChat = vi.fn((_app: string, _chat: string, _type: string, _openId?: string): boolean => false);
  scope.talkerSchedulePolicyFor = (appId: string, target: { chatId: string; chatType: string; openId?: string }) =>
    effectiveTalkerSchedulePolicy(talkerSchedulePolicy(scope.getBot(appId).config),
      scope.isAssistantOwnerOfChat(appId, target.chatId, target.chatType, target.openId));
  // The real shared admission rule, over the harness's replaceable lookups.
  scope.resolveRunAs = (appId: string, chatId: string, runAs: unknown) => resolveRunAs(appId, chatId, runAs, {
    resolveAllowedUsersWithMap: (...args) => scope.resolveAllowedUsersWithMap(...args),
    resolveUnionIdFromOpenId: (...args) => scope.resolveUnionIdFromOpenId(...args),
    canOperate: (...args) => scope.canOperate(...args),
  });
  const run = new Function('scope', `with (scope) { ${code}; return handler; }`)(scope);
  return { ds, body, scope, commitDelegatedTask, run: () => run({}, {}) };
}

describe('delegated schedule add route', () => {
  it.each([undefined, { retryMinutes: 30 }])(
    'refuses session-bound creation from a personal-substitute lane, including until-done: %s',
    async untilDone => {
      const h = harness();
      h.ds.session.personalSubstituteSessionLane = 'read-only';
      if (untilDone) h.body.task.untilDone = untilDone;

      expect(await h.run()).toMatchObject({
        status: 403,
        value: { ok: false, error: 'schedule_personal_lane_unsupported' },
      });
      expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
      expect(h.commitDelegatedTask).not.toHaveBeenCalled();
    },
  );

  it('redeems a bot grant only while the receiving host permits its exact scope', async () => {
    const h = harness();
    const original = h.scope.dispatchUserForTurn;
    h.scope.dispatchUserForTurn = async () => {
      const payload = await original();
      payload.authority.capabilities[0].botGrantId = 'team';
      return payload;
    };
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_bot_grant_denied' } });
    expect(h.commitDelegatedTask).not.toHaveBeenCalled();
    h.scope.readGlobalConfig = () => ({ scheduleDelegation: { createEnabled: true,
      botGrants: [{ id: 'team', sourceAppId: 'cli_source', targetAppIds: ['cli_target'],
        chatIds: ['oc_chat'], controllerUnionId: 'on_user' }] } });
    expect((await h.run()).status).toBe(201);
    expect(h.commitDelegatedTask).toHaveBeenCalledWith(expect.objectContaining({
      grantId: 'bot-policy:cli_source:team:delivery-1:cli_target',
      control: expect.objectContaining({ runScopes: [] }),
    }));
  });
  describe('bot grant redemption', () => {
    const policy = { createEnabled: true, botGrants: [{ id: 'team', sourceAppId: 'cli_source',
      targetAppIds: ['cli_target'], chatIds: ['oc_chat'], controllerUnionId: 'on_user' }] };
    const granted = (mutate: (payload: any) => void = () => {}) => {
      const h = harness();
      const original = h.scope.dispatchUserForTurn;
      h.scope.dispatchUserForTurn = async () => {
        const payload = await original();
        payload.authority.capabilities[0].botGrantId = 'team';
        mutate(payload);
        return payload;
      };
      h.scope.readGlobalConfig = () => ({ scheduleDelegation: policy });
      return h;
    };
    it('commits nothing when the grant is revoked while the controller is being resolved', async () => {
      const h = granted();
      h.scope.resolveTargetAppOpenId = async () => {
        h.scope.readGlobalConfig = () => ({ scheduleDelegation: { createEnabled: true } });
        return { status: 'resolved', openId: 'ou_user_target' };
      };
      expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_bot_grant_denied' } });
      expect(h.commitDelegatedTask).not.toHaveBeenCalled();
    });
    it.each([
      ['a controller other than the grant\'s', (payload: any) => { payload.authority.unionId = 'on_other'; }],
      ['personal tool credentials', (payload: any) => { payload.authority.tools = ['bytedcli']; }],
      ['persistent run scopes', (payload: any) => { payload.authority.capabilities[0].allowedRunScopes = ['bytedcli']; }],
    ])('refuses a signed bot-grant delegation that carries %s', async (_label, mutate) => {
      const h = granted(mutate);
      expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_bot_grant_denied' } });
      expect(h.commitDelegatedTask).not.toHaveBeenCalled();
    });
  });
  it('aligns a Remote Runner bot turn with its provider-selected developer Actor', async () => {
    const h = harness({
      remoteRunnerSessionTool: true,
      remoteRunnerControllerOpenId: 'ou_user_target',
    });
    h.scope.readGlobalConfig = () => ({});
    h.scope.getBot = () => ({ config: {} });
    expect(await h.run()).toMatchObject({
      status: 201,
      value: { task: { owner: { kind: 'human', openId: 'ou_user_target', unionId: 'on_user' } } },
    });
    expect(h.scope.scheduler.addTask).toHaveBeenCalledWith(expect.objectContaining({
      owner: { kind: 'human', openId: 'ou_user_target', unionId: 'on_user' },
    }), DIRECT_TURN);
    expect(h.commitDelegatedTask).not.toHaveBeenCalled();
  });

  it('refuses a capability-only caller claiming the host Remote Runner relay', async () => {
    const h = harness({
      remoteRunnerSessionTool: true,
      remoteRunnerControllerOpenId: 'ou_user_target',
    });
    h.scope.readGlobalConfig = () => ({});
    h.scope.isTrustedHostIpcRequest = () => false;
    expect(await h.run()).toMatchObject({
      status: 403, value: { error: 'schedule_session_tool_host_required' },
    });
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
    expect(h.commitDelegatedTask).not.toHaveBeenCalled();
  });

  it('rejects a provider-selected Actor outside a frozen Remote Runner relay', async () => {
    const h = harness({ remoteRunnerControllerOpenId: 'ou_user_target' });
    expect(await h.run()).toMatchObject({ status: 400, value: { error: 'invalid_schedule_request' } });
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it.each(['human', 'not-admin', 'not-member', 'no-union'] as const)(
    'revalidates a provider-selected Actor: %s', async mode => {
      const h = harness({
        remoteRunnerSessionTool: true,
        remoteRunnerControllerOpenId: 'ou_user_target',
      });
      h.scope.readGlobalConfig = () => ({});
      if (mode === 'human') h.ds.activeInteractiveTurn.caller.senderType = 'user';
      if (mode === 'not-admin') h.scope.getDashboardAdminOpenIds = () => [];
      if (mode === 'not-member') h.scope.listChatMemberOpenIds = async () => [];
      if (mode === 'no-union') h.scope.resolveUnionIdFromOpenId = async () => null;
      const result = await h.run();
      expect(result).toMatchObject({
        status: 403,
        value: { error: mode === 'human'
          ? 'schedule_session_tool_controller_forbidden'
          : 'schedule_delegation_operator_denied' },
      });
      expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
    },
  );

  it('refuses a provider-selected Actor if the worker generation changes during resolution', async () => {
    const h = harness({
      remoteRunnerSessionTool: true,
      remoteRunnerControllerOpenId: 'ou_user_target',
    });
    h.scope.readGlobalConfig = () => ({});
    h.scope.resolveUnionIdFromOpenId = async () => {
      h.ds.workerGeneration++;
      return 'on_user';
    };
    expect(await h.run()).toMatchObject({
      status: 409,
      value: { error: 'schedule_delegation_turn_changed' },
    });
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it('redeems an exact single-hop dispatch as one anonymous-run task', async () => {
    const h = harness();
    expect(await h.run()).toMatchObject({ status: 201, value: { ok: true, replay: false } });
    expect(h.commitDelegatedTask).toHaveBeenCalledWith(expect.objectContaining({
      grantId: 'dispatch:delivery-1:cli_target',
      sourceMessageId: 'om_kickoff', sourceSessionId: 'source-session',
      targetTurnId: 'om_kickoff', targetGeneration: 7,
      maxTasksPerTurn: SCHEDULE_DELEGATION_DEFAULT_MAX_TASKS_PER_TURN,
      control: { openId: 'ou_user_target', unionId: 'on_user',
        credentialOpenId: 'ou_user_source', runScopes: [], selfManage: false },
      params: expect.objectContaining({ larkAppId: 'cli_target', chatId: 'oc_chat',
        executionPosition: 'topic', rootMessageId: 'om_root' }),
    }));
  });

  it('persists bytedcli run scope and self-management only when target policy supports both', async () => {
    const h = harness();
    h.scope.readGlobalConfig = () => ({ scheduleDelegation: {
      createEnabled: true, runScopes: ['bytedcli'], selfManageEnabled: true,
    } });
    h.scope.dispatchUserForTurn = async () => ({
      domain: 'botmux.dispatch-user.v2', deliveryId: 'delivery-1', messageId: 'om_kickoff',
      sourceSessionId: 'source-session', sourceAppId: 'cli_source', sourceTurnId: 'om_human',
      rootId: 'om_root', chatId: 'oc_chat', targetAppIds: ['cli_target'], issuedAt: Date.now(),
      authority: { appId: 'cli_source', openId: 'ou_user_source', unionId: 'on_user', tools: ['bytedcli'],
        capabilities: [{ action: 'schedule:create', targetAppId: 'cli_target', targetChatId: 'oc_chat',
          allowedExecutionPositions: ['top-level', 'topic'], allowedRunScopes: ['bytedcli'],
          allowSelfManage: true }] },
    });
    expect((await h.run()).status).toBe(201);
    expect(h.commitDelegatedTask).toHaveBeenCalledWith(expect.objectContaining({
      control: {
        openId: 'ou_user_target', unionId: 'on_user', credentialOpenId: 'ou_user_source',
        runScopes: ['bytedcli'], selfManage: true,
      },
    }));
  });

  it('rejects persistent scope when the target does not govern every identity tool', async () => {
    const h = harness();
    h.scope.getBot = () => ({ config: { triggerUserAuth: {
      enabled: true, tools: ['bytedcli'],
    } } });
    expect(await h.run()).toMatchObject({
      status: 403,
      value: { error: 'schedule_delegation_target_identity_isolation_required' },
    });
    expect(h.commitDelegatedTask).not.toHaveBeenCalled();
  });

  it.each([
    ['lark-user and meego (bytedcli published for meego only)', ['lark-user', 'meego']],
    ['bytecloud only', ['bytecloud']],
  ])('requires target identity isolation for %s', async (_label, capabilities) => {
    const h = harness();
    h.scope.getBot = () => ({ config: { triggerUserAuth: parseTriggerUserAuthConfig({ enabled: true, capabilities }) } });
    expect(await h.run()).toMatchObject({
      status: 403,
      value: { error: 'schedule_delegation_target_identity_isolation_required' },
    });
    expect(h.commitDelegatedTask).not.toHaveBeenCalled();
  });

  it('accepts a target that runs lark-user and bytecloud as the sender', async () => {
    const h = harness();
    h.scope.getBot = () => ({ config: { triggerUserAuth: parseTriggerUserAuthConfig({
      enabled: true, capabilities: ['lark-user', 'bytecloud'],
    }) } });
    expect((await h.run()).status).toBe(201);
  });

  it('returns a clear forbidden response when the turn task limit is exhausted', async () => {
    const h = harness();
    h.commitDelegatedTask.mockReturnValue({ ok: false, error: 'grant_task_limit' });
    expect(await h.run()).toEqual({
      status: 403,
      value: { ok: false, error: 'grant_task_limit' },
    });
  });

  it.each([
    [{ executionPosition: 'new-topic' }, 'schedule_delegation_scope_invalid'],
    [{ followActive: true }, 'schedule_delegation_scope_invalid'],
    [{ chatId: 'oc_other' }, 'schedule_delegation_scope_invalid'],
    [{ rootMessageId: 'om_other' }, 'schedule_delegation_root_mismatch'],
  ])('rejects delegated scope expansion %o', async (patch, error) => {
    const h = harness(); Object.assign(h.body.task, patch);
    expect(await h.run()).toMatchObject({ value: { ok: false, error } });
    expect(h.commitDelegatedTask).not.toHaveBeenCalled();
  });

  it('does not accept inherited or v1 tool authority as schedule permission', async () => {
    const h = harness();
    h.scope.dispatchUserForTurn = async () => ({
      domain: 'botmux.dispatch-user.v1', deliveryId: 'd', messageId: 'om_kickoff',
      sourceSessionId: 's', sourceAppId: 'cli_source', sourceTurnId: 'om_human',
      rootId: 'om_root', chatId: 'oc_chat', targetAppIds: ['cli_target'], issuedAt: Date.now(),
      authority: { appId: 'cli_source', openId: 'ou_user', unionId: 'on_user', tools: ['bytedcli'] },
    });
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_delegation_missing' } });
  });

  it('preserves host-terminal creation through HMAC without treating it as delegation', async () => {
    const h = harness({ sessionId: '' });
    h.scope.findActiveBySessionId = () => undefined;
    h.scope.isTrustedHostIpcRequest = () => true;
    h.scope.scheduler.addTask = vi.fn((value: unknown) => value);
    expect(await h.run()).toMatchObject({ status: 201, value: { ok: true } });
    expect(h.scope.scheduler.addTask).toHaveBeenCalledWith(expect.objectContaining({
      id: 'a1b2c3d4', larkAppId: 'cli_target',
    }));
    expect(h.commitDelegatedTask).not.toHaveBeenCalled();
  });

  it('resolves a missing host-terminal chatType from the target chat so a p2p task is not group', async () => {
    const h = harness({ sessionId: '' });
    h.scope.findActiveBySessionId = () => undefined;
    h.scope.isTrustedHostIpcRequest = () => true;
    h.scope.getChatRoutingFacts = vi.fn(async () => ({ external: false, mode: 'p2p' as const }));
    h.scope.scheduler.addTask = vi.fn((value: unknown) => value);
    expect((await h.run()).status).toBe(201);
    expect(h.scope.getChatRoutingFacts).toHaveBeenCalledWith('cli_target', 'oc_chat');
    expect(h.scope.scheduler.addTask).toHaveBeenCalledWith(expect.objectContaining({ chatType: 'p2p' }));
  });

  it('does not look up a host-terminal chatType that the caller supplied', async () => {
    const h = harness({ sessionId: '' });
    h.scope.findActiveBySessionId = () => undefined;
    h.scope.isTrustedHostIpcRequest = () => true;
    h.body.task.chatType = 'p2p';
    h.scope.getChatRoutingFacts = vi.fn(async () => ({ external: false, mode: 'group' as const }));
    h.scope.scheduler.addTask = vi.fn((value: unknown) => value);
    expect((await h.run()).status).toBe(201);
    expect(h.scope.getChatRoutingFacts).not.toHaveBeenCalled();
    expect(h.scope.scheduler.addTask).toHaveBeenCalledWith(expect.objectContaining({ chatType: 'p2p' }));
  });

  it('leaves group chatType omitted so legacy fixed-id host replays keep the same hash', async () => {
    const h = harness({ sessionId: '' });
    h.scope.findActiveBySessionId = () => undefined;
    h.scope.isTrustedHostIpcRequest = () => true;
    h.scope.getChatRoutingFacts = vi.fn(async () => ({ external: false, mode: 'group' as const }));
    h.scope.scheduler.addTask = vi.fn((value: unknown) => value);
    expect((await h.run()).status).toBe(201);
    expect(h.scope.getChatRoutingFacts).toHaveBeenCalledWith('cli_target', 'oc_chat');
    const created = h.scope.scheduler.addTask.mock.calls[0][0];
    expect(created.chatType).toBeUndefined();
  });

  it.each([
    ['multiple targets', ['oc_dm', 'oc_group'], 'oc_chat'],
    ['one mismatched target', ['oc_other'], 'oc_chat'],
  ] as const)('rejects %s before chat lookup or persistence', async (_label, chatIds, chatId) => {
    const h = harness({ sessionId: '' });
    h.scope.findActiveBySessionId = () => undefined;
    h.scope.isTrustedHostIpcRequest = () => true;
    h.body.task.chatId = chatId;
    h.body.task.chatIds = [...chatIds];
    h.scope.getChatRoutingFacts = vi.fn(async () => ({ external: false, mode: 'p2p' as const }));
    h.scope.scheduler.addTask = vi.fn((value: unknown) => value);
    expect(await h.run()).toMatchObject({ status: 400, value: { error: 'schedule_delegation_scope_invalid' } });
    expect(h.scope.getChatRoutingFacts).not.toHaveBeenCalled();
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it('keeps the legacy group default when the host-terminal chatType lookup fails', async () => {
    const h = harness({ sessionId: '' });
    h.scope.findActiveBySessionId = () => undefined;
    h.scope.isTrustedHostIpcRequest = () => true;
    h.scope.getChatRoutingFacts = vi.fn(async () => { throw new Error('chat_facts_unknown'); });
    h.scope.scheduler.addTask = vi.fn((value: unknown) => value);
    expect((await h.run()).status).toBe(201);
    const created = h.scope.scheduler.addTask.mock.calls[0][0];
    expect(created.chatType).toBeUndefined();
    expect(h.scope.logger.warn).toHaveBeenCalledWith(expect.stringContaining('chatType lookup failed'));
  });

  it('does not query chat facts for the virtual personal-delivery chat id', async () => {
    const h = harness({ sessionId: '' });
    h.scope.findActiveBySessionId = () => undefined;
    h.scope.isTrustedHostIpcRequest = () => true;
    h.body.task.executionPosition = 'top-level';
    h.body.task.chatId = SCHEDULE_PRIVATE_CHAT_ID;
    h.body.task.resultDelivery = { users: ['ou_recipient'], chats: [] };
    h.scope.getChatRoutingFacts = vi.fn(async () => ({ external: false, mode: 'p2p' as const }));
    h.scope.scheduler.addTask = vi.fn((value: unknown) => value);
    expect((await h.run()).status).toBe(201);
    expect(h.scope.getChatRoutingFacts).not.toHaveBeenCalled();
    const created = h.scope.scheduler.addTask.mock.calls[0][0];
    expect(created.chatId).toBe(SCHEDULE_PRIVATE_CHAT_ID);
    expect(created.chatType).toBeUndefined();
  });
});

describe('bot-turn follow-up creation (botTurnFollowUpGrants)', () => {
  const FOLLOW_UP = {
    botTurnFollowUpGrants: [{ id: 'workers', appIds: ['cli_target'], controllerUnionId: 'on_user' }],
    botTurnFollowUpMaxDelayMinutes: 24 * 60,
    botTurnFollowUpMaxTasksPerTurn: 1,
  };
  /** A turn an ordinary bot message opened (a report, a relay reply, a review
   *  result): the harness's bot caller, but no signed dispatch record. */
  function followUpHarness(policy: Record<string, unknown> = FOLLOW_UP) {
    const h = harness();
    h.scope.dispatchUserForTurn = vi.fn(async () => undefined);
    h.scope.readGlobalConfig = () => ({ scheduleDelegation: policy });
    h.body.task.schedule = '2h';
    return h;
  }

  it('lets a bot-authored turn with no dispatch capability schedule one anonymous wake-up of its own bot', async () => {
    const h = followUpHarness();
    expect(await h.run()).toMatchObject({ status: 201, value: { ok: true, replay: false } });
    expect(h.commitDelegatedTask).toHaveBeenCalledWith(expect.objectContaining({
      grantId: 'bot-turn:workers:target-session:om_kickoff',
      sourceMessageId: 'om_kickoff', sourceSessionId: 'target-session',
      targetTurnId: 'om_kickoff', targetGeneration: 7,
      maxTasksPerTurn: 1,
      controllerBoundToolIdentity: false,
      control: { openId: 'ou_user_target', unionId: 'on_user',
        credentialOpenId: 'ou_user_target', runScopes: [], selfManage: false },
      params: expect.objectContaining({ larkAppId: 'cli_target', chatId: 'oc_chat',
        executionPosition: 'topic', rootMessageId: 'om_root', workingDir: REPO }),
    }));
    expect(h.scope.logger.info).toHaveBeenCalledWith(expect.stringContaining('bot-turn follow-up grant=workers'));
  });

  it('also serves the chat top level of the same conversation', async () => {
    const h = followUpHarness();
    h.ds.scope = h.ds.session.scope = 'chat';
    h.ds.session.replyTargets.om_kickoff = {};
    h.body.task.executionPosition = 'top-level';
    delete h.body.task.rootMessageId;
    expect((await h.run()).status).toBe(201);
    expect(h.commitDelegatedTask).toHaveBeenCalledWith(expect.objectContaining({
      params: expect.objectContaining({ executionPosition: 'top-level', rootMessageId: undefined }),
    }));
  });

  it.each([
    ['no host policy', {}, 'schedule_delegation_disabled'],
    ['cross-bot delegation only', { createEnabled: true }, 'schedule_delegation_missing'],
    ['a grant for another bot', { ...FOLLOW_UP, botTurnFollowUpGrants: [
      { id: 'workers', appIds: ['cli_other'], controllerUnionId: 'on_user' }] }, 'schedule_delegation_disabled'],
    ['the delegated-run emergency stop', { ...FOLLOW_UP, runEnabled: false }, 'schedule_delegation_disabled'],
  ] as const)('leaves a bot turn under %s exactly as before', async (_label, policy, error) => {
    const h = followUpHarness(policy);
    expect(await h.run()).toMatchObject({ status: 403, value: { error } });
    expect(h.commitDelegatedTask).not.toHaveBeenCalled();
  });

  it('adds no dispatch lookup to a turn that has no grant', async () => {
    const h = followUpHarness({});
    await h.run();
    expect(h.scope.dispatchUserForTurn).not.toHaveBeenCalled();
  });

  it.each([
    ['a person who is not an administrator', { senderType: 'user', requestLarkAppId: 'cli_target',
      requestUserOpenId: 'ou_someone', requestUserUnionId: 'on_someone' }],
    ['a turn whose sender type is unknown', { requestLarkAppId: 'cli_target', requestUserOpenId: 'ou_peer_bot' }],
    ['a failed-turn recovery', { senderType: 'bot', source: 'failed_turn_recovery',
      requestLarkAppId: 'cli_target', requestUserOpenId: 'ou_peer_bot' }],
    ['a listener observation', { senderType: 'bot', observedByListener: true,
      requestLarkAppId: 'cli_target', requestUserOpenId: 'ou_peer_bot' }],
    ['a bot seen through another app', { senderType: 'bot', requestLarkAppId: 'cli_other',
      requestUserOpenId: 'ou_peer_bot' }],
  ])('never serves %s', async (_label, caller) => {
    const h = followUpHarness();
    h.ds.activeInteractiveTurn = { turnId: 'om_kickoff', caller };
    const result = await h.run();
    expect(result.status).toBe(403);
    expect(result.value.error).not.toMatch(/bot_turn_follow_up/);
    expect(h.commitDelegatedTask).not.toHaveBeenCalled();
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it('never serves a scheduled turn', async () => {
    const h = followUpHarness();
    h.ds.managedTurnOrigin.turnId = h.body.originTurnId = 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc';
    const result = await h.run();
    expect(result.status).toBe(403);
    expect(result.value.error).not.toMatch(/bot_turn_follow_up/);
    expect(h.commitDelegatedTask).not.toHaveBeenCalled();
  });

  it('keeps the signed dispatch rules for a turn that carries a capability', async () => {
    const h = followUpHarness({ ...FOLLOW_UP, createEnabled: true });
    h.scope.dispatchUserForTurn = harness().scope.dispatchUserForTurn;
    h.body.task.schedule = 'every 30m';
    expect((await h.run()).status).toBe(201);
    expect(h.commitDelegatedTask).toHaveBeenCalledWith(expect.objectContaining({
      grantId: 'dispatch:delivery-1:cli_target',
    }));
  });

  it.each([
    ['a recurring schedule', (h: ReturnType<typeof harness>) => { h.body.task.schedule = 'every 30m'; },
      'schedule_bot_turn_follow_up_requires_once'],
    ['a time past the horizon', (h: ReturnType<typeof harness>) => { h.body.task.schedule = '25h'; },
      'schedule_bot_turn_follow_up_horizon_exceeded'],
    ['another chat', (h: ReturnType<typeof harness>) => { h.body.task.chatId = 'oc_other'; },
      'schedule_bot_turn_follow_up_scope_invalid'],
    ['another topic', (h: ReturnType<typeof harness>) => { h.body.task.rootMessageId = 'om_other'; },
      'schedule_bot_turn_follow_up_scope_invalid'],
    ['until-done', (h: ReturnType<typeof harness>) => { h.body.task.untilDone = { retryMinutes: 30 }; },
      'schedule_bot_turn_follow_up_scope_invalid'],
    ['a subdirectory of the session', (h: ReturnType<typeof harness>) => {
      mkdirSync(join(REPO, 'follow-up-sub'), { recursive: true });
      h.body.task.workingDir = join(REPO, 'follow-up-sub');
    }, 'schedule_bot_turn_follow_up_scope_invalid'],
  ] as const)('refuses %s', async (_label, mutate, error) => {
    const h = followUpHarness();
    mutate(h);
    expect(await h.run()).toMatchObject({ status: 403, value: { error } });
    expect(h.commitDelegatedTask).not.toHaveBeenCalled();
  });

  it.each([
    ['no longer an administrator', (h: ReturnType<typeof harness>) => { h.scope.getDashboardAdminOpenIds = () => []; },
      'schedule_bot_turn_follow_up_controller_denied'],
    ['not in the chat', (h: ReturnType<typeof harness>) => { h.scope.listChatMemberOpenIds = async () => []; },
      'schedule_bot_turn_follow_up_controller_denied'],
    ['unresolvable in this app', (h: ReturnType<typeof harness>) => {
      h.scope.resolveTargetAppOpenId = async () => ({ status: 'not_found' });
    }, 'schedule_bot_turn_follow_up_identity_unresolved'],
  ] as const)('refuses when the registered controller is %s', async (_label, mutate, error) => {
    const h = followUpHarness();
    mutate(h);
    expect(await h.run()).toMatchObject({ status: 403, value: { error } });
    expect(h.commitDelegatedTask).not.toHaveBeenCalled();
  });

  it('commits nothing when the grant is removed or re-pointed during the identity lookups', async () => {
    const removed = followUpHarness();
    removed.scope.resolveTargetAppOpenId = async () => {
      removed.scope.readGlobalConfig = () => ({ scheduleDelegation: {} });
      return { status: 'resolved', openId: 'ou_user_target' };
    };
    expect(await removed.run()).toMatchObject({ status: 403, value: { error: 'schedule_bot_turn_follow_up_disabled' } });
    expect(removed.commitDelegatedTask).not.toHaveBeenCalled();

    const repointed = followUpHarness();
    repointed.scope.listChatMemberOpenIds = async () => {
      repointed.scope.readGlobalConfig = () => ({ scheduleDelegation: { ...FOLLOW_UP,
        botTurnFollowUpGrants: [{ id: 'workers', appIds: ['cli_target'], controllerUnionId: 'on_other' }] } });
      return ['ou_user_target'];
    };
    expect(await repointed.run()).toMatchObject({ status: 403, value: { error: 'schedule_bot_turn_follow_up_revoked' } });
    expect(repointed.commitDelegatedTask).not.toHaveBeenCalled();
  });

  it('commits nothing when the controller stops being an administrator during the membership lookup', async () => {
    const h = followUpHarness();
    h.scope.listChatMemberOpenIds = async () => {
      h.scope.getDashboardAdminOpenIds = () => [];
      return ['ou_user_target'];
    };
    expect(await h.run()).toMatchObject({ status: 403,
      value: { error: 'schedule_bot_turn_follow_up_controller_denied' } });
    expect(h.commitDelegatedTask).not.toHaveBeenCalled();
  });

  it('is refused on a bot in full native mode, where a delegated run would carry its controller as actor', async () => {
    const h = followUpHarness();
    h.scope.getBot = () => ({ config: { larkToolBinding: false, triggerUserAuth: { enabled: false, tools: [] } } });
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_bot_turn_follow_up_managed_only' } });
    expect(h.commitDelegatedTask).not.toHaveBeenCalled();
  });

  // The early native check runs before the identity/membership awaits; a mode
  // flip to full native while those lookups are in flight must still be caught
  // at the pre-commit re-check, otherwise the task is persisted un-runnable.
  it('re-checks native mode after the asynchronous controller and membership lookups', async () => {
    const h = followUpHarness();
    h.scope.listChatMemberOpenIds = async () => {
      h.scope.getBot = () => ({ config: { larkToolBinding: false, triggerUserAuth: { enabled: false, tools: [] } } });
      return ['ou_user_target'];
    };
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_bot_turn_follow_up_managed_only' } });
    expect(h.commitDelegatedTask).not.toHaveBeenCalled();
  });

  it('commits nothing when the turn changes during the identity lookups', async () => {
    const h = followUpHarness();
    h.scope.resolveTargetAppOpenId = async () => {
      h.ds.managedTurnOrigin.turnId = 'om_next';
      return { status: 'resolved', openId: 'ou_user_target' };
    };
    expect(await h.run()).toMatchObject({ status: 409, value: { error: 'schedule_delegation_turn_changed' } });
    expect(h.commitDelegatedTask).not.toHaveBeenCalled();
  });

  it('requires the same identity isolation as every delegated task', async () => {
    const h = followUpHarness();
    h.scope.getBot = () => ({ config: { triggerUserAuth: { enabled: true, tools: ['lark-cli'] } } });
    expect(await h.run()).toMatchObject({ status: 403,
      value: { error: 'schedule_delegation_target_identity_isolation_required' } });
    expect(h.commitDelegatedTask).not.toHaveBeenCalled();
  });

  it('maps the per-turn authority-store quota to the follow-up refusal', async () => {
    const h = followUpHarness();
    h.commitDelegatedTask.mockReturnValueOnce({ ok: false, error: 'grant_task_limit' });
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_bot_turn_follow_up_task_limit' } });
  });

  it('keys the quota to the exact bot turn and gives the follow-up no descendants in the real authority store', async () => {
    const previousDataDir = config.session.dataDir;
    const dataDir = join(mkdtempSync(join(tmpdir(), 'botmux-sched-follow-up-')), 'data');
    config.session.dataDir = dataDir;
    scheduleStore.setScheduleScope('cli_target');
    const store = ScheduleAuthorityStore.open(dataDir);
    try {
      store.initializeApp('cli_target', []);
      realScheduler.setScheduleAuthorityStore(store);
      const policy = { ...FOLLOW_UP, childOneShotEnabled: true,
        childOneShotMaxDelayMinutes: 24 * 60, childOneShotMaxTasksPerTurn: 1 };
      const h = followUpHarness(policy);
      h.scope.scheduleAuthorityStore = store;
      h.scope.scheduler = { parseSchedule, commitDelegatedTask: realScheduler.commitDelegatedTask };
      const request = (clientId: string, prompt: string) => Object.assign(h.body.task, { id: clientId, prompt });

      request('b0000001', 'check the approval');
      const first = await h.run();
      expect(first).toMatchObject({ status: 201, value: { ok: true, replay: false } });
      const taskId = (first.value as { task: { id: string } }).task.id;
      const record = store.getRecord('cli_target', taskId)!;
      expect(record).toMatchObject({ kind: 'delegated', state: 'active', controlOpenId: 'ou_user_target',
        controlUnionId: 'on_user', runScopes: [], selfManage: false,
        grantId: scheduleBotTurnFollowUpGrantId('workers', 'target-session', 'om_kickoff') });
      expect(record.task).not.toHaveProperty('ownerOpenId');
      expect(record.task.parsed?.kind).toBe('once');
      // The same request retried in the same turn is the same task.
      request('b0000002', 'check the approval');
      expect(await h.run()).toMatchObject({ status: 200, value: { replay: true, task: { id: taskId } } });
      request('b0000003', 'another check');
      expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_bot_turn_follow_up_task_limit' } });

      // The next bot turn has its own quota.
      h.ds.managedTurnOrigin.turnId = h.body.originTurnId = 'om_next_report';
      h.ds.activeInteractiveTurn = { turnId: 'om_next_report', caller: {
        senderType: 'bot', requestLarkAppId: 'cli_target', requestUserOpenId: 'ou_peer_bot' } };
      h.ds.session.replyTargets.om_next_report = { rootMessageId: 'om_root' };
      request('b0000004', 'another check');
      expect((await h.run()).status).toBe(201);

      // When it fires, its own scheduled turn cannot schedule a successor.
      h.ds.managedTurnOrigin.turnId = h.body.originTurnId = `schedule:${taskId}:42345678-1234-1234-1234-123456789abc`;
      h.ds.activeInteractiveTurn = undefined;
      request('b0000005', 'successor');
      expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_child_one_shot_descendant_denied' } });
    } finally {
      realScheduler.stopScheduler();
      realScheduler.setScheduleAuthorityStore(null);
      store.close();
      config.session.dataDir = previousDataDir;
      rmSync(join(dataDir, '..'), { recursive: true, force: true });
    }
  });
});

describe('scheduled turn one-shot child creation', () => {
  const parentTaskId = 'b1c2d3e4';
  const turnId = `schedule:${parentTaskId}:12345678-1234-1234-1234-123456789abc`;
  const runAt = new Date(Date.now() + 10 * 60 * 60_000).toISOString();

  function childHarness() {
    const h = harness();
    h.ds.managedTurnOrigin.turnId = h.body.originTurnId = turnId;
    h.ds.activeInteractiveTurn = undefined;
    h.ds.scheduledTurnCallers = new Map([[turnId, {
      senderType: 'user', source: 'schedule_creator', requestLarkAppId: 'cli_target',
      requestUserOpenId: 'ou_user_target', requestUserUnionId: 'on_user', taskId: parentTaskId,
    }]]);
    Object.assign(h.body.task, {
      schedule: runAt,
      executionPosition: 'topic',
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      workingDir: REPO,
      larkAppId: 'cli_target',
    });
    const parent = {
      kind: 'direct', state: 'active',
      task: {
        id: parentTaskId, name: 'parent', schedule: '0 0 * * *',
        parsed: { kind: 'cron', expr: '0 0 * * *', display: 'daily' },
        prompt: 'parent', workingDir: REPO, chatId: 'oc_chat', larkAppId: 'cli_target',
        ownerOpenId: 'ou_user_target', ownerUnionId: 'on_user',
        enabled: true, createdAt: '2026-11-01T00:00:00.000Z',
      },
      controlOpenId: 'ou_user_target', controlUnionId: 'on_user',
      runScopes: [], selfManage: false,
    };
    h.scope.scheduleAuthorityStore = { getRecord: vi.fn(() => parent) };
    h.scope.readGlobalConfig = () => ({ scheduleDelegation: {
      childOneShotEnabled: true,
      childOneShotMaxDelayMinutes: 24 * 60,
      childOneShotMaxTasksPerTurn: 1,
    } });
    h.scope.resolveTargetAppOpenId = vi.fn(async () => ({ status: 'resolved', openId: 'ou_user_target' }));
    h.scope.getDashboardAdminOpenIds = () => ['ou_user_target'];
    h.scope.listChatMemberOpenIds = vi.fn(async () => ['ou_user_target']);
    return { ...h, parent };
  }

  it('commits one ownerless child with a controller-bound tool identity in the current topic', async () => {
    const h = childHarness();
    expect(await h.run()).toMatchObject({ status: 201, value: { ok: true, replay: false } });
    expect(h.commitDelegatedTask).toHaveBeenCalledWith(expect.objectContaining({
      grantId: expect.stringMatching(new RegExp(`^schedule-child:cli_target:${parentTaskId}:`)),
      sourceMessageId: turnId,
      sourceSessionId: 'target-session',
      targetTurnId: turnId,
      targetGeneration: 7,
      maxTasksPerTurn: 1,
      controllerBoundToolIdentity: true,
      control: {
        openId: 'ou_user_target', unionId: 'on_user', credentialOpenId: 'ou_user_target',
        runScopes: [], selfManage: false,
      },
      params: expect.objectContaining({
        larkAppId: 'cli_target', chatId: 'oc_chat', executionPosition: 'topic',
        rootMessageId: 'om_root', workingDir: REPO,
      }),
    }));
  });

  it('is independent from cross-bot createEnabled but remains default-off', async () => {
    const enabled = childHarness();
    expect((await enabled.run()).status).toBe(201);
    const disabled = childHarness();
    disabled.scope.readGlobalConfig = () => ({ scheduleDelegation: {} });
    expect(await disabled.run()).toMatchObject({
      status: 403, value: { error: 'schedule_child_one_shot_disabled' },
    });
  });

  it.each([
    [{ schedule: '0 18 * * *' }, 'schedule_child_one_shot_requires_once'],
    [{ chatId: 'oc_other' }, 'schedule_child_one_shot_scope_invalid'],
    [{ rootMessageId: 'om_other' }, 'schedule_child_one_shot_scope_invalid'],
    [{ workingDir: join(REPO, 'subdir') }, 'schedule_child_one_shot_scope_invalid'],
    [{ executionPosition: 'top-level' }, 'schedule_child_one_shot_scope_invalid'],
  ])('rejects child scope expansion %o', async (patch, error) => {
    const h = childHarness();
    if ('workingDir' in patch) mkdirSync(patch.workingDir as string, { recursive: true });
    Object.assign(h.body.task, patch);
    expect(await h.run()).toMatchObject({ status: 403, value: { error } });
    expect(h.commitDelegatedTask).not.toHaveBeenCalled();
  });

  it('rejects grandchildren and parents whose controller can no longer act', async () => {
    const descendant = childHarness();
    descendant.parent.kind = 'delegated';
    expect(await descendant.run()).toMatchObject({
      status: 403, value: { error: 'schedule_child_one_shot_descendant_denied' },
    });

    const revoked = childHarness();
    revoked.scope.getDashboardAdminOpenIds = () => [];
    expect(await revoked.run()).toMatchObject({
      status: 403, value: { error: 'schedule_child_one_shot_parent_ineligible' },
    });
  });

  it('requires identity isolation before committing the controller-bound child', async () => {
    const h = childHarness();
    h.scope.getBot = () => ({ config: {} });
    expect(await h.run()).toMatchObject({
      status: 403, value: { error: 'schedule_child_one_shot_identity_isolation_required' },
    });
    expect(h.commitDelegatedTask).not.toHaveBeenCalled();
  });

  it('commits a bounded native child while retaining controller and ownerless limits', async () => {
    const h = childHarness();
    h.scope.getBot = () => ({ config: { larkToolBinding: false, triggerUserAuth: { enabled: false, tools: [] } } });
    expect(await h.run()).toMatchObject({ status: 201, value: { ok: true } });
    expect(h.commitDelegatedTask).toHaveBeenCalledWith(expect.objectContaining({
      control: expect.objectContaining({ runScopes: [], selfManage: false }),
    }));
  });

  it('maps the per-turn authority-store quota to the child-specific refusal', async () => {
    const h = childHarness();
    h.commitDelegatedTask.mockReturnValue({ ok: false, error: 'grant_task_limit' });
    expect(await h.run()).toMatchObject({
      status: 403, value: { error: 'schedule_child_one_shot_task_limit' },
    });
  });

  it('returns the original task on an idempotent retry', async () => {
    const h = childHarness();
    h.commitDelegatedTask.mockReturnValue({ ok: true, replay: true,
      task: { ...h.body.task, id: 'deadbeef', enabled: true, createdAt: new Date().toISOString() } });
    expect(await h.run()).toMatchObject({
      status: 200, value: { ok: true, replay: true, task: { id: 'deadbeef' } },
    });
  });

  it('rechecks parent authority and policy after asynchronous identity resolution', async () => {
    const authorityChanged = childHarness();
    let changed = false;
    authorityChanged.scope.scheduleAuthorityStore.getRecord = vi.fn(() => changed
      ? { ...authorityChanged.parent, state: 'paused', task: {
        ...authorityChanged.parent.task, enabled: false, disabledReason: 'manual',
      } }
      : authorityChanged.parent);
    authorityChanged.scope.resolveTargetAppOpenId = vi.fn(async () => {
      changed = true;
      return { status: 'resolved', openId: 'ou_user_target' };
    });
    expect(await authorityChanged.run()).toMatchObject({
      status: 409, value: { error: 'schedule_child_one_shot_authority_changed' },
    });
    expect(authorityChanged.commitDelegatedTask).not.toHaveBeenCalled();

    const policyRevoked = childHarness();
    let enabled = true;
    policyRevoked.scope.readGlobalConfig = () => ({ scheduleDelegation: {
      childOneShotEnabled: enabled,
      childOneShotMaxDelayMinutes: 24 * 60,
      childOneShotMaxTasksPerTurn: 1,
    } });
    policyRevoked.scope.resolveTargetAppOpenId = vi.fn(async () => {
      enabled = false;
      return { status: 'resolved', openId: 'ou_user_target' };
    });
    expect(await policyRevoked.run()).toMatchObject({
      status: 403, value: { error: 'schedule_child_one_shot_disabled' },
    });
    expect(policyRevoked.commitDelegatedTask).not.toHaveBeenCalled();
  });

  it('allows a live one-shot parent to create its final bounded child', async () => {
    const h = childHarness();
    Object.assign(h.parent, { state: 'completed' });
    Object.assign(h.parent.task, {
      schedule: '2026-11-14T00:00:00Z',
      parsed: { kind: 'once', runAt: '2026-11-14T00:00:00Z', display: 'once' },
      enabled: false,
      disabledReason: 'once_completed',
    });
    expect((await h.run()).status).toBe(201);
  });

  it('refuses a completed one-shot parent once its scheduled turn is no longer live', async () => {
    const h = childHarness();
    Object.assign(h.parent, { state: 'completed' });
    Object.assign(h.parent.task, {
      schedule: '2026-11-14T00:00:00Z',
      parsed: { kind: 'once', runAt: '2026-11-14T00:00:00Z', display: 'once' },
      enabled: false,
      disabledReason: 'once_completed',
    });
    // The worker already reported this turn terminal; the managed origin can
    // still name it until the next turn starts.
    h.ds.scheduledTurnCallers = undefined;
    expect(await h.run()).toMatchObject({
      status: 403, value: { error: 'schedule_child_one_shot_parent_ineligible' },
    });
    expect(h.commitDelegatedTask).not.toHaveBeenCalled();
  });

  it('refuses a parent turn that runs as a claimant instead of the recorded controller', async () => {
    const h = childHarness();
    Object.assign(h.parent.task, { runAsClaim: {
      openId: 'ou_claimant', unionId: 'on_claimant', larkAppId: 'cli_target',
      claimedAt: '2026-11-13T00:00:00.000Z',
    } });
    // Both people may operate the bot here; only the identity mismatch refuses.
    h.scope.getDashboardAdminOpenIds = () => ['ou_user_target', 'ou_claimant'];
    h.scope.listChatMemberOpenIds = vi.fn(async () => ['ou_user_target', 'ou_claimant']);
    expect(await h.run()).toMatchObject({
      status: 403, value: { error: 'schedule_child_one_shot_parent_ineligible' },
    });
    expect(h.commitDelegatedTask).not.toHaveBeenCalled();
  });

  it('refuses when the controller union_id no longer resolves to the recorded open_id', async () => {
    const h = childHarness();
    h.scope.resolveTargetAppOpenId = vi.fn(async () => ({ status: 'resolved', openId: 'ou_someone_else' }));
    expect(await h.run()).toMatchObject({
      status: 403, value: { error: 'schedule_child_one_shot_parent_ineligible' },
    });
    expect(h.commitDelegatedTask).not.toHaveBeenCalled();
  });

  it('rejects malformed controller-bound tool identity before authority commit', () => {
    const previousDataDir = config.session.dataDir;
    const dataDir = join(mkdtempSync(join(tmpdir(), 'botmux-sched-child-binding-')), 'data');
    config.session.dataDir = dataDir;
    scheduleStore.setScheduleScope('cli_target');
    const store = ScheduleAuthorityStore.open(dataDir);
    try {
      store.initializeApp('cli_target', []);
      realScheduler.setScheduleAuthorityStore(store);
      const base = {
        params: {
          id: 'c0000001', name: 'child', schedule: 'every 30m', prompt: 'check',
          workingDir: REPO, chatId: 'oc_chat', rootMessageId: 'om_root',
          executionPosition: 'topic' as const, larkAppId: 'cli_target',
        },
        grantId: 'schedule-child:cli_target:parent01:schedule:parent01:run-1',
        requestHash: 'hash-child',
        control: {
          openId: 'ou_user_target', unionId: 'on_user', credentialOpenId: 'ou_user_target',
          runScopes: [] as const, selfManage: false,
        },
        sourceMessageId: 'om_source', sourceSessionId: 'source-session',
        targetTurnId: 'schedule:parent01:12345678-1234-1234-1234-123456789abc',
        targetGeneration: 1, maxTasksPerTurn: 1, controllerBoundToolIdentity: true,
      };
      const invalid = [
        { controllerBoundToolIdentity: false },
        { grantId: 'dispatch:delivery-1:cli_target' },
        { control: { ...base.control, openId: '' } },
        { control: { ...base.control, credentialOpenId: 'ou_other' } },
        { control: { ...base.control, runScopes: ['bytedcli'] as const } },
        { control: { ...base.control, selfManage: true } },
      ];
      for (const patch of invalid) {
        expect(() => realScheduler.commitDelegatedTask({ ...base, ...patch }))
          .toThrow('delegated_schedule_controller_binding_invalid');
      }
    } finally {
      realScheduler.setScheduleAuthorityStore(null);
      store.close();
      config.session.dataDir = previousDataDir;
      rmSync(join(dataDir, '..'), { recursive: true, force: true });
    }
  });

  it('keys the child quota to the exact scheduled turn in the real authority store', async () => {
    const previousDataDir = config.session.dataDir;
    const dataDir = join(mkdtempSync(join(tmpdir(), 'botmux-sched-child-')), 'data');
    config.session.dataDir = dataDir;
    scheduleStore.setScheduleScope('cli_target');
    const store = ScheduleAuthorityStore.open(dataDir);
    try {
      store.initializeApp('cli_target', []);
      realScheduler.setScheduleAuthorityStore(store);
      realScheduler.addTask({
        id: parentTaskId, name: 'parent', schedule: '0 0 * * *', prompt: 'parent',
        workingDir: REPO, chatId: 'oc_chat', rootMessageId: 'om_root', executionPosition: 'topic',
        larkAppId: 'cli_target', owner: { kind: 'human' as const, openId: 'ou_user_target', unionId: 'on_user' },
      });
      const h = childHarness();
      h.scope.scheduleAuthorityStore = store;
      h.scope.scheduler = { parseSchedule, commitDelegatedTask: realScheduler.commitDelegatedTask };
      const atTurn = (id: string, live = true) => {
        h.ds.managedTurnOrigin.turnId = h.body.originTurnId = id;
        h.ds.scheduledTurnCallers = live
          ? new Map([[id, { senderType: 'user', source: 'schedule_creator', requestLarkAppId: 'cli_target',
            requestUserOpenId: 'ou_user_target', requestUserUnionId: 'on_user', taskId: parentTaskId }]])
          : undefined;
      };
      const request = (clientId: string, prompt: string) => Object.assign(h.body.task, { id: clientId, prompt });

      request('a0000001', 'recheck');
      const first = await h.run();
      expect(first).toMatchObject({ status: 201, value: { ok: true, replay: false } });
      const childId = (first.value as { task: { id: string } }).task.id;
      const childRecord = store.getRecord('cli_target', childId)!;
      expect(childRecord).toMatchObject({
        kind: 'delegated', state: 'active', controlOpenId: 'ou_user_target', controlUnionId: 'on_user',
        runScopes: [], selfManage: false,
      });
      expect(childRecord.task).not.toHaveProperty('ownerOpenId');
      expect(childRecord.task).not.toHaveProperty('ownerUnionId');
      // A retry carries a fresh client id; the committed request is the same.
      request('a0000002', 'recheck');
      expect(await h.run()).toMatchObject({ status: 200, value: { replay: true, task: { id: childId } } });
      request('a0000003', 'another recheck');
      expect(await h.run()).toMatchObject({
        status: 403, value: { error: 'schedule_child_one_shot_task_limit' },
      });
      // Deleting the child does not refill this turn's quota.
      expect(realScheduler.removeTask(childId)).toBe(true);
      request('a0000004', 'third recheck');
      expect(await h.run()).toMatchObject({
        status: 403, value: { error: 'schedule_child_one_shot_task_limit' },
      });

      // The next fire of the same parent, in the same session, has its own quota.
      atTurn(`schedule:${parentTaskId}:22345678-1234-1234-1234-123456789abc`);
      request('a0000005', 'another recheck');
      const next = await h.run();
      expect(next).toMatchObject({ status: 201, value: { ok: true, replay: false } });
      const nextChildId = (next.value as { task: { id: string } }).task.id;
      expect(nextChildId).not.toBe(childId);

      // The child's controller-bound tool identity still cannot schedule a grandchild.
      atTurn(`schedule:${nextChildId}:32345678-1234-1234-1234-123456789abc`, false);
      request('a0000006', 'grandchild');
      expect(await h.run()).toMatchObject({
        status: 403, value: { error: 'schedule_child_one_shot_descendant_denied' },
      });
    } finally {
      realScheduler.stopScheduler();
      realScheduler.setScheduleAuthorityStore(null);
      store.close();
      config.session.dataDir = previousDataDir;
      rmSync(join(dataDir, '..'), { recursive: true, force: true });
    }
  });
});

function directHumanHarness() {
  const h = harness();
  h.scope.readGlobalConfig = () => ({});
  h.ds.activeInteractiveTurn = undefined;
  h.ds.session.replyTargets.om_kickoff = {
    rootMessageId: 'om_root', senderOpenId: 'ou_user_target',
    participants: [{ openId: 'ou_user_target', isBot: false }],
  };
  h.body.task.executionPosition = 'new-topic';
  delete h.body.task.rootMessageId;
  return h;
}

describe('personal target creation from authenticated CLI sessions', () => {
  it.each([false, true])('authorizes the source conversation for a personal task (remote=%s)', async remote => {
    const h = directHumanHarness();
    if (remote) h.body.remoteRunnerSessionTool = true;
    h.body.task.chatId = 'schedule-private';
    h.body.task.resultDelivery = { users: ['ou_recipient'], chats: [] };
    h.scope.listChatMemberOpenIds = vi.fn(async (_app: string, chat: string) => chat === 'oc_chat' ? ['ou_user_target'] : []);
    expect(await h.run()).toMatchObject({ status: 201 });
    expect(h.scope.listChatMemberOpenIds).toHaveBeenCalledWith('cli_target', 'oc_chat');
    expect(h.scope.scheduler.addTask).toHaveBeenCalledWith(expect.objectContaining({
      creatorChatId: 'oc_chat', owner: { kind: 'human', openId: 'ou_user_target', unionId: 'on_user' },
      resultDelivery: { users: ['ou_recipient'], chats: [] },
    }), expect.anything());
  });

  it('does not let a personal destination bypass the source membership check', async () => {
    const h = directHumanHarness();
    h.body.task.chatId = 'schedule-private';
    h.body.task.resultDelivery = { users: ['ou_recipient'], chats: [] };
    h.scope.listChatMemberOpenIds = vi.fn(async () => []);
    expect(await h.run()).toMatchObject({ status: 403 });
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });
});

describe('default personal authorization on direct human creation',()=>{
  const mixed={enabled:true,tools:['bytedcli'],capabilities:['bytecloud'],bytecloudExecution:'read-machine-write-actor'};
  it('supplies a default grant only from the verified direct human',async()=>{
    const h=directHumanHarness(); h.scope.getBot=()=>({config:{triggerUserAuth:mixed}});
    h.body.task.personalRunAuthorizationActor={larkAppId:'cli_other',openId:'ou_forged',unionId:'on_forged'};
    expect(await h.run()).toMatchObject({status:201});
    expect(h.scope.scheduler.addTask).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({
      personalRunAuthorizationActor:{larkAppId:'cli_target',openId:'ou_user_target',unionId:'on_user'},
    }));
  });
  it('keeps a provider-nominated controller from automatically granting personal credentials',async()=>{
    const h=harness({remoteRunnerSessionTool:true,remoteRunnerControllerOpenId:'ou_user_target'});
    h.scope.getBot=()=>({config:{triggerUserAuth:mixed}});
    expect(await h.run()).toMatchObject({status:201});
    expect(h.scope.scheduler.addTask.mock.calls[0][1].personalRunAuthorizationActor).toBeUndefined();
  });
});

describe('assistant-mode schedule creation', () => {
  it('lets the assistant owner who is also an administrator create on the ordinary path', async () => {
    const owner = directHumanHarness();
    owner.ds.session.assistantOwnerOpenId = 'ou_user_target';
    expect(await owner.run()).toMatchObject({ status: 201 });
    expect(owner.scope.scheduler.addTask).toHaveBeenCalledWith(expect.not.objectContaining({ ownerAccess: 'talk' }), expect.anything());
  });

  it('admits a non-administrator owner on talker terms without the bot-level switch', async () => {
    const h = directHumanHarness();
    h.ds.session.assistantOwnerOpenId = 'ou_user_target';
    h.scope.getDashboardAdminOpenIds = () => [];
    h.body.task.executionPosition = 'top-level';
    delete h.body.task.rootMessageId;
    h.scope.isAssistantOwnerOfChat = vi.fn((_app: string, _chat: string, _type: string, openId?: string) =>
      openId === 'ou_user_target');
    expect(await h.run()).toMatchObject({ status: 201, value: { task: { ownerAccess: 'talk' } } });
    expect(h.scope.scheduler.addTask).toHaveBeenCalledWith(expect.objectContaining({ ownerAccess: 'talk' }), TALKER_TURN);
    expect(h.scope.isAssistantOwnerOfChat).toHaveBeenCalledWith('cli_target', 'oc_chat', 'group', 'ou_user_target');
  });

  it('refuses a non-owner who is not a bot administrator, and leaves administrators alone', async () => {
    const outsider = directHumanHarness();
    outsider.ds.session.assistantOwnerOpenId = 'ou_assistant_owner';
    outsider.scope.getDashboardAdminOpenIds = () => [];
    expect(await outsider.run()).toEqual({ status: 403, value: { ok: false, error: 'schedule_assistant_owner_only' } });
    expect(outsider.scope.scheduler.addTask).not.toHaveBeenCalled();
    // A bot administrator (getDashboardAdminOpenIds) is not restricted by ownership.
    const admin = directHumanHarness();
    admin.ds.session.assistantOwnerOpenId = 'ou_assistant_owner';
    admin.scope.assistantScheduleCreatorAllowed = vi.fn((): boolean => false);
    expect(await admin.run()).toMatchObject({ status: 201 });
  });

  it('applies to a task delegated by another bot on a non-owner\'s behalf', async () => {
    const h = harness();
    h.ds.session.assistantOwnerOpenId = 'ou_assistant_owner';
    h.scope.getDashboardAdminOpenIds = () => [];
    expect(await h.run()).toEqual({ status: 403, value: { ok: false, error: 'schedule_assistant_owner_only' } });
    expect(h.commitDelegatedTask).not.toHaveBeenCalled();
  });

  it('judges the target chat as well: a task may not be aimed at another owner\'s assistant chat', async () => {
    const h = directHumanHarness();
    h.ds.session.assistantOwnerOpenId = 'ou_user_target';
    h.body.task.chatId = 'oc_other_owner';
    h.scope.listChatMemberOpenIds = async () => ['ou_user_target'];
    h.scope.getDashboardAdminOpenIds = () => [];
    h.scope.assistantScheduleCreatorAllowed = vi.fn((_app: string, chatId: string, _type: string, openId?: string) =>
      chatId !== 'oc_other_owner' && openId === 'ou_user_target');
    expect(await h.run()).toEqual({ status: 403, value: { ok: false, error: 'schedule_assistant_owner_only' } });
    expect(h.scope.assistantScheduleCreatorAllowed).toHaveBeenCalledWith('cli_target', 'oc_other_owner', 'group', 'ou_user_target');
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it('leaves ordinary sessions to the existing admission rules', async () => {
    const h = directHumanHarness();
    expect(h.ds.session.assistantOwnerOpenId).toBeUndefined();
    expect(await h.run()).toMatchObject({ status: 201 });
    const outsider = directHumanHarness();
    outsider.scope.getDashboardAdminOpenIds = () => [];
    expect(await outsider.run()).toMatchObject({ status: 403, value: { error: 'schedule_delegation_operator_denied' } });
  });
});

describe('schedules created by a silent message listener task', () => {
  function silentHarness() {
    const h = directHumanHarness();
    Object.assign(h.ds.session, { chatId: 'oc_chat', rootMessageId: 'ml:om_source',
      messageListenerRun: { sourceMessageId: 'om_source', replyMode: 'none' } });
    return h;
  }

  it.each([
    ['top-level', undefined],
    ['new-topic', undefined],
    ['topic', 'ml:om_source'],
  ])('refuses a %s task in the source group', async (position, root) => {
    const h = silentHarness();
    h.body.task.executionPosition = position;
    if (root) h.body.task.rootMessageId = root;
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'silent_message_listener' } });
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
    expect(h.commitDelegatedTask).not.toHaveBeenCalled();
  });

  it.each([
    ['lives in the source group', 'oc_chat'],
    ['cannot be resolved', null],
  ])('refuses a topic in another group whose root %s', async (_label, rootChatId) => {
    const h = silentHarness();
    h.scope.getMessageChatId = vi.fn(async () => rootChatId);
    Object.assign(h.body.task, { chatId: 'oc_other', executionPosition: 'topic', rootMessageId: 'om_elsewhere' });
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'silent_message_listener' } });
    expect(h.scope.getMessageChatId).toHaveBeenCalledWith('cli_target', 'om_elsewhere');
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it('keeps an explicit other group available', async () => {
    const h = silentHarness();
    h.body.task.chatId = 'oc_other';
    expect(await h.run()).toMatchObject({ status: 201 });
    expect(h.scope.scheduler.addTask).toHaveBeenCalledWith(expect.objectContaining({
      chatId: 'oc_other', executionPosition: 'new-topic',
    }), DIRECT_TURN);
  });

  it('keeps a topic in another group available', async () => {
    const h = silentHarness();
    h.scope.getMessageChatId = vi.fn(async () => 'oc_other');
    Object.assign(h.body.task, { chatId: 'oc_other', executionPosition: 'topic', rootMessageId: 'om_other_topic' });
    expect(await h.run()).toMatchObject({ status: 201 });
    expect(h.scope.scheduler.addTask).toHaveBeenCalledWith(expect.objectContaining({
      chatId: 'oc_other', rootMessageId: 'om_other_topic',
    }), DIRECT_TURN);
  });

  it('leaves ordinary sessions without a root lookup', async () => {
    const h = directHumanHarness();
    expect(await h.run()).toMatchObject({ status: 201 });
    expect(h.scope.getMessageChatId).not.toHaveBeenCalled();
  });
});

describe('until-done schedule creation', () => {
  const untilDone = { deadline: '2026-11-20T00:00:00.000Z' };

  it('passes until-done and notify settings from a direct human turn to addTask', async () => {
    const h = directHumanHarness();
    h.body.task.untilDone = untilDone;
    h.body.task.notify = ['failing', 'expired'];
    expect(await h.run()).toMatchObject({ status: 201, value: { ok: true } });
    expect(h.scope.scheduler.addTask).toHaveBeenCalledWith(expect.objectContaining({
      untilDone, notify: ['failing', 'expired'], owner: { kind: 'human', openId: 'ou_user_target', unionId: 'on_user' },
    }), DIRECT_TURN);
  });

  it('passes until-done settings from the host terminal to addTask', async () => {
    const h = harness({ sessionId: '' });
    h.scope.findActiveBySessionId = () => undefined;
    h.scope.isTrustedHostIpcRequest = () => true;
    h.body.task.untilDone = { retryMinutes: 360 };
    expect(await h.run()).toMatchObject({ status: 201, value: { ok: true } });
    expect(h.scope.scheduler.addTask).toHaveBeenCalledWith(expect.objectContaining({
      untilDone: { retryMinutes: 360 },
    }));
  });

  it.each([
    ['untilDone', untilDone],
    ['notify', ['failing']],
  ] as const)('keeps %s out of a bot-delegated grant', async (field, value) => {
    const h = harness();
    h.body.task[field] = value;
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_delegation_scope_invalid' } });
    expect(h.commitDelegatedTask).not.toHaveBeenCalled();
  });

  it.each([
    ['untilDone', 'tomorrow'],
    ['untilDone', { deadline: 20261120 }],
    ['untilDone', { retryMinutes: '6h' }],
    ['notify', 'failing'],
    ['notify', [1]],
  ] as const)('rejects malformed %s %j before any commit', async (field, value) => {
    const h = directHumanHarness();
    h.body.task[field] = value;
    expect(await h.run()).toMatchObject({ status: 400, value: { error: 'schedule_delegation_scope_invalid' } });
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });
});

describe('direct schedule creation after the active-turn hint is cleared', () => {
  it('canonicalizes every session-bound create before storing it (relay and in-session host CLI)', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-sched-canon-')));
    const real = join(base, 'real');
    mkdirSync(real);
    const link = join(base, 'link');
    symlinkSync(real, link);
    // Remote Runner relay: the session records the lexical (symlinked) cwd.
    const relay = directHumanHarness();
    relay.ds.workingDir = link;
    relay.body.remoteRunnerSessionTool = true;
    relay.body.task.executionPosition = 'topic';
    relay.body.task.rootMessageId = 'om_root';
    relay.body.task.workingDir = link;
    expect(await relay.run()).toMatchObject({ status: 201, value: { task: { workingDir: real } } });
    // In-session CLI holding the host secret: no pin, still canonical.
    const host = directHumanHarness();
    host.scope.isTrustedHostIpcRequest = () => true;
    host.body.task.workingDir = link;
    expect(await host.run()).toMatchObject({ status: 201 });
    expect(host.scope.scheduler.addTask).toHaveBeenCalledWith(expect.objectContaining({ workingDir: real }), DIRECT_TURN);
  });

  it('refuses a session-bound create naming a missing directory with the existing codes', async () => {
    const missing = join(REPO, 'does-not-exist');
    const host = directHumanHarness();
    host.scope.isTrustedHostIpcRequest = () => true;
    host.body.task.workingDir = missing;
    expect(await host.run()).toMatchObject({ status: 403, value: { error: 'schedule_working_dir_forbidden' } });
    const relay = directHumanHarness();
    relay.body.remoteRunnerSessionTool = true;
    relay.body.task.workingDir = missing;
    expect(await relay.run()).toMatchObject({ status: 403, value: { error: 'schedule_session_tool_scope_invalid' } });
  });

  it('accepts the canonical cwd and its descendants when the session records a symlinked path', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-sched-link-')));
    const real = join(base, 'real');
    mkdirSync(join(real, 'sub'), { recursive: true });
    const link = join(base, 'link');
    symlinkSync(real, link);
    for (const requested of [real, join(real, 'sub'), join(link, 'sub')]) {
      const h = directHumanHarness();
      h.ds.workingDir = link; // lexical, as getSessionWorkingDir records it
      h.body.task.workingDir = requested;
      expect(await h.run()).toMatchObject({ status: 201 });
      expect(h.scope.scheduler.addTask).toHaveBeenCalledWith(
        expect.objectContaining({ workingDir: realpathSync(requested) }), DIRECT_TURN);
      expect(h.scope.validateRoleLibraryPath).not.toHaveBeenCalled();
    }
  });

  it('refuses a cwd entry that resolves outside the cwd, and a missing directory', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-sched-esc-')));
    const cwd = join(base, 'cwd');
    mkdirSync(cwd);
    symlinkSync(base, join(cwd, 'up'));
    for (const requested of [join(cwd, 'up'), join(cwd, 'missing')]) {
      const h = directHumanHarness();
      h.ds.workingDir = cwd;
      h.body.task.workingDir = requested;
      expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_working_dir_forbidden' } });
      expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
    }
  });

  it('counts against the live turn, ignoring any turn the body claims', async () => {
    const h = directHumanHarness();
    h.body.turnId = 'om_forged';
    h.body.targetTurnId = 'om_forged';
    h.body.task.targetTurnId = 'om_forged';
    expect(await h.run()).toMatchObject({ status: 201 });
    expect(h.scope.scheduler.addTask.mock.calls[0][1]).toEqual(DIRECT_TURN);
  });

  it('maps the per-turn direct limit to 403', async () => {
    const h = directHumanHarness();
    h.scope.scheduler.addTask = vi.fn(() => { throw new Error('schedule_direct_task_limit'); });
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_direct_task_limit' } });
  });

  it('does not limit the host-terminal (sessionless) create', async () => {
    const h = harness({ sessionId: '' });
    h.scope.findActiveBySessionId = () => undefined;
    h.scope.isTrustedHostIpcRequest = () => true;
    expect(await h.run()).toMatchObject({ status: 201 });
    expect(h.scope.scheduler.addTask.mock.calls[0]).toHaveLength(1);
  });

  it('refuses a capability-only caller pinning the task outside its cwd and own role library', async () => {
    const h = directHumanHarness();
    h.body.task.workingDir = '/Users/ksher';
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_working_dir_forbidden' } });
    expect(h.scope.validateRoleLibraryPath).toHaveBeenCalledWith('/Users/ksher', undefined, 'cli_target');
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it('persists the resolved own-role-library path for a capability-only caller', async () => {
    const h = directHumanHarness();
    const roleDir = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-sched-role-')));
    h.body.task.workingDir = '~/botmux-roles/cli_target/shared/pm';
    h.scope.validateRoleLibraryPath = vi.fn(() => ({ ok: true, resolvedPath: roleDir }));
    expect(await h.run()).toMatchObject({ status: 201 });
    expect(h.scope.scheduler.addTask).toHaveBeenCalledWith(expect.objectContaining({
      workingDir: roleDir,
    }), DIRECT_TURN);
  });

  it('lets the host pin any working directory', async () => {
    const h = directHumanHarness();
    const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-sched-elsewhere-')));
    h.body.task.workingDir = elsewhere;
    h.scope.isTrustedHostIpcRequest = () => true;
    expect(await h.run()).toMatchObject({ status: 201 });
    expect(h.scope.scheduler.addTask).toHaveBeenCalledWith(expect.objectContaining({ workingDir: elsewhere }), DIRECT_TURN);
  });

  it('refuses a capability-only p2p caller aiming at a chat the operator is not in', async () => {
    const h = directHumanHarness();
    h.ds.chatType = 'p2p';
    h.body.task.chatId = 'oc_elsewhere';
    h.scope.listChatMemberOpenIds = vi.fn(async () => ['ou_someone_else']);
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_delegation_operator_denied' } });
    expect(h.scope.listChatMemberOpenIds).toHaveBeenCalledWith('cli_target', 'oc_elsewhere');
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it('keeps a capability-only p2p caller free to schedule into its own chat', async () => {
    const h = directHumanHarness();
    h.ds.chatType = 'p2p';
    h.scope.listChatMemberOpenIds = vi.fn(async () => []);
    expect(await h.run()).toMatchObject({ status: 201 });
    expect(h.scope.listChatMemberOpenIds).not.toHaveBeenCalled();
  });

  it.each(['om_current_topic', 'om_explicit_destination'])('keeps creator notifications in the current topic when executing in %s', async root => {
    const h = directHumanHarness();
    h.ds.scope = h.ds.session.scope = 'chat';
    h.ds.session.rootMessageId = 'om_unrelated_first_message';
    h.ds.session.replyTargets.om_kickoff.rootMessageId = 'om_current_topic';
    h.ds.session.currentReplyTarget = { turnId: 'om_queued', rootMessageId: 'om_queued_topic' };
    h.body.task.executionPosition = 'topic';
    h.body.task.rootMessageId = root;
    expect(await h.run()).toMatchObject({ status: 201, value: { task: {
      rootMessageId: root, creatorRootMessageId: 'om_current_topic',
    } } });
    expect(h.scope.scheduler.addTask).toHaveBeenCalledWith(expect.objectContaining({
      rootMessageId: root, creatorRootMessageId: 'om_current_topic',
    }), DIRECT_TURN);
  });

  it.each(['thread', 'chat'] as const)('uses the exact human sender in %s scope with delegation disabled', async scope => {
    const h = directHumanHarness();
    h.ds.scope = h.ds.session.scope = scope;
    expect(await h.run()).toMatchObject({ status: 201, value: { task: {
      owner: { kind: 'human', openId: 'ou_user_target', unionId: 'on_user' }, executionPosition: 'new-topic',
    } } });
    expect(h.scope.scheduler.addTask).toHaveBeenCalledOnce();
    expect(h.commitDelegatedTask).not.toHaveBeenCalled();
    expect(h.ds.activeInteractiveTurn).toBeUndefined();
  });

  it('keeps the authenticated active caller authoritative', async () => {
    const h = directHumanHarness();
    h.ds.activeInteractiveTurn = { turnId: 'om_kickoff', caller: {
      senderType: 'user', requestLarkAppId: 'cli_target', requestUserOpenId: 'ou_user_target',
      requestUserUnionId: 'on_active_user',
    } };
    h.ds.session.replyTargets = {};
    expect(await h.run()).toMatchObject({ status: 201, value: { task: { owner: { unionId: 'on_active_user' } } } });
  });

  it('accepts a Remote Runner session tool only inside its frozen chat, root, and working directory', async () => {
    const h = directHumanHarness();
    h.body.remoteRunnerSessionTool = true;
    h.body.task.executionPosition = 'topic';
    h.body.task.rootMessageId = 'om_root';
    expect(await h.run()).toMatchObject({ status: 201, value: { task: {
      chatId: 'oc_chat', rootMessageId: 'om_root', workingDir: REPO,
    } } });
  });

  it.each([
    [{ chatId: 'oc_other' }, 'schedule_session_tool_scope_invalid'],
    [{ workingDir: '/tmp/evil' }, 'schedule_session_tool_scope_invalid'],
    [{ rootMessageId: 'om_other' }, 'schedule_session_tool_root_mismatch'],
  ])('rejects Remote Runner direct scope expansion %o', async (patch, error) => {
    const h = directHumanHarness();
    h.body.remoteRunnerSessionTool = true;
    h.body.task.executionPosition = 'topic';
    h.body.task.rootMessageId = 'om_root';
    Object.assign(h.body.task, patch);
    expect(await h.run()).toMatchObject({ status: 403, value: { error } });
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it('rejects a Remote Runner root outside topic execution', async () => {
    const h = directHumanHarness();
    h.body.remoteRunnerSessionTool = true;
    h.body.task.rootMessageId = 'om_root';
    expect(await h.run()).toMatchObject({
      status: 400,
      value: { error: 'schedule_session_tool_root_forbidden' },
    });
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it.each([
    { senderType: 'bot', requestLarkAppId: 'cli_target' },
    { senderType: 'user', requestLarkAppId: 'cli_other' },
    { senderType: 'user', requestLarkAppId: 'cli_target', source: 'schedule_creator' },
  ])('does not override a non-direct active caller: %o', async caller => {
    const h = directHumanHarness();
    h.ds.activeInteractiveTurn = { turnId: 'om_kickoff', caller };
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_delegation_disabled' } });
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it.each([true, undefined])('does not treat isBot=%s as a human', async isBot => {
    const h = directHumanHarness();
    h.ds.session.replyTargets.om_kickoff.participants[0].isBot = isBot;
    expect((await h.run()).status).toBe(403);
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it('does not borrow another turn, session owner, or client-supplied creator', async () => {
    const h = directHumanHarness();
    const reply = h.ds.session.replyTargets.om_kickoff;
    h.ds.session.replyTargets = { om_old: reply };
    h.ds.session.currentReplyTarget = { ...reply, turnId: 'om_old' };
    h.ds.session.ownerOpenId = 'ou_user_target';
    h.ds.session.ownerUnionId = 'on_user';
    h.ds.activeInteractiveTurn = { turnId: 'om_old', caller: {
      senderType: 'user', requestLarkAppId: 'cli_target', requestUserOpenId: 'ou_user_target',
    } };
    Object.assign(h.body.task, { ownerOpenId: 'ou_user_target', ownerUnionId: 'on_user' });
    expect((await h.run()).status).toBe(403);
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it.each(['schedule:a1b2c3d4:run', 'bmx-continuation-test'])('rejects copied reply metadata for synthetic turn %s', async turnId => {
    const h = directHumanHarness();
    h.ds.session.replyTargets[turnId] = h.ds.session.replyTargets.om_kickoff;
    h.ds.managedTurnOrigin.turnId = h.body.originTurnId = turnId;
    expect((await h.run()).status).toBe(403);
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it.each(['revoked', 'stale-capability'] as const)('requires a live exact origin: %s', async mode => {
    const h = directHumanHarness();
    if (mode === 'revoked') h.ds.managedTurnOrigin = undefined;
    if (mode === 'stale-capability') h.body.originCapability = 'd'.repeat(64);
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_delegation_origin_unproven' } });
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it.each(['not-admin', 'not-member', 'no-union'] as const)('preserves the operator check: %s', async mode => {
    const h = directHumanHarness();
    if (mode === 'not-admin') h.scope.getDashboardAdminOpenIds = () => [];
    if (mode === 'not-member') h.scope.listChatMemberOpenIds = async () => [];
    if (mode === 'no-union') h.scope.resolveUnionIdFromOpenId = async () => null;
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_delegation_operator_denied' } });
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it.each(['turn', 'worker', 'capability'] as const)('refuses commit if %s changes during identity lookup', async mode => {
    const h = directHumanHarness();
    h.scope.resolveUnionIdFromOpenId = async () => {
      if (mode === 'turn') h.ds.managedTurnOrigin.turnId = 'om_next';
      if (mode === 'worker') h.ds.workerGeneration++;
      if (mode === 'capability') h.ds.managedTurnOrigin.capability = 'd'.repeat(64);
      return 'on_user';
    };
    expect(await h.run()).toMatchObject({ status: 409, value: { error: 'schedule_delegation_turn_changed' } });
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });
});

describe('auto-start-on-join first turn (join_ synthetic id)', () => {
  const JOIN_TURN_ID = 'join_9f2b1caa-0000-4000-8000-000000000000';
  function joinHarness() {
    const h = directHumanHarness();
    h.ds.managedTurnOrigin.turnId = h.body.originTurnId = JOIN_TURN_ID;
    // The registry entry handleBotAdded writes at session birth: the operator
    // who added the bot, with the mention-safe incomplete window marker.
    h.ds.session.replyTargets = {
      [JOIN_TURN_ID]: {
        senderOpenId: 'ou_user_target',
        participants: [{ openId: 'ou_user_target', isBot: false }],
        participantsIncomplete: true,
        updatedAt: '2026-10-19T00:00:00.000Z',
      },
    };
    return h;
  }

  it('resolves the operator who added the bot as the direct human creator', async () => {
    const h = joinHarness();
    expect(await h.run()).toMatchObject({ status: 201, value: { task: {
      owner: { kind: 'human', openId: 'ou_user_target', unionId: 'on_user' },
    } } });
    expect(h.scope.scheduler.addTask).toHaveBeenCalledOnce();
    expect(h.commitDelegatedTask).not.toHaveBeenCalled();
  });

  it('still fails closed when the join turn entry carries no human sender', async () => {
    const h = joinHarness();
    h.ds.session.replyTargets = { [JOIN_TURN_ID]: { updatedAt: '2026-10-19T00:00:00.000Z' } };
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_delegation_disabled' } });
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it.each(['bmx-recovery-123', 'schedule:a1b2c3d4:run'])('keeps other synthetic prefixes excluded: %s', async turnId => {
    const h = joinHarness();
    h.ds.session.replyTargets[turnId] = h.ds.session.replyTargets[JOIN_TURN_ID];
    h.ds.managedTurnOrigin.turnId = h.body.originTurnId = turnId;
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_delegation_disabled' } });
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });
});

// Exercise the production IPC cases as well as the production route. External
// side effects are stubbed; no live worker or daemon is started by this test.
it('creates after same-turn revoke/republication without reviving the busy hint', async () => {
  const source = ts.createSourceFile('worker-pool.ts', readFileSync('src/core/worker-pool.ts', 'utf8'), ts.ScriptTarget.Latest, true);
  const cases: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isCaseClause(node) && ts.isStringLiteral(node.expression)
      && ['managed_turn_origin', 'managed_turn_origin_revoked'].includes(node.expression.text)) {
      cases.push(node.getText(source));
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  expect(cases).toHaveLength(2);
  const ipcCode = ts.transpileModule(`switch (msg.type) { ${cases.join('\n')} }`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  const h = directHumanHarness();
  const worker = {};
  h.ds.worker = worker;
  h.ds.activeInteractiveTurn = { turnId: 'om_kickoff', caller: {
    senderType: 'user', requestLarkAppId: 'cli_target', requestUserOpenId: 'ou_user_target',
  } };
  const scope = { ds: h.ds, worker, workerGeneration: h.ds.workerGeneration, t: 'test', botCfg: {}, randomBytes,
    logger: { warn: vi.fn(), error: vi.fn() },
    currentGatewayCallerOpenId: (ds: any, turnId: string) => pickTurnReplyTarget(ds.session, turnId)?.senderOpenId,
    currentTurnProcessIdentities: () => undefined,
    noteTurnDispatchAttempt: vi.fn(), ensureAutomaticTaskContinuationLease: vi.fn(),
    noteManagedTurnPublication,
    sessionController: undefined,
  };
  const dispatch = new Function('scope', 'msg', `with (scope) { ${ipcCode} }`);
  dispatch(scope, { type: 'managed_turn_origin_revoked', sessionId: 'target-session',
    turnId: 'om_kickoff', capability: 'c'.repeat(64) });
  expect(h.ds.activeInteractiveTurn).toBeUndefined();
  expect((await h.run()).status).toBe(403);
  dispatch(scope, { type: 'managed_turn_origin', sessionId: 'target-session',
    turnId: 'om_kickoff', capability: 'd'.repeat(64) });
  h.body.originCapability = 'd'.repeat(64);
  expect(h.ds.managedTurnOrigin.callerOpenId).toBe('ou_user_target');
  expect(await h.run()).toMatchObject({ status: 201, value: { task: {
    owner: { kind: 'human', openId: 'ou_user_target', unionId: 'on_user' }, executionPosition: 'new-topic',
  } } });
  expect(h.ds.activeInteractiveTurn).toBeUndefined();
  expect(h.scope.scheduler.addTask).toHaveBeenCalledOnce();
});

// `--run-as` on the host-terminal route: the host admin names a person, but the
// person becomes the task's creator only after resolution in the executing
// bot's own app namespace AND a live canOperate admission. Identity fields in
// the request body are never trusted as-is.
describe('host-terminal --run-as identity', () => {
  function hostRunAsHarness(overrides: {
    runAs?: unknown;
    extraTask?: Record<string, unknown>;
    canOperate?: boolean;
    emailMap?: Map<string, string>;
    unionId?: string | null;
  } = {}) {
    const h = harness({ sessionId: '' });
    h.scope.findActiveBySessionId = () => undefined;
    h.scope.isTrustedHostIpcRequest = () => true;
    h.body.task.executionPosition = 'top-level';
    delete h.body.task.rootMessageId;
    if (overrides.runAs !== undefined) h.body.task.runAs = overrides.runAs;
    Object.assign(h.body.task, overrides.extraTask ?? {});
    h.scope.resolveAllowedUsersWithMap = vi.fn(async () => ({
      resolved: [], map: overrides.emailMap ?? new Map(), errored: false,
      entryStatus: new Map(), definitiveMisses: [],
    }));
    h.scope.resolveUnionIdFromOpenId = vi.fn(async () =>
      (overrides.unionId === undefined ? 'on_runner' : overrides.unionId));
    h.scope.canOperate = vi.fn(() => overrides.canOperate ?? true);
    return h;
  }

  function addTaskArg(h: ReturnType<typeof hostRunAsHarness>): Record<string, unknown> {
    expect(h.scope.scheduler.addTask).toHaveBeenCalledTimes(1);
    return h.scope.scheduler.addTask.mock.calls[0][0] as Record<string, unknown>;
  }

  it('stamps a verified ou_ identity after the canOperate admission and never persists runAs', async () => {
    const h = hostRunAsHarness({ runAs: 'ou_runner1' });
    expect(await h.run()).toMatchObject({ status: 201, value: { ok: true } });
    expect(h.scope.canOperate).toHaveBeenCalledWith('cli_target', 'oc_chat', 'ou_runner1', 'on_runner');
    const arg = addTaskArg(h);
    expect(arg).toMatchObject({
      owner: { kind: 'human', openId: 'ou_runner1', unionId: 'on_runner' }, creatorLarkAppId: 'cli_target',
    });
    expect(arg).not.toHaveProperty('runAs');
  });

  it('resolves an email to the bot-scoped open_id before admission', async () => {
    const h = hostRunAsHarness({
      runAs: 'runner@example.com',
      emailMap: new Map([['runner@example.com', 'ou_from_email']]),
    });
    expect(await h.run()).toMatchObject({ status: 201, value: { ok: true } });
    expect(h.scope.resolveAllowedUsersWithMap)
      .toHaveBeenCalledWith('cli_target', ['runner@example.com']);
    expect(h.scope.resolveUnionIdFromOpenId).toHaveBeenCalledWith('cli_target', 'ou_from_email');
    expect(addTaskArg(h)).toMatchObject({
      owner: { kind: 'human', openId: 'ou_from_email', unionId: 'on_runner' }, creatorLarkAppId: 'cli_target',
    });
  });

  it('refuses 403 when the named person cannot operate the bot', async () => {
    const h = hostRunAsHarness({ runAs: 'ou_runner1', canOperate: false });
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_run_as_not_allowed' } });
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it('refuses 403 when the email does not resolve for this app', async () => {
    const h = hostRunAsHarness({ runAs: 'ghost@example.com', emailMap: new Map() });
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_run_as_unresolved' } });
    expect(h.scope.resolveUnionIdFromOpenId).not.toHaveBeenCalled();
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it('refuses 403 when the open_id does not resolve to a union_id (foreign app / missing scope)', async () => {
    const h = hostRunAsHarness({ runAs: 'ou_runner1', unionId: null });
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_run_as_unresolved' } });
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it.each([
    ['bare word', 'badid'],
    ['ou_ prefix only', 'ou_'],
    ['whitespace inside', 'ou_has space'],
    ['not an email', 'notanemail'],
    ['non-string number', 123],
    ['empty string', ''],
  ])('rejects a malformed --run-as value with 400 (%s)', async (_label, runAs) => {
    const h = hostRunAsHarness({ runAs: runAs as unknown });
    expect(await h.run()).toMatchObject({ status: 400, value: { error: 'schedule_run_as_invalid' } });
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it('strips body-supplied ownerOpenId/ownerUnionId when no --run-as is given (ownerless host task)', async () => {
    const h = hostRunAsHarness({ extraTask: { ownerOpenId: 'ou_evil', ownerUnionId: 'on_evil' } });
    expect(await h.run()).toMatchObject({ status: 201, value: { ok: true } });
    const arg = addTaskArg(h);
    expect(arg.owner).toEqual({ kind: 'ownerless' });
  });

  it('lets a verified --run-as override body-supplied owner fields and creator app', async () => {
    const h = hostRunAsHarness({
      runAs: 'ou_runner1',
      extraTask: {
        ownerOpenId: 'ou_evil', ownerUnionId: 'on_evil',
        creatorLarkAppId: 'cli_OTHER', creatorChatId: 'oc_other',
      },
    });
    expect(await h.run()).toMatchObject({ status: 201, value: { ok: true } });
    expect(addTaskArg(h)).toMatchObject({
      owner: { kind: 'human', openId: 'ou_runner1', unionId: 'on_runner' }, creatorLarkAppId: 'cli_target',
    });
  });
});

/** A direct human who is NOT a bot administrator, on a bot that lets talkers
 *  create their own tasks (scheduleCreateByTalkers). Same group turn as
 *  directHumanHarness, shaped to the talker boundary (top level, own chat). */
function talkerHarness() {
  const h = directHumanHarness();
  h.scope.getDashboardAdminOpenIds = () => [];
  h.scope.getBot = () => ({ config: { scheduleCreateByTalkers: true } });
  h.body.task.executionPosition = 'top-level';
  return h;
}

const TALKER_TURN = { directTurn: { turnId: 'om_kickoff', maxTasksPerTurn: 1, maxLiveTasksPerOwner: 5 },
  creatingTurn: { sessionId: 'target-session', turnId: 'om_kickoff' } };

const talkerRecord = (controlOpenId: string, state = 'active', shape: { ownerAccess?: string; kind?: string } = { ownerAccess: 'talk' }) =>
  ({ kind: shape.kind ?? 'direct', state, controlOpenId, task: { ownerAccess: shape.ownerAccess } });

describe('talker schedule creation (scheduleCreateByTalkers)', () => {
  it('lets a talk-only human create a task owned by themselves, one per turn, marked ownerAccess=talk', async () => {
    const h = talkerHarness();
    expect(await h.run()).toMatchObject({ status: 201, value: { task: {
      owner: { kind: 'human', openId: 'ou_user_target', unionId: 'on_user' },
      ownerAccess: 'talk', chatId: 'oc_chat', executionPosition: 'top-level', larkAppId: 'cli_target',
    } } });
    expect(h.scope.scheduler.addTask).toHaveBeenCalledWith(expect.objectContaining({ ownerAccess: 'talk' }), TALKER_TURN);
    expect(h.commitDelegatedTask).not.toHaveBeenCalled();
    // Talk access is re-evaluated for this exact chat and sender, not assumed from the turn.
    expect(h.scope.evaluateTalk).toHaveBeenCalledWith('cli_target', 'oc_chat', 'ou_user_target', undefined, 'on_user', 'group');
  });

  it('does not attach default personal authorization to a talk-only task', async () => {
    const h = talkerHarness();
    h.scope.getBot = () => ({ config: { scheduleCreateByTalkers: true, triggerUserAuth: {
      enabled: true, tools: ['bytedcli'], capabilities: ['bytecloud'], bytecloudExecution: 'read-machine-write-actor',
    } } });
    // An open bot's operate gate admits this creator, but that must not turn a
    // talk-only task into a persistent-scope task its fire admission rejects.
    h.scope.canOperate = () => true;
    expect(await h.run()).toMatchObject({ status: 201, value: { task: { ownerAccess: 'talk' } } });
    expect(h.scope.scheduler.addTask).toHaveBeenCalledWith(expect.anything(), TALKER_TURN);
  });

  it('admits a human whose only talk source is platform team membership', async () => {
    const h = talkerHarness();
    h.scope.evaluateTalk = vi.fn((_app: string, _chat: string, _open: string, senderUnion: string | undefined, memberUnion: string | undefined) => ({
      allowed: senderUnion === undefined && memberUnion === 'on_user',
      reason: memberUnion === 'on_user' ? 'teamMember' : 'none',
    }));
    expect(await h.run()).toMatchObject({ status: 201, value: { task: { ownerAccess: 'talk' } } });
  });

  it('keeps an administrator on the ordinary path (no talker marker, default per-turn limit)', async () => {
    const h = talkerHarness();
    h.scope.getDashboardAdminOpenIds = () => ['ou_user_target'];
    expect(await h.run()).toMatchObject({ status: 201 });
    expect(h.scope.scheduler.addTask).toHaveBeenCalledWith(
      expect.not.objectContaining({ ownerAccess: 'talk' }), DIRECT_TURN);
  });

  it.each([
    ['switch absent', {}],
    ['switch explicitly off', { scheduleCreateByTalkers: false }],
    ['switch as a truthy non-boolean', { scheduleCreateByTalkers: 'yes' }],
  ])('refuses a non-administrator with the historical code when the %s', async (_label, config) => {
    const h = talkerHarness();
    h.scope.getBot = () => ({ config });
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_delegation_operator_denied' } });
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it('recovers a group creator from the authenticated turn message without Contact access', async () => {
    const h = talkerHarness();
    h.ds.session.turnReplyContexts = { om_kickoff: { sourceMessageId: 'om_kickoff' } };
    h.scope.resolveMessageSenderUnionId = vi.fn(async () => 'on_sender');
    h.scope.resolveUnionIdFromOpenId = vi.fn(async () => null);
    expect(await h.run()).toMatchObject({ status: 201, value: { task: {
      owner: { kind: 'human', openId: 'ou_user_target', unionId: 'on_sender' },
      creatorChatId: 'oc_chat', creatorLarkAppId: 'cli_target', ownerAccess: 'talk',
    } } });
    expect(h.scope.resolveMessageSenderUnionId).toHaveBeenCalledWith('cli_target', 'om_kickoff');
    expect(h.scope.resolveUnionIdFromOpenId).not.toHaveBeenCalled();
  });

  it('does not commit a group task if the creator binding conflicts during the membership wait', async () => {
    const h = talkerHarness();
    h.scope.listChatMemberOpenIds = async () => {
      h.scope.personOf = () => ({ appId: 'cli_target', unionId: 'on_other' });
      return ['ou_user_target'];
    };
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_talker_identity_unresolved' } });
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it('refuses when the talker has no resolvable union_id', async () => {
    const h = talkerHarness();
    h.scope.resolveUnionIdFromOpenId = async () => null;
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_talker_identity_unresolved' } });
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it.each([
    ['new-topic position', { executionPosition: 'new-topic' }],
    ['another chat', { chatId: 'oc_elsewhere' }],
    ['multi-chat targets', { chatIds: ['oc_chat', 'oc_other'] }],
    ['local delivery', { deliver: 'local' }],
    ['follow-active', { followActive: true }],
    ['a topic title', { topicTitle: 'mine' }],
    ['until-done', { untilDone: { deadline: '2099-01-01T00:00:00Z' } }],
    ['notify', { notify: ['failing'] }],
    ['private result recipients', { resultDelivery: { users: ['ou_other'], chats: [] } }],
    ['extra result chats', { resultDelivery: { users: [], chats: ['oc_other'] } }],
  ])('refuses a talker task that widens the scope: %s', async (_label, patch) => {
    const h = talkerHarness();
    Object.assign(h.body.task, patch);
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_talker_scope_invalid' } });
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it('binds a topic task to the current topic only', async () => {
    const other = talkerHarness();
    other.body.task.executionPosition = 'topic';
    other.body.task.rootMessageId = 'om_other_topic';
    expect(await other.run()).toMatchObject({ status: 403, value: { error: 'schedule_talker_root_mismatch' } });
    expect(other.scope.scheduler.addTask).not.toHaveBeenCalled();

    const current = talkerHarness();
    current.body.task.executionPosition = 'topic';
    current.body.task.rootMessageId = 'om_root';
    expect(await current.run()).toMatchObject({ status: 201, value: { task: {
      ownerAccess: 'talk', executionPosition: 'topic', rootMessageId: 'om_root',
    } } });
  });

  it('refuses a root on a top-level task with 400', async () => {
    const h = talkerHarness();
    h.body.task.rootMessageId = 'om_root';
    expect(await h.run()).toMatchObject({ status: 400, value: { error: 'schedule_talker_root_forbidden' } });
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it('refuses a talker who can no longer talk here, even though the turn was admitted', async () => {
    const h = talkerHarness();
    h.scope.evaluateTalk = vi.fn(() => ({ allowed: false, reason: 'denied' }));
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_talker_operator_denied' } });
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it('refuses a talker who is not a member of the group', async () => {
    const h = talkerHarness();
    h.scope.listChatMemberOpenIds = vi.fn(async () => ['ou_someone_else']);
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_talker_operator_denied' } });
    expect(h.scope.listChatMemberOpenIds).toHaveBeenCalledWith('cli_target', 'oc_chat');
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it('uses the targeted 10000-member findCurrentChatUserMembers probe on creation instead of listChatMemberOpenIds (#5746)', async () => {
    const h = talkerHarness();
    const listMembers = vi.fn(async () => {
      throw new Error('listChatMemberOpenIds should not be called by creation gate');
    });
    const targetedProbe = vi.fn(async (_app: string, _chat: string, ids: readonly string[]) => new Set(ids));
    h.scope.listChatMemberOpenIds = listMembers;
    h.scope.findCurrentChatUserMembers = targetedProbe;
    expect(await h.run()).toMatchObject({ status: 201, value: { task: { ownerAccess: 'talk' } } });
    expect(targetedProbe).toHaveBeenCalledWith('cli_target', 'oc_chat', ['ou_user_target']);
    expect(listMembers).not.toHaveBeenCalled();

    const denied = talkerHarness();
    denied.scope.listChatMemberOpenIds = listMembers;
    denied.scope.findCurrentChatUserMembers = vi.fn(async () => new Set<string>());
    expect(await denied.run()).toMatchObject({ status: 403, value: { error: 'schedule_talker_operator_denied' } });
    expect(denied.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it('lets a p2p talker schedule into the private chat without a membership lookup', async () => {
    const h = talkerHarness();
    h.ds.chatType = 'p2p';
    h.scope.listChatMemberOpenIds = vi.fn(async () => []);
    expect(await h.run()).toMatchObject({ status: 201, value: { task: { ownerAccess: 'talk' } } });
    expect(h.scope.listChatMemberOpenIds).not.toHaveBeenCalled();
    expect(h.scope.evaluateTalk).toHaveBeenCalledWith('cli_target', 'oc_chat', 'ou_user_target', undefined, 'on_user', 'p2p');
  });

  it('counts only this person\'s live talker tasks against the per-person quota (default 5)', async () => {
    const h = talkerHarness();
    h.scope.scheduleAuthorityStore.listRecords = vi.fn(() => [
      talkerRecord('ou_user_target'), talkerRecord('ou_user_target'), talkerRecord('ou_user_target'),
      talkerRecord('ou_user_target', 'paused'),
      // None of these count: finished, revoked, someone else's, an administrator's, delegated.
      talkerRecord('ou_user_target', 'completed'), talkerRecord('ou_user_target', 'revoked'),
      talkerRecord('ou_other'), talkerRecord('ou_user_target', 'active', {}),
      talkerRecord('ou_user_target', 'active', { ownerAccess: 'talk', kind: 'delegated' }),
    ]);
    expect(await h.run()).toMatchObject({ status: 201 });
    expect(h.scope.scheduleAuthorityStore.listRecords).toHaveBeenCalledWith('cli_target');

    const full = talkerHarness();
    full.scope.scheduleAuthorityStore.listRecords = () => [
      talkerRecord('ou_user_target'), talkerRecord('ou_user_target'), talkerRecord('ou_user_target'),
      talkerRecord('ou_user_target'), talkerRecord('ou_user_target', 'paused'),
    ];
    expect(await full.run()).toMatchObject({ status: 403, value: { error: 'schedule_talker_task_limit' } });
    expect(full.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it('lets an identical replay reach the store after the first task filled the quota', async () => {
    const h = talkerHarness();
    h.scope.getBot = () => ({ config: { scheduleCreateByTalkers: true, scheduleTalkerMaxTasks: 1 } });
    const existing = talkerRecord('ou_user_target');
    h.scope.scheduler.addTask = vi.fn((value: unknown) => {
      h.scope.scheduleAuthorityStore.getRecord = () => existing;
      h.scope.scheduleAuthorityStore.listRecords = () => [existing];
      return value;
    });
    expect(await h.run()).toMatchObject({ status: 201 });
    expect(await h.run()).toMatchObject({ status: 201, value: { task: { id: 'a1b2c3d4' } } });
    expect(h.scope.scheduler.addTask).toHaveBeenCalledTimes(2);
  });

  it('honours a bot-level quota override', async () => {
    const h = talkerHarness();
    h.scope.getBot = () => ({ config: { scheduleCreateByTalkers: true, scheduleTalkerMaxTasks: 1 } });
    h.scope.scheduleAuthorityStore.listRecords = () => [talkerRecord('ou_user_target')];
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_talker_task_limit' } });
  });

  it('commits nothing when the switch is turned off during the identity lookups', async () => {
    const h = talkerHarness();
    h.scope.listChatMemberOpenIds = async () => {
      h.scope.getBot = () => ({ config: {} });
      return ['ou_user_target'];
    };
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_talker_create_disabled' } });
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it('commits nothing when talk access is revoked during the membership lookup', async () => {
    const h = talkerHarness();
    let allowed = true;
    h.scope.evaluateTalk = vi.fn(() => ({ allowed, reason: allowed ? 'chatGrant' : 'none' }));
    h.scope.listChatMemberOpenIds = async () => {
      allowed = false;
      return ['ou_user_target'];
    };
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_talker_operator_denied' } });
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it('maps the per-turn direct limit to 403 for a talker too', async () => {
    const h = talkerHarness();
    h.scope.scheduler.addTask = vi.fn(() => { throw new Error('schedule_direct_task_limit'); });
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_direct_task_limit' } });
  });

  it('maps the transactional per-owner limit to 403 when the fast path was stale', async () => {
    const h = talkerHarness();
    h.scope.scheduler.addTask = vi.fn(() => { throw new Error('schedule_talker_task_limit'); });
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_talker_task_limit' } });
  });

  it('does not admit a scheduled-turn or bot caller as a talker', async () => {
    const h = talkerHarness();
    h.ds.activeInteractiveTurn = { turnId: 'om_kickoff', caller: {
      senderType: 'user', source: 'schedule_creator', taskId: 'deadbeef',
      requestLarkAppId: 'cli_target', requestUserOpenId: 'ou_user_target', requestUserUnionId: 'on_user',
    } };
    h.scope.readGlobalConfig = () => ({ scheduleDelegation: {} });
    const result = await h.run();
    expect(result.status).toBe(403);
    expect(result.value.error).not.toMatch(/talker/);
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });
});

/** The turn the daemon opens to hand a card answer back: a trigger id and no
 *  inbound message. `clicker` is what the daemon recorded. */
function cardAnswerHarness(turnId: string, clicker: string | null = 'ou_user_target',
  rootMessageId: string | undefined = 'om_root') {
  const h = harness();
  h.scope.readGlobalConfig = () => ({});
  h.ds.managedTurnOrigin.turnId = turnId;
  h.body.originTurnId = turnId;
  h.ds.activeInteractiveTurn = undefined;
  h.ds.session.replyTargets = {};
  if (clicker) rememberAskAnswerTurn(turnId, { larkAppId: 'cli_target', sessionId: 'target-session', openId: clicker, rootMessageId });
  return h;
}

describe('schedule creation from the turn that hands a card answer back', () => {
  const SCOPE = { status: 403, value: { error: 'schedule_ask_answer_scope_invalid' } };

  it('creates a task owned by the administrator who clicked, in the current topic', async () => {
    const h = cardAnswerHarness('trg_click_ok');
    h.scope.getBot = () => ({ config: { triggerUserAuth: { enabled: true, tools: ['bytedcli'],
      capabilities: ['bytecloud'], bytecloudExecution: 'read-machine-write-actor' } } });
    expect(await h.run()).toMatchObject({ status: 201, value: { task: {
      owner: { kind: 'human', openId: 'ou_user_target', unionId: 'on_user' },
      chatId: 'oc_chat', rootMessageId: 'om_root', executionPosition: 'topic',
    } } });
    expect(h.scope.scheduler.addTask.mock.calls[0][1]).toEqual({
      directTurn: { turnId: 'trg_click_ok', maxTasksPerTurn: SCHEDULE_DELEGATION_DEFAULT_MAX_TASKS_PER_TURN },
      creatingTurn: { sessionId: 'target-session', turnId: 'trg_click_ok' },
    });
    expect(h.commitDelegatedTask).not.toHaveBeenCalled();
  });

  it('refuses the same turn when the daemon recorded no click for it', async () => {
    const h = cardAnswerHarness('trg_no_click', null);
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_delegation_disabled' } });
    rememberAskAnswerTurn('trg_no_click', { larkAppId: 'cli_target', sessionId: 'other-session', openId: 'ou_user_target', rootMessageId: 'om_root' });
    expect((await h.run()).status).toBe(403);
    rememberAskAnswerTurn('trg_other_turn', { larkAppId: 'cli_target', sessionId: 'target-session', openId: 'ou_user_target', rootMessageId: 'om_root' });
    expect((await h.run()).status).toBe(403);
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it.each<[string, Record<string, unknown>]>([
    ['another topic', { rootMessageId: 'om_other_root' }],
    ['another chat', { chatId: 'oc_other' }],
    ['a new topic', { executionPosition: 'new-topic', rootMessageId: undefined }],
    ['the top level of a chat while in a topic', { executionPosition: 'top-level', rootMessageId: undefined }],
    ['following the active topic', { followActive: true }],
    ['local delivery', { deliver: 'local' }],
    ['extra recipients', { resultDelivery: { users: ['ou_recipient'], chats: [] } }],
    ['until-done', { untilDone: { retryMinutes: 30 } }],
  ])('refuses %s', async (_name, change) => {
    const h = cardAnswerHarness('trg_click_scope');
    Object.assign(h.body.task, change);
    const result = await h.run();
    expect(result.status).toBeGreaterThanOrEqual(400);
    if (!('resultDelivery' in change)) expect(result).toMatchObject(SCOPE);
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it('refuses a card root whose live chat differs from the session chat', async () => {
    const h = cardAnswerHarness('trg_click_foreign_root', 'ou_user_target', 'om_foreign_root');
    h.body.task.rootMessageId = 'om_foreign_root';
    expect(await h.run()).toMatchObject(SCOPE);
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it('fails closed when the card root chat cannot be resolved', async () => {
    const h = cardAnswerHarness('trg_click_root_unknown');
    h.scope.getMessageChatId = vi.fn(async () => null);
    expect(await h.run()).toMatchObject(SCOPE);
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it('refuses extra recipients for a top-level card even when the position matches', async () => {
    const h = cardAnswerHarness('trg_click_recipients_top', 'ou_user_target', undefined);
    Object.assign(h.body.task, {
      executionPosition: 'top-level', rootMessageId: undefined,
      resultDelivery: { users: ['ou_recipient'], chats: [] },
    });
    expect(await h.run()).toMatchObject(SCOPE);
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it.each([false, true])('follows the card, not the topic that spoke last, in a shared chat session (talker=%s)', async talker => {
    const make = (cardRoot: string | undefined) => {
      const h = cardAnswerHarness('trg_click_shared', null);
      h.ds.scope = h.ds.session.scope = 'chat';
      h.ds.session.replyTargets = { trg_click_shared: { rootMessageId: 'om_topicB' } };
      rememberAskAnswerTurn('trg_click_shared', { larkAppId: 'cli_target', sessionId: 'target-session',
        openId: 'ou_user_target', rootMessageId: cardRoot });
      if (talker) {
        h.scope.getDashboardAdminOpenIds = () => [];
        h.scope.getBot = () => ({ config: { scheduleCreateByTalkers: true } });
      }
      return h;
    };
    const inCardTopic = make('om_topicA');
    inCardTopic.body.task.rootMessageId = 'om_topicA';
    expect(await inCardTopic.run()).toMatchObject({ status: 201, value: { task: {
      rootMessageId: 'om_topicA', creatorRootMessageId: 'om_topicA' } } });
    const elsewhere = make('om_topicA');
    elsewhere.body.task.rootMessageId = 'om_topicB';
    expect(await elsewhere.run()).toMatchObject({ ...SCOPE, value: { ...SCOPE.value, cardRootMessageId: 'om_topicA' } });
    const topLevelCard = make(undefined);
    topLevelCard.body.task.rootMessageId = 'om_topicB';
    expect(await topLevelCard.run()).toMatchObject(SCOPE);
    Object.assign(topLevelCard.body.task, { executionPosition: 'top-level', rootMessageId: undefined });
    expect((await topLevelCard.run()).status).toBe(201);
  });

  // 源码结构护栏(K4)：explicitAskContinuation 在 daemon.ts 里就地组装，没有可导入的入口；
  // 点击记录少接一段，上面的行为用例照样绿，线上却一律拒绝。只核两处接线在不在。
  it('is wired from the click to the recovery turn in the daemon', () => {
    const wiring = source.statements.find(node => ts.isVariableStatement(node)
      && node.getText(source).startsWith('const explicitAskContinuation'))!.getText(source);
    expect(wiring).toContain('cardClickFor: askCardClickFor');
    expect(wiring).toMatch(/dispatch: async \(receipt, key, cardClick\)[\s\S]*cardClick \? \{ cardClick \} : undefined/);
  });

  it('keeps the administrator, group-member and talker rules for the clicker', async () => {
    const outsider = cardAnswerHarness('trg_click_outsider', 'ou_not_admin');
    expect(await outsider.run()).toMatchObject({ status: 403, value: { error: 'schedule_delegation_operator_denied' } });
    expect(outsider.scope.scheduler.addTask).not.toHaveBeenCalled();

    const left = cardAnswerHarness('trg_click_left');
    left.scope.listChatMemberOpenIds = async () => [];
    expect(await left.run()).toMatchObject({ status: 403, value: { error: 'schedule_delegation_operator_denied' } });

    const talker = cardAnswerHarness('trg_click_talker');
    talker.scope.getDashboardAdminOpenIds = () => [];
    talker.scope.getBot = () => ({ config: { scheduleCreateByTalkers: true } });
    expect(await talker.run()).toMatchObject({ status: 201, value: { task: { ownerAccess: 'talk' } } });
  });

  it('ignores a recorded click when the turn was opened by a message', async () => {
    const h = cardAnswerHarness('trg_click_bot');
    h.ds.activeInteractiveTurn = { turnId: 'trg_click_bot', caller: {
      senderType: 'bot', requestLarkAppId: 'cli_target', requestUserOpenId: 'ou_peer_bot' } };
    expect((await h.run()).status).toBe(403);
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });

  it('stops working once that turn is no longer the live one', async () => {
    const h = cardAnswerHarness('trg_click_stale');
    h.ds.managedTurnOrigin.turnId = 'trg_next_turn';
    expect((await h.run()).status).toBe(403);
    expect(h.scope.scheduler.addTask).not.toHaveBeenCalled();
  });
});
