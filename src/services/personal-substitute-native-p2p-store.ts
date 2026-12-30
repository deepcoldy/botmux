import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isNativeTopicId } from '../core/native-topic-id.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import {
  advanceNativeP2pResetGeneration,
  archiveNativeP2pEvictedChats,
  readNativeP2pChatWatermarks,
  readNativeP2pResetGeneration,
} from './session-store.js';

const STORE_SCHEMA_VERSION = 1;
const MAX_OWNERS_PER_BOT = 16;
const MAX_CHATS_PER_OWNER = 200;
const MAX_TRACKED_THREADS_PER_OWNER = 64;
const THREAD_TTL_MS = 7 * 24 * 60 * 60_000;
const MAX_THREAD_SETTLED_IDS = 100;

export type NativeP2pThread = {
  chatId: string;
  rootMessageId: string;
  /** Omitted only for a successful send awaiting a conclusive root lookup. */
  threadId?: string;
  lastActivityMs: number;
  settled: string[];
  pending?: string;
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
type ChatCursor = NativeP2pChatMetadata & {
  watermarkMs: number;
  /** Last appearance in the provider's active-first discovery window. */
  lastDiscoveredAtMs?: number;
  settled: SettledMessage[];
  /** Next unvisited page in the current frozen query chain. */
  continuation?: PageContinuation;
  /** Written before ingress; settled only after conclusive handling. */
  pending: string[];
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
      || (t.pending !== undefined && !validId(t.pending))) throw new Error('invalid_native_p2p_thread');
  return {
    chatId: t.chatId,
    rootMessageId: t.rootMessageId,
    ...(t.threadId !== undefined ? { threadId: t.threadId } : {}),
    lastActivityMs: t.lastActivityMs,
    settled: t.settled.slice(-MAX_THREAD_SETTLED_IDS),
    ...(t.pending !== undefined ? { pending: t.pending } : {}),
  };
}

function pruneThreads(owner: OwnerCursor, now: number): void {
  if (!owner.threads) return;
  const recent = owner.threads.filter(t => t.lastActivityMs >= now - THREAD_TTL_MS);
  // Preserve round-robin order independently of LRU retention. Prefer work
  // interrupted before settlement, but never exceed the per-owner bound.
  const keep = new Set([...recent].sort((a, b) =>
    Number(!!b.pending) - Number(!!a.pending) || b.lastActivityMs - a.lastActivityMs)
    .slice(0, MAX_TRACKED_THREADS_PER_OWNER));
  owner.threads = recent.filter(t => keep.has(t));
}

