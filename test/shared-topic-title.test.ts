import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';
import {
  clearSharedTopicTitleStateForTest,
  maybeScheduleSharedTopicAiTitle,
  noteSharedTopicTurnInput,
} from '../src/services/shared-topic-title.js';

function makeSharedSession(overrides?: Partial<DaemonSession['session']>): DaemonSession {
  const session = {
    sessionId: 'sess-shared-1',
    larkAppId: 'cli_app_shared',
    chatId: 'oc_group_1',
    rootMessageId: 'om_topic_a',
    scope: 'chat' as const,
    title: '首轮标题',
    status: 'active' as const,
    cliSessionId: 'native-1',
    createdAt: '2026-12-30T10:00:00.000Z',
    replyTargets: {
      om_turn_a: { rootMessageId: 'om_topic_a', updatedAt: '2026-12-30T10:00:00.000Z' },
      om_turn_b: { rootMessageId: 'om_topic_b', updatedAt: '2026-12-30T10:05:00.000Z' },
    },
    currentReplyTarget: {
      rootMessageId: 'om_topic_b',
      turnId: 'om_turn_b',
      updatedAt: '2026-12-30T10:05:00.000Z',
    },
    ...overrides,
  } as DaemonSession['session'];

  return {
    session,
    worker: null,
    workerPort: null,
    workerToken: null,
    larkAppId: session.larkAppId,
    chatId: session.chatId,
    chatType: 'group',
    scope: 'chat',
    spawnedAt: Date.now(),
    cliVersion: '1.0.0',
    lastMessageAt: Date.now(),
    hasHistory: true,
    currentTurnId: 'om_turn_b',
  } as DaemonSession;
}

afterEach(() => {
  clearSharedTopicTitleStateForTest();
});

