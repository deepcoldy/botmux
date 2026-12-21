import { existsSync, readFileSync, statSync } from 'node:fs';
import type { BridgeSendMarker } from './bridge-fallback-gate.js';
import { crossChatFollowThreadPath } from './cross-chat-follow-thread-store.js';

export type CrossChatFollowThreadMode = 'at' | 'off';

export interface CrossChatFollowedThreadOrigin {
  sourceChatId: string;
  followedChatId: string;
  followedRootMessageId: string;
}

export interface CrossChatFollowedThreadMatch extends CrossChatFollowedThreadOrigin {
  sourceSessionId: string;
  sourceTurnId?: string;
  /** Exact provider receipt, retained across legacy source-turn enrichment. */
  sourceReceiptMessageId?: string;
  followThreadEpoch?: string;
  scope: 'chat' | 'thread';
  anchor: string;
  runtimeRoutingAnchor?: string;
}

export interface CrossChatCandidateSession {
  sessionId: string;
  larkAppId?: string;
  chatId: string;
  scope?: 'thread' | 'chat';
  rootMessageId: string;
  runtimeRoutingAnchor?: string;
  status: 'active' | 'closed';
  followThreadEpoch?: string;
  queued?: boolean;
  messageListenerRun?: unknown;
  deferredScheduleRun?: { routingAnchor?: string };
}

const MESSAGE_ID_RE = /^om_[A-Za-z0-9_-]{1,128}$/;

interface CachedFollowBindings {
  mtimeMs: number;
  size: number;
  markers: BridgeSendMarker[];
}

const followBindingCache = new Map<string, CachedFollowBindings>();
const MAX_CACHE_ENTRIES = 512;

function readSessionFollowBindings(dataDir: string, sessionId: string): readonly BridgeSendMarker[] {
  const filePath = crossChatFollowThreadPath(dataDir, sessionId);
  let stat: ReturnType<typeof statSync>;
  try {
    if (!existsSync(filePath)) {
      followBindingCache.delete(filePath);
      return [];
    }
    stat = statSync(filePath);
  } catch {
    followBindingCache.delete(filePath);
    return [];
  }

  const cached = followBindingCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.markers;
  }

  let raw = '';
  try {
    raw = readFileSync(filePath, 'utf-8');
  } catch {
    return [];
  }

  const markers: BridgeSendMarker[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as BridgeSendMarker;
      if (parsed && typeof parsed === 'object') {
        markers.push(parsed);
      }
    } catch {
      // Ignore malformed/partial lines.
    }
  }

  if (followBindingCache.size >= MAX_CACHE_ENTRIES && !followBindingCache.has(filePath)) {
    const oldestKey = followBindingCache.keys().next().value;
    if (oldestKey) followBindingCache.delete(oldestKey);
  }
  followBindingCache.set(filePath, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    markers,
  });
  return markers;
}

/**
 * Candidate followed roots of a reply inside a Lark topic: the topic root (when
 * Lark still reports it) and the message it directly replies to. Only a reply
 * inside a topic (`larkTopicReply` in `im/lark/thread-placement.ts`) may be
 * looked up — a quote reply on the main timeline carries root_id/parent_id
 * too, but it is a top-level message of its own chat and must never follow a
 * cross-chat send back.
 */
export function crossChatFollowCandidateRoots(topicReply: {
  rootMessageId?: string;
  parentMessageId?: string;
}): string[] {
  return [topicReply.rootMessageId, topicReply.parentMessageId]
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
}

/**
 * Resolve whether an inbound message in `chatId` (under `candidateRootIds`, from
 * {@link crossChatFollowCandidateRoots}) is replying to a followed detoured
 * message sent by an active session of `larkAppId` (either from another chat, or
 * from another thread-scope topic in the same chat that explicitly opted in via
 * `--follow-thread-at`).
 *
 * Precedence:
 *  1. An active thread-scope session in `chatId` itself anchored at one of
 *     `candidateRootIds` always wins (returns `null`).
 *  2. Among active non-listener sessions in other chats (`s.chatId !== chatId`)
 *     or thread-scope sessions in the same chat (`s.chatId === chatId && s.scope !== 'chat'`),
 *     scan their host-only `cross-chat-follow-thread/<sessionId>.jsonl` bindings
 *     for a `detoured_send` targeting `chatId` whose `messageId` or
 *     `targetRootMessageId` matches a candidate root id (never matching the
 *     session's own `rootMessageId`).
 *  3. If the latest matching marker for that `(session, canonicalRootId)` did
 *     not opt out (`crossChatFollowThread !== 'off'`, and `=== 'at'` for same-chat),
 *     select the match with the newest `sentAtMs`.
 */
