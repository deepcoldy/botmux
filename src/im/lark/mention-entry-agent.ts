import { explicitTemplate, matchesOpeningTemplate, type ExplicitTemplate } from '../../core/agent-template-selector.js';
import type { Session } from '../../types.js';
import { daemonCommandLanePreview, stripLeadingMentions } from './message-parser.js';
import type { BotConfig } from '../../bot-registry.js';
import { selectEntryAgent } from '../../core/entry-agent.js';
import { resolveEntryAgent } from '../../core/resolve-entry-agent.js';
import { assertEntryAgentBackend } from '../../core/opening-backend.js';
import type { SessionCliLaunchSnapshotV1 } from '../../types.js';
import type { RoutingContext } from './event-dispatcher.js';
import { messageMentionsBot } from './message-parser.js';

interface MentionEvent {
  sender?: { sender_type?: string; sender_id?: { open_id?: string } };
  message?: Parameters<typeof messageMentionsBot>[0];
}

/** Evaluate only when opening a session. Existing threads retain their launch snapshot. */
export function feishuMentionLaunchSnapshot(
  ctx: RoutingContext,
  event: MentionEvent,
  isForeignBot: boolean,
  bot: { config: Pick<BotConfig, 'feishuMentionAgent'> & Parameters<typeof assertEntryAgentBackend>[0]; botOpenId?: string },
): SessionCliLaunchSnapshotV1 | undefined {
  const rule = bot.config.feishuMentionAgent;
  if (!rule || ctx.chatType !== 'group' || isForeignBot
    || event.sender?.sender_type !== 'user' || ctx.sessionGroupBirth || ctx.messageListener
    || ctx.substituteTrigger || ctx.commandTrigger || ctx.crossChatThreadFollowUp
    || ctx.vcMeetingImTurnOrigin || ctx.completionProposalContinuation || ctx.reactionEventTrigger || ctx.oncallPrivateIntake) return;
  const mentioned = (message: MentionEvent['message']) => messageMentionsBot(message, ctx.larkAppId, bot.botOpenId);
  const seed: MentionEvent | undefined = ctx.forwardSeedData;
  const sameSenderSeed = seed?.sender?.sender_type === 'user' && !!event.sender.sender_id?.open_id
    && seed.sender.sender_id?.open_id === event.sender.sender_id.open_id;
  if (mentioned(event.message) || (sameSenderSeed && mentioned(seed?.message))) {
    const agent = selectEntryAgent(rule, ctx.chatId);
    if (!agent) return;
    const selected = resolveEntryAgent(agent);
    assertEntryAgentBackend(bot.config, selected.cliId);
    return selected;
  }
}

/** Capabilities used before a Session exists, including topic headers and slash commands. */
export function mentionOpeningBotConfig(bot: BotConfig, launch?: SessionCliLaunchSnapshotV1): BotConfig {
  if (!launch) return bot;
  return {
    ...bot,
    cliId: launch.cliId,
    cliRuntime: undefined,
    cliPathOverride: launch.cliPathOverride ?? undefined,
    wrapperCli: launch.wrapperCli ?? undefined,
    cliLaunchMode: launch.cliLaunchMode ?? undefined,
    model: launch.model ?? undefined,
    reasoningEffort: launch.reasoningEffort ?? undefined,
    cliConfigDir: launch.cliConfigDir ?? undefined,
  };
}

/** Parse the same native message representation on dispatch and delivery. Only the
 * addressed Bot's leading mentions belong to the selector, never the task body. */
export function agentCommand(data: Parameters<typeof daemonCommandLanePreview>[0], appId: string, botOpenId?: string) {
  if (data.message?.message_type !== 'text' && data.message?.message_type !== 'post') return;
  const { text, mentions } = daemonCommandLanePreview(data);
  const selfMentions = mentions.filter(m => (botOpenId && m.openId === botOpenId) || m.appId === appId);
  const lane = selfMentions.length ? stripLeadingMentions(text, selfMentions) : text.trimStart();
  const match = /^\/agent_([a-z][a-z0-9_-]{0,31})(?=\s|$)/.exec(lane);
  if (match) return { alias: match[1]!, body: lane.slice(match[0].length).trimStart() };
}

export function feishuTemplateRequest(
  ctx: RoutingContext, data: Parameters<typeof daemonCommandLanePreview>[0], foreign: boolean,
  bot: { config: BotConfig; botOpenId?: string }, resources: number, session?: Session,
) {
  const aliases = bot.config.agentAliases;
  if (!aliases?.length || foreign || data.sender?.sender_type !== 'user' || ctx.chatType !== 'group'
    || ctx.messageListener || ctx.forwardSeedData || ctx.substituteTrigger || ctx.crossChatThreadFollowUp
    || ctx.sessionGroupBirth || ctx.cascadeBodyReentry || ctx.effortTaskReentry || ctx.completionProposalContinuation || ctx.reactionEventTrigger) return;
  const cmd = agentCommand(data, ctx.larkAppId, bot.botOpenId);
  if (!cmd || (!messageMentionsBot(data.message, ctx.larkAppId, bot.botOpenId)
    && ctx.commandTrigger?.cmd !== '/agent_' + cmd.alias)) return;
  if (ctx.commandTrigger?.prompt) return;
  const binding = aliases.find(item => item.alias === cmd.alias);
  if (!binding && ctx.commandTrigger) return;
  if (!binding) return { error: '当前 Bot 未开放模板别名 ' + cmd.alias };
  if (!cmd.body && !resources) return { error: '用法：/agent_' + cmd.alias + ' 任务内容（也可以附上文件）' };
  const selected = explicitTemplate(aliases, cmd.alias);
  if (session && !matchesOpeningTemplate(session, selected)) return { error: '当前话题使用其他 Agent 模板，请另开话题。' };
  return { selected, body: cmd.body };
}

export function explicitOpeningSnapshot(bot: BotConfig, selected: ExplicitTemplate): SessionCliLaunchSnapshotV1 {
  const snapshot = resolveEntryAgent({ kind: 'template', agentId: selected.agentId });
  assertEntryAgentBackend(bot, snapshot.cliId);
  return { ...snapshot, entryAlias: selected.alias };
}
