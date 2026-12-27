import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SUPERAGENT_LIMITS, type SuperAgentConfig } from '../src/core/superagent/model.js';
import { SuperAgentStore, superAgentDbPath } from '../src/core/superagent/store.js';
import {
  SuperAgentError,
  createSuperAgentService,
  type SuperAgentRouterCallbackPayload,
  type SuperAgentService,
  type SuperAgentWorkerDeliverPayload,
} from '../src/core/superagent/service.js';

const tempDirs: string[] = [];

interface Gate {
  promise: Promise<void>;
  entered: Promise<void>;
  release: () => void;
}

function createGate(): Gate & { markEntered: () => void } {
  let release!: () => void;
  let markEntered!: () => void;
  const promise = new Promise<void>(resolve => {
    release = resolve;
  });
  const entered = new Promise<void>(resolve => {
    markEntered = resolve;
  });
  return { promise, entered, release, markEntered };
}

function createHarness(opts?: {
  larkAppId?: string;
  config?: SuperAgentConfig;
  existingDataDir?: string;
}) {
  const dataDir = opts?.existingDataDir ?? mkdtempSync(join(tmpdir(), 'botmux-sa-sec-'));
  tempDirs.push(dataDir);
  const larkAppId = opts?.larkAppId ?? 'cli_router';
  let currentNow = 10_000;
  let msgSeq = 1;
  let config: SuperAgentConfig | undefined = opts?.config ?? {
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
  const localWorkerTurns: Array<{
    chatId: string;
    threadRootId?: string;
    turnId: string;
    prompt: string;
    ownerOpenId?: string;
    resumeSessionId?: string;
    ticketId?: string;
  }> = [];
  const localRouterTurns: Array<{
    chatId: string;
    turnId: string;
    prompt: string;
    ownerOpenId?: string;
    queueAfterActiveTurn?: true;
  }> = [];
  const routerCallbacks: SuperAgentRouterCallbackPayload[] = [];
  const workerSessionByThread = new Map<string, string>();

  let failNextLocalWorker = false;
  let failLocalRouterRemaining = 0;
  let workerGate: (Gate & { markEntered: () => void }) | null = null;
  let routerGate: (Gate & { markEntered: () => void }) | null = null;

  const service: SuperAgentService = createSuperAgentService({
    larkAppId,
    dataDir,
    getConfig: () => config,
    isOwnerOpenId: openId => openId === 'ou_owner',
    getRouterOwnerOpenId: () => 'ou_owner',
    isDmOpenToEveryone: () => false,
    sendText: async (chatId, text) => {
      const messageId = `om_sent_${msgSeq++}`;
      sentTexts.push({ chatId, text, messageId });
      return messageId;
    },
    sendCard: async (chatId, cardJson) => {
      const messageId = `om_card_${msgSeq++}`;
      sentCards.push({ chatId, cardJson, messageId });
      return messageId;
    },
    replyText: async (targetMessageId, text, replyInThread) => {
      const messageId = `om_reply_${msgSeq++}`;
      repliedTexts.push({ targetMessageId, text, replyInThread, messageId });
      return messageId;
    },
    replyCard: async (targetMessageId, cardJson, replyInThread) => {
      const messageId = `om_rcard_${msgSeq++}`;
      repliedCards.push({ targetMessageId, cardJson, replyInThread, messageId });
      return messageId;
    },
    deliverLocalWorkerTurn: async input => {
      if (workerGate) {
        const g = workerGate;
        workerGate = null;
        g.markEntered();
        await g.promise;
      }
      if (failNextLocalWorker) {
        failNextLocalWorker = false;
        throw new Error('simulated_worker_dispatch_error');
      }
      localWorkerTurns.push({
        chatId: input.chatId,
        threadRootId: input.threadRootId,
        turnId: input.turnId,
        prompt: input.prompt,
        ownerOpenId: input.ownerOpenId,
        resumeSessionId: input.resumeSessionId,
        ticketId: input.ticketId,
      });
      const threadKey = input.threadRootId ?? `chat:${input.chatId}`;
      const existing = workerSessionByThread.get(threadKey);
      const sessionId = input.resumeSessionId ?? existing ?? `sess_w_${workerSessionByThread.size + 1}`;
      workerSessionByThread.set(threadKey, sessionId);
      return { sessionId, created: !input.resumeSessionId && !existing };
    },
    deliverLocalRouterTurn: async input => {
      if (routerGate) {
        const g = routerGate;
        routerGate = null;
        g.markEntered();
        await g.promise;
      }
      if (failLocalRouterRemaining > 0) {
        failLocalRouterRemaining--;
        throw new Error('simulated_router_turn_failure');
      }
      localRouterTurns.push({
        chatId: input.chatId,
        turnId: input.turnId,
        prompt: input.prompt,
        ownerOpenId: input.ownerOpenId,
        queueAfterActiveTurn: input.queueAfterActiveTurn,
      });
      return { sessionId: 'sess_router_main', created: false };
    },
    forwardRouterCallback: async (_routerAppId, payload) => {
      routerCallbacks.push(payload);
      return { ok: true, status: 200, body: { ok: true, action: payload.kind, ticketId: payload.request.ticketId } };
    },
    listPeerSessions: async () => [],
    now: () => currentNow,
  });

  return {
    service,
    dataDir,
    sentTexts,
    sentCards,
    repliedTexts,
    repliedCards,
    localWorkerTurns,
    localRouterTurns,
    routerCallbacks,
    setNow: (ms: number) => {
      currentNow = ms;
    },
    setConfig: (next: SuperAgentConfig | undefined) => {
      config = next;
    },
    failNextLocalWorkerOnce: () => {
      failNextLocalWorker = true;
    },
    failNextLocalRouter: (count = 1) => {
      failLocalRouterRemaining = count;
    },
    blockNextWorker: (): Gate => {
      const g = createGate();
      workerGate = g;
      return g;
    },
    blockNextRouter: (): Gate => {
      const g = createGate();
      routerGate = g;
      return g;
    },
    rawStore: () => new SuperAgentStore(superAgentDbPath(dataDir)),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Group 1: 控制面/执行面权限隔离与入口校验', () => {
  it('同群与 DM 子话题 Worker 禁止越权调用所有控制面管理 CLI（即使持有 Owner 身份）', async () => {
    const h = createHarness({
      config: {
        enabled: true,
        includeDm: true,
        globalChatIds: ['oc_global_hub'],
        // 不设 defaultWorkerChatId，使子话题 Worker 落在同一 DM / 同一全局群内
        maxInlineTickets: 12,
        maxHandbacksPerMessage: 2,
        stickySingleActiveWindowMs: 0,
      },
    });
    try {
      const dmRouterCaller = {
        sessionId: 'sess_router_dm',
        larkAppId: 'cli_router',
        chatId: 'oc_dm_user',
        chatType: 'p2p' as const,
        callerOpenId: 'ou_owner',
        ownerOpenId: 'ou_owner',
      };
      const dmRouted = await h.service.handleCli(
        { action: 'route', isNew: true, title: 'DM 同会话子话题', brief: '在 DM 子话题中执行' },
        dmRouterCaller,
      );
      const dmThreadRoot = String(dmRouted.threadRoot);

      const groupRouterCaller = {
        sessionId: 'sess_router_grp',
        larkAppId: 'cli_router',
        chatId: 'oc_global_hub',
        chatType: 'group' as const,
        callerOpenId: 'ou_owner',
        ownerOpenId: 'ou_owner',
      };
      const grpRouted = await h.service.handleCli(
        { action: 'route', isNew: true, title: '全局群同群子话题', brief: '在全局群子话题中执行' },
        groupRouterCaller,
      );
      const grpThreadRoot = String(grpRouted.threadRoot);

      // 1) DM 子话题 Worker（按 scope=thread + rootMessageId 命中，甚至伪造新 sessionId 且冒充 Owner）
      const dmSubThreadWorker = {
        sessionId: 'sess_spoofed_thread',
        larkAppId: 'cli_router',
        chatId: 'oc_dm_user',
        chatType: 'p2p' as const,
        scope: 'thread' as const,
        rootMessageId: dmThreadRoot,
        callerOpenId: 'ou_owner',
        ownerOpenId: 'ou_owner',
      };
      // 2) 全局群子话题 Worker（按 workerSessionId 命中，省略 rootMessageId）
      const grpSessionWorker = {
        sessionId: String(grpRouted.sessionId),
        larkAppId: 'cli_router',
        chatId: 'oc_global_hub',
        chatType: 'group' as const,
        callerOpenId: 'ou_owner',
        ownerOpenId: 'ou_owner',
      };

      const managementActions = [
        { action: 'list' as const },
        { action: 'show' as const, ticketId: 'T-1' },
        { action: 'close' as const, ticketId: 'T-1' },
        { action: 'route' as const, isNew: true, title: '越权建单', brief: '不应允许' },
        { action: 'sessions' as const },
        { action: 'subscribe' as const, ticketId: 'T-1', kind: 'anchor_msg' as const, chatId: 'oc_dm_user', refId: 'om_fake' },
        { action: 'unsubscribe' as const, ticketId: 'T-1', kind: 'anchor_msg' as const, chatId: 'oc_dm_user', refId: 'om_fake' },
        { action: 'external-reply' as const, externalRequestId: 'req_1', message: '越权结算' },
        { action: 'status' as const },
      ];

      for (const req of managementActions) {
        await expect(h.service.handleCli(req, dmSubThreadWorker)).rejects.toMatchObject({
          status: 403,
          code: 'superagent_worker_cannot_manage',
        } satisfies Partial<SuperAgentError>);
        await expect(h.service.handleCli(req, grpSessionWorker)).rejects.toMatchObject({
          status: 403,
          code: 'superagent_worker_cannot_manage',
        } satisfies Partial<SuperAgentError>);
      }

      // Router 本体在同 DM / 同群内仍可正常管理
      const listed = await h.service.handleCli({ action: 'list' }, dmRouterCaller);
      expect((listed.tickets as unknown[]).length).toBe(2);
      const shown = await h.service.handleCli({ action: 'show', ticketId: 'T-2' }, groupRouterCaller);
      expect((shown.ticket as { ticketId: string }).ticketId).toBe('T-2');

      // Worker 仍允许调用 guide 与自身工单的 relay
      const guide = await h.service.handleCli({ action: 'guide' }, dmSubThreadWorker);
      expect(guide.action).toBe('guide');
      const relayed = await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'in_progress', message: '正常回报' },
        { ...dmSubThreadWorker, sessionId: String(dmRouted.sessionId), turnId: h.localWorkerTurns[0]!.turnId },
      );
      expect(relayed.action).toBe('relay');
    } finally {
      h.service.close();
    }
  });

  it('external-reply 在关闭态直接 403 拒绝且零落盘，已存在待结算请求亦不可越权结算', async () => {
    const hDisabled = createHarness({ config: { enabled: false } });
    try {
      await expect(hDisabled.service.handleCli(
        { action: 'external-reply', externalRequestId: 'req_never', message: '关闭态尝试' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      )).rejects.toMatchObject({ status: 403, code: 'superagent_disabled' });
      expect(existsSync(superAgentDbPath(hDisabled.dataDir))).toBe(false);
    } finally {
      hDisabled.service.close();
    }

    const hToggle = createHarness();
    try {
      await hToggle.service.handleExternalInbound({
        requestId: 'req_pending_toggle',
        externalChatId: 'ext_c',
        externalThreadId: 'ext_t',
        text: '待回复外部问题',
      });
      // 关闭 Super-Agent 后，external-reply 必须被拒绝且不得结算该 pending 请求
      hToggle.setConfig({ enabled: false });
      await expect(hToggle.service.handleCli(
        { action: 'external-reply', externalRequestId: 'req_pending_toggle', message: '不应成功' },
        { sessionId: 'sess_r', larkAppId: 'cli_router', chatId: 'oc_dm_user', chatType: 'p2p', callerOpenId: 'ou_owner' },
      )).rejects.toMatchObject({ status: 403, code: 'superagent_disabled' });

      const store = hToggle.rawStore();
      try {
        expect(store.getExternalTurn('cli_router', 'req_pending_toggle')?.status).toBe('pending');
      } finally {
        store.close();
      }
    } finally {
      hToggle.service.close();
    }
  });

  it('handleWorkerDeliver 严格校验入参，并仅在同 Bot 时透传 ownerOpenId、跨 Bot 强制剥离', async () => {
    const h = createHarness({ larkAppId: 'cli_worker_bot' });
    try {
      const validBase: SuperAgentWorkerDeliverPayload = {
        routerAppId: 'cli_router_bot',
        ticketId: 'T-7',
        ticketTitle: '跨 Bot 任务',
        originChatId: 'oc_origin',
        workerChatId: 'oc_worker_chat',
        workerThreadRoot: 'om_root_1',
        turnId: 'sa-init:T-7:10000',
        prompt: '请执行检查',
        ownerOpenId: 'ou_router_scoped_owner',
      };

      await expect(h.service.handleWorkerDeliver({ ...validBase, routerAppId: 'bad_app' }))
        .rejects.toMatchObject({ status: 400, code: 'invalid_router_app' });
      await expect(h.service.handleWorkerDeliver({ ...validBase, workerChatId: 'bad_chat' }))
        .rejects.toMatchObject({ status: 400, code: 'invalid_worker_chat' });
      await expect(h.service.handleWorkerDeliver({ ...validBase, workerThreadRoot: 'bad_root' }))
        .rejects.toMatchObject({ status: 400, code: 'invalid_worker_thread_root' });
      await expect(h.service.handleWorkerDeliver({ ...validBase, ticketId: '   ' }))
        .rejects.toMatchObject({ status: 400, code: 'invalid_ticket_id' });
      await expect(h.service.handleWorkerDeliver({ ...validBase, turnId: '' }))
        .rejects.toMatchObject({ status: 400, code: 'invalid_turn_id' });
      await expect(h.service.handleWorkerDeliver({ ...validBase, prompt: '   \n\t  ' }))
        .rejects.toMatchObject({ status: 400, code: 'missing_prompt' });
      expect(h.localWorkerTurns).toHaveLength(0);

      // 跨 Bot（routerAppId !== deps.larkAppId）：剥离 app-scoped ownerOpenId
      await h.service.handleWorkerDeliver(validBase);
      expect(h.localWorkerTurns).toHaveLength(1);
      expect(h.localWorkerTurns[0]!.ownerOpenId).toBeUndefined();
      expect(h.localWorkerTurns[0]!.threadRootId).toBe('om_root_1');

      // 同 Bot（routerAppId === deps.larkAppId）：透传 ownerOpenId，且允许省略 workerThreadRoot
      await h.service.handleWorkerDeliver({
        ...validBase,
        routerAppId: 'cli_worker_bot',
        workerThreadRoot: undefined,
        turnId: 'sa-init:T-7:10001',
        ownerOpenId: 'ou_same_bot_owner',
      });
      expect(h.localWorkerTurns).toHaveLength(2);
      expect(h.localWorkerTurns[1]!.ownerOpenId).toBe('ou_same_bot_owner');
      expect(h.localWorkerTurns[1]!.threadRootId).toBeUndefined();
    } finally {
      h.service.close();
    }
  });
});