export function resolveCrossChatFollowedThread(input: {
  dataDir: string;
  larkAppId: string;
  chatId: string;
  candidateRootIds: ReadonlyArray<string | undefined | null>;
  sessions: Iterable<CrossChatCandidateSession>;
}): CrossChatFollowedThreadMatch | null {
  const { dataDir, larkAppId, chatId } = input;
  if (!dataDir || !larkAppId || !chatId) return null;

  const validRoots: string[] = [];
  for (const raw of input.candidateRootIds) {
    if (typeof raw === 'string' && MESSAGE_ID_RE.test(raw) && !validRoots.includes(raw)) {
      validRoots.push(raw);
    }
  }
  if (validRoots.length === 0) return null;

  const sessionById = new Map<string, CrossChatCandidateSession>();
  for (const s of input.sessions) {
    if (!s?.sessionId) continue;
    // Prefer the first-seen entry (caller passes live activeSessions before disk rows).
    if (!sessionById.has(s.sessionId)) {
      sessionById.set(s.sessionId, s);
    }
  }

  const rootSet = new Set(validRoots);
  const bindings = new Map<CrossChatCandidateSession, BridgeSendMarker[]>();
  // A surviving parent identifies the topic, not the current dispatcher.
  // Discover its root across sessions before applying ownership and off rules,
  // so admission agrees with the daemon's subsequent root-only recheck.
  for (const s of sessionById.values()) {
    if (
      s.status !== 'active'
      || s.queued === true
      || s.larkAppId !== larkAppId
      || !s.chatId
      || (s.chatId === chatId && s.scope === 'chat')
      || s.messageListenerRun !== undefined
    ) {
      continue;
    }

    const markers = readSessionFollowBindings(dataDir, s.sessionId).filter(marker =>
      marker.sessionId === s.sessionId && marker.followThreadEpoch === s.followThreadEpoch
      && marker.deliveryKind === 'detoured_send' && marker.targetChatId === chatId);
    if (!markers.length) continue;
    bindings.set(s, markers);
    for (const marker of markers) {
      if (marker.messageId && validRoots.includes(marker.messageId)
        && marker.targetRootMessageId && MESSAGE_ID_RE.test(marker.targetRootMessageId)) {
        rootSet.add(marker.targetRootMessageId);
      }
    }
  }

  for (const s of sessionById.values()) {
    if (
      s.status === 'active'
      && s.larkAppId === larkAppId
      && s.scope !== 'chat'
      && s.chatId === chatId
      && rootSet.has(s.rootMessageId)
    ) {
      return null;
    }
  }

  let best: {
    session: CrossChatCandidateSession;
    canonicalRootId: string;
    sentAtMs: number;
    sourceTurnId?: string;
    sourceReceiptMessageId?: string;
  } | null = null;
  let ambiguous = false;

  for (const [s, markers] of bindings) {
    // Append order is the durable override order for this session/root: an off
    // tombstone must win even if the wall clock moves backward between writes.
    const latestByCanonicalRoot = new Map<string, BridgeSendMarker>();
    for (const marker of markers) {
      if (marker.followThreadAliasOnly) continue;
      const matched = (marker.messageId && rootSet.has(marker.messageId))
        || (marker.targetRootMessageId && rootSet.has(marker.targetRootMessageId));
      if (!matched) continue;
      const canonicalRoot = (marker.targetRootMessageId && MESSAGE_ID_RE.test(marker.targetRootMessageId))
        ? marker.targetRootMessageId
        : (marker.messageId && MESSAGE_ID_RE.test(marker.messageId))
          ? marker.messageId
          : validRoots[0];
      if (s.chatId === chatId && canonicalRoot === s.rootMessageId) continue;
      latestByCanonicalRoot.set(canonicalRoot, marker);
    }

    for (const [canonicalRootId, marker] of latestByCanonicalRoot) {
      if (marker.crossChatFollowThread === 'off') continue;
      if (s.chatId === chatId && marker.crossChatFollowThread !== 'at') continue;
      const sentAtMs = Number.isFinite(marker.sentAtMs) ? marker.sentAtMs : 0;
      if (!best || sentAtMs > best.sentAtMs) {
        best = {
          session: s, canonicalRootId, sentAtMs, sourceTurnId: marker.sourceTurnId,
          sourceReceiptMessageId: marker.messageId,
        };
        ambiguous = false;
      } else if (sentAtMs === best.sentAtMs
        && (s.sessionId !== best.session.sessionId || canonicalRootId !== best.canonicalRootId)) {
        // Journals have no cross-session append order. A wall-clock tie cannot
        // attest which source task (and human) owns the reply.
        ambiguous = true;
      }
    }
  }

  if (!best || ambiguous) return null;

  const isChat = best.session.scope === 'chat';
  const runtimeRoutingAnchor = best.session.runtimeRoutingAnchor
    ?? best.session.deferredScheduleRun?.routingAnchor;

  return {
    sourceSessionId: best.session.sessionId,
    ...(best.sourceReceiptMessageId ? { sourceReceiptMessageId: best.sourceReceiptMessageId } : {}),
    ...(best.sourceTurnId ? { sourceTurnId: best.sourceTurnId } : {}),
    followThreadEpoch: best.session.followThreadEpoch,
    sourceChatId: best.session.chatId,
    scope: isChat ? 'chat' : 'thread',
    anchor: isChat ? best.session.chatId : best.session.rootMessageId,
    ...(runtimeRoutingAnchor ? { runtimeRoutingAnchor } : {}),
    followedChatId: chatId,
    followedRootMessageId: best.canonicalRootId,
  };
}

export function __clearCrossChatFollowBindingCacheForTest(): void {
  followBindingCache.clear();
}
