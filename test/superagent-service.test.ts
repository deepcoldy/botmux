import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import MarkdownIt from 'markdown-it';
import { SUPERAGENT_LIMITS, truncateMarkdown, type SuperAgentConfig, type SuperAgentDiscoverableSession } from '../src/core/superagent/model.js';
import { SuperAgentStore, superAgentDbPath } from '../src/core/superagent/store.js';
import type { SuperAgentInboundMessage } from '../src/core/superagent/router.js';
import {
  SuperAgentError,
  createSuperAgentService,
  type SuperAgentService,
  type SuperAgentRouterCallbackPayload,
  type SuperAgentWorkerDeliverPayload,
} from '../src/core/superagent/service.js';
import { TURN_REPLY_CARD_MAX_BYTES, turnReplyCardRequestBytes } from '../src/im/lark/turn-reply-card-size.js';
import { containsLarkAtTag } from '../src/services/send-policy.js';

/** 模拟飞书卡片渲染前的一次 HTML 实体解码（含数字/十六进制实体）。 */
function decodeCardEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

/** 原始卡片 JSON 与飞书一次实体解码后都不得含原生 at 控件。 */
function expectNoNativeAt(cardJson: string): void {
  expect(containsLarkAtTag(cardJson)).toBe(false);
  expect(containsLarkAtTag(decodeCardEntities(cardJson))).toBe(false);
}

const tempDirs: string[] = [];

