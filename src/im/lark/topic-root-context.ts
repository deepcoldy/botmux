/**
 * Inbound topic-context & bare-@mention hint helpers (pure, synchronous,
 * zero first-turn fetch).
 *
 * Why a pure hint with ZERO first-turn fetch: the earlier count-probe variant
 * was neither lightweight nor accurate (`listThreadMessages` GETs the root,
 * pulls up to 50 full bodies, and falls back to whole-chat paging when
 * `thread_id` cannot be resolved). Since the inbound event already proves
 * whether a message is a real topic reply, emitting a concise hint lets the
 * CLI pull `botmux history` / `botmux quoted` on demand while treating prior
 * messages strictly as quoted reference context (not new instructions).
 *
 * Respects `/context-sharing`'s `QuoteHintLookupPolicy` (`normal` / `on-demand`
 * / `strict`):
 * - `normal`: full topic-context & bare-`@mention` guidance.
 * - `on-demand`: defers history/quoted retrieval instructions to the group's
 *   `<shared_group_context>` block (`--view index` / `--no-download`); bare
 *   `@mentions` only reference context already surfaced under that policy.
 * - `strict`: never instructs running `botmux history` or `botmux quoted`;
 *   bare `@mentions` fall back to asking how to help.
 */
import { t, type Locale } from '../../i18n/index.js';
import type { LarkMention } from '../../types.js';
import { extractPostAtParticipants, messageMentionsBot, stripBotMentions } from './message-parser.js';
import type { QuoteHintLookupPolicy } from './quote-hint.js';
import { larkTopicReply } from './thread-placement.js';

/** Safety valve for consecutive-mention dedup when a send-mode CLI stays
 *  `idle` across a turn without ever publishing a `working` edge or terminal id. */
export const TOPIC_CONTEXT_HINT_STALE_IDLE_MS = 15_000;

export interface TopicReplyPositionInput {
  messageId: string;
  rootId?: string;
  parentId?: string;
  threadId?: string;
  recoveredThreadRootId?: string;
}

export interface SelfMentionTargetInput {
  rawMessage?: { mentions?: any[]; content?: string; body?: { content?: string } } | null;
  msgType?: string;
  rawPostContent?: string;
  mentions?: readonly LarkMention[];
  self: { botOpenId?: string; larkAppId?: string };
}

export interface BareSelfMentionInput {
  msgType?: string;
  content: string;
  rawPostContent?: string;
  mentions?: readonly LarkMention[];
  self: { botOpenId?: string; larkAppId?: string };
  resourceCount: number;
  hasForwardSeed?: boolean;
  hasPromptRewrite?: boolean;
}

export interface TopicContextHintDedupSession {
  topicContextHintPending?: { turnId: string; at: number };
  currentTurnId?: string;
  completedIdleTurnId?: string;
  silentIdleTurnId?: string;
  failedIdleTurnId?: string;
  pendingRepo?: boolean;
  initialStartPending?: boolean;
  worker?: { killed?: boolean } | null;
  lastScreenStatus?: string;
  idleSinceAt?: number;
}

export type InboundTopicContextKind =
  | 'none'
  | 'first_turn_topic'
  | 'first_turn_topic_bare_mention'
  | 'folded_topic_root'
  | 'folded_topic_root_bare_mention'
  | 'subsequent_topic_mention'
  | 'subsequent_topic_bare_mention'
  | 'on_demand_topic_bare_mention'
  | 'quoted_bare_mention'
  | 'bare_mention';

