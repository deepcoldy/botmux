import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildWecomAskCard,
  renderWecomAskChunks,
  resolveAskFormAliases,
  wecomAskCardEvent,
  wecomAskText,
  type NativeAskCore,
  type NativeAskState,
} from '../src/im/wecom/gateway/native-ask.js';
import type { NativeGatewayAskOrigin } from '../src/core/native-gateway-ask-control.js';
import type { NativeGatewayAskSnapshot } from '../src/core/native-gateway-contract.js';
import type { WecomCardEvent, WecomInboundMessage, WecomTemplateCard } from '../src/im/wecom/protocol/types.js';
import { CoreRejectedError } from '../src/im/wecom/gateway/core-client.js';

const BASE_ORIGIN: NativeGatewayAskOrigin = {
  sessionId: 'sess-hardening',
  turnId: 'turn-hardening',
  workerGeneration: 1,
  dispatchAttempt: 1,
};

function makeSnapshot(
  askId: string,
  questions: NativeGatewayAskSnapshot['ask']['questions'],
  overrides?: { nonce?: string; origin?: Partial<NativeGatewayAskOrigin>; selections?: string[][] },
): NativeGatewayAskSnapshot {
  return {
    ask: {
      askId,
      nonce: overrides?.nonce ?? `nonce-${askId}`,
      questions,
      ...(overrides?.selections ? { selections: overrides.selections } : {}),
    },
    origin: { ...BASE_ORIGIN, ...overrides?.origin },
  } as NativeGatewayAskSnapshot;
}

function makeTopicMessage(
  text: string,
  overrides: Partial<WecomInboundMessage> = {},
): WecomInboundMessage {
  return {
    messageId: 'msg-1',
    userId: 'alice',
    conversationId: 'topic-1',
    chatType: 'topic',
    topicPostId: 'post-A',
    text,
    attachments: [],
    replyContext: { requestId: '', topic: { topicId: 'topic-1', postId: 'post-A' } },
    ...overrides,
  };
}

function makeCardEvent(
  taskId: string,
  eventKey: string,
  overrides: Partial<WecomCardEvent> = {},
): WecomCardEvent {
  return {
    messageId: `evt-${eventKey}`,
    botId: 'bot-1',
    userId: 'alice',
    conversationId: 'group-1',
    chatType: 'group',
    requestId: 'req-1',
    taskId,
    eventKey,
    receivedAt: Date.now(),
    ...overrides,
  };
}

function makeGroupState(snapshot: NativeGatewayAskSnapshot, taskId?: string): { state: NativeAskState; taskId: string } {
  const card = buildWecomAskCard(snapshot);
  const resolvedTaskId = taskId ?? card.task_id;
  const state: NativeAskState = {
    nativeAsks: {
      [resolvedTaskId]: {
        snapshot,
        conversationId: 'group-1',
        recipient: 'group-1',
        requester: 'alice',
        chatType: 'group',
        status: 'sent',
        eventIds: {},
      },
    },
  };
  return { state, taskId: resolvedTaskId };
}

