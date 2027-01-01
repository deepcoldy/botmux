import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import { isNativeTopicId } from '../../core/native-topic-id.js';
import { readDeferredTopicBinding, type DeferredTopicBinding } from '../../core/deferred-topic-binding.js';
import { parseScheduledTurnId } from '../../core/scheduled-turn-id.js';
import { chatAppLink, threadAppLink } from '../../im/lark/lark-hosts.js';
import type { BotConfig } from '../../bot-registry.js';
import type { Session } from '../../types.js';
import { listUnmigratedAppIds } from '../session-store.js';
import { openDatabaseSyncOrThrow } from '../sqlite-compat.js';
import { timeMs } from './documents.js';
import { openTopicIndex } from './index-store.js';
import { readOutputJournalPage, type OutputCursor, type OutputPagePosition } from './output-journal.js';
import { configuredBots, TopicQueryError } from './query.js';
import { enumerateSources, sessionQueueAnchor } from './sources.js';

export const RECENT_TOPICS_DEFAULT_LIMIT = 30;
export const RECENT_TOPICS_MAX_LIMIT = 100;
const TITLE_MAX_CHARS = 80;

export interface RecentTopic {
  anchor: string; scope: 'chat' | 'thread'; chatId: string; chatName: string | null;
  title: string; link: string; lastUpdatedAt: number;
  lastUpdateSource: 'human' | 'bot' | 'unknown';
  /** Present only when --exclude-scheduled checked this message's send marker. */
  scheduledStatusUnknown?: boolean;
  status: 'open' | 'closed';
}
export interface RecentTopicsSummary {
  scope: 'local_machine'; totalTopics: number; shownTopics: number;
  earliestRecordAt: number | null; hiddenPrivateTopics: number; topicsWithoutSession: number;
  /** Counts displayed topics, after the limit; the total covers all matching topics. */
  unknownTurnIdTopics?: number; unknownTurnIdTopicsTotal?: number;
  notes: string[];
}
export interface RecentTopicsResult { results: RecentTopic[]; summary: RecentTopicsSummary }
export interface RecentTopicsRequest { limit?: number; includePrivate?: boolean; excludeScheduled?: boolean;
  since?: string | number; until?: string | number; chatId?: string }

/** Never follows a marker symlink, and ignores the last incomplete line. */
function readScheduledMarkers(dataDir: string): { scheduled: Set<string>; unknown: Set<string>; notes: string[] } {
  const files = enumerateSources(dataDir, 'turn_sends');
  const scheduled = new Set<string>(); const known = new Set<string>(); const unknown = new Set<string>();
  let unreadable = files.skipped; let malformed = 0;
  for (const file of files.files) {
    let fd: number | undefined; let content: string;
    try {
      fd = openSync(file.path, constants.O_RDONLY | constants.O_NOFOLLOW);
      if (!fstatSync(fd).isFile()) throw new Error('not a regular file');
      content = readFileSync(fd, 'utf8');
    } catch { unreadable++; continue; }
    finally { if (fd !== undefined) closeSync(fd); }
    const lines = content.split('\n'); lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const value: unknown = JSON.parse(line);
        const row = z.object({ messageId: z.string().nullish(), turnId: z.string().nullish() }).parse(value);
        if (!row.messageId) continue;
        if (!row.turnId) unknown.add(row.messageId);
        else if (parseScheduledTurnId(row.turnId)) { scheduled.add(row.messageId); known.add(row.messageId); }
        else known.add(row.messageId);
      } catch { malformed++; }
    }
  }
  const journals = enumerateSources(dataDir, 'output_journal');
  unreadable += journals.skipped;
  for (const journal of journals.files) {
    let after: OutputCursor | undefined;
    let pageAfter: OutputPagePosition | undefined;
    while (true) {
      const page = readOutputJournalPage(journal.path, after, pageAfter);
      malformed += page.malformedLines;
      if (page.status !== 'ready' && page.status !== 'empty') { unreadable++; break; }
      for (const change of page.changes) {
        if (change.kind !== 'upsert' || !change.value.messageId) continue;
        known.add(change.value.messageId);
        if (parseScheduledTurnId(change.value.turnId)) scheduled.add(change.value.messageId);
      }
      if (!page.hasMore) break;
      if (!page.nextPage) { unreadable++; break; }
      after = page.cursor ?? after;
      pageAfter = page.nextPage;
    }
  }
  for (const id of known) unknown.delete(id);
  const notes: string[] = [];
  if (unreadable) notes.push(`send_markers_unreadable:${unreadable}`);
  if (malformed) notes.push(`send_markers_malformed:${malformed}`);
  return { scheduled, unknown, notes };
}

