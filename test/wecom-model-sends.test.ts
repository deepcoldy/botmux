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
import {
  WECOM_MODEL_SEND_CARD_INTERVAL_MS,
  WECOM_MODEL_SEND_SEPARATE_INTERVAL_MS,
  WECOM_MODEL_SEND_SEPARATE_MAX,
} from '../src/im/wecom/gateway/bridge/model-sends.js';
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
    end: (content: string) => { result = { ok: true, state: 'completed', output: { content } }; },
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
    const one = h.model('progress', '进度');
    await h.bridge.tick();
    await expect(one.outcome()).resolves.toEqual({ status: 'delivered', via: 'message' });
    expect(h.sends()).toEqual([{ kind: 'send', to: 'room', text: '进度' }]);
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

  // Mutation: dropping the interval check, or the per-turn cap, turns this red.
  it('limits messages of their own by interval and per turn, never the final answer', async () => {
    const h = harness(NO_CARD);
    await h.start();
    h.model('progress', 'p0');
    await h.bridge.tick();
    const tooSoon = h.model('progress', 'p1');
    await h.bridge.tick();
    await expect(tooSoon.outcome()).resolves.toEqual({ status: 'rejected', reason: 'rate_limited' });
    for (let index = 1; index < WECOM_MODEL_SEND_SEPARATE_MAX; index++) {
      h.later(WECOM_MODEL_SEND_SEPARATE_INTERVAL_MS);
      h.model('progress', `p${index + 1}`);
      await h.bridge.tick();
    }
    h.later(WECOM_MODEL_SEND_SEPARATE_INTERVAL_MS);
    const overCap = h.model('auxiliary', 'one too many');
    await h.bridge.tick();
    await expect(overCap.outcome()).resolves.toEqual({ status: 'rejected', reason: 'rate_limited' });
    const final = h.model('final', '答复');
    await h.bridge.tick();
    await expect(final.outcome()).resolves.toEqual({ status: 'delivered', via: 'message' });
    expect(h.sends()).toHaveLength(WECOM_MODEL_SEND_SEPARATE_MAX + 1);
  });

  it('reports a send the platform did not confirm as uncertain', async () => {
    const h = harness(NO_CARD);
    await h.start();
    h.transport.send.mockRejectedValueOnce(new WecomDeliveryUncertainError('ack lost'));
    const one = h.model('progress', '进度');
    await h.bridge.tick();
    await expect(one.outcome()).resolves.toEqual({ status: 'uncertain' });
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

  it('defers the gateway progress frame that would write the same card right after a model frame in one tick', async () => {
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
    // Exactly one card frame this tick: the model frame; the auto progress is
    // deferred by the shared 2s interval instead of a second frame ~ms later.
    expect(newFrames).toHaveLength(1);
    expect(newFrames[0].text).toContain('MODEL_PROGRESS_4851');
    expect(newFrames[0].text).not.toContain('AUTO_PROGRESS_4851');
    const task = Object.values(h.bridge.state.tasks)[0];
    expect(task.progressFramePending).toBe(true);
    // After the interval the deferred progress frame is flushed and merges both parts.
    h.later(WECOM_MODEL_SEND_CARD_INTERVAL_MS);
    await h.bridge.tick();
    const last = h.frames().at(-1)!.text;
    expect(last).toContain('AUTO_PROGRESS_4851');
    expect(last).toContain('MODEL_PROGRESS_4851');
    expect(Object.values(h.bridge.state.tasks)[0].progressFramePending).toBe(false);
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

  it('still sends feedback/controls cards for a legacy silent record whose delivered final has no finalText', async () => {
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
