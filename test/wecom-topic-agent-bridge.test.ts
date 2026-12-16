import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WecomBridge, type WecomCore } from '../src/im/wecom/gateway/bridge.js';
import { normalizeWecomTopicAgentConfig } from '../src/im/wecom/gateway/topic-agent/router.js';
import { ensureTopicTicketForPost, routeTopicInbound, updateTopicTicket } from '../src/im/wecom/gateway/bridge/topic-agent.js';
import type { WecomInboundMessage } from '../src/im/wecom/protocol/types.js';
import {
  __resetNativeGatewaySendsForTest,
  enqueueNativeGatewaySend,
  pendingNativeGatewaySends,
  settleNativeGatewaySend,
} from '../src/core/native-gateway-sends.js';

/**
 * 频道工单的桥接层：帖子即工单（自动登记）、同帖不改写、跨帖才包装。
 *
 * These run the real bridge state machine (no mocked internals): a message goes
 * in, and what comes out is what the turn would actually be given.
 */
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'wecom-topic-agent-'));
  const core: WecomCore = {
    trigger: vi.fn(async () => ({ ok: true, triggerId: 't1', target: { kind: 'turn', sessionId: 's1' } })),
    result: vi.fn(async () => ({ ok: true, state: 'completed', output: { content: 'ok' } })),
    interrupt: vi.fn(async () => {}),
  };
  const bridge = new WecomBridge({
    botId: 'bot',
    stateFile: join(dir, 'state.json'),
    allowedUsers: ['alice'],
    transport: { reply: vi.fn(async () => {}), send: vi.fn(async () => {}) },
    core,
    policy: () => ({ allowedUsers: ['alice'], disableStreamingCard: true }),
  } as any);
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  return { bridge, cleanup, dir };
}

const config = (() => {
  const result = normalizeWecomTopicAgentConfig({ enabled: true });
  if (!result.ok || !result.value) throw new Error('config must normalize');
  return result.value;
})();

function post(text: string, postId = 'post-1'): WecomInboundMessage {
  return {
    messageId: `m-${postId}-${text.slice(0, 6)}`,
    userId: 'alice',
    conversationId: 'topic-1',
    chatType: 'topic',
    text,
    topicPostId: postId,
    attachments: [],
    replyContext: { requestId: '', topic: { topicId: 'topic-1', postId } },
  };
}

function reply(text: string, postId = 'post-1', replyId = 'reply-1'): WecomInboundMessage {
  return {
    ...post(text, postId),
    messageId: `m-${replyId}`,
    topicReplyId: replyId,
  };
}

describe('帖子即工单：自动登记', () => {
  it('第一条帖自动成为 T-1，第二条是 T-2', () => {
    const { bridge, cleanup } = setup();
    try {
      const first = ensureTopicTicketForPost.call(bridge, post('支付超时怎么排查'));
      const second = ensureTopicTicketForPost.call(bridge, post('登录态丢了', 'post-2'));
      expect(first?.ticketId).toBe('T-1');
      expect(first?.title).toBe('支付超时怎么排查');
      expect(second?.ticketId).toBe('T-2');
      expect(bridge.state.topicTickets?.['topic-1']).toHaveLength(2);
    } finally { cleanup(); }
  });

  it('同一条帖子重复进来不会重复登记', () => {
    const { bridge, cleanup } = setup();
    try {
      ensureTopicTicketForPost.call(bridge, post('你好'));
      ensureTopicTicketForPost.call(bridge, reply('继续', 'post-1'));
      expect(bridge.state.topicTickets?.['topic-1']).toHaveLength(1);
    } finally { cleanup(); }
  });

  it('回复落到未登记的旧帖时补登记', () => {
    const { bridge, cleanup } = setup();
    try {
      const ticket = ensureTopicTicketForPost.call(bridge, reply('旧的帖子', 'post-old', 'reply-9'));
      expect(ticket?.postId).toBe('post-old');
    } finally { cleanup(); }
  });
});

