/**
 * The messages a WeCom session's model sends itself with `botmux send`, as the
 * gateway delivers them (gateway/bridge/model-sends.ts) and as the end of the
 * turn reads them (answer-delivery.ts): a real bridge, its core's send queue the
 * real one (core/native-gateway-sends.ts), the platform a recording fake.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WecomBridge, type WecomBridgePolicy } from '../src/im/wecom/gateway/bridge.js';
import { WecomDeliveryUncertainError, type WecomInboundMessage } from '../src/im/wecom/protocol/types.js';
import {
  __resetNativeGatewaySendsForTest,
  awaitNativeGatewaySend,
  enqueueNativeGatewaySend,
  pendingNativeGatewaySends,
  settleNativeGatewaySend,
} from '../src/core/native-gateway-sends.js';
import { WECOM_MODEL_SENT_CLOSE } from '../src/im/wecom/gateway/bridge/answer-delivery.js';
import { WECOM_MODEL_SEND_CARD_INTERVAL_MS } from '../src/im/wecom/gateway/bridge/model-sends.js';
import type { NativeGatewaySendKind } from '../src/core/native-gateway-contract.js';
import type { TriggerResponse } from '../src/services/trigger-types.js';

const dirs: string[] = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(1_800_000_000_000);
});
afterEach(() => {
  vi.useRealTimers();
  __resetNativeGatewaySendsForTest();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const CARD: Partial<WecomBridgePolicy> = { disableStreamingCard: false, replyCardMode: 'unified' };
const NO_CARD: Partial<WecomBridgePolicy> = { disableStreamingCard: true };

type Event =
  | { kind: 'reply'; text: string; streamId?: string; finish?: boolean }
  | { kind: 'send'; to: string; text: string };

function harness(policy: Partial<WecomBridgePolicy>, stateFile?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'wecom-model-sends-'));
  dirs.push(dir);
  const file = stateFile ?? join(dir, 'state.json');
  const events: Event[] = [];
  let result: TriggerResponse = { ok: true, state: 'running' };
  const transport = {
    reply: vi.fn(async (_m: WecomInboundMessage, text: string, options?: { streamId?: string; finish?: boolean }) => {
      events.push({ kind: 'reply', text, ...options });
    }),
    send: vi.fn(async (to: string, text: string) => { events.push({ kind: 'send', to, text }); }),
    sendCard: vi.fn(async (_to: string, _card: unknown) => {}),
  };
  const core = {
    trigger: vi.fn(async () => ({ ok: true, triggerId: 'turn', target: { kind: 'turn' as const, sessionId: 'sid' } })),
    result: vi.fn(async () => result),
    interrupt: vi.fn(async () => {}),
    progress: vi.fn(async () => undefined),
    sends: async (sessionId: string, triggerId: string) => pendingNativeGatewaySends(sessionId, triggerId),
    settleSend: async (sessionId: string, s: { triggerId: string; id: string; outcome: any }) => settleNativeGatewaySend(sessionId, s.triggerId, s.id, s.outcome),
  };
  const bridge = new WecomBridge({
    botId: 'bot', stateFile: file, allowedUsers: ['alice'], transport, core,
    policy: () => ({ allowedUsers: ['alice'], ...policy }) as WecomBridgePolicy,
  } as any);
  /** What the model's `botmux send` does: queue it in the core, then wait (briefly) for its settlement. */
  const model = (kind: NativeGatewaySendKind, text: string) => {
    const queued = enqueueNativeGatewaySend({ sessionId: 'sid', turnId: 'turn', kind, text });
    if (!queued.ok) throw new Error(queued.error);
    return { id: queued.id, outcome: () => awaitNativeGatewaySend('sid', 'turn', queued.id, 1) };
  };
  return {
    bridge, events, transport, core, file, model,
    sendCard: transport.sendCard,
    start: async (text = 'question') => {
      await bridge.receive({ messageId: 'm1', userId: 'alice', conversationId: 'room', chatType: 'group', text, attachments: [], replyContext: { requestId: 'm1' } });
      await bridge.tick();
    },
    end: (content: string, state: 'completed' | 'interrupted' | 'failed' = 'completed') => {
      result = { ok: true, state, output: { content } };
    },
    later: (ms: number) => vi.setSystemTime(Date.now() + ms),
    frames: () => events.filter((e): e is Extract<Event, { kind: 'reply' }> => e.kind === 'reply'),
    sends: () => events.filter((e): e is Extract<Event, { kind: 'send' }> => e.kind === 'send'),
  };
}

