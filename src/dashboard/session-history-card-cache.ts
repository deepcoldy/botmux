import { observeSessionHistoryLive } from './session-history-live-bridge.js';

/**
 * Bounded in-memory LRU cache for interactive card JSON snapshots sent or
 * updated by Botmux (Schema 1.0 & 2.0, including CardKit element updates).
 *
 * Why this exists:
 * - Feishu's `im.v1.messages` list endpoint often degrades Schema 2.0 cards
 *   (collapsible panels, tables, multi-column layouts, streaming replies) into
 *   either a flat Format A representation or an "upgrade client" placeholder.
 * - Even `im.v1.message.get` omits some client-rendered embedded sections.
 * - Caching the exact card JSON we sent/patched in memory (strictly bounded by
 *   entry count, per-entry byte size, total byte size, and TTL — never written
 *   to disk) lets the Dashboard session history render a faithful 1:1 view on
 *   cache hit, while gracefully falling back to live `message.get` parsing on
 *   cache miss (e.g., after daemon restart or for third-party bot cards).
 */

export interface CardSnapshotEntry {
  messageId: string;
  card: Record<string, unknown>;
  bytes: number;
  updatedAt: number;
  larkAppId?: string;
  chatId?: string;
  cardId?: string;
}

export interface SessionHistoryCardCacheOptions {
  maxEntries?: number;
  maxTotalBytes?: number;
  maxEntryBytes?: number;
  ttlMs?: number;
  now?: () => number;
}

export type CardElementPlacement =
  | { type: 'insert_before' | 'insert_after'; targetElementId: string }
  | { type: 'append' };

interface StoredCardSnapshot {
  json: string;
  bytes: number;
  updatedAt: number;
  /** Monotonic per-entry write revision; used for request-level CAS. */
  rev: number;
  larkAppId?: string;
  chatId?: string;
  cardId?: string;
  /** Authoritative card/message version (Lark update_time). Older resolutions
   *  must not overwrite a newer snapshot during concurrent reads. */
  messageUpdateTime?: number;
}

export interface CardSnapshotRecordMeta {
  larkAppId?: string;
  chatId?: string;
  cardId?: string;
  messageUpdateTime?: number;
}

export const DEFAULT_CARD_CACHE_MAX_ENTRIES = 400;
export const DEFAULT_CARD_CACHE_MAX_TOTAL_BYTES = 8 * 1024 * 1024; // 8 MiB
export const DEFAULT_CARD_CACHE_MAX_ENTRY_BYTES = 256 * 1024; // 256 KiB
export const DEFAULT_CARD_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function parseCardJsonObject(cardJson: string): Record<string, unknown> | null {
  if (typeof cardJson !== 'string' || !cardJson.trim()) return null;
  try {
    const parsed = JSON.parse(cardJson);
    if (!isPlainObject(parsed)) return null;
    // Skip Feishu template-only references with no inline structure.
    if (parsed.type === 'template' && !parsed.body && !parsed.elements) return null;
    return parsed;
  } catch {
    return null;
  }
}

function getCardElementArrays(node: Record<string, unknown>): Array<unknown[]> {
  const lists: Array<unknown[]> = [];
  if (isPlainObject(node.body) && Array.isArray(node.body.elements)) {
    lists.push(node.body.elements);
  }
  if (Array.isArray(node.elements)) {
    lists.push(node.elements);
  }
  if (Array.isArray(node.columns)) {
    for (const col of node.columns) {
      if (isPlainObject(col) && Array.isArray(col.elements)) {
        lists.push(col.elements);
      }
    }
  }
  return lists;
}

function walkCardElements(
  root: Record<string, unknown>,
  visitor: (list: unknown[], index: number, element: Record<string, unknown>) => boolean,
): boolean {
  const queue: Array<unknown[]> = [...getCardElementArrays(root)];
  while (queue.length > 0) {
    const list = queue.shift()!;
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (!isPlainObject(item)) continue;
      if (visitor(list, i, item)) return true;
      for (const nested of getCardElementArrays(item)) {
        queue.push(nested);
      }
    }
  }
  return false;
}

