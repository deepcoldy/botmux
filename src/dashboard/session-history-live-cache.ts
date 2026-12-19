import {
  buildStructuredHistoryMessage,
  normalizeCardData,
  type SessionHistorySessionRecord,
} from './session-history-structured.js';
import { getCardSnapshotEntry } from './session-history-card-cache.js';
import type { DaemonSessionHistoryCache } from './session-history-cache.js';
import type { SessionHistoryLiveObservation } from './session-history-live-bridge.js';
import { bumpSessionHistoryRevision } from './session-history-live-bridge.js';

interface LiveHistorySession extends SessionHistorySessionRecord {
  larkThreadId?: string;
  chatType?: 'group' | 'p2p';
}

interface PendingMessage {
  observation: Extract<SessionHistoryLiveObservation, { kind: 'message' }>;
  message: any;
  observedAt: number;
  bytes: number;
}

interface RecallTombstone {
  observedAt: number;
  recallTime?: number;
}

export interface SessionHistoryLiveWriterOptions {
  cache: DaemonSessionHistoryCache;
  listSessions: () => readonly LiveHistorySession[];
  now?: () => number;
}

const PENDING_TTL_MS = 5 * 60 * 1000;
const PENDING_MAX_MESSAGES = 64;
const PENDING_MAX_TOTAL_BYTES = 4 * 1024 * 1024;
const PENDING_MAX_MESSAGE_BYTES = 64 * 1024;
const RECALL_TOMBSTONE_MAX_MESSAGES = 256;

function textValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** Normalize WS receive/update and REST/outbound shapes to im/v1 message JSON. */
export function historyApiMessageFromLiveEvent(raw: any): any | undefined {
  const event = raw?.message && raw?.sender ? raw : undefined;
  const message = event?.message ?? raw;
  const messageId = textValue(message?.message_id);
  if (!messageId) return undefined;
  const eventSender = event?.sender;
  const senderId = message?.sender?.id
    ?? eventSender?.sender_id?.open_id
    ?? eventSender?.sender_id?.app_id
    ?? eventSender?.sender_id?.user_id;
  return {
    ...message,
    message_id: messageId,
    msg_type: message?.msg_type ?? message?.message_type ?? 'text',
    body: { content: message?.body?.content ?? message?.content ?? '' },
    sender: {
      ...(message?.sender ?? {}),
      id: senderId ?? '',
      sender_type: message?.sender?.sender_type ?? eventSender?.sender_type ?? 'unknown',
      ...(textValue(message?.sender?.sender_name ?? eventSender?.sender_name)
        ? { sender_name: textValue(message?.sender?.sender_name ?? eventSender?.sender_name) }
        : {}),
    },
    ...(Array.isArray(message?.mentions ?? event?.mentions)
      ? { mentions: message?.mentions ?? event?.mentions }
      : {}),
  };
}

function messageRootId(message: any, observation: { rootMessageId?: string }): string | undefined {
  return textValue(message?.root_id) ?? observation.rootMessageId;
}

function sameApp(session: LiveHistorySession, appId: string | undefined): boolean {
  return Boolean(appId && (!session.larkAppId || session.larkAppId === appId));
}

function messageBelongsToSession(
  session: LiveHistorySession,
  message: any,
  observation: { chatId?: string; rootMessageId?: string; sessionId?: string },
): boolean {
  const chatId = textValue(message?.chat_id) ?? observation.chatId;
  if (chatId && session.chatId !== chatId) return false;
  if (!chatId && observation.sessionId !== session.sessionId) return false;
  if (observation.sessionId && session.sessionId !== observation.sessionId) return false;
  const rootId = textValue(message?.root_id)
    ?? (session.scope !== 'chat' ? observation.rootMessageId : undefined);
  const threadId = textValue(message?.thread_id);
  if (session.scope !== 'chat') {
    return Boolean(
      (rootId && rootId === session.rootMessageId)
      || (threadId && session.larkThreadId === threadId)
      || (observation.sessionId === session.sessionId && !rootId && !threadId),
    );
  }
  if (!rootId) return true;
  // Chat-scope sessions keep top-level group traffic and the explicitly folded
  // p2p/topic seed. A different group topic must not leak into this snapshot.
  return rootId === session.rootMessageId || session.chatType === 'p2p';
}

/**
 * Maintains a latest-tail snapshot from messages already observed by the daemon.
 * No method calls Feishu; unresolved gaps remain subject to the normal SWR read.
 */
export class SessionHistoryLiveWriter {
  private readonly cache: DaemonSessionHistoryCache;
  private readonly listSessions: () => readonly LiveHistorySession[];
  private readonly now: () => number;
  private pending: PendingMessage[] = [];
  private readonly recalls = new Map<string, RecallTombstone>();

  constructor(options: SessionHistoryLiveWriterOptions) {
    this.cache = options.cache;
    this.listSessions = options.listSessions;
    this.now = options.now ?? (() => Date.now());
  }