describe('Group 2: route --ticket 失败回滚与 dispatchExternalInbound 并发关单', () => {
  it('route --ticket 投递失败时回滚幽灵回合为 waiting、同步失败待决 external 请求并抛 502 worker_dispatch_failed', async () => {
    const h = createHarness();
    const routerCaller = {
      sessionId: 'sess_r',
      larkAppId: 'cli_router',
      chatId: 'oc_dm_user',
      chatType: 'p2p' as const,
      callerOpenId: 'ou_owner',
      ownerOpenId: 'ou_owner',
    };
    try {
      await h.service.handleCli(
        { action: 'route', isNew: true, title: '存量工单回滚', brief: '首轮启动' },
        routerCaller,
      );
      await h.service.handleExternalInbound({
        requestId: 'req_ext_route_fail',
        externalChatId: 'ext_c',
        externalThreadId: 'ext_t',
        text: '走 Router 分配到既有工单',
      });

      h.failNextLocalWorkerOnce();
      await expect(h.service.handleCli(
        {
          action: 'route',
          ticketId: 'T-1',
          message: '追问但 Worker 挂了',
          externalRequestId: 'req_ext_route_fail',
          externalChatId: 'ext_c',
          externalRefId: 'ext_t',
        },
        routerCaller,
      )).rejects.toMatchObject({ status: 502, code: 'worker_dispatch_failed' });

      const store = h.rawStore();
      try {
        const ticket = store.getTicket('cli_router', 'T-1');
        expect(ticket?.status).toBe('waiting');
        expect(ticket?.summary).toContain('追问投递失败');
        const ext = store.getExternalTurn('cli_router', 'req_ext_route_fail');
        expect(ext?.status).toBe('failed');
        expect(ext?.error).toContain('worker_dispatch_failed');
      } finally {
        store.close();
      }

      // 纯内部 route --ticket（不带 externalRequestId）失败同样回滚并抛 502
      h.setNow(20_000);
      h.failNextLocalWorkerOnce();
      await expect(h.service.handleCli(
        { action: 'route', ticketId: 'T-1', message: '再次追问仍失败' },
        routerCaller,
      )).rejects.toMatchObject({ status: 502, code: 'worker_dispatch_failed' });

      const store2 = h.rawStore();
      try {
        expect(store2.getTicket('cli_router', 'T-1')?.status).toBe('waiting');
      } finally {
        store2.close();
      }
    } finally {
      h.service.close();
    }
  });

  it('dispatchExternalInbound Fast-Path 在投递期间工单被直接关闭时绝不置 accepted，而是置 ticket_closed 终态失败', async () => {
    const h = createHarness();
    const routerCaller = {
      sessionId: 'sess_r',
      larkAppId: 'cli_router',
      chatId: 'oc_dm_user',
      chatType: 'p2p' as const,
      callerOpenId: 'ou_owner',
      ownerOpenId: 'ou_owner',
    };
    try {
      await h.service.handleCli(
        { action: 'route', isNew: true, title: '外部直通并发关单', brief: '建单' },
        routerCaller,
      );
      const gate = h.blockNextWorker();
      const inflight = h.service.handleExternalInbound({
        requestId: 'req_direct_close_race',
        externalChatId: 'ext_c',
        externalThreadId: 'ext_t',
        text: '#T-1 投递期间被关单',
      });
      await gate.entered;

      // 模拟直接关单（未走 failPendingExternalTurnsForTicket 的竞态窗口）
      const store = h.rawStore();
      try {
        store.updateTicket('cli_router', 'T-1', { status: 'closed', now: 12_000 });
      } finally {
        store.close();
      }
      gate.release();

      await expect(inflight).rejects.toMatchObject({ status: 502, code: 'external_passthrough_failed' });

      const verify = h.rawStore();
      try {
        const ext = verify.getExternalTurn('cli_router', 'req_direct_close_race');
        expect(ext?.status).toBe('failed');
        expect(ext?.error).toBe('ticket_closed');
        expect(ext?.deliveryState).toBe('dispatching');
      } finally {
        verify.close();
      }
    } finally {
      h.service.close();
    }
  });
});

