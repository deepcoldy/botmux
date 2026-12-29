import type { DaemonSession } from '../../core/types.js';
import type { BotConfig } from '../../bot-registry.js';
import { tracePromptDefaults } from '../../utils/oncall-trace-prompts.js';
import { isOncallPromptEligible, isOncallTraceEligible } from '../../services/oncall-trace.js';
import { recordTraceOrigin, type Signal, type TraceReportContext } from '../../services/oncall-trace-report.js';
import { parseApiMessage, parseEventMessage, extractResources, type MessageResource } from './message-parser.js';
import { getMessageDetail } from './client.js';
import { logger } from '../../utils/logger.js';

type Event = Parameters<typeof parseEventMessage>[0];
type Target = Pick<DaemonSession, 'session' | 'larkAppId'>;
const pending = new WeakMap<Target, Signal[]>();
const seen = new WeakSet<Target>();

function attachments(resources: MessageResource[]) {
  return resources.slice(0, 12).map(r => [r.type, r.name, r.key].filter(Boolean).join(' · '));
}

function inbound(event: Event, kind: Signal['kind']): Signal {
  const { parsed, resources } = parseEventMessage(event);
  return { kind, messageId: parsed.messageId, type: parsed.msgType, time: parsed.createTime,
    text: parsed.content, attachments: attachments(resources) };
}

export async function resolveOncallReference(appId: string, chatId: string, ref: Signal,
  fetchDetail = getMessageDetail): Promise<Signal | undefined> {
  const detail = await fetchDetail(appId, ref.messageId, { timeoutMs: 4500 });
  const item = detail?.items?.[0];
  if (!item || item.message_id !== ref.messageId || item.chat_id !== chatId || item.deleted || item.recalled) return;
  const parsed = parseApiMessage(item, undefined, { resolveMentions: true });
  return { ...ref, type: parsed.msgType, time: parsed.createTime, text: parsed.content,
    attachments: attachments(extractResources(parsed.msgType, item.body?.content ?? '')) };
}

// Stage only the accepted, same-chat event. The worker pool allocates the
// session's durable trace directory later, just before the initial dispatch.
export function stageOncallOrigin(ds: Target, ctx: TraceReportContext, event: Event, seed?: Event, recoveredRoot?: string) {
  if (seen.has(ds) || !event?.message || event.message.chat_id !== ds.session.chatId ||
    ds.larkAppId !== ctx.bot.larkAppId || ctx.bot.protectedResults || ds.session.protectedResults ||
    !ctx.bot.defaultOncall?.traceDir) return;
  try {
    if (!isOncallTraceEligible(ctx.bot, ds.session)) return;
    const trigger = inbound(event, 'trigger');
    if (!/^om_[\w-]{1,128}$/.test(trigger.messageId)) return;
    const signals = [trigger];
    if (seed?.message.chat_id === ds.session.chatId && seed.message.message_id !== trigger.messageId
      && /^om_[\w-]{1,128}$/.test(seed.message.message_id)) signals.push(inbound(seed, 'forward'));
    const add = (kind: Signal['kind'], id?: string) => {
      if (id && /^om_[\w-]{1,128}$/.test(id) && !signals.some(s => s.messageId === id)) signals.push({ kind, messageId: id });
    };
    add('root', event.message.root_id || recoveredRoot);
    add('parent', event.message.parent_id);
    pending.set(ds, signals);
    seen.add(ds);
    if (ds.session.oncallTraceDir) flushOncallOrigin(ds, ctx);
  } catch { logger.warn('[oncall-trace] Unable to capture inbound signal'); }
}

export function flushOncallOrigin(ds: Target, ctx: TraceReportContext) {
  const signals = pending.get(ds);
  if (!signals || !ctx.session.oncallTraceDir) return;
  pending.delete(ds);
  const chatId = ctx.session.chatId;
  void recordTraceOrigin(ctx, signals, ref => resolveOncallReference(ds.larkAppId, chatId, ref))
    .catch(() => logger.warn('[oncall-trace] Unable to archive inbound signal'));
}

/** Whether inbound daemon routing may stage origin.json for this chat type
 *  and routing context. Actual collection eligibility is still gated by
 *  stageOncallOrigin / isOncallTraceEligible and protected-result checks. */
export function canRememberOncallOrigin(
  chatType: string | undefined,
  ctx: { crossChatThreadFollowUp?: unknown; completionProposalContinuation?: unknown; reactionEventTrigger?: unknown; oncallPrivateIntake?: unknown },
): boolean {
  return (chatType === 'group' || chatType === 'p2p')
    && !ctx.crossChatThreadFollowUp
    && !ctx.completionProposalContinuation
    && !ctx.reactionEventTrigger
    && !ctx.oncallPrivateIntake;
}

export function oncallReportHint(bot: BotConfig, chatId: string, chatType: string | undefined,
  reminder = false, chatDisplayName?: string) {
  if (bot.promptInjection === 'none' || bot.protectedResults || chatType !== 'group'
    || !isOncallPromptEligible(bot, { chatId, chatType, chatDisplayName })) return '';
  const key = reminder ? 'followUp' : 'initial';
  return (bot.oncallTracePrompts?.[key] ?? tracePromptDefaults[key]) + '\n';
}
