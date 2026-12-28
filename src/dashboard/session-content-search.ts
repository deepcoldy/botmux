import type { searchTopics, TopicSearchOptions } from '../services/topic-search/query.js';
import { parseQueryTerms } from '../services/topic-search/query-terms.js';
import type { SessionBoardAudience } from './public-redact.js';

const WARN_INTERVAL_MS = 10 * 60_000;
const READ_BUSY_TIMEOUT_MS = 250;

export interface ContentMatch {
  sessionId: string;
  snippet: string;
  time: number | null;
}
export interface ContentSearchResult<T> {
  sessions: T[];
  contentMatches: ContentMatch[];
  contentSearch: 'ok' | 'not_allowed' | 'too_short' | 'unavailable';
}

/** Keep snippet rows aligned with the sessions selected by Top-N projection. */
export function selectContentMatchesForSessions<T extends { sessionId: string }>(
  matches: readonly ContentMatch[],
  sessions: readonly T[],
): ContentMatch[] {
  const byId = new Map(matches.map(match => [match.sessionId, match]));
  const selected: ContentMatch[] = [];
  for (const session of sessions) {
    const match = byId.get(session.sessionId);
    if (match) selected.push(match);
  }
  return selected;
}
interface ContentSearchDependencies {
  search(request: Parameters<typeof searchTopics>[1], options: TopicSearchOptions): ReturnType<typeof searchTopics> | Promise<ReturnType<typeof searchTopics>>;
  now(): number;
  warn(reason: string): void;
}

/** All session-store/SQLite I/O belongs to the supplied query worker. */
export function createSessionContentSearch(deps: ContentSearchDependencies) {
  const warned = new Map<string, number>();
  return async function searchSessionContent<T extends { sessionId: string }>(
    query: string, audience: SessionBoardAudience, rows: readonly T[],
  ): Promise<ContentSearchResult<T>> {
    const empty = (contentSearch: ContentSearchResult<T>['contentSearch']): ContentSearchResult<T> => ({
      sessions: [], contentMatches: [], contentSearch,
    });
    if (audience === 'anonymous') return empty('not_allowed');
    // Quote punctuation is syntax, not searchable content; count parsed terms.
    const searchableLength = parseQueryTerms(query)
      .reduce((length, term) => length + Array.from(term.replace(/\s+/gu, '')).length, 0);
    if (searchableLength < 2) return empty('too_short');
    try {
      const byId = new Map(rows.map(row => [row.sessionId, row]));
      const result = await deps.search({ query, limit: 20, hits: 1 }, {
        visibleSessionIds: new Set(byId.keys()), busyTimeoutMs: READ_BUSY_TIMEOUT_MS,
      });
      const sessions: T[] = [];
      const contentMatches: ContentMatch[] = [];
      const seen = new Set<string>();
      for (const topic of result.results) {
        const hit = topic.hits.items[0];
        if (!hit) continue;
        for (const session of [...topic.sessions,...(topic.relatedSessions ?? [])]) {
          const row = byId.get(session.sessionId);
          if (!row || seen.has(row.sessionId)) continue;
          seen.add(row.sessionId);
          sessions.push(row);
          contentMatches.push({ sessionId: row.sessionId, snippet: hit.snippet, time: hit.time });
        }
      }
      return { sessions, contentMatches, contentSearch: 'ok' };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const now = deps.now();
      const last = warned.get(reason);
      if (last === undefined || now - last >= WARN_INTERVAL_MS) {
        warned.set(reason, now);
        deps.warn(reason);
      }
      return empty('unavailable');
    }
  };
}
