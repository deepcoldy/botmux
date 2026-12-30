import type { Session, SharedTopicTitleEntry, SharedTopicTitleSource } from '../types.js';
import type { CliId } from '../adapters/cli/types.js';
import { normalizeSessionTitle } from './session-board.js';
import { cleanDisplayTitle, extractRequestTitle } from './session-display-title.js';
import { hasManualSessionTitle } from './session-title-content.js';
import { join } from 'node:path';
import { readAntigravityConversationTitle } from '../services/antigravity-discovery.js';
import { antigravitySessionStateDir } from '../services/antigravity-acp-state.js';
import { findLatestClaudeTitles } from '../services/resumable-session-discovery.js';
import { resolveSessionTranscriptPath, type ResolvedTranscriptPath } from '../services/transcript-resolver.js';

const BOTMUX_LARK_TITLE_PREFIX_RE = /^\[BotMux·Lark\]\s*/;

export const SHARED_TOPIC_TITLES_MAX = 64;

const SHARED_TOPIC_TITLE_RANK: Record<SharedTopicTitleSource, number> = {
  request: 1,
  cli: 2,
  ai: 3,
  manual: 4,
};

function isValidTopicRootId(id: string | undefined): id is string {
  return typeof id === 'string' && id.length > 0 && !id.startsWith('oc_');
}

/**
 * Resolve the Feishu topic root message id for a chat-scoped shared session turn.
 * Returns undefined for thread-scoped sessions, DMs, or flat `chat` mode turns
 * that do not anchor under a specific Feishu thread root (`om_...`).
 */
export function resolveSharedTopicRootId(
  session: Partial<Pick<Session, 'scope' | 'chatType' | 'replyTargets' | 'currentReplyTarget'>>,
  turnId?: string,
): string | undefined {
  if (session.scope !== 'chat') return undefined;
  // This isolation is scoped to regular groups, where several Feishu topics
  // fold into one chat-scope session. DM threads keep their flat behaviour.
  // An unknown chatType (legacy row) is treated as a group to avoid changing
  // group behaviour on sessions that predate the persisted field.
  if (session.chatType === 'p2p') return undefined;
  if (turnId) {
    const turnRoot = session.replyTargets?.[turnId]?.rootMessageId;
    if (isValidTopicRootId(turnRoot)) return turnRoot;
    const current = session.currentReplyTarget;
    if (current?.turnId === turnId && isValidTopicRootId(current.rootMessageId)) {
      return current.rootMessageId;
    }
    return undefined;
  }
  const currentRoot = session.currentReplyTarget?.rootMessageId;
  return isValidTopicRootId(currentRoot) ? currentRoot : undefined;
}

export function pruneSharedTopicTitles(
  map: Record<string, SharedTopicTitleEntry>,
  max = SHARED_TOPIC_TITLES_MAX,
): Record<string, SharedTopicTitleEntry> {
  const entries = Object.entries(map);
  if (entries.length <= max) return map;
  const byUpdatedAt = (
    a: [string, SharedTopicTitleEntry],
    b: [string, SharedTopicTitleEntry],
  ): number => (a[1].updatedAt || '').localeCompare(b[1].updatedAt || '');
  // User-set manual titles outlive routine topic churn. Evict non-manual
  // entries first; only if more than `max` manual titles exist keep the newest.
  const manual = entries.filter(([, entry]) => entry.source === 'manual').sort(byUpdatedAt);
  const routine = entries.filter(([, entry]) => entry.source !== 'manual').sort(byUpdatedAt);
  const keptManual = manual.slice(-Math.min(manual.length, max));
  const keptRoutine = routine.slice(-(max - keptManual.length));
  return Object.fromEntries([...keptManual, ...keptRoutine]);
}

function isSharedTopicEntryUsable(
  entry: SharedTopicTitleEntry | undefined,
  session: Partial<Pick<Session, 'cliSessionId'>>,
): entry is SharedTopicTitleEntry {
  if (!entry) return false;
  const title = entry.source === 'manual'
    ? normalizeSessionTitle(entry.title)
    : normalizeCliAutoTitle(entry.title);
  if (!title) return false;
  if (entry.source === 'cli') {
    return !!session.cliSessionId && entry.nativeSessionId === session.cliSessionId;
  }
  return true;
}

