import {
  startTransition,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { daemonVersionDiffersFromDisk, stripBotmuxVersionPrefix } from '../../../utils/daemon-version-display.js';
import { sessionSupports } from '../providers/registry.js';
import { dashboardLoginHref } from '../auth-login.js';
import { t } from '../ui.js';
import {
  appendOptimisticHistoryMessage,
  mergeOptimisticHistoryMessages,
  type UserBridgeOptimisticMessage,
} from './UserBridgeComposer.js';
import { sessionHistoryLruCache } from './history-cache.js';
import {
  historyStateFromPage,
  isHistoryPage,
  sessionHistoryRequests,
} from './history-client.js';
import { mergeHydratedCards, type CardBaseVersion } from './card-hydration.js';
import type {
  HistoryCardData,
  HistoryMessageItem,
  HistoryReaction,
  HistoryReactionOperator,
  HistoryState,
} from './types.js';

const REACTIONS_PER_VISIBLE_BATCH = 12;
const CARD_HYDRATION_DEBOUNCE_MS = 250;
const CARD_HYDRATION_MAX_IDS = 80;
const CARD_HYDRATION_MAX_ATTEMPTS = 3;
const MAX_SANITIZE_DEPTH = 8;
const CARD_ID_RE = /^om_[A-Za-z0-9_-]{1,128}$/;
const VALID_CARD_SCHEMAS = new Set(['2.0', '1.0', 'simplified']);

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function minFiniteCreateTime(messages: readonly HistoryMessageItem[]): number | undefined {
  let min: number | undefined;
  for (const message of messages) {
    const time = finiteNumber(message.createTime);
    if (time !== undefined && (min === undefined || time < min)) {
      min = time;
    }
  }
  return min;
}

function sanitizeNonNegativeInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

function sanitizeReactionOperator(raw: unknown): HistoryReactionOperator | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const candidate = raw as { id?: unknown; type?: unknown; name?: unknown };
  if (typeof candidate.id !== 'string' || candidate.id.trim().length === 0) return undefined;
  if (typeof candidate.type !== 'string' || candidate.type.trim().length === 0) return undefined;
  return {
    id: candidate.id,
    type: candidate.type,
    ...(typeof candidate.name === 'string' ? { name: candidate.name } : {}),
  };
}

function sanitizeReactions(raw: unknown): HistoryReaction[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const result: HistoryReaction[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const candidate = entry as { emojiType?: unknown; count?: unknown; operators?: unknown };
    if (typeof candidate.emojiType !== 'string' || candidate.emojiType.trim().length === 0) continue;
    if (typeof candidate.count !== 'number' || !Number.isSafeInteger(candidate.count) || candidate.count < 0) continue;
    if (Array.isArray(candidate.operators)) {
      const operators: HistoryReactionOperator[] = [];
      for (const rawOp of candidate.operators) {
        const op = sanitizeReactionOperator(rawOp);
        if (op) operators.push(op);
      }
      result.push({ emojiType: candidate.emojiType, count: candidate.count, operators });
    } else {
      result.push({ emojiType: candidate.emojiType, count: candidate.count });
    }
  }
  return result;
}

function isValidHydratedCard(value: unknown): value is HistoryCardData {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const card = value as { schema?: unknown; elements?: unknown };
  return typeof card.schema === 'string'
    && VALID_CARD_SCHEMAS.has(card.schema)
    && Array.isArray(card.elements);
}

function extractSafeHydratedCards(
  raw: unknown,
  requestedIds: readonly string[],
): Record<string, { card: HistoryCardData; content?: string }> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  const safe: Record<string, { card: HistoryCardData; content?: string }> = Object.create(null);
  let count = 0;
  for (const id of requestedIds) {
    if (!Object.prototype.hasOwnProperty.call(source, id)) continue;
    const entry = source[id];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const candidate = entry as { card?: unknown; content?: unknown };
    if (!isValidHydratedCard(candidate.card)) continue;
    safe[id] = typeof candidate.content === 'string'
      ? { card: candidate.card, content: candidate.content }
      : { card: candidate.card };
    count += 1;
  }
  return count > 0 ? safe : null;
}

function sanitizeDeferredCardIds(
  rawIds: unknown,
  messages: readonly HistoryMessageItem[],
): string[] {
  if (!Array.isArray(rawIds)) return [];
  const eligibleIds = new Set<string>();
  for (const message of messages) {
    if (typeof message.messageId === 'string'
      && CARD_ID_RE.test(message.messageId)
      && message.protectedRedacted !== true
      && message.deleted !== true) {
      eligibleIds.add(message.messageId);
    }
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const rawId of rawIds) {
    if (typeof rawId !== 'string' || !eligibleIds.has(rawId) || seen.has(rawId)) continue;
    seen.add(rawId);
    result.push(rawId);
  }
  return result;
}

function isRetryableCardStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function historyActivityAt(row: any): number | undefined {
  const value = Number(row?.lastMessageAt);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

function historyRevisionAt(row: any): number | undefined {
  const value = row?.historyRevision;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function stripConfirmedLiveTail(message: HistoryMessageItem): HistoryMessageItem {
  if (message.liveTail === undefined) return message;
  const { liveTail: _liveTail, ...confirmed } = message;
  return confirmed;
}

function sortHistoryByCreateTime(messages: HistoryMessageItem[]): HistoryMessageItem[] {
  // Stable ascending order: identity decides membership, createTime decides
  // display order. Missing timestamps sort last; Array.prototype.sort is stable.
  return [...messages].sort((a, b) => {
    const at = typeof a.createTime === 'number' && Number.isFinite(a.createTime) ? a.createTime : Number.POSITIVE_INFINITY;
    const bt = typeof b.createTime === 'number' && Number.isFinite(b.createTime) ? b.createTime : Number.POSITIVE_INFINITY;
    return at - bt;
  });
}

function dedupeHistoryById(messages: HistoryMessageItem[]): HistoryMessageItem[] {
  const seen = new Set<string>();
  const result: HistoryMessageItem[] = [];
  for (const message of messages) {
    if (message.messageId) {
      if (seen.has(message.messageId)) continue;
      seen.add(message.messageId);
    }
    result.push(message);
  }
  return result;
}

function sanitizeProtectedMessageAtDepth(
  message: HistoryMessageItem,
  depth: number,
): HistoryMessageItem {
  if (message.protectedRedacted === true) {
    const mask = typeof message.content === 'string' && message.content.length > 0 ? message.content : '';
    return {
      ...message,
      content: mask,
      card: undefined,
      // Merge-forward children and reactions carry their own content/operator
      // identity and must not survive the collapse.
      children: undefined,
      reactions: [],
      reactionsComplete: undefined,
      parentId: undefined,
      rootId: undefined,
      threadId: undefined,
      mentions: [],
      parts: mask ? [{ type: 'text', text: mask }] : [],
    };
  }
  if (!Array.isArray(message.children)) return message;
  // Bounded recursion: fail closed by truncating nested children past depth cap.
  if (depth >= MAX_SANITIZE_DEPTH) {
    return { ...message, children: undefined };
  }
  const nextChildren: HistoryMessageItem[] = [];
  let changed = false;
  for (const child of message.children) {
    if (!child || typeof child !== 'object' || Array.isArray(child)) {
      changed = true;
      continue;
    }
    const sanitizedChild = sanitizeProtectedMessageAtDepth(child, depth + 1);
    if (sanitizedChild !== child) changed = true;
    nextChildren.push(sanitizedChild);
  }
  return changed ? { ...message, children: nextChildren } : message;
}

/**
 * A redacted projection must never keep any pre-redaction structure: an old
 * card, nested paragraph image/file parts, quote/merge-forward references or
 * file/image keys, merge-forward children and reaction operators. Collapse to a
 * single text part carrying the server-provided mask/approved title. This is
 * the browser-side fail-closed boundary for a protected row.
 */
export function sanitizeProtectedMessage(message: HistoryMessageItem): HistoryMessageItem {
  return sanitizeProtectedMessageAtDepth(message, 0);
}

/** Defensive whole-page sanitize for raw/initial or restored rows. */
export function sanitizeProtectedMessages(messages: readonly HistoryMessageItem[]): HistoryMessageItem[] {
  return messages.map(sanitizeProtectedMessage);
}

/**
 * An unflagged remote projection may clear a temporary fence mask only when it
 * is not an older page emitted before the fence. Missing versions impose no
 * ordering constraint; non-finite versions fail closed. Mirrors the daemon
 * cache fence-clear authority.
 */
function fenceClearIsVersionAuthoritative(current: HistoryMessageItem, remote: HistoryMessageItem): boolean {
  const currentVersion = finiteNumber(current.updateTime);
  const remoteVersion = finiteNumber(remote.updateTime);
  if (remote.updateTime !== undefined && remoteVersion === undefined) return false;
  // A malformed local version cannot prove that the remote page is newer. A
  // versionless remote still follows the server's missing-version rule.
  if (current.updateTime !== undefined && currentVersion === undefined && remoteVersion !== undefined) {
    return false;
  }
  if (currentVersion === undefined || remoteVersion === undefined) return true;
  return remoteVersion >= currentVersion;
}

export function preserveConcurrentHistoryUpdates(
  latest: readonly HistoryMessageItem[],
  previous: readonly HistoryMessageItem[],
): HistoryMessageItem[] {
  const previousById = new Map<string, HistoryMessageItem>();
  for (const message of previous) {
    if (!message || typeof message.messageId !== 'string' || message.messageId.length === 0) continue;
    const existing = previousById.get(message.messageId);
    if (!existing) {
      previousById.set(message.messageId, message);
      continue;
    }
    if (existing.protectedRedacted === true && message.protectedRedacted !== true) {
      previousById.set(message.messageId, sanitizeProtectedMessage({
        ...existing,
        updateTime: finiteNumber(message.updateTime) ?? finiteNumber(existing.updateTime),
        createTime: finiteNumber(message.createTime) ?? finiteNumber(existing.createTime),
        senderName: message.senderName ?? existing.senderName,
        deleted: existing.deleted || message.deleted,
      }));
    } else if (message.protectedRedacted === true) {
      previousById.set(message.messageId, sanitizeProtectedMessage({
        ...message,
        senderName: message.senderName ?? existing.senderName,
        deleted: existing.deleted || message.deleted,
      }));
    } else if (existing.deleted && !message.deleted) {
      previousById.set(message.messageId, {
        ...message,
        ...existing,
        deleted: true,
      });
    } else {
      previousById.set(message.messageId, message);
    }
  }
  // Every entry here is confirmed by the fresh remote page, so the liveTail
  // marker must not survive (a later window could otherwise resurrect it).
  const reconciled = latest.map(remote => {
    const current = typeof remote.messageId === 'string' && remote.messageId.length > 0
      ? previousById.get(remote.messageId)
      : undefined;
    let merged: HistoryMessageItem;
    if (!current) {
      merged = remote;
    } else if (current.protectionFence === true && current.protectedRedacted !== true
      && remote.protectedRedacted !== true && remote.protectionFence !== true) {
      // The stored row is only a temporary chat-wide pending-fence placeholder
      // and the fresh authoritative page is unflagged (fence cleared): restore
      // the real projection instead of freezing the mask. An older page emitted
      // before the fence or a malformed non-finite version must not clear an
      // active/newer fence mask.
      merged = fenceClearIsVersionAuthoritative(current, remote)
        ? remote
        : { ...remote, ...current };
    } else if (remote.protectedRedacted === true) {
      // A fresh authoritative protected projection wins over the local mask.
      // This lets a redactor-approved title-only projection replace an earlier
      // generic placeholder; the final sanitize strips any residual structure.
      // Recall is sticky too: a protected+deleted row must not lose deleted when
      // a later protected title-only projection omits the flag.
      merged = {
        ...remote,
        senderName: remote.senderName ?? current.senderName,
        deleted: current.deleted || remote.deleted,
      };
    } else if (current.protectedRedacted === true) {
      // Sticky security boundary against an UNFLAGGED remote: once a row is known
      // protected, never adopt a newer-looking raw projection (a re-fetch/
      // version race can otherwise resurrect the secret body). Keep only
      // non-content display fields from the fresh remote and re-sanitize.
      merged = sanitizeProtectedMessage({
        ...current,
        updateTime: finiteNumber(remote.updateTime) ?? finiteNumber(current.updateTime),
        createTime: finiteNumber(remote.createTime) ?? finiteNumber(current.createTime),
        senderName: remote.senderName ?? current.senderName,
        deleted: current.deleted || remote.deleted,
      });
    } else {
      const currentVersion = finiteNumber(current.updateTime);
      const remoteVersion = finiteNumber(remote.updateTime);
      const currentIsNewer = currentVersion !== undefined && remoteVersion !== undefined && currentVersion > remoteVersion;
      const remoteIsNewer = currentVersion !== undefined && remoteVersion !== undefined && remoteVersion > currentVersion;
      // A versioned authoritative remote edit wins over a local row that has no
      // updateTime (e.g. a full card observed before any version was attached).
      // Without this the versionless local card was treated as "not older" and
      // pinned forever, stamping the remote version onto stale secret content.
      const remoteVersionAuthority = remoteVersion !== undefined
        && (currentVersion === undefined || remoteVersion > currentVersion);
      // Mirror the daemon: an exact full card must not be rolled back to a
      // simplified projection when the remote is not strictly newer (same version
      // or equal timestamp). A versioned remote edit over a versionless local
      // card is newer and must be allowed to replace it.
      const exactCardWouldDowngrade = Boolean(
        current.card && current.card.schema !== 'simplified'
        && (!remote.card || remote.card.schema === 'simplified')
        && !remoteVersionAuthority,
      );
      if (currentIsNewer
        || (current.deleted && !remote.deleted)
        || (!remoteVersionAuthority && !remoteIsNewer && current.updated && !remote.updated)
        || exactCardWouldDowngrade) {
        merged = { ...remote, ...current };
      } else {
        merged = remote;
      }
    }
    return sanitizeProtectedMessage(stripConfirmedLiveTail(merged));
  });
  const latestIds = new Set(latest.map(message => message.messageId).filter(Boolean));
  // Window floor: a tail older than the authoritative page's oldest item is an
  // ancient edit/replay and belongs to older pages, not the latest window.
  const minRemoteTime = minFiniteCreateTime(latest);
  // Retain exactly the live write-through tails the in-flight remote page omitted.
  // Identity/marker based, not createTime: a delayed live event can carry an
  // older timestamp than the remote page's newest item (but not below its floor).
  // Older pagination pages are not tagged liveTail, so they are not re-added here.
  const concurrentTail = previous
    .filter(message => {
      const msgTime = finiteNumber(message.createTime);
      return !(message as HistoryMessageItem & { _optimistic?: boolean })._optimistic
        && message.liveTail === true
        && typeof message.messageId === 'string' && message.messageId.length > 0
        && !latestIds.has(message.messageId)
        && (minRemoteTime === undefined || msgTime === undefined || msgTime >= minRemoteTime);
    })
    .map(sanitizeProtectedMessage);
  return sortHistoryByCreateTime([...reconciled, ...concurrentTail]);
}

/**
 * generation guards every read/hydration path; cached entries are shown first
 * and revalidated without replacing the visible list with a loading spinner.
 */
export function useSessionHistoryState() {
  const [historyState, setHistoryState] = useState<HistoryState | null>(null);
  const historyStateRef = useRef<HistoryState | null>(null);
  historyStateRef.current = historyState;
  const requestGenRef = useRef(0);
  const openGenerationCounterRef = useRef(0);
  const activeOpenGenerationRef = useRef(0);
  const activeSessionRef = useRef<string | null>(null);
  const activeActivityAtRef = useRef<number | undefined>(undefined);
  const activeHistoryRevisionRef = useRef<number | undefined>(undefined);
  const latestCommittedRef = useRef(0);
  const paginationOperationRef = useRef(0);
  const loadingMoreInFlightRef = useRef(false);
  const seenPageTokensRef = useRef(new Set<string>());
  const loadedOlderRef = useRef(false);
  const reactionControllersRef = useRef(new Set<AbortController>());
  const updateStatusControllerRef = useRef<AbortController | null>(null);
  // Id-based card hydration, symmetric to reactions: the first paint resolves
  // only the newest few cards; every other unresolved interactive card is
  // fetched in one batched `/history/cards` call. Because hydration is keyed by
  // message id, it works for any loaded segment and survives a cache restore.
  const cardHydrationGenRef = useRef(0);
  const cardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cardPendingIdsRef = useRef<Set<string>>(new Set());
  const cardInflightIdsRef = useRef<Set<string>>(new Set());
  const cardAttemptsRef = useRef<Map<string, number>>(new Map());
  // Per-id nonce for replace intent. An old batch may clear only the generation
  // it captured, never a newer refresh's re-armed replacement intent.
  const cardReplaceVersionsRef = useRef(new Map<string, number>());
  const cardReplaceVersionCounterRef = useRef(0);
  const cardControllersRef = useRef<Set<AbortController>>(new Set());

  const abortUpdateStatusCheck = useCallback(() => {
    updateStatusControllerRef.current?.abort();
    updateStatusControllerRef.current = null;
  }, []);

  const clearCardHydrationTimer = useCallback(() => {
    if (cardTimerRef.current) clearTimeout(cardTimerRef.current);
    cardTimerRef.current = null;
  }, []);

  const cancelCardHydration = useCallback(() => {
    cardHydrationGenRef.current += 1;
    clearCardHydrationTimer();
    cardPendingIdsRef.current.clear();
    cardInflightIdsRef.current.clear();
    cardReplaceVersionsRef.current.clear();
    for (const controller of cardControllersRef.current) controller.abort();
    cardControllersRef.current.clear();
  }, [clearCardHydrationTimer]);

  const patchHydratedCards = useCallback((
    sessionId: string,
    hydrated: Record<string, { card?: HistoryMessageItem['card']; content?: string }>,
    hydrationGen: number,
    baseVersionById?: ReadonlyMap<string, CardBaseVersion>,
    replaceIds?: ReadonlySet<string>,
  ): void => {
    startTransition(() => {
      setHistoryState(prev => {
        if (!prev
          || prev.sessionId !== sessionId
          || activeSessionRef.current !== sessionId
          || cardHydrationGenRef.current !== hydrationGen) {
          return prev;
        }
        const { messages, appliedIds } = mergeHydratedCards(prev.messages, hydrated, baseVersionById, replaceIds);
        if (messages === prev.messages && appliedIds.length === 0) return prev;
        // Successfully hydrated ids no longer need deferred re-hydration, so the
        // LRU projection does not carry stale deferred ids across a reopen.
        const applied = new Set(appliedIds);
        const deferredCardIds = (prev.deferredCardIds ?? []).filter(id => !applied.has(id));
        const deferredCardCount = prev.deferredCardIds
          ? deferredCardIds.length
          : Math.max(0, (prev.deferredCardCount ?? 0) - appliedIds.length);
        return { ...prev, messages, deferredCardIds, deferredCardCount };
      });
    });
  }, []);

  const flushCardHydration = useCallback(async (sessionId: string, hydrationGen: number): Promise<void> => {
    if (cardHydrationGenRef.current !== hydrationGen || activeSessionRef.current !== sessionId) return;
    cardTimerRef.current = null;
    const ids = [...cardPendingIdsRef.current]
      .filter(id => !cardInflightIdsRef.current.has(id))
      .slice(0, CARD_HYDRATION_MAX_IDS);
    cardPendingIdsRef.current = new Set([...cardPendingIdsRef.current].filter(id => !ids.includes(id)));
    if (ids.length === 0) return;

    ids.forEach(id => cardInflightIdsRef.current.add(id));
    // Snapshot content/updateTime and the immutable card reference. A refresh
    // that changes any of them invalidates this batch's patch (compare-and-swap).
    const currentMessages = historyStateRef.current?.sessionId === sessionId
      ? historyStateRef.current.messages
      : [];
    const baseVersionById = new Map<string, CardBaseVersion>(
      ids.map(id => {
        const msg = currentMessages.find(m => m.messageId === id);
        return [id, { content: msg?.content, updateTime: msg?.updateTime, card: msg?.card }];
      }),
    );
    // Capture replace generations with the batch. A refresh can re-arm an id
    // while this request is in flight; this batch must neither consume nor clear
    // that newer generation.
    const replaceVersions = new Map<string, number>();
    for (const id of ids) {
      const version = cardReplaceVersionsRef.current.get(id);
      if (version !== undefined) replaceVersions.set(id, version);
    }
    const replaceIds = new Set(replaceVersions.keys());
    const controller = new AbortController();
    cardControllersRef.current.add(controller);
    const isCurrentBatch = (): boolean => (
      cardHydrationGenRef.current === hydrationGen
      && activeSessionRef.current === sessionId
      && !controller.signal.aborted
    );
    try {
      const res = await fetch(
        `/api/sessions/${encodeURIComponent(sessionId)}/history/cards?messageIds=${encodeURIComponent(ids.join(','))}`,
        { cache: 'no-store', signal: controller.signal },
      );
      if (!isCurrentBatch()) return;
      if (!res.ok) {
        if (isRetryableCardStatus(res.status)) {
          throw new Error(`cards_${res.status}`);
        }
        // Non-retryable 4xx (e.g. 400/401/403/404): stop retrying immediately.
        for (const id of ids) {
          if (cardReplaceVersionsRef.current.get(id) === replaceVersions.get(id)) {
            cardReplaceVersionsRef.current.delete(id);
          }
        }
        return;
      }
      const body = await res.json().catch(() => ({}));
      if (!isCurrentBatch()) return;
      const safeCards = extractSafeHydratedCards(body?.cardsByMessageId, ids);
      if (safeCards) {
        patchHydratedCards(sessionId, safeCards, hydrationGen, baseVersionById, replaceIds);
      }
      // HTTP 200: the server made its bounded best effort. Clear only the replace
      // generations captured by this batch; newer re-arms have a different nonce.
      for (const id of ids) {
        cardAttemptsRef.current.delete(id);
        if (cardReplaceVersionsRef.current.get(id) === replaceVersions.get(id)) {
          cardReplaceVersionsRef.current.delete(id);
        }
      }
    } catch {
      if (!isCurrentBatch()) return;
      // Network/408/429/5xx: preserve intent and retry, strictly capped per id.
      const retryable = ids.filter((id) => {
        const attempts = (cardAttemptsRef.current.get(id) ?? 0) + 1;
        cardAttemptsRef.current.set(id, attempts);
        return attempts < CARD_HYDRATION_MAX_ATTEMPTS;
      });
      if (retryable.length > 0) {
        retryable.forEach(id => cardPendingIdsRef.current.add(id));
        if (!cardTimerRef.current) {
          cardTimerRef.current = setTimeout(() => void flushCardHydration(sessionId, hydrationGen), CARD_HYDRATION_DEBOUNCE_MS);
          (cardTimerRef.current as { unref?: () => void }).unref?.();
        }
      }
    } finally {
      cardControllersRef.current.delete(controller);
      if (cardHydrationGenRef.current === hydrationGen) {
        ids.forEach(id => cardInflightIdsRef.current.delete(id));
        // New ids (including ones that overlapped this batch) may be pending.
        if (cardPendingIdsRef.current.size > 0 && activeSessionRef.current === sessionId && !cardTimerRef.current) {
          cardTimerRef.current = setTimeout(() => void flushCardHydration(sessionId, hydrationGen), CARD_HYDRATION_DEBOUNCE_MS);
          (cardTimerRef.current as { unref?: () => void }).unref?.();
        }
      }
    }
  }, [patchHydratedCards]);

  const scheduleCardHydration = useCallback((
    sessionId: string,
    messages: readonly HistoryMessageItem[],
    options: { deferredIds?: readonly string[] } = {},
  ): void => {
    if (activeSessionRef.current !== sessionId) return;
    // Server-reported cold ids: fetch even if a partial Format A card exists,
    // and allow the response to replace it (CAS-gated in the merge). Never ask
    // for a protected row's raw card: its hydration must stay collapsed.
    const protectedIds = new Set(
      messages.filter(message => message.protectedRedacted === true).map(message => message.messageId),
    );
    const deletedIds = new Set(
      messages.filter(message => message.deleted === true).map(message => message.messageId),
    );
    for (const rawId of options.deferredIds ?? []) {
      const id = String(rawId ?? '');
      if (!CARD_ID_RE.test(id)) continue;
      if (protectedIds.has(id) || deletedIds.has(id)) continue;
      if ((cardAttemptsRef.current.get(id) ?? 0) >= CARD_HYDRATION_MAX_ATTEMPTS) continue;
      cardPendingIdsRef.current.add(id);
      cardReplaceVersionsRef.current.set(id, ++cardReplaceVersionCounterRef.current);
    }
    for (const message of messages) {
      const id = message.messageId;
      if (!id || !CARD_ID_RE.test(id) || message.protectedRedacted === true
        || message.deleted || message.msgType !== 'interactive' || message.card) continue;
      if (cardPendingIdsRef.current.has(id)) continue;
      if ((cardAttemptsRef.current.get(id) ?? 0) >= CARD_HYDRATION_MAX_ATTEMPTS) continue;
      // Add even when in flight: flush excludes in-flight ids from the current
      // batch but retains them in pending so a follow-up batch covers them.
      cardPendingIdsRef.current.add(id);
    }
    if (cardPendingIdsRef.current.size > 0 && !cardTimerRef.current) {
      const hydrationGen = cardHydrationGenRef.current;
      cardTimerRef.current = setTimeout(() => void flushCardHydration(sessionId, hydrationGen), CARD_HYDRATION_DEBOUNCE_MS);
      (cardTimerRef.current as { unref?: () => void }).unref?.();
    }
  }, [flushCardHydration]);

  const abortReactionHydration = useCallback(() => {
    for (const controller of reactionControllersRef.current) controller.abort();
    reactionControllersRef.current.clear();
  }, []);

  const hydrateHistoryReactions = useCallback((
    sessionId: string,
    messages: readonly HistoryMessageItem[],
    seq: number,
  ): void => {
    if (activeSessionRef.current !== sessionId || requestGenRef.current !== seq) return;
    // Every page is read oldest→newest and prepended above the junction with
    // the already-visible list. The newest end of a fetched segment is the
    // first part reached while scrolling up from that junction, so it is the
    // batch worth hydrating first.
    const visible = messages.slice(-REACTIONS_PER_VISIBLE_BATCH);
    const ids = [...new Set(visible
      .filter(message => !message.deleted && message.protectedRedacted !== true
        && message.reactions === undefined
        && typeof message.messageId === 'string' && CARD_ID_RE.test(message.messageId))
      .map(message => message.messageId!))];
    if (ids.length === 0) return;
    const requestedIds = new Set(ids);
    const controller = new AbortController();
    reactionControllersRef.current.add(controller);
    void (async () => {
      try {
        const res = await fetch(
          `/api/sessions/${encodeURIComponent(sessionId)}/history/reactions?messageIds=${encodeURIComponent(ids.join(','))}`,
          { cache: 'no-store', signal: controller.signal },
        );
        if (!res.ok || controller.signal.aborted || requestGenRef.current !== seq || activeSessionRef.current !== sessionId) return;
        const body = await res.json().catch(() => ({}));
        if (controller.signal.aborted || requestGenRef.current !== seq || activeSessionRef.current !== sessionId) return;
        const rawById = body?.reactionsByMessageId;
        if (!rawById || typeof rawById !== 'object' || Array.isArray(rawById)) return;
        const rawCompleteById = body?.reactionsCompleteByMessageId;
        const completeById = rawCompleteById && typeof rawCompleteById === 'object' && !Array.isArray(rawCompleteById)
          ? rawCompleteById as Record<string, unknown>
          : undefined;
        const safeById: Record<string, HistoryReaction[]> = Object.create(null);
        const safeCompleteById: Record<string, boolean | undefined> = Object.create(null);
        let hasValid = false;
        for (const id of requestedIds) {
          if (!Object.prototype.hasOwnProperty.call(rawById, id)) continue;
          const sanitized = sanitizeReactions((rawById as Record<string, unknown>)[id]);
          if (!sanitized) continue;
          safeById[id] = sanitized;
          const complete = completeById?.[id];
          safeCompleteById[id] = typeof complete === 'boolean' ? complete : undefined;
          hasValid = true;
        }
        if (!hasValid) return;
        startTransition(() => {
          setHistoryState(prev => {
            if (!prev
              || prev.sessionId !== sessionId
              || activeSessionRef.current !== sessionId
              || requestGenRef.current !== seq
              || controller.signal.aborted) {
              return prev;
            }
            let changed = false;
            const nextMessages = prev.messages.map(message => {
              // Never attach hydrated reactions to a protected, deleted, unrequested,
              // or already-populated row (a slow batch must not overwrite fresh local
              // reactions or predate a redaction/recall marker).
              if (!message.messageId
                || !requestedIds.has(message.messageId)
                || message.protectedRedacted === true
                || message.deleted === true
                || message.reactions !== undefined
                || !Object.prototype.hasOwnProperty.call(safeById, message.messageId)) {
                return message;
              }
              changed = true;
              return {
                ...message,
                reactions: safeById[message.messageId],
                reactionsComplete: safeCompleteById[message.messageId],
              };
            });
            return changed ? { ...prev, messages: nextMessages } : prev;
          });
        });
      } catch { /* graceful degradation, including intentional abort */ }
      finally {
        reactionControllersRef.current.delete(controller);
      }
    })();
  }, []);

  const revalidate = useCallback(async (sessionId: string): Promise<void> => {
    if (activeSessionRef.current !== sessionId) return;
    const seq = ++requestGenRef.current;
    paginationOperationRef.current += 1;
    loadingMoreInFlightRef.current = false;
    // A refresh supersedes an earlier-page response. Clear its visible busy bit
    // immediately; the stale response will fail the generation check below.
    setHistoryState(prev => (
      prev && prev.sessionId === sessionId && prev.loadingMore
        ? { ...prev, loadingMore: false }
        : prev
    ));
    try {
      const { response, body } = await sessionHistoryRequests.refresh(sessionId);
      if (requestGenRef.current !== seq || activeSessionRef.current !== sessionId) return;
      if (!response.ok || body?.ok === false || !isHistoryPage(body)) {
        const error = String(body?.error ?? response.status);
        setHistoryState(prev => prev && prev.sessionId === sessionId && prev.loading
          ? { ...prev, loading: false, error }
          : prev);
        return;
      }
      const latest: HistoryMessageItem[] = body.messages;
      latestCommittedRef.current += 1;
      // Derive hydration inputs from the RECONCILED/sanitized view, not raw
      // `latest`: a sticky protected mask (or deleted flag) may live only on the
      // current row while the fresh raw message is unflagged. Feeding raw latest
      // would still request reactions/cards for the protected id.
      const previousMessages = historyStateRef.current?.sessionId === sessionId
        ? historyStateRef.current.messages
        : [];
      const hydrationMessages = preserveConcurrentHistoryUpdates(latest, previousMessages);
      startTransition(() => {
        setHistoryState(prev => {
          if (!prev
            || prev.sessionId !== sessionId
            || activeSessionRef.current !== sessionId
            || requestGenRef.current !== seq) {
            return prev;
          }
          const latestIds = new Set(latest.map(message => message.messageId).filter(Boolean));
          const earliestLatestTime = minFiniteCreateTime(latest);
          const seenOlderIds = new Set<string>();
          const preservedOlder = loadedOlderRef.current && earliestLatestTime !== undefined
            ? prev.messages
                .filter(message => {
                  if ((message as { _optimistic?: boolean })._optimistic) return false;
                  // liveTail messages are owned by preserveConcurrentHistoryUpdates;
                  // keeping them here too would duplicate the same id at the boundary.
                  if (message.liveTail === true) return false;
                  const msgTime = finiteNumber(message.createTime);
                  if (msgTime === undefined || msgTime > earliestLatestTime) return false;
                  if (message.messageId) {
                    if (latestIds.has(message.messageId) || seenOlderIds.has(message.messageId)) return false;
                    seenOlderIds.add(message.messageId);
                  }
                  return true;
                })
                .map(sanitizeProtectedMessage)
            : [];
          const mergedLatest = mergeOptimisticHistoryMessages(
            preserveConcurrentHistoryUpdates(latest, prev.messages),
            prev.messages,
          );
          const messages = dedupeHistoryById(
            preservedOlder.length > 0 ? [...preservedOlder, ...mergedLatest] : mergedLatest,
          );
          // Reconcile rather than union forever: older ids survive only with their
          // preserved messages; latest ids are owned by this fresh page. A latest
          // card that is now fully resolved therefore leaves the deferred set.
          const preservedOlderIds = new Set(preservedOlder.map(message => message.messageId).filter(Boolean));
          const deferredCardIds = sanitizeDeferredCardIds([
            ...(prev.deferredCardIds ?? []).filter(id => preservedOlderIds.has(id)),
            ...(Array.isArray(body.deferredCardIds) ? body.deferredCardIds : []),
          ], messages);
          if (!loadedOlderRef.current) {
            seenPageTokensRef.current.clear();
          }
          const nextPageToken = typeof body.pageToken === 'string' && body.pageToken.trim().length > 0
            ? body.pageToken
            : undefined;
          return {
            ...prev,
            loading: false,
            loadingMore: false,
            loadMoreFailed: false,
            error: undefined,
            staleHint: undefined,
            ownerOpenId: body.ownerOpenId ?? prev.ownerOpenId,
            activityAt: activeActivityAtRef.current,
            historyRevision: activeHistoryRevisionRef.current,
            needsRevalidate: false,
            scope: body.scope === 'chat' ? 'chat' : body.scope === 'thread' ? 'thread' : prev.scope,
            source: body.source === 'local' ? 'local' : undefined,
            hint: body.hint === 'local_history_unavailable' ? 'local_history_unavailable' : undefined,
            deferredCardCount: deferredCardIds.length,
            deferredCardIds,
            messages,
            ...(loadedOlderRef.current
              ? {}
              : {
                  hasMore: Boolean(body.hasMore && nextPageToken),
                  pageToken: nextPageToken,
                }),
          };
        });
      });
      hydrateHistoryReactions(sessionId, hydrationMessages, seq);
      // The bounded list response resolved only the newest few cards; fetch the
      // remaining unresolved/deferred card ids in one background batch. IDs are
      // filtered against the reconciled messages (protected/deleted excluded).
      const safeDeferredIds = sanitizeDeferredCardIds(body.deferredCardIds, hydrationMessages);
      scheduleCardHydration(sessionId, hydrationMessages, { deferredIds: safeDeferredIds });
    } catch (error) {
      if (requestGenRef.current !== seq || activeSessionRef.current !== sessionId) return;
      setHistoryState(prev => prev && prev.sessionId === sessionId && prev.loading
        ? { ...prev, loading: false, error: String(error) }
        : prev);
    }
  }, [hydrateHistoryReactions, scheduleCardHydration]);

  const openSession = useCallback((sessionId: string, row?: any): void => {
    const seq = ++requestGenRef.current;
    paginationOperationRef.current += 1;
    loadingMoreInFlightRef.current = false;
    seenPageTokensRef.current.clear();
    const openGeneration = ++openGenerationCounterRef.current;
    activeOpenGenerationRef.current = openGeneration;
    cancelCardHydration();
    cardAttemptsRef.current.clear();
    abortReactionHydration();
    abortUpdateStatusCheck();
    activeSessionRef.current = sessionId;
    activeActivityAtRef.current = historyActivityAt(row);
    activeHistoryRevisionRef.current = historyRevisionAt(row);
    loadedOlderRef.current = false;
    sessionHistoryRequests.activate(sessionId);

    const cached = sessionHistoryLruCache.get(sessionId);
    if (cached) {
      loadedOlderRef.current = cached.loadedOlder;
      // Defensive sanitize: an LRU entry written by an older build could carry
      // protected reactions/children, so re-apply the fail-closed projection.
      const cachedMessages = sanitizeProtectedMessages(cached.state.messages);
      const cachedDeferredIds = sanitizeDeferredCardIds(cached.state.deferredCardIds, cachedMessages);
      const cachedDeferredCount = Array.isArray(cached.state.deferredCardIds)
        ? cachedDeferredIds.length
        : sanitizeNonNegativeInt(cached.state.deferredCardCount, 0);
      setHistoryState({
        ...cached.state,
        messages: cachedMessages,
        deferredCardIds: cachedDeferredIds,
        deferredCardCount: cachedDeferredCount,
        openGeneration,
        loading: false,
        loadingMore: false,
      });
      // Re-hydrate unresolved/deferred cards across every restored segment.
      scheduleCardHydration(sessionId, cachedMessages, { deferredIds: cachedDeferredIds });
      // Always silently revalidate an LRU page. The daemon historyRevision is
      // process-local and is not pushed onto already-composed browser rows on
      // every bump (edits/recalls/card frames), so comparing a stale row
      // revision could skip the refresh and keep pre-edit/pre-recall content.
      // The instant cache paint stays; this restores the pre-optimization SWR.
      void revalidate(sessionId);
      return;
    }

    setHistoryState({ sessionId, openGeneration, loading: true, messages: [] });
    void (async () => {
      try {
        const { response, body } = await sessionHistoryRequests.initial(sessionId);
        if (requestGenRef.current !== seq || activeSessionRef.current !== sessionId) return;
        if (response.status === 401 || response.status === 403) {
          const accessError: HistoryState['accessError'] = response.status === 403 || response.headers.get('x-botmux-auth-scope') === 'workbench'
            ? { kind: 'forbidden' }
            : {
                kind: 'sign-in',
                loginUrl: dashboardLoginHref(response.headers.get('x-botmux-login-url') ?? undefined,
                  `#/sessions?history=${encodeURIComponent(sessionId)}`),
              };
          setHistoryState({ sessionId, openGeneration, loading: false, messages: [], accessError });
          return;
        }
        if (!response.ok || body?.ok === false) {
          const errCode = String(body?.error ?? response.status);
          let staleHint: HistoryState['staleHint'];
          if ((errCode === 'not_found_yet' || errCode === 'not_found') && row?.larkAppId) {
            abortUpdateStatusCheck();
            const statusController = new AbortController();
            updateStatusControllerRef.current = statusController;
            try {
              const statusRes = await fetch('/api/update/status', {
                cache: 'no-store',
                signal: statusController.signal,
              });
              if (statusRes.ok && !statusController.signal.aborted
                && requestGenRef.current === seq && activeSessionRef.current === sessionId) {
                const status = await statusRes.json() as {
                  diskVersion?: unknown;
                  runningDaemons?: unknown;
                };
                const runningDaemons = Array.isArray(status?.runningDaemons) ? status.runningDaemons : [];
                const matched = runningDaemons.find(
                  (daemon): daemon is { larkAppId: string; version?: string } => Boolean(daemon)
                    && typeof daemon === 'object'
                    && !Array.isArray(daemon)
                    && (daemon as { larkAppId?: unknown }).larkAppId === row.larkAppId,
                );
                const running = typeof matched?.version === 'string' ? matched.version : undefined;
                const diskVersion = typeof status?.diskVersion === 'string' ? status.diskVersion : undefined;
                if (running && diskVersion && daemonVersionDiffersFromDisk(running, diskVersion)) {
                  staleHint = {
                    running: stripBotmuxVersionPrefix(running),
                    disk: stripBotmuxVersionPrefix(diskVersion),
                  };
                }
              }
            } catch { /* raw not_found only */ }
            finally {
              if (updateStatusControllerRef.current === statusController) {
                updateStatusControllerRef.current = null;
              }
            }
          }
          if (requestGenRef.current !== seq || activeSessionRef.current !== sessionId) return;
          setHistoryState(prev => prev && prev.sessionId === sessionId ? {
            ...prev,
            loading: false,
            error: errCode,
            staleHint,
          } : prev);
          return;
        }
        if (!isHistoryPage(body)) {
          setHistoryState(prev => prev && prev.sessionId === sessionId ? {
            ...prev, loading: false, error: t('sessions.history.invalidPage'),
          } : prev);
          return;
        }
        const pageState: HistoryState = {
          ...historyStateFromPage(sessionId, body),
          openGeneration: activeOpenGenerationRef.current,
          activityAt: activeActivityAtRef.current,
          historyRevision: activeHistoryRevisionRef.current,
        };
        latestCommittedRef.current += 1;
        // The non-SWR initial application path does not run preserveConcurrentHistoryUpdates;
        // sanitize the raw page here so protected card/children/reaction operators
        // can never reach historyState/render directly.
        const safePageMessages = sanitizeProtectedMessages(pageState.messages);
        const safeDeferredIds = sanitizeDeferredCardIds(body.deferredCardIds, safePageMessages);
        const safeDeferredCount = Array.isArray(body.deferredCardIds)
          ? safeDeferredIds.length
          : sanitizeNonNegativeInt(body.deferredCardCount, 0);
        setHistoryState(prev => prev && prev.sessionId === sessionId ? {
          ...pageState,
          deferredCardCount: safeDeferredCount,
          deferredCardIds: safeDeferredIds,
          messages: mergeOptimisticHistoryMessages(safePageMessages, prev.messages),
        } : prev);
        if (body.cacheHit === true) {
          scheduleCardHydration(sessionId, safePageMessages, { deferredIds: safeDeferredIds });
          void revalidate(sessionId);
          return;
        }
        hydrateHistoryReactions(sessionId, safePageMessages, seq);
        scheduleCardHydration(sessionId, safePageMessages, { deferredIds: safeDeferredIds });
      } catch (error) {
        if (requestGenRef.current !== seq || activeSessionRef.current !== sessionId) return;
        setHistoryState(prev => prev && prev.sessionId === sessionId ? {
          ...prev,
          loading: false,
          error: String(error),
        } : prev);
      }
    })();
  }, [abortReactionHydration, abortUpdateStatusCheck, cancelCardHydration, hydrateHistoryReactions, revalidate, scheduleCardHydration]);

  const openHistoryModal = useCallback((row: any): void => {
    if (!sessionSupports(row, 'history')) return;
    if (typeof row?.sessionId !== 'string') return;
    const sessionId = row.sessionId.trim();
    if (!sessionId) return;
    openSession(sessionId, row);
  }, [openSession]);

  const openHistoryById = useCallback((sessionId: string): void => {
    if (typeof sessionId !== 'string') return;
    const trimmed = sessionId.trim();
    if (trimmed) openSession(trimmed);
  }, [openSession]);

  const closeHistoryModal = useCallback((): void => {
    const sessionId = activeSessionRef.current;
    activeSessionRef.current = null;
    activeActivityAtRef.current = undefined;
    activeHistoryRevisionRef.current = undefined;
    requestGenRef.current += 1;
    paginationOperationRef.current += 1;
    loadingMoreInFlightRef.current = false;
    seenPageTokensRef.current.clear();
    loadedOlderRef.current = false;
    cancelCardHydration();
    abortReactionHydration();
    abortUpdateStatusCheck();
    if (sessionId) sessionHistoryRequests.deactivate(sessionId);
    setHistoryState(null);
  }, [abortReactionHydration, abortUpdateStatusCheck, cancelCardHydration]);

  const loadMoreSessionHistory = useCallback((): void => {
    const current = historyStateRef.current;
    if (loadingMoreInFlightRef.current || !current || current.loading || current.loadingMore || !current.hasMore || !current.pageToken) return;
    const { sessionId, pageToken } = current;
    if (activeSessionRef.current !== sessionId) return;
    loadingMoreInFlightRef.current = true;
    const seq = requestGenRef.current;
    const latestCommitted = latestCommittedRef.current;
    const paginationOperation = ++paginationOperationRef.current;
    setHistoryState(prev => prev && prev.sessionId === sessionId
      ? { ...prev, loadingMore: true, loadMoreFailed: false }
      : prev);
    void (async () => {
      try {
        const { response, body } = await sessionHistoryRequests.earlier(sessionId, pageToken);
        if (requestGenRef.current !== seq
          || paginationOperationRef.current !== paginationOperation
          || activeSessionRef.current !== sessionId) {
          return;
        }
        const latestNow = historyStateRef.current;
        if (latestCommittedRef.current !== latestCommitted
          || !latestNow || latestNow.sessionId !== sessionId || latestNow.pageToken !== pageToken) {
          // The latest page moved while this older request was in flight. Its
          // cursor is no longer adjacent to the visible window; never prepend it.
          setHistoryState(currentState => currentState?.sessionId === sessionId
            ? { ...currentState, loadingMore: false, loadMoreFailed: false }
            : currentState);
          return;
        }
        if (!response.ok || body?.ok === false || !isHistoryPage(body, pageToken)) {
          throw new Error('history_page_unavailable');
        }
        // Older-page application also bypasses preserveConcurrentHistoryUpdates;
        // dedupe and sanitize before prepend and before reaction/card hydration.
        const older: HistoryMessageItem[] = dedupeHistoryById(sanitizeProtectedMessages(body.messages));
        const safeOlderDeferredIds = sanitizeDeferredCardIds(body.deferredCardIds, older);
        const rawNextToken = typeof body.pageToken === 'string' && body.pageToken.trim().length > 0
          ? body.pageToken
          : undefined;
        startTransition(() => {
          setHistoryState(currentState => {
            if (!currentState
              || currentState.sessionId !== sessionId
              || activeSessionRef.current !== sessionId
              || requestGenRef.current !== seq
              || paginationOperationRef.current !== paginationOperation
              || currentState.pageToken !== pageToken) {
              return currentState;
            }
            const seen = new Set(currentState.messages.map(message => message.messageId).filter(Boolean));
            const uniqueOlder = older.filter(message => !message.messageId || !seen.has(message.messageId));
            if (uniqueOlder.length > 0) {
              loadedOlderRef.current = true;
            }
            seenPageTokensRef.current.add(pageToken);
            const nextTokenIsCycle = Boolean(
              rawNextToken && (rawNextToken === pageToken || seenPageTokensRef.current.has(rawNextToken)),
            );
            const nextHasMore = Boolean(body.hasMore && rawNextToken && !nextTokenIsCycle);
            const nextPageToken = nextHasMore ? rawNextToken : undefined;
            const messages = [...uniqueOlder, ...currentState.messages];
            const deferredCardIds = sanitizeDeferredCardIds([
              ...(currentState.deferredCardIds ?? []),
              ...safeOlderDeferredIds,
            ], messages);
            return {
              ...currentState,
              loadingMore: false,
              loadMoreFailed: false,
              messages,
              hasMore: nextHasMore,
              pageToken: nextPageToken,
              deferredCardCount: deferredCardIds.length,
              deferredCardIds,
            };
          });
        });
        hydrateHistoryReactions(sessionId, older, seq);
        // Resolve the cold/deferred cards in this older segment by id, replacing
        // any partial Format A card under the CAS guard.
        scheduleCardHydration(sessionId, older, { deferredIds: safeOlderDeferredIds });
      } catch {
        if (requestGenRef.current !== seq
          || paginationOperationRef.current !== paginationOperation
          || activeSessionRef.current !== sessionId) {
          return;
        }
        setHistoryState(currentState => currentState?.sessionId === sessionId
          ? { ...currentState, loadingMore: false, loadMoreFailed: true }
          : currentState);
      } finally {
        if (paginationOperationRef.current === paginationOperation) {
          loadingMoreInFlightRef.current = false;
        }
      }
    })();
  }, [hydrateHistoryReactions, scheduleCardHydration]);

  const appendHistoryOptimisticMessage = useCallback((sessionId: string, message: UserBridgeOptimisticMessage): void => {
    setHistoryState(prev => {
      if (!prev || prev.sessionId !== sessionId) return prev;
      return {
        ...prev,
        loading: false,
        error: undefined,
        messages: appendOptimisticHistoryMessage(prev.messages, message),
      };
    });
  }, []);

  const updateHistoryReactions = useCallback((
    sessionId: string,
    messageId: string,
    reactions: HistoryReaction[],
  ): void => {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    if (typeof messageId !== 'string' || messageId.length === 0) return;
    const sanitized = sanitizeReactions(reactions);
    if (!sanitized) return;
    startTransition(() => {
      setHistoryState(prev => {
        if (!prev || prev.sessionId !== sessionId) return prev;
        let changed = false;
        const nextMessages = prev.messages.map(message => {
          if (message.messageId !== messageId) return message;
          if (message.protectedRedacted === true || message.deleted === true) return message;
          changed = true;
          return { ...message, reactions: sanitized };
        });
        return changed ? { ...prev, messages: nextMessages } : prev;
      });
    });
  }, []);

  const preloadHistory = useCallback((row: any, options: { cache?: 'only' | 'prefer' } = {}): void => {
    if (!sessionSupports(row, 'history')) return;
    if (typeof row?.sessionId !== 'string') return;
    const sessionId = row.sessionId.trim();
    if (!sessionId) return;
    const activityAt = historyActivityAt(row);
    const historyRevision = historyRevisionAt(row);
    sessionHistoryRequests.preload(sessionId, {
      ...options,
      ...(activityAt !== undefined ? { activityAt } : {}),
      ...(historyRevision !== undefined ? { historyRevision } : {}),
    });
  }, []);

  const refreshHistoryModal = useCallback(async (sessionId: string): Promise<void> => {
    await revalidate(sessionId);
  }, [revalidate]);

  useEffect(() => {
    // Denied states carry an accessError that stateForCache drops, so caching the
    // raw state would make a close→reopen hit an empty cached page and lose the
    // sign-in/forbidden guidance. Keep them out of the LRU.
    if (!historyState || historyState.loading || historyState.error || historyState.accessError) return;
    sessionHistoryLruCache.put(historyState.sessionId, historyState, loadedOlderRef.current);
  }, [historyState]);

  useEffect(() => () => {
    requestGenRef.current += 1;
    paginationOperationRef.current += 1;
    loadingMoreInFlightRef.current = false;
    seenPageTokensRef.current.clear();
    cancelCardHydration();
    abortReactionHydration();
    abortUpdateStatusCheck();
    const sessionId = activeSessionRef.current;
    activeSessionRef.current = null;
    if (sessionId) sessionHistoryRequests.deactivate(sessionId);
  }, [abortReactionHydration, abortUpdateStatusCheck, cancelCardHydration]);

  return {
    historyState,
    openHistoryModal,
    openHistoryById,
    closeHistoryModal,
    loadMoreSessionHistory,
    appendHistoryOptimisticMessage,
    updateHistoryReactions,
    refreshHistoryModal,
    preloadHistory,
  };
}
