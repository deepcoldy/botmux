/**
 * Per-topic title tracking & optional async one-shot AI summarization for
 * chat-scoped shared sessions (`regularGroupReplyMode: 'shared'`).
 *
 * Phase 1 (synchronous, zero extra LLM calls): record the opening substantive
 * request text of each topic in `session.sharedTopicTitles[topicRootId]` so
 * unrelated topics inside one shared session never display an earlier topic's
 * session-level title.
 *
 * Phase 2 (opt-in via `streamingCardSharedTopicAiTitle`): fire-and-forget call
 * to `generateOneShotTitle` for each new topic once, cache the result on
 * `session.sharedTopicTitles[topicRootId]`, and repaint the live streaming card
 * if the session is still showing that topic.
 */
import { getBot } from '../bot-registry.js';
import type { BotConfig } from '../bot-registry.js';
import type { DaemonSession } from '../core/types.js';
import {
  applySharedTopicTitle,
  recordSharedTopicRequestTitle,
  resolveSharedTopicRootId,
  shouldScheduleSharedTopicAiTitle,
} from '../core/cli-auto-title.js';
import { DEFAULT_TITLE_MAX_LEN, generateOneShotTitle, oneShotTitleAllowed } from './session-group-title.js';
import * as sessionStore from './session-store.js';
import { logger } from '../utils/logger.js';

const FAILED_RETRY_COOLDOWN_MS = 5 * 60_000;
const FAILED_MAP_MAX = 256;

const inFlight = new Set<string>();
const failedAt = new Map<string, number>();

export interface SharedTopicAiTitleDeps {
  getBotConfig?: (larkAppId: string) => Pick<
    BotConfig,
    'cliId' | 'streamingCardAutoTitle' | 'streamingCardSharedTopicAiTitle' | 'sessionGroup'
    | 'sandbox' | 'readIsolation' | 'cliLaunchMode' | 'codexAuthSync' | 'codexInstancePool'
    | 'credentialsSourceDir' | 'existingAppServer' | 'plugins'
  > | undefined;
  generateTitle?: typeof generateOneShotTitle;
  isOneShotAllowed?: typeof oneShotTitleAllowed;
  persistSession?: (session: DaemonSession['session']) => void;
  repaintCard?: (ds: DaemonSession) => void;
  now?: () => number;
}

function topicKey(larkAppId: string, sessionId: string, topicRootId: string): string {
  return `${larkAppId}:${sessionId}:${topicRootId}`;
}

function rememberFailure(key: string, nowMs: number): void {
  failedAt.set(key, nowMs);
  if (failedAt.size > FAILED_MAP_MAX) {
    const oldest = failedAt.keys().next().value;
    if (oldest !== undefined) failedAt.delete(oldest);
  }
}

export function clearSharedTopicTitleStateForTest(): void {
  inFlight.clear();
  failedAt.clear();
}

/**
 * Record the opening request title for a shared-session topic (PR 1, zero LLM
 * calls) and, when `streamingCardSharedTopicAiTitle` is enabled, schedule an
 * async one-shot AI summary for that topic (PR 2).
 */
