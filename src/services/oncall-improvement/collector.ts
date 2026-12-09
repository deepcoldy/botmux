import { scrubSecrets } from '../insight/scrub.js';
import { buildSafeInsightConversation } from '../insight/report.js';
import { evaluateOwnerGroupFollowFilter, type OwnerGroupFollowConfig } from '../owner-group-follow-policy.js';
import { listOwnerFollowChatItems, ownerFollowChatPages } from '../owner-group-follow-runtime.js';
import type { ProtectedResultStore } from '../protected-result-store.js';
import type { Session } from '../../types.js';
import { sha256, type EvidenceRef, type ImprovementCoverage } from './store.js';

export type Evidence = EvidenceRef & { text: string; context?: true };
export type ReadLark = (resource: 'messages' | 'message' | 'chats', parameters: URLSearchParams) => Promise<any>;
const groupId = /^oc_[\w-]+$/;
const messageId = /^om_[\w-]+$/;
const threadId = /^omt_[\w-]+$/;

/**
 * The improvement expansion only fills a 24-chat evidence budget and its read
 * calls carry a short per-request timeout, so its group traversal keeps the
 * historical 100-page bound: a huge retained-chat history must not turn a
 * scheduled analysis into a full-history scan. A bound exhaustion fails the
 * expansion only (the caller records expansion_list_unavailable and keeps the
 * bound Oncall groups). The owner-group-follow baseline uses the much higher
 * OWNER_FOLLOW_CHAT_PAGE_LIMIT instead.
 */
export const IMPROVEMENT_CHAT_EXPANSION_PAGE_LIMIT = 100;

export function evidenceText(raw: string): string {
  const cleaned = raw
    .replace(/<attachments\b[^>]*>[\s\S]*?<\/attachments>/gi, '')
    .replace(/\[(?:image|file|attachment|card):[^\]]*\]/gi, '')
    .replace(/\b(?:Bearer|Basic)\s+[\w.+/=:-]{8,}/gi, '[redacted]')
    .replace(/\b(?:u|t|sk)-(?:[\w-]{12,})\b/g, '[redacted]');
  return scrubSecrets(cleaned).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, 1200);
}

function messageText(message: any): string {
  if (message.deleted || !['text', 'post'].includes(message.msg_type) || typeof message.body?.content !== 'string'
    || message.body.content.length > 40_000) return '';
  try {
    const body = JSON.parse(message.body.content);
    if (message.msg_type === 'text') return typeof body.text === 'string' ? body.text : '';
    const post = body.content ? body : body.zh_cn ?? body.en_us;
    if (!Array.isArray(post?.content)) return '';
    return post.content.flatMap((line: unknown) => Array.isArray(line) ? line.flatMap(part =>
      part?.tag === 'text' && typeof part.text === 'string' ? [part.text] : []) : []).join(' ');
  } catch { return ''; }
}

function isSessionInScope(session: Session, appId: string, owner: string): boolean {
  if (session.larkAppId !== appId) return false;
  if (session.assistantOwnerOpenId && session.assistantOwnerOpenId !== owner) return false;
  const principal = session.assistantOwnerOpenId ?? session.ownerOpenId;
  if (session.chatType !== 'group' || session.headless && !session.headless.boundChatId) return principal === owner;
  return true;
}

function sessionConversation(session: Session, from: number, to: number) {
  return buildSafeInsightConversation({ sessionId: session.sessionId, larkAppId: session.larkAppId,
    cliId: session.cliLaunchSnapshot?.cliId ?? session.cliId, cliSessionId: session.cliSessionId, cwd: session.workingDir },
  { limit: 100, activityWindow: { from, to, contextTurns: 2 } });
}

export type ImprovementExpansion = OwnerGroupFollowConfig | { kind: 'all'; excludeChatIds?: string[] };

