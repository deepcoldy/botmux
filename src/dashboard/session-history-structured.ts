/**
 * Structured Feishu session-history parsing, cursor pagination, reaction
 * batching, merge-forward expansion, and authenticated media proxy helpers.
 *
 * Kept out of `src/core/dashboard-ipc-server.ts` so the IPC server stays a thin
 * route mount and every piece of parsing / security enforcement is directly
 * unit-testable.
 */

import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { withLarkCallTimeout } from '../im/lark/lark-get.js';
import {
  downloadMessageResource,
  getMessageDetail,
  getMessageThreadId,
  getUserProfile,
  listChatBotMembers,
  listMessageReactions,
  listSessionMessagesPage,
  InvalidSessionHistoryCursorError,
  type ChatBotMember,
  type LarkMessageReactionItem,
  type LarkMessageReactionList,
} from '../im/lark/client.js';
import {
  cardContentHasUpgradeFallback,
  extractAudioMeta,
  extractResources,
  isUpgradeFallbackCardContent,
  parseApiMessage,
  postMentionRefs,
  resolveMergedCardContent,
  resolvePostBody,
  structuredMentionRefs,
  unwrapUserDslContent,
} from '../im/lark/message-parser.js';
import {
  buildHistoryMentionNames,
  buildMentionKeyRegex,
  collectNumericPrefixedMentionKeys,
  fillMissingMentionNames,
  findProtectedMentionSpans,
  type MentionNameResolutionOptions,
} from '../im/lark/history-mention-names.js';
import { extractFeishuCardMarkdownImageKeys } from '../im/lark/card-markdown-image-references.js';
import { fetchMergeForwardItems } from '../im/lark/merge-forward.js';
import { ResourceTooLargeError } from '../im/lark/resource-range-download.js';
import { stripTrailingGroupContextCardPurposeMarker } from '../im/lark/group-context-card.js';
import { REPLY_CARD_FOOTER_MARKER } from '../im/lark/reply-card-footer-signature.js';
import { enrichHistorySenders, type HistoryMessage } from './history-senders.js';
import { seedSessionHistoryIdentity, type SessionHistorySelfIdentity } from './session-history-identity.js';
import {
  deleteCardSnapshot,
  getCardSnapshotEntry,
  peekCardSnapshotRevision,
  recordResolvedCardSnapshot,
  type CardSnapshotEntry,
} from './session-history-card-cache.js';
import { getDaemonSessionHistoryCache, toProtectedProjection, type DaemonSessionHistoryCache } from './session-history-cache.js';
import { config } from '../config.js';
import { isSchedulePrivateSessionChatId } from '../core/types.js';
import { InvalidLocalHistoryCursorError } from './session-history-local.js';
import type { Session } from '../types.js';
import { ProtectedResultStore, PROTECTED_RESULT_PLACEHOLDER } from '../services/protected-result-store.js';
import { listObservedBots as listLocalObservedBots } from '../services/observed-bots-store.js';

// Lazily shared default protection boundary for direct reaction/card probes
// that do not inject a checker. Reads the same durable index the daemon writer
// uses (config.session.dataDir). A read/construction failure is fail-closed by
// the caller (the batch throws and every id is treated as protected).
let defaultProtectionStore: ProtectedResultStore | undefined;
function defaultProtectedMessageIds(messageIds: readonly string[], chatId?: string): Set<string> {
  defaultProtectionStore ??= new ProtectedResultStore(config.session.dataDir);
  return defaultProtectionStore.protectedMessageIds(messageIds, chatId);
}
/** Synchronous authoritative re-redaction for the send-time finalize. */
function defaultRedactMessage(raw: unknown, chatId?: string): unknown {
  defaultProtectionStore ??= new ProtectedResultStore(config.session.dataDir);
  return defaultProtectionStore.redactMessage(raw as never, chatId);
}

// ─── Structured AST Types ────────────────────────────────────────────────────

export type HistoryTextStyle = 'bold' | 'italic' | 'underline' | 'lineThrough' | 'code';

export interface HistoryMention {
  key: string;
  name: string;
  id?: string;
  idType?: string;
  openId?: string;
  appId?: string;
  userId?: string;
  unionId?: string;
}

export interface HistoryReactionOperator {
  id: string;
  type: string;
  name?: string;
}

export interface HistoryReaction {
  emojiType: string;
  count: number;
  operators?: HistoryReactionOperator[];
}

export interface HistoryReactionSnapshot {
  reactions: HistoryReaction[];
  /** False covers truncation and fetch failures; true means a complete empty list too. */
  reactionsComplete: boolean;
}

export interface HistoryCardHeader {
  title: string;
  subtitle?: string;
  template?: string;
  textTags?: Array<{ text: string; color?: string }>;
}

export interface HistoryLocalizedCardBlock {
  kind: 'plain' | 'markdown';
  text: string;
  sourceTag?: string;
  elementId?: string;
}

export interface HistoryLocalizedCardText {
  title?: string;
  blocks: HistoryLocalizedCardBlock[];
  /** True when the localized card contains bot-round confirmation control buttons. */
  isBotRoundControl?: boolean;
}

export interface HistoryCardData {
  schema: '2.0' | '1.0' | 'simplified';
  header?: HistoryCardHeader;
  elements: Record<string, unknown>[];
  source?: 'cache' | 'live' | 'merged';
  localizedText?: { default: HistoryLocalizedCardText; en?: HistoryLocalizedCardText };
  fallbackText?: string;
}

export type HistoryMessagePart =
  | { type: 'title'; text: string }
  | { type: 'paragraph'; children: HistoryMessagePart[] }
  | { type: 'text'; text: string; style?: HistoryTextStyle[] }
  | { type: 'link'; text: string; href: string; style?: HistoryTextStyle[] }
  | { type: 'mention'; name: string; id?: string; key?: string; isAll?: boolean }
  | { type: 'code_block'; code: string; language?: string }
  | { type: 'markdown'; text: string }
  | { type: 'hr' }
  | { type: 'br' }
  | { type: 'image'; imageKey: string; width?: number; height?: number; alt?: string }
  | { type: 'file'; fileKey: string; fileName?: string; fileSize?: number }
  | { type: 'audio'; fileKey: string; durationMs?: number }
  | { type: 'video'; fileKey: string; imageKey?: string; fileName?: string; durationMs?: number }
  | { type: 'sticker'; fileKey: string }
  | { type: 'emotion'; emojiType: string }
  | { type: 'quote'; parentId: string }
  | { type: 'card'; card?: HistoryCardData; fallbackText?: string }
  | { type: 'merge_forward'; messageId: string; title?: string }
  | { type: 'vote'; topic: string; options: string[] }
  | { type: 'share_chat'; chatId?: string; name?: string }
  | { type: 'share_user'; userId?: string; name?: string }
  | { type: 'calendar'; summary: string; startMs?: number; endMs?: number }
  | { type: 'task'; summary: string; dueMs?: number }
  | { type: 'system'; text: string }
  | { type: 'unsupported'; msgType: string; text: string };

export interface StructuredHistoryMessage extends HistoryMessage {
  senderAvatar?: string;
  avatarUrl?: string;
  senderBotAppId?: string;
  parts?: HistoryMessagePart[];
  mentions?: HistoryMention[];
  parentId?: string;
  rootId?: string;
  threadId?: string;
  deleted?: boolean;
  updated?: boolean;
  updateTime?: number;
  reactions?: HistoryReaction[];
  /** Completeness of the whole message reaction snapshot, including an empty one. */
  reactionsComplete?: boolean;
  card?: HistoryCardData;
  children?: StructuredHistoryMessage[];
  /**
   * Observed through the live write-through path and not yet confirmed by a
   * remote latest-page response. Used to retain concurrent tails that a stale
   * remote page may omit; never derived from createTime ordering.
   */
  liveTail?: boolean;
  /** The raw message was masked by the protected-result boundary. Card frames
   * must not upgrade it back to raw card content. */
  protectedRedacted?: boolean;
  /** The mask came solely from a temporary chat-wide pending/unknown fence, not
   *  a durable message/resource protection. An authoritative unflagged page
   *  after the fence clears may replace the placeholder. */
  protectionFence?: boolean;
  /** Monotonic per-message card-frame fence used to order sync card frames
   * against async invalidations. Bounded by the message/session lifetime. */
  cardFence?: number;
}

export interface SessionHistorySessionRecord {
  sessionId: string;
  chatId: string;
  rootMessageId?: string;
  scope?: 'chat' | 'thread';
  ownerOpenId?: string;
  larkAppId?: string;
  cliId?: Session['cliId'];
  cliSessionId?: string;
  workingDir?: string;
  backendType?: Session['backendType'];
  /** Non-persisted live launch projection supplied by the daemon route. */
  traeHome?: string;
  scheduledRun?: Session['scheduledRun'];
  scheduledRuns?: Session['scheduledRuns'];
}

// ─── Constants & Validation ──────────────────────────────────────────────────

const MESSAGE_ID_RE = /^om_[A-Za-z0-9_-]{1,128}$/;
const RESOURCE_KEY_RE = /^[A-Za-z0-9._-]{1,256}$/;
const URL_IN_TEXT_RE = /\bhttps?:\/\/[^\s<>"'`]+/gi;
const AT_TAG_RE = /<at\b([^>]*?)(?:\/>|>((?:(?!<at\b)[\s\S])*?)<\/at>)/gi;
const ALLOWED_STYLES = new Set<HistoryTextStyle>(['bold', 'italic', 'underline', 'lineThrough', 'code']);

export const MAX_MEDIA_PROXY_BYTES = 25 * 1024 * 1024; // 25 MiB
const MEDIA_CACHE_MAX_ENTRIES = 64;
const MEDIA_CACHE_MAX_TOTAL_BYTES = 16 * 1024 * 1024; // 16 MiB
const MEDIA_CACHE_MAX_ITEM_BYTES = 2 * 1024 * 1024; // 2 MiB
const MEDIA_CACHE_TTL_MS = 5 * 60 * 1000;
const REACTION_CONCURRENCY = 6;
const REACTION_PER_REQUEST_TIMEOUT_MS = 2_500;
const REACTION_TOTAL_BUDGET_MS = 4_000;
const CARD_RESOLVE_CONCURRENCY = 5;
const CARD_RESOLVE_FIRST_PAGE_BUDGET_MS = 800;
const CARD_RESOLVE_BACKGROUND_BUDGET_MS = 2_500;
const CARD_RESOLVE_FIRST_PAGE_LIMIT = 4;
const CARD_CACHE_STALE_SKEW_MS = 10_000;

const SAFE_INLINE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/avif',
  'audio/mpeg',
  'audio/ogg',
  'audio/wav',
  'audio/mp4',
  'audio/webm',
  'audio/aac',
  'audio/flac',
  'video/mp4',
  'video/webm',
  'video/ogg',
  'video/quicktime',
]);

const EXT_TO_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.svgz': 'image/svg+xml',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.xhtml': 'application/xhtml+xml',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.xml': 'application/xml',
  '.pdf': 'application/pdf',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
};

// ─── Verified Session Message/Resource Registry ──────────────────────────────

interface VerifiedResourceRecord {
  primaryMessageId?: string;
  fallbackMessageIds: string[];
  expiresAt: number;
}

interface VerifiedSessionState {
  chatId: string;
  threadId?: string;
  messageIds: Map<string, number>;
  /** `${messageId}:${resourceKey}` -> merge-forward / verified attachment fallback IDs. */
  resources: Map<string, VerifiedResourceRecord>;
  touchedAt: number;
}

const VERIFIED_SESSION_TTL_MS = 30 * 60 * 1000;
const VERIFIED_SESSION_MAX_SESSIONS = 200;
const VERIFIED_SESSION_MAX_MESSAGES = 500;

export class SessionHistoryAccessRegistry {
  private readonly sessions = new Map<string, VerifiedSessionState>();

  private getOrCreate(sessionId: string, chatId: string): VerifiedSessionState {
    const now = Date.now();
    const existing = this.sessions.get(sessionId);
    if (existing && existing.chatId === chatId && now - existing.touchedAt < VERIFIED_SESSION_TTL_MS) {
      this.sessions.delete(sessionId);
      existing.touchedAt = now;
      this.sessions.set(sessionId, existing);
      return existing;
    }
    if (existing) this.sessions.delete(sessionId);
    const created: VerifiedSessionState = {
      chatId,
      messageIds: new Map(),
      resources: new Map(),
      touchedAt: now,
    };
    this.sessions.set(sessionId, created);
    while (this.sessions.size > VERIFIED_SESSION_MAX_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.sessions.delete(oldest);
    }
    return created;
  }

  recordMessages(sessionId: string, chatId: string, messageIds: Iterable<string>, threadId?: string): void {
    const state = this.getOrCreate(sessionId, chatId);
    if (threadId) state.threadId = threadId;
    const expiresAt = Date.now() + VERIFIED_SESSION_TTL_MS;
    for (const id of messageIds) {
      if (!MESSAGE_ID_RE.test(id)) continue;
      state.messageIds.delete(id);
      state.messageIds.set(id, expiresAt);
    }
    while (state.messageIds.size > VERIFIED_SESSION_MAX_MESSAGES) {
      const oldest = state.messageIds.keys().next().value;
      if (oldest === undefined) break;
      state.messageIds.delete(oldest);
    }
  }

  recordResource(
    sessionId: string,
    chatId: string,
    messageId: string,
    resourceKey: string,
    fallbackMessageIds: string[] = [],
    primaryMessageId?: string,
  ): void {
    if (!MESSAGE_ID_RE.test(messageId) || !RESOURCE_KEY_RE.test(resourceKey)) return;
    const state = this.getOrCreate(sessionId, chatId);
    const expiresAt = Date.now() + VERIFIED_SESSION_TTL_MS;
    const key = `${messageId}:${resourceKey}`;
    state.resources.delete(key);
    const validPrimary = primaryMessageId && MESSAGE_ID_RE.test(primaryMessageId) ? primaryMessageId : undefined;
    state.resources.set(key, {
      ...(validPrimary ? { primaryMessageId: validPrimary } : {}),
      fallbackMessageIds: [...new Set(fallbackMessageIds.filter(id => MESSAGE_ID_RE.test(id)))],
      expiresAt,
    });
    while (state.resources.size > VERIFIED_SESSION_MAX_MESSAGES) {
      const oldest = state.resources.keys().next().value;
      if (oldest === undefined) break;
      state.resources.delete(oldest);
    }
  }

