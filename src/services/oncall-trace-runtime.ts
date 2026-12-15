import { createHash } from 'node:crypto';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { getBot } from '../bot-registry.js';
import { config } from '../config.js';
import { normalizeTraceThreadFollowup } from '../core/oncall-trace-followup.js';
import { getMessageDetail, listMessagesByThreadId } from '../im/lark/client.js';
import type { Session } from '../types.js';
import { logger } from '../utils/logger.js';
import type { FeedbackStore } from './feedback-storage-types.js';
import { scrubSecrets } from './insight/scrub.js';
import { isOncallTraceEligible, withOncallTraceSupplement } from './oncall-trace.js';
import { boundedTraceText, traceLabel } from './oncall-trace-artifact.js';
import { advanceFollowup, projectFollowup, type ReadThread, type ThreadRead } from './oncall-trace-followup.js';
import { scrubTraceArtifactText } from './oncall-trace-scrub.js';
import { ProtectedResultStore } from './protected-result-store.js';
import { getSessionFresh, listSessionsStrict } from './session-store.js';

type Delivery = NonNullable<Awaited<ReturnType<FeedbackStore['findDeliveryByPlatformMessage']>>>;
type Revision = Awaited<ReturnType<FeedbackStore['recordFeedback']>>['feedback'];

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

type FollowupDeps = {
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
    if (!session?.oncallTraceDir || session.status !== 'closed' || session.scope === 'chat' || !session.rootMessageId) return;
    const ctx = context(appId, session, true);
    const botSettings = ctx.bot.defaultOncall;
    const settings = normalizeTraceThreadFollowup(botSettings?.traceThreadFollowup);
    if (!settings?.enabled || ctx.bot.apiOnly || !isOncallTraceEligible(ctx.bot, session)) return;
    const now = deps.now ?? Date.now;
    const current = () => ctx.bot.defaultOncall === botSettings
      && JSON.stringify(normalizeTraceThreadFollowup(botSettings?.traceThreadFollowup)) === JSON.stringify(settings);
    const plan = await withOncallTraceSupplement(ctx, meta => {
      const cursor = meta.threadFollowup;
      if (!current() || meta.status !== 'closed' || !meta.closedAt) return;
      if (!cursor || cursor.sessionClosedAt !== session.closedAt || !['initial', 'final'].includes(cursor.phase)) return Infinity;
      const closed = Date.parse(meta.closedAt);
      const until = Math.min(cursor.until, closed + settings.delayHours * 3600_000);
      const due = cursor.phase === 'final' && cursor.failures ? cursor.nextAt : Math.min(cursor.nextAt, until);
      if (due > now()) return due;
      const since = Math.max(Date.parse(session.createdAt), session.lastTurn?.at ?? 0, Date.parse(meta.followupAfter ?? '') || 0,
        Date.parse(session.lastHumanMessageAt ?? '') || 0);
      if (!Number.isFinite(until) || !Number.isFinite(since) || since > closed) return;
      return { cursor, closedAt: meta.closedAt, since, until, final: now() >= until };
    });
    if (!plan || typeof plan === 'number') return plan;
    let read: ThreadRead | undefined;
    try {
      read = await (deps.read ?? readThread)(appId, session.chatId, session.rootMessageId, settings.maxMessages + 1);
    } catch { logger.warn('[oncall-trace] WARN read thread followup'); }
    return await withOncallTraceSupplement(ctx, (meta, writer) => {
      if (!current() || meta.status !== 'closed' || meta.closedAt !== plan.closedAt
        || JSON.stringify(meta.threadFollowup) !== JSON.stringify(plan.cursor)) return;
      const at = now();
      const cursor = advanceFollowup({ ...plan.cursor, until: plan.until }, plan.final, !read, at);
      const next = cursor.nextAt || Infinity;
      if (!read) { writer.save(cursor); return next; }
      const batch = projectFollowup(read, settings, cursor.messageKeys, {
        chatId: session.chatId, rootId: session.rootMessageId!, since: plan.since, through: Math.min(at, plan.until),
        turns: new Set(meta.recordedTurnIds.map(key => JSON.parse(key)[0])),
      });
      if (!batch.count && !batch.truncated) { writer.save(cursor); return next; }
      const artifact = writer.publish(batch.artifact);
      writer.append({
        type: 'thread_followup', at: new Date(at).toISOString(), count: batch.count,
        from: batch.from, through: batch.through, artifact, truncated: batch.truncated, final: plan.final,
      }, { threadFollowup: { ...cursor, messageKeys: batch.messageKeys } });
      return next;
    });
  } catch { logger.warn('[oncall-trace] WARN collect thread followup'); }
  finally { collecting.delete(key); }
}

export function createOncallTraceFollowupSweeper(appId: string, deps: FollowupDeps = {}): () => Promise<void> {
  let running = false;
  // A hint only. Rebuild from the durable cursor on restart, config changes
  // or another close. Never take a file/protection lock every minute for a
  // completed session or one waiting for tomorrow's sample.
  let waiting = new Map<string, number>();
  let delayHours: number | undefined;
  return async () => {
    if (running) return;
    running = true;
    try {
      const bot = getBot(appId).config;
      const settings = normalizeTraceThreadFollowup(bot.defaultOncall?.traceThreadFollowup);
      if (!bot.defaultOncall?.enabled || !bot.defaultOncall.traceDir || !settings?.enabled) return;
      if (delayHours !== settings.delayHours) waiting.clear();
      delayHours = settings.delayHours;
      const next = new Map<string, number>();
      const now = deps.now ?? Date.now;
      // At most 72h of collection plus one day for retries and restart recovery.
      const cutoff = now() - 4 * 86400_000;
      for (const session of listSessionsStrict()) {
        if (session.status !== 'closed' || !session.oncallTraceDir || !session.rootMessageId
          || session.scope === 'chat' || !(Date.parse(session.closedAt ?? '') >= cutoff)) continue;
        const key = JSON.stringify([session.sessionId, session.closedAt, session.oncallTraceDir]);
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
