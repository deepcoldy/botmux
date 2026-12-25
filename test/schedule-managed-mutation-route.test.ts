import { assertScheduleBotGrantActive } from '../src/core/schedule-bot-grant.js';
import { authorizeScheduleSelfManage as realAuthorizeSelfManage } from '../src/core/schedule-delegated-runtime.js';
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { authorizeSessionScopedIpc } from '../src/core/daemon-ipc-session-auth.js';
import { dispatchCallerFromReply } from '../src/core/dispatch-user-delegation.js';
import { pickTurnReplyTarget, registryTurnMayAuthenticateHuman } from '../src/core/reply-target.js';
import { parseScheduledTurnId } from '../src/core/scheduled-turn-provenance.js';
import { isUntilDoneClosed, UNTIL_DONE_NOTE_MAX_CHARS } from '../src/services/schedule-until-done.js';
import { readManagedScheduleUpdate } from '../src/core/schedule-managed-update.js';
import { authorizeTalkerScheduleRun, effectiveTalkerSchedulePolicy, isTalkerScheduledTask, originalTalkerGroupTurn, talkerAuthorityIdentityIntact, talkerSchedulePolicy } from '../src/core/schedule-talker.js';
import { isSchedulePrivateDelivery } from '../src/core/schedule-result-targets.js';
import { scheduledTaskExecutionChatMatches } from '../src/core/schedule-execution-target.js';

// A real directory: capabilityScheduleWorkingDir realpaths both sides.
const REPO = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-sched-repo-')));

const source = ts.createSourceFile('daemon.ts', readFileSync('src/daemon.ts', 'utf8'), ts.ScriptTarget.Latest, true);
const route = source.statements.find(node => ts.isExpressionStatement(node)
  && ts.isCallExpression(node.expression)
  && node.expression.expression.getText(source) === 'ipcRoute'
  && node.expression.arguments[1]?.getText(source) === 'SCHEDULE_MANAGED_MUTATE_ROUTE') as ts.ExpressionStatement;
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

function harness(action = 'pause', turnId = 'om_human', id = 'a1b2c3d4') {
  const ds: any = {
    larkAppId: 'cli_target', chatId: 'oc_chat', chatType: 'group',
    session: { sessionId: 's1' }, workerGeneration: 7, workingDir: REPO,
    managedTurnOrigin: { capability: 'c'.repeat(64), turnId },
    activeInteractiveTurn: { turnId, caller: {
      senderType: 'user', requestLarkAppId: 'cli_target', requestUserOpenId: 'ou_admin',
    } },
  };
  const scheduler = {
    updateTask: vi.fn(() => ({ ok: true })), removeTask: vi.fn(() => true),
    disableTask: vi.fn(() => true), enableTask: vi.fn(() => true), runTaskNow: vi.fn(() => true),
    completeTask: vi.fn((): { ok: boolean; replay?: boolean; error?: string } => ({ ok: true })),
  };
  const record: any = { kind: 'delegated', state: 'active', selfManage: false,
    task: { id: 'a1b2c3d4', chatId: 'oc_chat', workingDir: REPO } };
  const authorizeScheduleSelfManage = vi.fn(async () => undefined);
  const scope: any = {
    readJsonBody: async () => ({ sessionId: 's1', originCapability: 'c'.repeat(64),
      originTurnId: turnId, action, id, prompt: 'changed' }),
    findActiveBySessionId: () => ds, authorizeSessionScopedIpc,
    realpathSync,
    validateRoleLibraryPath: vi.fn((): { ok: boolean; resolvedPath?: string } => ({ ok: false })),
    pickTurnReplyTarget, dispatchCallerFromReply, registryTurnMayAuthenticateHuman,
    isTrustedHostIpcRequest: () => false,
    getDashboardAdminOpenIds: () => ['ou_admin'],
    // Talker policy inputs (core/schedule-talker): off unless a test enables it.
    isTalkerScheduledTask, originalTalkerGroupTurn, talkerSchedulePolicy, isSchedulePrivateDelivery,
    getBot: () => ({ config: {} }),
    parseScheduledTurnId,
    scheduledTaskExecutionChatMatches,
    isUntilDoneClosed,
    UNTIL_DONE_NOTE_MAX_CHARS,
    authorizeScheduleSelfManage, assertScheduleBotGrantActive,
    readGlobalConfig: () => ({ scheduleDelegation: { selfManageEnabled: true } }),
    resolveUnionIdFromOpenId: async () => 'on_admin',
    resolveTargetAppOpenId: async () => ({ status: 'resolved', openId: 'ou_admin' }),
    listChatMemberOpenIds: async () => ['ou_admin'],
    scheduleAuthorityStore: { getRecord: () => record },
    scheduler,
    readManagedScheduleUpdate,
    // The compound commit itself runs against real stores in
    // schedule-managed-update.test.ts; here it only records the call.
    applyManagedScheduleUpdate: vi.fn((taskId: string, _appId: string, updates: Record<string, unknown>) => {
      const result = scheduler.updateTask(taskId, updates) as { ok: boolean; error?: string };
      return result.ok
        ? { ok: true, task: { schedule: String(updates.schedule ?? '0 9 * * *'), nextRunAt: null, enabled: true } }
        : { ok: false, error: result.error ?? 'not_found_or_denied' };
    }),
    jsonRes: (_res: unknown, status: number, value: unknown) => ({ status, value }),
  };
  // Personal-assistant ownership of a chat: nobody owns one unless a test says so.
  scope.isAssistantOwnerOfChat = vi.fn((_app: string, _chat: string, _type: string, _openId?: string): boolean => false);
  scope.talkerSchedulePolicyFor = (appId: string, target: { chatId: string; chatType: string; openId?: string }) =>
    effectiveTalkerSchedulePolicy(talkerSchedulePolicy(scope.getBot(appId).config),
      scope.isAssistantOwnerOfChat(appId, target.chatId, target.chatType, target.openId));
  // Live talk/membership admission used by the talker management gate. Default
  // to an allowed, present creator; individual tests override these to revoke.
  scope.evaluateTalk = vi.fn(() => ({ allowed: true }));
  scope.authorizeTalkerScheduleRun = authorizeTalkerScheduleRun;
  scope.talkerAuthorityIdentityIntact = talkerAuthorityIdentityIntact;
  scope.talkerScheduleRuntimeDeps = (appId: string, target: { chatId: string; chatType: 'group' | 'p2p'; openId?: string }) => ({
    appId, knownPerson: () => undefined,
    policy: () => scope.talkerSchedulePolicyFor(appId, target),
    canTalk: (chatId: string, openId: string, unionId: string, chatType: 'group' | 'p2p') =>
      scope.evaluateTalk(appId, chatId, openId, undefined, unionId, chatType).allowed,
    resolveTargetOpenId: async (unionId: string) => {
      const resolved = await scope.resolveTargetAppOpenId(appId, unionId);
      return resolved.status === 'resolved' ? resolved.openId : undefined;
    },
    isChatMember: async (chatId: string, openId: string) => (await scope.listChatMemberOpenIds(appId, chatId)).includes(openId),
  });
  const run = new Function('scope', `with (scope) { ${code}; return handler; }`)(scope);
  return { ds, record, scheduler, authorizeScheduleSelfManage, scope, run: () => run({}, {}) };
}

function configureProviderActor(
  h: ReturnType<typeof harness>,
  action: 'update' | 'remove' | 'pause' | 'resume' | 'run' = 'remove',
): void {
  h.ds.activeInteractiveTurn.caller.senderType = 'bot';
  h.record.kind = 'direct';
  h.record.controlOpenId = 'ou_admin';
  h.record.controlUnionId = 'on_admin';
  h.record.task.enabled = true;
  h.scope.isTrustedHostIpcRequest = () => true;
  h.scope.readJsonBody = async () => ({
    sessionId: 's1',
    originCapability: 'c'.repeat(64),
    originTurnId: 'om_human',
    action,
    id: 'a1b2c3d4',
    prompt: 'changed',
    remoteRunnerSessionTool: true,
    remoteRunnerControllerOpenId: 'ou_admin',
  });
}