  hasMessage(sessionId: string, chatId: string, messageId: string): boolean {
    const state = this.sessions.get(sessionId);
    if (!state || state.chatId !== chatId) return false;
    const exp = state.messageIds.get(messageId);
    if (!exp || exp < Date.now()) {
      state.messageIds.delete(messageId);
      return false;
    }
    return true;
  }

  getResource(
    sessionId: string,
    chatId: string,
    messageId: string,
    resourceKey: string,
  ): { primaryMessageId?: string; fallbackMessageIds: string[] } | undefined {
    const state = this.sessions.get(sessionId);
    if (!state || state.chatId !== chatId) return undefined;
    const key = `${messageId}:${resourceKey}`;
    const record = state.resources.get(key);
    if (!record || record.expiresAt < Date.now()) {
      state.resources.delete(key);
      return undefined;
    }
    return {
      ...(record.primaryMessageId ? { primaryMessageId: record.primaryMessageId } : {}),
      fallbackMessageIds: record.fallbackMessageIds,
    };
  }

  getThreadId(sessionId: string, chatId: string): string | undefined {
    const state = this.sessions.get(sessionId);
    if (!state || state.chatId !== chatId) return undefined;
    return state.threadId;
  }

  clear(): void {
    this.sessions.clear();
  }
}

export const sessionHistoryAccessRegistry = new SessionHistoryAccessRegistry();

// ─── Bounded In-Memory Media Cache ───────────────────────────────────────────

interface CachedMediaItem {
  body: Buffer;
  mime: string;
  cachedAt: number;
}

class MediaProxyCache {
  private readonly entries = new Map<string, CachedMediaItem>();
  private totalBytes = 0;

  get(key: string): CachedMediaItem | undefined {
    const item = this.entries.get(key);
    if (!item) return undefined;
    if (Date.now() - item.cachedAt > MEDIA_CACHE_TTL_MS) {
      this.entries.delete(key);
      this.totalBytes = Math.max(0, this.totalBytes - item.body.length);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, item);
    return item;
  }

  set(key: string, body: Buffer, mime: string): void {
    if (body.length > MEDIA_CACHE_MAX_ITEM_BYTES) return;
    const prev = this.entries.get(key);
    if (prev) {
      this.entries.delete(key);
      this.totalBytes = Math.max(0, this.totalBytes - prev.body.length);
    }
    this.entries.set(key, { body, mime, cachedAt: Date.now() });
    this.totalBytes += body.length;
    while (this.entries.size > MEDIA_CACHE_MAX_ENTRIES || this.totalBytes > MEDIA_CACHE_MAX_TOTAL_BYTES) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey)!;
      this.entries.delete(oldestKey);
      this.totalBytes = Math.max(0, this.totalBytes - oldest.body.length);
    }
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }
}

const mediaProxyCache = new MediaProxyCache();

// ─── Pure Parsing: Mentions & Rich Text Parts ────────────────────────────────

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function normalizeStyles(raw: unknown): HistoryTextStyle[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const styles: HistoryTextStyle[] = [];
  for (const s of raw) {
    if (typeof s === 'string' && ALLOWED_STYLES.has(s as HistoryTextStyle) && !styles.includes(s as HistoryTextStyle)) {
      styles.push(s as HistoryTextStyle);
    }
  }
  return styles.length ? styles : undefined;
}

export function extractHistoryMentions(
  rawMsg: any,
  mentionOptions?: MentionNameResolutionOptions,
): HistoryMention[] {
  const out: HistoryMention[] = [];
  const seenKeys = new Set<string>();
  const seenIds = new Set<string>();

  const enrichedRawMentions = Array.isArray(rawMsg?.mentions)
    ? fillMissingMentionNames(rawMsg.mentions, mentionOptions)
    : undefined;
  const top = structuredMentionRefs(enrichedRawMentions) ?? [];
  for (const m of top) {
    const id = m.openId ?? m.appId ?? m.userId ?? m.unionId;
    const idType = m.openId ? 'open_id' : m.appId ? 'app_id' : m.userId ? 'user_id' : m.unionId ? 'union_id' : undefined;
    out.push({
      key: m.key,
      name: m.name,
      ...(id ? { id, idType } : {}),
      ...(m.openId ? { openId: m.openId } : {}),
      ...(m.appId ? { appId: m.appId } : {}),
      ...(m.userId ? { userId: m.userId } : {}),
      ...(m.unionId ? { unionId: m.unionId } : {}),
    });
    seenKeys.add(m.key);
    if (id) seenIds.add(id);
  }

  if (rawMsg?.msg_type === 'post' && typeof rawMsg?.body?.content === 'string') {
    const inline = postMentionRefs(rawMsg.body.content, enrichedRawMentions) ?? [];
    for (const m of inline) {
      const id = m.openId ?? m.appId ?? m.userId ?? m.unionId;
      if (seenKeys.has(m.key) || (id && seenIds.has(id))) continue;
      const idType = m.openId ? 'open_id' : m.appId ? 'app_id' : m.userId ? 'user_id' : m.unionId ? 'union_id' : undefined;
      out.push({
        key: m.key,
        name: m.name,
        ...(id ? { id, idType } : {}),
        ...(m.openId ? { openId: m.openId } : {}),
        ...(m.appId ? { appId: m.appId } : {}),
        ...(m.userId ? { userId: m.userId } : {}),
        ...(m.unionId ? { unionId: m.unionId } : {}),
      });
      seenKeys.add(m.key);
      if (id) seenIds.add(id);
    }
  }

  return out;
}

const URL_TRAILING_PUNCT = new Set([
  '.', ',', ';', ':', '!', '?', ')', ']', '}', "'", '"',
  '。', '，', '；', '！', '？', '）', '》', '」', '』',
]);

/**
 * Remove trailing punctuation that belongs to surrounding prose rather than the
 * URL. Linear in `href` length: parenthesis counts are precomputed once instead
 * of running two full-string regexes per stripped character (the previous
 * per-character loop was O(n²) and blocked the event loop on long ')' runs).
 */
export function trimTrailingUrlPunctuation(href: string): string {
  let openParens = 0;
  let closeParens = 0;
  for (let i = 0; i < href.length; i++) {
    if (href[i] === '(') openParens++;
    else if (href[i] === ')') closeParens++;
  }
  let end = href.length;
  let strippedCloses = 0;
  while (end > 0) {
    const ch = href[end - 1]!;
    if (!URL_TRAILING_PUNCT.has(ch)) break;
    if (ch === ')') {
      // ')' count inside the remaining prefix href[0:end). '(' is never in the
      // trailing punct set, so openParens already equals the prefix open count.
      const closeInPrefix = closeParens - strippedCloses;
      if (openParens >= closeInPrefix) break;
      strippedCloses++;
    }
    end--;
  }
  return end === href.length ? href : href.slice(0, end);
}

function pushTextWithLinksAndBreaks(
  target: HistoryMessagePart[],
  raw: string,
  style?: HistoryTextStyle[],
  linkify: boolean = true,
): void {
  if (!raw) return;
  const lines = raw.split('\n');
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    if (lineIdx > 0) target.push({ type: 'br' });
    const line = lines[lineIdx]!;
    if (!line) continue;
    if (!linkify || (style && style.includes('code'))) {
      target.push({ type: 'text', text: line, ...(style ? { style } : {}) });
      continue;
    }
    URL_IN_TEXT_RE.lastIndex = 0;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = URL_IN_TEXT_RE.exec(line)) !== null) {
      // Trim common trailing punctuation that isn't part of the URL.
      const href = trimTrailingUrlPunctuation(m[0]);
      if (m.index > last) {
        target.push({ type: 'text', text: line.slice(last, m.index), ...(style ? { style } : {}) });
      }
      target.push({ type: 'link', text: href, href, ...(style ? { style } : {}) });
      last = m.index + href.length;
    }
    if (last < line.length) {
      target.push({ type: 'text', text: line.slice(last), ...(style ? { style } : {}) });
    }
  }
}

export function parseInlineTextParts(
  text: string,
  mentions: readonly HistoryMention[] = [],
  style?: HistoryTextStyle[],
  linkify: boolean = true,
  declaredNumericKeys?: readonly string[],
): HistoryMessagePart[] {
  if (!text) return [];
  if (style && style.includes('code')) {
    const parts: HistoryMessagePart[] = [];
    pushTextWithLinksAndBreaks(parts, text, style, false);
    return parts;
  }
  const mentionByKey = new Map<string, HistoryMention>();
  const mentionById = new Map<string, HistoryMention>();
  for (const m of mentions) {
    const cleanName = typeof m.name === 'string' ? m.name.trim() : '';
    if (!cleanName) continue;
    if (typeof m.key === 'string' && m.key.startsWith('@') && m.key.length > 1 && !mentionByKey.has(m.key)) {
      mentionByKey.set(m.key, m);
    }
    for (const id of [m.id, m.openId, m.appId, m.userId, m.unionId]) {
      if (id && !mentionById.has(id)) mentionById.set(id, m);
    }
  }

  interface MatchSpan {
    start: number;
    end: number;
    part?: HistoryMessagePart;
  }
  const protectedSpans = findProtectedMentionSpans(text);
  const insideProtectedSpan = (start: number, end: number): boolean =>
    protectedSpans.some(span => start < span.end && end > span.start);
  const spans: MatchSpan[] = [];

  const mentionTokenRe = buildMentionKeyRegex([
    ...mentionByKey.keys(),
    ...collectNumericPrefixedMentionKeys(mentions),
    ...(declaredNumericKeys ?? []),
  ]);
  let m: RegExpExecArray | null;
  while ((m = mentionTokenRe.exec(text)) !== null) {
    const key = m[0];
    if (insideProtectedSpan(m.index, m.index + key.length)) continue;
    const resolved = mentionByKey.get(key);
    if (resolved) {
      const isAll = resolved.id?.toLowerCase() === 'all' || key.toLowerCase() === '@_all';
      spans.push({
        start: m.index,
        end: m.index + key.length,
        part: {
          type: 'mention',
          key,
          name: resolved.name.trim(),
          ...(resolved.id ? { id: resolved.id } : {}),
          ...(isAll ? { isAll: true } : {}),
        },
      });
    } else if (/^@_user_\d+/.test(key)) {
      spans.push({ start: m.index, end: m.index + key.length });
    }
  }

  AT_TAG_RE.lastIndex = 0;
  while ((m = AT_TAG_RE.exec(text)) !== null) {
    if (insideProtectedSpan(m.index, m.index + m[0].length)) continue;
    const attrs = m[1] || '';
    const inner = (m[2] ?? '').trim();
    const idMatch = attrs.match(/\b(?:id|user_id)=["']?([^"'\s>]+)["']?/i);
    const nameMatch = attrs.match(/\bname=["']([^"']+)["']?/i);
    const id = idMatch?.[1] ?? '';
    const isAll = id.toLowerCase() === 'all';
    const fromMentions = id ? mentionById.get(id) : undefined;
    const name = isAll
      ? '所有人'
      : (fromMentions?.name || inner || nameMatch?.[1]?.trim() || 'unknown');
    spans.push({
      start: m.index,
      end: m.index + m[0].length,
      part: {
        type: 'mention',
        name,
        ...(id ? { id } : {}),
        ...(isAll ? { isAll: true } : {}),
      },
    });
  }

  spans.sort((a, b) => a.start - b.start);
  const parts: HistoryMessagePart[] = [];
  let pendingText = '';
  let cursor = 0;
  const flushPendingText = (): void => {
    if (!pendingText) return;
    pushTextWithLinksAndBreaks(parts, pendingText, style, linkify);
    pendingText = '';
  };
  for (const span of spans) {
    if (span.start < cursor) continue;
    if (span.start > cursor) {
      pendingText += text.slice(cursor, span.start);
    }
    if (span.part) {
      flushPendingText();
      parts.push(span.part);
      cursor = span.end;
    } else {
      let nextCursor = span.end;
      const atLineStart = (parts.length === 0 && pendingText.length === 0) || pendingText.endsWith('\n');
      const prevIsSpace = pendingText.endsWith(' ');
      const nextIsSpace = text[nextCursor] === ' ';
      if (prevIsSpace && nextIsSpace) {
        nextCursor++;
      } else if (atLineStart && nextIsSpace) {
        nextCursor++;
      } else if (prevIsSpace && (nextCursor === text.length || text[nextCursor] === '\n')) {
        pendingText = pendingText.slice(0, -1);
      }
      cursor = nextCursor;
    }
  }
  if (cursor < text.length) {
    pendingText += text.slice(cursor);
  }
  flushPendingText();
  return parts;
}

