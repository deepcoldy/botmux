import {
  startTransition,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { daemonVersionDiffersFromDisk, stripBotmuxVersionPrefix } from '../../../utils/daemon-version-display.js';
import { sessionSupports } from '../providers/registry.js';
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
import { cardHydrationKey, mergeHydratedCards, type CardHydrationTarget } from './card-hydration.js';
import type { HistoryMessageItem, HistoryReaction, HistoryState } from './types.js';

const REACTIONS_PER_VISIBLE_BATCH = 12;
const DEFERRED_CARD_HYDRATION_DELAY_MS = 250;

/**
 * Shared by the sessions modal and Super-Agent conversation pane. A monotonic
 * generation guards every read/hydration path; cached entries are shown first
 * and revalidated without replacing the visible list with a loading spinner.
 */
export function useSessionHistoryState() {
  const [historyState, setHistoryState] = useState<HistoryState | null>(null);
  const historyStateRef = useRef<HistoryState | null>(null);
  historyStateRef.current = historyState;
  const requestGenRef = useRef(0);
  const activeSessionRef = useRef<string | null>(null);
  const latestCommittedRef = useRef(0);
  const paginationOperationRef = useRef(0);
  const loadedOlderRef = useRef(false);
  const reactionControllersRef = useRef(new Set<AbortController>());
  // One bounded full-card pass per loaded segment (latest or a specific older
  // page token). Keyed timers let a refresh/pagination of another segment not
  // cancel a still-needed pass; session switch/close clears them all.
  const cardTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const cardInflightRef = useRef(new Set<string>());
  // Background all-card passes are serialized so rapid scrolling through many
  // card-heavy segments cannot stack a burst of Feishu card-detail requests.
  const cardQueueRef = useRef<Promise<void>>(Promise.resolve());

  const cancelAllCardHydration = useCallback(() => {
    for (const timer of cardTimersRef.current.values()) clearTimeout(timer);
    cardTimersRef.current.clear();
  }, []);

  const cancelCardHydration = useCallback((sessionId: string, target: CardHydrationTarget): void => {
    const key = cardHydrationKey(sessionId, target);
    const timer = cardTimersRef.current.get(key);
    if (timer) {
      clearTimeout(timer);
      cardTimersRef.current.delete(key);
    }
  }, []);

  const patchHydratedCards = useCallback((sessionId: string, hydrated: readonly HistoryMessageItem[]): void => {
    startTransition(() => {
      setHistoryState(prev => {
        if (!prev || prev.sessionId !== sessionId) return prev;
        const messages = mergeHydratedCards(prev.messages, hydrated);
        return messages === prev.messages ? prev : { ...prev, messages };
      });
    });
  }, []);

  const runCardHydration = useCallback((
    sessionId: string,
    target: CardHydrationTarget,
    key: string,
  ): Promise<void> => {
    cardInflightRef.current.add(key);
    const job = cardQueueRef.current.then(async () => {
      try {
        const { response, body } = target.kind === 'latest'
          ? await sessionHistoryRequests.refresh(sessionId, { hydrateCards: true })
          : await sessionHistoryRequests.earlier(sessionId, target.pageToken, { hydrateCards: true });
        // A newer session/close supersedes this pass; never patch the wrong list.
        if (activeSessionRef.current !== sessionId) return;
        if (!response.ok || body?.ok === false || !Array.isArray(body.messages)) return;
        patchHydratedCards(sessionId, body.messages as HistoryMessageItem[]);
        // One background pass per segment: a residual deferral (2.5s budget) is
        // left for the next open or explicit refresh rather than retrying in a loop.
      } catch {
        // Abort/session-switch or best-effort card hydration: first paint already
        // rendered the degraded cards and live history remains authoritative.
      } finally {
        cardInflightRef.current.delete(key);
      }
    });
    cardQueueRef.current = job.catch(() => { /* keep the chain alive */ });
    return job;
  }, [patchHydratedCards]);

  const scheduleCardHydration = useCallback((sessionId: string, target: CardHydrationTarget): void => {
    const key = cardHydrationKey(sessionId, target);
    if (cardInflightRef.current.has(key) || cardTimersRef.current.has(key)) return;
    const timer = setTimeout(() => {
      cardTimersRef.current.delete(key);
      void runCardHydration(sessionId, target, key);
    }, DEFERRED_CARD_HYDRATION_DELAY_MS);
    (timer as { unref?: () => void }).unref?.();
    cardTimersRef.current.set(key, timer);
  }, [runCardHydration]);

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
      .filter(message => !message.deleted && message.reactions === undefined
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
                message.messageId && Array.isArray(byId[message.messageId])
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

  const revalidate = useCallback(async (
    sessionId: string,
    options: { hydrateCards?: boolean } = {},
  ): Promise<void> => {
    const seq = ++requestGenRef.current;
    paginationOperationRef.current += 1;
    // A refresh is a newer latest-page fetch: drop the stale pending latest-card
    // timer; the response re-arms the bounded all-card pass if cards still defer.
    cancelCardHydration(sessionId, { kind: 'latest' });
    // A refresh supersedes an earlier-page response. Clear its visible busy bit
    // immediately; the stale response will fail the generation check below.
    setHistoryState(prev => (
      prev && prev.sessionId === sessionId && prev.loadingMore
        ? { ...prev, loadingMore: false }
        : prev
    ));
    try {
      const { response, body } = await sessionHistoryRequests.refresh(sessionId, options);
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
      startTransition(() => {
        setHistoryState(prev => {
          if (!prev || prev.sessionId !== sessionId || requestGenRef.current !== seq) return prev;
          const latestIds = new Set(latest.map(message => message.messageId).filter(Boolean));
          const earliestLatestTime = latest[0]?.createTime;
          const seenOlderIds = new Set<string>();
          const preservedOlder = loadedOlderRef.current && typeof earliestLatestTime === 'number'
            ? prev.messages.filter(message => {
              if ((message as { _optimistic?: boolean })._optimistic) return false;
              if (typeof message.createTime !== 'number' || message.createTime > earliestLatestTime) return false;
              if (message.messageId) {
                if (latestIds.has(message.messageId) || seenOlderIds.has(message.messageId)) return false;
                seenOlderIds.add(message.messageId);
              }
              return true;
            })
            : [];
          const mergedLatest = mergeOptimisticHistoryMessages(latest, prev.messages);
          return {
            ...prev,
            loading: false,
            loadingMore: false,
            loadMoreFailed: false,
            error: undefined,
            staleHint: undefined,
            ownerOpenId: body.ownerOpenId ?? prev.ownerOpenId,
            scope: body.scope === 'chat' ? 'chat' : body.scope === 'thread' ? 'thread' : prev.scope,
            deferredCardCount: typeof body.deferredCardCount === 'number' ? body.deferredCardCount : 0,
            messages: preservedOlder.length > 0 ? [...preservedOlder, ...mergedLatest] : mergedLatest,
            ...(loadedOlderRef.current
              ? {}
              : {
                  hasMore: Boolean(body.hasMore && body.pageToken),
                  pageToken: typeof body.pageToken === 'string' ? body.pageToken : undefined,
                }),
          };
        });
      });
      hydrateHistoryReactions(sessionId, latest, seq);
      // A plain refresh only resolves the newest few cards. If it still defers
      // cold cards, arm the one bounded all-card pass instead of letting the
      // earlier 250ms timer have been the only chance (it may have been superseded).
      if (!options.hydrateCards && Number(body.deferredCardCount ?? 0) > 0) {
        scheduleCardHydration(sessionId, { kind: 'latest' });
      }
    } catch (error) {
      if (requestGenRef.current !== seq) return;
      setHistoryState(prev => prev && prev.sessionId === sessionId && prev.loading
        ? { ...prev, loading: false, error: String(error) }
        : prev);
    }
  }, [cancelCardHydration, hydrateHistoryReactions, scheduleCardHydration]);

  const openSession = useCallback((sessionId: string, row?: any): void => {
    const seq = ++requestGenRef.current;
    cancelAllCardHydration();
    abortReactionHydration();
    activeSessionRef.current = sessionId;
    loadedOlderRef.current = false;
    sessionHistoryRequests.activate(sessionId);

    const cached = sessionHistoryLruCache.get(sessionId);
    if (cached) {
      loadedOlderRef.current = cached.loadedOlder;
      setHistoryState({ ...cached.state, loading: false, loadingMore: false });
      void revalidate(sessionId, { hydrateCards: (cached.state.deferredCardCount ?? 0) > 0 });
      return;
    }

    setHistoryState({ sessionId, loading: true, messages: [] });
    void (async () => {
      try {
        const { response, body } = await sessionHistoryRequests.initial(sessionId);
        if (requestGenRef.current !== seq) return;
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
        const pageState = historyStateFromPage(sessionId, body);
        latestCommittedRef.current += 1;
        setHistoryState(prev => prev && prev.sessionId === sessionId ? {
          ...pageState,
          deferredCardCount: typeof body.deferredCardCount === 'number' ? body.deferredCardCount : 0,
          messages: mergeOptimisticHistoryMessages(pageState.messages, prev.messages),
        } : prev);
        if (body.cacheHit === true) {
          void revalidate(sessionId, { hydrateCards: Number(body.deferredCardCount ?? 0) > 0 });
          return;
        }
        hydrateHistoryReactions(sessionId, pageState.messages, seq);
        if (Number(body.deferredCardCount ?? 0) > 0) {
          scheduleCardHydration(sessionId, { kind: 'latest' });
        }
      } catch (error) {
        if (requestGenRef.current !== seq) return;
        setHistoryState(prev => prev && prev.sessionId === sessionId ? {
          ...prev,
          loading: false,
          error: String(error),
        } : prev);
      }
    })();
  }, [abortReactionHydration, cancelAllCardHydration, hydrateHistoryReactions, revalidate, scheduleCardHydration]);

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
    requestGenRef.current += 1;
    loadedOlderRef.current = false;
    cancelAllCardHydration();
    abortReactionHydration();
    if (sessionId) sessionHistoryRequests.deactivate(sessionId);
    setHistoryState(null);
  }, [abortReactionHydration, cancelAllCardHydration]);

  const loadMoreSessionHistory = useCallback((): void => {
    const current = historyStateRef.current;
    if (!current || current.loading || current.loadingMore || !current.hasMore || !current.pageToken) return;
    const { sessionId, pageToken } = current;
    const seq = requestGenRef.current;
    const latestCommitted = latestCommittedRef.current;
    const paginationOperation = ++paginationOperationRef.current;
    // Do not cancel a pending latest-card pass: the patch-based pass does not
    // bump the generation and cannot disturb this prepend. Each segment owns
    // its own card-hydration key.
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
        const older: HistoryMessageItem[] = body.messages;
        loadedOlderRef.current = true;
        startTransition(() => {
          setHistoryState(currentState => {
            if (!currentState || currentState.sessionId !== sessionId || requestGenRef.current !== seq) return currentState;
            const seen = new Set(currentState.messages.map(message => message.messageId).filter(Boolean));
            const uniqueOlder = older.filter(message => !message.messageId || !seen.has(message.messageId));
            return {
              ...currentState,
              loadingMore: false,
              loadMoreFailed: false,
              messages: [...uniqueOlder, ...currentState.messages],
              hasMore: Boolean(body.hasMore && body.pageToken),
              pageToken: typeof body.pageToken === 'string' ? body.pageToken : undefined,
              deferredCardCount: typeof body.deferredCardCount === 'number'
                ? body.deferredCardCount
                : currentState.deferredCardCount,
            };
          });
        });
        hydrateHistoryReactions(sessionId, older, seq);
        // Older segments also only resolve the newest few cards on the blocking
        // page. Re-fetch this same token with cardResolve=all and patch cards by
        // id so the rest of the segment is not stuck on fallback forever.
        if (Number(body.deferredCardCount ?? 0) > 0) {
          scheduleCardHydration(sessionId, { kind: 'earlier', pageToken });
        }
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

  const preloadHistory = useCallback((row: any): void => {
    if (sessionSupports(row, 'history')) sessionHistoryRequests.preload(String(row.sessionId));
  }, []);

  const refreshHistoryModal = useCallback(async (sessionId: string): Promise<void> => {
    await revalidate(sessionId);
  }, [revalidate]);

  useEffect(() => {
    if (!historyState || historyState.loading || historyState.error) return;
    sessionHistoryLruCache.put(historyState.sessionId, historyState, loadedOlderRef.current);
  }, [historyState]);

  useEffect(() => () => {
    requestGenRef.current += 1;
    cancelAllCardHydration();
    abortReactionHydration();
    const sessionId = activeSessionRef.current;
    activeSessionRef.current = null;
    if (sessionId) sessionHistoryRequests.deactivate(sessionId);
  }, [abortReactionHydration, cancelAllCardHydration]);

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
