import { describe, expect, it } from 'vitest';
import type { Session } from '../src/types.js';
import {
  withDeferredTopicBinding, buildScheduleRunSessionIndex, chatRootIsBoundTopic, collectScheduleRunSessions,
  projectScheduleRunSessions, refreshScheduleRunSession, safeCollectScheduleRunSessions,
  scheduleRunKey, scheduleRunSessionLocation,
} from '../src/services/schedule-run-sessions.js';

const binding = { taskId: 'clock', runId: 'run-1', turnId: 'schedule:clock:turn-1' };
function session(patch: Partial<Session> = {}): Session {
  return {
    sessionId: 'session-1', larkAppId: 'cli_one', chatId: 'oc_one', scope: 'thread',
    rootMessageId: 'om_one', larkThreadId: 'omt_one', scheduledRun: binding,
    ...patch,
  } as Session;
}

describe('schedule execution session locations', () => {
  it('uses the exact task, occurrence and owning bot across fresh, reused and closed sessions', () => {
    const reused = session({ sessionId: 'reused', status: 'closed',
      scheduledRun: { ...binding, runId: 'newer' }, scheduledRuns: { [binding.turnId]: binding } });
    expect(collectScheduleRunSessions('clock', 'run-1', 'cli_one', [
      session(), reused,
      session({ sessionId: 'other-run', scheduledRun: { ...binding, runId: 'run-2' } }),
      session({ sessionId: 'other-task', scheduledRun: { ...binding, taskId: 'other' } }),
      session({ sessionId: 'other-bot', larkAppId: 'cli_two' }),
      session({ sessionId: 'unrelated', scheduledRun: undefined }),
    ]).map(row => row.sessionId)).toEqual(['session-1', 'reused']);
  });

  it('keeps all target sessions and prefers a live snapshot over the persisted copy', () => {
    const rows = collectScheduleRunSessions('clock', 'run-1', 'cli_one', [
      session({ larkThreadId: undefined }),
      session({ sessionId: 'second', chatId: 'oc_two', scope: 'chat' }),
      session(),
    ]);
    expect(rows).toHaveLength(2);
    expect(rows[0].larkThreadId).toBe('omt_one');
    expect(rows[1]).toMatchObject({ sessionId: 'second', chatId: 'oc_two', scope: 'chat' });
    expect(rows[0]).not.toHaveProperty('scheduledRun');
  });

  it('finishes a silent topic after materialization and never redirects an old real root', () => {
    const recorded = { sessionId: 'session-1', chatId: 'oc_one', scope: 'thread' as const,
      rootMessageId: 'schedule:clock:virtual' };
    const refreshed = refreshScheduleRunSession(recorded, session(), 'cli_one');
    expect(refreshed).toMatchObject({ rootMessageId: 'om_one', larkThreadId: 'omt_one' });
    expect(recorded.rootMessageId).toBe('schedule:clock:virtual');
    expect(refreshScheduleRunSession(refreshed, session({ rootMessageId: 'om_changed', larkThreadId: 'omt_changed' }), 'cli_one'))
      .toEqual(refreshed);
  });

  it('labels a materialized silent new-topic as a topic without a wrong chat link when omt is unresolved', () => {
    // Real deferred `new-topic` shape: scope stays 'chat'; reconcile/restore records
    // the om_ root in replyThreadAliases but the binding never persisted an omt_.
    const recorded = { sessionId: 'session-1', chatId: 'oc_one', scope: 'chat' as const,
      rootMessageId: 'schedule:clock:virtual' };
    const current = session({
      scope: 'chat', rootMessageId: 'om_materialized', larkThreadId: undefined,
      deferredScheduleRun: { taskId: 'clock', turnId: 'schedule:clock:turn-1', routingAnchor: 'schedule:clock:virtual', createdAt: '2026-12-20T00:00:00Z' },
      replyThreadAliases: { om_materialized: { createdAt: '2026-12-20T00:00:00Z', lastUsedAt: '2026-12-20T00:01:00Z' } },
    });
    const refreshed = refreshScheduleRunSession(recorded, current, 'cli_one');
    expect(refreshed.scope).toBe('chat');
    expect(refreshed.larkThreadId).toBeUndefined();
    expect(refreshed.topicBound).toBe(true);
    // No omt_ → topic label with no href; it must NOT fall back to a chat link.
    expect(scheduleRunSessionLocation(refreshed)).toEqual({ kind: 'thread' });
  });

  it('emits a topic deep link only when a validated omt exists for the bound root', () => {
    const boundWithThread = scheduleRunSessionLocation({
      sessionId: 's', chatId: 'oc_one', scope: 'chat', topicBound: true, larkThreadId: 'omt_topic',
    });
    expect(boundWithThread.kind).toBe('thread');
    expect(new URL(boundWithThread.href!).searchParams.get('open_thread_id')).toBe('omt_topic');
  });

  it('keeps the chat-scope invariant: ignores a stray larkThreadId without exact-root topic evidence', () => {
    // Mirrors dashboard-resource-row: chat-scope rows must not expose a topic id.
    const plain = scheduleRunSessionLocation({
      sessionId: 's_chat', chatId: 'oc_chat', scope: 'chat', larkThreadId: 'omt_should_be_ignored',
    });
    expect(plain.kind).toBe('chat');
    expect(new URL(plain.href!).searchParams.get('openChatId')).toBe('oc_chat');
  });

  it('links only the exact deferred topic without changing the chat route', () => {
    const row = { sessionId: 's1', chatId: 'oc_one', rootMessageId: 'om_root', scope: 'chat' as const };
    const sidecar = {
      ...row, larkAppId: 'cli_one', threadId: 'omt_daily', turnId: 'turn',
      routingAnchor: 'anchor', createdAt: '2026-01-01T00:00:00Z',
    };
    const linked = withDeferredTopicBinding(row, sidecar, 'cli_one');
    expect(linked.scope).toBe('chat');
    const url = new URL(scheduleRunSessionLocation(linked).href!);
    expect(url.searchParams.get('open_thread_id')).toBe('omt_daily');
    expect(url.searchParams.get('open_chat_id')).toBe('oc_one');
    for (const mismatch of [{ chatId: 'oc_other' }, { sessionId: 's2' }, { rootMessageId: 'om_other' }, { larkAppId: 'cli_other' }]) {
      expect(withDeferredTopicBinding(row, { ...sidecar, ...mismatch }, 'cli_one')).toEqual(row);
    }
    for (const threadId of [undefined, 'om_root', 'omt_bad&extra=1']) {
      const legacy = withDeferredTopicBinding(row, { ...sidecar, threadId }, 'cli_one');
      expect(legacy.larkThreadId).toBeUndefined();
      expect(scheduleRunSessionLocation(legacy)).toEqual({ kind: 'thread' });
    }
    expect(row).not.toHaveProperty('topicBound');
  });

  it('freezes topic-bound evidence at collection from a deferred run plus exact-root alias', () => {
    const bound = session({
      scope: 'chat', rootMessageId: 'om_topic_root', larkThreadId: undefined,
      deferredScheduleRun: { taskId: 'clock', turnId: 't1', routingAnchor: 'schedule-task:clock', createdAt: 'c' },
      replyThreadAliases: { om_topic_root: { createdAt: 'c', lastUsedAt: 'u' } },
    });
    const rows = collectScheduleRunSessions('clock', 'run-1', 'cli_one', [bound]);
    expect(rows[0]).toMatchObject({ scope: 'chat', rootMessageId: 'om_topic_root', topicBound: true });
    expect(scheduleRunSessionLocation(rows[0]!)).toEqual({ kind: 'thread' });
  });

  it('does not mark a plain chat session topic-bound from a foldedRootId alias alone', () => {
    // Kimi counterexample: beginReplyTargetTurn plain mode writes a foldedRootId
    // alias while the reply stays top-level and there is no deferred run.
    const plainFlat = session({
      scope: 'chat', rootMessageId: 'om_flat', larkThreadId: undefined,
      deferredScheduleRun: undefined,
      replyThreadAliases: { om_flat: { createdAt: 'c', lastUsedAt: 'u' } },
    });
    const rows = collectScheduleRunSessions('clock', 'run-1', 'cli_one', [plainFlat]);
    expect(rows[0]?.topicBound).toBeUndefined();
    const location = scheduleRunSessionLocation(rows[0]!);
    expect(location.kind).toBe('chat');
    expect(new URL(location.href!).searchParams.get('openChatId')).toBe('oc_one');
    // The refresh predicate must agree with the collector.
    expect(chatRootIsBoundTopic(plainFlat, 'om_flat')).toBe(false);
  });

  it('refuses another session, bot or chat when refreshing a recorded location', () => {
    const recorded = { sessionId: 'session-1', chatId: 'oc_one', scope: 'thread' as const };
    for (const current of [undefined, session({ sessionId: 'other' }),
      session({ larkAppId: 'cli_two' }), session({ chatId: 'oc_two' })]) {
      expect(refreshScheduleRunSession(recorded, current, 'cli_one')).toEqual(recorded);
    }
  });

  it('accepts legacy own-store rows missing larkAppId but rejects an explicit foreign app', () => {
    const legacy = session({ larkAppId: undefined });
    expect(collectScheduleRunSessions('clock', 'run-1', 'cli_one', [legacy]).map(row => row.sessionId))
      .toEqual(['session-1']);
    // A legacy row with no app id still completes a late materialization.
    const recorded = { sessionId: 'session-1', chatId: 'oc_one', scope: 'chat' as const,
      rootMessageId: 'schedule:clock:virtual' };
    const refreshed = refreshScheduleRunSession(recorded, session({ larkAppId: undefined }), 'cli_one');
    expect(refreshed.rootMessageId).toBe('om_one');
    // An explicit foreign app remains rejected at both collect and refresh.
    expect(collectScheduleRunSessions('clock', 'run-1', 'cli_one', [session({ larkAppId: 'cli_two' })]))
      .toEqual([]);
    expect(refreshScheduleRunSession(recorded, session({ larkAppId: 'cli_two' }), 'cli_one')).toEqual(recorded);
  });

  it('never throws when the session source fails and normalizes a throwing thunk to empty', () => {
    expect(safeCollectScheduleRunSessions('clock', 'run-1', 'cli_one', () => {
      throw new Error('sqlite busy');
    })).toEqual([]);
    expect(safeCollectScheduleRunSessions('clock', 'run-1', 'cli_one', () => [session()]))
      .toHaveLength(1);
  });

  it('builds one run index that matches collect for many logs and dedupes repeated bindings', () => {
    const sessions = [
      session(),
      session({ sessionId: 'second', chatId: 'oc_two', scope: 'chat',
        scheduledRuns: undefined, scheduledRun: { ...binding, runId: 'run-9' } }),
    ];
    const index = buildScheduleRunSessionIndex(sessions, 'cli_one');
    expect(index.get(scheduleRunKey('clock', 'run-1'))?.map(row => row.sessionId)).toEqual(['session-1']);
    expect(collectScheduleRunSessions('clock', 'run-1', 'cli_one', sessions))
      .toEqual(index.get(scheduleRunKey('clock', 'run-1')));
    expect(index.has(scheduleRunKey('clock', 'run-9'))).toBe(true);
    // The same run bound through both scheduledRun and scheduledRuns is one row.
    const repeated = session();
    const repeatedIndex = buildScheduleRunSessionIndex([repeated], 'cli_one');
    expect(repeatedIndex.get(scheduleRunKey('clock', 'run-1'))).toHaveLength(1);
  });

  it('opens the exact native topic and respects Feishu and Lark domains', () => {
    const recorded = collectScheduleRunSessions('clock', 'run-1', 'cli_one', [session()])[0];
    const feishu = new URL(scheduleRunSessionLocation(recorded).href!);
    const lark = new URL(scheduleRunSessionLocation({ ...recorded, brand: 'lark' }).href!);
    expect(feishu.hostname).toBe('applink.feishu.cn');
    expect(lark.hostname).toBe('applink.larksuite.com');
    expect(lark.searchParams.get('open_thread_id')).toBe('omt_one');
    expect(lark.searchParams.get('open_chat_id')).toBe('oc_one');
    expect(scheduleRunSessionLocation({ ...recorded, larkThreadId: 'om_root' })).toEqual({ kind: 'thread' });
    // A chat-scope row without a native topic id opens the chat; with a valid
    // omt_ the topic anchor is decisive (covered by the new-topic lifecycle test).
    const chat = scheduleRunSessionLocation({ ...recorded, scope: 'chat', larkThreadId: undefined });
    expect(chat.kind).toBe('chat');
    expect(new URL(chat.href!).searchParams.get('openChatId')).toBe('oc_one');
  });

  it('keeps private and virtual execution sessions separate from IM recipients', () => {
    const row = collectScheduleRunSessions('clock', 'run-1', 'cli_one', [
      session({ chatId: 'schedule-private', rootMessageId: 'schedule-private:clock', scope: 'chat' }),
    ])[0];
    expect(row.sessionId).toBe('session-1');
    expect(scheduleRunSessionLocation(row)).toEqual({ kind: 'background' });
  });

  it('projects location fields without hiding valid rows behind malformed optional metadata', () => {
    expect(projectScheduleRunSessions([
      null,
      { sessionId: 123 },
      // Each identity/location guard must reject a bad field even when the rest is valid.
      { sessionId: 7, chatId: 'oc_x', scope: 'chat' },
      { sessionId: 's-bad-chat', chatId: 9, scope: 'chat' },
      { sessionId: 's-bad-scope', chatId: 'oc_y', scope: 'weird' },
      { sessionId: 's1', chatId: 'oc_one', scope: 'chat', href: 'javascript:alert(1)', prompt: 'secret', },
    ])).toEqual([{ sessionId: 's1', chatId: 'oc_one', scope: 'chat' }]);
    expect(projectScheduleRunSessions(undefined)).toBeUndefined();
  });
});