function parsePositiveNumber(v: unknown): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export function parsePostParts(
  rawContent: string,
  mentions: readonly HistoryMention[] = [],
  mentionNames?: ReadonlyMap<string, string>,
  declaredNumericKeys?: readonly string[],
): HistoryMessagePart[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent);
  } catch {
    return rawContent ? parseInlineTextParts(rawContent, mentions, undefined, true, declaredNumericKeys) : [];
  }
  if (!isPlainObject(parsed)) return [];
  const legacy = resolvePostBody(parsed);
  const { title } = legacy;
  // Feishu GET flattens Markdown tables and lists into legacy text paragraphs.
  // Keep the typed projection for mentions, links and media with download keys.
  const rich = parsed.content_v2;
  const textOnly = mentions.length === 0 && legacy.content.length > 0 && legacy.content.every(row =>
    Array.isArray(row) && row.every(node => isPlainObject(node) && node.tag === 'text'
      && (node.style === undefined || (Array.isArray(node.style) && node.style.length === 0))));
  const originalMarkdown = Array.isArray(parsed.content) && textOnly && Array.isArray(rich) && rich.length > 0
    && rich.every(row => Array.isArray(row) && row.length === 1 && isPlainObject(row[0])
      && row[0].tag === 'md' && typeof row[0].text === 'string' && row[0].text.trim());
  const content = originalMarkdown ? rich : legacy.content;
  const parts: HistoryMessagePart[] = [];
  if (typeof title === 'string' && title.trim()) {
    parts.push({ type: 'title', text: title.trim() });
  }

  const mentionByKey = new Map<string, HistoryMention>();
  const mentionById = new Map<string, HistoryMention>();
  for (const m of mentions) {
    const cleanName = typeof m.name === 'string' ? m.name.trim() : '';
    if (!cleanName) continue;
    if (m.key && !mentionByKey.has(m.key)) mentionByKey.set(m.key, m);
    for (const id of [m.id, m.openId, m.appId, m.userId, m.unionId]) {
      if (id && !mentionById.has(id)) mentionById.set(id, m);
    }
  }

  for (const rawParagraph of content) {
    const nodes = Array.isArray(rawParagraph) ? rawParagraph : [rawParagraph];
    const inlineChildren: HistoryMessagePart[] = [];

    const flushInline = () => {
      if (inlineChildren.length > 0) {
        parts.push({ type: 'paragraph', children: [...inlineChildren] });
        inlineChildren.length = 0;
      }
    };

    for (const node of nodes) {
      if (!isPlainObject(node)) continue;
      const tag = String(node.tag ?? '');
      if (tag === 'text') {
        const text = typeof node.text === 'string' ? node.text : '';
        if (!text) continue;
        const style = normalizeStyles(node.style);
        inlineChildren.push(...parseInlineTextParts(text, mentions, style, true, declaredNumericKeys));
      } else if (tag === 'a') {
        const href = typeof node.href === 'string' ? node.href.trim() : '';
        const text = typeof node.text === 'string' && node.text ? node.text : href;
        const style = normalizeStyles(node.style);
        if (href) {
          inlineChildren.push({ type: 'link', text, href, ...(style ? { style } : {}) });
        } else if (text) {
          inlineChildren.push({ type: 'text', text, ...(style ? { style } : {}) });
        }
      } else if (tag === 'at') {
        const userId = typeof node.user_id === 'string' ? node.user_id.trim() : '';
        const known = userId ? (mentionByKey.get(userId) ?? mentionById.get(userId)) : undefined;
        const isAll = userId.toLowerCase() === 'all'
          || userId.toLowerCase() === '@_all'
          || known?.id?.toLowerCase() === 'all'
          || known?.key?.toLowerCase() === '@_all';
        const resolvedId = known?.id ?? (userId && !userId.startsWith('@') ? userId : (isAll ? 'all' : undefined));
        const name = isAll
          ? '所有人'
          : (typeof node.user_name === 'string' && node.user_name.trim()
            ? node.user_name.trim()
            : known?.name.trim() || (userId ? mentionNames?.get(userId)?.trim() : undefined) || 'unknown');
        inlineChildren.push({
          type: 'mention',
          name,
          ...(resolvedId ? { id: resolvedId } : {}),
          ...(isAll ? { isAll: true } : {}),
        });
      } else if (tag === 'img') {
        const imageKey = typeof node.image_key === 'string' ? node.image_key.trim() : '';
        if (imageKey) {
          const width = parsePositiveNumber(node.width);
          const height = parsePositiveNumber(node.height);
          inlineChildren.push({
            type: 'image',
            imageKey,
            ...(width ? { width } : {}),
            ...(height ? { height } : {}),
          });
        }
      } else if (tag === 'file') {
        const fileKey = typeof node.file_key === 'string' ? node.file_key.trim() : '';
        if (fileKey) {
          const fileName = typeof node.file_name === 'string' ? node.file_name : undefined;
          const fileSize = parsePositiveNumber(node.file_size);
          inlineChildren.push({
            type: 'file',
            fileKey,
            ...(fileName ? { fileName } : {}),
            ...(fileSize ? { fileSize } : {}),
          });
        }
      } else if (tag === 'media') {
        const fileKey = typeof node.file_key === 'string' ? node.file_key.trim() : '';
        const imageKey = typeof node.image_key === 'string' ? node.image_key.trim() : undefined;
        if (fileKey) {
          const fileName = typeof node.file_name === 'string' ? node.file_name : undefined;
          const durationMs = parsePositiveNumber(node.duration);
          inlineChildren.push({
            type: 'video',
            fileKey,
            ...(imageKey ? { imageKey } : {}),
            ...(fileName ? { fileName } : {}),
            ...(durationMs ? { durationMs } : {}),
          });
        } else if (imageKey) {
          inlineChildren.push({ type: 'image', imageKey });
        }
      } else if (tag === 'code_block') {
        flushInline();
        const code = typeof node.text === 'string'
          ? node.text
          : typeof node.content === 'string'
            ? node.content
            : typeof node.code === 'string'
              ? node.code
              : '';
        const language = typeof node.language === 'string'
          ? node.language.trim()
          : typeof node.lang === 'string'
            ? node.lang.trim()
            : undefined;
        parts.push({ type: 'code_block', code: code.replace(/\n+$/, ''), ...(language ? { language } : {}) });
      } else if (tag === 'md') {
        const mdText = typeof node.text === 'string' ? node.text : '';
        if (mdText.trim()) {
          flushInline();
          parts.push({ type: 'markdown', text: mdText });
        }
      } else if (tag === 'hr') {
        flushInline();
        parts.push({ type: 'hr' });
      } else if (tag === 'emotion') {
        const emojiType = typeof node.emoji_type === 'string' ? node.emoji_type.trim() : '';
        if (emojiType) inlineChildren.push({ type: 'emotion', emojiType });
      }
    }

    flushInline();
  }

  return parts;
}

// ─── Pure Parsing: Interactive Card Normalization (Schema 1.0 / 2.0 / Format A)

function stripBotmuxInternalMarkersFromString(value: string): string {
  let out = stripTrailingGroupContextCardPurposeMarker(value);
  if (out.includes(REPLY_CARD_FOOTER_MARKER)) {
    out = out.split(REPLY_CARD_FOOTER_MARKER).join('');
  }
  return out;
}

function sanitizeCardValue(value: unknown, depth: number = 0): unknown {
  if (depth > 20) return null;
  if (typeof value === 'string') return stripBotmuxInternalMarkersFromString(value);
  if (Array.isArray(value)) return value.map(item => sanitizeCardValue(item, depth + 1));
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === '__botmux_card_text__' || k === '__botmux_cb') continue;
    out[k] = sanitizeCardValue(v, depth + 1);
  }
  return out;
}

function extractCardTextField(field: unknown): string | undefined {
  if (typeof field === 'string') {
    const cleaned = stripBotmuxInternalMarkersFromString(field).trim();
    return cleaned || undefined;
  }
  if (isPlainObject(field) && typeof field.content === 'string') {
    const cleaned = stripBotmuxInternalMarkersFromString(field.content).trim();
    return cleaned || undefined;
  }
  return undefined;
}

function extractCardHeader(card: Record<string, unknown>): HistoryCardHeader | undefined {
  const header = isPlainObject(card.header) ? card.header : undefined;
  const title = extractCardTextField(header?.title) ?? extractCardTextField(card.title);
  const subtitle = extractCardTextField(header?.subtitle);
  const template = typeof header?.template === 'string' && header.template.trim()
    ? header.template.trim().toLowerCase()
    : undefined;
  const textTags: Array<{ text: string; color?: string }> = [];
  const rawTags = Array.isArray(header?.text_tag_list)
    ? header.text_tag_list
    : isPlainObject(header?.i18n_text_tag_list)
      ? Object.values(header.i18n_text_tag_list).find(Array.isArray)
      : undefined;
  if (Array.isArray(rawTags)) {
    for (const tag of rawTags) {
      if (!isPlainObject(tag)) continue;
      const text = extractCardTextField(tag.text);
      if (!text) continue;
      const color = typeof tag.color === 'string' && tag.color.trim() ? tag.color.trim().toLowerCase() : undefined;
      textTags.push({ text, ...(color ? { color } : {}) });
    }
  }
  if (!title && !subtitle && !template && textTags.length === 0) return undefined;
  return {
    title: title ?? '',
    ...(subtitle ? { subtitle } : {}),
    ...(template ? { template } : {}),
    ...(textTags.length ? { textTags } : {}),
  };
}

// Schema 1.0 global translations replace the body with a locale-keyed list.
// Keep at most the two readable summaries the Dashboard can display.
const CARD_LOCALES = ['en_us', 'zh_cn', 'zh_hk', 'zh_tw', 'ja_jp', 'id_id', 'vi_vn', 'th_th',
  'pt_br', 'es_es', 'ko_kr', 'de_de', 'fr_fr', 'it_it', 'ru_ru', 'ms_my'];

// Code points with the Unicode Default_Ignorable property: zero-width
// spaces/joiners/marks, bidi controls and isolates (U+202E, U+2066-U+2069),
// soft hyphen (U+00AD), standalone variation selectors (U+FE0F), BOM and
// other format characters. A translation body made only of these has no
// visible glyph and must count as unreadable, matching the blank output the
// Markdown renderer produces after stripping zero-width characters. The
// property covers the full set instead of a hand-maintained range list.
const INVISIBLE_CARD_CHARS_RE = /\p{Default_Ignorable_Code_Point}/gu;

function hasVisibleCardText(text: string): boolean {
  return text.replace(INVISIBLE_CARD_CHARS_RE, '').trim().length > 0;
}

// Extract a localized block's text while preserving the original outer
// whitespace: a leading run of four spaces is the Markdown indented-code-block
// marker; trimming the whole body strips it and changes the rendered
// semantics. Internal botmux markers are still removed.
// Returns undefined when the field has no visible content, including a body
// that only contains zero-width characters.
function extractLocalizedBlockText(field: unknown): string | undefined {
  let raw: string | undefined;
  if (typeof field === 'string') {
    raw = field;
  } else if (isPlainObject(field) && typeof field.content === 'string') {
    raw = field.content;
  }
  if (raw === undefined) return undefined;
  const cleaned = stripBotmuxInternalMarkersFromString(raw);
  return hasVisibleCardText(cleaned) ? cleaned : undefined;
}

const BOTMUX_HEADING_ELEMENT_ID_RE = /^botmux_md_h[12]_\d+$/;
const BOT_ROUND_CONTROL_ACTION_NAMES = new Set([
  'bot_round_continue',
  'bot_round_exempt',
  'bot_round_stop',
]);

function isHostRuntimeElementId(id: string | undefined): boolean {
  return Boolean(id && id.startsWith('botmux_') && !BOTMUX_HEADING_ELEMENT_ID_RE.test(id));
}

function localizedElementHasBotRoundAction(node: unknown): boolean {
  if (!isPlainObject(node)) return false;
  const directAction = isPlainObject(node.value) && typeof node.value.action === 'string' ? node.value.action : '';
  if (BOT_ROUND_CONTROL_ACTION_NAMES.has(directAction)) return true;
  if (Array.isArray(node.behaviors)) {
    for (const behavior of node.behaviors) {
      if (isPlainObject(behavior) && isPlainObject(behavior.value)
          && typeof behavior.value.action === 'string'
          && BOT_ROUND_CONTROL_ACTION_NAMES.has(behavior.value.action)) {
        return true;
      }
    }
  }
  return false;
}

function visibleLocaleBlocks(elements: unknown): {
  blocks: HistoryLocalizedCardText['blocks'];
  isBotRoundControl: boolean;
} {
  const blocks: HistoryLocalizedCardText['blocks'] = [];
  let isBotRoundControl = false;
  if (!Array.isArray(elements)) return { blocks, isBotRoundControl };
  function readElementId(obj: Record<string, unknown>, parentId?: string): string | undefined {
    // Preserve host-owned runtime parent IDs so a provider-generated child id
    // cannot mask a runtime wrapper (e.g. botmux_turn_plan / botmux_turn_status).
    if (isHostRuntimeElementId(parentId)) return parentId;
    const id = typeof obj.element_id === 'string' ? obj.element_id.trim() : '';
    return id || parentId;
  }
  function add(node: unknown, sourceTag: string, elementId?: string): void {
    if (!isPlainObject(node) || (node.tag !== 'plain_text' && node.tag !== 'markdown' && node.tag !== 'lark_md')) return;
    const text = extractLocalizedBlockText(node);
    if (!text) return;
    const resolvedId = readElementId(node, elementId);
    blocks.push({
      kind: node.tag === 'plain_text' ? 'plain' : 'markdown',
      text,
      sourceTag,
      ...(resolvedId ? { elementId: resolvedId } : {}),
    });
  }
  for (const element of elements) {
    if (!isPlainObject(element)) continue;
    const elId = readElementId(element);
    if (element.tag === 'div') {
      add(element.text, 'div', elId);
      if (Array.isArray(element.fields)) {
        for (const field of element.fields) {
          if (isPlainObject(field)) add(field.text, 'div', readElementId(field, elId));
        }
      }
    } else if (element.tag === 'action' && Array.isArray(element.actions)) {
      for (const action of element.actions) {
        if (isPlainObject(action) && action.tag === 'button') {
          if (localizedElementHasBotRoundAction(action)) isBotRoundControl = true;
          add(action.text, 'button', readElementId(action, elId));
        }
      }
    } else if (typeof element.tag === 'string') {
      if (element.tag === 'button' && localizedElementHasBotRoundAction(element)) isBotRoundControl = true;
      add(element, element.tag, elId);
    }
  }
  return { blocks, isBotRoundControl };
}

function localizedCardText(card: Record<string, unknown>): HistoryCardData['localizedText'] {
  if ((card.schema != null && card.schema !== '1.0') || !isPlainObject(card.i18n_elements)) return undefined;
  const bodies = card.i18n_elements;
  const header = isPlainObject(card.header) ? card.header : undefined;
  const title = isPlainObject(header?.title) ? header.title : undefined;
  const titles = isPlainObject(title?.i18n) ? title.i18n : undefined;
  const cache = new Map<string, HistoryLocalizedCardText | undefined>();
  function read(locale: string): HistoryLocalizedCardText | undefined {
    if (!cache.has(locale)) {
      const { blocks, isBotRoundControl } = visibleLocaleBlocks(bodies[locale]);
      const label = extractCardTextField(titles?.[locale]) ?? extractCardTextField(title);
      cache.set(locale, blocks.length
        ? { blocks, ...(label ? { title: label } : {}), ...(isBotRoundControl ? { isBotRoundControl: true } : {}) }
        : undefined);
    }
    return cache.get(locale);
  }
  const fallback = CARD_LOCALES.find(locale => read(locale));
  if (!fallback) return undefined;
  const en = read('en_us') ?? read(fallback)!;
  const zh = read('zh_cn') ?? read('zh_hk') ?? read('zh_tw') ?? en;
  return { default: zh, ...(en !== zh ? { en } : {}) };
}

