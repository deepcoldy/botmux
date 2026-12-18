import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { getBot, type BotConfig } from '../bot-registry.js';
import { config } from '../config.js';
import { normalizeTraceFollowup } from '../core/oncall-trace-followup.js';
import type { TraceSettledObservationInput } from '../core/plugins/observations/emitters.js';
import { getMessageDetail, listChatMessagesUntil, listMessagesByThreadId } from '../im/lark/client.js';
import type { Session } from '../types.js';
import { logger } from '../utils/logger.js';
import type { FeedbackStore } from './feedback-storage-types.js';
import { scrubSecrets } from './insight/scrub.js';
import { isOncallTraceEligible, withOncallTraceSupplement, withStoredOncallTrace } from './oncall-trace.js';
import { readTraceSummary, type Report } from './oncall-trace-report.js';
import { boundedTraceText, traceLabel } from './oncall-trace-artifact.js';
import { advanceFollowup, projectFollowup, type ReadThread, type FollowupRead } from './oncall-trace-followup.js';
import { scrubTraceArtifactText } from './oncall-trace-scrub.js';
import { ProtectedResultStore } from './protected-result-store.js';
import { getSessionFresh, listSessionsStrict } from './session-store.js';

type Delivery = NonNullable<Awaited<ReturnType<FeedbackStore['findDeliveryByPlatformMessage']>>>;
type Revision = Awaited<ReturnType<FeedbackStore['recordFeedback']>>['feedback'];

export type TraceSettledObserver = (
  larkAppId: string,
  resolve: () => TraceSettledObservationInput | undefined,
) => void;

let traceSettledObserver: TraceSettledObserver | undefined;

/**
 * Register a daemon-level read-only observer notified lazily after a trace
 * summary update or session close commits (outside the trace lock). Undefined
 * by default so storage/CLI tests incur zero overhead and zero side effects.
 */
export function setTraceSettledObserver(observer: TraceSettledObserver | undefined): void {
  traceSettledObserver = observer;
}

function formatTraceSummarySignal(summary: Report | undefined): string | undefined {
  if (!summary) return undefined;
  const parts = [summary.signal, summary.finding, !summary.signal ? summary.problem : undefined]
    .filter((part): part is string => typeof part === 'string' && part.trim().length > 0);
  return parts.length > 0 ? parts.join(' | ') : undefined;
}

type TraceSettledProtection = Pick<ProtectedResultStore, 'sessionHasProtection'>
  & Partial<Pick<ProtectedResultStore, 'withTraceProtectionFence'>>;

function readTraceSettledSnapshot(
  bot: BotConfig,
  session: Parameters<typeof withStoredOncallTrace>[1],
  status: TraceSettledObservationInput['status'],
  protection?: TraceSettledProtection,
): TraceSettledObservationInput | undefined {
  const traceDir = session.oncallTraceDir;
  if (!traceDir || bot.protectedResults || session.protectedResults) return undefined;
  const guard: TraceSettledProtection = protection ?? new ProtectedResultStore(config.session.dataDir);
  const read = (): TraceSettledObservationInput | undefined => {
    if (guard.sessionHasProtection(bot.larkAppId, session.sessionId)) return undefined;
    const root = session.oncallTraceRoot ?? dirname(dirname(traceDir));
    return withStoredOncallTrace(bot, session, root, (files, meta) => {
      if (meta.expired || (meta as { protectedGap?: boolean }).protectedGap === true) return undefined;
      if (status === 'closed' && meta.status !== 'closed') return undefined;
      let summary: Report | undefined;
      try {
        summary = readTraceSummary(files, meta);
      } catch {
        // Isolate malformed agent-writable summary.json so trace close still settles.
        summary = undefined;
      }
      if (status === 'updated' && !summary) return undefined;
      const rawMode = (meta as { mode?: unknown }).mode;
      return {
        sessionId: meta.sessionId,
        chatId: meta.chatId,
        traceDir,
        traceRoot: root,
        mode: rawMode === 'general' ? 'general' : 'oncall',
        status,
        updatedAt: status === 'closed' ? (meta.closedAt ?? meta.updatedAt) : meta.updatedAt,
        turnCount: meta.turnCount,
        hasSummary: summary !== undefined,
        loadedSkillCount: Array.isArray(meta.loadedSkills) ? meta.loadedSkills.length : 0,
        summarySignal: formatTraceSummarySignal(summary),
        summaryDigest: summary
          ? createHash('sha256').update(JSON.stringify(summary), 'utf8').digest('hex').slice(0, 16)
          : undefined,
      };
    });
  };
  return guard.withTraceProtectionFence && session.chatId
    ? guard.withTraceProtectionFence(session.chatId, read)
    : read();
}