export async function* improvementChatCandidates(
  groups: string[], expansion: ImprovementExpansion | undefined, read: ReadLark, signal: AbortSignal,
  onExpansionFailure: () => void, onTruncation?: () => void,
): AsyncGenerator<[chatId: string, source: 'oncall' | 'expansion']> {
  const seen = new Set(groups.filter(id => groupId.test(id)));
  const limit = 24;
  let remaining = limit;
  for (const chatId of seen) {
    if (remaining === 0) { onTruncation?.(); return; }
    remaining--;
    yield [chatId, 'oncall'];
  }
  if (!expansion || (!('kind' in expansion) && !expansion.includeRules?.length)) return;
  // A readiness probe can stop without enumerating expansion once the cap is met.
  if (!remaining && !onTruncation) return;
  const broad = 'kind' in expansion;
  const page = (cursor?: string) => {
    signal.throwIfAborted();
    return read('chats', new URLSearchParams({ page_size: '100', ...(broad ? { sort_type: 'ByActiveTimeDesc' } : {}), ...(cursor ? { page_token: cursor } : {}) }));
  };
  try {
    if (broad) {
      if (!remaining) { onTruncation?.(); return; }
      const excluded = new Set(expansion.excludeChatIds);
      for await (const { chats, hasMore } of ownerFollowChatPages(page, {
        maxPages: IMPROVEMENT_CHAT_EXPANSION_PAGE_LIMIT, signal,
      })) {
        signal.throwIfAborted();
        const eligible = chats.filter(chat => !seen.has(chat.chatId) && !excluded.has(chat.chatId));
        const picked = eligible.slice(0, remaining);
        remaining -= picked.length;
        for (const chat of picked) yield [chat.chatId, 'expansion'];
        if (!remaining) {
          if (hasMore || eligible.length > picked.length) onTruncation?.();
          return;
        }
      }
      return;
    }
    for (const chat of await listOwnerFollowChatItems(page, {
      maxPages: IMPROVEMENT_CHAT_EXPANSION_PAGE_LIMIT, signal,
    })) {
      if (seen.has(chat.chatId) || !evaluateOwnerGroupFollowFilter(expansion, chat).matched) continue;
      if (remaining === 0) { onTruncation?.(); return; }
      remaining--;
      yield [chat.chatId, 'expansion'];
    }
  } catch {
    signal.throwIfAborted();
    onExpansionFailure();
  }
}