describe('with the turn\'s stream card open', () => {
  it('adds every progress message to the card, in order, and closes it with the final answer', async () => {
    const h = harness(CARD);
    await h.start();
    const one = h.model('progress', '定位到 login.ts');
    await h.bridge.tick();
    h.later(WECOM_MODEL_SEND_CARD_INTERVAL_MS);
    const two = h.model('progress', '已修复，正在跑测试');
    await h.bridge.tick();
    await expect(one.outcome()).resolves.toEqual({ status: 'delivered', via: 'card' });
    await expect(two.outcome()).resolves.toEqual({ status: 'delivered', via: 'card' });
    const card = h.frames().at(-1)!;
    expect(card).toMatchObject({ finish: false });
    expect(card.text.indexOf('定位到 login.ts')).toBeLessThan(card.text.indexOf('已修复，正在跑测试'));
    h.later(WECOM_MODEL_SEND_CARD_INTERVAL_MS);
    const final = h.model('final', '已修复登录超时，测试全部通过。');
    await h.bridge.tick();
    await expect(final.outcome()).resolves.toEqual({ status: 'delivered', via: 'card' });
    expect(h.frames().at(-1)).toMatchObject({ finish: true });
    expect(h.frames().at(-1)!.text).toContain('已修复登录超时');
    expect(h.sends()).toEqual([]);
  });

  // Mutation: dropping the card frame interval (cardDue) turns this red.
  it('writes the card at most every interval, and keeps what follows waiting behind it', async () => {
    const h = harness(CARD);
    await h.start();
    h.model('progress', '一');
    await h.bridge.tick();
    const framesAfterFirst = h.frames().length;
    const two = h.model('progress', '二');
    const final = h.model('final', '完成');
    await h.bridge.tick();
    // Within the interval: no frame, and the final waits behind the progress.
    expect(h.frames()).toHaveLength(framesAfterFirst);
    // Both stay unsettled in the core queue (the CLI's 1ms wait is not asserted
    // here: under `bun test` the Date-only fake-clock setup freezes the real
    // timer the queue wait uses; queue state is the engine-independent signal).
    expect(pendingNativeGatewaySends('sid', 'turn').map(s => s.id)).toEqual([two.id, final.id]);
    h.later(WECOM_MODEL_SEND_CARD_INTERVAL_MS);
    await h.bridge.tick();
    h.later(WECOM_MODEL_SEND_CARD_INTERVAL_MS);
    await h.bridge.tick();
    const texts = h.frames().slice(framesAfterFirst).map(frame => [frame.finish, frame.text.includes('二'), frame.text.includes('完成')]);
    expect(texts).toEqual([[false, true, false], [true, false, true]]);
  });

  it('sends an auxiliary message as one of its own', async () => {
    const h = harness(CARD);
    await h.start();
    const extra = h.model('auxiliary', '补充一句');
    await h.bridge.tick();
    await expect(extra.outcome()).resolves.toEqual({ status: 'delivered', via: 'message' });
    expect(h.sends()).toEqual([{ kind: 'send', to: 'room', text: '补充一句' }]);
  });

  it('falls back to messages of their own once the platform refuses the card', async () => {
    const h = harness(CARD);
    await h.start();
    h.transport.reply.mockRejectedValueOnce(new Error('stream expired'));
    const one = h.model('progress', '进度一');
    const two = h.model('progress', '进度二');
    await h.bridge.tick();
    await expect(one.outcome()).resolves.toEqual({ status: 'delivered', via: 'message' });
    await expect(two.outcome()).resolves.toEqual({ status: 'delivered', via: 'message' });
    expect(h.sends().map(send => send.text)).toEqual(['进度一', '进度二']);
  });

  it('stops a fallback batch and the following auxiliary message on access loss', async () => {
    const policy = { ...CARD, allowedUsers: ['alice'] };
    const h = harness(policy);
    await h.start();
    h.transport.reply.mockRejectedValueOnce(new Error('stream expired'));
    h.transport.send.mockImplementationOnce(async () => { policy.allowedUsers = ['bob']; });
    const first = h.model('progress', '进度一');
    const second = h.model('progress', '进度二');
    const extra = h.model('auxiliary', '补充');
    await h.bridge.tick();
    await expect(first.outcome()).resolves.toEqual({ status: 'delivered', via: 'message' });
    await expect(second.outcome()).resolves.toEqual({ status: 'rejected', reason: 'not_allowed' });
    await expect(extra.outcome()).resolves.toEqual({ status: 'rejected', reason: 'not_allowed' });
    expect(h.transport.send).toHaveBeenCalledTimes(1);
  });

  it('keeps unsent progress queued when a stop is pending during fallback', async () => {
    const h = harness(CARD);
    await h.start();
    h.transport.reply.mockRejectedValueOnce(new Error('stream expired'));
    let stop: Promise<void> | undefined;
    h.transport.send.mockImplementationOnce(async () => {
      stop = h.bridge.receive({ messageId: 'stop', userId: 'alice', conversationId: 'room', chatType: 'group',
        text: '/stop', attachments: [], replyContext: { requestId: 'stop' } });
    });
    h.model('progress', '进度一');
    const second = h.model('progress', '进度二');
    await h.bridge.tick();
    await stop;
    expect(pendingNativeGatewaySends('sid', 'turn').map(send => send.id)).toEqual([second.id]);
    await h.bridge.tick();
    await expect(second.outcome()).resolves.toEqual({ status: 'rejected', reason: 'not_allowed' });
    expect(h.transport.send).toHaveBeenCalledTimes(1);
  });

  it('rechecks access before closing the card after an in-flight progress update', async () => {
    const policy = { ...CARD, allowedUsers: ['alice'] };
    const h = harness(policy);
    await h.start();
    h.transport.reply.mockImplementationOnce(async () => { policy.allowedUsers = ['bob']; });
    h.model('progress', '进度');
    const final = h.model('final', '答复');
    await h.bridge.tick();
    await expect(final.outcome()).resolves.toEqual({ status: 'rejected', reason: 'not_allowed' });
    expect(h.sends()).toEqual([]);
  });

  // Mutation: dropping the flush entry access check lets a card batch through
  // after an earlier standalone send revoked the user mid-flight.
  it('blocks a queued card batch when access is lost during an earlier standalone send', async () => {
    const policy = { ...CARD, allowedUsers: ['alice'] };
    const h = harness(policy);
    await h.start();
    h.later(WECOM_MODEL_SEND_CARD_INTERVAL_MS);
    h.transport.send.mockImplementationOnce(async () => { policy.allowedUsers = ['bob']; });
    const auxiliary = h.model('auxiliary', '补充');
    const progress = h.model('progress', '撤权后的卡片进度');
    await h.bridge.tick();
    await expect(auxiliary.outcome()).resolves.toEqual({ status: 'delivered', via: 'message' });
    await expect(progress.outcome()).resolves.toEqual({ status: 'rejected', reason: 'not_allowed' });
    expect(h.transport.send).toHaveBeenCalledTimes(1);
    expect(h.frames().some(frame => frame.text.includes('撤权后的卡片进度'))).toBe(false);
  });

  it('does not let later card progress overtake a budget-deferred auxiliary message', async () => {
    const h = harness(CARD);
    await h.start();
    h.later(WECOM_MODEL_SEND_CARD_INTERVAL_MS);
    (h.core as any).progress = vi.fn(async () => ({
      turnId: 'turn', workerGeneration: 2, entries: [{ kind: 'text', text: 'AUTO_PROGRESS_AFTER_DEFERRED_AUXILIARY' }],
    }));
    const tail = 'UNIQUE_AUXILIARY_TAIL_BEFORE_CARD';
    const auxiliary = h.model('auxiliary', `${'补'.repeat(19_900)}${tail}`);
    const progress = h.model('progress', 'PROGRESS_AFTER_DEFERRED_AUXILIARY');
    await h.bridge.tick();
    expect(pendingNativeGatewaySends('sid', 'turn').map(send => send.id)).toEqual([auxiliary.id, progress.id]);
    expect(h.frames().some(frame => frame.text.includes('PROGRESS_AFTER_DEFERRED_AUXILIARY'))).toBe(false);
    expect(h.frames().some(frame => frame.text.includes('AUTO_PROGRESS_AFTER_DEFERRED_AUXILIARY'))).toBe(false);

    await h.bridge.tick();
    await expect(auxiliary.outcome()).resolves.toEqual({ status: 'delivered', via: 'message' });
    await expect(progress.outcome()).resolves.toEqual({ status: 'delivered', via: 'card' });
    expect(h.sends().map(send => send.text).join('')).toContain(tail);
    expect(h.frames().some(frame => frame.text.includes('PROGRESS_AFTER_DEFERRED_AUXILIARY'))).toBe(true);
    expect(h.frames().some(frame => frame.text.includes('AUTO_PROGRESS_AFTER_DEFERRED_AUXILIARY'))).toBe(true);
  });

  it.each(['unified', 'legacy'] as const)('holds %s automatic progress behind a deferred message and retries it next tick', async mode => {
    const h = harness({ disableStreamingCard: false, replyCardMode: mode });
    await h.start();
    const auto = `AUTO_${mode.toUpperCase()}_AFTER_DEFER`;
    (h.core as any).progress = vi.fn(async () => ({
      turnId: 'turn', workerGeneration: 2, entries: [{ kind: 'text', text: auto }],
    }));
    const auxiliary = h.model('auxiliary', '补'.repeat(19_900));
    await h.bridge.tick();
    expect(pendingNativeGatewaySends('sid', 'turn').map(send => send.id)).toEqual([auxiliary.id]);
    const visibleText = () => [...h.frames(), ...h.sends()].map(frame => frame.text).join('\n');
    expect(visibleText()).not.toContain(auto);

    await h.bridge.tick();
    await expect(auxiliary.outcome()).resolves.toEqual({ status: 'delivered', via: 'message' });
    expect(visibleText()).toContain(auto);
  });
});

