import { getMessageThreadId, listChatMessagesUntil } from '../im/lark/client.js';
import { getBotOpenId } from '../bot-registry.js';
import { readGroupProgress, saveGroupCount, type ProgressCursor } from './group-context-progress.js';
import { parseApiMessage, createImgNumberer, extractResources, cardContentHasUpgradeFallback, resolveMergedCardContent, structuredMentionRefs, rawPlaceholderText, postMentionRefs } from '../im/lark/message-parser.js';
import { fillMissingMentionNames } from '../im/lark/history-mention-names.js';
import { GROUP_CONTEXT_CARD_CONTENT_VERSION, analyzeLegacyCard, isRuntimeOnlyLegacyCard } from '../im/lark/group-context-card.js';
import { projectObservedGroupContextCard } from './group-context-card-source.js';
import { getGroupContextSettings } from './group-context-settings-store.js';
import { getGroupContextMessage, upsertGroupContextMessage } from './group-context-store.js';
import { isRetiredProgressTurn, readPreparedGroupContext, writePreparedGroupContext, recordNativeGroupContextDelivery, type GroupContextDeliveryBinding } from './group-context-delivery-store.js';
import { bounded, type GroupContextTurnRequest } from './group-context.js';
import { logger } from '../utils/logger.js';
import { config } from '../config.js';
import { type GroupContextContentRecord, type GroupContextMentionRef, isGroupContextNoise, isPureLegacyRuntimeStatus, isUnavailableGroupContextCard, sanitizeGroupContextText, groupContextRepresentationsMatch } from './group-context-content.js';
import { groupContextCardObservationTime } from './group-context-card-observation.js';
import { containsTraeLoginSecret } from './trae-login-message.js';
import { progressHintText } from './group-context-progress-text.js';

interface ObservedMessage extends GroupContextContentRecord {
  messageId: string;
  chatId: string;
  rootId?: string;
  threadId?: string;
  parentId?: string;
  conversationScope?: 'main' | 'thread';
  senderId: string;
  senderName?: string;
  cardObservedAt?: number;
  createTime: string;
  resourceRefs: Array<{ type: string; key?: string; name?: string }>;
  mentions?: GroupContextMentionRef[];
  rawText?: string;
  updateTime?: number;
  historyStartedAt?: number;
  needsCardProjection?: boolean;
}

/** Actual publication destination; authorship/session routing is independent. */
export interface GroupContextPublicationContext {
  conversationScope?: 'main' | 'thread';
  rootId?: string;
  threadId?: string;
}

interface HistoryObservationContext extends GroupContextPublicationContext {
  source: 'chat-history' | 'thread-history' | 'thread-fallback' | 'publication' | 'count';
}

function normalizeHistoryMessage(appId: string, chatId: string, message: any, historyStartedAt: number,
  context: HistoryObservationContext): ObservedMessage | undefined {
  if (!message?.message_id || (message.chat_id && message.chat_id !== chatId)) return undefined;
  // Chat history, thread fallback and publication all pass through here. Apply
  // the same credential boundary as live ingest before any REST body is stored.
  if (containsTraeLoginSecret({ message: {
    ...message,
    message_type: message.msg_type ?? message.message_type,
    content: message.body?.content ?? message.content,
  } })) return undefined;
  const isBot = message.sender?.sender_type === 'app' || message.sender?.sender_type === 'bot';
  const deleted = message.deleted === true || message.is_recalled === true;
  const projection = !deleted && isBot && message.msg_type === 'interactive'
    ? projectObservedGroupContextCard(message.body?.content ?? '', appId, message.sender?.id ?? '') : undefined;
  if (projection?.kind === 'runtime') return undefined;
  if (projection?.kind === 'conversation') message = { ...message, body: { ...message.body, content: projection.content } };
  const numberer = createImgNumberer();
  const resources = extractResources(message.msg_type ?? 'text', message.body?.content ?? '', numberer);
  // Render structured mentions as the live event does, so one platform version
  // has one body; the identities travel with the record for equivalence checks.
  const parsed = parseApiMessage(message, numberer, { resolveMentions: true, larkAppId: appId });
  const enrichedMentions = fillMissingMentionNames(
    Array.isArray(message.mentions) ? message.mentions : undefined,
    { larkAppId: appId },
  );
  const mentions = !projection && !deleted && message.msg_type === 'post' && typeof message.body?.content === 'string'
    ? postMentionRefs(message.body.content, enrichedMentions)
    : structuredMentionRefs(enrichedMentions);
  const rawText = !projection && !deleted && typeof message.body?.content === 'string' ? rawPlaceholderText(message.msg_type ?? 'text', message.body.content) : undefined;
  const platformUpdateTime = Number(message.update_time);
  const updateTime = Number.isFinite(platformUpdateTime) && platformUpdateTime > 0 ? platformUpdateTime : undefined;
  const cardObservedAt = context.source !== 'count' && updateTime === undefined && projection?.kind === 'conversation' && projection.turnReply
    ? groupContextCardObservationTime(getGroupContextMessage(appId, chatId, message.message_id), parsed.content, resources)
    : undefined;
  const threadId = message.thread_id || context.threadId || undefined;
  // Full chat-list rows can prove a main-chat quote. Publication receipts and
  // root-only fallback scans cannot: both may omit native topic identifiers.
  const conversationScope = threadId ? 'thread' : context.conversationScope
    ?? (context.source === 'chat-history' ? 'main' : undefined);
  return {
    messageId: parsed.messageId, chatId,
    rootId: message.root_id || context.rootId || undefined, threadId, conversationScope,
    parentId: message.parent_id || undefined,
    senderId: parsed.senderId || '', senderName: parsed.senderName,
    senderType: !parsed.senderId ? 'unknown' : parsed.senderType === 'app' || parsed.senderType === 'bot' ? 'bot' : parsed.senderType === 'user' ? 'user' : 'unknown',
    msgType: parsed.msgType, text: parsed.content, createTime: parsed.createTime,
    resourceRefs: resources.map(resource => ({ ...resource })),
    ...(mentions ? { mentions } : {}),
    ...(rawText !== undefined ? { rawText } : {}),
    deleted: message.deleted === true || message.is_recalled === true,
    historyStartedAt,
    ...(projection?.kind === 'conversation' ? { cardContentVersion: GROUP_CONTEXT_CARD_CONTENT_VERSION } : {}),
    ...(projection?.kind === 'unresolved' ? { needsCardProjection: true } : {}),
    ...(updateTime !== undefined ? { updateTime } : {}),
    ...(cardObservedAt !== undefined ? { cardObservedAt } : {}),
  };
}

