/**
 * Contract tests for the ask broker — covers §3 lifecycle, canTalk-based click
 * authorization, §7 timeout, §8 invalidation. Card dispatch is mocked via a fake
 * AskCardDispatcher
 * so these tests stay IM-agnostic and run in pure node.
 *
 * Run:  pnpm vitest run test/ask-broker.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _allAskIds,
  _getPending,
  _pendingCount,
  _resetForTest,
  findPendingAskByAnchor,
  findPendingLegacyAskByCard,
  findPendingAskByCardForRootlessTopic,
  listPendingHostChoicesByAnchor,
  listPendingAsksByAnchor,
  invalidateAll,
  registerAsk,
  registerHostAsk,
  setCardDispatcher,
  setCanTalkChecker,
  setExplicitAskSessionChecker,
  submitAsk,
  submitAskFromDesktop,
  submitCustomReply,
  toggleAsk,
  tryResolveAsk,
} from '../src/core/ask-broker.js';
import type {
  AskCardDispatcher,
  AskOption,
  AskResult,
  CreateAskInput,
  PendingAsk,
} from '../src/core/ask-types.js';

const OPTIONS: AskOption[] = [
  { key: 'yes', label: '继续' },
  { key: 'no', label: '回滚' },
];

function makeInput(over: Partial<CreateAskInput> = {}): CreateAskInput {
  return {
    larkAppId: 'cli_app',
    chatId: 'oc_chat',
    rootMessageId: 'om_root',
    sessionId: 'sess-1',
    questions: [{ prompt: '继续发版吗？', options: OPTIONS, multiSelect: false }],
    timeoutMs: 5_000,
    ...over,
  };
}

function mockDispatcher(
  options: {
    send?: AskCardDispatcher['send'];
    onSettle?: AskCardDispatcher['onSettle'];
  } = {},
): AskCardDispatcher & {
  sendCalls: PendingAsk[];
  settleCalls: Array<{ ask: PendingAsk; result: AskResult }>;
} {
  const sendCalls: PendingAsk[] = [];
  const settleCalls: Array<{ ask: PendingAsk; result: AskResult }> = [];
  return {
    async send(ask) {
      sendCalls.push(ask);
      if (options.send) return options.send(ask);
      return { messageId: `om_card_${ask.askId}` };
    },
    onSettle(ask, result) {
      settleCalls.push({ ask, result });
      if (options.onSettle) return options.onSettle(ask, result);
    },
    sendCalls,
    settleCalls,
  };
}

// 默认 canTalk 放行集：模拟「这些 open_id 能在该 chat 跟 bot 说话」。
// 答复鉴权 = canTalk，故凡在此集合内者可作答，其余（ou_stranger / ou_other）拒绝。
const DEFAULT_TALKERS = new Set(['ou_owner', 'ou_a', 'ou_b', 'ou_u', 'ou_talker']);

beforeEach(() => {
  vi.useFakeTimers();
  _resetForTest();
  setCanTalkChecker((_app, _chat, openId) => DEFAULT_TALKERS.has(openId));
});

afterEach(() => {
  vi.useRealTimers();
  _resetForTest();
});

describe('registerAsk happy path', () => {
  it.each([0, 1])('rejects a click %i ms after the deadline before its timer runs', async offset => {
    const dispatcher = mockDispatcher();
    setCardDispatcher(dispatcher);
    const waiting = registerAsk(makeInput());
    await Promise.resolve();
    const card = dispatcher.sendCalls[0]!;
    vi.setSystemTime(card.deadlineAt + offset);
    expect(tryResolveAsk({ askId: card.askId, nonce: card.nonce, selected: 'yes', by: 'ou_owner' }))
      .toBe('already_settled');
    await expect(waiting).resolves.toMatchObject({ kind: 'timedOut', by: null, timedOut: true });
    await vi.runAllTimersAsync();
    expect(dispatcher.settleCalls).toHaveLength(1);
  });

  it('rejects an answer immediately after a no-deadline session closes, before the recovery sweep', async () => {
    const dispatcher = mockDispatcher();
    setCardDispatcher(dispatcher);
    let live = true;
    setExplicitAskSessionChecker(() => live);
    const waiting = registerHostAsk(makeInput({ originKind: 'host_explicit', requestId: 'closed', timeoutMs: 0 }));
    const card = dispatcher.sendCalls[0]!;
    live = false;
    expect(tryResolveAsk({ askId: card.askId, nonce: card.nonce, selected: 'yes', by: 'ou_owner' })).toBe('already_settled');
    await expect(waiting).resolves.toMatchObject({ kind: 'invalidated' });
  });

  it('keeps a managed explicit Ask pending without timers until an authorized winner or manual revocation', async () => {
    const dispatcher = mockDispatcher();
    setCardDispatcher(dispatcher);
    const input = makeInput({ originKind: 'host_explicit', requestId: 'indefinite', timeoutMs: 0,
      answererOpenId: 'ou_owner' });
    const waiting = registerHostAsk(input);
    await Promise.resolve();
    const card = dispatcher.sendCalls[0]!;
    expect(_getPending(card.askId)?.deadlineAt).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(30 * 24 * 3600_000);
    expect(_pendingCount()).toBe(1);
    await expect(registerHostAsk({ ...input, timeoutMs: 5000 })).resolves.toMatchObject({ kind: 'invalidated' });
    expect(tryResolveAsk({ askId: card.askId, nonce: card.nonce, selected: 'yes', by: 'ou_a' })).toBe('unauthorized');
    expect(tryResolveAsk({ askId: card.askId, nonce: 'old-nonce', selected: 'yes', by: 'ou_owner' })).toBe('stale');
    expect(tryResolveAsk({ askId: card.askId, nonce: card.nonce, selected: 'yes', by: 'ou_owner' })).toBe('accepted');
    expect(tryResolveAsk({ askId: card.askId, nonce: card.nonce, selected: 'no', by: 'ou_owner' })).toBe('already_settled');
    await expect(waiting).resolves.toMatchObject({ kind: 'answered', answers: [['yes']], by: 'ou_owner' });
    const revoked = registerHostAsk({ ...input, requestId: 'revoked' });
    await vi.advanceTimersByTimeAsync(30 * 24 * 3600_000);
    expect(invalidateAll('manually revoked')).toBe(1);
    await expect(revoked).resolves.toMatchObject({ kind: 'invalidated', reason: 'manually revoked' });
  });

  it.each(['hook', 'explicit', 'host_cross_principal_classification', 'host_explicit'])
  ('rejects unmanaged zero timeout from %s before creating a card', async originKind => {
    const dispatcher = mockDispatcher();
    setCardDispatcher(dispatcher);
    const input = makeInput({ originKind, requestId: 'unmanaged', timeoutMs: 0 });
    expect(() => originKind.startsWith('host_')
      ? registerHostAsk({ ...input, requestId: originKind === 'host_explicit' ? undefined : input.requestId })
      : registerAsk(input)).toThrow();
    expect(dispatcher.sendCalls).toHaveLength(0);
  });

  it('register → tryResolveAsk("yes") resolves with kind:answered', async () => {
    const d = mockDispatcher();
    setCardDispatcher(d);

    const p = registerAsk(makeInput());

    // Card dispatch is async — flush the microtask queue so send() runs
    // and cardMessageId is stored. Use a real-timers slip via Promise.resolve.
    await Promise.resolve();
    await Promise.resolve();
    expect(_pendingCount()).toBe(1);
    expect(d.sendCalls).toHaveLength(1);
    const [dispatched] = d.sendCalls;
    expect(dispatched.questions).toEqual([{ prompt: '继续发版吗？', options: OPTIONS, multiSelect: false }]);

    const outcome = tryResolveAsk({
      askId: dispatched.askId,
      nonce: dispatched.nonce,
      selected: 'yes',
      by: 'ou_owner',
    });
    expect(outcome).toBe('accepted');

    const result = await p;
    expect(result).toEqual({
      kind: 'answered',
      answers: [['yes']],
      by: 'ou_owner',
      comment: null,
      timedOut: false,
    });
    expect(_pendingCount()).toBe(0);
    expect(d.settleCalls).toHaveLength(1);
    expect(d.settleCalls[0]!.result.kind).toBe('answered');
  });

  it('captures cardMessageId once dispatcher.send resolves', async () => {
    const d = mockDispatcher({
      send: async () => ({ messageId: 'om_specific_card' }),
    });
    setCardDispatcher(d);

    registerAsk(makeInput());
    // Flush enough microtasks so registerAsk's `dispatcher.send(...).then(...)`
    // chain has run all three hops (caller microtask → send body resolve →
    // .then callback). Four ticks is overkill but cheap.
    for (let i = 0; i < 4; i++) await Promise.resolve();

    const askId = d.sendCalls[0]!.askId;
    const snap = _getPending(askId);
    expect(snap?.cardMessageId).toBe('om_specific_card');
  });
});

describe('tryResolveAsk gating', () => {
  it('pins a host-owned approval ask to one exact responder', async () => {
    const d = mockDispatcher();
    setCardDispatcher(d);
    const pending = registerAsk(makeInput({ answererOpenId: 'ou_a' }));
    await Promise.resolve();
    await Promise.resolve();
    const ask = d.sendCalls[0]!;

    expect(ask.answererOpenId).toBe('ou_a');
    expect(tryResolveAsk({
      askId: ask.askId,
      nonce: ask.nonce,
      selected: 'yes',
      by: 'ou_b',
    })).toBe('unauthorized');
    expect(tryResolveAsk({
      askId: ask.askId,
      nonce: ask.nonce,
      selected: 'yes',
      by: 'ou_a',
    })).toBe('accepted');
    await expect(pending).resolves.toMatchObject({ kind: 'answered', by: 'ou_a' });
  });

  it('persists chatType and forwards it to the canTalk checker', async () => {
    const d = mockDispatcher();
    setCardDispatcher(d);
    const checker = vi.fn((_app: string, _chat: string, _openId: string, chatType?: 'group' | 'p2p') =>
      chatType === 'p2p');
    setCanTalkChecker(checker);

    const pending = registerAsk(makeInput({ chatType: 'p2p' }));
    await Promise.resolve();
    await Promise.resolve();
    const ask = d.sendCalls[0]!;
    expect(ask.chatType).toBe('p2p');
    expect(tryResolveAsk({
      askId: ask.askId,
      nonce: ask.nonce,
      selected: 'yes',
      by: 'ou_p2p_user',
    })).toBe('accepted');
    await expect(pending).resolves.toMatchObject({ kind: 'answered', by: 'ou_p2p_user' });
    // 卡片点击路径不传 actor（Lark card-action 回调无 sender union/bot 标记）→ 第 5 参恒
    // undefined，checker 退化为纯 evaluateTalk(openId, chatType)。本用例只关心 chatType
    // 被转发；显式带上末尾 undefined 以对齐当前签名，而非锁死参数列表。
    expect(checker).toHaveBeenCalledWith('cli_app', 'oc_chat', 'ou_p2p_user', 'p2p', undefined);
  });

  it('returns "stale" for unknown askId', () => {
    const d = mockDispatcher();
    setCardDispatcher(d);
    expect(
      tryResolveAsk({
        askId: 'no-such-id',
        nonce: 'xxx',
        selected: 'yes',
        by: 'ou_owner',
      }),
    ).toBe('stale');
  });

  it('returns "stale" for nonce mismatch (covers daemon-restart stale card)', async () => {
    const d = mockDispatcher();
    setCardDispatcher(d);
    registerAsk(makeInput());
    await Promise.resolve();
    await Promise.resolve();
    const { askId } = d.sendCalls[0]!;
    expect(
      tryResolveAsk({
        askId,
        nonce: 'wrong-nonce',
        selected: 'yes',
        by: 'ou_owner',
      }),
    ).toBe('stale');
  });

  it('returns "unauthorized" when clicker cannot canTalk in this chat', async () => {
    const d = mockDispatcher();
    setCardDispatcher(d);
    registerAsk(makeInput());
    await Promise.resolve();
    await Promise.resolve();
    const { askId, nonce } = d.sendCalls[0]!;
    // ou_stranger 不在默认 canTalk 放行集 → unauthorized
    expect(
      tryResolveAsk({ askId, nonce, selected: 'yes', by: 'ou_stranger' }),
    ).toBe('unauthorized');
    // Ask still pending — caller may have spoofed; broker must not settle.
    expect(_pendingCount()).toBe(1);
  });

  it('returns "stale" when selected key is not in options (defensive)', async () => {
    const d = mockDispatcher();
    setCardDispatcher(d);
    registerAsk(makeInput());
    await Promise.resolve();
    await Promise.resolve();
    const { askId, nonce } = d.sendCalls[0]!;
    expect(
      tryResolveAsk({ askId, nonce, selected: 'maybe', by: 'ou_owner' }),
    ).toBe('stale');
  });

  it('returns "already_settled" for a second click after race winner', async () => {
    const d = mockDispatcher();
    setCardDispatcher(d);
    registerAsk(makeInput());
    await Promise.resolve();
    await Promise.resolve();
    const { askId, nonce } = d.sendCalls[0]!;

    expect(
      tryResolveAsk({ askId, nonce, selected: 'yes', by: 'ou_a' }),
    ).toBe('accepted');
    expect(
      tryResolveAsk({ askId, nonce, selected: 'no', by: 'ou_b' }),
    ).toBe('already_settled');
  });
});

describe('canTalk authorization (遵循 canTalk 权限)', () => {
  it('canTalk 命中 → 可作答（不依赖任何 approver 名单）', async () => {
    const d = mockDispatcher();
    setCardDispatcher(d);
    // 仅 ou_talker 能在该 chat 对话，其余拒绝（覆盖默认放行集）
    setCanTalkChecker((_app, chatId, openId) => chatId === 'oc_chat' && openId === 'ou_talker');
    registerAsk(makeInput());
    await Promise.resolve();
    await Promise.resolve();
    const { askId, nonce } = d.sendCalls[0]!;
    expect(tryResolveAsk({ askId, nonce, selected: 'yes', by: 'ou_talker' })).toBe('accepted');
  });

  it('canTalk 未命中 → unauthorized，ask 仍 pending', async () => {
    const d = mockDispatcher();
    setCardDispatcher(d);
    setCanTalkChecker(() => false);
    registerAsk(makeInput());
    await Promise.resolve();
    await Promise.resolve();
    const { askId, nonce } = d.sendCalls[0]!;
    expect(tryResolveAsk({ askId, nonce, selected: 'yes', by: 'ou_stranger' })).toBe('unauthorized');
    expect(_pendingCount()).toBe(1);
  });

  it('checker 未注入（degraded）→ 谁都不能答', async () => {
    const d = mockDispatcher();
    _resetForTest();        // 清空 beforeEach 注入的默认 checker
    setCardDispatcher(d);
    registerAsk(makeInput());
    await Promise.resolve();
    await Promise.resolve();
    const { askId, nonce } = d.sendCalls[0]!;
    expect(tryResolveAsk({ askId, nonce, selected: 'yes', by: 'ou_owner' })).toBe('unauthorized');
  });

  it('canTalk 放行覆盖 toggle / submitCustomReply 路径', async () => {
    const d = mockDispatcher();
    setCardDispatcher(d);
    setCanTalkChecker((_app, _chat, openId) => openId === 'ou_talker');
    registerAsk(makeInput({
      questions: [{ prompt: '多选？', options: OPTIONS, multiSelect: true }],
    }));
    await Promise.resolve();
    await Promise.resolve();
    const { askId, nonce } = d.sendCalls[0]!;
    // 非 canTalk 用户被拒（先于 settle 验证）
    expect(toggleAsk({ askId, nonce, questionIndex: 0, key: 'no', by: 'ou_stranger' })).toBe('unauthorized');
    // canTalk 用户可 toggle + 自定义文字作答
    expect(toggleAsk({ askId, nonce, questionIndex: 0, key: 'yes', by: 'ou_talker' })).toBe('toggled');
    expect(submitCustomReply({ askId, by: 'ou_talker', text: '我直接打字答' })).toBe('accepted');
  });
});

describe('timeout', () => {
  it('host ask starts its timeout only after the card is confirmed delivered', async () => {
    let confirmDelivery!: (value: { messageId: string }) => void;
    const d = mockDispatcher({
      send: () => new Promise<{ messageId: string }>((resolve) => {
        confirmDelivery = resolve;
      }),
    });
    setCardDispatcher(d);

    const p = registerHostAsk(makeInput({
      originKind: 'host_cross_principal_classification',
      requestId: 'classification-1',
      timeoutMs: 1_000,
    }));
    await Promise.resolve();
    expect(d.sendCalls).toHaveLength(1);
    expect(d.sendCalls[0]?.originKind).toBe('host_cross_principal_classification');

    vi.advanceTimersByTime(60_000);
    expect(_pendingCount()).toBe(1);

    confirmDelivery({ messageId: 'om_delivered' });
    await Promise.resolve();
    await Promise.resolve();
    vi.advanceTimersByTime(999);
    expect(_pendingCount()).toBe(1);
    vi.advanceTimersByTime(1);

    await expect(p).resolves.toMatchObject({ kind: 'timedOut', timedOut: true });
  });

  it('settles with kind:timedOut after deadlineMs elapses', async () => {
    const d = mockDispatcher();
    setCardDispatcher(d);
    const p = registerAsk(makeInput({ timeoutMs: 1_000 }));
    await Promise.resolve();
    await Promise.resolve();
    expect(_pendingCount()).toBe(1);

    vi.advanceTimersByTime(1_000);
    const result = await p;
    expect(result.kind).toBe('timedOut');
    expect(result.timedOut).toBe(true);
    expect(_pendingCount()).toBe(0);
    expect(d.settleCalls[0]!.result.kind).toBe('timedOut');
  });

  it('clicks shortly after timeout return "already_settled" (within retention window)', async () => {
    const d = mockDispatcher();
    setCardDispatcher(d);
    const p = registerAsk(makeInput({ timeoutMs: 1_000 }));
    await Promise.resolve();
    await Promise.resolve();
    const { askId, nonce } = d.sendCalls[0]!;
    vi.advanceTimersByTime(1_000);
    await p;

    // Settled entry is retained for SETTLED_RETENTION_MS (60s) so race-losers
    // get the precise "already_settled" outcome, not a generic "stale".
    expect(
      tryResolveAsk({ askId, nonce, selected: 'yes', by: 'ou_owner' }),
    ).toBe('already_settled');
  });

  it('clicks well past retention window return "stale"', async () => {
    const d = mockDispatcher();
    setCardDispatcher(d);
    const p = registerAsk(makeInput({ timeoutMs: 1_000 }));
    await Promise.resolve();
    await Promise.resolve();
    const { askId, nonce } = d.sendCalls[0]!;
    vi.advanceTimersByTime(1_000);
    await p;

    // Push Date.now() past the 60s retention horizon — the settled entry
    // should have been GC'd by the next click attempt.
    vi.advanceTimersByTime(120_000);
    expect(
      tryResolveAsk({ askId, nonce, selected: 'yes', by: 'ou_owner' }),
    ).toBe('stale');
  });
});

describe('invalidateAll', () => {
  it('settles every pending ask with kind:invalidated and clears registry', async () => {
    const d = mockDispatcher();
    setCardDispatcher(d);
    const p1 = registerAsk(makeInput({ sessionId: 'sess-a' }));
    const p2 = registerAsk(makeInput({ sessionId: 'sess-b' }));
    await Promise.resolve();
    await Promise.resolve();
    expect(_pendingCount()).toBe(2);

    const count = invalidateAll('daemon shutdown');
    expect(count).toBe(2);
    expect(_pendingCount()).toBe(0);

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.kind).toBe('invalidated');
    expect(r2.kind).toBe('invalidated');
    if (r1.kind === 'invalidated') {
      expect(r1.reason).toBe('daemon shutdown');
    }
  });

  it('returns 0 when no pending asks exist', () => {
    const d = mockDispatcher();
    setCardDispatcher(d);
    expect(invalidateAll('noop')).toBe(0);
  });
});

describe('dispatcher failure', () => {
  it('immediately settles the ask as invalidated if card dispatch throws', async () => {
    const d = mockDispatcher({
      send: async () => {
        throw new Error('lark 5xx');
      },
    });
    setCardDispatcher(d);

    const result = await registerAsk(makeInput());
    expect(result.kind).toBe('invalidated');
    if (result.kind === 'invalidated') {
      expect(result.reason).toMatch(/lark 5xx/);
    }
    expect(_pendingCount()).toBe(0);
  });

  it('throws synchronously if registerAsk is called before setCardDispatcher', () => {
    // _resetForTest() unwired the dispatcher; do not wire one here.
    expect(() => registerAsk(makeInput())).toThrowError(
      /cardDispatcher not wired/,
    );
  });
});

describe('onSettle hook is best-effort', () => {
  it('does not throw out of the broker even if onSettle throws', async () => {
    const d = mockDispatcher({
      onSettle: () => {
        throw new Error('patch failed');
      },
    });
    setCardDispatcher(d);
    const p = registerAsk(makeInput({ timeoutMs: 500 }));
    await Promise.resolve();
    await Promise.resolve();
    vi.advanceTimersByTime(500);
    // Must still resolve cleanly despite onSettle blowing up.
    const result = await p;
    expect(result.kind).toBe('timedOut');
  });
});

describe('toggleAsk + submitAsk', () => {
  it('多选：toggle 累积，submit 才 settle', async () => {
    _resetForTest();
    setCanTalkChecker((_app, _chat, openId) => DEFAULT_TALKERS.has(openId));
    setCardDispatcher({ send: async () => ({ messageId: 'm1' }) });
    const p = registerAsk({
      larkAppId: 'a', chatId: 'c', rootMessageId: null, sessionId: 's',
      questions: [{ prompt: 'pick', options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }], multiSelect: true }],
      timeoutMs: 60_000,
    });
    const askId = _allAskIds()[0]!;
    const nonce = _getPending(askId)!.nonce;
    // toggle 两个选项 — 不 settle
    expect(toggleAsk({ askId, nonce, questionIndex: 0, key: 'a', by: 'ou_u' })).toBe('toggled');
    expect(_pendingCount()).toBe(1);
    expect(toggleAsk({ askId, nonce, questionIndex: 0, key: 'b', by: 'ou_u' })).toBe('toggled');
    expect(_pendingCount()).toBe(1);
    // submit 用累积选中项 settle
    expect(submitAsk({ askId, nonce, by: 'ou_u' })).toBe('accepted');
    const r = await p;
    expect(r.kind).toBe('answered');
    if (r.kind === 'answered') expect([...r.answers[0]!].sort()).toEqual(['a', 'b']);
  });

  it('toggle 取消选中（再次 toggle 同一 key 去除）', async () => {
    _resetForTest();
    setCanTalkChecker((_app, _chat, openId) => DEFAULT_TALKERS.has(openId));
    setCardDispatcher({ send: async () => ({ messageId: 'm1' }) });
    const p = registerAsk({
      larkAppId: 'a', chatId: 'c', rootMessageId: null, sessionId: 's',
      questions: [{ prompt: 'pick', options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }], multiSelect: true }],
      timeoutMs: 60_000,
    });
    const askId = _allAskIds()[0]!;
    const nonce = _getPending(askId)!.nonce;
    // 选 a 后取消 a，最终只有 b
    expect(toggleAsk({ askId, nonce, questionIndex: 0, key: 'a', by: 'ou_u' })).toBe('toggled');
    expect(toggleAsk({ askId, nonce, questionIndex: 0, key: 'a', by: 'ou_u' })).toBe('toggled');
    expect(toggleAsk({ askId, nonce, questionIndex: 0, key: 'b', by: 'ou_u' })).toBe('toggled');
    expect(submitAsk({ askId, nonce, by: 'ou_u' })).toBe('accepted');
    const r = await p;
    if (r.kind === 'answered') expect([...r.answers[0]!]).toEqual(['b']);
  });

  it('单选：toggle 后再 toggle 同一 key，set 内只保留该 key', async () => {
    _resetForTest();
    setCanTalkChecker((_app, _chat, openId) => DEFAULT_TALKERS.has(openId));
    setCardDispatcher({ send: async () => ({ messageId: 'm1' }) });
    const p = registerAsk({
      larkAppId: 'a', chatId: 'c', rootMessageId: null, sessionId: 's',
      questions: [{ prompt: 'go', options: [{ key: 'y', label: '是' }, { key: 'n', label: '否' }], multiSelect: false }],
      timeoutMs: 60_000,
    });
    const askId = _allAskIds()[0]!;
    const nonce = _getPending(askId)!.nonce;
    // 单选 toggle：选 y → 选 n（不累积，只保留最后选的）
    expect(toggleAsk({ askId, nonce, questionIndex: 0, key: 'y', by: 'ou_u' })).toBe('toggled');
    expect(toggleAsk({ askId, nonce, questionIndex: 0, key: 'n', by: 'ou_u' })).toBe('toggled');
    expect(submitAsk({ askId, nonce, by: 'ou_u' })).toBe('accepted');
    const r = await p;
    if (r.kind === 'answered') expect(r.answers).toEqual([['n']]);
  });

  it('单问单选：submit 携带显式 selections', async () => {
    _resetForTest();
    setCanTalkChecker((_app, _chat, openId) => DEFAULT_TALKERS.has(openId));
    setCardDispatcher({ send: async () => ({ messageId: 'm1' }) });
    const p = registerAsk({
      larkAppId: 'a', chatId: 'c', rootMessageId: null, sessionId: 's',
      questions: [{ prompt: 'go', options: [{ key: 'y', label: '是' }, { key: 'n', label: '否' }], multiSelect: false }],
      timeoutMs: 60_000,
    });
    const askId = _allAskIds()[0]!;
    const nonce = _getPending(askId)!.nonce;
    expect(submitAsk({ askId, nonce, by: 'ou_u', selections: [['y']] })).toBe('accepted');
    const r = await p;
    if (r.kind === 'answered') expect(r.answers).toEqual([['y']]);
  });

  it('未授权 toggle/submit 不改变状态', async () => {
    _resetForTest();
    setCanTalkChecker((_app, _chat, openId) => DEFAULT_TALKERS.has(openId));
    setCardDispatcher({ send: async () => ({ messageId: 'm1' }) });
    registerAsk({
      larkAppId: 'a', chatId: 'c', rootMessageId: null, sessionId: 's',
      questions: [{ prompt: 'pick', options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }], multiSelect: true }],
      timeoutMs: 60_000,
    });
    const askId = _allAskIds()[0]!;
    const nonce = _getPending(askId)!.nonce;
    // 未授权用户 toggle → unauthorized，状态不变
    expect(toggleAsk({ askId, nonce, questionIndex: 0, key: 'a', by: 'ou_other' })).toBe('unauthorized');
    expect(_pendingCount()).toBe(1);
    // 未授权用户 submit → unauthorized，状态不变
    expect(submitAsk({ askId, nonce, by: 'ou_other' })).toBe('unauthorized');
    expect(_pendingCount()).toBe(1);
  });

  it('toggleAsk 返回 stale（未知 askId）', () => {
    _resetForTest();
    setCanTalkChecker((_app, _chat, openId) => DEFAULT_TALKERS.has(openId));
    setCardDispatcher({ send: async () => ({ messageId: 'm1' }) });
    expect(toggleAsk({ askId: 'no-such', nonce: 'x', questionIndex: 0, key: 'a', by: 'ou_u' })).toBe('stale');
  });

  it('submitAsk 返回 stale（未知 askId）', () => {
    _resetForTest();
    setCanTalkChecker((_app, _chat, openId) => DEFAULT_TALKERS.has(openId));
    setCardDispatcher({ send: async () => ({ messageId: 'm1' }) });
    expect(submitAsk({ askId: 'no-such', nonce: 'x', by: 'ou_u' })).toBe('stale');
  });

  it('toggleAsk 返回 stale（options 中不存在的 key）', async () => {
    _resetForTest();
    setCanTalkChecker((_app, _chat, openId) => DEFAULT_TALKERS.has(openId));
    setCardDispatcher({ send: async () => ({ messageId: 'm1' }) });
    registerAsk({
      larkAppId: 'a', chatId: 'c', rootMessageId: null, sessionId: 's',
      questions: [{ prompt: 'pick', options: [{ key: 'a', label: 'A' }], multiSelect: true }],
      timeoutMs: 60_000,
    });
    const askId = _allAskIds()[0]!;
    const nonce = _getPending(askId)!.nonce;
    expect(toggleAsk({ askId, nonce, questionIndex: 0, key: 'z', by: 'ou_u' })).toBe('stale');
  });

  it('submitAsk 单选问题未选任何项时返回 stale', async () => {
    _resetForTest();
    setCanTalkChecker((_app, _chat, openId) => DEFAULT_TALKERS.has(openId));
    setCardDispatcher({ send: async () => ({ messageId: 'm1' }) });
    registerAsk({
      larkAppId: 'a', chatId: 'c', rootMessageId: null, sessionId: 's',
      questions: [{ prompt: 'go', options: [{ key: 'y', label: '是' }, { key: 'n', label: '否' }], multiSelect: false }],
      timeoutMs: 60_000,
    });
    const askId = _allAskIds()[0]!;
    const nonce = _getPending(askId)!.nonce;
    // 未 toggle 任何项直接 submit，单选问题没选 → stale
    expect(submitAsk({ askId, nonce, by: 'ou_u' })).toBe('stale');
    expect(_pendingCount()).toBe(1);
  });

  it('submitAsk 全多选 + 全空 + 无 confirmEmpty → needs_empty_confirm（不 settle）', async () => {
    _resetForTest();
    setCanTalkChecker((_app, _chat, openId) => DEFAULT_TALKERS.has(openId));
    setCardDispatcher({ send: async () => ({ messageId: 'm1' }) });
    registerAsk({
      larkAppId: 'a', chatId: 'c', rootMessageId: null, sessionId: 's',
      questions: [{ prompt: 'pick', options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }], multiSelect: true }],
      timeoutMs: 60_000,
    });
    const askId = _allAskIds()[0]!;
    const nonce = _getPending(askId)!.nonce;
    // 一个都没勾直接 submit：全多选 → 空是合法答案，但先要二次确认
    expect(submitAsk({ askId, nonce, by: 'ou_u' })).toBe('needs_empty_confirm');
    expect(_getPending(askId)?.settled).toBe(false); // 不 settle
  });

  it('submitAsk 全多选 + 全空 + confirmEmpty:true → accepted（settle 空答案）', async () => {
    _resetForTest();
    setCanTalkChecker((_app, _chat, openId) => DEFAULT_TALKERS.has(openId));
    setCardDispatcher({ send: async () => ({ messageId: 'm1' }) });
    const p = registerAsk({
      larkAppId: 'a', chatId: 'c', rootMessageId: null, sessionId: 's',
      questions: [{ prompt: 'pick', options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }], multiSelect: true }],
      timeoutMs: 60_000,
    });
    const askId = _allAskIds()[0]!;
    const nonce = _getPending(askId)!.nonce;
    expect(submitAsk({ askId, nonce, by: 'ou_u', confirmEmpty: true })).toBe('accepted');
    const r = await p;
    if (r.kind === 'answered') expect(r.answers).toEqual([[]]); // 空答案
  });

  it('submitAsk 混合 [单选,多选] 全空 → stale（不进 needs_empty_confirm）', async () => {
    _resetForTest();
    setCanTalkChecker((_app, _chat, openId) => DEFAULT_TALKERS.has(openId));
    setCardDispatcher({ send: async () => ({ messageId: 'm1' }) });
    registerAsk({
      larkAppId: 'a', chatId: 'c', rootMessageId: null, sessionId: 's',
      questions: [
        { prompt: 'q1', options: [{ key: 'y', label: 'Y' }, { key: 'n', label: 'N' }], multiSelect: false },
        { prompt: 'q2', options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }], multiSelect: true },
      ],
      timeoutMs: 60_000,
    });
    const askId = _allAskIds()[0]!;
    const nonce = _getPending(askId)!.nonce;
    // 有单选未选 → 空非有效答案，单选约束先判 stale，绝不 arm（否则二次确认死路）
    expect(submitAsk({ askId, nonce, by: 'ou_u' })).toBe('stale');
    // confirmEmpty:true 也一样 stale（单选约束不因确认而放宽）
    expect(submitAsk({ askId, nonce, by: 'ou_u', confirmEmpty: true })).toBe('stale');
    expect(_getPending(askId)?.settled).toBe(false);
  });

  it('submitAsk 全多选全空：坏 nonce / 未授权 优先于 needs_empty_confirm', async () => {
    _resetForTest();
    setCanTalkChecker((_app, _chat, openId) => DEFAULT_TALKERS.has(openId));
    setCardDispatcher({ send: async () => ({ messageId: 'm1' }) });
    registerAsk({
      larkAppId: 'a', chatId: 'c', rootMessageId: null, sessionId: 's',
      questions: [{ prompt: 'pick', options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }], multiSelect: true }],
      timeoutMs: 60_000,
    });
    const askId = _allAskIds()[0]!;
    const nonce = _getPending(askId)!.nonce;
    // 坏 nonce → stale（不 arm）
    expect(submitAsk({ askId, nonce: 'wrong', by: 'ou_u' })).toBe('stale');
    // 未授权 → unauthorized（不 arm）
    expect(submitAsk({ askId, nonce, by: 'ou_other' })).toBe('unauthorized');
    expect(_getPending(askId)?.settled).toBe(false);
  });

  it('submitAsk 拒绝超出真实问题数的 selections（额外槽不绕过确认、不进结果）', async () => {
    _resetForTest();
    setCanTalkChecker((_app, _chat, openId) => DEFAULT_TALKERS.has(openId));
    setCardDispatcher({ send: async () => ({ messageId: 'm1' }) });
    const p = registerAsk({
      larkAppId: 'a', chatId: 'c', rootMessageId: null, sessionId: 's',
      questions: [{ prompt: 'pick', options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }], multiSelect: true }],
      timeoutMs: 60_000,
    });
    const askId = _allAskIds()[0]!;
    const nonce = _getPending(askId)!.nonce;
    // 单问 ask 却传 2 槽（q0 空 + 伪造 q1 非空）：额外槽不得让 needs_empty_confirm 被绕过，
    // 也不得混进结果。规范化后长度 > questions.length → 直接 stale。
    expect(submitAsk({ askId, nonce, by: 'ou_u', selections: [[], ['bogus']] })).toBe('stale');
    expect(_getPending(askId)?.settled).toBe(false);
    // 真正的全空提交仍走二次确认（证明上面的 stale 来自「超长」而非误伤空提交）
    expect(submitAsk({ askId, nonce, by: 'ou_u', selections: [[]] })).toBe('needs_empty_confirm');
    expect(_getPending(askId)?.settled).toBe(false);
    // confirmEmpty 落地空答案，结果恰好 1 槽、无越界内容
    expect(submitAsk({ askId, nonce, by: 'ou_u', selections: [[]], confirmEmpty: true })).toBe('accepted');
    const r = await p;
    if (r.kind === 'answered') expect(r.answers).toEqual([[]]);
  });

  it('submitAsk 缺失尾部 selections 按空集补齐（兼容旧 form 只回前 N 问）', async () => {
    _resetForTest();
    setCanTalkChecker((_app, _chat, openId) => DEFAULT_TALKERS.has(openId));
    setCardDispatcher({ send: async () => ({ messageId: 'm1' }) });
    const p = registerAsk({
      larkAppId: 'a', chatId: 'c', rootMessageId: null, sessionId: 's',
      questions: [
        { prompt: 'q1', options: [{ key: 'y', label: 'Y' }, { key: 'n', label: 'N' }], multiSelect: false },
        { prompt: 'q2', options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }], multiSelect: true },
      ],
      timeoutMs: 60_000,
    });
    const askId = _allAskIds()[0]!;
    const nonce = _getPending(askId)!.nonce;
    // 只传 q0（单选选 y），省略尾部多选 q1 → 规范化补 [] → 合法 settle 为 [['y'],[]]
    expect(submitAsk({ askId, nonce, by: 'ou_u', selections: [['y']] })).toBe('accepted');
    const r = await p;
    if (r.kind === 'answered') expect(r.answers).toEqual([['y'], []]);
  });

  it('submitAskFromDesktop 同样拒绝超长 selections', async () => {
    _resetForTest();
    setCanTalkChecker((_app, _chat, openId) => DEFAULT_TALKERS.has(openId));
    setCardDispatcher({ send: async () => ({ messageId: 'm1' }) });
    registerAsk({
      larkAppId: 'a', chatId: 'c', rootMessageId: null, sessionId: 's',
      questions: [{ prompt: 'pick', options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }], multiSelect: true }],
      timeoutMs: 60_000,
    });
    const askId = _allAskIds()[0]!;
    expect(submitAskFromDesktop({ askId, selections: [[], ['bogus']], by: 'ou_desk' })).toBe('stale');
    expect(_getPending(askId)?.settled).toBe(false);
  });

  it('_allAskIds 返回所有未 settle 及已 settle(retention 内)的 askId', async () => {
    _resetForTest();
    setCanTalkChecker((_app, _chat, openId) => DEFAULT_TALKERS.has(openId));
    setCardDispatcher({ send: async () => ({ messageId: 'm1' }) });
    registerAsk(makeInput({ sessionId: 'sx' }));
    registerAsk(makeInput({ sessionId: 'sy' }));
    const ids = _allAskIds();
    expect(ids).toHaveLength(2);
  });
});

describe('自定义回复 findPendingAskByAnchor + submitCustomReply', () => {
  it('findPendingAskByAnchor: 按 (larkAppId, chatId, rootMessageId=anchor) 命中未 settle 的 ask', async () => {
    const d = mockDispatcher();
    setCardDispatcher(d);
    registerAsk(makeInput());
    await Promise.resolve();
    await Promise.resolve();
    const found = findPendingAskByAnchor({ larkAppId: 'cli_app', chatId: 'oc_chat', anchor: 'om_root' });
    expect(found?.askId).toBe(d.sendCalls[0]!.askId);
  });

  it('findPendingAskByAnchor: chat-scope（rootMessageId=null）按 chatId 作为 anchor 命中', async () => {
    const d = mockDispatcher();
    setCardDispatcher(d);
    registerAsk(makeInput({ rootMessageId: null }));
    await Promise.resolve();
    await Promise.resolve();
    const found = findPendingAskByAnchor({ larkAppId: 'cli_app', chatId: 'oc_chat', anchor: 'oc_chat' });
    expect(found?.askId).toBe(d.sendCalls[0]!.askId);
  });

  it('群级 ask 不作为同群话题文字的候选，话题与群级候选各自隔离', async () => {
    const d = mockDispatcher();
    setCardDispatcher(d);
    registerAsk(makeInput({ rootMessageId: null, sessionId: 'chat-session' }));
    await Promise.resolve();
    await Promise.resolve();
    const groupId = d.sendCalls[0]!.askId;
    const topic = { larkAppId: 'cli_app', chatId: 'oc_chat', anchor: 'om_root' };
    expect(findPendingAskByAnchor(topic)).toBeUndefined();
    expect(listPendingAsksByAnchor(topic)).toEqual([]);
    expect(listPendingAsksByAnchor({ ...topic, anchor: 'oc_chat', messageRootId: 'om_root' })).toEqual([]);
    expect(listPendingAsksByAnchor({ ...topic, anchor: 'oc_chat', messageRootId: null }).map(ask => ask.askId)).toEqual([groupId]);

    registerAsk(makeInput());
    await Promise.resolve();
    await Promise.resolve();
    const topicId = d.sendCalls[1]!.askId;
    expect(findPendingAskByAnchor(topic)?.askId).toBe(topicId);
    expect(listPendingAsksByAnchor(topic).map(ask => ask.askId)).toEqual([topicId]);
    expect(listPendingAsksByAnchor({ ...topic, anchor: 'oc_chat' }).map(ask => ask.askId)).toEqual([groupId]);
    expect(listPendingAsksByAnchor({ ...topic, anchor: 'om_other' })).toEqual([]);
    expect(listPendingAsksByAnchor({ ...topic, chatId: 'oc_other' })).toEqual([]);

    registerAsk(makeInput({ rootMessageId: null, cardRootMessageId: 'om_chat_topic', sessionId: 'chat-topic-session' }));
    await Promise.resolve();
    await Promise.resolve();
    const chatTopicId = d.sendCalls[2]!.askId;
    expect(listPendingAsksByAnchor({ larkAppId: 'cli_app', chatId: 'oc_chat', anchor: 'oc_chat', messageRootId: 'om_chat_topic' }).map(ask => ask.askId))
      .toEqual([chatTopicId]);
    expect(listPendingAsksByAnchor({ larkAppId: 'cli_app', chatId: 'oc_chat', anchor: 'oc_chat', messageRootId: null }).map(ask => ask.askId))
      .toEqual([groupId]);
    expect(listPendingAsksByAnchor({ larkAppId: 'cli_app', chatId: 'oc_chat', anchor: 'oc_chat', messageRootId: 'om_root' }).map(ask => ask.askId))
      .toEqual([topicId]);
  });

  it.each(['host_cross_principal_classification', 'host_cross_principal_wait', 'host_cross_principal_owner'] as const)
  ('rootless %s 仅保留折叠会话的群内选择词答复，独立 thread 未引用不命中且精确 Ask 优先', async originKind => {
    const d = mockDispatcher();
    setCardDispatcher(d);
    void registerHostAsk(makeInput({ rootMessageId: null, originKind, requestId: originKind }));
    await vi.waitFor(() => expect(d.sendCalls).toHaveLength(1));
    const hostId = d.sendCalls[0]!.askId;
    const foldedRoute = { larkAppId: 'cli_app', chatId: 'oc_chat', anchor: 'oc_chat', messageRootId: 'om_native_choice' };
    expect(listPendingAsksByAnchor(foldedRoute)).toEqual([]);
    expect(listPendingHostChoicesByAnchor({ ...foldedRoute, by: 'ou_owner' }).map(ask => ask.askId)).toEqual([hostId]);
    expect(listPendingHostChoicesByAnchor({ ...foldedRoute, by: 'ou_owner', sessionId: 'sess-other' })).toEqual([]);
    const independentRoute = { larkAppId: 'cli_app', chatId: 'oc_chat',
      anchor: 'om_native_choice', messageRootId: 'om_native_choice' };
    expect(listPendingHostChoicesByAnchor({ ...independentRoute, by: 'ou_owner' })).toEqual([]);
    expect(findPendingAskByAnchor({ larkAppId: 'cli_app', chatId: 'oc_other',
      anchor: 'om_native_choice', messageRootId: 'om_native_choice' })).toBeUndefined();

    // A normal exact-topic Ask wins over the rootless host-choice fallback.
    void registerAsk(makeInput({ rootMessageId: 'om_native_choice', sessionId: 'sess-exact-choice' }));
    await vi.waitFor(() => expect(d.sendCalls).toHaveLength(2));
    const exactId = d.sendCalls[1]!.askId;
    expect(listPendingAsksByAnchor(foldedRoute).map(ask => ask.askId)).toEqual([exactId]);
    // Explicitly quoting the host card still identifies it from an independent thread.
    expect(findPendingLegacyAskByCard({ larkAppId: 'cli_app', chatId: 'oc_chat',
      anchor: 'om_native_choice', cardMessageId: `om_card_${hostId}` })?.askId).toBe(hostId);
  });

  it('交叉身份选择卡一旦带冻结话题根，就不使用 rootless 群内回退', async () => {
    const d = mockDispatcher();
    setCardDispatcher(d);
    void registerHostAsk(makeInput({ rootMessageId: null, cardRootMessageId: 'om_frozen_choice',
      originKind: 'host_cross_principal_wait', requestId: 'wait-frozen-choice' }));
    await vi.waitFor(() => expect(d.sendCalls).toHaveLength(1));
    const askId = d.sendCalls[0]!.askId;
    expect(findPendingAskByAnchor({ larkAppId: 'cli_app', chatId: 'oc_chat',
      anchor: 'oc_chat', messageRootId: 'om_frozen_choice' })?.askId).toBe(askId);
    expect(findPendingAskByAnchor({ larkAppId: 'cli_app', chatId: 'oc_chat',
      anchor: 'oc_chat', messageRootId: 'om_other_choice' })).toBeUndefined();
  });

  it('瘦话题精确卡片定位保留 app/chat 与回答人隔离，不放宽普通 ask 的结算权限', async () => {
    const d = mockDispatcher();
    setCardDispatcher(d);
    const waiting = registerAsk(makeInput({ answererOpenId: 'ou_owner', requestId: 'rootless-card-owner' }));
    await Promise.resolve();
    await Promise.resolve();
    const askId = d.sendCalls[0]!.askId;
    const cardMessageId = `om_card_${askId}`;

    expect(findPendingAskByCardForRootlessTopic({
      larkAppId: 'cli_app', chatId: 'oc_chat', cardMessageId,
    })?.askId).toBe(askId);
    for (const args of [
      { larkAppId: 'cli_other', chatId: 'oc_chat', cardMessageId },
      { larkAppId: 'cli_app', chatId: 'oc_other', cardMessageId },
      { larkAppId: 'cli_app', chatId: 'oc_chat', cardMessageId: 'om_unrelated' },
    ]) {
      expect(findPendingAskByCardForRootlessTopic(args)).toBeUndefined();
    }
    expect(submitCustomReply({ askId, by: 'ou_a', text: 'not the locked answerer' })).toBe('unauthorized');
    expect(submitCustomReply({ askId, by: 'ou_owner', text: 'thin answer' })).toBe('accepted');
    await expect(waiting).resolves.toMatchObject({ kind: 'answered', comment: 'thin answer' });
  });

  it('瘦话题卡片定位遇到重复卡片状态时 fail closed，不任意选择一张', async () => {
    const d = mockDispatcher({ send: async () => ({ messageId: 'om_duplicate_card' }) });
    setCardDispatcher(d);
    void registerAsk(makeInput({ sessionId: 'sess-duplicate-a', requestId: 'duplicate-a' }));
    void registerAsk(makeInput({ sessionId: 'sess-duplicate-b', requestId: 'duplicate-b' }));
    // Card delivery is fire-and-forget behind several microtask hops through the
    // async dispatcher wrapper. Wait until BOTH records actually carry the same
    // card id, otherwise the locator sees no match and the duplicate guard is
    // never exercised (the assertion would stay green if the guard were removed).
    for (let i = 0; i < 50; i += 1) {
      await Promise.resolve();
      const ids = _allAskIds();
      if (ids.length === 2 && ids.every(id => _getPending(id)?.cardMessageId === 'om_duplicate_card')) break;
    }

    expect(d.sendCalls).toHaveLength(2);
    expect(_allAskIds().every(id => _getPending(id)?.cardMessageId === 'om_duplicate_card')).toBe(true);
    expect(findPendingAskByCardForRootlessTopic({
      larkAppId: 'cli_app', chatId: 'oc_chat', cardMessageId: 'om_duplicate_card',
    })).toBeUndefined();
  });

  it('瘦话题卡片定位先做 deadline 裁决：到期但超时回调未跑的 ask 不参与恢复', async () => {
    const d = mockDispatcher();
    setCardDispatcher(d);
    void registerAsk(makeInput({ requestId: 'rootless-expired-card', timeoutMs: 5_000 }));
    let cardMessageId: string | undefined;
    for (let i = 0; i < 50; i += 1) {
      await Promise.resolve();
      const id = _allAskIds()[0];
      cardMessageId = id ? _getPending(id)?.cardMessageId : undefined;
      if (cardMessageId) break;
    }
    expect(cardMessageId).toBeTruthy();
    const askId = _allAskIds()[0]!;
    const deadlineAt = _getPending(askId)!.deadlineAt;
    // Push the clock past the deadline but do NOT run the armed timeout callback,
    // matching a event that arrives in the same window before the timer fires.
    vi.setSystemTime(deadlineAt + 1);

    expect(findPendingAskByCardForRootlessTopic({
      larkAppId: 'cli_app', chatId: 'oc_chat', cardMessageId: cardMessageId!,
    })).toBeUndefined();
    // The locator's adjudication settles it consistently with submit.
    expect(_getPending(askId)?.settled).toBe(true);
    expect(submitCustomReply({ askId, by: 'ou_owner', text: 'late' })).toBe('already_settled');
  });

  it('在群外层 ask 卡片上直接开话题回复（messageRootId === cardMessageId）可精确命中对应外层 ask，且不波及无关话题', async () => {
    let seq = 0;
    const d = mockDispatcher();
    const ids: string[] = [];
    setCardDispatcher({
      async send(ask) {
        d.sendCalls.push(ask);
        const messageId = `om_outer_card_${++seq}`;
        ids.push(messageId);
        return { messageId };
      },
      onSettle: d.onSettle,
    });
    registerAsk(makeInput({ rootMessageId: null, sessionId: 'chat-s1' }));
    registerAsk(makeInput({ rootMessageId: null, sessionId: 'chat-s2' }));
    await Promise.resolve();
    await Promise.resolve();
    const ask1 = d.sendCalls[0]!.askId;
    const ask2 = d.sendCalls[1]!.askId;
    const route = { larkAppId: 'cli_app', chatId: 'oc_chat', anchor: 'oc_chat' };

    expect(listPendingAsksByAnchor({ ...route, messageRootId: ids[0] }).map(a => a.askId)).toEqual([ask1]);
    expect(listPendingAsksByAnchor({ ...route, messageRootId: ids[1] }).map(a => a.askId)).toEqual([ask2]);
    expect(listPendingAsksByAnchor({ ...route, messageRootId: 'om_unrelated_thread' })).toEqual([]);
  });

  it('registerAsk 归一化空字符串或 chatId 形态的 cardRootMessageId，避免快照与持久化漂移', async () => {
    const d = mockDispatcher();
    setCardDispatcher(d);
    registerAsk(makeInput({ rootMessageId: 'om_root', cardRootMessageId: '' }));
    registerAsk(makeInput({ rootMessageId: null, cardRootMessageId: 'oc_chat', sessionId: 'chat-norm' }));
    await Promise.resolve();
    await Promise.resolve();
    expect(d.sendCalls[0]!.cardRootMessageId).toBeUndefined();
    expect(d.sendCalls[1]!.cardRootMessageId).toBeUndefined();
  });

  it('findPendingAskByAnchor: anchor 不匹配 → undefined', async () => {
    const d = mockDispatcher();
    setCardDispatcher(d);
    registerAsk(makeInput());
    await Promise.resolve();
    await Promise.resolve();
    expect(
      findPendingAskByAnchor({ larkAppId: 'cli_app', chatId: 'oc_chat', anchor: 'om_other' }),
    ).toBeUndefined();
  });

  it('findPendingAskByAnchor: larkAppId 不同 → undefined（不跨 bot 命中）', async () => {
    const d = mockDispatcher();
    setCardDispatcher(d);
    registerAsk(makeInput());
    await Promise.resolve();
    await Promise.resolve();
    expect(
      findPendingAskByAnchor({ larkAppId: 'other_app', chatId: 'oc_chat', anchor: 'om_root' }),
    ).toBeUndefined();
  });

  it('findPendingAskByAnchor: settled 的 ask 不再被命中', async () => {
    const d = mockDispatcher();
    setCardDispatcher(d);
    const p = registerAsk(makeInput());
    await Promise.resolve();
    await Promise.resolve();
    const { askId, nonce } = d.sendCalls[0]!;
    tryResolveAsk({ askId, nonce, selected: 'yes', by: 'ou_owner' });
    await p;
    expect(
      findPendingAskByAnchor({ larkAppId: 'cli_app', chatId: 'oc_chat', anchor: 'om_root' }),
    ).toBeUndefined();
  });

  it('submitCustomReply: 授权用户文字回复 → answered，comment=文字，answers 全空', async () => {
    const d = mockDispatcher();
    setCardDispatcher(d);
    const p = registerAsk(makeInput());
    await Promise.resolve();
    await Promise.resolve();
    const { askId } = d.sendCalls[0]!;
    expect(submitCustomReply({ askId, by: 'ou_owner', text: '我想先灰度 10% 再全量' })).toBe('accepted');
    const r = await p;
    expect(r.kind).toBe('answered');
    if (r.kind === 'answered') {
      expect(r.comment).toBe('我想先灰度 10% 再全量');
      expect(r.answers).toEqual([[]]);
      expect(r.by).toBe('ou_owner');
    }
    expect(_pendingCount()).toBe(0);
    expect(d.settleCalls).toHaveLength(1);
  });

  it('submitCustomReply: 前后空白被 trim 后写入 comment', async () => {
    const d = mockDispatcher();
    setCardDispatcher(d);
    const p = registerAsk(makeInput());
    await Promise.resolve();
    await Promise.resolve();
    const { askId } = d.sendCalls[0]!;
    submitCustomReply({ askId, by: 'ou_owner', text: '  灰度  ' });
    const r = await p;
    if (r.kind === 'answered') expect(r.comment).toBe('灰度');
  });

  it('submitCustomReply: 非授权用户 → unauthorized，状态不变', async () => {
    const d = mockDispatcher();
    setCardDispatcher(d);
    registerAsk(makeInput());
    await Promise.resolve();
    await Promise.resolve();
    const { askId } = d.sendCalls[0]!;
    expect(submitCustomReply({ askId, by: 'ou_stranger', text: '随便答' })).toBe('unauthorized');
    expect(_pendingCount()).toBe(1);
  });

  it('submitCustomReply: 空白文字 → stale，状态不变', async () => {
    const d = mockDispatcher();
    setCardDispatcher(d);
    registerAsk(makeInput());
    await Promise.resolve();
    await Promise.resolve();
    const { askId } = d.sendCalls[0]!;
    expect(submitCustomReply({ askId, by: 'ou_owner', text: '   ' })).toBe('stale');
    expect(_pendingCount()).toBe(1);
  });

  it('submitCustomReply: 未知 askId → stale', () => {
    const d = mockDispatcher();
    setCardDispatcher(d);
    expect(submitCustomReply({ askId: 'no-such', by: 'ou_owner', text: 'x' })).toBe('stale');
  });

  it('submitCustomReply: 已 settle → already_settled', async () => {
    const d = mockDispatcher();
    setCardDispatcher(d);
    const p = registerAsk(makeInput());
    await Promise.resolve();
    await Promise.resolve();
    const { askId, nonce } = d.sendCalls[0]!;
    tryResolveAsk({ askId, nonce, selected: 'yes', by: 'ou_owner' });
    await p;
    expect(submitCustomReply({ askId, by: 'ou_owner', text: 'late' })).toBe('already_settled');
  });
});

describe('submitCustomReply actor context — bot / union 身份透传给 checker', () => {
  // 回归 PR #685 复审的同型残留：ask-broker 的 canTalkChecker 被卡片点击和文字作答
  // 共用，但只拿 open_id/chatType，拿不到 bot/union 身份。文字作答路径（daemon 有完整
  // 消息事件）必须透传 actor，让 checker 与 dispatcher 外层闸 / quota 复查同源：
  //   - bot 发送方 → evaluateBotTalk（覆盖团队拉群没带 union_id 的场景）
  //   - 平台 teamMember 真人 → evaluateTalk 的 memberUnionId 腿
  // 否则跨部署 team bot / teamMember 真人的文字作答会被 checker 拒。

  it('submitCustomReply 把 actor 原样透传给 checker（卡片点击路径不传，退化为纯 openId）', async () => {
    const seen: Array<{ openId: string; actor: unknown }> = [];
    // 模拟真实 daemon checker 的分派：actor.botSender → 只认 union 团队 bot；
    // 否则认 memberUnionId 团队成员真人。裸 openId（无 actor）→ 谁都不放行。
    setCanTalkChecker((_app, _chat, openId, _chatType, actor) => {
      seen.push({ openId, actor });
      if (actor?.botSender) return actor.senderUnionId === 'on_teambot';
      return actor?.memberUnionId === 'on_teammember';
    });
    const d = mockDispatcher();
    setCardDispatcher(d);
    registerAsk(makeInput());
    await Promise.resolve();
    await Promise.resolve();
    const { askId } = d.sendCalls[0]!;

    submitCustomReply({
      askId, by: 'ou_bot', text: 'x',
      actor: { botSender: true, senderUnionId: 'on_teambot', memberUnionId: undefined },
    });
    expect(seen.at(-1)).toEqual({
      openId: 'ou_bot',
      actor: { botSender: true, senderUnionId: 'on_teambot', memberUnionId: undefined },
    });
  });

  it('对照①：团队拉群里无 union 的 bot（botSender=true, 无 union）→ 由 checker 的 bot 腿放行', async () => {
    // 模拟 evaluateBotTalk：botSender 且落在团队拉群（这里用 chatId 判定）→ 放行，不看 union。
    setCanTalkChecker((_app, chatId, _openId, _chatType, actor) =>
      actor?.botSender ? chatId === 'oc_chat' : actor?.memberUnionId === 'on_teammember');
    const d = mockDispatcher();
    setCardDispatcher(d);
    const p = registerAsk(makeInput());
    await Promise.resolve();
    await Promise.resolve();
    const { askId } = d.sendCalls[0]!;
    expect(submitCustomReply({
      askId, by: 'ou_bot_no_union', text: '拉群里打字答',
      actor: { botSender: true, senderUnionId: undefined, memberUnionId: undefined },
    })).toBe('accepted');
    const r = await p;
    expect(r.kind).toBe('answered');
  });

  it('对照②：跨部署 union team bot（botSender=true, 带 union）→ 放行', async () => {
    setCanTalkChecker((_app, _chat, _openId, _chatType, actor) =>
      actor?.botSender ? actor.senderUnionId === 'on_teambot' : false);
    const d = mockDispatcher();
    setCardDispatcher(d);
    const p = registerAsk(makeInput());
    await Promise.resolve();
    await Promise.resolve();
    const { askId } = d.sendCalls[0]!;
    expect(submitCustomReply({
      askId, by: 'ou_teambot', text: 'union bot 答',
      actor: { botSender: true, senderUnionId: 'on_teambot', memberUnionId: undefined },
    })).toBe('accepted');
    await p;
  });

  it('对照③：平台 teamMember 真人（botSender=false, 带 memberUnionId）→ 放行（不能被当 bot）', async () => {
    // 关键：真人走 memberUnionId 腿，不是 senderUnionId（bot 腿）。checker 若丢掉
    // memberUnionId 就会误拒 teamMember 真人的文字作答。
    setCanTalkChecker((_app, _chat, _openId, _chatType, actor) =>
      actor?.botSender ? false : actor?.memberUnionId === 'on_teammember');
    const d = mockDispatcher();
    setCardDispatcher(d);
    const p = registerAsk(makeInput());
    await Promise.resolve();
    await Promise.resolve();
    const { askId } = d.sendCalls[0]!;
    expect(submitCustomReply({
      askId, by: 'ou_member', text: 'teamMember 真人答',
      actor: { botSender: false, senderUnionId: undefined, memberUnionId: 'on_teammember' },
    })).toBe('accepted');
    await p;
  });

  it('对照④（负向）：普通未授权人（无 union / 非成员）→ 仍拒', async () => {
    setCanTalkChecker((_app, _chat, _openId, _chatType, actor) =>
      actor?.botSender ? actor.senderUnionId === 'on_teambot' : actor?.memberUnionId === 'on_teammember');
    const d = mockDispatcher();
    setCardDispatcher(d);
    registerAsk(makeInput());
    await Promise.resolve();
    await Promise.resolve();
    const { askId } = d.sendCalls[0]!;
    expect(submitCustomReply({
      askId, by: 'ou_stranger', text: '未授权乱答',
      actor: { botSender: false, senderUnionId: undefined, memberUnionId: undefined },
    })).toBe('unauthorized');
  });
});

describe('single-fire settlement for no-wait wake', () => {
  it('a duplicate submit is an idempotent ack with one settle notification', async () => {
    const dispatcher = mockDispatcher();
    setCardDispatcher(dispatcher);
    const waiting = registerHostAsk(makeInput({ originKind: 'host_explicit', requestId: 'single', timeoutMs: 5_000 }));
    await Promise.resolve();
    const card = dispatcher.sendCalls[0]!;
    expect(submitAsk({ askId: card.askId, nonce: card.nonce, by: 'ou_owner', selections: [['yes']] })).toBe('accepted');
    expect(submitAsk({ askId: card.askId, nonce: card.nonce, by: 'ou_owner', selections: [['yes']] })).toBe('already_settled');
    await expect(waiting).resolves.toMatchObject({ kind: 'answered', answers: [['yes']] });
    expect(dispatcher.settleCalls).toHaveLength(1);
  });

  it('a submit that wins the race keeps the timeout from settling a second time', async () => {
    const dispatcher = mockDispatcher();
    setCardDispatcher(dispatcher);
    const waiting = registerHostAsk(makeInput({ originKind: 'host_explicit', requestId: 'race-submit', timeoutMs: 5_000 }));
    await Promise.resolve();
    const card = dispatcher.sendCalls[0]!;
    expect(submitAsk({ askId: card.askId, nonce: card.nonce, by: 'ou_owner', selections: [['yes']] })).toBe('accepted');
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(waiting).resolves.toMatchObject({ kind: 'answered', answers: [['yes']] });
    expect(dispatcher.settleCalls).toHaveLength(1);
  });

  it('a timeout that wins the race keeps a late submit from settling anything', async () => {
    const dispatcher = mockDispatcher();
    setCardDispatcher(dispatcher);
    const waiting = registerHostAsk(makeInput({ originKind: 'host_explicit', requestId: 'race-timeout', timeoutMs: 5_000 }));
    await Promise.resolve();
    const card = dispatcher.sendCalls[0]!;
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(waiting).resolves.toMatchObject({ kind: 'timedOut', timedOut: true });
    expect(submitAsk({ askId: card.askId, nonce: card.nonce, by: 'ou_owner', selections: [['yes']] })).not.toBe('accepted');
    expect(dispatcher.settleCalls).toHaveLength(1);
    expect(dispatcher.settleCalls[0]!.result.kind).toBe('timedOut');
  });

  it('an invalidation that wins keeps a later submit from waking the session', async () => {
    const dispatcher = mockDispatcher();
    setCardDispatcher(dispatcher);
    const waiting = registerHostAsk(makeInput({ originKind: 'host_explicit', requestId: 'race-invalid', timeoutMs: 5_000 }));
    await Promise.resolve();
    const card = dispatcher.sendCalls[0]!;
    invalidateAll('session closed');
    await expect(waiting).resolves.toMatchObject({ kind: 'invalidated' });
    expect(submitAsk({ askId: card.askId, nonce: card.nonce, by: 'ou_owner', selections: [['yes']] })).not.toBe('accepted');
    expect(dispatcher.settleCalls).toHaveLength(1);
  });
});