function getRootElementsArray(card: Record<string, unknown>): unknown[] | null {
  if (isPlainObject(card.body) && Array.isArray(card.body.elements)) {
    return card.body.elements;
  }
  if (Array.isArray(card.elements)) {
    return card.elements;
  }
  return null;
}

export class SessionHistoryCardCache {
  private readonly maxEntries: number;
  private readonly maxTotalBytes: number;
  private readonly maxEntryBytes: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  /** Map maintains LRU order: oldest at the front, most recently used at the back. */
  private readonly entries = new Map<string, StoredCardSnapshot>();
  private readonly cardIdToMessageId = new Map<string, string>();
  private totalBytes = 0;
  private revisionCounter = 0;
  private writeRevisionCounter = 0;
  /** Last revision per message, retained independently of the payload entry.
   *  Metadata is bounded and fail-closed if its own LRU slot is reclaimed. */
  private readonly revisions = new Map<string, number>();
  /** Intentional card writes/invalidations plus resolutions that prove a newer
   *  remote messageUpdateTime. Routine history backfills never advance it. */
  private readonly writeRevisions = new Map<string, number>();
  /**
   * App/chat metadata of the most recently invalidated snapshot per message.
   * Captured before the payload is dropped so the card-invalidate observation
   * can reach legacy sessions whose own larkAppId is absent. Bounded.
   */
  private readonly invalidationMeta = new Map<string, { larkAppId?: string; chatId?: string }>();

  /** Consume app/chat metadata captured at invalidation time. */
  consumeInvalidationMeta(messageId: string): { larkAppId?: string; chatId?: string } | undefined {
    const meta = this.invalidationMeta.get(messageId);
    this.invalidationMeta.delete(messageId);
    return meta;
  }

