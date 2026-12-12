import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WecomBridge } from '../src/im/wecom/gateway/bridge.js';
import { CoreRejectedError } from '../src/im/wecom/gateway/core-client.js';
import type { WecomInboundMessage } from '../src/im/wecom/protocol/types.js';

/**
 * 同一容器里的连续消息：受理、排队、折入、停止。
 *
 * 飞书里后一条消息照常派发，由 CLI 折进正在跑的那一轮（Claude
 * `attachment(queued_command)`、codex `turn/steer`），daemon 从 transcript
 * 观察到折入后抑制被吸收轮的回复。企微这边对齐三层：不丢消息、best-effort
 * 折入、吸收后不重复投递 —— 实际效果取决于跑的是哪个 CLI。
 *
 * core 假件按真实语义回答：请求带 `sessionId` 就续在那个会话，不带才新建。
 * 这些用例锁住的正是「同一个容器不应该长出第二个会话」。
 */
function harness(options: { streams?: boolean; running?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wecom-queue-'));
  const replies: string[] = [];
  const created: string[] = [];
  const targets: Array<string | undefined> = [];
  let sessions = 0;
  let turns = 0;

  const trigger = vi.fn(async (request: any) => {
    const existing: string | undefined = request.target?.sessionId;
    targets.push(existing);
    const sessionId = existing ?? `s${++sessions}`;
    if (!existing) created.push(sessionId);
    return { ok: true, triggerId: `t${++turns}`, target: { kind: 'turn', sessionId } };
  });

  const bridge = new WecomBridge({
    botId: 'bot',
    stateFile: join(dir, 'state.json'),
    allowedUsers: ['alice', 'bob'],
    transport: {
      reply: vi.fn(async (_m: unknown, text: string) => { replies.push(text); }),
      send: vi.fn(async () => {}),
      sendCard: vi.fn(async () => {}),
    },
    core: {
      trigger,
      result: vi.fn(async () => (options.running
        ? { ok: true, state: 'running' }
        : { ok: true, state: 'completed', output: { content: '答复' } })),
      interrupt: vi.fn(async () => {}),
    },
    policy: () => ({
      allowedUsers: ['alice', 'bob'],
      disableStreamingCard: options.streams !== true,
    }),
  } as any);

  return {
    bridge,
    replies,
    created,
    targets,
    trigger,
    interrupt: vi.mocked(bridge.options.core.interrupt),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function topicMessage(postId: string, messageId: string, text: string, userId = 'alice'): WecomInboundMessage {
  return {
    messageId,
    userId,
    conversationId: 'topic-1',
    chatType: 'topic',
    text,
    topicPostId: postId,
    attachments: [],
    replyContext: { requestId: '', topic: { topicId: 'topic-1', postId } },
  };
}

function singleMessage(messageId: string, text: string, userId = 'alice'): WecomInboundMessage {
  return {
    messageId,
    userId,
    conversationId: userId,
    chatType: 'single',
    text,
    attachments: [],
    replyContext: { requestId: `req-${messageId}` },
  };
}

/** 让 tick 跑完整轮（一条任务通常要两个 tick：派发 + 收答复）。 */
async function settle(bridge: WecomBridge): Promise<void> {
  await bridge.tick();
  await bridge.tick();
}

describe('同一容器里的连续消息', () => {
  it('帖子下第二条不再被「仍在处理」拒绝，且落进同一个会话', async () => {
    const { bridge, replies, created, cleanup } = harness();
    try {
      await bridge.receive(topicMessage('post-1', 'm1', '第一条'));
      await bridge.receive(topicMessage('post-1', 'm2', '第二条'));
      expect(replies.filter(text => text.includes('当前任务仍在处理'))).toEqual([]);
      expect(Object.values(bridge.state.tasks)).toHaveLength(2);
      await settle(bridge);
      // 一个帖子一个会话：第二条续在第一条建好的会话上。
      expect(created).toEqual(['s1']);
    } finally { cleanup(); }
  });

  it('私聊连发两条也全部受理', async () => {
    const { bridge, replies, created, cleanup } = harness();
    try {
      await bridge.receive(singleMessage('m1', '第一条'));
      await bridge.receive(singleMessage('m2', '第二条'));
      expect(replies.filter(text => text.includes('当前任务仍在处理'))).toEqual([]);
      await settle(bridge);
      expect(created).toEqual(['s1']);
    } finally { cleanup(); }
  });

  it('不同帖子各自独立，各建一个会话', async () => {
    const { bridge, created, cleanup } = harness();
    try {
      await bridge.receive(topicMessage('post-1', 'm1', '任务一'));
      await bridge.receive(topicMessage('post-2', 'm2', '任务二'));
      await settle(bridge);
      expect(created).toEqual(['s1', 's2']);
    } finally { cleanup(); }
  });
});

describe('新容器里快速连发', () => {
  it('两条落在同一个新会话里，不会各建一个', async () => {
    const { bridge, created, targets, cleanup } = harness();
    try {
      // 两条都在第一个 tick 之前到达：受理时这个帖子还没有会话。
      await bridge.receive(topicMessage('post-new', 'm1', '第一条'));
      await bridge.receive(topicMessage('post-new', 'm2', '补充一句'));
      await settle(bridge);
      expect(created).toEqual(['s1']);
      // 第二条派发时改投到第一条建好的会话。
      expect(targets).toEqual([undefined, 's1']);
      const route = Object.values(bridge.state.tasks)[0].route;
      expect(bridge.state.routes[route]).toBe('s1');
    } finally { cleanup(); }
  });

  it('前一条还在建会话时，后一条先不派发', async () => {
    const { bridge, trigger, cleanup } = harness();
    try {
      await bridge.receive(singleMessage('m1', '第一条'));
      await bridge.receive(singleMessage('m2', '第二条'));
      // 第一条派发失败（core 暂不可用）：它没拿到会话，下一 tick 会用同一个
      // 幂等键重放。这期间第二条不能抢先去新建一个会话。
      trigger.mockRejectedValueOnce(new Error('core 暂不可用'));
      await bridge.tick().catch(() => {});
      expect(trigger).toHaveBeenCalledTimes(1);
      await bridge.tick();
      await bridge.tick();
      // 两条新建会话的请求都属于第一条（重放），第二条续在它的会话上。
      const fresh = trigger.mock.calls.filter(([request]: any[]) => !request.target?.sessionId);
      expect(fresh).toHaveLength(2);
      expect(fresh.every(([request]: any[]) => request.source.requestId === 'm1')).toBe(true);
    } finally { cleanup(); }
  });
});

describe('被折进当前轮的消息', () => {
  /** core 报告「这一轮被折进了 t1」。 */
  function absorbedHarness(streams = false) {
    const dir = mkdtempSync(join(tmpdir(), 'wecom-absorb-'));
    const replies: string[] = [];
    let n = 0;
    const bridge = new WecomBridge({
      botId: 'bot',
      stateFile: join(dir, 'state.json'),
      allowedUsers: ['alice'],
      transport: {
        reply: vi.fn(async (_m: unknown, text: string) => { replies.push(text); }),
        send: vi.fn(async () => {}),
        sendCard: vi.fn(async () => {}),
      },
      core: {
        trigger: vi.fn(async () => {
          n += 1;
          return { ok: true, triggerId: `t${n}`, target: { kind: 'turn', sessionId: 's1' } };
        }),
        // 契约：一个 steer 组只产出一份合并答复，组内每条都拿到相同内容
        // （trigger-types.ts: "every earlier member completes with the SAME content"）。
        result: vi.fn(async (_sessionId: string, triggerId: string) => ({
          ok: true,
          state: 'completed',
          triggerId,
          output: { content: '合并后的答复' },
          ...(triggerId === 't2' ? { absorbedIntoTurnId: 't1' } : {}),
        })),
        interrupt: vi.fn(async () => {}),
      },
      policy: () => ({ allowedUsers: ['alice'], disableStreamingCard: !streams }),
    } as any);
    return { bridge, replies, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }

  it('被吸收的那一轮不重复投递同一份答复', async () => {
    const { bridge, replies, cleanup } = absorbedHarness();
    try {
      await bridge.receive(singleMessage('m1', '第一条'));
      await bridge.receive(singleMessage('m2', '第二条'));
      await settle(bridge);
      expect(replies).toHaveLength(1);
      expect(replies[0]).toContain('合并后的答复');
    } finally { cleanup(); }
  });

  it('被吸收的任务标记为已投递，并记下宿主轮', async () => {
    const { bridge, cleanup } = absorbedHarness();
    try {
      await bridge.receive(singleMessage('m1', '第一条'));
      await bridge.receive(singleMessage('m2', '第二条'));
      await settle(bridge);
      const absorbed = Object.values(bridge.state.tasks).filter(task => task.absorbedIntoTurnId);
      expect(absorbed).toHaveLength(1);
      expect(absorbed[0].absorbedIntoTurnId).toBe('t1');
      expect(absorbed[0].delivered).toBe(true);
    } finally { cleanup(); }
  });

  it('被吸收的那一轮也要收口：受理时打开的流式卡片要关掉', async () => {
    const { bridge, replies, cleanup } = absorbedHarness(true);
    try {
      await bridge.receive(singleMessage('m1', '第一条'));
      await bridge.receive(singleMessage('m2', '第二条'));
      await settle(bridge);
      // 答复只发一次，但被折入那条自己的卡片不能一直挂在「处理中」。
      expect(replies.filter(text => text.includes('已与上一条一起处理'))).toHaveLength(1);
    } finally { cleanup(); }
  });
});

describe('/stop 与排队中的消息', () => {
  it('停掉当前任务时，同一发起人排队的后续消息一起停', async () => {
    const { bridge, interrupt, cleanup } = harness({ running: true });
    try {
      await bridge.receive(singleMessage('m1', '第一条'));
      await bridge.receive(singleMessage('m2', '第二条'));
      await bridge.tick();
      await bridge.receive(singleMessage('stop', '/stop'));
      // 两条都在跑（同一会话上两条 turn）：都要被中断，否则停下来的一条
      // 之后，后面那条接着就跑起来了。
      expect(interrupt.mock.calls.map(call => call[1])).toEqual(['t1', 't2']);
      const tasks = Object.values(bridge.state.tasks);
      expect(tasks.every(task => task.stopRequested === true)).toBe(true);
    } finally { cleanup(); }
  });

  it.each([
    ['零宽空格', '@机器人' + String.fromCharCode(0x200b) + '/stop'],
    ['普通空格', '@机器人 /stop'],
  ])('频道里带 @ 前缀的 /stop（%s）仍被识别为停止命令', async (_label, text) => {
    const { bridge, interrupt, replies, cleanup } = harness({ running: true });
    try {
      await bridge.receive(topicMessage('post-1', 'm1', '第一条'));
      await bridge.tick();
      await bridge.receive(topicMessage('post-1', 'stop', text));
      expect(interrupt.mock.calls.map(call => call[1])).toEqual(['t1']);
      expect(replies.some(item => item.includes('已请求停止'))).toBe(true);
      // 命令没有被当成一条新的 CLI 任务。
      expect(Object.values(bridge.state.tasks)).toHaveLength(1);
    } finally { cleanup(); }
  });

  it('只停自己的：同一帖子里别人排队的消息不受影响', async () => {
    const { bridge, cleanup } = harness({ running: true });
    try {
      // 同一个帖子是同一条 route：两个人的消息排在一起。
      await bridge.receive(topicMessage('post-1', 'm1', '第一条', 'alice'));
      await bridge.receive(topicMessage('post-1', 'm2', '第二条', 'bob'));
      await bridge.receive(topicMessage('post-1', 'm3', '第三条', 'alice'));
      await bridge.receive(topicMessage('post-1', 'stop', '/stop', 'alice'));
      const stopped = Object.values(bridge.state.tasks)
        .filter(task => task.stopRequested)
        .map(task => task.message.messageId);
      expect(stopped).toEqual(['m1', 'm3']);
    } finally { cleanup(); }
  });
});

describe('会话重建', () => {
  it('会话失效重开时，频道上下文块不会丢', async () => {
    const { bridge, trigger, cleanup } = harness();
    try {
      await bridge.receive(topicMessage('post-1', 'm1', '第一条'));
      await settle(bridge);
      await bridge.receive(topicMessage('post-1', 'm2', '第二条'));
      const second = Object.values(bridge.state.tasks).find(task => task.message.messageId === 'm2')!;
      expect(second.request.target.sessionId).toBe('s1');
      // 受理时拿到的频道上下文块（Worker 协议）随任务保存。
      second.topicContext = '工单 T-1 的协议块';
      // 会话被关掉：核心回答 404 session_not_found，任务换新会话重派。
      trigger.mockRejectedValueOnce(new CoreRejectedError('gone', 404, 'session_not_found'));
      await bridge.tick();
      const rebuilt = trigger.mock.calls.at(-1)![0] as any;
      expect(rebuilt.source.requestId).toBe('m2');
      expect(rebuilt.target.sessionId).toBeUndefined();
      expect(rebuilt.instruction).toContain('工单 T-1 的协议块');
    } finally { cleanup(); }
  });
});

describe('同一 route 上多条任务并存', () => {
  it('被折进去但没有完成（被停止）的那一轮，发消息的人要看到终态', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wecom-absorb-stop-'));
    const replies: string[] = [];
    let n = 0;
    const bridge = new WecomBridge({
      botId: 'bot',
      stateFile: join(dir, 'state.json'),
      allowedUsers: ['alice'],
      transport: { reply: vi.fn(async (_m: unknown, text: string) => { replies.push(text); }), send: vi.fn(async () => {}) },
      core: {
        trigger: vi.fn(async () => ({ ok: true, triggerId: `t${++n}`, target: { kind: 'turn', sessionId: 's1' } })),
        // t2 被折进 t1，然后整组被停止：成员与宿主一样以 interrupted 结束。
        result: vi.fn(async (_s: string, triggerId: string) => (triggerId === 't2'
          ? { ok: true, state: 'interrupted', triggerId, absorbedIntoTurnId: 't1' }
          : { ok: true, state: 'interrupted', triggerId })),
        interrupt: vi.fn(async () => {}),
      },
      policy: () => ({ allowedUsers: ['alice'], disableStreamingCard: true }),
    } as any);
    try {
      await bridge.receive(singleMessage('m1', '第一条'));
      await bridge.receive(singleMessage('m2', '第二条'));
      await settle(bridge);
      // 两条各自收到「已停止」：被折进去的那条不能只被静默收口。
      expect(replies.filter(text => text.includes('任务已停止'))).toHaveLength(2);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('撤销一个人的任务时，不丢掉别人还在用的会话路由', async () => {
    const allowed = ['alice', 'bob'];
    const dir = mkdtempSync(join(tmpdir(), 'wecom-revoke-'));
    let n = 0;
    const bridge = new WecomBridge({
      botId: 'bot',
      stateFile: join(dir, 'state.json'),
      allowedUsers: allowed,
      transport: { reply: vi.fn(async () => {}), send: vi.fn(async () => {}) },
      core: {
        trigger: vi.fn(async (request: any) => ({ ok: true, triggerId: `t${++n}`, target: { kind: 'turn', sessionId: request.target?.sessionId ?? 's1' } })),
        result: vi.fn(async () => ({ ok: true, state: 'running' })),
        interrupt: vi.fn(async () => {}),
      },
      policy: () => ({ allowedUsers: [...allowed], disableStreamingCard: true }),
    } as any);
    try {
      await bridge.receive(topicMessage('post-1', 'm1', '第一条', 'alice'));
      await bridge.receive(topicMessage('post-1', 'm2', '第二条', 'bob'));
      await bridge.tick();
      const route = Object.values(bridge.state.tasks)[0].route;
      expect(bridge.state.routes[route]).toBe('s1');
      // alice 失去权限：她的任务被撤销，bob 的还在 s1 里跑。
      allowed.splice(allowed.indexOf('alice'), 1);
      await bridge.tick();
      expect(Object.values(bridge.state.tasks).find(task => task.message.userId === 'alice')!.revoked).toBe(true);
      expect(bridge.state.routes[route]).toBe('s1');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('会话失效时，已被别的任务换到新会话的 route，重放的任务加入它而不是再开一个', async () => {
    const { bridge, trigger, created, cleanup } = harness({ running: true });
    try {
      await bridge.receive(singleMessage('m1', '第一条'));
      await bridge.tick();
      await bridge.receive(singleMessage('m2', '第二条'));
      await bridge.receive(singleMessage('m3', '第三条'));
      // m3 在上一次进程里已经尝试派发到 s1（重启后按原请求重放）。
      Object.values(bridge.state.tasks).find(task => task.message.messageId === 'm3')!.dispatchAttempted = true;
      // s1 被关掉：凡是续在 s1 上的请求都回 404 session_not_found。
      const live = trigger.getMockImplementation()!;
      trigger.mockImplementation(async (request: any) => {
        if (request.target?.sessionId === 's1') throw new CoreRejectedError('gone', 404, 'session_not_found');
        return live(request);
      });
      await bridge.tick();
      // m2 换到新会话 s2；m3 重放失败后加入 s2，不再开 s3。
      expect(created).toEqual(['s1', 's2']);
    } finally { cleanup(); }
  });

  it('同一帖子里排在后面的人，/stop 能停掉自己的任务', async () => {
    const { bridge, replies, cleanup } = harness({ running: true });
    try {
      await bridge.receive(topicMessage('post-1', 'm1', '第一条', 'alice'));
      await bridge.receive(topicMessage('post-1', 'm2', '第二条', 'bob'));
      await bridge.receive(topicMessage('post-1', 'stop', '/stop', 'bob'));
      expect(replies.some(text => text.includes('由其他成员发起'))).toBe(false);
      const stopped = Object.values(bridge.state.tasks)
        .filter(task => task.stopRequested)
        .map(task => task.message.messageId);
      expect(stopped).toEqual(['m2']);
    } finally { cleanup(); }
  });

  it('改投到已有会话时，工作目录跟着那个会话', async () => {
    const { bridge, cleanup } = harness({ running: true });
    try {
      await bridge.receive(singleMessage('m1', '第一条'));
      await bridge.receive(singleMessage('m2', '第二条'));
      const [first, second] = Object.values(bridge.state.tasks);
      first.workingDirectory = '/repo/a';
      second.workingDirectory = '/repo/b';
      await bridge.tick();
      expect(second.request.target.sessionId).toBe('s1');
      expect(second.workingDirectory).toBe('/repo/a');
    } finally { cleanup(); }
  });
});

describe('频道任务不走流式', () => {
  it('不发「正在处理…」占位：频道回复不能原地更新，每帧都会成一条新回复', async () => {
    const { bridge, replies, cleanup } = harness({ streams: true });
    try {
      await bridge.receive(topicMessage('post-1', 'm1', '第一条'));
      await settle(bridge);
      expect(replies).toEqual(['答复']);
    } finally { cleanup(); }
  });

  it('回帖失败转主动发送时，仍然回到帖子下，而不是按频道 ID 直发', async () => {
    const { bridge, replies, cleanup } = harness();
    const transport = bridge.options.transport as any;
    try {
      await bridge.receive(topicMessage('post-1', 'm1', '第一条'));
      transport.reply.mockRejectedValueOnce(new Error('回帖失败'));
      await settle(bridge);
      await bridge.tick();
      expect(transport.send).not.toHaveBeenCalled();
      expect(replies.at(-1)).toBe('答复');
    } finally { cleanup(); }
  });
});

describe('锁与撤销交叠的纵深防御', () => {
  it('冻结目标已等于被锁会话时也暂停，不绕过锁直接派发', async () => {
    const { bridge, trigger, cleanup } = harness();
    try {
      await bridge.receive(singleMessage('m1', '第一条'));
      const task = Object.values(bridge.state.tasks)[0];
      const route = task.route;
      task.request.target.sessionId = 's1';
      bridge.state.routes[route] = 's1';
      (bridge.state.sessionLocks ??= {})['s1'] = 'uncertain' as any;
      await bridge.tick();
      expect(trigger).not.toHaveBeenCalled();
      expect(task.result).toContain('会话已暂停');
    } finally { cleanup(); }
  });

  it('派发响应在途时任务被撤销：响应里的新 turn 被中断，不留孤儿', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wecom-f4-'));
    let resolveTrigger: ((response: any) => void) | undefined;
    const interrupt = vi.fn(async () => {});
    const bridge = new WecomBridge({
      botId: 'bot', stateFile: join(dir, 'state.json'), allowedUsers: ['alice'],
      transport: { reply: vi.fn(async () => {}), send: vi.fn(async () => {}) },
      core: {
        trigger: vi.fn(() => new Promise(resolve => { resolveTrigger = resolve; })),
        result: vi.fn(async () => ({ ok: true, state: 'running' })),
        interrupt,
      },
      policy: () => ({ allowedUsers: ['alice'], disableStreamingCard: true }),
    } as any);
    try {
      await bridge.receive(singleMessage('m1', '第一条'));
      const tickP = bridge.tick();
      await vi.waitFor(() => expect(resolveTrigger).toBeDefined());
      const task = Object.values(bridge.state.tasks)[0];
      task.revoked = true;
      task.delivered = true;
      resolveTrigger!({ ok: true, triggerId: 't9', target: { kind: 'turn', sessionId: 's9' } });
      await tickP;
      expect(interrupt).toHaveBeenCalledWith('s9', 't9');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