export async function collectImprovementEvidence(input: {
  appId: string; owner: string; from: number; to: number; groups: string[]; sessions: Session[];
  expansion?: ImprovementExpansion; read: ReadLark; signal: AbortSignal;
  protection: Pick<ProtectedResultStore, 'redactMessage' | 'sessionHasProtection'>;
  conversation?: typeof sessionConversation;
}): Promise<{ evidence: Evidence[]; coverage: ImprovementCoverage }> {
  const coverage: ImprovementCoverage = { chatsRead: 0, chatsSkipped: [], sessionsRead: 0, sessionsSkipped: 0, truncated: false };
  const evidence: Evidence[] = [];
  const seen = new Set<string>();
  let bytes = 0;
  function add(ref: Omit<EvidenceRef, 'id'>, identity: string, raw: string, context?: true) {
    const text = evidenceText(raw);
    if (!text || seen.has(identity)) return;
    bytes += Buffer.byteLength(text);
    if (evidence.length >= 100 || bytes > 52_000) { coverage.truncated = true; return; }
    seen.add(identity);
    evidence.push({ ...ref, id: sha256(identity).slice(0, 24), text, ...(context ? { context } : {}) });
  }
  const chats = new Map<string, EvidenceRef['source']>();
  for await (const [chatId, source] of improvementChatCandidates(input.groups, input.expansion, input.read, input.signal,
    () => coverage.chatsSkipped.push({ chatId: '', reason: 'expansion_list_unavailable' }),
    () => { coverage.truncated = true; })) {
    chats.set(chatId, source);
  }
  // Reserve evidence budget for local turns even when a chat is very busy.
  const sessions = input.sessions.filter(s => isSessionInScope(s, input.appId, input.owner))
    .sort((a, b) => (b.lastMessageAt ?? b.createdAt ?? '').localeCompare(a.lastMessageAt ?? a.createdAt ?? ''));
  if (sessions.length > 150) coverage.truncated = true;
  for (const session of sessions.slice(0, 150)) {
    input.signal.throwIfAborted();
    // A local transcript can contain the same result as a protected delivery.
    try {
      if (session.protectedResults === true || input.protection.sessionHasProtection(input.appId, session.sessionId)) { coverage.sessionsSkipped++; continue; }
    } catch { coverage.sessionsSkipped++; continue; }
    const result = (input.conversation ?? sessionConversation)(session, input.from, input.to);
    if (result.status !== 'ok') { coverage.sessionsSkipped++; continue; }
    if (!result.messages.some(message => (message.turnAtMs ?? 0) >= input.from)) continue;
    coverage.sessionsRead++;
    coverage.truncated ||= result.hasMore;
    for (const message of result.messages.slice(-12)) {
      if (message.turnAtMs === undefined) continue;
      const text = message.role !== 'system' ? message.text
        ?? (message.event?.status === 'error' ? `Tool failure: ${message.event.label.id}` : '') : '';
      add({ source: 'session', at: message.turnAtMs, sessionId: session.sessionId, turnIndex: message.turnIndex },
        `session:${session.sessionId}:${message.id}`, text ?? '', message.turnAtMs < input.from ? true : undefined);
    }
    if (evidence.length >= 45) { coverage.truncated ||= sessions.length > coverage.sessionsRead; break; }
  }

  const oldRoots = new Map<string, string[]>();
  for (const session of sessions) {
    // Today’s replies to an older root may not appear in a chat-level listing.
    if (session.chatType !== 'group' || session.scope === 'chat' || !chats.has(session.chatId)
      || !messageId.test(session.rootMessageId ?? '') || Date.parse(session.createdAt) >= input.from) continue;
    const roots = oldRoots.get(session.chatId) ?? [];
    if (roots.length < 8 && !roots.includes(session.rootMessageId)) {
      roots.push(session.rootMessageId);
      oldRoots.set(session.chatId, roots);
    } else if (!roots.includes(session.rootMessageId)) coverage.truncated = true;
  }

  async function scan(chatId: string, source: EvidenceRef['source'], thread?: string): Promise<string[]> {
    const threads = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 4; page++) {
      input.signal.throwIfAborted();
      const params = new URLSearchParams({ container_id_type: thread ? 'thread' : 'chat',
        container_id: thread ?? chatId, sort_type: 'ByCreateTimeDesc', page_size: '50' });
      if (!thread) {
        params.set('start_time', String(Math.floor(input.from / 1000)));
        params.set('end_time', String(Math.ceil(input.to / 1000)));
      }
      if (cursor) params.set('page_token', cursor);
      const response = await input.read('messages', params);
      if (response.code !== 0 || !Array.isArray(response.data?.items)) throw new Error('history_unavailable');
      let passedWindow = false;
      for (const raw of response.data.items) {
        const item = input.protection.redactMessage(raw, chatId);
        if (!item || (item.chat_id != null && item.chat_id !== chatId) || !messageId.test(item.message_id ?? '')) continue;
        const at = Number(item.create_time);
        if (!Number.isSafeInteger(at)) continue;
        if (at < input.from) { passedWindow = true; continue; }
        if (at > input.to) continue;
        if (!thread && threadId.test(item.thread_id ?? '')) threads.add(item.thread_id);
        add({ source, at, chatId, messageId: item.message_id, ...(threadId.test(item.thread_id ?? thread ?? '') ? { threadId: item.thread_id ?? thread } : {}) }, `message:${chatId}:${item.message_id}`, messageText(item));
      }
      if (passedWindow || response.data.has_more === false) return [...threads];
      cursor = response.data.page_token;
      if (typeof cursor !== 'string' || !cursor || cursors.has(cursor)) throw new Error('history_pagination_invalid');
      cursors.add(cursor);
    }
    coverage.truncated = true;
    return [...threads];
  }
  for (const [chatId, source] of chats) {
    input.signal.throwIfAborted();
    try {
      const threads = new Set(await scan(chatId, source));
      coverage.chatsRead++;
      for (const root of oldRoots.get(chatId) ?? []) {
        if (threads.size >= 8) { coverage.truncated = true; break; }
        try {
          const detail = await input.read('message', new URLSearchParams({ message_id: root }));
          const item = detail?.code === 0 && Array.isArray(detail.data?.items)
            ? detail.data.items.map((raw: unknown) => input.protection.redactMessage(raw, chatId))
              .find((entry: any) => entry?.message_id === root && (entry.chat_id == null || entry.chat_id === chatId)) : undefined;
          if (item && threadId.test(item.thread_id ?? '')) threads.add(item.thread_id);
          else if (!item) throw new Error('thread_root_unavailable');
        } catch {
          input.signal.throwIfAborted();
          if (!coverage.chatsSkipped.some(c => c.chatId === chatId && c.reason === 'thread_root_unavailable')) {
            coverage.chatsSkipped.push({ chatId, reason: 'thread_root_unavailable' });
          }
        }
      }
      if (threads.size > 8) coverage.truncated = true;
      for (const thread of [...threads].slice(0, 8)) {
        try { await scan(chatId, source, thread); }
        catch {
          input.signal.throwIfAborted();
          if (!coverage.chatsSkipped.some(c => c.chatId === chatId && c.reason === 'thread_unavailable')) {
            coverage.chatsSkipped.push({ chatId, reason: 'thread_unavailable' });
          }
        }
      }
    } catch {
      input.signal.throwIfAborted();
      coverage.chatsSkipped.push({ chatId, reason: 'history_unavailable' });
    }
  }
  return { evidence, coverage };
}
