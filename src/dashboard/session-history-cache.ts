import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { config } from '../config.js';
import { atomicWriteFile, isAtomicWriteTempName } from '../utils/atomic-write.js';
import { PROTECTED_RESULT_PLACEHOLDER, PROTECTED_TITLE_PREFIX, ProtectedResultStore } from '../services/protected-result-store.js';
import type {
  SessionHistorySessionRecord,
  StructuredHistoryMessage,
} from './session-history-structured.js';

export const DAEMON_HISTORY_MEMORY_MAX_BYTES = 8 * 1024 * 1024;
export const DAEMON_HISTORY_DISK_MAX_BYTES = 16 * 1024 * 1024;
export const DAEMON_HISTORY_DISK_MAX_SESSION_BYTES = 256 * 1024;
export const DAEMON_HISTORY_MAX_MESSAGES = 50;
export const DAEMON_HISTORY_TTL_MS = 24 * 60 * 60 * 1000;
const DAEMON_HISTORY_MAX_SESSIONS = 64;
const DAEMON_HISTORY_MESSAGE_MAX_BYTES = 32 * 1024;
const DAEMON_HISTORY_WRITE_DEBOUNCE_MS = 400;
// Unflushed tracking is a best-effort durability mirror. When disk writes keep
// failing it must not grow without bound; cap entries/bytes/age independently.
const UNFLUSHED_MAX_ENTRIES = DAEMON_HISTORY_MAX_SESSIONS;
const UNFLUSHED_MAX_BYTES = DAEMON_HISTORY_MEMORY_MAX_BYTES;
const UNFLUSHED_MAX_AGE_MS = 5 * 60 * 1000;
// Recall tombstones must outlive an in-flight remote page that may resolve after
// the recall; bounded like the live writer's pending/recall maps.
const RECALL_TOMBSTONE_TTL_MS = 5 * 60 * 1000;
const RECALL_TOMBSTONE_MAX = 256;
const CACHE_FILE_RE = /^[a-f0-9]{64}\.json$/;

interface UnflushedEntry {
  json: string;
  at: number;
  version: number;
  versionRecord: { value: number };
}

interface CacheBinding {
  sessionId: string;
  larkAppId: string;
  chatId: string;
  rootMessageId?: string;
  scope: 'chat' | 'thread';
}

interface DaemonHistorySnapshot {
  version: 1;
  savedAt: number;
  binding: CacheBinding;
  ownerOpenId?: string;
  deferredCardCount?: number;
  deferredCardIds?: string[];
  messages: StructuredHistoryMessage[];
}

interface MemoryEntry {
  json: string;
  bytes: number;
  savedAt: number;
  binding: CacheBinding;
}

interface DiskEntry {
  file: string;
  bytes: number;
  savedAt: number;
}

export interface DaemonHistoryCacheOptions {
  directory: string;
  now?: () => number;
  memoryMaxBytes?: number;
  diskMaxBytes?: number;
  sessionMaxBytes?: number;
  maxMessages?: number;
  ttlMs?: number;
  writeDebounceMs?: number;
  /**
   * Authoritative protection redactor for disk-load verification. Defaults to
   * the durable ProtectedResultStore under config.session.dataDir. It must apply
   * the FULL redaction decision (message-id match, chat fence, and resource-key
   * carrier detection), not merely the ID-only batch lookup, because a carrier
   * message whose own id is unregistered can still embed a protected resource.
   */
  redactDiskMessage?: (raw: any, chatId?: string) => unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function truncateUtf8(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.byteLength <= maxBytes) return value;
  return `${bytes.subarray(0, maxBytes).toString('utf8')}…`;
}

/** JSON-only projection: no transport objects, buffers, or inline base64 data. */
function boundedJson(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') {
    if (/^data:[^;,\s]+;base64,/i.test(value)) return '[inline binary omitted]';
    return truncateUtf8(value, 32 * 1024);
  }
  if (depth >= 16 || !value || typeof value !== 'object' || Buffer.isBuffer(value)) return undefined;
  if (Array.isArray(value)) {
    return value.slice(0, 256).map(item => boundedJson(item, depth + 1)).filter(item => item !== undefined);
  }
  if (!isRecord(value)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value).slice(0, 256)) {
    if (['__proto__', 'prototype', 'constructor'].includes(key)) continue;
    if (/^(?:dataBase64|base64|binary|buffer)$/i.test(key)) continue;
    const projected = boundedJson(item, depth + 1);
    if (projected !== undefined) out[key] = projected;
  }
  return out;
}

function messageSummary(message: StructuredHistoryMessage): StructuredHistoryMessage {
  return {
    messageId: message.messageId,
    senderId: message.senderId,
    senderType: message.senderType,
    ...(message.senderName ? { senderName: truncateUtf8(message.senderName, 1024) } : {}),
    msgType: message.msgType,
    content: truncateUtf8(message.content, 8 * 1024),
    ...(message.createTime ? { createTime: message.createTime } : {}),
    ...(message.parentId ? { parentId: message.parentId } : {}),
    ...(message.rootId ? { rootId: message.rootId } : {}),
    ...(message.threadId ? { threadId: message.threadId } : {}),
    ...(message.deleted ? { deleted: true } : {}),
    ...(message.updated ? { updated: true } : {}),
    ...(message.updateTime ? { updateTime: message.updateTime } : {}),
    // Summary projection must not drop the identity/security markers, otherwise
    // a large live tail loses liveTail and is deleted by the next remote page,
    // or a redacted message loses its protection flag.
    ...(message.liveTail ? { liveTail: true } : {}),
    ...(message.protectedRedacted ? { protectedRedacted: true } : {}),
    ...(typeof message.cardFence === 'number' ? { cardFence: message.cardFence } : {}),
  };
}

function persistableMessage(message: StructuredHistoryMessage): StructuredHistoryMessage | undefined {
  if (!message || typeof message.messageId !== 'string' || !message.messageId) return undefined;
  // Reactions are hydrated independently; merge-forward children can be large
  // and are loaded on demand, so neither belongs in this lightweight snapshot.
  const { reactions: _reactions, children: _children, ...withoutVolatileFields } = message;
  const projected = boundedJson(withoutVolatileFields) as StructuredHistoryMessage;
  try {
    if (Buffer.byteLength(JSON.stringify(projected), 'utf8') <= DAEMON_HISTORY_MESSAGE_MAX_BYTES) return projected;
  } catch {
    return undefined;
  }
  return messageSummary(message);
}

function bindingFor(session: SessionHistorySessionRecord, larkAppId: string): CacheBinding {
  return {
    sessionId: session.sessionId,
    larkAppId,
    chatId: session.chatId,
    ...(session.rootMessageId ? { rootMessageId: session.rootMessageId } : {}),
    scope: session.scope === 'chat' ? 'chat' : 'thread',
  };
}

function bindingMatches(a: CacheBinding, b: CacheBinding): boolean {
  return a.sessionId === b.sessionId && a.larkAppId === b.larkAppId && a.chatId === b.chatId
    && (a.rootMessageId ?? '') === (b.rootMessageId ?? '') && a.scope === b.scope;
}

function validCachedParts(parts: unknown): boolean {
  if (parts === undefined) return true;
  if (!Array.isArray(parts)) return false;
  for (const part of parts) {
    if (!isRecord(part) || typeof part.type !== 'string') return false;
    if (part.type === 'paragraph' && (!Array.isArray(part.children) || !validCachedParts(part.children))) return false;
    if (part.type === 'markdown' && typeof part.text !== 'string') return false;
    if (part.type === 'image' && typeof part.imageKey !== 'string') return false;
    if (['file', 'audio', 'sticker'].includes(part.type) && typeof part.fileKey !== 'string') return false;
    if (part.type === 'video' && (typeof part.fileKey !== 'string'
      || (part.imageKey !== undefined && typeof part.imageKey !== 'string'))) return false;
  }
  return true;
}

function validSnapshot(value: unknown): value is DaemonHistorySnapshot {
  if (!isRecord(value) || value.version !== 1 || !Number.isFinite(value.savedAt)
    || !isRecord(value.binding) || !Array.isArray(value.messages)
    || (value.deferredCardIds !== undefined && (!Array.isArray(value.deferredCardIds)
      || !value.deferredCardIds.every(id => typeof id === 'string')))
    || !value.messages.every(message => isRecord(message)
      && typeof message.messageId === 'string' && message.messageId
      && validCachedParts(message.parts)
      && (message.card === undefined || (isRecord(message.card) && Array.isArray(message.card.elements))))) return false;
  const binding = value.binding;
  return ['sessionId', 'larkAppId', 'chatId'].every(key => typeof binding[key] === 'string' && binding[key])
    && (binding.scope === 'chat' || binding.scope === 'thread');
}

function mergeMessagePresentation(
  previous: StructuredHistoryMessage,
  incoming: StructuredHistoryMessage,
): StructuredHistoryMessage {
  return {
    ...previous,
    ...incoming,
    ...(incoming.senderName ?? previous.senderName ? { senderName: incoming.senderName ?? previous.senderName } : {}),
    ...(incoming.senderAvatar ?? previous.senderAvatar ? { senderAvatar: incoming.senderAvatar ?? previous.senderAvatar } : {}),
    ...(incoming.avatarUrl ?? previous.avatarUrl ? { avatarUrl: incoming.avatarUrl ?? previous.avatarUrl } : {}),
  };
}

