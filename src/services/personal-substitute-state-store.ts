import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { config } from '../config.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { outputDeliveryJournal } from './output-delivery-journal.js';
import { resolvePostBody } from '../im/lark/message-parser.js';
import { personalCardFingerprint, storedCardFingerprint } from './personal-substitute-card-echo.js';
import { ownerMarkdownTextPostNodes } from '../core/owner-send-markdown-post.js';
import {
  isOwnerSendEvidenceTransactionCommitted,
  prepareOwnerSendEvidenceTransaction,
} from './owner-send-evidence-transaction.js';

type OwnerOutboundEntry = {
  chatIds: string[];
  msgType: 'text' | 'post' | 'interactive';
  contentKey: string;
  owner?: { openId?: string; unionId?: string };
  /** Explicit frozen identity aliases for a trusted signature bot. */
  mentionAliases?: Record<string, string[]>;
  createdAt: number;
  /** Per-attempt write marker used strictly for safe pre-POST rollback. */
  attemptId?: string;
  /** Undefined is legacy committed evidence; false is invisible until durable commit. */
  committed?: boolean;
  transactionId?: string;
};

export interface OwnerOutboundRollbackHandle {
  readonly larkAppId: string;
  readonly clientRequestId: string;
  readonly attemptId: string;
  readonly storePath: string;
  readonly entryKey: string;
  readonly entry: OwnerOutboundEntry;
  readonly previousEntry?: OwnerOutboundEntry;
  readonly evictedEntries?: Array<readonly [string, OwnerOutboundEntry]>;
}

function outboundEntryKey(clientRequestId: string, attemptId: string): string {
  return `${clientRequestId}\0${attemptId}`;
}

function outboundKeyBelongsToRequest(key: string, clientRequestId: string): boolean {
  return key === clientRequestId || key.startsWith(`${clientRequestId}\0`);
}

function outboundRequestIdForKey(key: string): string {
  return key.split('\0', 1)[0]!;
}

type OwnerPresenceObservation = {
  at: number;
  previous?: number;
};

type Store = {
  schemaVersion: 1;
  paused: Record<string, string[]>;
  ownerSpokeAt: Record<string, Record<string, number>>;
  ownerMessages: Record<string, Record<string, { chatId: string; chatIds?: string[]; sentAt: number }>>;
  /** Durable per-message previous presence for native-group admission retries. */
  ownerPresence: Record<string, Record<string, Record<string, OwnerPresenceObservation>>>;
  /** Exact pre-POST owner answer evidence, partitioned by Bot and request. */
  ownerOutbox: Record<string, Record<string, OwnerOutboundEntry>>;
};

const EMPTY: Store = {
  schemaVersion: 1,
  paused: {},
  ownerSpokeAt: {},
  ownerMessages: {},
  ownerPresence: {},
  ownerOutbox: {},
};
const MAX_PRESENCE_CHATS_PER_BOT = 2_048;
const MAX_OWNER_MESSAGES_PER_BOT = 2_048;
const PRESENCE_RETENTION_MS = 8 * 24 * 60 * 60 * 1000;
const OWNER_MESSAGE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const lastValid = new Map<string, Store>();
type PendingOwnerMessageBatch = {
  larkAppId: string;
  chatIds: string[];
  messageIds: string[];
  sentAt: number;
  clientRequestId?: string;
  keys: string[];
};
const pendingOwnerMessages = new Map<string, PendingOwnerMessageBatch>();
// A content-free WS placeholder can arrive while the same process is still
// waiting for its bounded HTTP request. Wait only for matching active sends.
const activeCardPosts = new Map<string, Promise<void>>();
const activeCardKey = (appId: string, requestId: string) => JSON.stringify([filePath(), appId, requestId]);

export function beginPersonalCardPost(appId: string, requestId: string): () => void {
  const key = activeCardKey(appId, requestId);
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  activeCardPosts.set(key, pending);
  return () => {
    if (activeCardPosts.get(key) === pending) activeCardPosts.delete(key);
    finish();
  };
}
const MAX_PENDING_OWNER_MESSAGES = 4_096;
const MAX_OWNER_OUTBOX_ENTRIES = 32;
// Match the provider echo by its original event time, not by how long a stale
// disk entry happens to survive. Delayed replays still match; later hand-written
// copies do not. Lark create_time and Date.now() are both milliseconds. Only a
// small backwards clock-skew tolerance is allowed; older messages are not echoes.
const OWNER_OUTBOX_EVENT_WINDOW_MS = 15 * 60_000;
const OWNER_OUTBOX_CLOCK_SKEW_MS = 30_000;

function ownerMessageKey(larkAppId: string, chatId: string, messageId: string): string {
  return `${larkAppId}\0${chatId}\0${messageId}`;
}

function filePath(): string {
  return join(config.session.dataDir, 'personal-substitute-state.json');
}