describe('without a stream card', () => {
  it('sends each message as one of its own; the final answer keeps the group\'s head', async () => {
    const h = harness(NO_CARD);
    await h.start();
    h.model('progress', '进度一');
    await h.bridge.tick();
    const final = h.model('final', '最终答复');
    await h.bridge.tick();
    await expect(final.outcome()).resolves.toEqual({ status: 'delivered', via: 'message' });
    const [progress, answer] = h.sends();
    expect(progress).toEqual({ kind: 'send', to: 'room', text: '进度一' });
    expect(answer.text.startsWith('用户 alice 的任务结果：\n')).toBe(true);
    expect(answer.text).toContain('最终答复');
  });

  it('delivers consecutive progress and auxiliary messages in order without a cooldown', async () => {
    const h = harness(NO_CARD);
    await h.start();
    const one = h.model('progress', '进度');
    const two = h.model('auxiliary', '补充');
    await h.bridge.tick();
    await expect(one.outcome()).resolves.toEqual({ status: 'delivered', via: 'message' });
    await expect(two.outcome()).resolves.toEqual({ status: 'delivered', via: 'message' });
    expect(h.sends().map(send => send.text)).toEqual(['进度', '补充']);
  });

  it('keeps delivering beyond 20 and 100 messages in a single long turn', async () => {
    const h = harness(NO_CARD);
    await h.start();
    const texts = Array.from({ length: 101 }, (_, index) => `p${index}`);
    for (const text of texts) {
      h.later(11_000);
      const progress = h.model('progress', text);
      await h.bridge.tick();
      await expect(progress.outcome()).resolves.toEqual({ status: 'delivered', via: 'message' });
    }
    expect(h.sends().map(send => send.text)).toEqual(texts);
    const final = h.model('final', '答复');
    await h.bridge.tick();
    await expect(final.outcome()).resolves.toEqual({ status: 'delivered', via: 'message' });
    expect(h.sends()).toHaveLength(texts.length + 1);
  });

  it('bounds separate platform calls per tick and resumes the remainder on the next tick', async () => {
    const h = harness(NO_CARD);
    await h.start();
    const messages = Array.from({ length: 25 }, (_, index) => h.model('progress', `p${index}`));
    await h.bridge.tick();
    const firstTickCalls = h.transport.send.mock.calls.length;
    expect(firstTickCalls).toBeGreaterThan(0);
    expect(firstTickCalls).toBeLessThan(messages.length);
    expect(pendingNativeGatewaySends('sid', 'turn').map(send => send.id))
      .toEqual(messages.slice(firstTickCalls).map(send => send.id));

    await h.bridge.tick();
    expect(h.transport.send).toHaveBeenCalledTimes(messages.length);
    for (const message of messages) {
      await expect(message.outcome()).resolves.toEqual({ status: 'delivered', via: 'message' });
    }
  });

  it('continues a multipart final on the next tick when its send budget runs out', async () => {
    const h = harness(NO_CARD);
    await h.start();
    const tail = 'UNIQUE_TAIL_AFTER_TICK_BUDGET';
    const send = h.model('final', `${'界'.repeat(19_900)}${tail}`);
    await h.bridge.tick();
    expect(pendingNativeGatewaySends('sid', 'turn').map(item => item.id)).toEqual([send.id]);
    const firstTickCalls = h.transport.send.mock.calls.length;
    expect(firstTickCalls).toBeGreaterThan(0);

    await h.bridge.tick();
    await expect(send.outcome()).resolves.toEqual({ status: 'delivered', via: 'message' });
    const texts = h.transport.send.mock.calls.map(call => call[1] as string);
    expect(texts.join('')).toContain(tail);
    const markers = texts.map(text => text.match(/\[(\d+)\/\d+\]/)?.[1]);
    expect(markers).toEqual(Array.from({ length: texts.length }, (_, index) => String(index + 1)));
  });

  it('shares the tick budget between card fallback and later standalone messages', async () => {
    const h = harness(CARD);
    await h.start();
    h.transport.reply.mockRejectedValueOnce(new Error('stream expired'));
    const progress = Array.from({ length: 15 }, (_, index) => h.model('progress', `p${index}`));
    const auxiliary = Array.from({ length: 10 }, (_, index) => h.model('auxiliary', `a${index}`));
    const messages = [...progress, ...auxiliary];
    await h.bridge.tick();
    const firstTickCalls = h.transport.send.mock.calls.length;
    expect(firstTickCalls).toBeGreaterThan(0);
    expect(firstTickCalls).toBeLessThan(messages.length);
    expect(pendingNativeGatewaySends('sid', 'turn').map(send => send.id))
      .toEqual(messages.slice(firstTickCalls).map(send => send.id));

    await h.bridge.tick();
    expect(h.transport.send).toHaveBeenCalledTimes(messages.length);
    expect(h.sends().map(send => send.text)).toEqual(messages.map((_, index) => index < 15 ? `p${index}` : `a${index - 15}`));
    for (const message of messages) {
      await expect(message.outcome()).resolves.toEqual({ status: 'delivered', via: 'message' });
    }
  });

  it('ignores the timestamps saved by an older gateway after restart', async () => {
    const h = harness(NO_CARD);
    await h.start();
    h.model('progress', '升级前');
    await h.bridge.tick();
    const task = Object.values(h.bridge.state.tasks)[0];
    task.modelSends!.separate = Array(20).fill(Date.now());
    h.bridge.save();
    h.bridge.halt();
    const resumed = harness(NO_CARD, h.file);
    const next = resumed.model('auxiliary', '升级后');
    await resumed.bridge.tick();
    await expect(next.outcome()).resolves.toEqual({ status: 'delivered', via: 'message' });
    expect(resumed.sends().map(send => send.text)).toEqual(['升级后']);
  });

  it('reports a platform refusal as a failed send without retrying', async () => {
    const h = harness(NO_CARD);
    await h.start();
    h.transport.send.mockRejectedValueOnce(new Error('platform rate limit'));
    const send = h.model('progress', '进度');
    await h.bridge.tick();
    await expect(send.outcome()).resolves.toEqual({ status: 'rejected', reason: 'send_failed' });
    await h.bridge.tick();
    expect(h.transport.send).toHaveBeenCalledTimes(1);
  });

  it('reports a send the platform did not confirm as uncertain', async () => {
    const h = harness(NO_CARD);
    await h.start();
    h.transport.send.mockRejectedValueOnce(new WecomDeliveryUncertainError('ack lost'));
    const one = h.model('progress', '进度');
    await h.bridge.tick();
    await expect(one.outcome()).resolves.toEqual({ status: 'uncertain' });
  });

  it('stops sending chunks on revocation and reports a partial delivery as uncertain', async () => {
    const policy = { ...NO_CARD, allowedUsers: ['alice'] };
    const h = harness(policy);
    await h.start();
    h.transport.send.mockImplementationOnce(async () => { policy.allowedUsers = ['bob']; });
    const send = h.model('progress', '进度'.repeat(1000));
    await h.bridge.tick();
    await expect(send.outcome()).resolves.toEqual({ status: 'uncertain' });
    expect(h.transport.send).toHaveBeenCalledTimes(1);
  });

  it('resumes unsent chunks after a pending stop is rolled back', async () => {
    const h = harness(NO_CARD);
    await h.start();
    let stop: Promise<void> | undefined;
    h.transport.send.mockImplementationOnce(async () => {
      stop = h.bridge.receive({ messageId: 'stop-defer', userId: 'alice', conversationId: 'room', chatType: 'group',
        text: '/stop', attachments: [], replyContext: { requestId: 'stop-defer' } });
    });
    const tail = 'UNIQUE_TAIL_AFTER_STOP_ROLLBACK';
    const send = h.model('final', `${'答案正文段落。'.repeat(800)}${tail}`);
    await h.bridge.tick();
    await stop;
    // The first part may have arrived, but a speculative stop must not settle
    // the whole message: the lane can still deny /stop and roll its mark back.
    expect(pendingNativeGatewaySends('sid', 'turn').map(item => item.id)).toEqual([send.id]);
    expect(h.transport.send).toHaveBeenCalledTimes(1);
    const task = Object.values(h.bridge.state.tasks)[0];
    task.stopRequested = false;
    h.bridge.pendingTaskStops.delete(task.streamId);
    h.bridge.save();

    await h.bridge.tick();
    await expect(send.outcome()).resolves.toEqual({ status: 'delivered', via: 'message' });
    const texts = h.transport.send.mock.calls.map(call => call[1] as string);
    expect(texts.join('')).toContain(tail);
    const markers = texts.map(text => text.match(/\[(\d+)\/\d+\]/)?.[1]);
    expect(markers).toEqual(Array.from({ length: texts.length }, (_, index) => String(index + 1)));
  });

  it('settles a deferred partial send as uncertain when the stop becomes authoritative', async () => {
    const h = harness(NO_CARD);
    await h.start();
    let stop: Promise<void> | undefined;
    h.transport.send.mockImplementationOnce(async () => {
      stop = h.bridge.receive({ messageId: 'stop-commit', userId: 'alice', conversationId: 'room', chatType: 'group',
        text: '/stop', attachments: [], replyContext: { requestId: 'stop-commit' } });
    });
    const send = h.model('final', '答复'.repeat(3000));
    await h.bridge.tick();
    await stop;
    expect(pendingNativeGatewaySends('sid', 'turn').map(item => item.id)).toEqual([send.id]);

    await h.bridge.tick();
    await expect(send.outcome()).resolves.toEqual({ status: 'uncertain' });
    expect(h.transport.send).toHaveBeenCalledTimes(1);
  });

  it('does not resume a deferred partial send after a restart', async () => {
    const h = harness(NO_CARD);
    await h.start();
    let stop: Promise<void> | undefined;
    h.transport.send.mockImplementationOnce(async () => {
      stop = h.bridge.receive({ messageId: 'stop-restart', userId: 'alice', conversationId: 'room', chatType: 'group',
        text: '/stop', attachments: [], replyContext: { requestId: 'stop-restart' } });
    });
    const send = h.model('final', '答复'.repeat(3000));
    await h.bridge.tick();
    await stop;
    expect(pendingNativeGatewaySends('sid', 'turn').map(item => item.id)).toEqual([send.id]);
    const task = Object.values(h.bridge.state.tasks)[0];
    task.stopRequested = false;
    h.bridge.pendingTaskStops.delete(task.streamId);
    h.bridge.save();
    h.bridge.halt();

    const resumed = harness(NO_CARD, h.file);
    await resumed.bridge.tick();
    await expect(send.outcome()).resolves.toEqual({ status: 'uncertain' });
    expect(resumed.transport.send).not.toHaveBeenCalled();
  });
});

