import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyCliAutoTitleToSession,
  applyObservedCliAutoTitle,
  applySharedTopicTitle,
  cliAutoTitleObservationForTurn,
  cliAutoTitlePollingAllowedForTurn,
  cliSupportsLiveAutoTitlePolling,
  createCliAutoTitlePoller,
  normalizeCliAutoTitle,
  pickClaudeAutoTitle,
  pruneSharedTopicTitles,
  readLiveCliAutoTitle,
  recordSharedTopicRequestTitle,
  resolveNamedSessionTitle,
  resolveSharedTopicRootId,
  resolveStreamingCardTitle,
  SHARED_TOPIC_TITLES_MAX,
  shouldScheduleSharedTopicAiTitle,
} from '../src/core/cli-auto-title.js';
import { openDatabaseSyncNow } from '../src/services/sqlite-compat.js';
import { loadWorkerPoolFunction } from './helpers/worker-pool-function-harness.js';

const tempDirs: string[] = [];
const CURRENT_NATIVE = { cliSessionId: 'native-1', cliTitleNativeSessionId: 'native-1' } as const;

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-cli-auto-title-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('resolveStreamingCardTitle', () => {
  it('keeps legacy currentTurnTitle priority when streamingCardAutoTitle is off', () => {
    expect(resolveStreamingCardTitle(
      {
        title: '手动重命名',
        titleSource: 'user',
        nativeSessionTitleUserDefined: true,
        ...CURRENT_NATIVE,
        cliAutoTitle: 'AI 自动总结标题',
      },
      '@bot 用户本轮输入原文',
      'Claude',
      { autoTitle: false },
    )).toBe('@bot 用户本轮输入原文');

    expect(resolveStreamingCardTitle(
      { title: '首轮标题', cliAutoTitle: 'AI 自动总结标题' },
      undefined,
      'Claude',
    )).toBe('首轮标题');
  });

  it('prefers manual title > cliAutoTitle > cli canonical title > currentTurnTitle when autoTitle is on', () => {
    // 1. Manual rename beats cliAutoTitle and currentTurnTitle
    expect(resolveStreamingCardTitle(
      {
        title: '排障｜支付链路超时',
        titleSource: 'user',
        nativeSessionTitleUserDefined: true,
        ...CURRENT_NATIVE,
        cliAutoTitle: '支付超时分析',
      },
      '@bot 继续排查日志',
      'Claude',
      { autoTitle: true },
    )).toBe('排障｜支付链路超时');

    // Dashboard / agent rename also counts as manual
    expect(resolveStreamingCardTitle(
      {
        title: '开发｜权限白名单',
        titleSource: 'agent',
        ...CURRENT_NATIVE,
        cliAutoTitle: '权限白名单实现',
      },
      '@bot 跑下单测',
      'Antigravity',
      { autoTitle: true },
    )).toBe('开发｜权限白名单');

    // 2. CLI auto-summarized title beats currentTurnTitle and non-manual session.title
    expect(resolveStreamingCardTitle(
      {
        title: '首轮原始输入',
        ...CURRENT_NATIVE,
        cliAutoTitle: '[BotMux·Lark] Botmux 自动总结标题',
      },
      '@可可5 活动页和banner用到的key都全量了就可以勾掉checkl',
      'Antigravity',
      { autoTitle: true },
    )).toBe('Botmux 自动总结标题');

    // 3. CLI-sourced canonical title works when cliAutoTitle is absent
    expect(resolveStreamingCardTitle(
      {
        title: '[BotMux·Lark] 清理过期定时任务',
        titleSource: 'cli',
        ...CURRENT_NATIVE,
      },
      '@bot 帮我看下任务状态',
      'Codex',
      { autoTitle: true },
    )).toBe('清理过期定时任务');

    // 4. Falls back to currentTurnTitle / session.title / cliName until AI title arrives
    expect(resolveStreamingCardTitle(
      { title: '首轮标题' },
      '@bot 第一条消息',
      'Claude',
      { autoTitle: true },
    )).toBe('@bot 第一条消息');

    expect(resolveStreamingCardTitle(
      { title: '' },
      undefined,
      'Claude',
      { autoTitle: true },
    )).toBe('Claude');
  });

  it('does not promote automatic or CLI-canonical titles from another native episode', () => {
    const staleEpisode = { cliSessionId: 'native-new', cliTitleNativeSessionId: 'native-old' } as const;
    expect(resolveStreamingCardTitle(
      {
        title: '旧 CLI canonical', titleSource: 'cli', cliAutoTitle: '旧自动摘要', ...staleEpisode,
      },
      '新会话输入',
      'Claude',
      { autoTitle: true },
    )).toBe('新会话输入');

    expect(resolveStreamingCardTitle(
      {
        title: '旧 CLI canonical', titleSource: 'cli', cliAutoTitle: '旧自动摘要',
        cliSessionId: 'native-old', cliTitleNativeSessionId: 'native-old',
      },
      '同会话输入',
      'Claude',
      { autoTitle: true },
    )).toBe('旧自动摘要');

    expect(resolveStreamingCardTitle(
      {
        title: '手动标题', titleSource: 'user', nativeSessionTitleUserDefined: true,
        cliAutoTitle: '旧自动摘要', ...staleEpisode,
      },
      '新会话输入',
      'Claude',
      { autoTitle: true },
    )).toBe('手动标题');
  });
});

describe('scheduleStreamingCardTitlePatch', () => {
  it('allows a config transition to force the OFF repaint while ordinary updates remain gated', () => {
    const ds = { larkAppId: 'app' };
    const scheduleActiveRuntimePatch = vi.fn(() => true);
    const publishSessionCliTitlePreview = vi.fn();
    const patch = loadWorkerPoolFunction<(
      session: typeof ds,
      options?: { force?: boolean },
    ) => boolean>('scheduleStreamingCardTitlePatch', {
      getBot: () => ({ config: { streamingCardAutoTitle: false } }),
      publishSessionCliTitlePreview,
      scheduleActiveRuntimePatch,
    });

    expect(patch(ds)).toBe(false);
    expect(publishSessionCliTitlePreview).toHaveBeenCalledWith(ds);
    expect(scheduleActiveRuntimePatch).not.toHaveBeenCalled();
    expect(patch(ds, { force: true })).toBe(true);
    expect(scheduleActiveRuntimePatch).toHaveBeenCalledExactlyOnceWith(ds);
  });
});

