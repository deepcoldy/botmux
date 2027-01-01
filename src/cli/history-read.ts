import type { LarkMessage } from '../types.js';
import {
  parseApiMessage, extractResources, createImgNumberer, cardContentHasUpgradeFallback, formatACardMayOmitLinks,
  type MessageResource,
} from '../im/lark/message-parser.js';
import { buildHistoryMentionNames } from '../im/lark/history-mention-names.js';
import {
  isAbortCancellationError,
  runBoundedOptionalRead,
  type MessageListPartialGap,
} from '../im/lark/message-list-recovery.js';
import type { ExpandMergeForwardFn, ResolveMergedCardFn } from './quoted-render.js';
import type { GuidanceTurn } from '../services/private-guidance.js';

export const HISTORY_READ_USAGE = 'botmux history [--limit N] [--scope session|thread|chat|ambient] [--view full|index] [--query text] [--type text,interactive] [--since ISO] [--until ISO] [--with-card-json] [--session-id id]';
export const QUOTED_READ_USAGE = 'botmux quoted <message_id> [<id> ...] [--raw] [--no-download] [--session-id id] (at most 20 ids)';

/** Bounded optional-read budgets for on-demand `botmux history` enrichment and
 *  root-timestamp / thread-id lookups so one stalled optional read never drops
 *  already-fetched messages. */
export const DEFAULT_HISTORY_DETAIL_TIMEOUT_MS = 5_000;
export const DEFAULT_AMBIENT_ROOT_TIMEOUT_MS = 3_000;
export const DEFAULT_THREAD_ROOT_RESOLVE_TIMEOUT_MS = 3_000;

export interface HistoryPartialReadMetadata {
  partialRead?: Omit<MessageListPartialGap, 'partial'>;
  olderMessagesMayBeMissing?: true;
  partialReadHint?: string;
}

export function isHistoryResultIncomplete(input: {
  detailFailureCount: number;
  hasPartialGap: boolean;
  ambientRootUnavailable: boolean;
}): boolean {
  return input.detailFailureCount > 0 || input.hasPartialGap || input.ambientRootUnavailable;
}

export function buildHistoryPartialReadMetadata(
  gap: MessageListPartialGap | undefined,
  ambientRootUnavailable = false,
): HistoryPartialReadMetadata {
  if (!gap && !ambientRootUnavailable) return {};
  const hints: string[] = [];
  if (gap) {
    hints.push(
      `拉取第 ${gap.failedPage} 页更早消息时失败（${gap.reason}），已保留前 ${gap.pagesFetched} 页成功获取的近期消息；更早历史存在缺口，请勿将本结果当作完整话题，可稍后重试 \`botmux history\` 补读。`,
    );
  }
  if (ambientRootUnavailable) {
    hints.push('话题根消息时间戳暂不可读，本次 ambient 结果未按话题根创建时间截断，可稍后重试。');
  }
  return {
    ...(gap ? {
      partialRead: {
        failedPage: gap.failedPage,
        pagesFetched: gap.pagesFetched,
        retainedCount: gap.retainedCount,
        reason: gap.reason,
        ...(gap.errorCode !== undefined ? { errorCode: gap.errorCode } : {}),
        ...(gap.httpStatus !== undefined ? { httpStatus: gap.httpStatus } : {}),
        retryable: true,
      },
      olderMessagesMayBeMissing: true as const,
    } : {}),
    ...(hints.length ? { partialReadHint: hints.join(' ') } : {}),
  };
}

export { parseHistoryReadOptions } from '../core/history-read-options.js';
export type { HistoryReadOptions } from '../core/history-read-options.js';
import type { HistoryReadOptions } from '../core/history-read-options.js';
import { rejectDuplicateReadFlags } from '../core/history-read-options.js';

export async function mapHistoryReads<T, U>(items: readonly T[], work: (item: T) => Promise<U>, concurrency = 4): Promise<U[]> {
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error('Invalid message read concurrency');
  const out = new Array<U>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(items.length, concurrency) }, async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await work(items[index]);
    }
  }));
  return out;
}

