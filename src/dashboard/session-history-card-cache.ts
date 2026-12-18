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

  private removeInternal(messageId: string): void {
    const existing = this.entries.get(messageId);
    if (!existing) return;
    this.entries.delete(messageId);
    this.totalBytes = Math.max(0, this.totalBytes - existing.bytes);
    if (existing.cardId && this.cardIdToMessageId.get(existing.cardId) === messageId) {
      this.cardIdToMessageId.delete(existing.cardId);
    }
  }

  private evictIfNeeded(): void {
    // Drop expired entries from the oldest side first.
    for (const [messageId, entry] of this.entries) {
      if (this.isExpired(entry)) {
        this.removeInternal(messageId);
      }
    }
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxTotalBytes) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.removeInternal(oldestKey);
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

  record(
    messageId: string,
    cardJson: string,
    meta?: CardSnapshotRecordMeta,
  ): boolean {
    if (!messageId || typeof messageId !== 'string') return false;
    const parsed = parseCardJsonObject(cardJson);
    if (!parsed) {
      // Never retain a stale earlier snapshot if a newer card payload cannot be cached.
      this.removeInternal(messageId);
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

  /** Current write revision for a message, or 0 when no snapshot exists. */
  peekRevision(messageId: string): number {
    return this.entries.get(messageId)?.rev ?? 0;
  }

  /**
   * Strict CAS for history-resolution writes (list + /cards), separate from the
   * last-writer-wins `record` path used by intentional card actions.
   *
   * `expectedRevision` is captured by the caller immediately before resolution;
   * if another resolution wrote the same id in between, the revision differs and
   * this stale write is rejected. Version ordering additionally prevents an
   * older `update_time` (or an unversioned resolution) from downgrading a
   * versioned snapshot.
   */
  recordResolved(
    messageId: string,
    cardJson: string,
    meta: CardSnapshotRecordMeta | undefined,
    expectedRevision: number,
  ): boolean {
    if (!messageId || typeof messageId !== 'string') return false;
    const parsed = parseCardJsonObject(cardJson);
    if (!parsed) {
      this.removeInternal(messageId);
      return false;
    }
    const existing = this.entries.get(messageId);
    const currentRevision = existing?.rev ?? 0;
    if (expectedRevision !== currentRevision) return false;
    const incomingVersion = meta?.messageUpdateTime;
    const existingVersion = existing?.messageUpdateTime;
    if (
      incomingVersion !== undefined
      && existingVersion !== undefined
      && Number.isFinite(incomingVersion)
      && incomingVersion < existingVersion
    ) {
      return false;
    }
    // A versioned snapshot must not be downgraded by an unversioned resolution.
    if (incomingVersion === undefined && existingVersion !== undefined) return false;
    return this.storeObject(messageId, parsed, meta);
  }

  private storeObject(
    messageId: string,
    card: Record<string, unknown>,
    meta?: CardSnapshotRecordMeta,
  ): boolean {
    let json: string;
    try {
      json = JSON.stringify(card);
    } catch {
      return false;
    }
    const bytes = Buffer.byteLength(json, 'utf8');
    if (bytes > this.maxEntryBytes) {
      // Remove any stale smaller version so callers never read an outdated card.
      this.removeInternal(messageId);
      return false;
    }

    const previous = this.entries.get(messageId);
    const mergedCardId = meta?.cardId ?? previous?.cardId;
    const mergedAppId = meta?.larkAppId ?? previous?.larkAppId;
    const mergedChatId = meta?.chatId ?? previous?.chatId;

    if (previous) {
      this.removeInternal(messageId);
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
      this.removeInternal(messageId);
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
      this.removeInternal(messageId);
      return undefined;
    }
  }

  get(messageId: string): Record<string, unknown> | undefined {
    return this.getEntry(messageId)?.card;
  }

  delete(messageId: string): void {
    if (!messageId) return;
    this.removeInternal(messageId);
  }

  clear(): void {
    this.entries.clear();
    this.cardIdToMessageId.clear();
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
    if (!entry) return false;
    if (!mutator(entry.card)) {
      // Element mutation missed in local tree — drop the now-divergent snapshot so
      // history falls back to live message.get instead of serving stale card content.
      this.removeInternal(resolvedId);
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

export function recordCardSnapshot(
  messageId: string,
  cardJson: string,
  meta?: CardSnapshotRecordMeta,
): boolean {
  try {
    return sessionHistoryCardCache.record(messageId, cardJson, meta);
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

export function recordResolvedCardSnapshot(
  messageId: string,
  cardJson: string,
  meta: CardSnapshotRecordMeta | undefined,
  expectedRevision: number,
): boolean {
  try {
    return sessionHistoryCardCache.recordResolved(messageId, cardJson, meta, expectedRevision);
  } catch {
    return false;
  }
}

export function bindCardKitSnapshotId(cardId: string, messageId: string): void {
  try {
    sessionHistoryCardCache.bindCardId(cardId, messageId);
  } catch { /* non-fatal cache bookkeeping */ }
}

export function updateCardSnapshotByCardId(cardId: string, cardJson: string, messageId?: string): boolean {
  try {
    return sessionHistoryCardCache.updateByCardId(cardId, cardJson, messageId);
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
    return sessionHistoryCardCache.updateElementContent(cardId, elementId, content, messageId);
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
    return sessionHistoryCardCache.patchElement(cardId, elementId, partialElement, messageId);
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
    return sessionHistoryCardCache.insertElements(cardId, placement, elements, messageId);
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
    return sessionHistoryCardCache.replaceElement(cardId, elementId, element, messageId);
  } catch {
    return false;
  }
}

export function deleteCardSnapshotElement(cardId: string, elementId: string, messageId?: string): boolean {
  try {
    return sessionHistoryCardCache.deleteElement(cardId, elementId, messageId);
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
