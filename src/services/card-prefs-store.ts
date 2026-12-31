import { REPLY_FOOTER_DEFAULTS, REPLY_FOOTER_KEYS, normalizeReplyFooter, normalizeReplyFooterTemplate, type ReplyFooterPreferences } from './reply-footer.js';
import { normalizeReactionEventTriggerConfig, type ReactionEventTriggerConfig } from '../im/lark/reaction-event.js';
import { normalizeReplyFooterCost } from './reply-turn-cost.js';
import { normalizeDocCommentDefaultChatId } from '../core/doc-comment-routing.js';
/**
 * Per-bot card-behaviour preferences. Mirrors the brand-store / oncall-store
 * pattern: cross-process file lock + atomic write of bots.json, plus an
 * in-memory registry sync so the daemon's own card builders pick up the change
 * without a restart.
 *
 * Per-bot card and related session preferences:
 *   • usageDisplay              — where to show native Context / Token usage:
 *                                  'streaming' (default) = live streaming card
 *                                  body, 'footer' = ordinary reply-card footer,
 *                                  'off' = nowhere
 *   • showUsageQuota            — whether to show 5h / 7d rolling account quota
 *                                  segments in the card usage line (default on;
 *                                  only explicit false persists)
 *   • disableStreamingCard      — suppress the live streaming session card
 *   • hiddenStreamingCardButtons — omit selected controls from live cards
 *   • silentTurnReactions       — drop the ✋→✅ lightweight status reactions on
 *                                  the trigger message in card-off sessions, and
 *                                  suppress Codex App steer acknowledgement
 *                                  messages in any card mode
 *   • silentTurnReceipt         — drop the explicit-@ 「已处理完毕」 text receipt
 *                                  when a turn ends with nothing_to_send; the
 *                                  required-reply-missing warning still sends
 *   • suppressResumeSuccessNotice — omit the ordinary "session resumed" text
 *                                  receipt from the resume button, /resume,
 *                                  /adopt <id> and Dashboard resume; card
 *                                  updates, progress, errors and the fresh
 *                                  history warning still appear (opt-in, off)
 *   • writableTerminalLinkInCard — embed a directly-usable writable terminal
 *                                  link in the streaming card body
 *   • goalStatusCard            — Codex / TRAE native-goal status card
 *                                  (opt-in, default off)
 *   • followUpReply             — mid-turn replies: answer a folded Lark
 *                                  message at once (Claude Code adopt, Codex
 *                                  steer) and post Codex mid-turn progress
 *                                  (opt-in, default off)
 *   • privateCard               — `/card` sends a private ephemeral snapshot
 *                                  (visible to the talk-grant audience) instead
 *                                  of the group-visible live card
 *   • cotEnabled              — stream the model's thinking process into a
 *                                  native Feishu CoT message during turns
 *                                  (bot-level master switch; per-chat opt-out
 *                                  via /cot off)
 *   • senderTag                 — inject the per-turn `<sender>` tag naming who
 *                                  spoke (default on; off drops per-message
 *                                  identity from the prompt)
 *   • regularGroupReplyMode     — per-bot DEFAULT session mode for regular
 *                                  groups: chat | chat-topic | new-topic | shared
 *                                  (see chat-reply-mode-store). Default 'chat'.
 */
import { isCardCostCurrency } from './model-pricing.js';
import { rmwBotEntry } from './config-store.js';
import { replyCardRecapDefaultOn, resolveReplyCardRecap } from './reply-card-recap-policy.js';
import { REACTION_EMOJI_KEYS, parseReactionEmoji, readReactionEmoji, type ReactionEmojiKey } from '../core/reaction-emoji.js';
import {
  getBot,
  normalizeUsageDisplay,
  normalizeCostDisplay,
  normalizeCotEnabled,
  resolveCotConfig,
  DEFAULT_USAGE_DISPLAY,
  DEFAULT_COST_DISPLAY,
  type ChatReplyMode,
  type UsageDisplayMode,
  type CostDisplayMode,
} from '../bot-registry.js';
import { logger } from '../utils/logger.js';
import { dashboardEventBus } from '../core/dashboard-events.js';
import { normalizeReplyCardMode, type ReplyCardMode } from './turn-reply-card.js';
import {
  notifyPinStreamingCardChanged,
  serializePinStreamingCardConfigChange,
} from './pin-streaming-card-change.js';
import { mermaidPatch, mermaidSettings, type MermaidSettings } from './reply-mermaid-settings.js';
import { notifyFollowUpReplyChanged } from './follow-up-reply-change.js';
import { notifyFoldBackgroundUpdatesChanged } from './fold-background-updates-change.js';
import { notifyStreamingCardAutoTitleChanged } from './streaming-card-auto-title-change.js';
import {
  normalizeHiddenStreamingCardButtons,
  resolveStreamingCardFoldedLayout,
  type StreamingCardButtonId,
} from '../im/lark/streaming-card-buttons.js';

import { normalizeCodexBrowserConfig, type CodexBrowserConfig } from '../core/codex-browser-config.js';

class BrowserBridgeDisabledError extends Error {}
const pendingCardVisibilityWrites = new Map<string, number>();