function normalize(raw: unknown): Store {
  const invalid = () => { throw new Error('invalid_personal_substitute_state'); };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid();
  const record = raw as Record<string, unknown>;
  if (record.schemaVersion !== undefined && record.schemaVersion !== 1) invalid();
  if (record.paused !== undefined) {
    if (!record.paused || typeof record.paused !== 'object' || Array.isArray(record.paused)) invalid();
    for (const chats of Object.values(record.paused as Record<string, unknown>)) {
      if (!Array.isArray(chats) || chats.some(chat => typeof chat !== 'string' || !chat.trim())) invalid();
    }
  }
  if (record.ownerSpokeAt !== undefined) {
    if (!record.ownerSpokeAt || typeof record.ownerSpokeAt !== 'object' || Array.isArray(record.ownerSpokeAt)) invalid();
    for (const chats of Object.values(record.ownerSpokeAt as Record<string, unknown>)) {
      if (!chats || typeof chats !== 'object' || Array.isArray(chats)) invalid();
      for (const timestamp of Object.values(chats as Record<string, unknown>)) {
        if (typeof timestamp !== 'number' || !Number.isSafeInteger(timestamp) || timestamp < 0) invalid();
      }
    }
  }
  if (record.ownerMessages !== undefined) {
    if (!record.ownerMessages || typeof record.ownerMessages !== 'object' || Array.isArray(record.ownerMessages)) invalid();
    for (const messages of Object.values(record.ownerMessages as Record<string, unknown>)) {
      if (!messages || typeof messages !== 'object' || Array.isArray(messages)) invalid();
      for (const value of Object.values(messages as Record<string, unknown>)) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
        const entry = value as Record<string, unknown>;
        if (typeof entry.chatId !== 'string' || !entry.chatId
            || (entry.chatIds !== undefined && (!Array.isArray(entry.chatIds)
              || entry.chatIds.some(chatId => typeof chatId !== 'string' || !chatId)))
            || typeof entry.sentAt !== 'number' || !Number.isSafeInteger(entry.sentAt) || entry.sentAt < 0) invalid();
      }
    }
  }
  const paused: Store['paused'] = {};
  const ownerSpokeAt: Store['ownerSpokeAt'] = {};
  const ownerMessages: Store['ownerMessages'] = {};
  const ownerPresence: Store['ownerPresence'] = {};
  if (record.paused && typeof record.paused === 'object' && !Array.isArray(record.paused)) {
    for (const [appId, chats] of Object.entries(record.paused)) {
      if (!appId || !Array.isArray(chats)) continue;
      const ids = [...new Set(chats.filter((chat): chat is string => typeof chat === 'string' && !!chat.trim()).map(chat => chat.trim()))];
      if (ids.length) paused[appId] = ids;
    }
  }
  if (record.ownerSpokeAt && typeof record.ownerSpokeAt === 'object' && !Array.isArray(record.ownerSpokeAt)) {
    for (const [appId, chats] of Object.entries(record.ownerSpokeAt)) {
      if (!appId || !chats || typeof chats !== 'object' || Array.isArray(chats)) continue;
      const entries = Object.entries(chats).filter((entry): entry is [string, number] =>
        !!entry[0] && typeof entry[1] === 'number' && Number.isSafeInteger(entry[1]) && entry[1] >= 0);
      if (entries.length) ownerSpokeAt[appId] = Object.fromEntries(entries);
    }
  }
  if (record.ownerMessages && typeof record.ownerMessages === 'object' && !Array.isArray(record.ownerMessages)) {
    for (const [appId, messages] of Object.entries(record.ownerMessages)) {
      if (!appId || !messages || typeof messages !== 'object' || Array.isArray(messages)) continue;
      const entries = Object.entries(messages).flatMap(([messageId, value]) => {
        if (!messageId || !value || typeof value !== 'object' || Array.isArray(value)) return [];
        const entry = value as Record<string, unknown>;
        if (typeof entry.chatId !== 'string' || !entry.chatId
          || typeof entry.sentAt !== 'number' || !Number.isSafeInteger(entry.sentAt) || entry.sentAt < 0) return [];
        const chatIds = [...new Set([
          entry.chatId,
          ...(Array.isArray(entry.chatIds)
            ? entry.chatIds.filter((chatId): chatId is string => typeof chatId === 'string' && !!chatId)
            : []),
        ])];
        return [[messageId, {
          chatId: entry.chatId,
          ...(chatIds.length > 1 ? { chatIds } : {}),
          sentAt: entry.sentAt,
        }] as const];
      });
      if (entries.length) ownerMessages[appId] = Object.fromEntries(entries);
    }
  }
  if (record.ownerPresence !== undefined) {
    if (!record.ownerPresence || typeof record.ownerPresence !== 'object' || Array.isArray(record.ownerPresence)) {
      invalid();
    }
    for (const [appId, chats] of Object.entries(record.ownerPresence as Record<string, unknown>)) {
      if (!appId || !chats || typeof chats !== 'object' || Array.isArray(chats)) continue;
      for (const [chatId, messages] of Object.entries(chats as Record<string, unknown>)) {
        if (!chatId || !messages || typeof messages !== 'object' || Array.isArray(messages)) continue;
        for (const [messageId, value] of Object.entries(messages as Record<string, unknown>)) {
          if (!messageId || !value || typeof value !== 'object' || Array.isArray(value)) continue;
          const entry = value as Record<string, unknown>;
          if (typeof entry.at !== 'number' || !Number.isSafeInteger(entry.at) || entry.at < 0) continue;
          const previous = entry.previous;
          if (previous !== undefined
            && (typeof previous !== 'number' || !Number.isSafeInteger(previous) || previous < 0)) continue;
          const appChat = ownerPresence[appId] ??= {};
          const chatMessages = appChat[chatId] ??= {};
          chatMessages[messageId] = {
            at: entry.at,
            ...(previous === undefined ? {} : { previous }),
          };
        }
      }
    }
  }
  const ownerOutbox: Store['ownerOutbox'] = {};
  if (record.ownerOutbox !== undefined) {
    if (!record.ownerOutbox || typeof record.ownerOutbox !== 'object' || Array.isArray(record.ownerOutbox)) invalid();
    for (const [appId, requests] of Object.entries(record.ownerOutbox as Record<string, unknown>)) {
      if (!appId || !requests || typeof requests !== 'object' || Array.isArray(requests)) invalid();
      for (const [clientRequestId, value] of Object.entries(requests as Record<string, unknown>)) {
        // Echo evidence is best-effort and TTL-bounded: one unusable entry
        // (empty key/chat ids, wrong shape) must not make pause/spoke state
        // unreadable for the whole process. Drop just that entry on read.
        if (!clientRequestId || !value || typeof value !== 'object' || Array.isArray(value)) continue;
        const entry = value as Record<string, unknown>;
        if (!Array.isArray(entry.chatIds) || entry.chatIds.length === 0
          || entry.chatIds.some(chatId => typeof chatId !== 'string' || !chatId.trim())
          || (entry.msgType !== 'text' && entry.msgType !== 'post' && entry.msgType !== 'interactive')
          || typeof entry.contentKey !== 'string'
          || typeof entry.createdAt !== 'number' || !Number.isSafeInteger(entry.createdAt) || entry.createdAt < 0
          || (entry.committed !== undefined && typeof entry.committed !== 'boolean')
          || (entry.transactionId !== undefined && (typeof entry.transactionId !== 'string'
            || !/^[A-Za-z0-9_-]{8,64}$/.test(entry.transactionId)))) {
          continue;
        }
        const chatIds = [...new Set<string>((entry.chatIds as string[]).map(chatId => chatId.trim()))];
        let owner: OwnerOutboundEntry['owner'];
        if (entry.owner !== undefined) {
          if (!entry.owner || typeof entry.owner !== 'object' || Array.isArray(entry.owner)) continue;
          const source = entry.owner as Record<string, unknown>;
          if ((source.openId !== undefined && typeof source.openId !== 'string')
            || (source.unionId !== undefined && typeof source.unionId !== 'string')) continue;
          owner = {
            ...(typeof source.openId === 'string' ? { openId: source.openId } : {}),
            ...(typeof source.unionId === 'string' ? { unionId: source.unionId } : {}),
          };
        }
        if (entry.msgType === 'interactive') {
          try { if (!storedCardFingerprint(JSON.parse(entry.contentKey as string))) continue; }
          catch { continue; }
        }
        let mentionAliases: Record<string, string[]> | undefined;
        try {
          mentionAliases = normalizeMentionAliases(entry.mentionAliases);
        } catch {
          // A malformed alias map can never be used for identity matching.
          // Drop the whole entry rather than stripping aliases and keeping an
          // entry whose mention identity is unverifiable; the throw must not
          // abort normalization of the remaining paused/outbox state.
          continue;
        }
        const attemptId = typeof entry.attemptId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(entry.attemptId)
          ? entry.attemptId
          : undefined;
        (ownerOutbox[appId] ??= {})[clientRequestId] = {
          chatIds, msgType: entry.msgType as OwnerOutboundEntry['msgType'], contentKey: entry.contentKey as string,
          ...(owner ? { owner } : {}), ...(mentionAliases ? { mentionAliases } : {}),
          createdAt: entry.createdAt as number,
          ...(attemptId ? { attemptId } : {}),
          ...(typeof entry.committed === 'boolean' ? { committed: entry.committed as boolean } : {}),
          ...(typeof entry.transactionId === 'string' ? { transactionId: entry.transactionId as string } : {}),
        };
      }
    }
  }
  return { schemaVersion: 1, paused, ownerSpokeAt, ownerMessages, ownerPresence, ownerOutbox };
}