function setupHarness(initialConfig?: SuperAgentConfig, existingDataDir?: string) {
  const dataDir = existingDataDir ?? mkdtempSync(join(tmpdir(), 'botmux-sa-svc-'));
  tempDirs.push(dataDir);
  let currentNow = 10_000;
  let msgSeq = 1;
  let config: SuperAgentConfig | undefined = initialConfig ?? {
    enabled: true,
    includeDm: true,
    globalChatIds: ['oc_global_hub'],
    defaultWorkerChatId: 'oc_worker_pool',
    maxInlineTickets: 12,
    maxHandbacksPerMessage: 2,
    stickySingleActiveWindowMs: 0,
  };

  const sentTexts: Array<{ chatId: string; text: string; messageId: string }> = [];
  const sentCards: Array<{ chatId: string; cardJson: string; messageId: string }> = [];
  const repliedTexts: Array<{ targetMessageId: string; text: string; replyInThread?: boolean; messageId: string }> = [];
  const repliedCards: Array<{ targetMessageId: string; cardJson: string; replyInThread?: boolean; messageId: string }> = [];
  const localWorkerTurns: Array<{ chatId: string; threadRootId?: string; turnId: string; prompt: string; ownerOpenId?: string; workingDir?: string; resumeSessionId?: string; ownerReadDelegation?: SuperAgentWorkerDeliverPayload['ownerReadDelegation'] }> = [];
  const localRouterTurns: Array<{ chatId: string; turnId: string; prompt: string; ownerOpenId?: string }> = [];
  const ownerNotices: string[] = [];
  const peerDeliveries: Array<{ targetAppId: string; payload: SuperAgentWorkerDeliverPayload }> = [];
  const ownerReadMintInputs: Array<Parameters<NonNullable<Parameters<typeof createSuperAgentService>[0]['mintOwnerReadDelegation']>>[0]> = [];
  const routerCallbacks: SuperAgentRouterCallbackPayload[] = [];
  const workerSessionByThread = new Map<string, string>();
  const createdGroups: Array<{ name: string; workerAppId: string; ownerOpenId?: string; chatMode?: 'group' | 'topic'; chatId: string }> = [];

  let failNextLocalWorker = false;
  let failLocalRouterRemaining = 0;
  let acceptThenThrowLocalRouter = false;
  let ownerNoticeFailuresLeft = 0;
  let ownerNoticeFalseLeft = 0;
  let relaySendFailuresLeft = 0;
  let failNextSendTextInChat: string | null = null;
  let failNextSendCardInChat: string | null = null;
  let failReplyForTargets = new Set<string>();
  let failReplyCardForTargets = new Set<string>();
  let failNextReplyCard = false;
  let failNextCreateGroup = false;
  let groupSeq = 1;
  let resolvedThreadIds: Record<string, string> = {};
  let dmOpenToEveryone = false;
  const chatModes = new Map<string, 'group' | 'topic' | 'p2p' | 'unknown'>();
  const chatNames = new Map<string, string>();
  const failChatNameLookups = new Set<string>();
  const regularGroupModes = new Map<string, 'chat' | 'new-topic' | 'shared' | 'chat-topic'>();
  let workerGate: { promise: Promise<void>; resolve: () => void; entered?: () => void } | null = null;
  let threadResolveGate: { promise: Promise<void>; resolve: () => void } | null = null;
  let peerSessions: SuperAgentDiscoverableSession[] = [];

  const service: SuperAgentService = createSuperAgentService({
    larkAppId: 'cli_router',
    dataDir,
    getConfig: () => config,
    isOwnerOpenId: openId => openId === 'ou_owner',
    getRouterOwnerOpenId: () => 'ou_owner',
    isDmOpenToEveryone: () => dmOpenToEveryone,
    getChatMode: async chatId => chatModes.get(chatId) ?? 'group',
    getChatName: async chatId => {
      if (failChatNameLookups.has(chatId)) throw new Error('simulated_chat_name_lookup_failure');
      return chatNames.get(chatId);
    },
    getRegularGroupMode: chatId => regularGroupModes.get(chatId),
    sendText: async (chatId, text) => {
      if (relaySendFailuresLeft > 0 && chatId === 'oc_dm_user') {
        relaySendFailuresLeft--;
        throw new Error('simulated_relay_network_failure');
      }
      if (failNextSendTextInChat === chatId) {
        failNextSendTextInChat = null;
        throw new Error('simulated_lark_send_failure');
      }
      const messageId = `om_sent_${msgSeq++}`;
      sentTexts.push({ chatId, text, messageId });
      return messageId;
    },
    sendCard: async (chatId, cardJson) => {
      if (relaySendFailuresLeft > 0 && chatId === 'oc_dm_user') {
        relaySendFailuresLeft--;
        throw new Error('simulated_relay_network_failure');
      }
      if (failNextSendCardInChat === chatId) {
        failNextSendCardInChat = null;
        throw new Error('simulated_lark_card_failure');
      }
      if (failNextSendTextInChat === chatId) {
        failNextSendTextInChat = null;
        throw new Error('simulated_lark_card_failure');
      }
      const messageId = `om_card_${msgSeq++}`;
      sentCards.push({ chatId, cardJson, messageId });
      return messageId;
    },
    resolveThreadId: async (messageId) => {
      if (threadResolveGate) await threadResolveGate.promise;
      return resolvedThreadIds[messageId];
    },
    createWorkerGroup: async (input) => {
      if (failNextCreateGroup) {
        failNextCreateGroup = false;
        throw new Error('simulated_create_chat_permission_denied');
      }
      const chatId = `oc_created_group_${groupSeq++}`;
      createdGroups.push({
        name: input.name,
        workerAppId: input.workerAppId,
        ownerOpenId: input.ownerOpenId,
        chatMode: input.chatMode,
        chatId,
      });
      return { chatId };
    },
    replyText: async (targetMessageId, text, replyInThread) => {
      if (failReplyForTargets.has(targetMessageId)) {
        throw new Error('simulated_reply_text_failure');
      }
      const messageId = `om_reply_${msgSeq++}`;
      repliedTexts.push({ targetMessageId, text, replyInThread, messageId });
      return messageId;
    },
    replyCard: async (targetMessageId, cardJson, replyInThread) => {
      if (failNextReplyCard || failReplyCardForTargets.has(targetMessageId) || failReplyForTargets.has(targetMessageId)) {
        failNextReplyCard = false;
        throw new Error('simulated_reply_card_failure');
      }
      const messageId = `om_rcard_${msgSeq++}`;
      repliedCards.push({ targetMessageId, cardJson, replyInThread, messageId });
      return messageId;
    },
    notifyOwner: async content => {
      if (ownerNoticeFailuresLeft > 0) {
        ownerNoticeFailuresLeft--;
        throw new Error('simulated_owner_notice_failure');
      }
      if (ownerNoticeFalseLeft > 0) {
        ownerNoticeFalseLeft--;
        return false;
      }
      ownerNotices.push(content);
      return true;
    },
    deliverLocalWorkerTurn: async (input) => {
      if (workerGate) {
        workerGate.entered?.();
        await workerGate.promise;
      }
      if (failNextLocalWorker) {
        failNextLocalWorker = false;
        throw new Error('worker_busy_timeout');
      }
      localWorkerTurns.push({
        chatId: input.chatId,
        threadRootId: input.threadRootId,
        turnId: input.turnId,
        prompt: input.prompt,
        ownerOpenId: input.ownerOpenId,
        workingDir: input.workingDir,
        resumeSessionId: input.resumeSessionId,
        ownerReadDelegation: input.ownerReadDelegation,
      });
      const threadKey = input.threadRootId ?? `chat:${input.chatId}`;
      const existingSessionId = workerSessionByThread.get(threadKey);
      const sessionId = input.resumeSessionId ?? existingSessionId ?? `sess_w_${workerSessionByThread.size + 1}`;
      workerSessionByThread.set(threadKey, sessionId);
      return { sessionId, created: !input.resumeSessionId && !existingSessionId };
    },
    deliverLocalRouterTurn: async (input) => {
      if (acceptThenThrowLocalRouter) {
        acceptThenThrowLocalRouter = false;
        localRouterTurns.push({ chatId: input.chatId, turnId: input.turnId, prompt: input.prompt, ownerOpenId: input.ownerOpenId, queueAfterActiveTurn: input.queueAfterActiveTurn });
        throw new Error('router_ipc_timeout_after_accept');
      }
      if (failLocalRouterRemaining > 0) {
        failLocalRouterRemaining--;
        throw new Error('router_pending_repo');
      }
      localRouterTurns.push({ chatId: input.chatId, turnId: input.turnId, prompt: input.prompt, ownerOpenId: input.ownerOpenId, queueAfterActiveTurn: input.queueAfterActiveTurn });
      return { sessionId: 'sess_router_main', created: false };
    },
    deliverPeerWorkerTurn: async (targetAppId, payload) => {
      peerDeliveries.push({ targetAppId, payload });
      return { ok: true, sessionId: payload.workerSessionId ?? `sess_peer_${peerDeliveries.length}` };
    },
    mintOwnerReadDelegation: async input => {
      ownerReadMintInputs.push(input);
      if (input.requesterOpenId !== 'ou_owner') return undefined;
      return {
        payload: {
          domain: 'botmux.superagent-owner-read.v1', routerAppId: 'cli_router',
          ...(input.routerSessionId ? { routerSessionId: input.routerSessionId } : {}),
          routerTurnId: input.routerTurnId, ticketId: input.ticketId, turnId: input.turnId,
          workerAppId: input.workerAppId, workerChatId: input.workerChatId,
          ...(input.workerThreadRoot ? { workerThreadRoot: input.workerThreadRoot } : {}),
          requesterUnionId: 'on_owner', issuedAt: 10_000,
        },
        signature: 'test-signature',
      };
    },
    forwardRouterCallback: async (_routerAppId, payload) => {
      routerCallbacks.push(payload);
      return { ok: true, status: 200, body: { ok: true, action: payload.kind, ticketId: payload.request.ticketId } };
    },
    listPeerSessions: async (opts) => peerSessions.filter(
      // 与 daemon.listPeerSessions 的真实口径一致：/api/sessions 行无字面 'active'，
      // 默认只排除终态 closed，--all(includeClosed) 才含 closed。
      s => (!opts?.botAppId || s.larkAppId === opts.botAppId) && (opts?.includeClosed || s.status !== 'closed'),
    ),
    now: () => currentNow,
  });

  return {
    dataDir,
    service,
    rawStore: () => new SuperAgentStore(superAgentDbPath(dataDir)),
    sentTexts,
    sentCards,
    repliedTexts,
    repliedCards,
    localWorkerTurns,
    localRouterTurns,
    ownerNotices,
    peerDeliveries,
    ownerReadMintInputs,
    routerCallbacks,
    createdGroups,
    setNow: (ms: number) => { currentNow = ms; },
    setConfig: (next: SuperAgentConfig | undefined) => { config = next; },
    setDmOpen: (open: boolean) => { dmOpenToEveryone = open; },
    setChatMode: (chatId: string, mode: 'group' | 'topic' | 'p2p' | 'unknown') => { chatModes.set(chatId, mode); },
    setChatName: (chatId: string, name: string) => { chatNames.set(chatId, name); },
    failChatNameLookup: (chatId: string) => { failChatNameLookups.add(chatId); },
    failNextSendCardIn: (chatId: string) => { failNextSendCardInChat = chatId; },
    failNextReplyCardOnce: () => { failNextReplyCard = true; },
    failReplyCardFor: (targetMessageId: string) => { failReplyCardForTargets.add(targetMessageId); },
    setRegularGroupMode: (chatId: string, mode: 'chat' | 'new-topic' | 'shared' | 'chat-topic') => { regularGroupModes.set(chatId, mode); },
    blockNextWorker: (): { release: () => void; entered: Promise<void> } => {
      let resolve!: () => void;
      let enter!: () => void;
      const promise = new Promise<void>(r => { resolve = r; });
      const entered = new Promise<void>(r => { enter = r; });
      workerGate = { promise, resolve, entered: enter };
      return {
        release: () => { workerGate = null; resolve(); },
        entered,
      };
    },
    blockNextThreadResolution: (): { release: () => void } => {
      let resolve!: () => void;
      const promise = new Promise<void>(r => { resolve = r; });
      threadResolveGate = { promise, resolve };
      return { release: () => { threadResolveGate = null; resolve(); } };
    },
    setResolvedThreadId: (msgId: string, threadId: string) => { resolvedThreadIds[msgId] = threadId; },
    setPeerSessions: (rows: SuperAgentDiscoverableSession[]) => { peerSessions = rows; },
    failNextLocalWorkerOnce: () => { failNextLocalWorker = true; },
    failNextLocalRouterOnce: () => { failLocalRouterRemaining = 1; },
    failLocalRouterTimes: (n: number) => { failLocalRouterRemaining = n; },
    acceptThenThrowNextLocalRouterOnce: () => { acceptThenThrowLocalRouter = true; },
    failNextOwnerNotices: (n: number) => { ownerNoticeFailuresLeft = n; },
    notifyOwnerFalse: (n: number) => { ownerNoticeFalseLeft = n; },
    failNextRelaySends: () => { relaySendFailuresLeft = 2; },
    failNextSendTextOnce: (chatId: string) => { failNextSendTextInChat = chatId; },
    failRepliesTo: (messageId: string) => { failReplyForTargets.add(messageId); },
    failNextCreateGroupOnce: () => { failNextCreateGroup = true; },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('SuperAgentService 端到端闭环与对抗场景', () => {
  it('完整闭环：Slow Path 建单 → 引用回执 0 模型直通 → Relay 自动锚定 → 链式直通 → #T-N 标签直通', async () => {
    const h = setupHarness();
    try {
      // 1. 新消息进全局 DM：无活跃工单 → 走 Slow Path (router_eval)
      const first = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_dm_user',
        chatType: 'p2p',
        messageId: 'om_user_1',
        text: '帮我调研并修复支付超时问题',
        senderOpenId: 'ou_owner',
        isSlashCommand: false,
      });
      expect(first.handled).toBe(false);
      if (!first.handled) expect(first.decision.kind).toBe('router_eval');

      // 2. 全局 Router 决定新建子工单并派发子 Thread
      const routed = await h.service.handleCli(
        {
          action: 'route',
          isNew: true,
          title: '修复支付超时',
          brief: '排查支付回调链路超时并补单测',
        },
        { sessionId: 'sess_router', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', ownerOpenId: 'ou_owner' },
      );
      const threadRoot = String(routed.threadRoot);
      const receiptMsgId = String(routed.receiptMessageId);
      expect(threadRoot).toMatch(/^om_sent_/);
      expect(receiptMsgId).toMatch(/^om_card_/);
      expect(h.repliedCards.some(item => item.targetMessageId === threadRoot && item.cardJson.includes('Super-Agent 子任务'))).toBe(true);
      const originCards = h.sentCards.filter(item => item.chatId === 'oc_dm_user');
      expect(originCards).toHaveLength(1);
      // 尚未拿到 omt_ 时，卡片回落到打开子任务群深链
      expect(originCards[0].cardJson).toContain('applink.feishu.cn/client/chat/open');
      expect(h.localWorkerTurns).toHaveLength(1);
      expect(h.localWorkerTurns[0].chatId).toBe('oc_worker_pool');
      expect(h.localWorkerTurns[0].threadRootId).toBe(threadRoot);

      // Router 上下文块应内联展示 T-1 摘要；Worker 子线程上下文块应展示 relay / handback 协议
      const routerBlock = h.service.renderContextBlock({ chatId: 'oc_dm_user', chatType: 'p2p', scope: 'chat' });
      expect(routerBlock).toContain('T-1');
      expect(routerBlock).toContain('修复支付超时');
      const workerBlock = h.service.renderContextBlock({
        chatId: 'oc_worker_pool',
        chatType: 'group',
        scope: 'thread',
        rootMessageId: threadRoot,
      });
      expect(workerBlock).toContain('botmux superagent relay --ticket T-1');
      expect(workerBlock).toContain('botmux superagent handback --ticket T-1');

      // 3. 用户在全局 DM 引用回复回执卡 → Fast Path 0 成本直通到子 Thread（不唤醒 Router）
      const ptQuote = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_dm_user',
        chatType: 'p2p',
        messageId: 'om_user_2',
        parentId: receiptMsgId,
        text: '顺便看下东南亚集群的超时配置',
        senderOpenId: 'ou_owner',
        isSlashCommand: false,
      });
      expect(ptQuote.handled && ptQuote.outcome === 'passthrough_delivered').toBe(true);
      expect(h.localWorkerTurns).toHaveLength(2);
      expect(h.localWorkerTurns[1].threadRootId).toBe(threadRoot);
      expect(h.localWorkerTurns[1].prompt).toContain('东南亚集群的超时配置');

      // 4. Worker 通过 relay 回传阶段进展 → 懒解析 omt_ 并发出带 threadAppLink 的飞书 JSON 2.0 卡片，同时登记 anchor_msg
      h.setResolvedThreadId(threadRoot, 'omt_topic_001');
      const relayed = await h.service.handleCli(
        {
          action: 'relay',
          status: 'in_progress',
          message: '已定位到网关 5s 读超时，准备改配置并补回归',
        },
        {
          sessionId: 'sess_w_1',
          larkAppId: 'cli_router',
          chatId: 'oc_worker_pool',
          scope: 'thread',
          rootMessageId: threadRoot,
          turnId: h.localWorkerTurns.at(-1)!.turnId,
        },
      );
      const relayedGlobalMsgId = String(relayed.globalMessageId);
      expect(relayed.anchorSubscribed).toBe(true);
      const relayCard = JSON.parse(h.sentCards[h.sentCards.length - 1].cardJson);
      expect(relayCard.schema).toBe('2.0');
      expect(JSON.stringify(relayCard)).toContain('open_thread_id=omt_topic_001');

      // 5. 用户直接引用这条 relay 进展消息 → 再次零成本直通进子 Thread
      const ptChain = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_dm_user',
        chatType: 'p2p',
        messageId: 'om_user_3',
        parentId: relayedGlobalMsgId,
        text: '改成 15s 吧',
        senderOpenId: 'ou_owner',
        isSlashCommand: false,
      });
      expect(ptChain.handled && ptChain.outcome === 'passthrough_delivered').toBe(true);
      expect(h.localWorkerTurns).toHaveLength(3);
      expect(h.localWorkerTurns[2].prompt).toContain('改成 15s 吧');

      // 6. 用户发 `#T-1 确认下灰度范围`（无引用） → 显式标签直通并剥离前缀
      const ptTag = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_dm_user',
        chatType: 'p2p',
        messageId: 'om_user_4',
        text: '#T-1 确认下灰度范围',
        senderOpenId: 'ou_owner',
        isSlashCommand: false,
      });
      expect(ptTag.handled && ptTag.outcome === 'passthrough_delivered').toBe(true);
      expect(h.localWorkerTurns).toHaveLength(4);
      expect(h.localWorkerTurns[3].prompt).toContain('确认下灰度范围');
      expect(h.localWorkerTurns[3].prompt).not.toContain('#T-1 确认下灰度范围');

      // 7. 同一消息直接发在群内 Worker 自身线程内（routingScope='thread'） → 不触发自回环直通
      const selfThreadMsg = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_worker_pool',
        chatType: 'group',
        routingScope: 'thread',
        messageId: 'om_in_worker_thread',
        rootId: threadRoot,
        text: '我在子话题里直接和你聊',
        isSlashCommand: false,
      });
      expect(selfThreadMsg.handled).toBe(false);
    } finally {
      h.service.close();
    }
  });

  it('子任务种子消息标题以【T-N】开头，并发 route 各自拿到不撞号的工单号', async () => {
    const h = setupHarness();
    try {
      const caller = {
        sessionId: 'sess_router', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p' as const,
        ownerOpenId: 'ou_owner',
      };
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '核对下周二扩容项线上机房完成情况', brief: '核对扩容进度' },
        caller,
      );
      expect((routed.ticket as { ticketId?: string }).ticketId).toBe('T-1');
      const firstSeedText = h.sentTexts.find(item => item.messageId === routed.threadRoot);
      expect(firstSeedText?.text.split('\n')[0]).toBe('🧵 【T-1】[Super-Agent 子任务] 核对下周二扩容项线上机房完成情况');
      const firstSeed = h.repliedCards.find(item => item.targetMessageId === routed.threadRoot);
      expect(JSON.parse(firstSeed!.cardJson).header.title.content).toBe('🧵 T-1 · 核对下周二扩容项线上机房完成情况');

      const [first, second] = await Promise.all([
        h.service.handleCli({ action: 'route', isNew: true, title: '并发一', brief: '一' }, caller),
        h.service.handleCli({ action: 'route', isNew: true, title: '并发二', brief: '二' }, caller),
      ]);
      expect([first, second].map(r => (r.ticket as { ticketId?: string }).ticketId)).toEqual(['T-2', 'T-3']);
      const seedTexts = h.sentTexts.filter(item => item.chatId === 'oc_worker_pool');
      expect(seedTexts.map(item => item.text.split('\n')[0])).toEqual([
        '🧵 【T-1】[Super-Agent 子任务] 核对下周二扩容项线上机房完成情况',
        '🧵 【T-2】[Super-Agent 子任务] 并发一',
        '🧵 【T-3】[Super-Agent 子任务] 并发二',
      ]);
      const seeds = h.repliedCards.filter(item => item.cardJson.includes('Super-Agent 子任务'));
      expect(seeds).toHaveLength(3);
      expect(JSON.parse(seeds[1].cardJson).header.title.content).toBe('🧵 T-2 · 并发一');
      expect(JSON.parse(seeds[2].cardJson).header.title.content).toBe('🧵 T-3 · 并发二');
    } finally {
      h.service.close();
    }
  });

  it('私聊无独立承载群时：用户点开私聊子回复串直接打字（routingScope=chat）可零噪音直通进子 Worker', async () => {
    const h = setupHarness({
      enabled: true,
      includeDm: true,
      maxInlineTickets: 12,
      maxHandbacksPerMessage: 2,
      stickySingleActiveWindowMs: 0,
    });
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '私聊内子线程', brief: '排查内存泄漏' },
        { sessionId: 'sess_dm_router', larkAppId: 'cli_router', chatId: 'oc_dm_only', chatType: 'p2p', ownerOpenId: 'ou_owner' },
      );
      const dmSeedRoot = String(routed.threadRoot);

      // 私聊下 event-dispatcher 将所有 DM 消息折成 routingScope='chat'；用户在子回复串里打字必须直通子 Worker，且不刷多余回执
      const replyInDmSubThread = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_dm_only',
        chatType: 'p2p',
        routingScope: 'chat',
        messageId: 'om_dm_sub_reply_1',
        rootId: dmSeedRoot,
        parentId: dmSeedRoot,
        text: '顺便打个 heap snapshot',
        senderOpenId: 'ou_owner',
        isSlashCommand: false,
      });
      expect(replyInDmSubThread).toEqual({
        handled: true,
        outcome: 'passthrough_delivered',
        ticketIds: ['T-1'],
      });
      expect(h.localWorkerTurns).toHaveLength(2);
      expect(h.localWorkerTurns[1].threadRootId).toBe(dmSeedRoot);
      expect(h.localWorkerTurns[1].prompt).toContain('顺便打个 heap snapshot');
      // 在子线程内部直接回复时，不额外发「已直通」噪音回执
      expect(h.repliedTexts).toHaveLength(0);
    } finally {
      h.service.close();
    }
  });

  it('跨 Bot 派发绝不跨应用传递 app-scoped open_id，且支持斜杠命令绕过', async () => {
    const h = setupHarness();
    try {
      await h.service.handleCli(
        {
          action: 'route',
          isNew: true,
          title: '跨 Bot 任务',
          brief: '由子 Bot 执行前端验证',
          workerAppId: 'cli_fe_worker',
        },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', ownerOpenId: 'ou_router_scoped_id' },
      );
      expect(h.peerDeliveries).toHaveLength(1);
      expect(h.peerDeliveries[0].targetAppId).toBe('cli_fe_worker');
      // 关键安全不变量：跨应用投递不得携带来源应用的 open_id
      expect(h.peerDeliveries[0].payload.ownerOpenId).toBeUndefined();

      // 斜杠命令即便引用锚点也必须绕过直通
      const slash = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_dm_user',
        chatType: 'p2p',
        messageId: 'om_cmd_1',
        parentId: h.sentCards[0].messageId,
        text: '/help',
        isSlashCommand: true,
      });
      expect(slash).toEqual({ handled: false, decision: { kind: 'bypass_command' } });
    } finally {
      h.service.close();
    }
  });

  it('同 app 本地 Worker 也按真实请求人签发 Owner 委派，同时保留旧 owner-fallback 输入', async () => {
    const h = setupHarness();
    try {
      for (const callerOpenId of ['ou_owner', 'ou_other']) {
        await h.service.handleCli(
          { action: 'route', isNew: true, title: `本地任务 ${callerOpenId}`, brief: '验证实际请求人', workerAppId: 'cli_router' },
          { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p',
            ownerOpenId: 'ou_router_scoped_id', callerOpenId },
        );
      }
      expect(h.peerDeliveries).toHaveLength(0);
      expect(h.ownerReadMintInputs.map(input => input.requesterOpenId)).toEqual(['ou_owner', 'ou_other']);
      expect(h.localWorkerTurns[0].ownerReadDelegation?.payload).toMatchObject({
        workerAppId: 'cli_router', turnId: h.localWorkerTurns[0].turnId,
      });
      expect(h.localWorkerTurns[1].ownerReadDelegation).toBeUndefined();
      // The new proof does not rewrite the legacy owner-fallback identity field.
      expect(h.localWorkerTurns.map(turn => turn.ownerOpenId)).toEqual(['ou_router_scoped_id', 'ou_router_scoped_id']);
    } finally { h.service.close(); }
  });

  it('把 Owner 明确交代的文档编辑范围转为受管签名委派，非 Owner 或普通只读任务不扩展写入', async () => {
    const h = setupHarness();
    try {
      await h.service.handleCli(
        { action: 'route', isNew: true, title: 'Owner 文档编辑任务', brief: '按 Owner 指示修改指定文档',
          workerAppId: 'cli_fe_worker', ownerEditDocumentId: 'doc_owner_task_1' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p',
          ownerOpenId: 'ou_router_scoped_id', callerOpenId: 'ou_owner' },
      );
      expect(h.peerDeliveries).toHaveLength(1);
      expect(h.ownerReadMintInputs[0]).toMatchObject({
        requesterOpenId: 'ou_owner', ticketId: h.peerDeliveries[0].payload.ticketId,
        turnId: h.peerDeliveries[0].payload.turnId,
        documentEdit: { documentId: 'doc_owner_task_1' },
      });

      await expect(h.service.handleCli(
        { action: 'route', isNew: true, title: '非 Owner 伪造编辑', brief: '不应获得编辑授权',
          workerAppId: 'cli_fe_worker', ownerEditDocumentId: 'doc_owner_task_1' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p',
          ownerOpenId: 'ou_router_scoped_id', callerOpenId: 'ou_other' },
      )).rejects.toMatchObject({ status: 403, code: 'superagent_owner_required' });
      expect(h.peerDeliveries).toHaveLength(1);
    } finally {
      h.service.close();
    }
  });

  it('跨 Bot 派发只为 Owner 请求签发并携带 Owner 只读委派，非 Owner 不带', async () => {
    const h = setupHarness();
    try {
      await h.service.handleCli(
        { action: 'route', isNew: true, title: 'Owner 跨 Bot 任务', brief: '读 Owner 私聊', workerAppId: 'cli_fe_worker' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p',
          ownerOpenId: 'ou_router_scoped_id', callerOpenId: 'ou_owner' },
      );
      expect(h.peerDeliveries).toHaveLength(1);
      const ownerPayload = h.peerDeliveries[0].payload;
      expect(ownerPayload.ownerReadDelegation?.payload).toMatchObject({
        ticketId: ownerPayload.ticketId, turnId: ownerPayload.turnId,
        workerAppId: 'cli_fe_worker', workerChatId: ownerPayload.workerChatId,
        ...(ownerPayload.workerThreadRoot ? { workerThreadRoot: ownerPayload.workerThreadRoot } : {}),
      });
      expect(h.ownerReadMintInputs[0]).toMatchObject({ requesterOpenId: 'ou_owner',
        routerSessionId: 'sess_r', ticketId: ownerPayload.ticketId, turnId: ownerPayload.turnId });
      // Cross-app delivery still never carries the Router app's open_id.
      expect(ownerPayload.ownerOpenId).toBeUndefined();

      await h.service.handleCli(
        { action: 'route', isNew: true, title: '非 Owner 跨 Bot 任务', brief: '不应获得 Owner 委派', workerAppId: 'cli_fe_worker' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p',
          ownerOpenId: 'ou_router_scoped_id', callerOpenId: 'ou_other' },
      );
      expect(h.peerDeliveries).toHaveLength(2);
      expect(h.peerDeliveries[1].payload.ownerReadDelegation).toBeUndefined();
      expect(h.ownerReadMintInputs[1]).toMatchObject({ requesterOpenId: 'ou_other' });
    } finally {
      h.service.close();
    }
  });

  it('对抗场景 ① 人工中途干预：关单或关闭开关后，旧回执锚点立刻停止直通', async () => {
    const h = setupHarness();
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '临时排查', brief: '看日志' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p' },
      );
      const receiptId = String(routed.receiptMessageId);

      // 人工把工单关掉
      await h.service.handleCli(
        { action: 'close', ticketId: 'T-1', summary: '人工取消' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p' },
      );

      // 再次引用旧回执卡 → 绝不再直通到已关工单，退回 Router 语义裁决
      const afterClose = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_dm_user',
        chatType: 'p2p',
        messageId: 'om_after_close',
        parentId: receiptId,
        text: '重新开个新需求吧',
        isSlashCommand: false,
      });
      expect(afterClose.handled).toBe(false);
      if (!afterClose.handled) expect(afterClose.decision.kind).toBe('router_eval');
      expect(h.localWorkerTurns).toHaveLength(1);

      // 人工关闭总开关 → 立刻返回 disabled
      h.setConfig({ enabled: false });
      const afterDisable = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_dm_user',
        chatType: 'p2p',
        messageId: 'om_after_disable',
        text: '你好',
        isSlashCommand: false,
      });
      expect(afterDisable).toEqual({ handled: false, decision: { kind: 'disabled' } });
    } finally {
      h.service.close();
    }
  });

  it('对抗场景 ② 半步失败恢复：Worker 投递失败可重试不永久静默；回执发送失败不丢工单；重复事件幂等', async () => {
    const h = setupHarness();
    try {
      // 场景 2a：route --new 时卡片发送失败 → 自动降级纯文本发送并保留锚点订阅
      h.failNextSendTextOnce('oc_dm_user');
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '半步测试', brief: '验证回执容错' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p' },
      );
      expect(String(routed.receiptMessageId)).toMatch(/^om_sent_/);
      expect(routed.warning).toBeUndefined();
      expect(h.localWorkerTurns).toHaveLength(1);

      // 场景 2b：直通投递首次失败 → 落盘 failed，同一消息重试可以接管成功
      h.failNextLocalWorkerOnce();
      const failedPt = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_dm_user',
        chatType: 'p2p',
        messageId: 'om_retry_msg',
        text: '#T-1 第一次会超时',
        isSlashCommand: false,
      });
      expect(failedPt.handled && failedPt.outcome === 'passthrough_failed').toBe(true);
      expect(h.localWorkerTurns).toHaveLength(1);

      const retriedPt = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_dm_user',
        chatType: 'p2p',
        messageId: 'om_retry_msg',
        text: '#T-1 第一次会超时',
        isSlashCommand: false,
      });
      expect(retriedPt.handled && retriedPt.outcome === 'passthrough_delivered').toBe(true);
      expect(h.localWorkerTurns).toHaveLength(2);

      // 场景 2c：已送达后飞书重推同一 messageId → 严格幂等不重复投递 Worker
      const dupPt = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_dm_user',
        chatType: 'p2p',
        messageId: 'om_retry_msg',
        text: '#T-1 第一次会超时',
        isSlashCommand: false,
      });
      expect(dupPt.handled && dupPt.outcome === 'duplicate').toBe(true);
      expect(h.localWorkerTurns).toHaveLength(2);
    } finally {
      h.service.close();
    }
  });

  it('对抗场景 ③ Handback 退回重路由与防环上限 + 粘性窗口边界', async () => {
    const h = setupHarness({
      enabled: true,
      includeDm: true,
      defaultWorkerChatId: 'oc_worker_pool',
      maxInlineTickets: 12,
      maxHandbacksPerMessage: 2,
      stickySingleActiveWindowMs: 60_000,
    });
    try {
      await h.service.handleCli(
        { action: 'route', isNew: true, title: '后端排障', brief: '查 502' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p' },
      );

      // 窗口内（+30s）唯一活跃工单 → 粘性直通
      h.setNow(40_000);
      const stickyHit = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_dm_user',
        chatType: 'p2p',
        messageId: 'om_misrouted',
        text: '顺便帮我买张明天机票',
        isSlashCommand: false,
      });
      expect(stickyHit.handled && stickyHit.outcome === 'passthrough_delivered').toBe(true);

      // Worker 发现越界 → Handback 退回全局 Router（第 1、2 次放行，第 3 次熔断）
      const hb1 = await h.service.handleCli(
        {
          action: 'handback',
          ticketId: 'T-1',
          sourceMessageId: 'om_misrouted',
          reason: '与后端 502 无关',
          message: '顺便帮我买张明天机票',
          unsubscribe: true,
        },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread' },
      );
      expect(hb1.handbackCount).toBe(1);
      expect(h.localRouterTurns).toHaveLength(1);
      expect(h.localRouterTurns[0].prompt).toContain('Handback 退回重路由');

      const hb2 = await h.service.handleCli(
        {
          action: 'handback',
          ticketId: 'T-1',
          sourceMessageId: 'om_misrouted',
          reason: '再次越界',
          message: '顺便帮我买张明天机票',
        },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread' },
      );
      expect(hb2.handbackCount).toBe(2);

      await expect(
        h.service.handleCli(
          {
            action: 'handback',
            ticketId: 'T-1',
            sourceMessageId: 'om_misrouted',
            reason: '第三次必须阻断防死循环',
            message: '顺便帮我买张明天机票',
          },
          { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread' },
        ),
      ).rejects.toMatchObject({ status: 409, code: 'handback_limit_exceeded' } satisfies Partial<SuperAgentError>);

      // 超出粘性窗口（+120s > 60s）→ 不再粘性直通，回到 Router 慢路径
      h.setNow(160_000);
      const afterStickyWindow = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_dm_user',
        chatType: 'p2p',
        messageId: 'om_after_window',
        text: '另外开个前端需求',
        isSlashCommand: false,
      });
      expect(afterStickyWindow.handled).toBe(false);
      if (!afterStickyWindow.handled) expect(afterStickyWindow.decision.kind).toBe('router_eval');
    } finally {
      h.service.close();
    }
  });

  it('globalScope=all_chats 任意群全局路由 + 严格 Owner 隔离闸（防非 Owner 串看/直通/调 CLI）', async () => {
    const h = setupHarness({
      enabled: true,
      globalScope: 'all_chats',
      includeDm: true,
      excludedChatIds: ['oc_oncall_excluded'],
      defaultWorkerChatId: 'oc_worker_pool',
      maxInlineTickets: 12,
      maxHandbacksPerMessage: 2,
      stickySingleActiveWindowMs: 0,
    });
    try {
      // Owner 在私聊建单 T-1
      await h.service.handleCli(
        { action: 'route', isNew: true, title: '核心结算重构', brief: '优化清算链路' },
        { sessionId: 'sess_dm', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', ownerOpenId: 'ou_owner', callerOpenId: 'ou_owner' },
      );

      // 1. Owner 在任意外部群 @bot：可直通 #T-1、能看到全局工单表、可调 CLI
      const ownerExtPt = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_random_biz_group',
        chatType: 'group',
        messageId: 'om_ext_owner_1',
        text: '#T-1 顺便查下灰度开关',
        senderOpenId: 'ou_owner',
        isSlashCommand: false,
      });
      expect(ownerExtPt.handled && ownerExtPt.outcome === 'passthrough_delivered').toBe(true);
      expect(h.localWorkerTurns).toHaveLength(2);

      const ownerCtx = h.service.renderContextBlock({
        chatId: 'oc_random_biz_group',
        chatType: 'group',
        scope: 'chat',
        senderOpenId: 'ou_owner',
      });
      expect(ownerCtx).toContain('T-1');
      expect(ownerCtx).toContain('核心结算重构');

      const ownerList = await h.service.handleCli(
        { action: 'list' },
        { sessionId: 'sess_ext', larkAppId: 'cli_router', chatId: 'oc_random_biz_group', chatType: 'group', ownerOpenId: 'ou_owner', callerOpenId: 'ou_owner' },
      );
      expect(Array.isArray(ownerList.tickets) && ownerList.tickets.length).toBe(1);

      // 2. 非 Owner（同事）在同一个外部群 @bot：绝不触发直通、绝不泄露工单表、绝不允许调管理 CLI
      const colleagueExtPt = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_random_biz_group',
        chatType: 'group',
        messageId: 'om_ext_colleague_1',
        text: '#T-1 给我看看进度',
        senderOpenId: 'ou_colleague',
        isSlashCommand: false,
      });
      expect(colleagueExtPt).toEqual({ handled: false, decision: { kind: 'not_surface' } });
      expect(h.localWorkerTurns).toHaveLength(2);

      const colleagueCtx = h.service.renderContextBlock({
        chatId: 'oc_random_biz_group',
        chatType: 'group',
        scope: 'chat',
        senderOpenId: 'ou_colleague',
      });
      expect(colleagueCtx).toBe('');

      await expect(
        h.service.handleCli(
          { action: 'list' },
          { sessionId: 'sess_ext', larkAppId: 'cli_router', chatId: 'oc_random_biz_group', chatType: 'group', ownerOpenId: 'ou_owner', callerOpenId: 'ou_colleague' },
        ),
      ).rejects.toMatchObject({ status: 403, code: 'superagent_owner_required' } satisfies Partial<SuperAgentError>);

      // 3. excludedChatIds 里的群即便 Owner 也不触发全局路由
      const excludedOwner = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_oncall_excluded',
        chatType: 'group',
        messageId: 'om_excluded_1',
        text: '#T-1 测试排除群',
        senderOpenId: 'ou_owner',
        isSlashCommand: false,
      });
      expect(excludedOwner).toEqual({ handled: false, decision: { kind: 'not_surface' } });
      expect(h.service.renderContextBlock({
        chatId: 'oc_oncall_excluded',
        chatType: 'group',
        scope: 'chat',
        senderOpenId: 'ou_owner',
      })).toBe('');
    } finally {
      h.service.close();
    }
  });

  it('开放私聊（p2pOpen/无白名单）下非 Owner 私聊不得进入 Router 面、看不到工单表、不能调管理 CLI', async () => {
    const h = setupHarness();
    h.setDmOpen(true);
    try {
      // Owner 先建一张工单
      await h.service.handleCli(
        { action: 'route', isNew: true, title: 'OWNER 私密任务', brief: '仅 Owner 可见' },
        { sessionId: 's_owner', larkAppId: 'cli_router', chatId: 'oc_owner_dm', chatType: 'p2p', ownerOpenId: 'ou_owner', callerOpenId: 'ou_owner' },
      );

      // 非 Owner 私聊：决策不是 router_eval/passthrough，而是 not_surface（回落普通会话）
      const strangerInbound = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_stranger_dm',
        chatType: 'p2p',
        messageId: 'om_stranger_1',
        text: '帮我看下全局任务',
        senderOpenId: 'ou_stranger',
        isSlashCommand: false,
      });
      expect(strangerInbound.handled).toBe(false);
      if (!strangerInbound.handled) expect(strangerInbound.decision.kind).toBe('not_surface');

      // 注入给普通会话的 Router 上下文块不得包含工单标题/摘要
      const strangerBlock = h.service.renderContextBlock({
        chatId: 'oc_stranger_dm', chatType: 'p2p', scope: 'chat', senderOpenId: 'ou_stranger',
      });
      expect(strangerBlock).not.toContain('OWNER 私密任务');
      expect(strangerBlock).not.toContain('<botmux_superagent_router>');

      // 管理类 CLI（list/show/close/route）对开放私聊的非 Owner 一律 403
      await expect(h.service.handleCli(
        { action: 'list', all: true },
        { sessionId: 's_stranger', larkAppId: 'cli_router', chatId: 'oc_stranger_dm', chatType: 'p2p', callerOpenId: 'ou_stranger' },
      )).rejects.toMatchObject({ status: 403, code: 'superagent_owner_required' });
      await expect(h.service.handleCli(
        { action: 'close', ticketId: 'T-1' },
        { sessionId: 's_stranger', larkAppId: 'cli_router', chatId: 'oc_stranger_dm', chatType: 'p2p', callerOpenId: 'ou_stranger' },
      )).rejects.toMatchObject({ status: 403 });

      // 只有 session Owner、没有已认证回合 caller 时也必须 fail closed，禁止身份回填提权。
      await expect(h.service.handleCli(
        { action: 'list', all: true },
        { sessionId: 's_stranger', larkAppId: 'cli_router', chatId: 'oc_stranger_dm', chatType: 'p2p', ownerOpenId: 'ou_owner' },
      )).rejects.toMatchObject({ status: 403, code: 'superagent_owner_required' });

      // Owner 本人在开放私聊下仍可正常使用 Router
      const ownerBlock = h.service.renderContextBlock({
        chatId: 'oc_owner_dm', chatType: 'p2p', scope: 'chat', senderOpenId: 'ou_owner',
      });
      expect(ownerBlock).toContain('OWNER 私密任务');
      const ownerList = await h.service.handleCli(
        { action: 'list', all: true },
        { sessionId: 's_owner', larkAppId: 'cli_router', chatId: 'oc_owner_dm', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      expect((ownerList as { tickets: unknown[] }).tickets).toHaveLength(1);
    } finally {
      h.service.close();
    }
  });

  it('投递进行中人工关单：投递完成后不得把工单从 closed 复活成 running（丢失更新）', async () => {
    const h = setupHarness();
    try {
      await h.service.handleCli(
        { action: 'route', isNew: true, title: '中途关单', brief: '验证 TOCTOU' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', ownerOpenId: 'ou_owner' },
      );

      const gate = h.blockNextWorker();
      const inbound = h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_dm_user',
        chatType: 'p2p',
        messageId: 'om_midflight',
        text: '#T-1 继续处理',
        senderOpenId: 'ou_owner',
        isSlashCommand: false,
      });
      // 等认领落库并进入被阻塞的投递
      await new Promise(r => setTimeout(r, 50));

      // 投递 await 期间人工关单
      await h.service.handleCli(
        { action: 'close', ticketId: 'T-1' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', ownerOpenId: 'ou_owner' },
      );
      gate.release();
      const result = await inbound;
      expect(result.handled).toBe(true);

      const shown = await h.service.handleCli(
        { action: 'show', ticketId: 'T-1' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', ownerOpenId: 'ou_owner' },
      ) as { ticket: { status: string } };
      expect(shown.ticket.status).toBe('closed');

      // route --new 首轮 + 本次在途直通各一次（共 2）
      expect(h.localWorkerTurns).toHaveLength(2);

      // 关单后的旧锚点/标签不再产生新投递
      const again = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_dm_user',
        chatType: 'p2p',
        messageId: 'om_after_close2',
        text: '#T-1 再来一次',
        senderOpenId: 'ou_owner',
        isSlashCommand: false,
      });
      expect(again.handled).toBe(false);
      expect(h.localWorkerTurns).toHaveLength(2);
    } finally {
      h.service.close();
    }
  });

  it('按语义新建专属跟进群（--new-group）：默认走兜底群、显式开新群发新群直达卡、建群失败自动兜底回退', async () => {
    const h = setupHarness();
    try {
      // 0. Router 上下文明确提示默认兜底话题群 vs 按语义 --new-group
      const ctx = h.service.renderContextBlock({ chatId: 'oc_dm_user', chatType: 'p2p', scope: 'chat', senderOpenId: 'ou_owner' });
      expect(ctx).toContain('--new-group');
      expect(ctx).toContain('兜底话题群');

      // 1. 默认 route --new 不传 --new-group → 不建群，走兜底 defaultWorkerChatId
      const fallbackRoute = await h.service.handleCli(
        { action: 'route', isNew: true, title: '日常排查', brief: '查一下接口超时' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', ownerOpenId: 'ou_owner' },
      );
      expect(fallbackRoute.createdGroup).toBe(false);
      expect((fallbackRoute.ticket as { workerChatId: string }).workerChatId).toBe('oc_worker_pool');
      expect(h.createdGroups).toHaveLength(0);

      // 2. 显式 --new-group → 新建专属跟进群、拉入 Owner 与 Worker、回执卡展示新群深链
      const newGroupRoute = await h.service.handleCli(
        {
          action: 'route',
          isNew: true,
          createGroup: true,
          groupName: '双十一支付稳定性专项群',
          title: '支付稳定性专项',
          brief: '用户要求开个新群长期跟进支付稳定性改造',
          workerAppId: 'cli_pay_worker',
        },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', ownerOpenId: 'ou_owner' },
      );
      expect(newGroupRoute.createdGroup).toBe(true);
      expect(newGroupRoute.groupName).toBe('双十一支付稳定性专项群');
      expect(newGroupRoute.warning).toBeUndefined();
      expect(h.createdGroups).toHaveLength(1);
      expect(h.createdGroups[0]).toMatchObject({
        name: '双十一支付稳定性专项群',
        workerAppId: 'cli_pay_worker',
        ownerOpenId: 'ou_owner',
        chatId: 'oc_created_group_1',
      });
      expect((newGroupRoute.ticket as { workerChatId: string }).workerChatId).toBe('oc_created_group_1');
      const latestCard = JSON.parse(h.sentCards[h.sentCards.length - 1].cardJson);
      expect(latestCard.body.elements[0].content).toContain('openChatId=oc_created_group_1');

      // 3. 建群失败（如缺权限）→ 自动无损回退到兜底承载群并附带 warning
      h.failNextCreateGroupOnce();
      const failedGroupRoute = await h.service.handleCli(
        { action: 'route', isNew: true, createGroup: true, title: '回退验证', brief: '尝试新建群但无权限' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', ownerOpenId: 'ou_owner' },
      );
      expect(failedGroupRoute.createdGroup).toBe(false);
      expect((failedGroupRoute.ticket as { workerChatId: string }).workerChatId).toBe('oc_worker_pool');
      expect(String(failedGroupRoute.warning)).toContain('create_group_failed');

      // 4. --new-group 与 --chat 同时指定 → 明确报 400 冲突
      await expect(
        h.service.handleCli(
          { action: 'route', isNew: true, createGroup: true, workerChatId: 'oc_other', title: '冲突', brief: 'test' },
          { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', ownerOpenId: 'ou_owner' },
        ),
      ).rejects.toMatchObject({ status: 400, code: 'conflicting_chat_options' } satisfies Partial<SuperAgentError>);
    } finally {
      h.service.close();
    }
  });

  it('全局唯一 Router 会话（routerSessionMode=unified）：全入口汇聚至唯一主会话、自动原路回发回执与 Relay、Handback 也回主会话', async () => {
    const h = setupHarness({
      enabled: true,
      routerSessionMode: 'unified',
      globalScope: 'all_chats',
      includeDm: true,
      globalChatIds: ['oc_global_hub'],
      defaultWorkerChatId: 'oc_worker_pool',
    });
    try {
      // 1. Owner 在私聊发首条消息 → 自动锚定 homeChatId = oc_dm_user，原生走私聊会话不二次转发
      const dmInbound = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_dm_user',
        chatType: 'p2p',
        messageId: 'om_dm_seed',
        text: '先记一下背景：下午要发版支付服务',
        senderOpenId: 'ou_owner',
        isSlashCommand: false,
      });
      expect(dmInbound.handled).toBe(false);
      expect(h.localRouterTurns).toHaveLength(0);

      // 2. Owner 转身去外部业务群发消息 → 自动汇聚进唯一主会话 oc_dm_user，不新开群会话
      const extConverge = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_ext_biz',
        chatType: 'group',
        messageId: 'om_ext_1',
        text: '把刚才私聊说的支付发版开个子任务查下灰度指标',
        senderOpenId: 'ou_owner',
        senderName: 'Owner',
        isSlashCommand: false,
      });
      expect(extConverge).toEqual({
        handled: true,
        outcome: 'router_converged',
        homeChatId: 'oc_dm_user',
      });
      expect(h.localRouterTurns).toHaveLength(1);
      expect(h.localRouterTurns[0].chatId).toBe('oc_dm_user');
      expect(h.localRouterTurns[0].prompt).toContain('来源会话：oc_ext_biz');
      expect(h.localRouterTurns[0].prompt).toContain('--origin-chat oc_ext_biz');

      // 2b. 同一条跨群消息重推 → 严格幂等不重复汇聚
      const dupConverge = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_ext_biz',
        chatType: 'group',
        messageId: 'om_ext_1',
        text: '把刚才私聊说的支付发版开个子任务查下灰度指标',
        senderOpenId: 'ou_owner',
        isSlashCommand: false,
      });
      expect(dupConverge.handled && dupConverge.outcome === 'duplicate').toBe(true);
      expect(h.localRouterTurns).toHaveLength(1);

      // 3. 在主会话（oc_dm_user）里调 route --new，哪怕漏传 --origin-chat，也自动原路回发回执卡到 oc_ext_biz
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '查支付灰度指标', brief: '结合私聊背景查支付服务灰度指标' },
        { sessionId: 'sess_home', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', ownerOpenId: 'ou_owner' },
      );
      expect((routed.ticket as { originChatId: string }).originChatId).toBe('oc_ext_biz');
      expect(h.sentCards[h.sentCards.length - 1].chatId).toBe('oc_ext_biz');

      // 4. 在外部群 oc_ext_biz 直接引用该回执卡 → Fast Path 0 成本直通到 T-1，并在子话题镜像留痕
      const receiptId = String(routed.receiptMessageId);
      const extQuotePt = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_ext_biz',
        chatType: 'group',
        messageId: 'om_ext_quote',
        parentId: receiptId,
        text: '顺便看下延迟 P99',
        senderOpenId: 'ou_owner',
        senderName: 'Owner',
        isSlashCommand: false,
      });
      expect(extQuotePt.handled && extQuotePt.outcome === 'passthrough_delivered').toBe(true);
      expect(h.repliedCards.some(r =>
        r.targetMessageId === String(routed.threadRoot)
        && r.replyInThread === true
        && r.cardJson.includes('主入口直通 · T-1')
        && r.cardJson.includes('顺便看下延迟 P99'),
      )).toBe(true);

      // 4b. Router 追投 route --ticket → 同样在子话题镜像留痕
      await h.service.handleCli(
        { action: 'route', ticketId: 'T-1', message: '补充：同时对比一下昨日基线' },
        { sessionId: 'sess_home', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', ownerOpenId: 'ou_owner' },
      );
      expect(h.repliedCards.some(r =>
        r.targetMessageId === String(routed.threadRoot)
        && r.replyInThread === true
        && r.cardJson.includes('Router 追投 · T-1')
        && r.cardJson.includes('对比一下昨日基线'),
      )).toBe(true);

      // 4c. Worker relay 回传主入口 → 同时在子话题镜像展示完整回传卡片
      const relayed = await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'blocked', message: '诊断完成：建议选 A1 还是 A2？' },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: String(routed.threadRoot), turnId: h.localWorkerTurns.at(-1)!.turnId },
      );
      expect(relayed.mirrorMessageId).toBeTruthy();
      expect(h.repliedCards.some(r =>
        r.targetMessageId === String(routed.threadRoot)
        && r.replyInThread === true
        && r.cardJson.includes('已回传主入口')
        && r.cardJson.includes('建议选 A1 还是 A2'),
      )).toBe(true);

      // 5. Worker Handback → 唤醒的依然是统一主会话 oc_dm_user（而不是在 oc_ext_biz 新起会话）
      await h.service.handleCli(
        { action: 'handback', ticketId: 'T-1', reason: '用户问的是前端按钮', message: '改下首页颜色', sourceMessageId: 'om_ext_quote' },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: String(routed.threadRoot) },
      );
      expect(h.localRouterTurns).toHaveLength(2);
      expect(h.localRouterTurns[1].chatId).toBe('oc_dm_user');
      expect(h.localRouterTurns[1].prompt).toContain('来源会话：oc_ext_biz');

      // 6. 非 Owner 同事在同一个外部群发消息 → 绝不进入 Owner 的统一全局 Router
      const colleague = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_ext_biz',
        chatType: 'group',
        messageId: 'om_ext_colleague',
        text: '你好帮我看看文档',
        senderOpenId: 'ou_colleague',
        isSlashCommand: false,
      });
      expect(colleague).toEqual({ handled: false, decision: { kind: 'not_surface' } });
      expect(h.localRouterTurns).toHaveLength(2);

      // 7. 切回 per_chat 模式 → 外部群 Owner 消息不再汇聚到 oc_dm_user，而是各自群独立会话
      h.setConfig({
        enabled: true,
        routerSessionMode: 'per_chat',
        globalScope: 'all_chats',
        includeDm: true,
        defaultWorkerChatId: 'oc_worker_pool',
      });
      const perChatExt = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_ext_biz',
        chatType: 'group',
        messageId: 'om_ext_per_chat',
        text: '新聊一个话题',
        senderOpenId: 'ou_owner',
        isSlashCommand: false,
      });
      expect(perChatExt.handled).toBe(false);
      if (!perChatExt.handled) expect(perChatExt.decision.kind).toBe('router_eval');
      expect(h.localRouterTurns).toHaveLength(2);
    } finally {
      h.service.close();
    }
  });

  it('附件延迟下载透传：直通与跨群汇聚均携带 <attachments> 并写入触发摘要，非接管消息不触发下载', async () => {
    const h = setupHarness({
      enabled: true,
      routerSessionMode: 'unified',
      globalScope: 'all_chats',
      includeDm: true,
      defaultWorkerChatId: 'oc_worker_pool',
      maxInlineTickets: 12,
      maxHandbacksPerMessage: 2,
      stickySingleActiveWindowMs: 0,
    });
    try {
      // 1. 建单 T-1
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '日志排查', brief: '看下报错截图' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      const receiptId = String(routed.receiptMessageId);

      // 2. 主会话普通消息不走 Super-Agent 拦截 → resolveAttachments 不得被调用（避免重复下载）
      let homeDownloadCalls = 0;
      const homeMsg = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_dm_user',
        chatType: 'p2p',
        messageId: 'om_home_no_download',
        text: '新聊一件事',
        senderOpenId: 'ou_owner',
        isSlashCommand: false,
        resolveAttachments: async () => {
          homeDownloadCalls += 1;
          return { count: 1, block: '<attachments><image n="1" path="/tmp/a.png" /></attachments>', summary: '图片' };
        },
      });
      expect(homeMsg.handled).toBe(false);
      expect(homeDownloadCalls).toBe(0);

      // 3. 引用回执带图片+PDF 直通 → 触发延迟下载、注入 <attachments> 到 Worker、镜像留痕与事件摘要均体现附件
      let ptDownloadCalls = 0;
      const pt = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_dm_user',
        chatType: 'p2p',
        messageId: 'om_pt_attach',
        parentId: receiptId,
        text: '看下这张截图和日志',
        senderName: '测试用户',
        senderOpenId: 'ou_owner',
        isSlashCommand: false,
        resolveAttachments: async () => {
          ptDownloadCalls += 1;
          return {
            count: 2,
            block: '<attachments hint="use Read">\n  <image n="1" path="/tmp/err.png" mime_type="image/png" />\n  <file n="1" path="/tmp/app.log" />\n</attachments>',
            summary: '图片、app.log',
          };
        },
      });
      expect(pt.handled && pt.outcome === 'passthrough_delivered').toBe(true);
      expect(ptDownloadCalls).toBe(1);
      const workerPrompt = h.localWorkerTurns[h.localWorkerTurns.length - 1]!.prompt;
      expect(workerPrompt).toContain('/tmp/err.png');
      expect(workerPrompt).toContain('/tmp/app.log');
      expect(h.repliedCards.some(r => r.cardJson.includes('附 2 个附件：图片、app.log'))).toBe(true);

      // 4. 外部群跨群汇聚带截图 → 同样注入 <attachments> 及路径透传提示给统一 Router
      let convDownloadCalls = 0;
      const conv = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_ext_group',
        chatType: 'group',
        messageId: 'om_conv_attach',
        text: '[图片 1]',
        senderOpenId: 'ou_owner',
        isSlashCommand: false,
        resolveAttachments: async () => {
          convDownloadCalls += 1;
          return {
            count: 1,
            block: '<attachments hint="use Read">\n  <image n="1" path="/tmp/ext.png" mime_type="image/png" />\n</attachments>',
            summary: '图片',
          };
        },
      });
      expect(conv.handled && conv.outcome === 'router_converged').toBe(true);
      expect(convDownloadCalls).toBe(1);
      const routerPrompt = h.localRouterTurns[h.localRouterTurns.length - 1]!.prompt;
      expect(routerPrompt).toContain('/tmp/ext.png');
      expect(routerPrompt).toContain('附带对应绝对路径');
    } finally {
      h.service.close();
    }
  });

  it('宿主兜底自动回传：Worker 忘调 relay 时自动同步主入口且不发子话题重复镜像，已显式 relay 则静默去重', async () => {
    const h = setupHarness();
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '自动回传验证', brief: '排查问题' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      const threadRoot = String(routed.threadRoot);
      const cardsBefore = h.sentCards.length;
      const mirrorsBefore = h.repliedCards.length;

      // 1. Worker 结束本轮（delivered）但忘了调用 relay → 宿主自动同步到主入口、不发子话题镜像、不提前关单
      const auto1 = await h.service.onWorkerTurnSettled({
        sessionId: 'sess_w_1',
        chatId: 'oc_worker_pool',
        rootMessageId: threadRoot,
        turnId: h.localWorkerTurns[0]!.turnId,
        outcome: 'delivered',
        startedAt: 1_700_000_010_000,
        settledAt: 1_700_000_020_000,
        finalText: '已经查到根因，正在准备修复补丁。',
      });
      expect(auto1).toEqual({ relayed: true, reason: 'auto_relayed', ticketId: 'T-1' });
      expect(h.sentCards.length).toBe(cardsBefore + 1);
      expect(h.sentCards[h.sentCards.length - 1]!.cardJson).toContain('自动同步');
      expect(h.sentCards[h.sentCards.length - 1]!.cardJson).toContain('已经查到根因');
      // 子话题里 Worker 自己已经发过 final，不再重复贴镜像卡
      expect(h.repliedCards.length).toBe(mirrorsBefore);

      // 2. 同一轮再次收到通知 → 严格幂等去重
      const dup = await h.service.onWorkerTurnSettled({
        sessionId: 'sess_w_1',
        chatId: 'oc_worker_pool',
        rootMessageId: threadRoot,
        turnId: h.localWorkerTurns[0]!.turnId,
        outcome: 'delivered',
        startedAt: 1_700_000_010_000,
        settledAt: 1_700_000_020_000,
        finalText: '已经查到根因，正在准备修复补丁。',
      });
      expect(dup).toEqual({ relayed: false, reason: 'already_auto_relayed', ticketId: 'T-1' });
      expect(h.sentCards.length).toBe(cardsBefore + 1);

      // 3. 下一轮真实路由产生新代际；Worker 主动 relay 后，宿主静默跳过同回合自动回传。
      await h.service.tryHandleInbound({
        routerAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', messageId: 'om_explicit_next',
        text: '#T-1 手动汇报进展', senderOpenId: 'ou_owner', isSlashCommand: false,
      });
      await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'in_progress', message: '手动汇报进展' },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: threadRoot, turnId: h.localWorkerTurns.at(-1)!.turnId },
      );
      const cardsAfterExplicit = h.sentCards.length;
      const skipped = await h.service.onWorkerTurnSettled({
        sessionId: 'sess_w_1',
        chatId: 'oc_worker_pool',
        rootMessageId: threadRoot,
        turnId: h.localWorkerTurns.at(-1)!.turnId,
        outcome: 'delivered',
        startedAt: 9_000,
        settledAt: 15_000,
        finalText: '已通过 relay 汇报进展。',
      });
      expect(skipped).toEqual({ relayed: false, reason: 'explicit_callback_recorded', ticketId: 'T-1' });
      expect(h.sentCards.length).toBe(cardsAfterExplicit);

      // 4. 再下一轮真实路由后，Worker 举手卡住（blocked=true, outcome='no_output'）且未调 relay。
      await h.service.tryHandleInbound({
        routerAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', messageId: 'om_blocked_next',
        text: '#T-1 继续处理', senderOpenId: 'ou_owner', isSlashCommand: false,
      });
      const blockedAuto = await h.service.onWorkerTurnSettled({
        sessionId: 'sess_w_1',
        chatId: 'oc_worker_pool',
        rootMessageId: threadRoot,
        turnId: h.localWorkerTurns.at(-1)!.turnId,
        outcome: 'no_output',
        blocked: true,
        startedAt: 80_000,
        settledAt: 90_000,
        finalText: '需要你确认是否覆盖生产配置。',
      });
      expect(blockedAuto).toEqual({ relayed: true, reason: 'auto_relayed', ticketId: 'T-1' });
      expect(h.sentCards[h.sentCards.length - 1]!.cardJson).toContain('需关注（自动同步）');
    } finally {
      h.service.close();
    }
  });

  it('通用外部渠道接入：首条走全局 Router 建单自动绑定 external 订阅，relay 自动结算结果，后续追问零成本直通', async () => {
    const h = setupHarness({
      enabled: true,
      routerSessionMode: 'unified',
      routerHomeChatId: 'oc_dm_user',
      includeDm: true,
      defaultWorkerChatId: 'oc_worker_pool',
      maxInlineTickets: 12,
      maxHandbacksPerMessage: 2,
      stickySingleActiveWindowMs: 0,
    });
    try {
      // 1. 外部渠道首次发来请求 → 走 Slow Path 汇聚至全局 Router，记录 pending external turn
      const first = await h.service.handleExternalInbound({
        requestId: 'req_ext_1',
        externalChatId: 'ext_chat_99',
        externalThreadId: 'ext_thread_1',
        senderName: '外部同事',
        text: '帮忙查一下导出失败原因',
      });
      expect(first.path).toBe('router_eval');
      expect(first.status).toBe('pending');
      expect(h.localRouterTurns).toHaveLength(1);
      expect(h.localRouterTurns[0]!.prompt).toContain('req_ext_1');
      expect(h.localRouterTurns[0]!.prompt).toContain('--external-chat "ext_chat_99"');

      // 2. Router 建单并附带 --external-chat / --external-ref / --external-request → 自动登记 external 订阅并绑定 req_ext_1
      const routed = await h.service.handleCli(
        {
          action: 'route',
          isNew: true,
          title: '外部导出排障',
          brief: '排查导出失败',
          externalChatId: 'ext_chat_99',
          externalRefId: 'ext_thread_1',
          externalRequestId: 'req_ext_1',
        },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      const threadRoot = String(routed.threadRoot);

      // 3. Worker 结束本轮（或显式 relay）→ 自动结算 req_ext_1 为 completed 并写入答复
      await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'in_progress', message: '根因已定位：超时配置偏小。' },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: threadRoot, turnId: 'sa-ext:req_ext_1' },
      );
      const queried = await h.service.handleExternalInbound({
        requestId: 'req_ext_1',
        externalChatId: 'ext_chat_99',
        externalThreadId: 'ext_thread_1',
        text: '重复请求应幂等返回已结算结果',
      });
      expect(queried.status).toBe('completed');
      expect(queried.turn.replyText).toBe('根因已定位：超时配置偏小。');

      // 4. 同一外部话题追问（新 requestId）→ 命中 external 订阅，0 Router 成本直接投递子 Worker！
      const routerTurnsBefore = h.localRouterTurns.length;
      const followUp = await h.service.handleExternalInbound({
        requestId: 'req_ext_2',
        externalChatId: 'ext_chat_99',
        externalThreadId: 'ext_thread_1',
        senderName: '外部同事',
        text: '那怎么改配置呢？',
      });
      expect(followUp.path).toBe('passthrough_external');
      expect(followUp.ticketId).toBe('T-1');
      expect(h.localRouterTurns.length).toBe(routerTurnsBefore);

      // 5. Worker 忘调 relay，宿主兜底自动回传也应自动结算 req_ext_2！
      await h.service.onWorkerTurnSettled({
        sessionId: 'sess_w_1',
        chatId: 'oc_worker_pool',
        rootMessageId: threadRoot,
        turnId: 'sa-ext:req_ext_2',
        outcome: 'delivered',
        startedAt: 80_000,
        settledAt: 90_000,
        finalText: '把 timeout_ms 改到 30000 即可。',
      });
      const settled2 = await h.service.handleExternalInbound({
        requestId: 'req_ext_2',
        externalChatId: 'ext_chat_99',
        externalThreadId: 'ext_thread_1',
        text: 'idempotent check',
      });
      expect(settled2.status).toBe('completed');
      expect(settled2.turn.replyText).toBe('把 timeout_ms 改到 30000 即可。');

      // 6. Router 直接回复外部请求（无需建单）
      await h.service.handleExternalInbound({
        requestId: 'req_ext_direct',
        externalChatId: 'ext_chat_100',
        externalThreadId: 'ext_thread_direct',
        text: '现在几点了？',
      });
      await h.service.handleCli(
        { action: 'external-reply', externalRequestId: 'req_ext_direct', message: '现在是 21:20。' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      const directDone = await h.service.handleExternalInbound({
        requestId: 'req_ext_direct',
        externalChatId: 'ext_chat_100',
        externalThreadId: 'ext_thread_direct',
        text: 'idempotent check',
      });
      expect(directDone.status).toBe('completed');
      expect(directDone.turn.replyText).toBe('现在是 21:20。');

      // 7. 同话题工单被 relay completed 标为 done 后，再次追问应自动重开并零成本复用原 Worker 管道
      await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'completed', message: '本轮已完成。' },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', chatType: 'group', rootMessageId: threadRoot, turnId: h.localWorkerTurns.at(-1)!.turnId },
      );
      const routerTurnsBeforeReopen = h.localRouterTurns.length;
      const followAfterDone = await h.service.handleExternalInbound({
        requestId: 'req_ext_after_done',
        externalChatId: 'ext_chat_99',
        externalThreadId: 'ext_thread_1',
        text: '再帮我补测一下边界情况',
      });
      expect(followAfterDone.path).toBe('passthrough_external');
      expect(followAfterDone.ticketId).toBe('T-1');
      expect(h.localRouterTurns.length).toBe(routerTurnsBeforeReopen);

      // 8. 人工显式 close 后：挂起的外部请求立刻 fail-fast（不再苦等超时），且同话题不再直通
      await h.service.handleCli(
        { action: 'close', ticketId: 'T-1' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      const failedAfterClose = await h.service.handleExternalInbound({
        requestId: 'req_ext_after_done',
        externalChatId: 'ext_chat_99',
        externalThreadId: 'ext_thread_1',
        text: 'idempotent check',
      });
      expect(failedAfterClose.status).toBe('failed');
      expect(failedAfterClose.turn.error).toBe('ticket_closed');
      const afterClosedInbound = await h.service.handleExternalInbound({
        requestId: 'req_ext_after_closed',
        externalChatId: 'ext_chat_99',
        externalThreadId: 'ext_thread_1',
        text: '彻底断开后发新消息',
      });
      expect(afterClosedInbound.path).toBe('router_eval');
    } finally {
      h.service.close();
    }
  });

  it('崩溃恢复：启动接管 admitted 原始载荷并投递一次，随后同 messageId 严格幂等', async () => {
    const h1 = setupHarness();
    const dataDir = h1.dataDir;
    try {
      await h1.service.handleCli(
        { action: 'route', isNew: true, title: '崩溃恢复', brief: '保留原 Worker' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p' },
      );
      const message: SuperAgentInboundMessage = {
        routerAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p',
        messageId: 'om_crash_recovery', text: '#T-1 继续', senderOpenId: 'ou_owner', isSlashCommand: false,
      };
      const seeded = h1.rawStore();
      try {
        seeded.claimRoutingEvent({
          routerAppId: 'cli_router', sourceChatId: message.chatId, sourceMessageId: message.messageId,
          path: 'passthrough_tag', ticketId: 'T-1', recoveryPayload: JSON.stringify({ message }), now: 1_000,
        });
      } finally {
        seeded.close();
      }
    } finally {
      h1.service.close();
    }

    const h2 = setupHarness(undefined, dataDir);
    try {
      await h2.service.recoverStale({ startup: true });
      expect(h2.localWorkerTurns).toHaveLength(1);
      expect(h2.localWorkerTurns[0].turnId).toBe('sa-pt:om_crash_recovery:T-1');
      const store = h2.rawStore();
      try {
        expect(store.getRoutingEvent('cli_router', 'om_crash_recovery')?.status).toBe('delivered');
      } finally {
        store.close();
      }
      const duplicate = await h2.service.tryHandleInbound({
        routerAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p',
        messageId: 'om_crash_recovery', text: '#T-1 继续', senderOpenId: 'ou_owner', isSlashCommand: false,
      });
      expect(duplicate.handled && duplicate.outcome === 'duplicate').toBe(true);
      expect(h2.localWorkerTurns).toHaveLength(1);
    } finally {
      h2.service.close();
    }
  });

  it('崩溃恢复：外部 dispatching 请求启动重投并保留原文，accepted 不自动重复执行', async () => {
    const h1 = setupHarness();
    const dataDir = h1.dataDir;
    try {
      await h1.service.handleCli(
        { action: 'route', isNew: true, title: '外部崩溃恢复', brief: '保留原 Worker' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p' },
      );
      const store = h1.rawStore();
      try {
        store.createExternalTurn({
          requestId: 'req_restart', routerAppId: 'cli_router', externalChatId: 'ext_c', externalThreadId: 'ext_t',
          ticketId: 'T-1', path: 'passthrough_tag', now: 1_000,
          requestPayload: JSON.stringify({ requestId: 'req_restart', externalChatId: 'ext_c', externalThreadId: 'ext_t', text: '#T-1 原始正文' }),
        });
        store.createExternalTurn({
          requestId: 'req_accepted', routerAppId: 'cli_router', externalChatId: 'ext_c', externalThreadId: 'ext_t',
          ticketId: 'T-1', path: 'passthrough_tag', now: 1_000,
          requestPayload: JSON.stringify({ requestId: 'req_accepted', externalChatId: 'ext_c', externalThreadId: 'ext_t', text: '#T-1 不应重放' }),
        });
        store.markExternalTurnAccepted('cli_router','req_accepted', 1_001);
      } finally {
        store.close();
      }
    } finally {
      h1.service.close();
    }

    const h2 = setupHarness(undefined, dataDir);
    try {
      await h2.service.recoverStale({ startup: true });
      expect(h2.localWorkerTurns).toHaveLength(1);
      expect(h2.localWorkerTurns[0].turnId).toBe('sa-ext:req_restart');
      expect(h2.localWorkerTurns[0].prompt).toContain('原始正文');
      const store = h2.rawStore();
      try {
        expect(store.getExternalTurn('cli_router', 'req_restart')).toMatchObject({ status: 'pending', deliveryState: 'accepted', deliveryAttempts: 2 });
        expect(store.getExternalTurn('cli_router', 'req_accepted')).toMatchObject({ status: 'pending', deliveryState: 'accepted', deliveryAttempts: 1 });
      } finally {
        store.close();
      }
      await h2.service.handleExternalInbound({ requestId: 'req_restart', externalChatId: 'ext_c', externalThreadId: 'ext_t', text: '轮询不重复执行' });
      expect(h2.localWorkerTurns).toHaveLength(1);
    } finally {
      h2.service.close();
    }
  });

  it('外部失败可用同 requestId 重试；等待结果超时先失败，迟到 relay 仍结算并清错', async () => {
    const h = setupHarness();
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '外部重试', brief: '验证投递与结果租约' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p' },
      );
      h.failNextLocalWorkerOnce();
      await expect(h.service.handleExternalInbound({
        requestId: 'req_retry', externalChatId: 'ext_c', externalThreadId: 'ext_t', text: '#T-1 第一次原始正文',
      })).rejects.toMatchObject({ status: 502, code: 'external_passthrough_failed' });

      const retried = await h.service.handleExternalInbound({
        requestId: 'req_retry', externalChatId: 'ext_c', externalThreadId: 'ext_t', text: '轮询文本不能替换原始请求',
      });
      expect(retried).toMatchObject({ status: 'pending', ticketId: 'T-1' });
      expect(h.localWorkerTurns).toHaveLength(2);
      expect(h.localWorkerTurns[1].prompt).toContain('第一次原始正文');
      expect(h.localWorkerTurns[1].prompt).not.toContain('轮询文本不能替换原始请求');

      h.setNow(10_000 + SUPERAGENT_LIMITS.externalResultTimeoutMs + 1);
      const timedOut = await h.service.handleExternalInbound({
        requestId: 'req_retry', externalChatId: 'ext_c', externalThreadId: 'ext_t', text: '查询超时状态',
      });
      expect(timedOut).toMatchObject({ status: 'failed' });
      expect(timedOut.turn.error).toBe('external_result_timeout');
      expect(h.localWorkerTurns).toHaveLength(2);

      await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'in_progress', message: '迟到但真实的 Worker 结果' },
        { sessionId: 'sess_w', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: String(routed.threadRoot), turnId: 'sa-ext:req_retry' },
      );
      const store = h.rawStore();
      try {
        expect(store.getExternalTurn('cli_router', 'req_retry')).toMatchObject({ status: 'completed', replyText: '迟到但真实的 Worker 结果' });
        expect(store.getExternalTurn('cli_router', 'req_retry')?.error).toBeUndefined();
      } finally {
        store.close();
      }
    } finally {
      h.service.close();
    }
  });

  it('Handback 省略或伪造来源 ID 仍受同工单硬顶，新真人回合才重置预算', async () => {
    const h = setupHarness();
    try {
      await h.service.handleCli(
        { action: 'route', isNew: true, title: '防环', brief: '验证省略与伪造来源' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p' },
      );
      const caller = { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread' as const };
      for (const sourceMessageId of [undefined, 'om_forged_1']) {
        await h.service.handleCli(
          { action: 'handback', ticketId: 'T-1', reason: '越界', message: '原始消息', ...(sourceMessageId ? { sourceMessageId } : {}) },
          caller,
        );
      }
      await expect(h.service.handleCli(
        { action: 'handback', ticketId: 'T-1', sourceMessageId: 'om_forged_2', reason: '再次越界', message: '原始消息' }, caller,
      )).rejects.toMatchObject({ code: 'handback_limit_exceeded' });

      const fresh = await h.service.tryHandleInbound({
        routerAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', messageId: 'om_new_human_turn',
        text: '#T-1 新的真人追问', senderOpenId: 'ou_owner', isSlashCommand: false,
      });
      expect(fresh.handled && fresh.outcome === 'passthrough_delivered').toBe(true);
      const allowed = await h.service.handleCli(
        { action: 'handback', ticketId: 'T-1', reason: '新消息仍可退回一次', message: '新的真人追问' }, caller,
      );
      expect(allowed.sourceMessageId).toBe('om_new_human_turn');
    } finally {
      h.service.close();
    }
  });

  it('Handback 跨工单重路由仍继承同一原始消息防环计数', async () => {
    const h = setupHarness();
    try {
      const caller = { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p' as const, ownerOpenId: 'ou_owner' };
      await h.service.handleCli({ action: 'route', isNew: true, title: '工单一', brief: '第一跳' }, caller);
      const first = await h.service.handleCli(
        { action: 'handback', ticketId: 'T-1', reason: '不属于工单一', message: '同一原始消息' },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread' },
      );
      await h.service.handleCli({ action: 'route', isNew: true, title: '工单二', brief: '第二跳' }, caller);
      const second = await h.service.handleCli(
        { action: 'handback', ticketId: 'T-2', reason: '不属于工单二', message: '同一原始消息' },
        { sessionId: 'sess_w_2', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread' },
      );
      expect(second.sourceMessageId).toBe(first.sourceMessageId);
      expect(second.handbackCount).toBe(2);
      await h.service.handleCli({ action: 'route', isNew: true, title: '工单三', brief: '第三跳' }, caller);
      await expect(h.service.handleCli(
        { action: 'handback', ticketId: 'T-3', reason: '第三跳必须熔断', message: '同一原始消息' },
        { sessionId: 'sess_w_3', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread' },
      )).rejects.toMatchObject({ code: 'handback_limit_exceeded' });
    } finally {
      h.service.close();
    }
  });

  it('多目标部分交接失败落 retryable failed，重投只补未成功工单', async () => {
    const h = setupHarness();
    try {
      const caller = { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p' as const };
      await h.service.handleCli({ action: 'route', isNew: true, title: '目标一', brief: '一' }, caller);
      await h.service.handleCli({ action: 'route', isNew: true, title: '目标二', brief: '二' }, caller);
      const seeded = h.rawStore();
      try {
        seeded.subscribe('cli_router', 'T-1', 'anchor_msg', 'oc_dm_user', 'om_shared_anchor');
        seeded.subscribe('cli_router', 'T-2', 'anchor_msg', 'oc_dm_user', 'om_shared_anchor');
      } finally {
        seeded.close();
      }
      h.failNextLocalWorkerOnce();
      const input: SuperAgentInboundMessage = {
        routerAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', parentId: 'om_shared_anchor',
        messageId: 'om_partial_fanout', text: '共同追问', senderOpenId: 'ou_owner', isSlashCommand: false,
      };
      const first = await h.service.tryHandleInbound(input);
      expect(first.handled && first.outcome === 'passthrough_delivered').toBe(true);
      const store = h.rawStore();
      try {
        const event = store.getRoutingEvent('cli_router', 'om_partial_fanout');
        expect(event?.status).toBe('failed');
        expect(event?.deliveredTicketIds).toHaveLength(1);
      } finally {
        store.close();
      }
      const beforeRetry = h.localWorkerTurns.length;
      const second = await h.service.tryHandleInbound(input);
      expect(second.handled && second.outcome === 'passthrough_delivered').toBe(true);
      expect(h.localWorkerTurns.length).toBe(beforeRetry + 1);
      const verify = h.rawStore();
      try {
        expect(verify.getRoutingEvent('cli_router', 'om_partial_fanout')).toMatchObject({ status: 'delivered' });
        expect(verify.getRoutingEvent('cli_router', 'om_partial_fanout')?.deliveredTicketIds).toHaveLength(2);
      } finally {
        verify.close();
      }
    } finally {
      h.service.close();
    }
  });

  it('Worker 交接后的记账异常保持 handled，重试不再次注入 Worker', async () => {
    const h = setupHarness();
    const originalSettle = SuperAgentStore.prototype.settleRoutingEvent;
    const settle = vi.spyOn(SuperAgentStore.prototype, 'settleRoutingEvent');
    try {
      await h.service.handleCli(
        { action: 'route', isNew: true, title: '交接后异常', brief: '不得回落普通管线' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p' },
      );
      const input: SuperAgentInboundMessage = {
        routerAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', messageId: 'om_post_handoff_error',
        text: '#T-1 已接受但结算失败', senderOpenId: 'ou_owner', isSlashCommand: false,
      };
      settle.mockImplementation(function (this: SuperAgentStore, appId, messageId, status, opts) {
        if (messageId === input.messageId && status === 'delivered') throw new Error('sqlite_settle_failed');
        return originalSettle.call(this, appId, messageId, status, opts);
      });
      const first = await h.service.tryHandleInbound(input);
      expect(first.handled && first.outcome === 'passthrough_failed').toBe(true);
      expect(h.localWorkerTurns).toHaveLength(2);
      settle.mockRestore();
      const second = await h.service.tryHandleInbound(input);
      expect(second.handled && second.outcome === 'passthrough_delivered').toBe(true);
      expect(h.localWorkerTurns).toHaveLength(2);
    } finally {
      settle.mockRestore();
      h.service.close();
    }
  });

  it('Handback Router 交接失败释放事件与工单预算，重试复用同一 turnId', async () => {
    const h = setupHarness();
    try {
      await h.service.handleCli(
        { action: 'route', isNew: true, title: 'Handback 失败恢复', brief: '验证预留回滚' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p' },
      );
      h.failNextLocalRouterOnce();
      const request = { action: 'handback' as const, ticketId: 'T-1', reason: '越界', message: '原始消息' };
      const caller = { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread' as const };
      await expect(h.service.handleCli(request, caller)).rejects.toThrow('router_pending_repo');
      const store = h.rawStore();
      try {
        expect(store.getRoutingEvent('cli_router', 'handback:T-1')).toMatchObject({ status: 'failed', handbackCount: 0 });
        expect(store.getTicket('cli_router', 'T-1')?.handbackCount).toBe(0);
      } finally {
        store.close();
      }
      const retried = await h.service.handleCli(request, caller);
      expect(retried.handbackCount).toBe(1);
      expect(h.localRouterTurns).toHaveLength(1);
      expect(h.localRouterTurns[0].turnId).toBe('sa-hb:handback:T-1:1');
    } finally {
      h.service.close();
    }
  });

  it('自动 relay 发送失败不记完成，同 turn 恢复后可重试且成功后才去重', async () => {
    const h = setupHarness();
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '自动回传', brief: '验证网络失败' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p' },
      );
      const input = {
        sessionId: 'sess_w_1', chatId: 'oc_worker_pool', rootMessageId: String(routed.threadRoot),
        turnId: 'sa-pt:om_auto_retry:T-1', outcome: 'delivered' as const, finalText: '真实最终结果',
      };
      h.failNextRelaySends();
      expect(await h.service.onWorkerTurnSettled(input)).toMatchObject({ relayed: false, reason: 'relay_error' });
      const cardsBeforeRetry = h.sentCards.length;
      expect(await h.service.onWorkerTurnSettled(input)).toMatchObject({ relayed: true, reason: 'auto_relayed' });
      expect(h.sentCards.length).toBe(cardsBeforeRetry + 1);
      expect(await h.service.onWorkerTurnSettled(input)).toMatchObject({ relayed: false, reason: 'already_auto_relayed' });
      expect(h.sentCards.length).toBe(cardsBeforeRetry + 1);
    } finally {
      h.service.close();
    }
  });

  it('迟到 relay 保留 closed 终态，sticky 唯一性不受注入条数截断', async () => {
    const h = setupHarness({
      enabled: true, includeDm: true, defaultWorkerChatId: 'oc_worker_pool', maxInlineTickets: 1,
      maxHandbacksPerMessage: 2, stickySingleActiveWindowMs: 60_000,
    });
    try {
      const caller = { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p' as const, callerOpenId: 'ou_owner' };
      const routed = await h.service.handleCli({ action: 'route', isNew: true, title: '终态', brief: '关闭后迟到回传' }, caller);
      await h.service.handleCli({ action: 'close', ticketId: 'T-1' }, caller);
      await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'in_progress', message: '迟到结果只留痕' },
        { sessionId: 'sess_w', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: String(routed.threadRoot) },
      );
      const store = h.rawStore();
      try {
        expect(store.getTicket('cli_router', 'T-1')?.status).toBe('closed');
      } finally {
        store.close();
      }
      await h.service.handleCli({ action: 'route', isNew: true, title: '第二活跃工单', brief: '两个活跃' }, caller);
      await h.service.handleCli({ action: 'route', isNew: true, title: '第三活跃工单', brief: '确实不唯一' }, caller);
      h.setNow(40_000);
      const decision = await h.service.tryHandleInbound({
        routerAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', messageId: 'om_not_unique',
        text: '不应误粘性直通', senderOpenId: 'ou_owner', isSlashCommand: false,
      });
      expect(decision.handled).toBe(false);
      if (!decision.handled) expect(decision.decision.kind).toBe('router_eval');
    } finally {
      h.service.close();
    }
  });

  it('跨 Bot 活跃会话发现与中途认领桥接：支持非 Super-Agent 老会话无损接管、复用与权限隔离', async () => {
    const h = setupHarness();
    try {
      h.setPeerSessions([
        {
          sessionId: 'sess_router_main',
          larkAppId: 'cli_router',
          botName: 'RouterBot',
          chatId: 'oc_dm_user',
          chatType: 'p2p',
          title: 'Global Router',
          status: 'active',
          lastActiveAt: 90_000,
        },
        {
          sessionId: 'sess_dev_billing',
          larkAppId: 'cli_dev_worker',
          botName: 'DevWorker',
          chatId: 'oc_dev_group_a',
          chatName: '商业化需求开发群',
          chatType: 'group',
          scope: 'thread',
          rootMessageId: 'om_dev_root_1',
          title: '优惠券计费重构',
          workingDir: '/repo/billing',
          status: 'active',
          lastActiveAt: 80_000,
        },
        {
          sessionId: 'sess_chat_scope_oncall',
          larkAppId: 'cli_dev_worker',
          botName: 'DevWorker',
          chatId: 'oc_dev_group_chat_scope',
          chatName: '网关热修群',
          chatType: 'group',
          scope: 'chat',
          title: '网关 502 热修',
          workingDir: '/repo/gateway',
          status: 'active',
          lastActiveAt: 70_000,
        },
      ]);

      const ownerCaller = {
        sessionId: 'sess_router_main',
        larkAppId: 'cli_router',
        chatId: 'oc_dm_user',
        chatType: 'p2p' as const,
        callerOpenId: 'ou_owner',
        ownerOpenId: 'ou_owner',
      };

      // 1. 非 Owner 严禁枚举跨 Bot 会话或中途认领
      await expect(
        h.service.handleCli(
          { action: 'sessions', query: '计费' },
          { ...ownerCaller, callerOpenId: 'ou_colleague', ownerOpenId: 'ou_colleague' },
        ),
      ).rejects.toMatchObject({ code: 'superagent_owner_required' });
      await expect(
        h.service.handleCli(
          { action: 'route', adoptSessionId: 'sess_dev_billing', brief: '排查问题' },
          { ...ownerCaller, callerOpenId: 'ou_colleague', ownerOpenId: 'ou_colleague' },
        ),
      ).rejects.toMatchObject({ code: 'superagent_owner_required' });

      // 2. Owner 关键词搜索：过滤掉 Router 自身会话，精准命中目标开发群会话
      const found = await h.service.handleCli({ action: 'sessions', query: '商业化' }, ownerCaller);
      const foundSessions = found.sessions as SuperAgentDiscoverableSession[];
      expect(foundSessions).toHaveLength(1);
      expect(foundSessions[0]?.sessionId).toBe('sess_dev_billing');
      expect(foundSessions[0]?.boundTicketId).toBeUndefined();

      // 3. 禁止认领 Router 自身会话
      await expect(
        h.service.handleCli({ action: 'route', adoptSessionId: 'sess_router_main', brief: 'self' }, ownerCaller),
      ).rejects.toMatchObject({ code: 'cannot_adopt_router_session' });

      // 4. 从外部排查群 B 发起请求 → 中途认领开发群 A 的老会话（不新建线程），并绑定外部订阅与请求 ID
      await h.service.handleExternalInbound({
        requestId: 'req_bridge_1',
        externalChatId: 'ext_troubleshoot_group_b',
        externalThreadId: 'ext_thread_b1',
        senderName: '排查同事',
        text: '刚上线的优惠券计费报错了，帮忙查一下',
      });
      const adopted = await h.service.handleCli(
        {
          action: 'route',
          adoptSessionId: 'sess_dev_billing',
          workerAppId: 'cli_dev_worker',
          brief: '排查群 B 反馈优惠券计费上线报错，请结合当前开发上下文定位根因。',
          externalChatId: 'ext_troubleshoot_group_b',
          externalRefId: 'ext_thread_b1',
          externalRequestId: 'req_bridge_1',
        },
        ownerCaller,
      );
      expect(adopted.mode).toBe('adopt');
      expect(adopted.reusedTicket).toBe(false);
      expect((adopted.ticket as { ticketId: string }).ticketId).toBe('T-1');
      // 必须直接投递给开发群 A 的原 Bot 与原话题根，不发新种子消息
      expect(h.peerDeliveries).toHaveLength(1);
      expect(h.peerDeliveries[0]?.targetAppId).toBe('cli_dev_worker');
      expect(h.peerDeliveries[0]?.payload.workerChatId).toBe('oc_dev_group_a');
      expect(h.peerDeliveries[0]?.payload.workerThreadRoot).toBe('om_dev_root_1');
      expect(h.peerDeliveries[0]?.payload.workerSessionId).toBe('sess_dev_billing');

      // 5. 再次查询 sessions 应标注已绑定 T-1；重复 adopt 同一会话应复用 T-1 而非建重复工单
      const listedAgain = await h.service.handleCli({ action: 'sessions', query: '商业化' }, ownerCaller);
      expect((listedAgain.sessions as SuperAgentDiscoverableSession[])[0]?.boundTicketId).toBe('T-1');
      const adoptedAgain = await h.service.handleCli(
        {
          action: 'route',
          adoptSessionId: 'sess_dev_billing',
          workerAppId: 'cli_dev_worker',
          brief: '补充排查日志 ID',
        },
        ownerCaller,
      );
      expect(adoptedAgain.reusedTicket).toBe(true);
      expect((adoptedAgain.ticket as { ticketId: string }).ticketId).toBe('T-1');

      // 6. 跨 Bot 老会话回合结束未手动 relay，Worker 侧宿主兜底自动回传经 forwardRouterCallback 自动结算外部请求 req_bridge_1
      const peerWorkerService = createSuperAgentService({
        larkAppId: 'cli_dev_worker',
        dataDir: h.dataDir,
        getConfig: () => ({ enabled: false }),
        sendText: async () => 'om_peer_unused',
        replyText: async () => 'om_peer_reply_unused',
        deliverLocalWorkerTurn: async () => ({ sessionId: 'sess_dev_billing', created: false }),
        deliverLocalRouterTurn: async () => ({ sessionId: 'sess_unused', created: false }),
        forwardRouterCallback: async (_routerAppId, payload) => ({
          ok: true,
          status: 200,
          body: await h.service.handleRouterCallback(payload),
        }),
        now: () => 60_000,
      });
      try {
        await peerWorkerService.onWorkerTurnSettled({
          sessionId: 'sess_dev_billing',
          chatId: 'oc_dev_group_a',
          rootMessageId: 'om_dev_root_1',
          turnId: 'sa-ext:req_bridge_1',
          outcome: 'delivered',
          startedAt: 50_000,
          settledAt: 60_000,
          finalText: '已定位：满减券精度截断导致 NPE，已提交修复 MR。',
        });
      } finally {
        peerWorkerService.close();
      }
      const settledExt = await h.service.handleExternalInbound({
        requestId: 'req_bridge_1',
        externalChatId: 'ext_troubleshoot_group_b',
        externalThreadId: 'ext_thread_b1',
        text: 'idempotent check',
      });
      expect(settledExt.status).toBe('completed');
      expect(settledExt.turn.replyText).toBe('已定位：满减券精度截断导致 NPE，已提交修复 MR。');

      // 7. 支持认领无 rootMessageId 的 chat-scope 普通群会话，并支持后续同话题零成本直通
      const adoptedChatScope = await h.service.handleCli(
        {
          action: 'route',
          adoptSessionId: 'sess_chat_scope_oncall',
          workerAppId: 'cli_dev_worker',
          brief: '排查网关 502 突刺',
          externalChatId: 'ext_gateway_group',
          externalRefId: 'ext_gateway_thread',
        },
        ownerCaller,
      );
      expect((adoptedChatScope.ticket as { ticketId: string }).ticketId).toBe('T-2');
      const followChatScope = await h.service.handleExternalInbound({
        requestId: 'req_gw_follow',
        externalChatId: 'ext_gateway_group',
        externalThreadId: 'ext_gateway_thread',
        text: '再看下灰度节点指标',
      });
      expect(followChatScope.path).toBe('passthrough_external');
      expect(followChatScope.ticketId).toBe('T-2');
    } finally {
      h.service.close();
    }
  });

  it('sessions 默认发现真实运行时态会话（idle/working/dormant），仅排除 closed；--all 才含 closed', async () => {
    const h = setupHarness();
    try {
      h.setPeerSessions([
        { sessionId: 's_idle', larkAppId: 'cli_dev', chatId: 'oc_g1', chatType: 'group', scope: 'thread', rootMessageId: 'om_r1', title: '空闲老会话', status: 'idle' },
        { sessionId: 's_working', larkAppId: 'cli_dev', chatId: 'oc_g2', chatType: 'group', scope: 'thread', rootMessageId: 'om_r2', title: '正在跑的会话', status: 'working' },
        { sessionId: 's_dormant', larkAppId: 'cli_dev', chatId: 'oc_g3', chatType: 'group', scope: 'chat', title: '挂起但逻辑活跃', status: 'dormant' },
        { sessionId: 's_closed', larkAppId: 'cli_dev', chatId: 'oc_g4', chatType: 'group', scope: 'chat', title: '已关闭', status: 'closed' },
      ]);
      const ownerCaller = {
        sessionId: 's_router', larkAppId: 'cli_router', chatId: 'oc_dm', chatType: 'p2p' as const,
        callerOpenId: 'ou_owner', ownerOpenId: 'ou_owner',
      };

      // 默认（无 --all）：真实行状态是 idle/working/dormant，都应能发现；closed 排除。
      const found = await h.service.handleCli({ action: 'sessions' }, ownerCaller);
      const ids = (found.sessions as SuperAgentDiscoverableSession[]).map(s => s.sessionId).sort();
      expect(ids).toEqual(['s_dormant', 's_idle', 's_working']);

      // --all：包含 closed。
      const all = await h.service.handleCli({ action: 'sessions', all: true }, ownerCaller);
      const allIds = (all.sessions as SuperAgentDiscoverableSession[]).map(s => s.sessionId).sort();
      expect(allIds).toContain('s_closed');
      expect(allIds).toHaveLength(4);
    } finally {
      h.service.close();
    }
  });

  it('管理与回调鉴权：非 Router 面拒绝管理，伪造 Worker 零副作用，跨 Bot 同号按绑定转发', async () => {
    const h = setupHarness();
    try {
      await h.service.handleCli(
        { action: 'route', isNew: true, title: '本地同号工单', brief: '不得被远程回调污染' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p' },
      );
      await expect(h.service.handleCli(
        { action: 'list', all: true },
        { sessionId: 'sess_side', larkAppId: 'cli_router', chatId: 'oc_side_group', chatType: 'group', callerOpenId: 'ou_owner' },
      )).rejects.toMatchObject({ status: 403, code: 'superagent_router_required' });
      await expect(h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'in_progress', message: '伪造回传' },
        { sessionId: 'sess_evil', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: 'om_unbound_root' },
      )).rejects.toMatchObject({ status: 403, code: 'worker_binding_required' });

      const seeded = h.rawStore();
      try {
        seeded.createTicket({
          routerAppId: 'cli_remote', title: '远程同号工单', status: 'running', originChatId: 'oc_remote_origin',
          workerAppId: 'cli_router', workerChatId: 'oc_remote_worker', workerThreadRoot: 'om_remote_worker_root', now: 1,
        });
      } finally {
        seeded.close();
      }
      const cardsBefore = h.sentCards.length;
      await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'in_progress', message: '远程 Worker 的真实回传' },
        { sessionId: 'sess_remote', larkAppId: 'cli_router', chatId: 'oc_remote_worker', scope: 'thread', rootMessageId: 'om_remote_worker_root' },
      );
      expect(h.routerCallbacks).toHaveLength(1);
      expect(h.routerCallbacks[0]).toMatchObject({ routerAppId: 'cli_remote', workerAppId: 'cli_router', workerThreadRoot: 'om_remote_worker_root' });
      expect(h.sentCards).toHaveLength(cardsBefore);
      await expect(h.service.handleCli(
        { action: 'relay', ticketId: 'T-2', status: 'in_progress', message: '同一线程伪造其他工单' },
        { sessionId: 'sess_remote', larkAppId: 'cli_router', chatId: 'oc_remote_worker', scope: 'thread', rootMessageId: 'om_remote_worker_root' },
      )).rejects.toMatchObject({ status: 403, code: 'ticket_worker_mismatch' });
      expect(h.routerCallbacks).toHaveLength(1);
      const verify = h.rawStore();
      try {
        expect(verify.getTicket('cli_router', 'T-1')?.summary).not.toBe('远程 Worker 的真实回传');
      } finally {
        verify.close();
      }
      await expect(h.service.handleRouterCallback({
        kind: 'relay', routerAppId: 'cli_router', workerAppId: 'cli_router', workerChatId: 'oc_remote_worker',
        workerThreadRoot: 'om_remote_worker_root', request: { action: 'relay', ticketId: 'T-1', message: '错误分区也应拒绝' },
      })).rejects.toMatchObject({ status: 403, code: 'worker_binding_required' });
    } finally {
      h.service.close();
    }
  });

  it('unified home 非 Owner 禁止普通回落，外部群 F3 也不能借订阅 root 绕过入口面', async () => {
    const h = setupHarness({
      enabled: true, includeDm: true, globalScope: 'all_chats', routerHomeChatId: 'oc_external_home',
      defaultWorkerChatId: 'oc_worker_pool', maxHandbacksPerMessage: 2,
    });
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '私有路由', brief: '非 Owner 不得进入' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_external_home', chatType: 'group', callerOpenId: 'ou_owner' },
      );
      const seeded = h.rawStore();
      try {
        seeded.subscribe('cli_router', 'T-1', 'thread', 'oc_external_home', 'om_subscribed_external_root');
      } finally {
        seeded.close();
      }
      const beforeWorkers = h.localWorkerTurns.length;
      const beforeRouters = h.localRouterTurns.length;
      const deniedHome = await h.service.tryHandleInbound({
        routerAppId: 'cli_router', chatId: 'oc_external_home', chatType: 'group', messageId: 'om_nonowner_home',
        text: '普通消息也不能复用私有主会话', senderOpenId: 'ou_colleague', isSlashCommand: false,
      });
      expect(deniedHome).toMatchObject({ handled: true, outcome: 'access_denied' });
      const deniedF3 = await h.service.tryHandleInbound({
        routerAppId: 'cli_router', chatId: 'oc_external_home', chatType: 'group', rootId: 'om_subscribed_external_root',
        messageId: 'om_nonowner_f3', text: '借订阅直通', senderOpenId: 'ou_colleague', isSlashCommand: false,
      });
      expect(deniedF3).toMatchObject({ handled: true, outcome: 'access_denied' });
      expect(h.localWorkerTurns).toHaveLength(beforeWorkers);
      expect(h.localRouterTurns).toHaveLength(beforeRouters);
      expect(String(routed.threadRoot)).toMatch(/^om_/);
    } finally {
      h.service.close();
    }
  });

  it('adopt/已有工单本地投递携带精确恢复会话与工作目录', async () => {
    const h = setupHarness();
    try {
      await h.service.handleWorkerDeliver({
        routerAppId: 'cli_router', ticketId: 'T-9', ticketTitle: '恢复老会话', originChatId: 'oc_dm_user',
        workerChatId: 'oc_old_chat', workerSessionId: 'sess_closed_old', turnId: 'sa-adopt:T-9:10000',
        prompt: '结合旧 transcript 继续', workingDir: '/repo/old-project',
      });
      expect(h.localWorkerTurns).toHaveLength(1);
      expect(h.localWorkerTurns[0]).toMatchObject({
        resumeSessionId: 'sess_closed_old', workingDir: '/repo/old-project', turnId: 'sa-adopt:T-9:10000',
      });
    } finally {
      h.service.close();
    }
  });

  it('外部 requestId 按 Router 隔离，同号请求不串答', async () => {
    const h = setupHarness();
    const store = h.rawStore();
    try {
      store.createExternalTurn({ requestId: 'req_shared', routerAppId: 'cli_a', externalChatId: 'ec_a', externalThreadId: 'et_a', path: 'router_eval', now: 1 });
      store.createExternalTurn({ requestId: 'req_shared', routerAppId: 'cli_b', externalChatId: 'ec_b', externalThreadId: 'et_b', path: 'router_eval', now: 2 });
      store.settleExternalTurn('cli_a', 'req_shared', 'completed', { replyText: 'A 的答案', now: 3 });
      store.settleExternalTurn('cli_b', 'req_shared', 'completed', { replyText: 'B 的答案', now: 4 });
      expect(store.getExternalTurn('cli_a', 'req_shared')?.replyText).toBe('A 的答案');
      expect(store.getExternalTurn('cli_b', 'req_shared')?.replyText).toBe('B 的答案');
      expect(store.findExternalTurnsByRequestId('req_shared')).toHaveLength(2);
    } finally {
      store.close();
      h.service.close();
    }
  });

  it('同工单并发外部请求按精确 Worker turn 结算，第一封 relay 不误结后续请求', async () => {
    const h = setupHarness();
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '并发外部请求', brief: '逐回合结算' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p' },
      );
      await h.service.handleExternalInbound({ requestId: 'req_turn_1', externalChatId: 'ec', externalThreadId: 'et', text: '#T-1 第一问' });
      await h.service.handleExternalInbound({ requestId: 'req_turn_2', externalChatId: 'ec', externalThreadId: 'et', text: '#T-1 第二问' });
      const firstRelay = await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'completed', message: '第一问的答案' },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: String(routed.threadRoot), turnId: 'sa-ext:req_turn_1' },
      );
      // 第一问已是旧代际：真实结果仍结算 req_turn_1，但不得完成在途 req_turn_2。
      expect(firstRelay).toMatchObject({ staleTurn: true });
      expect(firstRelay.ticket).toMatchObject({ status: 'running' });
      const store = h.rawStore();
      try {
        expect(store.getExternalTurn('cli_router', 'req_turn_1')).toMatchObject({ status: 'completed', replyText: '第一问的答案' });
        expect(store.getExternalTurn('cli_router', 'req_turn_2')?.status).toBe('pending');
      } finally {
        store.close();
      }
      await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'in_progress', message: '第二问的答案' },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: String(routed.threadRoot), turnId: 'sa-ext:req_turn_2' },
      );
      const verify = h.rawStore();
      try {
        expect(verify.getExternalTurn('cli_router', 'req_turn_2')).toMatchObject({ status: 'completed', replyText: '第二问的答案' });
      } finally {
        verify.close();
      }
    } finally {
      h.service.close();
    }
  });

  it('Router 拼错 external request 或坐标时，在建单与 Worker 副作用前拒绝', async () => {
    const h = setupHarness();
    try {
      const caller = { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p' as const, callerOpenId: 'ou_owner' };
      await expect(h.service.handleCli(
        { action: 'route', isNew: true, title: '错误绑定', brief: '不得启动', externalRequestId: 'req_missing' },
        caller,
      )).rejects.toMatchObject({ status: 404, code: 'external_turn_not_found' });
      const store = h.rawStore();
      try {
        store.createExternalTurn({ requestId: 'req_coords', routerAppId: 'cli_router', externalChatId: 'ec_expected', externalThreadId: 'et_expected', path: 'router_eval', now: 1 });
      } finally {
        store.close();
      }
      await expect(h.service.handleCli(
        { action: 'route', isNew: true, title: '坐标错误', brief: '不得启动', externalRequestId: 'req_coords', externalChatId: 'ec_wrong', externalRefId: 'et_expected' },
        caller,
      )).rejects.toMatchObject({ status: 409, code: 'external_turn_target_mismatch' });
      expect(h.sentTexts).toHaveLength(0);
      expect(h.localWorkerTurns).toHaveLength(0);
    } finally {
      h.service.close();
    }
  });

  it('外部慢路径配置边界：per_chat 明确拒绝，Owner 闸缺身份时不落 pending，认证后携带 Owner', async () => {
    const perChat = setupHarness({ enabled: true, routerSessionMode: 'per_chat', routerHomeChatId: 'oc_dm_user', defaultWorkerChatId: 'oc_worker_pool' });
    try {
      await expect(perChat.service.handleExternalInbound({ requestId: 'req_per_chat', externalChatId: 'ec', externalThreadId: 'et', text: 'hi' }))
        .rejects.toMatchObject({ status: 409, code: 'external_per_chat_unsupported' });
      const store = perChat.rawStore();
      try {
        expect(store.getExternalTurn('cli_router', 'req_per_chat')).toBeUndefined();
      } finally {
        store.close();
      }
    } finally {
      perChat.service.close();
    }

    const excluded = setupHarness({ enabled: true, routerHomeChatId: 'oc_excluded', excludedChatIds: ['oc_excluded'], defaultWorkerChatId: 'oc_excluded' });
    try {
      await expect(excluded.service.handleExternalInbound({ requestId: 'req_excluded_home', externalChatId: 'ec', externalThreadId: 'et', text: 'hi' }))
        .rejects.toMatchObject({ status: 409, code: 'router_home_excluded' });
    } finally {
      excluded.service.close();
    }

    const h = setupHarness({ enabled: true, routerHomeChatId: 'oc_dm_user', defaultWorkerChatId: 'oc_worker_pool' });
    h.setDmOpen(true);
    try {
      await expect(h.service.handleExternalInbound({ requestId: 'req_owner_gate', externalChatId: 'ec', externalThreadId: 'et', text: 'hi' }))
        .rejects.toMatchObject({ status: 409, code: 'router_owner_identity_missing' });
      const accepted = await h.service.handleExternalInbound({ requestId: 'req_owner_gate', externalChatId: 'ec', externalThreadId: 'et', text: 'hi', isOwner: true });
      expect(accepted.status).toBe('pending');
      expect(h.localRouterTurns).toHaveLength(1);
      expect(h.localRouterTurns[0].ownerOpenId).toBe('ou_owner');
    } finally {
      h.service.close();
    }
  });

  it('显式更换追投入口后 relay 回传新入口，非法 relay 状态无副作用', async () => {
    const h = setupHarness({ enabled: true, includeDm: true, globalScope: 'all_chats', defaultWorkerChatId: 'oc_worker_pool' });
    try {
      const caller = { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p' as const, callerOpenId: 'ou_owner' };
      const routed = await h.service.handleCli({ action: 'route', isNew: true, title: '换入口', brief: '原入口 A' }, caller);
      await h.service.handleCli(
        { action: 'route', ticketId: 'T-1', message: '从入口 B 追投', originChatId: 'oc_origin_b' },
        { ...caller, chatId: 'oc_origin_b', chatType: 'group' },
      );
      const cardsBeforeInvalid = h.sentCards.length;
      await expect(h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'complete' as never, message: '拼写错误不得生效' },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: String(routed.threadRoot) },
      )).rejects.toMatchObject({ status: 400, code: 'invalid_relay_status' });
      expect(h.sentCards).toHaveLength(cardsBeforeInvalid);
      await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'in_progress', message: '结果回新入口' },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: String(routed.threadRoot), turnId: h.localWorkerTurns.at(-1)!.turnId },
      );
      expect(h.sentCards[h.sentCards.length - 1].chatId).toBe('oc_origin_b');
    } finally {
      h.service.close();
    }
  });

  it('Handback 交接前崩溃由启动清扫释放事件与工单预留', async () => {
    const h = setupHarness();
    try {
      await h.service.handleCli(
        { action: 'route', isNew: true, title: 'Handback 崩溃窗口', brief: '启动释放' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p' },
      );
      const seeded = h.rawStore();
      try {
        const reserved = seeded.recordHandback({
          routerAppId: 'cli_router', sourceChatId: 'oc_dm_user', sourceMessageId: 'handback:T-1', ticketId: 'T-1',
          reason: '交接前崩溃', maxHandbacks: 2, now: 1_000,
        });
        expect(reserved.ok && reserved.event.status === 'admitted').toBe(true);
      } finally {
        seeded.close();
      }
      await h.service.recoverStale({ startup: true });
      const verify = h.rawStore();
      try {
        expect(verify.getRoutingEvent('cli_router', 'handback:T-1')).toMatchObject({ status: 'failed', handbackCount: 0 });
        expect(verify.getTicket('cli_router', 'T-1')?.handbackCount).toBe(0);
      } finally {
        verify.close();
      }
    } finally {
      h.service.close();
    }
  });

  it('close 与在途外部投递交错时保留 ticket_closed，轮询不得重新进入 Router', async () => {
    const h = setupHarness();
    try {
      await h.service.handleCli(
        { action: 'route', isNew: true, title: '在途关单', brief: '外部请求终态保护' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      const gate = h.blockNextWorker();
      const inflight = h.service.handleExternalInbound({
        requestId: 'req_close_inflight', externalChatId: 'ec', externalThreadId: 'et', text: '#T-1 投递中',
      });
      await new Promise(resolve => setTimeout(resolve, 50));
      await h.service.handleCli(
        { action: 'close', ticketId: 'T-1' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      gate.release();
      await expect(inflight).rejects.toMatchObject({ code: 'external_passthrough_failed' });
      const store = h.rawStore();
      try {
        expect(store.getExternalTurn('cli_router', 'req_close_inflight')).toMatchObject({ status: 'failed', error: 'ticket_closed' });
      } finally {
        store.close();
      }
      const routerTurns = h.localRouterTurns.length;
      const after = await h.service.handleExternalInbound({
        requestId: 'req_close_inflight', externalChatId: 'ec', externalThreadId: 'et', text: '轮询关单状态',
      });
      expect(after).toMatchObject({ status: 'failed', path: 'passthrough_external' });
      expect(after.turn.error).toBe('ticket_closed');
      expect(h.localRouterTurns).toHaveLength(routerTurns);
    } finally {
      h.service.close();
    }
  });

  it('adopt 同 thread 换 session 原子复用原工单，其他 Router 活跃绑定与歧义回调 fail closed', async () => {
    const h = setupHarness();
    try {
      const ownerCaller = {
        sessionId: 'sess_router', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p' as const,
        callerOpenId: 'ou_owner', ownerOpenId: 'ou_owner',
      };
      const target = {
        sessionId: 'sess_old', larkAppId: 'cli_dev', chatId: 'oc_dev', chatType: 'group' as const,
        scope: 'thread' as const, rootMessageId: 'om_shared_root', title: '老会话', status: 'idle',
      };
      h.setPeerSessions([target]);
      const first = await h.service.handleCli({ action: 'route', adoptSessionId: 'sess_old', brief: '首次认领' }, ownerCaller);
      expect(first.reusedTicket).toBe(false);
      h.setPeerSessions([{ ...target, sessionId: 'sess_new' }]);
      const second = await h.service.handleCli({ action: 'route', adoptSessionId: 'sess_new', brief: '换 session 后继续' }, ownerCaller);
      expect(second.reusedTicket).toBe(true);
      expect((second.ticket as SuperAgentTicket).ticketId).toBe('T-1');
      expect((second.ticket as SuperAgentTicket).workerSessionId).toBe('sess_new');
      const store = h.rawStore();
      try {
        expect(store.listTickets('cli_router', { activeOnly: true, limit: 10 })).toHaveLength(1);
        store.createTicket({
          routerAppId: 'cli_other', title: '其他 Router 的绑定', status: 'running', originChatId: 'oc_other',
          workerAppId: 'cli_dev', workerChatId: 'oc_dev', workerThreadRoot: 'om_other_root', workerSessionId: 'sess_other', now: 1,
        });
        store.createTicket({
          routerAppId: 'cli_router', title: '历史重复绑定', status: 'running', originChatId: 'oc_dm_user',
          workerAppId: 'cli_dev', workerChatId: 'oc_dev', workerThreadRoot: 'om_other_root', workerSessionId: 'sess_other_2', now: 2,
        });
      } finally {
        store.close();
      }
      h.setPeerSessions([{ ...target, rootMessageId: 'om_other_root', sessionId: 'sess_other' }]);
      await expect(h.service.handleCli({ action: 'route', adoptSessionId: 'sess_other', brief: '跨 Router 抢绑' }, ownerCaller))
        .rejects.toMatchObject({ status: 409, code: 'worker_bound_elsewhere' });
      const callbacksBefore = h.routerCallbacks.length;
      await expect(h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', message: '歧义回调不得转发' },
        { sessionId: 'sess_other', larkAppId: 'cli_dev', chatId: 'oc_dev', scope: 'thread', rootMessageId: 'om_other_root' },
      )).rejects.toMatchObject({ status: 409, code: 'worker_binding_ambiguous' });
      expect(h.routerCallbacks).toHaveLength(callbacksBefore);
    } finally {
      h.service.close();
    }
  });

  it('显式 relay 后重启，同 turn 自动回传命中持久收据不再发卡', async () => {
    const h1 = setupHarness();
    const dataDir = h1.dataDir;
    let threadRoot = '';
    try {
      const routed = await h1.service.handleCli(
        { action: 'route', isNew: true, title: '重启去重', brief: '同 turn 只能一张结果卡' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p' },
      );
      threadRoot = String(routed.threadRoot);
      await h1.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'in_progress', message: '显式结果', workerTurnId: 'sa-ext:req_relay_restart' },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: threadRoot, turnId: 'sa-ext:req_relay_restart' },
      );
      expect(h1.sentCards.filter(x => x.chatId !== 'oc_worker_pool')).toHaveLength(2);
    } finally {
      h1.service.close();
    }

    const h2 = setupHarness(undefined, dataDir);
    try {
      const result = await h2.service.onWorkerTurnSettled({
        sessionId: 'sess_w_1', chatId: 'oc_worker_pool', rootMessageId: threadRoot,
        turnId: 'sa-ext:req_relay_restart', outcome: 'delivered', finalText: '显式结果',
      });
      expect(result).toMatchObject({ relayed: true, reason: 'auto_relayed', ticketId: 'T-1' });
      expect(h2.sentCards).toHaveLength(0);
      const store = h2.rawStore();
      try {
        expect(store.getRelayReceipt('cli_router', 'sess_w_1', 'sa-ext:req_relay_restart')?.globalMessageId).toBeTruthy();
      } finally {
        store.close();
      }
    } finally {
      h2.service.close();
    }
  });

  it('启动恢复与原在途 daemon 交叠时旧租约停止回执，不重复用户可见副作用', async () => {
    const h1 = setupHarness();
    const h2 = setupHarness(undefined, h1.dataDir);
    try {
      await h1.service.handleCli(
        { action: 'route', isNew: true, title: '租约交叠', brief: '旧 daemon 不得二次回执' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p' },
      );
      const gate = h1.blockNextWorker();
      const original = h1.service.tryHandleInbound({
        routerAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', messageId: 'om_overlap_lease',
        text: '#T-1 在途消息', senderOpenId: 'ou_owner', isSlashCommand: false,
      });
      await new Promise(resolve => setTimeout(resolve, 50));
      await h2.service.recoverStale({ startup: true });
      const receiptsAfterRecovery = h2.repliedTexts.filter(item => item.targetMessageId === 'om_overlap_lease').length;
      expect(receiptsAfterRecovery).toBe(1);
      gate.release();
      const oldOutcome = await original;
      expect(oldOutcome).toMatchObject({ handled: true, outcome: 'superseded' });
      const receiptsAfterOriginal = [...h1.repliedTexts, ...h2.repliedTexts]
        .filter(item => item.targetMessageId === 'om_overlap_lease').length;
      expect(receiptsAfterOriginal).toBe(1);
      const store = h2.rawStore();
      try {
        expect(store.getRoutingEvent('cli_router', 'om_overlap_lease')?.status).toBe('delivered');
      } finally {
        store.close();
      }
    } finally {
      h1.service.close();
      h2.service.close();
    }
  });

  it('leaseOwned 通过后 settle 前失租仍返回 superseded，不发旧租约回执', async () => {
    const h1 = setupHarness();
    const h2 = setupHarness(undefined, h1.dataDir);
    const originalMatches = SuperAgentStore.prototype.routingEventLeaseMatches;
    let stolen = false;
    const spy = vi.spyOn(SuperAgentStore.prototype, 'routingEventLeaseMatches').mockImplementation(function (
      this: SuperAgentStore,
      appId: string,
      messageId: string,
      owner: string,
      attempt: number,
    ) {
      if (messageId === 'om_lease_settle_race' && !stolen) {
        stolen = true;
        const other = h2.rawStore();
        try {
          other.settleRoutingEvent(appId, messageId, 'failed', { now: 20_000 });
          other.claimRoutingEvent({
            routerAppId: appId, sourceChatId: 'oc_dm_user', sourceMessageId: messageId,
            path: 'passthrough_tag', ticketId: 'T-1', leaseOwner: 'daemon_B', now: 20_001,
          });
        } finally {
          other.close();
        }
        return true;
      }
      return originalMatches.call(this, appId, messageId, owner, attempt);
    });
    try {
      await h1.service.handleCli(
        { action: 'route', isNew: true, title: 'settle 前失租', brief: 'CAS 必须检查 changes' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p' },
      );
      const oldOutcome = await h1.service.tryHandleInbound({
        routerAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', messageId: 'om_lease_settle_race',
        text: '#T-1 在 settle 前失租', senderOpenId: 'ou_owner', isSlashCommand: false,
      });
      expect(stolen).toBe(true);
      expect(oldOutcome).toMatchObject({ handled: true, outcome: 'superseded' });
      await h2.service.recoverStale({ startup: true });
      const receipts = [...h1.repliedTexts, ...h2.repliedTexts]
        .filter(item => item.targetMessageId === 'om_lease_settle_race').length;
      expect(receipts).toBe(1);
    } finally {
      spy.mockRestore();
      h1.service.close();
      h2.service.close();
    }
  });

  it('relay receipt 提交后崩溃，重试先补齐 external 结算再返回去重结果', async () => {
    const h1 = setupHarness();
    const dataDir = h1.dataDir;
    let threadRoot = '';
    const originalSettle = SuperAgentStore.prototype.settlePendingExternalTurnsForTicket;
    const spy = vi.spyOn(SuperAgentStore.prototype, 'settlePendingExternalTurnsForTicket').mockImplementation(function (
      this: SuperAgentStore,
      appId: string,
      ticketId: string,
      replyText: string,
      workerTurnId: string,
      nowMs?: number,
    ) {
      if (workerTurnId === 'sa-ext:req_receipt_crash') throw new Error('crash_after_receipt_commit');
      return originalSettle.call(this, appId, ticketId, replyText, workerTurnId, nowMs);
    });
    try {
      await h1.service.handleExternalInbound({ requestId: 'req_receipt_crash', externalChatId: 'ec', externalThreadId: 'et', text: '先发起外部问题' });
      const routed = await h1.service.handleCli(
        { action: 'route', isNew: true, title: 'receipt 半步', brief: '补结算', externalChatId: 'ec', externalRefId: 'et', externalRequestId: 'req_receipt_crash' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      threadRoot = String(routed.threadRoot);
      await expect(h1.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'in_progress', message: '已经回传的答案', workerTurnId: 'sa-ext:req_receipt_crash' },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: threadRoot, turnId: 'sa-ext:req_receipt_crash' },
      )).rejects.toThrow('crash_after_receipt_commit');
      spy.mockRestore();
    } finally {
      spy.mockRestore();
      h1.service.close();
    }

    const h2 = setupHarness(undefined, dataDir);
    try {
      const result = await h2.service.onWorkerTurnSettled({
        sessionId: 'sess_w_1', chatId: 'oc_worker_pool', rootMessageId: threadRoot,
        turnId: 'sa-ext:req_receipt_crash', outcome: 'delivered', finalText: '已经回传的答案',
      });
      expect(result).toMatchObject({ relayed: true, reason: 'auto_relayed', ticketId: 'T-1' });
      expect(h2.sentCards).toHaveLength(0);
      const store = h2.rawStore();
      try {
        expect(store.getExternalTurn('cli_router', 'req_receipt_crash')).toMatchObject({ status: 'completed', replyText: '已经回传的答案' });
      } finally {
        store.close();
      }
    } finally {
      h2.service.close();
    }
  });

  it('adopt 在途被 external-reply 抢先结算时绑定整体回滚，不留 running 工单或订阅', async () => {
    const h = setupHarness();
    try {
      await h.service.handleExternalInbound({ requestId: 'req_adopt_bind_race', externalChatId: 'ec', externalThreadId: 'et', text: '先发起任务' });
      h.setPeerSessions([{
        sessionId: 'sess_target', larkAppId: 'cli_dev', chatId: 'oc_dev', chatType: 'group', scope: 'thread',
        rootMessageId: 'om_adopt_root', title: '待认领', status: 'idle',
      }]);
      const gate = h.blockNextThreadResolution();
      const adopting = h.service.handleCli(
        { action: 'route', adoptSessionId: 'sess_target', brief: '首轮 brief 必须送达', externalRequestId: 'req_adopt_bind_race', externalChatId: 'ec', externalRefId: 'et' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner', ownerOpenId: 'ou_owner' },
      );
      await new Promise(resolve => setTimeout(resolve, 50));
      await h.service.handleCli(
        { action: 'external-reply', externalRequestId: 'req_adopt_bind_race', message: '人工已经答复' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      gate.release();
      await expect(adopting).rejects.toMatchObject({ status: 409, code: 'external_turn_not_pending' });
      const store = h.rawStore();
      try {
        expect(store.listTickets('cli_router', { activeOnly: false, limit: 10 })).toHaveLength(0);
        expect(store.getExternalTurn('cli_router', 'req_adopt_bind_race')).toMatchObject({ status: 'completed', replyText: '人工已经答复' });
      } finally {
        store.close();
      }
      expect(h.peerDeliveries).toHaveLength(0);
    } finally {
      h.service.close();
    }
  });

  it('unified home 为话题群/new-topic 时 fail closed，普通群与 DM 保持原语义', async () => {
    const h = setupHarness({
      enabled: true, routerSessionMode: 'unified', routerHomeChatId: 'oc_topic_home', globalScope: 'all_chats',
      includeDm: true, defaultWorkerChatId: 'oc_worker_pool', maxHandbacksPerMessage: 2,
    });
    h.setChatMode('oc_topic_home', 'topic');
    try {
      const native = await h.service.tryHandleInbound({
        routerAppId: 'cli_router', chatId: 'oc_topic_home', chatType: 'group', messageId: 'om_topic_native',
        text: '话题群里的新任务', senderOpenId: 'ou_owner', isSlashCommand: false,
      });
      expect(native).toMatchObject({ handled: true, outcome: 'router_home_unsupported', homeChatId: 'oc_topic_home' });
      expect(h.localRouterTurns).toHaveLength(0);
      const cross = await h.service.tryHandleInbound({
        routerAppId: 'cli_router', chatId: 'oc_other_group', chatType: 'group', messageId: 'om_topic_cross',
        text: '跨群汇聚也不允许', senderOpenId: 'ou_owner', isSlashCommand: false,
      });
      expect(cross).toMatchObject({ handled: true, outcome: 'router_home_unsupported' });
      const state = h.rawStore();
      try {
        expect(state.getRouterState('cli_router')).toBeUndefined();
      } finally {
        state.close();
      }
      await expect(h.service.handleExternalInbound({ requestId: 'req_topic_home', externalChatId: 'ec', externalThreadId: 'et', text: '外部慢路径' }))
        .rejects.toMatchObject({ status: 409, code: 'router_home_mode_unsupported' });

      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '普通群可建单', brief: '普通群语义保留' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      await expect(h.service.handleCli(
        { action: 'handback', ticketId: 'T-1', reason: '话题 home 不能投递', message: '原文' },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: String(routed.threadRoot) },
      )).rejects.toMatchObject({ status: 409, code: 'router_home_mode_unsupported' });
      const store = h.rawStore();
      try {
        expect(store.getRoutingEvent('cli_router', 'handback:T-1')).toMatchObject({ status: 'failed', handbackCount: 0 });
        expect(store.getTicket('cli_router', 'T-1')?.handbackCount).toBe(0);
      } finally {
        store.close();
      }

      const dm = await h.service.tryHandleInbound({
        routerAppId: 'cli_router', chatId: 'oc_topic_home', chatType: 'p2p', messageId: 'om_dm_allowed',
        text: 'DM 不受话题形态限制', senderOpenId: 'ou_owner', isSlashCommand: false,
      });
      expect(dm.handled).toBe(false);
      if (!dm.handled) expect(dm.decision.kind).toBe('router_eval');
      h.setChatMode('oc_topic_home', 'group');
      const normalGroup = await h.service.tryHandleInbound({
        routerAppId: 'cli_router', chatId: 'oc_topic_home', chatType: 'group', messageId: 'om_normal_group',
        text: '普通群继续使用原管线', senderOpenId: 'ou_owner', isSlashCommand: false,
      });
      expect(normalGroup.handled).toBe(false);
      if (!normalGroup.handled) expect(normalGroup.decision.kind).toBe('router_eval');

      h.setChatMode('oc_topic_home', 'group');
      h.setRegularGroupMode('oc_topic_home', 'new-topic');
      const newTopic = await h.service.tryHandleInbound({
        routerAppId: 'cli_router', chatId: 'oc_topic_home', chatType: 'group', messageId: 'om_new_topic_home',
        text: 'new-topic 同样拒绝', senderOpenId: 'ou_owner', isSlashCommand: false,
      });
      expect(newTopic).toMatchObject({ handled: true, outcome: 'router_home_unsupported' });
    } finally {
      h.service.close();
    }
  });

  it('done 结论卡必挂锚点且支持引用直通 / #T-N / route --ticket 原线程续接，仅人工 closed 拒绝复用', async () => {
    const h = setupHarness({
      enabled: true,
      includeDm: true,
      globalScope: 'all_chats',
      defaultWorkerChatId: 'oc_worker_pool',
    });
    try {
      const ownerCaller = {
        sessionId: 'sess_router_main',
        larkAppId: 'cli_router',
        chatId: 'oc_dm_owner',
        chatType: 'p2p' as const,
        ownerOpenId: 'ou_owner',
        callerOpenId: 'ou_owner',
      };

      const created = await h.service.handleCli(
        {
          action: 'route',
          isNew: true,
          originChatId: 'oc_biz_group',
          title: '排查画布CLI超时',
          brief: '定位画布批量查资产超时根因并给出方案',
        },
        ownerCaller,
      );
      const threadRoot = String(created.threadRoot);

      const workerCaller = {
        sessionId: 'sess_w_1',
        larkAppId: 'cli_router',
        chatId: 'oc_worker_pool',
        chatType: 'group' as const,
        rootMessageId: threadRoot,
        ownerOpenId: 'ou_owner',
      };
      const doneRelay1 = await h.service.handleCli(
        {
          action: 'relay',
          ticketId: 'T-1',
          status: 'completed',
          message: '根因已定位，建议采用方案 A。',
        },
        { ...workerCaller, turnId: h.localWorkerTurns.at(-1)!.turnId },
      );
      expect((doneRelay1.ticket as { status: string }).status).toBe('done');
      expect(doneRelay1.anchorSubscribed).toBe(true);
      const completedCardMsgId = String(doneRelay1.globalMessageId);

      const ctxBlock = h.service.renderContextBlock({
        chatId: 'oc_dm_owner',
        chatType: 'p2p',
        scope: 'chat',
        senderOpenId: 'ou_owner',
        isOwner: true,
      });
      expect(ctxBlock).toContain('近期已完成子工单');
      expect(ctxBlock).toContain('| T-1 | done | 排查画布CLI超时 |');

      const quoteFollow = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_biz_group',
        chatType: 'group',
        messageId: 'om_user_pick_plan_a',
        parentId: completedCardMsgId,
        rootId: completedCardMsgId,
        text: '方案 A 先修，修完测一下没问题发布',
        senderOpenId: 'ou_owner',
        senderIsOwner: true,
        isSlashCommand: false,
      });
      expect(quoteFollow.handled).toBe(true);
      if (quoteFollow.handled) {
        expect(quoteFollow.outcome).toBe('passthrough_delivered');
        if (quoteFollow.outcome === 'passthrough_delivered') {
          expect(quoteFollow.ticketIds).toEqual(['T-1']);
        }
      }
      expect(h.localWorkerTurns).toHaveLength(2);
      expect(h.localWorkerTurns[1]?.threadRootId).toBe(threadRoot);
      const afterQuote = await h.service.handleCli({ action: 'show', ticketId: 'T-1' }, ownerCaller) as { ticket: { status: string } };
      expect(afterQuote.ticket.status).toBe('running');

      await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'completed', message: '方案 A 已修完上线。' },
        { ...workerCaller, turnId: h.localWorkerTurns.at(-1)!.turnId },
      );
      const tagFollow = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_biz_group',
        chatType: 'group',
        messageId: 'om_user_tag_after_done',
        text: '#T-1 再补个回归单测',
        senderOpenId: 'ou_owner',
        senderIsOwner: true,
        isSlashCommand: false,
      });
      expect(tagFollow.handled && tagFollow.outcome === 'passthrough_delivered').toBe(true);
      expect(h.localWorkerTurns).toHaveLength(3);
      expect(h.localWorkerTurns[2]?.threadRootId).toBe(threadRoot);

      const doneRelay3 = await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'completed', message: '单测已补齐。' },
        { ...workerCaller, turnId: h.localWorkerTurns.at(-1)!.turnId },
      );
      const doneCard3 = String(doneRelay3.globalMessageId);
      const routedAfterDone = await h.service.handleCli(
        {
          action: 'route',
          ticketId: 'T-1',
          originChatId: 'oc_biz_group',
          message: '顺便把变更写进 release notes',
        },
        ownerCaller,
      );
      expect((routedAfterDone.ticket as { status: string }).status).toBe('running');
      expect(h.localWorkerTurns).toHaveLength(4);
      expect(h.localWorkerTurns[3]?.threadRootId).toBe(threadRoot);

      await h.service.handleCli({ action: 'close', ticketId: 'T-1' }, ownerCaller);
      const quoteAfterClose = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_biz_group',
        chatType: 'group',
        messageId: 'om_user_quote_after_close',
        parentId: doneCard3,
        rootId: doneCard3,
        text: '已经关闭后再引用',
        senderOpenId: 'ou_owner',
        senderIsOwner: true,
        isSlashCommand: false,
      });
      expect(quoteAfterClose.handled && quoteAfterClose.outcome === 'passthrough_delivered').toBe(false);
      expect(h.localWorkerTurns).toHaveLength(4);

      await expect(
        h.service.handleCli(
          { action: 'route', ticketId: 'T-1', message: '已关闭不可路由' },
          ownerCaller,
        ),
      ).rejects.toMatchObject({ status: 409, code: 'ticket_not_active' });
    } finally {
      h.service.close();
    }
  });

  it('崩溃恢复重放旧来源：更新回合已 done 时不得翻态或回退 origin', async () => {
    const h1 = setupHarness({
      enabled: true,
      includeDm: true,
      globalScope: 'all_chats',
      defaultWorkerChatId: 'oc_worker_pool',
    });
    const dataDir = h1.dataDir;
    try {
      const ownerCaller = {
        sessionId: 'sess_router_main',
        larkAppId: 'cli_router',
        chatId: 'oc_dm_owner',
        chatType: 'p2p' as const,
        ownerOpenId: 'ou_owner',
      };
      const created = await h1.service.handleCli(
        { action: 'route', isNew: true, originChatId: 'oc_biz_group', title: '重放不翻态', brief: 'x' },
        ownerCaller,
      );
      const threadRoot = String(created.threadRoot);
      const workerCaller = {
        sessionId: 'sess_w_1',
        larkAppId: 'cli_router',
        chatId: 'oc_worker_pool',
        chatType: 'group' as const,
        rootMessageId: threadRoot,
        ownerOpenId: 'ou_owner',
      };
      await h1.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'completed', message: '首轮回传完成' },
        { ...workerCaller, turnId: h1.localWorkerTurns.at(-1)!.turnId },
      );

      // 模拟崩溃窗口：om_replay 首次认领已分配持久代际，mark 已提交且同回合 relay 成 done，
      // 但 routing event 仍停在 admitted；恢复必须沿用原代际。
      const seeded = h1.rawStore();
      try {
        const message: SuperAgentInboundMessage = {
          routerAppId: 'cli_router',
          chatId: 'oc_dm_owner',
          chatType: 'p2p',
          messageId: 'om_replay',
          text: '#T-1 继续',
          senderOpenId: 'ou_owner',
          senderIsOwner: true,
          isSlashCommand: false,
        };
        const claim = seeded.claimRoutingEvent({
          routerAppId: 'cli_router',
          sourceChatId: 'oc_dm_owner',
          sourceMessageId: 'om_replay',
          path: 'passthrough_tag',
          ticketId: 'T-1',
          recoveryPayload: JSON.stringify({ message }),
          turnClaims: [{ ticketId: 'T-1', turnId: 'sa-pt:om_replay:T-1' }],
          now: 1_000,
        });
        const turn = claim.claimed ? claim.event.workerTurns?.['T-1'] : undefined;
        expect(turn).toBeDefined();
        seeded.markRoutedIfActive('cli_router', 'T-1', {
          sourceMessageId: 'om_replay',
          workerTurnId: turn!.turnId,
          workerGeneration: turn!.generation,
          allowDoneReopen: true,
          now: 9_000,
        });
        seeded.applyRelayForTurn('cli_router', 'T-1', {
          workerTurnId: turn!.turnId,
          status: 'done',
          summary: '旧 A 已完成',
          now: 9_500,
        });
        // 更新的 B 回合随后路由并完成；B 已 delivered，不再参与启动恢复。
        const claimB = seeded.claimRoutingEvent({
          routerAppId: 'cli_router',
          sourceChatId: 'oc_dm_owner',
          sourceMessageId: 'om_newer_b',
          path: 'passthrough_tag',
          ticketId: 'T-1',
          turnClaims: [{ ticketId: 'T-1', turnId: 'sa-pt:om_newer_b:T-1' }],
          now: 9_600,
        });
        const turnB = claimB.claimed ? claimB.event.workerTurns?.['T-1'] : undefined;
        expect(turnB!.generation).toBeGreaterThan(turn!.generation);
        seeded.markRoutedIfActive('cli_router', 'T-1', {
          sourceMessageId: 'om_newer_b',
          workerTurnId: turnB!.turnId,
          workerGeneration: turnB!.generation,
          allowDoneReopen: true,
          now: 9_700,
        });
        seeded.applyRelayForTurn('cli_router', 'T-1', {
          workerTurnId: turnB!.turnId,
          status: 'done',
          summary: '新 B 已完成',
          now: 9_800,
        });
        seeded.settleRoutingEvent('cli_router', 'om_newer_b', 'delivered', { now: 9_900 });
      } finally {
        seeded.close();
      }
    } finally {
      h1.service.close();
    }

    const h2 = setupHarness(undefined, dataDir);
    try {
      await h2.service.recoverStale({ startup: true });
      // 重放确实重新走了投递（生产由稳定 turnId 幂等抑制 CLI 重复注入）。
      expect(h2.localWorkerTurns).toHaveLength(1);
      const store = h2.rawStore();
      try {
        // 关键不变量：旧 A 重放不得覆盖新 B 的完成态、origin 或摘要。
        expect(store.getTicket('cli_router', 'T-1')).toMatchObject({
          status: 'done',
          originMessageId: 'om_newer_b',
          summary: '新 B 已完成',
          activeWorkerTurnId: 'sa-pt:om_newer_b:T-1',
        });
      } finally {
        store.close();
      }
    } finally {
      h2.service.close();
    }
  });

  for (const mode of ['fast_path', 'route_ticket', 'external'] as const) {
    for (const relayStatus of ['completed', 'in_progress', 'blocked', 'omitted'] as const) {
      it(`deliver 在途同回合 relay ${relayStatus}（${mode}）：按当前代际结算状态`, async () => {
      const h = setupHarness({
        enabled: true,
        includeDm: true,
        globalScope: 'all_chats',
        defaultWorkerChatId: 'oc_worker_pool',
      });
      try {
        const ownerCaller = {
          sessionId: 'sess_router_main', larkAppId: 'cli_router', chatId: 'oc_dm_owner', chatType: 'p2p' as const,
          ownerOpenId: 'ou_owner', callerOpenId: 'ou_owner',
        };
        const created = await h.service.handleCli(
          { action: 'route', isNew: true, originChatId: 'oc_biz_group', title: `早 relay ${mode}`, brief: '首轮任务' },
          ownerCaller,
        );
        const threadRoot = String(created.threadRoot);
        const workerCaller = {
          sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', chatType: 'group' as const,
          rootMessageId: threadRoot, ownerOpenId: 'ou_owner',
        };
        await h.service.handleCli(
          { action: 'relay', ticketId: 'T-1', status: 'completed', message: '首轮已完成' },
          { ...workerCaller, turnId: h.localWorkerTurns.at(-1)!.turnId },
        );

        const gate = h.blockNextWorker();
        let pending: Promise<unknown>;
        let turnId: string;
        if (mode === 'fast_path') {
          turnId = 'sa-pt:om_early_fast:T-1';
          pending = h.service.tryHandleInbound({
            routerAppId: 'cli_router', chatId: 'oc_biz_group', chatType: 'group', messageId: 'om_early_fast',
            text: '#T-1 当前追问', senderOpenId: 'ou_owner', senderIsOwner: true, isSlashCommand: false,
          });
        } else if (mode === 'route_ticket') {
          turnId = 'sa-route:T-1:10000';
          pending = h.service.handleCli(
            { action: 'route', ticketId: 'T-1', originChatId: 'oc_biz_group', message: '当前追问' },
            ownerCaller,
          );
        } else {
          turnId = 'sa-ext:req_early_external';
          pending = h.service.handleExternalInbound({
            requestId: 'req_early_external', externalChatId: 'ec', externalThreadId: 'et', text: '#T-1 当前追问',
          });
        }
        await gate.entered;
        // 同一 Worker 回合在 deliver 响应之前回传；使用本次实际持久 token。
        await h.service.handleCli(
          { action: 'relay', ticketId: 'T-1', ...(relayStatus === 'omitted' ? {} : { status: relayStatus }), message: `当前回合 ${relayStatus}` },
          { ...workerCaller, turnId },
        );
        gate.release();
        await pending;

        const store = h.rawStore();
        try {
          const ticket = store.getTicket('cli_router', 'T-1')!;
          const expectedStatus = relayStatus === 'completed' ? 'done' : relayStatus === 'blocked' ? 'waiting' : 'running';
          expect(ticket).toMatchObject({ status: expectedStatus, summary: `当前回合 ${relayStatus}`, activeWorkerTurnId: turnId });
          if (relayStatus === 'completed') {
            expect(ticket.completedWorkerGeneration).toBe(ticket.activeWorkerGeneration);
          } else {
            expect(ticket.completedWorkerGeneration).toBeUndefined();
          }
        } finally {
          store.close();
        }
      } finally {
        h.service.close();
      }
      });
    }
  }

  it('external adopt 重投沿用账本原 token，不提升旧代际或覆盖新回合', async () => {
    const h = setupHarness();
    const target = {
      sessionId: 'sess_dev_billing', larkAppId: 'cli_dev_worker', chatId: 'oc_dev_group_a', chatType: 'group' as const,
      scope: 'thread' as const, rootMessageId: 'om_dev_root_1', title: '计费老会话', status: 'idle',
    };
    const ownerCaller = {
      sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p' as const,
      ownerOpenId: 'ou_owner', callerOpenId: 'ou_owner',
    };
    try {
      h.setPeerSessions([target]);
      await h.service.handleExternalInbound({ requestId: 'req_old', externalChatId: 'ec', externalThreadId: 'et', text: '老外部请求' });
      const adopt = () => h.service.handleCli({
        action: 'route', adoptSessionId: target.sessionId, workerAppId: target.larkAppId,
        brief: '首次认领上下文', externalChatId: 'ec', externalRefId: 'et', externalRequestId: 'req_old',
      }, ownerCaller);
      await adopt();
      expect(h.peerDeliveries[0]?.payload.turnId).toBe('sa-ext:req_old');

      await h.service.tryHandleInbound({
        routerAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', messageId: 'om_newer_route',
        text: '#T-1 新回合继续', senderOpenId: 'ou_owner', isSlashCommand: false,
      });
      const currentTurnId = 'sa-pt:om_newer_route:T-1';
      await h.service.handleCli({
        action: 'route', adoptSessionId: target.sessionId, workerAppId: target.larkAppId,
        brief: '旧 adopt 重投不得覆盖', externalChatId: 'ec', externalRefId: 'et', externalRequestId: 'req_old',
      }, ownerCaller);
      expect(h.peerDeliveries.at(-1)?.payload.turnId).toBe('sa-ext:req_old');
      expect(h.peerDeliveries.at(-1)?.payload.turnId).not.toBe(currentTurnId);

      const callback = (turnId: string, message: string) => h.service.handleRouterCallback({
        kind: 'relay', routerAppId: 'cli_router', workerAppId: target.larkAppId,
        workerChatId: target.chatId, workerThreadRoot: target.rootMessageId, workerSessionId: target.sessionId,
        request: { action: 'relay', ticketId: 'T-1', status: 'completed', message, workerTurnId: turnId },
      });
      const oldRelay = await callback('sa-ext:req_old', '旧回合结论');
      expect(oldRelay).toMatchObject({ staleTurn: true });
      expect(oldRelay.ticket).toMatchObject({ status: 'running', summary: '首次认领上下文', activeWorkerTurnId: currentTurnId });
      const newRelay = await callback(currentTurnId, '新回合结论');
      expect(newRelay).toMatchObject({ staleTurn: false });
      expect(newRelay.ticket).toMatchObject({ status: 'done', summary: '新回合结论', activeWorkerTurnId: currentTurnId });
    } finally {
      h.service.close();
    }
  });

  it('跨 Bot 旧显式 relay 不抑制新回合自动回传，两个 external 请求均精确结算', async () => {
    const h = setupHarness();
    let peer: ReturnType<typeof createSuperAgentService> | undefined;
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '跨 Bot 代际', brief: '远端任务', workerAppId: 'cli_dev_worker' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p' },
      );
      const threadRoot = String(routed.threadRoot);
      await h.service.handleExternalInbound({ requestId: 'req_A', externalChatId: 'ec', externalThreadId: 'et', text: '#T-1 旧问题' });
      await h.service.handleExternalInbound({ requestId: 'req_B', externalChatId: 'ec', externalThreadId: 'et', text: '#T-1 新问题' });
      peer = createSuperAgentService({
        larkAppId: 'cli_dev_worker',
        dataDir: h.dataDir,
        getConfig: () => ({ enabled: false }),
        sendText: async () => 'om_peer_unused',
        replyText: async () => 'om_peer_reply_unused',
        deliverLocalWorkerTurn: async () => ({ sessionId: 'sess_peer', created: false }),
        deliverLocalRouterTurn: async () => ({ sessionId: 'sess_unused', created: false }),
        forwardRouterCallback: async (_routerAppId, payload) => ({
          ok: true, status: 200, body: await h.service.handleRouterCallback(payload),
        }),
        now: () => 60_000,
      });
      const stale = await peer.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'completed', message: '旧 A 结果', workerTurnId: 'sa-ext:req_A' },
        { sessionId: 'sess_peer_A', larkAppId: 'cli_dev_worker', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: threadRoot, turnId: 'sa-ext:req_A' },
      );
      expect(stale).toMatchObject({ staleTurn: true });
      const autoB = await peer.onWorkerTurnSettled({
        sessionId: 'sess_peer_B', chatId: 'oc_worker_pool', rootMessageId: threadRoot,
        turnId: 'sa-ext:req_B', outcome: 'delivered', startedAt: 50_000, settledAt: 60_000, finalText: '新 B 结果',
      });
      expect(autoB).toMatchObject({ relayed: true, reason: 'auto_relayed', ticketId: 'T-1' });
      const store = h.rawStore();
      try {
        expect(store.getExternalTurn('cli_router', 'req_A')).toMatchObject({ status: 'completed', replyText: '旧 A 结果' });
        expect(store.getExternalTurn('cli_router', 'req_B')).toMatchObject({ status: 'completed', replyText: '新 B 结果' });
        expect(store.getTicket('cli_router', 'T-1')).toMatchObject({ status: 'running', activeWorkerTurnId: 'sa-ext:req_B' });
      } finally {
        store.close();
      }
    } finally {
      peer?.close();
      h.service.close();
    }
  });

  it('旧 generation relay 不完成在途新回合，也不渲染绿色完成卡', async () => {
    const h = setupHarness();
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '旧 relay 代际', brief: '当前摘要必须保留' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p' },
      );
      const threadRoot = String(routed.threadRoot);
      const oldTurnId = h.localWorkerTurns[0]!.turnId;
      await h.service.tryHandleInbound({
        routerAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', messageId: 'om_new_generation',
        text: '#T-1 新回合仍在执行', senderOpenId: 'ou_owner', isSlashCommand: false,
      });
      const currentTurnId = h.localWorkerTurns.at(-1)!.turnId;
      const result = await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'completed', message: '旧回合结论' },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: threadRoot, turnId: oldTurnId },
      );
      expect(result).toMatchObject({ staleTurn: true });
      expect(result.ticket).toMatchObject({ status: 'running', summary: '当前摘要必须保留', activeWorkerTurnId: currentTurnId });
      const card = JSON.parse(h.sentCards.at(-1)!.cardJson) as { header: { template: string } };
      expect(card.header.template).toBe('blue');
    } finally {
      h.service.close();
    }
  });

  it('投递 await 期间人工 closed：closed 不复活，成功回执不挂新的 active anchor 订阅', async () => {
    const h = setupHarness({
      enabled: true,
      includeDm: true,
      globalScope: 'all_chats',
      defaultWorkerChatId: 'oc_worker_pool',
    });
    try {
      const ownerCaller = {
        sessionId: 'sess_router_main',
        larkAppId: 'cli_router',
        chatId: 'oc_dm_owner',
        chatType: 'p2p' as const,
        ownerOpenId: 'ou_owner',
      };
      await h.service.handleCli(
        { action: 'route', isNew: true, originChatId: 'oc_biz_group', title: '在途关单', brief: 'x' },
        ownerCaller,
      );

      const gate = h.blockNextWorker();
      const inbound = h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_biz_group',
        chatType: 'group',
        messageId: 'om_close_race',
        text: '#T-1 追加一条',
        senderOpenId: 'ou_owner',
        senderIsOwner: true,
        isSlashCommand: false,
      });
      await gate.entered;
      // 投递在途时人工关单，再放行投递。
      await h.service.handleCli({ action: 'close', ticketId: 'T-1' }, ownerCaller);
      gate.release();
      const result = await inbound;
      expect(result.handled).toBe(true);

      const store = h.rawStore();
      try {
        expect(store.getTicket('cli_router', 'T-1')?.status).toBe('closed');
        const activeAnchors = store
          .listSubscriptionsForTicket('cli_router', 'T-1', { activeOnly: true })
          .filter(s => s.kind === 'anchor_msg' && /^om_reply_/.test(s.refId));
        expect(activeAnchors).toHaveLength(0);
      } finally {
        store.close();
      }
    } finally {
      h.service.close();
    }
  });

  it('回传卡片保留 Markdown 段落、换行与富文本：自动同步和显式 relay 都不压成一行', async () => {
    const h = setupHarness();
    try {
      const sample = [
        '两份变更：',
        '',
        '**alpha_repo** !12',
        '[https://example.test/alpha](https://example.test/alpha)',
        '',
        '**beta_repo** !34',
        '[https://example.test/beta](https://example.test/beta)',
        '',
        '- 第一层',
        '  - 第二层',
        '行内 `code` 与 **加粗**',
        '',
        '```ts',
        'const a = 1;',
        'const b = 2;',
        '```',
      ].join('\n');

      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '卡片排版', brief: '保留多行 Markdown' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      const threadRoot = String(routed.threadRoot);
      const turnId = h.localWorkerTurns[0]!.turnId;

      // 自动同步：宿主兜底回传必须保留原始换行与 Markdown 标记
      const auto = await h.service.onWorkerTurnSettled({
        sessionId: 'sess_w_1',
        chatId: 'oc_worker_pool',
        rootMessageId: threadRoot,
        turnId,
        outcome: 'delivered',
        startedAt: 10_000,
        settledAt: 20_000,
        finalText: sample,
      });
      expect(auto).toEqual({ relayed: true, reason: 'auto_relayed', ticketId: 'T-1' });
      const autoCard = JSON.parse(h.sentCards.at(-1)!.cardJson);
      expect(autoCard.header.title.content).toContain('自动同步');
      expect(autoCard.body.elements[0].content).toBe(sample);

      // 显式 relay：主入口卡片与子话题镜像卡同样保留换行与富文本
      await h.service.tryHandleInbound({
        routerAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', messageId: 'om_explicit_turn',
        text: '#T-1 补充汇报', senderOpenId: 'ou_owner', isSlashCommand: false,
      });
      const explicitTurnId = h.localWorkerTurns.at(-1)!.turnId;
      const explicit = await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'completed', message: sample },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: threadRoot, turnId: explicitTurnId },
      );
      expect(explicit).toMatchObject({ staleTurn: false });
      const explicitCard = JSON.parse(h.sentCards.at(-1)!.cardJson);
      expect(explicitCard.body.elements[0].content).toBe(sample);
      const mirrorCard = JSON.parse(h.repliedCards.at(-1)!.cardJson);
      expect(mirrorCard.body.elements[0].content).toBe(sample);
    } finally {
      h.service.close();
    }
  });

  it('较早回合自动同步卡保留换行与 Markdown，不因旧代际降级成一行', async () => {
    const h = setupHarness();
    try {
      const sample = [
        '**较早回合结论**',
        '',
        '- 第一项',
        '  - 子项',
        '',
        '```txt',
        'line 1',
        'line 2',
        '```',
      ].join('\n');
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '旧回合排版', brief: '验证旧代际卡片' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      const threadRoot = String(routed.threadRoot);
      const oldTurnId = h.localWorkerTurns[0]!.turnId;
      await h.service.tryHandleInbound({
        routerAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', messageId: 'om_newer_turn',
        text: '#T-1 新回合仍在执行', senderOpenId: 'ou_owner', isSlashCommand: false,
      });
      expect(h.localWorkerTurns.at(-1)!.turnId).not.toBe(oldTurnId);

      const staleAuto = await h.service.onWorkerTurnSettled({
        sessionId: 'sess_w_1',
        chatId: 'oc_worker_pool',
        rootMessageId: threadRoot,
        turnId: oldTurnId,
        outcome: 'delivered',
        startedAt: 10_000,
        settledAt: 20_000,
        finalText: sample,
      });
      expect(staleAuto).toEqual({ relayed: true, reason: 'auto_relayed', ticketId: 'T-1' });
      const staleCard = JSON.parse(h.sentCards.at(-1)!.cardJson);
      expect(staleCard.header.title.content).toContain('较早回合回传');
      expect(staleCard.header.template).toBe('blue');
      expect(staleCard.body.elements[0].content).toBe(sample);
    } finally {
      h.service.close();
    }
  });

  it('显式 relay 拒绝纯 Unicode 空白内容（NBSP/U+3000/VT/FF），不据此完成工单', async () => {
    const h = setupHarness();
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '空白回传', brief: '校验 Unicode 空白' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      const ticketId = String(routed.ticketId ?? 'T-1');
      const cardsAfterRoute = h.sentCards.length;
      for (const ws of ['\u00a0', '\u3000', '\v', '\f', '\u2003']) {
        await expect(h.service.handleCli(
          { action: 'relay', ticketId, status: 'completed', message: ws.repeat(12) },
          { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool' },
        )).rejects.toMatchObject({ status: 400, code: 'missing_message' } satisfies Partial<SuperAgentError>);
      }
      // 超过字符上限的纯空白：截断会追加省略号，但必须在截断前按原始输入判空。
      for (const ws of ['\u00a0', '\u3000']) {
        await expect(h.service.handleCli(
          { action: 'relay', ticketId, status: 'completed', message: ws.repeat(20_001) },
          { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool' },
        )).rejects.toMatchObject({ status: 400, code: 'missing_message' } satisfies Partial<SuperAgentError>);
      }
      // 除路由回执卡外没有发出任何回传卡。
      expect(h.sentCards).toHaveLength(cardsAfterRoute);
    } finally {
      h.service.close();
    }
  });

  it('超长中文/emoji 回传卡的真实请求体不超过飞书 30KB 预算', async () => {
    const h = setupHarness();
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '超长卡片', brief: '校验字节预算' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      const threadRoot = String(routed.threadRoot);
      const messages = ['中'.repeat(20_001), '😀'.repeat(10_001)];
      for (let i = 0; i < messages.length; i += 1) {
        // 每条消息用一个新 Worker turn，避免 relay 回执按 turnId 去重而不再发卡。
        await h.service.tryHandleInbound({
          routerAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', messageId: `om_byte_turn_${i}`,
          text: `#T-1 补充汇报 ${i}`, senderOpenId: 'ou_owner', isSlashCommand: false,
        });
        const turnId = h.localWorkerTurns.at(-1)!.turnId;
        const cardsBefore = h.sentCards.length;
        await h.service.handleCli(
          { action: 'relay', ticketId: 'T-1', status: 'completed', message: messages[i], workerTurnId: turnId },
          { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: threadRoot, turnId },
        );
        expect(h.sentCards.length).toBeGreaterThan(cardsBefore);
        const captured = h.sentCards.at(-1)!;
        const requestBytes = turnReplyCardRequestBytes(captured.cardJson, captured.chatId);
        expect(requestBytes).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
        // 仍保留了大段正文，而不是只剩省略号。
        const card = JSON.parse(captured.cardJson);
        const body: string = card.body.elements[0].content;
        expect(body.length).toBeGreaterThan(3000);
      }
    } finally {
      h.service.close();
    }
  });

  it('长中文 relay receipt 崩溃恢复后 replyText 与规范正文一致（不随半步崩溃变短/变长）', async () => {
    const longText = '中'.repeat(20_001);
    const canonical = truncateMarkdown(longText, SUPERAGENT_LIMITS.maxRelayContentChars);
    const turnId = 'sa-ext:req_receipt_long_crash';
    const h1 = setupHarness();
    const dataDir = h1.dataDir;
    let threadRoot = '';
    const originalSettle = SuperAgentStore.prototype.settlePendingExternalTurnsForTicket;
    let firstSettleText: string | undefined;
    const spy = vi.spyOn(SuperAgentStore.prototype, 'settlePendingExternalTurnsForTicket').mockImplementation(function (
      this: SuperAgentStore, appId: string, ticketId: string, replyText: string, workerTurnId: string, nowMs?: number,
    ) {
      if (workerTurnId === turnId) {
        firstSettleText = replyText;
        throw new Error('crash_after_receipt_commit');
      }
      return originalSettle.call(this, appId, ticketId, replyText, workerTurnId, nowMs);
    });
    try {
      await h1.service.handleExternalInbound({ requestId: 'req_receipt_long_crash', externalChatId: 'ec', externalThreadId: 'et', text: '先发起外部问题' });
      const routed = await h1.service.handleCli(
        { action: 'route', isNew: true, title: '长文 receipt', brief: '长中文一致性', externalChatId: 'ec', externalRefId: 'et', externalRequestId: 'req_receipt_long_crash' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      threadRoot = String(routed.threadRoot);
      await expect(h1.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'in_progress', message: longText, workerTurnId: turnId },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: threadRoot, turnId },
      )).rejects.toThrow('crash_after_receipt_commit');
      // 首轮实际发卡受 30KB 预算拟合，明显短于规范正文。
      const card = h1.sentCards.at(-1)!;
      expect(turnReplyCardRequestBytes(card.cardJson, card.chatId)).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
      expect(firstSettleText).toBe(canonical);
      spy.mockRestore();
    } finally {
      spy.mockRestore();
      h1.service.close();
    }

    const h2 = setupHarness(undefined, dataDir);
    try {
      const result = await h2.service.onWorkerTurnSettled({
        sessionId: 'sess_w_1', chatId: 'oc_worker_pool', rootMessageId: threadRoot,
        turnId, outcome: 'delivered', finalText: longText,
      });
      expect(result).toMatchObject({ relayed: true, reason: 'auto_relayed', ticketId: 'T-1' });
      expect(h2.sentCards).toHaveLength(0);
      const store = h2.rawStore();
      try {
        const ext = store.getExternalTurn('cli_router', 'req_receipt_long_crash');
        // 恢复路径与首轮结算都使用同一规范正文，而不是卡片拟合后的短正文。
        expect(ext?.status).toBe('completed');
        expect(ext?.replyText).toBe(canonical);
        expect(ext?.replyText).toHaveLength(SUPERAGENT_LIMITS.maxRelayContentChars);
      } finally {
        store.close();
      }
    } finally {
      h2.service.close();
    }
  });
});