describe('managed schedule mutation route', () => {
  it.each(['done', 'pause', 'remove'] as const)('allows %s self for group and all personal placements', async action => {
    const turnId = 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc';
    for (const position of ['group', 'top-level', 'task', 'new-topic'] as const) {
      const h = harness(action, turnId, 'self');
      h.ds.activeInteractiveTurn.caller.senderType = 'bot';
      Object.assign(h.record, { kind: 'direct', controlOpenId: 'ou_admin', controlUnionId: 'on_admin', runScopes: [] });
      h.record.task = { id: 'a1b2c3d4', larkAppId: 'cli_target', workingDir: REPO,
        chatId: position === 'group' ? 'oc_chat' : 'schedule-private', enabled: true,
        executionPosition: position === 'group' ? 'top-level' : position,
        ...(position !== 'group' ? { resultDelivery: { users: ['ou_recipient'], chats: [] } } : {}),
        ownerOpenId: 'ou_admin', ownerUnionId: 'on_admin', untilDone: { status: 'open', attempts: 1 } };
      h.ds.chatId = position === 'group' ? 'oc_chat' : position === 'new-topic'
        ? 'schedule-private:a1b2c3d4:12345678-1234-1234-1234-123456789abc' : 'schedule-private:a1b2c3d4';
      h.ds.session.chatId = h.ds.chatId;
      h.ds.chatType = position === 'group' ? 'group' : 'p2p';
      h.scope.authorizeScheduleSelfManage = realAuthorizeSelfManage;
      h.scope.listChatMemberOpenIds = vi.fn(async (_app: string, chat: string) => chat === 'oc_chat' ? ['ou_admin'] : []);
      expect((await h.run()).status).toBe(200);
      if (position !== 'group') expect(h.scope.listChatMemberOpenIds).not.toHaveBeenCalled();
    }
  });

  it('refuses self-management if the live turn changes during controller lookup', async () => {
    const turnId = 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc';
    const h = harness('done', turnId, 'self');
    h.ds.activeInteractiveTurn.caller.senderType = 'bot';
    Object.assign(h.record, { kind: 'direct', controlOpenId: 'ou_admin', controlUnionId: 'on_admin' });
    Object.assign(h.record.task, { chatId: 'schedule-private', executionPosition: 'task',
      resultDelivery: { users: ['ou_recipient'], chats: [] } });
    h.ds.chatId = 'schedule-private:a1b2c3d4';
    h.scope.authorizeScheduleSelfManage = realAuthorizeSelfManage;
    h.scope.resolveTargetAppOpenId = async () => {
      h.ds.managedTurnOrigin.turnId = 'om_next';
      return { status: 'resolved', openId: 'ou_admin' };
    };
    expect(await h.run()).toMatchObject({ status: 409, value: { error: 'schedule_mutation_turn_changed' } });
    expect(h.scheduler.completeTask).not.toHaveBeenCalled();
  });

  it('refuses self-management if the administrator is revoked during controller lookup', async () => {
    const turnId = 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc';
    const h = harness('done', turnId, 'self');
    let admins = ['ou_admin'];
    h.scope.getDashboardAdminOpenIds = () => [...admins];
    h.ds.activeInteractiveTurn.caller.senderType = 'bot';
    Object.assign(h.record, { kind: 'direct', controlOpenId: 'ou_admin', controlUnionId: 'on_admin' });
    Object.assign(h.record.task, { chatId: 'schedule-private', executionPosition: 'task',
      resultDelivery: { users: ['ou_recipient'], chats: [] } });
    h.ds.chatId = 'schedule-private:a1b2c3d4';
    h.scope.authorizeScheduleSelfManage = realAuthorizeSelfManage;
    h.scope.resolveTargetAppOpenId = async () => {
      admins = [];
      return { status: 'resolved', openId: 'ou_admin' };
    };
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_self_manage_denied' } });
    expect(h.scheduler.completeTask).not.toHaveBeenCalled();
  });

  it.each(['pause', 'remove'])('lets the owning bot %s its policy task in the original topic after a report', async action => {
    const h = harness(action, 'report:1');
    h.ds.activeInteractiveTurn.caller.senderType = 'bot';
    h.ds.scope = 'thread';
    h.ds.session.rootMessageId = 'om_topic';
    Object.assign(h.record, { selfManage: true, state: 'paused', controlOpenId: 'ou_admin',
      controlUnionId: 'on_admin', runScopes: [], grantId: 'bot-policy:cli_controller:team:delivery:cli_target' });
    Object.assign(h.record.task, { larkAppId: 'cli_target', rootMessageId: 'om_topic' });
    h.scope.authorizeScheduleSelfManage = realAuthorizeSelfManage;
    h.scope.readGlobalConfig = () => ({ scheduleDelegation: { createEnabled: true, selfManageEnabled: true,
      botGrants: [{ id: 'team', sourceAppId: 'cli_controller', targetAppIds: ['cli_target'],
        chatIds: ['oc_chat'], controllerUnionId: 'on_admin' }] } });
    expect((await h.run()).status).toBe(200);
    h.ds.session.rootMessageId = 'om_other';
    expect((await h.run()).status).toBe(403);
    h.ds.scope = 'thread';
    h.ds.session.rootMessageId = 'om_topic';
    h.scope.readGlobalConfig = () => ({ scheduleDelegation: { createEnabled: true, selfManageEnabled: true } });
    expect((await h.run()).status).toBe(403);
  });
  // Topic cleanup is the bot service authority's. A person in the same topic
  // keeps the ordinary rules: a non-administrator is refused, an administrator
  // still manages the task through the current-human path.
  function botPolicyTaskInTopic(action: string, turnId: string) {
    const h = harness(action, turnId);
    h.ds.scope = 'thread';
    h.ds.session.rootMessageId = 'om_topic';
    Object.assign(h.record, { selfManage: true, controlOpenId: 'ou_admin',
      controlUnionId: 'on_admin', runScopes: [], grantId: 'bot-policy:cli_controller:team:delivery:cli_target' });
    Object.assign(h.record.task, { larkAppId: 'cli_target', rootMessageId: 'om_topic' });
    h.scope.authorizeScheduleSelfManage = realAuthorizeSelfManage;
    h.scope.readGlobalConfig = () => ({ scheduleDelegation: { createEnabled: true, selfManageEnabled: true,
      botGrants: [{ id: 'team', sourceAppId: 'cli_controller', targetAppIds: ['cli_target'],
        chatIds: ['oc_chat'], controllerUnionId: 'on_admin' }] } });
    return h;
  }
  it.each(['pause', 'remove'])('refuses a non-administrator in the original topic who asks to %s a bot policy task', async action => {
    const h = botPolicyTaskInTopic(action, 'om_member');
    h.ds.activeInteractiveTurn.caller.requestUserOpenId = 'ou_member';
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_mutation_operator_denied' } });
    expect(h.scheduler.removeTask).not.toHaveBeenCalled();
    expect(h.scheduler.disableTask).not.toHaveBeenCalled();
  });
  // The topic is the one this turn runs in, computed as the delegated-add route
  // computed it when it stored the task. In a chat-scope session the session
  // anchor is only its first message, so it must not stand in for the topic.
  it('in a chat-scope session, cleans up only the task of the thread the bot turn runs in', async () => {
    const h = botPolicyTaskInTopic('remove', 'report:1');
    h.ds.activeInteractiveTurn.caller.senderType = 'bot';
    Object.assign(h.ds, { scope: 'chat' });
    h.ds.session = { sessionId: 's1', rootMessageId: 'om_first',
      replyTargets: { 'report:1': { rootMessageId: 'om_thread2', updatedAt: '2026-10-29T00:00:00.000Z' } } };
    h.record.task.rootMessageId = 'om_first';
    expect((await h.run()).status).toBe(403);
    expect(h.scheduler.removeTask).not.toHaveBeenCalled();
    h.record.task.rootMessageId = 'om_thread2';
    expect((await h.run()).status).toBe(200);
    expect(h.scheduler.removeTask).toHaveBeenCalledOnce();
  });
  it('refuses topic cleanup when the grant is revoked while the controller is being checked', async () => {
    const h = botPolicyTaskInTopic('remove', 'report:1');
    h.ds.activeInteractiveTurn.caller.senderType = 'bot';
    h.scope.resolveTargetAppOpenId = async () => {
      h.scope.readGlobalConfig = () => ({ scheduleDelegation: { createEnabled: true, selfManageEnabled: true } });
      return { status: 'resolved', openId: 'ou_admin' };
    };
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_self_manage_denied' } });
    expect(h.scheduler.removeTask).not.toHaveBeenCalled();
  });
  it('refuses topic cleanup from a bot turn the receiving bot did not observe itself', async () => {
    const h = botPolicyTaskInTopic('remove', 'report:1');
    h.ds.activeInteractiveTurn.caller = { senderType: 'bot', requestLarkAppId: 'cli_controller' };
    expect((await h.run()).status).toBe(403);
    h.ds.activeInteractiveTurn.caller.requestLarkAppId = 'cli_target';
    expect((await h.run()).status).toBe(200);
    expect(h.scheduler.removeTask).toHaveBeenCalledOnce();
  });
  it.each(['pause', 'remove'])('still lets an administrator in the original topic %s a bot policy task', async action => {
    const h = botPolicyTaskInTopic(action, 'om_admin_turn');
    expect((await h.run()).status).toBe(200);
    expect(action === 'pause' ? h.scheduler.disableTask : h.scheduler.removeTask).toHaveBeenCalledWith('a1b2c3d4');
  });
  it('rejects topic cleanup when its managed turn changes during authorization', async () => {
    const h = harness('remove', 'report:1');
    h.ds.activeInteractiveTurn.caller.senderType = 'bot';
    h.ds.scope = 'thread';
    h.ds.session.rootMessageId = 'om_topic';
    Object.assign(h.record, { selfManage: true, grantId: 'bot-policy:cli_controller:team:delivery:cli_target' });
    h.record.task.rootMessageId = 'om_topic';
    h.scope.authorizeScheduleSelfManage = async () => { h.ds.workerGeneration++; };
    expect(await h.run()).toMatchObject({ status: 409, value: { error: 'schedule_mutation_turn_changed' } });
    expect(h.scheduler.removeTask).not.toHaveBeenCalled();
  });
  it.each(['update', 'resume', 'run'])('does not turn a bot policy cleanup grant into %s authority', async action => {
    const h = harness(action, 'report:1');
    h.ds.activeInteractiveTurn.caller.senderType = 'bot';
    h.ds.scope = 'thread';
    h.ds.session.rootMessageId = 'om_topic';
    Object.assign(h.record, { selfManage: true, grantId: 'bot-policy:cli_controller:team:delivery:cli_target' });
    h.record.task.rootMessageId = 'om_topic';
    expect((await h.run()).status).toBe(403);
  });

  it('refuses a capability-only update of a task pinned outside the caller\'s reach', async () => {
    const h = harness('update');
    h.record.kind = 'direct';
    h.record.task.workingDir = '/Users/ksher';
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_working_dir_forbidden' } });
    expect(h.scheduler.updateTask).not.toHaveBeenCalled();
  });

  it('allows a capability-only update of a task in the caller\'s own role library', async () => {
    const h = harness('update');
    h.record.kind = 'direct';
    h.record.task.workingDir = '/roles/cli_target/shared/pm';
    h.scope.validateRoleLibraryPath = vi.fn(() => ({ ok: true, resolvedPath: '/roles/cli_target/shared/pm' }));
    expect(await h.run()).toMatchObject({ status: 200, value: { ok: true } });
    expect(h.scope.validateRoleLibraryPath).toHaveBeenCalledWith('/roles/cli_target/shared/pm', undefined, 'cli_target');
    expect(h.scheduler.updateTask).toHaveBeenCalledOnce();
  });

  it.each(['remove', 'pause', 'resume', 'run'] as const)(
    'refuses a capability-only %s of a task in another chat', async action => {
      const h = harness(action);
      h.record.kind = 'direct';
      h.record.task.enabled = true;
      h.record.task.chatId = 'oc_other';
      expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_mutation_scope_forbidden' } });
      const method = { remove: 'removeTask', pause: 'disableTask', resume: 'enableTask', run: 'runTaskNow' }[action];
      expect(h.scheduler[method]).not.toHaveBeenCalled();
    },
  );

  it.each(['remove', 'pause', 'resume', 'run'] as const)(
    'refuses a capability-only %s of a task pinned outside the caller\'s reach', async action => {
      const h = harness(action);
      h.record.kind = 'direct';
      h.record.task.enabled = true;
      h.record.task.workingDir = '/Users/ksher';
      expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_working_dir_forbidden' } });
    },
  );

  it('still lets the host run a task in another chat', async () => {
    const h = harness('run');
    h.record.kind = 'direct';
    h.record.task.enabled = true;
    h.record.task.chatId = 'oc_other';
    h.scope.isTrustedHostIpcRequest = () => true;
    expect(await h.run()).toMatchObject({ status: 200, value: { ok: true } });
  });

  it('still lets the host update a task pinned anywhere', async () => {
    const h = harness('update');
    h.record.kind = 'direct';
    h.record.task.workingDir = '/Users/ksher';
    h.scope.isTrustedHostIpcRequest = () => true;
    expect(await h.run()).toMatchObject({ status: 200, value: { ok: true } });
  });

  it('runs the fixed protected task for a current same-app human administrator without a union lookup', async () => {
    const h = harness('run');
    h.record.kind = 'direct';
    h.record.controlUnionId = undefined;
    h.record.task.enabled = true;
    h.record.task.preconditionRef = 'host-protected';
    const resolveUnionId = vi.fn(async () => { throw new Error('union lookup must not be needed'); });
    h.scope.resolveUnionIdFromOpenId = resolveUnionId;
    expect(await h.run()).toMatchObject({ status: 200, value: { ok: true } });
    expect(h.scheduler.runTaskNow).toHaveBeenCalledWith('a1b2c3d4');
    expect(resolveUnionId).not.toHaveBeenCalled();
    expect(h.record.task.preconditionRef).toBe('host-protected');
  });

  it('does not treat the same open-id string from another app as a current local administrator', async () => {
    const h = harness('run');
    h.record.kind = 'direct';
    h.record.task.enabled = true;
    h.ds.activeInteractiveTurn.caller.requestLarkAppId = 'cli_other';
    expect(await h.run()).toMatchObject({ status: 403 });
    expect(h.scheduler.runTaskNow).not.toHaveBeenCalled();
  });

  it('does not let a bot-authored create grant become pause authority', async () => {
    const h = harness(); h.ds.activeInteractiveTurn.caller.senderType = 'bot';
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_mutation_current_human_required' } });
    expect(h.scheduler.disableTask).not.toHaveBeenCalled();
  });

  it.each(['update', 'remove', 'pause', 'resume', 'run'] as const)(
    'lets the negotiated provider Actor %s its own direct task in the current chat',
    async action => {
      const h = harness(action);
      configureProviderActor(h, action);

      expect(await h.run()).toMatchObject({ status: 200, value: { ok: true } });
      const method = { update: 'updateTask', remove: 'removeTask', pause: 'disableTask',
        resume: 'enableTask', run: 'runTaskNow' }[action];
      expect(h.scheduler[method]).toHaveBeenCalledOnce();
    },
  );

  it('rejects a different administrator recorded as the task controller', async () => {
    const h = harness('remove');
    configureProviderActor(h);
    h.record.controlOpenId = 'ou_other_admin';
    // Keep every later guard independently satisfied: removing only the
    // controlOpenId equality must make this test turn green and fail mutation.
    h.record.controlUnionId = 'on_admin';
    h.scope.getDashboardAdminOpenIds = () => ['ou_admin', 'ou_other_admin'];
    h.scope.listChatMemberOpenIds = async () => ['ou_admin', 'ou_other_admin'];

    expect(await h.run()).toMatchObject({
      status: 403,
      value: { error: 'schedule_mutation_operator_denied' },
    });
    expect(h.scheduler.removeTask).not.toHaveBeenCalled();
  });

  it('rejects a controller whose current union id differs from the task authority', async () => {
    const h = harness('remove');
    configureProviderActor(h);
    h.record.controlUnionId = 'on_stale';

    expect(await h.run()).toMatchObject({
      status: 403,
      value: { error: 'schedule_mutation_operator_denied' },
    });
    expect(h.scheduler.removeTask).not.toHaveBeenCalled();
  });

  it('rejects a provider controller that is not a current dashboard administrator', async () => {
    const h = harness('remove');
    configureProviderActor(h);
    h.scope.getDashboardAdminOpenIds = () => [];

    expect(await h.run()).toMatchObject({
      status: 403,
      value: { error: 'schedule_mutation_operator_denied' },
    });
    expect(h.scheduler.removeTask).not.toHaveBeenCalled();
  });

  it('rejects a provider controller that is not a current group member', async () => {
    const h = harness('remove');
    configureProviderActor(h);
    h.scope.listChatMemberOpenIds = async () => [];

    expect(await h.run()).toMatchObject({
      status: 403,
      value: { error: 'schedule_mutation_operator_denied' },
    });
    expect(h.scheduler.removeTask).not.toHaveBeenCalled();
  });

  it.each([
    ['turn id', (h: ReturnType<typeof harness>) => {
      h.ds.managedTurnOrigin.turnId = 'om_replaced';
    }],
    ['worker generation', (h: ReturnType<typeof harness>) => {
      h.ds.workerGeneration += 1;
    }],
    ['origin capability', (h: ReturnType<typeof harness>) => {
      h.ds.managedTurnOrigin.capability = 'd'.repeat(64);
    }],
  ] as const)('rejects a provider mutation when %s changes after async identity checks', async (_name, mutate) => {
    const h = harness('remove');
    configureProviderActor(h);
    h.scope.listChatMemberOpenIds = async () => {
      mutate(h);
      return ['ou_admin'];
    };

    expect(await h.run()).toMatchObject({
      status: 409,
      value: { error: 'schedule_mutation_turn_changed' },
    });
    expect(h.scheduler.removeTask).not.toHaveBeenCalled();
  });

  it('does not let a provider Actor mutate a delegated task', async () => {
    const h = harness('remove');
    configureProviderActor(h);
    h.record.kind = 'delegated';

    expect(await h.run()).toMatchObject({
      status: 403,
      value: { error: 'schedule_mutation_operator_denied' },
    });
    expect(h.scheduler.removeTask).not.toHaveBeenCalled();
  });

  it('keeps a provider Actor confined to its own controller and current chat', async () => {
    const h = harness('remove');
    h.ds.activeInteractiveTurn.caller.senderType = 'bot';
    h.record.kind = 'direct';
    h.record.controlOpenId = 'ou_admin';
    h.record.controlUnionId = 'on_admin';
    h.record.task.chatId = 'oc_other';
    h.scope.isTrustedHostIpcRequest = () => true;
    h.scope.readJsonBody = async () => ({
      sessionId: 's1',
      originCapability: 'c'.repeat(64),
      originTurnId: 'om_human',
      action: 'remove',
      id: 'a1b2c3d4',
      remoteRunnerSessionTool: true,
      remoteRunnerControllerOpenId: 'ou_admin',
    });

    expect(await h.run()).toMatchObject({
      status: 403,
      value: { error: 'schedule_mutation_operator_denied' },
    });
    expect(h.scheduler.removeTask).not.toHaveBeenCalled();
  });

  it('rejects a provider controller on a human-authored mutation turn', async () => {
    const h = harness('remove');
    h.record.kind = 'direct';
    h.record.controlOpenId = 'ou_admin';
    h.record.controlUnionId = 'on_admin';
    h.scope.isTrustedHostIpcRequest = () => true;
    h.scope.readJsonBody = async () => ({
      sessionId: 's1',
      originCapability: 'c'.repeat(64),
      originTurnId: 'om_human',
      action: 'remove',
      id: 'a1b2c3d4',
      remoteRunnerSessionTool: true,
      remoteRunnerControllerOpenId: 'ou_admin',
    });

    expect(await h.run()).toMatchObject({
      status: 403,
      value: { error: 'schedule_session_tool_controller_forbidden' },
    });
    expect(h.scheduler.removeTask).not.toHaveBeenCalled();
  });

  it('commits a frequency change of a precondition-bound task through the compound edit', async () => {
    const h = harness('update');
    h.record.kind = 'direct';
    h.record.task.preconditionRef = 'host-protected';
    h.scope.readJsonBody = async () => ({ sessionId: 's1', originCapability: 'c'.repeat(64),
      originTurnId: 'om_human', action: 'update', id: 'a1b2c3d4', schedule: ' every 4h ' });
    expect(await h.run()).toMatchObject({ status: 200, value: { ok: true, task: { schedule: 'every 4h' } } });
    expect(h.scope.applyManagedScheduleUpdate).toHaveBeenCalledWith('a1b2c3d4', 'cli_target', { schedule: 'every 4h' });
  });

  it.each([
    [{ schedule: '   ' }, 'invalid_schedule_expression'],
    [{ schedule: 7 }, 'invalid_schedule_expression'],
    [{}, 'invalid_schedule_update'],
  ])('rejects malformed update body %j before committing', async (fields, error) => {
    const h = harness('update');
    h.record.kind = 'direct';
    h.scope.readJsonBody = async () => ({ sessionId: 's1', originCapability: 'c'.repeat(64),
      originTurnId: 'om_human', action: 'update', id: 'a1b2c3d4', ...fields });
    expect(await h.run()).toMatchObject({ status: 400, value: { error } });
    expect(h.scope.applyManagedScheduleUpdate).not.toHaveBeenCalled();
  });

  it('refuses a frequency change from a non-administrator before committing', async () => {
    const h = harness('update');
    h.record.kind = 'direct';
    h.ds.activeInteractiveTurn.caller.requestUserOpenId = 'ou_member';
    h.scope.readJsonBody = async () => ({ sessionId: 's1', originCapability: 'c'.repeat(64),
      originTurnId: 'om_human', action: 'update', id: 'a1b2c3d4', schedule: 'every 4h' });
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_mutation_operator_denied' } });
    expect(h.scope.applyManagedScheduleUpdate).not.toHaveBeenCalled();
  });

  // #5259: in a shared chat-scope group the persisted session owner is the first
  // sender (a non-admin member A), while a later turn is driven by administrator
  // B. The route must key admission off the CURRENT turn caller's live admin
  // verdict, never off the frozen session owner.
  it.each(['update', 'pause', 'resume', 'remove', 'run'] as const)(
    'admits current administrator B to %s despite the chat-scope session frozen to member A',
    async action => {
      const h = harness(action);
      h.record.kind = 'direct';
      h.ds.scope = 'chat';
      h.ds.session.scope = 'chat';
      h.ds.session.ownerOpenId = 'ou_member_a';
      h.ds.activeInteractiveTurn.caller.requestUserOpenId = 'ou_admin';
      h.record.task.ownerOpenId = 'ou_admin';
      h.record.task.enabled = true;
      const res = await h.run();
      expect(res.status, JSON.stringify(res.value)).toBe(200);
    },
  );

  it('refuses the frozen non-admin owner A editing an administrator-owned task (#5259)', async () => {
    const h = harness('update');
    h.record.kind = 'direct';
    h.ds.scope = 'chat';
    h.ds.session.scope = 'chat';
    h.ds.session.ownerOpenId = 'ou_member_a';
    h.ds.activeInteractiveTurn.caller.requestUserOpenId = 'ou_member_a';
    h.record.task.ownerOpenId = 'ou_admin';
    h.scope.readJsonBody = async () => ({ sessionId: 's1', originCapability: 'c'.repeat(64),
      originTurnId: 'om_human', action: 'update', id: 'a1b2c3d4', prompt: 'A tries to edit B task' });
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_mutation_operator_denied' } });
    expect(h.scope.applyManagedScheduleUpdate).not.toHaveBeenCalled();
  });

  it.each(['pause', 'remove'] as const)(
    'reports schedule_mutation_operator_denied (not current_human_required) when a non-admin human replies in a scheduled-task thread to %s it',
    async action => {
      const h = harness(action, 'om_human_reply');
      h.record.kind = 'direct';
      h.ds.scope = 'thread';
      h.ds.session = {
        sessionId: 's1',
        scope: 'thread',
        creationSource: 'schedule',
        rootMessageId: 'om_schedule_root',
        scheduledRun: { taskId: 'a1b2c3d4', runId: 'r1', turnId: 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc' },
      };
      h.ds.activeInteractiveTurn.caller.requestUserOpenId = 'ou_member';
      expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_mutation_operator_denied' } });
      expect(h.scheduler.disableTask).not.toHaveBeenCalled();
      expect(h.scheduler.removeTask).not.toHaveBeenCalled();

      // An administrator replying in the same scheduled-task thread succeeds.
      h.ds.activeInteractiveTurn.caller.requestUserOpenId = 'ou_admin';
      expect(await h.run()).toMatchObject({ status: 200, value: { ok: true } });
    },
  );

  it('requires a new authorization to change a delegated task canonical input', async () => {
    const h = harness('update');
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'delegated_schedule_reauthorization_required' } });
    expect(h.scheduler.updateTask).not.toHaveBeenCalled();
  });

  it('allows a current administrator to pause through the host authority path', async () => {
    const h = harness('pause');
    expect(await h.run()).toMatchObject({ status: 200, value: { ok: true } });
    expect(h.scheduler.disableTask).toHaveBeenCalledWith('a1b2c3d4');
  });

  it.each(['pause', 'remove'] as const)('allows a delegated scheduled turn to %s only itself', async action => {
    const turnId = 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc';
    const h = harness(action, turnId, 'self');
    h.ds.activeInteractiveTurn.caller.senderType = 'bot';
    h.record.selfManage = true;
    expect(await h.run()).toMatchObject({ status: 200, value: { ok: true } });
    expect(h.authorizeScheduleSelfManage).toHaveBeenCalledOnce();
    expect(action === 'pause' ? h.scheduler.disableTask : h.scheduler.removeTask)
      .toHaveBeenCalledWith('a1b2c3d4');
  });

  it.each(['pause', 'remove'] as const)('lets a direct scheduled turn %s only itself', async action => {
    const turnId = 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc';
    const h = harness(action, turnId, 'self');
    h.ds.activeInteractiveTurn.caller.senderType = 'bot';
    h.record.kind = 'direct';
    h.record.selfManage = false;
    expect(await h.run()).toMatchObject({ status: 200, value: { ok: true } });
    expect(h.authorizeScheduleSelfManage).toHaveBeenCalledOnce();
    expect(action === 'pause' ? h.scheduler.disableTask : h.scheduler.removeTask)
      .toHaveBeenCalledWith('a1b2c3d4');
  });

  it('treats exact self-removal of an already revoked task as an idempotent success', async () => {
    const turnId = 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc';
    const h = harness('remove', turnId, 'self');
    h.ds.activeInteractiveTurn.caller.senderType = 'bot';
    h.record.kind = 'direct';
    h.record.state = 'revoked';
    expect(await h.run()).toMatchObject({ status: 200, value: { ok: true, replay: true } });
    expect(h.authorizeScheduleSelfManage).not.toHaveBeenCalled();
    expect(h.scheduler.removeTask).not.toHaveBeenCalled();
  });

  it('does not extend revoked idempotency from remove to pause', async () => {
    const turnId = 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc';
    const h = harness('pause', turnId, 'self');
    h.ds.activeInteractiveTurn.caller.senderType = 'bot';
    h.record.kind = 'direct';
    h.record.state = 'revoked';
    h.authorizeScheduleSelfManage.mockRejectedValue(new Error('schedule authority state is revoked'));
    expect(await h.run()).toMatchObject({
      status: 403,
      value: { error: 'schedule_self_manage_denied' },
    });
    expect(h.authorizeScheduleSelfManage).toHaveBeenCalledOnce();
    expect(h.scheduler.disableTask).not.toHaveBeenCalled();
  });

  it('lets the still-live final turn remove a naturally completed direct task', async () => {
    const turnId = 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc';
    const h = harness('remove', turnId, 'self');
    h.ds.activeInteractiveTurn.caller.senderType = 'bot';
    h.record.kind = 'direct';
    h.record.state = 'completed';
    h.record.task.enabled = false;
    h.record.task.disabledReason = 'once_completed';
    expect(await h.run()).toMatchObject({ status: 200, value: { ok: true } });
    expect(h.authorizeScheduleSelfManage).toHaveBeenCalledWith(
      h.record,
      expect.objectContaining({ targetChatId: 'oc_chat' }),
    );
    expect(h.scheduler.removeTask).toHaveBeenCalledWith('a1b2c3d4');
  });

  it('does not let a scheduled turn manage another task or force-run itself', async () => {
    const turnId = 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc';
    const other = harness('pause', turnId, 'deadbeef');
    other.ds.activeInteractiveTurn.caller.senderType = 'bot';
    expect(await other.run()).toMatchObject({ status: 403, value: { error: 'schedule_mutation_current_human_required' } });

    const runSelf = harness('run', turnId, 'self');
    runSelf.ds.activeInteractiveTurn.caller.senderType = 'bot';
    expect(await runSelf.run()).toMatchObject({ status: 403, value: { error: 'schedule_mutation_current_human_required' } });
  });

  it('lets a scheduled turn mark only its own until-done task done, with a note', async () => {
    const turnId = 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc';
    const h = harness('done', turnId, 'self');
    h.ds.activeInteractiveTurn.caller.senderType = 'bot';
    h.record.kind = 'direct';
    h.record.task = { id: 'a1b2c3d4', chatId: 'oc_chat', enabled: true,
      untilDone: { status: 'open', attempts: 2 } };
    h.scope.readJsonBody = async () => ({ sessionId: 's1', originCapability: 'c'.repeat(64),
      originTurnId: turnId, action: 'done', id: 'self', note: '  PR merged, fleet switched  ' });
    expect(await h.run()).toMatchObject({ status: 200, value: { ok: true } });
    expect(h.authorizeScheduleSelfManage).toHaveBeenCalledOnce();
    expect(h.scheduler.completeTask).toHaveBeenCalledWith('a1b2c3d4', 'PR merged, fleet switched');

    const other = harness('done', turnId, 'deadbeef');
    other.ds.activeInteractiveTurn.caller.senderType = 'bot';
    expect(await other.run()).toMatchObject({ status: 403, value: { error: 'schedule_mutation_current_human_required' } });
    expect(other.scheduler.completeTask).not.toHaveBeenCalled();
  });

  // `botmux schedule add` from the host terminal stores no controller. Its own
  // scheduled turn must be able to close it, or an until-done task retries
  // until the deadline even after the work is finished.
  it.each(['done', 'pause', 'remove'] as const)(
    'lets a host-terminal task\'s scheduled turn %s itself through the real authorizer',
    async action => {
      const turnId = 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc';
      const h = harness(action, turnId, 'self');
      h.ds.activeInteractiveTurn.caller.senderType = 'bot';
      h.record.kind = 'direct';
      h.record.runScopes = [];
      h.record.task = { id: 'a1b2c3d4', chatId: 'oc_chat', workingDir: REPO, enabled: true,
        untilDone: { status: 'open', attempts: 2 } };
      h.scope.authorizeScheduleSelfManage = realAuthorizeSelfManage;
      h.scope.getDashboardAdminOpenIds = () => [];
      h.scope.readGlobalConfig = () => ({});
      expect(await h.run()).toMatchObject({ status: 200, value: { ok: true } });
      const mutated = { done: h.scheduler.completeTask, pause: h.scheduler.disableTask,
        remove: h.scheduler.removeTask }[action];
      expect(mutated).toHaveBeenCalledWith('a1b2c3d4', ...(action === 'done' ? [undefined] : []));

      // The exemption is for stopping itself only, never another task or a rerun.
      for (const [otherAction, otherId] of [[action, 'deadbeef'], ['run', 'self'], ['update', 'self']]) {
        const other = harness(otherAction, turnId, otherId);
        other.ds.activeInteractiveTurn.caller.senderType = 'bot';
        other.record.kind = 'direct';
        other.scope.authorizeScheduleSelfManage = realAuthorizeSelfManage;
        expect(await other.run()).toMatchObject({ status: 403,
          value: { error: 'schedule_mutation_current_human_required' } });
      }
    },
  );

  it('still refuses self-close for a direct task whose recorded controller lost access', async () => {
    const turnId = 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc';
    const h = harness('done', turnId, 'self');
    h.ds.activeInteractiveTurn.caller.senderType = 'bot';
    Object.assign(h.record, { kind: 'direct', controlOpenId: 'ou_left', controlUnionId: 'on_left', runScopes: [] });
    h.record.task = { id: 'a1b2c3d4', chatId: 'oc_chat', enabled: true, untilDone: { status: 'open', attempts: 1 } };
    h.scope.authorizeScheduleSelfManage = realAuthorizeSelfManage;
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_self_manage_denied',
      detail: 'schedule controller is no longer an allowed bot operator' } });
    expect(h.scheduler.completeTask).not.toHaveBeenCalled();
  });

  it('lets a controllerless naturally completed until-done task remove itself through the real authorizer', async () => {
    const turnId = 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc';
    const h = harness('remove', turnId, 'self');
    h.ds.activeInteractiveTurn.caller.senderType = 'bot';
    Object.assign(h.record, { kind: 'direct', state: 'completed', runScopes: [] });
    h.record.task = { id: 'a1b2c3d4', chatId: 'oc_chat', workingDir: REPO, enabled: false,
      disabledReason: 'once_completed', untilDone: { status: 'done', attempts: 3 } };
    h.scope.authorizeScheduleSelfManage = realAuthorizeSelfManage;
    h.scope.getDashboardAdminOpenIds = () => [];
    h.scope.readGlobalConfig = () => ({});
    expect(await h.run()).toMatchObject({ status: 200, value: { ok: true } });
    expect(h.scheduler.removeTask).toHaveBeenCalledWith('a1b2c3d4');
  });

  it('reports a repeated done as a replay and a plain task as not until-done', async () => {
    const replay = harness('done');
    replay.record.kind = 'direct';
    replay.scheduler.completeTask.mockReturnValue({ ok: true, replay: true });
    expect(await replay.run()).toMatchObject({ status: 200, value: { ok: true, replay: true } });

    const plain = harness('done');
    plain.record.kind = 'direct';
    plain.scheduler.completeTask.mockReturnValue({ ok: false, error: 'schedule_not_until_done' });
    expect(await plain.run()).toMatchObject({ status: 409, value: { ok: false, error: 'schedule_not_until_done' } });
  });

  it('rejects a non-string done note before touching the task', async () => {
    const h = harness('done');
    h.record.kind = 'direct';
    h.scope.readJsonBody = async () => ({ sessionId: 's1', originCapability: 'c'.repeat(64),
      originTurnId: 'om_human', action: 'done', id: 'a1b2c3d4', note: { text: 'x' } });
    expect(await h.run()).toMatchObject({ status: 400, value: { error: 'invalid_schedule_mutation' } });
    expect(h.scheduler.completeTask).not.toHaveBeenCalled();
  });

  it('refuses to resume an until-done task that is already closed', async () => {
    const h = harness('resume');
    h.record.kind = 'direct';
    h.record.state = 'completed';
    h.record.task = { id: 'a1b2c3d4', chatId: 'oc_chat', workingDir: REPO, enabled: false,
      disabledReason: 'once_completed', untilDone: { status: 'done', attempts: 3 } };
    expect(await h.run()).toMatchObject({ status: 409, value: { error: 'schedule_until_done_closed' } });
    expect(h.scheduler.enableTask).not.toHaveBeenCalled();
  });

  it('does not reveal another chat\'s closed until-done state to a capability-only caller', async () => {
    // The scope guard must run before the until-done check: a caller outside
    // the task's chat learns nothing about its state, only that it is out of scope.
    const h = harness('resume');
    h.record.kind = 'direct';
    h.record.state = 'completed';
    h.record.task = { id: 'a1b2c3d4', chatId: 'oc_other', workingDir: REPO, enabled: false,
      disabledReason: 'once_completed', untilDone: { status: 'done', attempts: 3 } };
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_mutation_scope_forbidden' } });
    expect(h.scheduler.enableTask).not.toHaveBeenCalled();
  });

  it('refuses to force-run a paused task (must resume first)', async () => {
    const h = harness('run');
    h.record.kind = 'direct';
    h.record.task = { id: 'a1b2c3d4', chatId: 'oc_chat', workingDir: REPO, enabled: false };
    expect(await h.run()).toMatchObject({ status: 409, value: { error: 'schedule_task_disabled' } });
    expect(h.scheduler.runTaskNow).not.toHaveBeenCalled();
  });
});