function readStore(): Store {
  const path = filePath();
  try {
    const value = normalize(JSON.parse(readFileSync(path, 'utf-8')));
    lastValid.set(path, structuredClone(value));
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      const cached = lastValid.get(path);
      return cached ? structuredClone(cached) : structuredClone(EMPTY);
    }
    const cached = lastValid.get(path);
    if (cached) return structuredClone(cached);
    // A cold process cannot prove that an existing malformed/unreadable store
    // was unpaused. Fail the personal route instead of manufacturing EMPTY.
    throw new Error('personal_substitute_state_unavailable', { cause: error });
  }
}

function writeStore(path: string, store: Store, durable: boolean): void {
  atomicWriteFileSync(path, JSON.stringify(store, null, 2) + '\n', { mode: 0o600, durable });
  lastValid.set(path, structuredClone(store));
}

function mutate<T>(fn: (store: Store) => T, durable = false): T {
  const path = filePath();
  mkdirSync(dirname(path), { recursive: true });
  return withFileLockSync(path, () => {
    const store = readStore();
    const result = fn(store);
    writeStore(path, store, durable);
    return result;
  });
}

export function isPersonalSubstituteChatPaused(larkAppId: string, chatId: string): boolean {
  return readStore().paused[larkAppId]?.includes(chatId) ?? false;
}

export function setPersonalSubstituteChatPaused(larkAppId: string, chatId: string, paused: boolean): void {
  mutate(store => {
    const chats = new Set(store.paused[larkAppId] ?? []);
    if (paused) chats.add(chatId);
    else chats.delete(chatId);
    if (chats.size) store.paused[larkAppId] = [...chats].sort();
    else delete store.paused[larkAppId];
  });
}

/** Record the original event creation time (clamped to observation time), so a
 * durable replay of an old owner message cannot start a fresh silence window. */
export function notePersonalSubstituteOwnerSpoke(
  larkAppId: string,
  chatId: string,
  eventAt: number,
  now = Date.now(),
): void {
  notePersonalSubstituteOwnerSpokeAliases(larkAppId, [chatId], eventAt, now);
}

function applyOwnerSpokeAliases(
  store: Store,
  larkAppId: string,
  chatIds: readonly string[],
  at: number,
  now: number,
): void {
  const byBot = store.ownerSpokeAt[larkAppId] ?? {};
  for (const chatId of chatIds) {
    if ((byBot[chatId] ?? -1) < at) byBot[chatId] = at;
  }
  const entries = Object.entries(byBot)
    .filter(([, timestamp]) => now - timestamp <= PRESENCE_RETENTION_MS)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_PRESENCE_CHATS_PER_BOT);
  if (entries.length) store.ownerSpokeAt[larkAppId] = Object.fromEntries(entries);
  else delete store.ownerSpokeAt[larkAppId];
}