function ingestHistory(record: ObservedMessage, appId: string): boolean {
  const settings = getGroupContextSettings(appId, record.chatId);
  if (!settings.enabled || settings.mode === 'progress') return false;
  if (record.needsCardProjection) return false;
  if (!record.deleted && record.cardContentVersion === GROUP_CONTEXT_CARD_CONTENT_VERSION
      && (!record.text.trim() || record.text.trim() === '[卡片]') && !record.resourceRefs?.length) return true;
  // Presentation noise may be hidden, but every tombstone must reach storage
  // so a late original cannot resurrect a recalled message.
  if (!record.deleted && isGroupContextNoise(record)) return true;
  record = { ...record, text: sanitizeGroupContextText(record.text), ...(record.rawText !== undefined ? { rawText: sanitizeGroupContextText(record.rawText) } : {}) };
  const incoming = record;
  const previous = getGroupContextMessage(appId, record.chatId, record.messageId);
  // A slow history response must not undo a newer event received in flight.
  if (previous && incoming.historyStartedAt && previous.observedAt > incoming.historyStartedAt
      && (previous.text !== incoming.text || JSON.stringify(previous.resourceRefs) !== JSON.stringify(incoming.resourceRefs ?? []))
      && !incoming.deleted) return false;
  upsertGroupContextMessage(appId, {
    messageId: record.messageId, chatId: record.chatId, rootId: record.rootId, threadId: record.threadId,
    parentId: record.parentId,
    conversationScope: record.conversationScope,
    senderId: record.senderId, senderType: record.senderType, senderName: record.senderName,
    msgType: record.msgType, text: record.text, createTime: Number(record.createTime),
    resourceRefs: (record.resourceRefs ?? []).filter(resource => !!resource.key).map(resource => ({
      type: resource.type, key: resource.key!, ...(resource.name ? { name: resource.name } : {}),
    })),
    ...(record.mentions?.length ? { mentions: record.mentions } : {}),
    ...(record.rawText !== undefined ? { rawText: record.rawText } : {}),
    sourceAppId: appId, deleted: record.deleted,
    ...(record.cardContentVersion !== undefined ? { cardContentVersion: record.cardContentVersion } : {}),
    ...(record.cardObservedAt !== undefined ? { cardObservedAt: record.cardObservedAt } : {}),
    ...(incoming.updateTime ? { updateTime: incoming.updateTime } : {}),
  }, { maxAgeMs: settings.retentionDays * 86_400_000, maxRows: settings.maxMessages });
  return true;
}