function keepPreviousLiveMessage(
  previous: StructuredHistoryMessage,
  incoming: StructuredHistoryMessage,
): boolean {
  const previousVersion = typeof previous.updateTime === 'number' ? previous.updateTime : undefined;
  const incomingVersion = typeof incoming.updateTime === 'number' ? incoming.updateTime : undefined;
  return (previousVersion !== undefined && incomingVersion !== undefined && previousVersion > incomingVersion)
    || (previous.deleted === true && incoming.deleted !== true)
    || (previous.updated === true && incomingVersion === undefined);
}

/**
 * Security boundary: once a message is protected it must reduce to a minimal
 * safe projection. Every content-bearing or reference field (content, parts,
 * card, children, reactions, mentions, parent/root/thread ids, merge_forward
 * message ids, resource keys) is dropped, so a secret cannot hide in a nested
 * subtree. Only identity, sender presentation and timestamps survive. The flag
 * is sticky across merges and writes.
 */
export function toProtectedProjection(message: StructuredHistoryMessage, transientFence = false): StructuredHistoryMessage {
  // A cardTitleOnly redaction is an explicitly approved safe text projection
  // whose content carries the stable title prefix. Preserve that title; every
  // other protected row collapses to the generic placeholder. A dirty flagged
  // content that lacks the prefix is never trusted here.
  const safeText = typeof message.content === 'string'
    && message.content.startsWith(PROTECTED_TITLE_PREFIX)
    ? message.content
    : PROTECTED_RESULT_PLACEHOLDER;
  const projection: StructuredHistoryMessage = {
    messageId: message.messageId,
    senderId: message.senderId ?? '',
    senderType: message.senderType ?? '',
    ...(message.senderName ? { senderName: message.senderName } : {}),
    ...(message.senderAvatar ? { senderAvatar: message.senderAvatar } : {}),
    ...(message.avatarUrl ? { avatarUrl: message.avatarUrl } : {}),
    msgType: 'text',
    content: safeText,
    ...(typeof message.createTime === 'number' ? { createTime: message.createTime } : {}),
    ...(typeof message.updateTime === 'number' ? { updateTime: message.updateTime } : {}),
    ...(message.deleted ? { deleted: true } : {}),
    // liveTail is a non-content ordering/floor marker; dropping it lets a stale
    // older remote page delete the whole protected placeholder as an out-of-window
    // tail. Keep it so reconcileRemotePage's floor retains the protected row.
    ...(message.liveTail ? { liveTail: true } : {}),
    ...(typeof message.cardFence === 'number' ? { cardFence: message.cardFence } : {}),
    parts: [{ type: 'text', text: safeText }],
  };
  if (transientFence) {
    // Temporary chat-wide pending fence: mask now but stay clearable by an
    // authoritative post-abort page instead of becoming durable sticky protection.
    projection.protectionFence = true;
  } else {
    projection.protectedRedacted = true;
  }
  return projection;
}

/** Sticky protection: any merge involving a protected message stays collapsed. */
function isProtected(message: StructuredHistoryMessage | undefined): boolean {
  return message?.protectedRedacted === true;
}

function mergeProtectedUpdateTime(
  previous: StructuredHistoryMessage,
  incoming: StructuredHistoryMessage,
): number | undefined {
  const prevV = typeof previous.updateTime === 'number' ? previous.updateTime : undefined;
  const inV = typeof incoming.updateTime === 'number' ? incoming.updateTime : undefined;
  if (prevV === undefined) return inV;
  if (inV === undefined) return prevV;
  return Math.max(prevV, inV);
}

/**
 * Sticky-protection guard for local patch callbacks (patchCachedMessage / patchMessage):
 * once `previous.protectedRedacted === true`, never allow any callback to overwrite
 * content/card/parts or drop the protection flag. Only safe state/presentation
 * metadata (sticky `deleted`, monotonic `updateTime`, sender display info, `liveTail`)
 * may be merged onto `previous`'s canonical protected projection.
 */
function enforceStickyProtectedPatch(
  previous: StructuredHistoryMessage,
  updated: StructuredHistoryMessage,
): StructuredHistoryMessage {
  if (previous.protectedRedacted === true) {
    const updateTime = mergeProtectedUpdateTime(previous, updated);
    return toProtectedProjection({
      ...previous,
      senderName: previous.senderName ?? updated.senderName,
      senderAvatar: previous.senderAvatar ?? updated.senderAvatar,
      avatarUrl: previous.avatarUrl ?? updated.avatarUrl,
      ...(updateTime !== undefined ? { updateTime } : {}),
      deleted: Boolean(previous.deleted || updated.deleted),
      liveTail: Boolean(previous.liveTail || updated.liveTail),
    });
  }
  if (updated.protectedRedacted === true) {
    return toProtectedProjection({
      ...updated,
      deleted: Boolean(previous.deleted || updated.deleted),
    });
  }
  return updated;
}

/**
 * Sticky-protection guard for whole-snapshot `store()` writes: an already-protected
 * cached row cannot lose its protection flag or have content/card/parts overwritten
 * by an unflagged incoming row. When incoming is itself explicitly marked protected
 * (e.g. a newer redactor-approved title-only projection), prefer the non-stale
 * canonical protected projection while keeping recall (`deleted`) sticky.
 */
function enforceStickyProtectedStore(
  previous: StructuredHistoryMessage | undefined,
  incoming: StructuredHistoryMessage,
): StructuredHistoryMessage {
  if (previous?.protectedRedacted === true) {
    let base = previous;
    if (incoming.protectedRedacted === true) {
      const prevV = typeof previous.updateTime === 'number' ? previous.updateTime : undefined;
      const inV = typeof incoming.updateTime === 'number' ? incoming.updateTime : undefined;
      const previousIsNewer = prevV !== undefined && (inV === undefined || prevV > inV);
      if (!previousIsNewer) base = incoming;
    }
    const updateTime = mergeProtectedUpdateTime(previous, incoming);
    return toProtectedProjection({
      ...base,
      senderName: previous.senderName ?? incoming.senderName,
      senderAvatar: previous.senderAvatar ?? incoming.senderAvatar,
      avatarUrl: previous.avatarUrl ?? incoming.avatarUrl,
      ...(updateTime !== undefined ? { updateTime } : {}),
      deleted: Boolean(previous.deleted || incoming.deleted),
      liveTail: Boolean(incoming.liveTail),
    });
  }
  if (incoming.protectedRedacted === true) {
    return toProtectedProjection(incoming);
  }
  return incoming;
}

/**
 * A temporary chat-wide pending-fence mask. It carries no content authority and
 * must not be promoted to durable sticky protection; an authoritative unflagged
 * projection after the fence clears replaces it.
 */
function isFenceOnly(message: StructuredHistoryMessage | undefined): boolean {
  return message?.protectionFence === true && message?.protectedRedacted !== true;
}

/**
 * An unflagged projection may replace a transient fence mask only when it is not
 * an older page that was emitted before the fence began. Missing versions impose
 * no ordering constraint (the live/authoritative caller owns freshness).
 */
function incomingClearsFence(previous: StructuredHistoryMessage, incoming: StructuredHistoryMessage): boolean {
  const prevVersion = typeof previous.updateTime === 'number' ? previous.updateTime : undefined;
  const incomingVersion = typeof incoming.updateTime === 'number' ? incoming.updateTime : undefined;
  if (prevVersion === undefined || incomingVersion === undefined) return true;
  return incomingVersion >= prevVersion;
}

