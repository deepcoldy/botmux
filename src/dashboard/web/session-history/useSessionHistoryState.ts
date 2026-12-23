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
import type { HistoryMessageItem, HistoryReaction, HistoryState } from './types.js';

const REACTIONS_PER_VISIBLE_BATCH = 12;
const CARD_HYDRATION_DEBOUNCE_MS = 250;
const CARD_HYDRATION_MAX_IDS = 80;
const CARD_HYDRATION_MAX_ATTEMPTS = 3;
const CARD_ID_RE = /^om_[A-Za-z0-9_-]{1,128}$/;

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

/**
 * A redacted projection must never keep any pre-redaction structure: an old
 * card, nested paragraph image/file parts, quote/merge-forward references or
 * file/image keys, merge-forward children and reaction operators. Collapse to a
 * single text part carrying the server-provided mask/approved title. This is
 * the browser-side fail-closed boundary for a protected row.
 */
export function sanitizeProtectedMessage(message: HistoryMessageItem): HistoryMessageItem {
  if (message.protectedRedacted !== true) return message;
  const mask = typeof message.content === 'string' && message.content.length > 0 ? message.content : '';
  return {
    ...message,
    content: mask,
    card: undefined,
    // Merge-forward children and reactions carry their own content/operator
    // identity and must not survive the collapse.
    children: undefined,
    reactions: [],
    parentId: undefined,
    rootId: undefined,
    threadId: undefined,
    mentions: [],
    parts: mask ? [{ type: 'text', text: mask }] : [],
  };
}

/** Defensive whole-page sanitize for raw/initial or restored rows. */
export function sanitizeProtectedMessages(messages: readonly HistoryMessageItem[]): HistoryMessageItem[] {
  return messages.map(sanitizeProtectedMessage);
}

/**
 * An unflagged remote projection may clear a temporary fence mask only when it
 * is not an older page emitted before the fence. Missing versions impose no
 * ordering constraint. Mirrors the daemon cache fence-clear authority.
 */
function fenceClearIsVersionAuthoritative(current: HistoryMessageItem, remote: HistoryMessageItem): boolean {
  const currentVersion = typeof current.updateTime === 'number' ? current.updateTime : undefined;
  const remoteVersion = typeof remote.updateTime === 'number' ? remote.updateTime : undefined;
  if (currentVersion === undefined || remoteVersion === undefined) return true;
  return remoteVersion >= currentVersion;
}

