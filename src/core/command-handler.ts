import { stopWaitsForStart } from './starting-worker-controls.js';
import { bindSessionWorkingDir } from './session-working-dir.js';
import { codexAppExecutionLine } from './stream-card-activity.js';
import { recentRepoChoices } from './recent-repo-choices.js';
import { sessionDelegatedSlashCommands } from './remote-runner-slash.js';
import { advancePendingStreamingCardTurn } from './streaming-card-post-slot.js';
import { isSilentMessageListenerSession } from './message-listener-silence.js';
import { validCodexAppSideQuestion } from '../services/codex-app-side-question.js';
import { markCodexAppBtwQuotaDispatched, settleCodexAppBtwQuota } from '../services/codex-app-btw-quota.js';
import { privateReplyEnabled } from './private-reply.js';
import { replyTargetKey } from './reply-target.js';
import { applySharedTopicTitle, resolveSharedTopicRootId } from './cli-auto-title.js';
import { noteReplyCardTurnStarted } from './reply-card-turn-start.js';
import { resolveSessionLaunchEffort, resolveSessionLaunchModel, resolveSessionModelPinView } from './session-model.js';
import { resolveQoderModelId } from '../services/qoder-models.js';
import { sessionContractPrimary } from './session-contract-primary.js';
import { forkManualTurn } from './manual-turn-dispatch.js';
import { showDefaultModelPicker, showSessionModelPicker, authorizeSessionPinModel } from '../im/lark/session-model-picker.js';
import { supportsCodexModelSelection } from '../services/codex-model-selection.js';
import { inspectAntigravityAccounts } from '../services/antigravity-accounts.js';
import { cancelAntigravityRotationReplay, formatAntigravityStatusLine } from './antigravity-rotation.js';
import {
  cancelQuotaFallbackChainSwitch,
  consumeCancelledQuotaFallbackSwitchMessageId,
} from './quota-fallback-switch-cancel.js';
import {
  commitPendingOpeningCancellation,
  consumePreAdmissionMessageStop,
  hasBufferedPendingOpening,
  hasPendingQueuedActivationTail,
  isPendingOpeningCancelled,
  isPendingOpeningStopEligible,
  pendingOpeningTurnId,
  settleCancelledPendingOpeningInCommit,
  shouldSettleCancelledOpeningInCommit,
} from './pending-opening-stop.js';
import { resetSessionCodexModelSelection, dshRuntimeForSession } from './worker-pool.js';
import { formatSlashGroupName, parseGroupCreationArgs, resolveGroupCreationAgents, resolveGroupDecorations, knownGroupBotMentions, knownGroupBotNames, shouldOpenGroupCreateCard, type GroupCreationArgs } from '../services/group-creation-options.js';
import { recordCreatedGroup } from '../services/created-groups-store.js';
import {
  buildGroupCreateCard,
  buildGroupCreatedCard,
  renderGroupReceiptHints,
  type GroupReceiptHint,
  type GroupReceiptScrubber,
  buildGroupErrorCard,
  groupCreateDirOptions,
  openGroupCreateForm,
  type GroupCreateCardResult,
} from './group-create-card.js';
import { groupTaskForwardIds, groupTaskPlaceholder, groupTaskPrompt, groupTaskPromptAttachments, groupTaskQuoteId, groupTaskSenderIsBot, startGroupTask, type GroupTaskPromptAttachment, type GroupTaskStartResult } from './group-task-start.js';
/**
 * Command handler — processes /slash commands from users.
 * Extracted from daemon.ts for modularity.
 */
import { sessionPromptInjection, supportsZeroPromptInjectionForBot, assertCodexAppAdoptPromptInjection, CodexAppAdoptZeroInjectionError, type PromptInjection } from './prompt-injection.js';
import { plannedOpeningBackendType } from './opening-backend.js';
import { prepareHookEnvelopeForReplay } from './prompt-hook-replay.js';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { join, resolve, basename } from 'node:path';
import { config } from '../config.js';
import { buildTerminalUrl } from './terminal-url.js';
import { getBot, getAllBots, getBotOpenId, getOwnerOpenId, getStrictOwnerOpenId, getConfiguredOwnerOpenId, findOncallChat, effectiveDefaultWorkingDir, effectiveBotDisplayName, loadBotConfigs, type BotConfig } from '../bot-registry.js';
import { resolveAdoptDiscoveryEnv } from './session-env-resolve.js';
import { triggerUserAuthApplies, credentialSourceOf, capabilityOn, type TriggerUserAuthCredentialSourceCapability, type TriggerUserAuthCredentialSource } from '../services/trigger-user-auth.js';
import { platformCredentialsUrl } from '../platform/credential-grant-client.js';
import { startBytedcliLogin, completeBytedcliLogin, describeBytedcliAuth, pendingBytedcliChallenge, hasBytedcliHome } from '../services/bytedcli-auth.js';
import { requestMeegoLogin } from '../services/meego-auth.js';
import { grantSharedLoginConsent } from '../services/shared-login-consent.js';
import { MEEGO_TENANTS, type MeegoTenant } from '../services/bytedcli-home.js';
import { meegoLoginCommand } from './provider-auth-request.js';
import { beginLarkCliLogin, completeLarkCliLogin, pendingLarkCliChallenge, hasLarkCliHome } from '../services/lark-cli-auth.js';
import { sessionLarkToolBound } from './lark-tool-binding.js';
import { authLinkButtonCard, deliverAuthLink } from './auth-link-delivery.js';
import { outOfRangeEscalation, type OutOfRangeContext } from './auth-link-escalation.js';
import { askPlatformToAuthorize, platformAuthorizationReplyAnchorFor } from './platform-authorization-request.js';
import { unknownLarkUserScopes } from './lark-user-scope-validation.js';
import { readGlobalConfig, repoPickerScanOptions, isWorkflowFeatureEnabled } from '../global-config.js';
import { pluginCommandGateway, renderPluginCommandHelp } from './plugins/commands/runtime.js';
import { closeResidualClause, closeResidualIsLocal, describeCloseResidual, parseCloseResidual } from './close-residual.js';
import { LEGACY_TMATES_RESIDUAL_REASON, legacyTMatesResidualClause, legacyTMatesResidualTaskIds } from './legacy-tmates.js';
import { deliverLegacyTMatesNoticeWithFallback, scheduleLegacyTMatesRetirementRetry } from './legacy-tmates-delivery.js';
import * as sessionStore from '../services/session-store.js';
import { markReportReplyInput } from './report-source-reply.js';
import { findEffortTaskConfirmation, recordEffortTaskConfirmation, effortTaskSenderFingerprint, recordEffortTaskSenderFlip, parseEffortTaskCommand } from '../services/codex-effort-task-state.js';
import * as scheduleStore from '../services/schedule-store.js';
import * as scheduler from './scheduler.js';
import { schedulePromptName } from './schedule-prompt.js';
import { scheduledTaskRunAs } from './schedule-run-as.js';
import { scanMultipleProjects } from '../services/project-scanner.js';
import { createRepoWorktree, isValidBranchName, pushWorktreeBranch, isLinkedWorktree, mainWorktreeFor, removeRepoWorktree, withWorktreeTargetLock, worktreeRootFor, worktreeSafetyStatus } from '../services/git-worktree.js';
import { worktreeSlugFromContextAI } from '../services/worktree-slug-ai.js';
import { attachedHostDiagnosticPaths, attachedWorktreePaths, scrubWorktreeCardForAudience, scrubWorktreeNoticeText, worktreeNoticeRedacted } from '../services/worktree-notice-privacy.js';
import { getSessionPersistentBackendType, isRemoteBackendSession, killOwnedPersistentBackendTarget, killPersistentBackendTarget, persistentBackendTargetForSession, probePersistentBackendTargetAfterKill, resolvePairedSpawnBackendType } from './persistent-backend.js';
import { isRemoteCliId } from './remote-cli-ids.js';
import { buildRepoSelectCard, buildAdoptSelectCard, buildCodexAppThreadSelectCard, buildAntigravitySharedConvSelectCard, buildSlashListCard, getCliDisplayName, buildConfigCard, buildForkPanelCard, buildAdoptBlockedCard } from '../im/lark/card-builder.js';
import { TABLE_AUTO_ROW_STYLE } from '../im/lark/table-style.js';
import { buildDismissConfirmCard, buildDismissReceiptCard } from '../im/lark/dismiss-card.js';
import { handleDashboardCommand } from './dashboard-command/index.js';
import { handleProjectGroupRoles } from './dashboard-command/groups.js';
import { handleGroupSessionsCommand } from './group-sessions-command.js';
import { ALL_CLI_IDS, cliAliasesSelecting, createCliAdapterSync, resolveCliName } from '../adapters/cli/registry.js';
import type { CliId, ResumableSession } from '../adapters/cli/types.js';
import { resolveCliRuntime, runtimeInstallationKey } from '../adapters/cli/runtime.js';
import { cliSelectionSnapshot, sessionCliPathOverride } from './cli-selection-snapshot.js';
import { resolveSessionCliConfigDir } from './cli-config-dir.js';
import { canImportCodexAdoptHistory, codexAdoptHistorySource } from '../services/codex-adopt-history.js';
import { RPC_CAPABLE_CLIS } from '../codex-rpc-lifecycle.js';
import { addReaction, deleteMessage, sendMessage, sendUserMessage, sendEphemeralCard, replyMessage, listChatBotMembers, listChatMemberOpenIds, resolveUserUnionId, getChatModeStrict, getMessageThreadId, getMessageDetail, uploadImage, UserTokenMissingError, forwardMessage, getChatName } from '../im/lark/client.js';
import type { OutboundMessageOptions } from '../im/lark/client.js';
import { RECEIVED_REACTION_EMOJI_TYPE } from './pending-response.js';
import { logTurnReactionAddFailure } from './turn-reaction-receipt.js';
import { assertSendTopicsAvailable, TopicSendError } from '../cli/topic-send-guard.js';
import { prepareForkTopic } from '../im/lark/fork-topic.js';
import { createReplyCard } from '../im/lark/md-card.js';
import { chatAppLink, threadAppLink, normalizeBrand } from '../im/lark/lark-hosts.js';
import { claimPairing } from '../services/pairing-store.js';
import { logger } from '../utils/logger.js';
import { isNonHumanResourceSender } from '../utils/lark-sender.js';
import { isStoreFileUnavailableError } from '../utils/json-file.js';
import { buildRestartStatusCard, restartStatusCardNotifier } from './restart-status-card.js';
import { normalizeBotsInfoRouteEntries } from '../services/bots-info-shape.js';
import { updateReplyCardNativeThinking, replyCardModeFor, updateTurnReplyCard } from './turn-reply-card.js';
import { supportsUnifiedReplyCardCli } from '../services/turn-reply-card.js';
import { publicReplyCardActivity, publicReplyCardTools } from '../im/lark/turn-reply-card.js';
import { scheduleTimeZone } from '../utils/timezone.js';
import { authorizeScheduleTaskManagement } from './schedule-management-authority.js';
import type { ScheduleOperateContext } from './schedule-management-authority.js';
import {
  ScheduleTaskGenerationConflictError,
  scheduleTaskAuthorizationFingerprint,
} from './schedule-task-generation.js';
import { effectiveTalkerSchedulePolicy, talkerSchedulePolicy } from './schedule-talker.js';
import { isAssistantOwnerOfChat } from './assistant-spawn.js';
import { scheduleActiveRuntimePatch, scheduleStreamingCardTitlePatch, sessionSupportsIdleAutoCompact, killWorker, teardownAuthoritativePersistentBackingBeforeClose, suspendWorker, forkWorker, forkAdoptWorker, adoptSandboxBlocked, getCurrentCliVersion, postFreshStreamingCard, postPrivateSnapshotCard, resolvePrivateCardAudience, deliverEphemeralOrReply, deliverWritableTerminalCardTo, closeSession as closeWorkerPoolSession, withActiveSessionKeyLock, isResumeRecoveryPlaceholder, forkClosedSession, requestSessionRestart, isSessionTransferring, updateCodexAppEffort, updateCodexCliEffort, updateQoderConfig, updateQoderEffort, updateQoderMode, updateOnlyLoopsEffort, updateOnlyLoopsRuntimeConfig, rollbackSessionModelPin, interruptCodexAppTurn, getCodexAppBtwWorker, sendCodexAppBtw, sendWorkerInput, sendWorkerSessionInput, type WorkerSessionReplyOptions, resumeProbeEnvForSession, sessionEffectiveEnvForSession, updateAtomcodeEffort, updateAtomcodeRuntimeConfig } from './worker-pool.js';
import {
  expandHome,
  getSessionWorkingDir,
  getProjectScanDirs,
  rememberLastCliInput,
  buildNewTopicCliInput,
  downloadResources,
  getAvailableBots,
  resumeSession,
} from './session-manager.js';
import { buildPendingRawFollowUp, claimInitialUserTurn, markInitialUserTurnPending, releaseInitialUserTurn } from './initial-user-turn.js';
import { clearSessionTagViaSubmit, resendSessionTagCard, sessionTagSnapshot } from '../services/session-tag.js';
import { discoverSlashCommandsForAdapter, listMcpServerNames, supportsFilesystemCommandDiscovery } from './command-discovery.js';
import { validateWorkingDir } from './working-dir.js';
import { resolveRepoSelection } from './repo-selection.js';
import { repinSessionWorkingDir } from './session-cwd.js';
import { answerRestartWithoutWorkingDir, onlyUnstartedOpeningHolds, publishWorkingDirRecovery, reclaimUnstartedOpening } from './working-dir-recovery.js';
import { validateAdoptTarget, adoptTargetKey, adoptTargetLabel, type AdoptableSession } from './session-discovery.js';
import { validateZellijAdoptTarget } from './zellij-adopt-discovery.js';
import { validateOrcaAdoptTarget } from './orca-adopt-discovery.js';
import { adoptedFromForTarget, isOrcaAdoptTarget, isZellijAdoptTarget, supportsExactAdoptId, type LiveAdoptTarget } from './adopt-target.js';
import { parseNamedAdopt, matchNamedThreads, rememberNamedPicker } from '../services/codex-named-adopt.js';
import { listCodexAppThreads, type CodexAppThreadSummary } from '../services/codex-app-threads.js';
import {
  AgyCliServerClient,
  antigravityConversationTitle,
  createAntigravitySharedServerBinding,
  type AntigravitySharedConversationSummary,
} from '../services/antigravity-shared-server.js';
import {
  antigravitySharedOpeningTakeoverWriteOptions,
  captureAntigravitySharedOpeningTakeoverSnapshot,
  consumeAntigravitySharedOpeningForTakeover,
} from './shared-antigravity-opening.js';
import {
  isAntigravityExistingAppServerConfig,
  isCodexExistingAppServerConfig,
  type SharedServerBinding,
} from './existing-app-server.js';
import { generateAuthUrl, trackAuthorizationCodeRequest, getTokenStatus, resolveUserToken, listAuthorizedUsers, resolveOAuthRedirectUri, DOC_COMMENT_OAUTH_SCOPES, FEED_GROUP_OAUTH_SCOPES, isUsableOpenId } from '../utils/user-token.js';
import { deliverUserAuthorizationCard, registerUserAuthorizationCardRecoveryHandler, type UserAuthorizationCardRecoveryBinding } from './user-authorization-card.js';
import { syncHostedOAuthTransport } from '../im/lark/hosted/hosted-oauth-client.js';
import { revokeAllTriggerUserAuth, revokeTriggerUserAuth } from '../services/revoke-trigger-user-auth.js';
import { platformUnionIdFor } from './platform-credential-source.js';
import { bytecloudBrokerEnabled } from './identity-policy.js';
import { DocSubscriptionPermissionError, fetchDocTitle, listDocComments, resolveDocFile, subscribeDocFile, unsubscribeDocFile } from '../im/lark/doc-comment.js';
import { parseDocWatchCommand } from './doc-watch-command.js';
import { parseVcMeetingPrepareCommand } from './vc-meeting-prepare-command.js';
import { latestDocCommentPollCursor } from './doc-comment-poller.js';
import {
  docWatchRoute, isDocNativeWatchSubscription, putDocSubscription, removeDocSubscription, listDocSubscriptionsForSession, listAllDocSubscriptions, getDocSubscription, isPollingDocTriggerMode,
  type CommentTriggerMode, type DocSubscription,
} from '../services/doc-subs-store.js';
import { isDefaultChatWatch } from './doc-comment-routing.js';
import {
  findVcMeetingPreparationByChat,
  getVcMeetingPreparation,
  listVcMeetingPreparations,
  putVcMeetingPreparation,
  removeVcMeetingPreparation,
  removeVcMeetingPreparationsByChat,
  removeVcMeetingPreparationsForApp,
} from '../services/vc-meeting-preparations-store.js';
import { bindOncall, unbindOncall, getOncallStatus } from '../services/oncall-store.js';
import { oncallChatFailureReceipt, isBotMemoryError } from './oncall-command-receipt.js';
import {
  CONFIG_FIELDS, findConfigField, settableFieldKeys, parseBooleanValue,
  applyConfigField, setBotAllowedUsers, getConfigSnapshot, getConfigCardData, coerceConfigValue, type ConfigEffect,
} from '../services/bot-config-store.js';
import { formatClearedRemoteRunnerOptions, type RemoteRunnerModelOptions } from '../services/remote-runner-model-options.js';
import { resolveCliId, findInvalidAllowedUserEntries } from '../setup/bot-config-editor.js';
import { deriveSessionPhase } from './session-phase.js';
import { buildClosedSessionCardAsync } from './closed-session-card.js';
import { ttadkConfigModelChoices } from '../setup/cli-selection.js';
import { publishAttentionPatch, announcePendingRepoSession } from './session-activity.js';
import { setCardMode } from '../services/card-mode-store.js';
import { clearChatReplyMode, pinCreatedRelayChatMode, resolveRegularGroupMode, setChatReplyMode } from '../services/chat-reply-mode-store.js';
import { setChatStreamingCardPin } from '../services/pin-streaming-card-mode-store.js';
import { setCotMode } from '../services/cot-mode-store.js';
import { updateBotCardPrefs } from '../services/card-prefs-store.js';
import { handleCotThinkingUpdate } from '../im/lark/cot-message.js';
import { canOperate, canOperateBotSender, botCanRunDaemonCommand, canRunDaemonCommand, canTalk, humanCanRunDaemonCommand, isKnownPeerBot, isPlatformTeamBotTrustedForReceiver, loginRecoveryStillAllowed } from '../im/lark/event-dispatcher.js';
import { IDLE_AUTO_COMPACT_MIN_CONTEXT_TOKENS, applyIdleAutoCompactSetting, idleAutoCompactMinutes, isIdleAutoCompactEnabled, parseIdleAutoCompactCommand } from './idle-auto-compact.js';
import { buildSafeInsightReport } from '../services/insight/report.js';
import { liveTraexHomeForDaemonSession } from './dashboard-rows.js';
import type { SafeInsightReport } from '../services/insight/types.js';
import { invalidWorkingDirs } from '../utils/working-dir.js';
import {
  writeRoleFile, deleteRoleFile, resolveRole, resolveRoleFile, resolveTeamRoleFile, writeTeamRoleFile,
  deleteTeamRoleFile, readRoleFileStrict, writeRoleComposition, isRoleCompositionMode, RoleContentRequiredError,
  MAX_ROLE_BYTES,
} from './role-resolver.js';
import { getBotCapability, setBotCapability, clearBotCapability } from '../services/bot-profile-store.js';
import {
  deleteRoleProfileEntry,
  deleteRoleProfileIfEmpty,
  isValidRoleProfileId,
  listRoleProfileEntries,
  listRoleProfiles,
  MAX_ROLE_PROFILE_ENTRY_BYTES,
  readRoleProfileEntry,
  writeRoleProfileEntry,
} from '../services/role-profile-store.js';
import type { LarkMessage, FrozenSessionReplyTarget, ScheduleExecutionPosition, CliTurnPayload } from '../types.js';
import type { ResolvedSender } from '../im/lark/identity-cache.js';
import { activeSessionKey, sessionKey, sessionAnchorId, storedSessionAnchorId, storedRuntimeSessionAnchorId, principalLaneRoutingAnchorId, markRepoCardConsumed } from './types.js';
import type { DaemonSession } from './types.js';
import { t, localeForBot, promptOverride, type Locale } from '../i18n/index.js';
import { agentManagedNoteSuffix } from '../services/agent-managed-config-note.js';
import { runSkillsImCommand } from './skills/im-command.js';
import { fetchDaemonIpc } from './daemon-ipc-auth.js';
import { findOnlineDaemon } from '../utils/daemon-discovery.js';
import { modelPinText } from './model-pin.js';
import { isSessionRestartInFlight, isSessionEffortChangeInFlight, writeSessionModelPin, sessionAcceptsDirectCommand, recordTurnExplicitMention, stopActiveWorkerTurn } from './worker-pool.js';
import type { WorkerForkAdmission } from './worker-pool.js';
import { isP2pForceTopicRoot } from '../services/p2p-force-topic-store.js';
import { loadSessionCodexReasoningCatalog } from '../services/codex-bot-reasoning-catalog.js';
import { failedTurnRewindInFlight } from './failed-turn-rewind.js';
import { messageMentionsBot, parseApiMessage, extractResources } from '../im/lark/message-parser.js';
import { updateSessionTitle } from './session-title.js';
import { markProjectImportPending, noteProjectAssociationChanged } from './project-session-association-events.js';
import { requestAgentSessionRename, resolveAgentSessionAutoRename } from './session-rename.js';
import { hasNonActivationSessionMutationOwnership, hasProtectedSessionMutationOwnership, restartBlockedMessage, sessionMutationBlockedMessage } from './session-mutation-guard.js';
import { SESSION_CLOSE_ADMISSION_TIMEOUT_MS, withBotTurnMutation, tryWithBotTurnMutation, runDetachedBotTurnAdmission, withBotTurnAdmission } from './bot-turn-mutation-gate.js';
import { REWIND_CHECKPOINT_LIMIT, findCheckpoint, scanClaudeTranscriptCheckpoints, waitForTranscriptQuiet, withOpenTranscript, type RewindCheckpoint, type RewindResult } from './context-rewind.js';
import { REWIND_BACKUP_RETENTION, pruneRewindBackupsBeside, registerRewindBackup, rewindBackupDirForSession } from './rewind-backup-retention.js';
import { trackProcessExited, waitAllWithin } from './producer-quiescence.js';
import { clearBridgeTurnJournal } from '../services/bridge-turn-journal.js';
import { resolveSessionTranscriptPath } from '../services/transcript-resolver.js';
import { coordinationModeIsPrimary } from '../services/durable-coordination-runtime.js';
import { isIsolatedResumeImportTargetUnavailable } from './resume-import-preflight.js';
export { isIsolatedResumeImportTargetUnavailable } from './resume-import-preflight.js';
import { acquireChatDeletionGuardSync } from '../services/chat-deletion-guard.js';
import { rehomeReplyTargetState, inheritTurnReplyRouting } from './reply-target.js';
import { buildConnectionCards } from './connections-command.js';
import { blocksAdoptRestart, isSharedAdoptSession } from './shared-adopt.js';
import {
  configuredRuntimeDisplayName,
  sessionConfiguredRuntimeDisplayName,
} from './cli-runtime-display.js';
import { isSessionGroup } from '../services/session-groups-store.js';
import { tagClosedSessionGroup } from '../services/feed-group-tagger.js';
import { dismissSessionGroup, proveChatRetention } from './dismiss-command.js';
import { resumeSuccessMessage } from './resume-result-message.js';
import { retryCooldownRemaining, markRetryAttempt } from '../services/failed-turn-retry.js';
import { readGroupCollaborationMode, writeGroupCollaborationMode } from '../services/group-collaboration-mode-store.js';
import { projectTitleWithoutTaskMarker, readProjectGroup } from '../services/project-group-store.js';
import { getBotUnionId } from '../services/bot-union-ids-store.js';
import { isTeamBot } from '../services/team-bots-store.js';
import { projectCoordinator } from '../services/project-coordinator-runtime.js';
import { putWorktreeCleanupJob } from '../services/worktree-cleanup-store.js';
import { recordCreatedWorktree } from '../services/botmux-worktree-store.js';
import { offerWorktreeCleanup, runWorktreeCleanupJob, scrubWorktreeCleanupError } from './worktree-cleanup-run.js';
import { runProjectGroupSlashCommand } from './project-group-command.js';
import { runGroupContextSlashCommand } from './group-context-command.js';

// ─── Exported constants ──────────────────────────────────────────────────────

// DAEMON_COMMANDS / PASSTHROUGH_COMMANDS / normalizePassthroughCommand now live
// in the leaf ./passthrough-commands.js so the config store can share the
// normalization without a circular import; imported for internal use and
// re-exported to keep callers (daemon.ts, tests) importing from command-handler
// unchanged.
import { DAEMON_COMMANDS, PASSTHROUGH_COMMANDS, normalizePassthroughCommand, parseCustomPassthroughInput, cliHasNoRawPassthroughSurface, narrowFramedPassthroughCommands, slashInvocationHasArgs } from './passthrough-commands.js';
export { DAEMON_COMMANDS, PASSTHROUGH_COMMANDS };
import { antigravityTransport } from '../services/antigravity-transport.js';
import { doubaoTransport } from '../services/doubao-transport.js';

const LOCAL_LOGIN_CARD_RECOVERY_KIND = 'local-login-v1';

interface LocalLoginRecoveryPayload {
  requested: string[];
  governed: boolean;
  source: TriggerUserAuthCredentialSource;
  /** Required for context-sensitive talk legs such as p2pOpen; old bindings stay fail-closed there. */
  chatType?: 'p2p' | 'group';
}

function localLoginRecoveryPayload(value: unknown): LocalLoginRecoveryPayload | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (!Object.keys(candidate).every(key => ['requested', 'governed', 'source', 'chatType'].includes(key))) return null;
  if (!Array.isArray(candidate.requested) || candidate.requested.length > 64
    || candidate.requested.some(scope => typeof scope !== 'string' || !/^[a-z0-9_.:-]{1,256}$/i.test(scope))) return null;
  if (typeof candidate.governed !== 'boolean' || !['auto', 'platform', 'local'].includes(String(candidate.source))) return null;
  if (candidate.chatType !== undefined && candidate.chatType !== 'p2p' && candidate.chatType !== 'group') return null;
  return {
    requested: [...candidate.requested], governed: candidate.governed, source: candidate.source as TriggerUserAuthCredentialSource,
    ...(candidate.chatType ? { chatType: candidate.chatType } : {}),
  };
}

function localLoginRecoveryCurrent(binding: UserAuthorizationCardRecoveryBinding): boolean {
  const payload = localLoginRecoveryPayload(binding.recovery.payload);
  if (!payload) return false;
  try {
    const bot = getBot(binding.appId);
    // Recovery uses the same admission tier as /login itself: operators, open
    // bots and current talk-only grants are valid; p2pOpen requires the chatType
    // captured at issuance, so old context-free bindings remain fail-closed.
    return capabilityOn(bot.config.triggerUserAuth, 'lark-user') === payload.governed
      && credentialSourceOf(bot.config.triggerUserAuth, 'lark-user') === payload.source
      && loginRecoveryStillAllowed(binding.appId, binding.chatId, binding.openId, payload.chatType);
  } catch { return false; }
}

function generateLocalAuthorization(cfg: BotConfig, requested: string[], openId?: string) {
  syncHostedOAuthTransport(cfg);
  const base = [
    cfg.larkAppId, cfg.larkAppSecret, normalizeBrand(cfg.brand), requested, openId, cfg.openApiBaseUrl,
  ] as const;
  return cfg.clientAssertion
    ? generateAuthUrl(...base, cfg.clientAssertion)
    : generateAuthUrl(...base);
}

function credentialRouteStillCurrent(
  appId: string,
  capability: TriggerUserAuthCredentialSourceCapability,
  governed: boolean,
  source: TriggerUserAuthCredentialSource,
): boolean {
  try {
    const live = getBot(appId).config.triggerUserAuth;
    return capabilityOn(live, capability) === governed && credentialSourceOf(live, capability) === source;
  } catch { return false; }
}

function trackLocalLoginCard(
  binding: UserAuthorizationCardRecoveryBinding,
  authUrl: string,
  state: string,
  persisted?: { scopes: string[]; expiresAt: number },
) {
  const cfg = getBot(binding.appId).config;
  return trackAuthorizationCodeRequest({
    appId: cfg.larkAppId, appSecret: cfg.larkAppSecret, brand: normalizeBrand(cfg.brand),
    openId: binding.openId, state, authUrl,
    ...(persisted ? { scopes: persisted.scopes, expiresAt: persisted.expiresAt } : {}),
    isCurrent: () => localLoginRecoveryCurrent(binding),
    ...(cfg.openApiBaseUrl ? { openApiBaseUrl: cfg.openApiBaseUrl } : {}),
    ...(cfg.clientAssertion ? { clientAssertion: cfg.clientAssertion } : {}),
  });
}

function restartLocalLoginCard(binding: UserAuthorizationCardRecoveryBinding) {
  const payload = localLoginRecoveryPayload(binding.recovery.payload);
  if (!payload || !localLoginRecoveryCurrent(binding)) throw new Error('authorization policy changed');
  const cfg = getBot(binding.appId).config;
  const { authUrl, state } = generateLocalAuthorization(cfg, payload.requested, binding.openId);
  return trackLocalLoginCard(binding, authUrl, state);
}

registerUserAuthorizationCardRecoveryHandler(LOCAL_LOGIN_CARD_RECOVERY_KIND, {
  isCurrent: localLoginRecoveryCurrent,
  resume: binding => {
    if (!localLoginRecoveryCurrent(binding)) throw new Error('authorization policy changed');
    const cfg = getBot(binding.appId).config;
    syncHostedOAuthTransport(cfg);
    return trackLocalLoginCard(binding, binding.authUrl, binding.state, binding);
  },
  restart: async binding => restartLocalLoginCard(binding),
});

/** Resolve the Antigravity transport for adapter-capability display/routing;
 *  an invalid env value fails safe to the terminal TUI rules (the wedge
 *  protection stays on). Non-Antigravity CLIs never pass the result through. */
function guardTransportFromEnv(env?: Readonly<Record<string, string>>): 'terminal' | 'acp' {
  try {
    return antigravityTransport(env);
  } catch {
    return 'terminal';
  }
}

function guardDoubaoTransportFromEnv(env?: Readonly<Record<string, string>>): 'terminal' | 'acp' {
  try {
    return doubaoTransport(env);
  } catch {
    return 'terminal';
  }
}

/**
 * Daemon commands that act on the chat itself rather than opening a
 * conversation. `/group` (`/g`) just creates a Lark group and replies once —
 * no follow-up turns, no CLI worker. The new-topic spawn path normally
 * pre-creates a sessionStore record so a command can attach state and keep
 * card buttons routable, but for these that record is a phantom conversation
 * that pollutes the dashboard's session list. Handle them without a session.
 */
export { SESSIONLESS_DAEMON_COMMANDS } from './command-schema.js';

/**
 * Daemon commands that operate on an ALREADY-EXISTING session and must never
 * pre-create one. With no real session to operate on, the daemon routes must skip their generic
 * "createSession + activeSessions.set(worker:null)" pre-create block and let
 * handleCommand's `!ds` branch reply no_active_session. Without this, one of these commands
 * in a brand-new topic (or a thread with no session) would spawn a phantom
 * worker:null session just to handle it, polluting the dashboard. (Same class
 * of fix as the `/card` / `/term` special cases in daemon.ts.)
 */
export { EXISTING_SESSION_ONLY_DAEMON_COMMANDS } from './command-schema.js';

function cliSelectionSecurityError(botCfg: { env?: Record<string, string>; backendType?: string; riff?: unknown; codexRpcInput?: boolean; sandbox?: boolean | 'off' | 'readonly' | 'oncall' | 'scratch' }, cliId: string, promptInjection: PromptInjection): string | undefined {
  if (promptInjection === 'none' && !supportsZeroPromptInjectionForBot(cliId, botCfg)) return 'zero prompt injection requires a CLI with automatic final reply capture';
  if (cliId === 'riff') return 'Riff requires bot-level backend configuration and cannot be selected per session';
  if (botCfg.env && Object.keys(botCfg.env).length > 0) return 'CLI-selected sessions cannot use bot env';
  if (botCfg.backendType === 'riff' || botCfg.riff !== undefined) return 'CLI-selected sessions cannot use Riff';
  if (botCfg.codexRpcInput === true && !RPC_CAPABLE_CLIS.has(cliId)) return 'selected CLI cannot use codexRpcInput';
  return undefined;
}

function cliSelectionUsage(loc: Locale): string {
  // An unrestricted bot: drops only the CLIs `/cli` refuses everywhere (riff).
  const ids = ALL_CLI_IDS.filter(id => !cliSelectionSecurityError({}, id, 'default'));
  const aliases = ids.flatMap(id => {
    const names = cliAliasesSelecting(id);
    return names.length ? [`${names.join(' / ')} → ${id}`] : [];
  });
  return t('cmd.cli.usage', { aliases: aliases.join('\n'), ids: ids.join(', ') }, loc);
}

/**
 * Adapter-scoped default passthrough commands (e.g. Codex's `/goal`).
 *
 * `cliIdOverride` lets a caller resolve against a session's FROZEN CLI instead
 * of the bot's current config — an existing session keeps the runtime it was
 * created with, so changing `/botconfig cli` must not silently strip an old
 * interactive Codex session's adapter-scoped `/goal` (nor grant one to a Codex
 * App session). `defaultPassthroughCommands` is a static per-adapter list and
 * does not depend on the resolved binary, so when the override diverges from
 * the bot's current CLI we intentionally drop `cliPathOverride` (it belongs to
 * the other CLI) and let the adapter resolve with no path hint.
 */
type PassthroughCapabilityField = 'defaultPassthroughCommands' | 'excludedPassthroughCommands' | 'passthroughCommandsRequiringArgs';

interface AdapterPassthroughCapabilities {
  defaults: string[];
  excluded: string[];
  requiresArgs: string[];
}

/**
 * The passthrough capability declarations are compile-time static arrays on
 * each adapter and do not depend on binary resolution. Adapter construction
 * for Pi / oh-my-pi runs synchronous `resolveCommand` shell probes (several
 * login/interactive shells via spawnSync with per-probe timeouts), and the
 * routing + classification path reads these lists multiple times per inbound
 * message. Memoize the resolved capabilities per cliId + transport so the hot
 * path never reconstructs a probing adapter. The key intentionally omits
 * cliPathOverride: the three lists are path-independent.
 */
const passthroughCapabilityCache = new Map<string, AdapterPassthroughCapabilities>();

/** Test-only: clear the capability memo (used by the probe-count regression). */
export function __testOnly_resetPassthroughCapabilityCache(): void {
  passthroughCapabilityCache.clear();
}

function normalizeCapabilityList(list: readonly string[] | undefined): string[] {
  return [...new Set((list ?? []).map(normalizePassthroughCommand).filter((c): c is string => !!c))];
}

function getAdapterPassthroughCapabilities(cliId: CliId, transport?: 'terminal' | 'acp'): AdapterPassthroughCapabilities {
  const key = `${cliId}:${transport ?? 'terminal'}`;
  const cached = passthroughCapabilityCache.get(key);
  if (cached) return cached;
  const adapter = createCliAdapterSync(
    cliId,
    undefined,
    // Antigravity's ACP adapter is runner-framed and declares no TUI modal
    // lists; the transport selects the terminal vs ACP capability set.
    cliId === 'antigravity' && transport ? { antigravityTransport: transport }
      : cliId === 'doubao' && transport ? { doubaoTransport: transport } : undefined,
  );
  const caps: AdapterPassthroughCapabilities = {
    defaults: normalizeCapabilityList(adapter.defaultPassthroughCommands),
    excluded: normalizeCapabilityList(adapter.excludedPassthroughCommands),
    requiresArgs: normalizeCapabilityList(adapter.passthroughCommandsRequiringArgs),
  };
  passthroughCapabilityCache.set(key, caps);
  return caps;
}

function resolveAdapterPassthroughList(
  field: PassthroughCapabilityField,
  larkAppId?: string,
  cliIdOverride?: string,
  transport?: 'terminal' | 'acp',
): string[] {
  if (!larkAppId && !cliIdOverride) return [];
  try {
    const bot = larkAppId ? getBot(larkAppId) : undefined;
    const cliId = (cliIdOverride ?? bot?.config.cliId) as CliId | undefined;
    if (!cliId) return [];
    const caps = getAdapterPassthroughCapabilities(cliId, transport);
    if (field === 'defaultPassthroughCommands') return [...caps.defaults];
    if (field === 'excludedPassthroughCommands') return [...caps.excluded];
    return [...caps.requiresArgs];
  } catch {
    return [];
  }
}

export function resolveAdapterDefaultPassthroughCommands(larkAppId?: string, cliIdOverride?: string, transport?: 'terminal' | 'acp'): string[] {
  return resolveAdapterPassthroughList('defaultPassthroughCommands', larkAppId, cliIdOverride, transport);
}

export function resolveAdapterExcludedPassthroughCommands(larkAppId?: string, cliIdOverride?: string, transport?: 'terminal' | 'acp'): string[] {
  return resolveAdapterPassthroughList('excludedPassthroughCommands', larkAppId, cliIdOverride, transport);
}

export function resolveAdapterArgRequiredPassthroughCommands(larkAppId?: string, cliIdOverride?: string, transport?: 'terminal' | 'acp'): string[] {
  return resolveAdapterPassthroughList('passthroughCommandsRequiringArgs', larkAppId, cliIdOverride, transport);
}

export function resolveBotDisabledPassthroughCommands(larkAppId?: string): Set<string> {
  const disabled = new Set<string>();
  if (!larkAppId) return disabled;
  try {
    for (const c of getBot(larkAppId).config.disabledPassthroughCommands ?? []) {
      const normalized = normalizePassthroughCommand(c);
      if (normalized) disabled.add(normalized);
    }
  } catch {
    /* unknown bot — none disabled */
  }
  return disabled;
}

/**
 * Effective passthrough set for a bot: the fixed {@link PASSTHROUGH_COMMANDS}
 * plus adapter-scoped defaults minus adapter-scoped exclusions, then (when
 * `includeCustom` is true) plus the bot's `customPassthroughCommands` and minus
 * `disabledPassthroughCommands` (deny-wins over defaults AND custom).
 * Entries that would shadow a botmux daemon command are dropped —
 * daemon commands must keep their daemon semantics, and passthrough is checked
 * BEFORE DAEMON_COMMANDS in the router, so an un-filtered custom `/status`
 * would hijack the daemon's own.
 * Codex App deliberately resolves to an empty set because its runner speaks
 * App Server rather than an interactive TUI; slash-looking text must use the
 * structured turn lane. Unknown / no bot → falls back to the builtin set.
 */
/** Runner adapters speak a framed stdin protocol, not an interactive TUI; ebsd
 * requires every user message to pass through its service-user envelope and
 * structured turn ledger. Both the routing and /list-slash-command display must
 * agree on CLIs with no raw passthrough surface — and so must the Lark card's
 * `/compact` button, which is why the set + predicate live in the dependency-free
 * `passthrough-commands` leaf (card-builder cannot import this module: it would
 * cycle). Re-exported here so existing callers are unaffected. */
export { cliHasNoRawPassthroughSurface } from './passthrough-commands.js';

export function resolvePassthroughCommands(larkAppId?: string, cliIdOverride?: string, includeCustom = true, transport?: 'terminal' | 'acp'): Set<string> {
  const effective = new Set(PASSTHROUGH_COMMANDS);
  if (!larkAppId && !cliIdOverride) return effective;
  // Resolve the EFFECTIVE CLI once and thread it through every layer below
  // (early return, adapter defaults/exclusions). An existing session freezes its
  // CLI, so the override must reach the adapter layer too — otherwise a bot
  // switched to Codex App would still read the current config there and drop a
  // frozen interactive Codex session's `/goal` (or vice versa). undefined when
  // the bot is unknown → builtin set only.
  let effectiveCliId: string | undefined;
  try {
    effectiveCliId = cliIdOverride ?? (larkAppId ? getBot(larkAppId).config.cliId : undefined);
  } catch {
    /* unknown bot — builtin set only */
  }
  // Codex App speaks the structured app-server protocol: its PTY only hosts
  // botmux's runner/viewer and is not an interactive Codex TUI. Sending a
  // slash command through raw_input therefore bypasses the App Server turn
  // ledger; the model still completes the text as an ordinary turn, but the
  // worker has no pending dispatch to attribute that final to and the session
  // remains stuck. Keep these messages on the normal structured turn path.
  // Runner adapters (codex-app/dsh) speak a framed stdin protocol,
  // not an interactive TUI: a slash command through raw_input bypasses the
  // turn ledger and the runner rejects non-frame input, wedging the session.
  // ebsd is interactive but still has no raw surface: service mode requires the
  // service-user envelope and its own writer/terminal-marker ledger for every
  // external message. Riff turns every write into its own remote task, so a
  // typed command never reaches a slash parser. Keep all of these on the
  // normal structured turn path.
  if (cliHasNoRawPassthroughSurface(effectiveCliId)) {
    const narrow = narrowFramedPassthroughCommands(effectiveCliId);
    if (narrow.length === 0) return new Set();
    const narrowed = new Set(narrow);
    if (includeCustom && larkAppId) {
      for (const c of resolveBotDisabledPassthroughCommands(larkAppId)) {
        narrowed.delete(c);
      }
    }
    return narrowed;
  }
  for (const c of resolveAdapterDefaultPassthroughCommands(larkAppId, effectiveCliId, transport)) {
    effective.add(c);
  }
  for (const c of resolveAdapterExcludedPassthroughCommands(larkAppId, effectiveCliId, transport)) {
    effective.delete(c);
  }
  if (includeCustom && larkAppId) {
    try {
      const botCfg = getBot(larkAppId).config;
      for (const c of botCfg.customPassthroughCommands ?? []) {
        const normalized = normalizePassthroughCommand(c);
        if (normalized) effective.add(normalized);
      }
      // Deny-wins: disabledPassthroughCommands overrides builtin, adapter
      // defaults, and customPassthroughCommands deterministically.
      for (const c of botCfg.disabledPassthroughCommands ?? []) {
        const normalized = normalizePassthroughCommand(c);
        if (normalized) effective.delete(normalized);
      }
    } catch {
      /* unknown bot — builtin + adapter layer only */
    }
  }
  return effective;
}

export type PassthroughBlockDecision =
  | { kind: 'disabled_by_bot'; cmd: string; cliId?: string }
  | { kind: 'excluded_by_adapter'; cmd: string; cliId: string }
  | { kind: 'requires_args'; cmd: string; cliId: string };

function resolveEffectiveCliId(larkAppId?: string, cliIdOverride?: string): string | undefined {
  if (cliIdOverride) return cliIdOverride;
  if (!larkAppId) return undefined;
  try {
    return getBot(larkAppId).config.cliId;
  } catch {
    return undefined;
  }
}

/**
 * Command-family identity for guard matching. Callers pass either the bare
 * token the router extracted (`/model`) or a FULL invocation — the reply-card
 * model picker calls the delivery seam with `/model <slug>` as `cmd`.
 * Classification must match the command family: take the first whitespace
 * token and normalize that, so arguments are never folded into the name
 * (`/model gpt-test` must stay `/model`, not become `/model-gpt-test` and slip
 * past a `disabledPassthroughCommands: ['/model']` entry).
 */
function normalizeCommandToken(cmd: string): string | null {
  const token = cmd.trim().split(/\s+/)[0] ?? '';
  return normalizePassthroughCommand(token);
}

/**
 * Determine why a slash command not in the effective passthrough set should be
 * intercepted with a friendly notice instead of forwarded to the CLI as plain
 * conversation text:
 *  - explicitly disabled by the bot (`disabledPassthroughCommands`); or
 *  - excluded by the CLI adapter (`excludedPassthroughCommands`, e.g.
 *    Antigravity's blocking interactive TUI modals `/usage`, `/context`,
 *    `/mcp`, `/diff`) and not re-enabled via `customPassthroughCommands`.
 *
 * `transport` selects the adapter capability set for the session's actual
 * transport (Antigravity ACP is runner-framed and declares no TUI lists).
 *
 * CLIs with no raw passthrough surface (`codex-app`, `riff`, …) always return
 * undefined so their structured-turn forwarding semantics stay untouched.
 */
export function classifyBlockedPassthroughCommand(
  cmd: string,
  larkAppId?: string,
  cliIdOverride?: string,
  transport?: 'terminal' | 'acp',
): Extract<PassthroughBlockDecision, { kind: 'disabled_by_bot' | 'excluded_by_adapter' }> | undefined {
  const effectiveCliId = resolveEffectiveCliId(larkAppId, cliIdOverride);
  const normalized = normalizeCommandToken(cmd);
  if (!normalized) return undefined;
  // Explicit bot blacklist is deny-wins on EVERY CLI that can reach the
  // delivery seam — including MiniMax/AtomCode, which are in the no-raw set
  // but support the narrow /compact card action through this seam
  // (cliSupportsCompactAction). The no-raw early return below only suppresses
  // the adapter-specific modal exclusions / bare-args rules, which are
  // meaningless for framed/structured runners; it must not exempt an explicit
  // bot disable.
  if (resolveBotDisabledPassthroughCommands(larkAppId).has(normalized)) {
    return { kind: 'disabled_by_bot', cmd: normalized, cliId: effectiveCliId };
  }
  if (cliHasNoRawPassthroughSurface(effectiveCliId)) return undefined;
  if (
    effectiveCliId
    && resolveAdapterExcludedPassthroughCommands(larkAppId, effectiveCliId, transport).includes(normalized)
    && !resolvePassthroughCommands(larkAppId, effectiveCliId, true, transport).has(normalized)
  ) {
    return { kind: 'excluded_by_adapter', cmd: normalized, cliId: effectiveCliId };
  }
  return undefined;
}

/**
 * Determine whether a passthrough command must be blocked because it was sent
 * without arguments on an adapter where the bare form opens a blocking TUI
 * modal (Antigravity's bare `/model`, `/effort`, `/plugin` on agy 1.5.22 in
 * the authenticated fleet state — see the adapter declaration for the PTY
 * evidence and the degraded-probe caveat).
 */
export function classifyPassthroughRequiresArgs(
  cmd: string,
  content: string,
  larkAppId?: string,
  cliIdOverride?: string,
  transport?: 'terminal' | 'acp',
): Extract<PassthroughBlockDecision, { kind: 'requires_args' }> | undefined {
  const effectiveCliId = resolveEffectiveCliId(larkAppId, cliIdOverride);
  if (!effectiveCliId || cliHasNoRawPassthroughSurface(effectiveCliId)) return undefined;
  const normalized = normalizeCommandToken(cmd);
  if (!normalized) return undefined;
  if (slashInvocationHasArgs(content)) return undefined;
  if (resolveAdapterArgRequiredPassthroughCommands(larkAppId, effectiveCliId, transport).includes(normalized)) {
    return { kind: 'requires_args', cmd: normalized, cliId: effectiveCliId };
  }
  return undefined;
}

function passthroughArgExample(cmd: string, loc: Locale): string {
  switch (cmd) {
    case '/model': return loc === 'en' ? '/model <model-name>' : '/model <模型名>';
    case '/effort': return '/effort high';
    case '/plugin': return '/plugin list';
    default: return loc === 'en' ? `${cmd} <args>` : `${cmd} <参数>`;
  }
}

/**
 * Guard for multi-line / discussion-shaped input that the router does not
 * classify as a command decision (`forward/discussion` — e.g. a blocked
 * command on the first line followed by body text or another command line).
 * Such a message still reaches the CLI as an ordinary turn otherwise, and for
 * the Antigravity modal commands the FIRST line alone opens the blocking
 * modal: verified in a real PTY through the production adapter writer with
 * `/usage\nplease explain my quota` and `/usage\n/compact` (both open
 * `Models & Quota` with `esc Close`, reproducing #4416).
 *
 * Only the first line is classified, with the same command-family/token and
 * transport rules as single-line invocations; arguments present on the first
 * line keep parameterized forms allowed (the bare-selector guard only fires
 * when the first line carries no arguments).
 */
export function classifyBlockedLeadingInvocation(
  text: string,
  larkAppId?: string,
  cliIdOverride?: string,
  transport?: 'terminal' | 'acp',
): PassthroughBlockDecision | undefined {
  const firstLine = (text.trim().split(/\r?\n/, 1)[0] ?? '').trim();
  if (!firstLine.startsWith('/')) return undefined;
  return classifyBlockedPassthroughCommand(firstLine, larkAppId, cliIdOverride, transport)
    ?? classifyPassthroughRequiresArgs(firstLine, firstLine, larkAppId, cliIdOverride, transport);
}

/** Format a user-facing IM notice for a blocked/excluded/bare-modal passthrough command. */
export function formatBlockedPassthroughReply(
  decision: PassthroughBlockDecision,
  loc: Locale,
): string {
  if (decision.kind === 'disabled_by_bot') {
    return t('daemon.passthrough_disabled_by_bot', { cmd: decision.cmd }, loc);
  }
  const cliName = getCliDisplayName(decision.cliId as CliId);
  if (decision.kind === 'excluded_by_adapter') {
    return t('daemon.passthrough_excluded_interactive', { cmd: decision.cmd, cliName }, loc);
  }
  return t('daemon.passthrough_requires_args', {
    cmd: decision.cmd,
    cliName,
    example: passthroughArgExample(decision.cmd, loc),
  }, loc);
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

// 斜杠命令的解析与分类住在 ./command-router.js（leaf，纯函数，schema 驱动）；这里重新导出，
// 让既有调用方（daemon.ts、cli、event-dispatcher、tests）在同一个模块面上拿到它。
export { parseSlashCommandInvocation } from './command-router.js';

// `validateWorkingDir` now lives in ./working-dir.js (leaf module the CLI can
// import without the daemon graph); re-exported here for existing callers.
export { validateWorkingDir };

function resolveCurrentChatWorkingDirForRepo(ds: DaemonSession | undefined, loc: ReturnType<typeof localeForBot>): string | undefined {
  const current = ds?.workingDir ? validateWorkingDir(ds.workingDir, loc) : undefined;
  if (current?.ok) return current.resolvedPath;
  const oncall = ds ? findOncallChat(ds.larkAppId, ds.chatId)?.workingDir : undefined;
  const resolvedOncall = oncall ? validateWorkingDir(oncall, loc) : undefined;
  if (resolvedOncall?.ok) return resolvedOncall.resolvedPath;
  if (!ds) return undefined;
  const peers = sessionStore.findActiveChatScopeSessionsByChat(ds.chatId);
  for (const peer of peers) {
    if (!peer.workingDir) continue;
    const resolved = validateWorkingDir(peer.workingDir, loc);
    if (resolved.ok) return resolved.resolvedPath;
  }
  return undefined;
}


/** One row per session for the confirm-card table. Reuses botDisplayName so the
 *  peer-name fallback (own config → bots-info.json → appId) still applies; the
 *  current session is tagged so the user can tell it apart. */
function closeWorktreeSessionRow(
  s: import('../types.js').Session,
  isCurrent: boolean,
  loc: Locale,
): { bot: string; task: string } {
  const botName = s.larkAppId ? botDisplayName(s.larkAppId) : t('cmd.close.worktree_bot_unknown', undefined, loc);
  const preview = (s.currentTurnTitle || s.lastUserPrompt || s.title || s.sessionId || '—')
    .replace(/\s*\n+\s*/g, ' ')
    .slice(0, 60) || '—';
  return {
    bot: isCurrent ? `${botName} ${t('cmd.close.worktree_current_tag', undefined, loc)}` : botName,
    task: preview,
  };
}

/** Compact inline detail cell for dirty files / unpushed commits (backticked,
 *  space-separated, clipped). Only rendered when the list is non-empty. */
function closeWorktreeInlineDetail(items: string[], limit = 6): string {
  const visible = items.slice(0, limit).map(item => `\`${item}\``);
  if (items.length > limit) visible.push(`… +${items.length - limit}`);
  return `　${visible.join('　')}`;
}

/** 同 worktree 的另一个 Bot（`larkAppId`）是否是本 bot（`receiverAppId`）可信的团队 Bot。
 *  平台 roster 腿与授权闸同口径（同队或同机），见 isPlatformTeamBotTrustedForReceiver。 */
function trustedTeamBotApp(receiverAppId: string, larkAppId: string): boolean {
  const unionId = getBotUnionId(config.session.dataDir, larkAppId);
  return !!unionId && (
    isTeamBot(config.session.dataDir, unionId)
    || isPlatformTeamBotTrustedForReceiver(config.session.dataDir, receiverAppId, unionId)
  );
}

function closeWorktreeConfirmationState(args: {
  sessionId: string;
  worktreeDir: string;
  siblingSessionIds: string[];
  safetyFingerprint: string;
  invokerOpenId: string;
}): string {
  return createHash('sha256')
    .update(JSON.stringify({
      sessionId: args.sessionId,
      worktreeDir: resolve(args.worktreeDir),
      siblingSessionIds: [...args.siblingSessionIds].sort(),
      safetyFingerprint: args.safetyFingerprint,
      invokerOpenId: args.invokerOpenId,
    }))
    .digest('hex');
}

function buildCloseWorktreeConfirmCard(args: {
  rootId: string;
  sessionId: string;
  worktreeDir: string;
  sessions: import('../types.js').Session[];
  dirty: boolean;
  uncommittedCount: number;
  uncommittedFiles: string[];
  ignoredCount: number;
  ignoredFiles: string[];
  ahead: number;
  unpushedCommits: string[];
  invokerOpenId: string;
  confirmationState: string;
  loc: Locale;
}): string {
  const { loc } = args;
  const hasRisk = args.dirty || args.ahead > 0;

  const rows = args.sessions.map((s, i) => closeWorktreeSessionRow(s, i === 0, loc));

  // Safety checks: one compact line each; a detail line follows only when the
  // corresponding list is non-empty, so a clean worktree never prints "none\nnone".
  const checkLines: string[] = [
    args.uncommittedCount > 0
      ? t('cmd.close.worktree_check_uncommitted_warn', { n: String(args.uncommittedCount) }, loc)
      : t('cmd.close.worktree_check_uncommitted_ok', undefined, loc),
  ];
  if (args.uncommittedFiles.length) checkLines.push(closeWorktreeInlineDetail(args.uncommittedFiles));
  checkLines.push(
    args.ignoredCount > 0
      ? t('cmd.close.worktree_check_ignored_warn', { n: String(args.ignoredCount) }, loc)
      : t('cmd.close.worktree_check_ignored_ok', undefined, loc),
  );
  if (args.ignoredFiles.length) checkLines.push(closeWorktreeInlineDetail(args.ignoredFiles));
  checkLines.push(
    args.ahead > 0
      ? t('cmd.close.worktree_check_ahead_warn', { n: String(args.ahead) }, loc)
      : t('cmd.close.worktree_check_ahead_ok', undefined, loc),
  );
  if (args.ahead > 0 && args.unpushedCommits.length) checkLines.push(closeWorktreeInlineDetail(args.unpushedCommits));

  const elements = [
    {
      tag: 'markdown',
      content: `**🗂️ ${t('cmd.close.worktree_confirm_path_label', undefined, loc)}**\n\`${args.worktreeDir}\``,
    },
    {
      tag: 'markdown',
      content: `**💬 ${t('cmd.close.worktree_confirm_sessions', { count: String(args.sessions.length) }, loc)}**`,
    },
    {
      tag: 'table',
      page_size: 10,
      ...TABLE_AUTO_ROW_STYLE,
      columns: [
        { name: 'bot', display_name: t('cmd.close.worktree_col_bot', undefined, loc), data_type: 'text', width: '140px' },
        { name: 'task', display_name: t('cmd.close.worktree_col_task', undefined, loc), data_type: 'text', width: 'auto' },
      ],
      rows,
    },
    { tag: 'hr' },
    {
      tag: 'markdown',
      content: `**🔎 ${t('cmd.close.worktree_checks_label', undefined, loc)}**\n${checkLines.join('\n')}`,
    },
    {
      tag: 'markdown',
      content: `<font color='grey'>${t(hasRisk ? 'cmd.close.worktree_confirm_effect' : 'cmd.close.worktree_effect_safe', undefined, loc)}</font>`,
    },
    {
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: 'small',
      columns: [{
        tag: 'column',
        width: 'weighted',
        weight: 1,
        elements: [{
          tag: 'button',
          text: { tag: 'plain_text', content: t('cmd.close.worktree_confirm_button', undefined, loc) },
          type: 'danger',
          behaviors: [{
            type: 'callback',
            value: {
              action: 'close_worktree_confirm',
              root_id: args.rootId,
              session_id: args.sessionId,
              invoker_open_id: args.invokerOpenId,
              confirmation_state: args.confirmationState,
            },
          }],
        }],
      }],
    },
  ];

  return JSON.stringify({
    schema: '2.0',
    config: { update_multi: true, wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: `⚠️ ${t('cmd.close.worktree_confirm_title', undefined, loc)}` },
      template: hasRisk ? 'red' : 'orange',
    },
    body: { direction: 'vertical', elements },
  });
}

// `resolveRepoSelection` now lives in ./repo-selection.js (leaf module the topic
// header's spec resolver can import without the daemon graph); re-exported here
// for existing callers, same as `validateWorkingDir` above.
export { resolveRepoSelection } from './repo-selection.js';

// 话题指令头解析器住在 ./topic-header.js（leaf，纯函数）；这里重新导出，让命令面上的
// 调用方在同一个模块面上拿到它。`/th` `/tw` `/t here|worktree` 生命周期变体同样由它解析
//（`header.lifecycle`），不再有第二份正则。
export {
  parseTopicHeader,
  isTopicHeader,
  isTopicHeaderError,
  topicHeaderDeclaresSpec,
  TOPIC_HEADER_DIRECTIVES,
} from './topic-header.js';

function tag(ds: DaemonSession): string {
  return ds.session.sessionId.substring(0, 8);
}

/**
 * Lowercased display names of ALL bots known to the deployment, read from the
 * shared bots-info.json. This is the only globally-complete, process-stable
 * source of "is this @-mention a bot?": production runs one daemon per bot, so
 * getAllBots() only sees this process's own bot, and the live chat-member roster
 * (listChatBotMembers) can transiently miss a bot — either would let competing
 * bot processes disagree on who the first @-mentioned bot is and double-create.
 * bots-info.json is a local file merge-written by every daemon at startup.
 */
function globalKnownBotNames(): Set<string> {
  try {
    const p = join(config.session.dataDir, 'bots-info.json');
    if (!existsSync(p)) return new Set();
    return knownGroupBotNames(JSON.parse(readFileSync(p, 'utf-8')));
  } catch {
    return new Set();
  }
}

/** Read the quoted task only after the caller's talk check. The complete text
 * and attachment metadata are needed by prompt.submit; failure must abort
 * before group creation/quota rather than admitting an empty task. */
async function quotedMessageTask(larkAppId: string, messageId: string): Promise<{
  text: string;
  attachments: GroupTaskPromptAttachment[];
}> {
  const detail = await getMessageDetail(larkAppId, messageId, { userCardContent: false, timeoutMs: 10000 });
  const item = detail?.items?.[0];
  if (!item || item.deleted) throw new Error('quoted_message_unavailable');
  const rawContent = typeof item.body?.content === 'string' ? item.body.content : '';
  const attachments = rawContent && item.msg_type
    ? extractResources(item.msg_type, rawContent).map(({ type, name }) => ({ type, name }))
    : [];
  return { text: parseApiMessage(item).content.trim(), attachments };
}

/** Talk-only grants between the local bots that joined a `/g` task group,
 *  skipping pairs already trusted as same-owner siblings. */
async function ensureLocalGroupBotCollaboration(chatId: string, joinedBotAppIds: string[]): Promise<void> {
  if (joinedBotAppIds.length < 2) return;
  const dataDir = config.session.dataDir;
  const { ensureBotChatGrantMatrix } = await import('../cli/exact-chat-grant-client.js');
  const { loadDaemonIpcSecret } = await import('./daemon-ipc-auth.js');
  const { trustsSameOwnerSiblingApp } = await import('../im/lark/event-dispatcher.js');
  await ensureBotChatGrantMatrix(chatId, joinedBotAppIds, {
    findDaemon: appId => findOnlineDaemon(appId, dataDir),
    secret: () => loadDaemonIpcSecret(),
    needsGrant: (receiver, subject) => !trustsSameOwnerSiblingApp(dataDir, receiver, subject),
  });
}

/** Human-friendly name for a bot larkAppId — Lark app display name, else cliId, else the raw id. */
function botDisplayName(larkAppId: string): string {
  try {
    const bot = getBot(larkAppId);
    return bot.botName ?? getCliDisplayName(bot.config.cliId) ?? larkAppId;
  } catch {
    try {
      const p = join(config.session.dataDir, 'bots-info.json');
      if (existsSync(p)) {
        const entries = normalizeBotsInfoRouteEntries(JSON.parse(readFileSync(p, 'utf-8')));
        const found = entries.find(e => e.larkAppId === larkAppId);
        return found?.botName || found?.cliId || larkAppId;
      }
    } catch { /* fall through */ }
    return larkAppId;
  }
}

function sessionCliDisplayName(ds: DaemonSession): string {
  const botCfg = getBot(ds.larkAppId).config;
  const configured = sessionConfiguredRuntimeDisplayName(ds.session, botCfg.cliRuntime);
  if (configured) return configured;
  return getCliDisplayName(ds.session.cliId ?? botCfg.cliId);
}

function formatUptime(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h${m % 60}m`;
}

function codexAppThreadTitle(thread: CodexAppThreadSummary): string {
  const raw = (thread.name || thread.preview || thread.threadId).replace(/\s+/g, ' ').trim();
  return raw.length > 80 ? raw.slice(0, 79) + '…' : raw;
}

function invalidConfiguredWorkingDirs(ds: DaemonSession | undefined, larkAppId: string | undefined): string[] {
  if (ds?.workingDir) return invalidWorkingDirs({ workingDir: ds.workingDir });
  if (larkAppId) {
    const bot = getBot(larkAppId);
    return invalidWorkingDirs({
      workingDir: bot.config.workingDir ?? '~',
      workingDirs: bot.config.workingDirs,
    });
  }
  return invalidWorkingDirs({
    workingDir: config.daemon.workingDir ?? '~',
    workingDirs: config.daemon.workingDirs,
  });
}


// ─── Types ───────────────────────────────────────────────────────────────────

// Wait outside the turn mutation gate. A slow or unconfirmed PATCH must
// leave the latest message with a usable resume card.
async function closedCardConfirmed(receipt: Promise<boolean>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([receipt, new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 1_500); })]);
  } finally {
    clearTimeout(timer);
  }
}

export interface CommandHandlerDeps {
  /** Source entry, independent of a shared session or newly created topic. */
  invocationContext?: 'new-topic' | 'thread';
  /** Daemon-internal registry identity for this invocation. Replies and Lark
   * placement continue to use visibleAnchor; runtimeAnchor is lookup-only. */
  invocationSessionRouting?: {
    visibleAnchor: string;
    runtimeAnchor: string;
  };
  activeSessions: Map<string, DaemonSession>;
  /** Narrow test/embedding seam for the shared-adopt transition. Production
   *  callers omit this and use the authoritative worker-pool forkWorker. */
  forkWorkerForSharedAdopt?: typeof forkWorker;
  sessionReply: (rootId: string, content: string, msgType?: string, larkAppId?: string, turnId?: string, opts?: WorkerSessionReplyOptions) => Promise<string>;
  getActiveCount: () => number;
  lastRepoScan: Map<string, import('../services/project-scanner.js').ProjectInfo[]>;
  resumeQueuedForks?: (source: DaemonSession) => void;
  /** Re-run the daemon's CURRENT route authorization at queued execution time.
   * Missing policy wiring fails closed rather than reviving a revoked fork. */
  canRunQueuedFork?: (source: DaemonSession, message: LarkMessage) => boolean;
  /** Revalidate this invocation's readonly lane when a fork is about to commit. */
  revalidateReadOnly?: (source: DaemonSession) => string | undefined;
  prepareTurn?: (ds: DaemonSession, turnId: string) => Promise<void> | undefined;
  submitQueuedMessage?: (ds: DaemonSession, message: LarkMessage, text: string, replyTarget?: FrozenSessionReplyTarget) => Promise<boolean>;
  /** Task text attached to a successful native effort change uses normal input delivery. */
  submitEffortTask?: (ds: DaemonSession, message: LarkMessage, text: string, replyTarget?: FrozenSessionReplyTarget) => Promise<boolean>;
  effortTaskReplay?: { inputHash: string; checkpoint(session: import('../types.js').Session, isCurrent: () => boolean): Promise<void>;
    retry(reason: string): void; complete(): void };
  /** Immutable Lark placement captured by the daemon for this slash-command
   * invocation. Unlike session state, it remains valid after close/replace. */
  invocationReplyTarget?: FrozenSessionReplyTarget;
  /** Authorize a slash command's model input, resolve its prompt behind that
   *  authorization, then apply prompt.submit and message quota before delivery. */
  admitTaskPrompt?: (input: {
    larkAppId: string;
    message: LarkMessage;
    anchor: string;
    content: string;
    /** Reserve until /btw answers or /queue hands the prompt to the worker. */
    deferredQuota?: 'codex-app-btw' | 'codex-app-queue';
    resolvePrompt?: () => Promise<{
      promptContent: string;
      promptAttachments: GroupTaskPromptAttachment[];
    }>;
  }) => Promise<boolean>;
  /** 会前预热文档评论会话：立即启动 CLI、读取文档并进入待命。 */
  prewarmDocCommentSession?: (ds: DaemonSession, sub: DocSubscription) => Promise<void>;
  /** Type a literal CLI command into the session's live CLI as a passthrough
   *  turn on behalf of this invocation's message — the same delivery and the
   *  same queued-activation refusal a routed passthrough (`/clear`, `/model`)
   *  gets. `activation_pending`: an earlier message is still being submitted. */
  deliverCliCommand?: (ds: DaemonSession, command: string, message: LarkMessage) =>
    'delivered' | 'activation_pending' | 'rejected';
}

function commandSessionRuntimeAnchor(
  deps: CommandHandlerDeps,
  visibleRootId: string,
): string {
  const routing = deps.invocationSessionRouting;
  return routing?.visibleAnchor === visibleRootId ? routing.runtimeAnchor : visibleRootId;
}

function commandSessionKey(
  deps: CommandHandlerDeps,
  visibleRootId: string,
  larkAppId: string,
): string {
  return sessionKey(commandSessionRuntimeAnchor(deps, visibleRootId), larkAppId);
}

// ─── Schedule command ────────────────────────────────────────────────────────

async function handleRoleCommand(
  args: string,
  rootId: string,
  chatId: string,
  larkAppId: string,
  senderId: string | undefined,
  deps: CommandHandlerDeps,
): Promise<void> {
  const sessionReply = (rid: string, content: string, msgType?: string) =>
    deps.sessionReply(rid, content, msgType, larkAppId);
  const trimmed = args.trim();
  const loc = localeForBot(larkAppId);
  const dataDir = config.session.dataDir;

  function writeFailure(): string {
    const raw = readRoleFileStrict(larkAppId, chatId);
    const { compositionMode } = resolveRole(larkAppId, chatId, raw.kind === 'readable' ? raw.content : null);
    if (raw.kind === 'read-error' || compositionMode === null) return t('role.write_unconfirmed', undefined, loc);
    return t('role.write_failed_state', {
      mode: compositionMode,
      bytes: raw.kind === 'readable' ? Buffer.byteLength(raw.content, 'utf-8') : 0,
    }, loc);
  }

  function replyAfterWrite(reply: string): Promise<string> {
    const { effectiveTruncated } = resolveRole(larkAppId, chatId);
    const truncation = effectiveTruncated ? '\n' + t('role.effective_truncated', undefined, loc) : '';
    return sessionReply(rootId, reply + truncation);
  }

  // writeRoleFile/writeRoleComposition truncate the chat body to MAX_ROLE_BYTES
  // at write time; the post-write resolveRole only reports *combined* overflow,
  // so an oversized single body in replace mode (or append without team budget
  // pressure) would otherwise save silently. Detect the input size here.
  function bodyTruncationNotice(content: string | undefined): string {
    if (content === undefined) return '';
    const bytes = Buffer.byteLength(content.trim(), 'utf-8');
    return bytes > MAX_ROLE_BYTES ? '\n' + t('role.content_truncated', { max: MAX_ROLE_BYTES }, loc) : '';
  }

  // /role profile [...] — reusable suites of per-bot chat roles. Profiles are
  // not a runtime role layer; applying one materializes this bot's entry into
  // the current chat role.
  const profileMatch = trimmed.match(/^profile\b([\s\S]*)$/);
  if (profileMatch) {
    const profileArgs = profileMatch[1].trim();
    const subMatch = profileArgs.match(/^(\S+)(?:\s+([\s\S]*))?$/);
    const sub = (subMatch?.[1] ?? '').toLowerCase();
    const subBody = subMatch?.[2]?.trim() ?? '';

    if (!sub || sub === 'help') {
      await sessionReply(rootId, t('role.profile.help', undefined, loc));
      return;
    }

    if (sub === 'list' || sub === 'ls') {
      const profiles = listRoleProfiles(dataDir);
      if (profiles.length === 0) {
        await sessionReply(rootId, t('role.profile.list_empty', undefined, loc));
        return;
      }
      const lines = profiles.map(p => {
        const hasEntry = readRoleProfileEntry(dataDir, p.profileId, larkAppId) !== null;
        const status = hasEntry
          ? t('role.profile.current_configured', undefined, loc)
          : t('role.profile.current_missing', undefined, loc);
        return `• ${p.profileId} — ${p.entryCount} ${t('role.profile.entries', undefined, loc)}; ${status}`;
      });
      await sessionReply(rootId, `${t('role.profile.list_header', undefined, loc)}\n${lines.join('\n')}`);
      return;
    }

    const [profileId = '', ...afterProfile] = subBody.split(/\s+/);
    if (!profileId || !isValidRoleProfileId(profileId)) {
      await sessionReply(rootId, t('role.profile.invalid', undefined, loc));
      return;
    }

    if (sub === 'show') {
      const showAll = afterProfile.includes('--all');
      if (showAll) {
        const entries = listRoleProfileEntries(dataDir, profileId);
        if (entries.length === 0) {
          await sessionReply(rootId, t('role.profile.no_entries', { profile: profileId }, loc));
          return;
        }
        const body = entries.map(entry =>
          `### ${entry.larkAppId}\n${t('role.byte_count', { bytes: entry.byteLength, max: MAX_ROLE_PROFILE_ENTRY_BYTES }, loc)}\n\`\`\`markdown\n${entry.content}\n\`\`\``,
        ).join('\n\n');
        await sessionReply(rootId, `${t('role.profile.show_all_header', { profile: profileId }, loc)}\n${body}`);
        return;
      }
      const content = readRoleProfileEntry(dataDir, profileId, larkAppId);
      if (content === null) {
        await sessionReply(rootId, t('role.profile.entry_empty', { profile: profileId }, loc));
        return;
      }
      await sessionReply(rootId, `${t('role.profile.entry_current', { profile: profileId }, loc)}\n\`\`\`markdown\n${content}\n\`\`\`\n${t('role.byte_count', { bytes: Buffer.byteLength(content, 'utf-8'), max: MAX_ROLE_PROFILE_ENTRY_BYTES }, loc)}`);
      return;
    }

    if (sub === 'set') {
      const content = subBody.slice(profileId.length).trim();
      if (!content) {
        await sessionReply(rootId, t('role.profile.set_empty', undefined, loc));
        return;
      }
      writeRoleProfileEntry(dataDir, profileId, larkAppId, content);
      await sessionReply(rootId, t('role.profile.entry_saved', {
        profile: profileId,
        bytes: Math.min(Buffer.byteLength(content.trim(), 'utf-8'), MAX_ROLE_PROFILE_ENTRY_BYTES),
        max: MAX_ROLE_PROFILE_ENTRY_BYTES,
      }, loc));
      return;
    }

    if (sub === 'save') {
      const { content, source } = resolveRole(larkAppId, chatId);
      if (!content) {
        await sessionReply(rootId, t('role.profile.save_no_effective', { profile: profileId }, loc));
        return;
      }
      writeRoleProfileEntry(dataDir, profileId, larkAppId, content);
      await sessionReply(rootId, t('role.profile.saved_effective', {
        profile: profileId,
        source,
        bytes: Buffer.byteLength(content, 'utf-8'),
        max: MAX_ROLE_PROFILE_ENTRY_BYTES,
      }, loc));
      return;
    }

    if (sub === 'delete' || sub === 'del' || sub === 'rm' || sub === '删除') {
      const existed = deleteRoleProfileEntry(dataDir, profileId, larkAppId);
      deleteRoleProfileIfEmpty(dataDir, profileId);
      await sessionReply(rootId, existed
        ? t('role.profile.entry_deleted', { profile: profileId }, loc)
        : t('role.profile.entry_nothing', { profile: profileId }, loc));
      return;
    }

    if (sub === 'apply') {
      const flags = new Set(afterProfile);
      const preview = flags.has('--preview');
      const force = flags.has('--force');
      const quiet = flags.has('--quiet');
      const content = readRoleProfileEntry(dataDir, profileId, larkAppId);
      if (content === null) {
        await sessionReply(rootId, t('role.profile.apply_missing', { profile: profileId }, loc));
        return;
      }
      const target = content ? readRoleFileStrict(larkAppId, chatId) : null;
      if (target?.kind === 'read-error') {
        await sessionReply(rootId, t('role.read_failed', undefined, loc));
        return;
      }
      // 空条目沿用旧的清除行为，非空快照才需要解析当前正文。
      const existing = target ? target.kind === 'readable' : resolveRoleFile(larkAppId, chatId) !== null;
      const bytes = Buffer.byteLength(content, 'utf-8');
      if (preview) {
        const overwriteLine = existing && !force
          ? `\n${t('role.profile.apply_would_refuse', undefined, loc)}`
          : '';
        await sessionReply(rootId, `${t('role.profile.apply_preview', { profile: profileId, bytes, max: MAX_ROLE_PROFILE_ENTRY_BYTES }, loc)}${overwriteLine}\n\`\`\`markdown\n${content}\n\`\`\``);
        return;
      }
      if (existing && !force) {
        // An empty entry would *clear* the chat role, not overwrite it — phrase
        // the --force refusal accordingly so the intent is not misread.
        const refusedKey = content ? 'role.profile.apply_refused' : 'role.profile.apply_refused_clear';
        await sessionReply(rootId, t(refusedKey, { profile: profileId }, loc));
        return;
      }
      if (!content) {
        deleteRoleFile(larkAppId, chatId);
        if (!quiet) {
          await sessionReply(rootId, t('role.profile.applied', { profile: profileId, bytes, max: MAX_ROLE_PROFILE_ENTRY_BYTES }, loc));
        }
        return;
      }
      try {
        writeRoleComposition(larkAppId, chatId, 'replace', content);
      } catch {
        await sessionReply(rootId, writeFailure());
        return;
      }
      if (!quiet) {
        await sessionReply(rootId, t('role.profile.applied', { profile: profileId, bytes, max: MAX_ROLE_PROFILE_ENTRY_BYTES }, loc));
      }
      return;
    }

    await sessionReply(rootId, t('role.profile.help', undefined, loc));
    return;
  }

  // /role team [...] — manage the team-level (per-bot, cross-chat) role
  const teamMatch = trimmed.match(/^team\b([\s\S]*)$/);
  if (teamMatch) {
    const teamArgs = teamMatch[1].trim();
    const teamSet = teamArgs.match(/^set\s+([\s\S]+)/);
    if (teamSet) {
      const content = teamSet[1].trim();
      if (!content) { await sessionReply(rootId, t('role.set_empty', undefined, loc)); return; }
      writeTeamRoleFile(larkAppId, content);
      await sessionReply(rootId, t('role.team_saved', { bytes: Buffer.byteLength(content, 'utf-8'), max: MAX_ROLE_BYTES }, loc));
      return;
    }
    if (teamArgs === 'delete' || teamArgs === '删除') {
      await sessionReply(rootId, deleteTeamRoleFile(larkAppId) ? t('role.team_deleted', undefined, loc) : t('role.team_nothing', undefined, loc));
      return;
    }
    const content = resolveTeamRoleFile(larkAppId);
    if (content) {
      await sessionReply(rootId, `${t('role.team_current', undefined, loc)}\n\`\`\`markdown\n${content}\n\`\`\`\n${t('role.byte_count', { bytes: Buffer.byteLength(content, 'utf-8'), max: MAX_ROLE_BYTES }, loc)}`);
    } else {
      await sessionReply(rootId, t('role.team_empty', undefined, loc));
    }
    return;
  }

  // /role cap [...] — manage the short capability label shown in the roster
  const capMatch = trimmed.match(/^cap\b([\s\S]*)$/);
  if (capMatch) {
    const capArgs = capMatch[1].trim();
    const capSet = capArgs.match(/^set\s+([\s\S]+)/);
    if (capSet) {
      const label = capSet[1].trim();
      if (!label) { await sessionReply(rootId, t('role.cap_set_empty', undefined, loc)); return; }
      setBotCapability(dataDir, larkAppId, label, senderId);
      await sessionReply(rootId, t('role.cap_saved', { cap: getBotCapability(dataDir, larkAppId) ?? label }, loc));
      return;
    }
    if (capArgs === 'clear' || capArgs === '清除') {
      await sessionReply(rootId, clearBotCapability(dataDir, larkAppId) ? t('role.cap_cleared', undefined, loc) : t('role.cap_empty', undefined, loc));
      return;
    }
    const cap = getBotCapability(dataDir, larkAppId);
    await sessionReply(rootId, cap ? t('role.cap_current', { cap }, loc) : t('role.cap_empty', undefined, loc));
    return;
  }

  // /role 显示实际注入的正文与来源。
  if (!trimmed) {
    const { content, source, compositionMode, effectiveTruncated } = resolveRole(larkAppId, chatId);
    if (content) {
      const len = Buffer.byteLength(content, 'utf-8');
      const sourceKey = source === 'chat'
        ? (compositionMode === 'append' ? 'role.src_append' : 'role.src_chat')
        : 'role.src_team';
      const srcLabel = t(sourceKey, undefined, loc);
      const truncation = effectiveTruncated ? '\n' + t('role.effective_truncated', undefined, loc) : '';
      await sessionReply(rootId, `${t('role.current', undefined, loc)} ${srcLabel}\n\`\`\`markdown\n${content}\n\`\`\`\n${t('role.byte_count', { bytes: len, max: MAX_ROLE_BYTES }, loc)}${truncation}`);
    } else {
      await sessionReply(rootId, t('role.empty', undefined, loc));
    }
    return;
  }

  if (trimmed === 'raw') {
    const raw = readRoleFileStrict(larkAppId, chatId);
    const reply = raw.kind === 'readable'
      ? [t('role.raw', undefined, loc), '```markdown', raw.content, '```',
        t('role.byte_count', { bytes: Buffer.byteLength(raw.content, 'utf-8'), max: MAX_ROLE_BYTES }, loc)].join('\n')
      : t(raw.kind === 'read-error' ? 'role.read_failed' : 'role.raw_empty', undefined, loc);
    await sessionReply(rootId, reply);
    return;
  }

  const modeMatch = trimmed.match(/^set-mode(?:\s+(\S+)(?:\s+([\s\S]+))?)?$/);
  if (modeMatch) {
    const [, mode, content] = modeMatch;
    if (!isRoleCompositionMode(mode)) {
      await sessionReply(rootId, t('role.mode_usage', undefined, loc));
      return;
    }
    try {
      writeRoleComposition(larkAppId, chatId, mode, content);
    } catch (err) {
      await sessionReply(rootId, err instanceof RoleContentRequiredError
        ? t('role.mode_needs_content', undefined, loc)
        : writeFailure());
      return;
    }
    await replyAfterWrite(t('role.mode_saved', { mode }, loc) + bodyTruncationNotice(content));
    return;
  }

  // /role set <content> — write role file
  const setMatch = trimmed.match(/^set\s+([\s\S]+)/);
  if (setMatch) {
    const content = setMatch[1].trim();
    if (!content) {
      await sessionReply(rootId, t('role.set_empty', undefined, loc));
      return;
    }
    writeRoleFile(larkAppId, chatId, content);
    const len = Buffer.byteLength(content, 'utf-8');
    await replyAfterWrite(t('role.saved_via_cmd', { bytes: len, max: MAX_ROLE_BYTES }, loc) + bodyTruncationNotice(content));
    return;
  }

  // /role delete
  if (trimmed === 'delete' || trimmed === '删除') {
    const existed = deleteRoleFile(larkAppId, chatId);
    if (existed) {
      await sessionReply(rootId, t('role.deleted_via_cmd', undefined, loc));
    } else {
      await sessionReply(rootId, t('role.nothing_to_delete', undefined, loc));
    }
    return;
  }

  // /role help — fallback
  await sessionReply(rootId, t('role.help', undefined, loc));
}

/**
 * Resolve the workingDir for a newly created scheduled task, mirroring the
 * layered lookup used by the normal new-session spawn path (see
 * `resolvePinnedWorkingDir` in daemon.ts) but STRICTLY read-only: it never
 * triggers the defaultOncall auto-bind side effect (which writes to bots.json).
 * Creating a schedule must not mutate oncall binding state.
 *
 * Priority:
 *   1) existing session workingDir (ds.workingDir — already pinned via /cd or
 *      a previously-applied oncall bind)
 *   2) this bot/chat oncall binding (read-only findOncallChat, no auto-bind)
 *   3) this bot's effective default working dir (defaultWorkingDir, or
 *      defaultOncall.workingDir when Oncall 模式 is on)
 *   4) legacy bot.config.workingDir
 *   5) '~'
 *
 * Deliberate deltas vs `resolvePinnedWorkingDir` (do NOT "sync" them away):
 *   - no sibling-inherit layer (findInheritablePeer) — a schedule needs a
 *     deterministic dir at create time, not whatever peer session happens to
 *     be open at that moment;
 *   - extra layers 4/5 — a schedule has no interactive repo-select card to
 *     fall back on, so it must always resolve to something;
 *   - every layer validates the candidate dir and falls through when it is
 *     stale (deleted/renamed): a dead path would otherwise be baked into
 *     schedules.json (workingDir is not editable afterwards) and every fire
 *     would silently spawn in $HOME. This includes layer 1 — a ds restored
 *     by restoreActiveSessions (worker:null) or idle-suspended keeps a
 *     workingDir no live process is running in, so it can be stale too.
 */
function resolveScheduleWorkingDir(
  ds: DaemonSession | undefined,
  chatId: string,
  larkAppId: string | undefined,
): string {
  // Validate candidates and fall through (returning the RAW form — keep `~`;
  // expansion happens at fire time via getSessionWorkingDir), matching the
  // other copies of this ladder (daemon resolveBotDefaultWorkingDir,
  // trigger-session).
  const usable = (dir: string, layer: string): boolean => {
    const v = validateWorkingDir(dir);
    if (v.ok) return true;
    logger.warn(`[schedule] ${layer} workingDir "${dir}" invalid — falling through: ${v.error}`);
    return false;
  };

  // Layer 1: existing session dir already pinned.
  if (ds?.workingDir && usable(ds.workingDir, 'session')) return ds.workingDir;

  const appId = ds?.larkAppId ?? larkAppId;
  // getBot() throws for unregistered ids — degrade to the '~' fallback
  // instead of aborting the whole /schedule command.
  let bot: ReturnType<typeof getBot> | undefined;
  try {
    bot = appId ? getBot(appId) : getAllBots()[0];
  } catch {
    bot = undefined;
  }
  if (!bot) return '~';

  // Layer 2: oncall binding for this chat (read-only — does NOT auto-bind).
  const oncallEntry = findOncallChat(bot.config.larkAppId, ds?.chatId ?? chatId);
  if (oncallEntry?.workingDir && usable(oncallEntry.workingDir, 'oncall-binding')) {
    return oncallEntry.workingDir;
  }

  // Layer 3: effective default working dir (defaultWorkingDir or
  // defaultOncall.workingDir). Read-only — never writes state.
  const effectiveDefault = effectiveDefaultWorkingDir(bot.config);
  if (effectiveDefault && usable(effectiveDefault, 'effective-default')) return effectiveDefault;

  // Layer 4: legacy workingDir field.
  if (bot.config.workingDir && usable(bot.config.workingDir, 'legacy')) return bot.config.workingDir;

  // Layer 5: home fallback.
  return '~';
}

async function handleScheduleCommand(
  args: string,
  rootId: string,
  chatId: string,
  deps: CommandHandlerDeps,
  larkAppId?: string,
  senderOpenId?: string,
  senderUnionId?: string,
  managementBot?: { openId?: string; unionId?: string; appId?: string },
  operateContext?: ScheduleOperateContext,
): Promise<void> {
  const { activeSessions } = deps;
  const sessionReply = (rid: string, content: string, msgType?: string) =>
    deps.sessionReply(rid, content, msgType, larkAppId);
  const trimmed = args.trim();
  const loc = localeForBot(larkAppId);
  // Format dates using a locale that matches the user's UI choice. Both
  // forms include the wall-clock components the user cares about; the
  // difference is just punctuation and digit order.
  const timeLocale = loc === 'en' ? 'en-US' : 'zh-CN';
  const timeZone = scheduleTimeZone();
  // Fingerprint of the exact task generation the gate finally authorized.
  // Passed to the synchronous scheduler mutator for compare-and-set so a
  // generation change in any async/microtask gap aborts the write.
  let authorizedFingerprint: string | undefined;
  const ensureScheduleManagementAllowed = async (
    id: string,
  ): Promise<'allowed' | 'not_found' | 'forbidden'> => {
    authorizedFingerprint = undefined;
    // No Lark app context (non-Lark host / legacy caller): the outer command
    // gate is the only boundary here, matching the pre-gate behavior. No CAS
    // fingerprint is attached in that path.
    if (!larkAppId) return 'allowed';
    const task = scheduler.getRuntimeTask(id, larkAppId);
    if (!task) return 'not_found';
    let authorizedTask = task;

    const decision = await authorizeScheduleTaskManagement({
      appId: larkAppId,
      task,
      senderOpenId,
      senderUnionId,
      // A thread cross-ref peer can have an unknown/missing senderType. Use the
      // identity already narrowed by that entry for management instead of
      // re-deriving actorlessness from senderType. This is scoped to the gate:
      // the NL creation arguments above remain human-only, so no bot owner is
      // stamped. Stamped app/bot evidence keeps its existing explicit branch.
      botSender: managementBot ?? (operateContext?.botSender
        ? {
            openId: operateContext.openId,
            unionId: operateContext.trustUnionId,
            appId: operateContext.trustAppId,
          }
        : undefined),
      deps: {
        // Mirror the exact operate credential the ingress entry's outer gate
        // narrowed. The thread entry treats an isForeignBot cross-ref peer as a
        // bot (and supplies its union), while the new-topic entry does not;
        // re-deriving from senderType here cannot reproduce both. When no
        // entry context is supplied (direct/legacy call), fall back to the
        // narrowed non-stamped human leg (undefined bot-locked union).
        canOperate: (appId, chatId, openId) => {
          if (operateContext?.botSender) {
            return canOperateBotSender(
              appId, chatId, openId, operateContext.trustUnionId, operateContext.trustAppId,
            );
          }
          return canOperate(appId, chatId, openId, operateContext ? operateContext.trustUnionId : undefined);
        },
        canOperateBotSender: (appId, chatId, openId, unionId, senderAppId) =>
          canOperateBotSender(appId, chatId, openId, unionId, senderAppId),
        canTalk: (chatId, openId, unionId, chatType) =>
          canTalk(larkAppId, chatId, openId, undefined, unionId, chatType),
        listChatMemberOpenIds: chatId => listChatMemberOpenIds(larkAppId, chatId),
        // Re-read the live policy on the post-membership revalidation so a
        // switch during the member wait is observed (mirrors
        // authorizeTalkerScheduleRun's second policy read).
        talkerPolicyEnabled: (liveTask) => {
          try {
            const chatType = liveTask.chatType === 'p2p' ? 'p2p' as const : 'group' as const;
            return effectiveTalkerSchedulePolicy(
              talkerSchedulePolicy(getBot(larkAppId).config),
              isAssistantOwnerOfChat(larkAppId, liveTask.chatId, chatType, senderOpenId),
            ).enabled;
          } catch {
            return false;
          }
        },
        // Close the read-after-wait TOCTOU at the decision layer: the authority
        // re-reads the task generation after the membership await and re-runs
        // the decision. The captured generation is later CAS-checked by the
        // synchronous mutator.
        reloadTask: taskId => {
          const fresh = scheduler.getRuntimeTask(taskId, larkAppId);
          if (fresh) authorizedTask = fresh;
          return fresh;
        },
      },
    });
    if (!decision.allowed) return decision.reason === 'task_not_found' ? 'not_found' : 'forbidden';
    // CAS binds ownership-based authorization (creator/claimant/talker). A
    // role/bot operator is authorized by standing operate trust, which an
    // ownership move does not revoke, so do not gate their write on the
    // ownership generation.
    authorizedFingerprint = decision.reason === 'operator'
      ? undefined
      : scheduleTaskAuthorizationFingerprint(authorizedTask);
    return 'allowed';
  };
  const replyScheduleManagementDenied = async (
    id: string,
    outcome: 'not_found' | 'forbidden',
  ) => {
    if (outcome === 'not_found') {
      await sessionReply(rootId, t('schedule.not_found', { id }, loc));
      return;
    }
    await sessionReply(rootId, t('schedule.management_forbidden', { id }, loc));
  };

  // Run the synchronous scheduler write with the authorized generation CAS.
  // A conflict means the task moved (ownership/claim/chat) after authorization;
  // the mutator did not write.
  const runManagementMutation = (
    mutate: (expectedFingerprint: string | undefined) => boolean,
  ): 'ok' | 'missing' | 'conflict' => {
    try {
      return mutate(authorizedFingerprint) ? 'ok' : 'missing';
    } catch (error) {
      if (error instanceof ScheduleTaskGenerationConflictError) return 'conflict';
      throw error;
    }
  };
  const replyManagementConflict = async (id: string) => {
    await sessionReply(rootId, t('schedule.management_conflict', { id }, loc));
  };

  // /schedule list | /schedule 列表
  if (!trimmed || trimmed === 'list' || trimmed === '列表') {
    const tasks = scheduleStore.listTasks();
    if (tasks.length === 0) {
      await sessionReply(rootId, t('schedule.empty_with_examples', undefined, loc));
      return;
    }
    const lines = tasks.map(task => {
      const status = task.enabled ? '✅' : '⏸️';
      const next = task.enabled ? scheduler.getNextRun(task.id) : null;
      const nextStr = next ? t('schedule.next_label', { time: next.toLocaleString(timeLocale, { timeZone }) }, loc) : '';
      const lastStr = task.lastRunAt ? t('schedule.last_label', { time: new Date(task.lastRunAt).toLocaleString(timeLocale, { timeZone }) }, loc) : '';
      const display = task.parsed?.display ?? task.schedule;
      // Whose identity this task's turns run as. Worth a line of its own: with
      // it absent the task still runs, but identity-bound tools fail closed,
      // and that is otherwise only discoverable at fire time. A claim from the
      // claim card outranks the creator, so it is what this line shows.
      const runAs = scheduledTaskRunAs(task, larkAppId ?? task.larkAppId ?? '');
      const runAsStr = runAs?.source === 'claim'
        ? `\n   runAs: ${runAs.openId}（认领于 ${new Date(runAs.claimedAt!).toLocaleString(timeLocale, { timeZone })}）`
        : runAs
          ? `\n   runAs: ${runAs.openId ?? runAs.unionId}`
          : '\n   runAs: —（无创建人身份，按身份鉴权的工具会 fail-closed）';
      return `${status} [${task.id}] ${display} | ${task.name}${task.silent ? ' 🔇' : ''}\n   prompt: ${task.prompt.substring(0, 50)}${task.prompt.length > 50 ? '...' : ''}${runAsStr}${nextStr}${lastStr}`;
    });
    await sessionReply(rootId, `${t('schedule.list_header', { count: tasks.length }, loc)}\n\n${lines.join('\n\n')}`);
    return;
  }

  // /schedule remove <id> | /schedule 删除 <id>
  const removeMatch = trimmed.match(/^(?:remove|删除)\s+(\S+)/);
  if (removeMatch) {
    const id = removeMatch[1];
    const access = await ensureScheduleManagementAllowed(id);
    if (access !== 'allowed') {
      await replyScheduleManagementDenied(id, access);
      return;
    }
    const outcome = runManagementMutation(fp => scheduler.removeTask(id, fp));
    if (outcome === 'ok') {
      await sessionReply(rootId, t('schedule.removed', { id }, loc));
    } else if (outcome === 'conflict') {
      await replyManagementConflict(id);
    } else {
      await sessionReply(rootId, t('schedule.not_found', { id }, loc));
    }
    return;
  }

  // /schedule enable <id> | /schedule 启用 <id>
  const enableMatch = trimmed.match(/^(?:enable|启用)\s+(\S+)/);
  if (enableMatch) {
    const id = enableMatch[1];
    const access = await ensureScheduleManagementAllowed(id);
    if (access !== 'allowed') {
      await replyScheduleManagementDenied(id, access);
      return;
    }
    const outcome = runManagementMutation(fp => scheduler.enableTask(id, fp));
    if (outcome === 'ok') {
      await sessionReply(rootId, t('schedule.enabled', { id }, loc));
    } else if (outcome === 'conflict') {
      await replyManagementConflict(id);
    } else {
      await sessionReply(rootId, t('schedule.not_found', { id }, loc));
    }
    return;
  }

  // /schedule disable <id> | /schedule 禁用 <id>
  const disableMatch = trimmed.match(/^(?:disable|禁用)\s+(\S+)/);
  if (disableMatch) {
    const id = disableMatch[1];
    const access = await ensureScheduleManagementAllowed(id);
    if (access !== 'allowed') {
      await replyScheduleManagementDenied(id, access);
      return;
    }
    const outcome = runManagementMutation(fp => scheduler.disableTask(id, fp));
    if (outcome === 'ok') {
      await sessionReply(rootId, t('schedule.disabled', { id }, loc));
    } else if (outcome === 'conflict') {
      await replyManagementConflict(id);
    } else {
      await sessionReply(rootId, t('schedule.not_found', { id }, loc));
    }
    return;
  }

  // /schedule run <id> | /schedule 执行 <id>
  const runMatch = trimmed.match(/^(?:run|执行)\s+(\S+)/);
  if (runMatch) {
    const id = runMatch[1];
    const access = await ensureScheduleManagementAllowed(id);
    if (access !== 'allowed') {
      await replyScheduleManagementDenied(id, access);
      return;
    }
    const outcome = runManagementMutation(fp => scheduler.runTaskNow(id, fp));
    if (outcome === 'ok') {
      await sessionReply(rootId, t('schedule.triggered_now', { id }, loc));
    } else if (outcome === 'conflict') {
      await replyManagementConflict(id);
    } else {
      await sessionReply(rootId, t('schedule.not_found', { id }, loc));
    }
    return;
  }

  // Natural language: /schedule 每日17:50给我"帮我看看AI新闻"
  const parsed = scheduler.parseNaturalSchedule(trimmed);
  if (parsed) {
    const ds = larkAppId ? activeSessions.get(commandSessionKey(deps, rootId, larkAppId)) : undefined;
    // ScheduledTask currently persists only the visible chat/root. A personal
    // lane would therefore execute later in an unrelated legacy session, with
    // no read-only or privilege-lane proof. Fail closed at creation until the
    // durable task contract carries that identity end to end.
    if (ds?.session.personalSubstituteSessionLane) {
      await sessionReply(rootId, t('schedule.personal_lane_unsupported', undefined, loc));
      return;
    }
    const workingDir = resolveScheduleWorkingDir(ds, chatId, larkAppId);
    const capturedScope: 'thread' | 'chat' = ds?.scope === 'chat' ? 'chat' : 'thread';
    const capturedRootMessageId = capturedScope === 'thread' ? rootId : undefined;
    const { executionPosition: requestedPosition, silent, prompt: schedPrompt } = scheduler.extractScheduleModifiers(parsed.prompt);
    // Default to group top-level: a schedule created inside a topic (including
    // an adopted one) must not pin its results to that topic. NL 路径的
    // extractScheduleModifiers 只有 top-level/new-topic/task（独立话题/专属
    // 话题）关键词，没有 topic 修饰符；topic 执行只能经 CLI --topic 或
    // Dashboard 表单显式指定。
    const executionPosition = (requestedPosition ?? 'top-level') as ScheduleExecutionPosition;
    const taskScope: 'thread' | 'chat' = executionPosition === 'topic' || executionPosition === 'task' ? 'thread' : 'chat';
    const schedName = schedPrompt !== parsed.prompt ? schedulePromptName(schedPrompt) : parsed.name;
    let personalRunAuthorizationActor: import('./schedule-personal-run-authorization.js').SchedulePersonalRunActor | undefined;
    if (larkAppId && senderOpenId && senderUnionId && canOperate(larkAppId, chatId, senderOpenId, senderUnionId)) {
      try {
        if (bytecloudBrokerEnabled(getBot(larkAppId).config.triggerUserAuth)) {
          personalRunAuthorizationActor = { larkAppId, openId: senderOpenId, unionId: senderUnionId };
        }
      } catch { /* An unregistered bot has no personal execution policy. */ }
    }
    const taskParams: Parameters<typeof scheduler.addTask>[0] = {
      name: schedName,
      schedule: trimmed,
      parsed: parsed.parsed,
      prompt: schedPrompt,
      workingDir,
      chatId,
      // Only a topic-executing task keeps the captured root. At top-level the
      // root is dropped so a later delivery toggle can never silently pull
      // execution back into the originating (e.g. adopted) topic.
      rootMessageId: executionPosition === 'topic' ? capturedRootMessageId : undefined,
      scope: taskScope,
      executionPosition,
      chatType: ds?.chatType === 'p2p' ? 'p2p' : 'topic_group',
      larkAppId,
      // Stamp the creator so the task's scheduled turns can authenticate
      // workflow commands as them (scheduled-turn-provenance). On the
      // sandboxed relay path the daemon re-checks the creator is still
      // allowed at every run mutation; the default non-sandbox route does
      // not re-check membership. union_id is the tenant-stable half of the
      // same identity; it is what a scheduled turn presents to per-user
      // backends. Only stamped for human creators (see the call site) — a
      // task created by a bot deliberately keeps no user identity.
      owner: senderOpenId
        ? { kind: 'human', openId: senderOpenId, unionId: senderUnionId }
        : { kind: 'ownerless' },
      deliver: 'origin',
      silent,
    };
    const task = personalRunAuthorizationActor
      ? scheduler.addTask(taskParams, { personalRunAuthorizationActor }) : scheduler.addTask(taskParams);
    const next = scheduler.getNextRun(task.id);
    const nextStr = next ? next.toLocaleString(timeLocale, { timeZone }) : 'N/A';
    const dir = expandHome(workingDir);
    const displayDir = larkAppId && worktreeNoticeRedacted(larkAppId, ds?.chatType, senderOpenId)
      ? scrubWorktreeNoticeText(larkAppId, dir, undefined, loc, [dir])
      : dir;
    const createdMsg = t('schedule.created', {
      id: task.id,
      name: task.name,
      rule: parsed.parsed.display,
      prompt: task.prompt,
      dir: displayDir,
      next: nextStr,
    }, loc);
    const positionNote = '\n' + t(
      executionPosition === 'new-topic'
        ? 'schedule.deliver_new_topic'
        : executionPosition === 'task'
          ? 'schedulePos.positionNote'
          : executionPosition === 'top-level'
            ? 'schedule.position_top_level'
            : 'schedule.position_topic',
      undefined,
      loc,
    );
    const silentNote = silent ? '\n' + t('schedule.silent_note', undefined, loc) : '';
    await sessionReply(rootId, createdMsg + positionNote + silentNote);
    return;
  }

  // Unrecognized format
  await sessionReply(rootId, t('schedule.parse_failed', undefined, loc));
}

// ─── Config command ──────────────────────────────────────────────────────────

/** A config write rejected because the saved effort would no longer fit the
 * resulting CLI/model pair has one recovery path — clear the effort first.
 * Every /botconfig surface (text command, config card, text sub-card) maps the
 * store's reason through here so none of them falls back to the raw code. */
export function configWriteFailureText(
  spec: { configKey: string },
  reason: string,
  loc: Locale,
): { text: string; actionable: boolean } {
  if (reason === 'reasoning_effort_not_supported_by_model') {
    if (spec.configKey === 'cliId') return { text: t('cmd.config.cli_effort_incompatible', undefined, loc), actionable: true };
    if (spec.configKey === 'model') return { text: t('cmd.config.model_effort_incompatible', undefined, loc), actionable: true };
  }
  if (reason === 'qoder_permission_mode_not_supported') {
    return { text: t('cmd.config.qoder_mode_not_supported', undefined, loc), actionable: true };
  }
  if (reason === 'qoder_permission_mode_blocked_by_disable_cli_bypass') {
    return { text: t('cmd.config.qoder_mode_blocked_by_bypass', undefined, loc), actionable: true };
  }
  return { text: t('cmd.config.write_failed', { reason }, loc), actionable: false };
}

function configEffectNote(effect: ConfigEffect, loc: Locale): string {
  if (effect === 'immediate') {
    return t('cmd.config.effect_immediate', undefined, loc);
  }
  if (effect === 'next-session') {
    return t('cmd.config.effect_next_session', undefined, loc);
  }
  if (effect === 'daemon-restart') {
    return t('cmd.config.effect_daemon_restart', undefined, loc);
  }
  // followUpReply：Antigravity/adopt 走实时开关推送，Codex 沿用 worker 启动配置。
  return t('cmd.config.effect_mixed_follow_up', undefined, loc);
}

function clearedUnsupportedNote(cleared: RemoteRunnerModelOptions | undefined, loc: Locale): string {
  const items = formatClearedRemoteRunnerOptions(cleared, loc === 'en' ? ', ' : '、');
  return items ? `\n${t('cmd.config.cleared_unsupported', { items }, loc)}` : '';
}

/** `/botconfig zh|en`（及常见别名）→ 卡片显示语言；非语言参数 → undefined（按子命令走）。 */
function cardLocaleArg(sub: string | undefined): Locale | undefined {
  if (!sub) return undefined;
  if (sub === 'zh' || sub === 'cn' || sub === '中文' || sub === '中') return 'zh';
  if (sub === 'en' || sub === 'english' || sub === '英文' || sub === '英') return 'en';
  return undefined;
}

function buildConfigHelp(loc: Locale): string {
  const fields = CONFIG_FIELDS.map(f => `• ${f.key} — ${f.hint}`).join('\n');
  return t('cmd.config.help', { fields }, loc);
}

function buildConfigSnapshot(larkAppId: string, loc: Locale, chatType: LarkMessage['chatType'], senderOpenId: string): string {
  const redacted = worktreeNoticeRedacted(larkAppId, chatType, senderOpenId);
  const displayPath = redacted
    ? (path: string) => scrubWorktreeNoticeText(larkAppId, path, undefined, loc, [path])
    : undefined;
  // Composite argv tokens (env assignments / --flag=path / sh -c scripts) need
  // substring scrubbing rather than whole-value literal replacement.
  const scrubText = redacted
    ? (text: string) => scrubWorktreeNoticeText(larkAppId, text, undefined, loc)
    : undefined;
  const snap = getConfigSnapshot(larkAppId, displayPath, scrubText);
  if (!snap.ok) return t('cmd.config.no_bot', undefined, loc);
  const lines = snap.rows.map(({ key, value }) => `• ${key} = ${value}`).join('\n');
  // Hand-edited configs are not item-checked; only string entries are paths.
  const dirs = displayPath
    ? snap.info.workingDirs.map(d => typeof d === 'string' ? displayPath(d) : d)
    : snap.info.workingDirs;
  return t('cmd.config.snapshot', {
    cli: snap.info.cliId,
    brand: snap.info.brand,
    admins: snap.info.resolvedAdmins,
    dirs: dirs.join(', ') || '∅',
    fields: lines,
  }, loc);
}

/**
 * `/botconfig set allowedUsers ...` —— 动信任根的敏感路径，与普通字段分开：
 * 末尾的 `确认`/`confirm` 才真正落盘；缺确认 → 回显预览要求二次确认。
 * 非法条目（裸邮箱前缀等）先挡；防自锁 / 解析空由 {@link setBotAllowedUsers} 兜底。
 */
async function applyAllowedUsersSet(
  tokens: string[],
  rootId: string,
  larkAppId: string,
  senderId: string | undefined,
  deps: CommandHandlerDeps,
  loc: Locale,
): Promise<void> {
  const reply = (c: string) => deps.sessionReply(rootId, c, undefined, larkAppId);
  let list = [...tokens];
  let confirmed = false;
  if (list.length && /^(confirm|确认|yes|--yes)$/i.test(list[list.length - 1])) {
    confirmed = true;
    list = list.slice(0, -1);
  }
  const entries = list.join(' ').split(/[,\s]+/).map(s => s.trim()).filter(Boolean);
  if (entries.length === 0) { await reply(t('cmd.config.allow_usage', undefined, loc)); return; }
  const invalid = findInvalidAllowedUserEntries(entries);
  if (invalid.length) { await reply(t('cmd.config.allow_invalid', { items: invalid.join(', ') }, loc)); return; }
  if (!confirmed) { await reply(t('cmd.config.allow_confirm', { list: entries.join(', ') }, loc)); return; }

  const r = await setBotAllowedUsers(larkAppId, entries, senderId);
  if (!r.ok) {
    if (r.reason === 'self_lockout') { await reply(t('cmd.config.allow_lockout', undefined, loc)); return; }
    if (r.reason === 'empty_resolved') { await reply(t('cmd.config.allow_empty', undefined, loc)); return; }
    if (r.reason === 'unusable_owner_entries' && 'entries' in r) {
      await reply(t('cmd.config.allow_unusable_owner', { items: r.entries.join(', ') }, loc));
      return;
    }
    await reply(t('cmd.config.write_failed', { reason: r.reason }, loc));
    return;
  }
  let msg = t('cmd.config.allow_ok', { count: r.resolved.length, total: r.raw.length }, loc);
  if (r.unresolvedEmailsAndMobiles?.length) {
    msg += '\n' + t('cmd.config.allow_warn_contacts', { items: r.unresolvedEmailsAndMobiles.join(', ') }, loc);
  }
  if (r.unresolvedUnionIds?.length) {
    msg += '\n' + t('cmd.config.allow_warn_union', { items: r.unresolvedUnionIds.join(', ') }, loc);
  }
  await reply(msg);
}

function bytedcliLoginSuccessReply(
  botConfig: BotConfig,
  locale: Locale,
  headline: 'cmd.login.bytedcli_ok' | 'cmd.login.bytedcli_already' = 'cmd.login.bytedcli_ok',
): string {
  const policy = botConfig.triggerUserAuth;
  const enabled = capabilityOn(policy, 'bytecloud');
  const lines = [
    t(headline, undefined, locale),
    t(enabled ? 'cmd.login.bytedcli_enabled' : 'cmd.login.bytedcli_configure', undefined, locale),
  ];
  if (enabled && policy?.gitHost) {
    lines.push(t('cmd.login.bytedcli_git_enabled', { host: policy.gitHost }, locale));
  }
  return lines.join('\n');
}

/**
 * `/botconfig` —— owner/allowedUsers 远程改本 bot 运营字段。sessionless：只认 larkAppId，
 * 不需活跃会话。严格 admin 闸（拒绝开放模式 bot），写盘 + 内存热更新，无需重启。
 */
/**
 * `/status` lines describing whose credentials the CLI is acting with.
 *
 * Answers the question a shared bot actually raises: "is it using MY permissions
 * right now?" Reports only about the ASKING person — the roster of who else
 * authorized is not something a group member should learn from /status, and
 * `/login status` already covers "did I authorize".
 *
 * Empty when the policy is off: the answer would then be "the machine's login",
 * which is the historical behavior and not something /status has ever claimed.
 */
/**
 * The body of a `/login` prompt, matching the callback mode actually in effect.
 *
 * `oauthRedirectBase` decides whether the browser can complete the exchange on
 * its own. Without branching on it, one of the two audiences always gets wrong
 * instructions — and the wrong-but-scary version ("the page will fail to load,
 * that's normal, now copy the address bar, and if you can't see it open
 * DevTools") is what stops a colleague from ever finishing authorization.
 *
 * The auto path still mentions the paste fallback in one line: the redirect can
 * be momentarily unreachable, and a user staring at an error page with no
 * recourse is exactly the dead end this exists to remove.
 */
function loginPromptLines(
  authUrl: string,
  loc: Locale | undefined,
  titleKey = 'cmd.login.title',
): string[] {
  const autoCallback = !resolveOAuthRedirectUri().startsWith('http://127.0.0.1:');
  return [
    t(titleKey, undefined, loc),
    '',
    t('cmd.login.step1', undefined, loc),
    authUrl,
    '',
    ...(autoCallback
      ? [
        t('cmd.login.step2_auto', undefined, loc),
        t('cmd.login.step2_auto_fallback', undefined, loc),
      ]
      : [
        t('cmd.login.step2', undefined, loc),
        t('cmd.login.step3', undefined, loc),
      ]),
  ];
}

/** Shared by /login and /subscribe-lark-doc after each has checked its sender.
 * The caller owns the policy snapshot; this helper owns the identical tracking,
 * private delivery and durable recovery wiring so scoped flows cannot drift. */
async function deliverLocalOAuthCard(input: {
  cfg: BotConfig;
  openId: string;
  authorization: ReturnType<typeof generateLocalAuthorization>;
  requested: string[];
  governed: boolean;
  source: TriggerUserAuthCredentialSource;
  locale?: Locale;
  privateChat: boolean;
  chatId?: string;
  chatType?: 'p2p' | 'group';
  notice?: string;
  successDetail?: string;
  privateCommand?: string;
  isCurrent: () => boolean;
  /** Source chat/message/reason metadata for the out-of-range admin notice. */
  adminContext?: OutOfRangeContext;
  replyText: (text: string) => Promise<unknown>;
  replyCard: (card: string, beforeWrite: () => void | Promise<void>) => Promise<string>;
}): Promise<void> {
  const { cfg, authorization, openId } = input;
  const tracked = trackAuthorizationCodeRequest({
    appId: cfg.larkAppId,
    appSecret: cfg.larkAppSecret,
    brand: normalizeBrand(cfg.brand),
    openId,
    state: authorization.state,
    authUrl: authorization.authUrl,
    ...(authorization.expiresAt !== undefined ? { expiresAt: authorization.expiresAt } : {}),
    isCurrent: input.isCurrent,
    ...(cfg.openApiBaseUrl ? { openApiBaseUrl: cfg.openApiBaseUrl } : {}),
    ...(cfg.clientAssertion ? { clientAssertion: cfg.clientAssertion } : {}),
  });
  await deliverUserAuthorizationCard({
    appId: cfg.larkAppId,
    botName: effectiveBotDisplayName(getBot(cfg.larkAppId)),
    openId,
    locale: input.locale,
    ...(input.notice ? { notice: input.notice } : {}),
    ...(input.successDetail ? { successDetail: input.successDetail } : {}),
    privateChat: input.privateChat,
    authorization: tracked,
    ...(input.chatId ? { chatId: input.chatId } : {}),
    replyText: input.replyText,
    replyCard: input.replyCard,
    outOfRange: () => outOfRangeEscalation(cfg.larkAppId, openId, input.isCurrent, {
      ...(input.chatId ? { chatId: input.chatId } : {}),
      ...(input.chatType ? { chatType: input.chatType } : {}),
      ...(input.requested.length ? { scopes: input.requested } : {}),
      provider: 'lark-cli',
      reason: 'login',
      ...input.adminContext,
    }),
    isCurrent: input.isCurrent,
    ...(input.privateCommand ? { privateCommand: input.privateCommand } : {}),
    recovery: {
      kind: LOCAL_LOGIN_CARD_RECOVERY_KIND,
      payload: {
        requested: [...input.requested], governed: input.governed, source: input.source,
        ...(input.chatType ? { chatType: input.chatType } : {}),
      },
    },
  });
}

async function bytedcliLoginStatus(openId: string | undefined): Promise<'authorized' | 'unauthorized' | 'unavailable'> {
  if (!openId) return 'unauthorized';
  try { return await hasBytedcliHome(openId) ? 'authorized' : 'unauthorized'; }
  catch { return 'unavailable'; }
}

/**
 * Whose credentials this session's CLI calls use right now — per tool.
 *
 * Per tool because the answer genuinely differs between them. `/login` grants
 * Lark only; bytedcli authenticates against ByteCloud SSO, so the same person
 * can be authorized for one and refused by the other. Printing the tools on one
 * line above a single verdict said "you are authorized" about a tool the token
 * has no bearing on — the reader then discovers otherwise only when a command
 * fails.
 */
async function triggerUserAuthStatusLines(
  botCfg: BotConfig,
  senderOpenId: string | undefined,
): Promise<string[]> {
  const policy = botCfg.triggerUserAuth;
  const on = (capability: 'lark-user' | 'bytecloud' | 'meego') => capabilityOn(policy, capability);
  if (!on('lark-user') && !on('bytecloud') && !on('meego')) return [];
  const brand = normalizeBrand(botCfg.brand);
  // lark-cli acts as the person via either the new per-person device-code HOME
  // or a legacy bot-app OAuth token. Both must count (and /login status reads the
  // same two sources), or someone who authorized through the device flow would
  // be told here they had not. The legacy lookup also supplies a display name.
  const legacyLarkUser = senderOpenId
    ? listAuthorizedUsers(botCfg.larkAppId, brand).find(u => u.openId === senderOpenId)
    : undefined;
  const larkAuthorized = senderOpenId !== undefined
    && (hasLarkCliHome(senderOpenId) || !!legacyLarkUser);

  const bytedStatus = on('bytecloud') ? await bytedcliLoginStatus(senderOpenId) : undefined;
  const lines = ['Trigger-user auth: 已开启'];
  if (on('lark-user')) {
    lines.push(`  lark-user: ${
      larkAuthorized
        ? `以${legacyLarkUser?.userName ? `「${legacyLarkUser.userName}」` : '你自己'}的身份调用`
        // lark-cli never degrades to the bot's own identity: an unauthorized
        // call is refused, and the refusal carries a ready device-code link.
        : '你未授权 —— 命令会被拒绝；首次被拒时会自动返回授权链接，点开后重试即可'
    }`);
  }
  if (on('bytecloud')) {
    // ByteCloud is a separate identity provider from Lark, so this verdict can
    // differ from the Lark line above; there is no bot identity to degrade to.
    lines.push(`  bytecloud（bytedcli / codebase / git push / bitscli）: ${
      bytedStatus === 'unavailable'
        ? '授权服务暂时不可用，已有授权会保留；服务恢复后重试，无需重新授权'
        : bytedStatus === 'authorized'
          ? '以你自己的身份调用'
          : '你未授权 —— 首次调用被拒时会自动返回登录链接'
    }`);
  }
  if (on('meego')) {
    lines.push('  meego（bytedcli meego）: 以你自己的 Meego 登录调用；还没登录时首次调用会私下发你登录链接，也可以发 /login meego');
  }
  return lines;
}

async function handleConfigCommand(
  message: LarkMessage,
  rootId: string,
  larkAppId: string,
  deps: CommandHandlerDeps,
  chatType: LarkMessage['chatType'],
): Promise<void> {
  const loc = localeForBot(larkAppId);
  const reply = (c: string) => deps.sessionReply(rootId, c, undefined, larkAppId);
  const senderId = message.senderId;

  // Admin 闸：严格限定 allowedUsers，**拒绝开放模式**（无 allowlist 的 bot 没有可
  // 授权的 owner，不能凭聊天改配置）。上游 canOperate 对开放模式 / 兄弟 bot 也放行，
  // 改配置比一般 daemon 命令敏感，这里收紧到「本 bot 的 allowedUsers」。
  let bot;
  try { bot = getBot(larkAppId); } catch { await reply(t('cmd.config.no_bot', undefined, loc)); return; }
  const admins = bot.resolvedAllowedUsers;
  if (admins.length === 0) { await reply(t('cmd.config.no_owner', undefined, loc)); return; }
  if (!senderId || !admins.includes(senderId)) { await reply(t('cmd.config.not_admin', undefined, loc)); return; }

  const trimmed = message.content.replace(/^\/botconfig\s*/i, '').trim();
  const parts = trimmed ? trimmed.split(/\s+/) : [];
  const sub = parts[0]?.toLowerCase();

  // 裸 /botconfig → 交互配置卡片；`/botconfig zh|en` → 指定卡片显示语言（覆盖 bot 默认）。
  const cardLoc = cardLocaleArg(sub);
  if (!sub || cardLoc) {
    const renderLoc: Locale = cardLoc ?? loc;
    // ttadk 网关 bot：模型候选用 ttadk 网关模型（glm-5.1…），不是底层适配器的
    // opus/gpt-5（那会被 worker 注入成 `ttadk -m opus` 用错模型启动失败）；CoCo 无候选。
    // 非 ttadk（返回 null）才回落底层适配器自己的 modelChoices。
    const ttadkChoices = ttadkConfigModelChoices(bot.config.wrapperCli);
    let modelChoices: readonly string[] = ttadkChoices ?? [];
    if (ttadkChoices === null) {
      try { modelChoices = createCliAdapterSync(bot.config.cliId, bot.config.cliPathOverride).modelChoices ?? []; } catch { /* 无候选 → 不渲染 model 下拉 */ }
    }
    const data = getConfigCardData(larkAppId, modelChoices);
    if (!data) { await reply(buildConfigHelp(renderLoc)); return; }
    const cardJson = buildConfigCard(data, renderLoc);
    // 始终把卡片**私信**给 owner，群里不留任何回复：
    //   • 私聊（单发给 bot）→ sendUserMessage 落在当前私聊 = 直接返回配置；
    //   • 群 / 话题群 → 卡片落在 owner 私聊，群内不产生「话题回复」、也只他可见。
    // 不再依赖 getChatModeStrict（它会偶发 500 → 误判）。
    // 私信失败（owner 从未与 bot 开过单聊等）：**绝不**把整张配置卡回退到会话内——
    // 在群/话题群里那会让 owner-only 的运营配置卡全员可见（按钮虽仍重验 admin 无法提权，
    // 但卡片本身就违背「始终私信」意图）。只回一句简短文字引导去单聊后重试。
    try {
      await sendUserMessage(larkAppId, senderId, cardJson, 'interactive');
    } catch {
      await reply(t('cmd.config.card_dm_failed', undefined, renderLoc));
    }
    return;
  }
  if (sub === 'help' || sub === '帮助') { await reply(buildConfigHelp(loc)); return; }
  if (sub === 'get' || sub === 'show' || sub === 'list' || sub === '查看') {
    await reply(buildConfigSnapshot(larkAppId, loc, chatType, senderId));
    return;
  }

  if (sub === 'set' || sub === 'unset') {
    const fieldKey = parts[1];
    if (!fieldKey) { await reply(t('cmd.config.set_usage', undefined, loc)); return; }
    const spec = findConfigField(fieldKey);
    if (!spec) { await reply(t('cmd.config.unknown_field', { field: fieldKey, fields: settableFieldKeys().join(', ') }, loc)); return; }

    if (sub === 'unset') {
      if (!spec.clearable) { await reply(t('cmd.config.not_clearable', { field: spec.key }, loc)); return; }
      const r = await applyConfigField(larkAppId, spec, null);
      if (!r.ok) { await reply(configWriteFailureText(spec, r.reason, loc).text); return; }
      await reply(t('cmd.config.unset_ok', { field: spec.key, old: r.oldText, effect: configEffectNote(r.effect, loc) }, loc)
        + clearedUnsupportedNote(r.cleared, loc)
        + await agentManagedNoteSuffix(larkAppId, spec.key, loc));
      return;
    }

    // set
    if (spec.kind === 'allowedUsers') {
      await applyAllowedUsersSet(parts.slice(2), rootId, larkAppId, senderId, deps, loc);
      return;
    }

    const rawValue = parts.slice(2).join(' ').trim();
    if (!rawValue) { await reply(t('cmd.config.value_required', { field: spec.key }, loc)); return; }

    let value: unknown;
    switch (spec.kind) {
      case 'stringList': {
        // 与 card/config-store 路径（bot-config-store.ts 的 coerce）同口径：优先用
        // 字段自带的 parseList——canTalkDaemonCommands / startupCommands 的解析规则
        // 与默认的 parseCustomPassthroughInput 相反或不同，硬编码默认解析器会把
        // 合法输入静默滤光成"空值"。
        const arr = (spec.parseList ?? parseCustomPassthroughInput)(rawValue);
        if (arr.length === 0) { await reply(t('cmd.config.value_required', { field: spec.key }, loc)); return; }
        value = arr;
        break;
      }
      case 'number': {
        // 统一走 coerceConfigValue 的 number 校验（正整数），避免文字路径把 '6'
        // 当字符串写进 maxLiveWorkers（与 card/API 路径同口径）。
        const coerced = coerceConfigValue(spec, rawValue);
        if (!coerced.ok) { await reply(t('cmd.config.invalid_number', { field: spec.key, value: rawValue }, loc)); return; }
        value = coerced.value;
        break;
      }
      case 'boolean': {
        const b = parseBooleanValue(rawValue);
        if (b === undefined) { await reply(t('cmd.config.invalid_bool', { field: spec.key, value: rawValue }, loc)); return; }
        value = b;
        break;
      }
      case 'enum': {
        // 统一走 coerceConfigValue：普通 enum 仍按小写匹配（历史语义不变），
        // qoderPermissionMode 这类 camelCase 枚举由 spec 专用归一保留规范大小写
        // （acceptEdits/dontAsk），不能在这里先 toLowerCase 再大小写敏感比较。
        const coercedEnum = coerceConfigValue(spec, rawValue);
        if (!coercedEnum.ok) { await reply(t('cmd.config.invalid_enum', { field: spec.key, values: (spec.enumValues ?? []).join('|') }, loc)); return; }
        value = coercedEnum.value;
        break;
      }
      case 'cli': {
        try {
          const id = resolveCliId(rawValue);
          if (!id) { await reply(t('cmd.config.value_required', { field: spec.key }, loc)); return; }
          value = id;
        } catch (e: any) {
          await reply(t('cmd.config.invalid_cli', { msg: e?.message ?? String(e) }, loc));
          return;
        }
        break;
      }
      case 'dir': {
        const v = validateWorkingDir(rawValue, loc);
        if (!v.ok) { await reply(v.error); return; }
        value = rawValue; // 存原始（保留 ~），与 workingDir 落盘一致；使用处再 expandHome
        break;
      }
      case 'json': {
        const coerced = coerceConfigValue(spec, rawValue);
        if (!coerced.ok) { await reply(t('cmd.config.write_failed', { reason: coerced.reason }, loc)); return; }
        value = coerced.value;
        break;
      }
      default: { // 'string'
        // 与 dashboard PUT 同口径：string 字段也过 coerceConfigValue（长度上限
        // maxLen 等约束在 spec 上，避免 IM 文本入口绕过校验）。
        const coerced = coerceConfigValue(spec, rawValue);
        if (!coerced.ok) { await reply(t('cmd.config.write_failed', { reason: coerced.reason }, loc)); return; }
        value = coerced.value;
      }
    }

    const r = await applyConfigField(larkAppId, spec, value);
    if (!r.ok) { await reply(configWriteFailureText(spec, r.reason, loc).text); return; }
    await reply(t('cmd.config.set_ok', { field: spec.key, old: r.oldText, new: r.newText, effect: configEffectNote(r.effect, loc) }, loc)
      + clearedUnsupportedNote(r.cleared, loc)
      + await agentManagedNoteSuffix(larkAppId, spec.key, loc));
    return;
  }

  await reply(t('cmd.config.unknown_sub', { sub }, loc));
}

// ─── Main command handler ────────────────────────────────────────────────────

/**
 * Handle `/card` (operator-only). Resolves the active session itself, so off/on
 * work WITHOUT one -- they only toggle the per-chat `noCardChats` config. A
 * summon (show/bare) needs a live session.
 *
 * off  -> suppress the live streaming card for this chat (add to noCardChats);
 *         status falls back to master's pending-card morph.
 * on   -> restore cards for this chat (remove from noCardChats).
 * ''/show -> summon a live card. privateCard -> private ephemeral snapshot
 *         (fail closed on non-group); otherwise a group-visible live card.
 * off/on also clear `streamingCardForced` so a prior summon does not
 * short-circuit `streamingCardDisabled()`.
 */
export async function handleCardCommand(
  rootId: string,
  larkAppId: string,
  chatId: string,
  senderOpenId: string | undefined,
  content: string,
  deps: CommandHandlerDeps,
): Promise<void> {
  const loc = localeForBot(larkAppId);
  const reply = (c: string) => deps.sessionReply(rootId, c, undefined, larkAppId);

  // /card is an operator command — gate on canOperate, the same model every other
  // daemon command uses. Open mode (no owner/allowlist) → canOperate passes for
  // everyone; configured → any allowedUser (owner or co-owner); talk-only grantees
  // (chatGrant/globalGrant/oncall members) are never operators.
  if (!canOperate(larkAppId, chatId, senderOpenId)) {
    await reply(t('cmd.card.operator_only', undefined, loc));
    return;
  }

  const ds = deps.activeSessions.get(commandSessionKey(deps, rootId, larkAppId));
  const sub = content.replace(/^\/card\s*/i, '').trim().toLowerCase();
  const botConfig = getBot(larkAppId).config;
  const managedReplyMode = botConfig.replyCardMode && botConfig.replyCardMode !== 'legacy'
    && supportsUnifiedReplyCardCli(ds?.session.cliLaunchSnapshot?.cliId ?? ds?.session.cliId ?? botConfig.cliId);

  if (sub === 'pin off') {
    const r = await setChatStreamingCardPin(larkAppId, chatId, false);
    await reply(r.ok ? t('cmd.card.pin.off_ok', undefined, loc) : t('cmd.card.fail', { reason: r.reason }, loc));
    return;
  }
  if (sub === 'pin on') {
    const r = await setChatStreamingCardPin(larkAppId, chatId, true);
    await reply(r.ok
      ? (botConfig.pinStreamingCard === true
        ? t('cmd.card.pin.on_ok', undefined, loc)
        : t('cmd.card.pin.on_master_off', undefined, loc))
      : t('cmd.card.fail', { reason: r.reason }, loc));
    return;
  }
  if (sub === 'pin status') {
    if (botConfig.pinStreamingCard !== true) {
      await reply(t('cmd.card.pin.status_master_off', undefined, loc));
      return;
    }
    if (botConfig.noPinStreamingCardChats?.includes(chatId)) {
      await reply(t('cmd.card.pin.status_chat_off', undefined, loc));
      return;
    }
    await reply(t('cmd.card.pin.status_on', undefined, loc));
    return;
  }

  if (sub === 'off') {
    const r = await setCardMode(larkAppId, chatId, true);
    if (ds) ds.streamingCardForced = undefined;
    await reply(r.ok ? t(managedReplyMode ? 'cmd.card.reply_off_ok' : 'cmd.card.off_ok', undefined, loc) : t('cmd.card.fail', { reason: r.reason }, loc));
    return;
  }
  if (sub === 'on') {
    const r = await setCardMode(larkAppId, chatId, false);
    if (ds) ds.streamingCardForced = undefined;
    await reply(r.ok ? t(managedReplyMode ? 'cmd.card.reply_on_ok' : 'cmd.card.on_ok', undefined, loc) : t('cmd.card.fail', { reason: r.reason }, loc));
    return;
  }
  if (sub === '' || sub === 'show') {
    if (!ds) {
      await replyNoSession(reply, loc);
      return;
    }
    if (getBot(ds.larkAppId).config.privateCard) {
      const mode = await getChatModeStrict(ds.larkAppId, ds.chatId);
      if (mode !== 'group') {
        await reply(t('cmd.card.private_not_group', undefined, loc));
        return;
      }
      const audience = resolvePrivateCardAudience(ds);
      if (audience.length === 0) {
        await reply(t('cmd.card.private_no_audience', undefined, loc));
        return;
      }
      const r = await postPrivateSnapshotCard(ds, audience);
      if (r.notReady) {
        await reply(t('cmd.card.private_not_ready', undefined, loc));
      } else if (r.sent === 0) {
        await reply(t('cmd.card.private_failed', undefined, loc));
      } else if (r.sent < r.total) {
        await reply(t('cmd.card.private_partial', { sent: r.sent, total: r.total }, loc));
      }
      return;
    }
    if (isSilentMessageListenerSession(ds.session) || privateReplyEnabled(ds.session)) {
      return;
    }
    ds.streamingCardForced = true;
    const posted = await postFreshStreamingCard(ds, deps.sessionReply);
    if (!posted) {
      await reply(t('cmd.card.not_ready', undefined, loc));
    }
    return;
  }

  await reply(t('cmd.card.usage', undefined, loc));
}

/**
 * Handle `/cot` (operator-only). The CoT (thinking process) message twin of
 * `/card`. No private variant — the CoT bubble is a chat-level native message
 * with no ephemeral form. off/on/status work without a live session (they
 * only touch per-chat config); show needs one.
 *
 * off    -> suppress the thinking bubble for this chat (add to noCotChats).
 * on     -> restore it for this chat (remove from noCotChats); hints when the
 *           bot-level master switch (`cotEnabled`) is off, since the bubble
 *           won't appear until that is enabled too.
 * show   -> one-shot peek while the switches are off: force the bubble for the
 *           current turn (rendered immediately with everything accumulated so
 *           far, via the daemon-side thinking cache) or, when idle, the next
 *           turn. Auto-reverts when that turn settles — unlike `/card show`
 *           this is a single peek, not a sticky per-session override, because
 *           the bubble is ephemeral per turn anyway.
 * ''/status -> report the effective state (master switch + this chat).
 */
export async function handleCotCommand(
  rootId: string,
  larkAppId: string,
  chatId: string,
  senderOpenId: string | undefined,
  content: string,
  deps: CommandHandlerDeps,
): Promise<void> {
  const loc = localeForBot(larkAppId);
  const reply = (c: string) => deps.sessionReply(rootId, c, undefined, larkAppId);

  if (!canOperate(larkAppId, chatId, senderOpenId)) {
    await reply(t('cmd.cot.operator_only', undefined, loc));
    return;
  }

  const sub = content.replace(/^\/cot\s*/i, '').trim().toLowerCase();
  // /cot controls all enabled process destinations for the effective reply mode.
  const masterOn = (() => {
    try {
      const cfg = getBot(larkAppId).config;
      const ds = deps.activeSessions.get(commandSessionKey(deps, rootId, larkAppId));
      const unified = ds?.currentTurnId ? replyCardModeFor(ds) !== 'legacy' : cfg.replyCardMode === 'unified';
      return cfg.cotEnabled !== false || (unified && cfg.replyCardNativeCot === true);
    } catch { return false; }
  })();

  if (sub === 'off') {
    const r = await setCotMode(larkAppId, chatId, true);
    await reply(r.ok ? t('cmd.cot.off_ok', undefined, loc) : t('cmd.cot.fail', { reason: r.reason }, loc));
    return;
  }
  if (sub === 'on') {
    const r = await setCotMode(larkAppId, chatId, false);
    if (!r.ok) {
      await reply(t('cmd.cot.fail', { reason: r.reason }, loc));
      return;
    }
    await reply(masterOn ? t('cmd.cot.on_ok', undefined, loc) : t('cmd.cot.on_master_off', undefined, loc));
    return;
  }
  if (/^thinking(?:\s|$)/.test(sub)) {
    const arg = sub.slice('thinking'.length).trim();
    if (arg === 'off' || arg === 'on') {
      // Bot-wide config write: apply the same strict admin gate as /botconfig
      // (reject open-mode bots and non-allowlisted callers).
      let bot;
      try { bot = getBot(larkAppId); } catch { await reply(t('cmd.config.no_bot', undefined, loc)); return; }
      const admins = bot.resolvedAllowedUsers ?? [];
      if (admins.length === 0) { await reply(t('cmd.config.no_owner', undefined, loc)); return; }
      if (!senderOpenId || !admins.includes(senderOpenId)) { await reply(t('cmd.config.not_admin', undefined, loc)); return; }
      const show = arg === 'on';
      const r = await updateBotCardPrefs(larkAppId, { cotShowThinking: show });
      if (!r.ok) {
        await reply(t('cmd.cot.fail', { reason: r.reason }, loc));
        return;
      }
      await reply(t(show ? 'cmd.cot.thinking_on_ok' : 'cmd.cot.thinking_off_ok', undefined, loc));
      return;
    }
    if (arg === '' || arg === 'status') {
      const showThinking = (() => {
        try { return getBot(larkAppId).config.cotShowThinking !== false; } catch { return true; }
      })();
      await reply(t(showThinking ? 'cmd.cot.thinking_status_on' : 'cmd.cot.thinking_status_off', undefined, loc));
      return;
    }
    await reply(t('cmd.cot.usage', undefined, loc));
    return;
  }
  if (sub === 'show') {
    const ds = deps.activeSessions.get(commandSessionKey(deps, rootId, larkAppId));
    if (!ds) {
      await replyNoSession(reply, loc);
      return;
    }
    ds.cotForced = true;
    if (ds.lastThinkingUpdate) {
      if (replyCardModeFor(ds, ds.lastThinkingUpdate.turnId) !== 'legacy') {
        const update = ds.lastThinkingUpdate;
        const cfg = getBot(larkAppId).config;
        await updateTurnReplyCard(ds, update.turnId, {
          kind: 'tools', tools: publicReplyCardTools(update.entries, cfg.thinkingCardToolResult !== false),
          activity: publicReplyCardActivity(
            update.entries,
            cfg.cotShowThinking !== false,
            !ds.session.adoptedFrom && !ds.initConfig?.adoptMode,
          ),
        }, (body, type, uuid, beforeWrite) => deps.sessionReply(rootId, body, type, larkAppId, update.turnId, { uuid, beforeWrite }),
        { dispatchAttempt: update.dispatchAttempt, forceVisible: true });
        updateReplyCardNativeThinking(ds, update);
        return;
      }
      // Turn in flight with thinking already accumulated — render right away
      // (the worker only emits on NEW entries, so waiting could miss a turn
      // whose thinking phase is over).
      const shown = handleCotThinkingUpdate(ds, { type: 'thinking_update', ...ds.lastThinkingUpdate });
      await reply(t(shown ? 'cmd.cot.show_now' : 'cmd.cot.show_armed', undefined, loc));
    } else {
      await reply(t('cmd.cot.show_armed', undefined, loc));
    }
    return;
  }
  if (sub === '' || sub === 'status') {
    const { chatOff, showThinking } = (() => {
      try {
        const cfg = getBot(larkAppId).config;
        return { chatOff: !!cfg.noCotChats?.includes(chatId), showThinking: cfg.cotShowThinking !== false };
      } catch {
        return { chatOff: false, showThinking: true };
      }
    })();
    const status = !masterOn
      ? t('cmd.cot.status_master_off', undefined, loc)
      : chatOff
        ? t('cmd.cot.status_chat_off', undefined, loc)
        : t('cmd.cot.status_on', undefined, loc);
    await reply(showThinking ? status : `${status}${t('cmd.cot.status_thinking_hidden_suffix', undefined, loc)}`);
    return;
  }

  await reply(t('cmd.cot.usage', undefined, loc));
}

/**
 * Handle `/term` (operator-only) — the slash-command twin of the "🔑 获取操作链接"
 * card button. Privately hands the operator a writable (token-bearing) terminal
 * card: an in-chat visible-to-you ephemeral card in plain groups, auto-falling back
 * to a DM in topic / p2p chats. The link rides only that private channel — never the
 * group. Gated identically to /card (`canOperate`), and strictly needs a live
 * session whose terminal is up. Routed for both the new-topic path (daemon.ts) and
 * the existing-session switch below.
 */
export async function handleTermLinkCommand(
  rootId: string,
  larkAppId: string,
  chatId: string,
  senderOpenId: string | undefined,
  _content: string,
  deps: CommandHandlerDeps,
): Promise<void> {
  const loc = localeForBot(larkAppId);
  const reply = (c: string) => deps.sessionReply(rootId, c, undefined, larkAppId);

  // /term is an operator command that hands out a *writable* terminal link — gate
  // on canOperate (same model as other daemon commands). senderOpenId must be
  // present: open-mode canOperate passes even an undefined sender, but the writable
  // card is delivered privately to that exact open_id.
  if (!senderOpenId || !canOperate(larkAppId, chatId, senderOpenId)) {
    await reply(t('cmd.term.operator_only', undefined, loc));
    return;
  }

  const ds = deps.activeSessions.get(commandSessionKey(deps, rootId, larkAppId));
  if (!ds) {
    await reply(t('cmd.term.no_session', undefined, loc));
    return;
  }

  const channel = await deliverWritableTerminalCardTo(ds, senderOpenId);
  if (channel === 'unsupported') {
    await reply(t('cmd.term.unsupported', undefined, loc));
  } else if (channel === 'not_ready') {
    await reply(t('cmd.term.not_ready', undefined, loc));
  } else if (channel === 'failed') {
    await reply(t('cmd.term.failed', undefined, loc));
  } else if (channel === 'dm') {
    // The card landed in DM (topic / p2p) — nothing showed in the topic, so drop a
    // visible breadcrumb pointing the owner at their DM. (No token, safe to show.)
    await reply(t('cmd.term.sent_dm', undefined, loc));
  }
  // channel === 'ephemeral': the visible-to-you card IS the response; no extra msg.
}

/** Format a SafeInsightReport into a compact owner-facing summary for the
 *  `/insight` command. Spans are never rendered here — the dashboard Insight tab
 *  owns span detail; the chat card stays a one-glance summary (aggregate + the
 *  severity-sorted rule suggestions, top first). */
function formatInsightCard(report: SafeInsightReport, loc: Locale): string {
  if (report.status === 'unsupported_cli') return t('cmd.insight.unsupported', undefined, loc);
  if (report.status === 'transcript_missing') return t('cmd.insight.no_transcript', undefined, loc);
  if (report.status !== 'ok') return t('cmd.insight.parse_error', undefined, loc);
  const a = report.agg;
  if (a.totalSpans === 0) return t('cmd.insight.no_spans', undefined, loc);
  const icon = (s: string) => (s === 'bad' ? '🔴' : s === 'warn' ? '🟡' : 'ℹ️');
  const header = t('cmd.insight.header', undefined, loc);
  const lines: string[] = [report.meta.asOf ? `${header} · ${report.meta.asOf}` : header];
  lines.push(t('cmd.insight.metrics_line', {
    total: String(a.totalSpans),
    failed: String(a.failedSpans),
    slow: String(a.slowSpans),
    rw: a.readWriteRatio === null ? '—' : String(a.readWriteRatio),
    compactions: String(a.compactions),
  }, loc));
  lines.push('', `${t('cmd.insight.suggestions_label', undefined, loc)}:`);
  for (const s of report.suggestions) {
    lines.push(`${icon(s.severity)} ${s.title} — ${s.action}`);
    if (s.evidence.length) lines.push(`   · ${s.evidence.join('；')}`);
  }
  return lines.join('\n');
}

/**
 * 命令守卫的统一回复。handleCommand 里 23 处「当前没有活跃会话」、9 处「会话正在
 * relay/adopt 搬迁」的拒绝回复原先逐处手写 `t('cmd.…')`，这里单点收口；
 * 守卫本身（`if (!ds)` / `if (isSessionTransferring(ds))` / 复杂的搬迁复查条件）刻意仍留在
 * 调用点：`ds` 的类型收窄、break/return 的控制流、各 case 里守卫的先后顺序都不能被抽走；
 * 而且搬迁判断必须保持同步——包进 async helper 会在「未被拦」的正常路径上多出一个
 * microtask 让出点，使「检查 → 动作」之间的竞态窗口变大。所以 helper 只收口回复文案，
 * 且直接返回底层 sessionReply 的 promise（await 的让出次数与原先逐字相同）。
 *
 * `send` 只是「把一段文本发到当前锚点」的闭包，形状与各处的 `reply` / `sessionReply`
 * 绑定一致，不引入新的回复通道。
 */
type GuardReply = (content: string) => Promise<unknown>;

/** 「当前没有活跃会话」。`key` 可换成命令专属的文案键（retry / relay / fork 各有一条）。 */
function replyNoSession(send: GuardReply, loc: Locale, key: string = 'cmd.no_active_session'): Promise<unknown> {
  return send(t(key, undefined, loc));
}

/** 「会话正在搬迁（/relay、/adopt 进行中），暂不能操作」。 */
function replyTransferInProgress(send: GuardReply, loc: Locale): Promise<unknown> {
  return send(t('cmd.session.transfer_in_progress', undefined, loc));
}

/** 「恢复会话」结果 → 回复文案；`/adopt <id>` 与 `/resume` 共用，失败口径与卡片按钮一致。 */
function resumeResultMessage(
  result: Awaited<ReturnType<typeof resumeSession>>,
  loc: Locale,
  useBotNoticePolicy = false,
): string | undefined {
  if (result.ok) {
    const cliName = sessionCliDisplayName(result.ds);
    const resultLoc = localeForBot(result.ds.larkAppId);
    const botCfg = getBot(result.ds.larkAppId)?.config;
    return resumeSuccessMessage(
      result, cliName, resultLoc, dshRuntimeForSession(result.ds),
      resumeProbeEnvForSession(result.ds, botCfg),
      getSessionWorkingDir(result.ds),
      useBotNoticePolicy && botCfg?.suppressResumeSuccessNotice === true,
    );
  }
  switch (result.error) {
    case 'not_closed': return t('card.action.resume_not_closed', undefined, loc);
    case 'anchor_occupied': {
      const detail = result.activeSessionId
        ? t('card.action.resume_anchor_holder', { short: result.activeSessionId.substring(0, 8) }, loc)
        : '';
      return t('card.action.resume_anchor_occupied', { detail }, loc);
    }
    case 'adopt_unsupported': return t('card.action.resume_adopt_unsupported', undefined, loc);
    case 'deferred_unmaterialized': return t('card.action.resume_deferred_unmaterialized', undefined, loc);
    case 'resume_cancelled': return t('card.action.resume_cancelled', undefined, loc);
    case 'workspace_retired': return t('card.action.resume_workspace_retired', undefined, loc);
    case 'legacy_tmates_retirement': return `⚠️ ${legacyTMatesResidualClause()}`;
    case 'resume_start_failed': return t('card.action.resume_start_failed', undefined, loc);
    case 'resume_reconciliation_required': return t('card.action.resume_reconciliation_required', undefined, loc);
    default: return t('cmd.adopt.resume_not_found', undefined, loc);
  }
}

/** Restore first (remote providers may already have started), then enforce the
 * current lane. A rejected restoration is closed before any success notice. */
async function resumeSessionWithReadOnlyFence(
  sessionId: string,
  activeSessions: Map<string, DaemonSession>,
  deps: CommandHandlerDeps,
): Promise<Awaited<ReturnType<typeof resumeSession>>> {
  const result = await resumeSession(sessionId, activeSessions);
  if (!result.ok || !deps.revalidateReadOnly) return result;
  const rejection = deps.revalidateReadOnly(result.ds);
  if (!rejection) return result;
  const closeResult = await closeWorkerPoolSession(sessionId);
  if (!closeResult.ok) {
    logger.warn(`[${sessionId.substring(0, 8)}] readonly resume rollback failed after ${rejection}: ${closeResult.error}`);
  }
  return { ok: false, error: 'resume_reconciliation_required' };
}

/** principal lane 的影子车道行：可见锚点与源会话相同，但路由身份是虚拟车道锚点。
 *  /resume 走普通锚点恢复，既不会水合车道授权也不会设 runtimeRoutingAnchor，不能用于这类行。 */
function isPrincipalLaneShadowRow(s: import('../types.js').Session): boolean {
  return principalLaneRoutingAnchorId(s) !== storedSessionAnchorId(s);
}

/** `/resume` 不带参数时的目标：本锚点（话题根 / 群）下最近关闭、**真有过对话**的会话。
 *  命令预建的空壳（`/help` 之类）关闭后也是 closed 行；`cliId` / `cliLaunchSnapshot` 不能当证据——
 *  codex 实例池建行时就盖 `cliId`，`/cli` 选择也会写 snapshot。只认对话历史（与 `/cli` 的
 *  history 判定同口径）。 */
function latestClosedSessionAt(anchor: string): import('../types.js').Session | undefined {
  return sessionStore.listSessions()
    .filter(s => s.status === 'closed'
      && storedRuntimeSessionAnchorId(s) === anchor
      && !isPrincipalLaneShadowRow(s)
      && !!(s.cliSessionId || s.lastCliInput || s.lastUserPrompt))
    .sort((a, b) => Date.parse(b.closedAt ?? b.createdAt) - Date.parse(a.closedAt ?? a.createdAt))[0];
}

/** `/rewind <n>` 预览过的目标（按 botmux sessionId）。确认是另一条命令：没有这份
 *  记录时，`/rewind <n> confirm` 会按「此刻」的第 n 轮执行——预览后新来一轮就会多删
 *  一轮。确认时要求序号与目标身份（uuid）都与预览一致，否则重新预览。 */
const pendingRewindPreviews = new Map<string, { index: number; target: RewindCheckpoint }>();

/** Test isolation hook. */
export function resetPendingRewindPreviewsForTest(): void {
  pendingRewindPreviews.clear();
}

// A topic reset replaces a Botmux session, not just the ACP process. Check again
// inside the anchor lock after building the old session's recovery card.
const onlyLoopsResetInFlight = new WeakMap<DaemonSession, symbol>();

function onlyLoopsResetHasUnsupportedP2pTopic(ds: DaemonSession): boolean {
  if (ds.chatType !== 'p2p') return false;
  // Closing a fork child removes its force-topic marker. A replacement cannot
  // restore that routing state yet, so fail closed before touching the worker.
  // Plain /t topics keep their marker across close, but use the same conservative
  // boundary until reset explicitly preserves this durable routing contract.
  return !!ds.session.forkedFrom
    || isP2pForceTopicRoot(ds.larkAppId, sessionAnchorId(ds), ds.chatId);
}

function canResetOnlyLoops(ds: DaemonSession): boolean {
  const phase = deriveSessionPhase(ds);
  return (phase === 'ready' || phase === 'running' || phase === 'dormant')
    && !onlyLoopsResetInFlight.has(ds)
    && !onlyLoopsResetHasUnsupportedP2pTopic(ds)
    && !ds.pendingRepo && !ds.worktreeCreating && !ds.pendingRepoCommitInFlight
    && !ds.adoptedFrom && !ds.session.adoptedFrom && !ds.initConfig?.adoptMode
    && !ds.session.dispatchLaunchSpec && !ds.session.headless && !ds.session.assistantOwnerOpenId
    && !ds.session.principalLane && !isRemoteBackendSession(ds)
    && !isSessionRestartInFlight(ds) && !isSessionEffortChangeInFlight(ds)
    && sessionAcceptsDirectCommand(ds);
}

function canOperateForCommandMessage(larkAppId: string, chatId: string | undefined, message: LarkMessage): boolean {
  // external roster 只能走 bot 专用 operate；真人/卡片 union 即使与外部条目相同，
  // 也只能走通用 canOperate，不能借手填 union 变成 operator。
  return message.senderType === 'app' || message.senderType === 'bot'
    ? canOperateBotSender(larkAppId, chatId, message.senderId, message.senderUnionId, message.senderAppId)
    : canOperate(larkAppId, chatId, message.senderId, message.senderUnionId);
}

/** Re-run the exact `/repo` route authority when a pending text selection commits.
 * The pending-owner exception is limited to the confirmation-form generation;
 * trusted bot/sibling and human membership legs reuse the ingress-narrowed
 * operate context instead of being re-derived into a narrower human decision. */
export function canRunPendingRepoSelection(
  ds: DaemonSession,
  message: LarkMessage,
  operateContext?: ScheduleOperateContext,
): boolean {
  const actorOpenId = operateContext?.openId ?? message.senderId;
  if (ds.session.status === 'active' && ds.pendingRepo
    && ds.session.pendingRepoSetup?.requiresConfirmation === true
    && !!actorOpenId && actorOpenId === ds.session.ownerOpenId) return true;
  const larkStampedBot = message.senderType === 'app' || message.senderType === 'bot';
  const botSender = operateContext?.botSender
    ?? (larkStampedBot || isKnownPeerBot(config.session.dataDir, ds.larkAppId, message.senderId));
  const trustedUnion = operateContext
    ? operateContext.trustUnionId
    : botSender ? message.senderUnionId : undefined;
  const senderAppId = operateContext
    ? operateContext.trustAppId
    : larkStampedBot ? message.senderAppId : undefined;
  return canRunDaemonCommand(
    ds.larkAppId, ds.chatId, actorOpenId, trustedUnion, '/repo', message.senderUnionId,
    ds.chatType, botSender, larkStampedBot, senderAppId,
  );
}

/** The existing exact confirmation retirement/receipt path is also used before
 * receiver birth admission. A retired input never authorizes a new actor or run. */
export async function reconcileRetiredEffortTaskInput(
  ds: DaemonSession, rootId: string, message: LarkMessage, deps: CommandHandlerDeps, larkAppId: string, nativeAudit?: { original: string; observed: string },
): Promise<boolean> {
  const replay = deps.effortTaskReplay;
  const cliId = ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId;
  const confirmation = replay && findEffortTaskConfirmation(ds.session, message.messageId);
  const command = parseEffortTaskCommand(message.content, cliId);
  const senderChanged = confirmation?.senderIdentityHash
    ? confirmation.senderIdentityHash !== effortTaskSenderFingerprint(message)
    : nativeAudit !== undefined && nativeAudit.original !== nativeAudit.observed;
  if (!replay || !confirmation || (!command?.task && confirmation.terminal !== 'ignored' && !senderChanged)) return false;
  const worker = ds.worker, workerGeneration = ds.workerGeneration;
  const generation = ds.session.workerGeneration, nativeId = ds.session.cliSessionId, sessionId = ds.session.sessionId;
  const committed = ds.session.durablePrimaryInputCommits?.some(proof => proof.turnId === message.messageId);
  const current = () => deps.activeSessions.get(commandSessionKey(deps, rootId, larkAppId)) === ds
    && ds.session.sessionId === sessionId && ds.worker === worker && ds.workerGeneration === workerGeneration
    && ds.session.workerGeneration === generation
    && (((cliId === 'atomcode' || cliId === 'qodercli' || cliId === 'onlyloops') && nativeId === undefined) || ds.session.cliSessionId === nativeId)
    && ds.session.status === 'active';
  if (confirmation.terminal && confirmation.inputHash === replay.inputHash) {
    try { await replay.checkpoint(ds.session, current); }
    catch { replay.retry('terminal effort task checkpoint is not yet durable'); return true; }
    if (confirmation.terminal === 'admitted') replay.complete();
    return true;
  }
  if (confirmation.inputHash === replay.inputHash && confirmation.effort === command?.effort
    && (committed || (confirmation.cliId === cliId
      && (!((cliId === 'atomcode' || cliId === 'qodercli' || cliId === 'onlyloops') && confirmation.nativeId === undefined) && confirmation.nativeId === nativeId)
      && confirmation.workerGeneration === workerGeneration && confirmation.sessionWorkerGeneration === generation))) return false;
  const auditedSenderFlip = recordEffortTaskSenderFlip(confirmation, message, nativeAudit);
  if (auditedSenderFlip) logger.warn(`[${larkAppId}] retired effort sender flip ${message.messageId}: ${JSON.stringify(confirmation.senderFlipAudit)}`);
  try {
    confirmation.terminal = 'ignored';
    sessionStore.updateSession(ds.session);
    await replay.checkpoint(ds.session, current);
  } catch { replay.retry('retired effort task checkpoint is not yet durable'); return true; }
  await deps.sessionReply(rootId, t('cmd.effort.task_not_submitted', { task: command?.task ?? '' }, localeForBot(larkAppId)));
  return true;
}

type QueuedFork = {
  rootId: string;
  message: LarkMessage;
  deps: CommandHandlerDeps;
  nativeSessionId: string | undefined;
  attempt: number;
  replyTarget?: Extract<FrozenSessionReplyTarget, { mode: 'thread' }>;
};

const queuedForks = new WeakMap<DaemonSession, {
  requests: Map<string, QueuedFork>;
  draining: boolean;
  wakeRequested: boolean;
  startingTopicRoot?: string;
}>();
const startingForkTopicRoots = new WeakMap<DaemonSession, Set<string>>();

export function isPendingForkTopic(ds: DaemonSession, topicRoot: string): boolean {
  const queue = queuedForks.get(ds);
  return startingForkTopicRoots.get(ds)?.has(topicRoot) === true
    || queue?.startingTopicRoot === topicRoot || queue?.requests.get(topicRoot)?.replyTarget?.rootMessageId === topicRoot;
}

function enqueueFork(ds: DaemonSession, request: QueuedFork): boolean {
  let queue = queuedForks.get(ds);
  if (!queue) {
    queue = { requests: new Map(), draining: false, wakeRequested: false };
    queuedForks.set(ds, queue);
  }
  const id = request.message.messageId;
  if (queue.requests.has(id)) return false;
  queue.requests.set(id, request);
  return true;
}

/** Only covers in-flight admissions finishing session registration and fast routing.
 * A stuck turn must not hold this best-effort cleanup — and every newer admission
 * for the same bot — hostage; acquisition failure preserves the group instead. */
const FORK_GROUP_CLEANUP_ACQUIRE_TIMEOUT_MS = 5_000;

async function cleanupFailedForkGroup(
  appId: string, chatId: string, pinned: boolean, activeSessions: Map<string, DaemonSession>,
): Promise<'disbanded' | 'empty' | 'unverified'> {
  // As in /dismiss, drain admissions before checking both the local runtime
  // and the durable inventory. A fork may throw after minting its child row.
  const outcome = await tryWithBotTurnMutation(appId, FORK_GROUP_CLEANUP_ACQUIRE_TIMEOUT_MS, async () => {
    if (coordinationModeIsPrimary()) {
      logger.warn(`[fork] Durable-primary inventory is outside the local deletion fence for ${chatId}`);
      return 'unverified';
    }
    const { disbandChat, probeChatGone, probeChatRetained } = await import('../services/groups-store.js');
    let guard: ReturnType<typeof acquireChatDeletionGuardSync>;
    try {
      guard = acquireChatDeletionGuardSync(config.session.dataDir, chatId, () => {
        if ([...activeSessions.values()].some(ds => ds.chatId === chatId)) return false;
        return sessionStore.findActiveSessionsByChatStrict(chatId).length === 0;
      });
    } catch (error) {
      logger.warn(`[fork] Cannot verify sessions in new group ${chatId}: ${String(error)}`);
      return 'unverified';
    }
    if (!guard) return 'unverified';

    let disbanded = false;
    try {
      const result = await disbandChat(appId, chatId);
      disbanded = result.ok;
      if (!result.ok) logger.warn(`[fork] Cannot disband group ${chatId}: ${result.error}`);
    } catch (error) {
      logger.warn(`[fork] Cannot disband group ${chatId}: ${String(error)}`);
    }
    let retained = false;
    if (!disbanded) {
      // A missing ACK is not proof of failure: the delete may have committed.
      // Reopen creation only on positive proof that the chat still exists.
      try {
        const gone = await probeChatGone(appId, chatId);
        if (gone === 'disbanded') {
          disbanded = true;
          logger.info(`[fork] Group ${chatId} deletion confirmed by read-back after an uncertain reply`);
        } else {
          retained = gone === 'bot_removed' || await probeChatRetained(appId, chatId) === true;
        }
      } catch (error) {
        logger.warn(`[fork] Cannot verify retained group ${chatId}: ${String(error)}`);
      }
      if (!disbanded && !retained) return 'unverified';
    }
    if (disbanded) {
      // Keep a tombstone so a creator queued behind the fence cannot recreate a
      // row after Lark confirms deletion. Completion is bookkeeping only: the
      // pending marker already fails closed if this write fails.
      try { guard.complete(); }
      catch (error) { logger.warn(`[fork] Cannot finalize deletion marker for ${chatId}: ${String(error)}`); }
    } else {
      // Reopen creation only after read-back proves the group was retained. If
      // marker ownership cannot be proven, keep the fence and report unverified.
      try { guard.abort(); }
      catch (error) {
        logger.warn(`[fork] Cannot release deletion marker for ${chatId}: ${String(error)}`);
        return 'unverified';
      }
    }
    // A retained group keeps its reply policy: even an expected-mode value
    // cannot distinguish our pin from an administrator's later ABA rewrite.
    if (disbanded && pinned) {
      try {
        const result = await clearChatReplyMode(appId, chatId, 'chat-topic');
        if (!result.ok) logger.warn(`[fork] Cannot unpin group ${chatId}: ${result.reason}`);
      } catch (error) {
        logger.warn(`[fork] Cannot unpin group ${chatId}: ${String(error)}`);
      }
    }
    return disbanded ? 'disbanded' : 'empty';
  });
  if (!outcome.acquired) {
    logger.warn(`[fork] Cannot quiesce admissions for new group ${chatId}: ${outcome.reason}`);
    return 'unverified';
  }
  return outcome.value;
}

async function checkForkSourceMessage(appId: string, messageId: string): Promise<'source_withdrawn' | 'source_check_failed' | undefined> {
  try {
    await assertSendTopicsAvailable(appId, [messageId],
      (app, id) => getMessageDetail(app, id, { userCardContent: false, signal: AbortSignal.timeout(10_000) }), 'stop');
  } catch (err) {
    return err instanceof TopicSendError && err.code === 'TOPIC_SEND_BLOCKED' ? 'source_withdrawn' : 'source_check_failed';
  }
}

async function notifyQueuedFork(ds: DaemonSession, request: QueuedFork, text: string): Promise<void> {
  const appId = ds.larkAppId;
  try {
    await request.deps.sessionReply(request.rootId, text, 'text', appId, request.message.messageId,
      request.replyTarget ? { replyTarget: request.replyTarget } : undefined);
  } catch (error) {
    // State settlement must not depend on a best-effort Lark notice. In
    // particular, one failed cancellation must not strand later queue entries.
    logger.warn(`[${ds.session.sessionId.substring(0, 8)}] queued /fork notice failed: ${String(error)}`);
  }
}

/** Close/replacement owns the old queue, not the successor's future idle edge.
 * Clear synchronously before notifying so a reused DaemonSession cannot revive it. */
export async function cancelQueuedForks(ds: DaemonSession, reason: 'source_changed' = 'source_changed'): Promise<void> {
  startingForkTopicRoots.delete(ds);
  const queue = queuedForks.get(ds);
  if (!queue) return;
  const requests = [...queue.requests.values()];
  queue.requests.clear();
  queue.startingTopicRoot = undefined;
  queuedForks.delete(ds);
  for (const request of requests) {
    await notifyQueuedFork(ds, request, t(`cmd.fork.${reason}`, undefined, localeForBot(ds.larkAppId)));
  }
}

/** Called at the source's idle or exact turn-terminal edge. */
export async function drainQueuedForks(
  ds: DaemonSession,
  withAdmission: (run: () => Promise<void>) => Promise<void> = run => run(),
): Promise<void> {
  const queue = queuedForks.get(ds);
  if (!queue) return;
  if (queue.draining) {
    queue.wakeRequested = true;
    return;
  }
  queue.draining = true;
  try {
    const { isForkSourceBusy } = await import('./worker-pool.js');
    const drain = async () => {
      for (const [id, request] of queue.requests) {
        const { rootId, message, deps, nativeSessionId, replyTarget } = request;
        const appId = ds.larkAppId;
        const sourceSession = ds.session;
        const sourceIsCurrent = () => queuedForks.get(ds) === queue
          && ds.session === sourceSession && ds.session.status === 'active'
          && deps.activeSessions.get(commandSessionKey(deps, rootId, appId)) === ds;
        if (!sourceIsCurrent()) { queue.requests.delete(id); continue; }
        if (isForkSourceBusy(ds)) return;
        const unavailable = await checkForkSourceMessage(appId, id);
        // Cancellation/replacement owns the await window too. In particular a
        // reused DaemonSession with the same native id must not revive this turn.
        if (!sourceIsCurrent()) { queue.requests.delete(id); continue; }
        if (unavailable) {
          queue.requests.delete(id);
          if (unavailable === 'source_check_failed') {
            await notifyQueuedFork(ds, request, t('cmd.fork.source_check_failed', undefined, localeForBot(appId)));
          }
          continue;
        }
        if (!sourceIsCurrent()) { queue.requests.delete(id); continue; }
        if (isForkSourceBusy(ds)) return;
        if (nativeSessionId && nativeSessionId !== ds.session.cliSessionId) {
          queue.requests.delete(id);
          await notifyQueuedFork(ds, request, t('cmd.fork.source_changed', undefined, localeForBot(appId)));
          continue;
        }
        // Authorization is live execution state, not an admission-time souvenir.
        // Check after the provider await so revocation during that window wins.
        let authorized = false;
        try { authorized = deps.canRunQueuedFork?.(ds, message) === true; }
        catch (error) { logger.warn(`[${ds.session.sessionId.substring(0, 8)}] queued /fork authorization failed: ${String(error)}`); }
        if (!authorized) {
          queue.requests.delete(id);
          await notifyQueuedFork(ds, request, t('daemon.cmd_allowed_users_only', { cmd: '/fork' }, localeForBot(appId)));
          continue;
        }
        if (!sourceIsCurrent()) { queue.requests.delete(id); continue; }
        queue.startingTopicRoot = replyTarget?.rootMessageId;
        queue.requests.delete(id);
        try {
          await handleCommand('/fork', rootId, message, deps, appId, request);
        } finally {
          queue.startingTopicRoot = undefined;
        }
        // The source can become busy while the topic is being prepared. Only
        // another readiness edge may retry a request put back by that race.
        if (queue.requests.has(id)) return;
      }
    };
    do {
      queue.wakeRequested = false;
      await withAdmission(drain);
    } while (queue.wakeRequested && queue.requests.size > 0);
  } finally {
    queue.draining = false;
    if (queue.requests.size === 0 && queuedForks.get(ds) === queue) queuedForks.delete(ds);
  }
}

export type SlashGroupCreationResult = GroupCreateCardResult;

function diagnosticGroupHint(
  key: string, params: Record<string, string>, field: 'error' | 'reason', loc?: Locale,
  ...literalPaths: Array<string | undefined>
): GroupReceiptHint {
  return scrub => t(key, { ...params, [field]: scrub(params[field]!, ...literalPaths) }, loc);
}

export function slashGroupReceiptText(
  result: SlashGroupCreationResult,
  loc?: Locale,
  scrub: GroupReceiptScrubber = text => text,
): string {
  if (!result.ok) return t('cmd.group.failed', { error: scrub(result.error, ...result.errorPaths ?? []) }, loc);
  if (result.reservationFailedReason) {
    return t('cmd.group.reservation_failed', {
      name: result.name,
      reason: scrub(result.reservationFailedReason, result.workingDir, ...result.errorPaths ?? []),
      link: result.link,
    }, loc);
  }
  const extraLines = [
    ...(result.workingDir
      ? [t('card.group_create.done_dir', { dir: scrub(result.workingDir, result.workingDir) }, loc)]
      : []),
    ...(result.branch ? [t('card.group_create.done_branch', { branch: result.branch }, loc)] : []),
    ...renderGroupReceiptHints(result.hints, scrub),
  ];
  const hints = extraLines.length > 0 ? '\n' + extraLines.join('\n') : '';
  return t(result.started ? 'cmd.group.started' : 'cmd.group.created', {
    name: result.name,
    link: result.link,
    hints,
  }, loc);
}

async function replyGroupCardOrText(
  sessionReply: CommandHandlerDeps['sessionReply'],
  rootId: string,
  cardJson: string,
  fallbackText: string,
  logTag: string,
): Promise<void> {
  try {
    await sessionReply(rootId, cardJson, 'interactive');
  } catch (err) {
    logger.warn(`[${logTag}] /group card reply failed, falling back to text: ${err instanceof Error ? err.message : String(err)}`);
    await sessionReply(rootId, fallbackText);
  }
}

interface PreparedGroupWorkingDir {
  workingDir?: string;
  repository?: string;
  branch?: string;
  createdWorktree?: { path: string; reused?: true };
}

async function validateGroupDirAndBranch(
  groupArgs: Pick<GroupCreationArgs, 'workingDir' | 'branch'>,
  opts: { requireDirForBranch: boolean; loc?: Locale },
): Promise<{ ok: true; workingDir?: string } | { ok: false; error: string; path?: string }> {
  let resolvedDir: string | undefined;
  if (groupArgs.workingDir) {
    const validated = validateWorkingDir(groupArgs.workingDir, opts.loc);
    if (!validated.ok) return { ok: false, error: validated.error, path: validated.path };
    resolvedDir = validated.resolvedPath;
  }
  if (groupArgs.branch) {
    if (opts.requireDirForBranch && !resolvedDir) {
      return { ok: false, error: t('card.group_create.repo_required', undefined, opts.loc) };
    }
    if (!(await isValidBranchName(groupArgs.branch))) {
      return { ok: false, error: t('daemon.topic_header_branch_invalid', { arg: groupArgs.branch }, opts.loc) };
    }
  }
  return { ok: true, workingDir: resolvedDir };
}

async function prepareGroupWorkingDir(opts: {
  workingDir?: string;
  branch?: string;
  creatorAppId: string;
  loc?: Locale;
}): Promise<PreparedGroupWorkingDir> {
  const checked = await validateGroupDirAndBranch(opts, { requireDirForBranch: true, loc: opts.loc });
  if (!checked.ok) throw Object.assign(new Error(checked.error), { path: checked.path });
  const resolvedDir = checked.workingDir;
  if (!opts.branch) return { workingDir: resolvedDir };
  const creation = await createRepoWorktree(resolvedDir!, { branch: opts.branch });
  await recordCreatedWorktree(opts.creatorAppId, creation);
  return {
    workingDir: creation.path,
    repository: resolvedDir,
    branch: creation.branch,
    createdWorktree: { path: creation.path, reused: creation.reused },
  };
}

export async function createSlashGroup(opts: {
  creatorAppId: string;
  senderOpenId: string;
  groupArgs: GroupCreationArgs;
  chatMode?: import('../services/groups-store.js').ChatMode;
  larkAppIdsForGroup: string[];
  appIdToName: ReadonlyMap<string, string>;
  loc?: Locale;
  logTag: string;
}): Promise<SlashGroupCreationResult> {
  const { creatorAppId, senderOpenId, groupArgs, larkAppIdsForGroup, appIdToName, loc, logTag } = opts;
  const { roleProfileId } = groupArgs;
  const firstLine = groupArgs.name;
  let baseGroupName: string;
  if (firstLine) {
    baseGroupName = firstLine;
  } else {
    const now = new Date();
    const ts = `${String(now.getMonth() + 1).padStart(2, '0')}/${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    baseGroupName = t('cmd.group.empty_fallback', { ts }, loc);
  }
  const namePrefix = readGlobalConfig().groupNamePrefix;
  const groupName = formatSlashGroupName(baseGroupName, namePrefix);
  // Unnamed groups are AI-titled from their first message, as session
  // groups are. The title needs a one-shot print mode of this bot's CLI
  // and an unsandboxed bot (the call runs on the host); otherwise the
  // placeholder simply stays (same silent degrade).
  const decorations = resolveGroupDecorations(groupArgs);
  const { oneShotTitleAllowed } = await import('../services/session-group-title.js');
  const autoTitle = decorations.autoTitle && oneShotTitleAllowed(getBot(creatorAppId).config);

  let dirSetup: PreparedGroupWorkingDir = {};
  let createdChatId: string | undefined;
  let bindingError: string | undefined;
  let bindingErrorPaths: string[] = [];
  try {
    dirSetup = await prepareGroupWorkingDir({
      workingDir: groupArgs.workingDir,
      branch: groupArgs.branch,
      creatorAppId,
      loc,
    });
    const { createGroupWithBots } = await import('../services/group-creator.js');
    const { registerGroupAutoTitle } = await import('../services/group-auto-title.js');
    // Settles when createGroupWithBots returns or throws, i.e. after its
    // initial avatar; a fast AI title waits on it before re-rendering.
    let settleDecorations!: () => void;
    const decorationsSettled = new Promise<void>(resolve => { settleDecorations = resolve; });
    const result = await createGroupWithBots({
      creatorLarkAppId: creatorAppId,
      larkAppIds: larkAppIdsForGroup,
      name: groupName,
      userOpenIds: [senderOpenId],
      transferOwnerTo: senderOpenId,
      notifyOwnerOpenId: senderOpenId,
      roleProfileId,
      chatMode: opts.chatMode,
      ...((groupArgs.tag || decorations.avatar) ? {
        customization: { tag: groupArgs.tag, avatar: decorations.avatar, userOpenId: senderOpenId },
      } : {}),
      // Register as soon as the chat exists: the invited sender can type
      // in it while invites / owner transfer are still running.
      ...((dirSetup.workingDir || autoTitle) ? {
        onChatCreated: (chatId: string) => {
          createdChatId = chatId;
          if (dirSetup.workingDir) {
            // Auxiliary local state: a lock timeout / disk error must not abort
            // the chat that already exists or drop its link. Degrade to a hint.
            try {
              recordCreatedGroup({
                chatId,
                creatorAppId,
                ownerOpenId: senderOpenId,
                workingDir: dirSetup.workingDir,
                repository: dirSetup.repository,
                branch: dirSetup.branch,
              });
            } catch (e: any) {
              bindingError = e?.message ?? String(e);
              bindingErrorPaths = attachedHostDiagnosticPaths(e);
              logger.warn(`[${logTag}] /group created-groups bind failed for ${chatId}: ${bindingError}`);
            }
          }
          if (autoTitle) registerGroupAutoTitle(creatorAppId, chatId, {
            placeholderName: groupName,
            namePrefix: namePrefix || undefined,
            nameAvatar: decorations.avatar === 'name' || undefined,
          }, decorationsSettled);
        },
      } : {}),
    }).finally(settleDecorations);
    // Prefer the shareable join link (others can click to *join*); fall
    // back to the member-only applink URL when Lark's link API failed.
    const applink = chatAppLink(result.chatId, normalizeBrand(getBot(creatorAppId).config.brand));
    const link = result.shareLink ?? applink;
    // Partial failures are non-fatal — the chat exists; surface them as
    // hints so the user knows whether to expect to be auto-invited.
    const hints: GroupReceiptHint[] = [];
    if (autoTitle) hints.push(t('cmd.group.auto_title_pending', undefined, loc));
    if (bindingError) hints.push(diagnosticGroupHint('card.group_create.binding_failed', { error: bindingError }, 'error', loc, ...bindingErrorPaths, dirSetup.workingDir, dirSetup.repository));
    if (result.customization?.avatarError) hints.push(diagnosticGroupHint('cmd.group.avatar_failed', { reason: result.customization.avatarError }, 'reason', loc, dirSetup.workingDir, dirSetup.repository));
    if (result.customization?.tagError) hints.push(diagnosticGroupHint('cmd.group.tag_failed', { reason: result.customization.tagError }, 'reason', loc, dirSetup.workingDir, dirSetup.repository));
    if (result.invalidUserIds.includes(senderOpenId)) {
      hints.push(t('cmd.group.warn_invite_rejected', undefined, loc));
    } else if (result.transferError) {
      hints.push(diagnosticGroupHint('cmd.group.warn_transfer_failed', { reason: result.transferError }, 'reason', loc, dirSetup.workingDir, dirSetup.repository));
    }
    if (!result.shareLink && result.shareLinkError) {
      logger.warn(`[${logTag}] /group share-link unavailable, using applink: ${result.shareLinkError}`);
      hints.push(t('cmd.group.warn_share_link_failed', undefined, loc));
    }
    const nameOf = (id: string) => appIdToName.get(id) ?? botDisplayName(id);
    const groupBotIds = larkAppIdsForGroup.filter(id => !result.invalidBotIds.includes(id));
    if (groupBotIds.length > 1) {
      hints.push(t('cmd.group.bots_invited', { bots: groupBotIds.map(nameOf).join('、') }, loc));
    }
    if (result.invalidBotIds.length > 0) {
      hints.push(t('cmd.group.warn_bots_rejected', { bots: result.invalidBotIds.map(nameOf).join('、') }, loc));
    }
    if (roleProfileId) {
      if (result.roleProfileBootstrapError) {
        hints.push(diagnosticGroupHint('cmd.group.role_profile_bootstrap_failed', { profile: roleProfileId, reason: result.roleProfileBootstrapError ?? 'unknown' }, 'reason', loc, dirSetup.workingDir, dirSetup.repository));
      } else {
        hints.push(t('cmd.group.role_profile_bootstrap_sent', { profile: roleProfileId }, loc));
      }
    }
    logger.info(`[${logTag}] /group created chat=${result.chatId} name="${groupName}" bots=[${larkAppIdsForGroup.join(',')}] invitee=${senderOpenId} autoTitle=${autoTitle} avatar=${decorations.avatar ?? '-'} dir=${dirSetup.workingDir ?? '-'}`);
    return { ok: true, name: groupName, link, workingDir: dirSetup.workingDir, branch: dirSetup.branch, hints };
  } catch (err: any) {
    if (!createdChatId && dirSetup.createdWorktree && !dirSetup.createdWorktree.reused && dirSetup.repository) {
      removeRepoWorktree(dirSetup.repository, dirSetup.createdWorktree.path).catch(() => {});
    }
    logger.error(`[${logTag}] /group failed: ${err?.message ?? err}`);
    return { ok: false, error: err?.message ?? String(err), errorPaths: [groupArgs.workingDir, dirSetup.workingDir, dirSetup.repository, ...attachedHostDiagnosticPaths(err)] };
  }
}

const QODER_PERMISSION_MODES: readonly import('../services/qoder-acp.js').QoderAcpModeId[] = [
  'default', 'acceptEdits', 'auto', 'dontAsk', 'yolo',
];

function normalizeQoderModeInput(raw: string): import('../services/qoder-acp.js').QoderAcpModeId | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if ((QODER_PERMISSION_MODES as readonly string[]).includes(trimmed)) {
    return trimmed as import('../services/qoder-acp.js').QoderAcpModeId;
  }
  const normalized = trimmed.toLowerCase().replace(/[\s-]+/g, '_');
  switch (normalized) {
    case 'default': return 'default';
    case 'acceptedits':
    case 'accept_edits': return 'acceptEdits';
    case 'auto': return 'auto';
    case 'dontask':
    case 'dont_ask': return 'dontAsk';
    case 'yolo':
    case 'bypass_permissions':
    case 'bypasspermissions': return 'yolo';
    default: return undefined;
  }
}

function docWatchReceipt(sub: DocSubscription, inSession: boolean, rebound: boolean): string {
  if (inSession) return rebound ? 'cmd.watch.started_moved' : 'cmd.watch.started';
  if (isDefaultChatWatch(sub)) return 'cmd.watch.started_group';
  return isDocNativeWatchSubscription(sub) ? 'cmd.watch.started_lazy' : 'cmd.watch.started_kept';
}

export async function handleCommand(
  cmd: string,
  rootId: string,
  message: LarkMessage,
  deps: CommandHandlerDeps,
  larkAppId?: string,
  queuedFork?: Pick<QueuedFork, 'attempt' | 'nativeSessionId'>,
  scheduleOperateContext?: ScheduleOperateContext,
): Promise<void> {
  const { activeSessions, getActiveCount, lastRepoScan } = deps;
  // Command replies carry the triggering messageId as the turnId so a shared
  // (chat-scope) session triggered from inside a Lark thread anchors them into
  // that thread (resolveSessionReplyTarget turnId gate) instead of leaking a
  // plain top-level message.
  let replyAttemptFailed = false;
  const sessionReplyWithOptions = async (rid: string, content: string, msgType: string | undefined, opts?: WorkerSessionReplyOptions) => {
    try {
      const result = opts
        ? await deps.sessionReply(rid, content, msgType, larkAppId, message.messageId, opts)
        : await deps.sessionReply(rid, content, msgType, larkAppId, message.messageId);
      replyAttemptFailed = false;
      return result;
    } catch (replyErr) {
      replyAttemptFailed = true;
      throw replyErr;
    }
  };
  const sessionReply = (rid: string, content: string, msgType?: string) =>
    sessionReplyWithOptions(rid, content, msgType);
  const replyHere: GuardReply = (content) => sessionReply(rootId, content);
  const ds = larkAppId ? activeSessions.get(commandSessionKey(deps, rootId, larkAppId)) : undefined;
  const logTag = ds ? tag(ds) : rootId.substring(0, 12);
  const loc: Locale = localeForBot(ds?.larkAppId ?? larkAppId);
  const chatType = ds?.chatType ?? message.chatType;
  const scrubCommandReceipt = (text: string, ...literalPaths: Array<string | undefined>): string =>
    larkAppId && worktreeNoticeRedacted(larkAppId, chatType, message.senderId)
      ? scrubWorktreeNoticeText(larkAppId, text, undefined, loc, literalPaths)
      : text;

  logger.info(`[${logTag}] Command: ${cmd}`);
  logger.debug(`repo command`, message);

  try {
    const resetOnlyLoops = cmd === '/new' || cmd === '/clear';
    if (resetOnlyLoops || cmd === '/model') {
      if (!ds) { await replyNoSession(replyHere, loc); return; }
      if ((ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId ?? getBot(ds.larkAppId).config.cliId) !== 'onlyloops') return;
      if (resetOnlyLoops && (!message.senderId || !canOperateForCommandMessage(ds.larkAppId, ds.chatId, message))) {
        await replyHere(t('daemon.cmd_allowed_users_only', { cmd }, loc)); return;
      }
      if (resolveBotDisabledPassthroughCommands(ds.larkAppId).has(cmd)) {
        await replyHere(t('daemon.passthrough_disabled_by_bot', { cmd }, loc)); return;
      }
      if (message.attachments?.length || (resetOnlyLoops && message.content.trim().toLowerCase() !== cmd)) {
        await replyHere(t(resetOnlyLoops ? 'cmd.onlyloops.reset_usage' : 'cmd.onlyloops.model_usage', undefined, loc)); return;
      }
    }
    switch (cmd) {
      case '/tag': {
        if (!ds) { await replyNoSession(replyHere, loc); break; }
        const args = message.content.trim().split(/\s+/).slice(1);
        const action = args.length === 0 ? 'status' : args[0]!.toLowerCase();
        if (args.length > 1 || !['status', 'get', 'resend', 'clear'].includes(action)) {
          await sessionReply(rootId, t('cmd.tag.usage', undefined, loc)); break;
        }
        const isTagOwner = !!message.senderId && !!ds.session.ownerOpenId
          && message.senderId === ds.session.ownerOpenId;
        if ((action === 'clear' || action === 'resend')
          && !isTagOwner
          && (!message.senderId || !canOperateForCommandMessage(ds.larkAppId, ds.chatId, message))) {
          await sessionReply(rootId, t('cmd.tag.operator_only', undefined, loc)); break;
        }
        if (action === 'clear') {
          const result = await clearSessionTagViaSubmit(ds.session, ds.larkAppId, {
            // Old states may lack a workingDir snapshot and have an unset raw
            // workingDir; keep the clear submit on the same live directory
            // ladder as options/card submits instead of sending an empty path.
            workingDir: () => getSessionWorkingDir(ds),
          });
          const messageKey = result === 'cleared' ? 'cmd.tag.cleared'
            : result === 'busy' ? 'cmd.tag.clear_busy'
            : result === 'missing' ? 'cmd.tag.clear_already'
            : 'cmd.tag.clear_failed';
          await sessionReply(rootId, t(messageKey, undefined, loc));
          break;
        }
        if (action === 'resend') {
          const result = await resendSessionTagCard(ds, {
            sessionReply: (rid, content, msgType) => sessionReply(rid, content, msgType),
            sessionGone: () => ds.session.status === 'closed'
              || activeSessions.get(commandSessionKey(deps, rootId, ds.larkAppId)) !== ds,
          });
          await sessionReply(rootId, result.ok
            ? t('cmd.tag.resent', { messageId: result.messageId ?? '' }, loc)
            : t('cmd.tag.resend_failed', { reason: result.reason ?? 'unknown' }, loc));
          break;
        }
        const snapshot = sessionTagSnapshot(ds.session);
        if (!snapshot) { await sessionReply(rootId, t('cmd.tag.none', undefined, loc)); break; }
        const path = snapshot.selection.path.join(' / ') || t('card.session_tag.none', undefined, loc);
        const toggles = Object.entries(snapshot.selection.toggles).filter(([, on]) => on).map(([key]) => key).join(', ') || '-';
        await sessionReply(rootId, t('cmd.tag.status', {
          path,
          toggles,
          sync: snapshot.sync,
          seq: snapshot.seq,
          submittedSeq: snapshot.submittedSeq,
          expired: snapshot.cardExpired ? 'true' : 'false',
        }, loc));
        break;
      }
      case '/model':
      case '/modelpin': {
        if (!ds) { await replyNoSession(replyHere, loc); break; }
        if (!message.senderId || !canOperateForCommandMessage(ds.larkAppId, ds.chatId, message)) {
          await sessionReply(rootId, t('daemon.cmd_allowed_users_only', { cmd }, loc)); break;
        }
        const args = message.content.trim().split(/\s+/).slice(1);
        if (!args.length && cmd === '/model') {
          // Unlike top-level /models, this picker must never edit the bot default.
          await showSessionModelPicker(ds, rootId, message.senderId, message.senderUnionId, sessionReply, loc);
          break;
        }
        if (!args.length) {
          await sessionReply(rootId, modelPinText(resolveSessionModelPinView(ds, getBot(ds.larkAppId).config)) ?? '未固定，跟随既有模型解析规则'); break;
        }
        if ((args[0] === '--follow-bot' && args.length !== 1) || args.length > 2) {
          await sessionReply(rootId, cmd === '/model'
            ? t('cmd.onlyloops.model_usage', undefined, loc)
            : '/modelpin <model> [effort] | /modelpin --follow-bot'); break;
        }
        // Do not interrupt a business turn just to change its next launch.
        try {
          const botCfg = getBot(ds.larkAppId).config;
          const pinCliId = ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId ?? botCfg.cliId;
          const beforePin = ds.session.modelPin ? { ...ds.session.modelPin } : undefined;
          const beforeView = resolveSessionModelPinView(ds, botCfg);
          const previousState = {
            modelPin: ds.session.modelPin ? { ...ds.session.modelPin } : undefined,
            reasoningEffort: ds.session.reasoningEffort,
            qoderEffortIntent: ds.session.qoderEffortIntent,
            initQoderReasoningEffort: ds.initConfig?.qoderReasoningEffort,
            snapshotReasoningEffort: ds.session.cliLaunchSnapshot?.reasoningEffort,
            modelPinCleared: ds.modelPinCleared,
          };
          const resolvedPinModel = args[0] === '--follow-bot'
            ? undefined
            : pinCliId === 'qodercli'
              ? (resolveQoderModelId(args[0]!) || args[0]!)
              : args[0]!;
          // R22/R24：直接 /modelpin 命令与卡片路径同源，落 pin 前过会话级
          // 写入授权（遵循 adopt/冻结形态边界；customOnly 校验 Bot 名单，
          // settings replace 校验当前名单；清除/--follow-bot 放行）。
          const pinDenial = () => args[0] === '--follow-bot' ? null : authorizeSessionPinModel(ds, args[0]!);
          let denial = pinDenial();
          let reasoningCatalog = null;
          if (!denial && args[0] !== '--follow-bot' && args[1]) {
            reasoningCatalog = await loadSessionCodexReasoningCatalog(ds.session, botCfg);
            // The configured picker can change while the live catalogue is in flight.
            denial = pinDenial();
          }
          if (denial) {
            const hint = denial.reason === 'model_not_in_custom_picker'
              ? `模型 ${args[0]} 不在 Bot 自定义模型名单（customModels）内；请改用名单内模型或调整配置。`
              : `模型 ${args[0]} 不在当前 Claude settings modelPicker 允许名单内；请调整设置或改用名单内模型。`;
            await sessionReply(rootId, hint);
            break;
          }
          const changed = writeSessionModelPin(ds, args[0] === '--follow-bot' ? undefined : {
            model: resolvedPinModel!, ...(args[1] ? { effort: args[1] as import('../services/codex-reasoning-effort.js').CodexReasoningEffort } : {}),
            source: 'command', setBy: message.senderId, setAt: new Date().toISOString(),
          }, { reasoningCatalog });
          if (changed === false) { await sessionReply(rootId, '本话题未固定，无需解除。'); break; }
          const writtenPin = ds.session.modelPin;
          const view = resolveSessionModelPinView(ds, botCfg);
          if (!ds.session.modelPin && beforeView?.shadowedBy) {
            await sessionReply(rootId, `已解除话题固定；当前启动仍优先使用 ${beforeView.shadowedBy}：${beforeView.launchModel ?? ''}，本次无需重启 CLI。`); break;
          }
          if (view?.shadowedBy || view?.inactiveReason) {
            await sessionReply(rootId, modelPinText(view) + '；设置已保存，本次不为它重启 CLI。'); break;
          }
          const canHotSwitchQoder = pinCliId === 'qodercli'
            && ds.worker && !ds.worker.killed && ds.workerReady && ds.cliReady
            && ds.session.status === 'active'
            && !ds.adoptedFrom && !ds.initConfig?.adoptMode && !isRemoteBackendSession(ds);
          const hotWorker = ds.worker;
          const hotGeneration = ds.workerGeneration;
          const hotNativeId = ds.session.cliSessionId;
          const stillAuthorized = () => activeSessions.get(commandSessionKey(deps, rootId, larkAppId!)) === ds
            && ds.worker === hotWorker && ds.workerGeneration === hotGeneration
            && (hotNativeId === undefined || ds.session.cliSessionId === hotNativeId)
            && canOperateForCommandMessage(ds.larkAppId, ds.chatId, message);
          if (canHotSwitchQoder) {
            const targetModel = ds.session.modelPin
              ? ds.session.modelPin.model
              : resolveSessionLaunchModel(ds, botCfg);
            const targetEffort = resolveSessionLaunchEffort(ds, botCfg, targetModel, ds.session.reasoningEffort);
            const effortOptional = !(ds.session.modelPin && ds.session.modelPin.effort !== undefined);
            if (targetModel) {
              const liveResult = await updateQoderConfig(
                ds,
                {
                  model: targetModel,
                  ...(targetEffort ? { effort: targetEffort, ...(effortOptional ? { effortOptional: true } : {}) } : {}),
                },
                undefined,
                stillAuthorized,
                async deferred => {
                  if (deferred.status === 'applied' || deferred.status === 'superseded' || !stillAuthorized()) return;
                  const actualModel = deferred.observedModel ?? deferred.model ?? '未知';
                  const actualEffort = deferred.observedReasoningEffort ?? deferred.reasoningEffort;
                  await sessionReply(rootId, `Qoder 模型/推理强度延迟应用失败：${deferred.reason ?? deferred.status}；当前运行 ${actualModel}${actualEffort ? ` · ${actualEffort}` : ''}。设置已保留，将在下次启动时重试；也可修正后重新执行 /modelpin。`);
                },
              );
              if (liveResult.status === 'error' && liveResult.reason === 'model_pin_persist_failed') {
                await sessionReply(rootId, `模型别名已解析为 ${liveResult.model ?? '目标模型'}，但话题模型设置写盘失败；未确认保存，请稍后重试。`);
                break;
              }
              if ((liveResult.status === 'invalid' || liveResult.status === 'error') && liveResult.rollback === 'failed') {
                const actualModel = liveResult.observedModel ?? liveResult.model ?? '未知';
                const actualEffort = liveResult.observedReasoningEffort ?? liveResult.reasoningEffort;
                await sessionReply(rootId, `Qoder 模型切换失败，且运行中的 CLI 未能恢复原配置；当前观测为 ${actualModel}${actualEffort ? ` · ${actualEffort}` : ''}。新的话题设置已保留，请检查模型/档位后重试或 /restart。`);
                break;
              }
              if (liveResult.status === 'invalid') {
                try {
                  rollbackSessionModelPin(ds, previousState);
                } catch (rollbackError) {
                  await sessionReply(rootId, `Qoder 运行配置已恢复，但话题设置回滚失败：${String(rollbackError instanceof Error ? rollbackError.message : rollbackError)}；当前保存的仍为 ${ds.session.modelPin?.model ?? '(未固定)'}${ds.session.modelPin?.effort ? ` · ${ds.session.modelPin.effort}` : ''}，请修正后重新执行 /modelpin。`);
                  break;
                }
                const detail = liveResult.reason
                  ?? (liveResult.choices?.length ? `可选：${liveResult.choices.join(', ')}` : '模型或推理强度不受当前 Qoder 会话支持');
                await sessionReply(rootId, `模型切换失败（已回滚原设置）：${detail}`);
                break;
              }
              if (liveResult.status === 'applied') {
                const effectiveModel = liveResult.model ?? targetModel;
                const effectiveEffort = liveResult.reasoningEffort === null
                  ? undefined
                  : (liveResult.reasoningEffort ?? targetEffort);
                await sessionReply(rootId, (ds.session.modelPin
                  ? `已在线切换话题模型（无需重启 CLI）：${effectiveModel}${effectiveEffort ? ` · ${effectiveEffort}` : ''}`
                  : `已解除话题固定并在线切换至 ${effectiveModel}${effectiveEffort ? ` · ${effectiveEffort}` : ''}（无需重启 CLI）。`));
                break;
              }
              if (liveResult.status === 'future_only') {
                const effectiveModel = liveResult.model ?? targetModel;
                const effectiveEffort = liveResult.reasoningEffort === null
                  ? undefined
                  : (liveResult.reasoningEffort ?? targetEffort);
                await sessionReply(rootId, (ds.session.modelPin
                  ? `已保存话题固定：${effectiveModel}${effectiveEffort ? ` · ${effectiveEffort}` : ''}，将在下一轮自动应用（无需重启 CLI）。`
                  : `已解除话题固定，下一轮将自动应用 ${effectiveModel}${effectiveEffort ? ` · ${effectiveEffort}` : ''}（无需重启 CLI）。`));
                break;
              }
              if (!stillAuthorized()) break;
            }
          }
          const applyNow = ds.worker && !ds.worker.killed && sessionAcceptsDirectCommand(ds)
            && !ds.adoptedFrom && !isRemoteBackendSession(ds);
          const sessionCliId = ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId;
          if (applyNow && (sessionCliId === 'atomcode' || sessionCliId === 'onlyloops')) {
            const liveLabel = sessionCliId === 'onlyloops' ? 'OnlyLoops' : 'AtomCode';
            const live = sessionCliId === 'onlyloops'
              ? await updateOnlyLoopsRuntimeConfig(ds)
              : await updateAtomcodeRuntimeConfig(ds);
            if (live.status === 'applied' || live.status === 'future_only') {
              const suffix = live.status === 'applied'
                ? '，已实时热切换生效（无需重启 CLI）。'
                : '，已更新运行配置，从下一轮生效（无需重启 CLI）。';
              await sessionReply(rootId, (ds.session.modelPin
                ? `已保存话题固定：${ds.session.modelPin.model}${ds.session.modelPin.effort ? ` · ${ds.session.modelPin.effort}` : '（未固定推理强度，沿用会话/CLI 默认）'}`
                : '已解除话题固定，恢复既有模型解析规则') + suffix);
              break;
            }
            if (live.status === 'invalid') {
              const choices = live.choices?.length ? `（可选：${live.choices.join(', ')}）` : '';
              // 热切换被 ACP 拒绝时运行会话配置未变；但话题 pin 已先持久化，需要回滚。
              // 并发的更新可能已覆盖本次写入的 pin（测试与多发送者场景），那种情况不能回滚成 beforePin。
              const pinReplacedConcurrently = ds.session.modelPin !== writtenPin;
              let rollbackFailed = false;
              if (!pinReplacedConcurrently) {
                try {
                  writeSessionModelPin(ds, beforePin);
                } catch (rollbackError) {
                  // writeSessionModelPin 写库失败时会把内存 pin 补偿回滚到本次回滚调用前的
                  // 被拒 pin 并 rethrow；空吞会让用户误以为已恢复，后续启动仍解析被拒配置。
                  rollbackFailed = true;
                  logger.warn(`[${logTag}] ${liveLabel} /modelpin 非法配置回滚话题 pin 失败: ${String(rollbackError instanceof Error ? rollbackError.message : rollbackError)}`);
                }
              }
              if (rollbackFailed) {
                await sessionReply(rootId, `${liveLabel} 不支持该模型/强度配置${choices}，实时切换未生效；但话题模型设置回滚失败（会话存储写入异常），当前保存的仍是本次被拒绝的配置。请稍后用受支持的模型/强度重新执行 /modelpin。`);
              } else if (pinReplacedConcurrently) {
                await sessionReply(rootId, `${liveLabel} 不支持该模型/强度配置${choices}，本次设置未生效；话题固定期间已有更新的设置，当前保留最新的话题模型设置。`);
              } else {
                await sessionReply(rootId, `${liveLabel} 不支持该模型/强度配置${choices}，已恢复原话题模型设置。`);
              }
              break;
            }
          }
          let saving: Promise<string> | undefined;
          const restart = applyNow ? requestSessionRestart(ds, { source: 'slash', notify: async (status, attemptId) => {
            if (status === 'in_progress' || status === 'cancelled') return;
            // Keep delivery ordered even if restart beats the initial IM reply.
            await saving?.catch(() => undefined);
            if (pinCliId === 'codex-app' && (activeSessions.get(commandSessionKey(deps, rootId, ds.larkAppId)) !== ds
              || ds.session.status !== 'active' || ds.worker !== hotWorker || hotWorker?.killed
              || ds.workerGeneration !== hotGeneration || ds.session.modelPin?.setAt !== writtenPin?.setAt
              || ds.session.modelPin?.model !== writtenPin?.model || ds.session.modelPin?.effort !== writtenPin?.effort)) return;
            if (status === 'failed' || status === 'timed_out') {
              await sessionReply(rootId, '话题模型设置已保存，但 CLI 重启未完成；请空闲后 /restart。');
              return;
            }
            if (pinCliId !== 'codex-app' || !writtenPin || !ds.workerReady || isSessionRestartInFlight(ds)) return;
            const actual = ds.codexAppRestartRuntime;
            if (actual && actual.attemptId !== attemptId) return;
            if (!actual) {
              await sessionReply(rootId, 'Codex App 已重启，尚未收到本次运行的模型信息，无法确认切换结果。');
              return;
            }
            const label = actual.model + (actual.reasoningEffort ? ` · ${actual.reasoningEffort}` : '');
            const matched = actual.model === writtenPin.model && (!writtenPin.effort || actual.reasoningEffort === writtenPin.effort);
            await sessionReply(rootId, matched ? `✅ 已切换至 ${label}` : `⚠️ 未确认固定设置完全生效，当前运行的是 ${label}。`);
          } }) : undefined;
          saving = sessionReply(rootId, (ds.session.modelPin ? `已保存话题固定：${ds.session.modelPin.model}${ds.session.modelPin.effort ? ` · ${ds.session.modelPin.effort}` : '（未固定推理强度，沿用会话/CLI 默认）'}` : '已解除话题固定，恢复既有模型解析规则')
            + (restart && !restart.startFailure ? '，正在重启 CLI 应用。' : '，下次启动 CLI 生效；可空闲后 /restart。'));
          if (restart && !restart.startFailure && pinCliId === 'codex-app' && writtenPin) {
            await saving.catch(error => logger.warn(`[${logTag}] /modelpin progress reply failed: ${String(error)}`));
          } else await saving;
        } catch (error) { await sessionReply(rootId, String(error instanceof Error ? error.message : error)); }
        break;
      }

      case '/models': {
        if (message.content.trim().toLowerCase() === '/models inherit') {
          if (!ds) {
            await replyNoSession(replyHere, loc);
            break;
          }
          if (!canOperateForCommandMessage(ds.larkAppId, ds.chatId, message)) {
            await sessionReply(rootId, t('daemon.cmd_allowed_users_only', { cmd }, loc));
            break;
          }
          if (!supportsCodexModelSelection(ds.session) || ds.adoptedFrom || ds.initConfig?.adoptMode) {
            await sessionReply(rootId, t('cmd.models.inherit_unsupported', undefined, loc));
            break;
          }
          if (!resetSessionCodexModelSelection(ds)) {
            await sessionReply(rootId, t('cmd.models.inherit_unavailable', undefined, loc));
            break;
          }
          await sessionReply(rootId, t('cmd.models.inherit_saved', undefined, loc));
          break;
        }
        const atTopLevel = deps.invocationContext === 'new-topic' || (!deps.invocationContext && !ds);
        if (atTopLevel && larkAppId) {
          await showDefaultModelPicker(larkAppId, rootId, message.senderId, sessionReply, loc);
          break;
        }
        if (!ds) {
          await replyNoSession(replyHere, loc);
          break;
        }
        await showSessionModelPicker(ds, rootId, message.senderId, message.senderUnionId, sessionReply, loc);
        break;
      }

      case '/queue': {
        if (!ds) {
          await sessionReply(rootId, t('cmd.no_active_session', undefined, loc));
          break;
        }
        const text = message.content.replace(/^\/queue\b/i, '').trim();
        if (!text || message.msgType !== 'text' || message.attachments?.length) {
          await sessionReply(rootId, t('cmd.queue.usage', undefined, loc));
          break;
        }
        const cliId = ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId ?? getBot(ds.larkAppId).config.cliId;
        if (cliId !== 'codex-app' || ds.adoptedFrom || ds.initConfig?.adoptMode) {
          await sessionReply(rootId, t('cmd.queue.unsupported', undefined, loc));
          break;
        }
        const worker = ds.worker;
        const generation = ds.session.workerGeneration;
        const nativeThread = ds.session.cliSessionId;
        const ready = () => worker && !worker.killed && ds.worker === worker
          && ds.session.workerGeneration === generation && ds.session.cliSessionId === nativeThread
          && !ds.pendingRepo && !ds.initialStartPending && !ds.session.queuedActivationPending
          && !isSessionTransferring(ds) && activeSessions.get(commandSessionKey(deps, rootId, ds.larkAppId)) === ds;
        if (!ready() || !deps.admitTaskPrompt || !deps.submitQueuedMessage) {
          await sessionReply(rootId, t('cmd.queue.not_ready', undefined, loc));
          break;
        }
        // Queuing changes delivery order only. Apply the ordinary prompt gate
        // to the literal payload, then recheck ownership after async admission.
        if (!await deps.admitTaskPrompt({
          larkAppId: ds.larkAppId, anchor: rootId, content: text, deferredQuota: 'codex-app-queue',
          message: { ...message, chatId: ds.chatId, chatType: ds.chatType },
        })) break;
        // Reuse the side-question reservation by inbound message ID. A known
        // refusal releases it. An exception after handoff can mean the worker
        // already received the prompt, so leave that receipt for recovery.
        let accepted = false;
        try {
          if (ready() && await markCodexAppBtwQuotaDispatched(ds.larkAppId, message.messageId) && ready()
            && (message.senderType !== 'user'
              || canTalk(ds.larkAppId, ds.chatId, message.senderId, undefined, message.senderUnionId, ds.chatType))) {
            accepted = await deps.submitQueuedMessage(ds, message, text, deps.invocationReplyTarget);
          }
        } catch (error) {
          logger.warn(`[${logTag}] /queue dispatch outcome unknown: ${String(error)}`);
          await sessionReply(rootId, t('cmd.queue.failed', undefined, loc));
          break;
        }
        try {
          await settleCodexAppBtwQuota(ds.larkAppId, message.messageId, accepted ? 'answered' : 'released');
        } catch (error) {
          logger.error(`[${logTag}] /queue quota settlement failed: ${String(error)}`);
        }
        await sessionReply(rootId, t(accepted ? 'cmd.queue.accepted' : 'cmd.queue.failed', undefined, loc)
          + (accepted && getBot(ds.larkAppId).config.triggerUserAuth?.enabled
            ? '\n' + t('cmd.queue.identity_window', undefined, loc) : ''));
        break;
      }

      case '/btw': {
        const exactMessage = message.messageId.startsWith('om_');
        const reply = (content: string) => deps.sessionReply(
          rootId, content, 'text', larkAppId, message.messageId,
          exactMessage ? { replyTarget: { mode: 'thread', rootMessageId: message.messageId } } : undefined,
        );
        const question = message.content.trim().replace(/^\/btw(?:\s+|$)/i, '').trim();
        const embeddedResources = message.rawPostContent && extractResources(message.msgType, message.rawPostContent).length > 0;
        if (!validCodexAppSideQuestion(question) || message.attachments?.length || embeddedResources) {
          await reply(t('daemon.codex_app_btw_usage', undefined, loc));
          break;
        }
        const nativeSessionId = ds?.session.cliSessionId;
        const cliId = ds?.session.cliLaunchSnapshot?.cliId ?? ds?.session.cliId;
        if (!ds || !nativeSessionId || cliId !== 'codex-app' || !exactMessage
          || message.senderType !== 'user' || !message.senderId || message.chatId !== ds.chatId
          || isKnownPeerBot(config.session.dataDir, ds.larkAppId, message.senderId)
          || ds.adoptedFrom || ds.initConfig?.adoptMode || isRemoteBackendSession(ds)
          || ds.session.principalLane || privateReplyEnabled(ds.session) || isSilentMessageListenerSession(ds.session)
          || !canTalk(ds.larkAppId, ds.chatId, message.senderId, undefined, message.senderUnionId, ds.chatType)) {
          await reply(t('daemon.codex_app_btw_unavailable', undefined, loc));
          break;
        }
        const worker = getCodexAppBtwWorker(ds, message.messageId);
        if (!worker || !deps.admitTaskPrompt) {
          await reply(t('daemon.codex_app_btw_unavailable', undefined, loc));
          break;
        }
        const workerGeneration = ds.session.workerGeneration;
        if (!await deps.admitTaskPrompt({
          larkAppId: ds.larkAppId,
          message: { ...message, chatType: ds.chatType },
          anchor: message.messageId,
          content: question,
          deferredQuota: 'codex-app-btw',
        })) break;
        let delivered = false;
        try {
          const current = activeSessions.get(commandSessionKey(deps, rootId, ds.larkAppId)) === ds
            && ds.worker === worker && ds.session.workerGeneration === workerGeneration
            && ds.session.cliSessionId === nativeSessionId;
          if (current && await markCodexAppBtwQuotaDispatched(ds.larkAppId, message.messageId)) {
            delivered = sendCodexAppBtw(ds, { type: 'codex_app_btw', question, messageId: message.messageId, nativeSessionId });
          }
        } catch (error) {
          logger.warn(`[${logTag}] /btw dispatch failed before worker acceptance: ${String(error)}`);
        }
        if (!delivered) {
          try { await settleCodexAppBtwQuota(ds.larkAppId, message.messageId, 'released'); }
          catch (error) { logger.error(`[${logTag}] /btw quota release failed: ${String(error)}`); }
          await reply(t('daemon.codex_app_btw_unavailable', undefined, loc));
          break;
        }
        const { silentTurnReactions, receivedReactionEmoji } = getBot(ds.larkAppId).config;
        if (!silentTurnReactions) {
          // This receipt belongs to the side question's message, independently of the main turn.
          const btwEmoji = receivedReactionEmoji || RECEIVED_REACTION_EMOJI_TYPE;
          void addReaction(ds.larkAppId, message.messageId, btwEmoji)
            .catch(error => logTurnReactionAddFailure({
              larkAppId: ds.larkAppId,
              messageId: message.messageId,
              stage: 'btw',
              emojiType: btwEmoji,
              error,
            }));
        }
        break;
      }

      case '/effort': {
        if (!ds) {
          await replyNoSession(replyHere, loc);
          break;
        }
        if (!canOperateForCommandMessage(ds.larkAppId, ds.chatId, message)) {
          await sessionReply(rootId, t('daemon.cmd_allowed_users_only', { cmd }, loc));
          break;
        }
        const cliId = ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId;
        const effortCommand = parseEffortTaskCommand(message.content, cliId);
        if (!effortCommand) {
          const usageKey = cliId === 'atomcode'
            ? 'cmd.effort.atomcode_usage'
            : cliId === 'onlyloops'
              ? 'cmd.effort.onlyloops_usage'
              : cliId === 'qodercli'
                ? 'cmd.effort.qoder_usage'
                : 'cmd.effort.usage';
          await sessionReply(rootId, t(usageKey, undefined, loc));
          break;
        }
        const { effort, task } = effortCommand;
        const worker = ds.worker;
        const workerGeneration = ds.workerGeneration;
        const generation = ds.session.workerGeneration;
        const nativeId = ds.session.cliSessionId;
        const replay = task ? deps.effortTaskReplay : undefined;
        const confirmation = replay ? findEffortTaskConfirmation(ds.session, message.messageId) : undefined;
        const current = () => activeSessions.get(commandSessionKey(deps, rootId, larkAppId!)) === ds
          && ds.worker === worker && ds.workerGeneration === workerGeneration
          && ds.session.workerGeneration === generation
          && (((cliId === 'atomcode' || cliId === 'qodercli' || cliId === 'onlyloops') && nativeId === undefined) || ds.session.cliSessionId === nativeId) && ds.session.status === 'active';
        // Unconfirmed commands keep their original first-await/native IPC order.
        if (confirmation && await reconcileRetiredEffortTaskInput(ds, rootId, message, deps, larkAppId!)) break;
        if (replay && !confirmation && (ds.session.codexEffortTaskConfirmations?.length ?? 0) >= 64
          && !ds.session.codexEffortTaskConfirmations?.some(entry => entry.terminal || ds.session.durablePrimaryInputCommits?.some(proof => proof.turnId === entry.messageId))) {
          try { await replay.checkpoint(ds.session, current); }
          catch { replay.retry('pending effort task confirmation capacity is exhausted'); break; }
          if (!ds.session.codexEffortTaskConfirmations?.some(entry => entry.terminal || ds.session.durablePrimaryInputCommits?.some(proof => proof.turnId === entry.messageId))) {
            replay.retry('pending effort task confirmation capacity is exhausted');
            break;
          }
        }
        let resolveQoderDeferred: ((result: import('../types.js').QoderConfigResult) => void) | undefined;
        const qoderDeferredOutcome = task && cliId === 'qodercli'
          ? new Promise<import('../types.js').QoderConfigResult>(resolve => { resolveQoderDeferred = resolve; })
          : undefined;
        let result: import('../types.js').CodexAppEffortResult = confirmation
          ? { status: 'future_only', reason: cliId === 'codex' || cliId === 'atomcode' || cliId === 'qodercli' || cliId === 'onlyloops' ? 'cli_next_turn' : undefined }
          : cliId === 'qodercli'
            ? await updateQoderEffort(ds, effort, undefined, () => current() && canOperateForCommandMessage(ds.larkAppId, ds.chatId, message),
              { source: 'command', setBy: message.senderId }, async deferred => {
                resolveQoderDeferred?.(deferred);
                if (deferred.status === 'applied' || deferred.status === 'superseded') return;
                // Attached tasks get their result and task_not_submitted reply
                // after this wait below; do not send a duplicate deferred error.
                if (!task && current() && canOperateForCommandMessage(ds.larkAppId, ds.chatId, message)) {
                  await sessionReply(rootId, t('cmd.effort.qoder_deferred_error', {
                    effort, detail: deferred.reason ?? deferred.status,
                  }, loc));
                }
              }, task !== undefined)
            : await (cliId === 'codex'
              ? updateCodexCliEffort
              : cliId === 'atomcode'
                ? updateAtomcodeEffort
                : cliId === 'onlyloops'
                  ? updateOnlyLoopsEffort
                  : updateCodexAppEffort)(ds, effort, undefined, () => current() && canOperateForCommandMessage(ds.larkAppId, ds.chatId, message), { source: 'command', setBy: message.senderId });
        const selectionAtConfirmation = JSON.stringify([
          ds.session.modelPin, ds.session.reasoningEffort, ds.session.qoderEffortIntent,
          ds.initConfig?.model, ds.initConfig?.reasoningEffort, ds.initConfig?.qoderReasoningEffort,
        ]);
        const canSubmitAttachedTask = () => current()
          && canOperateForCommandMessage(ds.larkAppId, ds.chatId, message)
          && selectionAtConfirmation === JSON.stringify([
            ds.session.modelPin, ds.session.reasoningEffort, ds.session.qoderEffortIntent,
            ds.initConfig?.model, ds.initConfig?.reasoningEffort, ds.initConfig?.qoderReasoningEffort,
          ]);
        if (task && cliId === 'qodercli' && result.status === 'future_only' && !confirmation) {
          const deferred = await qoderDeferredOutcome!;
          if (deferred.status === 'applied') {
            result = { ...result, status: 'applied' };
          } else {
            result = {
              ...result,
              status: deferred.status === 'superseded' ? 'error' : deferred.status,
              choices: deferred.choices,
              reason: undefined,
            };
          }
        }
        const saved = result.status === 'applied' || result.status === 'future_only';
        if (replay && saved && canSubmitAttachedTask()) {
          try {
            recordEffortTaskConfirmation(ds.session, { messageId: message.messageId, inputHash: replay.inputHash,
              senderIdentityHash: effortTaskSenderFingerprint(message),
              effort: effort as import('../services/codex-effort-task-state.js').EffortTaskConfirmation['effort'], cliId: cliId!,
              nativeId: ds.session.cliSessionId ?? nativeId, workerGeneration, sessionWorkerGeneration: generation });
            sessionStore.updateSession(ds.session);
            await replay.checkpoint(ds.session, current);
            const restored = findEffortTaskConfirmation(ds.session, message.messageId);
            if (restored?.terminal && restored.inputHash === replay.inputHash) {
              if (restored.terminal === 'admitted') replay.complete();
              break;
            }
          } catch (error) {
            replay.retry('confirmed effort task checkpoint is not yet durable');
            logger.error('[' + logTag + '] Effort task checkpoint failed: ' + String(error));
            break;
          }
        }
        const replyKey = result.reason
          ? `cmd.effort.${result.reason}`
          : result.status === 'invalid' && !result.choices?.length
            ? 'cmd.effort.invalid_without_choices'
            : result.status === 'unavailable' && cliId === 'atomcode'
              ? 'cmd.effort.atomcode_unavailable'
              : result.status === 'unavailable' && cliId === 'onlyloops'
                ? 'cmd.effort.onlyloops_unavailable'
                : result.status === 'unavailable' && cliId === 'qodercli'
                  ? 'cmd.effort.qoder_unavailable'
                  : `cmd.effort.${result.status}`;
        try {
          await sessionReply(rootId, t(replyKey, {
            effort, choices: result.choices?.join(', ') ?? '',
          }, loc));
        } catch (error) {
          if (!task) throw error;
          logger.warn(`[${logTag}] Effort receipt reply failed; continuing attached task admission`);
        }
        if (task) {
          let accepted = false;
          if (saved && canSubmitAttachedTask() && deps.submitEffortTask) {
            try { accepted = await deps.submitEffortTask(ds, message, task, deps.invocationReplyTarget); }
            catch (error) {
              // The callback has not confirmed acceptance; do not silently
              // lose the original task when sender/resource preparation fails.
              logger.error(`[${logTag}] Effort task callback failed: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
          if (!accepted) await sessionReply(rootId, t('cmd.effort.task_not_submitted', { task }, loc));
        }
        break;
      }
      case '/mode': {
        if (!ds) {
          await replyNoSession(replyHere, loc);
          break;
        }
        if (!canOperateForCommandMessage(ds.larkAppId, ds.chatId, message)) {
          await sessionReply(rootId, t('daemon.cmd_allowed_users_only', { cmd }, loc));
          break;
        }
        const botCfg = getBot(ds.larkAppId).config;
        const cliId = ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId ?? botCfg.cliId;
        if (cliId !== 'qodercli') {
          await sessionReply(rootId, t('cmd.mode.qoder_only', undefined, loc));
          break;
        }
        if (ds.adoptedFrom || ds.initConfig?.adoptMode || isSharedAdoptSession(ds)) {
          await sessionReply(rootId, t('cmd.mode.shared_adopt', undefined, loc));
          break;
        }
        if (isRemoteBackendSession(ds)) {
          await sessionReply(rootId, t('cmd.mode.remote_unsupported', undefined, loc));
          break;
        }
        const modeArgs = message.content.replace(/^\/mode(?:@\S+)?\s*/i, '').trim().split(/\s+/).filter(Boolean);
        const bypassBlocked = botCfg.disableCliBypass === true || ds.initConfig?.disableCliBypass === true;
        if (modeArgs.length === 0) {
          // Prefer the observed runtime mode / explicit /mode choice, then the
          // fork/respawn startup mode (this PR's configured default), before
          // the legacy yolo fallback — otherwise a bot configured to `auto`
          // is misreported as yolo when no runtime mode has been observed yet.
          const currentMode = ds.activeRuntimeMode
            ?? ds.session.qoderMode
            ?? ds.initConfig?.qoderPermissionMode
            ?? (bypassBlocked ? 'default' : 'yolo');
          await sessionReply(rootId, t(
            bypassBlocked ? 'cmd.mode.current_bypass_blocked' : 'cmd.mode.current',
            { current: currentMode, modes: QODER_PERMISSION_MODES.join(', ') },
            loc,
          ));
          break;
        }
        if (modeArgs.length > 1) {
          await sessionReply(rootId, t('cmd.mode.invalid', {
            mode: modeArgs.join(' '),
            choices: QODER_PERMISSION_MODES.join(', '),
          }, loc));
          break;
        }
        const targetMode = normalizeQoderModeInput(modeArgs[0]!);
        if (!targetMode) {
          await sessionReply(rootId, t('cmd.mode.invalid', {
            mode: modeArgs[0]!,
            choices: QODER_PERMISSION_MODES.join(', '),
          }, loc));
          break;
        }
        if (targetMode === 'yolo' && bypassBlocked) {
          await sessionReply(rootId, t('cmd.mode.yolo_blocked', undefined, loc));
          break;
        }
        const hotWorker = ds.worker;
        const hotGeneration = ds.workerGeneration;
        const hotNativeId = ds.session.cliSessionId;
        const stillAuthorized = () => activeSessions.get(commandSessionKey(deps, rootId, larkAppId!)) === ds
          && ds.worker === hotWorker
          && ds.workerGeneration === hotGeneration
          && (hotNativeId === undefined || ds.session.cliSessionId === hotNativeId)
          && ds.session.status === 'active'
          && canOperateForCommandMessage(ds.larkAppId, ds.chatId, message);
        const result = await updateQoderMode(
          ds,
          targetMode,
          undefined,
          stillAuthorized,
          async deferred => {
            if (deferred.status === 'applied' || deferred.status === 'superseded' || !stillAuthorized()) return;
            const actual = deferred.observedMode ?? ds.activeRuntimeMode ?? 'unknown';
            await sessionReply(rootId, t('cmd.mode.qoder_deferred_error', {
              mode: targetMode,
              detail: deferred.reason ?? deferred.status,
              actual,
            }, loc));
          },
        );
        if (result.status === 'applied') {
          await sessionReply(rootId, t('cmd.mode.applied', { mode: result.mode ?? targetMode }, loc));
        } else if (result.status === 'future_only') {
          await sessionReply(rootId, t('cmd.mode.future_only', { mode: result.mode ?? targetMode }, loc));
        } else if (result.status === 'unavailable') {
          await sessionReply(rootId, t(
            result.reason === 'shared_adopt' ? 'cmd.mode.shared_adopt' : 'cmd.mode.qoder_unavailable',
            undefined,
            loc,
          ));
        } else if ((result.status === 'invalid' || result.status === 'error') && result.rollback === 'failed') {
          await sessionReply(rootId, t('cmd.mode.rollback_failed', {
            mode: targetMode,
            actual: result.observedMode ?? ds.activeRuntimeMode ?? 'unknown',
          }, loc));
        } else if (result.status === 'invalid') {
          if (result.reason === 'disable_cli_bypass') {
            await sessionReply(rootId, t('cmd.mode.yolo_blocked', undefined, loc));
          } else {
            await sessionReply(rootId, t('cmd.mode.invalid', {
              mode: targetMode,
              choices: (result.choices?.length ? result.choices : QODER_PERMISSION_MODES).join(', '),
            }, loc));
          }
        } else {
          await sessionReply(rootId, t('cmd.mode.error', {
            mode: targetMode,
            detail: result.reason ?? result.status,
          }, loc));
        }
        break;
      }
      case '/cli': {
        if (!ds) {
          await replyNoSession(replyHere, loc);
          break;
        }
        const botCfg = getBot(ds.larkAppId).config;
        const args = message.content.replace(/^\/cli\s*/i, '').trim().split(/\s+/u).filter(Boolean);
        const requested = args.length === 1 ? resolveCliName(args[0]!) : undefined;
        if (requested?.kind === 'ambiguous') {
          const choices = requested.candidates.map(id => t('cmd.cli.choice', { cliId: id, name: getCliDisplayName(id) }, loc)).join(', ');
          await sessionReply(rootId, t('cmd.cli.ambiguous', { input: args[0]!, choices }, loc));
          break;
        }
        if (requested?.kind !== 'cli') {
          const usage = cliSelectionUsage(loc);
          await sessionReply(rootId, args.length === 1 ? `${t('cmd.cli.unknown', { input: args[0]! }, loc)}\n${usage}` : usage);
          break;
        }
        const selectedCliId = requested.cliId;
        if (!canOperateForCommandMessage(ds.larkAppId, ds.chatId, message)) {
          await sessionReply(rootId, t('daemon.cmd_allowed_users_only', { cmd: '/cli' }, loc));
          break;
        }
        const securityError = cliSelectionSecurityError(botCfg, selectedCliId, sessionPromptInjection(ds));
        if (securityError) {
          await sessionReply(rootId, `CLI selection rejected: ${securityError}`);
          break;
        }
        const targetSessionId = ds.session.sessionId;
        const result = await withBotTurnMutation(ds.larkAppId, async () => {
          const current = [...activeSessions.values()].find(candidate => candidate.session.sessionId === targetSessionId);
          if (!current || current !== ds || current.session.status !== 'active') return 'no_active_session' as const;
          if (current.session.adoptedFrom) return 'adopt' as const;
          if (current.session.queued || current.session.queuedActivationPending) return 'queued' as const;
          if (current.hasHistory || current.session.lastCliInput || current.session.lastUserPrompt || current.session.cliSessionId) return 'history' as const;
          if (current.session.agentFrozen || current.session.cliLaunchSnapshot?.state === 'resolved' || current.worker && !current.worker.killed) return 'frozen' as const;
          current.session.cliLaunchSnapshot = cliSelectionSnapshot(selectedCliId);
          // Selecting a CLI is not a user turn. Persist the opening marker with
          // the selection so the next task gets routing, skills and once-only
          // roles even if the daemon restarts before the worker is launched.
          current.session.initialUserTurnPending = true;
          sessionStore.updateSession(current.session);
          return 'selected' as const;
        });
        if (result === 'selected') {
          if (selectedCliId === 'claude-code') {
            try { (await import('./worker-pool.js')).ensureCliEnv?.('claude-code'); } catch { /* best-effort */ }
          }
          await sessionReply(rootId, `CLI selected: ${selectedCliId}`);
        } else if (result === 'no_active_session') {
          await replyNoSession(replyHere, loc);
        } else {
          await sessionReply(rootId, 'CLI selection rejected: the session has already started or is not selectable.');
        }
        break;
      }
      case '/cleanup-wt': {
        const appId = larkAppId ?? ds?.larkAppId;
        const cleanupId = message.content.replace(/^\/cleanup-wt\s*/i, '').trim();
        if (!appId || !cleanupId) {
          await sessionReply(rootId, '用法：`/cleanup-wt <id>`');
          break;
        }
        if (!canOperateForCommandMessage(appId, message.chatId ?? ds?.chatId, message)) {
          await sessionReply(rootId, t('daemon.cmd_allowed_users_only', { cmd: '/cleanup-wt' }, loc));
          break;
        }
        const run = await runWorktreeCleanupJob(appId, cleanupId);
        const reply = run.status === 'unreadable' ? `⚠️ 无法读取 worktree 清理任务：${scrubWorktreeCleanupError(run, scrubCommandReceipt)}`
          : run.status === 'not_found' ? '未找到该 worktree 清理任务。'
          : run.status === 'identity_changed' ? '⚠️ worktree 身份已变化，拒绝重试删除。'
          : run.status === 'busy' ? `⚠️ worktree 仍有 ${run.activeCount} 个活动会话，暂不删除。`
          : run.status === 'changed' ? '⚠️ worktree 内容在上次确认后发生变化，拒绝重试删除。'
          : run.status === 'failed' ? `⚠️ worktree 清理重试失败，任务已保留：${scrubWorktreeCleanupError(run, scrubCommandReceipt)}`
          : `🧹 已重试并移除 worktree：\`${scrubCommandReceipt(run.dir, run.dir)}\``;
        await sessionReply(rootId, reply);
        break;
      }

      case '/lane': {
        if (!ds) {
          await replyNoSession(replyHere, loc);
          break;
        }
        const laneArgs = message.content.replace(/^\/lane\s*/i, '').trim().split(/\s+/).filter(Boolean);
        const laneAction = (laneArgs[0] ?? 'status').toLowerCase();
        if (laneAction !== 'status' && laneAction !== 'close') {
          await sessionReply(rootId, '用法：`/lane status` 或 `/lane close`');
          break;
        }
        const sourceSessionId = ds.session.principalLane?.sourceSessionId ?? ds.session.sessionId;
        const resolvedLane = sessionStore.resolvePrincipalLaneForIngress({
          sourceSessionId,
          identity: {
            larkAppId: ds.larkAppId,
            ...(message.senderUnionId ? { unionId: message.senderUnionId } : {}),
            ...(message.senderId ? { openId: message.senderId } : {}),
          },
        });
        if (resolvedLane.status === 'identity_conflict') {
          await sessionReply(rootId, '⚠️ 当前身份映射存在冲突，已拒绝操作 lane。');
          break;
        }
        if (resolvedLane.status === 'retry') {
          await sessionReply(rootId, '⚠️ lane 权威状态正在变化，请稍后重试。');
          break;
        }
        if (resolvedLane.status === 'missing') {
          await sessionReply(rootId, '当前账号还没有独立 lane。开启 XPI 后发送普通消息即可创建。');
          break;
        }
        if (resolvedLane.laneId === 'source') {
          await sessionReply(
            rootId,
            laneAction === 'close'
              ? '当前账号使用源会话，不属于可独立回收的 shadow lane；如需关闭源会话请使用 `/close`。'
              : '当前账号使用源会话（共享 checkout），没有独立 worktree。',
          );
          break;
        }
        const hydratedLane = await sessionStore.hydratePrincipalLaneForIngress(
          sourceSessionId,
          resolvedLane.laneId,
        );
        if (hydratedLane.status !== 'ready' || !hydratedLane.worktree) {
          await sessionReply(
            rootId,
            `⚠️ 无法读取完整 lane 权威（${hydratedLane.status}`
            + `${'reason' in hydratedLane ? `/${hydratedLane.reason}` : ''}），未执行操作。`,
          );
          break;
        }
        const laneWorktree = hydratedLane.worktree;
        const initialSafety = await worktreeSafetyStatus(laneWorktree.worktreeRoot);
        if (laneAction === 'status') {
          const dirty = initialSafety.dirty
            ? `有 ${initialSafety.dirtyCount} 个未提交文件：${initialSafety.dirtyFiles.slice(0, 6).join('、')}`
            : '工作区干净';
          await sessionReply(
            rootId,
            `**当前独立 lane**\n`
            + `- 分支：\`${laneWorktree.branch}\`\n`
            + `- worktree：\`${laneWorktree.worktreeRoot}\`\n`
            + `- 状态：${dirty}\n`
            + `- 未推送提交：${initialSafety.ahead}`,
          );
          break;
        }
        if (initialSafety.dirty) {
          await sessionReply(
            rootId,
            `⚠️ lane 中仍有 ${initialSafety.dirtyCount} 个未提交文件，拒绝关闭。请先提交或自行处理：`
            + initialSafety.dirtyFiles.slice(0, 6).map(path => `\`${path}\``).join('、'),
          );
          break;
        }
        const liveLane = [...activeSessions.values()].find(
          candidate => candidate.session.sessionId === hydratedLane.session.sessionId,
        );
        const protectedWork = liveLane
          ? hasProtectedSessionMutationOwnership(liveLane)
            || !!liveLane.activeInteractiveTurn
            || !!liveLane.principalLaneRunningTurn
          : hasProtectedSessionMutationOwnership(hydratedLane.session);
        if (protectedWork) {
          await sessionReply(rootId, '⚠️ lane 仍有正在执行或排队的任务，拒绝关闭。请等待任务结束后重试。');
          break;
        }
        const expectedLaneState = laneArgs.find(token => token.startsWith('--state='))?.slice('--state='.length);
        const confirmedLaneClose = laneArgs.includes('--yes');
        const laneConfirmationState = closeWorktreeConfirmationState({
          sessionId: hydratedLane.session.sessionId,
          worktreeDir: laneWorktree.worktreeRoot,
          siblingSessionIds: [],
          safetyFingerprint: initialSafety.fingerprint,
          invokerOpenId: message.senderId,
        });
        if (!confirmedLaneClose || expectedLaneState !== laneConfirmationState) {
          const publishNote = initialSafety.ahead > 0
            ? `关闭前会先推送分支（${initialSafety.ahead} 个未推送提交）；推送失败则不关闭。`
            : '当前没有未推送提交。';
          await sessionReply(
            rootId,
            `即将关闭本人独立 lane 并回收 worktree。${publishNote}\n`
            + '不会自动合并或删除分支。确认请发送：\n'
            + `\`/lane close --yes --state=${laneConfirmationState}\``,
          );
          break;
        }

        const laneCloseResult = await withBotTurnMutation(ds.larkAppId, async () => {
          const current = [...activeSessions.values()].find(
            candidate => candidate.session.sessionId === hydratedLane.session.sessionId,
          );
          const currentSession = current?.session ?? sessionStore.getOwnedSession(hydratedLane.session.sessionId);
          if (!currentSession || currentSession.status !== 'active') {
            return { status: 'changed' as const, detail: 'lane_session_not_active' };
          }
          if ((current && (
            hasProtectedSessionMutationOwnership(current)
            || !!current.activeInteractiveTurn
            || !!current.principalLaneRunningTurn
          )) || (!current && hasProtectedSessionMutationOwnership(currentSession))) {
            return { status: 'changed' as const, detail: 'lane_became_busy' };
          }
          const safety = await worktreeSafetyStatus(laneWorktree.worktreeRoot);
          if (safety.dirty || safety.fingerprint !== initialSafety.fingerprint) {
            return { status: 'changed' as const, detail: 'worktree_changed' };
          }
          const readiness = sessionStore.retirePrincipalLane({
            sourceSessionId,
            laneId: resolvedLane.laneId,
            sessionId: hydratedLane.session.sessionId,
            materializationId: laneWorktree.materializationId,
            dryRun: true,
          });
          if (readiness.status !== 'ready') {
            return { status: 'retire_refused' as const, result: readiness };
          }
          let publishedSafety = safety;
          const pushed = safety.ahead > 0;
          if (pushed) {
            try {
              await pushWorktreeBranch(laneWorktree.worktreeRoot, laneWorktree.branch);
            } catch (error) {
              return { status: 'push_failed' as const, error };
            }
            publishedSafety = await worktreeSafetyStatus(laneWorktree.worktreeRoot);
            if (publishedSafety.dirty || publishedSafety.ahead > 0) {
              return { status: 'publication_unverified' as const, safety: publishedSafety };
            }
          }
          let closeResult;
          try {
            closeResult = await closeWorkerPoolSession(hydratedLane.session.sessionId, { explicitClose: true, onArchiveError: error => sessionReply(rootId, `⚠️ Botmux 会话已关闭，Codex 归档失败：${error}`) });
          } catch (error) {
            return { status: 'close_failed' as const, error };
          }
          if (!closeResult.ok) {
            return { status: 'close_refused' as const, result: closeResult };
          }
          if (closeResult.outcome === 'closed_with_residual') {
            return { status: 'close_residual' as const, result: closeResult };
          }
          const postCloseSafety = await worktreeSafetyStatus(laneWorktree.worktreeRoot);
          if (postCloseSafety.dirty
              || postCloseSafety.ahead > 0
              || postCloseSafety.fingerprint !== publishedSafety.fingerprint) {
            return {
              status: 'changed_after_close' as const,
              safety: postCloseSafety,
              publishedSafety,
            };
          }
          let retired: sessionStore.RetirePrincipalLaneResult = {
            status: 'retry', reason: 'store_busy',
          };
          for (let attempt = 0; attempt < 3; attempt++) {
            retired = sessionStore.retirePrincipalLane({
              sourceSessionId,
              laneId: resolvedLane.laneId,
              sessionId: hydratedLane.session.sessionId,
              materializationId: laneWorktree.materializationId,
            });
            if (retired.status !== 'retry' || retired.reason !== 'store_busy') break;
            await new Promise(resolveDelay => setTimeout(resolveDelay, 25 * (attempt + 1)));
          }
          if (retired.status !== 'retired') {
            return { status: 'retire_failed_after_close' as const, result: retired };
          }
          const finalSafety = await worktreeSafetyStatus(laneWorktree.worktreeRoot);
          if (finalSafety.dirty
              || finalSafety.ahead > 0
              || finalSafety.fingerprint !== publishedSafety.fingerprint) {
            return { status: 'cleanup_changed' as const, safety: finalSafety };
          }
          try {
            await withWorktreeTargetLock(laneWorktree.worktreeRoot, async () => {
              const active = sessionStore.findActiveSessionsByWorkingDirStrict(laneWorktree.worktreeRoot);
              if (active.length > 0) throw new Error('worktree still has active sessions');
              await removeRepoWorktree(laneWorktree.sourceRepoRoot, laneWorktree.worktreeRoot);
            });
            return { status: 'closed' as const, pushed };
          } catch (error) {
            const cleanupJob = putWorktreeCleanupJob(config.session.dataDir, {
              larkAppId: ds.larkAppId,
              worktreeMain: laneWorktree.sourceRepoRoot,
              worktreeDir: laneWorktree.worktreeRoot,
              safetyFingerprint: finalSafety.fingerprint,
              error: error instanceof Error ? error.message : String(error),
            });
            return { status: 'cleanup_failed' as const, error, cleanupJob };
          }
        });
        if (laneCloseResult.status === 'closed') {
          await sessionReply(
            rootId,
            `✅ 独立 lane 已关闭，worktree 已回收。分支 \`${laneWorktree.branch}\` 已保留`
            + `${laneCloseResult.pushed ? '并推送到远端' : ''}，未自动合并。`,
          );
        } else if (laneCloseResult.status === 'cleanup_failed') {
          await sessionReply(
            rootId,
            '✅ lane 已关闭且持久化路由已撤销，但 worktree 删除失败。'
            + `请发送 \`/cleanup-wt ${laneCloseResult.cleanupJob.id}\` 重试。`,
          );
        } else if (laneCloseResult.status === 'push_failed') {
          await sessionReply(
            rootId,
            `⚠️ 分支推送失败，lane 和 worktree 均已保留：${laneCloseResult.error instanceof Error ? laneCloseResult.error.message : String(laneCloseResult.error)}`,
          );
        } else if (laneCloseResult.status === 'publication_unverified') {
          await sessionReply(
            rootId,
            '⚠️ 分支推送后仍检测到未发布提交或工作区变化，lane 和 worktree 均已保留，本次未关闭。',
          );
        } else if (laneCloseResult.status === 'retire_failed_after_close') {
          await sessionReply(
            rootId,
            `⚠️ 会话已关闭，但 lane 路由撤销失败（${laneCloseResult.result.status}`
            + `${'reason' in laneCloseResult.result ? `/${laneCloseResult.result.reason}` : ''}）。worktree 已保留，请人工处理。`,
          );
        } else if (laneCloseResult.status === 'close_residual') {
          await sessionReply(
            rootId,
            '⚠️ lane 会话已进入关闭流程，但仍存在未确认清理的运行时残留。'
            + '持久化路由与 worktree 均已保留，请先人工检查；本次不会继续回收。',
          );
        } else if (laneCloseResult.status === 'cleanup_changed') {
          await sessionReply(
            rootId,
            '⚠️ lane 会话已关闭且持久化路由已撤销，但回收前检测到 worktree 的 '
            + 'HEAD、索引、内容或发布状态发生变化。为避免丢失改动，worktree 已保留，请人工检查后清理。',
          );
        } else if (laneCloseResult.status === 'changed_after_close') {
          await sessionReply(
            rootId,
            '⚠️ lane 会话关闭期间 worktree 的 HEAD、索引、内容或发布状态发生变化。'
            + '持久化路由与 worktree 均已保留，未撤销、未删除；请检查新增改动后再处理。',
          );
        } else if (laneCloseResult.status === 'close_failed') {
          await sessionReply(
            rootId,
            `⚠️ lane 会话关闭失败，持久化路由与 worktree 均已保留：`
            + `${laneCloseResult.error instanceof Error ? laneCloseResult.error.message : String(laneCloseResult.error)}`,
          );
        } else if (laneCloseResult.status === 'close_refused') {
          await sessionReply(rootId, '⚠️ lane 会话未能安全关闭，持久化路由与 worktree 均已保留。');
        } else {
          await sessionReply(rootId, `⚠️ lane 状态发生变化，未完成关闭（${laneCloseResult.status}）。请重新发送 \`/lane close\`。`);
        }
        break;
      }

      case '/dismiss': {
        // durable primary 下，解散会话组必须由跨副本一致的控制面提交。
        // 这里仍是本地 session-store 路径；在接入 canonical control 前先 fail closed，
        // 避免任一副本单独删除会话或群组状态。
        if (coordinationModeIsPrimary()) {
          await sessionReply(rootId, t('cmd.dismiss.primary_unsupported', undefined, loc));
          break;
        }
        const appId = larkAppId ?? ds?.larkAppId;
        const chatId = message.chatId ?? ds?.chatId;
        if (!appId || !chatId || message.senderType !== 'user' || !message.senderId
          || !canOperateForCommandMessage(appId, chatId, message)) {
          await sessionReply(rootId, t(chatId && !isSessionGroup(chatId) ? 'cmd.dismiss.operator_only' : 'cmd.dismiss.owner_only', undefined, loc));
          break;
        }
        const dismissText = message.content.trim();
        const dismissHead = /^\/dismiss(?=\s|$)/i.exec(dismissText);
        let confirmedState: string | undefined;
        let keepChat = false;
        let validDismissArgs = !!dismissHead;
        for (const token of dismissHead ? dismissText.slice(dismissHead[0].length).trim().split(/\s+/).filter(Boolean) : []) {
          const confirm = /^--confirm=([a-f0-9]{64})$/i.exec(token);
          if (token.toLowerCase() === '--keep-chat' && !keepChat) keepChat = true;
          else if (confirm && confirmedState === undefined) confirmedState = confirm[1];
          else validDismissArgs = false;
        }
        if (!validDismissArgs) {
          await sessionReply(rootId, t('cmd.dismiss.usage', undefined, loc));
          break;
        }
        const result = await dismissSessionGroup({
          larkAppId: appId, chatId, rootId, chatType: message.chatType ?? ds?.chatType, senderId: message.senderId,
          confirmedState, disbandChat: !keepChat, activeSessions, botName: botDisplayName,
        });
        if (result.status === 'dismissed' || result.status === 'closed') {
          // A deleted group cannot receive the receipt. Keep-chat instead posts
          // the same worktree cleanup offer into the retained group, falling
          // back to a private notification only if that group reply fails.
          try {
            const offers = await offerWorktreeCleanup(appId, result.workingDirs);
            const receipt = buildDismissReceiptCard({
              offers,
              closedSessionCount: result.closedSessionCount,
              invokerOpenId: message.senderId,
              ordinaryGroup: result.ordinaryGroup,
              chatRetained: result.status === 'closed',
              loc,
            });
            if (result.status === 'closed') {
              // This card now has a group audience. The ordinary Lark transport
              // intentionally preserves host diagnostic paths, so apply the
              // explicit worktree privacy gate before posting visibly. Private
              // fallback keeps the original receipt for the authorized invoker.
              const groupReceipt = scrubWorktreeCardForAudience(
                appId, 'group', message.senderId, receipt, undefined, loc,
                [...result.workingDirs, ...offers.map(offer => offer.dir)],
              );
              try {
                await sessionReply(rootId, groupReceipt, 'interactive');
              } catch (groupError) {
                logger.warn(`[dismiss] retained-group receipt failed, revalidating before private receipt: ${groupError}`);
                // The group may have changed after finishDismissal's proof.
                // Never turn an unknown/gone chat into a private success claim.
                let retention: Awaited<ReturnType<typeof proveChatRetention>> = 'unconfirmed';
                try { retention = await proveChatRetention(appId, chatId); }
                catch (error) { logger.warn(`[dismiss] retained-chat private fallback proof failed: ${error}`); }
                if (retention === 'retained') {
                  await sendUserMessage(appId, message.senderId, receipt, 'interactive');
                } else {
                  await sendUserMessage(appId, message.senderId,
                    t('cmd.dismiss.retention_failed', undefined, loc), 'text');
                }
              }
            } else {
              await sendUserMessage(appId, message.senderId, receipt, 'interactive');
            }
          } catch (err) { logger.warn(`[dismiss] receipt failed: ${err}`); }
        } else if (result.status === 'confirm') {
          await sessionReply(rootId, buildDismissConfirmCard({
            chatId,
            invokerOpenId: message.senderId,
            confirmationState: result.disbandState,
            keepChatConfirmationState: result.keepChatState,
            rows: result.sessions.map(s => closeWorktreeSessionRow({ ...s.session, larkAppId: s.larkAppId }, s.resident, loc)),
            ordinaryGroup: result.ordinaryGroup,
            loc,
          }), 'interactive');
        } else if (result.status === 'peer_offline') {
          await sessionReply(rootId, t('cmd.dismiss.peer_offline', { bots: result.larkAppIds.map(botDisplayName).join('、') }, loc));
        } else {
          const reply = t(`cmd.dismiss.${result.status}`, undefined, loc);
          await sessionReply(rootId, reply + ('detail' in result && result.detail ? `\n${result.detail}` : ''));
        }
        break;
      }

      case '/close': {
        // primary 的无参数 /close 会在 daemon 入口转交 durable control。
        // 能落到这里的请求（含 /close wt 和卡片确认）都不能再执行本地关闭、
        // sibling 回收或 worktree 删除；否则其它副本仍会保留旧的权威状态。
        if (coordinationModeIsPrimary()) {
          await sessionReply(rootId, t('cmd.close.primary_unsupported', undefined, loc));
          break;
        }
        const closeArg = message.content.replace(/^\/close\s*/i, '').trim();
        const closeTokens = closeArg.split(/\s+/).filter(Boolean);
        const removeWorktree = /^(wt|worktree)$/i.test(closeTokens[0] ?? '');
        const confirmedWorktreeCleanup = removeWorktree && closeTokens.includes('--yes');
        const expectedWorktreeState = closeTokens.find(token => token.startsWith('--state='))?.slice('--state='.length);
        if (ds) {
          // Shared adopts never own the source conversation. Keep /close
          // backwards-compatible as the quick "leave this BotMux share" action,
          // but never present it as terminating the source App Server / tmux CLI.
          // This also deliberately takes precedence over `/close wt`: an adopted
          // source may still be using that worktree after BotMux disconnects, so
          // deleting it would be unsafe.
          if (isSharedAdoptSession(ds)) {
            const targetSessionId = ds.session.sessionId;
            const mutation = await tryWithBotTurnMutation(ds.larkAppId, SESSION_CLOSE_ADMISSION_TIMEOUT_MS, async () => {
              const current = [...activeSessions.values()].find(
                candidate => candidate.session.sessionId === targetSessionId,
              );
              if (!current || !isSharedAdoptSession(current)) return 'missing' as const;
              try {
                const result = await closeWorkerPoolSession(targetSessionId);
                if (!result.ok) return 'refused' as const;
                return result.outcome === 'closed' ? 'closed' as const : 'residual' as const;
              } catch {
                return 'refused' as const;
              }
            });
            if (!mutation.acquired) {
              await sessionReply(rootId, t('cmd.close.admission_busy', undefined, loc));
              break;
            }
            const detached = mutation.value;
            if (detached === 'missing') {
              await replyNoSession(replyHere, loc);
              break;
            }
            if (detached === 'refused') {
              await sessionReply(rootId, t('cmd.detach.failed', undefined, loc));
              break;
            }
            if (detached === 'residual') {
              await sessionReply(rootId, t('cmd.detach.residual', undefined, loc));
              break;
            }
            await sessionReply(
              rootId,
              t(
                ds.session.sharedServer?.transport === 'agy-connect'
                  ? 'cmd.detach.antigravity_shared_server_success'
                  : ds.session.existingAppServerEndpoint
                    ? 'cmd.detach.existing_app_server_success'
                    : 'cmd.detach.success',
                undefined,
                loc,
              ),
            );
            logger.info(`[${logTag}] /close treated as shared-adopt disconnect`);
            break;
          }
          let worktreeDir = ds.workingDir ?? ds.session.workingDir;
          let worktreeMain: string | undefined;
          let initialWorktreeFingerprint: string | undefined;
          let siblingSessions: import('../types.js').Session[] = [];
          if (removeWorktree) {
            if (ds.scope !== 'thread') {
              await sessionReply(rootId, t('cmd.close.worktree_thread_only', undefined, loc));
              break;
            }
            const containingRoot = worktreeDir ? await worktreeRootFor(worktreeDir) : null;
            if (!containingRoot || !(await isLinkedWorktree(containingRoot))) {
              await sessionReply(rootId, t('cmd.close.worktree_not_linked', undefined, loc));
              break;
            }
            worktreeDir = containingRoot;
            worktreeMain = await mainWorktreeFor(worktreeDir);
            try {
              siblingSessions = sessionStore.findActiveSessionsByWorkingDirStrict(worktreeDir)
                .filter(s => s.sessionId !== ds.session.sessionId);
            } catch (err) {
              const reason = err instanceof Error ? err.message : String(err);
              logger.warn(`[${logTag}] worktree cleanup inventory unavailable: ${reason}`);
              await sessionReply(rootId, `⚠️ 无法完整读取同 worktree 会话清单，已取消删除：${scrubCommandReceipt(reason, worktreeDir, ...attachedHostDiagnosticPaths(err))}`);
              break;
            }
            const untrustedSibling = siblingSessions.find(sibling =>
              sibling.larkAppId
              && sibling.larkAppId !== ds.larkAppId
              && !trustedTeamBotApp(ds.larkAppId, sibling.larkAppId));
            if (untrustedSibling) {
              logger.warn(
                `[${logTag}] refusing worktree cleanup across untrusted bot app ${untrustedSibling.larkAppId}`,
              );
              await sessionReply(rootId, '⚠️ 同 worktree 中存在不属于可信团队的 Bot 会话，已取消删除。');
              break;
            }
            const safety = await worktreeSafetyStatus(worktreeDir);
            initialWorktreeFingerprint = safety.fingerprint;
            const confirmationState = closeWorktreeConfirmationState({
              sessionId: ds.session.sessionId,
              worktreeDir,
              siblingSessionIds: siblingSessions.map(s => s.sessionId),
              safetyFingerprint: safety.fingerprint,
              invokerOpenId: message.senderId,
            });
            if (!confirmedWorktreeCleanup || expectedWorktreeState !== confirmationState) {
              if (confirmedWorktreeCleanup) {
                await sessionReply(rootId, t('cmd.close.worktree_state_changed', undefined, loc));
              }
              const confirmCard = buildCloseWorktreeConfirmCard({
                rootId,
                sessionId: ds.session.sessionId,
                // Display only; the confirmation state above binds the raw path.
                worktreeDir: scrubCommandReceipt(worktreeDir, worktreeDir),
                sessions: [ds.session, ...siblingSessions],
                dirty: safety.dirty,
                uncommittedCount: safety.uncommittedCount,
                uncommittedFiles: safety.uncommittedFiles,
                ignoredCount: safety.ignoredCount,
                ignoredFiles: safety.ignoredFiles,
                ahead: safety.ahead,
                unpushedCommits: safety.unpushedCommits,
                invokerOpenId: message.senderId,
                confirmationState,
                loc,
              });
              await sessionReply(rootId, confirmCard, 'interactive');
              break;
            }
          }
          const targetSessionId = ds.session.sessionId;
          let closedCardReceipt: Promise<boolean> | undefined;
          const mutation = await tryWithBotTurnMutation(ds.larkAppId, SESSION_CLOSE_ADMISSION_TIMEOUT_MS, async () => {
            // Re-resolve the exact session after all peer admissions drain. A
            // relay may have moved it to another key while this command was
            // admitted; closeSession removes its current identity, never the
            // stale root key from this message.
            const current = [...activeSessions.values()].find(
              candidate => candidate.session.sessionId === targetSessionId,
            );
            if (!current) return undefined;
            // Capture the closed-session card BEFORE closeWorkerPoolSession —
            // it reads the live session's identity off `current`.
            const card = await buildClosedSessionCardAsync(current, localeForBot(current.larkAppId));
            const privateCard = getBot(current.larkAppId).config.privateCard === true;
            let closeResult;
            try {
              // closeWorkerPoolSession proves fail-closed backing teardown
              // before mutating any registry/store state, throwing when it
              // cannot verify it. Surface that so the active record is kept
              // for retry instead of being silently dropped.
              const closeArgs: Parameters<typeof closeWorkerPoolSession> = privateCard
                ? [targetSessionId, { cardVisibility: 'private', explicitClose: true, onArchiveError: error => sessionReply(rootId, `⚠️ Botmux 会话已关闭，Codex 归档失败：${error}`) }]
                : [targetSessionId, { explicitClose: true, onArchiveError: error => sessionReply(rootId, `⚠️ Botmux 会话已关闭，Codex 归档失败：${error}`) }];
              if (!privateCard && !removeWorktree && current.chatType === 'group' && current.scope === 'thread'
                  && current.session.rootMessageId === rootId
                  && (!deps.invocationReplyTarget || (deps.invocationReplyTarget.mode === 'thread'
                    && deps.invocationReplyTarget.rootMessageId === rootId))) {
                closeArgs[1]!.onClosedCardQueued = (receipt, targetKey) => {
                  if (targetKey === replyTargetKey({ mode: 'thread', rootMessageId: rootId })) closedCardReceipt = receipt;
                };
              }
              closeResult = await closeWorkerPoolSession(...closeArgs);
            } catch (err) {
              return { status: 'teardown_failed' as const, err };
            }
            // A remote backend (riff / mojo) that could not prove its remote
            // session was cancelled RETURNS a retryable failure rather than
            // throwing, and deliberately leaves the row active. Reporting
            // "closed" here is exactly the lie that fix meant to remove: the
            // remote session would still be running and holding the credential.
            if (!closeResult.ok) {
              return { status: 'close_refused' as const, result: closeResult };
            }
            if (closeResult.outcome === 'closed_with_residual') {
              // Local row IS closed, so this is not a failure — but a remote
              // session was deliberately left running, and the ordinary "closed"
              // card would imply everything is gone.
              return {
                status: 'closed_with_residual' as const,
                current,
                card,
                residual: closeResult.residual,
              };
            }
            return { status: 'closed' as const, current, card, privateCard };
          });
          if (!mutation.acquired) {
            await sessionReply(rootId, t('cmd.close.admission_busy', undefined, loc));
            break;
          }
          const closed = mutation.value;
          if (!closed) {
            await replyNoSession(replyHere, loc);
            break;
          }
          if (closed.status === 'teardown_failed') {
            logger.error(`[${logTag}] Refused /close because backing teardown was not verified: ${closed.err}`);
            await sessionReply(
              rootId,
              `⚠️ 会话关闭失败，已保留 active 记录以便重试：${closed.err instanceof Error ? closed.err.message : String(closed.err)}`,
            );
            break;
          }
          if (closed.status === 'closed_with_residual') {
            const isLegacyTMates = closed.residual.reason === LEGACY_TMATES_RESIDUAL_REASON;
            const isLocal = closeResidualIsLocal(closed.residual);
            logger.warn(
              `[${logTag}] session closed locally with residual (${closed.residual.reason}); `
              + `${isLocal ? 'local host subtree unproven' : `remote lineage ${closed.residual.taskId} NOT cancelled`}; `
              + 'manual cleanup required',
            );
            if (isLegacyTMates) {
              const content = '✅ 会话已在本地关闭，聊天记录保留。\n'
                + `⚠️ ${closeResidualClause(closed.residual)}`;
              const ownerOpenId = closed.current.session.ownerOpenId
                ?? getOwnerOpenId(closed.current.larkAppId)
                ?? getConfiguredOwnerOpenId(closed.current.larkAppId);
              const delivery = await deliverLegacyTMatesNoticeWithFallback({
                primary: () => sessionReply(rootId, content),
                fallback: () => ownerOpenId
                  ? sendUserMessage(closed.current.larkAppId, ownerOpenId, content, 'text')
                  : Promise.resolve(''),
                acknowledge: () => sessionStore.clearLegacyTMatesRetirementNotice(targetSessionId, {
                  remoteTaskIds: legacyTMatesResidualTaskIds(closed.residual),
                }),
                onError: error => logger.warn(
                  `[${logTag}] legacy TMates close delivery/ack issue: `
                  + `${error instanceof Error ? error.message : String(error)}`,
                ),
              });
              if (delivery === 'pending') logger.warn(`[${logTag}] legacy TMates close notice remains undelivered`);
              // Reconcile on every outcome: delivery may be reported delivered
              // while the durable ack write failed, or another surface already acked.
              scheduleLegacyTMatesRetirementRetry(targetSessionId);
              break;
            }
            await sessionReply(
              rootId,
              isLocal
                ? '✅ 会话已在本地关闭，远端会话已取消。\n'
                  + '⚠️ 但**本机可能残留带凭证的子进程未确认终止**'
                  + `（${describeCloseResidual(closed.residual)}）——**请人工核查该主机进程**。`
                  + 'device-isolation 会保留隔离直到主机重启或 `botmux mojo-containment revoke`。'
                : '✅ 会话已在本地关闭。\n'
                  + `⚠️ 但远端会话 \`${closed.residual.taskId}\` **未被取消** —— 它的控制面无法验证`
                  + '（quarantined），盲目取消可能打到别的租户，因此保留下来。**需要人工清理**，'
                  + '否则它会继续占用云端沙箱并持有已注入的凭据。',
            );
            break;
          }
          if (closed.status === 'close_refused') {
            logger.error(
              `[${logTag}] Refused /close: remote session cancellation not proven `
              + `(${closed.result.error}); active record kept for retry`,
            );
            await sessionReply(
              rootId,
              closed.result.taskId
                ? t('cmd.close.refused_with_task', {
                    error: closed.result.error,
                    taskId: closed.result.taskId,
                  }, loc)
                : t('cmd.close.refused', { error: closed.result.error }, loc),
            );
            break;
          }
          // Run only after a clean explicit close, never on crash/restart/refusal.
          // The already-closed session and its receipt do not wait for OAuth/IM.
          const closeTagging = pluginCommandGateway.replacesCloseTag(closed.current.larkAppId)
            ? Promise.resolve({ status: 'skipped' as const })
            : tagClosedSessionGroup(closed.current.larkAppId, closed.current.chatId, targetSessionId);
          void closeTagging
            .catch(() => ({ status: 'failed' as const }))
            .then(async result => {
              if (result.status !== 'skipped') {
                try {
                  await sessionReply(rootId, result.status === 'updated'
                    ? t('cmd.close.tag_updated', { name: result.name }, loc)
                    : t('cmd.close.tag_failed', undefined, loc));
                } catch (error) { logger.warn(`[${logTag}] close tag receipt failed: ${error}`); }
              }
              const outcomes = await pluginCommandGateway.afterClose({
                larkAppId: closed.current.larkAppId, eventId: message.messageId, issuedAt: Number(message.createTime) || Date.now(),
                command: '/close', args: '',
                chat: { chatId: closed.current.chatId, chatType: closed.current.session.chatType ?? message.chatType ?? null, anchor: rootId },
                sender: { openId: message.senderId ?? null, unionId: message.senderUnionId ?? null },
                privileges: { canTalk: true, canOperate: canOperateForCommandMessage(closed.current.larkAppId, closed.current.chatId, message) },
                locale: loc,
              });
              for (const outcome of outcomes) {
                if (!outcome.ok) await sessionReply(rootId, '会话已关闭，但插件后续操作未确认，请检查群分类。');
                else if (outcome.reply?.kind === 'text') await sessionReply(rootId, outcome.reply.text);
              }
            }).catch(err => logger.warn(`[${logTag}] close tag notification failed: ${err}`));
          // 「会话已关闭」卡片优先「仅自己可见」：普通群顶层走 ephemeral 只发给
          // 执行 /close 的本人；若本命令从折叠到 chat-scope 的真实话题触发，则
          // invocationReplyTarget 让 helper 跳过无 thread 锚点的 ephemeral，回原话题。
          try {
            if (closed.privateCard) {
              const { sendEphemeralCard } = await import('../im/lark/client.js');
              for (const openId of resolvePrivateCardAudience(closed.current)) {
                await sendEphemeralCard(closed.current.larkAppId, closed.current.chatId, openId, closed.card)
                  .catch(err => logger.warn(`[${logTag}] private close card delivery failed: ${err}`));
              }
            } else if (closedCardReceipt && await closedCardConfirmed(closedCardReceipt)) {
              await sessionReply(rootId, t('card.status.session_closed', undefined, loc), 'text');
            } else {
              // The live card's closing PATCH may land far above the /close
              // message, so the operator also gets a confirmation where they typed.
              await deliverEphemeralOrReply(
                closed.current,
                message.senderId,
                closed.card,
                'interactive',
                () => sessionReply(rootId, closed.card, 'interactive'),
                deps.invocationReplyTarget,
              );
            }
          } catch (err) {
            if (!removeWorktree) throw err;
            // The session is already durably closed. For an explicitly confirmed
            // worktree cleanup, notification delivery must not strand sibling
            // sessions or the owned worktree; ordinary /close retains its existing
            // outer error handling.
            logger.warn(`[${logTag}] closed-session card delivery failed after close: ${err instanceof Error ? err.message : err}`);
          }
          if (removeWorktree && worktreeMain && worktreeDir) {
            let closedSiblings = 0;
            const siblingCloseFailures: string[] = [];
            for (const sibling of siblingSessions) {
              if (!sibling.larkAppId) {
                logger.warn(`[${logTag}] sibling session ${sibling.sessionId} has no owning app; blocking worktree removal`);
                siblingCloseFailures.push(sibling.sessionId);
                continue;
              }
              if (sibling.larkAppId === ds.larkAppId) {
                try {
                  const result = await closeWorkerPoolSession(sibling.sessionId, { explicitClose: true, onArchiveError: error => sessionReply(rootId, `⚠️ Botmux 会话已关闭，Codex 归档失败：${error}`) });
                  if (result.ok && result.outcome === 'closed') closedSiblings++;
                  else siblingCloseFailures.push(sibling.sessionId);
                } catch (err) {
                  logger.warn(`[${logTag}] failed to close sibling session ${sibling.sessionId}: ${err instanceof Error ? err.message : err}`);
                  siblingCloseFailures.push(sibling.sessionId);
                }
                continue;
              }
              const daemon = findOnlineDaemon(sibling.larkAppId);
              if (!daemon) {
                logger.warn(`[${logTag}] sibling session ${sibling.sessionId} owner daemon offline (app=${sibling.larkAppId})`);
                siblingCloseFailures.push(sibling.sessionId);
                continue;
              }
              try {
                const res = await fetchDaemonIpc(daemon.ipcPort, `/api/sessions/${encodeURIComponent(sibling.sessionId)}/close`, { method: 'POST' });
                const body = await res.json().catch(() => undefined);
                if (body?.archiveError) await sessionReply(rootId, `⚠️ Botmux 会话已关闭，Codex 归档失败：${body.archiveError}`);
                const residual = res.ok ? parseCloseResidual(body) : undefined;
                if (res.ok && !residual) closedSiblings++;
                else {
                  const reason = residual ? `residual=${describeCloseResidual(residual)}` : `http_${res.status}`;
                  logger.warn(`[${logTag}] sibling close ${sibling.sessionId} not fully closed: ${reason}`);
                  siblingCloseFailures.push(sibling.sessionId);
                }
              } catch (err) {
                logger.warn(`[${logTag}] sibling close ${sibling.sessionId} threw: ${err instanceof Error ? err.message : err}`);
                siblingCloseFailures.push(sibling.sessionId);
              }
            }
            if (siblingCloseFailures.length > 0) {
              await sessionReply(rootId, t('cmd.close.worktree_sibling_close_failed', {
                path: scrubCommandReceipt(worktreeDir, worktreeDir),
                count: String(siblingCloseFailures.length),
              }, loc));
              break;
            }
            const removal = await withWorktreeTargetLock(worktreeDir, async () => {
              const finalSafety = await worktreeSafetyStatus(worktreeDir);
              const finalInventory = sessionStore.findActiveSessionsByWorkingDirStrict(worktreeDir);
              if (finalSafety.fingerprint !== initialWorktreeFingerprint || finalInventory.length > 0) {
                return {
                  status: 'changed' as const,
                  contentChanged: finalSafety.fingerprint !== initialWorktreeFingerprint,
                  safetyFingerprint: finalSafety.fingerprint,
                };
              }
              try {
                await removeRepoWorktree(worktreeMain, worktreeDir);
                return { status: 'removed' as const };
              } catch (error) {
                return { status: 'failed' as const, error, safetyFingerprint: finalSafety.fingerprint };
              }
            });
            if (removal.status === 'changed') {
              if (removal.contentChanged) {
                const job = putWorktreeCleanupJob(config.session.dataDir, {
                  larkAppId: ds.larkAppId,
                  worktreeMain,
                  worktreeDir,
                  safetyFingerprint: removal.safetyFingerprint,
                  error: 'worktree content changed after sessions closed',
                });
                await sessionReply(
                  rootId,
                  '⚠️ 关闭会话后 worktree 内容发生变化，已取消删除。'
                  + `请检查后发送 \`/cleanup-wt ${job.id}\` 重试。`,
                );
              } else {
                await sessionReply(rootId, '⚠️ 关闭会话后仍检测到活动会话，已取消删除。请稍后重试 `/close wt`。');
              }
              break;
            }
            if (removal.status === 'failed') {
              const error = removal.error instanceof Error ? removal.error.message : String(removal.error);
              const job = putWorktreeCleanupJob(config.session.dataDir, {
                larkAppId: ds.larkAppId,
                worktreeMain,
                worktreeDir,
                safetyFingerprint: removal.safetyFingerprint,
                error,
              });
              await sessionReply(
                rootId,
                `${t('cmd.close.worktree_remove_failed', {
                  path: scrubCommandReceipt(worktreeDir, worktreeDir),
                  error: scrubCommandReceipt(error, worktreeDir, worktreeMain, ...attachedWorktreePaths(removal.error)),
                }, loc)}\n` + `已保存清理任务，可稍后发送 \`/cleanup-wt ${job.id}\` 重试。`,
              );
            } else {
              await sessionReply(rootId, t('cmd.close.worktree_removed', {
                path: scrubCommandReceipt(worktreeDir, worktreeDir), count: closedSiblings,
              }, loc));
            }
          }
          logger.info(`[${logTag}] Session closed by /close command${removeWorktree ? ' with worktree cleanup' : ''}`);
        } else {
          await replyNoSession(replyHere, loc);
        }
        break;
      }

      case '/insight': {
        if (!ds) {
          await replyNoSession(replyHere, loc);
          break;
        }
        // owner-only：与 /card /term 同一 operator 门（开放模式下 owner 通过；
        // 仅对话授权的 grantee 不算 operator）。无权限直接不回内容。
        if (!canOperate(larkAppId!, ds.chatId, message.senderId)) {
          await sessionReply(rootId, t('cmd.insight.operator_only', undefined, loc));
          break;
        }
        // 卡片只取 summary（聚合 + 规则建议）；span 明细留给 dashboard Insight tab。
        // buildSafeInsightReport 同步、只读、自带 fail-closed 脱敏，raw 永不进结构。
        let insightBotCliId: CliId | undefined;
        try {
          const insightAppId = ds.larkAppId ?? ds.session.larkAppId ?? larkAppId;
          insightBotCliId = insightAppId ? getBot(insightAppId)?.config?.cliId : undefined;
        } catch { /* unregistered bot id */ }
        const insightCliId = ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId ?? insightBotCliId ?? 'unknown';
        const insightTraeHome = liveTraexHomeForDaemonSession(ds);
        const report = buildSafeInsightReport({
          cliId: insightCliId,
          sessionId: ds.session.sessionId,
          cliSessionId: ds.session.cliSessionId,
          cwd: ds.session.workingDir,
          larkAppId: ds.larkAppId ?? ds.session.larkAppId,
          ...(ds.session.backendType ? { backendType: ds.session.backendType } : {}),
          ...(insightTraeHome ? { traeHome: insightTraeHome } : {}),
        }, { detail: 'summary' });
        await sessionReply(rootId, formatInsightCard(report, loc));
        break;
      }


      case '/connections': {
        // Cross-chat titles and links belong only in the owner's private chat.
        if (!larkAppId || chatType !== 'p2p' || (message.chatType && message.chatType !== 'p2p')
          || message.senderType !== 'user' || !message.senderId || message.senderId !== getStrictOwnerOpenId(larkAppId)
          || isKnownPeerBot(config.session.dataDir, larkAppId, message.senderId)) {
          await replyHere(t('cmd.connections.denied', undefined, loc));
          break;
        }
        // A primary replica has only its own inventory and cannot handle /detach.
        if (coordinationModeIsPrimary()) {
          await replyHere(t('cmd.connections.primary_unsupported', undefined, loc));
          break;
        }
        let cards: string[];
        try {
          cards = await buildConnectionCards(larkAppId, activeSessions, normalizeBrand(getBot(larkAppId).config.brand), loc);
        } catch {
          logger.warn('[/connections] failed to load shared connections');
          await replyHere(t('cmd.connections.unavailable', undefined, loc));
          break;
        }
        if (!cards.length) await replyHere(t('cmd.connections.empty', undefined, loc));
        for (const card of cards) await sessionReply(rootId, card, 'interactive');
        break;
      }

      case '/detach':
      case '/disconnect': {
        // detach/disconnect 仍直接关闭本副本的 worker。primary 模式下必须等
        // canonical control 接线后才能开放，否则会制造跨副本可见性分叉。
        if (coordinationModeIsPrimary()) {
          await sessionReply(rootId, t('cmd.detach.primary_unsupported', undefined, loc));
          break;
        }
        // 文字版的"⏏ 断开"按钮：共享接入会话适用。
        //   - tmux adopt：BotMux 停止观察外部终端，不结束原 CLI；
        //   - existing App Server adopt：BotMux 停止自己的 `codex --remote`
        //     第二客户端，不结束 Codex App 或开发机上的 App Server。
        // 两种模式都只移除 BotMux 这一侧，不接管来源会话。
        if (!ds) {
          await replyNoSession(replyHere, loc);
          break;
        }
        const existingAppServerAdopt = !!ds.session.existingAppServerEndpoint;
        const antigravitySharedServerAdopt = ds.session.sharedServer?.transport === 'agy-connect';
        if (!isSharedAdoptSession(ds)) {
          await sessionReply(rootId, t('cmd.detach.not_adopted', undefined, loc));
          break;
        }
        const closedSessionId = ds.session.sessionId;
        const detachMutation = await tryWithBotTurnMutation(ds.larkAppId, SESSION_CLOSE_ADMISSION_TIMEOUT_MS, async () => {
          const current = [...activeSessions.values()].find(
            candidate => candidate.session.sessionId === closedSessionId,
          );
          if (!current || !isSharedAdoptSession(current)) return 'missing' as const;
          try {
            const result = await closeWorkerPoolSession(closedSessionId);
            if (!result.ok) return 'refused' as const;
            return result.outcome === 'closed' ? 'closed' as const : 'residual' as const;
          } catch {
            return 'refused' as const;
          }
        });
        if (!detachMutation.acquired) {
          await sessionReply(rootId, t('cmd.close.admission_busy', undefined, loc));
          break;
        }
        const detached = detachMutation.value;
        if (detached === 'missing') {
          await replyNoSession(replyHere, loc);
          break;
        }
        if (detached === 'refused') {
          await sessionReply(rootId, t('cmd.detach.failed', undefined, loc));
          break;
        }
        if (detached === 'residual') {
          await sessionReply(rootId, t('cmd.detach.residual', undefined, loc));
          break;
        }
        await sessionReply(
          rootId,
          t(
            antigravitySharedServerAdopt
              ? 'cmd.detach.antigravity_shared_server_success'
              : existingAppServerAdopt
                ? 'cmd.detach.existing_app_server_success'
                : 'cmd.detach.success',
            undefined,
            loc,
          ),
        );
        logger.info(
          `[${logTag}] Detached ${antigravitySharedServerAdopt ? 'Antigravity shared server' : existingAppServerAdopt ? 'existing App Server' : 'terminal'} adopt by ${cmd} command`,
        );
        break;
      }

      case '/restart': {
        if (ds) {
          if (blocksAdoptRestart(ds)) {
            await sessionReply(rootId, t('card.action.adopt_no_restart', undefined, loc));
            break;
          }
          // ALL remote backends: destroy-and-respawn severs or replaces the
          // remote lineage. The riff-only guard let mojo /restart through to
          // restartCliProcess, which cancels the remote session and cold-boots
          // a context-less replacement (third-round review, gate 4).
          if (isRemoteBackendSession(ds)) {
            logger.info(`[${logTag}] Rejected /restart for remote backend session`);
            await sessionReply(rootId, t('cmd.restart.remote_unsupported', undefined, loc));
            break;
          }
          // The session cannot start where it is (its working directory is
          // gone, or only a first message waiting for one holds it): a restart
          // would only be refused. Guide to a directory instead.
          if (await answerRestartWithoutWorkingDir(ds, content => sessionReply(rootId, content), {
            sessionReply: (rid, content, msgType) => sessionReply(rid, content, msgType),
            lastRepoScan,
          })) {
            break;
          }
          // Codex App: an accepted-but-unsettled dispatch still owns the turn
          // route. requestSessionRestart does not itself gate on dispatch
          // ownership, so reject here before the coordinator tears the worker
          // down (mirrors the card-handler restart path).
          if (hasNonActivationSessionMutationOwnership(ds)) {
            await sessionReply(
              rootId,
              restartBlockedMessage(ds),
            );
            break;
          }
          if (isSessionTransferring(ds)) {
            await replyTransferInProgress(replyHere, loc);
            break;
          }
          const cliName = sessionCliDisplayName(ds);
          requestSessionRestart(ds, {
            source: 'slash',
            notify: restartStatusCardNotifier({
              larkAppId: ds.larkAppId,
              sessionId: ds.session.sessionId,
              render: status => buildRestartStatusCard({ status, cliName, source: 'slash', locale: loc }),
              post: card => sessionReply(rootId, card, 'interactive'),
            }),
          }, { allowUnconfirmedActivationReplay: true });
          logger.info(`[${logTag}] Restart by /restart command`);
        } else {
          await replyNoSession(replyHere, loc);
        }
        break;
      }

      case '/stop': {
        if (!ds) {
          await replyNoSession(replyHere, loc);
          break;
        }
        if (markReportReplyInput(ds.session, message.messageId)) sessionStore.updateSession(ds.session);
        if (isSessionTransferring(ds)) {
          await replyTransferInProgress(replyHere, loc);
          break;
        }
        const effectiveCliId = ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId ?? getBot(ds.larkAppId).config.cliId;
        if (ds.session.pendingForkSession && effectiveCliId === 'antigravity') {
          await sessionReply(rootId, t('cmd.stop.fork_pending', undefined, loc));
          break;
        }
        const isRemoteRunner = (ds.initConfig?.backendType ?? ds.session.backendType) === 'remote-runner'
          || effectiveCliId === 'remote-runner';
        const settleCancelledPreparationCard = async (turnId: string | undefined): Promise<void> => {
          if (!turnId) return;
          try {
            const { settleTurnReplyPreparationStage } = await import('./turn-reply-card.js');
            await settleTurnReplyPreparationStage(
              ds,
              turnId,
              rootId,
              t('cmd.stop.stopped', undefined, loc),
              { phase: 'cancelled', existingOnly: true },
            );
          } catch { /* best-effort card settle */ }
        };
        const preCancelledOpening = consumePreAdmissionMessageStop(ds, message.messageId);
        if (preCancelledOpening.matched) {
          if (!preCancelledOpening.committed) {
            if (!ds.pendingRepo || (ds.worker && !ds.worker.killed)) {
              await sessionReply(rootId, t('cmd.stop.unknown', undefined, loc));
              break;
            }
            const res = commitPendingOpeningCancellation(
              ds,
              preCancelledOpening.turnId ? { expectedTurnId: preCancelledOpening.turnId } : undefined,
            );
            if (!res.cancelled) {
              await sessionReply(rootId, t('cmd.stop.unknown', undefined, loc));
              break;
            }
          }
          await settleCancelledPreparationCard(preCancelledOpening.turnId);
          logger.info(`[${logTag}] /stop: cancelled pending pre-start opening (pre-admission)`);
          await sessionReply(rootId, t('cmd.stop.stopped', undefined, loc));
          break;
        }
        if (isPendingOpeningStopEligible(ds, {
          effectiveCliId,
          isRemoteRunner,
          isRemoteCli: isRemoteCliId(effectiveCliId),
          isRemoteBackend: isRemoteBackendSession(ds),
          isSessionTransferring: false,
        })) {
          const res = commitPendingOpeningCancellation(ds);
          if (!res.cancelled) {
            await sessionReply(rootId, t('cmd.stop.unknown', undefined, loc));
            break;
          }
          await settleCancelledPreparationCard(res.turnId);
          logger.info(`[${logTag}] /stop: cancelled pending pre-start opening`);
          await sessionReply(rootId, t('cmd.stop.stopped', undefined, loc));
          break;
        }
        if (effectiveCliId === 'codex-app' && !isRemoteBackendSession(ds)) {
          const preCancelled = consumeCancelledQuotaFallbackSwitchMessageId(ds, message.messageId);
          const liveCancelled = !!ds.worker && !ds.worker.killed && cancelQuotaFallbackChainSwitch(ds, { worker: ds.worker });
          const cancelledFallbackSwitch = preCancelled || liveCancelled;
          const status = await interruptCodexAppTurn(ds);
          const replyText = cancelledFallbackSwitch
            ? (status === 'stale_turn'
                ? t('worker.quota_chain.stop_cancelled', undefined, loc)
                : `${t(`cmd.stop.app_${status}`, undefined, loc)}\n${t('worker.quota_chain.stop_cancelled', undefined, loc)}`)
            : t(`cmd.stop.app_${status}`, undefined, loc);
          await sessionReply(rootId, replyText);
          break;
        }
        if (isRemoteRunner) {
          if (!ds.worker || ds.worker.killed) {
            await sessionReply(rootId, t('cmd.stop.no_active_turn', undefined, loc));
            break;
          }
          if (ds.activeTurnControls?.worker === ds.worker && !ds.activeTurnControls.interrupt) {
            await sessionReply(rootId, t('cmd.stop.unsupported', undefined, loc));
            break;
          }
          const stopBudgetMs = 15_000;
          // Lark stamps create_time as a millisecond epoch STRING on both the
          // event and REST shapes (LarkMessage.createTime is `string`); a
          // typeof === 'number' guard would therefore always yield undefined
          // and silently disable the successor-turn clock guard in the
          // backend's interruptActiveTurn. Coerce like the /close plugin
          // gateway path below.
          const issuedAtMs = Number(message.createTime);
          const issuedAt = Number.isFinite(issuedAtMs) && issuedAtMs > 0 ? issuedAtMs : undefined;
          const stopped = await stopActiveWorkerTurn(ds, stopBudgetMs, issuedAt);
          logger.info(`[${logTag}] /stop (remote-runner): ${stopped.outcome}${stopped.turnId ? ` turn=${stopped.turnId.slice(0, 8)}` : ''}`);
          const replyText = stopped.outcome === 'unconfirmed'
            ? t('cmd.stop.unconfirmed', { seconds: Math.round(stopBudgetMs / 1_000) }, loc)
            : t(`cmd.stop.${stopped.outcome}`, undefined, loc);
          await sessionReply(rootId, replyText);
          break;
        }
        if (ds.initConfig?.codexRpcInput === true || isRemoteCliId(effectiveCliId) || isRemoteBackendSession(ds)) {
          await sessionReply(rootId, t('cmd.stop.unsupported', undefined, loc));
          break;
        }
        const cancelledAgyReplay = cancelAntigravityRotationReplay(ds.antigravityRotation);
        consumeCancelledQuotaFallbackSwitchMessageId(ds, message.messageId);
        if (!ds.worker || ds.worker.killed) {
          if (cancelledAgyReplay) {
            await sessionReply(rootId, t('worker.agy_rotate.stop_cancelled', undefined, loc));
            break;
          }
          if (ds.session.executionCapacity?.phase === 'reconciliation_required') {
            const larkStampedBot = message.senderType === 'app' || message.senderType === 'bot';
            const botSender = scheduleOperateContext?.botSender
              ?? (larkStampedBot || isKnownPeerBot(config.session.dataDir, ds.larkAppId, message.senderId));
            const actorOpenId = scheduleOperateContext?.openId ?? message.senderId;
            const trustedUnion = scheduleOperateContext
              ? scheduleOperateContext.trustUnionId
              : botSender ? message.senderUnionId : undefined;
            const senderAppId = scheduleOperateContext
              ? scheduleOperateContext.trustAppId
              : larkStampedBot ? message.senderAppId : undefined;
            let canClose = true;
            try {
              canClose = botSender
                ? botCanRunDaemonCommand({
                    larkAppId: ds.larkAppId,
                    chatId: ds.chatId,
                    senderOpenId: actorOpenId,
                    senderUnionId: trustedUnion,
                    cmd: '/close',
                    chatType: ds.chatType,
                    senderAppId,
                    larkStampedBotSender: larkStampedBot,
                  })
                : humanCanRunDaemonCommand(
                    ds.larkAppId,
                    ds.chatId,
                    actorOpenId ?? '',
                    message.senderUnionId,
                    '/close',
                    ds.chatType,
                  );
            } catch {
              canClose = false;
            }
            await sessionReply(
              rootId,
              t(
                canClose
                  ? 'worker.execution_capacity_rejected.reconciliation_required'
                  : 'worker.execution_capacity_rejected.reconciliation_required_contact_admin',
                undefined,
                loc,
              ),
            );
            break;
          }
          await sessionReply(rootId, t('cmd.stop.no_worker', undefined, loc));
          break;
        }
        const waiting = stopWaitsForStart(ds);
        sendWorkerSessionInput(ds, { type: 'term_action', key: 'ctrlc' });
        if (waiting) {
          await sessionReply(rootId, t('cmd.stop.waiting', undefined, loc));
          break;
        }
        logger.info(`[${logTag}] /stop: ^C sent (session kept alive${cancelledAgyReplay ? ', cancelled in-flight agy rotation replay' : ''})`);
        await sessionReply(
          rootId,
          cancelledAgyReplay
            ? `${t('cmd.stop.sent', { cliName: sessionCliDisplayName(ds) }, loc)}\n${t('worker.agy_rotate.stop_cancelled', undefined, loc)}`
            : t('cmd.stop.sent', { cliName: sessionCliDisplayName(ds) }, loc),
        );
        break;
      }

      case '/cd': {
        // 个人助理模式：cwd = owner 的 work/，不可换（换了就出 owner 子树）。
        if (ds?.session.assistantOwnerOpenId) {
          await sessionReply(rootId, t('cmd.assistant.cwd_locked', undefined, loc));
          break;
        }
        const targetPath = message.content.replace(/^\/cd\s*/i, '').trim();
        if (!targetPath) {
          await sessionReply(rootId, t('cmd.cd.usage', undefined, loc));
          break;
        }
        if (!ds) {
          await replyNoSession(replyHere, loc);
          break;
        }
        if (isSessionTransferring(ds)) {
          await replyTransferInProgress(replyHere, loc);
          break;
        }
        // A live remote worker (Riff OR Mojo) owns a remote lineage rooted in
        // its original cwd. killWorker refuses unprepared live retirement for
        // EVERY remote backend, so persisting a new cwd here would report
        // success while the live generation keeps running against the old
        // directory — the exact split brain the riff-only guard used to allow
        // for mojo (P1-a).
        if (isRemoteBackendSession(ds)) {
          await sessionReply(rootId, t('cmd.cd.remote_unsupported', undefined, loc));
          break;
        }
        // #4961: /cd resolves the target to an absolute path and echoes it in
        // success/validation replies posted to the same anchor. Decide the
        // audience once for the whole case; group/topic always redact, a
        // strict allowlist admin in p2p keeps the raw diagnostics.
        const cdRedact = worktreeNoticeRedacted(ds.larkAppId, ds.chatType, message.senderId);
        // literalPaths are the exact values interpolated into the template:
        // literal replacement keeps space-containing paths whole and leaves
        // the `/cd <路径>` command example untouched.
        const scrubCd = (s: string, ...literalPaths: Array<string | undefined>): string =>
          cdRedact ? scrubWorktreeNoticeText(ds.larkAppId, s, undefined, loc, literalPaths) : s;
        // Only a first message refused for its missing directory holds the
        // session: no turn to wait for, the message waits for a directory.
        // Point at `/repo <路径>`, which starts it there (as bare `/repo` does).
        const replyOpeningNeedsRepo = () => {
          const openingPath = getSessionWorkingDir(ds);
          const raw = t('worker.working_dir_missing_opening_text', { path: openingPath }, loc);
          return sessionReply(rootId, scrubCd(raw, openingPath));
        };
        if (onlyUnstartedOpeningHolds(ds)) {
          await replyOpeningNeedsRepo();
          break;
        }
        // Cheap preflight avoids creating a requested directory when the
        // current FIFO already makes the switch impossible.  The mutation
        // below repeats this check after draining peer admissions.
        if (hasProtectedSessionMutationOwnership(ds)) {
          await sessionReply(
            rootId,
            sessionMutationBlockedMessage(ds, 'switch_working_dir'),
          );
          break;
        }
        const validation = validateWorkingDir(targetPath, loc, { autoCreate: true });
        if (!validation.ok) {
          await sessionReply(rootId, scrubCd(validation.error, validation.path));
          break;
        }
        const resolvedPath = validation.resolvedPath;
        const targetSessionId = ds.session.sessionId;
        const switched = await withBotTurnMutation(ds.larkAppId, async () => {
          const current = [...activeSessions.values()].find(
            candidate => candidate.session.sessionId === targetSessionId
              && candidate.session.status === 'active',
          );
          if (!current) return { status: 'gone' as const };
          if (hasProtectedSessionMutationOwnership(current)) {
            return onlyUnstartedOpeningHolds(current)
              ? { status: 'opening_needs_repo' as const }
              : { status: 'pending' as const, message: sessionMutationBlockedMessage(current, 'switch_working_dir') };
          }
          const suspended = !current.adoptedFrom
            && suspendWorker(current, 'working_dir_changed');
          if (!suspended) killWorker(current);
          repinSessionWorkingDir(current, resolvedPath);
          // cwd 变了，riff 多仓 stamp（选择卡多选时写入）随之失效——保留会让下次
          // refork 仍按旧仓库组合推导、无视新目录。
          current.session.riffRepoDirs = undefined;
          sessionStore.updateSession(current.session);
          return { status: 'switched' as const };
        });
        if (switched.status === 'opening_needs_repo') {
          await replyOpeningNeedsRepo();
          break;
        }
        if (switched.status === 'pending') {
          await sessionReply(
            rootId,
            switched.message,
          );
          break;
        }
        if (switched.status === 'gone') {
          await replyNoSession(replyHere, loc);
          break;
        }
        if (validation.created) {
          await sessionReply(rootId, scrubCd(t('cmd.cd.created_switched', { path: resolvedPath }, loc), resolvedPath));
        } else {
          await sessionReply(rootId, scrubCd(t('cmd.cd.switched', { path: resolvedPath }, loc), resolvedPath));
        }
        logger.info(`[${logTag}] Working directory changed to ${resolvedPath} by /cd command${validation.created ? ' (auto-created)' : ''}`);
        break;
      }

      case '/rename': {
        if (!ds) {
          await replyNoSession(replyHere, loc);
          break;
        }
        const rawTitle = message.content.replace(/^\/rename\s*/i, '').trim();
        if (!rawTitle) {
          // Opt-in per bot (`bareRenamePassthrough`, default off): a CLI that
          // can name the session itself (Claude Code's bare `/rename`) gets the
          // command verbatim; botmux's title stays as is. Off = usage reply.
          if (getBot(ds.larkAppId).config.bareRenamePassthrough !== true) {
            await sessionReply(rootId, t('cmd.rename.usage', undefined, loc));
            break;
          }
          const auto = resolveAgentSessionAutoRename(ds);
          const cliName = auto.cliId ? getCliDisplayName(auto.cliId) : sessionCliDisplayName(ds);
          if (auto.status === 'available' && deps.deliverCliCommand) {
            const delivery = deps.deliverCliCommand(ds, auto.command, message);
            if (delivery === 'delivered') {
              await sessionReply(rootId, t('cmd.rename.auto_requested', { cliName }, loc));
              logger.info(`[${logTag}] Bare /rename passed to ${cliName} for native auto-naming`);
            } else if (delivery === 'activation_pending') {
              await sessionReply(rootId, t('daemon.cmd_activation_pending', { cmd: '/rename' }, loc));
            } else {
              await sessionReply(rootId, t('cmd.rename.auto_failed', { cliName }, loc));
              logger.warn(`[${logTag}] Bare /rename was not accepted by the ${cliName} worker`);
            }
          } else if (auto.status === 'not_running') {
            await sessionReply(rootId, t('cmd.rename.auto_not_running', { cliName }, loc));
          } else {
            if (auto.status === 'failed') {
              logger.warn(`[${logTag}] Native auto-rename lookup failed for ${cliName}: ${auto.error}`);
            }
            await sessionReply(rootId, t('cmd.rename.usage', undefined, loc));
          }
          break;
        }
        const updated = updateSessionTitle(ds.session, rawTitle, 'user');
        if (!updated.ok) {
          await sessionReply(rootId, t('cmd.rename.usage', undefined, loc));
          break;
        }
        const sharedTopicRootId = ds.session.scope === 'chat'
          ? ((message.rootId && !message.rootId.startsWith('oc_') ? message.rootId : undefined)
            ?? resolveSharedTopicRootId(ds.session, ds.currentTurnId))
          : undefined;
        if (sharedTopicRootId) {
          const topicApplied = applySharedTopicTitle(ds.session, sharedTopicRootId, updated.title, 'manual');
          if (topicApplied.changed) sessionStore.updateSession(ds.session);
        }
        scheduleStreamingCardTitlePatch(ds);
        const agentSync = requestAgentSessionRename(ds, updated.title);
        const cliName = sessionCliDisplayName(ds);
        if (agentSync.status === 'requested') {
          await sessionReply(rootId, t(agentSync.cliId === 'onlyloops' ? 'cmd.rename.updated_queued' : 'cmd.rename.updated_requested', { title: updated.title, cliName }, loc));
        } else if (agentSync.status === 'not_running') {
          await sessionReply(rootId, t('cmd.rename.updated_not_running', { title: updated.title }, loc));
        } else if (agentSync.status === 'unsupported') {
          await sessionReply(rootId, t('cmd.rename.updated_unsupported', { title: updated.title, cliName }, loc));
        } else {
          await sessionReply(rootId, t('cmd.rename.updated_failed', { title: updated.title, cliName }, loc));
          logger.warn(`[${logTag}] Native session rename request failed for ${cliName}: ${agentSync.error}`);
        }
        logger.info(`[${logTag}] Session renamed by /rename: ${updated.title} (agentSync=${agentSync.status})`);
        break;
      }
      case '/new':
      case '/clear':
      case '/repo': {
        // Reuse the same-anchor replacement transaction, never /restart (which resumes history).
        if (resetOnlyLoops && ds && onlyLoopsResetInFlight.has(ds)) {
          await replyHere(t('cmd.onlyloops.reset_inflight', undefined, loc)); break;
        }
        if (resetOnlyLoops && ds && onlyLoopsResetHasUnsupportedP2pTopic(ds)) {
          await replyHere(t('cmd.onlyloops.reset_unsupported', undefined, loc)); break;
        }
        if (resetOnlyLoops && (!ds || !canResetOnlyLoops(ds))) {
          await replyHere(t('cmd.onlyloops.reset_unavailable', undefined, loc)); break;
        }
        // 个人助理模式：同 /cd，目录固定在 owner 的 work/。
        if (ds?.session.assistantOwnerOpenId) {
          await sessionReply(rootId, t('cmd.assistant.cwd_locked', undefined, loc));
          break;
        }
        // A live REMOTE generation (Riff or Mojo) must finish the explicit
        // /close protocol before its anchor can be reused. The generic
        // repo-switch path closes and immediately reforks; if remote
        // cancellation fails, that would fall through to the double-fork kill
        // and orphan the remote task — the guard's own rationale, which the
        // riff-only predicate left open for mojo (third-round review, gate 4).
        if (ds && !ds.pendingRepo && isRemoteBackendSession(ds)) {
          await sessionReply(rootId, t('cmd.cd.remote_unsupported', undefined, loc));
          logger.warn(`[${logTag}] Repo switch refused: remote session requires explicit close before replacement`);
          break;
        }
        const repoArg = resetOnlyLoops ? '' : message.content.replace(/^\/repo\s*/i, '').trim();
        const currentRepoScanChoices = () => {
          if (!ds) return undefined;
          return ds.pendingRepo && ds.session.pendingRepoSetup?.requiresConfirmation
            ? ds.topicStartRepoChoices
            : lastRepoScan.get(ds.chatId);
        };
        if (ds?.pendingRepo && ds.session.pendingRepoSetup?.requiresConfirmation) {
          if (ds.initialStartPending || ds.worktreeCreating || ds.pendingRepoCommitInFlight) {
            await replyHere(t('cmd.repo.worktree_in_progress', undefined, loc));
            break;
          }
          if (resetOnlyLoops || /^wt(?:\s|$)/i.test(repoArg)) {
            await replyHere(t('card.topic_start.waiting', undefined, loc));
            break;
          }
          if (/^\d+$/.test(repoArg) && !currentRepoScanChoices()?.length) {
            await replyHere(t('cmd.repo.no_prior_scan', undefined, loc));
            break;
          }
          const selectedPath = !repoArg ? undefined
            : /^here$/i.test(repoArg) ? getSessionWorkingDir(ds)
            : /^\d+$/.test(repoArg) ? currentRepoScanChoices()?.[Number(repoArg) - 1]?.path
            : resolveRepoSelection(repoArg, getProjectScanDirs(ds))?.path;
          if (repoArg && !selectedPath) {
            await replyHere(t('cmd.repo.path_not_found', { arg: repoArg }, loc));
            break;
          }
          // A bare /repo has no explicit destination, so reopen the startup form.
          // A resolved number/path is already an intentional selection: preserve
          // the published direct-start command semantics and fall through to the
          // existing commit path below without adding a model override.
          if (!repoArg) {
            const { publishTopicStartCard } = await import('../im/lark/topic-start-card.js');
            await publishTopicStartCard(ds, activeSessions, sessionReply);
            break;
          }
        }
        // #4961: repo/worktree switches close the old session and post a closed
        // card (old cwd + resume command) and teardown errors into the same
        // anchor. Compute the audience decision once for the whole /repo flow;
        // only the VISIBLE closed-card fallback is scrubbed (ephemeral stays
        // private to the operator).
        const repoPrivacyAppId = ds?.larkAppId ?? larkAppId;
        const repoRedact = !!repoPrivacyAppId
          && worktreeNoticeRedacted(repoPrivacyAppId, ds?.chatType, message.senderId);
        const scrubRepoText = (s: string, ...literalPaths: Array<string | undefined>): string =>
          repoRedact && repoPrivacyAppId
            ? scrubWorktreeNoticeText(repoPrivacyAppId, s, ds?.session?.workingDir, loc, literalPaths)
            : s;
        const scrubRepoCard = (cardJson: string): string =>
          repoPrivacyAppId
            ? scrubWorktreeCardForAudience(repoPrivacyAppId, ds?.chatType, message.senderId, cardJson, ds?.session?.workingDir, loc)
            : cardJson;
        // A first message whose start was refused because the directory it fell
        // back to is missing still holds the session; `/repo <路径>` picks the
        // directory for it, like the recovery card (the no-card reply says so).
        if (ds && !ds.pendingRepo && repoArg) reclaimUnstartedOpening(ds);
        if (ds && !ds.pendingRepo && !repoArg && onlyUnstartedOpeningHolds(ds)) {
          await sessionReply(
            rootId,
            scrubRepoText(t('worker.working_dir_missing_opening_text', { path: getSessionWorkingDir(ds) }, loc)),
          );
          break;
        }
        if (ds && !ds.pendingRepo
          && hasProtectedSessionMutationOwnership(ds)) {
          await sessionReply(
            rootId,
            sessionMutationBlockedMessage(ds, 'switch_repo'),
          );
          break;
        }

        // First-spawn fork: consume the buffered prompt/attachments and start the
        // CLI in whatever workingDir is currently set on the session. Shared by
        // `commitRepoSelection` (a repo was named) and the bare-`/repo` launch
        // (use the default workingDir) — both only run while `pendingRepo`.
        const forkPendingCli = async (
          replyText: string,
          selection?: { path: string; riffRepoDirs?: string[] },
        ) => {
          const targetSessionId = ds!.session.sessionId;
          let claimedInitialUserTurn: DaemonSession | undefined;
          let initialUserTurnAccepted = false;
          let authorizationDenied = false;
          let launchRejected = false;
          ds!.pendingRepoCommitInFlight = true;
          try {
          const started = await withBotTurnMutation(ds!.larkAppId, async () => {
            const current = [...activeSessions.values()].find(
              candidate => candidate.session.sessionId === targetSessionId
                && candidate.session.status === 'active',
            );
            if (!current || current !== ds || !current.pendingRepo) return { kind: 'not_started' as const };
            if (!canRunPendingRepoSelection(current, message, scheduleOperateContext)) {
              authorizationDenied = true;
              return { kind: 'not_started' as const };
            }
            const pinDir = (): void => {
              if (selection) {
                current.workingDir = selection.path;
                bindSessionWorkingDir(current.session, selection.path);
                current.session.riffRepoDirs = selection.riffRepoDirs;
              }
            };
            const selfBot = getBot(current.larkAppId);
            const botCfg = selfBot.config;
            const effectiveCliId = current.session.cliLaunchSnapshot?.cliId ?? current.session.cliId ?? botCfg.cliId;
            const openingTurnIdAtStart = pendingOpeningTurnId(current);
            const hadOpeningAtStart = hasBufferedPendingOpening(current);

            const finishCancelledOpening = async (expectedTurnId?: string) => {
              const workerPool = hasPendingQueuedActivationTail(current.session)
                ? await import('./worker-pool.js')
                : undefined;
              const promote = workerPool?.promoteQueuedActivationTail ?? (() => false);
              const { ensureSessionWhiteboard } = await import('./session-manager.js');
              const outcome = await settleCancelledPendingOpeningInCommit(current, {
                expectedTurnId,
                pinWorkingDir: pinDir,
                ensureSessionWhiteboard,
                prepareTurn: deps.prepareTurn,
                canPrepareTurn: (target, turnId) =>
                  workerPool?.canPrepareQueuedActivationTailTurn(target, turnId) ?? false,
                isStillCurrent: () => current.session.status === 'active'
                  && [...activeSessions.values()].find(candidate => candidate.session.sessionId === targetSessionId) === current,
                isCodexApp: effectiveCliId === 'codex-app',
                promoteQueuedActivationTail: (target, promoteOpts) =>
                  typeof promote === 'function' ? promote(target, promoteOpts) : false,
                forkWorker,
                markInitialUserTurnPending,
                publishAttentionPatch,
              });
              if (outcome.kind === 'aborted' || outcome.kind === 'retry_pending') {
                return { kind: 'not_started' as const };
              }
              if (outcome.kind === 'promoted_tail' && outcome.forkAccepted) {
                initialUserTurnAccepted = true;
              }
              const cardToWithdraw = current.repoCardMessageId;
              markRepoCardConsumed(current, cardToWithdraw);
              current.repoCardMessageId = undefined;
              current.workingDirRecovery = undefined;
              return {
                kind: 'cancelled' as const,
                current,
                cardToWithdraw,
                cancelledTurnId: outcome.cancelledTurnId,
                promotedForked: outcome.kind === 'promoted_tail' && outcome.forkAccepted,
              };
            };

            if (shouldSettleCancelledOpeningInCommit(current, hadOpeningAtStart, openingTurnIdAtStart)) {
              return finishCancelledOpening(openingTurnIdAtStart);
            }

            const pendingPrompt = current.pendingPrompt ?? '';
            const pendingRawInput = current.pendingRawInput;
            const hasBufferedInput = pendingPrompt.trim().length > 0
              || current.pendingCodexAppText !== undefined
              || (current.pendingAttachments?.length ?? 0) > 0
              || (current.pendingAttachmentRefusals?.length ?? 0) > 0
              || (current.pendingFollowUps?.length ?? 0) > 0
              || current.pendingChatContext !== undefined
              || current.pendingGroupJoinContext !== undefined;
            let wrappedInput: CliTurnPayload | undefined;
            if (hasBufferedInput) {
              const { buildNewTopicCliInput: buildInput, ensureSessionWhiteboard, getAvailableBots } = await import('./session-manager.js');
              ensureSessionWhiteboard(current);
              const availableBots = await getAvailableBots(current.larkAppId, current.chatId);
              // Detached lifecycle work can still close/replace while the
              // roster lookup awaits.  Never fork the captured generation.
              if (current.session.status !== 'active'
                || [...activeSessions.values()].find(candidate => candidate.session.sessionId === targetSessionId) !== current
                || !current.pendingRepo) return { kind: 'not_started' as const };
              if (!canRunPendingRepoSelection(current, message, scheduleOperateContext)) {
                authorizationDenied = true;
                return { kind: 'not_started' as const };
              }
              const postBotsTurnId = pendingOpeningTurnId(current) ?? openingTurnIdAtStart;
              if (shouldSettleCancelledOpeningInCommit(current, hasBufferedPendingOpening(current), postBotsTurnId)) {
                return finishCancelledOpening(postBotsTurnId);
              }
              // This commit is about to construct the actual opening (also when
              // a raw cold start carries it as pendingFollowUpInput). Claim before
              // construction; the mutation-wide finally returns it on any failure.
              if (claimInitialUserTurn(current)) claimedInitialUserTurn = current;
              wrappedInput = buildInput(
                pendingPrompt,
                current.session.sessionId,
                effectiveCliId,
                sessionCliPathOverride(current.session, botCfg),
                current.pendingAttachments,
                current.pendingMentions,
                availableBots,
                current.pendingFollowUps,
                { name: selfBot.botName, openId: selfBot.botOpenId },
                loc,
                current.pendingSender,
                {
                  larkAppId,
                  chatId: current.chatId,
                  whiteboardId: current.session.whiteboardId,
                  substituteTrigger: current.pendingSubstituteTrigger,
                  displayText: [current.pendingCodexAppText, ...(current.pendingCodexAppFollowUps ?? [])].filter(Boolean).join('\n\n'),
                  codexAppText: current.pendingCodexAppText,
                  acceptedInput: current.pendingAcceptedInput,
                  codexAppApplicationContext: current.pendingCodexAppApplicationContext,
                  codexAppMessageContext: current.pendingCodexAppMessageContext,
                  codexAppFollowUps: current.pendingCodexAppFollowUps,
                  codexAppFollowUpContexts: current.pendingCodexAppFollowUpContexts,
                  ...(current.pendingAttachmentRefusals?.length ? { attachmentRefusals: current.pendingAttachmentRefusals } : {}),
                  chatContext: current.pendingChatContext,
                  groupJoinContext: current.pendingGroupJoinContext,
                  // Pending repo selection still owns the original fresh
                  // launch; the paired forkWorker call does not resume.
                  larkToolResume: false,
                  turnId: pendingRawInput
                    ? undefined
                    : (current.pendingTurnId ?? current.session.pendingRepoSetup?.turnId),
                  sessionBackendType: plannedOpeningBackendType(current, effectiveCliId, botCfg),
                  promptInjection: sessionPromptInjection(current),
                },
              );
            }

            // forkWorker performs the synchronous pre-accept/write-ahead work.
            // Keep the opening reservation and every buffered field intact if
            // that step throws, so a failed launch cannot silently consume the
            // first user turn or expose this worker:null owner as scratch.
            const pendingTurnId = current.pendingTurnId
              ?? current.session.pendingRepoSetup?.turnId;
            // Nothing to submit at all (bare `/repo`: the message IS the
            // command). The CLI boots idle, so the user's NEXT real message is
            // its first turn and must carry the full new-topic opening — see
            // markInitialUserTurnPending below.
            const emptyStart = !pendingRawInput && !hasBufferedInput;
            if (!emptyStart && pendingTurnId) await deps.prepareTurn?.(current, pendingTurnId);
            if (current.session.status !== 'active'
              || [...activeSessions.values()].find(candidate => candidate.session.sessionId === targetSessionId) !== current
              || !current.pendingRepo || (current.worker && !current.worker.killed)) {
              return { kind: 'not_started' as const };
            }
            if (!canRunPendingRepoSelection(current, message, scheduleOperateContext)) {
              authorizationDenied = true;
              return { kind: 'not_started' as const };
            }
            const postPrepareTurnId = current.pendingRawTurnId ?? pendingTurnId;
            if (!emptyStart && isPendingOpeningCancelled(current, postPrepareTurnId)) {
              return finishCancelledOpening(postPrepareTurnId);
            }
            const priorSelection = selection ? {
              runtimeDir: current.workingDir,
              sessionDir: current.session.workingDir,
              sessionDirSource: current.session.workingDirSource,
              riffRepoDirs: current.session.riffRepoDirs,
            } : undefined;
            const priorPendingFollowUpInput = current.pendingFollowUpInput;
            let selectionWriteAttempted = false;
            let launchAccepted = false;
            try {
              if (selection) {
                selectionWriteAttempted = true;
                pinDir();
                sessionStore.updateSession(current.session);
              }
              if (pendingRawInput && hasBufferedInput && wrappedInput) {
                current.pendingFollowUpInput = buildPendingRawFollowUp(
                  current, wrappedInput, effectiveCliId === 'codex-app' && botCfg.codexAppCleanInput === true,
                );
              }
              if (pendingRawInput) rememberLastCliInput(current, pendingRawInput, pendingRawInput, current.pendingRawTurnId ?? current.pendingTurnId ?? current.session.pendingRepoSetup?.turnId);
              else if (hasBufferedInput && wrappedInput) rememberLastCliInput(current, pendingPrompt, wrappedInput, current.pendingTurnId ?? current.session.pendingRepoSetup?.turnId);
              // 被 @ 回执的来源记录挂在交给 forkWorker 的同一 turnId 上（turn_terminal 带回的就是它）；
              // raw 冷启动的 turnId 不经 forkWorker，而是在 prompt_ready 随 raw_input 下发，这里不记。
              if (!emptyStart && !pendingRawInput && pendingTurnId) {
                recordTurnExplicitMention(current, pendingTurnId, current.pendingInlineMention === true || messageMentionsBot(
                  { mentions: current.pendingMentions },
                  current.larkAppId,
                  selfBot.botOpenId,
                ));
              }
              launchAccepted = forkWorker(
                current,
                pendingRawInput ? '' : wrappedInput
                  ? {
                      ...wrappedInput,
                      ...(typeof current.pendingPromptEnqueuedAt === 'number'
                        && Number.isFinite(current.pendingPromptEnqueuedAt) && current.pendingPromptEnqueuedAt >= 0
                        ? { enqueuedAt: current.pendingPromptEnqueuedAt }
                        : {}),
                    }
                  : '',
                !emptyStart && !pendingRawInput && pendingTurnId ? {
                  turnId: pendingTurnId,
                  ...(current.pendingTrustedCaller ? { trustedCaller: current.pendingTrustedCaller } : {}),
                } : false,
              ) !== false;
              if (!launchAccepted) {
                launchRejected = true;
                return { kind: 'not_started' as const };
              }
            } finally {
              if (!launchAccepted) {
                current.pendingFollowUpInput = priorPendingFollowUpInput;
              }
              if (selectionWriteAttempted && !launchAccepted && priorSelection) {
                current.workingDir = priorSelection.runtimeDir;
                current.session.workingDir = priorSelection.sessionDir;
                current.session.workingDirSource = priorSelection.sessionDirSource;
                current.session.riffRepoDirs = priorSelection.riffRepoDirs;
                sessionStore.updateSession(current.session);
              }
            }
            initialUserTurnAccepted = true;
            current.pendingRepo = false;
            current.pendingRepoCommitInFlight = true;
            // Queued activation ownership lasts through adapter submission.
            // These source buffers were folded into opening N; clear them but
            // keep the gate so later inbounds enter the exact post-ACK FIFO.
            current.initialStartPending = current.session.queuedActivationPending === true;
            // Durable, one-shot: an empty-started CLI has never received a real
            // user turn, so the next business message must be built as a NEW
            // TOPIC (routing + built-in skill discovery + identity), not a
            // follow-up. Set after the fork so a throwing fork leaves it clean.
            if (emptyStart) markInitialUserTurnPending(current);
            publishAttentionPatch(current);
            current.pendingPrompt = undefined;
            current.pendingPromptEnqueuedAt = undefined;
            current.pendingCodexAppText = undefined;
            current.pendingAcceptedInput = undefined;
            current.pendingCodexAppApplicationContext = undefined;
            current.pendingCodexAppMessageContext = undefined;
            current.pendingChatContext = undefined;
            current.pendingGroupJoinContext = undefined;
            current.pendingTrustedCaller = undefined;
            current.pendingAttachments = undefined;
            current.pendingAttachmentRefusals = undefined;
            current.pendingInlineMention = undefined;
            current.pendingMentions = undefined;
            current.pendingSubstituteTrigger = undefined;
            current.pendingSender = undefined;
            current.pendingFollowUps = undefined;
            current.pendingFollowUpTurnId = undefined;
            current.pendingFollowUpTurnIds = undefined;
            current.pendingCodexAppFollowUps = undefined;
            current.pendingCodexAppFollowUpContexts = undefined;
            current.pendingCodexAppFollowUpGateAccepted = undefined;
            current.pendingTurnId = undefined;
            const cardToWithdraw = current.repoCardMessageId;
            markRepoCardConsumed(current, cardToWithdraw);
            current.repoCardMessageId = undefined;
            current.workingDirRecovery = undefined;
            return { kind: 'started' as const, current, cardToWithdraw };
          }).finally(() => {
            if (claimedInitialUserTurn && !initialUserTurnAccepted) {
              releaseInitialUserTurn(claimedInitialUserTurn);
            }
          });
          if (started.kind === 'cancelled') {
            if (started.cancelledTurnId) {
              try {
                const { settleTurnReplyPreparationStage } = await import('./turn-reply-card.js');
                await settleTurnReplyPreparationStage(
                  started.current,
                  started.cancelledTurnId,
                  rootId,
                  t('cmd.stop.stopped', undefined, loc),
                  { phase: 'cancelled', existingOnly: true },
                );
              } catch { /* best-effort card settle */ }
            }
            if (started.cardToWithdraw) {
              try { await deleteMessage(started.current.larkAppId, started.cardToWithdraw); }
              catch { /* best-effort */ }
            }
            return started.promotedForked === true;
          }
          if (started.kind !== 'started') {
            if (authorizationDenied) {
              await replyHere(t('daemon.cmd_allowed_users_only', { cmd: '/repo' }, loc));
            } else if (launchRejected) {
              // A live refusal of this still-pending launch is actionable; a
              // replaced/closed generation remains a silent stale operation.
              await replyHere(t('card.topic_start.failed', undefined, loc));
            }
            return false;
          }
          try {
            await sessionReply(rootId, replyText);
          } catch (e) {
            logger.warn(`[${logTag}] Confirm reply after pending repo commit failed: ${e instanceof Error ? e.message : e}`);
          }
          if (started.cardToWithdraw) {
            try { await deleteMessage(started.current.larkAppId, started.cardToWithdraw); }
            catch { /* best-effort */ }
          }
          return true;
          } finally {
            ds!.pendingRepoCommitInFlight = false;
          }
        };

        // Shared commit path for an already-resolved repo: update the session's
        // working dir, then either fork into the pending CLI (first spawn) or
        // close + recreate the session (mid-session switch). Used by both the
        // numeric `/repo <N>` form and the `/repo <path|name>` form.
        const commitRepoSelection = async (selectedPath: string, displayName: string, how: string): Promise<boolean> => {
          if (ds!.pendingRepo) {
            // First spawn: the cwd pin and fork are one exclusive commit. Two
            // simultaneous selections cannot make A reply while forking B's cwd.
            const started = await forkPendingCli(
              t('cmd.repo.selected_in_pending', { name: displayName }, loc),
              { path: selectedPath, riffRepoDirs: undefined },
            );
            if (!started) return false;
          } else {
            // Safety net: a mid-session `/repo` switch closes the running
            // session and spawns a fresh one on the SAME anchor. Without a
            // trace, the old context silently vanishes (relay/adopt/resume all
            // hit `anchor_occupied` once the new session holds the anchor).
            // So, before displacing it, post the same "session closed" card
            // `/close` emits — it keeps the old session visible and carries the
            // terminal `claude --resume` command. (Its in-card resume button
            // still hits anchor_occupied while the new session occupies this
            // anchor — expected; `/close` the new one first, or use the
            // command.) Mirrors the `/close` case above.
            //
            // ZMX close is identity/generation verified and may refuse. Prove
            // teardown before claiming the card or mutating any state so a
            // refusal leaves the current session fully retryable.
            try {
              if (!resetOnlyLoops) teardownAuthoritativePersistentBackingBeforeClose(ds!);
            } catch (err) {
              const reason = err instanceof Error ? err.message : String(err);
              logger.warn(`[${logTag}] Repo switch refused because backing teardown was not proven: ${reason}`);
              await sessionReply(rootId, scrubRepoText(t('cmd.repo.switch_close_failed', { error: reason }, loc)));
              return false;
            }

            // Claim any open repo card BEFORE killWorker / await so a concurrent
            // card click cannot double-switch while this text path runs.
            //
            // The new cwd is NOT written onto the old session here — it would
            // pollute the displaced session's stored workingDir (and the closed
            // card), so `claude --resume` later would reopen the old context in
            // the new repo's cwd. The new repo is pinned onto the fresh session
            // below instead.
            let resetAdmission: WorkerForkAdmission | undefined;
            let resetDeferredReplySent = false;
            let resetFailureReplySent = false;
            let resetNativeRenameRequested = false;
            const requestResetNativeRename = (target: DaemonSession) => {
              const title = target.session.nativeSessionTitle?.trim();
              if (!title || resetNativeRenameRequested) return;
              resetNativeRenameRequested = true;
              const renamed = requestAgentSessionRename(target, title);
              if (renamed.status !== 'requested') {
                logger.warn(`[${logTag}] OnlyLoops native rename after reset was ${renamed.status}`);
              }
            };
            const targetSessionId = ds!.session.sessionId;
            const switched = await withBotTurnMutation(ds!.larkAppId, async () => {
              const candidate = [...activeSessions.values()].find(
                candidate => candidate.session.sessionId === targetSessionId,
              );
              if (!candidate || candidate !== ds || candidate.session.status !== 'active') {
                return { ok: false as const, error: 'session_replaced' as const };
              }
              const key = activeSessionKey(candidate);
              return withActiveSessionKeyLock(activeSessions, key, async () => {
                // Resume/scheduler/dashboard creators use this same key lock
                // without joining the bot admission gate. Re-resolve after the
                // lock wait, then keep it across close -> replacement publish.
                const current = [...activeSessions.values()].find(
                  owner => owner.session.sessionId === targetSessionId,
                );
                if (!current || current !== candidate
                  || activeSessions.get(key) !== current
                  || current.session.status !== 'active') {
                  return { ok: false as const, error: 'session_replaced' as const };
                }
                if (hasProtectedSessionMutationOwnership(current)) {
                  return {
                    ok: false as const,
                    error: 'dispatch_pending' as const,
                    message: sessionMutationBlockedMessage(current, 'switch_repo'),
                  };
                }
                if (onlyLoopsResetInFlight.has(current)) {
                  return { ok: false as const, error: 'reset_inflight' as const };
                }
                const closedCard = await buildClosedSessionCardAsync(current, loc);
                if (resetOnlyLoops) {
                  if (onlyLoopsResetHasUnsupportedP2pTopic(current)) {
                    return { ok: false as const, error: 'reset_unsupported' as const };
                  }
                  if (current.session.sessionId !== targetSessionId || activeSessions.get(key) !== current
                    || !canResetOnlyLoops(current) || !canOperateForCommandMessage(current.larkAppId, current.chatId, message)) {
                    return { ok: false as const, error: 'session_replaced' as const };
                  }
                  teardownAuthoritativePersistentBackingBeforeClose(current);
                }
                const oldSession = current.session;
                const closeResult = await closeWorkerPoolSession(targetSessionId);
                // A refused close (remote cancellation unproven) leaves the row
                // ACTIVE on purpose. Continuing would delete it from the registry
                // anyway, stranding an active row with no owner — a ghost — while
                // the remote session keeps running. Abort the replacement instead.
                if (!closeResult.ok) {
                  return { ok: false as const, error: 'close_refused' as const };
                }
                if (closeResult.outcome === 'closed_with_residual') {
                  // The user asked to switch directory, not to consent to leaving a
                  // remote session running. Stop here and tell them, rather than
                  // quietly spawning a replacement on top of the residual.
                  return {
                    ok: false as const,
                    error: 'close_residual' as const,
                    residual: closeResult.residual,
                  };
                }
                // The key lock excludes every sanctioned creator. A direct
                // lifecycle callback may still have published unexpectedly;
                // fail closed instead of overwriting that first owner.
                if (activeSessions.get(key) === current) activeSessions.delete(key);
                if (activeSessions.has(key)) {
                  return { ok: false as const, error: 'session_replaced' as const };
                }
                const cardToWithdraw = current.repoCardMessageId;
                markRepoCardConsumed(current, cardToWithdraw);
                current.repoCardMessageId = undefined;

                const predecessorRevision = current.session.sessionRuntimeContract?.session.revision ?? 0;
                const anchor = current.scope === 'chat' ? oldSession.rootMessageId : rootId;
                const setReplacementFields = (session: DaemonSession['session']) => {
                  bindSessionWorkingDir(session, selectedPath);
                  session.larkAppId = current.larkAppId;
                  if (sessionContractPrimary(current.larkAppId)) {
                    session.durablePrimaryPredecessor = {
                      sessionId: oldSession.sessionId, contractRevision: predecessorRevision,
                    };
                  }
                  session.chatDisplayName = oldSession.chatDisplayName;
                  session.ownerOpenId = oldSession.ownerOpenId;
                  session.creatorOpenId = oldSession.creatorOpenId;
                  session.lastCallerOpenId = oldSession.lastCallerOpenId;
                };
                let session: DaemonSession['session'];
                if (resetOnlyLoops) {
                  // Write the complete replacement in one transaction. A separate
                  // update could leave a durable, unconfigured active row on failure.
                  try {
                    session = sessionStore.createSessionWithOwnedMutation({
                      chatId: current.chatId, rootMessageId: anchor, title: displayName,
                      chatType: current.chatType, scope: current.scope,
                      intent: { source: 'ordinary-feishu', replaces: oldSession }, ownedSessionIds: [],
                    }, (_, created) => {
                      setReplacementFields(created);
                      created.cliId = 'onlyloops';
                      // Keep the launch identity used by ordinary sessions that
                      // have no cliLaunchSnapshot. Otherwise sessionAgentConfig
                      // re-freezes the replacement from the live Bot config.
                      created.agentFrozen = oldSession.agentFrozen;
                      created.cliRuntime = oldSession.cliRuntime && structuredClone(oldSession.cliRuntime);
                      created.cliPathOverride = oldSession.cliPathOverride;
                      created.cliConfigDir = oldSession.cliConfigDir;
                      created.wrapperCli = oldSession.wrapperCli;
                      created.cliLaunchMode = oldSession.cliLaunchMode;
                      created.modelBackendVariant = oldSession.modelBackendVariant;
                      created.ownerUnionId = oldSession.ownerUnionId;
                      created.titleSource = oldSession.titleSource;
                      created.titleUpdatedAt = oldSession.titleUpdatedAt;
                      created.nativeSessionTitle = oldSession.nativeSessionTitle;
                      created.nativeSessionTitleUserDefined = oldSession.nativeSessionTitleUserDefined;
                      // Reset keeps the same topic and directory; keep the
                      // current title (topic seed or manual rename) instead of
                      // labeling the replacement with the CLI name.
                      created.title = oldSession.title || displayName;
                      created.model = oldSession.model;
                      created.cliLaunchSnapshot = oldSession.cliLaunchSnapshot && structuredClone(oldSession.cliLaunchSnapshot);
                      created.groupDefaultModels = oldSession.groupDefaultModels;
                      created.modelPin = oldSession.modelPin && { ...oldSession.modelPin };
                      created.reasoningEffort = oldSession.reasoningEffort;
                      created.initialUserTurnPending = true;
                    }).session;
                  } catch (err) {
                    logger.error(`[${logTag}] OnlyLoops reset failed after close: ${String(err)}`);
                    return { ok: false as const, error: 'reset_failed' as const, closedCard };
                  }
                } else {
                  session = sessionStore.createSession(current.chatId, anchor, displayName,
                    current.chatType, current.scope, { source: 'ordinary-feishu', replaces: oldSession });
                  setReplacementFields(session);
                }
                current.session = session;
                current.lastUserPrompt = undefined;
                current.lastCliInput = undefined;
                current.lastCliInputTurnId = undefined;
                current.workingDir = selectedPath;
                current.streamCardId = undefined;
                current.streamCardNonce = undefined;
                current.streamCardPending = undefined;
                current.streamCardPendingTurnId = undefined;
                rehomeReplyTargetState(current);
                if (!resetOnlyLoops) sessionStore.updateSession(session);
                current.hasHistory = false;
                activeSessions.set(key, current);
                let start: WorkerForkAdmission = 'accepted';
                if (resetOnlyLoops) {
                  const resetToken = Symbol('onlyloops-reset');
                  const launchSessionId = current.session.sessionId;
                  const resetLaunch = {
                    sessionId: launchSessionId,
                    isCurrent: () => activeSessions.get(key) === current
                      && current.session.sessionId === launchSessionId && current.session.status === 'active',
                  };
                  let forkReturned: boolean;
                  try {
                    forkReturned = forkWorker(current, '', false, {
                      onAdmission: value => {
                        if (value !== 'deferred' && onlyLoopsResetInFlight.get(current) === resetToken) {
                          onlyLoopsResetInFlight.delete(current);
                        }
                        // A replay from an older replacement may settle its own
                        // token, but must not mutate or notify the newer session.
                        if (!resetLaunch.isCurrent()) return;
                        resetAdmission = value;
                        if (value === 'accepted') requestResetNativeRename(current);
                        if (value === 'rejected' && resetDeferredReplySent && !resetFailureReplySent) {
                          resetFailureReplySent = true;
                          void sessionReply(rootId, t('cmd.onlyloops.reset_start_failed', undefined, loc))
                            .catch(error => logger.warn(`[${logTag}] OnlyLoops reset rejection reply failed: ${String(error)}`));
                        }
                      },
                    });
                  } catch (error) {
                    resetAdmission = 'rejected';
                    forkReturned = false;
                    logger.warn(`[${logTag}] OnlyLoops reset worker start threw: ${String(error)}`);
                  }
                  // Real forkWorker reports terminal/deferred admission. Keep a
                  // compatibility fallback for older adapters and test doubles.
                  start = resetAdmission ?? (forkReturned !== false && current.worker && !current.worker.killed
                    ? 'accepted' : 'rejected');
                  if (start === 'deferred') onlyLoopsResetInFlight.set(current, resetToken);
                  if (start === 'accepted' && resetLaunch.isCurrent()) requestResetNativeRename(current);
                  markInitialUserTurnPending(current);
                  return { ok: true as const, current, closedCard, cardToWithdraw, start, resetLaunch };
                }
                forkWorker(current, '', false);
                // Brand-new CLI in a brand-new session record: it has never
                // seen the botmux opening context either, so the next real
                // business message is its new-topic first turn (same invariant
                // as the pending path).
                markInitialUserTurnPending(current);
                return { ok: true as const, current, closedCard, cardToWithdraw, start };
              });
            });
            if (!switched.ok) {
              if (switched.error === 'reset_inflight') {
                await replyHere(t('cmd.onlyloops.reset_inflight', undefined, loc));
              } else if (switched.error === 'reset_unsupported') {
                await replyHere(t('cmd.onlyloops.reset_unsupported', undefined, loc));
              } else if (switched.error === 'reset_failed') {
                await replyHere(t('cmd.onlyloops.reset_failed', undefined, loc));
                await deliverEphemeralOrReply(ds!, message.senderId, switched.closedCard, 'interactive',
                  () => sessionReply(rootId, scrubRepoCard(switched.closedCard), 'interactive'), deps.invocationReplyTarget);
              } else if (resetOnlyLoops) {
                await replyHere(t('cmd.onlyloops.reset_unavailable', undefined, loc));
              } else if (switched.error === 'dispatch_pending') {
                await sessionReply(
                  rootId,
                  switched.message ?? sessionMutationBlockedMessage(ds!, 'switch_repo'),
                );
              } else if (switched.error === 'close_residual') {
                const legacyTMates = switched.residual?.reason === LEGACY_TMATES_RESIDUAL_REASON;
                const isLocal = closeResidualIsLocal(switched.residual);
                logger.warn(`[${logTag}] Repo switch stopped: old session closed with `
                  + `${isLocal ? 'an unproven local host subtree' : 'an uncancelled remote lineage'}`);
                if (legacyTMates) {
                  const content = '⚠️ 原会话已在本地关闭，聊天记录保留。\n'
                    + `⚠️ ${closeResidualClause(switched.residual)}\n`
                    + '**未创建新会话** —— 请先处理遗留的 TMates 远端任务，再重新切换仓库。';
                  const appId = ds!.larkAppId;
                  const ownerOpenId = ds!.session.ownerOpenId ?? getOwnerOpenId(appId) ?? getConfiguredOwnerOpenId(appId);
                  await deliverLegacyTMatesNoticeWithFallback({
                    primary: () => sessionReply(rootId, content),
                    fallback: () => ownerOpenId ? sendUserMessage(appId, ownerOpenId, content, 'text') : Promise.resolve(''),
                    acknowledge: () => sessionStore.clearLegacyTMatesRetirementNotice(ds!.session.sessionId, {
                      remoteTaskIds: legacyTMatesResidualTaskIds(switched.residual),
                    }),
                    onError: error => logger.warn(
                      `[${logTag}] legacy TMates repo-switch delivery/ack issue: `
                      + `${error instanceof Error ? error.message : String(error)}`,
                    ),
                  });
                  // Always reconcile against the durable marker, including an
                  // ack write failure after a nominally delivered reply.
                  scheduleLegacyTMatesRetirementRetry(ds!.session.sessionId);
                } else {
                await sessionReply(
                  rootId,
                  isLocal
                    ? '⚠️ 原会话已在本地关闭、远端会话已取消，但**本机可能残留带凭证的子进程未确认终止**'
                      + `（${describeCloseResidual(switched.residual)}），请人工核查该主机进程。\n`
                      + '**未创建新会话** —— 请先确认该子进程已终止，再重新切换仓库。'
                    : '⚠️ 原会话已在本地关闭，但它的远端会话未能取消（控制面无法验证），'
                      + `需要人工清理：\`${switched.residual.taskId}\`。\n`
                      + '**未创建新会话** —— 请先处理遗留的远端会话，再重新切换仓库。',
                );
                }
              } else if (switched.error === 'close_refused') {
                // Silence here would be the worst outcome: the old session is
                // still active AND its remote session is still running, but the
                // user asked for a switch and would see nothing at all.
                logger.error(`[${logTag}] Repo switch aborted: old session's remote cancellation was not proven`);
                await sessionReply(
                  rootId,
                  '⚠️ 无法切换仓库：原会话的远端会话未能确认取消，已保留原会话以便重试。请稍后重试。',
                );
              } else {
                logger.warn(`[${logTag}] Repo switch aborted because the session was replaced`);
              }
              return false;
            }
            await deliverEphemeralOrReply(
              switched.current,
              message.senderId,
              switched.closedCard,
              'interactive',
              () => sessionReply(rootId, scrubRepoCard(switched.closedCard), 'interactive'),
              deps.invocationReplyTarget,
            );
            if (resetOnlyLoops) {
              if ('resetLaunch' in switched && switched.resetLaunch?.isCurrent() === false) {
                logger.warn(`[${logTag}] OnlyLoops reset result superseded by another session replacement`);
                return false;
              }
              const start = resetAdmission ?? switched.start;
              if (start === 'deferred') {
                await sessionReply(rootId, t('cmd.onlyloops.reset_deferred', undefined, loc));
                resetDeferredReplySent = true;
                // Cover a rejection that raced the deferred receipt itself;
                // later rejections are delivered by onAdmission above.
                if (resetAdmission === 'rejected' && !resetFailureReplySent) {
                  resetFailureReplySent = true;
                  await sessionReply(rootId, t('cmd.onlyloops.reset_start_failed', undefined, loc));
                }
              } else {
                await sessionReply(rootId, t(start === 'accepted'
                  ? 'cmd.onlyloops.reset_done' : 'cmd.onlyloops.reset_start_failed', undefined, loc));
              }
            } else {
              await sessionReply(rootId, scrubRepoText(t('cmd.repo.switched_to', { name: displayName }, loc)));
            }
            if (switched.cardToWithdraw) {
              try { await deleteMessage(switched.current.larkAppId, switched.cardToWithdraw); }
              catch { /* best-effort */ }
            }
          }
          if (ds!.repoCardMessageId) {
            deleteMessage(ds!.larkAppId, ds!.repoCardMessageId);
            ds!.repoCardMessageId = undefined;
          }
          logger.info(`[${logTag}] Repo selected via ${how}: ${selectedPath}`);
          return true;
        };

        if (resetOnlyLoops && ds) {
          await commitRepoSelection(ds.workingDir ?? ds.session.workingDir ?? getSessionWorkingDir(ds), 'OnlyLoops', cmd);
          break;
        }

        // `/repo wt <N|name|path> [branch]` → create a worktree off the repo's
        // remote default branch and open THAT as the session repo. Without a
        // branch arg the branch/dir are auto-named from the topic title / first
        // pending prompt when possible (fallback: wt/N, <repo>-wt-N).
        if (ds && /^wt(\s|$)/i.test(repoArg)) {
          // #4961: the manual `/repo wt` result echoes host paths into the same
          // group/topic anchor; reuse the /repo-level audience decision.
          const wtReply = (content: string, ...literalPaths: Array<string | undefined>) =>
            sessionReply(rootId, scrubRepoText(content, ...literalPaths));
          const rest = repoArg.replace(/^wt\s*/i, '').trim().split(/\s+/).filter(Boolean);
          if (rest.length < 1 || rest.length > 2) {
            await wtReply(t('cmd.repo.worktree_usage', undefined, loc));
            break;
          }
          const [targetArg, branchArg] = rest;
          let repoPath: string;
          if (/^\d+$/.test(targetArg!)) {
            const cached = lastRepoScan.get(ds.chatId);
            if (!cached || cached.length === 0) {
              await wtReply(t('cmd.repo.no_prior_scan', undefined, loc));
              break;
            }
            const repoIndex = parseInt(targetArg!, 10);
            if (repoIndex < 1 || repoIndex > cached.length) {
              await wtReply(t('cmd.repo.index_out_of_range', { max: cached.length }, loc));
              break;
            }
            repoPath = cached[repoIndex - 1]!.path;
          } else {
            const resolved = resolveRepoSelection(targetArg!, getProjectScanDirs(ds));
            if (!resolved) {
              await wtReply(t('cmd.repo.path_not_found', { arg: targetArg! }, loc));
              break;
            }
            repoPath = resolved.path;
          }
          if (ds.worktreeCreating || ds.pendingRepoCommitInFlight) {
            await wtReply(t('cmd.repo.worktree_in_progress', undefined, loc));
            break;
          }
          ds.worktreeCreating = true;
          // Session generation snapshot — another selection can land while the
          // (awaited) git fetch runs; committing afterwards would kill the
          // session it just spawned. Mirror of the card-side guard.
          const startSessionId = ds.session.sessionId;
          const startActiveKey = activeSessionKey(ds);
          const wasPending = !!ds.pendingRepo;
          // Identity against the active map catches `/close` (which deletes
          // the entry without touching sessionId/pendingRepo) alongside the
          // generation snapshots.
          const wtSessionChanged = () =>
            activeSessionKey(ds!) !== startActiveKey ||
            activeSessions.get(startActiveKey) !== ds ||
            ds!.session.sessionId !== startSessionId || !!ds!.pendingRepo !== wasPending;
          // Hold the in-flight lock through commit (matching the card path) —
          // releasing it right after `git` would let a second `/repo wt` start
          // while this one is still replying/committing.
          try {
            await wtReply(t('cmd.repo.worktree_creating', { repo: repoPath }, loc), repoPath);
            let creation;
            try {
              const slug = branchArg ? undefined : await worktreeSlugFromContextAI(ds!.session.title, ds!.pendingPrompt);
              creation = await createRepoWorktree(repoPath, {
                branch: branchArg,
                slug,
              });
              await recordCreatedWorktree(ds.larkAppId, creation);
            } catch (e) {
              await wtReply(t('cmd.repo.worktree_failed', { error: e instanceof Error ? e.message : String(e) }, loc), ...attachedWorktreePaths(e), repoPath);
              break;
            }
            if (wtSessionChanged()) {
              logger.info(`[${logTag}] Worktree ${creation.path} created but session changed mid-flight — not switching`);
              await wtReply(t('cmd.repo.worktree_created_not_switched', { path: creation.path, branch: creation.branch }, loc), creation.path);
              break;
            }
            const botCfg = getBot(ds.larkAppId).config;
            const effectiveBackend = resolvePairedSpawnBackendType(
              wasPending ? (ds.session.cliId ?? botCfg.cliId) : botCfg.cliId,
              wasPending ? ds.session.backendType : undefined,
              botCfg.backendType,
              config.daemon.backendType,
            );
            if (effectiveBackend === 'riff') {
              try {
                await pushWorktreeBranch(creation.path, creation.branch);
              } catch (e) {
                const errMsg = e instanceof Error ? e.message : String(e);
                logger.warn(`[${logTag}] riff worktree branch push failed (${creation.branch}): ${errMsg}`);
                await wtReply(t('card.repo.riff_worktree_push_failed', { branch: creation.branch, error: errMsg }, loc), creation.path, ...attachedWorktreePaths(e));
              }
            }
            await wtReply(t('cmd.repo.worktree_created', {
              path: creation.path, branch: creation.branch, base: creation.baseRef,
            }, loc), creation.path);
            // The reply above awaited a Lark round-trip — a plain selection
            // (not gated by worktreeCreating) can land in that window. Re-check
            // right before committing. Mirror of the card-side double guard.
            if (wtSessionChanged()) {
              logger.info(`[${logTag}] Worktree ${creation.path} created but session changed during reply — not switching`);
              await wtReply(t('cmd.repo.worktree_created_not_switched', { path: creation.path, branch: creation.branch }, loc), creation.path);
              break;
            }
            try {
              await commitRepoSelection(creation.path, `${basename(creation.path)} (${creation.branch})`, `/repo wt`);
            } catch (e) {
              // The worktree DOES exist — only the switch failed. Don't report
              // it as a creation failure, or a retry trips over "already exists".
              logger.warn(`[${logTag}] Worktree ${creation.path} created but switching failed: ${e instanceof Error ? e.message : e}`);
              await wtReply(t('cmd.repo.worktree_switch_failed', { path: creation.path, error: e instanceof Error ? e.message : String(e) }, loc), creation.path);
            }
          } finally {
            ds.worktreeCreating = false;
          }
          break;
        }

        // Plain selections are blocked while a worktree creation/commit is in
        // flight: the worktree commit awaits (Lark replies, prompt prep) after
        // its generation checks, and a plain selection interleaving there
        // would double-fork. One lock gates both kinds until the commit
        // settles. (Bare `/repo` without pending only posts the picker card —
        // harmless, so it stays open.)
        if ((ds?.worktreeCreating || ds?.pendingRepoCommitInFlight) && (repoArg || ds?.pendingRepo)) {
          await sessionReply(rootId, t('cmd.repo.worktree_in_progress', undefined, loc));
          break;
        }

        if (repoArg && /^here$/i.test(repoArg)) {
          const currentDir = resolveCurrentChatWorkingDirForRepo(ds, loc);
          if (!currentDir) {
            await sessionReply(rootId, t('cmd.repo.here_missing', undefined, loc));
            break;
          }
          await commitRepoSelection(currentDir, basename(currentDir), '/repo here');
          break;
        }

        // Numeric arg → pick by 1-based index from the last scan.
        if (repoArg && ds && /^\d+$/.test(repoArg)) {
          const repoIndex = parseInt(repoArg, 10);
          const cached = currentRepoScanChoices();
          if (!cached || cached.length === 0) {
            await sessionReply(rootId, t('cmd.repo.no_prior_scan', undefined, loc));
            break;
          }
          if (repoIndex < 1 || repoIndex > cached.length) {
            await sessionReply(rootId, t('cmd.repo.index_out_of_range', { max: cached.length }, loc));
            break;
          }
          const project = cached[repoIndex - 1];
          await commitRepoSelection(project.path, `${project.name} (${project.branch})`, `/repo ${repoIndex}`);
          break;
        }

        // Non-numeric arg → a path (relative/absolute) or first-level project
        // name under workingDir; resolve it directly and skip the card.
        if (repoArg && ds) {
          const resolved = resolveRepoSelection(repoArg, getProjectScanDirs(ds));
          if (!resolved) {
            await sessionReply(rootId, t('cmd.repo.path_not_found', { arg: repoArg }, loc));
            break;
          }
          await commitRepoSelection(resolved.path, resolved.displayName, `/repo ${repoArg}`);
          break;
        }

        // Bare `/repo` while a repo card is pending → launch right away in the
        // default workingDir. This is the text-command twin of the card's
        // "start directly" button (and replaces the old `/skip` command).
        // Mid-session bare `/repo` (no pending) still falls through to the card.
        if (!repoArg && ds?.pendingRepo) {
          // Validate the configured workingDir before spawning — `forkWorker`
          // doesn't, so a dead cwd would otherwise spawn-and-fail silently. Same
          // guard the card path runs below. On failure we keep the pending state
          // so the user can recover with `/repo <valid-path>` (no card here).
          const invalidDirs = invalidConfiguredWorkingDirs(ds, ds.larkAppId ?? larkAppId);
          if (invalidDirs.length > 0) {
            await sessionReply(rootId, scrubRepoText(t('cmd.repo.working_dir_not_exist', { dirs: invalidDirs.map(d => `\`${d}\``).join(', ') }, loc), ...invalidDirs));
            break;
          }
          const cwd = getSessionWorkingDir(ds);
          // bare /repo is the text twin of skip_repo: launch in the default
          // cwd without pinning it (forkPendingCli does not write workingDir).
          // Confirmation + card withdraw run under the claim inside forkPendingCli.
          await forkPendingCli(scrubRepoText(t('cmd.skip.opened', { cwd }, loc), cwd));
          logger.info(`[${logTag}] Bare /repo while pending → launch in workingDir ${cwd}`);
          break;
        }

        if (ds?.worker && !ds.worker.killed) {
          await sessionReply(rootId, t('cmd.repo.warning_running', undefined, loc));
        }

        const scanDirs = getProjectScanDirs(ds);
        const invalidDirs = invalidConfiguredWorkingDirs(ds, ds?.larkAppId ?? larkAppId);
        if (invalidDirs.length > 0) {
          // The session's own directory is gone (typically a deleted worktree),
          // not a bots.json problem: bring up the recovery card instead.
          if (ds?.workingDir && !ds.pendingRepo) {
            await publishWorkingDirRecovery(ds, getSessionWorkingDir(ds), {
              sessionReply: (rid, content, msgType) => sessionReply(rid, content, msgType),
              lastRepoScan,
            }, { force: true });
            break;
          }
          await sessionReply(rootId, scrubRepoText(t('cmd.repo.working_dir_not_exist', { dirs: invalidDirs.map(d => `\`${d}\``).join(', ') }, loc)));
          break;
        }
        const validDirs = scanDirs.filter(d => existsSync(d));
        if (validDirs.length === 0) {
          await sessionReply(rootId, scrubRepoText(t('cmd.repo.scan_dir_not_exist', { dirs: scanDirs.join(', ') }, loc), ...scanDirs));
          break;
        }
        let scanBudgetHit = false;
        const projects = scanMultipleProjects(validDirs, 3, {
          ...repoPickerScanOptions(),
          onBudgetExceeded: () => { scanBudgetHit = true; },
        });
        if (projects.length === 0) {
          // Distinguish "genuinely no repos here" from "we bailed at the scan
          // budget before we could find them" — the latter is actionable
          // (narrow the root / give an explicit path) and must not read as an
          // empty projects dir.
          const key = scanBudgetHit ? 'cmd.repo.scan_budget_no_repos' : 'cmd.repo.no_git_repos';
          await sessionReply(rootId, t(key, { dirs: validDirs.join(', ') }, loc));
          break;
        }
        if (scanBudgetHit) {
          // We have a partial list; show it but warn it may be incomplete so a
          // missing target repo doesn't look like it simply isn't there.
          await sessionReply(rootId, t('cmd.repo.scan_budget_partial', undefined, loc));
        }
        if (ds) lastRepoScan.set(ds.chatId, projects);
        const currentCwd = getSessionWorkingDir(ds);
        const cardJson = buildRepoSelectCard(projects, currentCwd, rootId, loc, ds ? getBot(ds.larkAppId).config.worktreeMultiPicker : undefined, undefined, recentRepoChoices(ds, projects, message.senderId));
        const repoCardMsgId = await sessionReply(rootId, cardJson, 'interactive');
        if (ds) {
          ds.repoCardMessageId = repoCardMsgId;
          announcePendingRepoSession(ds);
        }
        logger.info(`[${logTag}] Sent repo card with ${projects.length} project(s)`);
        break;
      }

      case '/retry': {
        if (!ds) {
          await replyNoSession(replyHere, loc, 'cmd.retry.no_session');
          break;
        }
        const failedTurn = ds.session.lastFailedTurn;
        if (!failedTurn) {
          await sessionReply(rootId, t('cmd.retry.no_failed_turn', undefined, loc));
          break;
        }
        const cooldownMs = retryCooldownRemaining(failedTurn);
        if (cooldownMs > 0) {
          await sessionReply(rootId, t('cmd.retry.cooldown', { seconds: Math.ceil(cooldownMs / 1000) }, loc));
          break;
        }
        // Already being re-sent by an input whose CLI restart is still running.
        if (failedTurnRewindInFlight(ds, failedTurn.turnId)) {
          await sessionReply(rootId, t('card.action.retry_turn_in_flight', undefined, loc));
          break;
        }
        // Strip clientUserMessageId to avoid dedup conflicts (same as retry_last_task)
        const retryCodexAppInput = failedTurn.codexAppInput
          ? (({ clientUserMessageId: _prior, ...input }) => input)(failedTurn.codexAppInput)
          : undefined;
        const retryTurnId = `retry-${randomUUID()}`;
        const willUseLiveWorker = !!(ds.worker && !ds.worker.killed);
        const replayed = prepareHookEnvelopeForReplay({
          ds,
          content: failedTurn.cliInput,
          turnId: retryTurnId,
          hookEnvelope: failedTurn.hookEnvelope,
          willUseLiveWorker,
        });
        const retryInput: CliTurnPayload = {
          content: replayed.content,
          ...(failedTurn.isFollowUp ? { isFollowUp: true as const } : {}),
          ...(replayed.hookEnvelope ? { hookEnvelope: replayed.hookEnvelope } : {}),
          ...(retryCodexAppInput ? { codexAppInput: retryCodexAppInput } : {}),
          // FailedTurnRecord retains the exact attachments for replay; carry
          // them so Qoder native vision paths are rebuilt (localImages is
          // derived from attachments at the worker-pool/fork boundary).
          ...(failedTurn.attachments?.length ? { attachments: structuredClone(failedTurn.attachments) } : {}),
          // localImages-only follow-ups have no attachment records.
          ...(failedTurn.localImages?.length ? { localImages: structuredClone(failedTurn.localImages) } : {}),
        };
        const rollbackReplyRouting = inheritTurnReplyRouting(ds, failedTurn.turnId, retryTurnId);
        let accepted = false;
        try {
          if (willUseLiveWorker) {
            // A turn that failed without any output is cut first, so the
            // retry replaces it instead of stacking on top.
            accepted = sendWorkerInput(ds, retryInput, retryTurnId, { failedTurnResendOf: failedTurn.turnId });
          } else {
            accepted = forkManualTurn(ds, retryInput, retryTurnId, forkWorker);
          }
        } catch (err) {
          logger.warn(`[${logTag}] /retry failed before acceptance: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (!accepted) {
          rollbackReplyRouting();
          sessionStore.updateSession(ds.session);
          await sessionReply(rootId, t('cmd.retry.submit_failed', undefined, loc));
          break;
        }
        // Update retry state + record the input as the session's last CLI turn
        // (same post-acceptance pattern as the daemon's live-worker path).
        markRetryAttempt(ds.session);
        rememberLastCliInput(ds, failedTurn.userPrompt, retryInput, retryTurnId);
        // The retry is this session's latest turn now: retire the previous card's rows.
        noteReplyCardTurnStarted(ds, retryTurnId);
        if (ds.streamCardPending) advancePendingStreamingCardTurn(ds);
        sessionStore.updateSession(ds.session);
        logger.info(`[${logTag}] /retry re-injected turn ${failedTurn.turnId.slice(0, 8)} (attempt #${ds.session.lastFailedTurn?.retryCount ?? 1})`);
        await sessionReply(rootId, t('cmd.retry.success', { errorCode: failedTurn.errorCode ?? 'unknown' }, loc));
        break;
      }

      case '/idlecompact': {
        if (!ds) {
          await replyNoSession(replyHere, loc);
          break;
        }
        if (!canOperateForCommandMessage(ds.larkAppId, ds.chatId, message)) {
          await sessionReply(rootId, t('daemon.cmd_allowed_users_only', { cmd }, loc));
          break;
        }
        if (!sessionSupportsIdleAutoCompact(ds)) {
          await sessionReply(rootId, t('card.idle_compact.unsupported', undefined, loc));
          break;
        }
        const parsed = parseIdleAutoCompactCommand(message.content.trim().replace(/^\/idlecompact\b/i, ''));
        const minK = String(Math.round(IDLE_AUTO_COMPACT_MIN_CONTEXT_TOKENS / 1000));
        if (parsed.kind === 'invalid') {
          await sessionReply(rootId, t('cmd.idlecompact.usage', undefined, loc));
          break;
        }
        if (parsed.kind === 'status') {
          const setting = ds.session.idleAutoCompact;
          await sessionReply(rootId, t(
            isIdleAutoCompactEnabled(ds.session) ? 'cmd.idlecompact.status_on' : 'cmd.idlecompact.status_off',
            { minutes: idleAutoCompactMinutes(setting), min: minK },
            loc,
          ));
          break;
        }
        const previous = ds.session.idleAutoCompact ? { ...ds.session.idleAutoCompact } : undefined;
        const setting = applyIdleAutoCompactSetting(ds.session, parsed.kind === 'on'
          ? { enabled: true, ...(parsed.minutes !== undefined ? { minutes: parsed.minutes } : {}) }
          : { enabled: false });
        try {
          sessionStore.updateSession(ds.session);
        } catch (err) {
          if (previous) ds.session.idleAutoCompact = previous;
          else delete ds.session.idleAutoCompact;
          logger.warn(`[${logTag}] /idlecompact save failed: ${err instanceof Error ? err.message : String(err)}`);
          await sessionReply(rootId, t('card.idle_compact.save_failed', undefined, loc));
          break;
        }
        // Refresh the live card's toggle label; best-effort.
        try { scheduleActiveRuntimePatch(ds); } catch { /* card refresh is cosmetic */ }
        await sessionReply(rootId, setting.enabled
          ? t('card.idle_compact.enabled', { minutes: idleAutoCompactMinutes(setting) }, loc)
          : t('card.idle_compact.disabled', undefined, loc));
        break;
      }

      case '/rewind': {
        if (!ds) {
          await replyNoSession(replyHere, loc);
          break;
        }
        const rewindCliId = ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId ?? getBot(ds.larkAppId).config.cliId;
        // Context rollback mutates the CLI's native session store; only Claude Code's
        // append-only jsonl has a safe truncate-and-resume contract today.
        if (rewindCliId !== 'claude-code' || isRemoteBackendSession(ds) || isSharedAdoptSession(ds) || ds.adoptedFrom) {
          await sessionReply(rootId, t('cmd.rewind.unsupported_cli', { cliName: sessionCliDisplayName(ds) }, loc));
          break;
        }
        if (isSessionTransferring(ds) || hasProtectedSessionMutationOwnership(ds)) {
          await sessionReply(rootId, t('cmd.rewind.busy', undefined, loc));
          break;
        }
        // Same idle gate as /fork: cutting a transcript mid-turn would drop the
        // half-written turn while the live CLI still holds it in memory.
        const rewindScreen = ds.lastScreenStatus;
        if (ds.worker && !ds.worker.killed && rewindScreen !== 'idle' && rewindScreen !== 'limited') {
          await sessionReply(rootId, t('cmd.rewind.busy', undefined, loc));
          break;
        }
        // The canonical resolver follows the frozen config profile and the sandbox
        // BOT_HOME redirect — the paths the CLI actually wrote.
        const rewindTranscript = ds.session.cliSessionId
          ? resolveSessionTranscriptPath({
              cliId: 'claude-code',
              sessionId: ds.session.sessionId,
              cliSessionId: ds.session.cliSessionId,
              cwd: getSessionWorkingDir(ds),
              larkAppId: ds.larkAppId,
              fresh: true,
            })
          : null;
        const rewindJsonl = rewindTranscript?.path ?? null;
        // Every read and the cut re-check the file they open against the tree
        // the CLI can write to; the resolver's own check is from before. The
        // backup of such a transcript goes to a daemon-owned directory.
        const rewindScope = rewindTranscript?.writableTreeRoot
          ? {
              writableTreeRoot: rewindTranscript.writableTreeRoot,
              backupDir: rewindBackupDirForSession(config.session.dataDir, ds.session.sessionId),
            }
          : {};
        if (!rewindJsonl) {
          await sessionReply(rootId, t('cmd.rewind.no_transcript', undefined, loc));
          break;
        }
        const rewindArg = message.content.replace(/^\/rewind\s*/i, '').trim();
        // Everything after the CLI/path gates touches the filesystem and can
        // throw (file rotated away by /clear, EACCES, …). HandleCommand's
        // top-level catch only logs, so without this local catch the user gets
        // NO reply while the CLI may already have been stopped.
        try {
          const checkpoints = scanClaudeTranscriptCheckpoints(rewindJsonl, REWIND_CHECKPOINT_LIMIT, rewindScope);
          const formatCheckpointAt = (iso?: string): string => {
            if (!iso) return '-';
            const d = new Date(iso);
            if (Number.isNaN(d.getTime())) return iso;
            const p = (n: number) => String(n).padStart(2, '0');
            return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
          };
          if (!rewindArg) {
            if (checkpoints.length === 0) {
              await sessionReply(rootId, t('cmd.rewind.list_empty', undefined, loc));
              break;
            }
            // List and accepted range share one limit: an index never shown is
            // never accepted either.
            const shown = checkpoints.slice(0, REWIND_CHECKPOINT_LIMIT);
            const lines = shown.map(cp => t(
              cp.beforeCompaction ? 'cmd.rewind.list_item_compacted' : 'cmd.rewind.list_item',
              { index: cp.index, at: formatCheckpointAt(cp.at), preview: cp.preview || t('cmd.rewind.no_text', undefined, loc) },
              loc,
            ));
            await sessionReply(rootId, [
              t('cmd.rewind.list_header', { count: shown.length }, loc),
              ...lines,
              t('cmd.rewind.usage', undefined, loc),
            ].join('\n'));
            break;
          }
          const rewindMatch = /^(\d+)(?:\s+(confirm))?$/i.exec(rewindArg);
          if (!rewindMatch) {
            await sessionReply(rootId, t('cmd.rewind.usage', undefined, loc));
            break;
          }
          const rewindIndex = Number(rewindMatch[1]);
          if (!Number.isInteger(rewindIndex) || rewindIndex < 1 || rewindIndex > checkpoints.length) {
            await sessionReply(rootId, t('cmd.rewind.out_of_range', { count: checkpoints.length }, loc));
            break;
          }
          const rewindTarget = checkpoints[rewindIndex - 1]!;
          if (rewindTarget.beforeCompaction) {
            await sessionReply(rootId, t('cmd.rewind.before_compaction', { index: rewindIndex }, loc));
            break;
          }
          if (!rewindTarget.resumable) {
            await sessionReply(rootId, t('cmd.rewind.first_turn', { index: rewindIndex }, loc));
            break;
          }
          const rewindSessionKey = ds.session.sessionId;
          const pendingPreview = pendingRewindPreviews.get(rewindSessionKey);
          if (rewindMatch[2] && pendingPreview && (
            pendingPreview.index !== rewindIndex
            || !findCheckpoint([rewindTarget], pendingPreview.target)
          )) {
            pendingRewindPreviews.delete(rewindSessionKey);
            await sessionReply(rootId, t('cmd.rewind.moved', undefined, loc));
            break;
          }
          if (!rewindMatch[2] || !pendingPreview) {
            // Confirm without a matching preview falls back to a preview: the user
            // must see exactly what will be removed before anything is cut.
            pendingRewindPreviews.set(rewindSessionKey, { index: rewindIndex, target: rewindTarget });
            await sessionReply(rootId, t('cmd.rewind.confirm_prompt', {
              index: rewindIndex,
              turns: rewindIndex,
              // From the scan's own descriptor: never a second read by path.
              bytes: rewindTarget.removedBytes,
              preview: rewindTarget.preview || t('cmd.rewind.no_text', undefined, loc),
            }, loc));
            break;
          }
          pendingRewindPreviews.delete(rewindSessionKey);
          const rewindOutcome = await withBotTurnMutation(ds.larkAppId, async () => {
            const asError = (err: unknown, prefix?: string) => ({
              ok: false as const,
              code: 'error' as const,
              error: `${prefix ? `${prefix}: ` : ''}${err instanceof Error ? err.message : String(err)}`,
            });
            const current = [...activeSessions.values()].find(
              candidate => candidate.session.sessionId === rewindSessionKey
                && candidate.session.status === 'active',
            );
            if (!current) return { ok: false as const, code: 'gone' as const };
            if (hasProtectedSessionMutationOwnership(current) || isSessionTransferring(current)) {
              return { ok: false as const, code: 'busy' as const };
            }
            const st = current.lastScreenStatus;
            if (current.worker && !current.worker.killed && st !== 'idle' && st !== 'limited') {
              return { ok: false as const, code: 'busy' as const };
            }
            try {
              // Stop the CLI first so it cannot append to the transcript we are about to cut.
              const stoppingWorker = current.worker;
              const suspended = suspendWorker(current, 'context_rewind');
              // suspendWorker only covers tmux-family backends; on pty (or when it
              // refuses) killWorker is the ONLY path that stops the CLI. It must
              // not be skipped — a live CLI keeps appending to the file we cut.
              if (!suspended) killWorker(current);
              // suspend/kill only send IPC. The worker tears the CLI down (tmux
              // destroySession / pty kill) before it exits, so wait for the worker
              // process itself (SIGKILL backstop is 7s), then for the file to settle.
              const exited = stoppingWorker ? trackProcessExited(stoppingWorker) : { alreadyExited: true };
              if (!exited.alreadyExited && exited.done
                && !await waitAllWithin([exited.done], Date.now() + 15_000)) {
                return { ok: false as const, code: 'error' as const, error: 'worker did not exit' };
              }
              // Process exit is not proof the persistent backing (tmux/herdr/
              // zellij/zmx pane) is gone: a workerless session's orphan kill is
              // best-effort and a SIGKILL-backstopped worker can leave the pane
              // alive. An idle surviving CLI never grows the file, so the quiet
              // wait cannot detect it; truncating anyway would let the next cold
              // spawn RE-ATTACH that CLI (still holding the full old context) and
              // keep appending to the cut file. Kill once more idempotently and
              // require a confirmed-missing backing — fail CLOSED here, unlike
              // /restart which deliberately fails open on an indeterminate pane.
              const backingType = getSessionPersistentBackendType(current);
              if (backingType) {
                const backingTarget = persistentBackendTargetForSession(current);
                if (backingTarget) {
                  try {
                    if (backingTarget.backendType === 'tmux' && current.session.nativeStatusRelayWitness) {
                      killOwnedPersistentBackendTarget(backingTarget, current.session);
                    } else {
                      killPersistentBackendTarget(backingTarget, current.session.sessionId);
                      const probe = probePersistentBackendTargetAfterKill(backingTarget);
                      if (probe !== 'missing') {
                        return { ok: false as const, code: 'error' as const, error: `backing ${backingType} session still present after stop (${probe}); refusing to rewind` };
                      }
                    }
                  } catch (err) {
                    return asError(err, 'could not verify backing session is stopped');
                  }
                }
              }
              // Inside the try: if the file vanished after the CLI was stopped,
              // this must surface as a failure reply, not escape to the
              // log-only top-level catch while the session is already cold.
              if (!await waitForTranscriptQuiet(rewindJsonl)) {
                return { ok: false as const, code: 'error' as const, error: 'transcript is still being written' };
              }
              // The re-scan and the cut go through ONE open descriptor: the
              // offset is cut on exactly the file it was read from, never on
              // whatever the path names by the time of the cut.
              const cut = withOpenTranscript(rewindJsonl, {
                ...rewindScope,
                onBackupWritten: path => registerRewindBackup(path, config.session.dataDir, note => logger.warn(`[${logTag}] ${note}`)),
              }, transcript => {
                // Re-resolve the target by identity: the file may have gained a turn
                // between preview and confirm, which shifts every index.
                const target = findCheckpoint(transcript.scan(50), pendingPreview.target);
                // index must still match: a turn that landed after the preview would
                // otherwise be removed silently along with the previewed ones.
                if (!target || target.index !== pendingPreview.index || target.beforeCompaction || !target.resumable) {
                  return { ok: false as const, code: 'moved' as const };
                }
                // Persist replay-state clearing BEFORE the cut: if this throws
                // (sqlite busy, disk full), nothing has been truncated and the
                // live session keeps its previous /retry state.
                const savedReplay = {
                  lastUserPrompt: current.session.lastUserPrompt,
                  lastCliInput: current.session.lastCliInput,
                  lastCliInputTurnId: current.session.lastCliInputTurnId,
                  lastFailedTurn: current.session.lastFailedTurn,
                };
                const restoreReplay = () => {
                  current.session.lastUserPrompt = savedReplay.lastUserPrompt;
                  current.session.lastCliInput = savedReplay.lastCliInput;
                  current.session.lastCliInputTurnId = savedReplay.lastCliInputTurnId;
                  current.session.lastFailedTurn = savedReplay.lastFailedTurn;
                };
                current.session.lastUserPrompt = undefined;
                current.session.lastCliInput = undefined;
                current.session.lastCliInputTurnId = undefined;
                current.session.lastFailedTurn = undefined;
                try {
                  sessionStore.updateSession(current.session);
                } catch (err) {
                  restoreReplay();
                  return asError(err, 'could not persist rewind state');
                }
                try {
                  if (rewindScope.backupDir) mkdirSync(rewindScope.backupDir, { recursive: true, mode: 0o700 });
                  return { ok: true as const, result: transcript.cut(target.offset) };
                } catch (err) {
                  // Cut never happened — restore the replay fields so the failed
                  // attempt leaves the session as it was.
                  restoreReplay();
                  try { sessionStore.updateSession(current.session); } catch { /* best effort */ }
                  return asError(err);
                }
              });
              if (!cut.ok) return cut;
              const result: RewindResult = cut.result;
              // The CLI will cold-resume from the truncated transcript under the SAME
              // native session id, so group-context coverage still marks the dropped
              // turn's background as delivered and it is not re-injected.
              //
              // Post-cut cleanup is best-effort. The rewind itself is durable
              // (backup + truncate already landed): reporting "failed" here would
              // invite a retry against the already-truncated file and hide the
              // backup path. Interrupted-turn journal offsets point into the
              // removed tail; if removal fails, surface it as a warning, not an
              // error. The next worker's restore treats a stale/missing journal
              // conservatively (skip + notice).
              let cleanupError: string | undefined;
              try {
                clearBridgeTurnJournal(join(config.session.dataDir, 'turn-marks', `${current.session.sessionId}.json`));
              } catch (err) {
                cleanupError = err instanceof Error ? err.message : String(err);
                logger.warn(`[${logTag}] /rewind truncation succeeded but interrupted-turn journal cleanup failed: ${cleanupError}`);
              }
              return {
                ok: true as const,
                ...result,
                ...(cleanupError ? { cleanupError } : {}),
              };
            } catch (err) {
              return asError(err);
            }
          });
          if (!rewindOutcome.ok) {
            if (rewindOutcome.code === 'gone') await replyNoSession(replyHere, loc);
            else if (rewindOutcome.code === 'busy') await sessionReply(rootId, t('cmd.rewind.busy', undefined, loc));
            else if (rewindOutcome.code === 'moved') await sessionReply(rootId, t('cmd.rewind.moved', undefined, loc));
            else await sessionReply(rootId, t('cmd.rewind.failed', { error: rewindOutcome.error ?? 'unknown' }, loc));
            break;
          }
          logger.info(
            `[${logTag}] /rewind rolled back to checkpoint ${rewindIndex}, removed ${rewindOutcome.removedBytes} bytes, backup ${rewindOutcome.backupPath}`,
          );
          // How long the backup stays (rewind-backup-retention.ts).
          const backupRetention = {
            days: Math.round(REWIND_BACKUP_RETENTION.maxAgeMs / 86_400_000),
            keep: REWIND_BACKUP_RETENTION.maxPerTranscript,
          };
          const rewindDoneMessage = rewindOutcome.cleanupError
            ? t('cmd.rewind.done_cleanup_warn', {
              turns: rewindIndex,
              bytes: rewindOutcome.removedBytes,
              backup: rewindOutcome.backupPath,
              ...backupRetention,
              error: rewindOutcome.cleanupError,
            }, loc)
            : t('cmd.rewind.done', {
              turns: rewindIndex,
              bytes: rewindOutcome.removedBytes,
              backup: rewindOutcome.backupPath,
              ...backupRetention,
            }, loc);
          // The truncation + backup are already durable here, and this notice
          // is the ONLY message carrying the backup path. A send failure
          // (root-message 400, network) must not unwind to the outer catch,
          // which would answer "回退失败" against the already-cut file and
          // invite a retry against shifted indices — same ordering rule as
          // /fork's created notice. Swallow locally, then make one minimal
          // retry that still carries the backup path.
          try {
            await sessionReply(rootId, rewindDoneMessage);
          } catch (sendErr) {
            logger.warn(`[${logTag}] /rewind succeeded but the done reply failed: ${sendErr instanceof Error ? sendErr.message : String(sendErr)}; backup ${rewindOutcome.backupPath}`);
            try {
              await sessionReply(rootId, t('cmd.rewind.done_plain', { backup: rewindOutcome.backupPath, ...backupRetention }, loc));
            } catch (fallbackErr) {
              logger.warn(`[${logTag}] /rewind plain-text fallback reply also failed: ${fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)}; backup ${rewindOutcome.backupPath}`);
            }
          }
          // The rewind is settled and reported: prune the directory its backup
          // went to, this backup left alone (rewind-backup-retention.ts). Not
          // awaited — nothing waits on it.
          void pruneRewindBackupsBeside(rewindOutcome.backupPath, {
            dataDir: config.session.dataDir,
            log: note => logger.info(`[${logTag}] ${note}`),
          });
        } catch (err) {
          const errorText = err instanceof Error ? err.message : String(err);
          const errnoCode = (err as NodeJS.ErrnoException | null)?.code;
          // The resolved path can disappear between resolving and scanning
          // (/clear rotation, scratch-tree reclaim, rename).
          await sessionReply(rootId, errnoCode === 'ENOENT'
            ? t('cmd.rewind.no_transcript', undefined, loc)
            : t('cmd.rewind.failed', { error: errorText }, loc));
        }
        break;
      }

      case '/status': {
        if (ds) {
          const alive = ds.worker && !ds.worker.killed;
          const idle = formatUptime(Date.now() - ds.lastMessageAt);
          const termUrl = ds.workerPort ? buildTerminalUrl(ds) : '-';
          const botCfg = getBot(ds.larkAppId).config;
          const migratedFrozenRuntime = ds.session.agentFrozen && !ds.session.cliRuntime
            ? resolveCliRuntime({
                cliId: ds.session.cliId ?? botCfg.cliId,
                cliPathOverride: ds.session.cliPathOverride,
                context: 'status session cliRuntime',
              })
            : undefined;
          const effectiveRuntime = ds.session.cliRuntime
            ?? migratedFrozenRuntime
            ?? (!ds.session.agentFrozen ? botCfg.cliRuntime : undefined);
          const effectivePath = ds.session.agentFrozen
            ? ds.session.cliPathOverride
            : ds.session.cliPathOverride ?? botCfg.cliPathOverride;
          const runtimeName = configuredRuntimeDisplayName(effectiveRuntime)
            ?? getCliDisplayName(ds.session.cliId ?? botCfg.cliId);
          const latestRuntimeVersion = getCurrentCliVersion(runtimeInstallationKey({
            cliId: ds.session.cliId ?? botCfg.cliId,
            cliRuntime: effectiveRuntime,
            cliPathOverride: effectivePath,
          }));
          const effectiveCliId = ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId ?? botCfg.cliId;
          const agyAccountLine = effectiveCliId === 'antigravity'
            ? formatAntigravityStatusLine({
                sessionAccountId: ds.antigravityAccountId ?? ds.session.antigravityAccountId,
                inspection: inspectAntigravityAccounts(),
              })
            : undefined;
          const qoderModeValue = effectiveCliId === 'qodercli'
            ? (ds.activeRuntimeMode ?? ds.session.qoderMode)
            : undefined;
          const execution = alive && effectiveCliId === 'codex-app' ? codexAppExecutionLine(ds, loc) : undefined;
          const lines = [
            `Session: ${ds.session.sessionId}`,
            ...(execution ? [execution] : []),
            ...[modelPinText(resolveSessionModelPinView(ds, botCfg))].filter((s): s is string => !!s),
            ...(ds.session.cliInstanceBinding ? [`Codex instance: ${ds.session.cliInstanceBinding.instanceId ?? 'legacy'} (${ds.session.cliInstanceBinding.source}; ${ds.session.creationSource ?? 'legacy'})`] : []),
            ...(agyAccountLine ? [agyAccountLine] : []),
            ...(qoderModeValue ? [`Mode: ${qoderModeValue}`] : []),
            `Status: ${alive ? t('cmd.status.running', undefined, loc) : t('cmd.status.waiting', undefined, loc)}`,
            `Terminal: ${termUrl}`,
            `CWD: ${getSessionWorkingDir(ds)}`,
            `${runtimeName}: v${ds.cliVersion}${latestRuntimeVersion !== 'unknown' && ds.cliVersion !== latestRuntimeVersion ? ` (latest: v${latestRuntimeVersion})` : ''}`,
            ...(alive ? [`Uptime: ${formatUptime(Date.now() - ds.spawnedAt)}`] : []),
            `Last message: ${idle} ago`,
            `Active sessions: ${getActiveCount()}`,
            // Trigger-user auth: whose credentials this session's CLI calls are
            // using RIGHT NOW. Shown only when the policy is on — otherwise the
            // answer is "the machine's", which is the historical behavior and
            // not something /status has ever claimed to report.
            ...await triggerUserAuthStatusLines(botCfg, message.senderId),
          ];
          await sessionReply(rootId, lines.join('\n'));
        } else {
          const fallbackCfg = larkAppId ? getBot(larkAppId).config : undefined;
          const fallbackCliName = configuredRuntimeDisplayName(fallbackCfg?.cliRuntime)
            ?? (fallbackCfg ? getCliDisplayName(fallbackCfg.cliId) : 'CLI');
          const fallbackVersion = fallbackCfg
            ? getCurrentCliVersion(runtimeInstallationKey({
                cliId: fallbackCfg.cliId,
                cliRuntime: fallbackCfg.cliRuntime,
                cliPathOverride: fallbackCfg.cliPathOverride,
              }))
            : getCurrentCliVersion();
          await sessionReply(rootId, t('cmd.status.fallback_no_session', {
            count: getActiveCount(),
            cliName: fallbackCliName,
            version: fallbackVersion,
          }, loc));
        }
        break;
      }

      case '/schedule': {
        const scheduleArgs = message.content.replace(/^\/schedule\s*/i, '');
        const chatId = (ds?.chatId ?? message.chatId)!;
        const scheduleKnownPeerBot = !!larkAppId
          && message.senderId !== getBot(larkAppId).botOpenId
          && isKnownPeerBot(config.session.dataDir, larkAppId, message.senderId);
        // A user-stamped open_id is not human evidence when cross-ref already
        // identifies it as a peer bot. Keep that bot out of NL task ownership;
        // its management identity comes from scheduleOperateContext instead.
        const scheduleSenderIsUser = message.senderType === 'user' && !scheduleKnownPeerBot;
        // Only a Feishu-stamped app/bot sender carries the bot-locked operate
        // union/app evidence. A sender_type='user' cross-ref peer (even one
        // learned as a bot) must stay on the narrowed human/member path.
        const scheduleStampedBot = message.senderType === 'app' || message.senderType === 'bot';
        await handleScheduleCommand(
          scheduleArgs, rootId, chatId, deps, larkAppId,
          // Non-human senders (bots, and anything else Lark reports as an app)
          // must not hand their own identity to a task: a bot-created task that
          // could query as itself would let any caller of that bot borrow its
          // access, with the audit trail pointing at the bot. Such a task is
          // ownerless and fails closed later.
          scheduleSenderIsUser ? message.senderId : undefined,
          scheduleSenderIsUser ? message.senderUnionId : undefined,
          // The management gate still needs the Lark-stamped bot identity to
          // distinguish operate-trusted bots from talk-only chat-leg senders.
          scheduleStampedBot
            ? { openId: message.senderId || undefined, unionId: message.senderUnionId, appId: message.senderAppId }
            : undefined,
          // The exact operate identity the ingress entry's outer gate narrowed
          // (thread vs new-topic treat cross-ref peers differently).
          scheduleOperateContext,
        );
        logger.info(`[${logTag}] Schedule command handled`);
        break;
      }

      case '/dashboard': {
        const dashboardArgs = message.content.replace(/^\/dashboard\s*/i, '');
        const chatId = ds?.chatId ?? message.chatId ?? '';
        await handleDashboardCommand(message, dashboardArgs, rootId, chatId, deps, larkAppId);
        logger.info(`[${logTag}] Dashboard command handled (sub=${dashboardArgs.trim().split(/\s+/)[0] || 'overview'})`);
        break;
      }

      case '/dash': {
        const chatId = ds?.chatId ?? message.chatId ?? '';
        await handleDashboardCommand(message, 'link', rootId, chatId, deps, larkAppId);
        logger.info(`[${logTag}] Dashboard link command handled`);
        break;
      }

      // 两条入口在 classifySlash 之后直接派发 /sessions，进不到这个 case。
      // 留着是 schema↔switch 对齐守卫的锚点，删了测试会红。
      case '/sessions': {
        const chatId = ds?.chatId ?? message.chatId ?? '';
        await handleGroupSessionsCommand(message, rootId, chatId, deps, larkAppId);
        logger.info(`[${logTag}] Current-group sessions command handled`);
        break;
      }

      case '/role': {
        const chatId = ds?.chatId ?? message.chatId;
        if (!chatId || !larkAppId) {
          await sessionReply(rootId, t('role.no_chat', undefined, loc));
          break;
        }
        const roleArgs = message.content.replace(/^\/role\s*/i, '');
        await handleRoleCommand(roleArgs, rootId, chatId, larkAppId, message.senderId, deps);
        logger.info(`[${logTag}] Role command handled`);
        break;
      }

      case '/botconfig': {
        const appId = larkAppId ?? ds?.larkAppId;
        if (!appId) {
          await sessionReply(rootId, t('cmd.config.no_bot', undefined, loc));
          break;
        }
        await handleConfigCommand(message, rootId, appId, deps, chatType);
        logger.info(`[${logTag}] Config command handled`);
        break;
      }

      // Issue Board：`/issue` 出看板卡片，后续都在卡片上就地操作（见 issue-command）。
      // 权限门（allowedUsers + invoker lock）在 handler 里，命令入口和每次回调各跑一遍。
      case '/issue': {
        const appId = larkAppId ?? ds?.larkAppId;
        if (!appId) {
          await sessionReply(rootId, t('cmd.config.no_bot', undefined, loc));
          break;
        }
        const sub = message.content.replace(/^\/issue\s*/i, '').trim().split(/\s+/, 1)[0]?.toLowerCase();
        const { handleIssueCommand, handleIssueDone, handleIssueRelease, handleIssueStatus } =
          await import('../im/lark/issue-command.js');
        const { buildIssueCommandDeps } = await import('../im/lark/issue-command-deps.js');

        // 这三个子命令都在**领取时建出来的那个群里**发，锚点从当前会话推。两个候选按
        // sessionAnchorId 的语义给（拉群 → chatId，话题 → rootMessageId），由 handler 依次试。
        const anchors = [message.chatId, rootId];
        if (sub === 'release' || sub === 'done') {
          const handler = sub === 'done' ? handleIssueDone : handleIssueRelease;
          const rel = await handler(appId, message.senderId, anchors, buildIssueCommandDeps());
          await sessionReply(rootId, rel.toast.content);
          logger.info(`[${logTag}] Issue ${sub} handled: ${rel.toast.type}`);
          break;
        }

        if (sub === 'status') {
          const st = await handleIssueStatus(appId, message.senderId, anchors, buildIssueCommandDeps());
          if ('card' in st) await sessionReply(rootId, st.card, 'interactive');
          else await sessionReply(rootId, st.toast.content);
          logger.info(`[${logTag}] Issue status handled: ${'card' in st ? 'card' : 'toast'}`);
          break;
        }

        const r = await handleIssueCommand(appId, message.senderId, buildIssueCommandDeps());
        if ('card' in r) await sessionReply(rootId, r.card, 'interactive');
        else await sessionReply(rootId, r.toast.content);
        logger.info(`[${logTag}] Issue command handled: ${'card' in r ? 'card' : 'toast'}`);
        break;
      }

      case '/skills': {
        const appId = larkAppId ?? ds?.larkAppId;
        if (!appId) {
          await sessionReply(rootId, t('cmd.config.no_bot', undefined, loc));
          break;
        }
        const sub = message.content.replace(/^\/skills\s*/i, '').trim().split(/\s+/, 1)[0]?.toLowerCase();
        if (sub === 'attach' || sub === 'detach') {
          let bot;
          try { bot = getBot(appId); } catch { await sessionReply(rootId, t('cmd.config.no_bot', undefined, loc)); break; }
          const admins = bot.resolvedAllowedUsers ?? [];
          if (admins.length === 0) { await sessionReply(rootId, t('cmd.config.no_owner', undefined, loc)); break; }
          if (!message.senderId || !admins.includes(message.senderId)) { await sessionReply(rootId, t('cmd.config.not_admin', undefined, loc)); break; }
        }
        const result = await runSkillsImCommand(appId, message.content);
        await sessionReply(rootId, result.message);
        logger.info(`[${logTag}] Skills command handled: ${result.ok ? 'ok' : 'error'}`);
        break;
      }

      case '/pair': {
        const code = message.content.replace(/^\/pair\s*/i, '').trim();
        if (!larkAppId) { await sessionReply(rootId, t('role.no_chat', undefined, loc)); break; }
        if (!code) { await sessionReply(rootId, t('pair.usage', undefined, loc)); break; }
        // Resolve the sender's canonical union_id (best-effort) so the web
        // session is keyed stably across apps; degrade to open_id-only.
        const who = await resolveUserUnionId(larkAppId, message.senderId);
        const result = claimPairing(config.session.dataDir, code, { openId: message.senderId, unionId: who.unionId, name: who.name, larkAppId });
        if (result.ok) await sessionReply(rootId, t('pair.ok', undefined, loc));
        else if (result.reason === 'expired') await sessionReply(rootId, t('pair.expired', undefined, loc));
        else if (result.reason === 'already_claimed') await sessionReply(rootId, t('pair.already', undefined, loc));
        else await sessionReply(rootId, t('pair.not_found', undefined, loc));
        logger.info(`[${logTag}] Pair command handled: ${result.ok ? 'ok' : result.reason}`);
        break;
      }

      case '/logout': {
        // 只认这条消息的发送者。`/logout ou_someone_else` 不能撤销别人；
        // 管理员撤销指定成员走 dashboard IPC。
        let botCfg: BotConfig | undefined;
        try {
          botCfg = ds ? getBot(ds.larkAppId).config : (larkAppId ? getBot(larkAppId).config : getAllBots()[0]?.config);
        } catch {
          botCfg = undefined;
        }
        const openId = message.senderId;
        if (!isUsableOpenId(openId)) {
          await sessionReply(rootId, t('cmd.logout.no_sender', undefined, loc));
          break;
        }
        if (!botCfg?.larkAppId) {
          await sessionReply(rootId, t('cmd.logout.no_bot', undefined, loc));
          break;
        }
        // `/logout` withdraws this bot; `/logout all` every bot of the sender on this host.
        const logoutAll = /^\/logout\s+all\s*$/i.test(message.content.trim());
        const revokeArgs = {
          openId,
          appId: botCfg.larkAppId,
          brand: normalizeBrand(botCfg.brand),
          sessionDataDir: config.session.dataDir,
        };
        let completeLogoutAll = false;
        if (logoutAll) {
          // 生产 fleet 一个 daemon 只注册一个 bot（BOTMUX_BOT_INDEX），进程内 getBot
          // 看不到目录里其他 appId；兄弟机器人的 brand 从 bots.json 全量配置解析，
          // 否则跨 brand（feishu/lark）时 clearUserToken 的 brand 校验会跳过删 token 文件。
          const brandOf = (appId: string) => {
            const cfg = loadBotConfigs().find(candidate => candidate.larkAppId === appId);
            return cfg ? normalizeBrand(cfg.brand) : undefined;
          };
          // Unknown-person preflight has no side effects. A contact lookup can
          // establish the current mapping and the union tombstone; if it stays
          // inconclusive, perform only the local revoke and report that scope.
          let result = await revokeAllTriggerUserAuth({ ...revokeArgs, brandOf });
          if (!result.ok && result.error === 'person_unresolved') {
            try { await platformUnionIdFor(botCfg.larkAppId, openId); } catch { /* partial reply below */ }
            result = await revokeAllTriggerUserAuth({ ...revokeArgs, brandOf });
          }
          completeLogoutAll = result.ok;
          if (!completeLogoutAll) await revokeTriggerUserAuth(revokeArgs);
        } else {
          await revokeTriggerUserAuth(revokeArgs);
        }
        // Local homes and this app's user token are gone. A platform grant is
        // fetched again next turn; this process cannot revoke it. Say so when
        // this bot actually takes credentials from the platform, the same way
        // /login points at that page.
        const policy = botCfg.triggerUserAuth;
        const platformTools = [
          triggerUserAuthApplies(policy, 'lark-cli') && credentialSourceOf(policy, 'lark-user') !== 'local' ? 'lark-cli' : '',
          capabilityOn(policy, 'bytecloud') && credentialSourceOf(policy, 'bytecloud') !== 'local' ? 'bytedcli' : '',
        ].filter(Boolean).join(' / ');
        const platformUrl = platformTools ? platformCredentialsUrl() : null;
        const platformNote = !platformTools ? ''
          : platformUrl
            ? `\n${t('cmd.logout.platform_note', { tool: platformTools, url: platformUrl }, loc)}`
            : `\n${t('cmd.logout.platform_unbound', undefined, loc)}`;
        const logoutReply = !logoutAll ? 'cmd.logout.ok'
          : completeLogoutAll ? 'cmd.logout.ok_all' : 'cmd.logout.ok_partial_all';
        await sessionReply(rootId, t(logoutReply, undefined, loc) + platformNote);
        break;
      }

      case '/login': {
        const subCmd = message.content.replace(/^\/login\s*/i, '').trim();
        // 先定位本 bot 配置——token 状态与 OAuth URL 都按 per-bot appId/brand 走。
        const botCfg2 = ds ? getBot(ds.larkAppId).config : (larkAppId ? getBot(larkAppId).config : getAllBots()[0]?.config);
        if (!botCfg2?.larkAppId || (!botCfg2.larkAppSecret && !botCfg2?.clientAssertion && botCfg2.larkTransport?.mode !== 'hosted')) {
          await sessionReply(rootId, t('cmd.login.no_credentials', undefined, loc));
          break;
        }
        // 授权归属到「发起这条 /login 的人」。token 代表一个人而不是一个 bot：不带
        // 这个 open_id，同 bot 里第二个人 /login 会覆盖第一个人，之后所有人的操作
        // 都在用最后授权那个人的权限。回调仍会用 user_info 复核真实授权人。
        const loginOpenId = message.senderId;
        // Any reply carrying an authorization link reaches only the sender: a
        // group member opening someone else's link would authorize as THEMSELVES.
        const loginChatId = ds?.chatId ?? message.chatId;
        const loginChatType = ds?.chatType ?? message.chatType;
        const loginSourceContext: OutOfRangeContext = {
          ...(loginChatId ? { chatId: loginChatId } : {}),
          ...(loginChatType ? { chatType: loginChatType } : {}),
          messageId: message.messageId,
          rootMessageId: message.rootId || rootId,
          ...(message.threadId ? { threadId: message.threadId } : {}),
          reason: 'login',
        };
        const authLinkReply = (
          text: string,
          privateCommand = '/login',
          options: { card?: string; isCurrent?: () => boolean; context?: OutOfRangeContext } = {},
        ) => deliverAuthLink({
          privateChat: loginChatType === 'p2p',
          openId: isUsableOpenId(loginOpenId) ? loginOpenId : undefined,
          text,
          replyInPlace: content => sessionReply(rootId, content),
          sendDirect: (openId, content) => sendUserMessage(botCfg2.larkAppId, openId, content),
          ...(options.card ? {
            card: options.card,
            replyCardInPlace: (card, beforeWrite) => sessionReplyWithOptions(rootId, card, 'interactive', { beforeWrite }),
            sendDirectCard: (openId, card) => sendUserMessage(botCfg2.larkAppId, openId, card, 'interactive'),
          } : {}),
          ...(loginChatId ? { sendEphemeral: (openId: string, card: string) => sendEphemeralCard(botCfg2.larkAppId, loginChatId, openId, card) } : {}),
          outOfRange: () => outOfRangeEscalation(
            botCfg2.larkAppId, loginOpenId, options.isCurrent,
            { ...loginSourceContext, ...options.context },
          ),
          locale: loc,
          privateCommand,
          ...(options.isCurrent ? { isCurrent: options.isCurrent } : {}),
        });
        const localOAuthCardReply = async (
          authorization: ReturnType<typeof generateLocalAuthorization>,
          requested: string[],
          titleKey: 'cmd.login.title' | 'cmd.login.scope_title' | 'cmd.login.tags_title' = 'cmd.login.title',
        ) => {
          // Without a verified sender there is no safe interactive-card owner.
          // Keep the legacy per-app flow and its existing paste-back instructions.
          if (!isUsableOpenId(loginOpenId)) {
            await authLinkReply(loginPromptLines(authorization.authUrl, loc, titleKey).join('\n'));
            return;
          }
          await deliverLocalOAuthCard({
            cfg: botCfg2,
            openId: loginOpenId,
            authorization,
            requested,
            governed: larkGoverned,
            source: larkSource,
            locale: loc,
            privateChat: loginChatType === 'p2p',
            ...(loginChatId ? { chatId: loginChatId } : {}),
            ...(loginChatType ? { chatType: loginChatType } : {}),
            isCurrent: () => loginSourceStillCurrent('lark-user'),
            adminContext: loginSourceContext,
            replyText: content => sessionReply(rootId, content),
            replyCard: (card, beforeWrite) => sessionReplyWithOptions(rootId, card, 'interactive', { beforeWrite }),
          });
        };
        // Sessions on the managed lark-cli binding authorize the receiving app;
        // legacy sessions keep the original login flow below. Decided from
        // configuration, so a new topic's first /login (no worker yet) gets the
        // same answer it will get after the CLI starts.
        const larkBound = !!ds && sessionLarkToolBound({
          botConfig: botCfg2,
          dataDir: config.session.dataDir,
          sessionId: ds.session.sessionId,
          workerLive: !!ds.worker && !ds.worker.killed,
          spawnFacts: {
            sessionId: ds.session.sessionId,
            larkAppId: ds.larkAppId,
            chatId: ds.chatId,
            apiOnly: botCfg2.apiOnly,
            adoptMode: !!ds.session.adoptedFrom,
            existingAppServerEndpoint: ds.session.existingAppServerEndpoint,
            sharedServer: ds.session.sharedServer,
            backendType: ds.session.backendType ?? botCfg2.backendType ?? config.daemon.backendType,
            larkToolBinding: botCfg2.larkToolBinding,
          },
          workflow: process.env.BOTMUX_WORKFLOW === '1',
        });
        const policy = botCfg2.triggerUserAuth;
        const larkSource = credentialSourceOf(policy, 'lark-user');
        const bytedcliSource = credentialSourceOf(policy, 'bytecloud');
        const larkGoverned = triggerUserAuthApplies(policy, 'lark-cli');
        const bytedcliGoverned = capabilityOn(policy, 'bytecloud');
        const larkPlatformOnly = larkGoverned && larkSource === 'platform';
        const bytedcliPlatformOnly = bytedcliGoverned && bytedcliSource === 'platform';
        const platformCredsUrl = (larkGoverned && larkSource !== 'local') || (bytedcliGoverned && bytedcliSource !== 'local')
          ? platformCredentialsUrl() : null;
        const platformLark = larkPlatformOnly || (larkGoverned && larkSource === 'auto' && !!platformCredsUrl);
        const platformBytedcli = bytedcliPlatformOnly || (bytedcliGoverned && bytedcliSource === 'auto' && !!platformCredsUrl);
        const loginProvider = subCmd.split(/\s+/, 1)[0];
        const wantsLark = loginProvider === 'lark';
        const wantsBytedcli = loginProvider === 'bytedcli';
        const bytedcliDone = /^bytedcli\s+(done|完成)$/.test(subCmd);
        const includePlatformLark = platformLark && (subCmd === '' || wantsLark);
        const includePlatformBytedcli = platformBytedcli && (subCmd === '' || (wantsBytedcli && !bytedcliDone));
        // Keep the existing bare local flow when both providers use the same
        // source. With split sources, also handle the local provider.
        const localLarkAlongsidePlatform = subCmd === '' && includePlatformBytedcli && larkGoverned && !platformLark;
        const localBytedcliAlongsidePlatform = subCmd === '' && includePlatformLark && bytedcliGoverned && !platformBytedcli;
        const loginSourceStillCurrent = (capability: TriggerUserAuthCredentialSourceCapability) =>
          credentialRouteStillCurrent(
            botCfg2.larkAppId,
            capability,
            capability === 'lark-user' ? larkGoverned : bytedcliGoverned,
            capability === 'lark-user' ? larkSource : bytedcliSource,
          );
        const replyPolicyChanged = () => sessionReply(rootId, t('cmd.login.policy_changed', undefined, loc));
        // `/login meego [dcar]` — the person's Meego login, kept once per person
        // for every session of this bot. Independent of where ByteCloud
        // credentials come from: the platform does not issue Meego logins.
        // meegle keeps one login per tenant, so a dcar user names the tenant
        // here the way `bytedcli meego login --tenant dcar` does.
        const meegoArgs = subCmd.split(/\s+/);
        if (meegoArgs[0] === 'meego') {
          const tenantArg = meegoArgs.slice(1).join(' ').replace(/^--tenant(?:=|\s+)/, '').toLowerCase();
          if (tenantArg && !MEEGO_TENANTS.includes(tenantArg as MeegoTenant)) {
            await sessionReply(rootId, t('cmd.login.meego_tenant_invalid', { tenants: MEEGO_TENANTS.join(' / ') }, loc));
            break;
          }
          const tenant = tenantArg ? tenantArg as MeegoTenant : undefined;
          if (!capabilityOn(botCfg2.triggerUserAuth, 'meego')) {
            await sessionReply(rootId, t('cmd.login.meego_native', undefined, loc));
            break;
          }
          if (!isUsableOpenId(loginOpenId)) {
            await sessionReply(rootId, t('cmd.login.no_credentials', undefined, loc));
            break;
          }
          // The person asked this bot for Meego themselves: that is their consent
          // to it using the login they share across bots.
          grantSharedLoginConsent(botCfg2.larkAppId, loginOpenId);
          const meegoCurrent = () => {
            try { return capabilityOn(getBot(botCfg2.larkAppId).config.triggerUserAuth, 'meego'); }
            catch { return false; }
          };
          const login = await requestMeegoLogin(loginOpenId, tenant, botCfg2.larkAppId, { retryNotSaved: true });
          if (login.state === 'link') {
            const title = t('auth_link.meego_title', undefined, loc);
            const footer = t('auth_link.meego_footer', undefined, loc);
            const text = [title, login.authUrl, '', footer].join('\n');
            const card = authLinkButtonCard({
              title: t('auth_link.action_required_title', undefined, loc),
              text: t('auth_link.meego_card_body', undefined, loc),
              url: login.authUrl,
              buttonText: t('auth_link.action_button', undefined, loc),
              footer,
            });
            await authLinkReply(text, meegoLoginCommand(tenant), {
              card, isCurrent: meegoCurrent, context: { provider: 'meego', reason: 'provider_auth' },
            });
          } else {
            await sessionReply(rootId, login.state === 'ready'
              ? t('cmd.login.meego_ready', undefined, loc)
              : login.state === 'not_saved' ? t('cmd.login.meego_not_saved', { command: meegoLoginCommand(tenant) }, loc)
              : t('provider_auth.unavailable', { provider: 'Meego', detail: login.detail }, loc));
          }
          break;
        }
        if ((wantsLark && subCmd !== 'lark') || (wantsBytedcli && subCmd !== 'bytedcli' && !bytedcliDone)) {
          await sessionReply(rootId, t('cmd.login.provider_usage', undefined, loc));
          break;
        }
        // A capability that is off is native: this bot never runs it as the
        // person, so there is nothing to authorize and no link is minted.
        const nativeLogin = wantsBytedcli && !bytedcliDone && !bytedcliGoverned ? 'ByteCloud'
          : wantsLark && !larkGoverned && !larkBound ? t('trigger_user_auth.provider_lark', undefined, loc)
            : undefined;
        if (nativeLogin) {
          await sessionReply(rootId, t('cmd.login.native', { provider: nativeLogin }, loc));
          break;
        }
        if (bytedcliDone && bytedcliPlatformOnly) {
          await sessionReply(rootId, platformCredsUrl
            ? t('cmd.login.platform_status', { tool: 'bytedcli', url: platformCredsUrl }, loc)
            : t('cmd.login.platform_unbound', undefined, loc));
          break;
        }
        if (includePlatformLark || includePlatformBytedcli) {
          if (!platformCredsUrl) {
            await sessionReply(rootId, t('cmd.login.platform_unbound', undefined, loc));
          } else {
            const platformLoginCurrent = () =>
              (!includePlatformLark || loginSourceStillCurrent('lark-user'))
              && (!includePlatformBytedcli || loginSourceStillCurrent('bytecloud'));
            const loginTurnId = message.messageId;
            const asked = await askPlatformToAuthorize({
              botConfig: botCfg2,
              ...(ds ? { sessionId: ds.session.sessionId } : {}),
              turnId: loginTurnId,
              ...(ds
                ? { replyAnchor: platformAuthorizationReplyAnchorFor(ds, loginTurnId) }
                : { replyAnchor: { replyToMessageId: loginTurnId, rootMessageId: message.rootId } }),
              ...(isUsableOpenId(loginOpenId) ? { openId: loginOpenId } : {}),
              ...(message.senderUnionId ? { unionId: message.senderUnionId } : {}),
              isCurrent: platformLoginCurrent,
            });
            if (!platformLoginCurrent()) {
              await replyPolicyChanged();
            } else if (asked.kind !== 'legacy') {
              await sessionReply(rootId, asked.kind === 'sent' ? t('cmd.login.platform_sent', undefined, loc)
                : asked.kind === 'ready' ? t('cmd.login.platform_ready', undefined, loc)
                  : asked.kind === 'undeliverable' ? t('cmd.login.platform_undeliverable', { url: platformCredsUrl }, loc)
                    : asked.kind === 'request_cap' ? t('cmd.login.platform_request_cap', { url: platformCredsUrl }, loc)
                      : asked.kind === 'scope_not_enabled' ? t('provider_auth.platform_scope_not_enabled', { scopes: asked.notEnabledScopes.join(' ') }, loc)
                        : t('cmd.login.platform_unavailable', undefined, loc));
            } else {
              const which = [includePlatformLark ? 'lark-cli' : '', includePlatformBytedcli ? 'bytedcli' : ''].filter(Boolean).join(' / ');
              const provider = [includePlatformLark ? t('trigger_user_auth.provider_lark', undefined, loc) : '',
                includePlatformBytedcli ? 'ByteCloud' : ''].filter(Boolean).join(' / ');
              const title = t('cmd.login.platform_title', undefined, loc);
              const step1 = t('cmd.login.platform_step1', { provider }, loc);
              const step2 = t('cmd.login.platform_step2', undefined, loc);
              const note = t('cmd.login.platform_note', { tool: which }, loc);
              const text = [title, '', step1, platformCredsUrl, '', step2, '', note].join('\n');
              const card = authLinkButtonCard({
                title,
                text: step1,
                url: platformCredsUrl,
                buttonText: t('auth_link.platform_action_button', undefined, loc),
                footer: [step2, note].join('\n\n'),
              });
              await authLinkReply(text, wantsBytedcli ? '/login bytedcli' : '/login', {
                card, isCurrent: platformLoginCurrent,
                context: { provider: wantsBytedcli ? 'bytedcli' : 'lark-cli' },
              });
            }
          }
          if (!localLarkAlongsidePlatform && !localBytedcliAlongsidePlatform) break;
        }

        if (larkBound && ((subCmd === '' && !localBytedcliAlongsidePlatform) || subCmd === 'lark')) {
          if (!loginSourceStillCurrent('lark-user')) { await replyPolicyChanged(); break; }
          const authorization = generateLocalAuthorization(botCfg2, [], loginOpenId);
          await localOAuthCardReply(authorization, []);
          break;
        }

        if (subCmd === 'status' || subCmd === '状态') {
          // Per-person status lines, only for governed tools.
          const lines: string[] = [];
          if (platformCredsUrl) {
            lines.push(t('cmd.login.platform_status', {
              tool: [platformLark ? 'lark-cli' : '', platformBytedcli ? 'bytedcli' : ''].filter(Boolean).join(' / '),
              url: platformCredsUrl,
            }, loc));
          }
          if (!platformCredsUrl && (larkPlatformOnly || bytedcliPlatformOnly)) {
            lines.push(t('cmd.login.platform_unbound', undefined, loc));
          }
          if (larkBound && !larkPlatformOnly) {
            lines.push(getTokenStatus(botCfg2.larkAppId, normalizeBrand(botCfg2.brand), loginOpenId));
          } else if (!platformLark && loginOpenId && larkGoverned) {
            lines.push(t(hasLarkCliHome(loginOpenId) ? 'cmd.login.lark_status_yes' : 'cmd.login.lark_status_no', undefined, loc));
          }
          // ByteCloud 是另一个身份提供方，飞书授权了不代表这边也授权了。
          if (!platformBytedcli && loginOpenId && bytedcliGoverned) {
            const status = await bytedcliLoginStatus(loginOpenId);
            lines.push(t(
              status === 'unavailable' ? 'cmd.login.bytedcli_unavailable'
                : status === 'authorized' ? 'cmd.login.bytedcli_status_yes'
                  : 'cmd.login.bytedcli_status_no',
              undefined,
              loc,
            ));
          }
          if (loginOpenId && capabilityOn(botCfg2.triggerUserAuth, 'meego')) {
            lines.push(t('cmd.login.meego_status', undefined, loc));
          }
          // Legacy bot-app OAuth status when lark-cli is not governed by the
          // per-person device-code flow.
          if (!lines.length) lines.push(getTokenStatus(botCfg2.larkAppId, normalizeBrand(botCfg2.brand), loginOpenId));
          await sessionReply(rootId, lines.join('\n'));
          break;
        }

        // `/login done` / `完成` —— finish any device-code login in progress.
        // lark-cli and ByteCloud are independent providers: a person commonly
        // has a challenge for one while already authorized (or pending) for the
        // other, so each side is handled on its own merits instead of the first
        // matching side suppressing the other.
        if (subCmd === 'done' || subCmd === '完成') {
          const doneLines: string[] = [];
          const boundLark = larkBound && !larkPlatformOnly;
          // platform-only: no machine-local lark-cli login is ever consulted.
          const larkPending = boundLark || larkPlatformOnly ? null : pendingLarkCliChallenge(loginOpenId);
          if (larkPlatformOnly) {
            // nothing to finish or report for lark-cli on this machine
          } else if (boundLark) {
            doneLines.push(getTokenStatus(botCfg2.larkAppId, normalizeBrand(botCfg2.brand), loginOpenId));
          } else if (larkPending) {
            const { state, detail } = await completeLarkCliLogin(loginOpenId);
            doneLines.push(state === 'authorized'
              ? t('cmd.login.lark_ok', undefined, loc)
              : state === 'pending'
                ? t('cmd.login.lark_pending', undefined, loc)
                : t('cmd.login.lark_failed', { detail: detail ?? 'unknown' }, loc));
          } else if (hasLarkCliHome(loginOpenId)) {
            doneLines.push(t('cmd.login.lark_status_yes', undefined, loc));
          }
          const bytedPending = bytedcliPlatformOnly ? null : pendingBytedcliChallenge(loginOpenId);
          if (bytedPending) {
            const { state, detail } = await completeBytedcliLogin(loginOpenId, bytedPending);
            doneLines.push(state === 'authorized'
              ? bytedcliLoginSuccessReply(botCfg2, loc)
              : state === 'pending'
                ? t('cmd.login.bytedcli_pending', undefined, loc)
                : state === 'unavailable'
                  ? t('cmd.login.bytedcli_unavailable', undefined, loc)
                  : t('cmd.login.bytedcli_failed', { detail: detail ?? 'unknown' }, loc));
          } else if (!bytedcliPlatformOnly) {
            const status = await bytedcliLoginStatus(loginOpenId);
            if (status === 'authorized') doneLines.push(t('cmd.login.bytedcli_status_yes', undefined, loc));
            else if (status === 'unavailable') doneLines.push(t('cmd.login.bytedcli_unavailable', undefined, loc));
          }
          if (!doneLines.length) doneLines.push(t('cmd.login.no_challenge', undefined, loc));
          await sessionReply(rootId, doneLines.join('\n'));
          break;
        }

        // `/login lark` — lark-cli device-code (QR) authorization against the
        // provisioned per-person issuer app. Non-blocking: returns a verify URL.
        if (wantsLark || (larkGoverned && subCmd === '' && !localBytedcliAlongsidePlatform)) {
          if (loginOpenId) {
            if (!loginSourceStillCurrent('lark-user')) { await replyPolicyChanged(); break; }
            const started = await beginLarkCliLogin(loginOpenId);
            if (!loginSourceStillCurrent('lark-user')) { await replyPolicyChanged(); break; }
            if (!started) {
              await sessionReply(rootId, t('cmd.login.lark_begin_failed', { detail: 'lark-cli has no provisioned issuer app on the server' }, loc));
              break;
            }
            const title = t('cmd.login.lark_title', undefined, loc);
            const step1 = t('cmd.login.lark_step1', undefined, loc);
            const step2 = t('cmd.login.lark_step2', undefined, loc);
            const note = t('cmd.login.lark_note', undefined, loc);
            const text = [title, '', step1, started.authUrl, '', step2, '', note].join('\n');
            const card = authLinkButtonCard({
              title,
              text: t('cmd.login.lark_card_step1', undefined, loc),
              url: started.authUrl,
              buttonText: t('auth_link.action_button', undefined, loc),
              footer: [step2, note].join('\n\n'),
            });
            await authLinkReply(text, '/login lark', {
              card, isCurrent: () => loginSourceStillCurrent('lark-user'),
              context: { provider: 'lark-cli' },
            });
          } else {
            await sessionReply(rootId, t('cmd.login.no_credentials', undefined, loc));
          }
          break;
        }

        // `/login --scope a b c` —— 给使用本机器人应用的 BotMux 功能追加授权。
        // 受管 CLI 通过 `botmux auth request` 按其配置的凭据来源申请。
        //
        // 飞书被拒时会返回结构化的 missing_scopes（99991679），所以「缺什么补什么」
        // 不需要猜：把它报的名字原样传进来即可。默认集只覆盖消息/资源和续期，
        // 文档、通讯录和写操作等权限走这条路显式申请——让人在授权页上看见自己批准的到底是什么。
        //
        // 名字对着内置清单和当前 bot 的追加用户态权限校验，避免拼错使整个授权链接 20043 失败。
        const loginTokens = subCmd.split(/[\s,]+/).filter(Boolean);
        const hasScopeFlag = loginTokens.some(t => t === '--scope' || t === 'scope');
        const hasForce = loginTokens.some(t => t === '--force' || t === '--allow-unknown');
        const isSpecialSubCmd = loginTokens[0] && ['status', '状态', 'done', '完成', 'lark', 'bytedcli', 'tags', 'tag', '标签'].includes(loginTokens[0]);
        if (!isSpecialSubCmd && (hasScopeFlag || hasForce)) {
          const requested = loginTokens.filter(t => t !== '--scope' && t !== 'scope' && t !== '--force' && t !== '--allow-unknown');
          if (!requested.length) {
            await sessionReply(rootId, t('cmd.login.scope_usage', undefined, loc));
            break;
          }
          const unknown = await unknownLarkUserScopes(requested, {
            bot: botCfg2,
            allowUnknown: hasForce,
          });
          if (unknown.length) {
            await sessionReply(rootId, t('cmd.login.scope_unknown', { scopes: unknown.join(' ') }, loc));
            break;
          }
          const scopedAuthorization = generateLocalAuthorization(botCfg2, requested, loginOpenId);
          await localOAuthCardReply(scopedAuthorization, requested, 'cmd.login.scope_title');
          break;
        }

        // `/login bytedcli` —— ByteCloud SSO 授权。跟飞书 OAuth 是两个身份提供方，
        // 换不过来，所以必须各授权一次；这条命令只管 ByteCloud 那一半。
        //
        // 分两步而不是一步等：设备码流程要人去点链接，阻塞等待会把会话卡住，所以
        // `--begin` 拿链接先回，人点完再发 `done` 收尾。
        if (wantsBytedcli || localBytedcliAlongsidePlatform) {
          if (!loginOpenId) { await sessionReply(rootId, t('cmd.login.no_credentials', undefined, loc)); break; }
          if (bytedcliDone) {
            const challenge = pendingBytedcliChallenge(loginOpenId);
            if (!challenge) {
              await sessionReply(rootId, t('cmd.login.bytedcli_no_challenge', undefined, loc));
              break;
            }
            const { state, detail } = await completeBytedcliLogin(loginOpenId, challenge);
            await sessionReply(rootId, state === 'authorized'
              ? bytedcliLoginSuccessReply(botCfg2, loc)
              : state === 'pending'
                ? t('cmd.login.bytedcli_pending', undefined, loc)
                : state === 'unavailable'
                  ? t('cmd.login.bytedcli_unavailable', undefined, loc)
                  : t('cmd.login.bytedcli_failed', { detail: detail ?? 'unknown' }, loc));
            break;
          }
          // Someone already logged in is told so, whatever the CLI version.
          // Same order as the wrapper's request: finish a link they already
          // approved, then ask whether a login is in force, only then start.
          const pendingChallenge = pendingBytedcliChallenge(loginOpenId);
          const alreadyAuthorized = (pendingChallenge
            && (await completeBytedcliLogin(loginOpenId, pendingChallenge)).state === 'authorized')
            || (await describeBytedcliAuth(loginOpenId)).state === 'authorized';
          if (!loginSourceStillCurrent('bytecloud')) { await replyPolicyChanged(); break; }
          // Newer bytedcli also answers `--begin` with the login it already
          // holds instead of a link: that is success, not a failure to start.
          const started = alreadyAuthorized ? { state: 'authorized' as const } : await startBytedcliLogin(loginOpenId);
          if (!loginSourceStillCurrent('bytecloud')) { await replyPolicyChanged(); break; }
          if (started.state === 'authorized') {
            await sessionReply(rootId, bytedcliLoginSuccessReply(botCfg2, loc, 'cmd.login.bytedcli_already'));
            break;
          }
          if (started.state === 'failed') {
            await sessionReply(rootId, t('cmd.login.bytedcli_begin_failed', { detail: started.detail }, loc));
            break;
          }
          const title = t('cmd.login.bytedcli_title', undefined, loc);
          const step1 = t('cmd.login.bytedcli_step1', undefined, loc);
          const step2 = t('cmd.login.bytedcli_step2', undefined, loc);
          const note = t('cmd.login.bytedcli_note', undefined, loc);
          const authUrl = started.challenge.authUrl;
          const text = [title, '', step1, authUrl, '', step2, '', note].join('\n');
          const card = authLinkButtonCard({
            title,
            text: t('cmd.login.bytedcli_card_step1', undefined, loc),
            url: authUrl,
            buttonText: t('auth_link.action_button', undefined, loc),
            footer: [step2, note].join('\n\n'),
          });
          await authLinkReply(text, '/login bytedcli', {
            card, isCurrent: () => loginSourceStillCurrent('bytecloud'),
            context: { provider: 'bytedcli', reason: 'provider_auth' },
          });
          break;
        }
        // `/login tags` — 会话群侧边栏分组（feed group）专项授权：追加
        // im:feed_group_v1 scope（与 /subscribe-lark-doc 的专项 scope 同款模式，
        // 不污染通用 /login）。授权完成后 feed-group 标签模式全自动挂载。
        if (subCmd === 'tags' || subCmd === 'tag' || subCmd === '标签') {
          const tagAuthorization = generateLocalAuthorization(
            botCfg2, FEED_GROUP_OAUTH_SCOPES, loginOpenId,
          );
          await localOAuthCardReply(tagAuthorization, FEED_GROUP_OAUTH_SCOPES, 'cmd.login.tags_title');
          break;
        }
        if (larkPlatformOnly) {
          await sessionReply(rootId, t('cmd.login.provider_usage', undefined, loc));
          break;
        }
        const authorization = generateLocalAuthorization(botCfg2, [], loginOpenId);
        await localOAuthCardReply(authorization, []);
        break;
      }

      case '/subscribe-lark-doc': {
        // 保留 origin/master 的既有语义：显式获取文档 scope 的 User Token，调用
        // 飞书逐文件 subscribe API，再把文档绑定到当前会话。新增的评论监听、自动
        // 会话和审批能力走独立的 /watch-comment，不改变这个远端已有命令。
        if (!ds || !larkAppId) { await sessionReply(rootId, t('cmd.subdoc.no_session', undefined, loc)); break; }
        const arg = message.content.replace(/^\/subscribe-lark-doc\s*/i, '').trim();
        const anchor = sessionAnchorId(ds);
        const dataDir = config.session.dataDir;
        const modeLabel = (m: CommentTriggerMode) =>
          t(m === 'all' ? 'cmd.subdoc.mode_all' : m === 'owner-mention' ? 'cmd.subdoc.mode_owner_mention' : 'cmd.subdoc.mode_mention', undefined, loc);

        if (arg === 'list' || arg === '列表') {
          const subs = listDocSubscriptionsForSession(dataDir, larkAppId, anchor)
            .filter(s => s.managedBy !== 'watch-comment');
          if (!subs.length) { await sessionReply(rootId, t('cmd.subdoc.none', undefined, loc)); break; }
          const lines = subs.map(s => `• ${s.docTitle || s.fileToken}（${modeLabel(s.commentTriggerMode)}）`);
          await sessionReply(rootId, [t('cmd.subdoc.list_title', undefined, loc), ...lines].join('\n'));
          break;
        }

        if (arg === 'off' || arg === 'stop' || arg === '退订') {
          const subs = listDocSubscriptionsForSession(dataDir, larkAppId, anchor)
            .filter(s => s.managedBy !== 'watch-comment');
          for (const s of subs) {
            await unsubscribeDocFile(larkAppId, { fileToken: s.fileToken, fileType: s.fileType });
            removeDocSubscription(dataDir, larkAppId, s.fileToken);
          }
          await sessionReply(rootId, t('cmd.subdoc.unsubscribed', { count: subs.length }, loc));
          break;
        }

        if (!arg) { await sessionReply(rootId, t('cmd.subdoc.usage', undefined, loc)); break; }

        // 文档 scope 不污染通用 /login；缺少时由本命令发专用 OAuth 卡。
        const subCfg = getBot(larkAppId).config;
        const docChatId = ds.chatId ?? message.chatId;
        const docChatType = ds.chatType ?? message.chatType;
        const docGoverned = capabilityOn(subCfg.triggerUserAuth, 'lark-user');
        const docSource = credentialSourceOf(subCfg.triggerUserAuth, 'lark-user');
        const docAuthorizationCurrent = () => credentialRouteStillCurrent(
          subCfg.larkAppId, 'lark-user', docGoverned, docSource,
        );
        const docSourceContext: OutOfRangeContext = {
          ...(docChatId ? { chatId: docChatId } : {}),
          ...(docChatType ? { chatType: docChatType } : {}),
          messageId: message.messageId,
          rootMessageId: message.rootId || rootId,
          ...(message.threadId ? { threadId: message.threadId } : {}),
          reason: 'subscribe_doc',
          provider: 'lark-cli',
          scopes: DOC_COMMENT_OAUTH_SCOPES,
        };
        const replyDocLogin = async () => {
          const authorization = generateLocalAuthorization(subCfg, DOC_COMMENT_OAUTH_SCOPES, message.senderId);
          const openId = message.senderId;
          if (!isUsableOpenId(openId)) {
            // A card must have a verified owner. Preserve the old per-app text
            // flow; in a group deliverAuthLink still refuses to expose the URL.
            await deliverAuthLink({
              privateChat: docChatType === 'p2p',
              openId: undefined,
              text: loginPromptLines(authorization.authUrl, loc, 'cmd.subdoc.need_login').join('\n'),
              replyInPlace: content => sessionReply(rootId, content),
              sendDirect: (openId, content) => sendUserMessage(subCfg.larkAppId, openId, content),
              outOfRange: () => outOfRangeEscalation(
                subCfg.larkAppId, message.senderId, docAuthorizationCurrent, docSourceContext,
              ),
              locale: loc,
              privateCommand: '/subscribe-lark-doc',
              isCurrent: docAuthorizationCurrent,
            });
            return;
          }
          await deliverLocalOAuthCard({
            cfg: subCfg,
            openId,
            authorization,
            requested: DOC_COMMENT_OAUTH_SCOPES,
            governed: docGoverned,
            source: docSource,
            locale: loc,
            notice: t('cmd.subdoc.need_login_card', undefined, loc),
            successDetail: t('cmd.subdoc.auth_success', undefined, loc),
            privateCommand: '/subscribe-lark-doc',
            privateChat: docChatType === 'p2p',
            ...(docChatId ? { chatId: docChatId } : {}),
            ...(docChatType ? { chatType: docChatType } : {}),
            isCurrent: docAuthorizationCurrent,
            adminContext: docSourceContext,
            replyText: content => sessionReply(rootId, content),
            replyCard: (card, beforeWrite) => sessionReplyWithOptions(rootId, card, 'interactive', { beforeWrite }),
          });
        };
        // Keyed by the sender: the authorize link this command hands out is
        // generated for `message.senderId`, so the token it produces lands in
        // that person's file. Looking it back up without the openId finds
        // nothing, and the user loops — authorize, retry, be asked to authorize
        // again — with no error to explain why.
        const userTok = await resolveUserToken(
          subCfg.larkAppId, subCfg.larkAppSecret, normalizeBrand(subCfg.brand), message.senderId, undefined, subCfg.openApiBaseUrl,
        );
        if (!userTok) { await replyDocLogin(); break; }

        try {
          const file = await resolveDocFile(larkAppId, arg);
          await subscribeDocFile(larkAppId, file);
          const mode: CommentTriggerMode = subCfg.docSubscribeDefaultMode === 'all' ? 'all' : 'mention-only';
          const { previous } = putDocSubscription(dataDir, larkAppId, {
            fileToken: file.fileToken,
            fileType: file.fileType,
            sessionAnchor: anchor,
            sessionId: ds.session.sessionId,
            scope: ds.scope,
            chatId: ds.chatId,
            commentTriggerMode: mode,
            managedBy: 'subscribe-lark-doc',
            ownerOpenId: message.senderId,
            createdAt: Date.now(),
          });
          const title = file.fileToken.slice(0, 12);
          const rebound = previous && previous.sessionAnchor !== anchor;
          await sessionReply(rootId, t(
            rebound ? 'cmd.subdoc.subscribed_moved' : 'cmd.subdoc.subscribed',
            { title, mode: modeLabel(mode) },
            loc,
          ));
          logger.info(`[${logTag}] /subscribe-lark-doc → ${file.fileType}:${file.fileToken.slice(0, 12)} mode=${mode}${rebound ? ' (rebound)' : ''}`);
        } catch (err) {
          // 1069603 重新 OAuth 无法修复；保留实际返回该业务码的身份，避免把
          // tenant-only 失败误归因到当前用户。只有 token 缺失 / 失效才重新授权。
          if (err instanceof DocSubscriptionPermissionError) {
            const identity = err.source === 'user'
              ? t('cmd.subdoc.permission_identity_user', undefined, loc)
              : err.source === 'tenant'
                ? t('cmd.subdoc.permission_identity_tenant', undefined, loc)
                : err.source === 'both'
                  ? t('cmd.subdoc.permission_identity_both', undefined, loc)
                  : t('cmd.subdoc.permission_identity_unknown', undefined, loc);
            await sessionReply(rootId, t('cmd.subdoc.manage_required', {
              code: err.larkCode,
              identity,
            }, loc));
          } else if (err instanceof UserTokenMissingError) {
            await replyDocLogin();
          } else {
            await sessionReply(rootId, t('cmd.subdoc.failed', { err: err instanceof Error ? err.message : String(err) }, loc));
          }
        }
        break;
      }

      case '/watch-comment': {
        if (!larkAppId) { await sessionReply(rootId, t('cmd.watch.no_session', undefined, loc)); break; }
        const request = parseDocWatchCommand(message.content);
        const dataDir = config.session.dataDir;
        const modeLabel = (m: CommentTriggerMode) =>
          t(m === 'all' ? 'cmd.subdoc.mode_all' : m === 'owner-mention' ? 'cmd.subdoc.mode_owner_mention' : 'cmd.subdoc.mode_mention', undefined, loc);

        if (request.kind === 'usage' || request.kind === 'invalid') {
          const prefix = request.kind === 'invalid' && request.reason === 'conflicting_modes'
            ? `${t('cmd.watch.conflicting_modes', undefined, loc)}\n\n`
            : '';
          await sessionReply(rootId, prefix + t('cmd.watch.usage', undefined, loc));
          break;
        }

        // 设计：只有 bot owner 能管理文档评论监听（watch / list / off）。非 owner 无法
        // 主动发起监听，只能在文档里 @bot 触发回复——那条路径会私信通知 owner 审计
        // （notify-not-approve，见 event-dispatcher.processCommentEvent），不经这里。
        const ownerOpenId = getOwnerOpenId(larkAppId);
        if (!ownerOpenId || message.senderId !== ownerOpenId) {
          await sessionReply(rootId, t('cmd.watch.owner_only', undefined, loc));
          break;
        }

        if (request.kind === 'list') {
          // 命令已收归 owner-only，无 session 时直接列全部（不再按 ownerOpenId 过滤），
          // 否则非 owner @bot 触发的 auto-sub 对 owner 不可见。
          const subs = (ds
            ? listDocSubscriptionsForSession(dataDir, larkAppId, sessionAnchorId(ds))
            : listAllDocSubscriptions(dataDir, larkAppId))
            .filter(s => s.managedBy === 'watch-comment');
          if (!subs.length) { await sessionReply(rootId, t(ds ? 'cmd.watch.none' : 'cmd.watch.none_owned', undefined, loc)); break; }
          const lines = subs.map(s => {
            const wd = s.workingDir ? ` 📂${scrubCommandReceipt(s.workingDir, s.workingDir)}` : '';
            return `• ${s.docTitle || s.fileToken}（${modeLabel(s.commentTriggerMode)}）${wd}`;
          });
          await sessionReply(rootId, [t(ds ? 'cmd.watch.list_title' : 'cmd.watch.list_title_owned', undefined, loc), ...lines].join('\n'));
          break;
        }

        if (request.kind === 'off') {
          if (request.docRef) {
            try {
              const file = await resolveDocFile(larkAppId, request.docRef);
              const existing = getDocSubscription(dataDir, larkAppId, file.fileToken);
              if (!existing || existing.managedBy !== 'watch-comment') { await sessionReply(rootId, t('cmd.watch.not_found', undefined, loc)); break; }
              removeDocSubscription(dataDir, larkAppId, file.fileToken);
              await sessionReply(rootId, t('cmd.watch.stopped_one', { title: file.fileToken.slice(0, 12) }, loc));
            } catch (err) {
              await sessionReply(rootId, t('cmd.watch.failed', { err: err instanceof Error ? err.message : String(err) }, loc));
            }
            break;
          }
          // 命令已收归 owner-only，无 session 时直接列全部（不再按 ownerOpenId 过滤）。
          const subs = (ds
            ? listDocSubscriptionsForSession(dataDir, larkAppId, sessionAnchorId(ds))
            : listAllDocSubscriptions(dataDir, larkAppId))
            .filter(s => s.managedBy === 'watch-comment');
          for (const s of subs) {
            removeDocSubscription(dataDir, larkAppId, s.fileToken);
          }
          await sessionReply(rootId, t(ds ? 'cmd.watch.stopped_all' : 'cmd.watch.stopped_owned', { count: subs.length }, loc));
          break;
        }

        if (request.kind !== 'watch') {
          await sessionReply(rootId, t('cmd.watch.usage', undefined, loc));
          break;
        }
        let validatedDir: string | undefined;
        if (request.workingDir) {
          const v = validateWorkingDir(request.workingDir, loc);
          if (!v.ok) { await sessionReply(rootId, scrubCommandReceipt(v.error, v.path)); break; }
          validatedDir = v.resolvedPath;
        }

        const botCfg = getBot(larkAppId).config;
        try {
          const file = await resolveDocFile(larkAppId, request.docRef);
          const fetchedTitle = await fetchDocTitle(larkAppId, file);
          let existing = getDocSubscription(dataDir, larkAppId, file.fileToken);
          const mode: CommentTriggerMode = request.requestedMode
            ?? (botCfg.docSubscribeDefaultMode === 'all' ? 'all' : 'mention-only');
          let pollCursorAt: number | undefined;
          let pollCursorReplyId: string | undefined;
          let pollBaselineReady: boolean | undefined;
          if (isPollingDocTriggerMode(mode)) {
            // 轮询模式（all / owner-mention）共用游标基线；在两种轮询模式之间互切可
            // 直接复用，从 mention-only 切进来才需要新建/置待建。
            if (existing?.managedBy === 'watch-comment'
              && isPollingDocTriggerMode(existing.commentTriggerMode)
              && existing.pollBaselineReady === true) {
              pollCursorAt = existing.pollCursorAt;
              pollCursorReplyId = existing.pollCursorReplyId;
              pollBaselineReady = true;
            } else {
              try {
                const latest = latestDocCommentPollCursor(await listDocComments(larkAppId, file));
                pollCursorAt = latest?.createdAt ?? Math.floor(Date.now() / 1000);
                pollCursorReplyId = latest?.replyId ?? '';
                pollBaselineReady = true;
              } catch (err) {
                // 不让一次读取失败阻塞登记。poller 首次成功时只建立基线，不重放历史。
                pollBaselineReady = false;
                logger.warn(`[${logTag}] /watch-comment baseline failed for ${file.fileToken.slice(0, 12)}: ${err instanceof Error ? err.message : String(err)}`);
              }
              existing = getDocSubscription(dataDir, larkAppId, file.fileToken);
            }
          }
          // Preserve the legacy session-less command when no default is set,
          // including its ability to move an explicit watch back to doc-native.
          const keepRoute = !!botCfg.docCommentDefaultChatId || (!!existing && isDefaultChatWatch(existing));
          const route = ds
            ? { sessionAnchor: sessionAnchorId(ds), sessionId: ds.session.sessionId, scope: ds.scope, chatId: ds.chatId }
            : docWatchRoute(file.fileToken, botCfg.docCommentDefaultChatId, keepRoute ? existing : undefined);
          const effectiveDir = ds
            ? (validatedDir ?? ds.workingDir ?? ds.session.workingDir)
            : (validatedDir ?? existing?.workingDir ?? botCfg.docRepoMap?.[file.fileToken]);
          const subscription: DocSubscription = {
            fileToken: file.fileToken,
            fileType: file.fileType,
            ...route,
            commentTriggerMode: mode,
            managedBy: 'watch-comment',
            ownerOpenId: message.senderId,
            workingDir: effectiveDir,
            pollCursorAt,
            pollCursorReplyId,
            pollBaselineReady,
            createdAt: existing?.createdAt ?? Date.now(),
          };
          if (fetchedTitle) subscription.docTitle = fetchedTitle;
          else if (existing?.docTitle) subscription.docTitle = existing.docTitle;
          // inheritRuntime：重登记延续投递计数/最近结局；溯源三字段刻意不传——owner
          // 主动 /watch-comment 意味着这条不再是陌生人 @ 出来的 auto-sub。
          const { previous } = putDocSubscription(dataDir, larkAppId, subscription, { inheritRuntime: true });
          const rebound = previous && previous.sessionAnchor !== route.sessionAnchor;
          let replyText = t(docWatchReceipt(subscription, !!ds, !!rebound), {
            title: file.fileToken.slice(0, 12),
            mode: modeLabel(mode),
          }, loc);
          if (effectiveDir) replyText += `\n📂 ${t('cmd.watch.working_dir', { dir: scrubCommandReceipt(effectiveDir, effectiveDir) }, loc)}`;
          else if (ds || isDocNativeWatchSubscription(subscription)) {
            replyText += `\n\n${t(ds ? 'cmd.watch.project_optional_session' : 'cmd.watch.project_optional_lazy', undefined, loc)}`;
          }
          if (ds && deps.prewarmDocCommentSession) {
            try {
              await deps.prewarmDocCommentSession(ds, subscription);
              replyText += `\n\n${t('cmd.watch.prewarming', undefined, loc)}`;
            } catch (err) {
              logger.warn(`[${logTag}] /watch-comment prewarm failed for ${file.fileToken.slice(0, 12)}: ${err instanceof Error ? err.message : String(err)}`);
              replyText += `\n\n${t('cmd.watch.prewarm_failed', undefined, loc)}`;
            }
          }
          await sessionReply(rootId, replyText);
          logger.info(`[${logTag}] /watch-comment → ${file.fileType}:${file.fileToken.slice(0, 12)} mode=${mode}${effectiveDir ? ` wd=${effectiveDir}` : ''}${rebound ? ' (rebound)' : ''} anchor=${route.sessionAnchor.slice(0, 12)}`);
        } catch (err) {
          await sessionReply(rootId, t('cmd.watch.failed', { err: err instanceof Error ? err.message : String(err) }, loc));
        }
        break;
      }

      case '/vc': {
        if (!larkAppId) {
          await sessionReply(rootId, t('cmd.vc.no_session', undefined, loc));
          break;
        }
        const ownerOpenId = getOwnerOpenId(larkAppId);
        if (!ownerOpenId || message.senderId !== ownerOpenId) {
          await sessionReply(rootId, t('cmd.vc.owner_only', undefined, loc));
          break;
        }
        const request = parseVcMeetingPrepareCommand(message.content);
        const dataDir = config.session.dataDir;
        if (request.kind === 'usage' || request.kind === 'invalid') {
          const prefix = request.kind === 'invalid'
            ? `${t('cmd.vc.invalid', undefined, loc)}\n\n`
            : '';
          await sessionReply(rootId, prefix + t('cmd.vc.usage', undefined, loc));
          break;
        }
        // Every /vc read and write below reports an unreadable preparations
        // file to the owner instead of answering "none" or failing silently.
        const strictRead = { ioErrors: 'throw' } as const;
        try {
          if (request.kind === 'status') {
            const requestedRecord = request.meetingNo
              ? getVcMeetingPreparation(dataDir, larkAppId, request.meetingNo, strictRead)
              : undefined;
            const records = request.meetingNo
              ? (requestedRecord ? [requestedRecord] : [])
              : listVcMeetingPreparations(dataDir, larkAppId, strictRead);
            if (records.length === 0) {
              await sessionReply(rootId, t('cmd.vc.none', undefined, loc));
              break;
            }
            const lines = records.map(record => [
              `• ${record.topic || record.meetingNo}`,
              `  meetingNo: \`${record.meetingNo}\``,
              `  chat: \`${record.prepChatId}\``,
              `  agent: \`${record.agentAppId}\``,
              `  Q&A: ${record.qaMode}`,
            ].join('\n'));
            await sessionReply(rootId, [t('cmd.vc.status_title', undefined, loc), '', ...lines].join('\n'));
            break;
          }
          if (request.kind === 'off') {
            let count = 0;
            if (request.all) {
              count = removeVcMeetingPreparationsForApp(dataDir, larkAppId);
            } else if (request.meetingNo) {
              count = removeVcMeetingPreparation(dataDir, larkAppId, request.meetingNo) ? 1 : 0;
            } else if (ds) {
              count = removeVcMeetingPreparationsByChat(dataDir, larkAppId, ds.chatId);
            }
            await sessionReply(rootId, count > 0
              ? t('cmd.vc.stopped', { count }, loc)
              : t('cmd.vc.none', undefined, loc));
            break;
          }
          if (!ds || ds.chatType !== 'group' || ds.scope !== 'chat') {
            await sessionReply(rootId, t('cmd.vc.need_group_chat', undefined, loc));
            break;
          }
          // Informational only (drives the "replaced" note): a tolerant read
          // keeps /vc prepare able to rebuild a corrupt file. The strict write
          // right below still refuses on a transiently unreadable file, so no
          // failure is reported as success.
          const existingInChat = findVcMeetingPreparationByChat(dataDir, larkAppId, ds.chatId);
          const record = putVcMeetingPreparation(dataDir, {
            larkAppId,
            meetingNo: request.meetingNo,
            ...(request.meetingLink ? { meetingLink: request.meetingLink } : {}),
            prepChatId: ds.chatId,
            agentAppId: larkAppId,
            agentSessionId: ds.session.sessionId,
            ownerOpenId: message.senderId,
            qaMode: request.qaMode,
          });
          const replaced = existingInChat && existingInChat.meetingNo !== record.meetingNo
            ? `\n${t('cmd.vc.replaced', { meetingNo: existingInChat.meetingNo }, loc)}`
            : '';
          let preparedText = t('cmd.vc.prepared', {
            meetingNo: record.meetingNo,
            qaMode: record.qaMode,
          }, loc) + replaced;
          const meetingProjectDir = ds.workingDir ?? ds.session.workingDir;
          preparedText += meetingProjectDir
            ? `\n\n${t('cmd.vc.project_bound', { dir: scrubCommandReceipt(meetingProjectDir, meetingProjectDir) }, loc)}`
            : `\n\n${t('cmd.vc.project_optional', undefined, loc)}`;
          await sessionReply(rootId, preparedText);
          logger.info(`[${logTag}] /vc prepare meetingNo=${record.meetingNo} chat=${record.prepChatId} agent=${record.agentAppId} qa=${record.qaMode}`);
        } catch (err) {
          if (!isStoreFileUnavailableError(err)) throw err;
          logger.warn(`[${logTag}] /vc preparations store unavailable: ${err.message}`);
          // Corrupt bytes do not recover by retrying: name the rebuild paths
          // (/vc prepare quarantines and rewrites inside the lock; /vc off
          // clears). Only transient I/O failures ask for a later retry.
          const key = err.op === 'parse' ? 'cmd.vc.store_corrupt' : 'cmd.vc.store_unavailable';
          await sessionReply(rootId, t(key, undefined, loc));
        }
        break;
      }

      case '/resume': {
        // 路由只在本话题/本群没有会话时把 /resume 交到这里；有会话时它透传给 CLI 自带的 /resume。
        // durable primary 只给卡片按钮的 close/resume 接了生命周期提交；打字命令在本地改状态
        // 会让权威记录与副本分叉，支持之前先引导去点「恢复会话」。
        if (coordinationModeIsPrimary()) {
          await sessionReply(rootId, t('cmd.resume.primary_unsupported', undefined, loc));
          break;
        }
        // 走 sessionless 的 fast-ACK 分离执行，入口的 bot 准入租约已经释放：重新领一份，
        // 让 /dismiss 等独占生命周期操作能等到这次恢复/复制落定。
        const runResume = async (): Promise<void> => {
          const target = message.content.replace(/^\/resume\s*/i, '').trim();
          const session = target
            ? sessionStore.getOwnedSession(target)
              ?? sessionStore.listSessions().find(s => s.cliSessionId === target)
            : latestClosedSessionAt(commandSessionRuntimeAnchor(deps, rootId));
          if (!session) {
            await sessionReply(rootId, t(target ? 'cmd.adopt.resume_not_found' : 'cmd.resume.none', undefined, loc));
            return;
          }
          if (isPrincipalLaneShadowRow(session)) {
            await sessionReply(rootId, t('cmd.resume.lane_unsupported', undefined, loc));
            return;
          }
          // 路由把命令空壳当作「无会话」认领了 /resume；恢复/复制前先清掉占位，
          // 否则原地恢复会因锚点被占而失败。真会话（有对话历史、排队、选仓等）不动。
          const placeholder = larkAppId ? activeSessions.get(commandSessionKey(deps, rootId, larkAppId)) : undefined;
          if (placeholder && isResumeRecoveryPlaceholder(placeholder)) {
            await closeWorkerPoolSession(placeholder.session.sessionId);
          }
          if (storedSessionAnchorId(session) !== rootId) {
            // 别处的会话：像 /fork 一样复制到这里（继承完整上下文），原会话不动、仍可在原处恢复。
            // 信任模型（有意）：/resume 是对话级命令，不校验源会话业主——凭会话 id 复制，
            // id 只在原聊天里可见、不可猜，与开放模式下的 /fork 同一信任级。子会话归发起人。
            if (session.status !== 'closed') {
              await sessionReply(rootId, t('card.action.resume_not_closed', undefined, loc));
              return;
            }
            const resumeChatId = message.chatId ?? session.chatId;
            const senderIsBot = message.senderType === 'app' || message.senderType === 'bot'
              || (!!larkAppId && isKnownPeerBot(config.session.dataDir, larkAppId, message.senderId));
            const forked = await forkClosedSession(
              session.sessionId,
              resumeChatId,
              rootId,
              message.chatType ?? 'group',
              rootId === resumeChatId ? 'chat' : 'thread',
              {
                childTitle: session.title,
                larkThreadId: rootId === resumeChatId ? undefined : message.threadId,
                turnId: message.messageId,
                senderOpenId: message.senderId,
                senderIsBot,
                revalidateReadOnly: deps.revalidateReadOnly,
                childOwnerOpenId: senderIsBot ? undefined : message.senderId,
              },
            );
            if (forked.ok) {
                await sessionReply(rootId, t('cmd.resume.forked', { title: session.title || session.sessionId.substring(0, 8) }, loc));
            } else if (forked.error === 'fork_unsupported_backend') {
              const cliName = getCliDisplayName((session.cliId ?? getBot(session.larkAppId ?? larkAppId!).config.cliId ?? 'claude-code') as CliId);
              await sessionReply(rootId, t('cmd.resume.fork_unsupported', { cli: cliName, id: session.sessionId }, loc));
            } else if (forked.error === 'workspace_retired') {
              await sessionReply(rootId, t('card.action.resume_workspace_retired', undefined, loc));
            } else if (forked.error === 'fork_scratch_unsupported') {
              await sessionReply(rootId, t('cmd.resume.fork_scratch_unsupported', { id: session.sessionId }, loc));
            } else if (forked.error === 'adopt_not_forkable') {
              await sessionReply(rootId, t('cmd.fork.adopt_not_forkable', undefined, loc));
            } else if (forked.error === 'not_started_yet') {
              await sessionReply(rootId, t('cmd.fork.not_started_yet', undefined, loc));
            } else if (forked.error === 'target_chat_has_session') {
              await sessionReply(rootId, t('card.action.resume_anchor_occupied', { detail: '' }, loc));
            } else {
              await sessionReply(rootId, t('cmd.fork.failed', { error: forked.error }, loc));
            }
            return;
          }
          const result = await resumeSessionWithReadOnlyFence(session.sessionId, activeSessions, deps);
          const notice = resumeResultMessage(result, loc, true);
          if (notice) await sessionReply(rootId, notice);
        };
        if (larkAppId) await runDetachedBotTurnAdmission(larkAppId, runResume);
        else await runResume();
        break;
      }

      case '/adopt': {
        const adoptArgs = message.content.replace(/^\/adopt\s*/i, '').trim();
        if (ds && isSessionTransferring(ds)) {
          await replyTransferInProgress(replyHere, loc);
          break;
        }
        if (ds?.session.sharedServer?.transport === 'agy-connect') {
          await sessionReply(rootId, t('cmd.antigravity_shared_adopt.already_attached', undefined, loc));
          break;
        }
        if (ds?.session.existingAppServerEndpoint) {
          await sessionReply(rootId, t('cmd.codex_existing_app_server_adopt.already_attached', undefined, loc));
          break;
        }
        if (ds?.adoptedFrom) {
          const adopted = ds.adoptedFrom;
          const cliName = sessionCliDisplayName(ds);
          const project = adopted.cwd ? (adopted.cwd.split('/').pop() || adopted.cwd) : '';
          const label = project ? `${cliName} · ${project}` : cliName;
          await sessionReply(rootId, t('cmd.adopt.already_adopted', { label, pane: adoptTargetLabel(adopted) }, loc));
          break;
        }
        const botCfgForAdopt = ds ? getBot(ds.larkAppId).config : (larkAppId ? getBot(larkAppId).config : undefined);
        if (botCfgForAdopt?.cliId === 'antigravity' && isAntigravityExistingAppServerConfig(botCfgForAdopt.existingAppServer)) {
          if (!ds) {
            await replyNoSession(replyHere, loc);
            break;
          }
          await handleAntigravitySharedAdoptCommand(adoptArgs, rootId, ds, deps, larkAppId);
          break;
        }
        if (botCfgForAdopt?.cliId === 'codex-app' || isCodexExistingAppServerConfig(botCfgForAdopt?.existingAppServer)) {
          if (!ds) {
            await replyNoSession(replyHere, loc);
            break;
          }
          if (/\s/u.test(adoptArgs) && (!message.senderId || !canOperateForCommandMessage(ds.larkAppId, ds.chatId, message))) {
            await sessionReply(rootId, t('card.grant.toast_no_repo_perm', undefined, loc));
            break;
          }
          await handleCodexAppAdoptCommand(adoptArgs, rootId, ds, deps, message.senderId, larkAppId);
          break;
        }

        const botCliId = botCfgForAdopt?.cliId;
        const adoptSession = ds?.session;
        const adoptAnchor = ds ? sessionAnchorId(ds) : undefined;
        const adoptActiveKey = ds ? activeSessionKey(ds) : undefined;
        const directTarget = adoptArgs;

        // The picker deliberately hides Botmux-managed history, but an exact
        // id is explicit user intent. Resume the original closed record here;
        // importing its CLI transcript into this command scratch would create
        // two Botmux owners for one underlying history session.
        if (directTarget) {
          const managedTarget = sessionStore.getOwnedSession(directTarget)
            ?? sessionStore.listSessions().find(s =>
              s.cliSessionId === directTarget
              || ((s.cliLaunchSnapshot?.cliId === 'atomcode' || s.cliId === 'atomcode' || (!s.cliId && botCliId === 'atomcode'))
                && s.cliSessionId === `acp-${directTarget}`));
          if (managedTarget) {
            const managedAnchor = storedSessionAnchorId(managedTarget);
            if (!ds || !adoptAnchor || managedAnchor !== adoptAnchor) {
              await sessionReply(rootId, t('cmd.adopt.managed_other_topic', {
                id: managedTarget.sessionId,
              }, loc));
              break;
            }

            const result = await resumeSessionWithReadOnlyFence(managedTarget.sessionId, activeSessions, deps);
            const notice = resumeResultMessage(result, loc, true);
            if (notice) await sessionReply(rootId, notice);
            break;
          }
        }

        // Discover every supported backend, but only offer live sessions for
        // this bot's configured CLI. A Pi bot must not show Codex/TRAE panes:
        // adopting one would unexpectedly change the agent behind the bot.
        // collectAdoptCandidates folds live-pane + disk-resume discovery into
        // one snapshot; we cache it (by root message id) so the V2 picker's
        // search / page re-renders don't re-shell-out to tmux each click.
        const { collectAdoptCandidates, cacheAdoptCandidates, adoptPickerCacheKey } = await import('../services/adopt-picker.js');
        const adoptBotEnv = resolveAdoptDiscoveryEnv(process.env, botCfgForAdopt, ds?.session);
        const historySource = codexAdoptHistorySource(botCfgForAdopt, ds);
        // Keep the launch-home cache identity when unset; an explicit history source
        // (including an invalid one) must not reuse the launch-home snapshot.
        const pickerEnv = botCliId === 'codex' && historySource !== null
          ? { ...adoptBotEnv, CODEX_HOME: historySource ?? '' }
          : adoptBotEnv;
        const pickerKey = adoptPickerCacheKey(rootId, botCliId, ds, pickerEnv);
        const targetedDirectCollect = Boolean(directTarget && supportsExactAdoptId(botCliId));
        const collectOpts = (adoptBotEnv || targetedDirectCollect)
          ? {
              ...(adoptBotEnv ? { botEnv: adoptBotEnv } : {}),
              ...(targetedDirectCollect ? { targetId: directTarget } : {}),
            }
          : undefined;
        const candidates = await collectAdoptCandidates(
          botCliId,
          botCfgForAdopt?.cliPathOverride,
          activeSessions,
          adoptHistoryDiscovery(botCliId, historySource),
          ADOPT_RESUME_LIMIT,
          botCfgForAdopt?.cliRuntime?.executable,
          collectOpts,
        );
        const sessions = candidates.sessions;
        const resumable = candidates.resumable;
        if (
          ds
          && adoptSession
          && adoptAnchor
          && adoptActiveKey
          && (
            ds.session !== adoptSession
            || ds.session.status !== 'active'
            || activeSessionKey(ds) !== adoptActiveKey
            || activeSessions.get(adoptActiveKey) !== ds
            || isSessionTransferring(ds)
          )
        ) {
          await replyTransferInProgress(replyHere, loc);
          break;
        }

        // Keep the `pane_not_found` reply (rather than `no_sessions`) when a
        // direct `/adopt <id>` misses; the picker card (no direct target) keeps
        // the empty-list reply.
        if (!directTarget && sessions.length === 0 && resumable.length === 0) {
          await sessionReply(rootId, t('cmd.adopt.no_sessions', undefined, loc));
          break;
        }

        if (directTarget) {
          // Match a tmux address ("session:window.pane") OR a zellij target
          // ("session:paneId" / "session/paneId") against the merged list.
          const zellijNorm = directTarget.replace('/', ':');
          const target = sessions.find(s =>
            'orcaTerminalHandle' in s
              ? directTarget === `orca:${s.orcaTerminalHandle}` || directTarget === s.orcaTerminalHandle
              : 'zellijPaneId' in s
              ? `${s.zellijSession}:${s.zellijPaneId}` === zellijNorm
              : adoptTargetLabel(s) === directTarget || adoptTargetKey(s) === directTarget || s.tmuxTarget === directTarget || s.herdrPaneId === directTarget,
          );
          if (target) {
            if (ds) await startAdoptSession(target, ds, deps, larkAppId);
            break;
          }
          // Fall back to a resumable session matched by its CLI-native id (or bare
          // native AtomCode id, which `atomcode resume` prints without the `acp-`
          // prefix). Codex, AtomCode and Qoder CLI have already narrowed the
          // history query to this id, independently of the picker display cap.
          const resumeTarget = resumable.find(r =>
            r.cliSessionId === directTarget
            || (botCliId === 'atomcode' && r.cliSessionId === `acp-${directTarget}`));
          if (resumeTarget) {
            if (ds) await startResumeImportSession(resumeTarget, ds, deps, larkAppId);
            break;
          }
          await sessionReply(rootId, t('cmd.adopt.pane_not_found', { pane: directTarget }, loc));
          break;
        }

        // Cache the snapshot so the picker's search / page clicks reuse it
        // (confirm re-discovers to re-validate the live pane).
        const owner = ds?.larkAppId || larkAppId;
        if (botCliId === 'codex' && historySource !== codexAdoptHistorySource(owner ? getBot(owner).config : undefined, ds)) {
          await sessionReply(rootId, t('cmd.adopt.codex_history_changed', undefined, loc));
          break;
        }
        candidates.codexAdoptHistoryDir = historySource;
        cacheAdoptCandidates(pickerKey, candidates, Date.now());
        const cardJson = buildAdoptSelectCard(
          sessions,
          rootId,
          loc,
          resumable,
          undefined,
          message.senderId,
          candidates.resumeLimit,
          botCliId,
          ds
            ? sessionConfiguredRuntimeDisplayName(ds.session, getBot(ds.larkAppId).config.cliRuntime)
            : configuredRuntimeDisplayName(botCfgForAdopt?.cliRuntime),
          ds?.session.sessionId,
        );
        await sessionReply(rootId, cardJson, 'interactive');
        break;
      }

      case '/oncall': {
        const args = message.content.replace(/^\/oncall\s*/i, '').trim();
        const [sub, ...rest] = args.length > 0 ? args.split(/\s+/) : [];
        const appId = larkAppId ?? ds?.larkAppId;
        const chatId = ds?.chatId ?? message.chatId;

        // Bot Memory's around-coordinator can make these writes throw
        // BotMemoryError (e.g. 409 lock_timeout, 500 state_write_failed) while
        // the wiki lock is held by an in-flight compile. Surface a chat receipt
        // instead of unwinding to the command handler's log-only outer catch
        // (#5680). The discrimination is structural on purpose: importing the
        // bot-memory class at runtime would pull its coordinator-registration
        // side effect into this shared module and break partially-mocked
        // command tests. lock/state failures are outcome-unknown — a
        // post-rename managed-directory reservation release can fail after the
        // bots.json rename has committed — so the receipt points the user at
        // /oncall status rather than claiming the write did or did not land.
        // The coordinator-less bind path can also surface a raw
        // FileLockTimeoutError from that same post-commit release.

        if (!appId || !chatId) {
          await sessionReply(rootId, t('cmd.oncall.need_group', undefined, loc));
          break;
        }

        // 会话群的 oncall 绑定在出生时由 bot 自动写入，禁止手改（冲突隔离）。
        if (isSessionGroup(chatId)) {
          await sessionReply(rootId, t('sg.cmd_unsupported', { cmd: '/oncall' }, loc));
          break;
        }

        if (!sub || sub === 'status' || sub === '状态') {
          const entry = getOncallStatus(appId, chatId);
          if (!entry) {
            await sessionReply(rootId, t('cmd.oncall.not_bound', undefined, loc));
          } else {
            await sessionReply(rootId, t('cmd.oncall.bound', { dir: scrubCommandReceipt(entry.workingDir, entry.workingDir) }, loc));
          }
          break;
        }

        if (sub === 'bind' || sub === '绑定') {
          const target = rest.join(' ').trim();
          if (!target) {
            await sessionReply(rootId, t('cmd.oncall.bind_usage', undefined, loc));
            break;
          }
          const validation = validateWorkingDir(target, loc, { autoCreate: true });
          if (!validation.ok) {
            await sessionReply(rootId, scrubCommandReceipt(validation.error, validation.path));
            break;
          }
          const resolvedPath = validation.resolvedPath;
          let result: Awaited<ReturnType<typeof bindOncall>>;
          try {
            result = await bindOncall(appId, chatId, target);
          } catch (err) {
            const receipt = oncallChatFailureReceipt('bind', err, loc);
            if (!receipt) throw err;
            const detail = isBotMemoryError(err) ? err.code : (err as Error)?.name ?? 'unknown';
            logger.warn(`[${logTag}] /oncall bind lock/state failure app=${appId} chat=${chatId} detail=${detail}`);
            await sessionReply(rootId, receipt);
            break;
          }
          if (!result.ok) {
            if (result.reason === 'bot_not_in_config') {
              await sessionReply(rootId, t('cmd.oncall.bind_failed_no_bot', undefined, loc));
            } else {
              await sessionReply(rootId, t('cmd.oncall.bind_failed', {
                reason: scrubCommandReceipt(result.reason, target, resolvedPath),
              }, loc));
            }
            break;
          }
          const verb = result.created
            ? t('cmd.oncall.verb_bound', undefined, loc)
            : t('cmd.oncall.verb_updated', undefined, loc);
          const createdNote = validation.created ? `\n\n${t('cmd.oncall.bind_created_note', undefined, loc)}` : '';
          await sessionReply(rootId, t('cmd.oncall.bind_success', {
            verb,
            chatId,
            target: scrubCommandReceipt(target, target),
            resolved: scrubCommandReceipt(resolvedPath, resolvedPath),
          }, loc) + createdNote);
          logger.info(`[${logTag}] /oncall bind chat=${chatId} dir=${target}${validation.created ? ' (auto-created)' : ''}`);
          break;
        }

        if (sub === 'unbind' || sub === '解绑') {
          let result: Awaited<ReturnType<typeof unbindOncall>>;
          try {
            result = await unbindOncall(appId, chatId);
          } catch (err) {
            const receipt = oncallChatFailureReceipt('unbind', err, loc);
            if (!receipt) throw err;
            const detail = isBotMemoryError(err) ? err.code : (err as Error)?.name ?? 'unknown';
            logger.warn(`[${logTag}] /oncall unbind lock/state failure app=${appId} chat=${chatId} detail=${detail}`);
            await sessionReply(rootId, receipt);
            break;
          }
          if (!result.ok) {
            await sessionReply(rootId, t('cmd.oncall.unbind_failed', { reason: result.reason }, loc));
            break;
          }
          if (!result.wasBound) {
            await sessionReply(rootId, t('cmd.oncall.unbind_not_bound', undefined, loc));
          } else {
            await sessionReply(rootId, t('cmd.oncall.unbind_success', undefined, loc));
          }
          logger.info(`[${logTag}] /oncall unbind chat=${chatId} wasBound=${result.wasBound}`);
          break;
        }

        await sessionReply(rootId, t('cmd.oncall.unknown_sub', { sub }, loc));
        break;
      }

      case '/context-sharing': {
        const appId = larkAppId ?? ds?.larkAppId;
        const chatId = message.chatId ?? ds?.chatId;
        if (!appId) {
          await sessionReply(rootId, t('cmd.context_sharing.no_bot', undefined, loc));
          break;
        }
        if (!chatId) {
          await sessionReply(rootId, t('cmd.context_sharing.no_chat', undefined, loc));
          break;
        }

        let result;
        try {
          const bot = getBot(appId);
          result = await runGroupContextSlashCommand({
            content: message.content,
            larkAppId: appId,
            chatId,
            senderId: message.senderId,
            senderIsBot: message.senderType !== 'user'
              || isKnownPeerBot(config.session.dataDir, appId, message.senderId),
            resolvedAllowedUsers: bot.resolvedAllowedUsers,
          }, {
            dataDir: config.session.dataDir,
            currentAllowedUsers: () => getBot(appId).resolvedAllowedUsers,
            getChatMode: getChatModeStrict,
          });
        } catch (error) {
          await sessionReply(rootId, t('cmd.context_sharing.failed', {
            reason: error instanceof Error ? error.message : String(error),
          }, loc));
          break;
        }

        if (result.kind === 'error') {
          const errorKey = {
            usage: 'cmd.context_sharing.usage',
            unexpected_arguments: 'cmd.context_sharing.unexpected_arguments',
            invalid_chat: 'cmd.context_sharing.invalid_chat',
            chat_lookup_failed: 'cmd.context_sharing.chat_lookup_failed',
            settings_changed: 'cmd.context_sharing.settings_changed',
            group_required: 'cmd.context_sharing.group_required',
            no_owner: 'cmd.context_sharing.no_owner',
            not_admin: 'cmd.context_sharing.not_admin',
          }[result.error];
          await sessionReply(rootId, t(errorKey, { value: result.detail ?? '' }, loc));
          break;
        }

        if (result.kind === 'updated' && result.changed) {
          // The setting is read while rebuilding the card. Ordinary idle cards
          // have no periodic repaint, so push the new state to every live card
          // belonging to this bot and group rather than waiting for another turn.
          for (const current of activeSessions.values()) {
            if (current.larkAppId !== appId || current.chatId !== chatId) continue;
            try { scheduleActiveRuntimePatch(current); } catch { /* card refresh is cosmetic */ }
          }
        }

        const key = !result.settings.enabled ? 'cmd.context_sharing.progress_off'
          : result.settings.allowHistoryLookup ? 'cmd.context_sharing.on_demand' : 'cmd.context_sharing.progress_on';
        await sessionReply(rootId, t(key, undefined, loc));
        break;
      }

      case '/project': {
        const appId = larkAppId ?? ds?.larkAppId;
        const chatId = message.chatId ?? ds?.chatId;
        if (!appId) {
          await sessionReply(rootId, t('cmd.project.no_bot', undefined, loc));
          break;
        }
        if (!chatId) {
          await sessionReply(rootId, t('cmd.project.no_chat', undefined, loc));
          break;
        }

        // This mutates the durable group policy, so keep the stricter
        // /botconfig-style admin gate instead of canOperate's ownerless
        // fail-open compatibility mode. A conversation grant is never enough.
        const admins = getBot(appId).resolvedAllowedUsers;
        if (admins.length === 0) {
          await sessionReply(rootId, t('cmd.project.no_owner', undefined, loc));
          break;
        }
        if (!message.senderId || !admins.includes(message.senderId)) {
          await sessionReply(rootId, t('cmd.project.not_admin', undefined, loc));
          break;
        }

        let result;
        try {
          result = await runProjectGroupSlashCommand({ content: message.content, larkAppId: appId, chatId }, {
            dataDir: config.session.dataDir,
            getChatMode: getChatModeStrict,
            listChatBotMembers,
            readConfig: readGroupCollaborationMode,
            writeConfig: writeGroupCollaborationMode,
            readProject: readProjectGroup,
            ensureOnboardingCard: (context, input) => projectCoordinator.ensureOnboardingCard(context, input),
            clearOnboardingCard: context => projectCoordinator.clearOnboardingCard(context),
          });
        } catch (error) {
          await sessionReply(rootId, t('cmd.project.failed', {
            reason: error instanceof Error ? error.message : String(error),
          }, loc));
          break;
        }

        if (result.kind === 'help') {
          await sessionReply(rootId, t('cmd.project.help', undefined, loc));
          break;
        }
        if (result.kind === 'error') {
          const errorKey = {
            chat_lookup_failed: 'cmd.project.chat_lookup_failed',
            ordinary_group_required: 'cmd.project.ordinary_group_required',
            bot_roster_unavailable: 'cmd.project.bot_roster_unavailable',
            coordinator_not_in_chat: 'cmd.project.coordinator_not_in_chat',
            coordinator_conflict: 'cmd.project.coordinator_conflict',
            project_mode_required: 'cmd.project.project_mode_required',
            unknown_subcommand: 'cmd.project.unknown_subcommand',
            unexpected_arguments: 'cmd.project.unexpected_arguments',
          }[result.error];
          const detail = result.error === 'coordinator_conflict' && result.detail
            ? botDisplayName(result.detail)
            : result.detail ?? '';
          await sessionReply(rootId, t(errorKey, { value: detail }, loc));
          break;
        }
        if (result.kind === 'status') {
          if (result.config?.mode !== 'project') {
            await sessionReply(rootId, t('cmd.project.status_standard', undefined, loc));
            break;
          }
          const workers = (result.config.workerAppIds ?? []).map(botDisplayName).join('、')
            || t('cmd.project.none', undefined, loc);
          const runtime = result.project
            ? `${projectTitleWithoutTaskMarker(result.project.title)} · ${result.project.phase}`
            : t('cmd.project.waiting', undefined, loc);
          const workerPolicy = t(result.config.autoEnrollWorkers
            ? 'cmd.project.worker_policy_auto'
            : 'cmd.project.worker_policy_manual', undefined, loc);
          await sessionReply(rootId, t('cmd.project.status_project', {
            coordinator: botDisplayName(result.config.coordinatorAppId ?? appId),
            workers,
            workerPolicy,
            runtime,
          }, loc));
          break;
        }
        if (result.kind === 'roles') {
          await handleProjectGroupRoles(rootId, chatId, deps, appId, message.senderId, {
            coordinatorAppId: result.config.coordinatorAppId ?? appId,
            workerAppIds: result.config.workerAppIds ?? [],
          });
          break;
        }
        if (result.kind === 'disabled') {
          const key = result.alreadyDisabled ? 'cmd.project.already_disabled' : 'cmd.project.disabled';
          const retained = result.projectRetained ? `\n${t('cmd.project.project_retained', undefined, loc)}` : '';
          await sessionReply(rootId, t(key, undefined, loc) + retained);
          break;
        }

        const workers = (result.config.workerAppIds ?? []).map(botDisplayName).join('、')
          || t('cmd.project.none', undefined, loc);
        const workerPolicy = t(result.config.autoEnrollWorkers
          ? 'cmd.project.worker_policy_auto'
          : 'cmd.project.worker_policy_manual', undefined, loc);
        const key = result.alreadyEnabled
          ? 'cmd.project.already_enabled'
          : result.project
            ? 'cmd.project.reenabled'
            : 'cmd.project.enabled';
        const cardNote = result.cardRefresh === 'deferred'
          ? `\n${t('cmd.project.card_deferred', undefined, loc)}`
          : '';
        await sessionReply(rootId, t(key, {
          coordinator: botDisplayName(result.config.coordinatorAppId ?? appId),
          workers,
          workerPolicy,
        }, loc) + cardNote);
        logger.info(`[${logTag}] /project enabled chat=${chatId} coordinator=${appId} workers=${result.config.workerAppIds?.length ?? 0}`);
        break;
      }

      case '/group':
      case '/g': {
        const replyError = (msg: string) =>
          replyGroupCardOrText(sessionReply, rootId, buildGroupErrorCard(msg, loc), msg, logTag);
        const creatorAppId = larkAppId ?? ds?.larkAppId;
        if (!creatorAppId) {
          await replyError(t('cmd.group.no_bot', undefined, loc));
          break;
        }

        const senderOpenId = message.senderId;
        if (!senderOpenId) {
          await replyError(t('cmd.group.no_sender', undefined, loc));
          break;
        }

        // Each @-mentioned bot independently receives this same event and reaches
        // this handler, so exactly one must create the group and the rest must
        // stay silent. Intent: pull every @-mentioned bot into a new group, with
        // the FIRST mentioned bot doing the creating.
        //
        // Two distinct sources, each used for what it's reliable at:
        //   • DETECTION ("is this @-mention a bot, and which is first?") uses
        //     globalKnownBotNames() from bots-info.json — process-stable and
        //     complete. getAllBots() can't be used (one daemon per bot ⇒ it only
        //     sees self), and the live roster can transiently miss a bot; either
        //     would let competing processes disagree on the first bot → split
        //     brain. The name set + my own open_id give every process the same
        //     leadership verdict with no API/cross-ref dependency.
        //   • RESOLUTION (bot → larkAppId for the invite) uses the live roster
        //     listChatBotMembers(), failing CLOSED on any miss.
        const mentions = message.mentions ?? [];
        // `/group` runs without a pre-created session (see
        // SESSIONLESS_DAEMON_COMMANDS), so the source chat comes from the
        // message; fall back to the active session when invoked mid-session.
        const sourceChatId = message.chatId ?? ds?.chatId;
        const knownBotNames = globalKnownBotNames();

        // Degraded-state guard: if the user @-mentioned someone but the global bot
        // registry is empty (bots-info.json missing/corrupt/not-yet-written), we
        // can't tell bots from users — so we can't elect a creator. Fail CLOSED
        // rather than fall through to "no bot mentions" → per-bot solo group,
        // which would let every @-mentioned bot create its own group.
        if (knownBotNames.size === 0 && mentions.some(m => !!m.name)) {
          logger.warn(`[${logTag}] /group: global bot registry empty (bots-info.json missing/corrupt); cannot elect a creator`);
          await replyError(t('cmd.group.resolve_failed', undefined, loc));
          break;
        }

        // The @-mentioned bots, in mention order. The first one is the creator.
        const botMentions = knownGroupBotMentions(mentions, knownBotNames);

        // ── Leader election ──────────────────────────────────────────────────
        const mentionedBotAppIds: string[] = [];
        const appIdToName = new Map<string, string>();
        if (botMentions.length > 0) {
          const firstBot = botMentions[0];
          const myOpenId = getBotOpenId(creatorAppId);
          // Am I the first @-mentioned bot? My own open_id is always reliable in
          // my own app scope (Lark reports a bot its own open_id consistently),
          // so this needs no cross-ref. Name fallback only when my open_id isn't
          // probed yet AND my display name is globally unambiguous.
          const myName = getBot(creatorAppId).botName?.toLowerCase();
          const myNameAmbiguous = !!myName && botMentions.filter(m => m.name?.toLowerCase() === myName).length > 1;
          const iAmFirstBot =
            (!!myOpenId && firstBot.openId === myOpenId) ||
            (!myOpenId && !!myName && !myNameAmbiguous && firstBot.name?.toLowerCase() === myName);
          if (!iAmFirstBot) {
            logger.info(`[${logTag}] /group: not the first @-mentioned bot (first="${firstBot.name}"), staying silent`);
            break;
          }
          // I'm the creator. Resolving invitees needs the chat roster — fail
          // CLOSED if it's missing rather than fall through to a per-bot solo
          // group (which would let every mentioned bot create one).
          if (!sourceChatId) {
            logger.warn(`[${logTag}] /group: missing source chatId, cannot resolve @-mentioned bots`);
            await replyError(t('cmd.group.resolve_failed', undefined, loc));
            break;
          }
          let members: Awaited<ReturnType<typeof listChatBotMembers>> = [];
          try {
            members = await listChatBotMembers(creatorAppId, sourceChatId);
          } catch (e: any) {
            logger.warn(`[${logTag}] /group failed to list chat bot members: ${e?.message ?? e}`);
          }
          const memberByOpenId = new Map(members.map(m => [m.openId, m]));
          for (const m of members) {
            if (m.larkAppId && m.displayName) appIdToName.set(m.larkAppId, m.displayName);
          }
          // Resolve each bot mention → larkAppId by open_id (our scope; reliable
          // for distinct bots, and disambiguates duplicate display names), in
          // mention order, deduped. Fail CLOSED on any unresolved bot rather than
          // build a group missing an intended one.
          const seen = new Set<string>();
          let unresolved: string | undefined;
          for (const bm of botMentions) {
            const mem = bm.openId ? memberByOpenId.get(bm.openId) : undefined;
            if (!mem || !mem.larkAppId) { unresolved = bm.name; break; }
            if (!seen.has(mem.larkAppId)) { seen.add(mem.larkAppId); mentionedBotAppIds.push(mem.larkAppId); }
          }
          if (unresolved) {
            logger.warn(`[${logTag}] /group: could not resolve @-mentioned bot "${unresolved}" to an app id; aborting`);
            await replyError(t('cmd.group.resolve_failed', undefined, loc));
            break;
          }
        }

        // Extract the requested group name. Strip whichever alias was used, then
        // remove any `@<name>` mention tokens that leaked into the body (Lark
        // renders mentions as literal `@Name` text in content), then take the
        // first non-blank line so multi-line pastes don't smear into the name.
        let rawArgs = message.content.replace(/^\/(group|g)\s*/i, '');
        for (const m of mentions) {
          if (m.name) rawArgs = rawArgs.split(`@${m.name}`).join(' ');
        }
        let groupArgs: GroupCreationArgs;
        let configuredAgentIds: string[] = [];
        try {
          groupArgs = parseGroupCreationArgs(rawArgs, getBot(creatorAppId).config.groupCreation);
          // Keep @ election/invites, and complete the configured team even when
          // only its creator was mentioned. Explicit --agents/--no-agents have
          // already overridden defaults in the parser; Set below deduplicates.
          if (groupArgs.agents?.length) {
            const configs = loadBotConfigs();
            const p = join(config.session.dataDir, 'bots-info.json');
            let bots: Parameters<typeof resolveGroupCreationAgents>[2] = [];
            try {
              const cached: unknown = existsSync(p) ? JSON.parse(readFileSync(p, 'utf-8')) : [];
              bots = normalizeBotsInfoRouteEntries(cached);
            } catch { /* Names can be unavailable; app IDs still resolve against config. */ }
            configuredAgentIds = resolveGroupCreationAgents(groupArgs.agents, configs, bots);
          }
        } catch (err: any) {
          await replyError(t('cmd.group.invalid_options', { reason: err?.message ?? String(err) }, loc));
          break;
        }
        const { roleProfileId } = groupArgs;
        if (roleProfileId && !isValidRoleProfileId(roleProfileId)) {
          await replyError(t('role.profile.invalid', undefined, loc));
          break;
        }
        // Task mode is opt-in (`--start`, or groupCreation.autoStart: true
        // without `--no-start`): the chat is named from the text and this bot
        // starts a fresh session there; a quoted message may carry the whole
        // task. Otherwise `/g <text>` keeps its released meaning — a plain
        // group named <text> — and a bare `/g` is titled from its first message
        // (unless `groupCreation.card: true` or `--card` asks for the form card).
        const taskMode = groupArgs.autoStart === true;
        const taskText = taskMode ? groupArgs.body : '';
        const quoteId = taskMode ? groupTaskQuoteId(message) : undefined;
        const autoStart = !!taskText || !!quoteId;
        const larkAppIdsForGroup = [...new Set([creatorAppId, ...mentionedBotAppIds, ...configuredAgentIds])];

        const cardDecision = shouldOpenGroupCreateCard(groupArgs, { autoStart });
        if (cardDecision === 'conflict_with_start') {
          await replyError(t('cmd.group.card_start_conflict', undefined, loc));
          break;
        }
        if (cardDecision === 'card') {
          // The form lives in this process's memory and card callbacks are
          // delivered to a random primary replica; opening it there would make
          // every callback that lands on another replica fail as "expired".
          // Fail closed with a command-line downgrade until form state is shared
          // (mirrors the /close and /dismiss primary guards).
          if (coordinationModeIsPrimary()) {
            await replyError(t('cmd.group.card_primary_unsupported', undefined, loc));
            break;
          }
          const prefillCheck = await validateGroupDirAndBranch(groupArgs, { requireDirForBranch: false, loc });
          if (!prefillCheck.ok) {
            await replyError(prefillCheck.path ? scrubCommandReceipt(prefillCheck.error, prefillCheck.path) : prefillCheck.error);
            break;
          }
          const form = openGroupCreateForm({
            creatorAppId,
            senderOpenId,
            rootId,
            sourceChatId: message.chatId ?? '',
            sourceChatType: message.chatType === 'p2p' ? 'p2p' : 'group',
            sourceCommand: cmd,
            larkAppIdsForGroup,
            groupArgs: { ...groupArgs, workingDir: prefillCheck.workingDir },
            appIdToName: Object.fromEntries(appIdToName),
            selectedDir: prefillCheck.workingDir,
          });
          await sessionReply(rootId, buildGroupCreateCard(form, groupCreateDirOptions(creatorAppId), loc, scrubCommandReceipt), 'interactive');
          break;
        }

        const dirBranchCheck = await validateGroupDirAndBranch(groupArgs, { requireDirForBranch: true, loc });
        if (!dirBranchCheck.ok) {
          await replyError(dirBranchCheck.path ? scrubCommandReceipt(dirBranchCheck.error, dirBranchCheck.path) : dirBranchCheck.error);
          break;
        }

        const replyCreatedGroup = (result: SlashGroupCreationResult) => replyGroupCardOrText(
          sessionReply,
          rootId,
          buildGroupCreatedCard(result, loc, scrubCommandReceipt),
          slashGroupReceiptText(result, loc, scrubCommandReceipt),
          logTag,
        );
        if (!autoStart) {
          const created = await createSlashGroup({
            creatorAppId,
            senderOpenId,
            groupArgs: { ...groupArgs, workingDir: dirBranchCheck.workingDir },
            larkAppIdsForGroup,
            appIdToName,
            loc,
            logTag,
          });
          await replyCreatedGroup(created);
          break;
        }

        const commandAttachments = groupTaskPromptAttachments(message);
        let quotedTask: { text: string; attachments: GroupTaskPromptAttachment[] } | undefined;
        let quotedTaskPromise: Promise<{ text: string; attachments: GroupTaskPromptAttachment[] }> | undefined;
        const loadQuotedTask = () => quotedTaskPromise ??= quotedMessageTask(creatorAppId, quoteId!);
        const resolvePrompt = async () => {
          // enforceMessageQuotaForCliInput invokes this only AFTER evaluateTalk:
          // an unauthorized sender cannot make the bot fetch the quote.
          if (quoteId) quotedTask = await loadQuotedTask();
          return {
            promptContent: [taskText, quotedTask?.text ?? ''].filter(Boolean).join('\n'),
            promptAttachments: [...commandAttachments, ...(quotedTask?.attachments ?? [])],
          };
        };
        // The task reaches a CLI like any message: authorize, resolve the full
        // prompt behind that boundary, run prompt.submit and charge quota before
        // any external side effect. A false refusal is already reported (or
        // deliberately silent) by the gate.
        try {
          if (deps.admitTaskPrompt && !await deps.admitTaskPrompt({
            larkAppId: creatorAppId, message, anchor: rootId, content: taskText, resolvePrompt,
          })) break;
          // Direct handler callers without an admission hook still need the
          // title seed; production resolves and caches it inside the gate.
          if (quoteId && !quotedTask) quotedTask = await loadQuotedTask();
        } catch (err: any) {
          logger.warn(`[${logTag}] /group task admission failed before chat creation: ${err?.message ?? err}`);
          await replyError(quoteId
            ? t('cmd.group.quote_read_failed', undefined, loc)
            : t('cmd.group.failed', { error: err?.message ?? String(err) }, loc));
          break;
        }
        const titleSeed = taskText || quotedTask?.text || '';
        const firstLine = groupTaskPlaceholder(titleSeed);
        let baseGroupName: string;
        if (firstLine) {
          baseGroupName = firstLine;
        } else {
          const now = new Date();
          const ts = `${String(now.getMonth() + 1).padStart(2, '0')}/${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
          baseGroupName = t('cmd.group.empty_fallback', { ts }, loc);
        }
        const namePrefix = readGlobalConfig().groupNamePrefix;
        const groupName = formatSlashGroupName(baseGroupName, namePrefix);
        // Task groups are AI-titled from the task text when supported.
        const decorations = resolveGroupDecorations(groupArgs);
        const { oneShotTitleAllowed } = await import('../services/session-group-title.js');
        const autoTitle = !!titleSeed && oneShotTitleAllowed(getBot(creatorAppId).config);

        let createdChatId: string | undefined;
        let reservedSessionId: string | undefined;
        let sourceReplyStarted = false;
        let taskPrompt = '';
        let taskSessionManager: typeof import('./session-manager.js') | undefined;
        const taskSenderIsBot = groupTaskSenderIsBot(
          message,
          getBot(creatorAppId).botOpenId,
          isKnownPeerBot(config.session.dataDir, creatorAppId, senderOpenId),
        );
        let reservedTaskAttempt: Promise<GroupTaskStartResult> | undefined;
        const runReservedTask = (chatId: string): Promise<GroupTaskStartResult> => {
          reservedTaskAttempt ??= (async () => {
            if (!taskSessionManager || !reservedSessionId) {
              return { forwardFailed: [], startError: 'session_not_reserved' };
            }
            const expectedSessionId = reservedSessionId;
            return startGroupTask(chatId, groupTaskForwardIds(message), taskPrompt, {
              forward: (id, targetChatId) => forwardMessage(creatorAppId, id, targetChatId),
              startSession: async (targetChatId, _content) => {
                const ds = [...activeSessions.values()].find(item => item.session.sessionId === expectedSessionId);
                // Never replace a newer generation or spawn a second session.
                if (!ds || ds.chatId !== targetChatId || ds.larkAppId !== creatorAppId) {
                  return { ok: false, error: 'session_exists' };
                }
                const activated = await withBotTurnAdmission(creatorAppId,
                  () => taskSessionManager!.activateQueuedSession(ds));
                return activated.ok ? { ok: true } : { ok: false, error: activated.error ?? 'start_failed' };
              },
            });
          })();
          return reservedTaskAttempt;
        };
        const taskStartHints = (taskStart: GroupTaskStartResult): GroupReceiptHint[] => [
          ...(taskStart.startError ? [diagnosticGroupHint('cmd.group.start_failed', { reason: taskStart.startError }, 'reason', loc, dirSetup.workingDir, dirSetup.repository)] : []),
          ...(taskStart.pendingRepo === 'picker' ? [t('cmd.group.start_pending_repo', undefined, loc)] : []),
          ...(taskStart.pendingRepo === 'auto_worktree' ? [t('cmd.group.start_pending_worktree', undefined, loc)] : []),
          ...(taskStart.forwardFailed.length ? [t('cmd.group.forward_failed', undefined, loc)] : []),
        ];

        let dirSetup: PreparedGroupWorkingDir = {};
        let taskBindingError: string | undefined;
        let taskBindingErrorPaths: string[] = [];
        try {
          dirSetup = await prepareGroupWorkingDir({
            workingDir: dirBranchCheck.workingDir,
            branch: groupArgs.branch,
            creatorAppId,
            loc,
          });
          const { createGroupWithBots } = await import('../services/group-creator.js');
          const { registerGroupAutoTitle, scheduleGroupAutoTitle } = await import('../services/group-auto-title.js');
          taskSessionManager = await import('./session-manager.js');
          const chatName = message.chatType === 'p2p' || !sourceChatId
            ? undefined
            : (await getChatName(creatorAppId, sourceChatId)) ?? undefined;
          taskPrompt = groupTaskPrompt({
            chatId: sourceChatId ?? '', chatType: message.chatType, chatName, messageId: message.messageId,
            threadId: message.threadId, rootId: message.rootId, parentId: quoteId, task: taskText,
          }, loc);
          // Settles when createGroupWithBots returns or throws, i.e. after its
          // initial avatar; a fast AI title waits on it before re-rendering.
          let settleDecorations!: () => void;
          const decorationsSettled = new Promise<void>(resolve => { settleDecorations = resolve; });
          const result = await createGroupWithBots({
            creatorLarkAppId: creatorAppId,
            larkAppIds: larkAppIdsForGroup,
            name: groupName,
            userOpenIds: [senderOpenId],
            transferOwnerTo: senderOpenId,
            notifyOwnerOpenId: senderOpenId,
            roleProfileId,
            // A task group is worked on by its bots together; let them @ each
            // other without approval, as `botmux create-group` does.
            ensureBotCollaboration: ensureLocalGroupBotCollaboration,
            deferUserInvites: true as const,
            ...((groupArgs.tag || decorations.avatar) ? {
              customization: { tag: groupArgs.tag, avatar: decorations.avatar, userOpenId: senderOpenId },
            } : {}),
            // Record any bound directory and reserve the original task at the
            // durable chat boundary, BEFORE deferred user invites.
            onChatCreated: async (chatId: string) => {
              createdChatId = chatId;
              if (dirSetup.workingDir) {
                // Auxiliary local state must not abort the created chat or the
                // task reservation below; degrade to a receipt hint.
                try {
                  recordCreatedGroup({
                    chatId,
                    creatorAppId,
                    ownerOpenId: senderOpenId,
                    workingDir: dirSetup.workingDir,
                    repository: dirSetup.repository,
                    branch: dirSetup.branch,
                  });
                } catch (e: any) {
                  taskBindingError = e?.message ?? String(e);
                  taskBindingErrorPaths = attachedHostDiagnosticPaths(e);
                  logger.warn(`[${logTag}] /group task created-groups bind failed for ${chatId}: ${taskBindingError}`);
                }
              }
              if (autoTitle) registerGroupAutoTitle(creatorAppId, chatId, {
                placeholderName: groupName,
                namePrefix: namePrefix || undefined,
                nameAvatar: decorations.avatar === 'name' || undefined,
              }, decorationsSettled);
              const reserved = await withBotTurnAdmission(creatorAppId,
                () => taskSessionManager!.spawnDashboardSession(activeSessions, undefined, {
                  larkAppId: creatorAppId, chatId, content: taskPrompt, column: 'backlog', role: 'solo', title: groupName,
                  postBanner: false,
                  ownerOpenId: taskSenderIsBot ? null : senderOpenId,
                  ownerUnionId: taskSenderIsBot ? undefined : message.senderUnionId,
                  creatorOpenId: senderOpenId,
                  ...(taskSenderIsBot ? {} : { caller: { requestLarkAppId: creatorAppId, requestUserOpenId: senderOpenId, senderType: message.senderType } }),
                }));
              if (!reserved.ok) throw new Error(reserved.error);
              reservedSessionId = reserved.sessionId;
            },
          }).finally(settleDecorations);
          // Prefer the shareable join link (others can click to *join*); fall
          // back to the member-only applink URL when Lark's link API failed.
          const applink = chatAppLink(result.chatId, normalizeBrand(getBot(creatorAppId).config.brand));
          const link = result.shareLink ?? applink;
          if (autoTitle) scheduleGroupAutoTitle({ larkAppId: creatorAppId, chatId: result.chatId, userText: titleSeed });
          const taskStart = await runReservedTask(result.chatId);
          const taskSession = [...activeSessions.values()].find(item => item.session.sessionId === reservedSessionId);
          if (!taskStart.startError && taskSession?.pendingRepo) {
            taskStart.pendingRepo = taskSession.session.pendingRepoSetup?.mode ?? 'picker';
          }
          logger.info(`[${logTag}] /group task chat=${result.chatId} forwardFailed=${taskStart.forwardFailed.length} startError=${taskStart.startError ?? '-'}`);
          const hints: GroupReceiptHint[] = [];
          if (autoTitle) hints.push(t('cmd.group.auto_title_task', undefined, loc));
          if (taskBindingError) hints.push(diagnosticGroupHint('card.group_create.binding_failed', { error: taskBindingError }, 'error', loc, ...taskBindingErrorPaths, dirSetup.workingDir, dirSetup.repository));
          hints.push(...taskStartHints(taskStart));
          if (result.collaborationError) hints.push(diagnosticGroupHint('cmd.group.collaboration_failed', { reason: result.collaborationError }, 'reason', loc, dirSetup.workingDir, dirSetup.repository));
          if (result.customization?.avatarError) hints.push(diagnosticGroupHint('cmd.group.avatar_failed', { reason: result.customization.avatarError }, 'reason', loc, dirSetup.workingDir, dirSetup.repository));
          if (result.customization?.tagError) hints.push(diagnosticGroupHint('cmd.group.tag_failed', { reason: result.customization.tagError }, 'reason', loc, dirSetup.workingDir, dirSetup.repository));
          if (result.invalidUserIds.includes(senderOpenId)) {
            hints.push(t('cmd.group.warn_invite_rejected', undefined, loc));
          } else if (result.transferError) {
            hints.push(diagnosticGroupHint('cmd.group.warn_transfer_failed', { reason: result.transferError }, 'reason', loc, dirSetup.workingDir, dirSetup.repository));
          }
          if (!result.shareLink && result.shareLinkError) {
            logger.warn(`[${logTag}] /group share-link unavailable, using applink: ${result.shareLinkError}`);
            hints.push(t('cmd.group.warn_share_link_failed', undefined, loc));
          }
          const nameOf = (id: string) => appIdToName.get(id) ?? botDisplayName(id);
          const groupBotIds = larkAppIdsForGroup.filter(id => !result.invalidBotIds.includes(id));
          if (groupBotIds.length > 1) {
            hints.push(t('cmd.group.bots_invited', { bots: groupBotIds.map(nameOf).join('、') }, loc));
          }
          if (result.invalidBotIds.length > 0) {
            hints.push(t('cmd.group.warn_bots_rejected', { bots: result.invalidBotIds.map(nameOf).join('、') }, loc));
          }
          if (roleProfileId) {
            if (result.roleProfileBootstrapError) {
              hints.push(diagnosticGroupHint('cmd.group.role_profile_bootstrap_failed', { profile: roleProfileId, reason: result.roleProfileBootstrapError ?? 'unknown' }, 'reason', loc, dirSetup.workingDir, dirSetup.repository));
            } else {
              hints.push(t('cmd.group.role_profile_bootstrap_sent', { profile: roleProfileId }, loc));
            }
          }
          const taskReceipt: SlashGroupCreationResult = {
            ok: true,
            name: groupName,
            link,
            workingDir: dirSetup.workingDir,
            branch: dirSetup.branch,
            started: true,
            hints,
          };
          sourceReplyStarted = true;
          await replyCreatedGroup(taskReceipt);
          logger.info(`[${logTag}] /group created chat=${result.chatId} name="${groupName}" bots=[${larkAppIdsForGroup.join(',')}] invitee=${senderOpenId} autoTitle=${autoTitle} avatar=${decorations.avatar ?? '-'} dir=${dirSetup.workingDir ?? '-'}`);
        } catch (err: any) {
          logger.error(`[${logTag}] /group failed: ${err?.message ?? err}`);
          // A source-reply failure is not a setup failure. Do not re-run
          // forwarding/activation or send a second, contradictory receipt.
          if (sourceReplyStarted) throw err;
          if (!createdChatId && dirSetup.createdWorktree && !dirSetup.createdWorktree.reused && dirSetup.repository) {
            removeRepoWorktree(dirSetup.repository, dirSetup.createdWorktree.path).catch(() => {});
          }
          const errorPaths = [dirBranchCheck.workingDir, dirSetup.repository, dirSetup.workingDir, ...attachedHostDiagnosticPaths(err)];
          if (createdChatId) {
            const chatId = createdChatId;
            const link = chatAppLink(chatId, normalizeBrand(getBot(creatorAppId).config.brand));
            if (reservedSessionId) {
              // The chat and durable opening already exist. Do not strand the
              // original task merely because a later setup step failed.
              const taskStart = await runReservedTask(chatId);
              const hints = [
                diagnosticGroupHint('cmd.group.setup_failed', { reason: err?.message ?? String(err) }, 'reason', loc, ...errorPaths),
                ...taskStartHints(taskStart),
              ];
              const recoveryReceipt: SlashGroupCreationResult = {
                ok: true,
                name: groupName,
                link,
                workingDir: dirSetup.workingDir,
                branch: dirSetup.branch,
                started: true,
                hints,
              };
              await replyCreatedGroup(recoveryReceipt);
            } else {
              const reservationReceipt: SlashGroupCreationResult = {
                ok: true,
                name: groupName,
                link,
                workingDir: dirSetup.workingDir,
                branch: dirSetup.branch,
                reservationFailedReason: err?.message ?? String(err),
                errorPaths,
                hints: [],
              };
              await replyCreatedGroup(reservationReceipt);
            }
          } else {
            const failedReceipt: SlashGroupCreationResult = { ok: false, error: err?.message ?? String(err), errorPaths };
            await replyCreatedGroup(failedReceipt);
          }
        }
        break;
      }

      /**
       * `/relay --create <群名> @bot [@bot...]` — create a new chat, invite
       * the @-mentioned bots, then migrate every bot's session in this
       * thread (including the leader's) into the new chat.
       *
       * p2p (私聊) variant: `/relay --create [群名]` with NO mentions — DMs
       * have no member roster so @-ing a bot is impossible there. The bot
       * itself is the sole participant and leader; the new group is user +
       * this bot, and the DM session migrates over (solo relay, no peers).
       *
       * Two-path command:
       *   • `--create` (PR2) — implemented below; creates a new chat.
       *   • no flag (PR3)    — picker card listing user's relayable sessions
       *                         in OTHER chats so the user can pull one into
       *                         the current chat. Stubbed for now.
       *
       * Leader election is `mentions[0]` (identical to /group). The leader
       * is the only daemon that:
       *   1. Creates the new chat (createGroupWithBots)
       *   2. Sends the M1 announcement message (its message_id becomes the
       *      shared rootMessageId for all relayed sessions — multi-bot
       *      sessions co-anchor on the same root via different larkAppIds)
       *   3. Transfers its own session (if any) via local transferSession()
       *   4. POSTs /api/sessions/migrate-to-chat to every peer daemon to
       *      ask them to transfer their own session at the same anchor
       *   5. Aggregates results into a single reply in the source thread
       *
       * Owner-only: only the source session's `ownerOpenId` may invoke. Peers
       * enforce the same check independently inside the migrate endpoint.
       *
       * Failure mode: best-effort, no rollback. Peers that timeout / fail /
       * are offline simply appear in the report as "skipped". The new chat
       * and any successful transfers stand.
       */
      case '/relay': {
        const argsLine = message.content.replace(/^\/relay\s*/i, '').trim();
        if (!/^--create\b/i.test(argsLine)) {
          // ── Pull picker ───────────────────────────────────────────────────
          // /relay (no flag) lives in the *target* chat — list the operator's
          // own active sessions in OTHER chats so they can pull one in.
          //
          // Filter:
          //   • same bot (this larkAppId)
          //   • session is active (has a worker / appears in activeSessions)
          //   • session NOT in the current chat (can't relay to yourself)
          //   • operator IS the session owner (owner-only access)
          //
          // The button's `target_chat_id` / `target_root_id` are the chat we're
          // pulling INTO (the chat hosting this command). card-handler uses
          // them to invoke transferSession after sending the M1 announcement.
          const operatorOpenId = message.senderId;
          if (!operatorOpenId) {
            await sessionReply(rootId, t('cmd.relay.no_sender', undefined, loc));
            break;
          }
          const myAppId = larkAppId ?? ds?.larkAppId;
          if (!myAppId) {
            await sessionReply(rootId, t('cmd.group.no_bot', undefined, loc));
            break;
          }
          const targetChatId = ds?.chatId;
          if (!targetChatId) {
            await replyNoSession(replyHere, loc, 'cmd.relay.no_session');
            break;
          }
          // ── Target-routing resolution ─────────────────────────────────────
          // Resolve the chat mode once, then compute WHERE the relayed session
          // should land via resolveRelayTargetRouting (mirrors decideRouting;
          // 话题群 / 线程内 / 普通群 new-topic·shared → thread-scope, 普通群
          // flat → chat-scope; DM 扁平(p2pMode chat) → chat-scope, DM 话题模式
          // → thread-scope seeded on the /relay message).
          // p2p is authoritative from `ds.chatType` (recorded off the Lark
          // event payload — doesn't drift, and the API's safe-default 'group'
          // on failure would misclassify a DM); only group chats need the API
          // call to split topic-vs-regular (both record chatType 'group').
          const targetIsP2p = ds?.chatType === 'p2p';
          const targetChatType: 'group' | 'p2p' = targetIsP2p ? 'p2p' : 'group';
          let targetChatMode: 'group' | 'topic' | 'p2p' = 'p2p';
          if (!targetIsP2p) {
            const { getChatNameAndMode } = await import('../im/lark/client.js');
            const info = await getChatNameAndMode(myAppId, targetChatId).catch(() => null);
            targetChatMode = info?.mode ?? 'group';
          }
          const { resolveRelayTargetRouting } = await import('../im/lark/relay-target-routing.js');
          const targetRouting = resolveRelayTargetRouting({
            larkAppId: myAppId,
            chatId: targetChatId,
            message: { messageId: message.messageId, rootId: message.rootId || undefined, threadId: message.threadId },
            chatMode: targetChatMode,
          });
          const targetScope = targetRouting.scope;
          const targetAnchor = targetRouting.anchor;
          // ── Reply WHERE the user typed /relay ─────────────────────────────
          // Not through sessionReply: in chat-scope groups (普通群扁平 /
          // chat-topic / shared) that path either leaks to the chat top level
          // (the /relay scratch has no turn state to fold back into) or lands
          // in the CURRENT turn's 话题 (a real chat-scope session) — both away
          // from the 话题 the user invoked in (申晗 live 反馈). The target
          // routing already encodes the invocation spot:
          //   thread → reply_in_thread into that 话题 (for 话题群 / DM-thread
          //            top-level this seeds the 话题 on the /relay message —
          //            same place the relayed session will land);
          //   chat   → quote-reply the /relay message at the top level.
          // Fallback to sessionReply if the reply API refuses (e.g. the
          // command message was withdrawn mid-flight).
          const replyAtInvocation = async (content: string, msgType?: string): Promise<void> => {
            try {
              await replyMessage(
                myAppId,
                targetScope === 'thread' ? targetAnchor : message.messageId,
                content,
                msgType ?? 'text',
                /*replyInThread*/ targetScope === 'thread',
              );
            } catch (err) {
              logger.warn(`[${logTag}] /relay reply-at-invocation failed (${err instanceof Error ? err.message : err}); falling back to sessionReply`);
              await sessionReply(rootId, content, msgType);
            }
          };
          // ── Existing-session guard (anchor-based) ─────────────────────────
          // A real session already sitting AT the target anchor would collide
          // on sessionKey(targetAnchor, larkAppId) after transfer — Map.set
          // would orphan its worker. Scratch placeholders (worker:null, e.g.
          // the /relay command's own record at this anchor) are NOT a conflict;
          // transferSession closes them inline. We do NOT exclude `ds`: if
          // /relay rides an existing real session at the anchor, `ds` itself IS
          // the conflict. Anchor-based so同群 other-topic sessions (different
          // anchor) don't false-positive — that's what enables 同群话题间搬运.
          const conflict = [...activeSessions.values()].find(c =>
            c.larkAppId === myAppId
            && sessionAnchorId(c) === targetAnchor
            && !!c.worker   // real running session, not a placeholder
          );
          if (conflict) {
            await replyAtInvocation(t('cmd.relay.target_has_session', { title: conflict.session.title || conflict.session.sessionId.substring(0, 8) }, loc));
            break;
          }
          // Shared candidate-collection logic — used here at initial render
          // and again in card-handler when the user clicks a card to switch
          // selection (the card re-render needs the same filtered list).
          // Excludes (by anchor) the target itself; keeps cross-group + 同群
          // other-topic sessions. Resolves friendly chat names + modes.
          const { collectRelayPickerEntries } = await import('../services/relay-picker.js');
          const entries = await collectRelayPickerEntries(activeSessions, myAppId, targetAnchor, operatorOpenId);
          const { buildRelayPickerCard } = await import('../im/lark/card-builder.js');
          // ── Ephemeral (仅邀请者可见) picker ────────────────────────────────
          // The picker exposes session metadata — title + source-chat name — to
          // everyone who can see the message. There is NO benefit to showing it
          // publicly: the invoker is always the owner (每张菜单 owner-only，别人点
          // 会被拒), so a public picker only leaks his session list to the whole
          // group. We therefore default it to private — decoupled from the
          // `privateCard` config, which continues to gate ONLY /card & /close.
          //
          // Gate on group + **chat-scope**. The chat-scope clause is
          // load-bearing: the ephemeral API (`ephemeral/v1/send`) takes a
          // `chat_id` only — it has NO thread/root anchor — so a thread-scope
          // target (话题群 / 话题 inside a 普通群 / new-topic·shared) can't keep the
          // card in its 话题. A 话题群 rejects with 18053 (→ fall back below), but
          // a 话题 inside a 普通群 SUCCEEDS and the card escapes to the group top
          // level. This is the same trap `deliverEphemeralOrReply` (worker-pool)
          // guards against with a REGRESSION test; PR #164 was the original live
          // fix. Per 申晗 (2026-07-29): 话题内公开可接受 — so thread-scope pickers
          // stay on the visible in-thread reply (public card in the 话题), and
          // ephemeral is scoped to flat 普通群 only. p2p has no ephemeral option;
          // an unexpected reject (18053 etc.) still falls back to the visible
          // reply below.
          const privatePicker = targetChatType === 'group'
            && targetScope === 'chat';
          const card = buildRelayPickerCard(
            entries, targetChatId, targetAnchor, operatorOpenId, loc, undefined,
            targetScope, targetChatType, privatePicker ? 'private' : 'public',
          );
          if (privatePicker) {
            const { sendEphemeralCard } = await import('../im/lark/client.js');
            try {
              await sendEphemeralCard(myAppId, targetChatId, operatorOpenId, card);
            } catch (err) {
              // Ephemeral unavailable here (18053 topic / permission / network):
              // fall back to the visible reply so the picker still works — the
              // privacy win is best-effort, correctness is not.
              logger.warn(`[${logTag}] /relay ephemeral picker failed (${err instanceof Error ? err.message : err}); sending visible picker`);
              const visibleCard = buildRelayPickerCard(
                entries, targetChatId, targetAnchor, operatorOpenId, loc, undefined,
                targetScope, targetChatType, 'public',
              );
              await replyAtInvocation(visibleCard, 'interactive');
            }
          } else {
            await replyAtInvocation(card, 'interactive');
          }
          break;
        }
        const afterFlag = argsLine.replace(/^--create\s*/i, '').trim();

        const creatorAppId = larkAppId ?? ds?.larkAppId;
        if (!creatorAppId) {
          await sessionReply(rootId, t('cmd.group.no_bot', undefined, loc));
          break;
        }
        const senderOpenId = message.senderId;
        // Cross-app stable identity — peer daemons can't compare against
        // leader's open_id directly because the same user has a different
        // open_id in each bot's namespace. union_id is shared per tenant.
        // We pass it through the migrate-to-chat HTTP body; peers compare
        // against their session's `ownerUnionId` (with fallback to
        // open_id for sessions persisted before this field existed).
        const senderUnionId = message.senderUnionId;
        if (!senderOpenId) {
          await sessionReply(rootId, t('cmd.relay.no_sender', undefined, loc));
          break;
        }
        // `--create` must be invoked inside an existing thread — the source
        // anchor for peer transfers comes from `ds`. (Picker mode in PR3 is
        // allowed without a session.)
        if (!ds) {
          await replyNoSession(replyHere, loc, 'cmd.relay.no_session');
          break;
        }

        // Front-loaded guards — transferSession refuses adoptedFrom /
        // pendingRepo too, but only after createGroupWithBots has already
        // built a new chat. Failing here keeps relay clean and avoids
        // orphan-chat garbage when the operation can't possibly succeed.
        if (isSharedAdoptSession(ds)) {
          await sessionReply(rootId, t('cmd.relay.adopt_not_relayable', undefined, loc));
          break;
        }
        if (ds.pendingRepo) {
          await sessionReply(rootId, t('cmd.relay.not_started_yet', undefined, loc));
          break;
        }

        // ── p2p (私聊) solo relay: no mention gate, no leader election ──────
        // 飞书私聊里 @ 不到任何机器人（DM 没有成员列表），mention 门与 leader
        // 选举在这里没有意义 —— 本 bot 就是唯一参与者兼 leader，新群 = 用户 +
        // 本 bot，无 peer 协调（peerAppIds 自然为空）。群聊路径语义不变。
        // chatType 取自 ds（会话创建时从 Lark 事件记录，权威、不漂移）。
        const sourceIsP2p = ds.chatType === 'p2p';

        // ── Mention parsing & leader election (mirror of /group) ───────────
        const mentions = message.mentions ?? [];
        const knownBotNames = globalKnownBotNames();
        const botMentions = sourceIsP2p ? [] : mentions.filter(m => m.name && knownBotNames.has(m.name.toLowerCase()));
        if (!sourceIsP2p) {
          if (knownBotNames.size === 0 && mentions.some(m => !!m.name)) {
            logger.warn(`[${logTag}] /relay --create: global bot registry empty; cannot elect a creator`);
            await sessionReply(rootId, t('cmd.relay.resolve_failed', undefined, loc));
            break;
          }
          if (botMentions.length === 0) {
            await sessionReply(rootId, t('cmd.relay.no_mentions', undefined, loc));
            break;
          }

          // Am I `mentions[0]`?
          const firstBot = botMentions[0];
          const myOpenId = getBotOpenId(creatorAppId);
          const myName = getBot(creatorAppId).botName?.toLowerCase();
          const myNameAmbiguous = !!myName
            && botMentions.filter(m => m.name?.toLowerCase() === myName).length > 1;
          const iAmFirstBot =
            (!!myOpenId && firstBot.openId === myOpenId) ||
            (!myOpenId && !!myName && !myNameAmbiguous && firstBot.name?.toLowerCase() === myName);
          if (!iAmFirstBot) {
            logger.info(`[${logTag}] /relay --create: not the first @-mentioned bot, staying silent`);
            break;
          }
        }

        // Owner-only — only the source session owner may relay this session.
        if (ds.session.ownerOpenId && ds.session.ownerOpenId !== senderOpenId) {
          await sessionReply(rootId, t('cmd.relay.not_owner', undefined, loc));
          break;
        }

        // ── Resolve @-bots to larkAppIds via the source chat's bot roster ──
        // p2p: 跳过成员表解析（DM 没有 bot roster，listChatBotMembers 会失败），
        // 参与者就是本 bot 自己；名字兜底走 botDisplayName（nameOf）。
        const sourceChatId = ds.chatId;
        const appIdToName = new Map<string, string>();
        const mentionedBotAppIds: string[] = [];
        if (sourceIsP2p) {
          mentionedBotAppIds.push(creatorAppId);
        } else {
          let members: Awaited<ReturnType<typeof listChatBotMembers>> = [];
          try {
            members = await listChatBotMembers(creatorAppId, sourceChatId);
          } catch (e: any) {
            logger.warn(`[${logTag}] /relay --create: failed to list source chat members: ${e?.message ?? e}`);
          }
          const memberByOpenId = new Map(members.map(m => [m.openId, m]));
          for (const m of members) {
            if (m.larkAppId && m.displayName) appIdToName.set(m.larkAppId, m.displayName);
          }
          const seenApp = new Set<string>();
          let unresolved: string | undefined;
          for (const bm of botMentions) {
            const mem = bm.openId ? memberByOpenId.get(bm.openId) : undefined;
            if (!mem || !mem.larkAppId) { unresolved = bm.name; break; }
            if (!seenApp.has(mem.larkAppId)) {
              seenApp.add(mem.larkAppId);
              mentionedBotAppIds.push(mem.larkAppId);
            }
          }
          if (unresolved) {
            logger.warn(`[${logTag}] /relay --create: unresolved bot "${unresolved}"`);
            await sessionReply(rootId, t('cmd.relay.resolve_failed', undefined, loc));
            break;
          }
        }

        // ── Group name extraction (mirror of /group) ───────────────────────
        let rawArgs = afterFlag;
        for (const m of mentions) {
          if (m.name) rawArgs = rawArgs.split(`@${m.name}`).join(' ');
        }
        const firstLine = rawArgs.split(/\r?\n/).map(s => s.trim()).find(Boolean) ?? '';
        const MAX_NAME = 50;
        let groupName: string;
        if (firstLine) {
          groupName = firstLine.length > MAX_NAME ? firstLine.slice(0, MAX_NAME) + '…' : firstLine;
        } else {
          const now = new Date();
          const ts = `${String(now.getMonth() + 1).padStart(2, '0')}/${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
          groupName = t('cmd.relay.empty_group_name', { ts }, loc);
        }

        // ── Create the new chat ────────────────────────────────────────────
        const nameOf = (id: string) => appIdToName.get(id) ?? botDisplayName(id);
        let newChatId: string;
        let inviteLink: string;
        try {
          const { createGroupWithBots } = await import('../services/group-creator.js');
          const result = await createGroupWithBots({
            creatorLarkAppId: creatorAppId,
            larkAppIds: mentionedBotAppIds,
            name: groupName,
            userOpenIds: [senderOpenId],
            transferOwnerTo: senderOpenId,
          });
          newChatId = result.chatId;
          const applink = chatAppLink(result.chatId, normalizeBrand(getBot(creatorAppId).config.brand));
          inviteLink = result.shareLink ?? applink;
        } catch (err: any) {
          logger.error(`[${logTag}] /relay --create: createGroup failed: ${err?.message ?? err}`);
          await sessionReply(rootId, t('cmd.relay.failed', { error: err?.message ?? String(err) }, loc));
          break;
        }

        // Snapshot the pre-transfer source anchor — peers locate their own
        // session by this value, and `transferSession()` will overwrite
        // `ds.session.rootMessageId` once it runs. Must capture BEFORE the
        // leader transfer call (caught in review).
        const sourceAnchor = ds.session.rootMessageId;

        // ── M1 deferred: post the announcement AFTER all transfers settle ──
        // Previous flow sent an optimistic "已接力" M1 before running any
        // transfer. When leader/peers later failed, that M1 was a lie — and
        // the --create path had no orphan-cleanup (picker path did).
        //
        // New flow: pass `newChatId` as a placeholder for targetRootMessageId
        // into transferSession. Chat-scope routing ignores rootMessageId
        // (worker-pool transferSession only stores it for audit/UX), so the
        // placeholder doesn't break routing. Once all outcomes are in, we
        // post the real M1 with success/failure breakdown, then patch the
        // leader's session.rootMessageId to that final M1 id. Peer sessions
        // keep newChatId as a cosmetic placeholder — fixing them would
        // require another round-trip; chat-scope doesn't actually care.
        const placeholderRootMessageId = newChatId;

        // Resolve friendly source-chat label for the M1 body — falls back to
        // raw chatId if Lark can't return a name. Mirrors picker-path
        // (card-handler.ts relay_confirm) so the message reads the same in
        // both UX entry points; p2p source has no chat name (chat.get often
        // fails/returns empty for DMs) — use the locale-aware 单聊 label
        // instead of leaking a raw oc_ id into the M1.
        const { getChatName } = await import('../im/lark/client.js');
        const sourceLabel = sourceIsP2p
          ? t('card.relay.type_p2p', undefined, loc)
          : (await getChatName(creatorAppId, sourceChatId).catch(() => null)) ?? sourceChatId;

        // ── Step 1: leader transfers its own session (if any) ───────────────
        // Empty-leader handling: daemon auto-creates a placeholder ds for any
        // DAEMON_COMMAND (worker:null + hasHistory:false). If the user typed
        // `/relay --create` in a chat where they never actually chatted with
        // the bot, ds IS that placeholder — there's no real session to
        // migrate. Pre-Codex-review we'd happily transferSession the empty
        // shell and report "已就绪：leader" as a lie. Now we detect this,
        // skip transferSession, mark leader as `no_session`, and close the
        // scratch so it doesn't linger as a ghost.
        //
        // The new chat is still created (createGroupWithBots already ran
        // above) — that itself is a valuable product outcome since the
        // mentioned bots were invited. Peers continue through their normal
        // path; the final M1 template adapts to "all_fresh" when no bot
        // actually had a session to bring along.
        const reportLines: string[] = [];
        const leaderName = nameOf(creatorAppId);
        const successBotNames: string[] = [];
        const failedBotNames: string[] = [];
        // Use the persisted-marker predicate, not runtime ds.hasHistory:
        // restoreActiveSessions sets hasHistory:true UNCONDITIONALLY on
        // restart (session-manager.ts:618), so a scratch that survives a
        // restart comes back with hasHistory:true and would defeat a
        // naive `!!ds.worker || ds.hasHistory` check. cliId / lastCliInput
        // are only written after a real worker started the CLI, so they
        // survive restart correctly.
        const { isRelayableRealSession } = await import('./worker-pool.js');
        let atRelayedDestination: (() => boolean) | undefined;
        let leaderRoutingNotice: string | undefined;
        const leaderHasRealSession = isRelayableRealSession(ds);
        if (leaderHasRealSession) {
          const { transferSession } = await import('./worker-pool.js');
          // Target chat was just built by createGroupWithBots — by
          // construction a regular group, chat-scope.
          const leaderResult = await transferSession(ds.session.sessionId, newChatId, placeholderRootMessageId, 'group', 'chat');
          if (!leaderResult.ok) {
            // Real session, real failure (worker busy / unsupported target
            // / tmux issue). Abort the entire --create flow — the new chat
            // exists but is empty of any migrated session; we don't post
            // an M1 because there's nothing to announce.
            reportLines.push(t('cmd.relay.report_leader_failed', { bot: leaderName, error: leaderResult.error }, loc));
            await sessionReply(rootId, t('cmd.relay.created', { name: groupName, link: inviteLink, report: reportLines.join('\n') }, loc));
            break;
          }
          reportLines.push(t('cmd.relay.report_leader_ok', { bot: leaderName }, loc));
          successBotNames.push(leaderName);
          // Anchor the destination guard to the revision THIS transfer
          // actually committed. A pre-call N+1 guess is wrong when the
          // transfer queues in withBotTurnMutation behind another mutation
          // whose commit advances the revision first; the returned token is
          // the commit identity, while re-reading the shared ds later could
          // already belong to a subsequent transfer.
          const committedRouteRevision = leaderResult.routeRevision;
          atRelayedDestination = () => ds.session.status === 'active' && ds.session.chatId === newChatId
            && (committedRouteRevision === undefined || ds.session.projectRouteRevision === committedRouteRevision)
            && activeSessions.get(activeSessionKey(ds)) === ds;
          // Confirm the saved policy even if this daemon has an older default.
          // A failed policy write cannot undo or invalidate the completed move.
          const pin = await pinCreatedRelayChatMode(creatorAppId, newChatId, atRelayedDestination).catch(err => {
            logger.warn(`[${logTag}] /relay --create: could not pin reply mode: ${String(err)}`);
            return undefined;
          });
          if (atRelayedDestination() && (!pin?.ok || pin.effective === 'new-topic')) {
            leaderRoutingNotice = t('cmd.relay.report_leader_reply_mode', { bot: leaderName }, loc);
            reportLines.push(leaderRoutingNotice);
          }
        } else {
          // Empty leader: no real session to migrate.
          reportLines.push(t('cmd.relay.report_leader_no_session', { bot: leaderName }, loc));
          failedBotNames.push(leaderName);
          // Close the daemon-command scratch so it doesn't linger as a
          // ghost active row at the source anchor (same hygiene that
          // transferSession's pre-flight applies to target-chat scratches).
          const { closeSession } = await import('./worker-pool.js');
          await closeSession(ds.session.sessionId).catch(err => {
            logger.warn(`[${logTag}] /relay --create: failed to close empty-leader scratch: ${err instanceof Error ? err.message : err}`);
          });
        }

        // ── Step 2: coordinate peer daemons (parallel) ─────────────────────
        const { findOnlineDaemon } = await import('../utils/daemon-discovery.js');
        const peerAppIds = mentionedBotAppIds.filter(id => id !== creatorAppId);
        const peerOutcomes = await Promise.all(peerAppIds.map(async (peerAppId) => {
          const botName = nameOf(peerAppId);
          const daemon = findOnlineDaemon(peerAppId);
          if (!daemon) return { peerAppId, botName, status: 'offline' as const };
          try {
            const ctrl = new AbortController();
            const tt = setTimeout(() => ctrl.abort(), 5000);
            const res = await fetchDaemonIpc(
              daemon.ipcPort,
              '/api/sessions/migrate-to-chat',
              {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  sourceAnchor,
                  targetChatId: newChatId,
                  targetRootMessageId: placeholderRootMessageId,
                  requesterLarkAppId: creatorAppId,
                  requestingUserOpenId: senderOpenId,
                  // union_id is cross-app stable within a tenant — peer
                  // compares against its own session.ownerUnionId rather
                  // than translating open_ids per bot. Optional for
                  // backward compat with daemons older than this commit.
                  requestingUserUnionId: senderUnionId,
                }),
                signal: ctrl.signal,
              },
            ).finally(() => clearTimeout(tt));
            const body = await res.json().catch(() => ({} as any));
            if (res.ok && body.ok) return { peerAppId, botName, status: 'ok' as const };
            if (body.error === 'no_session_at_anchor') return { peerAppId, botName, status: 'no_session' as const };
            if (body.error === 'not_session_owner') return { peerAppId, botName, status: 'not_owner' as const };
            if (body.error === 'worker_busy') return { peerAppId, botName, status: 'busy' as const };
            return { peerAppId, botName, status: 'failed' as const, error: body.error ?? `http_${res.status}` };
          } catch (err: any) {
            const reason = err?.name === 'AbortError' ? 'busy' : 'failed';
            return { peerAppId, botName, status: reason as 'busy' | 'failed', error: err?.message ?? String(err) };
          }
        }));

        // Bucket peer outcomes for the final M1 (success / failure) AND extend the
        // source-chat report with per-peer detail. Leader was already bucketed
        // above (real-success → successBotNames; real-fail or empty-leader →
        // failedBotNames), so we only iterate peers here.
        for (const r of peerOutcomes) {
          if (r.status === 'ok') {
            successBotNames.push(r.botName);
            reportLines.push(t('cmd.relay.report_peer_ok', { bot: r.botName }, loc));
          } else {
            failedBotNames.push(r.botName);
            switch (r.status) {
              case 'no_session': reportLines.push(t('cmd.relay.report_peer_no_session', { bot: r.botName },                             loc)); break;
              case 'not_owner':  reportLines.push(t('cmd.relay.report_peer_not_owner',  { bot: r.botName },                             loc)); break;
              case 'offline':    reportLines.push(t('cmd.relay.report_peer_offline',    { bot: r.botName },                             loc)); break;
              case 'busy':       reportLines.push(t('cmd.relay.report_peer_busy',       { bot: r.botName },                             loc)); break;
              case 'failed':     reportLines.push(t('cmd.relay.report_peer_failed',     { bot: r.botName, error: r.error ?? 'unknown' }, loc)); break;
            }
          }
        }

        // ── Step 3: post the real M1 with status breakdown ─────────────────
        // Three templates:
        //   - all_ok      : every bot migrated cleanly
        //   - partial     : some migrated, some didn't (failed list explains)
        //   - all_fresh   : nobody had a session to migrate (group's still
        //                   useful — bots were invited; user just @s to start)
        // Pass the raw text — sendMessage wraps `'text'` msgType bodies into
        // { text: content } itself.
        let finalM1Text: string;
        if (successBotNames.length === 0) {
          finalM1Text = t('cmd.relay.m1_final_all_fresh', { sourceChat: sourceLabel }, loc);
        } else if (failedBotNames.length === 0) {
          finalM1Text = t('cmd.relay.m1_final_all_ok', {
            sourceChat: sourceLabel,
            successBots: successBotNames.join('、'),
          }, loc);
        } else {
          finalM1Text = t('cmd.relay.m1_final_partial', {
            sourceChat: sourceLabel,
            successBots: successBotNames.join('、'),
            failedBots: failedBotNames.join('、'),
          }, loc);
        }
        if (leaderRoutingNotice) finalM1Text += `\n${leaderRoutingNotice}`;
        try {
          const finalM1Id = await sendMessage(creatorAppId, newChatId, finalM1Text, 'text');
          // Patch the leader's session.rootMessageId to the real M1 id, but
          // only if the leader was actually transferred — for the empty-
          // leader / all_fresh path, ds was either closed or never moved,
          // so we don't touch it (would write to a closed/stale record).
          if (atRelayedDestination?.()) {
            ds.session.rootMessageId = finalM1Id;
            sessionStore.updateSession(ds.session);
          }
        } catch (err: any) {
          // Non-fatal: transfers already succeeded. The source-chat report
          // (sessionReply below) is the user's authoritative status.
          logger.warn(`[${logTag}] /relay --create: final M1 send failed: ${err?.message ?? err}`);
        }

        await sessionReply(rootId, t('cmd.relay.created', { name: groupName, link: inviteLink, report: reportLines.join('\n') }, loc));
        logger.info(`[${logTag}] /relay --create completed: chat=${newChatId} leader=${creatorAppId} peers=[${peerAppIds.join(',')}]`);
        break;
      }

      case '/fork': {
        // Session fork (Bot 分身): non-destructive copy of a running session
        // into a SECOND independent session at a new anchor; source untouched.
        // `/fork <task>` hosts it in a new sibling topic of the same chat;
        // both topic groups and native topics inside regular groups are valid.
        // `/fork --create <name>` keeps the existing new-group destination.
        const argsLine = message.content.replace(/^\/fork\s*/i, '').trim();
        const forkAppId = larkAppId ?? ds?.larkAppId;
        if (!forkAppId) {
          await sessionReply(rootId, t('cmd.fork.no_bot', undefined, loc));
          break;
        }
        if (!ds) {
          await replyNoSession(replyHere, loc, 'cmd.fork.no_session');
          break;
        }
        const forkSenderOpenId = message.senderId;
        if (!forkSenderOpenId) {
          await sessionReply(rootId, t('cmd.fork.no_sender', undefined, loc));
          break;
        }
        // 会话发起人闸：默认只有发起人能 fork 自己的会话。**例外**：bot 的管理员
        // （canOperate / allowedUsers）可以 fork 本 bot 的任意会话——他们本来就能
        // /close /restart 掉这个会话，"能销毁却不能拷贝一份"没有安全意义；而 fork
        // 是非破坏性的（源会话不动，子会话另起 anchor），放开只增不减。
        // 非管理员仍限自己发起的会话，不因这条例外扩大。
        const forkByAdminOfOthers = !!ds.session.ownerOpenId
          && ds.session.ownerOpenId !== forkSenderOpenId;
        if (forkByAdminOfOthers && !canOperate(forkAppId, ds.chatId, forkSenderOpenId)) {
          await sessionReply(rootId, t('cmd.fork.not_owner', undefined, loc));
          break;
        }
        // 「真人管理员」fork 别人的会话时，子会话归**发起 fork 的管理员**，不继承源
        // owner：`/fork --create` 建的新群里只有管理员自己，把子会话记在一个不在群里
        // 的人名下会让 owner-only 回复、子会话上的 /fork /relay 全部指错人。
        //
        // **bot 发送方绝不能被盖成 owner**：canOperate 在开放模式（没配任何 allowlist）
        // 下是「任何人含 peer bot」全放行，单看闸会把 bot 放进这条分支。而全仓维护着
        // 「ownerOpenId 必须是真人」的不变量（见 daemon isForeignBotSender：bot 当 owner
        // ⟹ owner-only 回复每次都 @ 醒它 ⟹ 自触发/重入循环，还漏 owner-gated 界面）。
        // bot 判定要与 daemon isForeignBotSender 同口径，是两条腿的 OR：
        //   ① 飞书盖章的 senderType=app/bot；
        //   ② cross-ref 兜底——个别事件没盖 app/bot，但 open_id 已在 peer 互导表里
        //      （daemon 仍按 bot 把它路由进斜杠闸，缺这腿会漏）。
        // bot 走这里时不下发 childOwnerOpenId，子会话退回继承源 owner。闸本身不动——
        // 限制模式下非 operator 的 bot 仍被上面那条 canOperate 拒，不会因这里而漏进来。
        const forkSenderIsBot = message.senderType === 'app' || message.senderType === 'bot'
          || isKnownPeerBot(config.session.dataDir, forkAppId, forkSenderOpenId);
        const forkChildOwnerOpenId = forkByAdminOfOthers && !forkSenderIsBot
          ? forkSenderOpenId
          : undefined;
        // Front guards (fork needs a clean, real, idle source — same as relay).
        // Check shared-adopt BEFORE forkCapabilityError so shared Antigravity
        // sessions report adopt_not_forkable rather than unsupported_backend.
        if (isSharedAdoptSession(ds) && !ds.session.existingAppServerEndpoint) {
          await sessionReply(rootId, t('cmd.fork.adopt_not_forkable', undefined, loc));
          break;
        }
        // Capability gate — refuse non-forkable backends up front with a clear,
        // typed message (mirrors the design doc §4 refusal). Cheap check before
        // we create any group.
        const { forkCapabilityError } = await import('./worker-pool.js');
        const forkGateError = forkCapabilityError(ds);
        if (forkGateError === 'fork_scratch_unsupported') {
          await sessionReply(rootId, t('cmd.fork.scratch_unsupported', undefined, loc));
          break;
        }
        if (forkGateError) {
          const cliName = getCliDisplayName((ds.session.cliId ?? getBot(forkAppId).config.cliId ?? 'claude-code') as CliId);
          await sessionReply(rootId, t('cmd.fork.unsupported_backend', { cli: cliName }, loc));
          break;
        }
        if (ds.pendingRepo) {
          await sessionReply(rootId, t('cmd.fork.not_started_yet', undefined, loc));
          break;
        }
        // Real, resumable source session? A bare /fork scratch (worker:null, no
        // persisted CLI markers) is not forkable — most commonly this fires when
        // /fork was invoked at the group top-level while the session lives in a
        // 话题 (thread-scope). Refuse BEFORE creating any group.
        const { isRelayableRealSession: forkIsRealSession, isForkSourceBusy } = await import('./worker-pool.js');
        if (!forkIsRealSession(ds)) {
          await sessionReply(rootId, t('cmd.fork.no_source_here', undefined, loc));
          break;
        }
        const createsGroup = /^--create\b/i.test(argsLine);
        const fromSessionGroup = isAntigravitySessionGroupFork(ds, message);
        if (!createsGroup) {
          if (!argsLine) {
            await sessionReply(rootId, t('cmd.fork.subtopic_usage', undefined, loc));
            break;
          }
          const forkInPlaceIsP2p = ds.chatType === 'p2p';
          if (!forkInPlaceIsP2p && !fromSessionGroup
            && (ds.scope !== 'thread' || !ds.session.rootMessageId?.startsWith('om_'))) {
            await sessionReply(rootId, t('cmd.fork.subtopic_thread_only', undefined, loc));
            break;
          }
        }

        if (!createsGroup && fromSessionGroup && !isForkCommandTopicRoot(message)) {
          // A quoted top-level command is not a verified topic root. Do not
          // open an unreserved bot-owned anchor where early replies can win.
          await sessionReply(rootId, t('cmd.fork.session_group_topic_root', undefined, loc));
          break;
        }

        const replyTarget = !createsGroup && fromSessionGroup && isForkCommandTopicRoot(message)
          ? { mode: 'thread' as const, rootMessageId: message.messageId }
          : undefined;
        const expectedSourceCliSessionId = queuedFork?.nativeSessionId ?? ds.session.cliSessionId;
        const forkSourceSession = ds.session;
        const forkReply = (text: string) => replyTarget && queuedFork
          ? deps.sessionReply(rootId, text, 'text', forkAppId, message.messageId, { replyTarget })
          : sessionReply(rootId, text);
        const queueForIdle = async (attempt: number) => {
          // A close/replacement may finish while a fork attempt is in flight.
          // Never let that old operation enqueue itself into the successor.
          if (ds.session !== forkSourceSession || ds.session.status !== 'active'
            || deps.activeSessions.get(commandSessionKey(deps, rootId, forkAppId)) !== ds) return;
          const added = enqueueFork(ds, { rootId, message, deps, nativeSessionId: expectedSourceCliSessionId, attempt, replyTarget });
          if (!added || queuedFork) return;
          const text = t('cmd.fork.queued', undefined, loc);
          if (!replyTarget) {
            await sessionReply(rootId, text);
            return;
          }
          const uuid = createHash('sha256').update(`fork-waiting:${forkAppId}:${message.messageId}`).digest('hex').slice(0, 40);
          const card = createReplyCard([{ tag: 'markdown', content: text }]);
          await deps.sessionReply(rootId, JSON.stringify(card), 'interactive', forkAppId, message.messageId, { replyTarget, uuid });
        };
        if (isForkSourceBusy(ds)) {
          await queueForIdle(queuedFork?.attempt ?? 0);
          break;
        }

        if (!createsGroup) {
          const result = await startForkSubtopicSession(argsLine, ds, message, forkAppId, forkChildOwnerOpenId, {
            attempt: queuedFork?.attempt ?? 0, expectedSourceCliSessionId, recheckCommand: Boolean(queuedFork),
            revalidateReadOnly: deps.revalidateReadOnly,
          });
          if (!result.ok) {
            if (result.error === 'worker_busy' && !result.orphanTopic) {
              await queueForIdle((queuedFork?.attempt ?? 0) + 1);
              if (!queuedFork && !isForkSourceBusy(ds)) deps.resumeQueuedForks?.(ds);
              break;
            }
            if (result.error === 'source_withdrawn') break;
            const errKey = result.error === 'worker_busy' ? 'cmd.fork.mid_turn'
              : result.error === 'adopt_not_forkable' ? 'cmd.fork.adopt_not_forkable'
              : result.error === 'fork_unsupported_backend' ? 'cmd.fork.unsupported_backend'
              : result.error === 'fork_scratch_unsupported' ? 'cmd.fork.scratch_unsupported'
              : result.error === 'not_started_yet' ? 'cmd.fork.not_started_yet'
              : result.error === 'source_changed' ? 'cmd.fork.source_changed'
              : result.error === 'source_check_failed' ? 'cmd.fork.source_check_failed'
              : result.error === 'fork_source_unavailable' ? 'cmd.fork.fork_source_unavailable'
              : result.error === 'fork_source_turn_in_progress' ? 'cmd.fork.server_turn_in_progress'
              : undefined;
            if (errKey === 'cmd.fork.unsupported_backend') {
              const cliName = getCliDisplayName((ds.session.cliId ?? getBot(forkAppId).config.cliId ?? 'claude-code') as CliId);
              await forkReply(t(errKey, { cli: cliName }, loc));
            } else if (errKey) {
              await forkReply(t(errKey, undefined, loc));
            } else {
              await forkReply(t('cmd.fork.failed', { error: result.error }, loc));
            }
            if (result.orphanTopic) {
              await forkReply(t('cmd.fork.orphan_topic_left', undefined, loc));
            }
            break;
          }
          if (!fromSessionGroup) {
            await sessionReply(rootId, t('cmd.fork.subtopic_created', { link: result.link }, loc));
          }
          logger.info(`[${logTag}] /fork sub-topic completed: child=${result.childSessionId.substring(0, 8)} anchor=${result.anchorId.substring(0, 12)} (source ${ds.session.sessionId.substring(0, 8)} untouched)`);
          break;
        }

        // ── /fork --create <群名> @bot ──────────────────────────────────────
        const afterFlag = argsLine.replace(/^--create\s*/i, '').trim();

        // Resolve the bot to invite into the new group. Fork copies THIS
        // session's transcript, so the child MUST run the same bot as the
        // source — i.e. the invited bot is always this bot. Therefore:
        //   • no @mention → default to the current bot (the common "fork myself
        //     to a new group" case — no need to @ the bot you're already talking to);
        //   • an explicit @mention → must resolve to THIS bot, else refuse.
        const forkSourceIsP2p = ds.chatType === 'p2p';
        const targetBotAppId = forkAppId;
        if (!forkSourceIsP2p) {
          const forkMentions = message.mentions ?? [];
          const knownBotNames = globalKnownBotNames();
          const forkBotMentions = forkMentions.filter(m => m.name && knownBotNames.has(m.name.toLowerCase()));
          // Only validate WHEN the user explicitly @'d a bot. An explicit
          // mention that resolves to a DIFFERENT bot is a real error (fork can't
          // hand this session's transcript to another CLI). No mention → just
          // use the current bot.
          if (forkBotMentions.length > 0) {
            const firstBot = forkBotMentions[0];
            const myOpenId = getBotOpenId(forkAppId);
            const myName = getBot(forkAppId).botName?.toLowerCase();
            const mentionIsThisBot =
              (!!myOpenId && firstBot.openId === myOpenId) ||
              (!myOpenId && !!myName && firstBot.name?.toLowerCase() === myName);
            if (!mentionIsThisBot) {
              await sessionReply(rootId, t('cmd.fork.wrong_bot', undefined, loc));
              break;
            }
          }
        }

        // Group name = first non-empty line after --create (mention text stripped).
        let forkRawArgs = afterFlag;
        for (const m of (message.mentions ?? [])) {
          if (m.name) forkRawArgs = forkRawArgs.split(`@${m.name}`).join(' ');
        }
        const forkFirstLine = forkRawArgs.split(/\r?\n/).map(s => s.trim()).find(Boolean) ?? '';
        const FORK_MAX_NAME = 50;
        let forkGroupName: string;
        if (forkFirstLine) {
          forkGroupName = forkFirstLine.length > FORK_MAX_NAME ? forkFirstLine.slice(0, FORK_MAX_NAME) + '…' : forkFirstLine;
        } else {
          const src = ds.session.title || ds.session.sessionId.substring(0, 8);
          forkGroupName = `🔱 ${src}`.slice(0, FORK_MAX_NAME);
        }

        // Create the new chat (single bot + the invoking user).
        let forkChatId: string | undefined;
        let forkInviteLink: string;
        try {
          const { createGroupWithBots } = await import('../services/group-creator.js');
          const result = await createGroupWithBots({
            creatorLarkAppId: forkAppId,
            larkAppIds: [targetBotAppId],
            name: forkGroupName,
            userOpenIds: [forkSenderOpenId],
            transferOwnerTo: forkSenderOpenId,
            onChatCreated: chatId => { forkChatId = chatId; },
          });
          forkChatId = result.chatId;
          const applink = chatAppLink(result.chatId, normalizeBrand(getBot(forkAppId).config.brand));
          forkInviteLink = result.shareLink ?? applink;
        } catch (err: any) {
          logger.error(`[${logTag}] /fork --create: createGroup failed: ${err?.message ?? err}`);
          if (forkChatId) {
            const link = chatAppLink(forkChatId, normalizeBrand(getBot(forkAppId).config.brand));
            const cleanup = await cleanupFailedForkGroup(forkAppId, forkChatId, false, activeSessions);
            if (cleanup !== 'disbanded') {
              const key = cleanup === 'empty' ? 'cmd.fork.orphan_group_left' : 'cmd.fork.new_group_unverified';
              await sessionReply(rootId, t(key, { name: forkGroupName, link }, loc));
              break;
            }
          }
          await sessionReply(rootId, t('cmd.fork.failed', { error: err?.message ?? String(err) }, loc));
          break;
        }

        // 分身登记在新群 chatId 上（chat-scope），而 new-topic 下顶层消息按 thread/messageId
        // 路由，永远命不中它。只给这个新群写群级 chat-topic 覆盖（不动 Bot 默认）：顶层
        // 平铺命中分身，群内原生话题仍各自独立。必须在 forkSession 登记之前写入。
        let forkReplyModePinned = false;
        if (resolveRegularGroupMode(forkAppId, forkChatId) === 'new-topic') {
          try {
            const pin = await setChatReplyMode(forkAppId, forkChatId, 'chat-topic');
            forkReplyModePinned = pin.ok;
            if (!pin.ok) logger.warn(`[${logTag}] /fork --create: pin chat-topic on ${forkChatId} failed: ${pin.reason}`);
          } catch (err: any) {
            logger.warn(`[${logTag}] /fork --create: pin chat-topic on ${forkChatId} threw: ${err?.message ?? err}`);
          }
        }

        // Fork the session into the new chat (chat-scope, group). The new chat
        // is empty by construction, so no target-anchor conflict. Source is
        // never touched.
        const { forkSession } = await import('./worker-pool.js');
        // forkTaskText = the group name (the human-readable intent for this
        // fork), so /forklist can label the child row instead of falling back to
        // the raw session title.
        const forkResult = await forkSession(ds.session.sessionId, forkChatId, forkChatId, 'group', 'chat', {
          forkTaskText: forkGroupName,
          childOwnerOpenId: forkChildOwnerOpenId,
          expectedSourceCliSessionId,
          revalidateReadOnly: deps.revalidateReadOnly,
          ...(queuedFork ? { checkSourceMessage: () => checkForkSourceMessage(forkAppId, message.messageId) } : {}),
        }).catch((error: unknown) => {
          logger.warn(`[${logTag}] /fork --create: fork into ${forkChatId} threw: ${String(error)}`);
          return { ok: false as const, error: 'fork_unconfirmed' };
        });
        if (!forkResult.ok) {
          const cleanup = await cleanupFailedForkGroup(forkAppId, forkChatId, forkReplyModePinned, activeSessions);
          if (cleanup === 'unverified') {
            await sessionReply(rootId, t('cmd.fork.new_group_unverified', { name: forkGroupName, link: forkInviteLink }, loc));
            break;
          }
          const orphanCleaned = cleanup === 'disbanded';
          if (forkResult.error === 'worker_busy' && orphanCleaned) {
            await queueForIdle((queuedFork?.attempt ?? 0) + 1);
            if (!queuedFork && !isForkSourceBusy(ds)) deps.resumeQueuedForks?.(ds);
            break;
          }
          if (forkResult.error === 'source_withdrawn' && orphanCleaned) break;
          const errKey = forkResult.error === 'fork_unconfirmed' ? 'cmd.fork.create_interrupted'
            : forkResult.error === 'worker_busy' ? 'cmd.fork.mid_turn'
            : forkResult.error === 'adopt_not_forkable' ? 'cmd.fork.adopt_not_forkable'
            : forkResult.error === 'fork_unsupported_backend' ? 'cmd.fork.unsupported_backend'
            : forkResult.error === 'fork_scratch_unsupported' ? 'cmd.fork.scratch_unsupported'
            : forkResult.error === 'not_started_yet' ? 'cmd.fork.not_started_yet'
            : forkResult.error === 'source_changed' ? 'cmd.fork.source_changed'
            : forkResult.error === 'source_check_failed' ? 'cmd.fork.source_check_failed'
            : forkResult.error === 'fork_source_unavailable' ? 'cmd.fork.fork_source_unavailable'
            : forkResult.error === 'fork_source_turn_in_progress' ? 'cmd.fork.server_turn_in_progress'
            : undefined;
          if (errKey === 'cmd.fork.unsupported_backend') {
            const cliName = getCliDisplayName((ds.session.cliId ?? getBot(forkAppId).config.cliId ?? 'claude-code') as CliId);
            await sessionReply(rootId, t(errKey, { cli: cliName }, loc));
          } else if (errKey) {
            await sessionReply(rootId, t(errKey, undefined, loc));
          } else {
            await sessionReply(rootId, t('cmd.fork.failed', { error: forkResult.error }, loc));
          }
          if (!orphanCleaned) {
            await sessionReply(rootId, t('cmd.fork.orphan_group_left', { name: forkGroupName, link: forkInviteLink }, loc));
          }
          logger.warn(`[${logTag}] /fork --create: forkSession failed (${forkResult.error}); new chat ${forkChatId} ${orphanCleaned ? 'disbanded' : 'LEFT (disband failed)'}`);
          break;
        }

        // Persist the child on the SOURCE session's lineage BEFORE any
        // user-visible send. The sub-topic fork path also records lineage; the
        // --create (new-group) path historically skipped it entirely, leaving
        // forkChildSessionIds permanently empty and /forklist always reporting
        // "no forks".
        //
        // Ordering is load-bearing: the "created" notice below is a reply to the
        // parent session's root message, i.e. the SAME message whose expiry
        // (HTTP 400) this PR's other fix addresses. If that reply threw while it
        // still ran first, control would unwind to handleCommand's outer catch
        // (log-only) and the lineage write would be skipped — so in the very
        // "root expired" scenario this change targets, /forklist would stay
        // empty. Writing lineage first makes it independent of the notify path;
        // the notice and panel refresh are best-effort afterwards.
        if (!ds.session.forkChildSessionIds?.includes(forkResult.childSessionId)) {
          ds.session.forkChildSessionIds = [
            ...(ds.session.forkChildSessionIds ?? []),
            forkResult.childSessionId,
          ];
          try {
            sessionStore.updateSession(ds.session);
          } catch (err) {
            logger.warn(
              `[${logTag}] /fork --create parent lineage update failed: `
              + `${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
        logger.info(`[${logTag}] /fork --create completed: chat=${forkChatId} child=${forkResult.childSessionId.substring(0, 8)} bot=${targetBotAppId} (source ${ds.session.sessionId.substring(0, 8)} untouched)`);
        // User-visible notice + panel refresh: best-effort, AFTER lineage is
        // durable. A failure here (e.g. the root-message 400) must not undo the
        // lineage write, so swallow locally instead of letting it reach the
        // outer catch.
        try {
          await sessionReply(rootId, t('cmd.fork.created', { name: forkGroupName, link: forkInviteLink }, loc));
        } catch (err) {
          logger.warn(
            `[${logTag}] /fork --create created-notice send failed: `
            + `${err instanceof Error ? err.message : String(err)}`,
          );
        }
        try {
          await upsertForkPanelCard(ds, loc, { preferredReplyToMessageId: message.messageId, dmTopicRootId: invocationThreadRoot(deps) });
        } catch (err) {
          logger.warn(
            `[${logTag}] /fork --create panel refresh failed: `
            + `${err instanceof Error ? err.message : String(err)}`,
          );
        }
        break;
      }

      case '/forklist': {
        if (!ds) {
          await replyNoSession(replyHere, loc, 'cmd.fork.no_session');
          break;
        }
        await upsertForkPanelCard(ds, loc, { allowEmpty: true, preferredReplyToMessageId: message.messageId, dmTopicRootId: invocationThreadRoot(deps) });
        break;
      }

      // 前置特判已派发 /card。case 是 schema↔switch 对齐守卫的锚点，两条入口都不可达。
      case '/card': {
        // Existing-session path. New topics route /card via handleCardCommand at
        // the router (so no phantom session is created). off/on work without a
        // live worker; show/bare summons a card.
        const appId = ds?.larkAppId ?? larkAppId;
        const cardChatId = ds?.chatId;
        if (!appId || !cardChatId) {
          await replyNoSession(replyHere, loc);
          break;
        }
        await handleCardCommand(rootId, appId, cardChatId, message.senderId, message.content, deps);
        break;
      }

      // 前置特判已派发 /cot。case 是 schema↔switch 对齐守卫的锚点，两条入口都不可达。
      case '/cot': {
        // Existing-session path. New topics route /cot via handleCotCommand at
        // the router (so no phantom session is created). All subcommands work
        // without a live worker — they only touch per-chat config.
        const appId = ds?.larkAppId ?? larkAppId;
        const cotChatId = ds?.chatId;
        if (!appId || !cotChatId) {
          await replyNoSession(replyHere, loc);
          break;
        }
        await handleCotCommand(rootId, appId, cotChatId, message.senderId, message.content, deps);
        break;
      }

      // ─── /quote：把本群另一个话题读进当前会话 ──────────────────────────
      //
      // 补的是飞书本身的缺口：飞书的「引用」只能引单条消息，没有「引用整个话题」
      // 的入口，所以用户想让 bot 看隔壁话题聊了什么时，无从指认。/quote 弹一张
      // 本群话题的选择卡，点一个就把那个话题的聊天记录读进当前会话。
      //
      // 能读到哪些话题，完全由「本 bot 在不在这个群」决定——话题里有没有 bot、
      // 是不是别的 bot 的话题都无所谓，因为读的是群容器，不是会话。群外的话题
      // 飞书自己会用 230002 拒掉，不需要在这里再造一层权限模型。
      case '/quote': {
        const appId = ds?.larkAppId ?? larkAppId;
        const chatId = ds?.chatId;
        if (!appId || !chatId) {
          await sessionReply(rootId, t('cmd.quote.no_chat', undefined, loc));
          break;
        }
        const operatorOpenId = message.senderId;
        if (!operatorOpenId) {
          await sessionReply(rootId, t('cmd.relay.no_sender', undefined, loc));
          break;
        }
        // 跟在命令后面的文字是「读完顺手做的事」（一轮模式）。它不进卡片
        // payload——飞书对 action value 有大小限制，指令长了要么撑爆卡片要么
        // 被悄悄截断，而被截断的指令比没有指令更危险。这里只把它寄存在 daemon
        // 里，卡片带一个短 token。
        const followUpText = message.content.replace(/^\/quote\s*/i, '').trim();
        const { collectQuoteTopics, stashQuoteFollowUp } = await import('../services/quote-topic-picker.js');
        // 排除「当前所在话题」——把自己引进自己只会让上下文重复一遍。
        // 两个 id 都要给：真话题按 thread_id（omt_）分桶，普通群回复链按根消息
        // id（om_）分桶，而会话只记了 rootMessageId。只给后者的话，真话题永远
        // 排不掉——它的桶键根本不是这个 id。chat-scope 会话不属于任何话题，两个
        // 都是空。
        const currentContainerIds = ds?.session.scope === 'chat'
          ? []
          : [ds?.session.rootMessageId, message.threadId];
        let topics;
        try {
          topics = await collectQuoteTopics(appId, chatId, currentContainerIds);
        } catch (err) {
          logger.warn(`[${logTag}] /quote topic scan failed: ${err instanceof Error ? err.message : err}`);
          await sessionReply(rootId, t('card.quote.toast_failed', { error: err instanceof Error ? err.message : String(err) }, loc));
          break;
        }
        const followUpToken = followUpText
          ? stashQuoteFollowUp(followUpText, {
              larkAppId: appId,
              sessionId: ds?.session.sessionId,
              invokerOpenId: operatorOpenId,
            })
          : '';
        const { buildQuotePickerCard } = await import('../im/lark/card-builder.js');
        const card = buildQuotePickerCard(
          topics, chatId, rootId, operatorOpenId, loc, undefined, followUpToken, 'public',
          currentContainerIds.filter(Boolean).join(','),
          ds?.session.sessionId,
        );
        // 回在用户敲 /quote 的地方，而不是 sessionReply 决定的落点。chat-scope
        // 群里 sessionReply 会把卡片发到群顶层（或当前 turn 的话题），都可能不是
        // 用户发命令的位置——/relay 为同一问题自建了 replyAtInvocation（见该分支
        // 注释里的线上反馈）。这里用引用回复钉在命令消息上：卡片上的按钮回调靠
        // value 里的 chat_id/root_id 定位，与消息落点无关，所以钉住是安全的。
        try {
          const { replyMessage } = await import('../im/lark/client.js');
          await replyMessage(appId, message.messageId, card, 'interactive', /*replyInThread*/ false);
        } catch (err) {
          // 命令消息被撤回等情况下 reply 会失败——回落到 sessionReply，宁可落点
          // 不理想也要把卡片发出去。
          logger.warn(`[${logTag}] /quote reply-at-invocation failed (${err instanceof Error ? err.message : err}); falling back to sessionReply`);
          await sessionReply(rootId, card, 'interactive');
        }
        break;
      }

      // 前置特判已派发 /term。case 是 schema↔switch 对齐守卫的锚点，两条入口都不可达。
      case '/term': {
        // Existing-session path. New topics route /term via handleTermLinkCommand
        // at the router (daemon.ts) so no phantom worker=null session is created.
        const appId = ds?.larkAppId ?? larkAppId;
        if (!appId) {
          await replyNoSession(replyHere, loc);
          break;
        }
        await handleTermLinkCommand(rootId, appId, ds?.chatId ?? '', message.senderId, message.content, deps);
        break;
      }

      case '/list-slash-command':
      case '/slash': {
        // 列出本 bot 当前可用的 slash 命令，分四段：
        //   ① botmux 固定放行的透传白名单（PASSTHROUGH_COMMANDS）
        //   ② 当前 CLI adapter 默认透传命令（defaultPassthroughCommands）
        //   ③ 用户在 bots.json 自定义配置的额外透传命令（customPassthroughCommands）
        //   ④ 文件系统自动发现的 CLI 自定义命令 / skill / 插件
        // MCP 的 /mcp__<server>__<prompt> 需运行时握手才能枚举，这里仅按 .mcp.json 提示 server 名。
        // 展示口径必须与 resolvePassthroughCommands 的实际路由一致：既有会话按其
        // 冻结的 CLI（session.cliId）解析，不偷读当前 bot 配置——否则切换默认 CLI 后
        // 清单会与真正生效的透传集合漂移（Codex App 会话展示伪 passthrough，或旧交互
        // 式会话丢掉 adapter-scoped 命令）。
        const botCfg = ds
          ? getBot(ds.larkAppId).config
          : (larkAppId ? getBot(larkAppId).config : getAllBots()[0]?.config);
        const effectiveCliId = (ds?.session.cliLaunchSnapshot?.cliId ?? ds?.session.cliId ?? botCfg?.cliId ?? 'claude-code') as CliId;
        const cliName = ds
          ? sessionCliDisplayName(ds)
          : configuredRuntimeDisplayName(botCfg?.cliRuntime) ?? getCliDisplayName(effectiveCliId);
        const workingDir = getSessionWorkingDir(ds);
        // CLIs without a raw input surface route everything through their
        // structured/service turn lane, so mirror resolvePassthroughCommands's
        // early empty return here and skip filesystem discovery (the runner
        // protocols reject raw input; ebsd requires its service-user envelope).
        const noPassthrough = cliHasNoRawPassthroughSurface(effectiveCliId);
        const narrowFramed = noPassthrough ? narrowFramedPassthroughCommands(effectiveCliId) : [];
        // Transport must match the live session's frozen spawn env (then the bot
        // config): an Antigravity ACP session has no TUI modal lists to show.
        const listTransport = effectiveCliId === 'antigravity'
          ? guardTransportFromEnv(ds?.initConfig?.env ?? botCfg?.env)
          : effectiveCliId === 'doubao'
            ? guardDoubaoTransportFromEnv(ds?.initConfig?.env ?? botCfg?.env)
            : undefined;
        const adapterExcluded = noPassthrough ? new Set<string>() : new Set(resolveAdapterExcludedPassthroughCommands(larkAppId, effectiveCliId, listTransport));
        const botDisabled = noPassthrough && narrowFramed.length === 0
          ? new Set<string>()
          : resolveBotDisabledPassthroughCommands(larkAppId);
        const builtin = noPassthrough
          ? narrowFramed.filter(c => !botDisabled.has(c))
          : [...PASSTHROUGH_COMMANDS].filter(c => !adapterExcluded.has(c) && !botDisabled.has(c));
        const adapterDefaults = noPassthrough
          ? []
          : resolveAdapterDefaultPassthroughCommands(larkAppId, effectiveCliId, listTransport).filter(c => !adapterExcluded.has(c) && !botDisabled.has(c));
        // 只展示「实际生效」的 custom 命令：用与 resolvePassthroughCommands 同一套
        // normalize 过滤掉手写 bots.json 里遮蔽 daemon 命令 / 非法 / 被 disabled 覆盖的项
        // （parser 出于兼容会保留它们，但路由会丢弃），避免 `/status` 之类被展示成可用却走 daemon。
        // Codex App 无透传面，custom 也不生效 → 与路由一致清空。
        const custom = noPassthrough ? [] : [...new Set(
          (botCfg?.customPassthroughCommands ?? [])
            .map(normalizePassthroughCommand)
            .filter((c): c is string => !!c && !botDisabled.has(c)),
        )];
        const disabled = noPassthrough
          ? narrowFramed.filter(c => botDisabled.has(c))
          : [...botDisabled];
        const excluded = noPassthrough ? [] : [...adapterExcluded].filter(c => !custom.includes(c) && !botDisabled.has(c));
        // 文件发现按有效会话 CLI 解析；跨 CLI（冻结 ≠ 当前配置）时不套用当前配置的
        // cliPathOverride（它属于另一个 CLI）。Codex App 直接跳过发现。
        const adapterPathOverride = effectiveCliId === botCfg?.cliId ? botCfg?.cliPathOverride : undefined;
        // Skill/command discovery must read the same frozen/configured profile
        // root as the launch and recovery paths; otherwise a per-Bot Codex Home
        // (or Claude config dir) lists the default account's commands.
        const adapterConfigDir = resolveSessionCliConfigDir({
          cliId: effectiveCliId,
          agentFrozen: ds?.session.agentFrozen,
          sessionCliConfigDir: ds?.session.cliConfigDir,
          codexProfileHome: ds?.session.codexProfileHome,
          botCliConfigDir: botCfg?.cliConfigDir,
          adoptedFrom: ds?.session.adoptedFrom,
          cliLaunchSnapshot: ds?.session.cliLaunchSnapshot,
          cliInstanceBinding: ds?.session.cliInstanceBinding,
        });
        let cliAdapter;
        if (!noPassthrough) {
          try {
            cliAdapter = createCliAdapterSync(
              effectiveCliId,
              adapterPathOverride,
              {
                ...(adapterConfigDir ? { configDir: adapterConfigDir } : {}),
                ...(effectiveCliId === 'antigravity' && listTransport ? { antigravityTransport: listTransport } : {}),
                ...(effectiveCliId === 'doubao' && listTransport ? { doubaoTransport: listTransport } : {}),
              },
            );
          } catch (err) {
            logger.warn(`[${logTag}] /list-slash-command could not create adapter for ${effectiveCliId}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        const discoverySupported = supportsFilesystemCommandDiscovery(cliAdapter);
        const discovered = cliAdapter && discoverySupported
          ? discoverSlashCommandsForAdapter(workingDir, cliAdapter)
          : [];
        const mcpServers = listMcpServerNames(workingDir);

        const delegatedCommands = [...sessionDelegatedSlashCommands(botCfg, ds, config.daemon.backendType)];
        const card = buildSlashListCard(
          { delegatedCommands, cliName, builtin, adapterDefaults, custom, disabled, excluded, discovered, workingDir, mcpServers, discoverySupported },
          loc,
        );
        await sessionReply(rootId, card, 'interactive');
        logger.info(`[${logTag}] /list-slash-command builtin=${builtin.length} custom=${custom.length} discovered=${discovered.length}`);
        break;
      }

      case '/help': {
        const helpAppId = ds?.larkAppId ?? larkAppId;
        const botCfg = ds ? getBot(ds.larkAppId).config : (helpAppId ? getBot(helpAppId).config : getAllBots()[0]?.config);
        const cliName = ds
          ? sessionCliDisplayName(ds)
          : configuredRuntimeDisplayName(botCfg?.cliRuntime)
            ?? getCliDisplayName(botCfg?.cliId ?? 'claude-code');
        const helpCliIdForPassthrough = ds?.session.cliLaunchSnapshot?.cliId ?? ds?.session.cliId;
        const helpTransport = helpCliIdForPassthrough === 'antigravity'
          ? guardTransportFromEnv(ds?.initConfig?.env ?? botCfg?.env)
          : helpCliIdForPassthrough === 'doubao'
            ? guardDoubaoTransportFromEnv(ds?.initConfig?.env ?? botCfg?.env)
            : undefined;
        const passthroughCommands = [...resolvePassthroughCommands(helpAppId, helpCliIdForPassthrough, true, helpTransport)];
        const delegatedCommands = sessionDelegatedSlashCommands(botCfg, ds, config.daemon.backendType);
        const helpCliId = ds?.session.cliLaunchSnapshot?.cliId ?? ds?.session.cliId ?? botCfg?.cliId ?? '';
        const help = [
          t('help.heading_session', undefined, loc),
          ...(helpCliId === 'atomcode'
            ? [t('cmd.effort.atomcode_usage', undefined, loc)]
            : helpCliId === 'onlyloops' ? [t('cmd.onlyloops.reset_usage', undefined, loc), t('cmd.onlyloops.model_usage', undefined, loc), t('cmd.effort.onlyloops_usage', undefined, loc)]
            : helpCliId === 'qodercli'
              ? [t('cmd.effort.qoder_usage', undefined, loc), t('cmd.mode.qoder_usage', undefined, loc)]
              : helpCliId === 'codex-app'
                ? [t('cmd.effort.usage', undefined, loc), t('help.codex_app_btw', undefined, loc)]
                : helpCliId === 'codex'
                  ? [t('cmd.effort.usage', undefined, loc)] : []),
          t('help.close', { cliName }, loc),
          t('help.dismiss', undefined, loc),
          t('help.cleanup_wt', undefined, loc),
          t('help.lane', undefined, loc),
          t('help.stop', { cliName }, loc),
          t('help.restart', { cliName }, loc),
          t('help.topic', undefined, loc),
          t('help.cd', { cliName }, loc),
          t('help.repo_list', undefined, loc),
          t('help.repo_n', undefined, loc),
          t('help.repo_path', undefined, loc),
          t('help.repo_wt', undefined, loc),
          t('help.rename', undefined, loc),
          t('help.status', undefined, loc),
          t('help.models', undefined, loc),
          t('help.modelpin', undefined, loc),
          t('help.tag', undefined, loc),
          t('help.retry', undefined, loc),
          t('help.rewind', undefined, loc),
          t('help.idlecompact', undefined, loc),
          t('help.queue', undefined, loc),
          t('help.card', undefined, loc),
          t('help.cot', undefined, loc),
          t('help.term', undefined, loc),
          t('help.tabs', undefined, loc),
          t('help.quote', undefined, loc),
          t('help.sessions', undefined, loc),
          t('help.connections', undefined, loc),
          t('help.dashboard', undefined, loc),
          t('help.dash', undefined, loc),
          t('help.issue', undefined, loc),
          t('help.insight', undefined, loc),
          t('help.subscribe_doc', undefined, loc),
          t('help.watch_comment', undefined, loc),
          t('help.vc', undefined, loc),
          t('help.summary', undefined, loc),
          '',
          t('help.heading_passthrough', { cliName }, loc),
          // 展示当前 bot 实际生效的透传集合：固定白名单 + adapter 默认 + 有效自定义项。
          passthroughCommands.join(' '),
          '',
          t('help.heading_schedule', undefined, loc),
          t('help.schedule_create', undefined, loc),
          t('help.schedule_list', undefined, loc),
          t('help.schedule_remove', undefined, loc),
          t('help.schedule_toggle', undefined, loc),
          t('help.schedule_run', undefined, loc),
          '',
          t('help.schedule_formats', undefined, loc),
          '',
          t('help.heading_adopt', undefined, loc),
          ...(delegatedCommands.has('/adopt')
            ? [t('help.remote_runner_adopt', undefined, loc)]
            : [t('help.adopt', undefined, loc), t('help.adopt_pane', undefined, loc), t('help.adopt_orca', undefined, loc)]),
          t('help.resume', { cliName }, loc),
          t(delegatedCommands.has('/detach') ? 'help.remote_runner_detach' : 'help.detach', undefined, loc),
          '',
          t('help.heading_collab', undefined, loc),
          t('help.introduce', undefined, loc),
          t('help.relay', undefined, loc),
          t('help.relay_create', undefined, loc),
          t('help.fork', undefined, loc),
          t('help.forklist', undefined, loc),
          '',
          t('help.heading_login', undefined, loc),
          t('help.login', undefined, loc),
          t('help.login_status', undefined, loc),
          t('help.logout', undefined, loc),
          t('help.pair', undefined, loc),
          // Workflow help section — omitted when the machine-wide workflow
          // switch is off, so `/help` never advertises a disabled feature.
          ...(isWorkflowFeatureEnabled()
            ? [
              '',
              t('help.heading_workflow', undefined, loc),
              t('help.workflow_run', undefined, loc),
              t('help.workflow_cancel', undefined, loc),
            ]
            : []),
          '',
          t('help.heading_role', undefined, loc),
          t('help.role_show', undefined, loc),
          t('help.role_set', undefined, loc),
          t('help.role_team', undefined, loc),
          t('help.role_cap', undefined, loc),
          t('help.role_profile', undefined, loc),
          '',
          t('help.heading_oncall', undefined, loc),
          t('help.oncall_bind', undefined, loc),
          t('help.oncall_unbind', undefined, loc),
          t('help.oncall_status', undefined, loc),
          '',
          t('help.heading_grant', undefined, loc),
          t('help.grant', undefined, loc),
          t('help.revoke', undefined, loc),
          t('help.vc_auth', undefined, loc),
          t('help.invite', undefined, loc),
          '',
          t('help.heading_config', undefined, loc),
          t('help.config_get', undefined, loc),
          t('help.config_set', undefined, loc),
          t('help.skills', undefined, loc),
          t('help.reply_mode', undefined, loc),
          '',
          t('help.heading_group', undefined, loc),
          t('help.group', undefined, loc),
          t('help.project', undefined, loc),
          t('help.context_sharing', undefined, loc),
          '',
          t('help.list_slash', undefined, loc),
          t('help.help', undefined, loc),
          ...renderPluginCommandHelp(helpAppId, loc),
        ];
        await sessionReply(rootId, help.join('\n'));
        break;
      }
    }
  } catch (err: any) {
    logger.error(`[${logTag}] Command ${cmd} error: ${err?.message ?? err}`);
    if (!replyAttemptFailed) {
      try {
        await deps.sessionReply(rootId, t('cmd.internal_error', { cmd }, loc), undefined, larkAppId, message.messageId);
      } catch (replyErr: any) {
        logger.debug(`[${logTag}] Command ${cmd} error reply failed: ${replyErr?.message ?? replyErr}`);
      }
    }
  }
}

async function handleCodexAppAdoptCommand(
  args: string,
  rootId: string,
  ds: DaemonSession,
  deps: CommandHandlerDeps,
  senderId: string | undefined,
  larkAppId?: string,
): Promise<void> {
  const sessionReply = (rid: string, content: string, msgType?: string) =>
    deps.sessionReply(rid, content, msgType, larkAppId);
  const loc: Locale = localeForBot(ds.larkAppId ?? larkAppId);
  const botCfg = getBot(ds.larkAppId).config;
  const sourceSession = ds.session;
  const sourceActiveKey = activeSessionKey(ds);

  const byName = /\s/u.test(args);
  const query = byName ? parseNamedAdopt(args) : undefined;
  if (byName && !query) {
    await sessionReply(rootId, t('cmd.codex_app_adopt.invalid_project', undefined, loc));
    return;
  }

  // The same Session object survives a Codex thread switch while pages are loading.
  const expectedRouteRevision = query ? (sourceSession.projectRouteRevision ?? 0) : undefined;
  let threads: CodexAppThreadSummary[];
  try {
    threads = await listCodexAppThreads({
      codexBin: botCfg.cliPathOverride,
      cwd: getSessionWorkingDir(ds),
      ...(query ? { projectCwd: query.cwd, limit: 100 } : { limit: 50 }),
    });
  } catch (err: any) {
    await sessionReply(rootId, t('cmd.codex_app_adopt.list_failed', { error: err?.message ?? String(err) }, loc));
    return;
  }
  if (
    ds.session !== sourceSession
    || ds.session.status !== 'active'
    || activeSessionKey(ds) !== sourceActiveKey
    || deps.activeSessions.get(sourceActiveKey) !== ds
    || isSessionTransferring(ds)
  ) {
    await replyTransferInProgress((content) => sessionReply(rootId, content), loc);
    return;
  }

  if (expectedRouteRevision !== undefined && (sourceSession.projectRouteRevision ?? 0) !== expectedRouteRevision) {
    await sessionReply(rootId, t('cmd.codex_app_adopt.expired', undefined, loc));
    return;
  }
  if (query) threads = matchNamedThreads(query, threads);
  if (threads.length === 0) {
    await sessionReply(rootId, t(query ? 'cmd.codex_app_adopt.no_match' : 'cmd.codex_app_adopt.no_threads', undefined, loc));
    return;
  }

  if (query && threads.length > 1) {
    if (threads.length > 50) {
      await sessionReply(rootId, t('cmd.codex_app_adopt.narrow_search', undefined, loc));
      return;
    }
    if (!senderId) return;
    const pickerId = rememberNamedPicker(sourceSession, senderId, query, threads);
    const card = buildCodexAppThreadSelectCard(threads, rootId, loc, { pickerId, project: query.project }, ds.session.sessionId);
    await sessionReply(rootId, card, 'interactive');
    return;
  }
  if (args) {
    const target = query ? threads[0] : threads.find(t => t.threadId === args || t.threadId.startsWith(args));
    if (!target) {
      await sessionReply(rootId, t('cmd.codex_app_adopt.thread_not_found', { threadId: args }, loc));
      return;
    }
    try {
      await startCodexAppThreadSession(target, ds, deps, larkAppId, expectedRouteRevision);
    } catch (err) {
      // The capability rejection is a user-facing configuration outcome: reply
      // with localized, actionable copy instead of letting handleCommand's
      // log-only outer catch swallow it (the /adopt <thread> text entry).
      if (err instanceof CodexAppAdoptZeroInjectionError) {
        await sessionReply(rootId, t('cmd.codex_app_adopt.zero_injection_unsupported', undefined, loc));
        return;
      }
      throw err;
    }
    return;
  }

  const cardJson = buildCodexAppThreadSelectCard(threads, rootId, loc, undefined, ds.session.sessionId);
  await sessionReply(rootId, cardJson, 'interactive');
}

// ─── Adopt session helper ────────────────────────────────────────────────────

/**
 * Refuse a takeover (`/adopt`, Codex App thread, disk resume import) while the
 * session is still on the first-spawn repo-select gate (`pendingRepo`).
 *
 * Adopt/import attaches to an already-running CLI, so it cannot double as a way
 * to finish that gate — the two states are mutually exclusive by design. Rather
 * than migrate the pending placeholder in place (which used to leave a
 * contradictory `adopt` + "待选仓库" session, and risked folding botmux
 * envelopes into the external CLI), we post a card that explains the refusal
 * and offers a one-tap "close session". After the user closes it, a fresh
 * `/adopt` runs as a clean first message (which never enters pendingRepo).
 *
 * Returns true when the takeover was blocked (caller must return immediately).
 * Note pendingRepo is in-memory only, so this can never wrongly fire on a
 * daemon-restored session.
 */
async function blockTakeoverWhilePendingRepo(
  ds: DaemonSession,
  sessionReply: (rid: string, content: string, msgType?: string) => Promise<string>,
): Promise<boolean> {
  if (!ds.pendingRepo) return false;
  const loc = localeForBot(ds.larkAppId);
  const card = buildAdoptBlockedCard(
    sessionAnchorId(ds),
    ds.session.sessionId,
    getBot(ds.larkAppId).config.cliId,
    loc,
  );
  await sessionReply(sessionAnchorId(ds), card, 'interactive');
  logger.info(`[${tag(ds)}] Takeover refused: session still on pendingRepo gate — posted close-session card`);
  return true;
}

/**
 * A live Riff worker cannot be replaced through the generic adopt/import
 * refork path: that path sends a request-less close and then kills the local
 * worker, while Riff requires its remote task to finish the explicit
 * prepare/commit close protocol first. Refuse before target validation or any
 * persisted ownership mutation so the original lineage stays recoverable.
 */
async function blockRiffTakeover(
  ds: DaemonSession,
  sessionReply: (rid: string, content: string, msgType?: string) => Promise<string>,
): Promise<boolean> {
  // Historical name, remote-wide guard: takeover/import replaces the live
  // generation, which every remote backend forbids outside prepare/commit.
  if (!isRemoteBackendSession(ds)) return false;
  const loc = localeForBot(ds.larkAppId);
  await sessionReply(sessionAnchorId(ds), t('cmd.takeover.remote_unsupported', undefined, loc));
  logger.warn(`[${tag(ds)}] Takeover refused: remote session requires explicit close before replacement`);
  return true;
}

function updateSessionWithOptionalOpeningTransition(
  session: DaemonSession['session'],
  options: ReturnType<typeof antigravitySharedOpeningTakeoverWriteOptions>,
): void {
  if (options.antigravitySharedBindingTransition) sessionStore.updateSession(session, options);
  else sessionStore.updateSession(session);
}

export async function startCodexAppThreadSession(
  thread: CodexAppThreadSummary,
  ds: DaemonSession,
  deps: CommandHandlerDeps,
  larkAppId?: string,
  expectedRouteRevision?: number,
): Promise<void> {
  if (ds.session.cliInstanceBinding) throw new Error('A bound Codex instance session cannot adopt an external App thread; use a new session');
  const sessionReply = (rid: string, content: string, msgType?: string) =>
    deps.sessionReply(rid, content, msgType, larkAppId);
  const loc: Locale = localeForBot(ds.larkAppId ?? larkAppId);
  const botCfg = getBot(ds.larkAppId).config;
  const existingAppServerEndpoint = isCodexExistingAppServerConfig(botCfg.existingAppServer)
    ? botCfg.existingAppServer.endpoint
    : undefined;
  // The existing App Server path uses the official Codex CLI; the Codex App
  // adapter cannot honor zero injection. Reject before changing the target,
  // including notifier adoption whose sessionReply is intentionally swallowed.
  assertCodexAppAdoptPromptInjection(sessionPromptInjection(ds), botCfg);
  const title = codexAppThreadTitle(thread);
  if (isSessionTransferring(ds)) {
    await replyTransferInProgress((content) => sessionReply(sessionAnchorId(ds), content), loc);
    return;
  }

  if (await blockRiffTakeover(ds, sessionReply)) return;
  if (await blockTakeoverWhilePendingRepo(ds, sessionReply)) return;

  const targetSessionId = ds.session.sessionId;
  const switched = await withBotTurnMutation(ds.larkAppId, async () => {
    const current = [...deps.activeSessions.values()].find(
      candidate => candidate.session.sessionId === targetSessionId
        && candidate.session.status === 'active',
    );
    if (!current || current !== ds) return { status: 'gone' as const };
    // A newer adoption can commit between the lookup check and acquiring this gate.
    if (expectedRouteRevision !== undefined && (current.session.projectRouteRevision ?? 0) !== expectedRouteRevision) {
      return { status: 'stale' as const, anchor: sessionAnchorId(current) };
    }
    if (hasProtectedSessionMutationOwnership(current) || current.session.antigravitySharedOpening?.phase === 'creating') {
      return {
        status: 'pending' as const,
        anchor: sessionAnchorId(current),
        message: sessionMutationBlockedMessage(current, 'switch_native_thread'),
      };
    }
    const previousSession = structuredClone(current.session);
    const previousOpeningTakeover = captureAntigravitySharedOpeningTakeoverSnapshot(previousSession);
    const captureCodexRuntime = () => ({
      adoptedFrom: current.adoptedFrom ? structuredClone(current.adoptedFrom) : undefined,
      workingDir: current.workingDir,
      hasHistory: current.hasHistory,
      currentTurnTitle: current.currentTurnTitle,
      lastScreenContent: current.lastScreenContent,
      lastScreenStatus: current.lastScreenStatus,
    });
    const previousCodexRuntime = captureCodexRuntime();
    const restoreCodexRuntime = (runtime: ReturnType<typeof captureCodexRuntime>): void => {
      current.adoptedFrom = runtime.adoptedFrom ? structuredClone(runtime.adoptedFrom) : undefined;
      current.workingDir = runtime.workingDir;
      current.hasHistory = runtime.hasHistory;
      current.currentTurnTitle = runtime.currentTurnTitle;
      current.lastScreenContent = runtime.lastScreenContent;
      current.lastScreenStatus = runtime.lastScreenStatus;
    };
    current.adoptedFrom = undefined;
    current.workingDir = thread.cwd;
    current.hasHistory = true;
    current.currentTurnTitle = undefined;
    current.lastScreenContent = undefined;
    current.lastScreenStatus = undefined;
    current.session.workingDir = thread.cwd;
    current.session.title = `Codex App: ${title}`;
    current.session.cliId = existingAppServerEndpoint ? 'codex' : 'codex-app';
    current.session.cliSessionId = thread.threadId;
    current.session.projectRouteRevision = (current.session.projectRouteRevision ?? 1) + 1;
    current.session.projectImportSource = 'adopt';
    markProjectImportPending(current.session);
    if (existingAppServerEndpoint) {
      // Do not reuse a possibly frozen runner/wrapper from the temporary
      // BotMux shell this topic started with. The next fork freezes the current
      // `cliId: codex` bot configuration and starts ONLY the official remote
      // TUI. The endpoint itself is copied onto the session so later edits to
      // bots.json cannot redirect an already-bound conversation.
      current.session.existingAppServerEndpoint = existingAppServerEndpoint;
      delete current.session.cliRuntime;
      delete current.session.cliPathOverride;
      delete current.session.wrapperCli;
      delete current.session.cliLaunchMode;
      delete current.session.model;
      delete current.session.reasoningEffort;
      delete current.session.qoderEffortIntent;
      current.session.serviceTier = 'inherit';
      delete current.session.agentFrozen;
    } else {
      delete current.session.existingAppServerEndpoint;
    }
    current.session.adoptedFrom = undefined;
    updateSessionWithOptionalOpeningTransition(current.session,
      consumeAntigravitySharedOpeningForTakeover(current.session, previousOpeningTakeover));
    const importedOpeningTakeover = captureAntigravitySharedOpeningTakeoverSnapshot(current.session);
    const importedCodexRuntime = captureCodexRuntime();
    try {
      forkWorker(current, '', true, { lifecycleEmptyStart: true });
    } catch (error) {
      const rollbackWriteOptions = antigravitySharedOpeningTakeoverWriteOptions(
        previousOpeningTakeover, importedOpeningTakeover,
      );
      for (const key of Object.keys(current.session)) delete (current.session as unknown as Record<string, unknown>)[key];
      Object.assign(current.session, structuredClone(previousSession));
      restoreCodexRuntime(previousCodexRuntime);
      let rollbackError: unknown;
      try {
        updateSessionWithOptionalOpeningTransition(current.session, rollbackWriteOptions);
      } catch (rollbackFailure) {
        rollbackError = rollbackFailure;
        // updateSession restores the actual durable row on failure. Keep the
        // runtime on that imported route rather than claiming the rollback won.
        restoreCodexRuntime(importedCodexRuntime);
        logger.warn(`[adopt] Failed to roll back Codex App thread takeover: ${String(rollbackFailure)}`);
      }
      noteProjectAssociationChanged(current.session);
      if (rollbackError) {
        throw new Error(
          `Codex App thread takeover failed: ${String(error)}; rollback failed: ${String(rollbackError)}`,
          { cause: error },
        );
      }
      throw error;
    }
    noteProjectAssociationChanged(current.session);
    return { status: 'switched' as const, anchor: sessionAnchorId(current) };
  });
  if (switched.status === 'gone') {
    await replyNoSession((content) => sessionReply(sessionAnchorId(ds), content), loc);
    return;
  }
  if (switched.status === 'stale') {
    await sessionReply(switched.anchor, t('cmd.codex_app_adopt.expired', undefined, loc));
    return;
  }
  if (switched.status === 'pending') {
    await sessionReply(
      switched.anchor,
      switched.message,
    );
    return;
  }
  await sessionReply(
    switched.anchor,
    t(
      existingAppServerEndpoint
        ? 'cmd.codex_existing_app_server_adopt.success'
        : 'cmd.codex_app_adopt.success',
      { title },
      loc,
    ),
  );
}

/**
 * Guard against binding two active BotMux sessions to the same Antigravity
 * shared-server conversationId. External surfaces (WebUI, native SSH CLI,
 * AgentView) may share freely, while BotMux enforces at most one active BotMux
 * binding per conversationId to prevent duplicate forwarding and write races.
 */
export function findConflictingAntigravitySharedBinding(
  conversationId: string,
  currentSessionId: string,
  activeSessions: Iterable<Pick<DaemonSession, 'session'>>,
  storedSessions: Iterable<Pick<import('../types.js').Session, 'sessionId' | 'status' | 'cliId' | 'cliSessionId' | 'sharedServer' | 'antigravitySharedOpening'>> = [],
): string | undefined {
  const target = conversationId.trim().toLowerCase();
  if (!target) return undefined;
  const matches = (
    s: Pick<import('../types.js').Session, 'sessionId' | 'status' | 'cliId' | 'cliSessionId' | 'sharedServer' | 'antigravitySharedOpening'>,
  ): boolean => {
    if (s.sessionId === currentSessionId || s.status !== 'active') return false;
    if (
      s.sharedServer?.transport === 'agy-connect'
      && typeof s.cliSessionId === 'string'
      && s.cliSessionId.trim().toLowerCase() === target
    ) {
      return true;
    }
    if (
      s.antigravitySharedOpening?.phase === 'created'
      && typeof s.antigravitySharedOpening.conversationId === 'string'
      && s.antigravitySharedOpening.conversationId.trim().toLowerCase() === target
    ) {
      return true;
    }
    return false;
  };
  for (const candidate of activeSessions) {
    if (matches(candidate.session)) return candidate.session.sessionId;
  }
  for (const stored of storedSessions) {
    if (matches(stored)) return stored.sessionId;
  }
  return undefined;
}

export function antigravitySharedBindingForSession(
  ds: DaemonSession,
  botCfg: BotConfig,
): SharedServerBinding {
  if (botCfg.cliId !== 'antigravity' || !isAntigravityExistingAppServerConfig(botCfg.existingAppServer)) {
    throw new Error('Antigravity shared conversation attachment requires an antigravity bot with existingAppServer');
  }
  const effectiveEnv = sessionEffectiveEnvForSession(ds, botCfg);
  return createAntigravitySharedServerBinding(botCfg.existingAppServer.serverFile, effectiveEnv.HOME);
}

async function handleAntigravitySharedAdoptCommand(
  args: string,
  rootId: string,
  ds: DaemonSession,
  deps: CommandHandlerDeps,
  larkAppId?: string,
): Promise<void> {
  const sessionReply = (rid: string, content: string, msgType?: string) =>
    deps.sessionReply(rid, content, msgType, larkAppId);
  const loc: Locale = localeForBot(ds.larkAppId ?? larkAppId);
  const botCfg = getBot(ds.larkAppId).config;
  let sourceBinding: SharedServerBinding;
  try {
    sourceBinding = antigravitySharedBindingForSession(ds, botCfg);
  } catch (err: any) {
    await sessionReply(rootId, t('cmd.antigravity_shared_adopt.list_failed', { error: err?.message ?? String(err) }, loc));
    return;
  }
  const sourceSession = ds.session;
  const sourceActiveKey = activeSessionKey(ds);

  const client = new AgyCliServerClient({
    serverFile: sourceBinding.serverFile,
    home: sourceBinding.home,
  });

  let conversations: AntigravitySharedConversationSummary[];
  try {
    conversations = await client.listConversations({ pageSize: 50 });
  } catch (err: any) {
    await sessionReply(rootId, t('cmd.antigravity_shared_adopt.list_failed', { error: err?.message ?? String(err) }, loc));
    return;
  }
  if (
    ds.session !== sourceSession
    || ds.session.status !== 'active'
    || activeSessionKey(ds) !== sourceActiveKey
    || deps.activeSessions.get(sourceActiveKey) !== ds
    || isSessionTransferring(ds)
  ) {
    await replyTransferInProgress((content) => sessionReply(rootId, content), loc);
    return;
  }

  const trimmedArgs = args.trim();
  if (trimmedArgs) {
    const needle = trimmedArgs.toLowerCase();
    let target = conversations.find(c => c.conversationId.toLowerCase() === needle);
    if (!target && needle.length >= 4) {
      const prefixMatches = conversations.filter(c => c.conversationId.toLowerCase().startsWith(needle));
      if (prefixMatches.length === 1) {
        target = prefixMatches[0];
      } else if (prefixMatches.length > 1) {
        await sessionReply(rootId, t('cmd.antigravity_shared_adopt.ambiguous_prefix', { prefix: trimmedArgs }, loc));
        return;
      }
    }
    if (!target) {
      try {
        target = await client.getConversation(trimmedArgs);
      } catch (err: any) {
        await sessionReply(rootId, t('cmd.antigravity_shared_adopt.list_failed', { error: err?.message ?? String(err) }, loc));
        return;
      }
      if (
        ds.session !== sourceSession
        || ds.session.status !== 'active'
        || activeSessionKey(ds) !== sourceActiveKey
        || deps.activeSessions.get(sourceActiveKey) !== ds
        || isSessionTransferring(ds)
      ) {
        await replyTransferInProgress((content) => sessionReply(rootId, content), loc);
        return;
      }
    }
    if (!target) {
      await sessionReply(rootId, t('cmd.antigravity_shared_adopt.conversation_not_found', { conversationId: trimmedArgs }, loc));
      return;
    }
    try {
      await startAntigravitySharedConversationSession(target, ds, deps, larkAppId, sourceBinding);
    } catch (err: any) {
      await sessionReply(rootId, t('cmd.antigravity_shared_adopt.start_failed', {
        error: err?.message ?? String(err),
      }, loc));
    }
    return;
  }

  if (conversations.length === 0) {
    await sessionReply(rootId, t('cmd.antigravity_shared_adopt.no_conversations', undefined, loc));
    return;
  }

  const cardJson = buildAntigravitySharedConvSelectCard(conversations, rootId, loc, ds.session.sessionId);
  await sessionReply(rootId, cardJson, 'interactive');
}

export async function startAntigravitySharedConversationSession(
  conversation: AntigravitySharedConversationSummary,
  ds: DaemonSession,
  deps: CommandHandlerDeps,
  larkAppId: string | undefined,
  sourceBinding: SharedServerBinding,
): Promise<void> {
  if (ds.session.cliInstanceBinding) {
    throw new Error('A bound Codex instance session cannot attach to a shared Antigravity conversation; use a new session');
  }
  const sessionReply = (rid: string, content: string, msgType?: string) =>
    deps.sessionReply(rid, content, msgType, larkAppId);
  const loc: Locale = localeForBot(ds.larkAppId ?? larkAppId);
  const title = antigravityConversationTitle(conversation);

  if (isSessionTransferring(ds)) {
    await replyTransferInProgress((content) => sessionReply(sessionAnchorId(ds), content), loc);
    return;
  }
  if (await blockRiffTakeover(ds, sessionReply)) return;
  if (await blockTakeoverWhilePendingRepo(ds, sessionReply)) return;

  const targetSessionId = ds.session.sessionId;
  const switched = await withBotTurnMutation(ds.larkAppId, async () => {
    const current = [...deps.activeSessions.values()].find(
      candidate => candidate.session.sessionId === targetSessionId
        && candidate.session.status === 'active',
    );
    if (!current || current !== ds) return { status: 'gone' as const };
    if (hasProtectedSessionMutationOwnership(current) || current.session.antigravitySharedOpening?.phase === 'creating') {
      return {
        status: 'pending' as const,
        anchor: sessionAnchorId(current),
        message: sessionMutationBlockedMessage(current, 'switch_antigravity_shared', loc),
      };
    }
    if (
      current.session.sharedServer
      || current.session.existingAppServerEndpoint
      || current.adoptedFrom
      || current.session.adoptedFrom
    ) {
      return { status: 'already_attached' as const, anchor: sessionAnchorId(current) };
    }
    // The lookup result belongs to this exact serverFile + effective HOME. Bot
    // config hot reload mutates the registered object in place, so recheck the
    // descriptor INSIDE the same synchronous mutation section as the commit.
    let currentSource: SharedServerBinding;
    try {
      currentSource = antigravitySharedBindingForSession(current, getBot(current.larkAppId).config);
    } catch {
      return { status: 'source_changed' as const, anchor: sessionAnchorId(current) };
    }
    if (!isDeepStrictEqual(currentSource, sourceBinding)) {
      return { status: 'source_changed' as const, anchor: sessionAnchorId(current) };
    }
    const conflictSessionId = findConflictingAntigravitySharedBinding(
      conversation.conversationId,
      current.session.sessionId,
      deps.activeSessions.values(),
      sessionStore.listSessions(),
    );
    if (conflictSessionId) {
      return { status: 'conflict' as const, anchor: sessionAnchorId(current), conflictSessionId };
    }

    const prevSnapshot = {
      adoptedFrom: current.adoptedFrom,
      workingDir: current.workingDir,
      hasHistory: current.hasHistory,
      currentTurnTitle: current.currentTurnTitle,
      lastScreenContent: current.lastScreenContent,
      lastScreenStatus: current.lastScreenStatus,
      session: structuredClone(current.session),
    };
    const restoreRuntimeSnapshot = () => {
      current.adoptedFrom = prevSnapshot.adoptedFrom;
      current.workingDir = prevSnapshot.workingDir;
      current.hasHistory = prevSnapshot.hasHistory;
      current.currentTurnTitle = prevSnapshot.currentTurnTitle;
      current.lastScreenContent = prevSnapshot.lastScreenContent;
      current.lastScreenStatus = prevSnapshot.lastScreenStatus;
    };
    const restoreSessionSnapshot = () => {
      // Object.assign alone leaves keys introduced by the failed transition.
      for (const key of Object.keys(current.session)) delete (current.session as unknown as Record<string, unknown>)[key];
      Object.assign(current.session, structuredClone(prevSnapshot.session));
    };
    const restoreRuntimeAfterWriteFailure = () => {
      if (!current.session.sharedServer) {
        restoreRuntimeSnapshot();
        return;
      }
      current.adoptedFrom = current.session.adoptedFrom as DaemonSession['adoptedFrom'];
      current.workingDir = current.session.workingDir;
      current.hasHistory = true;
    };
    const hasCurrentBinding = () => (
      current === ds
      && current.session.status === 'active'
      && current.session.cliSessionId === conversation.conversationId
      && current.session.projectRouteRevision === importedRevision
      && current.session.sharedServer?.transport === sourceBinding.transport
      && current.session.sharedServer.serverFile === sourceBinding.serverFile
      && current.session.sharedServer.home === sourceBinding.home
    );
    const isCurrentAttachment = () => (
      hasCurrentBinding()
      && current.session.lastHumanMessageAt === importedLastHumanMessageAt
      && isDeepStrictEqual(current.session.lastTurn, importedLastTurn)
    );

    const cwd = current.workingDir ?? current.session.workingDir ?? getSessionWorkingDir(current);
    current.adoptedFrom = undefined;
    current.workingDir = cwd;
    current.hasHistory = true;
    current.currentTurnTitle = undefined;
    current.lastScreenContent = undefined;
    current.lastScreenStatus = undefined;
    current.session.workingDir = cwd;
    current.session.title = `Antigravity: ${title}`;
    current.session.cliId = 'antigravity';
    current.session.cliSessionId = conversation.conversationId;
    current.session.sharedServer = structuredClone(sourceBinding);
    delete current.session.antigravitySharedOpening;
    delete current.session.existingAppServerEndpoint;
    const importedRevision = (current.session.projectRouteRevision ?? 1) + 1;
    const importedLastHumanMessageAt = current.session.lastHumanMessageAt;
    const importedLastTurn = structuredClone(current.session.lastTurn);
    current.session.projectRouteRevision = importedRevision;
    current.session.projectImportSource = 'adopt';
    markProjectImportPending(current.session);
    // Do not reuse a frozen runner/wrapper/model from the temporary topic shell.
    delete current.session.cliRuntime;
    delete current.session.cliPathOverride;
    delete current.session.wrapperCli;
    delete current.session.cliLaunchMode;
    delete current.session.model;
    delete current.session.reasoningEffort;
    delete current.session.qoderEffortIntent;
    delete current.session.serviceTier;
    delete current.session.agentFrozen;
    current.session.adoptedFrom = undefined;
    try {
      sessionStore.updateSession(current.session, {
        antigravitySharedBindingTransition: {
          expectedSharedServer: prevSnapshot.session.sharedServer,
          expectedCliSessionId: prevSnapshot.session.cliSessionId,
          expectedLastTurn: prevSnapshot.session.lastTurn,
          expectedLastHumanMessageAt: prevSnapshot.session.lastHumanMessageAt,
        },
      });
    } catch (error) {
      // updateSession restores the actual durable row on write failure. Mirror
      // its runtime fields instead of claiming that our old snapshot won.
      restoreRuntimeAfterWriteFailure();
      throw error;
    }

    const replies: Promise<string>[] = [];
    const queueReply = (key: string, params?: Record<string, string | number>) => {
      const reply = sessionReply(sessionAnchorId(current), t(key, params, loc));
      replies.push(reply);
      void reply.catch(error => logger.warn(`[adopt] Failed to deliver shared-server admission reply: ${String(error)}`));
    };
    let admission: 'accepted' | 'deferred' | 'rejected' | undefined;
    let terminal = false;
    let deferredReplySent = false;
    const succeed = () => {
      if (terminal) return;
      terminal = true;
      if (isCurrentAttachment()) queueReply('cmd.antigravity_shared_adopt.success', { title });
    };
    const reject = (cause?: unknown) => {
      if (terminal) return;
      terminal = true;
      if (!hasCurrentBinding()) return;
      if (!isCurrentAttachment() || hasProtectedSessionMutationOwnership(current)) {
        // A newer human turn owns the current state. Do not roll it back, but
        // never hide the late worker rejection either.
        queueReply('cmd.antigravity_shared_adopt.rollback_failed', { error: String(cause ?? 'worker_rejected') });
        return;
      }
      restoreRuntimeSnapshot();
      restoreSessionSnapshot();
      try {
        sessionStore.updateSession(current.session, {
          antigravitySharedBindingTransition: {
            expectedSharedServer: sourceBinding,
            expectedCliSessionId: conversation.conversationId,
            expectedLastTurn: importedLastTurn,
            expectedLastHumanMessageAt: importedLastHumanMessageAt,
          },
        });
        noteProjectAssociationChanged(current.session);
        queueReply('cmd.antigravity_shared_adopt.start_failed', { error: String(cause ?? 'worker_rejected') });
      } catch (error) {
        // The failed CAS leaves current.session on the actual durable row. Keep
        // runtime state compatible with that row and make uncertainty visible.
        restoreRuntimeAfterWriteFailure();
        noteProjectAssociationChanged(current.session);
        logger.warn(`[adopt] Failed to roll back shared-server attachment: ${String(error)}`);
        queueReply('cmd.antigravity_shared_adopt.rollback_failed', { error: String(error) });
      }
    };
    let started: boolean;
    try {
      started = (deps.forkWorkerForSharedAdopt ?? forkWorker)(current, '', true, {
        lifecycleEmptyStart: true,
        onAdmission: value => {
          admission = value;
          if (value === 'accepted') succeed();
          else if (value === 'rejected') reject();
          else if (!terminal && !deferredReplySent) {
            deferredReplySent = true;
            if (isCurrentAttachment()) queueReply('cmd.antigravity_shared_adopt.start_pending');
          }
        },
      });
    } catch (error) {
      started = false;
      reject(error);
    }
    noteProjectAssociationChanged(current.session);
    // Real forkWorker reports accepted/rejected/deferred. Preserve compatibility
    // with older mocks, but an explicit false without a callback is a rejection.
    if (!admission) {
      if (started === false) reject(new Error('worker admission refused'));
      else succeed();
    }
    return { status: 'switched' as const, anchor: sessionAnchorId(current), replies };
  });

  if (switched.status === 'gone') {
    await replyNoSession((content) => sessionReply(sessionAnchorId(ds), content), loc);
    return;
  }
  if (switched.status === 'already_attached') {
    await sessionReply(switched.anchor, t('cmd.antigravity_shared_adopt.already_attached', undefined, loc));
    return;
  }
  if (switched.status === 'pending') {
    // Owner-specific guard wording is the default; an explicit customization of
    // the legacy keyed refusal still wins, matching the old t() priority.
    const legacyOverride = promptOverride('cmd.antigravity_shared_adopt.pending_mutation', loc);
    await sessionReply(switched.anchor, legacyOverride ?? switched.message);
    return;
  }
  if (switched.status === 'source_changed') {
    await sessionReply(switched.anchor, t('cmd.antigravity_shared_adopt.source_changed', undefined, loc));
    return;
  }
  if (switched.status === 'conflict') {
    await sessionReply(
      switched.anchor,
      t('cmd.antigravity_shared_adopt.already_bound_other_topic', { sessionId: switched.conflictSessionId }, loc),
    );
    return;
  }
  await Promise.all(switched.replies);
}

export async function startAdoptSession(
  target: LiveAdoptTarget,
  ds: DaemonSession,
  deps: CommandHandlerDeps,
  larkAppId?: string,
): Promise<void> {
  if (ds.session.cliInstanceBinding) throw new Error('A bound Codex instance session cannot adopt an external process; use a new session');
  const sessionReply = (rid: string, content: string, msgType?: string) =>
    deps.sessionReply(rid, content, msgType, larkAppId);
  const loc: Locale = localeForBot(ds.larkAppId ?? larkAppId);
  if (isSessionTransferring(ds)) {
    await replyTransferInProgress((content) => sessionReply(sessionAnchorId(ds), content), loc);
    return;
  }

  if (await blockRiffTakeover(ds, sessionReply)) return;

  const orca = isOrcaAdoptTarget(target);
  const zellij = !orca && isZellijAdoptTarget(target);
  const paneTarget = !orca && !zellij ? target as AdoptableSession : undefined;
  if (paneTarget?.source === 'herdr' && paneTarget.herdrSessionName && paneTarget.herdrAgentName) {
    const occupied = [...deps.activeSessions.values()].some(active => {
      if (active.session.sessionId === ds.session.sessionId || active.session.status !== 'active' || active.adoptedFrom) return false;
      const owned = active.session.persistentBackendTarget;
      return owned?.backendType === 'herdr'
        && owned.sessionName === paneTarget.herdrSessionName
        && owned.agentName === paneTarget.herdrAgentName;
    });
    if (occupied) {
      await sessionReply(sessionAnchorId(ds), t('cmd.adopt.target_exited', undefined, loc));
      return;
    }
  }

  // Fail-closed at the ENTRY point, BEFORE any target validation or state
  // mutation: a sandbox-enabled bot can't wrap an already-running CLI
  // (confinement is spawn-time only). Reject here so `adoptedFrom` is never
  // persisted and "adopted" is never replied — otherwise the session would
  // become a worker=null pseudo-adopt whose next message still routes as a
  // bridge/adopt session. Covers both real host-process adopt entries
  // (`/adopt <pane>` and the adopt_select card, which both route here). Checks
  // the live bot flag AND the session's frozen sandbox decision (union).
  const adoptBotCfg = getBot(ds.larkAppId ?? larkAppId).config;
  const adoptRuntimeExecutable = ds.session.agentFrozen
    ? ds.session.cliRuntime?.source === 'configured' ? ds.session.cliRuntime.executable : undefined
    : adoptBotCfg.cliRuntime?.executable;
  if (adoptSandboxBlocked(adoptBotCfg, ds.session)) {
    await sessionReply(sessionAnchorId(ds), t('cmd.adopt.sandbox_blocked', undefined, loc));
    return;
  }

  // A session still on the repo-select gate can't be adopted in place — refuse
  // and offer a one-tap close so the user retires it and re-adopts cleanly.
  if (await blockTakeoverWhilePendingRepo(ds, sessionReply)) return;

  const valid = orca
    ? validateOrcaAdoptTarget(target) === 'alive'
    : zellij ? validateZellijAdoptTarget(
      target.zellijSession,
      target.zellijPaneId,
      target.cliPid,
      target.cliId,
      adoptRuntimeExecutable,
    )
    : validateAdoptTarget(target, adoptRuntimeExecutable);
  if (!valid) {
    await sessionReply(sessionAnchorId(ds), t('cmd.adopt.target_exited', undefined, loc));
    return;
  }

  const project = target.cwd.split('/').pop() || target.cwd;
  const pane = orca
    ? adoptTargetLabel(target)
    : zellij ? `${target.zellijSession}/${target.zellijPaneId}` : adoptTargetLabel(target);
  const targetSessionId = ds.session.sessionId;
  const adopted = await withBotTurnMutation(ds.larkAppId, async () => {
    const current = [...deps.activeSessions.values()].find(
      candidate => candidate.session.sessionId === targetSessionId
        && candidate.session.status === 'active',
    );
    if (!current || current !== ds) return { status: 'gone' as const };
    if (hasProtectedSessionMutationOwnership(current) || current.session.antigravitySharedOpening?.phase === 'creating') {
      return {
        status: 'pending' as const,
        anchor: sessionAnchorId(current),
        message: sessionMutationBlockedMessage(current, 'adopt_external'),
      };
    }
    const captureAdoptLineage = () => ({
      workingDir: current.workingDir,
      adoptedFrom: current.adoptedFrom ? structuredClone(current.adoptedFrom) : undefined,
      confirmedTraeHome: current.confirmedTraeHome,
      persistentReattachUnconfirmedTraeHome: current.persistentReattachUnconfirmedTraeHome,
      session: {
        ...captureAntigravitySharedOpeningTakeoverSnapshot(current.session),
        workingDir: current.session.workingDir,
        title: current.session.title,
        serviceTier: current.session.serviceTier,
        adoptedFrom: current.session.adoptedFrom ? structuredClone(current.session.adoptedFrom) : undefined,
        projectRouteRevision: current.session.projectRouteRevision,
        projectImportSource: current.session.projectImportSource,
        projectImportPending: current.session.projectImportPending,
      },
    });
    const previousAdoptLineage = captureAdoptLineage();
    let importedAdoptLineage: ReturnType<typeof captureAdoptLineage> | undefined;
    const applyAdoptLineage = (lineage: ReturnType<typeof captureAdoptLineage>): void => {
      current.workingDir = lineage.workingDir;
      current.adoptedFrom = lineage.adoptedFrom ? structuredClone(lineage.adoptedFrom) : undefined;
      current.confirmedTraeHome = lineage.confirmedTraeHome;
      current.persistentReattachUnconfirmedTraeHome = lineage.persistentReattachUnconfirmedTraeHome;
      Object.assign(current.session, structuredClone(lineage.session), {
        adoptedFrom: lineage.session.adoptedFrom ? structuredClone(lineage.session.adoptedFrom) : undefined,
      });
      // An absent old marker is a durable cleared notification. Preserve an
      // already-pending notification from an earlier import instead of losing it.
      current.session.projectImportPending = lineage.session.projectImportPending ?? false;
    };
    const restorePreviousAdoptLineage = (): { status: 'restored' } | { status: 'failed'; error: unknown } => {
      const rollbackWriteOptions = importedAdoptLineage
        ? antigravitySharedOpeningTakeoverWriteOptions(previousAdoptLineage.session, importedAdoptLineage.session)
        : {};
      applyAdoptLineage(previousAdoptLineage);
      try {
        updateSessionWithOptionalOpeningTransition(current.session, rollbackWriteOptions);
        return { status: 'restored' };
      } catch (err) {
        // A failed CAS/write restores the imported durable row. Mirror its
        // runtime fields instead of leaving a previous-lineage facade over it.
        if (importedAdoptLineage) applyAdoptLineage(importedAdoptLineage);
        logger.warn(`[adopt] Failed to restore previous lineage after rejected adopt: ${String(err)}`);
        return { status: 'failed', error: err };
      }
    };
    current.workingDir = target.cwd;
    current.session.workingDir = target.cwd;
    current.session.title = `Adopt: ${project}`;
    current.session.serviceTier = 'inherit';
    current.adoptedFrom = adoptedFromForTarget(target);
    current.session.adoptedFrom = { ...current.adoptedFrom };
    // The adopted target's native session id is authoritative; drop any stale
    // managed-generation cliSessionId so usage/transcript readers do not keep
    // reading the previous CLI's rollout after the switch.
    current.session.cliSessionId = current.adoptedFrom.sessionId || undefined;
    current.session.projectRouteRevision = (current.session.projectRouteRevision ?? 1) + 1;
    current.session.projectImportSource = 'adopt';
    markProjectImportPending(current.session);
    updateSessionWithOptionalOpeningTransition(current.session,
      consumeAntigravitySharedOpeningForTakeover(current.session, previousAdoptLineage.session));
    importedAdoptLineage = captureAdoptLineage();
    let admission: 'accepted' | 'rejected';
    try {
      admission = forkAdoptWorker(current);
    } catch (err) {
      const rollback = restorePreviousAdoptLineage();
      if (rollback.status === 'failed') {
        throw new Error(
          `External session adopt failed: ${String(err)}; rollback failed: ${String(rollback.error)}`,
          { cause: err },
        );
      }
      throw err;
    }
    if (admission !== 'accepted') {
      const rollback = restorePreviousAdoptLineage();
      if (rollback.status === 'failed') {
        return { status: 'rollback_failed' as const, anchor: sessionAnchorId(current), error: rollback.error };
      }
      return { status: 'rejected' as const, anchor: sessionAnchorId(current) };
    }
    noteProjectAssociationChanged(current.session);
    return { status: 'adopted' as const, anchor: sessionAnchorId(current) };
  });
  if (adopted.status === 'gone') {
    await replyNoSession((content) => sessionReply(sessionAnchorId(ds), content), loc);
    return;
  }
  if (adopted.status === 'rollback_failed') {
    await sessionReply(adopted.anchor, t('cmd.adopt.rollback_failed', { error: String(adopted.error) }, loc));
    return;
  }
  if (adopted.status === 'rejected') {
    await sessionReply(adopted.anchor, '外部会话未成功接入，请检查接入限制后重试。');
    return;
  }
  if (adopted.status === 'pending') {
    await sessionReply(
      adopted.anchor,
      adopted.message,
    );
    return;
  }

  const cliName = sessionCliDisplayName(ds);
  await sessionReply(sessionAnchorId(ds), t('cmd.adopt.success', { cliName, project, pane }, loc));
}

/** Cap on resume candidates surfaced by the /adopt picker. Kept at the legacy
 *  20 (per product call: the V2 card is a display change, not a scope change).
 *  When the cap is hit the card shows a hint pointing at search + the
 *  `/adopt <id>` direct path, so history beyond the cap is still reachable. */
export const ADOPT_RESUME_LIMIT = 20;

/** Bind only the optional Codex history root. Without an override, the
 * launch-aware adapter, live-pane discovery and other CLIs stay unchanged. */
export function adoptHistoryDiscovery(cliId: CliId | undefined, source: string | null | undefined): typeof discoverResumableSessionsForBot {
  if (cliId !== 'codex') return discoverResumableSessionsForBot;
  return source === undefined ? async () => [] : discoverAdoptHistory.bind(null, source);
}

export const discoverResumableSessionsForBot = discoverAdoptHistory.bind(null, undefined);

/** Discover the sessions resumable from disk for `cliId`, excluding any whose
 *  CLI-native id is already live in a botmux session (so a session botmux
 *  already runs isn't offered for re-import). `extraExclude` adds more ids to
 *  skip — the /adopt picker passes the session ids of the live panes it lists,
 *  so a running session doesn't show up a second time as history. Returns []
 *  when the adapter has no on-disk store. */
async function discoverAdoptHistory(
  codexHistoryHome: string | null | undefined,
  cliId: CliId,
  cliPathOverride: string | undefined,
  activeSessions: Map<string, DaemonSession>,
  limit = ADOPT_RESUME_LIMIT,
  extraExclude?: ReadonlySet<string>,
  botEnv?: NodeJS.ProcessEnv,
  /** Exact id for a direct `/adopt <id>` lookup; adapters that support it narrow
   *  the scan so the display `limit` cannot hide the target. */
  targetId?: string,
): Promise<ResumableSession[]> {
  let adapter: ReturnType<typeof createCliAdapterSync>;
  try {
    // Codex captures its data home at adapter construction, not in listResumableSessions.
    // An explicit per-bot history root overrides the managed launch home; unset
    // keeps the upstream managed/frozen-home discovery unchanged.
    const codexConfigDir = cliId === 'codex' ? (codexHistoryHome ?? botEnv?.CODEX_HOME) : undefined;
    adapter = codexConfigDir
      ? createCliAdapterSync(cliId, cliPathOverride, { configDir: codexConfigDir })
      : createCliAdapterSync(cliId, cliPathOverride);
  } catch { return []; }
  if (!adapter.listResumableSessions) return [];
  // Exclude every session botmux already manages — live OR closed — so the
  // picker surfaces only genuinely external sessions (a CLI the user ran
  // standalone). botmux's own closed sessions stay resumable via their
  // session-closed cards, so hiding them here avoids a redundant, confusing
  // duplicate. The identity set spans all bot stores and includes both the
  // botmux sessionId (= the claude jsonl filename) and the cliSessionId
  // (codex/traex rollout id), covering every CLI's id shape. Passed INTO the
  // adapter so exclusion happens BEFORE the `limit` truncation.
  const exclude = sessionStore.collectBotmuxSessionIdentities() ?? new Set<string>();
  // Belt-and-suspenders: also fold in the in-memory active map (freshest).
  for (const ds of activeSessions.values()) {
    if (ds.session.sessionId) exclude.add(ds.session.sessionId);
    if (ds.session.cliSessionId) exclude.add(ds.session.cliSessionId);
    // An in-progress adopt observes an external CLI whose id lives only in
    // adoptedFrom (a Claude adopt never sets cliSessionId). Hidden only while
    // the adopt is active: once it ends the session is offered as history again.
    const adoptedSessionId = ds.adoptedFrom?.sessionId ?? ds.session.adoptedFrom?.sessionId;
    if (adoptedSessionId) exclude.add(adoptedSessionId);
  }
  for (const id of extraExclude ?? []) exclude.add(id);
  try {
    const options: {
      limit: number;
      exclude: Set<string>;
      env?: NodeJS.ProcessEnv;
      targetId?: string;
    } = { limit, exclude };
    if (botEnv) options.env = botEnv;
    if (targetId !== undefined) options.targetId = targetId;
    const rows = await adapter.listResumableSessions(options);
    return codexHistoryHome !== undefined && cliId === 'codex'
      ? rows.map(row => ({ ...row, codexAdoptHistoryHome: codexHistoryHome }))
      : rows;
  } catch {
    return [];
  }
}

interface ResumeImportLineage {
  workingDir: DaemonSession['workingDir'];
  adoptedFrom: DaemonSession['adoptedFrom'];
  confirmedTraeHome: DaemonSession['confirmedTraeHome'];
  persistentReattachUnconfirmedTraeHome: DaemonSession['persistentReattachUnconfirmedTraeHome'];
  hasHistory: boolean;
  initForkSession?: boolean;
  session: Pick<DaemonSession['session'],
    | 'workingDir'
    | 'cliSessionId'
    | 'cliConfigDir'
    | 'antigravitySharedOpening'
    | 'sharedServer'
    | 'lastTurn'
    | 'lastHumanMessageAt'
    | 'adoptedFrom'
    | 'title'
    | 'projectRouteRevision'
    | 'projectImportSource'
    | 'pendingSharedResumeImport'
    | 'pendingSharedResumeImportGeneration'
    | 'pendingSharedResumeImportPrevious'
    | 'pendingForkSession'
    | 'projectImportPending'>;
}

function captureResumeImportLineage(ds: DaemonSession): ResumeImportLineage {
  return {
    workingDir: ds.workingDir,
    adoptedFrom: ds.adoptedFrom ? structuredClone(ds.adoptedFrom) : undefined,
    confirmedTraeHome: ds.confirmedTraeHome,
    persistentReattachUnconfirmedTraeHome: ds.persistentReattachUnconfirmedTraeHome,
    hasHistory: ds.hasHistory,
    initForkSession: ds.initConfig?.forkSession,
    session: {
      ...captureAntigravitySharedOpeningTakeoverSnapshot(ds.session),
      workingDir: ds.session.workingDir,
      cliConfigDir: ds.session.cliConfigDir,
      adoptedFrom: ds.session.adoptedFrom ? structuredClone(ds.session.adoptedFrom) : undefined,
      title: ds.session.title,
      projectRouteRevision: ds.session.projectRouteRevision,
      projectImportSource: ds.session.projectImportSource,
      pendingSharedResumeImport: ds.session.pendingSharedResumeImport,
      pendingSharedResumeImportGeneration: ds.session.pendingSharedResumeImportGeneration,
      pendingSharedResumeImportPrevious: ds.session.pendingSharedResumeImportPrevious
        ? structuredClone(ds.session.pendingSharedResumeImportPrevious)
        : undefined,
      pendingForkSession: ds.session.pendingForkSession,
      projectImportPending: ds.session.projectImportPending,
    },
  };
}

function applyResumeImportRuntime(ds: DaemonSession, lineage: ResumeImportLineage): void {
  ds.workingDir = lineage.workingDir;
  ds.adoptedFrom = lineage.adoptedFrom ? structuredClone(lineage.adoptedFrom) : undefined;
  ds.confirmedTraeHome = lineage.confirmedTraeHome;
  ds.persistentReattachUnconfirmedTraeHome = lineage.persistentReattachUnconfirmedTraeHome;
  ds.hasHistory = lineage.hasHistory;
  if (ds.initConfig) ds.initConfig.forkSession = lineage.initForkSession;
}

function applyDurableResumeImportRuntime(
  ds: DaemonSession,
  durable: DaemonSession['session'],
  imported: ResumeImportLineage,
): void {
  ds.workingDir = durable.workingDir;
  ds.adoptedFrom = durable.adoptedFrom
    ? structuredClone(durable.adoptedFrom) as DaemonSession['adoptedFrom']
    : undefined;
  const sameImportedRoute = durable.cliSessionId === imported.session.cliSessionId
    && durable.workingDir === imported.session.workingDir
    && isDeepStrictEqual(durable.adoptedFrom, imported.session.adoptedFrom);
  // Confirmed-home state is runtime-only. Preserve it only when durable still
  // is the imported route; a winning C route cannot inherit B/old-A attestation.
  ds.confirmedTraeHome = sameImportedRoute ? imported.confirmedTraeHome : undefined;
  ds.persistentReattachUnconfirmedTraeHome = sameImportedRoute
    ? imported.persistentReattachUnconfirmedTraeHome : false;
  ds.hasHistory = imported.hasHistory;
  if (ds.initConfig) {
    if (!sameImportedRoute) {
      ds.initConfig.adoptMode = durable.adoptedFrom !== undefined;
      ds.initConfig.cliSessionId = durable.cliSessionId;
    }
    ds.initConfig.forkSession = sameImportedRoute ? imported.initForkSession : durable.pendingForkSession;
  }
}

function applyResumeImportLineage(ds: DaemonSession, lineage: ResumeImportLineage): void {
  applyResumeImportRuntime(ds, lineage);
  Object.assign(ds.session, structuredClone(lineage.session), {
    adoptedFrom: lineage.session.adoptedFrom ? structuredClone(lineage.session.adoptedFrom) : undefined,
  });
}

/** Import (resume) a stored session into the current topic: re-spawn the bot's
 *  CLI via `--resume <cliSessionId>` in `cwd`. Mirrors the manual resume path —
 *  the worker owns the CLI (NOT an observe-adopt), so no `adoptedFrom` is set. */
export async function startResumeImportSession(
  target: ResumableSession,
  ds: DaemonSession,
  deps: CommandHandlerDeps,
  larkAppId?: string,
): Promise<void> {
  const sessionReply = (rid: string, content: string, msgType?: string) =>
    deps.sessionReply(rid, content, msgType, larkAppId);
  const loc: Locale = localeForBot(ds.larkAppId ?? larkAppId);
  const project = target.cwd.split('/').pop() || target.cwd;
  if (isSessionTransferring(ds)) {
    await replyTransferInProgress((content) => sessionReply(sessionAnchorId(ds), content), loc);
    return;
  }

  if (await blockRiffTakeover(ds, sessionReply)) return;
  if (await blockTakeoverWhilePendingRepo(ds, sessionReply)) return;

  const targetSessionId = ds.session.sessionId;
  const resumed = await withBotTurnMutation(ds.larkAppId, async () => {
    const current = [...deps.activeSessions.values()].find(
      candidate => candidate.session.sessionId === targetSessionId
        && candidate.session.status === 'active',
    );
    if (!current || current !== ds) return { status: 'gone' as const };
    if (hasProtectedSessionMutationOwnership(current) || current.session.antigravitySharedOpening?.phase === 'creating') {
      return {
        status: 'pending' as const,
        anchor: sessionAnchorId(current),
        message: sessionMutationBlockedMessage(current, 'import_external'),
      };
    }
    const owningAppId = current.larkAppId || larkAppId;
    const botConfig = owningAppId ? getBot(owningAppId).config : undefined;
    if (target.codexAdoptHistoryHome !== undefined && !canImportCodexAdoptHistory(target.codexAdoptHistoryHome, botConfig, current)) {
      const reason = target.codexAdoptHistoryHome === null ? 'cmd.adopt.codex_history_changed' : 'cmd.adopt.codex_home_mismatch';
      return { status: 'pending' as const, anchor: sessionAnchorId(current), message: t(reason, undefined, loc) };
    }
    if (isIsolatedResumeImportTargetUnavailable({
      larkAppId: owningAppId,
      session: current.session,
      initConfig: current.initConfig,
      cliId: botConfig?.cliId,
      botReadIsolation: botConfig?.readIsolation,
      botAssistantMode: botConfig?.assistantMode,
      botWrapperCli: botConfig?.wrapperCli,
      target,
    })) {
      // Discovery scans the host home, but the worker's sandboxed Tier-1 probe
      // can only resume from the isolated home. Refuse BEFORE changing durable
      // state or claiming success; never silently demote an import to fresh.
      return { status: 'isolated_target_unavailable' as const, anchor: sessionAnchorId(current) };
    }
    const previousLineage = captureResumeImportLineage(current);
    const previousSession = { ...previousLineage.session };
    delete previousSession.pendingSharedResumeImportPrevious;
    current.session.pendingSharedResumeImportPrevious = {
      ...previousSession,
      ...(target.codexAdoptHistoryHome !== undefined ? { selectedCodexHistoryHome: target.codexAdoptHistoryHome } : {}),
      workingDir: previousLineage.workingDir ?? previousLineage.session.workingDir ?? target.cwd,
      hasHistory: previousLineage.hasHistory,
    };
    current.workingDir = target.cwd;
    // Deferred admission leaves the old adopted worker current. Keep its routing
    // identity and confirmed home until the authorized managed replacement is
    // ready; projectImportSource lets usage address the newly selected target.
    current.session.workingDir = target.cwd;
    current.session.cliSessionId = target.cliSessionId;
    current.session.title = target.title || `Import: ${project}`;
    current.session.projectRouteRevision = (current.session.projectRouteRevision ?? 1) + 1;
    current.session.projectImportSource = 'resume_import';
    current.session.pendingSharedResumeImport = target.cliSessionId;
    // A new import supersedes any earlier intent. Until forkWorker reserves the
    // replacement generation, no existing worker may acknowledge this target.
    current.session.pendingSharedResumeImportGeneration = undefined;
    // Importing an external conversation supersedes a native fork that has not
    // completed. Persist that choice before forkWorker can build the next init.
    current.session.pendingForkSession = undefined;
    if (current.initConfig) current.initConfig.forkSession = false;
    markProjectImportPending(current.session);
    // Resume sandbox decision is left to forkWorker (resume=true → not
    // sandboxed, matching restore semantics). Mark history so this is a resume.
    current.hasHistory = true;
    updateSessionWithOptionalOpeningTransition(current.session,
      consumeAntigravitySharedOpeningForTakeover(current.session, previousLineage.session));

    let importedLineage = captureResumeImportLineage(current);
    const importedRevision = current.session.projectRouteRevision;
    const replies: Promise<void>[] = [];
    const queueReply = (content: string): void => {
      const reply = sessionReply(sessionAnchorId(current), content).then(() => undefined);
      replies.push(reply);
      void reply.catch(error => logger.warn(`[adopt] Failed to deliver resume-import reply: ${String(error)}`));
    };
    const importStillCurrent = (): boolean => (
      current === ds
      && current.session.status === 'active'
      && deps.activeSessions.get(activeSessionKey(current)) === current
      && current.session.projectRouteRevision === importedRevision
      && current.session.cliSessionId === target.cliSessionId
      && current.session.pendingSharedResumeImport === target.cliSessionId
    );
    const rollback = (): 'restored' | 'stale' | 'failed' => {
      if (!importStillCurrent()) return 'stale';
      const rollbackWriteOptions = antigravitySharedOpeningTakeoverWriteOptions(
        previousLineage.session, importedLineage.session,
      );
      applyResumeImportLineage(current, previousLineage);
      try {
        updateSessionWithOptionalOpeningTransition(current.session, rollbackWriteOptions);
      } catch (error) {
        // Prefer the authoritative durable snapshot over either historical
        // closure. In particular, never erase a receipt committed during a
        // deferred wait by replaying importedLineage over the restored row.
        const durable = sessionStore.getOwnedSession(current.session.sessionId);
        if (durable) {
          const durableSnapshot = structuredClone(durable);
          for (const key of Object.keys(current.session)) delete (current.session as unknown as Record<string, unknown>)[key];
          Object.assign(current.session, durableSnapshot);
          applyDurableResumeImportRuntime(current, durableSnapshot, importedLineage);
        } else {
          // Lightweight/legacy stores may not expose an owned snapshot. Keep
          // their established imported-image fallback without weakening the
          // durable-row guarantee above.
          applyResumeImportLineage(current, importedLineage);
        }
        logger.warn(`[adopt] Failed to roll back resume import: ${String(error)}`);
        return 'failed';
      }
      noteProjectAssociationChanged(current.session);
      return 'restored';
    };
    let admission: 'accepted' | 'deferred' | 'rejected' | undefined;
    let deferredReplySent = false;
    let terminal = false;
    const succeed = (): void => {
      if (terminal) return;
      terminal = true;
      queueReply(t('cmd.adopt.resume_success', {
        cliName: sessionCliDisplayName(current), project, title: target.title || target.cliSessionId.slice(0, 8),
      }, loc));
    };
    const reject = (): void => {
      if (terminal) return;
      terminal = true;
      // Generation reservation durably commits managed B after the initial
      // import write. If a later launch refusal cannot persist its compensating
      // rollback, memory must restore that latest bound image, not pre-fork A.
      if (current.session.pendingSharedResumeImportGeneration !== undefined) {
        importedLineage = captureResumeImportLineage(current);
      }
      const outcome = rollback();
      if (outcome === 'stale') return;
      queueReply(t(outcome === 'failed'
        ? 'cmd.adopt.resume_rollback_failed'
        : 'cmd.adopt.resume_start_failed', { cliName: sessionCliDisplayName(current) }, loc));
    };
    let started: boolean;
    try {
      started = forkWorker(current, '', true, {
        lifecycleEmptyStart: true,
        onAdmission: value => {
          admission = value;
          if (value === 'accepted') {
            succeed();
          } else if (value === 'rejected') {
            reject();
          } else if (!terminal && !deferredReplySent) {
            deferredReplySent = true;
            queueReply(t('cmd.adopt.resume_pending', { cliName: sessionCliDisplayName(current) }, loc));
          }
        },
      });
    } catch (error) {
      logger.warn(`[adopt] Resume-import fork threw before admission: ${String(error)}`);
      started = false;
      reject();
    }
    noteProjectAssociationChanged(current.session);
    // Real forkWorker always reports a terminal/deferred admission. Preserve
    // compatibility with older adapters/mocks while treating an explicit false
    // without a callback as the rejection it represents.
    if (!admission) {
      if (started === false) reject();
      else succeed();
    }
    return { status: 'resumed' as const, anchor: sessionAnchorId(current), replies };
  });
  if (resumed.status === 'gone') {
    await replyNoSession((content) => sessionReply(sessionAnchorId(ds), content), loc);
    return;
  }
  if (resumed.status === 'isolated_target_unavailable') {
    await sessionReply(
      resumed.anchor,
      t('cmd.adopt.isolated_resume_unavailable', { cliName: sessionCliDisplayName(ds) }, loc),
    );
    return;
  }
  if (resumed.status === 'pending') {
    await sessionReply(
      resumed.anchor,
      resumed.message,
    );
    return;
  }

  await Promise.all(resumed.replies);
}

/** Freeze the command's source before attachment preparation or panel delivery. */
function forkSourceWriteOptions(
  appId: string, parentDs: DaemonSession, sourceMessageId?: string,
): OutboundMessageOptions | undefined {
  if (getBot(appId).config.topicUnavailablePolicy !== 'stop') return undefined;
  const threadBound = (parentDs.session.scope ?? parentDs.scope ?? 'thread') !== 'chat';
  const rootId = threadBound ? parentDs.session.rootMessageId : undefined;
  return { beforeWrite: async () => {
    if ((threadBound && (!rootId || rootId.startsWith('oc_'))) || sourceMessageId?.startsWith('oc_')) {
      throw new TopicSendError('TOPIC_SEND_CHECK_FAILED', '缺少原话题消息依据，暂停发送。');
    }
    await assertSendTopicsAvailable(appId, [sourceMessageId, rootId],
      (id, messageId) => getMessageDetail(id, messageId, { userCardContent: false, timeoutMs: 10000 }), 'stop');
  } };
}

type ForkSubtopicResult =
  | { ok: true; childSessionId: string; anchorId: string; link: string }
  | { ok: false; error: string; orphanTopic: boolean };

function isAntigravitySessionGroupFork(ds: DaemonSession, message: LarkMessage): boolean {
  if (ds.chatType !== 'group' || ds.scope !== 'chat' || message.threadId || !message.messageId.startsWith('om_')) return false;
  const cliId = ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId ?? getBot(ds.larkAppId).config.cliId;
  return cliId === 'antigravity' && isSessionGroup(ds.chatId);
}

function isForkCommandTopicRoot(message: LarkMessage): boolean {
  return !message.threadId && (!message.rootId || message.rootId === message.messageId);
}

/** Fork the current session into a new topic of the same
 *  chat. This works for both topic groups and native topics in regular groups.
 *  The session copy itself stays in worker-pool's generic `forkSession()`;
 *  this layer only creates the Lark destination, supplies the first task turn,
 *  and records display-only lineage for the parent panel. */
export async function startForkSubtopicSession(
  taskText: string,
  parentDs: DaemonSession,
  message: LarkMessage,
  larkAppId?: string,
  /** Owner for the child session; omit to inherit the parent's. Set by the
   *  `/fork` handler when an admin forks someone else's session. */
  childOwnerOpenId?: string,
  options?: {
    attempt: number;
    expectedSourceCliSessionId?: string;
    recheckCommand: boolean;
    revalidateReadOnly?: (source: DaemonSession) => string | undefined;
  },
): Promise<ForkSubtopicResult> {
  const appId = parentDs.larkAppId ?? larkAppId;
  if (!appId) return { ok: false, error: 'missing_lark_app_id', orphanTopic: false };

  const loc: Locale = localeForBot(appId);
  const bot = getBot(appId);
  const botCfg = bot.config;
  const parentSession = parentDs.session;
  const expectedSourceCliSessionId = options?.expectedSourceCliSessionId ?? parentSession.cliSessionId;
  const chatId = parentDs.chatId;
  const brand = normalizeBrand(botCfg.brand);
  const senderIsBot = message.senderType === 'app' || message.senderType === 'bot';
  const downloadSenderIsBot = isNonHumanResourceSender({
    senderType: message.senderType,
    senderOpenId: message.senderId,
    senderAppId: message.senderAppId,
    selfBotOpenId: bot.botOpenId,
    senderIsBot: !!message.senderId
      && isKnownPeerBot(config.session.dataDir, appId, message.senderId),
  });
  const triggerSender: ResolvedSender = {
    openId: message.senderId,
    type: senderIsBot ? 'bot' : 'user',
    ...(message.senderName ? { name: message.senderName } : {}),
  };
  const sourceOptions = forkSourceWriteOptions(appId, parentDs, message.messageId);
  const forkInPlaceIsP2p = parentDs.chatType === 'p2p';
  const fromSessionGroup = isAntigravitySessionGroupFork(parentDs, message);
  const usesCommandAnchor = (forkInPlaceIsP2p || fromSessionGroup) && isForkCommandTopicRoot(message);
  const attempt = options?.attempt ?? 0;
  // DM 下命令消息不能安全充当新话题根的两种形态：
  // 1) 已在某个真实话题内（thread_id 仅真实话题回复才带；引用气泡不带）——
  //    飞书话题不可嵌套，对它 reply_in_thread 只会落回父话题，marker 记在
  //    命令 id 上也永远命不中，分身会静默串进父会话；
  // 2) DM 顶层但引用了别的消息（root_id 存在且不等于自身）——引用气泡能否
  //    当话题根是未验证行为，不赌：同样新发一条顶层消息作锚点。
  // 两种形态都改走 (a)：sendMessage 顶层 post + 对它 reply_in_thread 开话题。
  let anchorId: string | undefined;
  // forkSession 成功后置位：之后任何抛错都不能再走 recallAnchor，否则会把
  // 一个已经活着的分身话题连同 marker 一起撤掉，留下回复折回扁平、静默
  // 失联的僵尸子会话。
  let forked = false;
  // 我们自己发出、失败时可以删除的消息。DM 顶层命令的锚点是用户的消息，
  // 绝不能删；只有「话题内 / 引用形态」时新建的顶层锚点归我们所有。
  let seedMessageId: string | undefined;
  let anchorOwnedByBot = false;
  // 普通群显式开话题用的 reply_in_thread 回复（bot 自有，失败时与锚点一起撤）。
  let groupTopicReplyId: string | undefined;
  // 普通群「锚点已发、话题尚未确认开出」的窗口：此间抛错仍归 topic_creation_failed。
  let groupTopicPending = false;

  const recallAnchor = async (): Promise<boolean> => {
    if (forkInPlaceIsP2p) {
      const { removeP2pForceTopicRoot } = await import('../services/p2p-force-topic-store.js');
      // 幂等：recall 的所有路径（含抛错路径）都可能调到。
      removeP2pForceTopicRoot(appId, anchorId!, chatId);
      const targets = [seedMessageId, anchorOwnedByBot ? anchorId : undefined]
        .filter((id): id is string => !!id);
      const results = await Promise.all(targets.map(async (id) => {
        try {
          return await deleteMessage(appId, id);
        } catch (err) {
          logger.warn(
            `[${parentSession.sessionId.substring(0, 8)}] /fork DM message recall failed: `
            + `${err instanceof Error ? err.message : String(err)}`,
          );
          return false;
        }
      }));
      return results.every(Boolean);
    }
    if (!anchorId) return true;
    // 先撤话题内回复、再撤锚点；任一失败都算留下了孤儿话题。
    let allRecalled = true;
    for (const id of [groupTopicReplyId, usesCommandAnchor ? undefined : anchorId]) {
      if (!id) continue;
      try {
        if (!await deleteMessage(appId, id)) allRecalled = false;
      } catch (err) {
        logger.warn(
          `[${parentSession.sessionId.substring(0, 8)}] /fork sub-topic recall failed: `
          + `${err instanceof Error ? err.message : String(err)}`,
        );
        allRecalled = false;
      }
    }
    return allRecalled;
  };

  const reservedRoots = fromSessionGroup && usesCommandAnchor
    ? startingForkTopicRoots.get(parentDs) ?? new Set<string>()
    : undefined;
  if (reservedRoots) {
    reservedRoots.add(message.messageId);
    startingForkTopicRoots.set(parentDs, reservedRoots);
  }
  try {
    let parentThreadId = fromSessionGroup ? undefined : (parentSession.larkThreadId ?? message.threadId);
    // 扁平私聊会话的 rootMessageId 存的是 chatId（oc_ 开头），不是消息 id——
    // 拿去查 getMessageDetail 必然落空。直接回落成 chat applink 即可。
    if (!fromSessionGroup && !parentThreadId && parentSession.rootMessageId?.startsWith('om_')) {
      parentThreadId = (await getMessageThreadId(appId, parentSession.rootMessageId)) ?? undefined;
    }
    if (parentThreadId && parentSession.larkThreadId !== parentThreadId) {
      parentSession.larkThreadId = parentThreadId;
      sessionStore.updateSession(parentSession);
    }
    const parentLink = parentThreadId
      ? threadAppLink(chatId, parentThreadId, brand)
      : chatAppLink(chatId, brand);

    const presentation = await prepareForkTopic(taskText, message, {
      download: resources => downloadResources(
        appId,
        message.messageId,
        resources,
        message.senderId,
        undefined,
        'host',
        { senderType: message.senderType, senderIsBot: downloadSenderIsBot },
      ),
      upload: path => uploadImage(appId, path),
      imageUnavailable: t('cmd.fork.image_unavailable', undefined, loc),
      fallbackTitle: t('cmd.fork.task_title', undefined, loc),
    });
    const childTitle = `${t('cmd.fork.badge', undefined, loc)} ${presentation.title}`;
    const localeKey = loc === 'en' ? 'en_us' : 'zh_cn';
    const seedPost = JSON.stringify({
      [localeKey]: {
        title: childTitle,
        content: [...presentation.content, [
          ...(senderIsBot ? [] : [{ tag: 'at', user_id: message.senderId }]),
          {
            tag: 'text',
            text: `${senderIsBot ? '' : ' '}${t('cmd.fork.seed_parent_line', { title: parentSession.title || '' }, loc)} `,
          },
          { tag: 'a', text: t('cmd.fork.seed_back_link', undefined, loc), href: parentLink },
        ]],
      },
    });
    // DM「话题内 / 引用」形态的顶层锚点只承载一行指引；完整分身展示
    // （任务、附件、父话题链接）作为话题内第一条回复发出，与 (b) 同构。
    const anchorPost = JSON.stringify({
      [localeKey]: {
        title: childTitle,
        content: [[{ tag: 'text', text: t('cmd.fork.seed_anchor_line', undefined, loc) }]],
      },
    });
    let childThreadId: string | undefined;
    if (fromSessionGroup && usesCommandAnchor) {
      anchorId = message.messageId;
      groupTopicPending = true;
      // A retry after a fully rolled-back topic must get a fresh provider key.
      const key = `fork-topic:${appId}:${anchorId}`;
      const uuid = createHash('sha256').update(attempt === 0 ? key : `${key}:${attempt}`).digest('hex').slice(0, 40);
      groupTopicReplyId = await replyMessage(appId, anchorId, seedPost, 'post', true,
        uuid, undefined, sourceOptions);
      childThreadId = (await getMessageThreadId(appId, groupTopicReplyId)) ?? undefined;
      if (!childThreadId?.startsWith('omt_')) {
        const orphanTopic = !await recallAnchor();
        return { ok: false, error: 'topic_creation_failed', orphanTopic };
      }
      groupTopicPending = false;
    } else if (forkInPlaceIsP2p && usesCommandAnchor) {
      // (b) 命令在 DM 顶层：锚点就是用户的命令消息，reply_in_thread 开出
      // 新话题（与 /t 同构）。锚点归用户所有，失败时绝不删除。
      anchorId = message.messageId;
      seedMessageId = sourceOptions
        ? await replyMessage(appId, anchorId, seedPost, 'post', true, undefined, undefined, sourceOptions)
        : await replyMessage(appId, anchorId, seedPost, 'post', true);
    } else if (forkInPlaceIsP2p) {
      // (a) 命令在已有话题内或带引用：先新发顶层 post 作为锚点，再
      // reply_in_thread 到它开出独立话题。两条消息都归 bot，失败可删。
      anchorId = sourceOptions
        ? await sendMessage(appId, chatId, anchorPost, 'post', undefined, undefined, sourceOptions)
        : await sendMessage(appId, chatId, anchorPost, 'post');
      anchorOwnedByBot = true;
      seedMessageId = sourceOptions
        ? await replyMessage(appId, anchorId, seedPost, 'post', true, undefined, undefined, sourceOptions)
        : await replyMessage(appId, anchorId, seedPost, 'post', true);
    } else {
      // 群聊：顶层 post 作分身话题锚点。话题群里顶层消息自动成为话题，
      // 不多发任何消息（原路径）；普通群的顶层消息保持顶层（client.ts
      // ChatMode 注释），必须对锚点 reply_in_thread 才会显式开出原生话题。
      // 群类型确认不了（'unknown'）时按普通群处理：多一条话题内回复无害，
      // 但赌它是话题群会退化成「ok 却没有话题」。
      const groupChatMode = await getChatModeStrict(appId, chatId);
      anchorId = sourceOptions
        ? await sendMessage(appId, chatId, seedPost, 'post', undefined, undefined, sourceOptions)
        : await sendMessage(appId, chatId, seedPost, 'post');
      if (groupChatMode !== 'topic') {
        groupTopicPending = true;
        const topicReplyText = t('cmd.fork.seed_topic_reply', undefined, loc);
        groupTopicReplyId = sourceOptions
          ? await replyMessage(appId, anchorId, topicReplyText, 'text', true, undefined, undefined, sourceOptions)
          : await replyMessage(appId, anchorId, topicReplyText, 'text', true);
        // 从话题内回复取 thread_id：reply_in_thread 的回复必然带 omt_，根消息
        // 未必立刻回填。拿不到真实 omt_ 就 fail closed——撤回锚点与回复并报错，
        // 不能返回 ok 再配一个退化成「打开本群」的链接。
        childThreadId = (await getMessageThreadId(appId, groupTopicReplyId)) ?? undefined;
        if (!childThreadId?.startsWith('omt_')) {
          const orphanTopic = !await recallAnchor();
          return { ok: false, error: 'topic_creation_failed', orphanTopic };
        }
        groupTopicPending = false;
      }
    }
    // 私聊锚点必须登记 /t 同款溯源：扁平 DM 路由默认把 root_id+thread_id
    // 回复折进 chat-scope 会话，只有命中 marker 才会 promote 到锚点的分身
    // thread 会话。marker 在话题真正开出（seed 回复成功）之后记录：记早了
    // 会留出「marker 已存在、分身会话未注册」的窗口，外部回复会在锚点上
    // 新建普通话题会话而非分身。fork 失败由 recallAnchor 撤消息并删 marker。
    if (forkInPlaceIsP2p) {
      const { recordP2pForceTopicRoot } = await import('../services/p2p-force-topic-store.js');
      recordP2pForceTopicRoot(appId, anchorId, chatId);
    }
    childThreadId ??= (await getMessageThreadId(appId, anchorId)) ?? undefined;

    const childIntro = t('cmd.fork.child_intro', {
      parentTitle: parentSession.title || '',
      parentSessionId: parentSession.sessionId,
      parentRootId: parentSession.rootMessageId,
    }, loc);
    const availableBots = await getAvailableBots(appId, chatId);
    const childCliId = parentSession.cliLaunchSnapshot?.cliId ?? parentSession.cliId ?? botCfg.cliId;
    const { forkSession } = await import('./worker-pool.js');
    // Seed publication may outlive its source during thread/bot lookup.
    // Recheck before handing the first executable task to the child session.
    if (sourceOptions?.beforeWrite) await sourceOptions.beforeWrite();
    const forkResult = await forkSession(
      parentSession.sessionId,
      chatId,
      anchorId,
      // 私聊原地分身同样落在 p2p chat；群聊子话题保持 group。
      parentDs.chatType,
      'thread',
      {
        childTitle,
        forkTaskText: taskText,
        larkThreadId: childThreadId,
        turnId: message.messageId,
        senderOpenId: triggerSender.openId,
        senderIsBot,
        childOwnerOpenId,
        expectedSourceCliSessionId,
        revalidateReadOnly: options?.revalidateReadOnly,
        ...(options?.recheckCommand ? { checkSourceMessage: () => checkForkSourceMessage(appId, message.messageId) } : {}),
        buildInitialPrompt: childSessionId => buildNewTopicCliInput(
          `${childIntro}\n\n${taskText}`,
          childSessionId,
          childCliId,
          sessionCliPathOverride(parentSession, botCfg),
          presentation.attachments,
          undefined,
          availableBots,
          undefined,
          { name: bot.botName, openId: bot.botOpenId },
          loc,
          triggerSender,
          {
            larkAppId: appId,
            chatId,
            // /fork creates a new child session and never resumes an existing
            // worker generation for this opening.
            larkToolResume: false,
            turnId: message.messageId,
            sessionBackendType: plannedOpeningBackendType(
              { initConfig: undefined, session: { backendType: parentSession.backendType } },
              childCliId,
              botCfg,
            ),
            promptInjection: sessionPromptInjection(parentDs),
          },
        ),
      },
    );

    if (!forkResult.ok) {
      const orphanTopic = !await recallAnchor();
      return { ok: false, error: forkResult.error, orphanTopic };
    }
    // 提交点：分身会话已注册，后续失败只报错，不再撤话题。
    forked = true;

    if (!parentSession.forkChildSessionIds?.includes(forkResult.childSessionId)) {
      parentSession.forkChildSessionIds = [
        ...(parentSession.forkChildSessionIds ?? []),
        forkResult.childSessionId,
      ];
      try {
        sessionStore.updateSession(parentSession);
      } catch (err) {
        logger.warn(
          `[${parentSession.sessionId.substring(0, 8)}] /fork parent lineage update failed: `
          + `${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (!fromSessionGroup) {
      try {
        await upsertForkPanelCard(parentDs, loc, { sourceOptions });
      } catch (err) {
        logger.warn(
          `[${parentSession.sessionId.substring(0, 8)}] /fork panel refresh failed: `
          + `${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return {
      ok: true,
      childSessionId: forkResult.childSessionId,
      anchorId,
      link: childThreadId ? threadAppLink(chatId, childThreadId, brand) : chatAppLink(chatId, brand),
    };
  } catch (err) {
    logger.error(
      `[${parentSession.sessionId.substring(0, 8)}] /fork sub-topic failed: `
      + `${err instanceof Error ? err.message : String(err)}`,
    );
    return {
      ok: false,
      error: anchorId && !groupTopicPending ? 'fork_subtopic_failed' : 'topic_creation_failed',
      // fork 已成功后的抛错绝不撤话题：已注册的分身必须保持可路由，
      // recall 会删 marker 让其回复折回扁平、静默失联。
      orphanTopic: forked ? false : (anchorId ? !await recallAnchor() : false),
    };
  } finally {
    reservedRoots?.delete(message.messageId);
    if (reservedRoots?.size === 0) startingForkTopicRoots.delete(parentDs);
  }
}

function invocationThreadRoot(deps: CommandHandlerDeps): string | undefined {
  return deps.invocationReplyTarget?.mode === 'thread' ? deps.invocationReplyTarget.rootMessageId : undefined;
}

/** Re-post the parent session's fork panel at the bottom of the topic. Reading
 *  each child row from the store keeps `/forklist` status current without
 *  coupling child lifecycle to its parent. */
async function upsertForkPanelCard(
  parentDs: DaemonSession,
  loc: Locale,
  opts?: {
    allowEmpty?: boolean; preferredReplyToMessageId?: string; sourceOptions?: OutboundMessageOptions;
    /** Flat DM only: root of the native DM topic the command was sent in. */
    dmTopicRootId?: string;
  },
): Promise<void> {
  const appId = parentDs.larkAppId;
  const chatId = parentDs.chatId;
  const brand = normalizeBrand(getBot(appId).config.brand);
  const children = (parentDs.session.forkChildSessionIds ?? [])
    .map(sessionId => sessionStore.getSession(sessionId))
    .filter((session): session is NonNullable<ReturnType<typeof sessionStore.getSession>> => !!session)
    .map(session => ({
      instruction: session.forkTaskText ?? session.title,
      status: (session.status === 'active' ? 'active' : 'closed') as 'active' | 'closed',
      // Link to the child's OWN chat: a sub-topic fork shares the parent chat and
      // carries a larkThreadId (deep-link into that topic); a --create fork lives
      // in its own new group (different chatId, no thread) so the link must use
      // the child's chatId, not the parent's, or it would point back here.
      link: session.larkThreadId
        ? threadAppLink(session.chatId ?? chatId, session.larkThreadId, brand)
        : chatAppLink(session.chatId ?? chatId, brand),
    }));
  if (children.length === 0 && !opts?.allowEmpty) return;

  const staleCardId = parentDs.session.forkPanelCardId;
  const sourceOptions = opts?.sourceOptions
    ?? forkSourceWriteOptions(appId, parentDs, opts?.preferredReplyToMessageId);
  const stopOnFailure = getBot(appId).config.topicUnavailablePolicy === 'stop';
  const cardBody = buildForkPanelCard(children, loc);
  // Legacy may try another reply target or a flat send. Stop keeps the original
  // target and error, including inconclusive provider/network failures.
  const rootId = parentDs.session.rootMessageId?.startsWith('oc_')
    ? undefined : parentDs.session.rootMessageId;
  // 扁平私聊（p2pMode=chat）的 /forklist：命令消息是 DM 顶层消息，对它
  // reply_in_thread 会凭空开一个把面板装进去的新话题。父会话 root 是 chatId
  // （oc_，无法 reply），或这段 DM 的第一条消息（om_）——回复它同样会在那条
  // 旧消息下开话题，把面板藏进去。顶层命令直接平坦发到 DM；在 DM 原生话题里
  // 发的命令回到那个话题。
  const flatP2pParent = parentDs.chatType === 'p2p' && parentDs.scope === 'chat';
  const replyTargets: string[] = [];
  if (flatP2pParent) {
    if (opts?.dmTopicRootId) replyTargets.push(opts.dmTopicRootId);
  } else {
    if (opts?.preferredReplyToMessageId) replyTargets.push(opts?.preferredReplyToMessageId);
    if (rootId && rootId !== opts?.preferredReplyToMessageId) replyTargets.push(rootId);
  }
  let cardId: string | undefined;
  for (const target of replyTargets) {
    try {
      cardId = sourceOptions
        ? await replyMessage(appId, target, cardBody, 'interactive', true, undefined, undefined, sourceOptions)
        : await replyMessage(appId, target, cardBody, 'interactive', true);
      break;
    } catch (replyErr) {
      if (stopOnFailure) throw replyErr;
      logger.warn(
        `[fork-panel] reply to ${target} failed `
        + `(${replyErr instanceof Error ? replyErr.message : replyErr})`,
      );
    }
  }
  if (!cardId) {
    if (replyTargets.length) logger.warn('[fork-panel] all reply targets failed; falling back to a flat chat message');
    try {
      cardId = sourceOptions
        ? await sendMessage(appId, chatId, cardBody, 'interactive', undefined, undefined, sourceOptions)
        : await sendMessage(appId, chatId, cardBody, 'interactive');
    } catch (sendErr) {
      if (stopOnFailure) throw sendErr;
      logger.warn(
        `[fork-panel] failed to post panel card via ${replyTargets.length ? 'both reply and flat send' : 'flat send'}: `
        + `${sendErr instanceof Error ? sendErr.message : sendErr}`,
      );
    }
  }
  if (cardId) {
    // Keep the old panel until a replacement has a provider-confirmed id.
    if (staleCardId && staleCardId !== cardId) {
      try { await deleteMessage(appId, staleCardId); }
      catch { /* Already withdrawn or past the recall window. */ }
    }
    // Local guard: a write-store failure here must not bubble to /forklist's
    // outer catch (which would look like the command errored even though the
    // panel already posted). Losing only the stale-card id just means the next
    // /forklist can't delete the previous panel — a benign duplicate at worst.
    parentDs.session.forkPanelCardId = cardId;
    try {
      sessionStore.updateSession(parentDs.session);
    } catch (err) {
      logger.warn(
        `[fork-panel] persist forkPanelCardId failed: `
        + `${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