/**
 * Persist a per-topic title for a chat-scoped shared session with strict
 * source precedence: manual > ai > cli > request.
 * Never downgrades a higher-ranked title; bounds map size to SHARED_TOPIC_TITLES_MAX.
 */
export function applySharedTopicTitle(
  session: Pick<Session, 'sharedTopicTitles' | 'cliSessionId'>,
  topicRootId: string | undefined,
  rawTitle: unknown,
  source: SharedTopicTitleSource,
  updatedAt = new Date().toISOString(),
): { changed: boolean; title?: string } {
  if (!isValidTopicRootId(topicRootId)) return { changed: false };
  const title = source === 'manual'
    ? normalizeSessionTitle(rawTitle)
    : normalizeCliAutoTitle(rawTitle);
  if (!title) return { changed: false };
  const existing = session.sharedTopicTitles?.[topicRootId];
  if (existing && isSharedTopicEntryUsable(existing, session)) {
    const existingRank = SHARED_TOPIC_TITLE_RANK[existing.source];
    const incomingRank = SHARED_TOPIC_TITLE_RANK[source];
    if (incomingRank < existingRank) return { changed: false };
    // Preserve the opening substantive request title across later follow-ups in the same topic.
    if (source === 'request' && existing.source === 'request') return { changed: false };
    if (existing.source === source && existing.title === title
      && (source !== 'cli' || existing.nativeSessionId === session.cliSessionId)) {
      return { changed: false };
    }
  }
  const nextEntry: SharedTopicTitleEntry = {
    title,
    source,
    ...(source === 'cli' && session.cliSessionId ? { nativeSessionId: session.cliSessionId } : {}),
    updatedAt,
  };
  const nextMap: Record<string, SharedTopicTitleEntry> = {
    ...(session.sharedTopicTitles ?? {}),
    [topicRootId]: nextEntry,
  };
  session.sharedTopicTitles = pruneSharedTopicTitles(nextMap);
  return { changed: true, title };
}

/**
 * Extract a clean request title from user text for a shared-session topic.
 * Filters leading mentions, greetings, commands, and bare acknowledgements.
 */
export function extractSharedTopicRequestTitle(
  rawUserText: string,
  mentions?: readonly { name: string }[],
): string | undefined {
  const cleaned = cleanDisplayTitle(rawUserText, mentions);
  if (!cleaned) return undefined;
  return extractRequestTitle(cleaned);
}

/**
 * Record the opening substantive request title for a shared-session topic if it
 * does not already have one.
 */
export function recordSharedTopicRequestTitle(
  session: Pick<Session, 'scope' | 'sharedTopicTitles' | 'cliSessionId'>,
  topicRootId: string | undefined,
  rawUserText: string,
  mentions?: readonly { name: string }[],
  updatedAt?: string,
): { changed: boolean; title?: string } {
  if (session.scope !== 'chat' || !isValidTopicRootId(topicRootId)) return { changed: false };
  const extracted = extractSharedTopicRequestTitle(rawUserText, mentions);
  if (!extracted) return { changed: false };
  return applySharedTopicTitle(session, topicRootId, extracted, 'request', updatedAt);
}

/**
 * Decide whether a shared-session topic needs an async one-shot AI title.
 * Eligible only when the session is chat-scoped, the topic has no manual or AI
 * title yet, and the message carries a substantive request (not a slash command
 * or bare acknowledgement like "继续" / "ok").
 */
export function shouldScheduleSharedTopicAiTitle(
  session: Pick<Session, 'scope' | 'sharedTopicTitles' | 'cliSessionId'>,
  topicRootId: string | undefined,
  rawUserText: string,
  mentions?: readonly { name: string }[],
): { eligible: false } | { eligible: true; userText: string } {
  if (session.scope !== 'chat' || !isValidTopicRootId(topicRootId)) return { eligible: false };
  const existing = session.sharedTopicTitles?.[topicRootId];
  if (existing && (existing.source === 'manual' || existing.source === 'ai') && isSharedTopicEntryUsable(existing, session)) {
    return { eligible: false };
  }
  const extracted = extractSharedTopicRequestTitle(rawUserText, mentions);
  if (!extracted) return { eligible: false };
  const cleaned = cleanDisplayTitle(rawUserText, mentions);
  return { eligible: true, userText: cleaned || extracted };
}