describe('wecomAskText authorization, topic post isolation and candidate routing', () => {
  const singleChoiceQuestions = [{
    prompt: 'Approve deployment?',
    allowCustom: false,
    multiSelect: false,
    options: [
      { key: 'approve', label: 'Approve' },
      { key: 'deny', label: 'Deny' },
    ],
  }];

  it('rejects syntheticWorker messages so model-generated briefs cannot execute /ask commands', async () => {
    const snapshot = makeSnapshot('ask-synth', singleChoiceQuestions);
    const state: NativeAskState = {
      nativeAsks: {
        ask_synth_1: {
          snapshot,
          conversationId: 'topic-1',
          recipient: 'topic-1',
          requester: 'alice',
          chatType: 'topic',
          topicPostId: 'post-A',
          status: 'sent',
          eventIds: {},
        },
      },
    };
    const answerAsk = vi.fn(async () => ({ outcome: 'accepted' }));
    const reply = vi.fn(async () => {});
    const core: NativeAskCore = { asks: async () => [], answerAsk };

    const handled = await wecomAskText({
      state,
      core,
      message: makeTopicMessage('/ask ask-synth A', { syntheticWorker: true }),
      allowed: () => true,
      reply,
    });

    expect(handled).toBe(false);
    expect(answerAsk).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
  });

  it('fails closed on topic post isolation when inbound topicPostId is missing, empty, or from another post', async () => {
    const snapshot = makeSnapshot('ask-post', singleChoiceQuestions);
    const state: NativeAskState = {
      nativeAsks: {
        ask_post_a: {
          snapshot,
          conversationId: 'topic-1',
          recipient: 'topic-1',
          requester: 'alice',
          chatType: 'topic',
          topicPostId: 'post-A',
          status: 'sent',
          eventIds: {},
        },
      },
    };
    const answerAsk = vi.fn(async () => ({ outcome: 'accepted' }));
    const reply = vi.fn(async () => {});
    const core: NativeAskCore = { asks: async () => [], answerAsk };

    for (const topicPostId of [undefined, '', 'post-B']) {
      const handled = await wecomAskText({
        state,
        core,
        message: makeTopicMessage('/ask ask-post A', { topicPostId }),
        allowed: () => true,
        reply,
      });
      expect(handled, `topicPostId=${String(topicPostId)}`).toBe(true);
    }
    expect(answerAsk).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();

    // Matching post succeeds.
    const handledMatch = await wecomAskText({
      state,
      core,
      message: makeTopicMessage('/ask ask-post A', { topicPostId: 'post-A' }),
      allowed: () => true,
      reply,
    });
    expect(handledMatch).toBe(true);
    expect(answerAsk).toHaveBeenCalledTimes(1);
    expect(answerAsk).toHaveBeenCalledWith(BASE_ORIGIN.sessionId, expect.objectContaining({
      askId: 'ask-post',
      action: 'choose',
      selections: [['approve']],
    }));
  });

  it('keeps legacy fallback when an in-flight topic receipt has no recorded topicPostId', async () => {
    const snapshot = makeSnapshot('ask-legacy', singleChoiceQuestions);
    const state: NativeAskState = {
      nativeAsks: {
        ask_legacy: {
          snapshot,
          conversationId: 'topic-1',
          recipient: 'topic-1',
          requester: 'alice',
          chatType: 'topic',
          status: 'sent',
          eventIds: {},
        },
      },
    };
    const answerAsk = vi.fn(async () => ({ outcome: 'accepted' }));
    const core: NativeAskCore = { asks: async () => [], answerAsk };

    const handled = await wecomAskText({
      state,
      core,
      message: makeTopicMessage('/ask ask-legacy B', { topicPostId: undefined }),
      allowed: () => true,
      reply: async () => {},
    });
    expect(handled).toBe(true);
    expect(answerAsk).toHaveBeenCalledTimes(1);
    expect(answerAsk).toHaveBeenCalledWith(BASE_ORIGIN.sessionId, expect.objectContaining({
      selections: [['deny']],
    }));
  });

  it('selects the active unsettled sent receipt instead of being shadowed by uncertain, other-post, or already-answered rows', async () => {
    const uncertainSnap = makeSnapshot('shared-ask', singleChoiceQuestions, { nonce: 'nonce-uncertain' });
    const otherPostSnap = makeSnapshot('shared-ask', singleChoiceQuestions, { nonce: 'nonce-post-b' });
    const settledSnap = makeSnapshot('shared-ask', singleChoiceQuestions, { nonce: 'nonce-settled' });
    const activeSnap = makeSnapshot('shared-ask', singleChoiceQuestions, { nonce: 'nonce-active' });

    const state: NativeAskState = {
      nativeAsks: {
        ask_1_uncertain: {
          snapshot: uncertainSnap,
          conversationId: 'topic-1',
          recipient: 'topic-1',
          requester: 'alice',
          chatType: 'topic',
          topicPostId: 'post-A',
          status: 'uncertain',
          eventIds: {},
        },
        ask_2_other_post: {
          snapshot: otherPostSnap,
          conversationId: 'topic-1',
          recipient: 'topic-1',
          requester: 'alice',
          chatType: 'topic',
          topicPostId: 'post-B',
          status: 'sent',
          eventIds: {},
        },
        ask_3_already_answered: {
          snapshot: settledSnap,
          conversationId: 'topic-1',
          recipient: 'topic-1',
          requester: 'alice',
          chatType: 'topic',
          topicPostId: 'post-A',
          status: 'sent',
          eventIds: {},
          answer: [['deny']],
        },
        ask_4_active: {
          snapshot: activeSnap,
          conversationId: 'topic-1',
          recipient: 'topic-1',
          requester: 'alice',
          chatType: 'topic',
          topicPostId: 'post-A',
          status: 'sent',
          eventIds: {},
        },
      },
    };
    const answerAsk = vi.fn(async () => ({ outcome: 'accepted' }));
    const core: NativeAskCore = { asks: async () => [], answerAsk };

    await wecomAskText({
      state,
      core,
      message: makeTopicMessage('/ask shared-ask A', { topicPostId: 'post-A' }),
      allowed: () => true,
      reply: async () => {},
    });

    expect(answerAsk).toHaveBeenCalledTimes(1);
    expect(answerAsk).toHaveBeenCalledWith(BASE_ORIGIN.sessionId, expect.objectContaining({
      askId: 'shared-ask',
      nonce: 'nonce-active',
      selections: [['approve']],
    }));
  });

  it('prefers the latest unsettled receipt when a newer receipt was already answered', async () => {
    const oldSnap = makeSnapshot('shared-ask-2', singleChoiceQuestions, { nonce: 'nonce-old' });
    const newSnap = makeSnapshot('shared-ask-2', singleChoiceQuestions, { nonce: 'nonce-new' });
    const settledSnap = makeSnapshot('shared-ask-2', singleChoiceQuestions, { nonce: 'nonce-settled' });

    const makeRow = (snapshot: typeof oldSnap, extra: Record<string, unknown> = {}) => ({
      snapshot,
      conversationId: 'topic-1',
      recipient: 'topic-1',
      requester: 'alice',
      chatType: 'topic' as const,
      topicPostId: 'post-A',
      status: 'sent' as const,
      eventIds: {},
      ...extra,
    });
    const state: NativeAskState = {
      nativeAsks: {
        ask_old: makeRow(oldSnap),
        ask_new: makeRow(newSnap),
        ask_settled: makeRow(settledSnap, { answer: [['deny']] }),
      },
    };
    const answerAsk = vi.fn(async () => ({ outcome: 'accepted' }));

    await wecomAskText({
      state,
      core: { asks: async () => [], answerAsk },
      message: makeTopicMessage('/ask shared-ask-2 A', { topicPostId: 'post-A' }),
      allowed: () => true,
      reply: async () => {},
    });

    expect(answerAsk).toHaveBeenCalledTimes(1);
    expect(answerAsk).toHaveBeenCalledWith(BASE_ORIGIN.sessionId, expect.objectContaining({
      askId: 'shared-ask-2',
      nonce: 'nonce-new',
      selections: [['approve']],
    }));
  });
});