function applyPresenceObservation(
  store: Store,
  larkAppId: string,
  chatIds: readonly string[],
  messageId: string,
  at: number,
  previous: number | undefined,
  now: number,
): void {
  const cutoff = now - PRESENCE_RETENTION_MS;
  const byApp = store.ownerPresence[larkAppId] ??= {};

  // Apply TTL and per-chat message caps to every chat, not only the chat being
  // written, so inactive chats cannot accumulate unbounded state.
  for (const [chatId, messages] of Object.entries(byApp)) {
    const entries = Object.entries(messages)
      .filter(([, entry]) => entry.at >= cutoff)
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, MAX_OWNER_MESSAGES_PER_BOT);
    if (entries.length) byApp[chatId] = Object.fromEntries(entries);
    else delete byApp[chatId];
  }

  for (const chatId of chatIds) {
    const messages = byApp[chatId] ??= {};
    // The first attempt owns the original previous timestamp. Retries must
    // not replace it with the timestamp written by this message itself.
    if (!messages[messageId]) {
      messages[messageId] = {
        at,
        ...(previous === undefined ? {} : { previous }),
      };
    }
    const entries = Object.entries(messages)
      .filter(([, entry]) => entry.at >= cutoff)
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, MAX_OWNER_MESSAGES_PER_BOT);
    byApp[chatId] = Object.fromEntries(entries);
  }

  const chatRank = Object.entries(byApp)
    .map(([chatId, messages]) => [chatId, Math.max(...Object.values(messages).map(entry => entry.at))] as const)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_PRESENCE_CHATS_PER_BOT);
  const retainedChats = new Set(chatRank.map(([chatId]) => chatId));
  for (const chatId of Object.keys(byApp)) {
    if (!retainedChats.has(chatId)) delete byApp[chatId];
  }
}

/** Freeze every alias before one store mutation. A retry must never observe the
 * current event's timestamp on only a subset of its authenticated chat aliases. */
export function notePersonalSubstituteOwnerSpokeAliases(
  larkAppId: string,
  chatIds: readonly string[],
  eventAt: number,
  now = Date.now(),
): void {
  const at = Math.max(0, Math.min(now, Number.isSafeInteger(eventAt) ? eventAt : now));
  const chats = [...new Set(chatIds.filter(Boolean))];
  if (chats.length === 0) return;
  mutate(store => applyOwnerSpokeAliases(store, larkAppId, chats, at, now));
}

export function personalSubstituteOwnerSpokeAt(larkAppId: string, chatId: string): number | undefined {
  return readStore().ownerSpokeAt[larkAppId]?.[chatId];
}

export function getPersonalSubstituteOwnerPresenceObservation(
  larkAppId: string,
  chatIds: readonly string[],
  messageId: string,
): OwnerPresenceObservation | undefined {
  if (!messageId) return undefined;
  const byChat = readStore().ownerPresence[larkAppId];
  for (const chatId of chatIds) {
    const entry = byChat?.[chatId]?.[messageId];
    if (entry) return { ...entry };
  }
  return undefined;
}

export function recordPersonalSubstituteOwnerPresenceObservation(
  larkAppId: string,
  chatIds: readonly string[],
  messageId: string,
  at: number,
  previous?: number,
  now: number = Date.now(),
): void {
  if (!larkAppId || !messageId || !Number.isSafeInteger(at) || at < 0) return;
  const chats = [...new Set(chatIds.filter(Boolean))];
  if (chats.length === 0) return;
  mutate(store => applyPresenceObservation(store, larkAppId, chats, messageId, at, previous, now));
}

/** Update latest presence and the retry observation in one durable write. */
export function notePersonalSubstituteOwnerSpokeWithPresenceObservation(
  larkAppId: string,
  chatIds: readonly string[],
  messageId: string,
  eventAt: number,
  previous: number | undefined,
  now: number = Date.now(),
): void {
  const at = Math.max(0, Math.min(now, Number.isSafeInteger(eventAt) ? eventAt : now));
  const chats = [...new Set(chatIds.filter(Boolean))];
  if (chats.length === 0 || !messageId) return;
  mutate(store => {
    applyOwnerSpokeAliases(store, larkAppId, chats, at, now);
    applyPresenceObservation(store, larkAppId, chats, messageId, at, previous, now);
  });
}

/** Persist the provider-returned message ID after a successful owner send. This
 * remains valid when a later config edit changes the signature. */
function persistPersonalSubstituteOwnerMessageAliases(
  larkAppId: string,
  chatIds: readonly string[],
  messageIds: readonly string[],
  sentAt: number,
  clientRequestId?: string,
): void {
  mutate(store => {
    const messages = store.ownerMessages[larkAppId] ?? {};
    for (const messageId of messageIds) {
      const existing = messages[messageId];
      const aliases = [...new Set([...chatIds, existing?.chatId, ...(existing?.chatIds ?? [])]
        .filter((value): value is string => !!value))];
      messages[messageId] = {
        chatId: aliases[0],
        ...(aliases.length > 1 ? { chatIds: aliases } : {}),
        sentAt,
      };
    }
    const entries = Object.entries(messages)
      .filter(([, entry]) => sentAt - entry.sentAt <= OWNER_MESSAGE_RETENTION_MS)
      .sort((a, b) => b[1].sentAt - a[1].sentAt)
      .slice(0, MAX_OWNER_MESSAGES_PER_BOT);
    store.ownerMessages[larkAppId] = Object.fromEntries(entries);
    if (clientRequestId) {
      const outbox = store.ownerOutbox[larkAppId];
      if (outbox) {
        for (const key of Object.keys(outbox)) {
          if (outboundKeyBelongsToRequest(key, clientRequestId)) delete outbox[key];
        }
        if (Object.keys(outbox).length === 0) delete store.ownerOutbox[larkAppId];
      }
    }
  });
}