function mergeLiveMessageLists(
  existing: readonly StructuredHistoryMessage[],
  incoming: readonly StructuredHistoryMessage[],
  cardFenceBaseline?: ReadonlyMap<string, number>,
  /** True when a chat-wide pending fence is known to be active at merge time. */
  fenceActive = false,
): StructuredHistoryMessage[] {
  const merged = new Map<string, { message: StructuredHistoryMessage; order: number }>();
  const senderPresentation = new Map<string, Pick<StructuredHistoryMessage, 'senderName' | 'senderAvatar' | 'avatarUrl'>>();
  let order = 0;
  for (const message of existing) {
    if (message.senderId && (message.senderName || message.senderAvatar || message.avatarUrl)) {
      senderPresentation.set(message.senderId, {
        ...(message.senderName ? { senderName: message.senderName } : {}),
        ...(message.senderAvatar ? { senderAvatar: message.senderAvatar } : {}),
        ...(message.avatarUrl ? { avatarUrl: message.avatarUrl } : {}),
      });
    }
    if (!message.messageId) continue;
    merged.set(message.messageId, { message, order: order++ });
  }
  for (const rawMessage of incoming) {
    const knownSender = rawMessage.senderId ? senderPresentation.get(rawMessage.senderId) : undefined;
    const message = knownSender ? {
      ...(knownSender.senderName ? { senderName: knownSender.senderName } : {}),
      ...(knownSender.senderAvatar ? { senderAvatar: knownSender.senderAvatar } : {}),
      ...(knownSender.avatarUrl ? { avatarUrl: knownSender.avatarUrl } : {}),
      ...rawMessage,
    } : rawMessage;
    if (!message.messageId) continue;
    const previous = merged.get(message.messageId)?.message;
    // Serialization orders writes; version comparison additionally prevents a
    // delayed older edit from rolling back an already-observed newer one.
    let nextMessage: StructuredHistoryMessage;
    const previousFenceOnly = isFenceOnly(previous);
    const incomingFenceOnly = isFenceOnly(message);
    const incomingDurableProtected = message.protectedRedacted === true;
    // A temporary chat-wide pending-fence placeholder carries no content
    // authority. Once the fence clears (delivery aborted/resolved), an
    // authoritative unflagged projection replaces it. The list path re-redacts
    // while the fence is active, so an unflagged incoming reliably means cleared.
    if (previousFenceOnly && !incomingDurableProtected && !incomingFenceOnly && previous
      && !fenceActive && incomingClearsFence(previous, message)) {
      // Raw authoritative projection wins; drop the transient fence marker so
      // the cleared row is ordinary again (spread would otherwise retain it).
      const cleared = mergeMessagePresentation(previous, message);
      delete cleared.protectionFence;
      delete cleared.protectedRedacted;
      nextMessage = cleared;
    } else if (isProtected(previous) || incomingDurableProtected || previousFenceOnly || incomingFenceOnly) {
      // Protection is a security boundary: collapse to the minimal safe
      // projection regardless of version preference or un-flagged later raw data.
      const messageProtected = incomingDurableProtected;
      let base = messageProtected ? message : (previous ?? message);
      // When both sides are protected canonical projections, prefer the newer
      // safe content (e.g. a fresh title-only projection) without letting the
      // recall orientation pin the older generic mask. An unflagged `message`
      // never becomes the content base (sticky protection).
      if (messageProtected && previous?.protectedRedacted === true) {
        const prevV = typeof previous.updateTime === 'number' ? previous.updateTime : undefined;
        const msgV = typeof message.updateTime === 'number' ? message.updateTime : undefined;
        if (prevV !== undefined && (msgV === undefined || prevV > msgV)) base = previous;
      }
      const collapsed = toProtectedProjection({
        ...base,
        senderName: message.senderName ?? previous?.senderName ?? base.senderName,
        senderAvatar: message.senderAvatar ?? previous?.senderAvatar ?? base.senderAvatar,
        avatarUrl: message.avatarUrl ?? previous?.avatarUrl ?? base.avatarUrl,
        // Recall is sticky: a later protected title-only projection that omits
        // the flag must not un-delete an already recalled protected row.
        deleted: Boolean(previous?.deleted || message.deleted),
      });
      // If every protection signal here is only a transient chat-wide fence,
      // keep the mask transient (never promote it to durable sticky protection).
      if (!isProtected(previous) && !incomingDurableProtected) {
        delete collapsed.protectedRedacted;
        collapsed.protectionFence = true;
      }
      nextMessage = collapsed;
    } else if (previous) {
      nextMessage = keepPreviousLiveMessage(previous, message)
        ? mergeMessagePresentation(message, previous)
        : mergeMessagePresentation(previous, message);
      // A strictly newer authoritative revision that carries no FULL card
      // supersedes an older full card (the message was edited and the list page
      // only returns an unresolved/simplified projection). The old card is stale;
      // drop it so the row stays unresolved and remains deferred for hydration
      // instead of being mistaken for resolved. Equal-version downgrades are
      // preserved separately by exactCardWouldDowngrade.
      const prevVersion = typeof previous.updateTime === 'number' ? previous.updateTime : undefined;
      const inVersion = typeof message.updateTime === 'number' ? message.updateTime : undefined;
      // A versioned incoming edit is authoritative even when the local full card
      // has no updateTime; otherwise a versionless stale card would pin forever.
      const incomingVersionAuthority = inVersion !== undefined
        && (prevVersion === undefined || inVersion > prevVersion);
      const incomingHasFullCard = Boolean(message.card && message.card.schema !== 'simplified');
      const previousHasFullCard = Boolean(previous.card && previous.card.schema !== 'simplified');
      if (incomingVersionAuthority && previousHasFullCard && !incomingHasFullCard) {
        nextMessage = {
          ...nextMessage,
          card: undefined,
          parts: (nextMessage.parts ?? []).filter(part => part.type !== 'card'),
        };
      }
      // A local CardKit frame advanced cardFence DURING the remote request
      // (fence > the baseline captured at request start). A slow in-flight page
      // can carry a numerically newer updateTime but causally older card content;
      // let the frame win once. When no baseline is supplied (direct authoritative
      // storeRemote call) or the fence did not advance during the request, the
      // remote edit is authoritative and may yield/clear the fence lock.
      const baselineFence = cardFenceBaseline?.get(message.messageId) ?? 0;
      const frameInFlight = cardFenceBaseline !== undefined
        && typeof previous.cardFence === 'number' && previous.cardFence > baselineFence;
      const fenceProtected = frameInFlight && previousHasFullCard;
      if (fenceProtected && message.card) {
        nextMessage = {
          ...nextMessage,
          card: previous.card,
          parts: previous.parts ?? nextMessage.parts,
          cardFence: previous.cardFence,
        };
      }
    } else {
      nextMessage = message;
    }
    merged.set(message.messageId, {
      message: nextMessage,
      order: merged.get(message.messageId)?.order ?? order++,
    });
  }
  return [...merged.values()]
    .sort((a, b) => {
      const aTime = typeof a.message.createTime === 'number' ? a.message.createTime : Number.POSITIVE_INFINITY;
      const bTime = typeof b.message.createTime === 'number' ? b.message.createTime : Number.POSITIVE_INFINITY;
      return aTime - bTime || a.order - b.order;
    })
    .map(item => item.message);
}

function reconcileRemoteMessageWithMemory(
  current: StructuredHistoryMessage,
  remote: StructuredHistoryMessage,
  cardFenceBaseline?: ReadonlyMap<string, number>,
  fenceActive = false,
): StructuredHistoryMessage {
  const currentVersion = typeof current.updateTime === 'number' ? current.updateTime : undefined;
  const remoteVersion = typeof remote.updateTime === 'number' ? remote.updateTime : undefined;
  const currentIsNewer = currentVersion !== undefined && remoteVersion !== undefined && currentVersion > remoteVersion;
  const remoteIsNewer = currentVersion !== undefined && remoteVersion !== undefined && remoteVersion > currentVersion;
  // A versioned remote edit is authoritative over a local row lacking
  // updateTime; otherwise the versionless full card would pin forever.
  const remoteVersionAuthority = remoteVersion !== undefined
    && (currentVersion === undefined || remoteVersion > currentVersion);
  const recallIsNewer = current.deleted === true && remote.deleted !== true;
  const editMissingRemotely = !remoteVersionAuthority && !remoteIsNewer && current.updated === true && remote.updated !== true;
  const exactCardWouldDowngrade = !remoteVersionAuthority && !remoteIsNewer && current.updated === true && current.card
    && (!remote.card || remote.card.schema === 'simplified');
  // A response already in flight when an edit/recall arrives is a stale snapshot,
  // not authority to roll it back. Equal/newer remote versions still enrich.
  if (currentIsNewer || recallIsNewer || editMissingRemotely || exactCardWouldDowngrade) {
    return mergeLiveMessageLists([remote], [current], cardFenceBaseline, fenceActive)[0]!;
  }
  return mergeLiveMessageLists([current], [remote], cardFenceBaseline, fenceActive)[0]!;
}

function stripLiveTail(message: StructuredHistoryMessage): StructuredHistoryMessage {
  if (message.liveTail === undefined) return message;
  const { liveTail: _liveTail, ...confirmed } = message;
  return confirmed;
}

function reconcileRemotePage(
  current: readonly StructuredHistoryMessage[],
  remote: readonly StructuredHistoryMessage[],
  cardFenceBaseline?: ReadonlyMap<string, number>,
  fenceActive = false,
): StructuredHistoryMessage[] {
  const currentById = new Map(current.map(message => [message.messageId, message]));
  const reconciled = remote.map(remoteMessage => {
    const existing = remoteMessage?.messageId ? currentById.get(remoteMessage.messageId) : undefined;
    // A remote page that contains this id confirms it; it is no longer an
    // unconfirmed live tail, even when the local version wins on content.
    return stripLiveTail(existing
      ? reconcileRemoteMessageWithMemory(existing, remoteMessage, cardFenceBaseline, fenceActive)
      : remoteMessage);
  });
  const remoteIds = new Set(reconciled.map(message => message?.messageId).filter(Boolean));
  // The authoritative latest page spans [minTime, maxTime]. A live tail is only
  // retained when it could plausibly belong to that window (at/above the page
  // floor). Ancient edits/replays far below the floor belong to older pages and
  // must not be resurrected on every repeated latest-page write. When the page
  // has no usable timestamps, fall back to marker-only retention.
  const remoteTimes = reconciled
    .map(message => message?.createTime)
    .filter((time): time is number => typeof time === 'number' && Number.isFinite(time));
  const minRemoteTime = remoteTimes.length > 0 ? Math.min(...remoteTimes) : undefined;
  const liveTail = current.filter(message => !remoteIds.has(message.messageId)
    && message.liveTail === true
    // Only exclude a tail whose known timestamp is strictly below the floor; a
    // live message without createTime must not be treated as ancient.
    && (minRemoteTime === undefined
      || typeof message.createTime !== 'number'
      || message.createTime >= minRemoteTime));
  return mergeLiveMessageLists(reconciled, liveTail);
}

function cachedDeferredIds(value: unknown): string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((id): id is string => typeof id === 'string' && /^om_[A-Za-z0-9_-]{1,128}$/.test(id)))].slice(0, 80)
    : [];
}

