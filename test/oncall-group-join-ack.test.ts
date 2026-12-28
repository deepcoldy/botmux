import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { resolveCardActionAckTimeoutMs } from '../src/core/card-action-ack.js';

const mocks = {
  bot: { config: { brand: 'feishu', oncallGroup: { enabled: false, chatIds: ['oc_source'] } } },
  invite: vi.fn(), patch: vi.fn(), reply: vi.fn(), sender: vi.fn(), warn: vi.fn(), dm: vi.fn(),
};
vi.mock('../src/bot-registry.js', () => ({ getBot: () => mocks.bot }));
vi.mock('../src/utils/logger.js', () => ({ logger: { warn: (...a: any[]) => mocks.warn(...a), info: vi.fn(), debug: vi.fn(), error: vi.fn() } }));
vi.mock('../src/im/lark/md-card.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/im/lark/md-card.js')>();
  return { ...actual, omitReplyCardImages: (card: string) => card };
});
vi.mock('../src/im/lark/identity-cache.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/im/lark/identity-cache.js')>();
  return { ...actual, resolveSender: (...a: any[]) => mocks.sender(...a) };
});
vi.mock('../src/im/lark/client.js', () => ({
  getChatInviteLink: (...a: any[]) => mocks.invite(...a),
  updateMessage: (...a: any[]) => mocks.patch(...a),
  replyMessage: (...a: any[]) => mocks.reply(...a),
  getMessageDetail: vi.fn(),
}));
import { handleOncallGroupAction, retryPendingOncallHandoffs } from '../src/im/lark/oncall-group.js';
import { OncallGroupStore, type OncallGroupSource } from '../src/services/oncall-group-store.js';
import { TurnReplyCardStore } from '../src/services/turn-reply-card.js';

const inviteLink = 'https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=synthetic';
const originalCard = JSON.stringify({ schema: '2.0', body: { elements: [] } });
let dir: string;
let groups: OncallGroupStore;
let source: OncallGroupSource;
let order: string[];
let visibleCard: string;
let handlerSettled: boolean;
let dispatcher: (data: any, appId: string, handlers: any) => Promise<any>;