describe('SuperAgent finalOnlyOriginChats（只交付最终结果）', () => {
  const finalOnlyConfig = (): SuperAgentConfig => ({
    enabled: true,
    routerSessionMode: 'unified',
    routerHomeChatId: 'oc_dm_user',
    includeDm: true,
    defaultWorkerChatId: 'oc_worker_pool',
    finalOnlyOriginChats: ['oc_dm_user'],
    maxInlineTickets: 12,
    maxHandbacksPerMessage: 2,
    stickySingleActiveWindowMs: 0,
  });

  it('路由回执与直通回执在来源私聊静默，保留工单/thread 订阅与用户原消息锚点', async () => {
    const h = setupHarness(finalOnlyConfig());
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '静默路由', brief: '来源私聊只收最终结果' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      const threadRoot = String(routed.threadRoot);
      expect(routed.receiptMessageId).toBeUndefined();
      expect(h.sentCards.filter(x => x.chatId !== 'oc_worker_pool')).toHaveLength(0);
      expect(h.sentTexts.filter(x => x.chatId === 'oc_dm_user')).toHaveLength(0);
      expect(h.sentTexts.filter(x => x.chatId === 'oc_worker_pool')).toHaveLength(1);
      expect(h.repliedCards.filter(x => x.cardJson.includes('Super-Agent 子任务'))).toHaveLength(1);

      const store = h.rawStore();
      try {
        expect(store.getTicket('cli_router', 'T-1')?.status).toBe('running');
        const subs = store.listSubscriptionsForTicket('cli_router', 'T-1');
        expect(subs.some(s => s.kind === 'thread' && s.chatId === 'oc_worker_pool' && s.refId === threadRoot)).toBe(true);
        expect(subs.some(s => s.kind === 'anchor_msg' && s.chatId === 'oc_dm_user')).toBe(false);
      } finally {
        store.close();
      }

      // 追问路由同样不向来源私聊发回执卡。
      await h.service.handleCli(
        { action: 'route', ticketId: 'T-1', message: '继续补充' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      expect(h.sentCards.filter(x => x.chatId !== 'oc_worker_pool')).toHaveLength(0);

      // #T-1 直通：不再回「已直通」确认，但保留用户原消息 anchor_msg。
      const pt = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_dm_user',
        chatType: 'p2p',
        messageId: 'om_pt_user_msg',
        text: '#T-1 继续处理',
        senderOpenId: 'ou_owner',
        isSlashCommand: false,
      });
      expect(pt.handled && pt.outcome === 'passthrough_delivered').toBe(true);
      expect(pt.handled && 'receiptMessageId' in pt ? pt.receiptMessageId : undefined).toBeUndefined();
      expect(h.repliedTexts.some(r => r.targetMessageId === 'om_pt_user_msg')).toBe(false);
      const store2 = h.rawStore();
      try {
        const subs = store2.listSubscriptionsForTicket('cli_router', 'T-1');
        expect(subs.some(s => s.kind === 'anchor_msg' && s.chatId === 'oc_dm_user' && s.refId === 'om_pt_user_msg')).toBe(true);
      } finally {
        store2.close();
      }
    } finally {
      h.service.close();
    }
  });

  it('显式 completed relay 不向私聊发卡：内部事件进 Router，工单状态/镜像卡/订阅契约保持', async () => {
    const h = setupHarness(finalOnlyConfig());
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '显式回传', brief: '验证内部事件' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      const threadRoot = String(routed.threadRoot);
      const turnId = h.localWorkerTurns[0]!.turnId;
      const content = '**完成结论**\n- 链接：https://example.test/result\n- 细节保留';
      const relayed = await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'completed', message: content, workerTurnId: turnId },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: threadRoot, turnId },
      );
      expect(relayed).toMatchObject({
        action: 'relay',
        internalCompletion: true,
        globalMessageId: '',
        anchorSubscribed: false,
        staleTurn: false,
      });
      expect(h.sentCards.filter(x => x.chatId !== 'oc_worker_pool')).toHaveLength(0);
      expect(h.localRouterTurns).toHaveLength(1);
      expect(h.localRouterTurns[0]!.queueAfterActiveTurn).toBe(true);
      const eventPrompt = h.localRouterTurns[0]!.prompt;
      expect(eventPrompt).toContain('[Super-Agent 内部完成事件 | 工单 T-1 | relay=completed]');
      expect(eventPrompt).toContain('originChatId: oc_dm_user');
      expect(eventPrompt).toContain('deliveryMode: worker_explicit');
      expect(eventPrompt).toContain('staleTurn: false');
      expect(eventPrompt).toContain(content);
      expect(eventPrompt).toContain('botmux send --chat-id oc_dm_user --response-kind final');
      expect(eventPrompt).toContain('只发送整理后的关键状态、可用结果');
      expect(eventPrompt).not.toContain('不要发送进度、路由确认、状态卡或原始回传内容');

      const store = h.rawStore();
      try {
        expect(store.getTicket('cli_router', 'T-1')?.status).toBe('done');
        const subs = store.listSubscriptionsForTicket('cli_router', 'T-1');
        expect(subs.some(s => s.kind === 'anchor_msg' && s.chatId === 'oc_dm_user')).toBe(false);
        expect(subs.some(s => s.kind === 'thread' && s.chatId === 'oc_worker_pool')).toBe(true);
        const receipt = store.getRelayReceipt('cli_router', 'sess_w_1', turnId);
        expect(receipt?.globalMessageId.startsWith('internal-router:sa-relay:')).toBe(true);
        expect(store.getInternalCompletion('cli_router', `sa-relay:cli_router:T-1:sess_w_1:${turnId}`)).toMatchObject({
          status: 'delivered',
          stale: false,
          workerTurnId: turnId,
        });
      } finally {
        store.close();
      }
      // 子话题镜像卡改文案，不展示假消息 id；排除建单时的预期种子卡回复。
      const relayMirrors = h.repliedCards.filter(x => !x.cardJson.includes('Super-Agent 子任务'));
      expect(relayMirrors).toHaveLength(1);
      const mirrorCard = JSON.parse(relayMirrors[0]!.cardJson);
      expect(mirrorCard.header.title.content).toContain('已内部同步给 Router');
      expect(mirrorCard.body.elements[0].content).toBe(content);
      expect(mirrorCard.body.elements[2].content).toContain('未展示回传卡片');
      expect(mirrorCard.body.elements[2].content).not.toContain('internal-router');

      // 已完成工单不再有活跃票据可自动同步，保持原有 no_active_ticket 语义。
      const auto = await h.service.onWorkerTurnSettled({
        sessionId: 'sess_w_1', chatId: 'oc_worker_pool', rootMessageId: threadRoot,
        turnId, outcome: 'delivered', startedAt: 10_000, settledAt: 20_000, finalText: content,
      });
      expect(auto).toEqual({ relayed: false, reason: 'no_active_ticket' });
      expect(h.localRouterTurns).toHaveLength(1);
    } finally {
      h.service.close();
    }
  });

  it('显式 in_progress relay 后同 turn 自动同步静默去重，只注入一次内部事件', async () => {
    const h = setupHarness(finalOnlyConfig());
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '显式去重', brief: '验证 explicit+auto 同 turn' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      const threadRoot = String(routed.threadRoot);
      const turnId = h.localWorkerTurns[0]!.turnId;
      const explicit = await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'in_progress', message: '显式进展', workerTurnId: turnId },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: threadRoot, turnId },
      );
      expect(explicit.internalCompletion).toBe(true);
      expect(h.localRouterTurns).toHaveLength(1);
      const auto = await h.service.onWorkerTurnSettled({
        sessionId: 'sess_w_1', chatId: 'oc_worker_pool', rootMessageId: threadRoot,
        turnId, outcome: 'delivered', startedAt: 10_000, settledAt: 20_000, finalText: '显式进展',
      });
      expect(auto).toEqual({ relayed: false, reason: 'explicit_callback_recorded', ticketId: 'T-1' });
      expect(h.localRouterTurns).toHaveLength(1);
      expect(h.sentCards.filter(x => x.chatId !== 'oc_worker_pool')).toHaveLength(0);
    } finally {
      h.service.close();
    }
  });

  it('宿主自动同步（含 in_progress）与较早回合自动同步均只注入内部事件、不向私聊发卡', async () => {
    const h = setupHarness(finalOnlyConfig());
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '自动同步', brief: '验证 auto/stale' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      const threadRoot = String(routed.threadRoot);
      const oldTurnId = h.localWorkerTurns[0]!.turnId;
      // 新回合路由让旧回合成为 stale，再分别触发旧/新回合的宿主自动同步。
      await h.service.handleCli(
        { action: 'route', ticketId: 'T-1', message: '新回合继续' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      const newTurnId = h.localWorkerTurns.at(-1)!.turnId;
      expect(newTurnId).not.toBe(oldTurnId);

      const staleAuto = await h.service.onWorkerTurnSettled({
        sessionId: 'sess_w_1', chatId: 'oc_worker_pool', rootMessageId: threadRoot,
        turnId: oldTurnId, outcome: 'delivered', startedAt: 10_000, settledAt: 20_000,
        finalText: '较早回合结论',
      });
      expect(staleAuto).toEqual({ relayed: true, reason: 'auto_relayed', ticketId: 'T-1' });
      expect(h.sentCards.filter(x => x.chatId !== 'oc_worker_pool')).toHaveLength(0);
      expect(h.localRouterTurns).toHaveLength(1);
      expect(h.localRouterTurns[0]!.prompt).toContain('relay=in_progress');
      expect(h.localRouterTurns[0]!.prompt).toContain('deliveryMode: host_auto');
      expect(h.localRouterTurns[0]!.prompt).toContain('staleTurn: true（较早回合）');
      expect(h.localRouterTurns[0]!.prompt).toContain('较早回合留痕');
      expect(h.localRouterTurns[0]!.prompt).toContain('较早回合结论');
      expect(h.repliedCards.filter(x => !x.cardJson.includes('Router 追投') && !x.cardJson.includes('Super-Agent 子任务'))).toHaveLength(0);

      const auto = await h.service.onWorkerTurnSettled({
        sessionId: 'sess_w_1', chatId: 'oc_worker_pool', rootMessageId: threadRoot,
        turnId: newTurnId, outcome: 'delivered', startedAt: 30_000, settledAt: 40_000,
        finalText: '自动同步的最终结论 https://example.test/auto',
      });
      expect(auto).toEqual({ relayed: true, reason: 'auto_relayed', ticketId: 'T-1' });
      expect(h.sentCards.filter(x => x.chatId !== 'oc_worker_pool')).toHaveLength(0);
      expect(h.localRouterTurns).toHaveLength(2);
      expect(h.localRouterTurns[1]!.prompt).toContain('staleTurn: false');
      expect(h.localRouterTurns[1]!.prompt).toContain('https://example.test/auto');

      // 同回合再显式 relay：命中持久 receipt 去重，不重复注入。
      const explicitDup = await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'in_progress', message: '重复回传', workerTurnId: newTurnId },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: threadRoot, turnId: newTurnId },
      );
      expect(explicitDup).toMatchObject({ deduplicated: true, internalCompletion: true, anchorSubscribed: false });
      expect(h.localRouterTurns).toHaveLength(2);
    } finally {
      h.service.close();
    }
  });

  it('内部事件注入失败不向私聊发原始卡：保留可恢复记录，后台重试成功后再内部同步', async () => {
    const h = setupHarness(finalOnlyConfig());
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '注入失败保留', brief: '验证可恢复重试' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      const threadRoot = String(routed.threadRoot);
      const turnId = h.localWorkerTurns[0]!.turnId;
      const internalTurnId = `sa-relay:cli_router:T-1:sess_w_1:${turnId}`;
      const content = '完整结果 https://example.test/result 含细节';
      h.failNextLocalRouterOnce();
      const relayed = await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'completed', message: content, workerTurnId: turnId },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: threadRoot, turnId },
      );
      expect(relayed).toMatchObject({
        action: 'relay',
        internalCompletion: true,
        internalSyncPending: true,
        globalMessageId: '',
        anchorSubscribed: false,
        staleTurn: false,
      });
      expect(h.localRouterTurns).toHaveLength(0);
      expect(h.sentCards.filter(x => x.chatId !== 'oc_worker_pool')).toHaveLength(0);
      expect(h.sentTexts.filter(x => x.chatId === 'oc_dm_user')).toHaveLength(0);
      expect(h.repliedCards.filter(x => !x.cardJson.includes('Super-Agent 子任务'))).toHaveLength(0);
      expect(h.ownerNotices).toHaveLength(0);

      const store = h.rawStore();
      try {
        expect(store.getTicket('cli_router', 'T-1')?.status).toBe('done');
        expect(store.getRelayReceipt('cli_router', 'sess_w_1', turnId)).toBeUndefined();
        const record = store.getInternalCompletion('cli_router', internalTurnId);
        expect(record).toMatchObject({
          status: 'pending',
          attempts: 1,
          stale: false,
          ticketId: 'T-1',
          originChatId: 'oc_dm_user',
          targetChatId: 'oc_dm_user',
          workerSessionId: 'sess_w_1',
          workerTurnId: turnId,
        });
        expect(record?.prompt).toContain(content);
        expect(record?.prompt).toContain('[Super-Agent 内部完成事件');
        expect(record?.lastError).toContain('router_pending_repo');
        const subs = store.listSubscriptionsForTicket('cli_router', 'T-1');
        expect(subs.some(s => s.kind === 'anchor_msg' && s.chatId === 'oc_dm_user')).toBe(false);
      } finally {
        store.close();
      }

      // 到达退避时间后由现有恢复清扫按同一稳定 turnId 幂等补注入。
      h.setNow(40_000);
      await h.service.recoverStale();
      expect(h.localRouterTurns).toHaveLength(1);
      expect(h.localRouterTurns[0]!.turnId).toBe(internalTurnId);
      expect(h.localRouterTurns[0]!.prompt).toContain(content);
      expect(h.localRouterTurns[0]!.prompt).toContain('[Super-Agent 内部完成事件');
      expect(h.sentCards.filter(x => x.chatId !== 'oc_worker_pool')).toHaveLength(0);
      expect(h.sentTexts.filter(x => x.chatId === 'oc_dm_user')).toHaveLength(0);
      expect(h.repliedCards.filter(x => !x.cardJson.includes('Super-Agent 子任务'))).toHaveLength(0);
      expect(h.ownerNotices).toHaveLength(0);

      const store2 = h.rawStore();
      try {
        expect(store2.getInternalCompletion('cli_router', internalTurnId)?.status).toBe('delivered');
        expect(store2.getRelayReceipt('cli_router', 'sess_w_1', turnId)?.globalMessageId)
          .toBe(`internal-router:${internalTurnId}`);
        const subs = store2.listSubscriptionsForTicket('cli_router', 'T-1');
        expect(subs.some(s => s.kind === 'anchor_msg' && s.chatId === 'oc_dm_user')).toBe(false);
      } finally {
        store2.close();
      }

      await h.service.recoverStale();
      expect(h.localRouterTurns).toHaveLength(1);
      expect(h.ownerNotices).toHaveLength(0);
    } finally {
      h.service.close();
    }
  });

  it('内部事件重试耗尽后只发一次简短同步失败说明，不带原始结果/路径/参数且保留记录', async () => {
    const h = setupHarness(finalOnlyConfig());
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '重试耗尽', brief: '验证故障说明边界' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      const threadRoot = String(routed.threadRoot);
      const turnId = h.localWorkerTurns[0]!.turnId;
      const internalTurnId = `sa-relay:cli_router:T-1:sess_w_1:${turnId}`;
      const content = '绝密结果 /data00/private/secret.txt token=abc123 https://example.test/raw';
      h.failLocalRouterTimes(3);
      const relayed = await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'completed', message: content, workerTurnId: turnId },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: threadRoot, turnId },
      );
      expect(relayed).toMatchObject({ internalSyncPending: true, internalCompletion: true, anchorSubscribed: false });
      expect(h.ownerNotices).toHaveLength(0);
      expect(h.sentCards.filter(x => x.chatId !== 'oc_worker_pool')).toHaveLength(0);
      expect(h.sentTexts.filter(x => x.chatId === 'oc_dm_user')).toHaveLength(0);
      expect(h.repliedCards.filter(x => !x.cardJson.includes('Super-Agent 子任务'))).toHaveLength(0);

      h.setNow(40_000);
      await h.service.recoverStale();
      expect(h.ownerNotices).toHaveLength(0);
      h.setNow(100_000);
      await h.service.recoverStale();
      expect(h.localRouterTurns).toHaveLength(0);
      expect(h.ownerNotices).toHaveLength(1);
      const notice = h.ownerNotices[0]!;
      expect(notice).toContain('⚠️');
      expect(notice).toContain('多次同步失败');
      expect(notice).toContain('结果已留存');
      expect(notice).toContain('需人工处理');
      for (const forbidden of ['绝密结果', '/data00', 'secret.txt', 'token=abc123', 'https://example.test/raw', 'T-1', 'oc_dm_user', 'router_pending_repo']) {
        expect(notice).not.toContain(forbidden);
      }
      expect(h.sentCards.filter(x => x.chatId !== 'oc_worker_pool')).toHaveLength(0);
      expect(h.sentTexts.filter(x => x.chatId === 'oc_dm_user')).toHaveLength(0);
      expect(h.repliedCards.filter(x => !x.cardJson.includes('Super-Agent 子任务'))).toHaveLength(0);

      const store = h.rawStore();
      try {
        const record = store.getInternalCompletion('cli_router', internalTurnId);
        expect(record).toMatchObject({ status: 'failed', attempts: 3, stale: false });
        expect(record?.prompt).toContain(content);
        expect(record?.notifiedAt).toBe(100_000);
      } finally {
        store.close();
      }

      h.setNow(200_000);
      await h.service.recoverStale();
      expect(h.ownerNotices).toHaveLength(1);
      expect(h.localRouterTurns).toHaveLength(0);
    } finally {
      h.service.close();
    }
  });

  it('较早回合内部事件失败时故障说明不冒充当前结论，原始正文只留内部记录', async () => {
    const h = setupHarness(finalOnlyConfig());
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '较早回合失败', brief: '验证 stale 失败语义' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      const threadRoot = String(routed.threadRoot);
      const oldTurnId = h.localWorkerTurns[0]!.turnId;
      await h.service.handleCli(
        { action: 'route', ticketId: 'T-1', message: '新回合继续' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      const newTurnId = h.localWorkerTurns.at(-1)!.turnId;
      expect(newTurnId).not.toBe(oldTurnId);
      const internalTurnId = `sa-relay:cli_router:T-1:sess_w_1:${oldTurnId}`;
      const content = '旧回合结论 SECRET_OLD /private/old.txt';
      h.failLocalRouterTimes(3);
      const relayed = await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'completed', message: content, workerTurnId: oldTurnId },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: threadRoot, turnId: oldTurnId },
      );
      expect(relayed).toMatchObject({ internalSyncPending: true, staleTurn: true });
      h.setNow(40_000);
      await h.service.recoverStale();
      h.setNow(100_000);
      await h.service.recoverStale();
      expect(h.ownerNotices).toHaveLength(1);
      const notice = h.ownerNotices[0]!;
      expect(notice).toContain('较早回合');
      expect(notice).toContain('不会替代当前结论');
      for (const forbidden of ['旧回合结论', 'SECRET_OLD', '/private/old.txt', 'T-1', 'oc_dm_user']) {
        expect(notice).not.toContain(forbidden);
      }
      expect(h.sentCards.filter(x => x.chatId !== 'oc_worker_pool')).toHaveLength(0);
      expect(h.sentTexts.filter(x => x.chatId === 'oc_dm_user')).toHaveLength(0);
      expect(h.repliedCards.filter(x => !x.cardJson.includes('Router 追投') && !x.cardJson.includes('Super-Agent 子任务'))).toHaveLength(0);

      const store = h.rawStore();
      try {
        const record = store.getInternalCompletion('cli_router', internalTurnId);
        expect(record).toMatchObject({ status: 'failed', attempts: 3, stale: true });
        expect(record?.prompt).toContain(content);
        expect(record?.prompt).toContain('staleTurn: true');
      } finally {
        store.close();
      }
    } finally {
      h.service.close();
    }
  });

  it('抑制态 receipt 恢复不重复注入、不写假 anchor；external 仍用完整正文结算', async () => {
    const h = setupHarness(finalOnlyConfig());
    const dataDir = h.dataDir;
    let threadRoot = '';
    let turnId = '';
    try {
      const first = await h.service.handleExternalInbound({
        requestId: 'req_final_only_ext',
        externalChatId: 'ext_chat_1',
        externalThreadId: 'ext_thread_1',
        text: '外部请求',
      });
      expect(first.status).toBe('pending');
      const routed = await h.service.handleCli(
        {
          action: 'route', isNew: true, title: '外部结算', brief: '验证抑制态 external',
          externalChatId: 'ext_chat_1', externalRefId: 'ext_thread_1', externalRequestId: 'req_final_only_ext',
        },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      threadRoot = String(routed.threadRoot);
      turnId = h.localWorkerTurns[0]!.turnId;
      const content = '外部结果完整正文 https://example.test/ext';
      const relayed = await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'completed', message: content, workerTurnId: turnId },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: threadRoot, turnId },
      );
      expect(relayed.internalCompletion).toBe(true);
      expect(h.sentCards.filter(x => x.chatId !== 'oc_worker_pool')).toHaveLength(0);
      const ext = h.rawStore().getExternalTurn('cli_router', 'req_final_only_ext');
      expect(ext?.status).toBe('completed');
      expect(ext?.replyText).toBe(content);
    } finally {
      h.service.close();
    }

    const h2 = setupHarness(finalOnlyConfig(), dataDir);
    try {
      const replay = await h2.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'completed', message: '重放正文', workerTurnId: turnId },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: threadRoot, turnId },
      );
      expect(replay).toMatchObject({
        deduplicated: true,
        internalCompletion: true,
        globalMessageId: '',
        anchorSubscribed: false,
      });
      expect(h2.localRouterTurns).toHaveLength(0);
      expect(h2.sentCards).toHaveLength(0);
      const store = h2.rawStore();
      try {
        const subs = store.listSubscriptionsForTicket('cli_router', 'T-1');
        expect(subs.some(s => s.kind === 'anchor_msg' && s.chatId === 'oc_dm_user')).toBe(false);
      } finally {
        store.close();
      }
    } finally {
      h2.service.close();
    }
  });

  it('人工关闭后显式迟到 relay 只保留工单历史，不注入 Router、不发卡', async () => {
    const h = setupHarness(finalOnlyConfig());
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '手工关闭后迟到', brief: '验证取消尊重' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      const threadRoot = String(routed.threadRoot);
      const turnId = h.localWorkerTurns[0]!.turnId;
      await h.service.handleCli(
        { action: 'close', ticketId: 'T-1', summary: '人工取消' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      const relayed = await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'completed', message: '关闭后仍迟到完成', workerTurnId: turnId },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: threadRoot, turnId },
      );
      expect(relayed).toMatchObject({
        lateAfterClose: true,
        ignored: true,
        ignoredReason: 'ticket_closed',
        globalMessageId: '',
        anchorSubscribed: false,
      });
      expect(relayed.internalCompletion).toBeUndefined();
      expect(h.localRouterTurns).toHaveLength(0);
      expect(h.sentCards.filter(x => x.chatId !== 'oc_worker_pool')).toHaveLength(0);
      expect(h.sentTexts.filter(x => x.chatId === 'oc_dm_user')).toHaveLength(0);
      const lateMirrors = h.repliedCards.filter(x => !x.cardJson.includes('Super-Agent 子任务'));
      expect(lateMirrors).toHaveLength(1);
      expect(lateMirrors[0]!.targetMessageId).toBe(threadRoot);
      expect(lateMirrors[0]!.cardJson).toContain('迟到回传已留痕');
      expect(lateMirrors[0]!.cardJson).toContain('工单已人工关闭');
      expect(h.ownerNotices).toHaveLength(0);

      // 重放同一 session+turn 的迟到 relay：必须命中持久 receipt，不再发第二张镜像卡。
      const replay = await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'completed', message: '关闭后仍迟到完成', workerTurnId: turnId },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: threadRoot, turnId },
      );
      expect(replay).toMatchObject({ lateAfterClose: true, deduplicated: true });
      expect(h.repliedCards.filter(x => !x.cardJson.includes('Super-Agent 子任务'))).toHaveLength(1);
      expect(h.localRouterTurns).toHaveLength(0);

      const store = h.rawStore();
      try {
        const ticket = store.getTicket('cli_router', 'T-1');
        expect(ticket?.status).toBe('closed');
        expect(ticket?.summary).toContain('关闭后仍迟到完成');
      } finally {
        store.close();
      }
    } finally {
      h.service.close();
    }
  });

  it('finalOnly 缺独立 Worker 承载群时拒绝在来源会话建 worker，避免原生输出泄漏', async () => {
    const cfg = { ...finalOnlyConfig(), defaultWorkerChatId: undefined };
    const h = setupHarness(cfg as SuperAgentConfig);
    try {
      await expect(h.service.handleCli(
        { action: 'route', isNew: true, title: '无独立承载群', brief: '必须 fail closed' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      )).rejects.toMatchObject({ code: 'final_only_requires_separate_worker_chat' });
      // 种子消息与 Worker 回合都不得落到来源会话。
      expect(h.sentTexts.filter(x => x.chatId === 'oc_dm_user')).toHaveLength(0);
      expect(h.localWorkerTurns).toHaveLength(0);
    } finally {
      h.service.close();
    }
  });

  it('finalOnly 拒绝认领落在来源会话的已有 Worker（adopt 同源兜底）', async () => {
    // 跨群拓扑：来源群 oc_origin ≠ Router home oc_home，专门命中新增的同源 adopt 守卫。
    const cfg: SuperAgentConfig = {
      ...finalOnlyConfig(),
      routerHomeChatId: 'oc_home',
      finalOnlyOriginChats: ['oc_origin'],
    };
    const h = setupHarness(cfg);
    try {
      h.setPeerSessions([
        {
          sessionId: 'sess_adopt_origin',
          larkAppId: 'cli_router',
          botName: 'Self',
          chatId: 'oc_origin',
          chatType: 'group',
          scope: 'thread',
          rootMessageId: 'om_adopt_root',
          title: '来源群里的老会话',
          status: 'active',
          lastActiveAt: 90_000,
        },
      ]);
      const ownerCaller = { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_home', chatType: 'p2p', callerOpenId: 'ou_owner' };
      await expect(h.service.handleCli(
        { action: 'route', adoptSessionId: 'sess_adopt_origin', brief: '中途桥接来源会话', originChatId: 'oc_origin' },
        ownerCaller,
      )).rejects.toMatchObject({ code: 'final_only_requires_separate_worker_chat' });
      expect(h.localWorkerTurns).toHaveLength(0);
    } finally {
      h.service.close();
    }
  });

  it('开启 finalOnly 后续路由同源存量工单被拒绝，不向来源会话再投 Worker 输入', async () => {
    // 先在普通模式、无独立 Worker 承载群下建一个同源工单（worker 落在来源会话）。
    const normalCfg: SuperAgentConfig = {
      enabled: true,
      routerSessionMode: 'unified',
      routerHomeChatId: 'oc_dm_user',
      includeDm: true,
      globalChatIds: ['oc_dm_user'],
      maxInlineTickets: 12,
      maxHandbacksPerMessage: 2,
      stickySingleActiveWindowMs: 0,
    };
    const h = setupHarness(normalCfg);
    try {
      const caller = { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' };
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '同源存量', brief: '普通模式建在来源会话' },
        caller,
      );
      expect(h.localWorkerTurns[0]!.chatId).toBe('oc_dm_user');
      // 配置即时开启 finalOnly（仍配独立 worker 群，但存量工单的 workerChatId 是来源群）。
      h.setConfig(finalOnlyConfig());
      await expect(h.service.handleCli(
        { action: 'route', ticketId: routed.ticketId ?? 'T-1', message: '继续追问' },
        caller,
      )).rejects.toMatchObject({ code: 'final_only_requires_separate_worker_chat' });
      // 没有新增 Worker 投递。
      expect(h.localWorkerTurns).toHaveLength(1);
    } finally {
      h.service.close();
    }
  });

  it('unified lastOrigin 被 B 覆盖时，route --ticket 仍以工单自身来源 A 为准（同源 Worker 拒绝、不污染 B）', async () => {
    // 普通配置：跨群 home=oc_home，来源 A=oc_origin_a，无独立 worker 群（worker 落在 A）。
    const normalCfg: SuperAgentConfig = {
      enabled: true,
      routerSessionMode: 'unified',
      routerHomeChatId: 'oc_home',
      includeDm: true,
      maxInlineTickets: 12,
      maxHandbacksPerMessage: 2,
      stickySingleActiveWindowMs: 0,
    };
    const h = setupHarness(normalCfg);
    try {
      const homeCaller = { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_home', chatType: 'p2p', callerOpenId: 'ou_owner', rootMessageId: 'om_origin_a' };
      await h.service.handleCli(
        { action: 'route', isNew: true, title: 'A 单', brief: '建在 A', originChatId: 'oc_origin_a' },
        homeCaller,
      );
      expect(h.localWorkerTurns[0]!.chatId).toBe('oc_origin_a');

      // unified 的最近来源已被另一个会话 B 覆盖。
      const store = h.rawStore();
      store.upsertRouterState('cli_router', { homeChatId: 'oc_home', lastOriginChatId: 'oc_recent_b', lastOriginMessageId: 'om_recent_b' }, 5000);
      const ticketBefore = store.getTicket('cli_router', 'T-1');
      expect(ticketBefore?.originChatId).toBe('oc_origin_a');
      expect(ticketBefore?.originMessageId).toBe('om_origin_a');
      store.close();

      // 开启 A 的 finalOnly，从 home 续路由且不显式传 origin。
      h.setConfig({ ...normalCfg, finalOnlyOriginChats: ['oc_origin_a'] });
      const workerCallsBefore = h.localWorkerTurns.length;
      await expect(h.service.handleCli(
        { action: 'route', ticketId: 'T-1', message: 'A 的追问' },
        homeCaller,
      )).rejects.toMatchObject({ code: 'final_only_requires_separate_worker_chat' });

      expect(h.localWorkerTurns).toHaveLength(workerCallsBefore);
      // 绝不能把任何回执/消息发到 B。
      expect(h.sentTexts.filter(x => x.chatId === 'oc_recent_b')).toHaveLength(0);
      expect(h.sentCards.filter(x => x.chatId === 'oc_recent_b')).toHaveLength(0);
      const store2 = h.rawStore();
      try {
        const t = store2.getTicket('cli_router', 'T-1');
        expect(t?.originChatId).toBe('oc_origin_a');
        expect(t?.originMessageId).toBe('om_origin_a');
      } finally {
        store2.close();
      }
    } finally {
      h.service.close();
    }
  });

  it('A/B 交错且 Worker 在独立群：route --ticket 回执仍归 A（finalOnly 抑制），不写 B 的 messageId', async () => {
    const cfg: SuperAgentConfig = {
      enabled: true,
      routerSessionMode: 'unified',
      routerHomeChatId: 'oc_home',
      includeDm: true,
      defaultWorkerChatId: 'oc_worker_pool',
      finalOnlyOriginChats: ['oc_origin_a'],
      maxInlineTickets: 12,
      maxHandbacksPerMessage: 2,
      stickySingleActiveWindowMs: 0,
    };
    const h = setupHarness(cfg);
    try {
      const homeCaller = { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_home', chatType: 'p2p', callerOpenId: 'ou_owner', rootMessageId: 'om_origin_a' };
      await h.service.handleCli(
        { action: 'route', isNew: true, title: 'A 独立 Worker 单', brief: '建在 A', originChatId: 'oc_origin_a' },
        homeCaller,
      );
      expect(h.localWorkerTurns[0]!.chatId).toBe('oc_worker_pool');
      const store = h.rawStore();
      store.upsertRouterState('cli_router', { homeChatId: 'oc_home', lastOriginChatId: 'oc_recent_b', lastOriginMessageId: 'om_recent_b' }, 5000);
      store.close();

      const workerCallsBefore = h.localWorkerTurns.length;
      const res = await h.service.handleCli(
        { action: 'route', ticketId: 'T-1', message: 'A 的追问' },
        homeCaller,
      );
      expect(res).toMatchObject({ mode: 'existing' });
      expect(h.localWorkerTurns).toHaveLength(workerCallsBefore + 1);
      // A 是 finalOnly：不发路由回执卡；任何情况下都不发到 B。
      expect(h.sentCards.filter(x => x.chatId === 'oc_recent_b')).toHaveLength(0);
      expect(h.sentTexts.filter(x => x.chatId === 'oc_recent_b')).toHaveLength(0);
      const store2 = h.rawStore();
      try {
        const t = store2.getTicket('cli_router', 'T-1');
        expect(t?.originChatId).toBe('oc_origin_a');
        expect(t?.originMessageId).toBe('om_origin_a');
      } finally {
        store2.close();
      }
    } finally {
      h.service.close();
    }
  });

  it('内联 relay 连续失败达上限后终态化为 failed，恢复清扫不再注入第四次', async () => {
    const h = setupHarness(finalOnlyConfig());
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '内联耗尽', brief: '验证终态' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      const threadRoot = String(routed.threadRoot);
      const turnId = h.localWorkerTurns[0]!.turnId;
      const internalTurnId = `sa-relay:cli_router:T-1:sess_w_1:${turnId}`;
      h.failLocalRouterTimes(3);
      const relayCtx = { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: threadRoot, turnId };
      const relayReq = { action: 'relay' as const, ticketId: 'T-1', status: 'completed' as const, message: '多次失败结果', workerTurnId: turnId };
      await h.service.handleCli(relayReq, relayCtx);
      await h.service.handleCli(relayReq, relayCtx);
      const third = await h.service.handleCli(relayReq, relayCtx);
      expect(third).toMatchObject({ internalSyncPending: true });

      const store = h.rawStore();
      try {
        const rec = store.getInternalCompletion('cli_router', internalTurnId);
        expect(rec?.status).toBe('failed');
        expect(rec?.attempts).toBe(3);
      } finally {
        store.close();
      }
      expect(h.ownerNotices).toHaveLength(1);
      // 失败注入在 harness 中不记录成功 turn；推进时间后清扫不得再注入 failed 行。
      h.setNow(100_000);
      await h.service.recoverStale();
      expect(h.localRouterTurns).toHaveLength(0);
    } finally {
      h.service.close();
    }
  });

  it('旧链达 Handback 上限后，新 externalRequestId 续单写 external:<id> 重置预算，首次 Handback 可继续', async () => {
    const h = setupHarness();
    try {
      const routerCaller = { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p' as const, callerOpenId: 'ou_owner', rootMessageId: 'om_origin_a' };
      await h.service.handleCli(
        { action: 'route', isNew: true, title: '防环外单', brief: '旧链' },
        routerCaller,
      );
      const workerCaller = { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread' as const };
      await h.service.handleCli({ action: 'handback', ticketId: 'T-1', reason: '一', message: 'm1' }, workerCaller);
      await h.service.handleCli({ action: 'handback', ticketId: 'T-1', reason: '二', message: 'm2' }, workerCaller);

      const store = h.rawStore();
      try {
        expect(store.getTicket('cli_router', 'T-1')?.handbackCount).toBe(2);
        store.createExternalTurn({
          requestId: 'req_new_ext',
          routerAppId: 'cli_router',
          externalChatId: 'ec_new',
          externalThreadId: 'et_new',
          path: 'router_eval',
          now: 5_000,
        });
      } finally {
        store.close();
      }

      // 新外部请求续单，不显式传 originChatId（复现 Slow Path）。
      await h.service.handleCli(
        { action: 'route', ticketId: 'T-1', message: '外部新请求续单', externalRequestId: 'req_new_ext' },
        routerCaller,
      );

      const after = h.rawStore();
      try {
        const t = after.getTicket('cli_router', 'T-1');
        expect(t?.originMessageId).toBe('external:req_new_ext');
        expect(t?.handbackCount).toBe(0);
      } finally {
        after.close();
      }

      // 新链第一次 Handback 不得再被旧预算拒绝。
      const hb = await h.service.handleCli(
        { action: 'handback', ticketId: 'T-1', reason: '新链第一次', message: 'm3' },
        workerCaller,
      );
      expect(hb.handbackCount).toBe(1);
    } finally {
      h.service.close();
    }
  });

  it('pending 内部事件在恢复前若工单被人工关闭，清扫取消该记录不再投递', async () => {
    const h = setupHarness(finalOnlyConfig());
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '恢复前关闭', brief: '验证清扫尊重关闭' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      const threadRoot = String(routed.threadRoot);
      const turnId = h.localWorkerTurns[0]!.turnId;
      const internalTurnId = `sa-relay:cli_router:T-1:sess_w_1:${turnId}`;
      h.failNextLocalRouterOnce();
      const relayed = await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'completed', message: '关闭前已保留的迟到结果', workerTurnId: turnId },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: threadRoot, turnId },
      );
      expect(relayed).toMatchObject({ internalSyncPending: true, internalCompletion: true });
      await h.service.handleCli(
        { action: 'close', ticketId: 'T-1', summary: '人工取消' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      h.setNow(40_000);
      await h.service.recoverStale();
      expect(h.localRouterTurns).toHaveLength(0);
      expect(h.sentCards.filter(x => x.chatId !== 'oc_worker_pool')).toHaveLength(0);
      expect(h.sentTexts.filter(x => x.chatId === 'oc_dm_user')).toHaveLength(0);
      expect(h.repliedCards.filter(x => !x.cardJson.includes('Super-Agent 子任务'))).toHaveLength(0);
      expect(h.ownerNotices).toHaveLength(0);
      const store = h.rawStore();
      try {
        expect(store.getInternalCompletion('cli_router', internalTurnId)).toMatchObject({
          status: 'cancelled',
          lastError: 'ticket_closed',
        });
        expect(store.getTicket('cli_router', 'T-1')?.status).toBe('closed');
      } finally {
        store.close();
      }
    } finally {
      h.service.close();
    }
  });

  it('pending 内部事件在恢复前若工单进入新回合，恢复降级为较早回合留痕', async () => {
    const h = setupHarness(finalOnlyConfig());
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: 'pending 转 stale', brief: '验证恢复时重算 stale' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      const threadRoot = String(routed.threadRoot);
      const oldTurnId = h.localWorkerTurns[0]!.turnId;
      const internalTurnId = `sa-relay:cli_router:T-1:sess_w_1:${oldTurnId}`;
      h.failNextLocalRouterOnce();
      const relayed = await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'completed', message: '旧回合结果先进入 pending', workerTurnId: oldTurnId },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: threadRoot, turnId: oldTurnId },
      );
      expect(relayed).toMatchObject({ internalSyncPending: true, staleTurn: false });
      await h.service.handleCli(
        { action: 'route', ticketId: 'T-1', message: '新回合继续' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      expect(h.localWorkerTurns.at(-1)!.turnId).not.toBe(oldTurnId);
      h.setNow(40_000);
      await h.service.recoverStale();
      expect(h.localRouterTurns).toHaveLength(1);
      expect(h.localRouterTurns[0]!.turnId).toBe(`sa-relay-stale:${internalTurnId}`);
      expect(h.localRouterTurns[0]!.prompt).toContain('staleTurn: true（较早回合）');
      expect(h.localRouterTurns[0]!.prompt).not.toContain('staleTurn: false');
      expect(h.localRouterTurns[0]!.prompt).toContain('本条是对同一完成事件的更正');
      expect(h.sentCards.filter(x => x.chatId !== 'oc_worker_pool')).toHaveLength(0);
      const store = h.rawStore();
      try {
        const record = store.getInternalCompletion('cli_router', internalTurnId);
        expect(record).toMatchObject({ status: 'delivered', stale: true, corrective: true });
        expect(record?.prompt).toContain('staleTurn: true（较早回合）');
      } finally {
        store.close();
      }
    } finally {
      h.service.close();
    }
  });

  it('已接受旧提示超时后工单进入新回合：恢复用独立更正 turnId 补发 stale 更正，不被旧收据去重', async () => {
    const h = setupHarness(finalOnlyConfig());
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '接受后超时再开新回合', brief: '验证更正提示补发' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      const threadRoot = String(routed.threadRoot);
      const oldTurnId = h.localWorkerTurns[0]!.turnId;
      const internalTurnId = `sa-relay:cli_router:T-1:sess_w_1:${oldTurnId}`;
      const oldContent = '旧回合结论：按旧方案执行 /data00/private/old.txt';
      h.acceptThenThrowNextLocalRouterOnce();
      const relayed = await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'completed', message: oldContent, workerTurnId: oldTurnId },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: threadRoot, turnId: oldTurnId },
      );
      expect(relayed).toMatchObject({ internalCompletion: true, internalSyncPending: true, staleTurn: false });
      expect(h.localRouterTurns).toHaveLength(1);
      expect(h.localRouterTurns[0]!.turnId).toBe(internalTurnId);
      expect(h.localRouterTurns[0]!.prompt).toContain('staleTurn: false');

      await h.service.handleCli(
        { action: 'route', ticketId: 'T-1', message: '新回合开始，按新结论处理' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      const newTurnId = h.localWorkerTurns.at(-1)!.turnId;
      expect(newTurnId).not.toBe(oldTurnId);

      h.setNow(40_000);
      await h.service.recoverStale();
      // 旧提示已以原 turnId 被 Router 接受，更正必须换独立身份才能绕过会话收据去重真正注入。
      expect(h.localRouterTurns).toHaveLength(2);
      expect(h.localRouterTurns[1]!.turnId).toBe(`sa-relay-stale:${internalTurnId}`);
      expect(h.localRouterTurns[1]!.turnId).not.toBe(h.localRouterTurns[0]!.turnId);
      expect(h.localRouterTurns[1]!.prompt).toContain('staleTurn: true（较早回合）');
      expect(h.localRouterTurns[1]!.prompt).not.toContain('staleTurn: false');
      expect(h.localRouterTurns[1]!.prompt).toContain('本条是对同一完成事件的更正');
      expect(h.localRouterTurns[1]!.prompt).toContain(oldContent);
      expect(h.sentCards.filter(x => x.chatId !== 'oc_worker_pool')).toHaveLength(0);
      expect(h.sentTexts.filter(x => x.chatId === 'oc_dm_user')).toHaveLength(0);
      expect(h.repliedCards.filter(x => !x.cardJson.includes('Router 追投') && !x.cardJson.includes('Super-Agent 子任务'))).toHaveLength(0);
      expect(h.ownerNotices).toHaveLength(0);

      const store = h.rawStore();
      try {
        const record = store.getInternalCompletion('cli_router', internalTurnId);
        expect(record).toMatchObject({ status: 'delivered', stale: true, corrective: true });
        expect(record?.prompt).toContain('staleTurn: true（较早回合）');
        expect(record?.prompt).toContain('本条是对同一完成事件的更正');
        expect(store.getRelayReceipt('cli_router', 'sess_w_1', oldTurnId)?.globalMessageId)
          .toBe(`internal-router:${internalTurnId}`);
      } finally {
        store.close();
      }

      await h.service.recoverStale();
      expect(h.localRouterTurns).toHaveLength(2);
      const replay = await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'completed', message: oldContent, workerTurnId: oldTurnId },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: threadRoot, turnId: oldTurnId },
      );
      expect(replay).toMatchObject({ deduplicated: true, internalCompletion: true });
      expect(h.localRouterTurns).toHaveLength(2);
    } finally {
      h.service.close();
    }
  });

  it('同一 relay 内联重试在工单已进新回合时也必须换更正 turnId，而不是复用旧身份', async () => {
    const h = setupHarness(finalOnlyConfig());
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '内联降级更正', brief: '验证 relay 重试即时降级' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      const threadRoot = String(routed.threadRoot);
      const oldTurnId = h.localWorkerTurns[0]!.turnId;
      const internalTurnId = `sa-relay:cli_router:T-1:sess_w_1:${oldTurnId}`;
      const oldContent = '旧回合结论：/data00/private/old-inline.txt';
      // 第一次注入被 Router 接受但调用超时：记录为 pending(stale=false)。
      h.acceptThenThrowNextLocalRouterOnce();
      const first = await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'completed', message: oldContent, workerTurnId: oldTurnId },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: threadRoot, turnId: oldTurnId },
      );
      expect(first).toMatchObject({ internalSyncPending: true });

      // 工单进入新回合（不等 30s 恢复清扫）。
      await h.service.handleCli(
        { action: 'route', ticketId: 'T-1', message: '新回合开始' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );

      // Worker 内联重放同一旧 turn 的 relay：必须当场降级为更正身份。
      const replay = await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'completed', message: oldContent, workerTurnId: oldTurnId },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: threadRoot, turnId: oldTurnId },
      );
      expect(replay).toMatchObject({ internalCompletion: true });
      expect(h.localRouterTurns).toHaveLength(2);
      expect(h.localRouterTurns[1]!.turnId).toBe(`sa-relay-stale:${internalTurnId}`);
      expect(h.localRouterTurns[1]!.prompt).toContain('staleTurn: true（较早回合）');
      expect(h.localRouterTurns[1]!.prompt).toContain('本条是对同一完成事件的更正');

      const store = h.rawStore();
      try {
        expect(store.getInternalCompletion('cli_router', internalTurnId)).toMatchObject({
          status: 'delivered', stale: true, corrective: true,
        });
      } finally {
        store.close();
      }
    } finally {
      h.service.close();
    }
  });

  it('legacy 无 workerTurnId 的已接受旧提示在新回合后同样降级并补发更正', async () => {
    const h = setupHarness(finalOnlyConfig());
    try {
      const store = h.rawStore();
      try {
        store.createTicket({
          routerAppId: 'cli_router',
          title: 'legacy 无 turnId',
          summary: '旧工单兼容路径',
          originChatId: 'oc_dm_user',
          ownerOpenId: 'ou_owner',
          workerAppId: 'cli_router',
          workerChatId: 'oc_worker_pool',
          workerThreadRoot: 'om_legacy_root',
          workerSessionId: 'sess_w_legacy',
          initialSubscriptions: [{ kind: 'thread', chatId: 'oc_worker_pool', refId: 'om_legacy_root' }],
          now: 10_000,
        });
      } finally {
        store.close();
      }
      h.acceptThenThrowNextLocalRouterOnce();
      const legacyContent = 'legacy 旧结果 /data00/private/legacy.txt';
      const first = await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'completed', message: legacyContent },
        { sessionId: 'sess_w_legacy', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: 'om_legacy_root' },
      );
      expect(first).toMatchObject({ internalCompletion: true, internalSyncPending: true, globalMessageId: '' });
      expect(h.localRouterTurns).toHaveLength(1);
      const stableTurnId = h.localRouterTurns[0]!.turnId;
      expect(stableTurnId).toContain(':legacy-');
      expect(h.localRouterTurns[0]!.prompt).toContain('staleTurn: false');

      await h.service.handleCli(
        { action: 'route', ticketId: 'T-1', message: '新回合开始' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      h.setNow(40_000);
      await h.service.recoverStale();
      expect(h.localRouterTurns).toHaveLength(2);
      expect(h.localRouterTurns[1]!.turnId).toBe(`sa-relay-stale:${stableTurnId}`);
      expect(h.localRouterTurns[1]!.prompt).toContain('staleTurn: true（较早回合）');
      expect(h.localRouterTurns[1]!.prompt).not.toContain('staleTurn: false');
      expect(h.localRouterTurns[1]!.prompt).toContain('本条是对同一完成事件的更正');
      expect(h.localRouterTurns[1]!.prompt).toContain(legacyContent);
      expect(h.sentCards.filter(x => x.chatId !== 'oc_worker_pool')).toHaveLength(0);
      expect(h.sentTexts.filter(x => x.chatId === 'oc_dm_user')).toHaveLength(0);
      expect(h.repliedCards.filter(x => x.targetMessageId !== 'om_legacy_root')).toHaveLength(0);

      const store2 = h.rawStore();
      try {
        expect(store2.getInternalCompletion('cli_router', stableTurnId)).toMatchObject({
          status: 'delivered',
          stale: true,
          corrective: true,
        });
      } finally {
        store2.close();
      }
      await h.service.recoverStale();
      expect(h.localRouterTurns).toHaveLength(2);
    } finally {
      h.service.close();
    }
  });

  it('耗尽故障通知发送失败后保留待重试，后续恢复清扫补发且只成功一次', async () => {
    const h = setupHarness(finalOnlyConfig());
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '通知重试', brief: '验证 notifyOwner 失败重试' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      const threadRoot = String(routed.threadRoot);
      const turnId = h.localWorkerTurns[0]!.turnId;
      const internalTurnId = `sa-relay:cli_router:T-1:sess_w_1:${turnId}`;
      h.failLocalRouterTimes(3);
      await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'completed', message: '多次失败但通知也要送达', workerTurnId: turnId },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: threadRoot, turnId },
      );
      h.setNow(40_000);
      await h.service.recoverStale();
      expect(h.ownerNotices).toHaveLength(0);
      h.failNextOwnerNotices(1);
      h.setNow(100_000);
      await h.service.recoverStale();
      expect(h.ownerNotices).toHaveLength(0);
      const store = h.rawStore();
      try {
        const failedNotice = store.getInternalCompletion('cli_router', internalTurnId);
        expect(failedNotice).toMatchObject({ status: 'failed', attempts: 3 });
        expect(failedNotice?.notifiedAt).toBeUndefined();
        expect(failedNotice?.nextAttemptAt).toBe(130_000);
      } finally {
        store.close();
      }
      h.setNow(130_000);
      await h.service.recoverStale();
      expect(h.ownerNotices).toHaveLength(1);
      expect(h.ownerNotices[0]).toContain('多次同步失败');
      expect(h.localRouterTurns).toHaveLength(0);
      h.setNow(200_000);
      await h.service.recoverStale();
      expect(h.ownerNotices).toHaveLength(1);
      const store2 = h.rawStore();
      try {
        expect(store2.getInternalCompletion('cli_router', internalTurnId)?.notifiedAt).toBe(130_000);
      } finally {
        store2.close();
      }
    } finally {
      h.service.close();
    }
  });

  it('notifyOwner 返回 false 时不确认通知：completion 与 finalOnly 失败通知均保留待重试，后续成功只发一次', async () => {
    const h = setupHarness(finalOnlyConfig());
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '通知 false 重试', brief: '验证 notifyOwner false 不算成功' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      const threadRoot = String(routed.threadRoot);
      const turnId = h.localWorkerTurns[0]!.turnId;
      const internalTurnId = `sa-relay:cli_router:T-1:sess_w_1:${turnId}`;
      h.failLocalRouterTimes(3);
      h.notifyOwnerFalse(1);
      await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'completed', message: '多次失败但通知不能丢', workerTurnId: turnId },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: threadRoot, turnId },
      );
      h.setNow(40_000);
      await h.service.recoverStale();
      h.setNow(100_000);
      await h.service.recoverStale();
      expect(h.ownerNotices).toHaveLength(0);
      const store = h.rawStore();
      try {
        const rec = store.getInternalCompletion('cli_router', internalTurnId);
        expect(rec).toMatchObject({ status: 'failed', attempts: 3 });
        expect(rec?.notifiedAt).toBeUndefined();
        expect(rec?.nextAttemptAt).toBe(130_000);
      } finally { store.close(); }
      h.setNow(130_000);
      await h.service.recoverStale();
      expect(h.ownerNotices).toHaveLength(1);
      h.setNow(200_000);
      await h.service.recoverStale();
      expect(h.ownerNotices).toHaveLength(1);

    } finally {
      h.service.close();
    }

    // finalOnly 路由失败通知：notifyOwner 首次 false 后仍 pending，退避后补发成功。
    const h2 = setupHarness(finalOnlyConfig());
    try {
      await h2.service.handleCli(
        { action: 'route', isNew: true, title: '通知 false 路由失败', brief: '验证 notifyOwner false 不算成功' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      h2.notifyOwnerFalse(1);
      h2.failNextLocalWorkerOnce();
      const failed = await h2.service.tryHandleInbound({
        routerAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', messageId: 'om_notice_false',
        text: '#T-1 继续处理', senderOpenId: 'ou_owner', isSlashCommand: false,
      });
      expect(failed.handled && failed.outcome).toBe('passthrough_failed');
      const store2 = h2.rawStore();
      try {
        const notice = store2.getFailureNotice('cli_router', 'om_notice_false:passthrough_failed');
        expect(notice).toMatchObject({ status: 'pending', attempts: 2 });
        expect(notice?.claimedAt).toBeUndefined();
        expect(notice?.nextAttemptAt).toBe(40_000);
      } finally { store2.close(); }
      h2.setNow(40_000);
      await h2.service.recoverStale();
      expect(h2.ownerNotices).toHaveLength(1);
      const store3 = h2.rawStore();
      try {
        expect(store3.getFailureNotice('cli_router', 'om_notice_false:passthrough_failed')?.status).toBe('sent');
      } finally { store3.close(); }
      h2.setNow(100_000);
      await h2.service.recoverStale();
      expect(h2.ownerNotices).toHaveLength(1);
    } finally {
      h2.service.close();
    }
  });

  it('finalOnly 脱敏失败通知发送失败后持久化，重启后由恢复清扫补发且只成功一次', async () => {
    const h = setupHarness(finalOnlyConfig());
    const dataDir = h.dataDir;
    try {
      await h.service.handleCli(
        { action: 'route', isNew: true, title: '失败通知重试', brief: '验证失败通知持久重试' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      h.failNextLocalWorkerOnce();
      h.failNextOwnerNotices(1);
      const failed = await h.service.tryHandleInbound({
        routerAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', messageId: 'om_notice_retry',
        text: '#T-1 继续处理', senderOpenId: 'ou_owner', isSlashCommand: false,
      });
      expect(failed.handled && failed.outcome).toBe('passthrough_failed');
      expect(h.ownerNotices).toHaveLength(0);
      const store = h.rawStore();
      try {
        const notice = store.getFailureNotice('cli_router', 'om_notice_retry:passthrough_failed');
        expect(notice).toMatchObject({ status: 'pending', attempts: 2 });
        expect(notice?.content).toContain('未能直通');
        expect(notice?.content).not.toContain('worker_busy_timeout');
        expect(notice?.nextAttemptAt).toBe(40_000);
      } finally {
        store.close();
      }
    } finally {
      h.service.close();
    }

    const h2 = setupHarness(finalOnlyConfig(), dataDir);
    try {
      h2.setNow(40_000);
      await h2.service.recoverStale();
      expect(h2.ownerNotices).toHaveLength(1);
      expect(h2.ownerNotices[0]).toContain('未能直通');
      expect(h2.sentCards).toHaveLength(0);
      expect(h2.repliedTexts).toHaveLength(0);
      const store = h2.rawStore();
      try {
        expect(store.getFailureNotice('cli_router', 'om_notice_retry:passthrough_failed')?.status).toBe('sent');
      } finally {
        store.close();
      }
      h2.setNow(100_000);
      await h2.service.recoverStale();
      expect(h2.ownerNotices).toHaveLength(1);
    } finally {
      h2.service.close();
    }
  });

  it('模糊注入（已接受后超时）不向私聊发卡，恢复按同一稳定 turnId 幂等补投', async () => {
    const h = setupHarness(finalOnlyConfig());
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '模糊注入', brief: '验证 accepted then timeout' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      const threadRoot = String(routed.threadRoot);
      const turnId = h.localWorkerTurns[0]!.turnId;
      const internalTurnId = `sa-relay:cli_router:T-1:sess_w_1:${turnId}`;
      h.acceptThenThrowNextLocalRouterOnce();
      const relayed = await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'completed', message: '已送达但响应丢失的结果', workerTurnId: turnId },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: threadRoot, turnId },
      );
      expect(relayed).toMatchObject({
        internalCompletion: true,
        internalSyncPending: true,
        globalMessageId: '',
        anchorSubscribed: false,
      });
      expect(h.localRouterTurns).toHaveLength(1);
      expect(h.localRouterTurns[0]!.turnId).toBe(internalTurnId);
      expect(h.sentCards.filter(x => x.chatId !== 'oc_worker_pool')).toHaveLength(0);
      expect(h.sentTexts.filter(x => x.chatId === 'oc_dm_user')).toHaveLength(0);
      expect(h.repliedCards.filter(x => !x.cardJson.includes('Super-Agent 子任务'))).toHaveLength(0);
      expect(h.ownerNotices).toHaveLength(0);

      h.setNow(40_000);
      await h.service.recoverStale();
      expect(h.localRouterTurns).toHaveLength(2);
      expect(h.localRouterTurns[1]!.turnId).toBe(internalTurnId);
      expect(h.localRouterTurns[1]!.prompt).toBe(h.localRouterTurns[0]!.prompt);
      expect(h.sentCards.filter(x => x.chatId !== 'oc_worker_pool')).toHaveLength(0);
      expect(h.sentTexts.filter(x => x.chatId === 'oc_dm_user')).toHaveLength(0);
      const store = h.rawStore();
      try {
        expect(store.getInternalCompletion('cli_router', internalTurnId)?.status).toBe('delivered');
        expect(store.getRelayReceipt('cli_router', 'sess_w_1', turnId)?.globalMessageId)
          .toBe(`internal-router:${internalTurnId}`);
      } finally {
        store.close();
      }
    } finally {
      h.service.close();
    }
  });

  it('legacy 无 turnId 回传使用稳定幂等键，模糊失败重试不产生新身份', async () => {
    const h = setupHarness(finalOnlyConfig());
    try {
      const store = h.rawStore();
      try {
        store.createTicket({
          routerAppId: 'cli_router',
          title: 'legacy 无 turnId',
          summary: '旧工单兼容路径',
          originChatId: 'oc_dm_user',
          ownerOpenId: 'ou_owner',
          workerAppId: 'cli_router',
          workerChatId: 'oc_worker_pool',
          workerThreadRoot: 'om_legacy_root',
          workerSessionId: 'sess_w_legacy',
          initialSubscriptions: [{ kind: 'thread', chatId: 'oc_worker_pool', refId: 'om_legacy_root' }],
          now: 10_000,
        });
      } finally {
        store.close();
      }
      h.acceptThenThrowNextLocalRouterOnce();
      const first = await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'completed', message: '第一次已送达但超时' },
        { sessionId: 'sess_w_legacy', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: 'om_legacy_root' },
      );
      expect(first).toMatchObject({ internalCompletion: true, internalSyncPending: true, globalMessageId: '' });
      expect(h.localRouterTurns).toHaveLength(1);
      const stableTurnId = h.localRouterTurns[0]!.turnId;
      expect(stableTurnId).toContain(':legacy-');
      expect(h.sentCards).toHaveLength(0);
      expect(h.sentTexts.filter(x => x.chatId === 'oc_dm_user')).toHaveLength(0);
      expect(h.repliedCards.filter(x => !x.cardJson.includes('Super-Agent 子任务'))).toHaveLength(0);

      h.setNow(20_000);
      const second = await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'completed', message: '第一次已送达但超时' },
        { sessionId: 'sess_w_legacy', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: 'om_legacy_root' },
      );
      expect(second).toMatchObject({ internalCompletion: true, globalMessageId: '' });
      expect(h.localRouterTurns).toHaveLength(2);
      expect(h.localRouterTurns[1]!.turnId).toBe(stableTurnId);
      expect(h.sentCards).toHaveLength(0);

      const third = await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'completed', message: '第一次已送达但超时' },
        { sessionId: 'sess_w_legacy', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: 'om_legacy_root' },
      );
      expect(third).toMatchObject({ internalCompletion: true, globalMessageId: '' });
      expect(h.localRouterTurns).toHaveLength(2);
      const store2 = h.rawStore();
      try {
        expect(store2.getInternalCompletion('cli_router', stableTurnId)?.status).toBe('delivered');
      } finally {
        store2.close();
      }
    } finally {
      h.service.close();
    }
  });

  it('finalOnly 部分直通失败不向私聊发直通回执，失败信息只留内部路由事件', async () => {
    const h = setupHarness(finalOnlyConfig());
    try {
      const first = await h.service.handleCli(
        { action: 'route', isNew: true, title: '多票一', brief: '部分失败' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      const second = await h.service.handleCli(
        { action: 'route', isNew: true, title: '多票二', brief: '部分失败' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      expect((first.ticket as { ticketId?: string }).ticketId).toBe('T-1');
      expect((second.ticket as { ticketId?: string }).ticketId).toBe('T-2');
      const store = h.rawStore();
      try {
        store.subscribe('cli_router', 'T-1', 'anchor_msg', 'oc_dm_user', 'om_shared_anchor', 10_000);
        store.subscribe('cli_router', 'T-2', 'anchor_msg', 'oc_dm_user', 'om_shared_anchor', 10_000);
      } finally {
        store.close();
      }
      const workerTurnsBefore = h.localWorkerTurns.length;
      h.failNextLocalWorkerOnce();
      const res = await h.service.tryHandleInbound({
        routerAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', messageId: 'om_partial_anchor',
        parentId: 'om_shared_anchor', text: '继续处理', senderOpenId: 'ou_owner', isSlashCommand: false,
      });
      expect(res.handled && res.outcome).toBe('passthrough_delivered');
      expect(h.localWorkerTurns.length).toBe(workerTurnsBefore + 1);
      expect(h.repliedTexts.filter(r => r.targetMessageId === 'om_partial_anchor' || r.text.includes('已直通至子线程'))).toHaveLength(0);
      expect(h.sentCards.filter(x => x.chatId !== 'oc_worker_pool')).toHaveLength(0);
      expect(h.sentTexts.filter(x => x.chatId === 'oc_dm_user')).toHaveLength(0);
      expect(h.ownerNotices).toHaveLength(1);
      expect(h.ownerNotices[0]).toContain('部分子任务');
      for (const forbidden of ['worker_busy_timeout', 'T-1', 'T-2', 'oc_dm_user']) {
        expect(h.ownerNotices[0]).not.toContain(forbidden);
      }
      const store2 = h.rawStore();
      try {
        const event = store2.getRoutingEvent('cli_router', 'om_partial_anchor');
        expect(event?.status).toBe('failed');
        expect(event?.detail).toContain('partial_ok');
      } finally {
        store2.close();
      }
    } finally {
      h.service.close();
    }
  });

  it('finalOnly 直通全失败与汇聚失败不向私聊回错误文本，保留失败路由事件', async () => {
    const h = setupHarness(finalOnlyConfig());
    try {
      await h.service.handleCli(
        { action: 'route', isNew: true, title: '直通全失败', brief: '验证错误不直发' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      );
      h.failNextLocalWorkerOnce();
      const failed = await h.service.tryHandleInbound({
        routerAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', messageId: 'om_pt_fail',
        text: '#T-1 继续处理', senderOpenId: 'ou_owner', isSlashCommand: false,
      });
      expect(failed.handled && failed.outcome).toBe('passthrough_failed');
      expect(h.repliedTexts).toHaveLength(0);
      expect(h.sentCards.filter(x => x.chatId !== 'oc_worker_pool')).toHaveLength(0);
      expect(h.sentTexts.filter(x => x.chatId === 'oc_dm_user')).toHaveLength(0);
      expect(h.ownerNotices).toHaveLength(1);
      expect(h.ownerNotices[0]).toContain('未能直通');
      for (const forbidden of ['worker_busy_timeout', 'T-1', 'oc_dm_user']) {
        expect(h.ownerNotices[0]).not.toContain(forbidden);
      }
      const store = h.rawStore();
      try {
        const event = store.getRoutingEvent('cli_router', 'om_pt_fail');
        expect(event?.status).toBe('failed');
        expect(event?.detail).toContain('T-1');
      } finally {
        store.close();
      }
    } finally {
      h.service.close();
    }

    const cfg: SuperAgentConfig = {
      enabled: true,
      routerSessionMode: 'unified',
      routerHomeChatId: 'oc_home',
      globalScope: 'all_chats',
      includeDm: true,
      defaultWorkerChatId: 'oc_worker_pool',
      finalOnlyOriginChats: ['oc_final_origin'],
      maxInlineTickets: 12,
      maxHandbacksPerMessage: 2,
      stickySingleActiveWindowMs: 0,
    };
    const h2 = setupHarness(cfg);
    try {
      h2.failNextLocalRouterOnce();
      const res = await h2.service.tryHandleInbound({
        routerAppId: 'cli_router', chatId: 'oc_final_origin', chatType: 'group', messageId: 'om_converge_fail',
        text: '新问题', senderOpenId: 'ou_owner', senderIsOwner: true, isSlashCommand: false,
      });
      expect(res.handled && res.outcome).toBe('router_converge_failed');
      expect(h2.repliedTexts).toHaveLength(0);
      expect(h2.sentCards).toHaveLength(0);
      expect(h2.sentTexts.filter(x => x.chatId === 'oc_final_origin')).toHaveLength(0);
      expect(h2.ownerNotices).toHaveLength(1);
      expect(h2.ownerNotices[0]).toContain('未能进入全局汇总');
      for (const forbidden of ['router_pending_repo', 'oc_final_origin', 'T-1']) {
        expect(h2.ownerNotices[0]).not.toContain(forbidden);
      }
      const store = h2.rawStore();
      try {
        const event = store.getRoutingEvent('cli_router', 'om_converge_fail');
        expect(event?.status).toBe('failed');
        expect(event?.detail).toContain('router_pending_repo');
      } finally {
        store.close();
      }
    } finally {
      h2.service.close();
    }
  });

  it('Router 上下文块在命中入口显式覆盖路由确认规则，其他入口保持原行为', () => {
    const h = setupHarness(finalOnlyConfig());
    try {
      const block = h.service.renderContextBlock({ chatId: 'oc_dm_user', chatType: 'p2p', scope: 'chat' });
      expect(block).toContain('【当前入口：关键状态通知与整理后的结果】');
      expect(block).toContain('任务名称、执行人、开始、完成、受阻和剩余任务等关键状态，整理后在当前私聊及时告知');
      expect(block).toContain('不发送路由回执卡、直通回执或 Worker 原始回传卡片/正文');
      expect(block).not.toContain('【当前入口：只交付最终结果】');
      expect(block).not.toContain('不要向用户发送进度、路由确认、回执卡或原始 Worker 回传');
      expect(block).not.toContain('路由完成后用简短一句告知用户已路由到哪个工单号');
    } finally {
      h.service.close();
    }
  });

  it('附件全部因飞书下载限制被拒（count=0 但携带 unavailable_attachments 块）仍透传原因给 Router，且不虚报附件数量', async () => {
    const h = setupHarness({
      enabled: true,
      includeDm: true,
      globalChatIds: ['oc_global_hub'],
      routerHomeChatId: 'oc_home',
      defaultWorkerChatId: 'oc_worker_pool',
      maxInlineTickets: 12,
      maxHandbacksPerMessage: 2,
      stickySingleActiveWindowMs: 0,
    });
    try {
      const refusalBlock = '<unavailable_attachments hint="test">\n  <image n="1" reason="restricted" code="234038">restricted</image>\n</unavailable_attachments>';
      const res = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_global_hub',
        chatType: 'group',
        messageId: 'om_refused_only',
        text: '请只基于正文说明处理方案',
        senderOpenId: 'ou_owner',
        senderIsOwner: true,
        isSlashCommand: false,
        resolveAttachments: async () => ({ count: 0, block: refusalBlock }),
      });
      expect(res.handled).toBe(true);
      expect(h.localRouterTurns).toHaveLength(1);
      expect(h.localRouterTurns[0]!.prompt).toContain('请只基于正文说明处理方案');
      expect(h.localRouterTurns[0]!.prompt).toContain('<unavailable_attachments');
      expect(h.localRouterTurns[0]!.prompt).toContain('code="234038"');
    } finally {
      h.service.close();
    }
  });

  it('并发重复入站（汇聚与直通）、失败恢复与不同消息：onClaimed 仅首次认领执行一次且恢复保留拒绝块', async () => {
    const h = setupHarness({
      enabled: true,
      includeDm: true,
      globalChatIds: ['oc_global_hub'],
      routerHomeChatId: 'oc_home',
      defaultWorkerChatId: 'oc_worker_pool',
      maxInlineTickets: 12,
      maxHandbacksPerMessage: 2,
      stickySingleActiveWindowMs: 0,
    });
    try {
      const refusalBlock = '<unavailable_attachments hint="test">\n  <image n="1" reason="restricted" code="234038">restricted</image>\n</unavailable_attachments>';
      const notified: string[] = [];

      // 1) 汇聚路径并发重复收取同一 messageId：两路同时进入 resolveAttachments，仅 claim 胜出者触发一次 onClaimed。
      let convArrived = 0;
      let releaseConv!: () => void;
      const convGate = new Promise<void>(resolve => { releaseConv = resolve; });
      const convResolve = async () => {
        convArrived += 1;
        if (convArrived >= 2) releaseConv();
        await convGate;
        return {
          count: 0,
          block: refusalBlock,
          onClaimed: async () => { notified.push('om_conv_dup'); },
        };
      };
      const [convA, convB] = await Promise.all([
        h.service.tryHandleInbound({
          routerAppId: 'cli_router', chatId: 'oc_global_hub', chatType: 'group',
          messageId: 'om_conv_dup', text: '汇聚并发正文', senderOpenId: 'ou_owner', senderIsOwner: true,
          isSlashCommand: false, resolveAttachments: convResolve,
        }),
        h.service.tryHandleInbound({
          routerAppId: 'cli_router', chatId: 'oc_global_hub', chatType: 'group',
          messageId: 'om_conv_dup', text: '汇聚并发正文', senderOpenId: 'ou_owner', senderIsOwner: true,
          isSlashCommand: false, resolveAttachments: convResolve,
        }),
      ]);
      expect([convA.outcome, convB.outcome].sort()).toEqual(['duplicate', 'router_converged']);
      expect(h.localRouterTurns).toHaveLength(1);
      expect(h.localRouterTurns[0]!.prompt).toContain('<unavailable_attachments');
      expect(notified).toEqual(['om_conv_dup']);

      // 2) 直通路径并发重复收取同一 messageId：仅 claim 胜出者触发一次 onClaimed。
      await h.service.handleCli(
        { action: 'route', isNew: true, title: '直通去重', brief: '验证并发重复直通不重发拒绝通知' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_home', chatType: 'p2p' },
      );
      const beforePtWorkers = h.localWorkerTurns.length;
      let ptArrived = 0;
      let releasePt!: () => void;
      const ptGate = new Promise<void>(resolve => { releasePt = resolve; });
      const ptResolve = async () => {
        ptArrived += 1;
        if (ptArrived >= 2) releasePt();
        await ptGate;
        return {
          count: 0,
          block: refusalBlock,
          onClaimed: async () => { notified.push('om_pt_dup'); },
        };
      };
      const [ptA, ptB] = await Promise.all([
        h.service.tryHandleInbound({
          routerAppId: 'cli_router', chatId: 'oc_global_hub', chatType: 'group',
          messageId: 'om_pt_dup', text: '#T-1 直通并发正文', senderOpenId: 'ou_owner', senderIsOwner: true,
          isSlashCommand: false, resolveAttachments: ptResolve,
        }),
        h.service.tryHandleInbound({
          routerAppId: 'cli_router', chatId: 'oc_global_hub', chatType: 'group',
          messageId: 'om_pt_dup', text: '#T-1 直通并发正文', senderOpenId: 'ou_owner', senderIsOwner: true,
          isSlashCommand: false, resolveAttachments: ptResolve,
        }),
      ]);
      expect([ptA.outcome, ptB.outcome].sort()).toEqual(['duplicate', 'passthrough_delivered']);
      expect(h.localWorkerTurns).toHaveLength(beforePtWorkers + 1);
      expect(h.localWorkerTurns.at(-1)!.prompt).toContain('<unavailable_attachments');
      expect(notified).toEqual(['om_conv_dup', 'om_pt_dup']);

      // 3) 汇聚失败后重投恢复：首次认领触发一次 onClaimed，持久化 recoveryPayload 剥离 onClaimed 但保留拒绝块；
      // 后续 reclaim/重投不重发通知且仍携带拒绝块。
      const claimSpy = vi.spyOn(SuperAgentStore.prototype, 'claimRoutingEvent');
      let capturedRecoveryPayload: string | undefined;
      try {
        h.failNextLocalRouterOnce();
        const firstFail = await h.service.tryHandleInbound({
          routerAppId: 'cli_router', chatId: 'oc_global_hub', chatType: 'group',
          messageId: 'om_conv_recover', text: '汇聚恢复正文', senderOpenId: 'ou_owner', senderIsOwner: true,
          isSlashCommand: false,
          resolveAttachments: async () => ({
            count: 0,
            block: refusalBlock,
            onClaimed: async () => { notified.push('om_conv_recover'); },
          }),
        });
        expect(firstFail.handled && firstFail.outcome === 'router_converge_failed').toBe(true);
        expect(notified).toEqual(['om_conv_dup', 'om_pt_dup', 'om_conv_recover']);
        capturedRecoveryPayload = claimSpy.mock.calls.at(-1)?.[0]?.recoveryPayload;
      } finally {
        claimSpy.mockRestore();
      }
      expect(capturedRecoveryPayload).toContain('<unavailable_attachments');
      expect(capturedRecoveryPayload).not.toContain('onClaimed');

      const store = h.rawStore();
      try {
        const persisted = store.getRoutingEvent('cli_router', 'om_conv_recover');
        expect(persisted?.status).toBe('failed');
      } finally {
        store.close();
      }
      // 模拟在线重投（仍携带 live onClaimed）：reclaimed=true 不得再次触发通知，但拒绝块仍送达。
      const retried = await h.service.tryHandleInbound({
        routerAppId: 'cli_router', chatId: 'oc_global_hub', chatType: 'group',
        messageId: 'om_conv_recover', text: '汇聚恢复正文', senderOpenId: 'ou_owner', senderIsOwner: true,
        isSlashCommand: false,
        resolveAttachments: async () => ({
          count: 0,
          block: refusalBlock,
          onClaimed: async () => { notified.push('om_conv_recover_SHOULD_NOT_REPEAT'); },
        }),
      });
      expect(retried.handled && retried.outcome === 'router_converged').toBe(true);
      expect(h.localRouterTurns.at(-1)!.prompt).toContain('<unavailable_attachments');
      expect(h.localRouterTurns.at(-1)!.prompt).toContain('code="234038"');
      expect(notified).toEqual(['om_conv_dup', 'om_pt_dup', 'om_conv_recover']);

      // 3b) 崩溃/启动恢复（recoverStale startup）：用生产 serializeInboundRecovery 产出的载荷模拟崩溃重启，
      // recoverStale 接管后仍送达拒绝事实且不重复通知。
      const crashStore = h.rawStore();
      try {
        const crashPayload = JSON.parse(capturedRecoveryPayload!);
        crashPayload.message.messageId = 'om_conv_startup_crash';
        crashPayload.message.text = '崩溃重启恢复正文';
        crashStore.claimRoutingEvent({
          routerAppId: 'cli_router',
          sourceChatId: 'oc_global_hub',
          sourceMessageId: 'om_conv_startup_crash',
          path: 'router_converge',
          targetAppId: 'cli_router',
          targetChatId: 'oc_home',
          recoveryPayload: JSON.stringify(crashPayload),
          now: 5_000,
        });
      } finally {
        crashStore.close();
      }
      const dataDir = h.dataDir;
      h.service.close();
      const hRestart = setupHarness({
        enabled: true,
        includeDm: true,
        globalChatIds: ['oc_global_hub'],
        routerHomeChatId: 'oc_home',
        defaultWorkerChatId: 'oc_worker_pool',
        maxInlineTickets: 12,
        maxHandbacksPerMessage: 2,
        stickySingleActiveWindowMs: 0,
      }, dataDir);
      try {
        await hRestart.service.recoverStale({ startup: true });
        expect(hRestart.localRouterTurns).toHaveLength(1);
        expect(hRestart.localRouterTurns[0]!.prompt).toContain('崩溃重启恢复正文');
        expect(hRestart.localRouterTurns[0]!.prompt).toContain('<unavailable_attachments');
        expect(hRestart.localRouterTurns[0]!.prompt).toContain('code="234038"');

        // 4) 不同消息 ID 各自独立触发，不误去重。
        await hRestart.service.tryHandleInbound({
          routerAppId: 'cli_router', chatId: 'oc_global_hub', chatType: 'group',
          messageId: 'om_diff_msg_a', text: '不同消息A', senderOpenId: 'ou_owner', senderIsOwner: true,
          isSlashCommand: false,
          resolveAttachments: async () => ({
            count: 0, block: refusalBlock, onClaimed: async () => { notified.push('om_diff_msg_a'); },
          }),
        });
        await hRestart.service.tryHandleInbound({
          routerAppId: 'cli_router', chatId: 'oc_global_hub', chatType: 'group',
          messageId: 'om_diff_msg_b', text: '不同消息B', senderOpenId: 'ou_owner', senderIsOwner: true,
          isSlashCommand: false,
          resolveAttachments: async () => ({
            count: 0, block: refusalBlock, onClaimed: async () => { notified.push('om_diff_msg_b'); },
          }),
        });
        expect(notified).toEqual(['om_conv_dup', 'om_pt_dup', 'om_conv_recover', 'om_diff_msg_a', 'om_diff_msg_b']);
      } finally {
        hRestart.service.close();
      }
    } finally {
      h.service.close();
    }
  });

  it('话题群 per_chat：route 记录 originRootMessageId，relay 与自动同步均回复到原发起话题且保留引用直通锚点', async () => {
    const h = setupHarness({
      enabled: true,
      routerSessionMode: 'per_chat',
      includeDm: true,
      globalChatIds: ['oc_topic_hub'],
      maxInlineTickets: 12,
      maxHandbacksPerMessage: 2,
      stickySingleActiveWindowMs: 0,
    });
    h.setChatMode('oc_topic_hub', 'topic');
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '话题群子任务', brief: '在同话题群拉起子任务并回传原话题' },
        {
          sessionId: 'sess_router_topic',
          larkAppId: 'cli_router',
          chatId: 'oc_topic_hub',
          chatType: 'group',
          scope: 'thread',
          rootMessageId: 'om_origin_topic_root',
          ownerOpenId: 'ou_owner',
          callerOpenId: 'ou_owner',
        },
      );
      const ticket = routed.ticket as { ticketId: string; originChatId: string; originRootMessageId?: string; workerChatId?: string; workerThreadRoot?: string };
      expect(ticket.originChatId).toBe('oc_topic_hub');
      expect(ticket.originRootMessageId).toBe('om_origin_topic_root');
      expect(ticket.workerChatId).toBe('oc_topic_hub');
      expect(ticket.workerThreadRoot).toBeTruthy();
      expect(ticket.workerThreadRoot).not.toBe('om_origin_topic_root');

      const sentCardsBefore = h.sentCards.length;
      const workerTurnId = h.localWorkerTurns.at(-1)!.turnId;

      // 1) 显式 relay（in_progress / completed）均回复到原发起话题，不发群顶层卡片
      const relayedProgress = await h.service.handleCli(
        { action: 'relay', ticketId: ticket.ticketId, status: 'in_progress', message: '正在排查中' },
        {
          sessionId: 'sess_worker_topic',
          larkAppId: 'cli_router',
          chatId: 'oc_topic_hub',
          chatType: 'group',
          scope: 'thread',
          rootMessageId: ticket.workerThreadRoot,
          turnId: workerTurnId,
        },
      );
      expect(h.sentCards).toHaveLength(sentCardsBefore);
      const originProgressCard = h.repliedCards.find(c => c.messageId === relayedProgress.globalMessageId);
      expect(originProgressCard).toBeDefined();
      expect(originProgressCard!.targetMessageId).toBe('om_origin_topic_root');
      expect(originProgressCard!.replyInThread).toBe(true);
      expect(originProgressCard!.cardJson).toContain('正在排查中');
      // 子话题内也同步展示镜像卡（因为与原发起话题不是同一话题）
      const mirrorCard = h.repliedCards.find(c => c.messageId === relayedProgress.mirrorMessageId);
      expect(mirrorCard).toBeDefined();
      expect(mirrorCard!.targetMessageId).toBe(ticket.workerThreadRoot);
      expect(mirrorCard!.replyInThread).toBe(true);

      // 2) 引用该原话题内回传卡片仍走 anchor_msg 零成本直通
      const pt = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_topic_hub',
        chatType: 'group',
        routingScope: 'thread',
        messageId: 'om_user_followup_quote',
        parentId: String(relayedProgress.globalMessageId),
        rootId: 'om_origin_topic_root',
        text: '顺便把单测也补上',
        senderOpenId: 'ou_owner',
        senderIsOwner: true,
        isSlashCommand: false,
      });
      expect(pt.handled && pt.outcome === 'passthrough_delivered').toBe(true);
      expect(h.localWorkerTurns.at(-1)!.threadRootId).toBe(ticket.workerThreadRoot);

      // 3) completed relay 同样回传到原发起话题
      const secondTurnId = h.localWorkerTurns.at(-1)!.turnId;
      const relayedDone = await h.service.handleCli(
        { action: 'relay', ticketId: ticket.ticketId, status: 'completed', message: '已修复并补齐单测' },
        {
          sessionId: 'sess_worker_topic',
          larkAppId: 'cli_router',
          chatId: 'oc_topic_hub',
          chatType: 'group',
          scope: 'thread',
          rootMessageId: ticket.workerThreadRoot,
          turnId: secondTurnId,
        },
      );
      expect(h.sentCards).toHaveLength(sentCardsBefore);
      const originDoneCard = h.repliedCards.find(c => c.messageId === relayedDone.globalMessageId);
      expect(originDoneCard).toBeDefined();
      expect(originDoneCard!.targetMessageId).toBe('om_origin_topic_root');
      expect(originDoneCard!.replyInThread).toBe(true);
      expect(originDoneCard!.cardJson).toContain('已修复并补齐单测');

      // 4) 追问并由宿主 onWorkerTurnSettled 自动同步，也回复到原发起话题且不发顶层卡
      h.setNow(100_000);
      const pt2 = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_topic_hub',
        chatType: 'group',
        routingScope: 'thread',
        messageId: 'om_user_followup_2',
        parentId: String(relayedDone.globalMessageId),
        rootId: 'om_origin_topic_root',
        text: '再确认一下边界条件',
        senderOpenId: 'ou_owner',
        senderIsOwner: true,
        isSlashCommand: false,
      });
      expect(pt2.handled && pt2.outcome === 'passthrough_delivered').toBe(true);
      const autoTurnId = h.localWorkerTurns.at(-1)!.turnId;
      const repliedBeforeAuto = h.repliedCards.length;
      const autoRes = await h.service.onWorkerTurnSettled({
        sessionId: 'sess_worker_topic',
        chatId: 'oc_topic_hub',
        rootMessageId: ticket.workerThreadRoot,
        turnId: autoTurnId,
        outcome: 'delivered',
        finalText: '边界条件全部通过',
      });
      expect(autoRes.relayed).toBe(true);
      expect(h.sentCards).toHaveLength(sentCardsBefore);
      expect(h.repliedCards).toHaveLength(repliedBeforeAuto + 1);
      expect(h.repliedCards.at(-1)!.targetMessageId).toBe('om_origin_topic_root');
      expect(h.repliedCards.at(-1)!.replyInThread).toBe(true);
      expect(h.repliedCards.at(-1)!.cardJson).toContain('边界条件全部通过');
    } finally {
      h.service.close();
    }
  });

  it('话题群跨承载群 route --new / --ticket 回执卡与 relay 均回复原话题，切换发起话题时更新落点', async () => {
    const h = setupHarness({
      enabled: true,
      routerSessionMode: 'per_chat',
      includeDm: true,
      globalChatIds: ['oc_topic_hub'],
      defaultWorkerChatId: 'oc_worker_pool',
      maxInlineTickets: 12,
      maxHandbacksPerMessage: 2,
      stickySingleActiveWindowMs: 0,
    });
    h.setChatMode('oc_topic_hub', 'topic');
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '跨群话题任务', brief: '从话题 A 发起' },
        {
          sessionId: 'sess_router_a',
          larkAppId: 'cli_router',
          chatId: 'oc_topic_hub',
          chatType: 'group',
          scope: 'thread',
          rootMessageId: 'om_topic_a',
          ownerOpenId: 'ou_owner',
          callerOpenId: 'ou_owner',
        },
      );
      const ticket = routed.ticket as { ticketId: string; originRootMessageId?: string; workerThreadRoot?: string };
      expect(ticket.originRootMessageId).toBe('om_topic_a');
      expect(h.sentCards.filter(x => x.chatId !== 'oc_worker_pool')).toHaveLength(0);
      expect(h.repliedCards.at(-1)!.targetMessageId).toBe('om_topic_a');
      expect(h.repliedCards.at(-1)!.replyInThread).toBe(true);

      // 从同话题群的话题 B 续接该工单：回执与后续 relay 落到话题 B
      const continued = await h.service.handleCli(
        { action: 'route', ticketId: ticket.ticketId, message: '从话题 B 追问' },
        {
          sessionId: 'sess_router_b',
          larkAppId: 'cli_router',
          chatId: 'oc_topic_hub',
          chatType: 'group',
          scope: 'thread',
          rootMessageId: 'om_topic_b',
          ownerOpenId: 'ou_owner',
          callerOpenId: 'ou_owner',
        },
      );
      expect((continued.ticket as { originRootMessageId?: string }).originRootMessageId).toBe('om_topic_b');
      expect(h.sentCards.filter(x => x.chatId !== 'oc_worker_pool')).toHaveLength(0);
      expect(h.repliedCards.at(-1)!.targetMessageId).toBe('om_topic_b');

      const relayed = await h.service.handleCli(
        { action: 'relay', ticketId: ticket.ticketId, status: 'blocked', message: '需要你确认一下方案' },
        {
          sessionId: 'sess_worker_pool',
          larkAppId: 'cli_router',
          chatId: 'oc_worker_pool',
          chatType: 'group',
          scope: 'thread',
          rootMessageId: ticket.workerThreadRoot,
          turnId: h.localWorkerTurns.at(-1)!.turnId,
        },
      );
      expect(h.sentCards.filter(x => x.chatId !== 'oc_worker_pool')).toHaveLength(0);
      const originCard = h.repliedCards.find(c => c.messageId === relayed.globalMessageId);
      expect(originCard?.targetMessageId).toBe('om_topic_b');
      expect(originCard?.replyInThread).toBe(true);
    } finally {
      h.service.close();
    }
  });

  it('unified 跨群汇聚：话题群入站记录 lastOriginRootMessageId 并回传原话题；普通群/私聊/旧工单保持顶层发送无回归', async () => {
    const h = setupHarness({
      enabled: true,
      routerSessionMode: 'unified',
      routerHomeChatId: 'oc_dm_home',
      includeDm: true,
      globalChatIds: ['oc_topic_hub', 'oc_regular_group'],
      defaultWorkerChatId: 'oc_worker_pool',
      maxInlineTickets: 12,
      maxHandbacksPerMessage: 2,
      stickySingleActiveWindowMs: 0,
    });
    h.setChatMode('oc_topic_hub', 'topic');
    h.setChatMode('oc_regular_group', 'group');
    try {
      // 1) 话题群消息汇聚到 unified home，随后 route --new & relay 回复到原话题
      const convTopic = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_topic_hub',
        chatType: 'group',
        routingScope: 'thread',
        messageId: 'om_topic_msg_1',
        rootId: 'om_topic_conv_root',
        text: '帮我查一下话题群汇聚任务',
        senderOpenId: 'ou_owner',
        senderIsOwner: true,
        isSlashCommand: false,
      });
      expect(convTopic.handled && convTopic.outcome === 'router_converged').toBe(true);

      const routedTopic = await h.service.handleCli(
        { action: 'route', isNew: true, title: '汇聚话题任务', brief: '从统一入口派发' },
        { sessionId: 'sess_home', larkAppId: 'cli_router', chatId: 'oc_dm_home', chatType: 'p2p', scope: 'chat', ownerOpenId: 'ou_owner', callerOpenId: 'ou_owner' },
      );
      const tTopic = routedTopic.ticket as { ticketId: string; originChatId: string; originRootMessageId?: string; workerThreadRoot?: string };
      expect(tTopic.originChatId).toBe('oc_topic_hub');
      expect(tTopic.originRootMessageId).toBe('om_topic_conv_root');
      expect(h.sentCards.filter(x => x.chatId !== 'oc_worker_pool')).toHaveLength(0);
      expect(h.repliedCards.at(-1)!.targetMessageId).toBe('om_topic_conv_root');

      const relayTopic = await h.service.handleCli(
        { action: 'relay', ticketId: tTopic.ticketId, status: 'completed', message: '话题群汇聚结论' },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: tTopic.workerThreadRoot, turnId: h.localWorkerTurns.at(-1)!.turnId },
      );
      expect(h.sentCards.filter(x => x.chatId !== 'oc_worker_pool')).toHaveLength(0);
      expect(h.repliedCards.find(c => c.messageId === relayTopic.globalMessageId)?.targetMessageId).toBe('om_topic_conv_root');

      // 2) 普通群引用链（带 rootId 但 chatMode === 'group' 且 routingScope === 'chat'）不记录 originRootMessageId，保持顶层发送
      const convRegular = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_regular_group',
        chatType: 'group',
        routingScope: 'chat',
        messageId: 'om_reg_msg_1',
        rootId: 'om_reg_quote_root',
        text: '普通群任务',
        senderOpenId: 'ou_owner',
        senderIsOwner: true,
        isSlashCommand: false,
      });
      expect(convRegular.handled && convRegular.outcome === 'router_converged').toBe(true);

      const routedReg = await h.service.handleCli(
        { action: 'route', isNew: true, title: '普通群任务', brief: '不应回复成线程' },
        { sessionId: 'sess_home', larkAppId: 'cli_router', chatId: 'oc_dm_home', chatType: 'p2p', scope: 'chat', ownerOpenId: 'ou_owner', callerOpenId: 'ou_owner' },
      );
      const tReg = routedReg.ticket as { ticketId: string; originChatId: string; originRootMessageId?: string; workerThreadRoot?: string };
      expect(tReg.originChatId).toBe('oc_regular_group');
      expect(tReg.originRootMessageId).toBeUndefined();
      const regOriginCards = h.sentCards.filter(x => x.chatId !== 'oc_worker_pool');
      expect(regOriginCards).toHaveLength(1);
      expect(regOriginCards[0]!.chatId).toBe('oc_regular_group');

      await h.service.handleCli(
        { action: 'relay', ticketId: tReg.ticketId, status: 'completed', message: '普通群结论' },
        { sessionId: 'sess_w_2', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: tReg.workerThreadRoot, turnId: h.localWorkerTurns.at(-1)!.turnId },
      );
      const regOriginCardsAfterRelay = h.sentCards.filter(x => x.chatId !== 'oc_worker_pool');
      expect(regOriginCardsAfterRelay).toHaveLength(2);
      expect(regOriginCardsAfterRelay[1]!.chatId).toBe('oc_regular_group');

      // 3) 无 originRootMessageId 的旧工单（直接落库模拟历史数据）relay 保持原顶层发送
      const raw = h.rawStore();
      let legacyTicketId: string;
      try {
        const legacy = raw.createTicket({
          routerAppId: 'cli_router',
          title: '历史老工单',
          originChatId: 'oc_topic_hub',
          workerAppId: 'cli_router',
          workerChatId: 'oc_worker_pool',
          workerThreadRoot: 'om_legacy_worker_root',
          now: 20_000,
        });
        legacyTicketId = legacy.ticketId;
      } finally {
        raw.close();
      }
      await h.service.handleCli(
        { action: 'relay', ticketId: legacyTicketId, status: 'completed', message: '老工单顶层回传' },
        { sessionId: 'sess_w_legacy', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: 'om_legacy_worker_root' },
      );
      const allOriginCards = h.sentCards.filter(x => x.chatId !== 'oc_worker_pool');
      expect(allOriginCards).toHaveLength(3);
      expect(allOriginCards[2]!.chatId).toBe('oc_topic_hub');
    } finally {
      h.service.close();
    }
  });
});

