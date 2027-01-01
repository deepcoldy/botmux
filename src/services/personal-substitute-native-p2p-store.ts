import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isNativeTopicId } from '../core/native-topic-id.js';
import { NATIVE_CATCH_UP_MS } from '../core/personal-substitute-native-catch-up.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import {
  advanceNativeP2pResetGeneration,
  archiveNativeP2pEvictedChats,
  readNativeP2pChatTopicBaselines,
  readNativeP2pChatWatermarks,
  readNativeP2pResetGeneration,
} from './session-store.js';

const STORE_SCHEMA_VERSION = 1;
const MAX_OWNERS_PER_BOT = 16;
const MAX_CHATS_PER_OWNER = 200;
const MAX_THREADS_PER_CHAT = 16;
const MAX_TRACKED_THREADS_PER_OWNER = 64;
const THREAD_TTL_MS = 7 * 24 * 60 * 60_000;
const MAX_THREAD_SETTLED_IDS = 100;

/** Where reading resumes: everything older is handled, or history by now. */
export function nativeReadPositionMs(watermarkMs: number, now: number): number {
  return Math.max(watermarkMs, now - NATIVE_CATCH_UP_MS);
}

/** Messages are paged oldest first. Once a whole page lies before the read
 * position, so does everything up to it: start over there instead of paging
 * through it, or new questions expire behind a long outage's backlog. Compared
 * in seconds like start_time, so that the new query always gets further. */
export function nativePageIsBehind(items: readonly unknown[], watermarkMs: number, now: number): boolean {
  const newestAtMs = Math.max(...items.map(item => Number((item as { create_time?: unknown } | null)?.create_time)));
  return items.length > 0 && Math.floor(newestAtMs / 1_000) < Math.floor(nativeReadPositionMs(watermarkMs, now) / 1_000);
}

export type NativeP2pThread = {
  chatId: string;
  rootMessageId: string;
  /** Omitted only for a successful send awaiting a conclusive root lookup. */
  threadId?: string;
  lastActivityMs: number;
  settled: string[];
  pending?: string;
  /** Registered, but its replies have not been read yet. */
  unread?: true;
};

type SettledMessage = { id: string; createdAtMs: number };
type PageContinuation = { pageToken: string; startTimeSec: number };
export type NativeP2pChatMetadata = {
  chatId: string;
  isExternal: boolean;
  peerType?: 'user';
  peerOpenId?: string;
  chatName?: string;
  /** Native group discovery preserves topic routing across restart/continuation. */
  chatMode?: 'group' | 'topic';
};
export type NativeP2pThreadMetadata = {
  threadId: string;
  rootMessageId?: string;
};
export type NativeP2pThreadDiscovery = NativeP2pThreadMetadata & {
  /** First safe read position for a newly registered container. */
  baselineAtMs: number;
  /** Provider/session activity, not the observation time, drives TTL expiry. */
  activeAtMs: number;
};
export type NativeP2pActiveThread = {
  chat: NativeP2pChatMetadata;
  thread: NativeP2pThreadMetadata;
  lastActiveAtMs: number;
  lastPolledAtMs?: number;
  interrupted: boolean;
};
type ThreadCursor = NativeP2pThreadMetadata & {
  watermarkMs: number;
  lastActiveAtMs: number;
  lastPolledAtMs?: number;
  settled: SettledMessage[];
  continuation?: PageContinuation;
  pending: string[];
};
type ChatCursor = NativeP2pChatMetadata & {
  watermarkMs: number;
  /** Groups only: the watermark up to which topics on older messages have been
   * checked for replies, when that lags behind `watermarkMs`. */
  topicBaselineMs?: number;
  /** Last appearance in the provider's active-first discovery window. */
  lastDiscoveredAtMs?: number;
  settled: SettledMessage[];
  /** Next unvisited page in the current frozen query chain. */
  continuation?: PageContinuation;
  /** Written before ingress; settled only after conclusive handling. */
  pending: string[];
  /** Independent native-topic cursors; omitted by the P2P channel and legacy files. */
  threads?: Record<string, ThreadCursor>;
};
type OwnerCursor = {
  epoch: number;
  baselineAtMs: number;
  /** Durable reset generation committed with this JSON owner. Legacy owners are 0. */
  resetGeneration?: number;
  chats: Record<string, ChatCursor>;
  threads?: NativeP2pThread[];
};
type NativeP2pStoreDocument = { schemaVersion: 1; bots: Record<string, Record<string, OwnerCursor>> };

const EMPTY: NativeP2pStoreDocument = { schemaVersion: STORE_SCHEMA_VERSION, bots: {} };
const ID_RE = /^[A-Za-z0-9_-]{1,160}$/;

function validTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && ID_RE.test(value);
}

function peerMetadata(chat: Record<string, unknown>) {
  return chat.peerType === 'user' && typeof chat.peerOpenId === 'string' && /^ou_[\w-]{1,125}$/.test(chat.peerOpenId)
    ? { peerType: 'user' as const, peerOpenId: chat.peerOpenId } : {};
}

