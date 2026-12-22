import type { DeferredTopicBinding } from '../core/deferred-topic-binding.js';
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
      ...(raw.topicBound === true ? { topicBound: true } : {}),
    });
  }
  return sessions.length ? sessions : undefined;
}

/**
 * Precise session/root evidence that a chat-scope session's root is a
 * materialized deferred topic. The internal routing `scope` intentionally stays
 * 'chat' for a silent `new-topic` run (only task-position runs are promoted to
 * 'thread'); `reconcileDeferredTopicBinding`/restore record the bound root in
 * `replyThreadAliases`.
 *
 * The deferred-run marker is required: `replyThreadAliases` alone is not
 * deferred-specific — an ordinary flat-chat session can write a `foldedRootId`
 * alias while its reply stays top-level (`beginReplyTargetTurn` plain mode).
 * Without `deferredScheduleRun` such an alias must not flip the log location to
 * a topic. This mirrors the discrimination in `findChatReplyAlias` plus the
 * deferred binding identity.
 */
export function chatRootIsBoundTopic(
  session: Pick<Session, 'scope' | 'rootMessageId' | 'replyThreadAliases' | 'deferredScheduleRun'> | undefined,
  rootMessageId?: string,
): boolean {
  if (!session || session.scope !== 'chat' || !rootMessageId || !session.deferredScheduleRun) return false;
  return !!session.replyThreadAliases?.[rootMessageId];
}

/** A topic link needs an omt_ id; virtual execution chats have no IM destination. */
export function scheduleRunSessionLocation(session: ScheduleRunSession): {
  kind: 'thread' | 'chat' | 'background'; href?: string;
} {
  if (!/^oc_[A-Za-z0-9_-]+$/.test(session.chatId)) return { kind: 'background' };
  const nativeThread = isNativeTopicId(session.larkThreadId)
    ? session.larkThreadId
    : undefined;
  // Thread-scope sessions are topics by definition. A chat-scope session is only
  // treated as a topic when precise session/root deferred-topic evidence says so
  // (`topicBound`); a stray larkThreadId on a plain chat-scope row is ignored,
  // matching dashboard-rows' pinned invariant.
  const isTopic = session.scope === 'thread' || session.topicBound === true;
  if (isTopic) {
    // Older bindings have only the om_ root. Keep the label without a link.
    return {
      kind: 'thread',
      ...(nativeThread ? { href: threadAppLink(session.chatId, nativeThread, session.brand) } : {}),
    };
  }
  return { kind: 'chat', href: chatAppLink(session.chatId, session.brand) };
}

/**
 * Session stores are per bot app (`session-stores/<appId>/sessions.db`), so every
 * row handed to a collector belongs to the requesting app's boundary. Rows
 * written before `larkAppId` was persisted may omit it; treat those as own rows.
 * Only an explicit *different* app id excludes a row (e.g. an aggregated snapshot).
 */
function isOwnAppSession(sessionAppId: string | undefined, appId: string): boolean {
  return !sessionAppId || sessionAppId === appId;
}

function toScheduleRunSession(session: Session): ScheduleRunSession {
  const rootMessageId = session.rootMessageId || undefined;
  return {
    sessionId: session.sessionId, chatId: session.chatId,
    scope: session.scope ?? 'thread',
    ...(rootMessageId ? { rootMessageId } : {}),
    ...(session.larkThreadId ? { larkThreadId: session.larkThreadId } : {}),
    ...(chatRootIsBoundTopic(session, rootMessageId) ? { topicBound: true } : {}),
  };
}

function sessionRunKeys(session: Session): Set<string> {
  const keys = new Set<string>();
  const runs = [...Object.values(session.scheduledRuns ?? {}), session.scheduledRun];
  for (const run of runs) {
    if (run?.taskId && run.runId) keys.add(scheduleRunKey(run.taskId, run.runId));
  }
  return keys;
}

export function scheduleRunKey(taskId: string, runId: string): string {
  // NUL cannot occur in task/run ids; keeps the composite key collision-free.
  return `${taskId}\u0000${runId}`;
}