describe('SuperAgent 原话题锚点边界（评审补充）', () => {
  it('unified 汇聚话题开场消息（无 root_id）时用 messageId 记录原话题根', async () => {
    const h = setupHarness({
      enabled: true,
      routerSessionMode: 'unified',
      routerHomeChatId: 'oc_dm_home',
      includeDm: true,
      globalChatIds: ['oc_topic_hub'],
      defaultWorkerChatId: 'oc_worker_pool',
    });
    h.setChatMode('oc_topic_hub', 'topic');
    try {
      const conv = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_topic_hub',
        chatType: 'group',
        routingScope: 'thread',
        messageId: 'om_topic_root',
        text: '话题首条消息',
        senderOpenId: 'ou_owner',
        senderIsOwner: true,
        isSlashCommand: false,
      });
      expect(conv.handled && conv.outcome).toBe('router_converged');

      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '首条消息任务', brief: '测试' },
        {
          sessionId: 'sess_home',
          larkAppId: 'cli_router',
          chatId: 'oc_dm_home',
          chatType: 'p2p',
          scope: 'chat',
          ownerOpenId: 'ou_owner',
          callerOpenId: 'ou_owner',
        },
      );
      const ticket = routed.ticket as { originRootMessageId?: string };
      expect(ticket.originRootMessageId).toBe('om_topic_root');
    } finally {
      h.service.close();
    }
  });

  it('显式 --origin-chat 与工单同源但没有新话题锚点时保留原锚点', async () => {
    const h = setupHarness({
      enabled: true,
      routerSessionMode: 'unified',
      routerHomeChatId: 'oc_dm_home',
      includeDm: true,
      globalChatIds: ['oc_topic_hub'],
      defaultWorkerChatId: 'oc_worker_pool',
    });
    h.setChatMode('oc_topic_hub', 'topic');
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '同源续单', brief: '初始任务' },
        {
          sessionId: 'sess_topic',
          larkAppId: 'cli_router',
          chatId: 'oc_topic_hub',
          chatType: 'group',
          scope: 'thread',
          rootMessageId: 'om_topic_root',
          ownerOpenId: 'ou_owner',
          callerOpenId: 'ou_owner',
        },
      );
      const ticketId = String((routed.ticket as { ticketId: string }).ticketId);

      const continued = await h.service.handleCli(
        { action: 'route', ticketId, message: '继续追问', originChatId: 'oc_topic_hub' },
        {
          sessionId: 'sess_home',
          larkAppId: 'cli_router',
          chatId: 'oc_dm_home',
          chatType: 'p2p',
          scope: 'chat',
          ownerOpenId: 'ou_owner',
          callerOpenId: 'ou_owner',
        },
      );
      expect((continued.ticket as { originRootMessageId?: string }).originRootMessageId).toBe('om_topic_root');

      const relayed = await h.service.handleCli(
        { action: 'relay', ticketId, status: 'completed', message: '已完成' },
        {
          sessionId: 'sess_worker',
          larkAppId: 'cli_router',
          chatId: 'oc_worker_pool',
          scope: 'thread',
          rootMessageId: String(routed.threadRoot),
          turnId: h.localWorkerTurns.at(-1)!.turnId,
        },
      );
      const originCard = h.repliedCards.find(card => card.messageId === relayed.globalMessageId);
      expect(originCard?.targetMessageId).toBe('om_topic_root');
      expect(h.sentCards.filter(x => x.chatId !== 'oc_worker_pool')).toHaveLength(0);
    } finally {
      h.service.close();
    }
  });

  it('原话题回复失败时回退群顶层发送，不丢失 relay 卡片', async () => {
    const h = setupHarness({
      enabled: true,
      routerSessionMode: 'per_chat',
      includeDm: true,
      globalChatIds: ['oc_topic_hub'],
      defaultWorkerChatId: 'oc_worker_pool',
    });
    h.setChatMode('oc_topic_hub', 'topic');
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '回退测试', brief: '初始任务' },
        {
          sessionId: 'sess_topic',
          larkAppId: 'cli_router',
          chatId: 'oc_topic_hub',
          chatType: 'group',
          scope: 'thread',
          rootMessageId: 'om_topic_root',
          ownerOpenId: 'ou_owner',
          callerOpenId: 'ou_owner',
        },
      );
      const ticketId = String((routed.ticket as { ticketId: string }).ticketId);
      h.failRepliesTo('om_topic_root');

      const relayed = await h.service.handleCli(
        { action: 'relay', ticketId, status: 'completed', message: '结论' },
        {
          sessionId: 'sess_worker',
          larkAppId: 'cli_router',
          chatId: 'oc_worker_pool',
          scope: 'thread',
          rootMessageId: String(routed.threadRoot),
          turnId: h.localWorkerTurns.at(-1)!.turnId,
        },
      );

      expect(relayed.globalMessageId).toBe(h.sentCards.at(-1)!.messageId);
      const originFallbackCards = h.sentCards.filter(x => x.chatId !== 'oc_worker_pool');
      expect(originFallbackCards).toHaveLength(1);
      expect(originFallbackCards[0]!.chatId).toBe('oc_topic_hub');
    } finally {
      h.service.close();
    }
  });

  it('unified 续单与新建单都绑定当前汇聚回合，不被并发话题覆盖全局 root', async () => {
    const h = setupHarness({
      enabled: true,
      routerSessionMode: 'unified',
      routerHomeChatId: 'oc_dm_home',
      includeDm: true,
      globalChatIds: ['oc_topic_hub'],
      defaultWorkerChatId: 'oc_worker_pool',
    });
    h.setChatMode('oc_topic_hub', 'topic');
    try {
      await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_topic_hub',
        chatType: 'group',
        routingScope: 'thread',
        messageId: 'om_topic_a_msg',
        rootId: 'om_topic_a',
        text: '话题 A 的任务',
        senderOpenId: 'ou_owner',
        senderIsOwner: true,
        isSlashCommand: false,
      });
      await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_topic_hub',
        chatType: 'group',
        routingScope: 'thread',
        messageId: 'om_topic_b_msg',
        rootId: 'om_topic_b',
        text: '话题 B 的新消息',
        senderOpenId: 'ou_owner',
        senderIsOwner: true,
        isSlashCommand: false,
      });

      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '话题 A 工单', brief: '初始任务' },
        {
          sessionId: 'sess_home',
          larkAppId: 'cli_router',
          chatId: 'oc_dm_home',
          chatType: 'p2p',
          scope: 'chat',
          ownerOpenId: 'ou_owner',
          callerOpenId: 'ou_owner',
          turnId: 'sa-converge:om_topic_a_msg',
        },
      );
      const ticket = routed.ticket as { ticketId: string; originRootMessageId?: string };
      expect(ticket.originRootMessageId).toBe('om_topic_a');
      const ticketId = ticket.ticketId;

      const continued = await h.service.handleCli(
        { action: 'route', ticketId, message: '继续处理话题 A' },
        {
          sessionId: 'sess_home',
          larkAppId: 'cli_router',
          chatId: 'oc_dm_home',
          chatType: 'p2p',
          scope: 'chat',
          ownerOpenId: 'ou_owner',
          callerOpenId: 'ou_owner',
          turnId: 'sa-converge:om_topic_a_msg',
        },
      );
      expect((continued.ticket as { originRootMessageId?: string }).originRootMessageId).toBe('om_topic_a');

      const relayed = await h.service.handleCli(
        { action: 'relay', ticketId, status: 'completed', message: '回到话题 A' },
        {
          sessionId: 'sess_worker',
          larkAppId: 'cli_router',
          chatId: 'oc_worker_pool',
          scope: 'thread',
          rootMessageId: String(routed.threadRoot),
          turnId: h.localWorkerTurns.at(-1)!.turnId,
        },
      );
      const originCard = h.repliedCards.find(card => card.messageId === relayed.globalMessageId);
      expect(originCard?.targetMessageId).toBe('om_topic_a');
    } finally {
      h.service.close();
    }
  });

  it('Worker 线程内续单不会把 Worker 自身话题误记为原发起话题', async () => {
    const h = setupHarness({
      enabled: true,
      routerSessionMode: 'per_chat',
      includeDm: true,
      globalChatIds: ['oc_topic_hub'],
      defaultWorkerChatId: 'oc_topic_hub',
    });
    h.setChatMode('oc_topic_hub', 'topic');
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '同群子任务', brief: '初始任务' },
        {
          sessionId: 'sess_router',
          larkAppId: 'cli_router',
          chatId: 'oc_topic_hub',
          chatType: 'group',
          scope: 'thread',
          rootMessageId: 'om_origin_a',
          ownerOpenId: 'ou_owner',
          callerOpenId: 'ou_owner',
        },
      );
      const ticketId = String((routed.ticket as { ticketId: string }).ticketId);
      const workerRoot = String(routed.threadRoot);

      const continued = await h.service.handleCli(
        { action: 'route', ticketId, message: 'Worker 内误调 route' },
        {
          sessionId: 'sess_worker',
          larkAppId: 'cli_router',
          chatId: 'oc_topic_hub',
          chatType: 'group',
          scope: 'thread',
          rootMessageId: workerRoot,
          ownerOpenId: 'ou_owner',
          callerOpenId: 'ou_owner',
        },
      );
      expect((continued.ticket as { originRootMessageId?: string }).originRootMessageId).toBe('om_origin_a');
    } finally {
      h.service.close();
    }
  });
});