export interface InboundTopicContextInput extends TopicReplyPositionInput {
  scope: 'thread' | 'chat';
  chatType?: 'group' | 'p2p';
  /** True when an active session already exists for this anchor (`handleThreadReplyAdmitted` with live `ds`). */
  hasActiveSession: boolean;
  /** True when the active session already has prior CLI history (not still staging its opening turn). */
  sessionHasPriorHistory?: boolean;
  /** True when a topic-context hint is still pending settlement from an immediately preceding turn. */
  topicHintAlreadyIssued?: boolean;
  /** True when the session is verified 1-human / 1-bot solo. */
  soloSession?: boolean;
  /** True when this inbound message explicitly @mentioned this bot. Only consulted for active sessions. */
  explicitlyMentionedThisBot?: boolean;
  /** True when this message is a bare @mention of this bot with no extra text or attachments. */
  bareSelfMention: boolean;
  /** True when `buildQuoteHint` already produced a quote hint for this turn. */
  hasQuoteHint: boolean;
  /** Effective `/context-sharing` lookup policy for this chat (`normal` / `on-demand` / `strict`). */
  lookupPolicy: QuoteHintLookupPolicy;
  /** True when this turn carries coalesced forwarded messages (already carries its own context). */
  hasForwardSeed?: boolean;
  /** True when prompt injection is disabled or this is a cross-chat followed / synthetic reentry turn. */
  suppressed?: boolean;
  locale?: Locale;
}

export interface InboundTopicContextResult {
  /** Topic-level context hint (placed before any quote hint). Ends with `\n` when non-empty. */
  topicHint: string;
  /** Bare-`@mention` guidance (placed after any quote hint so "above" matches prompt order). Ends with `\n` when non-empty. */
  bareMentionHint: string;
  /** Combined `topicHint + bareMentionHint` convenience view. */
  text: string;
  /** True when this turn emitted a topic-history hint (arms consecutive-trigger dedup). */
  emittedTopicHint: boolean;
  /** True when a subsequent group-topic `@mention` hint was suppressed by consecutive-trigger dedup. */
  dedupedTopicHint: boolean;
  /** Categorized decision for diagnostics and tests. */
  kind: InboundTopicContextKind;
}

const EMPTY_RESULT: InboundTopicContextResult = {
  topicHint: '',
  bareMentionHint: '',
  text: '',
  emittedTopicHint: false,
  dedupedTopicHint: false,
  kind: 'none',
};

/** Render the localized first-turn topic hint (zero network I/O). */
export function buildTopicThreadContext(locale?: Locale): string {
  return `${t('prompt.topic_context', undefined, locale)}\n`;
}

/**
 * Resolve the topic's root message ID when the inbound event is an authoritative
 * reply inside an existing Lark topic (never a main-timeline quote without
 * `thread_id`, and never a self-referencing root).
 */
export function resolveExistingTopicRootId(input: TopicReplyPositionInput): string | undefined {
  const reply = larkTopicReply({
    root_id: input.rootId,
    parent_id: input.parentId,
    thread_id: input.threadId,
  });
  if (reply?.rootMessageId && reply.rootMessageId !== input.messageId) {
    return reply.rootMessageId;
  }
  if (
    typeof input.threadId === 'string' && input.threadId.length > 0
    && typeof input.recoveredThreadRootId === 'string' && input.recoveredThreadRootId.length > 0
    && input.recoveredThreadRootId !== input.messageId
  ) {
    return input.recoveredThreadRootId;
  }
  return undefined;
}

/**
 * Authoritative check for whether an inbound message is a reply inside an
 * existing Lark topic:
 * - Normal topic reply (`root_id` + `thread_id`, `root_id !== message_id`)
 * - Withdrawn-root topic reply (`thread_id` + `parent_id`, `parent_id !== message_id`)
 * - Rootless "also send to chat" reply recovered via `recoveredThreadRootId`
 *
 * Main-timeline quote replies (`root_id` without `thread_id`) and native topic
 * opening seeds (`thread_id` without `root_id` / `parent_id` / recovery) return false.
 */
export function isExistingTopicReply(input: TopicReplyPositionInput): boolean {
  if (resolveExistingTopicRootId(input)) return true;
  const reply = larkTopicReply({
    root_id: input.rootId,
    parent_id: input.parentId,
    thread_id: input.threadId,
  });
  return Boolean(reply && !reply.rootMessageId && reply.parentMessageId && reply.parentMessageId !== input.messageId);
}

/**
 * Check whether an inbound Lark message explicitly @mentions this bot across
 * raw event `mentions`, parsed `LarkMention`s, and rich-text `post` inline
 * `at` nodes (matching either `open_id` or `app_id`; `@all` returns false).
 */
