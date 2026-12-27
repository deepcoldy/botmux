import { z } from 'zod';
import { loadBotConfigs, type BotConfig } from '../../bot-registry.js';
import type { Session } from '../../types.js';
import { isNativeTopicId } from '../../core/native-topic-id.js';
import { chatAppLink, threadAppLink } from '../../im/lark/lark-hosts.js';
import { docSchema, timeMs, type TopicDocument } from './documents.js';
import { collectDocumentRelatedSessionIds, hydrateDocumentRelations, openTopicIndex, TopicIndexError, normalizeTopicTagPath, topicTagPrefixes, isIndexedCjkTerm, cjkToken } from './index-store.js';
import { readTopicSessions, sessionQueueAnchor } from './sources.js';
import type { DatabaseSyncLike } from '../sqlite-compat.js';
import { bestQuerySpan, foldForMatch, isAsciiShortTerm, normalizeTopicQuery, parseQueryTerms } from './query-terms.js';

export class TopicQueryError extends Error {
  readonly exitCode = 2;
  constructor(message: string) { super(message); this.name = 'TopicQueryError'; }
}
const requestSchema = z.object({ query: z.union([z.string(),z.array(z.string())]).optional(),
  tag: z.string().optional(), exactTag: z.boolean().optional(), excludeAnchor: z.string().optional(),
  limit: z.number().int().min(1).max(100).default(20),
  hits: z.number().int().min(1).max(20).default(3), since: z.union([z.string(),z.number().finite()]).optional(),
  until: z.union([z.string(),z.number().finite()]).optional(), bot: z.string().optional() }).strict();
export type SearchRequest = z.input<typeof requestSchema>;
type BotDisplay = Pick<BotConfig,'larkAppId'|'name'|'brand'>;
export interface TopicSummary {
  anchor: string; scope: 'chat' | 'thread'; chatId: string | null; chatName: string | null;
  title: string; link: string | null; lastActiveAt: number; status: 'open' | 'closed';
  sessions: { sessionId: string; bot: string; cliId: string | null; status: Session['status'] }[];
  /** Sessions that delivered the message into this topic from another anchor. */
  relatedSessions?: { sessionId: string; bot: string; cliId: string | null; status: Session['status'] }[];
  notes: string[];
  tag?: { path: string[]; normalizedPath: string };
}
export interface TopicHit {
  kind: TopicDocument['kind']; messageId?: string; senderType?: string; time: number | null; snippet: string; bot?: string;
}
export interface TopicResult extends TopicSummary { hits: { count: number; items: TopicHit[] } }

export function parseTopicQuery(input: SearchRequest): {
  query: string; terms: string[]; tag?: string; exactTag: boolean; excludeAnchor?: string;
  limit: number; hits: number; since?: number; until?: number; bot?: string;
} {
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success) throw new TopicQueryError('invalid_topic_search_arguments');
  const value = parsed.data;
  const raw = Array.isArray(value.query) ? value.query.join(' ') : value.query ?? '';
  if (/[\u0000-\u001f\u007f-\u009f]/.test(raw)) throw new TopicQueryError('invalid_topic_query_control_character');
  const query = normalizeTopicQuery(raw);
  if (query.length > 200) throw new TopicQueryError('invalid_topic_query_length');
  const tag = value.tag === undefined ? undefined : normalizeTopicTagPath(value.tag);
  if (value.tag !== undefined && !tag) throw new TopicQueryError('invalid_topic_tag');
  const terms = parseQueryTerms(query);
  if (!terms.length && !tag) throw new TopicQueryError('topic_search_requires_query_or_tag');
  if (value.exactTag && !tag) throw new TopicQueryError('exact_tag_requires_tag');
  const excludeAnchor = value.excludeAnchor?.trim();
  if (value.excludeAnchor !== undefined && (!excludeAnchor || /[\u0000-\u001f\u007f-\u009f]/.test(excludeAnchor))) {
    throw new TopicQueryError('invalid_topic_exclude_anchor');
  }
  const since = value.since === undefined ? undefined : timeMs(value.since);
  const until = value.until === undefined ? undefined : timeMs(value.until);
  if (since === null || until === null || (since !== undefined && until !== undefined && since > until)) throw new TopicQueryError('invalid_topic_time_range');
  return { query, terms, tag, exactTag: value.exactTag === true,
    excludeAnchor, limit: value.limit, hits: value.hits, since, until, bot: value.bot };
}
export function topicSnippet(text: string, terms: readonly string[]): string {
  const compact = text.replace(/\s+/g,' ').trim();
  const points = Array.from(compact);
  if (points.length <= 160) return compact;
  const span = bestQuerySpan(compact, terms);
  const center = span ? Math.floor((span.start + span.end) / 2) : 0;
  let start = Math.max(0,center-79);
  const end = Math.min(points.length,start+158);
  start = Math.max(0,end-158);
  return `${start ? '…' : ''}${points.slice(start,end).join('')}${end < points.length ? '…' : ''}`;
}
function configuredBots(provided?: readonly BotDisplay[]): readonly BotDisplay[] {
  if (provided) return provided;
  try { return loadBotConfigs(); } catch { return []; }
}
interface SessionIndex {
  byAnchor: Map<string, Session[]>;
  byId: Map<string, Session>;
  ids: Set<string>;
}
interface HitNotes { metaMissing: boolean; replyTruncated: boolean }