  constructor(options: SessionHistoryCardCacheOptions = {}) {
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_CARD_CACHE_MAX_ENTRIES));
    this.maxTotalBytes = Math.max(1024, Math.floor(options.maxTotalBytes ?? DEFAULT_CARD_CACHE_MAX_TOTAL_BYTES));
    this.maxEntryBytes = Math.min(
      this.maxTotalBytes,
      Math.max(256, Math.floor(options.maxEntryBytes ?? DEFAULT_CARD_CACHE_MAX_ENTRY_BYTES)),
    );
    this.ttlMs = Math.max(1000, Math.floor(options.ttlMs ?? DEFAULT_CARD_CACHE_TTL_MS));
    this.now = options.now ?? (() => Date.now());
  }

  get size(): number {
    return this.entries.size;
  }

  get byteSize(): number {
    return this.totalBytes;
  }

  private isExpired(entry: StoredCardSnapshot): boolean {
    return this.now() - entry.updatedAt > this.ttlMs;
  }

  /** Remove only the payload during an internal replacement; the caller's new
   *  entry gets one revision below, so this must not create an extra tombstone. */
  private removePayload(messageId: string): void {
    const existing = this.entries.get(messageId);
    if (!existing) return;
    this.entries.delete(messageId);
    this.totalBytes = Math.max(0, this.totalBytes - existing.bytes);
    if (existing.cardId && this.cardIdToMessageId.get(existing.cardId) === messageId) {
      this.cardIdToMessageId.delete(existing.cardId);
    }
  }

  /** External invalidation (delete/TTL/LRU/invalid action) retires the current
   *  generation even when no payload remains, so an older in-flight read loses. */
  private invalidate(messageId: string): void {
    const existing = this.entries.get(messageId);
    if (existing) {
      this.invalidationMeta.set(messageId, {
        ...(existing.larkAppId ? { larkAppId: existing.larkAppId } : {}),
        ...(existing.chatId ? { chatId: existing.chatId } : {}),
      });
      while (this.invalidationMeta.size > this.maxEntries * 2) {
        const oldest = this.invalidationMeta.keys().next().value;
        if (oldest === undefined) break;
        this.invalidationMeta.delete(oldest);
      }
    }
    this.removePayload(messageId);
    this.rememberRevision(messageId, ++this.revisionCounter);
    this.rememberWriteRevision(messageId, ++this.writeRevisionCounter);
  }

  private evictIfNeeded(): void {
    // Drop expired entries from the oldest side first.
    for (const [messageId, entry] of this.entries) {
      if (this.isExpired(entry)) {
        this.invalidate(messageId);
      }
    }
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxTotalBytes) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.invalidate(oldestKey);
    }
  }

  private trimCardIdIndex(): void {
    const cap = this.maxEntries * 2;
    while (this.cardIdToMessageId.size > cap) {
      const oldest = this.cardIdToMessageId.keys().next().value;
      if (oldest === undefined) break;
      this.cardIdToMessageId.delete(oldest);
    }
  }

  private rememberRevision(messageId: string, revision: number): void {
    this.revisions.delete(messageId);
    this.revisions.set(messageId, revision);
    const cap = this.maxEntries * 2;
    while (this.revisions.size > cap) {
      const oldest = this.revisions.keys().next().value;
      if (oldest === undefined) break;
      this.revisions.delete(oldest);
    }
  }

  private rememberWriteRevision(messageId: string, revision: number): void {
    this.writeRevisions.delete(messageId);
    this.writeRevisions.set(messageId, revision);
    const cap = this.maxEntries * 2;
    while (this.writeRevisions.size > cap) {
      const oldest = this.writeRevisions.keys().next().value;
      if (oldest === undefined) break;
      this.writeRevisions.delete(oldest);
    }
  }

  record(
    messageId: string,
    cardJson: string,
    meta?: CardSnapshotRecordMeta,
  ): boolean {
    if (!messageId || typeof messageId !== 'string') return false;
    const parsed = parseCardJsonObject(cardJson);
    if (!parsed) {
      // Never retain a stale earlier snapshot if a newer card payload cannot be cached.
      this.invalidate(messageId);
      return false;
    }
    // Version compare-and-swap: an older message version must not roll back a
    // newer snapshot written by a concurrent resolution.
    if (meta?.messageUpdateTime !== undefined) {
      const existing = this.entries.get(messageId);
      if (
        existing?.messageUpdateTime !== undefined
        && Number.isFinite(meta.messageUpdateTime)
        && meta.messageUpdateTime < existing.messageUpdateTime
      ) {
        return false;
      }
    }
    return this.storeObject(messageId, parsed, meta);
  }

  /**
   * Current write revision for a message. An absent entry uses the cache-wide
   * monotonic counter, never a reusable zero: expiry/eviction after a request
   * started therefore invalidates that request instead of reopening revision 0.
   */
  peekRevision(messageId: string): number {
    const existing = this.entries.get(messageId);
    if (existing) return existing.rev;
    const known = this.revisions.get(messageId);
    if (known !== undefined) {
      this.rememberRevision(messageId, known);
      return known;
    }
    // Allocate rather than resetting an unknown/evicted message to zero. The
    // first generation remains 0 for compatibility with the existing protocol.
    const revision = this.revisionCounter++;
    this.rememberRevision(messageId, revision);
    return revision;
  }

  /** Monotonic write generation for card-action retry fencing. A resolved read
   *  advances it only when its messageUpdateTime proves a newer remote version. */
  peekWriteRevision(messageId: string): number {
    const known = this.writeRevisions.get(messageId);
    if (known !== undefined) {
      this.rememberWriteRevision(messageId, known);
      return known;
    }
    const revision = this.writeRevisionCounter++;
    this.rememberWriteRevision(messageId, revision);
    return revision;
  }

  /**
   * Strict CAS for history-resolution writes (list + /cards), separate from the
   * last-writer-wins `record` path used by intentional card actions.
   *
   * A strictly newer message update_time may win even when the revision moved.
   * Every other conflict is rejected before any mutation; malformed resolutions
   * are simply ignored and never delete the currently winning snapshot.
   */
  recordResolved(
    messageId: string,
    cardJson: string,
    meta: CardSnapshotRecordMeta | undefined,
    expectedRevision: number,
  ): boolean {
    if (!messageId || typeof messageId !== 'string') return false;
    const existing = this.entries.get(messageId);
    const currentRevision = existing?.rev ?? this.revisions.get(messageId);
    const incomingVersion = meta?.messageUpdateTime;
    const existingVersion = existing?.messageUpdateTime;
    const incomingIsNewer = incomingVersion !== undefined && existingVersion !== undefined
      && Number.isFinite(incomingVersion) && Number.isFinite(existingVersion)
      && incomingVersion > existingVersion;
    if (!incomingIsNewer && (currentRevision === undefined || expectedRevision !== currentRevision)) return false;
    // A versioned snapshot must not be downgraded by an older or unversioned
    // resolution. Non-finite versions are not authoritative either.
    if (existingVersion !== undefined && (
      incomingVersion === undefined || !Number.isFinite(incomingVersion) || incomingVersion < existingVersion
    )) return false;
    const parsed = parseCardJsonObject(cardJson);
    if (!parsed) return false;
    return this.storeObject(messageId, parsed, meta, 'resolved');
  }

  private storeObject(
    messageId: string,
    card: Record<string, unknown>,
    meta: CardSnapshotRecordMeta | undefined,
    mode: 'action' | 'resolved' = 'action',
  ): boolean {
    let json: string;
    try {
      json = JSON.stringify(card);
    } catch {
      return false;
    }
    const bytes = Buffer.byteLength(json, 'utf8');
    if (bytes > this.maxEntryBytes) {
      // Intentional action writes invalidate stale content; a failed background
      // resolution is non-destructive and must preserve the current winner.
      if (mode === 'action') this.invalidate(messageId);
      return false;
    }

    const previous = this.entries.get(messageId);
    const resolvedRemoteAdvanced = mode === 'resolved'
      && previous?.messageUpdateTime !== undefined
      && meta?.messageUpdateTime !== undefined
      && Number.isFinite(meta.messageUpdateTime)
      && meta.messageUpdateTime > previous.messageUpdateTime;
    const mergedCardId = meta?.cardId ?? previous?.cardId;
    const mergedAppId = meta?.larkAppId ?? previous?.larkAppId;
    const mergedChatId = meta?.chatId ?? previous?.chatId;

    if (previous) {
      this.removePayload(messageId);
    }

    const stored: StoredCardSnapshot = {
      json,
      bytes,
      updatedAt: this.now(),
      rev: ++this.revisionCounter,
      ...(mergedAppId ? { larkAppId: mergedAppId } : {}),
      ...(mergedChatId ? { chatId: mergedChatId } : {}),
      ...(mergedCardId ? { cardId: mergedCardId } : {}),
      ...(meta?.messageUpdateTime !== undefined && Number.isFinite(meta.messageUpdateTime)
        ? { messageUpdateTime: meta.messageUpdateTime }
        : {}),
    };
    this.entries.set(messageId, stored);
    this.rememberRevision(messageId, stored.rev);
    if (mode === 'action' || resolvedRemoteAdvanced) {
      this.rememberWriteRevision(messageId, ++this.writeRevisionCounter);
    }
    this.totalBytes += bytes;
    if (mergedCardId) {
      this.cardIdToMessageId.delete(mergedCardId);
      this.cardIdToMessageId.set(mergedCardId, messageId);
      this.trimCardIdIndex();
    }
    this.evictIfNeeded();
    return this.entries.has(messageId);
  }

  bindCardId(cardId: string, messageId: string): void {
    if (!cardId || !messageId) return;
    this.cardIdToMessageId.delete(cardId);
    this.cardIdToMessageId.set(cardId, messageId);
    const existing = this.entries.get(messageId);
    if (existing) {
      existing.cardId = cardId;
    }
    this.trimCardIdIndex();
  }

  resolveMessageId(cardId: string, fallbackMessageId?: string): string | undefined {
    if (fallbackMessageId) return fallbackMessageId;
    if (!cardId) return undefined;
    return this.cardIdToMessageId.get(cardId);
  }

  getEntry(messageId: string): CardSnapshotEntry | undefined {
    if (!messageId) return undefined;
    const existing = this.entries.get(messageId);
    if (!existing) return undefined;
    if (this.isExpired(existing)) {
      this.invalidate(messageId);
      return undefined;
    }
    // Promote to MRU.
    this.entries.delete(messageId);
    this.entries.set(messageId, existing);
    try {
      const card = JSON.parse(existing.json);
      if (!isPlainObject(card)) return undefined;
      return {
        messageId,
        card,
        bytes: existing.bytes,
        updatedAt: existing.updatedAt,
        ...(existing.larkAppId ? { larkAppId: existing.larkAppId } : {}),
        ...(existing.chatId ? { chatId: existing.chatId } : {}),
        ...(existing.cardId ? { cardId: existing.cardId } : {}),
      };
    } catch {
      this.invalidate(messageId);
      return undefined;
    }
  }

  get(messageId: string): Record<string, unknown> | undefined {
    return this.getEntry(messageId)?.card;
  }

  delete(messageId: string): void {
    if (!messageId) return;
    this.invalidate(messageId);
  }

  clear(): void {
    this.entries.clear();
    this.cardIdToMessageId.clear();
    this.revisions.clear();
    this.writeRevisions.clear();
    this.invalidationMeta.clear();
    this.totalBytes = 0;
  }

  updateByCardId(cardId: string, cardJson: string, messageId?: string): boolean {
    const resolvedId = this.resolveMessageId(cardId, messageId);
    if (!resolvedId) return false;
    return this.record(resolvedId, cardJson, { cardId });
  }

  private mutateByCardId(
    cardId: string,
    messageId: string | undefined,
    mutator: (card: Record<string, unknown>) => boolean,
  ): boolean {
    const resolvedId = this.resolveMessageId(cardId, messageId);
    if (!resolvedId) return false;
    const entry = this.getEntry(resolvedId);
    if (!entry || !mutator(entry.card)) {
      // The card changed but the local tree cannot show how (never cached, or the
      // element is missing). Drop any divergent snapshot so history falls back to
      // live message.get, and move the revision so in-flight readers notice.
      this.invalidate(resolvedId);
      return false;
    }
    return this.storeObject(resolvedId, entry.card, {
      larkAppId: entry.larkAppId,
      chatId: entry.chatId,
      cardId: cardId || entry.cardId,
    });
  }

  updateElementContent(cardId: string, elementId: string, content: string, messageId?: string): boolean {
    if (!elementId) return false;
    return this.mutateByCardId(cardId, messageId, card =>
      walkCardElements(card, (_list, _idx, el) => {
        if (el.element_id !== elementId) return false;
        if (el.tag === 'div' && isPlainObject(el.text)) {
          el.text.content = content;
        } else {
          el.content = content;
        }
        return true;
      }),
    );
  }

  patchElement(
    cardId: string,
    elementId: string,
    partialElement: Record<string, unknown>,
    messageId?: string,
  ): boolean {
    if (!elementId || !isPlainObject(partialElement)) return false;
    return this.mutateByCardId(cardId, messageId, card =>
      walkCardElements(card, (_list, _idx, el) => {
        if (el.element_id !== elementId) return false;
        Object.assign(el, partialElement);
        return true;
      }),
    );
  }

  insertElements(
    cardId: string,
    placement: CardElementPlacement,
    elements: Record<string, unknown>[],
    messageId?: string,
  ): boolean {
    if (!Array.isArray(elements) || elements.length === 0) return false;
    return this.mutateByCardId(cardId, messageId, card => {
      if (placement.type === 'append') {
        const root = getRootElementsArray(card);
        if (!root) return false;
        root.push(...elements);
        return true;
      }
      return walkCardElements(card, (list, index, el) => {
        if (el.element_id !== placement.targetElementId) return false;
        const insertAt = placement.type === 'insert_before' ? index : index + 1;
        list.splice(insertAt, 0, ...elements);
        return true;
      });
    });
  }

  replaceElement(
    cardId: string,
    elementId: string,
    element: Record<string, unknown>,
    messageId?: string,
  ): boolean {
    if (!elementId || !isPlainObject(element)) return false;
    return this.mutateByCardId(cardId, messageId, card =>
      walkCardElements(card, (list, index, el) => {
        if (el.element_id !== elementId) return false;
        list[index] = { ...element, element_id: element.element_id ?? elementId };
        return true;
      }),
    );
  }

  deleteElement(cardId: string, elementId: string, messageId?: string): boolean {
    if (!elementId) return false;
    return this.mutateByCardId(cardId, messageId, card =>
      walkCardElements(card, (list, index, el) => {
        if (el.element_id !== elementId) return false;
        list.splice(index, 1);
        return true;
      }),
    );
  }
}

