import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';

const STORE_SCHEMA_VERSION = 1;
const MAX_OWNERS_PER_BOT = 16;
const MAX_CHATS_PER_OWNER = 200;

type SettledMessage = { id: string; createdAtMs: number };
type PageContinuation = { pageToken: string; startTimeSec: number };
export type NativeP2pChatMetadata = { chatId: string; isExternal: boolean; chatName?: string };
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
type Settlement = Pick<ChatCursor, 'watermarkMs' | 'settled'>;
type OwnerCursor = {
  epoch: number;
  baselineAtMs: number;
  chats: Record<string, ChatCursor>;
  /** Evicted chats with actual settlements, never discovery metadata. */
  settlements?: Record<string, Settlement>;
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

function validPageToken(value: unknown): value is string {
  return typeof value === 'string' && value.trim() === value && value.length > 0
    && value.length <= 4_096 && !/[\u0000-\u001f\u007f]/u.test(value);
}

function normalizeSettlement(chat: Record<string, unknown>): Settlement {
  if (!validTimestamp(chat.watermarkMs) || !Array.isArray(chat.settled)) {
    throw new Error('invalid_native_p2p_store');
  }
  const settled = chat.settled.map(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('invalid_native_p2p_store');
    const value = entry as Record<string, unknown>;
    if (!validId(value.id) || !validTimestamp(value.createdAtMs)) throw new Error('invalid_native_p2p_store');
    return { id: value.id, createdAtMs: value.createdAtMs };
  });
  return { watermarkMs: chat.watermarkMs, settled };
}

function normalizeChat(raw: unknown, chatId: string): ChatCursor {
  if (!validId(chatId) || !raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('invalid_native_p2p_store');
  }
  const chat = raw as Record<string, unknown>;
  if (!Array.isArray(chat.pending) || chat.pending.some(id => !validId(id))
      || typeof chat.isExternal !== 'boolean') {
    throw new Error('invalid_native_p2p_store');
  }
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
  return {
    chatId,
    isExternal: chat.isExternal,
    ...(typeof chat.chatName === 'string' && chat.chatName ? { chatName: chat.chatName } : {}),
    ...normalizeSettlement(chat),
    ...(chat.lastDiscoveredAtMs !== undefined ? { lastDiscoveredAtMs: chat.lastDiscoveredAtMs } : {}),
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

function pruneChats(owner: OwnerCursor, active?: ReadonlySet<string>): void {
  const entries = Object.entries(owner.chats);
  if (entries.length <= MAX_CHATS_PER_OWNER) return;
  const pinned = (chat: ChatCursor) => interrupted(chat) || active?.has(chat.chatId);
  const dormant = entries.filter(([, chat]) => !pinned(chat)).sort(([, left], [, right]) =>
    Math.max(right.watermarkMs, right.lastDiscoveredAtMs ?? 0)
    - Math.max(left.watermarkMs, left.lastDiscoveredAtMs ?? 0));
  const excess = entries.length - MAX_CHATS_PER_OWNER;
  for (const [chatId, chat] of dormant.slice(-excess)) {
    // A rejected/ignored message need not have a Session admission. Keep
    // the cursor and its overlap IDs even after dropping the contact.
    if (chat.settled.length) {
      (owner.settlements ??= {})[chatId] = { watermarkMs: chat.watermarkMs, settled: chat.settled };
    }
    delete owner.chats[chatId];
  }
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
          || !validTimestamp(owner.baselineAtMs) || !record(owner.chats)) {
        throw new Error('invalid_native_p2p_store');
      }
      const chats: Record<string, ChatCursor> = {};
      for (const [chatId, rawChat] of Object.entries(owner.chats as Record<string, unknown>)) {
        chats[chatId] = normalizeChat(rawChat, chatId);
      }
      owners[ownerOpenId] = { epoch: owner.epoch, baselineAtMs: owner.baselineAtMs, chats };
      if (owner.settlements !== undefined) {
        const rows = record(owner.settlements);
        if (!rows) throw new Error('invalid_native_p2p_store');
        const settlements: Record<string, Settlement> = {};
        for (const [chatId, value] of Object.entries(rows)) {
          const row = record(value);
          if (!validId(chatId) || !row || chats[chatId]) throw new Error('invalid_native_p2p_store');
          settlements[chatId] = normalizeSettlement(row);
        }
        owners[ownerOpenId].settlements = settlements;
      }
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
 * atomically replaced with 0600. Active overlap IDs are never capacity-evicted. */
export class PersonalSubstituteNativeP2pStore {
  readonly filename: string;

  constructor(dataDir: string) {
    this.filename = join(dataDir, 'personal-substitute-native-p2p.json');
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

  ensureOwner(larkAppId: string, ownerOpenId: string, epoch: number, baselineAtMs: number): void {
    if (!validId(larkAppId) || !validId(ownerOpenId) || !validTimestamp(epoch) || !validTimestamp(baselineAtMs)) {
      throw new Error('invalid_native_p2p_owner');
    }
    this.mutate(store => {
      const owners = (store.bots[larkAppId] ??= {});
      // A managed epoch change is authoritative even when no poller observed the
      // intermediate disabled state. It always creates a fresh no-history owner.
      if (owners[ownerOpenId]?.epoch !== epoch) owners[ownerOpenId] = { epoch, baselineAtMs, chats: {} };
      // Migration/capacity pruning is a maintenance boundary, never a side
      // effect of cursor reads or settlement in the middle of a message page.
      pruneChats(owners[ownerOpenId]);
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
   * after baseline may already have a new message waiting in that gap. */
  registerDiscoveredChats(input: {
    larkAppId: string;
    ownerOpenId: string;
    chats: readonly NativeP2pChatMetadata[];
    discoveredAtMs: number;
  }): void {
    if (!validTimestamp(input.discoveredAtMs)) throw new Error('invalid_native_p2p_discovery');
    this.mutate(store => {
      const owner = this.owner(store, input.larkAppId, input.ownerOpenId);
      for (const chat of input.chats) {
        const existing = owner.chats[chat.chatId];
        if (existing) {
          existing.isExternal = chat.isExternal;
          existing.lastDiscoveredAtMs = input.discoveredAtMs;
          if (chat.chatName) existing.chatName = chat.chatName;
          else delete existing.chatName;
          continue;
        }
        owner.chats[chat.chatId] = {
          ...chat,
          ...(owner.settlements?.[chat.chatId] ?? { watermarkMs: owner.baselineAtMs, settled: [] }),
          lastDiscoveredAtMs: input.discoveredAtMs,
          pending: [],
        };
        delete owner.settlements?.[chat.chatId];
      }
      pruneChats(owner, new Set(input.chats.map(chat => chat.chatId)));
    });
  }

  private metadata(chat: ChatCursor): NativeP2pChatMetadata {
    return {
      chatId: chat.chatId,
      isExternal: chat.isExternal,
      ...(chat.chatName ? { chatName: chat.chatName } : {}),
    };
  }

  /** Interrupted ingress/page chains stay eligible even outside the active window. */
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

  /** Confirmed-inactive cleanup only. Ordinary stop/restart never calls this. */
  resetBot(larkAppId: string): void {
    if (!existsSync(this.filename)) return;
    this.mutate(store => { delete store.bots[larkAppId]; });
  }
}