describe('进入路由后的形态', () => {
  it('新帖：先登记工单，但本条走 Router 裁决而不是直接 Worker 直通', () => {
    const { bridge, cleanup } = setup();
    try {
      const outcome = routeTopicInbound.call(bridge, post('帮我看看支付超时'), { topicAgent: config, allowedUsers: ['alice'] } as any);
      expect(outcome).not.toBeNull();
      expect(outcome!.message.text).toBe('帮我看看支付超时');
      expect(outcome!.message.conversationId).toBe('topic-1');
      // 修正 P2-3：判定基于登记前状态，新帖不能被刚建的工单 F3 截成 Worker。
      expect(outcome!.contextBlock).toContain('<botmux_topic_router>');
      expect(outcome!.contextBlock).not.toContain('<botmux_topic_worker>');
      expect(outcome!.contextBlock).not.toContain('程序直通');
      // 工单仍已登记，供后续回复的 F2/F3 归属。
      expect(bridge.state.topicTickets?.['topic-1']?.[0]?.ticketId).toBe('T-1');
    } finally { cleanup(); }
  });

  it('新帖带 #T-N 改派时不产生来源幽灵工单', () => {
    const { bridge, cleanup } = setup();
    try {
      // 先有一个活跃 T-1（post-1）。
      routeTopicInbound.call(bridge, post('支付超时', 'post-1'), { topicAgent: config, allowedUsers: ['alice'] } as any);
      // 新帖 post-2 里显式 #T-1 改派。
      const outcome = routeTopicInbound.call(bridge, reply('#T-1 接着查', 'post-2', 'r-2'), { topicAgent: config, allowedUsers: ['alice'] } as any);
      expect(outcome!.contextBlock).toContain('<botmux_topic_worker>');
      expect(outcome!.message.topicPostId).toBe('post-1');
      // post-2 没有被登记成工单。
      const posts = (bridge.state.topicTickets?.['topic-1'] ?? []).map(t => t.postId);
      expect(posts).toEqual(['post-1']);
    } finally { cleanup(); }
  });

  it('非入口频道不写任何工单状态', () => {
    const { bridge, cleanup } = setup();
    try {
      const entry = normalizeWecomTopicAgentConfig({ enabled: true, entryTopicIds: ['entry'] });
      const entryConfig = entry.ok ? entry.value! : config;
      const msg = post('发到别的频道');
      msg.conversationId = 'other-topic';
      const outcome = routeTopicInbound.call(bridge, msg, { topicAgent: entryConfig, allowedUsers: ['alice'] } as any);
      expect(outcome).toBeNull();
      expect(bridge.state.topicTickets).toBeUndefined();
    } finally { cleanup(); }
  });

  it('帖下回复：不改写，附 Worker 协议块', () => {
    const { bridge, cleanup } = setup();
    try {
      routeTopicInbound.call(bridge, post('支付超时'), { topicAgent: config, allowedUsers: ['alice'] } as any);
      const outcome = routeTopicInbound.call(bridge, reply('补充一下日志'), { topicAgent: config, allowedUsers: ['alice'] } as any);
      expect(outcome!.message.text).toBe('补充一下日志');
      expect(outcome!.message.topicPostId).toBe('post-1');
      expect(outcome!.contextBlock).toContain('<botmux_topic_worker>');
    } finally { cleanup(); }
  });

  it('跨帖 #T-1：改投到目标帖并说明来源', () => {
    const { bridge, cleanup } = setup();
    try {
      routeTopicInbound.call(bridge, post('支付超时', 'post-1'), { topicAgent: config, allowedUsers: ['alice'] } as any);
      routeTopicInbound.call(bridge, post('登录态', 'post-2'), { topicAgent: config, allowedUsers: ['alice'] } as any);
      const outcome = routeTopicInbound.call(
        bridge,
        reply('#T-1 这个其实是支付那个问题', 'post-2', 'reply-x'),
        { topicAgent: config, allowedUsers: ['alice'] } as any,
      );
      expect(outcome!.message.topicPostId).toBe('post-1');
      expect(outcome!.message.conversationId).toBe('topic-1');
      expect(outcome!.message.text).toContain('[Super-Agent 直通消息 | 工单 T-1');
      expect(outcome!.message.text).toContain('这个其实是支付那个问题');
      expect(outcome!.message.text).not.toContain('#T-1');
    } finally { cleanup(); }
  });

  it('关闭时不介入', () => {
    const { bridge, cleanup } = setup();
    try {
      expect(routeTopicInbound.call(bridge, post('你好'), { allowedUsers: ['alice'] } as any)).toBeNull();
      expect(bridge.state.topicTickets).toBeUndefined();
    } finally { cleanup(); }
  });
});