/**
 * O(1) non-blocking notification seam for trace summary updates and closes.
 * Exits immediately when no observer is installed; the lazy snapshot callback
 * is invoked only when a plugin subscribes to `trace.settled` for `bot`.
 * Never throws or perturbs trace persistence.
 */
export function notifyOncallTraceSettled(
  bot: BotConfig,
  session: Parameters<typeof withStoredOncallTrace>[1],
  status: TraceSettledObservationInput['status'],
  opts?: { protection?: TraceSettledProtection },
): void {
  const observer = traceSettledObserver;
  if (!observer || !bot?.larkAppId || !session?.oncallTraceDir || bot.protectedResults || session.protectedResults) {
    return;
  }
  try {
    observer(bot.larkAppId, () => {
      try {
        return readTraceSettledSnapshot(bot, session, status, opts?.protection);
      } catch {
        return undefined;
      }
    });
  } catch {
    // Read-only observers must never perturb trace persistence or IPC replies.
  }
}

function context(appId: string, session: Session, requireClosed = false) {
  const bot = getBot(appId).config;
  return {
    bot, session, protection: new ProtectedResultStore(config.session.dataDir),
    fresh: () => {
      if (getBot(appId).config !== bot) return;
      const row = getSessionFresh(session.sessionId);
      if (requireClosed && (row?.status !== 'closed' || row.closedAt !== session.closedAt)) return;
      return row;
    },
  };
}

/** The card handler supplies the committed revision, never the callback payload. */
export async function recordOncallTraceFeedback(appId: string, delivery: Delivery, feedback: Revision, duplicate = false): Promise<void> {
  if (!delivery.sessionId || delivery.platformAppId !== appId || (delivery.botAppId ?? appId) !== appId
    || delivery.deliveryId !== feedback.deliveryId) return;
  const session = getSessionFresh(delivery.sessionId);
  if (!session?.oncallTraceDir || delivery.chatId && delivery.chatId !== session.chatId
    || delivery.topicRootId && delivery.topicRootId !== session.rootMessageId) return;
  await withOncallTraceSupplement(context(appId, session), (meta, writer) => {
    const { feedbackId, deliveryId, revision, supersedesFeedbackId, result, semantic, reasonKey, comment } = feedback;
    const key = createHash('sha256').update(JSON.stringify([feedbackId, revision])).digest('hex');
    // A repeated callback can repair a torn append, but cannot opt an old
    // or previously protected revision into a new archive.
    if (duplicate && !meta.interruptedFeedbackKeys?.includes(key)) return;
    const keys = meta.recordedFeedbackKeys ?? [];
    // Bound the checkpoint without making an old callback replayable.
    if (keys.includes(key) || keys.length >= 512 && writer.hasFeedback(feedbackId, revision)) return;
    const clean = comment && boundedTraceText(scrubSecrets(scrubTraceArtifactText(comment)), 8192);
    writer.append({
      type: 'feedback', at: new Date(feedback.createdAt).toISOString(), feedbackId, revision, supersedesFeedbackId,
      deliveryId, turnId: delivery.turnId && traceLabel(delivery.turnId, 256),
      result: traceLabel(result, 128), semantic, reasonKey: reasonKey && traceLabel(reasonKey, 128),
      ...(clean ? { commentText: clean.text, commentTruncated: clean.truncated } : {}),
    }, {
      recordedFeedbackKeys: [...keys, key].slice(-512),
      interruptedFeedbackKeys: meta.interruptedFeedbackKeys?.filter(item => item !== key),
    });
  });
}

const readThread: ReadThread = async (appId, chatId, rootId, limit) => {
  const options = { timeoutMs: 5000, signal: AbortSignal.timeout(15_000) };
  const root = (await getMessageDetail(appId, rootId, { ...options, userCardContent: false }))?.items?.[0];
  // A chat scan by root_id would also admit ordinary quoted replies.
  if (root?.message_id !== rootId || root.chat_id !== chatId || root.deleted || !/^omt_[\w-]+$/.test(root.thread_id ?? '')) {
    throw new Error('unverified_thread');
  }
  return { threadId: root.thread_id, messages: await listMessagesByThreadId(appId, root.thread_id, limit, options) };
};