function indexSessions(sessions: readonly Session[]): SessionIndex {
  const byAnchor = new Map<string, Session[]>();
  const byId = new Map<string, Session>();
  const ids = new Set<string>();
  for (const session of sessions) {
    const anchor = sessionQueueAnchor(session);
    const group = byAnchor.get(anchor);
    if (group) group.push(session); else byAnchor.set(anchor, [session]);
    byId.set(session.sessionId,session); ids.add(session.sessionId);
  }
  for (const group of byAnchor.values()) group.sort((a,b) =>
    (timeMs(b.lastMessageAt ?? b.createdAt) ?? 0)-(timeMs(a.lastMessageAt ?? a.createdAt) ?? 0) || a.sessionId.localeCompare(b.sessionId));
  return { byAnchor, byId, ids };
}
function lastActiveAt(sessions: readonly Session[]): number {
  return sessions.reduce((latest, session) => Math.max(latest, timeMs(session.lastMessageAt ?? session.createdAt) ?? 0), 0);
}
function missingHitSession(hit: Pick<TopicDocument, 'kind' | 'session_id'>, sessions: SessionIndex): boolean {
  return (hit.kind === 'reply' || hit.kind === 'final')
    && (hit.session_id === null || !sessions.ids.has(hit.session_id));
}
interface ResolvedTopicSessions {
  anchor: string;
  sessions: Session[];
  relatedSessions: Session[];
  displaySessions: Session[];
  representative: Session | undefined;
  closed: boolean;
}
interface SummaryProbes {
  earliestInboundByAnchor: Map<string, string>;
  anchorsWithReplies: Set<string>;
}
function resolveTopicSessions(
  anchor: string,
  sessionIndex: SessionIndex,
  documents: readonly TopicDocument[],
  relatedSessionIds?: ReadonlySet<string>,
): ResolvedTopicSessions {
  const sessions = sessionIndex.byAnchor.get(anchor) ?? [];
  const physicalIds = new Set(sessions.map(session => session.sessionId));
  const relatedIds = relatedSessionIds ?? new Set(documents.flatMap(doc => doc.related_session_ids ?? []));
  const relatedSessions = [...relatedIds].map(id => sessionIndex.byId.get(id)).filter((session): session is Session => !!session)
    .filter(session => !physicalIds.has(session.sessionId))
    .sort((a,b) => (timeMs(b.lastMessageAt ?? b.createdAt) ?? 0)-(timeMs(a.lastMessageAt ?? a.createdAt) ?? 0) || a.sessionId.localeCompare(b.sessionId));
  const displaySessions = sessions.length ? sessions : relatedSessions;
  const representative = displaySessions[0];
  const closed = displaySessions.length > 0 && displaySessions.every(session => session.status === 'closed');
  return { anchor, sessions, relatedSessions, displaySessions, representative, closed };
}
function loadSummaryProbes(db: DatabaseSyncLike, resolvedList: readonly ResolvedTopicSessions[]): SummaryProbes {
  const earliestInboundByAnchor = new Map<string, string>();
  const anchorsWithReplies = new Set<string>();
  const needEarliest: string[] = [];
  const needReplyCheck: string[] = [];
  for (const item of resolvedList) {
    if (!item.representative) needEarliest.push(item.anchor);
    if (item.closed) needReplyCheck.push(item.anchor);
  }
  if (needEarliest.length) {
    const earliestRowSchema = z.object({ anchor: z.string(), text: z.string().nullable() });
    const rows = db.prepare(`SELECT j.value AS anchor,
      (SELECT d.text FROM docs d WHERE d.anchor=j.value AND d.kind='inbound' ORDER BY d.time_ms,d.id LIMIT 1) AS text
      FROM json_each(?) j`).all(JSON.stringify(needEarliest));
    for (const raw of rows) {
      const row = earliestRowSchema.parse(raw);
      if (row.text !== null) earliestInboundByAnchor.set(row.anchor, row.text);
    }
  }
  if (needReplyCheck.length) {
    const replyRowSchema = z.object({ anchor: z.string() });
    const rows = db.prepare(`SELECT j.value AS anchor FROM json_each(?) j
      WHERE EXISTS (SELECT 1 FROM docs d WHERE d.anchor=j.value AND d.kind IN ('reply','final'))
         OR EXISTS (SELECT 1 FROM docs d WHERE d.anchor=j.value AND d.kind='group' AND d.sender_type IN ('bot','app'))`)
      .all(JSON.stringify(needReplyCheck));
    for (const raw of rows) {
      anchorsWithReplies.add(replyRowSchema.parse(raw).anchor);
    }
  }
  return { earliestInboundByAnchor, anchorsWithReplies };
}
function summary(
  resolved: ResolvedTopicSessions,
  bots: readonly BotDisplay[],
  hitNotes: HitNotes,
  probes: SummaryProbes,
  preferredTag?: { tag: string; exact: boolean },
): TopicSummary {
  const { anchor, sessions, relatedSessions, displaySessions, representative, closed } = resolved;
  const scope = representative?.scope ?? (anchor.startsWith('oc_') ? 'chat' : 'thread');
  const chatId = representative?.chatId ?? (scope === 'chat' ? anchor : null);
  const bot = bots.find(item => item.larkAppId === representative?.larkAppId);
  const threadId = representative?.larkThreadId;
  const earliestText = representative ? undefined : probes.earliestInboundByAnchor.get(anchor);
  const title = representative?.title || (earliestText !== undefined ? earliestText : anchor);
  const notes: string[] = [];
  if (!displaySessions.length || hitNotes.metaMissing) notes.push('meta_missing');
  if (closed && !probes.anchorsWithReplies.has(anchor)) {
    notes.push('replies_removed_on_close');
  }
  if (hitNotes.replyTruncated) notes.push('reply_truncated');
  const view = (session: Session) => ({ sessionId: session.sessionId,
    bot: bots.find(item => item.larkAppId === session.larkAppId)?.name ?? session.larkAppId ?? '',
    cliId: session.cliId ?? null,status: session.status });
  // When the result came from a tag query, prefer the tag that actually matched
  // this anchor: one anchor can hold several sessions with different tags (e.g.
  // a thread reused after an old session closed), and the representative tag
  // must not contradict the filter the user queried with.
  const tagPaths = sessions
    .map(session => normalizeTopicTagPath(session.sessionTag?.selection?.path))
    .filter((path): path is string => !!path);
  const matchedTag = preferredTag
    ? tagPaths.find(path => preferredTag.exact ? path === preferredTag.tag : topicTagPrefixes(path).includes(preferredTag.tag))
    : undefined;
  const tagged = matchedTag ?? tagPaths[0];
  return { anchor,scope,chatId,chatName: representative?.chatDisplayName ?? null,title,
    link: !chatId ? null : scope === 'thread' && isNativeTopicId(threadId)
      ? threadAppLink(chatId,threadId,bot?.brand) : chatAppLink(chatId,bot?.brand),
    lastActiveAt: lastActiveAt(displaySessions),
    status: closed ? 'closed' : 'open',
    sessions: sessions.map(view),
    ...(relatedSessions.length ? { relatedSessions: relatedSessions.map(view) } : {}),
    ...(tagged ? { tag: { path: tagged.split('/'), normalizedPath: tagged } } : {}),notes };
}