async function countSince(request: GroupContextTurnRequest, threadId: string | undefined, base: ProgressCursor,
  signal: AbortSignal) {
  const { appId, chatId, turnId, createTime } = request;
  const messages = await listChatMessagesUntil(appId, chatId, {
    threadId, signal, requireCompletePages: true, startTimeMs: base.time, endTimeMs: createTime + 1,
    stopAfter: (item, seen) => item.message_id === base.id || seen >= 100_000,
  });
  const lower = messages.findIndex(item => item.message_id === base.id && Number(item.create_time) === base.time);
  const upper = messages.findIndex(item => item.message_id === turnId && Number(item.create_time) === createTime);
  if (lower < 0 || upper <= lower || createTime < base.time) throw new Error('Unverified interval');
  for (const boundary of [messages[lower], messages[upper]]) {
    if ((boundary.chat_id && boundary.chat_id !== chatId) || (boundary.thread_id && boundary.thread_id !== threadId)
      || boundary.deleted || boundary.is_recalled) throw new Error('Unverified boundary');
  }
  const self = getBotOpenId(appId);
  const seen = new Set<string>();
  let earliest: number | null = null;
  let total = 0;
  for (const item of messages.slice(lower + 1, upper)) {
    signal.throwIfAborted();
    if ((item.chat_id && item.chat_id !== chatId) || (item.thread_id && item.thread_id !== threadId)) continue;
    const time = Number(item.create_time);
    if (!item.message_id || !Number.isSafeInteger(time) || time < base.time || time > createTime) throw new Error('Invalid interval');
    if (seen.has(item.message_id) || item.message_id === turnId || item.message_id === base.id) continue;
    seen.add(item.message_id);
    if (item.deleted || item.is_recalled || item.sender?.id === appId || (self && item.sender?.id === self)) continue;
    const record = normalizeHistoryMessage(appId, chatId, item, 0, { source: 'count' });
    if (!record) {
      // The only remaining normalize rejection after the id/chat checks above
      // is the credential-bearing TRAE login callback. Count it as metadata
      // only (no body ever leaves this path) so the interval is not reported
      // as verified-zero and the cursor is not blocked by a secret message.
      if (containsTraeLoginSecret({ message: {
        ...item,
        message_type: item.msg_type ?? item.message_type,
        content: item.body?.content ?? item.content,
      } })) {
        total++;
        earliest = earliest === null ? time : Math.min(earliest, time);
      }
      continue;
    }
    const previewNoise = isGroupContextNoise(record);
    // A desktop-shaped interactive preview can carry a real answer only in its
    // authoritative detail. Rehydrate it BEFORE applying the noise shortcut;
    // otherwise a recognized action label can skip the only verification.
    const cardNeedsDetail = (previewNoise && record.msgType === 'interactive')
      || record.needsCardProjection
      || isUnavailableGroupContextCard(record)
      || (record.msgType === 'interactive' && cardContentHasUpgradeFallback(record.text))
      || isPureLegacyRuntimeStatus(record);
    if (previewNoise && !cardNeedsDetail) continue;
    if (cardNeedsDetail) {
      const detail = await resolveMergedCardContent(appId, item.message_id, createImgNumberer(), { signal });
      if (!detail) throw new Error('Unresolved card');
      const detailSecret = containsTraeLoginSecret({ message: {
        content: detail.structuredContent,
        body: { content: detail.structuredContent },
      } });
      const resolved = normalizeHistoryMessage(appId, chatId, { ...item, body: { content: detail.structuredContent } }, 0, { source: 'count' });
      if (!resolved) {
        // Authoritative detail either projects to runtime (skip) or carries a
        // credential callback: count the latter as metadata only.
        if (detailSecret) {
          total++;
          earliest = earliest === null ? time : Math.min(earliest, time);
        }
        continue;
      }
      const legacyCardAnalysis = analyzeLegacyCard(detail.structuredContent);
      if (isGroupContextNoise(resolved) || isPureLegacyRuntimeStatus(resolved)
        || isRuntimeOnlyLegacyCard(detail.structuredContent)) continue;
      // An unknown labeled action is not proven runtime chrome. The structural
      // analyzer marks it explicitly; text heuristics still see the status
      // prefix, so count the card instead of reporting an unverified interval.
      const unknownActionOnly = Boolean(
        legacyCardAnalysis?.unknownAction && !legacyCardAnalysis.authored,
      );
      if (resolved.needsCardProjection || cardContentHasUpgradeFallback(resolved.text)
        || (isUnavailableGroupContextCard(resolved) && !unknownActionOnly)) {
        throw new Error('Unverified card');
      }
    }
    total++;
    earliest = earliest === null ? time : Math.min(earliest, time);
  }
  return { total, earliest };
}