function displayTitle(value: string): string {
  const points = Array.from(value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim());
  return points.length <= TITLE_MAX_CHARS ? points.join('') : `${points.slice(0, TITLE_MAX_CHARS - 1).join('')}…`;
}

/** Reuse the source enumeration, but open sessions strictly read-only. */
function readSessions(dataDir: string): { sessions: Session[]; notes: string[] } {
  const sources = enumerateSources(dataDir, 'session_store');
  const sessions: Session[] = [];
  let unreadable = sources.skipped; let malformed = 0;
  const sessionRow = z.object({ sessionId: z.string().min(1), chatId: z.string().min(1),
    rootMessageId: z.string(), title: z.string(), status: z.string() }).passthrough();
  for (const source of sources.files) {
    let db: ReturnType<typeof openDatabaseSyncOrThrow> | undefined;
    try {
      for (const suffix of ['', '-wal', '-shm']) {
        try { if (!lstatSync(source.path + suffix).isFile()) throw new Error('unsafe session store'); }
        catch (error) { if (!(suffix && error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error; }
      }
      db = openDatabaseSyncOrThrow(source.path, { readOnly: true });
      for (const entry of db.prepare('SELECT row FROM sessions').all()) {
        try {
          const raw = z.object({ row: z.string() }).parse(entry).row;
          const session = sessionRow.parse(JSON.parse(raw)) as unknown as Session;
          sessions.push({ ...session, larkAppId: session.larkAppId ?? source.key });
        } catch { malformed++; }
      }
    } catch { unreadable++; }
    finally { db?.close(); }
  }
  const notes: string[] = [];
  if (unreadable) notes.push(`session_stores_unreadable:${unreadable}`);
  if (malformed) notes.push(`session_rows_malformed:${malformed}`);
  const unmigrated = listUnmigratedAppIds(dataDir).length;
  if (unmigrated) notes.push(`session_stores_unmigrated:${unmigrated}`);
  return { sessions, notes };
}

/** Query indexed documents directly; the search index schema is unchanged. */
export function listRecentTopics(dataDir: string, request: RecentTopicsRequest = {},
  providedBots?: readonly Pick<BotConfig, 'larkAppId' | 'name' | 'brand'>[]): RecentTopicsResult {
  const limit = request.limit ?? RECENT_TOPICS_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > RECENT_TOPICS_MAX_LIMIT) throw new TopicQueryError(`limit 为 1..${RECENT_TOPICS_MAX_LIMIT}`);
  const since = request.since === undefined ? undefined : timeMs(request.since);
  const until = request.until === undefined ? undefined : timeMs(request.until);
  if (since === null || until === null || (since !== undefined && until !== undefined && since > until)) throw new TopicQueryError('invalid_topic_time_range');
  const markers = request.excludeScheduled ? readScheduledMarkers(dataDir) : { scheduled: new Set<string>(), unknown: new Set<string>(), notes: [] };
  const store = readSessions(dataDir);
  const byAnchor = new Map<string, Session[]>();
  const deferredBindings = new Map<string, DeferredTopicBinding>();
  for (const session of store.sessions) {
    const run = session.deferredScheduleRun;
    const binding = run ? readDeferredTopicBinding(dataDir, session.sessionId) : undefined;
    const matchingBinding = run && binding && binding.turnId === run.turnId && binding.routingAnchor === run.routingAnchor
      && binding.chatId === session.chatId && binding.larkAppId === session.larkAppId ? binding : undefined;
    if (matchingBinding) deferredBindings.set(session.sessionId, matchingBinding);
    // Materialized new-topic runs retain their virtual queue anchor, while
    // replies/finals carry the binding's real root as an explicit target.
    const anchors = new Set([sessionQueueAnchor(session), ...(matchingBinding ? [matchingBinding.rootMessageId] : [])]);
    for (const anchor of anchors) {
      const group = byAnchor.get(anchor);
      if (group) group.push(session); else byAnchor.set(anchor, [session]);
    }
  }
  const rowSchema = z.object({ anchor: z.string(), message_id: z.string().nullable(), kind: z.string(),
    sender_type: z.string().nullable(), time_ms: z.number() });
  const db = openTopicIndex(dataDir, { readOnly: true });
  const latest = new Map<string, z.infer<typeof rowSchema>>();
  let earliestRecordAt: number | null = null;
  try {
    for (const raw of db.prepare("SELECT anchor,message_id,kind,sender_type,time_ms FROM docs WHERE time_ms IS NOT NULL AND kind != 'title' ORDER BY anchor,time_ms DESC,id").all()) {
      const row = rowSchema.parse(raw);
      // Inbound messages always count, including messages from other bots.
      if (row.kind !== 'inbound' && row.message_id && markers.scheduled.has(row.message_id)) continue;
      earliestRecordAt = earliestRecordAt === null ? row.time_ms : Math.min(earliestRecordAt, row.time_ms);
      if ((since !== undefined && row.time_ms < since) || (until !== undefined && row.time_ms > until)) continue;
      if (!latest.has(row.anchor)) latest.set(row.anchor, row);
    }
  } finally { db.close(); }
  const bots = configuredBots(providedBots);
  const topics: RecentTopic[] = [];
  let hiddenPrivateTopics = 0; let topicsWithoutSession = 0;
  for (const [anchor, row] of latest) {
    const sessions = byAnchor.get(anchor);
    if (!sessions?.length) { topicsWithoutSession++; continue; }
    if (request.chatId && !sessions.some(session => session.chatId === request.chatId)) continue;
    if (!request.includePrivate && sessions.some(session => session.chatType !== 'group')) { hiddenPrivateTopics++; continue; }
    const session = [...sessions].sort((a, b) =>
      (timeMs(b.lastMessageAt ?? b.createdAt) ?? 0) - (timeMs(a.lastMessageAt ?? a.createdAt) ?? 0)
      || a.sessionId.localeCompare(b.sessionId))[0];
    const bot = bots.find(item => item.larkAppId === session.larkAppId);
    const binding = sessions.map(item => deferredBindings.get(item.sessionId))
      .find(candidate => candidate?.rootMessageId === anchor);
    const scope = binding ? 'thread' : session.scope ?? 'thread';
    const threadId = binding?.threadId ?? sessions.map(item => item.larkThreadId).find(isNativeTopicId);
    const source: RecentTopic['lastUpdateSource'] = row.sender_type === 'user' ? 'human'
      : row.kind === 'reply' || row.kind === 'final' || ['bot', 'app'].includes(row.sender_type ?? '') ? 'bot' : 'unknown';
    topics.push({ anchor, scope, chatId: session.chatId,
      chatName: sessions.map(item => item.chatDisplayName).find(Boolean) ?? null,
      title: displayTitle(session.title) || anchor,
      link: scope === 'thread' && threadId ? threadAppLink(session.chatId, threadId, bot?.brand) : chatAppLink(session.chatId, bot?.brand),
      lastUpdatedAt: row.time_ms, lastUpdateSource: source,
      ...(request.excludeScheduled && row.kind !== 'inbound' && row.message_id && markers.unknown.has(row.message_id) ? { scheduledStatusUnknown: true } : {}),
      status: sessions.every(item => item.status === 'closed') ? 'closed' : 'open' });
  }
  topics.sort((a, b) => b.lastUpdatedAt - a.lastUpdatedAt || a.anchor.localeCompare(b.anchor));
  const results = topics.slice(0, limit);
  return { results, summary: { scope: 'local_machine', totalTopics: topics.length, shownTopics: results.length,
    earliestRecordAt, hiddenPrivateTopics, topicsWithoutSession,
    ...(request.excludeScheduled ? { unknownTurnIdTopics: results.filter(t => t.scheduledStatusUnknown).length,
      unknownTurnIdTopicsTotal: topics.filter(t => t.scheduledStatusUnknown).length } : {}),
    notes: [...store.notes, ...markers.notes] } };
}

export async function fillChatNames(topics: RecentTopic[], resolve: (chatId: string) => Promise<string | null>): Promise<number> {
  const known = new Map(topics.filter(topic => topic.chatName).map(topic => [topic.chatId, topic.chatName!]));
  for (const topic of topics) topic.chatName ??= known.get(topic.chatId) ?? null;
  const missing = [...new Set(topics.filter(topic => !topic.chatName).map(topic => topic.chatId))];
  const names = new Map(await Promise.all(missing.map(async chatId => {
    try { return [chatId, await resolve(chatId)] as const; } catch { return [chatId, null] as const; }
  })));
  for (const topic of topics) topic.chatName ??= names.get(topic.chatId) ?? null;
  return [...names.values()].filter(name => name === null).length;
}
