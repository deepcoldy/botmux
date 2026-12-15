import { describe, expect, it, vi } from 'vitest';
import { streamingCardDisabledFor } from '../src/daemon.js';
import { streamingCardDisabled } from '../src/core/worker-pool.js';
import { dutyHistoryTurnPrefix, dutyPublishTurnPrefix } from '../src/utils/duty-turn.js';
import type { DaemonSession } from '../src/core/types.js';
import { loadWorkerPoolMessageHandlers } from './helpers/worker-pool-message-harness.js';

// 源码结构护栏(K4)：daemon.ts 与 worker-pool.ts 各有一份流式卡片抑制谓词，
// 本用例直接在两个真实导出的谓词上断言同一策略，守的是「持久 duty 标记不得
// 把该会话后续普通飞书回合的流式卡片永久关掉」这一行为不变量。
function fixture(init: {
  dutyPrivateTranscript?: boolean;
  currentTurnId?: string;
  pendingWaitPromises?: Map<string, { started?: boolean; expired?: boolean; start?: () => void }>;
} = {}): DaemonSession {
  return {
    larkAppId: 'cli_test',
    chatId: 'oc_topic',
    chatType: 'group',
    currentTurnId: init.currentTurnId ?? 'om_normal_turn',
    pendingWaitPromises: init.pendingWaitPromises,
    session: {
      sessionId: 's1',
      larkAppId: 'cli_test',
      chatId: 'oc_topic',
      chatType: 'group',
      scope: 'thread',
      ...(init.dutyPrivateTranscript ? { dutyPrivateTranscript: true } : {}),
    },
  } as unknown as DaemonSession;
}

const predicates = [
  ['daemon.streamingCardDisabledFor', streamingCardDisabledFor],
  ['worker-pool.streamingCardDisabled', streamingCardDisabled],
] as const;

describe.each(predicates)('%s', (_name, disabled) => {
  it('suppresses the exact personal-result turn while leaving subsequent ordinary turns available', () => {
    const ds = fixture();
    const turnId = 'schedule:abcdef12:00000000-0000-4000-8000-000000000001';
    ds.currentTurnId = turnId;
    ds.session.scheduledRun = { taskId: 'abcdef12', runId: 'run-private', turnId,
      resultDelivery: { users: ['ou_private'], chats: [] } };
    expect(disabled(ds, turnId)).toBe(true);
    expect(disabled(ds)).toBe(true);
    expect(disabled(ds, 'om_followup')).toBe(false);
  });
  it('does not latch card suppression onto a later ordinary Feishu turn after a private duty turn', () => {
    const ds = fixture({ dutyPrivateTranscript: true });
    expect(disabled(ds, 'om_later_normal_reply')).toBe(false);
    expect(disabled(ds, 'om_normal_turn')).toBe(false);
  });

  it('keeps suppressing cards for the private history turn that set the marker', () => {
    const ds = fixture({ dutyPrivateTranscript: true });
    expect(disabled(ds, dutyHistoryTurnPrefix + 'abc-uuid')).toBe(true);
  });

  it('supports an authorized publish turn even before the persistent marker exists', () => {
    const ds = fixture();
    const publishTurn = dutyPublishTurnPrefix + (Date.now() + 300_000) + '_allowed-uuid';
    expect(disabled(ds, publishTurn)).toBe(true);
  });

  it('suppresses when no turn id is given but the current turn is a duty turn', () => {
    const ds = fixture({ dutyPrivateTranscript: true, currentTurnId: dutyHistoryTurnPrefix + 'current' });
    expect(disabled(ds)).toBe(true);
  });

  it('does not suppress a no-turn-id call on an ordinary current turn despite the marker', () => {
    const ds = fixture({ dutyPrivateTranscript: true, currentTurnId: 'om_current_normal' });
    expect(disabled(ds)).toBe(false);
  });

  it('does not suppress an ordinary turn while a duty input is only queued', () => {
    const ds = fixture({ pendingWaitPromises: new Map([[dutyHistoryTurnPrefix + 'queued', { started: false }]]) });
    expect(disabled(ds, 'om_card_update')).toBe(false);
    expect(disabled(ds)).toBe(false);
  });

  it('suppresses only no-id repaints after the duty turn actually starts, including after wait timeout', () => {
    const ds = fixture({ pendingWaitPromises: new Map([[dutyHistoryTurnPrefix + 'running', { started: true, expired: true }]]) });
    expect(disabled(ds, 'om_explicit_ordinary_turn')).toBe(false);
    expect(disabled(ds)).toBe(true);
  });

  it('does not let a recovered duty currentTurnId override an explicit subsequent ordinary turn', () => {
    const ds = fixture({ currentTurnId: dutyHistoryTurnPrefix + 'recovered' });
    expect(disabled(ds, 'om_next_ordinary_turn')).toBe(false);
    expect(disabled(ds)).toBe(true);
  });
});

it('marks a private history turn active from the real worker-start IPC branch', () => {
  const start = vi.fn();
  const turnId = dutyHistoryTurnPrefix + 'worker-start';
  const worker = {};
  const ds = fixture({ pendingWaitPromises: new Map([[turnId, { start }]]) });
  Object.assign(ds, { worker, workerGeneration: 7 });
  ds.session.workerGeneration = 7;
  const handle = loadWorkerPoolMessageHandlers(['duty_turn_started'], {
    ds, worker, workerGeneration: 7,
  });
  handle({ type: 'duty_turn_started', turnId });
  expect(start).toHaveBeenCalledOnce();
});