export const sessionHistoryCardCache = new SessionHistoryCardCache();

function observeCurrentCardSnapshot(
  messageId: string | undefined,
  accepted: boolean,
  meta?: { larkAppId?: string; chatId?: string },
): void {
  if (!accepted || !messageId) return;
  const entry = sessionHistoryCardCache.getEntry(messageId);
  const larkAppId = meta?.larkAppId ?? entry?.larkAppId;
  if (!entry || !larkAppId) return;
  observeSessionHistoryLive({
    kind: 'card',
    larkAppId,
    ...(meta?.chatId ?? entry.chatId ? { chatId: meta?.chatId ?? entry.chatId } : {}),
    messageId,
    card: entry.card,
  });
}

function observeCardKitMutation(cardId: string, messageId: string | undefined, accepted: boolean): void {
  const resolvedId = sessionHistoryCardCache.resolveMessageId(cardId, messageId);
  if (!resolvedId) return;
  if (accepted) {
    observeCurrentCardSnapshot(resolvedId, true);
    return;
  }
  // A rejected element mutation diverged from the local tree and the cache
  // invalidated the snapshot (or the card is gone). Notify the daemon so it
  // drops its stale full card and defers full-card hydration instead of keeping
  // serving the pre-mutation version. Carry the pre-invalidation app/chat so
  // legacy sessions without larkAppId still match.
  const meta = sessionHistoryCardCache.consumeInvalidationMeta(resolvedId);
  observeSessionHistoryLive({
    kind: 'card-invalidate',
    messageId: resolvedId,
    ...(meta?.larkAppId ? { larkAppId: meta.larkAppId } : {}),
    ...(meta?.chatId ? { chatId: meta.chatId } : {}),
  });
}