export function isMessageMentioningSelf(input: SelfMentionTargetInput): boolean {
  const { botOpenId, larkAppId } = input.self;
  if (!botOpenId && !larkAppId) return false;
  if (input.rawMessage && messageMentionsBot(input.rawMessage, larkAppId, botOpenId)) {
    return true;
  }
  const postAt = input.msgType === 'post' && input.rawPostContent
    ? extractPostAtParticipants({ content: input.rawPostContent })
    : [];
  const allMentions = [...(input.mentions ?? []), ...postAt];
  return messageMentionsBot({ mentions: allMentions, content: input.rawPostContent }, larkAppId, botOpenId);
}

/**
 * Structured `mentions[]` plus inline `post` `at` participants. Some rich-text
 * post events omit `mentions` while keeping the at node in `rawPostContent`;
 * every self-mention identity check and address strip must use the same union
 * so detection and removal can never disagree.
 */
export function resolveEffectiveMessageMentions(input: {
  msgType?: string;
  rawPostContent?: string;
  mentions?: readonly LarkMention[];
}): LarkMention[] {
  const postAt = input.msgType === 'post' && input.rawPostContent
    ? extractPostAtParticipants({ content: input.rawPostContent })
    : [];
  return [...(input.mentions ?? []), ...postAt];
}

/**
 * Detect a bare `@mention` addressing only this bot with no extra prose,
 * attachments, forward seed, or control/template rewrite.
 */
export function isBareSelfMention(input: BareSelfMentionInput): boolean {
  if (input.resourceCount > 0 || input.hasForwardSeed || input.hasPromptRewrite) return false;
  if (input.msgType !== 'text' && input.msgType !== 'post') return false;
  const allMentions = resolveEffectiveMessageMentions(input);
  if (!messageMentionsBot({ mentions: allMentions, content: input.rawPostContent }, input.self.larkAppId, input.self.botOpenId)) {
    return false;
  }
  return stripBotMentions(input.content, allMentions, input.self).trim() === '';
}

/**
 * Remove this bot's own addressing `@name` from the model-facing body of a turn
 * that was classified as a bare self-mention AND for which the bare-mention
 * guidance hint was actually delivered.
 *
 * Gating on the delivered hint is deliberate: suppressed lanes (zero prompt
 * injection, cross-chat follow-up, command/continuation reentries) deliver no
 * hint and must keep their literal body — never send an empty prompt or change
 * the zero-injection contract. The strip itself is identity-based
 * (`open_id`/`app_id` from structured mentions, incl. post `at` nodes) via
 * {@link stripBotMentions}; other members'/bots' @mentions survive, and the
 * bot display name is never used for a global string replacement.
 *
 * For a genuinely bare message the returned body is `''`; the quote/topic/
 * bare-mention hints remain in the surrounding prompt.
 */
export function resolveBareSelfMentionPromptBody(input: {
  content: string;
  bareSelfMention: boolean;
  bareMentionHint: string;
  msgType?: string;
  rawPostContent?: string;
  mentions?: readonly LarkMention[];
  self: { botOpenId?: string; larkAppId?: string };
}): string {
  if (!input.bareSelfMention || !input.bareMentionHint) return input.content;
  const allMentions = resolveEffectiveMessageMentions(input);
  return stripBotMentions(input.content, allMentions, input.self);
}

/**
 * Whether a previously emitted topic-context hint is still in-flight (so a
 * rapid consecutive `@mention` burst does not repeat the same hint).
 */
export function isTopicContextHintStillPending(
  ds: TopicContextHintDedupSession | undefined,
  now: number = Date.now(),
): boolean {
  const pending = ds?.topicContextHintPending;
  if (!ds || !pending) return false;
  const settledIds = [ds.completedIdleTurnId, ds.silentIdleTurnId, ds.failedIdleTurnId];
  if (settledIds.includes(pending.turnId)) return false;
  if (ds.currentTurnId && ds.currentTurnId !== pending.turnId && settledIds.includes(ds.currentTurnId)) {
    return false;
  }
  if (ds.pendingRepo || ds.initialStartPending) return true;
  if (!ds.worker || ds.worker.killed) return false;
  if (ds.lastScreenStatus === 'idle') {
    if (ds.idleSinceAt !== undefined && ds.idleSinceAt >= pending.at) return false;
    if (now - pending.at >= TOPIC_CONTEXT_HINT_STALE_IDLE_MS) return false;
  }
  return true;
}