describe('shared-topic-title', () => {
  it('records opening request title synchronously without calling LLM when AI sub-toggle is off', () => {
    const ds = makeSharedSession();
    const persistSession = vi.fn();
    const generateTitle = vi.fn(async () => 'AI 摘要');

    const first = noteSharedTopicTurnInput(ds, 'om_turn_b', '@静香 帮我排查一下登录回调超时问题', {
      mentions: [{ name: '静香' }],
      deps: {
        getBotConfig: () => ({ cliId: 'antigravity', streamingCardAutoTitle: true, streamingCardSharedTopicAiTitle: false }),
        generateTitle,
        isOneShotAllowed: () => true,
        persistSession,
      },
    });

    expect(first).toEqual({ requestRecorded: true, aiScheduled: false, topicRootId: 'om_topic_b' });
    expect(ds.session.sharedTopicTitles?.om_topic_b?.title).toBe('排查一下登录回调超时问题');
    expect(ds.session.sharedTopicTitles?.om_topic_b?.source).toBe('request');
    expect(persistSession).toHaveBeenCalledTimes(1);
    expect(generateTitle).not.toHaveBeenCalled();

    // Follow-up in same topic must not overwrite opening request title
    const followUp = noteSharedTopicTurnInput(ds, 'om_turn_b', '好的继续查日志', {
      deps: {
        getBotConfig: () => ({ cliId: 'antigravity', streamingCardAutoTitle: true, streamingCardSharedTopicAiTitle: false }),
        generateTitle,
        isOneShotAllowed: () => true,
        persistSession,
      },
    });
    expect(followUp.requestRecorded).toBe(false);
    expect(ds.session.sharedTopicTitles?.om_topic_b?.title).toBe('排查一下登录回调超时问题');
  });

  it('asynchronously summarizes a new shared topic once, caches it, and repaints the live card', async () => {
    const ds = makeSharedSession();
    const persistSession = vi.fn();
    const repaintCard = vi.fn();
    let resolveTitle!: (v: string | null) => void;
    const generateTitle = vi.fn(() => new Promise<string | null>((r) => { resolveTitle = r; }));

    const deps = {
      getBotConfig: () => ({
        cliId: 'antigravity',
        streamingCardAutoTitle: true,
        streamingCardSharedTopicAiTitle: true,
      }),
      generateTitle,
      isOneShotAllowed: () => true,
      persistSession,
      repaintCard,
    };

    const res1 = noteSharedTopicTurnInput(ds, 'om_turn_b', '@静香 帮我排查支付网关偶发 502 超时', {
      mentions: [{ name: '静香' }],
      deps,
    });
    expect(res1.requestRecorded).toBe(true);
    expect(res1.aiScheduled).toBe(true);
    expect(ds.session.sharedTopicTitles?.om_topic_b?.source).toBe('request');

    // Second message while in-flight deduplicates
    const res2 = maybeScheduleSharedTopicAiTitle(ds, 'om_topic_b', '顺便看下网关日志', { deps });
    expect(res2).toBe(false);
    expect(generateTitle).toHaveBeenCalledTimes(1);

    resolveTitle('支付网关 502 超时排查');
    await vi.waitFor(() => {
      expect(ds.session.sharedTopicTitles?.om_topic_b?.source).toBe('ai');
    });

    expect(ds.session.sharedTopicTitles?.om_topic_b?.title).toBe('支付网关 502 超时排查');
    expect(repaintCard).toHaveBeenCalledExactlyOnceWith(ds);

    // Subsequent turns in the same topic hit cache and never re-invoke generateTitle
    expect(maybeScheduleSharedTopicAiTitle(ds, 'om_topic_b', '再看一下重试策略', { deps })).toBe(false);
    expect(generateTitle).toHaveBeenCalledTimes(1);
  });

  it('caches late AI title for topic B without repainting when session has already moved to topic C', async () => {
    const ds = makeSharedSession();
    ds.session.replyTargets!.om_turn_c = { rootMessageId: 'om_topic_c', updatedAt: '2026-12-30T10:10:00.000Z' };
    const persistSession = vi.fn();
    const repaintCard = vi.fn();
    let resolveTitle!: (v: string | null) => void;
    const generateTitle = vi.fn(() => new Promise<string | null>((r) => { resolveTitle = r; }));

    const scheduled = maybeScheduleSharedTopicAiTitle(ds, 'om_topic_b', '重构指标采集模块', {
      deps: {
        getBotConfig: () => ({ cliId: 'antigravity', streamingCardAutoTitle: true, streamingCardSharedTopicAiTitle: true }),
        generateTitle,
        isOneShotAllowed: () => true,
        persistSession,
        repaintCard,
      },
    });
    expect(scheduled).toBe(true);

    // User switches to topic C before topic B's AI title lands
    ds.currentTurnId = 'om_turn_c';

    resolveTitle('指标采集模块重构');
    await vi.waitFor(() => {
      expect(ds.session.sharedTopicTitles?.om_topic_b?.title).toBe('指标采集模块重构');
    });
    // Cached for topic B, but did NOT repaint topic C's active card
    expect(repaintCard).not.toHaveBeenCalled();
  });

  it('does not overwrite a manual topic rename that landed while AI title was in flight', async () => {
    const ds = makeSharedSession();
    const persistSession = vi.fn();
    const repaintCard = vi.fn();
    let resolveTitle!: (v: string | null) => void;
    const generateTitle = vi.fn(() => new Promise<string | null>((r) => { resolveTitle = r; }));

    maybeScheduleSharedTopicAiTitle(ds, 'om_topic_b', '优化定时任务调度队列', {
      deps: {
        getBotConfig: () => ({ cliId: 'antigravity', streamingCardAutoTitle: true, streamingCardSharedTopicAiTitle: true }),
        generateTitle,
        isOneShotAllowed: () => true,
        persistSession,
        repaintCard,
      },
    });

    // User manually renames topic B before AI finishes
    ds.session.sharedTopicTitles = {
      om_topic_b: { title: '手动命名｜定时任务', source: 'manual', updatedAt: '2026-12-30T10:06:00.000Z' },
    };

    resolveTitle('定时任务调度队列优化');
    await new Promise(r => setTimeout(r, 20));
    expect(ds.session.sharedTopicTitles.om_topic_b.title).toBe('手动命名｜定时任务');
    expect(ds.session.sharedTopicTitles.om_topic_b.source).toBe('manual');
    expect(repaintCard).not.toHaveBeenCalled();
  });

  it('respects oneShotTitleAllowed fail-closed gate and cools down after failures', async () => {
    const ds = makeSharedSession();
    const generateTitle = vi.fn(async () => null);
    let nowMs = 1_000_000;

    // Blocked when oneShotTitleAllowed returns false (e.g. sandbox / isolated credentials)
    expect(maybeScheduleSharedTopicAiTitle(ds, 'om_topic_b', '分析构建失败原因', {
      deps: {
        getBotConfig: () => ({ cliId: 'antigravity', streamingCardAutoTitle: true, streamingCardSharedTopicAiTitle: true }),
        generateTitle,
        isOneShotAllowed: () => false,
        now: () => nowMs,
      },
    })).toBe(false);
    expect(generateTitle).not.toHaveBeenCalled();

    // Allowed, fails (returns null) -> enters cooldown
    const allowedDeps = {
      getBotConfig: () => ({ cliId: 'antigravity', streamingCardAutoTitle: true, streamingCardSharedTopicAiTitle: true }),
      generateTitle,
      isOneShotAllowed: () => true,
      persistSession: vi.fn(),
      now: () => nowMs,
    };
    expect(maybeScheduleSharedTopicAiTitle(ds, 'om_topic_b', '分析构建失败原因', { deps: allowedDeps })).toBe(true);
    await vi.waitFor(() => expect(generateTitle).toHaveBeenCalledTimes(1));

    // Immediately retrying within cooldown is skipped
    expect(maybeScheduleSharedTopicAiTitle(ds, 'om_topic_b', '分析构建失败原因', { deps: allowedDeps })).toBe(false);

    // After 5m cooldown expires, retry is allowed
    nowMs += 5 * 60_000 + 1;
    expect(maybeScheduleSharedTopicAiTitle(ds, 'om_topic_b', '分析构建失败原因', { deps: allowedDeps })).toBe(true);
    await vi.waitFor(() => expect(generateTitle).toHaveBeenCalledTimes(2));
  });

  it('does not record or schedule for p2p DM topic replies', () => {
    const ds = makeSharedSession();
    ds.chatType = 'p2p';
    ds.session.chatType = 'p2p';
    const persistSession = vi.fn();
    const res = noteSharedTopicTurnInput(ds, 'om_turn_b', '帮我排查私聊里的报错', {
      // Explicit root must also be gated, not only the resolver path.
      topicRootId: 'om_topic_b',
      deps: {
        getBotConfig: () => ({ cliId: 'claude-code', streamingCardAutoTitle: true, streamingCardSharedTopicAiTitle: true }),
        generateTitle: vi.fn(),
        isOneShotAllowed: () => true,
        persistSession,
      },
    });
    expect(res).toEqual({ requestRecorded: false, aiScheduled: false });
    expect(ds.session.sharedTopicTitles).toBeUndefined();
    expect(persistSession).not.toHaveBeenCalled();
  });

  it('swallows title-bookkeeping failures so admission is never blocked', () => {
    const ds = makeSharedSession();
    const persistSession = vi.fn();
    expect(() => noteSharedTopicTurnInput(ds, 'om_turn_b', '帮我排查支付超时', {
      deps: {
        getBotConfig: () => { throw new Error('config boom'); },
        persistSession,
      },
    })).not.toThrow();
    expect(ds.session.sharedTopicTitles?.om_topic_b?.source).toBe('request');
  });
});