// No fallback from a missing or unreadable thread to the group timeline.
async function readChat(appId: string, chatId: string, since: number, through: number, limit: number): Promise<FollowupRead> {
  const messages = await listChatMessagesUntil(appId, chatId, {
    startTimeMs: since, endTimeMs: through, pageSize: limit, stopAfter: (_, count) => count >= limit,
    timeoutMs: 5000, signal: AbortSignal.timeout(15_000),
  });
  return { messages };
}

// Older rows in the per-app store may not carry an explicit app ID.
function sessionsForApp(appId: string): Session[] {
  return listSessionsStrict().filter(row => !row.larkAppId || row.larkAppId === appId);
}

// Bound a chat sample by the next session in this bot's group, even if it
// has already closed, was protected or never acquired a trace directory.
function chatBoundary(appId: string, session: Session, until: number, sample?: { messages: any[]; limit: number }) {
  const created = Date.parse(session.createdAt);
  const roots = new Set<string>();
  let nextRoot: string | undefined;
  for (const row of sessionsForApp(appId)) {
    if (row.sessionId === session.sessionId || row.chatId !== session.chatId) continue;
    const start = Date.parse(row.createdAt);
    if (!Number.isFinite(start)) throw new Error('invalid_chat_session_start');
    if (start < created) continue;
    if (start - 1 <= until) {
      until = start - 1;
      nextRoot = row.rootMessageId;
    }
    if (row.rootMessageId) roots.add(row.rootMessageId);
  }
  // Lark timestamps can precede the session's creation on the daemon.
  for (const item of sample?.messages ?? []) {
    if (roots.has(item?.message_id) && Number.isSafeInteger(Number(item.create_time))) {
      until = Math.min(until, Number(item.create_time) - 1);
      roots.delete(item.message_id);
    }
  }
  // A busy group may have evicted the next trigger from the bounded tail.
  // Its replies can then predate the local session timestamp. Publish only
  // a truncation marker when the cut cannot be verified.
  const unverified = !!sample && sample.messages.length > sample.limit && !!nextRoot && roots.has(nextRoot);
  return { until, unverified };
}

type FollowupDeps = {
  readChat?: typeof readChat;
  read?: ReadThread;
  now?: () => number;
};
const collecting = new Set<string>();

/** The immediate hook and periodic sweep share one flight per owned session.
 * Neither the trace lock nor the protection fence spans a network operation. */