/**
 * Daemon latest-page cache with separate hard ceilings for memory and disk.
 * Reads never resurrect an expired entry. Writes are projected, debounced,
 * serialized, and atomically renamed after enough old files have been removed.
 */
export class DaemonSessionHistoryCache {
  private readonly directory: string;
  private readonly now: () => number;
  private readonly memoryMaxBytes: number;
  private readonly diskMaxBytes: number;
  private readonly sessionMaxBytes: number;
  private readonly maxMessages: number;
  private readonly ttlMs: number;
  private readonly writeDebounceMs: number;
  private readonly memory = new Map<string, MemoryEntry>();
  private readonly writeVersions = new Map<string, { value: number }>();
  private readonly quarantinedVersions = new Map<string, number>();
  private nextWriteVersion = 0;
  private readonly disk = new Map<string, DiskEntry>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * Latest serialized snapshot per session that has not yet been confirmed
   * persisted. Survives memory eviction so a merge that follows eviction can
   * still read the unflushed tail instead of losing it when the debounce timer
   * is cancelled by the next store.
   */
  private readonly unflushed = new Map<string, UnflushedEntry>();
  /**
   * Shared recall tombstones so a cold recall (message absent from cache) still
   * suppresses a later stale remote page that resurrects the message.
   */
  private readonly recallTombstones = new Map<string, { at: number; recallTime?: number }>();
  private memoryBytes = 0;
  private diskBytes = 0;
  private indexPromise: Promise<void> | undefined;
  private writeChain: Promise<void> = Promise.resolve();
  private mutationChain: Promise<void> = Promise.resolve();
  private readonly redactDiskMessageAuthority?: DaemonHistoryCacheOptions['redactDiskMessage'];
  private defaultProtectionStore?: ProtectedResultStore;

  constructor(options: DaemonHistoryCacheOptions) {
    this.directory = options.directory;
    this.now = options.now ?? (() => Date.now());
    this.memoryMaxBytes = Math.max(1, Math.floor(options.memoryMaxBytes ?? DAEMON_HISTORY_MEMORY_MAX_BYTES));
    this.diskMaxBytes = Math.max(1, Math.floor(options.diskMaxBytes ?? DAEMON_HISTORY_DISK_MAX_BYTES));
    this.sessionMaxBytes = Math.max(1, Math.min(this.diskMaxBytes, Math.floor(
      options.sessionMaxBytes ?? DAEMON_HISTORY_DISK_MAX_SESSION_BYTES,
    )));
    this.maxMessages = Math.max(1, Math.min(DAEMON_HISTORY_MAX_MESSAGES, Math.floor(
      options.maxMessages ?? DAEMON_HISTORY_MAX_MESSAGES,
    )));
    this.ttlMs = Math.max(1, Math.floor(options.ttlMs ?? DAEMON_HISTORY_TTL_MS));
    this.writeDebounceMs = Math.max(0, Math.floor(options.writeDebounceMs ?? DAEMON_HISTORY_WRITE_DEBOUNCE_MS));
    this.redactDiskMessageAuthority = options.redactDiskMessage;
  }

  /**
   * Cross-process fail-closed check for a disk snapshot: re-run the full
   * authoritative redaction decision over each message's secret-bearing content.
   * This covers registered message ids, chat-wide fences, and resource carriers
   * (an unregistered carrier id whose card/parts embed a protected resource key).
   * Any checker error is treated as protected so a restart never serves
   * unverified raw content.
   */
  private async diskSnapshotIsProtected(snapshot: DaemonHistorySnapshot): Promise<boolean> {
    if (snapshot.messages.length === 0) return false;
    try {
      const redact = this.redactDiskMessageAuthority
        ?? ((raw: any, chatId?: string) => {
          this.defaultProtectionStore ??= new ProtectedResultStore(config.session.dataDir);
          return this.defaultProtectionStore.redactMessage(raw, chatId);
        });
      for (const message of snapshot.messages) {
        if (!message?.messageId) continue;
        // Serialize every content-bearing field so resource keys nested in
        // cards/parts/children are visible to the resource-carrier scan.
        const probe = {
          message_id: message.messageId,
          chat_id: snapshot.binding.chatId,
          msg_type: message.msgType ?? 'text',
          body: {
            content: JSON.stringify({
              content: message.content,
              card: message.card,
              parts: message.parts,
              children: (message as { children?: unknown }).children,
            }),
          },
        };
        const result = redact(probe, snapshot.binding.chatId);
        if (result !== probe) return true; // redactor returned a masked projection
      }
      return false;
    } catch {
      return true;
    }
  }

  get memoryEntryCount(): number {
    return this.memory.size;
  }

  get memoryByteSize(): number {
    return this.memoryBytes;
  }

  async read(session: SessionHistorySessionRecord, larkAppId: string): Promise<Record<string, unknown> | undefined> {
    const binding = bindingFor(session, larkAppId);
    // Fail closed for a binding whose stale raw disk entry could not be removed
    // or replaced by a durable protection projection. The route rebuilds from
    // the authoritative (re-redacted) Feishu page.
    if (await this.isQuarantinedDisk(session.sessionId)) return undefined;
    const memory = this.readMemory(binding);
    if (memory) {
      this.promoteDisk(session.sessionId);
      return this.toResponse(memory);
    }
    const pending = this.unflushed.get(session.sessionId);
    if (pending) {
      try {
        const pendingSnapshot: unknown = JSON.parse(pending.json);
        if (validSnapshot(pendingSnapshot) && bindingMatches(pendingSnapshot.binding, binding)
          && !this.isExpired(pendingSnapshot.savedAt)) {
          // Promote the not-yet-durable tail back into memory so subsequent
          // merges build on it instead of re-reading a stale/empty disk page.
          this.remember(pendingSnapshot, pending.json);
          return this.toResponse(pendingSnapshot);
        }
      } catch { /* fall through to disk */ }
    }
    const versionRecord = this.writeVersionFor(session.sessionId);
    const versionAtStart = versionRecord.value;

    try {
      await this.ensureIndex();
      const meta = this.disk.get(session.sessionId);
      if (!meta) return undefined;
      if (this.isExpired(meta.savedAt)) {
        await this.removeDisk(session.sessionId);
        return undefined;
      }
      const json = await fs.readFile(join(this.directory, meta.file), 'utf8');
      const snapshot: unknown = JSON.parse(json);
      if (!validSnapshot(snapshot) || !bindingMatches(snapshot.binding, binding)
        || this.isExpired(snapshot.savedAt)) {
        await this.removeDisk(session.sessionId);
        return undefined;
      }
      // Independent authoritative protection ledger: even when every cache-dir
      // mutation (write/unlink/marker) failed and the raw file survived, a restart
      // must not serve a snapshot containing a currently-protected message.
      if (await this.diskSnapshotIsProtected(snapshot)) return undefined;
      if (await this.isQuarantinedDisk(session.sessionId)) return undefined;
      this.promoteDisk(session.sessionId);
      const currentVersion = this.writeVersions.get(session.sessionId);
      if (currentVersion !== versionRecord || currentVersion.value !== versionAtStart) {
        // A live store overlapped this disk read. Never put the older disk value
        // back into memory; the original caller may still receive its old read.
        const latest = this.readMemory(binding);
        return this.toResponse(latest ?? snapshot);
      }
      this.remember(snapshot, json);
      return this.toResponse(snapshot);
    } catch {
      // Cache I/O is strictly best-effort. The route falls back to live Feishu.
      return undefined;
    }
  }