type HistoryMessage = LarkMessage & { resources?: MessageResource[]; cardJson?: unknown; queryMatch?: 'deferred' };

interface DashboardHistoryMessage {
  source: 'dashboard';
  visibility: 'private';
  turnId: string;
  role: 'user' | 'assistant';
  createTime: string;
  msgType: 'text';
  content: string;
  attachments?: GuidanceTurn['attachments'];
}

/** Coerce a value read from a (possibly malformed) duty JSON record into a
 *  string without ever throwing. Legitimate records carry strings; a corrupted
 *  or hand-edited record may carry numbers/objects (`input: 42`). */
function asText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  try { return JSON.stringify(value); } catch { return String(value); }
}

function asFiniteTime(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Validate attachment entries: `name` must coerce to a non-empty string.
 *  Bytes never live in this record (only name/mimeType), so shape checks are
 *  enough to keep rendering total. */
function normalizeAttachments(value: unknown): DashboardHistoryMessage['attachments'] {
  if (!Array.isArray(value)) return undefined;
  const out: NonNullable<DashboardHistoryMessage['attachments']> = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue;
    const record = raw as Record<string, unknown>;
    const name = asText(record.name);
    if (!name) continue;
    out.push({ name, mimeType: asText(record.mimeType) });
  }
  return out.length ? out : undefined;
}

export function dashboardHistoryMessages(turns: unknown): DashboardHistoryMessage[] {
  if (!Array.isArray(turns)) return [];
  const messages: DashboardHistoryMessage[] = [];
  turns.forEach((rawTurn, index) => {
    if (!rawTurn || typeof rawTurn !== 'object') return;
    const turn = rawTurn as Record<string, unknown>;
    const askedAt = asFiniteTime(turn.askedAt);
    const answeredAt = asFiniteTime(turn.answeredAt);
    if (askedAt === undefined || answeredAt === undefined) return;
    // Mirrors the production state gate: only explicit `guided` (or legacy
    // records with no state) are projected. A non-string truthy state is also
    // treated as non-guided.
    if (turn.state && turn.state !== 'guided') return;
    const turnId = asText(turn.id) || `turn-${index}`;
    const source = { source: 'dashboard', visibility: 'private', turnId, msgType: 'text' } as const;
    const attachments = normalizeAttachments(turn.attachments ?? turn.images);
    const input = asText(turn.input);
    if (input || attachments?.length) messages.push({
      ...source, role: 'user', createTime: String(askedAt), content: input,
      ...(attachments?.length ? { attachments } : {}),
    });
    const answer = asText(turn.answer);
    if (answer) messages.push({ ...source, role: 'assistant', createTime: String(answeredAt), content: answer });
  });
  return messages;
}

export function shouldIncludeDashboardHistory(scope: string, policy: string, excludeDashboard: boolean): boolean {
  return scope === 'session' && policy !== 'on-demand' && !excludeDashboard;
}

export function selectSessionHistoryWindow<T extends { create_time?: string }>(feishu: T[], dashboard: DashboardHistoryMessage[], limit: number) {
  const window = [
    ...feishu.map(message => ({ source: 'feishu' as const, message, time: Number(message.create_time) || 0 })),
    ...dashboard.map(message => ({ source: 'dashboard' as const, message, time: Number(message.createTime) || 0 })),
  ].sort((a, b) => a.time - b.time).slice(-limit);
  return {
    feishu: window.flatMap(item => item.source === 'feishu' ? [item.message] : []),
    dashboard: window.flatMap(item => item.source === 'dashboard' ? [item.message] : []),
    countLimitReached: window.length === limit,
  };
}

