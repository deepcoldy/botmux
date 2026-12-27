/**
 * Pure, dependency-injectable decision & bookkeeping seams extracted from
 * `src/daemon.ts` closures.
 *
 * Each helper here owns a single high-cohesion daemon invariant that was
 * previously buried inside `daemon.ts` entrypoints and could not be driven
 * directly by behavioural unit tests:
 *   1. API-only / virtual-chat reply transport suppression & VC meeting agent
 *      config resolution (`sessionReply`, `effectiveVcMeetingAgentConfig`).
 *   2. Legacy cross-principal control notice ingress interception
 *      (`handleThreadReplyAdmitted`).
 *   3. Human-authored inbound agent-attention & delivery-block clearing before
 *      early-return branches (`handleThreadReplyAdmitted`).
 *   4. Worker-independent turn-start bookkeeping (`beginNewTurn`).
 *   5. Saved Workflow command self-mention stripping (`handleV3SavedWorkflowCommandIfAny`).
 */
import {
  vcMeetingAgentConfigActive,
  type BotConfig,
  type VcMeetingAgentConfig,
} from '../bot-registry.js';
import { bindVcMeetingConsumerCatalogToBot } from '../services/vc-meeting-shared-consumer-catalog.js';
import { stripBotMentions } from '../im/lark/message-parser.js';
import {
  parseCrossPrincipalControlNotice,
  type CrossPrincipalControlNoticeKind,
} from './cross-principal-choice.js';
import { noteIdleAutoCompactTurnStarted } from './idle-auto-compact.js';
import { notePromptCacheKeepaliveTurnStarted } from './prompt-cache-keepalive.js';
import { noteReplyCardTurnStarted } from './reply-card-turn-start.js';
import { markReportReplyInput } from './report-source-reply.js';
import { clearAgentAttention } from './session-activity.js';
import { noteHumanTurnBlockResolved, noteTurnStarted } from './turn-outcome.js';
import {
  isSchedulePrivateSessionChatId,
  larkTransportEnabled,
  type DaemonSession,
} from './types.js';
import type { TrustedCaller } from '../types.js';

// ---------------------------------------------------------------------------
// 1. API-only / virtual-chat reply transport gate & VC meeting agent config
// ---------------------------------------------------------------------------

export interface SessionReplyTransportInput {
  chatId: string | null | undefined;
  apiOnly?: boolean;
}

export type SessionReplyTransportDecision =
  | {
      readonly mode: 'suppress';
      readonly transportAllowed: false;
      readonly allowPrivateReply: false;
      readonly suppressedMessageId: '';
      readonly reason: 'api_only' | 'virtual_chat';
    }
  | {
      readonly mode: 'private_only';
      readonly transportAllowed: false;
      readonly allowPrivateReply: true;
      readonly suppressedMessageId: '';
      readonly reason: 'schedule_private';
    }
  | {
      readonly mode: 'feishu';
      readonly transportAllowed: true;
      readonly allowPrivateReply: true;
      readonly suppressedMessageId: undefined;
      readonly reason: 'feishu';
    };

/**
 * True when a session has no Feishu delivery channel at all — either the owning
 * bot is `apiOnly` (core-only / headless) or the session lives on a synthetic
 * HTTP / headless virtual chat (not a `schedule-private` chat that still allows
 * explicit private-reply delivery on a Feishu-connected bot).
 */
export function isApiOnlySessionTransport(
  session: SessionReplyTransportInput,
): boolean {
  if (session.apiOnly === true) return true;
  return !larkTransportEnabled(session) && !isSchedulePrivateSessionChatId(session.chatId);
}

/**
 * Central fail-closed transport decision for `sessionReply`.
 *
 * Returns `suppressedMessageId: ''` (never the synthetic anchor id) whenever
 * public Feishu delivery is disallowed, so callers storing the returned id as
 * `streamCardId` see "nothing posted" instead of firing later PATCH requests
 * against a synthetic anchor.
 */