function normalizeThread(raw: unknown): NativeP2pThread {
  const t = record(raw);
  if (!t || !validId(t.chatId) || !t.chatId.startsWith('oc_')
      || !validId(t.rootMessageId) || !/^om_[\w-]+$/.test(t.rootMessageId)
      || (t.threadId !== undefined && (!isNativeTopicId(t.threadId) || !validId(t.threadId)))
      || !validTimestamp(t.lastActivityMs) || !Array.isArray(t.settled) || !t.settled.every(validId)
      || (t.pending !== undefined && !validId(t.pending))
      || (t.unread !== undefined && typeof t.unread !== 'boolean')) throw new Error('invalid_native_p2p_thread');
  return {
    chatId: t.chatId, rootMessageId: t.rootMessageId, threadId: t.threadId,
    lastActivityMs: t.lastActivityMs, settled: t.settled.slice(-MAX_THREAD_SETTLED_IDS), pending: t.pending,
    ...(t.unread === true ? { unread: true as const } : {}),
  };
}

/** Dropping this topic could lose a question: one is being handled, or its
 * replies have not been read and may still be recent enough to answer. */
function threadOwesWork(thread: NativeP2pThread, now: number): boolean {
  return !!thread.pending || (thread.unread === true && thread.lastActivityMs >= now - NATIVE_CATCH_UP_MS);
}

function pruneThreads(owner: OwnerCursor, now: number): void {
  if (!owner.threads) return;
  const recent = owner.threads.filter(t => t.lastActivityMs >= now - THREAD_TTL_MS);
  // Preserve round-robin order independently of LRU retention. Prefer work
  // interrupted before settlement, then topics nobody has read yet, but never
  // exceed the per-owner bound.
  const keep = new Set([...recent].sort((a, b) =>
    Number(!!b.pending) - Number(!!a.pending)
    || Number(threadOwesWork(b, now)) - Number(threadOwesWork(a, now))
    || b.lastActivityMs - a.lastActivityMs)
    .slice(0, MAX_TRACKED_THREADS_PER_OWNER));
  owner.threads = recent.filter(t => keep.has(t));
}

function validPageToken(value: unknown): value is string {
  return typeof value === 'string' && value.trim() === value && value.length > 0
    && value.length <= 4_096 && !/[\u0000-\u001f\u007f]/u.test(value);
}

function normalizeSettled(raw: unknown): SettledMessage[] {
  if (!Array.isArray(raw)) throw new Error('invalid_native_p2p_store');
  return raw.map(entry => {
    const value = record(entry);
    if (!value || !validId(value.id) || !validTimestamp(value.createdAtMs)) {
      throw new Error('invalid_native_p2p_store');
    }
    return { id: value.id, createdAtMs: value.createdAtMs };
  });
}

function normalizeContinuation(raw: unknown): PageContinuation | undefined {
  if (raw === undefined) return undefined;
  const value = record(raw);
  if (!validPageToken(value?.pageToken) || !validTimestamp(value?.startTimeSec)) {
    throw new Error('invalid_native_p2p_store');
  }
  return { pageToken: value.pageToken, startTimeSec: value.startTimeSec };
}

function normalizeGroupThread(raw: unknown, threadId: string): ThreadCursor {
  const thread = record(raw);
  if (!validId(threadId) || !threadId.startsWith('omt_') || !thread
      || !validTimestamp(thread.watermarkMs) || !validTimestamp(thread.lastActiveAtMs)
      || (thread.lastPolledAtMs !== undefined && !validTimestamp(thread.lastPolledAtMs))
      || (thread.rootMessageId !== undefined && (!validId(thread.rootMessageId) || !thread.rootMessageId.startsWith('om_')))
      || !Array.isArray(thread.pending) || thread.pending.some(id => !validId(id))) {
    throw new Error('invalid_native_p2p_store');
  }
  const continuation = normalizeContinuation(thread.continuation);
  return {
    threadId,
    ...(typeof thread.rootMessageId === 'string' ? { rootMessageId: thread.rootMessageId } : {}),
    watermarkMs: thread.watermarkMs,
    lastActiveAtMs: thread.lastActiveAtMs,
    ...(thread.lastPolledAtMs !== undefined ? { lastPolledAtMs: thread.lastPolledAtMs } : {}),
    settled: normalizeSettled(thread.settled),
    ...(continuation ? { continuation } : {}),
    pending: [...new Set(thread.pending as string[])],
  };
}