describe('direct schedule mutation after the active-turn hint is cleared', () => {
  it.each(['pause', 'resume', 'remove', 'update', 'run'])('allows %s for the current human administrator', async action => {
    const h = harness(action);
    h.ds.activeInteractiveTurn = undefined;
    h.ds.session.replyTargets = { om_human: { senderOpenId: 'ou_admin',
      participants: [{ openId: 'ou_admin', isBot: false }] } };
    h.record.kind = 'direct';
    h.record.task.enabled = true;
    expect(await h.run()).toMatchObject({ status: 200, value: { ok: true } });
    const method = { pause: 'disableTask', resume: 'enableTask', remove: 'removeTask',
      update: 'updateTask', run: 'runTaskNow' }[action]!;
    expect(h.scheduler[method as keyof typeof h.scheduler]).toHaveBeenCalledOnce();
  });

  it.each(['bot', 'unknown', 'other-turn', 'non-admin', 'revoked', 'continuation'] as const)(
    'does not authorize mutation from %s metadata', async mode => {
      const turnId = mode === 'continuation' ? 'bmx-continuation-test' : 'om_human';
      const h = harness('pause', turnId);
      h.ds.activeInteractiveTurn = undefined;
      const sender = mode === 'non-admin' ? 'ou_other' : 'ou_admin';
      h.ds.session.ownerOpenId = 'ou_admin';
      h.ds.session.replyTargets = { [mode === 'other-turn' ? 'om_old' : turnId]: {
        senderOpenId: sender, participants: [{ openId: sender,
          isBot: mode === 'bot' ? true : mode === 'unknown' ? undefined : false }],
      } };
      if (mode === 'revoked') h.ds.managedTurnOrigin = undefined;
      expect((await h.run()).status).toBe(403);
      expect(h.scheduler.disableTask).not.toHaveBeenCalled();
    },
  );
});