const CLAUDE_FAMILY_AUTO_TITLE_CLIS = new Set<CliId>(['claude-code', 'aiden', 'seed', 'relay']);

function isClaudeFamilyAutoTitleCli(cliId: string): cliId is CliId {
  return CLAUDE_FAMILY_AUTO_TITLE_CLIS.has(cliId as CliId);
}

export function normalizeCliAutoTitle(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  return normalizeSessionTitle(raw.trimStart().replace(BOTMUX_LARK_TITLE_PREFIX_RE, '')) ?? undefined;
}

type CliTitleEpisodeState = Pick<Session, 'cliSessionId' | 'cliTitleNativeSessionId'>;

/** Automatic and CLI-canonical card titles are meaningful only for the native
 *  conversation that produced them. `/clear`, `/resume` and native fork change
 *  that conversation without changing the BotMux session or its canonical
 *  `session.title`, so card rendering needs an explicit episode association. */
function cliTitleMatchesCurrentNativeSession(session: CliTitleEpisodeState): boolean {
  return !!session.cliSessionId && session.cliTitleNativeSessionId === session.cliSessionId;
}

export function currentCliAutoTitle(
  session: Pick<Session, 'cliAutoTitle' | 'cliSessionId' | 'cliTitleNativeSessionId'>,
): string | undefined {
  if (!cliTitleMatchesCurrentNativeSession(session)) return undefined;
  return normalizeCliAutoTitle(session.cliAutoTitle);
}

/**
 * Pick the best native title from a Claude-family transcript tail.
 * Explicit in-CLI `/rename` (`customTitle`) takes precedence over Claude's
 * automatic `ai-title`, except synthetic `[BotMux·Lark]` prefixes which are
 * botmux-generated fallbacks rather than CLI summaries.
 */
export function pickClaudeAutoTitle(
  titles: { customTitle?: string; aiTitle?: string },
  options?: { allowCustomTitle?: boolean },
): string | undefined {
  const rawCustom = options?.allowCustomTitle === false || typeof titles.customTitle !== 'string'
    ? ''
    : titles.customTitle.trim();
  if (rawCustom && !BOTMUX_LARK_TITLE_PREFIX_RE.test(rawCustom)) {
    const normalized = normalizeSessionTitle(rawCustom);
    if (normalized) return normalized;
  }
  return normalizeCliAutoTitle(titles.aiTitle);
}

/**
 * Resolve the display title shown in a streaming / private snapshot card header.
 *
 * When `autoTitle` is off (default), returns the legacy `currentTurnTitle || session.title || fallbackCliName`.
 * When `autoTitle` is on:
 * - For chat-scoped shared sessions with a Feishu topic root (`options.topicRootId`),
 *   isolates titles per topic via `session.sharedTopicTitles[topicRootId]` so an
 *   earlier topic's session-level title never leaks into unrelated newer topics.
 * - For thread-scoped, DM, or flat chat sessions, prefers:
 *   1. Manual session title (`/rename`, `botmux session rename`, Dashboard)
 *   2. Latest CLI auto-summarized title (`session.cliAutoTitle`)
 *   3. CLI-sourced canonical title (`session.titleSource === 'cli'`)
 *   4. Fallback to `currentTurnTitle || session.title || fallbackCliName`
 */
