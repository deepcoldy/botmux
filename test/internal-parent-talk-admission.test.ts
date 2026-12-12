import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerBot } from '../src/bot-registry.js';
import { InternalParentWaitCoordinator, InternalParentWaitStore } from '../src/core/internal-parent-wait.js';
import { resolveWebhookUserIdentity } from '../src/core/run-as.js';
import { workflowMainWakeSessionState } from '../src/core/workflow-main-wake.js';
import { canOperate, evaluateTalk } from '../src/im/lark/event-dispatcher.js';

const sdk = vi.hoisted(() => ({ Client: class FakeClient {} }));
vi.mock('@larksuiteoapi/node-sdk', () => sdk);

// 非文本断言：执行 daemon 的真实闭包，避免导入完整 daemon 时安装进程监听器，飞书和实际派发只使用测试替身。
const source = readFileSync(new URL('../src/daemon.ts', import.meta.url), 'utf8');
const declaration = source.slice(source.indexOf('function internalParentWaitRuntime('),
  source.indexOf('export async function parkInternalTaskParent'));
const js = ts.transpileModule(declaration, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const runtime = new Function('scope', 'with (scope) {' + js + '; return internalParentWaitRuntime();}') as
  (scope: Record<string, unknown>) => InternalParentWaitCoordinator;

const turn = { larkAppId: 'app', sessionId: 'session', turnId: 'orig', dispatchAttempt: 1 };
const execution = { nativeTurnId: 'nt', nativeSessionId: 'ns', workerGeneration: 4, runtimeBindingId: 'binding' };
const origin = { chatId: 'oc_dm', requesterOpenId: 'ou_user', authContextRef: 'auth', sourceMessageId: 'msg' };
const request = { turn, execution, parentTaskId: 'parent', planRevision: 1, origin };

function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), 'review-dm-'));
  const bot = registerBot({ larkAppId: 'app', larkAppSecret: 'dummy', cliId: 'codex', allowedUsers: ['ou_owner'], p2pOpen: true });
  bot.resolvedAllowedUsers = ['ou_owner'];
  bot.resolvedBlockedUsers = [];
  const live = new Map([['session', { larkAppId: 'app', chatId: origin.chatId, chatType: 'p2p',
    session: { sessionId: 'session', status: 'active' }, worker: {}, cliReady: true }]]);
  const submitted = vi.fn();
  const findCurrentChatUserMembers = vi.fn(async () => new Set([origin.requesterOpenId]));
  const getChatModeStrict = vi.fn(async (_appId: string, _chatId: string): Promise<string> => 'p2p');
  const pending = { id: 'intent', planRevision: 1 };
  const input = { chatId: origin.chatId, runAs: origin.requesterOpenId, pause: async () => {} };
  const coordinator = runtime({
    config: { session: { dataDir } }, InternalParentWaitStore, InternalParentWaitCoordinator, workflowMainWakeSessionState,
    InternalTaskRuntimeStore: class {
      pendingActions() { return [pending]; }
      snapshot() { return {}; }
      executionFacts() { return []; }
    },
    findActiveBySessionId: (id: string) => live.get(id), activeSessions: live, sessionsRestored: true,
    readInternalTaskRecoveryContext: () => ({}), internalTaskResultManifest: () => [], internalParentRecoveryBootId: 'boot',
    getChatModeStrict, evaluateTalk, findCurrentChatUserMembers,
    resolveWebhookUserIdentity: (app: string, id: string) => resolveWebhookUserIdentity(app, id, {
      resolveUnionIdFromOpenId: async () => 'on_user',
      resolveAllowedUsersWithMap: async () => ({ map: new Map() }),
      canOperate: () => false,
    }),
    sessionContractStore: () => ({ ensure() {} }),
    triggerSessionTurn: async (_request: unknown, deps: { resolveRunAs(chatId: string, user: string): Promise<{ ok: boolean }> },
      hooks: { recheckBeforeDispatch(): Promise<boolean>; beforeDispatch(context: { sessionId: string; workerGeneration: number }): void }) => {
      const result = await deps.resolveRunAs(input.chatId, input.runAs);
      if (!result.ok) return { ok: false };
      await input.pause();
      if (!await hooks.recheckBeforeDispatch().catch(() => false)) return { ok: false };
      hooks.beforeDispatch({ sessionId: turn.sessionId, workerGeneration: 5 });
      submitted();
      return { ok: true };
    },
  });
  coordinator.store.prepare(request);
  coordinator.store.confirmTerminal(turn, execution);
  coordinator.store.queueWake(turn, pending.id);
  return { bot, live, coordinator, input, getChatModeStrict, submitted, findCurrentChatUserMembers };
}