export function filterDashboardHistory(messages: DashboardHistoryMessage[], options: HistoryReadOptions) {
  const query = options.query?.toLowerCase();
  return messages.filter(message => {
    const time = Number(message.createTime) || 0;
    const content = asText(message.content);
    const attachmentNames = (message.attachments ?? []).map(file => asText(file?.name));
    return (options.since === undefined || time >= options.since)
      && (options.until === undefined || time < options.until)
      && (!options.types.length || options.types.includes(message.msgType))
      && (!query || [content, ...attachmentNames].join('\n').toLowerCase().includes(query));
  }).map(message => {
    if (options.view === 'full') return message;
    const content = asText(message.content);
    const { content: _content, attachments, ...metadata } = message;
    const chars = Array.from(content.replace(/\s+/g, ' ').trim());
    return { ...metadata, preview: chars.slice(0, 240).join(''), previewTruncated: chars.length > 240,
      resourceCount: attachments?.length ?? 0, detailsDeferred: false };
  });
}

/** Filters apply inside the fetched --limit window, never imply a whole-chat search. */
export async function readHistoryMessages(
  appId: string,
  raw: any[],
  options: HistoryReadOptions,
  withCardJson: boolean,
  deps: { expandMergeForward: ExpandMergeForwardFn; resolveMergedCard: ResolveMergedCardFn },
  readLimits?: { detailTimeoutMs?: number; signal?: AbortSignal },
) {
  readLimits?.signal?.throwIfAborted();
  const candidates = raw.filter(message => {
    const time = Number(message.create_time);
    if (options.since !== undefined && (!Number.isFinite(time) || time < options.since)) return false;
    if (options.until !== undefined && (!Number.isFinite(time) || time >= options.until)) return false;
    return !options.types.length || options.types.some(type => (type === 'merge_forward_expanded' ? 'merge_forward' : type) === message.msg_type);
  });
  const detailFailures: string[] = [];
  const detailsDeferred: string[] = [];
  const detailTimeoutMs = readLimits?.detailTimeoutMs;
  const callerSignal = readLimits?.signal;
  const mentionNames = buildHistoryMentionNames(appId, candidates);
  const messages = (await mapHistoryReads(candidates, async rawMessage => {
    callerSignal?.throwIfAborted();
    const numberer = createImgNumberer();
    let resources = extractResources(rawMessage.msg_type ?? 'text', rawMessage.body?.content ?? '', numberer);
    const parsed = parseApiMessage(rawMessage, numberer, {
      resolveMentions: true,
      larkAppId: appId,
      mentionNames,
    });
    let cardJson: unknown;
    let deferred = options.view === 'index' && ['interactive', 'merge_forward'].includes(parsed.msgType);
    if (options.view === 'full') {
      const requireCardDetail = withCardJson
        || options.query !== undefined
        || cardContentHasUpgradeFallback(parsed.content);
      const hydrateFormatALinks = !requireCardDetail
        && parsed.msgType === 'interactive'
        && formatACardMayOmitLinks(rawMessage.body?.content ?? '');
      if (parsed.msgType === 'interactive' && (requireCardDetail || hydrateFormatALinks)) {
        let merged: Awaited<ReturnType<ResolveMergedCardFn>> = null;
        try {
          merged = detailTimeoutMs || callerSignal
            ? await runBoundedOptionalRead(
                signal => deps.resolveMergedCard(appId, parsed.messageId, createImgNumberer(), {
                  ...(detailTimeoutMs ? { timeoutMs: detailTimeoutMs } : {}),
                  signal,
                }),
                detailTimeoutMs,
                `history card detail ${parsed.messageId}`,
                callerSignal,
              )
            : await deps.resolveMergedCard(appId, parsed.messageId, createImgNumberer());
        } catch (err) {
          if (isAbortCancellationError(err, callerSignal)) throw err;
          merged = null;
        }
        if (merged) {
          parsed.content = merged.text;
          resources = merged.resources;
          if (withCardJson && merged.structuredContent !== undefined) {
            try { cardJson = JSON.parse(merged.structuredContent); }
            catch { cardJson = merged.structuredContent; }
          }
        } else if (requireCardDetail) {
          deferred = true;
          detailFailures.push(parsed.messageId);
        }
      }
      if (parsed.msgType === 'merge_forward') {
        try {
          const expanded = detailTimeoutMs || callerSignal
            ? await runBoundedOptionalRead(
                signal => deps.expandMergeForward(appId, parsed.messageId, parsed, numberer, undefined, undefined, {
                  ...(detailTimeoutMs ? { timeoutMs: detailTimeoutMs } : {}),
                  signal,
                }),
                detailTimeoutMs,
                `history merge_forward ${parsed.messageId}`,
                callerSignal,
              )
            : await deps.expandMergeForward(appId, parsed.messageId, parsed, numberer);
          resources = [...resources, ...expanded.extraResources];
          if (cardContentHasUpgradeFallback(parsed.content)) {
            deferred = true;
            detailFailures.push(parsed.messageId);
          }
        } catch (err) {
          if (isAbortCancellationError(err, callerSignal)) throw err;
          deferred = true;
          detailFailures.push(parsed.messageId);
        }
      }
    }
    const matches = !options.query || [parsed.content, parsed.senderId, parsed.senderName ?? ''].join('\n').toLowerCase().includes(options.query.toLowerCase());
    if (!matches && !deferred) return undefined;
    if (deferred) detailsDeferred.push(parsed.messageId);
    const queryMatch = !matches && deferred ? { queryMatch: 'deferred' as const } : {};
    if (options.view === 'index') {
      const chars = Array.from(parsed.content.replace(/\s+/g, ' ').trim());
      return {
        messageId: parsed.messageId, rootId: parsed.rootId, senderId: parsed.senderId,
        senderType: parsed.senderType, ...(parsed.senderName ? { senderName: parsed.senderName } : {}),
        msgType: parsed.msgType, createTime: parsed.createTime,
        preview: chars.slice(0, 240).join(''), previewTruncated: chars.length > 240,
        resourceCount: resources.length, resourceTypes: [...new Set(resources.map(resource => resource.type))],
        detailsDeferred: deferred, ...queryMatch,
      };
    }
    return { ...parsed, ...(resources.length ? { resources } : {}), ...(cardJson !== undefined ? { cardJson } : {}), ...queryMatch } as HistoryMessage;
  })).filter(message => message !== undefined);
  return {
    messages,
    retrieval: {
      view: options.view, listedCount: raw.length, metadataMatchedCount: candidates.length,
      returnedCount: messages.length, detailsDeferred, detailFailures,
      filters: { ...(options.query ? { query: options.query } : {}), types: options.types,
        ...(options.since !== undefined ? { since: new Date(options.since).toISOString() } : {}),
        ...(options.until !== undefined ? { until: new Date(options.until).toISOString() } : {}) },
      filterScope: 'fetched-window' as const,
    },
  };
}

export function parseQuotedReadOptions(args: string[]) {
  rejectDuplicateReadFlags(args, {
    valueFlags: ['--session-id'], boolFlags: ['--raw', '--no-download', '--remote-runner-session-tool'],
  });
  const messageIds: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--session-id') {
      if (!args[++index] || args[index].startsWith('--')) throw new Error('--session-id requires a value');
    } else if (arg.startsWith('--session-id=')) {
      if (arg === '--session-id=') throw new Error('--session-id requires a value');
    } else if (['--raw', '--no-download', '--remote-runner-session-tool'].includes(arg)) continue;
    else if (arg.startsWith('--')) throw new Error(`Unknown argument: ${arg}`);
    else {
      if (!/^om_[A-Za-z0-9_-]+$/.test(arg)) throw new Error(`Invalid message id: ${arg}`);
      messageIds.push(arg);
    }
  }
  const uniqueMessageIds = [...new Set(messageIds)];
  if (!uniqueMessageIds.length) throw new Error('quoted requires at least one message id');
  if (uniqueMessageIds.length > 20) throw new Error('quoted accepts at most 20 message ids');
  return { messageIds: uniqueMessageIds, batch: uniqueMessageIds.length > 1, download: !args.includes('--no-download') };
}
