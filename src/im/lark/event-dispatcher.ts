import { extractInternalTaskProtocolText, isUnsupportedInternalTaskWire, type InternalTaskIngressHandler, type InternalTaskProviderInput } from '../../services/internal-task-protocol.js';
import { readInternalTaskCard } from './internal-task-card.js';
import { recordDurableAdmissionReceipt } from '../../services/durable-primary-turn-admission.js';
import { agentCommand } from './mention-entry-agent.js';
import { ProtectedResultReadError, redactProtectedLarkEvent } from './protected-event.js';
import { OwnerGroupFollowStore } from '../../services/owner-group-follow-store.js';
import { canInviterTalkToMeeting } from '../../services/vc-meeting-inviter-access.js';
/**
 * Lark event dispatcher — handles WSClient setup, bot identity probing,
 * and message routing (group access checks, @mention detection).
 * Extracted from daemon.ts for modularity.
 */
import * as Lark from '@larksuiteoapi/node-sdk';
import { normalizeCardActionData } from './card-action-data.js';
import { logCardActionDiagnostics } from './card-action-diagnostics.js';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { startLarkConnection, type LarkConnection } from './transport/connection.js';
import { getLarkConnectionHealth } from './transport/connection-health.js';
import {
  INGRESS_GAP_FAILURE_NARROW_THRESHOLD, INGRESS_GAP_FLUSH_MS, INGRESS_GAP_NARROW_WINDOW_MS, INGRESS_GAP_THRESHOLD_MS, LARK_LAST_REPUSH_MS, IngressGapRecoveryTimeoutError, capIngressGapWindow, classifyIngressGapMessages, isIngressGapWindowOverflowError, narrowIngressGapWindowOnFailure, planIngressGapWindow, primaryIngressRecoveryWatchdogStage, quarantineIngressGapCheckpoint,
  readIngressGapCheckpoint, restartOutageFrom, writeIngressGapCheckpoint, type IngressGapCheckpoint, type IngressGapDecision, type IngressGapRecoveryActiveStage, type IngressGapScanAudit, type IngressGapSubstituteQuestion,
  type IngressGapVerdict, type IngressGapWindow,
} from './ingress-gap-recovery.js';
import {
  hostedIngressCardAckBudgetMs,
  hostedIngressTurnSourceRef,
  markHostedIngressDuplicate,
  runOutsideHostedIngress,
  startHostedLarkConnection,
} from './transport/hosted-connection.js';
import { createHostedFileCredentialProvider } from './hosted/hosted-credential.js';
import type { LarkClientAssertionConfig } from './client-assertion.js';
import { getBot, getAllBots, getBotBrand, getBotOpenId, findOncallChat, getOwnerOpenId, getConfiguredOwnerOpenId, getDashboardAdminOpenIds, loadBotConfigs, loadBotConfigsCached, registerLarkDomainConnection, vcMeetingAgentConfigActive, botAcceptsSlashFromBots, type BotConfig, type BotState, type SubstituteModeConfig } from '../../bot-registry.js';
import { botHasConfiguredAllowlist } from '../../core/bot-allowlist.js';
import { resolveGroupChatPolicy } from '../../core/group-chat-policy.js';
import {
  BOT_ROUND_GUARD_DB_FILENAME,
  BOT_ROUND_MAX_HELD_MESSAGES,
  BOT_ROUND_MAX_HELD_PAYLOAD_BYTES,
  getBotRoundGuardStore,
  invalidateBotRoundGuardStore,
  isBotRoundHeldMessageStaleIfTracked,
  isVerifiedBotRoundPeerKey,
  normalizeBotRoundReplayOutcome,
  recheckBotRoundAdmittedTurnBeforeDispatchIfTracked,
  releaseBotRoundAdmittedTurnIfTracked,
  resetBotRoundTopicOnHumanMessageIfTracked,
  type BotRoundReplayOutcome,
  type BotRoundTurnLiveness,
  type PairHumanResetRecord,
} from '../../services/bot-round-guard.js';
import {
  buildBotRoundConfirmCard,
  buildBotRoundPauseNoticeText,
  buildBotRoundRejectedNoticeText,
  type BotRoundStandaloneRejectReason,
} from './bot-round-confirm-card.js';
import {
  registerBotRoundStandaloneRuntime,
  scheduleBotRoundOnlineRecovery,
  stopBotRoundOnlineRecovery,
  unregisterBotRoundOnlineRecoveryTarget,
} from './bot-round-retry-scheduler.js';
import { registerRecoveryTalkAdmission } from '../../core/recovery-talk-admission.js';
import { isBotEntryDisabled } from '../../core/bot-entry-disabled.js';
import { isSuperAgentDmConversationMode } from '../../core/superagent/model.js';
import { config, isVcMeetingAgentGloballyEnabled, vcMeetingAgentGlobalListenerBotAppId } from '../../config.js';
import { getChatInfo, findCurrentChatUserMembers, findChatUserMember, getChatMode, getChatModeStrict, getCachedChatMode, getChatName, getUserProfile, getMessageDetail, listChatMessagesUntil, resolveSiblingBotBySenderOpenId, resolveMessageSenderUnionId, resolveUnionIdFromOpenId, resolveUnionIdFromOpenIdStrict, replyMessage, sendUserMessage, sendUserMessageReceipt, forwardMessageReceipt, isHumanOpenId, prepareClickedCard, updateInteractiveCardByToken, updateMessage, type ChatModeEventAttempt, type ChatModeResolution } from './client.js';
import { getLarkGatePriorAttemptErrors } from './api-gate.js';
import { rememberVisibleThreadMessage } from './visible-thread-fallback.js';
import {
  LATE_INBOUND_PRE_ACK_LOOKUP_TIMEOUT_MS,
  checkLateInboundMessageRecalled,
  classifyMessageGoneError,
  isLateInboundMessageAge,
  isMessagePayloadMarkedDeleted,
  type LateInboundRecallCheckResult,
} from './late-recalled-message.js';
import { threadPositionCache } from './thread-position-cache.js';
import { buildMarkdownCard } from './md-card.js';
import { TURN_REPLY_CARD_MAX_BYTES, turnReplyCardRequestBytes } from './turn-reply-card-size.js';
import * as larkClient from './client.js';
import type { SubtopicMentionlessHandoff } from '../../services/subtopic-mentionless-handoff.js';
import { listChats, type ChatBrief } from '../../services/groups-store.js';
import { classifyLarkError, extractLarkErrorShape } from './error-classify.js';
import { isAbortCancellationError } from './message-list-recovery.js';
import { LarkCallTimeoutError } from './lark-get.js';
import { LARK_CODE_MESSAGE_BEING_SENT, LARK_CODE_MESSAGE_INTERNAL_ERROR, larkCodeFromMessage } from './lark-errors.js';
import { ListenerCircuitBreaker } from '../../services/listener-circuit-breaker.js';
import { messageListenerTaskAnchor } from '../../core/message-listener-silence.js';
import { logger } from '../../utils/logger.js';
import type { FetchedBotProfile } from '../../services/bot-profile-refresh.js';
import { upsertBotInfoEntries } from '../../services/bots-info-store.js';
import { BoundedMap } from '../../utils/bounded-map.js';
import { serializeByAnchor } from '../../utils/anchor-serializer.js';
import { expandHomePath } from '../../utils/working-dir.js';
import { parseSlashCommandInvocation, resolvePassthroughCommands } from '../../core/command-handler.js';
import { listPendingAsksByAnchor } from '../../core/ask-broker.js';
import { classifySlash } from '../../core/command-router.js';
import { closeBusyAlreadyConfirmed } from '../../core/session-close-busy.js';
import { commandSpec, isBuiltinMentionlessInvocation, isBuiltinSlashCommandName, DAEMON_COMMANDS } from '../../core/command-schema.js';
import { pluginCommandGateway } from '../../core/plugins/commands/runtime.js';
import { isTopicHeader, parseTopicHeader } from '../../core/topic-header.js';
import { commandTriggerArgs, matchCommandTrigger, type CommandTriggerMatch } from '../../services/command-trigger.js';
import { shouldAutoStartOnNewTopic } from '../../core/auto-start.js';
import { observeSecretaryV2OwnerMessage, tryHandleSecretaryV2Command } from '../../secretary-v2/command.js';
import { extractPostListenerText, postWithoutOpeningMentions, isBroadcastMentionEntry, resolvePostBody, stripBotMentions, stripLeadingMentions, mentionOpenId, mentionAppId, extractMentionIdentities, extractResources, messageMentionsBot, isFooterOnlyBotCardMention, resolveNonsupportMessage, hasResolvedCardText, daemonCommandLanePreview, extractMessageTextForRouting, unwrapParagraphWrappedTextContent, normalizeInboundTextEvent, type MentionIdentity } from './message-parser.js';
import { reportMentionDrop, type MentionDropReason } from './mention-drop-telemetry.js';
import { matchesSubstituteKeywords } from '../../services/substitute-keywords.js';
import { classifySubstituteIntent } from '../../core/plugins/substitute-intent/gateway.js';
import { commitStagedCardRebind, rollbackStagedCardRebind, stagedCardRebindTakesOver } from '../../core/plugins/card-action-provenance.js';
import { recordSubstituteRoute, type SubstituteRouteReason } from '../../services/substitute-route-audit.js';
import { emitHookEvent, runGroupJoinCommand } from '../../services/hook-runner.js';
import { isTraeLoginCallbackEvent } from '../../services/trae-login-message.js';
import { commandPrecedesMentions, isCommandTargetOnly } from './mention-targets.js';
import { recordObservedBots, listObservedBots } from '../../services/observed-bots-store.js';
import { isTeamBot, recordTeamBot } from '../../services/team-bots-store.js';
import { isPlatformTeamBotTrustedBy, isPlatformHallChat, isPlatformTeamMember, isTeamGroupChatFor, isLegacyTeamGroupChat } from '../../services/platform-team-store.js';
import { getBotUnionId, recordBotUnionIdSafely, recordBotUnionIdFromMentions } from '../../services/bot-union-ids-store.js';
import { readBotAdminUnions } from '../../services/bot-admin-unions-store.js';
import { trustsFederatedSameOwnerBot } from '../../services/federated-bot-trust.js';
import { isStewardSilentJoin } from '../../services/steward-auto-join.js';
import { docWatchRoute, getDocSubscription, putDocSubscription, listAllDocSubscriptions, recordDocWatchActivity, setDocTitle, settleDocAutoSubscription, settleDocCommentWsDelivery, type DocSubscription, type DocWatchOutcome } from '../../services/doc-subs-store.js';
import { wasPendingReviewNotified, markPendingReviewNotified } from '../../services/under-review-notify-store.js';
import { clearRequiredScopeNotice, recordRequiredScopeNoticeDelivered, requiredScopeNoticeKey, wasRequiredScopeNoticeDelivered } from '../../services/required-scope-notice-store.js';
import { beginVcScopeObservation, notifyVcMissingScopesOnce } from '../../services/vc-scope-notify-store.js';
import { getDocComment, isBotAuthoredReply, hasBotSentinel, commentTriggerAllowed, docCommentMentionsSelf, fetchDocTitle, BOT_REPLY_SENTINEL, addCommentReactionChecked } from './doc-comment.js';
import {
  requiredScopesForBotConfig,
  DOC_FEATURE_SCOPES,
  DOC_WATCH_SCOPES,
  DOC_COMMENT_EVENT,
  VC_MEETING_BOT_EVENTS,
  VC_MEETING_FEATURE_SCOPES,
  VC_MEETING_REALTIME_VOICE_SCOPES,
  buildEventSubDeepLink,
  buildScopeDeepLink,
  type RequiredScope,
} from '../../setup/verify-permissions.js';
import { buildApprovalConsoleUrl, type ApprovalDeferredScopeBuckets, type DeferredApprovalScope } from '../../setup/approval-scope-resolver.js';
import { approvalAutomationOptionsForBot, mergeApprovalDeferredScopeBuckets, persistNewApprovalDeferredScopes } from '../../services/approval-deferred-scopes-store.js';
import { automateOpenPlatformSetup, withOpenPlatformAppLock, MESSAGE_UPDATED_EVENT, MESSAGE_RECALLED_EVENT, CHAT_DISBANDED_EVENT, BOT_MENU_EVENT, MESSAGE_REACTION_CREATED_EVENT, ensureAppEventSubscriptions, probeVcMeetingEventSubscription, readDefaultScopeManifest, filterScopeManifest, inspectUnderReviewConfigHints } from '../../setup/open-platform-automation.js';
import { botMenuEventDedupeKey, parseBotMenuEvent, type BotMenuClickEvent } from './bot-menu.js';
import { matchesReactionEventEmoji, parseReactionCreatedEvent, reactionEventDedupeKey, type ReactionCreatedEvent } from './reaction-event.js';
import { tryRegisterApp } from '../../setup/register-app.js';
import { describeMissingScopes, diffScopeBuckets, readRegistrationScopes, registrationScopeBuckets, scopeBucketCount } from '../../setup/registration-manifest.js';
import { type Brand, normalizeBrand } from './lark-runtime-hosts.js';
import {
  createLarkRequestExecutor,
  larkRequestIdentityFromBot,
} from './hosted/request-executor.js';
import { isGrantTargetOnly, tryHandleGrantCommand } from './grant-command.js';
import { applyDelegatedGrants } from './delegated-grant.js';
import { tryHandleInviteCommand } from './invite-command.js';
import { autoInviteOwnerOnGroupJoin } from '../../services/groups-store.js';
import { tryHandleReplyModeCommand } from './reply-mode-command.js';
import { tryHandleChatTabsCommand } from './chat-tabs-command.js';
import { tryHandleMentionModeCommand } from './mention-mode-command.js';
import { assistantGroupIsMultiUser, assistantSoloGroupOwnerCheck, tryHandleAssistantCommand, tryHandleAssistantMultiUserGroup } from './assistant-command.js';
import { assistantMultiUserGroupsOff, assistantSoloGroupAdmission } from '../../core/assistant-spawn.js';
import { isChatManager } from '../../services/chat-manager.js';
import { resolveSubstituteAppMentions, substituteMentionIdentities } from './substitute-app-mentions.js';
import { tryHandleSubstituteCommand } from './substitute-command.js';
import { personalSubstituteInboundRoute, usesAllInternalGroups } from '../../core/personal-substitute-inbound-source.js';
import { nativeReadPositionMs } from '../../services/personal-substitute-native-p2p-store.js';
import { boundOwner, personalSubstituteUniqueOwnerTarget } from '../../core/personal-substitute-config.js';
import {
  evaluatePersonalSubstituteGate,
  isPersonalSubstituteNativeOwnerSender,
  isPersonalSubstituteOwnerSender,
  isSignedPersonalSubstituteMessage,
  matchOwnerBang,
  matchOwnerGroupQuestion,
  isUnprefixedMentionlessCandidate,
  matchPersonalSubstitutePrefix,
  personalSubstituteTrustAdmission,
  resolveEffectiveSubstituteMode,
  type EffectiveSubstituteMode,
} from '../../core/personal-substitute-runtime.js';
import {
  personalSubstituteSessionLaneForTurn,
  personalSubstituteSessionRoutingAnchor,
} from '../../core/personal-substitute-session-lane.js';
import {
  botReadOnlySessionRoutingAnchor,
} from '../../core/bot-read-only-admission.js';
import { ownsVisibleAnchor, resolveRoutingBotReadOnly, substituteRoutingReadOnly } from '../../core/bot-read-only-routing.js';
import { nativeRoutingText, parseNativeInboundMentions } from '../../core/personal-substitute-native-mentions.js';
import {
  addressesSomebodyElse,
  stripLeadingMentionNames,
  personalSubstituteMessageDedup,
  type PersonalSubstituteMessageDedupClaim,
} from '../../core/personal-substitute-inbound.js';
import {
  isPersonalSubstituteOwnerMessage,
  isPersonalSubstituteOwnerOutboundEcho,
  personalCardEchoStatus,
} from '../../services/personal-substitute-state-store.js';
import { isRecordedOwnerSendProvenance } from '../../services/owner-send-provenance-store.js';
import { buildGrantCard } from './card-builder.js';
import { normalizeGrantTargetName, type GrantTarget, type GrantTargetIdentity } from './grant-target.js';
import { replyP2pDeniedOnce } from '../../services/p2p-denied-reply-throttle.js';
import { beginGrantRequestPreparation, finishGrantRequestPreparation, openPendingMultiIfCurrent, isThrottled, throttleReason, checkNonce, clearPending, markPendingDelivered, tryReserveOwnerDmSlot, releaseOwnerDmSlot, claimThrottleNotice, holdPendingMessage } from './grant-pending.js';
import { resolveGrantApprover, resolveGrantRequestRoute, type GrantRequestRoute } from './grant-owner.js';
import { localeForBot, t } from '../../i18n/index.js';
import {
  chatQuotaKey,
  getGrantExpiresAt,
  globalQuotaKey,
  removeExpiredGrant,
} from '../../services/grant-store.js';
import { claimTopicLeaseMessage, isTopicLeaseActive, readTopicLeaseMessageClaim, readTopicLeaseRootActivity } from '../../services/topic-lease-store.js';
import { ForwardFollowupBuffer, type ForwardFollowupSeed } from './forward-followup-buffer.js';
import { listForwardFollowups, putForwardFollowup, removeForwardFollowup } from './forward-followup-store.js';
import {
  claimMessageOnce, claimTimes, firstClaimAtAfter, hasClaimedMessage, hasRecalledMessage, hasListenerPreflightRejection, hasPendingListenerPreflight,
  legacyEvidenceMayBeIncomplete,
  markListenerPreflightPending, markListenerPreflightRejected, recordRecalledMessage, releaseMessageClaim, _resetCacheForTest as _resetSeenMessagesForTest,
} from '../../services/seen-message-store.js';
import { messageAckRegistry } from '../../core/steward/message-ack.js';
import {
  acquireReverifySlot,
  contentHasMentionPlaceholder,
  mentionPlaceholdersSettled,
  mentionReverifyEnabled,
  parseReverifyDelaysMs,
  releaseReverifySlot,
} from './mention-reverify.js';
import { ingestGroupContextEvent, ingestGroupContextRecall, isGroupContextEnabled } from '../../services/group-context-ingest.js';
import { lookupGroupContextChatId, getGroupContextMessage, type GroupContextChatIdLookup } from '../../services/group-context-store.js';
import { hasTriggeredMessage, markMessageTriggered, _resetCacheForTest as _resetTriggeredMessagesForTest } from '../../services/triggered-message-store.js';
import { ensureDefaultOncallBound } from '../../services/oncall-store.js';
import { ensureSignedChatDefault } from '../../services/signed-chat-defaults.js';
import { getSessionGroup } from '../../services/session-groups-store.js';
import { resolveRegularGroupMode, resolveGroupMentionMode, isSoloGroupMentionBypassEnabled, type GroupMentionMode } from '../../services/chat-reply-mode-store.js';
import { buildSummaryCommandPrompt, type SummaryChatKind, type SummaryCommandMatch, type SummaryCommandRuntimeContext } from './summary-command.js';
import { DEFAULT_SUMMARY_PROMPT, summaryRangeFromBotConfig } from '../../services/summary-range-store.js';
import { isSubstituteEnabledForChat } from '../../services/substitute-chat-toggle-store.js';
import { hasOncallGroupChat, oncallPrivateIntakeEnabled } from '../../services/oncall-group-policy.js';
import { OncallPrivateIntakeStore, privateIntakeDeliveryId, type OncallPrivateIntake } from '../../services/oncall-private-intake.js';
import { OncallGroupStore } from '../../services/oncall-group-store.js';
import { evaluatePrivateOncallAccess } from '../../services/oncall-private-access.js';
import { classifyStreamingCardPostError } from '../../core/streaming-card-post-slot.js';
import { isP2pForceTopicRoot, recordP2pForceTopicRoot } from '../../services/p2p-force-topic-store.js';
import { classifyListenerMessage } from '../../services/message-listener-preflight.js';
import { extractListenerMessageText, findMessageListenerForChat, listenerMessageRawContent, listenerPreflightRevision, evaluateMessageListener, evaluateMessageListenerWithDocumentTitles, refreshListenerCardTextFromResolved, resolveListenerSenderIdentity, buildListenerBotAppIdToOpenId, collectListenerBotAppIds, type MessageListenerMatch } from '../../services/message-listener.js';
import { runPrecheck, runPrecheckRelease, type MessageListenerPrecheckConfig, type PrecheckInputPayload, type PrecheckReleasePayload, type PrecheckReleaseReason } from '../../services/precheck-runner.js';
import {
  parseVcMeetingPushEvent,
  VC_BOT_MEETING_ACTIVITY_EVENT,
  VC_BOT_MEETING_ENDED_EVENT,
  VC_BOT_MEETING_INVITED_EVENT,
  VC_PARTICIPANT_MEETING_JOINED_EVENT,
  type VcMeetingPushEventType,
} from '../../vc-agent/push-source.js';
import type { VcMeetingPushContext, VcMeetingPushEventKind } from '../../vc-agent/types.js';
import type { AcceptedCommandInput, Session, VcMeetingImTurnOrigin } from '../../types.js';
import { sessionKey } from '../../core/types.js';
import { DEFAULT_GRANT_DURATION_MS, DEFAULT_GRANT_QUOTA } from '../../services/grant-policy.js';
import { readPeerCrossRef, writePeerCrossRef } from '../../services/peer-cross-ref-store.js';
import { readBotsInfoJson } from '../../services/bots-info-cache.js';
import { botsInfoObjectEntries, isBotsInfoNameEntry, type BotsInfoObjectEntry } from '../../services/bots-info-shape.js';
import { resolveCardActionAckTimeoutMs } from '../../core/card-action-ack.js';
import { DROPPED_REACTION_EMOJI_TYPE } from '../../core/pending-response.js';
import type { DurableInboxEvent, DurableInboxStore } from '../../services/durable-coordination.js';
import {
  enqueueDurableLarkMessage,
  type DurableLarkMessageEventType,
  type DurableLarkMessageClaim,
} from '../../services/durable-inbox-shadow.js';
import type {
  DurableLarkCanonicalHandlerContext,
  DurableLarkCanonicalHandlerResult,
  DurableLarkPostAdmissionOutput,
} from '../../services/durable-lark-canonical-dispatch.js';
import {
  durableInteractiveSessionControlPartition,
  durableLarkSessionControlEventId,
} from '../../services/durable-lark-session-control.js';
import { isInputCaptureTerminalRejection } from '../../core/plugins/input-capture/runtime.js';
import { shouldPersistTriggeredMessage } from '../../services/durable-primary-turn-admission.js';
import { coordinationModeIsPrimary } from '../../services/durable-coordination-runtime.js';
import { LARK_CODE_APP_SCOPE_MISSING, larkChatUnavailableCode } from './lark-errors.js';
import { larkThreadReply, larkTopicReply, type LarkTopicReply } from './thread-placement.js';
import { isNativeTopicId } from '../../core/native-topic-id.js';
import {
  effectivePersonalSubstituteSceneTriggerPrefixes,
  personalSubstituteNativeP2pActive,
  personalSubstituteNativeP2pOwner,
  requiresPersonalSubstitutePrefix,
} from '../../core/personal-substitute-config.js';
import {
  frequencyLimitBackoffMs,
  isLarkFrequencyLimited,
  PrimaryRecoveryPacer,
} from './primary-recovery-pacer.js';
import {
  BOT_LOOP_WINDOW_MS,
  BotLoopBreaker,
  botLoopKey,
  botLoopTopicKey,
} from '../../services/bot-loop-breaker.js';
import { resolveBotLoopBreaker } from '../../core/bot-loop-breaker-config.js';
import { readGlobalConfig } from '../../global-config.js';
import { peekCardSnapshotWriteRevision } from '../../dashboard/session-history-card-cache.js';
import { observeSessionHistoryLive } from '../../dashboard/session-history-live-bridge.js';

function vcMeetingEventPayloadForLog(data: any): string {
  try {
    return JSON.stringify(data?.event ?? data);
  } catch (err) {
    return `[unserializable:${err instanceof Error ? err.message : String(err)}]`;
  }
}

// ─── Bot identity ─────────────────────────────────────────────────────────

/** Set the bot's open_id. Callers should also call writeBotInfoFile() to persist. */
export function setBotOpenId(larkAppId: string, id: string): void {
  getBot(larkAppId).botOpenId = id;
}

/** Persist bot registry info to disk for agent-facing CLI subcommands to read.
 *  Merges current process's bot(s) into the existing file so that
 *  multiple daemon processes (one per bot) don't overwrite each other. */
export function writeBotInfoFile(dataDir: string): void {
  upsertBotInfoEntries(dataDir, getAllBots().map(b => ({
    larkAppId: b.config.larkAppId,
    botOpenId: b.botOpenId ?? null,
    botName: b.botName ?? null,
    botAvatarUrl: b.botAvatarUrl ?? null,
    cliId: b.config.cliId,
  })));
}

/**
 * Probe the bot's own open_id at startup via the Lark bot info API.
 */
/** Per-app in-flight open_id probe, so a startup burst of events shares one probe. */
const inflightOpenIdProbes = new Map<string, Promise<void>>();

/**
 * Ensure the bot's own open_id is resolved before @-detection. `probeBotOpenId`
 * is fired fire-and-forget at daemon startup, so events can arrive while
 * `botOpenId` is still undefined — `isBotMentioned` then can't recognize an @ as
 * ours and silently drops it. The WSClient still ACKs that dropped event, so
 * Lark never redelivers it (the @ is lost until manually re-sent). Awaiting the
 * deduped probe here closes that window: concurrent events share one probe, and
 * each is held only until the open_id lands, then processed normally.
 */
export function ensureBotOpenId(larkAppId: string): Promise<void> {
  if (getBot(larkAppId).botOpenId) return Promise.resolve();
  let inflight = inflightOpenIdProbes.get(larkAppId);
  if (!inflight) {
    inflight = probeBotOpenId(larkAppId).finally(() => inflightOpenIdProbes.delete(larkAppId));
    inflightOpenIdProbes.set(larkAppId, inflight);
  }
  return inflight;
}

export async function probeBotOpenId(larkAppId: string): Promise<void> {
  const bot = getBot(larkAppId);
  if (bot.botOpenId) return; // already known

  const info = await fetchBotProfileFromLark(larkAppId);
  bot.botOpenId = info.openId;
  if (info.name) bot.botName = info.name;
  if (info.avatarUrl) bot.botAvatarUrl = info.avatarUrl;
  logger.info(`Bot open_id: ${bot.botOpenId}`);
}

const BOT_PROFILE_FETCH_TIMEOUT_MS = 20_000;

/**
 * One read-only `/bot/v3/info` call through the bot's selected executor. The
 * authoritative Feishu name / avatar / open_id shape is unchanged in both modes.
 * Throws on any failure; callers that refresh a cached name keep the old value
 * on throw (see services/bot-profile-refresh.ts).
 */
export async function fetchBotProfileFromLark(larkAppId: string): Promise<FetchedBotProfile> {
  const bot = getBot(larkAppId);
  const executor = createLarkRequestExecutor(larkRequestIdentityFromBot(bot.config));

  // Bounded: a stalled connection must fail (old name kept, next period
  // retries) instead of wedging the refresher / the open_id gate forever.
  let prepared;
  try {
    prepared = await executor.prepare({ timeoutMs: BOT_PROFILE_FETCH_TIMEOUT_MS });
  } catch (error) {
    if (bot.config.clientAssertion) {
      logger.debug(`[${larkAppId}] tenant_access_token via clientAssertion failed: ${error instanceof Error ? error.message : String(error)}`);
      throw new Error('Failed to get tenant_access_token');
    }
    throw error;
  }
  if (!prepared.ok) throw new Error('Failed to get tenant_access_token');

  const botData = await executor.requestJson<any>({
    path: '/open-apis/bot/v3/info/',
    timeoutMs: BOT_PROFILE_FETCH_TIMEOUT_MS,
  });
  if (botData.code !== 0) {
    throw new Error(`Failed to get bot info: ${botData.msg}`);
  }

  const openId = botData.bot?.open_id;
  if (typeof openId !== 'string' || !openId) throw new Error('No open_id in bot info response');
  const appName = botData.bot?.app_name;
  const avatarUrl = botData.bot?.avatar_url;
  return {
    openId,
    ...(typeof appName === 'string' && appName.trim() ? { name: appName } : {}),
    ...(typeof avatarUrl === 'string' && avatarUrl ? { avatarUrl } : {}),
  };
}

/**
 * Rename hint: an inbound @ of this bot whose mention name differs from the
 * cached Feishu name. Only a *trigger* for an authoritative re-fetch — the
 * mention name itself is never written anywhere.
 */
let selfMentionNameObserver: ((larkAppId: string, mentionName: string) => void) | null = null;

export function setSelfMentionNameObserver(fn: ((larkAppId: string, mentionName: string) => void) | null): void {
  selfMentionNameObserver = fn;
}

/** Exported for tests: report a self-mention whose name differs from the cached bot name. */
export function noteSelfMentionNames(larkAppId: string, mentions: readonly any[], botOpenId: string, cachedName: string | undefined): void {
  if (!selfMentionNameObserver) return;
  for (const m of mentions) {
    if (mentionOpenId(m) !== botOpenId) continue;
    const name = typeof m?.name === 'string' ? m.name.trim() : '';
    if (name && name !== cachedName) {
      try { selfMentionNameObserver(larkAppId, name); } catch { /* display-only hint */ }
    }
    return;
  }
}

// ─── Required-scope check ───────────────────────────────────────────────────
//
// Bot-to-bot @mention 投递依赖 "获取群组中其他机器人和用户@当前机器人的消息"
// 权限（scope: im:message.group_at_msg.include_bot:readonly）。该权限关闭
// 后飞书不会把跨 bot 的事件推到 WSClient，botmux 的 handleThreadReply 收
// 不到，看上去就是"另一个 bot @ 我没反应"——而 botmux 已经把本地 signal-file
// 转发删了，不再有兜底。启动时主动校验一下，缺了就向 allowedUsers[0] 私信
// 提示。
//
// 校验通过飞书 "Get application info" API（应用身份）：
//   GET /open-apis/application/v6/applications/{app_id}?lang=zh_cn
// 返回的 data.app.scopes 是个 {scope, description, ...} 数组，遍历找
// scope 字段是否包含目标 key。
//
// 鸡生蛋约束：调这个 API 自身需要 admin:app.info:readonly 或
// application:application:self_manage 中任一权限。后者免审批，是
// 推荐路径——拿不到 app info 时（飞书返回 99991672）我们就主动私信
// admin 提示开通 self_manage，下次重启就能自检。

const REQUIRED_BOT_AT_SCOPE = 'im:message.group_at_msg.include_bot:readonly';
const SELF_MANAGE_SCOPE = 'application:application:self_manage';

function getAdminOpenId(bot: BotState): string | undefined {
  return bot.resolvedAllowedUsers.find(u => u.startsWith('ou_'));
}

/**
 * Scope-repair DM routing only. A static setup-time owner is never an authorization
 * result; it is only a last-resort recipient when contact resolution yielded nobody.
 */
function getScopeRepairAdminOpenId(larkAppId: string, bot: BotState): string | undefined {
  const resolved = getAdminOpenId(bot);
  if (resolved) return resolved;
  return getScopeRepairStaticFallbackOpenId(larkAppId, bot);
}

/** Static recipient only while no resolved admin exists; never an authorization input. */
function getScopeRepairStaticFallbackOpenId(larkAppId: string, bot: BotState): string | undefined {
  if (getAdminOpenId(bot)) return undefined;
  const configured = getConfiguredOwnerOpenId(larkAppId);
  return configured?.startsWith('ou_') ? configured : undefined;
}

/** Preserve explicit-owner priority for the confirmation flow, then use the same DM-only fallback. */
function getScopeRepairOwnerOpenId(larkAppId: string): string | undefined {
  const resolved = getOwnerOpenId(larkAppId);
  if (resolved) return resolved;
  const configured = getConfiguredOwnerOpenId(larkAppId);
  return configured?.startsWith('ou_') ? configured : undefined;
}

/**
 * 给管理员发一条提醒。**返回是否真的发出去了。**
 *
 * 为什么要返回值：多数调用点是 best-effort、不关心成败（所以这里吞掉异常而不是抛，
 * 避免一次 DM 失败中断整条自检流程）。但「按待审版本节流」那处必须知道成败 ——
 * 先记「已通知」再发的话，一次网络失败就把那个版本永久节流掉，人再也收不到提醒，
 * 且是零信号的静默丢失。所以由这里如实回报，让**只有关心的那一处**去判断。
 */
async function dmAdmin(
  larkAppId: string, adminOpenId: string, content: string, contextTag: string, beforeWrite?: () => void,
): Promise<boolean> {
  try {
    if (beforeWrite) await sendUserMessage(larkAppId, adminOpenId, content, 'text', undefined, undefined, { beforeWrite });
    else await sendUserMessage(larkAppId, adminOpenId, content, 'text');
    logger.info(`[${larkAppId}] notified admin ${adminOpenId.substring(0, 12)} about ${contextTag}`);
    return true;
  } catch (error) {
    const { larkCode, httpStatus } = extractLarkErrorShape(error);
    const code = (error as { code?: unknown } | undefined)?.code;
    const reason = [
      larkCode !== undefined && `Lark code=${larkCode}`,
      httpStatus !== undefined && `HTTP ${httpStatus}`,
      typeof code === 'string' && /^E[A-Z0-9_]{1,19}$/.test(code) && code,
      error instanceof Error && error.message === 'scope_repair_owner_changed' && error.message,
    ].filter(Boolean).join(', ');
    logger.warn(`[${larkAppId}] failed to DM admin about ${contextTag}: ${reason || 'message delivery failed'}`);
    return false;
  }
}

// 有有效网页登录态时的静默补齐（与 master 一致，用户无需操作）。没有可用登录态、或网页补齐
// 失败时，再由下面的 tryAutoFixScopes 私信 owner 一条飞书确认链接。
/**
 * Try to auto-fix missing scopes using the same Open Platform web-session
 * automation that powers `botmux setup`. If ~/.botmux/feishu-session.json holds
 * a valid cached session, this adds all botmux-required scopes and publishes
 * a new app version — no user interaction needed.
 *
 * Returns `true` if scopes were successfully applied (caller should stop),
 * `false` to fall through to the manual DM warning.
 *
 * `opts.disableQrLogin` — when the only thing missing is a non-critical scope,
 *   we still try to grab it (the automation imports the full manifest), but must
 *   NOT pop a second QR code if the cached session is gone. Passing this makes a
 *   missing/expired session fail cleanly (reason `invalid_session`) instead of
 *   prompting a login.
 * `opts.silent` — suppress the admin success DM (used for the opt-in / optional
 *   path so a bot that never asked for the feature isn't pinged; the log line is
 *   enough). Failures are always silent here regardless.
 */
/**
 * `kind`：
 *   • `'fixed'` = 已处理完，调用方停止
 *   • `'deferred'` = 版本已处理，但至少一项权限因需人工审批被暂缓、仍未开通；
 *     已给出独立提示，调用方停止，不得再经自动确认链接把同一权限加回去。
 *   • `'under_review'` = 应用正在飞书审核中、配置被写锁。调用方**不该**再让管理员去点
 *     权限链接（审核期间连 scope/update 都被拒，点了也写不进去），也不该说「等审批通过
 *     就好」——触发审批通常意味着有配置不合规，那一版不会自己通过，得人工修配置。
 *   • `'external_http'` = 应用由外部 HTTP 托管接收事件/回调；已停止后台切换与发版，
 *     调用方不得再落入可能改变接收方式的交互式自动配置。
 *   • `'failed'` = 落回人工深链 DM
 *
 * `inReviewVersionId`：仅 `under_review` 时可能有值 —— 当前那个待审版本的 id，用作
 * 「同一个待审版本别重复打扰管理员」的节流 key。**读不到时为 undefined，此时刻意不
 * 节流**（那意味着模型与飞书实际状态不一致，每次都值得说；万一是我们判据有 bug，
 * 节流会掐掉唯一的信号）。
 */
type AutoFixOutcome = { kind: 'fixed' | 'deferred' | 'under_review' | 'external_http' | 'failed'; inReviewVersionId?: string };

/** Partial-manifest automation may only union discoveries; full configure owns clearing. */
async function persistDiscoveredApprovalDeferrals(
  larkAppId: string,
  bot: BotState,
  deferred: readonly DeferredApprovalScope[] | undefined,
  isCurrent: () => boolean = () => true,
): Promise<string | undefined> {
  if (!deferred?.length) return undefined;
  const persisted = await persistNewApprovalDeferredScopes(larkAppId, deferred, {
    isCurrent,
    onCommitted: buckets => {
      bot.config.approvalDeferredScopes = mergeApprovalDeferredScopeBuckets(
        bot.config.approvalDeferredScopes,
        buckets,
      );
    },
  });
  if (persisted.ok || persisted.reason === 'stale_generation') return undefined;
  const warning = `未能把本次 ${deferred.length} 项审批暂缓权限写入 bots.json（${persisted.reason}）；下次启动仍会重试，且这些权限当前未开通`;
  logger.warn(`[${larkAppId}] ${warning}`);
  return warning;
}

async function tryWebAutoFixScopes(
  larkAppId: string,
  bot: BotState,
  brand: Brand,
  missingCritical: { name: string; desc: string }[],
  missingOptional: { name: string; desc: string }[],
  opts?: {
    disableQrLogin?: boolean;
    silent?: boolean;
    grantedScopeNames?: { tenant: string[]; user: string[] };
    isCurrent?: () => boolean;
    signal?: AbortSignal;
  },
): Promise<AutoFixOutcome> {
  if (brand !== 'feishu') return { kind: 'failed' };
  const isCurrent = () => !opts?.signal?.aborted && (opts?.isCurrent?.() ?? true);
  const assertCurrent = () => {
    if (!isCurrent()) throw new Error('scope_repair_owner_changed');
  };
  if (!isCurrent()) return { kind: 'failed' };

  try {
    const totalMissing = missingCritical.length + missingOptional.length;
    logger.info(`[${larkAppId}] attempting auto-fix for ${totalMissing} missing scopes via Open Platform...`);
    // 只申请「实际缺失」的那几项：把默认清单裁成缺失集合再传进去，避免
    // 「用缺失项当触发器、却拿完整 manifest（300+ 项）当申请集合」——那会让补一个
    // im:feed_group_v1:read 连带申请日历/文档/表格等一大批 botmux 不校验的权限。
    // 分桶归属仍以默认 manifest 为准（见 filterScopeManifest）。
    const wantedScopeNames = [...missingCritical, ...missingOptional].map(s => s.name);
    const scopeManifest = filterScopeManifest(readDefaultScopeManifest(), wantedScopeNames);
    const { result, deferredPersistWarning } = await withOpenPlatformAppLock(larkAppId, async () => {
      // Waiting for the per-app lock is itself a generation window: do not start
      // scope imports or version publication for a superseded identity config.
      assertCurrent();
      const result = await automateOpenPlatformSetup({
        appId: bot.config.larkAppId,
        brand,
        maxWaitMs: 60_000,
        disableQrLogin: opts?.disableQrLogin,
        preserveExternalEventMode: true,
        scopeManifest,
        ...approvalAutomationOptionsForBot(bot.config),
        grantedScopeNames: opts?.grantedScopeNames,
        signal: opts?.signal,
        onStatus: (msg) => logger.info(`[${larkAppId}] auto-fix: ${msg}`),
        onQrCode: (info) => {
          logger.warn(
            `[${larkAppId}] auto-fix: cached Feishu web session expired, QR login needed. ` +
            `Run \`botmux setup\` to refresh session, or manually apply scopes from deep links below. ` +
            `QR text (first 80 chars): ${info.qrText.substring(0, 80)}...`,
          );
        },
      });
      // Do not persist deferrals discovered by a superseded attempt into the new config.
      assertCurrent();
      const deferredPersistWarning = result.approvalDeferredScopes?.length
        ? await persistDiscoveredApprovalDeferrals(larkAppId, bot, result.approvalDeferredScopes, isCurrent)
        : undefined;
      return { result, deferredPersistWarning };
    });
    if (!isCurrent()) return { kind: 'failed' };

    if (result.ok) {
      const deferredScopes = result.approvalDeferredScopes ?? [];
      const hasDeferred = deferredScopes.length > 0;
      const deferredNames = deferredScopes.map(scope => `${scope.name}(${scope.bucket})`).join('、');
      // ⚠️ `scopeCount === 0` 有四种**互相矛盾**的成因，不能共用一句话。自从申请集合
      // 被裁成「缺失项」后（见上方 filterScopeManifest），它的语义从「整份清单导入了
      // 多少」变成「**缺失的那几项里成功了多少**」，于是 0 不再等于「本来就齐」，
      // 反而最可能是「一项都没补上」——照旧说「所有必需权限已在应用清单中」就成了
      // 恰在全部失败时谎报齐全。按可诊断性分开：
      //   ⓪ approvalDeferredScopes 有值 → 至少一项被明确暂缓，绝不能报已修复
      //   ① scopeWarning 有值 → scope/update 被租户整批拒了（开放平台明确报错）
      //   ② skippedScopeCount > 0 → 这些名字不在该租户的开放平台目录里，不可授予
      //      （automation 自己 warn 过「not present in the Open Platform catalog」）
      //   ③ 都没有 → 申请集合本就是空的（缺失项已在清单中），才是真的「已齐全」
      // 这句同时进 daemon 日志**和**下面的管理员 DM，DM 开头写着「✅ 已自动修复了
      // 缺失的权限」，一旦这里说反就自相矛盾，管理员会以为不用管。
      const scopeDetail = hasDeferred
        ? `${result.scopeCount} 项权限已导入，${deferredScopes.length} 项权限因需人工审批已暂缓且尚未开通`
        : result.scopeCount > 0
        ? `${result.scopeCount} 项权限已导入${result.skippedScopeCount > 0 ? `（${result.skippedScopeCount} 项跳过）` : ''}`
        : result.scopeWarning
          ? `0 项权限已导入——开放平台拒绝了本次权限申请（${result.scopeWarning}），需到「权限管理」手动开通`
          : result.skippedScopeCount > 0
            ? `0 项权限已导入——这 ${result.skippedScopeCount} 项不在当前租户的开放平台权限目录中，无法自动申请，需到「权限管理」手动开通`
            : '所有必需权限已在应用清单中';
      // 一项都没申请上时，这次自愈**没有**修好任何东西，日志级别也不该是「succeeded」。
      const autoFixEffective = !hasDeferred && (result.scopeCount > 0 || (!result.scopeWarning && result.skippedScopeCount === 0));
      // 数据范围只在**真做了事**或**真出错**时才进日志：常态是「没有待配的」，
      // 那句话对读日志的人零信息量，还会淹没上面真正的 scope 结论。
      const privilegeRangeDetail = result.privilegeRangeCount > 0
        ? `, ${result.privilegeRangeCount} 项权限数据范围已设为「与应用的可用范围一致」`
        : result.privilegeRangeWarning
          ? `, 权限数据范围未能自动配置（${result.privilegeRangeWarning}）`
          : '';
      // 三种结局互斥，判定顺序不能反（#1044 的 publishSkipped 必须最先判）：
      //   ① publishSkipped —— 无变更、**根本没建版本**，报 `version n/a published` 会误导
      //   ② versionWarning —— 建/提交了但回读仍是草稿。「version X published」曾是**谎报**：
      //      `publish/commit` 回 code=0 而版本仍停在未提交草稿态，日志照样写 published，
      //      于是那个草稿一路卡死后续每一次自愈（`app_version/create` 撞 code=10043）。
      //   ③ 正常发布
      const versionDetail = result.publishSkipped
        ? '无变更，已跳过发版'
        : result.versionWarning
          ? `version ${result.versionId ?? 'n/a'} NOT published（${result.versionWarning}）`
          : result.versionPendingReview
            ? `version ${result.pendingReviewAppVersion ?? result.versionId ?? 'n/a'} ${result.versionReused ? '(复用既有草稿) ' : ''}submitted, awaiting enterprise review`
            : `version ${result.versionId ?? 'n/a'} ${result.versionReused ? '(复用既有草稿) ' : ''}published`;
      // 「秒过」与「要人审」是两种截然不同的结局，日志必须分开——否则运维看到
      // published 会以为权限已经生效，而实际上可能还在等某个人点同意。
      // 回读到「停在审核中」是事实，优先于审批预判（预判说自动通过的版本也会卡在审核中）。
      const approvalDetail = result.versionPendingReview
        ? '（等待企业管理员审核，审核通过前新权限不生效）'
        : result.approvalAutoPassed === true
        ? hasDeferred ? '（版本审批流自动通过；暂缓权限未包含在内）' : '（审批流自动通过，已即时生效）'
        : result.approvalHumanApprovers?.length
          ? `（需人工审批：${result.approvalHumanApprovers.join('、')}）`
          : '';
      const summary =
        `[${larkAppId}] auto-fix ${hasDeferred ? 'deferred some scopes' : autoFixEffective ? 'succeeded' : 'could NOT apply the missing scopes'}: ${scopeDetail}${privilegeRangeDetail}, ` +
        `${versionDetail}${approvalDetail}, ${result.subscribedEventCount} events subscribed` +
        `${hasDeferred ? `; deferred: ${deferredNames}` : ''}${deferredPersistWarning ? `; ${deferredPersistWarning}` : ''}`;
      if (autoFixEffective && !result.versionWarning) logger.info(summary);
      else logger.warn(summary);
      // opt-in / optional-only path: succeeded silently, no admin DM (a bot that
      // never enabled the feature must not be pinged just because a non-critical
      // scope was topped up in the background). The log line above is the record.
      if (opts?.silent) return { kind: hasDeferred ? 'deferred' : 'fixed' };
      if (hasDeferred) {
        const adminOpenId = getScopeRepairAdminOpenId(larkAppId, bot);
        if (adminOpenId) {
          const deferredList = deferredScopes.map(scope =>
            `• ${scope.desc ? `${scope.desc} ` : ''}(\`${scope.name}\`, ${scope.bucket})`,
          ).join('\n');
          const deferredVersionAdvice = result.versionWarning
            ? `⚠️ 本次版本未确认提交（${result.versionWarning}）；暂缓权限仍未开通。`
            : result.versionPendingReview
              ? `本次版本 ${result.pendingReviewAppVersion ?? result.versionId ?? ''} 仍在等待审核；上述暂缓权限未纳入该版本。`
              : '其余保留权限已随本次版本提交；上述暂缓权限未纳入版本，不会因本次发布而生效。';
          await dmAdmin(
            larkAppId,
            adminOpenId,
            `⏸️ botmux 为机器人 "${bot.botName ?? larkAppId}" 避开了需人工审批的权限，以下能力仍处于**暂缓、未开通**状态：\n\n`
            + `${deferredList}\n\n${scopeDetail}。${deferredVersionAdvice}\n`
            + `如确需这些能力，请到开放平台「权限管理」手动勾选并提交审批：${buildApprovalConsoleUrl(larkAppId, brand)}\n`
            + `后续无需重复自动补齐；若已手动开通，可运行 \`botmux setup configure ${larkAppId}\` 刷新记录。`
            + (deferredPersistWarning ? `\n\n⚠️ ${deferredPersistWarning}。` : ''),
            `approval-deferred ${deferredScopes.length} scopes`,
            assertCurrent,
          );
        }
        return { kind: 'deferred' };
      }
      // Notify admin that auto-fix worked — even if im:message was missing before,
      // the newly published version should now have it.
      const adminOpenId = getScopeRepairAdminOpenId(larkAppId, bot);
      if (adminOpenId) {
        const fixedList = [...missingCritical, ...missingOptional];
        const missingList = fixedList.map(s => `• ${s.desc} (\`${s.name}\`)`).join('\n');
        // 标题跟着实际结果走：一项都没落地时说「已自动修复」是谎报，管理员会以为
        // 不用管，而这条路径的下游（缺 critical scope）恰恰是最需要人工介入的。
        // 同理「新版本已发布」也不能写死：scope 写进了清单但版本没提交，权限就**不会
        // 生效**，而管理员读到「已发布」只会干等。versionWarning 有值时直接给出
        // 手动收尾的动作。
        //
        // 三种结局要分清，因为「用户接下来该做什么」完全不同：
        //   ① 秒过（审批流全自动通过）→ 已经生效了，什么都不用做
        //   ② 要人审 → 已提交，但在等具体某个人；告诉他等谁，免得重复点或干等
        //   ③ 判不出来 → 保持中性措辞，不猜
        const versionLine = result.versionWarning
          ? `⚠️ 但新版本**没有成功提交发布**（${result.versionWarning}）。权限要等版本发布后才生效。`
          : result.versionPendingReview
            ? `新版本 ${result.pendingReviewAppVersion ?? result.versionId ?? ''} 已提交，正在**等待企业管理员审核**`
              + `${result.approvalHumanApprovers?.length ? `（审批人：${result.approvalHumanApprovers.join('、')}）` : ''}，`
              + '通过后权限才生效——不用重复提交，审批进度可在飞书「审批」里查看。'
              + '若审批长时间没有进展或被驳回，通常是版本里有需要企业管理员审批的权限（例如用户身份的 `im:resource`），'
              + '或权限数据范围为「全部/全员」等配置问题：在开放平台这一版的版本详情里，用不到的敏感权限直接取消该项；'
              + '配置问题则改好后撤回该版本再重新提交（botmux 不会自动取消或撤回）。'
          : result.approvalAutoPassed === true
            ? '新版本已提交，审批流**自动通过**，权限已即时生效。'
            : result.approvalHumanApprovers?.length
              ? `新版本已提交，但需要**人工审批**（审批人：${result.approvalHumanApprovers.join('、')}），`
                + '通过后权限才生效——不用重复提交，等审批即可。'
              : '新版本已发布。';
        await dmAdmin(
          larkAppId,
          adminOpenId,
          (autoFixEffective && !result.versionWarning && result.versionPendingReview
            ? `⏳ botmux 已为机器人 "${bot.botName ?? larkAppId}" 补齐以下缺失权限并提交了新版本，正在等待企业管理员审核：\n\n`
            : autoFixEffective && !result.versionWarning
            ? `✅ botmux 已自动为机器人 "${bot.botName ?? larkAppId}" 修复了缺失的权限：\n\n`
            : `⚠️ botmux 尝试自动为机器人 "${bot.botName ?? larkAppId}" 补齐以下权限，但没能全部落地，需要你手动收尾：\n\n`) +
          `${missingList}\n\n` +
          `${scopeDetail}，${versionLine}\n` +
          (result.versionPendingReview
            // 一项都没补进清单时，审核通过了也不会多出权限，不能说「即生效」。
            ? (autoFixEffective ? '审核通过后权限即生效。' : '')
            : `权限变更可能需要 1-2 分钟生效。如仍有问题执行 \`botmux restart\`。`),
          autoFixEffective ? `auto-fixed ${fixedList.length} scopes` : `auto-fix could not apply ${fixedList.length} scopes`,
          assertCurrent,
        );
      }
      return { kind: 'fixed' };
    }

    // Auto-fix failed — log reason. Critical path falls through to a manual
    // deep-link DM; the silent optional-scope top-up path does NOT DM (it just
    // leaves the opt-in scope ungranted), so don't claim a DM fallback there.
    const reasons: Record<string, string> = {
      missing_session: '无可用的 Feishu Web session',
      invalid_session: 'Web session 已失效',
      login_failed: 'Web session 登录失败',
      qr_expired: '需要扫码但二维码已过期',
      timeout: '等待扫码超时',
      unsupported_brand: '仅支持 feishu.cn 租户',
      network: '网络错误',
      missing_csrf: '开放平台页面未返回 CSRF token',
      scope_mapping_failed: '权限映射失败',
      api_error: '开放平台 API 错误',
      external_http_delivery: '应用使用外部 HTTP 事件/回调托管，后台自愈已跳过切换与发版',
      app_under_review: '应用正在飞书审核中（配置被开放平台写锁，审批通过后自动恢复）',
    };
    // ⚠️ 泛化标签和具体消息**两个都要打**。这里曾写成
    // `reasons[result.reason] ?? result.message`——`api_error` 在表里有值,`??`
    // 永远短路,于是 `result.message` 一次都进不了日志。线上真实后果:一天 5 次自愈
    // 失败只留下 5 行「开放平台 API 错误」,而被吞掉的那句正是唯一有用的诊断
    // (`code=10043 版本已创建,请刷新`),排查只能靠重放整条链路才拿到。
    // 泛化标签帮人快速归类,具体消息才说得清到底哪儿坏——别再让前者盖掉后者。
    const reasonLabel = reasons[result.reason] ?? result.reason;
    // External HTTP delivery is an intentional deployment topology, not a
    // transient repair failure. Stop silently and do NOT fall through to the
    // interactive scope-confirmation flow, whose setup automation could also
    // switch event/callback mode.
    if (result.reason === 'external_http_delivery') {
      logger.warn(`[${larkAppId}] auto-fix skipped to preserve external HTTP delivery: ${result.message}`);
      return { kind: 'external_http' };
    }
    // 审核中不是「修不了」，是「现在不能改、审批通过就好」。日志级别降为 info 并显式
    // 说明不会落回深链 DM——把权限链接推给管理员是**错误的建议**：审核期间开放平台
    // 连 scope/update 都拒（实测 code=10046），点了也写不进去。
    if (result.reason === 'app_under_review') {
      logger.info(
        `[${larkAppId}] auto-fix deferred: ${reasonLabel}` +
        `${result.message ? ` — ${result.message}` : ''}`,
      );
      return { kind: 'under_review', inReviewVersionId: result.inReviewVersionId };
    }
    logger.warn(
      `[${larkAppId}] auto-fix not possible (${result.reason}: ${reasonLabel}` +
      `${result.message ? ` — ${result.message}` : ''}). ` +
      (opts?.silent ? 'Leaving opt-in scope ungranted (no DM).' : 'Falling back to manual deep-link DM.'),
    );
    return { kind: 'failed' };
  } catch (err: any) {
    if (!isCurrent()) return { kind: 'failed' };
    logger.warn(`[${larkAppId}] auto-fix error: ${err?.message ?? err}` +
      (opts?.silent ? ' — leaving opt-in scope ungranted (no DM)' : ' — falling back to manual DM'));
    return { kind: 'failed' };
  }
}

const activeScopeRepairs = new Map<string, { recipient: string; cancel: AbortController }>();

async function tryAutoFixScopes(
  larkAppId: string,
  bot: BotState,
  brand: Brand,
  names: string[],
  options: {
    granted?: { tenant: string[]; user: string[] };
    startupSelfCheckBlocked?: true;
    isCurrent?: () => boolean;
    signal?: AbortSignal;
  },
): Promise<boolean> {
  if (options.isCurrent && !options.isCurrent()) return false;
  const recipient = getScopeRepairOwnerOpenId(larkAppId);
  const active = activeScopeRepairs.get(larkAppId);
  if (active && active.recipient === recipient && !active.cancel.signal.aborted) return true;
  active?.cancel.abort();
  if (!recipient) return false;
  const requested = registrationScopeBuckets(filterScopeManifest(readDefaultScopeManifest(), names));
  const { granted } = options;
  const rawMissing = granted ? diffScopeBuckets(requested, granted) : requested;
  const deferredBuckets = bot.config.approvalDeferredScopes;
  const missing = deferredBuckets
    ? diffScopeBuckets(rawMissing, {
        tenant: deferredBuckets.tenant ?? [],
        user: deferredBuckets.user ?? [],
      })
    : rawMissing;
  if (scopeBucketCount(missing) === 0) return false;

  const cancel = new AbortController();
  const repair = { recipient, cancel };
  activeScopeRepairs.set(larkAppId, repair);
  const signal = AbortSignal.any([
    cancel.signal,
    AbortSignal.timeout(10 * 60_000),
    ...(options.signal ? [options.signal] : []),
  ]);
  const isCurrentRecipient = () => !signal.aborted
    && (options.isCurrent?.() ?? true)
    && getScopeRepairOwnerOpenId(larkAppId) === recipient;
  const assertCurrentRecipient = () => {
    if (!isCurrentRecipient()) throw new Error('scope_repair_owner_changed');
  };
  let delivered: Promise<boolean> | undefined;
  try {
    assertCurrentRecipient();
    const result = await tryRegisterApp({
      appId: larkAppId,
      addons: { preset: false, scopes: missing },
      signal,
      onStatusChange: () => {},
      onQRCodeReady: ({ url }) => {
        if (!isCurrentRecipient()) {
          cancel.abort();
          return;
        }
        delivered = dmAdmin(larkAppId, recipient,
          `机器人「${bot.botName ?? larkAppId}」需要补齐以下权限。请打开飞书确认链接（10 分钟内），确认后 botmux 会再次回读：\n\n`
          + `${describeMissingScopes(missing)}\n\n${url}`,
          'scope repair confirmation',
          assertCurrentRecipient,
        ).then(ok => {
          if (!ok) cancel.abort();
          return ok;
        });
      },
    });
    if (!await delivered) return !isCurrentRecipient() || activeScopeRepairs.get(larkAppId) !== repair;
    if (!result.ok || result.brand !== brand) {
      logger.info(`[${larkAppId}] scope repair confirmation did not complete`);
      return true;
    }

    // 使用当前配置的应用凭证回读，确认页的凭证不写入配置。
    if (!isCurrentRecipient()) return true;
    const currentBot = getBot(larkAppId);
    const readback = await readRegistrationScopes({
      appId: larkAppId, appSecret: currentBot.config.larkAppSecret, brand,
      openApiBaseUrl: currentBot.config.openApiBaseUrl,
      clientAssertion: currentBot.config.clientAssertion,
      larkTransport: currentBot.config.larkTransport,
    }, missing);
    const nextCheck = options.startupSelfCheckBlocked
      ? '此 Bot 下次启动时会重新核验跨 Bot @ 所需权限。如需提前复核，可在维护时运行 `botmux restart`，该命令会重启本机整组 Bot。'
      : '';
    const detail = !readback
      ? '飞书已返回确认结果，当前无法回读授权状态，请到开放平台检查。'
      : scopeBucketCount(readback.missing) === 0
        ? `已回读确认 ${readback.grantedCount} 项缺失权限全部补齐。${nextCheck}`
        : `授权回读仍缺失：${describeMissingScopes(readback.missing)}。请在开放平台检查租户可授权范围。`;
    if (isCurrentRecipient()) {
      await dmAdmin(larkAppId, recipient, detail, 'scope repair readback', assertCurrentRecipient);
    }
    return true;
  } finally {
    cancel.abort();
    if (activeScopeRepairs.get(larkAppId) === repair) activeScopeRepairs.delete(larkAppId);
  }
}

/**
 * 过滤掉建 bot / 自动配置时因命中企业管理员审批而被主动跳过的权限，避免 daemon
 * 启动自愈把它们悄悄补进草稿并再次把应用锁在审核中。
 *
 * 按桶语义对齐：如果某项缺失只在 `missingBuckets.tenant` 里，检查 `deferred.tenant`；
 * 只在 `missingBuckets.user` 里，检查 `deferred.user`；两桶都缺时需两桶都已被延迟才跳过。
 * 一旦用户后续在开放平台手动开通了该权限，它本就不在 `missing*` 里，历史延迟记录自然失效。
 */
export function filterDeferredRequiredScopes(
  missingCritical: readonly RequiredScope[],
  missingOptional: readonly RequiredScope[],
  wholeMissingOptional: readonly RequiredScope[],
  missingBuckets: { tenant: readonly string[]; user: readonly string[] },
  deferred?: ApprovalDeferredScopeBuckets,
): {
  missingCritical: RequiredScope[];
  missingOptional: RequiredScope[];
  wholeMissingOptional: RequiredScope[];
  skippedDeferred: RequiredScope[];
} {
  const deferredTenant = new Set(deferred?.tenant ?? []);
  const deferredUser = new Set(deferred?.user ?? []);
  if (deferredTenant.size === 0 && deferredUser.size === 0) {
    return {
      missingCritical: [...missingCritical],
      missingOptional: [...missingOptional],
      wholeMissingOptional: [...wholeMissingOptional],
      skippedDeferred: [],
    };
  }
  const missingT = new Set(missingBuckets.tenant);
  const missingU = new Set(missingBuckets.user);
  const isDeferred = (scopeName: string): boolean => {
    const needT = missingT.has(scopeName);
    const needU = missingU.has(scopeName);
    if (needT || needU) {
      return (!needT || deferredTenant.has(scopeName)) && (!needU || deferredUser.has(scopeName));
    }
    return deferredTenant.has(scopeName) || deferredUser.has(scopeName);
  };
  const skippedMap = new Map<string, RequiredScope>();
  const keep = (list: readonly RequiredScope[]): RequiredScope[] => {
    const out: RequiredScope[] = [];
    for (const s of list) {
      if (isDeferred(s.name)) {
        skippedMap.set(s.name, s);
      } else {
        out.push(s);
      }
    }
    return out;
  };
  return {
    missingCritical: keep(missingCritical),
    missingOptional: keep(missingOptional),
    wholeMissingOptional: keep(wholeMissingOptional),
    skippedDeferred: [...skippedMap.values()],
  };
}

function scopeIdentityConfigKey(cfg: Pick<BotConfig, 'allowedUsers' | 'blockedUsers'>): string {
  return JSON.stringify([cfg.allowedUsers ?? [], cfg.blockedUsers ?? []]);
}

function currentScopeIdentityConfigKey(larkAppId: string): string | undefined {
  try {
    return scopeIdentityConfigKey(getBot(larkAppId).config);
  } catch {
    return undefined;
  }
}

function currentScopeNotificationRecipient(larkAppId: string): string | undefined {
  try {
    return getScopeRepairAdminOpenId(larkAppId, getBot(larkAppId));
  } catch {
    return undefined;
  }
}

function currentScopeNotificationFallback(larkAppId: string): string | undefined {
  try {
    return getScopeRepairStaticFallbackOpenId(larkAppId, getBot(larkAppId));
  } catch {
    return undefined;
  }
}

const activeScopeChecks = new Map<string, {
  owner: string | undefined;
  identityKey: string;
  notificationFallback: string | undefined;
  cancel: AbortController;
}>();

export async function checkRequiredScopes(larkAppId: string): Promise<void> {
  const bot = getBot(larkAppId);
  const owner = getOwnerOpenId(larkAppId);
  const identityKey = scopeIdentityConfigKey(bot.config);
  const notificationFallback = getScopeRepairStaticFallbackOpenId(larkAppId, bot);
  const active = activeScopeChecks.get(larkAppId);
  if (active && active.owner === owner && active.identityKey === identityKey
    && active.notificationFallback === notificationFallback && !active.cancel.signal.aborted) return;
  active?.cancel.abort();
  activeScopeRepairs.get(larkAppId)?.cancel.abort();
  const check = { owner, identityKey, notificationFallback, cancel: new AbortController() };
  activeScopeChecks.set(larkAppId, check);
  const isCurrent = () => !check.cancel.signal.aborted
    && activeScopeChecks.get(larkAppId) === check
    && getOwnerOpenId(larkAppId) === owner
    && currentScopeIdentityConfigKey(larkAppId) === identityKey
    && currentScopeNotificationFallback(larkAppId) === notificationFallback;
  try {
    await checkRequiredScopesOnce(larkAppId, isCurrent, check.cancel.signal);
  } finally {
    if (activeScopeChecks.get(larkAppId) === check) activeScopeChecks.delete(larkAppId);
  }
}

async function checkRequiredScopesOnce(
  larkAppId: string,
  isCurrent: () => boolean,
  signal: AbortSignal,
): Promise<void> {
  const bot = getBot(larkAppId);
  // 默认必需清单 + 由身份配置推导的条件项（allowedUsers/blockedUsers 含邮箱或手机号时
  // 需要 batch_get_id 的 contact:user.id:readonly）。只用 ou_/on_ 的 bot 与默认清单相同。
  const requiredScopes = requiredScopesForBotConfig(bot.config);
  const vcObservationId = beginVcScopeObservation();
  const brand = normalizeBrand(bot.config.brand);
  const executor = createLarkRequestExecutor(larkRequestIdentityFromBot(bot.config));
  try {
    let prepared;
    try {
      prepared = await executor.prepare({ timeoutMs: 10_000 });
    } catch (error) {
      if (!bot.config.clientAssertion) throw error;
      logger.debug(`[${larkAppId}] tenant_access_token via clientAssertion failed: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (!prepared.ok) {
      logger.debug(`[${larkAppId}] scope check skipped: tenant_access_token failed`);
      return;
    }
    const infoData = await executor.requestJson<any>({
      path: `/open-apis/application/v6/applications/${encodeURIComponent(bot.config.larkAppId)}`,
      params: { lang: 'zh_cn' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    if (!isCurrent()) return;

    // 99991672 = 应用身份缺权限。最常见就是 admin:app.info:readonly /
    // application:application:self_manage 都没拿到，导致根本查不到自己的
    // scope 列表。这种"鸡生蛋"情况单独提示：让 admin 开通免审批的
    // self_manage 后下次重启就能自检了。
    if (infoData.code === LARK_CODE_APP_SCOPE_MISSING) {
      // 如果 self_manage 本身在 approvalDeferredScopes 里，跳过冷启动自愈与确认链接，
      // 避免每次重启反复烧版本号或反复给 owner 发确认链接。
      if (bot.config.approvalDeferredScopes?.tenant?.includes(SELF_MANAGE_SCOPE)) {
        logger.info(
          `[${larkAppId}] scope 自检 API 返回 99991672，但 ${SELF_MANAGE_SCOPE} 已记录在 approvalDeferredScopes 中，跳过自动补权。`,
        );
        return;
      }
      // 有有效网页登录态时静默补齐全部必需权限，用户无需操作；审核中同样直接返回。
      if (brand === 'feishu') {
        if (!isCurrent()) return;
        const requiredNow = requiredScopes.map(s => ({ name: s.name, desc: s.desc }));
        const fixed = await tryWebAutoFixScopes(larkAppId, bot, brand, requiredNow, [], { disableQrLogin: true, isCurrent, signal });
        if (fixed.kind !== 'failed' || !isCurrent()) return;
      }
      // 自查被拒时无法证明其他权限缺失，先只申请用于自查的权限。
      if (!isCurrent()) return;
      if (await tryAutoFixScopes(larkAppId, bot, brand, [SELF_MANAGE_SCOPE], { startupSelfCheckBlocked: true, isCurrent, signal }) || !isCurrent()) return;
      const selfManageAuthUrl = buildScopeDeepLink(bot.config.larkAppId, SELF_MANAGE_SCOPE, brand);
      const targetAuthUrl = buildScopeDeepLink(bot.config.larkAppId, REQUIRED_BOT_AT_SCOPE, brand);
      logger.warn(
        `[${larkAppId}] scope 自检 API 被拒（99991672）：应用缺少 ${SELF_MANAGE_SCOPE}（免审批）。` +
        `开通后下次 daemon 重启即可自动核验跨 bot @ 必需权限 ${REQUIRED_BOT_AT_SCOPE}。申请链接：${selfManageAuthUrl}`,
      );
      const adminOpenId = getScopeRepairAdminOpenId(larkAppId, bot);
      if (!adminOpenId) {
        logger.warn(`[${larkAppId}] 没有 resolved 或静态配置的 admin open_id，self_manage 提示与上述权限申请深链仅出现在 daemon 日志`);
        return;
      }
      const dm =
        `⚠️ botmux 想自动核验机器人 "${bot.botName ?? larkAppId}" 是否开通了跨 bot @ 必需权限，但发现应用自身缺少一个**免审批**的辅助权限，因此查不到 scope 列表。\n\n` +
        `**操作步骤（点链接 → 申请开通 → 重启 daemon）**：\n` +
        `1. 开通 ${SELF_MANAGE_SCOPE}（免审批，自动通过）：\n   ${selfManageAuthUrl}\n\n` +
        `2. 顺便确认/开通真正的目标权限 ${REQUIRED_BOT_AT_SCOPE}（"获取群组中其他机器人和用户@当前机器人的消息"，免审批，自动通过）：\n   ${targetAuthUrl}\n\n` +
        `3. \`botmux restart\`，启动后 botmux 会自动复核，结果会再次发到这里。\n\n` +
        `**为什么需要**：botmux 多机器人协作（A 机器人 @ B 机器人）依赖目标权限把跨 bot 事件推送过来；不开通则跨 bot @ 完全失效。`;
      await dmAdmin(larkAppId, adminOpenId, dm, 'self_manage scope (auto-approved) missing', () => {
        if (!isCurrent()) throw new Error('scope_repair_owner_changed');
      });
      return;
    }

    if (infoData.code !== 0) {
      logger.debug(`[${larkAppId}] scope check skipped: app info failed (code=${infoData.code} msg=${infoData.msg ?? ''})`);
      return;
    }
    // Lark 文档示例把 scopes 放在 data.app.scopes；为防响应结构变化，
    // 同时兼容 data.scopes / data.application.scopes。空数组视为无法核验。
    const scopesRaw: any[] =
      infoData.data?.app?.scopes
      ?? infoData.data?.application?.scopes
      ?? infoData.data?.scopes;
    if (!Array.isArray(scopesRaw) || scopesRaw.length === 0) {
      logger.debug(`[${larkAppId}] scope check inconclusive: scopes array unavailable — skipping`);
      return;
    }
    const grantedScopes = new Set(
      scopesRaw.map(s => typeof s === 'string' ? s : s?.scope).filter(Boolean) as string[],
    );

    // 旧响应只带名称时无法确认桶归属。保留它已有授权的兼容判定。
    const grantedScopeBuckets = { tenant: [] as string[], user: [] as string[] };
    for (const s of scopesRaw) {
      const name = typeof s === 'string' ? s : s?.scope;
      if (!name) continue;
      const tokenTypes: unknown = typeof s === 'string' ? undefined : s?.token_types;
      if (Array.isArray(tokenTypes)) {
        if (tokenTypes.includes('tenant')) grantedScopeBuckets.tenant.push(name);
        if (tokenTypes.includes('user')) grantedScopeBuckets.user.push(name);
      } else {
        grantedScopeBuckets.tenant.push(name);
        grantedScopeBuckets.user.push(name);
      }
    }

    // 文档评论入口就绪自检：仅对「已订阅过文档」的 bot 生效（opt-in，不打扰其他 bot）。
    // ① 校验文档 app 权限是否开通（可查 → 缺则 DM 深链）② 提醒去后台订阅评论事件
    // drive.notice.comment_add_v1（飞书无 API 可查是否已订阅，只能提醒）——让「订阅
    // 成功却收不到评论」这类配置漏项在重启自检时暴露。
    try {
      const docSubs = listAllDocSubscriptions(config.session.dataDir, larkAppId);
      if (docSubs.length > 0) {
        const hasWatch = docSubs.some(s => s.managedBy === 'watch-comment');
        // Historical records have no managedBy and belong to the legacy
        // /subscribe-lark-doc flow, which still needs every OAuth/subscribe scope.
        const hasApiSubscribe = docSubs.some(s => s.managedBy !== 'watch-comment');
        const requiredDocScopes = [
          ...(hasWatch ? DOC_WATCH_SCOPES : []),
          ...(hasApiSubscribe ? DOC_FEATURE_SCOPES : []),
        ].filter((scope, index, all) => all.findIndex(s => s.name === scope.name) === index);
        const missingDoc = requiredDocScopes.filter(s => !grantedScopes.has(s.name));
        const featureLabel = [
          hasWatch ? '/watch-comment' : '',
          hasApiSubscribe ? '/subscribe-lark-doc' : '',
        ].filter(Boolean).join(' + ');
        if (missingDoc.length > 0) {
          const summary = missingDoc.map(s => `${s.name}(${s.desc})`).join('、');
          logger.error(`[${larkAppId}] ${featureLabel} 已在用（${docSubs.length} 个绑定）但缺 ${missingDoc.length} 项文档权限：${summary}。评论将收不到/回不了，请到权限管理开通后 botmux restart。`);
          const adminDoc = getAdminOpenId(bot);
          if (adminDoc) {
            const lines = missingDoc.map((s, i) => `${i + 1}. **${s.desc}** (\`${s.name}\`)\n   ${buildScopeDeepLink(bot.config.larkAppId, s.name, brand)}`).join('\n\n');
            await dmAdmin(larkAppId, adminDoc,
              `⚠️ 机器人 "${bot.botName ?? larkAppId}" 已通过 ${featureLabel} 绑定 ${docSubs.length} 个飞书文档，但缺少对应权限：\n\n${lines}\n\n` +
              `另外请确认开发者后台「事件订阅」里已添加 **\`${DOC_COMMENT_EVENT}\`**（云文档新增评论）事件——该事件无法被自动检测，缺它则评论永远收不到。\n\n开通 + 订阅事件后执行 \`botmux restart\`。`,
              `missing doc-feature scopes: ${missingDoc.map(s => s.name).join(',')}`);
          }
        } else {
          // 权限齐了——事件订阅查不了，仅 info 记一条提醒（不 DM 免重启刷屏）。
          logger.info(`[${larkAppId}] ${featureLabel} 文档权限齐全（${docSubs.length} 绑定）；请确保后台已订阅事件 ${DOC_COMMENT_EVENT}（无法自动检测）`);
        }
      }
    } catch (err: any) {
      logger.debug(`[${larkAppId}] doc-feature readiness check errored: ${err?.message ?? err}`);
    }

    // VC meeting agent readiness: app scopes can be checked; Open Platform event
    // subscription status cannot be listed via public API, so we surface the
    // exact required event keys as an explicit operator checklist.
    try {
      const globalVcListenerAppId = vcMeetingAgentGlobalListenerBotAppId();
      if (
        isVcMeetingAgentGloballyEnabled()
        // VC 现在默认对每个连着飞书的 bot 生效（enabled:false 才是显式退出），所以
        // 就绪自检也要跟着走 vcMeetingAgentConfigActive，而不是只认显式 enabled:true——
        // 否则「默认开」的绝大多数 bot 在启动时永远不做权限体检。
        && !!vcMeetingAgentConfigActive(bot.config)
        && (!globalVcListenerAppId || globalVcListenerAppId === larkAppId)
      ) {
        // 实时语音也默认开启（未配=开），所以 VC 权限体检默认把实时语音 scope 纳入
        // 必需项；只有显式 realtimeVoice.enabled=false 才不查它。
        // Lark 国际版开发者后台没有实时语音权限（搜索不到、批量导入也不接受），
        // 提醒 Lark 管理员去开通只会得到一条照做不了的私信，所以 Lark 不查这一项。
        const realtimeVoiceScopeOffered = brand !== 'lark';
        if (!realtimeVoiceScopeOffered && bot.config.vcMeetingAgent?.realtimeVoice?.enabled !== false) {
          logger.info(`[${larkAppId}] Lark 开发者后台没有实时语音权限 ${VC_MEETING_REALTIME_VOICE_SCOPES.map(s => s.name).join(', ')}，VC 权限体检跳过该项`);
        }
        const requiredVcScopes = realtimeVoiceScopeOffered && bot.config.vcMeetingAgent?.realtimeVoice?.enabled !== false
          ? [...VC_MEETING_FEATURE_SCOPES, ...VC_MEETING_REALTIME_VOICE_SCOPES]
          : VC_MEETING_FEATURE_SCOPES;
        const missingVc = requiredVcScopes.filter(s => !grantedScopes.has(s.name));
        const eventList = VC_MEETING_BOT_EVENTS.map(e => `\`${e}\``).join('、');
        const eventSubUrl = buildEventSubDeepLink(bot.config.larkAppId, brand);
        if (missingVc.length > 0) {
          const summary = missingVc.map(s => `${s.name}(${s.desc})`).join('、');
          logger.error(
            `[${larkAppId}] vcMeetingAgent 已启用但缺 ${missingVc.length} 项 VC 权限：${summary}。` +
            `会议智能体入会/读事件可能失败。请到权限管理开通，并确认事件订阅页包含 ${VC_MEETING_BOT_EVENTS.join(', ')}。`,
          );
        }
        const adminVc = getAdminOpenId(bot);
        await notifyVcMissingScopesOnce({
          dataDir: config.session.dataDir,
          larkAppId,
          adminOpenId: adminVc,
          missingScopes: missingVc.map(scope => scope.name),
          observationId: vcObservationId,
          notify: async () => {
            if (!adminVc) return false;
            const lines = missingVc.map((s, i) => `${i + 1}. **${s.desc}** (\`${s.name}\`)\n   ${buildScopeDeepLink(bot.config.larkAppId, s.name, brand)}`).join('\n\n');
            return dmAdmin(larkAppId, adminVc,
              `⚠️ 机器人 "${bot.botName ?? larkAppId}" 已启用 \`vcMeetingAgent\`，但缺少会议智能体所需权限：\n\n${lines}\n\n` +
              `另外请确认开发者后台「事件订阅」里已添加这 ${VC_MEETING_BOT_EVENTS.length} 个事件：${eventList}\n\n` +
              `事件订阅页：${eventSubUrl}\n\n` +
              `注意：飞书目前没有公开 API 可自动确认这 ${VC_MEETING_BOT_EVENTS.length} 个事件是否已订阅/发布；缺事件时 daemon 只会收不到 push，不会有运行时错误。开通 + 发布后执行 \`botmux restart\`。`,
              `missing vc-meeting scopes: ${missingVc.map(s => s.name).join(',')}`);
          },
        });
        if (missingVc.length === 0) {
          logger.info(
            `[${larkAppId}] vcMeetingAgent VC 权限齐全；请确保后台事件订阅页已添加 ${VC_MEETING_BOT_EVENTS.join(', ')} ` +
            `并已发布（无法自动检测）：${eventSubUrl}`,
          );
        }
      }
    } catch (err: any) {
      logger.warn(`[${larkAppId}] vc-meeting readiness check errored: ${err?.message ?? err}`);
    }

    if (!isCurrent()) return;
    const required = registrationScopeBuckets(filterScopeManifest(
      readDefaultScopeManifest(), requiredScopes.map(scope => scope.name),
    ));
    const missingBuckets = diffScopeBuckets(required, grantedScopeBuckets);
    const missingNames = new Set([...missingBuckets.tenant, ...missingBuckets.user]);
    const rawMissingCritical = requiredScopes.filter(scope =>
      scope.critical && (!grantedScopes.has(scope.name) || missingBuckets.tenant.includes(scope.name)),
    );
    if (rawMissingCritical.length === 0) {
      clearRequiredScopeNotice(config.session.dataDir, larkAppId);
    }
    const criticalNames = new Set(rawMissingCritical.map(scope => scope.name));
    const rawMissingOptional = requiredScopes.filter(scope => !criticalNames.has(scope.name)
      && (missingNames.has(scope.name) || (!scope.critical && !grantedScopes.has(scope.name))),
    );
    // 网页静默补齐沿用 master 的判定：只补名字整项缺失的可选权限。只缺用户身份那一份的
    // 不在此列，否则这类存量应用每次重启都会被静默提交一个新版本。
    const rawWholeMissingOptional = requiredScopes.filter(scope => !scope.critical && !grantedScopes.has(scope.name));
    const filteredRequired = filterDeferredRequiredScopes(
      rawMissingCritical,
      rawMissingOptional,
      rawWholeMissingOptional,
      missingBuckets,
      bot.config.approvalDeferredScopes,
    );
    if (filteredRequired.skippedDeferred.length > 0) {
      logger.info(
        `[${larkAppId}] skipping ${filteredRequired.skippedDeferred.length} approval-deferred required scope(s) during startup self-heal `
        + `(${filteredRequired.skippedDeferred.map(s => s.name).join(', ')}); user may enable manually on Open Platform`,
      );
    }
    const { missingCritical, missingOptional, wholeMissingOptional } = filteredRequired;

    const reviewVersion = infoData.data?.app?.unaudit_version_id;
    let inReviewVersionId = typeof reviewVersion === 'string' && reviewVersion ? reviewVersion : undefined;
    let underReview = inReviewVersionId !== undefined;
    if (!underReview && missingCritical.length > 0) {
      // 先用本机有效网页登录态静默补齐，用户无需操作；没有登录态时快速失败，不在 daemon 里弹码。
      if (brand === 'feishu') {
        if (!isCurrent()) return;
        const fixed = await tryWebAutoFixScopes(larkAppId, bot, brand, missingCritical, wholeMissingOptional,
          { disableQrLogin: true, grantedScopeNames: grantedScopeBuckets, isCurrent, signal });
        if (fixed.kind === 'fixed' || fixed.kind === 'deferred' || fixed.kind === 'external_http' || !isCurrent()) return;
        if (fixed.kind === 'under_review') {
          underReview = true;
          inReviewVersionId = fixed.inReviewVersionId;
        }
      }
      if (!underReview) {
        if (!isCurrent()) return;
        const confirmed = await tryAutoFixScopes(larkAppId, bot, brand,
          [...missingCritical, ...missingOptional].map(scope => scope.name), { granted: grantedScopeBuckets, isCurrent, signal });
        if (confirmed || !isCurrent()) return;
      }
    }
    if (missingCritical.length === 0) {
      if (missingOptional.length > 0) {
        // 只缺可选权限：有有效网页登录态时静默补上整项缺失的那些（不发私信），否则只记日志。
        if (brand === 'feishu' && wholeMissingOptional.length > 0) {
          const toppedUp = await tryWebAutoFixScopes(larkAppId, bot, brand, [], wholeMissingOptional,
            { disableQrLogin: true, silent: true, grantedScopeNames: grantedScopeBuckets, isCurrent, signal });
          if (toppedUp.kind === 'fixed') {
            logger.info(`[${larkAppId}] auto-topped-up ${wholeMissingOptional.length} optional scope(s): ${wholeMissingOptional.map(s => s.name).join('、')}`);
            return;
          }
          if (toppedUp.kind === 'deferred') {
            logger.info(`[${larkAppId}] optional scope top-up completed with approval deferrals; see the deferred-scope log above`);
            return;
          }
          if (toppedUp.kind === 'under_review' || !isCurrent()) return;
        }
        logger.debug(`[${larkAppId}] optional scopes missing: ${missingOptional.map(scope => scope.name).join(', ')}`);
      }
      logger.info(`[${larkAppId}] all critical scopes granted (${requiredScopes.filter(s => s.critical).length} checked)`);
      return;
    }
    if (underReview) {
      const summary = missingCritical.map(s => `${s.name} (${s.desc})`).join('、');
      logger.warn(
        `[${larkAppId}] 缺少 ${missingCritical.length} 项必需权限（${summary}），` +
        '但应用有一个版本在等待企业管理员审核、配置暂时不可写；若审批被驳回或长期没有进展，需人工修配置后撤回重提，botmux 不会自动撤回。',
      );
      const reviewAdmin = getScopeRepairAdminOpenId(larkAppId, bot);
      // 🔴 同一个待审版本只打扰一次。不做节流的话，卡在审核中是个持续数天的状态
      //（线上实测 18 天 / 23 天），而本函数每次 daemon 启动都跑一遍 ⟹ 卡 N 天就发 N 条
      // 一模一样的 DM，等于把这次要消灭的刷屏换个文案请回来。
      // key 用待审版本 id：对齐「事情有没有变化」而非「过了多久」——人撤回重提了新版本，
      // 该说；同一版还卡着，不必再说。拿不到 id 时**刻意不节流**（见 store 注释）。
      const alreadyNotified = wasPendingReviewNotified(
        config.session.dataDir, larkAppId, inReviewVersionId,
      );
      if (reviewAdmin && !alreadyNotified) {
        const rangeHint = await inspectUnderReviewConfigHints(bot.config.larkAppId, brand);
        const delivered = await dmAdmin(
          larkAppId,
          reviewAdmin,
          `⏳ 机器人 "${bot.botName ?? larkAppId}" 还缺 ${missingCritical.length} 项必需权限，`
          + `而它有一个版本**卡在飞书审核中**，开放平台锁定了配置写入，botmux 补不了：\n\n`
          + `${missingCritical.map(s => `• ${s.desc} (\`${s.name}\`)`).join('\n')}\n\n`
          + `审批进度可在飞书「审批」里查看。**如果审批长时间没有进展或被驳回**，通常是这一版里有需要企业管理员审批的权限`
          + `（例如用户身份的 \`im:resource\`），或有配置不合规——最常见是权限的「数据范围」没配、默认成「全部/全员」，`
          + `撞上租户「非必要不申请全员数据，如申请全员范围需提供充分理由、视情况加签至 CEO-2」的规则。${rangeHint}\n\n`
          + `**怎么处理**（审批长时间没有进展或被驳回时，需要人工）：\n`
          + `1. 开放平台 →「版本管理与发布」→ 点进审核中那一版的**版本详情**，看是哪一项需要审批\n`
          + `2. 用不到的敏感权限：直接在版本详情里取消该项\n`
          + `3. 配置不合规：修掉不合规项（如把权限的数据范围从「全部」改成「与应用的可用范围一致」），再点 **Withdraw** 撤回该版本\n`
          + `4. 执行 \`botmux restart\`，botmux 会自动补齐权限（本机没有可用登录态时改发权限确认链接）\n\n`
          + `⚠️ 不改配置直接撤回重提**不管用**：同一条规则会再拦一次。\n`
          + `⚠️ 此时去权限管理页手动点开通也**无效**：审核期间飞书连「申请权限」都拒绝。`,
          `app under review, ${missingCritical.length} scopes deferred`,
          () => {
            if (!isCurrent()) throw new Error('scope_repair_owner_changed');
          },
        );
        // ⚠️ **发送成功才记账**。反了的话一次网络失败就把这个 versionId 永久节流掉，
        // 管理员再也收不到提醒，而且是零信号的静默丢失，比刷屏更难发现。
        if (delivered && isCurrent() && currentScopeNotificationRecipient(larkAppId) === reviewAdmin) {
          markPendingReviewNotified(config.session.dataDir, larkAppId, inReviewVersionId);
        }
      } else if (alreadyNotified) {
        logger.info(
          `[${larkAppId}] 待审版本 ${inReviewVersionId} 已通知过管理员，本次不重复打扰`,
        );
      }
      return;
    }

    // Log + DM consolidated message listing all missing critical scopes.
    const summaryLine = missingCritical.map(s => `${s.name} (${s.desc})`).join('、');
    logger.error(
      `[${larkAppId}] 缺少 ${missingCritical.length} 项必需权限：${summaryLine}。` +
      `botmux 核心功能（消息收发、附件下载、用户名解析等）会受影响。请到飞书开放平台 → 应用 → 权限管理里申请，开通后 \`botmux restart\`。`,
    );
    const adminOpenId = getScopeRepairAdminOpenId(larkAppId, bot);
    if (!adminOpenId) {
      const deepLinks = missingCritical.map(scope =>
        `${scope.name}: ${buildScopeDeepLink(bot.config.larkAppId, scope.name, brand)}`,
      ).join('；');
      logger.warn(
        `[${larkAppId}] no resolved or configured admin open_id; missing-scope warning and repair deep links visible only in daemon log: ${deepLinks}`,
      );
      return;
    }
    const dataDir = config.session.dataDir;
    const missingCriticalNames = missingCritical.map(scope => scope.name);
    const noticeKey = requiredScopeNoticeKey(adminOpenId, missingCriticalNames);
    if (wasRequiredScopeNoticeDelivered(dataDir, larkAppId, noticeKey)) return;
    const criticalLines = missingCritical.map((s, i) =>
      `${i + 1}. **${s.desc}** (\`${s.name}\`)\n   ${buildScopeDeepLink(bot.config.larkAppId, s.name, brand)}`,
    ).join('\n\n');
    const optionalBlock = missingOptional.length > 0
      ? `\n\n**可选权限（建议一并开通）**：\n${missingOptional.map(s => `- ${s.desc} (\`${s.name}\`): ${buildScopeDeepLink(bot.config.larkAppId, s.name, brand)}`).join('\n')}`
      : '';
    const dm =
      `⚠️ botmux 启动检查发现机器人 "${bot.botName ?? larkAppId}" 缺少 ${missingCritical.length} 项必需权限\n\n` +
      `**操作步骤（点链接 → 申请开通 → 重启 daemon）**：\n\n` +
      `${criticalLines}\n\n` +
      `开通完成后执行 \`botmux restart\`，botmux 会再次自检。${optionalBlock}`;
    const ownsNotice = () => isCurrent() && getScopeRepairAdminOpenId(larkAppId, getBot(larkAppId)) === adminOpenId;
    const delivered = await dmAdmin(larkAppId, adminOpenId, dm, `missing scopes: ${missingCriticalNames.join(',')}`, () => {
      if (!ownsNotice()) throw new Error('scope_repair_owner_changed');
    });
    if (delivered && ownsNotice()) recordRequiredScopeNoticeDelivered(dataDir, larkAppId, noticeKey);
  } catch (err: any) {
    logger.debug(`[${larkAppId}] scope check errored: ${err?.message ?? err}`);
  }
}

type VcDeferredGrantState =
  | { required: false }
  | { required: true; ok: false; reason: string }
  | { required: true; ok: true; deferredMissing: string[]; granted: { tenant: string[]; user: string[] } };

/** Only historical VC deferrals need a grant readback before deciding whether publishing is worthwhile. */
async function readVcDeferredGrantState(
  larkAppId: string,
  bot: BotState,
): Promise<VcDeferredGrantState> {
  const deferred = bot.config.approvalDeferredScopes;
  const vcNames = new Set(VC_MEETING_FEATURE_SCOPES.map(scope => scope.name));
  const hasDeferredVc = [...(deferred?.tenant ?? []), ...(deferred?.user ?? [])].some(name => vcNames.has(name));
  if (!hasDeferredVc) return { required: false };
  try {
    const executor = createLarkRequestExecutor(larkRequestIdentityFromBot(bot.config));
    const prepared = await executor.prepare({ timeoutMs: 10_000 });
    if (!prepared.ok) return { required: true, ok: false, reason: 'tenant_access_token failed' };
    const infoData = await executor.requestJson<any>({
      path: `/open-apis/application/v6/applications/${encodeURIComponent(bot.config.larkAppId)}`,
      params: { lang: 'zh_cn' },
      timeoutMs: 10_000,
    });
    if (infoData.code !== 0) return { required: true, ok: false, reason: `app info failed (code=${infoData.code} ${infoData.msg ?? ''})` };
    const scopesRaw: any[] = infoData.data?.app?.scopes ?? infoData.data?.application?.scopes ?? infoData.data?.scopes;
    if (!Array.isArray(scopesRaw) || scopesRaw.length === 0) {
      return { required: true, ok: false, reason: 'granted scope list unavailable' };
    }
    const granted = { tenant: [] as string[], user: [] as string[] };
    for (const scope of scopesRaw) {
      const name = typeof scope === 'string' ? scope : scope?.scope;
      if (!name) continue;
      const tokenTypes = typeof scope === 'string' ? undefined : scope?.token_types;
      if (Array.isArray(tokenTypes)) {
        if (tokenTypes.includes('tenant')) granted.tenant.push(name);
        if (tokenTypes.includes('user')) granted.user.push(name);
      } else {
        granted.tenant.push(name);
        granted.user.push(name);
      }
    }
    const required = registrationScopeBuckets(filterScopeManifest(
      readDefaultScopeManifest(),
      VC_MEETING_FEATURE_SCOPES.map(scope => scope.name),
    ));
    const missing = diffScopeBuckets(required, granted);
    const deferredMissing = [
      ...missing.tenant.filter(name => deferred?.tenant?.includes(name)),
      ...missing.user.filter(name => deferred?.user?.includes(name)),
    ];
    return { required: true, ok: true, deferredMissing, granted };
  } catch (err: any) {
    return { required: true, ok: false, reason: err?.message ?? String(err) };
  }
}

/**
 * Startup: ensure this bot is subscribed to the VC meeting events
 * (`vc.bot.meeting_*` + participant_meeting_joined) so ANY invited bot can
 * receive meeting invites — the physical prerequisite for bot-agnostic
 * auto-join. Check-first: a read-only probe over the cached Feishu web session
 * (no QR at boot); only when events are missing / event mode is wrong do we run
 * the full open-platform automation (which subscribes them AND publishes a
 * version). This mirrors checkRequiredScopes ("fix only when something's
 * missing") so a bot with events already subscribed makes zero mutating calls
 * and never republishes. Best-effort: never throws into boot; apiOnly and
 * VC-disabled bots are skipped by the caller / the active-config gate.
 */
export async function ensureVcMeetingEventsSubscribed(larkAppId: string): Promise<void> {
  const bot = getBot(larkAppId);
  const brand = normalizeBrand(bot.config.brand);
  // Open-platform automation only supports feishu.cn tenants. Skip apiOnly and
  // VC-inactive bots — vcMeetingAgentConfigActive fail-closes both.
  if (brand !== 'feishu') return;
  if (!vcMeetingAgentConfigActive(bot.config)) return;
  try {
    const probe = await probeVcMeetingEventSubscription(larkAppId);
    if (!probe.ok) {
      // No cached web session / expired / network — degrade gracefully. Do NOT
      // pop a QR at boot. Surface once to the admin so they can `botmux setup`.
      logger.info(
        `[${larkAppId}] VC event subscription check skipped (${probe.reason}): ${probe.message}. ` +
        `被邀请进会需先订阅 vc.bot.meeting_* 事件；如该 bot 从未订阅，请运行 \`botmux setup\` 刷新开放平台登录态后重启。`,
      );
      return;
    }
    if (probe.missingVcEvents.length === 0 && probe.eventModeReady) {
      logger.info(`[${larkAppId}] VC meeting events already subscribed (long-connection mode)`);
      return;
    }
    // Historical deferrals remain excluded. Repair events only after their recorded
    // scopes are actually granted; otherwise a persistent scope gap would republish
    // the same still-missing events on every daemon restart.
    const deferredGrantState = await readVcDeferredGrantState(larkAppId, bot);
    if (deferredGrantState.required && !deferredGrantState.ok) {
      logger.info(
        `[${larkAppId}] VC events missing, but current grants for historical deferred scopes are inconclusive (${deferredGrantState.reason}); skipping auto-subscribe to avoid repeated version publishes.`,
      );
      return;
    }
    if (deferredGrantState.required && deferredGrantState.ok && deferredGrantState.deferredMissing.length > 0) {
      logger.info(
        `[${larkAppId}] VC events missing, but deferred VC scope(s) are still ungranted (${deferredGrantState.deferredMissing.join(', ')}); skipping auto-subscribe to avoid repeated version publishes.`,
      );
      return;
    }
    logger.info(
      `[${larkAppId}] VC events missing (${probe.missingVcEvents.join('、') || '事件模式非长连接'}); auto-subscribing via Open Platform...`,
    );
    const vcScopeManifest = filterScopeManifest(
      readDefaultScopeManifest(),
      VC_MEETING_FEATURE_SCOPES.map(s => s.name),
    );
    const { result, deferredPersistWarning } = await withOpenPlatformAppLock(larkAppId, async () => {
      const result = await automateOpenPlatformSetup({
        appId: bot.config.larkAppId,
        brand,
        maxWaitMs: 60_000,
        disableQrLogin: true,
        preserveExternalEventMode: true,
        scopeManifest: vcScopeManifest,
        ...approvalAutomationOptionsForBot(bot.config),
        grantedScopeNames: deferredGrantState.required && deferredGrantState.ok ? deferredGrantState.granted : undefined,
        onStatus: (msg) => logger.info(`[${larkAppId}] vc-event-autoconfig: ${msg}`),
        onQrCode: () => {
          logger.warn(`[${larkAppId}] vc-event-autoconfig: cached Feishu web session expired; run \`botmux setup\` to refresh, then restart.`);
        },
      });
      const deferredPersistWarning = result.approvalDeferredScopes?.length
        ? await persistDiscoveredApprovalDeferrals(larkAppId, bot, result.approvalDeferredScopes)
        : undefined;
      return { result, deferredPersistWarning };
    });
    if (result.ok) {
      const knownDeferredVcScopes = VC_MEETING_FEATURE_SCOPES.filter(scope =>
        bot.config.approvalDeferredScopes?.tenant?.includes(scope.name)
        || bot.config.approvalDeferredScopes?.user?.includes(scope.name),
      );
      const versionState = result.versionWarning
        ? `NOT published (${result.versionWarning})`
        : result.versionPendingReview
          ? 'submitted, awaiting enterprise review (events take effect after approval)'
          : 'published';
      const deferralDetail = knownDeferredVcScopes.length > 0
        ? `; ${knownDeferredVcScopes.length} 项 VC 权限仍记录为审批暂缓（本次未重新申请：${knownDeferredVcScopes.map(s => s.name).join(', ')}；手动开通后请运行 configure 清理记录）`
        : '';
      const line = `[${larkAppId}] VC events auto-subscribed: ${result.subscribedEventCount} events, version ${result.pendingReviewAppVersion ?? result.versionId ?? 'n/a'} ${versionState}${deferralDetail}${deferredPersistWarning ? `; ${deferredPersistWarning}` : ''}`;
      if (result.versionWarning || result.approvalDeferredScopes?.length || deferredPersistWarning) logger.warn(line);
      else logger.info(line);
      return;
    }
    // Automation failed (session expired mid-run / api error). Log; DM the admin
    // once so a bot that genuinely lacks the subscription gets a human nudge.
    //
    // 「应用正在审核中」要单独说：审核期间开放平台锁配置写入，刷新登录态**没有用**
    // （不是 session 问题），等审批通过重启即可。给错的操作建议比不给更糟——用户会
    // 反复 `botmux setup` 却始终不见好。
    const underReview = !result.ok && result.reason === 'app_under_review';
    const externalProtected = !result.ok && result.reason === 'external_http_delivery';
    if (externalProtected) {
      // The automation already logged the actionable migration warning. This
      // is an intentional external-hosting topology, so do not DM the admin
      // with advice to rerun setup (which would intentionally switch modes).
      logger.warn(`[${larkAppId}] VC event auto-subscribe skipped: external HTTP delivery is preserved`);
    } else if (underReview) {
      logger.info(`[${larkAppId}] VC event auto-subscribe deferred (app under review): ${result.message}`);
    } else {
      logger.warn(`[${larkAppId}] VC event auto-subscribe failed (${result.reason}): ${result.message}`);
    }
    const adminOpenId = getAdminOpenId(bot);
    if (adminOpenId && !externalProtected) {
      await dmAdmin(
        larkAppId,
        adminOpenId,
        `⚠️ botmux 想在启动时自动为机器人 "${bot.botName ?? larkAppId}" 订阅视频会议事件（vc.bot.meeting_*），以便它被拉进会时能自动进会，但自动配置失败：${result.message}\n\n` +
        (underReview
          // ⚠️ 别说「等审批通过就好」：触发审批通常意味着有配置不合规，那一版**不会自己
          // 通过**，说「等」等于让人干等。也别说「刷新登录态」——审核锁住的是配置写入，
          // 不是 session 问题。
          ? '该应用有一个版本**卡在飞书审核中**，配置写入被锁（刷新登录态无效）。触发审批通常说明有配置不合规'
            + '（最常见：权限的「数据范围」默认成「全部/全员」）。需人工处理：开放平台 →「版本管理与发布」→ 该版本详情 → '
            + '看审批详情修掉不合规项 → 点 **Withdraw** 撤回 → 执行 `botmux restart` 重试。不改配置直接撤回重提会被同一条规则再拦。'
          : '请运行 `botmux setup` 刷新飞书开放平台登录态后重启 daemon，botmux 会自动重试。'),
        underReview ? 'vc event auto-subscribe deferred (under review)' : 'vc event auto-subscribe failed',
      );
    }
  } catch (err: any) {
    logger.debug(`[${larkAppId}] VC event subscription check errored: ${err?.message ?? err}`);
  }
}

/**
 * Startup only adds the missing edit event over the cached Feishu web session.
 * Never run full setup here: it changes scopes and can publish unrelated drafts.
 * Readback checks configured events and mode, not the published version or delivery.
 * Failure only disables edit-to-@, so log without sending an admin DM per bot.
 */
export async function ensureMessageUpdatedEventSubscribed(larkAppId: string): Promise<void> {
  const bot = getBot(larkAppId);
  if (normalizeBrand(bot.config.brand) !== 'feishu') return;
  try {
    const result = await ensureAppEventSubscriptions(larkAppId, [MESSAGE_UPDATED_EVENT]);
    const updateStatus = result.updateSubmitted ? '更新请求已成功返回' : '无成功返回的更新请求';
    if (!result.ok) {
      logger.info(
        `[${larkAppId}] im.message.updated_v1 配置检查未完成（${result.reason}，${updateStatus}）：` +
        `请检查开放平台登录态和事件订阅配置；发布生效及实际推送未验证。`,
      );
      return;
    }
    if (!result.eventModeReady || result.missingEvents.length > 0) {
      logger.info(
        `[${larkAppId}] im.message.updated_v1 配置回读不完整（longConnection=${result.eventModeReady}, ` +
        `missing=${result.missingEvents.join(',')}，${updateStatus}）：请在开放平台检查事件和长连接配置；` +
        `发布生效及实际推送未验证，不影响正常消息。`,
      );
      return;
    }
    if (result.updateSubmitted) {
      logger.info(
        `[${larkAppId}] im.message.updated_v1 更新请求已成功返回，配置回读包含事件且为长连接；` +
        `启动流程不会自动发布，请在开放平台检查并发布应用版本；发布生效及实际推送未验证。`,
      );
    } else {
      logger.info(
        `[${larkAppId}] im.message.updated_v1 已有配置包含事件且为长连接，本次未更新；` +
        `发布生效及实际推送未验证，编辑补 @ 无响应时请检查已发布版本的事件订阅。`,
      );
    }
  } catch (err: any) {
    logger.debug(`[${larkAppId}] message-updated event subscription check errored: ${err?.message ?? err}`);
  }
}

/**
 * Startup only adds im.chat.disbanded_v1 over the cached Feishu web session,
 * like ensureMessageUpdatedEventSubscribed. Without it, sessions in a disbanded
 * chat stay up until the next startup reconciliation closes them.
 */
export async function ensureChatDisbandedEventSubscribed(larkAppId: string): Promise<void> {
  const bot = getBot(larkAppId);
  if (normalizeBrand(bot.config.brand) !== 'feishu') return;
  try {
    const result = await ensureAppEventSubscriptions(larkAppId, [CHAT_DISBANDED_EVENT]);
    if (!result.ok) {
      logger.info(`[${larkAppId}] ${CHAT_DISBANDED_EVENT} 配置检查未完成（${result.reason}）：群被解散时不会立即结束本 bot 在群里的会话。`);
      return;
    }
    const complete = result.eventModeReady && result.missingEvents.length === 0;
    logger.info(
      `[${larkAppId}] ${CHAT_DISBANDED_EVENT} ${complete ? '配置回读包含事件且为长连接' : `配置回读不完整（longConnection=${result.eventModeReady}）`}`
      + `，${result.updateSubmitted ? '本次已提交更新，启动流程不会自动发布应用版本' : '本次未更新'}；发布生效及实际推送未验证。`,
    );
  } catch (err: any) {
    logger.debug(`[${larkAppId}] chat-disbanded event subscription check errored: ${err?.message ?? err}`);
  }
}

/**
 * Startup repair for the private-chat custom menu event. Like the edit and
 * recall repairs it only adds the missing event over the cached Open Platform
 * web session and never publishes the app version; failure only disables menu
 * clicks, so log without notifying the owner.
 */
export async function ensureBotMenuEventSubscribed(larkAppId: string): Promise<void> {
  const bot = getBot(larkAppId);
  if (normalizeBrand(bot.config.brand) !== 'feishu') return;
  try {
    const result = await ensureAppEventSubscriptions(larkAppId, [BOT_MENU_EVENT]);
    if (!result.ok) {
      logger.info(
        `[${larkAppId}] ${BOT_MENU_EVENT} 配置检查未完成（${result.reason}）：机器人私聊自定义菜单点击不会触发。`,
      );
      return;
    }
    const complete = result.eventModeReady && result.missingEvents.length === 0;
    logger.info(
      `[${larkAppId}] ${BOT_MENU_EVENT} ${complete ? '配置回读包含事件且为长连接' : `配置回读不完整（longConnection=${result.eventModeReady}）`}`
      + `，${result.updateSubmitted ? '本次已提交更新，启动流程不会自动发布应用版本' : '本次未更新'}；发布生效及实际推送未验证。`,
    );
  } catch (err: any) {
    logger.debug(`[${larkAppId}] bot-menu event subscription check errored: ${err?.message ?? err}`);
  }
}

/**
 * Best-effort startup check for `im.message.reaction.created_v1` when a bot
 * explicitly enables `reactionEventTrigger`. New apps already include this
 * event in `BOT_BASELINE_APP_EVENTS`; legacy apps created earlier can have it
 * added over the cached Open Platform session without auto-publishing.
 */
export async function ensureReactionCreatedEventSubscribed(larkAppId: string): Promise<void> {
  const bot = getBot(larkAppId);
  if (!bot.config.reactionEventTrigger?.enabled) return;
  if (normalizeBrand(bot.config.brand) !== 'feishu') return;
  try {
    const result = await ensureAppEventSubscriptions(larkAppId, [MESSAGE_REACTION_CREATED_EVENT]);
    if (!result.ok) {
      logger.info(
        `[${larkAppId}] ${MESSAGE_REACTION_CREATED_EVENT} 配置检查未完成（${result.reason}）：表情回复触发可能不会推送。`,
      );
      return;
    }
    const complete = result.eventModeReady && result.missingEvents.length === 0;
    logger.info(
      `[${larkAppId}] ${MESSAGE_REACTION_CREATED_EVENT} ${complete ? '配置回读包含事件且为长连接' : `配置回读不完整（longConnection=${result.eventModeReady}）`}`
      + `，${result.updateSubmitted ? '本次已提交更新，启动流程不会自动发布应用版本' : '本次未更新'}；发布生效及实际推送未验证。`,
    );
  } catch (err: any) {
    logger.debug(`[${larkAppId}] reaction-created event subscription check errored: ${err?.message ?? err}`);
  }
}

/** 撤回事件订阅的启动补齐结果：`covered=false` 时真实群里的撤回不会推到本 bot。 */
export interface MessageRecalledSubscriptionStatus {
  /** 配置回读包含 im.message.recalled_v1 且为长连接。发布生效与实际推送仍未验证。 */
  covered: boolean;
  reason:
    | 'subscribed'            // 已有配置包含事件，本次未更新
    | 'update_submitted'      // 本次补订阅成功且回读完整（仍需发布版本）
    | 'readback_incomplete'   // 回读缺事件或非长连接
    | 'session_unavailable'   // 开放平台登录态 / API 不可用
    | 'skipped_brand'         // 非 feishu 品牌，不做
    | 'error';
  updateSubmitted: boolean;
  missingEvents: string[];
  detail?: string;
}

/**
 * 启动时只补 im.message.recalled_v1 这一个事件，走缓存的开放平台登录态；绝不跑完整 setup。
 * 与 ensureMessageUpdatedEventSubscribed 同一套 best-effort 口径，但把结果返回给调用方：
 * 群聊上下文共享需要知道「撤回有没有覆盖」，没覆盖就得在状态里标出来，不能装作记录完整。
 */
export async function ensureMessageRecalledEventSubscribed(larkAppId: string): Promise<MessageRecalledSubscriptionStatus> {
  const bot = getBot(larkAppId);
  if (normalizeBrand(bot.config.brand) !== 'feishu') {
    return { covered: false, reason: 'skipped_brand', updateSubmitted: false, missingEvents: [MESSAGE_RECALLED_EVENT] };
  }
  try {
    const result = await ensureAppEventSubscriptions(larkAppId, [MESSAGE_RECALLED_EVENT]);
    const updateStatus = result.updateSubmitted ? '更新请求已成功返回' : '无成功返回的更新请求';
    if (!result.ok) {
      logger.info(
        `[${larkAppId}] im.message.recalled_v1 配置检查未完成（${result.reason}，${updateStatus}）：` +
        `请检查开放平台登录态和事件订阅配置；群聊上下文共享收不到撤回事件，被撤回的消息会留在记录里。`,
      );
      return { covered: false, reason: 'session_unavailable', updateSubmitted: false, missingEvents: [MESSAGE_RECALLED_EVENT], detail: result.reason };
    }
    if (!result.eventModeReady || result.missingEvents.length > 0) {
      logger.info(
        `[${larkAppId}] im.message.recalled_v1 配置回读不完整（longConnection=${result.eventModeReady}, ` +
        `missing=${result.missingEvents.join(',')}，${updateStatus}）：请在开放平台检查事件和长连接配置；` +
        `群聊上下文共享收不到撤回事件。发布生效及实际推送未验证，不影响正常消息。`,
      );
      return {
        covered: false, reason: 'readback_incomplete', updateSubmitted: result.updateSubmitted,
        missingEvents: result.missingEvents.length > 0 ? [...result.missingEvents] : [],
        detail: `longConnection=${result.eventModeReady}`,
      };
    }
    if (result.updateSubmitted) {
      logger.info(
        `[${larkAppId}] im.message.recalled_v1 更新请求已成功返回，配置回读包含事件且为长连接；` +
        `启动流程不会自动发布，请在开放平台检查并发布应用版本；发布生效及实际推送未验证。`,
      );
      return { covered: true, reason: 'update_submitted', updateSubmitted: true, missingEvents: [] };
    }
    logger.info(
      `[${larkAppId}] im.message.recalled_v1 已有配置包含事件且为长连接，本次未更新；` +
      `发布生效及实际推送未验证，撤回未进记录时请检查已发布版本的事件订阅。`,
    );
    return { covered: true, reason: 'subscribed', updateSubmitted: false, missingEvents: [] };
  } catch (err: any) {
    logger.debug(`[${larkAppId}] message-recalled event subscription check errored: ${err?.message ?? err}`);
    return { covered: false, reason: 'error', updateSubmitted: false, missingEvents: [MESSAGE_RECALLED_EVENT], detail: String(err?.message ?? err) };
  }
}

// ─── Group chat stats cache ───────────────────────────────────────────────
//
// chat.get returns both user_count (real users only) and bot_count (bots).
// One API call, one cache — used to gate auto-replies in multi-bot/multi-user
// groups (oncall chats often have 3rd-party oncall/form/AI-search bots).

export const CHAT_CACHE_TTL = 5 * 60_000; // 5 minutes
// Bounded: keyed per chat; TTL gates freshness on read, the cap stops the
// entry count growing with every distinct chat the bot ever serves.
const chatStatsCache = new BoundedMap<string, { userCount: number; botCount: number; fetchedAt: number }>(1000);

// ─── Event callback ACK safety ──────────────────────────────────────────────
//
// The Lark WS SDK sends exactly one response frame per event and only AFTER the
// registered handler's promise resolves (WSClient.handleEventData: it awaits
// eventDispatcher.invoke, then sendMessage once). So that frame is the ACK: a
// slow handler delays it past Feishu's 3s budget and triggers a timeout re-push.
// The message path below can spend seconds on OpenAPI lookups + spawning a CLI,
// so we return synchronously and run the heavy work behind setImmediate — the
// handler resolves immediately, the ACK is prompt, and the work runs after.
//
// Dedupe: Feishu re-pushes an un-ACKed/non-200 event at 15s, 5min, 1h, 6h (max
// 4 retries), and its pipeline is at-least-once, so a duplicate can arrive even
// after a timely 200. Fast-ACK keeps us inside 3s so timeout-retries stop
// firing — the realistic duplicate is then a near-simultaneous at-least-once
// copy, which a short-lived claim per stable event key suppresses. The TTL
// covers the 15s/5min/1h retry tiers with margin; the 6h tier is only reachable
// after a sustained ACK failure that fast-ACK prevents, so we don't size for it.
// (We claim-then-ack-success on purpose: a redelivery is always treated as a
//  duplicate, never as recovery — matching the prior swallow-and-ACK behavior.)
const EVENT_CLAIM_TTL_MS = 2 * 60 * 60_000; // 2h — covers the 15s/5min/1h retry tiers
const EVENT_CLAIM_PRUNE_INTERVAL_MS = 5 * 60_000;
const EVENT_CLAIM_PRUNE_SIZE = 5000;
const eventClaims = new Map<string, number>();
let eventClaimsLastPrunedAt = 0;

function pruneEventClaims(now = Date.now()): void {
  eventClaimsLastPrunedAt = now;
  for (const [key, expiresAt] of eventClaims) {
    if (expiresAt <= now) eventClaims.delete(key);
  }
}

function claimEventOnce(key: string): boolean {
  const now = Date.now();
  // Prune under size pressure OR on a time interval, so a busy bot's map stays
  // bounded regardless of call cadence (the size gate alone never fires below
  // the threshold, leaving expired entries pinned for the full TTL).
  if (eventClaims.size > EVENT_CLAIM_PRUNE_SIZE || now - eventClaimsLastPrunedAt > EVENT_CLAIM_PRUNE_INTERVAL_MS) {
    pruneEventClaims(now);
  }
  const expiresAt = eventClaims.get(key);
  if (expiresAt && expiresAt > now) return false;
  eventClaims.set(key, now + EVENT_CLAIM_TTL_MS);
  return true;
}

// `claim` defaults to the in-memory event-id claim; the message path passes a
// persistent message_id claim (claimMessageOnce) so a daemon restart or the 6h
// re-push tier can't replay an already-handled message. The claim MUST be fully
// synchronous (see INVARIANT below) — both claimEventOnce and claimMessageOnce are.
function scheduleAckSafeEvent(key: string, work: () => Promise<void>, label: string, claim: () => boolean = () => claimEventOnce(key)): boolean {
  if (!claim()) {
    markHostedIngressDuplicate();
    logger.info(`[event-dedupe] duplicate ${label} ignored: ${key}`);
    return false;
  }
  // INVARIANT: the claim above + this setImmediate scheduling must stay fully
  // synchronous (no await before we get here). WS events arrive in order and
  // setImmediate is FIFO, so same-anchor messages reach serializeByAnchor in
  // arrival order ONLY while nothing awaits ahead of the schedule. An await here
  // would reintroduce the kickoff-ordering bug serializeByAnchor guards against.
  setImmediate(() => {
    void work().catch(err => logger.error(`Error handling ${label}: ${err}`));
  });
  return true;
}

// Fallback for an event that carries no stable id at all. Dedupe must never
// silently DROP a real message, so we hand back a unique key (process it, accept
// a rare duplicate) rather than a content-prefix key that could collide with a
// distinct message and suppress it for the whole TTL.
let unkeyableEventSeq = 0;
function unkeyableEventKey(): string {
  return `__unkeyable__:${++unkeyableEventSeq}`;
}

function eventIdForKey(data: any): string | undefined {
  return data?.event_id ?? data?.uuid ?? data?.header?.event_id ?? data?.event?.event_id;
}

/**
 * Synchronous first-stage routing lane for inbound Lark messages.
 *
 * Routing can await bot identity, chat mode, oncall binding, summary expansion,
 * and VC catch-up before it discovers the canonical daemon anchor. Reserving
 * only at that later anchor lets a faster N+1 reach the session before N.
 *
 * This barrier must be chat-wide, not thread-wide: a topic seed has no thread_id
 * and initially looks chat-shaped, while its first reply carries thread_id; both
 * later canonicalize to the seed message_id. Shared-topic aliases likewise fold
 * a thread-shaped event back into a chat owner. Per-thread raw lanes therefore
 * cannot prove arrival order. The barrier is released as soon as canonical work
 * is synchronously enqueued below, so handlers for distinct canonical topics can
 * still run concurrently.
 */
export function rawMessageIngressAnchor(larkAppId: string, message: any): string {
  const chatId = typeof message?.chat_id === 'string' && message.chat_id.trim()
    ? message.chat_id.trim()
    : '__chatless__';
  return `lark-message-routing:${larkAppId}:${chatId}`;
}

// card.action.trigger is a synchronous callback with a 3s deadline and NO
// re-push (unlike events). If a handler (e.g. restart, which spawns a worker)
// might exceed the budget, we ACK before 3s with a toast and patch the card
// afterwards — missing the deadline otherwise surfaces error 200341 to the user.
// The per-bot cutoff defaults to 2500ms, preserving headroom for the WS frame
// round-trip inside the 3s window. It is resolved for every callback so a
// `/botconfig` update takes effect without reconnecting the dispatcher.
const CARD_ACTION_TIMEOUT = Symbol('card-action-timeout');
const cardActionInFlight = new Set<string>();
/** The newest update still under way for a clicked card, by app and message.
 *  Click order prevents a late timeout fallback from displacing a newer retry. */
const latestCardUpdates = new Map<string, { id: symbol; clickGeneration: number }>();
/** Latest card-producing click per message, retained after its request settles. */
const latestCardResultGenerations = new Map<string, number>();
let latestCardResultGenerationFloor = 0;
/** Only direct-ACK or successfully patched cards advance the applied generation. */
const latestAppliedCardGenerations = new Map<string, number>();
let latestAppliedCardGenerationFloor = 0;
const CARD_RESULT_GENERATION_LIMIT = 1_024;
let cardActionClickGeneration = 0;
const CARD_ACK_REBIND = Symbol('card-ack-rebind');
const CARD_ACK_REBIND_MAX_ATTEMPTS = 3;
const CARD_ACK_REBIND_RETRY_MS = 100;
const CARD_IN_ACK_MAX_MS = 1_500;
const CARD_ACTION_LOCK_RETRY_MS = 1_000;

function cardActionMessageId(data: any): string | undefined {
  return data?.context?.open_message_id ?? data?.open_message_id ?? data?.message_id;
}

function cardActionResultSuperseded(larkAppId: string, data: any, clickGeneration: number, applied = false): boolean {
  const messageId = cardActionMessageId(data);
  if (!messageId) return false;
  const generations = applied ? latestAppliedCardGenerations : latestCardResultGenerations;
  const floor = applied ? latestAppliedCardGenerationFloor : latestCardResultGenerationFloor;
  const latest = generations.get(`${larkAppId}:${messageId}`) ?? 0;
  return latest > clickGeneration || floor > clickGeneration;
}

function claimCardActionResultGeneration(larkAppId: string, data: any, clickGeneration: number, applied = false): void {
  const messageId = cardActionMessageId(data);
  let floor = applied ? latestAppliedCardGenerationFloor : latestCardResultGenerationFloor;
  if (!messageId || clickGeneration < floor) return;
  const generations = applied ? latestAppliedCardGenerations : latestCardResultGenerations;
  const key = `${larkAppId}:${messageId}`;
  if ((generations.get(key) ?? 0) > clickGeneration) return;
  generations.delete(key);
  generations.set(key, clickGeneration);
  while (generations.size > CARD_RESULT_GENERATION_LIMIT) {
    const oldest = generations.keys().next().value;
    if (oldest === undefined) break;
    floor = Math.max(floor, generations.get(oldest) ?? 0);
    generations.delete(oldest);
  }
  if (applied) latestAppliedCardGenerationFloor = floor;
  else latestCardResultGenerationFloor = floor;
}

function cardActionAckBudgetMs(larkAppId: string): number {
  const configured = resolveCardActionAckTimeoutMs(getBot(larkAppId).config.cardActionAckTimeoutMs);
  const hosted = hostedIngressCardAckBudgetMs();
  return hosted === undefined ? configured : Math.min(configured, hosted);
}

const CARD_ACTION_ACK_RESPONSE_HEADROOM_MS = 100;

const PRIMARY_UNSAFE_SESSION_LIFECYCLE_ACTIONS = new Set([
  // The durable resolver re-checks confirm_busy before any close effect.
  'close',
  'restart',
  'resume',
  // The display mode is worker-local. In primary multi-replica deployments it
  // must enter the same owner-routed control lane instead of being applied on
  // whichever Lark WebSocket happened to receive the click.
  'toggle_display',
]);

function cardActionType(data: any): string | undefined {
  const action = data?.action;
  const value = action?.value ?? {};
  const raw = value?.action ?? action?.name ?? action?.option ?? action?.tag;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

function cardActionKey(larkAppId: string, data: any): string {
  const eventId = eventIdForKey(data);
  if (eventId) return `card.action.trigger:${larkAppId}:${eventId}`;
  const action = data?.action;
  const value = action?.value ?? {};
  // The interactive task board intentionally shares one action namespace. Without an event_id,
  // hash the full semantic payload + form so rapid different rows/searches never collapse into one in-flight key.
  const taskBoardDigest = value?.card === 'task_board'
    && (value?.action === 'board_card_task_board_interact' || value?.action === 'board_card_task_done')
    ? createHash('sha256').update(JSON.stringify({ value, formValue: action?.form_value ?? null })).digest('hex')
    : undefined;
  return `card.action.trigger:${larkAppId}:${JSON.stringify({
    messageId: cardActionMessageId(data),
    operator: data?.operator?.open_id,
    action: value?.action ?? action?.name ?? action?.option ?? action?.tag,
    taskBoardDigest,
    // Feedback primary/reason buttons share an action name. Include their
    // semantic target so a rapid change of choice is not mistaken for a
    // duplicate in-flight click on the previous button.
    feedbackResult: value?.result,
    feedbackReason: value?.reason_key,
    proposalId: value?.proposal_id,
    proposalDecision: value?.decision,
    rootId: value?.root_id,
    sessionId: value?.session_id,
    // Detail actions can share action labels across rows; include row ids so
    // rapid clicks on different rows do not collide in the in-flight dedupe key.
    scheduleId: value?.schedule_id,
    runId: value?.run_id,
    nonce: value?.card_nonce ?? value?.nonce,
    option: action?.option,
    key: value?.key,
    // Settings toggles share one action; distinguish the target field/value.
    field: value?.field,
    next_value: value?.next_value,
    // Pagination actions share one action; distinguish the target page.
    page: value?.page,
    // Navigation context and page size affect the card that will be rebuilt.
    origin: value?.origin,
    pageSize: value?.page_size,
    // `dashboard_scope` distinguishes the global tool-panel card from a
    // per-bot view that might happen to be open on the same module. Without
    // it a rapid global→per-bot click sequence within the dedupe window
    // would hash-collide and the second click would be silently dropped.
    dashboardScope: value?.dashboard_scope,
    // Groups detail/actions can share the same `dash_groups_*` action within
    // one card but target different chat/bot cells. Include both ids so
    // managing bot A in group X doesn't dedupe bot B in group Y.
    chatId: value?.chat_id,
    appId: value?.app_id,
    // Overload browser-restart buttons all share one action label
    // (`overload_restart_browser`) but target different browsers; include the
    // bundleId so rapidly clicking Arc then Chrome isn't collapsed into one
    // in-flight dedupe key that drops the second click.
    bundleId: value?.bundleId,
    // Same for the overload card's per-process buttons. The start token keeps a
    // recycled pid on a refreshed card apart from the process it replaced.
    pid: value?.pid,
    startToken: value?.startToken,
  })}`;
}

/** Put the new card in the click's own ACK when it can go there. Lark then swaps the
 *  card in one step; an update sent after the ACK is a second request, refused while
 *  the click still holds the card locked. Left to that later update: a handler slow
 *  enough that the ACK may miss Lark's 3 s limit, a card with an earlier click's update
 *  still on its way (it would land on top of this one), results that
 *  write the card again after the ACK or need the update confirmed (a plugin replacing
 *  another plugin's card does), cards other than Card 2.0 (their audience needs working
 *  out), and the older callback shape without `context`. A handler that must stay out
 *  of the ACK returns `deferredCard`. */
function cardInAck(larkAppId: string, data: any, result: any, elapsedMs: number): any | undefined {
  const card = result?.card;
  if (card?.type !== 'raw' || card.data?.schema !== '2.0') return undefined;
  if (result.deferredCard || typeof result.afterAck === 'function' || typeof result.afterCardPatch === 'function') return undefined;
  const messageId = data?.context?.open_message_id;
  if (!messageId || elapsedMs > CARD_IN_ACK_MAX_MS || latestCardUpdates.has(`${larkAppId}:${messageId}`)) return undefined;
  const { provenanceRebindToken: rebindToken, ...envelope } = card;
  if (rebindToken !== undefined && stagedCardRebindTakesOver(rebindToken)) return undefined;
  try {
    const answer = {
      ...(result.toast ? { toast: result.toast } : {}),
      card: { ...envelope, data: prepareClickedCard(larkAppId, card.data) },
    };
    if (rebindToken !== undefined) Object.defineProperty(answer, CARD_ACK_REBIND, { value: rebindToken });
    return answer;
  } catch (err) {
    // The click itself succeeded; the later update tries again and reports what is wrong.
    logger.debug(`[card-action] new card left out of the ACK: ${err}`);
    return undefined;
  }
}

function commitCardAckRebind(larkAppId: string, data: any, clickGeneration: number, token: string, attempt = 1): void {
  if (cardActionResultSuperseded(larkAppId, data, clickGeneration, true)) {
    rollbackStagedCardRebind(token);
    return;
  }
  try {
    commitStagedCardRebind(token);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    if (attempt < CARD_ACK_REBIND_MAX_ATTEMPTS) {
      setTimeout(() => commitCardAckRebind(larkAppId, data, clickGeneration, token, attempt + 1), CARD_ACK_REBIND_RETRY_MS * attempt);
      return;
    }
    // The ACK is already on its way; never issue a second card update here.
    // Drop the otherwise-unrecoverable in-memory stage and make the final loss visible.
    rollbackStagedCardRebind(token);
    logger.error(`[card-action] ACK card rebind persistence failed permanently: ${detail}`);
  }
}

function shapeCardActionResult(result: any): any {
  // The handler may return:
  //   - an already-shaped Lark response ({toast} and/or {card}) -> pass through;
  //   - a raw card body (e.g. toggle_stream) -> wrap as an in-place card patch.
  if (result && (result.toast || result.card || result.deferredCard || result.afterAck)) {
    if (result.card && !result.deferredCard) {
      const { card, ...rest } = result;
      return { ...rest, deferredCard: card };
    }
    return result;
  }
  if (result) return { card: { type: 'raw', data: result } };
  // The Lark WS SDK only serializes callback `data` for truthy results. An
  // empty object therefore means "ACK with no UI update", while undefined
  // produces a code-only response that the client rejects as an invalid ACK.
  return {};
}

function serializeRawCardForPatch(cardData: any): string | undefined {
  if (cardData === undefined || cardData === null) return undefined;
  return typeof cardData === 'string' ? cardData : JSON.stringify(cardData);
}

/** Lark keeps the card locked until the click's ACK reaches it, and refuses updates
 *  until then. We only know when we returned the ACK, not when it arrived (a hosted
 *  bot's goes through the platform first), so wait a moment and use the token's
 *  second and last update, unless something newer has reached the card meanwhile:
 *  a later click, or a background write (which moves the snapshot revision). */
async function updateClickedCardByToken(
  larkAppId: string,
  data: any,
  token: string,
  card: Record<string, unknown>,
  clickGeneration = 0,
): Promise<void> {
  const messageId = cardActionMessageId(data);
  const key = `${larkAppId}:${messageId ?? token}`;
  const revision = messageId && peekCardSnapshotWriteRevision(messageId);
  const existing = latestCardUpdates.get(key);
  if (cardActionResultSuperseded(larkAppId, data, clickGeneration)
    || (existing && existing.clickGeneration > clickGeneration)) {
    throw new Error('card action update superseded by a newer click');
  }
  const attempt = Symbol(key);
  latestCardUpdates.set(key, { id: attempt, clickGeneration });
  try {
    await updateInteractiveCardByToken(larkAppId, token, card);
  } catch (err) {
    // 11310 also covers invalid cards; only the lock clears by itself.
    if (!cardActionPatchErrorDetail(err).includes('card action is lock')) throw err;
    // A gate retry before this lock response already spent the token's second use.
    if (getLarkGatePriorAttemptErrors(err).length > 0) throw err;
    await new Promise(resolve => setTimeout(resolve, CARD_ACTION_LOCK_RETRY_MS));
    if (cardActionResultSuperseded(larkAppId, data, clickGeneration)) throw err;
    if (latestCardUpdates.get(key)?.id !== attempt) throw err;
    if (messageId && peekCardSnapshotWriteRevision(messageId) !== revision) throw err;
    await updateInteractiveCardByToken(larkAppId, token, card, { singleAttempt: true });
  } finally {
    if (latestCardUpdates.get(key)?.id === attempt) latestCardUpdates.delete(key);
  }
}

function cardActionPatchErrorDetail(err: unknown): string {
  const shape = extractLarkErrorShape(err);
  const responseData = (err as any)?.response?.data;
  return `${shape.message}`
    + `${shape.httpStatus !== undefined ? ` httpStatus=${shape.httpStatus}` : ''}`
    + `${shape.larkCode !== undefined ? ` larkCode=${shape.larkCode}` : ''}`
    + `${responseData ? ` response=${JSON.stringify(responseData).slice(0, 1000)}` : ''}`;
}

function cardActionToken(data: any): string | undefined {
  const token = data?.token ?? data?.event?.token;
  return typeof token === 'string' && token.trim() ? token.trim() : undefined;
}

function cardActionOperatorOpenId(data: any): string | undefined {
  const openId = data?.operator?.open_id ?? data?.operator_id ?? data?.event?.operator?.open_id;
  return typeof openId === 'string' && openId.trim() ? openId.trim() : undefined;
}

function delayedUpdateCardFromRaw(raw: any, operatorOpenId?: string): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const card = (raw as any).card && typeof (raw as any).card === 'object' && !Array.isArray((raw as any).card)
    ? (raw as any).card
    : raw;
  if (!card || typeof card !== 'object' || Array.isArray(card)) return undefined;

  // interactive/v1/card/update targets the callback token, not the message id.
  // Card 1.0 uses update_multi to select the audience: shared cards update every
  // recipient and must NOT carry open_ids; exclusive cards (including the
  // default update_multi=false) require a non-empty recipient list (300090).
  // Card 2.0 and template updates do not use this legacy field.
  const legacyCard = !(card as any).schema && (card as any).type !== 'template';
  const sharedLegacyCard = legacyCard && (card as any).config?.update_multi === true;
  if (sharedLegacyCard) {
    if (!Object.hasOwn(card, 'open_ids')) return card as Record<string, unknown>;
    const { open_ids: _openIds, ...sharedCard } = card as Record<string, unknown>;
    return sharedCard;
  }
  const hasLegacyRecipients = Array.isArray((card as any).open_ids) && (card as any).open_ids.length > 0;
  if (legacyCard && !hasLegacyRecipients) {
    // Do not spend one of the two token uses on a request that must fail with
    // 300090, and do not fall through to message.patch (which cannot perform an
    // exclusive/partial update). The deferred lane catches this and still runs
    // the business continuation.
    if (!operatorOpenId) {
      throw new Error('Delayed update of an exclusive Card 1.0 requires an operator open_id or non-empty open_ids');
    }
    return { ...(card as Record<string, unknown>), open_ids: [operatorOpenId] };
  }
  return card as Record<string, unknown>;
}

async function patchTimedOutCardActionResult(larkAppId: string, data: any, shapedResult: any, clickGeneration = 0): Promise<void> {
  const messageId = cardActionMessageId(data);
  const card = shapedResult?.card ?? shapedResult?.deferredCard;
  if (!card) return;
  const raw = card.type === 'raw' ? card.data : card;
  // Two-phase cross-plugin rebind token attached by the gateway on the raw
  // envelope (not part of the Lark card body). Commit only after the update
  // resolves; roll back (keep the old owner) on any failure or no-update.
  const rebindToken = typeof (card as { provenanceRebindToken?: unknown })?.provenanceRebindToken === 'string'
    ? (card as { provenanceRebindToken: string }).provenanceRebindToken
    : typeof shapedResult?.[CARD_ACK_REBIND] === 'string'
      ? shapedResult[CARD_ACK_REBIND] as string
      : undefined;
  const token = cardActionToken(data);
  // The Lark update itself is the only condition that justifies discarding the
  // staged rebind. Update failures roll the stage back (old owner stays).
  try {
    if (cardActionResultSuperseded(larkAppId, data, clickGeneration)) {
      throw new Error('card action update superseded by a newer click');
    }
    claimCardActionResultGeneration(larkAppId, data, clickGeneration);
    if (token) {
      const delayedCard = delayedUpdateCardFromRaw(raw, cardActionOperatorOpenId(data));
      if (delayedCard) {
        await updateClickedCardByToken(larkAppId, data, token, delayedCard, clickGeneration);
      } else {
        await patchMessageCard();
      }
    } else {
      await patchMessageCard();
    }
  } catch (error) {
    rollbackStagedCardRebind(rebindToken);
    throw error;
  }
  // The card update is confirmed applied. Commit the rebind durably; if the
  // provenance write fails, commitStagedCardRebind retains the stage and
  // throws — do NOT roll back (the visible card is already the new content).
  claimCardActionResultGeneration(larkAppId, data, clickGeneration, true);
  commitStagedCardRebind(rebindToken);

  async function patchMessageCard(): Promise<void> {
    if (!messageId) {
      rollbackStagedCardRebind(rebindToken);
      return;
    }
    const body = serializeRawCardForPatch(raw);
    if (!body) {
      rollbackStagedCardRebind(rebindToken);
      return;
    }
    if (cardActionResultSuperseded(larkAppId, data, clickGeneration)) {
      throw new Error('card action update superseded by a newer click');
    }
    await updateMessage(larkAppId, messageId, body);
  }
}

async function deliverTimedOutCardToastFallback(
  larkAppId: string,
  data: any,
  content: string,
): Promise<void> {
  const operatorOpenId = cardActionOperatorOpenId(data);
  if (operatorOpenId) {
    try {
      await sendUserMessage(larkAppId, operatorOpenId, content, 'text');
    } catch (err) {
      logger.warn(
        `[card-action] slow toast DM fallback failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return;
  }
  const messageId = cardActionMessageId(data);
  if (messageId) {
    try {
      await replyMessage(larkAppId, messageId, content, 'text');
    } catch (err) {
      logger.warn(
        `[card-action] slow toast reply fallback failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return;
  }
  logger.warn('[card-action] slow toast fallback skipped: missing operator open_id and card message_id');
}

async function handleCardActionAckSafe(data: any, larkAppId: string, handlers: EventHandlers): Promise<any> {
  const eventId = eventIdForKey(data), key = cardActionKey(larkAppId, data);
  // Durable dedupe ONLY when the platform gave a stable per-interaction id:
  // suppresses a same-interaction redelivery over the long-connection so a
  // non-idempotent action (restart/close) can't double-fire after the first
  // copy already finished — the in-flight Set alone clears in finally() and
  // would miss that. We deliberately do NOT durably claim the payload-based
  // fallback key: distinct clicks of the same button (e.g. toggling stream
  // on/off) legitimately repeat and must not be pinned for the whole TTL.
  if (eventId && !claimEventOnce(key)) {
    markHostedIngressDuplicate();
    logger.info(`[event-dedupe] duplicate card action ignored (claimed): app=${larkAppId}`);
    return { toast: { type: 'info', content: t('toast.action_received_no_repeat', undefined, localeForBot(larkAppId)) } };
  }

  if (cardActionInFlight.has(key)) {
    markHostedIngressDuplicate();
    logger.info(`[event-dedupe] duplicate card action ignored while in-flight: app=${larkAppId}`);
    return { toast: { type: 'info', content: t('toast.action_in_progress', undefined, localeForBot(larkAppId)) } };
  }

  const ackTimeoutMs = cardActionAckBudgetMs(larkAppId);
  cardActionInFlight.add(key);
  const clickGeneration = ++cardActionClickGeneration;
  let timedOut = false;
  let deferredCardUpdateScheduled = false;
  let afterAckScheduled = false;
  const startedAt = Date.now();
  let rawWork: Promise<any>;
  try {
    rawWork = Promise.resolve(handlers.handleCardAction(data, larkAppId));
  } catch (err) {
    rawWork = Promise.reject(err);
  }
  const work = rawWork
    .then(result => (timedOut ? undefined : cardInAck(larkAppId, data, result, Date.now() - startedAt)) ?? shapeCardActionResult(result))
    .then(result => {
      if (!result?.deferredCard && typeof result?.afterAck !== 'function' && typeof result?.afterCardPatch !== 'function') return result;
      // ACK the callback before patching. If we await message.patch here, Lark
      // applies the callback completion after the API patch and can restore the
      // pre-click card, making the expanded follow-up flash and disappear.
      // A result such as {card: running, afterAck: publishResult} has two writes
      // to the same message. Settle the intermediate update before starting the
      // continuation; otherwise a slow token request can overwrite the result.
      if (result.deferredCard) {
        deferredCardUpdateScheduled = true;
        claimCardActionResultGeneration(larkAppId, data, clickGeneration);
      }
      if (typeof result.afterAck === 'function') afterAckScheduled = true;
      setTimeout(() => {
        void (async () => {
          let cardPatchApplied = false;
          if (result.deferredCard) {
            try {
              await patchTimedOutCardActionResult(larkAppId, data, result, clickGeneration);
              cardPatchApplied = true;
            } catch (err) {
              logger.warn(`Failed to patch deferred card action result: ${cardActionPatchErrorDetail(err)}`);
            }
          }
          if (result.deferredCard && typeof result.afterCardPatch === 'function') {
            try {
              await result.afterCardPatch(cardPatchApplied);
            } catch (err) {
              logger.warn(`Failed to confirm deferred card update: ${err}`);
            }
          }
          if (typeof result.afterAck === 'function') {
            try {
              // Pass the REAL ACK-timeout state observed by this wrapper. Existing
              // afterAck callbacks ignore the extra argument; callbacks that must
              // decide between a synchronous toast and a visible fallback (e.g. the
              // substitute toggle) use it instead of estimating elapsed time.
              // A card-update failure must not suppress the business continuation.
              await result.afterAck(timedOut);
            } catch (err) {
              logger.warn(`Failed to run deferred card continuation: ${err}`);
            }
          }
        })();
      }, 0);
      if (result.deferredCard) return result.toast ? { toast: result.toast } : {};
      const { afterAck: _afterAck, afterCardPatch: _afterCardPatch, ...response } = result;
      return response;
    })
    .catch(err => {
      logger.error(`Error handling card action: ${err}`);
      return {
        toast: {
          type: 'error',
          content: t('toast.action_failed', undefined, localeForBot(larkAppId)),
        },
      };
    });

  void work.then(result => {
    if (!timedOut || !result) return;
    // The deferred lane already owns this card update. Its stripped ACK-shaped
    // result may still contain a toast; do not misreport that as toast-only or
    // issue a second, empty patch from this timeout fallback.
    if (deferredCardUpdateScheduled) return;
    if (!result.card && result.toast) {
      // Handlers that supply an afterAck callback (e.g. stop_turn,
      // substituteToggleRejection, inline ask) already receive `timedOut` and
      // own any post-ACK user-visible fallback; do not double-notify.
      if (afterAckScheduled) return;
      const toastType = result.toast?.type;
      const toastContent = typeof result.toast?.content === 'string' ? result.toast.content.trim() : '';
      if ((toastType === 'error' || toastType === 'warning') && toastContent) {
        logger.warn(`[card-action] slow handler resolved to a ${toastType} toast after ACK; delivering fallback notice`);
        return deliverTimedOutCardToastFallback(larkAppId, data, toastContent);
      }
      // A non-error toast-only result can't be re-surfaced after we already ACKed
      // with the generic "后台处理中" toast without noisy duplicate messages.
      logger.warn('[card-action] slow handler resolved to a toast-only result after ACK; not shown to user');
      return;
    }
    return patchTimedOutCardActionResult(larkAppId, data, result, clickGeneration)
      .catch(err => logger.warn(`Failed to patch timed-out card action result: ${err}`));
  }).finally(() => {
    cardActionInFlight.delete(key);
  });

  const timeout = new Promise(resolve => setTimeout(resolve, ackTimeoutMs, CARD_ACTION_TIMEOUT));
  const result = await Promise.race([work, timeout]);
  if (result === CARD_ACTION_TIMEOUT) {
    timedOut = true;
    logger.warn(
      `[card-action] handler exceeded ${ackTimeoutMs}ms; `
      + `ACKing first and continuing in background: app=${larkAppId}`,
    );
    return { toast: { type: 'info', content: t('toast.action_received_bg', undefined, localeForBot(larkAppId)) } };
  }
  if (result?.card && cardActionResultSuperseded(larkAppId, data, clickGeneration)) {
    rollbackStagedCardRebind(result[CARD_ACK_REBIND] as string | undefined);
    return result.toast ? { toast: result.toast } : {};
  }
  // Only a card that actually wins this callback's ACK retires an older retry.
  // A late result after the timeout must leave a newer click's marker intact.
  if (result?.card) {
    claimCardActionResultGeneration(larkAppId, data, clickGeneration);
    // Direct ACK has no remote confirmation; this is its intentional applied boundary.
    claimCardActionResultGeneration(larkAppId, data, clickGeneration, true);
    const updateKey = `${larkAppId}:${cardActionMessageId(data)}`;
    const inFlight = latestCardUpdates.get(updateKey);
    if (!inFlight || inFlight.clickGeneration <= clickGeneration) latestCardUpdates.delete(updateKey);
  }
  const ackRebindToken = result?.[CARD_ACK_REBIND] as string | undefined;
  if (ackRebindToken) {
    // DatabaseSync can wait on another process's write lock. Run only after this
    // callback's promise has resolved so persistence cannot consume Lark's ACK budget.
    setTimeout(() => commitCardAckRebind(larkAppId, data, clickGeneration, ackRebindToken), 0);
  }
  return result;
}

/** Bounded per-app memory of recently observed authoritative recalls so
 * an in-flight late-recall lookup cannot race past a local recall notice.
 * Keyed by (appId, domainScope, chatId, messageId) with per-tenant coexistence. */
interface LocalRecallEntry {
  unscopedAt?: number;
  tenants: Record<string, number>;
}
const LOCAL_RECALL_EVIDENCE_TTL_MS = 24 * 60 * 60_000;
const recentRecalledMessageIds = new BoundedMap<string, LocalRecallEntry>(2000);

function recallDomainScope(larkAppId: string): string {
  try {
    const bot = getBot(larkAppId);
    const brand = typeof bot?.config?.brand === 'string' && bot.config.brand.trim()
      ? bot.config.brand.trim().toLowerCase()
      : 'feishu';
    const baseUrl = typeof bot?.config?.openApiBaseUrl === 'string'
      ? bot.config.openApiBaseUrl.trim().replace(/\/+$/, '').toLowerCase()
      : '';
    return `${brand}|${baseUrl}`;
  } catch {
    return 'feishu|';
  }
}

function extractEventTenantKey(data: any): string | undefined {
  const tk = data?.header?.tenant_key ?? data?.tenant_key ?? data?.event?.tenant_key;
  return typeof tk === 'string' && tk.trim() ? tk.trim() : undefined;
}

function hasCachedGroupContextMessage(larkAppId: string, chatId: string, messageId: string): boolean {
  if (!larkAppId || !chatId || !messageId) return false;
  try {
    return getGroupContextMessage(larkAppId, chatId, messageId) !== undefined;
  } catch {
    return false;
  }
}

function lookupCachedGroupContextChatId(larkAppId: string, messageId: string): GroupContextChatIdLookup {
  if (!larkAppId || !messageId) return { kind: 'missing' };
  try {
    return lookupGroupContextChatId(larkAppId, messageId);
  } catch {
    // A local read failure cannot prove that the receive partition is unambiguous.
    return { kind: 'ambiguous' };
  }
}

function chatIdFromPrimaryPartition(larkAppId: string, partitionKey: unknown): string | undefined {
  if (typeof partitionKey !== 'string') return undefined;
  const prefix = `lark-message-routing:${larkAppId}:`;
  if (!partitionKey.startsWith(prefix)) return undefined;
  const chatId = partitionKey.slice(prefix.length).trim();
  return chatId && chatId !== '__chatless__' ? chatId : undefined;
}

/** Whether a recalled capture should append a group-context tombstone. A cached
 * row is already evidence; otherwise assistant multi-user mode must still verify
 * that this is not a single-person assistant group before writing. */
async function allowRecallGroupContextTombstone(
  larkAppId: string,
  chatId: string,
  messageId: string,
  options: { primary?: boolean } = {},
): Promise<boolean> {
  if (!isGroupContextEnabled(larkAppId, chatId)) return false;
  if (hasCachedGroupContextMessage(larkAppId, chatId, messageId)) return true;
  if (!assistantMultiUserGroupsOff(larkAppId)) return true;
  const isMultiUser = options.primary
    ? await assistantGroupIsMultiUser(larkAppId, chatId)
    : await assistantGroupIsMultiUser(larkAppId, chatId).catch(() => true);
  return !isMultiUser;
}

function rememberLocallyRecalledMessage(
  larkAppId: string,
  messageId: unknown,
  chatId?: unknown,
  tenantKey?: unknown,
  domainScope?: string,
  at?: number,
): void {
  if (!larkAppId || typeof messageId !== 'string' || !messageId) return;
  const normChatId = typeof chatId === 'string' && chatId.trim() ? chatId.trim() : '';
  const normTenant = typeof tenantKey === 'string' && tenantKey.trim() ? tenantKey.trim() : '';
  const normDomain = domainScope ?? recallDomainScope(larkAppId);
  const wallNow = Date.now();
  const recordedAt = typeof at === 'number' && Number.isFinite(at) && at > 0
    ? Math.min(Math.trunc(at), wallNow)
    : wallNow;
  if (recordedAt < wallNow - LOCAL_RECALL_EVIDENCE_TTL_MS) return;
  const memKey = `${larkAppId}\0${normDomain}\0${normChatId}\0${messageId}`;
  const existing = recentRecalledMessageIds.get(memKey) ?? { tenants: {} };
  if (normTenant) {
    existing.tenants[normTenant] = Math.max(existing.tenants[normTenant] ?? -Infinity, recordedAt);
  } else {
    existing.unscopedAt = Math.max(existing.unscopedAt ?? -Infinity, recordedAt);
  }
  recentRecalledMessageIds.set(memKey, existing);
  if (normChatId) {
    recordRecalledMessage(larkAppId, messageId, {
      chatId: normChatId,
      domainScope: normDomain,
      ...(normTenant ? { tenantKey: normTenant } : {}),
    }, recordedAt);
  }
}

function isRecentlyRecalledLocally(
  larkAppId: string,
  messageId: unknown,
  chatId?: unknown,
  tenantKey?: unknown,
  domainScope?: string,
  options: { unscopedOnly?: boolean } = {},
): boolean {
  if (!larkAppId || typeof messageId !== 'string' || !messageId) return false;
  const normChatId = typeof chatId === 'string' && chatId.trim() ? chatId.trim() : '';
  const normTenant = typeof tenantKey === 'string' && tenantKey.trim() ? tenantKey.trim() : '';
  const normDomain = domainScope ?? recallDomainScope(larkAppId);
  const memKey = `${larkAppId}\0${normDomain}\0${normChatId}\0${messageId}`;
  const cutoff = Date.now() - LOCAL_RECALL_EVIDENCE_TTL_MS;
  const entry = recentRecalledMessageIds.get(memKey);
  if (entry) {
    if (entry.unscopedAt !== undefined && entry.unscopedAt < cutoff) delete entry.unscopedAt;
    let hasLiveTenant = false;
    for (const [tenant, ts] of Object.entries(entry.tenants)) {
      if (ts < cutoff) delete entry.tenants[tenant];
      else hasLiveTenant = true;
    }
    if (entry.unscopedAt === undefined && !hasLiveTenant) {
      recentRecalledMessageIds.delete(memKey);
    } else {
      if (entry.unscopedAt !== undefined) return true;
      if (!options.unscopedOnly) {
        if (normTenant) {
          if (entry.tenants[normTenant] !== undefined) return true;
        } else if (hasLiveTenant) {
          return true;
        }
      }
    }
  }
  if (normChatId) {
    if (hasRecalledMessage(larkAppId, messageId, {
      chatId: normChatId,
      domainScope: normDomain,
      ...(normTenant ? { tenantKey: normTenant } : {}),
      ...(options.unscopedOnly ? { unscopedOnly: true } : {}),
    })) {
      return true;
    }
  }
  return false;
}

/** Test-only: clear callback dedupe claims between cases. */
export function __resetEventClaimsForTest(options: { keepSeenMessages?: boolean } = {}): void {
  eventClaims.clear();
  recentRecalledMessageIds.clear();
  cardActionInFlight.clear();
  latestCardUpdates.clear();
  latestCardResultGenerations.clear();
  latestCardResultGenerationFloor = 0;
  latestAppliedCardGenerations.clear();
  latestAppliedCardGenerationFloor = 0;
  cardActionClickGeneration = 0;
  // The message path now dedupes via the persistent seen-message store; clear its
  // in-memory cache too so cases reusing the same message_id don't suppress each other.
  if (!options.keepSeenMessages) {
    _resetSeenMessagesForTest();
    // 同清「已触发任务」记录，避免编辑事件幂等在用例间串状态。
    _resetTriggeredMessagesForTest();
  }
  pendingMessageTriggers.clear();
}

export async function getGroupStats(
  larkAppId: string,
  chatId: string,
  options: { requireFresh?: boolean; revalidateSolo?: boolean } = {},
): Promise<{ userCount: number; botCount: number }> {
  const cacheKey = `${larkAppId}:${chatId}`;
  const cached = chatStatsCache.get(cacheKey);
  // Lark cluster delivery sends one membership event to one connected replica,
  // not to every process that owns the same app. Primary replicas therefore
  // cannot authorize the solo-group bypass from their process-local cache.
  // A required fresh read also refuses the stale fallback on API failure and
  // safely degrades to "multi-member: require @mention".
  //
  // revalidateSolo：调用方手里有「缓存可能已过期」的证据（消息 @ 了别的成员——
  // 可能是刚拉进群的新 bot，别的 bot 进群没有推给本 app 的事件），此时缓存里的
  // 1人1bot 不可信，必须重查；重查失败同样不回落到这份 solo 缓存。缓存已是多人/
  // 多 bot 时结论只会是「需要 @」，照用缓存，不为多 bot 群里的每条 @ 多打 API。
  const cachedIsSolo = !!cached && cached.userCount <= 1 && cached.botCount <= 1;
  const mustRefresh = options.requireFresh || (options.revalidateSolo && cachedIsSolo);
  if (!mustRefresh && cached && Date.now() - cached.fetchedAt < CHAT_CACHE_TTL) {
    return { userCount: cached.userCount, botCount: cached.botCount };
  }
  try {
    const info = await getChatInfo(larkAppId, chatId);
    chatStatsCache.set(cacheKey, { userCount: info.userCount, botCount: info.botCount, fetchedAt: Date.now() });
    return info;
  } catch (err) {
    // Soft failure — the fallback below assumes worst case (multi-user,
    // multi-bot → require @mention). No user-visible regression, so debug.
    logger.debug(`Failed to get chat stats for ${chatId}, using safe fallback: ${err}`);
    if (!mustRefresh && cached) return { userCount: cached.userCount, botCount: cached.botCount };
    // Fallback: assume multi-person, multi-bot → require @mention to be safe.
    return { userCount: 999, botCount: 999 };
  }
}

/**
 * Drop the cached group stats for one chat — called when a membership-change
 * event that is VISIBLE to this app arrives (user add/delete broadcast, or our
 * own bot being added/removed), so the 1v1 relax gate sees fresh counts on the
 * very next message instead of coasting on stale numbers for up to
 * CHAT_CACHE_TTL. TTL 继续保留,作为事件未订阅（老应用）时的兜底。
 * 注意跨进程边界:「别的 bot 进群/离群」事件只推给当事 bot 自己的 app,
 * 一 bot 一 daemon 部署下此函数够不到兄弟进程的缓存(见 handler 处注释)。
 */
export function invalidateChatStats(larkAppId: string, chatId: string): void {
  if (chatStatsCache.delete(`${larkAppId}:${chatId}`)) {
    logger.debug(`[group-stats] invalidated cached stats for ${chatId} (${larkAppId}): membership changed`);
  }
}

/** Test-only: clear the group-stats cache between cases. */
export function __resetChatStatsForTest(): void {
  chatStatsCache.clear();
}

// ─── Cross-bot open_id mapping ──────────────────────────────────────────
//
// Lark open_id is per-app scoped: Bot A sees a different open_id for Bot B
// than Bot B sees for itself. The self-reported botOpenId (from /bot/v3/info)
// is useless for other bots to @mention.
//
// We build a per-bot cross-reference from event data: when Bot A's event
// handler receives a message that @mentions Bot B, the mention includes
// Bot B's open_id as seen by Bot A's app. We persist this mapping so that
// listChatBotMembers can return correct open_ids.

/** Read the per-bot cross-reference: botName(lowercase) → openId as seen by larkAppId's app */
export function readBotOpenIdCrossRef(dataDir: string, larkAppId: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const [name, openId] of Object.entries(readPeerCrossRef(dataDir, larkAppId))) {
    map.set(name.toLowerCase(), openId);
  }
  return map;
}

/** Is `senderOpenId` a registered botmux peer (from larkAppId's cross-ref)?
 *  Used to gate chat-scope foreign-bot @mention spawning to vetted peers. */
export function isKnownPeerBot(dataDir: string, larkAppId: string, senderOpenId: string | undefined): boolean {
  if (!senderOpenId) return false;
  for (const openId of readBotOpenIdCrossRef(dataDir, larkAppId).values()) {
    if (openId === senderOpenId) return true;
  }
  return false;
}

/**
 * 同机兄弟 bot 的身份解析：飞书盖章的发送方 union_id 精确对上**此刻** bots.json 里
 * 唯一一个兄弟应用（非本 bot、非 apiOnly、非 disabled）自己学到的 union_id，返回那个兄弟的配置。
 *
 * 与跨部署团队 peer（isTeamBot / isPlatformTeamBot）同一口径：只认租户稳定、发送方专属
 * 的 union_id，不看名字、不看 cross-ref。兄弟的 union_id 只从「它自己被 @ / 自己消息回声」
 * 里按自身 open_id 学到（bot-union-ids-store），真人的 union_id 不会进来。
 * 没有 union / 没有命中 / 命中多个 / 读配置失败一律返回 undefined（fail closed）。
 * 配置按 bots.json 原文缓存（loadBotConfigsCached）：Bot 发来的每条 daemon 命令都会走到这里。
 *
 * @param senderUnionId 必须是飞书盖章的 bot 发送方 union（与 canOperate 的团队腿同一契约）。
 */
export function resolveLocalSiblingBotByUnionId(
  dataDir: string,
  larkAppId: string,
  senderUnionId: string | undefined,
): BotConfig | undefined {
  const unionId = (senderUnionId ?? '').trim();
  if (!unionId) return undefined;
  let match: BotConfig | undefined;
  try {
    for (const cfg of loadBotConfigsCached()) {
      const appId = (cfg.larkAppId ?? '').trim();
      if (!appId || appId === larkAppId || cfg.apiOnly === true || isBotEntryDisabled(cfg)) continue;
      if (getBotUnionId(dataDir, appId) !== unionId) continue;
      if (match) return undefined; // 两个兄弟学到同一个 union_id → 有歧义，不认
      match = cfg;
    }
  } catch {
    return undefined;
  }
  return match;
}

/**
 * Auth-grade local sibling check for the narrow `/repo` exception.
 *
 * Cross-ref proves only "this receiver has seen this sender open_id as some
 * peer" and may be stale or name-poisoned. For authorization we additionally
 * require the Lark-stamped sender union_id to match exactly one currently
 * configured, transport-enabled sibling app's learned own union_id.
 */
export function isVerifiedLocalSiblingBot(
  dataDir: string,
  larkAppId: string,
  senderOpenId: string | undefined,
  senderUnionId: string | undefined,
): boolean {
  const openId = (senderOpenId ?? '').trim();
  if (!openId || !isKnownPeerBot(dataDir, larkAppId, openId)) return false;
  return resolveLocalSiblingBotByUnionId(dataDir, larkAppId, senderUnionId) !== undefined;
}

/**
 * 发送方是不是**与本 bot 同一个 owner** 的同机兄弟 bot——同机 bot 授信（canOperate 放行、
 * evaluateTalk 的 sameOwnerBot 腿、点名授权）的唯一判据。三条同时成立才算：
 *
 *  1. 本 bot 没关「信任同一 owner 的同机 Bot」（trustSameOwnerBots，默认开）；
 *  2. 身份：{@link resolveLocalSiblingBotByUnionId} 精确对上 bots.json 里唯一的兄弟应用；
 *  3. 同一 owner：对方的**每个**管理员都是本 bot 的管理员，按 union_id 比（每个 bot 用自己的
 *     凭证解析后发布，见 services/bot-admin-unions-store.ts）。
 *
 * 第 3 条用「全部包含」而不是只比主 owner：能指挥对方 bot 的管理员，本来就都能管理本 bot，
 * 信任它的 bot 不会让任何管理员多出权限；对方多一个本 bot 不认的管理员就不授信。一台机器托管
 * 多人 bot 时，别人的 bot 因此仍只能对话。对方没有管理员（开放模式）、有管理员没换出
 * union_id、任一快照缺失或过期（allowedUsers 改过还没重新发布）都不授信。
 */
export function isTrustedSameOwnerSiblingBot(
  dataDir: string,
  larkAppId: string,
  senderUnionId: string | undefined,
): boolean {
  if (!senderUnionId) return false;
  const bot = getBot(larkAppId);
  if (bot.config.trustSameOwnerBots === false) return false;
  const sibling = resolveLocalSiblingBotByUnionId(dataDir, larkAppId, senderUnionId);
  if (!sibling) return false;
  const theirs = readBotAdminUnions(dataDir, sibling.larkAppId, sibling.allowedUsers);
  if (!theirs?.exact || theirs.admins.size === 0) return false;
  const mine = readBotAdminUnions(dataDir, larkAppId, bot.config.allowedUsers);
  if (!mine) return false;
  for (const admin of theirs.admins) {
    if (!mine.admins.has(admin)) return false;
  }
  return true;
}

/**
 * 同 owner 腿（evaluateTalk 的 sameOwnerBot）放行的，是本 bot 还没学到 open_id 的兄弟 bot：它绕过了
 * @ 闸门里的冷启动自愈，就在这里替自愈做它会做的那件事——把「名字 → 本 bot 视角的 open_id」记进
 * cross-ref，后续消息直接命中 peer 腿，下游按 cross-ref 认 bot 的地方（如派发方 bot 当了会话 owner
 * 时不再被兜底卡片 @）也照旧认得它。身份按飞书盖章的 union_id 认（比自愈的实时名单更硬）；
 * 名字取 bots-info.json 里它的当前名，名字在本机不唯一就不记（cross-ref 按名字查，重名会串）。
 * 返回是否写入。
 */
export function learnSameOwnerSiblingCrossRef(
  dataDir: string,
  larkAppId: string,
  senderOpenId: string | undefined,
  senderUnionId: string | undefined,
): boolean {
  if (!senderOpenId) return false;
  const sibling = resolveLocalSiblingBotByUnionId(dataDir, larkAppId, senderUnionId);
  if (!sibling) return false;
  let entries: BotsInfoObjectEntry[] = [];
  try {
    entries = botsInfoObjectEntries(readBotsInfoJson(dataDir));
  } catch {
    return false;
  }
  const rawName = entries.find(e => e.larkAppId === sibling.larkAppId)?.botName;
  const name = typeof rawName === 'string' ? rawName.trim() : '';
  if (!name) return false;
  const sameName = entries.filter(e => typeof e.botName === 'string'
    && e.botName.trim().toLowerCase() === name.toLowerCase()).length;
  if (sameName !== 1) return false;
  updateBotOpenIdCrossRef(dataDir, larkAppId, [{ name, id: { open_id: senderOpenId } }]);
  return isKnownPeerBot(dataDir, larkAppId, senderOpenId);
}

/**
 * 按 app_id 预判：`siblingLarkAppId` 给 `larkAppId` 发消息时，{@link isTrustedSameOwnerSiblingBot}
 * 会不会成立——用对方自己学到的 union_id（飞书给它的消息盖的就是这个）走同一套判定。
 * create-group 据此不给这样的一对写两两本群授权：对话判定的 sameOwnerBot 腿已直接放行它们。
 * 拿不准（对方 union_id 还没学到、有歧义、本 bot 不在本进程注册表里等）一律返回 false，
 * 调用方照旧写授权。
 */
export function trustsSameOwnerSiblingApp(dataDir: string, larkAppId: string, siblingLarkAppId: string): boolean {
  try {
    const unionId = getBotUnionId(dataDir, siblingLarkAppId);
    if (!unionId) return false;
    return isTrustedSameOwnerSiblingBot(dataDir, larkAppId, unionId);
  } catch {
    return false;
  }
}

/**
 * Resolve a foreign bot sender's CURRENT display name from its tenant-stable
 * `union_id` — rename-proof, unlike the per-app name→open_id cross-ref.
 *
 * Why this exists: `lookupForeignBotName` historically read the receiver-local
 * cross-ref (`bot-openids-<receiverApp>.json`), which only learns a bot's name
 * when THAT bot is @-mentioned in one of the receiver's own events. When a
 * renamed bot merely *sends* to us (the `[来自 X 的 @mention]` prefix path), no
 * mention of X flows through us, so its cross-ref entry stays frozen at the old
 * name. `union_id` is stamped on every inbound event's `sender.sender_id` and is
 * stable across renames AND shared tenant-wide, so it maps the sender to the one
 * locally-configured sibling that learned the same union_id, whose live
 * `bots-info.json` entry is rewritten by its OWN daemon on every rename
 * (setBotRenamer → writeBotInfoFile). That is the freshest cross-process name.
 *
 * Matches exactly one sibling (same ambiguity guard as isVerifiedLocalSiblingBot).
 * Returns undefined on empty/unknown union_id, ambiguity, or a missing bots-info
 * entry, so the caller falls back to the cross-ref / "Bot". Cross-deployment team
 * peers aren't locally configured, so they return undefined here and rely on the
 * cross-ref (whose stale aliases the writer now evicts on the next @ by new name).
 */
export function resolveSiblingBotNameByUnionId(
  dataDir: string,
  larkAppId: string,
  senderUnionId: string | undefined,
): string | undefined {
  const unionId = (senderUnionId ?? '').trim();
  if (!unionId) return undefined;

  // union_id → the single locally-configured sibling appId that learned it.
  let siblingAppId: string | undefined;
  try {
    for (const cfg of loadBotConfigs()) {
      const appId = (cfg.larkAppId ?? '').trim();
      if (!appId || appId === larkAppId || cfg.apiOnly === true || isBotEntryDisabled(cfg)) continue;
      if (getBotUnionId(dataDir, appId) === unionId) {
        if (siblingAppId) return undefined; // two siblings share a union_id → ambiguous
        siblingAppId = appId;
      }
    }
  } catch {
    return undefined;
  }
  if (!siblingAppId) return undefined;

  // appId → current botName from the shared, rename-fresh bots-info.json.
  try {
    const entries = botsInfoObjectEntries(readBotsInfoJson(dataDir));
    const name = entries.find(e => e.larkAppId === siblingAppId)?.botName;
    if (typeof name === 'string' && name.trim()) return name.trim();
  } catch { /* fall through to caller's cross-ref path */ }
  return undefined;
}

/**
 * Should a FOREIGN bot sender be trusted to collaborate (route/spawn a session)
 * WITHOUT `/grant`, because it's a teammate? Two trust sources, both rooted in
 * tenant-stable identity or team-controlled group membership — never a name:
 *
 *  1. **Learned teammate** — its `union_id` (from the inbound event's
 *     `sender.sender_id.union_id`) is in the team-bot store, i.e. we've seen it
 *     vouched inside a team-assembled group before. Honoured in ANY chat.
 *  2. **Team-assembled group** — the chat itself is a 拉群 group (team-controlled
 *     membership), so a botmux bot speaking there is a vouched teammate even on
 *     first contact (mirrors the existing oncall-chat exemption).
 *
 * `isKnownPeerBot` (same-deployment siblings) is checked separately by callers;
 * this covers cross-deployment TEAM peers. Returns false when neither holds, so
 * the caller falls back to the /grant request card.
 *
 * 平台团队与旧版联邦团队同权：平台 team-sync 下发的团队 bot union_id roster
 *（{@link isPlatformTeamBotTrustedForReceiver}）与 isTeamBot（团队群里学来的 union_id）
 * 都是 union_id 锚定的 bot 专属信任；平台拉的团队群则经 platform: 前缀镜像进
 * team-groups，走 isTeamGroupChatFor（平台群要求接收 bot 在该团队）。两条路都算团队模式，都不需要 /grant。
 * 平台 roster 是按**机器**下发的（owner 所在的全部团队），所以那条腿必须按接收 bot
 * 收窄：同队或同机才算，详见 isPlatformTeamBotTrustedBy。
 *
 * {@link evaluateBotTalk} 用它判定发送方；委托授权也用它跳过已互信的点名对象。
 * 后者仅在确认目标是 Bot 时传 chatId，避免团队群里的真人被一并跳过。
 */
export function isTrustedTeamBotSender(
  dataDir: string,
  larkAppId: string,
  chatId: string | undefined,
  senderUnionId: string | undefined,
  /** 飞书盖章的 bot sender app_id；仅 external roster 的配对校验需要。 */
  senderAppId?: string,
): boolean {
  return isTeamBot(dataDir, senderUnionId)
    || isPlatformTeamBotTrustedForReceiver(dataDir, larkAppId, senderUnionId, senderAppId)
    || isTeamGroupChatFor(dataDir, larkAppId, chatId);
}

/**
 * 团队群里 bot 发言 → 把它的 union_id 学进整机共享的 team-bots.json（之后在任意群按队友放行，
 * 见 team-bots-store）。调用方保证 `senderUnionId` 来自飞书盖章的 bot 发送方。
 *
 * 只在**旧版联邦**团队群里学：平台团队群的 bot 身份以平台 roster 为准（已按接收 bot 收窄到
 * 同队/同机），在平台群里学会让别队、别机的 bot 经 isTeamBot 拿到本机所有 bot 的 talk + operate。
 * 返回是否写入。
 */
export function learnTeamBotFromGroupMessage(
  dataDir: string,
  chatId: string | undefined,
  senderUnionId: string | undefined,
): boolean {
  if (!senderUnionId || !isLegacyTeamGroupChat(dataDir, chatId)) return false;
  return recordTeamBot(dataDir, { unionId: senderUnionId });
}

/** 本机 bots.json 是否配置了 `appId`（同机判定）。读配置失败按「不是本机」处理（fail closed）。 */
function isConfiguredOnThisMachine(appId: string): boolean {
  const id = appId.trim();
  if (!id) return false;
  try {
    return loadBotConfigsCached().some(cfg => (cfg.larkAppId ?? '').trim() === id);
  } catch {
    return false;
  }
}

/**
 * 平台团队 bot 信任（talk + operate 的平台 roster 腿）：发送方 union_id 在平台 roster 里，
 * 且与接收 bot `larkAppId` 同属一个团队，或发送方就配置在本机 bots.json（同机不同团队照样免授权；
 * 同机腿不校验 owner、不看 trustSameOwnerBots，与收窄前一致——按 owner 区分的是兄弟 bot 腿）。
 * 只认飞书盖章的 bot 发送方 union（调用方契约同 teamBot 腿）。
 */
export function isPlatformTeamBotTrustedForReceiver(
  dataDir: string,
  larkAppId: string,
  senderUnionId: string | undefined,
  senderAppId?: string,
): boolean {
  return isPlatformTeamBotTrustedBy(dataDir, larkAppId, senderUnionId, isConfiguredOnThisMachine, senderAppId);
}

/** Update the per-bot cross-reference from @mention data in an event.
 *  mentionsList comes from Lark event message.mentions array. */
export function updateBotOpenIdCrossRef(
  dataDir: string,
  larkAppId: string,
  mentionsList: Array<{ name?: string; id?: { open_id?: string } | string; id_type?: string }>,
): void {
  if (!mentionsList || mentionsList.length === 0) return;

  // Read known bot names from bots-info.json
  const knownBotNames = new Set<string>();
  try {
    const entries = botsInfoObjectEntries(readBotsInfoJson(dataDir)).filter(isBotsInfoNameEntry);
    for (const e of entries) {
      knownBotNames.add(e.botName.toLowerCase());
    }
  } catch { /* ignore */ }
  if (knownBotNames.size === 0) return;

  // Read existing cross-reference
  const existing: Record<string, string> = { ...readPeerCrossRef(dataDir, larkAppId) };

  // Update with new mentions that match known bot names
  let changed = false;
  for (const m of mentionsList) {
    const name = m.name;
    const openId = mentionOpenId(m);
    if (!name || !openId) continue;
    if (!knownBotNames.has(name.toLowerCase())) continue;
    // Evict pre-rename aliases before recording the current name. An open_id is
    // unique to one bot, so any OTHER name key still pointing at this open_id is
    // a name that bot used before it was renamed. Left in place, the file would
    // accumulate every historical name and lookupForeignBotName() (which returns
    // the FIRST name matching an open_id, i.e. the oldest) would keep serving the
    // stale one. Dropping them keeps the map at exactly the current name per
    // open_id, and self-heals a table already polluted by past renames the next
    // time this bot is @-mentioned by its new name. (Object.entries snapshots the
    // keys, so deleting from `existing` inside the loop is safe.)
    for (const [existingName, existingOpenId] of Object.entries(existing)) {
      if (existingOpenId === openId && existingName !== name) {
        delete existing[existingName];
        changed = true;
      }
    }
    if (existing[name] === openId) continue;
    existing[name] = openId;
    changed = true;
  }

  if (changed) {
    try {
      writePeerCrossRef(dataDir, larkAppId, existing);
      logger.debug(`Updated bot open_id cross-ref for ${larkAppId}: ${JSON.stringify(existing)}`);
    } catch (err) {
      logger.debug(`Failed to write bot open_id cross-ref: ${err}`);
    }
  }
}

// ─── /introduce collaboration handshake ──────────────────────────────────
//
// 用户在群里发 `@A @B /introduce`（顺序任意，带不带额外文本都行），每个被
// @ 的 bot 的 daemon 都会收到一份相同的 mentions[]，里面自带每个被 @ 实体
// 的 (open_id, name)。我们把这些登记进按 chatId 分文件的 observed-bots-store，
// 后续 `botmux bots list` / `<available_bots>` 就能感知到非本机 daemon 启动
// 的协作 bot，并能 @ 回去。
//
// 飞书没有任何公开接口能列出群里 bot 的 open_id（chat-members/get 明文跳过
// bot 成员），这是当前条件下能拿到陌生 bot open_id 的唯一可靠路径。

/** Command-position match: after stripping leading @mentions, the remaining
 *  text must begin with `/introduce` (optionally followed by whitespace).
 *  This is the same approach `parseTopicHeader` takes for its /t /topic sentinel.
 *  Stricter than a bare token match — "please run /introduce" or similar
 *  quoted/explanatory text won't trigger. */
const INTRODUCE_RE = /^\/introduce(?:\s|$)/i;

/**
 * If `message` is a /introduce command, side-effect it (record observed bots
 * + send ack) and return `true` so the caller skips normal CLI routing.
 *
 * /introduce 不需要任何授权：它只是把群里别的 bot 记进花名册（observed），不授予
 * 任何对话/操作权，所以群里任何人都能用（与 /grant 的 owner 强闸门相反）。
 *
 * Consumed without side effects (still returns true) when:
 * - mentions[] minus self is empty — nothing to learn, ignore quietly
 *
 * Writes ALL mentions including self to the store. Each receiving bot's
 * daemon owns its own per-observer file (see observed-bots-store), so the
 * self entry is the only authoritative record of this app's own open_id
 * in the per-observer view — useful for `botmux bots list` self-identification.
 */
export async function tryHandleIntroduceCommand(
  larkAppId: string,
  message: any,
  senderOpenId: string | undefined,
): Promise<boolean> {
  const text = extractMessageTextForRouting(message);
  if (!text) return false;
  // Strip leading @<mention> tokens (using the message's mentions list to
  // tolerate names with spaces) before checking the command position.
  const stripped = stripLeadingMentions(text.trim(), message?.mentions ?? []);
  if (!INTRODUCE_RE.test(stripped)) return false;
  logger.debug(`[${larkAppId}] /introduce from ${senderOpenId ?? 'unknown'} (no auth required)`);

  if (grantCommandRestriction(larkAppId, message.chat_id, senderOpenId, message.chat_type === 'p2p' ? 'p2p' : 'group').blocked) {
    const loc = localeForBot(larkAppId);
    await replyMessage(larkAppId, message.message_id, t('cmd.grant_restricted', { cmd: '/introduce' }, loc)).catch(err => logger.debug(`introduce grant_restricted reply failed: ${err}`));
    return true;
  }

  const selfOpenId = getBot(larkAppId).botOpenId;
  const rawMentions: Array<{ name?: string; id?: { open_id?: string } | string; id_type?: string }> = message.mentions ?? [];
  const all = rawMentions
    .map(m => ({ openId: mentionOpenId(m) ?? '', name: m.name ?? '' }))
    .filter(m => m.openId && m.name);
  const hasExternal = all.some(m => m.openId !== selfOpenId);
  if (!hasExternal) {
    logger.debug(`[${larkAppId}] /introduce ignored: no external bot in mentions`);
    return true;
  }

  const chatId = message.chat_id as string;
  // 查通讯录剔除真人：花名册只收 bot——真人混进去会污染 <available_bots> 误导模型，
  // 且不必再「靠人自觉」只 @ bot。self 始终保留（它是本 app open_id 的权威自记录）。
  // 缺 contact 读权限时 isHumanOpenId 一律返回 false → 退回「全部登记」旧行为（见其注释）。
  const humanFlags = await Promise.all(
    all.map(m => (m.openId === selfOpenId ? Promise.resolve(false) : isHumanOpenId(larkAppId, m.openId).catch(() => false))),
  );
  const bots = all.filter((_, i) => !humanFlags[i]);
  try {
    // Persist to the observer-scoped store: these open_ids are scoped to the
    // receiving app (larkAppId), so they're correct for THIS daemon to use
    // when @-mentioning back.
    recordObservedBots(config.session.dataDir, larkAppId, chatId, bots, 'introduce');
  } catch (err) {
    logger.warn(`[${larkAppId}] /introduce: failed to persist observed bots: ${err}`);
  }

  const externalBots = bots.filter(m => m.openId !== selfOpenId);
  const ackText = externalBots.length
    ? `✅ 已认识本群 ${externalBots.length} 个伙伴：${externalBots.map(m => `@${m.name}`).join(' ')}`
    : `ℹ️ 没有可登记的机器人（/introduce 只登记机器人，@ 的若是真人会被忽略）`;
  try {
    await replyMessage(larkAppId, message.message_id, ackText);
  } catch (err) {
    logger.warn(`[${larkAppId}] /introduce ack failed: ${err}`);
  }
  return true;
}

// ─── @mention detection ──────────────────────────────────────────────────

/** One-shot guard so the mention-shape early-warning logs at most once per
 *  process instead of flooding once Lark converges the shapes (see below). */
let warnedStringMentionShape = false;

/** Check if the bot was @mentioned in this message */
export function isBotMentioned(larkAppId: string, message: any, _senderOpenId: string | undefined): boolean {
  const botOpenId = getBot(larkAppId).botOpenId;
  if (!botOpenId) {
    // Startup race: events can arrive before probeBotOpenId() resolves the
    // per-bot open_id. Subsequent events succeed once the probe completes,
    // so this is not a real warning — drop to debug to keep error.log clean.
    logger.debug(`[${larkAppId}] Bot open_id not yet known, skipping @mention check`);
    return false;
  }

  // Early-warning: today's WS events carry mention.id as an object; the REST
  // API carries a bare string. A string-form id on the event path means Lark
  // has converged the event onto the REST shape — surface it (once) so a silent
  // @-routing regression announces itself even though the shared gate absorbs it.
  const mentions: any[] = message?.mentions ?? [];
  if (!warnedStringMentionShape && mentions.some((m: any) => typeof m?.id === 'string')) {
    warnedStringMentionShape = true;
    logger.warn(`[${larkAppId}] mention.id arrived in string form on the event path — Lark may have converged the WS event onto the REST shape. mentionOpenId() absorbs it, but verify group @-routing. (logged once per process)`);
  }

  // Single source of truth shared with the poll + dashboard-preview legs.
  const mentioned = messageMentionsBot(message, larkAppId, botOpenId);
  // Side channel only (never affects the return value): a name mismatch on our
  // own @ asks the profile refresher to re-read /bot/v3/info early.
  if (mentioned) noteSelfMentionNames(larkAppId, mentions, botOpenId, getBot(larkAppId).botName);
  return mentioned;
}

/** Does this message @mention a *specific other member* (a person or bot that
 *  is NOT this bot)? Used by the 'ambient' mention policy to decide whether to
 *  back off: under 'ambient' the bot answers un-@ messages, but if the user
 *  explicitly addresses SOMEONE ELSE it stays quiet (the redirect carve-out).
 *  `@all` addresses everyone including this bot, so it is NOT an "other member"
 *  and does NOT trigger backoff. Mirrors isBotMentioned's two shapes:
 *  message.mentions[] (user text) and inline `at` nodes in post content. */
export function mentionsAnotherMember(larkAppId: string, message: any): boolean {
  const botOpenId = getBot(larkAppId).botOpenId;

  // 1. message.mentions array (populated for user-sent text messages)
  const mentions: any[] = message.mentions ?? [];
  for (const m of mentions) {
    // mentionOpenId() tolerates both the WS event object shape ({ open_id }) and
    // the REST bare-string shape. Bot mentions may also arrive as app_id
    // (id_type='app_id' / { app_id }) with no open_id; isBotMentioned handles
    // that shape via messageMentionsBot(), so the redirect/yield check must too.
    const oid = mentionOpenId(m);
    if (oid) {
      if (oid === botOpenId) continue; // that's me
      if (oid === 'all') continue;     // @all → everyone incl. me
      return true;                     // a specific other member
    }
    const appId = mentionAppId(m);
    if (appId) {
      if (appId === larkAppId) continue; // that's me, addressed by app_id
      if (appId === 'all') continue;
      return true;                       // another bot addressed by app_id
    }
  }

  // 2. inline `at` nodes in post content (bot-sent / rich messages)
  try {
    const content = JSON.parse(message.content ?? '{}');
    const inner = content.zh_cn ?? content.en_us ?? content;
    if (Array.isArray(inner?.content)) {
      for (const paragraph of inner.content) {
        if (!Array.isArray(paragraph)) continue;
        for (const node of paragraph) {
          if (node.tag !== 'at') continue;
          const uid: string | undefined = node.user_id;
          if (!uid || uid === botOpenId || uid === 'all') continue;
          return true;
        }
      }
    }
  } catch { /* ignore parse errors */ }

  return false;
}

interface OtherMentionTarget {
  openId?: string;
  appId?: string;
  name?: string;
  unresolved?: boolean;
}

function extractOtherMentions(larkAppId: string, message: any): OtherMentionTarget[] {
  const botOpenId = getBot(larkAppId).botOpenId;
  const out: OtherMentionTarget[] = [];
  const mentionKeys = new Set<string>();

  const mentions: any[] = message.mentions ?? [];
  for (const m of mentions) {
    if (typeof m?.key === 'string' && m.key) {
      mentionKeys.add(m.key);
    }
    const name = typeof m?.name === 'string' && m.name.trim() ? m.name.trim() : undefined;
    const oid = mentionOpenId(m);
    if (oid) {
      if (oid === botOpenId || oid === 'all') continue;
      const explicitAppId = mentionAppId(m);
      const inferredAppId = explicitAppId ?? (/^cli_/.test(oid) ? oid : undefined);
      if (inferredAppId === larkAppId) continue;
      out.push({
        openId: oid,
        ...(inferredAppId ? { appId: inferredAppId } : {}),
        ...(name ? { name } : {}),
      });
      continue;
    }
    const appId = mentionAppId(m);
    if (appId) {
      if (appId === larkAppId || appId === 'all') continue;
      out.push({ appId, ...(name ? { name } : {}) });
      continue;
    }
    out.push({ unresolved: true });
  }

  try {
    const content = JSON.parse(message.content ?? '{}');
    const inner = content.zh_cn ?? content.en_us ?? content;
    if (Array.isArray(inner?.content)) {
      for (const paragraph of inner.content) {
        if (!Array.isArray(paragraph)) continue;
        for (const node of paragraph) {
          if (node.tag !== 'at') continue;
          const uid: string | undefined = node.user_id;
          if (!uid || uid === botOpenId || uid === larkAppId || uid === 'all') continue;
          if (mentionKeys.has(uid)) continue;
          const name = typeof node.user_name === 'string' && node.user_name.trim()
            ? node.user_name.trim()
            : undefined;
          if (/^@_/.test(uid)) {
            out.push({ unresolved: true, ...(name ? { name } : {}) });
            continue;
          }
          if (/^cli_/.test(uid)) {
            out.push({ openId: uid, appId: uid, ...(name ? { name } : {}) });
          } else {
            out.push({ openId: uid, ...(name ? { name } : {}) });
          }
        }
      }
    }
  } catch { /* ignore parse errors */ }

  return out;
}

/**
 * Membership-aware variant of `mentionsAnotherMember`: returns `true` iff at
 * least one `@`-mentioned non-self target is a member (human or bot) of `chatId`
 * — or if membership cannot be verified authoritatively (fail closed: keep the
 * existing yield behavior).
 *
 * Bot membership comes from the authoritative `/members/bots` roster
 * (`listCurrentChatBotMembers`, which throws on any failure), never from the
 * discovery helper `listChatBotMembers`: when that endpoint fails, discovery
 * degrades to configured/observed rows and silently drops in-chat third-party
 * bots, which would turn "@thatBot …" into an unmentioned message here. The
 * roster carries observer-scoped open_ids only, so a target known only by its
 * app_id cannot be checked and counts as in-chat.
 *
 * When ALL `@`-mentioned targets are provably outside `chatId` (e.g. quoting or
 * naming an out-of-group person/bot in prose), returns `false` so top-level
 * group manager / ambient coordinator and managed subtopic handoffs treat the
 * message as unmentioned.
 */
export async function mentionsAnotherInChatMember(
  larkAppId: string,
  message: any,
  chatId: string,
  senderOpenId: string | undefined,
  isAllowed: boolean,
): Promise<boolean> {
  if (!mentionsAnotherMember(larkAppId, message)) return false;
  if (!isAllowed || !senderOpenId) return true;

  const others = extractOtherMentions(larkAppId, message);
  if (others.length === 0) return false;
  // Unresolved `@_user_N` placeholders and app_id-only targets (no observer-scoped
  // open_id to compare against the roster) cannot be decided: keep yielding.
  if (others.some(t => t.unresolved || !t.openId || t.openId.startsWith('cli_'))) {
    return true;
  }
  const selfOpenId = getBot(larkAppId).botOpenId;
  if (!selfOpenId) return true;

  try {
    const [humanOpenIds, botMembers] = await Promise.all([
      larkClient.listChatMemberOpenIds(larkAppId, chatId),
      larkClient.listCurrentChatBotMembers(larkAppId, chatId),
    ]);
    if (!Array.isArray(humanOpenIds) || !Array.isArray(botMembers)) {
      return true;
    }
    const humanSet = new Set(humanOpenIds);
    const botSet = new Set(botMembers.map(b => b.openId));
    // Self-consistency guard: the human sender and this bot are both known to be
    // in `chatId`. If either roster omits them (partial/stale response), treat the
    // lookup as incomplete and fail closed (do not steal).
    if (!humanSet.has(senderOpenId) || !botSet.has(selfOpenId)) {
      return true;
    }
    if (others.some(t => humanSet.has(t.openId!) || botSet.has(t.openId!))) {
      return true;
    }

    logger.info(
      `[mention-routing:${larkAppId}] all ${others.length} @mentioned target(s) are outside ` +
      `chat=${chatId.substring(0, 12)} — treating as unmentioned`,
    );
    return false;
  } catch {
    return true;
  }
}

function substituteTargetMatchesMention(target: {
  appId?: string;
  openId?: string;
  userId?: string;
  unionId?: string;
}, mention: MentionIdentity): boolean {
  if (target.appId) return mention.appId === target.appId;
  return Boolean(
    (target.openId && mention.openId === target.openId) ||
    (target.userId && mention.userId === target.userId) ||
    (target.unionId && mention.unionId === target.unionId),
  );
}

// 替身触发只认「发送者本人当场亲手 @」的消息类型：text（纯文本）/ post（富文本）。
// 转发一张卡片（interactive）或合并转发（merge_forward）时，飞书会把被转发内容
// 里原本的接收人 / at-node 继承进这条消息的顶层 mentions —— 那不是发送者真的
// @ 了替身对象（用户实测：卡片里灰色的「发送给:@某某」被当成了真 @，凭空触发替身
// 在话题外回复）。这类消息一律不触发替身，避免转发误触发。
const SUBSTITUTE_TRIGGER_MESSAGE_TYPES = new Set(['text', 'post']);

/** 分身判定用的正文，和轮询同一种写法：富文本按段换行并保留 @ 的名字。
 * 几个入口看到的正文一致，才不会一个认得出前缀、另一个认不出。 */
function personalRoutingText(message: any): string {
  const content = message?.content;
  if ((message?.message_type ?? message?.msg_type) !== 'post' || typeof content !== 'string') {
    return (extractMessageTextForRouting(message) ?? '').trim();
  }
  return nativeRoutingText('post', content, message, parseNativeInboundMentions(message.mentions, content, 'post')).trim();
}

/** 去掉开头的 @。富文本按节点去，不靠名字：@所有人 不在 mentions 里，节点上的名字也可能对不上。 */
function personalGateText(message: any): string {
  const isPost = (message?.message_type ?? message?.msg_type) === 'post';
  const content = (isPost ? postWithoutOpeningMentions(message.content) : undefined) ?? message?.content;
  const routed = personalRoutingText({ ...message, content });
  const broadcasts = substituteMentionIdentities(message).filter(isBroadcastMentionEntry);
  // Only pre-strip broadcasts here; all other names retain stripLeadingMentions'
  // established WS behavior. Known broadcast tokens work even without a row.
  const withoutBroadcasts = stripLeadingMentionNames(routed, broadcasts);
  return stripLeadingMentions(withoutBroadcasts, message?.mentions ?? []).trim();
}

/** 消息开头 @ 的是不是机主和本 Bot 以外的人。 */
function opensToSomebodyElse(larkAppId: string, cfg: EffectiveSubstituteMode, message: any): boolean {
  const isPost = (message.message_type ?? message.msg_type) === 'post';
  return addressesSomebodyElse({
    text: personalRoutingText(message), mentions: substituteMentionIdentities(message),
    ...(isPost ? { postContent: message.content } : {}),
  }, mention => cfg.targets.some(target => substituteTargetMatchesMention(target, mention))
    || mentionsThisBot(larkAppId, { mentions: [mention] }));
}

function mentionsThisBot(larkAppId: string, message: any): boolean {
  try { return messageMentionsBot(message, larkAppId, getBot(larkAppId).botOpenId); } catch { return false; }
}

/** 机主带触发前缀的群提问：不 @ 自己也是在问分身，不受 requireMention 约束。
 * 开头 @ 了别人是在对那个人说话，转发来的不是机主在提问，都不算；没有入口能代答时也不算，照旧走普通路由。 */
function isOwnerGroupQuestion(
  larkAppId: string, cfg: EffectiveSubstituteMode | undefined, message: any, sender: any,
): boolean {
  const personal = cfg?.personalSubstitute;
  return !!personal && message?.chat_type === 'group'
    && SUBSTITUTE_TRIGGER_MESSAGE_TYPES.has(message.message_type ?? message.msg_type)
    && personalSubstituteInboundRoute(personal, 'group') !== 'unavailable'
    && !message.upper_message_id
    && !!matchOwnerGroupQuestion(cfg, {
      openId: sender?.sender_id?.open_id, userId: sender?.sender_id?.user_id,
      unionId: sender?.sender_id?.union_id, senderType: sender?.sender_type,
    }, personalGateText(message))
    && !opensToSomebodyElse(larkAppId, cfg, message);
}

function isCardEnvelope(message: any): boolean {
  const type = message?.message_type ?? message?.msg_type;
  return type === 'interactive' || type === 'nonsupport';
}

function hasOwnerReceipt(appId: string, message: any): boolean {
  return isPersonalSubstituteOwnerMessage(appId, message.chat_id, message.message_id)
    || (!!message.open_message_id && isPersonalSubstituteOwnerMessage(appId, message.chat_id, message.open_message_id));
}

// Screen before human-input capture, listeners and thread continuation. Keep
// ordinary WS admission synchronous. Only a pending card in this owner's chat
// can require a readback, and only the exact provider row is evidence.
function personalCardEcho(appId: string, data: any): boolean | Promise<boolean> {
  const { message, sender } = data?.message ? data : data?.event ?? {};
  if (!isCardEnvelope(message) || sender?.sender_type !== 'user') return false;
  if (hasOwnerReceipt(appId, message)) return true;
  const status = personalCardEchoStatus(appId, message, sender);
  if (!status || status === 'match' || !message.message_id) return status === 'match';
  return (async () => {
    try {
      const detail = await getMessageDetail(appId, message.message_id, { userCardContent: true, timeoutMs: 3000 });
      const row = selectExactReadbackMessage(detail, message.message_id);
      if (row && !row.deleted && (!row.chat_id || row.chat_id === message.chat_id) && isCardEnvelope(row)
        && personalCardEchoStatus(appId, { ...message, content: row.body?.content ?? row.content }, sender) === 'match') return true;
    } catch { /* A placeholder or failed lookup is never enough to swallow a human card. */ }
    if (status.pending.length) {
      if (hasOwnerReceipt(appId, message)) return true;
      await Promise.all(status.pending);
    }
    return hasOwnerReceipt(appId, message);
  })();
}

// A native signature @ also addresses the ordinary Bot. The receive event
// can beat the send receipt, so reconstruct the signed suffix before routing.
function isPersonalReplyEcho(larkAppId: string, message: any, sender: any): boolean {
  const msgType = message.message_type ?? message.msg_type;
  if ((msgType !== 'post' && msgType !== 'text' && !isCardEnvelope(message)) || sender?.sender_type !== 'user') return false;
  // Provider IDs remain authoritative after a mode or owner change.
  if (hasOwnerReceipt(larkAppId, message)) return true;
  // The exact pre-POST body closes the race before that ID is persisted, including
  // the oversized raw-text fallback. Only rich posts need signature reconstruction.
  if (isPersonalSubstituteOwnerOutboundEcho(larkAppId, message, sender)) return true;
  if (msgType !== 'post') return false;
  const mode = resolveEffectiveSubstituteMode(larkAppId);
  if (!mode?.personalSubstitute) return false;
  const identity = {
    openId: sender.sender_id?.open_id, unionId: sender.sender_id?.union_id,
    userId: sender.sender_id?.user_id, senderType: sender.sender_type,
  };
  if (!isPersonalSubstituteOwnerSender(mode, identity)) return false;
  const { botOpenId: self, botName } = getBot(larkAppId);
  try {
    const body = resolvePostBody(JSON.parse(message.content));
    for (const row of body.content) {
      if (!Array.isArray(row)) continue;
      for (const [i, node] of row.entries()) {
        if (node?.tag !== 'at') continue;
        const id = node.user_id;
        const isSelf = id === larkAppId || (self && (id === self || message.mentions?.some(
          (m: any) => m.key === id && mentionOpenId(m) === self)));
        if (!isSelf) continue;
        row[i] = { tag: 'text', text: '@{{bot}}' };
      }
    }
    // Preserve row boundaries (including empty signature lines) and link
    // destinations without changing ordinary command/mention routing.
    const text = body.content.map(row => extractPostListenerText({ content: [row] }) || ' ').join('\n');
    if (isSignedPersonalSubstituteMessage(mode, identity, text)) return true;
    // The sender falls back to a literal bot name when no scoped ID is known.
    return !!mode.personalSubstitute.ownerSendSignature?.includes('@{{bot}}')
      && isSignedPersonalSubstituteMessage(mode, identity, text.replaceAll('@' + (botName || 'bot'), '@{{bot}}'));
  } catch { return false; }
}

function shouldSilenceSubstituteMention(larkAppId: string, data: any): boolean {
  const bot = getBot(larkAppId);
  const cfg = resolveEffectiveSubstituteMode(larkAppId);
  if (!cfg?.enabled || (!cfg.ignoreMentionsBetweenTargets && !cfg.ignoredSenderOpenIds?.length)) return false;
  const { sender, message } = data;
  if (message.chat_type !== 'group' || sender?.sender_type !== 'user'
      || !SUBSTITUTE_TRIGGER_MESSAGE_TYPES.has(message.message_type ?? message.msg_type)
      || !isSubstituteAllowedChat(cfg, message.chat_id)
      || messageMentionsBot(message, larkAppId, bot.botOpenId)) return false;

  const id = sender.sender_id;
  const author = { openId: id?.open_id, userId: id?.user_id, unionId: id?.union_id };
  const isListedSender = author.openId && cfg.ignoredSenderOpenIds?.includes(author.openId);
  const matchesAuthor = (target: SubstituteModeConfig['targets'][number]) =>
    !target.appId && substituteTargetMatchesMention(target, author);
  const isMutualSender = cfg.ignoreMentionsBetweenTargets && cfg.targets.some(matchesAuthor);
  if (!isListedSender && !isMutualSender) return false;

  const text = extractMessageTextForRouting(message);
  if (text && stripLeadingMentions(text.trim(), message.mentions ?? []).trim().startsWith('/')) return false;
  const mentions = substituteMentionIdentities(message);
  if (isListedSender && mentions.some(mention => cfg.targets.some(target => substituteTargetMatchesMention(target, mention)))) {
    return true;
  }
  if (!isMutualSender || !mentions.length) return false;
  const peers = cfg.targets.filter(target => !target.appId && !matchesAuthor(target));
  return mentions.every(mention => peers.some(peer => substituteTargetMatchesMention(peer, mention)));
}

export async function shouldSilenceSubstituteHistoryMessage(larkAppId: string, chatId: string, message: any): Promise<boolean> {
  const data = larkReceiveEventFromHistoryMessage(message, chatId);
  if (isCardEnvelope(data.message)) return personalCardEcho(larkAppId, data);
  const bot = getBot(larkAppId);
  const cfg = resolveEffectiveSubstituteMode(larkAppId);
  if (!cfg?.enabled || (!cfg.ignoreMentionsBetweenTargets && !cfg.ignoredSenderOpenIds?.length)) return false;
  if (data.sender.sender_type !== 'user' || !isSubstituteAllowedChat(cfg, chatId)
      || !SUBSTITUTE_TRIGGER_MESSAGE_TYPES.has(data.message.message_type)
      || messageMentionsBot(data.message, larkAppId, bot.botOpenId)) return false;
  const mentions = substituteMentionIdentities(data.message);
  if (!mentions.length) return false;
  // History normally supplies only the sender's Open ID. Hand-written targets
  // may have only a Union ID; read the sender of this exact message in that case.
  if (cfg.ignoreMentionsBetweenTargets && cfg.targets.some(t => !t.openId && t.unionId)
      && !cfg.targets.some(t => t.openId && t.openId === data.sender.sender_id.open_id)
      && mentions.some(m => cfg.targets.some(t => !t.appId && substituteTargetMatchesMention(t, m)))) {
    data.sender.sender_id.union_id = await resolveMessageSenderUnionId(larkAppId, data.message.message_id);
  }
  // A listed sender may mention an app target by its observer-scoped Open ID in history.
  if (cfg.ignoredSenderOpenIds?.includes(data.sender.sender_id.open_id) && cfg.targets.some(target => target.appId)) {
    data.message = await resolveSubstituteAppMentions(larkAppId, data.message);
  }
  return shouldSilenceSubstituteMention(larkAppId, data);
}

export function resolveSubstituteTrigger(
  larkAppId: string,
  message: any,
  cfg: EffectiveSubstituteMode | undefined = resolveEffectiveSubstituteMode(larkAppId),
  sender?: any,
): import('../../types.js').SubstituteTrigger | undefined {
  const mention = resolveSubstituteMention(cfg, message);
  if (!cfg?.personalSubstitute) {
    return mention && matchesSubstituteKeywords(cfg?.keywords, message) ? mention : undefined;
  }
  const chatType = message?.chat_type === 'p2p' ? 'p2p' : message?.chat_type === 'group' ? 'group' : undefined;
  const messageType = message?.message_type ?? message?.msg_type;
  if (!chatType || !SUBSTITUTE_TRIGGER_MESSAGE_TYPES.has(messageType)) return undefined;

  // DM and explicitly mentionless prefix routes use the sole configured human
  // target as canonical policy. App targets never become a DM owner identity.
  const canonicalTarget = personalSubstituteUniqueOwnerTarget(cfg.targets);
  const hasAppTarget = cfg.targets.some(target => target.appId?.trim());
  const target = canonicalTarget
    ?? (hasAppTarget
      ? undefined
      : cfg.targets.find(item => !item.appId && (item.openId || item.userId || item.unionId)));
  if (!target) return undefined;
  const synthetic = (): import('../../types.js').SubstituteTrigger => ({
    target: {
      ...(target.name ? { name: target.name } : {}),
      ...(target.openId ? { openId: target.openId } : {}),
      ...(target.userId ? { userId: target.userId } : {}),
      ...(target.unionId ? { unionId: target.unionId } : {}),
    },
    disclosure: cfg.disclosure ?? 'prefix',
  });
  const text = personalGateText(message);
  const ownerBang = chatType === 'group' && matchOwnerBang(cfg, message.chat_id, {
    senderType: sender?.sender_type, openId: sender?.sender_id?.open_id,
  }, text);
  const directBotMention = mentionsThisBot(larkAppId, message);
  const candidate = mention ?? ((ownerBang || chatType === 'p2p' || cfg.personalSubstitute.requireMention === false
      // 直接 @ 本 Bot 是在问 Bot 本身。
      || (!directBotMention && isOwnerGroupQuestion(larkAppId, cfg, message, sender)))
    ? synthetic() : undefined);
  if (!candidate) return undefined;
  const addressedElsewhere = chatType === 'group' && opensToSomebodyElse(larkAppId, cfg, message);

  const signatureText = extractPostSignatureText(message) ?? text;
  const senderIdentity = {
    openId: sender?.sender_id?.open_id,
    userId: sender?.sender_id?.user_id,
    unionId: sender?.sender_id?.union_id,
    senderType: sender?.sender_type,
  };
  let stewardSignature: string | undefined;
  try { stewardSignature = getBot(larkAppId).config.steward?.ownerSendSignature; } catch { /* config lookup already gated */ }
  if (chatType === 'group' && !isSubstituteEnabledForChat(larkAppId, message.chat_id)) return undefined;
  const decision = evaluatePersonalSubstituteGate({
    mode: cfg as import('../../core/personal-substitute-runtime.js').EffectivePersonalSubstituteMode,
    chatType,
    chatId: message.chat_id,
    sender: senderIdentity,
    text,
    signatureText,
    targetMentioned: !!mention,
    addressesSomebodyElse: addressedElsewhere,
    now: Date.now(),
    stewardSignature,
    knownOwnerEcho: isPersonalSubstituteOwnerMessage(larkAppId, message.chat_id, message.message_id),
    hasAttachments: /["']tag["']\s*:\s*["'](?:img|file|media)["']/.test(String(message.content ?? '')),
  });
  if (!decision.ok) return undefined;
  return {
    ...candidate,
    promptText: decision.promptText,
    customPrompt: decision.customPrompt,
    personalSubstitute: true,
    personalEvidence: {
      ...(decision.ownerBang && { ownerBang: true as const }),
      chatType,
      targetMentioned: !!mention,
      addressesSomebodyElse: addressedElsewhere,
      messageId: message.message_id,
      sender: senderIdentity,
      gateText: text,
      ...(/["']tag["']\s*:\s*["'](?:img|file|media)["']/.test(String(message.content ?? '')) ? { hasAttachments: true } : {}),
    },
    ownerPolicy: {
      personal: true,
      transport: cfg.personalSubstitute.transport ?? 'plugin',
      personalOwner: {
        ...(target.openId ? { openId: target.openId } : {}),
        ...(target.unionId ? { unionId: target.unionId } : {}),
      },
      ...(cfg.ownerSendSignature !== undefined ? { ownerSendSignature: cfg.ownerSendSignature } : {}),
    },
  };
}

// Keep the raw @target candidate separate: hard-off gates must also suppress
// messages that miss keywords, or relaxed mention policies can pick them up.
function resolveSubstituteMention(
  cfg: SubstituteModeConfig | undefined,
  message: any,
  botTargetsOnly = false,
): import('../../types.js').SubstituteTrigger | undefined {
  if (!cfg?.enabled || !cfg.targets?.length) return undefined;
  const messageType = message?.message_type ?? message?.msg_type;
  if (!SUBSTITUTE_TRIGGER_MESSAGE_TYPES.has(messageType)) return undefined;
  const mentions = substituteMentionIdentities(message);
  for (const mention of mentions) {
    const target = cfg.targets.find(t =>
      (!botTargetsOnly || !!t.appId)
      && substituteTargetMatchesMention(t, mention));
    if (!target) continue;
    return {
      target: {
        name: target.name,
        ...(target.appId ? { appId: target.appId } : {}),
        openId: target.openId,
        userId: target.userId,
        unionId: target.unionId,
      },
      observedMention: {
        name: mention.name,
        ...(mention.appId ? { appId: mention.appId } : {}),
        openId: mention.openId,
        userId: mention.userId,
        unionId: mention.unionId,
      },
      disclosure: cfg.disclosure ?? 'prefix',
    };
  }
  return undefined;
}

/** 没有 @ 替身对象也会按分身提问处理的群消息：机主口令、机主带前缀的提问，或同时关掉“必须 @”和前缀后的任意消息。
 * 同时直接 @ 了本 bot 时按普通提问处理；关掉“必须 @”后，带前缀的提问仍归分身。 */
function mentionlessSubstituteCandidates(
  larkAppId: string, cfg: EffectiveSubstituteMode | undefined, message: any, chatId: string, sender: any,
): { ownerBang: boolean; ownerQuestion: boolean; unprefixed: boolean } {
  const personal = cfg?.personalSubstitute;
  if (!personal || message?.chat_type !== 'group' || !SUBSTITUTE_TRIGGER_MESSAGE_TYPES.has(message.message_type ?? message.msg_type)
      || resolveSubstituteMention(cfg, message)) return { ownerBang: false, ownerQuestion: false, unprefixed: false };
  return {
    ownerBang: !!personal.ownerBangChats?.length && !!matchOwnerBang(
      cfg, chatId, { senderType: sender?.sender_type, openId: sender?.sender_id?.open_id }, personalGateText(message)),
    ownerQuestion: isOwnerGroupQuestion(larkAppId, cfg, message, sender),
    // Explicitly disabling both @mention and prefix requirements makes every
    // supported group message an intent candidate. Mentionless routing always
    // uses the canonical human target: app-only target lists cannot synthesize a
    // turn and must not silence normal Bot.
    unprefixed: cfg.targets.some(target => !target.appId && !!(target.openId || target.userId || target.unionId))
      && isUnprefixedMentionlessCandidate(personal),
  };
}

/** 群里给分身的提问由插件接收，Bot 长连接入口让路。 */
function pluginReadsSubstituteGroups(personal: NonNullable<EffectiveSubstituteMode['personalSubstitute']> | undefined): boolean {
  return personal?.transport === 'platform' && personalSubstituteInboundRoute(personal, 'group') === 'plugin';
}

function isSubstituteExcludedChat(cfg: { excludedChats?: string[] } | undefined, chatId: string): boolean {
  return cfg?.excludedChats?.includes(chatId) ?? false;
}

function isSubstituteAllowedChat(cfg: {
  chats?: string[];
  excludedChats?: string[];
} | undefined, chatId: string): boolean {
  // 黑名单先判且 deny-wins：命中即整段替身触发块短路（连带跳过其后的运行态
  // 开关 isSubstituteEnabledForChat），因此配置黑名单 = 硬关闭，/substitute on
  // 也翻不回来。对普通群与话题群一视同仁，与白名单同层。
  if (isSubstituteExcludedChat(cfg, chatId)) return false;
  if (!cfg?.chats?.length) return true;
  return cfg.chats.includes(chatId);
}

/** App ID targets only match after REST maps the event's observer open_ids.
 *  Look them up wherever an open_id target would reach a substitute gate:
 *  the excluded / per-chat off / keyword-miss hard drops, or a trigger. */
function needsSubstituteAppLookup(
  larkAppId: string,
  cfg: SubstituteModeConfig,
  message: any,
  explicitlyMentionedThisBot: boolean,
  botSender: boolean,
): boolean {
  const chatId = message.chat_id;
  if (isSubstituteExcludedChat(cfg, chatId)) return !explicitlyMentionedThisBot;
  const keywordsHit = matchesSubstituteKeywords(cfg.keywords, message);
  if (!isSubstituteAllowedChat(cfg, chatId)) return !explicitlyMentionedThisBot && !keywordsHit;
  if (!explicitlyMentionedThisBot) return true;
  // Bot senders that @ this bot keep the ordinary bot-to-bot path.
  return !botSender && keywordsHit && isSubstituteEnabledForChat(larkAppId, chatId);
}

type SubstituteMessageRouteInput = {
  larkAppId: string;
  message: any;
  chatType: string;
};

type SubstituteMessageRoute =
  | { kind: 'skip' }
  | { kind: 'drop'; reason: string }
  | { kind: 'trigger'; trigger: import('../../types.js').SubstituteTrigger; chatMode: 'group' | 'topic' };

/** Bot senders that did not @ this bot, App ID targets only. Gates and their
 *  order mirror the human path: excluded, per-chat off and keyword-miss drops
 *  come before the slash exemption, the allowlist and the chat mode. Only the
 *  chat mode needs I/O, so the queue re-runs this before delivery. */
function decideSubstituteMessageRoute(
  input: SubstituteMessageRouteInput,
  chatMode?: string,
): SubstituteMessageRoute | { kind: 'needs-chat-mode' } {
  const { larkAppId, message } = input;
  const chatId = message.chat_id;
  const cfg = resolveEffectiveSubstituteMode(larkAppId);
  if (cfg?.personalSubstitute) return { kind: 'skip' };
  const mention = input.chatType === 'group' ? resolveSubstituteMention(cfg, message, true) : undefined;
  if (!cfg || !mention) return { kind: 'skip' };
  if (isSubstituteExcludedChat(cfg, chatId)) return { kind: 'drop', reason: 'excluded chat' };
  const allowed = isSubstituteAllowedChat(cfg, chatId);
  if (allowed && !isSubstituteEnabledForChat(larkAppId, chatId)) return { kind: 'drop', reason: 'per-chat off' };
  const rawText = extractMessageTextForRouting(message);
  const stripped = rawText ? stripLeadingMentions(rawText.trim(), message.mentions ?? []).trim() : '';
  if (stripped.startsWith('/')) return { kind: 'skip' };
  if (!matchesSubstituteKeywords(cfg.keywords, message)) return { kind: 'drop', reason: 'keyword miss' };
  if (!allowed) return { kind: 'skip' };
  if (chatMode === undefined) return { kind: 'needs-chat-mode' };
  if (chatMode !== 'group' && chatMode !== 'topic') return { kind: 'skip' };
  return { kind: 'trigger', trigger: mention, chatMode };
}

async function resolveSubstituteMessageRoute(
  input: SubstituteMessageRouteInput,
  chatModeAttempt?: ChatModeEventAttempt,
): Promise<SubstituteMessageRoute> {
  const route = decideSubstituteMessageRoute(input);
  if (route.kind !== 'needs-chat-mode') return route;
  // Re-run every gate on the config current after the live lookup.
  const mode = await resolveEventChatMode(input.larkAppId, input.message.chat_id, chatModeAttempt);
  const current = decideSubstituteMessageRoute(input, mode);
  return current.kind === 'needs-chat-mode' ? { kind: 'skip' } : current;
}

// ─── Permission gates ────────────────────────────────────────────────────
//
// Two gates:
//   canTalk    — may address the bot in this chat (prompts, thread replies)
//   canOperate — may trigger state-changing actions (card buttons, daemon
//                slash commands like /cd /restart /close /oncall)
//
// Non-oncall chats: both fall back to the bot's allowedUsers.
// Oncall-bound chats for the receiving bot: talking is open to everyone in the
// group; operating still requires allowedUsers (single source of truth — no
// per-chat owners).
//
// Oncall talk access is bot-scoped. Binding Bot A to a chat does not relax talk
// access for sibling Bot B in the same deployment; Bot B must bind the same chat
// itself, or continue using its own allowedUsers/chatGrants/globalGrants.

/** 会话类型（与 daemon / DaemonSession 的 chatType 同域）。p2pOpen 腿据此判定。 */
export type ChatKind = 'group' | 'p2p';

/**
 * 全部 talk 放行源的**运行时**枚举（TalkReason 由它派生）。
 *
 * 之所以是数组而不是纯 type：`test/bot-talk-parity.test.ts` 按它逐条核对
 * 「这条腿对人和对 bot 分别是什么行为」，少一格就红。tsconfig 的 include 只有
 * `src/**`，测试不过 tsc——纯类型层的穷尽约束在这里执行不了，必须落到运行时。
 *
 * 新增一条 talk 源时：改 evaluateTalk（人/bot 同时生效）+ 在那张表补一格说明，
 * **不要**去 bot 路由闸里加 OR 腿（那正是 allowedChatGroups 漏掉的老路）。
 */
export const TALK_REASONS = [
  'allowedUser',
  'oncall',
  'peer',
  'sameOwnerBot',
  'federatedSameOwnerBot',
  'teamBot',
  'teamMember',
  'allowedChatGroup',
  'groupFreeTalk',
  'open',
  'chatGrant',
  'globalGrant',
  'meetingInviter',
  'p2pOpen',
  'blocked',
  'none',
] as const;

export type TalkReason = typeof TALK_REASONS[number];

export interface TalkEvaluation {
  allowed: boolean;
  reason: TalkReason;
  quotaKey?: string;
  /**
   * **已无生产产出方**（保留字段，待独立 cleanup 一并删）。
   * 历史语义：oncall 腿曾按 messageQuota.defaultLimit 挂 quotaKey，与 chatGrant 共用同一把 chat
   * quotaKey，于是「oncall ∩ 显式不限 chatGrant」需要这个标志告诉额度层**不兜 default**。
   * 现在 oncall 恒不挂 quotaKey（见 oncallTalk），该交集不再存在 —— 唯一产出这个标志的分支已删除，
   * 没有任何代码再把它置为 true。
   */
  explicitGrantOverride?: boolean;
  /**
   * **已无生产产出方**（保留字段，待独立 cleanup 一并删）。
   * 历史语义：oncall 用户同群持有一条**已过期** chatGrant 时给出，透传给 consumeQuota 在同一把额度
   * 锁内原子清「成员+quota+expiry」并回落 oncall default。现在 oncall 恒不挂 quotaKey，该腿不再产生
   * 这个描述符；oncall 群里的过期 chatGrant 记录成为孤儿（该群不读 quotaState/expiry，不影响判定，
   * 群一旦退出 oncall 即由 hasChatGrant 的 grantNotExpired 首条消息拒发 + 自愈清理）。
   * 纯 chatGrant / globalGrant 的过期一直走 grantNotExpired 拒发，与本字段无关。
   */
  expiredGrantCleanup?: { scope: 'chat'; chatId: string; openId: string };
  /**
   * 仅会话群继承腿会给出：这条 chatGrant **实际所在**的 chat（= 出生前那个私聊），
   * 与本次判定的 chatId（会话群）不是同一个。额度耗尽后的 revoke 必须落在它上面，
   * 否则会去删一条会话群上根本不存在的授权 —— 撤销静默失效、硬上限形同虚设。
   */
  grantChatId?: string;
}

export type GrantCommandRestrictionReason = 'chatGrant' | 'globalGrant';

export function grantCommandRestriction(
  larkAppId: string,
  chatId: string | undefined,
  senderOpenId: string | undefined,
  chatType?: ChatKind,
  botSender?: boolean,
): { blocked: boolean; reason?: GrantCommandRestrictionReason } {
  const bot = getBot(larkAppId);
  if (bot.config.restrictGrantCommands !== true) return { blocked: false };
  const ev = botSender
    ? evaluateBotTalk(larkAppId, chatId, senderOpenId)
    : evaluateTalk(larkAppId, chatId, senderOpenId, undefined, undefined, chatType);
  if (ev.reason === 'chatGrant' || ev.reason === 'globalGrant') {
    return { blocked: true, reason: ev.reason };
  }
  return { blocked: false };
}

/** per-chat per-user 授权命中判断（仅用于 canTalk —— 不给管理命令权）。 */
function hasChatGrant(larkAppId: string, chatId: string | undefined, openId: string | undefined): boolean {
  if (!chatId || !openId || !getBot(larkAppId).config.chatGrants?.[chatId]?.includes(openId)) return false;
  return grantNotExpired(larkAppId, 'chat', chatId, openId, chatQuotaKey(chatId, openId));
}

/** 授权 key 既无额度记录也无有效期（永久不限额）。 */
function isUnmeteredGrantKey(larkAppId: string, grantKey: string): boolean {
  return !getBot(larkAppId).config.quotaState?.[grantKey] && getGrantExpiresAt(larkAppId, grantKey) === undefined;
}

interface GlobalGrantCandidate {
  quotaKey: string;
  unmetered: boolean;
}

interface ChatGrantCandidate {
  quotaKey: string;
}

/**
 * per-user 授权的唯一优先级（纯判定）：永久不限额 global → 来源 chat → 有限 global。
 * 候选是否存在、是否过期由调用方实时构造；会话群额外传 originChatId，保证切到
 * 来源 chat 后的扣费与耗尽撤销仍落在来源 DM，而不是新会话群。
 */
function selectGrantTalkByPrecedence(
  globalGrant: GlobalGrantCandidate | undefined,
  chatGrant: ChatGrantCandidate | undefined,
  originChatId?: string,
): TalkEvaluation | undefined {
  if (globalGrant?.unmetered) {
    return { allowed: true, reason: 'globalGrant', quotaKey: globalGrant.quotaKey };
  }
  if (chatGrant) {
    return {
      allowed: true,
      reason: 'chatGrant',
      quotaKey: chatGrant.quotaKey,
      ...(originChatId ? { grantChatId: originChatId } : {}),
    };
  }
  if (globalGrant) return { allowed: true, reason: 'globalGrant', quotaKey: globalGrant.quotaKey };
  return undefined;
}

function currentGlobalGrantCandidate(larkAppId: string, openId: string | undefined): GlobalGrantCandidate | undefined {
  if (!openId || !hasGlobalGrant(larkAppId, openId)) return undefined;
  const quotaKey = globalQuotaKey(openId);
  return { quotaKey, unmetered: isUnmeteredGrantKey(larkAppId, quotaKey) };
}

function currentChatGrantCandidate(
  larkAppId: string, chatId: string | undefined, openId: string | undefined,
): ChatGrantCandidate | undefined {
  if (!chatId || !openId || !hasChatGrant(larkAppId, chatId, openId)) return undefined;
  return { quotaKey: chatQuotaKey(chatId, openId) };
}

/** 全局对话授权命中判断（人/bot 通用，仅用于 canTalk / bot 路由闸 —— 不给管理命令权）。 */
function hasGlobalGrant(larkAppId: string, openId: string | undefined): boolean {
  if (!openId || !getBot(larkAppId).config.globalGrants?.includes(openId)) return false;
  return grantNotExpired(larkAppId, 'global', undefined, openId, globalQuotaKey(openId));
}

/**
 * oncall 群命中的 talk 判定（chat 维度、与发送者无关）——**恒不限额**。
 *
 * `messageQuota.defaultLimit` 的语义是「授权卡/自助申请授权放进来的**访客**默认额度」，
 * oncall 群不读它。历史上曾读过：`2cbc61076`（一个讲「自助授权卡继承 defaultLimit」的
 * commit）顺手把 oncall 从恒不限额改成「配了 defaultLimit 就挂 quotaKey」，commit message
 * 未提及；随后 #768「统一文案」把这个既成事实写进了 dashboard 帮助文案与文档。实际后果：
 *   • oncall 腿排在 peer/teamBot 之前 → 同团队 bot 本该「免 /grant 且不限额」，却被这条
 *     访客额度连带计量，`teamBot` 腿结构上不可达；
 *   • 额度耗尽后 `revokeQuotaGrant` 对 reason='oncall' 是 no-op（无 chatGrant 可删）→
 *     授权并未真被收回，计数器也不会清，于是**每条后续消息都重发一张「额度已用尽」卡**；
 *   • 而恢复手段只有「点名带额度」`/grant @x N`：裸 `/grant` 只写 allowedChatGroups
 *     （同样被 oncall 短路）且不碰 quotaState，owner 反复授权无效。
 * 即「限了额也没法用 /grant 提额」，护栏在 oncall 场景下只会把群锁死，因此不再计量。
 * 访客侧不受影响：chatGrant / globalGrant 腿仍各自挂 quotaKey 并照常消费 defaultLimit。
 */
function oncallTalk(): TalkEvaluation {
  return { allowed: true, reason: 'oncall' };
}

/**
 * 会话群（p2pMode='group' 出生的一人一 bot 群）的 talk 判定 —— 必须排在 oncall 腿之前。
 *
 * 会话群是 bot 为**某一个人的某一次授权**临时开的房间，出生时会顺手写一条 oncall 绑定
 * 来承载 workingDir。若照常走 oncall 腿，那条纯粹为「解目录」而写的绑定就变成了 talk 来源：
 *   • oncall 只看 chatId 不看发送者 → 群里**任何人**（被拉进来的同事）都能免授权发言；
 *   • 未配 messageQuota.defaultLimit → 无 quotaKey → 完全不限额；配了也是**每个新群一份
 *     全新额度**（key 是 chat:<新群>:<user>，与私聊那把 chat:<dm>:<user> 不共享计数）；
 *   • reason 从 chatGrant/globalGrant 变成 oncall → restrictGrantCommands 这道闸静默失效。
 * 一条私聊即可确定性触发，且 oncall 绑定永久留存（onClose 默认 keep）。
 *
 * 因此这里改成：**只有群主（出生时那个 DM 用户）**被放行。chat/global provenance
 * 持久化的是授权来源位置（originChatId），不是终身固定计费 key：每条消息都实时复查
 * 来源 chat 与 global，并与普通会话共用当前优先级；这样后补的永久 global 不会再被
 * 残留 chat 额度盖住，global 撤销后也能回到来源 DM 上仍有效的 chat。其它 reason 仍
 * 沿用出生 verdict；oncall 在会话群里退回它本来的职责：只解析 workingDir。
 *
 * 返回 undefined = 本腿不表态，继续按 evaluateTalk 的其余通用腿判定（但**不再回落 oncall**）。
 */
function evaluateSessionGroupTalk(
  bot: ReturnType<typeof getBot>,
  larkAppId: string,
  chatId: string,
  senderOpenId: string | undefined,
  entry: { ownerOpenId: string; originReason?: string; originQuotaKey?: string; originChatId?: string },
): TalkEvaluation | undefined {
  // 非群主：这一腿不表态，也不会再落到 oncall —— 被拉进来的人要么自己有授权（用自己的
  // quotaKey 走 chatGrant/globalGrant 腿），要么发不了言。
  if (!senderOpenId || senderOpenId !== entry.ownerOpenId) return undefined;

  // 落盘字段按 string 存（避免与 event-dispatcher 形成 import 环），读回来要校验：
  // 认不出的值一律当「没有 provenance」走下面的存量兜底，绝不据此直接放行。
  const reason = (TALK_REASONS as readonly string[]).includes(entry.originReason ?? '')
    ? entry.originReason as TalkReason
    : undefined;
  if (reason === 'chatGrant' || reason === 'globalGrant') {
    // 出生 reason 只证明这条会话群来自 per-user 授权；当前使用哪一条必须按来源 DM
    // 重新判定，不能沿用 originQuotaKey。否则后补永久 global 仍被旧 chat 盖住，或
    // global 耗尽撤销后在新群 chatId 上找不到来源 DM 的有效 chatGrant。
    const originChatId = entry.originChatId;
    if (!originChatId) return undefined;
    const globalGrant = currentGlobalGrantCandidate(larkAppId, senderOpenId);
    const chatGrant = currentChatGrantCandidate(larkAppId, originChatId, senderOpenId);
    return selectGrantTalkByPrecedence(globalGrant, chatGrant, originChatId);
  }
  if (reason && reason !== 'none') {
    // 出生时就不带额度的来源（p2pOpen / open / allowedUser / teamMember …）：沿用原
    // reason 放行、不挂 quotaKey —— 与这个人在私聊里的待遇一字不差，不新增也不收紧。
    return { allowed: true, reason };
  }
  // 存量会话群：provenance 是本次修复才加的字段，升级前出生的条目没有它。回退到旧的
  // oncall 语义，但**只对群主**生效（群里其他人的绕过口子照样堵死），以免升级瞬间把已有
  // 会话群全部打成「无权发言」。oncall 现在恒不限额（见 oncallTalk），故这里也不再计量。
  if (!findOncallChat(larkAppId, chatId)) return undefined;
  return oncallTalk();
}

const expiryCleanupInFlight = new Set<string>();

/**
 * 到期判断是同步安全边界：过期后本条消息立即拒绝；持久化清理由带 observedExpiresAt
 * 条件的原子 RMW 异步完成，避免误删刚续期的授权。
 */
function grantNotExpired(
  larkAppId: string,
  scope: 'chat' | 'global',
  chatId: string | undefined,
  openId: string,
  grantKey: string,
): boolean {
  const expiresAt = getGrantExpiresAt(larkAppId, grantKey);
  if (expiresAt === undefined || Date.now() < expiresAt) return true;
  const cleanupKey = `${larkAppId}:${grantKey}:${expiresAt}`;
  if (!expiryCleanupInFlight.has(cleanupKey)) {
    expiryCleanupInFlight.add(cleanupKey);
    void removeExpiredGrant(larkAppId, scope, chatId, openId, expiresAt)
      .then(result => {
        if (!result.ok) logger.warn(`[grant:${larkAppId}] expiry cleanup failed key=${grantKey} reason=${result.reason}`);
      })
      .catch(err => logger.warn(`[grant:${larkAppId}] expiry cleanup failed key=${grantKey}: ${err}`))
      .finally(() => expiryCleanupInFlight.delete(cleanupKey));
  }
  return false;
}

/** 整群 talk 授权命中判断（裸 `/grant` 写入的 allowedChatGroups）。chat 维度、sender 无关，
 *  与 oncall 同一个安全模型：只放行 canTalk / bot 路由闸，canOperate 绝不读它。 */
function hasAllowedChatGroup(larkAppId: string, chatId: string | undefined): boolean {
  return !!chatId && !!getBot(larkAppId).config.allowedChatGroups?.includes(chatId);
}


export function canTalk(
  larkAppId: string, chatId: string | undefined, senderOpenId: string | undefined,
  senderUnionId?: string, memberUnionId?: string, chatType?: ChatKind,
): boolean {
  return evaluateTalk(larkAppId, chatId, senderOpenId, senderUnionId, memberUnionId, chatType).allowed;
}

/** Re-evaluate a session-group owner on the source DM, never its frozen birth verdict. */
function recoveryTalkContext(
  chatId: string | undefined,
  senderOpenId: string | undefined,
  chatType?: ChatKind,
): { chatId: string | undefined; chatType?: ChatKind } {
  const entry = chatId ? getSessionGroup(chatId) : undefined;
  if (entry && entry.ownerOpenId === senderOpenId) {
    // New entries name the source DM. For a legacy entry without it, an empty
    // chatId deliberately bypasses inherited/oncall talk: global/current-user
    // legs remain usable while source-specific chat grants fail closed.
    return { chatId: entry.originChatId, chatType: entry.originChatId ? 'p2p' : chatType };
  }
  return { chatId, chatType };
}

export interface RecoveryTalkEvaluation {
  verdict: TalkEvaluation;
  sourceChatId: string | undefined;
  sourceChatType: ChatKind | undefined;
}

export function evaluateRecoveryTalk(
  larkAppId: string,
  chatId: string | undefined,
  senderOpenId: string | undefined,
  senderUnionId?: string,
  memberUnionId?: string,
  chatType?: ChatKind,
): RecoveryTalkEvaluation {
  const source = recoveryTalkContext(chatId, senderOpenId, chatType);
  return {
    verdict: evaluateTalk(larkAppId, source.chatId, senderOpenId, senderUnionId, memberUnionId, source.chatType),
    sourceChatId: source.chatId,
    sourceChatType: source.chatType,
  };
}

function recoveryTalkAdmission(
  larkAppId: string,
  chatId: string | undefined,
  senderOpenId: string | undefined,
  senderUnionId?: string,
  memberUnionId?: string,
  chatType?: ChatKind,
): boolean {
  return evaluateRecoveryTalk(larkAppId, chatId, senderOpenId, senderUnionId, memberUnionId, chatType).verdict.allowed;
}

/** Full live human /login admission, including grant-only command revocation. */
export function loginRecoveryStillAllowed(
  larkAppId: string,
  chatId: string | undefined,
  senderOpenId: string | undefined,
  chatType?: ChatKind,
): boolean {
  const source = recoveryTalkContext(chatId, senderOpenId, chatType);
  return canTalk(larkAppId, source.chatId, senderOpenId, undefined, undefined, source.chatType)
    && !grantCommandRestriction(larkAppId, source.chatId, senderOpenId, source.chatType).blocked;
}

// Feed/login recovery must use this exact policy without importing the whole
// dispatcher through their own module graphs. Registration is fail-closed by
// default and completes before any external event can be admitted.
registerRecoveryTalkAdmission(recoveryTalkAdmission);

/**
 * @param senderUnionId  BOT-trust union（teamBot 腿）——调用方必须已按 sender_type
 *   锁定为「飞书盖章的 bot 发送方」（daemon 的 teamTrustUnionId），否则恶意成员把
 *   真人 union 报成 bot 就能让真人继承 bot 信任。
 * @param memberUnionId  发送方 union（teamMember 腿）——可为真人 union（未锁 bot）。
 *   授 talk、不授 operate，要求 union 与本 bot 同属一个平台团队（memberUnionIds
 *   来自平台鉴权的团队成员，非机器自报），不限 chat，故喂真人 union 是安全的。
 * @param chatType  当前会话类型。**仅 p2pOpen 腿读它**；省略时该腿不生效（fail-closed），
 *   所以拿不到 chatType 的调用点保持原语义、不会误放行。
 * @param senderAppId 飞书盖章的 bot sender app_id。只有 bot 消息入口可传；
 *   external roster 必须同时匹配 union + appId，真人卡片/Dashboard 调用保持 undefined。
 */
export function evaluateTalk(
  larkAppId: string, chatId: string | undefined, senderOpenId: string | undefined,
  senderUnionId?: string, memberUnionId?: string, chatType?: ChatKind, senderAppId?: string,
  botSender?: boolean,
): TalkEvaluation {
  const bot = getBot(larkAppId);
  // allowedChatGroups 是"talk-open 的 chat_id 列表"：当前消息来自其中之一即放行（仅 canTalk）。
  // 成员关系隐含在"能在该 chat 发言"里 —— 退群者发不了言自动失权，新人进群即生效，无需成员快照。
  const allowedUsers = bot.resolvedAllowedUsers;
  if (senderOpenId && allowedUsers.includes(senderOpenId)) return { allowed: true, reason: 'allowedUser' };
  // blockedUsers 黑名单否决腿（P1c）：纯增量、sender open_id 维度，排在 allowedUser
  // 命中之后（管理员即使被误写进黑名单也仍放行，双保险——写入口 setBotBlockedUsers
  // 已挡住 owner/管理员）、其余所有放行腿（会话群/oncall/peer/teamBot/teamMember/
  // allowedChatGroup/p2pOpen/open/chatGrant/globalGrant）之前——黑名单不依赖限制态，
  // open 模式下同样生效。被黑用户静默处理：不弹授权申请卡（见
  // maybeSendGrantRequestCard / requestGrantForAskClicker）。
  if (senderOpenId && bot.resolvedBlockedUsers.includes(senderOpenId)) {
    return { allowed: false, reason: 'blocked' };
  }
  if (canInviterTalkToMeeting({ dataDir: config.session.dataDir, agentAppId: larkAppId,
    chatId, openId: senderOpenId, unionId: memberUnionId,
    isBlockedFor: (appId, openId) => getBot(appId).resolvedBlockedUsers.includes(openId),
    policyFor: appId => { const cfg = getBot(appId).config; return cfg.apiOnly || cfg.vcMeetingAgent?.enabled === false ? undefined : cfg.vcMeetingAgent; },
  })) return { allowed: true, reason: 'meetingInviter' };
  // 会话群专用腿，**必须排在 oncall 之前**：会话群里的 oncall 绑定只是出生时为了
  // 承载 workingDir 写下的，不能当作 talk 来源（详见 evaluateSessionGroupTalk）。
  // 命中会话群时无论表不表态，都不再回落 oncall 腿。
  const sessionGroup = chatId ? getSessionGroup(chatId) : undefined;
  if (sessionGroup) {
    const inherited = evaluateSessionGroupTalk(bot, larkAppId, chatId!, senderOpenId, sessionGroup);
    if (inherited) return inherited;
  } else if (chatId && findOncallChat(larkAppId, chatId)) {
    // Oncall 群命中：**恒不限额**，不读 messageQuota.defaultLimit（那是访客授权额度，
    // 详见 oncallTalk 的病史说明）。
    return oncallTalk();
  }
  if (isKnownPeerBot(config.session.dataDir, larkAppId, senderOpenId)) return { allowed: true, reason: 'peer' };
  // 同一 owner 的同机 Bot（与 canOperate 同一判据 isTrustedSameOwnerSiblingBot：union_id 精确
  // 对上本机 bots.json 的兄弟应用、对方管理员都是本 bot 管理员、受 trustSameOwnerBots 开关控制）。
  // 它能对本 bot 执行管理命令，对话却要等 cross-ref 学到它：免 @ 的话题种子（autoStartOnNewTopic）
  // 那条分支没有冷启动自愈，以前只能靠 create-group 预写的两两本群授权，没有就误弹授权卡。
  // 只认 bot-locked 的 senderUnionId（与下面 teamBot 腿同一契约），人侧调用点恒不传，不限额。
  if (isTrustedSameOwnerSiblingBot(config.session.dataDir, larkAppId, senderUnionId)) {
    return { allowed: true, reason: 'sameOwnerBot' };
  }
  if (bot.config.trustSameOwnerBots !== false && trustsFederatedSameOwnerBot(
    config.session.dataDir, larkAppId, bot.config.allowedUsers, senderUnionId,
  )) return { allowed: true, reason: 'federatedSameOwnerBot' };
  // 跨部署团队 peer bot（旧版联邦学来的 union_id / 平台 roster 下发的 union_id）——
  // 与 isKnownPeerBot 兄弟 bot 对等的 talk 放行。没有这一腿，外部 bot 闸门
  //（isTrustedTeamBotSender）放进来的团队 bot 消息会在 enforceMessageQuotaForCliInput
  // 的 evaluateTalk 复查处被静默丢弃（受限 bot 上 #332 的端到端断点）。仅认租户
  // 稳定 union_id（bot 专属，人不会进这两张表），不看 chatId，不授 operate。
  // 平台 roster 腿按接收 bot 收窄（同队或同机），不是「本机任一团队里有它」——
  // 否则 owner 在 A 队的另一台机器上的 bot，能驱动只在 B 队的本 bot。
  if (senderUnionId && (isTeamBot(config.session.dataDir, senderUnionId) || isPlatformTeamBotTrustedForReceiver(config.session.dataDir, larkAppId, senderUnionId, senderAppId))) {
    return { allowed: true, reason: 'teamBot' };
  }
  // 平台团队成员（人）：发送者 union_id 与本 bot 同属某平台团队 → talk 免 grant，
  // 不限群（手动建群 / 原生 /invite 拉的群同样生效，不再要求群 ∈ 平台登记的
  // groupChatIds）。作用域锚在「团队共属」：本 bot ∈ team.bots ∧ 发送者 ∈ 同队
  // memberUnionIds（isPlatformTeamMember 要求同一 team 同时成立），跨团队不泄漏。
  // 只放 talk：canOperate 不引这一腿，/restart 等仍限 allowedUsers。
  if (memberUnionId && isPlatformTeamMember(config.session.dataDir, larkAppId, memberUnionId)) {
    return { allowed: true, reason: 'teamMember' };
  }
  if (hasAllowedChatGroup(larkAppId, chatId)) return { allowed: true, reason: 'allowedChatGroup' };

  // 群聊自由对话（groupChatPolicy / chatGroupChatPolicies）：仅在普通群和话题群生效
  // （chatType === 'group' 且非会话群 !sessionGroup），按真人 vs 其他智能体独立控制；
  // 排在 blocked 否决之后、chatGrant/globalGrant 之前——不耗个人额度、不授 canOperate、
  // 绝不影响私聊（chatType 省略或 'p2p' 时 fail-closed）与特殊会话群。
  if (chatType === 'group' && chatId && !sessionGroup) {
    const groupPolicy = resolveGroupChatPolicy(bot.config, chatId);
    const hasVerifiedBotId = botSender !== true
      || (typeof senderOpenId === 'string' && senderOpenId.trim().startsWith('ou_'))
      || (typeof senderAppId === 'string' && senderAppId.trim().startsWith('cli_') && senderAppId.trim() !== larkAppId)
      || (typeof senderUnionId === 'string' && senderUnionId.trim().startsWith('on_'));
    const freeTalkOpen = botSender === true
      ? (groupPolicy.bots.effective === 'open' && hasVerifiedBotId)
      : groupPolicy.humans.effective === 'open';
    if (freeTalkOpen) return { allowed: true, reason: 'groupFreeTalk' };
  }

  // p2pOpen：私聊维度的 talk-open，与 oncall（群维度）同一个安全模型——放行 canTalk，
  // canOperate 一行不读它（管理仍限 allowedUsers）。谁能私聊由飞书应用「可用范围」控制。
  // chatType 省略 → 该腿不生效（fail-closed），未接入 chatType 的调用点语义不变。
  if (chatType === 'p2p' && bot.config.p2pOpen === true) return { allowed: true, reason: 'p2pOpen' };

  // globalGrants 与 allowedChatGroups 同样确立"有白名单"语义：只配 globalGrants 也算限制态，
  // 不能 fall through 到"全开放"。用原始配置判定（见 botHasConfiguredAllowlist）：配了 owner
  // 但解析失败时也保持限制态, 不 fail-open。
  if (!botHasConfiguredAllowlist(bot)) return { allowed: true, reason: 'open' };

  // 不限额、不过期的全局对话授权优先于有额度的本群授权：否则旧的本群额度会盖住 owner
  // 给的永久全局授权，额度用完即拒消息并撤销（跨机 bot 互聊场景）。有限额的全局授权维持原位。
  // 永久 global 已胜出不读 chat：既不触发其过期清理，也保持“本群授权不删不改”。
  const globalGrant = currentGlobalGrantCandidate(larkAppId, senderOpenId);
  const chatGrant = globalGrant?.unmetered
    ? undefined
    : currentChatGrantCandidate(larkAppId, chatId, senderOpenId);
  return selectGrantTalkByPrecedence(globalGrant, chatGrant) ?? { allowed: false, reason: 'none' };
}


/**
 * defaultOncall 自动绑定必须在 talk 判定（evaluateTalk / evaluateBotTalk）之前完成：
 * 已开 defaultOncall 的群，绑定是「首条被观察到的消息」时懒写入的；若先判权限，
 * oncallChats 里还没有该 chat → 判无权限 → 误弹自助授权申请卡。
 *
 * 人、bot 两条路径都要调：新拉的告警群里第一个开口的常常是外部告警 bot，
 * 只在人路径绑定会让它的首条 @ 必弹授权卡（oncall 群对 bot 本应直接放行）。
 * 绑定是 chat 维度的策略、与 sender 无关；ensureDefaultOncallBound 自带
 * fast-path 短路且 idempotent，失败只记日志、不阻断后续判定。
 */
async function bindDefaultOncallBeforeTalk(
  larkAppId: string, chatId: string, chatType: ChatKind,
): Promise<void> {
  await ensureDefaultOncallBound(larkAppId, chatId, chatType).catch(err =>
    logger.warn(`[oncall:${larkAppId}] pre-permission auto-bind failed for ${chatId.substring(0, 12)}: ${err}`),
  );
}
/**
 * BOT 发送方的 talk 判定 —— bot 路由闸（外部 bot @ 本 bot）的**唯一**入口。
 *
 * = 人侧 evaluateTalk 的完整模型 ＋ 一条 bot 专属腿。历史上 bot 侧手抄了一份
 * talk 源子集（oncall / peer / teamBot / chatGrant / globalGrant 的 OR 链），
 * 于是每加一条新 talk 源就漏一次、复发一次同类 bug：oncall 漏过一次、开放模式
 * 漏过一次、allowedChatGroups 又漏一次（owner 整群 `/grant` 后真人能说话、外部 bot
 * 一 @ 仍弹授权卡）。收敛成单一谓词后，**新增 talk 源只需改 evaluateTalk**；
 * test/bot-talk-parity.test.ts 按 TALK_REASONS 逐条盯着这条约束。
 *
 * 与人侧仅有的两条差异，都是刻意的，改动前先读：
 *
 *  1. `isTrustedTeamBotSender`（+，bot 才有）：其中真正额外放行的是**团队拉群**那条腿
 *     ——本群是团队拉群（团队掌控成员）→ 说话的 botmux bot 即视为背书队友，首次接触
 *     也放行，与 oncall 群豁免同构。chat 维度、不看 union，覆盖 sender 事件没带
 *     `union_id` 的情况（此时 gate 前那次 `recordTeamBot` 被 `senderUnionId &&` 短路，
 *     evaluateTalk 的 teamBot 腿必然落空）。**这条不能下沉进 evaluateTalk**：那是人/bot
 *     共用的，加进去等于团队群里任何真人都自动过 canTalk，绕开 teamMember 腿的成员校验
 *     （isPlatformTeamMember 要求 union 与本 bot 同属一个平台团队）。它另外两条 union 锚定
 *     的腿与 evaluateTalk 的 teamBot 腿重合，留着是为了让「bot 团队信任」只有一处定义。
 *
 *  2. `p2pOpen`（−）：不传 chatType → 该腿 fail-closed 不生效。飞书里 bot 之间不存在
 *     私聊，开着只是白扩边界。
 *
 * @param senderUnionId 必须是飞书盖章的 bot 发送方 union（`sender_type ∈ app|bot`），
 *   与 evaluateTalk 的 bot-trust 腿同一契约。真人 union 走 memberUnionId，本函数恒不传。
 * @param senderAppId 同一事件中飞书盖章的 bot sender app_id；external roster 需要它与
 *   union 一起和名册条目配对，缺失或错配时 union 腿 fail-closed（团队群 chat 腿不受影响）。
 */
export function evaluateBotTalk(
  larkAppId: string,
  chatId: string | undefined,
  senderOpenId: string | undefined,
  senderUnionId?: string,
  senderAppId?: string,
): TalkEvaluation {
  // 飞书里 bot 之间不存在私聊，chatType 固定传 'group'：p2pOpen 腿只认 'p2p' 故仍 fail-closed，
  // 同时 botSender=true 让 groupFreeTalk 仅按 policy.bots 判定，不与真人 policy.humans 混用。
  const ev = evaluateTalk(larkAppId, chatId, senderOpenId, senderUnionId, undefined, 'group', senderAppId, true);
  if (ev.allowed) return ev;
  // 黑名单否决不可被 bot 独有的团队拉群 chat 维度腿复活：被黑 bot 即使出现在团队
  // 拉群里也照样拒绝（人侧 evaluateTalk 已挡 union 腿，这里挡 chat 腿）。
  if (ev.reason === 'blocked') return ev;
  return isTrustedTeamBotSender(config.session.dataDir, larkAppId, chatId, senderUnionId, senderAppId)
    ? { allowed: true, reason: 'teamBot' }
    : ev;
}

/** ask 答复者身份上下文（文字作答路径带，卡片点击路径不带）。与 ask-broker 的
 *  AskAnswerActor 同形；放这里是为了让「ask 答复的 talk 分派」有一个生产共用真源，
 *  daemon wiring 与回归测试都调 {@link evaluateAskAnswerTalk}，不各自手抄分派。 */
export interface AskAnswerActorContext {
  botSender?: boolean;
  senderUnionId?: string;
  /** botSender 时同一飞书事件的 sender app_id，供 external roster 配对。 */
  senderAppId?: string;
  memberUnionId?: string;
}

/**
 * `botmux ask` 答复者是否可作答（= 该 chat 的 canTalk 门）——ask-broker 注入的
 * canTalkChecker 的**唯一生产实现**，daemon bootstrap 一行转调它。
 *
 * 抽成独立导出函数（而非把分派内联进 daemon setter 闭包）的意义：让**分派谓词本身**
 * 能被回归测试直接咬住——测试对本函数喂真实 team store 状态断言三组行为，改坏这里的
 * 分派逻辑（如退回旧 evaluateTalk / 不认 actor.botSender）会立刻红。注意测试只覆盖到
 * 本函数；daemon setter 的一行转调与 submitCustomReply 的 actor 构造仍靠人工核对
 * （setter 只有一行，不经测试机械覆盖）。
 *
 *  - bot 发送方（actor.botSender）→ evaluateBotTalk（含团队拉群那条 chat 维度腿，
 *    覆盖 sender 事件没带 union_id 的场景），与 dispatcher 外层闸 / quota 复查同源。
 *  - 人 / 无 actor（卡片点击路径）→ evaluateTalk 全模型：actor.senderUnionId 走
 *    teamBot 腿（人路径恒 undefined）、actor.memberUnionId 走 teamMember 腿。
 *    actor 省略时两者都是 undefined → 退化为纯 evaluateTalk(openId, chatType)，
 *    与本次改动前的卡片点击语义完全一致。
 */
export function evaluateAskAnswerTalk(
  larkAppId: string,
  chatId: string | undefined,
  senderOpenId: string | undefined,
  chatType?: ChatKind,
  actor?: AskAnswerActorContext,
): boolean {
  return actor?.botSender
    ? evaluateBotTalk(larkAppId, chatId, senderOpenId, actor.senderUnionId, actor.senderAppId).allowed
    : evaluateTalk(larkAppId, chatId, senderOpenId, actor?.senderUnionId, actor?.memberUnionId, chatType).allowed;
}

/** 一条 thread reply 被判定为「待答 ask 的文字答复」后，拦截器需要的三个已收窄值。 */
export interface AskCustomReplyCandidate {
  senderOpenId: string;
  chatId: string;
  text: string;
}

/**
 * 这条 thread reply 能不能被待答 ask 当成「自定义回复」吞掉——handleThreadReply
 * 里那道拦截器的唯一生产判据。
 *
 * 命中时该消息会走 submitCustomReply settle 掉 ask，**不再**作为新一轮输入转发给
 * CLI。因此只有**真正的纯文字答复**才可以被吞：
 *
 *  - `resourceCount > 0` 一律不吞。文件 / 图片消息也有非空正文（解析器给的
 *    `[文件 1: x.pdf]` / `[图片 1]` 占位文本），只看文本非空会让成员在旧操作卡
 *    有效期内发的新附件被当成旧问题的答案消费掉：新资料不进附件路由，旧 ask 被
 *    一段占位文本 settle。带资源的消息必须落回正常消息 / 附件路由。
 *  - workflow grill 触发（`/workflow [new] <目标>`）不吞：grill 分支只改写
 *    promptContent 后 fall-through，cmdContent 仍是字面量，被吞掉 grill 就永远
 *    不启动。
 *  - 没有 senderOpenId / chatId 时不吞：答复权限与 ask 归属都无从判定。
 *
 * 抽成导出谓词（而非把条件内联进 daemon）的意义与 {@link evaluateAskAnswerTalk}
 * 一致：让**判据本身**能被回归测试直接咬住。拦截命中后的鉴权仍在 broker 内由
 * canTalkChecker 判定，本函数不涉及权限。
 */
/** Whether a pending ask permits free-text thread replies to settle it (defaults to true). */
export function askAcceptsTextReply(ask: { allowTextReply?: boolean } | undefined): boolean {
  return ask !== undefined && ask.allowTextReply !== false;
}

export function askCustomReplyCandidate(input: {
  senderOpenId: string | undefined;
  chatId: string | undefined;
  cmdContent: string;
  resourceCount: number;
  isWorkflowGrillTrigger: boolean;
  /** When false (click-only ask), free-text replies must never be intercepted as answers. */
  allowTextReply?: boolean;
}): AskCustomReplyCandidate | undefined {
  if (input.allowTextReply === false) return undefined;
  if (!input.senderOpenId || !input.chatId) return undefined;
  if (input.isWorkflowGrillTrigger) return undefined;
  if (input.resourceCount > 0) return undefined;
  const text = input.cmdContent.trim();
  if (!text) return undefined;
  return { senderOpenId: input.senderOpenId, chatId: input.chatId, text };
}

/**
 * 群聊 @ 闸的「问题卡作答」放行判据：这条不 @ 本 bot 的话题回复，是不是在回答
 * 本 bot 发在**同一话题**、仍接受文字作答的问题卡（`botmux ask`）。
 *
 * 卡面写着「都不合适可直接在话题里回复」，但默认 @ 策略（always）下不 @ 的话题
 * 回复在群聊闸就被丢了，到不了 daemon 的自定义回复拦截（askCustomReplyCandidate →
 * submitCustomReply），卡一直不结算。这里只为「结算那张卡」开一个口子：
 *
 *  - 只认真实话题里的回复（thread_id + root_id）；群外层的不 @ 消息不放行。
 *  - 与 askCustomReplyCandidate 同口径排除：斜杠命令、带资源（图片/文件）、空正文。
 *  - 只按本 bot 的 larkAppId + chatId + 原始话题根精确匹配（不走旧版无位置记录的
 *    群内通配），多 bot 同群时只有发卡的那个 bot 放行。
 *  - 不判答复权限：仍由 broker 的 submitCustomReply 按 canTalk 判定。调用方给放行的
 *    消息打 askTextReplyOnly，卡没收下就丢弃，不当作新一轮输入进会话。
 */
export function pendingAskTakesTopicTextReply(input: {
  larkAppId: string;
  chatId: string;
  message: { message_type?: string; content?: string; root_id?: string; thread_id?: string };
  /** 去掉前导 @ 后的路由正文（与 daemon 侧 cmdContent 同源的轻量预览）。 */
  text: string;
}): boolean {
  const rootId = input.message.root_id;
  if (!input.message.thread_id || typeof rootId !== 'string' || !rootId) return false;
  const text = input.text.trim();
  if (!text || text.startsWith('/')) return false;
  let resourceCount = 0;
  try {
    resourceCount = extractResources(input.message.message_type ?? 'text', input.message.content ?? '').length;
  } catch {
    return false;
  }
  if (resourceCount > 0) return false;
  return listPendingAsksByAnchor({
    larkAppId: input.larkAppId,
    chatId: input.chatId,
    // anchor 填话题根而不是 chatId：旧版无位置记录的群内通配（legacyFallbackMatches）
    // 只在 anchor === chatId 时命中，这里不该因它放开整个群。
    anchor: rootId,
    messageRootId: rootId,
  }).length > 0;
}

/**
 * Generic operate gate for humans and bot senders without Lark app_id evidence.
 * External roster entries are deliberately excluded here: their member-supplied
 * union must never become an operate credential on card/dashboard human paths.
 */
export function canOperate(
  larkAppId: string,
  chatId: string | undefined,
  senderOpenId: string | undefined,
  senderUnionId?: string | undefined,
): boolean {
  return canOperateInternal(larkAppId, chatId, senderOpenId, senderUnionId, undefined);
}

/** Operate gate for a Feishu-stamped bot message. External entries additionally
 * require senderAppId to pair with senderUnionId; non-external behavior is identical
 * to {@link canOperate}. */
export function canOperateBotSender(
  larkAppId: string,
  chatId: string | undefined,
  senderOpenId: string | undefined,
  senderUnionId: string | undefined,
  senderAppId: string | undefined,
): boolean {
  return canOperateInternal(larkAppId, chatId, senderOpenId, senderUnionId, senderAppId);
}

function canOperateInternal(
  larkAppId: string,
  _chatId: string | undefined,
  senderOpenId: string | undefined,
  senderUnionId: string | undefined,
  senderAppId: string | undefined,
): boolean {
  const bot = getBot(larkAppId);
  const allowedUsers = bot.resolvedAllowedUsers;
  // 管理员正向腿排在最前：owner/管理员即使被误写进黑名单（写入口
  // setBotBlockedUsers 已拦，这里兜历史脏数据/手工编辑）也不丢 operate。
  if (senderOpenId && allowedUsers.includes(senderOpenId)) return true;
  // blockedUsers 否决腿（P1c）：必须排在 isTeamBot / isPlatformTeamBot 两条
  // union 信任腿之前——被黑团队 bot 不能借团队背书复活 operate。
  if (senderOpenId && bot.resolvedBlockedUsers.includes(senderOpenId)) return false;
  // 同部署 cross-ref / isKnownPeerBot 只证明「这是一个可路由的 bot 身份」（按显示名学来，
  // 可被同名真人污染），仅供 evaluateTalk 的 peer 腿使用，绝不能升级为管理权限。
  // 让 bot 执行 /repo /cd /restart 等命令，必须命中下面按 union_id 锚定的 bot 信任源。
  //
  // 跨部署「团队 peer bot」互信 operate（覆盖编排者给
  // 队友派 /repo /cd 等）。**只认租户稳定的 union_id**（isTeamBot / 平台 roster），
  // 不走 isTrustedTeamBotSender 的「团队群成员」分支——那条按 chat 放行是 sender
  // 无关的，会把「团队群里的真人」也误放进 operate，破坏 allowedUsers 边界。union_id
  // 是发送方专属、且必须先被团队背书（团队群学习 / 平台 roster）才进表，人不会命中。
  // 平台 roster 与 evaluateTalk 同口径：只认与本 bot 同队、或配置在本机的 bot。
  if (isTeamBot(config.session.dataDir, senderUnionId)) return true;
  if (isPlatformTeamBotTrustedForReceiver(config.session.dataDir, larkAppId, senderUnionId, senderAppId)) return true;
  // 同机兄弟 bot 互信 operate（与团队 peer 同一口径：union_id 精确对上本机 bots.json 里
  // 登记的兄弟应用），另加「同一个 owner」：对方的管理员都得是本 bot 的管理员，一台机器
  // 托管多人 bot 时别人的 bot 仍只能对话。可在 Bot 配置关掉（trustSameOwnerBots）。
  if (isTrustedSameOwnerSiblingBot(config.session.dataDir, larkAppId, senderUnionId)) return true;
  // globalGrants（与 allowedChatGroups 同理）确立"有白名单"语义：只配 globalGrants 也算限制态，
  // 否则 canOperate 会 fall through 到"全开放"，把 talk-only 授权变成 operate 全开——正是 PR #46
  // 要堵的洞。注意 globalGrants 只进 hasAllowlist 判定，operate 命中仍只认 allowedUsers。
  // 用原始配置判定（botHasConfiguredAllowlist）：配了 owner 但解析为空时 fail-closed, 不 fail-open。
  if (!botHasConfiguredAllowlist(bot)) return true;
  return !!senderOpenId && allowedUsers.includes(senderOpenId);
}

/**
 * Daemon 命令统一闸：canOperate 恒放行；此外，bot 配置的 `canTalkDaemonCommands`
 * 名单内的命令降到 canTalk 判定（oncall / allowedChatGroup / grant / p2pOpen 等
 * 对话放行腿命中即可）。启用 trigger-user auth 时，`/login` 也自动降到 canTalk：
 * talk-only 用户必须能为自己建立该功能要求的凭证，不能先要求 owner 把他提升成
 * operator。功能关闭时 `/login` 仍保持 canOperate，其他命令也不自动扩权。
 *
 * 只作用于 daemon.ts 两条路由的 DAEMON_COMMANDS 统一闸；在统一闸之前特判的命令
 * （/vc-auth /term）与 handler 内部自带 owner 闸的命令（/card /insight）
 * 不受影响——内部闸仍是最终权威（fail-closed）。
 *
 * chatType 省略时 p2pOpen 腿不生效（fail-closed），与 canTalk 语义一致——
 * 私聊路径的调用点必须把 chatType 传进来。
 *
 * botSender：降权到 talk 判定这一段，必须与 dispatcher 外层闸 / quota 复查用**同一个**
 * 谓词。bot 发送方走 evaluateBotTalk（含团队拉群那条 chat 维度腿，覆盖 sender 事件没带
 * union_id 的情况）；否则「团队拉群里外部 bot 能 talk 却执行不了降权到 canTalk 的命令
 * （如 /status）」——单一 talk 谓词在这道 daemon 命令闸继续分叉。不传（人的路径）→
 * 原样走 canTalk / evaluateTalk，语义不变。canOperate 那段人/bot 通用，不受影响。
 *
 * `/repo` 另有一个更窄的同部署 sibling bot 例外：仅当飞书事件把发送方盖章为 bot，
 * receiver cross-ref 命中 sender open_id，且 sender union_id 精确匹配当前仍配置的唯一
 * 本机 sibling app 已学习的自身 union_id 时放行；不看 owner，也不把其他 daemon 命令降权。
 * 同一 owner 的 sibling 已在 canOperate 里放行（isTrustedSameOwnerSiblingBot），这条例外
 * 只对 owner 不同的 sibling（或关了 trustSameOwnerBots 的 bot）还有意义。
 */
export function canRunDaemonCommand(
  larkAppId: string,
  chatId: string | undefined,
  senderOpenId: string | undefined,
  senderUnionId: string | undefined,
  cmd: string,
  memberUnionId?: string | undefined,
  chatType?: 'p2p' | 'group',
  botSender?: boolean,
  larkStampedBotSender?: boolean,
  /** 飞书盖章的 bot sender app_id，供 external roster 配对；真人入口省略。 */
  senderAppId?: string,
): boolean {
  const operate = botSender
    ? canOperateBotSender(larkAppId, chatId, senderOpenId, senderUnionId, senderAppId)
    : canOperate(larkAppId, chatId, senderOpenId, senderUnionId);
  if (operate) return true;
  if (cmd === '/repo' && larkStampedBotSender === true
    && isVerifiedLocalSiblingBot(config.session.dataDir, larkAppId, senderOpenId, senderUnionId)) {
    return true;
  }
  const botConfig = getBot(larkAppId).config;
  const triggerUserLogin = cmd === '/login' && botConfig.triggerUserAuth?.enabled === true;
  // Commands the schema declares talk-level (e.g. /resume) need only canTalk.
  const talkLevelCommand = commandSpec(cmd)?.permission === 'talk';
  if (!triggerUserLogin && !talkLevelCommand && !botConfig.canTalkDaemonCommands?.includes(cmd)) return false;
  return botSender
    ? evaluateBotTalk(larkAppId, chatId, senderOpenId, senderUnionId, senderAppId).allowed
    : canTalk(larkAppId, chatId, senderOpenId, senderUnionId, memberUnionId, chatType);
}

/**
 * Daemon-command authorization for an authenticated same-host bot IPC call.
 * The transport has already authenticated senderAppId; the sender union is
 * read from the target-side learned record, never accepted as request
 * testimony, and must resolve back to that exact configured sibling app.
 * This is the IPC counterpart of Lark's event-stamped bot union identity.
 */
export function resolveAuthenticatedLocalBotSenderUnionId(input: {
  larkAppId: string;
  senderAppId: string;
}): string | undefined {
  const recordedUnionId = getBotUnionId(config.session.dataDir, input.senderAppId);
  const sibling = resolveLocalSiblingBotByUnionId(
    config.session.dataDir, input.larkAppId, recordedUnionId,
  );
  return sibling?.larkAppId === input.senderAppId ? recordedUnionId : undefined;
}

/** Bot-talk authorization with the same target-owned IPC identity as /repo. */
export function evaluateAuthenticatedLocalBotTalk(input: {
  larkAppId: string;
  chatId: string;
  senderOpenId: string;
  senderAppId: string;
}): TalkEvaluation {
  return evaluateBotTalk(
    input.larkAppId, input.chatId, input.senderOpenId,
    resolveAuthenticatedLocalBotSenderUnionId(input), input.senderAppId,
  );
}

export function canRunAuthenticatedLocalBotDaemonCommand(input: {
  larkAppId: string;
  chatId: string;
  senderOpenId: string;
  senderAppId: string;
  cmd: string;
  chatType?: 'p2p' | 'group';
}): boolean {
  const senderUnionId = resolveAuthenticatedLocalBotSenderUnionId(input);
  return canRunDaemonCommand(
    input.larkAppId, input.chatId, input.senderOpenId, senderUnionId, input.cmd,
    undefined, input.chatType, true, senderUnionId !== undefined, input.senderAppId,
  );
}

/**
 * 真人在群里打 daemon 命令 `cmd` 能不能执行——daemon.ts 两条路由对真人依次过的两道闸：
 * 先 `restrictGrantCommands` 的授权用户限制（grantRestrictedSlashCommandText 同一判定），
 * 再 {@link canRunDaemonCommand}（真人：无 union 信任腿、不是 bot 发送方）。
 *
 * 给「没有真实入站消息、但要按同一口径判断某人能不能用这条命令」的地方用：工作流节点的
 * 工作目录（design 2026-11-03 §15.4）按 `/cd` 判断发起人能否操作执行 Bot。`openId`
 * 必须是**本 bot 应用**下的 open_id（app-scoped，调用方负责换算）。
 */
export function humanCanRunDaemonCommand(
  larkAppId: string,
  chatId: string,
  openId: string,
  unionId: string | undefined,
  cmd: string,
  chatType: 'p2p' | 'group',
): boolean {
  if (grantCommandRestriction(larkAppId, chatId, openId, chatType, false).blocked) return false;
  return canRunDaemonCommand(larkAppId, chatId, openId, undefined, cmd, unionId, chatType, false, false);
}

/**
 * Bot-side counterpart of {@link humanCanRunDaemonCommand} for callers that
 * need the complete real-route decision without a live inbound event.
 * Mirrors the route order: bot slash opt-in, grant restriction, then operate /
 * downgraded-talk authorization. `senderAppId` is accepted only as stamped
 * external-roster evidence; `larkStampedBotSender` stays separate because a
 * cross-ref peer is a bot for routing without acquiring stamped app evidence.
 */
export function botCanRunDaemonCommand(input: {
  larkAppId: string;
  chatId: string | undefined;
  senderOpenId: string | undefined;
  senderUnionId: string | undefined;
  cmd: string;
  chatType?: 'p2p' | 'group';
  senderAppId?: string;
  larkStampedBotSender?: boolean;
}): boolean {
  if (!botAcceptsSlashFromBots(input.larkAppId)) return false;
  if (grantCommandRestriction(
    input.larkAppId, input.chatId, input.senderOpenId, input.chatType, true,
  ).blocked) return false;
  return canRunDaemonCommand(
    input.larkAppId,
    input.chatId,
    input.senderOpenId,
    input.senderUnionId,
    input.cmd,
    undefined,
    input.chatType,
    true,
    input.larkStampedBotSender === true,
    input.senderAppId,
  );
}

/**
 * 授权申请这一步的结果。card_sent / throttle_notice_sent / held 是申请人或管理员看得到、或消息等批准后重放，其余都是
 * 「这条消息没有任何可见回执」——调用方据此记 mention-drop（见 silentGrantDropReason）。
 */
export type GrantRequestOutcome =
  | 'card_sent'
  | 'throttle_notice_sent'
  | 'held'
  | 'blocked'
  | 'cards_off'
  | 'no_requester'
  | 'no_admin'
  | 'p2p_not_forwarded'
  | 'throttled_silent'
  | 'send_failed';

/**
 * 入口 A：无权限者 @bot（或私聊 bot）时弹授权申请卡，由管理员处置。
 * 受 grant-pending 节流：pending 中 / deny 冷却期内不再发卡。
 * pending 期间同一发送方（真人或 bot）后续再来的消息只要带有 messageData，就通过
 * holdPendingMessage 按到达顺序挂到待处理的申请卡上，批准后连同触发消息一起按序重放（重复
 * message_id 去重），避免等管理员批准期间追发的消息被静默吞掉。
 * 挂不上时（已被拒绝 / 暂存队列已满 / 调用方未传 messageData）：真人路径传
 * `notifyThrottledRequester`，回一句原因（同一张卡 / 同一次拒绝只回一次，见
 * claimThrottleNotice；卡片就回复在申请人自己消息下面时不回「还在等」，只有转投管理员私聊、
 * 申请人看不见卡的情况才提示）；bot 发送方不传该选项，不回话（免得两个 bot 互相回话），只记日志。
 * 开放模式（无 owner）兜底不发。关了 autoGrantRequestCards 是文档写明的静默拦截，不回话。
 *
 * 默认（grantRequestToOwnerDm 未开）：卡片回复在原会话、正文 @ resolveGrantApprover 选出的管理员；
 * p2p 不发卡。开启 grantRequestToOwnerDm 后投递位置见 resolveGrantRequestRoute：会话里有管理员 →
 * 同上；会话里没有管理员（p2p，或群里查不到管理员）→ 卡片改投主 owner 私聊，申请人只收到一句
 * 不含 owner 身份的中性回执。私聊投递另受 owner 维度总量节流；投递失败或超限时撤掉 pending
 * 静默、下一条消息再重试：p2p 不能把卡 reply 给申请人自己，群里已确认没有管理员，回落群内
 * 只会留一张没人能点的卡。
 */
export async function maybeSendGrantRequestCard(
  larkAppId: string, message: any, chatId: string, requesterOpenId: string | undefined, messageData?: any,
  opts?: { notifyThrottledRequester?: boolean },
): Promise<GrantRequestOutcome> {
  // 黑名单用户静默：不弹授权申请卡、不开 pending、不触发任何回复（P1c）。
  // 必须在 autoGrantRequestCards / owner / 节流等一切判定之前短路。
  if (requesterOpenId && evaluateTalk(larkAppId, chatId, requesterOpenId).reason === 'blocked') return 'blocked';
  // 下面两种拦截对申请人是静默的，info 日志是 owner 排查「别人 @ 没反应」的唯一线索。
  if (getBot(larkAppId).config.autoGrantRequestCards === false) {
    logSilentGrantDrop(larkAppId, chatId, requesterOpenId, 'autoGrantRequestCards is off');
    return 'cards_off';
  }
  if (!requesterOpenId) return 'no_requester';
  const owner = getOwnerOpenId(larkAppId);
  if (!owner) {
    logSilentGrantDrop(larkAppId, chatId, requesterOpenId, 'no resolved admin in allowedUsers');
    return 'no_admin';
  }
  if (isThrottled(larkAppId, chatId, requesterOpenId)) {
    const held = messageData === undefined
      ? 'no_message'
      : holdPendingMessage(larkAppId, chatId, requesterOpenId, messageData);
    if (held === 'held') {
      logger.info(`[grant:${larkAppId}] holding message ${String(message?.message_id ?? '?').substring(0, 12)} from ${requesterOpenId.substring(0, 12)} in ${chatId.substring(0, 12)} until the request card is handled`);
      return 'held';
    }
    if (held === 'updated') {
      // pending 期间该消息被编辑：已在原位置替换为最新正文，仍按挂起重放处理，不另发提示。
      logger.info(`[grant:${larkAppId}] updated held message ${String(message?.message_id ?? '?').substring(0, 12)} from ${requesterOpenId.substring(0, 12)} in ${chatId.substring(0, 12)}`);
      return 'held';
    }
    if (held === 'duplicate') {
      return 'held';
    }
    if (opts?.notifyThrottledRequester) {
      if (await replyThrottledRequester(larkAppId, message, chatId, requesterOpenId)) {
        return 'throttle_notice_sent';
      }
    }
    logSilentGrantDrop(larkAppId, chatId, requesterOpenId, `request throttled, message not held: ${held}`);
    return 'throttled_silent';
  }
  const chatType: 'p2p' | 'group' = message?.chat_type === 'p2p' ? 'p2p' : 'group';
  const forwardToOwnerDm = getBot(larkAppId).config.grantRequestToOwnerDm === true;
  // 未开转投时 p2p 维持不发卡：卡 reply 回来只会发给申请人自己（按钮又是 owner 专属）且暴露 owner。
  if (chatType === 'p2p' && !forwardToOwnerDm) return 'p2p_not_forwarded';
  // 在首个 await 之前同步登记 nonce 与原始消息：后续消息只能按到达序挂到它后面；
  // 远程查询期间若被新卡替换，openPending 会把消息按原顺序转交，批准后统一重放。
  // 未送达的 pending 不落盘，查询途中重启不会留下 durable 假申请。
  const botConfig = getBot(larkAppId).config;
  const quota = botConfig.messageQuota?.defaultLimit ?? DEFAULT_GRANT_QUOTA;
  const durationMs = botConfig.grantDefaultDurationMs ?? DEFAULT_GRANT_DURATION_MS;
  const preparation = beginGrantRequestPreparation(larkAppId, chatId, [requesterOpenId]);
  let nonce: string | undefined;
  try {
    nonce = openPendingMultiIfCurrent(preparation, quota, messageData, durationMs);
    if (!nonce) return 'throttled_silent';
    const routePromise: Promise<GrantRequestRoute | undefined> = forwardToOwnerDm
      ? resolveGrantRequestRoute(larkAppId, chatId, chatType, message).catch(() => undefined)
      : resolveGrantApprover(larkAppId, chatId, message)
        .then(approver => (approver ? { approver, delivery: 'in_chat' as const } : undefined))
        .catch(() => undefined);
    // 名字优先级：本消息 mentions → observed-bots → 通讯录 → 群成员。sender_type 是飞书
    // 入站事件已盖章的身份事实，必须随卡透传；contact 41050 只表示不可见，不等于 bot。
    const senderType = messageData?.sender?.sender_type ?? message?.sender_type;
    const observed = listObservedBots(config.session.dataDir, larkAppId, chatId)
      .find(b => b.openId === requesterOpenId);
    let identity: GrantTargetIdentity = senderType === 'user'
      ? 'human'
      : senderType === 'app' || senderType === 'bot' ? 'bot' : 'unknown';
    let name = normalizeGrantTargetName(
      (message?.mentions ?? []).find((m: any) => mentionOpenId(m) === requesterOpenId)?.name,
      requesterOpenId,
    ) ?? normalizeGrantTargetName(observed?.name, requesterOpenId);
    // 已确认的 bot 不再打通讯录/群成员接口；其它情况在仍缺名字或身份未知时继续补全。
    if (identity !== 'bot' && (!name || identity === 'unknown')) {
      const profile = await getUserProfile(larkAppId, requesterOpenId).catch(() => null);
      if (profile) {
        identity = 'human';
        name ??= normalizeGrantTargetName(profile.name, requesterOpenId);
      }
    }
    // 群成员接口只返回真人且不受通讯录 41050 限制；私聊转投 dm_p2p 不做群成员查询。
    if (identity !== 'bot' && chatType === 'group' && (!name || identity === 'unknown')) {
      const member = await findChatUserMember(larkAppId, chatId, requesterOpenId).catch(() => null);
      if (member) {
        identity = 'human';
        name ??= normalizeGrantTargetName(member.name, requesterOpenId);
      }
    }
    // observed/cross-ref 只在真人列表未命中时作为 bot 证据；sender_type='user' 永不被其覆盖。
    if (identity === 'unknown' && (observed || isKnownPeerBot(config.session.dataDir, larkAppId, requesterOpenId))) {
      identity = 'bot';
    }
    const target: GrantTarget = { openId: requesterOpenId, ...(name ? { name } : {}), identity };
    const route = await routePromise;
    const approver = route?.approver ?? owner;
    // 查询期间可能已被 /grant / 自助新卡替换，或已被 approve/deny。只继续自己仍持有的 nonce；
    // pending 替换已携带原消息，批准也会先重放它，因此这里不能再 openPending 或重复挂接。
    if (!checkNonce(larkAppId, chatId, requesterOpenId, nonce)) {
      const reason = throttleReason(larkAppId, chatId, requesterOpenId);
      if (reason === 'denied' && opts?.notifyThrottledRequester) {
        const notified = await replyThrottledRequester(larkAppId, message, chatId, requesterOpenId);
        return notified ? 'throttle_notice_sent' : 'throttled_silent';
      }
      if (reason === 'pending') return 'held';
      // claimPendingGrant 批准后 pending 已删除，throttleReason 看不见该终态；以实际授权态为准。
      const isBotRequester = senderType === 'app' || senderType === 'bot';
      const nowAllowed = isBotRequester
        ? evaluateBotTalk(larkAppId, chatId, requesterOpenId).allowed
        : evaluateTalk(larkAppId, chatId, requesterOpenId, undefined, undefined, chatType).allowed;
      if (nowAllowed) return 'held';
      return 'send_failed';
    }
    const loc = localeForBot(larkAppId);
    if (route?.delivery === 'dm' || chatType === 'p2p') {
      const delivery = chatType === 'p2p' ? 'dm_p2p' : 'dm_group';
      const sentToDm = await sendGrantRequestToApproverDm({
        larkAppId, chatId, requesterOpenId, target, approver, nonce, quota, durationMs, delivery,
      });
      if (sentToDm) {
        // 卡已送达才落盘：daemon 重启后管理员照样能点这张卡。
        markPendingDelivered(larkAppId, chatId, [requesterOpenId], nonce);
        await replyMessage(larkAppId, message.message_id, t('card.grant.request_forwarded', undefined, loc))
          .catch(err => logger.debug(`grant request forwarded ack failed: ${err}`));
        return 'card_sent';
      }
      clearPending(larkAppId, chatId, requesterOpenId, nonce);
      return 'send_failed';
    }
    const card = buildGrantCard(
      {
        ownerOpenId: approver,
        targets: [target],
        chatId,
        nonce,
        mode: 'request',
        quota,
        durationMs,
      },
      loc,
    );
    try {
      await replyMessage(larkAppId, message.message_id, card, 'interactive');
    } catch (err) {
      // 发卡失败必须撤掉刚开的 pending，否则该发送方被节流压死、owner 永远看不到卡片，
      // 只能等 daemon 重启或别的 target 触发全表 prune 才恢复。清掉后下次 @ 会重试发卡。
      clearPending(larkAppId, chatId, requesterOpenId, nonce);
      logger.debug(`grant request card send failed: ${err}`);
      return 'send_failed';
    }
    // 卡已送达才落盘：daemon 重启后管理员照样能点这张卡。卡就回复在申请人自己的消息下面，
    // 它本身就是「在等管理员处理」的说明，待处理期间申请人再来找 bot 不另发文字提示。
    markPendingDelivered(larkAppId, chatId, [requesterOpenId], nonce, { shownToRequester: true });
    return 'card_sent';
  } catch (err) {
    // 提前登记后，身份读取、路由、构卡或发送的任一异常都只按 nonce 回滚自己。
    if (nonce !== undefined) clearPending(larkAppId, chatId, requesterOpenId, nonce);
    logger.debug(`grant request preparation/send failed: ${err}`);
    return 'send_failed';
  } finally {
    // 自助卡查询/发送期间保持活跃代次，给被压制的旧 /grant 留下失败后的恢复机会。
    finishGrantRequestPreparation(preparation);
  }
}

/** 授权申请没有给任何人留下可见痕迹时，对应的 mention-drop 原因；可见 / 已挂起重放则返回 undefined。 */
export function silentGrantDropReason(outcome: GrantRequestOutcome): MentionDropReason | undefined {
  switch (outcome) {
    case 'blocked': return 'sender_blocked';
    case 'cards_off': return 'grant_cards_off';
    case 'no_requester': return 'grant_no_sender';
    case 'no_admin': return 'grant_no_admin';
    case 'throttled_silent': return 'grant_throttled';
    case 'send_failed': return 'grant_card_failed';
    // p2p 不是群 @，不在 mention-drop 范围内（且静默是有意不泄露 owner）。
    case 'p2p_not_forwarded':
    case 'card_sent':
    case 'throttle_notice_sent':
    case 'held':
      return undefined;
  }
}

function logSilentGrantDrop(
  larkAppId: string, chatId: string, requesterOpenId: string | undefined, reason: string,
): void {
  logger.info(`[grant:${larkAppId}] blocked @ from ${requesterOpenId?.substring(0, 12) ?? '?'} in ${chatId.substring(0, 12)}: no request card (${reason})`);
}

/** 申请人在申请卡待处理 / 刚被拒绝期间又来找 bot：回一句原因，免得 ta 以为 bot 坏了。
 *  待处理的卡就在申请人眼前（回复在原会话）时不回：卡片本身已经说明在等管理员。 */
async function replyThrottledRequester(
  larkAppId: string, message: any, chatId: string, requesterOpenId: string,
): Promise<boolean> {
  const notice = claimThrottleNotice(larkAppId, chatId, requesterOpenId);
  if (!notice) return false;
  const text = t(
    notice.reason === 'pending' ? 'card.grant.request_still_pending' : 'card.grant.request_recently_denied',
    undefined,
    localeForBot(larkAppId),
  );
  try {
    await replyMessage(larkAppId, message.message_id, text);
    return true;
  } catch (err) {
    notice.release();
    logger.debug(`grant throttle notice failed: ${err}`);
    return false;
  }
}

function resolveBotRoundPeerName(larkAppId: string, chatId: string, senderOpenId?: string, senderAppId?: string): string | undefined {
  if (senderOpenId) {
    const observed = listObservedBots(config.session.dataDir, larkAppId, chatId)
      .find(b => b.openId === senderOpenId);
    if (observed?.name?.trim()) return observed.name.trim();
  }
  for (const bot of getAllBots()) {
    if ((senderAppId && bot.config.larkAppId === senderAppId)
        || (senderOpenId && bot.botOpenId === senderOpenId)) {
      const label = (bot.botName ?? bot.config.name ?? '').trim();
      if (label) return label;
    }
  }
  return undefined;
}

function resolveVerifiedSiblingAppIdByUnion(
  larkAppId: string,
  senderUnionId?: string,
  dataDir: string = config.session.dataDir,
): string | undefined {
  const cleanUnion = (senderUnionId ?? '').trim();
  if (!cleanUnion) return undefined;
  const siblingIds = new Set<string>();
  try {
    for (const cfg of loadBotConfigsCached()) {
      const id = (cfg.larkAppId ?? '').trim();
      if (id && id !== larkAppId && cfg.apiOnly !== true && !isBotEntryDisabled(cfg)) {
        siblingIds.add(id);
      }
    }
  } catch { /* config file optional in isolated unit tests */ }
  for (const bot of getAllBots()) {
    const id = (bot.config.larkAppId ?? '').trim();
    if (id && id !== larkAppId && bot.config.apiOnly !== true && !isBotEntryDisabled(bot.config)) {
      siblingIds.add(id);
    }
  }
  let match: string | undefined;
  for (const id of siblingIds) {
    if (getBotUnionId(dataDir, id) !== cleanUnion) continue;
    if (match) return undefined; // ambiguous
    match = id;
  }
  return match;
}

export interface ResolvedBotRoundPeerIdentity {
  peerKey: string | null;
  legacyPeerKey?: string;
  unidentified?: true;
  conflict?: true;
}

/**
 * Resolve a stable, canonical round-governance peer key for an inbound bot
 * sender so `open_id` and `app_id`-only events from the SAME bot share one
 * round bucket under strictly trusted evidence:
 *  - Feishu-stamped `senderAppId` (`cli_*`) on the event, OR
 *  - Auth-grade unique `senderUnionId` match against `bot-union-ids.json`, OR
 *  - Previously persisted receiver-scoped trusted `(larkAppId, senderOpenId) <-> senderAppId`
 *    link in SQLite (recorded ONLY when both IDs appeared together on a trusted
 *    event without any conflicting link), OR
 *  - Feishu-stamped `senderOpenId` (`ou_*`) or `senderUnionId` (`on_*`).
 *
 * NEVER relies on display names, NEVER falls back to a shared `'unknown'`
 * bucket, NEVER merges unknown or conflicting senders, and stays strictly
 * isolated per receiving bot `larkAppId`.
 */
export function resolveBotRoundPeerIdentity(input: {
  larkAppId: string;
  senderOpenId?: string;
  senderAppId?: string;
  senderUnionId?: string;
  dataDir?: string;
  persistLink?: boolean;
}): ResolvedBotRoundPeerIdentity {
  const dataDir = input.dataDir ?? config.session.dataDir;
  const cleanOpen = (input.senderOpenId ?? '').trim();
  const cleanApp = (input.senderAppId ?? '').trim();
  const cleanUnion = (input.senderUnionId ?? '').trim();
  const validOpen = cleanOpen.startsWith('ou_') ? cleanOpen : '';
  const validApp = cleanApp.startsWith('cli_') && cleanApp !== input.larkAppId ? cleanApp : '';
  const validUnion = cleanUnion.startsWith('on_') ? cleanUnion : '';
  const unionApp = resolveVerifiedSiblingAppIdByUnion(input.larkAppId, cleanUnion, dataDir);
  const dbExists = existsSync(join(dataDir, BOT_ROUND_GUARD_DB_FILENAME));
  const openStoreIfNeeded = () => (input.persistLink || dbExists ? getBotRoundGuardStore(dataDir) : undefined);

  // Conflict check: Feishu-stamped app_id contradicts verified sibling union_id -> fail closed, do not merge!
  if (validApp && unionApp && validApp !== unionApp) {
    return validOpen
      ? { peerKey: validOpen, conflict: true }
      : { peerKey: null, unidentified: true, conflict: true };
  }

  const authoritativeApp = validApp || unionApp || '';
  if (authoritativeApp) {
    if (validOpen) {
      const store = openStoreIfNeeded();
      if (store) {
        const linked = store.recordTrustedPeerLink(input.larkAppId, validOpen, authoritativeApp, validUnion || undefined);
        if (!linked) {
          // Conflicting prior link on this receiver -> refuse to merge!
          return { peerKey: validOpen, conflict: true };
        }
      }
      return { peerKey: authoritativeApp, legacyPeerKey: validOpen };
    }
    // app_id-only (or union-only) event: check if a unique non-conflicted legacy open_id exists on this receiver.
    const store = openStoreIfNeeded();
    const legacyOpen = store?.lookupTrustedPeerOpenId(input.larkAppId, authoritativeApp, validUnion || undefined);
    return {
      peerKey: authoritativeApp,
      ...(legacyOpen ? { legacyPeerKey: legacyOpen } : {}),
    };
  }

  if (validOpen) {
    const store = openStoreIfNeeded();
    const linkedApp = store?.lookupTrustedPeerAppId(input.larkAppId, validOpen, validUnion || undefined);
    if (linkedApp) {
      return { peerKey: linkedApp, legacyPeerKey: validOpen };
    }
    return { peerKey: validOpen };
  }

  if (validUnion) {
    return { peerKey: validUnion };
  }

  return { peerKey: null, unidentified: true };
}

/**
 * Resolve the exact co-hosted sibling Lark app_id for an inbound bot sender
 * so dual-card coalescing and cross-bot confirmation sync stay strictly scoped
 * to the participating pair (never mutating external bots or an unrelated 3rd
 * bot in the same topic).
 */
export function resolveBotRoundPeerAppId(
  larkAppId: string,
  senderOpenId?: string,
  senderAppId?: string,
  senderUnionId?: string,
): string | undefined {
  const cleanAppId = (senderAppId ?? '').trim();
  if (cleanAppId && cleanAppId !== larkAppId) return cleanAppId;

  const siblings = new Map<string, BotConfig>();
  try {
    for (const cfg of loadBotConfigsCached()) {
      const id = (cfg.larkAppId ?? '').trim();
      if (id && id !== larkAppId && cfg.apiOnly !== true && !isBotEntryDisabled(cfg)) {
        siblings.set(id, cfg);
      }
    }
  } catch { /* config file optional in isolated unit tests */ }
  for (const bot of getAllBots()) {
    const id = (bot.config.larkAppId ?? '').trim();
    if (id && id !== larkAppId && bot.config.apiOnly !== true && !isBotEntryDisabled(bot.config)) {
      siblings.set(id, bot.config);
    }
  }

  // Primary (auth-grade): unique tenant-stable union_id match against bot-union-ids.json.
  const cleanUnion = (senderUnionId ?? '').trim();
  if (cleanUnion) {
    let unionMatch: string | undefined;
    for (const id of siblings.keys()) {
      if (getBotUnionId(config.session.dataDir, id) !== cleanUnion) continue;
      if (unionMatch) return undefined; // ambiguous
      unionMatch = id;
    }
    if (unionMatch) return unionMatch;
  }

  // Fallback: unique cross-ref match (bot-openids-<larkAppId>.json) when the
  // candidate sibling has no contradicting learned union_id.
  if (senderOpenId) {
    const crossRef = readBotOpenIdCrossRef(config.session.dataDir, larkAppId);
    const matchedNames = new Set<string>();
    for (const [nameLower, openId] of crossRef.entries()) {
      if (openId === senderOpenId) matchedNames.add(nameLower);
    }
    if (matchedNames.size > 0) {
      let nameMatch: string | undefined;
      for (const [id, cfg] of siblings) {
        const candidateName = (cfg.name ?? '').trim().toLowerCase();
        if (!candidateName || !matchedNames.has(candidateName)) continue;
        const knownUnion = getBotUnionId(config.session.dataDir, id);
        if (cleanUnion && knownUnion && knownUnion !== cleanUnion) continue;
        if (nameMatch) return undefined; // ambiguous
        nameMatch = id;
      }
      if (nameMatch) return nameMatch;
    }
  }
  return undefined;
}

/**
 * Evaluate and enforce the soft per-(receiver × chat × topic × sender bot)
 * unattended round guard (`botRounds.mode === 'confirm' | 'pause'`).
 *
 * Independent of `BotLoopBreaker` (hard anti-runaway breaker stays active)
 * and never revokes talk authorization. Returns `true` to continue dispatching
 * this bot turn, or `false` when held / paused / stopped.
 */
export type BotRoundGuardOutcome = {
  kind: 'allowed' | 'held' | 'paused' | 'stopped' | 'deferred_in_flight' | 'retry' | 'rejected';
  reason: string;
  progressToken?: string;
};

function isExistingRegularFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isPermanentBotRoundStorageError(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return /SQLITE_CORRUPT|SQLITE_NOTADB|database disk image is malformed|file is not a database|no such table|no such column|syntax error/i.test(msg);
}

/**
 * Resolve the exact topic scope that a human message in a group should reset
 * for unattended bot-to-bot round governance.
 *
 *  - Explicit native thread reply (`root_id` + `thread_id`) → resets that topic root.
 *  - Rootless thin native-topic reply (`thread_id` without `root_id`) → resolves
 *    via `resolveRootless`; resets ONLY the recovered `messageRootId`, and fails
 *    closed (`shouldReset: false`) when root recovery is unavailable so neither
 *    the main timeline (`chat:<chatId>`) nor any other topic is ever wiped.
 *  - Plain message or main-timeline quote reply (no native `thread_id`) → resets
 *    the main timeline (`rootId: undefined` -> `chat:<chatId>`).
 */
export function resolveHumanBotRoundResetTarget(
  message: { chat_id?: string; chat_type?: string; root_id?: string; thread_id?: string; parent_id?: string },
  resolveRootless?: () => RootlessTopicRoute | null | undefined,
): { shouldReset: true; rootId: string | undefined } | { shouldReset: false } {
  const threadReply = larkThreadReply(message);
  if (threadReply) {
    return { shouldReset: true, rootId: threadReply.rootMessageId };
  }
  if (!message.root_id && isNativeTopicId(message.thread_id)) {
    const recovered = resolveRootless?.();
    if (recovered?.messageRootId) {
      return { shouldReset: true, rootId: recovered.messageRootId };
    }
    return { shouldReset: false };
  }
  return { shouldReset: true, rootId: undefined };
}

/**
 * Live receiver-side cross-app human authorization check (reused for BOTH
 * co-hosted card approvals AND co-hosted pair human resets recorded while this
 * receiver was offline or during replay admission). Fail-closed whenever
 * `blockedUsers` exist or `humans !== 'open'` and `humanUnionId` is not a live
 * verified bot admin.
 */
export function isBotRoundHumanAuthorizedOnReceiver(input: {
  appId: string;
  chatId: string;
  humanUnionId: string | null;
  dataDir: string;
}): boolean {
  let bot: ReturnType<typeof getBot>;
  try {
    bot = getBot(input.appId);
  } catch {
    return false;
  }
  if (!bot || bot.config.apiOnly === true || isBotEntryDisabled(bot.config)) {
    return false;
  }
  if (getSessionGroup(input.chatId)) {
    return false;
  }
  if (input.humanUnionId) {
    const adminUnions = readBotAdminUnions(input.dataDir, input.appId, bot.config.allowedUsers);
    if (adminUnions?.admins.has(input.humanUnionId)) {
      return true;
    }
  }
  const policy = resolveGroupChatPolicy(bot.config, input.chatId);
  const hasBlockedUsers = Boolean(bot.config.blockedUsers?.length || bot.resolvedBlockedUsers?.length);
  return policy.humans.effective === 'open' && !hasBlockedUsers;
}

/**
 * Evaluate and enforce the soft per-(receiver × chat × topic × sender bot)
 * unattended round guard (`botRounds.mode === 'confirm' | 'pause'`).
 *
 * Works across BOTH `durable-primary` and standalone modes:
 *  - Live `confirm` / `pause` / `defer_in_flight` persist held payloads &
 *    outbound notification states durably in SQLite (never rolling back and
 *    silently dropping unique messages on `primary`).
 *  - Outbound confirm cards and pause notices use deterministic Feishu
 *    idempotency UUIDs and keep state retryable on transient send failure
 *    (signaling `{ kind: 'retry' }` to `durable-primary`).
 *  - Historical `ingressGap` backfill suppresses new confirm/pause side effects
 *    without mutating live pending/deferred rows or mis-pausing live topics.
 *  - Standalone mode emits a deduplicated visible topic notice (zero body
 *    echo, zero mentions) when a live message is rejected for full confirm
 *    queue (6th+ message), full in-flight waiting queue, or >64 KiB payload.
 */
export async function admitBotRoundGuardIfNeeded(input: {
  larkAppId: string;
  chatId: string;
  chatType: ChatKind;
  rootId: string | undefined;
  peerKey: string | null;
  legacyPeerKey?: string;
  peerAppId?: string;
  peerName?: string;
  messageId: string;
  data: any;
  primary: boolean;
  replyInThread: boolean;
  ownerId?: string;
  isTurnActive?: (triggerMessageId: string) => boolean | BotRoundTurnLiveness;
  isPairResetAuthorized?: (reset: PairHumanResetRecord) => boolean;
  onOutcome?: (outcome: BotRoundGuardOutcome) => void;
}): Promise<boolean> {
  if (input.chatType !== 'group' || !input.chatId || getSessionGroup(input.chatId)) {
    input.onOutcome?.({ kind: 'allowed', reason: 'not_applicable' });
    return true;
  }
  const policy = resolveGroupChatPolicy(getBot(input.larkAppId).config, input.chatId).botRounds.effective;
  const dbPath = join(config.session.dataDir, BOT_ROUND_GUARD_DB_FILENAME);
  if (policy.mode === 'unlimited' && !isExistingRegularFile(dbPath)) {
    input.onOutcome?.({ kind: 'allowed', reason: 'unlimited' });
    return true;
  }
  if (!isVerifiedBotRoundPeerKey(input.peerKey)) {
    logger.warn(
      `[bot-round:${input.larkAppId}] rejected bot msg=${input.messageId.substring(0, 12)} `
      + `(unidentified sender cannot share unknown bucket)`,
    );
    input.onOutcome?.({ kind: 'rejected', reason: 'bot_round_unidentified_sender' });
    return false;
  }

  const isHistoricalBackfill = input.data?.__durableRecovery?.ingressGap === true;
  const checkPairReset = input.isPairResetAuthorized
    ?? (reset => isBotRoundHumanAuthorizedOnReceiver({
      appId: reset.targetAppId,
      chatId: reset.chatId,
      humanUnionId: reset.humanUnionId,
      dataDir: config.session.dataDir,
    }));

  let store: ReturnType<typeof getBotRoundGuardStore>;
  let result: ReturnType<ReturnType<typeof getBotRoundGuardStore>['evaluateInboundBotTrigger']>;
  try {
    store = getBotRoundGuardStore(config.session.dataDir);
    result = store.evaluateInboundBotTrigger({
      appId: input.larkAppId,
      chatId: input.chatId,
      rootId: input.rootId,
      peerKey: input.peerKey,
      legacyPeerKey: input.legacyPeerKey,
      peerAppId: input.peerAppId,
      peerName: input.peerName,
      messageId: input.messageId,
      policy,
      payload: input.data,
      replyInThread: input.replyInThread,
      historicalBackfill: isHistoricalBackfill,
      isPairResetAuthorized: checkPairReset,
      ownerId: input.ownerId,
      isTurnActive: input.isTurnActive,
    });
  } catch (err) {
    logger.warn(`[bot-round:${input.larkAppId}] guard storage error (fail closed): ${err}`);
    invalidateBotRoundGuardStore(config.session.dataDir);
    if (isPermanentBotRoundStorageError(err)) {
      input.onOutcome?.({ kind: 'rejected', reason: 'bot_round_storage_corrupt' });
      return false;
    }
    if (input.primary) {
      input.onOutcome?.({ kind: 'retry', reason: 'bot_round_storage_unavailable' });
    } else {
      input.onOutcome?.({ kind: 'rejected', reason: 'bot_round_storage_unavailable' });
    }
    return false;
  }

  const notifyStandaloneRejection = async (
    rejectReason: BotRoundStandaloneRejectReason,
    topicKey: string,
    effectivePeerKey: string,
    noticeKey: string,
  ): Promise<void> => {
    if (input.primary || isHistoricalBackfill) return;
    let claim: ReturnType<typeof store.claimStandaloneRejectNotice>;
    try {
      claim = store.claimStandaloneRejectNotice({
        appId: input.larkAppId,
        chatId: input.chatId,
        topicKey,
        peerKey: effectivePeerKey,
        noticeKey,
        ownerId: input.ownerId,
      });
    } catch (err) {
      logger.warn(`[bot-round:${input.larkAppId}] standalone reject notice claim failed: ${err}`);
      return;
    }
    if (!claim.claimed) return;
    const notice = buildBotRoundRejectedNoticeText({
      reason: rejectReason,
      maxHeld: BOT_ROUND_MAX_HELD_MESSAGES,
      maxPayloadKiB: Math.floor(BOT_ROUND_MAX_HELD_PAYLOAD_BYTES / 1024),
      locale: localeForBot(input.larkAppId),
    });
    const uuid = `bot-round-reject:${input.larkAppId}:${input.chatId}:${topicKey}:${effectivePeerKey}:${noticeKey}`;
    try {
      const receiptId = await replyMessage(
        input.larkAppId,
        input.messageId,
        notice,
        'text',
        input.replyInThread,
        uuid,
      );
      if (typeof receiptId === 'string' && receiptId.trim().length > 0) {
        store.markStandaloneRejectNoticeSent({
          appId: input.larkAppId,
          chatId: input.chatId,
          topicKey,
          peerKey: effectivePeerKey,
          noticeKey,
          token: claim.token,
        });
      } else {
        store.releaseStandaloneRejectNoticeClaim({
          appId: input.larkAppId,
          chatId: input.chatId,
          topicKey,
          peerKey: effectivePeerKey,
          noticeKey,
          token: claim.token,
        });
      }
    } catch (err) {
      logger.warn(`[bot-round:${input.larkAppId}] standalone reject notice send failed: ${err}`);
      try {
        store.releaseStandaloneRejectNoticeClaim({
          appId: input.larkAppId,
          chatId: input.chatId,
          topicKey,
          peerKey: effectivePeerKey,
          noticeKey,
          token: claim.token,
        });
      } catch { /* ignore release failure on transient store error */ }
    }
  };

  if (result.decision === 'allow') {
    input.onOutcome?.({ kind: 'allowed', reason: result.reason });
    return true;
  }
  if (result.decision === 'drop_stale_replay') {
    logger.info(
      `[bot-round:${input.larkAppId}] dropped stale replayed bot msg=${input.messageId.substring(0, 12)} `
      + `topic=${result.topicKey.substring(0, 12)} (invalidated by authorized human reset)`,
    );
    input.onOutcome?.({ kind: 'rejected', reason: 'bot_round_stale_after_human_reset' });
    return false;
  }
  if (result.decision === 'ingress_gap_suppressed') {
    logger.info(
      `[bot-round:${input.larkAppId}] suppressed historical ingress-gap bot msg=${input.messageId.substring(0, 12)} `
      + `topic=${result.topicKey.substring(0, 12)} reason=${result.reason}`,
    );
    input.onOutcome?.({ kind: 'held', reason: 'bot_round_ingress_gap_suppressed' });
    return false;
  }
  if (result.decision === 'reject_unidentified') {
    input.onOutcome?.({ kind: 'rejected', reason: 'bot_round_unidentified_sender' });
    return false;
  }
  if (result.decision === 'reject_unpersisted') {
    const reason: BotRoundStandaloneRejectReason = result.reason === 'payload_too_large'
      ? 'bot_round_payload_too_large'
      : (result.stage === 'in_flight' ? 'bot_round_in_flight_queue_full' : 'bot_round_confirm_queue_full');
    const noticeKey = result.reason === 'payload_too_large'
      ? `payload_too_large:msg:${input.messageId}`
      : `reject_unpersisted:${result.stage}:msg:${input.messageId}`;
    logger.warn(
      `[bot-round:${input.larkAppId}] rejected unpersisted bot msg=${input.messageId.substring(0, 12)} `
      + `topic=${result.topicKey.substring(0, 12)} reason=${reason}`,
    );
    if (result.reason === 'queue_full' && input.primary) {
      input.onOutcome?.({ kind: 'retry', reason });
    } else {
      await notifyStandaloneRejection(reason, result.topicKey, input.peerKey, noticeKey);
      input.onOutcome?.({ kind: 'rejected', reason });
    }
    return false;
  }
  if (result.decision === 'defer_in_flight') {
    if (result.overflow) {
      const reason: BotRoundStandaloneRejectReason = result.overflowReason === 'payload_too_large'
        ? 'bot_round_payload_too_large'
        : 'bot_round_in_flight_queue_full';
      const noticeKey = result.overflowReason === 'payload_too_large'
        ? `payload_too_large:msg:${input.messageId}`
        : `in_flight_queue_full:${result.inFlightCycleKey}`;
      logger.warn(
        `[bot-round:${input.larkAppId}] could not defer burst bot msg=${input.messageId.substring(0, 12)} `
        + `topic=${result.topicKey.substring(0, 12)} held=${result.heldCount} reason=${reason}`,
      );
      if (result.overflowReason === 'queue_full' && input.primary) {
        input.onOutcome?.({ kind: 'retry', reason });
      } else {
        await notifyStandaloneRejection(reason, result.topicKey, result.peerKey, noticeKey);
        input.onOutcome?.({ kind: 'rejected', reason });
      }
      return false;
    }
    logger.info(
      `[bot-round:${input.larkAppId}] deferred burst bot msg=${input.messageId.substring(0, 12)} `
      + `topic=${result.topicKey.substring(0, 12)} completed=${result.completedRounds} inFlight=${result.inFlightRounds}/${result.budgetRounds} held=${result.heldCount}`,
    );
    input.onOutcome?.({ kind: 'deferred_in_flight', reason: 'bot_round_deferred_in_flight' });
    return false;
  }
  if (result.decision === 'drop_stopped') {
    logger.info(
      `[bot-round:${input.larkAppId}] dropped bot msg=${input.messageId.substring(0, 12)} `
      + `(topic=${result.topicKey.substring(0, 12)} stopped until human speaks)`,
    );
    input.onOutcome?.({ kind: 'stopped', reason: 'bot_round_stopped_until_human' });
    return false;
  }
  if (result.decision === 'pause') {
    logger.info(
      `[bot-round:${input.larkAppId}] paused topic=${result.topicKey.substring(0, 12)} `
      + `after ${result.completedRounds}/${result.budgetRounds} rounds msg=${input.messageId.substring(0, 12)}`,
    );
    const effectivePeerKey = result.peerKey;
    const pauseFence = {
      pauseSeq: result.pauseSeq,
      ownerId: result.pauseNoticeOwner,
      token: result.pauseNoticeToken,
    };
    if (result.sendPauseNotice) {
      const notice = buildBotRoundPauseNoticeText({
        peerName: result.peerName ?? input.peerName,
        peerKey: effectivePeerKey,
        limit: result.budgetRounds,
        locale: localeForBot(input.larkAppId),
      });
      const uuid = `bot-round-pause:${input.larkAppId}:${input.chatId}:${result.topicKey}:${effectivePeerKey}:${result.pauseSeq}`;
      try {
        const receiptId = await replyMessage(input.larkAppId, result.targetMessageId, notice, 'text', result.replyInThread, uuid);
        if (typeof receiptId === 'string' && receiptId.trim().length > 0) {
          store.markPauseNoticeSent(input.larkAppId, input.chatId, result.topicKey, effectivePeerKey, pauseFence);
        } else {
          store.rollbackPauseNotice(input.larkAppId, input.chatId, result.topicKey, effectivePeerKey, pauseFence);
          if (input.primary) {
            input.onOutcome?.({ kind: 'retry', reason: 'bot_round_pause_notice_missing_receipt' });
            return false;
          }
          if (!isHistoricalBackfill) {
            scheduleBotRoundOnlineRecovery({
              appId: input.larkAppId,
              dataDir: config.session.dataDir,
              ownerId: input.ownerId,
              isPairResetAuthorized: checkPairReset,
            });
          }
        }
      } catch (err) {
        logger.warn(`[bot-round:${input.larkAppId}] pause notice failed: ${err}`);
        store.rollbackPauseNotice(input.larkAppId, input.chatId, result.topicKey, effectivePeerKey, pauseFence);
        if (input.primary) {
          input.onOutcome?.({ kind: 'retry', reason: 'bot_round_pause_notice_send_failed' });
          return false;
        }
        if (!isHistoricalBackfill) {
          scheduleBotRoundOnlineRecovery({
            appId: input.larkAppId,
            dataDir: config.session.dataDir,
            ownerId: input.ownerId,
            isPairResetAuthorized: checkPairReset,
          });
        }
      }
    }
    input.onOutcome?.({ kind: 'paused', reason: 'bot_round_paused_until_human' });
    return false;
  }
  if (result.decision === 'confirm_held') {
    if (result.overflow) {
      const reason: BotRoundStandaloneRejectReason = result.overflowReason === 'payload_too_large'
        ? 'bot_round_payload_too_large'
        : 'bot_round_confirm_queue_full';
      const noticeKey = result.overflowReason === 'payload_too_large'
        ? `payload_too_large:msg:${input.messageId}`
        : `confirm_queue_full:${result.nonce}`;
      logger.warn(
        `[bot-round:${input.larkAppId}] could not hold bot msg=${input.messageId.substring(0, 12)} `
        + `topic=${result.topicKey.substring(0, 12)} held=${result.heldCount} reason=${reason}`,
      );
      if (result.overflowReason === 'queue_full' && input.primary) {
        input.onOutcome?.({ kind: 'retry', reason });
      } else {
        await notifyStandaloneRejection(reason, result.topicKey, result.peerKey, noticeKey);
        input.onOutcome?.({ kind: 'rejected', reason });
      }
      return false;
    }
    logger.info(
      `[bot-round:${input.larkAppId}] held bot msg=${input.messageId.substring(0, 12)} `
      + `topic=${result.topicKey.substring(0, 12)} held=${result.heldCount} overflow=${result.overflow} dup=${result.duplicate}`,
    );
    input.onOutcome?.({ kind: 'held', reason: 'bot_round_held_pending_confirmation' });
    return false;
  }

  // decision === 'confirm_new'
  const effectivePeerKey = result.peerKey;
  const emitConfirmNewOverflowOutcome = async (): Promise<boolean> => {
    if (!result.overflow) return false;
    const reason: BotRoundStandaloneRejectReason = result.overflowReason === 'payload_too_large'
      ? 'bot_round_payload_too_large'
      : 'bot_round_confirm_queue_full';
    const noticeKey = result.overflowReason === 'payload_too_large'
      ? `payload_too_large:msg:${input.messageId}`
      : `confirm_queue_full:${result.nonce}`;
    if (result.overflowReason === 'queue_full' && input.primary) {
      input.onOutcome?.({ kind: 'retry', reason });
    } else {
      await notifyStandaloneRejection(reason, result.topicKey, effectivePeerKey, noticeKey);
      input.onOutcome?.({ kind: 'rejected', reason });
    }
    return true;
  };
  if (result.coalescedWithLocalPeerCard) {
    logger.info(
      `[bot-round:${input.larkAppId}] coalesced confirm card with active local peer card `
      + `chat=${input.chatId.substring(0, 12)} topic=${result.topicKey.substring(0, 12)}`,
    );
    if (!(await emitConfirmNewOverflowOutcome())) {
      input.onOutcome?.({ kind: 'held', reason: 'bot_round_held_coalesced' });
    }
    return false;
  }
  const cardJson = buildBotRoundConfirmCard({
    appId: input.larkAppId,
    chatId: input.chatId,
    topicKey: result.topicKey,
    peerKey: effectivePeerKey,
    peerName: result.peerName ?? input.peerName,
    nonce: result.nonce,
    completedRounds: result.completedRounds,
    budgetRounds: result.budgetRounds,
    continueStep: result.continueStep,
    heldCount: result.heldCount,
    locale: localeForBot(input.larkAppId),
  });
  const uuid = `bot-round-card:${input.larkAppId}:${result.nonce}`;
  try {
    const cardMsgId = await replyMessage(input.larkAppId, result.targetMessageId, cardJson, 'interactive', result.replyInThread, uuid);
    if (cardMsgId) {
      store.attachPendingCardMessageId(input.larkAppId, input.chatId, result.topicKey, effectivePeerKey, result.nonce, cardMsgId);
      if (!(await emitConfirmNewOverflowOutcome())) {
        input.onOutcome?.({ kind: 'held', reason: 'bot_round_held_pending_confirmation' });
      }
      return false;
    }
    store.markPendingCardSendFailed(input.larkAppId, input.chatId, result.topicKey, effectivePeerKey, result.nonce);
    if (input.primary) {
      input.onOutcome?.({ kind: 'retry', reason: 'bot_round_confirm_card_missing_receipt' });
      return false;
    }
    if (!isHistoricalBackfill) {
      scheduleBotRoundOnlineRecovery({
        appId: input.larkAppId,
        dataDir: config.session.dataDir,
        ownerId: input.ownerId,
        isPairResetAuthorized: checkPairReset,
      });
    }
  } catch (err) {
    logger.warn(`[bot-round:${input.larkAppId}] confirm card send failed (retained pending for recovery): ${err}`);
    store.markPendingCardSendFailed(input.larkAppId, input.chatId, result.topicKey, effectivePeerKey, result.nonce);
    if (input.primary) {
      input.onOutcome?.({ kind: 'retry', reason: 'bot_round_confirm_card_send_failed' });
      return false;
    }
    if (!isHistoricalBackfill) {
      scheduleBotRoundOnlineRecovery({
        appId: input.larkAppId,
        dataDir: config.session.dataDir,
        ownerId: input.ownerId,
        isPairResetAuthorized: checkPairReset,
      });
    }
  }
  if (!(await emitConfirmNewOverflowOutcome())) {
    input.onOutcome?.({ kind: 'held', reason: 'bot_round_held_pending_card_retry' });
  }
  return false;
}

/** 把自助申请卡投到管理员私聊。返回 false = 没发出去（owner 维度超限或发送失败），由调用方撤 pending。 */
async function sendGrantRequestToApproverDm(o: {
  larkAppId: string;
  chatId: string;
  requesterOpenId: string;
  target: GrantTarget;
  approver: string;
  nonce: string;
  quota: number | undefined;
  durationMs: number | undefined;
  delivery: 'dm_p2p' | 'dm_group';
}): Promise<boolean> {
  const reservedAt = Date.now();
  if (!tryReserveOwnerDmSlot(o.larkAppId, o.approver, reservedAt)) {
    logger.info(`[grant:${o.larkAppId}] owner DM request-card cap reached; not forwarding request from ${o.requesterOpenId.substring(0, 12)} in ${o.chatId.substring(0, 12)}`);
    return false;
  }
  const chatName = o.delivery === 'dm_group'
    ? (await getChatName(o.larkAppId, o.chatId).catch(() => null)) ?? `${o.chatId.slice(0, 10)}…`
    : undefined;
  const card = buildGrantCard(
    {
      ownerOpenId: o.approver,
      targets: [o.target],
      chatId: o.chatId,
      nonce: o.nonce,
      mode: 'request',
      quota: o.quota,
      durationMs: o.durationMs,
      delivery: o.delivery,
      chatName,
    },
    localeForBot(o.larkAppId),
  );
  try {
    await sendUserMessage(o.larkAppId, o.approver, card, 'interactive');
    logger.info(`[grant:${o.larkAppId}] request card forwarded to approver DM (${o.delivery}) for ${o.requesterOpenId.substring(0, 12)} in ${o.chatId.substring(0, 12)}`);
    return true;
  } catch (err) {
    releaseOwnerDmSlot(o.larkAppId, o.approver, reservedAt);
    logger.warn(`[grant:${o.larkAppId}] forwarding request card to approver DM failed: ${err}`);
    return false;
  }
}

// ─── Group message access check ──────────────────────────────────────────

/**
 * 群负责人顶层免 @ 寻址：发送者有对话权限、本 bot 开了 `chatManagerEnabled`、消息在普通群
 * 顶层（不在话题里）、没有点名别的成员，且本 bot 确实是本群负责人。
 *
 * checkGroupMessageAccess 的免 @ 放行，与共享回复模式下「群负责人接的消息也开话题」
 * （`chatManagerSharedTopic`）共用这一条判定，两处条件不会各自漂移。isChatManager 先查本地
 * 认领记录，只有本 bot 认领过本群时才去飞书读群描述，所以放在最后。
 */
async function addressedAsChatManager(
  larkAppId: string,
  message: any,
  chatId: string,
  isAllowed: boolean,
  senderOpenId?: string,
  mentionsOtherInChat?: () => Promise<boolean>,
): Promise<boolean> {
  if (!isAllowed
      || getBot(larkAppId).config.chatManagerEnabled !== true
      || message.chat_type !== 'group'
      || !!message.root_id
      || !!message.thread_id) {
    return false;
  }
  if (!await isChatManager(larkAppId, chatId)) {
    return false;
  }
  if (!mentionsAnotherMember(larkAppId, message)) {
    return true;
  }
  const hasInChatOtherMention = mentionsOtherInChat
    ? await mentionsOtherInChat()
    : await mentionsAnotherInChatMember(larkAppId, message, chatId, senderOpenId, isAllowed);
  return !hasInChatOtherMention;
}

/**
 * Check group message addressing:
 * - 'allowed'     -> sender is allowed, bot was @mentioned or enabled solo-group bypass applies
 * - 'not_allowed' -> bot was @mentioned but sender is not in allowlist
 * - 'ignore'      -> not addressed to bot at all
 */
export async function checkGroupMessageAccess(
  larkAppId: string, message: any, chatId: string, senderOpenId: string | undefined, memberUnionId?: string,
  groupStatsOptions?: {
    requireFresh?: boolean;
    snapshot?: { userCount: number; botCount: number };
    /** Reuse the current event's fail-closed manager lookup when routing already performed it. */
    chatManagerAddressed?: () => Promise<boolean>;
  },
): Promise<'allowed' | 'not_allowed' | 'ignore'> {
  const mentioned = isBotMentioned(larkAppId, message, senderOpenId);
  // 群消息访问检查只在人路径调用，union 走 memberUnionId 腿（不进 bot-trust），chatType 明确为 'group'。
  const isAllowed = canTalk(larkAppId, chatId, senderOpenId, undefined, memberUnionId, 'group');

  logger.debug(`Check group message access: mentioned=${mentioned}, isAllowed=${isAllowed}`);
  if (mentioned) {
    return isAllowed ? 'allowed' : 'not_allowed';
  }

  // An owner-selected manager adds top-level addressing only, not permissions
  // or ownership of independent topics. Explicit mentions keep their usual path.
  // Gated per bot by `chatManagerEnabled` (default off): a disabled bot stops
  // answering un-@ messages as manager without touching the group name/marker.
  const managerAddressed = groupStatsOptions?.chatManagerAddressed
    ? await groupStatsOptions.chatManagerAddressed()
    : await addressedAsChatManager(larkAppId, message, chatId, isAllowed, senderOpenId);
  if (managerAddressed) {
    return 'allowed';
  }

  // No @mention — the enabled solo-group bypass requires both a sole human
  // and a sole bot. With multiple bots, require @mention to disambiguate.
  //
  // 若消息 @ 了别的具体成员（mentionsAnotherMember），缓存里的 {1,1} 不可信：
  // 可能是刚拉进新 bot 的 TTL 窗口（「用户 @ 新 bot、老 bot 跟着回复」），所以
  // 带 revalidateSolo 重查真实人数，重查失败按多人处理。但 @ 本身不能当作
  // 「群不是 1人1bot」的证据——飞书允许 @ 群外的人（比如在正文里交代「review
  // 完让 @某人 合码」），重查后仍是 1人1bot 就照常放行。调用方（relax 条款）
  // 传来的 snapshot 已按同样规则取得。群聊 @ 策略 never/ambient 在 relax 条款
  // 已先行结算，这里不受影响。
  if (isAllowed && isSoloGroupMentionBypassEnabled(larkAppId, chatId)) {
    const { userCount, botCount } = groupStatsOptions?.snapshot
      ?? await getGroupStats(larkAppId, chatId, {
        requireFresh: groupStatsOptions?.requireFresh,
        revalidateSolo: mentionsAnotherMember(larkAppId, message),
      });
    logger.debug(`Group user count: ${userCount}, bot count: ${botCount}`);
    if (userCount <= 1 && botCount <= 1) {
      return 'allowed';
    }
  }

  return 'ignore';
}

// ─── Event callbacks ─────────────────────────────────────────────────────

function hostedRoutingTurnSource(): Pick<RoutingContext, 'turnSourceRef'> {
  const turnSourceRef = hostedIngressTurnSourceRef();
  return turnSourceRef ? { turnSourceRef } : {};
}

/** Routing context computed from the incoming message — describes the
 *  conversational unit (`scope`) and the addressing key (`anchor`) used
 *  throughout the rest of the system. The dispatcher computes this once
 *  per message and hands it to the daemon's session handlers, so the
 *  daemon never has to re-derive it. */
export interface RoutingContext {
  secretaryOrigin?: import('../../secretary-v2/unified.js').SecretaryOrigin;
  chatId: string;
  /** message_id of the inbound message that triggered this routing. */
  messageId: string;
  chatType: 'group' | 'p2p';
  /** 'thread' → reply_in_thread to a (real or freshly seeded) thread root.
   *  'chat'   → plain message to the chat (no threading). */
  scope: 'thread' | 'chat';
  /** Routing key. `chatId` for chat-scope, the thread root id for
   *  thread-scope (an existing rootMessageId, or this messageId when
   *  it's the seed of a brand-new thread). A beforeSessionTurn hook may
   *  replace it with a daemon-owned synthetic anchor for a dedicated receiver
   *  session; the visible chatId/scope remain unchanged. */
  anchor: string;
  /** Opaque daemon-memory reference captured from authenticated hosted delivery. */
  turnSourceRef?: string;
  /** Daemon-only validated principal-lane or personal-substitute registry key.
   * Never derived from display text and never used as a Lark destination. */
  runtimeRoutingAnchor?: string;
  /** Authenticated personal-substitute privilege lane, including bare slash
   * commands that deliberately have no substituteTrigger. Internal only. */
  personalSubstituteSessionLane?: import('../../core/personal-substitute-session-lane.js').PersonalSubstituteSessionLane;
  /** Current chat-trust evidence for a bare slash command without a
   * substituteTrigger. Daemon admission must not treat it as internal bridge
   * evidence when reusing an existing read-only session. */
  personalSubstituteTrust?: import('../../core/substitute-mode-policy.js').SubstituteReadOnlyTurnPolicy;
  /** Current-sender Bot read-only decision, recomputed by daemon admission. */
  botReadOnly?: import('../../core/bot-read-only-admission.js').BotReadOnlyTurnDecision;
  /** Authenticated event evidence used only for daemon-side recomputation. */
  botReadOnlySender?: { openId?: string; userId?: string; unionId?: string; senderType?: string };
  /** The inbound message was sent at the top level of a regular group. This
   * remains true in `new-topic` mode even though its conversational route was
   * rewritten to a fresh thread, allowing sessionless group UI to stay flat. */
  regularGroupTopLevel?: boolean;
  /** Chat-scope shared-topic reply target for this turn, if any. */
  replyRootId?: string;
  /** Daemon-verified original root for a thin native-topic event without root_id.
   *  Used for ask/session placement only; never inferred from messageId. */
  recoveredThreadRootId?: string;
  /** Set when the turn folded into the group chat-scope session from a Lark
   *  thread whose root was deliberately NOT used as `replyRootId` (an
   *  after-the-fact topic). The reply stays flat, but the session must still be
   *  registered under this root so a later NON-@ message inside that topic
   *  folds back here instead of forking a new thread-scope session. */
  foldedRootId?: string;
  /** 本次路由的 thread-scope 是 `/t` / 指令头翻出来的（maybeApplyForceTopicOverride），
   *  不是消息本来的位置。handler 侧的授权闸靠它认出「这条路是命令挣来的」。 */
  forceTopicApplied?: boolean;
  /** Command prompt that should be sent to the CLI instead of raw text. */
  promptOverride?: string;
  /** Daemon-set: recovered from history after a long ingress gap; prompt builders
   * tell the CLI it is answering a delayed message. Never read from message text. */
  ingressGapDelivery?: { createdAt: number };
  /** Durable VC routing succeeded but the bounded pre-turn catch-up did not.
   * Prompt builders must surface this instead of pretending context is fresh. */
  vcMeetingContextMayLag?: boolean;
  /** The receiver belongs to an ended meeting whose final delivery is sealed.
   * Explicit human follow-ups still reuse that transcript, but meeting-side
   * effects remain closed. */
  vcMeetingContextLifecycle?: 'active' | 'sealed';
  /** Daemon-derived authority snapshot for an explicit human IM turn routed
   * into one dedicated meeting receiver. Never populated from message text. */
  vcMeetingImTurnOrigin?: VcMeetingImTurnOrigin;
  /** Built-in daemon control commands never enter a CLI and therefore do not
   * require the actor's external execution credential. */
  externalAuthorizationExempt?: boolean;
  /** Metadata for the summary command that produced promptOverride. */
  summaryCommand?: SummaryCommandRuntimeContext;
  /** This turn was triggered by @mentioning a configured substitute person. */
  substituteTrigger?: import('../../types.js').SubstituteTrigger;
  directGroupBotMention?: boolean;
  /** Authenticated generic imUserBridge ingress. Personal policy replaces Bot
   * canTalk/allowedUsers and no Bot chat metadata lookup is required. */
  personalBridgeInbound?: true;
  /** Direct user-token P2P polling on the selected private Bot. */
  nativeP2pSubstituteInbound?: true;
  /** Direct user-token group polling; Bot-dependent chat/message reads are forbidden. */
  nativeGroupSubstituteInbound?: true;
  /** 本轮由免@ 斜杠命令（commandTriggers）触发；带配置的模板与本条消息的参数。 */
  commandTrigger?: CommandTriggerMatch;
  /** 不 @ 的话题回复只因「本话题有接受文字作答的问题卡」被群聊闸放行：daemon 只拿它
   *  结算问题卡，卡没收下就丢弃，不作为新一轮输入进会话（见 pendingAskTakesTopicTextReply）。 */
  askTextReplyOnly?: boolean;
  /** This turn was triggered by a configured group message listener. */
  messageListener?: MessageListenerMatch;
  /** True once a read-only plugin observation has been emitted for this admitted
   *  inbound message, preventing duplicate emissions on canonical-owner reroutes. */
  observationEmitted?: boolean;
  /** This turn arrived in another group's thread on a message sent by this
   *  bot's session in `sourceChatId` (follow-thread-at). */
  crossChatThreadFollowUp?: import('../../services/cross-chat-thread-binding.js').CrossChatFollowedThreadMatch;
  /** Daemon-minted turn created after a requester accepted a Completion
   * Proposal. It has no native inbound Lark message, so consumers must not
   * emit message reactions, quote its synthetic turn id, or run unrelated
   * inbound-message hooks. */
  completionProposalContinuation?: true;
  /** Daemon-minted turn triggered by a Feishu `im.message.reaction.created_v1`
   *  event on a message authored by this bot. It has no native inbound message
   *  id, so downstream handlers must not attach turn-received reactions to or
   *  quote the synthetic turn id, nor treat it as a group-rename seed or
   *  pending-ask text answer. */
  reactionEventTrigger?: {
    targetMessageId: string;
    emojiType: string;
  };
  /** Earlier topic seed coalesced into this root-linked clarification. */
  forwardSeedData?: any;
  /** runtime 级联的正文项以同一条消息重入 handleThreadReply 时置位：跳过已在首次入站跑过的
   *  一次性副作用（thread.reply hook、learnFromMentions），且不被级联在飞的推迟闸拦住。 */
  cascadeBodyReentry?: true;
  /** An already-authorized effort command re-enters ordinary task admission. */
  effortTaskReentry?: true;
  /** Daemon-only re-entry after the slash guards accepted a cold-start-capable
   * passthrough for a dormant session. The ordinary admission path supplies the
   * same quota/ownership/start-claim/refork fences as text, while the refork
   * boundary keeps the command literal for prompt_ready delivery. Never derive
   * this from message text or serialized event metadata. */
  dormantRawPassthroughReentry?: { cmd: string; commandContent: string };
  /**
   * Topic-lease message-claim candidacy finalized in the group gate. The atomic
   * claim is taken only inside dispatchHumanMessageViaHandlers AFTER
   * external-authorization admission and immediately before handler dispatch, so
   * a message parked for external authorization (and its later replay) has not
   * already left a claim that would make the replay hit the early claimed-drop.
   */
  topicLeaseClaim?: { eligible: boolean; candidate: boolean };
  /** Host-accepted structured input; never populated from message metadata. */
  acceptedInput?: AcceptedCommandInput;
  /** Set by the session-group birth flow (p2pMode='group') after it has
   *  re-homed this turn from a DM into a freshly-created session group —
   *  prevents the birth logic from re-triggering on the rewritten context. */
  sessionGroupBirth?: boolean;
  /** This turn was already AUTHORIZED and CHARGED against the source DM, before
   * any session-group side effect was allowed (a quota denial must create no
   * Feishu chat). Set only by the birth flow, immediately after that gate
   * returned true — so the rewritten group turn must neither charge it twice
   * NOR re-decide authorization: the new chat cannot yet carry any chat-scoped
   * grant, so a recheck there only ever produces false negatives, and dropping
   * an already-charged turn is exactly the "charged, then lost the task"
   * failure. See enforceMessageQuotaForCliInput's alreadyAuthorizedAndCharged. */
  sessionGroupQuotaConsumed?: boolean;
  /** Session-group birth only: the birth flow already scheduled the AI title
   *  from its own text peek (a text/post seed). Non-text seeds leave it unset,
   *  because that peek yields nothing for them — the recursed handleNewTopic
   *  schedules from the FULLY PARSED content instead (merge_forward expanded,
   *  audio transcribed). Exactly one of the two sites runs per birth: the title
   *  service is idempotent, but only via its async in-flight/titled guards, so
   *  a duplicate call still burns a bounded retry round. */
  sessionGroupTitleScheduled?: boolean;
  /** Session-group birth only: the in-group intro message id used as the
   *  turn's REPLY anchor (quote target / session rootMessageId), so the first
   *  turn's outputs land in the group. `messageId` stays the ORIGINAL inbound
   *  DM message id — resource downloads and merge-forward expansion must keep
   *  using it (the resource keys belong to the source message, PR review P1). */
  replyAnchorMessageId?: string;
  larkAppId: string;
  /** 本轮 inbound 的接纳阶段标记，由 daemon 的普通消息入口初始化、各接纳点翻转。
   *  必须是共享 mutable box 而非布尔字段：reroute 交接会浅拷贝 ctx
   *  （`{ ...ctx, scope, anchor }`），box 引用随拷贝共享，接纳发生在拷贝之后
   *  也能被最外层 ingress catch 看到。admitted 为 true 后该 catch 不得再提示
   *  重发——本轮已进 durable queue / worker，重发会让同一任务再次入队执行。 */
  ingressAdmission?: {
    admitted: boolean;
    retryReason?: string;
    /** See DurableInboxPrimaryDispatchResult.progressToken. */
    retryProgressToken?: string;
  };
  /** Trusted group provenance of a conversation physically delivered in a DM. */
  oncallPrivateIntake?: OncallPrivateIntake;
  /** Ephemeral durable-primary claim identity; never persisted in Session. */
  durablePrimaryDispatch?: {
    attempt: number;
    signal: AbortSignal;
    admissionEvidence?: { inputReachedWorker: boolean };
  };
  /**
   * Scoped to listener precheck only: records whether precheck already ran
   * `resolveNonsupportMessage` on `data` (`'resolved'` lets handleNewTopic skip
   * a duplicate REST fetch; `'failed'` lets handleNewTopic retry). Left unset
   * on non-precheck and durable history-recovery paths so baseline behavior is
   * unchanged.
   */
  precheckCardResolved?: 'resolved' | 'failed';
  /** Preserve confirmed command state while its task remains in the Inbox. */
  checkpointPreAdmissionSession?: (session: Session, isCurrent?: () => boolean) => Promise<void>;
  /** Durable-primary only: queue one provider effect behind fenced Session admission. */
  queuePostAdmissionOutput?: (output: DurableLarkPostAdmissionOutput) => void;
  /** Durable-primary only: queue one lifecycle control after Session admission. */
  queuePostAdmissionControl?: (event: DurableInboxEvent) => void;
  /** Durable-primary only: read the canonical Session before creating a local row. */
  readPrimarySession?: (sessionKey: string) => Promise<Session | undefined>;
}

// Claims stay in memory just like the dedup ledger itself. A WeakMap avoids
// serializing functions into forward-followup journals while retaining the lease
// across delayed payloads and shallow payload copies that reuse the same ctx.
const personalSubstituteDispatchClaims = new WeakMap<RoutingContext, PersonalSubstituteMessageDedupClaim>();

type ForwardFollowupKind = 'topic-seed' | 'chat-forward';

interface PendingForwardTopicPayload {
  data: any;
  ctx: RoutingContext;
  ownsSession: boolean;
  beforeDispatch?: () => void;
  /** Runtime-only, attached after a forward leaves the persistent buffer. */
  seedOrder?: { previous?: Promise<void>; release(): void };
  ensurePrimaryOwner?: () => Promise<'none' | 'owned' | 'retry'>;
  /** Seed auto-started by `autoStartOnNewTopic` (no @). Held under every
   *  mention mode so a root-linked clarification ("forward + comment") that
   *  arrives a moment later pairs with it instead of being dropped as an
   *  un-@ reply in a topic the bot does not own yet (#3784). */
  autoTopicSeed?: boolean;
  /** Distinguishes regular-group chat-scope / p2p non-text forward seeds from
   *  legacy topic-chat new-topic seeds (omitted on older persisted records). */
  forwardKind?: ForwardFollowupKind;
}

function ingressGapDeliveryContext(data: any, message: any): Pick<RoutingContext, 'ingressGapDelivery'> {
  return data?.__durableRecovery?.ingressGap === true && Number.isFinite(Number(message?.create_time))
    ? { ingressGapDelivery: { createdAt: Number(message.create_time) } }
    : {};
}

function listenerRoutingContext(input: {
  data: any;
  match: MessageListenerMatch;
  chatId: string;
  messageId: string;
  chatType: 'group' | 'p2p';
  larkAppId: string;
}): PendingForwardTopicPayload {
  const replyInChat = input.match.replyMode === 'chat';
  return {
    data: input.data,
    ctx: {
      chatId: input.chatId,
      messageId: input.messageId,
      chatType: input.chatType,
      larkAppId: input.larkAppId,
      scope: replyInChat ? 'chat' : 'thread',
      anchor: input.match.replyMode === 'none' ? messageListenerTaskAnchor(input.messageId) : replyInChat ? input.chatId : input.messageId,
      regularGroupTopLevel: replyInChat,
      messageListener: input.match,
      ...ingressGapDeliveryContext(input.data, input.data.message),
    },
    ownsSession: false,
  };
}

const MESSAGE_LISTENER_POLL_INTERVAL_MS = Math.max(
  5_000,
  Number(process.env.BOTMUX_MESSAGE_LISTENER_POLL_INTERVAL_MS) || 30_000,
);
const MESSAGE_LISTENER_BACKFILL_WINDOW_MS = Math.max(
  60_000,
  Number(process.env.BOTMUX_MESSAGE_LISTENER_BACKFILL_WINDOW_MS) || 30 * 60_000,
);
const MESSAGE_LISTENER_BACKFILL_SCAN_LIMIT = Math.max(
  1,
  Number(process.env.BOTMUX_MESSAGE_LISTENER_BACKFILL_SCAN_LIMIT) || 100,
);
const MESSAGE_LISTENER_BACKFILL_PAGE_SIZE = Math.min(50, Math.max(
  1,
  Number(process.env.BOTMUX_MESSAGE_LISTENER_BACKFILL_PAGE_SIZE) || 50,
));
/**
 * 单个群的 chat-history 拉取截止时间（含翻页）。到点即 abort 底层请求并跳过该群，
 * 避免某次请求卡住把整轮轮询（以及 in-flight 锁）永久挂住。
 */
const MESSAGE_LISTENER_CHAT_REQUEST_TIMEOUT_MS = Math.max(
  1_000,
  Number(process.env.BOTMUX_MESSAGE_LISTENER_REQUEST_TIMEOUT_MS) || 15_000,
);
/** 轮询前 bot open_id 探测的等待上限（探测本身是共享 in-flight，不可取消，只限时等待）。 */
const MESSAGE_LISTENER_OPEN_ID_PROBE_TIMEOUT_MS = 10_000;
/**
 * 整轮轮询的看门狗：兜住单请求超时覆盖不到的卡点（成员解析、文档标题、分发等）。
 * 到点即 abort 本轮并释放 in-flight 锁，下一拍重新开始；被放弃的那轮在 abort 后
 * 不再分发任何消息。默认取较宽的 2 分钟，避免误杀群多但仍在推进的正常轮次。
 */
const MESSAGE_LISTENER_POLL_RUN_TIMEOUT_MS = Math.max(
  MESSAGE_LISTENER_CHAT_REQUEST_TIMEOUT_MS + 5_000,
  Number(process.env.BOTMUX_MESSAGE_LISTENER_POLL_RUN_TIMEOUT_MS) || 120_000,
);

/**
 * 在 deadline 内跑一个可取消的异步任务：到点（或外层 parent 被 abort）时 abort
 * 传给任务的 signal 并立即 reject，不等任务自己收尾——即使底层请求无视 signal
 * 永不返回，调用方也能继续往下走。
 */
function runWithAbortDeadline<T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  label: string,
  parent?: AbortSignal,
  makeTimeoutError?: (error: Error) => Error,
): Promise<T> {
  const controller = new AbortController();
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      parent?.removeEventListener('abort', onParentAbort);
      fn();
    };
    const fail = (err: Error) => finish(() => {
      controller.abort(err);
      reject(err);
    });
    const onParentAbort = () => fail(new Error(`${label} aborted`));
    const timer = setTimeout(() => {
      const error = new Error(`${label} timed out after ${timeoutMs}ms`);
      fail(makeTimeoutError?.(error) ?? error);
    }, timeoutMs);
    if (parent?.aborted) { onParentAbort(); return; }
    parent?.addEventListener('abort', onParentAbort, { once: true });
    let task: Promise<T>;
    try {
      task = run(controller.signal);
    } catch (err) {
      finish(() => reject(err));
      return;
    }
    task.then(
      value => finish(() => resolve(value)),
      err => finish(() => reject(err)),
    );
  });
}

/**
 * 每个 (larkAppId, chatId) 监听的熔断状态。message-listener 的轮询由
 * runMessageListenerPoll 带看门狗整轮驱动（保留游标/超时语义），这里只做
 * per-chat 的终态分类、熔断摘除与一次性 owner 告警——永久错误（bot 被移出
 * 群 230002、文档失权等）连续命中后跳过该群，不再每 30s 空转。
 *
 * 熔断期间以慢探测节拍放行一次请求：bot 被重新拉回群后无需重启即自动回岗。
 */
const LISTENER_PERMANENT_THRESHOLD = 3;
const LISTENER_PROBE_INTERVAL_MS = 10 * 60_000;
/**
 * 管理员熔断私信按 app 去重的窗口。应用级故障（凭据/全站权限被撤）会让所有群
 * 同时返回永久错误，逐群私信会形成告警风暴；同一 app 在窗口内只发第一条，
 * 其余在日志里逐群记录，窗口过后新熔断的群允许再报一次。
 */
const LISTENER_ALERT_DEDUPE_MS = LISTENER_PROBE_INTERVAL_MS;
let listenerNow: () => number = () => Date.now();
const listenerCircuits = new ListenerCircuitBreaker({
  permanentThreshold: LISTENER_PERMANENT_THRESHOLD,
  probeIntervalMs: LISTENER_PROBE_INTERVAL_MS,
  now: () => listenerNow(),
});
const lastListenerAlertAt = new Map<string, number>();

function listenerCircuitKey(larkAppId: string, chatId: string): string {
  return `${larkAppId}:${chatId}`;
}

export function __resetListenerCircuitsForTest(): void {
  listenerCircuits.clear();
  lastListenerAlertAt.clear();
  listenerNow = () => Date.now();
}

/** 测试用：注入熔断/告警共用的时钟（传 null/undefined 恢复真实时钟）。 */
export function __setListenerClockForTest(now: (() => number) | null | undefined): void {
  listenerNow = now ?? (() => Date.now());
  lastListenerAlertAt.clear();
}

/**
 * 熔断中的群是否在本拍放行一次慢探测。未熔断返回 true（正常轮询）。
 */
function listenerChatAllowed(larkAppId: string, chatId: string): boolean {
  return listenerCircuits.shouldPoll(listenerCircuitKey(larkAppId, chatId));
}

function listenerChatSucceeded(larkAppId: string, chatId: string): void {
  listenerCircuits.resume(listenerCircuitKey(larkAppId, chatId));
}

async function listenerChatFailed(
  larkAppId: string,
  chatId: string,
  err: unknown,
): Promise<void> {
  const classified = classifyLarkError(err);
  if (classified.classification !== 'permanent') return; // 瞬时错误：本轮 warn，下轮继续，不退避
  const key = listenerCircuitKey(larkAppId, chatId);
  const justOpened = listenerCircuits.recordPermanent(key);
  if (!justOpened) return;
  const codePart = classified.larkCode ? `（code ${classified.larkCode}）` : '';
  logger.warn(`[message-listener:${larkAppId}] circuit OPEN for chat=${chatId.substring(0, 12)} code=${classified.larkCode ?? '?'}`);
  // 应用级故障会同时熔断多个群：私信按 app 节流一个窗口，避免逐群告警风暴。
  const now = listenerNow();
  const lastAlertAt = lastListenerAlertAt.get(larkAppId) ?? 0;
  if (now - lastAlertAt < LISTENER_ALERT_DEDUPE_MS) {
    logger.warn(`[message-listener:${larkAppId}] circuit OPEN for chat=${chatId.substring(0, 12)} suppressed duplicate admin DM (app alerted ${now - lastAlertAt}ms ago)`);
    return;
  }
  const bot = getBot(larkAppId) as BotState | undefined;
  const adminOpenId = bot ? getAdminOpenId(bot) : undefined;
  if (!adminOpenId) return;
  const dm =
    `[botmux] 群消息监听已自动熔断：${chatId}\n` +
    `原因：该群连续 ${LISTENER_PERMANENT_THRESHOLD} 次返回永久错误${codePart}（${classified.message.slice(0, 120)}），` +
    `通常是 bot 被移出群或群已解散。\n` +
    `现状：已停止对该群的常规轮询，改为每 ${Math.round(LISTENER_PROBE_INTERVAL_MS / 60_000)} 分钟探测一次。\n` +
    `恢复：把 bot 重新拉回该群，下一次探测成功后自动恢复监听，无需重启；如不再需要该监听，可在工作台关闭该群的监听。\n` +
    `${Math.round(LISTENER_ALERT_DEDUPE_MS / 60_000)} 分钟内同一应用其它群也熔断时不再逐条私信，` +
    `可在 daemon 日志（botmux logs）中搜索「circuit OPEN for chat=」找到这些群。`;
  lastListenerAlertAt.set(larkAppId, now);
  try {
    await dmAdmin(larkAppId, adminOpenId, dm, `listener circuit open ${chatId.substring(0, 12)}`);
  } catch {
    /* 私信失败保持熔断，不影响状态机；水印已置位，避免失败重试造成消息轰炸 */
  }
}

function enabledMessageListenerChatIds(bot: BotState): string[] {
  const customChatIds = Object.entries(bot.config.groupMessageListenerOverrides ?? {})
    .filter(([, override]) => override?.mode === 'custom' && override.listener.enabled === true && !!override.listener.prompt?.trim())
    .map(([chatId]) => chatId);
  // Keep legacy-only configurations pollable during the rolling migration.
  // bot-registry exposes this compatibility view specifically for callers that
  // have not yet been converted to groupMessageListenerOverrides.
  const legacyChatIds = Object.entries(bot.config.messageListeners ?? {})
    .filter(([, listener]) => listener?.enabled === true && !!listener.prompt?.trim())
    .map(([chatId]) => chatId);
  return [...new Set([...customChatIds, ...legacyChatIds])];
}

function messageCreateTimeMs(message: any): number | undefined {
  const raw = message?.create_time ?? message?.createTime;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

function historyMessageSender(message: any): {
  senderOpenId?: string;
  senderAppId?: string;
  senderUnionId?: string;
  senderTypeRaw?: string;
  senderIdType?: string;
} {
  const sender = message?.sender ?? {};
  // A bot sender is reported by app_id (cli_) in `sender.id`, but with
  // `with_sender_name=true` (which listChatMessagesUntil always sets) Lark also
  // returns `sender.open_bot_id` — the bot's per-app open_id, IDENTICAL to what
  // /members/bots reports and to what the dashboard bot-picker stores. Prefer it
  // so a third-party bot resolves to the same ou_ the include/exclude lists use
  // (otherwise it stays an unresolvable cli_ and never matches an open_id list).
  const senderId = sender.open_bot_id ?? sender.id ?? sender.open_id ?? sender.user_id ?? sender.app_id
    ?? message?.sender_id?.open_id ?? message?.sender_id?.user_id ?? message?.sender_id?.app_id;
  const rawIdType = sender.id_type ?? sender.sender_id_type;
  const senderAppId = sender.app_id ?? (rawIdType === 'app_id' ? sender.id : undefined) ?? message?.sender_id?.app_id;
  const senderUnionId = sender.union_id ?? sender.sender_union_id ?? message?.sender_union_id;
  // open_bot_id is an open_id even though the row's id_type still says app_id.
  const senderIdType = sender.open_bot_id ? 'open_id' : rawIdType;
  const inferredType = sender.sender_type
    ?? message?.sender_type
    ?? ((rawIdType === 'app_id' || senderAppId) ? 'app' : undefined);
  return {
    senderOpenId: typeof senderId === 'string' ? senderId : undefined,
    senderAppId: typeof senderAppId === 'string' ? senderAppId : undefined,
    senderUnionId: typeof senderUnionId === 'string' ? senderUnionId : undefined,
    senderTypeRaw: typeof inferredType === 'string' ? inferredType : undefined,
    senderIdType: typeof senderIdType === 'string' ? senderIdType : undefined,
  };
}

/**
 * 单条消息回读的 items 可能夹带合并转发的子消息或其它 ID 的记录。后续 @ 判定、
 * 身份补齐与派发都只能针对请求的那一条：按 message_id 精确选行；找不到时返回
 * undefined，绝不回退 items[0]，否则事件 A 会把消息 B 派发给下游。
 */
function selectExactReadbackMessage(readback: any, messageId: string): any | undefined {
  if (Array.isArray(readback?.items)) {
    return readback.items.find((item: any) => item?.message_id === messageId);
  }
  const wrapped = readback?.message;
  return wrapped && wrapped?.message_id === messageId ? wrapped : undefined;
}

// 编辑补 @ 和延迟复核共用单条详情回读。飞书也会用业务错误码代替 deleted 行，
// 此时只知道请求的消息 ID，chat_id / chat_type 仍由各入口按原有规则确认。
async function readExactMessageForMention(larkAppId: string, messageId: string): Promise<any> {
  let detail: any;
  try {
    detail = await getMessageDetail(larkAppId, messageId, { userCardContent: false });
  } catch (err) {
    if (classifyMessageGoneError(err)) return { message_id: messageId, deleted: true };
    throw err;
  }
  return selectExactReadbackMessage(detail, messageId);
}

// Recovery-only side channel. Non-enumerable symbols never enter the event
// payload persisted or handed to the original entry; shallow ready copies drop them.
const INGRESS_GAP_DETAIL_CONTENT = Symbol('ingressGapDetailContent');
const INGRESS_GAP_DETAIL_MESSAGE_TYPE = Symbol('ingressGapDetailMessageType');
const INGRESS_GAP_HYDRATED = Symbol('ingressGapHydrated');

function larkReceiveEventFromHistoryMessage(
  message: any,
  chatId: string,
  chatType: 'group' | 'p2p' = 'group',
  options: { preserveBotSenderIdentity?: boolean } = {},
): any {
  const { senderOpenId, senderAppId, senderUnionId, senderTypeRaw, senderIdType } = historyMessageSender(message);
  // sender_type and the ID DOMAIN are independent axes. A bot sender keeps
  // sender_type='app', but when we resolved its identity to an open_id (via
  // sender.open_bot_id, senderIdType==='open_id'), the value MUST go in the
  // open_id slot — the whole downstream chain (message-parser senderId,
  // handleNewTopic owner/quote target, --mention-back) reads sender_id.open_id
  // ONLY. Putting an ou_ into { app_id } both mislabels the field and drops the
  // identity (senderId becomes ''). Choose the key by domain, not by type.
  const isBotSenderType = senderIdType === 'app_id'
    || Boolean(senderAppId)
    || senderTypeRaw === 'app'
    || senderTypeRaw === 'bot';
  const isOpenIdDomain = senderIdType === 'open_id'
    || (typeof senderOpenId === 'string' && senderOpenId.startsWith('ou_'));
  const effectiveSenderUnionId = options.preserveBotSenderIdentity === true && isBotSenderType
    ? senderUnionId ?? (senderAppId ? getBotUnionId(config.session.dataDir, senderAppId) : undefined)
    : undefined;
  const messageType = message?.message_type ?? message?.msg_type;
  const rawContent = message?.content ?? message?.body?.content;
  const content = (!messageType || messageType === 'text') && typeof rawContent === 'string'
    ? unwrapParagraphWrappedTextContent(rawContent)
    : rawContent;
  const data = {
    message: {
      ...message,
      message_type: messageType,
      content,
      chat_id: message?.chat_id ?? chatId,
      chat_type: message?.chat_type ?? chatType,
    },
    sender: {
      // Preserve the bot sender_type (talk/quota gates and foreign-bot owner
      // suppression key off it) even when the id itself is an open_id.
      sender_type: senderTypeRaw ?? (isBotSenderType ? 'app' : 'user'),
      sender_id: isOpenIdDomain
        ? { open_id: senderOpenId, ...(options.preserveBotSenderIdentity === true && isBotSenderType && senderAppId ? { app_id: senderAppId } : {}), ...(effectiveSenderUnionId ? { union_id: effectiveSenderUnionId } : {}) }
        : isBotSenderType
          ? { app_id: senderOpenId, ...(effectiveSenderUnionId ? { union_id: effectiveSenderUnionId } : {}) }
          : { open_id: senderOpenId },
    },
  };
  if (options.preserveBotSenderIdentity === true && message?.[INGRESS_GAP_HYDRATED] === true) {
    Object.defineProperty(data, INGRESS_GAP_HYDRATED, { value: true });
    if (typeof message?.[INGRESS_GAP_DETAIL_CONTENT] === 'string') {
      Object.defineProperty(data, INGRESS_GAP_DETAIL_CONTENT, { value: message[INGRESS_GAP_DETAIL_CONTENT] });
    }
    if (typeof message?.[INGRESS_GAP_DETAIL_MESSAGE_TYPE] === 'string') {
      Object.defineProperty(data, INGRESS_GAP_DETAIL_MESSAGE_TYPE, { value: message[INGRESS_GAP_DETAIL_MESSAGE_TYPE] });
    }
  }
  return data;
}

/**
 * `im/v1/messages` 的列表接口会把部分 interactive 卡片压成“请升级客户端”占位，
 * 并且可能完全省略 mentions；同一消息的单条详情仍保留 mentions。无主窗口恢复若直接
 * 持久化列表快照，会先把一条“未 @ 本 bot”的残缺消息消费完成，随后完整 WS 副本又因
 * payload 不同被判 conflict，最终形成一次静默丢失。
 *
 * 恢复扫描只为缺少 mentions 的卡片补一次权威详情；正文仍保留列表/WS 共用的简化形态，
 * 由 claimed consumer 进入路由前再按既有 card resolver 解包，避免 REST 完整卡片与 WS
 * 简化卡片在 durable 去重层制造另一种异文。目标 bot 的 app_id mention 同时归一到本
 * app 已探明的 open_id，使后续 @ 路由与实时事件使用同一身份域。
 */
async function hydratePrimaryRecoveryMessage(
  larkAppId: string,
  message: any,
  signal: AbortSignal,
): Promise<any> {
  const messageId = typeof message?.message_id === 'string' ? message.message_id : '';
  const messageType = message?.message_type ?? message?.msg_type;
  let hydrated = message;
  let hydrationAttempted = false;
  let detailContent: string | undefined;
  let detailMessageType: string | undefined;
  if ((messageType === 'interactive' || messageType === 'nonsupport')
      && (!Array.isArray(message?.mentions) || message.mentions.length === 0)) {
    const detail = await runWithAbortDeadline(
      requestSignal => getMessageDetail(larkAppId, messageId, {
        userCardContent: true,
        timeoutMs: PRIMARY_INGRESS_RECOVERY_REQUEST_TIMEOUT_MS,
        signal: requestSignal,
      }),
      PRIMARY_INGRESS_RECOVERY_REQUEST_TIMEOUT_MS,
      `primary ingress hydrate message ${messageId.substring(0, 12)}`,
      signal,
    );
    const item = detail?.items?.[0];
    if (!item) throw new Error(`primary ingress recovery message ${messageId} has no detail`);
    hydrated = {
      ...message,
      ...(Array.isArray(item.mentions) ? { mentions: item.mentions } : {}),
      ...(item.sender ? { sender: { ...(message?.sender ?? {}), ...item.sender } } : {}),
    };
    hydrationAttempted = true;
    const rawDetailContent = item.body?.content ?? item.content;
    if (typeof rawDetailContent === 'string') detailContent = rawDetailContent;
    const rawDetailMessageType = item.msg_type ?? item.message_type;
    if (typeof rawDetailMessageType === 'string') detailMessageType = rawDetailMessageType;
  }

  const bot = getBot(larkAppId);
  if (!bot.botOpenId) {
    throw new Error(`primary ingress recovery bot open_id unresolved for ${larkAppId}`);
  }
  const normalized = Array.isArray(hydrated?.mentions) ? {
    ...hydrated,
    mentions: hydrated.mentions.map((mention: any) => {
      if (mentionAppId(mention) !== larkAppId) return mention;
      const existingId = mention?.id && typeof mention.id === 'object' ? mention.id : {};
      const { app_id: _appId, ...otherIds } = existingId;
      return {
        ...mention,
        id: { ...otherIds, open_id: bot.botOpenId },
        id_type: 'open_id',
      };
    }),
  } : hydrated;
  if (hydrationAttempted) {
    Object.defineProperty(normalized, INGRESS_GAP_HYDRATED, { value: true });
    if (detailContent !== undefined) {
      Object.defineProperty(normalized, INGRESS_GAP_DETAIL_CONTENT, { value: detailContent });
    }
    if (detailMessageType !== undefined) {
      Object.defineProperty(normalized, INGRESS_GAP_DETAIL_MESSAGE_TYPE, { value: detailMessageType });
    }
  }
  return normalized;
}

const PRIMARY_INGRESS_RECOVERY_WINDOW_MS = Math.max(
  30_000,
  Number(process.env.BOTMUX_PRIMARY_INGRESS_RECOVERY_WINDOW_MS) || 2 * 60_000,
);
const PRIMARY_INGRESS_RECOVERY_SCAN_LIMIT = Math.max(
  1,
  Number(process.env.BOTMUX_PRIMARY_INGRESS_RECOVERY_SCAN_LIMIT) || 500,
);
const PRIMARY_INGRESS_RECOVERY_PAGE_SIZE = Math.min(50, Math.max(
  1,
  Number(process.env.BOTMUX_PRIMARY_INGRESS_RECOVERY_PAGE_SIZE) || 50,
));
const PRIMARY_INGRESS_RECOVERY_REQUEST_TIMEOUT_MS = Math.max(
  1_000,
  Number(process.env.BOTMUX_PRIMARY_INGRESS_RECOVERY_REQUEST_TIMEOUT_MS) || 15_000,
);
const PRIMARY_INGRESS_RECOVERY_RUN_TIMEOUT_MS = Math.max(
  PRIMARY_INGRESS_RECOVERY_REQUEST_TIMEOUT_MS + 5_000,
  Number(process.env.BOTMUX_PRIMARY_INGRESS_RECOVERY_RUN_TIMEOUT_MS) || 120_000,
);
export function primaryIngressRecoveryScope(value: string | undefined): 'recent' | 'all' {
  // Full chat enumeration is the durable default: a first-contact chat has no
  // canonical Session and therefore cannot be discovered by recent-only scans.
  return value?.trim() === 'recent' ? 'recent' : 'all';
}
const PRIMARY_INGRESS_RECOVERY_SCOPE = primaryIngressRecoveryScope(
  process.env.BOTMUX_PRIMARY_INGRESS_RECOVERY_SCOPE,
);
const PRIMARY_INGRESS_RECOVERY_LIST_CHATS_TIMEOUT_MS = Math.max(
  PRIMARY_INGRESS_RECOVERY_REQUEST_TIMEOUT_MS,
  Number(process.env.BOTMUX_PRIMARY_INGRESS_RECOVERY_LIST_CHATS_TIMEOUT_MS) || 120_000,
);
const PRIMARY_INGRESS_RECOVERY_CONCURRENCY = Math.min(16, Math.max(
  1,
  Number(process.env.BOTMUX_PRIMARY_INGRESS_RECOVERY_CONCURRENCY) || 6,
));
const PRIMARY_INGRESS_RECOVERY_RPS = Math.min(50, Math.max(
  0.5,
  Number(process.env.BOTMUX_PRIMARY_INGRESS_RECOVERY_RPS) || 12,
));
const PRIMARY_INGRESS_RECOVERY_BURST = Math.min(50, Math.max(
  1,
  Number(process.env.BOTMUX_PRIMARY_INGRESS_RECOVERY_BURST) || 20,
));
const PRIMARY_INGRESS_RECOVERY_RATE_LIMIT_RETRIES = 4;
const PRIMARY_INGRESS_RECOVERY_RETRY_MS = Math.max(
  250,
  Number(process.env.BOTMUX_PRIMARY_INGRESS_RECOVERY_RETRY_MS) || 1_000,
);
const PRIMARY_INGRESS_TRANSPORT_READY_TIMEOUT_MS = Math.max(
  5_000,
  Number(process.env.BOTMUX_PRIMARY_INGRESS_TRANSPORT_READY_TIMEOUT_MS) || 30_000,
);
const PRIMARY_INGRESS_RECOVERY_SETTLE_MS = Math.min(30_000, Math.max(
  250,
  Number(process.env.BOTMUX_PRIMARY_INGRESS_RECOVERY_SETTLE_MS) || 2_000,
));
const PRIMARY_INGRESS_UPDATE_CHAT_LOOKUP_TIMEOUT_MS = Math.min(400, Math.max(
  100,
  Number(process.env.BOTMUX_PRIMARY_INGRESS_UPDATE_CHAT_LOOKUP_TIMEOUT_MS) || 400,
));

/**
 * 读某个群历史时飞书给出的、重试也不会变的答复：机器人已不在群里（230002）、
 * 群已解散（232009）。这样的群没有能补的消息，跳过它，不让整遍补收失败重来。
 */
export function primaryRecoveryChatSkippable(error: unknown): number | undefined {
  return larkChatUnavailableCode(error);
}

interface PrimaryIngressRecoverySummary {
  chats: number;
  scanned: number;
  enqueued: number;
  /** 机器人已不在、或群已解散而跳过的群。 */
  skippedChatIds: string[];
  fingerprint: string;
  /** Every chat listed for this recovery pass. */
  chatIds: string[];
}

function recoveryChatType(chat: ChatBrief): 'group' | 'p2p' {
  return chat.chatMode === 'p2p' ? 'p2p' : 'group';
}

interface PrimaryUpdatedIngressAnchor {
  partitionKey: string;
  /** Always persist authoritative chat identity so replays keep one payload shape. */
  chatId: string;
  authoritativeRecall?: true;
}

async function primaryUpdatedMessageIngressAnchor(
  larkAppId: string,
  message: any,
  recoverRecalledChatId: () => Promise<string | undefined>,
): Promise<PrimaryUpdatedIngressAnchor> {
  if (typeof message?.chat_id === 'string' && message.chat_id.trim()) {
    const chatId = message.chat_id.trim();
    return { partitionKey: rawMessageIngressAnchor(larkAppId, message), chatId };
  }
  const messageId = typeof message?.message_id === 'string' ? message.message_id : '';
  if (!messageId.startsWith('om_')) {
    throw new Error('durable primary update has no message identity');
  }
  const recoverAuthoritativeRecall = async (): Promise<PrimaryUpdatedIngressAnchor | undefined> => {
    const chatId = await runWithAbortDeadline(
      recoverRecalledChatId,
      PRIMARY_INGRESS_UPDATE_CHAT_LOOKUP_TIMEOUT_MS,
      `primary ingress resolve recalled update chat ${messageId.substring(0, 12)}`,
    );
    if (!chatId) return undefined;
    return {
      partitionKey: rawMessageIngressAnchor(larkAppId, { ...message, chat_id: chatId }),
      chatId,
      authoritativeRecall: true,
    };
  };
  let detail: any;
  try {
    detail = await runWithAbortDeadline(
      signal => getMessageDetail(larkAppId, messageId, {
        userCardContent: false,
        timeoutMs: PRIMARY_INGRESS_UPDATE_CHAT_LOOKUP_TIMEOUT_MS,
        signal,
      }),
      PRIMARY_INGRESS_UPDATE_CHAT_LOOKUP_TIMEOUT_MS,
      `primary ingress resolve update chat ${messageId.substring(0, 12)}`,
    );
  } catch (error) {
    if (!classifyMessageGoneError(error)) throw error;
    // A recalled detail cannot supply chat_id. Recover it from the durable receive
    // row or a unique cached group-context row, then enrich the enqueued payload so
    // the consumer's second gone readback can still persist the same tombstone.
    const recovered = await recoverAuthoritativeRecall();
    if (recovered) return recovered;
    throw error;
  }
  const current = selectExactReadbackMessage(detail, messageId);
  const authoritativeRecall = isMessagePayloadMarkedDeleted(current);
  const chatId = current?.chat_id ?? detail?.message?.chat_id ?? detail?.chat_id;
  if ((!chatId || typeof chatId !== 'string' || !chatId.trim()) && authoritativeRecall) {
    const recovered = await recoverAuthoritativeRecall();
    if (recovered) return recovered;
  }
  if (typeof chatId !== 'string' || !chatId.trim()) {
    throw new Error(`durable primary update ${messageId} has no authoritative chat_id`);
  }
  const normalizedChatId = chatId.trim();
  return {
    partitionKey: rawMessageIngressAnchor(larkAppId, { ...message, chat_id: normalizedChatId }),
    chatId: normalizedChatId,
    ...(authoritativeRecall ? { authoritativeRecall: true as const } : {}),
  };
}

function withUpdatedMessageChatId(data: any, eventMessage: any, chatId: string): any {
  if (!chatId || eventMessage?.chat_id === chatId) return data;
  if (data?.message === eventMessage) {
    return { ...data, message: { ...eventMessage, chat_id: chatId } };
  }
  if (data?.event?.message === eventMessage) {
    return { ...data, event: { ...data.event, message: { ...eventMessage, chat_id: chatId } } };
  }
  return data;
}

/** Run one recovery read through the pacer. A Feishu frequency-control answer
 * pauses every recovery worker and retries this read instead of failing the
 * pass; after PRIMARY_INGRESS_RECOVERY_RATE_LIMIT_RETRIES it surfaces, and the
 * caller keeps the chats it already finished. */
async function pacedPrimaryRecoveryRead<T>(
  larkAppId: string,
  pacer: PrimaryRecoveryPacer,
  label: string,
  signal: AbortSignal,
  read: (requestSignal: AbortSignal, beforePage: () => Promise<void>) => Promise<T>,
  timeoutMs = PRIMARY_INGRESS_RECOVERY_REQUEST_TIMEOUT_MS,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await pacer.acquire(signal);
      let firstPage = true;
      return await runWithAbortDeadline(
        requestSignal => read(requestSignal, async () => {
          if (firstPage) { firstPage = false; return; }
          await pacer.acquire(requestSignal);
        }),
        timeoutMs,
        label,
        signal,
      );
    } catch (error) {
      if (signal.aborted || !isLarkFrequencyLimited(error)
          || attempt >= PRIMARY_INGRESS_RECOVERY_RATE_LIMIT_RETRIES) throw error;
      const waitMs = frequencyLimitBackoffMs(attempt, error);
      pacer.pause(waitMs);
      logger.info(
        `[durable-primary:${larkAppId}] ingress recovery rate limited (${label}); `
        + `pausing recovery reads ${waitMs}ms`,
      );
    }
  }
}

/** 一遍补收的整体上限：按要扫的群数和每秒读数估算时间并留 50% 余量，下限维持固定值。 */
export function primaryRecoveryRunTimeoutMs(chats: number): number {
  const paced = Math.ceil((Math.max(0, chats) / PRIMARY_INGRESS_RECOVERY_RPS) * 1_000 * 1.5);
  return Math.max(PRIMARY_INGRESS_RECOVERY_RUN_TIMEOUT_MS, paced + PRIMARY_INGRESS_RECOVERY_REQUEST_TIMEOUT_MS);
}

function newPrimaryRecoveryPacer(): PrimaryRecoveryPacer {
  return new PrimaryRecoveryPacer({
    rps: PRIMARY_INGRESS_RECOVERY_RPS,
    burst: PRIMARY_INGRESS_RECOVERY_BURST,
  });
}

function newPrimaryRecoveryProgress() {
  const chats = new Set<string>();
  const first = new Set<string>();
  const second = new Map<string, string>();
  const settled = new Set<string>();
  return {
    chats,
    first,
    second,
    settled,
    noteChats(chatIds: readonly string[]): void {
      for (const chatId of chatIds) chats.add(chatId);
    },
    unsettled(chatIds: readonly string[]): number {
      return chatIds.filter(chatId => !settled.has(chatId)).length;
    },
  };
}

async function recoverDurablePrimaryIngressOnce(input: {
  larkAppId: string;
  enqueue: NonNullable<LarkEventDispatcherRuntimeOptions['enqueuePrimary']>;
  signal: AbortSignal;
  now?: number;
  until?: number;
  pacer?: PrimaryRecoveryPacer;
  /** 要扫的群；不给就列出机器人所在的全部群。 */
  listChats?: () => Promise<ChatBrief[]>;
  /** Chats this pass already finished in an earlier round of the same recovery. */
  skipChat?: (chatId: string) => boolean;
  /** One chat finished: its sorted recovered event ids, fingerprinted. */
  onChatRecovered?: (chatId: string, fingerprint: string) => void | Promise<void>;
  /** Window start; defaults to the primary lookback before `now`. */
  since?: number;
  /** When given, a chat over the scan limit keeps its newest messages instead of failing the pass. */
  onScanLimit?: (chatId: string) => void;
  /** 给了它，一个群失败只记下来，其余群照扫；限频和整遍超时、中断仍然停。缺省一个群失败就停。 */
  onChatFailed?: (chatId: string, error: unknown) => void;
  /** Rows to leave out before hydration (and enqueue). */
  skipMessage?: (message: any, chatId: string) => boolean;
  /** Keep a row in the recovery stream without fetching its card detail. The
   * original entry can still resolve it after the precise admission decision. */
  skipMessageHydration?: (message: any, chatId: string) => boolean;
  /** Persist a recall tombstone for a deleted history row before it is skipped. */
  persistPrimaryGroupContextRecall?: (input: {
    larkAppId: string;
    chatId: string;
    messageId: string;
    deletedAt: number;
  }) => Promise<void> | void;
  /** Ingress-gap keeps the history row's bot app/open/union ids together for its
   * local admission precheck. Other recovery/listener consumers retain their
   * historical event shape byte-for-byte. */
  preserveBotSenderIdentity?: boolean;
}): Promise<PrimaryIngressRecoverySummary> {
  await ensureBotOpenId(input.larkAppId);
  if (!getBot(input.larkAppId).botOpenId) {
    throw new Error(`primary ingress recovery bot open_id unresolved for ${input.larkAppId}`);
  }
  const pacer = input.pacer ?? newPrimaryRecoveryPacer();
  const startedAt = input.now ?? Date.now();
  const cutoff = input.since ?? startedAt - PRIMARY_INGRESS_RECOVERY_WINDOW_MS;
  const chats = input.listChats
    ? await input.listChats()
    : await pacedPrimaryRecoveryRead(
      input.larkAppId,
      pacer,
      'primary ingress list chats',
      input.signal,
      () => listChats(input.larkAppId),
      PRIMARY_INGRESS_RECOVERY_LIST_CHATS_TIMEOUT_MS,
    );
  input.signal.throwIfAborted();
  const uniqueChats = [...new Map(chats.map(chat => [chat.chatId, chat])).values()];
  const pendingChats = input.skipChat
    ? uniqueChats.filter(chat => !input.skipChat!(chat.chatId))
    : uniqueChats;
  let nextChat = 0;
  const activeStages = new Map<string, IngressGapRecoveryActiveStage>();
  let scanned = 0;
  let enqueued = 0;
  const skippedChatIds: string[] = [];
  const recoveredEventIds: string[] = [];

  const recoverChat = async (chat: ChatBrief, signal: AbortSignal): Promise<void> => {
    activeStages.set(chat.chatId, 'scan');
    let stoppedAtCutoff = false;
    let stoppedAtLimit = false;
    let messages: any[];
    try {
      messages = await pacedPrimaryRecoveryRead(
        input.larkAppId,
        pacer,
        `primary ingress recover chat ${chat.chatId.substring(0, 12)}`,
        signal,
        (requestSignal, beforePage) => {
          stoppedAtCutoff = false;
          stoppedAtLimit = false;
          return listChatMessagesUntil(input.larkAppId, chat.chatId, {
            pageSize: PRIMARY_INGRESS_RECOVERY_PAGE_SIZE,
            timeoutMs: PRIMARY_INGRESS_RECOVERY_REQUEST_TIMEOUT_MS,
            signal: requestSignal,
            startTimeMs: cutoff,
            ...(input.until !== undefined ? { endTimeMs: input.until } : {}),
            beforePage,
            stopAfter: (message, seenCount) => {
              const createdAt = messageCreateTimeMs(message);
              if (Number.isFinite(createdAt) && (createdAt as number) < cutoff) {
                stoppedAtCutoff = true;
                return true;
              }
              if (seenCount >= PRIMARY_INGRESS_RECOVERY_SCAN_LIMIT) {
                stoppedAtLimit = true;
                return true;
              }
              return false;
            },
          });
        },
      );
    } catch (error) {
      const code = signal.aborted ? undefined : primaryRecoveryChatSkippable(error);
      if (code === undefined) throw error;
      skippedChatIds.push(chat.chatId);
      logger.warn(
        `[durable-primary:${input.larkAppId}] ingress recovery skipped chat ${chat.chatId.substring(0, 12)}: `
        + `Lark code ${code}`,
      );
      activeStages.set(chat.chatId, 'postprocess');
      await input.onChatRecovered?.(chat.chatId, createHash('sha256').update('').digest('hex'));
      return;
    }
    activeStages.set(chat.chatId, 'postprocess');
    if (stoppedAtLimit && !stoppedAtCutoff) {
      if (!input.onScanLimit) {
        throw new Error(
          `primary ingress recovery exceeded ${PRIMARY_INGRESS_RECOVERY_SCAN_LIMIT} messages `
          + `inside the lookback window for chat ${chat.chatId}`,
        );
      }
      input.onScanLimit(chat.chatId);
    }
    const chatEventIds: string[] = [];
    const recoveryDomainScope = recallDomainScope(input.larkAppId);
    for (const rawMessage of messages) {
      signal.throwIfAborted();
      const messageId = typeof rawMessage?.message_id === 'string' ? rawMessage.message_id : '';
      const createdAt = messageCreateTimeMs(rawMessage);
      if (!messageId || !messageId.startsWith('om_')) continue;
      if (!Number.isFinite(createdAt)) {
        throw new Error(`primary ingress recovery message ${messageId} has no create_time`);
      }
      if ((createdAt as number) < cutoff) continue;
      if (input.until !== undefined && (createdAt as number) > input.until) continue;
      const payloadDeleted = isMessagePayloadMarkedDeleted(rawMessage);
      if (payloadDeleted) {
        const rawChatId = typeof rawMessage?.chat_id === 'string' ? rawMessage.chat_id.trim() : '';
        if (rawChatId && rawChatId !== chat.chatId) {
          logger.warn(
            `[primary-recovery:${input.larkAppId}] 历史撤回消息 chat_id 不一致，跳过清理 `
            + `msg=${messageId.substring(0, 12)} expected=${chat.chatId.substring(0, 12)} got=${rawChatId.substring(0, 12)}`,
          );
          if (input.skipMessage?.(rawMessage, chat.chatId)) continue;
          continue;
        }
        const deletedChatId = chat.chatId;
        if (messageId) {
          // A history row is authoritative recall evidence. Persist it strictly
          // scoped by (app, domain, chat, message) without touching delivery claims
          // so a later realtime redelivery cannot fail open after restart or HTTP 500.
          rememberLocallyRecalledMessage(input.larkAppId, messageId, deletedChatId, undefined, recoveryDomainScope);
          threadPositionCache.markMessageRecalled(input.larkAppId, messageId);
          observeSessionHistoryLive({
            kind: 'recall',
            larkAppId: input.larkAppId,
            messageId,
            ...(deletedChatId ? { chatId: deletedChatId } : {}),
          });
          const chatType = recoveryChatType(chat);
          if (chatType === 'group' && isGroupContextEnabled(input.larkAppId, deletedChatId)) {
            const cachedInGroupContext = hasCachedGroupContextMessage(input.larkAppId, deletedChatId, messageId);
            if (cachedInGroupContext
                || !(assistantMultiUserGroupsOff(input.larkAppId)
                  && await assistantGroupIsMultiUser(input.larkAppId, deletedChatId))) {
              signal.throwIfAborted();
              await input.persistPrimaryGroupContextRecall?.({
                larkAppId: input.larkAppId,
                chatId: deletedChatId,
                messageId,
                deletedAt: Date.now(),
              });
              signal.throwIfAborted();
              ingestGroupContextRecall(input.larkAppId, { chatId: deletedChatId, messageId });
            }
          }
        }
      }
      if (input.skipMessage?.(rawMessage, chat.chatId)) continue;
      if (payloadDeleted) continue;
      const message = input.skipMessageHydration?.(rawMessage, chat.chatId)
        ? rawMessage
        : await hydratePrimaryRecoveryMessage(input.larkAppId, rawMessage, signal);
      scanned += 1;
      const entryId = `${chat.chatId}:${messageId}`;
      recoveredEventIds.push(entryId);
      chatEventIds.push(entryId);
      const data = larkReceiveEventFromHistoryMessage(
        message,
        chat.chatId,
        recoveryChatType(chat),
        { preserveBotSenderIdentity: input.preserveBotSenderIdentity },
      );
      // A callback belongs to one in-memory native login. Recovery cannot
      // recreate that request and must not persist/replay its credentials.
      if (isTraeLoginCallbackEvent(data)) continue;
      data.__durableRecovery = { source: 'lark-history' };
      await input.enqueue({
        eventId: `im.message.receive_v1:${input.larkAppId}:${messageId}`,
        partitionKey: rawMessageIngressAnchor(input.larkAppId, data.message),
        data,
      });
      enqueued += 1;
    }
    chatEventIds.sort();
    await input.onChatRecovered?.(
      chat.chatId,
      createHash('sha256').update(chatEventIds.join('\n')).digest('hex'),
    );
  };

  await runWithAbortDeadline(async runSignal => {
    const workers = Array.from(
      { length: Math.min(PRIMARY_INGRESS_RECOVERY_CONCURRENCY, pendingChats.length) },
      async () => {
        while (!runSignal.aborted) {
          const index = nextChat;
          nextChat += 1;
          if (index >= pendingChats.length) return;
          const chat = pendingChats[index]!;
          try {
            await recoverChat(chat, runSignal);
          } catch (error) {
            if (!input.onChatFailed || runSignal.aborted || isLarkFrequencyLimited(error)) throw error;
            input.onChatFailed(chat.chatId, error);
          } finally {
            activeStages.delete(chat.chatId);
          }
        }
      },
    );
    await Promise.all(workers);
  }, primaryRecoveryRunTimeoutMs(pendingChats.length), 'primary ingress recovery', input.signal,
  error => new IngressGapRecoveryTimeoutError(
    error.message,
    primaryIngressRecoveryWatchdogStage(activeStages.values()),
  ));

  recoveredEventIds.sort();
  return {
    chats: uniqueChats.length,
    scanned,
    enqueued,
    skippedChatIds,
    fingerprint: createHash('sha256').update(recoveredEventIds.join('\n')).digest('hex'),
    chatIds: uniqueChats.map(chat => chat.chatId),
  };
}

function waitForPrimaryRecoverySettle(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error('durable primary ingress recovery aborted'));
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function __recoverDurablePrimaryIngressOnceForTest(input: {
  larkAppId: string;
  enqueue: NonNullable<LarkEventDispatcherRuntimeOptions['enqueuePrimary']>;
  signal?: AbortSignal;
  now?: number;
  persistPrimaryGroupContextRecall?: (input: {
    larkAppId: string;
    chatId: string;
    messageId: string;
    deletedAt: number;
  }) => Promise<void> | void;
}): Promise<PrimaryIngressRecoverySummary> {
  return await recoverDurablePrimaryIngressOnce({
    ...input,
    signal: input.signal ?? new AbortController().signal,
  });
}

const INGRESS_GAP_RETRY_MS = 60_000;

export interface IngressGapRecoveryResult {
  audit: IngressGapScanAudit;
  verdicts: Array<IngressGapVerdict & { chatId: string }>;
}

/**
 * 单机长断线 / 重启后补收一遍窗口：取群、分页、归一化走 primary recovery，逐条判定见
 * classifyIngressGapMessages，通过的消息交给 `dispatch`（生产上是原接收入口）。一个群读
 * 失败不影响其余群，全部扫完后整遍按失败抛出；已补完的群记在 `doneChats`，重试只扫失败的。
 */
export async function recoverIngressGapOnce(input: {
  larkAppId: string;
  window: IngressGapWindow;
  dispatch: (data: any) => void;
  signal?: AbortSignal;
  /** 会话库里已知的私聊容器；读不到就抛错，私聊记为未覆盖。 */
  listKnownP2pChats?: () => string[];
  /** Native personal-substitute containers are owned by their user-token pollers. */
  excludedChatIds?: () => ReadonlySet<string>;
  /** 机主身份的原生轮询已经接单的消息：Bot 进群之前的提问也可能落在补收窗口里。
   * 只是读过、没有接单的不算，其中可能有 @ 本 bot 的提问。 */
  isAnsweredNatively?: (chatId: string, messageId: string) => boolean;
  /** 本次断线前几轮已经补完的会话容器，重试时跳过。 */
  doneChats?: Set<string>;
  pacer?: PrimaryRecoveryPacer;
  /** 与原入口同一个会话归属判定（生产上是 handlers.isSessionOwner）。 */
  isSessionOwner?: (anchor: string, larkAppId: string) => boolean;
  /** 只读预匹配消息触发的定时任务；生产上来自 handlers.hasScheduleMessageTrigger。 */
  hasScheduleMessageTrigger?: EventHandlers['hasScheduleMessageTrigger'];
  /** 与实时入口同源的跨群跟随绑定只读解析；不做授权，只保留候选。 */
  resolveCrossChatFollowedThread?: EventHandlers['resolveCrossChatFollowedThread'];
}): Promise<IngressGapRecoveryResult> {
  const { larkAppId, window } = input;
  const signal = input.signal ?? new AbortController().signal;
  const pacer = input.pacer ?? newPrimaryRecoveryPacer();
  const doneChats = input.doneChats ?? new Set<string>();
  const excludedChatIds = input.excludedChatIds?.() ?? new Set<string>();
  const cliId = getBot(larkAppId).config.cliId;
  const passthrough = resolvePassthroughCommands(larkAppId, cliId, true);
  const coldStartPassthrough: ReadonlySet<string> = new Set();
  const pluginCommands = pluginCommandGateway.table(larkAppId);
  const isExecutedSlashCommand = (text: string): boolean => {
    // /t、/summary、/grant 等在 classifySlash 之前就被入口消费，也绝不能历史补跑。
    // 对多行内置命令同样保守跳过；路径和未知斜杠不在这张 schema 表里。
    const token = text.trim().split(/\s+/, 1)[0];
    if (token && isBuiltinSlashCommandName(token)) return true;
    return classifySlash({
      cliId,
      text,
      context: 'new-topic',
      phase: 'none',
      passthrough,
      coldStartPassthrough,
      senderIsBot: false,
      acceptSlashFromBots: true,
      pluginCommands,
    }).kind !== 'forward';
  };
  let p2pCoverage: IngressGapScanAudit['p2pCoverage'] = 'known-sessions';
  let p2pChatIds: string[] = [];
  try {
    p2pChatIds = input.listKnownP2pChats?.() ?? [];
  } catch (error) {
    p2pCoverage = 'unavailable';
    logger.warn(`[ingress-gap:${larkAppId}] known p2p chats unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
  const isDeduped = (messageId: string) => hasClaimedMessage(larkAppId, messageId, Date.now(), { recoveryWindow24h: true })
    || isMessageTriggerClaimed(larkAppId, messageId);
  // 群里没 @ 的话题回复落在本 bot 仍持有的话题会话（real-thread 路由的锚点即话题根）时，
  // 原入口可能免 @ 接收：先交回原入口，由它照常判定 @ 策略、单人群放行、让路和准入；
  // 其余仍按未 @ 跳过。
  const mayContinueWithoutMention = (message: any): boolean => {
    const threadReply = larkThreadReply(message);
    return !!threadReply && (input.isSessionOwner?.(threadReply.rootMessageId, larkAppId) ?? false);
  };
  /** 历史行先做本地候选预判；真正的授权、兄弟严格解析、卡片脚注和任务结算
   * 仍在 receiveMessageEntry 重算。hydrate 候选不等于 dispatch 候选。 */
  const recoveryMessageView = (event: any): any => {
    const message = event?.message;
    const detailContent = event?.[INGRESS_GAP_DETAIL_CONTENT];
    const detailMessageType = event?.[INGRESS_GAP_DETAIL_MESSAGE_TYPE];
    // 精确 matcher/footer/控制命令需要权威详情正文和类型，但原 event/message 不动。
    if (typeof detailContent !== 'string' && typeof detailMessageType !== 'string') return message;
    return {
      ...message,
      ...(typeof detailMessageType === 'string' ? { message_type: detailMessageType } : {}),
      ...(typeof detailContent === 'string' ? { content: detailContent } : {}),
    };
  };
  type BotIngressContext = {
    message: any;
    sender: any;
    senderType: 'app' | 'bot';
    chatId: string;
    chatType: 'group' | 'p2p';
    messageId: string;
    senderOpenId: string;
    senderAppId?: string;
    explicitlyMentioned: boolean;
  };
  const botIngressContext = (event: any): BotIngressContext | undefined => {
    const message = recoveryMessageView(event);
    const sender = event?.sender;
    const senderType = sender?.sender_type;
    if (senderType !== 'app' && senderType !== 'bot') return undefined;
    const chatId = message?.chat_id;
    const chatType = message?.chat_type === 'p2p' ? 'p2p' : 'group';
    const messageId = typeof message?.message_id === 'string' ? message.message_id : '';
    if (typeof chatId !== 'string' || !chatId || !messageId
        || (message.message_type ?? message.msg_type) === 'system') return undefined;
    const senderOpenId = sender?.sender_id?.open_id ?? sender?.sender_id?.app_id;
    const senderAppId = sender?.sender_id?.app_id
      ?? (typeof senderOpenId === 'string' && senderOpenId.startsWith('cli_') ? senderOpenId : undefined);
    if (typeof senderOpenId !== 'string' || !senderOpenId
        || senderOpenId === larkAppId || senderOpenId === getBot(larkAppId).botOpenId
        || senderAppId === larkAppId || isPlatformHallChat(config.session.dataDir, chatId)) return undefined;
    return {
      message, sender, senderType, chatId, chatType, messageId, senderOpenId, senderAppId,
      explicitlyMentioned: messageMentionsBot(message, larkAppId, getBot(larkAppId).botOpenId),
    };
  };
  const mayAutoBindDefaultOncall = (chatId: string, chatType: 'group' | 'p2p'): boolean => {
    const botConfig = getBot(larkAppId).config;
    return chatType === 'group' && botConfig.defaultOncall?.enabled === true
      && !!botConfig.defaultOncall.workingDir
      && !(botConfig.defaultOncallAutoboundChats ?? []).includes(chatId)
      && !botConfig.oncallChats?.some(chat => chat.chatId === chatId);
  };
  const mayBeControlledSibling = (context: BotIngressContext): boolean => {
    if (getAllBots().some(candidate => candidate.config.larkAppId !== larkAppId
        && (candidate.config.larkAppId === context.senderAppId || candidate.botOpenId === context.senderOpenId))) return true;
    if (!context.senderAppId) return false;
    // resolveSiblingBotBySenderOpenId 的权威输入是这份受控快照，而不是当前
    // 进程内存 registry。这里只判断“值得交给严格解析”，绝不据此授权。
    try {
      const raw = JSON.parse(readFileSync(join(config.session.dataDir, 'bots-info.json'), 'utf8'));
      return Array.isArray(raw) && raw.some(entry => entry?.larkAppId === context.senderAppId
        && entry.larkAppId !== larkAppId && typeof entry?.botName === 'string' && !!entry.botName.trim());
    } catch {
      return false;
    }
  };
  const mayHaveDirectBotTalk = (context: BotIngressContext): boolean => (
    evaluateBotTalk(larkAppId, context.chatId, context.senderOpenId,
      context.sender.sender_id?.union_id, context.senderAppId).allowed
    || mayAutoBindDefaultOncall(context.chatId, context.chatType)
    || mayBeControlledSibling(context)
  );
  const mayHaveCrossChatFollowUp = (context: BotIngressContext, requireMention = true): boolean => {
    if ((requireMention && !context.explicitlyMentioned) || context.chatType !== 'group'
        || !input.resolveCrossChatFollowedThread) return false;
    if (evaluateBotTalk(larkAppId, context.chatId, context.senderOpenId,
      context.sender.sender_id?.union_id, context.senderAppId).reason === 'blocked') return false;
    const topicReply = larkTopicReply(context.message);
    if (!topicReply) return false;
    try {
      return (input.resolveCrossChatFollowedThread(topicReply, context.chatId, larkAppId) ?? null) !== null;
    } catch {
      return false;
    }
  };
  const mayHaveSubstituteTrigger = (context: BotIngressContext): boolean => {
    if (context.explicitlyMentioned || context.chatType !== 'group') return false;
    const cfg = resolveEffectiveSubstituteMode(larkAppId);
    // 实时 Bot 分支只接受 App target；open_id target 的替身不在这条接收腿上。
    if (!cfg?.enabled || !cfg.targets.some(target => target.appId) || !mayHaveDirectBotTalk(context)) return false;
    if (resolveSubstituteMention(cfg, context.message, true)) return true;
    // open_id-only 的 App target 不在预筛猜身份。与实时入口使用同一个
    // lookup 必要性判断保留候选，权威双视图 App ID 解析仍在原入口执行。
    return needsSubstituteAppLookup(larkAppId, cfg, context.message, false, true)
      && extractMentionIdentities(context.message).some(mention =>
        mention.openId && !mention.appId && mention.openId !== 'all' && mention.openId !== getBot(larkAppId).botOpenId);
  };
  const mayHaveScheduleTrigger = (context: BotIngressContext, exactContent: boolean): boolean => {
    if (context.chatType !== 'group' || !input.hasScheduleMessageTrigger
        || (exactContent && !context.explicitlyMentioned)) return false;
    const base = {
      larkAppId, chatId: context.chatId, chatType: context.chatType, messageId: context.messageId,
      sender: {
        openId: context.sender.sender_id?.open_id,
        unionId: context.sender.sender_id?.union_id,
        appId: context.senderAppId,
      },
    };
    try {
      return input.hasScheduleMessageTrigger(exactContent ? {
        ...base,
        content: extractListenerMessageText(context.message).replace(/@_user_\d+/g, '').replace(/[ \t]+/g, ' ').trim(),
      } : base);
    } catch {
      // 预匹配失败不排除普通授权路径；原入口仍会按既有错误隔离处理。
      return false;
    }
  };
  const isTopLevelMessage = (context: BotIngressContext): boolean => {
    const { message, messageId } = context;
    const rootId = message.root_id;
    const parentId = message.parent_id;
    return (!rootId || rootId === messageId) && (!parentId || parentId === messageId);
  };
  const isTopLevelOrOwnedThread = (context: BotIngressContext): boolean => (
    isTopLevelMessage(context) || mayContinueWithoutMention(context.message)
  );
  const mayMatchListenerEnvelope = (context: BotIngressContext): boolean => {
    if (context.chatType !== 'group' || context.explicitlyMentioned) return false;
    const bot = getBot(larkAppId);
    const listener = findMessageListenerForChat(bot, context.chatId);
    if (!listener) return false;
    const messageType = context.message.message_type ?? context.message.msg_type;
    const candidateTypes = messageType === 'nonsupport'
      ? (listener.messagePolicy?.includeMsgTypes?.length ? listener.messagePolicy.includeMsgTypes : ['text', 'post'])
      : [messageType];
    const candidateBot: BotState = {
      ...bot,
      config: {
        ...bot.config,
        groupMessageListenerOverrides: {
          ...bot.config.groupMessageListenerOverrides,
          [context.chatId]: { mode: 'custom', listener: { ...listener, contentPolicy: undefined } },
        },
      },
    };
    // 只放宽正文条件；sender、msg-type 与 top-level/thread scope 仍由真实
    // matcher 判定。nonsupport 的真实类型待详情确认，逐个保留政策允许的可能性。
    return candidateTypes.some(candidateType => !!evaluateMessageListener({
      bot: candidateBot,
      chatId: context.chatId,
      message: { ...context.message, message_type: candidateType, msg_type: candidateType },
      senderOpenId: context.senderOpenId,
      senderTypeRaw: context.senderType,
      senderIdentityUnverified: !context.sender.sender_id?.open_id && !!context.senderAppId,
      explicitlyMentionedThisBot: false,
    }));
  };
  const mayHydrateBotCard = (event: any): boolean => {
    const context = botIngressContext(event);
    if (!context) return false;
    const messageType = context.message.message_type ?? context.message.msg_type;
    if ((messageType !== 'interactive' && messageType !== 'nonsupport')
        || (Array.isArray(context.message.mentions) && context.message.mentions.length > 0)) return false;
    // 定时任务 sender/chat 很窄，可在正文未得前先保留可能性。普通 talk 只扫
    // 顶层种子或本 bot 持有话题，避免把其它话题的流式回复逐条展开；既有
    // 500 条扫描上限与 recovery pacer 继续约束请求总量。
    return mayHaveScheduleTrigger(context, false)
      || mayHaveCrossChatFollowUp(context, false)
      || mayMatchListenerEnvelope(context)
      || (mayHaveDirectBotTalk(context) && isTopLevelOrOwnedThread(context));
  };
  const mayDispatchBotMessage = (event: any): boolean => {
    const context = botIngressContext(event);
    if (!context) return false;
    const { message, chatId, chatType, explicitlyMentioned } = context;
    // 与实时入口同序：签名回复页脚的 @ 不能唤醒监听、定时任务或普通轮次。
    if (explicitlyMentioned && isFooterOnlyBotCardMention(message)) return false;
    if (mayHaveScheduleTrigger(context, true)) return true;

    if (!explicitlyMentioned && chatType === 'group') {
      const bot = getBot(larkAppId);
      const listener = findMessageListenerForChat(bot, chatId);
      if (listener) {
        const match = evaluateMessageListener({
          bot, chatId, message,
          senderOpenId: context.senderOpenId,
          senderTypeRaw: context.senderType,
          senderIdentityUnverified: !context.sender.sender_id?.open_id && !!context.senderAppId,
          explicitlyMentionedThisBot: false,
        });
        if (match) return true;
        // 标题补查交给原入口精确匹配；文本/富文本没有详情请求。
        const messageType = message.message_type ?? message.msg_type;
        if (listener.contentPolicy?.resolveDocumentTitles === true
            && (messageType === 'text' || messageType === 'post')) return true;
      }
    }

    if (explicitlyMentioned) return mayHaveCrossChatFollowUp(context) || mayHaveDirectBotTalk(context);

    if (mayHaveSubstituteTrigger(context)) return true;

    const botConfig = getBot(larkAppId).config;
    if (chatType === 'group' && botConfig.autoStartOnNewTopic === true
        && !botConfig.autoStartExcludedChats?.includes(chatId)) {
      const messageType = message.message_type ?? message.msg_type;
      // autoStart-only 卡片不为“也许有正文”预拉详情；原入口也无须为陌生
      // Bot 的占位卡做权限前的网络请求。
      if ((messageType === 'interactive' || messageType === 'nonsupport')
          && (!Array.isArray(message.mentions) || message.mentions.length === 0)) return false;
      return isTopLevelMessage(context);
    }
    return false;
  };
  // 与原入口同一套判定：哪些群消息会按分身提问处理。和机主身份的轮询一样，只补答近期的。
  const substituteQuestion = (event: any): IngressGapSubstituteQuestion | undefined => {
    const { message, sender } = event ?? {};
    const mode = resolveEffectiveSubstituteMode(larkAppId);
    if (!mode?.personalSubstitute || sender?.sender_type !== 'user'
        || !resolveSubstituteTrigger(larkAppId, message, mode, sender)) return undefined;
    if (messageMentionsBot(message, larkAppId, getBot(larkAppId).botOpenId) && !resolveSubstituteMention(mode, message)) {
      const { ownerBang, unprefixed } = mentionlessSubstituteCandidates(larkAppId, mode, message, message.chat_id, sender);
      if (ownerBang || unprefixed || pluginReadsSubstituteGroups(mode.personalSubstitute)) return undefined;
    }
    // 插件也在收的提问不在这里补：插件答过的会再答一遍，只由插件收件时 daemon 也不认补收来的这份。
    const personal = mode.personalSubstitute;
    if (personal.transport === 'platform' ? personalSubstituteInboundRoute(personal, 'group') !== 'bot-ws'
      : !resolveSubstituteMention(mode, message) && !mentionsThisBot(larkAppId, message)
        && isOwnerGroupQuestion(larkAppId, mode, message, sender)) return 'elsewhere';
    return Number(message.create_time) >= nativeReadPositionMs(0, Date.now()) ? 'answerable' : 'expired';
  };
  const buffers = new Map<string, any[]>();
  const rawBotMessages = new Map<string, Map<string, any>>();
  const truncatedChats: string[] = [];
  const failedChats: Array<{ chatId: string; error: unknown }> = [];
  const verdicts: IngressGapRecoveryResult['verdicts'] = [];
  const skipped: Partial<Record<IngressGapDecision, number>> = {};
  let handedToEntry = 0;
  const note = (chatId: string, verdict: IngressGapVerdict) => {
    verdicts.push({ chatId, ...verdict });
    if (verdict.decision === 'dispatch') handedToEntry += 1;
    else skipped[verdict.decision] = (skipped[verdict.decision] ?? 0) + 1;
    if (verdict.decision !== 'not-mentioned' && verdict.decision !== 'bot-sender') {
      logger.info(
        `[ingress-gap:${larkAppId}] ${verdict.decision} msg=${verdict.messageId} chat=${chatId} `
        + `created=${new Date(verdict.createTime).toISOString()}`
        + (verdict.repliedBy ? ` repliedBy=${verdict.repliedBy}` : ''),
      );
    }
  };
  const summary = await recoverDurablePrimaryIngressOnce({
    larkAppId,
    signal,
    since: window.since,
    until: window.until,
    pacer,
    preserveBotSenderIdentity: true,
    listChats: async () => [
      ...await pacedPrimaryRecoveryRead(
        larkAppId,
        pacer,
        'ingress gap list chats',
        signal,
        () => listChats(larkAppId),
        PRIMARY_INGRESS_RECOVERY_LIST_CHATS_TIMEOUT_MS,
      ),
      ...p2pChatIds.map(chatId => ({ chatId, chatMode: 'p2p' })),
    ],
    skipChat: chatId => doneChats.has(chatId) || excludedChatIds.has(chatId),
    onScanLimit: chatId => { truncatedChats.push(chatId); },
    onChatFailed: (chatId, error) => { failedChats.push({ chatId, error }); },
    skipMessage: (message, chatId) => {
      if (message?.deleted === true) {
        note(chatId, { messageId: message.message_id, createTime: Number(message.create_time), decision: 'recalled' });
        return true;
      }
      const nativeMessageId = String(message?.message_id ?? '');
      if (nativeMessageId && input.isAnsweredNatively?.(chatId, nativeMessageId)) {
        note(chatId, { messageId: nativeMessageId, createTime: Number(message.create_time), decision: 'deduped' });
        return true;
      }
      // Bot 行默认只留作回复关系/审计。dispatch 候选与“缺 mentions、需要
      // 详情才能判定”的窄候选进入恢复流；去重者连 hydrate 都不做。
      const { senderTypeRaw, senderIdType } = historyMessageSender(message);
      if (senderTypeRaw !== 'app' && senderTypeRaw !== 'bot' && senderIdType !== 'app_id') return false;
      const data = larkReceiveEventFromHistoryMessage(
        message, chatId, message?.chat_type === 'p2p' ? 'p2p' : 'group', { preserveBotSenderIdentity: true },
      );
      const messageId = String(message.message_id ?? '');
      const rawRows = rawBotMessages.get(chatId) ?? new Map<string, any>();
      rawRows.set(messageId, message);
      rawBotMessages.set(chatId, rawRows);
      if ((mayDispatchBotMessage(data) || mayHydrateBotCard(data))
          && !isDeduped(messageId)) return false;
      const events = buffers.get(chatId) ?? [];
      events.push(data);
      buffers.set(chatId, events);
      return true;
    },
    skipMessageHydration: (message, _chatId) => {
      const { senderTypeRaw, senderIdType } = historyMessageSender(message);
      if (senderTypeRaw !== 'app' && senderTypeRaw !== 'bot' && senderIdType !== 'app_id') return false;
      const messageType = message?.message_type ?? message?.msg_type;
      // Bot 卡片统一留到 onChatRecovered 的逐张 hydrate：单张详情失败可以
      // 隔离，不能在通用扫描阶段抛断整群；真人/primary recovery 路径不变。
      return (messageType === 'interactive' || messageType === 'nonsupport')
        && (!Array.isArray(message?.mentions) || message.mentions.length === 0);
    },
    enqueue: async ({ data }) => {
      const chatId = (data as any).message.chat_id as string;
      const events = buffers.get(chatId) ?? [];
      events.push(data);
      buffers.set(chatId, events);
    },
    onChatRecovered: async chatId => {
      const events = buffers.get(chatId) ?? [];
      buffers.delete(chatId);
      const rawRows = rawBotMessages.get(chatId) ?? new Map<string, any>();
      rawBotMessages.delete(chatId);
      // 500 条上限只保留最新片段时，这个群没有任何完整判定依据：不派发片段，也绝不
      // 记 done；否则下一轮 skipChat 会绕过 truncatedChats，把未扫描的最老缺口洗成成功。
      if (truncatedChats.includes(chatId)) {
        doneChats.delete(chatId);
        return;
      }
      const classify = () => classifyIngressGapMessages({
        larkAppId,
        botOpenId: getBot(larkAppId).botOpenId!,
        window,
        events,
        isDeduped,
        isExecutedSlashCommand,
        dedupRetainedSince: claimTimes(larkAppId).retainedSince,
        mayContinueWithoutMention,
        mayDispatchBotMessage,
        messageForControlCommand: recoveryMessageView,
        substituteQuestion,
      });
      let classified = classify();
      // 历史接口的真人发送者没有 union_id，长连接事件有；按 union 授权的真人缺了它会被准入误拒。
      // 每次等待后都重算 verdict：期间开启的能力要补齐，撤销的能力不得按旧结论派发。
      const ready = new Map<number, any>();
      const identityUnresolved = new Set<number>();
      const failedHydrationMessageIds: string[] = [];
      const hasPendingHydration = () => events.some(event => {
        if (event?.[INGRESS_GAP_HYDRATED] === true) return false;
        const messageId = String(event?.message?.message_id ?? '');
        return !isDeduped(messageId) && rawRows.has(messageId) && mayHydrateBotCard(event);
      });
      const hydrateNewCandidates = async (): Promise<boolean> => {
        let changed = false;
        for (const [index, event] of events.entries()) {
          if (event?.[INGRESS_GAP_HYDRATED] === true) continue;
          const messageId = String(event?.message?.message_id ?? '');
          if (!messageId || isDeduped(messageId)) continue;
          const raw = rawRows.get(messageId);
          if (!raw || !mayHydrateBotCard(event)) continue;
          let hydrated: any;
          try {
            hydrated = await hydratePrimaryRecoveryMessage(larkAppId, raw, signal);
          } catch (error) {
            signal.throwIfAborted();
            // 本轮不再重复请求这张卡，先让同群已就绪消息结算；该群随后
            // 以失败收尾并保留断点，下一轮重试，不能把瞬态失败洗成成功。
            hydrated = { ...raw };
            Object.defineProperty(hydrated, INGRESS_GAP_HYDRATED, { value: true });
            failedHydrationMessageIds.push(messageId);
            logger.warn(`[ingress-gap:${larkAppId}] hydrate failed; deferring bot card msg=${messageId} chat=${chatId}: ${error instanceof Error ? error.message : String(error)}`);
          }
          signal.throwIfAborted();
          events[index] = larkReceiveEventFromHistoryMessage(
            hydrated, chatId, hydrated?.chat_type === 'p2p' ? 'p2p' : 'group', { preserveBotSenderIdentity: true },
          );
          ready.delete(index);
          changed = true;
        }
        return changed;
      };
      for (;;) {
        // 等待期间才获得资格的卡片仍可能只有列表占位；先补详情再解释 verdict。
        if (await hydrateNewCandidates()) classified = classify();
        for (const [index, verdict] of classified.entries()) {
          if (verdict.decision !== 'dispatch' || ready.has(index)) continue;
          const senderId = events[index].sender?.sender_id;
          const senderType = events[index].sender?.sender_type;
          // 刚重启时补到的真人新消息等同实时消息：输入捕获、外部授权、授权申请卡照常。
          // 按延迟消息处理会先认领再放弃，飞书随后的重推又被去重挡掉，这条就丢了。
          // 新鲜度锚定窗口规划时刻 window.until，而不是逐条处理的 Date.now()：慢扫描 /
          // 退避耗过 2min 时，重连时仍新鲜的消息不能被降级成延迟消息而漏掉授权与捕获。
          const fresh = window.startup === true && senderType === 'user'
            && window.until - verdict.createTime <= INGRESS_GAP_THRESHOLD_MS;
          const event = {
            ...events[index],
            __durableRecovery: { source: 'lark-history', ...(fresh ? { live: true } : { ingressGap: true }) },
          };
          // Bot 的 open_id 不属于联系人用户 API；历史已有的 app/open/union 身份
          // 已保留，本地兄弟/团队信任由原入口复核，不为每条 Bot 文本补查联系人。
          if (senderType !== 'app' && senderType !== 'bot' && senderId?.open_id && !senderId.union_id) {
            const union = await resolveUnionIdFromOpenIdStrict(larkAppId, senderId.open_id);
            const unionId = union.status === 'resolved' ? union.unionId
              : await resolveMessageSenderUnionId(larkAppId, verdict.messageId);
            if (unionId) event.sender = { ...event.sender, sender_id: { ...senderId, union_id: unionId } };
            else if (union.status === 'retryable') {
              // 保留结构化飞书码：worker 层靠它识别限频并停止整遍，不能退化成普通单群失败。
              const unionError = new Error(union.error) as Error & { code?: number };
              if (union.code !== undefined) unionError.code = union.code;
              throw unionError;
            }
            else if (Date.now() - verdict.createTime < LARK_LAST_REPUSH_MS) {
              // 这个人可能只凭 union 授权。现在交回入口会先认领再按无权限放弃，带完整身份的重推也被挡掉。
              const chatType = event.message?.chat_type === 'p2p' ? 'p2p' : 'group';
              await bindDefaultOncallBeforeTalk(larkAppId, chatId, chatType);
              if (!evaluateTalk(larkAppId, chatId, senderId.open_id, undefined, undefined, chatType).allowed) identityUnresolved.add(index);
            }
          }
          ready.set(index, event);
        }
        // union 查询期间可能已断线、失败或关闭：这一遍作废，不派发、不记已补完。
        signal.throwIfAborted();
        classified = classify();
        // 等待期间新放行的候选还没有补身份/上下文，或刚具备 hydrate 资格；
        // 准备后重算。两者都没有时本轮同步稳定，可以按最终 verdict 结算。
        const needsReady = classified.some((verdict, index) => verdict.decision === 'dispatch' && !ready.has(index));
        if (!needsReady && !hasPendingHydration()) break;
      }
      classified.forEach((verdict, index) => {
        const leftForRepush = verdict.decision === 'dispatch' && identityUnresolved.has(index);
        note(chatId, leftForRepush ? { ...verdict, decision: 'identity-unresolved' } : verdict);
        if (verdict.decision === 'dispatch' && !leftForRepush) input.dispatch(ready.get(index));
      });
      if (failedHydrationMessageIds.length > 0) {
        doneChats.delete(chatId);
        throw new Error(`hydration failed for ${failedHydrationMessageIds.join(', ')} in chat ${chatId}`);
      }
      doneChats.add(chatId);
    },
  });
  if (failedChats.length > 0) {
    const shown = failedChats.slice(0, 3)
      .map(({ chatId, error }) => `${chatId}: ${error instanceof Error ? error.message : String(error)}`);
    throw new Error(`${failedChats.length} of ${summary.chats} chat(s) failed: ${shown.join('; ')}`);
  }
  return {
    audit: {
      at: Date.now(),
      since: window.since,
      until: window.until,
      outageFrom: window.outageFrom,
      capped: window.capped,
      chats: summary.chats,
      scanned: verdicts.length,
      handedToEntry,
      skipped,
      truncatedChats,
      unavailableChats: summary.skippedChatIds,
      p2pCoverage,
    },
    verdicts,
  };
}

/**
 * 跟踪一个 bot 的长连接断点：每 30 秒把最后收到帧的时间写盘；断线时记下最早的断线起点；
 * 重启后首次连上必补收一遍，运行中重连则断开超过阈值才补收；完整跑完才清掉断点，失败保留并定时重试。
 * 只在单机模式使用，primary 有自己的 durable recovery。
 */
function startIngressGapTracker(input: {
  larkAppId: string;
  dispatch: (data: any) => void;
  sessionsReady: Promise<void>;
  listKnownP2pChats?: () => string[];
  excludedChatIds?: () => ReadonlySet<string>;
  isAnsweredNatively?: (chatId: string, messageId: string) => boolean;
  isSessionOwner?: (anchor: string, larkAppId: string) => boolean;
  hasScheduleMessageTrigger?: EventHandlers['hasScheduleMessageTrigger'];
  resolveCrossChatFollowedThread?: EventHandlers['resolveCrossChatFollowedThread'];
}): { connected(): void; disconnected(outageSince?: number, connectedAnchor?: number): void; close(): void } {
  const { larkAppId } = input;
  const read = readIngressGapCheckpoint(larkAppId);
  if (read.kind === 'corrupt') {
    let kept = '';
    try {
      kept = ` kept as ${quarantineIngressGapCheckpoint(larkAppId)}`;
    } catch (error) {
      kept = ` (could not keep it: ${error instanceof Error ? error.message : String(error)})`;
    }
    logger.warn(`[ingress-gap:${larkAppId}] checkpoint unreadable; this start does not backfill;${kept}`);
  }
  let checkpoint: IngressGapCheckpoint = read.kind === 'ok' ? read.checkpoint : {};
  let { outageFrom, liveSince, legacyEvidenceIncomplete } = read.kind === 'ok'
    ? (() => {
      const foreignAfter = checkpoint.aliveAt === undefined
        ? Number.NEGATIVE_INFINITY
        : checkpoint.aliveAt + 2 * INGRESS_GAP_FLUSH_MS;
      return restartOutageFrom(checkpoint, {
        ...claimTimes(larkAppId),
        firstForeignAt: firstClaimAtAfter(larkAppId, foreignAfter),
        legacyEvidenceIncomplete: legacyEvidenceMayBeIncomplete(larkAppId, checkpoint.aliveAt, foreignAfter),
      });
    })()
    : {};
  // 启动这一遍完整跑完之前一直有效：中途又断线也不能退回按阈值判断，否则短停机的缺口会被清掉。
  let startupPending = outageFrom !== undefined;
  let pendingWindow: IngressGapWindow | undefined;
  let consecutiveOverflowFailures = 0;
  let run: AbortController | undefined;
  let retryTimer: NodeJS.Timeout | undefined;
  let closed = false;
  const doneChats = new Set<string>();
  const pacer = newPrimaryRecoveryPacer();
  const save = () => {
    const inbound = getLarkConnectionHealth(larkAppId)?.lastInboundAt ?? undefined;
    checkpoint = {
      ...checkpoint,
      healthyAt: inbound ?? checkpoint.healthyAt,
      aliveAt: Date.now(),
      outageFrom,
      liveSince,
      legacyEvidenceIncomplete,
    };
    try {
      writeIngressGapCheckpoint(larkAppId, checkpoint);
    } catch (error) {
      logger.warn(`[ingress-gap:${larkAppId}] checkpoint write failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  save();
  const flushTimer = setInterval(save, INGRESS_GAP_FLUSH_MS);
  flushTimer.unref?.();

  const connected = (): void => {
    if (closed || run) return;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = undefined;
    const now = Date.now();
    // 本次断线第一次连上的时刻必须在规划窗口**之前**确定：窗口右边缘靠它判断
    // 「重连前后可能已实时送达」。若先 plan（此时 liveSince 还是 undefined）再赋值，
    // 首遍窗口及其后的 60s 重试都不带 liveSince；长重试越过 8h 去重 TTL（或认领被
    // 条数上限淘汰）后，右边缘那条其实已实时处理过的消息会被再次派发。
    let assignedLiveSince = false;
    if (outageFrom !== undefined && liveSince === undefined) {
      liveSince = now;
      assignedLiveSince = true;
    }
    pendingWindow = pendingWindow
      ? capIngressGapWindow(pendingWindow, now)
      : planIngressGapWindow(outageFrom, now, liveSince, legacyEvidenceIncomplete, startupPending);
    if (pendingWindow && liveSince !== undefined && pendingWindow.liveSince === undefined) {
      pendingWindow = { ...pendingWindow, liveSince };
    }
    if (pendingWindow && legacyEvidenceIncomplete && !pendingWindow.legacyEvidenceIncomplete) {
      pendingWindow = { ...pendingWindow, legacyEvidenceIncomplete: true };
    }
    if (!pendingWindow) {
      if (outageFrom !== undefined) {
        outageFrom = undefined;
        liveSince = undefined;
        legacyEvidenceIncomplete = undefined;
        save();
      }
      return;
    }
    // 从现在起消息会实时送达；这一遍没补齐又断时，下一遍据此判断哪些可能已经送达过。
    if (assignedLiveSince) save();
    const window = pendingWindow;
    const controller = new AbortController();
    run = controller;
    logger.info(
      `[ingress-gap:${larkAppId}] backfill start since=${new Date(window.since).toISOString()} `
      + `until=${new Date(window.until).toISOString()} outageFrom=${new Date(window.outageFrom).toISOString()}`
      + (window.narrowed ? ' capped=narrowed-15m' : window.capped ? ' capped=24h' : '')
      + (window.startup ? ' startup' : ''),
    );
    void (async () => {
      try {
        await input.sessionsReady;
        controller.signal.throwIfAborted();
        const { audit } = await recoverIngressGapOnce({
          larkAppId,
          window,
          dispatch: input.dispatch,
          signal: controller.signal,
          listKnownP2pChats: input.listKnownP2pChats,
          excludedChatIds: input.excludedChatIds,
          isAnsweredNatively: input.isAnsweredNatively,
          doneChats,
          pacer,
          isSessionOwner: input.isSessionOwner,
          hasScheduleMessageTrigger: input.hasScheduleMessageTrigger,
          resolveCrossChatFollowedThread: input.resolveCrossChatFollowedThread,
        });
        if (run !== controller) return;
        // 截断群已在 recoverIngressGapOnce 中保持未 done；这里失败关闭并保留断点，
        // 每轮告警给出群 ID，不能把“只看了最新 500 条”记成完整补收。
        if (audit.truncatedChats.length > 0) {
          throw new Error(
            `history scan limit reached in ${audit.truncatedChats.length} chat(s): `
            + `${audit.truncatedChats.join(', ')}; oldest messages remain unscanned`,
          );
        }
        // 旧版可能已经提前裁掉认领，未知消息既不能重放，也不能按成功清除；模糊标记已随
        // 断点落盘，后续启动不会被新 sidecar 的“证据变全”假象洗掉。
        if (legacyEvidenceIncomplete) {
          throw new Error('legacy claim evidence may be incomplete; uncertain messages withheld and outage kept');
        }
        // 私聊清单读不到时这一遍不算补齐：保留断点重试，已补完的群不重扫。
        if (audit.p2pCoverage === 'unavailable') throw new Error('known p2p chats unavailable');
        outageFrom = undefined;
        liveSince = undefined;
        legacyEvidenceIncomplete = undefined;
        pendingWindow = undefined;
        consecutiveOverflowFailures = 0;
        startupPending = false;
        doneChats.clear();
        checkpoint = { ...checkpoint, lastScan: audit };
        save();
        logger.info(
          `[ingress-gap:${larkAppId}] backfill complete chats=${audit.chats} scanned=${audit.scanned} `
          + `handedToEntry=${audit.handedToEntry} skipped=${JSON.stringify(audit.skipped)} `
          + `truncated=${audit.truncatedChats.length} unavailable=${audit.unavailableChats.length} p2p=${audit.p2pCoverage}`,
        );
      } catch (error) {
        // 已判失败的这一遍立即作废，在途的群不再派发、不记已补完。
        const superseded = run !== controller || controller.signal.aborted || closed;
        controller.abort(error);
        if (superseded) return;
        if (isIngressGapWindowOverflowError(error)) {
          consecutiveOverflowFailures += 1;
          if (consecutiveOverflowFailures >= INGRESS_GAP_FAILURE_NARROW_THRESHOLD && pendingWindow) {
            const narrowed = narrowIngressGapWindowOnFailure(pendingWindow, Date.now(), INGRESS_GAP_NARROW_WINDOW_MS);
            if (narrowed) {
              pendingWindow = narrowed;
              outageFrom = narrowed.outageFrom;
              doneChats.clear();
              consecutiveOverflowFailures = 0;
              save();
              logger.warn(
                `[ingress-gap:${larkAppId}] narrowing backfill window to last `
                + `${Math.round(INGRESS_GAP_NARROW_WINDOW_MS / 60_000)}m after `
                + `${INGRESS_GAP_FAILURE_NARROW_THRESHOLD} consecutive timeout/scan-limit failures; `
                + `new since=${new Date(narrowed.since).toISOString()}`,
              );
            }
          }
        } else {
          consecutiveOverflowFailures = 0;
        }
        logger.warn(
          `[ingress-gap:${larkAppId}] backfill failed; outage kept, retrying in ${INGRESS_GAP_RETRY_MS}ms: `
          + `${error instanceof Error ? error.message : String(error)}`,
        );
        retryTimer = setTimeout(connected, INGRESS_GAP_RETRY_MS);
        retryTimer.unref?.();
      } finally {
        if (run === controller) run = undefined;
      }
    })();
  };

  const disconnected = (outageSince?: number, connectedAnchor?: number): void => {
    if (closed) return;
    run?.abort(new Error('ingress gap backfill interrupted by disconnect'));
    run = undefined;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = undefined;
    pendingWindow = undefined;
    consecutiveOverflowFailures = 0;
    doneChats.clear();
    // A hosted data-plane outage starts when sustained dial failures began,
    // not at the last application message (which may be many hours earlier).
    // Control/direct transports retain the last-real-frame boundary. When no
    // frame/checkpoint boundary exists (a brand-new idle bot whose first long
    // outage never saw inbound), fall back to the last confirmed-connected anchor
    // supplied by the hosted connection so a scan window is still planned.
    const lastFrame = outageSince
      ?? getLarkConnectionHealth(larkAppId)?.lastInboundAt
      ?? checkpoint.healthyAt
      ?? connectedAnchor;
    if (lastFrame !== undefined && lastFrame !== null && (outageFrom === undefined || lastFrame < outageFrom)) {
      outageFrom = lastFrame;
    }
    save();
  };

  return {
    connected,
    disconnected,
    close: () => {
      if (closed) return;
      closed = true;
      run?.abort(new Error('Lark event dispatcher closed'));
      run = undefined;
      if (retryTimer) clearTimeout(retryTimer);
      clearInterval(flushTimer);
      save();
    },
  };
}

// Reserve before joining the canonical anchor queue. The raw routing lane is
// released as soon as work is enqueued, so completion records alone leave a gap
// for another edit (or receive/edit crossing different ingress lanes).
const pendingMessageTriggers = new Set<string>();

function messageTriggerKey(larkAppId: string, messageId: string): string {
  return `${larkAppId}:${messageId}`;
}

function isMessageTriggerClaimed(larkAppId: string, messageId: string): boolean {
  return hasTriggeredMessage(larkAppId, messageId)
    || pendingMessageTriggers.has(messageTriggerKey(larkAppId, messageId));
}

function canRecoverListenerPreflightFromHistory(larkAppId: string, messageId: string): boolean {
  return !isMessageTriggerClaimed(larkAppId, messageId)
    && !hasListenerPreflightRejection(larkAppId, messageId)
    && (!hasClaimedMessage(larkAppId, messageId) || hasPendingListenerPreflight(larkAppId, messageId));
}

/**
 * Take the cross-daemon atomic topic-lease message claim at the single point
 * that is AFTER external-authorization admission and immediately before handler
 * dispatch. The candidacy was computed in processMessageEvent's group gate and
 * carried on RoutingContext. Deferring the write here is what keeps a message
 * parked for #4653 external actor authorization (and its later authorized
 * replay) from being swallowed by the early priorClaim==='claimed' drop.
 *
 * Returns true when dispatch may proceed; false when this dispatch must be
 * skipped because another bot/daemon already won the claim or the claim store
 * is unreadable (fail-closed). Messages that were never lease candidates are
 * untouched and always proceed (legacy behavior).
 */
function claimTopicLeaseForDispatch(payload: PendingForwardTopicPayload, appId: string): boolean {
  const candidacy = payload.ctx.topicLeaseClaim;
  if (!candidacy?.eligible || !candidacy.candidate) return true;
  const messageId = payload.ctx.messageId;
  const rootId = (payload.data as { message?: { root_id?: unknown } } | undefined)?.message?.root_id;
  if (!messageId || typeof rootId !== 'string' || rootId.length === 0) return true;
  const result = claimTopicLeaseMessage(appId, payload.ctx.chatId, rootId, messageId);
  if (result === 'claimed') return true;
  if (result === 'already_claimed') {
    logger.debug(`[topic-lease:${appId}] message already claimed post-admission; yielding msg=${messageId.substring(0, 12)}`);
    return false;
  }
  if (result === 'unavailable') {
    // The claim subsystem is disabled by design: BOTMUX_COORDINATION_MODE=primary
    // (leases explicitly 501/off) or the store is not initialized. The lease
    // feature is inactive there, so fall back to ordinary mention-policy /
    // managed-subtopic dispatch rather than silently switching legacy routing
    // off. Only 'unknown' (a real SQLite read/write failure) fails closed.
    logger.debug(`[topic-lease:${appId}] claim subsystem unavailable (${result}); legacy dispatch proceeds msg=${messageId.substring(0, 12)}`);
    return true;
  }
  logger.warn(`[topic-lease:${appId}] post-admission claim write failed (${result}); yielding msg=${messageId.substring(0, 12)}`);
  return false;
}

export interface DispatchHumanMessageDeps {
  resolveNonsupportMessage?: typeof resolveNonsupportMessage;
  replyMessage?: (
    larkAppId: string,
    messageId: string,
    content: string,
    msgType?: string,
    replyInThread?: boolean,
    uuid?: string,
  ) => Promise<string>;
  runPrecheck?: typeof runPrecheck;
  runPrecheckRelease?: typeof runPrecheckRelease;
}

function precheckCardSummary(text: string): string | undefined {
  const firstLine = text
    .split(/\r?\n/)
    .map(line => line.replace(/^[#>*\-\s]+/, '').replace(/[*_`~]+/g, '').trim())
    .find(Boolean);
  if (!firstLine) return undefined;
  return firstLine.length > 80 ? `${firstLine.slice(0, 79)}…` : firstLine;
}

/**
 * Render precheck reply text as a borderless Lark Card 2.0 markdown card so
 * bold/headings/inline-code render cleanly just like normal botmux replies,
 * checking the real serialized Lark wire size (<= 30KB) with automatic plain-text fallback.
 */
function formatPrecheckReplyPayload(
  text: string,
  chatId: string,
  replyUuid: string | undefined,
  larkAppId: string,
): { content: string; msgType: 'interactive' | 'text' } {
  try {
    // 监听预检发生在会话建立之前，没有可归属的会话，保持无页脚。
    const rawCardJson = buildMarkdownCard(text, undefined, '', undefined, undefined, 'disabled', undefined, undefined, getBotBrand(larkAppId));
    const parsed = JSON.parse(rawCardJson);
    if (Array.isArray(parsed?.body?.elements) && parsed.body.elements.length > 0) {
      const summary = precheckCardSummary(text);
      if (summary) {
        parsed.config = { ...(parsed.config ?? {}), summary: { content: summary } };
      }
      const cardJson = JSON.stringify(parsed);
      if (turnReplyCardRequestBytes(cardJson, chatId, replyUuid) <= TURN_REPLY_CARD_MAX_BYTES) {
        return { content: cardJson, msgType: 'interactive' };
      }
    }
  } catch (err) {
    logger.debug(`[listener-precheck] markdown card render failed, falling back to plain text: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { content: text, msgType: 'text' };
}

/** Deterministic RFC-4122-shaped idempotency UUID for precheck reply delivery. */
export function derivePrecheckReplyUuid(larkAppId: string, messageId: string): string {
  const hash = createHash('sha256').update(`precheck-reply:${larkAppId}:${messageId}`).digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Lark business error codes where message delivery state is explicitly
 * in-flight or server-side ambiguous (the message may already have been
 * accepted/sent under the deterministic reply UUID).
 */
const UNCERTAIN_PRECHECK_REPLY_LARK_CODES: ReadonlySet<number> = new Set([
  LARK_CODE_MESSAGE_BEING_SENT, // 230049: message is still being sent
  LARK_CODE_MESSAGE_INTERNAL_ERROR, // 2200: message API internal error
  99991401, // system busy / server timeout
  99991500, // server internal error
]);

/**
 * Distinguish definite client/business rejection (`reply_error`: message was
 * not posted) from network/timeout/5xx/in-flight errors (`reply_uncertain`:
 * delivery to Lark is unknown and may have succeeded under the deterministic
 * reply UUID).
 */
function classifyPrecheckReplyFailureReason(err: unknown): 'reply_error' | 'reply_uncertain' {
  const { larkCode, httpStatus } = extractLarkErrorShape(err);
  if (larkCode !== undefined && UNCERTAIN_PRECHECK_REPLY_LARK_CODES.has(larkCode)) {
    return 'reply_uncertain';
  }
  if (httpStatus !== undefined) {
    if (httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408) {
      return 'reply_error';
    }
    if (httpStatus >= 500 || httpStatus === 408) {
      return 'reply_uncertain';
    }
  }
  if (larkCode !== undefined && larkCode !== 0) {
    return 'reply_error';
  }
  return 'reply_uncertain';
}

/**
 * Resolve the trusted execution directory for precheck/release hooks.
 * Only local-only `precheck.cwd` is accepted. The Dashboard-editable listener
 * `workingDir`, bot `defaultWorkingDir`, and `defaultOncall.workingDir` are
 * deliberately excluded: otherwise a Dashboard writer could change which
 * relative executable the daemon runs. When omitted, the child inherits the
 * daemon process cwd.
 */
function resolveListenerPrecheckCwd(precheckCfg: MessageListenerPrecheckConfig): string | undefined {
  const raw = precheckCfg.cwd?.trim();
  return raw ? expandHomePath(raw) : undefined;
}

async function dispatchHumanMessageViaHandlers(
  larkAppId: string,
  handlers: EventHandlers,
  payload: PendingForwardTopicPayload,
  capMs?: number,
  listenerBackfill?: { signal?: AbortSignal },
  deps?: DispatchHumanMessageDeps,
): Promise<void> {
  const claim = personalSubstituteDispatchClaims.get(payload.ctx);
  try {
    await dispatchHumanMessageViaHandlersInner(larkAppId, handlers, payload, capMs, listenerBackfill, deps);
    claim?.complete();
  } catch (error) {
    if (payload.ctx.ingressAdmission?.admitted === true) claim?.complete();
    else claim?.release();
    throw error;
  } finally {
    personalSubstituteDispatchClaims.delete(payload.ctx);
  }
}

async function dispatchHumanMessageViaHandlersInner(
  larkAppId: string,
  handlers: EventHandlers,
  payload: PendingForwardTopicPayload,
  capMs?: number,
  listenerBackfill?: { signal?: AbortSignal },
  deps?: DispatchHumanMessageDeps,
): Promise<void> {
  const appId = payload.ctx.larkAppId ?? larkAppId;
  // This helper is also a dispatch seam for flows that may run without a registered
  // bot (tests, in-flight unregistration). Resolve policy defensively; an unknown
  // app must fall through to the ordinary handlers, not throw "Bot not registered".
  const intakePolicy = getAllBots().find(bot => bot.config.larkAppId === appId)?.config.oncallGroup;
  if (payload.ctx.chatType === 'group' && oncallPrivateIntakeEnabled(intakePolicy, payload.ctx.chatId)) return;
  const messageId = payload.ctx.messageId;
  // Primary retries must reach the daemon's existing-turn admission receipt.
  const primaryIntake = payload.ctx.oncallPrivateIntake && payload.ctx.durablePrimaryDispatch;
  if (messageId && !primaryIntake && isMessageTriggerClaimed(appId, messageId)) {
    logger.debug(`[message-trigger:${appId}] duplicate dispatch ignored msg=${messageId.substring(0, 12)}`);
    return;
  }
  const key = messageId && !primaryIntake ? messageTriggerKey(appId, messageId) : undefined;
  const { chatId, messageListener } = payload.ctx;
  const preflight = messageListener?.preflight;
  if (preflight && hasListenerPreflightRejection(appId, messageId)) return;
  let claimed = false;
  const claim = () => {
    if (key) pendingMessageTriggers.add(key);
    claimed = true;
  };
  if (!preflight) claim();
  let completed = false;
  let precheckIntercepted = false;
  let replyFailedFallback = false;
  let precheckCancelled = false;
  try {
    const signal = payload.ctx.durablePrimaryDispatch?.signal ?? listenerBackfill?.signal;
    let stillCurrent: (() => boolean) | undefined;
    if (preflight && messageListener) {
      const currentBot = () => {
        try { return getBot(appId); } catch { return undefined; }
      };
      const bot = currentBot();
      const listener = bot && findMessageListenerForChat(bot, chatId);
      if (!bot || !listener?.preflight?.enabled || listenerPreflightRevision(listener) !== preflight.revision || signal?.aborted) return;
      // Screening runs outside the canonical anchor queue. A group-wide chat
      // session must be able to receive direct @mentions while a listener
      // candidate is still being classified.
      const safe = redactProtectedLarkEvent(payload.data, config.session.dataDir);
      if (safe.__protectedResultRedacted) return;
      const policyCurrent = () => {
        const latest = currentBot();
        const current = latest && findMessageListenerForChat(latest, chatId);
        return current === listener && listenerPreflightRevision(current) === preflight.revision
          && !oncallPrivateIntakeEnabled(latest?.config.oncallGroup, chatId);
      };
      // A receive event is already durably seen. Record that it reached
      // screening so history can distinguish an interrupted evaluation from a
      // WS delivery that was filtered out earlier in routing.
      if (!listenerBackfill && hasClaimedMessage(appId, messageId)) {
        markListenerPreflightPending(appId, messageId);
      }
      const verdict = await classifyListenerMessage(bot, chatId, {
        messageId,
        messageType: messageListener.msgType,
        rawContent: listenerMessageRawContent(safe.message),
        config: preflight.config,
        revision: preflight.revision,
      }, { signal, policyCurrent });
      stillCurrent = () => !signal?.aborted && policyCurrent()
        && !redactProtectedLarkEvent(payload.data, config.session.dataDir).__protectedResultRedacted;
      if (!stillCurrent() || (listenerBackfill && !canRecoverListenerPreflightFromHistory(appId, messageId))) return;
      if (verdict.decision !== 'allow') {
        if (verdict.decision === 'deny') markListenerPreflightRejected(appId, messageId);
        return;
      }
    }

    // Only reserve a screened message when its canonical dispatch is ready
    // to run. While an allowed candidate waits for the anchor, a direct @
    // can still take precedence or the admin can invalidate the old rule.
    const claimScreenedDispatch = () => {
      if (!stillCurrent) return true;
      if (!stillCurrent()) return false;
      const alreadyHandled = listenerBackfill
        ? !canRecoverListenerPreflightFromHistory(appId, messageId)
        : isMessageTriggerClaimed(appId, messageId) || hasListenerPreflightRejection(appId, messageId);
      if (alreadyHandled) return false;
      claim();
      return true;
    };
    const authorizeExternalActor = async (): Promise<boolean> => {
      if (!handlers.authorizeExternalActor || payload.ctx.externalAuthorizationExempt === true) return true;
      // 外部授权会发授权卡等人确认；断线补收的旧消息不能触发审批，不执行。
      if (payload.data?.__durableRecovery?.ingressGap === true) {
        logger.info(`[ingress-gap:${appId}] recovered msg=${messageId} needs external authorization; not executed`);
        return false;
      }
      const authorization = await handlers.authorizeExternalActor(payload.data, payload.ctx);
      if (authorization === 'pass') return true;
      if (authorization === 'retry') {
        (payload.ctx.ingressAdmission ??= { admitted: false }).retryReason = 'external_actor_authorization_unavailable';
      }
      return false;
    };
    if (payload.ctx.crossChatThreadFollowUp) {
      if (!await authorizeExternalActor()) return;
      if (!claimTopicLeaseForDispatch(payload, appId)) return;
      const targetAnchor = payload.ctx.runtimeRoutingAnchor ?? payload.ctx.anchor;
      await serializeByAnchor(targetAnchor, async () => {
        if (!claimScreenedDispatch()) return;
        await handlers.handleThreadReply(payload.data, payload.ctx);
        completed = true;
      }, capMs);
      return;
    }
    const primaryOwner = payload.ensurePrimaryOwner ? await payload.ensurePrimaryOwner() : undefined;
    if (primaryOwner === 'retry' || (stillCurrent && !stillCurrent())) return;
    if (!await authorizeExternalActor()) return;
    if (!claimTopicLeaseForDispatch(payload, appId)) return;
    const ownsSession = () => primaryOwner === 'owned' || (handlers.isSessionOwner?.(payload.ctx.runtimeRoutingAnchor ?? payload.ctx.anchor, larkAppId) ?? payload.ownsSession);
    if (!preflight && await handlers.handleSecretaryInput?.(payload.data, payload.ctx)) {
      completed = true;
      return;
    }
    if (!preflight && !payload.ctx.oncallPrivateIntake && handlers.handlePrincipalLaneMessage
        && await handlers.handlePrincipalLaneMessage(payload.data, payload.ctx, ownsSession())) {
      completed = true;
      return;
    }
    let stale = false;
    const listenerMatch = payload.ctx.messageListener;
    const precheckCfg = listenerMatch?.precheck;
    const hasActivePrecheck = Boolean(
      listenerMatch
      && precheckCfg?.enabled === true
      && Array.isArray(precheckCfg.command)
      && precheckCfg.command.length > 0
      && typeof precheckCfg.command[0] === 'string'
      && precheckCfg.command[0].trim().length > 0,
    );
    // Hooks may finish out of order. Join the canonical FIFO in arrival
    // order without holding it during authorization or plugin handling.
    if (payload.seedOrder?.previous) await payload.seedOrder.previous;
    payload.seedOrder?.release();
    await serializeByAnchor(payload.ctx.anchor, async () => {
      if (!claimScreenedDispatch()) { stale = true; return; }
      if (payload.ctx.oncallPrivateIntake) {
        payload.ctx.durablePrimaryDispatch?.signal.throwIfAborted();
        payload.beforeDispatch?.();
        const intake = payload.ctx.oncallPrivateIntake;
        if (!hasOncallGroupChat(getBot(appId).config.oncallGroup, intake.groupChatId)) return;
        new OncallPrivateIntakeStore(config.session.dataDir).recordReply(intake, payload.ctx.messageId);
      }
      if (ownsSession()) {
        return handlers.handleThreadReply(payload.data, payload.ctx);
      }
      // ask-only 只能结算/丢弃，所有权在路由等待中丢失时绝不能改走新话题入口。
      if (payload.ctx.askTextReplyOnly) {
        logger.info(`[ask-reply:${appId}] session ownership lost before dispatch; dropping msg=${messageId}`);
        return;
      }
      if (hasActivePrecheck && listenerMatch && precheckCfg) {
        // Durable inbox multi-process consumers can lose and re-claim events
        // across workers; until claim-fenced replies with stable event UUIDs
        // exist, skip side-effecting precheck on durable primary dispatches.
        if (payload.ctx.durablePrimaryDispatch) {
          logger.info(
            `[listener-precheck:${appId}] decision=skipped kind=- latency_ms=0 ` +
            `shadow=${precheckCfg.shadowOnly === true} fail_open_reason=durable_primary_unsupported`,
          );
          return handlers.handleNewTopic(payload.data, payload.ctx);
        }

        const resolveCard = deps?.resolveNonsupportMessage ?? resolveNonsupportMessage;
        const sendReply = deps?.replyMessage ?? replyMessage;
        const execPrecheck = deps?.runPrecheck ?? runPrecheck;
        const execRelease = deps?.runPrecheckRelease ?? runPrecheckRelease;

        // Revalidate the listener after every await with side effects. The
        // rule may be disabled/replaced while the external command is running,
        // and a poll backfill may have been abandoned by its watchdog.
        const readCurrentListener = (): { known: boolean; revision?: string } => {
          try {
            const bot = getBot(appId);
            const current = findMessageListenerForChat(bot, payload.ctx.chatId);
            return {
              known: true,
              ...(current ? { revision: listenerPreflightRevision(current) } : {}),
            };
          } catch {
            // Isolated dispatch tests and in-flight bot unregistration.
            return { known: false };
          }
        };
        const initialListener = readCurrentListener();
        const initialKnown = initialListener.known;
        const initialRevision = initialListener.revision;
        const precheckStillCurrent = (): boolean => {
          if (signal?.aborted) return false;
          try {
            if (stillCurrent && !stillCurrent()) return false;
          } catch {
            return false;
          }
          const current = readCurrentListener();
          if (!current.known) return !initialKnown;
          return current.revision !== undefined && current.revision === initialRevision;
        };
        const cancelPrecheck = (reason: string): void => {
          precheckCancelled = true;
          stale = true;
          logger.info(
            `[listener-precheck:${appId}] decision=cancelled kind=- latency_ms=0 ` +
            `shadow=${precheckCfg.shadowOnly === true} fail_open_reason=${reason}`,
          );
        };
        if (!precheckStillCurrent()) {
          cancelPrecheck(signal?.aborted ? 'dispatch_aborted' : 'listener_changed_before_precheck');
          return;
        }

        if (payload.data?.message) {
          const origType = payload.data.message.message_type;
          try {
            await resolveCard(payload.data, appId);
            // A nonsupport message's first resolution only reveals its real
            // type. When that type is interactive, run the interactive resolver
            // too so the hook sees the same merged card (buttons, URLs and
            // lazy sub-cards) that the ensuing session would receive.
            if (origType === 'nonsupport' && payload.data.message.message_type === 'interactive') {
              await resolveCard(payload.data, appId);
            }
            const resolvedOk = origType === 'interactive'
              ? hasResolvedCardText(payload.data.message.content)
              : (origType === 'nonsupport'
                  ? (payload.data.message.message_type !== 'nonsupport'
                      && (payload.data.message.message_type !== 'interactive'
                          || hasResolvedCardText(payload.data.message.content)))
                  : false);
            payload.ctx.precheckCardResolved = resolvedOk ? 'resolved' : 'failed';
          } catch (err) {
            if (err instanceof ProtectedResultReadError) {
              logger.warn(`[listener-precheck:${appId}] protected read policy unavailable during card resolve; skipping precheck hook`);
              return handlers.handleNewTopic(payload.data, payload.ctx);
            }
            payload.ctx.precheckCardResolved = 'failed';
            logger.debug(`[listener-precheck:${appId}] card resolve failed before precheck: ${err instanceof Error ? err.message : String(err)}`);
          }

          try {
            refreshListenerCardTextFromResolved(listenerMatch, payload.data.message, { upgradeNonsupport: true });
          } catch (err) {
            if (err instanceof ProtectedResultReadError) {
              logger.warn(`[listener-precheck:${appId}] protected read policy unavailable; skipping precheck hook`);
              return handlers.handleNewTopic(payload.data, payload.ctx);
            }
            throw err;
          }
        }

        if (!precheckStillCurrent()) {
          cancelPrecheck(signal?.aborted ? 'dispatch_aborted_before_command' : 'listener_changed_before_command');
          return;
        }

        // Align root_message_id with handleNewTopic's persisted session anchor
        // (`scope === 'thread' ? anchor : replyAnchorId`, see daemon.ts) while
        // also passing Lark's original thread_root_id (`message.root_id` or `message_id`).
        const sessionAnchorId = payload.ctx.scope === 'thread'
          ? payload.ctx.anchor
          : (payload.ctx.replyAnchorMessageId ?? messageId);
        const threadRootId = (typeof payload.data?.message?.root_id === 'string' && payload.data.message.root_id.trim())
          ? payload.data.message.root_id.trim()
          : messageId;
        const listenerName = listenerMatch.name ?? '';
        const precheckPayload: PrecheckInputPayload = {
          lark_app_id: appId,
          chat_id: payload.ctx.chatId,
          root_message_id: sessionAnchorId,
          thread_root_id: threadRootId,
          message_id: messageId,
          listener_name: listenerName,
          title: listenerMatch.messageTitle ?? '',
          card_text: listenerMatch.messageText ?? '',
          shadow_only: precheckCfg.shadowOnly === true,
        };
        const makeReleasePayload = (releaseReason: PrecheckReleaseReason): PrecheckReleasePayload => ({
          lark_app_id: appId,
          chat_id: payload.ctx.chatId,
          root_message_id: sessionAnchorId,
          thread_root_id: threadRootId,
          message_id: messageId,
          listener_name: listenerName,
          release_reason: releaseReason,
        });
        const cwd = resolveListenerPrecheckCwd(precheckCfg);
        const result = await execPrecheck(precheckCfg, precheckPayload, { cwd });
        const decision = result.failOpen ? 'fail_open' : result.action;
        logger.info(
          `[listener-precheck:${appId}] decision=${decision} kind=${result.kind ?? '-'} ` +
          `latency_ms=${result.latencyMs} shadow=${precheckCfg.shadowOnly === true} ` +
          `fail_open_reason=${result.failOpenReason ?? '-'} reason=${result.reason ?? '-'}`,
        );

        if (precheckCfg.shadowOnly !== true && result.failOpen && result.maybeMutated === true) {
          await execRelease(precheckCfg, makeReleasePayload('precheck_uncertain'), { cwd });
        }

        const shouldReleaseUnlessAdmitted = precheckCfg.shadowOnly !== true
          && !result.failOpen
          && result.action === 'allow';
        if (!precheckStillCurrent()) {
          if (shouldReleaseUnlessAdmitted) {
            await execRelease(precheckCfg, makeReleasePayload('not_admitted'), { cwd });
          }
          cancelPrecheck(signal?.aborted ? 'dispatch_aborted_after_command' : 'listener_changed_after_command');
          return;
        }

        if (precheckCfg.shadowOnly !== true && !result.failOpen && result.action === 'reply_and_skip') {
          if (result.skip_reply === true || listenerMatch.replyMode === 'none') {
            precheckIntercepted = true;
            return;
          }
          const replyUuid = derivePrecheckReplyUuid(appId, messageId);
          const replyInThread = listenerMatch.replyMode === 'thread';
          const replyTargetId = replyInThread ? threadRootId : messageId;
          const replyPayload = formatPrecheckReplyPayload(result.reply_text!, payload.ctx.chatId, replyUuid, appId);
          try {
            await sendReply(appId, replyTargetId, replyPayload.content, replyPayload.msgType, replyInThread, replyUuid);
            precheckIntercepted = true;
            return;
          } catch (err) {
            const releaseReason = classifyPrecheckReplyFailureReason(err);
            const failReason = `${releaseReason}:${err instanceof Error ? err.message : String(err)}`;
            logger.warn(
              `[listener-precheck:${appId}] decision=fail_open kind=${result.kind ?? '-'} ` +
              `latency_ms=${result.latencyMs} shadow=false fail_open_reason=${failReason}`,
            );
            replyFailedFallback = true;
            await execRelease(precheckCfg, makeReleasePayload(releaseReason), { cwd });
            if (!precheckStillCurrent()) {
              cancelPrecheck(signal?.aborted ? 'dispatch_aborted_after_reply_failure' : 'listener_changed_after_reply_failure');
              return;
            }
          }
        }

        const admission = (payload.ctx.ingressAdmission ??= { admitted: false });
        try {
          await handlers.handleNewTopic(payload.data, payload.ctx);
        } catch (err) {
          if (shouldReleaseUnlessAdmitted && admission.admitted !== true) {
            await execRelease(precheckCfg, makeReleasePayload('handle_new_topic_failed'), { cwd });
          }
          throw err;
        }
        if (shouldReleaseUnlessAdmitted && admission.admitted !== true) {
          await execRelease(precheckCfg, makeReleasePayload('not_admitted'), { cwd });
        }
        return;
      }
      return handlers.handleNewTopic(payload.data, payload.ctx);
    }, capMs);
    completed = !stale;
  } finally {
    // A pre-admission failure can be retried by a later edit. Once admitted,
    // even a subsequent presentation error must not allow the task to run again.
    // On a reply-failed precheck fallback, only mark triggered if downstream
    // actually admitted the task (a non-admitting return like prompt.submit
    // rejection must remain retryable).
    const admitted = payload.ctx.ingressAdmission?.admitted === true;
    const persistTriggered = precheckIntercepted || (replyFailedFallback
      ? admitted
      : shouldPersistTriggeredMessage({
          durablePrimaryDispatch: !!payload.ctx.durablePrimaryDispatch,
          handlerCompleted: completed,
          admitted,
          retryPending: !!payload.ctx.ingressAdmission?.retryReason,
        }));
    if (messageId && persistTriggered) {
      markMessageTriggered(appId, messageId);
      if (listenerBackfill) claimMessageOnce(appId, messageId);
      if (!precheckIntercepted) {
        const seedMessageId = payload.ctx.forwardSeedData?.message?.message_id;
        if (typeof seedMessageId === 'string' && seedMessageId && seedMessageId !== messageId) {
          markMessageTriggered(appId, seedMessageId);
        }
      }
    } else if (messageId && !admitted && (replyFailedFallback || precheckCancelled)) {
      // Poll backfill claims before dispatch (and WS may have a persistent
      // claim too). Release it when the precheck path was cancelled before
      // admission or the reply-failure fallback was not admitted, so the next
      // poll / redelivery can retry instead of skipping forever.
      releaseMessageClaim(appId, messageId);
    }
    if (key && claimed) pendingMessageTriggers.delete(key);
  }
}

export const __testOnly_dispatchHumanMessageViaHandlers = dispatchHumanMessageViaHandlers;

async function dispatchPolledMessageListenerMatch(input: {
  larkAppId: string;
  handlers: EventHandlers;
  data: any;
  match: MessageListenerMatch;
  chatId: string;
  messageId: string;
  signal?: AbortSignal;
}): Promise<void> {
  if (isRecentlyRecalledLocally(input.larkAppId, input.messageId, input.chatId)) {
    logger.debug(`[message-listener:${input.larkAppId}] polled recalled message ignored msg=${input.messageId.substring(0, 12)}`);
    return;
  }
  const alreadyHandled = input.match.preflight
    ? !canRecoverListenerPreflightFromHistory(input.larkAppId, input.messageId)
    : hasClaimedMessage(input.larkAppId, input.messageId)
      || hasListenerPreflightRejection(input.larkAppId, input.messageId);
  if (alreadyHandled) {
    logger.debug(`[message-listener:${input.larkAppId}] polled duplicate ignored msg=${input.messageId.substring(0, 12)}`);
    return;
  }
  if (assistantMultiUserGroupsOff(input.larkAppId)) {
    const admission = await assistantSoloGroupAdmission(input.larkAppId, input.chatId);
    if (!admission.ok && admission.reason === 'lookup_failed') {
      logger.debug(`[message-listener:${input.larkAppId}] owner lookup failed for ${input.chatId.substring(0, 12)}; retry next poll`);
      return;
    }
    if (!admission.ok && admission.reason !== 'unclaimed') {
      if (admission.reason === 'owner_absent' && admission.ownerOpenId) {
        logger.info(`[assistant-mode:${input.larkAppId}] owner ${admission.ownerOpenId.slice(0, 12)}… absent before polled routing in ${input.chatId.substring(0, 12)}; treating as left`);
        await input.handlers.handleChatMemberUserDeleted?.(input.chatId, [admission.ownerOpenId], input.larkAppId);
      }
      if (input.match.preflight) markListenerPreflightRejected(input.larkAppId, input.messageId);
      else claimMessageOnce(input.larkAppId, input.messageId);
      logger.debug(`[message-listener:${input.larkAppId}] polled message ignored permanently: ${admission.reason}`);
      return;
    }
  }
  if (input.signal?.aborted) return;
  if (!input.match.preflight && !claimMessageOnce(input.larkAppId, input.messageId)) {
    logger.debug(`[message-listener:${input.larkAppId}] polled duplicate ignored msg=${input.messageId.substring(0, 12)}`);
    return;
  }
  logger.info(
    `[message-listener:${input.larkAppId}] matched polled chat=${input.chatId.substring(0, 12)} ` +
    `msg=${input.messageId.substring(0, 12)} sender=${input.match.senderOpenId?.substring(0, 12) ?? '-'}`,
  );
  await dispatchHumanMessageViaHandlers(input.larkAppId, input.handlers, listenerRoutingContext({
    data: input.data,
    match: input.match,
    chatId: input.chatId,
    messageId: input.messageId,
    chatType: 'group',
    larkAppId: input.larkAppId,
  }), undefined, input.match.preflight ? { signal: input.signal } : undefined);
}

/**
 * 轮询游标：整轮看门狗放弃某一轮时记下进行到的群，下一轮从这里接着轮，避免
 * 「前缀群累计耗时稳定超时 → 每轮都从头开始 → 靠后的群永远轮不到」。
 * skip=true 表示上一轮连第一个群都没做完就被放弃——这时从它的下一个群开始，
 * 保证每一轮要么至少完成一个群、要么越过卡死的那个群，所有群最终都会被轮到。
 */
const messageListenerPollCursor = new Map<string, { chatId: string; skip: boolean }>();

interface MessageListenerPollProgress {
  /** 本轮实际轮询顺序的第一个群。 */
  firstChatId?: string;
  /** 本轮正在处理的群。 */
  currentChatId?: string;
}

function orderChatIdsFromCursor(larkAppId: string, chatIds: string[]): string[] {
  const cursor = messageListenerPollCursor.get(larkAppId);
  if (!cursor) return chatIds;
  const idx = chatIds.indexOf(cursor.chatId);
  if (idx < 0) return chatIds;
  const start = cursor.skip ? (idx + 1) % chatIds.length : idx;
  return [...chatIds.slice(start), ...chatIds.slice(0, start)];
}

const MESSAGE_LISTENER_POLL_TRANSIENT_RETRY_DELAY_MS = 250;
let messageListenerPollTransientRetryDelayMs = MESSAGE_LISTENER_POLL_TRANSIENT_RETRY_DELAY_MS;

export function __setMessageListenerPollTransientRetryDelayMsForTest(delayMs?: number): void {
  messageListenerPollTransientRetryDelayMs = delayMs ?? MESSAGE_LISTENER_POLL_TRANSIENT_RETRY_DELAY_MS;
}

const TRANSIENT_LISTENER_POLL_TRANSPORT_CODES = new Set([
  'ECONNRESET',
  'EPIPE',
  'ERR_SOCKET_CLOSED',
  'UND_ERR_SOCKET',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
]);

const TRANSIENT_LISTENER_POLL_TRANSPORT_RE =
  /\b(?:ECONNRESET|EPIPE|ERR_SOCKET_CLOSED|UND_ERR_SOCKET|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH)\b|socket hang up|socket disconnected|connection reset/i;

const LISTENER_POLL_TIMEOUT_CODES = new Set(['ECONNABORTED', 'ETIMEDOUT']);
const LISTENER_POLL_TIMEOUT_RE =
  /\b(?:ECONNABORTED|ETIMEDOUT)\b|timeout of \d+ms exceeded|\btimed?\s*out\b|\btimeout\b/i;
const LISTENER_POLL_HTTP_4XX_MESSAGE_RE =
  /(?:status code\s*:?\s*|\bHTTP(?:\/\d(?:\.\d+)?[A-Za-z]*)?\s+)(4\d{2})\b/i;
const LISTENER_POLL_ABORT_TEXT_RE = /\b(?:AbortError|CanceledError|ERR_CANCELED|ABORT_ERR)\b/;
const LISTENER_POLL_ERROR_GRAPH_LIMIT = 64;

interface ListenerPollErrorGraph {
  nodes: unknown[];
  truncated: boolean;
}

/** Walk `cause` and AggregateError.errors without recursion or cycle loops. */
function collectListenerPollErrorGraph(err: unknown): ListenerPollErrorGraph {
  const nodes: unknown[] = [];
  const seen = new Set<unknown>();
  const queue: unknown[] = [err];
  let truncated = false;

  while (queue.length > 0) {
    const node = queue.shift();
    if (node === undefined || node === null) continue;
    if (typeof node === 'object') {
      if (seen.has(node)) continue;
      seen.add(node);
    }
    if (nodes.length >= LISTENER_POLL_ERROR_GRAPH_LIMIT) {
      truncated = true;
      break;
    }
    nodes.push(node);

    if (typeof node !== 'object') continue;
    const record = node as { cause?: unknown; errors?: unknown };
    if (record.cause !== undefined) queue.push(record.cause);
    if (Array.isArray(record.errors)) {
      // Avoid spreading a very large AggregateError.errors array into call
      // arguments; only enqueue a bounded prefix and mark the graph incomplete.
      for (const error of record.errors) {
        if (queue.length >= LISTENER_POLL_ERROR_GRAPH_LIMIT) {
          truncated = true;
          break;
        }
        queue.push(error);
      }
    }
  }

  return { nodes, truncated };
}

function isListenerPollTimeoutError(node: unknown): boolean {
  if (node instanceof LarkCallTimeoutError) return true;
  if (typeof node === 'string') return LISTENER_POLL_TIMEOUT_RE.test(node);
  if (!node || typeof node !== 'object') return false;
  const record = node as { name?: unknown; code?: unknown; message?: unknown };
  if (record.name === 'TimeoutError' || record.name === 'LarkCallTimeoutError') return true;
  if (typeof record.code === 'string'
    && LISTENER_POLL_TIMEOUT_CODES.has(record.code.trim().toUpperCase())) {
    return true;
  }
  return typeof record.message === 'string' && LISTENER_POLL_TIMEOUT_RE.test(record.message);
}

function listenerPollMessageHasHttp4xx(message: unknown): boolean {
  return typeof message === 'string' && LISTENER_POLL_HTTP_4XX_MESSAGE_RE.test(message);
}

/**
 * 仅对底层瞬时传输断链（如 idle keep-alive 连接被对端 reset：`ECONNRESET` / `EPIPE` /
 * `socket hang up`）放行一次轻量重试。
 * 显式排除：
 * - 调用方 abort / 请求超时（`AbortError`、Axios `ECONNABORTED`/timeout、`LarkCallTimeoutError`）——不叠加整拍请求超时；
 * - 任意 HTTP 4xx（含 400/401/403/404/429）或飞书业务码（含频控/权限错误）——不放大限流或重试永久拒绝。
 * 拒绝信号在完整错误图（`cause` + `AggregateError.errors`）中优先于外层传输文案；
 * 图超过遍历上限时也按 fail-closed 处理。
 */
export function isTransientListenerPollTransportError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;

  const { nodes, truncated } = collectListenerPollErrorGraph(err);

  for (const node of nodes) {
    if (isAbortCancellationError(node)) return false;
    if (isListenerPollTimeoutError(node)) return false;

    const shape = extractLarkErrorShape(node);
    if (shape.larkCode !== undefined) return false;
    if (larkCodeFromMessage(shape.message) !== undefined) return false;
    if (shape.httpStatus !== undefined && shape.httpStatus >= 400 && shape.httpStatus < 500) {
      return false;
    }
    if (listenerPollMessageHasHttp4xx(shape.message)) return false;
    if (LISTENER_POLL_ABORT_TEXT_RE.test(shape.message)) return false;
  }

  let hasTransportSignal = false;
  for (const node of nodes) {
    if (typeof node === 'string') {
      if (TRANSIENT_LISTENER_POLL_TRANSPORT_RE.test(node)) {
        hasTransportSignal = true;
        break;
      }
      continue;
    }
    if (!node || typeof node !== 'object') continue;

    const record = node as { code?: unknown; message?: unknown };
    if (typeof record.code === 'string'
      && TRANSIENT_LISTENER_POLL_TRANSPORT_CODES.has(record.code.trim().toUpperCase())) {
      hasTransportSignal = true;
      break;
    }
    if (typeof record.message === 'string'
      && TRANSIENT_LISTENER_POLL_TRANSPORT_RE.test(record.message)) {
      hasTransportSignal = true;
      break;
    }
  }

  return hasTransportSignal && !truncated;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise(resolve => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function pollMessageListenersOnce(
  larkAppId: string,
  handlers: EventHandlers,
  now = Date.now(),
  signal?: AbortSignal,
  progress?: MessageListenerPollProgress,
): Promise<void> {
  // signal 被 abort 说明本轮已被看门狗放弃、锁已释放、下一轮可能已在跑——
  // 之后每个 await 恢复点都要先检查，绝不能再用这轮的陈旧结果去分发消息。
  const bot = getBot(larkAppId);
  const configuredChatIds = enabledMessageListenerChatIds(bot);
  let chatIds = configuredChatIds;
  // roster 拉取成功时本轮 chatIds 是权威全量，可顺手 prune 熔断表里消失的群；
  // roster 失败回退到仅配置群时不能 prune（全局监听群只是暂时没列出来）。
  let rosterFresh = !bot.config.globalMessageListener?.enabled;
  if (bot.config.globalMessageListener?.enabled) {
    try {
      chatIds = [...new Set([...(await listChats(larkAppId)).map(chat => chat.chatId), ...configuredChatIds])];
      rosterFresh = true;
    } catch (error) {
      // A transient roster failure must not suppress custom/legacy listener
      // backfill for the whole 30s pass. Realtime delivery stays unaffected.
      logger.warn(
        `[message-listener:${larkAppId}] list joined chats failed; polling configured listener chats only: `
        + `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (signal?.aborted || chatIds.length === 0) return;

  const cutoff = now - MESSAGE_LISTENER_BACKFILL_WINDOW_MS;
  await runWithAbortDeadline(
    () => ensureBotOpenId(larkAppId),
    MESSAGE_LISTENER_OPEN_ID_PROBE_TIMEOUT_MS,
    'ensure bot open_id',
    signal,
  ).catch(() => { /* 探测失败/超时：下面按身份未知处理 */ });
  if (signal?.aborted) return;
  // 自身 open_id 未知时不能轮询：历史消息里 bot 发送者优先按 open_bot_id（ou_）
  // 识别，而自排除只比对 [botOpenId, larkAppId]——botOpenId 缺失时 bot 自己发的
  // 消息会漏过 excludeSelf 自触发。本轮跳过，下一拍重新探测（实时事件路径不受影响）。
  if (!getBot(larkAppId).botOpenId) {
    logger.warn(`[message-listener:${larkAppId}] bot open_id unresolved; skipping this poll to keep self-exclusion intact`);
    return;
  }

  const orderedChatIds = orderChatIdsFromCursor(larkAppId, chatIds);
  if (rosterFresh) {
    listenerCircuits.prune(new Set(orderedChatIds.map(chatId => listenerCircuitKey(larkAppId, chatId))));
  }
  if (progress) progress.firstChatId = orderedChatIds[0];
  for (const chatId of orderedChatIds) {
    if (signal?.aborted) return;
    // 已熔断的群在慢探测节拍外直接跳过：不再对飞书发永久失败的请求。
    if (!listenerChatAllowed(larkAppId, chatId)) {
      if (progress) messageListenerPollCursor.set(larkAppId, { chatId, skip: true });
      continue;
    }
    if (progress) progress.currentChatId = chatId;
    let messages: any[];
    const pollChatOnce = () => runWithAbortDeadline(
      requestSignal => listChatMessagesUntil(larkAppId, chatId, {
        pageSize: MESSAGE_LISTENER_BACKFILL_PAGE_SIZE,
        timeoutMs: MESSAGE_LISTENER_CHAT_REQUEST_TIMEOUT_MS,
        signal: requestSignal,
        stopAfter: (message, seenCount) => {
          const createdAt = messageCreateTimeMs(message);
          return seenCount >= MESSAGE_LISTENER_BACKFILL_SCAN_LIMIT ||
            (Number.isFinite(createdAt) && (createdAt as number) < cutoff);
        },
      }),
      MESSAGE_LISTENER_CHAT_REQUEST_TIMEOUT_MS,
      `poll chat ${chatId.substring(0, 12)}`,
      signal,
    );
    try {
      try {
        messages = await pollChatOnce();
      } catch (firstErr) {
        if (signal?.aborted || !isTransientListenerPollTransportError(firstErr, signal)) {
          throw firstErr;
        }
        const ok = await sleepAbortable(messageListenerPollTransientRetryDelayMs, signal);
        if (!ok || signal?.aborted) return;
        messages = await pollChatOnce();
      }
      // 走到这里说明该群本拍可达（即使返回 0 条新消息）：若之前在慢探测熔断，
      // 判定 bot 已被重新拉回/权限恢复，自动回岗。
      listenerChatSucceeded(larkAppId, chatId);
    } catch (err) {
      if (signal?.aborted) return;
      logger.warn(`[message-listener:${larkAppId}] failed to poll chat=${chatId.substring(0, 12)}: ${err instanceof Error ? err.message : String(err)}`);
      await listenerChatFailed(larkAppId, chatId, err);
      continue;
    }

    // Build the app_id→open_id map once per chat (shared with the dashboard
    // preview leg) so bot senders (reported by app_id in history) match sender
    // filters keyed on open_id, and unprovable bots fail closed on exclusion.
    const candidateBotAppIds = collectListenerBotAppIds(messages, historyMessageSender);
    const appIdToOpenId = await buildListenerBotAppIdToOpenId(larkAppId, chatId, candidateBotAppIds);
    if (signal?.aborted) return;

    for (const message of messages) {
      const messageId = String(message?.message_id ?? '');
      if (!messageId) continue;
      const createdAt = messageCreateTimeMs(message);
      if (Number.isFinite(createdAt) && (createdAt as number) < cutoff) continue;

      // 静默判定内部可能等待 union-id / App mention 的只读补查；轮询看门狗
      // 超时 abort 后必须立即结束本轮，不能让已放弃的旧轮次继续处理后续消息
      // （否则会与下一轮重叠并放大飞书 API 请求）。abort 检查放在 await 之后、
      // 消费静默结论之前。
      const silenceSubstitute = await shouldSilenceSubstituteHistoryMessage(larkAppId, chatId, message);
      if (signal?.aborted) return;
      if (silenceSubstitute) continue;
      const data = larkReceiveEventFromHistoryMessage(message, chatId);
      const rawSender = historyMessageSender(message);
      const resolved = resolveListenerSenderIdentity(rawSender, appIdToOpenId);
      const match = await evaluateMessageListenerWithDocumentTitles({
        bot,
        chatId,
        message: data.message,
        senderOpenId: resolved.senderOpenId,
        senderTypeRaw: rawSender.senderTypeRaw,
        senderIdentityUnverified: resolved.identityUnverified,
        explicitlyMentionedThisBot: isBotMentioned(larkAppId, data.message, resolved.senderOpenId),
      });
      if (signal?.aborted) return;
      if (!match) continue;

      await dispatchPolledMessageListenerMatch({
        larkAppId,
        handlers,
        data,
        match,
        chatId,
        messageId,
        signal,
      }).catch(err => logger.error(`Error handling polled message listener event: ${err}`));
    }
  }
}

export async function __pollMessageListenersOnceForTest(
  larkAppId: string,
  handlers: EventHandlers,
  now = Date.now(),
  signal?: AbortSignal,
): Promise<void> {
  await pollMessageListenersOnce(larkAppId, handlers, now, signal);
}

/**
 * 带整轮看门狗的一次轮询：超时即 abort 本轮并 reject，让调用方的 finally 释放锁；
 * 同时记下轮询游标，下一轮从未完成的群接着轮。正常跑完一整轮则清掉游标。
 */
async function runMessageListenerPoll(larkAppId: string, handlers: EventHandlers, label: string): Promise<void> {
  const progress: MessageListenerPollProgress = {};
  try {
    await runWithAbortDeadline(
      signal => pollMessageListenersOnce(larkAppId, handlers, Date.now(), signal, progress),
      MESSAGE_LISTENER_POLL_RUN_TIMEOUT_MS,
      `${label} message-listener poll`,
    );
    if (progress.firstChatId !== undefined) messageListenerPollCursor.delete(larkAppId);
  } catch (err) {
    if (progress.currentChatId !== undefined) {
      messageListenerPollCursor.set(larkAppId, {
        chatId: progress.currentChatId,
        skip: progress.currentChatId === progress.firstChatId,
      });
    }
    throw err;
  }
}

export function __resetMessageListenerPollCursorForTest(): void {
  messageListenerPollCursor.clear();
}

function usesForwardFollowupDelay(mentionMode: GroupMentionMode): boolean {
  return mentionMode === 'never' || mentionMode === 'ambient';
}

/** Default grace window (ms) for coalescing a forwarded non-text seed with its
 *  immediate follow-up comment in regular-group chat-scope or p2p chats.
 *  Capped by `config.daemon.forwardFollowupWaitMs` and disabled when that is 0. */
export const CHAT_SCOPE_FORWARD_FOLLOWUP_DEFAULT_WAIT_MS = 700;

/** Non-plain-text message types commonly sent as the first message of a Lark
 *  "forward + comment" pair in regular groups and DMs. Plain `text` stays
 *  zero-latency so everyday chat typing responsiveness is unaffected. */
export const CHAT_SCOPE_FORWARD_SEED_TYPES: ReadonlySet<string> = new Set([
  'share_chat',
  'share_user',
  'merge_forward',
  'file',
  'image',
  'media',
  'audio',
  'interactive',
  'post',
]);

export function resolveChatForwardFollowupWaitMs(
  configuredWaitMs = config.daemon.forwardFollowupWaitMs,
): number {
  if (!Number.isFinite(configuredWaitMs) || configuredWaitMs <= 0) return 0;
  return Math.min(CHAT_SCOPE_FORWARD_FOLLOWUP_DEFAULT_WAIT_MS, configuredWaitMs);
}

/**
 * Per-app barriers that resolve once `restoreActiveSessions()` completes.
 *
 * Persisted forward-followup seeds are loaded into the in-memory buffer at
 * dispatcher startup (so root-linked clarifications can still pair with them
 * while the WS is already receiving events), but any flush — timer expiry or
 * immediate dispatch — waits for this barrier. Without it, `isSessionOwner`
 * would always return false before sessions are rehydrated, routing thread
 * replies through `handleNewTopic` and potentially duplicating sessions.
 */
const sessionsReadyBarriers = new Map<string, { promise: Promise<void>; resolve: () => void }>();
const sessionsReadyApps = new Set<string>();

/** Mark a bot's active sessions as restored so pending forward-followup seeds can flush. */
export function markForwardFollowupsSessionsReady(larkAppId: string): void {
  sessionsReadyApps.add(larkAppId);
  const barrier = sessionsReadyBarriers.get(larkAppId);
  if (barrier) barrier.resolve();
}

export interface RootlessTopicRoute {
  scope: 'thread' | 'chat';
  anchor: string;
  /** Original topic root recovered from daemon-owned session/ask evidence. */
  messageRootId: string;
  runtimeRoutingAnchor?: string;
}

export interface EventHandlers {
  /** Program-only reserved protocol ingress, before ordinary routing and loop budgets. */
  internalTaskIngressChatId?: string;
  handleInternalTaskMessage?: InternalTaskIngressHandler;
  /** Host provider-ID mapping only; never infer peer trust from artifact text. */
  isInternalTaskArtifactPeer?: (input: Omit<InternalTaskProviderInput, 'text'>) => boolean;
  /** Read-only check for whether any active host input-capture binding could
   * accept this event, so late-recall pre-ACK checks only run for real capture
   * candidates and never add network I/O to ordinary traffic. */
  hasPendingHumanInputCapture?: (data: any) => boolean;
  /** Exact host-installed capture. Must synchronously persist before returning
   * true; thrown persistence errors must not fall through to ordinary routing. */
  captureHumanInput?: (data: any) => boolean;
  /** 会话库里本 bot 已知的私聊容器，单机断线补收用来覆盖私聊。 */
  listKnownP2pChats?: () => string[];
  /** 由 native user-token poller 拥有的会话，禁止 Bot 身份补收。 */
  excludedIngressGapChatIds?: () => ReadonlySet<string>;
  /** Whether native personal-substitute polling took this message on, as opposed
   * to having read it and left it alone. */
  isAnsweredByNativeIntake?: (chatId: string, messageId: string) => boolean;
  handleCardAction: (data: any, larkAppId: string) => Promise<any>;
  /** 飞书机器人自定义菜单点击（application.bot.menu_v6，仅单聊菜单可用）。 */
  handleBotMenu?: (event: BotMenuClickEvent, larkAppId: string) => Promise<void>;
  /** 飞书消息表情回复事件（im.message.reaction.created_v1，需显式开启 reactionEventTrigger）。 */
  handleReactionCreated?: (event: ReactionCreatedEvent, larkAppId: string) => Promise<void>;
  handleNewTopic: (data: any, ctx: RoutingContext) => Promise<void>;
  handleThreadReply: (data: any, ctx: RoutingContext) => Promise<void>;
  /** Validate a syntactically valid topic header before routing mutates scope.
   * The daemon supplies the same semantic resolver used by handleNewTopic. */
  validateTopicHeader?: (header: import('../../core/topic-header.js').TopicHeader, larkAppId: string) => boolean | Promise<boolean>;
  /** A bot sender @-mentioned this bot in a group. When the message matches a
   *  scheduled task's message trigger (`schedule update --on-message-from`),
   *  the daemon fires that task — running as the task creator, never as the
   *  sending bot — and returns true; the dispatcher then opens no ordinary turn
   *  for it. false leaves the message on the ordinary bot-message path. See
   *  core/schedule-message-trigger.ts. */
  handleScheduleMessageTrigger?: (input: {
    larkAppId: string;
    chatId: string;
    chatType: 'group' | 'p2p';
    messageId: string;
    sender: { openId?: string; unionId?: string; appId?: string };
    /** Plain text of the message (mention placeholders removed); used for the
     *  trigger's content filter and handed to the run as untrusted data. */
    content?: string;
    attachments?: Array<{ type: 'image' | 'file' | 'video'; key: string; name: string }>;
  }) => Promise<boolean>;
  /** Read-only precheck for ingress-gap candidate selection. It must use the same
   * task/chat/sender/content matcher as the handler, but perform no claims, writes,
   * replies or task runs. Absence means no scheduled-message capability. */
  hasScheduleMessageTrigger?: (input: {
    larkAppId: string;
    chatId: string;
    chatType: 'group' | 'p2p';
    messageId: string;
    sender: { openId?: string; unionId?: string; appId?: string };
    content?: string;
  }) => boolean;
  handleSecretaryInput?: (data: any, ctx: RoutingContext) => Promise<boolean>;
  /** Optional live principal-lane adapter. It runs after dispatcher trust and
   * message-shape gates but before the legacy chat-anchor serializer. Returning
   * false preserves the legacy path byte-for-byte. */
  handlePrincipalLaneMessage?: (
    data: any,
    ctx: RoutingContext,
    ownsSession: boolean,
  ) => Promise<boolean>;
  /** Primary-only: resolve the exact canonical Session after the ordinary
   * handler crossed its local admission boundary. Absent in legacy/shadow. */
  resolveDurableSession?: (ctx: RoutingContext) => Session | undefined;
  /** Synchronous membership observation, independent of join hooks and
   * silent-join policy. Native intake uses it to prevent WS/poll dual ownership. */
  observeBotMembership?: (chatId: string, larkAppId: string, member: boolean) => void;
  /** 主动开工 — 场景①: fired when this bot is added to a chat
   *  (`im.chat.member.bot.added_v1`). The daemon decides whether to auto-start
   *  based on the bot's `autoStartOnGroupJoin` toggle + allowedUser membership.
   *  Best-effort fire-and-forget. `operatorOpenId` is who added the bot. */
  handleBotAdded?: (chatId: string, operatorOpenId: string | undefined, larkAppId: string) => Promise<void>;
  /** The chat was disbanded (`im.chat.disbanded_v1`) or this bot was removed
   *  from it (`im.chat.member.bot.deleted_v1`). Runs after the event ACK, once
   *  per event id. Each bot's daemon receives its own copy. */
  handleChatGone?: (chatId: string, larkAppId: string, reason: 'disbanded' | 'bot_removed') => Promise<void>;
  /** 群成员退出（im.chat.member.user.deleted_v1）。个人助理模式用它判断 owner 是否退群。 */
  handleChatMemberUserDeleted?: (chatId: string, userOpenIds: string[], larkAppId: string) => Promise<void> | void;
  /** Check if this bot owns an active session anchored at the given id
   *  (rootMessageId for thread-scope, chatId for chat-scope). */
  isSessionOwner?: (anchor: string, larkAppId: string) => boolean;
  /** Inspect a managed subtopic (`imported` / `dispatch` / `workstream`) anchored
   *  at `rootId` in `chatId`. When `sourceAnswersWithoutMention` is false, the
   *  project group's coordinator picks up mentionless human replies in that
   *  subtopic; when true, other bots yield so only the live免@ worker replies. */
  resolveSubtopicMentionlessHandoff?: (
    rootId: string,
    chatId: string,
    larkAppId: string,
  ) => SubtopicMentionlessHandoff | null | Promise<SubtopicMentionlessHandoff | null>;
  /** Resolve a persisted topic reply alias back to its owning chat-scope session. */
  resolveReplyThreadAlias?: (rootId: string, chatId: string, larkAppId: string) => { chatId: string; sessionId: string; anchor?: string } | null;
  /** Recover an existing same-app/same-chat topic only when Lark omitted root_id.
   *  The daemon must require either an exact native thread-id session match or an
   *  exact pending-ask card quote; unknown native topic seeds return null. */
  resolveRootlessTopicReply?: (
    topic: { threadId: string; parentMessageId?: string },
    chatId: string,
    larkAppId: string,
  ) => RootlessTopicRoute | null;
  /** Resolve whether a reply inside a topic of `chatId` replies to a
   *  cross-chat message sent by an active session of `larkAppId` in another
   *  chat. Only a reply inside a topic ({@link larkTopicReply}) can follow: a
   *  quote reply on the main timeline is a top-level message of `chatId`. */
  resolveCrossChatFollowedThread?: (
    topicReply: LarkTopicReply,
    chatId: string,
    larkAppId: string,
  ) => import('../../services/cross-chat-thread-binding.js').CrossChatFollowedThreadMatch | null;
  /** True when this chat's chat-scope session already answered `rootId` as a FLAT
   *  top-level turn. Identifies the "user @'d at top level, then opened a 话题 on
   *  that same message" case, where the regular-group fold must keep the turn in
   *  the group session (as it already does) but must NOT anchor the visible reply
   *  into the after-the-fact topic. Genuine "@ inside an existing topic" turns
   *  never match. Best-effort: absent handler ⇒ legacy behavior. */
  chatSessionAnsweredRootAtTopLevel?: (rootId: string, chatId: string, larkAppId: string) => boolean;
  /** Fired when the dispatcher detects that a chat with a live chat-scope
   *  session has been converted to topic mode (chat_mode 'group' → 'topic'
   *  via Lark group settings). Daemon should evict the stale chat-scope
   *  session from its activeSessions map so future routing doesn't hit it
   *  and so scheduler/dashboard sends stop going through sendMessage(chatId)
   *  — which in a 话题群 wraps each top-level message in a fresh topic.
   *  Best-effort fire-and-forget; the dispatcher proceeds either way. */
  onChatModeConverted?: (chatId: string, larkAppId: string) => void;
  /** 文档评论入口（/watch-comment / /subscribe-lark-doc）：一条命中文档绑定的评论被喂进
   *  会话。daemon 负责定位会话、投递给 worker、记录该轮回评论的落点。 */
  handleDocComment?: (ctx: DocCommentContext) => Promise<boolean>;
  /** VC bot meeting push events (`vc.bot.meeting_*_v1`). ACK-safe; daemon owns meeting session state. */
  handleVcMeetingPush?: (ctx: VcMeetingPushContext) => Promise<void>;
  /** Best-effort hook before a human inbound turn reaches the CLI session. Used
   *  by VC meeting listener groups to catch up pending meeting context before a
   *  user asks the selected agent a follow-up question. */
  beforeSessionTurn?: (
    data: any,
    ctx: RoutingContext,
    meta: { senderOpenId?: string; explicitlyMentionedThisBot: boolean },
  ) => Promise<void | { anchorOverride?: string; block?: boolean }>;
  /** Optional per-actor external credential gate. Missing is the historical
   * dispatch path. park ends this delivery without admission; retry asks a
   * durable primary to retry and leaves non-primary input unexecuted. */
  authorizeExternalActor?: (
    data: any,
    ctx: RoutingContext,
  ) => Promise<'pass' | 'park' | 'retry'>;
  /** Replay a host-authorized held event through the ordinary routing chain. */
  resumeExternalAuthorizedMessage?: (
    data: any,
    input: { larkAppId: string; messageId: string },
  ) => Promise<void>;
  /** Replay an approved bot-round held message (primary enqueues into Durable Inbox; standalone awaits delivery and returns explicit admission outcome). */
  resumeBotRoundMessage?: (
    data: any,
    input: { larkAppId: string; messageId: string },
  ) => Promise<BotRoundReplayOutcome>;
  /** Live check whether a previously admitted bot-round turn is active, confirmed terminated, or unknown/preprocessing. */
  isBotRoundTurnActive?: (appId: string, triggerMessageId: string) => boolean | BotRoundTurnLiveness;
  /** Triggered when an admitted bot-round turn releases without admission/reply while burst triggers are deferred. */
  onBotRoundBucketReleased?: (input: {
    appId: string;
    chatId: string;
    topicKey: string;
    peerKey: string;
  }) => void | Promise<void>;
  /** 授权成功后重放之前被拦截的消息，让用户无需再 @ 一遍。
   *  由 startLarkEventDispatcher 内部注入，daemon 的 cardDeps.replayGrantedMessage 调用。 */
  replayMessageEvent?: (data: any) => void;
}

/** 一条已通过订阅 + 触发范围 + 自触发过滤的文档评论，交给 daemon 投递。 */
export interface DocCommentContext {
  larkAppId: string;
  /** 命中的文档订阅（含 sessionAnchor / scope / chatId）。 */
  sub: DocSubscription;
  /** 触发评论的 comment_id。 */
  commentId: string;
  /** 触发的具体回复 id（作 turnId，回评论落点也按它走）；缺省退回 commentId。 */
  replyId?: string;
  /** 评论纯文本（喂给模型的用户消息）。 */
  text: string;
  /** 局部评论选中的文档原文。 */
  selectedText?: string;
  /** 触发回复之前，该评论串已有的讨论。 */
  priorReplies?: Array<{ authorOpenId?: string; text: string }>;
  /** 是否为整篇文档的全文评论。 */
  isWhole?: boolean;
  /** 评论发表者 open_id。 */
  authorOpenId?: string;
  /** This exact reply explicitly mentions this application's bot. */
  mentionsSelf?: boolean;
}

/**
 * Best-effort plain-text extraction from a Lark message for routing-level
 * decisions (currently: `/t` / `/topic` detection). Handles the two common
 * shapes — `text` (`{"text": "..."}`) and `post` (zh_cn/en_us nested
 * paragraphs of `text` / `at` nodes). Other types (image, file, sticker,
 * interactive, …) return null so the caller falls through to the default
 * routing path.
 *
 * Kept deliberately tiny rather than reusing parseEventMessage: the dispatcher
 * runs on every inbound event and we only need a quick text peek before the
 * permission gates / scope override; full parseEventMessage still runs once
 * inside the chosen handler.
 */
export function externalAuthorizationCommandExempt(text: string): boolean {
  const invocation = parseSlashCommandInvocation(text);
  if (!invocation) return false;
  const spec = commandSpec(invocation.cmd);
  if (spec?.special) return true;
  // CLI-specific, delegated, plugin, unknown, and session-dependent commands
  // may enter a CLI under a different live phase. They are not blanket-exempt.
  if (!spec || spec.cliId || spec.claimWithoutSessionOnly) return false;
  return DAEMON_COMMANDS.has(invocation.cmd);
}

// Only classify captions we can read in full. Other rich nodes may contain the request.
export function substitutePostCaption(raw: string): string | undefined {
  try {
    const body = resolvePostBody(JSON.parse(raw));
    if (typeof body.title !== 'string' || !body.content.every(row => Array.isArray(row) && row.every(node =>
      node?.tag === 'at' || node?.tag === 'img' || (node?.tag === 'text' && typeof node.text === 'string'),
    ))) return undefined;
    if (!body.content.some(row => row.some((node: { tag: string }) => node.tag === 'img'))) return undefined;
    const caption = extractPostListenerText(body);
    if (/[\p{L}\p{N}]/u.test(caption) && !caption.startsWith('/')) return caption;
  } catch { /* Unreadable post: keep normal routing. */ }
  return undefined;
}

export function extractPostSignatureText(message: any): string | null {
  if (!message?.content) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(message.content);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object' || typeof (obj as { text?: unknown }).text === 'string') return null;
  const inner = (obj as { zh_cn?: unknown; en_us?: unknown }).zh_cn
    ?? (obj as { en_us?: unknown }).en_us
    ?? obj;
  const content = (inner as { content?: unknown })?.content;
  if (!Array.isArray(content)) return null;
  const paragraphs: string[] = [];
  for (const paragraph of content) {
    if (!Array.isArray(paragraph)) continue;
    const text = paragraph.map(node => {
      if (node?.tag === 'text' || node?.tag === 'md') {
        return typeof node.text === 'string' ? node.text : '';
      }
      if (node?.tag === 'at' && typeof node.user_name === 'string') return `@${node.user_name}`;
      return '';
    }).join('');
    if (text) paragraphs.push(text);
  }
  return paragraphs.join('\n');
}

export { extractMessageTextForRouting } from './message-parser.js';

/**
 * 内置免 @ 控制命令的**车道确认**：dispatcher 的轻量路由窥视已把消息认成候选后，
 * 用 daemon 命令车道的**同一套渲染**（{@link daemonCommandLanePreview}）重算一遍，
 * 剥前导 @ 后再走同一个 `parseSlashCommandInvocation` +
 * {@link isBuiltinMentionlessInvocation}；只有两侧解析出**同一条**内置命令才放行。
 *
 * 不能只比对路由文本：那个窥视对 post 只拼 text 节点、丢标题、丢附件节点，与 daemon
 * 的 `parseEventMessage` 渲染（标题拼成首行、段落以 `\n` 连、`at`→`@name` 不带空格、
 * `a`→`text(href)`、`code_block`→多行围栏、`img`→`[图片 N]`）在多种形态上不一致。
 * 实测会被这里拦下的形态：带标题富文本（车道 `标题\n/dash`）、text 与 at 节点紧贴
 *（车道 `/dash@张三`）、at 名含空格且无 mentions[]（车道 `@张 三 /dash`）、多段图片、
 * 单段超链接/代码块。解析失败按不一致处理（fail-closed，不放行免 @）。
 */
function builtinMentionlessConfirmedByDaemonLane(data: any, routingCmd: string | undefined): boolean {
  if (!routingCmd) return false;
  try {
    const { text, mentions } = daemonCommandLanePreview(data);
    const lane = stripLeadingMentions(text.trim(), mentions).trim();
    const laneCmd = parseSlashCommandInvocation(lane)?.cmd;
    return laneCmd === routingCmd && isBuiltinMentionlessInvocation(laneCmd, lane);
  } catch {
    return false;
  }
}

/**
 * 路由侧判「这是不是指令头」时的 @ 剥离，必须与 daemon 侧**逐字同源**。
 *
 * daemon 走两道：先按位置剥前导 @（谁的都剥），再按身份剥本 bot 的 @（任意位置）。
 * 路由这边曾经只做第一道，于是 `重构登录 /t /model @机器人` 在这里解析成「合法头部
 *（模型名 = @机器人）」、在 daemon 那边解析成「/model 缺参数」——路由已经把 scope 翻成
 * 新话题，daemon 才回一句用法错误，错误提示落进一个凭空开出来的话题里。
 *
 * `getBotOpenId` 不抛（未注册的 app id 返回 undefined），而 `stripBotMentions` 认不出
 * 本 bot 时原样返回，所以 botOpenId 尚未解析出来的窗口期最坏退化成改动前的行为。
 */
function stripHeaderMentions(rawText: string, message: any, larkAppId: string): string {
  const mentions = message?.mentions ?? [];
  return stripBotMentions(
    stripLeadingMentions(rawText.trim(), mentions),
    mentions,
    { botOpenId: getBotOpenId(larkAppId), larkAppId },
  );
}

/**
 * If the inbound message starts with `/t` / `/topic` AND the routing
 * currently lands on chat-scope, override to thread-scope anchored at
 * the inbound message_id. This makes "force topic mode" work even when
 * the bot already owns a chat-scope session in the chat — the dispatcher
 * routes to handleNewTopic at a fresh anchor instead of falling into
 * handleThreadReply on the chat-scope owner.
 *
 * Already-thread messages (real Lark 话题, p2p, 话题群) are left alone:
 * the prefix is still stripped downstream by handleNewTopic.
 */
export async function maybeApplyForceTopicOverride(
  routing: { scope: 'thread' | 'chat'; anchor: string; forceTopicApplied?: boolean },
  message: any,
  messageId: string,
  larkAppId: string,
  validateTopicHeader?: (header: import('../../core/topic-header.js').TopicHeader, larkAppId: string) => boolean | Promise<boolean>,
): Promise<boolean> {
  if (routing.scope !== 'chat') return false;
  const rawText = extractMessageTextForRouting(message);
  if (!rawText) return false;
  const stripped = stripHeaderMentions(rawText, message, larkAppId);
  // 指令头（`[标题] /t …`）与生命周期别名 `/th` `/tw` 走同一条判定。语法与
  // 完整规格都校验成功后才能翻 scope；否则错误必须留在原 chat 中，不能先产生
  // 新话题副作用。规格校验（resolveTopicSpec）要查本地 git，所以这里是 async。
  const header = parseTopicHeader(stripped);
  if (!isTopicHeader(header) || (validateTopicHeader && !await validateTopicHeader(header, larkAppId))) return false;
  routing.scope = 'thread';
  routing.anchor = messageId;
  // 把「这条路由是 `/t` 翻出来的」记在 ctx 上，让下游 handler 能对**它自己没做过的
  // 决定**上闸。翻 scope 就是 `/t` 的核心语义（把消息从共享 chat 拎进隔离的新话题、
  // 并在那里 auto-create 出一个新会话），所以它必须能被授权闸盖住；而 handler 里看
  // 「这个 anchor 上有没有会话」是看不出这件事的——翻转把 anchor 设成了 messageId，
  // 那个 anchor 上**永远**没有会话。
  routing.forceTopicApplied = true;
  return true;
}

async function maybeApplySharedTopicSeed(input: {
  larkAppId: string;
  chatId: string;
  chatType: 'group' | 'p2p';
  message: any;
  senderOpenId: string | undefined;
  messageId: string;
  routing: { scope: 'thread' | 'chat'; anchor: string };
  forceTopicApplied?: boolean;
  /**
   * 人路径专用：这条消息是否由本 bot 以群负责人身份免 @ 接下（见 addressedAsChatManager）。
   * 只在 bot 开了 `chatManagerSharedTopic` 时才会被调用；bot 发来的消息不传，群负责人寻址
   * 本来就只对人生效。
   */
  chatManagerAddressed?: () => Promise<boolean>;
  mentionsOtherInChat?: () => Promise<boolean>;
  /** A thin event was already resolved to an existing topic; never reseed it at messageId. */
  existingTopicRecovered?: boolean;
}): Promise<string | undefined> {
  const {
    larkAppId, chatId, chatType, message, senderOpenId, messageId, routing,
    forceTopicApplied, chatManagerAddressed, mentionsOtherInChat, existingTopicRecovered,
  } = input;
  if (forceTopicApplied || existingTopicRecovered) return undefined;
  // This helper only seeds a shared reply topic. A message with both fields is
  // already a reply inside a native thread; folding it would divert an owned
  // thread session back into the group lobby and split one topic's context.
  if (larkThreadReply(message)) return undefined;
  if (chatType !== 'group') return undefined;
  if (resolveRegularGroupMode(larkAppId, chatId) !== 'shared') return undefined;
  // Seeding a shared topic normally needs an @mention. But the 'never' and
  // 'ambient' mention policies answer non-@ messages too — and in shared mode it
  // must still OPEN a topic (reply in a thread reusing the chat session), not
  // fall back to a flat top-level reply. So allow non-@ seeding under 'never'
  // (unconditional) or 'ambient' — but for 'ambient' NOT when the message
  // @mentions another specific in-chat member (person/bot) without @ing us: that is a
  // redirect to someone else, so we back off (mentionsOtherInChat / mentionsAnotherMember).
  // Bot-originated seeds can precede an authorized human turn. A cold signed
  // default intentionally falls back to the stricter global mention mode.
  const seedMentionMode = resolveGroupMentionMode(larkAppId, chatId);
  const mentioned = isBotMentioned(larkAppId, message, senderOpenId);
  const ambientBlockedByMention = seedMentionMode === 'ambient' && !mentioned
    ? (mentionsOtherInChat ? await mentionsOtherInChat() : mentionsAnotherMember(larkAppId, message))
    : false;
  const policyAnswersUnmentioned = seedMentionMode === 'never'
    || (seedMentionMode === 'ambient' && !ambientBlockedByMention);
  // 群负责人免 @ 接的顶层消息：默认（开关关）照旧平铺回复、不开话题；bot 显式开了
  // `chatManagerSharedTopic` 时，和 @ 本 bot 的顶层消息一样开话题。开关关着时不做任何查询。
  // `!!chatManagerAddressed` 同时是 bot 路径护栏：bot 发送方的 seed 调用点不传该回调，
  // 且未 @ 的 bot 消息在分发器上游已被硬 return，能到达这里的 bot 消息 mentioned 恒为 true、
  // managerSeedCandidate 恒为 false——回调缺失时不得继续走到下面的 chatManagerAddressed!()。
  const managerSeedCandidate = !mentioned && !policyAnswersUnmentioned
    && !!chatManagerAddressed && getBot(larkAppId).config.chatManagerSharedTopic === true;
  if (!mentioned && !policyAnswersUnmentioned && !managerSeedCandidate) return undefined;
  // 负责人判定前置到 chat_mode 刷新之前：isChatManager 内的 readManagerChat 自身已校验
  // 「普通群、非话题模式」（话题群抛错→fail-closed false），所以话题群未 @ 顶层帖在此退出，
  // 不再多付一次 getChatMode 强刷；判定为真时它同时证明了当前就是普通群。
  // 下方 freshMode 检查仍保留，作为群属性在两次远端读取之间被转换的二次防线。
  if (managerSeedCandidate && !await chatManagerAddressed!()) return undefined;
  const freshMode = routing.scope === 'thread'
    ? await getChatMode(larkAppId, chatId, { forceRefresh: true })
    : (getCachedChatMode(larkAppId, chatId) ?? 'group');
  if (freshMode !== 'group') return undefined;
  routing.scope = 'chat';
  routing.anchor = chatId;
  logger.info(`[reply-mode] shared turn msg=${messageId.substring(0, 12)} routes through chat=${chatId.substring(0, 12)}`
    + (managerSeedCandidate ? ' via=chat-manager' : ''));
  return messageId;
}

async function maybeFoldMentionedRegularGroupThreadToChat(input: {
  larkAppId: string;
  chatId: string;
  chatType: 'group' | 'p2p';
  message: any;
  routing: { scope: 'thread' | 'chat'; anchor: string; foldedRootId?: string };
  forceTopicApplied?: boolean;
  mentionedThisBot: boolean;
  ownsThreadSession?: boolean;
  /** See EventHandlers.chatSessionAnsweredRootAtTopLevel. */
  answeredRootAtTopLevel?: (rootId: string) => boolean;
}): Promise<string | undefined> {
  const { larkAppId, chatId, chatType, message, routing, forceTopicApplied, mentionedThisBot, ownsThreadSession, answeredRootAtTopLevel } = input;
  if (forceTopicApplied || ownsThreadSession) return undefined;
  if (!mentionedThisBot) return undefined;
  if (chatType !== 'group') return undefined;
  const threadReply = larkThreadReply(message);
  if (!threadReply) return undefined;
  const { rootMessageId: rootId, threadId } = threadReply;
  // A genuine native Lark topic is an explicit user-created context boundary,
  // even when this bot first enters on a later reply rather than on the seed.
  // In `chat-topic` mode that boundary is honored — don't fold it into the group
  // lobby. chat / shared are documented to fold native topics into the group
  // session, so they must fall through to the regular-group fold below.
  // Synthetic/shared reply aliases do not use an omt_* thread id and always
  // continue through the fold below regardless of mode.
  if (threadId.startsWith('omt_') && resolveRegularGroupMode(larkAppId, chatId) === 'chat-topic') return undefined;
  const rawText = extractMessageTextForRouting(message);
  if (rawText) {
    if (isTopicHeader(parseTopicHeader(stripHeaderMentions(rawText, message, larkAppId)))) return undefined;
  }

  // In a regular group, `chat` and `shared` both mean "use the group's one
  // chat-scope session/context". Lark still reports replies inside an existing
  // topic as root_id+thread_id, so decideRouting's generic real-thread rule
  // would otherwise fork a brand-new thread-scope session every time another
  // human/bot @mentions us inside that topic. Keep the visible reply in the
  // same topic (replyRootId=rootId), but route the turn through the group
  // chat-scope session. `new-topic` and `chat-topic` are the modes that
  // intentionally keep per-topic independent sessions — they must NOT fold:
  // new-topic forks every top-level @ too, while chat-topic keeps top level
  // flat but lets each native Lark topic run its own session.
  const mode = resolveRegularGroupMode(larkAppId, chatId);
  if (mode === 'new-topic' || mode === 'chat-topic') return undefined;
  const freshMode = await getChatMode(larkAppId, chatId, { forceRefresh: true });
  if (freshMode !== 'group') return undefined;
  routing.scope = 'chat';
  routing.anchor = chatId;
  // 用户先在顶层 @ 了 bot（bot 已按 mode='plain' 平铺答过这条消息），之后才在
  // **同一条消息上手动开启话题**：飞书把话题内的后续消息投递成
  // root_id=<那条原顶层消息> + thread_id=<新建 omt_>。会话折叠回群是对的（上面
  // 已完成），但此时不能再把可见回复钉进这个事后创建的话题 —— 否则用户在顶层
  // @ 得到的回复会跑进一个他并未在其中 @ 过 bot 的话题里。
  //
  // 判据要求 `inThread === false`（答那轮的 inbound 不带 thread_id），所以
  // 「@ 在既有话题里」不会命中：原生话题的开场消息虽然同样记 mode='plain'，但它
  // 带 thread_id ⇒ inThread=true。既有的话题锚定契约（chat/shared fold 用例）
  // 因此保持不变。
  //
  // 只抑制**显示锚点**，不抑制**路由归属**：仍把 rootId 作为 foldedRootId 交出去
  // 登记 alias，否则该话题内后续的非 @ 消息会查不到本会话而另起 thread 会话。
  if (answeredRootAtTopLevel?.(rootId)) {
    logger.info(
      `[reply-mode] thread root=${rootId.substring(0, 12)} was answered flat at top level; ` +
      `folding into chat=${chatId.substring(0, 12)} WITHOUT anchoring the reply into the after-the-fact topic`,
    );
    routing.foldedRootId = rootId;
    return undefined;
  }
  logger.info(`[reply-mode] mentioned thread root=${rootId.substring(0, 12)} folds into chat=${chatId.substring(0, 12)}`);
  return rootId;
}

/** Compute the scope + anchor for an inbound message:
 *   - root_id + thread_id     → thread-scope, anchor = root_id (real Lark 话题)
 *   - 话题群 + no real thread → thread-scope, anchor = message_id (thread seed)
 *   - 普通群 chat-topic + thread_id only → thread-scope, anchor = message_id
 *                               (a native user-created topic seed; other regular
 *                               -group modes fold it per regularGroupRouting)
 *   - p2p (chat, default)     → chat-scope, anchor = chat_id (整段 DM 共用一个
 *                               连续会话)
 *   - p2p thread + no real thread → thread-scope, anchor = message_id (explicit
 *                               opt-out: each DM top-level message starts a fresh
 *                               topic; a reply inside an existing thread carries
 *                               root_id+thread_id and threads into its session)
 *   - 普通群 + no real thread  → resolved regular-group mode:
 *                               new-topic uses thread-scope anchored at
 *                               message_id; chat / shared / chat-topic stay
 *                               chat-scope anchored at chat_id (shared folds into
 *                               a topic post-routing, see maybeApplySharedTopicSeed).
 *
 *  Why we gate on thread_id (not root_id alone): Lark 客户端的引用气泡 / 快速
 *  回复 UI 有时会给"用户视角的顶层消息"塞 root_id 但**不会**塞 thread_id。
 *  飞书官方文档：root_id/parent_id "仅在回复消息场景会有返回值"；thread_id
 *  "不返回说明该消息非话题消息"。所以 thread_id 才是"是否真的处于话题里"的
 *  权威信号。只看 root_id 会把 quote-bubble 错认为话题回复，把用户从 chat-scope
 *  会话里拽走、又起一个孤立的 thread session。
 *  Exported for unit tests. */
type RoutingSource = 'real-thread' | 'p2p' | 'topic-chat' | 'regular-group-thread' | 'regular-group-chat';

type RoutingDecision = {
  scope: 'thread' | 'chat';
  anchor: string;
  source: RoutingSource;
  /** True when getChatMode fell back to unconfirmed 'group' (cold cache or non-transport failure). */
  chatModeFallback?: boolean;
  /** True when a transient transport failure reused a previously strict-confirmed mode. */
  chatModeStale?: boolean;
};

const legacyP2pForceTopicChecks = new BoundedMap<string, Promise<boolean>>(1000);

async function isExplicitP2pTopic(input: {
  larkAppId: string;
  chatId: string;
  rootId: string;
}): Promise<boolean> {
  const { larkAppId, chatId, rootId } = input;
  if (isP2pForceTopicRoot(larkAppId, rootId, chatId)) return true;

  // Backward compatibility for force-topic roots created before the provenance
  // store existed, including bare /t roots that intentionally have no Session.
  // Active ownership is not sufficient evidence: p2pMode=thread sessions
  // deliberately fold into chat after switching to chat mode. Verify the
  // immutable root message once with the SAME predicate as the live force-topic
  // override, then persist only roots that really seeded a topic. On lookup
  // failure, preserve the historical flat routing.
  const key = `${larkAppId}:${chatId}:${rootId}`;
  const cached = legacyP2pForceTopicChecks.get(key);
  if (cached) return cached;
  const check = (async () => {
    try {
      const detail = await getMessageDetail(larkAppId, rootId, { userCardContent: false });
      const root = detail?.items?.[0];
      if (!root || (root.chat_id && root.chat_id !== chatId)) return false;
      const rawText = extractMessageTextForRouting({
        message_type: root.msg_type ?? root.message_type,
        content: root.body?.content ?? root.content,
        mentions: root.mentions,
      });
      if (!rawText) return false;
      // Same mention stripping and parser as maybeApplyForceTopicOverride:
      // bare /t, /topic, /th, /tw aliases and the `[title] /t …` header form.
      // The /repo worktree validator is not available here; a root that truly
      // materialized a topic already passed it when the seed was routed.
      const stripped = stripHeaderMentions(rawText, { mentions: root.mentions }, larkAppId);
      if (!isTopicHeader(parseTopicHeader(stripped))) return false;
      recordP2pForceTopicRoot(larkAppId, rootId, chatId);
      return true;
    } catch (err) {
      logger.debug(`[routing] failed to verify legacy p2p topic root=${rootId.substring(0, 12)}: ${err}`);
      legacyP2pForceTopicChecks.delete(key);
      return false;
    }
  })();
  legacyP2pForceTopicChecks.set(key, check);
  return check;
}

async function promoteExplicitP2pTopicIfNeeded(input: {
  larkAppId: string;
  chatId: string;
  chatType: 'group' | 'p2p';
  message: any;
  routing: { scope: 'thread' | 'chat'; anchor: string };
  routingSource: RoutingSource;
}): Promise<boolean> {
  const { larkAppId, chatId, chatType, message, routing, routingSource } = input;
  if (routingSource !== 'p2p'
      || routing.scope !== 'chat'
      || chatType !== 'p2p'
      || !message.root_id
      || !message.thread_id) {
    return false;
  }
  if (!await isExplicitP2pTopic({
    larkAppId, chatId, rootId: message.root_id,
  })) {
    return false;
  }
  routing.scope = 'thread';
  routing.anchor = message.root_id;
  logger.info(
    `[routing] p2p topic root=${message.root_id.substring(0, 12)} is /t-created or actively owned; ` +
    `continuing thread-scope instead of chat=${chatId.substring(0, 12)}`,
  );
  return true;
}

function regularGroupRouting(larkAppId: string, messageId: string, chatId: string): RoutingDecision {
  // Only `new-topic` forks a fresh thread-scope session for a TOP-LEVEL @.
  // `shared` stays chat-scope here (the topic fold happens post-routing, see
  // maybeApplySharedTopicSeed); `chat` is flat top-level; `chat-topic` (the
  // default) is also flat at top level (it only diverges for native topics,
  // where the fold is skipped — see maybeFoldMentionedRegularGroupThreadToChat). resolveRegularGroupMode
  // is the single decision point so the modes never both fire.
  if (resolveRegularGroupMode(larkAppId, chatId) === 'new-topic') {
    return { scope: 'thread', anchor: messageId, source: 'regular-group-thread' };
  }
  return { scope: 'chat', anchor: chatId, source: 'regular-group-chat' };
}

function findPrivateOncallReply(appId: string, message: {
  chat_id: string; root_id?: string; parent_id?: string;
}) {
  const intake = new OncallPrivateIntakeStore(config.session.dataDir);
  const store = new OncallGroupStore(config.session.dataDir);
  const ids = [message.root_id, message.parent_id].filter((id): id is string => !!id?.startsWith('om_'));
  return intake.findReply(appId, message.chat_id, ids, id => {
    const source = store.findSource(appId, id);
    return source?.chatId === message.chat_id ? source.rootId : undefined;
  });
}

/** Sensitive ingress must reach the private routing gate before any plugin captures it. */
function privateOncallIngressKind(appId: string, data: any): 'group' | 'bound' | 'pending' | undefined {
  const message = data?.message ?? data?.event?.message;
  const chatId = message?.chat_id;
  if (typeof chatId !== 'string' || !chatId) return;
  const owner = (data?.sender ?? data?.event?.sender)?.sender_id?.open_id;
  const store = new OncallPrivateIntakeStore(config.session.dataDir);
  if (message.chat_type !== 'p2p') {
    return data?.__oncallPrivateGroupIngress === true || oncallPrivateIntakeEnabled(getBot(appId).config.oncallGroup, chatId)
      || !!store.findDelivery(appId, owner, message.message_id) ? 'group' : undefined;
  }
  if (!message.root_id && !message.parent_id) return;
  if (findPrivateOncallReply(appId, message) !== undefined) return 'bound';
  return store.awaitingReceipt(appId, owner, message.create_time) ? 'pending' : undefined;
}

function hasPrivateOncallIngress(appId: string, data: any): boolean {
  return privateOncallIngressKind(appId, data) !== undefined;
}

/** Only a bare address gets the prompt. Unknown or non-text nodes belong to the user. */
function isPrivateIntakeMentionOnly(message: any, appId: string): boolean {
  if (message.message_type !== 'text' && message.message_type !== 'post') return false;
  const botOpenId = getBotOpenId(appId);
  const targets = new Set([appId, botOpenId].filter(Boolean));
  const keys = new Set<string>();
  for (const mention of message.mentions ?? []) {
    if (messageMentionsBot({ mentions: [mention] }, appId, botOpenId) && mention.key) {
      keys.add(mention.key);
      targets.add(mention.key);
    }
  }
  try {
    const body = JSON.parse(message.content);
    if (message.message_type === 'text') {
      return typeof body.text === 'string' && body.text.trim().split(/\s+/).every((word: string) => keys.has(word));
    }
    const variants = Array.isArray(body.content) ? [body] : Object.values(body);
    return variants.length > 0 && variants.every((post: any) => {
      if (post?.title?.trim() || !Array.isArray(post?.content)) return false;
      const nodes = post.content.flat();
      return nodes.some((node: any) => node?.tag === 'at')
        && nodes.every((node: any) => node?.tag === 'at' ? !!node.user_id && targets.has(node.user_id)
          : node?.tag === 'text' && typeof node.text === 'string' && !node.text.trim());
    });
  } catch {
    return false;
  }
}

function privateIntakeDeliveryLane(appId: string, ownerOpenId: string): string {
  return 'oncall-private-intake:' + appId + ':' + ownerOpenId;
}

const REAL_GET_CHAT_MODE = Symbol.for('botmux.lark.realGetChatMode');
const REAL_GET_CHAT_MODE_WITH_FALLBACK = Symbol.for('botmux.lark.realGetChatModeWithFallback');

async function resolveChatModeWithFallbackCompat(
  larkAppId: string,
  chatId: string,
  options?: { forceRefresh?: boolean },
): Promise<ChatModeResolution> {
  let withFallback: typeof larkClient.getChatModeWithFallback | undefined;
  try {
    withFallback = Object.prototype.hasOwnProperty.call(larkClient, 'getChatModeWithFallback')
      ? larkClient.getChatModeWithFallback
      : undefined;
  } catch {
    withFallback = undefined;
  }
  if (typeof withFallback === 'function') {
    const withFallbackIsReal = REAL_GET_CHAT_MODE_WITH_FALLBACK in withFallback;
    const getChatModeIsReal = REAL_GET_CHAT_MODE in getChatMode;
    // Use getChatModeWithFallback in production / real-client tests or when
    // explicitly mocked; preserve partial mocks that override only getChatMode.
    if (!withFallbackIsReal || getChatModeIsReal) {
      return options ? withFallback(larkAppId, chatId, options) : withFallback(larkAppId, chatId);
    }
  }
  const mode = options ? await getChatMode(larkAppId, chatId, options) : await getChatMode(larkAppId, chatId);
  return { mode, fallback: false };
}

async function resolveEventChatModeWithFallback(
  larkAppId: string,
  chatId: string,
  attempt: ChatModeEventAttempt | undefined,
): Promise<ChatModeResolution> {
  // A missing or mismatched context is expected after restart/failover and must
  // never borrow another chat's result. Fall back to the ordinary shared cache.
  if (attempt?.larkAppId === larkAppId && attempt.chatId === chatId) {
    if (typeof attempt.resolveLenientWithFallback === 'function') {
      return attempt.resolveLenientWithFallback();
    }
    return { mode: await attempt.resolveLenient(), fallback: false };
  }
  return resolveChatModeWithFallbackCompat(larkAppId, chatId);
}

async function resolveEventChatMode(
  larkAppId: string,
  chatId: string,
  attempt: ChatModeEventAttempt | undefined,
) {
  return (await resolveEventChatModeWithFallback(larkAppId, chatId, attempt)).mode;
}

async function decideRoutingWithSource(
  larkAppId: string,
  message: any,
  senderOpenId?: string,
  chatModeAttempt?: ChatModeEventAttempt,
): Promise<RoutingDecision> {
  const threadId: string | undefined = message.thread_id;
  const chatType: string = message.chat_type ?? 'group';
  const messageId: string = message.message_id;
  const chatId: string = message.chat_id;

  if (chatType === 'p2p') {
  }

  // 私聊 chat 模式（默认）：整段 DM 一律折进同一个扁平 chat-scope 会话。必须先于
  // 下面的 real-thread（root_id+thread_id）分支判断 —— 否则用户在 DM 里"回复某条
  // 消息"形成的 thread 形态消息会被提前分流到 thread-scope，破坏"连续单聊会话"
  // 语义（典型触发：thread→chat 模式切换后回复旧 thread，或 Lark 给 DM 回复塞了
  // thread_id）。p2pMode 默认 'chat'；显式 'thread' 回到每条 DM 独立话题的旧行为；
  // 显式 'group'（会话群模式）与 thread 同形路由——每条顶层 DM 都是新锚点，随后由
  // handleNewTopic 的会话群出生流程把会话改道进新建的专属群。群聊不受影响。
  {
    const botCfgForRouting = getBot(larkAppId)?.config;
    const p2pModeForRouting = botCfgForRouting?.p2pMode;
    const superAgentDm = chatType === 'p2p' && (() => {
      const dmOpen = botCfgForRouting?.p2pOpen === true || !botHasConfiguredAllowlist(getBot(larkAppId));
      const senderIsOwner = !!senderOpenId && getDashboardAdminOpenIds(larkAppId).includes(senderOpenId);
      return isSuperAgentDmConversationMode(botCfgForRouting?.superAgent, {
        chatId, isOwner: senderIsOwner, dmOpen,
      });
    })();
    if (chatType === 'p2p' && (superAgentDm || (p2pModeForRouting !== 'thread' && p2pModeForRouting !== 'group'))) {
      return { scope: 'chat', anchor: chatId, source: 'p2p' };
    }
  }

  const threadReply = larkThreadReply(message);
  if (threadReply) return { scope: 'thread', anchor: threadReply.rootMessageId, source: 'real-thread' };

  // 私聊 thread / group 模式（显式 opt-out）：每条 top-level DM 都视为新话题 — 跟
  // 话题群同款，匹配 Lark DM 的话题化行为，把 1:1 对话按消息拆成独立 CLI 进程
  // （group 模式的改道发生在 handleNewTopic，路由形状与 thread 一致）。
  if (chatType === 'p2p') {
    return { scope: 'thread', anchor: messageId, source: 'p2p' };
  }

  // Group chat — fetch chat_mode (cached) to disambiguate 话题群 from 普通群.
  const resolution = await resolveEventChatModeWithFallback(larkAppId, chatId, chatModeAttempt);
  if (resolution.mode === 'topic') {
    return {
      scope: 'thread',
      anchor: messageId,
      source: 'topic-chat',
      ...(resolution.stale ? { chatModeStale: true } : {}),
    };
  }
  // A native topic root in a regular group carries thread_id=omt_* but no
  // root_id. In `chat-topic` mode (顶层平铺连续会话；群内原生话题各自独立会话)
  // this seed must start its own thread-scope session instead of folding into
  // the group lobby — otherwise the topic's opening message lands in the shared
  // chat session and only later replies (which carry root_id and hit the
  // real-thread branch above) isolate, breaking chat-topic's own contract.
  //
  // Gated on `chat-topic` ONLY, by design (遵循 /reply-mode 配置):
  //   • chat / shared  — documented to fold native topics into the group session
  //                      (see /reply-mode help); must NOT isolate here.
  //   • new-topic      — regularGroupRouting already returns thread-scope anchored
  //                      at messageId for top-level messages, with the correct
  //                      source=regular-group-thread; letting it fall through keeps
  //                      that source (and its downstream summary/forward semantics).
  // Keep this after the topic-chat check so 话题群 seeds retain source=topic-chat
  // (and therefore autoStartOnNewTopic semantics).
  if (threadId?.startsWith('omt_') && resolveRegularGroupMode(larkAppId, chatId) === 'chat-topic') {
    return {
      scope: 'thread',
      anchor: messageId,
      source: 'real-thread',
      ...(resolution.fallback ? { chatModeFallback: true } : {}),
    };
  }
  const regular = regularGroupRouting(larkAppId, messageId, chatId);
  return {
    ...regular,
    ...(resolution.fallback ? { chatModeFallback: true } : {}),
    // A stale reuse (e.g. expired strict 'group' under regular-group new-topic
    // routing) must also suppress the redundant forceRefresh below.
    ...(resolution.stale ? { chatModeStale: true } : {}),
  };
}

export async function decideRouting(
  larkAppId: string,
  message: any,
  senderOpenId?: string,
): Promise<{ scope: 'thread' | 'chat'; anchor: string }> {
  const { scope, anchor } = await decideRoutingWithSource(larkAppId, message, senderOpenId);
  return { scope, anchor };
}

/** Apply daemon-verified same-chat evidence to a thin native-topic event. Do not
 * put this in decideRoutingWithSource: that primitive is also used for unresolved
 * auto-start candidates, which must not perform session/ask lookups. */
function recoverRootlessTopicRouting(
  handlers: EventHandlers,
  larkAppId: string,
  message: any,
  routing: { scope: 'thread' | 'chat'; anchor: string },
): RootlessTopicRoute | null {
  if (message.chat_type !== 'group' || message.root_id || !isNativeTopicId(message.thread_id)) return null;
  const parentMessageId = typeof message.parent_id === 'string' && message.parent_id.length > 0
    ? message.parent_id
    : undefined;
  let match: RootlessTopicRoute | null;
  try {
    match = handlers.resolveRootlessTopicReply?.({
      threadId: message.thread_id,
      ...(parentMessageId ? { parentMessageId } : {}),
    }, message.chat_id, larkAppId) ?? null;
  } catch (err) {
    // Recovery is an enhancement over the legacy messageId anchor, never the
    // only path. A session-store/ask lookup failure must leave routing on the
    // legacy fallback instead of aborting the whole event (the outer handler
    // would otherwise drop the message).
    logger.warn(
      `[rootless-topic:${larkAppId}] recovery lookup failed, keeping legacy routing: `
      + `${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
  if (!match) return null;
  routing.scope = match.scope;
  routing.anchor = match.anchor;
  logger.info(
    `[rootless-topic:${larkAppId}] recovered msg=${String(message.message_id).substring(0, 12)} `
    + `chat=${String(message.chat_id).substring(0, 12)} thread=${message.thread_id} `
    + `→ ${match.scope}=${match.anchor.substring(0, 12)}`,
  );
  return match;
}

async function classifySummaryChatKind(input: {
  larkAppId: string;
  chatId: string;
  routingSource: RoutingSource;
}): Promise<SummaryChatKind | undefined> {
  if (input.routingSource === 'topic-chat') return 'topic';
  if (input.routingSource === 'regular-group-chat' || input.routingSource === 'regular-group-thread') return 'regularGroup';
  // Real thread replies can occur in topic groups and in regular groups that
  // use threaded replies. Ask Lark for the current chat mode only for explicit
  // /summary so normal routing does not pay this extra lookup.
  if (input.routingSource === 'real-thread') {
    const mode = await getChatMode(input.larkAppId, input.chatId, { forceRefresh: true });
    return mode === 'topic' ? 'topic' : 'regularGroup';
  }
  return undefined;
}

const SUMMARY_COMMAND_RE = /^\/summary(?:\s|$)/i;

function summaryCommandText(message: any): string | undefined {
  const text = extractMessageTextForRouting(message);
  if (!text) return undefined;
  const stripped = stripLeadingMentions(text.trim(), message?.mentions ?? []).trim();
  return SUMMARY_COMMAND_RE.test(stripped) ? stripped : undefined;
}

async function resolveSummaryCommandMatch(input: {
  larkAppId: string;
  chatId: string;
  chatType: 'group' | 'p2p';
  routingSource: RoutingSource;
  message: any;
  senderOpenId: string | undefined;
}): Promise<SummaryCommandMatch | undefined> {
  if (input.chatType !== 'group') return undefined;
  if (!isBotMentioned(input.larkAppId, input.message, input.senderOpenId)) return undefined;
  const triggerText = summaryCommandText(input.message);
  if (!triggerText) return undefined;
  const chatKind = await classifySummaryChatKind(input);
  if (!chatKind) return undefined;
  const botConfig = getBot(input.larkAppId).config;
  return {
    chatKind,
    triggerText,
    range: summaryRangeFromBotConfig(botConfig),
    prompt: DEFAULT_SUMMARY_PROMPT,
    summaryMemory: botConfig.summaryMemory === true,
    summaryMemoryPath: typeof botConfig.summaryMemoryPath === 'string' && botConfig.summaryMemoryPath.trim()
      ? botConfig.summaryMemoryPath.trim()
      : 'summary.md',
  };
}

/** 从评论事件 payload 里挖出 { fileToken, fileType, commentId, replyId,
 *  noticeType, isMentioned, operatorOpenId }。
 *
 *  真机实测 drive.notice.comment_add_v1 的 event 体形如
 *  `{ comment_id, is_mentioned, notice_meta, reply_id }` —— **file_token 不在顶层，
 *  藏在 notice_meta 里**（notice_meta 可能是对象或 JSON 字符串）。故这里展开
 *  notice_meta 并多路径兜底；file_type 拿不到无妨（后续用订阅表里的）。 */
function parseCommentEvent(data: any): {
  fileToken?: string; fileType?: string; commentId?: string; replyId?: string;
  noticeType?: string; isMentioned?: boolean; operatorOpenId?: string; meta?: any;
} {
  const d = data?.event ?? data ?? {};
  let meta = d.notice_meta ?? d.noticeMeta;
  if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch { /* 保留原字符串 */ } }
  const m = (meta && typeof meta === 'object') ? meta : {};
  const pick = (k: string) => d[k] ?? m[k] ?? m[k.replace(/_([a-z])/g, (_: string, c: string) => c.toUpperCase())];
  return {
    fileToken: pick('file_token') ?? pick('token') ?? pick('obj_token'),
    fileType: pick('file_type') ?? pick('obj_type'),
    commentId: pick('comment_id'),
    replyId: pick('reply_id'),
    noticeType: pick('notice_type'),
    isMentioned: d.is_mentioned === true || m.is_mentioned === true,
    // comment_add_v1 puts the actor in notice_meta.from_user_id; to_user_id
    // is the notification recipient, never the person who wrote the comment.
    operatorOpenId: d.operator_id?.open_id ?? d.user_id?.open_id ?? m.operator_id?.open_id
      ?? d.from_user_id?.open_id ?? m.from_user_id?.open_id,
    meta,
  };
}

/** 评论事件入口：去重 ACK-safe 包装 + 订阅匹配 + 自触发/触发范围过滤后转 daemon。 */
function handleCommentEventAckSafe(data: any, larkAppId: string, handlers: EventHandlers): void {
  const parsed = parseCommentEvent(data);
  const eventKey = `drive.comment_add:${larkAppId}:${eventIdForKey(data) ?? `${parsed.fileToken ?? '?'}:${parsed.replyId ?? parsed.commentId ?? '?'}`}`;
  scheduleAckSafeEvent(eventKey, async () => {
    try {
      await processCommentEvent(parsed, larkAppId, handlers);
    } catch (err) {
      logger.error(`Error handling doc-comment event: ${err}`);
    }
  }, 'doc-comment event');
}

function handleVcMeetingPushEventAckSafe(
  data: any,
  larkAppId: string,
  handlers: EventHandlers,
  kind: VcMeetingPushEventKind,
  eventType: VcMeetingPushEventType,
): void {
  const parsed = parseVcMeetingPushEvent({ data, larkAppId, kind, eventType });
  const eventKey = `${eventType}:${larkAppId}:${parsed.eventId ?? unkeyableEventKey()}`;
  scheduleAckSafeEvent(eventKey, async () => {
    if (!handlers.handleVcMeetingPush) {
      logger.info(`[vc-agent] ${eventType} ignored: daemon has no VC meeting handler`);
      return;
    }
    await handlers.handleVcMeetingPush(parsed);
  }, `vc-meeting ${kind} event`);
}

/**
 * 在被丢弃的触发回复上打一个 ❌，让「这条 @ 我没能处理」在文档里**看得见**。
 *
 * 为什么需要：文档评论事件被丢弃后，飞书不会重投（事件已 ACK）。已经读到正文、
 * 通过 @ 与审计门的投递会进入持久 pending 重试；但本 helper 处理的是更早的失败
 * （正文/回复都没读全，无法构造安全投递上下文），所以仍是终点。用户侧原本只能
 * 看到「bot 不理我」，与「bot 正在忙」无法区分——doc
 * 发起的会话在飞书上整个不可见，只能去 dashboard 翻 terminal 才知道发生了什么。
 *
 * 只在**明确知道该怪谁**、且非预期的丢弃点上打：
 *   • 拉不到评论内容 / 触发回复不在拉到的回复里 —— 都是我们这边没读到用户说了啥
 *   • 纯 @bot 无文本正文（elementsToText 只拼 text_run，丢掉 person）
 * **不打**的场景：自触发（bot 自己的回复）、mention-only 未 @ 本 bot（压根不该
 * 触发，打了反而在别人的评论上留噪音）、'all' 模式下真正没 @ 谁的空评论。
 *
 * 顺序是**自触发拦截 → 审计门 → tenant-only 写入**：先挡掉自己的事件，免得为它
 * 去打扰 owner；审计通过后才允许产生 provider-visible 效果。
 *
 * best-effort：内部再兜一层 try/catch，绝不让「打标记失败」影响丢弃路径本身
 * （那已经是失败路径了）。返回值如实回报结果，调用方据此记日志。
 */
/**
 * 审计硬门：非 owner 触发时，必须**成功通知 owner** 才允许对外产生可见效果。
 * owner 无法感知 = 越权，一律拒绝并回滚本次 auto-sub。owner 本人触发直接放行。
 *
 * 抽成 helper 是为了让「回复」和「失败标记」共用同一套规则 —— 两者都是
 * provider-visible 的外部写入，规则分叉迟早会让其中一条悄悄绕过审计。
 *
 * `textSummary` 是通知正文里给 owner 看的摘要。**它可以不是评论正文**：失败
 * 路径根本读不到正文，此时传一句说明（「评论正文读取失败…」）即可，不能因为
 * 「构造不出摘要」就跳过审计。
 *
 * @returns true = 已授权（owner 本人，或通知成功）；false = 拒绝，调用方必须
 *          立刻 return，且 auto-sub 已在这里回滚。
 */
async function passesDocCommentAuditGate(
  larkAppId: string,
  fileToken: string,
  requesterOpenId: string | undefined,
  textSummary: string,
  rollbackAutoSub: () => void,
  kind: 'reply' | 'dropped-signal' = 'reply',
  confirmAutoSub?: () => void,
): Promise<boolean> {
  const ownerOpenId = getOwnerOpenId(larkAppId);
  if (ownerOpenId && requesterOpenId && requesterOpenId === ownerOpenId) {
    confirmAutoSub?.();
    return true;
  }

  let notifyOwner = true;
  try {
    notifyOwner = getBot(larkAppId).config.docCommentNotifyOwner !== false;
  } catch {
    // Unregistered bot (e.g. isolated unit test) keeps default fail-closed audit gate.
  }
  if (!notifyOwner) {
    confirmAutoSub?.();
    return true;
  }

  if (!ownerOpenId) {
    logger.warn(`[doc-comment] non-owner @mention but no ownerOpenId configured — rejecting (audit gate) file=${fileToken.slice(0, 12)} requester=${requesterOpenId?.slice(0, 12) || '?'}`);
    rollbackAutoSub();
    return false;
  }
  try {
    const loc = localeForBot(larkAppId);
    const requesterName = requesterOpenId?.slice(0, 12) || '?';
    const notifyText = [
      t(kind === 'reply' ? 'daemon.doc_mention_notify_title' : 'daemon.doc_dropped_notify_title', undefined, loc),
      '',
      t(kind === 'reply' ? 'daemon.doc_mention_notify_body' : 'daemon.doc_dropped_notify_body', { requester: requesterName, token: fileToken.slice(0, 12) }, loc),
      '',
      `📄 \`${fileToken}\``,
      `💬 ${textSummary.slice(0, 200)}${textSummary.length > 200 ? '…' : ''}`,
    ].join('\n');
    await sendUserMessage(larkAppId, ownerOpenId, notifyText);
    confirmAutoSub?.();
    return true;
  } catch (e) {
    logger.warn(`[doc-comment] non-owner @mention but owner notification failed — rejecting (audit gate) file=${fileToken.slice(0, 12)} requester=${requesterOpenId?.slice(0, 12) || '?'} err=${e instanceof Error ? e.message : String(e)}`);
    rollbackAutoSub();
    return false;
  }
}

export const __testOnly_passesDocCommentAuditGate = passesDocCommentAuditGate;

/**
 * 打失败标记的真实结果。**日志必须记这个，不能在调用前自己猜** —— 「模式命中」
 * 只说明有资格尝试，离真的打上还隔着审计门、自触发拦截和 tenant 请求本身。
 * 记错了会让排障的人以为「打了但飞书没渲染」，正好和加这个字段的目的相反。
 */
type DroppedSignalOutcome =
  | 'marked'           // 真的打上了
  | 'no-reply-id'      // 事件没带 reply_id，无处可打
  | 'self-triggered'   // 触发者是 bot 自己（best-effort 识别）
  | 'audit-rejected'   // 未过审计硬门（非 owner 且通知 owner 失败 / owner 未配置）
  | 'reaction-failed'; // 审计通过了，但 tenant 请求失败

async function markCommentEventDropped(
  larkAppId: string,
  file: { fileToken: string; fileType: string },
  commentId: string,
  replyId: string | undefined,
  requesterOpenId: string | undefined,
  auditSummary: string,
  rollbackAutoSub: () => void,
  confirmAutoSub?: () => void,
): Promise<DroppedSignalOutcome> {
  // reply_id 缺失时无处可打：reaction 端点要求 comment_id + reply_id 两者齐全。
  // 这条事件到此为止且从未过审计，auto-sub 占位必须回滚 —— 否则 malformed /
  // 缺字段的事件也能留下一条 owner 不知情的订阅。下面 self-triggered 同理。
  if (!replyId) {
    rollbackAutoSub();
    return 'no-reply-id';
  }

  // ⚠️ 自触发拦截要放在审计门**之前**：给自己打标记本来就不该发生，没必要为它
  // 去打扰 owner。正常那道 self-filter（trigger.userId 等三重保险）在下游，
  // 前两个丢弃点跑在它之前，所以这里得自己挡一次。缺正文时可用的两个信号：
  //   ① 事件操作者就是本 bot（应用身份发的评论）
  //   ② reply_id 在本进程「bot 创建过」的集合里（用户身份发的评论，作者分不出）
  // 信号 ② 不可省：bot 回退 user 身份发评论时作者 = 授权用户 = owner，
  // 恰好**穿过**下面那道 owner 审计门 —— 只靠审计门挡不住这种自标。
  // 注意这只是 best-effort：authored set 是进程内内存，重启即失效；
  // hasBotSentinel 那道要正文，这里没有。不宣称密封。
  // getBot 抛错时不能让 rollback 被跳过（占位订阅会残留），故取值也包进容错：
  // 拿不到 open_id 就退化成只靠 isBotAuthoredReply 这一路信号。
  let selfBotOpenId: string | undefined;
  try {
    selfBotOpenId = getBot(larkAppId).botOpenId;
  } catch {
    selfBotOpenId = undefined;
  }
  if ((selfBotOpenId && requesterOpenId === selfBotOpenId) || isBotAuthoredReply(replyId)) {
    logger.debug(`[doc-comment] dropped-signal skipped: 触发者是 bot 自己 comment=${commentId.slice(0, 12)} reply=${replyId.slice(0, 12)}`);
    rollbackAutoSub();
    return 'self-triggered';
  }

  // ⚠️ 审计硬门：打标记是 **provider-visible 的持久外部写入**，不是内部日志，
  // 必须和「回复」受同一套约束 —— 非 owner 触发时 owner 无法感知 = 越权。
  // 这些丢弃点全在下游那道门之前，所以在这里显式过一次同一个 helper。
  //
  // 关键：**不能因为「读不到正文、构造不出摘要」就跳过审计**。摘要不必是评论
  // 正文，失败路径传一句说明即可（见调用方传的 auditSummary）。也不能拿
  // 「本次是否新建了 auto-sub」当授权判据 —— 历史脏状态和并发窗口都会让
  // 未审计的订阅看起来像既有授权。
  if (!await passesDocCommentAuditGate(larkAppId, file.fileToken, requesterOpenId, auditSummary, rollbackAutoSub, 'dropped-signal', confirmAutoSub)) {
    logger.info(`[doc-comment] dropped-signal skipped (audit gate): comment=${commentId.slice(0, 12)} requester=${requesterOpenId?.slice(0, 12) || '?'}`);
    return 'audit-rejected';
  }

  try {
    // ⚠️ tenantOnly：**绝不能**回退 user 身份。这个 ❌ 是终态标记、故意不清理，
    // 一旦以授权用户身份落上去，就是在用户自己的评论上、以用户自己的名义、
    // 永久挂一个叉 —— 用户会看到「我自己给自己打了个叉」。错误主体的持久写入
    // 比没有标记更糟，所以 tenant 不行就放弃（下面 catch 里只记日志）。
    // 对比同文件 Typing 指示器：那个成对、几秒后必被 removeCommentReaction 清掉，
    // 回退 user 只是短暂误导，故仍用 preferTenant，本 PR 不动它。
    const { ok } = await addCommentReactionChecked(larkAppId, file, commentId, replyId, DROPPED_REACTION_EMOJI_TYPE, { tenantOnly: true });
    // ⚠️ 不能用 reactionId 是否存在判成败：官方 schema 的响应体是空对象、
    // 不承诺带 id，那样会把 code=0 的成功记成失败。只信 ok。
    return ok ? 'marked' : 'reaction-failed';
  } catch (err) {
    logger.debug(`[doc-comment] failed to mark dropped event on reply=${replyId.slice(0, 12)}: ${err instanceof Error ? err.message : err}`);
    return 'reaction-failed';
  }
}

export const __testOnly_markCommentEventDropped = markCommentEventDropped;

// Flight counts are local to this daemon. Only the matching persisted
// registration can be rolled back, even if a new one reuses the same file.
const autoSubReaders = new Map<string, {
  active: number;
  rollback: boolean;
  confirmed: boolean;
  larkAppId: string;
  fileToken: string;
}>();

function pruneIdleConfirmedAutoSubReaders(larkAppId: string, fileToken: string, currentRevision?: string): void {
  // A quiescent confirmed flight has no finally left to run. Reconcile it when
  // this document next arrives with a confirmed/replaced registration, rather
  // than leaking it after a manual put or delete cleared the persisted ID.
  for (const [revision, readers] of autoSubReaders) {
    if (readers.active === 0 && readers.confirmed
      && readers.larkAppId === larkAppId && readers.fileToken === fileToken
      && revision !== currentRevision) {
      autoSubReaders.delete(revision);
    }
  }
}

async function processCommentEvent(
  parsed: ReturnType<typeof parseCommentEvent>,
  larkAppId: string,
  handlers: EventHandlers,
): Promise<void> {
  if (!handlers.handleDocComment) return;
  const { fileToken, commentId } = parsed;
  if (!fileToken || !commentId) {
    logger.info(`[doc-comment] event dropped: missing fileToken/commentId (fileToken=${fileToken ?? '?'} commentId=${commentId ?? '?'}) — payload 字段路径可能与解析不符`);
    return;
  }

  // 1) 查订阅表；未订阅的文档 @bot 时自动创建 mention-only 订阅（任何人都可以
  //    通过在文档里 @bot 触发 bot 回复，不需要 owner 预先订阅。/watch-comment 命令
  //    管理持久订阅才需要 owner 权限）。
  //    注意：auto-sub 先创建占位，但如果后续审计硬门失败会回滚（非 owner 触发
  //    且通知 owner 失败时不允许留下订阅记录）。
  let sub = getDocSubscription(config.session.dataDir, larkAppId, fileToken);
  if (!sub) {
    const operatorOpenId = parsed.operatorOpenId;
    const botCfg = getBot(larkAppId).config;
    const mappedDir = botCfg.docRepoMap?.[fileToken];
    // 配了默认会话时，未订阅文档的评论直接进那个群会话，不再为每篇文档另开 doc 会话
    const autoSub: DocSubscription = {
      fileToken,
      fileType: parsed.fileType || 'docx',
      ...docWatchRoute(fileToken, botCfg.docCommentDefaultChatId),
      commentTriggerMode: 'mention-only',
      managedBy: 'watch-comment',
      ownerOpenId: operatorOpenId || getOwnerOpenId(larkAppId),
      workingDir: mappedDir,
      createdAt: Date.now(),
      // 溯源：这条是「文档里有人 @bot」自动建出来的，不是 owner 主动登记。
      autoCreated: true,
      autoCreatedBy: operatorOpenId,
      autoCreatedAt: Date.now(),
      // Both doc-native and default-chat watches can be re-registered while
      // this event is waiting for the comment or the owner notification.
      autoSubRollbackId: randomUUID(),
    };
    putDocSubscription(config.session.dataDir, larkAppId, autoSub);
    sub = autoSub;
    logger.info(`[doc-comment] auto-subscribed file=${fileToken.slice(0, 12)} by @mention (mention-only${mappedDir ? `, wd=${mappedDir}` : ''}, anchor=${sub.sessionAnchor.slice(0, 12)}, requester=${operatorOpenId?.slice(0, 12) || '?'})`);
  }

  // ⚠️ 回滚能力必须在**所有**早退路径之前就绪。auto-sub 是先建占位、后由审计门
  // 决定去留的；下面几个丢弃点（拉不到评论 / 触发回复不在回复里 / 纯 @bot 无正文）
  // 都在原审计门之前 return，若不在这里备好回滚，陌生人一次触发就会留下一条
  // **owner 完全不知情**的订阅记录，且不会被任何人清掉。
  // 注意反过来也不成立：不能拿「本次没新建 auto-sub」当「owner 曾授权」的证据 ——
  // 历史脏记录（旧版本留下的未审计订阅）和并发窗口（事件 A 刚 put、事件 B 就读到）
  // 都会让未授权的订阅看起来像既有授权。授权判据只有审计门本身。
  const deliver = handlers.handleDocComment;
  const run = (rollback: () => void, confirm: () => void) =>
    processSubscribedComment({ ...parsed, fileToken, commentId }, larkAppId, deliver, sub, rollback, confirm);
  const confirmAutoSub = () => settleDocAutoSubscription(config.session.dataDir, larkAppId, sub, 'confirm');
  const revision = sub.autoSubRollbackId;
  pruneIdleConfirmedAutoSubReaders(larkAppId, fileToken, revision);
  if (!revision) {
    // Confirmed, manually saved and legacy registrations are never provisional.
    return run(() => {}, () => {});
  }

  // A second event can still be fetching the comment or notifying the owner.
  // Delay deletion until every reader of this exact placeholder has finished.
  const readers = autoSubReaders.get(revision) ?? {
    active: 0, rollback: false, confirmed: false, larkAppId, fileToken,
  };
  autoSubReaders.set(revision, readers);
  readers.active++;
  try {
    await run(() => {
      // Every rejected reader of this exact placeholder may request cleanup,
      // unless any reader has already passed the audit boundary. The persisted
      // ID check at settlement prevents deleting a replacement registration.
      if (!readers.confirmed) readers.rollback = true;
    }, () => {
      // Mark authorization before the durable write: even if that write fails,
      // a rejected peer must not delete a registration that already passed audit.
      readers.confirmed = true;
      confirmAutoSub();
    });
  } finally {
    if (--readers.active === 0) {
      if (readers.rollback && !readers.confirmed) {
        autoSubReaders.delete(revision);
        settleDocAutoSubscription(config.session.dataDir, larkAppId, sub, 'rollback');
      } else if (!readers.confirmed
        || getDocSubscription(config.session.dataDir, larkAppId, sub.fileToken)?.autoSubRollbackId !== revision) {
        autoSubReaders.delete(revision);
      }
      // If confirm could not be persisted, the store still holds this exact ID.
      // Keep the authorized flight so a later rejected reader cannot turn that
      // registration back into a provisional placeholder. A successful confirm
      // or a replacement registration lets the entry be reclaimed above.
    }
  }
}

async function processSubscribedComment(
  parsed: ReturnType<typeof parseCommentEvent> & { fileToken: string; commentId: string },
  larkAppId: string,
  deliver: NonNullable<EventHandlers['handleDocComment']>,
  sub: DocSubscription,
  rollbackAutoSub: () => void,
  confirmAutoSub: () => void,
): Promise<void> {
  const { fileToken, commentId } = parsed;

  // 记一条运行态诊断（dashboard「最近一次结局」用）。记到**活下来的那行**：本次
  // auto-sub 被回滚时无行可记（读后写、行不存在返回 false）。各出口先回滚后记录；
  // 当前顺序不承重，但能防住将来有人把 record 改成 upsert 而复活未授权订阅。绝不 throw。
  const noteOutcome = (outcome: DocWatchOutcome, error?: string): void => {
    recordDocWatchActivity(config.session.dataDir, larkAppId, fileToken, { outcome, error });
  };

  // 「这条事件**可能**与本 bot 有关，且丢了就真的没了」—— 读不到评论正文时唯一
  // 能用的收窄。两个条件都必须满足才允许打那个**终态、不清理**的 ❌：
  //
  //  ① 只在 mention-only 下打。它没有评论列表轮询；持久 pending 又只在正文、
  //     @ 与审计门都已通过后才建立，所以这里这种「正文尚不可读」的失败没有恢复
  //     上下文。'all' 则有列表轮询兜底 —— push 链路这次拉取失败的评论，下一轮
  //     poll 很可能被正常处理，而 ❌ 是
  //     终态、不会被摘掉，结果就是永久挂在一条根本没丢的评论上。
  //     （早先注释写的「'all' 拉不到就是真丢了」是反的，PR 描述里「不进轮询 ⇒
  //     没兜底 ⇒ 终点」那条论证**只对 mention-only 成立**。）
  //  ② `is_mentioned` 为 false 说明这条评论里一个 @ 都没有，肯定不是找 bot 的。
  //     注意这是用它**收紧**，与「不能用 is_mentioned 放行」的既有警告不冲突
  //     —— 那条警告说的是 true 不代表 @ 的是本 bot。
  //
  // 这样三个打点的闸口就一致了（第三个打点用的 markEligible 同样只认 mention-only）。
  const mayConcernThisBot = sub.commentTriggerMode === 'mention-only' && parsed.isMentioned === true;

  // 关掉 open_id 启动竞态：probeBotOpenId 在启动时 fire-and-forget，若评论事件
  // 在该窗口内到达，下面 mention-only 闸 / 自触发过滤会拿到 undefined 的 botOpenId
  // → 合法的 @bot 评论被误丢（事件已被 ACK，飞书不会重投，@ 永久丢失）。await
  // 去重后的探针把 open_id 补齐；探针失败则降级（心跳会重试）。
  await ensureBotOpenId(larkAppId).catch(() => { /* degrade; heartbeat retries */ });

  // 2) 拉评论 thread 取权威正文 / 作者 / @ 列表（事件 payload 不保证带全），
  //    同时用最新一条回复作为"触发回复"。
  let commentReadError: string | undefined;
  const comment = await getDocComment(larkAppId, { fileToken, fileType: sub.fileType }, commentId, {
    onError: message => { commentReadError = message; },
  });
  if (!comment || comment.replies.length === 0) {
    logger.info(`[doc-comment] event dropped: 取不到评论内容 comment=${commentId.slice(0, 12)}（replies=${comment ? comment.replies.length : 'null'}）`);
    // ⚠️ 这个丢弃点在 mention-only 闸（下面第 4 步）**之前** —— 而 mention-only
    // 订阅下该文档的**所有**评论事件都会推给我们。拉不到正文时我们无从判断这条
    // 评论是不是冲 bot 来的，无条件打标记会在**别人的评论上**留 ❌。
    // 拿不到正文时能做到的最窄收窄：`is_mentioned` 为 false 说明评论里一个 @ 都
    // 没有，肯定不是找 bot 的。注意这里是用它**收紧**，与代码里「不能用
    // is_mentioned 放行」的警告不冲突 —— 那条警告说的是 true 不代表 @ 的是本 bot。
    // 'all' 模式不收窄：那种模式不 @ 也该触发，拉不到就是真丢了。
    if (mayConcernThisBot) {
      const outcome = await markCommentEventDropped(
        larkAppId, { fileToken, fileType: sub.fileType }, commentId,
        parsed.replyId, parsed.operatorOpenId,
        '评论正文读取失败，bot 未处理该条 @，准备留下失败标记',
        rollbackAutoSub,
        confirmAutoSub,
      );
      logger.info(`[doc-comment] dropped-signal outcome=${outcome} (取不到评论内容) comment=${commentId.slice(0, 12)}`);
    } else {
      rollbackAutoSub();
    }
    noteOutcome('no-comment', commentReadError ?? '评论正文为空或不可用，未投递给会话');
    return;
  }
  const trigger = parsed.replyId
    ? comment.replies.find(r => r.replyId === parsed.replyId)
    : comment.replies[comment.replies.length - 1];
  // ⚠️ 事件给了 reply_id 却在 thread 里找不到 → 只能是**我们拿到的 replies 不完整**
  // （飞书对回复串分页，见 doc-comment.ts:hydrateTruncatedReplies）。这里曾经
  // `?? replies[last]` 静默回退到最后一条已知回复，后果是长 thread 从第 6 条起
  // 永久失联：turnId 恒等于那条老回复 → 每条新评论都被 dedup 当成重复回合丢掉，
  // @ 判定和自触发过滤也全基于错误的回复。宁可丢这一条并告警，也不能拿错的顶上。
  if (!trigger) {
    logger.warn(`[doc-comment] event dropped: 触发回复 ${parsed.replyId?.slice(0, 12)} 不在拉到的 ${comment.replies.length} 条回复里 (comment=${commentId.slice(0, 12)} truncated=${comment.hasMoreReplies === true}) — 回复串可能未补全`);
    // ⚠️ 和第一个打点同样要收窄。`trigger` 缺失只证明**回复数据不完整**，
    // 不证明这条回复是冲 bot 来的 —— 已订阅文档下别人的普通回复同样会推事件，
    // 只要那条 reply 恰好没被拉到就会走到这里。不收窄就会在别人的评论上留 ❌。
    if (mayConcernThisBot) {
      const outcome = await markCommentEventDropped(
        larkAppId, { fileToken, fileType: sub.fileType }, commentId,
        parsed.replyId, parsed.operatorOpenId,
        '评论回复串未能补全，bot 读不到这条评论的正文，准备留下失败标记',
        rollbackAutoSub,
        confirmAutoSub,
      );
      logger.info(`[doc-comment] dropped-signal outcome=${outcome} (触发回复不在拉到的回复里) comment=${commentId.slice(0, 12)}`);
    } else {
      // 没打标记 = 这条事件从未过审，auto-sub 占位必须回滚。
      rollbackAutoSub();
    }
    noteOutcome('trigger-missing');
    return;
  }
  const triggerIndex = Math.max(0, comment.replies.indexOf(trigger));
  // Older/incomplete event payloads may omit the actor. Once the trigger reply
  // is available, use its author for both audit paths instead of reporting '?'.
  // Preserve an explicit event operator (e.g. an edit by a different person).
  const requesterOpenId = parsed.operatorOpenId || trigger.userId;

  // 3) 自触发过滤（防死循环）：bot 的回复可能以应用身份（作者=bot open_id）或回退
  //    用户身份（作者=授权用户，无法靠作者区分）发出。三重保险：①作者==本 bot
  //    ②reply_id 在 bot 创建集合 ③文本含隐形哨兵。任一命中即跳过。
  const selfBotOpenId = getBot(larkAppId).botOpenId;
  if ((selfBotOpenId && trigger.userId === selfBotOpenId) || isBotAuthoredReply(trigger.replyId) || hasBotSentinel(trigger.text)) {
    // 这条事件不会走到审计门，本次 auto-sub 占位必须回滚（同下面 mention gate）。
    rollbackAutoSub();
    noteOutcome('self-authored');
    return;
  }

  // 4) 触发范围闸：mention-only 仅当评论真的 @ 了本 bot；owner-mention 还允许 @ 了
  //    订阅负责人（sub.ownerOpenId）。
  //    ⚠️ 必须以拉到的评论正文 @person(open_id) 列表为准，不能信事件自带的
  //    `is_mentioned`——它表示「评论里存在任意 @」，@ 别人时也是 true，曾导致
  //    「@ 同事的评论也被误触发」。详见 commentTriggerAllowed 注释。
  if (!commentTriggerAllowed(sub.commentTriggerMode, trigger.mentions, selfBotOpenId, sub.ownerOpenId)) {
    logger.info(`[doc-comment] event dropped: mention-only 但未 @ 本 bot (comment=${commentId.slice(0, 12)} isMentioned=${parsed.isMentioned} mentions=${trigger.mentions.length} self=${selfBotOpenId ? selfBotOpenId.slice(0, 10) : '?'})`);
    rollbackAutoSub();
    noteOutcome('not-mentioned');
    return;
  }

  const text = trigger.text.trim();
  if (!text) {
    // ⚠️ 空正文**不等于**用户没说话：`elementsToText` 只拼 text_run，把 person
    // 元素整个丢掉（doc-comment.ts:elementsToText）。所以一条纯「@bot」、后面
    // 一个字都没打的评论，走到这里 text 就是空串 —— 用户主观上明确 @ 了 bot，
    // 客观上却零感知，正是 #1260 要治的症状。这里曾经是个裸 return，连日志都没有。
    //
    // 打不打标记按模式分：走到这一步已经过了上面的权威 mention gate，
    // mention-only 说明**确认 @ 了本 bot**，噪音风险已排除，该打；
    // 'all' 模式下没 @ 谁的空评论是真的「没说话」，只记日志不打，免得把文档里
    // 所有无正文评论统一标成错误。
    //
    // ⚠️ 这里只能判「有没有资格尝试」（markEligible），**不能**写成 marked ——
    // 离真的打上还隔着审计门、自触发拦截和 tenant 请求，任一不过都不会打。
    // 真实结果由 helper 返回后单独记，否则排障的人会以为「打了但飞书没渲染」。
    const markEligible = sub.commentTriggerMode === 'mention-only';
    logger.info(`[doc-comment] event dropped: 触发回复无文本正文 (comment=${commentId.slice(0, 12)} mode=${sub.commentTriggerMode} mentions=${trigger.mentions.length} markEligible=${markEligible}) — 纯 @bot 无正文也会落到这里`);
    if (markEligible) {
      const outcome = await markCommentEventDropped(
        larkAppId, { fileToken, fileType: sub.fileType }, commentId,
        trigger.replyId || parsed.replyId, requesterOpenId,
        '纯 @bot，无文本正文，bot 未处理，准备留下失败标记',
        rollbackAutoSub,
        confirmAutoSub,
      );
      logger.info(`[doc-comment] dropped-signal outcome=${outcome} (纯 @bot 无正文) comment=${commentId.slice(0, 12)}`);
    } else {
      rollbackAutoSub();
    }
    noteOutcome('empty-text');
    return;
  }

  // 审计硬门：非 owner @bot 触发时，必须成功通知 owner 才允许回复。
  // 通知失败 = owner 无法感知 = 越权，直接拒绝响应并回滚 auto-sub。
  // （owner 自己触发的不通知，直接放行。）
  // 走同一个 helper —— 「回复」和「失败标记」共用一套规则，规则分叉迟早会让
  // 其中一条悄悄绕过审计（本 PR 就险些如此）。这里传的是真实评论正文摘要。
  if (!await passesDocCommentAuditGate(larkAppId, fileToken, requesterOpenId, text, rollbackAutoSub, 'reply', confirmAutoSub)) {
    noteOutcome('audit-rejected');
    return;
  }

  const delivery: DocCommentContext = {
    larkAppId,
    sub,
    commentId,
    replyId: trigger.replyId || commentId,
    text,
    selectedText: comment.quote,
    priorReplies: comment.replies.slice(0, triggerIndex).map(reply => ({
      authorOpenId: reply.userId,
      text: reply.text.replaceAll(BOT_REPLY_SENTINEL, '').trim(),
    })).filter(reply => reply.text.length > 0),
    isWhole: comment.isWhole,
    authorOpenId: trigger.userId,
    mentionsSelf: docCommentMentionsSelf(trigger.mentions, selfBotOpenId),
  };
  logger.info(`[doc-comment] dispatch file=${fileToken.slice(0, 12)} comment=${commentId.slice(0, 12)} mode=${sub.commentTriggerMode} → session anchor=${sub.sessionAnchor.slice(0, 12)}`);
  // 标题补齐（只在缺时补，**故意不 await**）：评论事件热路径，用户在等回复，不能
  // 为显示字段插一次同步飞书往返。下条评论还会再试，列表期间回退显示 token。
  if (!sub.docTitle) {
    void fetchDocTitle(larkAppId, { fileToken, fileType: sub.fileType })
      .then(title => { if (title) setDocTitle(config.session.dataDir, larkAppId, fileToken, title); })
      .catch(() => { /* 显示字段，best-effort */ });
  }
  let accepted = false;
  let deliveryError: unknown;
  try {
    accepted = await deliver(delivery);
  } catch (err) {
    deliveryError = err;
  }
  const retryOutcome = settleDocCommentWsDelivery(
    config.session.dataDir,
    larkAppId,
    fileToken,
    {
      commentId: delivery.commentId,
      replyId: delivery.replyId,
      text: delivery.text,
      selectedText: delivery.selectedText,
      priorReplies: delivery.priorReplies,
      isWhole: delivery.isWhole,
      authorOpenId: delivery.authorOpenId,
      mentionsSelf: delivery.mentionsSelf,
      queuedAt: Date.now(),
    },
    accepted,
  );
  // 只在 daemon 真接纳后记 dispatched；未接纳落 pending 由 poller 重试，提前记成功
  // 会让界面在重试/失败时显示一个不成立的成功结局。
  if (accepted) noteOutcome('dispatched');
  if (!accepted) {
    logger.warn(
      `[doc-comment] WS delivery not accepted; retry outcome=${retryOutcome} `
      + `file=${fileToken.slice(0, 12)} reply=${(delivery.replyId ?? delivery.commentId).slice(0, 12)}`,
    );
  }
  if (deliveryError) throw deliveryError;
}

export interface LarkEventDispatcherRuntime {
  connect(): LarkConnection;
  connectPrimary(input: { signal: AbortSignal }): {
    client: LarkConnection;
    ready: Promise<void>;
  };
  close(): void;
  /** Test seam (#6123): number of seed-birth markers still settling. */
  __testOnlySeedBirthSize(): number;
  /** Test seam (#6154): number of reserved seed-enqueue chains still settling. */
  __testOnlySeedEnqueueSize(): number;
  processDurableMessage(
    message: DurableLarkMessageClaim,
    context: DurableLarkCanonicalHandlerContext,
  ): Promise<DurableLarkCanonicalHandlerResult>;
}

export interface LarkEventDispatcherRuntimeOptions {
  /** Realtime event ingress. In primary multi-replica mode every connected
   * Lark SDK client must be allowed to persist the event selected for it. */
  enqueuePrimary?: (input: {
    eventId: string;
    eventType?: DurableLarkMessageEventType;
    partitionKey: string;
    data: unknown;
    orderingKey?: string;
    authoritativeRecall?: true;
  }) => Promise<unknown>;
  /** Ordering for an edit event, started when the frame arrives. */
  resolvePrimaryUpdatedOrdering?: (
    data: unknown,
    options?: {
      /** The caller gives up its arrival slot and asks again when the receive row is missing. */
      deferrable?: boolean;
      /** Wait (bounded) for the receive row of the same message to be stored. */
      waitForReceiveRow?: boolean;
    },
  ) => Promise<{ orderingKey?: string; reason?: string }>;
  /** Read the stored receive row's partition for a chatless edit whose detail
   * lookup authoritatively reports a recall. Optional for legacy providers; the
   * dispatcher also tries a unique cached group-context chat before retrying. */
  readPrimaryUpdatedPartitionKey?: (data: unknown) => Promise<string | undefined>;
  /** Wait (bounded) for the chat's topology before a receive row is keyed. The
   * durable eventId lets serial ingress/consumer stages share one raw attempt. */
  awaitPrimaryOrderingChatMode?: (chatId: string | undefined, eventId?: string) => Promise<void> | undefined;
  /** Leader-fenced history recovery ingress. Defaults to enqueuePrimary for
   * backward compatibility with single-replica callers and tests. */
  enqueuePrimaryRecovery?: (input: {
    eventId: string;
    eventType?: DurableLarkMessageEventType;
    partitionKey: string;
    data: unknown;
    orderingKey?: string;
    authoritativeRecall?: true;
  }) => Promise<unknown>;
  /** 补收要扫的群：最近用过机器人的群。不给，或 env 把范围设成 `all`，就列全部群。 */
  listPrimaryRecoveryChats?: () => Promise<ChatBrief[]>;
  enqueuePrimaryControl?: (input: {
    eventId: string;
    partitionKey: string;
    data: unknown;
  }) => Promise<unknown>;
  /** Persist a recall before ACK so another replica cannot retain recalled
   * group-context text after an owner move. */
  persistPrimaryGroupContextRecall?: (input: {
    larkAppId: string;
    chatId: string;
    messageId: string;
    deletedAt: number;
  }) => Promise<void>;
  /** Hydrate the local projection from the shared recall log before composing
   * group background on a replica that may not have received the WS event. */
  readPrimaryGroupContextRecalls?: (input: {
    larkAppId: string;
    chatId: string;
  }) => Promise<Array<{ messageId: string; deletedAt: number }>>;
  /** Optional hook after an authoritative recall tombstone is recorded, used
   *  to cancel/roll back the recalled message's session turn. Best-effort and
   *  isolated: failures never affect recall handling itself. */
  onMessageRecalled?: (input: {
    larkAppId: string;
    chatId: string;
    messageId: string;
    recallType?: string;
    recallTime?: number;
  }) => Promise<void> | void;
  /** ACK 前的同步权限/生命周期预检；consumer 仍会在副作用前再次验证。 */
  authorizePrimaryControl?: (data: unknown) => boolean | Promise<boolean>;
  /** Read a quickly completed busy-close result before the synchronous ACK so
   *  the operator gets a warning toast instead of a separate notice message. */
  busyCloseToastPrimaryControl?: (operationId: string, waitMs: number) => Promise<string | undefined>;
  /** Rendered only after a new durable control event is inserted. */
  pendingPrimaryControlCard?: (
    data: unknown,
  ) => Record<string, unknown> | undefined | Promise<Record<string, unknown> | undefined>;
  /**
   * Primary consumer 在执行本地会话副作用前回读权威 Session。若权威 active
   * Session 属于另一副本，本副本必须先经过 takeOverPrimarySession 的分布式
   * owner fence；不能直接冷启替换它。
   */
  readPrimarySession?: (sessionKey: string) => Promise<Session | undefined>;
  /**
   * Primary-only failover seam. The callback must acquire a fresh canonical
   * Session owner epoch before it materializes the active runtime locally.
   * Returning without installing that exact Session keeps the route fenced.
   */
  takeOverPrimarySession?: (
    sessionKey: string,
    canonical: Session,
  ) => Promise<Session | { kind: 'retry'; reason: string } | undefined>;
  /** Test seam; production defaults to a 2s post-ready REST quiet period. */
  primaryRecoverySettleMs?: number;
  /** Keyless credential for WS. Production passes this from BotConfig; fallback reads registry. */
  clientAssertion?: LarkClientAssertionConfig;
}

interface PrimaryProcessContext {
  message: DurableLarkMessageClaim;
  context: DurableLarkCanonicalHandlerContext;
  dispatchScreenedListener?: () => Promise<DurableLarkCanonicalHandlerResult>;
}

/**
 * Max time a topic mention-free reply waits for a just-flushed forward seed's
 * root session registration before settling with the ordinary @ gate. Bounds
 * chat-ingress head-of-line blocking when a seed handler hangs; on timeout the
 * reply keeps today's drop semantics rather than relaxing without ownership.
 */
const SEED_BIRTH_RECHECK_TIMEOUT_MS = 5_000;

/** Build routing once. In primary mode every replica connects WS; the
 * application lease elects only the replica that performs history recovery. */
export function createLarkEventDispatcherRuntime(
  larkAppId: string,
  larkAppSecret: string,
  handlers: EventHandlers,
  brand: Brand = 'feishu',
  durableInboxShadow?: DurableInboxStore,
  runtimeOptions: LarkEventDispatcherRuntimeOptions = {},
): LarkEventDispatcherRuntime {
  const forwardFollowups = new ForwardFollowupBuffer<PendingForwardTopicPayload>(
    config.daemon.forwardFollowupWaitMs,
    err => logger.error(`Error flushing delayed topic seed: ${err}`),
  );
  // Barrier that resolves once restoreActiveSessions() completes. Flushes wait
  // on it so isSessionOwner reads the populated activeSessions map. If the app
  // was already marked ready (e.g. tests or a restart within the same process),
  // resolve immediately.
  let sessionsRestored = sessionsReadyApps.has(larkAppId);
  // Per-anchor tails stay visible after sessionsReady resolves until the
  // corresponding flush has finished. A Set cleared by markReady cannot cover
  // a message that is still crossing its own async routing awaits.
  const startupDeferredAnchors = new Map<string, Promise<void>>();
  let resolveSessionsReady!: () => void;
  const sessionsReady = new Promise<void>(resolve => {
    resolveSessionsReady = () => {
      sessionsRestored = true;
      resolve();
    };
  });
  if (sessionsRestored) resolveSessionsReady();
  sessionsReadyBarriers.set(larkAppId, { promise: sessionsReady, resolve: resolveSessionsReady });
  const seedEnqueueTails = new Map<string, Promise<void>>();
  const bypassesSeedEnqueue = (payload: PendingForwardTopicPayload): boolean =>
    Boolean(payload.ctx.messageListener?.preflight || payload.ctx.crossChatThreadFollowUp);
  const reserveSeedEnqueue = (anchor: string) => {
    const previous = seedEnqueueTails.get(anchor);
    let release!: () => void;
    const joined = new Promise<void>(resolve => { release = resolve; });
    const tail = previous ? previous.then(() => joined) : joined;
    seedEnqueueTails.set(anchor, tail);
    void tail.then(() => {
      if (seedEnqueueTails.get(anchor) === tail) seedEnqueueTails.delete(anchor);
    });
    return { previous, release };
  };
  const dispatchHumanMessage = async (
    payload: PendingForwardTopicPayload,
    flushingSeed = false,
    previousBirth?: Promise<void>,
    reservation?: ReturnType<typeof reserveSeedEnqueue>,
  ): Promise<void> => {
    // capMs=0: forward-followup dispatch serializes STRICTLY per anchor (wait for
    // prior same-anchor work to fully settle, no 5s cap fallback to concurrent),
    // so a follow-up never races the seed's in-flight session spawn (PR #597
    // durable turn ownership/ordering). The shared helper's other caller (polled
    // message-listener) keeps serializeByAnchor's default cap.
    const anchor = payload.ctx.anchor;
    const previous = reservation ? reservation.previous : seedEnqueueTails.get(anchor);
    if (!reservation && ((!flushingSeed && !previous) || bypassesSeedEnqueue(payload))) {
      return dispatchHumanMessageViaHandlers(larkAppId, handlers, payload, 0);
    }

    // Reserve a place before any hook can yield. A parked or consumed
    // message can finish early, but must not let a third message pass a
    // still-pending seed. Only the existing serializer waits for handlers.
    // A deferred caller must consume the exact slot reserved alongside its
    // birth marker: re-reading the map here could put it behind a later flush
    // that is itself waiting for this birth, forming a cross-anchor cycle.
    const activeReservation = reservation ?? reserveSeedEnqueue(anchor);
    try {
      // Persisted flushes keep their original birth-to-birth sequencing,
      // but reserve their position *before* waiting on the older birth.
      if (previousBirth) await previousBirth;
      await dispatchHumanMessageViaHandlers(larkAppId, handlers, {
        ...payload,
        seedOrder: { previous: activeReservation.previous, release: activeReservation.release },
      }, 0);
    } finally {
      activeReservation.release();
    }
  };
  const queueStartupDeferredAnchor = (anchor: string, task: () => Promise<void>): Promise<void> => {
    const previous = startupDeferredAnchors.get(anchor) ?? Promise.resolve();
    const run = previous.then(task);
    // A failed flush is logged by its caller but must not cancel later work on
    // this anchor. Keep a resolved-on-failure tail solely for FIFO sequencing.
    const tail = run.catch(() => undefined);
    startupDeferredAnchors.set(anchor, tail);
    void tail.then(() => {
      if (startupDeferredAnchors.get(anchor) === tail) startupDeferredAnchors.delete(anchor);
    });
    return run;
  };
  /**
   * In-flight seed births keyed by canonical anchor (#6123). Every seed flush
   * (grace-timer, startup restore, paired/stale rescue) is tracked from call
   * start until its full canonical dispatch settles. The stored tail never
   * rejects and removes itself on settlement, including failure, so a crashed
   * or failed flush cannot leave a permanent marker. A topic reply in the
   * delete-before-registration window waits on this tail and re-checks
   * isSessionOwner before the @ gate decides.
   */
  const seedBirthTails = new Map<string, Promise<void>>();
  const trackSeedBirthRun = (anchor: string, run: Promise<void>): Promise<void> => {
    const previous = seedBirthTails.get(anchor) ?? Promise.resolve();
    const tail = Promise.all([previous, run.then(() => undefined, () => undefined)]).then(() => undefined);
    seedBirthTails.set(anchor, tail);
    void tail.then(() => {
      if (seedBirthTails.get(anchor) === tail) seedBirthTails.delete(anchor);
    });
    return run;
  };
  const dispatchPersistedForwardFollowup = (
    seedMessageId: string,
    payload: PendingForwardTopicPayload,
  ): Promise<void> => {
    const anchor = payload.ctx.anchor;
    // Track the whole birth under the canonical anchor synchronously so the
    // marker exists by the time a same-root reply reaches the @ gate (#6123).
    const previousBirth = seedBirthTails.get(anchor);
    // Keep birth and enqueue registration on the same per-anchor timeline even
    // when the actual dispatch waits behind startup work on another anchor.
    const reservation = bypassesSeedEnqueue(payload) ? undefined : reserveSeedEnqueue(anchor);
    // Wait for activeSessions to be rehydrated before checking ownership, so a
    // thread reply isn't misrouted to handleNewTopic during daemon startup.
    const dispatch = async () => {
      if (!sessionsRestored) await sessionsReady;
      try {
        await dispatchHumanMessage(payload, true, previousBirth, reservation);
      } catch (err) {
        // A missing-directory refusal is terminal for this delivery, but the
        // recovery card/notice is asynchronous. Retire the durable seed only
        // after that publication confirms delivery. Failure, an absent promise,
        // or timeout keeps the seed for the next restart: a duplicate recovery
        // card is safe, whereas deleting first can lose both message and notice.
        const { waitForMissingWorkingDirRecoveryPublication } = await import('../../core/working-dir-recovery.js');
        if (await waitForMissingWorkingDirRecoveryPublication(err)) {
          logger.warn(
            `[forward-followup] retiring persisted seed=${seedMessageId.substring(0, 12)} `
            + 'after terminal missing-working-dir refusal (recovery notice published)',
          );
          removeForwardFollowup(larkAppId, seedMessageId);
          return;
        }
        throw err;
      }
      removeForwardFollowup(larkAppId, seedMessageId);
    };
    // Register synchronously, before the first await. Join an existing tail even
    // when readiness was published while this message was crossing other awaits.
    const run = !sessionsRestored || startupDeferredAnchors.has(anchor)
      ? queueStartupDeferredAnchor(anchor, dispatch)
      : dispatch();
    return trackSeedBirthRun(anchor, run);
  };
  // Load persisted seeds into the buffer immediately so root-linked
  // clarifications can pair with them while the WS is already receiving
  // events. Flushes (timer expiry or immediate) wait on sessionsReady above.
  const restoredForwardFollowups = listForwardFollowups<PendingForwardTopicPayload>(larkAppId);
  if (runtimeOptions.enqueuePrimary && restoredForwardFollowups.length > 0) {
    throw new Error('durable primary cannot start with pending legacy forward-followup seeds');
  }
  for (const record of restoredForwardFollowups) {
    const senderOpenId = record.payload?.data?.sender?.sender_id?.open_id as string | undefined;
    const chatId = record.payload?.ctx?.chatId;
    if (!senderOpenId || !chatId || !record.payload?.ctx?.anchor) {
      removeForwardFollowup(larkAppId, record.messageId);
      continue;
    }
    const flush = (payload: PendingForwardTopicPayload) =>
      dispatchPersistedForwardFollowup(record.messageId, payload);
    const remainingMs = record.dueAt - Date.now();
    const isUnpairedSeed = !record.payload.ctx.forwardSeedData;
    // Startup restore precedes signed-default hydration; cold cache is
    // deliberately fail-closed until the next authorized human message.
    const delayStillEnabled = record.payload.forwardKind === 'chat-forward'
      ? resolveChatForwardFollowupWaitMs(config.daemon.forwardFollowupWaitMs) > 0
      : (usesForwardFollowupDelay(resolveGroupMentionMode(larkAppId, chatId))
        || record.payload.autoTopicSeed === true);  // auto-start seeds are held under any mode (#3784)
    if (isUnpairedSeed && delayStillEnabled && remainingMs > 0 && forwardFollowups.hold({
      larkAppId,
      chatId,
      senderOpenId,
      messageId: record.messageId,
      payload: record.payload,
      flush,
    }, remainingMs)) {
      logger.info(`[forward-followup] restored pending seed=${record.messageId.substring(0, 12)} remaining=${remainingMs}ms`);
    } else {
      void flush(record.payload).catch(err => logger.error(`Error restoring delayed topic seed: ${err}`));
    }
  }
  const seedRoutingGates = new Map<string, { ready: Promise<void>; complete: () => void }>();
  const waitForSeedRoutingGate = async (messageId: string): Promise<void> => {
    const gate = seedRoutingGates.get(messageId);
    if (!gate) return;
    const timeoutMs = Math.max(1, config.daemon.forwardFollowupWaitMs);
    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([
      gate.ready.then(() => 'ready' as const),
      new Promise<'timeout'>(resolve => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (outcome === 'timeout') {
      logger.warn(
        `[forward-followup] seed routing gate timed out after ${timeoutMs}ms `
        + `for root=${messageId.substring(0, 12)}; continuing without pairing`,
      );
    }
  };
  const registerSeedRoutingGate = (messageId: string) => {
    let resolveReady!: () => void;
    const ready = new Promise<void>(resolve => { resolveReady = resolve; });
    let completed = false;
    const gate = {
      ready,
      complete: () => {
        if (completed) return;
        completed = true;
        resolveReady();
        setTimeout(() => {
          if (seedRoutingGates.get(messageId) === gate) seedRoutingGates.delete(messageId);
        }, config.daemon.forwardFollowupWaitMs);
      },
    };
    seedRoutingGates.set(messageId, gate);
    return gate;
  };
  /**
   * #6123: bounded wait for a forwarded seed whose canonical flush is still
   * settling (root session registration has not completed). The birth tail
   * covers the whole dispatch, so once it resolves `isSessionOwner` reflects
   * the seed's registration (or its failure). No in-flight birth → returns
   * immediately; callers must still re-check ownership and must never relax a
   * topic reply on this path alone.
   */
  const waitForInFlightSeedFlush = async (anchor: string): Promise<void> => {
    const birth = seedBirthTails.get(anchor);
    if (!birth) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        birth,
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, SEED_BIRTH_RECHECK_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const releaseBotRoundAdmittedTurnAndDrain = (triggerMessageId: string): void => {
    try {
      const released = releaseBotRoundAdmittedTurnIfTracked(config.session.dataDir, {
        appId: larkAppId,
        triggerMessageId,
      });
      if (released.released && released.hasDeferredInFlight && released.chatId && released.topicKey && released.peerKey) {
        void Promise.resolve(handlers.onBotRoundBucketReleased?.({
          appId: larkAppId,
          chatId: released.chatId,
          topicKey: released.topicKey,
          peerKey: released.peerKey,
        })).catch(err => logger.warn(`[bot-round:${larkAppId}] deferred burst drain failed: ${err}`));
      }
    } catch (err) {
      logger.warn(`[bot-round:${larkAppId}] release admitted turn failed: ${err}`);
    }
  };

  const primaryResult = (
    ctx: RoutingContext,
    primary: PrimaryProcessContext,
  ): DurableLarkCanonicalHandlerResult => {
    const retryReason = ctx.ingressAdmission?.retryReason?.trim();
    if (retryReason) {
      const progressToken = ctx.ingressAdmission?.retryProgressToken;
      return { kind: 'retry', reason: retryReason, ...(progressToken ? { progressToken } : {}) };
    }
    if (!ctx.ingressAdmission?.admitted) {
      return { kind: 'ignored', reason: 'canonical handler completed without task admission' };
    }
    const session = handlers.resolveDurableSession?.(ctx);
    if (!session) {
      throw new Error(`durable canonical Session is unavailable for ${primary.message.eventId}`);
    }
    return { kind: 'admitted', session };
  };

  const preparePrimaryRoutingContext = (
    ctx: RoutingContext,
    primary: PrimaryProcessContext,
  ): void => {
    ctx.ingressAdmission ??= { admitted: false };
    recordDurableAdmissionReceipt(ctx, primary.context.claim.event.createdAt);
    ctx.durablePrimaryDispatch = {
      attempt: primary.context.claim.attempts,
      signal: primary.context.signal,
    };
    if (typeof primary.context.queuePostAdmissionOutput === 'function') {
      ctx.queuePostAdmissionOutput = primary.context.queuePostAdmissionOutput;
    }
    if (typeof primary.context.queuePostAdmissionControl === 'function') {
      ctx.queuePostAdmissionControl = primary.context.queuePostAdmissionControl;
    }
    if (typeof primary.context.checkpointPreAdmissionSession === 'function') {
      ctx.checkpointPreAdmissionSession = primary.context.checkpointPreAdmissionSession;
    }
    if (primary.context.admissionEvidence) {
      ctx.durablePrimaryDispatch.admissionEvidence = primary.context.admissionEvidence;
    }
    if (runtimeOptions.readPrimarySession) {
      ctx.readPrimarySession = runtimeOptions.readPrimarySession;
    }
  };

  const dispatchPrimaryMessage = async (
    payload: PendingForwardTopicPayload,
    primary: PrimaryProcessContext,
  ): Promise<DurableLarkCanonicalHandlerResult | void> => {
    preparePrimaryRoutingContext(payload.ctx, primary);
    const dispatch = async () => {
      await dispatchHumanMessage(payload);
      return primaryResult(payload.ctx, primary);
    };
    if (payload.ctx.messageListener?.preflight) {
      // Let other independently claimed topic rows use the chat's local
      // routing queue while the owning Inbox handler awaits this dispatch.
      primary.dispatchScreenedListener = dispatch;
      return;
    }
    return dispatch();
  };

  const assertPrimaryRouteOwner = async (
    ctx: RoutingContext,
    primary: PrimaryProcessContext | undefined,
  ): Promise<'none' | 'owned' | 'retry'> => {
    if (!primary || !runtimeOptions.readPrimarySession) return 'none';
    const anchor = ctx.runtimeRoutingAnchor ?? ctx.anchor;
    const canonicalKey = sessionKey(anchor, larkAppId);
    const canonical = await runtimeOptions.readPrimarySession(canonicalKey);
    if (!canonical || canonical.status !== 'active') return 'none';
    let local = handlers.resolveDurableSession?.(ctx);
    if (runtimeOptions.takeOverPrimarySession) {
      const takeover = await runtimeOptions.takeOverPrimarySession(canonicalKey, canonical);
      if (takeover && 'kind' in takeover && takeover.kind === 'retry') {
        ctx.ingressAdmission ??= { admitted: false };
        ctx.ingressAdmission.retryReason = takeover.reason;
        return 'retry';
      }
      local = handlers.resolveDurableSession?.(ctx);
      if (local?.sessionId === canonical.sessionId && local.status === 'active') return 'owned';
    }
    if (local?.sessionId === canonical.sessionId && local.status === 'active') return 'owned';
    throw new Error(
      `durable primary active canonical Session is owned by another replica: ${canonicalKey}`,
    );
  };

  /**
   * Whether a substitute classifier `ignore` must be rejected because a session
   * already owns the route. The synchronous local probes (`ownsSession` /
   * `handlers.isSessionOwner`) only see this replica's activeSessions; in
   * durable-primary / multi-replica deployments the canonical active session can
   * live on another replica, and `assertPrimaryRouteOwner` (which enforces
   * that ownership, with retry/takeover/throw) runs only AFTER the
   * classification block. For non-standalone-thank-you messages we therefore
   * consult the canonical session store here: a remote active owner makes the
   * ignore ineligible so the message falls through to the owner assertion
   * instead of being silently swallowed. Context-free standalone thanks keep
   * their suppression semantics (they need no session work).
   */
  const substituteIgnoreBlockedByCanonicalOwner = async (
    primary: PrimaryProcessContext | undefined,
    anchor: string,
    localOwner: boolean,
    standaloneThanks: boolean,
  ): Promise<boolean> => {
    if (standaloneThanks) return false;
    if (localOwner) return true;
    if (!primary || !runtimeOptions.readPrimarySession) return false;
    const canonicalKey = sessionKey(anchor, larkAppId);
    const canonical = await runtimeOptions.readPrimarySession(canonicalKey);
    return Boolean(canonical && canonical.status === 'active');
  };

  const dispatchPrivateConsultation = async (
    data: any,
    binding: OncallPrivateIntake,
    primary: PrimaryProcessContext | undefined,
    beforeDispatch: () => void,
  ): Promise<DurableLarkCanonicalHandlerResult | void> => {
    const ctx: RoutingContext = {
      ...hostedRoutingTurnSource(),
      larkAppId, chatId: binding.chatId, chatType: 'p2p', scope: 'thread', anchor: binding.rootMessageId,
      messageId: data.message.message_id, oncallPrivateIntake: binding,
    };
    let ownsSession = false;
    if (primary) {
      preparePrimaryRoutingContext(ctx, primary);
      const owner = await assertPrimaryRouteOwner(ctx, primary);
      if (owner === 'retry') return primaryResult(ctx, primary);
      ownsSession = owner === 'owned';
    }
    await dispatchHumanMessageViaHandlers(larkAppId, handlers, { data, ctx, ownsSession, beforeDispatch }, 0);
    if (primary) return primaryResult(ctx, primary);
  };

  const ignoredUnsupportedPrimarySideEffect = (
    feature: string,
  ): DurableLarkCanonicalHandlerResult => ({
    kind: 'ignored',
    reason: `durable primary suppressed unsupported ${feature}`,
  });

  const isUnsupportedPrimarySessionlessCommand = (
    message: any,
    senderOpenId: string | undefined,
  ): boolean => {
    const rawText = extractMessageTextForRouting(message);
    if (!rawText) return false;
    const text = stripLeadingMentions(rawText.trim(), message?.mentions ?? []);
    if (/^\/introduce(?:\s|$)/i.test(text)) return true;
    const match = /^\/(reply-mode|tabs?|mention-mode|secretary|assistant|substitute|grant|revoke|invite)(?:\s|$)/i.exec(text);
    if (!match) return false;
    const command = match[1]!.toLowerCase();
    if (message.chat_type !== 'p2p' && !isBotMentioned(larkAppId, message, senderOpenId)) {
      return false;
    }
    if ((command === 'grant' || command === 'revoke')
        && isGrantTargetOnly(message, getBotOpenId(larkAppId), larkAppId)) {
      return false;
    }
    if (command === 'invite'
        && isCommandTargetOnly(message, getBotOpenId(larkAppId), /\/invite\b/i, larkAppId)) {
      return false;
    }
    return true;
  };

  function internalTaskIngress(data: any): Promise<Awaited<ReturnType<InternalTaskIngressHandler>> | undefined> | undefined {
    if (!handlers.handleInternalTaskMessage) return undefined;
    const message = data?.message;
    if (!handlers.internalTaskIngressChatId || message?.chat_id !== handlers.internalTaskIngressChatId
      || !['app', 'bot'].includes(data?.sender?.sender_type)) return undefined;
    const sender = data?.sender;
    const providerInput = {
      receiverAppId: larkAppId, messageId: message.message_id,
      chatId: message.chat_id, rootId: message.root_id || message.message_id,
      sender: { type: sender?.sender_type, appId: sender?.sender_id?.app_id,
        openId: sender?.sender_id?.open_id, unionId: sender?.sender_id?.union_id },
    };
    if (message.message_type === 'interactive' || message.message_type === 'nonsupport') {
      const card = readInternalTaskCard(message.content);
      if (card.kind === 'ordinary') return undefined;
      const consumed = { kind: 'consumed' as const };
      const handle = handlers.handleInternalTaskMessage;
      if (!handlers.isInternalTaskArtifactPeer?.(providerInput)) {
        // A reserved layout ID alone cannot claim another app's card.
        // Keep complete protocol envelopes out of chat even from unknown apps.
        return card.kind === 'protocol' ? Promise.resolve(consumed) : undefined;
      }
      if (card.kind === 'consume') return Promise.resolve(consumed);
      if (card.kind === 'protocol') return handle({ text: card.text, ...providerInput });
      // Both live events and history can carry only a placeholder. Fetch the
      // exact peer message before ordinary capture, including on durable retry.
      return (async () => {
        const retry = { kind: 'retry' as const, reason: 'internal card detail unavailable' };
        try {
          const detail = await getMessageDetail(larkAppId, providerInput.messageId, { userCardContent: true, timeoutMs: 5000 });
          const item = detail?.items?.length === 1 ? detail.items[0] : undefined;
          if (!item || item.message_id !== providerInput.messageId) return retry;
          if (item.deleted || item.chat_id !== providerInput.chatId
            || (item.root_id || item.message_id) !== providerInput.rootId) return consumed;
          if (item.msg_type !== 'interactive') return undefined;
          const resolved = readInternalTaskCard(item.body?.content, true);
          if (resolved.kind === 'ordinary') return undefined;
          if (resolved.kind === 'unresolved') return retry;
          if (resolved.kind !== 'protocol' || item.deleted !== false
            || !['bot', 'app'].includes(item.sender?.sender_type)) return consumed;
          const source = { ...providerInput, sender: { ...providerInput.sender, appId: item.sender.id } };
          if (!item.sender.id || (providerInput.sender.appId && item.sender.id !== providerInput.sender.appId)
            || !handlers.isInternalTaskArtifactPeer?.(source)) return consumed;
          return handle({ ...source, text: resolved.text });
        } catch { return retry; }
      })();
    }
    if (['image', 'file', 'audio', 'media'].includes(message.message_type)
      && handlers.isInternalTaskArtifactPeer?.(providerInput) === true) {
      // Artifact manifests arrive in durable envelopes. Attachment bytes remain
      // on Lark and are read through the receiver's own authorized bot identity.
      return Promise.resolve({ kind: 'consumed' as const });
    }
    if (isUnsupportedInternalTaskWire(message)) {
      logger.warn('[internal-task] unsupported protocol wire quarantined');
      return Promise.resolve({ kind: 'consumed' as const });
    }
    const text = extractInternalTaskProtocolText(message);
    if (text === undefined) return undefined;
    return handlers.handleInternalTaskMessage({ text, ...providerInput });
  }

  async function processMessageEvent(
    data: any,
    seedRoutingGate?: { ready: Promise<void>; complete: () => void },
    primary?: PrimaryProcessContext,
    source?: 'edit' | 'reverify',
    internalChecked = false,
    awaitBotDispatch = false,
    botRoundReplayOut?: { outcome?: BotRoundReplayOutcome },
    precheckedLateRecall?: LateInboundRecallCheckResult,
  ): Promise<DurableLarkCanonicalHandlerResult | void> {
    const classifyRoundGuardNonAdmitForReplay = (outcome: BotRoundGuardOutcome | undefined): BotRoundReplayOutcome => {
      if (!outcome) return { kind: 'retry', reason: 'bot_round_guard_outcome_unknown' };
      if (
        outcome.kind === 'retry'
        || outcome.reason === 'bot_round_storage_unavailable'
        || outcome.reason === 'bot_round_storage_corrupt'
        || outcome.reason === 'bot_round_confirm_queue_full'
        || outcome.reason === 'bot_round_in_flight_queue_full'
      ) {
        return { kind: 'retry', reason: outcome.reason };
      }
      return { kind: 'invalidated', reason: outcome.reason };
    };
    const setReplayOutcome = (outcome: BotRoundReplayOutcome): void => {
      if (botRoundReplayOut) botRoundReplayOut.outcome = outcome;
    };
    let pairedForwardSeed: ForwardFollowupSeed<PendingForwardTopicPayload> | undefined;
    let pairedForwardSeedDispatched = false;
    let stalePendingSeed: ForwardFollowupSeed<PendingForwardTopicPayload> | undefined;
    let stalePendingSeedDispatched = false;
    let personalDedupClaim: PersonalSubstituteMessageDedupClaim | undefined;
    let personalDedupClaimHandedOff = false;
    let processMessageFailed = false;
    let confirmedLateRecalled = false;
    let lateRecallResolvedAlive = false;
    let deferredObservationsPending = false;
    let resolveLateRecallBeforeFailureFlush:
      | ((stage: string) => Promise<boolean>)
      | undefined;
    const deferredInboundObservations: Array<() => void> = [];
    const flushDeferredInboundObservations = () => {
      if (confirmedLateRecalled || primary?.context.signal.aborted) {
        deferredInboundObservations.length = 0;
        return;
      }
      // A standalone failure is swallowed after the WS event has been ACKed.
      // Do not drop observations until a late-message readback has resolved the
      // recall question; fail-open when that verification cannot complete.
      if (processMessageFailed && !lateRecallResolvedAlive) {
        deferredInboundObservations.length = 0;
        return;
      }
      while (deferredInboundObservations.length > 0) {
        const fn = deferredInboundObservations.shift()!;
        fn();
      }
    };
    try {
      data = normalizeInboundTextEvent(redactProtectedLarkEvent(data, config.session.dataDir));
      let message = data.message;
      const sender = data.sender;
      if (!message) {
        setReplayOutcome({ kind: 'invalidated', reason: 'missing_message' });
        return;
      }
      const inboundMsgId = typeof message.message_id === 'string' ? message.message_id : '';
      const inboundChatId = typeof message.chat_id === 'string' ? message.chat_id : '';
      const inboundTenantKey = extractEventTenantKey(data);
      const inboundDomainScope = recallDomainScope(larkAppId);
      const payloadMarkedDeleted = isMessagePayloadMarkedDeleted(message);
      if (payloadMarkedDeleted || isRecentlyRecalledLocally(larkAppId, inboundMsgId, inboundChatId, inboundTenantKey, inboundDomainScope)) {
        confirmedLateRecalled = true;
        const deletedMsgId = inboundMsgId;
        const deletedChatId = inboundChatId;
        const deletedChatType = message.chat_type === 'p2p' ? 'p2p' : 'group';
        if (payloadMarkedDeleted && deletedMsgId) {
          rememberLocallyRecalledMessage(larkAppId, deletedMsgId, deletedChatId, inboundTenantKey, inboundDomainScope);
        }
        logger.info(
          `[late-recall:${larkAppId}] skipping message already ${payloadMarkedDeleted ? 'marked' : 'known'} recalled/deleted `
          + `msg=${deletedMsgId.substring(0, 12)} chat=${deletedChatId.substring(0, 12)}`,
        );
        if (deletedMsgId) {
          threadPositionCache.markMessageRecalled(larkAppId, deletedMsgId);
          observeSessionHistoryLive({
            kind: 'recall',
            larkAppId,
            messageId: deletedMsgId,
            ...(deletedChatId ? { chatId: deletedChatId } : {}),
          });
        }
        if (deletedChatType === 'group' && deletedChatId && deletedMsgId && isGroupContextEnabled(larkAppId, deletedChatId)) {
          const cachedInGroupContext = hasCachedGroupContextMessage(larkAppId, deletedChatId, deletedMsgId);
          const blockedByMultiUser = !cachedInGroupContext
            && assistantMultiUserGroupsOff(larkAppId)
            && await (primary
              ? assistantGroupIsMultiUser(larkAppId, deletedChatId)
              : assistantGroupIsMultiUser(larkAppId, deletedChatId).catch(() => true));
          if (!blockedByMultiUser) {
            primary?.context.signal.throwIfAborted();
            if (primary && runtimeOptions.persistPrimaryGroupContextRecall) {
              await runtimeOptions.persistPrimaryGroupContextRecall({
                larkAppId,
                chatId: deletedChatId,
                messageId: deletedMsgId,
                deletedAt: Date.now(),
              });
              primary.context.signal.throwIfAborted();
            }
            ingestGroupContextRecall(larkAppId, { chatId: deletedChatId, messageId: deletedMsgId });
          }
        }
        setReplayOutcome({ kind: 'invalidated', reason: 'late_message_recalled' });
        return primary ? { kind: 'ignored', reason: 'late_message_recalled' } : undefined;
      }
      const pendingInternal = internalChecked ? undefined : internalTaskIngress(data);
      const result = pendingInternal && await pendingInternal;
      if (result) {
        if (result.kind === 'retry') {
          if (primary) return result;
          throw new Error(`internal task ingress retry: ${result.reason}`);
        }
        return primary ? { kind: 'ignored', reason: 'internal task protocol consumed' } : undefined;
      }

      // Close the open_id startup race: probeBotOpenId is fire-and-forget at
      // startup, so an @ arriving in that window would hit isBotMentioned with
      // an undefined botOpenId and be silently dropped (the WSClient still ACKs
      // it, so Lark never redelivers → the @ is lost). Await the deduped probe
      // so the @ is recognized. Best-effort: on probe failure we degrade to the
      // prior behavior (the periodic heartbeat retries the probe).
      await ensureBotOpenId(larkAppId).catch(() => { /* degrade; heartbeat retries */ });
      // Probe failed: every @ below is judged "not mentioned" and dropped at
      // DEBUG. Leave one WARN per affected human group message instead.
      if (!getBot(larkAppId).botOpenId && sender?.sender_type !== 'app' && sender?.sender_type !== 'bot') {
        reportMentionDrop({
          larkAppId, botOpenId: undefined, message, reason: 'open_id_unknown',
          senderOpenId: sender?.sender_id?.open_id,
        });
      }

      // Recovery rows intentionally persist the list endpoint's transport-stable
      // card body. Best-effort resolve the full card before any listener/@
      // routing consumes that snapshot; direct mentions were already hydrated
      // before enqueue, so a later content lookup failure cannot erase the task.
      if (data.__durableRecovery?.source === 'lark-history') {
        await resolveNonsupportMessage(data, larkAppId);
        data = redactProtectedLarkEvent(data, config.session.dataDir);
        message = data.message;
      }

      // Learn other bots' open_ids from @mentions in this event.
      // Lark open_id is per-app: these IDs are correct for our app context.
      if (message.mentions?.length > 0) {
        updateBotOpenIdCrossRef(config.session.dataDir, larkAppId, message.mentions);
        // Learn our OWN union_id from any @ of ourselves: Lark stamps every
        // mention with the target's union_id, and mention-driven delivery
        // works even where the self-message echo never arrives（无 receive-all
        // scope 的应用收不到自己发的消息；bot-only 大厅实测完全不推事件）。
        if (recordBotUnionIdFromMentions(config.session.dataDir, larkAppId, getBot(larkAppId).botOpenId, message.mentions)) {
          logger.info(`[${larkAppId}] learned own bot union_id from @mention`);
        }
      }

      const chatId = message.chat_id;
      const chatType = (message.chat_type === 'p2p' ? 'p2p' : 'group') as 'group' | 'p2p';
      const messageId = message.message_id;
      if (isPersonalReplyEcho(larkAppId, message, sender)) return;
      // Active Bot threads can resume before normal substitute classification.
      // Reserve plugin questions before thread continuation or any WS lease.
      if (chatType === 'group' && sender?.sender_type === 'user'
          && SUBSTITUTE_TRIGGER_MESSAGE_TYPES.has(message.message_type ?? message.msg_type)) {
        const mode = resolveEffectiveSubstituteMode(larkAppId);
        const personal = mode?.personalSubstitute;
        if (personal?.transport === 'platform' && personal.enableGroup !== false && isSubstituteAllowedChat(mode, chatId)) {
          const ownerQuestion = pluginReadsSubstituteGroups(personal) && isOwnerGroupQuestion(larkAppId, mode, message, sender);
          const owner = usesAllInternalGroups(personal) && mode && boundOwner(mode.targets);
          const mentionedQuestion = owner && resolveSubstituteMention(mode, message)?.observedMention?.openId === owner
            && (!requiresPersonalSubstitutePrefix(personal, 'group')
              || matchPersonalSubstitutePrefix(personalGateText(message), effectivePersonalSubstituteSceneTriggerPrefixes(personal, 'group'))?.text);
          if ((ownerQuestion || mentionedQuestion)
              && !messageMentionsBot(message, larkAppId, getBot(larkAppId).botOpenId)) return;
        }
      }
      // Late first-time redelivery guard: only queried on demand after admission
      // (or right before a visible rejection/command side effect), memoized per
      // event so a message pays at most one bounded readback lookup. Already-
      // readback sources (edit, mention-reverify, history recovery) skip it.
      const eligibleForLateRecallCheck = source !== 'edit'
        && source !== 'reverify'
        && data.__durableRecovery?.source !== 'lark-history';
      const deferLateObservations = eligibleForLateRecallCheck
        && !precheckedLateRecall
        && isLateInboundMessageAge(message.create_time ?? message.createTime);
      deferredObservationsPending = deferLateObservations;
      const runOrDeferInboundObservation = (fn: () => void) => {
        if (deferLateObservations && !lateRecallResolvedAlive) {
          deferredInboundObservations.push(fn);
        } else {
          fn();
        }
      };

      const visibleThreadReply = larkThreadReply(message);
      if (visibleThreadReply) {
        runOrDeferInboundObservation(() => {
          rememberVisibleThreadMessage(larkAppId, visibleThreadReply.rootMessageId, messageId);
        });
      }

      let lateRecallCheckPromise: Promise<LateInboundRecallCheckResult> | undefined = precheckedLateRecall
        ? Promise.resolve(precheckedLateRecall)
        : undefined;
      const skipIfLateInboundMessageGone = async (stage: string): Promise<boolean> => {
        if (!eligibleForLateRecallCheck) {
          lateRecallResolvedAlive = true;
          flushDeferredInboundObservations();
          return false;
        }
        let verdict: LateInboundRecallCheckResult;
        if (isRecentlyRecalledLocally(larkAppId, messageId, chatId, inboundTenantKey, inboundDomainScope)) {
          verdict = { gone: true, reason: 'readback_deleted' };
        } else {
          lateRecallCheckPromise ??= checkLateInboundMessageRecalled({
            larkAppId,
            messageId,
            chatId,
            createTime: message.create_time ?? message.createTime,
            signal: primary?.context.signal,
            getMessageDetail,
          });
          verdict = await lateRecallCheckPromise;
          primary?.context.signal.throwIfAborted();
          if (!verdict.gone && isRecentlyRecalledLocally(larkAppId, messageId, chatId, inboundTenantKey, inboundDomainScope)) {
            verdict = { gone: true, reason: 'readback_deleted' };
          }
        }
        if (!verdict.gone) {
          if (verdict.reason === 'timeout' || verdict.reason === 'lookup_failed') {
            logger.debug(
              `[late-recall:${larkAppId}] lookup did not confirm recall (${verdict.reason}`
              + `${verdict.code !== undefined ? ` code=${verdict.code}` : ''}); keeping `
              + `msg=${String(messageId ?? '').substring(0, 12)} stage=${stage}`,
            );
          }
          lateRecallResolvedAlive = true;
          flushDeferredInboundObservations();
          return false;
        }
        confirmedLateRecalled = true;
        if (messageId) {
          rememberLocallyRecalledMessage(larkAppId, messageId, chatId, inboundTenantKey, inboundDomainScope);
        }
        deferredInboundObservations.length = 0;
        logger.info(
          `[late-recall:${larkAppId}] skipping late ${verdict.reason} `
          + `msg=${String(messageId ?? '').substring(0, 12)} chat=${String(chatId ?? '').substring(0, 12)} stage=${stage}`,
        );
        if (messageId) {
          threadPositionCache.markMessageRecalled(larkAppId, messageId);
          observeSessionHistoryLive({
            kind: 'recall',
            larkAppId,
            messageId,
            ...(chatId ? { chatId } : {}),
          });
        }
        if (chatType === 'group' && chatId && messageId && isGroupContextEnabled(larkAppId, chatId)) {
          const cachedInGroupContext = hasCachedGroupContextMessage(larkAppId, chatId, messageId);
          const skipForMultiUser = stage === 'assistant-multi-user-group'
            ? (!cachedInGroupContext && await (primary
                ? assistantGroupIsMultiUser(larkAppId, chatId)
                : assistantGroupIsMultiUser(larkAppId, chatId).catch(() => true)))
            : (!cachedInGroupContext && assistantMultiUserGroupsOff(larkAppId)
              && await (primary
                ? assistantGroupIsMultiUser(larkAppId, chatId)
                : assistantGroupIsMultiUser(larkAppId, chatId).catch(() => true)));
          if (!skipForMultiUser) {
            primary?.context.signal.throwIfAborted();
            if (primary && runtimeOptions.persistPrimaryGroupContextRecall) {
              await runtimeOptions.persistPrimaryGroupContextRecall({
                larkAppId,
                chatId,
                messageId,
                deletedAt: Date.now(),
              });
              primary.context.signal.throwIfAborted();
            }
            ingestGroupContextRecall(larkAppId, { chatId, messageId });
          }
        }
        return true;
      };
      resolveLateRecallBeforeFailureFlush = skipIfLateInboundMessageGone;

      // 个人助理模式且不允许多人群：真人 ≥2 的群里什么都不做（不旁听、不路由、不认领），被真人 @ 时回一句。
      if (chatType === 'group') {
        const st = sender?.sender_type;
        const senderIsBot = st === 'app' || st === 'bot';
        if (
          assistantMultiUserGroupsOff(larkAppId)
          && !senderIsBot
          && isBotMentioned(larkAppId, message, sender?.sender_id?.open_id)
          && await skipIfLateInboundMessageGone('assistant-multi-user-group')
        ) {
          return primary ? { kind: 'ignored', reason: 'late_message_recalled' } : undefined;
        }
        if (await tryHandleAssistantMultiUserGroup(larkAppId, message, sender?.sender_id?.open_id, senderIsBot)) return;
        // 单人群里主人已不在（真人发言者不是主人，或 bot 发言时现查成员没有主人）：按主人退群处理，
        // 之后这条消息按未认领的群走。bot 发言且核对不了 ⇒ 丢弃。
        const { drop, absentOwner } = await assistantSoloGroupOwnerCheck(larkAppId, message, sender?.sender_id?.open_id, senderIsBot);
        if (drop) return;
        if (absentOwner) {
          logger.info(`[assistant-mode:${larkAppId}] owner ${absentOwner.slice(0, 12)}… is not in solo group ${chatId.substring(0, 12)}; treating as left`);
          await handlers.handleChatMemberUserDeleted?.(chatId, [absentOwner], larkAppId);
        }
      }

      const oncallPolicy = getBot(larkAppId).config.oncallGroup;
      const intakeStore = new OncallPrivateIntakeStore(config.session.dataDir);
      const intakeOwner = sender?.sender_id?.open_id as string | undefined;
      if (chatType === 'group') {
        const enabled = oncallPrivateIntakeEnabled(oncallPolicy, chatId);
        // Replayed events retain their original privacy policy after an administrator disables intake.
        if (!enabled && (data.__oncallPrivateGroupIngress === true
          || intakeStore.findDelivery(larkAppId, intakeOwner, messageId))) return;
        if (enabled) {
          const user = intakeOwner;
          if (data.__protectedResultRedacted || sender?.sender_type !== 'user' || !user?.startsWith('ou_') || user === getBot(larkAppId).botOpenId
            || isKnownPeerBot(config.session.dataDir, larkAppId, user)
            || !isBotMentioned(larkAppId, message, user) || isMessageTriggerClaimed(larkAppId, messageId)) return;
          return await serializeByAnchor(privateIntakeDeliveryLane(larkAppId, user), async () => {
            const union = sender?.sender_id?.union_id;
            const stillAuthorized = () => oncallPrivateIntakeEnabled(getBot(larkAppId).config.oncallGroup, chatId)
              && canTalk(larkAppId, chatId, user, undefined, union, 'group');
            const beforeIntakeWrite = () => {
              primary?.context.signal.throwIfAborted();
              if (!stillAuthorized()) throw new Error('Private Oncall authorization changed');
            };
            await bindDefaultOncallBeforeTalk(larkAppId, chatId, chatType);
            if (!stillAuthorized()) return;
            beforeIntakeWrite();
            if (await skipIfLateInboundMessageGone('oncall-private-intake')) {
              if (!primary && messageId) {
                claimMessageOnce(larkAppId, messageId);
                markMessageTriggered(larkAppId, messageId);
              }
              return primary ? { kind: 'ignored', reason: 'late_message_recalled' } : undefined;
            }
            // The binding is local to the daemon. A clustered Inbox could deliver the DM
            // follow-up to a different replica, which cannot distinguish it from ordinary DM.
            if (coordinationModeIsPrimary()) {
              await replyMessage(larkAppId, messageId, '当前部署暂不支持私聊接待，请联系该群管理员。', 'text', true,
                privateIntakeDeliveryId(larkAppId, messageId + '-unavailable'), undefined, { beforeWrite: beforeIntakeWrite });
              return;
            }
            const original = message.message_type === 'post' ? extractListenerMessageText(message)
              : message.message_type === 'text' ? extractMessageTextForRouting(message) : undefined;
            const question = original && stripHeaderMentions(original, message, larkAppId).trim();
            const mentionOnly = isPrivateIntakeMentionOnly(message, larkAppId);
            let forwarded: Awaited<ReturnType<typeof forwardMessageReceipt>> | undefined;
            // Persist the privacy decision before the provider can show the DM to the user.
            let binding = intakeStore.beginDelivery(larkAppId, user, messageId);
            if (!binding) {
              let receipt: Awaited<ReturnType<typeof forwardMessageReceipt>>;
              let uncertainReceipt = false;
              try {
                const uuid = privateIntakeDeliveryId(larkAppId, messageId);
                const deadline = { timeoutMs: 15_000, signal: primary?.context.signal };
                if (!mentionOnly) {
                  forwarded = await forwardMessageReceipt(larkAppId, messageId, { type: 'open_id', id: user }, uuid,
                    { ...deadline, beforeWrite: beforeIntakeWrite });
                  receipt = forwarded;
                } else {
                  receipt = await sendUserMessageReceipt(larkAppId, user, '请回复这条消息，补充你的问题。',
                    'text', uuid, deadline, { beforeWrite: beforeIntakeWrite });
                }
                if (!receipt.chatId && receipt.messageId) {
                  const delivered = await getMessageDetail(larkAppId, receipt.messageId, {
                    timeoutMs: 15_000, signal: primary?.context.signal, userCardContent: false,
                  }).catch(() => undefined);
                  const resolvedChatId = delivered?.items?.find((item: { message_id: string; chat_id?: string }) =>
                    item.message_id === receipt.messageId)?.chat_id;
                  if (resolvedChatId && resolvedChatId !== chatId) receipt.chatId = resolvedChatId;
                }
                if (!receipt.chatId || receipt.chatId === chatId) {
                  // A provider success without a usable private chat receipt is
                  // commit-unknown, never a definite miss. It may already be visible.
                  intakeStore.markDeliveryUncertain({ appId: larkAppId, ownerOpenId: user, groupMessageId: messageId });
                  uncertainReceipt = true;
                  throw new Error('Missing private chat receipt');
                }
              } catch (error) {
                // A definite failure must not leave an owner-wide receipt window
                // swallowing unrelated DM threads. Keep commit-unknown attempts
                // pending: their provider identity may still become available.
                if (uncertainReceipt || classifyStreamingCardPostError(error).mayHaveCommitted) {
                  intakeStore.markDeliveryUncertain({ appId: larkAppId, ownerOpenId: user, groupMessageId: messageId });
                } else {
                  intakeStore.finishDelivery({ appId: larkAppId, ownerOpenId: user, groupMessageId: messageId });
                }
                beforeIntakeWrite();
                await replyMessage(larkAppId, messageId, '暂时无法将这条消息发送到私聊，请联系该群管理员。', 'text', true,
                  privateIntakeDeliveryId(larkAppId, messageId + '-notice'), undefined, { beforeWrite: beforeIntakeWrite }).catch(() => {});
                return;
              }
              binding = intakeStore.record({
                appId: larkAppId, chatId: receipt.chatId, rootMessageId: receipt.messageId, groupChatId: chatId,
                groupMessageId: messageId, ownerOpenId: user, createdAtMs: Date.now(),
              });
            }
            beforeIntakeWrite();
            const { rootMessageId: privateRoot, chatId: dmChatId } = binding;
            const unsupportedCommand = question && (question.startsWith('/') || isTopicHeader(parseTopicHeader(question)));
            if (!mentionOnly && unsupportedCommand) {
              await replyMessage(larkAppId, privateRoot, '私聊接待暂不支持斜杠命令或话题指令，请直接描述问题。', 'text', false,
                privateIntakeDeliveryId(larkAppId, messageId + '-command-notice'), undefined, { beforeWrite: beforeIntakeWrite });
            } else if (!mentionOnly) {
              // Use the delivered copy: attachment keys and mention placeholders are scoped to that message.
              let copy;
              try {
                copy = forwarded?.messageType && forwarded.content
                  ? { msg_type: forwarded.messageType, body: { content: forwarded.content }, mentions: forwarded.mentions }
                  : (await getMessageDetail(larkAppId, privateRoot, {
                      timeoutMs: 15_000, signal: primary?.context.signal, userCardContent: message.message_type !== 'merge_forward',
                    })).items?.find((item: { message_id: string }) => item.message_id === privateRoot);
                if (!copy?.msg_type || !copy.body?.content) throw new Error('无法读取已转发的私聊消息');
              } catch (error) {
                if (primary) throw error; // Durable replay reuses the saved DM receipt.
                await replyMessage(larkAppId, privateRoot, '消息已转到私聊，但机器人暂时无法读取内容。请回复这条消息继续咨询。',
                  'text', false, privateIntakeDeliveryId(larkAppId, messageId + '-read-notice'), undefined, { beforeWrite: beforeIntakeWrite });
                intakeStore.finishDelivery(binding);
                markMessageTriggered(larkAppId, messageId);
                return;
              }
              const result = await dispatchPrivateConsultation({
                sender, message: { message_id: privateRoot, chat_id: dmChatId, chat_type: 'p2p',
                  message_type: copy.msg_type, content: copy.body.content, mentions: copy.mentions, create_time: message.create_time },
              }, binding, primary, beforeIntakeWrite);
              if (primary) {
                if (result?.kind !== 'retry') intakeStore.finishDelivery(binding);
                return result;
              }
            }
            intakeStore.finishDelivery(binding);
            markMessageTriggered(larkAppId, messageId);
          }, 0);
        }
      }
      if (chatType === 'p2p' && (message.root_id || message.parent_id) && sender?.sender_type === 'user' && intakeOwner?.startsWith('ou_')) {
        const binding = findPrivateOncallReply(larkAppId, message);
        if (binding ? intakeStore.isStarting(binding) : intakeStore.awaitingReceipt(larkAppId, intakeOwner, message.create_time)) {
          await serializeByAnchor(privateIntakeDeliveryLane(larkAppId, intakeOwner), async () => {}, 0);
          primary?.context.signal.throwIfAborted();
          const confirmed = findPrivateOncallReply(larkAppId, message);
          if (confirmed && primary && intakeStore.isStarting(confirmed)
            && hasOncallGroupChat(getBot(larkAppId).config.oncallGroup, confirmed.groupChatId)) {
            return { kind: 'retry', reason: 'private Oncall is starting the consultation' };
          }
          if (confirmed === undefined) {
            if (intakeStore.awaitingReceipt(larkAppId, intakeOwner, message.create_time)) {
              if (primary) return { kind: 'retry', reason: 'private Oncall receipt outcome is uncertain' };
              if (await skipIfLateInboundMessageGone('p2p-receipt-unknown')) {
                return primary ? { kind: 'ignored', reason: 'late_message_recalled' } : undefined;
              }
              await replyMessage(larkAppId, messageId, '私聊投递结果待核对，请稍后重试或联系管理员。', 'text', false,
                privateIntakeDeliveryId(larkAppId, messageId + '-receipt-unknown')).catch(() => {});
              return;
            }
            // Once the receipt lane settles without an unresolved delivery, no
            // exact binding means this is an ordinary DM: offer it to host capture.
            if (handlers.captureHumanInput
                && (!handlers.hasPendingHumanInputCapture || handlers.hasPendingHumanInputCapture(data))
                && await skipIfLateInboundMessageGone('private-oncall-capture')) {
              return primary ? { kind: 'ignored', reason: 'late_message_recalled' } : undefined;
            }
            let captured = false;
            try {
              captured = data?.__durableRecovery?.ingressGap !== true && handlers.captureHumanInput?.(data) === true;
            } catch (error) {
              if (!primary || !isInputCaptureTerminalRejection(error)) throw error;
              captured = true;
            }
            if (captured) {
              markMessageTriggered(larkAppId, messageId);
              return primary ? { kind: 'ignored', reason: 'ordinary DM captured after private receipt miss' } : undefined;
            }
            // No capture claimed it; continue through the ordinary DM gates below.
          }
        }
      }

      // 群聊上下文共享：静默旁听写入（group-context-ingest），放在任何 sender 分支 /
      // self return / mention gate 之前，让没被 @ 的消息也进共享记录。它自带开关
      // （默认关）与错误隔离，永不抛出、不推进 seen-message 去重、不启动 worker；
      // 下面的唤醒 / 权限判定完全不受它影响。
      // 编辑事件走 processMessageUpdatedEvent 时已按「确认过的群类型」采集过（或判定不采集），
      // 这里不再二次处理，避免用回落猜测的 chat_type 把查不到群类型的编辑也收进去。
      if (chatType === 'group' && !data.__groupContextHandled) {
        const snapshot = data;
        runOrDeferInboundObservation(() => {
          ingestGroupContextEvent(larkAppId, snapshot);
        });
      }

      // Bot-originated messages — bots historically only post inside threads
      // (their own thread replies). With chat-scope sessions a bot can also
      // post top-level (its first reply in a chat-scope group), so we still
      // route them through `decideRouting` rather than gating on root_id.
      //
      // 飞书在跨 bot 卡片消息场景实测会把发送方标成 sender_type='bot'（不是
      // 文档里写的 'app'），所以这里两个值都接受，否则那条路径会落到下面的
      // user-message 通用分支，绕开 /close self-message 特判、foreign-bot
      // chat-scope gate（isKnownPeerBot）和"Bot-to-bot @mention detected"
      // 日志。
      const senderType = sender?.sender_type;
      const isBotSenderType = senderType === 'app' || senderType === 'bot';
      // 接收端防乒乓：真人在这个话题发的新消息（非历史回放、非合并转发）清零该话题所有发送方计数与提示冷却。
      if (senderType === 'user' && (!data.__durableRecovery || data.__durableRecovery.live === true) && message.message_type !== 'merge_forward') {
        const loopRootId = message.root_id;
        runOrDeferInboundObservation(() => {
          try { BotLoopBreaker.open(config.session.dataDir, larkAppId).humanMessage(chatId, loopRootId); }
          catch (err) { logger.warn(`[bot-loop:${larkAppId}] reset failed: ${err}`); }
        });
      }
      const appTargets = resolveEffectiveSubstituteMode(larkAppId);
      const selfOpenId = getBot(larkAppId).botOpenId;
      if (appTargets?.enabled && appTargets.targets.some(target => target.appId)
          && chatType === 'group'
          && sender?.sender_id?.open_id !== selfOpenId
          && sender?.sender_id?.app_id !== larkAppId
          && SUBSTITUTE_TRIGGER_MESSAGE_TYPES.has(message.message_type ?? message.msg_type)
          && extractMentionIdentities(message).some(mention =>
            mention.openId && !mention.appId && mention.openId !== 'all' && mention.openId !== selfOpenId)
          && needsSubstituteAppLookup(
            larkAppId, appTargets, message,
            isBotMentioned(larkAppId, message, sender?.sender_id?.open_id), isBotSenderType)) {
        message = await resolveSubstituteAppMentions(larkAppId, message);
        data = { ...data, message };
      }

      if (isBotSenderType) {
        const senderOpenId = sender.sender_id?.open_id ?? sender.sender_id?.app_id;
        // When Feishu gave us only an app_id (no open_id), this bot sender's
        // identity is not in the open_id domain the listener filters use, so
        // the matcher must fail closed on open_id-based exclusion. Realtime
        // events normally carry open_id; the app_id fallback is the rare case.
        const senderIdentityUnverified = !sender.sender_id?.open_id && !!sender.sender_id?.app_id;
        const isSelfMessage = senderOpenId === getBot(larkAppId).botOpenId || senderOpenId === larkAppId;
        // Self messages: learn our OWN union_id from the echo first (the only
        // reliable source — see bot-union-ids-store; reported to the platform
        // on heartbeat for the team roster), then only echoed `/close` matters.
        if (isSelfMessage) {
          const selfUnionId = sender.sender_id?.union_id as string | undefined;
          if (selfUnionId && recordBotUnionIdSafely(config.session.dataDir, larkAppId, selfUnionId)) {
            logger.info(`[${larkAppId}] learned own bot union_id from self-message echo`);
          }
          try {
            const body = JSON.parse(message.content ?? '{}');
            if (body.text?.trim() !== '/close') return;
          } catch {
            return;
          }
          if (primary) return ignoredUnsupportedPrimarySideEffect('self-sent /close events');
          if (await skipIfLateInboundMessageGone('self-close')) return;
          const ctx = await decideRouting(larkAppId, message);
          const routedCtx = { ...ctx, chatId, messageId, chatType, larkAppId };
          // Serialize per anchor so back-to-back messages to the same thread
          // (e.g. dispatch's /repo prime + brief kickoff) don't interleave with
          // the first's async session-spawn. See anchor-serializer.ts.
          if (primary) {
            preparePrimaryRoutingContext(routedCtx, primary);
            await serializeByAnchor(ctx.anchor, () => handlers.handleThreadReply(data, routedCtx), 0);
            return primaryResult(routedCtx, primary);
          }
          void serializeByAnchor(ctx.anchor, () => handlers.handleThreadReply(data, routedCtx), 0)
            .catch(err => logger.error(`Error handling message event: ${err}`));
          return;
        }
        // Learn teammate identity from LEGACY federation 拉群 groups (the trust
        // root there): a bot talking in one is a vouched teammate, so capture its
        // tenant-stable union_id — we then honour it as a teammate in ANY chat
        // (see team-bots-store). Platform team groups are excluded: platform bot
        // identity comes from the roster (see learnTeamBotFromGroupMessage).
        // Done BEFORE every routing early-return — including the footer-only
        // card suppression below — so a card that is not routed still teaches
        // the teammate. Cheap + idempotent (review R2 #3).
        const senderUnionId = sender.sender_id?.union_id as string | undefined;
        learnTeamBotFromGroupMessage(config.session.dataDir, chatId, senderUnionId);
        // A reply card's signed footer is informational chrome, not an explicit
        // dispatch. Lark nevertheless turns its <at> into message.mentions[].
        // Drop it before listeners, schedules and topic auto-start can turn that
        // synthetic mention into a new session. Human senders never enter this
        // branch, and a native body mention fails open in the detector.
        if (isBotMentioned(larkAppId, message, senderOpenId) && isFooterOnlyBotCardMention(message)) {
          logger.info(`[${larkAppId}] Ignoring bot card with only a signed reply-footer mention msg=${messageId.substring(0, 12)}`);
          setReplayOutcome({ kind: 'invalidated', reason: 'footer_only_bot_card' });
          return primary ? { kind: 'ignored', reason: 'bot card contains only a reply-footer mention' } : undefined;
        }
        // 机器人大厅：bot 消息只用于身份登记（上面已学 sender union / mentions
        // 自学），绝不当任务路由——平台 bot 会 @ 新 bot 教它 union，不吞掉的话
        // 接收 bot 会把这类消息当任务拉起会话在大厅里回话（实测）。只吞 bot 发送方：
        // 人类经隐藏入口进大厅后 @ bot 仍正常应答。
        if (isPlatformHallChat(config.session.dataDir, chatId)) {
          logger.debug(`[${larkAppId}] hall bot message swallowed after learning (chat=${chatId.substring(0, 12)})`);
          setReplayOutcome({ kind: 'invalidated', reason: 'platform_hall_chat' });
          return;
        }
        // Fail-closed stale replay fence BEFORE listeners, schedules, delegated
        // grants, loop breaker, or round-guard admission: if this message was
        // previously held in bot-round-guard and subsequently invalidated by an
        // authorized local or paired human reset, drop it cleanly without side
        // effects or consuming new-cycle budget (standalone AND durable-primary).
        const isPairResetAuthorizedLive = (reset: PairHumanResetRecord) => isBotRoundHumanAuthorizedOnReceiver({
          appId: reset.targetAppId,
          chatId: reset.chatId,
          humanUnionId: reset.humanUnionId,
          dataDir: config.session.dataDir,
        });
        if (chatType === 'group' && !getSessionGroup(chatId)) {
          const earlyPeerAppId = resolveBotRoundPeerAppId(larkAppId, senderOpenId, sender.sender_id?.app_id, senderUnionId);
          let staleAfterHumanReset = false;
          try {
            staleAfterHumanReset = isBotRoundHeldMessageStaleIfTracked(config.session.dataDir, {
              appId: larkAppId,
              messageId,
              chatId,
              peerAppId: earlyPeerAppId,
              isPairResetAuthorized: isPairResetAuthorizedLive,
            });
          } catch (err) {
            logger.warn(`[bot-round:${larkAppId}] stale replay check failed (fail closed): ${err}`);
            invalidateBotRoundGuardStore(config.session.dataDir);
            const storageReason = isPermanentBotRoundStorageError(err)
              ? 'bot_round_storage_corrupt'
              : 'bot_round_storage_unavailable';
            setReplayOutcome({ kind: 'retry', reason: storageReason });
            return primary
              ? (isPermanentBotRoundStorageError(err)
                ? { kind: 'ignored', reason: 'bot_round_storage_corrupt' }
                : { kind: 'retry', reason: 'bot_round_storage_unavailable' })
              : undefined;
          }
          if (staleAfterHumanReset) {
            logger.info(
              `[bot-round:${larkAppId}] dropped stale replayed bot msg=${messageId.substring(0, 12)} `
              + `after authorized human reset`,
            );
            setReplayOutcome({ kind: 'invalidated', reason: 'bot_round_stale_after_human_reset' });
            return primary
              ? { kind: 'ignored', reason: 'bot_round_stale_after_human_reset' }
              : undefined;
          }
        }
        const botMessageListener = chatType === 'group'
          ? await evaluateMessageListenerWithDocumentTitles({
              bot: getBot(larkAppId),
              chatId,
              message,
              senderOpenId,
              senderTypeRaw: sender?.sender_type,
              senderIdentityUnverified,
              explicitlyMentionedThisBot: isBotMentioned(larkAppId, message, senderOpenId),
            })
          : undefined;
        if (botMessageListener) {
          if (await skipIfLateInboundMessageGone('bot-listener')) {
            setReplayOutcome({ kind: 'invalidated', reason: 'late_message_recalled' });
            return primary ? { kind: 'ignored', reason: 'late_message_recalled' } : undefined;
          }
          logger.info(
            `[message-listener:${larkAppId}] matched bot-sender chat=${chatId.substring(0, 12)} ` +
            `msg=${messageId.substring(0, 12)} sender=${senderOpenId?.substring(0, 12) ?? '-'}`,
          );
          const listenerPayload = listenerRoutingContext({
            data,
            match: botMessageListener,
            chatId,
            messageId,
            chatType,
            larkAppId,
          });
          if (primary) {
            if (botMessageListener.preflight) {
              listenerPayload.ensurePrimaryOwner = () => assertPrimaryRouteOwner(listenerPayload.ctx, primary);
            }
            return await dispatchPrimaryMessage(listenerPayload, primary);
          }
          if (botRoundReplayOut) {
            listenerPayload.ctx.ingressAdmission ??= { admitted: false };
            try {
              await dispatchHumanMessage(listenerPayload);
              if (listenerPayload.ctx.ingressAdmission?.admitted === true) {
                setReplayOutcome({ kind: 'admitted', reason: 'bot_message_listener' });
              } else {
                setReplayOutcome({
                  kind: 'retry',
                  reason: listenerPayload.ctx.ingressAdmission?.retryReason || 'bot_listener_not_admitted',
                });
              }
            } catch (err) {
              setReplayOutcome({ kind: 'retry', reason: err instanceof Error ? err.message : String(err) });
              logger.error(`Error handling bot message listener event: ${err}`);
            }
            return;
          }
          const dispatch = dispatchHumanMessage(listenerPayload)
            .catch(err => logger.error(`Error handling bot message listener event: ${err}`));
          if (!botMessageListener.preflight) await dispatch;
          return;
        }
        const explicitlyMentionedThisBot = isBotMentioned(larkAppId, message, undefined);
        // A bot @ that matches a scheduled task's message trigger fires that
        // task (as its creator) instead of opening a bot-identity turn. Anything
        // the handler does not claim continues below unchanged.
        if (explicitlyMentionedThisBot && chatType === 'group' && handlers.handleScheduleMessageTrigger) {
          if (messageId && isMessageTriggerClaimed(larkAppId, messageId)) {
            logger.debug(`[schedule-message-trigger:${larkAppId}] duplicate dispatch ignored msg=${messageId.substring(0, 12)}`);
            return primary
              ? { kind: 'ignored', reason: 'handed to a message-triggered scheduled task' }
              : undefined;
          }
          if (await skipIfLateInboundMessageGone('bot-schedule-trigger')) {
            setReplayOutcome({ kind: 'invalidated', reason: 'late_message_recalled' });
            return primary ? { kind: 'ignored', reason: 'late_message_recalled' } : undefined;
          }
          let consumed = false;
          try {
            const msgType = message.message_type ?? message.msg_type;
            consumed = await handlers.handleScheduleMessageTrigger({
              larkAppId, chatId, chatType, messageId,
              sender: {
                openId: sender.sender_id?.open_id,
                unionId: senderUnionId,
                appId: sender.sender_id?.app_id,
              },
              content: extractListenerMessageText(message).replace(/@_user_\d+/g, '').replace(/[ \t]+/g, ' ').trim(),
              attachments: typeof message.content === 'string' && msgType
                ? extractResources(msgType, message.content)
                  .map(resource => ({ type: resource.type, key: resource.key, name: resource.name }))
                : [],
            });
          } catch (err) {
            logger.error(`[schedule-message-trigger:${larkAppId}] evaluation failed; ordinary routing kept: ${err}`);
          }
          if (consumed) {
            markMessageTriggered(larkAppId, messageId);
            logger.info(
              `[schedule-message-trigger:${larkAppId}] bot message handed to scheduled task(s) `
              + `chat=${chatId.substring(0, 12)} msg=${messageId.substring(0, 12)}`,
            );
            setReplayOutcome({ kind: 'admitted', reason: 'schedule_message_trigger' });
            return primary
              ? { kind: 'ignored', reason: 'handed to a message-triggered scheduled task' }
              : undefined;
          }
        }
        const substituteDecision = !explicitlyMentionedThisBot && chatType === 'group'
            && resolveSubstituteMention(resolveEffectiveSubstituteMode(larkAppId), message, true)
          ? await decideRoutingWithSource(larkAppId, message, sender?.sender_id?.open_id, primary?.context.chatModeAttempt)
          : undefined;
        const substituteRoute = substituteDecision
          ? await resolveSubstituteMessageRoute({
              larkAppId, message, chatType,
            }, primary?.context.chatModeAttempt)
          : undefined;
        if (substituteRoute?.kind === 'drop') {
          logger.info(
            `[substitute:${larkAppId}] ${substituteRoute.reason} — dropping bot @App ID target message ` +
            `msg=${messageId.substring(0, 12)} chat=${chatId.substring(0, 12)}`,
          );
          setReplayOutcome({ kind: 'invalidated', reason: 'substitute_dropped' });
          return;
        }
        const substituteTrigger = substituteRoute?.kind === 'trigger' ? substituteRoute.trigger : undefined;
        // Direct mentions and configured bot substitutes share sender authorization.
        // Other messages may still opt into new-topic auto-start below.
        //
        // 主动开工 — 场景② (bot sender): 「话题群新话题自动开工」(autoStartOnNewTopic)
        // 覆盖到「其他机器人开的新话题」。人分支在 3271 对非 @ 的话题群新话题种子做
        // 同一判定；bot 消息走本分支，若不在这里补一个等价出口，就会在下面这行 return
        // 掉——所以 bot 开的新话题永远到不了人分支的场景②。判定复用同一个纯函数
        // shouldAutoStartOnNewTopic（形态门：thread-scope + anchor===本消息 + 无会话
        // 占用，天然只认「全新话题种子」，不认话题内回复，故不会自我循环——回复锚定在
        // 话题根 anchor≠messageId），并要求飞书真的把这条非 @ 的 bot 消息推过来
        //（依赖 im:message.group_msg.include_bot:read scope；缺则事件根本不到，静默降级）。
        // sender 受授权门约束（与人分支 + 下游 enforceMessageQuotaForCliInput 同源）：
        // 授权/peer/团队/oncall/开放腿放行的 sender 才自动开工，restricted 下未授权陌生
        // bot 改发授权卡（详见下方 autoTopic 分支）。
        //
        // 收到 im:message.group_msg.include_bot:read 推来的「其他用户/机器人发的群消息」后，
        // 只有满足形态门才免 @ 自动开工；否则保持原有「未 @ 即忽略」语义。
        if (!explicitlyMentionedThisBot && !substituteTrigger) {
          if (getBot(larkAppId).config.autoStartOnNewTopic === true && !getBot(larkAppId).config.autoStartExcludedChats?.includes(chatId) && chatType === 'group') {
            const seedDecision = await decideRoutingWithSource(larkAppId, message, sender?.sender_id?.open_id, primary?.context.chatModeAttempt);
            // P3 — 镜像人分支「话题群 → 普通群 (reverse conversion)」那道 forceRefresh
            // 守卫：decideRoutingWithSource 判 topic-chat 种子靠的是**缓存** chat_mode
            //（5min TTL）。管理员把话题群翻回普通群后缓存可能仍是 'topic'，于是一条本该
            // 是普通群顶层的 bot 消息被误判成话题种子，起 thread-scope 会话把回复裹进
            //「其实已是普通群」的新 Lark 话题。无真实 thread_id（= 种子形态，非既有话题内
            // 回复，权威信号不会 stale）时用 forceRefresh 再确认；飞书现在报 'group' 就当
            // 它不是话题种子（降级），不自动开工。这道 API 往返只落在「已呈现 topic 种子
            // 形态的 opt-in 候选」上——与人分支同样的成本取舍（宁可多一次调用，也不用
            // 一个 5min 错建 session 的窗口换省一次调用）。
            let seedIsTopicChat = seedDecision.source === 'topic-chat';
            let seedChatModeFallback = seedDecision.chatModeFallback === true;
            if (seedIsTopicChat && !message.thread_id && !seedDecision.chatModeStale) {
              const fresh = await resolveChatModeWithFallbackCompat(larkAppId, chatId, { forceRefresh: true });
              if (fresh.mode === 'group') {
                if (fresh.fallback) {
                  seedChatModeFallback = true;
                } else {
                  logger.info(
                    `[chat-mode-converted] ${chatId.substring(0, 12)} chat_mode flipped 'topic' → 'group'; ` +
                    `跳过 bot 新话题自动开工 msg=${messageId.substring(0, 12)}`,
                  );
                }
                seedIsTopicChat = false;
              }
            }
            // 与人分支同源：只有真正的话题群顶层种子（source==='topic-chat' 且经 forceRefresh
            // 复核仍是话题群）才是自动开工候选；普通群 /t / 新话题模式产生的同形
            // {thread, anchor=msg} 不算。
            const seedScope = seedIsTopicChat ? seedDecision.scope : 'chat';
            const seedAnchor = seedIsTopicChat ? seedDecision.anchor : chatId;
            const seedOwnsSession = seedScope === 'thread'
              ? (handlers.isSessionOwner?.(seedAnchor, larkAppId) ?? false)
              : false;
            const autoTopic = shouldAutoStartOnNewTopic({
              enabled: true,
              scope: seedScope,
              anchor: seedAnchor,
              messageId,
              chatType,
              ownsSession: seedOwnsSession,
            });
            // Sender 授权门（与人分支 + 下游 enforceMessageQuotaForCliInput 一致）：
            // 自动开工最终仍要经 handleNewTopic 里的 enforceMessageQuotaForCliInput →
            // evaluateBotTalk 复查，restricted 模式（配了 allowlist）下未授权的陌生 bot
            // 会在那里被静默 drop、session 根本不建。所以在这里**先判同一个谓词**：
            //   • allowed → 正常免 @ 自动开工（open 模式 / oncall / 整群授权 / peer /
            //     团队 bot 等任一放行腿命中，与人/下游同源）。
            //   • !allowed（restricted 下的陌生 bot）→ 不建 session，改发一次授权申请卡
            //     给 owner（节流复用 maybeSendGrantRequestCard 内的 isThrottled），让
            //     owner 决定是否把它加进 allowlist——与人分支 @bot 被挡时的 not_allowed
            //     体验一致、可发现，而不是静默吞掉。
            // 只在「真未授权」发卡；已授权但额度耗尽是另一回事（走下游 quota exhausted
            // 语义），不在这里混。授权卡的申请对象是触发 bot 的 open_id，但审批/操作权限
            // 仍只归 owner；此刻不建 session，绝不把触发 bot 写成 owner，也不 --mention-back
            // 回唤它（dispatchHumanMessage 那条才建 session，本分支只发卡后 return）。
            if (autoTopic) {
              await bindDefaultOncallBeforeTalk(larkAppId, chatId, chatType);
              const seedBotTalk = evaluateBotTalk(larkAppId, chatId, senderOpenId, senderUnionId, sender.sender_id?.app_id);
              if (seedBotTalk.reason === 'blocked') {
                setReplayOutcome({ kind: 'invalidated', reason: 'bot_sender_blocked' });
                return;
              }
              if (await skipIfLateInboundMessageGone('bot-auto-topic')) {
                setReplayOutcome({ kind: 'invalidated', reason: 'late_message_recalled' });
                return primary ? { kind: 'ignored', reason: 'late_message_recalled' } : undefined;
              }
              if (seedBotTalk.reason === 'sameOwnerBot') {
                learnSameOwnerSiblingCrossRef(config.session.dataDir, larkAppId, senderOpenId, senderUnionId);
              }
              if (!seedBotTalk.allowed) {
                setReplayOutcome({
                  kind: 'invalidated',
                  reason: 'bot_sender_not_allowed',
                });
                if (primary) return ignoredUnsupportedPrimarySideEffect('grant request cards');
                // 历史补收不创建授权申请/pending，也不给旧消息补发卡片；与真人恢复路径一致。
                if (data.__durableRecovery?.ingressGap === true) return;
                logger.info(
                  `[auto-start:新话题] ${chatId.substring(0, 12)} 其他机器人开新话题但未授权（restricted）→ 发授权卡不自动开工 ` +
                  `msg=${messageId.substring(0, 12)} sender=${senderOpenId?.substring(0, 12) ?? '-'}`,
                );
                await maybeSendGrantRequestCard(larkAppId, message, chatId, senderOpenId, data)
                  .catch(err => logger.error(`Error sending grant card for foreign-bot new topic: ${err}`));
                return;
              }
              let roundGuardOutcome: BotRoundGuardOutcome | undefined;
              let roundGuardChecked = false;
              if (!data.__durableRecovery || data.__durableRecovery.ingressGap === true) {
                roundGuardChecked = true;
                const seedPeerIdentity = resolveBotRoundPeerIdentity({
                  larkAppId,
                  senderOpenId,
                  senderAppId: sender.sender_id?.app_id,
                  senderUnionId,
                  persistLink: resolveGroupChatPolicy(getBot(larkAppId).config, chatId).botRounds.effective.mode !== 'unlimited',
                });
                const roundAdmitted = await admitBotRoundGuardIfNeeded({
                  larkAppId,
                  chatId,
                  chatType,
                  rootId: seedAnchor,
                  peerKey: seedPeerIdentity.peerKey,
                  legacyPeerKey: seedPeerIdentity.legacyPeerKey,
                  peerAppId: resolveBotRoundPeerAppId(larkAppId, senderOpenId, sender.sender_id?.app_id, senderUnionId),
                  peerName: resolveBotRoundPeerName(larkAppId, chatId, senderOpenId, sender.sender_id?.app_id),
                  messageId,
                  data,
                  primary: Boolean(primary),
                  replyInThread: true,
                  isTurnActive: handlers.isBotRoundTurnActive
                    ? id => handlers.isBotRoundTurnActive!(larkAppId, id)
                    : undefined,
                  onOutcome: o => { roundGuardOutcome = o; },
                });
                if (!roundAdmitted) {
                  setReplayOutcome(classifyRoundGuardNonAdmitForReplay(roundGuardOutcome));
                  if (primary) {
                    return roundGuardOutcome?.kind === 'retry'
                      ? { kind: 'retry', reason: roundGuardOutcome.reason, ...(roundGuardOutcome.progressToken ? { progressToken: roundGuardOutcome.progressToken } : {}) }
                      : { kind: 'ignored', reason: roundGuardOutcome?.reason ?? 'bot_round_rejected' };
                  }
                  return;
                }
              }
              logger.info(
                `[auto-start:新话题] ${chatId.substring(0, 12)} 其他机器人开新话题免@自动开工 ` +
                `msg=${messageId.substring(0, 12)} sender=${senderOpenId?.substring(0, 12) ?? '-'} reason=${seedBotTalk.reason}`,
              );
              const seedCtx: RoutingContext = {
                ...hostedRoutingTurnSource(), chatId, messageId, chatType, larkAppId, scope: seedScope, anchor: seedAnchor,
                ...(botRoundReplayOut ? { ingressAdmission: { admitted: false } } : {}),
                ...ingressGapDeliveryContext(data, message),
              };
              const seedPayload = { data, ctx: seedCtx, ownsSession: false };
              const seedStillValidBeforeDispatch = (): 'valid' | 'stale' | 'storage_error' => {
                if (!roundGuardChecked) return 'valid';
                try {
                  return recheckBotRoundAdmittedTurnBeforeDispatchIfTracked(config.session.dataDir, {
                    appId: larkAppId,
                    triggerMessageId: messageId,
                    isPairResetAuthorized: isPairResetAuthorizedLive,
                  }) ? 'valid' : 'stale';
                } catch (err) {
                  logger.warn(`[bot-round:${larkAppId}] pre-dispatch stale check failed (fail closed): ${err}`);
                  invalidateBotRoundGuardStore(config.session.dataDir);
                  return 'storage_error';
                }
              };
              if (primary) {
                preparePrimaryRoutingContext(seedCtx, primary);
                const owner = await assertPrimaryRouteOwner(seedCtx, primary);
                if (owner === 'retry') {
                  if (roundGuardChecked) releaseBotRoundAdmittedTurnAndDrain(messageId);
                  return primaryResult(seedCtx, primary);
                }
                const preSeedCheck = seedStillValidBeforeDispatch();
                if (preSeedCheck !== 'valid') {
                  logger.info(`[bot-round:${larkAppId}] dropped stale replayed bot seed msg=${messageId.substring(0, 12)} before dispatch (${preSeedCheck})`);
                  return preSeedCheck === 'storage_error'
                    ? { kind: 'retry', reason: 'bot_round_storage_unavailable' }
                    : { kind: 'ignored', reason: 'bot_round_stale_after_human_reset' };
                }
                try {
                  await dispatchHumanMessage({
                    ...seedPayload,
                    ownsSession: seedPayload.ownsSession || owner === 'owned',
                  });
                } catch (err) {
                  if (roundGuardChecked) releaseBotRoundAdmittedTurnAndDrain(messageId);
                  throw err;
                }
                const res = primaryResult(seedCtx, primary);
                if (roundGuardChecked && res.kind !== 'admitted') {
                  releaseBotRoundAdmittedTurnAndDrain(messageId);
                }
                return res;
              }
              const preSeedCheck = seedStillValidBeforeDispatch();
              if (preSeedCheck !== 'valid') {
                logger.info(`[bot-round:${larkAppId}] dropped stale replayed bot seed msg=${messageId.substring(0, 12)} before dispatch (${preSeedCheck})`);
                setReplayOutcome(preSeedCheck === 'storage_error'
                  ? { kind: 'retry', reason: 'bot_round_storage_unavailable' }
                  : { kind: 'invalidated', reason: 'bot_round_stale_after_human_reset' });
                return;
              }
              try {
                await dispatchHumanMessage(seedPayload);
                const seedAdmitted = seedCtx.ingressAdmission?.admitted === true;
                if (roundGuardChecked && (seedCtx.ingressAdmission?.admitted === false || (botRoundReplayOut && !seedAdmitted))) {
                  releaseBotRoundAdmittedTurnAndDrain(messageId);
                }
                if (botRoundReplayOut) {
                  setReplayOutcome(seedAdmitted
                    ? { kind: 'admitted', reason: 'auto_topic_admitted' }
                    : { kind: 'retry', reason: seedCtx.ingressAdmission?.retryReason || 'bot_seed_not_admitted' });
                }
              } catch (err) {
                if (roundGuardChecked) releaseBotRoundAdmittedTurnAndDrain(messageId);
                setReplayOutcome({ kind: 'retry', reason: err instanceof Error ? err.message : String(err) });
                if (awaitBotDispatch) throw err;
                logger.error(`Error auto-starting on foreign-bot new topic: ${err}`);
              }
              return;
            }
            if (seedChatModeFallback) {
              logger.info(
                `[chat-mode-fallback] Ignoring unmentioned bot group message because getChatMode fell back to unconfirmed 'group': `
                + `chat=${chatId} msg=${messageId} autoStartOnNewTopic=true`,
              );
            }
          }
          setReplayOutcome({ kind: 'invalidated', reason: 'bot_not_mentioned_or_auto_topic_disabled' });
          return;
        }
        const decision = substituteDecision ?? await decideRoutingWithSource(larkAppId, message, sender?.sender_id?.open_id, primary?.context.chatModeAttempt);
        const ctx = { scope: decision.scope, anchor: decision.anchor };
        // Legacy /t provenance backfill reads an immutable root message and may
        // persist a marker. Keep that state mutation behind the same talk gate
        // as delivery; an untrusted bot must not be able to populate the ledger
        // even though the later delivery gate would still reject its turn.
        // bot 能不能在本会话说话：此处只判定一次，紧随的 p2p promote、下方 fold 的
        // mentionedThisBot 以及再往后的 talk gate 共用同一结论；之间只有路由计算，
        // 不改授权状态（曾是两条手抄 OR 链，漏一处即「能路由但不能 fold」类二次分裂）。
        await bindDefaultOncallBeforeTalk(larkAppId, chatId, chatType);
        if (
          evaluateBotTalk(larkAppId, chatId, senderOpenId, senderUnionId, sender.sender_id?.app_id).reason !== 'blocked'
          && await skipIfLateInboundMessageGone('bot-mention')
        ) {
          setReplayOutcome({ kind: 'invalidated', reason: 'late_message_recalled' });
          return primary ? { kind: 'ignored', reason: 'late_message_recalled' } : undefined;
        }
        // 委托授权：同一 owner 的同机 Bot @ 本 bot 时，把它同时点名的人写进本群 chatGrants
        // （talk-only，见 delegated-grant.ts）。必须排在 bindDefaultOncallBeforeTalk **之后**：
        // 它用 evaluateTalk 判「已能说话就跳过」，defaultOncall 群的 oncall 绑定要到上一行才
        // 写入，顺序反了会给本就能说话的人白落一条授权 + 一张「已获授权」卡。排在发送方自己的
        // talk 闸之前：授权对象是被点名者，与这条 bot 消息能否路由无关。durable primary 不做
        // 授权类副作用（与授权申请卡同口径），跳过。
        if (!primary && !substituteTrigger) {
          await applyDelegatedGrants(larkAppId, message, {
            chatType,
            senderIds: [sender.sender_id?.open_id, sender.sender_id?.app_id],
            senderUnionId,
          }).catch(err => logger.warn(`[grant:${larkAppId}] delegated grant failed: ${err}`));
        }
        const botTalk = evaluateBotTalk(larkAppId, chatId, senderOpenId, senderUnionId, sender.sender_id?.app_id);
        if (botTalk.reason === 'sameOwnerBot') {
          learnSameOwnerSiblingCrossRef(config.session.dataDir, larkAppId, senderOpenId, senderUnionId);
        }
        // 同一发送方 × 群 × 话题的实时与 ingress-gap 回放共用熔断；回放按
        // Date.now() 计窗，限制当前补执行压力。allowNotice 仅实时直接 @ 开启。
        const admitBotMessageWithLoopBreaker = (allowNotice: boolean): boolean => {
          const loopCfg = resolveBotLoopBreaker({
            global: readGlobalConfig().botLoopBreaker,
            bot: getBot(larkAppId).config.botLoopBreaker,
          });
          if (!loopCfg.enabled) return true;
          let admitted = true;
          let notify = false;
          try {
            const breaker = BotLoopBreaker.open(config.session.dataDir, larkAppId);
            const key = botLoopKey(chatId, message.root_id, senderOpenId);
            admitted = breaker.admitBotMessage(key, messageId, loopCfg.limit);
            // 提示按话题去重；历史补收只允许静默丢弃，多副本 primary 不发提示。
            notify = allowNotice && !admitted && !primary && breaker.claimDropNotice(botLoopTopicKey(chatId, message.root_id));
          }
          catch (err) { logger.warn(`[bot-loop:${larkAppId}] breaker unavailable: ${err}`); }
          if (admitted) return true;
          logger.warn(`[bot-loop:${larkAppId}] dropped bot message ${messageId.substring(0, 12)} in ${chatId.substring(0, 12)}/${String(message.root_id ?? '-').substring(0, 12)}: too many bot-to-bot turns from one sender since the last human message`);
          if (notify) {
            const notice = t('bot_loop.dropped_notice', { limit: loopCfg.limit, minutes: BOT_LOOP_WINDOW_MS / 60_000 }, localeForBot(larkAppId));
            void replyMessage(larkAppId, messageId, notice).catch(err => logger.warn(`[bot-loop:${larkAppId}] drop notice failed: ${err}`));
          }
          return false;
        };
        // Only a reply inside the topic of a cross-chat message follows it back
        // (also after the topic root is withdrawn); a main-timeline quote reply
        // is a top-level message of this chat, as in decideRouting.
        const botTopicReply = larkTopicReply(message);
        const botCrossChatFollowUp = explicitlyMentionedThisBot
          && !substituteTrigger
          && chatType === 'group'
          && botTopicReply
          && botTalk.reason !== 'blocked'
          ? (handlers.resolveCrossChatFollowedThread?.(botTopicReply, chatId, larkAppId) ?? null)
          : null;
        if (botCrossChatFollowUp) {
          // 跨群提前返回也计入 ingress-gap 上限；实时跨群及 source-only 的既有路径不变。
          if (data.__durableRecovery?.ingressGap === true && !admitBotMessageWithLoopBreaker(false)) {
            setReplayOutcome({ kind: 'invalidated', reason: 'bot_loop_breaker_dropped' });
            return;
          }
          let crossRoundOutcome: BotRoundGuardOutcome | undefined;
          let crossRoundChecked = false;
          if (!data.__durableRecovery || data.__durableRecovery.ingressGap === true) {
            crossRoundChecked = true;
            const crossPeerIdentity = resolveBotRoundPeerIdentity({
              larkAppId,
              senderOpenId,
              senderAppId: sender.sender_id?.app_id,
              senderUnionId,
              persistLink: resolveGroupChatPolicy(getBot(larkAppId).config, chatId).botRounds.effective.mode !== 'unlimited',
            });
            const roundAdmitted = await admitBotRoundGuardIfNeeded({
              larkAppId,
              chatId,
              chatType,
              rootId: botTopicReply?.rootMessageId ?? botCrossChatFollowUp.followedRootMessageId,
              peerKey: crossPeerIdentity.peerKey,
              legacyPeerKey: crossPeerIdentity.legacyPeerKey,
              peerAppId: resolveBotRoundPeerAppId(larkAppId, senderOpenId, sender.sender_id?.app_id, senderUnionId),
              peerName: resolveBotRoundPeerName(larkAppId, chatId, senderOpenId, sender.sender_id?.app_id),
              messageId,
              data,
              primary: Boolean(primary),
              replyInThread: true,
              isTurnActive: handlers.isBotRoundTurnActive
                ? id => handlers.isBotRoundTurnActive!(larkAppId, id)
                : undefined,
              onOutcome: o => { crossRoundOutcome = o; },
            });
            if (!roundAdmitted) {
              setReplayOutcome(classifyRoundGuardNonAdmitForReplay(crossRoundOutcome));
              if (primary) {
                return crossRoundOutcome?.kind === 'retry'
                  ? { kind: 'retry', reason: crossRoundOutcome.reason, ...(crossRoundOutcome.progressToken ? { progressToken: crossRoundOutcome.progressToken } : {}) }
                  : { kind: 'ignored', reason: crossRoundOutcome?.reason ?? 'bot_round_rejected' };
              }
              return;
            }
          }
          logger.info(
            `[cross-chat-thread:${larkAppId}] bot @mention in chat=${chatId.substring(0, 12)} `
            + `root=${botCrossChatFollowUp.followedRootMessageId.substring(0, 12)} → `
            + `sourceChat=${botCrossChatFollowUp.sourceChatId.substring(0, 12)} session=${botCrossChatFollowUp.sourceSessionId.substring(0, 8)}`,
          );
          const routedCtx: RoutingContext = {
            ...hostedRoutingTurnSource(),
            scope: botCrossChatFollowUp.scope,
            anchor: botCrossChatFollowUp.anchor,
            ...(botCrossChatFollowUp.runtimeRoutingAnchor
              ? { runtimeRoutingAnchor: botCrossChatFollowUp.runtimeRoutingAnchor }
              : {}),
            chatId: botCrossChatFollowUp.sourceChatId,
            messageId,
            chatType: 'group',
            larkAppId,
            crossChatThreadFollowUp: botCrossChatFollowUp,
            ...(botRoundReplayOut ? { ingressAdmission: { admitted: false } } : {}),
            ...ingressGapDeliveryContext(data, message),
          };
          const targetAnchor = routedCtx.runtimeRoutingAnchor ?? routedCtx.anchor;
          const crossPreDrop: { state: 'none' | 'stale' | 'storage_error' } = { state: 'none' };
          const runCrossChatDispatch = async () => {
            if (crossRoundChecked) {
              let preState: 'valid' | 'stale' | 'storage_error' = 'storage_error';
              try {
                preState = recheckBotRoundAdmittedTurnBeforeDispatchIfTracked(config.session.dataDir, {
                  appId: larkAppId,
                  triggerMessageId: messageId,
                  isPairResetAuthorized: isPairResetAuthorizedLive,
                }) ? 'valid' : 'stale';
              } catch (err) {
                logger.warn(`[bot-round:${larkAppId}] pre-dispatch stale check failed (fail closed): ${err}`);
                invalidateBotRoundGuardStore(config.session.dataDir);
              }
              if (preState !== 'valid') {
                crossPreDrop.state = preState;
                logger.info(`[bot-round:${larkAppId}] dropped stale replayed cross-chat bot msg=${messageId.substring(0, 12)} before dispatch (${preState})`);
                setReplayOutcome(preState === 'storage_error'
                  ? { kind: 'retry', reason: 'bot_round_storage_unavailable' }
                  : { kind: 'invalidated', reason: 'bot_round_stale_after_human_reset' });
                return;
              }
            }
            try {
              await handlers.handleThreadReply(data, routedCtx);
              const crossAdmitted = routedCtx.ingressAdmission?.admitted === true;
              if (crossRoundChecked && (routedCtx.ingressAdmission?.admitted === false || (botRoundReplayOut && !crossAdmitted))) {
                releaseBotRoundAdmittedTurnAndDrain(messageId);
              }
              if (botRoundReplayOut) {
                setReplayOutcome(crossAdmitted
                  ? { kind: 'admitted', reason: 'cross_chat_admitted' }
                  : { kind: 'retry', reason: routedCtx.ingressAdmission?.retryReason || 'bot_cross_chat_not_admitted' });
              }
            } catch (err) {
              if (crossRoundChecked) releaseBotRoundAdmittedTurnAndDrain(messageId);
              setReplayOutcome({ kind: 'retry', reason: err instanceof Error ? err.message : String(err) });
              throw err;
            }
          };
          if (primary) {
            preparePrimaryRoutingContext(routedCtx, primary);
            if (await assertPrimaryRouteOwner(routedCtx, primary) === 'retry') {
              if (crossRoundChecked) releaseBotRoundAdmittedTurnAndDrain(messageId);
              return primaryResult(routedCtx, primary);
            }
            await serializeByAnchor(targetAnchor, runCrossChatDispatch, 0);
            if (crossPreDrop.state === 'storage_error') {
              return { kind: 'retry', reason: 'bot_round_storage_unavailable' };
            }
            if (crossPreDrop.state === 'stale') {
              return { kind: 'ignored', reason: 'bot_round_stale_after_human_reset' };
            }
            const res = primaryResult(routedCtx, primary);
            if (crossRoundChecked && res.kind !== 'admitted') {
              releaseBotRoundAdmittedTurnAndDrain(messageId);
            }
            return res;
          }
          if (awaitBotDispatch) {
            await serializeByAnchor(targetAnchor, runCrossChatDispatch, 0);
            return;
          }
          void serializeByAnchor(targetAnchor, runCrossChatDispatch, 0)
            .catch(err => logger.error(`Error handling cross-chat bot @mention: ${err}`));
          return;
        }
        // Pre-resolve cold-sibling identity so a proven sibling can use the same
        // rootless recovery as an already-authorized bot. Rejection/grant side
        // effects stay at the original gate below, AFTER ownership/fold checks;
        // moving those side effects ahead would change the existing grant path.
        let siblingAuthorized = false;
        let siblingResolutionFailure: { reason: string } | undefined;
        if (!botTalk.allowed && botTalk.reason !== 'blocked') {
          // Cold-start self-heal: the cross-ref (bot-openids-<appId>.json) is
          // learned lazily from observed mentions[], so the FIRST bot→bot
          // direct @ from a same-deployment sibling can arrive before the
          // receiver has learned that sibling's receiver-scoped open_id.
          // Confirm the sender against the group's LIVE `/members/bots` roster:
          // accept only one locally-configured sibling with independently
          // confirmed membership; errors/ambiguity fail closed below.
          const sibling = await resolveSiblingBotBySenderOpenId(larkAppId, chatId, senderOpenId)
            .catch((err): { ok: false; reason: string } => ({ ok: false, reason: `resolve_threw: ${err?.message ?? String(err)}` }));
          if (sibling.ok) {
            siblingAuthorized = true;
            updateBotOpenIdCrossRef(config.session.dataDir, larkAppId, [
              { name: sibling.botName, id: { open_id: sibling.senderOpenId } },
            ]);
            logger.info(`Lazy sibling cross-ref backfill: ${sibling.botName} → ${senderOpenId?.substring(0, 12)} (was cold; skipping /grant)`);
          } else {
            siblingResolutionFailure = sibling;
          }
        }
        const rootlessTopicRecovery = botTalk.allowed || siblingAuthorized
          ? recoverRootlessTopicRouting(handlers, larkAppId, message, ctx)
          : null;
        const rootlessTopicRecoveryIsCurrent = () => !!rootlessTopicRecovery
          && ctx.scope === rootlessTopicRecovery.scope
          && ctx.anchor === rootlessTopicRecovery.anchor;
        if (botTalk.allowed) {
          await promoteExplicitP2pTopicIfNeeded({
            larkAppId, chatId, chatType, message, routing: ctx, routingSource: decision.source,
          });
        }
        // Honor `/t` / `/topic` from bot senders too, aligning with the human
        // path so an explicit `@bot /t …` handoff seeds a fresh topic instead of
        // sticking to chat-scope. Applied BEFORE the shared-topic fold so vetting
        // keys on the FINAL routing: `/t` rewrites ctx to a
        // brand-new {thread, messageId} anchor. forceTopicApplied also suppresses
        // the shared-topic fold below — a `/t` seed wins over shared, same
        // precedence as the human path.
        const forcedTopic = substituteTrigger
          ? false
          : await maybeApplyForceTopicOverride(ctx, message, messageId, larkAppId, handlers.validateTopicHeader);
        if (forcedTopic) {
          logger.info(`[/t] Force-topic override (bot sender): msg=${messageId.substring(0, 12)} → thread-scope, anchor=msg`);
        }
        const ownsThreadSession = ctx.scope === 'thread'
          ? (rootlessTopicRecoveryIsCurrent() || (handlers.isSessionOwner?.(ctx.anchor, larkAppId) ?? false))
          : false;
        let replyRootId: string | undefined;
        if (!substituteTrigger) {
          replyRootId = await maybeFoldMentionedRegularGroupThreadToChat({
            larkAppId, chatId, chatType, message, routing: ctx, forceTopicApplied: forcedTopic, mentionedThisBot: botTalk.allowed, ownsThreadSession,
            answeredRootAtTopLevel: root => handlers.chatSessionAnsweredRootAtTopLevel?.(root, chatId, larkAppId) ?? false,
          });
          if (!replyRootId) {
            replyRootId = await maybeApplySharedTopicSeed({
              larkAppId, chatId, chatType, message, senderOpenId, messageId, routing: ctx, forceTopicApplied: forcedTopic,
              existingTopicRecovered: rootlessTopicRecoveryIsCurrent(),
            });
          }
        }
        // Foreign-bot @mention gate: ownership is conversational state, never
        // authorization. Keep rejection here so existing ownership/fold probes
        // and grant-card context remain byte-for-byte on the legacy path.
        if (!botTalk.allowed && !siblingAuthorized) {
          setReplayOutcome({
            kind: 'invalidated',
            reason: botTalk.reason === 'blocked' ? 'bot_sender_blocked' : 'bot_sender_not_allowed',
          });
          if (botTalk.reason === 'blocked') return;
          const reason = siblingResolutionFailure?.reason ?? 'identity_unavailable';
          logger.info(`Foreign bot @mention not a known sibling (${reason}); sending grant request card`);
          if (primary) return ignoredUnsupportedPrimarySideEffect('grant request cards');
          if (data.__durableRecovery?.ingressGap === true) return;
          await maybeSendGrantRequestCard(larkAppId, message, chatId, senderOpenId, data);
          return;
        }
        if (substituteTrigger && substituteRoute?.kind === 'trigger' && substituteRoute.chatMode === 'group') {
          ctx.scope = 'chat';
          ctx.anchor = chatId;
          replyRootId = larkThreadReply(message)?.rootMessageId ?? messageId;
        }
        if (chatType === 'p2p' && forcedTopic) {
          recordP2pForceTopicRoot(larkAppId, messageId, chatId);
        }
        // 接收端熔断放在授权闸门之后，未授权/黑名单 Bot 不消耗额度；ingress-gap
        // 直接 @ 纳入同一上限，只带 source 的 durable recovery 保持既有豁免。
        if (!substituteTrigger && (!data.__durableRecovery || data.__durableRecovery.ingressGap === true)
            && isBotMentioned(larkAppId, message, sender?.sender_id?.open_id)
            && !admitBotMessageWithLoopBreaker(data.__durableRecovery?.ingressGap !== true)) {
          setReplayOutcome({ kind: 'invalidated', reason: 'bot_loop_breaker_dropped' });
          return;
        }
        // 无人自动往返软治理放在硬熔断之后：独立于 BotLoopBreaker，不影响授权本身，
        // 按 (接收 Bot × 群 × 话题 × 发送方) 计数有效完整往返并在第 N+1 轮前弹卡或暂停。
        // 注意：普通群主时间线的引用回复也会带 root_id（但无 thread_id），必须用
        // larkThreadReply(message)?.rootMessageId 区分真正话题内回复与主时间线平铺回复。
        let directRoundOutcome: BotRoundGuardOutcome | undefined;
        let directRoundChecked = false;
        if (!substituteTrigger && (!data.__durableRecovery || data.__durableRecovery.ingressGap === true)
            && isBotMentioned(larkAppId, message, sender?.sender_id?.open_id)) {
          directRoundChecked = true;
          const threadReplyRoot = larkThreadReply(message)?.rootMessageId;
          const roundRootId = ctx.scope === 'thread' ? ctx.anchor : (replyRootId ?? threadReplyRoot);
          const directPeerIdentity = resolveBotRoundPeerIdentity({
            larkAppId,
            senderOpenId,
            senderAppId: sender.sender_id?.app_id,
            senderUnionId,
            persistLink: resolveGroupChatPolicy(getBot(larkAppId).config, chatId).botRounds.effective.mode !== 'unlimited',
          });
          const roundAdmitted = await admitBotRoundGuardIfNeeded({
            larkAppId,
            chatId,
            chatType,
            rootId: roundRootId,
            peerKey: directPeerIdentity.peerKey,
            legacyPeerKey: directPeerIdentity.legacyPeerKey,
            peerAppId: resolveBotRoundPeerAppId(larkAppId, senderOpenId, sender.sender_id?.app_id, senderUnionId),
            peerName: resolveBotRoundPeerName(larkAppId, chatId, senderOpenId, sender.sender_id?.app_id),
            messageId,
            data,
            primary: Boolean(primary),
            replyInThread: ctx.scope === 'thread' || Boolean(replyRootId || threadReplyRoot),
            isTurnActive: handlers.isBotRoundTurnActive
              ? id => handlers.isBotRoundTurnActive!(larkAppId, id)
              : undefined,
            onOutcome: o => { directRoundOutcome = o; },
          });
          if (!roundAdmitted) {
            setReplayOutcome(classifyRoundGuardNonAdmitForReplay(directRoundOutcome));
            if (primary) {
              return directRoundOutcome?.kind === 'retry'
                ? { kind: 'retry', reason: directRoundOutcome.reason, ...(directRoundOutcome.progressToken ? { progressToken: directRoundOutcome.progressToken } : {}) }
                : { kind: 'ignored', reason: directRoundOutcome?.reason ?? 'bot_round_rejected' };
            }
            return;
          }
        }
        logger.info(`Bot-to-bot @mention detected (scope=${ctx.scope}): routing to handleThreadReply`);
        // A substitute handoff must not be preempted by the recovered ask root,
        // mirroring the human-path gate below.
        const botRootlessRecoveryCarries = rootlessTopicRecoveryIsCurrent() && !substituteTrigger;
        const routedCtx: RoutingContext = {
          ...ctx,
          ...(botRootlessRecoveryCarries ? {
            recoveredThreadRootId: rootlessTopicRecovery!.messageRootId,
            ...(rootlessTopicRecovery!.runtimeRoutingAnchor
              ? { runtimeRoutingAnchor: rootlessTopicRecovery!.runtimeRoutingAnchor }
              : {}),
          } : {}),
          chatId,
          messageId,
          chatType,
          larkAppId,
          replyRootId: replyRootId ?? (botRootlessRecoveryCarries && ctx.scope === 'chat'
            ? rootlessTopicRecovery!.messageRootId
            : undefined),
          substituteTrigger,
          ...(botRoundReplayOut ? { ingressAdmission: { admitted: false } } : {}),
          ...ingressGapDeliveryContext(data, message),
        };
        // Only substitute turns add a post-wait check; ordinary direct mentions
        // retain their existing delivery path and downstream permission gates.
        const directPreDrop: { state: 'none' | 'stale' | 'storage_error' } = { state: 'none' };
        const deliverBotMessage = async () => {
          if (substituteRoute?.kind === 'trigger') {
            const currentTalk = evaluateBotTalk(larkAppId, chatId, senderOpenId, senderUnionId, sender.sender_id?.app_id);
            if (currentTalk.reason === 'blocked' || (!currentTalk.allowed && !siblingAuthorized)) {
              logger.info(`[substitute:${larkAppId}] sender lost talk access while queued msg=${messageId.substring(0, 12)}`);
              setReplayOutcome({ kind: 'invalidated', reason: 'substitute_sender_revoked' });
              return;
            }
            const current = decideSubstituteMessageRoute({
              larkAppId, message, chatType,
            }, substituteRoute.chatMode);
            if (current.kind !== 'trigger') {
              logger.info(`[substitute:${larkAppId}] App ID route changed while queued (${current.kind}) msg=${messageId.substring(0, 12)}`);
              setReplayOutcome({ kind: 'invalidated', reason: 'substitute_route_changed' });
              return;
            }
            routedCtx.substituteTrigger = current.trigger;
          }
          if (directRoundChecked) {
            let preState: 'valid' | 'stale' | 'storage_error' = 'storage_error';
            try {
              preState = recheckBotRoundAdmittedTurnBeforeDispatchIfTracked(config.session.dataDir, {
                appId: larkAppId,
                triggerMessageId: messageId,
                isPairResetAuthorized: isPairResetAuthorizedLive,
              }) ? 'valid' : 'stale';
            } catch (err) {
              logger.warn(`[bot-round:${larkAppId}] pre-dispatch stale check failed (fail closed): ${err}`);
              invalidateBotRoundGuardStore(config.session.dataDir);
            }
            if (preState !== 'valid') {
              directPreDrop.state = preState;
              logger.info(`[bot-round:${larkAppId}] dropped stale replayed bot msg=${messageId.substring(0, 12)} before dispatch (${preState})`);
              setReplayOutcome(preState === 'storage_error'
                ? { kind: 'retry', reason: 'bot_round_storage_unavailable' }
                : { kind: 'invalidated', reason: 'bot_round_stale_after_human_reset' });
              return;
            }
          }
          try {
            await handlers.handleThreadReply(data, routedCtx);
            const directAdmitted = routedCtx.ingressAdmission?.admitted === true;
            if (directRoundChecked && (routedCtx.ingressAdmission?.admitted === false || (botRoundReplayOut && !directAdmitted))) {
              releaseBotRoundAdmittedTurnAndDrain(messageId);
            }
            if (botRoundReplayOut) {
              setReplayOutcome(directAdmitted
                ? { kind: 'admitted', reason: 'direct_mention_admitted' }
                : { kind: 'retry', reason: routedCtx.ingressAdmission?.retryReason || 'bot_direct_not_admitted' });
            }
          } catch (err) {
            if (directRoundChecked) releaseBotRoundAdmittedTurnAndDrain(messageId);
            setReplayOutcome({ kind: 'retry', reason: err instanceof Error ? err.message : String(err) });
            throw err;
          }
        };
        if (primary) {
          preparePrimaryRoutingContext(routedCtx, primary);
          if (await assertPrimaryRouteOwner(routedCtx, primary) === 'retry') {
            if (directRoundChecked) releaseBotRoundAdmittedTurnAndDrain(messageId);
            return primaryResult(routedCtx, primary);
          }
          await serializeByAnchor(ctx.anchor, deliverBotMessage, 0);
          if (directPreDrop.state === 'storage_error') {
            return { kind: 'retry', reason: 'bot_round_storage_unavailable' };
          }
          if (directPreDrop.state === 'stale') {
            return { kind: 'ignored', reason: 'bot_round_stale_after_human_reset' };
          }
          const res = primaryResult(routedCtx, primary);
          if (directRoundChecked && res.kind !== 'admitted') {
            releaseBotRoundAdmittedTurnAndDrain(messageId);
          }
          return res;
        }
        if (awaitBotDispatch) {
          await serializeByAnchor(ctx.anchor, deliverBotMessage, 0);
          return;
        }
        void serializeByAnchor(ctx.anchor, deliverBotMessage, 0)
          .catch(err => logger.error(`Error handling bot @mention: ${err}`));
        return;
      }

      const senderOpenId = sender?.sender_id?.open_id as string | undefined;
      // 人的 union_id：平台团队成员 talk-免grant 腿（isPlatformTeamMember）要用。
      let humanSenderUnionId = sender?.sender_id?.union_id as string | undefined;
      if (primary && isUnsupportedPrimarySessionlessCommand(message, senderOpenId)) {
        return ignoredUnsupportedPrimarySideEffect('sessionless commands');
      }
      await bindDefaultOncallBeforeTalk(larkAppId, chatId, chatType);
      // 人的路径（bot 发送方已在上面的分支 return）：union 走 memberUnionId 腿，
      // 不进 bot-trust 腿——teamBot 只认 bot-locked union。
      let isAllowed = canTalk(larkAppId, chatId, senderOpenId, undefined, humanSenderUnionId, chatType);
      // REST recovery rows omit union_id. Avoid paying a contact lookup when
      // open_id/chat policy already proves talk access; when union identity is
      // the only possible grant, transient lookup failures must retry the Inbox
      // claim instead of permanently completing this recovered message ignored.
      if (primary && data.__durableRecovery?.source === 'lark-history'
          && !isAllowed && !humanSenderUnionId && senderOpenId) {
        const union = await resolveUnionIdFromOpenIdStrict(larkAppId, senderOpenId);
        if (union.status === 'retryable') throw new Error(union.error);
        if (union.status === 'resolved') {
          humanSenderUnionId = union.unionId;
          if (sender?.sender_id) sender.sender_id.union_id = union.unionId;
          isAllowed = canTalk(
            larkAppId,
            chatId,
            senderOpenId,
            undefined,
            humanSenderUnionId,
            chatType,
          );
        }
      }
      // 可信真人在普通群 / 话题群内正常发言（实时、非历史回放、非合并转发、已通过 canTalk 且未被封禁）：
      // 重置本话题下所有智能体无人自动往返计数，并清理未处理的确认卡与暂存消息。
      // 放在 @ 闸门之前：真人无需专门 @ 本 bot，只要在话题里正常插话即可接管并重置。
      // 与 bot 入站口径对齐：仅当消息真正在话题内（thread_id 存在）时按话题根重置，
      // 普通群主时间线引用回复（有 root_id 无 thread_id）仍重置主时间线桶 chat:<chatId>。
      const humanBotRoundResetEligible = senderType === 'user'
        && chatType === 'group'
        && isAllowed
        && (!data.__durableRecovery || data.__durableRecovery.live === true)
        && message.message_type !== 'merge_forward'
        && !getSessionGroup(chatId)
        && !isRecordedOwnerSendProvenance(config.session.dataDir, chatId, message, sender, Date.now(), larkAppId);
      if (humanBotRoundResetEligible) {
        const roundResetMessage = message;
        const roundResetUnionId = humanSenderUnionId;
        runOrDeferInboundObservation(() => {
          try {
            const resetTarget = resolveHumanBotRoundResetTarget(roundResetMessage, () => {
              const parentMessageId = typeof roundResetMessage.parent_id === 'string' && roundResetMessage.parent_id.length > 0
                ? roundResetMessage.parent_id
                : undefined;
              try {
                return handlers.resolveRootlessTopicReply?.({
                  threadId: roundResetMessage.thread_id,
                  ...(parentMessageId ? { parentMessageId } : {}),
                }, chatId, larkAppId) ?? null;
              } catch {
                return null;
              }
            });
            if (resetTarget.shouldReset) {
              resetBotRoundTopicOnHumanMessageIfTracked(config.session.dataDir, {
                appId: larkAppId,
                chatId,
                rootId: resetTarget.rootId,
                humanUnionId: roundResetUnionId,
              });
            }
          } catch (err) {
            logger.warn(`[bot-round:${larkAppId}] human reset failed: ${err}`);
          }
        });
      }
      const privateOncallReply = chatType === 'p2p' ? findPrivateOncallReply(larkAppId, message) : undefined;
      if (privateOncallReply === null) return;
      if (privateOncallReply) {
        const group = privateOncallReply.groupChatId;
        if (senderType !== 'user' || !senderOpenId) return;
        const access = await evaluatePrivateOncallAccess(
          { appId: larkAppId, chatId, privateIntake: privateOncallReply },
          { openId: senderOpenId, unionId: humanSenderUnionId },
          {
            policy: getBot(larkAppId).config.oncallGroup,
            evaluateTalk,
            findCurrentChatUserMembers,
          },
        );
        if (!access.allowed) {
          if (access.reason === 'membership') {
            if (await skipIfLateInboundMessageGone('oncall-private-reply-denied')) {
              return primary ? { kind: 'ignored', reason: 'late_message_recalled' } : undefined;
            }
            await replyMessage(larkAppId, messageId, '暂时无法确认咨询权限，请联系原群管理员。', 'text', false).catch(() => {});
          }
          return;
        }
        if (await skipIfLateInboundMessageGone('oncall-private-reply')) {
          return primary ? { kind: 'ignored', reason: 'late_message_recalled' } : undefined;
        }
        return await dispatchPrivateConsultation(data, privateOncallReply, primary, () => {
          if (!canTalk(larkAppId, group, senderOpenId, undefined, humanSenderUnionId, 'group')) {
            throw new Error('Private Oncall authorization changed');
          }
        });
      }

      // Memoize in-chat mention membership verification once per inbound message
      // so top-level manager, shared-topic seed, subtopic handoff, and group relax
      // share one consistent snapshot and pay at most one roster lookup when `@` is present.
      let mentionsOtherInChatResult: Promise<boolean> | undefined;
      const mentionsOtherInChat = (): Promise<boolean> => {
        mentionsOtherInChatResult ??= mentionsAnotherInChatMember(
          larkAppId,
          message,
          chatId,
          senderOpenId,
          isAllowed,
        );
        return mentionsOtherInChatResult;
      };
      // One message gets one fail-closed manager decision. Shared-topic seeding
      // and the later generic addressing gate must not observe different remote
      // group-description snapshots or pay for the same lookup twice.
      let chatManagerAddressedResult: Promise<boolean> | undefined;
      const chatManagerAddressed = (): Promise<boolean> => {
        chatManagerAddressedResult ??= addressedAsChatManager(
          larkAppId,
          message,
          chatId,
          isAllowed,
          senderOpenId,
          mentionsOtherInChat,
        );
        return chatManagerAddressedResult;
      };
      // Trusted creator metadata affects addressing only. Unauthorized senders
      // must not trigger Lark/registry I/O; operation gates stay unchanged.
      if (isAllowed) {
        await ensureSignedChatDefault(larkAppId, chatId, chatType).catch(err =>
          logger.warn(`[signed-chat-default] lookup failed: ${err instanceof Error ? err.message : String(err)}`),
        );
      }

      // /introduce — collaboration handshake. Intercept before any routing
      // so the command never reaches a CLI session (each @ed bot's daemon
      // independently records the mentions[] open_ids + names). 无需授权：
      // 任何人都能登记花名册（只记 observed，不授予任何权限）。
      // dispatcher 层斜杠命令在群里只认明确 @ 本 bot 的；认不出时处理器直接吞掉、不回复。
      // 这条消息若带着还没解析出身份的 @，就是一次没有任何痕迹的漏接，记 mention-drop。
      const commandConsumed = () => {
        if (chatType === 'group' && !isBotMentioned(larkAppId, message, senderOpenId)) {
          reportMentionDrop({
            larkAppId, botOpenId: getBot(larkAppId).botOpenId, message, reason: 'command_gate', senderOpenId,
          });
        }
      };

      const rawDispatcherCmdText = extractMessageTextForRouting(message);
      const strippedDispatcherCmdText = rawDispatcherCmdText
        ? stripLeadingMentions(rawDispatcherCmdText.trim(), message?.mentions ?? []).trim()
        : '';
      const dispatcherSlashMatch = /^\/(introduce|reply-mode|tabs?|mention-mode|secretary|assistant|substitute|grant|revoke|invite)(?:\s|$)/i.exec(strippedDispatcherCmdText);
      const dispatcherSlashCmd = dispatcherSlashMatch?.[1]?.toLowerCase();
      const isAddressedDispatcherSlashCmd = Boolean(
        dispatcherSlashCmd
        && (chatType === 'p2p' || isBotMentioned(larkAppId, message, senderOpenId) || dispatcherSlashCmd === 'introduce')
        && !((dispatcherSlashCmd === 'grant' || dispatcherSlashCmd === 'revoke')
          && isGrantTargetOnly(message, getBotOpenId(larkAppId), larkAppId))
        && !(dispatcherSlashCmd === 'invite'
          && isCommandTargetOnly(message, getBotOpenId(larkAppId), /\/invite\b/i, larkAppId)),
      );
      if (isAddressedDispatcherSlashCmd) {
        if (await skipIfLateInboundMessageGone('dispatcher-command')) {
          return primary ? { kind: 'ignored', reason: 'late_message_recalled' } : undefined;
        }
        // Re-evaluate talk permission after any awaited recall lookup so a
        // mid-flight /revoke cannot ride the pre-lookup isAllowed snapshot.
        isAllowed = canTalk(larkAppId, chatId, senderOpenId, undefined, humanSenderUnionId, chatType);
      }

      if (await tryHandleIntroduceCommand(larkAppId, message, senderOpenId)) {
        return commandConsumed();
      }

      if (await tryHandleReplyModeCommand(larkAppId, message, senderOpenId, isAllowed)) {
        return commandConsumed();
      }

      if (await tryHandleChatTabsCommand(larkAppId, message, senderOpenId, isAllowed)) {
        return commandConsumed();
      }

      if (await tryHandleMentionModeCommand(larkAppId, message, senderOpenId, isAllowed)) {
        return commandConsumed();
      }

      // Secretary v2：主人本人回复即消警（在 @ 闸之前，不 @ 秘书的回复也算；不改路由）。
      // 位置必须在 durable recovery 的 sender union-id 补全（本函数前段 lark-history
      // 腿）之后：secretary-v2 在 union 缺失时不清警，提前观察会空跑且不会再补观察。
      const ownerObservationSnapshot = data;
      runOrDeferInboundObservation(() => {
        observeSecretaryV2OwnerMessage(larkAppId, ownerObservationSnapshot, config.session.dataDir);
      });

      // 替身静默（互@/免触发）放在消警观察之后、秘书命令之前：被静默的主人回复
      // 仍完成秘书消警，但不进入会话路由与后续命令。/ 开头的斜杠命令已在静默谓词放行。
      if (shouldSilenceSubstituteMention(larkAppId, data)) return;

      if (await tryHandleSecretaryV2Command(larkAppId, message, sender, config.session.dataDir)) {
        return commandConsumed();
      }

      if (await tryHandleAssistantCommand(larkAppId, message, senderOpenId, isAllowed)) {
        return;
      }

      if (await tryHandleSubstituteCommand(larkAppId, message, senderOpenId)) {
        return commandConsumed();
      }

      // /grant、/revoke — 群内授权元命令。在路由/spawn 之前拦截（仅 owner，需明确 @ 本 bot），
      // 否则会被当成 prompt 喂给 CLI 会话。
      if (await tryHandleGrantCommand(larkAppId, message, senderOpenId)) {
        return commandConsumed();
      }

      // /invite — 把群外 bot 拉进本群的元命令。与 /grant 同款拦截模型（仅 owner，
      // 需明确 @ 本 bot），防止进路由/spawn，也防多 bot 重复执行拉人。
      if (await tryHandleInviteCommand(larkAppId, message, senderOpenId)) {
        return commandConsumed();
      }

      logger.debug('Received message:', message);

      // Diagnostic: record the Lark quote-bubble UI quirk where root_id
      // appears without thread_id. decideRouting now treats this as
      // "no thread" (chat-scope / topic / new-topic depending on context),
      // which is the authoritative behavior. Logging it here so we can spot
      // any future surprise in the wild.
      if (message.root_id && !larkThreadReply(message)) {
        logger.info(
          `[routing] root_id w/o thread_id (Lark UI quirk, treating as top-level): ` +
          `msg=${messageId.substring(0, 12)} chat=${chatId.substring(0, 12)} ` +
          `type=${chatType} root=${String(message.root_id).substring(0, 12)} ` +
          `parent=${String(message.parent_id ?? '').substring(0, 12)}`,
        );
      }

      const decision = await decideRoutingWithSource(larkAppId, message, sender?.sender_id?.open_id, primary?.context.chatModeAttempt);
      const routing: { scope: 'thread' | 'chat'; anchor: string } = {
        scope: decision.scope,
        anchor: decision.anchor,
      };
      const rootlessTopicRecovery = isAllowed
        ? recoverRootlessTopicRouting(handlers, larkAppId, message, routing)
        : null;
      const rootlessTopicRecoveryIsCurrent = () => !!rootlessTopicRecovery
        && routing.scope === rootlessTopicRecovery.scope
        && routing.anchor === rootlessTopicRecovery.anchor;
      let routingSource = rootlessTopicRecovery ? 'real-thread' : decision.source;
      // Default/chat-mode DMs normally stay in one flat chat-scope session, even
      // when Lark supplies root_id + thread_id. An explicitly seeded topic (for
      // example via /t) is the exception: an app-scoped /t provenance marker or
      // an active session at that root makes later replies continue thread-scope
      // instead of running in the unrelated DM chat context. The durable marker
      // also covers bare /t, which intentionally materializes a topic without a
      // Session. Match the chat as well as the complete root ID; ordinary DM
      // topics retain the flat behavior.
      // Legacy provenance backfill is a durable state mutation, so keep it
      // behind the same permission gate as message delivery.
      if (isAllowed && await promoteExplicitP2pTopicIfNeeded({
        larkAppId, chatId, chatType, message, routing, routingSource,
      })) {
        routingSource = 'real-thread';
      }
      let replyRootId: string | undefined;
      // 私聊 chat 模式：会话是扁平连续的(整段 DM 一个 chat-scope 会话),但如果这条
      // 消息本身是在某个已存在的话题里回复的(root_id+thread_id),可见回复必须落回
      // 那个话题里,而不是漏到 DM 顶层。decideRouting 已把 scope 折成 chat(会话扁平
      // 语义不变),这里只补 replyRootId 让 sendReply 用 reply_in_thread 锚回话题根。
      // 群聊侧的同类保留由 maybeFold / alias 分支处理(它们 gate chatType==='group',
      // 私聊走不到),故私聊必须在此单独补。仅 p2p:群顶层消息不该被强行塞进话题。
      const dmThreadReply = larkThreadReply(message);
      if (routing.scope === 'chat' && chatType === 'p2p' && dmThreadReply) {
        replyRootId = dmThreadReply.rootMessageId;
      }
      const explicitlyMentionedThisBot = isBotMentioned(larkAppId, message, senderOpenId);
      const messageListener = chatType === 'group'
        ? await evaluateMessageListenerWithDocumentTitles({
            bot: getBot(larkAppId),
            chatId,
            message,
            senderOpenId,
            senderTypeRaw: sender?.sender_type,
            explicitlyMentionedThisBot,
          })
        : undefined;
      if (messageListener) {
        routing.scope = messageListener.replyMode === 'chat' ? 'chat' : 'thread';
        routing.anchor = messageListener.replyMode === 'chat' ? chatId : messageId;
        routingSource = messageListener.replyMode === 'chat' ? 'regular-group-chat' : 'topic-chat';
        replyRootId = undefined;
        logger.info(
          `[message-listener:${larkAppId}] matched chat=${chatId.substring(0, 12)} ` +
          `msg=${messageId.substring(0, 12)} sender=${senderOpenId?.substring(0, 12) ?? '-'}`,
        );
      }
      // Cheap in-memory gate FIRST: skip the getChatMode roundtrip and the
      // per-chat toggle disk read entirely for bots that never configured a
      // substitute target (the overwhelming majority on the hot path).
      const substituteCfg = resolveEffectiveSubstituteMode(larkAppId);
      const nativeP2pConfig = substituteCfg?.personalSubstitute;
      if (isAllowed && substituteCfg && nativeP2pConfig
          && chatType === 'p2p' && sender?.sender_type === 'user'
          && personalSubstituteNativeP2pActive(nativeP2pConfig)
          && personalSubstituteNativeP2pOwner({ targets: substituteCfg.targets })?.openId
          && SUBSTITUTE_TRIGGER_MESSAGE_TYPES.has(message.message_type ?? message.msg_type)) {
        const nativeP2pText = stripLeadingMentions(
          (extractMessageTextForRouting(message) ?? '').trim(), message?.mentions ?? [],
        ).trim();
        const nativeP2pPrefixes = effectivePersonalSubstituteSceneTriggerPrefixes(nativeP2pConfig, 'p2p');
        const nativeIdentity = {
          openId: sender.sender_id?.open_id,
          userId: sender.sender_id?.user_id,
          unionId: sender.sender_id?.union_id,
          senderType: sender.sender_type,
        };
        // Prefix-required mode preserves ordinary direct-Bot chat until the
        // sender shows personal intent. Native no-prefix mode owns only guest
        // candidates: an owner's ordinary DM always needs an explicit prefix,
        // even when dmRequirePrefix is relaxed for colleagues.
        const nativeCatchAll = !isPersonalSubstituteNativeOwnerSender(substituteCfg, nativeIdentity)
          && (nativeP2pPrefixes.length === 0 || nativeP2pConfig.dmRequirePrefix === false);
        if (nativeCatchAll || matchPersonalSubstitutePrefix(nativeP2pText, nativeP2pPrefixes)) {
          logger.info(`[personal-substitute:${larkAppId}] native P2P owns Bot WS DM msg=${messageId}`);
          return;
        }
      }
      if (isAllowed && chatType === 'p2p' && sender?.sender_type === 'user'
          && substituteCfg?.personalSubstitute?.transport === 'platform'
          && substituteCfg.personalSubstitute.inboundTransport === undefined
          && substituteCfg.personalSubstitute.enableDm !== false) {
        const platformP2pText = stripLeadingMentions(
          (extractMessageTextForRouting(message) ?? '').trim(), message?.mentions ?? [],
        ).trim();
        const platformP2pSignatureText = extractPostSignatureText(message) ?? platformP2pText;
        // Explicit intent is consumed independently of the remaining admission
        // gates: a policy-rejected personal request must never become a Bot turn.
        if (matchPersonalSubstitutePrefix(platformP2pText,
          effectivePersonalSubstituteSceneTriggerPrefixes(substituteCfg.personalSubstitute, 'p2p'))) {
          const identity = {
            openId: sender.sender_id?.open_id,
            userId: sender.sender_id?.user_id,
            unionId: sender.sender_id?.union_id,
            senderType: sender.sender_type,
          };
          const knownOwnerEcho = isPersonalSubstituteOwnerMessage(larkAppId, chatId, messageId);
          if (knownOwnerEcho || isSignedPersonalSubstituteMessage(
            substituteCfg, identity, platformP2pSignatureText, getBot(larkAppId).config.steward?.ownerSendSignature,
          )) return;
          if (await skipIfLateInboundMessageGone('personal-substitute-p2p-unsupported')) {
            return primary ? { kind: 'ignored', reason: 'late_message_recalled' } : undefined;
          }
          await replyMessage(
            larkAppId,
            messageId,
            t('cmd.personalSubstitute.platform_p2p_unsupported', undefined, localeForBot(larkAppId)),
            'text',
          ).catch(error => logger.debug(`[personal-substitute:${larkAppId}] platform P2P notice failed: ${error instanceof Error ? error.message : String(error)}`));
          return;
        }
      }
      const substituteMention = chatType === 'group' ? resolveSubstituteMention(substituteCfg, message) : undefined;
      // A mentionless explicit prefix is an addressed personal-substitute request,
      // including when per-chat/chat-mode gates prevent trigger resolution below.
      // Ordinary prefix-free chat must retain its normal Bot route.
      const { ownerBang: ownerBangCandidate, ownerQuestion: ownerQuestionCandidate,
        unprefixed: personalMentionlessUnprefixedCandidate } = mentionlessSubstituteCandidates(larkAppId, substituteCfg, message, chatId, sender);
      const personalMentionlessPrefixCandidate = chatType === 'group'
        && substituteCfg?.personalSubstitute?.requireMention === false
        && substituteCfg.personalSubstitute.enableGroup !== false
        && SUBSTITUTE_TRIGGER_MESSAGE_TYPES.has(message.message_type ?? message.msg_type)
        && !substituteMention
        && !!matchPersonalSubstitutePrefix(
          personalGateText(message),
          effectivePersonalSubstituteSceneTriggerPrefixes(substituteCfg.personalSubstitute, 'group'),
        );
      const personalEmptyPrefixGroupRoute = chatType === 'group'
        && !!substituteCfg?.personalSubstitute
        && effectivePersonalSubstituteSceneTriggerPrefixes(substituteCfg.personalSubstitute, 'group').length === 0
        && SUBSTITUTE_TRIGGER_MESSAGE_TYPES.has(message.message_type ?? message.msg_type);
      if (personalEmptyPrefixGroupRoute) {
        // A missing trigger conflates policy rejection with an owner echo. Check
        // the same authenticated identity, persisted message id and signature
        // projection before any explicit-empty-prefix group route can claim the
        // event. This includes direct @Bot + @target, whose mention disables the
        // mentionless candidate but must never make an echo visible as Bot input.
        const echoText = stripLeadingMentions(
          (extractMessageTextForRouting(message) ?? '').trim(), message?.mentions ?? [],
        ).trim();
        const echoSignatureText = extractPostSignatureText(message) ?? echoText;
        const identity = {
          openId: sender?.sender_id?.open_id,
          userId: sender?.sender_id?.user_id,
          unionId: sender?.sender_id?.union_id,
          senderType: sender?.sender_type,
        };
        let stewardSignature: string | undefined;
        try { stewardSignature = getBot(larkAppId).config.steward?.ownerSendSignature; } catch { /* config lookup already gated */ }
        if (isPersonalSubstituteOwnerMessage(larkAppId, chatId, messageId)
            || isSignedPersonalSubstituteMessage(substituteCfg, identity, echoSignatureText, stewardSignature)) {
          logger.info(`[personal-substitute:${larkAppId}] owner echo kept silent before ordinary routing msg=${messageId}`);
          return;
        }
      }
      const configuredIntentPlugin = getBot(larkAppId).config.substituteIntentPlugin;
      const intentPlugin = substituteMention && configuredIntentPlugin;
      const auditSubstituteRoute = (reason: SubstituteRouteReason, ignored = false) => {
        if (!intentPlugin || !isAllowed || sender?.sender_type !== 'user') return;
        logger.info(`[substitute-intent:${larkAppId}] ${ignored ? 'ignored' : 'passed'} reason=${reason} msg=${messageId.substring(0, 12)}`);
        recordSubstituteRoute(config.session.dataDir, larkAppId, { messageId, chatId, reason, ignored });
      };
      let substituteChatMode: 'group' | 'topic' | undefined;
      let personalOrdinaryRouteNeedsDedup = false;
      // Personal DM substitution belongs to authenticated human↔human ingress.
      // Native P2P is the one explicit exception: the native-owned candidates
      // above have already yielded this Bot WS DM; every other human→Bot DM keeps
      // its ordinary private-chat / p2pMode=group route.
      // chats 白名单在 getChatMode 之前（纯内存判断走在 API roundtrip 前），
      // 对普通群与话题群统一生效：白名单是「替身可触发的群」清单，与群形态无关。
      if (substituteCfg?.enabled === true && chatType === 'group'
          && substituteCfg.personalSubstitute?.enableGroup !== false
          && isSubstituteAllowedChat(substituteCfg, chatId)) {
        const chatModeResolution = await resolveEventChatModeWithFallback(larkAppId, chatId, primary?.context.chatModeAttempt);
        const chatMode = chatModeResolution.mode;
        const modeSupported = chatMode === 'group' || chatMode === 'topic';
        // Cold lookup failures resolve to an unconfirmed group fallback. The
        // new all-message candidate fails OPEN to ordinary Bot routing; explicit
        // prefix / @target candidates keep their previous fallback behavior.
        const unconfirmedUnprefixedCandidate = personalMentionlessUnprefixedCandidate && chatModeResolution.fallback;
        if (unconfirmedUnprefixedCandidate) personalOrdinaryRouteNeedsDedup = true;
        if (modeSupported && !unconfirmedUnprefixedCandidate && isSubstituteEnabledForChat(larkAppId, chatId)) {
          substituteChatMode = chatMode as 'group' | 'topic';
        }
      }
      // 黑名单硬静默：命中黑名单的群里，一条「本该触发替身」的消息（@ 到了配置的
      // 替身对象、但没有直接 @ 本 bot）必须当作没读到——直接 return，不只是清 trigger。
      // 只清 trigger 不够：消息会继续 fall-through 到通用群消息门，若 bot 在该群有活跃
      // 会话 / 是 solo 群 / mentionMode 放开，仍会被喂进去并弹卡片（用户实测现象）。
      // 直接 @ 本 bot（explicitlyMentionedThisBot）不受影响：黑名单只静音替身代答，
      // 不静音「直接找 bot 问问题」。/substitute 命令已在上方 command 处理器拦截。
      if (substituteCfg?.enabled === true
          && chatType === 'group'
          && !explicitlyMentionedThisBot
          && isSubstituteExcludedChat(substituteCfg, chatId)
          && substituteMention) {
        auditSubstituteRoute('excluded_chat', true);
        logger.info(
          `[substitute:${larkAppId}] excluded chat — dropping @target message ` +
          `msg=${messageId.substring(0, 12)} chat=${chatId.substring(0, 12)}`,
        );
        reportMentionDrop({
          larkAppId, botOpenId: getBot(larkAppId).botOpenId, message, reason: 'substitute_excluded_chat', senderOpenId,
        });
        return;
      }
      // 运行态 per-chat off：同上，只 @配置替身对象、未直接 @本 bot 的消息必须让路。
      // 仅清 substituteTrigger 不够——通用 relax 仍可能因 mentionMode=never/ambient/topic、
      // 已有活跃会话或 solo-group bypass 放行，导致用户在本群关掉替身后，@替身对象
      // 仍被送进会话并产生可见回复。这里只丢弃这一类消息，不做全群静音；直接 @本 bot
      // 不受影响（explicitlyMentionedThisBot 为真时不进入本 gate）。
      if (substituteCfg?.enabled === true
          && chatType === 'group'
          && !explicitlyMentionedThisBot
          && isSubstituteAllowedChat(substituteCfg, chatId)
          && !isSubstituteEnabledForChat(larkAppId, chatId)
          && substituteMention) {
        auditSubstituteRoute('chat_disabled', true);
        logger.info(
          `[substitute:${larkAppId}] per-chat off — dropping @target message ` +
          `msg=${messageId.substring(0, 12)} chat=${chatId.substring(0, 12)}`,
        );
        reportMentionDrop({
          larkAppId, botOpenId: getBot(larkAppId).botOpenId, message, reason: 'substitute_chat_off', senderOpenId,
        });
        return;
      }
      let substituteTrigger = substituteChatMode
        // Keep the same snapshot across getChatMode's async lookup: mixing
        // old keywords with newly saved targets can bypass the hand-off gate.
        ? resolveSubstituteTrigger(larkAppId, message, substituteCfg, sender)
        : undefined;
      // This candidate explicitly excludes substituteMention, so a direct Bot
      // request here has only the synthetic human target. Keep direct @Bot on
      // its ordinary identity route; @Bot + @target remains an intentional
      // substitute hand-off. Clear before creating the personal dedup claim.
      const personal = substituteCfg?.personalSubstitute;
      const unified = pluginReadsSubstituteGroups(personal);
      if (explicitlyMentionedThisBot && !substituteMention
          && (ownerBangCandidate || unified || personalMentionlessUnprefixedCandidate
            || (ownerQuestionCandidate && personal?.requireMention !== false))) {
        substituteTrigger = undefined;
        personalOrdinaryRouteNeedsDedup = !unified;
      }
      // Yield before the shared lease. Recovered history yields too: the daemon
      // refuses a Bot WS copy of a question that another reader is set to answer.
      if (substituteTrigger?.personalSubstitute
          && (unified || personal?.inboundTransport === 'platform')) return;
      if (substituteTrigger?.personalSubstitute === true && substituteTrigger.personalEvidence) {
        const evidence = substituteTrigger.personalEvidence;
        const claim = personalSubstituteMessageDedup(larkAppId).claimWithLease({
          larkAppId,
          source: 'bot-ws',
          chatId,
          senderId: evidence.sender.openId ?? evidence.sender.userId ?? evidence.sender.unionId ?? 'unknown',
          text: evidence.gateText,
          createdAtMs: Number(message.create_time) || Date.now(),
          eventId: typeof data?.header?.event_id === 'string' ? data.header.event_id : undefined,
          messageIds: [message.message_id],
        });
        if (!claim.claimed) {
          logger.info(`[personal-substitute:${larkAppId}] duplicate bridge/WS message kept silent msg=${messageId}`);
          return;
        }
        personalDedupClaim = claim;
      }
      if (substituteTrigger?.personalSubstitute === true && substituteTrigger.personalEvidence
          && substituteCfg?.personalSubstitute) {
        const evidence = substituteTrigger.personalEvidence;
        const { resolveSubstituteChatTrust } = await import('../../services/substitute-chat-trust.js');
        const trust = evidence.bridge
          ? { external: evidence.bridge.external }
          : await resolveSubstituteChatTrust(larkAppId, chatId);
        const admission = personalSubstituteTrustAdmission(
          substituteCfg.personalSubstitute,
          trust,
          { ownerSender: isPersonalSubstituteOwnerSender(substituteCfg, evidence.sender) },
        );
        // Keep an external-disabled candidate on the read-only slot; daemon
        // admission remains the authority that silently refuses the turn.
        const readOnly = evidence.ownerBang === true || !admission.allow || admission.readOnly;
        substituteTrigger.sessionLane = personalSubstituteSessionLaneForTurn(
          readOnly, substituteCfg.personalSubstitute, evidence.chatType,
        );
      }
      let bareCommandSessionLane: import('../../core/personal-substitute-session-lane.js').PersonalSubstituteSessionLane | undefined;
      let bareCommandTrust: import('../../core/substitute-mode-policy.js').SubstituteReadOnlyTurnPolicy | undefined;
      let bareCommandRequestedFingerprint: string | undefined;
      const bareCommandPolicyFingerprint = (mode: typeof substituteCfg) => JSON.stringify({
        readOnlyTools: mode?.personalSubstitute?.readOnlyTools !== false,
        guestToolPolicy: mode?.personalSubstitute?.effectiveGuestToolPolicy ?? null,
        allowExternal: mode?.personalSubstitute?.allowExternal === true,
        transport: mode?.personalSubstitute?.transport ?? null,
        inboundTransport: mode?.personalSubstitute?.inboundTransport ?? null,
        // Owner authentication reads the composed target list, which may inherit
        // legacy targets when the global personal block does not carry its own.
        targets: (mode?.targets ?? []).map(target => [
          target.appId ?? '', target.openId ?? '', target.userId ?? '', target.unionId ?? '',
        ].join(':')).sort(),
      });
      const bareCommandSender = () => ({
        openId: sender?.sender_id?.open_id,
        userId: sender?.sender_id?.user_id,
        unionId: sender?.sender_id?.union_id,
        senderType: sender?.sender_type,
      });
      // Whether the bot is a participant here at all, in anyone's session.
      const ownsTopic = (at: string) => ownsVisibleAnchor(at, exact => handlers.isSessionOwner?.(exact, larkAppId) ?? false);
      const sessionOwnershipAnchor = () => {
        const lane = substituteTrigger?.personalSubstitute === true
          ? substituteTrigger.sessionLane
          : bareCommandSessionLane;
        const botDecision = resolveRoutingBotReadOnly(
          larkAppId, senderOpenId, sender?.sender_type,
          substituteRoutingReadOnly({
            substituteTrigger,
            substituteMode: substituteCfg,
            personalSubstituteLane: lane,
          }),
          lane !== undefined,
        );
        if (botDecision) return botReadOnlySessionRoutingAnchor(routing.anchor, botDecision.lane);
        return lane ? personalSubstituteSessionRoutingAnchor(routing.anchor, lane) : routing.anchor;
      };
      // Slash-command exemption predates the keyword gate: the "@目标" inside
      // `/solve @someone …` is a command argument rather than a substitute
      // hand-off, so the message keeps its ordinary routing (see mention-mode
      // docs). Resolve it before the keyword-miss hard stop, otherwise turning
      // keywords on would make such command messages disappear instead of
      // reaching the normal session. The parse only runs when a substitute
      // mention is present, so the hot path is unchanged.
      const substituteRawText = substituteMention ? extractMessageTextForRouting(message) : null;
      const substituteStripped = substituteRawText
        ? stripLeadingMentions(substituteRawText.trim(), message?.mentions ?? []).trim()
        : '';
      const mentionlessSlash = substituteStripped.startsWith('/');
      if (substituteMention && !explicitlyMentionedThisBot && !mentionlessSlash
          && !matchesSubstituteKeywords(substituteCfg?.keywords, message)) {
        auditSubstituteRoute('keyword_miss', true);
        // A keyword miss is a hand-off to the person, including owned topics,
        // mentionMode=never and solo groups. Do not fall through to auto-reply.
        logger.debug(`[substitute:${larkAppId}] keyword miss — dropping @target message msg=${messageId.substring(0, 12)}`);
        reportMentionDrop({
          larkAppId, botOpenId: getBot(larkAppId).botOpenId, message, reason: 'substitute_keyword_miss', senderOpenId,
        });
        return;
      }
      if (substituteTrigger && !explicitlyMentionedThisBot && mentionlessSlash
          && substituteTrigger.personalSubstitute !== true) {
        substituteTrigger = undefined;
      }
      // A global personal rule that did not admit this candidate must not fall
      // through to an owned/ambient session and produce a Bot reply. Direct
      // @this-Bot requests retain their ordinary route. The unprefixed
      // mentionless candidate is only silenced where the substitute lane is
      // actually active (per-chat on, supported chat mode), so scene-disabled
      // chats keep their ordinary Bot routing. Note this
      // also fails OPEN when chat-mode resolution errors: substituteChatMode
      // stays undefined, whereas an explicit prefix candidate stays fail-closed
      // because the user typed a personal trigger token.
      if (substituteCfg?.personalSubstitute && !substituteTrigger && !explicitlyMentionedThisBot
          && sender?.sender_type === 'user'
          && chatType === 'group'
          && (!!substituteMention
            || ownerBangCandidate
            || ownerQuestionCandidate
            || personalMentionlessPrefixCandidate
            || (personalMentionlessUnprefixedCandidate && !!substituteChatMode))) {
        logger.info(`[personal-substitute:${larkAppId}] trigger gates kept message silent msg=${messageId.substring(0, 12)} chat=${chatId.substring(0, 12)}`);
        return;
      }
      const bareCommandRoutingText = extractMessageTextForRouting(message);
      const bareCommandStrippedText = bareCommandRoutingText
        ? stripLeadingMentions(bareCommandRoutingText.trim(), message?.mentions ?? []).trim()
        : '';
      // Direct @Bot commands and Bot DMs must address the same session as ordinary
      // input. Only unaddressed group commands need a sender-specific substitute
      // lane. Resolve it before ownership probes so the ownership anchor and the
      // final context use the same privilege suffix.
      if (!substituteTrigger && bareCommandStrippedText.startsWith('/') && !messageListener
          && chatType === 'group' && !explicitlyMentionedThisBot
          && substituteCfg?.personalSubstitute && sender?.sender_type === 'user') {
        // Slash commands are not substitute turns and deliberately have no
        // substituteTrigger. Select their process-isolation lane from the same
        // authenticated sender and current trust evidence without changing
        // daemon command admission or inventing a read-only turn policy.
        bareCommandRequestedFingerprint = bareCommandPolicyFingerprint(substituteCfg);
        const { resolveSubstituteChatTrust } = await import('../../services/substitute-chat-trust.js');
        const trust = await resolveSubstituteChatTrust(larkAppId, chatId);
        const currentMode = resolveEffectiveSubstituteMode(larkAppId);
        const currentPolicy = currentMode?.personalSubstitute;
        if (!currentPolicy || bareCommandPolicyFingerprint(currentMode) !== bareCommandRequestedFingerprint) {
          // A policy edit during the trust await revokes this command's route.
          // Never execute it against the old unrestricted lane or guess a new lane.
          logger.info(`[personal-substitute:${larkAppId}] policy changed before bare command dispatch; dropping msg=${messageId}`);
          return;
        }
        const admission = personalSubstituteTrustAdmission(currentPolicy, trust, {
          ownerSender: isPersonalSubstituteOwnerSender(currentMode, bareCommandSender()),
        });
        if (!admission.allow) {
          logger.info(`[personal-substitute:${larkAppId}] external chat disabled for bare command; dropping msg=${messageId}`);
          return;
        }
        bareCommandSessionLane = personalSubstituteSessionLaneForTurn(admission.readOnly, currentPolicy, 'group');
        bareCommandTrust = trust;
      }
      const isolateSubstituteTopics = substituteChatMode === 'group'
        && (getBot(larkAppId).config.substituteTopicSessions === true
          // A group may already own an unrestricted app-server. Never reuse
          // that runner or its context for a personal reply.
          || (getBot(larkAppId).config.cliId === 'codex-app' && substituteCfg?.personalSubstitute
            && substituteCfg.readOnlyTools === true));
      // A direct bot request keeps the regular-group policy even if the user
      // also mentions a configured substitute target in the same message.
      if (isolateSubstituteTopics && explicitlyMentionedThisBot) substituteTrigger = undefined;
      const substituteTopicSession = isolateSubstituteTopics && !messageListener && !!substituteTrigger;
      if (substituteTrigger) {
        if (substituteChatMode === 'group') {
          const topicRoot = larkThreadReply(message)?.rootMessageId ?? messageId;
          routing.scope = substituteTopicSession ? 'thread' : 'chat';
          routing.anchor = substituteTopicSession ? topicRoot : chatId;
          routingSource = substituteTopicSession ? 'regular-group-thread' : 'regular-group-chat';
          replyRootId = substituteTopicSession ? undefined : topicRoot;
        }
        // 话题群：保持 decideRouting 的 thread-scope/话题锚点不动——替身回合
        // 直接搭该话题自己的会话（无会话则由 handleNewTopic 新开），与普通群
        // 「搭群 chat-scope 会话」同构；回复天然落回本话题，无需 replyRootId。
        const configuredTargetId = substituteTrigger.target.appId
          ?? substituteTrigger.target.openId
          ?? substituteTrigger.target.userId
          ?? substituteTrigger.target.unionId
          ?? 'unknown';
        const configuredTargetForLog = JSON.stringify(configuredTargetId.slice(0, 128));
        logger.info(
          `[substitute:${larkAppId}] mention target=${configuredTargetForLog} ` +
          `msg=${messageId.substring(0, 12)} chat=${chatId.substring(0, 12)} → ${routing.scope === 'chat' ? 'chat-scope' : `topic thread=${String(routing.anchor).substring(0, 12)}`}`,
        );
      }

      const mentionModeForAlias = resolveGroupMentionMode(larkAppId, chatId);
      // A root lease makes this bot a mentionless participant for arbitration,
      // not just at the final @ gate. The final gate below re-checks ownership,
      // anchor equality and expiry before admitting the turn.
      const topicLeaseRootForAlias = routing.scope === 'thread' && chatType === 'group'
        ? larkThreadReply(message)?.rootMessageId
        : undefined;
      const ownsTopicLeaseRootForAlias = !!topicLeaseRootForAlias
        && ownsTopic(topicLeaseRootForAlias);
      const topicLeaseForAlias = isAllowed
        && !!topicLeaseRootForAlias
        && ownsTopicLeaseRootForAlias
        && isTopicLeaseActive(larkAppId, chatId, topicLeaseRootForAlias);
      // Un-@ human reply inside a managed subtopic (`imported` / `dispatch` /
      // `workstream`). Only bots that answer un-@ messages in groups at all
      // (own mention mode ≠ 'always', an active root lease, or `chatManagerEnabled`) consult the
      // cross-bot lookup, so ordinary 'always' workers keep their regular
      // routing and stay quiet without extra lookups.
      //   • A live免@ worker owns the subtopic → every other bot yields
      //     (worker first), including one that answered an explicit @ earlier
      //     in this topic; @ it again to hand the topic over.
      //   • Worker requires @ (or its thread session is closed) → a bot already
      //     continuing this root without @ (its own thread session here, or a
      //     shared-topic alias) keeps it; otherwise the project coordinator
      //     folds the reply into its chat-scope session and every other bot
      //     yields, so ambient/never bystanders cannot hijack the subtopic.
      //     In non-project groups, the chat manager only adds top-level
      //     addressing and does not take over another bot's imported topic.
      //   • Undecidable from this process ('unknown') → never fold, which could
      //     double-reply; bots without a claim yield.
      // Lookup errors fail open to the regular routing.
      let yieldToImportedTopicHandler = false;
      let importedTopicCoordinatorFolded = false;
      let topicLeaseMessageClaimEligible = false;
      let topicLeaseMessageClaimCandidate = false;
      // Finalized in the late gate; carried on RoutingContext so the atomic claim
      // write happens post external-authorization in dispatchHumanMessageViaHandlers.
      let topicLeaseClaimCandidacy: RoutingContext['topicLeaseClaim'];
      let aliasForRoot: { chatId: string; sessionId: string; anchor?: string } | null | undefined;
      let soloAliasGroupStats: { userCount: number; botCount: number } | null = null;
      const inboundMessageType = message.message_type ?? message.msg_type;
      const canAnswerGroupUnmentioned = mentionModeForAlias !== 'always'
        || getBot(larkAppId).config.chatManagerEnabled === true
        || topicLeaseForAlias;
      const unmentionedThreadReply = larkThreadReply(message);
      if (isAllowed
          && sender?.sender_type === 'user'
          && !!senderOpenId
          && inboundMessageType !== 'system'
          && !explicitlyMentionedThisBot
          && !messageListener
          && !substituteTrigger
          && canAnswerGroupUnmentioned
          && routing.scope === 'thread'
          && unmentionedThreadReply
          && chatType === 'group') {
        const rootId: string = unmentionedThreadReply.rootMessageId;
        const priorClaim = readTopicLeaseMessageClaim(messageId);
        if (priorClaim === 'claimed') return;
        if (priorClaim === 'unknown') {
          logger.warn(`[topic-lease:${larkAppId}] message-claim state unavailable; yielding msg=${messageId.substring(0, 12)}`);
          return;
        }
        topicLeaseMessageClaimEligible = true;
        const rootLeaseActivity = readTopicLeaseRootActivity(chatId, rootId);
        if (rootLeaseActivity === 'unknown') {
          logger.warn(`[topic-lease:${larkAppId}] root lease state unavailable; yielding msg=${messageId.substring(0, 12)}`);
          return;
        }
        topicLeaseMessageClaimCandidate = topicLeaseForAlias || rootLeaseActivity === 'active';
        let handoff: SubtopicMentionlessHandoff | null = null;
        try {
          if (!mentionsAnotherMember(larkAppId, message) || !(await mentionsOtherInChat())) {
            handoff = await handlers.resolveSubtopicMentionlessHandoff?.(rootId, chatId, larkAppId) ?? null;
          }
        } catch (err) {
          logger.warn(
            `[subtopic-mentionless-routing:${larkAppId}] subtopic handoff lookup failed root=${rootId.substring(0, 12)}; `
            + `keeping regular routing: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        if (handoff?.sourceAnswersWithoutMention === true) {
          yieldToImportedTopicHandler = true;
        } else if (handoff) {
          let continuesRoot = (mentionModeForAlias !== 'always' || topicLeaseForAlias)
            && ownsTopic(rootId);
          if (!continuesRoot && mentionModeForAlias !== 'always') {
            aliasForRoot = handlers.resolveReplyThreadAlias?.(rootId, chatId, larkAppId) ?? null;
            continuesRoot = !!aliasForRoot;
          }
          const coordinatorMayFold = handoff.coordinatorMayFold
            ?? (handoff.hasProjectCoordinator && handoff.isProjectCoordinator && handoff.sourceAnswersWithoutMention === false);
          if (continuesRoot) {
            // Keep the regular routing: this bot already continues this root.
          } else if (coordinatorMayFold) {
            // 话题群 has no chat-scope session to fold into; the coordinator
            // then keeps its regular thread routing.
            if (await getChatMode(larkAppId, chatId, { forceRefresh: true }) === 'group') {
              routing.scope = 'chat';
              routing.anchor = chatId;
              replyRootId = rootId;
              importedTopicCoordinatorFolded = true;
              logger.info(
                `[subtopic-mentionless-routing] un-@ reply in ${handoff.kind} subtopic root=${rootId.substring(0, 12)} `
                + `(owner=${handoff.sourceLarkAppId}) routed to coordinator=${larkAppId} chat=${chatId.substring(0, 12)}`,
              );
            }
          } else {
            yieldToImportedTopicHandler = true;
          }
        }
        topicLeaseMessageClaimCandidate ||= !!handoff;
      }

      // Shared-mode follow-up: a non-@ message inside a Lark thread can belong
      // to the regular group's chat-scope session when that root was registered
      // as a shared-topic alias. 'topic', 'never' and 'ambient' enable the
      // seamless no-@ fold-back below. The default 'always' policy still skips
      // it in ordinary multi-member groups, but a verified 1-human/1-bot group
      // is admitted by soloGroupMentionBypass later; fold FIRST in that case so
      // the bypass cannot create an orphan thread owner at the alias root.
      // Both the solo and topic/ambient paths yield to another in-chat @target.
      const sharedAliasFoldEligible = !substituteTopicSession
        && !explicitlyMentionedThisBot
        && !yieldToImportedTopicHandler
        && !importedTopicCoordinatorFolded
        && routing.scope === 'thread'
        && !!unmentionedThreadReply
        && chatType === 'group';
      let soloAlwaysAliasFold = false;
      if (sharedAliasFoldEligible
          && mentionModeForAlias === 'always'
          && isAllowed
          && !messageListener
          && !substituteTrigger
          && isSoloGroupMentionBypassEnabled(larkAppId, chatId)
          && ['chat', 'shared'].includes(resolveRegularGroupMode(larkAppId, chatId))
          && !ownsTopic(unmentionedThreadReply!.rootMessageId)) {
        const mentionsOther = mentionsAnotherMember(larkAppId, message)
          && await mentionsOtherInChat();
        if (!mentionsOther) {
          soloAliasGroupStats = await getGroupStats(larkAppId, chatId, {
            requireFresh: !!primary,
            revalidateSolo: mentionsAnotherMember(larkAppId, message),
          });
          soloAlwaysAliasFold = soloAliasGroupStats.userCount <= 1 && soloAliasGroupStats.botCount <= 1;
        }
      }
      if (sharedAliasFoldEligible
          && (mentionModeForAlias !== 'always' || soloAlwaysAliasFold)
          && !((mentionModeForAlias === 'topic' || mentionModeForAlias === 'ambient') && await mentionsOtherInChat())) {
        const alias = aliasForRoot !== undefined
          ? aliasForRoot
          : handlers.resolveReplyThreadAlias?.(message.root_id, chatId, larkAppId) ?? null;
        if (alias) {
          const freshMode = await getChatMode(larkAppId, chatId, { forceRefresh: true });
          if (freshMode === 'group') {
            routing.scope = 'chat';
            routing.anchor = alias.anchor ?? alias.chatId;
            replyRootId = message.root_id;
            logger.info(`[reply-mode] alias root=${message.root_id.substring(0, 12)} → chat=${alias.chatId.substring(0, 12)} session=${alias.sessionId.substring(0, 8)}`);
          }
        }
      }

      // 话题群 → 普通群 (reverse conversion). Symmetric to the forward check
      // below: when decideRouting lands on thread-scope purely because the
      // *cached* chat_mode said 'topic' (no real thread_id on the message
      // either — i.e. this would seed a brand-new thread), our 5-min cache
      // may be stale from before a flip-back to 普通群. Re-verify with
      // forceRefresh; if Lark now reports 'group', flatten to chat-scope so
      // the bot doesn't keep wrapping every top-level reply in a fresh
      // Lark topic via reply_in_thread.
      //
      // Skip when there's a real thread_id (authoritative thread signal,
      // can't be cache-stale) or when chatType is p2p (DMs always thread).
      // Runs BEFORE /t override so a `@bot /t …` in a now-flat 普通群 still
      // gets the explicit topic seed it asked for.
      //
      // Source gate: the {thread, anchor=messageId} shape is also produced by
      // a regular group's deliberate `new-topic` reply mode
      // (decision.source === 'regular-group-thread'), not only by a stale
      // cached topic-chat. Without this check every admitted top-level message
      // in such a group paid a redundant forceRefresh chat.get and logged a
      // bogus 'topic' → 'group' flip. Only cached topic seeds are eligible —
      // mirroring the bot-sender auto-start branch (seedDecision.source).
      // messageListener and substitute sessions are excluded explicitly;
      // rootless-topic recovery only applies to native-topic messages that
      // carry thread_id, which the !message.thread_id clause also excludes.
      // Hence routingSource is still decision.source here and the two are
      // equivalent under these conditions.
      let chatModeFallback = decision.chatModeFallback === true;
      if (
        !messageListener && !substituteTopicSession &&
        routingSource === 'topic-chat' &&
        routing.scope === 'thread' &&
        routing.anchor === messageId &&
        !message.thread_id &&
        chatType === 'group' &&
        !decision.chatModeStale
      ) {
        const fresh = await resolveChatModeWithFallbackCompat(larkAppId, chatId, { forceRefresh: true });
        if (fresh.mode === 'group') {
          const rerouted = regularGroupRouting(larkAppId, messageId, chatId);
          // new-topic mode returns the same {thread, anchor=messageId} shape,
          // so "rerouting as X-scope" would describe a change that did not
          // happen. Only phrase it as a reroute when scope/anchor actually
          // differ (chat/chat-topic modes flatten to chat-scope).
          const routingChanged = rerouted.scope !== routing.scope
            || rerouted.anchor !== routing.anchor;
          const routingOutcome = routingChanged
            ? `rerouting msg=${messageId.substring(0, 12)} as ${rerouted.scope}-scope`
            : `keeping ${routing.scope}-scope routing for msg=${messageId.substring(0, 12)} `
              + '(regular-group new-topic mode keeps this fresh-topic seed)';
          if (fresh.fallback) {
            chatModeFallback = true;
            logger.warn(
              `[chat-mode-fallback] ${chatId.substring(0, 12)} forceRefresh fell back to unconfirmed 'group'; ` +
              routingOutcome,
            );
          } else {
            logger.info(
              `[chat-mode-converted] ${chatId.substring(0, 12)} chat_mode flipped 'topic' → 'group'; ` +
              routingOutcome,
            );
          }
          routing.scope = rerouted.scope;
          routing.anchor = rerouted.anchor;
          routingSource = rerouted.source;
        }
      }

      // 主动开工 — 场景②: capture only genuine topic-group seeds NOW, before
      // `/t` or the regular-group new-topic mode can create the same
      // {thread, anchor=messageId} shape in a regular group. autoStartOnNewTopic
      // is deliberately limited to 话题群.
      const autoTopicSeedScope = routingSource === 'topic-chat' ? routing.scope : 'chat';
      const autoTopicSeedAnchor = routingSource === 'topic-chat' ? routing.anchor : chatId;

      // /t / /topic in 普通群: flip routing to thread-scope so the bot's
      // first reply seeds a fresh Lark thread, even if a chat-scope session
      // is currently active in this chat.
      const forceTopicApplied = substituteTrigger
        ? false
        : await maybeApplyForceTopicOverride(routing, message, messageId, larkAppId, handlers.validateTopicHeader);
      if (forceTopicApplied) {
        if (rootlessTopicRecovery && !rootlessTopicRecoveryIsCurrent()) routingSource = decision.source;
        logger.info(`[/t] Force-topic override: msg=${messageId.substring(0, 12)} → thread-scope, anchor=msg`);
      }

      let ownsSession = rootlessTopicRecoveryIsCurrent()
        || (handlers.isSessionOwner?.(sessionOwnershipAnchor(), larkAppId) ?? false);

      const ownsThreadSessionBeforeFold = routing.scope === 'thread'
        ? (rootlessTopicRecoveryIsCurrent() || (handlers.isSessionOwner?.(sessionOwnershipAnchor(), larkAppId) ?? false))
        : false;
      // Same placement rule as the bot-sender path above.
      const crossChatTopicReply = larkTopicReply(message);
      const crossChatFollowUp = !forceTopicApplied
        && !ownsThreadSessionBeforeFold
        && !messageListener
        && !substituteTrigger
        && explicitlyMentionedThisBot
        && chatType === 'group'
        && crossChatTopicReply
        && evaluateTalk(larkAppId, chatId, senderOpenId, undefined, humanSenderUnionId, chatType).reason !== 'blocked'
        ? (handlers.resolveCrossChatFollowedThread?.(crossChatTopicReply, chatId, larkAppId) ?? null)
        : null;
      if (crossChatFollowUp) {
        isAllowed = true;
        routing.scope = crossChatFollowUp.scope;
        routing.anchor = crossChatFollowUp.anchor;
        routingSource = crossChatFollowUp.scope === 'chat' ? 'regular-group-chat' : 'real-thread';
        replyRootId = undefined;
        ownsSession = true;
        logger.info(
          `[cross-chat-thread:${larkAppId}] human @mention in chat=${chatId.substring(0, 12)} `
          + `root=${crossChatFollowUp.followedRootMessageId.substring(0, 12)} → `
          + `sourceChat=${crossChatFollowUp.sourceChatId.substring(0, 12)} session=${crossChatFollowUp.sourceSessionId.substring(0, 8)}`,
        );
      } else if (!substituteTopicSession && !importedTopicCoordinatorFolded && !yieldToImportedTopicHandler) {
        const foldedReplyRootId = await maybeFoldMentionedRegularGroupThreadToChat({
          larkAppId, chatId, chatType, message, routing, forceTopicApplied, mentionedThisBot: explicitlyMentionedThisBot, ownsThreadSession: ownsThreadSessionBeforeFold,
          answeredRootAtTopLevel: root => handlers.chatSessionAnsweredRootAtTopLevel?.(root, chatId, larkAppId) ?? false,
        });
        if (foldedReplyRootId) {
          replyRootId = foldedReplyRootId;
          ownsSession = handlers.isSessionOwner?.(sessionOwnershipAnchor(), larkAppId) ?? false;
        } else {
          const seedReplyRootId = await maybeApplySharedTopicSeed({
            larkAppId, chatId, chatType, message, senderOpenId, messageId, routing, forceTopicApplied,
            // 群监听命中的消息归属监听自己的会话路由（独立 thread/per_message 或 chat + autoClose），
            // 负责人 seed 不得把它并进群级会话；监听支路不传负责人回调即可保持原路由。
            chatManagerAddressed: messageListener ? undefined : chatManagerAddressed,
            mentionsOtherInChat,
            existingTopicRecovered: rootlessTopicRecoveryIsCurrent(),
          });
          if (seedReplyRootId) {
            replyRootId = seedReplyRootId;
            ownsSession = handlers.isSessionOwner?.(sessionOwnershipAnchor(), larkAppId) ?? false;
          }
        }
      }

      // 普通群 → 话题群 conversion detection. Lark group admins can flip
      // chat_mode at any time; our 30/5-min cache lags. If routing landed on
      // chat-scope AND we own a session at this chat, the chat-scope session
      // may be stale from before a conversion. Re-fetch chat_mode with
      // forceRefresh to confirm. If it's now 'topic', the session is dead:
      // sendMessage(chatId) at dispatch time would wrap each reply in a new
      // Lark topic (the user-reported bug). Evict the stale session, then
      // route this message as if it were a brand-new thread seed so
      // handleNewTopic spawns a thread-scope session anchored at messageId.
      // Gate on ownsSession to avoid an API roundtrip on every fresh inbound.
      // Skip p2p: a DM is always 'p2p' and can never be a topic group, so the
      // check can only waste a forceRefresh roundtrip (relevant now that
      // p2pMode==='chat' makes DMs land on chat-scope).
      if (!crossChatFollowUp && routing.scope === 'chat' && ownsSession && chatType !== 'p2p') {
        const freshMode = await getChatMode(larkAppId, chatId, { forceRefresh: true });
        if (freshMode === 'topic') {
          logger.info(
            `[chat-mode-converted] ${chatId.substring(0, 12)} chat_mode flipped 'group' → 'topic'; ` +
            `evicting stale chat-scope session and rerouting msg=${messageId.substring(0, 12)} as thread seed`,
          );
          try { handlers.onChatModeConverted?.(chatId, larkAppId); } catch (err) {
            logger.warn(`onChatModeConverted handler threw: ${err}`);
          }
          routing.scope = 'thread';
          routing.anchor = messageId;
          routingSource = 'topic-chat';
          // ownsSession was true on the stale chatId anchor; the new anchor
          // (messageId) is brand-new, so no current session owns it.
          ownsSession = false;
        }
      }

      const summaryCommandMatch = crossChatFollowUp ? undefined : await resolveSummaryCommandMatch({
        larkAppId,
        chatId,
        chatType,
        routingSource,
        message,
        senderOpenId,
      });
      const summaryCommandTriggered = !!summaryCommandMatch && isAllowed;

      const strippedRoutingText = bareCommandStrippedText;
      const isControlCommand = strippedRoutingText.startsWith('/');
      // 免@ 斜杠命令：复用守护进程自己的命令解析器取首 token，语义因此与 @ 路径
      // 完全一致 —— 带参数的 `/solve 修一下登录` 照样命中，而多行的命令清单 /
      // 带尖括号占位符的讨论文本（parseSlashCommandInvocation 里那两条规则）不会
      // 误触发。放行结算在下面群聊 @ 闸的 relax 里。
      const triggeredCommand = isControlCommand
        ? parseSlashCommandInvocation(strippedRoutingText)?.cmd
        : undefined;
      // 命令是不是排在所有 @ 之前 —— 用来区分 @ 的两种位置（两者的
      // mentionsAnotherMember 都为 true，光看那个布尔值分不出来）：
      //   `@张三 /solve 看看`  → 先点名再下命令，是把活儿交给张三 → 让路
      //   `/solve @张三 看看`  → 命令在前，@ 是命令的参数（让 bot 去找谁 / 处理谁）
      //                          → 仍然是发给本 bot 的，要触发
      // 判定必须回到原始 content：post 富文本的 @ 是独立的 `at` 节点，
      // extractMessageTextForRouting 只 join text 节点，拼出来的正文天然以命令开头，
      // 拿它做位置判断会把前导 @ 误判成「命令在最前」（见 commandPrecedesMentions）。
      const commandLeadsMessage = commandPrecedesMentions(message);
      // Require isAllowed before pairing: a root/parent-linked clarification
      // from a sender who was /revoked within the grace window must not consume
      // the seed from the buffer or overwrite the durable paired record. The
      // seed stays in the buffer and flushes on its original timer.
      const candidateForwardLinkIds: string[] = [];
      if (typeof message.root_id === 'string' && message.root_id) {
        candidateForwardLinkIds.push(message.root_id);
      }
      if (typeof message.parent_id === 'string' && message.parent_id && message.parent_id !== message.root_id) {
        candidateForwardLinkIds.push(message.parent_id);
      }
      if (
        !crossChatFollowUp
        && !yieldToImportedTopicHandler
        && !messageListener
        && !substituteTrigger
        && !forceTopicApplied
        && senderOpenId
        && isAllowed
        && candidateForwardLinkIds.length > 0
        && !isControlCommand
      ) {
        for (const linkId of candidateForwardLinkIds) {
          await waitForSeedRoutingGate(linkId);
        }
        let matchedLinkId: string | undefined;
        let peekedSeed: ForwardFollowupSeed<PendingForwardTopicPayload> | undefined;
        for (const linkId of candidateForwardLinkIds) {
          const candidate = forwardFollowups.peek({
            larkAppId,
            chatId,
            senderOpenId,
            rootId: linkId,
          });
          if (!candidate) continue;
          // Preserve root_id-only matching for legacy topic seeds; chat-forward
          // seeds match either root_id or parent_id.
          if (candidate.payload.forwardKind === 'chat-forward' || linkId === message.root_id) {
            matchedLinkId = linkId;
            peekedSeed = candidate;
            break;
          }
        }
        if (peekedSeed && matchedLinkId) {
          if (await skipIfLateInboundMessageGone('forward-followup-pair')) {
            return primary ? { kind: 'ignored', reason: 'late_message_recalled' } : undefined;
          }
          const pairingInput = {
            larkAppId,
            chatId,
            senderOpenId,
            rootId: matchedLinkId,
          };
          if (peekedSeed.payload.forwardKind === 'chat-forward') {
            if (routingSource === 'topic-chat' || resolveChatForwardFollowupWaitMs(config.daemon.forwardFollowupWaitMs) <= 0) {
              stalePendingSeed = forwardFollowups.take(pairingInput);
            } else {
              const groupRedirect = chatType === 'group'
                && resolveGroupMentionMode(larkAppId, chatId) !== 'never'
                && !explicitlyMentionedThisBot
                && await mentionsOtherInChat();
              if (!groupRedirect) {
                pairedForwardSeed = forwardFollowups.take(pairingInput);
              }
            }
          } else {
            const pairingMentionMode = resolveGroupMentionMode(larkAppId, chatId);
            const pairingDelayEnabled = usesForwardFollowupDelay(pairingMentionMode);
            const ambientRedirect = pairingDelayEnabled
              && pairingMentionMode === 'ambient'
              && !explicitlyMentionedThisBot
              && await mentionsOtherInChat();
            if (pairingDelayEnabled && !ambientRedirect) {
              pairedForwardSeed = forwardFollowups.take(pairingInput);
            } else if (!pairingDelayEnabled) {
              // A held auto-start seed pairs under any mention mode (#3784); any
              // other held seed here is stale (the chat left never/ambient).
              const held = forwardFollowups.take(pairingInput);
              if (held?.payload.autoTopicSeed) pairedForwardSeed = held;
              else stalePendingSeed = held;
            }
          }
        }
      }
      if (pairedForwardSeed) {
        // Keep the unpaired seed record intact on disk until all pre-dispatch
        // gates (`beforeSessionTurn`, summary prompt, etc.) succeed; only then
        // overwrite it with the paired payload before dispatching below.
        if (pairedForwardSeed.payload.forwardKind === 'chat-forward') {
          const seedCtx = pairedForwardSeed.payload.ctx;
          if (seedCtx.scope === 'chat') {
            routing.scope = 'chat';
            routing.anchor = seedCtx.anchor;
            routingSource = chatType === 'p2p' ? 'p2p' : 'regular-group-chat';
            replyRootId = replyRootId ?? seedCtx.replyRootId;
            ownsSession = handlers.isSessionOwner?.(sessionOwnershipAnchor(), larkAppId) ?? pairedForwardSeed.payload.ownsSession;
          } else {
            const p2pMode = getBot(larkAppId)?.config?.p2pMode;
            routing.scope = 'thread';
            routing.anchor = (p2pMode !== 'group' && message.root_id === pairedForwardSeed.messageId && message.thread_id)
              ? pairedForwardSeed.messageId
              : messageId;
            routingSource = 'p2p';
            replyRootId = undefined;
            ownsSession = handlers.isSessionOwner?.(sessionOwnershipAnchor(), larkAppId) ?? false;
          }
          logger.info(
            `[forward-followup] merged chat-forward seed=${pairedForwardSeed.messageId.substring(0, 12)} ` +
            `into msg=${messageId.substring(0, 12)} chat=${chatId.substring(0, 12)} scope=${routing.scope}`,
          );
        } else {
          // Topic-group forward seed (non chat-forward). The seed is the
          // top-level forwarding bubble; the clarification either is a genuine
          // reply INSIDE the topic rooted at that bubble (root_id + thread_id)
          // or a root-linked quote reply that lacks thread_id (the Lark
          // main-timeline quote quirk), which is not a native-topic reply.
          const mergedThreadReply = larkThreadReply(message);
          if (mergedThreadReply) {
            // Keep the real Lark topic root as the session anchor. Every later
            // reply in the topic carries root_id=<seed root>; anchoring at the
            // clarification messageId would mismatch those replies, so
            // mentionMode=topic's mention-free continuation is rejected and an
            // @-mention spawns a second session under the same thread (#6109).
            // This mirrors decideRoutingWithSource's real-thread decision.
            routing.scope = 'thread';
            routing.anchor = mergedThreadReply.rootMessageId;
            routingSource = 'real-thread';
            replyRootId = undefined;
            ownsSession = handlers.isSessionOwner?.(sessionOwnershipAnchor(), larkAppId) ?? false;
            logger.info(
              `[forward-followup] merged in-topic reply seed=${pairedForwardSeed.messageId.substring(0, 12)} ` +
              `into msg=${messageId.substring(0, 12)} root=${routing.anchor.substring(0, 12)} ` +
              `chat=${chatId.substring(0, 12)} ownsSession=${ownsSession}`,
            );
          } else {
            // The clarification becomes the visible Lark topic root. The earlier
            // forwarded seed is retained only as prompt context, so the bot never
            // emits a reply under the forwarding bubble itself.
            routing.scope = 'thread';
            routing.anchor = messageId;
            routingSource = 'topic-chat';
            replyRootId = undefined;
            ownsSession = false;
            logger.info(
              `[forward-followup] merged seed=${pairedForwardSeed.messageId.substring(0, 12)} ` +
              `into msg=${messageId.substring(0, 12)} chat=${chatId.substring(0, 12)}`,
            );
          }
        }
      }

      // Permission gating — same shape as before, just keyed on
      // `ownsSession` (anchor-aware) instead of "rootId presence":
      //
      //   ownsSession + 1v1 group → relax when solo-group bypass is enabled
      //   ownsSession + multi     → require @mention
      //   !ownsSession (group)    → require @mention + allowlist
      //   p2p                     → allowlist only
      // 免@ 斜杠命令的命中结果：在群聊闸里结算，随 ctx 下发给 daemon 渲染 prompt。
      let commandTrigger: CommandTriggerMatch | undefined;
      /** Set when this message is admitted only to answer a pending ask in its topic. */
      let askTextReplyOnly = false;
      /** Set when this message is admitted only as an autoStartOnNewTopic seed. */
      let autoTopicSeed = false;
      if (chatType === 'group') {
        const mentionMode = resolveGroupMentionMode(larkAppId, chatId);
        const soloGroupMentionBypass = isSoloGroupMentionBypassEnabled(larkAppId, chatId);
        // 消息里 @ 了别的具体成员时,缓存里的 1人1bot 可能已过期（「刚拉了新 bot、
        // 用户 @ 新 bot」窗口）,用 revalidateSolo 重查真实人数;但 @ 不等于对方在
        // 群里——飞书允许 @ 群外的人,重查后仍是 1人1bot 就照常走末条 solo 放行。
        // 缓存已是多人/多 bot 时直接用缓存,多 bot 群里的 @ 不会多打 API。
        const mentionsOtherSyntactic = mentionsAnotherMember(larkAppId, message);
        // #6123: a topic mention-free reply can arrive in the short window
        // after a held forward seed's grace timer deleted its buffer entry but
        // before the seed's handleNewTopic registered the root session. The
        // early ownsSession snapshot is false then, so the topic relax clause
        // below would drop the reply before the anchor serial queue could
        // re-check ownership. When this exact real-thread anchor has a flush in
        // flight, wait for its convergence and re-check ownership; only a
        // confirmed registration flips ownsSession. Brand-new topics with no
        // in-flight seed never enter this block and keep the @/autoStart gate.
        if (
          !ownsSession
          && isAllowed
          && !explicitlyMentionedThisBot
          && !mentionsOtherSyntactic
          && mentionMode === 'topic'
          && routing.scope === 'thread'
          && !!message.thread_id
          && typeof message.root_id === 'string'
          && message.root_id
          && routing.anchor === message.root_id
        ) {
          await waitForInFlightSeedFlush(routing.anchor);
          // Re-check talk access after the wait: a /revoke or block landing in
          // the convergence window must not ride the stale pre-wait snapshot.
          // On denial we leave ownsSession false so the ordinary access gate
          // below runs its fresh check (grant card / block) instead.
          const stillAllowed = canTalk(larkAppId, chatId, senderOpenId, undefined, humanSenderUnionId, chatType);
          isAllowed = stillAllowed;
          if (stillAllowed && (handlers.isSessionOwner?.(sessionOwnershipAnchor(), larkAppId) ?? false)) {
            ownsSession = true;
            logger.info(
              `[forward-followup] birth-window reply admitted after seed registration `
              + `root=${routing.anchor.substring(0, 12)} msg=${messageId.substring(0, 12)}`,
            );
          }
        }
        let stats: { userCount: number; botCount: number } | null = soloAliasGroupStats;
        if (!stats && soloGroupMentionBypass && ownsSession && !replyRootId && mentionMode !== 'never') {
          stats = await getGroupStats(larkAppId, chatId, { requireFresh: !!primary, revalidateSolo: mentionsOtherSyntactic });
        }
        // ambient / 已拥有话题的 topic 条款及单话题限时租约要用 mentionsOther：
        // @ 的对象都不在本群时不算点名让路，按群内成员核验。免@ 命令的让路判定
        // （commandYieldsToMention）只在候选命令真的命中后才核验——默认 always 的
        // bot 收到「@别的 bot /status」时用不上这个结果，不为它拉名单。
        const leasedRootId = routing.scope === 'thread'
          && typeof message.root_id === 'string'
          && message.root_id.length > 0
          && routing.anchor === message.root_id
          ? message.root_id
          : undefined;
        const topicLeaseActive = isAllowed
          && ownsSession
          && !!message.thread_id
          && !!leasedRootId
          && isTopicLeaseActive(larkAppId, chatId, leasedRootId);
        const mentionsOther = isAllowed && mentionsOtherSyntactic && (
          mentionMode === 'ambient'
          || (mentionMode === 'topic' && ownsSession && !!message.thread_id)
          || topicLeaseActive
        )
          ? await mentionsOtherInChat()
          : mentionsOtherSyntactic;
        const commandYieldsToMention = async (): Promise<boolean> =>
          !commandLeadsMessage && mentionsOtherSyntactic && await mentionsOtherInChat();
        // 免@ 斜杠命令（commandTriggers）：与「群聊 @ 策略」正交 —— 它不放开整个群
        // 的免@，只放开配置里那几条命令，所以 mentionMode 留在默认 'always' 的群
        // 也能用。三道闸（群范围 / 命令白名单 / 保留命令 fail-closed）都在
        // matchesCommandTrigger 里；透传集按本 bot 的**实际 CLI** 求值（adapter 会
        // 追加自己的命令，无裸输入面的 CLI 则为空集），不能用静态常量。
        //
        // 三个额外约束：
        //   • `!!triggeredCommand` 必须在前 —— 它让 resolvePassthroughCommands
        //     （建 Set + 解析 adapter 默认集）只在真是斜杠命令时才求值，不进每条
        //     群消息的热路径。
        //   • 让路（commandYieldsToMention）与 ambient 同款语义：`@张三 /solve` 是指给张三的，
        //     命令形态不改变「点名了别人就让路」这条群礼仪。但只有**命令之前**的
        //     @ 才算点名让路：`/solve @张三` 里的 @ 是命令自己的参数，命令仍然是
        //     冲本 bot 来的，所以用 commandLeadsMessage 放行（见其定义处）。
        //   • 只认普通群顶层（regular-group-*）：话题群（topic-chat）与话题内回复
        //     （real-thread）各有自己的续话规则，不该被一条裸命令另开一路。
        const aliasBot = getBot(larkAppId);
        const aliasCommand = isAllowed && isControlCommand && aliasBot.config.agentAliases?.length && data.sender?.sender_type === 'user'
          ? agentCommand(data, larkAppId, aliasBot.botOpenId) : undefined;
        const boundAlias = aliasCommand && aliasBot.config.agentAliases?.some(item => item.alias === aliasCommand.alias)
          ? '/agent_' + aliasCommand.alias : undefined;
        const triggerToken = boundAlias ?? triggeredCommand;
        const commandTriggerCandidate = !crossChatFollowUp && isAllowed
          && (boundAlias || routingSource === 'regular-group-chat' || routingSource === 'regular-group-thread')
          && triggerToken
          ? matchCommandTrigger(larkAppId, chatId, triggerToken, resolvePassthroughCommands(larkAppId))
          : undefined;
        const commandTriggerEntry = commandTriggerCandidate && !(await commandYieldsToMention())
          ? commandTriggerCandidate
          : undefined;
        // 命中的条目连同本条消息的参数一起下发；模板渲染在 daemon 侧做（与
        // messageListener 同款：dispatcher 只判定，daemon 才拼 prompt）。
        commandTrigger = commandTriggerEntry
          ? { ...commandTriggerEntry, args: commandTriggerArgs(strippedRoutingText) }
          : undefined;
        const commandTriggerRelax = !!commandTrigger;
        // 内置保留控制命令（`/dash`、裸 `/dashboard link`）在**所有群形态**
        // （普通群、话题群、话题回复）都免 @ 寻址本 bot。与用户配置的
        // commandTriggers 正交：那条只放普通群且带 prompt 模板语义，这里不打
        // commandTrigger 标记，原文进 daemon 后由 classifySlash 按 sessionless
        // daemon 命令认领，不建会话、不起 CLI、不建 worktree。仍要求 isAllowed
        // （canTalk 入口闸）；未授权者在 daemon 侧被 canOperate / 命令内管理员闸
        // 拒绝。@ 别的成员的让路礼仪与 commandTriggers 同款（命令在前的 @参数
        // 不算让路）。
        //
        // 关键：dispatcher 用来取首 token 的 routingText 是热路径轻量窥视——对
        // post 只拼 text 节点（丢标题、img/file 节点丢弃、段落间无换行），与 daemon
        // 命令车道的 parseEventMessage 渲染并不逐字相同。因此先用它做廉价候选过滤，
        // 再用 daemon 车道同一套渲染（daemonCommandLanePreview）重算一次：标题成
        // 首行、text 紧贴 at 变 `/dash@张三`、图片成 `[图片 N]` 多段等形态下，车道
        // 解析不出同一条内置命令，群闸就不放行，杜绝「放行后 daemon 落建会话/
        // auto-worktree」。
        const builtinMentionlessCommand = isAllowed
          && isBuiltinMentionlessInvocation(triggeredCommand, strippedRoutingText)
          && builtinMentionlessConfirmedByDaemonLane(data, triggeredCommand)
          && !(await commandYieldsToMention())
          ? triggeredCommand
          : undefined;
        // replyRootId means this turn has already been explicitly addressed
        // to the bot by shared-topic logic (possibly from inside an existing
        // Lark thread). Do not re-run the generic group @ gate, which would
        // reject multi-bot thread replies simply because `routing.scope` was
        // folded back to chat-scope.
        //
        // The bot-global mention policy drops the @ requirement:
        //   • 'never' — answer EVERY un-@ message from talk-allowed senders
        //     (incl. brand-new non-@ top-level → spawns/continues a session),
        //     unconditionally. Intended for dedicated / on-call groups.
        //   • 'ambient' — like 'never' (answer un-@ messages), EXCEPT when the
        //     message @mentions another specific member (person/bot) without
        //     @ing us — that is a redirect to someone else, so we back off and
        //     stay quiet (mentionsAnotherMember). @all does not count as a
        //     redirect. Best for multi-bot / multi-person groups that want a
        //     default responder which yields the moment you address someone else.
        //   • 'topic' — only inside a topic the bot already owns: a non-@ reply
        //     INSIDE such a thread (new-topic / 话题群 thread the bot owns, or a
        //     shared-topic alias via replyRootId) continues without @, while a
        //     brand-new top-level conversation still requires @. If the user
        //     explicitly @mentions another member/bot without @ing this bot,
        //     treat it as a hand-off and stay quiet.
        // Both gated on isAllowed so restricted groups still only react to
        // permitted senders. (The shared fold-back's replyRootId is already
        // handled by the first clause. `mentionMode` 已在块首解析,用于 stats
        // 惰性获取。)
        // 话题群 owned-topic 免@续话不再无条件放行（#336 引入的默认行为回归：
        // 多人群里旁人不 @ 也会触发 bot）。现在与普通群共用同一套「群聊 @ 策略」:
        // 默认 'always' 在多人群里必须 @，想要话题内免@续话就把 mentionMode 配成
        // 'topic'（下方条款已同时覆盖话题群 thread 与普通群 shared topic），
        // 'never'/'ambient' 亦按各自语义生效。1人1bot 群在 solo 开关启用时走末条放行。
        // 注：pairedForwardSeed 在 never/ambient 模式下产生（ambient redirect 已在配对前
        // 排除，isAllowed=true 时下方 never/ambient 条款必然放行）；另有一种是和
        // autoStartOnNewTopic 自动开工的种子配对（任何 @ 模式，#3784），下方单列一条
        // 带 isAllowed 的放行，isAllowed=false 时不会绕过权限检查。
        // 末条 solo 放行不看 mentionsOther：消息 @ 了别的具体成员时,上面已用
        // revalidateSolo 重查过人数——「刚拉新 bot、缓存仍是陈旧 {1,1}」会查出多 bot
        // 而不放行；重查后仍是 1人1bot,说明被 @ 的人不在群里（飞书允许 @ 群外的人）,
        // 唯一能接话的就是本 bot,照常放行。
        if (yieldToImportedTopicHandler && !builtinMentionlessCommand) {
          logger.debug(
            `[project-import-routing:${larkAppId}] yielding un-@ reply in imported topic ` +
            `root=${String(message.root_id).substring(0, 12)} msg=${messageId.substring(0, 12)}`,
          );
          return;
        }
        const topicLeaseRelax = topicLeaseActive && !mentionsOther;
        const mentionPolicyRelax = !!crossChatFollowUp
          || (!!replyRootId && isAllowed)
          || (!!substituteTrigger && isAllowed)
          || !!messageListener
          || (isAllowed && mentionMode === 'never')
          || (isAllowed && mentionMode === 'ambient' && !mentionsOther)
          || (isAllowed && mentionMode === 'topic' && ownsSession && !!message.thread_id && !mentionsOther)
          || topicLeaseRelax
          // A clarification paired with a held auto-start seed (#3784) or an
          // already-admitted chat-scope forward seed: the seed already passed
          // group admission, and pairing itself required isAllowed + non-redirect.
          || (isAllowed && (!!pairedForwardSeed?.payload.autoTopicSeed || pairedForwardSeed?.payload.forwardKind === 'chat-forward'))
          || commandTriggerRelax
          || !!builtinMentionlessCommand
          || (soloGroupMentionBypass && ownsSession && isAllowed && !!stats && stats.userCount <= 1 && stats.botCount <= 1);
        // 问题卡作答：只在别的条款都不放行、且没 @ 本 bot 时才看（@ 了的走原 @ 路径），放行的消息打 askTextReplyOnly，
        // daemon 只拿它结算问题卡。点名了别人（mentionsOther）照常让路。
        const topicAskTextEligible = isAllowed
          && data.sender?.sender_type === 'user'
          && !mentionsOther
          && pendingAskTakesTopicTextReply({ larkAppId, chatId, message, text: strippedRoutingText });
        const pendingAskTextReply = !mentionPolicyRelax
          && !explicitlyMentionedThisBot
          && topicAskTextEligible;
        let foldedForPendingAsk = false;
        // chat/shared 的会话挂在 chatId，root 只通过 replyThreadAlias 关联。默认 always 的常规
        // alias 折叠不会为这条不 @ 回复运行；只给精确待答 ask 补同一折叠，并仍要求 alias 的
        // chat-scope 会话 active。mentionPolicyRelax 已在折叠前结算：这里新增的 replyRootId
        // 是 ask-only 路由结果，不能反过来变成普通输入放行或话题租约认领。
        if (topicAskTextEligible && !ownsSession && routing.scope === 'thread' && message.root_id) {
          const alias = pendingAskTextReply
            ? (handlers.resolveReplyThreadAlias?.(message.root_id, chatId, larkAppId) ?? null)
            : null;
          const aliasAnchor = alias ? (alias.anchor ?? alias.chatId) : undefined;
          if (alias && aliasAnchor
              && ownsTopic(aliasAnchor)
              && await getChatMode(larkAppId, chatId, { forceRefresh: true }) === 'group') {
            routing.scope = 'chat';
            routing.anchor = aliasAnchor;
            replyRootId = message.root_id;
            ownsSession = true;
            foldedForPendingAsk = true;
            logger.info(
              `[ask-reply:${larkAppId}] 别名话题待答问题卡折叠到 chat-scope `
              + `root=${message.root_id.substring(0, 12)} chat=${alias.chatId.substring(0, 12)}`,
            );
          } else {
            // 显式 `--into` 将确认卡发到同群未建立本地会话/alias 的话题时，无论群聊 @ 策略是
            // always/never/ambient 还是用户在话题里 @ 了本 bot，均按精确待答卡的所属活跃会话
            // 折叠到 handleThreadReply 并标记 askTextReplyOnly（卡不收下即丢弃，不误建新会话、
            // 不灌成普通输入、不抢占话题租约）。
            const topicAsks = listPendingAsksByAnchor({
              larkAppId,
              chatId,
              anchor: message.root_id,
              messageRootId: message.root_id,
            });
            const ownedAsk = topicAsks.find(ask => {
              const ownerAnchor = ask.rootMessageId ?? chatId;
              return handlers.isSessionOwner?.(ownerAnchor, larkAppId) ?? false;
            });
            if (ownedAsk) {
              if (ownedAsk.rootMessageId === null) {
                if (await getChatMode(larkAppId, chatId, { forceRefresh: true }) === 'group'
                    && (handlers.isSessionOwner?.(chatId, larkAppId) ?? false)) {
                  routing.scope = 'chat';
                  routing.anchor = chatId;
                  replyRootId = message.root_id;
                  ownsSession = true;
                  foldedForPendingAsk = true;
                }
              } else {
                routing.scope = 'thread';
                routing.anchor = ownedAsk.rootMessageId;
                replyRootId = message.root_id;
                ownsSession = true;
                foldedForPendingAsk = true;
              }
            }
          }
        }
        askTextReplyOnly = (pendingAskTextReply && ownsSession) || foldedForPendingAsk;
        const relax = mentionPolicyRelax || askTextReplyOnly;
        if (askTextReplyOnly) {
          logger.info(
            `[ask-reply:${larkAppId}] 话题有待答问题卡，免@ 放行作答 chat=${chatId.substring(0, 12)} ` +
            `root=${String(message.root_id).substring(0, 12)} msg=${messageId.substring(0, 12)} ` +
            `sender=${senderOpenId?.substring(0, 12) ?? '-'}`,
          );
        }
        // 话题租约认领只看原有放行条件：问题卡作答放行（askTextReplyOnly）在卡不收时会被
        // daemon 丢弃，若也参与认领，会把别的 bot 按租约本该接的消息抢走后丢掉。
        if (mentionPolicyRelax && !foldedForPendingAsk && topicLeaseMessageClaimEligible && message.root_id) {
          // Re-check root participation late as well: a peer grant/revoke may
          // race the earlier handoff, but every potential responder must either
          // join the same claim or preserve the no-lease legacy behavior.
          if (!topicLeaseMessageClaimCandidate) {
            const lateRootLeaseActivity = readTopicLeaseRootActivity(chatId, message.root_id);
            if (lateRootLeaseActivity === 'unknown') {
              logger.warn(`[topic-lease:${larkAppId}] late root lease state unavailable; yielding msg=${messageId.substring(0, 12)}`);
              return;
            }
            topicLeaseMessageClaimCandidate = lateRootLeaseActivity === 'active';
          }
          topicLeaseMessageClaimCandidate ||= topicLeaseActive;
          // The atomic claim write is deliberately deferred to
          // dispatchHumanMessageViaHandlers, AFTER external-authorization
          // admission and immediately before handler dispatch. Writing it here
          // would mark a message that is about to be parked for external actor
          // authorization, so its later authorized replay hits the early
          // priorClaim==='claimed' drop and the turn is silently swallowed.
          topicLeaseClaimCandidacy = { eligible: true, candidate: topicLeaseMessageClaimCandidate };
        }
        if (topicLeaseRelax && mentionMode === 'always') {
          logger.info(
            `[topic-lease:${larkAppId}] 单话题免@ 命中 chat=${chatId.substring(0, 12)} ` +
            `root=${leasedRootId!.substring(0, 12)} msg=${messageId.substring(0, 12)} ` +
            `sender=${senderOpenId?.substring(0, 12) ?? '-'}`,
          );
        }
        if (commandTriggerRelax) {
          logger.info(
            `[command-trigger:${larkAppId}] ${commandTrigger?.cmd} 免@ 命中` +
            `${commandTrigger?.prompt ? '（模板）' : '（原文）'} chat=${chatId.substring(0, 12)} ` +
            `msg=${messageId.substring(0, 12)} sender=${senderOpenId?.substring(0, 12) ?? '-'}`,
          );
        }
        if (builtinMentionlessCommand) {
          logger.info(
            `[builtin-command:${larkAppId}] ${builtinMentionlessCommand} 内置免@ 命中 ` +
            `source=${routingSource} chat=${chatId.substring(0, 12)} msg=${messageId.substring(0, 12)} ` +
            `sender=${senderOpenId?.substring(0, 12) ?? '-'}`,
          );
        }
        if (!relax) {
          const access = await checkGroupMessageAccess(
            larkAppId,
            message,
            chatId,
            senderOpenId,
            humanSenderUnionId,
            {
              requireFresh: !!primary,
              ...(stats ? { snapshot: stats } : {}),
              chatManagerAddressed,
            },
          );
          if (access === 'not_allowed') {
            // 入口 A：无权限者 @bot → 弹授权申请卡（@owner），代替「无操作权限」。
            // 覆盖 ownsSession 真假两种情况，但绝不把该消息喂进已有 session。
            // 卡已在等处理 / 刚被拒绝时不再发卡，改回申请人一句原因（每张卡一次）。
            if (primary) return ignoredUnsupportedPrimarySideEffect('grant request cards');
            if (data.__durableRecovery?.ingressGap === true) {
              logger.info(`[ingress-gap:${larkAppId}] recovered msg=${messageId} not admitted; no grant request card`);
              return;
            }
            if (await skipIfLateInboundMessageGone('group-grant-request')) return;
            const grantOutcome = await maybeSendGrantRequestCard(larkAppId, message, chatId, senderOpenId, data, { notifyThrottledRequester: true });
            logger.debug(`Ignoring group message from non-allowed user: ${senderOpenId} (grant request card path)`);
            const grantDrop = silentGrantDropReason(grantOutcome);
            if (grantDrop) {
              reportMentionDrop({ larkAppId, botOpenId: getBot(larkAppId).botOpenId, message, reason: grantDrop, senderOpenId });
            }
            return;
          }
          if (access === 'ignore') {
            // 黑名单是纯否决腿：被拉黑者的非@消息即便落在开启
            // autoStartOnNewTopic 的话题群，也不得作为新话题种子自动开工——
            // 'ignore' 对普通未授权者意为「可能是种子」，对 blocked 必须彻底
            // 静默。上方 relax 中的 messageListener 是 owner 显式内容观察者订阅，
            // 不在此否决（既有语义）。
            if (senderOpenId
              && evaluateTalk(larkAppId, chatId, senderOpenId).reason === 'blocked') {
              logger.debug(`Ignoring new-topic auto-start from blocked sender: ${senderOpenId}`);
              reportMentionDrop({
                larkAppId, botOpenId: getBot(larkAppId).botOpenId, message, reason: 'sender_blocked', senderOpenId,
              });
              return;
            }
            // 主动开工 — 场景②: a non-@ message that seeds a brand-new topic in
            // a 话题群 auto-starts a session when the bot opted in. Everything
            // else (regular-group chatter, thread replies, disabled bots) keeps
            // the original ignore. Sender is intentionally not gated (D4).
            const autoStartEnabled = getBot(larkAppId).config.autoStartOnNewTopic === true
              && !getBot(larkAppId).config.autoStartExcludedChats?.includes(chatId);
            const autoTopic = shouldAutoStartOnNewTopic({
              enabled: autoStartEnabled,
              scope: autoTopicSeedScope,
              anchor: autoTopicSeedAnchor,
              messageId,
              chatType,
              ownsSession,
            });
            if (!autoTopic) {
              if (chatModeFallback) {
                logger.info(
                  `[chat-mode-fallback] Ignoring unmentioned group message because getChatMode fell back to unconfirmed 'group': `
                  + `chat=${chatId} msg=${messageId} autoStartOnNewTopic=${autoStartEnabled}`,
                );
              } else {
                logger.debug(`Ignoring group message not addressed to bot: ${messageId}`);
              }
              // mention 晚落定补偿（测试版）：正文带 @ 占位符却被 @ 闸忽略时，
              // 延迟权威回读重判再决定是否补派发——见 mention-reverify.ts 头注。
              scheduleMentionReverify({ larkAppId, messageId, chatId, message, source: 'receive-ignore', tenantKey: inboundTenantKey });
              return;
            }
            logger.info(`[auto-start:新话题] ${chatId.substring(0, 12)} 新话题免@自动开工 msg=${messageId.substring(0, 12)}`);
            autoTopicSeed = true;
          }
        }
      } else if (!isAllowed) {
        // 私聊被挡默认静默：owner 不在这个 p2p 会话里，把授权申请卡 reply 回来只会发给陌生人
        // 自己（卡上的按钮又是 owner 专属），既不可用又泄露 owner。开了 grantRequestToOwnerDm
        // 才把申请卡转投 owner 自己的私聊（owner 维度节流），申请人只收到一句中性回执，
        // 授权后重放这条消息；blocked / autoGrantRequestCards=false 仍静默，节流中按真人路径
        // 回一句原因（每张卡一次）。
        const { grantRequestToOwnerDm, autoGrantRequestCards, p2pDeniedReply } = getBot(larkAppId).config;
        if (grantRequestToOwnerDm === true && !(autoGrantRequestCards === false && p2pDeniedReply)) {
          if (primary) return ignoredUnsupportedPrimarySideEffect('grant request cards');
          if (data.__durableRecovery?.ingressGap === true) {
            logger.info(`[ingress-gap:${larkAppId}] recovered msg=${messageId} not admitted; no grant request card`);
            return;
          }
          if (await skipIfLateInboundMessageGone('p2p-grant-request')) return;
          await maybeSendGrantRequestCard(larkAppId, message, chatId, senderOpenId, data, { notifyThrottledRequester: true });
          return;
        }
        // 配了 p2pDeniedReply：给对方回这一句（同一个人 24 小时一次），不起会话。bot 发的私聊到不了这里。
        if (p2pDeniedReply && senderOpenId
          && evaluateTalk(larkAppId, chatId, senderOpenId, undefined, humanSenderUnionId, chatType).reason !== 'blocked') {
          if (primary) return ignoredUnsupportedPrimarySideEffect('denied DM replies');
          if (data.__durableRecovery?.ingressGap !== true) {
            if (await skipIfLateInboundMessageGone('p2p-denied-reply')) return;
            await replyP2pDeniedOnce(larkAppId, senderOpenId, () => replyMessage(larkAppId, messageId, p2pDeniedReply))
              .catch(err => logger.warn(`[p2p-denied-reply:${larkAppId}] reply to ${senderOpenId.substring(0, 12)} failed: ${err}`));
          }
        }
        logger.debug(`Ignoring p2p message from non-allowed user: ${senderOpenId}`);
        return;
      }

      if (await skipIfLateInboundMessageGone('admitted-message')) {
        return primary ? { kind: 'ignored', reason: 'late_message_recalled' } : undefined;
      }

      // Existing conversations can use short acknowledgements as instructions.
      // Only a standalone thank-you is safe to classify there without context.
      if (intentPlugin && isAllowed && sender?.sender_type === 'user') {
        const intentText = substituteTrigger?.promptText ?? (inboundMessageType === 'text' ? substituteStripped
          : inboundMessageType === 'post' ? substitutePostCaption(message.content) : undefined);
        if (explicitlyMentionedThisBot) auditSubstituteRoute('direct_mention');
        else if (!substituteTrigger || isControlCommand || summaryCommandTriggered || commandTrigger || messageListener || pairedForwardSeed) {
          auditSubstituteRoute('other_route');
        } else if (intentText === undefined) auditSubstituteRoute('non_text');
        else {
          const quoted = !!(message.root_id || message.parent_id || message.upper_message_id);
          const standaloneThanks = inboundMessageType === 'text' && !quoted && /^(?:(?:收到|已收到)[，,]\s*)?(?:谢谢(?:你|啦|了)?|多谢|感谢(?:你|啦)?|辛苦(?:你|啦|了)?|thanks|thank you)[。.!！\s]*$/iu.test(substituteStripped);
          const mayIgnore = () => standaloneThanks || (!ownsSession && !handlers.isSessionOwner?.(sessionOwnershipAnchor(), larkAppId));
          if (!mayIgnore()) auditSubstituteRoute('existing_session');
          else {
            const senderCanStillTalk = () => canTalk(larkAppId, chatId, senderOpenId, undefined, humanSenderUnionId, chatType);
            const currentSubstituteTrigger = () => {
              const current = resolveEffectiveSubstituteMode(larkAppId);
              if (!current?.enabled || !isSubstituteAllowedChat(current, chatId)
                  || !isSubstituteEnabledForChat(larkAppId, chatId)) return undefined;
              return resolveSubstituteTrigger(larkAppId, message, current, sender);
            };
            const substituteWasDisabled = () => {
              auditSubstituteRoute('chat_disabled', true);
              return { kind: 'ignored' as const, reason: 'substitute routing changed while classifying' };
            };
            if (!senderCanStillTalk()) return { kind: 'ignored', reason: 'sender lost talk access before classification' };
            if (!currentSubstituteTrigger()) return substituteWasDisabled();
            const reason = await classifySubstituteIntent(larkAppId, intentPlugin, intentText, primary?.context.signal);
            if (!senderCanStillTalk()) return { kind: 'ignored', reason: 'sender lost talk access during classification' };
            const currentTrigger = currentSubstituteTrigger();
            if (!currentTrigger) return substituteWasDisabled();
            const routedSessionLane = substituteTrigger?.sessionLane;
            substituteTrigger = currentTrigger;
            if (substituteTrigger.personalSubstitute === true && routedSessionLane) {
              substituteTrigger.sessionLane = routedSessionLane;
            }
            if (reason !== 'classifier_ignore') auditSubstituteRoute(reason);
            else if (getBot(larkAppId).config.substituteIntentPlugin !== intentPlugin) auditSubstituteRoute('other_route');
            else if (!mayIgnore()) auditSubstituteRoute('existing_session');
            else if (await substituteIgnoreBlockedByCanonicalOwner(
              primary,
              sessionOwnershipAnchor(),
              ownsSession || Boolean(handlers.isSessionOwner?.(sessionOwnershipAnchor(), larkAppId)),
              standaloneThanks,
            )) {
              // A local or remote canonical session owns this route: do not
              // suppress; fall through to normal dispatch and the primary owner
              // assertion (retry/takeover/hand-off) below.
              auditSubstituteRoute('existing_session');
            }
            else {
              auditSubstituteRoute(reason, true);
              return { kind: 'ignored', reason: 'substitute intent did not require a response' };
            }
          }
        }
      } else if (source === 'edit' && configuredIntentPlugin && explicitlyMentionedThisBot
          && isAllowed && sender?.sender_type === 'user' && chatType === 'group') {
        // An edit can replace the substitute mention with a direct bot mention.
        // Reconcile its previous decision without starting a new audit row.
        recordSubstituteRoute(config.session.dataDir, larkAppId, {
          messageId, chatId, reason: 'direct_mention', ignored: false, existingOnly: true,
        });
      }

      const promptOverride = summaryCommandTriggered && summaryCommandMatch
        ? await buildSummaryCommandPrompt({ larkAppId, chatId, message, match: summaryCommandMatch })
        : undefined;
      if (promptOverride && summaryCommandMatch) {
        logger.info(
          `[summary-command] matched msg=${messageId.substring(0, 12)} ` +
          `chat=${chatId.substring(0, 12)} kind=${summaryCommandMatch.chatKind}`,
        );
      }
      // A configured substitute handoff addresses another actor: it must win over
      // the recovered topic/ask root, otherwise the answer text is settled as the
      // original ask before the substitute turn runs. Keep the recovered scope/
      // anchor placement but drop the recovered-root metadata that drives ask match.
      const rootlessRecoveryCarries = rootlessTopicRecoveryIsCurrent() && !substituteTrigger;
      // The early lane is needed by ownership probes, but later topic/chat-mode
      // correction and prompt work can yield to operator edits and chat changes.
      // Revalidate immediately before constructing the final context. A forced
      // read is required because the early lookup populated the shared TTL cache.
      if (!substituteTrigger && bareCommandSessionLane && bareCommandTrust
          && bareCommandRequestedFingerprint !== undefined) {
        const { resolveSubstituteChatTrust } = await import('../../services/substitute-chat-trust.js');
        const trust = await resolveSubstituteChatTrust(larkAppId, chatId, { forceRefresh: true });
        const currentMode = resolveEffectiveSubstituteMode(larkAppId);
        const currentPolicy = currentMode?.personalSubstitute;
        if (!currentPolicy || bareCommandPolicyFingerprint(currentMode) !== bareCommandRequestedFingerprint) {
          logger.info(`[personal-substitute:${larkAppId}] policy changed after bare command ownership probes; dropping msg=${messageId}`);
          return;
        }
        const admission = personalSubstituteTrustAdmission(currentPolicy, trust, {
          ownerSender: isPersonalSubstituteOwnerSender(currentMode, bareCommandSender()),
        });
        if (!admission.allow) {
          logger.info(`[personal-substitute:${larkAppId}] external chat disabled after bare command ownership probes; dropping msg=${messageId}`);
          return;
        }
        const currentLane = personalSubstituteSessionLaneForTurn(admission.readOnly, currentPolicy, 'group');
        if (currentLane !== bareCommandSessionLane
            || trust.external !== bareCommandTrust.external || trust.trust !== bareCommandTrust.trust) {
          // The ownership probes already used the early lane. Do not dispatch a
          // different final lane against their result; a later retry starts clean.
          logger.info(`[personal-substitute:${larkAppId}] lane/trust changed after bare command ownership probes; dropping msg=${messageId}`);
          return;
        }
      }
      const finalPersonalSubstituteSessionLane = substituteTrigger?.personalSubstitute === true
        ? substituteTrigger.sessionLane
        : bareCommandSessionLane;
      const finalPersonalSubstituteRuntimeRoutingAnchor = finalPersonalSubstituteSessionLane
        ? personalSubstituteSessionRoutingAnchor(routing.anchor, finalPersonalSubstituteSessionLane)
        : undefined;
      const botReadOnly = resolveRoutingBotReadOnly(
        larkAppId, senderOpenId, sender?.sender_type,
        substituteRoutingReadOnly({
          substituteTrigger,
          substituteMode: substituteCfg,
          personalSubstituteLane: finalPersonalSubstituteSessionLane,
        }),
        finalPersonalSubstituteSessionLane !== undefined,
      );
      const botReadOnlyRuntimeRoutingAnchor = botReadOnly
        ? botReadOnlySessionRoutingAnchor(routing.anchor, botReadOnly.lane)
        : undefined;
      const ctx: RoutingContext = {
        ...hostedRoutingTurnSource(),
        chatId: crossChatFollowUp?.sourceChatId ?? chatId,
        messageId,
        chatType,
        larkAppId,
        ...routing,
        ...(rootlessRecoveryCarries ? {
          recoveredThreadRootId: rootlessTopicRecovery!.messageRootId,
          ...(rootlessTopicRecovery!.runtimeRoutingAnchor
            ? { runtimeRoutingAnchor: rootlessTopicRecovery!.runtimeRoutingAnchor }
            : {}),
        } : {}),
        ...(crossChatFollowUp?.runtimeRoutingAnchor
          ? { runtimeRoutingAnchor: crossChatFollowUp.runtimeRoutingAnchor }
          : {}),
        ...(botReadOnlyRuntimeRoutingAnchor
          ? { runtimeRoutingAnchor: botReadOnlyRuntimeRoutingAnchor }
          : finalPersonalSubstituteRuntimeRoutingAnchor
            ? { runtimeRoutingAnchor: finalPersonalSubstituteRuntimeRoutingAnchor }
            : {}),
        ...(botReadOnly ? { botReadOnly } : {}),
        ...((botReadOnly || finalPersonalSubstituteSessionLane)
          ? { botReadOnlySender: bareCommandSender() }
          : {}),
        ...(finalPersonalSubstituteSessionLane
          ? { personalSubstituteSessionLane: finalPersonalSubstituteSessionLane }
          : {}),
        ...(bareCommandTrust && !substituteTrigger
          ? { personalSubstituteTrust: bareCommandTrust }
          : {}),
        ...(crossChatFollowUp ? { crossChatThreadFollowUp: crossChatFollowUp } : {}),
        regularGroupTopLevel: !crossChatFollowUp && (routingSource === 'regular-group-chat' || routingSource === 'regular-group-thread'),
        replyRootId: replyRootId ?? (rootlessRecoveryCarries && routing.scope === 'chat'
          ? rootlessTopicRecovery!.messageRootId
          : undefined),
        promptOverride,
        commandTrigger,
        ...(askTextReplyOnly ? { askTextReplyOnly: true } : {}),
        summaryCommand: summaryCommandTriggered && summaryCommandMatch
          ? { name: 'summary-command', chatKind: summaryCommandMatch.chatKind }
          : undefined,
        substituteTrigger,
        externalAuthorizationExempt: externalAuthorizationCommandExempt(strippedRoutingText),
        directGroupBotMention: chatType === 'group' && explicitlyMentionedThisBot && !substituteMention && substituteChatMode !== undefined,
        topicLeaseClaim: topicLeaseClaimCandidacy,
        messageListener,
        ...ingressGapDeliveryContext(data, message),
        forwardSeedData: pairedForwardSeed?.payload.data,
        ...(
          primary
          && typeof (primary.context as Partial<DurableLarkCanonicalHandlerContext>)
            .queuePostAdmissionOutput === 'function'
            ? {
                queuePostAdmissionOutput: (
                  primary.context as DurableLarkCanonicalHandlerContext
                ).queuePostAdmissionOutput,
                queuePostAdmissionControl: (
                  primary.context as DurableLarkCanonicalHandlerContext
                ).queuePostAdmissionControl,
                checkpointPreAdmissionSession: (
                  primary.context as DurableLarkCanonicalHandlerContext
                ).checkpointPreAdmissionSession,
              }
            : {}
        ),
      };
      if (explicitlyMentionedThisBot && !crossChatFollowUp) {
        const before = await handlers.beforeSessionTurn?.(data, ctx, { senderOpenId, explicitlyMentionedThisBot });
        if (before?.block) return;
        if (before?.anchorOverride) ctx.anchor = before.anchorOverride;
        ownsSession = handlers.isSessionOwner?.(ctx.anchor, larkAppId) ?? ownsSession;
      }
      const primaryOwner = messageListener?.preflight ? 'none' : await assertPrimaryRouteOwner(ctx, primary);
      if (primaryOwner === 'retry') return primaryResult(ctx, primary!);
      ownsSession = primaryOwner === 'owned' || ownsSession;
      // Record explicit DM /t intent before this message releases the raw
      // per-chat routing lane and before handleNewTopic begins its async session
      // registration. A back-to-back root-linked reply can therefore select the
      // same canonical root immediately. This is intentionally after permission
      // and beforeSessionTurn gates: rejected /t messages create no routing state.
      if (chatType === 'p2p' && forceTopicApplied) {
        recordP2pForceTopicRoot(larkAppId, messageId, chatId);
      }
      const groupMentionMode = resolveGroupMentionMode(larkAppId, chatId);
      const shouldDelayTopicSeed = !messageListener?.preflight && config.daemon.forwardFollowupWaitMs > 0
        // Durable primary routing cannot hold seeds yet (it throws below), so an
        // auto-start seed there keeps starting at once, as before (#3784).
        && (usesForwardFollowupDelay(groupMentionMode) || (autoTopicSeed && !primary))
        && !pairedForwardSeed
        && !isControlCommand
        && !!senderOpenId
        && routingSource === 'topic-chat'
        && ctx.scope === 'thread'
        && ctx.anchor === messageId
        && !ownsSession;
      const chatForwardWaitMs = resolveChatForwardFollowupWaitMs(config.daemon.forwardFollowupWaitMs);
      const isChatOrP2pForwardTarget =
        (chatType === 'p2p' && routingSource === 'p2p')
        || (chatType === 'group' && ctx.scope === 'chat' && routingSource === 'regular-group-chat');
      const shouldDelayChatForwardSeed = !shouldDelayTopicSeed
        && chatForwardWaitMs > 0
        && !primary
        && !pairedForwardSeed
        && !isControlCommand
        && !forceTopicApplied
        && !!senderOpenId
        && !message.root_id
        && !message.thread_id
        && !message.parent_id
        && !ctx.messageListener
        && !ctx.substituteTrigger
        && !ctx.crossChatThreadFollowUp
        && !ctx.summaryCommand
        && isChatOrP2pForwardTarget
        && CHAT_SCOPE_FORWARD_SEED_TYPES.has(inboundMessageType);
      const payload = {
        data,
        ctx,
        ownsSession,
        ...(primary && messageListener?.preflight ? {
          ensurePrimaryOwner: () => assertPrimaryRouteOwner(ctx, primary),
        } : {}),
        ...(autoTopicSeed ? { autoTopicSeed: true } : {}),
        ...(shouldDelayChatForwardSeed ? { forwardKind: 'chat-forward' as const } : {}),
      } satisfies PendingForwardTopicPayload;
      if (!substituteTrigger && personalOrdinaryRouteNeedsDedup && !personalDedupClaim) {
        const claim = personalSubstituteMessageDedup(larkAppId).claimOrdinaryWithLease({
          larkAppId,
          source: 'bot-ws',
          chatId,
          senderId: senderOpenId ?? sender?.sender_id?.user_id ?? sender?.sender_id?.union_id ?? 'unknown',
          text: personalGateText(message),
          createdAtMs: Number(message.create_time) || Date.now(),
          eventId: typeof data?.header?.event_id === 'string' ? data.header.event_id : undefined,
          messageIds: [message.message_id],
        });
        if (!claim.claimed) {
          logger.info(`[personal-substitute:${larkAppId}] ordinary route yielded to bridge copy msg=${messageId} pending=${claim.duplicatePending}`);
          return;
        }
        personalDedupClaim = claim;
      }
      if (personalDedupClaim) {
        personalSubstituteDispatchClaims.set(ctx, personalDedupClaim);
        personalDedupClaimHandedOff = true;
      }

      // Preserve strict FIFO ordering on chat-scope anchors: if the same sender
      // has an earlier unlinked chat-forward seed held on this anchor and sends a
      // new non-control message that did NOT pair with it, drain the earlier
      // seed(s) ahead of this message so a newer turn never overtakes an older seed.
      const priorChatForwardSeeds = (
        !primary
        && !pairedForwardSeed
        && !isControlCommand
        && ctx.scope === 'chat'
        && !!senderOpenId
      )
        ? forwardFollowups.takeMatching(seed =>
            seed.larkAppId === larkAppId
            && seed.chatId === chatId
            && seed.senderOpenId === senderOpenId
            && seed.payload.forwardKind === 'chat-forward'
            && seed.payload.ctx.scope === 'chat'
            && seed.payload.ctx.anchor === ctx.anchor,
          )
        : [];

      if (shouldDelayTopicSeed || shouldDelayChatForwardSeed) {
        if (primary) {
          throw new Error('durable primary routing does not yet support delayed forward-followup seeds');
        }
        const holdWaitMs = shouldDelayTopicSeed ? config.daemon.forwardFollowupWaitMs : chatForwardWaitMs;
        try {
          putForwardFollowup(larkAppId, {
            messageId,
            dueAt: Date.now() + holdWaitMs,
            payload,
          });
          if (forwardFollowups.hold({
            larkAppId,
            chatId,
            senderOpenId,
            messageId,
            payload,
            flush: delayedPayload => dispatchPersistedForwardFollowup(messageId, delayedPayload),
          }, holdWaitMs)) {
            for (const prior of priorChatForwardSeeds) {
              void dispatchPersistedForwardFollowup(prior.messageId, prior.payload)
                .catch(err => logger.warn(
                  `[forward-followup] failed to flush prior chat-forward seed=${prior.messageId.substring(0, 12)}: ${err}`,
                ));
            }
            logger.debug(
              `[forward-followup] holding ${shouldDelayChatForwardSeed ? 'chat-forward' : 'topic'} seed ` +
              `msg=${messageId.substring(0, 12)} for ${holdWaitMs}ms`,
            );
            return;
          }
          removeForwardFollowup(larkAppId, messageId);
        } catch (err) {
          logger.warn(`[forward-followup] persistence unavailable, dispatching immediately: ${err}`);
        }
      }

      if (pairedForwardSeed) {
        if (primary) {
          throw new Error('durable primary routing does not yet support paired forward-followup seeds');
        }
        const pairedPayload: PendingForwardTopicPayload = {
          ...payload,
          ...(pairedForwardSeed.payload.forwardKind ? { forwardKind: pairedForwardSeed.payload.forwardKind } : {}),
        };
        try {
          putForwardFollowup(larkAppId, {
            messageId: pairedForwardSeed.messageId,
            dueAt: Date.now(),
            payload: pairedPayload,
          });
        } catch (err) {
          logger.warn(`[forward-followup] failed to persist paired payload before dispatch: ${err}`);
        }
        pairedForwardSeedDispatched = true;
        void dispatchPersistedForwardFollowup(pairedForwardSeed.messageId, pairedPayload)
          .catch(err => logger.error(`Error handling paired message event: ${err}`));
        return;
      }

      const pendingSeedsToFlush = [
        ...(stalePendingSeed ? [stalePendingSeed] : []),
        ...priorChatForwardSeeds.filter(seed => seed.messageId !== stalePendingSeed?.messageId),
      ];
      if (pendingSeedsToFlush.length > 0) {
        if (primary) {
          throw new Error('durable primary routing does not yet support stale forward-followup seeds');
        }
        stalePendingSeedDispatched = true;
        const flushPendingSeed = (
          pendingSeed: ForwardFollowupSeed<PendingForwardTopicPayload>,
          settleDeferredBirth?: () => void,
          deferredReservation?: ReturnType<typeof reserveSeedEnqueue>,
        ) => {
          const run = dispatchHumanMessage(pendingSeed.payload, true, undefined, deferredReservation);
          const tracked = settleDeferredBirth
            ? run
            : trackSeedBirthRun(pendingSeed.payload.ctx.anchor, run);
          void tracked
            .then(() => removeForwardFollowup(larkAppId, pendingSeed.messageId))
            .catch(err => logger.warn(
              `[forward-followup] failed to flush pending seed=${pendingSeed.messageId.substring(0, 12)}; `
              + `continuing current msg=${messageId.substring(0, 12)}: ${err}`,
            ))
            .finally(() => {
              settleDeferredBirth?.();
            });
        };
        const enqueueCurrent = (reservation?: ReturnType<typeof reserveSeedEnqueue>) => {
          void dispatchHumanMessage(payload, false, undefined, reservation)
            .catch(err => logger.error(`Error handling message event: ${err}`));
        };
        // Release the raw chat ingress lane immediately, but enqueue earlier
        // pending seeds ahead of the current message once session restoration
        // is complete. Reserve each position synchronously, without waiting
        // for hooks or handlers in the raw lane.
        if (!sessionsRestored || startupDeferredAnchors.has(ctx.anchor)) {
          // Register a birth marker and reserve the seed's own enqueue slot
          // synchronously before releasing the raw chat lane (#6154). The flush
          // must later reuse this exact reservation: another same-anchor seed
          // may already have captured this birth and appended its own tail.
          const deferredBirths = pendingSeedsToFlush.map(pendingSeed => {
            const reservation = bypassesSeedEnqueue(pendingSeed.payload)
              ? undefined
              : reserveSeedEnqueue(pendingSeed.payload.ctx.anchor);
            let settle!: () => void;
            const birthDone = new Promise<void>(resolve => { settle = resolve; });
            void trackSeedBirthRun(pendingSeed.payload.ctx.anchor, birthDone);
            return { pendingSeed, settle, reservation, handedOff: false };
          });
          // Reserve the current payload immediately after its older seeds. A
          // later seed must not claim this slot while the task waits on startup.
          const currentReservation = bypassesSeedEnqueue(payload) ? undefined : reserveSeedEnqueue(ctx.anchor);
          let currentHandedOff = false;
          void queueStartupDeferredAnchor(ctx.anchor, async () => {
            try {
              await sessionsReady;
              for (const entry of deferredBirths) {
                flushPendingSeed(entry.pendingSeed, entry.settle, entry.reservation);
                entry.handedOff = true;
              }
              enqueueCurrent(currentReservation);
              currentHandedOff = true;
            } finally {
              for (const entry of deferredBirths) {
                if (!entry.handedOff) {
                  entry.reservation?.release();
                  entry.settle();
                }
              }
              if (!currentHandedOff) currentReservation?.release();
            }
          }).catch(err => logger.error(`Error awaiting restored sessions for pending seed: ${err}`));
        } else {
          for (const pendingSeed of pendingSeedsToFlush) {
            flushPendingSeed(pendingSeed);
          }
          enqueueCurrent();
        }
        return;
      }

      // Serialize per anchor so two messages to the same thread/chat are
      // processed in arrival order — never concurrently. Without this a fast
      // second message interleaves with the first's async session-spawn and is
      // dropped (worker-not-ready → re-fork branch). See anchor-serializer.ts.
      // The chat-wide ingress lane protects only asynchronous routing. Once
      // canonical work has been synchronously appended to its own anchor FIFO,
      // release the raw lane so independent topics in the same chat can run
      // concurrently. Same-anchor handlers remain strictly serialized by
      // dispatchHumanMessage's canonical queue.
      if (primary) return await dispatchPrimaryMessage(payload, primary);
      // Join the per-anchor tail even after sessionsRestored flips true: the
      // restored flush may still be running, and this message may have crossed
      // its own async gates while readiness was published.
      const startupDeferred = startupDeferredAnchors.get(ctx.anchor);
      if (startupDeferred) {
        // Reserve before attaching the startup continuation so a seed expiring
        // during the wait cannot overtake this already-routed ordinary message.
        const reservation = bypassesSeedEnqueue(payload) ? undefined : reserveSeedEnqueue(ctx.anchor);
        void startupDeferred.then(() => dispatchHumanMessage(payload, false, undefined, reservation))
          .catch(err => logger.error(`Error handling message event: ${err}`));
        return;
      }
      void dispatchHumanMessage(payload)
        .catch(err => logger.error(`Error handling message event: ${err}`));
    } catch (err) {
      processMessageFailed = true;
      logger.error(`Error handling message event: ${err}`);
      if (primary) throw err;
      if (deferredObservationsPending && resolveLateRecallBeforeFailureFlush) {
        try {
          await resolveLateRecallBeforeFailureFlush('standalone-error');
        } catch (verifyErr) {
          logger.warn(`[late-recall:${larkAppId}] post-error verification failed: ${verifyErr instanceof Error ? verifyErr.message : String(verifyErr)}`);
        }
      }
      if (botRoundReplayOut) {
        botRoundReplayOut.outcome = {
          kind: 'retry',
          reason: err instanceof Error ? err.message : String(err),
        };
      }
    } finally {
      flushDeferredInboundObservations();
      if (processMessageFailed) personalDedupClaim?.release();
      else if (!personalDedupClaimHandedOff) personalDedupClaim?.complete();
      // Taking a paired/stale candidate clears its only in-memory timer. Any
      // return or throw before the canonical dispatch was enqueued must flush
      // the original unpaired payload here, not just the catch/blocked paths.
      // Successful paths set the dispatched flag before enqueueing; setting it
      // here before the async attempt also gives each taken seed one rescue.
      if (!primary && pairedForwardSeed && !pairedForwardSeedDispatched) {
        pairedForwardSeedDispatched = true;
        const seedToRescue = pairedForwardSeed;
        void dispatchPersistedForwardFollowup(seedToRescue.messageId, seedToRescue.payload)
          .catch(flushErr => logger.warn(`[forward-followup] failed to rescue paired seed=${seedToRescue.messageId.substring(0, 12)}: ${flushErr}`));
      }
      if (!primary && stalePendingSeed && !stalePendingSeedDispatched) {
        stalePendingSeedDispatched = true;
        const staleToRescue = stalePendingSeed;
        void dispatchPersistedForwardFollowup(staleToRescue.messageId, staleToRescue.payload)
          .catch(flushErr => logger.warn(`[forward-followup] failed to rescue stale seed=${staleToRescue.messageId.substring(0, 12)}: ${flushErr}`));
      }
      seedRoutingGate?.complete();
    }
  }

  /** 授权成功后重放之前被拦截的消息，让用户无需再 @ 一遍。
   *  绕过消息去重（原消息在拦截时已 claim 过），直接重新走消息处理流程。
   *  用 setImmediate 异步执行，不阻塞卡片回调。
   *
   *  durable primary 不重放：primary 下入站消息必须经 durable Inbox + canonical Session 所有权，
   *  这里没有 primary 上下文，直接重放等于绕开它们本地派发（primary 本身也不发申请卡，见
   *  ignoredUnsupportedPrimarySideEffect('grant request cards')）。能走到这里的只会是 primary
   *  之前发出、落盘后跨重启恢复的旧卡：授权照常生效，申请人按授权结果卡的提示再 @ 一次即可。 */
  function replayMessageEvent(data: any): void {
    if (runtimeOptions.enqueuePrimary) {
      logger.info(`[grant:${larkAppId}] durable primary: not replaying granted message ${String(data?.message?.message_id ?? '').substring(0, 12)} outside the durable inbox`);
      return;
    }
    // 批准时会连着重放多条（原消息 + 待批期间暂存的消息）：与实时入站走同一条按会话的入站串行道，
    // 否则 processMessageEvent 内的异步路由会让后一条先投到会话。setImmediate 是 FIFO，调用顺序即入道顺序。
    setImmediate(() => {
      // 托管模式下重放运行在批准人点卡片的投递里，那次点击的平台回合属于批准人；
      // 带着它，重放回合会把批准人的来源绑到发送者的消息上，定时任务登记等仍消费
      // 回合来源的请求就会发出「发送者 unionId + 批准人 grant」的跨主体请求。脱离该
      // 投递上下文后，没有候选 ref 时 daemon 按消息 id 找回这条消息到达时自己的平台回合。
      runOutsideHostedIngress(() => {
        void serializeByAnchor(rawMessageIngressAnchor(larkAppId, data?.message), () => processMessageEvent(data))
          .catch(err => logger.error(`Error replaying message event after grant: ${err}`));
      });
    });
  }
  // 暴露给 daemon 的 cardDeps.replayGrantedMessage 调用。
  handlers.replayMessageEvent = replayMessageEvent;

  async function resumeExternalAuthorizedMessage(
    data: any,
    input: { larkAppId: string; messageId: string },
  ): Promise<void> {
    const partitionKey = rawMessageIngressAnchor(larkAppId, data?.message);
    if (runtimeOptions.enqueuePrimary) {
      // The deterministic event id makes a crash after enqueue idempotent. The
      // original Inbox row was completed without admission; this new row is the
      // authorized turn's durable owner from here onward.
      await runtimeOptions.enqueuePrimary({
        eventId: `im.message.receive_v1:external-authorization:${input.larkAppId}:${input.messageId}`,
        partitionKey,
        data,
      });
      return;
    }
    await serializeByAnchor(partitionKey, () => processMessageEvent(data));
  }
  handlers.resumeExternalAuthorizedMessage = resumeExternalAuthorizedMessage;

  let botRoundRuntimeClosed = false;

  async function resumeBotRoundMessage(
    data: any,
    input: { larkAppId: string; messageId: string },
  ): Promise<BotRoundReplayOutcome> {
    const partitionKey = rawMessageIngressAnchor(larkAppId, data?.message);
    if (runtimeOptions.enqueuePrimary) {
      // Deterministic eventId makes retries after enqueue idempotent in the
      // Durable Inbox while preserving full primary ownership, dedup & auth.
      const enqueued = await runtimeOptions.enqueuePrimary({
        eventId: `im.message.receive_v1:bot-round-resume:${input.larkAppId}:${input.messageId}`,
        partitionKey,
        data,
      });
      if (enqueued === false) {
        return { kind: 'retry', reason: 'durable_primary_enqueue_rejected' };
      }
      return { kind: 'admitted', reason: 'enqueued_primary' };
    }
    const replayOut: { outcome?: BotRoundReplayOutcome } = {};
    await runOutsideHostedIngress(() =>
      serializeByAnchor(partitionKey, () => processMessageEvent(data, undefined, undefined, undefined, false, true, replayOut)),
    );
    return normalizeBotRoundReplayOutcome(replayOut.outcome);
  }
  handlers.resumeBotRoundMessage = resumeBotRoundMessage;

  // Register the passive online recovery target for BOTH standalone and
  // durable-primary runtimes (arms ZERO timers until a retry is actually
  // scheduled, e.g. standalone send failure or durable-primary Continue replay
  // enqueue failure; `close()` cleanly unregisters and cancels any active timer).
  registerBotRoundStandaloneRuntime({
    appId: larkAppId,
    dataDir: config.session.dataDir,
    isReady: () => !botRoundRuntimeClosed,
    replayMessageEvent: resumeBotRoundMessage,
    isTurnActive: handlers.isBotRoundTurnActive
      ? id => handlers.isBotRoundTurnActive!(larkAppId, id)
      : undefined,
    isPairResetAuthorized: reset => isBotRoundHumanAuthorizedOnReceiver({
      appId: reset.targetAppId,
      chatId: reset.chatId,
      humanUnionId: reset.humanUnionId,
      dataDir: config.session.dataDir,
    }),
  });

  // 群成员可能在应用通讯录可见范围外（41050）。只从本条消息取真人发送者身份，
  // 不使用编辑操作者或话题根的身份；消息接口未返回 union_id 时沿用通讯录查询。
  // 调用方已按 messageId 精确选出回读行，data.message.message_id 与 messageId 一致。
  async function hydrateReadbackSenderUnionId(data: any, messageId: string): Promise<void> {
    const senderId = data.sender.sender_id;
    if (!senderId.open_id) return;
    const fromMessage = data.sender.sender_type === 'user'
      ? await resolveMessageSenderUnionId(larkAppId, messageId)
      : null;
    const unionId = fromMessage ?? await resolveUnionIdFromOpenId(larkAppId, senderId.open_id);
    if (unionId) senderId.union_id = unionId;
  }

  /**
   * im.message.updated_v1 —— 用户编辑消息或飞书在发送后才解析出 @。
   *
   * 要解决的场景：消息发出时**没有 @ 本 bot**（按 @ 策略被忽略，从未触发任务），
   * 用户用飞书消息菜单的「修改」补 @ 机器人并确定，期望像新发一条 @ 消息一样开工。
   *
   * 关键约束：
   *  1. 该事件对**任何编辑**都会推送（改正文字、bot 更新卡片……），绝大多数与补 @ 无关，
   *     所以必须以「编辑后确实 @ 了本 bot」为闸门，且只处理人类消息。
   *  2. 事件 payload 常不带新正文/mentions（第三方实测，字段不可靠）→ 一律用
   *     im.message.get 回读编辑后的权威消息再判定。
   *  3. message_id 与原消息相同，但**绝不能**走 claimMessageOnce：原消息到达时已 claim，
   *     会把编辑事件误吞。投递层去重只用 event_id（在 register 处接 scheduleAckSafeEvent）。
   *  4. 幂等：这条消息若已触发过任务（triggered-message-store，含 receive 与本路径），
   *     或正处在 forward-followup 延迟派发队列里，不再触发——改个别名不该重跑任务。
   *
   * 语义因此是「一次延迟的首次 @」，而不是「编辑即重新执行」。
   */
  async function processMessageUpdatedEvent(
    rawData: any,
    primary?: PrimaryProcessContext,
  ): Promise<DurableLarkCanonicalHandlerResult | void> {
    try {
      const eventMessage = rawData?.message ?? rawData?.event?.message;
      const messageId: string | undefined = eventMessage?.message_id;
      if (!messageId) return;
      const eventChatId = typeof eventMessage?.chat_id === 'string' ? eventMessage.chat_id.trim() : '';
      const updatedTenantKey = extractEventTenantKey(rawData);
      const updatedDomainScope = recallDomainScope(larkAppId);

      // 回读权威消息。回读失败时不盲触发（@ 状态无从确认），降级为忽略并记日志。
      // 若本条编辑事件此前已权威确认撤回（例如上次因群类型查询失败而安排重试），
      // 重试期回读瞬时失败必须继续返回 retry，不能把待补写的群上下文墓碑静默丢弃。
      let current: any;
      if (primary?.message.authoritativeRecall) {
        const confirmedChatId = chatIdFromPrimaryPartition(larkAppId, primary.message.partitionKey);
        if (!eventChatId || confirmedChatId !== eventChatId) {
          return { kind: 'retry', reason: 'message_recall_confirmation_invalid' };
        }
        // The ingress already obtained structured 230011/230110 evidence. Do not
        // erase it with a second transient readback failure in the consumer.
        current = { ...eventMessage, deleted: true };
      } else {
        try {
          current = await readExactMessageForMention(larkAppId, messageId);
        } catch (err) {
          if (primary && eventChatId && isRecentlyRecalledLocally(larkAppId, messageId, eventChatId, updatedTenantKey, updatedDomainScope)) {
            logger.warn(`[message-updated:${larkAppId}] 已确认撤回消息重试回读失败，稍后重试 msg=${messageId.substring(0, 12)}: ${err instanceof Error ? err.message : err}`);
            return { kind: 'retry', reason: 'message_recalled_readback_failed' };
          }
          logger.warn(`[message-updated:${larkAppId}] 回读消息失败，忽略编辑事件 msg=${messageId.substring(0, 12)}: ${err instanceof Error ? err.message : err}`);
          return;
        }
      }
      primary?.context.signal.throwIfAborted();
      if (!current) {
        logger.warn(`[message-updated:${larkAppId}] 回读未包含请求消息，忽略编辑事件 msg=${messageId.substring(0, 12)}`);
        return;
      }
      if (isMessagePayloadMarkedDeleted(current)) {
        const currentChatId = typeof current.chat_id === 'string' ? current.chat_id.trim() : '';
        if (currentChatId && eventChatId && currentChatId !== eventChatId) {
          logger.warn(
            `[message-updated:${larkAppId}] 回读撤回消息 chat_id 不一致，跳过清理 `
            + `msg=${messageId.substring(0, 12)} expected=${eventChatId.substring(0, 12)} got=${currentChatId.substring(0, 12)}`,
          );
          return primary ? { kind: 'ignored', reason: 'message_recalled_chat_mismatch' } : undefined;
        }
        const partitionChatId = chatIdFromPrimaryPartition(larkAppId, primary?.message.partitionKey);
        const context = partitionChatId || (!currentChatId && !eventChatId)
          ? lookupCachedGroupContextChatId(larkAppId, messageId)
          : { kind: 'missing' } as const;
        if (context.kind === 'ambiguous' && primary) {
          logger.warn(`[message-updated:${larkAppId}] 撤回消息本地群归属有歧义，稍后重试 msg=${messageId.substring(0, 12)}`);
          return { kind: 'retry', reason: 'message_recalled_chat_ambiguous' };
        }
        const contextChatId = context.kind === 'unique' ? context.chatId : '';
        if (partitionChatId
            && ((currentChatId && currentChatId !== partitionChatId)
              || (eventChatId && eventChatId !== partitionChatId)
              || (contextChatId && contextChatId !== partitionChatId))) {
          logger.warn(`[message-updated:${larkAppId}] 撤回消息 durable partition 与本地归属不一致，跳过清理 msg=${messageId.substring(0, 12)}`);
          return { kind: 'ignored', reason: 'message_recalled_chat_mismatch' };
        }
        const recalledChatId = currentChatId || eventChatId || partitionChatId || contextChatId;
        logger.info(`[message-updated:${larkAppId}] 回读确认消息已撤回/删除，忽略编辑事件 msg=${messageId.substring(0, 12)}`);
        rememberLocallyRecalledMessage(larkAppId, messageId, recalledChatId, updatedTenantKey, updatedDomainScope);
        threadPositionCache.markMessageRecalled(larkAppId, messageId);
        observeSessionHistoryLive({
          kind: 'recall',
          larkAppId,
          messageId,
          ...(recalledChatId ? { chatId: recalledChatId } : {}),
        });
        if (recalledChatId && isGroupContextEnabled(larkAppId, recalledChatId)) {
          const cachedInGroupContext = hasCachedGroupContextMessage(larkAppId, recalledChatId, messageId);
          if (cachedInGroupContext) {
            primary?.context.signal.throwIfAborted();
            if (primary && runtimeOptions.persistPrimaryGroupContextRecall) {
              await runtimeOptions.persistPrimaryGroupContextRecall({
                larkAppId,
                chatId: recalledChatId,
                messageId,
                deletedAt: Date.now(),
              });
              primary.context.signal.throwIfAborted();
            }
            ingestGroupContextRecall(larkAppId, { chatId: recalledChatId, messageId });
          } else {
            const explicitP2p = current.chat_type === 'p2p' || eventMessage?.chat_type === 'p2p';
            const explicitGroup = current.chat_type === 'group' || eventMessage?.chat_type === 'group';
            const cachedMode = getCachedChatMode(larkAppId, recalledChatId);
            const mode = explicitP2p
              ? 'p2p'
              : explicitGroup
                ? 'group'
                : cachedMode ?? await getChatModeStrict(larkAppId, recalledChatId).catch(() => 'unknown' as const);
            primary?.context.signal.throwIfAborted();
            if (mode === 'group' || mode === 'topic') {
              const blockedByMultiUser = assistantMultiUserGroupsOff(larkAppId)
                && await (primary
                  ? assistantGroupIsMultiUser(larkAppId, recalledChatId)
                  : assistantGroupIsMultiUser(larkAppId, recalledChatId).catch(() => true));
              if (!blockedByMultiUser) {
                primary?.context.signal.throwIfAborted();
                if (primary && runtimeOptions.persistPrimaryGroupContextRecall) {
                  await runtimeOptions.persistPrimaryGroupContextRecall({
                    larkAppId,
                    chatId: recalledChatId,
                    messageId,
                    deletedAt: Date.now(),
                  });
                  primary.context.signal.throwIfAborted();
                }
                ingestGroupContextRecall(larkAppId, { chatId: recalledChatId, messageId });
              }
            } else if (mode === 'unknown' && primary) {
              // Cold cache + chat-mode lookup failed: do NOT write a bogus group-context
              // row (chat could be p2p) and do NOT silently drop primary tombstone cleanup.
              return { kind: 'retry', reason: 'message_recalled_chat_mode_unknown' };
            }
          }
        }
        return primary ? { kind: 'ignored', reason: 'message_recalled' } : undefined;
      }
      observeSessionHistoryLive({
        kind: 'message',
        source: 'inbound',
        larkAppId,
        message: current,
        ...(typeof current.chat_id === 'string' ? { chatId: current.chat_id } : {}),
        ...(typeof current.root_id === 'string' ? { rootMessageId: current.root_id } : {}),
      });

      // REST 形态 → receive_v1 同构形态（polled message-listener 走的是同一个归一化）。
      const data = larkReceiveEventFromHistoryMessage(current, current.chat_id ?? eventMessage?.chat_id);
      if (updatedTenantKey) data.header = { ...data.header, tenant_key: updatedTenantKey };
      // 让下游与 WS 事件完全同形：REST 正文在 body.content，把它提升到 content
      //（resolveNonsupportMessage 回读时也是这么做的）。编辑富文本编辑器额外包了
      // <p> 段落，需先还原为普通 text 消息形态。
      if (typeof current.body?.content === 'string') {
        const msgType = data.message.message_type ?? current.msg_type;
        data.message.content = (!msgType || msgType === 'text')
          ? unwrapParagraphWrappedTextContent(current.body.content)
          : current.body.content;
      }

      // 群聊上下文共享：编辑后的正文也要进旁听记录，而且必须在下面各种早退
      //（bot/卡片刷新、未 @、已触发过）之前——这些编辑不触发任务，但记录要更新。
      // im.message.get 条目不带 chat_type，群类型必须**确认**：缓存里有已确认值就用，
      // 否则走 getChatModeStrict（失败返回 'unknown'，不猜 group）。只在 group/topic
      // 时收集；p2p 或查不到一律不采集。只记录、不派发；失败不影响编辑补 @ 流程。
      // 回读条目自带 update_time，store 据此拒绝更旧的正文回灌。
      // 无论下面采不采集，都标记「已处理」：后续若走到 processMessageEvent，那里的采集
      // 不再重复执行（也不会用回落的 chat_type 收进群类型未确认的编辑）。
      data.__groupContextHandled = true;
      try {
        const editedChatId: string | undefined = data.message?.chat_id;
        // 个人助理模式不允许多人群：多人群的编辑不旁听（私聊本就不采集）。
        if (editedChatId && !hasPrivateOncallIngress(larkAppId, data)
          && data.message.chat_type !== 'p2p' && isGroupContextEnabled(larkAppId, editedChatId)
          && !(assistantMultiUserGroupsOff(larkAppId) && await assistantGroupIsMultiUser(larkAppId, editedChatId))) {
          const mode = getCachedChatMode(larkAppId, editedChatId) ?? await getChatModeStrict(larkAppId, editedChatId);
          if (mode === 'p2p') data.message.chat_type = 'p2p';
          else if (mode === 'group' || mode === 'topic') {
            if (primary && runtimeOptions.readPrimaryGroupContextRecalls) {
              const recalls = await runtimeOptions.readPrimaryGroupContextRecalls({
                larkAppId,
                chatId: editedChatId,
              });
              for (const recall of recalls) ingestGroupContextRecall(larkAppId, { chatId: editedChatId, ...recall });
            }
            ingestGroupContextEvent(larkAppId, data);
          }
          else logger.debug(`[message-updated:${larkAppId}] chat mode unconfirmed, group-context skipped msg=${messageId.substring(0, 12)}`);
        }
      } catch (err) {
        logger.debug(`[message-updated:${larkAppId}] group-context ingest skipped msg=${messageId.substring(0, 12)}: ${err}`);
      }

      // 只处理人类消息：bot/app 编辑自己的消息（含卡片刷新）不触发任务。
      const senderType = data.sender?.sender_type;
      if (senderType === 'app' || senderType === 'bot') return;

      // @ 判定依赖本 bot open_id；冷启动窗口先等探测完成，与 receive 路径一致。
      await ensureBotOpenId(larkAppId).catch(() => { /* degrade; heartbeat retries */ });
      if (!isBotMentioned(larkAppId, data.message, undefined)) {
        logger.debug(`[message-updated:${larkAppId}] edited message does not mention us, ignoring msg=${messageId.substring(0, 12)}`);
        // 单次回读同样可能赶在 mention 落定之前（「两路都漏」的窗口）：排期有界
        // 补偿，覆盖编辑救援路径的读回竞态。见 mention-reverify.ts 头注。
        scheduleMentionReverify({
          larkAppId,
          messageId,
          chatId: typeof data.message?.chat_id === 'string' ? data.message.chat_id : undefined,
          message: data.message,
          source: 'edit-unresolved',
          tenantKey: updatedTenantKey,
        });
        return;
      }

      // 已触发过任务（原消息本就 @、p2p、免@ 策略等）→ 不因编辑再触发一遍。
      if (isMessageTriggerClaimed(larkAppId, messageId)) {
        logger.info(`[message-updated:${larkAppId}] 消息已派发或正在排队，忽略编辑补 @ msg=${messageId.substring(0, 12)}`);
        return;
      }
      // 正处在 never/ambient 的 topic 种子延迟队列里：它马上会以原快照派发，
      // 这里再发会重复。跳过即可（延迟窗口只有几秒，属竞态兜底）。
      try {
        if (listForwardFollowups(larkAppId).some(record => record.messageId === messageId)) {
          logger.info(`[message-updated:${larkAppId}] 消息在延迟派发队列中，跳过编辑补 @ msg=${messageId.substring(0, 12)}`);
          return;
        }
      } catch { /* 队列不可读时不阻断 */ }

      logger.info(
        `[message-updated:${larkAppId}] 消息更新后检测到 @，触发任务 chat=${String(data.message.chat_id ?? '').substring(0, 12)} ` +
        `msg=${messageId.substring(0, 12)}`,
      );
      // im.message.get 条目不带 chat_type（归一化默认 'group'）。即将派发前补判 p2p，
      // 保证私聊走对权限/路由分支（getChatMode 有 5min 缓存，且下游路由也会用到它）。
      if (data.message.chat_type !== 'p2p' && data.message.chat_id) {
        const mode = await getChatMode(larkAppId, data.message.chat_id);
        if (mode === 'p2p') data.message.chat_type = 'p2p';
      }
      await hydrateReadbackSenderUnionId(data, messageId);
      // 复用完整消息处理链路：权限/@ 闸、mention 策略、路由、会话派发全部与新消息一致。
      return await processMessageEvent(data, undefined, primary, 'edit');
    } catch (err) {
      logger.error(`Error handling message updated event: ${err}`);
      if (primary) throw err;
    }
  }

  /**
   * mention 晚落定补偿（测试版；纯逻辑与登记表见 mention-reverify.ts 头注）。
   *
   * 触发条件：一条人类群消息带 @ 占位符（contentHasMentionPlaceholder），却在
   * receive 路径的 pre-admission @ 闸被忽略（快照 mentions[] 还没落定），或在
   * 编辑补 @ 救援路径的单次权威回读里仍无本 bot mention（回读赶在落定之前）。
   *
   * 行为：按有界延迟序列（默认 2.5s/7s/16s，env 可调）用 im.message.get 权威
   * 回读重判；落定为 @ 本 bot 且从未触发过任务 → 走与编辑补 @ **完全相同**的
   * processMessageEvent 复入链路补派发——权限/@ 闸、mention 策略、路由、会话
   * 派发全部照常重跑。幂等不新增持久化：triggered-store + pendingMessageTriggers
   * 照旧把关；seen-store 的 claim 不会重复发生（补偿不走 WS 投递层）。
   * 落定为「@ 的是别人」→ 静默放弃（正常让路）；回读一直无 mention / 失败 →
   * 按次重试，耗尽后 WARN（这是本缺陷此前完全不可见的观测面）。
   * 快照里的 @ 已经全部落定（即 @ 的是别人）时不排期：占位符落定后仍留在正文里，
   * 否则群里每条 @ 别人的消息都会让每个没被 @ 的 bot 白白回读一次。
   */
  let mentionReverifyDelays: number[] | undefined;
  let mentionReverifyCapacityWarned = false;
  let mentionReverifyClosed = false;
  const mentionReverifyTimers = new Map<string, ReturnType<typeof setTimeout>>();

  function scheduleMentionReverify(input: {
    larkAppId: string;
    messageId: string;
    chatId: string | undefined;
    message: any;
    source: 'receive-ignore' | 'edit-unresolved';
    tenantKey?: string;
  }): void {
    const { larkAppId, messageId, chatId, message, source, tenantKey } = input;
    try {
      if (mentionReverifyClosed) return;
      if (!mentionReverifyEnabled()) return;
      // durable-primary 模式下补偿必须走 primary 入站（canonical admission / 所有权
      // 检查 / 持久输出都在那条链上）。本测试版不支持，直接关闭，绝不绕过
      // primary 派发（独立复核 P1）。默认部署未启用 primary，不受影响。
      if (runtimeOptions.enqueuePrimary) return;
      if (!messageId || !chatId) return;
      if (message?.chat_type === 'p2p') return;
      if (!contentHasMentionPlaceholder(message)) return;
      // 快照里的 @ 已全部落定且没有本 bot（调用方已判定未 @ 我们）= @ 的是别人，
      // 回读只会得出同一结论，不排期。只有仍有未落定的 @ 才值得回读。
      if (mentionSettledElsewhere(larkAppId, message)) return;
      if (isMessageTriggerClaimed(larkAppId, messageId)) return;
      const key = messageTriggerKey(larkAppId, messageId);
      if (mentionReverifyTimers.has(key)) return;
      const slot = acquireReverifySlot(key);
      if (slot !== 'ok') {
        if (slot === 'capacity-full' && !mentionReverifyCapacityWarned) {
          mentionReverifyCapacityWarned = true;
          logger.warn(`[mention-reverify:${larkAppId}] pending 容量已满，跳过补偿 msg=${messageId.substring(0, 12)}`);
        }
        return;
      }
      mentionReverifyDelays ??= parseReverifyDelaysMs(process.env.BOTMUX_MENTION_REVERIFY_DELAYS_MS);
      const delays = mentionReverifyDelays;
      const chatIdForLog = chatId;
      const attempt = (idx: number): void => {
        if (mentionReverifyClosed) {
          releaseReverifySlot(key);
          return;
        }
        const wait = idx === 0 ? delays[0] : delays[idx] - delays[idx - 1];
        const timer = setTimeout(() => {
          mentionReverifyTimers.delete(key);
          if (mentionReverifyClosed) {
            releaseReverifySlot(key);
            return;
          }
          void (async () => {
            const outcome = await runMentionReverifyReadback({ larkAppId, messageId, chatId: chatIdForLog, source, tenantKey });
            if (mentionReverifyClosed || outcome !== 'retry') {
              releaseReverifySlot(key);
              return;
            }
            if (idx + 1 < delays.length) {
              // 整条重试梯持续占用同一个 pending 名额：容量统计与 busy 保护
              // 都覆盖到序列终结为止（独立复核 P2）。
              attempt(idx + 1);
              return;
            }
            logger.warn(
              `[mention-reverify:${larkAppId}] @ 占位符存在但 ${delays.length} 次权威回读仍未见本 bot mention，放弃 ` +
              `chat=${chatIdForLog.substring(0, 12)} msg=${messageId.substring(0, 12)} source=${source}`,
            );
            releaseReverifySlot(key);
          })().catch(err => {
            logger.warn(
              `[mention-reverify:${larkAppId}] 补偿执行异常 msg=${messageId.substring(0, 12)}: `
              + `${err instanceof Error ? err.message : err}`,
            );
            releaseReverifySlot(key);
          });
        }, wait);
        timer.unref?.();
        mentionReverifyTimers.set(key, timer);
      };
      attempt(0);
      logger.debug(
        `[mention-reverify:${larkAppId}] 已排期补偿 chat=${chatId.substring(0, 12)} ` +
        `msg=${messageId.substring(0, 12)} source=${source}`,
      );
    } catch (err) {
      logger.warn(
        `[mention-reverify:${larkAppId}] 排期失败 msg=${String(messageId).substring(0, 12)}: `
        + `${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /** 调用方已确认没 @ 本 bot 时，能否断定「@ 都已落定且指向别人」。本 bot open_id
   * 还没探明时无从排除自己，按未落定处理（继续排期 / 重试，回读前会再探一次）。 */
  function mentionSettledElsewhere(larkAppId: string, message: any): boolean {
    return !!getBot(larkAppId).botOpenId && mentionPlaceholdersSettled(message);
  }

  async function runMentionReverifyReadback(input: {
    larkAppId: string;
    messageId: string;
    chatId: string;
    source: string;
    tenantKey?: string;
  }): Promise<'dispatched' | 'claimed' | 'elsewhere' | 'retry'> {
    const { larkAppId, messageId, chatId, source, tenantKey } = input;
    if (mentionReverifyClosed) return 'elsewhere';
    const reverifyDomainScope = recallDomainScope(larkAppId);
    let current: any;
    try {
      current = await readExactMessageForMention(larkAppId, messageId);
    } catch (err) {
      logger.debug(
        `[mention-reverify:${larkAppId}] 回读失败（稍后重试） msg=${messageId.substring(0, 12)}: `
        + `${err instanceof Error ? err.message : err}`,
      );
      return 'retry';
    }
    if (mentionReverifyClosed) return 'elsewhere';
    if (!current) {
      logger.debug(
        `[mention-reverify:${larkAppId}] 回读未包含请求消息（稍后重试） msg=${messageId.substring(0, 12)}`,
      );
      return 'retry';
    }
    if (isMessagePayloadMarkedDeleted(current)) {
      const currentChatId = typeof current.chat_id === 'string' ? current.chat_id.trim() : '';
      const expectedChatId = typeof chatId === 'string' ? chatId.trim() : '';
      if (currentChatId && expectedChatId && currentChatId !== expectedChatId) {
        logger.warn(
          `[mention-reverify:${larkAppId}] 回读撤回消息 chat_id 不一致，跳过清理 `
          + `msg=${messageId.substring(0, 12)} expected=${expectedChatId.substring(0, 12)} got=${currentChatId.substring(0, 12)}`,
        );
        return 'elsewhere';
      }
      const recalledChatId = currentChatId || expectedChatId;
      logger.debug(
        `[mention-reverify:${larkAppId}] 回读确认消息已撤回/删除，放弃 msg=${messageId.substring(0, 12)}`,
      );
      rememberLocallyRecalledMessage(larkAppId, messageId, recalledChatId, tenantKey, reverifyDomainScope);
      threadPositionCache.markMessageRecalled(larkAppId, messageId);
      observeSessionHistoryLive({
        kind: 'recall',
        larkAppId,
        messageId,
        ...(recalledChatId ? { chatId: recalledChatId } : {}),
      });
      if (recalledChatId
          && current.chat_type !== 'p2p'
          && getCachedChatMode(larkAppId, recalledChatId) !== 'p2p'
          && isGroupContextEnabled(larkAppId, recalledChatId)) {
        const cachedInGroupContext = hasCachedGroupContextMessage(larkAppId, recalledChatId, messageId);
        let confirmedGroup = cachedInGroupContext || source === 'receive-ignore' || current.chat_type === 'group';
        if (!confirmedGroup) {
          const mode = getCachedChatMode(larkAppId, recalledChatId)
            ?? await getChatModeStrict(larkAppId, recalledChatId).catch(() => 'unknown' as const);
          if (mentionReverifyClosed) return 'elsewhere';
          confirmedGroup = mode === 'group' || mode === 'topic';
        }
        if (confirmedGroup
            && (cachedInGroupContext
              || !(assistantMultiUserGroupsOff(larkAppId) && await assistantGroupIsMultiUser(larkAppId, recalledChatId).catch(() => true)))) {
          if (mentionReverifyClosed) return 'elsewhere';
          ingestGroupContextRecall(larkAppId, { chatId: recalledChatId, messageId });
        }
      }
      return 'elsewhere';
    }
    // 与编辑补 @ 同构的 REST → receive 形态归一化；群上下文在原消息入站时已采集，
    // 标记已处理避免复入链路重复采集。
    const data = larkReceiveEventFromHistoryMessage(current, current.chat_id ?? chatId);
    if (tenantKey) data.header = { ...data.header, tenant_key: tenantKey };
    if (typeof current.body?.content === 'string') {
      const msgType = data.message.message_type ?? current.msg_type;
      data.message.content = (!msgType || msgType === 'text')
        ? unwrapParagraphWrappedTextContent(current.body.content)
        : current.body.content;
    }
    data.__groupContextHandled = true;
    await ensureBotOpenId(larkAppId).catch(() => { /* degrade; heartbeat retries */ });
    if (!isBotMentioned(larkAppId, data.message, undefined)) {
      if (mentionSettledElsewhere(larkAppId, data.message)) {
        logger.debug(
          `[mention-reverify:${larkAppId}] @ 已落定且不含本 bot（指向他人、@ 已删或消息已撤回），放弃 ` +
          `msg=${messageId.substring(0, 12)}`,
        );
        return 'elsewhere';
      }
      return 'retry';
    }
    if (isMessageTriggerClaimed(larkAppId, messageId)) return 'claimed';
    logger.info(
      `[mention-reverify:${larkAppId}] mention 晚落定，补派发 chat=${chatId.substring(0, 12)} ` +
      `msg=${messageId.substring(0, 12)} source=${source}`,
    );
    // 与编辑补 @ 同款的两步派发前修正（独立复核 P2）：REST 条目不带 chat_type
    //（归一化默认 'group'），派发前补判 p2p，保证私聊走对权限/路由分支；REST 行
    // 只有 open_id，补 union_id 供团队/授权闸（canTalk）使用，否则仅靠团队身份
    // 授权的发送者会被误判无权限。
    if (data.message.chat_type !== 'p2p' && data.message.chat_id) {
      const mode = await getChatMode(larkAppId, data.message.chat_id);
      if (mode === 'p2p') data.message.chat_type = 'p2p';
    }
    await hydrateReadbackSenderUnionId(data, messageId);
    await processMessageEvent(data, undefined, undefined, 'reverify');
    return 'dispatched';
  }

  interface PrimaryRecoveryState {
    controller: AbortController;
    ready: Promise<void>;
  }
  let primaryRecovery: PrimaryRecoveryState | undefined;
  let primaryLeadershipSignal: AbortSignal | undefined;
  const primaryRecoverySettleMs = Math.min(30_000, Math.max(
    0,
    runtimeOptions.primaryRecoverySettleMs ?? PRIMARY_INGRESS_RECOVERY_SETTLE_MS,
  ));

  const primaryRecoveryPacer = newPrimaryRecoveryPacer();

  type PrimaryIngressInput = Parameters<
    NonNullable<LarkEventDispatcherRuntimeOptions['enqueuePrimary']>
  >[0];
  const DEFERRED_PRIMARY_ENQUEUE = Symbol('deferred_primary_enqueue');
  let primaryIngressReservationTail = Promise.resolve();
  const enqueuePrimaryInArrivalOrder = (
    buildInput: () => PrimaryIngressInput | null | Promise<PrimaryIngressInput | null>,
  ): Promise<unknown> => {
    let resolveAck!: (value: unknown) => void;
    let rejectAck!: (error: unknown) => void;
    const ack = new Promise<unknown>((resolve, reject) => {
      resolveAck = resolve;
      rejectAck = reject;
    });
    const reservation = primaryIngressReservationTail
      .catch(() => undefined)
      .then(async () => {
        try {
          const input = await buildInput();
          if (input === null) {
            resolveAck(DEFERRED_PRIMARY_ENQUEUE);
            return;
          }
          // Register the concrete partition tail before releasing the app-wide
          // arrival slot. In primary multi-replica mode this write is valid on
          // every SDK client: Feishu uses cluster delivery and randomly picks
          // one connected client, so standby sockets cannot wait for the
          // recovery-leader gate before durably accepting realtime events.
          const enqueue = runtimeOptions.enqueuePrimary;
          if (!enqueue) throw new Error('durable primary enqueue is not configured');
          void enqueue(input).then(resolveAck, rejectAck);
        } catch (error) {
          rejectAck(error);
        }
      });
    primaryIngressReservationTail = reservation.then(() => undefined, () => undefined);
    return ack;
  };

  const scheduleChatGone = (eventType: string, data: any, reason: 'disbanded' | 'bot_removed'): void => {
    const chatId: unknown = data?.chat_id;
    if (typeof chatId === 'string' && chatId) handlers.observeBotMembership?.(chatId, larkAppId, false);
    const handleChatGone = handlers.handleChatGone;
    if (typeof chatId !== 'string' || !chatId || !handleChatGone) return;
    scheduleAckSafeEvent(
      `${eventType}:${larkAppId}:${eventIdForKey(data) ?? unkeyableEventKey()}`,
      () => handleChatGone(chatId, larkAppId, reason),
      `${eventType} event`,
    );
  };

  let receiveMessageEntry: ((rawData: any) => any) | undefined;
  const eventDispatcher = new Lark.EventDispatcher({}).register({
    // 机器人自定义菜单点击（单聊菜单项「推送事件」）。事件不带 chat_id，
    // 由 daemon 按 operator.open_id 解析私聊目标并复用斜杠命令路由。
    [BOT_MENU_EVENT]: (data: any) => {
      const event = parseBotMenuEvent(data);
      if (!event) {
        logger.warn(`[bot-menu:${larkAppId}] ignored malformed menu event payload`);
        return;
      }
      const handleBotMenu = handlers.handleBotMenu;
      if (!handleBotMenu) return;
      const dedupeKey = botMenuEventDedupeKey(event);
      const eventKey = `${BOT_MENU_EVENT}:${larkAppId}:${dedupeKey || unkeyableEventKey()}`;
      scheduleAckSafeEvent(eventKey, async () => {
        try {
          await handleBotMenu(event, larkAppId);
        } catch (err) {
          logger.error(`Error handling bot menu event: ${err}`);
        }
      }, 'bot-menu event');
    },
    // 主动开工 — 场景①: the bot was added to a chat. Hand off to the daemon,
    // which gates on the autoStartOnGroupJoin toggle + allowedUser membership.
    // Requires this event to be subscribed for the app in the Feishu console.
    'im.chat.member.bot.added_v1': (data: any) => {
      const chatIdForKey: string | undefined = data?.chat_id;
      const operatorForKey: string | undefined = data?.operator_id?.open_id;
      const eventKey = `im.chat.member.bot.added_v1:${larkAppId}:${eventIdForKey(data) ?? `${chatIdForKey ?? 'unknown'}:${operatorForKey ?? 'unknown'}`}`;
      // 飞书只把 bot.added 推给「进群的那个 bot 自己的 app」(官方文档语義,
      // codex 复审证实),且生产是 PM2「一 bot 一 daemon 进程」(daemon.ts
      // "Load the assigned bot (one daemon per bot)")——同群其他 bot 的缓存在
      // 别的进程,这里够不到,只能清自己的 key。覆盖增量其实很小:新添进群
      // 时本 bot 此前若恰有该群条目（曾被移出又拉回),避免带着上轮陈旧数放行。
      // 「拉了别的 bot 进群→存量 bot 陈旧」方向无事件信号,靠「消息 @ 了别的
      // 成员时 revalidateSolo 重查人数」+ TTL 兜底。
      if (chatIdForKey) {
        invalidateChatStats(larkAppId, chatIdForKey);
        handlers.observeBotMembership?.(chatIdForKey, larkAppId, true);
      }
      scheduleAckSafeEvent(eventKey, async () => {
      try {
        const chatId: string | undefined = data?.chat_id;
        const operatorOpenId: string | undefined = data?.operator_id?.open_id;
        if (!chatId) return;
        // 拉新群时静默带进来的管家（决策看板）：只是进群好之后用自己的身份发消息，
        // 这次入群不跑入群钩子 / 入群命令 / 拉 owner / 自动开工，不发言也不开会话。
        if (isStewardSilentJoin(config.session.dataDir, larkAppId, chatId)) {
          logger.info(`[steward-join] joined chat=${chatId.substring(0, 12)} silently as a steward; skipping group-join actions`);
          return;
        }
        // 个人助理模式不允许多人群：被拉进真人 ≥2 的群时入群钩子 / 入群命令 / 拉 owner / 归属 / 自动开工一概不做。
        if (assistantMultiUserGroupsOff(larkAppId)
          && (await getGroupStats(larkAppId, chatId, { requireFresh: true })).userCount !== 1) {
          logger.info(`[assistant-mode:${larkAppId}] bot added to multi-user group ${chatId.substring(0, 12)}; ignoring`);
          return;
        }
        logger.info(`[auto-start:入群] bot added to chat=${chatId.substring(0, 12)} by ${String(operatorOpenId ?? '?').substring(0, 12)}`);
        // chat.bot_added 观察钩子：拉群信号（应急群自动化的触发点之一）。
        // 放在 scheduleAckSafeEvent 的去重 claim 之后，重推不会重复发射。
        try {
          emitHookEvent('chat.bot_added', { larkAppId, chatId, operatorOpenId });
        } catch (err) {
          logger.debug(`[hooks:${larkAppId}] chat.bot_added emit failed: ${err}`);
        }
        // 主动开工 — 入群执行命令（bots.json groupJoinCommand，不经 CLI/LLM）。
        // 不受 autoStartOnGroupJoin / allowedUser 在群闸约束，两者独立。
        try {
          const joinCfg = getBot(larkAppId).config;
          const joinCommand = joinCfg.groupJoinCommand?.trim();
          if (joinCfg.groupJoinCommandEnabled === true && joinCommand) {
            runGroupJoinCommand(joinCommand, { larkAppId, chatId, operatorOpenId });
          }
        } catch (err) {
          logger.warn(`[group-join-command:${larkAppId}] skipped: ${err}`);
        }
        // 进群先自动拉 owner（不受任何开工开关影响，失败仅日志）：bot 应始终
        // 处于 owner 可见的群里。放在 handleBotAdded 之前，让 autoStart 的
        // D7「群内需有 allowedUser」闸能吃到刚拉进来的 owner。
        await autoInviteOwnerOnGroupJoin(larkAppId, chatId, operatorOpenId)
          .catch(err => logger.warn(`[groups] autoInviteOwner error (bot=${larkAppId} chat=${chatId}): ${err?.message ?? err}`));
        // 重新入群立即解除该群监听熔断，不必等 10 分钟慢探测。
        listenerChatSucceeded(larkAppId, chatId);
        await handlers.handleBotAdded?.(chatId, operatorOpenId, larkAppId);
      } catch (err) {
        logger.error(`Error handling bot-added event: ${err}`);
      }
      }, 'bot-added event');
    },
    // bot.deleted 同样只推给被移出的 bot 自己的 app——清自己的 key 即可(语义
    // 同 bot.added:进程边界上够不到兄弟 daemon;「别的 bot 离群→存量 bot
    // 陈旧」靠①守卫+TTL)。user.added/deleted_v1 推给群内已订阅的所有 bot
    // app,每个 bot 自己的 WS 都收到,各自清自己那条。缓存失效是纯本地 map 删除,
    // 同步处理且幂等;bot 被移出后关本 bot 在群里的会话则按 event id 去重、放到 ACK 之后跑。
    'im.chat.member.bot.deleted_v1': (data: any) => {
      const chatId: string | undefined = data?.chat_id;
      if (chatId) {
        invalidateChatStats(larkAppId, chatId);
        try { new OwnerGroupFollowStore(config.session.dataDir, larkAppId).removed(chatId); }
        catch { logger.warn('[owner-group-follow] failed to record bot removal'); }
      }
      scheduleChatGone('im.chat.member.bot.deleted_v1', data, 'bot_removed');
    },
    // 群解散推给群内每个订阅了它的 bot,各自关自己的会话。
    [CHAT_DISBANDED_EVENT]: (data: any) => {
      scheduleChatGone(CHAT_DISBANDED_EVENT, data, 'disbanded');
    },
    'im.chat.member.user.added_v1': (data: any) => {
      const chatId: string | undefined = data?.chat_id;
      if (chatId) invalidateChatStats(larkAppId, chatId);
    },
    'im.chat.member.user.deleted_v1': (data: any) => {
      const chatId: string | undefined = data?.chat_id;
      if (chatId) invalidateChatStats(larkAppId, chatId);
      if (chatId && handlers.handleChatMemberUserDeleted) {
        const users: unknown = data?.users;
        const ids = (Array.isArray(users) ? users : [])
          .map((u: any) => u?.user_id?.open_id)
          .filter((v: unknown): v is string => typeof v === 'string' && v.length > 0);
        if (ids.length) {
          void Promise.resolve(handlers.handleChatMemberUserDeleted(chatId, ids, larkAppId))
            .catch(err => logger.warn(`[event] handleChatMemberUserDeleted failed: ${String(err)}`));
        }
      }
    },
    // 文档评论入口（/watch-comment / /subscribe-lark-doc）。notice 事件主要覆盖 @Bot
    // 通知；普通评论由 daemon 应用身份轮询补齐，不依赖逐文件 subscribe API。
    'drive.notice.comment_add_v1': (data: any) => handleCommentEventAckSafe(data, larkAppId, handlers),
    [VC_BOT_MEETING_INVITED_EVENT]: (data: any) =>
      handleVcMeetingPushEventAckSafe(data, larkAppId, handlers, 'meeting_invited', VC_BOT_MEETING_INVITED_EVENT),
    [VC_BOT_MEETING_ACTIVITY_EVENT]: (data: any) =>
      handleVcMeetingPushEventAckSafe(data, larkAppId, handlers, 'meeting_activity', VC_BOT_MEETING_ACTIVITY_EVENT),
    [VC_BOT_MEETING_ENDED_EVENT]: (data: any) =>
      handleVcMeetingPushEventAckSafe(data, larkAppId, handlers, 'meeting_ended', VC_BOT_MEETING_ENDED_EVENT),
    [VC_PARTICIPANT_MEETING_JOINED_EVENT]: (data: any) =>
      handleVcMeetingPushEventAckSafe(data, larkAppId, handlers, 'participant_meeting_joined', VC_PARTICIPANT_MEETING_JOINED_EVENT),
    'card.action.trigger': async (data: any) => {
      const receivedAtMs = Date.now();
      const normalized = normalizeCardActionData(data);
      logCardActionDiagnostics('dispatcher', data, normalized);
      data = normalized;
      const actionType = cardActionType(data);
      // Private one-shot snapshots and noncanonical auxiliary session cards
      // cannot join the public canonical-card durable lane. Their close clicks
      // use the direct handler for the live busy guard/toast and native-dialog-
      // confirmed close. Auxiliary routing is independent of feedback privacy.
      const directSessionCardClose = actionType === 'close'
        && (data?.action?.value?.visibility === 'private'
          || data?.action?.value?.auxiliary_card === '1');
      if (
        runtimeOptions.enqueuePrimary
        && actionType
        && !directSessionCardClose
        && PRIMARY_UNSAFE_SESSION_LIFECYCLE_ACTIONS.has(actionType)
        && (actionType !== 'toggle_display'
          || (data?.action?.value?.visibility !== 'private'
            && getBot(larkAppId).config.privateCard !== true))
      ) {
        let authorizedControl = false;
        if (
          runtimeOptions.enqueuePrimaryControl
          && (actionType === 'close' || actionType === 'resume' || actionType === 'toggle_display')
          && data?.action?.value?.visibility !== 'private'
          && getBot(larkAppId).config.privateCard !== true
        ) {
          try {
            authorizedControl = await runtimeOptions.authorizePrimaryControl?.(data) === true;
          } catch (error) {
            logger.warn(
              `[card-action] durable primary authorization failed closed: app=${larkAppId} `
              + `action=${actionType} error=${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
        if (
          runtimeOptions.enqueuePrimaryControl
          && authorizedControl
          && (actionType === 'close' || actionType === 'resume' || actionType === 'toggle_display')
          && data?.action?.value?.visibility !== 'private'
          && getBot(larkAppId).config.privateCard !== true
        ) {
          try {
            const stableEventId = eventIdForKey(data);
            const sessionId = data?.action?.value?.session_id;
            if (typeof stableEventId !== 'string' || !stableEventId.trim()
                || typeof sessionId !== 'string' || !sessionId.trim()) {
              throw new Error('stable card interaction/session identity is missing');
            }
            const eventId = durableLarkSessionControlEventId(larkAppId, stableEventId);
            const partitionKey = durableInteractiveSessionControlPartition(larkAppId, sessionId);
            const inserted = await runtimeOptions.enqueuePrimaryControl({ eventId, partitionKey, data });
            if ((inserted as { kind?: unknown } | undefined)?.kind === 'duplicate') {
              return {
                toast: {
                  type: 'info',
                  content: t('toast.action_received_no_repeat', undefined, localeForBot(larkAppId)),
                },
              };
            }
            const busyCloseToast = actionType === 'close'
                && !closeBusyAlreadyConfirmed(data?.action?.value)
              ? runtimeOptions.busyCloseToastPrimaryControl
              : undefined;
            if (busyCloseToast) {
              try {
                const waitMs = Math.max(
                  0,
                  cardActionAckBudgetMs(larkAppId)
                    - (Date.now() - receivedAtMs)
                    - CARD_ACTION_ACK_RESPONSE_HEADROOM_MS,
                );
                const content = waitMs > 0
                  ? await busyCloseToast(eventId, waitMs)
                  : undefined;
                if (content) return { toast: { type: 'warning', content } };
              } catch (error) {
                // The durable control remains authoritative. A presentation
                // read failure falls back to the generic background ACK without
                // a card replacement; the final outbox update still converges it.
                logger.warn(
                  `[card-action] busy-close toast read failed: app=${larkAppId} `
                  + `error=${error instanceof Error ? error.message : String(error)}`,
                );
              }
            }
            let pendingCard: Record<string, unknown> | undefined;
            // Once the close waited for a final result, its durable outbox owns
            // the card exclusively. A pending callback card returned afterwards
            // can overwrite an active/closed PATCH that already won the race.
            if (!busyCloseToast) {
              try {
                pendingCard = await runtimeOptions.pendingPrimaryControlCard?.(data);
              } catch (error) {
                // The durable event is already authoritative. A presentation
                // failure must not turn a safely accepted lifecycle request into
                // a false rejection; the final outbox update still converges it.
                logger.warn(
                  `[card-action] durable primary pending card render failed: app=${larkAppId} `
                  + `action=${actionType} error=${error instanceof Error ? error.message : String(error)}`,
                );
              }
            }
            return {
              toast: {
                type: 'info',
                content: t('toast.action_received_bg', undefined, localeForBot(larkAppId)),
              },
              ...(pendingCard ? { card: { type: 'raw' as const, data: pendingCard } } : {}),
            };
          } catch (error) {
            logger.error(
              `[card-action] durable primary control enqueue failed: app=${larkAppId} `
              + `action=${actionType} error=${error instanceof Error ? error.message : String(error)}`,
            );
            return {
              toast: {
                type: 'warning',
                content: t(
                  'card.action.primary_lifecycle_unavailable',
                  undefined,
                  localeForBot(larkAppId),
                ),
              },
            };
          }
        }
        logger.warn(
          `[card-action] durable primary rejected unfenced session lifecycle action: `
          + `app=${larkAppId} action=${actionType}`,
        );
        return {
          toast: {
            type: 'warning',
            content: t(
              // #2062 F6: a refused display toggle is an old card or a viewer
              // without operate rights, not an unsupported lifecycle action.
              actionType === 'toggle_display'
                ? 'card.action.primary_display_unavailable'
                : 'card.action.primary_lifecycle_unavailable',
              undefined,
              localeForBot(larkAppId),
            ),
          },
        };
      }
      return handleCardActionAckSafe(data, larkAppId, handlers);
    },
    // 表情回复事件：未启用 reactionEventTrigger 时保持显式 no-op，避免 SDK
    // 因缺 handler 打 "no im.message.reaction.created_v1 handle" 警告刷屏。
    // 启用后仅在事件格式合法且 emoji 命中配置白名单时，经 ACK-safe 去重转交 daemon
    // 校验目标消息归属、发信权限与活跃会话路由。
    [MESSAGE_REACTION_CREATED_EVENT]: (data: any) => {
      let reactionCfg: import('./reaction-event.js').ReactionEventTriggerConfig | undefined;
      try {
        reactionCfg = getBot(larkAppId)?.config.reactionEventTrigger;
      } catch {
        return;
      }
      if (!reactionCfg?.enabled) return;
      const event = parseReactionCreatedEvent(data);
      if (!event) return;
      if (!matchesReactionEventEmoji(reactionCfg, event.emojiType)) return;
      const handleReactionCreated = handlers.handleReactionCreated;
      if (!handleReactionCreated) return;
      const dedupeKey = reactionEventDedupeKey(event);
      const eventKey = `${MESSAGE_REACTION_CREATED_EVENT}:${larkAppId}:${dedupeKey || unkeyableEventKey()}`;
      scheduleAckSafeEvent(eventKey, async () => {
        try {
          await handleReactionCreated(event, larkAppId);
        } catch (err) {
          logger.error(`Error handling reaction created event: ${err}`);
        }
      }, 'reaction-created event', dedupeKey
        ? () => claimMessageOnce(larkAppId, eventKey)
        : undefined);
    },
    'im.message.reaction.deleted_v1': () => {},
    'im.message.receive_v1': receiveMessageEntry = function receiveMessage(
      rawData: any,
      privateReceiptSettled = false,
      internalChecked = false,
      cardChecked = false,
      lateCaptureChecked = false,
      precheckedLateRecall?: LateInboundRecallCheckResult,
    ): any {
      threadPositionCache.markDirty(larkAppId, rawData?.message?.thread_id);
      threadPositionCache.observeMessage(larkAppId, rawData?.message?.thread_id, rawData?.message?.message_id);
      // Redact and unwrap `<p>…</p>` rich-text wrappers at the earliest synchronous
      // boundary, before pre-ACK capture, slash-command routing, or durable Inbox
      // persistence can observe an alternate raw representation. The settled-receipt
      // re-entry passes the already redacted and normalized event.
      let data = privateReceiptSettled
        ? rawData
        : normalizeInboundTextEvent(redactProtectedLarkEvent(rawData, config.session.dataDir));
      if (!runtimeOptions.enqueuePrimary && !cardChecked && isCardEnvelope(data?.message)) {
        const echo = personalCardEcho(larkAppId, data);
        if (typeof echo !== 'boolean') return echo.then(match => {
          if (!match) return receiveMessage(data, privateReceiptSettled, internalChecked, true);
        });
        if (echo) return;
      }
      observeSessionHistoryLive({ kind: 'message', source: 'inbound', larkAppId, message: data });
      // The SDK acknowledges when this callback returns. Capture before the
      // ordinary ACK-safe async scheduler, or a crash could lose accepted input.
      // Durable primary is the exception: its callback must first persist the
      // redacted event in Inbox. The claimed consumer performs capture below,
      // so a crash before ACK cannot lose accepted input and a crash after ACK
      // cannot bypass the provider-neutral retry/fencing path.
      // Non-primary protocol acceptance must finish before SDK ACK and before
      // generic seen-message claiming. The internal inbox owns event deduplication.
      if (!runtimeOptions.enqueuePrimary && !internalChecked) {
        const internal = internalTaskIngress(data);
        if (internal) return internal.then(result => {
          if (!result) return receiveMessage(data, privateReceiptSettled, true);
          if (result.kind === 'retry') throw new Error(`internal task ingress retry: ${result.reason}`);
        });
      }
      const privateIngressKind = privateOncallIngressKind(larkAppId, data);
      const privateIngress = privateIngressKind !== undefined;
      if (!privateReceiptSettled && !runtimeOptions.enqueuePrimary
        && privateIngressKind === 'pending' && data?.sender?.sender_type === 'user') {
        const owner = data.sender.sender_id?.open_id;
        if (owner?.startsWith('ou_')) {
          // Do not claim or capture an ambiguous DM before the provider identity
          // is known. Waiting before ACK lets a crash safely redeliver the event;
          // the settled receipt then decides between private and ordinary capture.
          return serializeByAnchor(privateIntakeDeliveryLane(larkAppId, owner), async () => {}, 0)
            .then(() => receiveMessage(data, true));
        }
      }
      if (privateIngress && data?.message?.chat_type !== 'p2p') data = { ...data, __oncallPrivateGroupIngress: true };
      // 断线补收的旧消息不交给输入捕获：等待中的绑定可能是之后才建的，旧话不能替人确认。
      // 已经当成普通消息处理过的，重推时也不再捕获：那一轮里才登记的提问不能拿它当回答。
      // 捕获的终态拒绝（绑定权威失效/消息冲突）由捕获子系统持有：既不能回落成无关 Worker
      // 提问，也不能让它同步抛出把整群补收钉在 60s 重试里；与私聊折叠、primary 认领消费者同口径。
      if (!runtimeOptions.enqueuePrimary && !privateIngress && data?.__durableRecovery?.ingressGap !== true
          && !hasClaimedMessage(larkAppId, data?.message?.message_id ?? '')) {
        const captureMsg = data?.message;
        const captureMsgId = typeof captureMsg?.message_id === 'string' ? captureMsg.message_id : '';
        const captureChatId = typeof captureMsg?.chat_id === 'string' ? captureMsg.chat_id : '';
        const captureTenantKey = extractEventTenantKey(data);
        const captureDomainScope = recallDomainScope(larkAppId);
        const mayHitCapture = Boolean(
          handlers.captureHumanInput
          && data?.sender?.sender_type === 'user'
          && (!handlers.hasPendingHumanInputCapture || handlers.hasPendingHumanInputCapture(data)),
        );
        if (mayHitCapture && (
          isMessagePayloadMarkedDeleted(captureMsg)
          || isRecentlyRecalledLocally(larkAppId, captureMsgId, captureChatId, captureTenantKey, captureDomainScope)
        )) {
          if (captureMsgId) {
            if (isMessagePayloadMarkedDeleted(captureMsg)) {
              rememberLocallyRecalledMessage(larkAppId, captureMsgId, captureChatId, captureTenantKey, captureDomainScope);
            }
            claimMessageOnce(larkAppId, captureMsgId);
            threadPositionCache.markMessageRecalled(larkAppId, captureMsgId);
            observeSessionHistoryLive({ kind: 'recall', larkAppId, messageId: captureMsgId, ...(captureChatId ? { chatId: captureChatId } : {}) });
            if (captureMsg?.chat_type !== 'p2p' && captureChatId) {
              void allowRecallGroupContextTombstone(larkAppId, captureChatId, captureMsgId)
                .then(allowed => {
                  if (allowed) ingestGroupContextRecall(larkAppId, { chatId: captureChatId, messageId: captureMsgId });
                })
                .catch(() => undefined);
            }
          }
          return;
        }
        if (mayHitCapture && !lateCaptureChecked
            && data?.__durableRecovery?.source !== 'lark-history'
            && isLateInboundMessageAge(captureMsg?.create_time ?? captureMsg?.createTime)) {
          return checkLateInboundMessageRecalled({
            larkAppId,
            messageId: captureMsgId,
            chatId: captureChatId,
            createTime: captureMsg?.create_time ?? captureMsg?.createTime,
            timeoutMs: LATE_INBOUND_PRE_ACK_LOOKUP_TIMEOUT_MS,
            getMessageDetail,
          }).then(verdict => {
            if (verdict.gone || isRecentlyRecalledLocally(larkAppId, captureMsgId, captureChatId, captureTenantKey, captureDomainScope)) {
              logger.info(
                `[late-recall:${larkAppId}] skipping late ${verdict.gone ? verdict.reason : 'readback_deleted'} `
                + `msg=${captureMsgId.substring(0, 12)} chat=${captureChatId.substring(0, 12)} stage=pre-ack-capture`,
              );
              if (captureMsgId) {
                if (verdict.gone) {
                  rememberLocallyRecalledMessage(larkAppId, captureMsgId, captureChatId, captureTenantKey, captureDomainScope);
                }
                claimMessageOnce(larkAppId, captureMsgId);
                threadPositionCache.markMessageRecalled(larkAppId, captureMsgId);
                observeSessionHistoryLive({ kind: 'recall', larkAppId, messageId: captureMsgId, ...(captureChatId ? { chatId: captureChatId } : {}) });
                if (captureMsg?.chat_type !== 'p2p' && captureChatId) {
                  void allowRecallGroupContextTombstone(larkAppId, captureChatId, captureMsgId)
                    .then(allowed => {
                      if (allowed) ingestGroupContextRecall(larkAppId, { chatId: captureChatId, messageId: captureMsgId });
                    })
                    .catch(() => undefined);
                }
              }
              return;
            }
            // Only carry a confirmed-present verdict into processMessageEvent; a
            // tight pre-ACK timeout still gets the full post-ACK budget if not captured.
            const reusable = verdict.reason === 'present' ? verdict : undefined;
            return receiveMessage(data, privateReceiptSettled, internalChecked, cardChecked, true, reusable);
          });
        }
        let captured = false;
        try {
          captured = handlers.captureHumanInput?.(data) === true;
        } catch (error) {
          if (!isInputCaptureTerminalRejection(error)) throw error;
          captured = true;
        }
        if (captured) {
          if (data?.message?.message_id) markMessageTriggered(larkAppId, data.message.message_id);
          return;
        }
        // The pre-ACK verdict can age while the event waits for the per-anchor
        // queue. Once capture declines, ordinary dispatch must read back again.
        precheckedLateRecall = undefined;
      }
      // Dedupe by message_id (stable across re-pushes / event_id re-mints /
      // daemon restarts), persisted so the 6h re-push tier or a restart can't
      // replay an already-handled message. Fall back to the in-memory event-id
      // claim only when message_id is absent (shouldn't happen for real messages).
      const messageIdForKey = data?.message?.message_id;
      const eventKey = `im.message.receive_v1:${larkAppId}:${messageIdForKey ?? eventIdForKey(data) ?? unkeyableEventKey()}`;
      const rawMessage = data?.message;
      const rawChatId = typeof rawMessage?.chat_id === 'string' ? rawMessage.chat_id : undefined;
      const rawTenantKey = extractEventTenantKey(data);
      const claim = messageIdForKey
        ? privateIngress && rawMessage?.chat_type !== 'p2p'
          ? () => !isMessageTriggerClaimed(larkAppId, messageIdForKey)
            && !isRecentlyRecalledLocally(larkAppId, messageIdForKey, rawChatId, rawTenantKey)
          : () => !isRecentlyRecalledLocally(larkAppId, messageIdForKey, rawChatId, rawTenantKey)
            && claimMessageOnce(larkAppId, messageIdForKey)
        : () => claimEventOnce(eventKey);
      const ingressAnchor = rawMessageIngressAnchor(larkAppId, rawMessage);
      if (runtimeOptions.enqueuePrimary && !isTraeLoginCallbackEvent(data)) {
        const recalledLocally = messageIdForKey
          ? isRecentlyRecalledLocally(larkAppId, messageIdForKey, rawChatId, rawTenantKey)
          : false;
        if (messageIdForKey && (recalledLocally || hasTriggeredMessage(larkAppId, messageIdForKey))) {
          markHostedIngressDuplicate();
          try {
            messageAckRegistry.record({
              messageId: messageIdForKey,
              status: 'ignored',
              reason: recalledLocally ? 'late_message_recalled' : 'duplicate_delivery',
              botAppId: larkAppId,
              chatId: rawChatId,
            });
          } catch { /* observational only */ }
          return;
        }
        const chatModeReady = rawMessage?.chat_type === 'group'
          ? runtimeOptions.awaitPrimaryOrderingChatMode?.(rawMessage?.chat_id, eventKey)
          : undefined;
        return enqueuePrimaryInArrivalOrder(async () => {
          if (chatModeReady) await chatModeReady;
          return {
            eventId: eventKey,
            partitionKey: ingressAnchor,
            data,
          };
        }).then(result => {
          if ((result as { kind?: unknown } | undefined)?.kind === 'duplicate') {
            markHostedIngressDuplicate();
            if (messageIdForKey) {
              try {
                messageAckRegistry.record({
                  messageId: messageIdForKey,
                  status: 'ignored',
                  reason: 'duplicate_delivery',
                  botAppId: larkAppId,
                  chatId: typeof rawMessage?.chat_id === 'string' ? rawMessage.chat_id : undefined,
                });
              } catch { /* observational only */ }
            }
          }
        });
      }
      let seedRoutingGate: { ready: Promise<void>; complete: () => void } | undefined;
      // Reserve the app/chat ingress lane before any routing await. Canonical
      // per-anchor serialization inside processMessageEvent remains the final
      // execution fence after aliases and chat mode are resolved.
      const scheduled = scheduleAckSafeEvent(
        eventKey,
        () => {
          // Shadow ingestion begins only after the callback has returned to the
          // SDK ACK path. It runs beside the existing SQLite route and cannot
          // suppress or delay that route on failure. `primary` remains blocked
          // until a durable claim loop owns processing instead of this mirror.
          if (durableInboxShadow && !isTraeLoginCallbackEvent(data)) {
            void enqueueDurableLarkMessage(durableInboxShadow, {
              larkAppId,
              eventId: eventKey,
              partitionKey: ingressAnchor,
              data,
            }).then(result => {
              if (result.kind === 'conflict') {
                logger.error(`[durable-inbox:${larkAppId}] conflicting duplicate event ${eventKey}`);
              }
            }).catch(error => {
              logger.error(
                `[durable-inbox:${larkAppId}] shadow enqueue failed for ${eventKey}: `
                + `${error instanceof Error ? error.message : String(error)}`,
              );
            });
          }
          return serializeByAnchor(
            ingressAnchor,
            () => processMessageEvent(data, seedRoutingGate, undefined, undefined, internalChecked, false, undefined, precheckedLateRecall),
          ).then(() => undefined);
        },
        'message event',
        claim,
      );
      if (!scheduled && messageIdForKey) {
        // 重复投递在 claim 层被静默吞掉：记一条 ignored 回执供管家观测；
        // 已有 buffered/consumed 记录时环形缓存的状态优先级会拒绝降级。
        try {
          messageAckRegistry.record({
            messageId: messageIdForKey,
            status: 'ignored',
            reason: 'duplicate_delivery',
            botAppId: larkAppId,
            chatId: typeof rawMessage?.chat_id === 'string' ? rawMessage.chat_id : undefined,
          });
        } catch { /* observational only */ }
      }
      const rawSenderType = data?.sender?.sender_type;
      const rawMsgType = rawMessage?.message_type ?? rawMessage?.msg_type;
      const mayHoldSeed = rawMessage?.chat_type !== 'p2p'
        || (!rawMessage?.parent_id && CHAT_SCOPE_FORWARD_SEED_TYPES.has(rawMsgType));
      if (
        scheduled
        && !privateIngress
        && config.daemon.forwardFollowupWaitMs > 0
        && rawMessage?.message_id
        && mayHoldSeed
        && !rawMessage.root_id
        && !rawMessage.thread_id
        && rawSenderType !== 'app'
        && rawSenderType !== 'bot'
      ) {
        seedRoutingGate = registerSeedRoutingGate(rawMessage.message_id);
      }
    },
    // 消息编辑（修改已发送消息）。只在编辑后补 @ 了本 bot 且该消息从未触发过任务时
    // 当作延迟首次 @ 处理，见 processMessageUpdatedEvent。投递层用 event_id 去重，
    // 刻意不走 message_id claim（原消息已 claim 过同 id）。
    // 消息撤回：给群聊上下文共享记录写 tombstone（group-context-ingest 自带开关与
    // 错误隔离），并在后台通知会话侧取消排队轮次/回退最后一轮。recall 幂等，无需
    // message_id claim；会话侧钩子 fire-and-forget，不阻塞 WS ACK。
    'im.message.recalled_v1': async (data: any) => {
      const ev = data?.event ?? data;
      const chatId = ev?.chat_id ?? ev?.message?.chat_id;
      const messageId = ev?.message_id ?? ev?.message?.message_id;
      const recallTime = ev?.recall_time;
      if (typeof messageId === 'string' && messageId) {
        rememberLocallyRecalledMessage(larkAppId, messageId, chatId, extractEventTenantKey(data));
        observeSessionHistoryLive({
          kind: 'recall',
          larkAppId,
          messageId,
          ...(typeof chatId === 'string' && chatId ? { chatId } : {}),
          recallTime,
        });
      }
      if (runtimeOptions.enqueuePrimary) {
        if (typeof chatId !== 'string' || !chatId || typeof messageId !== 'string' || !messageId) return;
        const eventKey = `im.message.recalled_v1:${larkAppId}:${eventIdForKey(data) ?? messageId}`;
        await enqueuePrimaryInArrivalOrder(() => ({
          eventId: eventKey,
          eventType: 'lark.im.message.recalled_v1',
          partitionKey: rawMessageIngressAnchor(larkAppId, { chat_id: chatId }),
          data,
        }));
        return;
      }
      threadPositionCache.markMessageRecalled(larkAppId, messageId);
      ingestGroupContextRecall(larkAppId, { chatId, messageId, recallTime });
      if (typeof chatId === 'string' && chatId && typeof messageId === 'string' && messageId
        && runtimeOptions.onMessageRecalled) {
        const recallType = typeof ev?.recall_type === 'string' ? ev.recall_type : undefined;
        const recallTimeMs = Number(recallTime);
        const hookKey = `im.message.recalled_v1:hook:${larkAppId}:${eventIdForKey(data) ?? messageId}`;
        scheduleAckSafeEvent(hookKey, async () => {
          try {
            await runtimeOptions.onMessageRecalled?.({
              larkAppId,
              chatId,
              messageId,
              ...(recallType ? { recallType } : {}),
              ...(Number.isFinite(recallTimeMs) && recallTimeMs > 0 ? { recallTime: recallTimeMs } : {}),
            });
          } catch (err) {
            logger.warn(
              `[message-recalled:${larkAppId}] session recall hook failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }, 'message recall hook');
      }
    },
    'im.message.updated_v1': async (data: any) => {
      const eventMessage = data?.message ?? data?.event?.message;
      const eventKey = `im.message.updated_v1:${larkAppId}:${eventIdForKey(data) ?? eventMessage?.message_id ?? unkeyableEventKey()}`;
      if (runtimeOptions.enqueuePrimary && !isTraeLoginCallbackEvent(data)) {
        // updated_v1 frequently omits chat_id.  Resolve it before durable
        // enqueue so an edit cannot escape to __chatless__ and overtake the
        // recovered receive row in the real chat partition.  Lookup failure
        // rejects the WS callback and relies on Lark redelivery; never ACK an
        // update whose ordering domain is still unknown.
        const recoverRecalledChatId = async (): Promise<string | undefined> => {
          let partitionKey: string | undefined;
          try {
            partitionKey = await runtimeOptions.readPrimaryUpdatedPartitionKey?.(data);
          } catch {
            // A transient store failure can still be recovered from the unique
            // local context row. If neither proves the chat, keep the update retryable.
          }
          const partitionChatId = chatIdFromPrimaryPartition(larkAppId, partitionKey);
          const context = lookupCachedGroupContextChatId(larkAppId, eventMessage?.message_id);
          if (context.kind === 'ambiguous') return undefined;
          const contextChatId = context.kind === 'unique' ? context.chatId : undefined;
          if (partitionChatId && contextChatId && partitionChatId !== contextChatId) return undefined;
          return partitionChatId ?? contextChatId;
        };
        const newIngressAnchor = () => primaryUpdatedMessageIngressAnchor(
          larkAppId,
          eventMessage,
          recoverRecalledChatId,
        );
        const ingressAnchor = newIngressAnchor();
        // Start independent lookups at frame arrival; the reservation FIFO
        // consumes their results in order. Attach a handler immediately so a
        // fast rejection cannot become unhandled while an earlier slot waits.
        void ingressAnchor.catch(() => undefined);
        const ordering = runtimeOptions.resolvePrimaryUpdatedOrdering?.(data, { deferrable: true })
          .catch(() => undefined);
        let recalledEdit: {
          partitionKey: string;
          data: any;
          authoritativeRecall?: true;
        } | undefined;
        const editInput = async (
          orderingKey: string | undefined,
          anchor: Promise<PrimaryUpdatedIngressAnchor> = ingressAnchor,
        ) => {
          const resolved = await anchor;
          const input = {
            eventId: eventKey,
            eventType: 'lark.im.message.updated_v1' as const,
            partitionKey: resolved.partitionKey,
            data: withUpdatedMessageChatId(data, eventMessage, resolved.chatId),
            ...(orderingKey ? { orderingKey } : {}),
            ...(resolved.authoritativeRecall ? { authoritativeRecall: true as const } : {}),
          };
          recalledEdit = input;
          return input;
        };
        const enqueueRecallFallbackOnDuplicate = async (outcome: unknown): Promise<void> => {
          if (!recalledEdit?.authoritativeRecall
              || (outcome as { kind?: unknown } | null)?.kind !== 'duplicate') return;
          const chatId = chatIdFromPrimaryPartition(larkAppId, recalledEdit.partitionKey);
          const messageId = eventMessage?.message_id;
          if (!chatId || typeof messageId !== 'string' || !messageId.startsWith('om_')) {
            throw new Error('durable primary recall fallback lacks verified chat/message identity');
          }
          const enqueue = runtimeOptions.enqueuePrimary;
          if (!enqueue) throw new Error('durable primary enqueue is not configured');
          // Dedup preserves the canonical update and cannot merge newly observed
          // recall proof into it. A separate deterministic recall row still commits
          // cleanup when that update was already consumed as live (or is still queued).
          await enqueue({
            eventId: `im.message.recalled_v1:${larkAppId}:update-fallback:${messageId}`,
            eventType: 'lark.im.message.recalled_v1',
            partitionKey: recalledEdit.partitionKey,
            data: {
              ...recalledEdit.data,
              message_id: messageId,
              chat_id: chatId,
              // Omit recall_time: the consumer stamps it, keeping replay payloads stable.
            },
          });
          observeSessionHistoryLive({ kind: 'recall', larkAppId, messageId, chatId });
        };
        return enqueuePrimaryInArrivalOrder(async () => {
          const resolved = ordering ? await ordering : undefined;
          // If the receive row has not been persisted yet (e.g. arrived at
          // another replica slightly later), give up the arrival slot and
          // wait briefly before enqueuing so this edit inherits its topic key.
          if (resolved?.orderingKey === undefined && resolved?.reason === 'receive-row-missing') {
            return null;
          }
          return editInput(resolved?.orderingKey);
        }).then(async outcome => {
          if (outcome !== DEFERRED_PRIMARY_ENQUEUE) {
            await enqueueRecallFallbackOnDuplicate(outcome);
            return;
          }
          const waited = await runtimeOptions.resolvePrimaryUpdatedOrdering?.(data, { waitForReceiveRow: true })
            .catch(() => undefined);
          const enqueue = runtimeOptions.enqueuePrimary;
          if (!enqueue) throw new Error('durable primary enqueue is not configured');
          // Reuse a fulfilled first lookup. Only a rejected anchor needs fresh
          // detail + partition recovery after the deferred receive-row wait.
          const deferredAnchor = ingressAnchor.catch(() => newIngressAnchor());
          void deferredAnchor.catch(() => undefined);
          const deferredOutcome = await enqueue(await editInput(waited?.orderingKey, deferredAnchor));
          await enqueueRecallFallbackOnDuplicate(deferredOutcome);
        });
      }
      const ingressAnchor = rawMessageIngressAnchor(larkAppId, eventMessage);
      // 事件常不带 chat_id（字段不可靠）；缺时 rawMessageIngressAnchor 收敛到 __chatless__
      // 全局泳道，读回权威消息后再在 processMessageEvent 内按真实 anchor 串行。
      scheduleAckSafeEvent(
        eventKey,
        () => serializeByAnchor(
          ingressAnchor,
          () => processMessageUpdatedEvent(data).then(() => undefined),
        ),
        'message updated event',
      );
    },
  });

  // 诊断：包一层 invoke，记录长连接收到的**每一个**事件类型（含未注册的）。
  // 排查云文档评论事件是否真送达 / 实际事件名用——comment 类一律连 payload 关键字段
  // 一起打。日常其它事件只在 DEBUG 下打，避免刷屏。
  // 仅当 dispatcher 真有 invoke 方法时才包（单测里 Lark.EventDispatcher 是 mock，
  // register() 返回的对象没有 invoke → 不包，避免 undefined.bind 抛错）。
  const __origInvoke = typeof (eventDispatcher as any).invoke === 'function'
    ? (eventDispatcher as any).invoke.bind(eventDispatcher)
    : undefined;
  if (__origInvoke) {
    (eventDispatcher as any).invoke = (...args: any[]) => {
      const data = args[0];
      try {
        const et: string = data?.header?.event_type ?? data?.event_type ?? data?.type ?? 'unknown';
        const isCommentish = typeof et === 'string' && et.includes('comment');
        const isVcMeeting = typeof et === 'string' && (et.startsWith('vc.bot.meeting_') || et === VC_PARTICIPANT_MEETING_JOINED_EVENT);
        if (isCommentish) {
          const ev = data?.event ?? data;
          const p = parseCommentEvent(data);
          logger.info(`[ws-event] ${larkAppId} event_type=${et} → parsed fileToken=${p.fileToken ?? '?'} commentId=${p.commentId ?? '?'} replyId=${p.replyId ?? '?'} isMentioned=${p.isMentioned} operatorOpenId=${p.operatorOpenId ?? '?'} | notice_meta=${JSON.stringify(ev?.notice_meta ?? ev?.noticeMeta ?? null)}`);
        } else if (isVcMeeting) {
          const kind: VcMeetingPushEventKind = et === VC_BOT_MEETING_INVITED_EVENT
            ? 'meeting_invited'
            : et === VC_BOT_MEETING_ENDED_EVENT
              ? 'meeting_ended'
              : et === VC_PARTICIPANT_MEETING_JOINED_EVENT
                ? 'participant_meeting_joined'
                : 'meeting_activity';
          const parsed = parseVcMeetingPushEvent({ data, larkAppId, kind, eventType: et as VcMeetingPushEventType });
          logger.info(`[ws-event] ${larkAppId} event_type=${et} eventId=${parsed.eventId ?? '?'} meetingId=${parsed.meeting.id || '?'} items=${Array.isArray((data?.event ?? data)?.meeting_actitivty_items) ? (data?.event ?? data).meeting_actitivty_items.length : '?'}`);
          if (et === VC_BOT_MEETING_ACTIVITY_EVENT && process.env.DEBUG) {
            logger.info(`[ws-event:raw] ${larkAppId} event_type=${et} eventId=${parsed.eventId ?? '?'} payload=${vcMeetingEventPayloadForLog(data)}`);
          }
        } else if (process.env.DEBUG) {
          logger.info(`[ws-event] ${larkAppId} event_type=${et}`);
        }
      } catch { /* 诊断不阻断分发 */ }
      return __origInvoke(...args);
    };
  }

  let wsClient: LarkConnection | undefined;
  let unregisterLarkDomainConnection: (() => void) | undefined;
  let listenerPollInFlight = false;
  let listenerPollTimer: NodeJS.Timeout | undefined;
  let initialListenerPollTimer: NodeJS.Timeout | undefined;
  let ingressGap: ReturnType<typeof startIngressGapTracker> | undefined;
  let pendingTransportReady: {
    leadershipSignal: AbortSignal;
    resolve: () => void;
  } | undefined;
  let primaryTransportReady = false;

  const beginPrimaryRecovery = (
    leadershipSignal: AbortSignal,
    afterFirstPass?: Promise<void>,
    transportAlreadyReady = false,
  ): Promise<void> => {
    const enqueue = runtimeOptions.enqueuePrimaryRecovery ?? runtimeOptions.enqueuePrimary;
    if (!enqueue) throw new Error('durable primary recovery requires enqueuePrimary');
    primaryRecovery?.controller.abort(new Error('durable primary ingress recovery superseded'));
    const controller = new AbortController();
    const forwardAbort = () => controller.abort(leadershipSignal.reason);
    if (leadershipSignal.aborted) forwardAbort();
    else leadershipSignal.addEventListener('abort', forwardAbort, { once: true });
    let resolveReady!: () => void;
    let rejectReady!: (error: unknown) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    void ready.catch(() => undefined);
    const recovery: PrimaryRecoveryState = { controller, ready };
    primaryRecovery = recovery;
    const recoveryStartedAt = Date.now();
    let recoveryUpperBound: number | undefined = transportAlreadyReady ? recoveryStartedAt : undefined;
    const firstPassUntil = recoveryStartedAt;
    const progress = newPrimaryRecoveryProgress();
    const listRecentChats = PRIMARY_INGRESS_RECOVERY_SCOPE === 'recent'
      ? runtimeOptions.listPrimaryRecoveryChats
      : undefined;
    let recoveryChats: Promise<ChatBrief[]> | undefined;
    const listRecoveryChats = listRecentChats
      ? () => (recoveryChats ??= listRecentChats().catch(error => {
        recoveryChats = undefined;
        throw error;
      }))
      : undefined;
    let rounds = 0;
    let scanned = 0;
    const skippedChats = new Set<string>();
    let enqueued = 0;
    void (async () => {
      try {
        while (!controller.signal.aborted && primaryRecovery === recovery) {
          rounds += 1;
          try {
            if (recoveryUpperBound === undefined) {
              const first = await recoverDurablePrimaryIngressOnce({
                larkAppId,
                enqueue,
                signal: controller.signal,
                now: recoveryStartedAt,
                until: firstPassUntil,
                pacer: primaryRecoveryPacer,
                listChats: listRecoveryChats,
                skipChat: chatId => progress.first.has(chatId),
                onChatRecovered: chatId => { progress.first.add(chatId); },
                persistPrimaryGroupContextRecall: runtimeOptions.persistPrimaryGroupContextRecall,
              });
              progress.noteChats(first.chatIds);
              for (const chatId of first.skippedChatIds) skippedChats.add(chatId);
              scanned += first.scanned;
              enqueued += first.enqueued;
            }
            if (afterFirstPass) {
              await runWithAbortDeadline(
                () => afterFirstPass,
                PRIMARY_INGRESS_TRANSPORT_READY_TIMEOUT_MS,
                'primary ingress transport ready',
                controller.signal,
              );
              controller.signal.throwIfAborted();
              recoveryUpperBound ??= Date.now();
              const second = await recoverDurablePrimaryIngressOnce({
                larkAppId,
                enqueue,
                signal: controller.signal,
                now: recoveryStartedAt,
                until: recoveryUpperBound,
                pacer: primaryRecoveryPacer,
                listChats: listRecoveryChats,
                skipChat: chatId => progress.second.has(chatId),
                onChatRecovered: (chatId, fingerprint) => { progress.second.set(chatId, fingerprint); },
                persistPrimaryGroupContextRecall: runtimeOptions.persistPrimaryGroupContextRecall,
              });
              progress.noteChats(second.chatIds);
              for (const chatId of second.skippedChatIds) skippedChats.add(chatId);
              scanned += second.scanned;
              enqueued += second.enqueued;
              await waitForPrimaryRecoverySettle(
                primaryRecoverySettleMs,
                controller.signal,
              );
              let changed = 0;
              const settled = await recoverDurablePrimaryIngressOnce({
                larkAppId,
                enqueue,
                signal: controller.signal,
                now: recoveryStartedAt,
                until: recoveryUpperBound,
                pacer: primaryRecoveryPacer,
                listChats: listRecoveryChats,
                skipChat: chatId => !progress.second.has(chatId) || progress.settled.has(chatId),
                onChatRecovered: (chatId, fingerprint) => {
                  if (progress.second.get(chatId) === fingerprint) {
                    progress.settled.add(chatId);
                  } else {
                    progress.second.set(chatId, fingerprint);
                    changed += 1;
                  }
                },
                persistPrimaryGroupContextRecall: runtimeOptions.persistPrimaryGroupContextRecall,
              });
              progress.noteChats(settled.chatIds);
              for (const chatId of settled.skippedChatIds) skippedChats.add(chatId);
              scanned += settled.scanned;
              enqueued += settled.enqueued;
              if (changed > 0) {
                throw new Error(
                  `primary ingress recovery history changed during settle window in ${changed} chat(s)`,
                );
              }
              const unsettled = progress.unsettled(settled.chatIds);
              if (unsettled > 0) {
                throw new Error(`primary ingress recovery left ${unsettled} chat(s) unsettled`);
              }
            }
            if (controller.signal.aborted || primaryRecovery !== recovery) {
              throw controller.signal.reason ?? new Error('durable primary ingress recovery superseded');
            }
            logger.info(
              `[durable-primary:${larkAppId}] ingress recovery complete `
              + `chats=${progress.chats.size} scanned=${scanned} enqueued=${enqueued} `
              + `skipped=${skippedChats.size} rounds=${rounds} `
              + `scope=${listRecoveryChats ? 'recent' : 'all'} elapsedMs=${Date.now() - recoveryStartedAt}`,
            );
            resolveReady();
            return;
          } catch (error) {
            if (controller.signal.aborted || primaryRecovery !== recovery) throw error;
            logger.warn(
              `[durable-primary:${larkAppId}] ingress recovery failed closed; retrying: `
              + `${error instanceof Error ? error.message : String(error)}`,
            );
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(() => {
                controller.signal.removeEventListener('abort', onAbort);
                resolve();
              }, PRIMARY_INGRESS_RECOVERY_RETRY_MS);
              timer.unref?.();
              const onAbort = () => {
                clearTimeout(timer);
                reject(controller.signal.reason ?? new Error('durable primary ingress recovery aborted'));
              };
              if (controller.signal.aborted) onAbort();
              else controller.signal.addEventListener('abort', onAbort, { once: true });
            });
          }
        }
        throw controller.signal.reason ?? new Error('durable primary ingress recovery stopped');
      } catch (error) {
        rejectReady(error);
      } finally {
        leadershipSignal.removeEventListener('abort', forwardAbort);
      }
    })();
    return ready;
  };

  const armPrimaryTransportRecovery = (leadershipSignal: AbortSignal): Promise<void> => {
    let resolveTransportReady!: () => void;
    const transportReady = new Promise<void>(resolve => {
      resolveTransportReady = resolve;
    });
    pendingTransportReady = { leadershipSignal, resolve: resolveTransportReady };
    return beginPrimaryRecovery(leadershipSignal, transportReady);
  };

  const settlePrimaryTransportReady = (): void => {
    primaryTransportReady = true;
    const pending = pendingTransportReady;
    if (!pending || pending.leadershipSignal.aborted
        || pending.leadershipSignal !== primaryLeadershipSignal) return;
    pendingTransportReady = undefined;
    pending.resolve();
  };

  const restartPrimaryTransportRecovery = (): void => {
    primaryTransportReady = false;
    if (!runtimeOptions.enqueuePrimary || !primaryLeadershipSignal
        || primaryLeadershipSignal.aborted) return;
    // A replacement during the same outage must keep the first scan's
    // history cutoff and ready promise, including during initial leadership.
    if (pendingTransportReady?.leadershipSignal === primaryLeadershipSignal) return;
    const ready = armPrimaryTransportRecovery(primaryLeadershipSignal);
    void ready.catch(error => {
      if (primaryLeadershipSignal?.aborted) return;
      logger.warn(
        `[durable-primary:${larkAppId}] reconnect recovery stopped unexpectedly: `
        + `${error instanceof Error ? error.message : String(error)}`,
      );
    });
  };

  const transportConnected = (): void => {
    settlePrimaryTransportReady();
    ingressGap?.connected();
  };
  const transportDisconnected = (outageSince?: number, connectedAnchor?: number): void => {
    restartPrimaryTransportRecovery();
    ingressGap?.disconnected(outageSince, connectedAnchor);
  };

  const connect = (): LarkConnection => {
    if (wsClient) return wsClient;
    // Primary 由 durable recovery 补收；单机路径补长断线 / 重启的缺口。
    if (!runtimeOptions.enqueuePrimary) {
      ingressGap ??= startIngressGapTracker({
        larkAppId,
        dispatch: data => {
          void Promise.resolve(receiveMessageEntry!(data)).catch(err => logger.error(
            `[ingress-gap:${larkAppId}] dispatch failed msg=${data?.message?.message_id}: `
            + `${err instanceof Error ? err.message : String(err)}`,
          ));
        },
        sessionsReady,
        listKnownP2pChats: handlers.listKnownP2pChats,
        excludedChatIds: handlers.excludedIngressGapChatIds,
        isAnsweredNatively: handlers.isAnsweredByNativeIntake,
        isSessionOwner: (anchor, appId) => handlers.isSessionOwner?.(anchor, appId) ?? false,
        hasScheduleMessageTrigger: handlers.hasScheduleMessageTrigger,
        resolveCrossChatFollowedThread: handlers.resolveCrossChatFollowedThread,
      });
    }
    const connectionBot = getBot(larkAppId) as BotState | undefined;
    const hostedTransport = connectionBot?.config.larkTransport?.mode === 'hosted'
      ? connectionBot.config.larkTransport
      : undefined;
    if (hostedTransport) {
      wsClient = startHostedLarkConnection({
        appId: larkAppId,
        platformUrl: hostedTransport.platformUrl,
        eventDispatcher,
        credentialProvider: hostedTransport.credentialRef
          ? createHostedFileCredentialProvider(hostedTransport.credentialRef)
          : undefined,
        hostedBotId: hostedTransport.hostedBotId,
        brand,
        openApiBaseUrl: getBot(larkAppId).config.openApiBaseUrl,
        lifecycle: {
          onReady: transportConnected,
          onReconnecting: transportDisconnected,
          onReconnected: transportConnected,
          onRestarting: transportDisconnected,
        },
      });
    } else {
      wsClient = startLarkConnection(larkAppId, larkAppSecret, eventDispatcher, brand, {
        clientAssertion: runtimeOptions.clientAssertion ?? connectionBot?.config.clientAssertion,
        onReady: transportConnected,
        onReconnecting: transportDisconnected,
        onReconnected: transportConnected,
        onRestarting: transportDisconnected,
      }, getBot(larkAppId).config.openApiBaseUrl);
    }
    unregisterLarkDomainConnection = registerLarkDomainConnection(larkAppId, wsClient);
    if (runtimeOptions.enqueuePrimary) return wsClient;
    listenerPollTimer = setInterval(() => {
      if (listenerPollInFlight) return;
      listenerPollInFlight = true;
      void runMessageListenerPoll(larkAppId, handlers, 'scheduled')
        .catch(err => logger.error(`[message-listener:${larkAppId}] poll failed: ${err instanceof Error ? err.message : String(err)}`))
        .finally(() => { listenerPollInFlight = false; });
    }, MESSAGE_LISTENER_POLL_INTERVAL_MS);
    listenerPollTimer.unref();
    const listenerBot = getBot(larkAppId) as BotState | undefined;
    const hasListenerBackfill = listenerBot?.config.globalMessageListener?.enabled === true
      || (!!listenerBot && enabledMessageListenerChatIds(listenerBot).length > 0);
    if (hasListenerBackfill) {
      initialListenerPollTimer = setTimeout(() => {
        if (listenerPollInFlight) return;
        listenerPollInFlight = true;
        void runMessageListenerPoll(larkAppId, handlers, 'initial')
          .catch(err => logger.error(`[message-listener:${larkAppId}] initial poll failed: ${err instanceof Error ? err.message : String(err)}`))
          .finally(() => { listenerPollInFlight = false; });
      }, 2_000);
      initialListenerPollTimer.unref();
      logger.info(
        `[message-listener:${larkAppId}] polling backfill enabled interval=${MESSAGE_LISTENER_POLL_INTERVAL_MS}ms ` +
        `window=${MESSAGE_LISTENER_BACKFILL_WINDOW_MS}ms mode=${listenerBot?.config.globalMessageListener?.enabled === true ? 'global' : 'overrides'}`,
      );
    }
    return wsClient;
  };

  const connectPrimary = (input: { signal: AbortSignal }): {
    client: LarkConnection;
    ready: Promise<void>;
  } => {
    primaryLeadershipSignal = input.signal;
    const ready = primaryTransportReady
      ? beginPrimaryRecovery(input.signal, Promise.resolve(), true)
      : armPrimaryTransportRecovery(input.signal);
    const client = connect();
    return { client, ready };
  };

  return {
    connect,
    connectPrimary,
    // Test seam (#6123): assert failed/settled seed births release their marker.
    __testOnlySeedBirthSize: () => seedBirthTails.size,
    // Test seam (#6154): assert deferred enqueue reservations release their tail.
    __testOnlySeedEnqueueSize: () => seedEnqueueTails.size,
    close: () => {
      botRoundRuntimeClosed = true;
      mentionReverifyClosed = true;
      for (const [key, timer] of mentionReverifyTimers) {
        clearTimeout(timer);
        releaseReverifySlot(key);
      }
      mentionReverifyTimers.clear();
      unregisterBotRoundOnlineRecoveryTarget(larkAppId, config.session.dataDir);
      stopBotRoundOnlineRecovery(larkAppId, config.session.dataDir);
      primaryRecovery?.controller.abort(new Error('Lark event dispatcher closed'));
      primaryRecovery = undefined;
      primaryLeadershipSignal = undefined;
      pendingTransportReady = undefined;
      primaryTransportReady = false;
      if (listenerPollTimer) clearInterval(listenerPollTimer);
      if (initialListenerPollTimer) clearTimeout(initialListenerPollTimer);
      listenerPollTimer = undefined;
      initialListenerPollTimer = undefined;
      ingressGap?.close();
      ingressGap = undefined;
      forwardFollowups.clear();
      if (typeof wsClient?.close === 'function') wsClient.close({ force: true });
      unregisterLarkDomainConnection?.();
      unregisterLarkDomainConnection = undefined;
      wsClient = undefined;
    },
    processDurableMessage: async (message, context) => {
      if (message.larkAppId !== larkAppId) {
        throw new Error('durable primary message belongs to another Lark application');
      }
      // Inbox rows written before this guard may still be raw. Sanitize again
      // at claim time because capture runs before the canonical routing step.
      if (message.eventType === 'lark.im.message.receive_v1') {
        message = { ...message, data: normalizeInboundTextEvent(redactProtectedLarkEvent(message.data as any, config.session.dataDir)) };
      }
      const primary: PrimaryProcessContext = { message, context };
      const result = await serializeByAnchor(
        message.partitionKey,
        async () => {
          if (message.eventType === 'lark.im.message.recalled_v1') {
            const ev = (message.data as any)?.event ?? message.data as any;
            const chatId = ev?.chat_id ?? ev?.message?.chat_id;
            const messageId = ev?.message_id ?? ev?.message?.message_id;
            const deletedAt = Math.trunc(Number(ev?.recall_time)) || Date.now();
            if (typeof chatId !== 'string' || !chatId
                || typeof messageId !== 'string' || !messageId) {
              throw new Error('durable primary recall is missing chat/message identity');
            }
            threadPositionCache.markMessageRecalled(larkAppId, messageId);
            rememberLocallyRecalledMessage(larkAppId, messageId, chatId, extractEventTenantKey(message.data));
            if (isGroupContextEnabled(larkAppId, chatId)) {
              if (!runtimeOptions.persistPrimaryGroupContextRecall) {
                throw new Error('durable primary recall persistence is not configured');
              }
              await runtimeOptions.persistPrimaryGroupContextRecall({
                larkAppId,
                chatId,
                messageId,
                deletedAt,
              });
              ingestGroupContextRecall(larkAppId, { chatId, messageId, recallTime: deletedAt });
            }
            if (runtimeOptions.onMessageRecalled) {
              const recallType = typeof ev?.recall_type === 'string' ? ev.recall_type : undefined;
              try {
                await runtimeOptions.onMessageRecalled({
                  larkAppId,
                  chatId,
                  messageId,
                  ...(recallType ? { recallType } : {}),
                  recallTime: deletedAt,
                });
              } catch (err) {
                logger.warn(
                  `[message-recalled:${larkAppId}] session recall hook failed for msg=${messageId.substring(0, 12)}: `
                  + `${err instanceof Error ? err.message : String(err)}`,
                );
              }
            }
            return {
              kind: 'ignored' as const,
              reason: 'durable primary group-context recall committed',
            };
          }
          // The legacy path captures synchronously before SDK ACK. Primary has
          // already persisted this exact event before ACK, so capture belongs
          // inside the claimed partition lane. InputCaptureRuntime is
          // message-id idempotent; a claim retry after an uncertain process
          // outcome therefore cannot duplicate the accepted answer.
          const rawMessage = (message.data as any)?.message ?? (message.data as any)?.event?.message;
          if (message.eventType === 'lark.im.message.receive_v1') {
            if (threadPositionCache.observeMessage(larkAppId, rawMessage?.thread_id, rawMessage?.message_id ?? message.messageId)) {
              threadPositionCache.markDirty(larkAppId, rawMessage?.thread_id);
            }
          }
          if (message.eventType === 'lark.im.message.receive_v1') {
            if (isCardEnvelope(rawMessage) && await personalCardEcho(larkAppId, message.data)) {
              return { kind: 'ignored' as const, reason: 'personal owner card echo' };
            }
            const pending = internalTaskIngress(message.data);
            const internal = pending && await pending;
            if (internal) return internal.kind === 'retry' ? internal
              : { kind: 'ignored' as const, reason: 'internal task protocol persisted' };
          }
          const chatId = rawMessage?.chat_id;
          const primaryDomainScope = recallDomainScope(larkAppId);
          if (rawMessage?.chat_type !== 'p2p'
              && typeof chatId === 'string'
              && chatId
              && !hasPrivateOncallIngress(larkAppId, message.data)
              && isGroupContextEnabled(larkAppId, chatId)
              && runtimeOptions.readPrimaryGroupContextRecalls) {
            const recalls = await runtimeOptions.readPrimaryGroupContextRecalls({ larkAppId, chatId });
            primary.context.signal.throwIfAborted();
            const hydrateNow = Date.now();
            for (const recall of recalls) {
              if (typeof recall.messageId === 'string' && recall.messageId) {
                const rawDeletedAt = (recall as { deletedAt?: unknown }).deletedAt;
                const deletedAt = typeof rawDeletedAt === 'number' && Number.isFinite(rawDeletedAt) && rawDeletedAt > 0
                  ? Math.trunc(rawDeletedAt)
                  : undefined;
                const boundedDeletedAt = deletedAt !== undefined && deletedAt <= hydrateNow ? deletedAt : undefined;
                if (boundedDeletedAt !== undefined
                    || !isRecentlyRecalledLocally(larkAppId, recall.messageId, chatId, undefined, primaryDomainScope, { unscopedOnly: true })) {
                  rememberLocallyRecalledMessage(
                    larkAppId,
                    recall.messageId,
                    chatId,
                    undefined,
                    primaryDomainScope,
                    boundedDeletedAt,
                  );
                }
              }
              ingestGroupContextRecall(larkAppId, { chatId, ...recall });
            }
          }
          let precheckedPrimaryLateRecall: LateInboundRecallCheckResult | undefined;
          if (message.eventType === 'lark.im.message.receive_v1' && !hasPrivateOncallIngress(larkAppId, message.data)) {
            const captureMsg = rawMessage;
            const captureMsgId = typeof captureMsg?.message_id === 'string' ? captureMsg.message_id : message.messageId;
            const captureChatId = typeof captureMsg?.chat_id === 'string' ? captureMsg.chat_id : '';
            const captureTenantKey = extractEventTenantKey(message.data);
            const captureDomainScope = primaryDomainScope;
            const mayHitCapture = Boolean(
              handlers.captureHumanInput
              && (message.data as any)?.sender?.sender_type === 'user'
              && (!handlers.hasPendingHumanInputCapture || handlers.hasPendingHumanInputCapture(message.data)),
            );
            if (mayHitCapture && (
              isMessagePayloadMarkedDeleted(captureMsg)
              || isRecentlyRecalledLocally(larkAppId, captureMsgId, captureChatId, captureTenantKey, captureDomainScope)
            )) {
              if (captureMsgId) {
                if (isMessagePayloadMarkedDeleted(captureMsg)) {
                  rememberLocallyRecalledMessage(larkAppId, captureMsgId, captureChatId, captureTenantKey, captureDomainScope);
                }
                threadPositionCache.markMessageRecalled(larkAppId, captureMsgId);
                observeSessionHistoryLive({ kind: 'recall', larkAppId, messageId: captureMsgId, ...(captureChatId ? { chatId: captureChatId } : {}) });
              }
              if (captureMsg?.chat_type !== 'p2p' && captureChatId && captureMsgId
                  && isGroupContextEnabled(larkAppId, captureChatId)) {
                const cachedInGroupContext = hasCachedGroupContextMessage(larkAppId, captureChatId, captureMsgId);
                if (cachedInGroupContext
                    || !(assistantMultiUserGroupsOff(larkAppId) && await assistantGroupIsMultiUser(larkAppId, captureChatId))) {
                  primary.context.signal.throwIfAborted();
                  if (runtimeOptions.persistPrimaryGroupContextRecall) {
                    await runtimeOptions.persistPrimaryGroupContextRecall({
                      larkAppId,
                      chatId: captureChatId,
                      messageId: captureMsgId,
                      deletedAt: Date.now(),
                    });
                    primary.context.signal.throwIfAborted();
                  }
                  ingestGroupContextRecall(larkAppId, { chatId: captureChatId, messageId: captureMsgId });
                }
              }
              return { kind: 'ignored' as const, reason: 'late_message_recalled' };
            }
            if (mayHitCapture
                && (message.data as any)?.__durableRecovery?.source !== 'lark-history'
                && isLateInboundMessageAge(captureMsg?.create_time ?? captureMsg?.createTime)) {
              const verdict = await checkLateInboundMessageRecalled({
                larkAppId,
                messageId: captureMsgId,
                chatId: captureChatId,
                createTime: captureMsg?.create_time ?? captureMsg?.createTime,
                signal: primary.context.signal,
                getMessageDetail,
              });
              primary.context.signal.throwIfAborted();
              if (verdict.gone || isRecentlyRecalledLocally(larkAppId, captureMsgId, captureChatId, captureTenantKey, captureDomainScope)) {
                logger.info(
                  `[late-recall:${larkAppId}] skipping late ${verdict.gone ? verdict.reason : 'readback_deleted'} `
                  + `msg=${captureMsgId.substring(0, 12)} chat=${captureChatId.substring(0, 12)} stage=primary-capture`,
                );
                if (captureMsgId) {
                  if (verdict.gone) {
                    rememberLocallyRecalledMessage(larkAppId, captureMsgId, captureChatId, captureTenantKey, captureDomainScope);
                  }
                  threadPositionCache.markMessageRecalled(larkAppId, captureMsgId);
                  observeSessionHistoryLive({ kind: 'recall', larkAppId, messageId: captureMsgId, ...(captureChatId ? { chatId: captureChatId } : {}) });
                }
                if (captureMsg?.chat_type !== 'p2p' && captureChatId && captureMsgId
                    && isGroupContextEnabled(larkAppId, captureChatId)) {
                  const cachedInGroupContext = hasCachedGroupContextMessage(larkAppId, captureChatId, captureMsgId);
                  if (cachedInGroupContext
                      || !(assistantMultiUserGroupsOff(larkAppId) && await assistantGroupIsMultiUser(larkAppId, captureChatId))) {
                    primary.context.signal.throwIfAborted();
                    if (runtimeOptions.persistPrimaryGroupContextRecall) {
                      await runtimeOptions.persistPrimaryGroupContextRecall({
                        larkAppId,
                        chatId: captureChatId,
                        messageId: captureMsgId,
                        deletedAt: Date.now(),
                      });
                      primary.context.signal.throwIfAborted();
                    }
                    ingestGroupContextRecall(larkAppId, { chatId: captureChatId, messageId: captureMsgId });
                  }
                }
                return { kind: 'ignored' as const, reason: 'late_message_recalled' };
              }
              precheckedPrimaryLateRecall = verdict;
            }
            try {
              if (handlers.captureHumanInput?.(message.data)) {
                markMessageTriggered(larkAppId, message.messageId);
                return Promise.resolve({
                  kind: 'ignored' as const,
                  reason: 'durable primary captured human input',
                });
              }
            } catch (error) {
              if (!isInputCaptureTerminalRejection(error)) throw error;
              markMessageTriggered(larkAppId, message.messageId);
              return Promise.resolve({
                kind: 'ignored' as const,
                reason: `durable primary input capture rejected: ${error.code}`,
              });
            }
            // Capture declined: do not reuse a verdict that may have aged in the
            // durable Inbox lane; the normal admission path performs its own check.
            precheckedPrimaryLateRecall = undefined;
          }
          return message.eventType === 'lark.im.message.updated_v1'
            ? processMessageUpdatedEvent(message.data, primary)
            : processMessageEvent(message.data, undefined, primary, undefined, true, false, undefined, precheckedPrimaryLateRecall);
        },
        0,
      );
      // The durable claim stays live until the screened dispatch settles.
      // A keyless row is still a durable whole-chat ordering barrier.
      if (primary.dispatchScreenedListener) return await primary.dispatchScreenedListener();
      return result ?? { kind: 'ignored', reason: 'message was filtered before canonical admission' };
    },
  };
}

/** Backward-compatible eager WS startup used by disabled/shadow mode. */
export function startLarkEventDispatcher(
  larkAppId: string,
  larkAppSecret: string,
  handlers: EventHandlers,
  brand: Brand = 'feishu',
  durableInboxShadow?: DurableInboxStore,
  clientAssertion?: LarkClientAssertionConfig,
  runtimeOptions?: LarkEventDispatcherRuntimeOptions,
): LarkConnection {
  return createLarkEventDispatcherRuntime(
    larkAppId,
    larkAppSecret,
    handlers,
    brand,
    durableInboxShadow,
    { ...runtimeOptions, clientAssertion },
  ).connect();
}