describe('original user talk admission on internal wake', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1700000000000); });
  afterEach(() => { vi.useRealTimers(); });

  it('admits a live private conversation without granting operate or ignoring a block', async () => {
    const { bot, coordinator, getChatModeStrict, submitted, findCurrentChatUserMembers } = fixture();
    expect(canOperate('app', origin.chatId, origin.requesterOpenId)).toBe(false);
    bot.resolvedBlockedUsers = [origin.requesterOpenId];
    await coordinator.tick(turn);
    expect(submitted).not.toHaveBeenCalled();
    bot.resolvedBlockedUsers = [];
    await coordinator.tick(turn);
    expect(submitted).toHaveBeenCalledTimes(1);
    expect(getChatModeStrict).not.toHaveBeenCalled();
    expect(findCurrentChatUserMembers).not.toHaveBeenCalled();
  });

  it.each(['group', 'topic'])('requires live membership despite an allowed %s, including at the final edge', async mode => {
    const { bot, live, coordinator, input, getChatModeStrict, submitted, findCurrentChatUserMembers } = fixture();
    bot.config.allowedChatGroups = [origin.chatId];
    if (mode === 'group') live.get('session')!.chatType = mode;
    else { live.clear(); getChatModeStrict.mockResolvedValue(mode); }
    expect(canOperate('app', origin.chatId, origin.requesterOpenId)).toBe(false);
    expect(evaluateTalk('app', origin.chatId, origin.requesterOpenId)).toMatchObject({allowed:true, reason:'allowedChatGroup'});
    const pause = vi.fn(async () => { vi.advanceTimersByTime(10); });
    input.pause = pause;
    findCurrentChatUserMembers.mockResolvedValueOnce(new Set()).mockRejectedValueOnce(new Error('offline'));
    await coordinator.tick(turn);
    await coordinator.tick(turn);
    expect(pause).not.toHaveBeenCalled();
    expect(findCurrentChatUserMembers).toHaveBeenCalledWith('app', origin.chatId, [origin.requesterOpenId]);
    findCurrentChatUserMembers.mockResolvedValueOnce(new Set([origin.requesterOpenId])).mockResolvedValueOnce(new Set());
    await coordinator.tick(turn);
    findCurrentChatUserMembers.mockResolvedValueOnce(new Set([origin.requesterOpenId])).mockRejectedValueOnce(new Error('offline'));
    await coordinator.tick(turn);
    expect(pause).toHaveBeenCalledTimes(2);
    expect(submitted).not.toHaveBeenCalled();
    expect(coordinator.store.read(turn)?.phase).toBe('wake_pending');
    await coordinator.tick(turn);
    expect(submitted).toHaveBeenCalledTimes(1);
    expect(findCurrentChatUserMembers).toHaveBeenCalledTimes(8);
  });

  it('also requires current group membership for an explicitly allowed user', async () => {
    const { bot, live, coordinator, submitted, findCurrentChatUserMembers } = fixture();
    live.get('session')!.chatType = 'group';
    bot.resolvedAllowedUsers = [origin.requesterOpenId];
    findCurrentChatUserMembers.mockResolvedValueOnce(new Set());
    await coordinator.tick(turn);
    expect(submitted).not.toHaveBeenCalled();
    await coordinator.tick(turn);
    expect(submitted).toHaveBeenCalledTimes(1);
  });

  it('rechecks the exact chat when no active session survives restart', async () => {
    const { live, coordinator, getChatModeStrict, submitted } = fixture();
    live.clear();
    vi.advanceTimersByTime(300001);
    await coordinator.tick(turn);
    expect(getChatModeStrict).toHaveBeenCalledWith(turn.larkAppId, origin.chatId);
    expect(submitted).toHaveBeenCalledTimes(1);
    expect(coordinator.store.read(turn)?.phase).toBe('issuing');
  });

  it.each(['unknown', 'group', 'topic'])('does not infer a private chat from %s', async mode => {
    const { live, coordinator, getChatModeStrict, submitted } = fixture();
    live.clear();
    getChatModeStrict.mockResolvedValue(mode);
    await coordinator.tick(turn);
    expect(submitted).not.toHaveBeenCalled();
    expect(coordinator.store.read(turn)?.phase).toBe('wake_pending');
  });

  it.each(['chatId', 'runAs'] as const)('refuses a substituted %s', async field => {
    const { coordinator, input, submitted } = fixture();
    input[field] = field === 'chatId' ? 'oc_other' : 'ou_other';
    await coordinator.tick(turn);
    expect(submitted).not.toHaveBeenCalled();
    expect(coordinator.store.read(turn)?.phase).toBe('wake_pending');
  });

  it('freezes on revocation between identity resolution and dispatch and resumes after readmission', async () => {
    const { bot, coordinator, input, submitted } = fixture();
    input.pause = async () => {
      vi.advanceTimersByTime(1000);
      bot.resolvedBlockedUsers = [origin.requesterOpenId];
    };
    await coordinator.recover();
    expect(submitted).not.toHaveBeenCalled();
    expect(coordinator.store.read(turn)?.phase).toBe('wake_pending');
    input.pause = async () => {};
    bot.resolvedBlockedUsers = [];
    await coordinator.recover();
    expect(submitted).toHaveBeenCalledTimes(1);
  });
});