export function normalizeCardData(
  rawCard: Record<string, unknown>,
  source: 'cache' | 'live' | 'merged',
  fallbackText?: string,
): HistoryCardData | null {
  if (rawCard.type === 'template' && !rawCard.body && !rawCard.elements) {
    return null;
  }

  const header = extractCardHeader(rawCard);

  // Schema 2.0: explicit schema === '2.0' or body.elements array
  if (rawCard.schema === '2.0' || (isPlainObject(rawCard.body) && Array.isArray(rawCard.body.elements))) {
    const rawElements = isPlainObject(rawCard.body) && Array.isArray(rawCard.body.elements)
      ? rawCard.body.elements
      : Array.isArray(rawCard.elements)
        ? rawCard.elements
        : [];
    const elements = rawElements
      .filter(isPlainObject)
      .map(el => sanitizeCardValue(el) as Record<string, unknown>);
    return {
      schema: '2.0',
      ...(header ? { header } : {}),
      elements,
      source,
      ...(fallbackText ? { fallbackText } : {}),
    };
  }

  if (!Array.isArray(rawCard.elements) || rawCard.elements.length === 0) {
    const localizedText = localizedCardText(rawCard);
    if (localizedText) {
      return { schema: '1.0', ...(header ? { header } : {}), elements: [], source, localizedText };
    }
  }

  if (Array.isArray(rawCard.elements)) {
    // Format A simplified card returned by im.v1.messages list: elements is Array<Array<node>>
    const isFormatA = rawCard.elements.length > 0 && Array.isArray(rawCard.elements[0]);
    if (isFormatA) {
      const elements: Record<string, unknown>[] = [];
      for (const paragraph of rawCard.elements) {
        if (!Array.isArray(paragraph)) continue;
        const nodes = paragraph
          .filter(isPlainObject)
          .map(node => sanitizeCardValue(node) as Record<string, unknown>);
        if (nodes.length > 0) {
          elements.push({ tag: 'simplified_paragraph', nodes });
        }
      }
      return {
        schema: 'simplified',
        ...(header ? { header } : {}),
        elements,
        source,
        ...(fallbackText ? { fallbackText } : {}),
      };
    }

    // Schema 1.0: top-level flat elements array
    const elements = rawCard.elements
      .filter(isPlainObject)
      .map(el => sanitizeCardValue(el) as Record<string, unknown>);
    return {
      schema: '1.0',
      ...(header ? { header } : {}),
      elements,
      source,
      ...(fallbackText ? { fallbackText } : {}),
    };
  }

  if (header) {
    return {
      schema: '1.0',
      header,
      elements: [],
      source,
      ...(fallbackText ? { fallbackText } : {}),
    };
  }

  return null;
}

export function tryParseCardJson(rawContent: string): Record<string, unknown> | null {
  if (!rawContent || typeof rawContent !== 'string') return null;
  const unwrapped = unwrapUserDslContent(rawContent) ?? rawContent;
  try {
    const parsed = JSON.parse(unwrapped);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isFullSchemaCard(card: Record<string, unknown>): boolean {
  if (card.schema === '2.0') return true;
  if (isPlainObject(card.body) && Array.isArray(card.body.elements)) return true;
  if (Array.isArray(card.elements) && (card.elements.length === 0 || !Array.isArray(card.elements[0]))) return true;
  return false;
}

function isCardSnapshotStale(updateTime: number | undefined, snapshot: CardSnapshotEntry | undefined): boolean {
  return Boolean(
    snapshot
    && updateTime !== undefined
    && Number.isFinite(updateTime)
    && updateTime > snapshot.updatedAt + CARD_CACHE_STALE_SKEW_MS,
  );
}

// Resolve an `at` node inside a task title. The platform post shape often puts
// only the mention placeholder key (`@_user_N`) in `node.user_id` and leaves
// `user_name` empty; the display name is carried by the message-level mentions
// list. Unresolved targets are omitted so placeholder keys or open_ids never
// reach the projected title.
function taskTitleMention(node: Record<string, unknown>, mentions: readonly HistoryMention[]): string {
  const inlineName = typeof node.user_name === 'string' ? node.user_name.trim() : '';
  if (inlineName) return `@${inlineName}`;
  const target = typeof node.user_id === 'string' ? node.user_id.trim() : '';
  if (!target) return '';
  if (target.toLowerCase() === 'all') return '@所有人';
  const known = mentions.find(m => m.key === target
    || m.id === target || m.openId === target || m.appId === target
    || m.userId === target || m.unionId === target);
  return known?.name.trim() ? `@${known.name.trim()}` : '';
}

// Only project the visible task title. Media keys, unlabelled mentions and
// unrelated task fields do not belong in the history bubble or quote preview.
function historyTaskSummary(summary: unknown, mentions: readonly HistoryMention[] = []): string {
  if (!isPlainObject(summary)) return '';
  const { title, content } = resolvePostBody(summary);
  const lines = content.map(paragraph => {
    const nodes = Array.isArray(paragraph) ? paragraph : [paragraph];
    return nodes.map(node => {
      if (!isPlainObject(node)) return '';
      switch (node.tag) {
        case 'text':
        case 'a':
        case 'md':
        case 'code_block':
          return typeof node.text === 'string' ? node.text : '';
        case 'at':
          return taskTitleMention(node, mentions);
        default:
          return '';
      }
    }).join('').trim();
  });
  return [typeof title === 'string' ? title.trim() : '', ...lines].filter(Boolean).join('\n');
}

// Calendar and task message dates from IM are Unix milliseconds encoded as strings.
function historyAgendaTime(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return undefined;
  const ms = Number(value);
  return ms > 0 && Number.isFinite(new Date(ms).getTime()) ? ms : undefined;
}

export interface BuildStructuredMessageOptions {
  cardSnapshot?: CardSnapshotEntry;
  resolvedCard?: {
    text: string;
    structuredContent: string;
    updateTime?: number;
  } | null;
  larkAppId?: string;
  mentionNames?: ReadonlyMap<string, string>;
}

function systemNotice(raw: string): string {
  let value: unknown;
  try { value = JSON.parse(raw); }
  catch {
    const trimmed = raw.trimStart();
    return trimmed.startsWith('{') || trimmed.startsWith('[') ? '' : raw;
  }
  if (typeof value === 'string') return value;
  if (!isPlainObject(value)) return '';
  if (typeof value.template !== 'string') return typeof value.text === 'string' ? value.text : '';
  const template = value.template;
  let complete = true;
  const notice = template.replace(/\{([^{}]+)\}/g, (_match, key: string) => {
    if (key === 'divider_text' && isPlainObject(value.divider_text) && typeof value.divider_text.text === 'string') {
      return value.divider_text.text;
    }
    if (key === 'from_user' || key === 'to_chatters') {
      const users = value[key];
      if (Array.isArray(users) && users.length && users.every(name => typeof name === 'string' && name.trim())) {
        return users.join(', ');
      }
    }
    complete = false;
    return '';
  });
  return complete ? notice : typeof value.text === 'string' ? value.text : '';
}

export function buildStructuredHistoryMessage(
  rawMsg: any,
  options: BuildStructuredMessageOptions = {},
): StructuredHistoryMessage {
  const mentionOptions: MentionNameResolutionOptions | undefined =
    options.larkAppId || options.mentionNames
      ? { larkAppId: options.larkAppId, mentionNames: options.mentionNames }
      : undefined;
  const parsed = parseApiMessage(rawMsg, undefined, { resolveMentions: true, ...mentionOptions });
  const msgType = parsed.msgType;
  const rawContent = typeof rawMsg?.body?.content === 'string' ? rawMsg.body.content : '';
  const deleted = rawMsg?.deleted === true;
  const updated = rawMsg?.updated === true;
  const createTime = Number(parsed.createTime) || undefined;
  const updateTime = Number(rawMsg?.update_time) || options.resolvedCard?.updateTime || undefined;
  const parentId = typeof rawMsg?.parent_id === 'string' && rawMsg.parent_id.trim()
    ? rawMsg.parent_id.trim()
    : undefined;
  const rootId = typeof rawMsg?.root_id === 'string' && rawMsg.root_id.trim()
    ? rawMsg.root_id.trim()
    : undefined;
  const threadId = typeof rawMsg?.thread_id === 'string' && rawMsg.thread_id.trim()
    ? rawMsg.thread_id.trim()
    : undefined;

  const mentions = extractHistoryMentions(rawMsg, mentionOptions);
  const declaredNumericKeys = collectNumericPrefixedMentionKeys(rawMsg?.mentions);
  let content = parsed.content;
  let card: HistoryCardData | undefined;
  let parts: HistoryMessagePart[] = [];

  if (deleted) {
    parts = [{ type: 'system', text: '此消息已撤回' }];
  } else if (msgType === 'text') {
    let text = rawContent;
    try {
      const obj = JSON.parse(rawContent);
      if (typeof obj?.text === 'string') text = obj.text;
    } catch { /* raw text fallback */ }
    parts = parseInlineTextParts(text, mentions, undefined, true, declaredNumericKeys);
  } else if (msgType === 'post') {
    parts = parsePostParts(rawContent, mentions, options.mentionNames, declaredNumericKeys);
  } else if (msgType === 'image') {
    try {
      const obj = JSON.parse(rawContent);
      const imageKey = typeof obj?.image_key === 'string' ? obj.image_key.trim() : '';
      parts = imageKey ? [{ type: 'image', imageKey }] : [{ type: 'unsupported', msgType, text: content }];
    } catch {
      parts = [{ type: 'unsupported', msgType, text: content }];
    }
  } else if (msgType === 'file') {
    try {
      const obj = JSON.parse(rawContent);
      const fileKey = typeof obj?.file_key === 'string' ? obj.file_key.trim() : '';
      const fileName = typeof obj?.file_name === 'string' ? obj.file_name : undefined;
      const fileSize = parsePositiveNumber(obj?.file_size);
      parts = fileKey
        ? [{ type: 'file', fileKey, ...(fileName ? { fileName } : {}), ...(fileSize ? { fileSize } : {}) }]
        : [{ type: 'unsupported', msgType, text: content }];
    } catch {
      parts = [{ type: 'unsupported', msgType, text: content }];
    }
  } else if (msgType === 'audio') {
    const meta = extractAudioMeta(rawContent);
    parts = meta
      ? [{ type: 'audio', fileKey: meta.fileKey, ...(meta.durationMs ? { durationMs: meta.durationMs } : {}) }]
      : [{ type: 'unsupported', msgType, text: content }];
  } else if (msgType === 'media') {
    try {
      const obj = JSON.parse(rawContent);
      const fileKey = typeof obj?.file_key === 'string' ? obj.file_key.trim() : '';
      const imageKey = typeof obj?.image_key === 'string' ? obj.image_key.trim() : undefined;
      const fileName = typeof obj?.file_name === 'string' ? obj.file_name : undefined;
      const durationMs = parsePositiveNumber(obj?.duration);
      parts = fileKey
        ? [{
          type: 'video',
          fileKey,
          ...(imageKey ? { imageKey } : {}),
          ...(fileName ? { fileName } : {}),
          ...(durationMs ? { durationMs } : {}),
        }]
        : [{ type: 'unsupported', msgType, text: content }];
    } catch {
      parts = [{ type: 'unsupported', msgType, text: content }];
    }
  } else if (msgType === 'sticker') {
    try {
      const obj = JSON.parse(rawContent);
      const fileKey = typeof obj?.file_key === 'string' ? obj.file_key.trim() : '';
      parts = fileKey ? [{ type: 'sticker', fileKey }] : [{ type: 'unsupported', msgType, text: content }];
    } catch {
      parts = [{ type: 'unsupported', msgType, text: content }];
    }
  } else if (msgType === 'merge_forward') {
    parts = [{ type: 'merge_forward', messageId: parsed.messageId, title: '合并转发消息' }];
  } else if (msgType === 'interactive') {
    if (options.resolvedCard?.text) {
      content = options.resolvedCard.text;
    }
    const liveObj = tryParseCardJson(rawContent);
    const snapshot = options.cardSnapshot;

    // Prefer our exact outbound Schema 2.0/1.0 snapshot unless Feishu reports a
    // genuinely newer update_time (e.g., card updated via callback token, CLI,
    // or another process after the snapshot was recorded — regardless of whether
    // the list payload arrived in Format A or full schema).
    const snapshotStale = isCardSnapshotStale(updateTime, snapshot);

    if (snapshot && !snapshotStale) {
      card = normalizeCardData(snapshot.card, 'cache', content) ?? undefined;
    }
    if (!card && options.resolvedCard?.structuredContent) {
      const resolvedObj = tryParseCardJson(options.resolvedCard.structuredContent);
      // Use the structural test so a JSON Schema 2.0 upgrade placeholder is not
      // normalized into a "resolved" card (which would skip background hydration).
      if (resolvedObj && !isUpgradeFallbackCardContent(options.resolvedCard.structuredContent)) {
        card = normalizeCardData(resolvedObj, 'merged', content) ?? undefined;
      }
    }
    if (!card && liveObj && !isUpgradeFallbackCardContent(rawContent)) {
      card = normalizeCardData(liveObj, 'live', content) ?? undefined;
    }
    parts = [{ type: 'card', ...(card ? { card } : {}), fallbackText: content }];
  } else if (msgType === 'share_chat') {
    try {
      const obj = JSON.parse(rawContent);
      parts = [{
        type: 'share_chat',
        ...(typeof obj?.chat_id === 'string' ? { chatId: obj.chat_id } : {}),
        ...(typeof obj?.name === 'string' ? { name: obj.name } : {}),
      }];
    } catch {
      parts = [{ type: 'share_chat' }];
    }
  } else if (msgType === 'share_user') {
    try {
      const obj = JSON.parse(rawContent);
      parts = [{
        type: 'share_user',
        ...(typeof obj?.user_id === 'string' ? { userId: obj.user_id } : {}),
        ...(typeof obj?.name === 'string' ? { name: obj.name } : {}),
      }];
    } catch {
      parts = [{ type: 'share_user' }];
    }
  } else if (msgType === 'calendar' || msgType === 'share_calendar_event' || msgType === 'general_calendar' || msgType === 'todo') {
    let body: Record<string, unknown> = {};
    try {
      const value: unknown = JSON.parse(rawContent);
      if (isPlainObject(value)) body = value;
    } catch { /* Render just the message kind if the body is unavailable. */ }
    if (msgType === 'todo') {
      content = historyTaskSummary(body.summary, mentions);
      parts = [{ type: 'task', summary: content, dueMs: historyAgendaTime(body.due_time) }];
    } else {
      content = typeof body.summary === 'string' ? body.summary.trim() : '';
      parts = [{ type: 'calendar', summary: content, startMs: historyAgendaTime(body.start_time), endMs: historyAgendaTime(body.end_time) }];
    }
  } else if (msgType === 'system') {
    content = systemNotice(rawContent);
    parts = [{ type: 'system', text: content }];
  } else if (msgType === 'vote') {
    let vote: unknown;
    try { vote = JSON.parse(rawContent); } catch { /* An unreadable vote still has a known message type. */ }
    const topic = isPlainObject(vote) && typeof vote.topic === 'string' ? vote.topic.trim() : '';
    const options = topic && isPlainObject(vote) && Array.isArray(vote.options)
      ? vote.options.filter((option): option is string => typeof option === 'string' && Boolean(option.trim())) : [];
    content = topic;
    parts = [{ type: 'vote', topic, options }];
  } else {
    parts = [{ type: 'unsupported', msgType, text: content }];
  }

  return {
    messageId: parsed.messageId,
    senderId: parsed.senderId,
    senderType: parsed.senderType,
    ...(parsed.senderName ? { senderName: parsed.senderName } : {}),
    msgType,
    content,
    ...(createTime ? { createTime } : {}),
    parts,
    ...(mentions.length > 0 ? { mentions } : {}),
    ...(parentId ? { parentId } : {}),
    ...(rootId ? { rootId } : {}),
    ...(threadId ? { threadId } : {}),
    ...(deleted ? { deleted: true } : {}),
    ...(updated ? { updated: true } : {}),
    ...(updateTime ? { updateTime } : {}),
    ...(card ? { card } : {}),
    ...((rawMsg as { __protectedRedacted?: boolean } | null | undefined)?.__protectedRedacted === true
      ? { protectedRedacted: true }
      : {}),
    ...((rawMsg as { __protectionFence?: boolean } | null | undefined)?.__protectionFence === true
      ? { protectionFence: true }
      : {}),
  };
}

// ─── Reactions Aggregation & Rate-Limited Batch Fetch ────────────────────────

export function aggregateMessageReactions(items: readonly LarkMessageReactionItem[]): HistoryReaction[] {
  const byEmoji = new Map<string, { count: number; operators: HistoryReactionOperator[]; seenOps: Set<string> }>();
  for (const item of items) {
    const emojiType = typeof item.emojiType === 'string' ? item.emojiType.trim() : '';
    if (!emojiType) continue;
    let bucket = byEmoji.get(emojiType);
    if (!bucket) {
      bucket = { count: 0, operators: [], seenOps: new Set() };
      byEmoji.set(emojiType, bucket);
    }
    bucket.count += 1;
    if (item.operatorId) {
      const opKey = `${item.operatorType ?? 'user'}:${item.operatorId}`;
      if (!bucket.seenOps.has(opKey)) {
        bucket.seenOps.add(opKey);
        bucket.operators.push({ id: item.operatorId, type: item.operatorType ?? 'user' });
      }
    }
  }
  const out: HistoryReaction[] = [];
  for (const [emojiType, bucket] of byEmoji) {
    out.push({
      emojiType,
      count: bucket.count,
      ...(bucket.operators.length > 0 ? { operators: bucket.operators } : {}),
    });
  }
  return out;
}

export async function fetchReactionsBatch(
  messageIds: readonly string[],
  fetcher: (messageId: string, signal?: AbortSignal) => Promise<LarkMessageReactionList>,
  options: {
    concurrency?: number;
    perRequestTimeoutMs?: number;
    totalBudgetMs?: number;
  } = {},
): Promise<Map<string, HistoryReactionSnapshot>> {
  const uniqueIds = [...new Set(messageIds.filter(id => MESSAGE_ID_RE.test(id)))];
  const results = new Map<string, HistoryReactionSnapshot>();
  if (uniqueIds.length === 0) return results;

  const concurrency = Math.max(1, Math.min(options.concurrency ?? REACTION_CONCURRENCY, uniqueIds.length));
  const perRequestTimeoutMs = options.perRequestTimeoutMs ?? REACTION_PER_REQUEST_TIMEOUT_MS;
  const deadline = Date.now() + (options.totalBudgetMs ?? REACTION_TOTAL_BUDGET_MS);

  let cursor = 0;
  async function worker(): Promise<void> {
    while (cursor < uniqueIds.length) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const idx = cursor++;
      const messageId = uniqueIds[idx]!;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), Math.min(perRequestTimeoutMs, remaining));
      try {
        const result = await fetcher(messageId, controller.signal);
        results.set(messageId, {
          reactions: aggregateMessageReactions(result.items),
          reactionsComplete: result.reactionsComplete,
        });
      } catch {
        // Errors and timeouts are unknown, never authoritative empty snapshots.
        results.set(messageId, { reactions: [], reactionsComplete: false });
      } finally {
        clearTimeout(timeout);
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results;
}

// ─── MIME Detection & Security Headers ───────────────────────────────────────

function looksLikeXmlOrHtmlText(buf: Buffer): 'image/svg+xml' | 'text/html; charset=utf-8' | 'application/xml' | null {
  const sample = buf.subarray(0, Math.min(buf.length, 1024)).toString('utf8').replace(/^\uFEFF/, '').trimStart();
  if (!sample) return null;
  const lower = sample.toLowerCase();
  if (lower.startsWith('<svg') || (lower.startsWith('<?xml') && lower.includes('<svg')) || (lower.startsWith('<!--') && lower.includes('<svg'))) {
    return 'image/svg+xml';
  }
  if (
    lower.startsWith('<!doctype html')
    || lower.startsWith('<html')
    || lower.startsWith('<head')
    || lower.startsWith('<body')
    || lower.startsWith('<script')
    || lower.startsWith('<iframe')
    || (lower.startsWith('<!--') && (lower.includes('<html') || lower.includes('<script')))
  ) {
    return 'text/html; charset=utf-8';
  }
  if (lower.startsWith('<?xml')) {
    return 'application/xml';
  }
  return null;
}

function sniffMagicMime(buf: Buffer, fileName?: string): string | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buf.length >= 6 && (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a')) {
    return 'image/gif';
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WAVE') {
    return 'audio/wav';
  }
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return 'image/bmp';
  }
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'OggS') {
    return 'audio/ogg';
  }
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'fLaC') {
    return 'audio/flac';
  }
  if (buf.length >= 3 && buf.subarray(0, 3).toString('ascii') === 'ID3') {
    return 'audio/mpeg';
  }
  if (buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) {
    return (buf[1] & 0x06) === 0x00 ? 'audio/aac' : 'audio/mpeg';
  }
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('ascii');
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
    if (brand === 'M4A ') return 'audio/mp4';
    if (brand === 'qt  ') return 'video/quicktime';
    return 'video/mp4';
  }
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    const ext = fileName ? extname(fileName).toLowerCase() : '';
    return ext === '.weba' ? 'audio/webm' : 'video/webm';
  }
  if (buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') {
    return 'application/pdf';
  }
  return null;
}