export function noteSharedTopicTurnInput(
  ds: DaemonSession,
  turnId: string | undefined,
  rawUserText: string,
  options?: {
    mentions?: readonly { name: string }[];
    topicRootId?: string;
    repaintCard?: (ds: DaemonSession) => void;
    deps?: SharedTopicAiTitleDeps;
  },
): { requestRecorded: boolean; aiScheduled: boolean; topicRootId?: string } {
  // The title side-channel must never throw into message admission / turn start.
  try {
    const topicRootId = options?.topicRootId ?? resolveSharedTopicRootId(ds.session, turnId);
    if (ds.session.scope !== 'chat' || ds.chatType === 'p2p' || !topicRootId) {
      return { requestRecorded: false, aiScheduled: false };
    }

    const persistSession = options?.deps?.persistSession ?? ((session) => sessionStore.updateSession(session));
    const recorded = recordSharedTopicRequestTitle(ds.session, topicRootId, rawUserText, options?.mentions);
    if (recorded.changed) {
      try {
        persistSession(ds.session);
      } catch (error) {
        logger.warn(`[shared-topic-title] request title persistence failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    const aiScheduled = maybeScheduleSharedTopicAiTitle(ds, topicRootId, rawUserText, {
      mentions: options?.mentions,
      repaintCard: options?.repaintCard,
      deps: options?.deps,
    });

    return { requestRecorded: recorded.changed, aiScheduled, topicRootId };
  } catch (error) {
    logger.warn(`[shared-topic-title] turn input handling failed: ${error instanceof Error ? error.message : String(error)}`);
    return { requestRecorded: false, aiScheduled: false };
  }
}

/**
 * Fire-and-forget: summarize a shared-session topic's opening request into a
 * concise title and repaint the live card if that topic is still active.
 */
export function maybeScheduleSharedTopicAiTitle(
  ds: DaemonSession,
  topicRootId: string | undefined,
  rawUserText: string,
  options?: {
    mentions?: readonly { name: string }[];
    repaintCard?: (ds: DaemonSession) => void;
    deps?: SharedTopicAiTitleDeps;
  },
): boolean {
  if (ds.session.status === 'closed' || ds.session.scope !== 'chat' || ds.chatType === 'p2p' || !topicRootId) return false;

  const getBotConfig = options?.deps?.getBotConfig ?? ((appId: string) => {
    try { return getBot(appId).config; } catch { return undefined; }
  });
  const cfg = getBotConfig(ds.larkAppId);
  if (!cfg || cfg.streamingCardAutoTitle !== true || cfg.streamingCardSharedTopicAiTitle !== true) {
    return false;
  }

  const isAllowed = options?.deps?.isOneShotAllowed ?? oneShotTitleAllowed;
  if (!isAllowed(cfg)) return false;

  const gate = shouldScheduleSharedTopicAiTitle(ds.session, topicRootId, rawUserText, options?.mentions);
  if (!gate.eligible) return false;

  const key = topicKey(ds.larkAppId, ds.session.sessionId, topicRootId);
  if (inFlight.has(key)) return false;

  const now = options?.deps?.now ?? (() => Date.now());
  const lastFailed = failedAt.get(key);
  if (lastFailed !== undefined && now() - lastFailed < FAILED_RETRY_COOLDOWN_MS) {
    return false;
  }

  const generateTitle = options?.deps?.generateTitle ?? generateOneShotTitle;
  const persistSession = options?.deps?.persistSession ?? ((session) => sessionStore.updateSession(session));
  const repaintCard = options?.repaintCard ?? options?.deps?.repaintCard;

  inFlight.add(key);
  void (async () => {
    try {
      const title = await generateTitle({
        larkAppId: ds.larkAppId,
        chatId: ds.chatId,
        userText: gate.userText,
        maxLen: DEFAULT_TITLE_MAX_LEN,
        logTag: 'shared-topic-title',
        model: cfg.sessionGroup?.naming?.model,
      });
      if (!title) {
        rememberFailure(key, now());
        return;
      }
      if (ds.session.status === 'closed') return;
      const previous = ds.session.sharedTopicTitles ? { ...ds.session.sharedTopicTitles } : undefined;
      const applied = applySharedTopicTitle(ds.session, topicRootId, title, 'ai');
      if (!applied.changed || !applied.title) return;
      try {
        persistSession(ds.session);
      } catch (error) {
        ds.session.sharedTopicTitles = previous;
        logger.warn(`[shared-topic-title] AI title persistence failed: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      failedAt.delete(key);
      // Only repaint the live card if the session is still showing this topic.
      if (repaintCard && resolveSharedTopicRootId(ds.session, ds.currentTurnId) === topicRootId) {
        try {
          repaintCard(ds);
        } catch (error) {
          logger.warn(`[shared-topic-title] card repaint failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } catch (error) {
      rememberFailure(key, now());
      logger.info(`[shared-topic-title] AI title generation failed for topic=${topicRootId.slice(0, 12)}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      inFlight.delete(key);
    }
  })();

  return true;
}