  async observe(observation: SessionHistoryLiveObservation): Promise<void> {
    if (observation.kind === 'message') {
      const message = historyApiMessageFromLiveEvent(observation.message);
      if (!message) return;
      const sessions = this.listSessions().filter(session => (
        sameApp(session, observation.larkAppId)
        && messageBelongsToSession(session, message, observation)
      ));
      if (sessions.length === 0) {
        if (observation.source === 'inbound') this.rememberPending(observation, message);
        return;
      }
      for (const session of sessions) {
        await this.flushPending(session);
        await this.append(session, observation, message);
      }
      return;
    }

    if (observation.kind === 'card') {
      // CardKit streaming can be frequent: only patch already-hot memory entries,
      // never fan out into disk reads or a remote detail request per frame.
      for (const session of this.listSessions()) {
        if (!sameApp(session, observation.larkAppId)) continue;
        if (observation.chatId && session.chatId !== observation.chatId) continue;
        const patched = this.cache.patchCachedMessage(session, observation.larkAppId ?? session.larkAppId ?? '', observation.messageId, current => {
          const card = normalizeCardData(observation.card, 'cache', current.content);
          if (!card) return current;
          return {
            ...current,
            card,
            parts: [{ type: 'card', card, fallbackText: current.content }],
            updated: true,
          };
        });
        if (patched) bumpSessionHistoryRevision(session.sessionId);
      }
      return;
    }

    const recallTime = Number(observation.recallTime);
    this.rememberRecall(observation, Number.isFinite(recallTime) && recallTime > 0 ? recallTime : undefined);
    for (const session of this.listSessions()) {
      if (!sameApp(session, observation.larkAppId)) continue;
      if (observation.chatId && session.chatId !== observation.chatId) continue;
      const appId = observation.larkAppId || session.larkAppId || '';
      const patched = await this.cache.patchMessage(session, appId, observation.messageId, current => ({
        ...current,
        deleted: true,
        parts: [{ type: 'system', text: '此消息已撤回' }],
        ...(Number.isFinite(recallTime) && recallTime > 0 ? { updateTime: recallTime } : {}),
      }));
      if (patched) bumpSessionHistoryRevision(session.sessionId);
    }
  }

  private async append(
    session: LiveHistorySession,
    observation: Extract<SessionHistoryLiveObservation, { kind: 'message' }>,
    message: any,
  ): Promise<void> {
    const snapshot = message.msg_type === 'interactive'
      ? getCardSnapshotEntry(message.message_id)
      : undefined;
    const structured = buildStructuredHistoryMessage(message, { cardSnapshot: snapshot });
    const recall = this.recallFor(observation.larkAppId, message.message_id);
    const projected = recall ? {
      ...structured,
      deleted: true as const,
      parts: [{ type: 'system' as const, text: '此消息已撤回' }],
      ...(recall.recallTime !== undefined ? { updateTime: recall.recallTime } : {}),
      ...(session.scope !== 'chat' && !structured.rootId ? { rootId: session.rootMessageId } : {}),
    } : structured;
    const deferredCardIds = message.msg_type === 'interactive' && !projected.deleted
      && (!projected.card || (!snapshot && projected.card.schema === 'simplified'))
      ? [message.message_id]
      : [];
    bumpSessionHistoryRevision(session.sessionId);
    await this.cache.mergeMessages(session, observation.larkAppId, {
      ownerOpenId: session.ownerOpenId,
      deferredCardIds,
      messages: [projected],
    });
  }

  private rememberPending(
    observation: Extract<SessionHistoryLiveObservation, { kind: 'message' }>,
    message: any,
  ): void {
    let bytes = 0;
    try {
      bytes = Buffer.byteLength(JSON.stringify(message), 'utf8');
    } catch {
      return;
    }
    if (bytes > PENDING_MAX_MESSAGE_BYTES) return;
    const rootId = messageRootId(message, observation) ?? message.message_id;
    const normalizedObservation = { ...observation, rootMessageId: rootId };
    this.pending = this.pending.filter(item => (
      item.observation.larkAppId !== observation.larkAppId
      || item.message.message_id !== message.message_id
    ));
    this.pending.push({ observation: normalizedObservation, message, observedAt: this.now(), bytes });
    this.trimPending();
  }

  private rememberRecall(
    observation: Extract<SessionHistoryLiveObservation, { kind: 'recall' }>,
    recallTime?: number,
  ): void {
    this.trimRecalls();
    const key = `${observation.larkAppId}:${observation.messageId}`;
    this.recalls.delete(key);
    this.recalls.set(key, { observedAt: this.now(), ...(recallTime !== undefined ? { recallTime } : {}) });
    while (this.recalls.size > RECALL_TOMBSTONE_MAX_MESSAGES) {
      const oldest = this.recalls.keys().next().value;
      if (oldest === undefined) break;
      this.recalls.delete(oldest);
    }
  }

  private recallFor(larkAppId: string, messageId: string): RecallTombstone | undefined {
    const key = `${larkAppId}:${messageId}`;
    const recall = this.recalls.get(key);
    if (!recall) return undefined;
    if (this.now() - recall.observedAt > PENDING_TTL_MS) {
      this.recalls.delete(key);
      return undefined;
    }
    return recall;
  }

  private trimRecalls(): void {
    const cutoff = this.now() - PENDING_TTL_MS;
    for (const [key, recall] of this.recalls) {
      if (recall.observedAt < cutoff) this.recalls.delete(key);
    }
  }

  private trimPending(): void {
    this.trimRecalls();
    const cutoff = this.now() - PENDING_TTL_MS;
    this.pending = this.pending.filter(item => item.observedAt >= cutoff);
    let total = this.pending.reduce((sum, item) => sum + item.bytes, 0);
    while (this.pending.length > PENDING_MAX_MESSAGES || total > PENDING_MAX_TOTAL_BYTES) {
      const removed = this.pending.shift();
      if (!removed) break;
      total -= removed.bytes;
    }
  }

  private async flushPending(session: LiveHistorySession): Promise<void> {
    this.trimPending();
    const matching = this.pending.filter(item => (
      item.observation.larkAppId === session.larkAppId
      && messageBelongsToSession(session, item.message, item.observation)
    ));
    if (matching.length === 0) return;
    this.pending = this.pending.filter(item => !matching.includes(item));
    matching.sort((a, b) => Number(a.message.create_time ?? 0) - Number(b.message.create_time ?? 0));
    for (const item of matching) {
      await this.append(session, item.observation, item.message);
    }
  }
}
