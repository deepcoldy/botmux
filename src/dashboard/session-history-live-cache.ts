import {
  buildStructuredHistoryMessage,
  normalizeCardData,
  type SessionHistorySessionRecord,
  type StructuredHistoryMessage,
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
  /**
   * Same protected-result boundary used by the remote Feishu read path. When
   * omitted (standalone clients / unit harnesses) no redaction is applied.
   * A throwing redactor fails closed: the observation is not cached raw.
   */
  redactMessage?: (raw: any, chatId?: string) => any;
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
  // Prefer the raw root_id; fall back to the explicit root the transport/caller
  // supplied (e.g. replyMessage when the provider omitted root_id). A root that
  // equals the message's own id is the synthetic seed root assigned while
  // buffering, not a transport root; chat scope must still treat that as top-level.
  const rawRoot = textValue(message?.root_id);
  const observationRoot = textValue(observation.rootMessageId);
  const messageIdForRoot = textValue(message?.message_id);
  const rootId = rawRoot
    ?? (observationRoot && observationRoot !== messageIdForRoot ? observationRoot : undefined);
  const threadId = textValue(message?.thread_id);
  const messageId = messageIdForRoot;
  if (session.scope !== 'chat') {
    return Boolean(
      // The thread root item may carry only its own message_id and no root_id
      // (e.g. an im.message.updated readback); the remote read path accepts the
      // root's own id for the same membership.
      (messageId && messageId === session.rootMessageId)
      || (rootId && rootId === session.rootMessageId)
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
  private readonly redactMessage?: (raw: any, chatId?: string) => any;
  private pending: PendingMessage[] = [];
  /**
   * Rootless inbound seeds that a chat-scope session already claimed. They are
   * retained only so a topic/thread session bound later can recover the seed
   * question; thread-scope flush consumes them, chat-scope does not.
   */
  private seedPending: PendingMessage[] = [];
  private readonly recalls = new Map<string, RecallTombstone>();

  constructor(options: SessionHistoryLiveWriterOptions) {
    this.cache = options.cache;
    this.listSessions = options.listSessions;
    this.now = options.now ?? (() => Date.now());
    this.redactMessage = options.redactMessage;
  }

  async observe(observation: SessionHistoryLiveObservation): Promise<void> {
    if (observation.kind === 'message') {
      const message = historyApiMessageFromLiveEvent(observation.message);
      if (!message) return;
      // A rootless inbound message can be the seed of a topic whose thread
      // session binds later. Keep a bounded seed copy even when a chat-scope
      // session already claimed it, so the future thread cache has the question.
      if (observation.source === 'inbound' && this.isPotentialThreadSeed(message)) {
        this.rememberSeedPending(observation, message);
      }
      const matched = this.listSessions().filter(session => (
        sameApp(session, observation.larkAppId)
        && messageBelongsToSession(session, message, observation)
      ));
      if (matched.length === 0) {
        if (observation.source === 'inbound') this.rememberPending(observation, message);
        return;
      }
      // Snapshot immutable bindings BEFORE any await: a mutable ds.session can
      // migrate chat/root while a cache write is in flight. Every write must
      // target the binding that matched this observation, never the migrated one.
      const bindings = matched.map(session => ({ ...session }));
      // Deliver shared pending/seed items to every matching view before the
      // current message, so multi-view groups do not lose the seed to whichever
      // session consumes the shared list first.
      await this.flushPendingToBindings(bindings);
      await this.flushSeedPendingToBindings(bindings);
      for (const binding of bindings) {
        await this.append(binding, observation, message);
      }
      return;
    }

    if (observation.kind === 'card') {
      // CardKit streaming can be frequent: only patch already-hot memory entries,
      // never fan out into disk reads or a remote detail request per frame.
      // Resolve the protection decision once per frame; indices() reads are
      // small and the outcome is identical across sessions sharing the chat.
      const redaction = this.redactCardFrame(
        observation.messageId, observation.chatId, observation.card,
      );
      let maskedProjection: StructuredHistoryMessage | undefined;
      if (redaction) {
        maskedProjection = redaction.raw
          ? buildStructuredHistoryMessage(redaction.raw)
          : undefined;
      }
      for (const session of this.listSessions()) {
        if (!sameApp(session, observation.larkAppId)) continue;
        if (observation.chatId && session.chatId !== observation.chatId) continue;
        const appId = observation.larkAppId ?? session.larkAppId ?? '';
        const patched = this.cache.patchCachedMessage(session, appId, observation.messageId, current => {
          if (redaction) {
            // A protected card frame must replace the existing raw card/content,
            // not keep the pre-protection projection. Fail closed when the
            // redactor threw (no raw projection available): drop the card only.
            if (maskedProjection) {
              if (redaction.fenceOnly) {
                // Temporary chat-wide fence: mask but stay clearable after abort.
                // Never downgrade an already-durable protection marker.
                const alreadyDurable = current.protectedRedacted === true;
                return {
                  ...current,
                  content: maskedProjection.content,
                  parts: maskedProjection.parts,
                  msgType: maskedProjection.msgType,
                  card: undefined,
                  protectionFence: alreadyDurable ? current.protectionFence : true,
                  protectedRedacted: alreadyDurable ? true : undefined,
                  senderName: current.senderName ?? maskedProjection.senderName,
                };
              }
              return {
                ...current,
                content: maskedProjection.content,
                parts: maskedProjection.parts,
                msgType: maskedProjection.msgType,
                card: undefined,
                protectedRedacted: true,
                protectionFence: undefined,
                senderName: current.senderName ?? maskedProjection.senderName,
              };
            }
            return { ...current, card: undefined, protectedRedacted: true };
          }
          if (current.protectedRedacted) return current;
          const card = normalizeCardData(observation.card, 'cache', current.content);
          if (!card) return current;
          return {
            ...current,
            card,
            parts: [{ type: 'card', card, fallbackText: current.content }],
            updated: true,
          };
        });
        // A protection-determined frame that missed hot memory must still fold a
        // raw row that was evicted to disk (and the unflushed snapshot); otherwise
        // a fresh cache read restores DISK_RAW_SECRET. collapseToProtected covers
        // memory/unflushed/disk and is a rare security-only disk path. A fence-only
        // frame folds to a transient fence projection so abort can restore the card.
        if (redaction && !patched) {
          await this.cache.collapseToProtected(session, appId, observation.messageId, {
            transientFence: redaction.fenceOnly === true,
          });
        } else if (redaction && patched) {
          // Hot patch only updated memory and scheduled the long-debounced disk
          // write. Flush the protected projection atomically before observe()
          // resolves so an immediate restart / second cache cannot recover the old
          // raw card from the on-disk entry. If the write cannot be made durable,
          // quarantine the stale raw file (cross-process fail-closed).
          await this.cache.flushProtectionOrQuarantine(session.sessionId);
        }
        // The revision invalidates the browser LRU even when the daemon snapshot
        // was cold and this frame patched nothing.
        bumpSessionHistoryRevision(session.sessionId);
      }
      return;
    }

    if (observation.kind === 'card-invalidate') {
      // The CardKit snapshot was dropped after a divergent mutation. Message ids
      // are globally unique; when app/chat metadata is present filter, otherwise
      // try every binding and let the cache no-op when the id is absent.
      // Snapshot the whole batch before any await so a session migrating during
      // the first invalidation cannot make a later binding miss its original A.
      const bindings = this.listSessions()
        .filter(live => !observation.larkAppId || sameApp(live, observation.larkAppId))
        .filter(live => !observation.chatId || live.chatId === observation.chatId)
        .map(live => ({ ...live }));
      for (const binding of bindings) {
        const appId = observation.larkAppId || binding.larkAppId || '';
        const patched = await this.cache.invalidateCard(binding, appId, observation.messageId);
        if (patched) bumpSessionHistoryRevision(binding.sessionId);
      }
      return;
    }

    const recallTime = Number(observation.recallTime);
    const finiteRecallTime = Number.isFinite(recallTime) && recallTime > 0 ? recallTime : undefined;
    this.rememberRecall(observation, finiteRecallTime);
    // Share the tombstone with the cache so a cold recall (message absent) still
    // suppresses a later stale storeRemote page that resurrects the message.
    this.cache.rememberRecall(observation.messageId, finiteRecallTime);
    // Snapshot bindings before awaits so a session migration cannot redirect a
    // recall patch to a different chat cache.
    const recallSessions = this.listSessions()
      .filter(session => sameApp(session, observation.larkAppId))
      .filter(session => !observation.chatId || session.chatId === observation.chatId)
      .map(session => ({ ...session }));
    for (const session of recallSessions) {
      const appId = observation.larkAppId || session.larkAppId || '';
      await this.cache.patchMessage(session, appId, observation.messageId, current => ({
        ...current,
        deleted: true,
        parts: [{ type: 'system', text: '此消息已撤回' }],
        ...(Number.isFinite(recallTime) && recallTime > 0 ? { updateTime: recallTime } : {}),
      }));
      // Even a cold/evicted daemon snapshot must invalidate the browser's own
      // LRU: its revision is independent of whether this patch landed.
      bumpSessionHistoryRevision(session.sessionId);
    }
  }

  /**
   * Probe whether a card frame is protected. Returns undefined when no redactor
   * is configured or the card is allowed; otherwise returns a masking descriptor
   * carrying the redacted raw projection (or fail-closed when the store throws).
   */
  private redactCardFrame(
    messageId: string,
    chatId: string | undefined,
    card: unknown,
  ): { raw?: any; fenceOnly?: boolean } | undefined {
    if (!this.redactMessage) return undefined;
    try {
      const probe = this.redactMessage({
        message_id: messageId,
        ...(chatId ? { chat_id: chatId } : {}),
        msg_type: 'interactive',
        body: { content: JSON.stringify(card ?? {}) },
      }, chatId);
      // The boundary returns the same interactive raw when allowed and a fresh
      // text placeholder when masked.
      if (probe && probe.msg_type === 'text') {
        return { raw: probe, fenceOnly: (probe as { __protectionFence?: boolean }).__protectionFence === true };
      }
      return undefined;
    } catch {
      // An unreadable protection index must fail closed: drop the card rather
      // than cache potentially secret content.
      return { raw: undefined };
    }
  }

  private async append(
    session: LiveHistorySession,
    observation: Extract<SessionHistoryLiveObservation, { kind: 'message' }>,
    message: any,
  ): Promise<void> {
    // Apply the same protected-result boundary as the remote read path before the
    // raw body becomes structured/cached. A redactor failure skips the write:
    // the authoritative Feishu read + SWR still recovers the message.
    let safeMessage = message;
    let protectedRedacted = false;
    let fenceOnly = false;
    if (this.redactMessage) {
      try {
        const redacted = this.redactMessage(message, message?.chat_id ?? observation.chatId);
        if (redacted && redacted !== message) {
          safeMessage = redacted;
          // A chat-wide pending-fence mask is transient: keep it out of the
          // durable sticky protection flag so a post-abort page can clear it.
          if ((redacted as { __protectionFence?: boolean })?.__protectionFence === true) {
            fenceOnly = true;
          } else {
            protectedRedacted = true;
          }
        }
      } catch {
        // Redactor unavailable: fail closed. An older RAW row for this id may
        // already be cached (cache-only would otherwise keep serving its secret),
        // so collapse whatever is present to the protected projection. If the id
        // is cold there is nothing raw to remove and this is a no-op.
        const messageId = typeof message?.message_id === 'string' ? message.message_id : undefined;
        if (messageId) {
          await this.cache.collapseToProtected(session, observation.larkAppId, messageId);
        }
        return;
      }
    }
    const snapshot = safeMessage.msg_type === 'interactive'
      ? getCardSnapshotEntry(safeMessage.message_id)
      : undefined;
    const structured = buildStructuredHistoryMessage(safeMessage, { cardSnapshot: snapshot });
    const recall = this.recallFor(observation.larkAppId, safeMessage.message_id);
    const projectedBase = recall ? {
      ...structured,
      deleted: true as const,
      parts: [{ type: 'system' as const, text: '此消息已撤回' }],
      ...(recall.recallTime !== undefined ? { updateTime: recall.recallTime } : {}),
      ...(session.scope !== 'chat' && !structured.rootId ? { rootId: session.rootMessageId } : {}),
    } : structured;
    const projected = protectedRedacted
      ? { ...projectedBase, protectedRedacted: true as const }
      : fenceOnly
        ? { ...projectedBase, protectionFence: true as const }
        : projectedBase;
    // Defer whenever the final projection is missing or simplified. A stale
    // snapshot object may exist but was not used (newer update_time), so its
    // presence must not suppress hydration.
    const cardNeedsHydration = !projected.card || projected.card.schema === 'simplified';
    const deferredCardIds = safeMessage.msg_type === 'interactive' && !projected.deleted && cardNeedsHydration
      ? [safeMessage.message_id]
      : [];
    bumpSessionHistoryRevision(session.sessionId);
    await this.cache.mergeMessages(session, observation.larkAppId, {
      ownerOpenId: session.ownerOpenId,
      deferredCardIds,
      messages: [projected],
    });
    // A protection-marked live projection must be durable before observe()
    // resolves: mergeMessages only schedules a debounced disk write, so an
    // immediate restart could otherwise restore the prior raw row. On durable
    // write failure quarantine the stale disk entry (cross-process fail-closed).
    if (protectedRedacted || fenceOnly) {
      await this.cache.flushProtectionOrQuarantine(session.sessionId);
    }
  }

  private isPotentialThreadSeed(message: any): boolean {
    return !textValue(message?.root_id) && !textValue(message?.thread_id);
  }

  private rememberPending(
    observation: Extract<SessionHistoryLiveObservation, { kind: 'message' }>,
    message: any,
  ): void {
    this.storePending(this.pending, observation, message, () => { this.trimPending(); });
  }

  private rememberSeedPending(
    observation: Extract<SessionHistoryLiveObservation, { kind: 'message' }>,
    message: any,
  ): void {
    this.storePending(this.seedPending, observation, message, () => { this.trimSeedPending(); });
  }

  private storePending(
    list: PendingMessage[],
    observation: Extract<SessionHistoryLiveObservation, { kind: 'message' }>,
    message: any,
    trim: () => void,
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
    const index = list.findIndex(item => (
      item.observation.larkAppId === observation.larkAppId
      && item.message.message_id === message.message_id
    ));
    if (index >= 0) list.splice(index, 1);
    list.push({ observation: normalizedObservation, message, observedAt: this.now(), bytes });
    trim();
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

  private trimList(list: PendingMessage[]): void {
    const cutoff = this.now() - PENDING_TTL_MS;
    const fresh = list.filter(item => item.observedAt >= cutoff);
    let total = fresh.reduce((sum, item) => sum + item.bytes, 0);
    while (fresh.length > PENDING_MAX_MESSAGES || total > PENDING_MAX_TOTAL_BYTES) {
      const removed = fresh.shift();
      if (!removed) break;
      total -= removed.bytes;
    }
    list.length = 0;
    list.push(...fresh);
  }

  private trimPending(): void {
    this.trimRecalls();
    this.trimList(this.pending);
  }

  private trimSeedPending(): void {
    this.trimList(this.seedPending);
  }

  private itemMatchesBinding(item: PendingMessage, binding: LiveHistorySession): boolean {
    // Use the same compatibility semantics as the live session filter: legacy
    // sessions may lack larkAppId and still accept observations for the app.
    return sameApp(binding, item.observation.larkAppId)
      && messageBelongsToSession(binding, item.message, item.observation);
  }

  private async flushPendingToBindings(bindings: readonly LiveHistorySession[]): Promise<void> {
    this.trimPending();
    if (this.pending.length === 0 || bindings.length === 0) return;
    const items = [...this.pending].sort((a, b) => Number(a.message.create_time ?? 0) - Number(b.message.create_time ?? 0));
    const delivered = new Set<PendingMessage>();
    for (const item of items) {
      const targets = bindings.filter(binding => this.itemMatchesBinding(item, binding));
      if (targets.length === 0) continue;
      // Fan out to every matching view before removing the shared item, so the
      // first session cannot destructively steal a seed another view needs.
      for (const binding of targets) {
        await this.append(binding, item.observation, item.message);
      }
      delivered.add(item);
    }
    if (delivered.size > 0) {
      this.pending = this.pending.filter(item => !delivered.has(item));
    }
  }

  private async flushSeedPendingToBindings(bindings: readonly LiveHistorySession[]): Promise<void> {
    this.trimSeedPending();
    if (this.seedPending.length === 0 || bindings.length === 0) return;
    const items = [...this.seedPending].sort((a, b) => Number(a.message.create_time ?? 0) - Number(b.message.create_time ?? 0));
    const consumed = new Set<PendingMessage>();
    for (const item of items) {
      // Seed copies exist for a future TOPIC thread. Chat-scope views already
      // received the rootless message directly at arrival; only thread bindings
      // consume the retained seed. Retain the item while no thread matches.
      const threadTargets = bindings.filter(binding => (
        binding.scope !== 'chat' && this.itemMatchesBinding(item, binding)
      ));
      if (threadTargets.length === 0) continue;
      for (const binding of threadTargets) {
        await this.append(binding, item.observation, item.message);
      }
      consumed.add(item);
    }
    if (consumed.size > 0) {
      this.seedPending = this.seedPending.filter(item => !consumed.has(item));
    }
  }
}