/**
 * Index every session's exact (taskId, runId) bindings once so a page of legacy
 * logs does not rescan all sessions per row. Each key maps to the distinct
 * location rows that host-record that exact occurrence.
 */
export function buildScheduleRunSessionIndex(
  sessions: Iterable<Session>, appId: string,
): Map<string, ScheduleRunSession[]> {
  const index = new Map<string, Map<string, ScheduleRunSession>>();
  for (const session of sessions) {
    if (!isOwnAppSession(session.larkAppId, appId)) continue;
    const keys = sessionRunKeys(session);
    if (keys.size === 0) continue;
    const location = toScheduleRunSession(session);
    for (const key of keys) {
      let bucket = index.get(key);
      if (!bucket) {
        bucket = new Map<string, ScheduleRunSession>();
        index.set(key, bucket);
      }
      // Last occurrence wins: callers pass the persisted store first and the
      // fresher in-memory/active snapshot later, so a live row must replace a
      // stale copy missing late-materialized anchors.
      bucket.set(location.sessionId, location);
    }
  }
  return new Map([...index].map(([key, bucket]) => [key, [...bucket.values()]]));
}

/** Join only host-recorded exact occurrences; never guess from a task's current routing. */
export function collectScheduleRunSessions(
  taskId: string, runId: string, appId: string, sessions: Iterable<Session>,
): ScheduleRunSession[] {
  return buildScheduleRunSessionIndex(sessions, appId).get(scheduleRunKey(taskId, runId)) ?? [];
}

/**
 * Location metadata is auxiliary to the execution log. A throwing session
 * store (or a malformed row accessor) must degrade to "no locations" rather than
 * suppress the base log write or fail a logs query. Accepts either a materialized
 * iterable or a thunk so the store read itself is inside the guard.
 */
export function safeCollectScheduleRunSessions(
  taskId: string, runId: string, appId: string,
  sessions: Iterable<Session> | (() => Iterable<Session>),
): ScheduleRunSession[] {
  try {
    const resolved = typeof sessions === 'function' ? sessions() : sessions;
    return collectScheduleRunSessions(taskId, runId, appId, resolved);
  } catch {
    return [];
  }
}

/** Enrich the display row only. The deferred session keeps its chat route. */
export function withDeferredTopicBinding(
  row: ScheduleRunSession, binding: DeferredTopicBinding | undefined, appId: string,
): ScheduleRunSession {
  if (!binding || !row.rootMessageId || binding.rootMessageId !== row.rootMessageId
    || binding.sessionId !== row.sessionId || binding.chatId !== row.chatId
    || binding.larkAppId !== appId) return row;
  return {
    ...row,
    topicBound: true,
    ...(isNativeTopicId(binding.threadId) ? { larkThreadId: binding.threadId } : {}),
  };
}

/** Complete a late-materialized silent topic, without moving an old real topic. */
export function refreshScheduleRunSession(
  recorded: ScheduleRunSession, current: Session | undefined, appId: string,
): ScheduleRunSession {
  if (!current || current.sessionId !== recorded.sessionId
    || !isOwnAppSession(current.larkAppId, appId) || current.chatId !== recorded.chatId) return recorded;
  const realRoot = /^om_[A-Za-z0-9_-]+$/;
  if (realRoot.test(recorded.rootMessageId ?? '') && recorded.rootMessageId !== current.rootMessageId) return recorded;
  const nextRoot = realRoot.test(current.rootMessageId) ? current.rootMessageId : recorded.rootMessageId;
  const topicBound = recorded.topicBound === true || chatRootIsBoundTopic(current, nextRoot);
  return {
    ...recorded,
    ...(realRoot.test(current.rootMessageId) ? { scope: current.scope ?? 'thread', rootMessageId: current.rootMessageId } : {}),
    ...(!recorded.larkThreadId && current.larkThreadId ? { larkThreadId: current.larkThreadId } : {}),
    ...(topicBound ? { topicBound: true } : {}),
  };
}