export async function prepareGroupContextForTurn(request: GroupContextTurnRequest) {
  const { appId, chatId, turnId, createTime, epoch } = request;
  const settings = getGroupContextSettings(appId, chatId);
  if (!settings.enabled) return undefined;
  const dataDir = config.session.dataDir;
  const existing = readPreparedGroupContext(appId, chatId, turnId, dataDir, epoch);
  if (existing) return existing;
  if (isRetiredProgressTurn(dataDir, appId, chatId, turnId)) return undefined;
  const topic = !!request.threadId || (request.rootId !== turnId && (request.scope === 'thread' || !!request.rootId));
  const threadId = request.threadId ?? (topic && request.rootId
    ? await bounded(signal => getMessageThreadId(appId, request.rootId!, { signal }), 1500).catch(() => null) : undefined);
  if ((topic && !threadId) || request.scope === 'all' || !Number.isSafeInteger(createTime) || createTime <= 0) return undefined;
  const scope = threadId ? `thread:${threadId}` : 'main';
  const key = { appId, chatId, scope };
  const generation = settings.progressGeneration ?? '';
  const generationSeq = settings.progressGenerationSeq ?? 0;
  const stored = readGroupProgress(dataDir, key);
  const previous = stored?.generation === generation ? stored : undefined;
  const base = previous?.confirmed_id && previous.confirmed_time
    ? { id: previous.confirmed_id, time: previous.confirmed_time } : null;
  const count = base ? await bounded(signal => countSince(request, threadId ?? undefined, base, signal), 3000)
    .catch(() => undefined) : undefined;
  const current = getGroupContextSettings(appId, chatId);
  if (!current.enabled || current.mode !== 'progress' || current.progressGeneration !== settings.progressGeneration
      || current.allowHistoryLookup !== settings.allowHistoryLookup) return undefined;
  const winner = readPreparedGroupContext(appId, chatId, turnId, dataDir, epoch);
  if (winner) return winner;
  const saved = saveGroupCount(dataDir, key, generation, generationSeq, base, { id: turnId, time: createTime }, count);
  if (!saved) return undefined;
  const verified = Boolean(count);
  const verifiedEmpty = count?.total === 0;
  const body = verifiedEmpty ? '' : `<shared_group_context>${progressHintText(appId, {
    topic,
    allowHistoryLookup: current.allowHistoryLookup,
    verified,
    total: count?.total ?? 0,
    earliest: count?.earliest ?? null,
    cachedTotal: previous?.total ?? undefined,
  })}</shared_group_context>`;
  return writePreparedGroupContext({ appId, chatId, turnId, createdAt: Date.now(), epoch, body,
    includedSeqs: [], throughSeq: 0, incomplete: !verified,
    progress: { scope, base, time: createTime, generation, advance: !base || !!count,
      ...(verifiedEmpty ? { verifiedEmpty: true } : {}) },
  }, dataDir);
}

/** Store only the body actually published to the group; no native/tool transcript. */
export function observePublishedGroupMessage(appId: string, message: any, authorOrigin?: GroupContextDeliveryBinding,
  context: GroupContextPublicationContext = {}): void {
  const chatId = message?.chat_id;
  if (typeof chatId !== 'string') return;
  const settings = getGroupContextSettings(appId, chatId);
  if (!settings.enabled || settings.mode === 'progress') return;
  try {
    const normalized = normalizeHistoryMessage(appId, chatId, {
      ...message,
      create_time: message.create_time ?? String(getGroupContextMessage(appId, chatId, message.message_id)?.createTime ?? Date.now()),
      sender: message.sender ?? { id: appId, sender_type: 'app' },
    }, 0, { ...context, source: 'publication' });
    if (normalized && ingestHistory(normalized, appId)) {
      const stored = getGroupContextMessage(appId, chatId, normalized.messageId);
      // Late/stale history must not certify an unrelated retained revision as
      // native output. Only the exact canonical body acknowledged here qualifies.
      if (authorOrigin?.appId === appId && authorOrigin.chatId === chatId && stored && !stored.deleted
          && stored.msgType === normalized.msgType && stored.createTime === Number(normalized.createTime)
          && (normalized.updateTime === undefined || stored.updateTime === normalized.updateTime)
          && groupContextRepresentationsMatch(
            { msgType: stored.msgType, text: stored.text, mentions: stored.mentions, ...(stored.rawText !== undefined ? { rawText: stored.rawText } : {}) },
            { msgType: normalized.msgType, text: sanitizeGroupContextText(normalized.text), mentions: normalized.mentions, ...(normalized.rawText !== undefined ? { rawText: sanitizeGroupContextText(normalized.rawText) } : {}) })
          && JSON.stringify(stored.resourceRefs) === JSON.stringify(normalized.resourceRefs ?? [])) {
        recordNativeGroupContextDelivery(authorOrigin, [stored.seq]);
      }
    }
  } catch { logger.warn('[group-context] published message could not be recorded; next activation will backfill'); }
}