export function resolveStreamingCardTitle(
  session: Pick<Session, 'title' | 'titleSource' | 'cliAutoTitle' | 'cliSessionId' | 'cliTitleNativeSessionId' | 'nativeSessionTitleUserDefined'>
    & Partial<Pick<Session, 'scope' | 'chatType' | 'rootMessageId' | 'sharedTopicTitles'>>,
  currentTurnTitle: string | undefined,
  fallbackCliName: string,
  options?: { autoTitle?: boolean; topicRootId?: string },
): string {
  if (options?.autoTitle !== true) {
    return currentTurnTitle || session.title || fallbackCliName;
  }
  const topicRootId = session.scope === 'chat' && session.chatType !== 'p2p'
    && isValidTopicRootId(options.topicRootId)
    ? options.topicRootId
    : undefined;
  if (topicRootId) {
    const topicEntry = session.sharedTopicTitles?.[topicRootId];
    if (isSharedTopicEntryUsable(topicEntry, session)) {
      const normalized = topicEntry.source === 'manual'
        ? normalizeSessionTitle(topicEntry.title)
        : normalizeCliAutoTitle(topicEntry.title);
      if (normalized) return normalized;
    }
    // Legacy compatibility is safe only while no other topic has acquired an
    // entry. Once another topic exists, the mutable session-level title may
    // belong to that topic; an absent, evicted, or stale opening entry must not
    // resurrect it as the opening topic's title.
    const hasOtherTopicEntry = Object.keys(session.sharedTopicTitles ?? {})
      .some(rootId => rootId !== topicRootId);
    if (session.rootMessageId === topicRootId && !hasOtherTopicEntry) {
      const openingNamed = resolveNamedSessionTitle(session);
      if (openingNamed) return openingNamed;
    }
    const cleanedTurn = currentTurnTitle ? extractSharedTopicRequestTitle(currentTurnTitle) : undefined;
    return cleanedTurn || currentTurnTitle || fallbackCliName;
  }
  return resolveNamedSessionTitle(session) || currentTurnTitle || session.title || fallbackCliName;
}

/**
 * A session's name, as opposed to its opening request: a manual title, then a
 * CLI title of the current native conversation. Undefined when the session has
 * only the automatic initial title, so callers can fall back to an identifier.
 */
export function resolveNamedSessionTitle(
  session: Pick<Session, 'title' | 'titleSource' | 'cliAutoTitle' | 'cliSessionId' | 'cliTitleNativeSessionId' | 'nativeSessionTitleUserDefined'>,
): string | undefined {
  if (hasManualSessionTitle(session)) {
    const manual = normalizeSessionTitle(session.title);
    if (manual) return manual;
  }
  const auto = currentCliAutoTitle(session);
  if (auto) return auto;
  if (session.titleSource === 'cli' && cliTitleMatchesCurrentNativeSession(session)) {
    const cliCanonical = normalizeCliAutoTitle(session.title);
    if (cliCanonical) return cliCanonical;
  }
  return undefined;
}

/**
 * Persist a newly observed CLI auto-summarized title onto the session without
 * disturbing `session.title` or `titleSource` canonical invariants.
 * Returns `{ changed: true, title }` only when the title is valid, non-manual,
 * and differs from the previously recorded `cliAutoTitle`.
 */
export function applyCliAutoTitleToSession(
  session: Pick<Session, 'cliAutoTitle' | 'cliSessionId' | 'cliTitleNativeSessionId' | 'nativeSessionTitleUserDefined' | 'titleSource'>,
  rawTitle: unknown,
  options?: { sharedTopicObservation?: boolean },
): { changed: boolean; title?: string } {
  // A shared topic still needs the session-level value as the native-title
  // observation baseline after another topic was manually renamed. Canonical
  // title fields remain manual; non-shared sessions retain the legacy freeze.
  if (!options?.sharedTopicObservation && hasManualSessionTitle(session)) return { changed: false };
  const title = normalizeCliAutoTitle(rawTitle);
  if (!title || (session.cliAutoTitle === title && session.cliTitleNativeSessionId === session.cliSessionId)) {
    return { changed: false };
  }
  session.cliAutoTitle = title;
  session.cliTitleNativeSessionId = session.cliSessionId;
  return { changed: true, title };
}

export interface CliAutoTitleObservation {
  turnId: string | undefined;
  topicRootId: string | undefined;
  nativeSessionId: string | undefined;
}

export function cliAutoTitleObservationForTurn(
  session: Partial<Pick<Session, 'scope' | 'chatType' | 'replyTargets' | 'currentReplyTarget'>>,
  turnId: string | undefined,
  nativeSessionId: string | undefined,
): CliAutoTitleObservation {
  return {
    turnId,
    topicRootId: resolveSharedTopicRootId(session, turnId),
    nativeSessionId,
  };
}