describe('applyCliAutoTitleToSession & pickClaudeAutoTitle', () => {
  it('records initial title and follows subsequent updates while respecting manual renames', () => {
    const session: {
      cliAutoTitle?: string;
      cliSessionId?: string;
      cliTitleNativeSessionId?: string;
      titleSource?: 'initial' | 'user' | 'agent' | 'cli' | 'dashboard' | 'system';
      nativeSessionTitleUserDefined?: boolean;
    } = { cliSessionId: 'native-1' };

    expect(applyCliAutoTitleToSession(session, '[BotMux·Lark] 初步排查')).toEqual({
      changed: true,
      title: '初步排查',
    });
    expect(session.cliAutoTitle).toBe('初步排查');
    expect(session.cliTitleNativeSessionId).toBe('native-1');

    // Same title is a no-op
    expect(applyCliAutoTitleToSession(session, '初步排查')).toEqual({ changed: false });

    // Follow-update replaces with newer summary
    expect(applyCliAutoTitleToSession(session, '修复并发锁并补充单测')).toEqual({
      changed: true,
      title: '修复并发锁并补充单测',
    });
    expect(session.cliAutoTitle).toBe('修复并发锁并补充单测');

    // Manual rename freezes automatic updates
    session.titleSource = 'user';
    session.nativeSessionTitleUserDefined = true;
    expect(applyCliAutoTitleToSession(session, '迟到的自动摘要')).toEqual({ changed: false });
    expect(session.cliAutoTitle).toBe('修复并发锁并补充单测');
  });

  it('re-associates a legacy cached title even when its text is unchanged', () => {
    const session = {
      cliSessionId: 'native-current',
      cliAutoTitle: '已有缓存标题',
      cliTitleNativeSessionId: undefined as string | undefined,
    };
    expect(applyCliAutoTitleToSession(session, '已有缓存标题')).toEqual({
      changed: true, title: '已有缓存标题',
    });
    expect(session.cliTitleNativeSessionId).toBe('native-current');
    expect(applyCliAutoTitleToSession(session, '已有缓存标题')).toEqual({ changed: false });
  });

  it('prefers non-synthetic customTitle over aiTitle in Claude transcripts', () => {
    expect(pickClaudeAutoTitle({ customTitle: '手动改名', aiTitle: '自动标题' })).toBe('手动改名');
    expect(pickClaudeAutoTitle(
      { customTitle: '其他话题的手动改名', aiTitle: '本话题自动标题' },
      { allowCustomTitle: false },
    )).toBe('本话题自动标题');
    expect(pickClaudeAutoTitle({ customTitle: '[BotMux·Lark] 原始用户输入', aiTitle: '自动总结标题' })).toBe('自动总结标题');
    expect(pickClaudeAutoTitle({ customTitle: '', aiTitle: 'EOY 营收赛性能排查' })).toBe('EOY 营收赛性能排查');
    expect(pickClaudeAutoTitle({})).toBeUndefined();
    expect(normalizeCliAutoTitle('  [BotMux·Lark]   ')).toBeUndefined();
  });
});

describe('readLiveCliAutoTitle', () => {
  it('reads and follows Antigravity conversation_summaries.db title updates', async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'conversation_summaries.db');
    const db = openDatabaseSyncNow(dbPath)!;
    const convId = '2bcc3d42-34ce-4627-a407-6f050978e0bf';
    db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT "")');
    db.prepare('INSERT INTO conversation_summaries (conversation_id, title) VALUES (?, ?)').run(convId, 'Botmux 自动总结标题');

    try {
      expect(cliSupportsLiveAutoTitlePolling('antigravity')).toBe(true);
      expect(await readLiveCliAutoTitle({
        cliId: 'antigravity',
        sessionId: 'sess-1',
        cliSessionId: convId,
        antigravityDbPath: dbPath,
      })).toBe('Botmux 自动总结标题');

      // Follow-update when agy revises the conversation summary
      db.prepare('UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?').run('Botmux 卡片自动标题 PR', convId);
      expect(await readLiveCliAutoTitle({
        cliId: 'antigravity',
        sessionId: 'sess-1',
        cliSessionId: convId,
        antigravityDbPath: dbPath,
      })).toBe('Botmux 卡片自动标题 PR');
    } finally {
      db.close();
    }
  });

  it('reads and follows Claude Code JSONL ai-title and custom-title updates', async () => {
    const dir = makeTempDir();
    const transcriptPath = join(dir, 'session.jsonl');
    writeFileSync(transcriptPath, [
      JSON.stringify({ type: 'user', message: { role: 'user', content: '帮我查一下登录接口超时' } }),
      JSON.stringify({ type: 'ai-title', aiTitle: '登录接口超时排查', sessionId: 'sess-claude' }),
    ].join('\n') + '\n');

    expect(cliSupportsLiveAutoTitlePolling('claude-code')).toBe(true);
    expect(cliSupportsLiveAutoTitlePolling('codex')).toBe(false);

    expect(await readLiveCliAutoTitle({
      cliId: 'claude-code',
      sessionId: 'sess-claude',
      claudeTranscriptPath: transcriptPath,
    })).toBe('登录接口超时排查');

    // Follow-update when Claude appends a revised ai-title on a later turn
    appendFileSync(transcriptPath, JSON.stringify({
      type: 'ai-title',
      aiTitle: '修复登录接口超时与重试逻辑',
      sessionId: 'sess-claude',
    }) + '\n');
    expect(await readLiveCliAutoTitle({
      cliId: 'claude-code',
      sessionId: 'sess-claude',
      claudeTranscriptPath: transcriptPath,
    })).toBe('修复登录接口超时与重试逻辑');

    // Explicit in-CLI /rename custom-title overrides ai-title
    appendFileSync(transcriptPath, JSON.stringify({
      type: 'custom-title',
      customTitle: '登录超时修复最终版',
      sessionId: 'sess-claude',
    }) + '\n');
    expect(await readLiveCliAutoTitle({
      cliId: 'claude-code',
      sessionId: 'sess-claude',
      claudeTranscriptPath: transcriptPath,
    })).toBe('登录超时修复最终版');

    // A shared topic must not inherit a customTitle written by another topic's
    // manual /rename; its own automatic ai-title remains eligible.
    expect(await readLiveCliAutoTitle({
      cliId: 'claude-code',
      sessionId: 'sess-claude',
      claudeTranscriptPath: transcriptPath,
      allowClaudeCustomTitle: false,
    })).toBe('修复登录接口超时与重试逻辑');
  });
});