export function resolveSessionReplyTransport(
  session: SessionReplyTransportInput,
): SessionReplyTransportDecision {
  if (isApiOnlySessionTransport(session)) {
    return {
      mode: 'suppress',
      transportAllowed: false,
      allowPrivateReply: false,
      suppressedMessageId: '',
      reason: session.apiOnly === true ? 'api_only' : 'virtual_chat',
    };
  }
  if (!larkTransportEnabled(session)) {
    return {
      mode: 'private_only',
      transportAllowed: false,
      allowPrivateReply: true,
      suppressedMessageId: '',
      reason: 'schedule_private',
    };
  }
  return {
    mode: 'feishu',
    transportAllowed: true,
    allowPrivateReply: true,
    suppressedMessageId: undefined,
    reason: 'feishu',
  };
}

export interface ResolveEffectiveVcMeetingAgentConfigDeps {
  getBotConfig: (larkAppId: string) => Pick<BotConfig, 'apiOnly' | 'vcMeetingAgent'> | undefined;
  isActive?: typeof vcMeetingAgentConfigActive;
  bindConsumerCatalog?: typeof bindVcMeetingConsumerCatalogToBot;
}

/**
 * Default a bot's `larkCliProfile` to its own `larkAppId` on the read path
 * when none was explicitly persisted. Pure: does not mutate `cfg`.
 */
export function withDefaultVcMeetingJoinProfile(
  larkAppId: string,
  cfg: VcMeetingAgentConfig,
): VcMeetingAgentConfig {
  if (cfg.larkCliProfile?.trim()) return cfg;
  const appId = larkAppId.trim();
  if (!appId) return cfg;
  return { ...cfg, larkCliProfile: appId };
}

/**
 * Resolve a bot's effective VC meeting agent configuration:
 *   1. Delegate fail-closed activation & `apiOnly` gating to
 *      {@link vcMeetingAgentConfigActive}.
 *   2. Re-bind shared consumer presets to `larkAppId` via
 *      {@link bindVcMeetingConsumerCatalogToBot}.
 *   3. Fill the default join profile via {@link withDefaultVcMeetingJoinProfile}.
 */
export function resolveEffectiveVcMeetingAgentConfig(
  larkAppId: string,
  deps: ResolveEffectiveVcMeetingAgentConfigDeps,
): VcMeetingAgentConfig | undefined {
  const activeCheck = deps.isActive ?? vcMeetingAgentConfigActive;
  const cfg = activeCheck(deps.getBotConfig(larkAppId));
  if (!cfg) return cfg;
  const bindCatalog = deps.bindConsumerCatalog ?? bindVcMeetingConsumerCatalogToBot;
  return withDefaultVcMeetingJoinProfile(larkAppId, bindCatalog(larkAppId, cfg));
}

// ---------------------------------------------------------------------------
// 2. Legacy cross-principal control notice ingress gate
// ---------------------------------------------------------------------------

export interface CrossPrincipalControlNoticeDecisionInput {
  senderType: TrustedCaller['senderType'] | undefined;
  content: string;
}

export type CrossPrincipalControlNoticeDecision =
  | {
      readonly action: 'consume';
      readonly notice: {
        readonly kind: CrossPrincipalControlNoticeKind;
        readonly recordId: string;
      };
    }
  | {
      readonly action: 'continue';
      readonly notice: undefined;
    };

/**
 * Decide whether an inbound thread reply is a legacy bot-authored XPI control
 * notice that must be consumed before session auto-create or staging.
 *
 * Only `senderType === 'bot'` may be consumed: human-authored or unknown-sender
 * messages quoting the marker text continue through normal ingress.
 */
export function decideCrossPrincipalControlNoticeAction(
  input: CrossPrincipalControlNoticeDecisionInput,
): CrossPrincipalControlNoticeDecision {
  if (input.senderType !== 'bot') {
    return { action: 'continue', notice: undefined };
  }
  const notice = parseCrossPrincipalControlNotice(input.content);
  if (!notice) {
    return { action: 'continue', notice: undefined };
  }
  return { action: 'consume', notice };
}