export function recordCardSnapshot(
  messageId: string,
  cardJson: string,
  meta?: CardSnapshotRecordMeta,
): boolean {
  try {
    const accepted = sessionHistoryCardCache.record(messageId, cardJson, meta);
    observeCurrentCardSnapshot(messageId, accepted, meta);
    return accepted;
  } catch {
    return false;
  }
}

export function peekCardSnapshotRevision(messageId: string): number {
  try {
    return sessionHistoryCardCache.peekRevision(messageId);
  } catch {
    return 0;
  }
}

export function peekCardSnapshotWriteRevision(messageId: string): number {
  try {
    return sessionHistoryCardCache.peekWriteRevision(messageId);
  } catch {
    return 0;
  }
}

export function recordResolvedCardSnapshot(
  messageId: string,
  cardJson: string,
  meta: CardSnapshotRecordMeta | undefined,
  expectedRevision: number,
): boolean {
  try {
    const accepted = sessionHistoryCardCache.recordResolved(messageId, cardJson, meta, expectedRevision);
    observeCurrentCardSnapshot(messageId, accepted, meta);
    return accepted;
  } catch {
    return false;
  }
}

export function bindCardKitSnapshotId(cardId: string, messageId: string): void {
  try {
    sessionHistoryCardCache.bindCardId(cardId, messageId);
  } catch { /* non-fatal cache bookkeeping */ }
}