function persistPersonalSubstituteOwnerMessage(
  larkAppId: string,
  chatId: string,
  messageId: string,
  sentAt: number,
): void {
  persistPersonalSubstituteOwnerMessageAliases(larkAppId, [chatId], [messageId], sentAt);
}

export function notePersonalSubstituteOwnerMessage(
  larkAppId: string,
  chatId: string,
  messageId: string,
  now = Date.now(),
): void {
  if (!messageId || !chatId) return;
  const key = ownerMessageKey(larkAppId, chatId, messageId);
  // Set the volatile fence BEFORE touching disk. If the write fails, a later
  // inbound echo remains suppressed and its read performs storage-only healing;
  // no provider effect is ever rerun to repair bookkeeping.
  const pending: PendingOwnerMessageBatch = {
    larkAppId, chatIds: [chatId], messageIds: [messageId], sentAt: now, keys: [key],
  };
  pendingOwnerMessages.set(key, pending);
  while (pendingOwnerMessages.size > MAX_PENDING_OWNER_MESSAGES) {
    pendingOwnerMessages.delete(pendingOwnerMessages.keys().next().value!);
  }
  persistPersonalSubstituteOwnerMessage(larkAppId, chatId, messageId, now);
  if (pendingOwnerMessages.get(key) === pending) pendingOwnerMessages.delete(key);
}

export function notePersonalSubstituteOwnerMessageAliases(
  larkAppId: string,
  chatIds: readonly string[],
  messageIds: readonly string[],
  now = Date.now(),
  clientRequestId?: string,
): void {
  const chats = [...new Set(chatIds.filter(Boolean))];
  const messages = [...new Set(messageIds.filter(Boolean))];
  if (!larkAppId || chats.length === 0 || messages.length === 0) return;
  const keys: string[] = [];
  // Fence the complete cross-product before the first disk write. A failure
  // cannot leave a later provider/open alias executable as an unsigned echo.
  for (const chatId of chats) {
    for (const messageId of messages) {
      keys.push(ownerMessageKey(larkAppId, chatId, messageId));
    }
  }
  const pending: PendingOwnerMessageBatch = {
    larkAppId, chatIds: chats, messageIds: messages, sentAt: now, clientRequestId, keys,
  };
  for (const key of keys) pendingOwnerMessages.set(key, pending);
  while (pendingOwnerMessages.size > MAX_PENDING_OWNER_MESSAGES) {
    pendingOwnerMessages.delete(pendingOwnerMessages.keys().next().value!);
  }
  persistPersonalSubstituteOwnerMessageAliases(larkAppId, chats, messages, now, clientRequestId);
  for (const key of keys) {
    if (pendingOwnerMessages.get(key) === pending) pendingOwnerMessages.delete(key);
  }
}

export function isPersonalSubstituteOwnerMessage(
  larkAppId: string,
  chatId: string,
  messageId: string | undefined,
): boolean {
  if (!messageId) return false;
  const key = ownerMessageKey(larkAppId, chatId, messageId);
  const pending = pendingOwnerMessages.get(key);
  if (pending) {
    try {
      // Any observed alias heals the complete original cross-product and clears
      // the shared body fence in the same transaction. A cold process can then
      // suppress every provider/open alias, not only the one that triggered this.
      persistPersonalSubstituteOwnerMessageAliases(
        pending.larkAppId, pending.chatIds, pending.messageIds, pending.sentAt, pending.clientRequestId,
      );
      for (const pendingKey of pending.keys) {
        if (pendingOwnerMessages.get(pendingKey) === pending) pendingOwnerMessages.delete(pendingKey);
      }
    } catch {
      // Keep the volatile fence; a later observation retries storage only.
    }
    return true;
  }
  const persisted = readStore().ownerMessages[larkAppId]?.[messageId];
  if (persisted && (persisted.chatId === chatId || persisted.chatIds?.includes(chatId))) return true;
  const journalPath = join(config.session.dataDir, 'output-delivery-journals', `${larkAppId}.db`);
  if (!existsSync(journalPath)) return false;
  return outputDeliveryJournal(config.session.dataDir, larkAppId).hasDeliveredOwnerMessage(chatId, messageId);
}

type OwnerOutboundMention = {
  key?: unknown;
  id?: unknown;
  open_id?: unknown;
  union_id?: unknown;
  user_id?: unknown;
  app_id?: unknown;
  openId?: unknown;
  unionId?: unknown;
  userId?: unknown;
  appId?: unknown;
};

function mentionIdentityIds(mention: OwnerOutboundMention): string[] {
  const nested = mention.id && typeof mention.id === 'object' && !Array.isArray(mention.id)
    ? mention.id as Record<string, unknown> : undefined;
  return [...new Set([
    typeof mention.id === 'string' ? mention.id : undefined,
    nested?.open_id, nested?.union_id, nested?.user_id, nested?.app_id,
    mention.open_id, mention.union_id, mention.user_id, mention.app_id,
    mention.openId, mention.unionId, mention.userId, mention.appId,
  ].filter((id): id is string => typeof id === 'string' && id.length > 0))].sort();
}

function normalizeMentionAliases(raw: unknown): Record<string, string[]> | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid_owner_mention_aliases');
  const out: Record<string, string[]> = {};
  for (const [id, aliases] of Object.entries(raw)) {
    if (!id || !Array.isArray(aliases) || aliases.some(alias => typeof alias !== 'string' || !alias)) {
      throw new Error('invalid_owner_mention_aliases');
    }
    const normalized = [...new Set(aliases as string[])].sort();
    if (normalized.length) out[id] = normalized;
  }
  return Object.keys(out).length ? out : undefined;
}

