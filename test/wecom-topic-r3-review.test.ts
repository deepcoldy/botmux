import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WecomBridge } from '../src/im/wecom/gateway/bridge.js';
import { normalizeWecomTopicAgentConfig } from '../src/im/wecom/config/topic-agent-config.js';
import { renderWecomAskText, renderWecomAskChunks, parseConstrainedTextAnswer, resolveAskFormAliases, wecomAskText, optionIndexAlias, type NativeAskState } from '../src/im/wecom/gateway/native-ask.js';
import { routeTopicInbound, retryPendingTopicWorkers, admitCreatedTopicWorker } from '../src/im/wecom/gateway/bridge/topic-agent.js';
import {
  __resetNativeGatewaySendsForTest,
  enqueueNativeGatewaySend,
  pendingNativeGatewaySends,
  settleNativeGatewaySend,
} from '../src/core/native-gateway-sends.js';
import { WecomDeliveryUncertainError, type WecomInboundMessage } from '../src/im/wecom/protocol/types.js';
import { nativeGrantKey, nativeScope } from '../src/im/wecom/gateway/native-core.js';
import type { NativeGatewayAskSnapshot } from '../src/core/native-gateway-contract.js';

const topicAgent = normalizeWecomTopicAgentConfig({ enabled: true });
const agentConfig = topicAgent.ok ? topicAgent.value! : undefined;

function makeDir() {
  return mkdtempSync(join(tmpdir(), 'wecom-r3-'));
}

function topicMsg(postId: string, messageId: string, text: string, userId = 'alice', replyId?: string): WecomInboundMessage {
  return {
    messageId, userId, conversationId: 'topic-1', chatType: 'topic', text,
    topicPostId: postId,
    ...(replyId ? { topicReplyId: replyId } : {}),
    attachments: [],
    replyContext: { requestId: '', topic: { topicId: 'topic-1', postId, ...(replyId ? { replyId } : {}) } },
  };
}