/**
 * Resolve the message id for a CardKit mutation BEFORE the mutation runs. A
 * rejected mutation invalidates the snapshot and removes the cardId→messageId
 * mapping; re-resolving afterwards (when the caller omitted messageId) would
 * lose the daemon invalidation observation. The captured id is threaded into
 * both the mutation and the observer.
 */
function resolveMutationMessageId(cardId: string, messageId?: string): string | undefined {
  return sessionHistoryCardCache.resolveMessageId(cardId, messageId);
}

export function updateCardSnapshotByCardId(cardId: string, cardJson: string, messageId?: string): boolean {
  try {
    const resolvedId = resolveMutationMessageId(cardId, messageId);
    const accepted = sessionHistoryCardCache.updateByCardId(cardId, cardJson, resolvedId);
    observeCardKitMutation(cardId, resolvedId, accepted);
    return accepted;
  } catch {
    return false;
  }
}

export function updateCardSnapshotElementContent(
  cardId: string,
  elementId: string,
  content: string,
  messageId?: string,
): boolean {
  try {
    const resolvedId = resolveMutationMessageId(cardId, messageId);
    const accepted = sessionHistoryCardCache.updateElementContent(cardId, elementId, content, resolvedId);
    observeCardKitMutation(cardId, resolvedId, accepted);
    return accepted;
  } catch {
    return false;
  }
}