function normalizeChat(raw: unknown, chatId: string): ChatCursor {
  if (!validId(chatId) || !raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('invalid_native_p2p_store');
  }
  const chat = raw as Record<string, unknown>;
  if (!validTimestamp(chat.watermarkMs) || !Array.isArray(chat.settled)
      || !Array.isArray(chat.pending) || chat.pending.some(id => !validId(id))
      || typeof chat.isExternal !== 'boolean') {
    throw new Error('invalid_native_p2p_store');
  }
  const settled = normalizeSettled(chat.settled);
  const continuation = normalizeContinuation(chat.continuation);
  if (chat.lastDiscoveredAtMs !== undefined && !validTimestamp(chat.lastDiscoveredAtMs)) {
    throw new Error('invalid_native_p2p_store');
  }
  if (chat.topicBaselineMs !== undefined && !validTimestamp(chat.topicBaselineMs)) {
    throw new Error('invalid_native_p2p_store');
  }
  if (chat.chatMode !== undefined && chat.chatMode !== 'group' && chat.chatMode !== 'topic') {
    throw new Error('invalid_native_p2p_store');
  }
  let threads: Record<string, ThreadCursor> | undefined;
  if (chat.threads !== undefined) {
    const rawThreads = record(chat.threads);
    if (!rawThreads) throw new Error('invalid_native_p2p_store');
    threads = {};
    for (const [threadId, rawThread] of Object.entries(rawThreads)) {
      threads[threadId] = normalizeGroupThread(rawThread, threadId);
    }
  }
  return {
    chatId,
    isExternal: chat.isExternal,
    ...peerMetadata(chat),
    ...(typeof chat.chatName === 'string' && chat.chatName ? { chatName: chat.chatName } : {}),
    ...(chat.chatMode ? { chatMode: chat.chatMode } : {}),
    watermarkMs: chat.watermarkMs,
    ...(chat.topicBaselineMs !== undefined ? { topicBaselineMs: chat.topicBaselineMs } : {}),
    ...(chat.lastDiscoveredAtMs !== undefined ? { lastDiscoveredAtMs: chat.lastDiscoveredAtMs } : {}),
    settled,
    ...(continuation ? { continuation } : {}),
    pending: [...new Set(chat.pending as string[])],
    ...(threads && Object.keys(threads).length > 0 ? { threads } : {}),
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function interruptedThread(thread: ThreadCursor): boolean {
  return thread.pending.length > 0 || thread.continuation !== undefined;
}

function interrupted(chat: ChatCursor): boolean {
  return chat.pending.length > 0 || chat.continuation !== undefined
    || Object.values(chat.threads ?? {}).some(interruptedThread);
}

function pruneGroupThreads(chat: ChatCursor, pinnedThreadIds: ReadonlySet<string>, maxThreads: number): void {
  const threads = chat.threads;
  if (!threads) return;
  const entries = Object.entries(threads);
  if (entries.length <= maxThreads) return;
  const pinned = entries.filter(([threadId, thread]) => interruptedThread(thread) || pinnedThreadIds.has(threadId));
  const dormant = entries.filter(([threadId, thread]) => !interruptedThread(thread) && !pinnedThreadIds.has(threadId))
    .sort(([, left], [, right]) => right.lastActiveAtMs - left.lastActiveAtMs);
  const retained = new Set([
    ...pinned.map(([threadId]) => threadId),
    ...dormant.slice(0, Math.max(0, maxThreads - pinned.length)).map(([threadId]) => threadId),
  ]);
  for (const [threadId] of entries) {
    if (!retained.has(threadId)) delete threads[threadId];
  }
}

function pruneChats(
  owner: OwnerCursor,
  pinnedChatIds: ReadonlySet<string>,
  archive: (chats: readonly ChatCursor[]) => void,
): void {
  const entries = Object.entries(owner.chats);
  if (entries.length <= MAX_CHATS_PER_OWNER) return;
  const pinned = entries.filter(([chatId, chat]) => interrupted(chat) || pinnedChatIds.has(chatId));
  const tracked = new Set(owner.threads?.map(t => t.chatId));
  const dormant = entries.filter(([chatId, chat]) => !interrupted(chat) && !pinnedChatIds.has(chatId))
    .sort(([, left], [, right]) =>
      Number(tracked.has(right.chatId)) - Number(tracked.has(left.chatId))
      || Math.max(right.watermarkMs, right.lastDiscoveredAtMs ?? 0)
      - Math.max(left.watermarkMs, left.lastDiscoveredAtMs ?? 0));
  const retained = new Set([
    ...pinned.map(([chatId]) => chatId),
    ...dormant.slice(0, Math.max(0, MAX_CHATS_PER_OWNER - pinned.length)).map(([chatId]) => chatId),
  ]);
  const evicted = entries.filter(([chatId]) => !retained.has(chatId));
  // Durable archive precedes JSON deletion. If either write fails, the next
  // attempt can safely repeat the idempotent archive before pruning again.
  archive(evicted.map(([, chat]) => chat));
  for (const [chatId] of evicted) delete owner.chats[chatId];
}

function normalize(raw: unknown): NativeP2pStoreDocument {
  const source = record(raw);
  if (!source || source.schemaVersion !== STORE_SCHEMA_VERSION || !record(source.bots)) {
    throw new Error('invalid_native_p2p_store');
  }
  const bots: NativeP2pStoreDocument['bots'] = {};
  for (const [appId, rawOwners] of Object.entries(source.bots as Record<string, unknown>)) {
    const ownerRows = record(rawOwners);
    if (!validId(appId) || !ownerRows) throw new Error('invalid_native_p2p_store');
    const owners: Record<string, OwnerCursor> = {};
    for (const [ownerOpenId, rawOwner] of Object.entries(ownerRows)) {
      const owner = record(rawOwner);
      // discoveryPageToken belonged to the abandoned historical crawl. Ignore
      // even a malformed legacy value instead of letting it block migration.
      if (!validId(ownerOpenId) || !owner || !validTimestamp(owner.epoch)
          || !validTimestamp(owner.baselineAtMs) || !record(owner.chats)
          || (owner.resetGeneration !== undefined && !validTimestamp(owner.resetGeneration))) {
        throw new Error('invalid_native_p2p_store');
      }
      const chats: Record<string, ChatCursor> = {};
      for (const [chatId, rawChat] of Object.entries(owner.chats as Record<string, unknown>)) {
        chats[chatId] = normalizeChat(rawChat, chatId);
      }
      owners[ownerOpenId] = {
        epoch: owner.epoch, baselineAtMs: owner.baselineAtMs,
        ...(owner.resetGeneration !== undefined ? { resetGeneration: owner.resetGeneration } : {}),
        chats,
        ...(Array.isArray(owner.threads) ? { threads: owner.threads.map(normalizeThread) } : {}),
      };
    }
    bots[appId] = owners;
  }
  return { schemaVersion: STORE_SCHEMA_VERSION, bots };
}

function clampBot(owners: Record<string, OwnerCursor>): Record<string, OwnerCursor> {
  return Object.fromEntries(Object.entries(owners).slice(-MAX_OWNERS_PER_BOT));
}

/** Durable cursor + continuation + pre-ingress ledger for direct OpenAPI P2P.
 * Message bodies and tokens never enter this file. Mutations are locked and
 * atomically replaced with 0600. The poller pairs capacity eviction with exact
 * SQLite admission/settlement proof so rediscovery cannot replay handled work. */
export class PersonalSubstituteNativeP2pStore {
  readonly filename: string;

  constructor(dataDir: string, channel: 'p2p' | 'group' = 'p2p') {
    this.filename = join(dataDir, `personal-substitute-native-${channel}.json`);
  }

  private read(): NativeP2pStoreDocument {
    if (!existsSync(this.filename)) return structuredClone(EMPTY);
    return normalize(JSON.parse(readFileSync(this.filename, 'utf8')));
  }

  private mutate<T>(fn: (store: NativeP2pStoreDocument) => T): T {
    mkdirSync(dirname(this.filename), { recursive: true, mode: 0o700 });
    return withFileLockSync(this.filename, () => {
      const store = this.read();
      const result = fn(store);
      atomicWriteFileSync(this.filename, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
      return result;
    });
  }

  private prune(
    larkAppId: string,
    ownerOpenId: string,
    owner: OwnerCursor,
    pinnedChatIds: ReadonlySet<string>,
  ): void {
    pruneChats(owner, pinnedChatIds, chats => archiveNativeP2pEvictedChats(
      larkAppId, ownerOpenId, owner.epoch, owner.resetGeneration ?? 0, dirname(this.filename), chats,
    ));
  }

  ensureOwner(larkAppId: string, ownerOpenId: string, epoch: number, baselineAtMs: number): void {
    if (!validId(larkAppId) || !validId(ownerOpenId) || !validTimestamp(epoch) || !validTimestamp(baselineAtMs)) {
      throw new Error('invalid_native_p2p_owner');
    }
    this.mutate(store => {
      const owners = (store.bots[larkAppId] ??= {});
      // A managed epoch change is authoritative even when no poller observed the
      // intermediate disabled state. It always creates a fresh no-history owner.
      if (owners[ownerOpenId]?.epoch !== epoch) {
        owners[ownerOpenId] = {
          epoch, baselineAtMs,
          resetGeneration: readNativeP2pResetGeneration(larkAppId, dirname(this.filename)),
          chats: {},
        };
      }
      // Migration/capacity pruning is a maintenance boundary, never a side
      // effect of cursor reads or settlement in the middle of a message page.
      pruneThreads(owners[ownerOpenId], baselineAtMs);
      this.prune(larkAppId, ownerOpenId, owners[ownerOpenId], new Set());
      store.bots[larkAppId] = clampBot(owners);
    });
  }

  private owner(store: NativeP2pStoreDocument, appId: string, ownerOpenId: string): OwnerCursor {
    const owner = store.bots[appId]?.[ownerOpenId];
    if (!owner) throw new Error('native_p2p_owner_not_initialized');
    return owner;
  }

  private chat(store: NativeP2pStoreDocument, appId: string, ownerOpenId: string, chatId: string): ChatCursor {
    const chat = this.owner(store, appId, ownerOpenId).chats[chatId];
    if (!chat) throw new Error('native_p2p_chat_not_initialized');
    return chat;
  }

  private thread(
    store: NativeP2pStoreDocument,
    appId: string,
    ownerOpenId: string,
    chatId: string,
    threadId: string,
  ): ThreadCursor {
    const thread = this.chat(store, appId, ownerOpenId, chatId).threads?.[threadId];
    if (!thread) throw new Error('native_group_thread_not_initialized');
    return thread;
  }

  /** Register only this round's active-first discovery snapshot. New chats use
   * the owner's original baseline, never the current round: a contact first seen
   * after baseline may already have a new message waiting in that gap. Every
   * supplied discovery page is pinned against its own capacity maintenance. */
  registerDiscoveredChats(input: {
    larkAppId: string;
    ownerOpenId: string;
    chats: readonly NativeP2pChatMetadata[];
    discoveredAtMs: number;
    /** Earlier pages from the same snapshot must survive later-page writes. */
    pinnedChatIds?: readonly string[];
    /** Contradictory metadata must invalidate proof even outside the next window. */
    revokedPeers?: ReadonlySet<string>;
  }): void {
    if (!validTimestamp(input.discoveredAtMs)) throw new Error('invalid_native_p2p_discovery');
    this.mutate(store => {
      const owner = this.owner(store, input.larkAppId, input.ownerOpenId);
      const rediscovered = input.chats.filter(chat => !owner.chats[chat.chatId]);
      const archivedWatermarks = readNativeP2pChatWatermarks(
        input.larkAppId, input.ownerOpenId, owner.epoch, owner.resetGeneration ?? 0,
        rediscovered.map(chat => chat.chatId), dirname(this.filename),
      );
      const archivedTopicBaselines = readNativeP2pChatTopicBaselines(
        input.larkAppId, input.ownerOpenId, owner.epoch, owner.resetGeneration ?? 0,
        rediscovered.map(chat => chat.chatId), dirname(this.filename),
      );
      for (const chat of input.chats) {
        const existing = owner.chats[chat.chatId];
        if (existing) {
          existing.isExternal = chat.isExternal;
          existing.peerType = chat.peerType;
          existing.peerOpenId = chat.peerOpenId;
          existing.lastDiscoveredAtMs = input.discoveredAtMs;
          if (chat.chatName) existing.chatName = chat.chatName;
          else delete existing.chatName;
          if (chat.chatMode) existing.chatMode = chat.chatMode;
          else delete existing.chatMode;
          continue;
        }
        const watermarkMs = Math.max(owner.baselineAtMs, archivedWatermarks.get(chat.chatId) ?? 0);
        const archivedTopicBaseline = archivedTopicBaselines.get(chat.chatId) ?? watermarkMs;
        const topicBaselineMs = Math.min(watermarkMs, Math.max(owner.baselineAtMs, archivedTopicBaseline));
        owner.chats[chat.chatId] = {
          ...chat,
          watermarkMs,
          ...(topicBaselineMs < watermarkMs ? { topicBaselineMs } : {}),
          lastDiscoveredAtMs: input.discoveredAtMs,
          settled: [],
          pending: [],
        };
      }
      for (const chatId of input.revokedPeers ?? []) {
        const chat = owner.chats[chatId];
        if (chat) {
          delete chat.peerType;
          delete chat.peerOpenId;
        }
      }
      this.prune(input.larkAppId, input.ownerOpenId, owner, new Set([
        ...input.pinnedChatIds ?? [],
        ...input.chats.map(chat => chat.chatId),
      ]));
    });
  }

  private metadata(chat: ChatCursor): NativeP2pChatMetadata {
    return {
      chatId: chat.chatId,
      isExternal: chat.isExternal,
      ...peerMetadata(chat),
      ...(chat.chatName ? { chatName: chat.chatName } : {}),
      ...(chat.chatMode ? { chatMode: chat.chatMode } : {}),
    };
  }

  /** Only the authorized poller can create an owner. A late send may enrich
   * an existing epoch, never restore a disabled one or change a root binding. */
  trackThread(appId: string, ownerId: string, epoch: number,
    seed: Omit<NativeP2pThread, 'settled' | 'pending'>, now: number): boolean {
    const next = normalizeThread({ ...seed, settled: [] });
    return this.mutate(store => {
      const owner = store.bots[appId]?.[ownerId];
      if (!owner || owner.epoch !== epoch) return false;
      const threads = owner.threads ??= [];
      const existing = threads.find(t => t.rootMessageId === next.rootMessageId);
      if (next.threadId && threads.some(t => t !== existing && t.threadId === next.threadId)) return false;
      if (existing) {
        if (existing.chatId !== next.chatId
            || (existing.threadId && next.threadId && existing.threadId !== next.threadId)) return false;
        existing.threadId ??= next.threadId;
        existing.lastActivityMs = Math.max(existing.lastActivityMs, next.lastActivityMs);
      } else {
        // Give a new topic its first read immediately. Stable pruning also
        // favors it over equally recent idle topics when the queue is full.
        next.lastActivityMs = Math.max(next.lastActivityMs, now);
        next.unread = true;
        threads.unshift(next);
      }
      pruneThreads(owner, now);
      return owner.threads!.includes(existing ?? next);
    });
  }

  trackedThreads(appId: string, ownerId: string) {
    const owner = this.owner(this.read(), appId, ownerId);
    return (owner.threads ?? []).map(thread => {
      const chat = owner.chats[thread.chatId];
      return { thread, baselineAtMs: owner.baselineAtMs, chat: chat && this.metadata(chat) };
    });
  }

  /** Where the owner's chats and topics stand, from a single read of the file. */
  snapshot(appId: string, ownerId: string, now: number): {
    /** Nothing before this position is ever answered for the owner. */
    baselineAtMs: number;
    chats: ReadonlyMap<string, { chat: NativeP2pChatMetadata; watermarkMs: number }>;
    trackedThreadIds: ReadonlySet<string>;
    /** How many more topics fit without dropping one that still owes work. */
    threadRoom: number;
  } {
    const owner = this.owner(this.read(), appId, ownerId);
    return {
      baselineAtMs: owner.baselineAtMs,
      chats: new Map(Object.values(owner.chats).map(chat =>
        [chat.chatId, { chat: this.metadata(chat), watermarkMs: chat.watermarkMs }])),
      trackedThreadIds: new Set((owner.threads ?? []).flatMap(thread => thread.threadId ?? [])),
      threadRoom: MAX_TRACKED_THREADS_PER_OWNER
        - (owner.threads ?? []).filter(thread => threadOwesWork(thread, now)).length,
    };
  }

  /** Rotate after an isolated failure, and after a read, which also records that
   * the topic has been read. Never advance the chat watermark from a thread.
   * SQLite remains authoritative after eviction. */
  updateThread(appId: string, ownerId: string, epoch: number, thread: NativeP2pThread,
    action: 'read' | 'rotate' | 'claim' | 'settle' | 'discard'): boolean {
    return this.mutate(store => {
      const owner = store.bots[appId]?.[ownerId];
      if (!owner || owner.epoch !== epoch || !owner.threads) return false;
      const index = owner.threads.findIndex(t => t.chatId === thread.chatId && t.rootMessageId === thread.rootMessageId);
      if (index < 0) return false;
      const current = owner.threads[index]!;
      if (current.threadId !== thread.threadId) return false;
      if (action === 'read') delete current.unread;
      if (action === 'read' || action === 'rotate') {
        owner.threads.push(...owner.threads.splice(index, 1));
      } else if (action === 'discard') {
        if (!current.threadId) owner.threads.splice(index, 1);
      } else {
        current.pending = thread.pending;
        if (action === 'settle') {
          current.settled = thread.settled.slice(-MAX_THREAD_SETTLED_IDS);
          current.lastActivityMs = Math.max(current.lastActivityMs, thread.lastActivityMs);
        }
      }
      return true;
    });
  }

  /** Interrupted ingress/page chains are never capacity-evicted. */
  listInterruptedChats(larkAppId: string, ownerOpenId: string): NativeP2pChatMetadata[] {
    const chats = this.read().bots[larkAppId]?.[ownerOpenId]?.chats;
    return chats ? Object.values(chats).filter(interrupted).map(chat => this.metadata(chat)) : [];
  }

  chatMetadata(larkAppId: string, ownerOpenId: string, chatId: string): NativeP2pChatMetadata | undefined {
    const chat = this.read().bots[larkAppId]?.[ownerOpenId]?.chats[chatId];
    return chat ? this.metadata(chat) : undefined;
  }

  hasThreadRoot(larkAppId: string, ownerOpenId: string, chatId: string, rootMessageId: string): boolean {
    const threads = this.read().bots[larkAppId]?.[ownerOpenId]?.chats[chatId]?.threads;
    return !!threads && Object.values(threads).some(thread => thread.rootMessageId === rootMessageId);
  }

  cursor(larkAppId: string, ownerOpenId: string, chatId: string): {
    watermarkMs: number;
    /** First safe read position for a topic nobody has looked at yet. */
    topicBaselineMs: number;
    settledMessageIds: ReadonlySet<string>;
    pendingMessageIds: ReadonlySet<string>;
    continuation?: PageContinuation;
  } | undefined {
    const chat = this.read().bots[larkAppId]?.[ownerOpenId]?.chats[chatId];
    return chat ? {
      watermarkMs: chat.watermarkMs,
      topicBaselineMs: chat.topicBaselineMs ?? chat.watermarkMs,
      settledMessageIds: new Set(chat.settled.map(entry => entry.id)),
      pendingMessageIds: new Set(chat.pending),
      ...(chat.continuation ? { continuation: { ...chat.continuation } } : {}),
    } : undefined;
  }

  /** Register bounded native-topic containers under an already discovered chat.
   * New cursors never move backwards when a later observation supplies an older
   * baseline. Interrupted containers are pinned; dormant LRU eviction is safe
   * because exact Session/SQLite outcome proof remains authoritative. */
  registerDiscoveredThreads(input: {
    larkAppId: string;
    ownerOpenId: string;
    chatId: string;
    threads: readonly NativeP2pThreadDiscovery[];
    maxThreadsPerChat?: number;
  }): void {
    if (input.threads.some(thread => !validId(thread.threadId) || !thread.threadId.startsWith('omt_')
        || (thread.rootMessageId !== undefined && (!validId(thread.rootMessageId) || !thread.rootMessageId.startsWith('om_')))
        || !validTimestamp(thread.baselineAtMs) || !validTimestamp(thread.activeAtMs))) {
      throw new Error('invalid_native_group_thread_discovery');
    }
    const maxThreads = Math.max(1, Math.min(MAX_THREADS_PER_CHAT,
      Math.floor(input.maxThreadsPerChat ?? MAX_THREADS_PER_CHAT)));
    this.mutate(store => {
      const owner = this.owner(store, input.larkAppId, input.ownerOpenId);
      const chat = this.chat(store, input.larkAppId, input.ownerOpenId, input.chatId);
      const threads = (chat.threads ??= {});
      for (const candidate of input.threads) {
        const existing = threads[candidate.threadId];
        if (existing) {
          if (!existing.rootMessageId && candidate.rootMessageId) existing.rootMessageId = candidate.rootMessageId;
          existing.lastActiveAtMs = Math.max(existing.lastActiveAtMs, candidate.activeAtMs);
          continue;
        }
        threads[candidate.threadId] = {
          threadId: candidate.threadId,
          ...(candidate.rootMessageId ? { rootMessageId: candidate.rootMessageId } : {}),
          watermarkMs: Math.max(owner.baselineAtMs, candidate.baselineAtMs),
          lastActiveAtMs: candidate.activeAtMs,
          settled: [],
          pending: [],
        };
      }
      // All candidates are already inside this locked mutation; unlike separate
      // discovery pages, the batch itself needs no pin. Only real interrupted
      // work is exempt, while every dormant row competes by activity for capacity.
      pruneGroupThreads(chat, new Set(), maxThreads);
    });
  }

  /** TTL applies only to dormant containers. A durable pending admission or a
   * frozen continuation must survive arbitrarily long provider/backoff gaps. */
  listActiveThreads(
    larkAppId: string,
    ownerOpenId: string,
    now: number,
    maxAgeMs: number,
    maxThreadsPerChat = MAX_THREADS_PER_CHAT,
  ): NativeP2pActiveThread[] {
    const chats = this.read().bots[larkAppId]?.[ownerOpenId]?.chats;
    if (!chats) return [];
    const maxThreads = Math.max(1, Math.min(MAX_THREADS_PER_CHAT, Math.floor(maxThreadsPerChat)));
    const result: NativeP2pActiveThread[] = [];
    for (const chat of Object.values(chats)) {
      const eligible = Object.values(chat.threads ?? {}).filter(thread =>
        interruptedThread(thread) || now <= thread.lastActiveAtMs + maxAgeMs);
      const pinned = eligible.filter(interruptedThread);
      const dormant = eligible.filter(thread => !interruptedThread(thread))
        .sort((left, right) => right.lastActiveAtMs - left.lastActiveAtMs);
      const selected = [...pinned, ...dormant.slice(0, Math.max(0, maxThreads - pinned.length))];
      for (const thread of selected) {
        result.push({
          chat: this.metadata(chat),
          thread: {
            threadId: thread.threadId,
            ...(thread.rootMessageId ? { rootMessageId: thread.rootMessageId } : {}),
          },
          lastActiveAtMs: thread.lastActiveAtMs,
          ...(thread.lastPolledAtMs !== undefined ? { lastPolledAtMs: thread.lastPolledAtMs } : {}),
          interrupted: interruptedThread(thread),
        });
      }
    }
    return result;
  }

  threadCursor(larkAppId: string, ownerOpenId: string, chatId: string, threadId: string): {
    watermarkMs: number;
    settledMessageIds: ReadonlySet<string>;
    pendingMessageIds: ReadonlySet<string>;
    continuation?: PageContinuation;
  } | undefined {
    const thread = this.read().bots[larkAppId]?.[ownerOpenId]?.chats[chatId]?.threads?.[threadId];
    return thread ? {
      watermarkMs: thread.watermarkMs,
      settledMessageIds: new Set(thread.settled.map(entry => entry.id)),
      pendingMessageIds: new Set(thread.pending),
      ...(thread.continuation ? { continuation: { ...thread.continuation } } : {}),
    } : undefined;
  }

  claimThreadMessage(
    larkAppId: string, ownerOpenId: string, chatId: string, threadId: string, messageId: string,
  ): boolean {
    if (!validId(messageId)) throw new Error('invalid_native_p2p_message');
    return this.mutate(store => {
      const thread = this.thread(store, larkAppId, ownerOpenId, chatId, threadId);
      const alreadyPending = thread.pending.includes(messageId);
      if (!alreadyPending) thread.pending.push(messageId);
      return alreadyPending;
    });
  }

  settleThreadMessage(
    larkAppId: string,
    ownerOpenId: string,
    chatId: string,
    threadId: string,
    messageId: string,
    createdAtMs: number,
  ): void {
    if (!validId(messageId) || !validTimestamp(createdAtMs)) throw new Error('invalid_native_p2p_message');
    this.mutate(store => {
      const thread = this.thread(store, larkAppId, ownerOpenId, chatId, threadId);
      thread.watermarkMs = Math.max(thread.watermarkMs, createdAtMs);
      thread.lastActiveAtMs = Math.max(thread.lastActiveAtMs, createdAtMs);
      thread.settled = [...thread.settled.filter(entry => entry.id !== messageId), { id: messageId, createdAtMs }];
      thread.pending = thread.pending.filter(id => id !== messageId);
    });
  }

  commitThreadPage(input: {
    larkAppId: string;
    ownerOpenId: string;
    chatId: string;
    threadId: string;
    requestPageToken?: string;
    nextPageToken?: string;
    startTimeSec: number;
    polledAtMs: number;
  }): void {
    if (!validTimestamp(input.startTimeSec) || !validTimestamp(input.polledAtMs)
        || (input.requestPageToken !== undefined && !validPageToken(input.requestPageToken))
        || (input.nextPageToken !== undefined && !validPageToken(input.nextPageToken))) {
      throw new Error('invalid_native_p2p_page');
    }
    this.mutate(store => {
      const thread = this.thread(store, input.larkAppId, input.ownerOpenId, input.chatId, input.threadId);
      if ((thread.continuation?.pageToken ?? undefined) !== input.requestPageToken) {
        throw new Error('native_p2p_stale_message_page');
      }
      thread.lastPolledAtMs = input.polledAtMs;
      if (input.nextPageToken) {
        thread.continuation = { pageToken: input.nextPageToken, startTimeSec: input.startTimeSec };
        return;
      }
      delete thread.continuation;
      const overlapStartMs = Math.floor(thread.watermarkMs / 1_000) * 1_000;
      thread.settled = thread.settled.filter(entry => entry.createdAtMs >= overlapStartMs);
    });
  }

  clearThreadContinuation(
    larkAppId: string, ownerOpenId: string, chatId: string, threadId: string, pageToken: string,
  ): boolean {
    if (!validPageToken(pageToken)) throw new Error('invalid_native_p2p_page');
    return this.mutate(store => {
      const thread = this.thread(store, larkAppId, ownerOpenId, chatId, threadId);
      if (thread.continuation?.pageToken !== pageToken) return false;
      delete thread.continuation;
      return true;
    });
  }

  /** Persist the pre-ingress marker before any daemon handler can run. */
  claimMessage(larkAppId: string, ownerOpenId: string, chatId: string, messageId: string): boolean {
    if (!validId(messageId)) throw new Error('invalid_native_p2p_message');
    return this.mutate(store => {
      const chat = this.chat(store, larkAppId, ownerOpenId, chatId);
      const alreadyPending = chat.pending.includes(messageId);
      if (!alreadyPending) chat.pending.push(messageId);
      return alreadyPending;
    });
  }

  /** Settle a conclusive ingress result and remove its pre-ingress marker.
   * Discovery/migration pruning never runs inside this mutation. */
  settleMessage(
    larkAppId: string,
    ownerOpenId: string,
    chatId: string,
    messageId: string,
    createdAtMs: number,
    options: { holdTopicBaseline?: true } = {},
  ): void {
    if (!validId(messageId) || !validTimestamp(createdAtMs)) throw new Error('invalid_native_p2p_message');
    this.mutate(store => {
      const chat = this.chat(store, larkAppId, ownerOpenId, chatId);
      // Reading past a message says nothing about topic replies posted before
      // it. Keep the old position in the same write, so that no crash or restart
      // can turn an unseen reply into history.
      if (options.holdTopicBaseline && createdAtMs > chat.watermarkMs) chat.topicBaselineMs ??= chat.watermarkMs;
      chat.watermarkMs = Math.max(chat.watermarkMs, createdAtMs);
      chat.settled = [...chat.settled.filter(entry => entry.id !== messageId), { id: messageId, createdAtMs }];
      chat.pending = chat.pending.filter(id => id !== messageId);
    });
  }

  /** Move the topic position forward once every topic was checked up to it. */
  advanceTopicBaselines(
    larkAppId: string,
    ownerOpenId: string,
    progress: readonly { chatId: string; baselineAtMs: number }[],
  ): void {
    if (progress.some(entry => !validTimestamp(entry.baselineAtMs))) throw new Error('invalid_native_p2p_page');
    const lagging = (chat: ChatCursor | undefined, baselineAtMs: number): chat is ChatCursor =>
      chat?.topicBaselineMs !== undefined && chat.topicBaselineMs < baselineAtMs;
    const current = this.read().bots[larkAppId]?.[ownerOpenId]?.chats;
    if (!progress.some(entry => lagging(current?.[entry.chatId], entry.baselineAtMs))) return;
    this.mutate(store => {
      const { chats } = this.owner(store, larkAppId, ownerOpenId);
      for (const { chatId, baselineAtMs } of progress) {
        const chat = chats[chatId];
        if (!lagging(chat, baselineAtMs)) continue;
        if (baselineAtMs >= chat.watermarkMs) delete chat.topicBaselineMs;
        else chat.topicBaselineMs = baselineAtMs;
      }
    });
  }

  /** Atomically advance one fully handled page. All query parameters remain
   * frozen by continuation.startTimeSec across pages and daemon restarts. */
  commitPage(input: {
    larkAppId: string;
    ownerOpenId: string;
    chatId: string;
    requestPageToken?: string;
    nextPageToken?: string;
    startTimeSec: number;
  }): void {
    if (!validTimestamp(input.startTimeSec)
        || (input.requestPageToken !== undefined && !validPageToken(input.requestPageToken))
        || (input.nextPageToken !== undefined && !validPageToken(input.nextPageToken))) {
      throw new Error('invalid_native_p2p_page');
    }
    this.mutate(store => {
      const chat = this.chat(store, input.larkAppId, input.ownerOpenId, input.chatId);
      if ((chat.continuation?.pageToken ?? undefined) !== input.requestPageToken) {
        throw new Error('native_p2p_stale_message_page');
      }
      if (input.nextPageToken) {
        chat.continuation = { pageToken: input.nextPageToken, startTimeSec: input.startTimeSec };
        return;
      }
      delete chat.continuation;
      const overlapStartMs = Math.floor(chat.watermarkMs / 1_000) * 1_000;
      chat.settled = chat.settled.filter(entry => entry.createdAtMs >= overlapStartMs);
    });
  }

  /** Drop only a rejected message continuation. Watermarks, settled IDs and
   * pending admissions remain authoritative when the query is rebuilt. */
  clearChatContinuation(
    larkAppId: string, ownerOpenId: string, chatId: string, pageToken: string,
  ): boolean {
    if (!validPageToken(pageToken)) throw new Error('invalid_native_p2p_page');
    return this.mutate(store => {
      const chat = this.chat(store, larkAppId, ownerOpenId, chatId);
      if (chat.continuation?.pageToken !== pageToken) return false;
      delete chat.continuation;
      return true;
    });
  }

  /** Confirmed-inactive cleanup only. Ordinary stop/restart never calls this.
   * Advancing the durable generation under the same lock invalidates every
   * archived watermark before a later owner/epoch can be rebuilt. */
  resetBot(larkAppId: string): void {
    this.mutate(store => {
      advanceNativeP2pResetGeneration(larkAppId, dirname(this.filename));
      delete store.bots[larkAppId];
    });
  }
}