export interface BotCardPrefs extends ReplyFooterPreferences, MermaidSettings {
  showReplyTiming: boolean;
  /** Where to show native Context / Token usage:
   *  'streaming' (default) = live streaming card body, 'footer' = ordinary
   *  reply-card footer, 'off' = nowhere. */
  usageDisplay: UsageDisplayMode;
  /** Whether to show 5h / 7d rolling account quota percentages in the card
   *  usage line. Default TRUE (absent = on; only explicit false persists). */
  showUsageQuota: boolean;
  /** Session-cumulative cost display on cards: 'off' (default), 'usd', or 'cny'. */
  costDisplay: CostDisplayMode;
  disableStreamingCard: boolean;
  replyCardMode: ReplyCardMode;
  hiddenStreamingCardButtons: StreamingCardButtonId[];
  /** Default true; only false is persisted to restore the classic live-card layout. */
  streamingCardFoldedLayout: boolean;
  /** Claude Code: a live-card effort pick reloads the idle session in place.
   *  Default false; only true persists. */
  claudeEffortApplyNow: boolean;
  /** Claude Code: live-card Advisor picker. Default false; only true persists. */
  claudeAdvisorButton: boolean;
  /** Prefer manual or CLI auto-summarized session title in streaming card headers. Default false; only true persists. */
  streamingCardAutoTitle: boolean;
  /** Opt-in: asynchronously summarize each new topic in shared sessions via one-shot CLI call. Default false; only true persists. */
  streamingCardSharedTopicAiTitle: boolean;
  pinStreamingCard: boolean;
  silentTurnReactions: boolean;
  /** Explicit-@ turns ending with BOTMUX_NOTHING_TO_SEND still post the
   * 「已处理完毕」 text receipt. Default true; only an explicit false persists.
   *  The required-reply-missing warning is unaffected. */
  silentTurnReceipt: boolean;
  /** Person-addressed turns ending in deliberate silence trigger one recheck
   *  turn. Default false; only an explicit true persists. */
  silentTurnRecheck: boolean;
  receivedReactionEmoji: string | null;
  doneReactionEmoji: string | null;
  /** Feishu reaction-event wake-up trigger; absent/off means no event routing. */
  reactionEventTrigger?: ReactionEventTriggerConfig | null;
  /** Suppress the ordinary Feishu "session resumed" success receipt.
   *  Card updates, recovery progress, failures and the fresh-history warning
   *  are unaffected. Default false; only an explicit true persists. */
  suppressResumeSuccessNotice: boolean;
  /** Closed-card display only; both default false and persist only when true. */
  hideClosedCardWorkingDir: boolean;
  hideClosedCardResumeCommand: boolean;
  /** Runtime-only readback signal; never persisted to bots.json. */
  cardVisibilityWritePending?: boolean;
  /** Experimental Codex App presentation mode. Default false preserves the
   * legacy full-prompt UserMessage; true moves Botmux metadata to hidden
   * app-server context for newly dispatched turns. */
  codexAppCleanInput: boolean;
  /** Codex App browser bridge. Default false; the dashboard toggle uses the
   * default Chrome family. Edge/pluginRoot remain JSON-only advanced options. */
  codexBrowser: boolean;
  codexBrowserAutoApproveOrigins: boolean;
  writableTerminalLinkInCard: boolean;
  sessionHistoryLinkInCard: boolean;
  /** Codex / TRAE native-goal status card. Default false; only true persists. */
  goalStatusCard: boolean;
  /** Mid-turn replies (see BotConfig.followUpReply). Default false; only true persists. */
  followUpReply: boolean;
  /** Fold intermediate waiting updates while watching background tasks. Default TRUE; only explicit false persists. */
  foldBackgroundUpdates: boolean;
  privateCard: boolean;
  /** Opt in to model-selected Feishu bubbles for ordinary replies. */
  adaptiveReplies: boolean;
  /** Compact overflow menu (terminal/model/close) on ordinary reply cards.
   *  Default false; only an explicit true enables it. */
  replyCardActions: boolean;
  /** Next-input suggestion button on the last reply card of a turn.
   *  Default TRUE (absent = on; only an explicit false persists). */
  replyCardNextStep: boolean;
  /** Collapsed「本轮回顾」panel on the last reply card of a turn.
   *  Ordinary bots default on; isolated bots retain the legacy opt-in default. */
  replyCardRecap: boolean;
  /** Context-dependent absence default, exposed so UI dirty state can tell an
   *  isolated default-off from an explicit user override. */
  replyCardRecapDefault: boolean;
  /** Per-bot override for in-card task & sub-session progress: null = inherit global, true = on, false = off. */
  taskProgressInCard: boolean | null;
  /** Per-bot step threshold override (2..10): null = inherit global. */
  taskProgressMinSteps: number | null;
  /** Per-bot tri-state override for the #4583 bot-to-bot serial queue:
   *  null = inherit global config (default ON), true = force serial,
   *  false = allow foreign-bot messages into the busy-input/steer path. */
  botToBotSerialInput: boolean | null;
  /** In-card activity in unified replies, native CoT in legacy replies.
   *  Defaults off for adaptive replies, on otherwise. Per-chat
   *  opt-out lives in noCotChats (`/cot off`), not here. */
  cotEnabled: boolean;
  /** Whether CoT messages and unified reply card activity include internal
   *  `thinking` blocks. Default TRUE (absent = show; only explicit false persists). */
  cotShowThinking: boolean;
  thinkingCardToolResult: boolean;
  /** Unified reply cards show tool calls/commands/results/counts.
   *  Default TRUE (absent = show; only explicit false persists). Only takes
   *  effect with replyCardMode 'unified'; the value survives mode switches. */
  replyCardShowTools: boolean;
  /** Native CoT alongside unified replies; default false, independent of cotEnabled. */
  replyCardNativeCot: boolean;
  /** Whether each forwarded turn carries a `<sender …/>` tag naming the speaker.
   *  Default TRUE (absent = on; only an explicit false persists), same
   *  convention as cotEnabled. Off also drops the cursor anti-echo note (it is
   *  gated on the tag) and costs two observability signals — see BotConfig.senderTag. */
  senderTag: boolean;
  /** Hide email only in newly rendered sender tags. Default false. */
  senderTagHideEmail: boolean;
  /** Keep development-host addresses out of Lark replies (BotConfig.hideLocalAddresses).
   *  Default false; only an explicit true persists. */
  hideLocalAddresses: boolean;
  /** When true, this bot's daemon watches host load/mem and DMs the owner on
   *  overload enter/recover edges. Machine-wide signal, so designate one bot;
   *  a shared episode lock de-dups if several have it on. Default false. */
  overloadAlert: boolean;
  /** bot@bot 同目录拉起: when a bot is @-ed into a chat where a sibling bot is
   *  already working, inherit that sibling's workingDir & skip the repo card.
   *  Default TRUE (unlike the others) — only an explicit false is persisted. */
  botToBotSameDir: boolean;
  /** 被动入群（bot.added）时自动把 owner 拉进群。缺省 = 开；只有显式 false
   *  持久化（同 cotEnabled 约定）。 */
  autoInviteOwnerOnGroupAdd: boolean;
  /** 主动开工 — 场景①: auto-start when added to a new chat (see auto-start.ts). */
  autoStartOnGroupJoin: boolean;
  /** 主动开工 — 场景① optional pre-configured first-turn prompt ('' = none). */
  autoStartOnGroupJoinPrompt: string;
  /** 主动开工 — 场景① custom join seed message ('' = built-in i18n text). */
  autoStartOnGroupJoinSeed: string;
  groupJoinStatusCard: boolean;
  groupJoinStatusCardBody: string;
  /** 主动开工 — 场景②: auto-start on every new topic in a topic group. */
  autoStartOnNewTopic: boolean;
  /** Confirm directory/worktree and launch model in a combined new-topic form. Default false. */
  topicStartConfirm: boolean;
  /** 群负责人（默认接待者）开关，默认关。 */
  chatManagerEnabled: boolean;
  /** 共享回复模式下，群负责人免 @ 接的顶层消息也开话题，默认关。 */
  chatManagerSharedTopic: boolean;
  autoStartExcludedChats: string[];
  /** 主动开工 — 入群执行命令开关（不经 LLM，见 BotConfig.groupJoinCommandEnabled）。 */
  groupJoinCommandEnabled: boolean;
  /** 主动开工 — 入群执行的命令（'' = 未配置）。 */
  groupJoinCommand: string;
  /** Per-bot DEFAULT regular-group session mode (chat | chat-topic | new-topic | shared). */
  regularGroupReplyMode: ChatReplyMode;
  /** Per-bot 4-tier @-requirement policy for regular groups (default 'always'). */
  regularGroupMentionMode: 'always' | 'topic' | 'never' | 'ambient';
  /** 文档订阅新订阅默认评论触发范围（default 'mention-only'）。 */
  docSubscribeDefaultMode: 'mention-only' | 'all';
  docCommentDefaultChatId: string;
  /** Explicit /summary records a project-local summary.md when enabled. */
  summaryMemory: boolean;
  /** Target path for summary memory. Relative paths resolve against the current project root. */
  summaryMemoryPath: string;
}

/** Current card prefs for a bot (`usageDisplay` defaults to 'streaming';
 * `botToBotSameDir`, `cotEnabled`, `replyCardNextStep` and a few other booleans
 * default true — each field's own comment states which; recap's default also
 * depends on isolation, and the remaining booleans default false). */