/** The current human is a talk-only person managing a task they created under
 *  scheduleCreateByTalkers (core/schedule-talker). */
function talkerOwnerHarness(action: 'update' | 'remove' | 'pause' | 'resume' | 'run' = 'pause') {
  const h = harness(action);
  h.ds.activeInteractiveTurn.caller.requestUserOpenId = 'ou_talker';
  h.ds.activeInteractiveTurn.caller.requestUserUnionId = 'on_talker';
  h.record.kind = 'direct';
  h.record.runScopes = [];
  h.record.selfManage = false;
  h.record.controlOpenId = 'ou_talker';
  h.record.controlUnionId = 'on_talker';
  h.record.task = { ...h.record.task, enabled: true, ownerAccess: 'talk', ownerOpenId: 'ou_talker', ownerUnionId: 'on_talker' };
  h.scope.getBot = () => ({ config: { scheduleCreateByTalkers: true } });
  // A currently admitted creator: talk allowed, still a group member, union
  // resolves back to the same app-scoped open id.
  h.scope.evaluateTalk = vi.fn(() => ({ allowed: true }));
  h.scope.listChatMemberOpenIds = vi.fn(async () => ['ou_talker']);
  h.scope.resolveTargetAppOpenId = vi.fn(async () => ({ status: 'resolved', openId: 'ou_talker' }));
  return h;
}