/** Commit a native title while its frozen turn is still current. The global
 * observation always remains a polling baseline, never proof of a topic's
 * display title. Once a shared-session turn changes, the latest transcript
 * title has no per-turn provenance: it may already belong to the newer turn,
 * so only the baseline is updated and no topic entry is written. A native
 * episode change invalidates the whole observation. */
export function applyObservedCliAutoTitle(
  session: Pick<Session, 'cliAutoTitle' | 'cliSessionId' | 'cliTitleNativeSessionId' | 'nativeSessionTitleUserDefined' | 'titleSource' | 'sharedTopicTitles'>,
  rawTitle: unknown,
  observation: CliAutoTitleObservation,
  currentTurnId: string | undefined,
): { changed: boolean; title?: string } {
  if (observation.nativeSessionId !== session.cliSessionId) return { changed: false };
  const title = normalizeCliAutoTitle(rawTitle);
  if (!title) return { changed: false };
  const globalResult = applyCliAutoTitleToSession(session, title, {
    sharedTopicObservation: !!observation.topicRootId,
  });
  const topicResult = observation.topicRootId && observation.turnId === currentTurnId
    ? applySharedTopicTitle(session, observation.topicRootId, title, 'cli')
    : { changed: false };
  return globalResult.changed || topicResult.changed
    ? { changed: true, title }
    : { changed: false };
}

/** Shared topics keep observing native AI titles even when one topic is
 * manual: applySharedTopicTitle protects that topic, while the global
 * observation baseline stays fresh for later topics. Flat / non-shared
 * sessions retain the historical session-level freeze. */
export function cliAutoTitlePollingAllowedForTurn(
  session: Pick<Session, 'nativeSessionTitleUserDefined' | 'titleSource'>
    & Partial<Pick<Session, 'scope' | 'chatType' | 'replyTargets' | 'currentReplyTarget' | 'sharedTopicTitles'>>,
  turnId?: string,
): boolean {
  const topicRootId = resolveSharedTopicRootId(session, turnId);
  if (topicRootId) return true;
  return !hasManualSessionTitle(session);
}

export interface LiveCliAutoTitleQuery {
  cliId: string;
  sessionId: string;
  cliSessionId?: string;
  cwd?: string;
  larkAppId?: string;
  antigravityDbPath?: string;
  claudeTranscriptPath?: string;
  /** Shared topics accept Claude's automatic ai-title only: customTitle is
   * native-session-global and may be a manual rename from another topic. */
  allowClaudeCustomTitle?: boolean;
}

export function cliSupportsLiveAutoTitlePolling(cliId: string | undefined): boolean {
  return cliId === 'antigravity' || (!!cliId && isClaudeFamilyAutoTitleCli(cliId));
}

/** Read a resolved Claude transcript without dropping its CLI-writable-tree
 *  security scope. Exported so the resolver→open boundary can be exercised with
 *  a deterministic post-validation replacement; production enters through
 *  {@link readLiveCliAutoTitle}. */
export async function readClaudeAutoTitleFromTranscript(
  resolved: ResolvedTranscriptPath | undefined,
  options?: { allowCustomTitle?: boolean },
): Promise<string | undefined> {
  if (!resolved || resolved.kind !== 'claude') return undefined;
  try {
    const titles = await findLatestClaudeTitles(resolved.path, {
      writableTreeRoot: resolved.writableTreeRoot,
    });
    return pickClaudeAutoTitle(titles, options);
  } catch {
    return undefined;
  }
}

/**
 * Best-effort read of the latest native AI-summarized title for a live session.
 * Uses local CLI metadata/transcripts only — never spawns a CLI or LLM call.
 */
