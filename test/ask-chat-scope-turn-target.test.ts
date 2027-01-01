import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const WAIT_FOR_OPTS = { timeout: 5_000, interval: 50 } as const;

const clientMocks = vi.hoisted(() => ({
  replyMessage: vi.fn(async () => 'om_inline_reply'),
  sendMessage: vi.fn(async () => 'om_inline_outer'),
  updateMessage: vi.fn(async () => undefined),
  uploadFile: vi.fn(async () => 'file_key_inline'),
}));

vi.mock('../src/im/lark/client.js', async () => {
  const actual = await vi.importActual<any>('../src/im/lark/client.js');
  return {
    ...actual,
    replyMessage: clientMocks.replyMessage,
    sendMessage: clientMocks.sendMessage,
    updateMessage: clientMocks.updateMessage,
    uploadFile: clientMocks.uploadFile,
  };
});

import { config } from '../src/config.js';
import { registerBot } from '../src/bot-registry.js';
import { replyCardAskTarget } from '../src/core/turn-reply-ask.js';
import { TurnReplyCardStore } from '../src/services/turn-reply-card.js';

import {
  _resetForTest,
  explicitAskSnapshot,
  listPendingAsksByAnchor,
  registerHostAsk,
  setCanTalkChecker,
  setCardDispatcher,
  setExplicitAskSessionChecker,
  submitCustomReply,
} from '../src/core/ask-broker.js';
import { askResponseBody, noWaitUnsupportedReason, parseAskBody, registerAskForResponse, verifiedAskMention } from '../src/core/ask-api.js';
import { authorizeSessionScopedIpc, bindSessionScopedIpcIdentity } from '../src/core/daemon-ipc-session-auth.js';
import { createExplicitAskContinuation, explicitAskOriginIsLive, explicitAskSessionBound } from '../src/core/explicit-ask-continuation.js';
import { frozenReplyContextForTurn } from '../src/core/reply-target.js';
import { isExistingTopicReply } from '../src/im/lark/topic-root-context.js';
import { isRetryableLarkError } from '../src/im/lark/api-gate.js';
import { createLarkAskCardDispatcher } from '../src/im/lark/ask-card.js';
import { isSilentMessageListenerSession } from '../src/core/message-listener-silence.js';
import { resolveAskDeliveryRoute } from '../src/core/native-gateway-ask-dispatch.js';
import { productionConst } from './helpers/codex-async-answer-function-harness.js';
import { captureCodexAsyncAskOrigin } from '../src/core/codex-async-ask-origin.js';
import { codexAsyncAnswerNeedsRawInput, codexAsyncAskOriginEligible } from '../src/services/codex-async-user-input.js';
import * as sessionControllers from '../src/core/session-controller.js';
import { SessionContractStore } from '../src/services/session-contract-store.js';
import type { DaemonSession } from '../src/core/types.js';
import { NATIVE_STANDALONE_ASK_ORIGIN, pickAskCardShell } from '../src/core/ask-types.js';
import { isHookPermissionAsk } from '../src/core/ask-hook/types.js';
import { getHookAdapter } from '../src/core/ask-hook/registry.js';

// 执行 daemon.ts 里真实的 handleAskRequest，配真实 broker / 显式 ask 回执 / 飞书发卡器，
// 只把飞书发送接口换成记录器：断言卡片实际发到哪、文字答复能否结算。
const APP = 'cli_chat_scope_ask';
const CHAT = 'oc_chat_fixture';
const ROOT = 'om_root_fixture';
const TURN = 'om_turn_fixture';

type Ds = ReturnType<typeof chatScopeSession>;

function chatScopeSession(session: Record<string, unknown>, turnId = TURN) {
  return {
    larkAppId: APP, chatId: CHAT, chatType: 'group' as const, scope: 'chat' as const,
    session: { sessionId: 'sess-chat-scope', scope: 'chat', chatId: CHAT, rootMessageId: CHAT, ...session } as any,
    worker: { killed: false }, workerGeneration: 1,
    managedTurnOrigin: { turnId, dispatchAttempt: 1 },
  };
}

function askBody(originTurnId: string, extra: Record<string, unknown> = {}) {
  return {
    sessionId: 'sess-chat-scope', chatId: CHAT, larkAppId: APP, rootMessageId: null,
    prompt: '是否继续？', options: [{ key: 'yes', label: 'yes' }, { key: 'no', label: 'no' }], timeoutMs: 60_000,
    originKind: 'explicit', requestId: `req-${originTurnId}`, originTurnId, originDispatchAttempt: 1, ...extra,
  };
}