describe('工单的生命周期（端到端：受理 → 投递 → 继续）', () => {
  function live(options: { sendTopicPost?: (topicId: string, content: string) => Promise<string> } = {}, stateFile?: string) {
    const dir = mkdtempSync(join(tmpdir(), 'wecom-topic-life-'));
    let n = 0;
    const trigger = vi.fn(async (request: any) => ({
      ok: true, triggerId: `t${++n}`, target: { kind: 'turn', sessionId: request.target?.sessionId ?? 's1' },
    }));
    let state: 'completed' | 'running' = 'completed';
    const bridge = new WecomBridge({
      botId: 'bot',
      stateFile: stateFile ?? join(dir, 'state.json'),
      allowedUsers: ['alice'],
      transport: {
        reply: vi.fn(async () => {}),
        send: vi.fn(async () => {}),
        postEmoji: vi.fn(async () => {}),
        replyToTopic: vi.fn(async () => {}),
        ...(options.sendTopicPost ? { sendTopicPost: vi.fn(options.sendTopicPost) } : {}),
      },
      core: {
        trigger,
        result: vi.fn(async () => (state === 'running' ? { ok: true, state: 'running' } : { ok: true, state: 'completed', output: { content: '好了' } })),
        interrupt: vi.fn(async () => {}),
        progress: vi.fn(async () => undefined),
        sends: async (sessionId: string, triggerId: string) => pendingNativeGatewaySends(sessionId, triggerId),
        settleSend: async (sessionId: string, s: { triggerId: string; id: string; outcome: any }) =>
          settleNativeGatewaySend(sessionId, s.triggerId, s.id, s.outcome),
      },
      policy: () => ({ allowedUsers: ['alice'], disableStreamingCard: true, topicAgent: config }),
    } as any);
    return {
      bridge,
      trigger,
      dir,
      running: () => { state = 'running'; },
      ticket: () => bridge.state.topicTickets?.['topic-1']?.[0],
      cleanup: () => rmSync(dir, { recursive: true, force: true }),
    };
  }

  it('任务结束后工单只回写一次，不会每个 tick 都改写状态', async () => {
    const h = live();
    try {
      await h.bridge.receive(post('支付超时'));
      await h.bridge.tick();
      await h.bridge.tick();
      expect(h.ticket()!.status).toBe('done');
      const settledAt = h.ticket()!.updatedAt;
      await new Promise(resolve => setTimeout(resolve, 5));
      await h.bridge.tick();
      await h.bridge.tick();
      expect(h.ticket()!.updatedAt).toBe(settledAt);
    } finally { h.cleanup(); }
  });

  it('在已结束工单的帖子下接着说：工单重新打开，按帖内直通注入 Worker 协议', async () => {
    const h = live();
    try {
      await h.bridge.receive(post('支付超时'));
      await h.bridge.tick();
      await h.bridge.tick();
      expect(h.ticket()!.status).toBe('done');
      await h.bridge.receive(reply('再看下日志'));
      expect(h.ticket()!.status).toBe('open');
      await h.bridge.tick();
      const request = h.trigger.mock.calls.at(-1)![0] as any;
      expect(request.source.requestId).toBe('m-reply-1');
      expect(request.instruction).toContain('<botmux_topic_worker>');
      expect(request.instruction).not.toContain('<botmux_topic_router>');
    } finally { h.cleanup(); }
  });

  it('斜杠命令不建工单', async () => {
    const h = live();
    try {
      await h.bridge.receive(post('/status', 'post-cmd'));
      expect(h.bridge.state.topicTickets?.['topic-1'] ?? []).toEqual([]);
    } finally { h.cleanup(); }
  });

  it('发新帖最多一次：发出之后、落盘之前重启，重放不会再开一帖', async () => {
    let posted = 0;
    // 平台已接受这一帖，但响应还没回来时进程就没了。
    const hanging = live({ sendTopicPost: async () => { posted += 1; return new Promise<string>(() => {}); } });
    try {
      await hanging.bridge.receive(post('排查支付超时'));
      hanging.running();
      await hanging.bridge.tick();
      enqueueNativeGatewaySend({ sessionId: 's1', turnId: 't1', kind: 'topic_post', text: '自包含的任务简报', title: '支付超时' });
      void hanging.bridge.tick();
      await vi.waitFor(() => expect(posted).toBe(1));
      // 重启：同一份 state.json，core 里这条 send 还没结算，下一 tick 会再列出来。
      const restarted = live({ sendTopicPost: async () => { posted += 1; return 'post-new'; } }, join(hanging.dir, 'state.json'));
      restarted.running();
      await restarted.bridge.tick();
      expect(posted).toBe(1);
    } finally { hanging.cleanup(); __resetNativeGatewaySendsForTest(); }
  });
});