// 非文本断言：执行真实 dispatcher ACK 函数，隔离整个事件模块启动；不检查源码措辞或位置。
function loadAckDispatcher(): typeof dispatcher {
  const parsed = ts.createSourceFile('event-dispatcher.ts', readFileSync(join(process.cwd(), 'src/im/lark/event-dispatcher.ts'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const names = ['handleCardActionAckSafe', 'cardInAck', 'commitCardAckRebind', 'shapeCardActionResult', 'patchTimedOutCardActionResult', 'deliverTimedOutCardToastFallback', 'serializeRawCardForPatch', 'cardActionMessageId', 'cardActionResultSuperseded', 'claimCardActionResultGeneration', 'cardActionToken', 'cardActionOperatorOpenId', 'delayedUpdateCardFromRaw', 'cardActionPatchErrorDetail', 'cardActionAckBudgetMs'];
  const printer = ts.createPrinter();
  const declarations = names.map(name => {
    const declaration = parsed.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
    if (!declaration) throw new Error(`Missing dispatcher seam: ${name}`);
    return printer.printNode(ts.EmitHint.Unspecified, declaration, parsed);
  });
  const code = ts.transpileModule(declarations.join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
  const scope: Record<string, unknown> = {
    getBot: () => mocks.bot,
    logger: { warn: mocks.warn, info: vi.fn(), error: vi.fn() },
    resolveCardActionAckTimeoutMs,
    // The extracted seam now reads the hosted ingress ALS budget/duplicate mark.
    // This harness exercises the non-hosted ACK ordering path: no hosted store
    // means the configured timeout is used and duplicate marks are no-ops.
    hostedIngressCardAckBudgetMs: () => undefined,
    markHostedIngressDuplicate: () => {},
    cardActionInFlight: new Set<string>(),
    latestCardUpdates: new Map(),
    latestCardResultGenerations: new Map(),
    latestCardResultGenerationFloor: 0,
    latestAppliedCardGenerations: new Map(),
    latestAppliedCardGenerationFloor: 0,
    CARD_RESULT_GENERATION_LIMIT: 1_024,
    cardActionClickGeneration: 0,
    CARD_ACK_REBIND: Symbol('card-ack-rebind'),
    CARD_ACK_REBIND_MAX_ATTEMPTS: 3,
    CARD_ACK_REBIND_RETRY_MS: 100,
    CARD_ACTION_TIMEOUT: Symbol('timeout'),
    eventIdForKey: () => undefined,
    cardActionKey: () => 'synthetic-click',
    claimEventOnce: () => true,
    localeForBot: () => 'zh-CN',
    t: (key: string) => key,
    updateMessage: mocks.patch,
    updateInteractiveCardByToken: mocks.patch,
    commitStagedCardRebind: () => {},
    rollbackStagedCardRebind: () => {},
    sendUserMessage: (...a: any[]) => mocks.dm(...a),
    replyMessage: mocks.reply,
    extractLarkErrorShape: (err: unknown) => ({ message: err instanceof Error ? err.message : String(err) }),
  };
  const proxy = new Proxy(scope, {
    has: (_target, key) => key !== Symbol.unscopables,
    get: (target, key) => key in target ? target[key as string] : (globalThis as any)[key],
  });
  return new Function('scope', `with (scope) { ${code}; return handleCardActionAckSafe; }`)(proxy);
}
async function until(predicate: () => boolean): Promise<void> {
  const deadline = performance.now() + 5_000;
  while (!predicate() && performance.now() < deadline) {
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  expect(predicate()).toBe(true);
}
function click(): any {
  return { operator: { open_id: 'ou_other' }, context: { open_chat_id: source.chatId, open_message_id: source.messageId }, action: { value: { action: 'oncall_group_join' } } };
}
function dispatch(): Promise<any> {
  return dispatcher(click(), 'app', { handleCardAction: async (data: any, appId: string) => {
    const result = await handleOncallGroupAction(data, appId);
    handlerSettled = true;
    return result;
  } }).then(result => {
    // Simulate Lark completing the original click view when its callback is ACKed.
    order.push('ACK');
    visibleCard = originalCard;
    return result;
  });
}
function seed(options: { savedInvite?: boolean; legacyWithoutCard?: boolean } = {}): void {
  if (options.legacyWithoutCard) source = { ...source, sessionId: undefined, cardJson: undefined };
  groups.recordSource(source);
  groups.claim(source, 'ou_owner', { messageIds: [], cutoffMs: Date.now() - 25 * 60 * 60_000, forwardMode: 'none' });
  groups.finish(source, { status: 'succeeded', openChatId: 'oc_created', ...(options.savedInvite ? { inviteLink } : {}) }, groups.getRequest(source)!.attemptId);
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(new Date('2026-11-01T00:00:00Z'));
  dir = mkdtempSync(join(tmpdir(), 'oncall-join-ack-'));
  vi.stubEnv('SESSION_DATA_DIR', dir);
  groups = new OncallGroupStore(dir);
  source = { appId: 'app', sessionId: 'session', chatId: 'oc_source', messageId: 'om_reply', questionId: 'om_question', answer: 'fixture', cardJson: originalCard };
  order = []; visibleCard = originalCard; handlerSettled = false;
  mocks.invite.mockReset().mockResolvedValue(inviteLink);
  mocks.patch.mockReset().mockImplementation(async (_app: string, _message: string, card: string) => { order.push('PATCH'); visibleCard = card; });
  mocks.reply.mockReset().mockImplementation(async () => { order.push('REPLY'); return 'om_synthetic'; });
  mocks.dm.mockReset().mockResolvedValue('om_dm');
  dispatcher = loadAckDispatcher();
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

describe('Oncall join callback ACK ordering', () => {
  it('patches a fast existing invitation after ACK so callback completion cannot restore the old button', async () => {
    seed({ savedInvite: true });
    const result = await dispatch();
    expect(result.toast.type).toBe('success');
    expect(order).toEqual(['ACK']);
    await vi.advanceTimersByTimeAsync(0);
    await until(() => groups.getRequest(source)?.cardRefreshPending === false);
    expect(order).toEqual(['ACK', 'PATCH']);
    expect(visibleCard).toContain(inviteLink);
    expect(mocks.invite).not.toHaveBeenCalled();
  });
  it('sends the legacy invitation reply after ACK when no card snapshot exists', async () => {
    seed({ savedInvite: true, legacyWithoutCard: true });
    await dispatch();
    expect(order).toEqual(['ACK']);
    await vi.advanceTimersByTimeAsync(0);
    await until(() => order.includes('REPLY'));
    expect(order).toEqual(['ACK', 'REPLY']);
    expect(mocks.reply).toHaveBeenCalledWith('app', source.messageId, expect.stringContaining(inviteLink), 'text', true);
    expect(mocks.patch).not.toHaveBeenCalled();
  });
  it('keeps the patch after ACK when invite preparation exceeds the callback deadline', async () => {
    seed();
    let release!: (value: string) => void;
    mocks.invite.mockReturnValueOnce(new Promise<string>(resolve => { release = resolve; }));
    const result = dispatch();
    await until(() => mocks.invite.mock.calls.length === 1);
    await vi.advanceTimersByTimeAsync(resolveCardActionAckTimeoutMs(undefined));
    await result;
    expect(order).toEqual(['ACK']);
    release(inviteLink);
    await until(() => handlerSettled);
    await vi.advanceTimersByTimeAsync(0);
    await until(() => order.includes('PATCH'));
    expect(order).toEqual(['ACK', 'PATCH']);
    expect(groups.getRequest(source)?.inviteLink).toBe(inviteLink);
  });
  it('retains pending card repair after a post-ACK patch failure and retries the existing group', async () => {
    seed({ savedInvite: true });
    mocks.patch.mockImplementationOnce(async () => { order.push('PATCH'); throw Error('PATCH unavailable'); });
    await dispatch();
    expect(order).toEqual(['ACK']);
    await vi.advanceTimersByTimeAsync(0);
    await until(() => mocks.warn.mock.calls.length > 0);
    expect(groups.getRequest(source)).toMatchObject({ status: 'succeeded', inviteLink, cardRefreshPending: true });
    await retryPendingOncallHandoffs('app');
    expect(groups.getRequest(source)?.cardRefreshPending).toBe(false);
    expect(mocks.patch).toHaveBeenCalledTimes(2);
    expect(mocks.invite).not.toHaveBeenCalled();
    expect(groups.claim(source)).toBe(false);
  });
  it('does not DM the restricted-merge status after ACK when the card already shows it', async () => {
    const previousEnabled = mocks.bot.config.oncallGroup.enabled;
    mocks.bot.config.oncallGroup.enabled = true;
    try {
      groups.recordSource(source);
      groups.claim(source, 'ou_owner', { messageIds: [], cutoffMs: Date.now() - 60_000, forwardMode: 'individual' });
      groups.finish(source, {
        status: 'succeeded', openChatId: 'oc_created', inviteLink,
        forwardMode: 'individual', handoffError: 'restricted_merge',
      }, groups.getRequest(source)!.attemptId);

      // Hold the card refresh open past the ACK budget so the wrapper takes the
      // slow post-ACK fallback branch.
      let releasePatch!: () => void;
      mocks.patch.mockImplementationOnce(async (_app: string, _message: string, card: string) => {
        await new Promise<void>(resolve => { releasePatch = resolve; });
        order.push('PATCH');
        visibleCard = card;
      });

      const event = {
        operator: { open_id: 'ou_owner' },
        context: { open_chat_id: source.chatId, open_message_id: source.messageId },
        action: { value: { action: 'oncall_group_forward' } },
      };
      const call = dispatcher(event, 'app', {
        handleCardAction: async (data: any, appId: string) => {
          const result = await handleOncallGroupAction(data, appId);
          handlerSettled = true;
          return result;
        },
      });
      await until(() => mocks.patch.mock.calls.length > 0);
      await vi.advanceTimersByTimeAsync(resolveCardActionAckTimeoutMs(undefined));
      await expect(call).resolves.toMatchObject({ toast: { type: 'info' } });

      releasePatch();
      await until(() => handlerSettled);
      await vi.advanceTimersByTimeAsync(20);

      // The in-place card refresh already renders the exact restricted-merge line.
      expect(visibleCard).toContain('对话含受限消息，无法合并转交');
      // The generic slow-toast fallback must not duplicate it as a DM or reply.
      expect(mocks.dm).not.toHaveBeenCalled();
      expect(mocks.reply).not.toHaveBeenCalled();
    } finally {
      mocks.bot.config.oncallGroup.enabled = previousEnabled;
    }
  });

  it.each([
    { label: 'a normal patch failure', error: new Error('patch unavailable') },
    { label: 'an expired card', error: Object.assign(new Error('card expired'), { name: 'MessageUpdateExpiredError' }) },
  ])('still DMs the restricted-merge status after ACK when the slow refresh hits $label', async ({ error }) => {
    const previousEnabled = mocks.bot.config.oncallGroup.enabled;
    mocks.bot.config.oncallGroup.enabled = true;
    try {
      groups.recordSource(source);
      groups.claim(source, 'ou_owner', { messageIds: [], cutoffMs: Date.now() - 60_000, forwardMode: 'individual' });
      groups.finish(source, {
        status: 'succeeded', openChatId: 'oc_created', inviteLink,
        forwardMode: 'individual', handoffError: 'restricted_merge',
      }, groups.getRequest(source)!.attemptId);

      // Hold the patch past the ACK budget, then fail it — the card never shows
      // the status line, so the generic fallback must still reach the operator.
      let failPatch!: (err: unknown) => void;
      mocks.patch.mockImplementationOnce(() => new Promise((_resolve, reject) => { failPatch = reject; }));

      const event = {
        operator: { open_id: 'ou_owner' },
        context: { open_chat_id: source.chatId, open_message_id: source.messageId },
        action: { value: { action: 'oncall_group_forward' } },
      };
      const call = dispatcher(event, 'app', {
        handleCardAction: async (data: any, appId: string) => {
          const result = await handleOncallGroupAction(data, appId);
          handlerSettled = true;
          return result;
        },
      });
      await until(() => mocks.patch.mock.calls.length > 0);
      await vi.advanceTimersByTimeAsync(resolveCardActionAckTimeoutMs(undefined));
      await expect(call).resolves.toMatchObject({ toast: { type: 'info' } });

      failPatch(error);
      await until(() => handlerSettled);
      await vi.advanceTimersByTimeAsync(20);

      expect(visibleCard).not.toContain('对话含受限消息，无法合并转交');
      await until(() => mocks.dm.mock.calls.length > 0);
      expect(mocks.dm).toHaveBeenCalledWith('app', 'ou_owner', '对话含受限消息，无法合并转交', 'text');
      expect(mocks.reply).not.toHaveBeenCalled();
    } finally {
      mocks.bot.config.oncallGroup.enabled = previousEnabled;
    }
  });

  it('does not DM when the legacy PATCH succeeded but markCardsRefreshed then fails', async () => {
    const previousEnabled = mocks.bot.config.oncallGroup.enabled;
    mocks.bot.config.oncallGroup.enabled = true;
    const markSpy = vi.spyOn(OncallGroupStore.prototype, 'markCardsRefreshed').mockImplementation(() => {
      throw new Error('disk full');
    });
    try {
      groups.recordSource(source);
      groups.claim(source, 'ou_owner', { messageIds: [], cutoffMs: Date.now() - 60_000, forwardMode: 'individual' });
      groups.finish(source, {
        status: 'succeeded', openChatId: 'oc_created', inviteLink,
        forwardMode: 'individual', handoffError: 'restricted_merge',
      }, groups.getRequest(source)!.attemptId);

      let releasePatch!: () => void;
      mocks.patch.mockImplementationOnce(async (_app: string, _message: string, card: string) => {
        await new Promise<void>(resolve => { releasePatch = resolve; });
        order.push('PATCH');
        visibleCard = card;
      });

      const event = {
        operator: { open_id: 'ou_owner' },
        context: { open_chat_id: source.chatId, open_message_id: source.messageId },
        action: { value: { action: 'oncall_group_forward' } },
      };
      const call = dispatcher(event, 'app', {
        handleCardAction: async (data: any, appId: string) => {
          const result = await handleOncallGroupAction(data, appId);
          handlerSettled = true;
          return result;
        },
      });
      await until(() => mocks.patch.mock.calls.length > 0);
      await vi.advanceTimersByTimeAsync(resolveCardActionAckTimeoutMs(undefined));
      await expect(call).resolves.toMatchObject({ toast: { type: 'info' } });

      releasePatch();
      await until(() => handlerSettled);
      await vi.advanceTimersByTimeAsync(20);

      expect(visibleCard).toContain('对话含受限消息，无法合并转交');
      expect(markSpy).toHaveBeenCalled();
      // The card already shows the line; the post-patch bookkeeping failure must
      // not surface as a duplicate DM.
      expect(mocks.dm).not.toHaveBeenCalled();
      expect(mocks.reply).not.toHaveBeenCalled();
    } finally {
      markSpy.mockRestore();
      mocks.bot.config.oncallGroup.enabled = previousEnabled;
    }
  });

  it('does not DM when the unified reply-card PATCH succeeded but its final record write fails', async () => {
    const previousEnabled = mocks.bot.config.oncallGroup.enabled;
    mocks.bot.config.oncallGroup.enabled = true;
    const replyStore = new TurnReplyCardStore(dir);
    const key = { larkAppId: 'app', sessionId: 'session', turnId: 'om_question', dispatchAttempt: undefined };
    const record = replyStore.prepareSync(key as any, { mode: 'unified', chatId: source.chatId, rootId: source.rootId, nativeCot: false } as any);
    record.messageId = source.messageId;
    (replyStore as any).write(key, record);

    const proto = TurnReplyCardStore.prototype as any;
    const originalWrite = proto.write;
    const writeSpy = vi.spyOn(TurnReplyCardStore.prototype as any, 'write').mockImplementation(function (this: any, k: any, r: any) {
      // The pendingPatch write happens before PATCH; only the post-PATCH final
      // record write is allowed to fail (the card is already visibly updated).
      if (mocks.patch.mock.calls.length > 0) throw new Error('final record write failed');
      return originalWrite.call(this, k, r);
    });

    try {
      groups.recordSource(source);
      groups.claim(source, 'ou_owner', { messageIds: [], cutoffMs: Date.now() - 60_000, forwardMode: 'individual' });
      groups.finish(source, {
        status: 'succeeded', openChatId: 'oc_created', inviteLink,
        forwardMode: 'individual', handoffError: 'restricted_merge',
      }, groups.getRequest(source)!.attemptId);

      let releasePatch!: () => void;
      mocks.patch.mockImplementationOnce(() => new Promise<void>(resolve => { releasePatch = resolve; }));

      const event = {
        operator: { open_id: 'ou_owner' },
        context: { open_chat_id: source.chatId, open_message_id: source.messageId },
        action: { value: { action: 'oncall_group_forward' } },
      };
      const call = dispatcher(event, 'app', {
        handleCardAction: async (data: any, appId: string) => {
          const result = await handleOncallGroupAction(data, appId);
          handlerSettled = true;
          return result;
        },
      });
      await until(() => mocks.patch.mock.calls.length > 0);
      await vi.advanceTimersByTimeAsync(resolveCardActionAckTimeoutMs(undefined));
      await expect(call).resolves.toMatchObject({ toast: { type: 'info' } });

      releasePatch();
      await until(() => handlerSettled);
      await vi.advanceTimersByTimeAsync(20);

      expect(mocks.patch).toHaveBeenCalled();
      expect(mocks.dm).not.toHaveBeenCalled();
      expect(mocks.reply).not.toHaveBeenCalled();
    } finally {
      writeSpy.mockRestore();
      mocks.bot.config.oncallGroup.enabled = previousEnabled;
    }
  });

  it('does not DM when mark succeeded but the post-mark status read fails', async () => {
    const previousEnabled = mocks.bot.config.oncallGroup.enabled;
    mocks.bot.config.oncallGroup.enabled = true;
    const originalMark = OncallGroupStore.prototype.markCardsRefreshed;
    const originalGet = OncallGroupStore.prototype.getRequest;
    let markDone = false;
    let readFailedOnce = false;
    const markSpy = vi.spyOn(OncallGroupStore.prototype, 'markCardsRefreshed').mockImplementation(function (this: unknown, ...args: any[]) {
      markDone = true;
      return originalMark.apply(this, args);
    });
    const getSpy = vi.spyOn(OncallGroupStore.prototype, 'getRequest').mockImplementation(function (this: unknown, ...args: any[]) {
      // Fail only the read inside refresh's log condition, right after mark lands.
      if (markDone && !readFailedOnce) {
        readFailedOnce = true;
        throw new Error('status read failed');
      }
      return originalGet.apply(this, args);
    });

    try {
      groups.recordSource(source);
      groups.claim(source, 'ou_owner', { messageIds: [], cutoffMs: Date.now() - 60_000, forwardMode: 'individual' });
      groups.finish(source, {
        status: 'succeeded', openChatId: 'oc_created', inviteLink,
        forwardMode: 'individual', handoffError: 'restricted_merge',
      }, groups.getRequest(source)!.attemptId);

      let releasePatch!: () => void;
      mocks.patch.mockImplementationOnce(async (_app: string, _message: string, card: string) => {
        await new Promise<void>(resolve => { releasePatch = resolve; });
        order.push('PATCH');
        visibleCard = card;
      });

      const event = {
        operator: { open_id: 'ou_owner' },
        context: { open_chat_id: source.chatId, open_message_id: source.messageId },
        action: { value: { action: 'oncall_group_forward' } },
      };
      const call = dispatcher(event, 'app', {
        handleCardAction: async (data: any, appId: string) => {
          const result = await handleOncallGroupAction(data, appId);
          handlerSettled = true;
          return result;
        },
      });
      await until(() => mocks.patch.mock.calls.length > 0);
      await vi.advanceTimersByTimeAsync(resolveCardActionAckTimeoutMs(undefined));
      await expect(call).resolves.toMatchObject({ toast: { type: 'info' } });

      releasePatch();
      await until(() => handlerSettled);
      await vi.advanceTimersByTimeAsync(20);

      expect(visibleCard).toContain('对话含受限消息，无法合并转交');
      expect(markSpy).toHaveBeenCalled();
      expect(readFailedOnce).toBe(true);
      // The post-mark read failure must not strip the PATCH-success outcome.
      expect(mocks.dm).not.toHaveBeenCalled();
      expect(mocks.reply).not.toHaveBeenCalled();
    } finally {
      getSpy.mockRestore();
      markSpy.mockRestore();
      mocks.bot.config.oncallGroup.enabled = previousEnabled;
    }
  });
});