describe('chat-scope 会话里 ask 卡片跟随发起 turn 的冻结回复目标', () => {
  let dir: string;
  let prevDataDir: string;
  let continuation: ReturnType<typeof createExplicitAskContinuation>;
  const sent: Array<{ via: 'reply' | 'send'; target: string }> = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ask-chat-scope-'));
    prevDataDir = config.session.dataDir;
    config.session.dataDir = dir;
    sent.length = 0;
    clientMocks.replyMessage.mockClear();
    clientMocks.sendMessage.mockClear();
    clientMocks.updateMessage.mockClear();
    clientMocks.uploadFile.mockClear();
    registerBot({ larkAppId: APP, larkAppSecret: 's', cliId: 'claude-code' });
    setCanTalkChecker(() => true);
    setCardDispatcher(createLarkAskCardDispatcher({
      replyMessage: (async (_app: string, root: string) => { sent.push({ via: 'reply', target: root }); return `om_card_${sent.length}`; }) as any,
      sendMessage: (async (_app: string, chat: string) => { sent.push({ via: 'send', target: chat }); return `om_card_${sent.length}`; }) as any,
    }));
    continuation = createExplicitAskContinuation({
      dir, appId: APP, register: registerHostAsk,
      canResume: () => false, dispatch: async () => false, onError: () => {},
    });
  });
  afterEach(() => {
    _resetForTest();
    config.session.dataDir = prevDataDir;
    rmSync(dir, { recursive: true, force: true });
  });

  function post(ds: Ds, body: Record<string, unknown>, dependencies: Record<string, unknown> = {}) {
    const responses: Array<{ status: number; payload: any }> = [];
    const handler = productionConst('src/daemon.ts', 'handleAskRequest', {
      readJsonBody: async () => body,
      jsonRes: (_res: unknown, status: number, payload: unknown) => { responses.push({ status, payload }); },
      parseAskBody,
      NATIVE_STANDALONE_ASK_ORIGIN,
      pickAskCardShell,
      isHookPermissionAsk, getHookAdapter,
      findActiveBySessionId: (id: string) => id === ds.session.sessionId ? ds : undefined,
      shouldReturnAskStartupNotReady: () => false,
      isTrustedHostIpcRequest: () => true,
      authorizeSessionScopedIpc,
      bindSessionScopedIpcIdentity,
      larkTransportEnabled: () => true,
      resolveAskDeliveryRoute,
      isNativeGatewayCoreProcess: () => false,
      isSilentMessageListenerSession,
      getBot: () => ({ config: { apiOnly: false, cliId: 'codex-app' } }),
      resolveDocumentAskDelivery: async () => undefined,
      captureRoutingGeneration: () => ({}),
      isCurrentRoutingGeneration: () => true,
      replyCardAskTarget: () => undefined,
      // handleAskRequest evaluates the TUI raw-input gate before any branch;
      // bind the production functions so every post() call shares stubs that
      // cannot drift from src/services/codex-async-user-input.ts.
      codexAsyncAnswerNeedsRawInput,
      codexAsyncAskOriginEligible,
      getSessionPersistentBackendType: () => 'tmux',
      explicitAskContinuation: continuation,
      explicitAskOriginIsLive,
      registerAskForResponse,
      askResponseBody,
      localeForBot: () => 'zh',
      verifiedAskMention,
      getMessageDetail: async (_appId: string, messageId: string) => ({ items: [{ message_id: messageId, chat_id: CHAT }] }),
      isExistingTopicReply,
      isRetryableLarkError,
      noWaitUnsupportedReason,
      isKnownPeerBot: () => false,
      isHumanOpenId: async () => true,
      frozenReplyContextForTurn,
      activeSessions: new Map([['k', ds]]),
      logger: { info: () => {}, warn: () => {}, debug: () => {} },
      ...dependencies,
    });
    const done: Promise<void> = handler({}, { destroyed: false, once: () => {}, off: () => {} });
    return { done, responses };
  }

  it('forces a standalone card for --no-wait so the ask survives turn finalization', async () => {
    const ds = chatScopeSession({ status: 'active' });
    const captured: any[] = [];
    const fakeContinuation = {
      registerPending: async (input: any) => {
        captured.push(input);
        return { status: 'pending', requestId: input.requestId, askId: 'ask-x', cardMessageId: 'om_x' };
      },
    };
    const { done, responses } = post(ds, askBody(TURN, { noWait: true }), {
      noWaitUnsupportedReason,
      // Even when the normal inline reply-card target would be used, no-wait
      // must strip it so the card is standalone and stays actionable.
      replyCardAskTarget: () => ({ turnId: TURN, dispatchAttempt: 1 }),
      explicitAskContinuation: fakeContinuation as any,
    });
    await done;
    expect(responses).toEqual([{ status: 200, payload: expect.objectContaining({ status: 'pending' }) }]);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.replyCardTarget).toBeUndefined();
  });

  it.each(['none', 'document lookup', 'before registration', 'waiting for answer', 'pending reservation'])(
    'routes a native question with no legacy thread mirror; replaces runtime during %s', async replace => {
    const ds = chatScopeSession({ status: 'active', workerGeneration: 1, cliId: 'codex-app' });
    const store = new SessionContractStore(dir, APP);
    const controller = new sessionControllers.SessionController(ds as unknown as DaemonSession, store);
    const lookup = vi.spyOn(sessionControllers, 'controllerForSession').mockReturnValue(controller);
    try {
      const { worker } = controller.bindWorker(1);
      const bind = (binding: string, physicalId: string) => {
        controller.reserveBinding(binding, worker);
        return controller.bindRuntime(binding, worker, { backend: 'tmux', physicalId,
          proof: 'process_start', nativeSessionId: 'thread-current' });
      };
      bind('current', '10:100');
      const deliveryChecks: boolean[] = [];
      const { done, responses } = post(ds, askBody(TURN, {
        originKind: 'native-user-input-async', requestId: 'question-item',
        asyncUserInput: { threadId: 'thread-current', nativeTurnId: 'native-turn', itemId: 'question-item' },
      }), {
        isCodexAppCliId: (id: string) => id === 'codex-app', captureCodexAsyncAskOrigin,
        asyncAskAudience: () => ({ kind: 'human', answererOpenId: 'ou_user' }),
        localeForBot: () => 'zh', tr: (key: string) => key, notifyAsyncAsk: vi.fn(),
        resolveDocumentAskDelivery: async () => {
          if (replace === 'document lookup') bind('replacement', '11:101');
          // 替代运行时只预留（starting、无 identity）：activeRuntime 仍是旧的，
          // 只有 hasPendingRuntimeReplacement 能识别这个换代窗口。
          if (replace === 'pending reservation') controller.reserveBinding('replacement', worker);
          return undefined;
        },
        verifiedAskMention: async () => {
          if (replace === 'before registration') bind('replacement', '11:101');
          return undefined;
        },
        deliverCodexAsyncAnswer: async (_identity: unknown, _questions: unknown, _result: unknown, deps: { isCurrent(): boolean }) => {
          deliveryChecks.push(deps.isCurrent()); return deps.isCurrent();
        },
      });
      if (replace === 'document lookup' || replace === 'before registration' || replace === 'pending reservation') {
        await done;
        expect(sent).toHaveLength(0);
        expect(responses.at(-1)).toMatchObject({ status: 409 });
        return;
      }
      await vi.waitFor(() => expect(sent).toEqual([{ via: 'send', target: CHAT }]), WAIT_FOR_OPTS);
      expect(ds.session.cliSessionId).toBeUndefined();
      if (replace === 'waiting for answer') bind('replacement', '11:101');
      const [pending] = listPendingAsksByAnchor({ larkAppId: APP, chatId: CHAT, anchor: CHAT });
      expect(submitCustomReply({ askId: pending!.askId, by: 'ou_user', text: '继续' })).toBe('accepted');
      await done;
      expect(deliveryChecks).toEqual([replace === 'none']);
    } finally {
      lookup.mockRestore(); store.close();
    }
  });

  it('rejects a standalone native question without a request identity before registering a card', async () => {
    const ds = chatScopeSession({ status: 'active', workerGeneration: 1, cliId: 'traex' });
    const { done, responses } = post(ds, askBody(TURN, {
      originKind: NATIVE_STANDALONE_ASK_ORIGIN,
      requestId: undefined,
    }));
    await vi.waitFor(() => expect(responses.length + sent.length).toBeGreaterThan(0), WAIT_FOR_OPTS);
    expect(responses).toHaveLength(1);
    expect(responses[0]).toMatchObject({ status: 409, payload: { ok: false } });
    expect(sent).toEqual([]);
    expect(listPendingAsksByAnchor({ larkAppId: APP, chatId: CHAT, anchor: CHAT })).toEqual([]);
    await done;
  });

  it('rejects a native question whose threadId does not match the live runtime', async () => {
    const ds = chatScopeSession({ status: 'active', workerGeneration: 1, cliId: 'codex-app' });
    const store = new SessionContractStore(dir, APP);
    const controller = new sessionControllers.SessionController(ds as unknown as DaemonSession, store);
    const lookup = vi.spyOn(sessionControllers, 'controllerForSession').mockReturnValue(controller);
    try {
      const { worker } = controller.bindWorker(1);
      controller.reserveBinding('current', worker);
      controller.bindRuntime('current', worker, { backend: 'tmux', physicalId: '10:100',
        proof: 'process_start', nativeSessionId: 'thread-current' });
      const { done, responses } = post(ds, askBody(TURN, {
        originKind: 'native-user-input-async', requestId: 'question-item',
        asyncUserInput: { threadId: 'thread-other', nativeTurnId: 'native-turn', itemId: 'question-item' },
      }), {
        isCodexAppCliId: (id: string) => id === 'codex-app', captureCodexAsyncAskOrigin,
        asyncAskAudience: () => ({ kind: 'human', answererOpenId: 'ou_user' }),
        localeForBot: () => 'zh', tr: (key: string) => key, notifyAsyncAsk: vi.fn(),
      });
      await done;
      expect(sent).toHaveLength(0);
      expect(responses.at(-1)).toMatchObject({ status: 409 });
    } finally {
      lookup.mockRestore(); store.close();
    }
  });

  // daemon 重启后 worker 热重连仍在 tmux 里的 runner：同一个进程（pid + 启动时间）换了新 worker、
  // 新运行时，但 runner 已确认过的 thread 标记不会重发，新运行时没有 native id。
  // 先认运行时自己的 native id，再认同一进程更早记下的，都没有才看会话记录的 cliSessionId。
  const warmReattachCases: Array<{ title: string; previous?: { physicalId: string; native?: string };
    switched?: string; current?: string; mirror?: string; routes: boolean }> = [
    { title: 'routes a warm-reattached runner by the thread its process recorded before the restart, even with no session mirror',
      previous: { physicalId: '10:100', native: 'thread-current' }, routes: true },
    { title: 'routes a warm-reattached runner by its recorded thread over a stale session mirror',
      previous: { physicalId: '10:100', native: 'thread-current' }, mirror: 'thread-old', routes: true },
    { title: 'rejects a warm-reattached runner whose process recorded another thread, even if the session mirror matches',
      previous: { physicalId: '10:100', native: 'thread-old' }, mirror: 'thread-current', routes: false },
    { title: 'routes by the latest thread its process recorded when it recorded more than one',
      previous: { physicalId: '10:100', native: 'thread-old' }, switched: 'thread-current', routes: true },
    { title: 'falls back to the session mirror when only another process recorded a native thread',
      previous: { physicalId: '9:90', native: 'thread-old' }, mirror: 'thread-current', routes: true },
    { title: 'falls back to the session mirror for a runtime whose process never recorded a native thread',
      mirror: 'thread-current', routes: true },
    { title: 'rejects a runtime with no recorded native thread when the session mirror differs',
      mirror: 'thread-old', routes: false },
    { title: "rejects when the runtime's own native id differs even though the session mirror matches",
      current: 'thread-new', mirror: 'thread-current', routes: false },
  ];
  for (const c of warmReattachCases) it(c.title, async () => {
    const ds = chatScopeSession({ status: 'active', workerGeneration: 1, cliId: 'codex-app', cliSessionId: c.mirror });
    const store = new SessionContractStore(dir, APP);
    const controller = new sessionControllers.SessionController(ds as unknown as DaemonSession, store);
    const lookup = vi.spyOn(sessionControllers, 'controllerForSession').mockReturnValue(controller);
    try {
      let { worker } = controller.bindWorker(1);
      if (c.previous) {
        controller.reserveBinding('before-restart', worker);
        controller.bindRuntime('before-restart', worker, { backend: 'tmux', physicalId: c.previous.physicalId, proof: 'process_start',
          ...(c.previous.native ? { nativeSessionId: c.previous.native } : {}) });
        if (c.switched) {
          // 同一进程里换了 thread：worker 为新 native id 起新绑定。
          controller.reserveBinding('switched-thread', worker);
          controller.bindRuntime('switched-thread', worker, { backend: 'tmux', physicalId: c.previous.physicalId,
            proof: 'process_start', nativeSessionId: c.switched });
        }
        controller.workerLost(worker);
        worker = controller.bindWorker(2).worker;
        Object.assign(ds, { worker: { killed: false }, workerGeneration: 2 });
        ds.session.workerGeneration = 2;
      }
      controller.reserveBinding('current', worker);
      controller.bindRuntime('current', worker, { backend: 'tmux', physicalId: '10:100', proof: 'process_start',
        ...(c.current ? { nativeSessionId: c.current } : {}) });
      const deliveryChecks: boolean[] = [];
      const { done, responses } = post(ds, askBody(TURN, {
        originKind: 'native-user-input-async', requestId: 'question-item',
        asyncUserInput: { threadId: 'thread-current', nativeTurnId: 'native-turn', itemId: 'question-item' },
      }), {
        isCodexAppCliId: (id: string) => id === 'codex-app', captureCodexAsyncAskOrigin,
        asyncAskAudience: () => ({ kind: 'human', answererOpenId: 'ou_user' }),
        localeForBot: () => 'zh', tr: (key: string) => key, notifyAsyncAsk: vi.fn(),
        deliverCodexAsyncAnswer: async (_identity: unknown, _questions: unknown, _result: unknown, deps: { isCurrent(): boolean }) => {
          deliveryChecks.push(deps.isCurrent()); return deps.isCurrent();
        },
      });
      if (!c.routes) {
        await vi.waitFor(() => expect(responses.at(-1)).toMatchObject({ status: 409 }), WAIT_FOR_OPTS);
        expect(sent).toHaveLength(0);
        await done;
        return;
      }
      await vi.waitFor(() => expect(sent).toEqual([{ via: 'send', target: CHAT }]), WAIT_FOR_OPTS);
      const [pending] = listPendingAsksByAnchor({ larkAppId: APP, chatId: CHAT, anchor: CHAT });
      expect(submitCustomReply({ askId: pending!.askId, by: 'ou_user', text: '继续' })).toBe('accepted');
      await done;
      expect(deliveryChecks).toEqual([true]);
    } finally {
      lookup.mockRestore(); store.close();
    }
  });

  it('freezes the worker generation: a later rotation invalidates the captured origin', () => {
    const ds = chatScopeSession({ status: 'active', workerGeneration: 1, cliId: 'codex-app' });
    const store = new SessionContractStore(dir, APP);
    const controller = new sessionControllers.SessionController(ds as unknown as DaemonSession, store);
    const lookup = vi.spyOn(sessionControllers, 'controllerForSession').mockReturnValue(controller);
    try {
      const { worker } = controller.bindWorker(1);
      controller.reserveBinding('current', worker);
      controller.bindRuntime('current', worker, { backend: 'tmux', physicalId: '10:100',
        proof: 'process_start', nativeSessionId: 'thread-current' });
      const isCurrent = captureCodexAsyncAskOrigin(ds, 'thread-current');
      expect(typeof isCurrent).toBe('function');
      expect(isCurrent!()).toBe(true);
      // reserveWorkerGeneration 在新 worker 的 contract bindWorker 之前就推进 ds 代次。
      ds.workerGeneration = 2;
      ds.session.workerGeneration = 2;
      expect(isCurrent!()).toBe(false);
    } finally {
      lookup.mockRestore(); store.close();
    }
  });

  /** 等卡片发出，再用 chat-scope 折叠路径的锚点（chatId）以文字作答。 */
  async function cardThenTextAnswer(ds: Ds, body: Record<string, unknown>) {
    const before = sent.length;
    const { done, responses } = post(ds, body);
    await vi.waitFor(() => expect(sent.length).toBe(before + 1), WAIT_FOR_OPTS);
    const [pending] = listPendingAsksByAnchor({ larkAppId: APP, chatId: CHAT, anchor: CHAT });
    expect(pending).toBeDefined();
    expect(submitCustomReply({ askId: pending!.askId, by: 'ou_user', text: '继续' })).toBe('accepted');
    await done;
    expect(responses.at(-1)).toMatchObject({ status: 200, payload: { kind: 'answered', comment: '继续' } });
    return sent.at(-1);
  }

  it('冻结为话题的 turn：卡片回复进该话题，话题里的文字答复仍能结算', async () => {
    const ds = chatScopeSession({
      turnReplyContexts: { [TURN]: { target: { mode: 'thread', rootMessageId: ROOT }, inThread: false, sourceMessageId: TURN } },
      replyTargets: { [TURN]: { rootMessageId: ROOT, quoteOnly: false, updatedAt: new Date().toISOString() } },
    });
    expect(await cardThenTextAnswer(ds, askBody(TURN))).toEqual({ via: 'reply', target: ROOT });
  });

  it('内嵌 ask 也保留冻结话题供文字隔离，其他话题不会结算', async () => {
    const ds = chatScopeSession({
      turnReplyContexts: { [TURN]: { target: { mode: 'thread', rootMessageId: ROOT } } },
    });
    setCardDispatcher({ async send() { sent.push({ via: 'reply', target: ROOT }); return { messageId: 'om_inline' }; } });
    const { done, responses } = post(ds, askBody(TURN), { replyCardAskTarget: () => ({ turnId: TURN }) });
    await vi.waitFor(() => expect(sent).toHaveLength(1), WAIT_FOR_OPTS);
    const route = { larkAppId: APP, chatId: CHAT, anchor: CHAT };
    expect(listPendingAsksByAnchor({ ...route, messageRootId: 'om_other' })).toEqual([]);
    const [pending] = listPendingAsksByAnchor({ ...route, messageRootId: ROOT });
    expect(pending?.cardRootMessageId).toBe(ROOT);
    expect(submitCustomReply({ askId: pending!.askId, by: 'ou_user', text: '继续' })).toBe('accepted');
    await done;
    expect(responses.at(-1)).toMatchObject({ status: 200 });
  });

  it('P2: 真实 dispatcher + 真实 replyCardAskTarget + 回复卡尚无 messageId 时，内嵌 ask 首发进冻结话题且仅该话题可文字答复', async () => {
    const store = new TurnReplyCardStore(dir);
    await store.prepare(
      { larkAppId: APP, sessionId: 'sess-chat-scope', turnId: TURN, dispatchAttempt: 1 },
      { mode: 'unified', chatId: CHAT, rootId: CHAT },
    );
    expect(store.read({ larkAppId: APP, sessionId: 'sess-chat-scope', turnId: TURN, dispatchAttempt: 1 })?.messageId).toBeUndefined();

    const ds = {
      ...chatScopeSession({
        turnReplyContexts: { [TURN]: { target: { mode: 'thread', rootMessageId: ROOT } } },
      }),
      replyCardRunningTurnId: TURN,
    };
    setCardDispatcher(createLarkAskCardDispatcher());

    const draftlessBody = {
      sessionId: 'sess-chat-scope', chatId: CHAT, larkAppId: APP, rootMessageId: null,
      questions: [{ prompt: '是否继续？', allowCustom: false, multiSelect: false,
        options: [{ key: 'yes', label: 'yes' }, { key: 'no', label: 'no' }] }],
      timeoutMs: 60_000, originKind: 'explicit', requestId: `req-inline-real-${TURN}`,
      originTurnId: TURN, originDispatchAttempt: 1,
    };
    const { done, responses } = post(ds, draftlessBody, { replyCardAskTarget });
    const route = { larkAppId: APP, chatId: CHAT, anchor: CHAT };
    await vi.waitFor(() => {
      expect(listPendingAsksByAnchor({ ...route, messageRootId: ROOT })[0]?.cardMessageId).toBeDefined();
    }, WAIT_FOR_OPTS);

    expect(clientMocks.replyMessage).toHaveBeenCalledTimes(1);
    expect(clientMocks.replyMessage.mock.calls[0]?.[1]).toBe(ROOT);
    expect(clientMocks.sendMessage).not.toHaveBeenCalled();

    expect(listPendingAsksByAnchor({ ...route, messageRootId: null })).toEqual([]);
    expect(listPendingAsksByAnchor({ ...route, messageRootId: 'om_other' })).toEqual([]);
    const [pending] = listPendingAsksByAnchor({ ...route, messageRootId: ROOT });
    expect(pending?.cardRootMessageId).toBe(ROOT);
    expect(pending?.cardMessageId).toBe('om_inline_reply');
    expect(submitCustomReply({ askId: pending!.askId, by: 'ou_user', text: '继续' })).toBe('accepted');
    await done;
    expect(responses.at(-1)).toMatchObject({ status: 200, payload: { kind: 'answered', comment: '继续' } });
  });

  it('hook 发起的 ask 同样跟随话题落点', async () => {
    const ds = chatScopeSession({
      turnReplyContexts: { [TURN]: { target: { mode: 'thread', rootMessageId: ROOT } } },
    });
    expect(await cardThenTextAnswer(ds, askBody(TURN, { originKind: 'hook', requestId: 'hook-req' })))
      .toEqual({ via: 'reply', target: ROOT });
  });

  it('话题 A/B 交错：旧 turn 提问发到它自己的话题，不跟最新话题；群顶层 turn 与引用回复 turn 仍发群顶层', async () => {
    const ds = chatScopeSession({
      turnReplyContexts: {
        om_turn_a: { target: { mode: 'thread', rootMessageId: 'om_root_a' } },
        om_turn_top: { target: { mode: 'plain', chatId: CHAT } },
        om_turn_quote: { target: { mode: 'quote', rootMessageId: 'om_quoted' } },
        om_turn_b: { target: { mode: 'thread', rootMessageId: 'om_root_b' } },
      },
      currentReplyTarget: { rootMessageId: 'om_root_b', turnId: 'om_turn_b', updatedAt: new Date().toISOString() },
    }, 'om_turn_b');
    expect(await cardThenTextAnswer(ds, askBody('om_turn_a'))).toEqual({ via: 'reply', target: 'om_root_a' });
    expect(await cardThenTextAnswer(ds, askBody('om_turn_top'))).toEqual({ via: 'send', target: CHAT });
    expect(await cardThenTextAnswer(ds, askBody('om_turn_quote'))).toEqual({ via: 'send', target: CHAT });
  });

  it('只有 replyTargets 的 turn（如失败重试重建的 turn）按同一冻结口径回退到它的话题', async () => {
    const ds = chatScopeSession({
      replyTargets: { om_turn_retry: { rootMessageId: ROOT, updatedAt: new Date().toISOString() } },
    }, 'om_turn_retry');
    expect(await cardThenTextAnswer(ds, askBody('om_turn_retry'))).toEqual({ via: 'reply', target: ROOT });
  });

  it('发卡位置不属于显式 ask 的调用身份：turn 记录被淘汰后同一调用重连仍拿到原答案', async () => {
    const ds = chatScopeSession({
      turnReplyContexts: { [TURN]: { target: { mode: 'thread', rootMessageId: ROOT } } },
      replyTargets: { [TURN]: { rootMessageId: ROOT, updatedAt: new Date().toISOString() } },
    });
    await cardThenTextAnswer(ds, askBody(TURN));
    ds.session.turnReplyContexts = {};
    ds.session.replyTargets = {};
    const { done, responses } = post(ds, askBody(TURN));
    await done;
    expect(responses).toEqual([{ status: 200, payload: expect.objectContaining({ kind: 'answered', comment: '继续' }) }]);
    expect(sent).toHaveLength(1);
  });

  // chat-scope 会话记录里 rootMessageId 存的是 chatId，而 ask 身份按 root=null 绑定；
  // 无期限 ask 的「会话关闭/换绑即失效」若拿原始字段比较，会把每张 chat-scope 卡判成已换绑。
  it('无期限 ask：真实绑定出的 chat-scope 身份算会话仍在，可作答；会话关闭后同一张卡只得失效', async () => {
    const ds = chatScopeSession({});
    const live = new Map<string, Ds>([[ds.session.sessionId, ds]]);
    setExplicitAskSessionChecker(ask => explicitAskSessionBound(ask, live.get(ask.sessionId)));
    await cardThenTextAnswer(ds, askBody(TURN, { timeoutMs: 0 }));

    const before = sent.length;
    const { done, responses } = post(ds, askBody(TURN, { timeoutMs: 0, requestId: 'req-closed' }));
    await vi.waitFor(() => expect(sent.length).toBe(before + 1), WAIT_FOR_OPTS);
    const [pending] = listPendingAsksByAnchor({ larkAppId: APP, chatId: CHAT, anchor: CHAT });
    live.clear();
    expect(submitCustomReply({ askId: pending!.askId, by: 'ou_user', text: '继续' })).toBe('already_settled');
    await done;
    expect(responses.at(-1)).toMatchObject({ status: 200, payload: { kind: 'invalidated', timedOut: false } });
  });

  it('daemon 的显式 ask 回执判定：chat-scope 会话在线时不失效且可恢复，关闭或换群才失效，会话恢复完成前不判', () => {
    const ds = chatScopeSession({});
    const receipt = { version: 1, input: { larkAppId: APP, chatId: CHAT, rootMessageId: null, sessionId: ds.session.sessionId,
      requestId: 'req-receipt', originKind: 'host_explicit', timeoutMs: 0, questions: [] } };
    const scope: Record<string, any> = {
      createExplicitAskContinuation: (deps: unknown) => deps, join, config: { session: { dataDir: dir } },
      sessionsRestored: true, findActiveBySessionId: () => ds, explicitAskSessionBound,
      frozenReplyContextForTurn, hydrateLegacyExplicitAskCardRoot: () => {},
      releaseExplicitAskHandoff: () => {}, hasExplicitAskHandoff: () => true, invalidateExplicitAsk: () => {},
    };
    const deps = productionConst('src/daemon.ts', 'explicitAskContinuation', scope);
    expect(deps.shouldInvalidate(receipt)).toBe(false);
    expect(deps.canResume(receipt)).toBe(true);
    scope.findActiveBySessionId = () => ({ ...ds, chatId: 'oc_other_chat' });
    expect(deps.shouldInvalidate(receipt)).toBe(true);
    expect(deps.canResume(receipt)).toBe(false);
    scope.findActiveBySessionId = () => undefined;
    expect(deps.shouldInvalidate(receipt)).toBe(true);
    scope.sessionsRestored = false;
    expect(deps.shouldInvalidate(receipt)).toBe(false);
    // 显式 --into 写入 receipt.input.cardRootMessageId 时，resolveCardRoot 优先保留该显式话题根。
    const intoReceipt = {
      ...receipt,
      origin: { turnId: TURN },
      input: { ...receipt.input, cardRootMessageId: 'om_explicit_into' },
    };
    const dsWithOtherTurn = chatScopeSession({
      turnReplyContexts: { [TURN]: { target: { mode: 'thread', rootMessageId: 'om_turn_other' } } },
    });
    scope.findActiveBySessionId = () => dsWithOtherTurn;
    expect(deps.resolveCardRoot(intoReceipt)).toBe('om_explicit_into');
  });

  describe('--into 指定本群话题发卡、同群校验与文字作答隔离', () => {
    const TARGET_TOPIC = 'om_target_topic_6157';
    const OTHER_TOPIC = 'om_other_topic_6157';

    it('后台/子会话唤醒轮无来源话题时，--into 发入本群指定话题，且仅该话题文字回复可结算', async () => {
      // 模拟后台任务唤醒轮：turnReplyContexts 与 replyTargets 均为空
      const ds = chatScopeSession({}, 'bg-task-turn-1');
      const lookup = vi.fn(async (_appId: string, msgId: string) => msgId === TARGET_TOPIC
        ? { items: [{ message_id: msgId, chat_id: CHAT }] } : { items: [] });
      const { done, responses } = post(ds, askBody('bg-task-turn-1', {
        requestId: 'req-into-bg',
        intoRootMessageId: TARGET_TOPIC,
      }), { getMessageDetail: lookup });

      await vi.waitFor(() => expect(sent).toEqual([{ via: 'reply', target: TARGET_TOPIC }]), WAIT_FOR_OPTS);
      expect(lookup).toHaveBeenCalledWith(APP, TARGET_TOPIC, { userCardContent: false });

      const route = { larkAppId: APP, chatId: CHAT, anchor: CHAT };
      // 别的话题和群顶层都不能匹配该卡
      expect(listPendingAsksByAnchor({ ...route, messageRootId: OTHER_TOPIC })).toEqual([]);
      expect(listPendingAsksByAnchor({ ...route, messageRootId: null })).toEqual([]);
      // 仅目标话题可匹配并文字结算
      const [pending] = listPendingAsksByAnchor({ ...route, messageRootId: TARGET_TOPIC });
      expect(pending?.cardRootMessageId).toBe(TARGET_TOPIC);
      expect(submitCustomReply({ askId: pending!.askId, by: 'ou_user', text: '按方案 B 执行' })).toBe('accepted');

      await done;
      expect(responses.at(-1)).toMatchObject({ status: 200, payload: { kind: 'answered', comment: '按方案 B 执行' } });
    });

    it('拒绝跨群、不可见、非话题根子回复，并区分确定性权限错误(403)与瞬时网络错误(503)', async () => {
      const ds = chatScopeSession({});
      const crossChat = post(ds, askBody(TURN, { requestId: 'req-cross', intoRootMessageId: TARGET_TOPIC }), {
        getMessageDetail: async () => ({ items: [{ message_id: TARGET_TOPIC, chat_id: 'oc_foreign_chat' }] }),
      });
      await crossChat.done;
      expect(crossChat.responses).toEqual([
        { status: 403, payload: expect.objectContaining({ ok: false, error: 'into_chat_mismatch' }) },
      ]);
      expect(sent).toEqual([]);

      const missing = post(ds, askBody(TURN, { requestId: 'req-missing', intoRootMessageId: TARGET_TOPIC }), {
        getMessageDetail: async () => ({ items: [] }),
      });
      await missing.done;
      expect(missing.responses).toEqual([
        { status: 403, payload: expect.objectContaining({ ok: false, error: 'into_chat_mismatch' }) },
      ]);
      expect(sent).toEqual([]);

      // 传入同群某话题内的子回复（root_id 指向另一个根消息）→ 拒绝 400 into_not_topic_root，避免文字作答永久失配
      const childReply = post(ds, askBody(TURN, { requestId: 'req-child', intoRootMessageId: TARGET_TOPIC }), {
        getMessageDetail: async () => ({ items: [{ message_id: TARGET_TOPIC, chat_id: CHAT, root_id: 'om_real_topic_root' }] }),
      });
      await childReply.done;
      expect(childReply.responses).toEqual([
        { status: 400, payload: expect.objectContaining({ ok: false, error: 'into_not_topic_root' }) },
      ]);
      expect(sent).toEqual([]);

      // 根消息撤回后，子回复可能只带 thread_id/parent_id 而无 root_id；同样不能当作话题根。
      const rootlessChildReply = post(ds, askBody(TURN, { requestId: 'req-rootless-child', intoRootMessageId: TARGET_TOPIC }), {
        getMessageDetail: async () => ({
          items: [{ message_id: TARGET_TOPIC, chat_id: CHAT, thread_id: 'omt_topic', parent_id: 'om_parent_reply' }],
        }),
      });
      await rootlessChildReply.done;
      expect(rootlessChildReply.responses).toEqual([
        { status: 400, payload: expect.objectContaining({ ok: false, error: 'into_not_topic_root' }) },
      ]);
      expect(sent).toEqual([]);

      // 飞书业务权限错 → 确定性 403 into_lookup_failed
      const lookupDenied = post(ds, askBody(TURN, { requestId: 'req-err-403', intoRootMessageId: TARGET_TOPIC }), {
        getMessageDetail: async () => { throw Object.assign(new Error('feishu 230002 no permission'), { code: 230002 }); },
      });
      await lookupDenied.done;
      expect(lookupDenied.responses).toEqual([
        { status: 403, payload: expect.objectContaining({ ok: false, error: 'into_lookup_failed' }) },
      ]);
      expect(sent).toEqual([]);

      // 飞书限频业务码是可重试的瞬时错误，不能当成确定性权限失败。
      const lookupRateLimited = post(ds, askBody(TURN, { requestId: 'req-err-ratelimit', intoRootMessageId: TARGET_TOPIC }), {
        getMessageDetail: async () => { throw Object.assign(new Error('feishu rate limited'), { code: 99991400 }); },
      });
      await lookupRateLimited.done;
      expect(lookupRateLimited.responses).toEqual([
        { status: 503, payload: expect.objectContaining({ ok: false, error: 'into_lookup_unavailable' }) },
      ]);
      expect(sent).toEqual([]);

      // 瞬时网络超时 → 可重试 503 into_lookup_unavailable
      const lookupTransient = post(ds, askBody(TURN, { requestId: 'req-err-503', intoRootMessageId: TARGET_TOPIC }), {
        getMessageDetail: async () => { throw new Error('fetch failed: ETIMEDOUT'); },
      });
      await lookupTransient.done;
      expect(lookupTransient.responses).toEqual([
        { status: 503, payload: expect.objectContaining({ ok: false, error: 'into_lookup_unavailable' }) },
      ]);
      expect(sent).toEqual([]);
    });

    it('多记录响应只按目标 message_id 校验，不能拿合并转发子消息代替话题根', async () => {
      const ds = chatScopeSession({});
      const liveContinuation = createExplicitAskContinuation({
        dir, appId: APP, register: registerHostAsk, snapshot: explicitAskSnapshot,
        canResume: () => true, dispatch: async () => true, onError: () => {}, cardAckPollMs: 10,
      });
      const exactRoot = post(ds, askBody(TURN, {
        requestId: 'req-multi-exact-root', intoRootMessageId: TARGET_TOPIC, noWait: true,
      }), {
        explicitAskContinuation: liveContinuation,
        getMessageDetail: async () => ({ items: [
          { message_id: 'om_forwarded_child', chat_id: 'oc_original_chat', upper_message_id: TARGET_TOPIC },
          { message_id: TARGET_TOPIC, chat_id: CHAT },
        ] }),
      });
      await exactRoot.done;
      expect(exactRoot.responses).toEqual([
        { status: 200, payload: expect.objectContaining({ ok: true, status: 'pending' }) },
      ]);
      expect(sent).toEqual([{ via: 'reply', target: TARGET_TOPIC }]);
    });

    it('多记录响应缺少目标根时 fail closed，即使首条子消息伪造出同群归属', async () => {
      const ds = chatScopeSession({});
      const liveContinuation = createExplicitAskContinuation({
        dir, appId: APP, register: registerHostAsk, snapshot: explicitAskSnapshot,
        canResume: () => true, dispatch: async () => true, onError: () => {}, cardAckPollMs: 10,
      });
      const childOnly = post(ds, askBody(TURN, {
        requestId: 'req-multi-child-only', intoRootMessageId: TARGET_TOPIC, noWait: true,
      }), {
        explicitAskContinuation: liveContinuation,
        getMessageDetail: async () => ({ items: [
          { message_id: 'om_forwarded_child', chat_id: CHAT, upper_message_id: TARGET_TOPIC },
        ] }),
      });
      await childOnly.done;
      expect(childOnly.responses).toEqual([
        { status: 403, payload: expect.objectContaining({ ok: false, error: 'into_chat_mismatch' }) },
      ]);
      expect(sent).toEqual([]);
    });

    it('非群聊会话（p2p）与文档私聊拒绝 --into', async () => {
      const p2pDs = { ...chatScopeSession({}), chatType: 'p2p' as const };
      const p2pRes = post(p2pDs, askBody(TURN, { requestId: 'req-p2p', intoRootMessageId: TARGET_TOPIC }));
      await p2pRes.done;
      expect(p2pRes.responses).toEqual([
        { status: 400, payload: expect.objectContaining({ ok: false, error: 'into_unsupported' }) },
      ]);
      expect(sent).toEqual([]);

      const ds = chatScopeSession({});
      const docRes = post(ds, askBody(TURN, { requestId: 'req-doc', intoRootMessageId: TARGET_TOPIC }), {
        resolveDocumentAskDelivery: async () => ({
          kind: 'document-author' as const, openId: 'ou_author', turnId: TURN, fileToken: 'doc_1', commentId: 'c_1',
        }),
      });
      await docRes.done;
      expect(docRes.responses).toEqual([
        { status: 400, payload: expect.objectContaining({ ok: false, error: 'into_unsupported' }) },
      ]);
      expect(sent).toEqual([]);
    });

    it('TOCTOU 防护：异步校验 --into 期间会话换群或消失时拒绝发卡', async () => {
      const ds = chatScopeSession({});
      let active: Ds | undefined = ds;
      const { done, responses } = post(ds, askBody(TURN, { requestId: 'req-toctou', intoRootMessageId: TARGET_TOPIC }), {
        findActiveBySessionId: (id: string) => id === ds.session.sessionId ? active : undefined,
        getMessageDetail: async () => {
          active = undefined;
          return { items: [{ message_id: TARGET_TOPIC, chat_id: CHAT }] };
        },
      });
      await done;
      expect(responses).toEqual([
        { status: 409, payload: expect.objectContaining({ ok: false, error: 'session_changed' }) },
      ]);
      expect(sent).toEqual([]);
    });

    it('TOCTOU 防护：点名核验等后续异步期间会话消失时仍拒绝发卡', async () => {
      const ds = chatScopeSession({});
      let active: Ds | undefined = ds;
      const { done, responses } = post(ds, askBody(TURN, { requestId: 'req-toctou-mention', intoRootMessageId: TARGET_TOPIC }), {
        findActiveBySessionId: (id: string) => id === ds.session.sessionId ? active : undefined,
        verifiedAskMention: async () => {
          active = undefined;
          return undefined;
        },
      });
      await done;
      expect(responses).toEqual([
        { status: 409, payload: expect.objectContaining({ ok: false, error: 'session_changed' }) },
      ]);
      expect(sent).toEqual([]);
    });

    it('强制使用独立确认卡：不内嵌到其他话题或群顶层的 unified reply card', async () => {
      const store = new TurnReplyCardStore(dir);
      await store.prepare(
        { larkAppId: APP, sessionId: 'sess-chat-scope', turnId: TURN, dispatchAttempt: 1 },
        { mode: 'unified', chatId: CHAT, rootId: CHAT },
      );
      const ds = {
        ...chatScopeSession({
          turnReplyContexts: { [TURN]: { target: { mode: 'thread', rootMessageId: OTHER_TOPIC } } },
        }),
        replyCardRunningTurnId: TURN,
      };
      // 直接验证 replyCardAskTarget 本身对显式 intoRootMessageId 返回 undefined
      expect(replyCardAskTarget(ds as unknown as DaemonSession, {
        sessionId: ds.session.sessionId, larkAppId: APP, chatId: CHAT, rootMessageId: null,
        originKind: 'explicit', intoRootMessageId: TARGET_TOPIC,
        questions: [{ prompt: '是否继续？', allowCustom: false, multiSelect: false,
          options: [{ key: 'yes', label: 'yes' }, { key: 'no', label: 'no' }] }],
      }, { originTurnId: TURN, originDispatchAttempt: 1 })).toBeUndefined();

      // 端到端走 handleAskRequest：即便注入返回 inline target 的 stub，--into 仍强制独立卡发进 TARGET_TOPIC
      const draftlessBody = {
        sessionId: 'sess-chat-scope', chatId: CHAT, larkAppId: APP, rootMessageId: null,
        questions: [{ prompt: '是否继续？', allowCustom: false, multiSelect: false,
          options: [{ key: 'yes', label: 'yes' }, { key: 'no', label: 'no' }] }],
        timeoutMs: 60_000, originKind: 'explicit', requestId: 'req-into-standalone',
        originTurnId: TURN, originDispatchAttempt: 1, intoRootMessageId: TARGET_TOPIC,
      };
      const { done, responses } = post(ds, draftlessBody, {
        replyCardAskTarget: () => ({ turnId: TURN, dispatchAttempt: 1 }),
      });
      await vi.waitFor(() => expect(sent).toEqual([{ via: 'reply', target: TARGET_TOPIC }]), WAIT_FOR_OPTS);
      const [pending] = listPendingAsksByAnchor({ larkAppId: APP, chatId: CHAT, anchor: CHAT, messageRootId: TARGET_TOPIC });
      expect(pending?.replyCardTarget).toBeUndefined();
      expect(submitCustomReply({ askId: pending!.askId, by: 'ou_user', text: '继续' })).toBe('accepted');
      await done;
      expect(responses.at(-1)).toMatchObject({ status: 200, payload: { kind: 'answered' } });
    });

    it('同一 --request-id 重连：相同 --into 复用结果，变更或删去 --into 报 409 identity_conflict', async () => {
      const ds = chatScopeSession({});
      const base = askBody(TURN, { requestId: 'req-into-id', intoRootMessageId: TARGET_TOPIC });
      await cardThenTextAnswer(ds, base);

      // 同 --into 重连：即便原话题根已被撤回或飞书临时超时，仍直接复用本地已结算回执，不发第二张卡
      const reconnectLookup = vi.fn(async () => { throw new Error('fetch failed: ETIMEDOUT'); });
      const sameReconnect = post(ds, base, { getMessageDetail: reconnectLookup });
      await sameReconnect.done;
      expect(sameReconnect.responses).toEqual([
        { status: 200, payload: expect.objectContaining({ kind: 'answered', comment: '继续' }) },
      ]);
      expect(reconnectLookup).not.toHaveBeenCalled();
      expect(sent).toHaveLength(1);

      // 改 --into 话题：返回确定性 409 identity_conflict，且不再查询飞书元数据。
      const conflictLookup = vi.fn(async () => ({ items: [{ message_id: OTHER_TOPIC, chat_id: CHAT }] }));
      const diffTopic = post(ds, askBody(TURN, { requestId: 'req-into-id', intoRootMessageId: OTHER_TOPIC }), {
        getMessageDetail: conflictLookup,
      });
      await diffTopic.done;
      expect(diffTopic.responses).toEqual([
        { status: 409, payload: expect.objectContaining({ ok: false, error: 'identity_conflict' }) },
      ]);
      expect(conflictLookup).not.toHaveBeenCalled();

      // acknowledge 重连携带不同 --into 同样在发卡前返回 identity_conflict。
      const ackConflictLookup = vi.fn(async () => ({ items: [{ message_id: OTHER_TOPIC, chat_id: CHAT }] }));
      const ackConflict = post(ds, { ...base, acknowledge: true, intoRootMessageId: OTHER_TOPIC }, { getMessageDetail: ackConflictLookup });
      await ackConflict.done;
      expect(ackConflict.responses).toEqual([
        { status: 409, payload: expect.objectContaining({ ok: false, error: 'identity_conflict' }) },
      ]);
      expect(ackConflictLookup).not.toHaveBeenCalled();

      // 删去 --into：返回确定性 409 identity_conflict
      const dropInto = post(ds, askBody(TURN, { requestId: 'req-into-id' }));
      await dropInto.done;
      expect(dropInto.responses).toEqual([
        { status: 409, payload: expect.objectContaining({ ok: false, error: 'identity_conflict' }) },
      ]);

      // 对照：首次未传 --into，重连时新增 --into 也报 409 identity_conflict
      await cardThenTextAnswer(ds, askBody(TURN, { requestId: 'req-plain-id' }));
      const addInto = post(ds, askBody(TURN, { requestId: 'req-plain-id', intoRootMessageId: TARGET_TOPIC }));
      await addInto.done;
      expect(addInto.responses).toEqual([
        { status: 409, payload: expect.objectContaining({ ok: false, error: 'identity_conflict' }) },
      ]);
    });

    it('--no-wait + --into：发进指定话题、同 --request-id 改 --into 立刻报 409，目标话题作答后可正常续跑', async () => {
      const ds = chatScopeSession({});
      const dispatched: Array<{ receipt: any; key: string }> = [];
      let clock = 10_000;
      const liveContinuation = createExplicitAskContinuation({
        dir, appId: APP, register: registerHostAsk, snapshot: explicitAskSnapshot,
        canResume: () => true,
        dispatch: async (receipt, key) => { dispatched.push({ receipt, key }); return true; },
        onError: () => {},
        now: () => clock,
        cardAckPollMs: 10,
      });

      const first = post(ds, askBody(TURN, {
        requestId: 'req-into-nowait',
        intoRootMessageId: TARGET_TOPIC,
        noWait: true,
      }), { explicitAskContinuation: liveContinuation });
      await first.done;
      expect(first.responses).toEqual([
        { status: 200, payload: expect.objectContaining({ ok: true, status: 'pending', requestId: 'req-into-nowait' }) },
      ]);
      expect(sent).toEqual([{ via: 'reply', target: TARGET_TOPIC }]);

      // 尚在 pending 状态时，用同一 requestId 但改了 --into 重连 --no-wait → 必须 409，绝不能返回 200 pending
      const conflict = post(ds, askBody(TURN, {
        requestId: 'req-into-nowait',
        intoRootMessageId: OTHER_TOPIC,
        noWait: true,
      }), { explicitAskContinuation: liveContinuation });
      await conflict.done;
      expect(conflict.responses).toEqual([
        { status: 409, payload: expect.objectContaining({ ok: false, error: 'identity_conflict' }) },
      ]);

      // 目标话题文字作答结算，sweep 后触发原会话续跑
      const [pending] = listPendingAsksByAnchor({ larkAppId: APP, chatId: CHAT, anchor: CHAT, messageRootId: TARGET_TOPIC });
      expect(submitCustomReply({ askId: pending!.askId, by: 'ou_user', text: '批准' })).toBe('accepted');
      await vi.waitFor(() => {
        clock += 6_000;
        return liveContinuation.sweep().then(() => expect(dispatched).toHaveLength(1));
      }, WAIT_FOR_OPTS);
      expect(dispatched[0]!.receipt.input.cardRootMessageId).toBe(TARGET_TOPIC);
      expect(dispatched[0]!.receipt.result).toMatchObject({ kind: 'answered', comment: '批准' });
    });

    it('--into 保持答题人限制不变：非指定答题人在目标话题回复被拒，指定答题人可结算', async () => {
      const ds = chatScopeSession({});
      const { done, responses } = post(ds, askBody(TURN, {
        requestId: 'req-into-answerer',
        intoRootMessageId: TARGET_TOPIC,
        answererOpenId: 'ou_approver',
      }));
      await vi.waitFor(() => expect(sent).toEqual([{ via: 'reply', target: TARGET_TOPIC }]), WAIT_FOR_OPTS);
      const [pending] = listPendingAsksByAnchor({ larkAppId: APP, chatId: CHAT, anchor: CHAT, messageRootId: TARGET_TOPIC });
      expect(submitCustomReply({ askId: pending!.askId, by: 'ou_other', text: '我来答' })).toBe('unauthorized');
      expect(submitCustomReply({ askId: pending!.askId, by: 'ou_approver', text: '批准执行' })).toBe('accepted');
      await done;
      expect(responses.at(-1)).toMatchObject({ status: 200, payload: { kind: 'answered', by: 'ou_approver', comment: '批准执行' } });
    });
  });
});