// ---------------------------------------------------------------------------
// 3. Human-authored inbound agent-attention clearing gate & helper
// ---------------------------------------------------------------------------

export interface HumanInboundAttentionGateInput {
  isForeignBot: boolean;
  isBotSenderType: boolean;
  crossChatThreadFollowUp?: unknown;
}

/**
 * True when an inbound thread message is authored directly by a human in the
 * session's own chat (not a bot, not a cross-ref foreign bot, and not a
 * followed cross-chat relay), so it acknowledges any live raised-hand state.
 */
export function shouldClearAgentAttentionOnInbound(
  input: HumanInboundAttentionGateInput,
): boolean {
  return !input.isForeignBot && !input.isBotSenderType && !input.crossChatThreadFollowUp;
}

export interface HumanInboundAttentionInput extends HumanInboundAttentionGateInput {
  messageId: string;
  createTime?: string | number | null;
  completionProposalContinuation?: boolean;
  cascadeBodyReentry?: boolean;
  effortTaskReentry?: boolean;
}

export interface ClearAgentAttentionOnInboundDeps {
  getSession: () => DaemonSession | undefined;
  updateSession: (session: DaemonSession['session']) => void;
  now?: () => number;
  markReportReplyInput?: typeof markReportReplyInput;
  noteHumanTurnBlockResolved?: typeof noteHumanTurnBlockResolved;
  clearAgentAttention?: typeof clearAgentAttention;
}

export interface ClearAgentAttentionOnInboundResult {
  readonly eligible: boolean;
  readonly sessionFound: boolean;
  readonly reportReplyUpdated: boolean;
  readonly turnBlockResolved: boolean;
  readonly attentionCleared: boolean;
}

/**
 * Clear raised-hand agent attention (and resolve live human-turn blockers /
 * report-reply input stamps) when a human replies in an active session.
 *
 * Invoked before OAuth callback, slash command, Saved Workflow, topic header,
 * and ask-custom early returns so none of those paths leave stale needs-you
 * signals behind.
 */
export function clearAgentAttentionIfHumanInbound(
  input: HumanInboundAttentionInput,
  deps: ClearAgentAttentionOnInboundDeps,
): ClearAgentAttentionOnInboundResult {
  if (!shouldClearAgentAttentionOnInbound(input)) {
    return {
      eligible: false,
      sessionFound: false,
      reportReplyUpdated: false,
      turnBlockResolved: false,
      attentionCleared: false,
    };
  }
  const ds = deps.getSession();
  if (!ds) {
    return {
      eligible: true,
      sessionFound: false,
      reportReplyUpdated: false,
      turnBlockResolved: false,
      attentionCleared: false,
    };
  }

  const markReport = deps.markReportReplyInput ?? markReportReplyInput;
  let reportReplyUpdated = false;
  if (ds.session.reportReplyInputId !== undefined && markReport(ds.session, input.messageId)) {
    deps.updateSession(ds.session);
    reportReplyUpdated = true;
  }

  let turnBlockResolved = false;
  if (!input.completionProposalContinuation && !input.cascadeBodyReentry && !input.effortTaskReentry) {
    const parsedAt = Number(input.createTime);
    const resolvedAt = Number.isFinite(parsedAt) && parsedAt > 0 ? parsedAt : (deps.now ?? Date.now)();
    // Capture the agent-raised turnId BEFORE clearAgentAttention wipes ds.agentAttention.
    const preferredTurnId = ds.agentAttention?.source === 'agent' ? ds.agentAttention.turnId : undefined;
    const resolveBlock = deps.noteHumanTurnBlockResolved ?? noteHumanTurnBlockResolved;
    turnBlockResolved = resolveBlock(ds, input.messageId, resolvedAt, preferredTurnId);
  }

  const clearAttention = deps.clearAgentAttention ?? clearAgentAttention;
  const attentionCleared = clearAttention(ds);

  return {
    eligible: true,
    sessionFound: true,
    reportReplyUpdated,
    turnBlockResolved,
    attentionCleared,
  };
}

