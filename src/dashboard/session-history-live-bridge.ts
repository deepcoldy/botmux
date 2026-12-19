/**
 * Dependency-free seam between Lark transport events and the Dashboard's warm
 * history cache. The daemon installs the observer; standalone client users and
 * tests without a daemon retain the historical no-op behavior.
 */
export type SessionHistoryLiveObservation =
  | {
      kind: 'message';
      source: 'inbound' | 'outbound';
      larkAppId: string;
      message: any;
      sessionId?: string;
      chatId?: string;
      rootMessageId?: string;
    }
  | {
      kind: 'card';
      larkAppId?: string;
      chatId?: string;
      messageId: string;
      card: Record<string, unknown>;
    }
  | {
      // A CardKit mutation diverged from the cached snapshot and invalidated it;
      // the daemon must drop its stale full card and defer re-hydration.
      kind: 'card-invalidate';
      larkAppId?: string;
      chatId?: string;
      messageId: string;
    }
  | {
      kind: 'recall';
      larkAppId: string;
      chatId?: string;
      messageId: string;
      recallTime?: unknown;
    };

export type SessionHistoryLiveObserver = (observation: SessionHistoryLiveObservation) => void;

let observer: SessionHistoryLiveObserver | undefined;
let revisionCounter = 0;
const historyRevisions = new Map<string, number>();
const HISTORY_REVISION_MAX_SESSIONS = 1024;

/** Process-local, non-persistent revision used only to invalidate browser SWR. */
export function bumpSessionHistoryRevision(sessionId: string): number {
  const revision = ++revisionCounter;
  historyRevisions.delete(sessionId);
  historyRevisions.set(sessionId, revision);
  while (historyRevisions.size > HISTORY_REVISION_MAX_SESSIONS) {
    const oldest = historyRevisions.keys().next().value;
    if (oldest === undefined) break;
    historyRevisions.delete(oldest);
  }
  return revision;
}

export function getSessionHistoryRevision(sessionId: string): number | undefined {
  return historyRevisions.get(sessionId);
}

export function setSessionHistoryLiveObserver(next: SessionHistoryLiveObserver | undefined): void {
  observer = next;
}

export function observeSessionHistoryLive(observation: SessionHistoryLiveObservation): void {
  try {
    observer?.(observation);
  } catch {
    // Warming a read cache must never change message delivery or acknowledgement.
  }
}