// Mutation: sending again for an `attempted` record turns this red.
it('never sends a message twice: after a restart mid-send it is reported uncertain', async () => {
  const h = harness(NO_CARD);
  await h.start();
  let calls = 0;
  h.transport.send.mockImplementation(() => { calls++; return new Promise<void>(() => {}); });
  const one = h.model('progress', '进度');
  void h.bridge.tick();
  await vi.waitFor(() => expect(calls).toBe(1));
  h.bridge.halt();
  const restarted = harness(NO_CARD, h.file);
  await restarted.bridge.tick();
  await expect(one.outcome()).resolves.toEqual({ status: 'uncertain' });
  expect(restarted.sends()).toEqual([]);
});

it('refuses the messages of a turn the person stopped', async () => {
  const h = harness(NO_CARD);
  await h.start();
  await h.bridge.receive({ messageId: 'stop', userId: 'alice', conversationId: 'room', chatType: 'group', text: '/stop', attachments: [], replyContext: { requestId: 'stop' } });
  const one = h.model('progress', '进度');
  await h.bridge.tick();
  await expect(one.outcome()).resolves.toEqual({ status: 'rejected', reason: 'not_allowed' });
  expect(h.sends()).toEqual([]);
});

describe('the end of the turn', () => {
  // Mutation: dropping the `final === delivered` branch in deliverAnswer turns this red.
  it('does not post the turn\'s output again once the model delivered its final answer', async () => {
    const h = harness(NO_CARD);
    await h.start();
    h.model('final', '最终答复');
    await h.bridge.tick();
    h.end('模型又写了一段总结');
    await h.bridge.tick();
    await h.bridge.tick();
    expect(JSON.stringify(h.events)).not.toContain('模型又写了一段总结');
  });

  it('posts the turn\'s output when the model wrote an answer but sent no final (as in Feishu)', async () => {
    const h = harness(NO_CARD);
    await h.start();
    h.model('progress', '进度');
    await h.bridge.tick();
    h.end('答了但没发');
    await h.bridge.tick();
    expect(JSON.stringify(h.events)).toContain('答了但没发');
  });

  it('closes the card on a neutral line when the model sent its messages and ended with nothing more', async () => {
    const h = harness(CARD);
    await h.start();
    h.model('progress', '进度');
    await h.bridge.tick();
    h.end('');
    await h.bridge.tick();
    expect(h.frames().at(-1)).toMatchObject({ text: WECOM_MODEL_SENT_CLOSE, finish: true });
  });

  it('posts the turn\'s output when the final answer may not have reached the platform', async () => {
    const h = harness(NO_CARD);
    await h.start();
    h.transport.send.mockRejectedValueOnce(new WecomDeliveryUncertainError('ack lost'));
    h.model('final', '最终答复');
    await h.bridge.tick();
    h.end('最终答复（兜底）');
    await h.bridge.tick();
    expect(JSON.stringify(h.events)).toContain('最终答复（兜底）');
  });

  // Regression: the model-self-send happy path ends the turn with empty output
  // (the prompt tells the model to write BOTMUX_NOTHING_TO_SEND after the
  // final), so task.silent is true. The feedback/controls cards must still
  // follow a final the model delivered itself — the silent-turn guard in
  // auxiliaryCards must not swallow them (parity with the transcript path).
  it('still sends the feedback and controls cards after a model-delivered final on a silent turn', async () => {
    const h = harness({
      disableStreamingCard: true,
      replyCardActions: true,
      feedback: {
        enabled: true,
        buttons: [
          { key: 'up', label: '赞', style: 'primary' },
          { key: 'down', label: '踩', style: 'danger' },
        ],
      },
    } as Partial<WecomBridgePolicy>);
    await h.start();
    h.model('final', '最终答复');
    await h.bridge.tick();
    h.end('');
    await h.bridge.tick();
    await h.bridge.tick();
    const task = Object.values(h.bridge.state.tasks)[0];
    // R2 P2-3: the delivered final is adopted as the observable result, so the
    // settled turn is no longer flagged silent (summary/history/output see it).
    expect(task.silent).toBe(false);
    expect(task.result).toContain('最终答复');
    expect(task.modelSends?.final).toBe('delivered');
    const cardTaskIds = h.sendCard.mock.calls.map(call => (call[1] as { task_id?: string })?.task_id ?? '');
    expect(cardTaskIds.some(id => id.endsWith('-final'))).toBe(true);
    expect(cardTaskIds.some(id => id.endsWith('-controls'))).toBe(true);
    // The final answer itself went out as a separate message with the group head.
    expect(h.sends().some(e => e.text.includes('最终答复'))).toBe(true);
  });
});