describe('Group 3: onWorkerTurnSettled 精确回合去重与多绑定歧义防护', () => {
  it('前一回合显式 relay 后 1 秒内的新回合不再被 5s 窗口误吞，同回合仍精确去重', async () => {
    const h = createHarness();
    const routerCaller = {
      sessionId: 'sess_r',
      larkAppId: 'cli_router',
      chatId: 'oc_dm_user',
      chatType: 'p2p' as const,
      callerOpenId: 'ou_owner',
      ownerOpenId: 'ou_owner',
    };
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '高频连发回合', brief: '回合 1' },
        routerCaller,
      );
      const threadRoot = String(routed.threadRoot);
      const turn1 = h.localWorkerTurns[0]!.turnId;

      // t=10_000：回合 1 显式 relay
      await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'in_progress', message: '回合 1 显式结论' },
        { sessionId: 'sess_w_1', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: threadRoot, turnId: turn1 },
      );

      // 回合 1 settle → 精确命中 explicitCallbackTurns，静默跳过
      const settled1 = await h.service.onWorkerTurnSettled({
        sessionId: 'sess_w_1',
        chatId: 'oc_worker_pool',
        rootMessageId: threadRoot,
        turnId: turn1,
        outcome: 'delivered',
        startedAt: 9_800,
        settledAt: 10_200,
        finalText: '回合 1 显式结论',
      });
      expect(settled1).toEqual({ relayed: false, reason: 'explicit_callback_recorded', ticketId: 'T-1' });

      // t=11_000（仅间隔 1 秒，位于旧 5s 窗口内）：直通新回合 2，Worker 未调用 relay
      h.setNow(11_000);
      await h.service.tryHandleInbound({
        routerAppId: 'cli_router',
        chatId: 'oc_dm_user',
        chatType: 'p2p',
        messageId: 'om_fast_turn2',
        text: '#T-1 紧接着追问',
        senderOpenId: 'ou_owner',
        isSlashCommand: false,
      });
      const turn2 = h.localWorkerTurns.at(-1)!.turnId;
      expect(turn2).not.toBe(turn1);

      const cardsBeforeTurn2 = h.sentCards.length;
      const settled2 = await h.service.onWorkerTurnSettled({
        sessionId: 'sess_w_1',
        chatId: 'oc_worker_pool',
        rootMessageId: threadRoot,
        turnId: turn2,
        outcome: 'delivered',
        startedAt: 11_000,
        settledAt: 11_500,
        finalText: '回合 2 的自动兜底结论',
      });
      expect(settled2).toEqual({ relayed: true, reason: 'auto_relayed', ticketId: 'T-1' });
      expect(h.sentCards).toHaveLength(cardsBeforeTurn2 + 1);
      expect(h.sentCards.at(-1)!.cardJson).toContain('回合 2 的自动兜底结论');
    } finally {
      h.service.close();
    }
  });

  it('跨 Bot 转发带 turnId 的显式 relay 仅抑制对应回合，不影响 1 秒后的新回合自动兜底', async () => {
    const hWorker = createHarness({ larkAppId: 'cli_worker_peer', config: { enabled: false } });
    try {
      const store = hWorker.rawStore();
      try {
        store.createTicket({
          routerAppId: 'cli_remote_router',
          title: '跨 Bot 工单',
          status: 'running',
          originChatId: 'oc_remote_origin',
          workerAppId: 'cli_worker_peer',
          workerChatId: 'oc_peer_chat',
          workerThreadRoot: 'om_peer_root',
          workerSessionId: 'sess_peer_1',
          now: 10_000,
        });
      } finally {
        store.close();
      }

      // 回合 1 通过 handleCli 转发给远程 Router
      await hWorker.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'in_progress', message: '远程回合 1' },
        {
          sessionId: 'sess_peer_1',
          larkAppId: 'cli_worker_peer',
          chatId: 'oc_peer_chat',
          scope: 'thread',
          rootMessageId: 'om_peer_root',
          turnId: 'turn_remote_1',
        },
      );
      expect(hWorker.routerCallbacks).toHaveLength(1);

      // 回合 1 settle → 命中精确回合集合，不再重复转发
      const s1 = await hWorker.service.onWorkerTurnSettled({
        sessionId: 'sess_peer_1',
        chatId: 'oc_peer_chat',
        rootMessageId: 'om_peer_root',
        turnId: 'turn_remote_1',
        outcome: 'delivered',
        startedAt: 10_000,
        settledAt: 10_200,
        finalText: '远程回合 1',
      });
      expect(s1).toEqual({ relayed: false, reason: 'explicit_callback_recorded', ticketId: 'T-1' });
      expect(hWorker.routerCallbacks).toHaveLength(1);

      // 1 秒后的回合 2 settle（未显式 relay）→ 不被 5s 窗口误吞，正常自动转发
      const s2 = await hWorker.service.onWorkerTurnSettled({
        sessionId: 'sess_peer_1',
        chatId: 'oc_peer_chat',
        rootMessageId: 'om_peer_root',
        turnId: 'turn_remote_2',
        outcome: 'delivered',
        startedAt: 11_000,
        settledAt: 11_300,
        finalText: '远程回合 2 自动同步',
      });
      expect(s2).toEqual({ relayed: true, reason: 'auto_relayed', ticketId: 'T-1' });
      expect(hWorker.routerCallbacks).toHaveLength(2);
      expect(hWorker.routerCallbacks[1]!.request.workerTurnId).toBe('turn_remote_2');
    } finally {
      hWorker.service.close();
    }
  });

  it('无 turnId 的 legacy 显式回调仍走 5s 兜底去重窗口', async () => {
    const h = createHarness();
    try {
      const store = h.rawStore();
      try {
        store.createTicket({
          routerAppId: 'cli_router',
          title: 'Legacy 无代际工单',
          status: 'running',
          originChatId: 'oc_dm_user',
          workerAppId: 'cli_router',
          workerChatId: 'oc_worker_pool',
          workerThreadRoot: 'om_legacy_root',
          workerSessionId: 'sess_legacy',
          now: 10_000,
        });
      } finally {
        store.close();
      }

      // 不携带 turnId 的显式 relay
      await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'in_progress', message: 'Legacy 显式回传' },
        { sessionId: 'sess_legacy', larkAppId: 'cli_router', chatId: 'oc_worker_pool', scope: 'thread', rootMessageId: 'om_legacy_root' },
      );

      const skipped = await h.service.onWorkerTurnSettled({
        sessionId: 'sess_legacy',
        chatId: 'oc_worker_pool',
        rootMessageId: 'om_legacy_root',
        turnId: 'turn_legacy_settle',
        outcome: 'delivered',
        startedAt: 12_000,
        settledAt: 12_500,
        finalText: '同窗口结束文本',
      });
      expect(skipped).toEqual({ relayed: false, reason: 'explicit_callback_recorded', ticketId: 'T-1' });
    } finally {
      h.service.close();
    }
  });

  it('Worker 同时匹配多个活跃工单时，onWorkerTurnSettled 返回 worker_binding_ambiguous 且零错投', async () => {
    const h = createHarness();
    try {
      const store = h.rawStore();
      try {
        store.createTicket({
          routerAppId: 'cli_router',
          title: '工单 A',
          status: 'running',
          originChatId: 'oc_origin_a',
          workerAppId: 'cli_router',
          workerChatId: 'oc_worker_pool',
          workerThreadRoot: 'om_ambig_root',
          workerSessionId: 'sess_ambig',
          now: 10_000,
        });
        store.createTicket({
          routerAppId: 'cli_other_router',
          title: '工单 B',
          status: 'running',
          originChatId: 'oc_origin_b',
          workerAppId: 'cli_router',
          workerChatId: 'oc_worker_pool',
          workerThreadRoot: 'om_ambig_root',
          workerSessionId: 'sess_ambig',
          now: 10_001,
        });
      } finally {
        store.close();
      }

      const res = await h.service.onWorkerTurnSettled({
        sessionId: 'sess_ambig',
        chatId: 'oc_worker_pool',
        rootMessageId: 'om_ambig_root',
        turnId: 'turn_ambig_1',
        outcome: 'delivered',
        finalText: '敏感结论不得错投给任意一方',
      });
      expect(res).toEqual({ relayed: false, reason: 'worker_binding_ambiguous' });
      expect(h.sentCards).toHaveLength(0);
      expect(h.sentTexts).toHaveLength(0);
      expect(h.routerCallbacks).toHaveLength(0);
    } finally {
      h.service.close();
    }
  });
});