function bridge(opts: {
  result?: (sid: string, tid: string) => any;
  trigger?: any;
  policy?: () => any;
  transport?: any;
} = {}) {
  const dir = makeDir();
  const trigger = opts.trigger ?? vi.fn(async (req: any) => ({
    ok: true, triggerId: `t-${Math.random().toString(36).slice(2, 7)}`, target: { kind: 'turn', sessionId: req.target?.sessionId ?? 's1' },
  }));
  const result = opts.result ?? vi.fn(async () => ({ ok: true, state: 'completed', output: { content: '答复' } }));
  const interrupt = vi.fn(async () => {});
  const transport = opts.transport ?? {
    reply: vi.fn(async () => {}), send: vi.fn(async () => {}), sendCard: vi.fn(async () => {}),
    postEmoji: vi.fn(async () => {}), replyToTopic: vi.fn(async () => {}),
    sendTopicPost: vi.fn(async () => 'new-post-1'),
  };
  const b = new WecomBridge({
    botId: 'bot', stateFile: join(dir, 'state.json'), allowedUsers: ['alice', 'bob'],
    transport,
    core: { trigger, result, interrupt, asks: undefined, answerAsk: undefined },
    policy: opts.policy ?? (() => ({ allowedUsers: ['alice', 'bob'], disableStreamingCard: true, topicAgent: agentConfig })),
  } as any);
  return { b, trigger, result, interrupt, transport, dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe('R3 P2-10 工单终态聚合', () => {
  it('同帖第二个任务仍在跑时，第一个完成不把工单置 done', async () => {
    const trigger = vi.fn(async (req: any) => ({
      ok: true, triggerId: req.source.requestId === 'm1' ? 't1' : 't2',
      target: { kind: 'turn', sessionId: 's1' },
    }));
    const result = vi.fn(async (_s: string, tid: string) =>
      tid === 't1'
        ? { ok: true, state: 'completed', output: { content: '第一答' } }
        : { ok: true, state: 'running' });
    const h = bridge({ trigger, result });
    try {
      await h.b.receive(topicMsg('p1', 'm1', '第一条'));
      await h.b.receive(topicMsg('p1', 'm2', '第二条', 'bob'));
      await h.b.tick();
      const ticket = h.b.state.topicTickets!['topic-1'][0];
      // t1 已交付、t2 仍 running：工单不能提前 done。
      expect(ticket.status).not.toBe('done');
      const tasks = Object.values(h.b.state.tasks);
      expect(tasks.find(t => t.message.messageId === 'm1')!.delivered).toBe(true);
      expect(tasks.find(t => t.message.messageId === 'm2')!.delivered ?? false).toBe(false);
    } finally { h.cleanup(); }
  });
});

describe('R3 P2-4 epoch 下 topic 共享容器 carry-over', () => {
  it('跨用户回复沿用同帖活动任务的旧 route，不开第二个会话', async () => {
    const policy = () => ({
      allowedUsers: ['alice', 'bob'], disableStreamingCard: true,
      sessionModeEpoch: 'epoch-2', topicAgent: agentConfig,
    });
    const h = bridge({ policy });
    try {
      // Alice 在 epoch-1 建的活动任务，route 含旧 epoch。
      const oldMsg = topicMsg('p1', 'm1', '旧帖', 'alice');
      const oldRoute = JSON.stringify(['topic', 'topic-1', 'p1', 'epoch-1']);
      h.b.state.routes[oldRoute] = 's-old';
      h.b.state.tasks['old-task'] = {
        message: { ...oldMsg }, route: oldRoute, streamId: 'old-task', createdAt: Date.now(),
        delivered: false, revoked: false, request: { target: { sessionId: 's-old' } },
      } as any;
      // Bob 在新 epoch 回复同帖。
      const newMsg = topicMsg('p1', 'm2', 'Bob 的追问', 'bob', 'r2');
      const route = h.b.routeForMessage(newMsg);
      expect(route).toBe(oldRoute);
    } finally { h.cleanup(); }
  });
});

describe('R3 P2-5 peer fallback 期间排队', () => {
  it('前序任务已转 peer 且未结束时，后续任务等待而非派回旧 SID', async () => {
    const h = bridge({ result: vi.fn(async () => ({ ok: true, state: 'running' })) });
    try {
      await h.b.receive(topicMsg('p1', 'm1', '第一条'));
      await h.b.tick();
      const first = Object.values(h.b.state.tasks)[0];
      expect(first.delivered ?? false).toBe(false);
      first.peer = { id: 'peer-bot', requestId: 'handoff_x', sessionId: 's-peer', triggerId: 'tp' };
      // 模拟 peer 仍在执行（未受信的默认 peerCall 会触发权威撤销；这里桩成 running）。
      (h.b as any).peerCall = vi.fn(async () => ({ ok: true, state: 'running' }));
      // route 仍指向旧本地 SID
      h.b.state.routes[first.route] = 's-old';
      await h.b.receive(topicMsg('p1', 'm2', '第二条'));
      await h.b.tick();
      const second = Object.values(h.b.state.tasks).find(t => t.message.messageId === 'm2')!;
      // 第二条尚未派发（无 sessionId/triggerId），等待 peer 终结。
      expect(second.sessionId).toBeUndefined();
      expect(h.trigger).toHaveBeenCalledTimes(1); // 只有第一条
    } finally { h.cleanup(); }
  });
});

describe('R3 P2-6 频道 ask 文本降级', () => {
  it('renderWecomAskText 含问题与 /ask 指引', () => {
    const snapshot = {
      ask: { askId: 'ask-1', nonce: 'n', questions: [{ prompt: '选哪个？', options: [{ key: 'a', label: '甲' }, { key: 'b', label: '乙' }] }] },
      origin: { sessionId: 's1' },
    } as unknown as NativeGatewayAskSnapshot;
    const text = renderWecomAskText(snapshot);
    expect(text).toContain('选哪个？');
    expect(text).toContain('/ask ask-1');
    expect(text).toContain('甲');
  });
});

describe('R3 P1-2 模型建帖后 Worker 闭环', () => {
  afterEach(() => __resetNativeGatewaySendsForTest());

  it('topic_post 成功后为新帖受理确定性 worker 任务并派发', async () => {
    __resetNativeGatewaySendsForTest();
    const dir = makeDir();
    const trigger = vi.fn(async (req: any) => ({
      ok: true, triggerId: 't1', target: { kind: 'turn', sessionId: req.target?.sessionId ?? 's1' },
    }));
    const sendTopicPost = vi.fn(async () => 'new-post-9');
    const b = new WecomBridge({
      botId: 'bot', stateFile: join(dir, 'state.json'), allowedUsers: ['alice'],
      transport: { reply: vi.fn(async () => {}), send: vi.fn(async () => {}), sendCard: vi.fn(async () => {}), replyToTopic: vi.fn(async () => {}), sendTopicPost },
      core: {
        trigger,
        result: vi.fn(async () => ({ ok: true, state: 'running' })),
        interrupt: vi.fn(async () => {}),
        sends: async (sid: string, tid: string) => pendingNativeGatewaySends(sid, tid),
        settleSend: async (sid: string, p: any) => settleNativeGatewaySend(sid, p.triggerId, p.id, p.outcome),
      },
      policy: () => ({ allowedUsers: ['alice'], disableStreamingCard: true, topicAgent: agentConfig }),
    } as any);
    try {
      await b.receive(topicMsg('p1', 'm1', '做个任务'));
      await b.tick();
      const host = Object.values(b.state.tasks)[0];
      enqueueNativeGatewaySend({ sessionId: host.sessionId, turnId: host.triggerId, kind: 'topic_post', text: '自包含简报', title: '标题' });
      await b.tick();
      // synthetic worker 任务入站
      await vi.waitFor(() => expect(
        Object.values(b.state.tasks).some((t: any) => t.message?.messageId === 'topic-worker:topic-1:new-post-9'),
      ).toBe(true));
      await b.tick();
      const worker = Object.values(b.state.tasks).find((t: any) => t.message?.messageId === 'topic-worker:topic-1:new-post-9')!;
      expect(worker.sessionId).toBeTruthy();
      expect(trigger.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(sendTopicPost).toHaveBeenCalledTimes(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('R3 P2-11 topic_post 不确定失败', () => {
  afterEach(() => __resetNativeGatewaySendsForTest());

  it('网络错误（可能已发帖）收口为 uncertain，不标 send_failed', async () => {
    __resetNativeGatewaySendsForTest();
    const dir = makeDir();
    const b = new WecomBridge({
      botId: 'bot', stateFile: join(dir, 'state.json'), allowedUsers: ['alice'],
      transport: {
        reply: vi.fn(async () => {}), send: vi.fn(async () => {}), sendCard: vi.fn(async () => {}),
        replyToTopic: vi.fn(async () => {}),
        sendTopicPost: vi.fn(async () => { throw new WecomDeliveryUncertainError('socket hang up'); }),
      },
      core: {
        trigger: vi.fn(async () => ({ ok: true, triggerId: 't1', target: { kind: 'turn', sessionId: 's1' } })),
        result: vi.fn(async () => ({ ok: true, state: 'running' })),
        interrupt: vi.fn(async () => {}),
        sends: async (sid: string, tid: string) => pendingNativeGatewaySends(sid, tid),
        settleSend: async (sid: string, p: any) => settleNativeGatewaySend(sid, p.triggerId, p.id, p.outcome),
      },
      policy: () => ({ allowedUsers: ['alice'], disableStreamingCard: true, topicAgent: agentConfig }),
    } as any);
    try {
      await b.receive(topicMsg('p1', 'm1', '做个任务'));
      await b.tick();
      const host = Object.values(b.state.tasks)[0];
      const queued = enqueueNativeGatewaySend({ sessionId: host.sessionId, turnId: host.triggerId, kind: 'topic_post', text: '简报' });
      expect(queued.ok).toBe(true);
      await b.tick();
      const settled = Object.values(host.modelSends?.settled ?? {})[0] as any;
      expect(settled.state).toBe('uncertain');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('R4 ask 固定选项文本解析', () => {
  const snap = {
    ask: { askId: 'a1', nonce: 'n', questions: [{
      prompt: '选哪个', allowCustom: false, multiSelect: false,
      options: [{ key: 'opt_a', label: '甲' }, { key: 'opt_b', label: '乙' }],
    }] },
    origin: { sessionId: 's' },
  } as unknown as NativeGatewayAskSnapshot;
  it('字母 A / key / 标签都映射成 choose selections', () => {
    expect(parseConstrainedTextAnswer(snap, 'A')).toEqual([['opt_a']]);
    expect(parseConstrainedTextAnswer(snap, 'opt_b')).toEqual([['opt_b']]);
    expect(parseConstrainedTextAnswer(snap, '乙')).toEqual([['opt_b']]);
  });
  it('多选映射多个 key；无法确定时返回 null 走自由文本', () => {
    const multi = { ask: { questions: [{ ...snap.ask.questions[0], multiSelect: true }] } } as unknown as NativeGatewayAskSnapshot;
    expect(parseConstrainedTextAnswer(multi, 'A,B')).toEqual([['opt_a', 'opt_b']]);
    // 含无法识别的选项时整体返回 null，交回自由文本/让 broker 拒绝，不臆测。
    expect(parseConstrainedTextAnswer(multi, 'A,C')).toBeNull();
    expect(parseConstrainedTextAnswer(snap, '随便写')).toBeNull();
  });
});

describe('R4 P1-2 派发前 stop 守卫', () => {
  it('Dashboard interrupt 后未派发任务不再触发 core.trigger', async () => {
    const h = bridge({ result: vi.fn(async () => ({ ok: true, state: 'running' })) });
    try {
      await h.b.receive(topicMsg('p1', 'm1', '长任务'));
      await h.b.tick();
      await h.b.receive(topicMsg('p1', 'm2', '第二条'));
      const m2 = Object.values(h.b.state.tasks).find((t: any) => t.message.messageId === 'm2')!;
      m2.stopRequested = true; // session-control 对未派发任务只置位
      await h.b.tick();
      expect(h.trigger).toHaveBeenCalledTimes(1);
      expect(m2.result).toBe('任务已停止。');
    } finally { h.cleanup(); }
  });
});

describe('R4 P2-7 终态摘要不被早完成任务覆盖', () => {
  it('最后任务的摘要稳定保留，下一 tick 不回退', async () => {
    const trigger = vi.fn(async (req: any) => ({
      ok: true, triggerId: req.source.requestId === 'm1' ? 't1' : 't2',
      target: { kind: 'turn', sessionId: 's1' },
    }));
    const result = vi.fn(async (_s: string, tid: string) => ({
      ok: true, state: 'completed', output: { content: tid === 't1' ? 'first answer' : 'second answer' },
    }));
    const h = bridge({ trigger, result });
    try {
      await h.b.receive(topicMsg('p1', 'm1', '第一条'));
      await h.b.receive(topicMsg('p1', 'm2', '第二条', 'bob'));
      await h.b.tick(); await h.b.tick();
      const ticket = h.b.state.topicTickets!['topic-1'][0]!;
      expect(ticket.status).toBe('done');
      expect(ticket.summary).toBe('second answer');
      // 再来几个 tick（早完成任务的 auxiliaryCards 会重跑）
      await h.b.tick(); await h.b.tick();
      expect(h.b.state.topicTickets!['topic-1'][0]!.summary).toBe('second answer');
    } finally { h.cleanup(); }
  });
});

describe('R4 P2-3 Worker intent 崩溃恢复', () => {
  it('重启后凭持久化 pendingWorker 幂等补受理', async () => {
    const dir = makeDir();
    const stateFile = join(dir, 'state.json');
    const mkBridge = (sendTopicPost?: any) => new WecomBridge({
      botId: 'bot', stateFile, allowedUsers: ['alice'],
      transport: { reply: vi.fn(async () => {}), send: vi.fn(async () => {}), sendCard: vi.fn(async () => {}), replyToTopic: vi.fn(async () => {}), sendTopicPost: sendTopicPost ?? vi.fn(async () => 'post-r') },
      core: { trigger: vi.fn(async () => ({ ok: true, triggerId: 't', target: { kind: 'turn', sessionId: 's' } })), result: vi.fn(async () => ({ ok: true, state: 'running' })), interrupt: vi.fn(async () => {}) },
      policy: () => ({ allowedUsers: ['alice'], disableStreamingCard: true, topicAgent: agentConfig }),
    } as any);
    // 桥 A：直接构造一张带 pendingWorker 的工单并落盘。
    const bA = mkBridge();
    bA.state.topicTickets = { 'topic-1': [{
      ticketId: 'T-9', topicId: 'topic-1', postId: 'post-r', title: 't', status: 'open',
      createdAt: 1, updatedAt: 1, lastRoutedAt: 1,
      pendingWorker: { brief: '恢复简报', ownerUserId: 'alice' },
    }] };
    bA.save();
    // 桥 B：同一 stateFile 重启，构造函数应恢复受理。
    const bB = mkBridge();
    try {
      await vi.waitFor(() => expect(
        Object.values(bB.state.tasks).some((t: any) => t.message?.messageId === 'topic-worker:topic-1:post-r'),
      ).toBe(true));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('R5 P1-1 synthetic Worker 不执行真人命令', () => {
  it('brief 里的 /grant 只成为任务文本，不写权限、不触发命令', async () => {
    const h = bridge();
    try {
      const msg: WecomInboundMessage = {
        ...topicMsg('p1', 'topic-worker:topic-1:p1', '/grant another-user operate'),
        syntheticWorker: true,
      };
      await h.b.receive(msg);
      const grantKeys = Object.keys(h.b.state.native?.grants ?? {});
      expect(grantKeys).toHaveLength(0);
      const task = Object.values(h.b.state.tasks).find(t => t.message.messageId === msg.messageId);
      expect(task).toBeTruthy();
      // 任务文本原样保留（含 /grant），交给 CLI 而不是网关命令层。
      expect(task!.message.text).toBe('/grant another-user operate');
    } finally { h.cleanup(); }
  });
});

describe('R5 P1-2 丢响应后的 stop 走幂等恢复而非本地吞掉', () => {
  it('首次 trigger 网络失败（响应可能已到 core）后 stop：用同一幂等键重放找回标识', async () => {
    const trigger = vi.fn()
      .mockRejectedValueOnce(new Error('response lost'))
      .mockResolvedValueOnce({ ok: true, triggerId: 't1', target: { kind: 'turn', sessionId: 's1' } });
    const h = bridge({ trigger, result: vi.fn(async () => ({ ok: true, state: 'running' })) });
    try {
      await h.b.receive(topicMsg('p1', 'm1', '任务'));
      await h.b.tick().catch(() => {}); // 第一次派发响应丢失
      const task = Object.values(h.b.state.tasks)[0]!;
      expect(task.dispatchAttempted).toBe(true);
      expect(task.triggerId).toBeUndefined();
      task.stopRequested = true; // stop / Dashboard interrupt
      await h.b.tick().catch(() => {});
      // 重放同一请求（幂等键），找回 t1 后由 followTurn 中断，而不是本地直接结算。
      expect(trigger).toHaveBeenCalledTimes(2);
      expect(trigger.mock.calls[1]![0]).toEqual(trigger.mock.calls[0]![0]);
      expect(h.interrupt).toHaveBeenCalledWith('s1', 't1');
    } finally { h.cleanup(); }
  });
});

describe('R5 P2-4 多问题固定选项', () => {
  const multi = {
    ask: { askId: 'a', nonce: 'n', questions: [
      { prompt: 'q0', allowCustom: false, multiSelect: false, options: [{ key: 'a0', label: '甲' }, { key: 'b0', label: '乙' }] },
      { prompt: 'q1', allowCustom: false, multiSelect: false, options: [{ key: 'a1', label: '丙' }, { key: 'b1', label: '丁' }] },
    ] },
    origin: { sessionId: 's' },
  } as unknown as NativeGatewayAskSnapshot;
  it('A,C 按位置映射两题 selections', () => {
    expect(parseConstrainedTextAnswer(multi, 'A,B')).toEqual([['a0'], ['b1']]);
  });
});

describe('R6 混合题型 ask 与 interrupted DONE', () => {
  it('custom:true + fixed 两题都选合法选项时按位置映射 choose', () => {
    const mixed = {
      ask: { askId: 'm', nonce: 'n', questions: [
        { prompt: '可自定义', allowCustom: true, multiSelect: false, options: [{ key: 'c0', label: '甲' }] },
        { prompt: '受限', allowCustom: false, multiSelect: false, options: [{ key: 'f0', label: '乙' }, { key: 'f1', label: '丙' }] },
      ] },
      origin: { sessionId: 's' },
    } as unknown as NativeGatewayAskSnapshot;
    expect(parseConstrainedTextAnswer(mixed, 'A,B')).toEqual([['c0'], ['f1']]);
  });

  it('interrupted/stopped 的回复不贴 DONE 表情', async () => {
    const h = bridge({ result: vi.fn(async () => ({ ok: true, state: 'interrupted' })) });
    try {
      // 帖下回复（带 replyId），core 终态 interrupted。
      await h.b.receive(topicMsg('p1', 'm1', '回复内容', 'alice', 'r1'));
      await h.b.tick(); await h.b.tick();
      const emojiCalls = (h.transport.postEmoji as any).mock.calls;
      const doneCalls = emojiCalls.filter((c: any) => c[1] === 3); // WECOM_TOPIC_EMOJI_DONE
      expect(doneCalls).toHaveLength(0);
    } finally { h.cleanup(); }
  });
});

describe('R6 复审修复', () => {
  it('多选 A+B 与多题 A+B,C 都能解析', () => {
    const multi = { ask: { askId: 'm', nonce: 'n', questions: [
      { prompt: 'q0', allowCustom: false, multiSelect: true, options: [{ key: 'a0', label: '甲' }, { key: 'b0', label: '乙' }] },
      { prompt: 'q1', allowCustom: false, multiSelect: false, options: [{ key: 'a1', label: '丙' }, { key: 'b1', label: '丁' }, { key: 'c1', label: '戊' }] },
    ] }, origin: { sessionId: 's' } } as unknown as NativeGatewayAskSnapshot;
    expect(parseConstrainedTextAnswer(multi, 'A+B,C')).toEqual([['a0', 'b0'], ['c1']]);
  });

  it('超长题干截断后仍完整保留 /ask 指令', () => {
    const snap = { ask: { askId: 'ASK9', nonce: 'n', questions: [
      { prompt: '很'.repeat(3000), allowCustom: false, multiSelect: false, options: [{ key: 'a', label: '甲' }] },
    ] }, origin: { sessionId: 's' } } as unknown as NativeGatewayAskSnapshot;
    const text = renderWecomAskText(snap);
    expect(text).toContain('/ask ASK9');
    expect(text.length).toBeLessThanOrEqual(4000);
  });

  it('synthetic brief 以 #T-N 开头也固定在本帖，不改派', () => {
    const { b, cleanup } = bridge();
    try {
      b.state.topicTickets = { 'topic-1': [
        { ticketId: 'T-1', topicId: 'topic-1', postId: 'post-old', title: '旧', status: 'open', createdAt: 1, updatedAt: 1, lastRoutedAt: 1 },
        { ticketId: 'T-2', topicId: 'topic-1', postId: 'post-new', title: '新', status: 'open', createdAt: 2, updatedAt: 2, lastRoutedAt: 2 },
      ] };
      const msg: WecomInboundMessage = {
        ...topicMsg('post-new', 'topic-worker:topic-1:post-new', '#T-1 continue'),
        syntheticWorker: true,
      };
      const out = routeTopicInbound.call(b, msg, { topicAgent: agentConfig } as any);
      expect(out).not.toBeNull();
      expect(out!.message.topicPostId).toBe('post-new');
      expect(out!.message.conversationId).toBe('topic-1');
      expect(out!.contextBlock).toContain('<botmux_topic_worker>');
    } finally { cleanup(); }
  });

  it('跨频道 #T-N 解析到 worker 频道工单（全局 ID）', () => {
    const { b, cleanup } = bridge();
    try {
      b.state.topicTickets = {
        entry: [{ ticketId: 'T-1', topicId: 'entry', postId: 'pe', title: '入口旧单', status: 'done', createdAt: 1, updatedAt: 1, lastRoutedAt: 1 }],
        worker: [{ ticketId: 'T-2', topicId: 'worker', postId: 'pw', title: '工单单', status: 'open', createdAt: 2, updatedAt: 2, lastRoutedAt: 2 }],
      };
      const cfg = normalizeWecomTopicAgentConfig({ enabled: true, entryTopicIds: ['entry'], workerTopicId: 'worker' });
      const agent = cfg.ok ? cfg.value! : agentConfig;
      const msg: WecomInboundMessage = {
        ...topicMsg('pe', 'm1', '#T-2 继续'), conversationId: 'entry',
      };
      const out = routeTopicInbound.call(b, msg, { topicAgent: agent } as any);
      expect(out).not.toBeNull();
      expect(out!.message.conversationId).toBe('worker');
      expect(out!.message.topicPostId).toBe('pw');
    } finally { cleanup(); }
  });
});

describe('R8 显式标签优先于同帖 F3', () => {
  it('A/T-1 与 B/T-2 同时活跃，A 内 #T-2 改投 B 帖', () => {
    const { b, cleanup } = bridge();
    try {
      b.state.topicTickets = {
        A: [{ ticketId: 'T-1', topicId: 'A', postId: 'post-A', title: 'A', status: 'open', createdAt: 1, updatedAt: 1, lastRoutedAt: 1 }],
        B: [{ ticketId: 'T-2', topicId: 'B', postId: 'post-B', title: 'B', status: 'open', createdAt: 2, updatedAt: 2, lastRoutedAt: 2 }],
      };
      const cfg = normalizeWecomTopicAgentConfig({ enabled: true });
      const agent = cfg.ok ? cfg.value! : agentConfig;
      const msg: WecomInboundMessage = {
        ...topicMsg('post-A', 'm1', '#T-2 continue'), conversationId: 'A',
      };
      const out = routeTopicInbound.call(b, msg, { topicAgent: agent } as any);
      expect(out).not.toBeNull();
      expect(out!.message.conversationId).toBe('B');
      expect(out!.message.topicPostId).toBe('post-B');
    } finally { cleanup(); }
  });
});

describe('R9 P2-3 proactive 分片 uncertain 不重放', () => {
  function proactiveTask(resultText: string) {
    const dir = makeDir();
    const reply = vi.fn(async () => { throw new WecomDeliveryUncertainError('response lost'); });
    const b = new WecomBridge({
      botId: 'bot', stateFile: join(dir, 'state.json'), allowedUsers: ['alice'],
      transport: { reply, send: vi.fn(async () => {}), sendCard: vi.fn(async () => {}), postEmoji: vi.fn(async () => {}) },
      core: { trigger: vi.fn(), result: vi.fn(), interrupt: vi.fn(async () => {}) },
      policy: () => ({ allowedUsers: ['alice'], disableStreamingCard: true, topicAgent: agentConfig }),
    } as any);
    const msg = topicMsg('p1', 'm1', '答案', 'alice', 'r1');
    b.state.tasks.k1 = {
      message: msg, route: 'R', streamId: 'k1', createdAt: Date.now(),
      request: { target: { sessionId: 's1' } },
      sessionId: 's1', triggerId: 't1',
      result: resultText, proactive: true,
    } as any;
    b.save();
    return { b, reply, dir };
  }

  it('单分片 uncertain 后任务收口，后续 tick 不重发同一全文', async () => {
    const { b, reply, dir } = proactiveTask('答案全文');
    try {
      await b.tick();
      expect(b.state.tasks.k1.delivered).toBe(true);
      const hits = () => reply.mock.calls.filter((c: any) => String(c[1]).includes('答案全文'));
      expect(hits()).toHaveLength(1); // 第一次尝试（uncertain），不重放
      reply.mockImplementation(async () => {});
      await b.tick();
      await b.tick();
      expect(hits()).toHaveLength(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('多分片的首片 uncertain：跳过首片但后续分片仍投递', async () => {
    // >3000 字节，确保 splitWecomText 产出至少 2 片。
    const long = '甲乙丙丁'.repeat(1000);
    const { b, reply, dir } = proactiveTask(long);
    try {
      await b.tick();
      expect(b.state.tasks.k1.delivered).toBe(true);
      // 每片恰好尝试一次（首片 uncertain 计一次），没有任何分片被重发。
      expect(reply.mock.calls.length).toBeGreaterThanOrEqual(2);
      const nextPart = b.state.tasks.k1.nextPart;
      expect(nextPart).toBeGreaterThanOrEqual(reply.mock.calls.length);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('R9 P2-2/P2-4 pendingWorker 配置守卫与运行中重试', () => {
  function pendingTicket(ownerUserId = 'alice'): any {
    return {
      ticketId: 'T-9', topicId: 'topic-1', postId: 'post-r', title: 't', status: 'open',
      createdAt: 1, updatedAt: 1, lastRoutedAt: 1,
      pendingWorker: { brief: '恢复简报', ownerUserId },
    };
  }

  it('topicAgent 关闭时重启不启动 Worker，intent 保留', async () => {
    const dir = makeDir();
    const stateFile = join(dir, 'state.json');
    const mk = (topicAgent: any) => new WecomBridge({
      botId: 'bot', stateFile, allowedUsers: ['alice'],
      transport: { reply: vi.fn(async () => {}), send: vi.fn(async () => {}), sendCard: vi.fn(async () => {}), replyToTopic: vi.fn(async () => {}), sendTopicPost: vi.fn(async () => 'p') },
      core: { trigger: vi.fn(async () => ({ ok: true, triggerId: 't', target: { kind: 'turn', sessionId: 's' } })), result: vi.fn(async () => ({ ok: true, state: 'running' })), interrupt: vi.fn(async () => {}) },
      policy: () => ({ allowedUsers: ['alice'], disableStreamingCard: true, topicAgent }),
    } as any);
    const bA = mk(agentConfig);
    bA.state.topicTickets = { 'topic-1': [pendingTicket()] };
    bA.save();
    const bB = mk(null);
    try {
      await bB.tick();
      await bB.tick();
      expect(Object.values(bB.state.tasks)).toHaveLength(0);
      // 重新启用后仍可恢复：intent 没有被删除。
      expect(bB.state.topicTickets!['topic-1'][0].pendingWorker).toBeTruthy();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('频道不在 entryTopicIds 白名单时不恢复 Worker', async () => {
    const dir = makeDir();
    const stateFile = join(dir, 'state.json');
    const cfg = normalizeWecomTopicAgentConfig({ enabled: true, entryTopicIds: ['other'] });
    const agent = cfg.ok ? cfg.value! : null;
    const mk = () => new WecomBridge({
      botId: 'bot', stateFile, allowedUsers: ['alice'],
      transport: { reply: vi.fn(async () => {}), send: vi.fn(async () => {}), sendCard: vi.fn(async () => {}) },
      core: { trigger: vi.fn(), result: vi.fn(), interrupt: vi.fn(async () => {}) },
      policy: () => ({ allowedUsers: ['alice'], disableStreamingCard: true, topicAgent: agent }),
    } as any);
    const bA = mk();
    bA.state.topicTickets = { 'topic-1': [pendingTicket()] };
    bA.save();
    const bB = mk();
    try {
      await bB.tick();
      expect(Object.values(bB.state.tasks)).toHaveLength(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('额度从 0 恢复到 10 后，连续 tick 自动受理，无需重启', async () => {
    const dir = makeDir();
    const stateFile = join(dir, 'state.json');
    const reply = vi.fn(async () => {});
    const mk = () => new WecomBridge({
      botId: 'bot', stateFile, allowedUsers: ['alice'],
      transport: { reply, send: vi.fn(async () => {}), sendCard: vi.fn(async () => {}), replyToTopic: vi.fn(async () => {}), sendTopicPost: vi.fn(async () => 'p') },
      core: {
        trigger: vi.fn(async () => ({ ok: true, triggerId: 'tw', target: { kind: 'turn', sessionId: 's' } })),
        result: vi.fn(async () => ({ ok: true, state: 'running' })),
        interrupt: vi.fn(async () => {}),
      },
      policy: () => ({ allowedUsers: ['alice'], disableStreamingCard: true, topicAgent: agentConfig }),
    } as any);
    const gkey = nativeGrantKey('carol', nativeScope({ chatType: 'topic', conversationId: 'topic-1' }));
    const bA = mk();
    bA.state.topicTickets = { 'topic-1': [pendingTicket('carol')] };
    bA.state.native!.grants[gkey] = {
      userId: 'carol', scope: 'topic:topic-1', rights: 'operate',
      expiresAt: Date.now() + 3_600_000, limit: 0, used: 0, revision: 1,
    };
    bA.save();
    const b = mk();
    try {
      // 构造恢复的首次受理撞上 quota=0：发出一次拒绝提示，且没有任务。
      await vi.waitFor(() => expect(reply.mock.calls.some((c: any) => c[1] === '当前对话额度已用完。')).toBe(true));
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(Object.values(b.state.tasks)).toHaveLength(0);
      // 条件恢复（同进程提高额度），不重启，连续 tick。
      b.state.native!.grants[gkey].limit = 10;
      let worker: any;
      for (let i = 0; i < 12 && !(worker?.sessionId); i++) {
        await b.tick();
        await new Promise(resolve => setTimeout(resolve, 5));
        worker = Object.values(b.state.tasks).find((t: any) => t.message?.messageId === 'topic-worker:topic-1:post-r');
      }
      expect(worker).toBeTruthy();
      expect(worker.sessionId).toBeTruthy();
      expect(b.state.topicTickets!['topic-1'][0].pendingWorker).toBeUndefined();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('R9 P2-1/P2-5 宿主撤销回退与 absorbed 摘要', () => {
  function absorbedPair(opts: { hostRevoked?: boolean; hostRunning?: boolean; hostFailed?: boolean; hostInterrupted?: boolean; hostSilent?: boolean; summary?: boolean } = {}) {
    const dir = makeDir();
    const reply = vi.fn(async () => {});
    const result = vi.fn(async (_sid: string, tid: string) => {
      if (tid === 't-member') {
        return { ok: true, state: 'completed', output: { content: '合并答复正文' }, absorbedIntoTurnId: 't-host' };
      }
      if (opts.hostRunning) return { ok: true, state: 'running' };
      if (opts.hostFailed) return { ok: true, state: 'failed' };
      if (opts.hostInterrupted) return { ok: true, state: 'interrupted' };
      if (opts.hostSilent) return { ok: true, state: 'completed', output: { content: '' } };
      return { ok: true, state: 'completed', output: { content: '合并答复正文' } };
    });
    const b = new WecomBridge({
      botId: 'bot', stateFile: join(dir, 'state.json'), allowedUsers: ['alice', 'bob'],
      transport: { reply, send: vi.fn(async () => {}), sendCard: vi.fn(async () => {}), postEmoji: vi.fn(async () => {}) },
      core: { trigger: vi.fn(), result, interrupt: vi.fn(async () => {}) },
      policy: () => ({
        allowedUsers: ['alice', 'bob'], disableStreamingCard: true, topicAgent: agentConfig,
        ...(opts.summary ? { summaryMemory: true } : {}),
      }),
    } as any);
    const hostMsg = topicMsg('p1', 'm1', 'Alice 的问题', 'alice');
    const memberMsg = topicMsg('p1', 'm2', 'Bob 的追问', 'bob', 'r2');
    b.state.tasks.host = {
      message: hostMsg, route: 'R', streamId: 'host', createdAt: Date.now(),
      request: { target: { sessionId: 's1' } }, sessionId: 's1', triggerId: 't-host',
      ...(opts.hostRevoked ? { revoked: true, delivered: true } : {}),
      ...(opts.summary ? { workingDirectory: dir } : {}),
    } as any;
    b.state.tasks.member = {
      message: opts.summary ? { ...memberMsg, text: '/summary' } : memberMsg,
      route: 'R', streamId: 'member', createdAt: Date.now(),
      request: { target: { sessionId: 's1' } }, sessionId: 's1', triggerId: 't-member',
      ...(opts.summary ? { workingDirectory: dir } : {}),
    } as any;
    b.save();
    return { b, reply, dir };
  }

  it('宿主已撤销：被吸收者仍收到合并答复（不被无条件吞掉）', async () => {
    const { b, reply, dir } = absorbedPair({ hostRevoked: true });
    try {
      await b.tick();
      const toBob = reply.mock.calls.filter((c: any) => c[0]?.messageId === 'm2');
      expect(toBob.some((c: any) => String(c[1]).includes('合并答复正文'))).toBe(true);
      expect(b.state.tasks.member.delivered).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('宿主正常投递：被吸收者不重复收到答复，只收口', async () => {
    const { b, reply, dir } = absorbedPair();
    try {
      await b.tick();
      const toBob = reply.mock.calls.filter((c: any) => c[0]?.messageId === 'm2'
        && String(c[1]).includes('合并答复正文'));
      expect(toBob).toHaveLength(0);
      expect(b.state.tasks.member.delivered).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('宿主当 tick 仍在跑：成员等待；宿主随后撤销，下一 tick 回退投递', async () => {
    const { b, reply, dir } = absorbedPair({ hostRunning: true });
    try {
      await b.tick();
      expect(b.state.tasks.member.delivered ?? false).toBe(false);
      expect(reply.mock.calls.some((c: any) => c[0]?.messageId === 'm2')).toBe(false);
      // 真实撤销路径（access.revoke）会同时置 revoked+delivered。
      b.revoke(b.state.tasks.host);
      await b.tick();
      const toBob = reply.mock.calls.filter((c: any) => c[0]?.messageId === 'm2');
      expect(toBob.some((c: any) => String(c[1]).includes('合并答复正文'))).toBe(true);
      expect(b.state.tasks.member.delivered).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('宿主已先投递合并答复后才被撤销：成员不重复发', async () => {
    const { b, reply, dir } = absorbedPair();
    try {
      await b.tick(); // 宿主正常投递，成员静默收口
      expect(b.state.tasks.host.answerDelivered).toBe(true);
      // 投递完成后宿主再被撤销（revoke 会把 delivered 置 true）。
      b.state.tasks.host.revoked = true;
      b.save();
      await b.tick();
      const toBobAnswer = reply.mock.calls.filter((c: any) => c[0]?.messageId === 'm2'
        && String(c[1]).includes('合并答复正文'));
      expect(toBobAnswer).toHaveLength(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('宿主 answerDelivered 与 revoked 同时存在但成员尚未收口：仍按已投递抑制', async () => {
    const { b, reply, dir } = absorbedPair({ hostRevoked: true });
    try {
      // 宿主确实发过合并答复（answerDelivered），之后才被撤销。
      b.state.tasks.host.answerDelivered = true;
      b.save();
      await b.tick();
      const toBobAnswer = reply.mock.calls.filter((c: any) => c[0]?.messageId === 'm2'
        && String(c[1]).includes('合并答复正文'));
      expect(toBobAnswer).toHaveLength(0);
      expect(b.state.tasks.member.delivered).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('被吸收的 /summary 用真实合并输出写摘要记忆（非空串）', async () => {
    const { b, dir } = absorbedPair({ summary: true });
    try {
      await b.tick();
      const memory = b.state.summaryMemoryByRoute?.R;
      expect(memory).toBeTruthy();
      expect(memory!.content).toBe('合并答复正文');
      const fs = await import('node:fs');
      const path = await import('node:path');
      const file = path.join(dir, '.botmux', 'wecom-summary.md');
      expect(fs.existsSync(file)).toBe(true);
      expect(fs.readFileSync(file, 'utf8')).toContain('合并答复正文');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('宿主 failed 且已投递失败文案（answerDelivered）：成员仍回退收到合并答复', async () => {
    const { b, reply, dir } = absorbedPair({ hostFailed: true });
    try {
      await b.tick();
      // 宿主发的是失败状态文案，不是合并答复。
      const toAlice = reply.mock.calls.filter((c: any) => c[0]?.messageId === 'm1');
      expect(toAlice.some((c: any) => String(c[1]).includes('任务失败'))).toBe(true);
      // 成员不能被宿主的 answerDelivered 抢先抑制。
      const toBob = reply.mock.calls.filter((c: any) => c[0]?.messageId === 'm2');
      expect(toBob.some((c: any) => String(c[1]).includes('合并答复正文'))).toBe(true);
      expect(b.state.tasks.member.delivered).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('silent 宿主（delivered 但未发任何答复）：成员回退收到合并答复', async () => {
    const { b, reply, dir } = absorbedPair({ hostSilent: true });
    try {
      await b.tick();
      expect(b.state.tasks.host.silent).toBe(true);
      expect(b.state.tasks.host.answerDelivered).toBeUndefined();
      const toAlice = reply.mock.calls.filter((c: any) => c[0]?.messageId === 'm1');
      // 宿主静默：没有任何正文发出。
      expect(toAlice.some((c: any) => String(c[1]).includes('合并答复正文'))).toBe(false);
      // 成员不能因宿主 delivered=true 被吞。
      const toBob = reply.mock.calls.filter((c: any) => c[0]?.messageId === 'm2');
      expect(toBob.some((c: any) => String(c[1]).includes('合并答复正文'))).toBe(true);
      expect(b.state.tasks.member.delivered).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('interrupted 宿主只发停止文案：成员回退收到自己的合并答复', async () => {
    const { b, reply, dir } = absorbedPair({ hostInterrupted: true });
    try {
      await b.tick();
      expect(b.state.tasks.host.turnTerminalState).toBe('interrupted');
      const toAlice = reply.mock.calls.filter((c: any) => c[0]?.messageId === 'm1');
      expect(toAlice.some((c: any) => String(c[1]).includes('任务已停止'))).toBe(true);
      const toBob = reply.mock.calls.filter((c: any) => c[0]?.messageId === 'm2');
      // 成员拿到的是合并正文，不是宿主的停止文案，且不被抑制。
      expect(toBob.some((c: any) => String(c[1]).includes('合并答复正文'))).toBe(true);
      expect(toBob.some((c: any) => String(c[1]).includes('任务已停止'))).toBe(false);
      expect(b.state.tasks.member.delivered).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('成员吸收时 output 为空：回退读取已完成宿主的迟到 result', async () => {
    const dir = makeDir();
    const reply = vi.fn(async () => {});
    const b = new WecomBridge({
      botId: 'bot', stateFile: join(dir, 'state.json'), allowedUsers: ['alice', 'bob'],
      transport: { reply, send: vi.fn(async () => {}), sendCard: vi.fn(async () => {}), postEmoji: vi.fn(async () => {}) },
      core: { trigger: vi.fn(), result: vi.fn(), interrupt: vi.fn(async () => {}) },
      policy: () => ({ allowedUsers: ['alice', 'bob'], disableStreamingCard: true, topicAgent: agentConfig }),
    } as any);
    b.state.tasks.host = {
      message: topicMsg('p1', 'm1', 'Alice', 'alice'), route: 'R', streamId: 'host', createdAt: Date.now(),
      request: { target: { sessionId: 's1' } }, sessionId: 's1', triggerId: 't-host',
      turnTerminalState: 'completed', result: '宿主迟到合并答复', answerDelivered: false,
      revoked: true, delivered: true, // 宿主投递前失权 revoke
    } as any;
    b.state.tasks.member = {
      message: topicMsg('p1', 'm2', 'Bob', 'bob', 'r2'), route: 'R', streamId: 'member', createdAt: Date.now(),
      request: { target: { sessionId: 's1' } }, sessionId: 's1', triggerId: 't-member',
      absorbedIntoTurnId: 't-host', absorbedOutput: '', result: '', silent: true,
    } as any;
    b.save();
    try {
      await b.tick();
      const toBob = reply.mock.calls.filter((c: any) => c[0]?.messageId === 'm2');
      expect(toBob.some((c: any) => String(c[1]).includes('宿主迟到合并答复'))).toBe(true);
      expect(b.state.tasks.member.delivered).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('R9 P3 Worker intent 健壮性', () => {
  it('receive 同步抛错不泄漏 in-flight 标记，后续扫描仍可重试', async () => {
    const dir = makeDir();
    const stateFile = join(dir, 'state.json');
    const b = new WecomBridge({
      botId: 'bot', stateFile, allowedUsers: ['alice'],
      transport: { reply: vi.fn(async () => {}), send: vi.fn(async () => {}), sendCard: vi.fn(async () => {}) },
      core: { trigger: vi.fn(), result: vi.fn(), interrupt: vi.fn(async () => {}) },
      policy: () => ({ allowedUsers: ['alice'], disableStreamingCard: true, topicAgent: agentConfig }),
    } as any);
    b.state.topicTickets = { 'topic-1': [{
      ticketId: 'T-9', topicId: 'topic-1', postId: 'post-r', title: 't', status: 'open',
      createdAt: 1, updatedAt: 1, lastRoutedAt: 1,
      pendingWorker: { brief: '简报', ownerUserId: 'alice' },
    }] };
    const syncThrow = vi.fn(() => { throw new Error('policy unreadable'); });
    b.receive = syncThrow as any;
    try {
      expect(() => retryPendingTopicWorkers.call(b)).not.toThrow();
      expect(b.workerIntentInFlight.size).toBe(0);
      expect(syncThrow).toHaveBeenCalledTimes(1);
      // 标记已清：下一次扫描再次尝试（没有被永久短路）。
      expect(() => retryPendingTopicWorkers.call(b)).not.toThrow();
      expect(syncThrow).toHaveBeenCalledTimes(2);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('R11 P2-4 单字母 key 不被位置别名抢占', () => {
  it("选项 [{key:'b'},{key:'a'}] 时回答 a 精确命中 key=a", () => {
    const snap = {
      ask: { askId: 'A1', nonce: 'n', questions: [{
        prompt: '选', allowCustom: false, multiSelect: false,
        options: [{ key: 'b', label: '乙' }, { key: 'a', label: '甲' }],
      }] },
      origin: { sessionId: 's', turnId: 't' },
    } as unknown as NativeGatewayAskSnapshot;
    expect(parseConstrainedTextAnswer(snap, 'a')).toEqual([['a']]);
    // 位置别名 A 仍映射第一项 key=b（精确 key 未命中 A 时回退）。
    expect(parseConstrainedTextAnswer(snap, 'A')).toEqual([['b']]);
  });
});

describe('R11 P2-7/P3-8 ask UTF-8 字节分片与 >26 选项', () => {
  it('六道 600 字中文题干分片后每片 ≤3000 字节，/ask 指令完整在末片且题干不丢', () => {
    const snap = {
      ask: { askId: 'LONG', nonce: 'n', questions: Array.from({ length: 6 }, (_, i) => ({
        prompt: `题${i}：${'很'.repeat(600)}`, allowCustom: false, multiSelect: false,
        options: [{ key: `k${i}`, label: `选项${i}` }],
      })) },
      origin: { sessionId: 's', turnId: 't' },
    } as unknown as NativeGatewayAskSnapshot;
    const chunks = renderWecomAskChunks(snap);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(Buffer.byteLength(c, "utf8")).toBeLessThanOrEqual(2900);
    }
    expect(chunks[chunks.length - 1]).toContain('/ask LONG');
    const all = chunks.join('\n');
    for (let i = 0; i < 6; i++) expect(all).toContain(`题${i}：`);
  });

  it('30 个选项全部出现在分片中，第 27 项起用 key 且可被解析选中', () => {
    const options = Array.from({ length: 30 }, (_, i) => ({ key: `opt${i}`, label: `选项${i}` }));
    const snap = {
      ask: { askId: 'MANY', nonce: 'n', questions: [{
        prompt: '选一个', allowCustom: false, multiSelect: false, options,
      }] },
      origin: { sessionId: 's', turnId: 't' },
    } as unknown as NativeGatewayAskSnapshot;
    const chunks = renderWecomAskChunks(snap);
    const all = chunks.join('\n');
    expect(all).toContain('opt29');
    expect(all).toContain('opt26');
    expect(chunks[chunks.length - 1]).toContain('/ask MANY');
    for (const c of chunks) expect(Buffer.byteLength(c, "utf8")).toBeLessThanOrEqual(2900);
    expect(parseConstrainedTextAnswer(snap, 'opt29')).toEqual([['opt29']]);
    expect(parseConstrainedTextAnswer(snap, 'opt0')).toEqual([['opt0']]);
  });

  it('合法超长第 27 项 key 用紧凑 #序号 别名，分片不超 3000 字节且别名可逆', () => {
    const longKey = `k${'x'.repeat(3004)}`;
    const options = [
      ...Array.from({ length: 26 }, (_, i) => ({ key: `o${i}`, label: `L${i}` })),
      { key: longKey, label: '超长项' },
    ];
    const snap = {
      ask: { askId: 'LONGKEY', nonce: 'n', questions: [{
        prompt: '选', allowCustom: false, multiSelect: false, options,
      }] },
      origin: { sessionId: 's', turnId: 't' },
    } as unknown as NativeGatewayAskSnapshot;
    const chunks = renderWecomAskChunks(snap);
    for (const c of chunks) {
      expect(Buffer.byteLength(c, "utf8")).toBeLessThanOrEqual(2900);
    }
    const all = chunks.join('\n');
    // 超长 key 不被原样拼进分片（会撑破上限），改为 #27 别名。
    expect(all).not.toContain(longKey);
    expect(all).toContain('#27');
    expect(chunks[chunks.length - 1]).toContain('/ask LONGKEY');
    // 别名与裸序号解析：只有显式 #27 映射回真实长 key；裸 27 保留为自由文本。
    expect(parseConstrainedTextAnswer(snap, '#27')).toEqual([[longKey]]);
    expect(parseConstrainedTextAnswer(snap, '27')).toBeNull();
  });

  it('allowCustom 题的裸数字答案不被位置/序号别名吞成选项', () => {
    const snap = {
      ask: { askId: 'NUM', nonce: 'n', questions: [{
        prompt: '数量？', allowCustom: true, multiSelect: false,
        options: [{ key: 'yes', label: '是' }, { key: 'no', label: '否' }],
      }] },
      origin: { sessionId: 's', turnId: 't' },
    } as unknown as NativeGatewayAskSnapshot;
    // 裸 1 不是 A-Z、也不是 #N，无法映射成 choose → 交回 text（数字自由答案）。
    expect(parseConstrainedTextAnswer(snap, '1')).toBeNull();
    // 显式 #1 仍可选第一项。
    expect(parseConstrainedTextAnswer(snap, '#1')).toEqual([['yes']]);
  });
});

describe('R11 P2-2 显式标签不得改投到配置排除的频道', () => {
  it('仅允许 A/W 时，A 内 #T-2 指向 excluded B 的工单不改写', () => {
    const { b, cleanup } = bridge();
    try {
      const cfg = normalizeWecomTopicAgentConfig({ enabled: true, entryTopicIds: ['A', 'W'] });
      const agent = cfg.ok ? cfg.value! : agentConfig;
      b.state.topicTickets = {
        A: [{ ticketId: 'T-1', topicId: 'A', postId: 'pA', title: 'A', status: 'open', ownerUserId: 'alice', createdAt: 1, updatedAt: 1, lastRoutedAt: 1 }],
        B: [{ ticketId: 'T-2', topicId: 'B', postId: 'pB', title: 'B', status: 'open', ownerUserId: 'bob', createdAt: 1, updatedAt: 1, lastRoutedAt: 1 }],
      };
      const msg = { ...topicMsg('pA', 'm1', '#T-2 continue'), conversationId: 'A' };
      const out = routeTopicInbound.call(b, msg, { topicAgent: agent } as any);
      // 未改投到 B：要么留在 A（router/passthrough A 帖），消息坐标仍是 pA/A。
      expect(out).not.toBeNull();
      expect(out!.message.conversationId).toBe('A');
      expect(out!.message.topicPostId).toBe('pA');
    } finally { cleanup(); }
  });

  it('目标在允许的 workerTopicId 频道时仍可改投', () => {
    const { b, cleanup } = bridge();
    try {
      const cfg = normalizeWecomTopicAgentConfig({ enabled: true, entryTopicIds: ['A'], workerTopicId: 'W' });
      const agent = cfg.ok ? cfg.value! : agentConfig;
      b.state.topicTickets = {
        A: [{ ticketId: 'T-1', topicId: 'A', postId: 'pA', title: 'A', status: 'open', createdAt: 1, updatedAt: 1, lastRoutedAt: 1 }],
        W: [{ ticketId: 'T-2', topicId: 'W', postId: 'pW', title: 'W', status: 'open', createdAt: 1, updatedAt: 1, lastRoutedAt: 1 }],
      };
      const msg = { ...topicMsg('pA', 'm1', '#T-2 continue'), conversationId: 'A' };
      const out = routeTopicInbound.call(b, msg, { topicAgent: agent } as any);
      expect(out).not.toBeNull();
      expect(out!.message.conversationId).toBe('W');
      expect(out!.message.topicPostId).toBe('pW');
    } finally { cleanup(); }
  });
});

describe('R11 P2-5 quiet Worker 撞 session lock 不重复提示', () => {
  it('quiet Worker 撞 session lock 不重复提示：loud 首次一次，后续 quiet 零新增', async () => {
    const dir = makeDir();
    const reply = vi.fn(async () => {});
    const b = new WecomBridge({
      botId: 'bot', stateFile: join(dir, 'state.json'), allowedUsers: ['alice'],
      transport: { reply, send: vi.fn(async () => {}), sendCard: vi.fn(async () => {}), postEmoji: vi.fn(async () => {}) },
      core: { trigger: vi.fn(async () => ({ ok: true, triggerId: 't', target: { sessionId: 's' } })), result: vi.fn(async () => ({ ok: true, state: 'running' })), interrupt: vi.fn(async () => {}) },
      policy: () => ({ allowedUsers: ['alice'], disableStreamingCard: true, topicAgent: agentConfig }),
    } as any);
    const ticket = {
      ticketId: 'T-9', topicId: 'topic-1', postId: 'post-r', title: 't', status: 'open',
      createdAt: 1, updatedAt: 1, lastRoutedAt: 1,
      pendingWorker: { brief: '简报', ownerUserId: 'alice' },
    };
    b.state.topicTickets = { 'topic-1': [ticket] };
    // 算出 synthetic 消息实际落入的 route，并把该 route 的会话置锁。
    const route = b.routeForMessage({
      messageId: 'topic-worker:topic-1:post-r', userId: 'alice', conversationId: 'topic-1',
      chatType: 'topic', text: '简报', topicPostId: 'post-r', attachments: [],
      replyContext: { requestId: '', topic: { topicId: 'topic-1', postId: 'post-r' } },
    } as WecomInboundMessage);
    b.state.routes[route] = 's-lock';
    b.state.sessionLocks = { 's-lock': 'suspended' };
    b.save();
    const lockReplies = () => reply.mock.calls.filter((c: any) => String(c[1] ?? '').includes('会话已暂停'));
    try {
      // 首次 loud 受理撞锁：提示一次。
      admitCreatedTopicWorker.call(b, ticket as any, '简报', 'alice');
      await vi.waitFor(() => expect(lockReplies().length).toBe(1));
      // 后续 tick 的 quiet 扫描仍撞锁，但不再发提示。
      for (let i = 0; i < 4; i++) { await b.tick(); await new Promise(r => setTimeout(r, 5)); }
      expect(lockReplies().length).toBe(1);
      // intent 仍保留待锁解除。
      expect(b.state.topicTickets!['topic-1'][0].pendingWorker).toBeTruthy();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('R11 P2-6 终态聚合', () => {
  function aggBridge(postEmoji: any) {
    const dir = makeDir();
    const b = new WecomBridge({
      botId: 'bot', stateFile: join(dir, 'state.json'), allowedUsers: ['alice'],
      transport: { reply: vi.fn(async () => {}), send: vi.fn(async () => {}), sendCard: vi.fn(async () => {}), postEmoji },
      core: { trigger: vi.fn(), result: vi.fn(), interrupt: vi.fn(async () => {}) },
      policy: () => ({ allowedUsers: ['alice'], disableStreamingCard: true, topicAgent: agentConfig }),
    } as any);
    b.state.topicTickets = { 'topic-1': [{
      ticketId: 'T-1', topicId: 'topic-1', postId: 'p1', title: 't', status: 'open',
      createdAt: 1, updatedAt: 1, lastRoutedAt: 1,
    }] };
    return { b, dir };
  }
  function sibling(b: any, id: string, messageId: string, patch: Record<string, unknown>) {
    b.state.tasks[id] = {
      message: topicMsg('p1', messageId, messageId, 'alice', `r-${id}`),
      route: 'R', streamId: id, createdAt: 1000,
      request: { target: { sessionId: 's' } }, sessionId: 's', triggerId: id,
      delivered: true, ...patch,
    } as any;
  }

  it('本地派发失败显式 failed：工单 closed 且不贴 DONE', async () => {
    const postEmoji = vi.fn(async () => {});
    const { b, dir } = aggBridge(postEmoji);
    try {
      sibling(b, 't1', 'm1', {
        result: '任务请求被拒绝，请检查 core 配置后使用 /restart 重试。',
        turnTerminalState: 'failed', completedAt: 500,
      });
      await b.auxiliaryCards(b.state.tasks.t1);
      expect(b.state.topicTickets!['topic-1'][0]!.status).toBe('closed');
      const done = postEmoji.mock.calls.filter((c: any) => c[1] === 3);
      expect(done).toHaveLength(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('先 failed 后 silent 成功：终态取最近 completed=done，summary 取最近非空', async () => {
    const postEmoji = vi.fn(async () => {});
    const { b, dir } = aggBridge(postEmoji);
    try {
      sibling(b, 't1', 'm1', {
        result: '任务失败或会话已失效，请使用 /restart 后重试。',
        turnTerminalState: 'failed', completedAt: 500,
      });
      sibling(b, 't2', 'm2', {
        result: '', silent: true, turnTerminalState: 'completed', completedAt: 900,
      });
      await b.auxiliaryCards(b.state.tasks.t2);
      const t = b.state.topicTickets!['topic-1'][0]!;
      expect(t.status).toBe('done');
      // summary 另取最近一条非空结果（t1 的失败文案），不被空串覆盖。
      expect(t.summary).toContain('任务失败');
      // 最近终态 t2 completed 仍贴 DONE。
      expect(postEmoji.mock.calls.some((c: any) => c[1] === 3)).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('较早任务的 stop/revoke 标志不能覆盖较新成功：旧 t1 最后收尾仍判 done', async () => {
    const postEmoji = vi.fn(async () => {});
    const { b, dir } = aggBridge(postEmoji);
    try {
      sibling(b, 't1', 'm1', {
        result: '任务已停止。', turnTerminalState: 'interrupted',
        stopRequested: true, completedAt: 100,
      });
      sibling(b, 't2', 'm2', {
        result: '新答复', turnTerminalState: 'completed', completedAt: 200,
      });
      // 让较早的 t1 最后触发聚合。
      await b.auxiliaryCards(b.state.tasks.t1);
      expect(b.state.topicTickets!['topic-1'][0]!.status).toBe('done');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('同毫秒结束按单调终态序号决胜：t1 failed/t2 completed 判 done', async () => {
    const postEmoji = vi.fn(async () => {});
    const { b, dir } = aggBridge(postEmoji);
    try {
      sibling(b, 't1', 'm1', {
        result: '任务失败或会话已失效，请使用 /restart 后重试。',
        turnTerminalState: 'failed', completedAt: 1700000000000, terminalSeq: 1,
      });
      sibling(b, 't2', 'm2', {
        result: '成功答复', turnTerminalState: 'completed',
        completedAt: 1700000000000, terminalSeq: 2,
      });
      await b.auxiliaryCards(b.state.tasks.t2);
      const t = b.state.topicTickets!['topic-1'][0]!;
      expect(t.status).toBe('done');
      expect(t.summary).toBe('成功答复');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('同毫秒无序号时用稳定 streamId 决胜，赢家确定', async () => {
    const postEmoji = vi.fn(async () => {});
    const { b, dir } = aggBridge(postEmoji);
    try {
      sibling(b, 't1', 'm1', {
        result: '失败文案', turnTerminalState: 'failed', completedAt: 123,
      });
      sibling(b, 't2', 'm2', {
        result: '成功文案', turnTerminalState: 'completed', completedAt: 123,
      });
      await b.auxiliaryCards(b.state.tasks.t2);
      const t = b.state.topicTickets!['topic-1'][0]!;
      // completedAt 相同、均无 seq：最终按 streamId 降序（t2 > t1），赢家确定。
      expect(t.status).toBe('done');
      expect(t.summary).toBe('成功文案');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('三任务混合 seq/无 seq 与任意插入排列得到同一全序赢家', async () => {
    // Kimi 的非全序探针：A=completed seq1@300, B=failed 无 seq@200, C=failed seq2@100。
    // completedAt 主序下 A@300 恒为最新，与排列无关。
    const outcomes: string[] = [];
    for (const order of [['A', 'B', 'C'], ['C', 'B', 'A'], ['B', 'A', 'C']]) {
      const postEmoji = vi.fn(async () => {});
      const { b, dir } = aggBridge(postEmoji);
      try {
        const data: Record<string, any> = {
          A: { result: 'A success', turnTerminalState: 'completed', completedAt: 300, terminalSeq: 1 },
          B: { result: 'B legacy failure', turnTerminalState: 'failed', completedAt: 200 },
          C: { result: 'C failure', turnTerminalState: 'failed', completedAt: 100, terminalSeq: 2 },
        };
        for (const id of order) sibling(b, id, `m-${id}`, data[id]);
        await b.auxiliaryCards(b.state.tasks[order[order.length - 1]]);
        outcomes.push(b.state.topicTickets!['topic-1'][0]!.status + ':' + b.state.topicTickets!['topic-1'][0]!.summary);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
    expect(new Set(outcomes)).toEqual(new Set(['done:A success']));
  });
});

describe('R12 P2 准入拒绝回滚幽灵工单 / 派发前锁终态', () => {
  it('选仓失效拒绝后不留下 open 空工单，后续独立新帖不被 sticky 错投', async () => {
    const dir = makeDir();
    const reply = vi.fn(async () => {});
    const b = new WecomBridge({
      botId: 'bot', stateFile: join(dir, 'state.json'), allowedUsers: ['alice'],
      transport: { reply, send: vi.fn(async () => {}), sendCard: vi.fn(async () => {}), postEmoji: vi.fn(async () => {}) },
      core: { trigger: vi.fn(), result: vi.fn(), interrupt: vi.fn(async () => {}) },
      policy: () => ({ allowedUsers: ['alice'], disableStreamingCard: true, topicAgent: agentConfig }),
    } as any);
    const msg = topicMsg('post-1', 'm1', '第一条独立任务');
    const route = b.routeForMessage(msg);
    // 预置一个失效的选仓（revision 不匹配 / 目录不存在），使 admitTask 仓储拒绝。
    b.state.native!.selectedRepos[route] = { name: 'gone', directory: '/no/such/repo-xyz', revision: 'stale' };
    b.save();
    try {
      await b.receive(msg);
      await new Promise(r => setTimeout(r, 10));
      expect(Object.values(b.state.tasks)).toHaveLength(0);
      // 路由预登记的新工单必须被回滚，不能残留 open 幽灵。
      expect(Object.keys(b.state.topicTickets ?? {})).toHaveLength(0);
      expect(reply.mock.calls.some((c: any) => String(c[1] ?? '').includes('选仓配置已变化'))).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('派发前撞 session lock 的任务按 failed 收口：closed 且无 DONE', async () => {
    const dir = makeDir();
    const postEmoji = vi.fn(async () => {});
    const b = new WecomBridge({
      botId: 'bot', stateFile: join(dir, 'state.json'), allowedUsers: ['alice'],
      transport: { reply: vi.fn(async () => {}), send: vi.fn(async () => {}), sendCard: vi.fn(async () => {}), postEmoji },
      core: { trigger: vi.fn(), result: vi.fn(), interrupt: vi.fn(async () => {}) },
      policy: () => ({ allowedUsers: ['alice'], disableStreamingCard: true, topicAgent: agentConfig }),
    } as any);
    b.state.topicTickets = { 'topic-1': [{
      ticketId: 'T-1', topicId: 'topic-1', postId: 'p1', title: 't', status: 'open',
      createdAt: 1, updatedAt: 1, lastRoutedAt: 1,
    }] };
    const msg = topicMsg('p1', 'm1', '任务', 'alice', 'r1');
    const route = b.routeForMessage(msg);
    b.state.routes[route] = 's-lock';
    b.state.sessionLocks = { 's-lock': 'suspended' };
    b.state.tasks.t1 = {
      message: msg, route, streamId: 't1', createdAt: 1,
      request: { target: {} },
    } as any;
    b.save();
    try {
      await b.tick(); await b.tick();
      const task = b.state.tasks.t1;
      expect(task.turnTerminalState).toBe('failed');
      expect(task.completedAt).toBeTruthy();
      const ticket = b.state.topicTickets!['topic-1'][0]!;
      expect(ticket.status).toBe('closed');
      expect(postEmoji.mock.calls.some((c: any) => c[1] === 3)).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('R13 P2-1 终态序号全覆盖与混合排序', () => {
  function aggBridge(postEmoji: any) {
    const dir = makeDir();
    const b = new WecomBridge({
      botId: 'bot', stateFile: join(dir, 'state.json'), allowedUsers: ['alice'],
      transport: { reply: vi.fn(async () => {}), send: vi.fn(async () => {}), sendCard: vi.fn(async () => {}), postEmoji },
      core: { trigger: vi.fn(), result: vi.fn(), interrupt: vi.fn(async () => {}) },
      policy: () => ({ allowedUsers: ['alice'], disableStreamingCard: true, topicAgent: agentConfig }),
    } as any);
    b.state.topicTickets = { 'topic-1': [{
      ticketId: 'T-1', topicId: 'topic-1', postId: 'p1', title: 't', status: 'open',
      createdAt: 1, updatedAt: 1, lastRoutedAt: 1,
    }] };
    return { b, dir };
  }
  function sibling(b: any, id: string, patch: Record<string, unknown>) {
    b.state.tasks[id] = {
      message: topicMsg('p1', `m-${id}`, id, 'alice', `r-${id}`),
      route: 'R', streamId: id, createdAt: 1000,
      request: { target: { sessionId: 's' } }, sessionId: 's', triggerId: id,
      delivered: true, ...patch,
    } as any;
  }

  it('旧 Core 成功有序号、更晚本地失败无序号：时间决胜取失败 → closed', async () => {
    const postEmoji = vi.fn(async () => {});
    const { b, dir } = aggBridge(postEmoji);
    try {
      sibling(b, 't1', { result: 'old success', turnTerminalState: 'completed', completedAt: 100, terminalSeq: 1 });
      sibling(b, 't2', { result: '会话已暂停', turnTerminalState: 'failed', completedAt: 200 }); // 无 seq（升级前/漏盖）
      await b.auxiliaryCards(b.state.tasks.t2);
      const t = b.state.topicTickets!['topic-1'][0]!;
      expect(t.status).toBe('closed');
      expect(t.summary).toContain('会话已暂停');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('两端都有序号时按 seq 决胜（晚盖章的本地失败胜出）', async () => {
    const postEmoji = vi.fn(async () => {});
    const { b, dir } = aggBridge(postEmoji);
    try {
      sibling(b, 't1', { result: 'old success', turnTerminalState: 'completed', completedAt: 100, terminalSeq: 1 });
      sibling(b, 't2', { result: '本地失败', turnTerminalState: 'failed', completedAt: 100, terminalSeq: 2 });
      await b.auxiliaryCards(b.state.tasks.t2);
      expect(b.state.topicTickets!['topic-1'][0]!.status).toBe('closed');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('派发前锁失败路径盖上 terminalSeq', async () => {
    const dir = makeDir();
    const b = new WecomBridge({
      botId: 'bot', stateFile: join(dir, 'state.json'), allowedUsers: ['alice'],
      transport: { reply: vi.fn(async () => {}), send: vi.fn(async () => {}), sendCard: vi.fn(async () => {}), postEmoji: vi.fn(async () => {}) },
      core: { trigger: vi.fn(), result: vi.fn(), interrupt: vi.fn(async () => {}) },
      policy: () => ({ allowedUsers: ['alice'], disableStreamingCard: true, topicAgent: agentConfig }),
    } as any);
    const msg = topicMsg('p1', 'm1', '任务', 'alice', 'r1');
    const route = b.routeForMessage(msg);
    b.state.routes[route] = 's-lock';
    b.state.sessionLocks = { 's-lock': 'suspended' };
    b.state.tasks.t1 = { message: msg, route, streamId: 't1', createdAt: 1, request: { target: {} } } as any;
    b.save();
    try {
      await b.tick();
      expect(b.state.tasks.t1.terminalSeq).toBeGreaterThan(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('R13 P3 长 key 表单可提交表示', () => {
  it('模板用 #1 别名，网关解析后经 core 表单校验通过', async () => {
    const { checkAskFormValues } = await import('../src/core/ask-form.js');
    const longKey = `k${'z'.repeat(3004)}`;
    const snapshot = {
      ask: { askId: 'FORM', nonce: 'n', questions: [
        { prompt: '备注', input: { type: 'text', maxLength: 100 }, options: [] },
        { prompt: '选择', allowCustom: false, multiSelect: false, options: [{ key: longKey, label: '长项' }] },
      ] },
      origin: { sessionId: 's', turnId: 't' },
    } as unknown as NativeGatewayAskSnapshot;
    const chunks = renderWecomAskChunks(snapshot);
    for (const c of chunks) expect(Buffer.byteLength(c, 'utf8')).toBeLessThanOrEqual(2900);
    const instruction = chunks[chunks.length - 1]!;
    expect(instruction).toContain('/ask FORM');
    // 模板里的 q1 示例是可提交的 #1，而不是被截断的假 key。
    const m = instruction.match(/(\{"q0"[\s\S]*?\})/);
    expect(m).toBeTruthy();
    const template = JSON.parse(m![1]!);
    expect(template.q1).toBe('#1');
    // 用户原样复制模板提交：网关把 #1 映射回真实长 key。
    const resolved = resolveAskFormAliases(snapshot, JSON.stringify(template));
    expect(resolved).toBeTruthy();
    const checked = checkAskFormValues(snapshot.ask.questions as any, JSON.parse(resolved!));
    expect(checked.ok).toBe(true);
    // 裸数字自由文本不被别名改写。
    expect(resolveAskFormAliases(snapshot, '{"q0":"1"}')).toBeNull();
  });
});

describe('R14 安全边界：跨帖 /ask 隔离与来源范围', () => {
  function askSnapshot(askId = 'cross'): NativeGatewayAskSnapshot {
    return {
      ask: { askId, nonce: 'n', questions: [{
        prompt: '选', allowCustom: false, multiSelect: false,
        options: [{ key: 'a', label: '甲' }, { key: 'b', label: '乙' }],
      }] },
      origin: { sessionId: 'sess-A', turnId: 'turn-A' },
    } as unknown as NativeGatewayAskSnapshot;
  }
  function askState(snapshot: NativeGatewayAskSnapshot, postId: string): NativeAskState {
    return { nativeAsks: { ask_cross: {
      snapshot, conversationId: 'topic-1', recipient: 'topic-1', requester: 'alice',
      chatType: 'topic', topicPostId: postId, status: 'sent', eventIds: {},
    } } } as unknown as NativeAskState;
  }

  it('同频道 post-B 不能结算 post-A 的提问；post-A 可以', async () => {
    const answerAsk = vi.fn(async () => ({ outcome: 'ok' }));
    const core = { answerAsk } as any;
    const snapshot = askSnapshot();
    const state = askState(snapshot, 'post-A');
    const reply = vi.fn(async () => {});
    const messageFor = (postId: string) => ({
      messageId: `m-${postId}`, userId: 'bob', conversationId: 'topic-1', chatType: 'topic',
      text: '/ask cross A', topicPostId: postId, attachments: [],
      replyContext: { requestId: '', topic: { topicId: 'topic-1', postId } },
    } as unknown as WecomInboundMessage);

    const handledB = await wecomAskText({ state, core, message: messageFor('post-B'), allowed: () => true, reply });
    expect(handledB).toBe(true);
    expect(answerAsk).not.toHaveBeenCalled();

    await wecomAskText({ state, core, message: messageFor('post-A'), allowed: () => true, reply });
    expect(answerAsk).toHaveBeenCalledTimes(1);
    expect(answerAsk.mock.calls[0]![1]).toMatchObject({ action: 'choose', selections: [['a']] });
  });

  it('被 entryTopicIds 排除的来源频道不得借模型 --topic-post 建帖/启动 Worker', async () => {
    const dir = makeDir();
    const scoped = normalizeWecomTopicAgentConfig({ enabled: true, entryTopicIds: ['entry'], workerTopicId: 'worker' });
    const agent = scoped.ok ? scoped.value! : agentConfig;
    const sendTopicPost = vi.fn(async () => 'worker-post-1');
    const trigger = vi.fn(async (req: any) => ({
      ok: true, triggerId: req.source.requestId === 'm1' ? 't1' : 'tw',
      target: { kind: 'turn', sessionId: req.target?.sessionId ?? 's1' },
    }));
    const b = new WecomBridge({
      botId: 'bot', stateFile: join(dir, 'state.json'), allowedUsers: ['alice'],
      transport: { reply: vi.fn(async () => {}), send: vi.fn(async () => {}), sendCard: vi.fn(async () => {}), replyToTopic: vi.fn(async () => {}), sendTopicPost },
      core: {
        trigger,
        result: vi.fn(async () => ({ ok: true, state: 'running' })),
        interrupt: vi.fn(async () => {}),
        sends: async (sid: string, tid: string) => pendingNativeGatewaySends(sid, tid),
        settleSend: async (sid: string, p: any) => settleNativeGatewaySend(sid, p.triggerId, p.id, p.outcome),
      },
      policy: () => ({ allowedUsers: ['alice'], disableStreamingCard: true, topicAgent: agent }),
    } as any);
    try {
      const msg = { ...topicMsg('excluded-post', 'm1', '做个任务'), conversationId: 'excluded' } as WecomInboundMessage;
      (msg.replyContext as any).topic = { topicId: 'excluded', postId: 'excluded-post' };
      (msg as any).topicPostId = 'excluded-post';
      await b.receive(msg);
      await b.tick();
      const host = Object.values(b.state.tasks)[0]!;
      enqueueNativeGatewaySend({ sessionId: host.sessionId, turnId: host.triggerId, kind: 'topic_post', text: '简报', title: '标题' });
      await b.tick();
      await new Promise(r => setTimeout(r, 20));
      expect(sendTopicPost).not.toHaveBeenCalled();
      const worker = Object.values(b.state.tasks).find((t: any) => t.message?.messageId?.startsWith('topic-worker:'));
      expect(worker).toBeUndefined();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('R15 别名与真实 key 冲突', () => {
  it('真实 key 就是 #2 时精确匹配优先，不被位置别名改写成 second', () => {
    const snap = {
      ask: { askId: 'HASH', nonce: 'n', questions: [{
        prompt: '选', allowCustom: false, multiSelect: false,
        options: [{ key: '#2', label: '第一项真实key' }, { key: 'second', label: '第二项' }],
      }] },
      origin: { sessionId: 's', turnId: 't' },
    } as unknown as NativeGatewayAskSnapshot;
    expect(parseConstrainedTextAnswer(snap, '#2')).toEqual([['#2']]);
    // 表单 JSON 解析同样保留真实 key，不按位置改写。
    const resolved = resolveAskFormAliases(snap, JSON.stringify({ q0: '#2' }));
    expect(resolved).toBeNull(); // 无别名改写
  });

  it('长 key 自动别名 #1 与另一项真实 #1 冲突时避让为 #bmx1 且可还原', async () => {
    const longKey = `k${'q'.repeat(3004)}`;
    const options = [{ key: longKey, label: '长项' }, { key: '#1', label: '真实hash1' }];
    const snap = {
      ask: { askId: 'COLLIDE', nonce: 'n', questions: [{
        prompt: '混合表单',
        // q0 是自由输入使整 ask 走表单 JSON 路径
        input: { type: 'text' }, options: [],
      }, {
        prompt: '选择', allowCustom: false, multiSelect: false, options,
      }] },
      origin: { sessionId: 's', turnId: 't' },
    } as unknown as NativeGatewayAskSnapshot;
    const chunks = renderWecomAskChunks(snap);
    const instruction = chunks[chunks.length - 1]!;
    // 模板 q1 必须是避让别名 #bmx1，而不是与真实 key 冲突的 #1。
    expect(instruction).toContain('"q1":"#bmx1"');
    expect(instruction).not.toContain('"q1":"#1"');
    for (const c of chunks) expect(Buffer.byteLength(c, 'utf8')).toBeLessThanOrEqual(2900);
    // 提交模板：网关把 #bmx1 还原成长 key；core 校验通过。
    const { checkAskFormValues } = await import('../src/core/ask-form.js');
    const template = JSON.parse(instruction.match(/(\{"q0"[\s\S]*?\})/)![1]!);
    const resolved = resolveAskFormAliases(snap, JSON.stringify(template));
    expect(resolved).toBeTruthy();
    const checked = checkAskFormValues(snap.ask.questions as any, JSON.parse(resolved!));
    expect(checked.ok).toBe(true);
    // 约束选择路径也能识别避让别名。
    const choiceSnap = { ...snap, ask: { ...snap.ask, questions: [snap.ask.questions[1]] } };
    expect(parseConstrainedTextAnswer(choiceSnap as any, '#bmx1')).toEqual([[longKey]]);
  });

  it('真实 /stop 提前写 result 的未派发任务补齐 interrupted 终态字段', async () => {
    const dir = makeDir();
    const reply = vi.fn(async () => {});
    const b = new WecomBridge({
      botId: 'bot', stateFile: join(dir, 'state.json'), allowedUsers: ['alice'],
      transport: { reply, send: vi.fn(async () => {}), sendCard: vi.fn(async () => {}) },
      core: { trigger: vi.fn(), result: vi.fn(), interrupt: vi.fn(async () => {}) },
      policy: () => ({ allowedUsers: ['alice'], disableStreamingCard: true, topicAgent: agentConfig }),
    } as any);
    const taskMsg = topicMsg('p1', 'm-task', '排队任务', 'alice', 'r1');
    const route = b.routeForMessage(taskMsg);
    b.state.tasks.tstop = {
      message: taskMsg, route, streamId: 'tstop', createdAt: 1,
      request: { target: {} },
    } as any; // 未派发：无 sessionId/triggerId/dispatchAttempted，未 delivered
    b.save();
    // 真实 /stop：off-lane stopBesideTheLane 先收口，lane stopCommand 再处理。
    await b.receive(topicMsg('p1', 'm-stop', '/stop', 'alice', 'r-stop'));
    await new Promise(r => setTimeout(r, 10));
    const task = b.state.tasks.tstop;
    expect(task.stopRequested).toBe(true);
    expect(task.result).toBe('任务已停止。');
    expect(task.turnTerminalState).toBe('interrupted');
    expect(task.completedAt).toBeTruthy();
    expect(task.terminalSeq).toBeGreaterThan(0);
    // 下一 tick 交付时工单聚合应判 waiting（而非 done）。
    b.state.topicTickets = { 'topic-1': [{
      ticketId: 'T-1', topicId: 'topic-1', postId: 'p1', title: 't', status: 'open',
      createdAt: 1, updatedAt: 1, lastRoutedAt: 1,
    }] };
    task.delivered = true;
    await b.auxiliaryCards(task);
    expect(b.state.topicTickets!['topic-1'][0]!.status).toBe('waiting');
    void reply;
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('R16 停止幂等与别名 label 避让', () => {
  function aggBridge(postEmoji: any) {
    const dir = makeDir();
    const b = new WecomBridge({
      botId: 'bot', stateFile: join(dir, 'state.json'), allowedUsers: ['alice'],
      transport: { reply: vi.fn(async () => {}), send: vi.fn(async () => {}), sendCard: vi.fn(async () => {}), postEmoji },
      core: { trigger: vi.fn(), result: vi.fn(), interrupt: vi.fn(async () => {}) },
      policy: () => ({ allowedUsers: ['alice'], disableStreamingCard: true, topicAgent: agentConfig }),
    } as any);
    b.state.topicTickets = { 'topic-1': [{
      ticketId: 'T-1', topicId: 'topic-1', postId: 'p1', title: 't', status: 'open',
      createdAt: 1, updatedAt: 1, lastRoutedAt: 1,
    }] };
    return { b, dir };
  }

  it('同一停止重复收口不刷新 seq/时间，较晚 Bob 成功仍胜出', async () => {
    const postEmoji = vi.fn(async () => {});
    const { b, dir } = aggBridge(postEmoji);
    try {
      const aliceMsg = topicMsg('p1', 'm-alice', 'Alice 任务', 'alice', 'r-a');
      const alice = {
        message: aliceMsg, route: 'R', streamId: 'alice', createdAt: 100,
        request: { target: {} }, delivered: true,
      } as any;
      b.state.tasks.alice = alice;
      // 第一次（off-lane）停止收口。
      b.settleLocalTerminal(alice, '任务已停止。', 'interrupted');
      const seqA = alice.terminalSeq;
      const atA = alice.completedAt;
      // Bob 随后成功（更晚终态，更高 seq）。
      const bobMsg = topicMsg('p1', 'm-bob', 'Bob 成功', 'bob', 'r-b');
      b.state.tasks.bob = {
        message: bobMsg, route: 'R', streamId: 'bob', createdAt: 101,
        result: 'Bob 成功答复', turnTerminalState: 'completed',
        completedAt: atA + 50,
      } as any;
      b.stampTerminalSeq(b.state.tasks.bob);
      // 同一 /stop 的 lane 入口重复收口 Alice：必须幂等，不得刷新。
      b.settleLocalTerminal(alice, '任务已停止。', 'interrupted');
      expect(alice.terminalSeq).toBe(seqA);
      expect(alice.completedAt).toBe(atA);
      await b.auxiliaryCards(b.state.tasks.bob);
      const t = b.state.topicTickets!['topic-1'][0]!;
      expect(t.status).toBe('done');
      expect(t.summary).toBe('Bob 成功答复');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('自动别名避让真实 option label #1（不只 key）——表单模板路径', async () => {
    const longKey = `k${'m'.repeat(3004)}`;
    const options = [
      { key: longKey, label: '第一项长 key' },
      { key: 'second', label: '#1' },
    ];
    // 直接验证别名生成避让 label。
    expect(optionIndexAlias(0, options)).toBe('#bmx1');
    // 混合表单：q0 自由输入使整 ask 走 JSON 表单，q1 为长 key 选择。
    const snap = {
      ask: { askId: 'LCOLLIDE', nonce: 'n', questions: [
        { prompt: '名字', input: { type: 'text' }, options: [] },
        { prompt: '选择', allowCustom: false, multiSelect: false, options },
      ] },
      origin: { sessionId: 's', turnId: 't' },
    } as unknown as NativeGatewayAskSnapshot;
    const chunks = renderWecomAskChunks(snap);
    for (const c of chunks) expect(Buffer.byteLength(c, 'utf8')).toBeLessThanOrEqual(2900);
    const instruction = chunks[chunks.length - 1]!;
    expect(instruction).toContain('"q1":"#bmx1"');
    expect(instruction).not.toContain('"q1":"#1"');
    // 提交模板经网关别名解析 + core 表单校验通过，且不会被第二项 label '#1' 抢走。
    const { checkAskFormValues } = await import('../src/core/ask-form.js');
    const template = JSON.parse(instruction.match(/(\{"q0"[\s\S]*?\})/)![1]!);
    const resolved = resolveAskFormAliases(snap, JSON.stringify(template));
    expect(resolved).toBeTruthy();
    const checked = checkAskFormValues(snap.ask.questions as any, JSON.parse(resolved!));
    expect(checked.ok).toBe(true);
    expect(checked.answers[1]).toEqual([longKey]);
  });

  it('第 27+ 项别名同样避让与 label 冲突的 #N', () => {
    const options = Array.from({ length: 27 }, (_, i) => ({ key: `k${i}`, label: `L${i}` }));
    options[26] = { key: `long${'x'.repeat(3000)}`, label: '长第27项' };
    options[10] = { key: 'other11', label: '#27' }; // 第 11 项 label 占用 #27
    expect(optionIndexAlias(26, options)).toBe('#bmx27');
    const snap = {
      ask: { askId: 'NCOLLIDE', nonce: 'n', questions: [{ prompt: '选', allowCustom: false, multiSelect: false, options }] },
      origin: { sessionId: 's', turnId: 't' },
    } as unknown as NativeGatewayAskSnapshot;
    expect(parseConstrainedTextAnswer(snap, '#bmx27')).toEqual([[options[26]!.key]]);
    // 裸 #27 仍精确命中第二项 label（用户真要选它）。
    expect(parseConstrainedTextAnswer(snap, '#27')).toEqual([['other11']]);
  });
});

describe('R17 A-Z 选择器避让真实 key/label', () => {
  it("key='B' 时第二项不再显示冲突的 B，改用 #2；界面选择与真实 key 各归其位", () => {
    const options = [
      { key: 'B', label: '第一项' },
      { key: 'second', label: '第二项' },
    ];
    const snap = {
      ask: { askId: 'LETTER', nonce: 'n', questions: [{
        prompt: '选择', allowCustom: false, multiSelect: false, options,
      }] },
      origin: { sessionId: 's', turnId: 't' },
    } as unknown as NativeGatewayAskSnapshot;
    const text = renderWecomAskChunks(snap).join('\n');
    expect(text).toContain('A. 第一项');
    // 第二项的位置字母 B 与第一项真实 key B 冲突 → 改用无冲突别名 #2。
    expect(text).toContain('#2. 第二项');
    expect(text).not.toContain('B. 第二项');
    // 按界面别名 #2 → 第二项 second。
    expect(parseConstrainedTextAnswer(snap, '#2')).toEqual([['second']]);
    // 裸 B 精确命中第一项真实 key（不被位置 B 抢走）。
    expect(parseConstrainedTextAnswer(snap, 'B')).toEqual([['B']]);
  });

  it("真实 key/label 为 A 时第一项避让到 #1", () => {
    const options = [
      { key: 'A', label: 'x' },
      { key: 'k2', label: 'y' },
    ];
    const snap = {
      ask: { askId: 'AKEY', nonce: 'n', questions: [{
        prompt: '选择', allowCustom: false, multiSelect: false, options,
      }] },
      origin: { sessionId: 's', turnId: 't' },
    } as unknown as NativeGatewayAskSnapshot;
    const text = renderWecomAskChunks(snap).join('\n');
    expect(text).toContain('#1. x');
    expect(text).toContain('B. y');
    expect(parseConstrainedTextAnswer(snap, '#1')).toEqual([['A']]);
    expect(parseConstrainedTextAnswer(snap, 'A')).toEqual([['A']]);
  });
});

describe('R18 多选提示随实际选择器生成', () => {
  it("key='B' 碰撞时提示示例为 A+#2，且该组合解析出两个选项不漏选", () => {
    const options = [
      { key: 'B', label: '第一项' },
      { key: 'second', label: '第二项' },
    ];
    const snap = {
      ask: { askId: 'HINT', nonce: 'n', questions: [{
        prompt: '多选', allowCustom: false, multiSelect: true, options,
      }] },
      origin: { sessionId: 's', turnId: 't' },
    } as unknown as NativeGatewayAskSnapshot;
    const text = renderWecomAskChunks(snap).join('\n');
    // 不再给出会静默漏选的固定 A+B。
    expect(text).toContain('多选回 A+#2');
    expect(text).not.toMatch(/多选回 A\+B/);
    // 照提示提交 A+#2 → 两项都选中（A→key B，#2→second），去重后长度 2。
    const sel = parseConstrainedTextAnswer(snap, 'A+#2');
    expect(sel).toEqual([['B', 'second']]);
  });

  it('无碰撞时提示仍是 A+B 且正常解析', () => {
    const snap = {
      ask: { askId: 'HINT2', nonce: 'n', questions: [{
        prompt: '多选', allowCustom: false, multiSelect: true,
        options: [{ key: 'a', label: '甲' }, { key: 'b', label: '乙' }],
      }] },
      origin: { sessionId: 's', turnId: 't' },
    } as unknown as NativeGatewayAskSnapshot;
    const text = renderWecomAskChunks(snap).join('\n');
    expect(text).toContain('多选回 A+B');
    expect(parseConstrainedTextAnswer(snap, 'A+B')).toEqual([['a', 'b']]);
  });
});

describe('R19 第27项提示与避让后实际选择器一致', () => {
  it("第27项超长且另一项 label=#27 时，提示示例用 #bmx27，照提示能选对", () => {
    const options = Array.from({ length: 27 }, (_, i) => ({ key: `k${i}`, label: `L${i}` }));
    const longKey = `long${'z'.repeat(3000)}`;
    options[26] = { key: longKey, label: '长27' };
    options[10] = { key: 'other11', label: '#27' }; // 占用 #27 的 label
    const snap = {
      ask: { askId: 'HINT27', nonce: 'n', questions: [{
        prompt: '选择', allowCustom: false, multiSelect: false, options,
      }] },
      origin: { sessionId: 's', turnId: 't' },
    } as unknown as NativeGatewayAskSnapshot;
    const chunks = renderWecomAskChunks(snap);
    const all = chunks.join('\n');
    // 界面第 27 项是 #bmx27。
    expect(all).toContain('#bmx27. 长27');
    // 提示示例必须是 #bmx27，不能仍写死 #27（否则命中 other11 的 label）。
    expect(all).toContain('如 #bmx27');
    expect(all).not.toMatch(/如 #27[)）]/);
    // 照提示提交 #bmx27 → 长 key；提交裸 #27 → 精确 label other11（用户真实意图可区分）。
    expect(parseConstrainedTextAnswer(snap, '#bmx27')).toEqual([[longKey]]);
    expect(parseConstrainedTextAnswer(snap, '#27')).toEqual([['other11']]);
    for (const c of chunks) expect(Buffer.byteLength(c, 'utf8')).toBeLessThanOrEqual(2900);
  });
});

describe('R20 超长 beyond-Z key 提示不撑爆字节预算', () => {
  // 精确 2767 字节：恰好落在「行内 label 回退不触发」的边界（labelBudget=16），
  // 旧逻辑会把 raw key 复制进提示，把收尾片撑过预算。
  const longKey = 'z'.repeat(2767);
  function manyQuestions(qCount: number) {
    return Array.from({ length: qCount }, (_, qi) => ({
      prompt: `题${qi}：${'题'.repeat(40)}`,
      allowCustom: false, multiSelect: false,
      options: Array.from({ length: 27 }, (_, oi) => {
        if (oi === 26) return { key: longKey, label: '长第27项' };
        return { key: `q${qi}o${oi}`, label: `选${oi}` };
      }),
    }));
  }

  it('2767 字节第27项 key：单题所有分片 ≤2900，提示不含 raw key', () => {
    const snap = {
      ask: { askId: 'THRESH', nonce: 'n', questions: manyQuestions(1) },
      origin: { sessionId: 's', turnId: 't' },
    } as unknown as NativeGatewayAskSnapshot;
    const chunks = renderWecomAskChunks(snap);
    for (const c of chunks) expect(Buffer.byteLength(c, 'utf8')).toBeLessThanOrEqual(2900);
    const all = chunks.join('\n');
    expect(all).not.toContain('z'.repeat(100)); // 提示/界面都不回显完整长 key
    expect(all).toContain('#27'); // 紧凑别名
    expect(parseConstrainedTextAnswer(snap, '#27')).toEqual([[longKey]]);
  });

  it('20 道含超长第27项的选择题：所有分片 ≤2900（含收尾片）', () => {
    const snap = {
      ask: { askId: 'TWENTY', nonce: 'n', questions: manyQuestions(20) },
      origin: { sessionId: 's', turnId: 't' },
    } as unknown as NativeGatewayAskSnapshot;
    const chunks = renderWecomAskChunks(snap);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(Buffer.byteLength(c, 'utf8')).toBeLessThanOrEqual(2900);
  });
});