  store(session: SessionHistorySessionRecord, larkAppId: string, body: {
    ownerOpenId?: unknown;
    deferredCardCount?: unknown;
    deferredCardIds?: unknown;
    messages?: unknown;
  }): boolean {
    if (!Array.isArray(body.messages)) return false;
    const binding = bindingFor(session, larkAppId);
    const existingProtected = this.existingProtectedMessages(binding);
    const sourceMessages = body.messages as StructuredHistoryMessage[];
    let messages = sourceMessages.slice(-this.maxMessages)
      // Enforce sticky protection against already-protected cached rows AND
      // collapse protected messages BEFORE size projection so a large pre-redaction
      // payload cannot survive truncation/summary with secret content.
      .map(message => enforceStickyProtectedStore(
        message?.messageId ? existingProtected.get(message.messageId) : undefined,
        message,
      ))
      .map(message => persistableMessage(message as StructuredHistoryMessage))
      .filter((message): message is StructuredHistoryMessage => Boolean(message))
      .map(message => this.applyRecallTombstone(message));
    let snapshot: DaemonHistorySnapshot | undefined;
    let json = '';
    for (;;) {
      const deferredCardIds = cachedDeferredIds(body.deferredCardIds).filter(id => (
        messages.some(message => message.messageId === id
          // A recalled/deleted card must never be re-hydrated or re-mounted.
          && message.deleted !== true
          // A protected row must never be re-hydrated with its raw card.
          && message.protectedRedacted !== true
          && (!message.card || message.card.schema === 'simplified'))
      ));
      snapshot = {
        version: 1,
        savedAt: this.now(),
        binding,
        ...(typeof body.ownerOpenId === 'string' ? { ownerOpenId: body.ownerOpenId } : {}),
        ...(Array.isArray(body.deferredCardIds)
          ? deferredCardIds.length > 0 ? { deferredCardCount: deferredCardIds.length } : {}
          : typeof body.deferredCardCount === 'number' && body.deferredCardCount > 0
            ? { deferredCardCount: body.deferredCardCount }
            : {}),
        ...(deferredCardIds.length > 0 ? { deferredCardIds } : {}),
        messages,
      };
      json = JSON.stringify(snapshot);
      if (Buffer.byteLength(json, 'utf8') <= this.sessionMaxBytes) break;
      if (messages.length === 0) return false;
      messages = messages.length <= 1
        ? []
        : messages.slice(-Math.max(1, Math.floor(messages.length * 0.75)));
    }
    if (!snapshot || Buffer.byteLength(json, 'utf8') > this.sessionMaxBytes) return false;

    const { version, record: versionRecord } = this.bumpWriteVersion(session.sessionId);
    this.remember(snapshot, json);
    this.rememberUnflushed(session.sessionId, json, version, versionRecord);
    const previousTimer = this.timers.get(session.sessionId);
    if (previousTimer) {
      clearTimeout(previousTimer);
      this.timers.delete(session.sessionId);
    }
    const timer = setTimeout(() => {
      if (this.timers.get(session.sessionId) === timer) this.timers.delete(session.sessionId);
      const persist = async () => {
        if (!this.canPersistVersion(session.sessionId, version, versionRecord)) return;
        const persisted = (await this.persist(snapshot!, json, version, versionRecord)) !== false;
        // Only clear when this exact version persisted and no newer store replaced it.
        if (persisted && this.unflushed.get(session.sessionId)?.version === version) {
          this.unflushed.delete(session.sessionId);
        }
      };
      this.writeChain = this.writeChain.then(persist, persist).catch(() => { /* best-effort disk */ });
    }, this.writeDebounceMs);
    (timer as { unref?: () => void }).unref?.();
    this.timers.set(session.sessionId, timer);
    while (this.timers.size > DAEMON_HISTORY_MAX_SESSIONS) {
      const oldest = this.timers.keys().next().value;
      if (oldest === undefined) break;
      clearTimeout(this.timers.get(oldest));
      this.timers.delete(oldest);
      // Do not drop an unflushed snapshot merely because its timer was evicted.
      this.flushUnflushed(oldest);
    }
    return true;
  }