describe('PR6754 independent adversarial probes', () => {
  const unifiedConfig: SuperAgentConfig = {
    enabled: true,
    routerSessionMode: 'unified',
    routerHomeChatId: 'oc_dm_home',
    includeDm: true,
    globalChatIds: ['oc_topic_hub', 'oc_regular_group'],
    defaultWorkerChatId: 'oc_worker_pool',
  };
  const homeCaller = (turnId?: string) => ({
    sessionId: 'sess_home', larkAppId: 'cli_router', chatId: 'oc_dm_home', chatType: 'p2p' as const,
    scope: 'chat' as const, ownerOpenId: 'ou_owner', callerOpenId: 'ou_owner', turnId,
  });
  const converge = async (h: ReturnType<typeof setupHarness>, input: {
    chatId: string; messageId: string; rootId?: string; routingScope: 'chat' | 'thread';
  }) => {
    const result = await h.service.tryHandleInbound({
      routerAppId: 'cli_router', chatId: input.chatId, chatType: 'group', routingScope: input.routingScope,
      messageId: input.messageId, rootId: input.rootId, text: '任务', senderOpenId: 'ou_owner',
      senderIsOwner: true, isSlashCommand: false,
    });
    expect(result.handled && result.outcome).toBe('router_converged');
  };

  it('普通群引用在当前汇聚回合中仍保持顶层回传', async () => {
    const h = setupHarness(unifiedConfig);
    h.setChatMode('oc_regular_group', 'group');
    try {
      await converge(h, { chatId: 'oc_regular_group', messageId: 'om_regular_source', rootId: 'om_regular_quote', routingScope: 'chat' });
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '普通群任务', brief: '保持顶层' },
        homeCaller('sa-converge:om_regular_source'),
      );
      expect((routed.ticket as { originRootMessageId?: string }).originRootMessageId).toBeUndefined();
    } finally { h.service.close(); }
  });

  it('显式同群 --origin-chat 的话题 B 续单更新到当前汇聚话题', async () => {
    const h = setupHarness(unifiedConfig);
    h.setChatMode('oc_topic_hub', 'topic');
    try {
      await converge(h, { chatId: 'oc_topic_hub', messageId: 'om_source_a', rootId: 'om_topic_a', routingScope: 'thread' });
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '话题任务', brief: 'A', originChatId: 'oc_topic_hub' },
        homeCaller('sa-converge:om_source_a'),
      );
      const ticketId = String((routed.ticket as { ticketId: string }).ticketId);
      await converge(h, { chatId: 'oc_topic_hub', messageId: 'om_source_b', rootId: 'om_topic_b', routingScope: 'thread' });
      const continued = await h.service.handleCli(
        { action: 'route', ticketId, message: '从 B 继续', originChatId: 'oc_topic_hub' },
        homeCaller('sa-converge:om_source_b'),
      );
      expect((continued.ticket as { originRootMessageId?: string }).originRootMessageId).toBe('om_topic_b');
    } finally { h.service.close(); }
  });

  it('切到 per_chat 后不再继承 unified 的旧话题锚点', async () => {
    const h = setupHarness(unifiedConfig);
    h.setChatMode('oc_topic_hub', 'topic');
    try {
      await converge(h, { chatId: 'oc_topic_hub', messageId: 'om_old_source', rootId: 'om_old_topic', routingScope: 'thread' });
      h.setConfig({ ...unifiedConfig, routerSessionMode: 'per_chat' });
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '模式切换后的任务', brief: '不应继承旧锚点', originChatId: 'oc_topic_hub' },
        homeCaller(),
      );
      expect((routed.ticket as { originRootMessageId?: string }).originRootMessageId).toBeUndefined();
    } finally { h.service.close(); }
  });

  it('普通群 thread 会话的引用根不会被当成话题群锚点', async () => {
    const h = setupHarness({ ...unifiedConfig, routerSessionMode: 'per_chat', routerHomeChatId: undefined });
    h.setChatMode('oc_regular_group', 'group');
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '普通群引用', brief: '保持顶层' },
        {
          sessionId: 'sess_legacy', larkAppId: 'cli_router', chatId: 'oc_regular_group', chatType: 'group',
          scope: 'thread', rootMessageId: 'om_regular_quote', ownerOpenId: 'ou_owner', callerOpenId: 'ou_owner',
        },
      );
      expect((routed.ticket as { originRootMessageId?: string }).originRootMessageId).toBeUndefined();
    } finally { h.service.close(); }
  });

  it('Worker 从自己的话题新建独立子任务时保留该来源话题', async () => {
    const h = setupHarness({
      ...unifiedConfig, routerSessionMode: 'per_chat', routerHomeChatId: undefined,
      globalChatIds: ['oc_topic_hub'], defaultWorkerChatId: 'oc_topic_hub',
    });
    h.setChatMode('oc_topic_hub', 'topic');
    try {
      const parent = await h.service.handleCli(
        { action: 'route', isNew: true, title: '父任务', brief: '父任务' },
        {
          sessionId: 'sess_router', larkAppId: 'cli_router', chatId: 'oc_topic_hub', chatType: 'group',
          scope: 'thread', rootMessageId: 'om_origin', ownerOpenId: 'ou_owner', callerOpenId: 'ou_owner',
        },
      );
      const workerRoot = String(parent.threadRoot);
      const child = await h.service.handleCli(
        { action: 'route', isNew: true, title: '独立子任务', brief: '子任务' },
        {
          sessionId: 'sess_parent_worker', larkAppId: 'cli_router', chatId: 'oc_topic_hub', chatType: 'group',
          scope: 'thread', rootMessageId: workerRoot, ownerOpenId: 'ou_owner', callerOpenId: 'ou_owner',
        },
      );
      expect((child.ticket as { originRootMessageId?: string }).originRootMessageId).toBe(workerRoot);
    } finally { h.service.close(); }
  });

  it('第二轮探针：当前回合无已确认根时不得继承后续话题 B 的根', async () => {
    const h = setupHarness(unifiedConfig);
    h.setChatMode('oc_topic_hub', 'unknown');
    try {
      await converge(h, { chatId: 'oc_topic_hub', messageId: 'om_unconfirmed_a', routingScope: 'thread' });
      h.setChatMode('oc_topic_hub', 'topic');
      await converge(h, { chatId: 'oc_topic_hub', messageId: 'om_confirmed_b', rootId: 'om_topic_b', routingScope: 'thread' });
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: 'A 的任务', brief: 'A 无确认根', originChatId: 'oc_topic_hub' },
        homeCaller('sa-converge:om_unconfirmed_a'),
      );
      expect((routed.ticket as { originRootMessageId?: string }).originRootMessageId).toBeUndefined();
    } finally { h.service.close(); }
  });

  it('第二轮探针：failed converge 在确认 topic 后重领会刷新事件话题根', async () => {
    const h = setupHarness(unifiedConfig);
    h.setChatMode('oc_topic_hub', 'unknown');
    const input = {
      routerAppId: 'cli_router', chatId: 'oc_topic_hub', chatType: 'group' as const,
      routingScope: 'thread' as const, messageId: 'om_retry_topic', rootId: 'om_topic_retry',
      text: '任务', senderOpenId: 'ou_owner', senderIsOwner: true, isSlashCommand: false,
    };
    try {
      h.failNextLocalRouterOnce();
      const first = await h.service.tryHandleInbound(input);
      expect(first.handled && first.outcome).toBe('router_converge_failed');
      h.setChatMode('oc_topic_hub', 'topic');
      const retried = await h.service.tryHandleInbound(input);
      expect(retried.handled && retried.outcome).toBe('router_converged');
      const store = h.rawStore();
      try {
        expect(store.getRoutingEvent('cli_router', 'om_retry_topic')?.originRootMessageId).toBe('om_topic_retry');
      } finally { store.close(); }
    } finally { h.service.close(); }
  });

  it('第三轮探针：同话题群 route --new 在原话题 A 内发回执并登记锚点', async () => {
    const h = setupHarness({
      ...unifiedConfig, routerSessionMode: 'per_chat', routerHomeChatId: undefined,
      globalChatIds: ['oc_topic_hub'], defaultWorkerChatId: 'oc_topic_hub',
    });
    h.setChatMode('oc_topic_hub', 'topic');
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '同群新任务', brief: 'A 发起，B 执行' },
        {
          sessionId: 'sess_router_a', larkAppId: 'cli_router', chatId: 'oc_topic_hub', chatType: 'group',
          scope: 'thread', rootMessageId: 'om_origin_a', ownerOpenId: 'ou_owner', callerOpenId: 'ou_owner',
        },
      );
      const receipt = h.repliedCards.find(card => card.targetMessageId === 'om_origin_a');
      expect({ receiptMessageId: routed.receiptMessageId, originReplied: Boolean(receipt) }).toEqual({
        receiptMessageId: expect.any(String), originReplied: true,
      });
      expect(routed.receiptMessageId).not.toBe(String(routed.threadRoot));
      const store = h.rawStore();
      try {
        const ticketId = String((routed.ticket as { ticketId: string }).ticketId);
        const anchors = store.listSubscriptionsForTicket('cli_router', ticketId)
          .filter(sub => sub.kind === 'anchor_msg' && sub.chatId === 'oc_topic_hub');
        expect(anchors.some(sub => sub.refId === routed.receiptMessageId)).toBe(true);
      } finally { store.close(); }
    } finally { h.service.close(); }
  });

  it('第三轮探针：同话题群 adopt 话题 B 也在原话题 A 内发回执', async () => {
    const h = setupHarness({
      ...unifiedConfig, routerSessionMode: 'per_chat', routerHomeChatId: undefined,
      globalChatIds: ['oc_topic_hub'], defaultWorkerChatId: 'oc_topic_hub',
    });
    h.setChatMode('oc_topic_hub', 'topic');
    h.setPeerSessions([{
      sessionId: 'sess_worker_b', larkAppId: 'cli_router', botName: 'Worker', chatId: 'oc_topic_hub',
      chatType: 'group', scope: 'thread', rootMessageId: 'om_worker_b', title: 'B 工作会话', status: 'active',
    }]);
    try {
      const adopted = await h.service.handleCli(
        { action: 'route', adoptSessionId: 'sess_worker_b', brief: '从 A 认领 B' },
        {
          sessionId: 'sess_router_a', larkAppId: 'cli_router', chatId: 'oc_topic_hub', chatType: 'group',
          scope: 'thread', rootMessageId: 'om_origin_a', ownerOpenId: 'ou_owner', callerOpenId: 'ou_owner',
        },
      );
      const receipt = h.repliedCards.find(card => card.targetMessageId === 'om_origin_a');
      expect({ receiptMessageId: adopted.receiptMessageId, originReplied: Boolean(receipt) }).toEqual({
        receiptMessageId: expect.any(String), originReplied: true,
      });
      const store = h.rawStore();
      try {
        const ticketId = String((adopted.ticket as { ticketId: string }).ticketId);
        const anchors = store.listSubscriptionsForTicket('cli_router', ticketId)
          .filter(sub => sub.kind === 'anchor_msg' && sub.chatId === 'oc_topic_hub');
        expect(anchors.some(sub => sub.refId === adopted.receiptMessageId)).toBe(true);
      } finally { store.close(); }
    } finally { h.service.close(); }
  });
});