function canonicalOutboundValue(value: unknown, mentions: readonly OwnerOutboundMention[]): unknown {
  if (Array.isArray(value)) return value.map(item => canonicalOutboundValue(item, mentions));
  if (!value || typeof value !== 'object') return value;
  let record = value as Record<string, unknown>;
  const nodeTag = record.tag;
  if (nodeTag === 'text' && typeof record.text === 'string') {
    // A safely neutralized literal at tag and its provider-decoded visible text
    // are the same evidence value; neither becomes an at identity here.
    const text = record.text
      .replace(/&lt;(\/?at\b[^>]*?)&gt;/gi, (_match, tag) => `<${tag}>`)
      .replace(/&lt;(?=\/?at\b)/gi, '<');
    record = { ...record, text };
  } else if (nodeTag === 'md' && typeof record.text === 'string') {
    // #6183 emits the signature as a quote md node. Lark GET exposes the same
    // visible text in a text node, dropping both the md tag and quote markers.
    record = { ...record, tag: 'text', text: record.text.replace(/^> ?/gm, '') };
  } else if (nodeTag === 'at' && typeof record.user_id === 'string'
      && /^@_user_\d+$/.test(record.user_id)) {
    // GET may replace a real at identity by its mention key. Retain every stable
    // ID associated with that exact key; matching below still requires the
    // outbound ID to be present, never merely a display-name or placeholder hit.
    const mention = mentions.find(item => item?.key === record.user_id);
    record = { ...record, user_id: mention ? mentionIdentityIds(mention) : [] };
  }
  return Object.fromEntries(Object.entries(record)
    .filter(([key, item]) => !(nodeTag === 'at' && key === 'user_name')
      && !(key === 'style' && Array.isArray(item) && item.length === 0)
      && key !== 'un_escape')
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, item]) => [key, canonicalOutboundValue(item, mentions)]));
}

const OUTBOUND_MD_AT_RE = /<at\b[^>]*\buser_id\s*=\s*(?:"([A-Za-z0-9_-]{1,128})"|'([A-Za-z0-9_-]{1,128})')[^>]*>[^<]*<\/at>/gi;

function canonicalOutboundNode(node: unknown, mentions: readonly OwnerOutboundMention[]): unknown[] {
  if (!node || typeof node !== 'object' || (node as Record<string, unknown>).tag !== 'md'
      || typeof (node as Record<string, unknown>).text !== 'string') {
    return [canonicalOutboundValue(node, mentions)];
  }
  const text = (node as Record<string, unknown>).text as string;
  const visible = text.replace(/^> ?/gm, '');
  const nodes: unknown[] = [];
  let cursor = 0;
  for (const match of visible.matchAll(OUTBOUND_MD_AT_RE)) {
    const id = match[1] ?? match[2];
    if (!id) continue;
    const before = visible.slice(cursor, match.index);
    if (before) nodes.push(...ownerMarkdownTextPostNodes(before));
    nodes.push({ tag: 'at', user_id: id });
    cursor = match.index + match[0].length;
  }
  const tail = visible.slice(cursor);
  if (tail) nodes.push(...ownerMarkdownTextPostNodes(tail));
  return nodes.length ? nodes : [{ tag: 'text', text: visible }];
}

function ownerOutboundProjection(msgType: string, content: string, mentions: readonly OwnerOutboundMention[] = []): unknown {
  const parsed = JSON.parse(content);
  if (msgType === 'text') return parsed.text ?? '';
  // Use the exact inbound body precedence (top-level content before language
  // wrappers). content_v2 is deliberately not a second routable body.
  const body = resolvePostBody(parsed);
  const visibleContent = body.content.map((row, rowIndex) => {
    if (!Array.isArray(row)) return canonicalOutboundValue(row, mentions);
    const signatureRow = rowIndex === body.content.length - 1;
    let quotedSignature = false;
    let lineStart = true;
    return row.flatMap(node => {
      if (!signatureRow || !node || typeof node !== 'object'
          || (node as Record<string, unknown>).tag !== 'text'
          || typeof (node as Record<string, unknown>).text !== 'string') {
        if (node && typeof node === 'object') lineStart = false;
        return canonicalOutboundNode(node, mentions);
      }
      let text = (node as Record<string, unknown>).text as string;
      if (lineStart && /^> ?/.test(text)) quotedSignature = true;
      if (quotedSignature) text = (lineStart ? text.replace(/^> ?/, '') : text).replace(/\n> ?/g, '\n');
      lineStart = text.endsWith('\n') || (!text && lineStart);
      if (signatureRow && !text) return [];
      return [canonicalOutboundValue({ ...node, text }, mentions)];
    });
  });
  return canonicalOutboundValue({ title: body.title, content: visibleContent }, mentions);
}

function ownerOutboundContentKey(msgType: string, content: string): string {
  return JSON.stringify(ownerOutboundProjection(msgType, content));
}