  /** A remote latest-page write reconciles memory AND disk under the live-write lock. */
  storeRemote(session: SessionHistorySessionRecord, larkAppId: string, body: {
    ownerOpenId?: unknown;
    deferredCardCount?: unknown;
    deferredCardIds?: unknown;
    messages?: unknown;
  }, options: { cardFenceBaseline?: ReadonlyMap<string, number>; fenceActive?: boolean } = {}): Promise<boolean> {
    const run = async (): Promise<boolean> => {
      if (!Array.isArray(body.messages)) return false;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const versionRecord = this.writeVersionFor(session.sessionId);
        const versionAtStart = versionRecord.value;
        const existing = await this.read(session, larkAppId);
        if (this.writeVersions.get(session.sessionId) !== versionRecord
          || versionRecord.value !== versionAtStart) continue;
        const previous = Array.isArray(existing?.messages)
          ? existing.messages as StructuredHistoryMessage[]
          : [];
        const messages = reconcileRemotePage(
          previous,
          body.messages as StructuredHistoryMessage[],
          options.cardFenceBaseline,
          options.fenceActive === true,
        );
        const visibleIds = new Set(messages.map(message => message.messageId));
        const deferredCardIds = [...new Set([
          ...cachedDeferredIds(existing?.deferredCardIds),
          ...cachedDeferredIds(body.deferredCardIds),
        ])].filter(id => visibleIds.has(id));
        return this.store(session, larkAppId, {
          ...body,
          ownerOpenId: typeof body.ownerOpenId === 'string' ? body.ownerOpenId : existing?.ownerOpenId,
          deferredCardCount: deferredCardIds.length,
          deferredCardIds,
          messages,
        });
      }
      return false;
    };
    const result = this.mutationChain.then(run, run);
    this.mutationChain = result.then(() => undefined, () => undefined);
    return result;
  }

  /**
   * Capture per-message cardFence values at remote-request start. Pass the result
   * to storeRemote({ cardFenceBaseline }) so a CardKit frame landing while the
   * page fetch is in flight can be distinguished from a later authoritative edit.
   */
  async captureCardFenceBaseline(
    session: SessionHistorySessionRecord,
    larkAppId: string,
  ): Promise<Map<string, number>> {
    const baseline = new Map<string, number>();
    try {
      const snapshot = await this.read(session, larkAppId);
      for (const message of (Array.isArray(snapshot?.messages) ? snapshot.messages : []) as StructuredHistoryMessage[]) {
        if (typeof message.cardFence === 'number' && message.messageId) {
          baseline.set(message.messageId, message.cardFence);
        }
      }
    } catch {
      // Baseline unreadable: keep the empty map (defined, not undefined), so any
      // existing fence is conservatively treated as racing this request and is
      // not rolled back by a stale page. The next successful capture re-enables
      // generation-scoped yielding; this is a one-request degradation, not a lock.
    }
    return baseline;
  }

  /** Serialize incremental reads/merges so two live events cannot lose each other. */
  mergeMessages(session: SessionHistorySessionRecord, larkAppId: string, body: {
    ownerOpenId?: unknown;
    deferredCardIds?: unknown;
    messages: StructuredHistoryMessage[];
  }): Promise<boolean> {
    const run = async (): Promise<boolean> => {
      if (body.messages.length === 0) return false;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const versionRecord = this.writeVersionFor(session.sessionId);
        const versionAtStart = versionRecord.value;
        const existing = await this.read(session, larkAppId);
        if (this.writeVersions.get(session.sessionId) !== versionRecord
          || versionRecord.value !== versionAtStart) continue;
        const previous = Array.isArray(existing?.messages)
          ? existing.messages as StructuredHistoryMessage[]
          : [];
        // Every incremental write-through observation is a live tail until a
        // remote latest-page response confirms its id.
        const liveIncoming = body.messages.map(message => ({ ...message, liveTail: true as const }));
        const messages = mergeLiveMessageLists(previous, liveIncoming);
        const visibleIds = new Set(messages.map(message => message.messageId));
        const resolvedIds = new Set(messages.filter(message => message.card && message.card.schema !== 'simplified').map(message => message.messageId));
        const deferredCardIds = [...new Set([
          ...cachedDeferredIds(existing?.deferredCardIds),
          ...cachedDeferredIds(body.deferredCardIds),
        ])].filter(id => visibleIds.has(id) && !resolvedIds.has(id));
        return this.store(session, larkAppId, {
          ownerOpenId: typeof body.ownerOpenId === 'string' ? body.ownerOpenId : existing?.ownerOpenId,
          deferredCardCount: deferredCardIds.length,
          deferredCardIds,
          messages,
        });
      }
      return false;
    };
    const result = this.mutationChain.then(run, run);
    this.mutationChain = result.then(() => undefined, () => undefined);
    return result;
  }

  /** Read the current per-message card fence from hot memory (0 if absent). */
  private readCardFence(session: SessionHistorySessionRecord, larkAppId: string, messageId: string): number {
    let snapshot: DaemonHistorySnapshot | undefined;
    if (larkAppId) {
      snapshot = this.readMemory(bindingFor(session, larkAppId));
    } else {
      const entry = this.memory.get(session.sessionId);
      if (entry) {
        try { snapshot = JSON.parse(entry.json) as DaemonHistorySnapshot; } catch { /* ignore */ }
      }
    }
    const message = snapshot?.messages.find(item => item.messageId === messageId);
    return typeof message?.cardFence === 'number' ? message.cardFence : 0;
  }

  /** High-frequency card updates touch an already-hot in-memory message only. */
  patchCachedMessage(
    session: SessionHistorySessionRecord,
    larkAppId: string,
    messageId: string,
    update: (message: StructuredHistoryMessage) => StructuredHistoryMessage,
  ): boolean {
    const current = this.readMemory(bindingFor(session, larkAppId));
    if (!current) return false;
    const index = current.messages.findIndex(message => message.messageId === messageId);
    if (index < 0) return false;
    const previous = current.messages[index]!;
    const updated = update(previous);
    if (!updated || updated.messageId !== messageId) return false;
    const guarded = enforceStickyProtectedPatch(previous, updated);
    // Stamp a per-message fence that lives with the snapshot (bounded by
    // message/session eviction) so an async invalidation can detect a newer
    // synchronous card frame without an unbounded external version map.
    const fenced: StructuredHistoryMessage = guarded.card
      ? { ...guarded, cardFence: (previous.cardFence ?? 0) + 1 }
      : guarded;
    const messages = [...current.messages];
    messages[index] = fenced;
    return this.store(session, larkAppId, { ...current, messages });
  }

  /** Low-frequency edit/recall paths may recover an existing snapshot from disk. */
  patchMessage(
    session: SessionHistorySessionRecord,
    larkAppId: string,
    messageId: string,
    update: (message: StructuredHistoryMessage) => StructuredHistoryMessage,
  ): Promise<boolean> {
    const run = async (): Promise<boolean> => {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const versionRecord = this.writeVersionFor(session.sessionId);
        const versionAtStart = versionRecord.value;
        const current = await this.read(session, larkAppId);
        if (this.writeVersions.get(session.sessionId) !== versionRecord
          || versionRecord.value !== versionAtStart) continue;
        if (!current || !Array.isArray(current.messages)) return false;
        const messages = current.messages as StructuredHistoryMessage[];
        const index = messages.findIndex(message => message.messageId === messageId);
        if (index < 0) return false;
        const previous = messages[index]!;
        const updated = update(previous);
        if (!updated || updated.messageId !== messageId) return false;
        const nextMessages = [...messages];
        nextMessages[index] = enforceStickyProtectedPatch(previous, updated);
        return this.store(session, larkAppId, { ...current, messages: nextMessages });
      }
      return false;
    };
    const result = this.mutationChain.then(run, run);
    this.mutationChain = result.then(() => undefined, () => undefined);
    return result;
  }

  /**
   * Fail-closed collapse of one cached row to the protected projection. Used
   * when the live message redactor throws (protection index unavailable) but an
   * older RAW row for the same id may already be cached and still served. No-op
   * when the id is absent or already protected.
   */
  collapseToProtected(
    session: SessionHistorySessionRecord,
    larkAppId: string,
    messageId: string,
    options: { transientFence?: boolean } = {},
  ): Promise<boolean> {
    const wantFence = options.transientFence === true;
    const run = async (): Promise<boolean> => {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const versionRecord = this.writeVersionFor(session.sessionId);
        const versionAtStart = versionRecord.value;
        const current = await this.read(session, larkAppId);
        if (this.writeVersions.get(session.sessionId) !== versionRecord
          || versionRecord.value !== versionAtStart) continue;
        if (!current || !Array.isArray(current.messages)) return false;
        const messages = current.messages as StructuredHistoryMessage[];
        const index = messages.findIndex(message => message.messageId === messageId);
        if (index < 0) return false;
        const target = messages[index]!;
        if (target.protectedRedacted === true) {
          // Already durably folded; durable protection is stronger than a fence.
          // Still make sure any pending projection is durable before success.
          return this.flushProtectionOrQuarantine(session.sessionId);
        }
        if (wantFence && target.protectionFence === true) {
          // Already a transient fence mask; persist it durably for the window.
          return this.flushProtectionOrQuarantine(session.sessionId);
        }
        const nextMessages = [...messages];
        nextMessages[index] = toProtectedProjection(target, wantFence);
        const stored = this.store(session, larkAppId, { ...current, messages: nextMessages });
        if (!stored) return false;
        // The fold is a security boundary: resolve only once the protected
        // projection is atomically on disk, so an immediate restart/new cache
        // cannot recover the pre-fold raw row from the old disk entry. If the
        // atomic write cannot be made durable, quarantine the stale raw file.
        return this.flushProtectionOrQuarantine(session.sessionId);
      }
      return false;
    };
    const result = this.mutationChain.then(run, run);
    this.mutationChain = result.then(() => undefined, () => undefined);
    return result;
  }

  /**
   * Drop a stale full card after the local CardKit tree mutation diverged and
   * invalidated the snapshot. Registers the id for deferred full-card hydration
   * so the next /history/cards fetch repairs it.
   */
  invalidateCard(
    session: SessionHistorySessionRecord,
    larkAppId: string,
    messageId: string,
  ): Promise<boolean> {
    // Capture the per-message card fence at ENQUEUE time (synchronously). A newer
    // synchronous card frame increments the fence on the stored message; the run
    // aborts if it observes a higher fence. The fence is bounded by the message.
    const enqueueFence = this.readCardFence(session, larkAppId, messageId);
    const run = async (): Promise<boolean> => {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const versionRecord = this.writeVersionFor(session.sessionId);
        const versionAtStart = versionRecord.value;
        let current: Record<string, unknown> | undefined;
        let effectiveApp = larkAppId;
        if (larkAppId) {
          current = await this.read(session, larkAppId);
        } else {
          // Metadata-less invalidation for a legacy session missing larkAppId:
          // the memory map is keyed by sessionId, so recover the snapshot and
          // its real app binding. CRITICAL: verify the caller's current binding
          // (chat/root/scope) matches the stored snapshot before writing back;
          // a session that migrated to another chat must not cross-write.
          const entry = this.memory.get(session.sessionId);
          if (entry) {
            try {
              const parsed = JSON.parse(entry.json) as DaemonHistorySnapshot;
              const recoveredApp = parsed.binding.larkAppId || '';
              if (validSnapshot(parsed)
                && bindingMatches(parsed.binding, bindingFor(session, recoveredApp))) {
                current = this.toResponse(parsed);
                effectiveApp = recoveredApp;
              }
            } catch { /* fail closed: leave current undefined */ }
          }
        }
        if (this.writeVersions.get(session.sessionId) !== versionRecord
          || versionRecord.value !== versionAtStart) continue;
        // A newer valid card frame landed after this invalidation was enqueued:
        // keep it and discard the stale clear. Read the fence from the freshest
        // in-memory snapshot (the awaited `current` may predate the sync frame).
        const freshFence = this.readCardFence(session, effectiveApp, messageId);
        if (freshFence > enqueueFence) return false;
        if (!current || !Array.isArray(current.messages)) return false;
        const messages = current.messages as StructuredHistoryMessage[];
        const index = messages.findIndex(message => message.messageId === messageId);
        if (index < 0) return false;
        const target = messages[index]!;
        if (target.protectedRedacted === true) return false;
        const nextMessage: StructuredHistoryMessage = {
          ...target,
          card: undefined,
          parts: (target.parts ?? []).map(part => (
            part.type === 'card' ? { type: 'card' as const, fallbackText: part.fallbackText ?? target.content } : part
          )),
        };
        const nextMessages = [...messages];
        nextMessages[index] = nextMessage;
        const deferredCardIds = [...new Set([
          ...cachedDeferredIds(current.deferredCardIds),
          messageId,
        ])];
        return this.store(session, effectiveApp, {
          ...current,
          messages: nextMessages,
          deferredCardIds,
        });
      }
      return false;
    };
    const result = this.mutationChain.then(run, run);
    this.mutationChain = result.then(() => undefined, () => undefined);
    return result;
  }

  /** Record a recall so a later stale remote page cannot resurrect the message. */
  rememberRecall(messageId: string, recallTime?: number): void {
    const now = this.now();
    for (const [id, tomb] of this.recallTombstones) {
      if (now - tomb.at > RECALL_TOMBSTONE_TTL_MS) this.recallTombstones.delete(id);
    }
    this.recallTombstones.set(messageId, {
      at: now,
      ...(Number.isFinite(recallTime) ? { recallTime } : {}),
    });
    while (this.recallTombstones.size > RECALL_TOMBSTONE_MAX) {
      const oldest = this.recallTombstones.keys().next().value;
      if (oldest === undefined) break;
      this.recallTombstones.delete(oldest);
    }
  }

  private applyRecallTombstone(message: StructuredHistoryMessage): StructuredHistoryMessage {
    const tomb = this.recallTombstones.get(message.messageId);
    if (!tomb || this.now() - tomb.at > RECALL_TOMBSTONE_TTL_MS) return message;
    // Already a recall projection (deleted flag set by the live path) keeps the
    // established content contract. Only a stale remote/live message that is
    // NOT yet marked deleted is a resurrection: force deletion and drop the
    // recalled content/card/resources so it cannot become visible again.
    if (message.deleted === true) return message;
    if (message.protectedRedacted === true) {
      return toProtectedProjection({
        ...message,
        deleted: true,
        ...(tomb.recallTime !== undefined ? { updateTime: tomb.recallTime } : {}),
      });
    }
    return {
      ...message,
      deleted: true,
      content: '',
      card: undefined,
      parts: [{ type: 'system', text: '此消息已撤回' }],
      ...(tomb.recallTime !== undefined ? { updateTime: tomb.recallTime } : {}),
    };
  }

  private toResponse(snapshot: DaemonHistorySnapshot): Record<string, unknown> {
    return {
      ok: true,
      scope: snapshot.binding.scope,
      ...(snapshot.ownerOpenId ? { ownerOpenId: snapshot.ownerOpenId } : {}),
      messages: snapshot.messages,
      // Upstream cursors are process-bound and are never persisted. SWR replaces
      // this cache-only tail with a live cursor immediately after first paint.
      hasMore: false,
      cacheHit: true,
      ...(snapshot.deferredCardCount ? { deferredCardCount: snapshot.deferredCardCount } : {}),
      ...(snapshot.deferredCardIds?.length ? { deferredCardIds: snapshot.deferredCardIds } : {}),
    };
  }

  private writeVersionFor(sessionId: string): { value: number } {
    const existing = this.writeVersions.get(sessionId);
    if (existing) {
      this.writeVersions.delete(sessionId);
      this.writeVersions.set(sessionId, existing);
      return existing;
    }
    const created = { value: 0 };
    this.writeVersions.set(sessionId, created);
    while (this.writeVersions.size > DAEMON_HISTORY_MAX_SESSIONS) {
      const oldest = this.writeVersions.keys().next().value;
      if (oldest === undefined) break;
      this.writeVersions.delete(oldest);
    }
    return created;
  }

  private bumpWriteVersion(sessionId: string): { version: number; record: { value: number } } {
    const record = this.writeVersionFor(sessionId);
    const version = ++this.nextWriteVersion;
    record.value = version;
    return { version, record };
  }

  private recordQuarantinedVersion(sessionId: string, version: number): void {
    const existing = this.quarantinedVersions.get(sessionId);
    const next = existing !== undefined ? Math.max(existing, version) : version;
    this.quarantinedVersions.delete(sessionId);
    this.quarantinedVersions.set(sessionId, next);
    while (this.quarantinedVersions.size > DAEMON_HISTORY_MAX_SESSIONS * 4) {
      const oldest = this.quarantinedVersions.keys().next().value;
      if (oldest === undefined) break;
      this.quarantinedVersions.delete(oldest);
    }
  }

  private isQuarantinedVersion(sessionId: string, version: number): boolean {
    const quarantinedVersion = this.quarantinedVersions.get(sessionId);
    return quarantinedVersion !== undefined && version <= quarantinedVersion;
  }

  private canPersistVersion(
    sessionId: string,
    version: number,
    versionRecord?: { value: number },
  ): boolean {
    if (this.isQuarantinedVersion(sessionId, version)) return false;
    if (versionRecord && versionRecord.value !== version) return false;
    const current = this.writeVersions.get(sessionId);
    if (current && current.value !== version) return false;
    return true;
  }

  private existingProtectedMessages(binding: CacheBinding): Map<string, StructuredHistoryMessage> {
    const protectedById = new Map<string, StructuredHistoryMessage>();
    const collect = (snapshot: DaemonHistorySnapshot | undefined) => {
      if (!snapshot) return;
      for (const message of snapshot.messages) {
        if (message?.messageId && message.protectedRedacted === true && !protectedById.has(message.messageId)) {
          protectedById.set(message.messageId, message);
        }
      }
    };
    collect(this.readMemory(binding));
    const pending = this.unflushed.get(binding.sessionId);
    if (pending) {
      try {
        const parsed: unknown = JSON.parse(pending.json);
        if (validSnapshot(parsed) && bindingMatches(parsed.binding, binding)
          && !this.isExpired(parsed.savedAt)) {
          collect(parsed);
        }
      } catch { /* ignore */ }
    }
    return protectedById;
  }

  private readMemory(binding: CacheBinding): DaemonHistorySnapshot | undefined {
    const entry = this.memory.get(binding.sessionId);
    if (!entry) return undefined;
    if (this.isExpired(entry.savedAt) || !bindingMatches(entry.binding, binding)) {
      this.removeMemory(binding.sessionId);
      return undefined;
    }
    try {
      const snapshot: unknown = JSON.parse(entry.json);
      if (!validSnapshot(snapshot) || !bindingMatches(snapshot.binding, binding)
        || this.isExpired(snapshot.savedAt)) {
        this.removeMemory(binding.sessionId);
        return undefined;
      }
      this.memory.delete(binding.sessionId);
      this.memory.set(binding.sessionId, entry);
      return snapshot;
    } catch {
      this.removeMemory(binding.sessionId);
      return undefined;
    }
  }

  private remember(snapshot: DaemonHistorySnapshot, json: string): void {
    const bytes = Buffer.byteLength(json, 'utf8');
    if (bytes > this.memoryMaxBytes) return;
    this.removeMemory(snapshot.binding.sessionId);
    this.memory.set(snapshot.binding.sessionId, {
      json,
      bytes,
      savedAt: snapshot.savedAt,
      binding: snapshot.binding,
    });
    this.memoryBytes += bytes;
    while (this.memory.size > DAEMON_HISTORY_MAX_SESSIONS || this.memoryBytes > this.memoryMaxBytes) {
      const oldest = this.memory.keys().next().value;
      if (oldest === undefined) break;
      this.removeMemory(oldest);
    }
  }

  private removeMemory(sessionId: string): void {
    const entry = this.memory.get(sessionId);
    if (!entry) return;
    this.memory.delete(sessionId);
    this.memoryBytes = Math.max(0, this.memoryBytes - entry.bytes);
  }

  private isExpired(savedAt: number): boolean {
    return this.now() - savedAt > this.ttlMs;
  }

  private fileFor(sessionId: string): string {
    return `${createHash('sha256').update(sessionId).digest('hex')}.json`;
  }

  private async ensureIndex(): Promise<void> {
    if (this.indexPromise) return this.indexPromise;
    const initialize = async (): Promise<void> => {
      let names: string[];
      try {
        names = await fs.readdir(this.directory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
      }
      for (const name of names) {
        const path = join(this.directory, name);
        if (isAtomicWriteTempName(name)) {
          await fs.unlink(path).catch(() => { /* stale temp cleanup */ });
          continue;
        }
        if (!CACHE_FILE_RE.test(name)) continue;
        try {
          const stat = await fs.lstat(path);
          if (!stat.isFile() || stat.size > this.sessionMaxBytes) {
            await fs.unlink(path);
            continue;
          }
          const raw = await fs.readFile(path, 'utf8');
          const snapshot: unknown = JSON.parse(raw);
          if (!validSnapshot(snapshot) || this.fileFor(snapshot.binding.sessionId) !== name
            || this.isExpired(snapshot.savedAt)) {
            await fs.unlink(path);
            continue;
          }
          const existing = this.disk.get(snapshot.binding.sessionId);
          if (existing) this.diskBytes -= existing.bytes;
          this.disk.set(snapshot.binding.sessionId, {
            file: name,
            bytes: stat.size,
            savedAt: snapshot.savedAt,
          });
          this.diskBytes += stat.size;
        } catch {
          // A torn/unknown cache file is never served. It is safe to remove only
          // this cache-owned, hash-named leaf; live history remains authoritative.
          await fs.unlink(path).catch(() => { /* retry on a later write */ });
        }
      }
      // Restart has no access-time sidecar: begin in last-write order, then
      // memory/disk hits promote entries without rewriting the payload.
      const ordered = [...this.disk.entries()].sort((a, b) => a[1].savedAt - b[1].savedAt);
      this.disk.clear();
      for (const [sessionId, entry] of ordered) this.disk.set(sessionId, entry);
      await this.evictDisk();
    };
    this.indexPromise = initialize();
    try {
      await this.indexPromise;
    } catch (error) {
      this.indexPromise = undefined;
      throw error;
    }
  }

  private rememberUnflushed(
    sessionId: string,
    json: string,
    version: number,
    versionRecord: { value: number },
  ): void {
    const now = this.now();
    // Expire stale mirrors first (disk has been failing / timer never drained).
    for (const [id, entry] of this.unflushed) {
      if (now - entry.at > UNFLUSHED_MAX_AGE_MS) this.unflushed.delete(id);
    }
    // Delete-before-set refreshes Map insertion (recency) order; updating an
    // existing key in place would leave a recently merged session as the oldest
    // eviction candidate.
    this.unflushed.delete(sessionId);
    this.unflushed.set(sessionId, { json, at: now, version, versionRecord });
    let bytes = 0;
    for (const entry of this.unflushed.values()) bytes += Buffer.byteLength(entry.json, 'utf8');
    // Evict oldest insertion order until both budgets hold. These mirrors are
    // best-effort; the hot memory copy may still survive, and disk is failing.
    while (this.unflushed.size > UNFLUSHED_MAX_ENTRIES || bytes > UNFLUSHED_MAX_BYTES) {
      const oldest = this.unflushed.keys().next().value;
      if (oldest === undefined) break;
      const entry = this.unflushed.get(oldest);
      if (entry) bytes -= Buffer.byteLength(entry.json, 'utf8');
      this.unflushed.delete(oldest);
    }
  }

  private flushUnflushed(sessionId: string): void {
    const entry = this.unflushed.get(sessionId);
    if (!entry) return;
    let snapshot: DaemonHistorySnapshot;
    try {
      const parsed: unknown = JSON.parse(entry.json);
      if (!validSnapshot(parsed)) return;
      snapshot = parsed;
    } catch {
      return;
    }
    const { json, version, versionRecord } = entry;
    const persist = async () => {
      if (!this.canPersistVersion(sessionId, version, versionRecord)) return;
      const persisted = (await this.persist(snapshot, json, version, versionRecord)) !== false;
      if (persisted && this.unflushed.get(sessionId)?.version === version) this.unflushed.delete(sessionId);
    };
    this.writeChain = this.writeChain.then(persist, persist).catch(() => { /* best-effort disk */ });
  }

  /**
   * Immediately atomically persist the latest unflushed snapshot for a session
   * and await the disk write. Security folds must not resolve while the pre-fold
   * raw JSON is still the only copy on disk: a crash or a fresh cache opened in
   * the window would restore the secret. Cancels the debounce timer so the
   * scheduled write cannot race this flush. Retries transient atomic-write
   * failures a bounded number of times. Returns false when there is nothing valid
   * to flush or the atomic write failed after retries (caller must fail closed,
   * e.g. quarantine the stale disk entry).
   */
  async flushSessionNow(sessionId: string): Promise<boolean> {
    const timer = this.timers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(sessionId);
    }
    const entry = this.unflushed.get(sessionId);
    if (!entry) {
      // Nothing pending: any earlier write is already chained; order after it.
      await this.writeChain.catch(() => undefined);
      return true;
    }
    let snapshot: DaemonHistorySnapshot;
    try {
      const parsed: unknown = JSON.parse(entry.json);
      if (!validSnapshot(parsed)) return false;
      snapshot = parsed;
    } catch {
      return false;
    }
    const { json, version, versionRecord } = entry;
    let persisted = false;
    const write = this.writeChain.then(async () => {
      if (!this.canPersistVersion(sessionId, version, versionRecord)) return;
      let lastError: unknown;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (!this.canPersistVersion(sessionId, version, versionRecord)) return;
        try {
          persisted = (await this.persist(snapshot, json, version, versionRecord)) !== false;
          lastError = undefined;
          break;
        } catch (error) {
          lastError = error;
          if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 20 * 2 ** attempt));
        }
      }
      if (lastError !== undefined) throw lastError;
    });
    this.writeChain = write.then(() => undefined, () => undefined);
    try {
      await write;
    } catch {
      return false;
    }
    if (!persisted) return false;
    if (this.unflushed.get(sessionId)?.version === version) this.unflushed.delete(sessionId);
    return true;
  }

  private quarantineMarkerPath(sessionId: string): string {
    return join(this.directory, `${this.fileFor(sessionId)}.quarantined`);
  }

  /**
   * Whether this session's stale raw disk entry is quarantined: a process-wide
   * registry covers second cache instances in this process; a durable sidecar
   * marker (written directly, bypassing the mocked persist/removeDisk seams)
   * covers restarts / other processes.
   */
  private async isQuarantinedDisk(sessionId: string): Promise<boolean> {
    if (quarantinedDiskKeys.has(quarantineRegistryKey(this.directory, sessionId))) return true;
    try {
      await fs.access(this.quarantineMarkerPath(sessionId));
      return true;
    } catch (error) {
      // Only a definitive ENOENT means "no marker". EACCES/EIO/unknown errors
      // must fail closed rather than treat an unreadable marker as absent.
      return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' ? false : true;
    }
  }

  /**
   * Cross-process fail-closed quarantine: when a protection projection cannot be
   * durably written, remove the stale on-disk snapshot for the session and/or
   * plant a durable quarantine marker so a restart / second cache cannot load the
   * pre-protection raw entry. The live in-memory protected projection remains
   * available to the current process. Returns true when cross-process reads are
   * now blocked (stale file unlinked or marker durable); false only when both the
   * unlink and the marker write failed, in which case the process-wide registry
   * still protects same-process cache instances.
   */
  async quarantineStaleDiskSnapshot(sessionId: string): Promise<boolean> {
    const timer = this.timers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(sessionId);
    }
    const { version: quarantinedVersion } = this.bumpWriteVersion(sessionId);
    this.recordQuarantinedVersion(sessionId, quarantinedVersion);
    quarantinedDiskKeys.add(quarantineRegistryKey(this.directory, sessionId));
    const pending = this.unflushed.get(sessionId);
    if (pending && pending.version <= quarantinedVersion) {
      this.unflushed.delete(sessionId);
    }

    const run = async (): Promise<boolean> => {
      const markerPath = this.quarantineMarkerPath(sessionId);
      const meta = this.disk.get(sessionId);
      const rawPath = meta ? join(this.directory, meta.file) : join(this.directory, this.fileFor(sessionId));

      let isolated = false;
      // 1) Atomically RENAME the stale snapshot onto the sidecar name. This is a
      //    metadata operation that needs no content write and the result is ignored
      //    by ensureIndex's CACHE_FILE_RE, so it survives injected persist/writeFile
      //    failures that reject content writes. The bytes leave the cache index.
      try {
        await fs.rename(rawPath, markerPath);
        isolated = true;
        if (meta) this.diskBytes = Math.max(0, this.diskBytes - meta.bytes);
        this.disk.delete(sessionId);
      } catch {
        // 2) Unlink the stale entry (removeDisk handles byte/map accounting).
        try {
          if (meta) {
            await this.removeDisk(sessionId);
          } else {
            try {
              await fs.unlink(rawPath);
            } catch (unlinkError) {
              if ((unlinkError as NodeJS.ErrnoException).code !== 'ENOENT') throw unlinkError;
            }
          }
          isolated = true;
        } catch {
          // 3) Rename/unlink both failed: plant a marker. The raw file and its
          //    index bytes remain on disk (still real usage); the read path fails
          //    closed via the marker / authoritative ledger.
          try {
            await fs.access(markerPath);
            isolated = true;
          } catch {
            try {
              await fs.writeFile(
                markerPath,
                JSON.stringify({ at: this.now(), reason: 'protection_flush_failed' }),
                { mode: 0o600 },
              );
              isolated = true;
            } catch { /* every cache-dir mutation failed */ }
          }
        }
      }
      return isolated;
    };

    const result = this.writeChain.then(run, run);
    this.writeChain = result.then(() => undefined, () => undefined);
    return result;
  }

  /**
   * Durably persist a security projection; if the atomic write keeps failing,
   * quarantine the stale raw disk entry so no other process can restore it.
   * Returns true only when the protected projection is durably on disk.
   */
  async flushProtectionOrQuarantine(sessionId: string): Promise<boolean> {
    if (await this.flushSessionNow(sessionId)) return true;
    await this.quarantineStaleDiskSnapshot(sessionId);
    return false;
  }

  private async persist(
    snapshot: DaemonHistorySnapshot,
    json: string,
    version?: number,
    versionRecord?: { value: number },
  ): Promise<boolean> {
    const sessionId = snapshot.binding.sessionId;
    if (version !== undefined && !this.canPersistVersion(sessionId, version, versionRecord)) return false;
    const bytes = Buffer.byteLength(json, 'utf8');
    if (bytes > this.sessionMaxBytes || bytes > this.diskMaxBytes) return false;
    await this.ensureIndex();
    if (version !== undefined && !this.canPersistVersion(sessionId, version, versionRecord)) return false;
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    await this.evictDisk({ sessionId, bytes });
    if (version !== undefined && !this.canPersistVersion(sessionId, version, versionRecord)) return false;
    await atomicWriteFile(join(this.directory, this.fileFor(sessionId)), json, {
      mode: 0o600,
      followTargetSymlink: false,
    });
    const previous = this.disk.get(sessionId);
    if (previous) this.diskBytes -= previous.bytes;
    this.disk.delete(sessionId);
    this.disk.set(sessionId, {
      file: this.fileFor(sessionId),
      bytes,
      savedAt: snapshot.savedAt,
    });
    this.diskBytes += bytes;
    // If a quarantine raced while atomicWriteFile was in flight, never clear
    // the quarantine registry or sidecar marker; the serialized quarantine step
    // queued next on writeChain will isolate this file.
    if (version !== undefined && this.isQuarantinedVersion(sessionId, version)) {
      return false;
    }
    // A successful durable write supersedes any prior quarantine of this session.
    this.quarantinedVersions.delete(sessionId);
    quarantinedDiskKeys.delete(quarantineRegistryKey(this.directory, sessionId));
    await fs.unlink(this.quarantineMarkerPath(sessionId)).catch(() => { /* absent */ });
    return true;
  }

  private async evictDisk(incoming?: { sessionId: string; bytes: number }): Promise<void> {
    for (const [sessionId, entry] of [...this.disk]) {
      if (this.isExpired(entry.savedAt)) await this.removeDisk(sessionId);
    }
    const projectedBytes = () => {
      const previous = incoming ? this.disk.get(incoming.sessionId)?.bytes ?? 0 : 0;
      return this.diskBytes - previous + (incoming?.bytes ?? 0);
    };
    const projectedCount = () => this.disk.size + (incoming && !this.disk.has(incoming.sessionId) ? 1 : 0);
    while (projectedBytes() > this.diskMaxBytes || projectedCount() > DAEMON_HISTORY_MAX_SESSIONS) {
      const oldest = [...this.disk.entries()]
        .filter(([sessionId]) => sessionId !== incoming?.sessionId)[0];
      if (!oldest) {
        if (incoming) throw new Error('history_cache_capacity_unavailable');
        break;
      }
      await this.removeDisk(oldest[0]);
    }
  }

  private promoteDisk(sessionId: string): void {
    const entry = this.disk.get(sessionId);
    if (!entry) return;
    this.disk.delete(sessionId);
    this.disk.set(sessionId, entry);
  }

  private async removeDisk(sessionId: string): Promise<void> {
    const entry = this.disk.get(sessionId);
    if (!entry) return;
    try {
      await fs.unlink(join(this.directory, entry.file));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    this.disk.delete(sessionId);
    this.diskBytes = Math.max(0, this.diskBytes - entry.bytes);
  }
}

let daemonSessionHistoryCacheInstance: DaemonSessionHistoryCache | undefined;

/**
 * Process-wide quarantine registry keyed by `directory\0sessionId`. Covers a
 * second DaemonSessionHistoryCache instance in the same process when the stale
 * raw snapshot could neither be atomically overwritten nor unlinked. A durable
 * sidecar marker backs this across restarts (see quarantineMarkerPath).
 */
const quarantinedDiskKeys = new Set<string>();
function quarantineRegistryKey(directory: string, sessionId: string): string {
  return `${directory}\u0000${sessionId}`;
}

// Lazily constructed on first use: reading `config.session.dataDir` at module
// evaluation would run before test config mocks initialize their dataDir and
// before config is ready in some import graphs (TDZ). Request time is always
// after configuration is loaded.
export function getDaemonSessionHistoryCache(): DaemonSessionHistoryCache {
  if (!daemonSessionHistoryCacheInstance) {
    daemonSessionHistoryCacheInstance = new DaemonSessionHistoryCache({
      directory: join(config.session.dataDir, 'dashboard-history-v1'),
    });
  }
  return daemonSessionHistoryCacheInstance;
}