describe('talker-owned schedule management', () => {
  it.each(['unchanged', 'disabled', 'new destination', 'lost turn'])(
    'rechecks group authority after the membership wait without Contact (%s)', async change => {
      const h = talkerOwnerHarness('pause');
      h.record.targetTurnId = 'om_create';
      h.record.runtimeRootRepairProvenance = 'authority';
      Object.assign(h.record.task, { larkAppId: 'cli_target', creatorLarkAppId: 'cli_target',
        creatorChatId: 'oc_chat', chatType: 'group' });
      h.scope.resolveTargetAppOpenId = vi.fn(async () => ({ status: 'definitive' }));
      h.scope.listChatMemberOpenIds = vi.fn(async () => {
        const fresh = { ...h.record, task: { ...h.record.task } };
        if (change === 'disabled') h.scope.getBot = () => ({ config: {} });
        if (change === 'new destination') fresh.task.resultDelivery = { users: [], chats: ['oc_other'] };
        if (change === 'lost turn') delete fresh.targetTurnId;
        h.scope.scheduleAuthorityStore.getRecord = () => fresh;
        return ['ou_talker'];
      });
      expect((await h.run()).status).toBe(change === 'unchanged' ? 200 : 403);
      expect(h.scheduler.disableTask).toHaveBeenCalledTimes(change === 'unchanged' ? 1 : 0);
      expect(h.scope.resolveTargetAppOpenId).not.toHaveBeenCalled();
    },
  );

  it('rejects concurrent resultDelivery updates during Contact wait for p2p / non-original-group talker tasks (#5746)', async () => {
    const h = talkerOwnerHarness('pause');
    h.ds.chatType = 'p2p';
    h.record.task = { ...h.record.task, chatType: 'p2p' };
    h.scope.resolveTargetAppOpenId = vi.fn(async () => {
      h.scope.scheduleAuthorityStore.getRecord = () => ({
        ...h.record,
        task: { ...h.record.task, resultDelivery: { users: [], chats: ['oc_other'] } },
      });
      return { status: 'resolved', openId: 'ou_talker' };
    });
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_talker_manage_denied' } });
    expect(h.scheduler.disableTask).not.toHaveBeenCalled();
  });

  it.each([
    ['pause', 'disableTask'], ['resume', 'enableTask'], ['remove', 'removeTask'], ['run', 'runTaskNow'],
    ['update', 'updateTask'],
  ] as const)('lets the creator %s their own talker task', async (action, method) => {
    const h = talkerOwnerHarness(action);
    expect((await h.run()).status).toBe(200);
    expect(h.scheduler[method]).toHaveBeenCalledOnce();
  });

  it.each([
    ['someone else\'s talker task', (h: ReturnType<typeof harness>) => { h.record.controlOpenId = 'ou_other'; h.record.task.ownerOpenId = 'ou_other'; }, 'schedule_mutation_operator_denied'],
    ['an administrator-created task', (h: ReturnType<typeof harness>) => { delete h.record.task.ownerAccess; }, 'schedule_mutation_operator_denied'],
    ['a delegated task', (h: ReturnType<typeof harness>) => { h.record.kind = 'delegated'; }, 'schedule_mutation_operator_denied'],
    ['a task in another chat', (h: ReturnType<typeof harness>) => { h.record.task.chatId = 'oc_elsewhere'; }, 'schedule_mutation_operator_denied'],
    ['the switch turned off', (h: ReturnType<typeof harness>) => { h.scope.getBot = () => ({ config: {} }); }, 'schedule_mutation_operator_denied'],
    ['a union_id that no longer matches', (h: ReturnType<typeof harness>) => { h.record.controlUnionId = 'on_someone'; }, 'schedule_mutation_operator_denied'],
    ['a record without a controller union', (h: ReturnType<typeof harness>) => { delete h.record.controlUnionId; }, 'schedule_mutation_operator_denied'],
    ['a bot caller', (h: ReturnType<typeof harness>) => { h.ds.activeInteractiveTurn.caller.senderType = 'bot'; }, 'schedule_mutation_current_human_required'],
  ])('refuses a non-administrator on %s', async (_label, arrange, expectedError) => {
    const h = talkerOwnerHarness('remove');
    arrange(h);
    expect(await h.run()).toMatchObject({ status: 403, value: { error: expectedError } });
    expect(h.scheduler.removeTask).not.toHaveBeenCalled();
  });

  it('lets an assistant owner manage their own task without the talker switch', async () => {
    const h = talkerOwnerHarness('remove');
    h.scope.getBot = () => ({ config: {} });
    h.scope.isAssistantOwnerOfChat = vi.fn((_app: string, _chat: string, _type: string, openId?: string) =>
      openId === 'ou_talker');
    expect((await h.run()).status).toBe(200);
    expect(h.scheduler.removeTask).toHaveBeenCalledOnce();
    expect(h.scope.isAssistantOwnerOfChat).toHaveBeenCalledWith('cli_target', 'oc_chat', 'group', 'ou_talker');
  });

  it('keeps an administrator able to manage a talker task even with the switch off', async () => {
    const h = talkerOwnerHarness('remove');
    h.scope.getBot = () => ({ config: {} });
    h.scope.getDashboardAdminOpenIds = () => ['ou_talker'];
    expect((await h.run()).status).toBe(200);
    expect(h.scheduler.removeTask).toHaveBeenCalledOnce();
  });

  it.each([
    ['update', 'applyManagedScheduleUpdate'],
    ['resume', 'enableTask'],
    ['run', 'runTaskNow'],
    ['pause', 'disableTask'],
    ['remove', 'removeTask'],
  ] as const)('rechecks live talk before %s for a talker owner', async (action, writeMethod) => {
    const h = talkerOwnerHarness(action);
    h.scope.evaluateTalk = vi.fn(() => ({ allowed: false }));
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_talker_manage_denied' } });
    if (writeMethod === 'applyManagedScheduleUpdate') {
      expect(h.scope.applyManagedScheduleUpdate).not.toHaveBeenCalled();
    } else {
      expect(h.scheduler[writeMethod]).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['update', 'applyManagedScheduleUpdate'],
    ['resume', 'enableTask'],
    ['run', 'runTaskNow'],
    ['pause', 'disableTask'],
    ['remove', 'removeTask'],
  ] as const)('refuses %s when the talker creator has left the group', async (action, writeMethod) => {
    const h = talkerOwnerHarness(action);
    h.scope.listChatMemberOpenIds = vi.fn(async () => []);
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_talker_manage_denied' } });
    if (writeMethod === 'applyManagedScheduleUpdate') {
      expect(h.scope.applyManagedScheduleUpdate).not.toHaveBeenCalled();
    } else {
      expect(h.scheduler[writeMethod]).not.toHaveBeenCalled();
    }
  });

  it('fails closed when the talk evaluation lookup errors', async () => {
    const h = talkerOwnerHarness('resume');
    h.scope.evaluateTalk = vi.fn(() => { throw new Error('lark talk store unavailable'); });
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_talker_manage_denied' } });
    expect(h.scheduler.enableTask).not.toHaveBeenCalled();
  });

  it('fails closed when the group membership lookup errors', async () => {
    const h = talkerOwnerHarness('remove');
    h.scope.listChatMemberOpenIds = vi.fn(async () => { throw new Error('membership unavailable'); });
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_talker_manage_denied' } });
    expect(h.scheduler.removeTask).not.toHaveBeenCalled();
  });

  it('denies when the policy switch is revoked during the admission waits', async () => {
    const h = talkerOwnerHarness('update');
    h.scope.resolveTargetAppOpenId = vi.fn(async () => {
      h.scope.getBot = () => ({ config: {} });
      return { status: 'resolved', openId: 'ou_talker' };
    });
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_talker_manage_denied' } });
    expect(h.scope.applyManagedScheduleUpdate).not.toHaveBeenCalled();
  });

  it('denies when the live turn changes during the admission waits', async () => {
    const h = talkerOwnerHarness('run');
    h.scope.resolveTargetAppOpenId = vi.fn(async () => {
      h.ds.managedTurnOrigin.turnId = 'om_next_turn';
      return { status: 'resolved', openId: 'ou_talker' };
    });
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_talker_manage_denied' } });
    expect(h.scheduler.runTaskNow).not.toHaveBeenCalled();
  });

  it('denies when the same turn republishes a rotated capability during the admission waits', async () => {
    const h = talkerOwnerHarness('update');
    h.scope.resolveTargetAppOpenId = vi.fn(async () => {
      h.ds.managedTurnOrigin.capability = 'd'.repeat(64);
      return { status: 'resolved', openId: 'ou_talker' };
    });
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_talker_manage_denied' } });
    expect(h.scope.applyManagedScheduleUpdate).not.toHaveBeenCalled();
  });

  it('denies when the worker generation advances during the admission waits', async () => {
    const h = talkerOwnerHarness('update');
    h.scope.resolveTargetAppOpenId = vi.fn(async () => {
      h.ds.workerGeneration += 1;
      return { status: 'resolved', openId: 'ou_talker' };
    });
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_talker_manage_denied' } });
    expect(h.scope.applyManagedScheduleUpdate).not.toHaveBeenCalled();
  });

  it('run observes a pause that landed during the admission waits', async () => {
    const h = talkerOwnerHarness('run');
    const pausedRecord = { ...h.record, task: { ...h.record.task, enabled: false } };
    let reads = 0;
    h.scope.scheduleAuthorityStore = {
      getRecord: vi.fn(() => {
        reads += 1;
        return reads === 1 ? h.record : pausedRecord;
      }),
    };
    const result = await h.run();
    expect(result).toMatchObject({ status: 409, value: { error: 'schedule_task_disabled' } });
    expect(h.scheduler.runTaskNow).not.toHaveBeenCalled();
  });

  it.each([
    ['swapped owner union', (r: any) => ({ ...r, task: { ...r.task, ownerUnionId: 'on_other' } })],
    ['a claim marker', (r: any) => ({ ...r, task: { ...r.task, runAsClaim: { openId: 'ou_claimant' } } })],
    ['delegated run scopes', (r: any) => ({ ...r, runScopes: ['bytedcli'] })],
    ['self-manage flag', (r: any) => ({ ...r, selfManage: true })],
  ])('rejects a fresh record with %s before adopting it', async (_label, mutate) => {
    const h = talkerOwnerHarness('update');
    const tampered = mutate(h.record);
    let reads = 0;
    h.scope.scheduleAuthorityStore = {
      getRecord: vi.fn(() => {
        reads += 1;
        return reads === 1 ? h.record : tampered;
      }),
    };
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_talker_manage_denied' } });
    expect(h.scope.applyManagedScheduleUpdate).not.toHaveBeenCalled();
  });

  it('still adopts a fresh record whose enabled state changed (pause observed, not rejected)', async () => {
    // A pause must be observable: identity intact, only enabled flipped. The
    // update verb is allowed through; the run verb path is covered separately.
    const h = talkerOwnerHarness('update');
    const paused = { ...h.record, task: { ...h.record.task, enabled: false } };
    let reads = 0;
    h.scope.scheduleAuthorityStore = {
      getRecord: vi.fn(() => {
        reads += 1;
        return reads === 1 ? h.record : paused;
      }),
    };
    expect((await h.run()).status).toBe(200);
    expect(h.scope.applyManagedScheduleUpdate).toHaveBeenCalledOnce();
  });
});

describe('message trigger updates through the managed route', () => {
  const triggerBody = (h: ReturnType<typeof harness>) => {
    h.scope.readJsonBody = async () => ({ sessionId: 's1', originCapability: 'c'.repeat(64),
      originTurnId: 'om_human', action: 'update', id: 'a1b2c3d4',
      messageTrigger: { senderIds: ['ou_mail_bot'], maxPerHour: 5 } });
  };

  it('lets the current human administrator set a trigger', async () => {
    const h = harness('update');
    h.record.kind = 'direct';
    h.record.task.enabled = true;
    triggerBody(h);
    expect((await h.run()).status).toBe(200);
    expect(h.scope.applyManagedScheduleUpdate).toHaveBeenCalledWith('a1b2c3d4', 'cli_target',
      { messageTrigger: { senderIds: ['ou_mail_bot'], maxPerHour: 5 } });
  });

  it('lets the creator of a talker task set a trigger on their own task', async () => {
    const h = talkerOwnerHarness('update');
    triggerBody(h);
    expect((await h.run()).status).toBe(200);
    expect(h.scope.applyManagedScheduleUpdate).toHaveBeenCalledOnce();
  });

  it.each([
    ['a non-administrator who did not create the task', (h: ReturnType<typeof harness>) => {
      h.record.kind = 'direct';
      h.ds.activeInteractiveTurn.caller.requestUserOpenId = 'ou_bystander';
    }, 'schedule_mutation_operator_denied'],
    ['another talker on someone else\'s talker task', (h: ReturnType<typeof harness>) => {
      h.record.controlOpenId = 'ou_other'; h.record.task.ownerOpenId = 'ou_other';
    }, 'schedule_mutation_operator_denied'],
    ['a bot turn (the sending bot itself)', (h: ReturnType<typeof harness>) => {
      h.record.kind = 'direct';
      h.ds.activeInteractiveTurn.caller.senderType = 'bot';
    }, 'schedule_mutation_current_human_required'],
  ])('refuses %s', async (_label, arrange, expectedError) => {
    const h = talkerOwnerHarness('update');
    h.scope.getDashboardAdminOpenIds = () => ['ou_admin'];
    arrange(h);
    triggerBody(h);
    expect(await h.run()).toMatchObject({ status: 403, value: { error: expectedError } });
    expect(h.scope.applyManagedScheduleUpdate).not.toHaveBeenCalled();
  });

  it('refuses a trigger on a delegated task before anything is written', async () => {
    const h = harness('update');
    triggerBody(h);
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'delegated_schedule_reauthorization_required' } });
    expect(h.scope.applyManagedScheduleUpdate).not.toHaveBeenCalled();
  });

  it('rejects a malformed trigger at the wire boundary', async () => {
    const h = harness('update');
    h.record.kind = 'direct';
    h.scope.readJsonBody = async () => ({ sessionId: 's1', originCapability: 'c'.repeat(64),
      originTurnId: 'om_human', action: 'update', id: 'a1b2c3d4', messageTrigger: { senderIds: ['any bot'] } });
    expect(await h.run()).toMatchObject({ status: 400, value: { error: 'invalid_message_trigger_senders' } });
  });
});