export function patchCardSnapshotElement(
  cardId: string,
  elementId: string,
  partialElement: Record<string, unknown>,
  messageId?: string,
): boolean {
  try {
    const resolvedId = resolveMutationMessageId(cardId, messageId);
    const accepted = sessionHistoryCardCache.patchElement(cardId, elementId, partialElement, resolvedId);
    observeCardKitMutation(cardId, resolvedId, accepted);
    return accepted;
  } catch {
    return false;
  }
}

export function insertCardSnapshotElements(
  cardId: string,
  placement: CardElementPlacement,
  elements: Record<string, unknown>[],
  messageId?: string,
): boolean {
  try {
    const resolvedId = resolveMutationMessageId(cardId, messageId);
    const accepted = sessionHistoryCardCache.insertElements(cardId, placement, elements, resolvedId);
    observeCardKitMutation(cardId, resolvedId, accepted);
    return accepted;
  } catch {
    return false;
  }
}

export function replaceCardSnapshotElement(
  cardId: string,
  elementId: string,
  element: Record<string, unknown>,
  messageId?: string,
): boolean {
  try {
    const resolvedId = resolveMutationMessageId(cardId, messageId);
    const accepted = sessionHistoryCardCache.replaceElement(cardId, elementId, element, resolvedId);
    observeCardKitMutation(cardId, resolvedId, accepted);
    return accepted;
  } catch {
    return false;
  }
}

export function deleteCardSnapshotElement(cardId: string, elementId: string, messageId?: string): boolean {
  try {
    const resolvedId = resolveMutationMessageId(cardId, messageId);
    const accepted = sessionHistoryCardCache.deleteElement(cardId, elementId, resolvedId);
    observeCardKitMutation(cardId, resolvedId, accepted);
    return accepted;
  } catch {
    return false;
  }
}

export function deleteCardSnapshot(messageId: string): void {
  try {
    sessionHistoryCardCache.delete(messageId);
  } catch { /* non-fatal */ }
}

export function getCardSnapshotEntry(messageId: string): CardSnapshotEntry | undefined {
  return sessionHistoryCardCache.getEntry(messageId);
}

export function getCardSnapshot(messageId: string): Record<string, unknown> | undefined {
  return sessionHistoryCardCache.get(messageId);
}