export interface TopicSearchOptions {
  sessions?: readonly Session[];
  /** Restrict candidates before ranking/truncation (Dashboard's visible rows). */
  anchors?: ReadonlySet<string>;
  /** Read/filter session stores in the caller (the Dashboard query child). */
  visibleSessionIds?: ReadonlySet<string>;
  /** Personal-assistant visibility is an additional mandatory intersection. */
  assistantMode?: boolean;
  assistantOwnerOpenId?: string;
  /** Newer active-session rows win over their persisted counterparts. */
  liveSessions?: readonly Session[];
  busyTimeoutMs?: number;
}

export function resolveTagAnchors(db: DatabaseSyncLike, tag: string, exactTag = false,
  visibleSessionIds?: ReadonlySet<string>, liveSessions: readonly Session[] = []): Set<string> {
  if (visibleSessionIds?.size === 0) return new Set();
  // Every tag_path is also stored as its own tag_prefix, so constraining
  // tag_prefix first lets exactTag use ix_topic_tags_prefix instead of scanning.
  const params: unknown[] = exactTag ? [tag, tag] : [tag];
  let sql = exactTag
    ? 'SELECT DISTINCT anchor,session_id FROM topic_tags WHERE tag_prefix=? AND tag_path=?'
    : 'SELECT DISTINCT anchor,session_id FROM topic_tags WHERE tag_prefix=?';
  if (visibleSessionIds) {
    sql += ' AND session_id IN (SELECT value FROM json_each(?))';
    params.push(JSON.stringify([...visibleSessionIds]));
  }
  const liveById = new Map(liveSessions.map(session => [session.sessionId, session]));
  const anchors = new Set<string>();
  for (const raw of db.prepare(sql).all(...params)) {
    const row = z.object({ anchor: z.string(), session_id: z.string() }).parse(raw);
    // A live row supersedes every persisted tag and anchor for the same session.
    if (!liveById.has(row.session_id)) anchors.add(row.anchor);
  }
  for (const session of liveSessions) {
    if (visibleSessionIds && !visibleSessionIds.has(session.sessionId)) continue;
    const path = normalizeTopicTagPath(session.sessionTag?.selection?.path);
    if (!path) continue;
    const matches = exactTag ? path === tag : topicTagPrefixes(path).includes(tag);
    if (matches) anchors.add(sessionQueueAnchor(session));
  }
  return anchors;
}