describe('resultDelivery updates through the managed route', () => {
  const resultBody = (h: ReturnType<typeof harness>, resultDelivery: unknown) => {
    h.scope.readJsonBody = async () => ({ sessionId: 's1', originCapability: 'c'.repeat(64),
      originTurnId: 'om_human', action: 'update', id: 'a1b2c3d4', resultDelivery });
  };

  it.each([
    ['private users', { users: ['ou_victim'], chats: [] }],
    ['extra chats', { users: [], chats: ['oc_victim_group'] }],
    ['a clear', null],
  ])('refuses a talker owner changing resultDelivery (%s)', async (_label, resultDelivery) => {
    const h = talkerOwnerHarness('update');
    resultBody(h, resultDelivery);
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_talker_scope_invalid' } });
    expect(h.scope.applyManagedScheduleUpdate).not.toHaveBeenCalled();
  });

  it('lets an administrator set resultDelivery', async () => {
    const h = harness('update');
    h.record.kind = 'direct';
    h.record.task.enabled = true;
    resultBody(h, { users: ['ou_recipient'], chats: [] });
    expect((await h.run()).status).toBe(200);
    expect(h.scope.applyManagedScheduleUpdate).toHaveBeenCalledWith('a1b2c3d4', 'cli_target',
      { resultDelivery: { users: ['ou_recipient'], chats: [] } });
  });
});