describe('R2 review fixes: long finals, privacy policy, shared card throttle, result adoption', () => {
  it('sends an over-budget final as chunked separate messages instead of a clipped delivered card frame', async () => {
    const h = harness(CARD);
    await h.start();
    const tail = 'TAIL_MARKER_4851_END';
    const longFinal = `${'答'.repeat(8000)}${tail}`; // ~24KB UTF-8 + marker > 20KB card frame
    const sent = h.model('final', longFinal);
    await h.bridge.tick();
    const outcome = await sent.outcome();
    expect(outcome.status).toBe('delivered');
    const task = Object.values(h.bridge.state.tasks)[0];
    expect(task.modelSends?.final).toBe('delivered');
    expect(task.modelSends?.finalText).toBe(longFinal);
    expect(task.modelSends?.cardClosed).toBe(true);
    // The full answer — including the tail that head-clipping would lose —
    // reaches the platform in the separate chunked messages.
    const separateText = h.sends().map(e => e.text).join('\n');
    expect(separateText).toContain(tail);
    expect((separateText.match(/答/g) ?? []).length).toBe(8000);
    // The final body never went into a card frame (no silent truncation).
    expect(h.frames().some(f => f.text.includes(tail))).toBe(false);
    // The card was closed with a finish frame.
    expect(h.frames().some(f => f.finish === true)).toBe(true);
  });

  it('re-sanitizes the composed card frame with the current policy after a privacy switch', async () => {
    const policy: Partial<WecomBridgePolicy> & Record<string, unknown> = {
      disableStreamingCard: false,
      replyCardMode: 'unified',
      hideLocalAddresses: false,
    };
    const h = harness(policy);
    await h.start();
    h.model('progress', '请看路径 /home/alice/secret-4851/log.txt 的内容');
    await h.bridge.tick();
    expect(h.frames().at(-1)!.text).toContain('secret-4851');
    // Hot-switch the privacy policy mid-turn (Dashboard save while the turn runs).
    policy.hideLocalAddresses = true;
    h.later(WECOM_MODEL_SEND_CARD_INTERVAL_MS);
    h.model('progress', '第二条进度 PROGRESS_TWO_4851');
    await h.bridge.tick();
    const frame = h.frames().at(-1)!.text;
    expect(frame).toContain('PROGRESS_TWO_4851');
    expect(frame).not.toContain('secret-4851');
  });

  it('coalesces model and gateway progress into one card frame in the same tick (no double frame)', async () => {
    const h = harness(CARD);
    await h.start();
    (h.core as any).progress = vi.fn(async () => ({
      turnId: 'turn',
      workerGeneration: 2,
      entries: [{ kind: 'text', text: 'AUTO_PROGRESS_4851' }],
    }));
    h.model('progress', 'MODEL_PROGRESS_4851');
    const framesBefore = h.frames().length;
    await h.bridge.tick();
    const newFrames = h.frames().slice(framesBefore);
    // Exactly one card frame this tick; progress is prepared before model sends
    // compose, so the merged frame carries BOTH the model and the auto progress.
    expect(newFrames).toHaveLength(1);
    expect(newFrames[0].text).toContain('MODEL_PROGRESS_4851');
    expect(newFrames[0].text).toContain('AUTO_PROGRESS_4851');
    // A second tick with unchanged progress text writes no duplicate frame.
    const framesAfterFirst = h.frames().length;
    await h.bridge.tick();
    expect(h.frames().length).toBe(framesAfterFirst);
  });

  it('keeps emitting changed gateway progress on consecutive ticks (no cross-tick throttle regression)', async () => {
    // The wecom-silent-turn contract: each manual tick with a new progress text
    // produces its own frame even when ticks are milliseconds apart.
    const h = harness(CARD);
    await h.start();
    const progressTexts = ['步骤 1', '步骤 2'];
    let call = 0;
    (h.core as any).progress = vi.fn(async () => ({
      turnId: 'turn', workerGeneration: 1, dispatchAttempt: 1,
      entries: [{ kind: 'text', text: progressTexts[Math.min(call++, progressTexts.length - 1)] }],
    }));
    await h.bridge.tick();
    await h.bridge.tick();
    const progressFrames = h.frames().filter(f => f.finish === false && f.text !== '正在处理…');
    expect(progressFrames.map(f => f.text)).toEqual(['步骤 1', '步骤 2']);
  });

  it('adopts a delivered model final into task.result so summary/history/output see the answer', async () => {
    const h = harness(NO_CARD);
    await h.start();
    h.model('final', '最终答复正文_ADOPT_4851');
    await h.bridge.tick();
    h.end(''); // model ended with BOTMUX_NOTHING_TO_SEND -> empty core output
    await h.bridge.tick();
    const task = Object.values(h.bridge.state.tasks)[0];
    expect(task.silent).toBe(false);
    expect(task.result).toContain('最终答复正文_ADOPT_4851');
  });

  it('still sends feedback/controls cards for a legacy silent record whose delivered final has no finalText', async () => {    const h = harness({
      disableStreamingCard: true,
      replyCardActions: true,
      feedback: {
        enabled: true,
        buttons: [
          { key: 'up', label: '赞', style: 'primary' },
          { key: 'down', label: '踩', style: 'danger' },
        ],
      },
    } as Partial<WecomBridgePolicy>);
    await h.start();
    h.model('final', '旧记录里的最终答复');
    await h.bridge.tick();
    const task = Object.values(h.bridge.state.tasks)[0];
    // Resumed/upgraded task shape: post-settlement delivered task with a silent
    // flag and no adopted finalText (the results.ts silent-guard exception must
    // still send the auxiliary cards).
    task.delivered = true;
    delete task.modelSends!.finalText;
    task.silent = true;
    h.sendCard.mockClear();
    await h.bridge.auxiliaryCards(task);
    const cardTaskIds = h.sendCard.mock.calls.map(call => (call[1] as { task_id?: string })?.task_id ?? '');
    expect(cardTaskIds.some(id => id.endsWith('-final'))).toBe(true);
    expect(cardTaskIds.some(id => id.endsWith('-controls'))).toBe(true);
  });
});

