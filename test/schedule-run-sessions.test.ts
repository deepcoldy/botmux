import { describe, expect, it } from 'vitest';
import type { Session } from '../src/types.js';
import {
  collectScheduleRunSessions, projectScheduleRunSessions, refreshScheduleRunSession,
  scheduleRunSessionLocation,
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

  it('refuses another session, bot or chat when refreshing a recorded location', () => {
    const recorded = { sessionId: 'session-1', chatId: 'oc_one', scope: 'thread' as const };
    for (const current of [undefined, session({ sessionId: 'other' }),
      session({ larkAppId: 'cli_two' }), session({ chatId: 'oc_two' })]) {
      expect(refreshScheduleRunSession(recorded, current, 'cli_one')).toEqual(recorded);
    }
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
    const chat = scheduleRunSessionLocation({ ...recorded, scope: 'chat' });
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