function ownerOutboundValueMatches(
  expected: unknown,
  actual: unknown,
  mentionAliases: Record<string, string[]> | undefined,
): boolean {
  if (expected === actual) return true;
  if (Array.isArray(expected) || Array.isArray(actual)) {
    return Array.isArray(expected) && Array.isArray(actual) && expected.length === actual.length
      && expected.every((item, index) => ownerOutboundValueMatches(item, actual[index], mentionAliases));
  }
  if (!expected || !actual || typeof expected !== 'object' || typeof actual !== 'object') return false;
  const left = expected as Record<string, unknown>;
  const right = actual as Record<string, unknown>;
  if (left.tag === 'at' && right.tag === 'at') {
    const expectedId = left.user_id;
    const actualId = right.user_id;
    const acceptedIds = typeof expectedId === 'string'
      ? [expectedId, ...(mentionAliases?.[expectedId] ?? [])] : [];
    const identityMatches = typeof actualId === 'string'
      ? acceptedIds.includes(actualId)
      : Array.isArray(actualId) && actualId.some(id => typeof id === 'string' && acceptedIds.includes(id));
    if (!identityMatches) return false;
    const leftKeys = Object.keys(left).filter(key => key !== 'user_id').sort();
    const rightKeys = Object.keys(right).filter(key => key !== 'user_id').sort();
    return leftKeys.length === rightKeys.length
      && leftKeys.every((key, index) => key === rightKeys[index]
        && ownerOutboundValueMatches(left[key], right[key], mentionAliases));
  }
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  return leftKeys.length === rightKeys.length
    && leftKeys.every((key, index) => key === rightKeys[index]
      && ownerOutboundValueMatches(left[key], right[key], mentionAliases));
}

function ownerOutboundStoredContentMatches(
  contentKey: string,
  inbound: unknown,
  mentionAliases?: Record<string, string[]>,
): boolean {
  try { return ownerOutboundValueMatches(JSON.parse(contentKey), inbound, mentionAliases); }
  catch { return false; }
}

export function personalCardEvidence(content: string, ownerOpenId?: string, chatIds?: readonly string[]): string | undefined {
  if (!ownerOpenId || !chatIds?.some(Boolean)) return;
  try {
    const card = personalCardFingerprint(content);
    if (storedCardFingerprint(card)) return JSON.stringify(card);
  } catch { /* Malformed card candidates must fall back before the claim. */ }
  return;
}

/** Persist the exact provider-bound body before the first POST. This closes the
 * receive-event-beats-receipt window without depending on a later message ID. */
export function notePersonalSubstituteOwnerOutbound(
  larkAppId: string,
  clientRequestId: string,
  msgType: OwnerOutboundEntry['msgType'],
  content: string,
  chatIds: readonly string[],
  owner?: { openId?: string; unionId?: string },
  now = Date.now(),
  mentionAliases?: Record<string, readonly string[]>,
  transactionId?: string,
): OwnerOutboundRollbackHandle | undefined {
  if (!larkAppId || !clientRequestId || !clientRequestId.trim()) return undefined;
  const normalizedChatIds = [...new Set(
    (chatIds ?? [])
      .filter((chatId): chatId is string => typeof chatId === 'string' && chatId.trim().length > 0)
      .map(chatId => chatId.trim()),
  )];
  if (normalizedChatIds.length === 0) return undefined;
  const card = msgType === 'interactive' ? personalCardEvidence(content, owner?.openId, normalizedChatIds) : undefined;
  if (msgType === 'interactive' && !card) throw new Error('invalid_card_evidence');
  const contentKey = card ?? ownerOutboundContentKey(msgType, content);
  const normalizedAliases = normalizeMentionAliases(mentionAliases);
  const attemptId = randomBytes(8).toString('hex');
  const currentStorePath = filePath();
  const entryKey = outboundEntryKey(clientRequestId, attemptId);
  const evictedEntries: Array<readonly [string, OwnerOutboundEntry]> = [];
  const writtenEntry: OwnerOutboundEntry = {
    chatIds: normalizedChatIds, msgType, contentKey,
    ...(owner ? { owner } : {}), ...(normalizedAliases ? { mentionAliases: normalizedAliases } : {}),
    createdAt: now,
    attemptId,
    committed: false,
    ...(transactionId ? { transactionId } : {}),
  };
  prepareOwnerSendEvidenceTransaction(transactionId);
  mutate(store => {
    const outbox = store.ownerOutbox[larkAppId] ??= {};
    const limit = msgType === 'interactive' ? MAX_OWNER_MESSAGES_PER_BOT : MAX_OWNER_OUTBOX_ENTRIES;
    const liveCount = Object.values(outbox)
      .filter(entry => entry.msgType === msgType && entry.committed === false).length;
    if (liveCount + 1 > limit) throw new Error('outbox_capacity_exceeded');
    outbox[entryKey] = writtenEntry;

    for (const interactive of [false, true]) {
      const typeLimit = interactive ? MAX_OWNER_MESSAGES_PER_BOT : MAX_OWNER_OUTBOX_ENTRIES;
      const entries = Object.entries(outbox)
        .filter(([, entry]) => (entry.msgType === 'interactive') === interactive);
      const live = entries.filter(([, entry]) => entry.committed === false);
      const committed = entries.filter(([, entry]) => entry.committed !== false)
        .reverse().sort((a, b) => b[1].createdAt - a[1].createdAt);
      if (live.length > typeLimit) throw new Error('outbox_capacity_exceeded');
      const kept = [...live, ...committed].slice(0, typeLimit);
      const keptKeys = new Set(kept.map(([key]) => key));
      if (!interactive) {
        for (const [key, entry] of committed) {
          if (!keptKeys.has(key)) evictedEntries.push([key, structuredClone(entry)]);
        }
      }
      for (const [key] of entries) delete outbox[key];
      for (const [key, entry] of kept.reverse()) outbox[key] = entry;
    }
    if (outbox[entryKey]?.attemptId !== attemptId) throw new Error('outbox_capacity_exceeded');
  }, !!card);
  return {
    larkAppId,
    clientRequestId,
    attemptId,
    storePath: currentStorePath,
    entryKey,
    entry: structuredClone(writtenEntry),
    ...(evictedEntries.length > 0 ? { evictedEntries } : {}),
  };
}