function validPageToken(value: unknown): value is string {
  return typeof value === 'string' && value.trim() === value && value.length > 0
    && value.length <= 4_096 && !/[\u0000-\u001f\u007f]/u.test(value);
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
  const settled = chat.settled.map(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('invalid_native_p2p_store');
    const value = entry as Record<string, unknown>;
    if (!validId(value.id) || !validTimestamp(value.createdAtMs)) throw new Error('invalid_native_p2p_store');
    return { id: value.id, createdAtMs: value.createdAtMs };
  });
  let continuation: PageContinuation | undefined;
  if (chat.continuation !== undefined) {
    const value = record(chat.continuation);
    if (!validPageToken(value?.pageToken) || !validTimestamp(value?.startTimeSec)) {
      throw new Error('invalid_native_p2p_store');
    }
    continuation = { pageToken: value.pageToken, startTimeSec: value.startTimeSec };
  }
  if (chat.lastDiscoveredAtMs !== undefined && !validTimestamp(chat.lastDiscoveredAtMs)) {
    throw new Error('invalid_native_p2p_store');
  }
  if (chat.chatMode !== undefined && chat.chatMode !== 'group' && chat.chatMode !== 'topic') {
    throw new Error('invalid_native_p2p_store');
  }
  return {
    chatId,
    isExternal: chat.isExternal,
    ...peerMetadata(chat),
    ...(typeof chat.chatName === 'string' && chat.chatName ? { chatName: chat.chatName } : {}),
    ...(chat.chatMode ? { chatMode: chat.chatMode } : {}),
    watermarkMs: chat.watermarkMs,
    ...(chat.lastDiscoveredAtMs !== undefined ? { lastDiscoveredAtMs: chat.lastDiscoveredAtMs } : {}),
    settled,
    ...(continuation ? { continuation } : {}),
    pending: [...new Set(chat.pending as string[])],
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function interrupted(chat: ChatCursor): boolean {
  return chat.pending.length > 0 || chat.continuation !== undefined;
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
  }): void {
    if (!validTimestamp(input.discoveredAtMs)) throw new Error('invalid_native_p2p_discovery');
    this.mutate(store => {
      const owner = this.owner(store, input.larkAppId, input.ownerOpenId);
      const archivedWatermarks = readNativeP2pChatWatermarks(
        input.larkAppId, input.ownerOpenId, owner.epoch, owner.resetGeneration ?? 0,
        input.chats.filter(chat => !owner.chats[chat.chatId]).map(chat => chat.chatId),
        dirname(this.filename),
      );
      for (const chat of input.chats) {
        const existing = owner.chats[chat.chatId];
        if (existing) {
          existing.isExternal = chat.isExternal;
          if (chat.peerType && chat.peerOpenId) {
            existing.peerType = chat.peerType;
            existing.peerOpenId = chat.peerOpenId;
          } else {
            delete existing.peerType;
            delete existing.peerOpenId;
          }
          existing.lastDiscoveredAtMs = input.discoveredAtMs;
          if (chat.chatName) existing.chatName = chat.chatName;
          else delete existing.chatName;
          if (chat.chatMode) existing.chatMode = chat.chatMode;
          else delete existing.chatMode;
          continue;
        }
        owner.chats[chat.chatId] = {
          ...chat,
          watermarkMs: Math.max(owner.baselineAtMs, archivedWatermarks.get(chat.chatId) ?? 0),
          lastDiscoveredAtMs: input.discoveredAtMs,
          settled: [],
          pending: [],
        };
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
      return {
        thread: { ...thread, settled: [...thread.settled] },
        baselineAtMs: owner.baselineAtMs,
        chat: chat && this.metadata(chat),
      };
    });
  }

  /** Rotate after a read or an isolated failure. Never advance the chat
   * watermark from a thread. SQLite remains authoritative after eviction.
   * `discard` removes only unresolved seeds; `remove` removes conclusively
   * deleted/disbanded threads (never used for rate-limit or transient errors). */
  updateThread(appId: string, ownerId: string, epoch: number, thread: NativeP2pThread,
    action: 'rotate' | 'claim' | 'settle' | 'discard' | 'remove'): boolean {
    return this.mutate(store => {
      const owner = store.bots[appId]?.[ownerId];
      if (!owner || owner.epoch !== epoch || !owner.threads) return false;
      const index = owner.threads.findIndex(t => t.chatId === thread.chatId && t.rootMessageId === thread.rootMessageId);
      if (index < 0) return false;
      const current = owner.threads[index]!;
      if (current.threadId !== thread.threadId) return false;
      if (action === 'rotate') {
        owner.threads.push(...owner.threads.splice(index, 1));
      } else if (action === 'discard') {
        if (!current.threadId) owner.threads.splice(index, 1);
      } else if (action === 'remove') {
        owner.threads.splice(index, 1);
      } else {
        if (thread.pending !== undefined) current.pending = thread.pending;
        else delete current.pending;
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

  cursor(larkAppId: string, ownerOpenId: string, chatId: string): {
    watermarkMs: number;
    settledMessageIds: ReadonlySet<string>;
    pendingMessageIds: ReadonlySet<string>;
    continuation?: PageContinuation;
  } | undefined {
    const chat = this.read().bots[larkAppId]?.[ownerOpenId]?.chats[chatId];
    return chat ? {
      watermarkMs: chat.watermarkMs,
      settledMessageIds: new Set(chat.settled.map(entry => entry.id)),
      pendingMessageIds: new Set(chat.pending),
      ...(chat.continuation ? { continuation: { ...chat.continuation } } : {}),
    } : undefined;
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
  ): void {
    if (!validId(messageId) || !validTimestamp(createdAtMs)) throw new Error('invalid_native_p2p_message');
    this.mutate(store => {
      const chat = this.chat(store, larkAppId, ownerOpenId, chatId);
      chat.watermarkMs = Math.max(chat.watermarkMs, createdAtMs);
      chat.settled = [...chat.settled.filter(entry => entry.id !== messageId), { id: messageId, createdAtMs }];
      chat.pending = chat.pending.filter(id => id !== messageId);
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