export function preserveConcurrentHistoryUpdates(
  latest: readonly HistoryMessageItem[],
  previous: readonly HistoryMessageItem[],
): HistoryMessageItem[] {
  const previousById = new Map(previous.map(message => [message.messageId, message]));
  // Every entry here is confirmed by the fresh remote page, so the liveTail
  // marker must not survive (a later window could otherwise resurrect it).
  const reconciled = latest.map(remote => {
    const current = remote.messageId ? previousById.get(remote.messageId) : undefined;
    let merged: HistoryMessageItem;
    if (!current) {
      merged = remote;
    } else if (current.protectionFence === true && current.protectedRedacted !== true
      && remote.protectedRedacted !== true && remote.protectionFence !== true
      && fenceClearIsVersionAuthoritative(current, remote)) {
      // The stored row is only a temporary chat-wide pending-fence placeholder
      // and the fresh authoritative page is unflagged (fence cleared): restore
      // the real projection instead of freezing the mask. An older page emitted
      // before the fence must not clear an active/newer fence mask.
      merged = remote;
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
        updateTime: remote.updateTime ?? current.updateTime,
        createTime: remote.createTime ?? current.createTime,
        senderName: remote.senderName ?? current.senderName,
        deleted: current.deleted || remote.deleted,
      });
    } else {
      const currentVersion = typeof current.updateTime === 'number' ? current.updateTime : undefined;
      const remoteVersion = typeof remote.updateTime === 'number' ? remote.updateTime : undefined;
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
  const remoteTimes = latest
    .map(message => message.createTime)
    .filter((time): time is number => typeof time === 'number' && Number.isFinite(time));
  const minRemoteTime = remoteTimes.length > 0 ? Math.min(...remoteTimes) : undefined;
  // Retain exactly the live write-through tails the in-flight remote page omitted.
  // Identity/marker based, not createTime: a delayed live event can carry an
  // older timestamp than the remote page's newest item (but not below its floor).
  // Older pagination pages are not tagged liveTail, so they are not re-added here.
  const concurrentTail = previous
    .filter(message => (
      !(message as HistoryMessageItem & { _optimistic?: boolean })._optimistic
      && message.liveTail === true
      && message.messageId && !latestIds.has(message.messageId)
      && (minRemoteTime === undefined
        || typeof message.createTime !== 'number'
        || message.createTime >= minRemoteTime)
    ))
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
  const loadedOlderRef = useRef(false);
  const reactionControllersRef = useRef(new Set<AbortController>());
  // Id-based card hydration, symmetric to reactions: the first paint resolves
  // only the newest few cards; every other unresolved interactive card is
  // fetched in one batched `/history/cards` call. Because hydration is keyed by
  // message id, it works for any loaded segment and survives a cache restore.
  const cardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cardPendingIdsRef = useRef<Set<string>>(new Set());
  const cardInflightIdsRef = useRef<Set<string>>(new Set());
  const cardAttemptsRef = useRef<Map<string, number>>(new Map());
  // Per-id nonce for replace intent. An old batch may clear only the generation
  // it captured, never a newer refresh's re-armed replacement intent.
  const cardReplaceVersionsRef = useRef(new Map<string, number>());
  const cardReplaceVersionCounterRef = useRef(0);
  const cardControllersRef = useRef<Set<AbortController>>(new Set());

  const clearCardHydrationTimer = useCallback(() => {
    if (cardTimerRef.current) clearTimeout(cardTimerRef.current);
    cardTimerRef.current = null;
  }, []);

  const cancelCardHydration = useCallback(() => {
    clearCardHydrationTimer();
    cardPendingIdsRef.current.clear();
    cardReplaceVersionsRef.current.clear();
    for (const controller of cardControllersRef.current) controller.abort();
    cardControllersRef.current.clear();
  }, [clearCardHydrationTimer]);

  const patchHydratedCards = useCallback((
    sessionId: string,
    hydrated: Record<string, { card?: HistoryMessageItem['card']; content?: string }>,
    baseVersionById?: ReadonlyMap<string, CardBaseVersion>,
    replaceIds?: ReadonlySet<string>,
  ): void => {
    startTransition(() => {
      setHistoryState(prev => {
        if (!prev || prev.sessionId !== sessionId) return prev;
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

  const flushCardHydration = useCallback(async (sessionId: string): Promise<void> => {
    cardTimerRef.current = null;
    const ids = [...cardPendingIdsRef.current]
      .filter(id => !cardInflightIdsRef.current.has(id))
      .slice(0, CARD_HYDRATION_MAX_IDS);
    cardPendingIdsRef.current = new Set([...cardPendingIdsRef.current].filter(id => !ids.includes(id)));
    if (ids.length === 0) return;

    ids.forEach(id => cardInflightIdsRef.current.add(id));
    // Snapshot content/updateTime and the immutable card reference. A refresh
    // that changes any of them invalidates this batch's patch (compare-and-swap).
    const currentMessages = historyStateRef.current?.messages ?? [];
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
    try {
      const res = await fetch(
        `/api/sessions/${encodeURIComponent(sessionId)}/history/cards?messageIds=${encodeURIComponent(ids.join(','))}`,
        { cache: 'no-store', signal: controller.signal },
      );
      if (!res.ok) throw new Error(`cards_${res.status}`);
      const body = await res.json().catch(() => ({}));
      if (controller.signal.aborted || activeSessionRef.current !== sessionId) return;
      const cardsByMessageId = body?.cardsByMessageId as Record<string, { card?: HistoryMessageItem['card']; content?: string }> | undefined;
      if (cardsByMessageId && typeof cardsByMessageId === 'object') {
        patchHydratedCards(sessionId, cardsByMessageId, baseVersionById, replaceIds);
      }
      // HTTP 200: the server made its bounded best effort. Clear only the replace
      // generations captured by this batch; newer re-arms have a different nonce.
      for (const id of ids) {
        cardAttemptsRef.current.delete(id);
        if (cardReplaceVersionsRef.current.get(id) === replaceVersions.get(id)) {
          cardReplaceVersionsRef.current.delete(id);
        }
      }
    } catch (error) {
      if (controller.signal.aborted || activeSessionRef.current !== sessionId) return;
      // Network/5xx: preserve intent and retry, capped per id.
      const retryable = ids.filter((id) => {
        const attempts = (cardAttemptsRef.current.get(id) ?? 0) + 1;
        cardAttemptsRef.current.set(id, attempts);
        return attempts <= CARD_HYDRATION_MAX_ATTEMPTS;
      });
      if (retryable.length > 0) {
        retryable.forEach(id => cardPendingIdsRef.current.add(id));
        if (!cardTimerRef.current) {
          cardTimerRef.current = setTimeout(() => void flushCardHydration(sessionId), CARD_HYDRATION_DEBOUNCE_MS);
        }
      }
    } finally {
      ids.forEach(id => cardInflightIdsRef.current.delete(id));
      cardControllersRef.current.delete(controller);
      // New ids (including ones that overlapped this batch) may be pending.
      if (cardPendingIdsRef.current.size > 0 && activeSessionRef.current === sessionId && !cardTimerRef.current) {
        cardTimerRef.current = setTimeout(() => void flushCardHydration(sessionId), CARD_HYDRATION_DEBOUNCE_MS);
      }
    }
  }, [patchHydratedCards]);

  const scheduleCardHydration = useCallback((
    sessionId: string,
    messages: readonly HistoryMessageItem[],
    options: { deferredIds?: readonly string[] } = {},
  ): void => {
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
      cardTimerRef.current = setTimeout(() => void flushCardHydration(sessionId), CARD_HYDRATION_DEBOUNCE_MS);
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
    // Every page is read oldest→newest and prepended above the junction with
    // the already-visible list. The newest end of a fetched segment is the
    // first part reached while scrolling up from that junction, so it is the
    // batch worth hydrating first.
    const visible = messages.slice(-REACTIONS_PER_VISIBLE_BATCH);
    const ids = [...new Set(visible
      .filter(message => !message.deleted && message.protectedRedacted !== true
        && message.reactions === undefined
        && typeof message.messageId === 'string' && message.messageId.startsWith('om_'))
      .map(message => message.messageId!))];
    if (ids.length === 0) return;
    const controller = new AbortController();
    reactionControllersRef.current.add(controller);
    void (async () => {
      try {
        const res = await fetch(
          `/api/sessions/${encodeURIComponent(sessionId)}/history/reactions?messageIds=${encodeURIComponent(ids.join(','))}`,
          { cache: 'no-store', signal: controller.signal },
        );
        if (!res.ok || requestGenRef.current !== seq) return;
        const body = await res.json().catch(() => ({}));
        if (requestGenRef.current !== seq) return;
        const byId = body?.reactionsByMessageId as Record<string, HistoryReaction[]> | undefined;
        if (!byId || typeof byId !== 'object') return;
        startTransition(() => {
          setHistoryState(prev => {
            if (!prev || prev.sessionId !== sessionId || requestGenRef.current !== seq) return prev;
            return {
              ...prev,
              messages: prev.messages.map(message => (
                // Never attach hydrated reactions to a protected row (an in-flight
                // reaction batch may predate the redaction marker).
                message.messageId && message.protectedRedacted !== true
                  && Array.isArray(byId[message.messageId])
                  ? { ...message, reactions: byId[message.messageId] }
                  : message
              )),
            };
          });
        });
      } catch { /* graceful degradation, including intentional abort */ }
      finally {
        reactionControllersRef.current.delete(controller);
      }
    })();
  }, []);

  const revalidate = useCallback(async (sessionId: string): Promise<void> => {
    const seq = ++requestGenRef.current;
    paginationOperationRef.current += 1;
    // A refresh supersedes an earlier-page response. Clear its visible busy bit
    // immediately; the stale response will fail the generation check below.
    setHistoryState(prev => (
      prev && prev.sessionId === sessionId && prev.loadingMore
        ? { ...prev, loadingMore: false }
        : prev
    ));
    try {
      const { response, body } = await sessionHistoryRequests.refresh(sessionId);
      if (requestGenRef.current !== seq) return;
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
      const hydrationMessages = preserveConcurrentHistoryUpdates(
        latest,
        historyStateRef.current?.messages ?? [],
      );
      startTransition(() => {
        setHistoryState(prev => {
          if (!prev || prev.sessionId !== sessionId || requestGenRef.current !== seq) return prev;
          const latestIds = new Set(latest.map(message => message.messageId).filter(Boolean));
          const earliestLatestTime = latest[0]?.createTime;
          const seenOlderIds = new Set<string>();
          const preservedOlder = loadedOlderRef.current && typeof earliestLatestTime === 'number'
            ? prev.messages.filter(message => {
              if ((message as { _optimistic?: boolean })._optimistic) return false;
              // liveTail messages are owned by preserveConcurrentHistoryUpdates;
              // keeping them here too would duplicate the same id at the boundary.
              if (message.liveTail === true) return false;
              if (typeof message.createTime !== 'number' || message.createTime > earliestLatestTime) return false;
              if (message.messageId) {
                if (latestIds.has(message.messageId) || seenOlderIds.has(message.messageId)) return false;
                seenOlderIds.add(message.messageId);
              }
              return true;
            })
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
          const visibleIds = new Set(messages.map(message => message.messageId).filter(Boolean));
          const deferredCardIds = Array.from(new Set([
            ...(prev.deferredCardIds ?? []).filter(id => preservedOlderIds.has(id)),
            ...(Array.isArray(body.deferredCardIds) ? body.deferredCardIds : [])
              .filter((id: unknown): id is string => typeof id === 'string' && visibleIds.has(id)),
          ]));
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
                  hasMore: Boolean(body.hasMore && body.pageToken),
                  pageToken: typeof body.pageToken === 'string' ? body.pageToken : undefined,
                }),
          };
        });
      });
      hydrateHistoryReactions(sessionId, hydrationMessages, seq);
      // The bounded list response resolved only the newest few cards; fetch the
      // remaining unresolved/deferred card ids in one background batch. IDs are
      // filtered against the reconciled messages (protected/deleted excluded).
      scheduleCardHydration(sessionId, hydrationMessages, { deferredIds: body.deferredCardIds });
    } catch (error) {
      if (requestGenRef.current !== seq) return;
      setHistoryState(prev => prev && prev.sessionId === sessionId && prev.loading
        ? { ...prev, loading: false, error: String(error) }
        : prev);
    }
  }, [hydrateHistoryReactions, scheduleCardHydration]);

  const openSession = useCallback((sessionId: string, row?: any): void => {
    const seq = ++requestGenRef.current;
    const openGeneration = ++openGenerationCounterRef.current;
    activeOpenGenerationRef.current = openGeneration;
    cancelCardHydration();
    cardAttemptsRef.current.clear();
    abortReactionHydration();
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
      setHistoryState({ ...cached.state, messages: cachedMessages, openGeneration, loading: false, loadingMore: false });
      // Re-hydrate unresolved/deferred cards across every restored segment.
      scheduleCardHydration(sessionId, cachedMessages, { deferredIds: cached.state.deferredCardIds });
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
        if (requestGenRef.current !== seq) return;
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
            try {
              const status = await fetch('/api/update/status', { cache: 'no-store' }).then(res => res.json()) as {
                diskVersion?: string;
                runningDaemons?: Array<{ larkAppId: string; version?: string }>;
              };
              const running = status.runningDaemons?.find(daemon => daemon.larkAppId === row.larkAppId)?.version;
              if (daemonVersionDiffersFromDisk(running, status.diskVersion)) {
                staleHint = {
                  running: stripBotmuxVersionPrefix(running!),
                  disk: stripBotmuxVersionPrefix(status.diskVersion!),
                };
              }
            } catch { /* raw not_found only */ }
          }
          if (requestGenRef.current !== seq) return;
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
        const deferredIds: string[] = Array.isArray(body.deferredCardIds) ? body.deferredCardIds : [];
        // The non-SWR initial application path does not run preserveConcurrentHistoryUpdates;
        // sanitize the raw page here so protected card/children/reaction operators
        // can never reach historyState/render directly.
        const safePageMessages = sanitizeProtectedMessages(pageState.messages);
        setHistoryState(prev => prev && prev.sessionId === sessionId ? {
          ...pageState,
          deferredCardCount: typeof body.deferredCardCount === 'number' ? body.deferredCardCount : 0,
          deferredCardIds: Array.from(new Set(deferredIds)),
          messages: mergeOptimisticHistoryMessages(safePageMessages, prev.messages),
        } : prev);
        if (body.cacheHit === true) {
          scheduleCardHydration(sessionId, safePageMessages, { deferredIds });
          void revalidate(sessionId);
          return;
        }
        hydrateHistoryReactions(sessionId, safePageMessages, seq);
        scheduleCardHydration(sessionId, safePageMessages, { deferredIds });
      } catch (error) {
        if (requestGenRef.current !== seq) return;
        setHistoryState(prev => prev && prev.sessionId === sessionId ? {
          ...prev,
          loading: false,
          error: String(error),
        } : prev);
      }
    })();
  }, [abortReactionHydration, cancelCardHydration, hydrateHistoryReactions, revalidate, scheduleCardHydration]);

  const openHistoryModal = useCallback((row: any): void => {
    if (!sessionSupports(row, 'history')) return;
    openSession(String(row.sessionId), row);
  }, [openSession]);

  const openHistoryById = useCallback((sessionId: string): void => {
    if (sessionId) openSession(sessionId);
  }, [openSession]);

  const closeHistoryModal = useCallback((): void => {
    const sessionId = activeSessionRef.current;
    activeSessionRef.current = null;
    activeActivityAtRef.current = undefined;
    activeHistoryRevisionRef.current = undefined;
    requestGenRef.current += 1;
    loadedOlderRef.current = false;
    cancelCardHydration();
    abortReactionHydration();
    if (sessionId) sessionHistoryRequests.deactivate(sessionId);
    setHistoryState(null);
  }, [abortReactionHydration, cancelCardHydration]);

  const loadMoreSessionHistory = useCallback((): void => {
    const current = historyStateRef.current;
    if (!current || current.loading || current.loadingMore || !current.hasMore || !current.pageToken) return;
    const { sessionId, pageToken } = current;
    const seq = requestGenRef.current;
    const latestCommitted = latestCommittedRef.current;
    const paginationOperation = ++paginationOperationRef.current;
    setHistoryState(prev => prev && prev.sessionId === sessionId
      ? { ...prev, loadingMore: true, loadMoreFailed: false }
      : prev);
    void (async () => {
      try {
        const { response, body } = await sessionHistoryRequests.earlier(sessionId, pageToken);
        if (requestGenRef.current !== seq || paginationOperationRef.current !== paginationOperation) return;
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
        // sanitize before prepend and before reaction/card hydration.
        const older: HistoryMessageItem[] = sanitizeProtectedMessages(body.messages);
        const deferredIds: string[] = Array.isArray(body.deferredCardIds) ? body.deferredCardIds : [];
        loadedOlderRef.current = true;
        startTransition(() => {
          setHistoryState(currentState => {
            if (!currentState || currentState.sessionId !== sessionId || requestGenRef.current !== seq) return currentState;
            const seen = new Set(currentState.messages.map(message => message.messageId).filter(Boolean));
            const uniqueOlder = older.filter(message => !message.messageId || !seen.has(message.messageId));
            const messages = [...uniqueOlder, ...currentState.messages];
            const visibleIds = new Set(messages.map(message => message.messageId).filter(Boolean));
            const deferredCardIds = Array.from(new Set([
              ...(currentState.deferredCardIds ?? []),
              ...deferredIds,
            ])).filter(id => visibleIds.has(id));
            return {
              ...currentState,
              loadingMore: false,
              loadMoreFailed: false,
              messages,
              hasMore: Boolean(body.hasMore && body.pageToken),
              pageToken: typeof body.pageToken === 'string' ? body.pageToken : undefined,
              deferredCardCount: deferredCardIds.length,
              deferredCardIds,
            };
          });
        });
        hydrateHistoryReactions(sessionId, older, seq);
        // Resolve the cold/deferred cards in this older segment by id, replacing
        // any partial Format A card under the CAS guard.
        scheduleCardHydration(sessionId, older, { deferredIds });
      } catch {
        if (requestGenRef.current !== seq) return;
        setHistoryState(currentState => currentState?.sessionId === sessionId
          ? { ...currentState, loadingMore: false, loadMoreFailed: true }
          : currentState);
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
    startTransition(() => {
      setHistoryState(prev => {
        if (!prev || prev.sessionId !== sessionId) return prev;
        return {
          ...prev,
          messages: prev.messages.map(message => message.messageId === messageId
            ? { ...message, reactions }
            : message),
        };
      });
    });
  }, []);

  const preloadHistory = useCallback((row: any, options: { cache?: 'only' | 'prefer' } = {}): void => {
    if (!sessionSupports(row, 'history')) return;
    const activityAt = historyActivityAt(row);
    const historyRevision = historyRevisionAt(row);
    sessionHistoryRequests.preload(String(row.sessionId), {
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
    cancelCardHydration();
    abortReactionHydration();
    const sessionId = activeSessionRef.current;
    activeSessionRef.current = null;
    if (sessionId) sessionHistoryRequests.deactivate(sessionId);
  }, [abortReactionHydration, cancelCardHydration]);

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
