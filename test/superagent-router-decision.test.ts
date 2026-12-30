import { describe, expect, it } from 'vitest';
import { decideSuperAgentInboundRoute } from '../src/core/superagent/router.js';
import type { SuperAgentConfig, SuperAgentTicket } from '../src/core/superagent/model.js';

const ROUTER_APP = 'cli_router';
const CHAT = 'oc_ext';
const ROOT = 'om_root';

function boundTicket(): SuperAgentTicket {
  return {
    ticketId: 'T-1',
    routerAppId: ROUTER_APP,
    seq: 1,
    title: 't',
    summary: 's',
    status: 'running',
    originChatId: CHAT,
    workerAppId: ROUTER_APP,
    workerChatId: CHAT,
    workerThreadRoot: ROOT,
    workerSessionId: 'sess_1',
    activeWorkerGeneration: 0,
    createdAt: 0,
    updatedAt: 0,
    lastRoutedAt: 0,
    handbackCount: 0,
  };
}

interface Harness {
  decision: ReturnType<typeof decideSuperAgentInboundRoute>;
  threadLookups: number;
}

function decide(
  config: SuperAgentConfig,
  chatId: string,
  chatType: 'group' | 'p2p' | undefined,
  opts: { rootId?: string; senderIsOwner?: boolean; dmOpen?: boolean } = {},
): Harness {
  const ticket = boundTicket();
  let threadLookups = 0;
  const decision = decideSuperAgentInboundRoute({
    config,
    message: {
      routerAppId: ROUTER_APP,
      chatId,
      chatType: chatType as 'group' | 'p2p',
      messageId: 'om_in',
      rootId: opts.rootId ?? ROOT,
      text: '继续',
      senderIsOwner: opts.senderIsOwner ?? false,
      ...(opts.dmOpen !== undefined ? { dmOpen: opts.dmOpen } : {}),
      isSlashCommand: false,
    },
    lookup: {
      getRoutingEvent: () => undefined,
      getTicket: () => ticket,
      findTicketsBySubscription: (_app, kind, _chatId, refId) => {
        if (kind === 'thread' && refId === ROOT) {
          threadLookups += 1;
          return [ticket];
        }
        return [];
      },
      listActiveTickets: () => [],
    },
  });
  return { decision, threadLookups };
}

const allChats = { enabled: true, globalScope: 'all_chats', includeDm: true } as unknown as SuperAgentConfig;
const allowlist = { enabled: true, globalScope: 'allowlist', includeDm: true } as unknown as SuperAgentConfig;
const excluded = {
  enabled: true,
  globalScope: 'allowlist',
  includeDm: true,
  excludedChatIds: ['oc_excluded'],
} as unknown as SuperAgentConfig;

describe('F3 已订阅线程直通的入口面边界', () => {
  it('all_chats 外部群非 Owner 即使带订阅 rootId，也不能借缺失/非法 chatType 绕过 Owner 闸', () => {
    for (const chatType of ['group', undefined, 'channel' as unknown as 'group'] as const) {
      const { decision, threadLookups } = decide(allChats, CHAT, chatType);
      expect(decision.kind).toBe('not_surface');
      // 正向对照：合法 group 同样不查订阅；非法类型必须在 F3 之前被挡住。
      expect(threadLookups).toBe(0);
    }
  });

  it('excludedChatIds 按 trim 归一化匹配，首尾空白不能绕过 F3 黑名单', () => {
    for (const chatId of ['oc_excluded', ' oc_excluded ']) {
      const { decision, threadLookups } = decide(excluded, chatId, 'group');
      expect(decision.kind).toBe('not_surface');
      expect(threadLookups).toBe(0);
    }
  });

  it.each(['', '  \t ', 17 as unknown as string])('空白或非字符串 chatId %j 不查 thread 订阅，也不直通已绑定的工单', chatId => {
    const { decision, threadLookups } = decide(allowlist, chatId, 'group');
    expect(decision.kind).toBe('not_surface');
    expect(threadLookups).toBe(0);
  });

  it('普通关联群的合法 group 消息仍可 F3 直通（证明订阅查询通道有效）', () => {
    const { decision, threadLookups } = decide(allowlist, 'oc_ordinary', 'group');
    expect(decision.kind).toBe('passthrough');
    if (decision.kind === 'passthrough') {
      expect(decision.reason).toBe('subscribed_thread');
    }
    expect(threadLookups).toBe(1);
  });

  it('普通关联群缺失 chatType 时 fail-closed，不允许按 F3 直通', () => {
    const { decision, threadLookups } = decide(allowlist, 'oc_ordinary', undefined);
    expect(decision.kind).toBe('not_surface');
    expect(threadLookups).toBe(0);
  });

  it('开放 DM 非 Owner 带订阅 rootId 时仍被入口面闸挡住', () => {
    const openDm = { enabled: true, globalScope: 'allowlist', includeDm: true } as unknown as SuperAgentConfig;
    const { decision, threadLookups } = decide(openDm, 'ou_owner', 'p2p', { dmOpen: true });
    expect(decision.kind).toBe('not_surface');
    expect(threadLookups).toBe(0);
  });
});