describe('工单号只在频道内唯一', () => {
  it('两个频道各有 T-1 时，按频道回写不会改错另一个频道的工单', () => {
    const { bridge, cleanup } = setup();
    try {
      bridge.state.topicTickets = {
        chA: [{ ticketId: 'T-1', topicId: 'chA', postId: 'pA', title: 'A', status: 'running', createdAt: 1, updatedAt: 1, lastRoutedAt: 1 }],
        chB: [{ ticketId: 'T-1', topicId: 'chB', postId: 'pB', title: 'B', status: 'running', createdAt: 1, updatedAt: 1, lastRoutedAt: 1 }],
      };
      const ok = updateTopicTicket.call(bridge, 'T-1', { status: 'done', summary: 'B 的结论' }, 'chB');
      expect(ok).toBe(true);
      expect(bridge.state.topicTickets!.chA[0].status).toBe('running');
      expect(bridge.state.topicTickets!.chA[0].summary).toBeUndefined();
      expect(bridge.state.topicTickets!.chB[0].status).toBe('done');
      expect(bridge.state.topicTickets!.chB[0].summary).toBe('B 的结论');
    } finally { cleanup(); }
  });
});

describe('工单登记不得先于任务把 seen 落盘（崩溃重投不被永久判重）', () => {
  it('路由期不单独 save：媒体在途崩溃后重启，同一事件重投不会判 duplicate', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wecom-topic-f2-'));
    const stateFile = join(dir, 'state.json');
    let resolveDownload: (r: Response) => void = () => {};
    const download = vi.fn(() => new Promise<Response>(res => { resolveDownload = res; })) as unknown as typeof fetch;
    const admissions: string[] = [];
    const imagePost: WecomInboundMessage = {
      messageId: 'm-crash', userId: 'alice', conversationId: 'topic-1', chatType: 'topic', text: '看图',
      topicPostId: 'post-crash',
      attachments: [{ type: 'image', url: 'https://w/img', aesKey: 'k' }],
      replyContext: { requestId: '', topic: { topicId: 'topic-1', postId: 'post-crash' } },
    };
    const bridge = new WecomBridge({
      botId: 'bot', stateFile, allowedUsers: ['alice'],
      onAdmission: (o: any) => admissions.push(o.outcome ?? o),
      transport: { reply: vi.fn(async () => {}), send: vi.fn(async () => {}) },
      core: {
        trigger: vi.fn(async () => ({ ok: true, triggerId: 't1', target: { kind: 'turn', sessionId: 's1' } })),
        result: vi.fn(async () => ({ ok: true, state: 'completed' })),
        interrupt: vi.fn(async () => {}),
      },
      policy: () => ({ allowedUsers: ['alice'], disableStreamingCard: true, topicAgent: config }),
      media: { dir: join(dir, 'media'), download },
    } as any);

    const pending = bridge.receive(imagePost);
    await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(1));
    // 路由期的工单登记不应已经把 seen 写盘（任务尚未建立）。
    if (existsSync(stateFile)) {
      const disk = JSON.parse(readFileSync(stateFile, 'utf8'));
      expect(Object.keys(disk.seen ?? {})).toHaveLength(0);
      expect(Object.keys(disk.tasks ?? {})).toHaveLength(0);
    }

    // 模拟崩溃：不 resolve 下载，用同一 stateFile 起新 bridge 重投同一事件。
    const bridge2 = new WecomBridge({
      botId: 'bot', stateFile, allowedUsers: ['alice'],
      onAdmission: (o: any) => admissions.push(`restart:${o.outcome ?? o}`),
      transport: { reply: vi.fn(async () => {}), send: vi.fn(async () => {}) },
      core: {
        trigger: vi.fn(async () => ({ ok: true })), result: vi.fn(async () => ({ ok: true })), interrupt: vi.fn(async () => {}),
      },
      policy: () => ({ allowedUsers: ['alice'], disableStreamingCard: true, topicAgent: config }),
    } as any);
    await bridge2.receive(imagePost).catch(() => {});
    expect(admissions).not.toContain('restart:duplicate');

    resolveDownload(new Response('x'));
    await pending.catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
});
