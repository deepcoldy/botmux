import { z } from 'zod';
import { loadBotConfigs, type BotConfig } from '../../bot-registry.js';
import type { Session } from '../../types.js';
import { isNativeTopicId } from '../../core/native-topic-id.js';
import { chatAppLink, threadAppLink } from '../../im/lark/lark-hosts.js';
import { docSchema, entryKindSchema, kindPriority, timeMs, type TopicDocument } from './documents.js';
import { collectDocumentRelatedSessionIds, hydrateDocumentRelations, openTopicIndex, TopicIndexError, normalizeTopicTagPath, topicTagPrefixes } from './index-store.js';
import { readTopicSessions, sessionQueueAnchor } from './sources.js';
import type { DatabaseSyncLike } from '../sqlite-compat.js';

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
  const query = raw.trim().replace(/\s+/g,' ');
  if (query.length > 200) throw new TopicQueryError('invalid_topic_query_length');
  const tag = value.tag === undefined ? undefined : normalizeTopicTagPath(value.tag);
  if (value.tag !== undefined && !tag) throw new TopicQueryError('invalid_topic_tag');
  if (!query && !tag) throw new TopicQueryError('topic_search_requires_query_or_tag');
  if (value.exactTag && !tag) throw new TopicQueryError('exact_tag_requires_tag');
  const excludeAnchor = value.excludeAnchor?.trim();
  if (value.excludeAnchor !== undefined && (!excludeAnchor || /[\u0000-\u001f\u007f-\u009f]/.test(excludeAnchor))) {
    throw new TopicQueryError('invalid_topic_exclude_anchor');
  }
  const since = value.since === undefined ? undefined : timeMs(value.since);
  const until = value.until === undefined ? undefined : timeMs(value.until);
  if (since === null || until === null || (since !== undefined && until !== undefined && since > until)) throw new TopicQueryError('invalid_topic_time_range');
  return { query, terms: query ? [...new Set(query.split(' '))] : [], tag, exactTag: value.exactTag === true,
    excludeAnchor, limit: value.limit, hits: value.hits, since, until, bot: value.bot };
}
export function topicSnippet(text: string, terms: readonly string[]): string {
  const compact = text.replace(/\s+/g,' ').trim();
  const points = Array.from(compact);
  if (points.length <= 160) return compact;
  const lower = compact.toLowerCase();
  let index = -1;
  for (const term of terms) { index = lower.indexOf(term.toLowerCase()); if (index >= 0) break; }
  const center = index < 0 ? 0 : Array.from(compact.slice(0,index)).length;
  let start = Math.max(0,center-79);
  const end = Math.min(points.length,start+158);
  start = Math.max(0,end-158);
  return `${start ? '…' : ''}${points.slice(start,end).join('')}${end < points.length ? '…' : ''}`;
}
function configuredBots(provided?: readonly BotDisplay[]): readonly BotDisplay[] {
  if (provided) return provided;
  try { return loadBotConfigs(); } catch { return []; }
}
interface MatchingHit {
  id: number;
  anchor: string;
  kind: TopicDocument['kind'];
  time_ms: number | null;
  session_id: string | null;
  reply_truncated: number;
}
function parseHit(raw: unknown): MatchingHit {
  if (raw === null || typeof raw !== 'object' || !('id' in raw)
    || typeof raw.id !== 'number' || !Number.isFinite(raw.id)) throw new Error('invalid_topic_hit.id');
  if (!('anchor' in raw) || typeof raw.anchor !== 'string') throw new Error('invalid_topic_hit.anchor');
  const kind = 'kind' in raw ? entryKindSchema.options.find(kind => kind === raw.kind) : undefined;
  if (kind === undefined) throw new Error('invalid_topic_hit.kind');
  if (!('time_ms' in raw) || (raw.time_ms !== null
    && (typeof raw.time_ms !== 'number' || !Number.isFinite(raw.time_ms)))) throw new Error('invalid_topic_hit.time_ms');
  if (!('session_id' in raw) || (raw.session_id !== null && typeof raw.session_id !== 'string')) {
    throw new Error('invalid_topic_hit.session_id');
  }
  if (!('reply_truncated' in raw) || typeof raw.reply_truncated !== 'number' || !Number.isFinite(raw.reply_truncated)) {
    throw new Error('invalid_topic_hit.reply_truncated');
  }
  return { id: raw.id, anchor: raw.anchor, kind, time_ms: raw.time_ms,
    session_id: raw.session_id, reply_truncated: raw.reply_truncated };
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
function compareHits(a: Pick<TopicDocument, 'id' | 'kind' | 'time_ms'>, b: Pick<TopicDocument, 'id' | 'kind' | 'time_ms'>): number {
  return (b.time_ms ?? 0)-(a.time_ms ?? 0) || kindPriority(a.kind)-kindPriority(b.kind) || a.id-b.id;
}
function missingHitSession(hit: Pick<TopicDocument, 'kind' | 'session_id'>, sessions: SessionIndex): boolean {
  return (hit.kind === 'reply' || hit.kind === 'final')
    && (hit.session_id === null || !sessions.ids.has(hit.session_id));
}
function summary(db: DatabaseSyncLike, anchor: string, sessionIndex: SessionIndex, bots: readonly BotDisplay[], hitNotes: HitNotes,
  documents: readonly TopicDocument[], preferredTag?: { tag: string; exact: boolean },
  relatedSessionIds?: ReadonlySet<string>): TopicSummary {
  const sessions = sessionIndex.byAnchor.get(anchor) ?? [];
  const physicalIds = new Set(sessions.map(session => session.sessionId));
  const relatedIds = relatedSessionIds ?? new Set(documents.flatMap(doc => doc.related_session_ids ?? []));
  const relatedSessions = [...relatedIds].map(id => sessionIndex.byId.get(id)).filter((session): session is Session => !!session)
    .filter(session => !physicalIds.has(session.sessionId))
    .sort((a,b) => (timeMs(b.lastMessageAt ?? b.createdAt) ?? 0)-(timeMs(a.lastMessageAt ?? a.createdAt) ?? 0) || a.sessionId.localeCompare(b.sessionId));
  const displaySessions = sessions.length ? sessions : relatedSessions;
  const representative = displaySessions[0];
  const scope = representative?.scope ?? (anchor.startsWith('oc_') ? 'chat' : 'thread');
  const chatId = representative?.chatId ?? (scope === 'chat' ? anchor : null);
  const bot = bots.find(item => item.larkAppId === representative?.larkAppId);
  const threadId = representative?.larkThreadId;
  const earliest = representative ? undefined : db.prepare("SELECT text FROM docs WHERE anchor=? AND kind='inbound' ORDER BY time_ms,id LIMIT 1").get(anchor);
  const title = representative?.title || (earliest ? z.object({ text: z.string() }).parse(earliest).text : anchor);
  const notes: string[] = [];
  if (!displaySessions.length || hitNotes.metaMissing) notes.push('meta_missing');
  const closed = displaySessions.length > 0 && displaySessions.every(session => session.status === 'closed');
  if (closed && !db.prepare("SELECT 1 FROM docs WHERE anchor=? AND (kind IN ('reply','final') OR (kind='group' AND sender_type IN ('bot','app'))) LIMIT 1").get(anchor)) {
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
  /** Maximum light rows materialized per term; excess rows mark the result truncated. */
  candidateLimit?: number;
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
  const params: unknown[] = [tag];
  let sql = `SELECT DISTINCT anchor,session_id FROM topic_tags WHERE ${exactTag ? 'tag_path' : 'tag_prefix'}=?`;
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
  const candidateLimit = options.candidateLimit ?? 10_000;
  if (!Number.isInteger(candidateLimit) || candidateLimit < 1 || candidateLimit > 100_000) {
    throw new TopicQueryError('invalid_topic_candidate_limit');
  }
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
  let candidateTruncated = false;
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
    const long = request.terms.filter(term => Array.from(term).length >= 3);
    const short = request.terms.filter(term => Array.from(term).length < 3);
    const matching = new Map<string, { terms: Set<string>; docs: Map<number, MatchingHit> }>();
    if (!request.terms.length) {
      for (const anchor of effectiveAnchors ?? []) matching.set(anchor, { terms: new Set(), docs: new Map() });
    }
    let candidates: Set<string> | undefined;
    // Byte suffix comparison preserves endsWith semantics even with embedded NULs.
    const columns = `d.id,d.anchor,d.kind,d.time_ms,d.session_id,
      CASE WHEN d.kind='reply' THEN substr(CAST(d.text AS BLOB),-3)=CAST('…' AS BLOB) ELSE 0 END AS reply_truncated`;
    for (const term of [...long,...short]) {
      const isLong = Array.from(term).length >= 3;
      const params: unknown[] = [isLong ? `"${term.replace(/"/g,'""')}"` : `%${term.replace(/[\\%_]/g,'\\$&')}%`];
      let sql = isLong ? `SELECT ${columns} FROM docs d JOIN docs_fts ON docs_fts.rowid=d.id WHERE docs_fts MATCH ?`
        : `SELECT ${columns} FROM docs d WHERE d.text LIKE ? ESCAPE '\\'`;
      if (allowedAnchors) { sql += ' AND d.anchor IN (SELECT value FROM json_each(?))'; params.push(allowedAnchors); }
      if (request.excludeAnchor) { sql += ' AND d.anchor <> ?'; params.push(request.excludeAnchor); }
      if (request.since !== undefined) { sql += ' AND d.time_ms>=?'; params.push(request.since); }
      if (request.until !== undefined) { sql += ' AND d.time_ms<=?'; params.push(request.until); }
      if (!isLong && candidates) { sql += ' AND d.anchor IN (SELECT value FROM json_each(?))'; params.push(JSON.stringify([...candidates])); }
      sql += ` ORDER BY d.time_ms DESC,CASE d.kind WHEN 'final' THEN 0 WHEN 'group' THEN 1 WHEN 'inbound' THEN 2 WHEN 'reply' THEN 3 ELSE 4 END,d.id LIMIT ?`;
      params.push(candidateLimit + 1);
      const selectedRows = db.prepare(sql).all(...params);
      if (selectedRows.length > candidateLimit) candidateTruncated = true;
      const rows = selectedRows.slice(0,candidateLimit);
      const anchors = new Set<string>();
      for (const raw of rows) {
        const doc = parseHit(raw);
        anchors.add(doc.anchor);
        let group = matching.get(doc.anchor);
        if (!group) { group = { terms: new Set(),docs: new Map() }; matching.set(doc.anchor,group); }
        group.terms.add(term); group.docs.set(doc.id,doc);
      }
      if (isLong) candidates = candidates ? new Set([...candidates].filter(anchor => anchors.has(anchor))) : anchors;
    }
    const sessions = indexSessions(request.tag ? scopedSessions : allSessions);
    const bots = configuredBots(providedBots);
    const botApps = new Set(bots.filter(bot => bot.name === request.bot).map(bot => bot.larkAppId));
    const ranked: Array<{ anchor: string; docs: MatchingHit[]; lastActiveAt: number; notes: HitNotes }> = [];
    for (const [anchor,group] of matching) {
      if (effectiveAnchors && !effectiveAnchors.has(anchor)) continue;
      // Final gate for every query shape (notably keyword-only searches, where
      // effectiveAnchors is undefined and the SQL clause above is the other half).
      if (request.excludeAnchor && anchor === request.excludeAnchor) continue;
      if (group.terms.size !== request.terms.length) continue;
      const topicSessions = sessions.byAnchor.get(anchor) ?? [];
      if (!request.terms.length) {
        const activeAt = lastActiveAt(topicSessions);
        if ((request.since !== undefined && activeAt < request.since)
          || (request.until !== undefined && activeAt > request.until)) continue;
      }
      if (request.bot && !topicSessions.some(session => session.larkAppId === request.bot
        || (session.larkAppId !== undefined && botApps.has(session.larkAppId)))) continue;
      const docs = [...group.docs.values()].sort(compareHits);
      ranked.push({ anchor, docs, lastActiveAt: lastActiveAt(topicSessions), notes: {
        metaMissing: docs.some(doc => missingHitSession(doc, sessions)),
        replyTruncated: docs.some(doc => doc.reply_truncated !== 0),
      } });
    }
    ranked.sort((a,b) => (b.docs[0]?.time_ms ?? 0)-(a.docs[0]?.time_ms ?? 0)
      || b.lastActiveAt-a.lastActiveAt || a.anchor.localeCompare(b.anchor));
    const selected = ranked.slice(0,request.limit);
    const ids = selected.flatMap(topic => topic.docs.slice(0,request.hits).map(doc => doc.id));
    const fullDocs = ids.length
      ? db.prepare('SELECT * FROM docs WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ids)).map(raw => docSchema.parse(raw))
      : [];
    const fullByAnchor = new Map<string, TopicDocument[]>();
    for (const doc of fullDocs) {
      const group = fullByAnchor.get(doc.anchor);
      if (group) group.push(doc); else fullByAnchor.set(doc.anchor, [doc]);
    }
    const relatedByAnchor = collectDocumentRelatedSessionIds(db, fullDocs);
    const results: TopicResult[] = selected.map(({ anchor, docs, notes }) => {
      const topic = summary(db,anchor,sessions,bots,notes,fullByAnchor.get(anchor) ?? [],
        request.tag ? { tag: request.tag, exact: request.exactTag } : undefined,
        relatedByAnchor.get(anchor) ?? new Set());
      const hits = (fullByAnchor.get(anchor) ?? []).sort(compareHits);
      return { ...topic,hits: { count: docs.length,items: hits.map(doc => ({
        kind: doc.kind,messageId: doc.message_id ?? undefined,senderType: doc.sender_type ?? undefined,time: doc.time_ms,
        snippet: topicSnippet(doc.text,request.terms),bot: doc.sender_type === 'bot'
          ? bots.find(bot => bot.larkAppId === doc.lark_app_id)?.name ?? doc.lark_app_id ?? undefined : undefined,
      })) } };
    });
    return { query: request.query,results,truncated: candidateTruncated || ranked.length > request.limit };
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
    const found = direct ?? db.prepare('SELECT anchor FROM docs WHERE message_id=? ORDER BY anchor LIMIT 1').get(target);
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
    return { topic: summary(db,anchor,sessions,configuredBots(providedBots),notes,rows),
      documents: rows.slice(0,limit),truncated: rows.length > limit };
  } finally { db.close(); }
}

export { TopicIndexError };