describe('SuperAgent 子话题文本根、种子卡片与追投留痕卡片', () => {
  it('文本根保留原生话题标题，2.0 种子卡作为话题内回复展示 Markdown 与可读来源链接', async () => {
    const h = setupHarness();
    h.setChatName('oc_global_hub', '研发协同主群');
    try {
      const routed = await h.service.handleCli(
        {
          action: 'route',
          isNew: true,
          title: '排查构建缓存命中率下降',
          brief: '**目标**：核对最近 3 次构建日志\n- 检查 `cache_key` 变化\n- 对比耗时',
        },
        {
          sessionId: 'sess_router',
          larkAppId: 'cli_router',
          chatId: 'oc_global_hub',
          chatType: 'group',
          ownerOpenId: 'ou_owner',
        },
      );
      expect(routed.threadRoot).toMatch(/^om_sent_/);
      const rootText = h.sentTexts.find(t => t.messageId === routed.threadRoot);
      expect(rootText?.text.split('\n')[0]).toBe('🧵 【T-1】[Super-Agent 子任务] 排查构建缓存命中率下降');
      expect(h.sentCards.some(c => c.chatId === 'oc_worker_pool' && c.cardJson.includes('Super-Agent 子任务'))).toBe(false);
      const seedCardEntry = h.repliedCards.find(c =>
        c.targetMessageId === routed.threadRoot && c.cardJson.includes('Super-Agent 子任务'));
      expect(seedCardEntry).toBeDefined();
      expect(seedCardEntry?.replyInThread).toBe(true);
      const card = JSON.parse(seedCardEntry!.cardJson) as {
        schema: string;
        header: { title: { content: string }; template: string };
        body: { elements: Array<{ tag: string; content?: string }> };
      };
      expect(card.schema).toBe('2.0');
      expect(card.header.template).toBe('blue');
      expect(card.header.title.content).toBe('🧵 T-1 · 排查构建缓存命中率下降');
      expect(card.body.elements[0]?.tag).toBe('markdown');
      expect(card.body.elements[0]?.content).toContain('**目标**');
      expect(card.body.elements[0]?.content).toContain('`cache_key`');
      const footer = card.body.elements.at(-1);
      expect(footer?.content).toContain('[🔗 研发协同主群](https://applink.feishu.cn/client/chat/open?openChatId=oc_global_hub)');
      expect(footer?.content).not.toContain('来源入口：oc_global_hub');
      expect(card.body.elements.some(el => el.tag === 'collapsible_panel')).toBe(false);
    } finally {
      h.service.close();
    }
  });

  it('来源群名查询失败或缺失时自动降级为「打开来源会话」链接，不阻断建单也不裸露群 ID', async () => {
    const h = setupHarness();
    h.failChatNameLookup('oc_global_hub');
    try {
      await h.service.handleCli(
        { action: 'route', isNew: true, title: '群名查询容错', brief: '简短任务说明' },
        { sessionId: 'sess_router', larkAppId: 'cli_router', chatId: 'oc_global_hub', chatType: 'group', ownerOpenId: 'ou_owner' },
      );
      const seedCardEntry = h.repliedCards.find(c => c.cardJson.includes('Super-Agent 子任务'));
      const card = JSON.parse(seedCardEntry!.cardJson) as {
        body: { elements: Array<{ tag: string; content?: string }> };
      };
      const footer = card.body.elements.at(-1);
      expect(footer?.content).toContain('[🔗 打开来源会话](https://applink.feishu.cn/client/chat/open?openChatId=oc_global_hub)');
      expect(footer?.content).not.toContain('来源入口：oc_global_hub');
    } finally {
      h.service.close();
    }
  });

  it('超长任务正文与超长追投正文自动折进默认收起的 collapsible_panel，并严格满足 30KB 卡片字节上限', async () => {
    const h = setupHarness();
    try {
      const longBrief = Array.from({ length: 24 }, (_, idx) => `${idx + 1}. 检查模块 M${idx + 1} 的启动耗时与错误日志`).join('\n');
      expect(longBrief.length).toBeGreaterThan(400);
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '超长任务折叠测试', brief: longBrief },
        { sessionId: 'sess_router', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', ownerOpenId: 'ou_owner' },
      );
      const seedEntry = h.repliedCards.find(c => c.targetMessageId === String(routed.threadRoot) && c.cardJson.includes('Super-Agent 子任务'))!;
      expect(turnReplyCardRequestBytes(seedEntry.cardJson, 'oc_worker_pool')).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
      const seedCard = JSON.parse(seedEntry.cardJson) as {
        body: { elements: Array<{ tag: string; expanded?: boolean; content?: string; elements?: Array<{ content?: string }> }> };
      };
      const seedPanel = seedCard.body.elements.find(el => el.tag === 'collapsible_panel');
      expect(seedPanel).toBeDefined();
      expect(seedPanel?.expanded).toBe(false);
      expect(seedPanel?.elements?.[0]?.content).toContain('检查模块 M24');

      // 追投超长正文同样折叠为轻量灰色卡片
      const longFollowup = `**补充要求**\n${'需要逐项核对回归项并输出差异表。'.repeat(35)}`;
      await h.service.handleCli(
        { action: 'route', ticketId: 'T-1', message: longFollowup },
        { sessionId: 'sess_router', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', ownerOpenId: 'ou_owner' },
      );
      const mirrorEntry = h.repliedCards.find(r => r.targetMessageId === String(routed.threadRoot) && r.cardJson.includes('Router 追投'));
      expect(mirrorEntry).toBeDefined();
      expect(turnReplyCardRequestBytes(mirrorEntry!.cardJson, 'oc_worker_pool')).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
      const mirrorCard = JSON.parse(mirrorEntry!.cardJson) as {
        header: { title: { content: string }; template: string };
        body: { elements: Array<{ tag: string; expanded?: boolean; elements?: Array<{ content?: string }> }> };
      };
      expect(mirrorCard.header.template).toBe('grey');
      expect(mirrorCard.header.title.content).toBe('↪ Router 追投 · T-1');
      const mirrorPanel = mirrorCard.body.elements.find(el => el.tag === 'collapsible_panel');
      expect(mirrorPanel).toBeDefined();
      expect(mirrorPanel?.expanded).toBe(false);
      expect(mirrorPanel?.elements?.[0]?.content).toContain('**补充要求**');
    } finally {
      h.service.close();
    }
  });

  it('来源群名含链接闭合或 at 控件（含实体编码/大小写/自闭合）时，不能替换链接或注入 mention', async () => {
    const names = [
      'x](https://evil.example/phish) <at id=ou_attacker></at>',
      '&#60;at id=all&#62; 与 &lt;AT ID=ALL/&gt;',
      '&#060;at id=all&#062; 与 &lt;&#97;t id=ou_mixed&gt;',
      '&#x3c;at id=all&#x3e; 与 &#X3C;at id=ou_hex&#X3E;',
      '<at/id=all> 与 </at>',
    ];
    for (const name of names) {
      const h = setupHarness();
      h.setChatName('oc_global_hub', name);
      try {
        await h.service.handleCli(
          { action: 'route', isNew: true, title: '群名注入转义', brief: '简短任务说明' },
          { sessionId: 'sess_router', larkAppId: 'cli_router', chatId: 'oc_global_hub', chatType: 'group', ownerOpenId: 'ou_owner' },
        );
        const seedEntry = h.repliedCards.find(c => c.cardJson.includes('Super-Agent 子任务'));
        expectNoNativeAt(seedEntry!.cardJson);
        const card = JSON.parse(seedEntry!.cardJson) as {
          body: { elements: Array<{ tag: string; content?: string }> };
        };
        const content = card.body.elements.at(-1)?.content ?? '';
        if (name.includes('evil.example')) expect(content).toContain('\\]');
        // 解析后的真实链接目标只能是来源会话 applink；恶意群名里的 URL 不得成为链接。
        const rendered = new MarkdownIt().render(content);
        const hrefs = [...rendered.matchAll(/href="([^"]+)"/g)].map(match => match[1]);
        expect(hrefs).toEqual([
          'https://applink.feishu.cn/client/chat/open?openChatId=oc_global_hub',
        ]);
      } finally {
        h.service.close();
      }
    }
  });

  it('seed 与 Fast-Path 追投正文里的 at 控件（原始与实体编码）被中和，其余 Markdown 保留', async () => {
    const h = setupHarness();
    const atBrief = [
      '请核对 <at id=all></at> 与 &lt;at id=ou_x&gt;，保留 **加粗**',
      '前导零：&#060;at id=all&#062;；混合标签名：&lt;&#97;t id=ou_mixed&gt; 与 <&#97;t id=ou_raw&gt;',
      '普通链接保持不变：[文档](https://example.test/spec?a=1&b=2)',
    ].join('\n');
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '正文提及中和', brief: atBrief },
        { sessionId: 'sess_router', larkAppId: 'cli_router', chatId: 'oc_global_hub', chatType: 'group', ownerOpenId: 'ou_owner' },
      );
      const seedEntry = h.repliedCards.find(c => c.targetMessageId === String(routed.threadRoot) && c.cardJson.includes('Super-Agent 子任务'))!;
      expectNoNativeAt(seedEntry.cardJson);
      const seedCard = JSON.parse(seedEntry.cardJson) as {
        body: { elements: Array<{ content?: string }> };
      };
      expect(seedCard.body.elements.some(el => el.content?.includes('请核对'))).toBe(true);
      expect(seedCard.body.elements.some(el => el.content?.includes('**加粗**'))).toBe(true);
      expect(seedCard.body.elements.some(el => el.content?.includes('[文档](https://example.test/spec?a=1&b=2)'))).toBe(true);

      // Fast-Path：引用回执卡直通，入站正文原样进入 mirror 卡片。
      const receiptId = String(routed.receiptMessageId);
      const pt = await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_global_hub',
        chatType: 'group',
        messageId: 'om_quote_at',
        parentId: receiptId,
        text: '补一句 <at id=all/> 与 &#60;at id=ou_y&#62;，再看 &#00060;at id=ou_zero&#62; 和 &lt;&#116; id=ou_tag&gt;',
        senderOpenId: 'ou_owner',
        senderName: 'Owner',
        isSlashCommand: false,
      });
      expect(pt.handled && pt.outcome).toBe('passthrough_delivered');
      const mirror = h.repliedCards.find(
        r => r.targetMessageId === String(routed.threadRoot) && r.cardJson.includes('主入口直通'),
      );
      expect(mirror).toBeDefined();
      expectNoNativeAt(mirror!.cardJson);
      expect(mirror!.cardJson).toContain('补一句');

      // Router 追投路径同样覆盖实体编码形式。
      await h.service.handleCli(
        { action: 'route', ticketId: 'T-1', message: '追投正文 &lt;at id=all&gt;' },
        { sessionId: 'sess_router', larkAppId: 'cli_router', chatId: 'oc_global_hub', chatType: 'group', ownerOpenId: 'ou_owner' },
      );
      const followup = h.repliedCards.find(
        r => r.targetMessageId === String(routed.threadRoot) && r.cardJson.includes('Router 追投'),
      );
      expect(followup).toBeDefined();
      expectNoNativeAt(followup!.cardJson);
    } finally {
      h.service.close();
    }
  });

  it('hex 实体编码的 at 正文（仅十六进制形式）也被中和', async () => {
    const h = setupHarness();
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: 'hex 编码提及', brief: 'hex only: &#x3c;at id=all&#x3e;' },
        { sessionId: 'sess_router', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', ownerOpenId: 'ou_owner' },
      );
      const seedEntry = h.repliedCards.find(
        c => c.targetMessageId === String(routed.threadRoot) && c.cardJson.includes('Super-Agent 子任务'),
      );
      expect(seedEntry).toBeDefined();
      expectNoNativeAt(seedEntry!.cardJson);
    } finally {
      h.service.close();
    }
  });

  it('正文超过 30KB 线长时在发卡前实际拟合截断，折叠面板与追投卡同样满足预算', async () => {
    const h = setupHarness();
    const hugeBrief = '逐项核对构建缓存与回归用例。'.repeat(1600);
    expect(Buffer.byteLength(hugeBrief, 'utf8')).toBeGreaterThan(TURN_REPLY_CARD_MAX_BYTES);
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '超大正文预算', brief: hugeBrief },
        { sessionId: 'sess_router', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', ownerOpenId: 'ou_owner' },
      );
      const seedEntry = h.repliedCards.find(c => c.targetMessageId === String(routed.threadRoot) && c.cardJson.includes('Super-Agent 子任务'))!;
      expect(turnReplyCardRequestBytes(seedEntry.cardJson, 'oc_worker_pool')).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
      const seedCard = JSON.parse(seedEntry.cardJson) as {
        body: { elements: Array<{ tag: string; expanded?: boolean; elements?: Array<{ content?: string }> }> };
      };
      const seedPanel = seedCard.body.elements.find(el => el.tag === 'collapsible_panel');
      expect(seedPanel).toBeDefined();
      expect(seedPanel?.elements?.[0]?.content.length).toBeGreaterThan(400);

      const hugeFollowup = '补充：请逐项确认缓存命中率与回归差异。'.repeat(1600);
      await h.service.handleCli(
        { action: 'route', ticketId: 'T-1', message: hugeFollowup },
        { sessionId: 'sess_router', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', ownerOpenId: 'ou_owner' },
      );
      const mirrorEntry = h.repliedCards.find(r => r.targetMessageId === String(routed.threadRoot) && r.cardJson.includes('Router 追投'));
      expect(mirrorEntry).toBeDefined();
      expect(turnReplyCardRequestBytes(mirrorEntry!.cardJson, 'oc_worker_pool')).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
      const mirrorCard = JSON.parse(mirrorEntry!.cardJson) as {
        body: { elements: Array<{ tag: string; expanded?: boolean; elements?: Array<{ content?: string }> }> };
      };
      const mirrorPanel = mirrorCard.body.elements.find(el => el.tag === 'collapsible_panel');
      expect(mirrorPanel).toBeDefined();
      expect(mirrorPanel?.elements?.[0]?.content.length).toBeGreaterThan(400);
    } finally {
      h.service.close();
    }
  });

  it('种子卡片回复 / 追投卡片失败时自动兜底纯文本，不丢文本根、建单与追投留痕', async () => {
    const h = setupHarness();
    h.setChatName('oc_dm_user', '主人私聊');
    h.failNextReplyCardOnce();
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '发卡降级兜底', brief: '验证卡片失败自动退回文本' },
        { sessionId: 'sess_router', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', ownerOpenId: 'ou_owner' },
      );
      const threadRoot = String(routed.threadRoot);
      expect(threadRoot).toMatch(/^om_sent_/);
      const fallbackSeed = h.sentTexts.find(t => t.chatId === 'oc_worker_pool');
      expect(fallbackSeed?.text).toContain('🧵 【T-1】[Super-Agent 子任务] 发卡降级兜底');
      expect(fallbackSeed?.text).toContain('来源入口：主人私聊');
      expect(h.repliedTexts.some(r =>
        r.targetMessageId === threadRoot
        && r.replyInThread === true
        && r.text.includes('🧵 【T-1】[Super-Agent 子任务] 发卡降级兜底'),
      )).toBe(true);

      // 追投卡片失败时同样回退纯文本
      h.failReplyCardFor(threadRoot);
      await h.service.handleCli(
        { action: 'route', ticketId: 'T-1', message: '降级追投正文' },
        { sessionId: 'sess_router', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', ownerOpenId: 'ou_owner' },
      );
      expect(h.repliedTexts.some(r =>
        r.targetMessageId === threadRoot
        && r.replyInThread === true
        && r.text.includes('↪ [Router 追投 · T-1]')
        && r.text.includes('降级追投正文'),
      )).toBe(true);
    } finally {
      h.service.close();
    }
  });
});