describe('R3 review fixes: finalText adoption terminal state and CLI syntax', () => {
  it('adopts the delivered final on a completed turn even when core output also has un-delivered text', async () => {
    const h = harness(NO_CARD);
    await h.start();
    h.model('final', 'DELIVERED_FINAL_R3_4851');
    await h.bridge.tick();
    h.end('另一段未投递的核心总结 CORE_SUMMARY_R3');
    await h.bridge.tick();
    const task = Object.values(h.bridge.state.tasks)[0];
    expect(task.result).toContain('DELIVERED_FINAL_R3_4851');
    expect(task.result).not.toContain('CORE_SUMMARY_R3');
  });

  it('keeps the interrupted state message instead of overwriting it with a delivered final', async () => {
    const h = harness(NO_CARD);
    await h.start();
    h.model('final', 'FINAL_BEFORE_STOP_R3');
    await h.bridge.tick();
    h.end('', 'interrupted');
    await h.bridge.tick();
    const task = Object.values(h.bridge.state.tasks)[0];
    expect(task.result).toBe('任务已停止。');
  });
});

describe('R3 review fixes: card visibility invariant and parser syntax', () => {
  it('sends a model progress as its own message when a huge progress line would clip it out of the card frame', async () => {
    const h = harness(CARD);
    await h.start();
    (h.core as any).progress = vi.fn(async () => ({
      turnId: 'turn', workerGeneration: 1, dispatchAttempt: 1,
      entries: [{ kind: 'text', text: '自'.repeat(7000) }], // ~21KB, fills the 20KB frame tail
    }));
    const sent = h.model('progress', 'CRITICAL_MODEL_MARKER_4851');
    await h.bridge.tick();
    const outcome = await sent.outcome();
    // The model message must be confirmed via a separate message, not a card
    // frame whose tail clip removed it.
    expect(outcome.status).toBe('delivered');
    expect(h.sends().some(e => e.text.includes('CRITICAL_MODEL_MARKER_4851'))).toBe(true);
    expect(h.frames().some(f => f.text.includes('CRITICAL_MODEL_MARKER_4851'))).toBe(false);
  });
});