export async function collectOncallTraceFollowup(
  appId: string, id: string, deps: FollowupDeps = {},
): Promise<number | undefined> {
  const key = JSON.stringify([appId, id]);
  if (collecting.has(key)) return;
  collecting.add(key);
  try {
    const session = getSessionFresh(id);
    if (!session?.oncallTraceDir || session.status !== 'closed') return;
    const chat = session.scope === 'chat';
    if (chat ? session.lastTurn?.outcome !== 'delivered' : !session.rootMessageId) return;
    const field = chat ? 'chatFollowup' : 'threadFollowup';
    const preference = chat ? 'traceChatFollowup' : 'traceThreadFollowup';
    const ctx = context(appId, session, true);
    const botSettings = ctx.bot.defaultOncall;
    const settings = normalizeTraceFollowup(botSettings?.[preference]);
    if (!settings?.enabled || ctx.bot.apiOnly || !isOncallTraceEligible(ctx.bot, session)) return;
    const now = deps.now ?? Date.now;
    const current = () => ctx.bot.defaultOncall === botSettings
      && JSON.stringify(normalizeTraceFollowup(botSettings?.[preference])) === JSON.stringify(settings);
    const plan = await withOncallTraceSupplement(ctx, (meta, writer) => {
      const cursor = meta[field];
      if (!current() || meta.status !== 'closed' || !meta.closedAt) return;
      if (!cursor || cursor.sessionClosedAt !== session.closedAt || !['initial', 'final'].includes(cursor.phase)) return Infinity;
      const closed = Date.parse(meta.closedAt);
      const reply = (chat ? session.lastTurn?.deliveredAt : undefined) ?? session.lastTurn?.at;
      const start = chat ? reply! : closed;
      const deadline = Math.min(cursor.until, start + settings.delayHours * 3600_000);
      const until = chat ? chatBoundary(appId, session, deadline).until : deadline;
      const due = cursor.phase === 'final' && cursor.failures ? cursor.nextAt : Math.min(cursor.nextAt, until);
      if (due > now()) return due;
      const since = Math.max(Date.parse(session.createdAt), reply ?? 0, Date.parse(meta.followupAfter ?? '') || 0,
        Date.parse(session.lastHumanMessageAt ?? '') || 0);
      if (!Number.isFinite(until) || !Number.isFinite(since) || since > closed) return;
      if (until <= since && chat) {
        writer.save(advanceFollowup({ ...cursor, until }, true, false, now()));
        return Infinity;
      }
      return { cursor, closedAt: meta.closedAt, since, until, final: now() >= until };
    });
    if (!plan || typeof plan === 'number') return plan;
    let read: FollowupRead | undefined;
    try {
      read = chat
        ? await (deps.readChat ?? readChat)(appId, session.chatId, plan.since, Math.min(now(), plan.until), settings.maxMessages + 1)
        : await (deps.read ?? readThread)(appId, session.chatId, session.rootMessageId, settings.maxMessages + 1);
    } catch { logger.warn('[oncall-trace] WARN read followup'); }
    return await withOncallTraceSupplement(ctx, (meta, writer) => {
      if (!current() || meta.status !== 'closed' || meta.closedAt !== plan.closedAt
        || JSON.stringify(meta[field]) !== JSON.stringify(plan.cursor)) return;
      const at = now();
      const boundary = chat ? chatBoundary(appId, session, plan.until,
        read && { messages: read.messages, limit: settings.maxMessages }) : undefined;
      const until = boundary?.until ?? plan.until;
      const cursor = advanceFollowup({ ...plan.cursor, until }, plan.final, !read, at);
      const next = cursor.nextAt || Infinity;
      if (!read) { writer.save(cursor); return next; }
      const batch = projectFollowup(read, settings, cursor.messageKeys, {
        chat, chatId: session.chatId, rootId: session.rootMessageId, since: plan.since, through: Math.min(at, until),
        unverified: boundary?.unverified,
        turns: new Set(meta.recordedTurnIds.map(key => JSON.parse(key)[0])),
      });
      if (!batch.count && !batch.truncated) { writer.save(cursor); return next; }
      const artifact = writer.publish(batch.artifact);
      writer.append({
        type: chat ? 'chat_followup' : 'thread_followup', at: new Date(at).toISOString(), count: batch.count,
        from: batch.from, through: batch.through, artifact, truncated: batch.truncated, final: plan.final,
      }, { [field]: { ...cursor, messageKeys: batch.messageKeys } });
      return next;
    });
  } catch { logger.warn('[oncall-trace] WARN collect followup'); }
  finally { collecting.delete(key); }
}

export function createOncallTraceFollowupSweeper(appId: string, deps: FollowupDeps = {}): () => Promise<void> {
  let running = false;
  // A hint only. Rebuild from the durable cursor on restart, config changes
  // or another close. Never take a file/protection lock every minute for a
  // completed session or one waiting for tomorrow's sample.
  let waiting = new Map<string, number>();
  let lastSettings: string | undefined;
  return async () => {
    if (running) return;
    running = true;
    try {
      const bot = getBot(appId).config;
      if (!bot.defaultOncall?.enabled || !bot.defaultOncall.traceDir) return;
      const thread = normalizeTraceFollowup(bot.defaultOncall.traceThreadFollowup);
      const chat = normalizeTraceFollowup(bot.defaultOncall.traceChatFollowup);
      if (!thread?.enabled && !chat?.enabled) return;
      const signature = JSON.stringify([thread, chat]);
      if (lastSettings !== signature) waiting.clear();
      lastSettings = signature;
      const next = new Map<string, number>();
      const now = deps.now ?? Date.now;
      // At most 72h of collection plus one day for retries and restart recovery.
      const cutoff = now() - 4 * 86400_000;
      const sessions = sessionsForApp(appId);
      // A new session ends the previous chat window before the timer fires.
      const latest = new Map<string, number>();
      if (chat?.enabled) for (const row of sessions) {
        latest.set(row.chatId, Math.max(latest.get(row.chatId) ?? 0, Date.parse(row.createdAt)));
      }
      for (const session of sessions) {
        const flat = session.scope === 'chat';
        if (session.status !== 'closed' || !session.oncallTraceDir || !(Date.parse(session.closedAt ?? '') >= cutoff)
          || (flat ? !chat?.enabled : !thread?.enabled || !session.rootMessageId)) continue;
        const key = JSON.stringify([session.sessionId, session.closedAt, session.oncallTraceDir, flat && latest.get(session.chatId)]);
        let due = waiting.get(key);
        if (due === undefined || due <= now()) {
          await yieldTurn();
          due = await collectOncallTraceFollowup(appId, session.sessionId, deps);
        }
        if (due !== undefined) next.set(key, due);
      }
      waiting = next;
    } finally { running = false; }
  };
}