describe('source-session management of private result tasks', () => {
  it.each(['update', 'pause', 'run'] as const)('lets the source-chat admin %s a virtual-anchor private task', async action => {
    const h = harness(action);
    h.record.kind = 'direct';
    h.record.controlOpenId = 'ou_admin';
    h.record.controlUnionId = 'on_admin';
    h.record.task = {
      id: 'a1b2c3d4', larkAppId: 'cli_target', workingDir: REPO,
      chatId: 'schedule-private:a1b2c3d4',
      creatorChatId: 'oc_chat',
      executionPosition: 'top-level',
      resultDelivery: { users: ['ou_recipient'], chats: [] },
      enabled: true,
    };
    // The admin issues the command from the real source group session.
    h.ds.chatId = 'oc_chat';
    h.ds.session.chatId = 'oc_chat';
    const res = await h.run();
    expect(res.status).toBe(200);
    if (action === 'pause') expect(h.scheduler.disableTask).toHaveBeenCalledWith('a1b2c3d4');
    if (action === 'run') expect(h.scheduler.runTaskNow).toHaveBeenCalledWith('a1b2c3d4');
    if (action === 'update') expect(h.scope.applyManagedScheduleUpdate).toHaveBeenCalledOnce();
  });

  it.each(['update', 'pause', 'run'] as const)('does not reopen a retargeted ordinary task from its old source chat (%s)', async action => {
    const h = harness(action);
    h.record.kind = 'direct';
    h.record.task = {
      id: 'a1b2c3d4', larkAppId: 'cli_target', workingDir: REPO,
      chatId: 'oc_elsewhere', creatorChatId: 'oc_chat', enabled: true,
    };
    expect(await h.run()).toMatchObject({ status: 403, value: { error: 'schedule_mutation_scope_forbidden' } });
  });
});