describe('wecomAskCardEvent timestamp bounds, prototype-safe deduplication and bounded eventIds', () => {
  const twoQuestionChoices = [
    { prompt: 'Pick A', multiSelect: false, options: [{ key: 'a1', label: 'A1' }, { key: 'a2', label: 'A2' }] },
    { prompt: 'Pick B', multiSelect: false, options: [{ key: 'b1', label: 'B1' }, { key: 'b2', label: 'B2' }] },
  ];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T00:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('rejects non-finite, expired, and far-future receivedAt timestamps fail-closed', async () => {
    const snapshot = makeSnapshot('ask-time', twoQuestionChoices);
    const { state, taskId } = makeGroupState(snapshot);
    const answerAsk = vi.fn(async () => ({ outcome: 'toggled' }));
    const asks = vi.fn(async () => [snapshot]);
    const save = vi.fn();
    const update = vi.fn(async () => {});
    const now = Date.now();

    const invalidTimestamps = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      now - 4500,
      now - 10_000,
      now + 60_001,
      now + 3_600_000,
    ];

    for (const [i, receivedAt] of invalidTimestamps.entries()) {
      const handled = await wecomAskCardEvent({
        state,
        core: { asks, answerAsk },
        event: makeCardEvent(taskId, 'ask:toggle:0:0', { messageId: `bad-ts-${i}`, receivedAt }),
        save,
        allowed: () => true,
        update,
      });
      expect(handled, `receivedAt=${String(receivedAt)}`).toBe(true);
    }

    expect(answerAsk).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(Object.keys(state.nativeAsks![taskId]!.eventIds)).toEqual([]);

    // Valid timestamp inside the window succeeds.
    await wecomAskCardEvent({
      state,
      core: { asks, answerAsk },
      event: makeCardEvent(taskId, 'ask:toggle:0:0', { messageId: 'good-ts', receivedAt: now - 4499 }),
      save,
      allowed: () => true,
      update,
    });
    expect(answerAsk).toHaveBeenCalledTimes(1);
  });

  it('rejects empty or whitespace messageId without invoking core or mutating state', async () => {
    const snapshot = makeSnapshot('ask-empty-id', twoQuestionChoices);
    const { state, taskId } = makeGroupState(snapshot);
    const answerAsk = vi.fn(async () => ({ outcome: 'toggled' }));
    const save = vi.fn();
    const update = vi.fn(async () => {});

    for (const messageId of ['', '   ', '\t\n']) {
      await wecomAskCardEvent({
        state,
        core: { asks: async () => [snapshot], answerAsk },
        event: makeCardEvent(taskId, 'ask:toggle:0:0', { messageId }),
        save,
        allowed: () => true,
        update,
      });
    }

    expect(answerAsk).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('handles Object.prototype property names as messageId without false replay or prototype pollution', async () => {
    const snapshot = makeSnapshot('ask-proto-id', twoQuestionChoices);
    const { state, taskId } = makeGroupState(snapshot);
    const answerAsk = vi.fn(async () => ({ outcome: 'toggled' }));
    const core: NativeAskCore = { asks: async () => [snapshot], answerAsk };

    const protoNames = ['toString', 'constructor', 'valueOf', 'hasOwnProperty', '__proto__'];
    for (const name of protoNames) {
      await wecomAskCardEvent({
        state,
        core,
        event: makeCardEvent(taskId, 'ask:toggle:0:0', { messageId: name }),
        save() {},
        allowed: () => true,
        update: async () => {},
      });
    }

    // All 5 first deliveries were accepted (not falsely dropped as duplicates).
    expect(answerAsk).toHaveBeenCalledTimes(protoNames.length);
    // Prototype was not mutated.
    expect(({} as Record<string, unknown>).__proto__).toBe(Object.prototype);
    expect(Object.getPrototypeOf(state.nativeAsks![taskId]!.eventIds)).toBe(Object.prototype);

    // Repeating each prototype-named messageId is properly deduplicated.
    for (const name of protoNames) {
      await wecomAskCardEvent({
        state,
        core,
        event: makeCardEvent(taskId, 'ask:toggle:0:0', { messageId: name }),
        save() {},
        allowed: () => true,
        update: async () => {},
      });
    }
    expect(answerAsk).toHaveBeenCalledTimes(protoNames.length);
  });

  it('bounds row.eventIds via FIFO eviction and does not record rejected eventKeys', async () => {
    const snapshot = makeSnapshot('ask-bounded', twoQuestionChoices);
    const { state, taskId } = makeGroupState(snapshot);
    const core: NativeAskCore = { asks: async () => [snapshot], answerAsk: async () => ({ outcome: 'toggled' }) };
    const save = vi.fn();
    const update = vi.fn(async () => {});

    // Invalid keys must not write eventIds or call save().
    for (const badKey of ['notice:ok', 'ask:unknown', 'ask:toggle::', 'ask:submit:extra']) {
      await wecomAskCardEvent({
        state,
        core,
        event: makeCardEvent(taskId, badKey, { messageId: `bad-${badKey}` }),
        save,
        allowed: () => true,
        update,
      });
    }
    expect(save).not.toHaveBeenCalled();
    expect(Object.keys(state.nativeAsks![taskId]!.eventIds)).toEqual([]);

    // 300 distinct valid page clicks remain capped at 256 stored ids.
    for (let i = 0; i < 300; i += 1) {
      await wecomAskCardEvent({
        state,
        core,
        event: makeCardEvent(taskId, 'ask:page:0', { messageId: `page-evt-${i}` }),
        save,
        allowed: () => true,
        update,
      });
    }
    const storedKeys = Object.keys(state.nativeAsks![taskId]!.eventIds);
    expect(storedKeys.length).toBeLessThanOrEqual(256);
    expect(Object.hasOwn(state.nativeAsks![taskId]!.eventIds, 'page-evt-299')).toBe(true);
    expect(Object.hasOwn(state.nativeAsks![taskId]!.eventIds, 'page-evt-0')).toBe(false);

    // Inserting an integer-like key ('0') at capacity preserves the newly inserted id.
    await wecomAskCardEvent({
      state,
      core,
      event: makeCardEvent(taskId, 'ask:page:0', { messageId: '0' }),
      save,
      allowed: () => true,
      update,
    });
    expect(Object.keys(state.nativeAsks![taskId]!.eventIds).length).toBeLessThanOrEqual(256);
    expect(Object.hasOwn(state.nativeAsks![taskId]!.eventIds, '0')).toBe(true);
  });
});

describe('wecomAskCardEvent concurrent terminal-state monotonicity', () => {
  const singleQuestion = [{
    prompt: 'Release to production?',
    multiSelect: false,
    options: [
      { key: 'yes', label: 'Yes' },
      { key: 'no', label: 'No' },
    ],
  }];

  const twoQuestions = [
    { prompt: 'Env', multiSelect: false, options: [{ key: 'prod', label: 'Prod' }, { key: 'stage', label: 'Stage' }] },
    { prompt: 'Action', multiSelect: false, options: [{ key: 'deploy', label: 'Deploy' }, { key: 'rollback', label: 'Rollback' }] },
  ];

  it('does not overwrite an accepted answer with staleAskCard when a concurrent click receives 409 stale_execution', async () => {
    const snapshot = makeSnapshot('ask-race-409', singleQuestion);
    const { state, taskId } = makeGroupState(snapshot);

    let resolveClickB!: (err: Error) => void;
    const clickBPending = new Promise<never>((_resolve, reject) => {
      resolveClickB = reject;
    });
    let callCount = 0;
    const core: NativeAskCore = {
      asks: async () => [],
      answerAsk: async () => {
        callCount += 1;
        if (callCount === 1) {
          return { outcome: 'accepted', answers: [['yes']] };
        }
        return clickBPending;
      },
    };
    const updates: Array<{ card: WecomTemplateCard; everyone: boolean }> = [];
    const update = async (card: WecomTemplateCard, options?: { everyone?: boolean }) => {
      updates.push({ card, everyone: options?.everyone === true });
    };

    const clickA = wecomAskCardEvent({
      state,
      core,
      event: makeCardEvent(taskId, 'ask:vote', {
        messageId: 'click-a',
        userId: 'alice',
        selectedItems: [{ questionKey: 'q0', optionIds: ['o0'] }],
      }),
      save() {},
      allowed: () => true,
      update,
    });
    const clickB = wecomAskCardEvent({
      state,
      core,
      event: makeCardEvent(taskId, 'ask:vote', {
        messageId: 'click-b',
        userId: 'bob',
        selectedItems: [{ questionKey: 'q0', optionIds: ['o1'] }],
      }),
      save() {},
      allowed: () => true,
      update,
    });

    await clickA;
    resolveClickB(new CoreRejectedError('HTTP 409', 409, undefined, 'stale_execution'));
    await clickB;

    expect(updates).toHaveLength(2);
    expect(updates[0]!.everyone).toBe(true);
    expect(updates[1]!.everyone).toBe(false);
    for (const u of updates) {
      const serialized = JSON.stringify(u.card);
      expect(serialized).toContain('答案已提交');
      expect(serialized).toContain('Yes');
      expect(serialized).not.toContain('提问已失效');
    }
  });

  it('does not broadcast staleAskCard when a concurrent click finishes core.asks() with empty list after another click accepted', async () => {
    const snapshot = makeSnapshot('ask-race-asks', twoQuestions);
    const { state, taskId } = makeGroupState(snapshot);

    let releaseAsks!: (items: NativeGatewayAskSnapshot[]) => void;
    const asksPromise = new Promise<NativeGatewayAskSnapshot[]>(resolve => {
      releaseAsks = resolve;
    });

    const core: NativeAskCore = {
      asks: async () => asksPromise,
      answerAsk: async (_sid, body) => {
        if (body.action === 'toggle') {
          // Simulates a rejected or non-accepted outcome that proceeds to fetch core.asks().
          return { outcome: 'stale' };
        }
        return { outcome: 'accepted', answers: [['prod'], ['deploy']] };
      },
    };
    const updates: Array<{ card: WecomTemplateCard; everyone: boolean }> = [];
    const update = async (card: WecomTemplateCard, options?: { everyone?: boolean }) => {
      updates.push({ card, everyone: options?.everyone === true });
    };

    // Click B starts first and pauses at core.asks().
    const clickB = wecomAskCardEvent({
      state,
      core,
      event: makeCardEvent(taskId, 'ask:toggle:0:0', { messageId: 'race-toggle', userId: 'bob' }),
      save() {},
      allowed: () => true,
      update,
    });
    await Promise.resolve();

    // Click A submits and settles the ask while Click B is waiting on core.asks().
    await wecomAskCardEvent({
      state,
      core,
      event: makeCardEvent(taskId, 'ask:submit', { messageId: 'race-submit', userId: 'alice' }),
      save() {},
      allowed: () => true,
      update,
    });

    // Core now reports no pending asks.
    releaseAsks([]);
    await clickB;

    expect(updates).toHaveLength(2);
    expect(updates[0]!.everyone).toBe(true);
    expect(updates[1]!.everyone).toBe(false);
    for (const u of updates) {
      const serialized = JSON.stringify(u.card);
      expect(serialized).toContain('答案已提交');
      expect(serialized).toContain('Prod');
      expect(serialized).toContain('Deploy');
      expect(serialized).not.toContain('提问已失效');
    }
  });

  it('deduplicates concurrent everyone-visible broadcasts and never regresses answerEveryoneConfirmed from true to false', async () => {
    const snapshot = makeSnapshot('ask-monotonic', singleQuestion);
    const { state, taskId } = makeGroupState(snapshot);

    let rejectFirstBroadcast!: (err: Error) => void;
    let firstBroadcastStarted!: () => void;
    const waitFirstStarted = new Promise<void>(resolve => {
      firstBroadcastStarted = resolve;
    });
    const broadcasts: boolean[] = [];

    const core: NativeAskCore = {
      asks: async () => [],
      answerAsk: async () => ({ outcome: 'accepted', answers: [['yes']] }),
    };

    const update = async (_card: WecomTemplateCard, options?: { everyone?: boolean }) => {
      const everyone = options?.everyone === true;
      broadcasts.push(everyone);
      if (everyone && broadcasts.filter(Boolean).length === 1) {
        firstBroadcastStarted();
        await new Promise<void>((_resolve, reject) => {
          rejectFirstBroadcast = reject;
        });
      }
    };

    // Click A starts an in-flight everyone broadcast.
    const clickA = wecomAskCardEvent({
      state,
      core,
      event: makeCardEvent(taskId, 'ask:vote', {
        messageId: 'mono-a',
        userId: 'alice',
        selectedItems: [{ questionKey: 'q0', optionIds: ['o0'] }],
      }),
      save() {},
      allowed: () => true,
      update,
    });
    await waitFirstStarted;

    // While Click A's everyone broadcast is still in flight, Click B falls back to clicker-only (no duplicate everyone broadcast).
    await wecomAskCardEvent({
      state,
      core,
      event: makeCardEvent(taskId, 'ask:vote', {
        messageId: 'mono-b',
        userId: 'bob',
        selectedItems: [{ questionKey: 'q0', optionIds: ['o0'] }],
      }),
      save() {},
      allowed: () => true,
      update,
    });
    expect(broadcasts).toEqual([true, false]);

    // Suppose confirmation becomes true before Click A's earlier broadcast rejects:
    // the catch handler must preserve the monotonic true state.
    state.nativeAsks![taskId]!.answerEveryoneConfirmed = true;
    rejectFirstBroadcast(new Error('late timeout'));
    await clickA;

    expect(state.nativeAsks![taskId]!.answerEveryoneConfirmed).toBe(true);
  });
});

describe('wecomAskCardEvent strict eventKey parsing and form interaction boundary', () => {
  const choiceQuestions = [
    { prompt: 'Pick A', multiSelect: false, options: [{ key: 'a0', label: 'A0' }, { key: 'a1', label: 'A1' }] },
    { prompt: 'Pick B', multiSelect: false, options: [{ key: 'b0', label: 'B0' }, { key: 'b1', label: 'B1' }] },
  ];

  it('rejects malformed toggle, page, submit, confirm, and vote eventKeys fail-closed', async () => {
    const snapshot = makeSnapshot('ask-keys', choiceQuestions);
    const { state, taskId } = makeGroupState(snapshot);
    const answerAsk = vi.fn(async () => ({ outcome: 'toggled' }));
    const save = vi.fn();
    const update = vi.fn(async () => {});

    const malformedKeys = [
      'ask:toggle::',
      'ask:toggle:0:',
      'ask:toggle::0',
      'ask:toggle: :0',
      'ask:toggle:01:0',
      'ask:toggle:-1:0',
      'ask:toggle:0:1.5',
      'ask:toggle:0:0:extra',
      'ask:toggle:0:99',
      'ask:page:',
      'ask:page: ',
      'ask:page:01',
      'ask:page:Infinity',
      'ask:page:0:other',
      'ask:page:0:confirm:extra',
      'ask:submit:extra',
      'ask:confirm:extra',
      'ask:vote:extra',
      'ask:vote:empty:extra',
      'ask:bogus',
    ];

    for (const [i, key] of malformedKeys.entries()) {
      const handled = await wecomAskCardEvent({
        state,
        core: { asks: async () => [snapshot], answerAsk },
        event: makeCardEvent(taskId, key, { messageId: `malformed-${i}` }),
        save,
        allowed: () => true,
        update,
      });
      expect(handled, key).toBe(true);
    }

    expect(answerAsk).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(Object.keys(state.nativeAsks![taskId]!.eventIds)).toEqual([]);
  });

  it('rejects all interactive card callbacks on form asks even when options are attached', async () => {
    const formSnapshot = makeSnapshot('ask-form-guard', [{
      prompt: 'Count',
      input: { type: 'number', min: 1, max: 3 },
      options: [{ key: 'a', label: 'A' }],
      multiSelect: false,
    }]);
    const { state, taskId } = makeGroupState(formSnapshot);
    const answerAsk = vi.fn(async () => ({ outcome: 'accepted' }));
    const save = vi.fn();
    const update = vi.fn(async () => {});

    for (const [i, key] of ['ask:toggle:0:0', 'ask:submit', 'ask:confirm', 'ask:vote', 'ask:vote:empty', 'ask:page:0'].entries()) {
      const handled = await wecomAskCardEvent({
        state,
        core: { asks: async () => [formSnapshot], answerAsk },
        event: makeCardEvent(taskId, key, {
          messageId: `form-cb-${i}`,
          selectedItems: [{ questionKey: 'q0', optionIds: ['o0'] }],
        }),
        save,
        allowed: () => true,
        update,
      });
      expect(handled, key).toBe(true);
    }

    expect(answerAsk).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(Object.keys(state.nativeAsks![taskId]!.eventIds)).toEqual([]);
  });
});

describe('resolveAskFormAliases input integrity and prototype pollution defense', () => {
  it('does not rewrite free text or alias-like tokens for input questions even when options are present', () => {
    const snap = makeSnapshot('ask-form-input', [{
      prompt: 'Code',
      input: { type: 'text' },
      options: [{ key: 'opt_alpha', label: 'Alpha' }],
      multiSelect: false,
    }]);

    expect(resolveAskFormAliases(snap, '{"q0":"A"}')).toBeNull();
    expect(resolveAskFormAliases(snap, '{"q0":"#1"}')).toBeNull();
  });

  it('ignores non-canonical leading-zero question keys such as q00 and q01', () => {
    const snap = makeSnapshot('ask-leading-zero', [
      { prompt: 'Pick 0', multiSelect: false, options: [{ key: 'k0', label: 'Zero' }] },
      { prompt: 'Pick 1', multiSelect: false, options: [{ key: 'k1', label: 'One' }] },
    ]);

    expect(resolveAskFormAliases(snap, '{"q00":"#1","q01":"A"}')).toBeNull();
    expect(resolveAskFormAliases(snap, '{"q0":"#1","q1":"A"}')).toBe('{"q0":"k0","q1":"k1"}');
  });

  it('strips __proto__, constructor, and prototype keys while preserving valid alias resolution', () => {
    const snap = makeSnapshot('ask-proto-form', [{
      prompt: 'Choice',
      multiSelect: false,
      options: [{ key: 'real_key_1', label: 'Option 1' }],
    }]);

    const resolvedWithAlias = resolveAskFormAliases(
      snap,
      '{"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2},"q0":"#1"}',
    );
    expect(resolvedWithAlias).toBe('{"q0":"real_key_1"}');
    expect(resolvedWithAlias).not.toContain('__proto__');
    expect(resolvedWithAlias).not.toContain('constructor');
    expect(resolvedWithAlias).not.toContain('prototype');

    // Strips dangerous keys even when no alias rewriting occurred.
    const resolvedPlain = resolveAskFormAliases(
      snap,
      '{"__proto__":{"polluted":true},"q0":"real_key_1"}',
    );
    expect(resolvedPlain).toBe('{"q0":"real_key_1"}');

    // Clean payload without aliases still returns null.
    expect(resolveAskFormAliases(snap, '{"q0":"real_key_1"}')).toBeNull();
  });
});

describe('renderWecomAskChunks byte budget guardrails and option examples', () => {
  it('bounds single-question option examples to the actual number of options (A/B for 2 options, not A/B/C)', () => {
    const twoOptSnap = makeSnapshot('TWOOPT', [{
      prompt: 'Choose one',
      allowCustom: false,
      multiSelect: false,
      options: [
        { key: 'left', label: 'Left' },
        { key: 'right', label: 'Right' },
      ],
    }]);
    const text = renderWecomAskChunks(twoOptSnap).join('\n');
    expect(text).toContain('单选可回 A/B；');
    expect(text).not.toContain('A/B/C');
  });

  it('keeps every chunk within 2900 UTF-8 bytes for 55 form questions with 60-byte option keys and round-trips aliases', () => {
    const questions: NativeGatewayAskSnapshot['ask']['questions'] = [
      { prompt: 'Summary', input: { type: 'text' }, options: [], multiSelect: false },
      ...Array.from({ length: 54 }, (_, i) => ({
        prompt: `Field ${i + 1}`,
        allowCustom: false,
        multiSelect: false,
        options: [{ key: `k${String(i).padStart(2, '0')}_${'x'.repeat(56)}`, label: `Label ${i + 1}` }],
      })),
    ];
    const snap = makeSnapshot('BIGFORM55', questions);
    const chunks = renderWecomAskChunks(snap);

    expect(chunks.length).toBeGreaterThanOrEqual(1);
    for (const chunk of chunks) {
      expect(Buffer.byteLength(chunk, 'utf8')).toBeLessThanOrEqual(2900);
    }
    const lastChunk = chunks[chunks.length - 1]!;
    expect(lastChunk).toContain('/ask BIGFORM55');

    // Compact alias fallback fits the entire 55-question template and resolves back to every 60-byte key.
    const jsonMatch = lastChunk.match(/(\{"q0"[\s\S]*\})/);
    expect(jsonMatch).toBeTruthy();
    const templateObj = JSON.parse(jsonMatch![1]!) as Record<string, string>;
    expect(templateObj.q1).toBe('#1');
    const resolved = resolveAskFormAliases(snap, JSON.stringify(templateObj));
    expect(resolved).toBeTruthy();
    const resolvedObj = JSON.parse(resolved!) as Record<string, string>;
    expect(resolvedObj.q1).toBe(questions[1]!.options[0]!.key);
    expect(resolvedObj.q54).toBe(questions[54]!.options[0]!.key);
  });

  it('keeps every chunk within 2900 UTF-8 bytes for 260 plain-text form questions and preserves /ask command', () => {
    const questions = Array.from({ length: 260 }, (_, i) => ({
      prompt: `Q${i}`,
      input: { type: 'text' as const },
      options: [],
      multiSelect: false,
    }));
    const snap = makeSnapshot('HUGEFORM260', questions);
    const chunks = renderWecomAskChunks(snap);

    for (const chunk of chunks) {
      expect(Buffer.byteLength(chunk, 'utf8')).toBeLessThanOrEqual(2900);
    }
    const lastChunk = chunks[chunks.length - 1]!;
    expect(lastChunk).toContain('/ask HUGEFORM260');
    expect(lastChunk).toContain('共 260 题');
  });

  it('keeps every chunk within 2900 UTF-8 bytes for 1600 multi-question choices and preserves /ask command', () => {
    const questions = Array.from({ length: 1600 }, (_, i) => ({
      prompt: `Q${i}`,
      allowCustom: false,
      multiSelect: false,
      options: [{ key: `k${i}`, label: `L${i}` }],
    }));
    const snap = makeSnapshot('HUGEMULTI1600', questions);
    const chunks = renderWecomAskChunks(snap);

    for (const chunk of chunks) {
      expect(Buffer.byteLength(chunk, 'utf8')).toBeLessThanOrEqual(2900);
    }
    const lastChunk = chunks[chunks.length - 1]!;
    expect(lastChunk).toContain('/ask HUGEMULTI1600');
  });
});