export function getBotCardPrefs(larkAppId: string): BotCardPrefs {
  try {
    const c = getBot(larkAppId).config;
    return {
      ...REPLY_FOOTER_DEFAULTS,
      ...normalizeReplyFooter(c),
      showReplyTiming: c.showReplyTiming === true,
      usageDisplay: normalizeUsageDisplay(c),
      showUsageQuota: c.showUsageQuota !== false,
      costDisplay: normalizeCostDisplay(c),
      disableStreamingCard: c.disableStreamingCard === true,
      ...mermaidSettings(c),
      replyCardMode: normalizeReplyCardMode(c.replyCardMode),
      hiddenStreamingCardButtons: normalizeHiddenStreamingCardButtons(c.hiddenStreamingCardButtons) ?? [],
      streamingCardFoldedLayout: resolveStreamingCardFoldedLayout(c),
      claudeEffortApplyNow: c.claudeEffortApplyNow === true,
      claudeAdvisorButton: c.claudeAdvisorButton === true,
      streamingCardAutoTitle: c.streamingCardAutoTitle === true,
      streamingCardSharedTopicAiTitle: c.streamingCardSharedTopicAiTitle === true,
      pinStreamingCard: c.pinStreamingCard === true,
      silentTurnReactions: c.silentTurnReactions === true,
      silentTurnReceipt: c.silentTurnReceipt !== false,
      silentTurnRecheck: c.silentTurnRecheck === true,
      receivedReactionEmoji: readReactionEmoji(c.receivedReactionEmoji),
      doneReactionEmoji: readReactionEmoji(c.doneReactionEmoji),
      reactionEventTrigger: normalizeReactionEventTriggerConfig(c.reactionEventTrigger) ?? null,
      suppressResumeSuccessNotice: c.suppressResumeSuccessNotice === true,
      hideClosedCardWorkingDir: c.hideClosedCardWorkingDir === true,
      hideClosedCardResumeCommand: c.hideClosedCardResumeCommand === true,
      cardVisibilityWritePending: (pendingCardVisibilityWrites.get(larkAppId) ?? 0) > 0,
      codexAppCleanInput: c.codexAppCleanInput === true,
      codexBrowser: c.codexBrowser?.enabled === true,
      codexBrowserAutoApproveOrigins: c.codexBrowser?.autoApproveOrigins === true,
      thinkingCardToolResult: c.thinkingCardToolResult !== false,
      cotShowThinking: c.cotShowThinking !== false,
      replyCardShowTools: c.replyCardShowTools !== false,
      replyCardNativeCot: c.replyCardNativeCot === true,
      writableTerminalLinkInCard: c.writableTerminalLinkInCard === true,
      sessionHistoryLinkInCard: c.sessionHistoryLinkInCard === true,
      goalStatusCard: c.goalStatusCard === true,
      followUpReply: c.followUpReply === true,
      foldBackgroundUpdates: c.foldBackgroundUpdates !== false,
      privateCard: c.privateCard === true,
      adaptiveReplies: c.adaptiveReplies === true,
      replyCardActions: c.replyCardActions === true,
      replyCardNextStep: c.replyCardNextStep !== false,
      replyCardRecap: resolveReplyCardRecap(c),
      replyCardRecapDefault: replyCardRecapDefaultOn(c),
      taskProgressInCard: typeof c.taskProgressInCard === 'boolean' ? c.taskProgressInCard : null,
      taskProgressMinSteps: typeof c.taskProgressMinSteps === 'number'
        && Number.isFinite(c.taskProgressMinSteps)
        && c.taskProgressMinSteps >= 2 && c.taskProgressMinSteps <= 10
        ? Math.round(c.taskProgressMinSteps)
        : null,
      botToBotSerialInput: typeof c.botToBotSerialInput === 'boolean' ? c.botToBotSerialInput : null,
      cotEnabled: c.cotEnabled !== false,
      senderTag: c.senderTag !== false,
      senderTagHideEmail: c.senderTagHideEmail === true,
      hideLocalAddresses: c.hideLocalAddresses === true,
      overloadAlert: c.overloadAlert === true,
      botToBotSameDir: c.botToBotSameDir !== false,
      autoInviteOwnerOnGroupAdd: c.autoInviteOwnerOnGroupAdd !== false,
      autoStartOnGroupJoin: c.autoStartOnGroupJoin === true,
      autoStartOnGroupJoinPrompt: typeof c.autoStartOnGroupJoinPrompt === 'string' ? c.autoStartOnGroupJoinPrompt : '',
      autoStartOnGroupJoinSeed: typeof c.autoStartOnGroupJoinSeed === 'string' ? c.autoStartOnGroupJoinSeed : '',
      groupJoinStatusCard: c.groupJoinStatusCard === true,
      groupJoinStatusCardBody: c.groupJoinStatusCardBody ?? '',
      autoStartOnNewTopic: c.autoStartOnNewTopic === true,
      topicStartConfirm: c.topicStartConfirm === true,
      chatManagerEnabled: c.chatManagerEnabled === true,
      chatManagerSharedTopic: c.chatManagerSharedTopic === true,
      autoStartExcludedChats: c.autoStartExcludedChats ?? [],
      groupJoinCommandEnabled: c.groupJoinCommandEnabled === true,
      groupJoinCommand: typeof c.groupJoinCommand === 'string' ? c.groupJoinCommand : '',
      regularGroupReplyMode: c.regularGroupReplyMode ?? 'chat-topic',
      regularGroupMentionMode: c.regularGroupMentionMode === 'topic' || c.regularGroupMentionMode === 'never' || c.regularGroupMentionMode === 'ambient'
        ? c.regularGroupMentionMode : 'always',
      docSubscribeDefaultMode: c.docSubscribeDefaultMode === 'all' ? 'all' : 'mention-only',
      docCommentDefaultChatId: c.docCommentDefaultChatId ?? '',
      summaryMemory: c.summaryMemory === true,
      summaryMemoryPath: typeof c.summaryMemoryPath === 'string' && c.summaryMemoryPath.trim() ? c.summaryMemoryPath.trim() : 'summary.md',
    };
  } catch {
    return {
      ...REPLY_FOOTER_DEFAULTS,
      showReplyTiming: false,
      usageDisplay: DEFAULT_USAGE_DISPLAY,
      showUsageQuota: true,
      costDisplay: DEFAULT_COST_DISPLAY,
      disableStreamingCard: false,
      ...mermaidSettings(),
      replyCardMode: 'legacy',
      hiddenStreamingCardButtons: [],
      streamingCardFoldedLayout: true,
      claudeEffortApplyNow: false,
      claudeAdvisorButton: false,
      streamingCardAutoTitle: false,
      streamingCardSharedTopicAiTitle: false,
      pinStreamingCard: false,
      silentTurnReactions: false,
      silentTurnReceipt: true,
      silentTurnRecheck: false,
      receivedReactionEmoji: null,
      doneReactionEmoji: null,
      reactionEventTrigger: null,
      suppressResumeSuccessNotice: false,
      hideClosedCardWorkingDir: false,
      hideClosedCardResumeCommand: false,
      cardVisibilityWritePending: (pendingCardVisibilityWrites.get(larkAppId) ?? 0) > 0,
      codexAppCleanInput: false,
      codexBrowser: false,
      codexBrowserAutoApproveOrigins: false,
      thinkingCardToolResult: true,
      cotShowThinking: true,
      replyCardShowTools: true,
      replyCardNativeCot: false,
      writableTerminalLinkInCard: false,
      sessionHistoryLinkInCard: false,
      goalStatusCard: false,
      followUpReply: false,
      foldBackgroundUpdates: true,
      privateCard: false,
      adaptiveReplies: false,
      replyCardActions: false,
      replyCardNextStep: true,
      replyCardRecap: true,
      replyCardRecapDefault: true,
      taskProgressInCard: null,
      taskProgressMinSteps: null,
      botToBotSerialInput: null,
      cotEnabled: true,
      senderTag: true,
      senderTagHideEmail: false,
      hideLocalAddresses: false,
      overloadAlert: false,
      botToBotSameDir: true,
      autoInviteOwnerOnGroupAdd: true,
      autoStartOnGroupJoin: false,
      autoStartOnGroupJoinPrompt: '',
      autoStartOnGroupJoinSeed: '',
      groupJoinStatusCard: false,
      groupJoinStatusCardBody: '',
      autoStartOnNewTopic: false,
      topicStartConfirm: false,
      chatManagerEnabled: false,
      chatManagerSharedTopic: false,
      autoStartExcludedChats: [],
      groupJoinCommandEnabled: false,
      groupJoinCommand: '',
      regularGroupReplyMode: 'chat-topic',
      regularGroupMentionMode: 'always',
      docSubscribeDefaultMode: 'mention-only',
      docCommentDefaultChatId: '',
      summaryMemory: false,
      summaryMemoryPath: 'summary.md',
    };
  }
}

/**
 * Persist a partial card-prefs change. Only the keys present in `patch` are
 * touched. Sparse storage is field-specific: most booleans persist only their
 * non-default side, while recap preserves explicit true as well as false so a
 * frozen-isolated or future-isolated session cannot lose its opt-in. Returns
 * the full resolved prefs after the write.
 */
export async function updateBotCardPrefs(
  larkAppId: string,
  patch: Partial<Omit<BotCardPrefs, 'replyFooterTemplate'>> & { replyFooterTemplate?: string | null },
): Promise<{ ok: true; prefs: BotCardPrefs } | { ok: false; reason: string }> {
  const visibilityWrite = patch.disableStreamingCard !== undefined
    || patch.hideClosedCardWorkingDir !== undefined || patch.hideClosedCardResumeCommand !== undefined;
  if (visibilityWrite) pendingCardVisibilityWrites.set(larkAppId, (pendingCardVisibilityWrites.get(larkAppId) ?? 0) + 1);
  try {
    const result = patch.pinStreamingCard !== undefined
      ? await serializePinStreamingCardConfigChange(larkAppId, () => updateBotCardPrefsInternal(larkAppId, patch))
      : await updateBotCardPrefsInternal(larkAppId, patch);
    return result.ok ? { ok: true, prefs: { ...result.prefs,
      cardVisibilityWritePending: (pendingCardVisibilityWrites.get(larkAppId) ?? 0) > (visibilityWrite ? 1 : 0),
    } } : result;
  } finally {
    if (visibilityWrite) {
      const remaining = (pendingCardVisibilityWrites.get(larkAppId) ?? 1) - 1;
      if (remaining) pendingCardVisibilityWrites.set(larkAppId, remaining);
      else pendingCardVisibilityWrites.delete(larkAppId);
    }
  }
}