export function recordTopicContextHintPending(
  ds: Pick<TopicContextHintDedupSession, 'topicContextHintPending'>,
  turnId: string,
  now: number = Date.now(),
): void {
  ds.topicContextHintPending = { turnId, at: now };
}

export function advanceTopicContextHintPendingTurn(
  ds: Pick<TopicContextHintDedupSession, 'topicContextHintPending'>,
  turnId: string,
): void {
  if (!ds.topicContextHintPending) return;
  ds.topicContextHintPending = { turnId, at: ds.topicContextHintPending.at };
}

function resultOf(
  kind: InboundTopicContextKind,
  topicHint: string,
  bareMentionHint: string,
  emittedTopicHint: boolean,
  dedupedTopicHint: boolean = false,
): InboundTopicContextResult {
  return {
    topicHint,
    bareMentionHint,
    text: topicHint + bareMentionHint,
    emittedTopicHint,
    dedupedTopicHint,
    kind,
  };
}

/**
 * Build the inbound topic-context and bare-`@mention` prompt hints for both
 * `handleNewTopicAdmitted` and `handleThreadReplyAdmitted`.
 */
export function buildInboundTopicContext(input: InboundTopicContextInput): InboundTopicContextResult {
  if (input.suppressed) return EMPTY_RESULT;

  const existingTopicReply = !input.hasForwardSeed && isExistingTopicReply(input);
  const resolvedRootId = existingTopicReply ? resolveExistingTopicRootId(input) : undefined;
  const locale = input.locale;

  // Strict `/context-sharing` policy forbids every raw history/quoted lookup:
  // never emit history or quoted hints; only bare `@mention` gets a generic prompt.
  if (input.lookupPolicy === 'strict') {
    if (!input.bareSelfMention) return EMPTY_RESULT;
    return resultOf('bare_mention', '', `${t('prompt.bare_mention_empty', undefined, locale)}\n`, false);
  }

  // On-demand `/context-sharing` already surfaces `<shared_group_context>` with
  // `--view index` and `--no-download` boundaries (and `buildQuoteHint(..., true)`).
  // Never emit unrestricted `botmux history` / attachment-download hints here.
  if (input.lookupPolicy === 'on-demand') {
    if (!input.bareSelfMention) return EMPTY_RESULT;
    if (input.hasQuoteHint) {
      return resultOf('quoted_bare_mention', '', `${t('prompt.bare_mention_quoted', undefined, locale)}\n`, false);
    }
    if (existingTopicReply && input.scope === 'thread') {
      return resultOf('on_demand_topic_bare_mention', '', `${t('prompt.bare_mention_topic', undefined, locale)}\n`, false);
    }
    return resultOf('bare_mention', '', `${t('prompt.bare_mention_empty', undefined, locale)}\n`, false);
  }

  // `lookupPolicy === 'normal'` (`/context-sharing` disabled or non-group DM).

  // 1. Fresh session opening inside an existing topic (new-topic entry OR
  //    thread-reply auto-create such as bot-to-bot @mention or fresh-after-close).
  if (!input.hasActiveSession && existingTopicReply) {
    if (input.scope === 'thread') {
      const topicHint = buildTopicThreadContext(locale);
      const bareHint = input.bareSelfMention
        ? (input.hasQuoteHint
          ? `${t('prompt.bare_mention_quoted', undefined, locale)}\n`
          : `${t('prompt.bare_mention_topic', undefined, locale)}\n`)
        : '';
      return resultOf(
        input.bareSelfMention ? 'first_turn_topic_bare_mention' : 'first_turn_topic',
        topicHint,
        bareHint,
        true,
      );
    }

    if (resolvedRootId && resolvedRootId !== input.parentId) {
      const topicHint = `${t('prompt.topic_folded_root', { id: resolvedRootId }, locale)}\n`;
      const bareHint = input.bareSelfMention
        ? `${t('prompt.bare_mention_quoted', undefined, locale)}\n`
        : '';
      return resultOf(
        input.bareSelfMention ? 'folded_topic_root_bare_mention' : 'folded_topic_root',
        topicHint,
        bareHint,
        true,
      );
    }
    if (input.bareSelfMention) {
      const bareHint = input.hasQuoteHint
        ? `${t('prompt.bare_mention_quoted', undefined, locale)}\n`
        : `${t('prompt.bare_mention_empty', undefined, locale)}\n`;
      return resultOf(
        input.hasQuoteHint ? 'quoted_bare_mention' : 'bare_mention',
        '',
        bareHint,
        false,
      );
    }
    return EMPTY_RESULT;
  }

  // 2. Active thread-scope session inside an existing topic.
  if (input.hasActiveSession && existingTopicReply && input.scope === 'thread') {
    // The "others may have posted unmentioned messages since your last reply"
    // claim is only true in a verified multi-human group topic with prior CLI
    // history. DM topics, verified 1-human/1-bot solo groups, and the opening
    // window before any history must not receive that multi-person wording.
    const multiPersonFollowup = input.chatType === 'group'
      && !input.soloSession
      && input.sessionHasPriorHistory === true;

    if (input.bareSelfMention) {
      // A quote of a specific non-root reply already has its own `botmux quoted`
      // pointer; prefer the quoted guidance, matching every other scope/policy.
      if (input.hasQuoteHint) {
        return resultOf(
          'quoted_bare_mention',
          '',
          `${t('prompt.bare_mention_quoted', undefined, locale)}\n`,
          false,
        );
      }
      if (multiPersonFollowup) {
        return resultOf(
          'subsequent_topic_bare_mention',
          '',
          `${t('prompt.bare_mention_topic_followup', undefined, locale)}\n`,
          true,
        );
      }
      // This generic topic guidance carries NO history pointer, so it must not
      // arm the consecutive-trigger witness: doing so would suppress the first
      // real follow-up history hint once the session gains history.
      return resultOf(
        'subsequent_topic_bare_mention',
        '',
        `${t('prompt.bare_mention_topic', undefined, locale)}\n`,
        false,
      );
    }

    // Subsequent explicit @mention with text in a multi-member group topic:
    // remind the CLI that unmentioned messages from people or other bots may
    // have been posted since its last reply, deduplicated across rapid bursts.
    if (input.explicitlyMentionedThisBot && multiPersonFollowup) {
      if (input.topicHintAlreadyIssued) {
        return resultOf('none', '', '', false, true);
      }
      return resultOf(
        'subsequent_topic_mention',
        `${t('prompt.topic_context_followup', undefined, locale)}\n`,
        '',
        true,
      );
    }

    return EMPTY_RESULT;
  }

  // 3. Active chat-scope session receiving a folded native topic reply.
  if (input.hasActiveSession && existingTopicReply && input.scope === 'chat') {
    if (!input.bareSelfMention) return EMPTY_RESULT;
    if (resolvedRootId && resolvedRootId !== input.parentId) {
      return resultOf(
        'folded_topic_root_bare_mention',
        `${t('prompt.topic_folded_root', { id: resolvedRootId }, locale)}\n`,
        `${t('prompt.bare_mention_quoted', undefined, locale)}\n`,
        true,
      );
    }
    if (input.hasQuoteHint) {
      return resultOf('quoted_bare_mention', '', `${t('prompt.bare_mention_quoted', undefined, locale)}\n`, false);
    }
    return resultOf('bare_mention', '', `${t('prompt.bare_mention_empty', undefined, locale)}\n`, false);
  }

  // 4. Non-topic messages (main-timeline quotes, top-level mentions, topic seeds).
  if (input.bareSelfMention) {
    if (input.hasQuoteHint) {
      return resultOf('quoted_bare_mention', '', `${t('prompt.bare_mention_quoted', undefined, locale)}\n`, false);
    }
    return resultOf('bare_mention', '', `${t('prompt.bare_mention_empty', undefined, locale)}\n`, false);
  }

  return EMPTY_RESULT;
}