describe('R4 review fix: unified→legacy hot-switch in one tick must not double-deliver AUTO', () => {
  it('merges AUTO into the model card and suppresses the legacy separate copy when a model frame was written', async () => {
    const pol: any = { disableStreamingCard: false, replyCardMode: 'unified' };
    const h = harness(pol);
    await h.start();
    // Switch presentation mode before the tick that carries both the model send
    // and the fresh gateway progress (the R4 double-delivery shape).
    pol.replyCardMode = 'legacy';
    (h.core as any).progress = vi.fn(async () => ({
      turnId: 'turn', workerGeneration: 1, dispatchAttempt: 1,
      entries: [{ kind: 'text', text: 'AUTO_LEGACY_SAME_TICK_4851' }],
    }));
    h.model('progress', 'MODEL_LEGACY_SAME_TICK_4851');
    await h.bridge.tick();
    const merged = h.frames().at(-1)!;
    expect(merged.text).toContain('MODEL_LEGACY_SAME_TICK_4851');
    expect(merged.text).toContain('AUTO_LEGACY_SAME_TICK_4851');
    // The same AUTO must not also go out as a legacy separate message.
    expect(h.sends().some(e => e.text.includes('AUTO_LEGACY_SAME_TICK_4851'))).toBe(false);
    // The model progress was confirmed via the card channel.
    const task = Object.values(h.bridge.state.tasks)[0];
    const settled = Object.values(task.modelSends?.settled ?? {}) as any[];
    expect(settled.some(e => e.kind === 'progress' && e.state === 'delivered' && e.via === 'card')).toBe(true);
  });
});

