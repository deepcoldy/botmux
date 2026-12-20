import type { Session } from '../types.js';
import type { ScheduleRunSession } from './schedule-run-log-store.js';
import { chatAppLink, threadAppLink } from '../im/lark/lark-hosts.js';
import { isNativeTopicId } from '../core/native-topic-id.js';

export function projectScheduleRunSessions(value: unknown): ScheduleRunSession[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const sessions: ScheduleRunSession[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as Record<string, unknown>;
    if (typeof raw.sessionId !== 'string' || !raw.sessionId
      || typeof raw.chatId !== 'string' || !raw.chatId
      || (raw.scope !== 'thread' && raw.scope !== 'chat')) continue;
    sessions.push({
      sessionId: raw.sessionId, chatId: raw.chatId, scope: raw.scope,
      ...(typeof raw.rootMessageId === 'string' ? { rootMessageId: raw.rootMessageId } : {}),
      ...(typeof raw.larkThreadId === 'string' ? { larkThreadId: raw.larkThreadId } : {}),
      ...(raw.brand === 'feishu' || raw.brand === 'lark' ? { brand: raw.brand } : {}),
    });
  }
  return sessions.length ? sessions : undefined;
}

/** A topic link needs an omt_ id; virtual execution chats have no IM destination. */
export function scheduleRunSessionLocation(session: ScheduleRunSession): {
  kind: 'thread' | 'chat' | 'background'; href?: string;
} {
  if (!/^oc_[A-Za-z0-9_-]+$/.test(session.chatId)) return { kind: 'background' };
  if (session.scope === 'thread') return {
    kind: 'thread',
    ...(isNativeTopicId(session.larkThreadId)
      ? { href: threadAppLink(session.chatId, session.larkThreadId, session.brand) } : {}),
  };
  return { kind: 'chat', href: chatAppLink(session.chatId, session.brand) };
}

/** Join only host-recorded exact occurrences; never guess from a task's current routing. */
export function collectScheduleRunSessions(
  taskId: string, runId: string, appId: string, sessions: Iterable<Session>,
): ScheduleRunSession[] {
  const found = new Map<string, ScheduleRunSession>();
  for (const session of sessions) {
    if (session.larkAppId !== appId) continue;
    const runs = [...Object.values(session.scheduledRuns ?? {}), session.scheduledRun];
    if (!runs.some(run => run?.taskId === taskId && run.runId === runId)) continue;
    found.set(session.sessionId, {
      sessionId: session.sessionId, chatId: session.chatId,
      scope: session.scope ?? 'thread',
      ...(session.rootMessageId ? { rootMessageId: session.rootMessageId } : {}),
      ...(session.larkThreadId ? { larkThreadId: session.larkThreadId } : {}),
    });
  }
  return [...found.values()];
}

/** Complete a late-materialized silent topic, without moving an old real topic. */
export function refreshScheduleRunSession(
  recorded: ScheduleRunSession, current: Session | undefined, appId: string,
): ScheduleRunSession {
  if (!current || current.sessionId !== recorded.sessionId || current.larkAppId !== appId
    || current.chatId !== recorded.chatId) return recorded;
  const realRoot = /^om_[A-Za-z0-9_-]+$/;
  if (realRoot.test(recorded.rootMessageId ?? '') && recorded.rootMessageId !== current.rootMessageId) return recorded;
  return {
    ...recorded,
    ...(realRoot.test(current.rootMessageId) ? { scope: current.scope ?? 'thread', rootMessageId: current.rootMessageId } : {}),
    ...(!recorded.larkThreadId && current.larkThreadId ? { larkThreadId: current.larkThreadId } : {}),
  };
}