describe('createCliAutoTitlePoller', () => {
  it('polls with bounded backoff for initial title and follows subsequent turn updates', async () => {
    const scheduled: Array<{ id: number; fn: () => void; ms: number; cleared: boolean }> = [];
    let nextId = 1;
    let eligible = true;
    let currentTitle: string | undefined;
    let latestCliTitle: string | undefined;
    const observed: string[] = [];

    const poller = createCliAutoTitlePoller({
      isEligible: () => eligible,
      getCurrentTitle: () => currentTitle,
      readTitle: async () => latestCliTitle,
      onTitleChanged: (title) => {
        currentTitle = title;
        observed.push(title);
      },
      retryDelaysMs: [100, 200],
      setTimer: (fn, ms) => {
        const entry = { id: nextId++, fn, ms, cleared: false };
        scheduled.push(entry);
        return entry as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (t) => {
        (t as unknown as { cleared: boolean }).cleared = true;
      },
    });

    const flushMicrotasks = async () => {
      for (let i = 0; i < 6; i++) await Promise.resolve();
    };

    // Turn 1: title not yet generated on immediate read; arrives on first retry
    poller.trigger();
    await flushMicrotasks();
    expect(observed).toEqual([]);
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0].ms).toBe(100);

    latestCliTitle = '首轮自动摘要';
    scheduled[0].fn();
    await flushMicrotasks();
    expect(observed).toEqual(['首轮自动摘要']);
    expect(scheduled).toHaveLength(1); // stopped polling once observed

    // Turn 2: follow-update baselines on '首轮自动摘要', waits until CLI changes it
    poller.trigger();
    await flushMicrotasks();
    expect(observed).toEqual(['首轮自动摘要']);
    expect(scheduled).toHaveLength(2);
    expect(scheduled[1].ms).toBe(100);

    latestCliTitle = '二轮更新后的摘要';
    scheduled[1].fn();
    await flushMicrotasks();
    expect(observed).toEqual(['首轮自动摘要', '二轮更新后的摘要']);

    // Turn 3: re-trigger cancels earlier pending timer; dispose prevents late callback
    poller.trigger();
    await flushMicrotasks();
    expect(scheduled).toHaveLength(3);
    const pendingBeforeRetrigger = scheduled[2];
    poller.trigger();
    expect(pendingBeforeRetrigger.cleared).toBe(true);
    await flushMicrotasks();

    poller.dispose();
    latestCliTitle = '销毁后不应触发';
    for (const entry of scheduled) {
      if (!entry.cleared) entry.fn();
    }
    await flushMicrotasks();
    expect(observed).toEqual(['首轮自动摘要', '二轮更新后的摘要']);

    // Ineligible poller does not schedule
    eligible = false;
    const onChanged = vi.fn();
    const skipped = createCliAutoTitlePoller({
      isEligible: () => false,
      getCurrentTitle: () => undefined,
      readTitle: async () => 'ignored',
      onTitleChanged: onChanged,
    });
    skipped.trigger();
    await flushMicrotasks();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('ignores an in-flight read from a cycle superseded by a later trigger', async () => {
    const scheduled: Array<{ id: number; fn: () => void; ms: number }> = [];
    let nextId = 1;
    const observed: string[] = [];
    let currentTitle: string | undefined;
    type Deferred = { promise: Promise<string | undefined>; resolve: (value: string | undefined) => void };
    const deferreds: Deferred[] = [];
    const readTitle = vi.fn(() => {
      let resolve!: (value: string | undefined) => void;
      const promise = new Promise<string | undefined>((r) => { resolve = r; });
      deferreds.push({ promise, resolve });
      return promise;
    });

    const poller = createCliAutoTitlePoller({
      isEligible: () => true,
      getCurrentTitle: () => currentTitle,
      readTitle,
      onTitleChanged: (title) => {
        currentTitle = title;
        observed.push(title);
      },
      retryDelaysMs: [100, 200],
      setTimer: (fn, ms) => {
        const entry = { id: nextId++, fn, ms };
        scheduled.push(entry);
        return entry as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: () => {},
    });
    const flushMicrotasks = async () => {
      for (let i = 0; i < 8; i++) await Promise.resolve();
    };

    // Cycle 1: immediate read is still pending when cycle 2 starts.
    poller.trigger();
    await flushMicrotasks();
    expect(readTitle).toHaveBeenCalledTimes(1);
    expect(deferreds).toHaveLength(1);

    poller.trigger();
    await flushMicrotasks();
    expect(readTitle).toHaveBeenCalledTimes(2);
    expect(deferreds).toHaveLength(2);

    // The superseded cycle resolves first with a different title: stale callback must be dropped.
    deferreds[0].resolve('旧周期迟到标题');
    await flushMicrotasks();
    expect(observed).toEqual([]);

    // The current cycle's title is accepted.
    deferreds[1].resolve('新周期标题');
    await flushMicrotasks();
    expect(observed).toEqual(['新周期标题']);
    expect(scheduled).toHaveLength(0);

    poller.dispose();
  });

  it('invalidates an in-flight read when a config change makes the cycle ineligible', async () => {
    let eligible = true;
    let resolveRead!: (title: string) => void;
    const onChanged = vi.fn();
    const poller = createCliAutoTitlePoller({
      isEligible: () => eligible,
      getCurrentTitle: () => undefined,
      readTitle: () => new Promise<string>(resolve => { resolveRead = resolve; }),
      onTitleChanged: onChanged,
      retryDelaysMs: [],
    });
    poller.trigger();
    for (let i = 0; i < 6; i++) await Promise.resolve();

    // OFF cancels the generation. Re-enabling before the old read resolves must
    // not make that stale read eligible again.
    eligible = false;
    poller.trigger();
    eligible = true;
    resolveRead('旧周期标题');
    for (let i = 0; i < 8; i++) await Promise.resolve();
    expect(onChanged).not.toHaveBeenCalled();
    poller.dispose();
  });

  it('stops scheduling retries once the bounded backoff is exhausted', async () => {
    const scheduled: Array<{ id: number; fn: () => void; ms: number | undefined }> = [];
    let nextId = 1;
    const onChanged = vi.fn();
    const poller = createCliAutoTitlePoller({
      isEligible: () => true,
      getCurrentTitle: () => undefined,
      readTitle: async () => undefined,
      onTitleChanged: onChanged,
      retryDelaysMs: [10, 20],
      setTimer: (fn, ms) => {
        const entry = { id: nextId++, fn, ms };
        scheduled.push(entry);
        return entry as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: () => {},
    });
    const flushMicrotasks = async () => {
      for (let i = 0; i < 6; i++) await Promise.resolve();
    };

    poller.trigger();
    await flushMicrotasks();
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0].ms).toBe(10);

    scheduled[0].fn();
    await flushMicrotasks();
    expect(scheduled).toHaveLength(2);
    expect(scheduled[1].ms).toBe(20);

    scheduled[1].fn();
    await flushMicrotasks();
    // Both retries exhausted: no third timer and no title callback.
    expect(scheduled).toHaveLength(2);
    expect(onChanged).not.toHaveBeenCalled();

    poller.dispose();
  });

  it('keeps a late read out of topic entries after the session advances', async () => {
    const session: any = {
      scope: 'chat', chatType: 'group', rootMessageId: 'om_topic_a',
      title: '首轮标题', cliSessionId: 'native-1', cliTitleNativeSessionId: 'native-1',
      replyTargets: {
        om_turn_a: { rootMessageId: 'om_topic_a', updatedAt: '2026-12-30T10:00:00.000Z' },
        om_turn_b: { rootMessageId: 'om_topic_b', updatedAt: '2026-12-30T10:01:00.000Z' },
      },
      currentReplyTarget: { rootMessageId: 'om_topic_a', turnId: 'om_turn_a', updatedAt: '2026-12-30T10:00:00.000Z' },
      sharedTopicTitles: {
        om_topic_a: { title: 'A 请求', source: 'request', updatedAt: '2026-12-30T10:00:00.000Z' },
        om_topic_b: { title: 'B 请求', source: 'request', updatedAt: '2026-12-30T10:01:00.000Z' },
      },
    };
    const ds = { currentTurnId: 'om_turn_a' };
    let resolveRead!: (title: string) => void;
    const poller = createCliAutoTitlePoller({
      isEligible: () => true,
      getCurrentTitle: () => undefined,
      captureContext: () => cliAutoTitleObservationForTurn(
        session,
        ds.currentTurnId,
        session.cliSessionId,
      ),
      readTitle: () => new Promise<string>(resolve => { resolveRead = resolve; }),
      onTitleChanged: (title, observation) => {
        if (observation) applyObservedCliAutoTitle(session, title, observation, ds.currentTurnId);
      },
      retryDelaysMs: [],
    });
    const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

    poller.trigger();
    await flush();
    ds.currentTurnId = 'om_turn_b';
    session.currentReplyTarget = { rootMessageId: 'om_topic_b', turnId: 'om_turn_b', updatedAt: '2026-12-30T10:01:00.000Z' };
    resolveRead('A 晚到 CLI 摘要');
    await flush();

    expect(session.sharedTopicTitles.om_topic_a).toMatchObject({ title: 'A 请求', source: 'request' });
    expect(session.sharedTopicTitles.om_topic_b).toMatchObject({ title: 'B 请求', source: 'request' });
    // The native baseline still advances so the next turn does not mistake the
    // same late title for a newly generated one.
    expect(session.cliAutoTitle).toBe('A 晚到 CLI 摘要');
    poller.dispose();
  });

  it('does not assign B\'s title appended during A\'s read to either topic entry', async () => {
    const dir = makeTempDir();
    const transcriptPath = join(dir, 'session.jsonl');
    writeFileSync(transcriptPath, JSON.stringify({ type: 'ai-title', aiTitle: 'A 原标题' }) + '\n');
    const session: any = {
      scope: 'chat', chatType: 'group', rootMessageId: 'om_topic_a',
      title: '首轮', cliSessionId: 'native-1', cliTitleNativeSessionId: 'native-1',
      replyTargets: {
        om_turn_a: { rootMessageId: 'om_topic_a', updatedAt: '2026-12-30T10:00:00.000Z' },
        om_turn_b: { rootMessageId: 'om_topic_b', updatedAt: '2026-12-30T10:01:00.000Z' },
      },
      currentReplyTarget: { rootMessageId: 'om_topic_a', turnId: 'om_turn_a', updatedAt: '2026-12-30T10:00:00.000Z' },
      sharedTopicTitles: {
        om_topic_a: { title: 'A 请求', source: 'request', updatedAt: '2026-12-30T10:00:00.000Z' },
        om_topic_b: { title: 'B 请求', source: 'request', updatedAt: '2026-12-30T10:01:00.000Z' },
      },
    };
    const ds = { currentTurnId: 'om_turn_a' };
    let markReadStarted!: () => void;
    const readStarted = new Promise<void>(resolve => { markReadStarted = resolve; });
    let releaseRead!: () => void;
    const readGate = new Promise<void>(resolve => { releaseRead = resolve; });
    const poller = createCliAutoTitlePoller({
      isEligible: () => true,
      getCurrentTitle: () => undefined,
      captureContext: () => cliAutoTitleObservationForTurn(session, ds.currentTurnId, session.cliSessionId),
      readTitle: async () => {
        markReadStarted();
        await readGate;
        return readLiveCliAutoTitle({
          cliId: 'claude-code', sessionId: 'sess-shared', claudeTranscriptPath: transcriptPath,
          allowClaudeCustomTitle: false,
        });
      },
      onTitleChanged: (title, observation) => {
        if (observation) applyObservedCliAutoTitle(session, title, observation, ds.currentTurnId);
      },
      retryDelaysMs: [],
    });

    poller.trigger();
    await readStarted;
    ds.currentTurnId = 'om_turn_b';
    session.currentReplyTarget = { rootMessageId: 'om_topic_b', turnId: 'om_turn_b', updatedAt: '2026-12-30T10:01:00.000Z' };
    appendFileSync(transcriptPath, JSON.stringify({ type: 'ai-title', aiTitle: 'B 在读取期间生成的新标题' }) + '\n');
    releaseRead();
    await vi.waitFor(() => expect(session.cliAutoTitle).toBe('B 在读取期间生成的新标题'));

    expect(session.sharedTopicTitles.om_topic_a).toMatchObject({ title: 'A 请求', source: 'request' });
    expect(session.sharedTopicTitles.om_topic_b).toMatchObject({ title: 'B 请求', source: 'request' });
    poller.dispose();
  });

  it('captures a fresh topic for a retry that starts after a topic switch', async () => {
    let observation = { turnId: 'om_turn_a', topicRootId: 'om_topic_a', nativeSessionId: 'native-1' };
    const scheduled: Array<() => void> = [];
    const readTitle = vi.fn()
      .mockImplementationOnce(async () => undefined)
      .mockImplementationOnce(async () => 'B 新摘要');
    const onTitleChanged = vi.fn();
    const poller = createCliAutoTitlePoller({
      isEligible: () => true,
      getCurrentTitle: () => undefined,
      captureContext: () => observation,
      readTitle,
      onTitleChanged,
      retryDelaysMs: [100],
      setTimer: fn => {
        scheduled.push(fn);
        return fn as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: () => {},
    });
    const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

    poller.trigger();
    await flush();
    expect(scheduled).toHaveLength(1);
    observation = { turnId: 'om_turn_b', topicRootId: 'om_topic_b', nativeSessionId: 'native-1' };
    scheduled[0]();
    await flush();

    expect(onTitleChanged).toHaveBeenCalledExactlyOnceWith('B 新摘要', observation);
    poller.dispose();
  });
});

describe('resolveNamedSessionTitle', () => {
  it('returns a manual title, then the current native CLI title, never the opening request', () => {
    expect(resolveNamedSessionTitle({ title: '帮我看看这个报错', titleSource: 'initial' })).toBeUndefined();
    expect(resolveNamedSessionTitle({ title: '帮我看看这个报错' })).toBeUndefined();
    for (const titleSource of ['user', 'dashboard', 'agent'] as const) {
      expect(resolveNamedSessionTitle({ title: 'my-session', titleSource, cliAutoTitle: 'auto' })).toBe('my-session');
    }
    expect(resolveNamedSessionTitle({ title: 'x', nativeSessionTitleUserDefined: true })).toBe('x');
    const native = { title: '原始请求', titleSource: 'initial' as const, cliSessionId: 'n1' };
    expect(resolveNamedSessionTitle({ ...native, cliAutoTitle: '[BotMux·Lark] 修复登录', cliTitleNativeSessionId: 'n1' })).toBe('修复登录');
    // /clear、/resume 之后旧原生会话的标题不再算名字。
    expect(resolveNamedSessionTitle({ ...native, cliAutoTitle: '修复登录', cliTitleNativeSessionId: 'n0' })).toBeUndefined();
    expect(resolveNamedSessionTitle({ ...native, title: 'CLI 标题', titleSource: 'cli', cliTitleNativeSessionId: 'n1' })).toBe('CLI 标题');
  });

  it('keeps resolveStreamingCardTitle behavior on top of the shared resolver', () => {
    expect(resolveStreamingCardTitle({ title: '原始请求' }, '本轮', 'claude', { autoTitle: true })).toBe('本轮');
    expect(resolveStreamingCardTitle({ title: '改名', titleSource: 'user' }, '本轮', 'claude', { autoTitle: true })).toBe('改名');
    expect(resolveStreamingCardTitle({ title: '改名', titleSource: 'user' }, '本轮', 'claude')).toBe('本轮');
  });
});

describe('daemon footer session name', () => {
  const session = { sessionId: 'a1b2c3d4-rest', larkAppId: 'cli_x', chatId: 'oc_x', chatType: 'p2p' as const,
    scope: 'thread' as const, title: '接口改造', titleSource: 'user' as const };
  const getBot = () => ({ config: { replyFooterSession: true } });
  const aux = (scope: Record<string, unknown>, ds: Record<string, unknown>, turnId?: string) =>
    loadWorkerPoolFunction<(ds: unknown, turnId?: string) => { sessionName?: string; shortSessionId?: string }>(
      'auxiliaryReplyPresentation', { getBot, ...scope })(ds, turnId);

  it('keeps the name for replies that stay in the session chat', () => {
    expect(aux({}, { session })).toMatchObject({ shortSessionId: 'a1b2c3d4', sessionName: '接口改造' });
  });

  it('drops the name when this turn replies privately or to a scheduled result target, or when that is unknown', () => {
    expect(aux({ privateReplyEnabled: () => true }, { session })).not.toHaveProperty('sessionName');
    expect(aux({ privateReplyEnabled: () => { throw new Error('schedule_result_turn_invalid'); } }, { session }))
      .not.toHaveProperty('sessionName');
    const turnId = 'schedule:abcdef12:00000000-0000-4000-8000-000000000001';
    const scheduled = { ...session, chatType: 'group', scheduledRun: { taskId: 'abcdef12', runId: 'r', turnId,
      resultDelivery: { users: [], chats: ['oc_public_other'] } } };
    const presentation = aux({}, { session: scheduled }, turnId);
    expect(presentation).toMatchObject({ shortSessionId: 'a1b2c3d4' });
    expect(presentation).not.toHaveProperty('sessionName');
  });

  it("judges by the card's own turn, not the session's current turn", () => {
    // 定时任务注入在跑的会话时不改 currentTurnId，它仍是上一条人工消息。
    const turnId = 'schedule:abcdef12:00000000-0000-4000-8000-000000000001';
    const scheduled = { ...session, chatType: 'group', scheduledRun: { taskId: 'abcdef12', runId: 'r', turnId,
      resultDelivery: { users: [], chats: ['oc_public_other'] } } };
    const ds = { session: scheduled, currentTurnId: 'om_previous_human_turn' };
    expect(aux({}, ds, turnId)).not.toHaveProperty('sessionName');
    // 没有显式轮次时按 scopedReplyTo 的口径取 currentReplyTarget 的轮次。
    expect(aux({}, { ...ds, currentReplyTarget: { turnId } })).not.toHaveProperty('sessionName');
    expect(aux({}, ds, 'om_previous_human_turn')).toMatchObject({ sessionName: '接口改造' });
    // 开关关闭时不去判断投递去向。
    const privateReplyEnabled = vi.fn(() => false);
    loadWorkerPoolFunction<(ds: unknown, turnId?: string) => unknown>('auxiliaryReplyPresentation',
      { getBot: () => ({ config: {} }), privateReplyEnabled })(ds, turnId);
    expect(privateReplyEnabled).not.toHaveBeenCalled();
  });
});

describe('shared-session per-topic streaming card titles', () => {
  it('resolves exact topic root id only for chat-scoped topic turns', () => {
    // Thread-scoped sessions never engage shared-topic isolation
    expect(resolveSharedTopicRootId({
      scope: 'thread',
      replyTargets: { om_1: { rootMessageId: 'om_root_1', updatedAt: '2026-12-30T10:00:00.000Z' } },
    }, 'om_1')).toBeUndefined();

    // Flat chat mode turns without rootMessageId or with synthetic oc_ chat id return undefined
    expect(resolveSharedTopicRootId({
      scope: 'chat',
      replyTargets: { om_1: { updatedAt: '2026-12-30T10:00:00.000Z' } },
      currentReplyTarget: { rootMessageId: 'oc_group_1', turnId: 'om_1', updatedAt: '2026-12-30T10:00:00.000Z' },
    }, 'om_1')).toBeUndefined();

    // Exact per-turn lookup survives currentReplyTarget advancing to a newer topic
    const session = {
      scope: 'chat' as const,
      replyTargets: {
        om_turn_a: { rootMessageId: 'om_topic_a', updatedAt: '2026-12-30T10:00:00.000Z' },
        om_turn_b: { rootMessageId: 'om_topic_b', updatedAt: '2026-12-30T10:05:00.000Z' },
      },
      currentReplyTarget: { rootMessageId: 'om_topic_b', turnId: 'om_turn_b', updatedAt: '2026-12-30T10:05:00.000Z' },
    };
    expect(resolveSharedTopicRootId(session, 'om_turn_a')).toBe('om_topic_a');
    expect(resolveSharedTopicRootId(session, 'om_turn_b')).toBe('om_topic_b');
    expect(resolveSharedTopicRootId(session)).toBe('om_topic_b');
  });

  it('prevents an earlier topic title from leaking into a newer unrelated topic in a shared session', () => {
    const sharedSession = {
      scope: 'chat' as const,
      rootMessageId: 'om_topic_a',
      title: '支付链路超时排查',
      titleSource: 'cli' as const,
      ...CURRENT_NATIVE,
      cliAutoTitle: '支付链路超时排查',
      sharedTopicTitles: {
        om_topic_a: {
          title: '支付链路超时排查',
          source: 'cli' as const,
          nativeSessionId: 'native-1',
          updatedAt: '2026-12-30T10:00:00.000Z',
        },
      },
    };

    // Topic A displays Topic A's title
    expect(resolveStreamingCardTitle(sharedSession, '继续查下日志', 'Antigravity', {
      autoTitle: true,
      topicRootId: 'om_topic_a',
    })).toBe('支付链路超时排查');

    // Brand-new Topic B must NOT leak Topic A's cliAutoTitle or session.title
    expect(resolveStreamingCardTitle(sharedSession, '@静香 帮我升级一下开发机上的 magpie 网关', 'Antigravity', {
      autoTitle: true,
      topicRootId: 'om_topic_b',
    })).toBe('升级一下开发机上的 magpie 网关');

    // Recording Topic B's opening request preserves it across bare follow-ups like "继续"
    recordSharedTopicRequestTitle(sharedSession, 'om_topic_b', '@静香 帮我升级一下开发机上的 magpie 网关', [{ name: '静香' }]);
    expect(resolveStreamingCardTitle(sharedSession, '继续', 'Antigravity', {
      autoTitle: true,
      topicRootId: 'om_topic_b',
    })).toBe('升级一下开发机上的 magpie 网关');

    // Returning to Topic A restores Topic A's title immediately
    expect(resolveStreamingCardTitle(sharedSession, '对了再确认下刚才的支付日志', 'Antigravity', {
      autoTitle: true,
      topicRootId: 'om_topic_a',
    })).toBe('支付链路超时排查');

    // Legacy compatibility: opening topic without sharedTopicTitles entry still uses session-level title,
    // while a second topic does not
    const legacyShared = {
      scope: 'chat' as const,
      rootMessageId: 'om_topic_a',
      title: '首轮原始输入',
      ...CURRENT_NATIVE,
      cliAutoTitle: '首话题原生标题',
    };
    expect(resolveStreamingCardTitle(legacyShared, '继续', 'Antigravity', {
      autoTitle: true,
      topicRootId: 'om_topic_a',
    })).toBe('首话题原生标题');
    expect(resolveStreamingCardTitle(legacyShared, '帮我查下权限配置', 'Antigravity', {
      autoTitle: true,
      topicRootId: 'om_topic_b',
    })).toBe('查下权限配置');
  });

  it.each(['missing', 'stale', 'evicted'] as const)('does not use another topic\'s global title when the opening entry is %s', kind => {
    const session: any = {
      scope: 'chat', chatType: 'group', rootMessageId: 'om_topic_a',
      title: 'A 老会话标题', titleSource: 'initial', ...CURRENT_NATIVE,
      cliAutoTitle: 'B 话题的 CLI 摘要',
      sharedTopicTitles: {
        om_topic_b: { title: 'B 话题的 CLI 摘要', source: 'cli', nativeSessionId: 'native-1', updatedAt: '2026-12-30T10:01:00.000Z' },
      },
    };
    if (kind === 'stale') {
      session.sharedTopicTitles.om_topic_a = {
        title: 'A 旧原生标题', source: 'cli', nativeSessionId: 'native-old', updatedAt: '2026-12-30T09:00:00.000Z',
      };
    }
    if (kind === 'evicted') {
      const entries: Record<string, { title: string; source: 'request'; updatedAt: string }> = {
        om_topic_a: { title: 'A 已淘汰请求', source: 'request', updatedAt: '2026-12-30T08:00:00.000Z' },
      };
      for (let i = 0; i < SHARED_TOPIC_TITLES_MAX; i++) {
        entries[`om_other_${i}`] = {
          title: `其他话题 ${i}`, source: 'request',
          updatedAt: new Date(Date.UTC(2026, 11, 30, 10, 0, i)).toISOString(),
        };
      }
      session.sharedTopicTitles = pruneSharedTopicTitles(entries);
      expect(session.sharedTopicTitles.om_topic_a).toBeUndefined();
    }

    expect(resolveStreamingCardTitle(session, 'A 本轮请求', 'Claude Code', {
      autoTitle: true, topicRootId: 'om_topic_a',
    })).toBe('A 本轮请求');

    if (kind === 'missing') {
      // A manual rename in B is session-global canonical metadata, but is not
      // evidence that opening topic A shares that name either.
      session.title = 'B 手动标题';
      session.titleSource = 'user';
      session.nativeSessionTitleUserDefined = true;
      expect(resolveStreamingCardTitle(session, 'A 下一轮请求', 'Claude Code', {
        autoTitle: true, topicRootId: 'om_topic_a',
      })).toBe('A 下一轮请求');
    }
  });

  it('accepts B\'s CLI title after A is manually renamed without changing A or the canonical title', () => {
    const session: any = {
      scope: 'chat', chatType: 'group', rootMessageId: 'om_topic_a',
      title: 'A 手动标题', titleSource: 'user', nativeSessionTitleUserDefined: true,
      cliSessionId: 'native-1', cliTitleNativeSessionId: 'native-1', cliAutoTitle: 'A 旧自动标题',
      replyTargets: {
        om_turn_a: { rootMessageId: 'om_topic_a', updatedAt: '2026-12-30T10:00:00.000Z' },
        om_turn_b: { rootMessageId: 'om_topic_b', updatedAt: '2026-12-30T10:01:00.000Z' },
      },
      currentReplyTarget: { rootMessageId: 'om_topic_b', turnId: 'om_turn_b', updatedAt: '2026-12-30T10:01:00.000Z' },
      sharedTopicTitles: {
        om_topic_a: { title: 'A 手动标题', source: 'manual', updatedAt: '2026-12-30T10:00:00.000Z' },
        om_topic_b: { title: 'B 请求', source: 'request', updatedAt: '2026-12-30T10:01:00.000Z' },
      },
    };
    expect(cliAutoTitlePollingAllowedForTurn(session, 'om_turn_a')).toBe(true);
    expect(cliAutoTitlePollingAllowedForTurn(session, 'om_turn_b')).toBe(true);
    expect(cliAutoTitlePollingAllowedForTurn({ scope: 'thread', titleSource: 'user' }, 'om_turn')).toBe(false);

    // An in-flight A read may refresh the native observation baseline after A's
    // rename, but it must not overwrite A's manual display title.
    expect(applyObservedCliAutoTitle(session, 'A 改名前启动的自动摘要', {
      turnId: 'om_turn_a', topicRootId: 'om_topic_a', nativeSessionId: 'native-1',
    }, 'om_turn_b')).toEqual({ changed: true, title: 'A 改名前启动的自动摘要' });
    expect(session.sharedTopicTitles.om_topic_a).toMatchObject({ title: 'A 手动标题', source: 'manual' });

    expect(applyObservedCliAutoTitle(session, 'B 新 CLI 摘要', {
      turnId: 'om_turn_b', topicRootId: 'om_topic_b', nativeSessionId: 'native-1',
    }, 'om_turn_b')).toEqual({ changed: true, title: 'B 新 CLI 摘要' });
    expect(session.sharedTopicTitles.om_topic_a).toMatchObject({ title: 'A 手动标题', source: 'manual' });
    expect(session.sharedTopicTitles.om_topic_b).toMatchObject({ title: 'B 新 CLI 摘要', source: 'cli' });
    expect(session.title).toBe('A 手动标题');
    expect(session.cliAutoTitle).toBe('B 新 CLI 摘要');
  });

  it('drops a late observation when its frozen native episode is no longer current', () => {
    const session: any = {
      cliSessionId: 'native-new', cliTitleNativeSessionId: 'native-new', cliAutoTitle: '当前标题',
      sharedTopicTitles: {
        om_topic_a: { title: 'A 请求', source: 'request', updatedAt: '2026-12-30T10:00:00.000Z' },
      },
    };
    expect(applyObservedCliAutoTitle(session, '旧 native 晚到标题', {
      turnId: 'om_turn_a', topicRootId: 'om_topic_a', nativeSessionId: 'native-old',
    }, 'om_turn_a')).toEqual({ changed: false });
    expect(session.cliAutoTitle).toBe('当前标题');
    expect(session.sharedTopicTitles.om_topic_a.title).toBe('A 请求');
  });

  it('enforces manual > ai > cli > request precedence, native episode guards, and bounded pruning', () => {
    const session: {
      scope: 'chat';
      cliSessionId?: string;
      sharedTopicTitles?: Record<string, { title: string; source: 'manual' | 'cli' | 'ai' | 'request'; nativeSessionId?: string; updatedAt: string }>;
    } = { scope: 'chat', cliSessionId: 'native-1' };

    expect(applySharedTopicTitle(session, 'om_b', '初始请求标题', 'request', '2026-12-30T10:00:00.000Z').changed).toBe(true);
    // Second request does not overwrite first opening request
    expect(applySharedTopicTitle(session, 'om_b', '后续追问标题', 'request', '2026-12-30T10:01:00.000Z').changed).toBe(false);
    // CLI upgrades request
    expect(applySharedTopicTitle(session, 'om_b', 'CLI 总结标题', 'cli', '2026-12-30T10:02:00.000Z').changed).toBe(true);
    // AI upgrades CLI
    expect(applySharedTopicTitle(session, 'om_b', 'AI 总结标题', 'ai', '2026-12-30T10:03:00.000Z').changed).toBe(true);
    // CLI cannot downgrade AI
    expect(applySharedTopicTitle(session, 'om_b', '迟到的 CLI 标题', 'cli', '2026-12-30T10:04:00.000Z').changed).toBe(false);
    // Manual upgrades AI and freezes against later AI/CLI
    expect(applySharedTopicTitle(session, 'om_b', '手动改名标题', 'manual', '2026-12-30T10:05:00.000Z').changed).toBe(true);
    expect(applySharedTopicTitle(session, 'om_b', '迟到的 AI 标题', 'ai', '2026-12-30T10:06:00.000Z').changed).toBe(false);
    expect(session.sharedTopicTitles?.om_b?.title).toBe('手动改名标题');

    // Stale CLI entry from a previous native episode is ignored after /clear
    const staleCliSession = {
      scope: 'chat' as const,
      title: '首轮',
      cliSessionId: 'native-2',
      sharedTopicTitles: {
        om_c: { title: '旧原生会话 CLI 标题', source: 'cli' as const, nativeSessionId: 'native-1', updatedAt: '2026-12-30T10:00:00.000Z' },
      },
    };
    expect(resolveStreamingCardTitle(staleCliSession, '全新话题排查', 'Antigravity', {
      autoTitle: true,
      topicRootId: 'om_c',
    })).toBe('全新话题排查');

    // Bounded pruning keeps the newest SHARED_TOPIC_TITLES_MAX entries
    const huge: Record<string, { title: string; source: 'request'; updatedAt: string }> = {};
    for (let i = 0; i < SHARED_TOPIC_TITLES_MAX + 5; i++) {
      const ts = new Date(Date.UTC(2026, 11, 30, 10, 0, i)).toISOString();
      huge[`om_${i}`] = { title: `主题 ${i}`, source: 'request', updatedAt: ts };
    }
    const pruned = pruneSharedTopicTitles(huge);
    expect(Object.keys(pruned)).toHaveLength(SHARED_TOPIC_TITLES_MAX);
    expect(pruned.om_0).toBeUndefined();
    expect(pruned[`om_${SHARED_TOPIC_TITLES_MAX + 4}`]).toBeDefined();
  });

  it('gates async shared-topic AI summarization on substantive new requests only', () => {
    const session = {
      scope: 'chat' as const,
      cliSessionId: 'native-1',
      sharedTopicTitles: {
        om_done_ai: { title: '已完成 AI 标题', source: 'ai' as const, updatedAt: '2026-12-30T10:00:00.000Z' },
        om_done_manual: { title: '手动标题', source: 'manual' as const, updatedAt: '2026-12-30T10:00:00.000Z' },
      },
    };
    expect(shouldScheduleSharedTopicAiTitle(session, 'om_done_ai', '帮我重构任务队列').eligible).toBe(false);
    expect(shouldScheduleSharedTopicAiTitle(session, 'om_done_manual', '帮我重构任务队列').eligible).toBe(false);
    expect(shouldScheduleSharedTopicAiTitle(session, 'om_new', '继续').eligible).toBe(false);
    expect(shouldScheduleSharedTopicAiTitle(session, 'om_new', '/compact').eligible).toBe(false);
    expect(shouldScheduleSharedTopicAiTitle({ scope: 'thread' }, 'om_new', '帮我重构任务队列').eligible).toBe(false);
    expect(shouldScheduleSharedTopicAiTitle(session, 'om_new', '@静香 帮我重构任务队列', [{ name: '静香' }])).toEqual({
      eligible: true,
      userText: '帮我重构任务队列',
    });
  });

  it('keeps p2p chat sessions on the legacy single-title path even with an om_ root', () => {
    const dmSession = {
      scope: 'chat' as const,
      chatType: 'p2p' as const,
      rootMessageId: 'om_dm_root',
      title: '会话级手动标题',
      titleSource: 'user' as const,
      ...CURRENT_NATIVE,
      replyTargets: { om_turn: { rootMessageId: 'om_dm_root', updatedAt: '2026-12-30T10:00:00.000Z' } },
      currentReplyTarget: { rootMessageId: 'om_dm_root', turnId: 'om_turn', updatedAt: '2026-12-30T10:00:00.000Z' },
      sharedTopicTitles: {
        om_dm_root: { title: '私聊话题标题', source: 'manual' as const, updatedAt: '2026-12-30T10:00:00.000Z' },
      },
    };
    expect(resolveSharedTopicRootId(dmSession, 'om_turn')).toBeUndefined();
    expect(resolveStreamingCardTitle(dmSession, '看下这个报错', 'Claude Code', {
      autoTitle: true,
      topicRootId: 'om_dm_root',
    })).toBe('会话级手动标题');
  });

  it('protects manual titles from LRU eviction when the topic map is bounded', () => {
    const map: Record<string, { title: string; source: 'request' | 'manual'; updatedAt: string }> = {};
    for (let i = 0; i < SHARED_TOPIC_TITLES_MAX + 6; i++) {
      map[`om_${i}`] = {
        title: `请求主题 ${i}`,
        source: 'request',
        updatedAt: new Date(Date.UTC(2026, 11, 30, 10, 0, i)).toISOString(),
      };
    }
    map.om_manual_old = { title: '老话题手动名', source: 'manual', updatedAt: '2026-12-30T09:00:00.000Z' };
    const pruned = pruneSharedTopicTitles(map);
    expect(Object.keys(pruned)).toHaveLength(SHARED_TOPIC_TITLES_MAX);
    expect(pruned.om_manual_old?.title).toBe('老话题手动名');
    // The newest routine entries survive; the oldest routine one is evicted first.
    expect(pruned.om_0).toBeUndefined();
    expect(pruned[`om_${SHARED_TOPIC_TITLES_MAX + 5}`]).toBeDefined();
  });
});