describe('R6 review fixes: policy-only re-emit and proactive byte budget', () => {
  it('re-emits the card frame when only the privacy policy changes for identical progress text', async () => {
    const pol: any = { disableStreamingCard: false, replyCardMode: 'unified', hideLocalAddresses: false, workingDirectory: '/workspace' };
    const h = harness(pol);
    await h.start();
    (h.core as any).progress = vi.fn(async () => ({
      turnId: 'turn', workerGeneration: 1, dispatchAttempt: 1,
      entries: [{ kind: 'text', text: '/workspace/private-file' }],
    }));
    await h.bridge.tick();
    expect(h.frames().at(-1)!.text).toContain('/workspace/private-file');
    // Same core progress, only the privacy policy flips: the card must be
    // re-composed under the new policy instead of keeping the unredacted frame.
    pol.hideLocalAddresses = true;
    await h.bridge.tick();
    const redacted = h.frames().at(-1)!.text;
    expect(redacted).not.toContain('/workspace/private-file');
    expect(redacted).toContain('private-file');
    // Unchanged presentation on the next tick must not resend.
    const frameCount = h.frames().length;
    await h.bridge.tick();
    expect(h.frames().length).toBe(frameCount);
  });

  it('keeps every group final message within the 3000-byte budget including attribution head and part markers', async () => {
    const h = harness(NO_CARD);
    await h.start();
    // 'x' does not occur in the group attribution head (which contains the
    // userId "alice"), so counting body chars stays exact across chunks.
    const body = 'x'.repeat(3000); // exactly the old chunk budget; the group head previously pushed the single message to 3032 bytes
    h.model('final', body);
    await h.bridge.tick();
    const messages = h.sends();
    expect(messages.length).toBeGreaterThan(1); // head + marker overhead forces splitting
    for (const m of messages) {
      expect(Buffer.byteLength(m.text, 'utf8')).toBeLessThanOrEqual(3000);
      expect(m.text.startsWith('用户 alice 的任务结果：')).toBe(true);
    }
    // All 3000 body bytes survive across the chunked messages.
    expect(messages.map(m => (m.text.match(/x/g) ?? []).length).reduce((a, b) => a + b, 0)).toBe(3000);
  });
});

describe('R7 review fix: failed progress emission retries on the next identical poll', () => {
  async function runRetryScenario(mode: 'unified' | 'legacy', marker: string) {
    const pol: any = mode === 'unified'
      ? { disableStreamingCard: false, replyCardMode: 'unified' }
      : { disableStreamingCard: false, replyCardMode: 'legacy' };
    const h = harness(pol);
    await h.start();
    (h.core as any).progress = vi.fn(async () => ({
      turnId: 'turn', workerGeneration: 1, dispatchAttempt: 1,
      entries: [{ kind: 'text', text: marker }],
    }));
    if (mode === 'unified') {
      h.transport.reply.mockRejectedValueOnce(new Error('transient card reject'));
    } else {
      h.transport.send.mockRejectedValueOnce(new Error('transient send reject'));
    }
    // Tick 1: emission fails once; the new presentation must be rolled back.
    await h.bridge.tick();
    const taskAfterFail = Object.values(h.bridge.state.tasks)[0] as any;
    expect(taskAfterFail.progressText).not.toContain(marker);
    // Tick 2: transport recovered -> the identical progress is emitted.
    await h.bridge.tick();
    // Tick 3: unchanged presentation -> no duplicate emission.
    await h.bridge.tick();
    return h;
  }

  it('unified card: retries a rejected frame on the next poll and does not duplicate', async () => {
    const h = await runRetryScenario('unified', 'RETRY_ME_CARD_4851');
    const frames = h.frames().filter(f => f.text?.includes('RETRY_ME_CARD_4851'));
    expect(frames).toHaveLength(1);
  });

  it('legacy separate message: retries a rejected send on the next poll and does not duplicate', async () => {
    const h = await runRetryScenario('legacy', 'RETRY_ME_LEGACY_4851');
    const sends = h.sends().filter(e => e.text.includes('RETRY_ME_LEGACY_4851'));
    expect(sends).toHaveLength(1);
  });
});