async function updateBotCardPrefsInternal(
  larkAppId: string,
  patch: Partial<Omit<BotCardPrefs, 'replyFooterTemplate'>> & { replyFooterTemplate?: string | null },
): Promise<{ ok: true; prefs: BotCardPrefs } | { ok: false; reason: string }> {
  let bot;
  try { bot = getBot(larkAppId); } catch { return { ok: false, reason: 'bot_not_registered' }; }
  // Validate the whole submitted pair before entering the write transaction.
  // Omitted fields never clear existing (including legacy/custom) values.
  patch = { ...patch };
  if (patch.docCommentDefaultChatId !== undefined) {
    const chatId = normalizeDocCommentDefaultChatId(patch.docCommentDefaultChatId);
    if (!chatId && patch.docCommentDefaultChatId !== '') return { ok: false, reason: 'invalid_doc_comment_default_chat_id' };
    patch.docCommentDefaultChatId = chatId ?? '';
  }
  const diagrams = mermaidPatch(patch);
  if (!diagrams) return { ok: false, reason: 'invalid_mermaid_settings' };
  if (patch.groupJoinStatusCardBody !== undefined) patch.groupJoinStatusCardBody = patch.groupJoinStatusCardBody.trim();
  for (const key of REACTION_EMOJI_KEYS) {
    if (patch[key] === undefined) continue;
    const parsed = parseReactionEmoji(patch[key]);
    if (!parsed.ok) return { ok: false, reason: `invalid_${key}` };
    patch[key] = parsed.value;
  }
  if (patch.reactionEventTrigger !== undefined) {
    if (patch.reactionEventTrigger === null) {
      patch.reactionEventTrigger = null;
    } else {
      const normalizedTrigger = normalizeReactionEventTriggerConfig(patch.reactionEventTrigger);
      if (!normalizedTrigger) return { ok: false, reason: 'invalid_reaction_event_trigger' };
      patch.reactionEventTrigger = normalizedTrigger;
    }
  }
  const previousPinStreamingCard = bot.config.pinStreamingCard === true;
  let savedBrowser: CodexBrowserConfig | undefined = bot.config.codexBrowser;

  const apply = (entry: any, key: keyof BotCardPrefs, val: boolean | undefined) => {
    if (val === undefined) return;
    if (val) entry[key] = true;
    else delete entry[key];
  };
  // Default-TRUE boolean: persist only an explicit `false`; `true` drops the key
  // (absent === on), keeping bots.json tidy and the default ON.
  const applyDefaultTrue = (entry: any, key: keyof BotCardPrefs, val: boolean | undefined) => {
    if (val === undefined) return;
    if (val) delete entry[key];
    else entry[key] = false;
  };
  // String prefs: store verbatim when non-blank, drop the key when blank/absent
  // so bots.json stays tidy (absent === "no prompt").
  const applyStr = (entry: any, key: keyof BotCardPrefs, val: string | undefined) => {
    if (val === undefined) return;
    if (val.trim()) entry[key] = val;
    else delete entry[key];
  };
  // Regular-group default mode: store only the non-default modes; 'chat-topic'
  // (the default) drops the key so bots.json stays tidy (absent === 'chat-topic').
  const applyMode = (entry: any, key: keyof BotCardPrefs, val: ChatReplyMode | undefined) => {
    if (val === undefined) return;
    if (val === 'chat' || val === 'new-topic' || val === 'shared') entry[key] = val;
    else delete entry[key];
  };
  // 4-tier @ policy: store only the non-default tiers; 'always' (default) drops
  // the key so bots.json stays tidy (absent === 'always').
  const applyMention = (entry: any, key: keyof BotCardPrefs, val: 'always' | 'topic' | 'never' | 'ambient' | undefined) => {
    if (val === undefined) return;
    if (val === 'topic' || val === 'never' || val === 'ambient') entry[key] = val;
    else delete entry[key];
  };
  // 文档订阅默认触发范围：只存 'all'；'mention-only'（默认）删键保持 bots.json 干净。
  const applyDocMode = (entry: any, key: keyof BotCardPrefs, val: 'mention-only' | 'all' | undefined) => {
    if (val === undefined) return;
    if (val === 'all') entry[key] = 'all';
    else delete entry[key];
  };
  // 用量显示位置：只存非默认模式；'streaming'（默认）删键保持 bots.json 干净
  // （absent === 'streaming'）。
  const applyUsageDisplay = (entry: any, key: keyof BotCardPrefs, val: UsageDisplayMode | undefined) => {
    if (val === undefined) return;
    if (val === 'footer' || val === 'off') entry[key] = val;
    else delete entry[key];
  };
  // 会话费用显示：只存非默认模式；'off'（默认）删键保持 bots.json 干净。
  const applyCostDisplay = (entry: any, key: keyof BotCardPrefs, val: CostDisplayMode | undefined) => {
    if (val === undefined) return;
    if (isCardCostCurrency(val)) entry[key] = val;
    else delete entry[key];
  };
  const applyFooterTemplate = (entry: any, val: string | null | undefined) => {
    if (val === undefined) return;
    const normalized = val === null ? undefined : normalizeReplyFooterTemplate(val);
    if (normalized) entry.replyFooterTemplate = normalized;
    else delete entry.replyFooterTemplate;
  };
  // 本轮费用摘要默认关闭；与默认值完全一致的配置删键，保持 bots.json 稀疏。
  const applyReplyCost = (entry: any, val: ReplyFooterPreferences['replyFooterCost'] | undefined) => {
    if (val === undefined) return;
    const normalized = normalizeReplyFooterCost(val);
    if (!normalized || (!normalized.enabled && normalized.mode === 'compact'
      && normalized.currency === 'usd' && !normalized.showSessionTotal)) {
      delete entry.replyFooterCost;
    } else {
      entry.replyFooterCost = normalized;
    }
  };
  const applyHiddenButtons = (entry: any, val: StreamingCardButtonId[] | undefined) => {
    if (val === undefined) return;
    const normalized = normalizeHiddenStreamingCardButtons(val);
    if (normalized) entry.hiddenStreamingCardButtons = normalized;
    else delete entry.hiddenStreamingCardButtons;
  };

  let committedMermaid: MermaidSettings | undefined;
  let committedReactionEmojis: Record<ReactionEmojiKey, string | null> | undefined;
  let committedReactionEventTrigger: ReactionEventTriggerConfig | undefined;
  let committedDisplay: Pick<import('../bot-registry.js').BotConfig, 'adaptiveReplies' | 'replyCardMode' | 'cotEnabled'> | undefined;
  let committedClosedCardPrivacy: Pick<BotCardPrefs, 'hideClosedCardWorkingDir' | 'hideClosedCardResumeCommand'> | undefined;
  let committedTopicStartConfirm: boolean | undefined;
  let committedReplyCost: ReplyFooterPreferences['replyFooterCost'];
  let committedSilentTurnReceipt: boolean | undefined;
  // Default-off opt-in: only an explicit true is persisted; publish the
  // committed value in onCommitted for cross-entry (/botconfig) commit order.
  let committedSilentTurnRecheck: boolean | undefined;
  const r = await rmwBotEntry<BotCardPrefs>(larkAppId, (entry) => {
    Object.assign(entry, diagrams);
    if (diagrams.replyCardMermaid === false) delete entry.replyCardMermaid;
    committedMermaid = mermaidSettings(entry);
    if (entry.replyCardMode === 'final-only') {
      entry.replyCardMode = 'unified';
      entry.disableStreamingCard = true;
    }
    for (const key of REPLY_FOOTER_KEYS) {
      (REPLY_FOOTER_DEFAULTS[key] ? applyDefaultTrue : apply)(entry, key, patch[key]);
    }
    applyFooterTemplate(entry, patch.replyFooterTemplate);
    applyReplyCost(entry, patch.replyFooterCost);
    committedReplyCost = normalizeReplyFooter(entry).replyFooterCost;
    apply(entry, 'showReplyTiming', patch.showReplyTiming);
    applyUsageDisplay(entry, 'usageDisplay', patch.usageDisplay);
    applyDefaultTrue(entry, 'showUsageQuota', patch.showUsageQuota);
    applyCostDisplay(entry, 'costDisplay', patch.costDisplay);
    apply(entry, 'disableStreamingCard', patch.disableStreamingCard);
    if (patch.replyCardMode !== undefined) {
      if (patch.replyCardMode === 'legacy') delete entry.replyCardMode;
      else entry.replyCardMode = patch.replyCardMode;
    }
    applyHiddenButtons(entry, patch.hiddenStreamingCardButtons);
    applyDefaultTrue(entry, 'streamingCardFoldedLayout', patch.streamingCardFoldedLayout);
    apply(entry, 'claudeEffortApplyNow', patch.claudeEffortApplyNow);
    apply(entry, 'claudeAdvisorButton', patch.claudeAdvisorButton);
    apply(entry, 'streamingCardAutoTitle', patch.streamingCardAutoTitle);
    apply(entry, 'streamingCardSharedTopicAiTitle', patch.streamingCardSharedTopicAiTitle);
    apply(entry, 'pinStreamingCard', patch.pinStreamingCard);
    apply(entry, 'silentTurnReactions', patch.silentTurnReactions);
    applyDefaultTrue(entry, 'silentTurnReceipt', patch.silentTurnReceipt);
    apply(entry, 'silentTurnRecheck', patch.silentTurnRecheck);
    committedSilentTurnRecheck = entry.silentTurnRecheck === true ? true : undefined;
    // Capture the actual committed value for ordered memory publication in
    // onCommitted; a delayed older continuation must not resurrect false.
    committedSilentTurnReceipt = entry.silentTurnReceipt === false ? false : undefined;
    for (const key of REACTION_EMOJI_KEYS) {
      if (patch[key] === undefined) continue;
      if (patch[key] === null) delete entry[key];
      else entry[key] = patch[key];
    }
    if (patch.reactionEventTrigger !== undefined) {
      if (patch.reactionEventTrigger === null) delete entry.reactionEventTrigger;
      else entry.reactionEventTrigger = patch.reactionEventTrigger;
    }
    committedReactionEventTrigger = entry.reactionEventTrigger ?? undefined;
    apply(entry, 'suppressResumeSuccessNotice', patch.suppressResumeSuccessNotice);
    apply(entry, 'hideClosedCardWorkingDir', patch.hideClosedCardWorkingDir);
    apply(entry, 'hideClosedCardResumeCommand', patch.hideClosedCardResumeCommand);
    apply(entry, 'codexAppCleanInput', patch.codexAppCleanInput);
    if (patch.codexBrowser === false) delete entry.codexBrowser;
    else if (patch.codexBrowser === true && !entry.codexBrowser) entry.codexBrowser = true;
    if (patch.codexBrowser !== undefined || patch.codexBrowserAutoApproveOrigins !== undefined) {
      savedBrowser = normalizeCodexBrowserConfig(entry.codexBrowser);
      if (patch.codexBrowserAutoApproveOrigins === true && !savedBrowser) throw new BrowserBridgeDisabledError();
      if (savedBrowser && patch.codexBrowserAutoApproveOrigins !== undefined) {
        const { autoApproveOrigins: _previous, ...browser } = savedBrowser;
        savedBrowser = patch.codexBrowserAutoApproveOrigins ? { ...browser, autoApproveOrigins: true } : browser;
        entry.codexBrowser = savedBrowser;
      }
    }
    applyDefaultTrue(entry, 'thinkingCardToolResult', patch.thinkingCardToolResult);
    applyDefaultTrue(entry, 'cotShowThinking', patch.cotShowThinking);
    applyDefaultTrue(entry, 'replyCardShowTools', patch.replyCardShowTools);
    apply(entry, 'replyCardNativeCot', patch.replyCardNativeCot);
    apply(entry, 'writableTerminalLinkInCard', patch.writableTerminalLinkInCard);
    apply(entry, 'sessionHistoryLinkInCard', patch.sessionHistoryLinkInCard);
    apply(entry, 'goalStatusCard', patch.goalStatusCard);
    apply(entry, 'followUpReply', patch.followUpReply);
    applyDefaultTrue(entry, 'foldBackgroundUpdates', patch.foldBackgroundUpdates);
    apply(entry, 'privateCard', patch.privateCard);
    apply(entry, 'adaptiveReplies', patch.adaptiveReplies);
    apply(entry, 'replyCardActions', patch.replyCardActions);
    // Next step is default-TRUE: false persists, true/absent clears the key.
    applyDefaultTrue(entry, 'replyCardNextStep', patch.replyCardNextStep);
    if (patch.replyCardRecap !== undefined) {
      // Preserve explicit ON for frozen-isolated sessions and future isolation
      // changes; deleting true can silently turn those sessions off.
      entry.replyCardRecap = patch.replyCardRecap;
    }
    if (patch.taskProgressInCard !== undefined) {
      if (typeof patch.taskProgressInCard === 'boolean') entry.taskProgressInCard = patch.taskProgressInCard;
      else delete entry.taskProgressInCard;
    }
    if (patch.taskProgressMinSteps !== undefined) {
      if (typeof patch.taskProgressMinSteps === 'number'
        && Number.isFinite(patch.taskProgressMinSteps)
        && patch.taskProgressMinSteps >= 2 && patch.taskProgressMinSteps <= 10) {
        entry.taskProgressMinSteps = Math.round(patch.taskProgressMinSteps);
      } else {
        delete entry.taskProgressMinSteps;
      }
    }
    // Tri-state bot-to-bot serial queue: explicit true/false persists as-is
    // (both are meaningful overrides of the global default-ON); null/undefined
    // clears the key so the bot follows the global config.
    if (patch.botToBotSerialInput !== undefined) {
      if (typeof patch.botToBotSerialInput === 'boolean') {
        entry.botToBotSerialInput = patch.botToBotSerialInput;
      } else {
        delete entry.botToBotSerialInput;
      }
    }
    // [legacy-thinkingCard] 显式拨开关时清旧名（懒迁移）；随 normalizeCotEnabled 一并移除（不早于 v3.33.0）。
    if (patch.cotEnabled !== undefined) delete entry.thinkingCard;
    if (entry.adaptiveReplies === true && patch.cotEnabled !== undefined) entry.cotEnabled = patch.cotEnabled;
    else applyDefaultTrue(entry, 'cotEnabled', patch.cotEnabled);
    applyDefaultTrue(entry, 'senderTag', patch.senderTag);
    apply(entry, 'senderTagHideEmail', patch.senderTagHideEmail);
    apply(entry, 'hideLocalAddresses', patch.hideLocalAddresses);
    apply(entry, 'overloadAlert', patch.overloadAlert);
    applyDefaultTrue(entry, 'botToBotSameDir', patch.botToBotSameDir);
    applyDefaultTrue(entry, 'autoInviteOwnerOnGroupAdd', patch.autoInviteOwnerOnGroupAdd);
    apply(entry, 'autoStartOnGroupJoin', patch.autoStartOnGroupJoin);
    applyStr(entry, 'autoStartOnGroupJoinPrompt', patch.autoStartOnGroupJoinPrompt);
    applyStr(entry, 'autoStartOnGroupJoinSeed', patch.autoStartOnGroupJoinSeed);
    apply(entry, 'groupJoinStatusCard', patch.groupJoinStatusCard);
    applyStr(entry, 'groupJoinStatusCardBody', patch.groupJoinStatusCardBody);
    apply(entry, 'autoStartOnNewTopic', patch.autoStartOnNewTopic);
    apply(entry, 'topicStartConfirm', patch.topicStartConfirm);
    // Capture the exact committed value for ordered memory publication in
    // onCommitted; a delayed older write must not resurrect an older value.
    committedTopicStartConfirm = entry.topicStartConfirm === true ? true : undefined;
    apply(entry, 'chatManagerEnabled', patch.chatManagerEnabled);
    apply(entry, 'chatManagerSharedTopic', patch.chatManagerSharedTopic);
    if (patch.autoStartExcludedChats !== undefined) {
      if (patch.autoStartExcludedChats.length) entry.autoStartExcludedChats = patch.autoStartExcludedChats;
      else delete entry.autoStartExcludedChats;
    }
    apply(entry, 'groupJoinCommandEnabled', patch.groupJoinCommandEnabled);
    applyStr(entry, 'groupJoinCommand', patch.groupJoinCommand?.trim());
    applyMode(entry, 'regularGroupReplyMode', patch.regularGroupReplyMode);
    applyMention(entry, 'regularGroupMentionMode', patch.regularGroupMentionMode);
    applyDocMode(entry, 'docSubscribeDefaultMode', patch.docSubscribeDefaultMode);
    applyStr(entry, 'docCommentDefaultChatId', patch.docCommentDefaultChatId);
    apply(entry, 'summaryMemory', patch.summaryMemory);
    applyStr(entry, 'summaryMemoryPath', patch.summaryMemoryPath);
    committedReactionEmojis = {
      receivedReactionEmoji: readReactionEmoji(entry.receivedReactionEmoji),
      doneReactionEmoji: readReactionEmoji(entry.doneReactionEmoji),
    };
    if (patch.cotEnabled !== undefined || patch.adaptiveReplies !== undefined || patch.replyCardMode !== undefined) {
      committedDisplay = {
        adaptiveReplies: entry.adaptiveReplies === true || undefined,
        replyCardMode: entry.replyCardMode === 'unified' ? 'unified' : undefined,
        cotEnabled: resolveCotConfig(entry),
      };
    }
    committedClosedCardPrivacy = {
      hideClosedCardWorkingDir: entry.hideClosedCardWorkingDir === true,
      hideClosedCardResumeCommand: entry.hideClosedCardResumeCommand === true,
    };
    return {
      write: true,
      result: {
        ...REPLY_FOOTER_DEFAULTS,
        ...normalizeReplyFooter(entry),
        showReplyTiming: entry.showReplyTiming === true,
        usageDisplay: normalizeUsageDisplay(entry),
        showUsageQuota: entry.showUsageQuota !== false,
        costDisplay: normalizeCostDisplay(entry),
        disableStreamingCard: entry.disableStreamingCard === true,
        ...committedMermaid,
        replyCardMode: normalizeReplyCardMode(entry.replyCardMode),
        hiddenStreamingCardButtons: normalizeHiddenStreamingCardButtons(entry.hiddenStreamingCardButtons) ?? [],
        streamingCardFoldedLayout: entry.streamingCardFoldedLayout !== false,
        claudeEffortApplyNow: entry.claudeEffortApplyNow === true,
        claudeAdvisorButton: entry.claudeAdvisorButton === true,
        streamingCardAutoTitle: entry.streamingCardAutoTitle === true,
        streamingCardSharedTopicAiTitle: entry.streamingCardSharedTopicAiTitle === true,
        pinStreamingCard: entry.pinStreamingCard === true,
        silentTurnReactions: entry.silentTurnReactions === true,
        silentTurnReceipt: entry.silentTurnReceipt !== false,
        silentTurnRecheck: entry.silentTurnRecheck === true,
        receivedReactionEmoji: readReactionEmoji(entry.receivedReactionEmoji),
        doneReactionEmoji: readReactionEmoji(entry.doneReactionEmoji),
        reactionEventTrigger: entry.reactionEventTrigger ?? null,
        suppressResumeSuccessNotice: entry.suppressResumeSuccessNotice === true,
        hideClosedCardWorkingDir: entry.hideClosedCardWorkingDir === true,
        hideClosedCardResumeCommand: entry.hideClosedCardResumeCommand === true,
        codexAppCleanInput: entry.codexAppCleanInput === true,
        codexBrowser: entry.codexBrowser === true
          || (typeof entry.codexBrowser === 'object' && entry.codexBrowser?.enabled === true),
        codexBrowserAutoApproveOrigins: entry.codexBrowser?.autoApproveOrigins === true,
        thinkingCardToolResult: entry.thinkingCardToolResult !== false,
        cotShowThinking: entry.cotShowThinking !== false,
        replyCardShowTools: entry.replyCardShowTools !== false,
        replyCardNativeCot: entry.replyCardNativeCot === true,
        writableTerminalLinkInCard: entry.writableTerminalLinkInCard === true,
        sessionHistoryLinkInCard: entry.sessionHistoryLinkInCard === true,
        goalStatusCard: entry.goalStatusCard === true,
        followUpReply: entry.followUpReply === true,
        foldBackgroundUpdates: entry.foldBackgroundUpdates !== false,
        privateCard: entry.privateCard === true,
        adaptiveReplies: entry.adaptiveReplies === true,
        replyCardActions: entry.replyCardActions === true,
        replyCardNextStep: entry.replyCardNextStep !== false,
        replyCardRecap: resolveReplyCardRecap(entry),
        replyCardRecapDefault: replyCardRecapDefaultOn(entry),
        taskProgressInCard: typeof entry.taskProgressInCard === 'boolean' ? entry.taskProgressInCard : null,
        taskProgressMinSteps: typeof entry.taskProgressMinSteps === 'number'
          && Number.isFinite(entry.taskProgressMinSteps)
          && entry.taskProgressMinSteps >= 2 && entry.taskProgressMinSteps <= 10
          ? Math.round(entry.taskProgressMinSteps)
          : null,
        botToBotSerialInput: typeof entry.botToBotSerialInput === 'boolean'
          ? entry.botToBotSerialInput
          : null,
        cotEnabled: normalizeCotEnabled(entry),
        senderTag: entry.senderTag !== false,
        senderTagHideEmail: entry.senderTagHideEmail === true,
        hideLocalAddresses: entry.hideLocalAddresses === true,
        overloadAlert: entry.overloadAlert === true,
        botToBotSameDir: entry.botToBotSameDir !== false,
        autoInviteOwnerOnGroupAdd: entry.autoInviteOwnerOnGroupAdd !== false,
        autoStartOnGroupJoin: entry.autoStartOnGroupJoin === true,
        autoStartOnGroupJoinPrompt: typeof entry.autoStartOnGroupJoinPrompt === 'string' ? entry.autoStartOnGroupJoinPrompt : '',
        autoStartOnGroupJoinSeed: typeof entry.autoStartOnGroupJoinSeed === 'string' ? entry.autoStartOnGroupJoinSeed : '',
        groupJoinStatusCard: entry.groupJoinStatusCard === true,
        groupJoinStatusCardBody: typeof entry.groupJoinStatusCardBody === 'string' ? entry.groupJoinStatusCardBody : '',
        autoStartOnNewTopic: entry.autoStartOnNewTopic === true,
        topicStartConfirm: entry.topicStartConfirm === true,
        chatManagerEnabled: entry.chatManagerEnabled === true,
        chatManagerSharedTopic: entry.chatManagerSharedTopic === true,
        autoStartExcludedChats: entry.autoStartExcludedChats ?? [],
        groupJoinCommandEnabled: entry.groupJoinCommandEnabled === true,
        groupJoinCommand: typeof entry.groupJoinCommand === 'string' ? entry.groupJoinCommand : '',
        regularGroupReplyMode: (entry.regularGroupReplyMode === 'chat' || entry.regularGroupReplyMode === 'new-topic' || entry.regularGroupReplyMode === 'shared')
          ? entry.regularGroupReplyMode
          : 'chat-topic',
        regularGroupMentionMode: (entry.regularGroupMentionMode === 'topic' || entry.regularGroupMentionMode === 'never' || entry.regularGroupMentionMode === 'ambient')
          ? entry.regularGroupMentionMode
          : 'always',
        docSubscribeDefaultMode: entry.docSubscribeDefaultMode === 'all' ? 'all' : 'mention-only',
        docCommentDefaultChatId: normalizeDocCommentDefaultChatId(entry.docCommentDefaultChatId) ?? '',
        summaryMemory: entry.summaryMemory === true,
        summaryMemoryPath: typeof entry.summaryMemoryPath === 'string' && entry.summaryMemoryPath.trim() ? entry.summaryMemoryPath.trim() : 'summary.md',
      },
    };
  }, { onCommitted: () => {
    // Publish the actual locked-file generation before releasing the file lock
    // and before the durable coordinator's post-write bookkeeping. A registry
    // reload during the await must update the current bot, not the old object.
    const currentBot = getBot(larkAppId);
    Object.assign(currentBot.config, committedMermaid, committedDisplay);
    if (!committedMermaid?.replyCardMermaid) delete currentBot.config.replyCardMermaid;
    for (const key of REACTION_EMOJI_KEYS) currentBot.config[key] = committedReactionEmojis![key] ?? undefined;
    currentBot.config.reactionEventTrigger = committedReactionEventTrigger;
    // A committed privacy choice must already govern card rendering even if
    // post-write bookkeeping fails. Publish only here, never after unlocking.
    currentBot.config.hideClosedCardWorkingDir = committedClosedCardPrivacy!.hideClosedCardWorkingDir || undefined;
    currentBot.config.hideClosedCardResumeCommand = committedClosedCardPrivacy!.hideClosedCardResumeCommand || undefined;
    currentBot.config.topicStartConfirm = committedTopicStartConfirm;
    currentBot.config.replyFooterCost = committedReplyCost;
    currentBot.config.silentTurnReceipt = committedSilentTurnReceipt;
    currentBot.config.silentTurnRecheck = committedSilentTurnRecheck;
  } }).catch(error => {
    if (error instanceof BrowserBridgeDisabledError) return { ok: false as const, reason: 'codex_browser_not_enabled' };
    throw error;
  });
  if (!r.ok) return { ok: false, reason: r.reason };

  // Sync in-memory config so live card builders / routing react without a restart.
  for (const key of REPLY_FOOTER_KEYS) {
    if (patch[key] !== undefined) bot.config[key] = patch[key] === REPLY_FOOTER_DEFAULTS[key] ? undefined : patch[key];
  }
  if (patch.replyFooterTemplate !== undefined) {
    bot.config.replyFooterTemplate = patch.replyFooterTemplate === null
      ? undefined
      : normalizeReplyFooterTemplate(patch.replyFooterTemplate);
  }
  if (patch.showReplyTiming !== undefined) bot.config.showReplyTiming = patch.showReplyTiming || undefined;
  if (patch.usageDisplay !== undefined) {
    // Store only a non-default mode; 'streaming' (default) clears the key.
    bot.config.usageDisplay = (patch.usageDisplay && patch.usageDisplay !== DEFAULT_USAGE_DISPLAY)
      ? patch.usageDisplay
      : undefined;
  }
  if (patch.showUsageQuota !== undefined) {
    // Default true: store false explicitly, clear (→ default on) when true.
    bot.config.showUsageQuota = patch.showUsageQuota === false ? false : undefined;
  }
  if (patch.costDisplay !== undefined) {
    // Store only a non-default mode; 'off' (default) clears the key.
    bot.config.costDisplay = isCardCostCurrency(patch.costDisplay)
      ? patch.costDisplay
      : undefined;
  }
  if (patch.disableStreamingCard !== undefined) {
    bot.config.disableStreamingCard = patch.disableStreamingCard || undefined;
  }
  if (patch.hiddenStreamingCardButtons !== undefined) {
    bot.config.hiddenStreamingCardButtons = normalizeHiddenStreamingCardButtons(patch.hiddenStreamingCardButtons);
  }
  if (patch.streamingCardFoldedLayout !== undefined) {
    bot.config.streamingCardFoldedLayout = patch.streamingCardFoldedLayout ? undefined : false;
  }
  if (patch.claudeEffortApplyNow !== undefined) {
    bot.config.claudeEffortApplyNow = patch.claudeEffortApplyNow || undefined;
  }
  if (patch.claudeAdvisorButton !== undefined) {
    bot.config.claudeAdvisorButton = patch.claudeAdvisorButton || undefined;
  }
  if (patch.streamingCardAutoTitle !== undefined) {
    bot.config.streamingCardAutoTitle = patch.streamingCardAutoTitle || undefined;
  }
  if (patch.streamingCardSharedTopicAiTitle !== undefined) {
    bot.config.streamingCardSharedTopicAiTitle = patch.streamingCardSharedTopicAiTitle || undefined;
  }
  if (patch.pinStreamingCard !== undefined) {
    bot.config.pinStreamingCard = patch.pinStreamingCard || undefined;
  }
  if (patch.silentTurnReactions !== undefined) {
    bot.config.silentTurnReactions = patch.silentTurnReactions || undefined;
  }
  // silentTurnRecheck is published in onCommitted in lock/commit order (same
  // cross-entry overlap as silentTurnReceipt); a post-lock assignment here could
  // resurrect a value a newer /botconfig commit already removed.
  // silentTurnReceipt is published in onCommitted in lock/commit order; writing
  // it here after unlock could let a delayed older card-prefs request overwrite
  // a newer /botconfig (or card-prefs) commit (cross-entry overlap regression).
  if (patch.suppressResumeSuccessNotice !== undefined) {
    bot.config.suppressResumeSuccessNotice = patch.suppressResumeSuccessNotice || undefined;
  }
  if (patch.codexAppCleanInput !== undefined) {
    bot.config.codexAppCleanInput = patch.codexAppCleanInput || undefined;
  }
  if (patch.codexBrowser !== undefined || patch.codexBrowserAutoApproveOrigins !== undefined) {
    bot.config.codexBrowser = savedBrowser;
  }
  if (patch.writableTerminalLinkInCard !== undefined) {
    bot.config.writableTerminalLinkInCard = patch.writableTerminalLinkInCard || undefined;
  }
  if (patch.sessionHistoryLinkInCard !== undefined) {
    bot.config.sessionHistoryLinkInCard = patch.sessionHistoryLinkInCard || undefined;
  }
  if (patch.goalStatusCard !== undefined) {
    bot.config.goalStatusCard = patch.goalStatusCard || undefined;
  }
  if (patch.followUpReply !== undefined) {
    bot.config.followUpReply = patch.followUpReply || undefined;
  }
  if (patch.foldBackgroundUpdates !== undefined) {
    // Default true: store false explicitly, clear (→ default on) when true.
    bot.config.foldBackgroundUpdates = patch.foldBackgroundUpdates === false ? false : undefined;
  }
  if (patch.privateCard !== undefined) {
    bot.config.privateCard = patch.privateCard || undefined;
  }
  if (patch.replyCardActions !== undefined) {
    bot.config.replyCardActions = patch.replyCardActions || undefined;
  }
  if (patch.replyCardNextStep !== undefined) {
    // Default true: store false explicitly, clear (→ default on) when true.
    bot.config.replyCardNextStep = patch.replyCardNextStep === false ? false : undefined;
  }
  if (patch.replyCardRecap !== undefined) {
    // Mirror the locked-file representation, including explicit true.
    bot.config.replyCardRecap = patch.replyCardRecap;
  }
  if (patch.taskProgressInCard !== undefined) {
    bot.config.taskProgressInCard = typeof patch.taskProgressInCard === 'boolean' ? patch.taskProgressInCard : undefined;
  }
  if (patch.taskProgressMinSteps !== undefined) {
    bot.config.taskProgressMinSteps = typeof patch.taskProgressMinSteps === 'number'
      && Number.isFinite(patch.taskProgressMinSteps)
      && patch.taskProgressMinSteps >= 2 && patch.taskProgressMinSteps <= 10
      ? Math.round(patch.taskProgressMinSteps)
      : undefined;
  }
  if (patch.botToBotSerialInput !== undefined) {
    // Mirror the persisted tri-state exactly: boolean override or undefined
    // (follow global). The ingress paths resolve the effective value live.
    bot.config.botToBotSerialInput = typeof patch.botToBotSerialInput === 'boolean'
      ? patch.botToBotSerialInput
      : undefined;
  }
  if (patch.thinkingCardToolResult !== undefined) {
    bot.config.thinkingCardToolResult = patch.thinkingCardToolResult === false ? false : undefined;
  }
  if (patch.cotShowThinking !== undefined) {
    bot.config.cotShowThinking = patch.cotShowThinking === false ? false : undefined;
  }
  if (patch.replyCardNativeCot !== undefined) {
    bot.config.replyCardNativeCot = patch.replyCardNativeCot || undefined;
  }
  if (patch.replyCardShowTools !== undefined) {
    // Default true: store false explicitly, clear (→ default show) when true.
    bot.config.replyCardShowTools = patch.replyCardShowTools === false ? false : undefined;
  }
  if (patch.senderTagHideEmail !== undefined) {
    bot.config.senderTagHideEmail = patch.senderTagHideEmail || undefined;
  }
  if (patch.hideLocalAddresses !== undefined) {
    bot.config.hideLocalAddresses = patch.hideLocalAddresses || undefined;
  }
  if (patch.senderTag !== undefined) {
    // Default true: store false explicitly, clear (→ default on) when true.
    bot.config.senderTag = patch.senderTag === false ? false : undefined;
  }
  if (patch.overloadAlert !== undefined) {
    bot.config.overloadAlert = patch.overloadAlert || undefined;
  }
  if (patch.botToBotSameDir !== undefined) {
    // Default true: store false explicitly, clear (→ default on) when true.
    bot.config.botToBotSameDir = patch.botToBotSameDir === false ? false : undefined;
  }
  if (patch.autoInviteOwnerOnGroupAdd !== undefined) {
    // Default true: store false explicitly, clear (→ default on) when true.
    bot.config.autoInviteOwnerOnGroupAdd = patch.autoInviteOwnerOnGroupAdd === false ? false : undefined;
  }
  if (patch.autoStartOnGroupJoin !== undefined) {
    bot.config.autoStartOnGroupJoin = patch.autoStartOnGroupJoin || undefined;
  }
  if (patch.autoStartOnGroupJoinPrompt !== undefined) {
    bot.config.autoStartOnGroupJoinPrompt = patch.autoStartOnGroupJoinPrompt.trim() ? patch.autoStartOnGroupJoinPrompt : undefined;
  }
  if (patch.autoStartOnGroupJoinSeed !== undefined) {
    bot.config.autoStartOnGroupJoinSeed = patch.autoStartOnGroupJoinSeed.trim() ? patch.autoStartOnGroupJoinSeed : undefined;
  }
  if (patch.groupJoinStatusCard !== undefined) {
    bot.config.groupJoinStatusCard = patch.groupJoinStatusCard || undefined;
  }
  if (patch.groupJoinStatusCardBody !== undefined) {
    bot.config.groupJoinStatusCardBody = patch.groupJoinStatusCardBody || undefined;
  }
  if (patch.autoStartExcludedChats !== undefined) bot.config.autoStartExcludedChats = patch.autoStartExcludedChats;
  if (patch.autoStartOnNewTopic !== undefined) {
    bot.config.autoStartOnNewTopic = patch.autoStartOnNewTopic || undefined;
  }
  // topicStartConfirm is published in onCommitted while holding the lock, in
  // commit order; assigning here after unlock could let an older delayed call
  // overwrite a newer committed value.
  if (patch.chatManagerEnabled !== undefined) {
    bot.config.chatManagerEnabled = patch.chatManagerEnabled || undefined;
  }
  if (patch.chatManagerSharedTopic !== undefined) {
    bot.config.chatManagerSharedTopic = patch.chatManagerSharedTopic || undefined;
  }
  if (patch.groupJoinCommandEnabled !== undefined) {
    bot.config.groupJoinCommandEnabled = patch.groupJoinCommandEnabled || undefined;
  }
  if (patch.groupJoinCommand !== undefined) {
    bot.config.groupJoinCommand = patch.groupJoinCommand.trim() || undefined;
  }
  if (patch.regularGroupReplyMode !== undefined) {
    const previousRegularGroupReplyMode = bot.config.regularGroupReplyMode;
    bot.config.regularGroupReplyMode = (patch.regularGroupReplyMode === 'chat' || patch.regularGroupReplyMode === 'new-topic' || patch.regularGroupReplyMode === 'shared')
      ? patch.regularGroupReplyMode
      : undefined;
    // 所有「继承」群的生效值都由 Bot 默认推导 —— 默认变了，群矩阵快照也要失效。
    if (previousRegularGroupReplyMode !== bot.config.regularGroupReplyMode) {
      dashboardEventBus.publish({ type: 'groups.reply-policy.changed', body: {} });
    }
  }
  if (patch.regularGroupMentionMode !== undefined) {
    bot.config.regularGroupMentionMode = (patch.regularGroupMentionMode === 'topic' || patch.regularGroupMentionMode === 'never' || patch.regularGroupMentionMode === 'ambient')
      ? patch.regularGroupMentionMode
      : undefined;
  }
  if (patch.docSubscribeDefaultMode !== undefined) {
    bot.config.docSubscribeDefaultMode = patch.docSubscribeDefaultMode === 'all' ? 'all' : undefined;
  }
  if (patch.docCommentDefaultChatId !== undefined) {
    bot.config.docCommentDefaultChatId = patch.docCommentDefaultChatId || undefined;
  }
  if (patch.summaryMemory !== undefined) {
    bot.config.summaryMemory = patch.summaryMemory || undefined;
  }
  if (patch.summaryMemoryPath !== undefined) {
    bot.config.summaryMemoryPath = patch.summaryMemoryPath.trim() ? patch.summaryMemoryPath.trim() : undefined;
  }
  const nextPinStreamingCard = bot.config.pinStreamingCard === true;
  if (patch.pinStreamingCard !== undefined && previousPinStreamingCard !== nextPinStreamingCard) {
    notifyPinStreamingCardChanged(larkAppId, nextPinStreamingCard);
  }
  if (patch.followUpReply !== undefined) notifyFollowUpReplyChanged(larkAppId, r.result.followUpReply);
  if (patch.foldBackgroundUpdates !== undefined) {
    notifyFoldBackgroundUpdatesChanged(larkAppId, r.result.foldBackgroundUpdates);
  }
  if (patch.streamingCardAutoTitle !== undefined) {
    notifyStreamingCardAutoTitleChanged(larkAppId, r.result.streamingCardAutoTitle);
  }
  logger.info(
    `[card-prefs:${larkAppId}] usageDisplay=${r.result.usageDisplay} ` +
    `showUsageQuota=${r.result.showUsageQuota} ` +
    `costDisplay=${r.result.costDisplay} ` +
    `disableStreamingCard=${r.result.disableStreamingCard} ` +
    `hiddenStreamingCardButtons=${r.result.hiddenStreamingCardButtons.join(',') || '-'} ` +
    `streamingCardAutoTitle=${r.result.streamingCardAutoTitle} ` +
    `streamingCardSharedTopicAiTitle=${r.result.streamingCardSharedTopicAiTitle} ` +
    `pinStreamingCard=${r.result.pinStreamingCard} ` +
    `silentTurnReactions=${r.result.silentTurnReactions} ` +
    `silentTurnReceipt=${r.result.silentTurnReceipt} ` +
    `codexAppCleanInput=${r.result.codexAppCleanInput} ` +
    `codexBrowser=${r.result.codexBrowser} ` +
    `writableTerminalLinkInCard=${r.result.writableTerminalLinkInCard} goalStatusCard=${r.result.goalStatusCard} followUpReply=${r.result.followUpReply} foldBackgroundUpdates=${r.result.foldBackgroundUpdates} privateCard=${r.result.privateCard} ` +
    `cotEnabled=${r.result.cotEnabled} ` +
    `cotShowThinking=${r.result.cotShowThinking} ` +
    `thinkingCardToolResult=${r.result.thinkingCardToolResult} ` +
    `senderTag=${r.result.senderTag} ` +
    `senderTagHideEmail=${r.result.senderTagHideEmail} ` +
    `hideLocalAddresses=${r.result.hideLocalAddresses} ` +
    `overloadAlert=${r.result.overloadAlert} ` +
    `autoStartOnGroupJoin=${r.result.autoStartOnGroupJoin} autoStartOnNewTopic=${r.result.autoStartOnNewTopic} topicStartConfirm=${r.result.topicStartConfirm} ` +
    `groupJoinCommandEnabled=${r.result.groupJoinCommandEnabled} groupJoinCommand.len=${r.result.groupJoinCommand.length} ` +
    `regularGroupReplyMode=${r.result.regularGroupReplyMode} regularGroupMentionMode=${r.result.regularGroupMentionMode} ` +
    `botToBotSameDir=${r.result.botToBotSameDir} autoInviteOwnerOnGroupAdd=${r.result.autoInviteOwnerOnGroupAdd} docSubscribeDefaultMode=${r.result.docSubscribeDefaultMode} ` +
    `botToBotSerialInput=${r.result.botToBotSerialInput ?? 'inherit'} ` +
    `summaryMemory=${r.result.summaryMemory} summaryMemoryPath=${r.result.summaryMemoryPath} ` +
    `autoStartOnGroupJoinPrompt.len=${r.result.autoStartOnGroupJoinPrompt.length} ` +
    `autoStartOnGroupJoinSeed.len=${r.result.autoStartOnGroupJoinSeed.length}`,
  );
  return { ok: true, prefs: r.result };
}