// ---------------------------------------------------------------------------
// 4. `beginNewTurn` worker-independent turn-start bookkeeping
// ---------------------------------------------------------------------------

export interface NewTurnBookkeepingOptions {
  unattended?: boolean;
  preserveIdleCompactRetry?: boolean;
}

export interface NewTurnBookkeepingDeps {
  persistSession: (session: DaemonSession['session']) => void;
  now?: () => number;
  noteTurnStarted?: typeof noteTurnStarted;
  noteReplyCardTurnStarted?: typeof noteReplyCardTurnStarted;
  notePromptCacheKeepaliveTurnStarted?: typeof notePromptCacheKeepaliveTurnStarted;
  noteIdleAutoCompactTurnStarted?: typeof noteIdleAutoCompactTurnStarted;
}

export interface NewTurnBookkeepingResult {
  readonly startedAt: number;
  readonly idleAutoCompactPersisted: boolean;
}

/**
 * Run the daemon-closure-independent turn-start bookkeeping steps for
 * `beginNewTurn` in strict order:
 *   1. Record turn start timestamp (`noteTurnStarted`).
 *   2. Hand reply-card ownership to the new turn (`noteReplyCardTurnStarted`).
 *   3. Update prompt-cache keep-alive state (`notePromptCacheKeepaliveTurnStarted`).
 *   4. Update idle auto-compact state (`noteIdleAutoCompactTurnStarted`) and
 *      persist the session immediately when retry invalidation or in-flight
 *      cancellation changed persisted state.
 */
export function recordNewTurnBookkeeping(
  ds: DaemonSession,
  turnId: string,
  opts: NewTurnBookkeepingOptions | undefined,
  deps: NewTurnBookkeepingDeps,
): NewTurnBookkeepingResult {
  const effectiveOpts = opts ?? {};
  const at = (deps.now ?? Date.now)();
  (deps.noteTurnStarted ?? noteTurnStarted)(ds, turnId, at);
  (deps.noteReplyCardTurnStarted ?? noteReplyCardTurnStarted)(ds, turnId);
  (deps.notePromptCacheKeepaliveTurnStarted ?? notePromptCacheKeepaliveTurnStarted)(ds, effectiveOpts, at);
  const idleAutoCompactPersisted = (deps.noteIdleAutoCompactTurnStarted ?? noteIdleAutoCompactTurnStarted)(
    ds,
    turnId,
    at,
    { preserveRetry: effectiveOpts.preserveIdleCompactRetry },
  );
  if (idleAutoCompactPersisted) {
    deps.persistSession(ds.session);
  }
  return { startedAt: at, idleAutoCompactPersisted };
}

// ---------------------------------------------------------------------------
// 5. V3 Saved Workflow command mention normalization
// ---------------------------------------------------------------------------

export type SavedWorkflowCommandMentions = Parameters<typeof stripBotMentions>[1];

export interface NormalizeSavedWorkflowCommandInput {
  content: string;
  mentions?: SavedWorkflowCommandMentions;
  botOpenId?: string;
  larkAppId?: string;
}

/**
 * Strip mentions addressing this bot anywhere in a Saved Workflow command
 * before parsing (`/workflow save|run|show|list|cancel`).
 *
 * Centralizing this normalization removes drift between the new-topic and
 * thread-reply ingress call sites, ensuring a trailing `@bot` never leaks into
 * saved workflow display names, run references, or `key=value` parameters.
 */
export function normalizeSavedWorkflowCommandInput(
  input: NormalizeSavedWorkflowCommandInput,
): string {
  return stripBotMentions(input.content, input.mentions, {
    botOpenId: input.botOpenId,
    larkAppId: input.larkAppId,
  });
}