export async function readLiveCliAutoTitle(query: LiveCliAutoTitleQuery): Promise<string | undefined> {
  if (query.cliId === 'antigravity') {
    if (!query.cliSessionId) return undefined;
    const dbPath = query.antigravityDbPath
      ?? join(antigravitySessionStateDir(query.sessionId), 'conversation_summaries.db');
    return normalizeCliAutoTitle(
      readAntigravityConversationTitle(query.cliSessionId, dbPath),
    );
  }
  if (isClaudeFamilyAutoTitleCli(query.cliId)) {
    const cliId = query.cliId;
    let resolved: ResolvedTranscriptPath | undefined;
    if (query.claudeTranscriptPath) {
      resolved = { path: query.claudeTranscriptPath, kind: 'claude' };
    } else {
      try {
        resolved = resolveSessionTranscriptPath({
          cliId,
          sessionId: query.sessionId,
          cliSessionId: query.cliSessionId,
          cwd: query.cwd,
          larkAppId: query.larkAppId,
          fresh: true,
        }) ?? undefined;
      } catch {
        return undefined;
      }
    }
    return readClaudeAutoTitleFromTranscript(resolved, {
      allowCustomTitle: query.allowClaudeCustomTitle !== false,
    });
  }
  return undefined;
}

export interface CliAutoTitlePollerDeps<TContext = undefined> {
  isEligible: () => boolean;
  getCurrentTitle: () => string | undefined;
  /** Capture immediately before each actual read, including backoff retries. */
  captureContext?: () => TContext;
  readTitle: (context: TContext | undefined) => Promise<string | undefined>;
  onTitleChanged: (title: string, context: TContext | undefined) => void;
  /** Backoff delays in ms after the immediate check (default: 1s, 2s, 4s, 8s, 16s). */
  retryDelaysMs?: readonly number[];
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 16_000];

export interface CliAutoTitlePoller {
  /** Start or restart a bounded follow-update polling cycle from the current baseline. */
  trigger(): void;
  /** Cancel any pending timer and prevent in-flight reads from firing callbacks. */
  dispose(): void;
}

/**
 * Bounded exponential-backoff poller for asynchronous CLI title updates.
 * Each `trigger()` cancels any earlier cycle, snapshots the current title as
 * baseline, checks immediately, and retries until a different non-empty title
 * is observed, eligibility ends, or retries are exhausted.
 */
export function createCliAutoTitlePoller<TContext = undefined>(deps: CliAutoTitlePollerDeps<TContext>): CliAutoTitlePoller {
  const retryDelaysMs = deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const setTimer = deps.setTimer ?? ((fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  });
  const clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t));

  let disposed = false;
  let cycleId = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const cancelTimer = () => {
    if (timer !== undefined) {
      clearTimer(timer);
      timer = undefined;
    }
  };

  return {
    trigger() {
      if (disposed) return;
      cancelTimer();
      const myCycle = ++cycleId;
      // Trigger is also the cancellation edge when a live config toggle makes
      // the poller ineligible. Advancing the generation BEFORE that check
      // invalidates an in-flight read even if the switch is quickly re-enabled.
      if (!deps.isEligible()) return;
      const baseline = normalizeCliAutoTitle(deps.getCurrentTitle());
      let attempt = 0;

      const runCheck = () => {
        timer = undefined;
        if (disposed || myCycle !== cycleId || !deps.isEligible()) return;
        void Promise.resolve()
          .then(async () => {
            if (disposed || myCycle !== cycleId || !deps.isEligible()) return undefined;
            const context = deps.captureContext?.();
            const raw = await deps.readTitle(context);
            return { raw, context };
          })
          .then((result) => {
            if (!result || disposed || myCycle !== cycleId || !deps.isEligible()) return;
            const observed = normalizeCliAutoTitle(result.raw);
            if (observed && observed !== baseline) {
              deps.onTitleChanged(observed, result.context);
              return;
            }
            if (attempt < retryDelaysMs.length) {
              const delay = retryDelaysMs[attempt++];
              timer = setTimer(runCheck, delay);
            }
          })
          .catch(() => {
            if (disposed || myCycle !== cycleId || !deps.isEligible()) return;
            if (attempt < retryDelaysMs.length) {
              const delay = retryDelaysMs[attempt++];
              timer = setTimer(runCheck, delay);
            }
          });
      };

      runCheck();
    },

    dispose() {
      disposed = true;
      cycleId += 1;
      cancelTimer();
    },
  };
}