export function detectMediaMime(buf: Buffer, fileName?: string): string {
  // 1. Magic-byte sniffing for binary formats first.
  const magic = sniffMagicMime(buf, fileName);
  if (magic) return magic;

  // 2. Actively sniff SVG / HTML / XML before trusting any filename extension so
  //    an SVG/HTML payload renamed to .png still gets classified as active content.
  const activeMime = looksLikeXmlOrHtmlText(buf);
  if (activeMime) return activeMime;

  // 3. Fallback to extension mapping ONLY for non-inline types (never promote
  //    arbitrary bytes into an inline-renderable image/audio/video by filename).
  if (fileName) {
    const ext = extname(fileName).toLowerCase();
    const mapped = ext ? EXT_TO_MIME[ext] : undefined;
    if (mapped && !isSafeInlineMime(mapped)) return mapped;
  }

  return 'application/octet-stream';
}

export function isSafeInlineMime(mime: string): boolean {
  const base = mime.split(';')[0]!.trim().toLowerCase();
  return SAFE_INLINE_MIMES.has(base);
}

export function sanitizeDownloadFilename(rawName?: string, fallback: string = 'attachment'): string {
  const cleaned = String(rawName ?? '')
    .replace(/[\r\n\0"\\]/g, '')
    .replace(/[/\\]+/g, '_')
    .trim()
    .slice(0, 180);
  return cleaned || fallback;
}

export function buildMediaResponseHeaders(
  buf: Buffer,
  options: { fileName?: string; forceDownload?: boolean; cacheMaxAgeSec?: number } = {},
): Record<string, string> {
  const mime = detectMediaMime(buf, options.fileName);
  const inline = !options.forceDownload && isSafeInlineMime(mime);
  const safeName = sanitizeDownloadFilename(options.fileName, 'file');
  const asciiName = safeName.replace(/[^\x20-\x7e]/g, '_') || 'file';
  const disposition = inline
    ? 'inline'
    : `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`;
  const maxAge = Math.max(0, Math.floor(options.cacheMaxAgeSec ?? 300));
  return {
    'Content-Type': mime,
    'Content-Length': String(buf.length),
    'Content-Disposition': disposition,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cache-Control': `private, max-age=${maxAge}`,
  };
}

// ─── Media & Merge-Forward Session Ownership Verification ────────────────────

export interface OwnershipVerifyDeps {
  getMessageDetail?: typeof getMessageDetail;
  getMessageThreadId?: typeof getMessageThreadId;
  accessRegistry?: SessionHistoryAccessRegistry;
  getCardSnapshot?: (messageId: string) => Record<string, unknown> | undefined;
}

export type OwnershipVerifyResult =
  | { ok: true; primaryMessageId?: string; fallbackMessageIds: string[]; detail?: any }
  | { ok: false; status: 400 | 403 | 404 | 502; error: string };

function itemContainsResourceKey(item: any, resourceKey: string, cachedCard?: Record<string, unknown>): boolean {
  const msgType = typeof item?.msg_type === 'string' ? item.msg_type : 'text';
  const rawContent = typeof item?.body?.content === 'string' ? item.body.content : '';
  const keys = new Set<string>();
  for (const res of extractResources(msgType, rawContent)) {
    if (res.key) keys.add(res.key);
  }
  const structured = buildStructuredHistoryMessage(item);
  for (const rk of collectPartResourceKeys(structured.parts)) keys.add(rk);
  for (const rk of collectCardResourceKeys(structured.card)) keys.add(rk);
  if (msgType === 'interactive') {
    const parsedLive = tryParseCardJson(rawContent);
    if (parsedLive) {
      const normalized = normalizeCardData(parsedLive, 'live');
      for (const rk of collectCardResourceKeys(normalized ?? undefined)) keys.add(rk);
    }
  }
  if (cachedCard) {
    const normalizedCached = normalizeCardData(cachedCard, 'cache');
    for (const rk of collectCardResourceKeys(normalizedCached ?? undefined)) keys.add(rk);
  }
  return keys.has(resourceKey);
}

export async function verifySessionMessageAccess(
  session: SessionHistorySessionRecord,
  appId: string,
  messageId: string,
  resourceKey?: string,
  deps: OwnershipVerifyDeps = {},
): Promise<OwnershipVerifyResult> {
  if (!MESSAGE_ID_RE.test(messageId)) {
    return { ok: false, status: 400, error: 'invalid_message_id' };
  }
  if (resourceKey !== undefined && !RESOURCE_KEY_RE.test(resourceKey)) {
    return { ok: false, status: 400, error: 'invalid_resource_key' };
  }

  const registry = deps.accessRegistry ?? sessionHistoryAccessRegistry;
  const fetchDetail = deps.getMessageDetail ?? getMessageDetail;
  const fetchThreadId = deps.getMessageThreadId ?? getMessageThreadId;
  const lookupSnapshot = deps.getCardSnapshot ?? (id => getCardSnapshotEntry(id)?.card);

  // Fast path: merge-forward child resource previously verified when expanding a
  // verified outer merge-forward belonging to this session.
  if (resourceKey) {
    const preVerified = registry.getResource(session.sessionId, session.chatId, messageId, resourceKey);
    if (preVerified) {
      return {
        ok: true,
        ...(preVerified.primaryMessageId ? { primaryMessageId: preVerified.primaryMessageId } : {}),
        fallbackMessageIds: preVerified.fallbackMessageIds,
      };
    }
  }

  let detail: any;
  try {
    detail = await fetchDetail(appId, messageId, { userCardContent: false });
  } catch {
    return { ok: false, status: 404, error: 'message_not_found' };
  }
  const item = detail?.items?.[0];
  if (!item) {
    return { ok: false, status: 404, error: 'message_not_found' };
  }

  const msgChatId = typeof item.chat_id === 'string' ? item.chat_id.trim() : '';
  if (!msgChatId || msgChatId !== session.chatId) {
    return { ok: false, status: 403, error: 'message_not_in_session' };
  }

  // For thread-scoped sessions, also enforce thread/root membership so a caller
  // cannot fetch messages/attachments from a different topic in the same group.
  // Fail closed when a non-chat session lacks rootMessageId.
  if (session.scope !== 'chat') {
    if (!session.rootMessageId) {
      return { ok: false, status: 403, error: 'message_not_in_session' };
    }
    const sameRoot = item.message_id === session.rootMessageId || item.root_id === session.rootMessageId;
    if (!sameRoot) {
      const msgThreadId = typeof item.thread_id === 'string' ? item.thread_id.trim() : '';
      let expectedThreadId = registry.getThreadId(session.sessionId, session.chatId);
      if (!expectedThreadId && msgThreadId) {
        expectedThreadId = (await fetchThreadId(appId, session.rootMessageId).catch(() => null)) ?? undefined;
        if (expectedThreadId) {
          registry.recordMessages(session.sessionId, session.chatId, [session.rootMessageId], expectedThreadId);
        }
      }
      if (!msgThreadId || !expectedThreadId || msgThreadId !== expectedThreadId) {
        return { ok: false, status: 403, error: 'message_not_in_session' };
      }
    }
  }

  if (resourceKey) {
    let matched = itemContainsResourceKey(item, resourceKey, lookupSnapshot(messageId));
    if (!matched && item.msg_type === 'interactive') {
      try {
        const richDetail = await fetchDetail(appId, messageId, { userCardContent: true });
        const richItem = richDetail?.items?.[0];
        if (richItem && itemContainsResourceKey(richItem, resourceKey)) {
          matched = true;
        }
      } catch { /* fall through to deny */ }
    }
    if (!matched) {
      return { ok: false, status: 403, error: 'resource_not_in_message' };
    }
    registry.recordResource(session.sessionId, session.chatId, messageId, resourceKey, []);
  }

  registry.recordMessages(session.sessionId, session.chatId, [messageId]);
  return { ok: true, fallbackMessageIds: [], detail };
}

// ─── Sender Enrichment Helper ────────────────────────────────────────────────

export interface HistoryEnrichContext {
  appId: string;
  chatId: string;
  self?: SessionHistorySelfIdentity;
  botInfosRaw?: unknown;
  getUserProfile?: typeof getUserProfile;
  listChatBotMembers?: typeof listChatBotMembers;
  listObservedBots?: typeof listLocalObservedBots;
}

function collectHumanSenderIds(messages: readonly StructuredHistoryMessage[], out: Set<string>): void {
  for (const m of messages) {
    if (m.senderType === 'user' && m.senderId) out.add(m.senderId);
    if (m.children?.length) collectHumanSenderIds(m.children, out);
  }
}

function applyEnrichmentRecursive(
  messages: StructuredHistoryMessage[],
  humans: ReadonlyMap<string, { name: string; avatarUrl?: string } | null>,
  botMembers: readonly ChatBotMember[],
  botInfos: unknown,
): StructuredHistoryMessage[] {
  const enriched = enrichHistorySenders(messages, humans, botMembers, botInfos);
  return enriched.map(m => ({
    ...m,
    ...(m.senderAvatar ? { avatarUrl: m.senderAvatar } : {}),
    ...(m.children?.length
      ? { children: applyEnrichmentRecursive(m.children, humans, botMembers, botInfos) }
      : {}),
  }));
}

// Sender metadata is presentation-only. Never let one slow contact or bot probe
// hold the first paint hostage to the much longer general Lark request timeout.
const HISTORY_ENRICHMENT_TIMEOUT_MS = 2_000;

function observedHistoryBotMembers(ctx: HistoryEnrichContext): ChatBotMember[] {
  try {
    const listObserved = ctx.listObservedBots ?? listLocalObservedBots;
    return listObserved(config.session.dataDir, ctx.appId, ctx.chatId).map(observed => ({
      larkAppId: '',
      openId: observed.openId,
      name: observed.name,
      displayName: observed.name,
      source: 'introduce',
      hasTeamRole: false,
      mentionable: true,
      mentionSource: 'observed',
    }));
  } catch {
    return [];
  }
}

export async function enrichStructuredMessages(
  messages: StructuredHistoryMessage[],
  ctx: HistoryEnrichContext,
): Promise<StructuredHistoryMessage[]> {
  const humanIds = new Set<string>();
  collectHumanSenderIds(messages, humanIds);

  const profileFetcher = ctx.getUserProfile ?? getUserProfile;
  const membersFetcher = ctx.listChatBotMembers ?? listChatBotMembers;

  // Start both legs before awaiting either one. The display-cache opt-in is
  // deliberately scoped to history rendering; membership-mutation callers keep
  // their live reads and strict authorization lookups never use this cache.
  const botMembersPromise = withLarkCallTimeout(
    Promise.resolve().then(() => membersFetcher(ctx.appId, ctx.chatId, { cache: true })),
    HISTORY_ENRICHMENT_TIMEOUT_MS,
    'history bot sender enrichment',
  ).catch(() => observedHistoryBotMembers(ctx));
  const senders = new Map<string, { name: string; avatarUrl?: string } | null>();
  const profilesPromise = Promise.all([...humanIds].map(async id => {
    const profile = await withLarkCallTimeout(
      Promise.resolve().then(() => profileFetcher(ctx.appId, id, 'open_id', {
        timeoutMs: HISTORY_ENRICHMENT_TIMEOUT_MS,
      })),
      HISTORY_ENRICHMENT_TIMEOUT_MS,
      'history user sender enrichment',
    ).catch(() => null);
    senders.set(id, profile);
  }));

  const [, resolvedBotMembers] = await Promise.all([profilesPromise, botMembersPromise]);
  const { botMembers, botInfos } = seedSessionHistoryIdentity(
    ctx.appId,
    ctx.self,
    resolvedBotMembers,
    ctx.botInfosRaw,
  );

  return applyEnrichmentRecursive(messages, senders, botMembers, botInfos);
}

// ─── Route Handlers (Mounted in dashboard-ipc-server.ts) ─────────────────────

export interface SessionHistoryRouteDeps {
  findSessionRecord(sessionId: string): SessionHistorySessionRecord | undefined;
  resolveAppId(session: SessionHistorySessionRecord): string | undefined;
  isTransportEnabled(session: SessionHistorySessionRecord, appId: string): boolean;
  readBotInfosRaw(): unknown;
  getSelfIdentity(appId: string): SessionHistorySelfIdentity | undefined;
  errorText(err: unknown): string;
  readLocalHistory?(session: SessionHistorySessionRecord, params: URLSearchParams): Record<string, unknown>;
  listSessionMessagesPage?: typeof listSessionMessagesPage;
  resolveMergedCardContent?: typeof resolveMergedCardContent;
  listMessageReactions?: typeof listMessageReactions;
  fetchMergeForwardItems?: typeof fetchMergeForwardItems;
  downloadMessageResource?: typeof downloadMessageResource;
  getMessageDetail?: typeof getMessageDetail;
  getMessageThreadId?: typeof getMessageThreadId;
  getUserProfile?: typeof getUserProfile;
  listChatBotMembers?: typeof listChatBotMembers;
  accessRegistry?: SessionHistoryAccessRegistry;
  historyCache?: DaemonSessionHistoryCache;
  /**
   * Protected-result boundary for background card hydration. Receives the
   * resolved interactive raw message; returns a redacted placeholder (whose
   * `msg_type` is `'text'`) when the card is protected. The cards route then
   * omits the raw card so hydration cannot restore a secret the list path masked.
   */
  redactCardMessage?: (raw: {
    message_id: string;
    chat_id?: string;
    msg_type: string;
    body: { content: string };
  }, chatId?: string) => unknown;
  /**
   * Synchronous authoritative message redactor used in the send-time finalize so
   * a protection state transition (pending fence -> delivered durable, or a fence
   * begun in an await gap) is captured without an async microtask window. When
   * absent the default durable ProtectedResultStore on config dir is used.
   */
  redactMessage?: (raw: any, chatId?: string) => unknown;
  /**
   * Authoritative batch protection check for direct reaction probes. Returns the
   * ids that must be withheld. When absent the handler uses the durable
   * ProtectedResultStore on config.session.dataDir with a single index scan.
   * A thrown error is fail-closed for the whole batch.
   */
  protectedMessageIds?: (messageIds: readonly string[], chatId?: string) =>
    ReadonlySet<string> | string[] | Promise<ReadonlySet<string> | string[]>;
  /**
   * Whether a chat-wide pending/unknown protection fence is currently active.
   * Used when projecting a fresh page into the cache so a pre-fence stale page
   * cannot clear a fence mask while the fence is still up. A thrown error is
   * fail-closed (treat the fence as active).
   */
  chatFenceActive?: (chatId?: string) => boolean | Promise<boolean>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function collectPartResourceKeys(parts: readonly HistoryMessagePart[] | undefined): string[] {
  if (!parts) return [];
  const keys: string[] = [];
  for (const part of parts) {
    if (part.type === 'paragraph') {
      keys.push(...collectPartResourceKeys(part.children));
    } else if (part.type === 'markdown') {
      keys.push(...extractFeishuCardMarkdownImageKeys(part.text));
    } else if (part.type === 'image') {
      keys.push(part.imageKey);
    } else if (part.type === 'file' || part.type === 'audio' || part.type === 'sticker') {
      keys.push(part.fileKey);
    } else if (part.type === 'video') {
      keys.push(part.fileKey);
      if (part.imageKey) keys.push(part.imageKey);
    }
  }
  return keys;
}

function collectCardResourceKeys(card: HistoryCardData | undefined): string[] {
  if (!card) return [];
  const keys: string[] = [];
  const walk = (node: unknown, depth: number): void => {
    if (depth > 16 || !node) return;
    if (typeof node === 'string') {
      for (const m of node.matchAll(/\bimg_v[0-9]_[A-Za-z0-9_-]{8,128}\b/g)) {
        keys.push(m[0]);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    if (isPlainObject(node)) {
      for (const field of ['img_key', 'image_key', 'file_key'] as const) {
        const val = node[field];
        if (typeof val === 'string' && RESOURCE_KEY_RE.test(val)) keys.push(val);
      }
      for (const val of Object.values(node)) walk(val, depth + 1);
    }
  };
  walk(card.elements, 0);
  return keys;
}

function registerHistoryAccess(
  registry: SessionHistoryAccessRegistry,
  session: SessionHistorySessionRecord,
  messages: readonly StructuredHistoryMessage[],
  threadId?: string,
): void {
  for (const message of messages) {
    if (!message.messageId) continue;
    const resourceKeys = [
      ...collectPartResourceKeys(message.parts),
      ...collectCardResourceKeys(message.card),
    ];
    for (const key of resourceKeys) {
      registry.recordResource(session.sessionId, session.chatId, message.messageId, key, []);
    }
  }
  registry.recordMessages(session.sessionId, session.chatId, messages.map(message => message.messageId), threadId);
}

/** `GET /api/sessions/:sessionId/history` */
export async function handleSessionHistoryGet(
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string,
  deps: SessionHistoryRouteDeps,
): Promise<void> {
  const session = deps.findSessionRecord(sessionId);
  if (!session) return sendJson(res, 404, { ok: false, error: 'session_not_found' });
  if (isSchedulePrivateSessionChatId(session.chatId)) {
    try {
      return sendJson(res, 200, deps.readLocalHistory?.(session, new URL(req.url ?? '/', 'http://localhost').searchParams)
        ?? { ok: true, source: 'local', messages: [], hasMore: false, hint: 'local_history_unavailable' });
    } catch (error) {
      return sendJson(res, error instanceof InvalidLocalHistoryCursorError ? 400 : 503,
        { ok: false, error: error instanceof InvalidLocalHistoryCursorError ? 'invalid_page_token' : 'local_history_unavailable' });
    }
  }
  const appId = deps.resolveAppId(session);
  if (!appId) return sendJson(res, 422, { ok: false, error: 'no_lark_app' });
  if (!deps.isTransportEnabled(session, appId)) {
    return sendJson(res, 200, { ok: true, messages: [], hint: 'no_feishu_transport' });
  }

  const url = new URL(req.url ?? '/', 'http://localhost');
  const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') ?? '80', 10) || 80, 1), 200);
  const pageToken = url.searchParams.get('pageToken')?.trim() || undefined;
  const includeReactions = url.searchParams.get('includeReactions') === '1'
    || url.searchParams.get('includeReactions') === 'true';
  const preferCache = !pageToken && url.searchParams.get('cache') === 'prefer';
  const cacheOnly = !pageToken && url.searchParams.get('cache') === 'only';
  const forceRefresh = !pageToken && !cacheOnly && url.searchParams.get('refresh') === '1';
  const preload = url.searchParams.get('preload') === '1';
  const resolveAllCards = !preload && url.searchParams.get('cardResolve') === 'all';
  const historyCache = deps.historyCache ?? getDaemonSessionHistoryCache();

  const listPage = deps.listSessionMessagesPage ?? listSessionMessagesPage;
  const resolveCard = deps.resolveMergedCardContent ?? resolveMergedCardContent;
  const fetchReactions = deps.listMessageReactions ?? listMessageReactions;
  const registry = deps.accessRegistry ?? sessionHistoryAccessRegistry;

  if (preferCache || cacheOnly) {
    let cachedPage: Record<string, unknown> | undefined;
    try {
      const cached = await historyCache.read(session, appId);
      if (cached && Array.isArray(cached.messages) && cached.messages.every(message => (
        isPlainObject(message) && typeof message.messageId === 'string' && message.messageId
      ))) {
        const messages = cached.messages as StructuredHistoryMessage[];
        registerHistoryAccess(registry, session, messages);
        cachedPage = cached;
      }
    } catch {
      // Any malformed cache projection is a miss, never a terminal history error.
    }
    if (cachedPage && typeof historyCache.isProtectedProjection === 'function') {
      // The real cache checks the whole page against one CURRENT durable ledger
      // snapshot, not just the transient fence. This covers memory/unflushed
      // hits whose protection began AND delivered between reads. No await is
      // allowed between this final authority check and sendJson below.
      if (historyCache.isProtectedProjection(session, cachedPage)) cachedPage = undefined;
    } else if (cachedPage && deps.chatFenceActive) {
      // Compatibility for lightweight injected cache doubles. Production uses
      // the full synchronous authority check above; retain the older async fence
      // contract for isolated route tests and alternate cache implementations.
      try {
        const check = deps.chatFenceActive(session.chatId);
        const active = typeof check === 'boolean' ? check : await check;
        if (active) cachedPage = undefined;
      } catch {
        cachedPage = undefined;
      }
    }
    if (cachedPage) {
      sendJson(res, 200, cachedPage);
      return;
    }
    if (cacheOnly) {
      // A deliberate local miss is not an empty conversation. The browser leaves
      // it uncached; only a later hover/foreground read may fall back to Feishu.
      sendJson(res, 200, {
        ok: true,
        scope: session.scope ?? 'thread',
        ownerOpenId: session.ownerOpenId,
        messages: [],
        hasMore: false,
        cacheMiss: true,
      });
      return;
    }
  }

  try {
    // Snapshot card fences before the slow Feishu fetch so a CardKit frame that
    // lands in flight can win over the returned page's stale card (generation guard).
    const cardFenceBaseline = typeof historyCache.captureCardFenceBaseline === 'function'
      ? await historyCache.captureCardFenceBaseline(session, appId)
      : undefined;
    const page = await listPage(appId, {
      scope: session.scope === 'chat' ? 'chat' : 'thread',
      chatId: session.chatId,
      rootMessageId: session.rootMessageId,
      limit,
      pageToken,
    });

    // Inspect snapshots first, invalidating any entry superseded by a newer update_time.
    const snapshots = new Map<string, CardSnapshotEntry>();
    const cardResolveIds: string[] = [];
    const messageUpdateTimeById = new Map<string, number>();
    for (const rawMsg of page.messages) {
      const msgId = typeof rawMsg?.message_id === 'string' ? rawMsg.message_id : '';
      if (!msgId || rawMsg?.msg_type !== 'interactive' || rawMsg?.deleted === true) continue;
      const liveUpdateTime = Number(rawMsg?.update_time) || undefined;
      if (liveUpdateTime !== undefined) messageUpdateTimeById.set(msgId, liveUpdateTime);
      const snap = getCardSnapshotEntry(msgId);
      if (snap && !isCardSnapshotStale(liveUpdateTime, snap)) {
        snapshots.set(msgId, snap);
        continue;
      }
      if (snap) deleteCardSnapshot(msgId);
      const rawContent = typeof rawMsg?.body?.content === 'string' ? rawMsg.body.content : '';
      if (cardContentHasUpgradeFallback(rawContent) || !isFullSchemaCard(tryParseCardJson(rawContent) ?? {})) {
        cardResolveIds.push(msgId);
      }
    }

    // First paint resolves only the newest few cards inside a short budget.
    // A foreground background-refresh can request the rest; idle preloads never
    // spend Feishu QPS on cold card detail reads at all.
    const resolvedCards = new Map<string, { text: string; structuredContent: string; updateTime?: number } | null>();
    const fullyResolvedCardIds = new Set<string>();
    const selectedCardIds = preload
      ? []
      : resolveAllCards
        ? cardResolveIds
        : cardResolveIds.slice(-CARD_RESOLVE_FIRST_PAGE_LIMIT);
    if (selectedCardIds.length > 0) {
      const budgetMs = resolveAllCards ? CARD_RESOLVE_BACKGROUND_BUDGET_MS : CARD_RESOLVE_FIRST_PAGE_BUDGET_MS;
      const deadline = Date.now() + budgetMs;
      const workers = Math.min(CARD_RESOLVE_CONCURRENCY, selectedCardIds.length);
      let cursor = 0;
      await Promise.all(Array.from({ length: workers }, async () => {
        while (cursor < selectedCardIds.length && Date.now() < deadline) {
          const mid = selectedCardIds[cursor++]!;
          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0) break;
          const signal = AbortSignal.timeout(remainingMs);
          // Request-level CAS token: a concurrent resolution that writes first
          // bumps the revision, so this stale write is rejected afterwards.
          const expectedRevision = peekCardSnapshotRevision(mid);
          const resolved = await resolveCard(appId, mid, undefined, {
            timeoutMs: remainingMs,
            signal,
          }).catch(() => null);
          let accepted = false;
          // Protected-result boundary for first-paint card resolution, mirroring
          // /history/cards. A real A/B resolver can return the secret in the A-side
          // visible `text` while B-side structuredContent is only an upgrade
          // placeholder, so probe BOTH sides before adopting any resolver output.
          // A masked/redactor-throw result withholds the whole descriptor (never
          // take the "preserve A-side text" fallback).
          let cardWithheld = false;
          if (resolved && deps.redactCardMessage) {
            if (resolved.structuredContent) {
              try {
                const cardProbe = deps.redactCardMessage({
                  message_id: mid,
                  ...(session.chatId ? { chat_id: session.chatId } : {}),
                  msg_type: 'interactive',
                  body: { content: resolved.structuredContent },
                }, session.chatId);
                if (cardProbe && typeof cardProbe === 'object'
                  && (cardProbe as { msg_type?: string }).msg_type === 'text') {
                  cardWithheld = true;
                }
              } catch {
                cardWithheld = true;
              }
            }
            // A-side plain-text summary: the general redactor returns the SAME
            // raw reference when allowed and a fresh masked object when redacted.
            if (!cardWithheld && typeof resolved.text === 'string' && resolved.text.length > 0) {
              const textRaw = {
                message_id: mid,
                ...(session.chatId ? { chat_id: session.chatId } : {}),
                msg_type: 'text',
                body: { content: JSON.stringify({ text: resolved.text }) },
              };
              try {
                const textProbe = deps.redactCardMessage(textRaw as never, session.chatId);
                if (textProbe !== textRaw) cardWithheld = true;
              } catch {
                cardWithheld = true;
              }
            }
          }
          // Do not positively cache the upgrade placeholder (including its JSON
          // B-face): pinning it would suppress later real resolution. Only a
          // write that wins revision + version CAS may be used as a resolved card.
          if (resolved?.structuredContent && !isUpgradeFallbackCardContent(resolved.structuredContent) && !cardWithheld) {
            accepted = recordResolvedCardSnapshot(mid, resolved.structuredContent, {
              larkAppId: appId,
              chatId: session.chatId,
              ...(resolved.updateTime !== undefined
                ? { messageUpdateTime: resolved.updateTime }
                : messageUpdateTimeById.has(mid)
                  ? { messageUpdateTime: messageUpdateTimeById.get(mid) }
                  : {}),
            }, expectedRevision);
          }
          if (accepted && resolved) {
            fullyResolvedCardIds.add(mid);
            resolvedCards.set(mid, resolved);
          } else if (cardWithheld) {
            // Never attach the redacted/secret resolved card; fall back to the
            // already list-redacted raw projection and defer for /cards.
            resolvedCards.set(mid, null);
          } else {
            // Preserve useful resolver A-side text, but never adopt a degraded or
            // CAS-losing B-side card. The id remains deferred for /cards retry.
            resolvedCards.set(mid, resolved ? { ...resolved, structuredContent: '' } : null);
          }
        }
      }));
    }
    // Cold cards the first-paint pass did not fully resolve. The client hydrates
    // exactly these ids via /cards — including Format A cards that already carry a
    // partial `card` — so the `!card` scan alone cannot skip them.
    const deferredCardIds = cardResolveIds.filter(mid => !fullyResolvedCardIds.has(mid));
    const deferredCardCount = deferredCardIds.length;

    const selfIdentity = deps.getSelfIdentity(appId);
    const botInfosRaw = deps.readBotInfosRaw();
    const mentionNames = buildHistoryMentionNames(appId, page.messages, {
      ...selfIdentity,
      botInfosRaw,
    });
    const structured = page.messages.map((rawMsg: any) => {
      const msgId = typeof rawMsg?.message_id === 'string' ? rawMsg.message_id : '';
      return buildStructuredHistoryMessage(rawMsg, {
        cardSnapshot: msgId ? snapshots.get(msgId) : undefined,
        resolvedCard: msgId ? (resolvedCards.get(msgId) ?? null) : null,
        larkAppId: appId,
        mentionNames,
      });
    });
    registerHistoryAccess(registry, session, structured, page.threadId);

    // The slow first-paint card resolution / enrichment can span protection
    // state transitions (pending fence -> delivered durable, or a fence begun in
    // an await gap). Re-run the SYNCHRONOUS authoritative redactor over the raw
    // page at the two latest points: before the reaction fetch (so operators are
    // not requested for now-protected ids) and again in the send-time critical
    // section. The final pass has no await before sendJson, so no microtask can
    // open a check-then-act window, and it reuses the canonical projection (no
    // mentions / parent / root / thread references survive).
    const redactNow: (raw: any, chatId?: string) => unknown = deps.redactMessage ?? defaultRedactMessage;
    const classifyLive = (rawMsg: any): { masked: boolean; redacted: any; fence: boolean } => {
      try {
        const redacted = redactNow(rawMsg, session.chatId);
        const masked = redacted !== rawMsg;
        return {
          masked,
          redacted: masked ? redacted : rawMsg,
          fence: masked && (redacted as { __protectionFence?: boolean })?.__protectionFence === true,
        };
      } catch {
        // Redactor unavailable: fail closed with a generic canonical mask.
        return { masked: true, redacted: undefined, fence: false };
      }
    };

    const preProtection = new Map<string, ReturnType<typeof classifyLive>>();
    for (const rawMsg of page.messages) {
      const mid = typeof rawMsg?.message_id === 'string' ? rawMsg.message_id : '';
      if (mid) preProtection.set(mid, classifyLive(rawMsg));
    }

    const reactionWithheldIds = new Set<string>([
      ...structured.filter(m => m.protectedRedacted === true || m.protectionFence === true).map(m => m.messageId),
      ...[...preProtection.entries()].filter(([, decision]) => decision.masked).map(([mid]) => mid),
    ]);
    const reactionIds = structured
      .filter(m => !m.deleted && !reactionWithheldIds.has(m.messageId))
      .map(m => m.messageId);

    const [enriched, reactionMap] = await Promise.all([
      enrichStructuredMessages(structured, {
        appId,
        chatId: session.chatId,
        self: deps.getSelfIdentity(appId),
        botInfosRaw: deps.readBotInfosRaw(),
        getUserProfile: deps.getUserProfile,
        listChatBotMembers: deps.listChatBotMembers,
      }),
      includeReactions && reactionIds.length > 0
        ? fetchReactionsBatch(
          reactionIds,
          (mid, signal) => fetchReactions(appId, mid, signal ? { signal } : undefined),
        )
        : Promise.resolve(null),
    ]);

    // Send-time critical section: re-classify every raw row synchronously and
    // build the final rows with NO await between this loop and sendJson. A
    // protection transition during the reaction/enrichment await is caught here;
    // a transition scheduled after this synchronous block cannot alter the
    // already-stringified response.
    const enrichedById = new Map(enriched.map(m => [m.messageId, m]));
    const messages: StructuredHistoryMessage[] = page.messages.map((rawMsg: any) => {
      const mid = typeof rawMsg?.message_id === 'string' ? rawMsg.message_id : '';
      const decision = classifyLive(rawMsg);
      if (decision.masked) {
        let canonical: StructuredHistoryMessage;
        if (decision.redacted && typeof decision.redacted === 'object') {
          const built = buildStructuredHistoryMessage(decision.redacted, {
            cardSnapshot: undefined,
            resolvedCard: null,
          });
          canonical = toProtectedProjection(built, decision.fence);
        } else {
          canonical = toProtectedProjection({
            messageId: mid,
            senderId: '',
            senderType: 'unknown',
            msgType: 'text',
            content: PROTECTED_RESULT_PLACEHOLDER,
            createTime: typeof rawMsg?.create_time === 'string' ? Number(rawMsg.create_time) || undefined : undefined,
            parts: [{ type: 'text', text: PROTECTED_RESULT_PLACEHOLDER }],
          }, decision.fence);
        }
        return { ...canonical, reactions: [], reactionsComplete: false };
      }
      const row = enrichedById.get(mid) ?? structured.find(m => m.messageId === mid)!;
      if (reactionWithheldIds.has(mid)) return { ...row, reactions: [], reactionsComplete: false };
      if (reactionMap) {
        // A missing/budget-skipped entry is unknown, not an authoritative empty set.
        const snapshot = reactionMap.get(mid);
        return {
          ...row,
          reactions: snapshot?.reactions ?? [],
          reactionsComplete: snapshot?.reactionsComplete ?? false,
        };
      }
      // Reactions were not requested: preserve `reactions === undefined` so the
      // browser's on-demand hydration still fires (do not fabricate an empty array).
      return row;
    });

    const responseBody = {
      ok: true,
      scope: session.scope ?? 'thread',
      ownerOpenId: session.ownerOpenId,
      messages,
      hasMore: page.hasMore,
      ...(page.hasMore && page.pageToken ? { pageToken: page.pageToken } : {}),
      ...(deferredCardCount > 0 ? { deferredCardCount, deferredCardIds } : {}),
    };
    sendJson(res, 200, responseBody);
    if (!pageToken && (preferCache || forceRefresh || preload)) {
      // A remote preload is also a cache warm: it deliberately skips cold card
      // resolution, but its final protected list projection is still reusable.
      // Projection and disk I/O happen after the response. The bounded memory
      // copy is immediately visible to the next cache-preferred open. Resolve the
      // current fence state at merge time so a pre-fence stale page cannot clear
      // an active fence mask; a predicate failure is fail-closed (fence active).
      void (async () => {
        let fenceActive: boolean | undefined;
        if (deps.chatFenceActive) {
          try {
            fenceActive = Boolean(await deps.chatFenceActive(session.chatId));
          } catch {
            fenceActive = true;
          }
        }
        if (fenceActive) {
          // The response was already finalized before this asynchronous check.
          // It may contain raw rows that predate the fence; reconcileRemotePage
          // can preserve an existing mask but cannot make such a new raw row safe.
          // Drop the whole projection and let the next read take the live,
          // authoritatively redacted path instead of caching a pre-fence page.
          return;
        }
        try {
          await historyCache.storeRemote(session, appId, responseBody, { cardFenceBaseline, fenceActive });
        } catch { /* cache projection must never change the history response */ }
      })();
    }
  } catch (err: unknown) {
    if (err instanceof InvalidSessionHistoryCursorError) {
      sendJson(res, 400, { ok: false, error: 'invalid_page_token' });
    } else {
      sendJson(res, 502, { ok: false, error: deps.errorText(err) });
    }
  }
}

/** `GET /api/sessions/:sessionId/history/reactions?messageIds=om_1,om_2` */
export async function handleSessionHistoryReactionsGet(
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string,
  deps: SessionHistoryRouteDeps,
): Promise<void> {
  const session = deps.findSessionRecord(sessionId);
  if (!session) return sendJson(res, 404, { ok: false, error: 'session_not_found' });
  const appId = deps.resolveAppId(session);
  if (!appId) return sendJson(res, 422, { ok: false, error: 'no_lark_app' });
  if (!deps.isTransportEnabled(session, appId)) {
    return sendJson(res, 200, { ok: true, reactionsByMessageId: {} });
  }

  const url = new URL(req.url ?? '/', 'http://localhost');
  const rawParam = url.searchParams.get('messageIds') ?? '';
  const requestedIds = [...new Set(
    rawParam
      .split(',')
      .map(s => s.trim())
      .filter(id => MESSAGE_ID_RE.test(id)),
  )].slice(0, 80);

  if (requestedIds.length === 0) {
    return sendJson(res, 200, { ok: true, reactionsByMessageId: {} });
  }

  const registry = deps.accessRegistry ?? sessionHistoryAccessRegistry;
  // Only fetch reactions for messages verified to belong to this session.
  const authorizedIds: string[] = [];
  for (const mid of requestedIds) {
    if (registry.hasMessage(session.sessionId, session.chatId, mid)) {
      authorizedIds.push(mid);
    }
  }
  // Defense in depth for a direct /reactions probe: never return operator data
  // for a message the cache has marked protected. Resolve the production global
  // cache by default (the route deps omit historyCache in the real server), so a
  // pre-warmed protected marker is honored even without an injected dep. A cache
  // read failure is fail-closed: with protection state unreadable, serve no
  // operators rather than risk leaking them.
  const reactionCache = deps.historyCache ?? getDaemonSessionHistoryCache();
  let protectedIds = new Set<string>();
  try {
    const snapshot = await reactionCache.read(session, appId);
    const cachedMessages = Array.isArray(snapshot?.messages)
      ? snapshot.messages as StructuredHistoryMessage[]
      : [];
    protectedIds = new Set(
      cachedMessages.filter(m => m?.protectedRedacted === true).map(m => m.messageId),
    );
  } catch {
    return sendJson(res, 200, { ok: true, reactionsByMessageId: {} });
  }
  const cacheSafeIds = authorizedIds.filter(id => !protectedIds.has(id));
  // Cache miss/eviction must not imply "unprotected": consult the durable
  // ProtectedResultStore boundary (or an injected batch checker) once for every
  // remaining id. A checker error is fail-closed for the whole batch.
  const batchCheck = deps.protectedMessageIds ?? defaultProtectedMessageIds;
  let storeProtected = new Set<string>();
  try {
    storeProtected = new Set(await batchCheck(cacheSafeIds, session.chatId));
  } catch {
    storeProtected = new Set(cacheSafeIds);
  }
  const safeIds = cacheSafeIds.filter(id => !storeProtected.has(id));
  if (safeIds.length === 0) {
    return sendJson(res, 200, { ok: true, reactionsByMessageId: {} });
  }

  const fetchReactions = deps.listMessageReactions ?? listMessageReactions;
  const map = await fetchReactionsBatch(
    safeIds,
    (mid, signal) => fetchReactions(appId, mid, signal ? { signal } : undefined),
  );
  const reactionsByMessageId: Record<string, HistoryReaction[]> = {};
  const reactionsCompleteByMessageId: Record<string, boolean> = {};
  for (const [mid, snapshot] of map) {
    reactionsByMessageId[mid] = snapshot.reactions;
    reactionsCompleteByMessageId[mid] = snapshot.reactionsComplete;
  }
  sendJson(res, 200, { ok: true, reactionsByMessageId, reactionsCompleteByMessageId });
}

/**
 * `GET /api/sessions/:sessionId/history/cards?messageIds=om_1,om_2`
 *
 * Id-based background card hydration, symmetric to `/history/reactions`. The
 * client resolves exactly the interactive messages that the bounded first paint
 * left as fallback, across any loaded segment (including segments restored from
 * the browser cache). Degraded upgrade-fallback payloads are neither returned as
 * cards nor recorded as a positive snapshot.
 */
export async function handleSessionHistoryCardsGet(
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string,
  deps: SessionHistoryRouteDeps,
): Promise<void> {
  const session = deps.findSessionRecord(sessionId);
  if (!session) return sendJson(res, 404, { ok: false, error: 'session_not_found' });
  if (isSchedulePrivateSessionChatId(session.chatId)) {
    return sendJson(res, 200, { ok: true, source: 'local', cardsByMessageId: {} });
  }
  const appId = deps.resolveAppId(session);
  if (!appId) return sendJson(res, 422, { ok: false, error: 'no_lark_app' });
  if (!deps.isTransportEnabled(session, appId)) {
    return sendJson(res, 200, { ok: true, cardsByMessageId: {} });
  }

  const url = new URL(req.url ?? '/', 'http://localhost');
  const requestedIds = [...new Set(
    (url.searchParams.get('messageIds') ?? '')
      .split(',')
      .map(s => s.trim())
      .filter(id => MESSAGE_ID_RE.test(id)),
  )].slice(0, 80);
  if (requestedIds.length === 0) {
    return sendJson(res, 200, { ok: true, cardsByMessageId: {} });
  }

  // Total budget starts before registry-miss verification so the ownership
  // re-check cannot push resolution past the declared background deadline.
  const deadline = Date.now() + CARD_RESOLVE_BACKGROUND_BUDGET_MS;

  const registry = deps.accessRegistry ?? sessionHistoryAccessRegistry;
  // Fast path: ids already verified/registered by the history reads.
  const authorizedIds = requestedIds.filter(mid => registry.hasMessage(session.sessionId, session.chatId, mid));
  const missedIds = requestedIds.filter(mid => !registry.hasMessage(session.sessionId, session.chatId, mid));
  // The in-memory registry can be empty after a daemon restart/TTL expiry while
  // the browser still holds restored ids. Re-verify each miss against the current
  // session binding (chat/thread) before resolving; never resolve an unverified id.
  if (missedIds.length > 0) {
    const verifyDeps: OwnershipVerifyDeps = {
      accessRegistry: registry,
      ...(deps.getMessageDetail ? { getMessageDetail: deps.getMessageDetail } : {}),
      ...(deps.getMessageThreadId ? { getMessageThreadId: deps.getMessageThreadId } : {}),
    };
    const verifyWorkers = Math.min(CARD_RESOLVE_CONCURRENCY, missedIds.length);
    let verifyCursor = 0;
    await Promise.all(Array.from({ length: verifyWorkers }, async () => {
      while (verifyCursor < missedIds.length) {
        const mid = missedIds[verifyCursor++]!;
        const ownership = await verifySessionMessageAccess(session, appId, mid, undefined, verifyDeps)
          .catch(() => ({ ok: false as const }));
        if (ownership.ok) authorizedIds.push(mid);
      }
    }));
  }
  if (authorizedIds.length === 0) {
    return sendJson(res, 200, { ok: true, cardsByMessageId: {} });
  }

  const resolveCard = deps.resolveMergedCardContent ?? resolveMergedCardContent;
  const cardsByMessageId: Record<string, { card: HistoryCardData; content: string }> = {};
  const workers = Math.min(CARD_RESOLVE_CONCURRENCY, authorizedIds.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: workers }, async () => {
    while (cursor < authorizedIds.length && Date.now() < deadline) {
      const mid = authorizedIds[cursor++]!;
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;
      const signal = AbortSignal.timeout(remainingMs);
      const expectedRevision = peekCardSnapshotRevision(mid);
      const resolved = await resolveCard(appId, mid, undefined, {
        timeoutMs: remainingMs,
        signal,
      }).catch(() => null);
      if (!resolved?.structuredContent) continue;
      // Protected-result boundary: a masked card must never be returned by the
      // hydration endpoint (which otherwise bypasses the list-path redaction).
      // Fail closed when the redactor throws.
      if (deps.redactCardMessage) {
        try {
          const probe = deps.redactCardMessage({
            message_id: mid,
            ...(session.chatId ? { chat_id: session.chatId } : {}),
            msg_type: 'interactive',
            body: { content: resolved.structuredContent },
          }, session.chatId);
          if (probe && typeof probe === 'object' && (probe as { msg_type?: string }).msg_type === 'text') {
            continue;
          }
        } catch {
          continue;
        }
      }
      // Skip the upgrade placeholder (JSON B-face included) but keep real cards
      // that only mention the notice in passing (structural distinction).
      if (isUpgradeFallbackCardContent(resolved.structuredContent)) continue;
      const parsed = tryParseCardJson(resolved.structuredContent);
      const card = parsed ? normalizeCardData(parsed, 'merged', resolved.text) : null;
      if (!card) continue;
      const stored = recordResolvedCardSnapshot(mid, resolved.structuredContent, {
        larkAppId: appId,
        chatId: session.chatId,
        ...(resolved.updateTime !== undefined ? { messageUpdateTime: resolved.updateTime } : {}),
      }, expectedRevision);
      // A CAS loser must not reach the caller either: leave the id deferred so a
      // later pass can read/resolve the currently winning version instead.
      if (!stored) continue;
      cardsByMessageId[mid] = { card, content: resolved.text };
    }
  }));

  sendJson(res, 200, { ok: true, cardsByMessageId });
}

/** `GET /api/sessions/:sessionId/history/:messageId/merge-forward` */
export async function handleSessionHistoryMergeForwardGet(
  _req: IncomingMessage,
  res: ServerResponse,
  sessionId: string,
  messageId: string,
  deps: SessionHistoryRouteDeps,
): Promise<void> {
  const session = deps.findSessionRecord(sessionId);
  if (!session) return sendJson(res, 404, { ok: false, error: 'session_not_found' });
  const appId = deps.resolveAppId(session);
  if (!appId) return sendJson(res, 422, { ok: false, error: 'no_lark_app' });
  if (!deps.isTransportEnabled(session, appId)) {
    return sendJson(res, 404, { ok: false, error: 'no_feishu_transport' });
  }

  const registry = deps.accessRegistry ?? sessionHistoryAccessRegistry;
  const ownership = await verifySessionMessageAccess(session, appId, messageId, undefined, {
    getMessageDetail: deps.getMessageDetail,
    getMessageThreadId: deps.getMessageThreadId,
    accessRegistry: registry,
  });
  if (!ownership.ok) {
    return sendJson(res, ownership.status, { ok: false, error: ownership.error });
  }

  const fetchItems = deps.fetchMergeForwardItems ?? fetchMergeForwardItems;
  try {
    const allItems = await fetchItems(appId, messageId);
    const childrenByParent = new Map<string, any[]>();
    for (const item of allItems) {
      const parent = typeof item?.upper_message_id === 'string' ? item.upper_message_id : '';
      if (!parent) continue;
      const list = childrenByParent.get(parent) ?? [];
      list.push(item);
      childrenByParent.set(parent, list);
    }

    const selfIdentity = deps.getSelfIdentity(appId);
    const botInfosRaw = deps.readBotInfosRaw();
    const mentionNames = buildHistoryMentionNames(appId, allItems, {
      ...selfIdentity,
      botInfosRaw,
    });

    const MAX_DEPTH = 5;
    const walk = (parentId: string, depth: number, ancestors: string[]): StructuredHistoryMessage[] => {
      const children = childrenByParent.get(parentId) ?? [];
      const out: StructuredHistoryMessage[] = [];
      for (const item of children) {
        const subId = typeof item?.message_id === 'string' ? item.message_id : '';
        const snapshot = item?.msg_type === 'interactive' && subId ? getCardSnapshotEntry(subId) : undefined;
        const msg = buildStructuredHistoryMessage(item, {
          cardSnapshot: snapshot,
          larkAppId: appId,
          mentionNames,
        });

        // Keep the outer forward `messageId` (verified in this session's chat) as
        // the primary download ID — matching `buildForwardedTree` — so cross-chat
        // forwards never trip Lark 230002 or ProtectedResultStore chat checks, and
        // fall back to leaf/enclosing IDs on 234003.
        const fallbackIds = [...new Set([subId, parentId, ...ancestors])].filter(id => Boolean(id) && id !== messageId);
        const resKeys = [
          ...collectPartResourceKeys(msg.parts),
          ...collectCardResourceKeys(msg.card),
        ];
        if (subId) {
          for (const rk of resKeys) {
            registry.recordResource(
              session.sessionId,
              session.chatId,
              subId,
              rk,
              fallbackIds,
              messageId,
            );
          }
        }

        if (item?.msg_type === 'merge_forward' && subId && depth < MAX_DEPTH) {
          msg.children = walk(subId, depth + 1, [parentId, ...ancestors]);
        }
        out.push(msg);
      }
      return out;
    };

    const tree = walk(messageId, 0, []);
    const enriched = await enrichStructuredMessages(tree, {
      appId,
      chatId: session.chatId,
      self: deps.getSelfIdentity(appId),
      botInfosRaw: deps.readBotInfosRaw(),
      getUserProfile: deps.getUserProfile,
      listChatBotMembers: deps.listChatBotMembers,
    });

    sendJson(res, 200, {
      ok: true,
      messageId,
      messages: enriched,
    });
  } catch (err: unknown) {
    sendJson(res, 502, { ok: false, error: deps.errorText(err) });
  }
}

/** `GET /api/sessions/:sessionId/media/:messageId/:resourceKey` */
export async function handleSessionHistoryMediaGet(
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string,
  messageId: string,
  resourceKey: string,
  deps: SessionHistoryRouteDeps,
): Promise<void> {
  const session = deps.findSessionRecord(sessionId);
  if (!session) return sendJson(res, 404, { ok: false, error: 'session_not_found' });
  const appId = deps.resolveAppId(session);
  if (!appId) return sendJson(res, 422, { ok: false, error: 'no_lark_app' });
  if (!deps.isTransportEnabled(session, appId)) {
    return sendJson(res, 404, { ok: false, error: 'no_feishu_transport' });
  }

  const url = new URL(req.url ?? '/', 'http://localhost');
  const rawType = url.searchParams.get('type');
  let resourceType: 'image' | 'file';
  if (rawType === null || rawType === '') {
    resourceType = resourceKey.startsWith('img_') ? 'image' : 'file';
  } else if (rawType === 'image' || rawType === 'file') {
    resourceType = rawType;
  } else {
    return sendJson(res, 400, { ok: false, error: 'invalid_resource_type' });
  }

  const fileName = url.searchParams.get('name')?.trim() || undefined;
  const forceDownload = url.searchParams.get('download') === '1' || url.searchParams.get('download') === 'true';

  const ownership = await verifySessionMessageAccess(session, appId, messageId, resourceKey, {
    getMessageDetail: deps.getMessageDetail,
    getMessageThreadId: deps.getMessageThreadId,
    accessRegistry: deps.accessRegistry,
  });
  if (!ownership.ok) {
    return sendJson(res, ownership.status, { ok: false, error: ownership.error });
  }

  const cacheKey = `${appId}:${session.sessionId}:${messageId}:${resourceType}:${resourceKey}`;
  const cached = mediaProxyCache.get(cacheKey);
  if (cached) {
    const headers = buildMediaResponseHeaders(cached.body, { fileName, forceDownload });
    res.writeHead(200, headers);
    res.end(cached.body);
    return;
  }

  const downloader = deps.downloadMessageResource ?? downloadMessageResource;
  const workDir = mkdtempSync(join(tmpdir(), 'botmux-history-media-'));
  const savePath = join(workDir, 'payload');

  try {
    await downloader(
      appId,
      ownership.primaryMessageId ?? messageId,
      resourceKey,
      resourceType,
      savePath,
      undefined,
      {
        allowUserTokenFallback: false,
        maxBytes: MAX_MEDIA_PROXY_BYTES,
        ...(ownership.fallbackMessageIds.length > 0 ? { fallbackMessageIds: ownership.fallbackMessageIds } : {}),
        withinRoot: workDir,
      },
    );
    const st = statSync(savePath);
    if (st.size > MAX_MEDIA_PROXY_BYTES) {
      return sendJson(res, 413, { ok: false, error: 'media_too_large', maxBytes: MAX_MEDIA_PROXY_BYTES });
    }
    const body = readFileSync(savePath);
    const mime = detectMediaMime(body, fileName);
    mediaProxyCache.set(cacheKey, body, mime);
    const headers = buildMediaResponseHeaders(body, { fileName, forceDownload });
    res.writeHead(200, headers);
    res.end(body);
  } catch (err: unknown) {
    if (err instanceof ResourceTooLargeError) {
      sendJson(res, 413, { ok: false, error: 'media_too_large', maxBytes: MAX_MEDIA_PROXY_BYTES });
    } else {
      sendJson(res, 502, { ok: false, error: deps.errorText(err) });
    }
  } finally {
    try { rmSync(workDir, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
  }
}

export function resetSessionHistoryMediaCache(): void {
  mediaProxyCache.clear();
  sessionHistoryAccessRegistry.clear();
}