/** Persist the committed-before-POST marker. False means the caller must not POST. */
export function commitPersonalSubstituteOwnerOutbound(
  handle: OwnerOutboundRollbackHandle | undefined,
): boolean {
  if (!handle) return true;
  try {
    if (!existsSync(handle.storePath)) return false;
    withFileLockSync(handle.storePath, () => {
      const store = readStore();
      const current = store.ownerOutbox[handle.larkAppId]?.[handle.entryKey];
      if (!current || current.attemptId !== handle.attemptId) throw new Error('outbox_attempt_missing');
      current.committed = true;
      writeStore(handle.storePath, store, handle.entry.msgType === 'interactive');
    });
    return true;
  } catch {
    return false;
  }
}

/** Delete only this attempt and restore committed entries evicted by its admission. */
export function rollbackPersonalSubstituteOwnerOutbound(
  handle: OwnerOutboundRollbackHandle | undefined,
  now = Date.now(),
): void {
  if (!handle) return;
  try {
    const path = handle.storePath;
    if (!existsSync(path)) return;
    withFileLockSync(path, () => {
      const store = readStore();
      const outbox = store.ownerOutbox[handle.larkAppId] ??= {};
      if (outbox[handle.entryKey]?.attemptId === handle.attemptId) delete outbox[handle.entryKey];
      let nonCardCount = Object.values(outbox).filter(e => e.msgType !== 'interactive').length;
      for (const [evKey, evEntry] of handle.evictedEntries ?? []) {
        if (nonCardCount >= MAX_OWNER_OUTBOX_ENTRIES) break;
        if (outbox[evKey]) continue;
        if (now - evEntry.createdAt > OWNER_OUTBOX_EVENT_WINDOW_MS) continue;
        outbox[evKey] = structuredClone(evEntry);
        nonCardCount += 1;
      }
      if (Object.keys(outbox).length === 0) delete store.ownerOutbox[handle.larkAppId];
      writeStore(path, store, false);
    });
  } catch {
    // Best-effort cleanup must never mask the primary pre-POST failure.
  }
}

type EchoMessage = {
  message_type?: string; msg_type?: string; chat_id: string; content: string; create_time?: string;
  mentions?: readonly OwnerOutboundMention[];
};
type EchoSender = { sender_type?: string; sender_id?: { open_id?: string; union_id?: string } };

/** A placeholder is a reason to check the provider's exact message detail,
 * never evidence to silence an event. Recheck the receipt after any await. */
export function personalCardEchoStatus(
  larkAppId: string, message: EchoMessage, sender: EchoSender,
): 'match' | { pending: Promise<void>[] } | undefined {
  const type = message.message_type ?? message.msg_type;
  const owner = sender?.sender_id?.open_id;
  if ((type !== 'interactive' && type !== 'nonsupport') || sender?.sender_type !== 'user' || !owner) return;
  const eventAt = Number(message.create_time);
  if (!Number.isSafeInteger(eventAt) || eventAt < 0) return;
  const candidates = Object.entries(readStore().ownerOutbox[larkAppId] ?? {}).filter(([, entry]) =>
    entry.committed !== false
    && isOwnerSendEvidenceTransactionCommitted(entry.transactionId)
    && entry.msgType === 'interactive' && entry.owner?.openId === owner && entry.chatIds.includes(message.chat_id)
    && eventAt - entry.createdAt >= -OWNER_OUTBOX_CLOCK_SKEW_MS
    && eventAt - entry.createdAt <= OWNER_OUTBOX_EVENT_WINDOW_MS);
  if (!candidates.length) return;
  try {
    const actual = personalCardFingerprint(message.content);
    if (actual && candidates.some(([, entry]) => {
      const expected = JSON.parse(entry.contentKey) as NonNullable<ReturnType<typeof personalCardFingerprint>>;
      return actual.layout ? actual.layout === expected.layout : actual.texts.some(text => expected.texts.includes(text));
    })) return 'match';
    if (actual?.layout) return;
  } catch { /* An opaque WS envelope may still have a readable user_dsl. */ }
  return { pending: candidates.flatMap(([id]) => activeCardPosts.get(activeCardKey(larkAppId, outboundRequestIdForKey(id))) ?? []) };
}

/** Match an inbound echo against a frozen pre-POST body and aliases, before any
 * live personal config/owner lookup. Unknown content never becomes a silent echo. */
export function isPersonalSubstituteOwnerOutboundEcho(
  larkAppId: string,
  message: EchoMessage,
  sender: EchoSender,
): boolean {
  const msgType = message.message_type ?? message.msg_type;
  if (msgType === 'interactive' || msgType === 'nonsupport') return personalCardEchoStatus(larkAppId, message, sender) === 'match';
  if ((msgType !== 'post' && msgType !== 'text') || sender?.sender_type !== 'user') return false;
  const eventAt = Number(message.create_time);
  if (!Number.isSafeInteger(eventAt) || eventAt < 0) return false;
  try {
    const inbound = ownerOutboundProjection(msgType, message.content, message.mentions);
    const openId = sender.sender_id?.open_id;
    const unionId = sender.sender_id?.union_id;
    return Object.values(readStore().ownerOutbox[larkAppId] ?? {}).some(entry =>
      entry.committed !== false
      && isOwnerSendEvidenceTransactionCommitted(entry.transactionId)
      && entry.msgType === msgType && eventAt - entry.createdAt >= -OWNER_OUTBOX_CLOCK_SKEW_MS
      && eventAt - entry.createdAt <= OWNER_OUTBOX_EVENT_WINDOW_MS
      && entry.chatIds.includes(message.chat_id)
      && ownerOutboundStoredContentMatches(entry.contentKey, inbound, entry.mentionAliases)
      && ((!entry.owner?.openId && !entry.owner?.unionId)
        || (!!openId && entry.owner.openId === openId)
        || (!!unionId && entry.owner.unionId === unionId)));
  } catch { return false; }
}