export function searchTopics(dataDir: string, input: SearchRequest, providedBots?: readonly BotDisplay[], options: TopicSearchOptions = {}): {
  query: string; results: TopicResult[]; truncated: boolean;
} {
  const request = parseTopicQuery(input);
  if (options.anchors?.size === 0 || options.visibleSessionIds?.size === 0) {
    return { query: request.query,results: [],truncated: false };
  }
  const mergedSessions = new Map((options.sessions ?? readTopicSessions(dataDir).sessions)
    .map(session => [session.sessionId, session]));
  for (const session of options.liveSessions ?? []) mergedSessions.set(session.sessionId, session);
  const allSessions = [...mergedSessions.values()];
  let visibleSessionIds = options.visibleSessionIds ? new Set(options.visibleSessionIds) : undefined;
  if (options.assistantMode) {
    if (!options.assistantOwnerOpenId) return { query: request.query,results: [],truncated: false };
    const ownerIds = new Set(allSessions.filter(session => session.assistantOwnerOpenId === options.assistantOwnerOpenId)
      .map(session => session.sessionId));
    visibleSessionIds = visibleSessionIds
      ? new Set([...visibleSessionIds].filter(id => ownerIds.has(id)))
      : ownerIds;
  }
  if (visibleSessionIds?.size === 0) return { query: request.query,results: [],truncated: false };
  const scopedSessions = visibleSessionIds
    ? allSessions.filter(session => visibleSessionIds!.has(session.sessionId))
    : allSessions;
  let effectiveAnchors = options.anchors ? new Set(options.anchors) : (visibleSessionIds
    ? new Set(scopedSessions.map(sessionQueueAnchor)) : undefined);
  if (effectiveAnchors?.size === 0) return { query: request.query,results: [],truncated: false };
  const db = openTopicIndex(dataDir,{ readOnly: true, busyTimeoutMs: options.busyTimeoutMs });
  try {
    if (!request.tag && visibleSessionIds?.size && options.anchors === undefined) {
      const visibleIds = JSON.stringify([...visibleSessionIds]);
      const related = db.prepare(`SELECT DISTINCT anchor FROM entries
        WHERE session_id IN (SELECT value FROM json_each(?))
        UNION
        SELECT DISTINCT anchor FROM entries
        WHERE kind='inbound' AND source_path IN (
          SELECT DISTINCT source_path FROM source_sessions
          WHERE session_id IN (SELECT value FROM json_each(?))
        )`).all(visibleIds,visibleIds);
      for (const row of related) effectiveAnchors!.add(z.object({ anchor: z.string() }).parse(row).anchor);
    }
    if (request.tag) {
      const tagAnchors = resolveTagAnchors(db, request.tag, request.exactTag, visibleSessionIds, options.liveSessions);
      effectiveAnchors = effectiveAnchors
        ? new Set([...effectiveAnchors].filter(anchor => tagAnchors.has(anchor)))
        : tagAnchors;
    }
    if (request.excludeAnchor) effectiveAnchors?.delete(request.excludeAnchor);
    if (effectiveAnchors?.size === 0) return { query: request.query,results: [],truncated: false };
    const allowedAnchors = effectiveAnchors ? JSON.stringify([...effectiveAnchors]) : undefined;
    const matching = new Map<string, { terms: number; latest: number; tier: number }>();
    if (!request.terms.length) {
      for (const anchor of effectiveAnchors ?? []) matching.set(anchor, { terms: 0, latest: 0, tier: 0 });
    } else {
      // TEMP is private to this connection; the main index remains read-only.
      // Each term populates it once and all later ranking reuses these rowids.
      db.exec('CREATE TEMP TABLE topic_matches(id INTEGER NOT NULL,term INTEGER NOT NULL,whole INTEGER NOT NULL,PRIMARY KEY(id,term)) WITHOUT ROWID');
      request.terms.forEach((term, index) => {
        // Quoted phrases keep whitespace inside the term; storage keeps raw
        // whitespace, so retrieve a broad superset by word candidates and
        // verify the normalized phrase in JS (spaces/newlines are equivalent).
        const phrase = /\s/u.test(term);
        const isLong = Array.from(term).length >= 3;
        const cjk = !phrase && !isLong && isIndexedCjkTerm(term);
        const shortAscii = !phrase && isAsciiShortTerm(term);
        const params: unknown[] = [];
        let whole = '0';
        if (shortAscii) {
          whole = '(d.id IN (SELECT rowid FROM docs_short WHERE docs_short MATCH ?))';
          params.push('w' + term.toLowerCase());
        }
        let sql: string;
        if (phrase) {
          // Candidate retrieval must fold non-ASCII case too: SQLite LIKE only
          // folds ASCII, while the trigram FTS tokenizer folds Unicode case.
          const words = term.split(/\s+/u).filter(Boolean);
          const longest = words.reduce((a, b) =>
            Array.from(b).length > Array.from(a).length ? b : a, words[0]);
          const longWord = words.find(word => Array.from(word).length >= 3);
          const filterClauses: string[] = [];
          const filterParams: unknown[] = [];
          if (allowedAnchors) { filterClauses.push('d.anchor IN (SELECT value FROM json_each(?))'); filterParams.push(allowedAnchors); }
          if (request.excludeAnchor) { filterClauses.push('d.anchor <> ?'); filterParams.push(request.excludeAnchor); }
          if (request.since !== undefined) { filterClauses.push('d.time_ms>=?'); filterParams.push(request.since); }
          if (request.until !== undefined) { filterClauses.push('d.time_ms<=?'); filterParams.push(request.until); }
          const filterSql = filterClauses.length ? ` AND ${filterClauses.join(' AND ')}` : '';
          const insert = (from: string, where: string, baseParams: unknown[]): void => {
            db.prepare(`INSERT INTO topic_matches(id,term,whole) SELECT d.id,${index},${whole} ${from} WHERE ${where}${filterSql}`)
              .run(...baseParams, ...filterParams);
          };
          // FTS word AND is whitespace-flexible and Unicode-case-insensitive;
          // LIKE is only ASCII case-insensitive; scan is the correct fallback
          // for all-short non-ASCII words. Verification below stays authoritative.
          const strategies: Array<() => void> = [];
          if (longWord) {
            const match = words
              .filter(word => Array.from(word).length >= 3)
              .map(word => `"${word.replace(/"/g, '""')}"`).join(' ');
            strategies.push(() => insert(
              'FROM docs d JOIN docs_fts ON docs_fts.rowid=d.id', 'docs_fts MATCH ?', [match]));
          }
          if (/^[\x00-\x7F]+$/.test(longest)) {
            strategies.push(() => insert(
              'FROM docs d', `d.text LIKE ? ESCAPE '\\'`,
              [`%${longest.replace(/[\\%_]/g, '\\$&')}%`]));
          }
          strategies.push(() => insert('FROM docs d', '1=1', []));
          let inserted = false;
          for (const strategy of strategies) {
            try { strategy(); inserted = true; break; }
            catch { /* try the broader superset strategy */ }
          }
          if (!inserted) throw new TopicQueryError('topic_search_query_failed');
          const needle = foldForMatch(term);
          const candidates = db.prepare(
            'SELECT m.id AS id,d.text AS text FROM topic_matches m JOIN docs d ON d.id=m.id WHERE m.term=?',
          ).all(index) as { id: number; text: string }[];
          const remove = db.prepare('DELETE FROM topic_matches WHERE term=? AND id=?');
          for (const candidate of candidates) {
            if (!foldForMatch(candidate.text).includes(needle)) remove.run(index, candidate.id);
          }
          return;
        }
        if (isLong) {
          sql = 'FROM docs d JOIN docs_fts ON docs_fts.rowid=d.id WHERE docs_fts MATCH ?';
          params.push(`"${term.replace(/"/g, '""')}"`);
        } else if (cjk) {
          sql = 'FROM docs d JOIN docs_short ON docs_short.rowid=d.id WHERE docs_short MATCH ?';
          params.push(`${cjkToken(term)}${Array.from(term).length === 1 ? '*' : ''}`);
        } else {
          sql = `FROM docs d WHERE d.text LIKE ? ESCAPE '\\'`;
          params.push(`%${term.replace(/[\\%_]/g, '\\$&')}%`);
        }
        if (allowedAnchors) { sql += ' AND d.anchor IN (SELECT value FROM json_each(?))'; params.push(allowedAnchors); }
        if (request.excludeAnchor) { sql += ' AND d.anchor <> ?'; params.push(request.excludeAnchor); }
        if (request.since !== undefined) { sql += ' AND d.time_ms>=?'; params.push(request.since); }
        if (request.until !== undefined) { sql += ' AND d.time_ms<=?'; params.push(request.until); }
        db.prepare(`INSERT INTO topic_matches(id,term,whole) SELECT d.id,${index},${whole} ${sql}`).run(...params);
      });
      const eligible = request.terms.filter(isAsciiShortTerm).length;
      const groups = db.prepare(`WITH scored AS (
        SELECT d.anchor,d.time_ms,COUNT(*) AS score,SUM(m.whole) AS whole
        FROM topic_matches m JOIN docs d ON d.id=m.id GROUP BY m.id
      ) SELECT anchor,MAX(COALESCE(time_ms,0)) AS latest,
        MAX(CASE WHEN score=? AND whole=? THEN 2 WHEN score=? THEN 1 ELSE 0 END) AS tier
        FROM scored GROUP BY anchor`).all(request.terms.length,eligible,request.terms.length);
      // Each anchor must match every term, including terms in separate messages.
      const allTerms = db.prepare(`SELECT d.anchor,COUNT(DISTINCT m.term) AS terms
        FROM topic_matches m JOIN docs d ON d.id=m.id GROUP BY d.anchor`).all();
      for (const raw of groups) {
        const row = z.object({ anchor: z.string(), latest: z.number(), tier: z.number() }).parse(raw);
        matching.set(row.anchor, { terms: 0, latest: row.latest, tier: row.tier });
      }
      for (const raw of allTerms) {
        const row = z.object({ anchor: z.string(), terms: z.number() }).parse(raw);
        matching.get(row.anchor)!.terms = row.terms;
      }
    }
    const sessions = indexSessions(request.tag ? scopedSessions : allSessions);
    const bots = configuredBots(providedBots);
    const botApps = new Set(bots.filter(bot => bot.name === request.bot).map(bot => bot.larkAppId));
    const ranked: Array<{ anchor: string; latest: number; lastActiveAt: number; tier: number }> = [];
    for (const [anchor,group] of matching) {
      if (effectiveAnchors && !effectiveAnchors.has(anchor)) continue;
      if (request.excludeAnchor && anchor === request.excludeAnchor) continue;
      if (group.terms !== request.terms.length) continue;
      const topicSessions = sessions.byAnchor.get(anchor) ?? [];
      if (!request.terms.length) {
        const activeAt = lastActiveAt(topicSessions);
        if ((request.since !== undefined && activeAt < request.since)
          || (request.until !== undefined && activeAt > request.until)) continue;
      }
      if (request.bot && !topicSessions.some(session => session.larkAppId === request.bot
        || (session.larkAppId !== undefined && botApps.has(session.larkAppId)))) continue;
      ranked.push({ anchor, latest: group.latest, lastActiveAt: lastActiveAt(topicSessions), tier: group.tier });
    }
    ranked.sort((a,b) => b.tier-a.tier || b.latest-a.latest
      || b.lastActiveAt-a.lastActiveAt || a.anchor.localeCompare(b.anchor));
    const selected = ranked.slice(0,request.limit);
    const hitInfo = new Map<string, { count: number; notes: HitNotes; ids: number[] }>();
    if (request.terms.length && selected.length) {
      const anchors = JSON.stringify(selected.map(row => row.anchor));
      const knownSessions = JSON.stringify([...sessions.ids]);
      const rows = db.prepare(`WITH scored AS (
        SELECT d.id,d.anchor,d.kind,d.time_ms,d.session_id,COUNT(*) AS score,SUM(m.whole) AS whole,
          CASE WHEN d.kind='reply' AND substr(CAST(d.text AS BLOB),-3)=CAST('…' AS BLOB) THEN 1 ELSE 0 END AS reply_truncated
        FROM topic_matches m JOIN docs d ON d.id=m.id
        WHERE d.anchor IN (SELECT value FROM json_each(?)) GROUP BY d.id
      ), ordered AS (
        SELECT *,COUNT(*) OVER (PARTITION BY anchor) AS hit_count,
          MAX(CASE WHEN kind IN ('reply','final') AND (session_id IS NULL OR session_id NOT IN (SELECT value FROM json_each(?))) THEN 1 ELSE 0 END)
            OVER (PARTITION BY anchor) AS missing,
          MAX(reply_truncated) OVER (PARTITION BY anchor) AS any_truncated,
          ROW_NUMBER() OVER (PARTITION BY anchor ORDER BY score DESC,whole DESC,COALESCE(time_ms,0) DESC,
            CASE kind WHEN 'final' THEN 0 WHEN 'group' THEN 1 WHEN 'inbound' THEN 2 WHEN 'reply' THEN 3 ELSE 4 END,id) AS position
        FROM scored
      ) SELECT id,anchor,hit_count,missing,any_truncated AS reply_truncated,position FROM ordered WHERE position<=? ORDER BY anchor,position`)
        .all(anchors,knownSessions,request.hits);
      const schema = z.object({ id: z.number(), anchor: z.string(), hit_count: z.number(), missing: z.number(), reply_truncated: z.number(), position: z.number() });
      for (const raw of rows) {
        const row = schema.parse(raw);
        const group = hitInfo.get(row.anchor) ?? { count: row.hit_count, notes: { metaMissing: !!row.missing, replyTruncated: !!row.reply_truncated }, ids: [] };
        group.ids.push(row.id); hitInfo.set(row.anchor,group);
      }
    }
    const ids = selected.flatMap(topic => hitInfo.get(topic.anchor)?.ids ?? []);
    const fullDocs = ids.length
      ? db.prepare('SELECT * FROM docs WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ids)).map(raw => docSchema.parse(raw))
      : [];
    const fullByAnchor = new Map<string, TopicDocument[]>();
    for (const doc of fullDocs) {
      const group = fullByAnchor.get(doc.anchor);
      if (group) group.push(doc); else fullByAnchor.set(doc.anchor, [doc]);
    }
    const relatedByAnchor = collectDocumentRelatedSessionIds(db, fullDocs);
    const resolvedTopics = selected.map(({ anchor }) =>
      resolveTopicSessions(anchor, sessions, fullByAnchor.get(anchor) ?? [], relatedByAnchor.get(anchor) ?? new Set()));
    const probes = loadSummaryProbes(db, resolvedTopics);
    const preferredTag = request.tag ? { tag: request.tag, exact: request.exactTag } : undefined;
    const results: TopicResult[] = resolvedTopics.map(resolved => {
      const { anchor } = resolved;
      const info = hitInfo.get(anchor) ?? { count: 0, notes: { metaMissing: false, replyTruncated: false }, ids: [] };
      const topic = summary(resolved, bots, info.notes, probes, preferredTag);
      const byId = new Map((fullByAnchor.get(anchor) ?? []).map(doc => [doc.id, doc]));
      const hits = info.ids.map(id => byId.get(id)!).filter(Boolean);
      return { ...topic,hits: { count: info.count,items: hits.map(doc => ({
        kind: doc.kind,messageId: doc.message_id ?? undefined,senderType: doc.sender_type ?? undefined,time: doc.time_ms,
        snippet: topicSnippet(doc.text,request.terms),bot: doc.sender_type === 'bot'
          ? bots.find(bot => bot.larkAppId === doc.lark_app_id)?.name ?? doc.lark_app_id ?? undefined : undefined,
      })) } };
    });
    return { query: request.query,results,truncated: ranked.length > request.limit };
  } finally { db.close(); }
}

export function listRelatedTopicsByTag(dataDir: string, input: Omit<SearchRequest, 'query'>,
  providedBots?: readonly BotDisplay[], options: TopicSearchOptions = {}): TopicSummary[] {
  return searchTopics(dataDir, { ...input, query: '' }, providedBots, options).results.map(result => {
    const { hits: _hits, ...topic } = result;
    return topic;
  });
}

export function showTopic(dataDir: string, target: string, limit = 200, providedBots?: readonly BotDisplay[]): {
  topic: TopicSummary; documents: TopicDocument[]; truncated: boolean;
} | undefined {
  if (!target || !Number.isInteger(limit) || limit < 1 || limit > 2000) throw new TopicQueryError('invalid_topic_show_arguments');
  const db = openTopicIndex(dataDir,{ readOnly: true });
  try {
    const direct = db.prepare('SELECT anchor FROM docs WHERE anchor=? LIMIT 1').get(target);
    const found = direct ?? db.prepare('SELECT anchor FROM docs WHERE message_id=? AND message_id IS NOT NULL ORDER BY anchor LIMIT 1').get(target);
    if (!found) return undefined;
    const anchor = z.object({ anchor: z.string() }).parse(found).anchor;
    const rows = hydrateDocumentRelations(db, db.prepare(`SELECT * FROM docs WHERE anchor=? ORDER BY time_ms,
      CASE kind WHEN 'final' THEN 0 WHEN 'group' THEN 1 WHEN 'inbound' THEN 2 WHEN 'reply' THEN 3 ELSE 4 END,id LIMIT ?`)
      .all(anchor,limit+1).map(raw => docSchema.parse(raw)));
    const sessions = indexSessions(readTopicSessions(dataDir).sessions);
    const notes = {
      metaMissing: rows.some(doc => missingHitSession(doc, sessions)),
      replyTruncated: rows.some(doc => doc.kind === 'reply' && doc.text.endsWith('…')),
    };
    const resolved = resolveTopicSessions(anchor, sessions, rows);
    const probes = loadSummaryProbes(db, [resolved]);
    return { topic: summary(resolved, configuredBots(providedBots), notes, probes),
      documents: rows.slice(0,limit),truncated: rows.length > limit };
  } finally { db.close(); }
}

export { TopicIndexError };
