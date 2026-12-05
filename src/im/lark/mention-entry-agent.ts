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
    || ctx.vcMeetingImTurnOrigin || ctx.completionProposalContinuation || ctx.oncallPrivateIntake) return;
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
