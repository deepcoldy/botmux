import type { Session } from '../types.js';
import type { CliId } from '../adapters/cli/types.js';
import { normalizeSessionTitle } from './session-board.js';
import { hasManualSessionTitle } from './session-title-content.js';
import { join } from 'node:path';
import { readAntigravityConversationTitle } from '../services/antigravity-discovery.js';
import { antigravitySessionStateDir } from '../services/antigravity-acp-state.js';
import { findLatestClaudeTitles } from '../services/resumable-session-discovery.js';
import { resolveSessionTranscriptPath, type ResolvedTranscriptPath } from '../services/transcript-resolver.js';

const BOTMUX_LARK_TITLE_PREFIX_RE = /^\[BotMux·Lark\]\s*/;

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
export function pickClaudeAutoTitle(titles: { customTitle?: string; aiTitle?: string }): string | undefined {
  const rawCustom = typeof titles.customTitle === 'string' ? titles.customTitle.trim() : '';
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
 * When `autoTitle` is on, prefers:
 *   1. Manual session title (`/rename`, `botmux session rename`, Dashboard)
 *   2. Latest CLI auto-summarized title (`session.cliAutoTitle`)
 *   3. CLI-sourced canonical title (`session.titleSource === 'cli'`)
 *   4. Fallback to `currentTurnTitle || session.title || fallbackCliName`
 */
export function resolveStreamingCardTitle(
  session: Pick<Session, 'title' | 'titleSource' | 'cliAutoTitle' | 'cliSessionId' | 'cliTitleNativeSessionId' | 'nativeSessionTitleUserDefined'>,
  currentTurnTitle: string | undefined,
  fallbackCliName: string,
  options?: { autoTitle?: boolean },
): string {
  if (options?.autoTitle !== true) {
    return currentTurnTitle || session.title || fallbackCliName;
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
): { changed: boolean; title?: string } {
  if (hasManualSessionTitle(session)) return { changed: false };
  const title = normalizeCliAutoTitle(rawTitle);
  if (!title || (session.cliAutoTitle === title && session.cliTitleNativeSessionId === session.cliSessionId)) {
    return { changed: false };
  }
  session.cliAutoTitle = title;
  session.cliTitleNativeSessionId = session.cliSessionId;
  return { changed: true, title };
}

export interface LiveCliAutoTitleQuery {
  cliId: string;
  sessionId: string;
  cliSessionId?: string;
  cwd?: string;
  larkAppId?: string;
  antigravityDbPath?: string;
  claudeTranscriptPath?: string;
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
): Promise<string | undefined> {
  if (!resolved || resolved.kind !== 'claude') return undefined;
  try {
    const titles = await findLatestClaudeTitles(resolved.path, {
      writableTreeRoot: resolved.writableTreeRoot,
    });
    return pickClaudeAutoTitle(titles);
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
    return readClaudeAutoTitleFromTranscript(resolved);
  }
  return undefined;
}

export interface CliAutoTitlePollerDeps {
  isEligible: () => boolean;
  getCurrentTitle: () => string | undefined;
  readTitle: () => Promise<string | undefined>;
  onTitleChanged: (title: string) => void;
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
export function createCliAutoTitlePoller(deps: CliAutoTitlePollerDeps): CliAutoTitlePoller {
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
          .then(() => deps.readTitle())
          .then((raw) => {
            if (disposed || myCycle !== cycleId || !deps.isEligible()) return;
            const observed = normalizeCliAutoTitle(raw);
            if (observed && observed !== baseline) {
              deps.onTitleChanged(observed);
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
