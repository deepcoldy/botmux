import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { authorizeScheduleTaskManagement } from '../src/core/schedule-management-authority.js';
import {
  ScheduleTaskGenerationConflictError,
  scheduleTaskAuthorizationFingerprint,
} from '../src/core/schedule-task-generation.js';
import type { ScheduleOperateContext } from '../src/core/schedule-management-authority.js';
import type { ScheduledTask } from '../src/types.js';

const APP = 'cli_schedule_command_auth';
const CHAT = 'oc_target';
const CREATOR = { openId: 'ou_creator', unionId: 'on_creator' };

const source = ts.createSourceFile(
  'command-handler.ts',
  readFileSync('src/core/command-handler.ts', 'utf8'),
  ts.ScriptTarget.Latest,
  true,
);
const handler = source.statements.find(
  node => ts.isFunctionDeclaration(node) && node.name?.text === 'handleScheduleCommand',
)!;
const code = ts.transpileModule(handler.getText(source) + '\n return handleScheduleCommand;', {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText;

function task(): ScheduledTask {
  return {
    id: 'task1',
    name: 'test',
    schedule: 'every hour',
    parsed: {} as ScheduledTask['parsed'],
    prompt: 'test',
    workingDir: '/tmp',
    chatId: CHAT,
    larkAppId: APP,
    ownerOpenId: CREATOR.openId,
    ownerUnionId: CREATOR.unionId,
    enabled: true,
    createdAt: '2026-12-13T00:00:00.000Z',
  } as ScheduledTask;
}

interface HarnessOptions {
  task?: ScheduledTask | null;
  canOperate?: () => boolean;
  canTalk?: () => boolean;
  members?: string[];
  talkerEnabled?: boolean;
  senderOpenId?: string;
  senderUnionId?: string;
  botSender?: { openId?: string; unionId?: string; appId?: string };
  canOperateBotSender?: () => boolean;
  listMembers?: () => Promise<readonly string[]>;
  operateContext?: ScheduleOperateContext;
  removeThrowsConflict?: boolean;
}

function runCommand(args: string, options: HarnessOptions = {}) {
  const reply = vi.fn(async () => undefined);
  const scheduler = {
    getRuntimeTask: vi.fn(() => options.task === undefined ? task() : options.task),
    removeTask: vi.fn((id: string) => {
      if (options.removeThrowsConflict) throw new ScheduleTaskGenerationConflictError(id);
      return true;
    }),
    enableTask: vi.fn(() => true),
    disableTask: vi.fn(() => true),
    runTaskNow: vi.fn(() => true),
  };
  const canOperateBotSender = vi.fn(options.canOperateBotSender ?? (() => false));
  const scope = {
    scheduler,
    t: (key: string) => key,
    localeForBot: () => 'zh',
    scheduleTimeZone: () => 'Asia/Shanghai',
    getBot: () => ({ config: {} }),
    authorizeScheduleTaskManagement,
    scheduleTaskAuthorizationFingerprint,
    commandSessionKey: (_deps: unknown, rootId: string, appId: string) => `${appId}:${rootId}`,
    ScheduleTaskGenerationConflictError,
    effectiveTalkerSchedulePolicy: (policy: { enabled: boolean }) => policy,
    talkerSchedulePolicy: () => ({ enabled: options.talkerEnabled === true, maxTasksPerUser: 5 }),
    isAssistantOwnerOfChat: () => false,
    canOperate: vi.fn(options.canOperate ?? (() => false)),
    canOperateBotSender,
    canTalk: vi.fn(options.canTalk ?? (() => true)),
    listChatMemberOpenIds: vi.fn(
      options.listMembers ?? (async () => options.members ?? [CREATOR.openId]),
    ),
  };
  const handlerFactory = new Function('scope', `with(scope){${code}}`) as (
    scope: Record<string, unknown>,
  ) => (
    args: string,
    rootId: string,
    chatId: string,
    deps: unknown,
    appId: string,
    openId?: string,
    unionId?: string,
    managementBot?: { openId?: string; unionId?: string; appId?: string },
    operateContext?: ScheduleOperateContext,
  ) => Promise<void>;
  const handlerFn = handlerFactory(scope);
  const senderOpenId = Object.prototype.hasOwnProperty.call(options, 'senderOpenId')
    ? options.senderOpenId
    : CREATOR.openId;
  const senderUnionId = Object.prototype.hasOwnProperty.call(options, 'senderUnionId')
    ? options.senderUnionId
    : CREATOR.unionId;
  const promise = handlerFn(
    args,
    'om_root',
    CHAT,
    { activeSessions: new Map(), sessionReply: reply },
    APP,
    senderOpenId,
    senderUnionId,
    options.botSender,
    options.operateContext,
  );
  return { promise, reply, scheduler, scope, canOperateBotSender };
}

describe('handleScheduleCommand task-level management gate', () => {
  it.each([
    ['remove task1', 'removeTask'],
    ['删除 task1', 'removeTask'],
    ['enable task1', 'enableTask'],
    ['启用 task1', 'enableTask'],
    ['disable task1', 'disableTask'],
    ['禁用 task1', 'disableTask'],
    ['run task1', 'runTaskNow'],
    ['执行 task1', 'runTaskNow'],
  ] as const)('allows the task creator for %s', async (args, method) => {
    const h = runCommand(args);
    await h.promise;
    expect(h.scheduler[method]).toHaveBeenCalledOnce();
    expect(h.reply).toHaveBeenCalledOnce();
  });

  it('allows another bot operator without target membership', async () => {
    const h = runCommand('remove task1', {
      senderOpenId: 'ou_operator',
      senderUnionId: 'on_operator',
      canOperate: () => true,
      members: [],
    });
    await h.promise;
    expect(h.scheduler.removeTask).toHaveBeenCalledOnce();
  });

  it.each([
    ['remove task1'],
    ['enable task1'],
    ['disable task1'],
    ['run task1'],
  ])('blocks a non-member from %s before touching the scheduler', async command => {
    const h = runCommand(command, { members: ['ou_other'] });
    await h.promise;
    expect(h.scheduler.removeTask).not.toHaveBeenCalled();
    expect(h.scheduler.enableTask).not.toHaveBeenCalled();
    expect(h.scheduler.disableTask).not.toHaveBeenCalled();
    expect(h.scheduler.runTaskNow).not.toHaveBeenCalled();
    expect(h.reply).toHaveBeenCalledWith(
      'om_root',
      'schedule.management_forbidden',
      undefined,
      APP,
    );
  });

  it('returns not found when the task has already disappeared', async () => {
    const h = runCommand('remove missing', { task: null });
    await h.promise;
    expect(h.scheduler.removeTask).not.toHaveBeenCalled();
    expect(h.reply).toHaveBeenCalledWith('om_root', 'schedule.not_found', undefined, APP);
  });

  it('denies an identity-less talk-only bot before touching the scheduler', async () => {
    const bot = { openId: 'ou_external_bot', unionId: 'on_external_bot', appId: 'cli_external' };
    const h = runCommand('remove task1', {
      senderOpenId: undefined,
      senderUnionId: undefined,
      botSender: bot,
      canOperateBotSender: () => false,
    });
    await h.promise;
    expect(h.canOperateBotSender).toHaveBeenCalledWith(APP, CHAT, bot.openId, bot.unionId, bot.appId);
    expect(h.scheduler.removeTask).not.toHaveBeenCalled();
    expect(h.reply).toHaveBeenCalledWith('om_root', 'schedule.management_forbidden', undefined, APP);
  });

  it('allows an operate-trusted bot to manage tasks without a human identity', async () => {
    const bot = { openId: 'ou_sibling_bot', unionId: 'on_sibling_bot', appId: 'cli_sibling' };
    const h = runCommand('remove task1', {
      senderOpenId: undefined,
      senderUnionId: undefined,
      botSender: bot,
      canOperateBotSender: () => true,
    });
    await h.promise;
    expect(h.scheduler.removeTask).toHaveBeenCalledOnce();
  });

  it('fails closed when a non-human caller carries no bot identity at all', async () => {
    const h = runCommand('remove task1', { senderOpenId: undefined, senderUnionId: undefined });
    await h.promise;
    expect(h.scheduler.removeTask).not.toHaveBeenCalled();
    expect(h.reply).toHaveBeenCalledWith('om_root', 'schedule.management_forbidden', undefined, APP);
  });

  it('does not forward the raw member union into the human operate predicate', async () => {
    // Regression for the new-topic cross-ref peer case: the raw union is the
    // member leg, never a bot-trust operate credential. The production adapter
    // must call canOperate with an undefined bot-locked union (matching the
    // outer gate's teamTrustUnionId for non-stamped senders).
    const h = runCommand('remove task1', { senderUnionId: CREATOR.unionId });
    await h.promise;
    expect(h.scope.canOperate).toHaveBeenCalledWith(APP, CHAT, CREATOR.openId, undefined);
  });

  it('does not mutate when ownership changes during the membership wait', async () => {
    const mutable = task();
    let releaseMembers: (members: readonly string[]) => void = () => {};
    const members = new Promise<readonly string[]>(resolve => { releaseMembers = resolve; });
    const h = runCommand('disable task1', {
      task: mutable,
      listMembers: () => members,
    });
    await vi.waitFor(() => expect(h.scope.listChatMemberOpenIds).toHaveBeenCalled());
    // Ownership transfers while the member query is in flight.
    mutable.ownerOpenId = 'ou_bob';
    mutable.ownerUnionId = 'on_bob';
    releaseMembers([CREATOR.openId]);
    await h.promise;
    expect(h.scheduler.disableTask).not.toHaveBeenCalled();
    expect(h.reply).toHaveBeenCalledWith('om_root', 'schedule.management_forbidden', undefined, APP);
  });

  it('passes an authorization fingerprint to the mutator for ownership access', async () => {
    const h = runCommand('remove task1');
    await h.promise;
    expect(h.scheduler.removeTask).toHaveBeenCalledWith('task1', expect.any(String));
  });

  it('passes no generation fingerprint for role/bot-operator access', async () => {
    const h = runCommand('remove task1', { canOperate: () => true, members: [] });
    await h.promise;
    expect(h.scheduler.removeTask).toHaveBeenCalledWith('task1', undefined);
  });

  it('honors the thread entry operate context for a cross-ref team peer', async () => {
    // Thread gate treats isForeignBot peers as botSender with their learned union.
    const peerUnion = 'on_crossref_peer';
    const h = runCommand('remove task1', {
      senderOpenId: 'ou_peer',
      senderUnionId: peerUnion,
      canOperateBotSender: () => true,
      operateContext: { botSender: true, openId: 'ou_peer', trustUnionId: peerUnion, trustAppId: undefined },
    });
    await h.promise;
    expect(h.canOperateBotSender).toHaveBeenCalledWith(APP, CHAT, 'ou_peer', peerUnion, undefined);
    expect(h.scheduler.removeTask).toHaveBeenCalledOnce();
  });

  it('uses the gate openId for a thread peer whose sender_type is missing or unknown', async () => {
    const peerUnion = 'on_crossref_peer';
    const h = runCommand('remove task1', {
      // handleCommand's human-owner arguments are absent for this sender type.
      senderOpenId: undefined,
      senderUnionId: undefined,
      canOperateBotSender: () => true,
      operateContext: { botSender: true, openId: 'ou_peer', trustUnionId: peerUnion, trustAppId: undefined },
    });
    await h.promise;
    expect(h.canOperateBotSender).toHaveBeenCalledWith(APP, CHAT, 'ou_peer', peerUnion, undefined);
    expect(h.scheduler.removeTask).toHaveBeenCalledOnce();
  });

  it('keeps the new-topic cross-ref peer on the narrowed non-operate leg', async () => {
    const h = runCommand('remove task1', {
      senderOpenId: 'ou_peer',
      senderUnionId: 'on_crossref_peer',
      canOperate: () => false,
      operateContext: { botSender: false, openId: 'ou_peer', trustUnionId: undefined, trustAppId: undefined },
    });
    await h.promise;
    expect(h.scope.canOperate).toHaveBeenCalledWith(APP, CHAT, 'ou_peer', undefined);
    expect(h.scheduler.removeTask).not.toHaveBeenCalled();
  });

  it('does not use a new-topic gate openId as a bot management identity', async () => {
    const h = runCommand('remove task1', {
      senderOpenId: undefined,
      senderUnionId: undefined,
      canOperateBotSender: () => true,
      operateContext: { botSender: false, openId: 'ou_peer', trustUnionId: undefined, trustAppId: undefined },
    });
    await h.promise;
    expect(h.canOperateBotSender).not.toHaveBeenCalled();
    expect(h.scheduler.removeTask).not.toHaveBeenCalled();
    expect(h.reply).toHaveBeenCalledWith('om_root', 'schedule.management_forbidden', undefined, APP);
  });

  it('replies with the conflict message when the CAS mutator rejects the generation', async () => {
    const h = runCommand('remove task1', { removeThrowsConflict: true });
    await h.promise;
    expect(h.scheduler.removeTask).toHaveBeenCalledOnce();
    expect(h.reply).toHaveBeenCalledWith('om_root', 'schedule.management_conflict', undefined, APP);
  });
});