describe('Group 4: close() Use-After-Close 守卫与 recoverStale 中断/互斥', () => {
  it('close() 后所有入口 fail-closed，绝不重新创建或泄漏 SQLite 连接', async () => {
    const h = createHarness();
    h.service.close();

    const caller = {
      sessionId: 'sess_r',
      larkAppId: 'cli_router',
      chatId: 'oc_dm_user',
      chatType: 'p2p' as const,
      callerOpenId: 'ou_owner',
    };
    await expect(h.service.handleCli({ action: 'guide' }, caller))
      .rejects.toMatchObject({ status: 503, code: 'superagent_service_closed' });
    await expect(h.service.handleCli({ action: 'list' }, caller))
      .rejects.toMatchObject({ status: 503, code: 'superagent_service_closed' });
    await expect(h.service.handleWorkerDeliver({
      routerAppId: 'cli_router',
      ticketId: 'T-1',
      ticketTitle: 't',
      originChatId: 'oc_dm_user',
      workerChatId: 'oc_worker_pool',
      turnId: 'turn_1',
      prompt: 'hi',
    })).rejects.toMatchObject({ status: 503, code: 'superagent_service_closed' });
    await expect(h.service.handleRouterCallback({
      kind: 'relay',
      routerAppId: 'cli_router',
      workerAppId: 'cli_router',
      workerChatId: 'oc_worker_pool',
      request: { action: 'relay', ticketId: 'T-1', message: 'hi' },
    })).rejects.toMatchObject({ status: 503, code: 'superagent_service_closed' });
    await expect(h.service.handleExternalInbound({
      requestId: 'req_after_close',
      externalChatId: 'ext_c',
      externalThreadId: 'ext_t',
      text: 'hello',
    })).rejects.toMatchObject({ status: 503, code: 'superagent_service_closed' });

    const inboundRes = await h.service.tryHandleInbound({
      routerAppId: 'cli_router',
      chatId: 'oc_dm_user',
      chatType: 'p2p',
      messageId: 'om_after_close',
      text: '#T-1 hello',
      senderOpenId: 'ou_owner',
      isSlashCommand: false,
    });
    expect(inboundRes).toEqual({ handled: false, decision: { kind: 'disabled' } });

    const settledRes = await h.service.onWorkerTurnSettled({
      sessionId: 'sess_w_1',
      chatId: 'oc_worker_pool',
      rootMessageId: 'om_root',
      turnId: 'turn_after_close',
      outcome: 'delivered',
      finalText: 'closed',
    });
    expect(settledRes).toEqual({ relayed: false, reason: 'service_closed' });

    expect(h.service.renderContextBlock({ chatId: 'oc_dm_user', chatType: 'p2p', isOwner: true })).toBe('');
    // 全程未落盘/重开 SQLite
    expect(existsSync(superAgentDbPath(h.dataDir))).toBe(false);
  });

  it('tryHandleInbound 在投递交接后遭遇 close()，不触碰已关闭 DB 也不泄漏异常', async () => {
    const h = createHarness();
    const routerCaller = {
      sessionId: 'sess_r',
      larkAppId: 'cli_router',
      chatId: 'oc_dm_user',
      chatType: 'p2p' as const,
      callerOpenId: 'ou_owner',
    };
    await h.service.handleCli(
      { action: 'route', isNew: true, title: '在途关闭', brief: 'init' },
      routerCaller,
    );

    const gate = h.blockNextWorker();
    const inflight = h.service.tryHandleInbound({
      routerAppId: 'cli_router',
      chatId: 'oc_dm_user',
      chatType: 'p2p',
      messageId: 'om_close_midflight',
      text: '#T-1 交接期间关闭服务',
      senderOpenId: 'ou_owner',
      isSlashCommand: false,
    });
    await gate.entered;
    h.service.close();
    gate.release();

    const res = await inflight;
    expect(res).toMatchObject({
      handled: true,
      outcome: 'passthrough_failed',
      ticketIds: ['T-1'],
      error: 'superagent_service_closed',
    });
    expect(h.repliedTexts).toHaveLength(0);
  });

  it('recoverStale 在 routingRecoveries 途中遭遇 close() 立即中断，不执行后续路由与外部恢复', async () => {
    const hSeed = createHarness();
    const dataDir = hSeed.dataDir;
    const routerCaller = {
      sessionId: 'sess_r',
      larkAppId: 'cli_router',
      chatId: 'oc_dm_user',
      chatType: 'p2p' as const,
      callerOpenId: 'ou_owner',
    };
    await hSeed.service.handleCli(
      { action: 'route', isNew: true, title: '恢复中断测试', brief: 'init' },
      routerCaller,
    );
    const store = hSeed.rawStore();
    try {
      const makePayload = (msgId: string) => JSON.stringify({
        message: {
          routerAppId: 'cli_router',
          chatId: 'oc_dm_user',
          chatType: 'p2p',
          messageId: msgId,
          text: `#T-1 恢复消息 ${msgId}`,
          senderOpenId: 'ou_owner',
          isSlashCommand: false,
        },
      });
      store.claimRoutingEvent({
        routerAppId: 'cli_router',
        sourceChatId: 'oc_dm_user',
        sourceMessageId: 'om_rec_1',
        path: 'passthrough_tag',
        ticketId: 'T-1',
        recoveryPayload: makePayload('om_rec_1'),
        turnClaims: [{ ticketId: 'T-1', turnId: 'sa-pt:om_rec_1:T-1' }],
        now: 1_000,
      });
      store.claimRoutingEvent({
        routerAppId: 'cli_router',
        sourceChatId: 'oc_dm_user',
        sourceMessageId: 'om_rec_2',
        path: 'passthrough_tag',
        ticketId: 'T-1',
        recoveryPayload: makePayload('om_rec_2'),
        turnClaims: [{ ticketId: 'T-1', turnId: 'sa-pt:om_rec_2:T-1' }],
        now: 1_001,
      });
      store.createExternalTurn({
        requestId: 'req_rec_after_close',
        routerAppId: 'cli_router',
        externalChatId: 'ext_c',
        externalThreadId: 'ext_t',
        ticketId: 'T-1',
        path: 'passthrough_tag',
        workerTurnId: 'sa-ext:req_rec_after_close',
        requestPayload: JSON.stringify({
          requestId: 'req_rec_after_close',
          externalChatId: 'ext_c',
          externalThreadId: 'ext_t',
          text: '#T-1 外部待恢复',
        }),
        now: 1_002,
      });
    } finally {
      store.close();
      hSeed.service.close();
    }

    const hRec = createHarness({ existingDataDir: dataDir });
    hRec.setNow(500_000);
    const gate = hRec.blockNextWorker();
    const recPromise = hRec.service.recoverStale({ startup: true });
    await gate.entered;
    hRec.service.close();
    gate.release();

    await expect(recPromise).resolves.toBeUndefined();
    // 只执行了第一个 worker 投递，未继续处理 om_rec_2 与 req_rec_after_close
    expect(hRec.localWorkerTurns).toHaveLength(1);
    const verify = new SuperAgentStore(superAgentDbPath(dataDir));
    try {
      expect(verify.getRoutingEvent('cli_router', 'om_rec_2')?.status).toBe('admitted');
      expect(verify.getExternalTurn('cli_router', 'req_rec_after_close')?.deliveryAttempts).toBe(1);
    } finally {
      verify.close();
    }
  });

  it('executeRelayAsRouter 与 recoverStale 按 internalTurnId 互斥，且投递期间关单时不落 delivered 或 receipt', async () => {
    const h = createHarness({
      config: {
        enabled: true,
        includeDm: true,
        routerSessionMode: 'unified',
        routerHomeChatId: 'oc_dm_user',
        defaultWorkerChatId: 'oc_worker_pool',
        finalOnlyOriginChats: ['oc_dm_user'],
        maxInlineTickets: 12,
        maxHandbacksPerMessage: 2,
      },
    });
    const routerCaller = {
      sessionId: 'sess_r',
      larkAppId: 'cli_router',
      chatId: 'oc_dm_user',
      chatType: 'p2p' as const,
      callerOpenId: 'ou_owner',
      ownerOpenId: 'ou_owner',
    };
    try {
      const routed = await h.service.handleCli(
        { action: 'route', isNew: true, title: '内部完成互斥', brief: '任务 1' },
        routerCaller,
      );
      const threadRoot = String(routed.threadRoot);
      const turn1 = h.localWorkerTurns[0]!.turnId;
      const workerCaller = {
        sessionId: 'sess_w_1',
        larkAppId: 'cli_router',
        chatId: 'oc_worker_pool',
        scope: 'thread' as const,
        rootMessageId: threadRoot,
        turnId: turn1,
      };

      // 首次 relay 注入失败，落盘 pending internal completion
      h.failNextLocalRouter(1);
      const firstRelay = await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'completed', message: '完成结果 A' },
        workerCaller,
      );
      expect(firstRelay.internalSyncPending).toBe(true);

      // 推进时间使其到期，阻塞 recoverStale 的 deliverLocalRouterTurn
      h.setNow(10_000 + SUPERAGENT_LIMITS.internalCompletionRetryDelayMs + 100);
      const routerGate1 = h.blockNextRouter();
      const recoverPromise = h.service.recoverStale();
      await routerGate1.entered;

      // 并发触发同一 internalTurnId 的 relay → 被 activeInternalCompletions 互斥跳过，绝不重复注入
      const concurrentRelay = await h.service.handleCli(
        { action: 'relay', ticketId: 'T-1', status: 'completed', message: '完成结果 A' },
        workerCaller,
      );
      expect(concurrentRelay.internalSyncPending).toBe(true);
      expect(h.localRouterTurns).toHaveLength(0);

      routerGate1.release();
      await recoverPromise;
      expect(h.localRouterTurns).toHaveLength(1);

      // 场景 2：在 recoverStale 投递 internal completion 期间工单被人工关闭 → 投递后复检取消，绝不落 delivered/receipt
      const routed2 = await h.service.handleCli(
        { action: 'route', isNew: true, title: '投递期间关单', brief: '任务 2' },
        routerCaller,
      );
      const threadRoot2 = String(routed2.threadRoot);
      const turn2 = h.localWorkerTurns.at(-1)!.turnId;
      const workerCaller2 = {
        sessionId: String(routed2.sessionId),
        larkAppId: 'cli_router',
        chatId: 'oc_worker_pool',
        scope: 'thread' as const,
        rootMessageId: threadRoot2,
        turnId: turn2,
      };
      h.failNextLocalRouter(1);
      await h.service.handleCli(
        { action: 'relay', ticketId: 'T-2', status: 'completed', message: '完成结果 B' },
        workerCaller2,
      );

      h.setNow(10_000 + SUPERAGENT_LIMITS.internalCompletionRetryDelayMs * 3);
      const routerGate2 = h.blockNextRouter();
      const rec2 = h.service.recoverStale();
      await routerGate2.entered;

      // 投递途中关闭 T-2
      await h.service.handleCli({ action: 'close', ticketId: 'T-2' }, routerCaller);
      routerGate2.release();
      await rec2;

      const store = h.rawStore();
      try {
        const expectedTurnId = `sa-relay:cli_router:T-2:${workerCaller2.sessionId}:${turn2}`;
        expect(store.getInternalCompletion('cli_router', expectedTurnId)?.status).toBe('cancelled');
        expect(store.getRelayReceipt('cli_router', workerCaller2.sessionId, turn2)).toBeUndefined();
      } finally {
        store.close();
      }
    } finally {
      h.service.close();
    }
  });
});
